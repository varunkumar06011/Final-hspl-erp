import { Prisma, VendorBankAccount } from '@prisma/client';
import { AuditAction, BankVerificationStatus, canVerifyBankAccount, maskAccountNumber } from '@hospital-erp/shared';
import { logAudit } from './audit.service';
import { notifyAllHeads } from './push.service';

/**
 * A vendor can hold several bank accounts (VendorBankAccount). Exactly one is primary and, once
 * verified, is mirrored onto the vendor's own bankName / accountHolderName / bankAccountNumber /
 * ifscCode columns, so every reader of those columns gets the primary account. All writes to the
 * accounts go through the helpers here so the mirror, the single primary, the verification state
 * and the audit trail never drift. Removed accounts are only marked deletedAt.
 */

type Tx = Prisma.TransactionClient;

export class BankAccountError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface BankActor {
  id: string;
  role: string;
  extraPermissions?: readonly string[] | null;
}

export interface BankAccountInput {
  bankName?: string | null;
  accountHolderName?: string | null;
  accountNumber?: string;
  confirmAccountNumber?: string;
  ifscCode?: string;
  branchName?: string | null;
  accountType?: string | null;
  makePrimary?: boolean;
}

/** One change to audit, written after the transaction commits. */
export interface BankChange {
  action: AuditAction;
  before?: VendorBankAccount | null;
  after?: VendorBankAccount | null;
  note?: string;
}

type AccountRow = { bankName: string | null; accountHolderName: string | null; accountNumber: string; ifscCode: string };

/** The vendor-column values that mirror a primary account (all null when there is none). */
export function mirrorOf(account: AccountRow | null | undefined) {
  return {
    bankName: account?.bankName ?? null,
    accountHolderName: account?.accountHolderName ?? null,
    bankAccountNumber: account?.accountNumber ?? null,
    ifscCode: account?.ifscCode ?? null,
  };
}

const isVerified = (a: { verificationStatus?: string }) =>
  (a.verificationStatus ?? BankVerificationStatus.VERIFIED) === BankVerificationStatus.VERIFIED;

/**
 * Writes the vendor's mirror columns from its primary account. An unverified primary is not shown
 * to other modules: the columns are cleared until it is approved.
 */
export async function syncPrimaryMirror(tx: Tx, vendorId: string): Promise<void> {
  const primary = await tx.vendorBankAccount.findFirst({ where: { vendorId, isPrimary: true, deletedAt: null } });
  if (primary && isVerified(primary)) {
    await tx.vendor.update({ where: { id: vendorId }, data: mirrorOf(primary) });
    return;
  }
  // Half-filled legacy columns (number without IFSC) never had an account row: leave them alone.
  const vendor = await tx.vendor.findUnique({ where: { id: vendorId }, select: { bankAccountNumber: true, ifscCode: true } });
  if (vendor?.bankAccountNumber && vendor?.ifscCode) {
    await tx.vendor.update({ where: { id: vendorId }, data: mirrorOf(null) });
  }
}

/** Makes one account the vendor's only primary and mirrors it onto the vendor. Runs inside `tx`. */
export async function makePrimary(tx: Tx, vendorId: string, accountId: string): Promise<void> {
  await tx.vendorBankAccount.updateMany({
    where: { vendorId, isPrimary: true, NOT: { id: accountId } },
    data: { isPrimary: false },
  });
  await tx.vendorBankAccount.update({ where: { id: accountId }, data: { isPrimary: true } });
  await syncPrimaryMirror(tx, vendorId);
}

/** Serialises concurrent edits of one vendor's accounts. */
export async function lockVendor(tx: Tx, vendorId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "vendors" WHERE id = ${vendorId}::uuid FOR UPDATE`;
}

async function assertNotDuplicate(tx: Tx, vendorId: string, accountNumber: string, ifscCode: string, exceptId?: string) {
  const duplicate = await tx.vendorBankAccount.findFirst({
    where: { vendorId, accountNumber, ifscCode, deletedAt: null, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    select: { id: true },
  });
  if (duplicate) throw new BankAccountError('This bank account is already saved for the vendor', 409);
}

/** A change by an approver counts as approved; anyone else's waits for one. */
function verificationFor(actor: BankActor) {
  return canVerifyBankAccount(actor.role, actor.extraPermissions)
    ? { verificationStatus: BankVerificationStatus.VERIFIED, verifiedById: actor.id, verifiedAt: new Date() }
    : { verificationStatus: BankVerificationStatus.PENDING, verifiedById: null, verifiedAt: null };
}

/** Adds an account. It becomes primary when asked to, or when the vendor has none. */
export async function addAccount(tx: Tx, vendorId: string, input: BankAccountInput, actor: BankActor): Promise<{ account: VendorBankAccount; change: BankChange }> {
  const accountNumber = input.accountNumber!;
  const ifscCode = input.ifscCode!;
  await assertNotDuplicate(tx, vendorId, accountNumber, ifscCode);
  const hasPrimary = await tx.vendorBankAccount.findFirst({ where: { vendorId, isPrimary: true, deletedAt: null }, select: { id: true } });
  const created = await tx.vendorBankAccount.create({
    data: {
      vendorId,
      bankName: input.bankName || null,
      accountHolderName: input.accountHolderName || null,
      accountNumber,
      ifscCode,
      branchName: input.branchName || null,
      accountType: input.accountType || null,
      isPrimary: false,
      createdById: actor.id,
      updatedById: actor.id,
      ...verificationFor(actor),
    },
  });
  if (!hasPrimary || input.makePrimary) await makePrimary(tx, vendorId, created.id);
  const account = await tx.vendorBankAccount.findUniqueOrThrow({ where: { id: created.id } });
  return { account, change: { action: AuditAction.CREATE, after: account } };
}

async function findAccount(tx: Tx, vendorId: string, accountId: string): Promise<VendorBankAccount> {
  const current = await tx.vendorBankAccount.findFirst({ where: { id: accountId, vendorId, deletedAt: null } });
  if (!current) throw new BankAccountError('Bank account not found', 404);
  return current;
}

/** Updates an account. Changing where the money goes (number, IFSC, holder) needs approval again. */
export async function updateAccount(tx: Tx, vendorId: string, accountId: string, input: BankAccountInput, actor: BankActor): Promise<{ account: VendorBankAccount; change: BankChange | null }> {
  const current = await findAccount(tx, vendorId, accountId);
  if (input.makePrimary === false && current.isPrimary) {
    throw new BankAccountError('Make another account primary instead. A vendor always has one primary account');
  }
  const next = {
    bankName: input.bankName !== undefined ? input.bankName || null : current.bankName,
    accountHolderName: input.accountHolderName !== undefined ? input.accountHolderName || null : current.accountHolderName,
    accountNumber: input.accountNumber ?? current.accountNumber,
    ifscCode: input.ifscCode ?? current.ifscCode,
    branchName: input.branchName !== undefined ? input.branchName || null : current.branchName,
    accountType: input.accountType !== undefined ? input.accountType || null : current.accountType,
  };
  if (next.accountNumber !== current.accountNumber && input.confirmAccountNumber !== next.accountNumber) {
    throw new BankAccountError('Account number and confirmation do not match');
  }
  const moved = next.accountNumber !== current.accountNumber || next.ifscCode !== current.ifscCode;
  const sensitive = moved || (next.accountHolderName ?? null) !== (current.accountHolderName ?? null);
  const changed = (Object.keys(next) as (keyof typeof next)[]).some((k) => (next[k] ?? null) !== (current[k] ?? null));
  const becomesPrimary = input.makePrimary === true && !current.isPrimary;
  if (!changed && !becomesPrimary) return { account: current, change: null };
  if (moved) await assertNotDuplicate(tx, vendorId, next.accountNumber, next.ifscCode, accountId);

  await tx.vendorBankAccount.update({
    where: { id: accountId },
    data: { ...next, updatedById: actor.id, ...(sensitive ? verificationFor(actor) : {}) },
  });
  if (becomesPrimary) await makePrimary(tx, vendorId, accountId);
  else if (current.isPrimary) await syncPrimaryMirror(tx, vendorId);
  const account = await tx.vendorBankAccount.findUniqueOrThrow({ where: { id: accountId } });
  return { account, change: { action: AuditAction.UPDATE, before: current, after: account } };
}

/** Removes an account (kept in the database). Another account takes over as primary. */
export async function removeAccount(tx: Tx, vendorId: string, accountId: string, actor: BankActor): Promise<BankChange> {
  const current = await findAccount(tx, vendorId, accountId);
  const used = await tx.materialPurchaseRequest.count({ where: { paymentBankAccountId: accountId } });
  if (used > 0) {
    throw new BankAccountError(`This account is used by ${used} material request(s) and cannot be removed`, 409);
  }
  await tx.vendorBankAccount.update({
    where: { id: accountId },
    data: { deletedAt: new Date(), isPrimary: false, updatedById: actor.id },
  });
  if (current.isPrimary) {
    const rest = { vendorId, deletedAt: null };
    const successor =
      (await tx.vendorBankAccount.findFirst({ where: { ...rest, verificationStatus: BankVerificationStatus.VERIFIED }, orderBy: { createdAt: 'desc' } })) ??
      (await tx.vendorBankAccount.findFirst({ where: rest, orderBy: { createdAt: 'desc' } }));
    if (successor) await makePrimary(tx, vendorId, successor.id);
    else await syncPrimaryMirror(tx, vendorId);
  }
  return { action: AuditAction.DELETE, before: current };
}

/** Approves or rejects a new / changed account. */
export async function verifyAccount(tx: Tx, vendorId: string, accountId: string, approve: boolean, seenUpdatedAt: string, actor: BankActor): Promise<{ account: VendorBankAccount; change: BankChange }> {
  const current = await findAccount(tx, vendorId, accountId);
  if (current.updatedAt.getTime() !== new Date(seenUpdatedAt).getTime()) {
    throw new BankAccountError('This account was changed after you opened it. Review it again', 409);
  }
  await tx.vendorBankAccount.update({
    where: { id: accountId },
    data: {
      verificationStatus: approve ? BankVerificationStatus.VERIFIED : BankVerificationStatus.REJECTED,
      verifiedById: actor.id,
      verifiedAt: new Date(),
    },
  });
  if (current.isPrimary) await syncPrimaryMirror(tx, vendorId);
  const account = await tx.vendorBankAccount.findUniqueOrThrow({ where: { id: accountId } });
  return { account, change: { action: AuditAction.UPDATE, before: current, after: account, note: approve ? 'verified' : 'rejected' } };
}

// What the audit trail keeps: enough to tell accounts apart, never the full number.
function auditView(a: VendorBankAccount) {
  return {
    id: a.id,
    bankName: a.bankName,
    branchName: a.branchName,
    accountHolderName: a.accountHolderName,
    accountType: a.accountType,
    accountNumber: maskAccountNumber(a.accountNumber),
    ifscCode: a.ifscCode,
    isPrimary: a.isPrimary,
    verificationStatus: a.verificationStatus,
  };
}

/** Writes the audit trail and tells the approvers about anything waiting. Call after commit. */
export async function recordBankChanges(projectId: string, vendorId: string, userId: string, changes: BankChange[]): Promise<void> {
  for (const c of changes) {
    await logAudit({
      userId,
      action: c.action,
      entityType: 'VENDOR',
      entityId: vendorId,
      projectId,
      ...(c.before ? { oldValue: { bankAccount: auditView(c.before) } } : {}),
      ...(c.after ? { newValue: { bankAccount: auditView(c.after), ...(c.note ? { bankAccountReview: c.note } : {}) } } : {}),
    });
  }
  const waiting = changes.some(
    (c) => c.after?.verificationStatus === BankVerificationStatus.PENDING && c.before?.verificationStatus !== BankVerificationStatus.PENDING,
  );
  if (waiting) {
    void Promise.resolve(
      notifyAllHeads(projectId, {
        entityType: 'VENDOR',
        entityId: vendorId,
        title: 'Vendor bank account needs approval',
        body: 'A vendor bank account was added or changed and is waiting for verification',
        url: '/vendors',
      }, userId),
    ).catch((err) => console.error(`[VendorBank] notify failed for ${vendorId}:`, err));
  }
}

const LEGACY_KEYS = ['bankName', 'accountHolderName', 'bankAccountNumber', 'ifscCode'];

/**
 * The older flat bank fields on a vendor create / update (assistant, new-request dialog) act on
 * the primary account:
 * - Number and IFSC both present: the primary account is updated, or created when there is none.
 * - Both cleared: the primary account is removed, unless a request already pays to it.
 */
async function applyLegacyFields(tx: Tx, vendorId: string, body: Record<string, unknown>, actor: BankActor): Promise<BankChange[]> {
  if (!LEGACY_KEYS.some((k) => body[k] !== undefined)) return [];
  const primary = await tx.vendorBankAccount.findFirst({ where: { vendorId, isPrimary: true, deletedAt: null } });
  const pick = (key: string, current: string | null | undefined): string | null =>
    body[key] !== undefined ? ((body[key] as string | null) || null) : (current ?? null);
  const accountNumber = pick('bankAccountNumber', primary?.accountNumber);
  const ifscCode = pick('ifscCode', primary?.ifscCode)?.toUpperCase() ?? null;
  const fields = { bankName: pick('bankName', primary?.bankName), accountHolderName: pick('accountHolderName', primary?.accountHolderName) };

  if (accountNumber && ifscCode) {
    const input = { ...fields, accountNumber, confirmAccountNumber: accountNumber, ifscCode };
    if (!primary) return [(await addAccount(tx, vendorId, input, actor)).change];
    const { change } = await updateAccount(tx, vendorId, primary.id, input, actor);
    return change ? [change] : [];
  }
  if (!primary) {
    await tx.vendor.update({ where: { id: vendorId }, data: { ...fields, bankAccountNumber: accountNumber, ifscCode } });
    return [];
  }
  const used = await tx.materialPurchaseRequest.count({ where: { paymentBankAccountId: primary.id } });
  return used > 0 ? [] : [await removeAccount(tx, vendorId, primary.id, actor)];
}

/** Everything the vendor form sends about bank accounts, applied in the vendor's own transaction. */
export async function applyVendorBankChanges(tx: Tx, vendorId: string, body: Record<string, unknown>, actor: BankActor): Promise<BankChange[]> {
  const entries = (body.bankAccounts as (BankAccountInput & { id?: string })[] | undefined) ?? [];
  const removed = (body.removedBankAccountIds as string[] | undefined) ?? [];
  const legacy = body.bankAccounts === undefined && removed.length === 0;
  if (legacy && !LEGACY_KEYS.some((k) => body[k] !== undefined)) return [];

  await lockVendor(tx, vendorId);
  if (legacy) return applyLegacyFields(tx, vendorId, body, actor);

  const changes: BankChange[] = [];
  for (const id of removed) changes.push(await removeAccount(tx, vendorId, id, actor));
  for (const entry of entries.filter((e) => e.id)) {
    const { change } = await updateAccount(tx, vendorId, entry.id!, { ...entry, makePrimary: entry.makePrimary || undefined }, actor);
    if (change) changes.push(change);
  }
  for (const entry of entries.filter((e) => !e.id)) {
    changes.push((await addAccount(tx, vendorId, entry, actor)).change);
  }
  return changes;
}
