// Pending: everything in the project that is still waiting on somebody, with who
// it is with and since when (the All Pending page). Read-only. My Work and the
// Supervisor's goods Pending page are separate and not touched by this.
import {
  GoodsReceiptStatus, InvoiceVerificationStatus, MPRStatus, POStatus, PaymentStatus, Permission,
  QUOTATION_FINALIZER_ROLES, QuotationStatus, UserRole, hasPermission, isModuleSwitchedOff,
  type ModuleAccessMap,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { EXCLUDE_PART_POS } from './part-po.service';
import { describeWaiting, summarizeLines } from './my-work.service';

export type PendingStage =
  | 'REQUEST_APPROVAL' | 'QUOTATION' | 'PO_APPROVAL' | 'DELIVERY' | 'RECEIPT'
  | 'INVOICE_APPROVAL' | 'PAYMENT_APPROVAL' | 'PAYMENT';

export interface PendingItem {
  stage: PendingStage;
  id: string;
  number: string;
  party: string | null;
  summary: string | null;
  /** Null when the viewer may not see money. */
  amount: number | null;
  /** Roles it is with. */
  waitingOn: string[];
  since: string;
  path: string;
}

export interface PendingViewer {
  role: string;
  extraPermissions?: string[];
  moduleAccess?: ModuleAccessMap | null;
}

const LIMIT = 500;
const LINES = { select: { materialName: true, quantity: true, unit: true } } as const;
const WORKFLOW = {
  select: { approvalPolicy: true, createdAt: true, steps: { select: { approverRole: true, approverUserId: true, status: true, decidedAt: true } } },
} as const;

/** A viewer sees a stage only when they could open that record on its own page. */
export function visibleStages(viewer: PendingViewer): Set<PendingStage> {
  const can = (permission: Permission, module: string) =>
    hasPermission(viewer.role, permission, viewer.extraPermissions) &&
    !isModuleSwitchedOff({ role: viewer.role, moduleAccess: viewer.moduleAccess }, module);
  const stages = new Set<PendingStage>();
  if (can(Permission.VIEW_MPR, 'mpr')) stages.add('REQUEST_APPROVAL');
  if (can(Permission.VIEW_FINANCIALS, 'quotations')) stages.add('QUOTATION');
  if (can(Permission.VIEW_FINANCIALS, 'purchaseOrders')) stages.add('PO_APPROVAL');
  if (can(Permission.MANAGE_INVENTORY, 'goodsReceipts') || can(Permission.VIEW_FINANCIALS, 'goodsReceipts')) {
    stages.add('DELIVERY');
    stages.add('RECEIPT');
  }
  if (can(Permission.VIEW_FINANCIALS, 'invoices')) stages.add('INVOICE_APPROVAL');
  if (can(Permission.VIEW_FINANCIALS, 'payments')) {
    stages.add('PAYMENT_APPROVAL');
    stages.add('PAYMENT');
  }
  return stages;
}

export async function getPending(projectId: string, viewer: PendingViewer): Promise<PendingItem[]> {
  const stages = visibleStages(viewer);
  const money = hasPermission(viewer.role, Permission.VIEW_FINANCIALS, viewer.extraPermissions);
  const base = { projectId, deletedAt: null };
  const when = <T>(stage: PendingStage, run: () => Promise<T[]>): Promise<T[]> => (stages.has(stage) ? run() : Promise.resolve([]));

  const [mprs, quotations, pos, toReceive, receipts, invoices, payments] = await Promise.all([
    when('REQUEST_APPROVAL', () => prisma.materialPurchaseRequest.findMany({
      where: { ...base, status: MPRStatus.SUBMITTED },
      orderBy: { createdAt: 'asc' }, take: LIMIT,
      include: { vendor: { select: { name: true } }, items: LINES, approvalWorkflow: WORKFLOW },
    })),
    when('QUOTATION', () => prisma.quotation.findMany({
      where: { ...base, status: { in: [QuotationStatus.SUBMITTED, QuotationStatus.UNDER_REVIEW] } },
      orderBy: { createdAt: 'asc' }, take: LIMIT,
      include: { vendor: { select: { name: true } }, items: LINES },
    })),
    when('PO_APPROVAL', () => prisma.purchaseOrder.findMany({
      where: { ...base, status: POStatus.PENDING_APPROVAL },
      orderBy: { createdAt: 'asc' }, take: LIMIT,
      include: { vendor: { select: { name: true } }, items: LINES, approvalWorkflow: WORKFLOW },
    })),
    when('DELIVERY', () => prisma.purchaseOrder.findMany({
      where: {
        ...base,
        isSiteBillBatch: false, // bought and used at site already
        NOT: { isContract: true, grandTotal: 0 }, // an umbrella contract has nothing to deliver
        AND: [EXCLUDE_PART_POS],
        status: { in: [POStatus.APPROVED, POStatus.PARTIALLY_DELIVERED] },
        // A PO with a receipt already open is listed through that receipt.
        goodsReceipts: { none: { deletedAt: null, status: { in: [GoodsReceiptStatus.PENDING_INSPECTION, GoodsReceiptStatus.READY_TO_POST] } } },
      },
      orderBy: { updatedAt: 'asc' }, take: LIMIT,
      include: { vendor: { select: { name: true } }, items: LINES },
    })),
    when('RECEIPT', () => prisma.goodsReceipt.findMany({
      where: { ...base, status: { in: [GoodsReceiptStatus.PENDING_INSPECTION, GoodsReceiptStatus.READY_TO_POST] } },
      orderBy: { createdAt: 'asc' }, take: LIMIT,
      include: { purchaseOrder: { select: { poNumber: true, vendor: { select: { name: true } } } } },
    })),
    when('INVOICE_APPROVAL', () => prisma.vendorInvoice.findMany({
      where: { ...base, verificationStatus: InvoiceVerificationStatus.PENDING },
      orderBy: { createdAt: 'asc' }, take: LIMIT,
      include: { vendor: { select: { name: true } }, approvalWorkflow: WORKFLOW },
    })),
    when('PAYMENT', () => prisma.paymentRequest.findMany({
      where: {
        ...base,
        OR: [{ status: PaymentStatus.PENDING }, { status: PaymentStatus.APPROVED, payments: { none: {} } }],
      },
      orderBy: { createdAt: 'asc' }, take: LIMIT,
      include: { vendor: { select: { name: true } }, approvalWorkflow: WORKFLOW },
    })),
  ]);

  const items: PendingItem[] = [];
  const add = (item: Omit<PendingItem, 'since' | 'amount'> & { since: Date; amount: unknown; mprAmount?: boolean }) => {
    const { mprAmount, ...rest } = item;
    // Request estimates are shown to everyone who sees requests; other money needs the finance permission.
    const amount = money || mprAmount ? Number(rest.amount) || null : null;
    items.push({ ...rest, amount, since: rest.since.toISOString() });
  };

  for (const r of mprs) {
    const { waitingOn, since } = describeWaiting(r.approvalWorkflow, r.updatedAt);
    add({ stage: 'REQUEST_APPROVAL', id: r.id, number: r.mprNumber, party: r.vendor?.name ?? null, summary: summarizeLines(r.items), amount: r.estimatedTotal, mprAmount: true, waitingOn, since, path: `/material-purchase-requests?id=${r.id}` });
  }
  for (const q of quotations) {
    add({ stage: 'QUOTATION', id: q.id, number: q.quotationNumber, party: q.vendor?.name ?? null, summary: summarizeLines(q.items), amount: q.grandTotal, waitingOn: [...QUOTATION_FINALIZER_ROLES], since: q.createdAt, path: `/quotations?id=${q.id}` });
  }
  for (const p of pos) {
    const { waitingOn, since } = describeWaiting(p.approvalWorkflow, p.updatedAt);
    add({ stage: 'PO_APPROVAL', id: p.id, number: p.poNumber, party: p.vendor?.name ?? null, summary: summarizeLines(p.items), amount: p.grandTotal, waitingOn, since, path: `/pos?id=${p.id}` });
  }
  for (const p of toReceive) {
    add({ stage: 'DELIVERY', id: p.id, number: p.poNumber, party: p.vendor?.name ?? null, summary: summarizeLines(p.items), amount: p.grandTotal, waitingOn: [UserRole.SUPERVISOR], since: p.updatedAt, path: `/goods-receipts?po=${p.id}` });
  }
  for (const r of receipts) {
    add({ stage: 'RECEIPT', id: r.id, number: r.receiptNumber, party: r.purchaseOrder?.vendor?.name ?? null, summary: r.purchaseOrder?.poNumber ?? null, amount: null, waitingOn: [UserRole.SUPERVISOR], since: r.createdAt, path: `/goods-receipts?id=${r.id}` });
  }
  for (const i of invoices) {
    const { waitingOn, since } = describeWaiting(i.approvalWorkflow, i.updatedAt);
    add({ stage: 'INVOICE_APPROVAL', id: i.id, number: i.invoiceCode, party: i.vendor?.name ?? null, summary: null, amount: i.totalAmount, waitingOn, since, path: `/invoices?id=${i.id}` });
  }
  for (const p of payments) {
    const toApprove = p.status === PaymentStatus.PENDING;
    const { waitingOn, since } = describeWaiting(p.approvalWorkflow, p.createdAt);
    add({ stage: toApprove ? 'PAYMENT_APPROVAL' : 'PAYMENT', id: p.id, number: p.paymentCode, party: p.vendor?.name ?? null, summary: p.description ?? null, amount: p.amount, waitingOn: toApprove ? waitingOn : [UserRole.ACCOUNTANT], since, path: `/payments?id=${p.id}` });
  }

  return items.sort((a, b) => a.since.localeCompare(b.since));
}
