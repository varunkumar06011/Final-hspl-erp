/**
 * Manual reminders for the All Pending page (requests and POs waiting for approval, approved
 * payments waiting to be paid).
 *
 * Someone presses the bell on an All Pending row; the server confirms the record is still in the
 * All Pending list, works out who has to act on it right now, and nudges exactly those people
 * (live pop-up + sound over the socket, push for closed apps). Every reminder is kept in
 * `pending_reminders` (history, counts, acknowledgement and the cooldown check). Reminders are
 * not written to the notification bell and never appear in My Work.
 *
 * A reminder never touches the record: no status, approval step or payment changes here.
 */
import {
  Permission,
  QUOTATION_FINALIZER_ROLES,
  UserRole,
  hasPermission,
  isAdminRole,
  isModuleSwitchedOff,
  isFirstLevelApproverRole,
  isWorkflowOpenToRole,
  SocketEvents,
  type ModuleAccessMap,
  type ReminderPayload,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { emitToUserInProject } from '../socket';
import { notifyUsers } from './push.service';
import { holdersAmong, permissionForNext } from './payout.service';
import { projectTitlePrefix } from './project.service';
import { getPending, visibleStages, type PendingStage } from './pending.service';
import type { PendingModule } from './universal-pending.service';

/** What All Pending lists: requests (MPR) and POs awaiting approval, approved payments awaiting payment. */
export type ReminderModule = 'MPR' | 'PO' | 'PAYMENT';
export const REMINDER_MODULES: ReminderModule[] = ['MPR', 'PO', 'PAYMENT'];
export type ReminderKind = 'APPROVAL' | 'PAYMENT';
type ReminderAction = 'APPROVE' | 'RECORD_PAYMENT' | 'AUTHORIZE_PAYMENT' | 'VERIFY_PAYMENT' | 'REPAY_PAYMENT';

export const STAGE_OF: Record<ReminderModule, PendingStage> = { MPR: 'REQUEST_APPROVAL', PO: 'PO_APPROVAL', PAYMENT: 'PAYMENT' };
export const REMINDER_SWITCH: Record<ReminderModule, string> = { MPR: 'mpr', PO: 'purchaseOrders', PAYMENT: 'payments' };

export type ReminderErrorCode = 'NOT_FOUND' | 'NOT_PENDING' | 'FORBIDDEN' | 'NO_RECIPIENT' | 'SELF_RESPONSIBLE' | 'COOLDOWN';

export class ReminderError extends Error {
  constructor(
    public code: ReminderErrorCode,
    public status: number,
    message: string,
    public nextAllowedAt?: Date,
  ) {
    super(message);
  }
}

/** Minutes between two reminders for the same request and person (env REMINDER_COOLDOWN_MINUTES, default 15). */
export function cooldownMs(): number {
  const raw = Number(process.env.REMINDER_COOLDOWN_MINUTES);
  const minutes = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 24 * 60) : 15;
  return Math.round(minutes * 60_000);
}

export interface ReminderSender {
  id: string;
  name: string;
  role: string;
  extraPermissions?: string[];
  moduleAccess?: ModuleAccessMap | null;
}

export interface Candidate {
  id: string;
  name: string;
  role: string;
  extraPermissions: string[];
  moduleAccess: ModuleAccessMap | null;
}

/** What is pending, since when, and the rule that says who has to act. */
interface Target {
  number: string;
  action: ReminderAction;
  kind: ReminderKind;
  /** All Pending page, opened on this record. */
  path: string;
  since: Date | null;
  /** Users who have to act (before the sender and switched-off modules are removed). */
  responsible: (users: Candidate[]) => Candidate[];
}

interface Step { approverRole: string; approverUserId: string | null; status: string }
export interface Workflow { approvalPolicy: string | null; steps: Step[] }

export const MODULE_SWITCH: Partial<Record<PendingModule, string>> = {
  MPR: 'mpr', SITE_BILL: 'siteBills', QUOTATION: 'quotations', PO: 'purchaseOrders', INVOICE: 'invoices',
  PAYMENT: 'payments', VOUCHER: 'vouchers', BUDGET_REVISION: 'budgetHeads',
};

export const own = (u: Candidate) => u.extraPermissions.filter((p) => p !== '*');

/** The steps still waiting on someone, by the same rules the approval itself follows. */
export function openSteps(wf: Workflow | null): Step[] {
  if (!wf) return [];
  // Once one head has signed off, the policy no longer needs the other head's step, though it stays open in the data.
  const headDone = (wf.approvalPolicy === 'HEAD_THEN_ADMIN' || wf.approvalPolicy === 'HEAD_GROUPS') &&
    wf.steps.some((s) => s.status === 'APPROVED' && isFirstLevelApproverRole(s.approverRole));
  return wf.steps.filter(
    (step) =>
      step.status === 'PENDING' &&
      !(headDone && isFirstLevelApproverRole(step.approverRole)) &&
      // An admin step stays hidden until a head has approved (HEAD_THEN_ADMIN).
      isWorkflowOpenToRole(wf, step.approverRole, []),
  );
}

/** People holding a step that is open for them now, following the same rules as the approval itself. */
export function approversOf(wf: Workflow | null): (users: Candidate[]) => Candidate[] {
  return (users) => {
    const decided = new Set((wf?.steps ?? []).filter((s) => s.approverUserId && s.status !== 'PENDING').map((s) => s.approverUserId));
    const out = new Map<string, Candidate>();
    for (const step of openSteps(wf)) {
      for (const u of users) {
        const holds = step.approverUserId ? u.id === step.approverUserId : u.role === step.approverRole;
        if (holds && !decided.has(u.id)) out.set(u.id, u);
      }
    }
    return [...out.values()];
  };
}

export const finalizers = (users: Candidate[]) =>
  users.filter((u) => (QUOTATION_FINALIZER_ROLES as readonly string[]).includes(u.role));
export const adminFinance = (users: Candidate[]) =>
  users.filter((u) => isAdminRole(u.role) && hasPermission(u.role, Permission.VIEW_FINANCIALS, own(u)));
/** The one person who raised the record (for a payment request, the accountant who raised it). */
export const creatorOf = (userId: string | null | undefined) => (users: Candidate[]) =>
  userId ? users.filter((u) => u.id === userId) : [];
export const accountants = (users: Candidate[]) =>
  users.filter((u) => u.role === UserRole.ACCOUNTANT || own(u).includes(Permission.CREATE_PAYMENT));
/** Fallback for a payment request without a workflow: holders of a payment approval step. */
export const paymentApprovers = (users: Candidate[]) =>
  users.filter(
    (u) =>
      hasPermission(u.role, Permission.APPROVE_PAYMENT_STEP_1, own(u)) ||
      hasPermission(u.role, Permission.APPROVE_PAYMENT_STEP_2, own(u)),
  );

const WORKFLOW_SELECT = { approvalPolicy: true, steps: { select: { approverRole: true, approverUserId: true, status: true } } } as const;

/** The workflow linked to this record itself (the same one All Pending reads), never one found by id alone. */
async function workflowOf(projectId: string, module: 'MPR' | 'PO', id: string): Promise<Workflow | null> {
  const select = { approvalWorkflow: { select: WORKFLOW_SELECT } };
  const rec = module === 'MPR'
    ? await prisma.materialPurchaseRequest.findFirst({ where: { id, projectId }, select })
    : await prisma.purchaseOrder.findFirst({ where: { id, projectId }, select });
  if (rec?.approvalWorkflow) return rec.approvalWorkflow as Workflow;
  // Records whose workflow was never linked on the record: the latest workflow raised for this record.
  const wf = await prisma.approvalWorkflow.findFirst({ where: { projectId, entityId: id }, orderBy: { createdAt: 'desc' }, select: WORKFLOW_SELECT });
  return (wf as Workflow | null) ?? null;
}

export const hasOpenStep = (wf: Workflow | null) => !!wf && wf.steps.some((s) => s.status === 'PENDING');

/** Where the All Pending page shows this record: the row is scrolled to and highlighted. */
export const allPendingPath = (module: ReminderModule, id: string) => `/all-pending?focus=${module}:${id}`;

/**
 * The pending record, or null once it has left All Pending (decided, paid, cancelled...).
 * Membership comes from the All Pending list itself, so a reminder is possible exactly where
 * the page shows a row.
 */
export async function loadTarget(projectId: string, module: ReminderModule, id: string): Promise<Target | null> {
  const all = await getPending(projectId, { role: UserRole.ADMIN, extraPermissions: ['*'] });
  const hit = all.find((i) => i.stage === STAGE_OF[module] && i.id === id);
  if (!hit) return null;
  const path = allPendingPath(module, id);
  const since = new Date(hit.since);
  if (module === 'PAYMENT') {
    // An approved payment waits on whoever holds the permission for its next payout step: the same people All Pending shows.
    const payout = await prisma.paymentPayout.findUnique({ where: { paymentRequestId: id }, select: { stage: true } });
    const permission = permissionForNext(payout?.stage);
    const action: ReminderAction = payout?.stage === 'PAYMENT_INITIATED' || payout?.stage === 'REPAYMENT_INITIATED' ? 'VERIFY_PAYMENT' : permission === Permission.AUTHORIZE_PAYOUT ? 'AUTHORIZE_PAYMENT' : payout?.stage === 'PAYMENT_RETURNED' ? 'REPAY_PAYMENT' : 'RECORD_PAYMENT';
    return { number: hit.number, action, kind: 'PAYMENT', path, since, responsible: (users) => (permission ? (holdersAmong(users, permission) as Candidate[]) : []) };
  }
  return { number: hit.number, action: 'APPROVE', kind: 'APPROVAL', path, since, responsible: approversOf(await workflowOf(projectId, module, id)) };
}

/** The sender must be able to see this record in All Pending, the same rule the page itself uses. */
export function maySee(sender: ReminderSender, module: ReminderModule): boolean {
  return visibleStages({ role: sender.role, extraPermissions: sender.extraPermissions, moduleAccess: sender.moduleAccess }).has(STAGE_OF[module]);
}

export interface SendResult {
  sent: { recipientId: string; recipientName: string; reminderId: string }[];
  /** Responsible people skipped because they were reminded within the cooldown. */
  coolingDown: { recipientId: string; nextAllowedAt: string }[];
  nextAllowedAt: string;
  delivered: { live: number; push: boolean };
}

const inFlight = new Set<string>();

export async function sendReminder(
  projectId: string,
  sender: ReminderSender,
  input: { module: ReminderModule; id: string },
): Promise<SendResult> {
  const { module, id } = input;
  const key = `${module}:${id}`;
  // A second click while the first is still being handled is simply refused.
  if (inFlight.has(key)) throw new ReminderError('COOLDOWN', 429, 'A reminder for this request is already being sent.', new Date(Date.now() + cooldownMs()));
  inFlight.add(key);
  try {
    if (!maySee(sender, module)) throw new ReminderError('FORBIDDEN', 403, 'You are not allowed to send reminders for this record.');
    const target = await loadTarget(projectId, module, id);
    if (!target) throw new ReminderError('NOT_PENDING', 409, 'Nothing is pending on this record any more, so a reminder cannot be sent.');

    const users = (await prisma.user.findMany({
      where: { isActive: true, role: { not: 'PHOTO_UPLOADER' } },
      select: { id: true, name: true, role: true, extraPermissions: true, moduleAccess: true },
    })) as unknown as Candidate[];
    const moduleKey = REMINDER_SWITCH[module];
    const responsible = target
      .responsible(users)
      .filter((u) => !isModuleSwitchedOff({ role: u.role, extraPermissions: own(u), moduleAccess: u.moduleAccess }, moduleKey));
    if (responsible.length === 0) {
      throw new ReminderError('NO_RECIPIENT', 422, 'No one is assigned to act on this request yet, so there is nobody to remind.');
    }
    const recipients = responsible.filter((u) => u.id !== sender.id);
    if (recipients.length === 0) {
      throw new ReminderError('SELF_RESPONSIBLE', 422, 'You are the person this request is waiting on, so there is nobody else to remind.');
    }

    const cooldown = cooldownMs();
    const now = Date.now();
    const created = await prisma.$transaction(async (tx) => {
      // One reminder per request at a time, even across server instances.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
      const recent = await tx.pendingReminder.findMany({
        where: { entityType: module, entityId: id, recipientId: { in: recipients.map((r) => r.id) }, createdAt: { gt: new Date(now - cooldown) } },
        orderBy: { createdAt: 'desc' },
        select: { recipientId: true, createdAt: true },
      });
      const lastAt = new Map<string, Date>();
      for (const r of recent) if (!lastAt.has(r.recipientId)) lastAt.set(r.recipientId, r.createdAt);
      const cooling = recipients.filter((r) => lastAt.has(r.id));
      const fresh = recipients.filter((r) => !lastAt.has(r.id));
      const coolingDown = cooling.map((r) => ({ recipientId: r.id, nextAllowedAt: new Date(lastAt.get(r.id)!.getTime() + cooldown).toISOString() }));
      if (fresh.length === 0) {
        const next = new Date(Math.min(...coolingDown.map((c) => Date.parse(c.nextAllowedAt))));
        throw new ReminderError('COOLDOWN', 429, 'A reminder was sent recently. Please wait before sending another.', next);
      }
      const rows = [];
      for (const r of fresh) {
        rows.push(
          await tx.pendingReminder.create({
            data: {
              projectId, entityType: module, entityId: id, entityNumber: target.number, kind: target.kind, action: target.action,
              path: target.path, senderId: sender.id, recipientId: r.id, pendingSince: target.since,
            },
            select: { id: true, recipientId: true, createdAt: true },
          }),
        );
      }
      return { rows, coolingDown };
    });

    // Delivery (best effort: the reminder is already recorded).
    const sentAt = created.rows[0].createdAt;
    const prefix = await projectTitlePrefix(projectId).catch(() => '');
    let live = 0;
    const names = new Map(users.map((u) => [u.id, u.name]));
    for (const row of created.rows) {
      const payload: ReminderPayload = {
        id: row.id, senderName: sender.name, module, number: target.number, action: target.action, path: target.path,
        pendingSince: target.since ? target.since.toISOString() : null, sentAt: row.createdAt.toISOString(),
      };
      const sockets = await emitToUserInProject(row.recipientId, projectId, SocketEvents.REMINDER_RECEIVED, payload);
      live += sockets;
      if (sockets > 0) await prisma.pendingReminder.update({ where: { id: row.id }, data: { deliveredLive: true } }).catch(() => undefined);
    }
    const ids = created.rows.map((r) => r.recipientId);
    const title = `${prefix}Reminder: ${target.number}`;
    const body = `${sender.name} is waiting for you to ${ACTION_TEXT[target.action]} ${target.number}.`;
    let push = false;
    try {
      await notifyUsers(ids, { entityType: module, entityId: id, title, body, url: target.path }, 'reminder');
      push = true;
      await prisma.pendingReminder.updateMany({ where: { id: { in: created.rows.map((r) => r.id) } }, data: { pushSent: true } });
    } catch (err) {
      console.error('[Reminder] push notification failed:', err);
    }

    return {
      sent: created.rows.map((r) => ({ recipientId: r.recipientId, recipientName: names.get(r.recipientId) ?? '', reminderId: r.id })),
      coolingDown: created.coolingDown,
      nextAllowedAt: new Date(sentAt.getTime() + cooldown).toISOString(),
      delivered: { live, push },
    };
  } finally {
    inFlight.delete(key);
  }
}

const ACTION_TEXT: Record<ReminderAction, string> = {
  APPROVE: 'approve',
  RECORD_PAYMENT: 'initiate the payment for',
  AUTHORIZE_PAYMENT: 'authorise at the bank the payment',
  VERIFY_PAYMENT: 'verify against the bank the payment',
  REPAY_PAYMENT: 'repay the returned payment',
};

// ─── Status, history, inbox ──────────────────────────────────

export type DeliveryStatus = 'ACKNOWLEDGED' | 'DISMISSED' | 'DELIVERED' | 'SENT' | 'QUEUED';
export const deliveryStatus = (r: { acknowledgedAt: Date | null; dismissedAt: Date | null; deliveredLive: boolean; pushSent: boolean }): DeliveryStatus =>
  r.acknowledgedAt ? 'ACKNOWLEDGED' : r.dismissedAt ? 'DISMISSED' : r.deliveredLive ? 'DELIVERED' : r.pushSent ? 'SENT' : 'QUEUED';

export interface ReminderSummary {
  module: string;
  id: string;
  count: number;
  lastSentAt: string;
  lastSentBy: string;
  recipients: string[];
  status: DeliveryStatus;
  nextAllowedAt: string;
}

const SUMMARY_DAYS = 60;

/** One line per record that was reminded lately: count, last sender, recipients, status, next allowed time. */
export async function getSummary(projectId: string): Promise<{ cooldownMinutes: number; items: ReminderSummary[] }> {
  const cooldown = cooldownMs();
  const rows = await prisma.pendingReminder.findMany({
    where: { projectId, createdAt: { gt: new Date(Date.now() - SUMMARY_DAYS * 86_400_000) } },
    orderBy: { createdAt: 'desc' },
    take: 5000,
    select: { entityType: true, entityId: true, senderId: true, recipientId: true, createdAt: true, acknowledgedAt: true, dismissedAt: true, deliveredLive: true, pushSent: true },
  });
  const byKey = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = `${r.entityType}:${r.entityId}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  const userIds = new Set<string>();
  for (const list of byKey.values()) {
    // The newest batch: reminders sent in the same moment to each responsible person.
    const batch = list.filter((r) => list[0].createdAt.getTime() - r.createdAt.getTime() < 10_000);
    userIds.add(list[0].senderId);
    batch.forEach((r) => userIds.add(r.recipientId));
  }
  const users = await prisma.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, name: true } });
  const name = new Map(users.map((u) => [u.id, u.name]));
  const items: ReminderSummary[] = [];
  for (const [k, list] of byKey) {
    const batch = list.filter((r) => list[0].createdAt.getTime() - r.createdAt.getTime() < 10_000);
    const [module, ...rest] = k.split(':');
    // Best status among the last batch's recipients (the one furthest along).
    const order: DeliveryStatus[] = ['ACKNOWLEDGED', 'DISMISSED', 'DELIVERED', 'SENT', 'QUEUED'];
    const status = order.find((s) => batch.some((r) => deliveryStatus(r) === s)) ?? 'QUEUED';
    items.push({
      module, id: rest.join(':'), count: list.length, lastSentAt: list[0].createdAt.toISOString(),
      lastSentBy: name.get(list[0].senderId) ?? '', recipients: [...new Set(batch.map((r) => name.get(r.recipientId) ?? ''))].filter(Boolean),
      status, nextAllowedAt: new Date(list[0].createdAt.getTime() + cooldown).toISOString(),
    });
  }
  return { cooldownMinutes: Math.round(cooldown / 60000), items };
}

export async function getHistory(projectId: string, module: string, id: string) {
  const rows = await prisma.pendingReminder.findMany({
    where: { projectId, entityType: module, entityId: id },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(rows.flatMap((r) => [r.senderId, r.recipientId]))] } },
    select: { id: true, name: true },
  });
  const name = new Map(users.map((u) => [u.id, u.name]));
  return rows.map((r) => ({
    id: r.id, sentAt: r.createdAt.toISOString(), sender: name.get(r.senderId) ?? '', recipient: name.get(r.recipientId) ?? '',
    action: r.action, status: deliveryStatus(r), acknowledgedAt: r.acknowledgedAt?.toISOString() ?? null,
  }));
}

/** Reminders for this user that nobody has acknowledged or dismissed yet (last 24 h). */
export async function getInbox(projectId: string, userId: string): Promise<ReminderPayload[]> {
  const rows = await prisma.pendingReminder.findMany({
    where: { projectId, recipientId: userId, acknowledgedAt: null, dismissedAt: null, createdAt: { gt: new Date(Date.now() - 86_400_000) } },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });
  if (rows.length === 0) return [];
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.senderId))] } }, select: { id: true, name: true } });
  const name = new Map(users.map((u) => [u.id, u.name]));
  return rows.map((r) => ({
    id: r.id, senderName: name.get(r.senderId) ?? '', module: r.entityType, number: r.entityNumber, action: r.action, path: r.path,
    pendingSince: r.pendingSince?.toISOString() ?? null, sentAt: r.createdAt.toISOString(),
  }));
}

export async function respond(userId: string, reminderId: string, how: 'ACKNOWLEDGE' | 'DISMISS'): Promise<boolean> {
  const at = new Date();
  const res = await prisma.pendingReminder.updateMany({
    where: { id: reminderId, recipientId: userId, ...(how === 'ACKNOWLEDGE' ? { acknowledgedAt: null } : { dismissedAt: null, acknowledgedAt: null }) },
    data: how === 'ACKNOWLEDGE' ? { acknowledgedAt: at } : { dismissedAt: at },
  });
  if (res.count > 0) return true;
  // Already answered counts as success for the recipient's own reminder.
  const own = await prisma.pendingReminder.count({ where: { id: reminderId, recipientId: userId } });
  return own > 0;
}
