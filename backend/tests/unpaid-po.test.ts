import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  purchaseOrder: { findMany: vi.fn() },
  paymentRequest: { findMany: vi.fn() },
  paymentSheet: { groupBy: vi.fn() },
  user: { findMany: vi.fn() },
  project: { findMany: vi.fn() },
  appNotification: { findFirst: vi.fn(), createMany: vi.fn() },
}));
vi.mock('../src/config/prisma', () => ({ prisma: db }));

const push = vi.hoisted(() => ({ notifyUsers: vi.fn() }));
vi.mock('../src/services/push.service', () => push);

import { findUnpaidPos } from '../src/services/unpaid-po.service';
import { runUnpaidPoReminders } from '../src/services/unpaid-po-reminders.service';

const NOW = new Date('2026-12-15T10:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

const po = (over: Record<string, unknown> = {}) => ({
  id: 'po1', poNumber: 'VGH-PO001', date: daysAgo(10), status: 'APPROVED', paymentType: 'AFTER_DELIVERY',
  grandTotal: 10000, netPayable: 10000, vendorId: 'v1', vendor: { name: 'Sri Lakshmi' },
  createdByUser: { name: 'Site Sup' },
  approvalWorkflow: { status: 'APPROVED', createdAt: daysAgo(9), updatedAt: daysAgo(8), steps: [] },
  childPos: [], invoices: [], ...over,
});
const request = (over: Record<string, unknown> = {}) => ({
  id: 'r1', requestNumber: 'VGH-PAY001', poId: 'po1', invoiceId: null, amount: 10000, status: 'PENDING',
  createdAt: daysAgo(5), updatedAt: daysAgo(5), payments: [], approvalWorkflow: null, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  db.paymentRequest.findMany.mockResolvedValue([]);
  db.paymentSheet.groupBy.mockResolvedValue([]);
});

describe('findUnpaidPos', () => {
  it('lists an approved PO with no payment as NOT_REQUESTED, timed from its approval', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([po()]);
    const [row] = await findUnpaidPos('p1', {}, NOW);
    expect(row).toMatchObject({ stage: 'NOT_REQUESTED', balance: 10000, paid: 0, daysInStage: 8, ageDays: 10, overdue: true });
  });

  it('skips a PO that is paid in full', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([po()]);
    db.paymentRequest.findMany.mockResolvedValue([request({ status: 'PAID', payments: [{ amount: 10000 }] })]);
    expect(await findUnpaidPos('p1', {}, NOW)).toEqual([]);
  });

  it('counts a request marked PAID even when no Payment row exists', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([po()]);
    db.paymentRequest.findMany.mockResolvedValue([request({ status: 'PAID' })]);
    expect(await findUnpaidPos('p1', {}, NOW)).toEqual([]);
  });

  it('does not add a Payment Sheet entry on top of the same payment', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([po()]);
    db.paymentRequest.findMany.mockResolvedValue([request({ status: 'PAID', payments: [{ amount: 6000 }] })]);
    db.paymentSheet.groupBy.mockResolvedValue([{ poId: 'po1', _sum: { amount: 6000 } }]);
    const [row] = await findUnpaidPos('p1', {}, NOW);
    expect(row).toMatchObject({ paid: 6000, balance: 4000, stage: 'PARTIALLY_PAID' });
  });

  it('treats a PO paid only through the Payment Sheet as paid', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([po()]);
    db.paymentSheet.groupBy.mockResolvedValue([{ poId: 'po1', _sum: { amount: 10000 } }]);
    expect(await findUnpaidPos('p1', {}, NOW)).toEqual([]);
  });

  it('marks a PO whose approval is pending and names who it waits on', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([
      po({
        status: 'PENDING_APPROVAL',
        approvalWorkflow: { status: 'APPROVAL_1', createdAt: daysAgo(3), updatedAt: daysAgo(3), steps: [{ approverRole: 'PROJECT_HEAD', status: 'PENDING', decidedAt: null }] },
      }),
    ]);
    const [row] = await findUnpaidPos('p1', {}, NOW);
    expect(row).toMatchObject({ stage: 'PO_APPROVAL', daysInStage: 3, waitingOnRoles: ['PROJECT_HEAD'], overdue: true });
  });

  it('puts an approved payment request with no payment in AWAITING_PAYMENT', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([po()]);
    db.paymentRequest.findMany.mockResolvedValue([
      request({ status: 'APPROVED', approvalWorkflow: { status: 'APPROVED', createdAt: daysAgo(4), updatedAt: daysAgo(1), steps: [] } }),
    ]);
    const [row] = await findUnpaidPos('p1', {}, NOW);
    expect(row).toMatchObject({ stage: 'AWAITING_PAYMENT', daysInStage: 1, overdue: false, openPaymentRequest: 'VGH-PAY001' });
  });

  it('adds payments made on a balance sub-PO to the main PO and lists the parts', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([
      po({ childPos: [{ id: 'sub1', poNumber: 'VGH-PO001-SUB01', status: 'APPROVED', grandTotal: 4000 }] }),
    ]);
    db.paymentRequest.findMany.mockResolvedValue([
      request({ id: 'r2', poId: 'sub1', status: 'PAID', payments: [{ amount: 4000 }] }),
    ]);
    const [row] = await findUnpaidPos('p1', {}, NOW);
    expect(row.paid).toBe(4000);
    expect(row.balance).toBe(6000);
    expect(row.parts).toEqual([{ poNumber: 'VGH-PO001-SUB01', status: 'APPROVED', amount: 4000 }]);
  });

  it('sorts earliest raised first and filters by stage and overdue', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([
      po({ id: 'new', poNumber: 'VGH-PO002', date: daysAgo(1), approvalWorkflow: { status: 'APPROVED', createdAt: daysAgo(1), updatedAt: daysAgo(1), steps: [] } }),
      po({ id: 'old', poNumber: 'VGH-PO001', date: daysAgo(20) }),
    ]);
    expect((await findUnpaidPos('p1', {}, NOW)).map((r) => r.poNumber)).toEqual(['VGH-PO001', 'VGH-PO002']);
    expect((await findUnpaidPos('p1', { overdueOnly: true }, NOW)).map((r) => r.poNumber)).toEqual(['VGH-PO001']);
    expect(await findUnpaidPos('p1', { stage: 'AWAITING_PAYMENT' }, NOW)).toEqual([]);
  });

  it('always queries one project', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([]);
    await findUnpaidPos('proj-9', {}, NOW);
    expect(db.purchaseOrder.findMany.mock.calls[0][0].where.projectId).toBe('proj-9');
  });
});

describe('runUnpaidPoReminders', () => {
  const stuck = () => {
    db.project.findMany.mockResolvedValue([{ id: 'p1', code: 'VGH' }]);
    db.purchaseOrder.findMany.mockResolvedValue([po()]); // 8 days in stage -> level 4
    db.user.findMany.mockResolvedValue([{ id: 'admin1' }, { id: 'acc1' }]);
  };

  it('sends one reminder to admins and accountants for a stuck PO', async () => {
    stuck();
    db.appNotification.findFirst.mockResolvedValue(null);
    const sent = await runUnpaidPoReminders(NOW);
    expect(sent).toBe(1);
    const rows = db.appNotification.createMany.mock.calls[0][0].data;
    expect(rows.map((r: { userId: string }) => r.userId)).toEqual(['admin1', 'acc1']);
    expect(rows[0]).toMatchObject({ type: 'UNPAID_PO_REMINDER:NOT_REQUESTED:4', projectId: 'p1', entityId: 'po1' });
    expect(push.notifyUsers).toHaveBeenCalledTimes(1);
  });

  it('does not repeat a reminder already sent for the same stage and level', async () => {
    stuck();
    db.appNotification.findFirst.mockResolvedValue({ id: 'n1' });
    expect(await runUnpaidPoReminders(NOW)).toBe(0);
    expect(db.appNotification.createMany).not.toHaveBeenCalled();
    expect(push.notifyUsers).not.toHaveBeenCalled();
  });

  it('sends nothing for a PO still within its 2 days', async () => {
    db.project.findMany.mockResolvedValue([{ id: 'p1', code: 'VGH' }]);
    db.purchaseOrder.findMany.mockResolvedValue([
      po({ approvalWorkflow: { status: 'APPROVED', createdAt: daysAgo(1), updatedAt: daysAgo(1), steps: [] } }),
    ]);
    expect(await runUnpaidPoReminders(NOW)).toBe(0);
  });
});
