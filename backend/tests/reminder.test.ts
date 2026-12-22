import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => {
  const d: Record<string, any> = {
    purchaseOrder: { findFirst: vi.fn() },
    approvalWorkflow: { findFirst: vi.fn() },
    user: { findMany: vi.fn() },
    pendingReminder: { findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
    appNotification: { createMany: vi.fn() },
    $executeRaw: vi.fn(),
  };
  d.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(d));
  return d;
});
vi.mock('../src/config/prisma', () => ({ prisma: db }));
const socket = vi.hoisted(() => ({ emitToUserInProject: vi.fn() }));
vi.mock('../src/socket', () => socket);
const push = vi.hoisted(() => ({ notifyUsers: vi.fn() }));
vi.mock('../src/services/push.service', () => push);
vi.mock('../src/services/project.service', () => ({ projectTitlePrefix: vi.fn(async () => '') }));

import { sendReminder, ReminderError, cooldownMs } from '../src/services/reminder.service';

const head = { id: 'head1', name: 'Head', role: 'PROJECT_HEAD', extraPermissions: [], moduleAccess: null };
const head2 = { id: 'head2', name: 'Head Two', role: 'HEAD_OF_CONSTRUCTION', extraPermissions: [], moduleAccess: null };
const admin = { id: 'adm', name: 'Admin', role: 'ADMIN', extraPermissions: [], moduleAccess: null };
const accountant = { id: 'acc', name: 'Acc', role: 'ACCOUNTANT', extraPermissions: [], moduleAccess: null };
const sender = { id: 'acc', name: 'Acc', role: 'ACCOUNTANT', extraPermissions: [] as string[] };

const pendingPo = () => db.purchaseOrder.findFirst.mockResolvedValue({ poNumber: 'VGH-PO001', createdAt: new Date('2026-12-01'), createdBy: 'acc' });
const workflow = (steps: unknown[], approvalPolicy: string | null = null) =>
  db.approvalWorkflow.findFirst.mockResolvedValue({ approvalPolicy, steps });

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findMany.mockResolvedValue([head, head2, admin, accountant]);
  db.pendingReminder.findMany.mockResolvedValue([]);
  db.pendingReminder.create.mockImplementation(async ({ data }: any) => ({ id: `r-${data.recipientId}`, recipientId: data.recipientId, createdAt: new Date() }));
  db.pendingReminder.update.mockResolvedValue({});
  db.pendingReminder.updateMany.mockResolvedValue({ count: 1 });
  db.appNotification.createMany.mockResolvedValue({ count: 1 });
  socket.emitToUserInProject.mockResolvedValue(1);
});

describe('sendReminder', () => {
  it('reminds only the holders of the open approval step, not other users', async () => {
    pendingPo();
    workflow([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]);
    const res = await sendReminder('p1', sender, { module: 'PO', id: 'po1', kind: 'APPROVAL' });
    expect(res.sent.map((s) => s.recipientId)).toEqual(['head1']);
    expect(db.pendingReminder.create).toHaveBeenCalledTimes(1);
    expect(socket.emitToUserInProject).toHaveBeenCalledWith('head1', 'p1', 'reminder:received', expect.objectContaining({ number: 'VGH-PO001', senderName: 'Acc' }));
    expect(push.notifyUsers).toHaveBeenCalledWith(['head1'], expect.anything(), 'reminder');
  });

  it('keeps admins out until a head has approved (HEAD_THEN_ADMIN), then follows to the admin', async () => {
    pendingPo();
    workflow([
      { approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' },
      { approverRole: 'ADMIN', approverUserId: null, status: 'PENDING' },
    ], 'HEAD_THEN_ADMIN');
    let res = await sendReminder('p1', sender, { module: 'PO', id: 'po1', kind: 'APPROVAL' });
    expect(res.sent.map((s) => s.recipientId)).toEqual(['head1']);

    workflow([
      { approverRole: 'PROJECT_HEAD', approverUserId: 'head1', status: 'APPROVED' },
      { approverRole: 'ADMIN', approverUserId: null, status: 'PENDING' },
    ], 'HEAD_THEN_ADMIN');
    res = await sendReminder('p1', sender, { module: 'PO', id: 'po1', kind: 'APPROVAL' });
    expect(res.sent.map((s) => s.recipientId)).toEqual(['adm']);
  });

  it('refuses when nothing is pending any more and sends nothing', async () => {
    db.purchaseOrder.findFirst.mockResolvedValue(null);
    await expect(sendReminder('p1', sender, { module: 'PO', id: 'po1', kind: 'APPROVAL' })).rejects.toMatchObject({ code: 'NOT_PENDING', status: 409 });
    expect(db.pendingReminder.create).not.toHaveBeenCalled();
  });

  it('errors when no one is assigned to the step', async () => {
    pendingPo();
    workflow([{ approverRole: 'ACCOUNTS_HEAD', approverUserId: null, status: 'PENDING' }]);
    await expect(sendReminder('p1', sender, { module: 'PO', id: 'po1', kind: 'APPROVAL' })).rejects.toMatchObject({ code: 'NO_RECIPIENT', status: 422 });
  });

  it('does not remind the sender about their own pending action', async () => {
    pendingPo();
    workflow([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]);
    await expect(
      sendReminder('p1', { id: 'head1', name: 'Head', role: 'PROJECT_HEAD', extraPermissions: [] }, { module: 'PO', id: 'po1', kind: 'APPROVAL' }),
    ).rejects.toMatchObject({ code: 'SELF_RESPONSIBLE' });
  });

  it('blocks a repeat inside the cooldown with the next allowed time, then allows a newly assigned person', async () => {
    pendingPo();
    workflow([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]);
    const at = new Date(Date.now() - 5 * 60_000);
    db.pendingReminder.findMany.mockResolvedValue([{ recipientId: 'head1', createdAt: at }]);
    const err = await sendReminder('p1', sender, { module: 'PO', id: 'po1', kind: 'APPROVAL' }).catch((e) => e);
    expect(err).toBeInstanceOf(ReminderError);
    expect(err.code).toBe('COOLDOWN');
    expect(err.nextAllowedAt.getTime()).toBe(at.getTime() + cooldownMs());
    expect(db.pendingReminder.create).not.toHaveBeenCalled();

    // Responsibility moved to the other head: a different person, so not on cooldown.
    workflow([{ approverRole: 'HEAD_OF_CONSTRUCTION', approverUserId: null, status: 'PENDING' }]);
    const res = await sendReminder('p1', sender, { module: 'PO', id: 'po1', kind: 'APPROVAL' });
    expect(res.sent.map((s) => s.recipientId)).toEqual(['head2']);
  });

  it('refuses a second click while the first is still being handled', async () => {
    pendingPo();
    workflow([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]);
    const [a, b] = await Promise.allSettled([
      sendReminder('p1', sender, { module: 'PO', id: 'po1', kind: 'APPROVAL' }),
      sendReminder('p1', sender, { module: 'PO', id: 'po1', kind: 'APPROVAL' }),
    ]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(db.pendingReminder.create).toHaveBeenCalledTimes(1);
  });

  it('refuses a sender with no business with the record', async () => {
    pendingPo();
    workflow([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]);
    await expect(
      sendReminder('p1', { id: 'x', name: 'Site', role: 'SITE_SUPERVISOR_UNKNOWN', extraPermissions: [] }, { module: 'PO', id: 'po1', kind: 'APPROVAL' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });
});
