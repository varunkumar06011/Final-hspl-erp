/**
 * One payment against several payable vouchers (PURCHASE / JOURNAL vouchers that credit a vendor).
 *
 * The payment is an ordinary payment request of type VOUCHERS with one `PaymentAllocation` per
 * voucher. Nothing about a voucher's balance is stored: paid / outstanding are always derived from
 * the allocations of PAID requests plus what the older flows already paid on the voucher's invoice
 * or PO, so cancelling a payment voucher puts the balances back by itself.
 */
import { Prisma } from '@prisma/client';
import { PaymentStatus, VoucherSettlementStatus, VoucherType, VOUCHER_PAYMENT_TYPE } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { getInvoicePaymentSummary, recalcInvoicePaymentStatus } from './invoice-payment.service';

type Db = Prisma.TransactionClient | typeof prisma;

const PAYABLE_VOUCHER_TYPES: string[] = [VoucherType.PURCHASE, VoucherType.JOURNAL];
/** Raised but not recorded yet: their amounts are held so the same money cannot be requested twice. */
const OPEN_STATUSES: string[] = [PaymentStatus.PENDING, PaymentStatus.APPROVED];

const paise = (n: unknown) => Math.round(Number(n) * 100);
const rupees = (p: number) => p / 100;

export interface PayableVoucher {
  id: string;
  vendorId: string;
  jvNumber: string;
  date: Date;
  description: string | null;
  voucherType: string;
  total: number;
  paid: number;
  outstanding: number;
  /** Held by other payments that are raised but not recorded. */
  reserved: number;
  /** What a new payment may still take. */
  available: number;
  status: VoucherSettlementStatus;
  invoiceId: string | null;
  poId: string | null;
  budgetHeadId: string | null;
}

export interface AllocationInput {
  voucherId: string;
  amount: number;
}

function fail(status: number, message: string): never {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  throw error;
}

function addTo(map: Map<string, number>, key: string, value: number) {
  map.set(key, (map.get(key) ?? 0) + value);
}

/** Every payable voucher of these vendors with its balance, oldest first. Settled ones included. */
export async function payableVouchers(
  projectId: string,
  vendorIds: string[],
  opts: { db?: Db; excludeRequestId?: string } = {},
): Promise<PayableVoucher[]> {
  const db = opts.db ?? prisma;
  if (vendorIds.length === 0) return [];
  const ledgers = await db.ledger.findMany({
    where: { projectId, linkedEntityType: 'VENDOR', linkedEntityId: { in: vendorIds }, deletedAt: null },
    select: { id: true, linkedEntityId: true },
  });
  if (ledgers.length === 0) return [];
  const vendorOfLedger = new Map(ledgers.map((l) => [l.id, l.linkedEntityId as string]));

  const entries = await db.ledgerEntry.findMany({
    where: {
      ledgerId: { in: ledgers.map((l) => l.id) },
      journalVoucher: { projectId, status: 'POSTED', deletedAt: null, voucherType: { in: PAYABLE_VOUCHER_TYPES } },
    },
    select: {
      ledgerId: true,
      debit: true,
      credit: true,
      journalVoucher: {
        select: { id: true, jvNumber: true, date: true, description: true, voucherType: true, sourcePoId: true, sourceInvoiceId: true },
      },
    },
  });

  // What each voucher adds to (or takes off) the vendor's payable.
  type Net = { vendorId: string; voucher: (typeof entries)[number]['journalVoucher']; net: number };
  const nets = new Map<string, Net>();
  for (const e of entries) {
    const vendorId = vendorOfLedger.get(e.ledgerId)!;
    const key = `${vendorId}:${e.journalVoucher.id}`;
    const row = nets.get(key) ?? { vendorId, voucher: e.journalVoucher, net: 0 };
    row.net += paise(e.credit) - paise(e.debit);
    nets.set(key, row);
  }

  // A PO or invoice can have several vouchers (a PO revised after approval), settled together.
  const groups = new Map<string, Net[]>();
  for (const row of nets.values()) {
    const v = row.voucher;
    const source = v.sourcePoId ? `po:${v.sourcePoId}` : v.sourceInvoiceId ? `inv:${v.sourceInvoiceId}` : `jv:${v.id}`;
    const key = `${row.vendorId}:${source}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const rows of groups.values()) {
    rows.sort((a, b) => a.voucher.date.getTime() - b.voucher.date.getTime() || a.voucher.jvNumber.localeCompare(b.voucher.jvNumber));
    // Downward revisions come off the newest vouchers first.
    let reduction = rows.reduce((s, r) => s + (r.net < 0 ? -r.net : 0), 0);
    for (let i = rows.length - 1; i >= 0 && reduction > 0; i--) {
      if (rows[i].net <= 0) continue;
      const cut = Math.min(rows[i].net, reduction);
      rows[i].net -= cut;
      reduction -= cut;
    }
  }

  const poIds = [...new Set([...nets.values()].map((r) => r.voucher.sourcePoId).filter((x): x is string => !!x))];
  const sourceInvoiceIds = [
    ...new Set([...nets.values()].filter((r) => !r.voucher.sourcePoId).map((r) => r.voucher.sourceInvoiceId).filter((x): x is string => !!x)),
  ];
  const voucherIds = [...nets.values()].filter((r) => r.net > 0).map((r) => r.voucher.id);

  const [invoices, pos, allocations] = await Promise.all([
    db.vendorInvoice.findMany({
      where: { OR: [{ id: { in: sourceInvoiceIds } }, { poId: { in: poIds } }], deletedAt: null },
      select: { id: true, poId: true, advancePaid: true, purchaseOrder: { select: { budgetHeadId: true } } },
    }),
    db.purchaseOrder.findMany({ where: { id: { in: poIds } }, select: { id: true, budgetHeadId: true } }),
    db.paymentAllocation.findMany({
      where: {
        journalVoucherId: { in: voucherIds },
        paymentRequest: {
          deletedAt: null,
          status: { in: [PaymentStatus.PAID, ...OPEN_STATUSES] },
          ...(opts.excludeRequestId ? { id: { not: opts.excludeRequestId } } : {}),
        },
      },
      select: { journalVoucherId: true, amount: true, paymentRequest: { select: { status: true } } },
    }),
  ]);
  const invoiceIds = invoices.map((i) => i.id);

  const [otherRequests, billSettlements] = await Promise.all([
    db.paymentRequest.findMany({
      where: {
        projectId,
        deletedAt: null,
        type: { not: VOUCHER_PAYMENT_TYPE },
        status: { in: [PaymentStatus.PAID, ...OPEN_STATUSES] },
        OR: [{ poId: { in: poIds }, type: 'ADVANCE' }, { invoiceId: { in: invoiceIds } }],
        ...(opts.excludeRequestId ? { id: { not: opts.excludeRequestId } } : {}),
      },
      select: { poId: true, invoiceId: true, type: true, status: true, amount: true },
    }),
    // Bills settled straight from the voucher screen (no payment request behind them).
    db.billSettlement.findMany({
      where: { invoiceId: { in: invoiceIds }, journalVoucher: { status: 'POSTED', deletedAt: null, payments: { none: {} } } },
      select: { invoiceId: true, amount: true },
    }),
  ]);

  const allocPaid = new Map<string, number>();
  const allocOpen = new Map<string, number>();
  for (const a of allocations) {
    addTo(a.paymentRequest.status === PaymentStatus.PAID ? allocPaid : allocOpen, a.journalVoucherId, paise(a.amount));
  }

  const poOfInvoice = new Map(invoices.map((i) => [i.id, i.poId]));
  const poAdvancePaid = new Map<string, number>();
  const poInstalmentsPaid = new Map<string, number>();
  const poClaimed = new Map<string, number>();
  const settled = new Map<string, number>(); // bill settlements, by `po:` / `inv:` source
  const open = new Map<string, number>(); // open invoice / advance requests, by source
  const sourcesOf = (invoiceId: string | null, poId: string | null) => {
    const po = poId ?? (invoiceId ? poOfInvoice.get(invoiceId) : null);
    return [...(po ? [`po:${po}`] : []), ...(invoiceId ? [`inv:${invoiceId}`] : [])];
  };
  for (const i of invoices) if (i.poId) addTo(poClaimed, i.poId, paise(i.advancePaid));
  for (const r of otherRequests) {
    if (OPEN_STATUSES.includes(r.status)) {
      for (const source of sourcesOf(r.invoiceId, r.poId)) addTo(open, source, paise(r.amount));
    } else if (r.type === 'ADVANCE' && r.poId) {
      addTo(poAdvancePaid, r.poId, paise(r.amount));
    } else if (r.invoiceId) {
      const po = poOfInvoice.get(r.invoiceId);
      if (po) addTo(poInstalmentsPaid, po, paise(r.amount));
    }
  }
  for (const s of billSettlements) for (const source of sourcesOf(s.invoiceId, null)) addTo(settled, source, paise(s.amount));

  // Invoice-based vouchers reuse the invoice's own paid-to-date rule.
  const invoicePaid = new Map<string, number>();
  await Promise.all(
    sourceInvoiceIds
      .filter((id) => invoiceIds.includes(id))
      .map(async (id) => {
        const summary = await getInvoicePaymentSummary(id, db === prisma ? undefined : (db as Prisma.TransactionClient));
        invoicePaid.set(id, paise(summary.paidToDate) - paise(summary.allocationsPaid));
      }),
  );

  const result: PayableVoucher[] = [];
  for (const rows of groups.values()) {
    const first = rows[0].voucher;
    const poId = first.sourcePoId;
    const invoiceId = poId ? null : first.sourceInvoiceId;
    const source = poId ? `po:${poId}` : invoiceId ? `inv:${invoiceId}` : null;
    // Money already paid / held on the PO or invoice by the other flows, spread oldest first.
    let paidPool = 0;
    let openPool = 0;
    if (source) {
      paidPool = poId
        ? Math.max(poAdvancePaid.get(poId) ?? 0, poClaimed.get(poId) ?? 0) + (poInstalmentsPaid.get(poId) ?? 0)
        : (invoicePaid.get(invoiceId!) ?? 0);
      paidPool += settled.get(source) ?? 0;
      openPool = open.get(source) ?? 0;
    }
    const budgetHeadId = poId
      ? (pos.find((p) => p.id === poId)?.budgetHeadId ?? null)
      : (invoices.find((i) => i.id === invoiceId)?.purchaseOrder?.budgetHeadId ?? null);

    for (const { vendorId, voucher, net } of rows) {
      if (net <= 0) continue;
      const own = Math.min(net, allocPaid.get(voucher.id) ?? 0);
      const fromPool = Math.min(net - own, paidPool);
      paidPool -= fromPool;
      const paid = own + fromPool;
      const heldOwn = Math.min(net - paid, allocOpen.get(voucher.id) ?? 0);
      const heldPool = Math.min(net - paid - heldOwn, openPool);
      openPool -= heldPool;
      const reserved = heldOwn + heldPool;
      result.push({
        id: voucher.id,
        vendorId,
        jvNumber: voucher.jvNumber,
        date: voucher.date,
        description: voucher.description,
        voucherType: voucher.voucherType,
        total: rupees(net),
        paid: rupees(paid),
        outstanding: rupees(net - paid),
        reserved: rupees(reserved),
        available: rupees(net - paid - reserved),
        status: paid >= net ? 'PAID' : paid > 0 ? 'PARTIALLY_PAID' : 'UNPAID',
        invoiceId,
        poId,
        budgetHeadId,
      });
    }
  }
  return result.sort((a, b) => a.date.getTime() - b.date.getTime() || a.jvNumber.localeCompare(b.jvNumber));
}

/** What the vendor ledger says is owed. Lower than the vouchers' outstanding = payments nobody linked. */
export async function vendorLedgerPayable(projectId: string, vendorId: string): Promise<number | null> {
  const ledger = await prisma.ledger.findFirst({
    where: { projectId, linkedEntityType: 'VENDOR', linkedEntityId: vendorId, deletedAt: null },
    select: { currentBalance: true },
  });
  return ledger ? Math.max(0, -Number(ledger.currentBalance)) : null;
}

/** One payment per vendor at a time: creating, editing and recording all queue on the vendor row. */
async function lockVendor(tx: Prisma.TransactionClient, vendorId: string) {
  await tx.$queryRaw`SELECT id FROM "vendors" WHERE id = ${vendorId}::uuid FOR UPDATE`;
}

/**
 * Re-check allocations against live balances, inside the transaction that saves or records them.
 * `against: 'available'` for saving a draft, `'outstanding'` for recording the money.
 */
export async function checkAllocations(
  tx: Prisma.TransactionClient,
  args: { projectId: string; vendorId: string; allocations: AllocationInput[]; excludeRequestId?: string; against: 'available' | 'outstanding' },
) {
  await lockVendor(tx, args.vendorId);
  const ids = args.allocations.map((a) => a.voucherId).sort();
  if (new Set(ids).size !== ids.length) fail(400, 'The same voucher is selected twice');
  // Row locks also block a cancel of these vouchers, and invoice / advance payments on the same source.
  for (const id of ids) await tx.$queryRaw`SELECT id FROM "journal_vouchers" WHERE id = ${id}::uuid FOR UPDATE`;

  let vouchers = await payableVouchers(args.projectId, [args.vendorId], { db: tx, excludeRequestId: args.excludeRequestId });
  const picked = vouchers.filter((v) => ids.includes(v.id));
  const invoiceIds = picked.map((v) => v.invoiceId).filter((x): x is string => !!x).sort();
  const poIds = picked.map((v) => v.poId).filter((x): x is string => !!x).sort();
  for (const id of invoiceIds) await tx.$queryRaw`SELECT id FROM "vendor_invoices" WHERE id = ${id}::uuid FOR UPDATE`;
  for (const id of poIds) await tx.$queryRaw`SELECT id FROM "purchase_orders" WHERE id = ${id}::uuid FOR UPDATE`;
  if (invoiceIds.length + poIds.length > 0) {
    vouchers = await payableVouchers(args.projectId, [args.vendorId], { db: tx, excludeRequestId: args.excludeRequestId });
  }

  const byId = new Map(vouchers.map((v) => [v.id, v]));
  let total = 0;
  const rows = args.allocations.map((a) => {
    const v = byId.get(a.voucherId);
    if (!v) fail(400, 'A selected voucher is not an open payable of this vendor (it may be cancelled)');
    const limit = args.against === 'available' ? v.available : v.outstanding;
    if (paise(v.outstanding) <= 0) fail(409, `${v.jvNumber} is already fully paid`);
    if (paise(a.amount) <= 0) fail(400, `${v.jvNumber}: the amount must be greater than zero`);
    if (paise(a.amount) > paise(limit)) {
      const held = args.against === 'available' && v.reserved > 0 ? ` (${v.reserved.toFixed(2)} is held by another unrecorded payment)` : '';
      fail(409, `${v.jvNumber}: ${a.amount.toFixed(2)} is more than the ${limit.toFixed(2)} still payable${held}`);
    }
    total += paise(a.amount);
    return { journalVoucherId: v.id, amount: rupees(paise(a.amount)), invoiceId: v.invoiceId, poId: v.poId, budgetHeadId: v.budgetHeadId };
  });
  return { rows, total: rupees(total) };
}

/** Refuse a second unrecorded payment for exactly the same vouchers and amounts. */
export async function assertNoTwin(
  tx: Prisma.TransactionClient,
  args: { vendorId: string; allocations: AllocationInput[]; excludeRequestId?: string },
) {
  const drafts = await tx.paymentRequest.findMany({
    where: {
      vendorId: args.vendorId,
      type: VOUCHER_PAYMENT_TYPE,
      deletedAt: null,
      status: { in: OPEN_STATUSES },
      ...(args.excludeRequestId ? { id: { not: args.excludeRequestId } } : {}),
    },
    select: { paymentCode: true, allocations: { select: { journalVoucherId: true, amount: true } } },
  });
  const signature = (rows: Array<[string, number]>) => rows.map(([id, p]) => `${id}:${p}`).sort().join('|');
  const wanted = signature(args.allocations.map((a) => [a.voucherId, paise(a.amount)]));
  const twin = drafts.find((d) => signature(d.allocations.map((a) => [a.journalVoucherId, paise(a.amount)])) === wanted);
  if (twin) fail(409, `${twin.paymentCode} already pays exactly these vouchers and is waiting to be recorded`);
}

/** Allocations of a request, re-checked just before the money is recorded. */
export async function assertSettlable(
  tx: Prisma.TransactionClient,
  request: { id: string; projectId: string; vendorId: string | null; amount: unknown },
) {
  if (!request.vendorId) fail(400, 'This payment has no vendor');
  await lockVendor(tx, request.vendorId);
  const allocations = await tx.paymentAllocation.findMany({ where: { paymentRequestId: request.id } });
  if (allocations.length === 0) fail(400, 'This payment has no vouchers linked');
  const { total } = await checkAllocations(tx, {
    projectId: request.projectId,
    vendorId: request.vendorId,
    allocations: allocations.map((a) => ({ voucherId: a.journalVoucherId, amount: Number(a.amount) })),
    excludeRequestId: request.id,
    against: 'outstanding',
  });
  if (paise(total) !== paise(request.amount)) fail(409, 'The payment amount no longer matches its voucher allocations');
  return allocations;
}

/** The amount going to each budget head (`null` = none). */
export function splitByBudgetHead(allocations: Array<{ amount: unknown; budgetHeadId: string | null }>) {
  const split = new Map<string | null, number>();
  for (const a of allocations) split.set(a.budgetHeadId, (split.get(a.budgetHeadId) ?? 0) + paise(a.amount));
  return [...split].map(([budgetHeadId, p]) => ({ budgetHeadId, amount: rupees(p) }));
}

/** Refresh the status of every invoice the allocations touch (directly or through their PO). */
export async function recalcAllocationInvoices(tx: Prisma.TransactionClient, paymentRequestId: string) {
  const allocations = await tx.paymentAllocation.findMany({ where: { paymentRequestId }, select: { invoiceId: true, poId: true } });
  const poIds = allocations.map((a) => a.poId).filter((x): x is string => !!x);
  const ofPos = poIds.length
    ? await tx.vendorInvoice.findMany({ where: { poId: { in: poIds }, deletedAt: null }, select: { id: true } })
    : [];
  const ids = new Set([...allocations.map((a) => a.invoiceId).filter((x): x is string => !!x), ...ofPos.map((i) => i.id)]);
  for (const id of ids) await recalcInvoicePaymentStatus(id, tx);
}

/**
 * An advance recorded on a PO that voucher payments already settled in part must still fit the PO.
 * POs with no voucher payments behave exactly as before.
 */
export async function assertAdvanceFits(tx: Prisma.TransactionClient, poId: string, amount: number) {
  await tx.$queryRaw`SELECT id FROM "purchase_orders" WHERE id = ${poId}::uuid FOR UPDATE`;
  const viaVouchers = await paidThroughVouchers(tx, { poId });
  if (viaVouchers <= 0) return;
  const po = await tx.purchaseOrder.findUnique({ where: { id: poId }, select: { grandTotal: true, totalDeductions: true } });
  const advances = await tx.paymentRequest.aggregate({
    where: { poId, type: 'ADVANCE', status: PaymentStatus.PAID, deletedAt: null },
    _sum: { amount: true },
  });
  const left = paise(po?.grandTotal) - paise(po?.totalDeductions ?? 0) - paise(advances._sum.amount ?? 0) - paise(viaVouchers);
  if (paise(amount) > left + 1) fail(409, `Only ${rupees(Math.max(0, left)).toFixed(2)} is still payable on this PO`);
}

/** Total paid by voucher payments on one PO or invoice. */
export async function paidThroughVouchers(db: Db, where: { poId: string } | { invoiceId: string }): Promise<number> {
  const sum = await db.paymentAllocation.aggregate({
    where: { ...where, paymentRequest: { status: PaymentStatus.PAID, deletedAt: null } },
    _sum: { amount: true },
  });
  return Number(sum._sum.amount ?? 0);
}

/** A payable voucher with a live payment against it must not be cancelled or revalued. */
export async function livePaymentsOnVoucher(db: Db, journalVoucherId: string): Promise<string[]> {
  const rows = await db.paymentAllocation.findMany({
    where: { journalVoucherId, paymentRequest: { deletedAt: null, status: { in: [PaymentStatus.PAID, ...OPEN_STATUSES] } } },
    select: { paymentRequest: { select: { paymentCode: true } } },
  });
  return rows.map((r) => r.paymentRequest.paymentCode);
}

/** Codes of the voucher payments a PAYMENT voucher records. */
export async function voucherPaymentsOf(db: Db, journalVoucherId: string) {
  return db.payment.findMany({
    where: { journalVoucherId, paymentRequest: { type: VOUCHER_PAYMENT_TYPE } },
    select: { id: true, paymentRequestId: true, paymentRequest: { select: { paymentCode: true, status: true } } },
  });
}

/**
 * Called when a PAYMENT voucher is cancelled: the payment it recorded is cancelled too, which puts
 * every linked voucher's balance back. Returns the budget-head amounts the payment itself posted
 * (`null` when the voucher was an existing one linked afterwards, which reverses as usual).
 */
export async function reverseVoucherPayments(tx: Prisma.TransactionClient, journalVoucherId: string) {
  const payments = await voucherPaymentsOf(tx, journalVoucherId);
  if (payments.length === 0) return { requestIds: [] as string[], budget: null };
  const requestIds = [...new Set(payments.map((p) => p.paymentRequestId))];
  await tx.payment.updateMany({ where: { id: { in: payments.map((p) => p.id) } }, data: { status: PaymentStatus.CANCELLED } });
  await tx.paymentRequest.updateMany({ where: { id: { in: requestIds } }, data: { status: PaymentStatus.CANCELLED } });
  const allocations = await tx.paymentAllocation.findMany({ where: { paymentRequestId: { in: requestIds } } });
  for (const id of requestIds) await recalcAllocationInvoices(tx, id);
  const posted = allocations.filter((a) => a.budgetPosted);
  return { requestIds, budget: posted.length ? splitByBudgetHead(posted) : null };
}

/** Money paid against the purchase vouchers of these invoices, by invoice. */
export async function invoicePaidThroughVouchers(invoiceIds: string[]): Promise<Map<string, number>> {
  if (invoiceIds.length === 0) return new Map();
  const rows = await prisma.paymentAllocation.groupBy({
    by: ['invoiceId'],
    where: { invoiceId: { in: invoiceIds }, paymentRequest: { status: 'PAID', deletedAt: null } },
    _sum: { amount: true },
  });
  return new Map(rows.map((r) => [r.invoiceId as string, Number(r._sum.amount ?? 0)]));
}

/**
 * Voucher payments seen from a PO / invoice: one entry per allocation, carrying the allocated share.
 * With no ids given, every allocation of the project that belongs to a PO or an invoice.
 */
export async function allocationsAsPayments(projectId: string, ids?: { poIds: string[]; invoiceIds: string[] }) {
  const rows = await prisma.paymentAllocation.findMany({
    where: {
      OR: ids
        ? [{ poId: { in: ids.poIds } }, { invoiceId: { in: ids.invoiceIds } }]
        : [{ poId: { not: null } }, { invoiceId: { not: null } }],
      paymentRequest: { projectId, deletedAt: null },
    },
    select: {
      poId: true,
      invoiceId: true,
      amount: true,
      paymentRequest: {
        select: { id: true, paymentCode: true, requestNumber: true, type: true, status: true, paymentMode: true, createdAt: true, updatedAt: true },
      },
    },
  });
  return rows.map((r) => ({ ...r.paymentRequest, poId: r.poId, invoiceId: r.invoiceId, amount: r.amount }));
}
