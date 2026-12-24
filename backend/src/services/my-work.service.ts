import {
  MPRStatus,
  POStatus,
  QuotationStatus,
  InvoiceVerificationStatus,
  canDecideEditAccess,
  canFinalizeQuotation,
  findApprovableStep,
  isWorkflowOpenToRole,
  QUOTATION_FINALIZER_ROLES,
  GoodsReceiptStatus,
  POPaymentType,
  PaymentStatus,
  UserRole,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { EXCLUDE_PART_POS } from './part-po.service';
import { getInvoicePaymentSummaries } from './invoice-payment.service';
import { recordPath } from './edit-access.service';

// ═══════════════════════════════════════════════════════════
// "My Work" — one list per person of what needs them and what they started.
//
// Read-only. Each record is turned into a card that says what it is, why it
// exists (the request's own description), who it is waiting on and for how long,
// plus a few plain "check this" flags so a person who never saw the request can
// decide quickly. Records are always filtered by the caller's project.
// ═══════════════════════════════════════════════════════════

export type WorkKind = 'MPR' | 'QUOTATION' | 'PO' | 'INVOICE' | 'GRN' | 'PAYMENT' | 'BILL_REVIEW' | 'EDIT_ACCESS';
/** RECEIVE: goods of an approved PO still to arrive at site; INSPECT / POST_STOCK: a goods receipt still to be checked / put into stock. */
export type WorkAction =
  | 'APPROVE' | 'FINALIZE' | 'REVIEW' | 'SUBMIT' | 'FIX'
  | 'RECEIVE' | 'INSPECT' | 'POST_STOCK'
  | 'ADD_BILL' | 'REQUEST_PAYMENT' | 'PAY' | 'REVIEW_BILL' | 'WAIT';

/** One step of the Accountant's card for a purchase: add bill, request payment, pay. */
export interface WorkStep {
  key: 'ADD_BILL' | 'REQUEST_PAYMENT' | 'PAY';
  state: 'done' | 'current' | 'todo' | 'waiting';
  /** What a waiting step is waiting for. */
  wait?: 'BILL_APPROVAL' | 'DUPLICATE_REVIEW' | 'REQUEST_APPROVAL';
}

export interface WorkFlag {
  code: 'OVER_ESTIMATE' | 'NO_BUDGET_HEAD' | 'NEW_VENDOR' | 'URGENT' | 'NEEDED_SOON' | 'WAITING_LONG' | 'PAID_IN_ADVANCE';
  level: 'warn' | 'info';
  /** Number the flag talks about (percent over, days waiting, days left). */
  value?: number;
}

export interface WorkItem {
  kind: WorkKind;
  id: string;
  number: string;
  /** Vendor or payee name, when there is one. */
  party: string | null;
  amount: number | null;
  /** What is being bought, shortened ("Cement × 50 bag, Sand × 2 +1"). */
  summary: string | null;
  /** Why the record exists, in the requester's own words. */
  why: string | null;
  /** Free text typed as the PO's payment terms. */
  paymentTerms: string | null;
  /** The request's terms / technical requirements. */
  requirements: string | null;
  status: string;
  action: WorkAction;
  requestedBy: string | null;
  /** Roles still to decide, as readable labels. */
  waitingOn: string[];
  /** Since when the record has been waiting on them. */
  waitingSince: string;
  /** Page that opens this record. */
  path: string;
  flags: WorkFlag[];
  steps?: WorkStep[];
}

export interface MyWork {
  needsAction: WorkItem[];
  /** Started work with nothing for the viewer to do right now. Shown under "needs action", not counted. */
  inProgress: WorkItem[];
  drafts: WorkItem[];
  sentBack: WorkItem[];
  waiting: WorkItem[];
}

interface Step {
  approverRole: string;
  approverUserId: string | null;
  status: string;
  decidedAt: Date | null;
}
interface Workflow {
  approvalPolicy: string | null;
  createdAt: Date;
  steps: Step[];
}

const DAY_MS = 86_400_000;
export const WAITING_LONG_DAYS = 3;
const PER_TYPE_LIMIT = 100;

/** Roles that still have to decide, and the time since the last decision (or creation). */
export function describeWaiting(
  workflow: Workflow | null | undefined,
  fallbackSince: Date,
): { waitingOn: string[]; since: Date } {
  if (!workflow) return { waitingOn: [], since: fallbackSince };
  const pending = workflow.steps.filter((s) => s.status === 'PENDING');
  const decided = workflow.steps
    .filter((s) => s.status !== 'PENDING' && s.decidedAt)
    .map((s) => s.decidedAt as Date);
  const since = decided.length > 0 ? new Date(Math.max(...decided.map((d) => d.getTime()))) : fallbackSince;
  const roles = [...new Set(pending.map((s) => s.approverRole))];
  return { waitingOn: roles, since };
}

/** Short, plain-language checks for someone seeing the record for the first time. */
export function buildFlags(input: {
  amount?: number | null;
  estimate?: number | null;
  priority?: string | null;
  requiredBy?: Date | null;
  budgetHeadMissing?: boolean;
  newVendor?: boolean;
  waitingSince: Date;
  now?: Date;
}): WorkFlag[] {
  const now = input.now ?? new Date();
  const flags: WorkFlag[] = [];
  if (input.amount && input.estimate && input.estimate > 0) {
    const pct = Math.round(((input.amount - input.estimate) / input.estimate) * 100);
    if (pct >= 5) flags.push({ code: 'OVER_ESTIMATE', level: 'warn', value: pct });
  }
  if (input.budgetHeadMissing) flags.push({ code: 'NO_BUDGET_HEAD', level: 'warn' });
  if (input.newVendor) flags.push({ code: 'NEW_VENDOR', level: 'info' });
  if (input.priority === 'Urgent' || input.priority === 'Critical') flags.push({ code: 'URGENT', level: 'warn' });
  if (input.requiredBy) {
    const daysLeft = Math.ceil((input.requiredBy.getTime() - now.getTime()) / DAY_MS);
    if (daysLeft <= 2) flags.push({ code: 'NEEDED_SOON', level: 'warn', value: daysLeft });
  }
  const waited = Math.floor((now.getTime() - input.waitingSince.getTime()) / DAY_MS);
  if (waited >= WAITING_LONG_DAYS) flags.push({ code: 'WAITING_LONG', level: 'warn', value: waited });
  return flags;
}

interface LineLike {
  materialName: string;
  quantity: unknown;
  unit?: string | null;
}
export function summarizeLines(items: LineLike[] | null | undefined): string | null {
  if (!items || items.length === 0) return null;
  const text = items
    .slice(0, 2)
    .map((i) => `${i.materialName} × ${Number(i.quantity)}${i.unit ? ' ' + i.unit : ''}`)
    .join(', ');
  return items.length > 2 ? `${text} +${items.length - 2}` : text;
}

const clean = (s: string | null | undefined): string | null => {
  const v = (s ?? '').trim();
  return v ? v : null;
};

interface Viewer {
  id: string;
  role: string;
  extraPermissions?: string[];
}

export function canDecide(workflow: Workflow | null | undefined, viewer: Viewer, stepsDecidedByViewerBlock: boolean): boolean {
  if (!workflow) return false;
  if (!isWorkflowOpenToRole(workflow, viewer.role, viewer.extraPermissions)) return false;
  const step = findApprovableStep(workflow.steps, viewer);
  if (!step) return false;
  const already = workflow.steps.some(
    (s) => s.approverUserId === viewer.id && (stepsDecidedByViewerBlock ? s.status !== 'PENDING' : s.status === 'APPROVED'),
  );
  return !already;
}

/**
 * Store / site staff (Supervisor) receive goods: every approved PO whose goods have not all
 * arrived, whatever its payment type (advance and full-payment POs too, so paid material
 * still reaches inventory), and every goods receipt not yet inspected or posted to stock.
 * Heads, accountants and admins can do it as well but are not reminded of it.
 */
export const isGoodsReceiver = (viewer: Viewer) => viewer.role === UserRole.SUPERVISOR;

const byOldest = (a: WorkItem, b: WorkItem) => new Date(a.waitingSince).getTime() - new Date(b.waitingSince).getTime();
const byNewest = (a: WorkItem, b: WorkItem) => new Date(b.waitingSince).getTime() - new Date(a.waitingSince).getTime();

const WORKFLOW_SELECT = {
  approvalPolicy: true,
  createdAt: true,
  steps: { select: { approverRole: true, approverUserId: true, status: true, decidedAt: true } },
} as const;
const LINE_SELECT = { materialName: true, quantity: true, unit: true } as const;

export async function getMyWork(projectId: string, viewer: Viewer): Promise<MyWork> {
  const receiver = isGoodsReceiver(viewer);
  // Edit access: admins decide on requests; a Supervisor sees their own still waiting. Independent of
  // everything below, so it is asked at the same time.
  // A side feature: if it ever fails, My Work still opens.
  const editAccessLoading = editAccessWork(projectId, viewer).catch((err) => {
    console.error('[MyWork] edit access failed:', err);
    return { decide: [] as WorkItem[], waiting: [] as WorkItem[] };
  });
  const [mprs, quotations, pos, invoices, toReceive, openReceipts] = await Promise.all([
    prisma.materialPurchaseRequest.findMany({
      where: {
        projectId,
        deletedAt: null,
        // Site bills only show up here when an edit sent them back for approval.
        AND: [{ OR: [{ isSiteBill: false }, { isSiteBill: true, status: MPRStatus.SUBMITTED }] }],
        OR: [
          { status: { in: [MPRStatus.SUBMITTED, MPRStatus.APPROVED] } },
          { createdBy: viewer.id, status: { in: [MPRStatus.DRAFT, MPRStatus.REJECTED] } },
        ],
      },
      orderBy: { updatedAt: 'desc' },
      take: PER_TYPE_LIMIT,
      include: {
        vendor: { select: { name: true } },
        createdByUser: { select: { name: true } },
        items: { select: LINE_SELECT },
        approvalWorkflow: { select: WORKFLOW_SELECT },
      },
    }),
    prisma.quotation.findMany({
      where: { projectId, deletedAt: null, status: { in: [QuotationStatus.SUBMITTED, QuotationStatus.UNDER_REVIEW] } },
      orderBy: { createdAt: 'asc' },
      take: PER_TYPE_LIMIT,
      include: {
        vendor: { select: { name: true } },
        createdByUser: { select: { name: true } },
        items: { select: LINE_SELECT },
        mpr: { select: { mprNumber: true, description: true, technicalRequirements: true, estimatedTotal: true } },
      },
    }),
    prisma.purchaseOrder.findMany({
      where: {
        projectId,
        deletedAt: null,
        OR: [
          { status: POStatus.PENDING_APPROVAL },
          { createdBy: viewer.id, status: POStatus.REJECTED },
        ],
      },
      orderBy: { updatedAt: 'desc' },
      take: PER_TYPE_LIMIT,
      include: {
        vendor: { select: { id: true, name: true } },
        createdByUser: { select: { name: true } },
        items: { select: LINE_SELECT },
        mpr: { select: { description: true, technicalRequirements: true, estimatedTotal: true } },
        approvalWorkflow: { select: WORKFLOW_SELECT },
      },
    }),
    prisma.vendorInvoice.findMany({
      where: {
        projectId,
        deletedAt: null,
        OR: [
          { verificationStatus: InvoiceVerificationStatus.PENDING },
          { createdBy: viewer.id, verificationStatus: InvoiceVerificationStatus.REJECTED },
        ],
      },
      orderBy: { updatedAt: 'desc' },
      take: PER_TYPE_LIMIT,
      include: {
        vendor: { select: { name: true } },
        createdByUser: { select: { name: true } },
        purchaseOrder: { select: { poNumber: true, notes: true, paymentTerms: true, mpr: { select: { description: true, technicalRequirements: true } } } },
        approvalWorkflow: { select: WORKFLOW_SELECT },
      },
    }),
    receiver
      ? prisma.purchaseOrder.findMany({
          where: {
            projectId,
            deletedAt: null,
            isSiteBillBatch: false, // bought and used at site already
            NOT: { isContract: true, grandTotal: 0 }, // an umbrella contract has nothing to deliver
            AND: [EXCLUDE_PART_POS], // a balance sub-PO is received on its main PO
            status: { in: [POStatus.APPROVED, POStatus.PARTIALLY_DELIVERED] },
          },
          orderBy: { updatedAt: 'asc' },
          take: PER_TYPE_LIMIT,
          include: {
            vendor: { select: { name: true } },
            createdByUser: { select: { name: true } },
            items: { select: LINE_SELECT },
            mpr: { select: { description: true, technicalRequirements: true } },
            goodsReceipts: { where: { deletedAt: null, status: { in: [GoodsReceiptStatus.PENDING_INSPECTION, GoodsReceiptStatus.READY_TO_POST] } }, select: { id: true } },
          },
        })
      : Promise.resolve([]),
    receiver
      ? prisma.goodsReceipt.findMany({
          where: { projectId, deletedAt: null, status: { in: [GoodsReceiptStatus.PENDING_INSPECTION, GoodsReceiptStatus.READY_TO_POST] } },
          orderBy: { createdAt: 'asc' },
          take: PER_TYPE_LIMIT,
          include: {
            createdByUser: { select: { name: true } },
            items: { select: { materialName: true, deliveredQty: true, unit: true } },
            purchaseOrder: { select: { poNumber: true, notes: true, paymentTerms: true, mpr: { select: { description: true, technicalRequirements: true } }, vendor: { select: { name: true } } } },
          },
        })
      : Promise.resolve([]),
  ]);

  // Vendors that already have an approved/delivered PO are "known"; the rest are new to the project.
  const vendorIds = [...new Set(pos.map((p) => p.vendor.id))];
  const known = vendorIds.length
    ? await prisma.purchaseOrder.groupBy({
        by: ['vendorId'],
        where: {
          projectId,
          vendorId: { in: vendorIds },
          status: { in: [POStatus.APPROVED, POStatus.DELIVERED, POStatus.PARTIALLY_DELIVERED] },
        },
      })
    : [];
  const knownVendors = new Set(known.map((k) => k.vendorId));

  const needsAction: WorkItem[] = [];
  const drafts: WorkItem[] = [];
  const sentBack: WorkItem[] = [];
  const waiting: WorkItem[] = [];

  const place = (item: WorkItem, mine: boolean, mode: 'decide' | 'draft' | 'rejected' | 'pending') => {
    if (mode === 'decide') needsAction.push(item);
    else if (!mine) return;
    else if (mode === 'draft') drafts.push(item);
    else if (mode === 'rejected') sentBack.push(item);
    else waiting.push(item);
  };

  // ── Material requests ──
  for (const r of mprs) {
    const wf = (r.approvalWorkflow as Workflow | null) ?? null;
    const { waitingOn, since } = describeWaiting(wf, r.updatedAt);
    const amount = Number(r.estimatedTotal) || null;
    const base: WorkItem = {
      kind: 'MPR',
      id: r.id,
      number: r.mprNumber,
      party: r.vendor?.name ?? null,
      amount,
      summary: summarizeLines(r.items),
      why: clean(r.description) ?? clean(r.department),
      paymentTerms: null,
      requirements: clean(r.technicalRequirements),
      status: r.status,
      action: 'REVIEW',
      requestedBy: r.createdByUser?.name ?? null,
      waitingOn,
      waitingSince: since.toISOString(),
      path: `/material-purchase-requests?id=${r.id}`,
      flags: [],
    };
    const mine = r.createdBy === viewer.id;
    if ((r.status === MPRStatus.SUBMITTED || r.status === MPRStatus.APPROVED) && canDecide(wf, viewer, true)) {
      place(
        {
          ...base,
          action: 'APPROVE',
          flags: buildFlags({ priority: r.priority, requiredBy: r.requiredBy, waitingSince: since }),
        },
        mine,
        'decide',
      );
    } else if (r.status === MPRStatus.DRAFT) {
      place({ ...base, action: 'SUBMIT' }, mine, 'draft');
    } else if (r.status === MPRStatus.REJECTED) {
      place({ ...base, action: 'FIX' }, mine, 'rejected');
    } else if (r.status === MPRStatus.SUBMITTED) {
      place(base, mine, 'pending');
    }
  }

  // ── Quotations waiting to be finalized ──
  const canFinalize = canFinalizeQuotation(viewer.role, viewer.extraPermissions);
  for (const q of quotations) {
    const amount = Number(q.grandTotal) || null;
    const since = q.createdAt;
    const item: WorkItem = {
      kind: 'QUOTATION',
      id: q.id,
      number: q.quotationNumber,
      party: q.vendor?.name ?? null,
      amount,
      summary: summarizeLines(q.items),
      why: clean(q.mpr?.description) ?? clean(q.notes),
      paymentTerms: null,
      requirements: clean(q.mpr?.technicalRequirements),
      status: q.status,
      action: 'FINALIZE',
      requestedBy: q.createdByUser?.name ?? null,
      waitingOn: canFinalize ? [] : [...QUOTATION_FINALIZER_ROLES],
      waitingSince: since.toISOString(),
      path: `/quotations?id=${q.id}`,
      flags: buildFlags({ amount, estimate: Number(q.mpr?.estimatedTotal) || null, waitingSince: since }),
    };
    place(item, q.createdBy === viewer.id, canFinalize ? 'decide' : 'pending');
  }

  // ── Purchase orders ──
  for (const p of pos) {
    const wf = (p.approvalWorkflow as Workflow | null) ?? null;
    const { waitingOn, since } = describeWaiting(wf, p.updatedAt);
    const amount = Number(p.grandTotal) || null;
    const base: WorkItem = {
      kind: 'PO',
      id: p.id,
      number: p.poNumber,
      party: p.vendor?.name ?? null,
      amount,
      summary: summarizeLines(p.items),
      why: clean(p.mpr?.description) ?? clean(p.notes),
      paymentTerms: clean(p.paymentTerms),
      requirements: clean(p.mpr?.technicalRequirements),
      status: p.status,
      action: 'REVIEW',
      requestedBy: p.createdByUser?.name ?? null,
      waitingOn,
      waitingSince: since.toISOString(),
      path: `/pos?id=${p.id}`,
      flags: [],
    };
    const mine = p.createdBy === viewer.id;
    if (p.status === POStatus.PENDING_APPROVAL && canDecide(wf, viewer, false)) {
      place(
        {
          ...base,
          action: 'APPROVE',
          flags: buildFlags({
            amount,
            estimate: Number(p.mpr?.estimatedTotal) || null,
            budgetHeadMissing: !p.budgetHeadId,
            newVendor: !knownVendors.has(p.vendor.id),
            waitingSince: since,
          }),
        },
        mine,
        'decide',
      );
    } else if (p.status === POStatus.REJECTED) {
      place({ ...base, action: 'FIX' }, mine, 'rejected');
    } else if (p.status === POStatus.PENDING_APPROVAL) {
      place(base, mine, 'pending');
    }
  }

  // ── Invoices ──
  for (const inv of invoices) {
    const wf = (inv.approvalWorkflow as Workflow | null) ?? null;
    const { waitingOn, since } = describeWaiting(wf, inv.updatedAt);
    const amount = Number(inv.totalAmount) || null;
    const base: WorkItem = {
      kind: 'INVOICE',
      id: inv.id,
      number: inv.invoiceCode,
      party: inv.vendor?.name ?? null,
      amount,
      summary: inv.purchaseOrder ? inv.purchaseOrder.poNumber : null,
      why: clean(inv.purchaseOrder?.mpr?.description) ?? clean(inv.purchaseOrder?.notes) ?? clean(inv.notes),
      paymentTerms: clean(inv.purchaseOrder?.paymentTerms),
      requirements: clean(inv.purchaseOrder?.mpr?.technicalRequirements),
      status: inv.verificationStatus,
      action: 'REVIEW',
      requestedBy: inv.createdByUser?.name ?? null,
      waitingOn,
      waitingSince: since.toISOString(),
      path: `/invoices?id=${inv.id}`,
      flags: [],
    };
    const mine = inv.createdBy === viewer.id;
    if (inv.verificationStatus === InvoiceVerificationStatus.PENDING && canDecide(wf, viewer, false)) {
      place({ ...base, action: 'APPROVE', flags: buildFlags({ waitingSince: since }) }, mine, 'decide');
    } else if (inv.verificationStatus === InvoiceVerificationStatus.REJECTED) {
      place({ ...base, action: 'FIX' }, mine, 'rejected');
    } else {
      place(base, mine, 'pending');
    }
  }

  // ── Goods to receive at site (store / site staff) ──
  for (const p of toReceive) {
    // A PO with a receipt already open is handled through that receipt (below).
    if (p.goodsReceipts.length > 0) continue;
    if (p.status !== POStatus.APPROVED && p.status !== POStatus.PARTIALLY_DELIVERED) continue;
    const since = p.updatedAt;
    needsAction.push({
      kind: 'PO',
      id: p.id,
      number: p.poNumber,
      party: p.vendor?.name ?? null,
      amount: Number(p.grandTotal) || null,
      summary: summarizeLines(p.items),
      why: clean(p.mpr?.description) ?? clean(p.notes),
      paymentTerms: clean(p.paymentTerms),
      requirements: clean(p.mpr?.technicalRequirements),
      status: p.status,
      action: 'RECEIVE',
      requestedBy: p.createdByUser?.name ?? null,
      waitingOn: [],
      waitingSince: since.toISOString(),
      path: `/goods-receipts?po=${p.id}`,
      flags: [
        ...(p.paymentType !== POPaymentType.AFTER_DELIVERY ? [{ code: 'PAID_IN_ADVANCE' as const, level: 'info' as const }] : []),
        ...buildFlags({ waitingSince: since }),
      ],
    });
  }
  for (const r of openReceipts) {
    const inspect = r.status === GoodsReceiptStatus.PENDING_INSPECTION;
    const since = inspect ? r.createdAt : (r.inspectedAt ?? r.updatedAt);
    needsAction.push({
      kind: 'GRN',
      id: r.id,
      number: r.receiptNumber,
      party: r.purchaseOrder?.vendor?.name ?? null,
      amount: null,
      summary: summarizeLines(r.items.map((i) => ({ materialName: i.materialName, quantity: i.deliveredQty, unit: i.unit }))),
      why: clean(r.purchaseOrder?.mpr?.description) ?? clean(r.purchaseOrder?.notes) ?? r.purchaseOrder?.poNumber ?? null,
      paymentTerms: clean(r.purchaseOrder?.paymentTerms),
      requirements: clean(r.purchaseOrder?.mpr?.technicalRequirements),
      status: r.status,
      action: inspect ? 'INSPECT' : 'POST_STOCK',
      requestedBy: r.createdByUser?.name ?? null,
      waitingOn: [],
      waitingSince: since.toISOString(),
      path: `/goods-receipts?id=${r.id}`,
      flags: buildFlags({ waitingSince: since }),
    });
  }

  const inProgress: WorkItem[] = [];
  if (viewer.role === UserRole.ACCOUNTANT) {
    const work = await accountantWork(projectId);
    needsAction.push(...work.todo);
    inProgress.push(...work.waiting);
  }
  if (viewer.role === UserRole.ACCOUNTS_HEAD) needsAction.push(...(await accountsHeadWork(projectId)));

  const editAccess = await editAccessLoading;
  needsAction.push(...editAccess.decide);
  waiting.push(...editAccess.waiting);

  return {
    // The Accountant reads today's work first; everyone else sees what has waited longest.
    needsAction: needsAction.sort(viewer.role === UserRole.ACCOUNTANT ? byNewest : byOldest),
    inProgress: inProgress.sort(byNewest),
    drafts: drafts.sort(byNewest),
    sentBack: sentBack.sort(byNewest),
    waiting: waiting.sort(byOldest),
  };
}

const plainItem = { paymentTerms: null, requirements: null, waitingOn: [] as string[] };

/**
 * The Accountant's My Work starts here: a purchase ordered (or a stand-alone bill or payment
 * request entered) before this day is left out of it. Those records stay on their own pages.
 */
const ACCOUNTANT_WORK_FROM = new Date('2026-12-15T00:00:00+05:30');
const since = { gte: ACCOUNTANT_WORK_FROM };
const billSince = {
  OR: [{ poId: null, createdAt: since }, { purchaseOrder: { createdAt: since } }],
};
const requestSince = {
  OR: [
    { poId: { not: null }, purchaseOrder: { createdAt: since } },
    { poId: null, invoiceId: { not: null }, invoice: billSince },
    { poId: null, invoiceId: null, createdAt: since },
  ],
};

const STEP_KEYS = ['ADD_BILL', 'REQUEST_PAYMENT', 'PAY'] as const;

/** The three steps with everything before `at` done; `wait` marks `at` as waiting on someone else. */
function stepsAt(at: WorkStep['key'], wait?: WorkStep['wait']): WorkStep[] {
  const i = STEP_KEYS.indexOf(at);
  return STEP_KEYS.map((key, n) => {
    if (n < i) return { key, state: 'done' };
    if (n > i) return { key, state: 'todo' };
    return wait ? { key, state: 'waiting', wait } : { key, state: 'current' };
  });
}

/**
 * The Accountant's work: one card per purchase, from "material is in stock" until it is paid
 * (add bill, request payment, pay). A card waiting on someone else comes back in `waiting`.
 */
async function accountantWork(projectId: string): Promise<{ todo: WorkItem[]; waiting: WorkItem[] }> {
  const openRequest = { deletedAt: null, status: { in: [PaymentStatus.PENDING, PaymentStatus.APPROVED] } };
  const [unbilled, bills, requests, held] = await Promise.all([
    prisma.purchaseOrder.findMany({
      where: {
        projectId,
        deletedAt: null,
        createdAt: since,
        isSiteBillBatch: false, // billed at site already
        NOT: { isContract: true, grandTotal: 0 },
        AND: [EXCLUDE_PART_POS],
        status: { in: [POStatus.APPROVED, POStatus.PARTIALLY_DELIVERED, POStatus.DELIVERED] },
        goodsReceipts: { some: { deletedAt: null, status: GoodsReceiptStatus.POSTED } },
        invoices: { none: { deletedAt: null, verificationStatus: { not: InvoiceVerificationStatus.REJECTED } } },
      },
      orderBy: { updatedAt: 'asc' },
      take: PER_TYPE_LIMIT,
      include: {
        vendor: { select: { name: true } },
        createdByUser: { select: { name: true } },
        items: { select: LINE_SELECT },
        mpr: { select: { description: true } },
      },
    }),
    prisma.vendorInvoice.findMany({
      where: {
        projectId,
        deletedAt: null,
        verificationStatus: { in: [InvoiceVerificationStatus.PENDING, InvoiceVerificationStatus.VERIFIED] },
        paymentStatus: { not: PaymentStatus.PAID },
        ...billSince,
      },
      orderBy: { updatedAt: 'asc' },
      take: PER_TYPE_LIMIT,
      include: {
        vendor: { select: { name: true } },
        createdByUser: { select: { name: true } },
        purchaseOrder: { select: { poNumber: true, mpr: { select: { description: true } } } },
        paymentRequests: { where: openRequest, select: { id: true, status: true } },
      },
    }),
    prisma.paymentRequest.findMany({
      where: { projectId, deletedAt: null, status: PaymentStatus.APPROVED, payments: { none: {} }, ...requestSince },
      orderBy: { createdAt: 'asc' },
      take: PER_TYPE_LIMIT,
      include: {
        vendor: { select: { name: true } },
        createdByUser: { select: { name: true } },
      },
    }),
    prisma.billIdentity.findMany({
      where: { projectId, sourceType: 'VENDOR_INVOICE', status: { in: ['REVIEW', 'CONFIRMED'] } },
      select: { sourceId: true },
    }),
  ]);

  const todo: WorkItem[] = unbilled.map((p) => ({
    ...plainItem,
    kind: 'PO',
    id: p.id,
    number: p.poNumber,
    party: p.vendor?.name ?? null,
    amount: Number(p.grandTotal) || null,
    summary: summarizeLines(p.items),
    why: clean(p.mpr?.description) ?? clean(p.notes),
    status: p.status,
    action: 'ADD_BILL',
    requestedBy: p.createdByUser?.name ?? null,
    waitingSince: p.updatedAt.toISOString(),
    path: '/invoices',
    flags: buildFlags({ waitingSince: p.updatedAt }),
    steps: stepsAt('ADD_BILL'),
  }));
  const waiting: WorkItem[] = [];

  const heldIds = new Set(held.map((h) => h.sourceId));
  const onABill = new Set<string>();
  const needsOutstanding: { inv: (typeof bills)[number]; card: WorkItem }[] = [];
  for (const inv of bills) {
    const card: WorkItem = {
      ...plainItem,
      kind: inv.purchaseOrder ? 'PO' : 'INVOICE',
      id: inv.id,
      number: inv.purchaseOrder?.poNumber ?? inv.invoiceCode,
      party: inv.vendor?.name ?? null,
      amount: Number(inv.totalAmount) || null,
      summary: inv.purchaseOrder ? inv.invoiceCode : null,
      why: clean(inv.purchaseOrder?.mpr?.description) ?? clean(inv.notes),
      status: inv.verificationStatus,
      action: 'WAIT',
      requestedBy: inv.createdByUser?.name ?? null,
      waitingSince: inv.updatedAt.toISOString(),
      path: `/invoices?id=${inv.id}`,
      flags: buildFlags({ waitingSince: inv.updatedAt }),
    };
    const ready = inv.paymentRequests.find((r) => r.status === PaymentStatus.APPROVED);
    inv.paymentRequests.forEach((r) => onABill.add(r.id));
    if (heldIds.has(inv.id)) waiting.push({ ...card, steps: stepsAt('REQUEST_PAYMENT', 'DUPLICATE_REVIEW') });
    else if (ready) todo.push({ ...card, action: 'PAY', path: `/payments?id=${ready.id}`, steps: stepsAt('PAY') });
    else if (inv.paymentRequests.length > 0) waiting.push({ ...card, steps: stepsAt('PAY', 'REQUEST_APPROVAL') });
    else if (inv.verificationStatus === InvoiceVerificationStatus.PENDING) waiting.push({ ...card, steps: stepsAt('REQUEST_PAYMENT', 'BILL_APPROVAL') });
    else needsOutstanding.push({ inv, card });
  }

  // An approved bill already covered by an advance on its order has nothing left to request.
  const summaries = await getInvoicePaymentSummaries(needsOutstanding.map(({ inv }) => inv.id));
  for (const { inv, card } of needsOutstanding) {
    const outstanding = summaries.get(inv.id)?.outstanding ?? 0;
    if (outstanding <= 1) continue;
    todo.push({ ...card, amount: outstanding, action: 'REQUEST_PAYMENT', path: '/payments', steps: stepsAt('REQUEST_PAYMENT') });
  }

  // Requests with no bill behind them (advances, expenses): the only step is paying.
  for (const pr of requests) {
    if (onABill.has(pr.id) || (pr.invoiceId && heldIds.has(pr.invoiceId))) continue;
    todo.push({
      ...plainItem,
      kind: 'PAYMENT',
      id: pr.id,
      number: pr.paymentCode,
      party: pr.vendor?.name ?? null,
      amount: Number(pr.amount) || null,
      summary: null,
      why: clean(pr.description) ?? clean(pr.notes),
      status: pr.status,
      action: 'PAY',
      requestedBy: pr.createdByUser?.name ?? null,
      waitingSince: pr.createdAt.toISOString(),
      path: `/payments?id=${pr.id}`,
      flags: buildFlags({ waitingSince: pr.createdAt }),
      steps: [{ key: 'PAY', state: 'current' }],
    });
  }
  return { todo, waiting };
}

/** The Accounts Head's job: decide on bills held because they look like a bill already entered. */
async function accountsHeadWork(projectId: string): Promise<WorkItem[]> {
  const rows = await prisma.billIdentity.findMany({
    where: { projectId, status: 'REVIEW' },
    orderBy: { updatedAt: 'asc' },
    take: PER_TYPE_LIMIT,
  });
  return rows.map((b) => ({
    ...plainItem,
    kind: 'BILL_REVIEW',
    id: b.id,
    number: b.reference,
    party: b.vendorName,
    amount: Number(b.amount) || null,
    summary: b.billNumber,
    why: clean(b.reason),
    status: b.status,
    action: 'REVIEW_BILL',
    requestedBy: null,
    waitingSince: b.updatedAt.toISOString(),
    path: '/duplicate-bills',
    flags: buildFlags({ waitingSince: b.updatedAt }),
  }));
}

/** Edit-access requests: the ones an admin has to decide on, and the viewer's own that are still waiting. */
async function editAccessWork(projectId: string, viewer: Viewer): Promise<{ decide: WorkItem[]; waiting: WorkItem[] }> {
  const decides = canDecideEditAccess(viewer.role, viewer.extraPermissions);
  const rows = await prisma.editAccessRequest.findMany({
    where: { projectId, status: 'PENDING', ...(decides ? {} : { requestedById: viewer.id }) },
    orderBy: { createdAt: 'asc' },
    take: PER_TYPE_LIMIT,
  });
  if (rows.length === 0) return { decide: [], waiting: [] };
  const people = decides
    ? await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.requestedById))] } }, select: { id: true, name: true } })
    : [];
  const names = new Map(people.map((u) => [u.id, u.name]));
  const items = rows.map<WorkItem>((r) => ({
    ...plainItem,
    kind: 'EDIT_ACCESS',
    id: r.id,
    number: r.entityNumber,
    party: null,
    amount: null,
    summary: r.entityType === 'PURCHASE_ORDER' ? 'PO' : 'MPR',
    why: clean(r.reason),
    status: r.status,
    action: decides ? 'APPROVE' : 'WAIT',
    requestedBy: names.get(r.requestedById) ?? null,
    waitingOn: decides ? [] : ['ADMIN'],
    waitingSince: r.createdAt.toISOString(),
    path: recordPath(r.entityType, r.entityId),
    flags: buildFlags({ waitingSince: r.createdAt }),
  }));
  return decides ? { decide: items, waiting: [] } : { decide: [], waiting: items };
}
