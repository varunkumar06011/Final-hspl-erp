/**
 * Bank payout of an approved payment: Initiate (Srinivas) → Authorise at the bank (Vinod) → Verify next day (Shafi).
 *
 * The payment request stays APPROVED until Shafi has seen the money leave the bank; only then is it recorded
 * (voucher, bank/cash balance) and marked PAID. A failed or returned payout goes back to the initiator for
 * repayment. The people are whoever holds the INITIATE_PAYOUT / AUTHORIZE_PAYOUT / VERIFY_PAYOUT permission:
 * nothing here knows a name. A bank OTP is never accepted, stored or sent through the ERP: the authoriser
 * completes it at the bank and only confirms here that it was submitted.
 */
import { Prisma } from '@prisma/client';
import { AuditAction, Permission, PaymentStatus, effectiveExtraPermissions } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { logAudit } from './audit.service';
import { notifyUsers } from './push.service';

export type PayoutStage = 'AWAITING_AUTHORIZATION' | 'PAYMENT_INITIATED' | 'PAYMENT_RETURNED' | 'REPAYMENT_INITIATED' | 'PAID';
export type PayoutEventType = 'INITIATED' | 'AUTHORIZED' | 'VERIFIED_PAID' | 'RETURNED' | 'REPAYMENT_INITIATED';

/** The status words the All Pending page shows for a payment. */
export type PayoutStatus = 'APPROVED_UNPAID' | 'AWAITING_AUTHORIZATION' | 'PAYMENT_INITIATED' | 'PAID' | 'PAYMENT_RETURNED' | 'REPAYMENT_INITIATED';
export const PAYOUT_STATUSES: PayoutStatus[] = ['APPROVED_UNPAID', 'AWAITING_AUTHORIZATION', 'PAYMENT_INITIATED', 'PAID', 'PAYMENT_RETURNED', 'REPAYMENT_INITIATED'];

export const statusOfStage = (stage: PayoutStage | string | null | undefined): PayoutStatus =>
  stage ? (stage as PayoutStatus) : 'APPROVED_UNPAID';

/** The permission whose holders have to act next; none once paid. */
export function permissionForNext(stage: PayoutStage | string | null | undefined): Permission | null {
  switch (stage) {
    case 'AWAITING_AUTHORIZATION':
      return Permission.AUTHORIZE_PAYOUT;
    case 'PAYMENT_INITIATED':
    case 'REPAYMENT_INITIATED': // a repayment is submitted to the bank by the initiator; the next morning it is verified like any other
      return Permission.VERIFY_PAYOUT;
    case 'PAID':
      return null;
    default: // not started, or returned and waiting for repayment
      return Permission.INITIATE_PAYOUT;
  }
}

export const NEXT_STEP_TEXT: Record<string, string> = {
  APPROVED_UNPAID: 'initiate the payment for',
  PAYMENT_RETURNED: 'repay the returned payment',
  AWAITING_AUTHORIZATION: 'authorise at the bank the payment',
  REPAYMENT_INITIATED: 'verify against the bank the repayment',
  PAYMENT_INITIATED: 'verify against the bank the payment',
};

interface Holder {
  id: string;
  name: string;
  role: string;
  extraPermissions: string[];
  moduleAccess: unknown;
}

/** Users who hold the permission by an explicit grant (their own, or a payout module switched on). Super admins ('*') are not named. */
export const holdersAmong = (users: Holder[], permission: Permission) =>
  users.filter((u) =>
    effectiveExtraPermissions({ role: u.role, extraPermissions: u.extraPermissions, moduleAccess: u.moduleAccess as never }).includes(permission),
  );

export async function holdersOf(permission: Permission): Promise<{ id: string; name: string }[]> {
  const users = await prisma.user.findMany({
    where: { isActive: true },
    select: { id: true, name: true, role: true, extraPermissions: true, moduleAccess: true },
  });
  return holdersAmong(users as unknown as Holder[], permission).map((u) => ({ id: u.id, name: u.name }));
}

export class PayoutError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type Db = Prisma.TransactionClient | typeof prisma;

/** Nothing may mark a request paid by another route while a payout exists for it (no duplicate payment). */
export async function assertNoOpenPayout(db: Db, paymentRequestId: string): Promise<void> {
  const payout = await db.paymentPayout.findUnique({ where: { paymentRequestId }, select: { stage: true } });
  if (payout) throw new PayoutError(409, 'A bank payout exists for this payment. It is marked Paid only when it is verified against the bank.');
}

const inr = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
const rupees = (n: unknown) => `₹${inr.format(Number(n))}`;

async function notifyHolders(permission: Permission, exceptUserId: string, title: string, body: string, paymentRequestId: string, extraUserIds: string[] = []) {
  try {
    const ids = [...new Set([...(await holdersOf(permission)).map((u) => u.id), ...extraUserIds])].filter((id) => id !== exceptUserId);
    if (ids.length === 0) return;
    await notifyUsers(ids, { title, body, entityType: 'PAYMENT', entityId: paymentRequestId, url: `/all-pending?focus=PAYMENT:${paymentRequestId}` }, 'payout');
  } catch (err) {
    console.error('[payout] notification failed', err);
  }
}

export interface PayoutPlan {
  mode: string;
  amount: number;
  bankAccountId?: string | null;
  cashAccountId?: string | null;
  reference?: string | null;
  [key: string]: unknown;
}

const RETURN_REASON_MIN = 3;
const FORBIDDEN_KEY = /otp|passcode|pin\b|password|cvv/i;

/** A bank OTP (or any secret) must never travel through the ERP. */
export function assertNoSecrets(body: Record<string, unknown>): void {
  for (const key of Object.keys(body ?? {})) {
    if (FORBIDDEN_KEY.test(key)) throw new PayoutError(400, 'Bank OTPs and passwords are never entered in the ERP. Complete the OTP at the bank.');
  }
}

const clean = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 100) : null);

async function loadRequest(projectId: string, paymentRequestId: string) {
  const pr = await prisma.paymentRequest.findFirst({
    where: { id: paymentRequestId, projectId, deletedAt: null },
    select: { id: true, paymentCode: true, requestNumber: true, amount: true, status: true, vendor: { select: { name: true } }, payments: { select: { id: true } } },
  });
  if (!pr) throw new PayoutError(404, 'Payment request not found');
  return pr;
}

function assertPlan(plan: PayoutPlan, amount: unknown) {
  if (Number(plan.amount) !== Number(amount)) throw new PayoutError(400, `Payment amount must match the approved amount of ${amount}`);
  if (!plan.bankAccountId && !plan.cashAccountId) throw new PayoutError(400, 'Choose the bank or cash account the payment is made from');
  if (plan.bankAccountId && plan.cashAccountId) throw new PayoutError(400, 'Choose either a bank account or a cash account, not both');
}

/** Initiate: the approved payment is handed to the bank team. */
export async function initiatePayout(args: { projectId: string; paymentRequestId: string; actorId: string; plan: PayoutPlan; precheck?: () => Promise<void> }) {
  const { projectId, paymentRequestId, actorId, plan } = args;
  const pr = await loadRequest(projectId, paymentRequestId);
  if (pr.status !== PaymentStatus.APPROVED) throw new PayoutError(400, `Payment request must be APPROVED. Current status: ${pr.status}`);
  if (pr.payments.length > 0) throw new PayoutError(409, 'Payment has already been recorded');
  assertPlan(plan, pr.amount);
  if (args.precheck) await args.precheck();
  try {
    await prisma.$transaction(async (tx) => {
      await tx.paymentPayout.create({
        data: { projectId, paymentRequestId, stage: 'AWAITING_AUTHORIZATION', plan: plan as Prisma.InputJsonValue, attempts: 1, initiatedBy: actorId },
      });
      await tx.paymentPayoutEvent.create({ data: { projectId, paymentRequestId, type: 'INITIATED', attempt: 1, actorId } });
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new PayoutError(409, 'A payout has already been started for this payment');
    throw err;
  }
  await logAudit({ userId: actorId, action: AuditAction.UPDATE, entityType: 'PAYMENT_REQUEST', entityId: paymentRequestId, projectId, oldValue: { payout: null }, newValue: { payout: 'AWAITING_AUTHORIZATION' } });
  void notifyHolders(Permission.AUTHORIZE_PAYOUT, actorId, 'Payment awaiting bank authorisation', `${pr.paymentCode} (${rupees(pr.amount)}${pr.vendor?.name ? `, ${pr.vendor.name}` : ''}) is ready to authorise at the bank.`, paymentRequestId);
}

/** Authorise: the OTP was completed at the bank and the payment submitted. It is now Payment Initiated. */
export async function authorizePayout(args: { projectId: string; paymentRequestId: string; actorId: string; bankReference?: unknown }) {
  const { projectId, paymentRequestId, actorId } = args;
  const pr = await loadRequest(projectId, paymentRequestId);
  const payout = await prisma.paymentPayout.findUnique({ where: { paymentRequestId } });
  if (!payout) throw new PayoutError(404, 'No payout has been initiated for this payment');
  if (payout.stage !== 'AWAITING_AUTHORIZATION') throw new PayoutError(409, `This payment is ${payout.stage}, not waiting for authorisation`);
  if (payout.initiatedBy === actorId) throw new PayoutError(403, 'The person who initiated a payment cannot also authorise it');
  const bankReference = clean(args.bankReference);
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.paymentPayout.updateMany({
      where: { paymentRequestId, stage: payout.stage },
      data: { stage: 'PAYMENT_INITIATED', authorizedBy: actorId, authorizedAt: new Date(), bankReference },
    });
    if (claimed.count !== 1) throw new PayoutError(409, 'This payment was just updated by someone else');
    await tx.paymentPayoutEvent.create({ data: { projectId, paymentRequestId, type: 'AUTHORIZED', attempt: payout.attempts, actorId, bankReference } });
  });
  await logAudit({ userId: actorId, action: AuditAction.UPDATE, entityType: 'PAYMENT_REQUEST', entityId: paymentRequestId, projectId, oldValue: { payout: payout.stage }, newValue: { payout: 'PAYMENT_INITIATED', bankReference } });
  void notifyHolders(Permission.VERIFY_PAYOUT, actorId, 'Payment needs verification', `${pr.paymentCode} (${rupees(pr.amount)}) was submitted to the bank. Verify it against the bank transactions.`, paymentRequestId);
}

export type VerifyOutcome = { id: string; ok: true; status: 'PAID' | 'PAYMENT_RETURNED' } | { id: string; ok: false; error: string };

/**
 * Verify against the bank: PAID records the payment (through `record`) and marks it paid; RETURNED stores the
 * reason and hands it back to the initiator. `record` posts the voucher, so a refusal there leaves the payout unverified.
 */
export async function verifyPayout(args: {
  projectId: string;
  paymentRequestId: string;
  actorId: string;
  result: 'PAID' | 'RETURNED';
  bankReference?: unknown;
  reason?: unknown;
  record: (plan: PayoutPlan) => Promise<void>;
}) {
  const { projectId, paymentRequestId, actorId, result } = args;
  const pr = await loadRequest(projectId, paymentRequestId);
  const payout = await prisma.paymentPayout.findUnique({ where: { paymentRequestId } });
  if (!payout) throw new PayoutError(404, 'No payout has been initiated for this payment');
  if (payout.stage !== 'PAYMENT_INITIATED' && payout.stage !== 'REPAYMENT_INITIATED') throw new PayoutError(409, `This payment is ${payout.stage}, not waiting for verification`);
  const fromStage = payout.stage;
  if (payout.initiatedBy === actorId || payout.authorizedBy === actorId) throw new PayoutError(403, 'The person who initiated or authorised a payment cannot also verify it');
  const bankReference = clean(args.bankReference) ?? payout.bankReference;

  if (result === 'RETURNED') {
    const reason = clean(args.reason);
    if (!reason || reason.length < RETURN_REASON_MIN) throw new PayoutError(400, 'Enter the reason the payment failed or was returned');
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.paymentPayout.updateMany({
        where: { paymentRequestId, stage: fromStage },
        data: { stage: 'PAYMENT_RETURNED', returnReason: reason, bankReference, verifiedBy: actorId, verifiedAt: new Date() },
      });
      if (claimed.count !== 1) throw new PayoutError(409, 'This payment was just updated by someone else');
      await tx.paymentPayoutEvent.create({ data: { projectId, paymentRequestId, type: 'RETURNED', attempt: payout.attempts, actorId, bankReference, reason } });
    });
    await logAudit({ userId: actorId, action: AuditAction.UPDATE, entityType: 'PAYMENT_REQUEST', entityId: paymentRequestId, projectId, oldValue: { payout: fromStage }, newValue: { payout: 'PAYMENT_RETURNED', reason } });
    void notifyHolders(Permission.INITIATE_PAYOUT, actorId, 'Payment returned: repay', `${pr.paymentCode} (${rupees(pr.amount)}) was returned: ${reason}`, paymentRequestId, [payout.initiatedBy]);
    return 'PAYMENT_RETURNED' as const;
  }

  // PAID: claim the verification first so two people cannot record it twice, then post the payment.
  const claimed = await prisma.paymentPayout.updateMany({
    where: { paymentRequestId, stage: fromStage },
    data: { stage: 'PAID', bankReference, verifiedBy: actorId, verifiedAt: new Date() },
  });
  if (claimed.count !== 1) throw new PayoutError(409, 'This payment was just updated by someone else');
  try {
    const plan = payout.plan as unknown as PayoutPlan;
    await args.record({ ...plan, reference: bankReference ?? clean(plan.reference) });
  } catch (err) {
    await prisma.paymentPayout.updateMany({ where: { paymentRequestId, stage: 'PAID' }, data: { stage: fromStage, verifiedBy: null, verifiedAt: null } });
    throw err;
  }
  await prisma.paymentPayoutEvent.create({ data: { projectId, paymentRequestId, type: 'VERIFIED_PAID', attempt: payout.attempts, actorId, bankReference } });
  return 'PAID' as const;
}

/** Repay: only a payment Shafi verified as returned (so the original is known not to have gone through). */
export async function repayPayout(args: { projectId: string; paymentRequestId: string; actorId: string; plan?: PayoutPlan; originalNotDebited: boolean }) {
  const { projectId, paymentRequestId, actorId } = args;
  const pr = await loadRequest(projectId, paymentRequestId);
  const payout = await prisma.paymentPayout.findUnique({ where: { paymentRequestId } });
  if (!payout) throw new PayoutError(404, 'No payout has been initiated for this payment');
  if (payout.stage !== 'PAYMENT_RETURNED') throw new PayoutError(409, 'Only a payment verified as returned can be repaid. The original transaction must be checked first.');
  if (pr.payments.length > 0 || pr.status !== PaymentStatus.APPROVED) throw new PayoutError(409, 'This payment has already been recorded as paid');
  if (!args.originalNotDebited) throw new PayoutError(400, 'Confirm the original transaction did not debit the account');
  const plan = args.plan ?? (payout.plan as unknown as PayoutPlan);
  assertPlan(plan, pr.amount);
  const attempt = payout.attempts + 1;
  await prisma.$transaction(async (tx) => {
    const claimed = await tx.paymentPayout.updateMany({
      where: { paymentRequestId, stage: 'PAYMENT_RETURNED' },
      data: { stage: 'REPAYMENT_INITIATED', plan: plan as Prisma.InputJsonValue, attempts: attempt, initiatedBy: actorId, initiatedAt: new Date(), authorizedBy: null, authorizedAt: null, bankReference: clean(plan.reference), verifiedBy: null, verifiedAt: null },
    });
    if (claimed.count !== 1) throw new PayoutError(409, 'This payment was just updated by someone else');
    await tx.paymentPayoutEvent.create({ data: { projectId, paymentRequestId, type: 'REPAYMENT_INITIATED', attempt, actorId } });
  });
  await logAudit({ userId: actorId, action: AuditAction.UPDATE, entityType: 'PAYMENT_REQUEST', entityId: paymentRequestId, projectId, oldValue: { payout: 'PAYMENT_RETURNED' }, newValue: { payout: 'REPAYMENT_INITIATED', attempt } });
  void notifyHolders(Permission.VERIFY_PAYOUT, actorId, 'Repayment to verify', `${pr.paymentCode} (${rupees(pr.amount)}) was paid again. Verify it against the bank next morning.`, paymentRequestId);
}
