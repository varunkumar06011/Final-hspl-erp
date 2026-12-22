import {
  InvoiceVerificationStatus,
  MPRStatus,
  PaymentStatus,
  Permission,
  POPaymentType,
  POStatus,
  QuotationStatus,
  canFinalizeQuotation,
  findApprovableStep,
  hasPermission,
  isAdminRole,
  isModuleSwitchedOff,
  type ModuleAccessMap,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { canDecide, summarizeLines } from './my-work.service';
import { isPartPo } from './part-po.service';
import { getInvoicePaymentSummary } from './invoice-payment.service';

// ═══════════════════════════════════════════════════════════
// Universal Pending (a tab of My Work): every approval this person can decide
// and every approved amount still to be paid, in one list.
//
// Read-only. Nothing is stored: both lists are computed from the records' own
// statuses and balances, so a record leaves as soon as it is approved or paid.
//
// One amount is listed once:
//   - a raised payment request shows itself; its amount is taken off the
//     invoice / PO / voucher it pays;
//   - an invoice takes its share off its PO;
//   - a balance sub-PO is part of its main PO's amount.
// ═══════════════════════════════════════════════════════════

export type PendingModule =
  | 'MPR' | 'SITE_BILL' | 'QUOTATION' | 'PO' | 'INVOICE' | 'PAYMENT' | 'VOUCHER' | 'BUDGET_REVISION';
export type PendingActionCode =
  | 'APPROVE' | 'FINALIZE' | 'REVIEW' | 'RECORD_PAYMENT' | 'REQUEST_PAYMENT' | 'ADD_INVOICE' | 'CREATE_SITE_PO';

export interface PendingEntry {
  module: PendingModule;
  id: string;
  number: string;
  description: string | null;
  vendor: string | null;
  /** For payments: what is still to be paid. */
  amount: number | null;
  status: string;
  action: PendingActionCode;
  path: string;
  since: string;
  /** Internal facts for the All Pending table; stripped before the entry is sent by `getUniversalPending`. */
  meta?: PendingMeta;
}

export interface PendingMeta {
  /** User id who raised the record. */
  createdBy: string | null;
  /** When the current stage began (last approval step decided, else the record's creation). */
  stageSince: string | null;
  /** Approval steps, when the record is waiting on an approval workflow. */
  workflow?: { approvalPolicy: string | null; steps: { approverRole: string; approverUserId: string | null; status: string }[] } | null;
}

export interface UniversalPending {
  approvals: PendingEntry[];
  payments: PendingEntry[];
}

export interface UniversalViewer {
  id: string;
  role: string;
  extraPermissions?: string[];
  directPermissions?: string[];
  moduleAccess?: ModuleAccessMap | null;
}

const WORKFLOW = {
  select: {
    approvalPolicy: true,
    createdAt: true,
    steps: { select: { approverRole: true, approverUserId: true, status: true, decidedAt: true } },
  },
} as const;
const LINES = { select: { materialName: true, quantity: true, unit: true } } as const;

const DEAD: string[] = [PaymentStatus.REJECTED, PaymentStatus.CANCELLED];
const OPEN_REQUEST: string[] = [PaymentStatus.PENDING, PaymentStatus.APPROVED, PaymentStatus.DELAYED, PaymentStatus.PARTIALLY_PAID];
const PAYABLE_PO: string[] = [POStatus.APPROVED, POStatus.PARTIALLY_DELIVERED, POStatus.DELIVERED];
const BATCH = 10;

type StepTimes = { steps?: { decidedAt?: Date | null }[] } | null | undefined;
/** The current stage began when the last approval step was decided; before any decision, when the record was created. */
function stageSince(wf: StepTimes, created: Date): string {
  const times = (wf?.steps ?? []).map((s) => s.decidedAt?.getTime() ?? 0);
  return new Date(Math.max(created.getTime(), ...times)).toISOString();
}

const paise = (n: unknown) => Math.round(Number(n ?? 0) * 100);
const text = (...values: (string | null | undefined)[]): string | null =>
  values.map((v) => (v ?? '').trim()).find(Boolean) ?? null;

function add(map: Map<string, number>, key: string, value: number) {
  map.set(key, (map.get(key) ?? 0) + value);
}

const moduleOn = (viewer: UniversalViewer, key: string) =>
  !isModuleSwitchedOff(
    { role: viewer.role, extraPermissions: viewer.directPermissions ?? viewer.extraPermissions, moduleAccess: viewer.moduleAccess },
    key,
  );
const may = (viewer: UniversalViewer, permission: Permission) => hasPermission(viewer.role, permission, viewer.extraPermissions);

// ─── Approvals ───────────────────────────────────────────────

async function approvals(projectId: string, viewer: UniversalViewer): Promise<PendingEntry[]> {
  const where = { projectId, deletedAt: null };
  const finance = may(viewer, Permission.VIEW_FINANCIALS);
  const none = Promise.resolve([] as never[]);

  const [mprs, quotations, pos, invoices, requests, vouchers, revisions] = await Promise.all([
    prisma.materialPurchaseRequest.findMany({
      where: { ...where, status: { in: [MPRStatus.SUBMITTED, MPRStatus.APPROVED] } },
      select: {
        id: true, mprNumber: true, status: true, isSiteBill: true, description: true, estimatedTotal: true, createdAt: true, createdBy: true,
        vendor: { select: { name: true } }, items: LINES, approvalWorkflow: WORKFLOW,
      },
    }),
    canFinalizeQuotation(viewer.role, viewer.extraPermissions) && moduleOn(viewer, 'quotations')
      ? prisma.quotation.findMany({
          where: { ...where, status: { in: [QuotationStatus.SUBMITTED, QuotationStatus.UNDER_REVIEW] } },
          select: {
            id: true, quotationNumber: true, status: true, grandTotal: true, notes: true, createdAt: true, createdBy: true,
            vendor: { select: { name: true } }, items: LINES, mpr: { select: { description: true } },
          },
        })
      : none,
    moduleOn(viewer, 'purchaseOrders')
      ? prisma.purchaseOrder.findMany({
          where: { ...where, status: POStatus.PENDING_APPROVAL },
          select: {
            id: true, poNumber: true, status: true, grandTotal: true, notes: true, createdAt: true, createdBy: true,
            vendor: { select: { name: true } }, items: LINES, mpr: { select: { description: true } }, approvalWorkflow: WORKFLOW,
          },
        })
      : none,
    moduleOn(viewer, 'invoices')
      ? prisma.vendorInvoice.findMany({
          where: { ...where, verificationStatus: InvoiceVerificationStatus.PENDING },
          select: {
            id: true, invoiceCode: true, verificationStatus: true, totalAmount: true, notes: true, createdAt: true, createdBy: true,
            vendor: { select: { name: true } }, approvalWorkflow: WORKFLOW,
            purchaseOrder: { select: { poNumber: true, mpr: { select: { description: true } } } },
          },
        })
      : none,
    finance && moduleOn(viewer, 'payments')
      ? prisma.paymentRequest.findMany({
          where: { ...where, status: PaymentStatus.PENDING },
          select: { id: true, paymentCode: true, status: true, amount: true, description: true, createdAt: true, createdBy: true, vendor: { select: { name: true } } },
        })
      : none,
    may(viewer, Permission.MANAGE_FINANCE) && moduleOn(viewer, 'vouchers')
      ? prisma.journalVoucher.findMany({
          where: { ...where, status: 'PENDING_APPROVAL' },
          select: { id: true, jvNumber: true, status: true, description: true, totalDebit: true, createdAt: true, createdBy: true, approvalWorkflow: WORKFLOW },
        })
      : none,
    finance && isAdminRole(viewer.role) && moduleOn(viewer, 'budgetHeads')
      ? prisma.budgetRevision.findMany({
          where: { projectId, status: 'PENDING' },
          select: { id: true, budgetHeadId: true, status: true, reason: true, newAllocated: true, requestedAt: true, requestedBy: true, budgetHead: { select: { particulars: true } } },
        })
      : none,
  ]);

  const out: PendingEntry[] = [];
  const amount = (n: unknown) => Number(n) || null;

  for (const r of mprs) {
    const moduleKey = r.isSiteBill ? 'siteBills' : 'mpr';
    if (!moduleOn(viewer, moduleKey) || !canDecide(r.approvalWorkflow, viewer, true)) continue;
    out.push({
      module: r.isSiteBill ? 'SITE_BILL' : 'MPR', id: r.id, number: r.mprNumber,
      description: text(r.description, summarizeLines(r.items)), vendor: r.vendor?.name ?? null,
      amount: amount(r.estimatedTotal), status: r.status, action: 'APPROVE',
      path: r.isSiteBill ? '/site-bills' : `/material-purchase-requests?id=${r.id}`, since: r.createdAt.toISOString(),
      meta: { createdBy: r.createdBy, stageSince: stageSince(r.approvalWorkflow, r.createdAt), workflow: r.approvalWorkflow },
    });
  }
  for (const q of quotations) {
    out.push({
      module: 'QUOTATION', id: q.id, number: q.quotationNumber,
      description: text(q.mpr?.description, q.notes, summarizeLines(q.items)), vendor: q.vendor?.name ?? null,
      amount: amount(q.grandTotal), status: q.status, action: 'FINALIZE',
      path: `/quotations?id=${q.id}`, since: q.createdAt.toISOString(),
      meta: { createdBy: q.createdBy, stageSince: q.createdAt.toISOString() },
    });
  }
  for (const p of pos) {
    if (!canDecide(p.approvalWorkflow, viewer, false)) continue;
    out.push({
      module: 'PO', id: p.id, number: p.poNumber,
      description: text(p.mpr?.description, p.notes, summarizeLines(p.items)), vendor: p.vendor?.name ?? null,
      amount: amount(p.grandTotal), status: p.status, action: 'APPROVE',
      path: `/pos?id=${p.id}`, since: p.createdAt.toISOString(),
      meta: { createdBy: p.createdBy, stageSince: stageSince(p.approvalWorkflow, p.createdAt), workflow: p.approvalWorkflow },
    });
  }
  for (const i of invoices) {
    if (!canDecide(i.approvalWorkflow, viewer, false)) continue;
    out.push({
      module: 'INVOICE', id: i.id, number: i.invoiceCode,
      description: text(i.purchaseOrder?.mpr?.description, i.notes, i.purchaseOrder?.poNumber), vendor: i.vendor?.name ?? null,
      amount: amount(i.totalAmount), status: i.verificationStatus, action: 'APPROVE',
      path: `/invoices?id=${i.id}`, since: i.createdAt.toISOString(),
      meta: { createdBy: i.createdBy, stageSince: stageSince(i.approvalWorkflow, i.createdAt), workflow: i.approvalWorkflow },
    });
  }
  for (const r of requests) {
    out.push({
      module: 'PAYMENT', id: r.id, number: r.paymentCode, description: text(r.description), vendor: r.vendor?.name ?? null,
      amount: amount(r.amount), status: r.status, action: 'REVIEW', path: `/payments?id=${r.id}`, since: r.createdAt.toISOString(),
      meta: { createdBy: r.createdBy, stageSince: r.createdAt.toISOString() },
    });
  }
  for (const v of vouchers) {
    // Same step rule as POST /journal-vouchers/:id/approve.
    if (!findApprovableStep(v.approvalWorkflow?.steps ?? [], viewer)) continue;
    out.push({
      module: 'VOUCHER', id: v.id, number: v.jvNumber, description: text(v.description), vendor: null,
      amount: amount(v.totalDebit), status: v.status, action: 'APPROVE', path: `/vouchers?id=${v.id}`, since: v.createdAt.toISOString(),
      meta: { createdBy: v.createdBy, stageSince: stageSince(v.approvalWorkflow, v.createdAt), workflow: v.approvalWorkflow },
    });
  }
  for (const r of revisions) {
    out.push({
      module: 'BUDGET_REVISION', id: r.id, number: r.budgetHead.particulars, description: text(r.reason), vendor: null,
      amount: r.newAllocated == null ? null : Number(r.newAllocated), status: r.status, action: 'APPROVE',
      path: `/budget-heads?id=${r.budgetHeadId}`, since: r.requestedAt.toISOString(),
      meta: { createdBy: r.requestedBy, stageSince: r.requestedAt.toISOString() },
    });
  }
  return out;
}

// ─── Payments ────────────────────────────────────────────────

async function payments(projectId: string, viewer: UniversalViewer): Promise<PendingEntry[]> {
  if (!may(viewer, Permission.VIEW_FINANCIALS)) return [];
  const where = { projectId, deletedAt: null };

  const [requests, pos, invoices, siteBills, settlements] = await Promise.all([
    prisma.paymentRequest.findMany({
      where,
      select: {
        id: true, paymentCode: true, type: true, status: true, amount: true, description: true, createdAt: true, createdBy: true, poId: true, invoiceId: true,
        vendor: { select: { name: true } }, payments: { select: { amount: true, status: true } },
      },
    }),
    prisma.purchaseOrder.findMany({
      where: { ...where, status: { in: PAYABLE_PO } },
      select: {
        id: true, poNumber: true, status: true, paymentType: true, grandTotal: true, totalDeductions: true, notes: true, createdAt: true, createdBy: true,
        parentPoId: true, regenerationNumber: true,
        vendor: { select: { name: true } }, items: LINES, mpr: { select: { description: true } },
        approvalWorkflow: { select: { steps: { select: { decidedAt: true } } } },
      },
    }),
    prisma.vendorInvoice.findMany({
      where: { ...where, verificationStatus: { not: InvoiceVerificationStatus.REJECTED }, paymentStatus: { notIn: DEAD } },
      orderBy: { date: 'asc' },
      select: {
        id: true, invoiceCode: true, poId: true, paymentStatus: true, verificationStatus: true, advancePaid: true, notes: true, createdAt: true, createdBy: true,
        vendor: { select: { name: true } }, approvalWorkflow: { select: { status: true, steps: { select: { decidedAt: true } } } },
        purchaseOrder: { select: { poNumber: true, mpr: { select: { description: true } } } },
      },
    }),
    prisma.materialPurchaseRequest.findMany({
      where: { ...where, isSiteBill: true, status: MPRStatus.APPROVED, sitePoId: null },
      select: { id: true, mprNumber: true, status: true, description: true, billShopName: true, estimatedTotal: true, createdAt: true, createdBy: true },
    }),
    // Bills settled straight from the voucher screen, with no payment request behind them.
    prisma.billSettlement.findMany({
      where: { invoice: { projectId }, journalVoucher: { status: 'POSTED', deletedAt: null, payments: { none: {} } } },
      select: { invoiceId: true, amount: true },
    }),
  ]);

  // A balance sub-PO's money belongs to its main PO.
  const partPos = await prisma.purchaseOrder.findMany({
    where: { projectId, parentPoId: { not: null }, regenerationNumber: 0 },
    select: { id: true, parentPoId: true },
  });
  const mainOf = new Map(partPos.map((p) => [p.id, p.parentPoId as string]));
  const root = (poId: string) => mainOf.get(poId) ?? poId;
  const poOfInvoice = new Map(invoices.map((i) => [i.id, i.poId ? root(i.poId) : null]));

  // What is raised and waiting (held) and what has been paid, per invoice and per PO.
  const heldOnInvoice = new Map<string, number>();
  const heldOnPo = new Map<string, number>(); // advances: on the PO, not on one invoice
  const heldTotal = new Map<string, number>(); // everything held in a PO's chain
  const advancePaid = new Map<string, number>();
  const instalmentsPaid = new Map<string, number>();

  const hold = (invoiceId: string | null, poId: string | null, value: number) => {
    const po = poId ? root(poId) : invoiceId ? poOfInvoice.get(invoiceId) : null;
    if (invoiceId) add(heldOnInvoice, invoiceId, value);
    else if (po) add(heldOnPo, po, value);
    if (po) add(heldTotal, po, value);
  };
  for (const r of requests) {
    const open = OPEN_REQUEST.includes(r.status);
    if (!open && r.status !== PaymentStatus.PAID) continue;
    if (open) {
      hold(r.invoiceId, r.poId, paise(r.amount));
      continue;
    }
    const po = r.poId ? root(r.poId) : r.invoiceId ? poOfInvoice.get(r.invoiceId) : null;
    if (po) add(r.type === 'ADVANCE' ? advancePaid : instalmentsPaid, po, paise(r.amount));
  }

  const settled = new Map<string, number>();
  for (const s of settlements) {
    add(settled, s.invoiceId, paise(s.amount));
  }
  const claimed = new Map<string, number>();
  const settledOnPo = new Map<string, number>();
  for (const i of invoices) {
    const po = poOfInvoice.get(i.id);
    if (!po) continue;
    add(claimed, po, paise(i.advancePaid));
    add(settledOnPo, po, settled.get(i.id) ?? 0);
  }

  const out: PendingEntry[] = [];
  const rupees = (p: number) => p / 100;

  // 1. Raised payment requests waiting for the money to go out.
  if (moduleOn(viewer, 'payments')) {
    for (const r of requests) {
      if (r.status === PaymentStatus.PENDING || !OPEN_REQUEST.includes(r.status)) continue;
      const recorded = r.payments.filter((p) => p.status === PaymentStatus.PAID).reduce((s, p) => s + paise(p.amount), 0);
      // An APPROVED / DELAYED request with a payment on it is already recorded.
      if (r.status !== PaymentStatus.PARTIALLY_PAID && r.payments.length > 0) continue;
      const left = paise(r.amount) - recorded;
      if (left <= 0) continue;
      out.push({
        module: 'PAYMENT', id: r.id, number: r.paymentCode, description: text(r.description), vendor: r.vendor?.name ?? null,
        amount: rupees(left), status: r.status, action: 'RECORD_PAYMENT', path: `/payments?id=${r.id}`, since: r.createdAt.toISOString(),
        meta: { createdBy: r.createdBy ?? null, stageSince: r.createdAt.toISOString() },
      });
    }
  }

  // PO balance before looking at invoices: paid-off POs need no further work.
  const mainPos = pos.filter((p) => !isPartPo(p));
  const poLeft = new Map<string, number>();
  for (const p of mainPos) {
    const paid = Math.max(advancePaid.get(p.id) ?? 0, claimed.get(p.id) ?? 0) + (instalmentsPaid.get(p.id) ?? 0);
    const left = paise(p.grandTotal) - paise(p.totalDeductions) - paid - (heldTotal.get(p.id) ?? 0) - (settledOnPo.get(p.id) ?? 0);
    if (left > 0) poLeft.set(p.id, left);
  }

  // 2. Invoices. Each one's balance also comes off its PO's balance below.
  const needed = invoices.filter((i) => i.paymentStatus !== PaymentStatus.PAID || poLeft.has(poOfInvoice.get(i.id) ?? ''));
  const balance = new Map<string, { outstanding: number; paid: number }>();
  for (let at = 0; at < needed.length; at += BATCH) {
    await Promise.all(
      needed.slice(at, at + BATCH).map(async (i) => {
        const s = await getInvoicePaymentSummary(i.id);
        balance.set(i.id, { outstanding: paise(s.outstanding), paid: paise(s.paidToDate) });
      }),
    );
  }

  const onInvoices = new Map<string, number>();
  for (const i of needed) {
    const po = poOfInvoice.get(i.id);
    const b = balance.get(i.id)!;
    let left = Math.max(0, b.outstanding - (heldOnInvoice.get(i.id) ?? 0) - (settled.get(i.id) ?? 0));
    if (po) {
      const fromPool = Math.min(left, heldOnPo.get(po) ?? 0);
      heldOnPo.set(po, (heldOnPo.get(po) ?? 0) - fromPool);
      left -= fromPool;
      add(onInvoices, po, left);
    }
    const approved = i.verificationStatus === InvoiceVerificationStatus.VERIFIED || i.approvalWorkflow?.status === 'APPROVED';
    if (!approved || i.paymentStatus === PaymentStatus.PAID || left <= 0 || !moduleOn(viewer, 'invoices')) continue;
    const part = b.paid + (settled.get(i.id) ?? 0) > 0;
    out.push({
      module: 'INVOICE', id: i.id, number: i.invoiceCode,
      description: text(i.purchaseOrder?.mpr?.description, i.notes, i.purchaseOrder?.poNumber), vendor: i.vendor?.name ?? null,
      amount: rupees(left), status: part ? PaymentStatus.PARTIALLY_PAID : 'UNPAID', action: 'REQUEST_PAYMENT',
      path: `/invoices?id=${i.id}`, since: i.createdAt.toISOString(),
      meta: { createdBy: i.createdBy ?? null, stageSince: stageSince(i.approvalWorkflow, i.createdAt) },
    });
  }

  // 3. Approved POs: the part not yet invoiced, requested or paid.
  if (moduleOn(viewer, 'purchaseOrders')) {
    for (const p of mainPos) {
      const left = (poLeft.get(p.id) ?? 0) - (onInvoices.get(p.id) ?? 0);
      if (left <= 0) continue;
      const part = left < paise(p.grandTotal) - paise(p.totalDeductions);
      out.push({
        module: 'PO', id: p.id, number: p.poNumber,
        description: text(p.mpr?.description, p.notes, summarizeLines(p.items)), vendor: p.vendor?.name ?? null,
        amount: rupees(left), status: part ? PaymentStatus.PARTIALLY_PAID : 'UNPAID',
        action: p.paymentType === POPaymentType.AFTER_DELIVERY ? 'ADD_INVOICE' : 'REQUEST_PAYMENT',
        path: `/pos?id=${p.id}`, since: p.createdAt.toISOString(),
        meta: { createdBy: p.createdBy ?? null, stageSince: stageSince(p.approvalWorkflow, p.createdAt) },
      });
    }
  }

  // 4. Site bills paid at site and not yet put on a reimbursement PO.
  if (moduleOn(viewer, 'siteBills')) {
    for (const r of siteBills) {
      out.push({
        module: 'SITE_BILL', id: r.id, number: r.mprNumber, description: text(r.description), vendor: r.billShopName,
        amount: Number(r.estimatedTotal) || null, status: 'UNPAID', action: 'CREATE_SITE_PO', path: '/site-bills',
        since: r.createdAt.toISOString(),
        meta: { createdBy: r.createdBy ?? null, stageSince: r.createdAt.toISOString() },
      });
    }
  }

  return out;
}

const byOldest = (a: PendingEntry, b: PendingEntry) => a.since.localeCompare(b.since);

/** Both lists with their internal `meta` (used by the All Pending table). */
export async function collectPending(projectId: string, viewer: UniversalViewer): Promise<UniversalPending> {
  const [a, p] = await Promise.all([approvals(projectId, viewer), payments(projectId, viewer)]);
  return { approvals: a.sort(byOldest), payments: p.sort(byOldest) };
}

const plain = ({ meta: _meta, ...entry }: PendingEntry): PendingEntry => entry;

export async function getUniversalPending(projectId: string, viewer: UniversalViewer): Promise<UniversalPending> {
  const all = await collectPending(projectId, viewer);
  return { approvals: all.approvals.map(plain), payments: all.payments.map(plain) };
}
