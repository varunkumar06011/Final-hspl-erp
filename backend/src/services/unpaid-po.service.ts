import { prisma } from '../config/prisma';
import { EXCLUDE_PART_POS } from './part-po.service';

/**
 * Unpaid POs: every live purchase order of a project that has not been paid in full
 * (or has no payment recorded at all), oldest first, with the stage it is stuck in
 * and how long it has been there. Read-only; derived from existing rows, always
 * scoped to one project.
 *
 * Paid = money recorded against the PO through its payment requests (own, its
 * invoices', and its balance sub-POs'), or a Payment Sheet entry, whichever is higher
 * (a payment is often recorded in both places; they must not be added together).
 */

/** Days a PO may sit in one stage before it counts as overdue (and reminders start). */
export const STAGE_SLA_DAYS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

const DEAD = ['DELETED', 'REJECTED', 'CANCELLED'];
const LIVE_PO_STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'DELIVERED', 'PARTIALLY_DELIVERED'];

export type UnpaidStage =
  | 'PO_APPROVAL' //            PO itself still waiting for approval
  | 'NOT_REQUESTED' //          approved, no invoice and no payment request yet
  | 'INVOICE_NO_REQUEST' //     invoice entered, no payment request yet
  | 'PAYMENT_APPROVAL' //       payment request waiting for approval
  | 'AWAITING_PAYMENT' //       payment request approved, money not yet paid
  | 'PARTIALLY_PAID'; //        some paid, balance has no open request

export interface UnpaidPoRow {
  id: string;
  poNumber: string;
  vendor: string;
  vendorId: string;
  poDate: string;
  poStatus: string;
  paymentType: string;
  /** PO value that has to be paid (net payable, else grand total). */
  amount: number;
  paid: number;
  balance: number;
  /** Balance sub-POs ("parts") of this PO, e.g. VGH-PO012-SUB01. */
  parts: { poNumber: string; status: string; amount: number }[];
  stage: UnpaidStage;
  /** When the PO entered its current stage. */
  stageSince: string;
  daysInStage: number;
  /** Days since the PO was raised. */
  ageDays: number;
  overdue: boolean;
  /** Roles whose decision the current stage is waiting on (approval stages only). */
  waitingOnRoles: string[];
  openPaymentRequest: string | null;
  invoice: string | null;
  raisedBy: string;
}

type Step = { approverRole: string; status: string; decidedAt: Date | null };
type Wf = { status: string; createdAt: Date; updatedAt: Date; steps: Step[] } | null;

const pendingRoles = (wf: Wf): string[] =>
  wf ? [...new Set(wf.steps.filter((s) => s.status === 'PENDING').map((s) => s.approverRole))] : [];

/** Last moment something happened in a workflow (a step decided, else it was created). */
const lastActivity = (wf: Wf, fallback: Date): Date => {
  if (!wf) return fallback;
  const decided = wf.steps.map((s) => s.decidedAt?.getTime() ?? 0);
  return new Date(Math.max(wf.createdAt.getTime(), ...decided));
};

const money = (v: unknown) => Math.round(Number(v ?? 0) * 100) / 100;

export interface UnpaidFilters {
  vendorId?: string;
  stage?: UnpaidStage;
  overdueOnly?: boolean;
  search?: string;
}

export async function findUnpaidPos(projectId: string, filters: UnpaidFilters = {}, now = new Date()): Promise<UnpaidPoRow[]> {
  const pos = await prisma.purchaseOrder.findMany({
    where: {
      projectId,
      deletedAt: null,
      status: { in: LIVE_PO_STATUSES },
      NOT: { isContract: true, grandTotal: 0 },
      AND: [EXCLUDE_PART_POS],
      ...(filters.vendorId ? { vendorId: filters.vendorId } : {}),
    },
    select: {
      id: true,
      poNumber: true,
      date: true,
      status: true,
      paymentType: true,
      grandTotal: true,
      netPayable: true,
      vendorId: true,
      vendor: { select: { name: true } },
      createdByUser: { select: { name: true } },
      approvalWorkflow: {
        select: { status: true, createdAt: true, updatedAt: true, steps: { select: { approverRole: true, status: true, decidedAt: true } } },
      },
      childPos: {
        where: { regenerationNumber: 0, deletedAt: null, status: { notIn: DEAD } },
        select: { id: true, poNumber: true, status: true, grandTotal: true },
      },
      invoices: { where: { deletedAt: null }, select: { id: true, invoiceNumber: true, date: true } },
    },
  });
  if (pos.length === 0) return [];

  // Every PO id whose money belongs to a main PO: itself and its parts.
  const ownerOf = new Map<string, string>();
  for (const po of pos) {
    ownerOf.set(po.id, po.id);
    for (const c of po.childPos) ownerOf.set(c.id, po.id);
  }
  const invoiceOwner = new Map<string, string>();
  for (const po of pos) for (const inv of po.invoices) invoiceOwner.set(inv.id, po.id);
  const poIds = [...ownerOf.keys()];
  const invoiceIds = [...invoiceOwner.keys()];

  const [requests, sheets] = await Promise.all([
    prisma.paymentRequest.findMany({
      where: {
        projectId,
        deletedAt: null,
        status: { notIn: ['REJECTED', 'CANCELLED'] },
        OR: [{ poId: { in: poIds } }, ...(invoiceIds.length ? [{ invoiceId: { in: invoiceIds } }] : [])],
      },
      select: {
        id: true,
        requestNumber: true,
        poId: true,
        invoiceId: true,
        amount: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        payments: { where: { status: 'PAID' }, select: { amount: true } },
        approvalWorkflow: {
          select: { status: true, createdAt: true, updatedAt: true, steps: { select: { approverRole: true, status: true, decidedAt: true } } },
        },
      },
    }),
    prisma.paymentSheet.groupBy({
      by: ['poId'],
      where: { poId: { in: poIds }, deletedAt: null },
      _sum: { amount: true },
    }),
  ]);

  const reqsByOwner = new Map<string, typeof requests>();
  for (const r of requests) {
    const owner = (r.poId && ownerOf.get(r.poId)) || (r.invoiceId && invoiceOwner.get(r.invoiceId));
    if (!owner) continue;
    reqsByOwner.set(owner, [...(reqsByOwner.get(owner) ?? []), r]);
  }
  const sheetByOwner = new Map<string, number>();
  for (const s of sheets) {
    const owner = s.poId && ownerOf.get(s.poId);
    if (owner) sheetByOwner.set(owner, (sheetByOwner.get(owner) ?? 0) + money(s._sum.amount));
  }

  const rows: UnpaidPoRow[] = [];
  for (const po of pos) {
    const amount = money(Number(po.netPayable) > 0 ? po.netPayable : po.grandTotal);
    const reqs = reqsByOwner.get(po.id) ?? [];

    // A request marked PAID counts for its amount even if no Payment row was kept.
    const paidViaRequests = reqs.reduce((sum, r) => {
      const rows = r.payments.reduce((a, p) => a + Number(p.amount), 0);
      return sum + (rows > 0 ? rows : r.status === 'PAID' ? Number(r.amount) : 0);
    }, 0);
    const paid = money(Math.max(paidViaRequests, sheetByOwner.get(po.id) ?? 0));
    const balance = money(Math.max(0, amount - paid));
    if (balance <= 0 || amount <= 0) continue;

    // Open requests = alive and not paid out yet.
    const open = reqs.filter((r) => r.status !== 'PAID' && r.payments.length === 0);
    const approvalOpen = open.filter((r) => r.status === 'PENDING' || (r.approvalWorkflow && !['APPROVED', 'PAID'].includes(r.approvalWorkflow.status)));
    const approvedOpen = open.filter((r) => !approvalOpen.includes(r));

    let stage: UnpaidStage;
    let since: Date;
    let waiting: string[] = [];
    let requestNo: string | null = null;
    const poApprovedAt = po.approvalWorkflow?.status === 'APPROVED' ? po.approvalWorkflow.updatedAt : po.date;

    if (po.status === 'PENDING_APPROVAL') {
      stage = 'PO_APPROVAL';
      since = lastActivity(po.approvalWorkflow, po.date);
      waiting = pendingRoles(po.approvalWorkflow);
    } else if (approvalOpen.length > 0) {
      const r = approvalOpen.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
      stage = 'PAYMENT_APPROVAL';
      since = lastActivity(r.approvalWorkflow, r.createdAt);
      waiting = pendingRoles(r.approvalWorkflow);
      requestNo = r.requestNumber;
    } else if (approvedOpen.length > 0) {
      const r = approvedOpen.sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())[0];
      stage = 'AWAITING_PAYMENT';
      since = r.approvalWorkflow?.status === 'APPROVED' ? r.approvalWorkflow.updatedAt : r.updatedAt;
      requestNo = r.requestNumber;
    } else if (paid > 0) {
      stage = 'PARTIALLY_PAID';
      since = new Date(Math.max(poApprovedAt.getTime(), ...reqs.map((r) => r.updatedAt.getTime())));
    } else if (po.invoices.length > 0) {
      stage = 'INVOICE_NO_REQUEST';
      since = new Date(Math.max(...po.invoices.map((i) => i.date.getTime())));
    } else {
      stage = 'NOT_REQUESTED';
      since = poApprovedAt;
    }

    const daysInStage = Math.max(0, Math.floor((now.getTime() - since.getTime()) / DAY_MS));
    rows.push({
      id: po.id,
      poNumber: po.poNumber,
      vendor: po.vendor.name,
      vendorId: po.vendorId,
      poDate: po.date.toISOString(),
      poStatus: po.status,
      paymentType: po.paymentType,
      amount,
      paid,
      balance,
      parts: po.childPos.map((c) => ({ poNumber: c.poNumber, status: c.status, amount: money(c.grandTotal) })),
      stage,
      stageSince: since.toISOString(),
      daysInStage,
      ageDays: Math.max(0, Math.floor((now.getTime() - po.date.getTime()) / DAY_MS)),
      overdue: daysInStage >= STAGE_SLA_DAYS,
      waitingOnRoles: waiting,
      openPaymentRequest: requestNo,
      invoice: po.invoices[0]?.invoiceNumber ?? null,
      raisedBy: po.createdByUser.name,
    });
  }

  const q = filters.search?.trim().toLowerCase();
  return rows
    .filter((r) => (!filters.stage || r.stage === filters.stage))
    .filter((r) => (!filters.overdueOnly || r.overdue))
    .filter((r) => !q || r.poNumber.toLowerCase().includes(q) || r.vendor.toLowerCase().includes(q))
    .sort((a, b) => a.poDate.localeCompare(b.poDate)); // earliest raised first
}
