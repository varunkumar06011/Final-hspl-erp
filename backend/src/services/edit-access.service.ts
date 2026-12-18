import {
  AuditAction,
  EDIT_ACCESS_WINDOW_HOURS,
  MPRStatus,
  POStatus,
  Permission,
  canDecideEditAccess,
  hasPermission,
  isAdminRole,
  needsEditAccess,
  type EditAccessEntityType,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { logAudit } from './audit.service';
import { notifyUsers } from './push.service';

/**
 * Edit access for Supervisors.
 *
 * Until a head has approved a material request / PO the Supervisor edits it freely (as before).
 * After that they must ask an admin (with a reason, shown in the admin's My Work). An approved
 * request lets the requester edit THAT record for EDIT_ACCESS_WINDOW_HOURS, and the edit stands:
 * no new approval round. Everyone else (heads, admins) is unaffected.
 */

export type EditAccessRow = NonNullable<Awaited<ReturnType<typeof prisma.editAccessRequest.findFirst>>>;

export class EditAccessError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

interface Actor {
  id: string;
  name: string;
  role: string;
  extraPermissions?: readonly string[] | null;
}

// ── Is the record past head approval? (pure) ─────────────────────────────────

/** A request is locked once a head approved it (the head's approval settles it). */
export function isMprLocked(status: string): boolean {
  return status === MPRStatus.APPROVED || status === MPRStatus.QUOTATIONS_RECEIVED;
}

/** A PO is locked once it is approved, or while pending if a step (the head's) is already approved. */
export function isPoLocked(status: string, anyStepApproved: boolean): boolean {
  if (status === POStatus.APPROVED || status === POStatus.PARTIALLY_DELIVERED || status === POStatus.DELIVERED) return true;
  return status === POStatus.PENDING_APPROVAL && anyStepApproved;
}

async function loadRecord(
  projectId: string,
  entityType: EditAccessEntityType,
  entityId: string,
): Promise<{ number: string; locked: boolean } | null> {
  if (entityType === 'MATERIAL_PURCHASE_REQUEST') {
    const r = await prisma.materialPurchaseRequest.findFirst({
      where: { id: entityId, projectId, deletedAt: null },
      select: { mprNumber: true, status: true },
    });
    return r ? { number: r.mprNumber, locked: isMprLocked(r.status) } : null;
  }
  const po = await prisma.purchaseOrder.findFirst({
    where: { id: entityId, projectId, deletedAt: null },
    select: { poNumber: true, status: true, approvalWorkflowId: true },
  });
  if (!po) return null;
  const approvedStep =
    po.status === POStatus.PENDING_APPROVAL && po.approvalWorkflowId
      ? (await prisma.approvalStep.count({ where: { workflowId: po.approvalWorkflowId, status: 'APPROVED' } })) > 0
      : false;
  return { number: po.poNumber, locked: isPoLocked(po.status, approvedStep) };
}

// ── The check the edit endpoints call ────────────────────────────────────────

export function grantIsLive(g: { status: string; expiresAt: Date | null } | null | undefined, now = new Date()): boolean {
  return !!g && g.status === 'APPROVED' && !!g.expiresAt && g.expiresAt.getTime() > now.getTime();
}

export async function findLiveGrant(userId: string, entityType: EditAccessEntityType, entityId: string) {
  const g = await prisma.editAccessRequest.findFirst({
    where: { requestedById: userId, entityType, entityId, status: 'APPROVED', expiresAt: { gt: new Date() } },
    orderBy: { decidedAt: 'desc' },
  });
  return grantIsLive(g) ? g : null;
}

export type EditCheck =
  | { ok: true; /** the edit rides on an approved request: it stands, no new approval */ viaGrant: boolean; requestId?: string }
  | { ok: false; code: 'EDIT_ACCESS_REQUIRED'; message: string };

/**
 * May this user change this record now? `locked` is whether the record is already head-approved
 * (the caller knows its own status). Only Supervisors / Site Supervisors are ever refused.
 */
export async function checkEditAccess(user: Actor, entityType: EditAccessEntityType, entityId: string, locked: boolean): Promise<EditCheck> {
  if (!locked || !needsEditAccess(user.role, user.extraPermissions)) return { ok: true, viaGrant: false };
  const grant = await findLiveGrant(user.id, entityType, entityId);
  if (grant) return { ok: true, viaGrant: true, requestId: grant.id };
  return {
    ok: false,
    code: 'EDIT_ACCESS_REQUIRED',
    message: 'This is already approved. Ask for edit access (with a reason) and an admin will approve it, then you can edit it.',
  };
}

// ── Requests ─────────────────────────────────────────────────────────────────

const LABEL: Record<EditAccessEntityType, string> = { MATERIAL_PURCHASE_REQUEST: 'request', PURCHASE_ORDER: 'PO' };
const PAGE: Record<EditAccessEntityType, string> = { MATERIAL_PURCHASE_REQUEST: '/material-purchase-requests', PURCHASE_ORDER: '/pos' };
export const recordPath = (type: string, id: string) => `${PAGE[type as EditAccessEntityType] ?? '/my-work'}?id=${id}`;

async function adminIds(): Promise<string[]> {
  const rows = await prisma.user.findMany({ where: { isActive: true, role: { startsWith: 'ADMIN' } }, select: { id: true, role: true } });
  return rows.filter((u) => isAdminRole(u.role)).map((u) => u.id);
}

async function tell(userIds: string[], projectId: string, type: string, title: string, body: string, url: string, entityType: string) {
  if (userIds.length === 0) return;
  try {
    await prisma.appNotification.createMany({ data: userIds.map((userId) => ({ userId, projectId, type, title, body, url, entityType })) });
    await notifyUsers(userIds, { entityType, entityId: '', title, body, url }, 'entity_created');
  } catch (err) {
    console.error('[EditAccess] notification failed:', err);
  }
}

export async function createEditAccessRequest(
  projectId: string,
  user: Actor,
  input: { entityType: EditAccessEntityType; entityId: string; reason: string },
): Promise<EditAccessRow> {
  const perm = input.entityType === 'PURCHASE_ORDER' ? Permission.CREATE_PO : Permission.CREATE_MPR;
  if (!hasPermission(user.role, perm, user.extraPermissions)) throw new EditAccessError(403, 'You cannot edit this kind of record');
  if (!needsEditAccess(user.role, user.extraPermissions)) throw new EditAccessError(400, 'You can edit this directly, no request needed');

  const record = await loadRecord(projectId, input.entityType, input.entityId);
  if (!record) throw new EditAccessError(404, 'Record not found');
  if (!record.locked) throw new EditAccessError(400, 'This is not approved yet, so you can edit it directly');

  const open = await prisma.editAccessRequest.findFirst({
    where: {
      requestedById: user.id,
      entityType: input.entityType,
      entityId: input.entityId,
      OR: [{ status: 'PENDING' }, { status: 'APPROVED', expiresAt: { gt: new Date() } }],
    },
  });
  if (open) {
    throw new EditAccessError(409, open.status === 'PENDING' ? 'You already asked for edit access. Waiting for an admin.' : 'You already have edit access to this record');
  }

  const row = await prisma.editAccessRequest.create({
    data: {
      projectId,
      entityType: input.entityType,
      entityId: input.entityId,
      entityNumber: record.number,
      requestedById: user.id,
      reason: input.reason.trim(),
    },
  });
  await logAudit({
    userId: user.id,
    action: AuditAction.CREATE,
    entityType: 'EDIT_ACCESS_REQUEST',
    entityId: row.id,
    projectId,
    newValue: { target: record.number, reason: row.reason },
  });
  void tell(
    (await adminIds()).filter((id) => id !== user.id),
    projectId,
    'EDIT_ACCESS_REQUEST',
    'Edit access requested',
    `${user.name} wants to edit ${LABEL[input.entityType]} ${record.number}: ${row.reason}`,
    '/my-work',
    'EDIT_ACCESS_REQUEST',
  );
  return row;
}

export async function decideEditAccessRequest(
  projectId: string,
  user: Actor,
  id: string,
  decision: 'APPROVED' | 'REJECTED',
  note?: string,
): Promise<EditAccessRow> {
  if (!canDecideEditAccess(user.role, user.extraPermissions)) throw new EditAccessError(403, 'Only an admin can decide on edit access');
  const decidedAt = new Date();
  // Claimed atomically: two admins cannot both decide, and a cancelled request cannot be approved.
  const claimed = await prisma.editAccessRequest.updateMany({
    where: { id, projectId, status: 'PENDING' },
    data: {
      status: decision,
      decidedById: user.id,
      decidedAt,
      decisionNote: note?.trim() || null,
      expiresAt: decision === 'APPROVED' ? new Date(decidedAt.getTime() + EDIT_ACCESS_WINDOW_HOURS * 3_600_000) : null,
    },
  });
  if (claimed.count === 0) {
    const exists = await prisma.editAccessRequest.findFirst({ where: { id, projectId }, select: { status: true } });
    if (!exists) throw new EditAccessError(404, 'Request not found');
    throw new EditAccessError(409, `This request was already ${exists.status.toLowerCase()}`);
  }
  const row = (await prisma.editAccessRequest.findUnique({ where: { id } }))!;
  await logAudit({
    userId: user.id,
    action: decision === 'APPROVED' ? AuditAction.APPROVE : AuditAction.REJECT,
    entityType: 'EDIT_ACCESS_REQUEST',
    entityId: row.id,
    projectId,
    newValue: { target: row.entityNumber, note: row.decisionNote, expiresAt: row.expiresAt },
  });
  const type = row.entityType as EditAccessEntityType;
  void tell(
    [row.requestedById],
    projectId,
    decision === 'APPROVED' ? 'EDIT_ACCESS_APPROVED' : 'EDIT_ACCESS_REJECTED',
    decision === 'APPROVED' ? 'Edit access approved' : 'Edit access rejected',
    decision === 'APPROVED'
      ? `You can now edit ${LABEL[type]} ${row.entityNumber} for ${EDIT_ACCESS_WINDOW_HOURS} hours.${row.decisionNote ? ` ${row.decisionNote}` : ''}`
      : `Edit access to ${LABEL[type]} ${row.entityNumber} was rejected.${row.decisionNote ? ` ${row.decisionNote}` : ''}`,
    recordPath(row.entityType, row.entityId),
    'EDIT_ACCESS_REQUEST',
  );
  return row;
}

export async function cancelEditAccessRequest(projectId: string, userId: string, id: string): Promise<void> {
  const r = await prisma.editAccessRequest.updateMany({
    where: { id, projectId, requestedById: userId, status: 'PENDING' },
    data: { status: 'CANCELLED' },
  });
  if (r.count === 0) throw new EditAccessError(404, 'No open request to cancel');
}

/** The caller's own requests that still matter: waiting, live grants and the latest refusal per record. */
export async function myEditAccess(projectId: string, userId: string) {
  const rows = await prisma.editAccessRequest.findMany({
    where: {
      projectId,
      requestedById: userId,
      OR: [
        { status: 'PENDING' },
        { status: 'APPROVED', expiresAt: { gt: new Date() } },
        { status: 'REJECTED', decidedAt: { gt: new Date(Date.now() - 24 * 3_600_000) } },
      ],
    },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  // One row per record: the newest wins (a live grant beats an older refusal).
  const seen = new Set<string>();
  return rows.filter((r) => {
    const k = `${r.entityType}:${r.entityId}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
