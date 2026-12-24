import { prisma } from '../config/prisma';
import { Prisma } from '@prisma/client';
import { PaymentStatus } from '@hospital-erp/shared';

/**
 * Calculate paid-to-date for an invoice: advance + sum of all PAID payment request amounts.
 * Returns { paidToDate, outstanding, totalAmount, advancePaid, installmentsPaid,
 *           poAdvancePaid, unclaimedAdvance }.
 *
 * poAdvancePaid: total actual PAID advance payment requests on the linked PO.
 * unclaimedAdvance: paid on PO but not yet claimed by any invoice (poAdvancePaid - sum of all invoice advancePaid on that PO).
 *
 * These cross-reference fields expose the connection between actual PO advances and
 * the invoice's claimed advance, preventing a parallel financial reality where the
 * invoice says "advancePaid = ₹2L" while ₹3L was actually paid on the PO.
 *
 * Accepts optional transaction client for use inside transactions.
 */
export async function getInvoicePaymentSummary(invoiceId: string, tx?: Prisma.TransactionClient) {
  const client = tx ?? prisma;
  const invoice = await client.vendorInvoice.findUnique({
    where: { id: invoiceId },
    select: { totalAmount: true, advancePaid: true, poId: true },
  });
  if (!invoice) throw new Error('Invoice not found');

  const paidRequests = await client.paymentRequest.findMany({
    where: { invoiceId, status: PaymentStatus.PAID, deletedAt: null },
    select: { amount: true },
  });

  // Voucher payments that settled this invoice's own purchase voucher.
  const allocated = await client.paymentAllocation.aggregate({
    where: { invoiceId, paymentRequest: { status: PaymentStatus.PAID, deletedAt: null } },
    _sum: { amount: true },
  });
  const allocationsPaid = Number(allocated._sum.amount) || 0;
  const installmentsPaid = paidRequests.reduce((sum, pr) => sum + Number(pr.amount), 0) + allocationsPaid;

  const advancePaid = Number(invoice.advancePaid) || 0;
  const totalAmount = Number(invoice.totalAmount) || 0;

  // Cross-reference with actual paid advances on the linked PO.
  // The unclaimed portion of PO advances (paid but not yet claimed on any
  // invoice) is allocated to invoices in date order so the SAME advance is
  // never counted against multiple invoices — preventing double-payment.
  let poAdvancePaid = 0;
  let unclaimedAdvance = 0;
  let allocatedUnclaimed = 0;
  if (invoice.poId) {
    const [paidAdvancesOnPo, claimedByInvoices, paidOnPoVouchers] = await Promise.all([
      client.paymentRequest.aggregate({
        where: { poId: invoice.poId, type: 'ADVANCE', status: PaymentStatus.PAID, deletedAt: null },
        _sum: { amount: true },
      }),
      client.vendorInvoice.aggregate({
        where: { poId: invoice.poId, deletedAt: null },
        _sum: { advancePaid: true },
      }),
      // Voucher payments against the PO's own payable count like an advance on it.
      client.paymentAllocation.aggregate({
        where: { poId: invoice.poId, paymentRequest: { status: PaymentStatus.PAID, deletedAt: null } },
        _sum: { amount: true },
      }),
    ]);
    poAdvancePaid = (Number(paidAdvancesOnPo._sum.amount) || 0) + (Number(paidOnPoVouchers._sum.amount) || 0);
    const totalClaimed = Number(claimedByInvoices._sum.advancePaid) || 0;
    unclaimedAdvance = Math.max(0, poAdvancePaid - totalClaimed);

    // Allocate unclaimed advance to invoices in date order, each capped at its
    // remaining (totalAmount - its own advancePaid), until exhausted.
    if (unclaimedAdvance > 0) {
      const poInvoices = await client.vendorInvoice.findMany({
        where: { poId: invoice.poId, deletedAt: null },
        select: { id: true, totalAmount: true, advancePaid: true, date: true },
        orderBy: { date: 'asc' },
      });
      allocatedUnclaimed = shareOfUnclaimedAdvance(invoiceId, unclaimedAdvance, poInvoices);
    }
  }

  return summarize({ totalAmount, advancePaid, installmentsPaid, allocationsPaid, poAdvancePaid, unclaimedAdvance, allocatedUnclaimed });
}

interface PoInvoiceRow {
  id: string;
  totalAmount: unknown;
  advancePaid: unknown;
}

/** This invoice's part of the PO's unclaimed advance; `poInvoices` must be in date order. */
function shareOfUnclaimedAdvance(invoiceId: string, unclaimedAdvance: number, poInvoices: PoInvoiceRow[]): number {
  let remainingPool = unclaimedAdvance;
  for (const inv of poInvoices) {
    if (remainingPool <= 0) break;
    const cap = Math.max(0, Number(inv.totalAmount) - Number(inv.advancePaid));
    const share = Math.min(remainingPool, cap);
    if (inv.id === invoiceId) return share;
    remainingPool -= share;
  }
  return 0;
}

function summarize(v: {
  totalAmount: number;
  advancePaid: number;
  installmentsPaid: number;
  allocationsPaid: number;
  poAdvancePaid: number;
  unclaimedAdvance: number;
  allocatedUnclaimed: number;
}) {
  const { allocatedUnclaimed, ...rest } = v;
  // This invoice's effective advance = its own claimed advance + its allocated
  // share of unclaimed PO advances, capped at the invoice total.
  const effectiveAdvance = Math.min(v.totalAmount, v.advancePaid + allocatedUnclaimed);
  const paidToDate = effectiveAdvance + v.installmentsPaid;
  return { ...rest, paidToDate, outstanding: v.totalAmount - paidToDate };
}

export type InvoicePaymentSummary = ReturnType<typeof summarize>;

/**
 * `getInvoicePaymentSummary` for many invoices at once: the same numbers in 6 queries (2 round
 * trips) however many invoices there are, instead of 3 to 7 queries for each one. Use this for
 * every list; the single version is for one invoice, and inside money transactions.
 */
export async function getInvoicePaymentSummaries(invoiceIds: string[]): Promise<Map<string, InvoicePaymentSummary>> {
  const out = new Map<string, InvoicePaymentSummary>();
  const ids = [...new Set(invoiceIds)];
  if (ids.length === 0) return out;

  const paid = { status: PaymentStatus.PAID, deletedAt: null };
  const [invoices, paidByInvoice, allocatedByInvoice] = await Promise.all([
    prisma.vendorInvoice.findMany({
      where: { id: { in: ids } },
      select: { id: true, totalAmount: true, advancePaid: true, poId: true },
    }),
    prisma.paymentRequest.groupBy({ by: ['invoiceId'], where: { invoiceId: { in: ids }, ...paid }, _sum: { amount: true } }),
    prisma.paymentAllocation.groupBy({ by: ['invoiceId'], where: { invoiceId: { in: ids }, paymentRequest: paid }, _sum: { amount: true } }),
  ]);

  const poIds = [...new Set(invoices.map((i) => i.poId).filter((id): id is string => !!id))];
  const [advancesByPo, invoicesOfPos, allocatedByPo] = poIds.length
    ? await Promise.all([
        prisma.paymentRequest.groupBy({ by: ['poId'], where: { poId: { in: poIds }, type: 'ADVANCE', ...paid }, _sum: { amount: true } }),
        prisma.vendorInvoice.findMany({
          where: { poId: { in: poIds }, deletedAt: null },
          select: { id: true, poId: true, totalAmount: true, advancePaid: true },
          orderBy: { date: 'asc' },
        }),
        prisma.paymentAllocation.groupBy({ by: ['poId'], where: { poId: { in: poIds }, paymentRequest: paid }, _sum: { amount: true } }),
      ])
    : [[], [], []];

  const sums = (rows: { _sum: { amount: unknown } }[], key: 'invoiceId' | 'poId') =>
    new Map(rows.map((r) => [(r as unknown as Record<string, string>)[key], Number(r._sum.amount) || 0]));
  const requestsPaid = sums(paidByInvoice, 'invoiceId');
  const allocations = sums(allocatedByInvoice, 'invoiceId');
  const poAdvances = sums(advancesByPo, 'poId');
  const poAllocations = sums(allocatedByPo, 'poId');
  const invoicesByPo = new Map<string, typeof invoicesOfPos>();
  for (const i of invoicesOfPos) {
    const list = invoicesByPo.get(i.poId as string);
    if (list) list.push(i);
    else invoicesByPo.set(i.poId as string, [i]);
  }

  for (const i of invoices) {
    const allocationsPaid = allocations.get(i.id) ?? 0;
    let poAdvancePaid = 0;
    let unclaimedAdvance = 0;
    let allocatedUnclaimed = 0;
    if (i.poId) {
      const siblings = invoicesByPo.get(i.poId) ?? [];
      poAdvancePaid = (poAdvances.get(i.poId) ?? 0) + (poAllocations.get(i.poId) ?? 0);
      unclaimedAdvance = Math.max(0, poAdvancePaid - siblings.reduce((sum, s) => sum + (Number(s.advancePaid) || 0), 0));
      allocatedUnclaimed = shareOfUnclaimedAdvance(i.id, unclaimedAdvance, siblings);
    }
    out.set(i.id, summarize({
      totalAmount: Number(i.totalAmount) || 0,
      advancePaid: Number(i.advancePaid) || 0,
      installmentsPaid: (requestsPaid.get(i.id) ?? 0) + allocationsPaid,
      allocationsPaid,
      poAdvancePaid,
      unclaimedAdvance,
      allocatedUnclaimed,
    }));
  }
  return out;
}

/**
 * Recalculate and update invoice payment status based on outstanding balance.
 * - outstanding <= 0 → PAID
 * - paidToDate > 0 but outstanding > 0 → PARTIALLY_PAID
 * - paidToDate === 0 → PENDING
 * Accepts optional transaction client for use inside transactions.
 */
export async function recalcInvoicePaymentStatus(invoiceId: string, tx?: Prisma.TransactionClient): Promise<void> {
  const { paidToDate, outstanding } = await getInvoicePaymentSummary(invoiceId, tx);
  let status: PaymentStatus;
  if (outstanding <= 0) {
    status = PaymentStatus.PAID;
  } else if (paidToDate > 0) {
    status = PaymentStatus.PARTIALLY_PAID;
  } else {
    status = PaymentStatus.PENDING;
  }
  const client = tx ?? prisma;
  await client.vendorInvoice.update({
    where: { id: invoiceId },
    data: { paymentStatus: status },
  });
}
