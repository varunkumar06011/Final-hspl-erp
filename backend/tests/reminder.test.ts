import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => {
  const d: Record<string, any> = {
    approvalWorkflow: { findFirst: vi.fn() },
    paymentRequest: { findFirst: vi.fn() },
    paymentPayout: { findUnique: vi.fn() },
    purchaseOrder: { findFirst: vi.fn() },
    materialPurchaseRequest: { findFirst: vi.fn() },
    user: { findMany: vi.fn() },
    pendingReminder: { findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
    appNotification: { createMany: vi.fn() },
    $executeRaw: vi.fn(),
  };
  d.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(d));
  return d;
});
vi.mock('../src/config/prisma', () => ({ prisma: db }));
const pending = vi.hoisted(() => ({ getPending: vi.fn() }));
vi.mock('../src/services/pending.service', async (orig) => ({ ...(await orig<typeof import('../src/services/pending.service')>()), getPending: pending.getPending }));
const socket = vi.hoisted(() => ({ emitToUserInProject: vi.fn() }));
vi.mock('../src/socket', () => socket);
const push = vi.hoisted(() => ({ notifyUsers: vi.fn() }));
vi.mock('../src/services/push.service', () => push);
vi.mock('../src/services/project.service', () => ({ projectTitlePrefix: vi.fn(async () => '') }));

import { sendReminder, ReminderError, cooldownMs, REMINDER_MODULES } from '../src/services/reminder.service';

const head = { id: 'head1', name: 'Head', role: 'PROJECT_HEAD', extraPermissions: [], moduleAccess: null };
const head2 = { id: 'head2', name: 'Head Two', role: 'HEAD_OF_CONSTRUCTION', extraPermissions: [], moduleAccess: null };
const admin = { id: 'adm', name: 'Admin', role: 'ADMIN', extraPermissions: [], moduleAccess: null };
const accountant = { id: 'acc', name: 'Acc', role: 'ACCOUNTANT', extraPermissions: [], moduleAccess: null };
const sender = { id: 'acc', name: 'Acc', role: 'ACCOUNTANT', extraPermissions: [] as string[] };

// What the All Pending list returns (the reminder only works for records in it).
const row = (stage: string, id: string, number: string) => ({ stage, id, number, party: null, summary: null, amount: null, waitingOn: [], since: '2026-12-01T00:00:00.000Z', path: '' });
const pendingPo = () => pending.getPending.mockResolvedValue([row('PO_APPROVAL', 'po1', 'VGH-PO001')]);
const workflow = (steps: unknown[], approvalPolicy: string | null = null) => {
  const rec = { approvalWorkflow: { approvalPolicy, steps } };
  db.purchaseOrder.findFirst.mockResolvedValue(rec);
  db.materialPurchaseRequest.findFirst.mockResolvedValue(rec);
};

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findMany.mockResolvedValue([head, head2, admin, accountant]);
  db.pendingReminder.findMany.mockResolvedValue([]);
  db.pendingReminder.create.mockImplementation(async ({ data }: any) => ({ id: `r-${data.recipientId}`, recipientId: data.recipientId, createdAt: new Date() }));
  db.pendingReminder.update.mockResolvedValue({});
  db.pendingReminder.updateMany.mockResolvedValue({ count: 1 });
    socket.emitToUserInProject.mockResolvedValue(1);
});

describe('sendReminder', () => {
  it('reminds only the holders of the open approval step, not other users', async () => {
    pendingPo();
    workflow([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]);
    const res = await sendReminder('p1', sender, { module: 'PO', id: 'po1' });
    expect(res.sent.map((s) => s.recipientId)).toEqual(['head1']);
    expect(db.pendingReminder.create).toHaveBeenCalledTimes(1);
    expect(socket.emitToUserInProject).toHaveBeenCalledWith('head1', 'p1', 'reminder:received', expect.objectContaining({ number: 'VGH-PO001', senderName: 'Acc' }));
    // Opens the record in All Pending, and nothing lands in the notification bell.
    expect(socket.emitToUserInProject).toHaveBeenCalledWith('head1', 'p1', 'reminder:received', expect.objectContaining({ path: '/all-pending?focus=PO:po1', action: 'APPROVE' }));
    expect(push.notifyUsers).toHaveBeenCalledWith(['head1'], expect.objectContaining({ url: '/all-pending?focus=PO:po1' }), 'reminder');
    expect(db.appNotification.createMany).not.toHaveBeenCalled();
  });

  it('keeps admins out until a head has approved (HEAD_THEN_ADMIN), then follows to the admin', async () => {
    pendingPo();
    workflow([
      { approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' },
      { approverRole: 'ADMIN', approverUserId: null, status: 'PENDING' },
    ], 'HEAD_THEN_ADMIN');
    let res = await sendReminder('p1', sender, { module: 'PO', id: 'po1' });
    expect(res.sent.map((s) => s.recipientId)).toEqual(['head1']);

    workflow([
      { approverRole: 'PROJECT_HEAD', approverUserId: 'head1', status: 'APPROVED' },
      { approverRole: 'ADMIN', approverUserId: null, status: 'PENDING' },
    ], 'HEAD_THEN_ADMIN');
    res = await sendReminder('p1', sender, { module: 'PO', id: 'po1' });
    expect(res.sent.map((s) => s.recipientId)).toEqual(['adm']);
  });

  it('refuses when nothing is pending any more and sends nothing', async () => {
    pending.getPending.mockResolvedValue([]); // approved / paid / cancelled records are not in All Pending
    await expect(sendReminder('p1', sender, { module: 'PO', id: 'po1' })).rejects.toMatchObject({ code: 'NOT_PENDING', status: 409 });
    expect(db.pendingReminder.create).not.toHaveBeenCalled();
  });

  it('errors when no one is assigned to the step', async () => {
    pendingPo();
    workflow([{ approverRole: 'ACCOUNTS_HEAD', approverUserId: null, status: 'PENDING' }]);
    await expect(sendReminder('p1', sender, { module: 'PO', id: 'po1' })).rejects.toMatchObject({ code: 'NO_RECIPIENT', status: 422 });
  });

  it('does not remind the sender about their own pending action', async () => {
    pendingPo();
    workflow([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]);
    await expect(
      sendReminder('p1', { id: 'head1', name: 'Head', role: 'PROJECT_HEAD', extraPermissions: [] }, { module: 'PO', id: 'po1' }),
    ).rejects.toMatchObject({ code: 'SELF_RESPONSIBLE' });
  });

  it('blocks a repeat inside the cooldown with the next allowed time, then allows a newly assigned person', async () => {
    pendingPo();
    workflow([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]);
    const at = new Date(Date.now() - 5 * 60_000);
    db.pendingReminder.findMany.mockResolvedValue([{ recipientId: 'head1', createdAt: at }]);
    const err = await sendReminder('p1', sender, { module: 'PO', id: 'po1' }).catch((e) => e);
    expect(err).toBeInstanceOf(ReminderError);
    expect(err.code).toBe('COOLDOWN');
    expect(err.nextAllowedAt.getTime()).toBe(at.getTime() + cooldownMs());
    expect(db.pendingReminder.create).not.toHaveBeenCalled();

    // Responsibility moved to the other head: a different person, so not on cooldown.
    workflow([{ approverRole: 'HEAD_OF_CONSTRUCTION', approverUserId: null, status: 'PENDING' }]);
    const res = await sendReminder('p1', sender, { module: 'PO', id: 'po1' });
    expect(res.sent.map((s) => s.recipientId)).toEqual(['head2']);
  });

  it('refuses a second click while the first is still being handled', async () => {
    pendingPo();
    workflow([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]);
    const [a, b] = await Promise.allSettled([
      sendReminder('p1', sender, { module: 'PO', id: 'po1' }),
      sendReminder('p1', sender, { module: 'PO', id: 'po1' }),
    ]);
    expect([a.status, b.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect(db.pendingReminder.create).toHaveBeenCalledTimes(1);
  });

  it('refuses a sender with no business with the record', async () => {
    pendingPo();
    workflow([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]);
    await expect(
      sendReminder('p1', { id: 'x', name: 'Site', role: 'SITE_SUPERVISOR_UNKNOWN', extraPermissions: [] }, { module: 'PO', id: 'po1' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it.each([
    [null, 'ini'],
    ['AWAITING_AUTHORIZATION', 'auth'],
    ['PAYMENT_INITIATED', 'ver'],
    ['PAYMENT_RETURNED', 'ini'],
    ['REPAYMENT_INITIATED', 'auth'],
  ])('reminds the holder of the next payout step for a payment at %s, and no one else', async (stage, who) => {
    pending.getPending.mockResolvedValue([row('PAYMENT', 'pay1', 'VGH-PAY001')]);
    db.paymentPayout.findUnique.mockResolvedValue(stage ? { stage } : null);
    db.user.findMany.mockResolvedValue([
      accountant,
      { id: 'ini', name: 'Srinivas', role: 'ACCOUNTANT', extraPermissions: ['INITIATE_PAYOUT'], moduleAccess: null },
      { id: 'auth', name: 'Vinod', role: 'ACCOUNTANT', extraPermissions: ['AUTHORIZE_PAYOUT'], moduleAccess: null },
      { id: 'ver', name: 'Shafi', role: 'ACCOUNTANT', extraPermissions: ['VERIFY_PAYOUT'], moduleAccess: null },
    ]);
    const res = await sendReminder('p1', { id: 'head1', name: 'Head', role: 'PROJECT_HEAD', extraPermissions: [], moduleAccess: null }, { module: 'PAYMENT', id: 'pay1' });
    expect(res.sent.map((s) => s.recipientId)).toEqual([who]);
  });

  it('finds the workflow by record id when it is not linked on the record', async () => {
    pendingPo();
    db.purchaseOrder.findFirst.mockResolvedValue({ approvalWorkflow: null });
    db.approvalWorkflow.findFirst.mockResolvedValue({ approvalPolicy: null, steps: [{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }] });
    const res = await sendReminder('p1', sender, { module: 'PO', id: 'po1' });
    expect(res.sent.map((s) => s.recipientId)).toEqual(['head1']);
  });

  it('does not remind the other head once a head has approved; only the admin', async () => {
    pendingPo();
    workflow([
      { approverRole: 'PROJECT_HEAD', approverUserId: 'head1', status: 'APPROVED' },
      { approverRole: 'HEAD_OF_CONSTRUCTION', approverUserId: null, status: 'PENDING' },
      { approverRole: 'ADMIN', approverUserId: null, status: 'PENDING' },
    ], 'HEAD_THEN_ADMIN');
    const res = await sendReminder('p1', sender, { module: 'PO', id: 'po1' });
    expect(res.sent.map((s) => s.recipientId)).toEqual(['adm']);
  });

  it('is limited to what All Pending lists', () => {
    expect(REMINDER_MODULES).toEqual(['MPR', 'PO', 'PAYMENT']);
  });
});
