// Pending: requests and POs waiting for approval and approved payments not yet
// paid, with who each is with and since when (the All Pending page). Read-only. My Work and the
// Supervisor's goods Pending page are separate and not touched by this.
import {
  MPRStatus, POStatus, PaymentStatus, Permission, UserRole, hasPermission, isModuleSwitchedOff,
  type ModuleAccessMap,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { describeWaiting, summarizeLines } from './my-work.service';

export type PendingStage = 'REQUEST_APPROVAL' | 'PO_APPROVAL' | 'PAYMENT';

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
  if (can(Permission.VIEW_FINANCIALS, 'purchaseOrders')) stages.add('PO_APPROVAL');
  if (can(Permission.VIEW_FINANCIALS, 'payments')) stages.add('PAYMENT');
  return stages;
}

export async function getPending(projectId: string, viewer: PendingViewer): Promise<PendingItem[]> {
  const stages = visibleStages(viewer);
  const money = hasPermission(viewer.role, Permission.VIEW_FINANCIALS, viewer.extraPermissions);
  const base = { projectId, deletedAt: null };
  const when = <T>(stage: PendingStage, run: () => Promise<T[]>): Promise<T[]> => (stages.has(stage) ? run() : Promise.resolve([]));

  const [mprs, pos, payments] = await Promise.all([
    when('REQUEST_APPROVAL', () => prisma.materialPurchaseRequest.findMany({
      where: { ...base, status: MPRStatus.SUBMITTED },
      orderBy: { createdAt: 'asc' }, take: LIMIT,
      include: { vendor: { select: { name: true } }, items: LINES, approvalWorkflow: WORKFLOW },
    })),
    when('PO_APPROVAL', () => prisma.purchaseOrder.findMany({
      where: { ...base, status: POStatus.PENDING_APPROVAL },
      orderBy: { createdAt: 'asc' }, take: LIMIT,
      include: { vendor: { select: { name: true } }, items: LINES, approvalWorkflow: WORKFLOW },
    })),
    when('PAYMENT', () => prisma.paymentRequest.findMany({
      where: {
        ...base,
        status: PaymentStatus.APPROVED,
        payments: { none: {} },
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
    const { waitingOn, since } = describeWaiting(r.approvalWorkflow, r.approvalWorkflow?.createdAt ?? r.updatedAt);
    add({ stage: 'REQUEST_APPROVAL', id: r.id, number: r.mprNumber, party: r.vendor?.name ?? null, summary: summarizeLines(r.items), amount: r.estimatedTotal, mprAmount: true, waitingOn, since, path: `/material-purchase-requests?id=${r.id}` });
  }
  for (const p of pos) {
    const { waitingOn, since } = describeWaiting(p.approvalWorkflow, p.approvalWorkflow?.createdAt ?? p.updatedAt);
    add({ stage: 'PO_APPROVAL', id: p.id, number: p.poNumber, party: p.vendor?.name ?? null, summary: summarizeLines(p.items), amount: p.grandTotal, waitingOn, since, path: `/pos?id=${p.id}` });
  }
  for (const p of payments) {
    // Waiting for payment since the last approval was given (the request's own date until then).
    const { since } = describeWaiting(p.approvalWorkflow, p.createdAt);
    add({ stage: 'PAYMENT', id: p.id, number: p.paymentCode, party: p.vendor?.name ?? null, summary: p.description ?? null, amount: p.amount, waitingOn: [UserRole.ACCOUNTANT], since, path: `/payments?id=${p.id}` });
  }

  return items.sort((a, b) => a.since.localeCompare(b.since));
}
