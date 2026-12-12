/**
 * The one register of bills, shared by every module that takes a bill: vendor invoices, site
 * bills, vouchers that book a vendor payable and the receipts of material requests.
 *
 * Writes go through registerBill (inside the transaction that saves the record). Anything that
 * moves a bill forward (approve, post to books, pay) calls assertBillProcessable first.
 * Rules: bill-rules.ts. A record that was deleted, rejected or cancelled stops counting the next
 * time it is met, so cancelling or reversing is how a duplicate is resolved.
 */
import { createHash } from 'crypto';
import { Prisma, type BillIdentity } from '@prisma/client';
import { VoucherType } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { getStorageService } from './storage.service';
import {
  compareBills,
  financialYear,
  gstinKey,
  identityKey,
  looseKey,
  nameKey,
  numberKey,
  REASONS,
  type BillFacts,
  type BillSourceType,
  type DuplicateLevel,
  type ReasonCode,
} from './bill-rules';

type Db = Prisma.TransactionClient;

export interface BillInput {
  projectId: string;
  sourceType: BillSourceType;
  sourceId?: string | null;
  reference?: string | null;
  vendorId?: string | null;
  vendorName?: string | null;
  gstin?: string | null;
  billNumber?: string | null;
  billDate: Date;
  amount: number;
  poId?: string | null;
  fileHashes?: string[];
  textHashes?: string[];
  createdBy?: string | null;
}

export interface BillMatch {
  identity: BillIdentity;
  level: DuplicateLevel;
  codes: ReasonCode[];
}

export const reasonText = (codes: ReasonCode[]) => codes.map((c) => REASONS[c]).join('; ');

export type BlockCode = 'DUPLICATE_BILL' | 'SUSPECTED_DUPLICATE_BILL' | 'DUPLICATE_BILL_HELD';

const MESSAGES: Record<BlockCode, (ref: string) => string> = {
  DUPLICATE_BILL: (ref) => `This bill is already registered as ${ref}. It cannot be entered again.`,
  SUSPECTED_DUPLICATE_BILL: (ref) => `This bill looks like ${ref}. It can only be saved for duplicate review.`,
  DUPLICATE_BILL_HELD: (ref) => `This bill is held as a duplicate of ${ref}. It cannot be approved or paid until finance resolves it.`,
};

export class BillDuplicateError extends Error {
  status = 409;
  constructor(
    readonly code: BlockCode,
    readonly bill: { projectId: string; reference?: string | null; billNumber?: string | null; vendorName?: string | null; amount?: number },
    readonly match: BillIdentity | null,
    readonly reason: string,
  ) {
    super(MESSAGES[code](match?.reference ?? 'another bill'));
  }
}

// ── documents ──────────────────────────────────────────────────────────────

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
/** Shorter text is too generic (a blank form, a letterhead) to mean the same bill. */
const MIN_TEXT = 200;

export async function digestFiles(files: Array<{ buffer: Buffer; mimetype: string }>): Promise<{ fileHashes: string[]; textHashes: string[] }> {
  const fileHashes: string[] = [];
  const textHashes: string[] = [];
  for (const f of files) {
    fileHashes.push(sha(f.buffer));
    if (f.mimetype !== 'application/pdf') continue;
    try {
      const { tryExtractPdfText } = await import('./ocr.service.js');
      const text = (await tryExtractPdfText(f.buffer, 3))?.toLowerCase().replace(/\s+/g, '') ?? '';
      if (text.length >= MIN_TEXT) textHashes.push(sha(text));
    } catch {
      /* unreadable PDF: the file hash still applies */
    }
  }
  return { fileHashes: [...new Set(fileHashes)], textHashes: [...new Set(textHashes)] };
}

/** Hashes of files already stored; uses the fingerprint taken at upload, else reads the file. */
async function storedHashes(db: Db, paths: string[], readMissing: boolean): Promise<string[]> {
  if (!paths.length) return [];
  const rows = await db.fileFingerprint.findMany({ where: { filePath: { in: paths } }, select: { filePath: true, sha256: true } });
  const out = new Set(rows.map((r) => r.sha256));
  if (readMissing) {
    const known = new Set(rows.map((r) => r.filePath));
    for (const path of paths.filter((p) => !known.has(p))) {
      try {
        out.add(sha(await getStorageService().getFile(path)));
      } catch {
        /* file no longer readable */
      }
    }
  }
  return [...out];
}

// ── sources ────────────────────────────────────────────────────────────────

const DEAD_MPR = ['CANCELLED', 'REJECTED'];

/** Which of these register rows still point at a live record. */
async function liveSourceIds(db: Db, rows: Array<{ sourceType: string; sourceId: string }>): Promise<Set<string>> {
  const ids = (...types: BillSourceType[]) => rows.filter((r) => (types as string[]).includes(r.sourceType)).map((r) => r.sourceId);
  const invoiceIds = ids('VENDOR_INVOICE');
  const mprIds = ids('SITE_BILL', 'REQUEST_RECEIPT');
  const voucherIds = ids('VOUCHER');
  const expenseIds = ids('EXPENSE');
  const [invoices, mprs, vouchers, expenses] = await Promise.all([
    invoiceIds.length
      ? db.vendorInvoice.findMany({ where: { id: { in: invoiceIds }, deletedAt: null, verificationStatus: { not: 'REJECTED' } }, select: { id: true } })
      : [],
    mprIds.length
      ? db.materialPurchaseRequest.findMany({ where: { id: { in: mprIds }, deletedAt: null, status: { notIn: DEAD_MPR } }, select: { id: true } })
      : [],
    voucherIds.length
      ? db.journalVoucher.findMany({ where: { id: { in: voucherIds }, deletedAt: null, status: { notIn: ['CANCELLED', 'REJECTED'] } }, select: { id: true } })
      : [],
    expenseIds.length
      ? db.paymentRequest.findMany({ where: { id: { in: expenseIds }, deletedAt: null, status: { notIn: DEAD_MPR } }, select: { id: true } })
      : [],
  ]);
  return new Set([...invoices, ...mprs, ...vouchers, ...expenses].map((r) => r.id));
}

/** The vendor payable booked by a hand-made purchase / journal voucher, if it books one. */
export async function voucherPayableOf(
  db: Db,
  entries: Array<{ ledgerId: string; credit: number | Prisma.Decimal }>,
): Promise<{ vendorId: string; amount: number } | null> {
  const credits = entries.filter((e) => Number(e.credit) > 0);
  if (!credits.length) return null;
  const ledgers = await db.ledger.findMany({
    where: { id: { in: credits.map((e) => e.ledgerId) }, linkedEntityType: 'VENDOR', linkedEntityId: { not: null } },
    select: { id: true, linkedEntityId: true },
  });
  const vendorId = ledgers[0]?.linkedEntityId;
  if (!vendorId) return null;
  const mine = new Set(ledgers.filter((l) => l.linkedEntityId === vendorId).map((l) => l.id));
  return { vendorId, amount: credits.filter((e) => mine.has(e.ledgerId)).reduce((s, e) => s + Number(e.credit), 0) };
}

/** Rebuilds what the register should hold for an existing record. */
export async function billFromSource(
  db: Db,
  sourceType: BillSourceType,
  sourceId: string,
  opts: { readFiles?: boolean; billNumber?: string | null } = {},
): Promise<BillInput | null> {
  const read = !!opts.readFiles;
  if (sourceType === 'EXPENSE') {
    // An expense claim names no vendor; its bill is identified by the document alone.
    const pr = await db.paymentRequest.findFirst({
      where: { id: sourceId, type: 'EXPENSE', deletedAt: null, status: { notIn: DEAD_MPR }, filePath: { not: null } },
    });
    if (!pr) return null;
    return {
      projectId: pr.projectId,
      sourceType,
      sourceId,
      reference: pr.paymentCode,
      billDate: pr.expenseDate ?? pr.createdAt,
      amount: Number(pr.amount),
      fileHashes: await storedHashes(db, [pr.filePath!], read),
      createdBy: pr.createdBy,
    };
  }
  if (sourceType === 'VENDOR_INVOICE') {
    const inv = await db.vendorInvoice.findFirst({
      where: { id: sourceId, deletedAt: null, verificationStatus: { not: 'REJECTED' } },
      include: { vendor: { select: { name: true, gstNumber: true } } },
    });
    if (!inv) return null;
    const attachments = await db.attachment.findMany({
      where: { entityType: { in: ['VENDOR_INVOICE', 'INVOICE'] }, entityId: inv.id },
      select: { filePath: true },
    });
    return {
      projectId: inv.projectId,
      sourceType,
      sourceId,
      reference: inv.invoiceCode,
      vendorId: inv.vendorId,
      vendorName: inv.vendor?.name,
      gstin: inv.vendor?.gstNumber,
      // An invoice saved without a number carries its own code; that is not the vendor's number.
      billNumber: inv.invoiceNumber === inv.invoiceCode ? null : inv.invoiceNumber,
      billDate: inv.date,
      amount: Number(inv.totalAmount),
      poId: inv.poId,
      fileHashes: await storedHashes(db, [inv.filePath, ...attachments.map((a) => a.filePath)].filter((p): p is string => !!p), read),
      createdBy: inv.createdBy,
    };
  }
  if (sourceType === 'SITE_BILL' || sourceType === 'REQUEST_RECEIPT') {
    const mpr = await db.materialPurchaseRequest.findFirst({
      where: { id: sourceId, deletedAt: null, status: { notIn: DEAD_MPR } },
      include: { vendor: { select: { name: true, gstNumber: true } } },
    });
    if (!mpr || (sourceType === 'REQUEST_RECEIPT' && !mpr.receiptFilePath)) return null;
    const site = sourceType === 'SITE_BILL';
    const attachments = site
      ? await db.attachment.findMany({ where: { entityType: 'MATERIAL_PURCHASE_REQUEST', entityId: mpr.id }, select: { filePath: true } })
      : [];
    return {
      projectId: mpr.projectId,
      sourceType,
      sourceId,
      reference: mpr.mprNumber,
      // A site bill's party is the shop on the paper, not the reimbursement vendor.
      vendorId: site ? null : mpr.vendorId,
      vendorName: site ? mpr.billShopName : mpr.vendor?.name,
      gstin: site ? null : mpr.vendor?.gstNumber,
      billNumber: opts.billNumber ?? null,
      billDate: mpr.billDate ?? mpr.date,
      amount: Number(mpr.estimatedTotal ?? 0),
      poId: site ? mpr.sitePoId : null,
      fileHashes: await storedHashes(db, [mpr.receiptFilePath, ...attachments.map((a) => a.filePath)].filter((p): p is string => !!p), read),
      createdBy: mpr.createdBy,
    };
  }
  const jv = await db.journalVoucher.findFirst({
    where: {
      id: sourceId,
      deletedAt: null,
      status: { notIn: ['CANCELLED', 'REJECTED'] },
      voucherType: { in: [VoucherType.PURCHASE, VoucherType.JOURNAL] },
      // Vouchers made from an invoice or a PO book that record's liability; they are not new bills.
      sourceInvoiceId: null,
      sourcePoId: null,
    },
    include: { ledgerEntries: { select: { ledgerId: true, credit: true } } },
  });
  if (!jv) return null;
  const payable = await voucherPayableOf(db, jv.ledgerEntries);
  if (!payable) return null;
  const vendor = await db.vendor.findFirst({ where: { id: payable.vendorId }, select: { name: true, gstNumber: true } });
  return {
    projectId: jv.projectId,
    sourceType,
    sourceId,
    reference: jv.jvNumber,
    vendorId: payable.vendorId,
    vendorName: vendor?.name,
    gstin: vendor?.gstNumber,
    billNumber: opts.billNumber ?? null,
    billDate: jv.date,
    amount: payable.amount,
    createdBy: jv.createdBy,
  };
}

// ── matching ───────────────────────────────────────────────────────────────

function facts(b: BillInput): BillFacts {
  return {
    sourceType: b.sourceType,
    vendorId: b.vendorId ?? null,
    gstin: gstinKey(b.gstin),
    nameKey: nameKey(b.vendorName),
    numberKey: numberKey(b.billNumber),
    looseKey: looseKey(b.billNumber),
    financialYear: financialYear(b.billDate),
    billDate: b.billDate,
    amount: Number(b.amount) || 0,
    poId: b.poId ?? null,
    fileHashes: b.fileHashes ?? [],
    textHashes: b.textHashes ?? [],
  };
}

const rowFacts = (r: BillIdentity): BillFacts => ({
  sourceType: r.sourceType as BillSourceType,
  vendorId: r.vendorId,
  gstin: r.gstin,
  nameKey: r.nameKey,
  numberKey: r.numberKey,
  looseKey: r.looseKey,
  financialYear: r.financialYear,
  billDate: r.billDate,
  amount: Number(r.amount),
  poId: r.poId,
  fileHashes: r.fileHashes,
  textHashes: r.textHashes,
});

/** Requests and site bills that the given PO was raised from: the same purchase, not a copy. */
async function upstreamOf(db: Db, poId: string | null | undefined): Promise<Set<string>> {
  if (!poId) return new Set();
  const [po, siteBills] = await Promise.all([
    db.purchaseOrder.findFirst({ where: { id: poId }, select: { mprId: true, quotation: { select: { mprId: true } } } }),
    db.materialPurchaseRequest.findMany({ where: { sitePoId: poId }, select: { id: true } }),
  ]);
  return new Set([po?.mprId, po?.quotation?.mprId, ...siteBills.map((b) => b.id)].filter((x): x is string => !!x));
}

const isUpstream = (type: string) => type === 'SITE_BILL' || type === 'REQUEST_RECEIPT';

/** Indexed lookups only; at most a few dozen candidate rows are compared. */
export async function findMatches(db: Db, input: BillInput): Promise<BillMatch[]> {
  const f = facts(input);
  const or: Prisma.BillIdentityWhereInput[] = [];
  if (f.numberKey) or.push({ numberKey: f.numberKey });
  if (f.looseKey) or.push({ looseKey: f.looseKey });
  if (f.amount > 0 && f.vendorId) or.push({ vendorId: f.vendorId, amount: f.amount });
  if (f.amount > 0 && f.gstin) or.push({ gstin: f.gstin, amount: f.amount });
  if (f.amount > 0 && f.nameKey) or.push({ nameKey: f.nameKey, amount: f.amount });
  if (f.fileHashes.length) or.push({ fileHashes: { hasSome: f.fileHashes } });
  if (f.textHashes.length) or.push({ textHashes: { hasSome: f.textHashes } });
  if (!or.length) return [];

  const found = await db.billIdentity.findMany({
    where: { projectId: input.projectId, OR: or },
    orderBy: { createdAt: 'asc' },
    take: 200,
  });
  const others = found.filter((r) => !(r.sourceType === input.sourceType && r.sourceId === input.sourceId));
  if (!others.length) return [];

  const live = await liveSourceIds(db, others);
  const dead = others.filter((r) => !live.has(r.sourceId));
  if (dead.length) await db.billIdentity.deleteMany({ where: { id: { in: dead.map((r) => r.id) } } });

  const [upstream, po] = await Promise.all([
    upstreamOf(db, input.poId),
    input.poId ? db.purchaseOrder.findFirst({ where: { id: input.poId }, select: { grandTotal: true } }) : null,
  ]);
  const matches: BillMatch[] = [];
  for (const row of others) {
    if (!live.has(row.sourceId)) continue;
    if (!isUpstream(input.sourceType) && upstream.has(row.sourceId)) continue;
    if (isUpstream(input.sourceType) && !isUpstream(row.sourceType) && input.sourceId && (await upstreamOf(db, row.poId)).has(input.sourceId)) continue;
    const hit = compareBills(f, rowFacts(row), po ? Number(po.grandTotal) : null);
    if (hit) matches.push({ identity: row, ...hit });
  }
  return matches.sort((a, b) => Number(b.level === 'CONFIRMED') - Number(a.level === 'CONFIRMED'));
}

/** Registers the vendor's older invoices that are not in the register yet, oldest first. */
export async function ensureVendorRegistered(db: Db, projectId: string, vendorId: string): Promise<void> {
  const invoices = await db.vendorInvoice.findMany({
    where: { projectId, vendorId, deletedAt: null, verificationStatus: { not: 'REJECTED' } },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
  });
  if (!invoices.length) return;
  const have = await db.billIdentity.findMany({
    where: { sourceType: 'VENDOR_INVOICE', sourceId: { in: invoices.map((i) => i.id) } },
    select: { sourceId: true },
  });
  const known = new Set(have.map((r) => r.sourceId));
  for (const inv of invoices.filter((i) => !known.has(i.id))) {
    const input = await billFromSource(db, 'VENDOR_INVOICE', inv.id);
    if (input) await registerBill(db, { ...input, sourceId: inv.id }, { mode: 'existing' });
  }
}

/** One writer at a time per project, so two people cannot both pass the check. */
export const lockBills = (tx: Db, projectId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bills:${projectId}`}))`;

export interface RegisterOptions {
  /** new: refuse duplicates. existing: record what is there, holding duplicates for review. */
  mode: 'new' | 'existing';
  /** The user chose "Request Review" for a suspected duplicate. */
  requestReview?: boolean;
}

/** The same refusals as registerBill, before any file is stored. */
export async function precheckBill(input: BillInput, requestReview: boolean): Promise<void> {
  if (input.vendorId) await ensureVendorRegistered(prisma, input.projectId, input.vendorId);
  const top = (await findMatches(prisma, input))[0];
  if (!top || (top.level === 'SUSPECTED' && requestReview)) return;
  throw new BillDuplicateError(
    top.level === 'CONFIRMED' ? 'DUPLICATE_BILL' : 'SUSPECTED_DUPLICATE_BILL',
    { projectId: input.projectId, reference: input.reference, billNumber: input.billNumber, vendorName: input.vendorName, amount: input.amount },
    top.identity,
    reasonText(top.codes),
  );
}

export async function registerBill(db: Db, input: BillInput & { sourceId: string }, opts: RegisterOptions) {
  if (opts.mode === 'new') {
    await lockBills(db, input.projectId);
    if (input.vendorId) await ensureVendorRegistered(db, input.projectId, input.vendorId);
  }
  const f = facts(input);
  const where = { sourceType_sourceId: { sourceType: input.sourceType, sourceId: input.sourceId } };
  const existing = await db.billIdentity.findUnique({ where });
  const matches = await findMatches(db, input);
  const top = matches[0] ?? null;

  // A finance decision stands while the bill's identifying facts are unchanged.
  const unchanged =
    !!existing &&
    existing.numberKey === f.numberKey &&
    Number(existing.amount) === f.amount &&
    existing.financialYear === f.financialYear &&
    f.fileHashes.every((h) => existing.fileHashes.includes(h));
  const released = unchanged && existing!.status === 'RELEASED' && top?.level !== 'CONFIRMED';
  const confirmedByReviewer = !!existing && existing.status === 'CONFIRMED' && !!existing.reviewedBy && unchanged;

  if (opts.mode === 'new' && top && !released) {
    const bill = { projectId: input.projectId, reference: input.reference, billNumber: input.billNumber, vendorName: input.vendorName, amount: f.amount };
    if (top.level === 'CONFIRMED') throw new BillDuplicateError('DUPLICATE_BILL', bill, top.identity, reasonText(top.codes));
    if (!opts.requestReview) throw new BillDuplicateError('SUSPECTED_DUPLICATE_BILL', bill, top.identity, reasonText(top.codes));
  }

  const status = confirmedByReviewer ? 'CONFIRMED' : released ? 'RELEASED' : !top ? 'CLEAR' : top.level === 'CONFIRMED' ? 'CONFIRMED' : 'REVIEW';
  const data = {
    projectId: input.projectId,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    reference: input.reference ?? input.sourceId,
    vendorId: f.vendorId,
    vendorName: input.vendorName ?? null,
    gstin: f.gstin,
    nameKey: f.nameKey,
    billNumber: input.billNumber?.trim() || null,
    numberKey: f.numberKey,
    looseKey: f.looseKey,
    financialYear: f.financialYear,
    billDate: f.billDate,
    amount: f.amount,
    poId: f.poId,
    fileHashes: f.fileHashes,
    textHashes: f.textHashes.length ? f.textHashes : (existing?.textHashes ?? []),
    // A confirmed copy does not hold the identity; the first bill keeps it.
    identityKey: status === 'CONFIRMED' ? null : identityKey(f),
    status,
    matchIdentityId: status === 'CLEAR' ? null : (top?.identity.id ?? existing?.matchIdentityId ?? null),
    reason: status === 'CLEAR' ? null : top ? reasonText(top.codes) : (existing?.reason ?? null),
    ...(status === 'CLEAR' || status === 'REVIEW' ? { reviewedBy: null, reviewedAt: null, justification: null } : {}),
  };
  const identity = await db.billIdentity.upsert({
    where,
    create: { ...data, createdBy: input.createdBy ?? null },
    update: data,
  });
  return { identity, match: top };
}

/**
 * Throws unless this record's bill may be approved, booked or paid. Records not in the register
 * yet (older data) are assessed on the spot.
 */
export async function assertBillProcessable(db: Db, sourceType: BillSourceType, sourceId: string): Promise<void> {
  const where = { sourceType_sourceId: { sourceType, sourceId } };
  let row = await db.billIdentity.findUnique({ where });
  if (!row) {
    const input = await billFromSource(db, sourceType, sourceId);
    if (!input) return;
    if (input.vendorId) await ensureVendorRegistered(db, input.projectId, input.vendorId);
    row = (await registerBill(db, { ...input, sourceId }, { mode: 'existing' })).identity;
  }
  if (row.status !== 'REVIEW' && row.status !== 'CONFIRMED') return;

  let match = row.matchIdentityId ? await db.billIdentity.findUnique({ where: { id: row.matchIdentityId } }) : null;
  if (match && !(await liveSourceIds(db, [match])).has(match.sourceId)) match = null;
  if (!match && !row.reviewedBy) {
    // The other bill was cancelled or reversed: judge this one again.
    const input = await billFromSource(db, sourceType, sourceId, { billNumber: row.billNumber });
    if (!input) return;
    row = (await registerBill(db, { ...input, sourceId }, { mode: 'existing' })).identity;
    if (row.status !== 'REVIEW' && row.status !== 'CONFIRMED') return;
    match = row.matchIdentityId ? await db.billIdentity.findUnique({ where: { id: row.matchIdentityId } }) : null;
  }
  throw new BillDuplicateError(
    'DUPLICATE_BILL_HELD',
    { projectId: row.projectId, reference: row.reference, billNumber: row.billNumber, vendorName: row.vendorName, amount: Number(row.amount) },
    match,
    row.reason ?? 'Marked as a duplicate by finance',
  );
}

/** The bills behind vouchers being settled: the voucher's own payable, or its source invoice. */
export async function assertVoucherBillsProcessable(db: Db, voucherIds: string[]): Promise<void> {
  const vouchers = await db.journalVoucher.findMany({ where: { id: { in: voucherIds } }, select: { id: true, sourceInvoiceId: true } });
  for (const v of vouchers) {
    if (v.sourceInvoiceId) await assertBillProcessable(db, 'VENDOR_INVOICE', v.sourceInvoiceId);
    else await assertBillProcessable(db, 'VOUCHER', v.id);
  }
}

/** The bill(s) a payment request pays. */
export async function assertRequestBillsProcessable(
  db: Db,
  pr: { id?: string; type?: string; invoiceId?: string | null; poId?: string | null; allocations?: Array<{ journalVoucherId: string }> },
): Promise<void> {
  if (pr.type === 'EXPENSE' && pr.id) await assertBillProcessable(db, 'EXPENSE', pr.id);
  if (pr.invoiceId) await assertBillProcessable(db, 'VENDOR_INVOICE', pr.invoiceId);
  if (pr.poId) {
    const siteBills = await db.materialPurchaseRequest.findMany({
      where: { sitePoId: pr.poId, isSiteBill: true, deletedAt: null },
      select: { id: true },
    });
    for (const b of siteBills) await assertBillProcessable(db, 'SITE_BILL', b.id);
    // A receipt uploaded on the material request behind this PO.
    const po = await db.purchaseOrder.findFirst({ where: { id: pr.poId }, select: { mprId: true, quotation: { select: { mprId: true } } } });
    const mprId = po?.mprId ?? po?.quotation?.mprId;
    if (mprId) await assertBillProcessable(db, 'REQUEST_RECEIPT', mprId);
  }
  if (pr.allocations?.length) await assertVoucherBillsProcessable(db, pr.allocations.map((a) => a.journalVoucherId));
}

/**
 * One bank transfer or cheque cannot be recorded twice: same reference, vendor and amount.
 * A cheque split into different amounts across bills is fine.
 */
export async function assertPaymentReferenceUnused(
  db: Db,
  args: { projectId: string; vendorId: string | null | undefined; reference: string | null | undefined; amount: number; paymentRequestId: string },
): Promise<void> {
  const reference = args.reference?.trim();
  if (!reference || !args.vendorId) return;
  await lockBills(db, args.projectId);
  const twin = await db.payment.findFirst({
    where: {
      reference: { equals: reference, mode: 'insensitive' },
      amount: args.amount,
      status: { not: 'CANCELLED' },
      paymentRequestId: { not: args.paymentRequestId },
      paymentRequest: { projectId: args.projectId, vendorId: args.vendorId, deletedAt: null },
    },
    select: { paymentRequest: { select: { paymentCode: true } } },
  });
  if (twin) {
    throw new BillDuplicateError(
      'DUPLICATE_BILL',
      { projectId: args.projectId, reference, amount: args.amount },
      null,
      `Payment reference ${reference} for this amount is already recorded on ${twin.paymentRequest.paymentCode}`,
    );
  }
}

/** Reads the uploaded document locally (no paid service) and holds the bill if it shows another bill's number. */
export async function crossCheckDocument(sourceType: BillSourceType, sourceId: string, file: { buffer: Buffer; mimetype: string }): Promise<void> {
  try {
    const { extractFromFile } = await import('./ocr.service.js');
    const read = (await extractFromFile(file.buffer, file.mimetype, 'INVOICE', { localOnly: true })) as { invoiceNumber?: string | null };
    const row = await prisma.billIdentity.findUnique({ where: { sourceType_sourceId: { sourceType, sourceId } } });
    const seen = numberKey(read.invoiceNumber);
    // Very short readings are usually OCR noise.
    if (!row || row.status !== 'CLEAR' || !seen || seen === row.numberKey || seen.replace(/-/g, '').length < 4) return;
    const other = await prisma.billIdentity.findFirst({
      where: {
        projectId: row.projectId,
        numberKey: seen,
        id: { not: row.id },
        OR: [{ vendorId: row.vendorId ?? undefined }, { nameKey: row.nameKey ?? undefined }],
      },
    });
    if (!other) return;
    await prisma.billIdentity.update({
      where: { id: row.id },
      data: {
        status: 'REVIEW',
        matchIdentityId: other.id,
        reason: `The uploaded document appears to show bill number ${read.invoiceNumber}, which is ${other.reference} (read by OCR, please check)`,
      },
    });
    const { notifyFinance } = await import('./duplicate-attempts.service.js');
    await notifyFinance(row.projectId, null, 'Bill held for duplicate review', `${row.reference}: the document shows the number of ${other.reference}.`);
  } catch (err) {
    console.error('[Duplicates] document reading failed:', err instanceof Error ? err.message : err);
  }
}

// ── older records ──────────────────────────────────────────────────────────

/** Registers every record not yet in the register, oldest first. Only writes the register. */
export async function scanExistingBills(projectId?: string, opts: { readFiles?: boolean } = {}): Promise<number> {
  const scope = { deletedAt: null, ...(projectId ? { projectId } : {}) };
  const [invoices, mprs, vouchers, expenses, known] = await Promise.all([
    prisma.vendorInvoice.findMany({ where: { ...scope, verificationStatus: { not: 'REJECTED' } }, select: { id: true, createdAt: true } }),
    prisma.materialPurchaseRequest.findMany({
      where: { ...scope, status: { notIn: DEAD_MPR }, OR: [{ isSiteBill: true }, { receiptFilePath: { not: null } }] },
      select: { id: true, createdAt: true, isSiteBill: true },
    }),
    prisma.journalVoucher.findMany({
      where: { ...scope, status: 'POSTED', voucherType: { in: [VoucherType.PURCHASE, VoucherType.JOURNAL] }, sourceInvoiceId: null, sourcePoId: null },
      select: { id: true, createdAt: true },
    }),
    prisma.paymentRequest.findMany({
      where: { ...scope, type: 'EXPENSE', status: { notIn: DEAD_MPR }, filePath: { not: null } },
      select: { id: true, createdAt: true },
    }),
    prisma.billIdentity.findMany({ where: projectId ? { projectId } : {}, select: { sourceId: true } }),
  ]);
  const done = new Set(known.map((k) => k.sourceId));
  const todo: Array<{ type: BillSourceType; id: string; createdAt: Date }> = [
    ...invoices.map((r) => ({ type: 'VENDOR_INVOICE' as const, id: r.id, createdAt: r.createdAt })),
    ...mprs.map((r) => ({ type: (r.isSiteBill ? 'SITE_BILL' : 'REQUEST_RECEIPT') as BillSourceType, id: r.id, createdAt: r.createdAt })),
    ...vouchers.map((r) => ({ type: 'VOUCHER' as const, id: r.id, createdAt: r.createdAt })),
    ...expenses.map((r) => ({ type: 'EXPENSE' as const, id: r.id, createdAt: r.createdAt })),
  ]
    .filter((r) => !done.has(r.id))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  let added = 0;
  for (const r of todo) {
    try {
      const input = await billFromSource(prisma, r.type, r.id, { readFiles: opts.readFiles });
      if (!input) continue;
      await registerBill(prisma, { ...input, sourceId: r.id }, { mode: 'existing' });
      added += 1;
    } catch (err) {
      console.error(`[Duplicates] could not register ${r.type} ${r.id}:`, err instanceof Error ? err.message : err);
    }
  }
  return added;
}

export function startBillRegisterBackfill(): void {
  setTimeout(() => {
    scanExistingBills(undefined, { readFiles: true })
      .then((n) => n && console.log(`[Duplicates] ${n} existing bills added to the bill register`))
      .catch((err) => console.error('[Duplicates] backfill failed:', err));
  }, 5000).unref?.();
}
