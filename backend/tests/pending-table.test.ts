import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  materialPurchaseRequest: { findMany: vi.fn() },
  purchaseOrder: { findMany: vi.fn() },
  paymentRequest: { findMany: vi.fn() },
  paymentPayout: { findMany: vi.fn() },
  approvalWorkflow: { findMany: vi.fn() },
  user: { findMany: vi.fn() },
}));
vi.mock('../src/config/prisma', () => ({ prisma: db }));
const pending = vi.hoisted(() => ({ getPending: vi.fn() }));
vi.mock('../src/services/pending.service', async (orig) => ({ ...(await orig<typeof import('../src/services/pending.service')>()), getPending: pending.getPending }));

import { getPendingTable, whyNobody } from '../src/services/pending-table.service';

const U = (id: string, name: string, role: string, extraPermissions: string[] = []) => ({ id, name, role, extraPermissions, moduleAccess: null });
const users = [U('u1', 'Nagarjuna', 'PROJECT_HEAD'), U('u2', 'Ashok', 'HEAD_OF_CONSTRUCTION'), U('u3', 'Kaushal', 'ADMIN'), U('u4', 'Meena', 'ACCOUNTANT'), U('u5', 'Ravi', 'SUPERVISOR'), U('u6', 'Srinivas', 'ACCOUNTANT', ['INITIATE_PAYOUT']), U('u7', 'Vinod', 'ACCOUNTANT', ['AUTHORIZE_PAYOUT']), U('u8', 'Shafi', 'ACCOUNTANT', ['VERIFY_PAYOUT'])];
const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const item = (stage: string, id: string, number: string, party: string | null, amount: number | null, ago: number) =>
  ({ stage, id, number, party, summary: `${number} items`, amount, waitingOn: [], since: day(ago), path: `/x/${id}` });
const viewer = { role: 'ADMIN', extraPermissions: ['*'] };

beforeEach(() => {
  vi.clearAllMocks();
  pending.getPending.mockResolvedValue([
    item('PO_APPROVAL', 'po1', 'VGH-PO001', 'Sri Lakshmi Steels', 100000, 14),
    item('PO_APPROVAL', 'po2', 'VGH-PO002', 'Balaji Cements', 50000, 6),
    item('REQUEST_APPROVAL', 'm1', 'VGH-MPR001', null, 20000, 11),
    item('PAYMENT', 'pay1', 'VGH-PAY001', 'Sri Lakshmi Steels', 70000, 3),
  ]);
  const wf = (steps: unknown[]) => ({ approvalPolicy: null, steps });
  db.materialPurchaseRequest.findMany.mockResolvedValue([
    { id: 'm1', createdAt: new Date(day(12)), createdBy: 'u4', requestRaisedById: 'u5', approvalWorkflow: wf([{ approverRole: 'HEAD_OF_CONSTRUCTION', approverUserId: null, status: 'PENDING' }]) },
  ]);
  db.purchaseOrder.findMany.mockResolvedValue([
    { id: 'po1', createdAt: new Date(day(15)), createdBy: 'u5', approvalWorkflow: wf([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]) },
    { id: 'po2', createdAt: new Date(day(7)), createdBy: 'u4', approvalWorkflow: wf([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'APPROVED' }, { approverRole: 'HEAD_OF_CONSTRUCTION', approverUserId: null, status: 'PENDING' }]) },
  ]);
  db.paymentRequest.findMany.mockResolvedValue([{ id: 'pay1', createdAt: new Date(day(4)), createdBy: 'u4' }]);
  db.paymentPayout.findMany.mockResolvedValue([]);
  db.user.findMany.mockResolvedValue(users);
  db.approvalWorkflow.findMany.mockResolvedValue([]);
});

describe('getPendingTable', () => {
  it('names the people each record is pending on, longest pending first', async () => {
    const r = await getPendingTable('p1', viewer, {});
    expect(r.rows.map((x) => x.number)).toEqual(['VGH-PO001', 'VGH-MPR001', 'VGH-PO002', 'VGH-PAY001']);
    const by = Object.fromEntries(r.rows.map((x) => [x.number, x]));
    expect(by['VGH-PO001'].pendingOn).toEqual([{ id: 'u1', name: 'Nagarjuna' }]);
    expect(by['VGH-PO002'].pendingOn).toEqual([{ id: 'u2', name: 'Ashok' }]);
    // An approved payment nobody has started waits on whoever may initiate payouts, not on who raised it.
    expect(by['VGH-PAY001'].pendingOn).toEqual([{ id: 'u6', name: 'Srinivas' }]);
    expect(by['VGH-PAY001'].requestedBy).toBe('Meena');
    expect(by['VGH-PO001'].requestedBy).toBe('Ravi');
    // The MPR was created by Meena but raised by Ravi: Requested By is the person it was raised by.
    expect(by['VGH-MPR001'].requestedBy).toBe('Ravi');
    expect(by['VGH-PO002'].requestedBy).toBe('Meena');
    expect(by['VGH-PAY001']).toMatchObject({ status: 'APPROVED_UNPAID', pendingType: 'PAYMENT', module: 'PAYMENT' });
    expect(by['VGH-PO001']).toMatchObject({ status: 'PENDING_APPROVAL', pendingType: 'APPROVAL', pendingDays: 14 });
  });

  it('uses the latest workflow raised for a record whose workflow is not linked on it', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([{ id: 'po1', createdAt: new Date(day(15)), createdBy: 'u5', approvalWorkflow: null }]);
    db.approvalWorkflow.findMany.mockResolvedValue([
      { entityId: 'po1', approvalPolicy: null, steps: [{ approverRole: 'ADMIN', approverUserId: null, status: 'APPROVED' }] },
      { entityId: 'po1', approvalPolicy: null, steps: [{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }] },
    ]);
    const po = (await getPendingTable('p1', viewer, {})).rows.find((x) => x.number === 'VGH-PO001')!;
    expect(po.pendingOn.map((p) => p.name)).toEqual(['Nagarjuna']);
  });

  it('after one head signs a PO, the other head is no longer pending, only the admin is', async () => {
    db.purchaseOrder.findMany.mockResolvedValue([
      { id: 'po1', createdAt: new Date(day(15)), createdBy: 'u5', approvalWorkflow: { approvalPolicy: 'HEAD_THEN_ADMIN', steps: [
        { approverRole: 'PROJECT_HEAD', approverUserId: 'u1', status: 'APPROVED' },
        { approverRole: 'HEAD_OF_CONSTRUCTION', approverUserId: null, status: 'PENDING' },
        { approverRole: 'ADMIN', approverUserId: null, status: 'PENDING' },
      ] } },
    ]);
    const po = (await getPendingTable('p1', viewer, {})).rows.find((x) => x.number === 'VGH-PO001')!;
    expect(po.pendingOn.map((p) => p.name)).toEqual(['Kaushal']);
  });

  it('Requested By falls back to the creator when an MPR has no raised-by user, and never changes with the stage', async () => {
    db.materialPurchaseRequest.findMany.mockResolvedValue([
      { id: 'm1', createdAt: new Date(day(12)), createdBy: 'u4', requestRaisedById: null, approvalWorkflow: { approvalPolicy: null, steps: [{ approverRole: 'HEAD_OF_CONSTRUCTION', approverUserId: null, status: 'PENDING' }] } },
    ]);
    let m = (await getPendingTable('p1', viewer, {})).rows.find((x) => x.number === 'VGH-MPR001')!;
    expect([m.requestedBy, m.pendingOn.map((p) => p.name)]).toEqual(['Meena', ['Ashok']]);
    // Ashok approves; the next step is Kaushal's. Requested By stays, Pending On moves on.
    db.materialPurchaseRequest.findMany.mockResolvedValue([
      { id: 'm1', createdAt: new Date(day(12)), createdBy: 'u4', requestRaisedById: null, approvalWorkflow: { approvalPolicy: null, steps: [{ approverRole: 'HEAD_OF_CONSTRUCTION', approverUserId: 'u2', status: 'APPROVED' }, { approverRole: 'ADMIN', approverUserId: null, status: 'PENDING' }] } },
    ]);
    m = (await getPendingTable('p1', viewer, {})).rows.find((x) => x.number === 'VGH-MPR001')!;
    expect([m.requestedBy, m.pendingOn.map((p) => p.name)]).toEqual(['Meena', ['Kaushal']]);
  });

  it('Pending On shows only that person\'s records, with their count and amount once', async () => {
    const r = await getPendingTable('p1', viewer, { pendingOn: ['u1'] });
    expect(r.rows.map((x) => x.number)).toEqual(['VGH-PO001']);
    expect(r.summary).toMatchObject({ count: 1, totalAmount: 100000, approvalCount: 1, paymentCount: 0 });
  });

  it('combines filters, search, sort, paging and clears to everything', async () => {
    expect((await getPendingTable('p1', viewer, { pendingType: 'PAYMENT' })).rows.map((x) => x.number)).toEqual(['VGH-PAY001']);
    expect((await getPendingTable('p1', viewer, { module: ['PO'], vendor: ['Balaji Cements'] })).total).toBe(1);
    expect((await getPendingTable('p1', viewer, { requestedBy: ['Ravi'], minDays: 12 })).rows.map((x) => x.number)).toEqual(['VGH-PO001']);
    expect((await getPendingTable('p1', viewer, { q: 'lakshmi' })).total).toBe(2);
    expect((await getPendingTable('p1', viewer, { columns: { vendor: 'balaji' } })).total).toBe(1);
    const from = day(8).slice(0, 10);
    expect((await getPendingTable('p1', viewer, { from })).rows.map((x) => x.number).sort()).toEqual(['VGH-PAY001', 'VGH-PO002']);
    const sorted = await getPendingTable('p1', viewer, { sort: 'amount', dir: 'asc', pageSize: 2, page: 2 });
    expect(sorted.rows.map((x) => x.amount)).toEqual([70000, 100000]);
    expect(sorted.total).toBe(4);
    expect((await getPendingTable('p1', viewer, {})).total).toBe(4);
  });

  it('answers with the page that holds the focused record', async () => {
    const r = await getPendingTable('p1', viewer, { pageSize: 2, focus: 'PAYMENT:pay1' });
    expect(r.page).toBe(2);
    expect(r.rows.map((x) => x.number)).toEqual(['VGH-PO002', 'VGH-PAY001']);
  });

  it('options come from the real data', async () => {
    const r = await getPendingTable('p1', viewer, { pendingOn: ['u4'] });
    expect(r.options.pendingOn.map((p) => p.name)).toEqual(['Ashok', 'Nagarjuna', 'Srinivas']);
    expect(r.options.requestedBy).toEqual(['Meena', 'Ravi']);
    expect(r.options.vendor).toEqual(['Balaji Cements', 'Sri Lakshmi Steels']);
    expect(r.options.module).toEqual(['MPR', 'PO', 'PAYMENT']);
    expect(r.options.status).toEqual(['PENDING_APPROVAL', 'APPROVED_UNPAID']);
  });

  it('filters by user id, so two people with the same name stay apart', async () => {
    db.user.findMany.mockResolvedValue([...users, U('u9', 'Nagarjuna', 'PROJECT_HEAD')]);
    const all = await getPendingTable('p1', viewer, {});
    expect(all.rows.find((x) => x.number === 'VGH-PO001')!.pendingOn.map((p) => p.id)).toEqual(['u1', 'u9']);
    const one = await getPendingTable('p1', viewer, { pendingOn: ['u9'] });
    expect(one.rows.map((x) => x.number)).toEqual(['VGH-PO001']);
  });

  it('offers "unassigned" and filters on it when nobody can be identified ', async () => {
    db.user.findMany.mockResolvedValue([users[1], users[3]]);
    const r = await getPendingTable('p1', viewer, { pendingOn: [''] });
    expect(r.rows.map((x) => x.number)).toEqual(['VGH-PO001', 'VGH-PAY001']);
    expect(r.options.pendingOn.at(-1)).toEqual({ id: '', name: '' });
  });

  it('shows nobody as pending when no one holds the step', async () => {
    db.user.findMany.mockResolvedValue([users[3]]);
    const r = await getPendingTable('p1', viewer, {});
    expect(r.rows.find((x) => x.number === 'VGH-PO001')!.pendingOn).toEqual([]);
  });

  it('says exactly why a record has nobody to act', async () => {
    const steps = (role: string) => ({ approvalPolicy: null, steps: [{ approverRole: role, approverUserId: null, status: 'PENDING' }] });
    db.purchaseOrder.findMany.mockResolvedValue([
      { id: 'po1', createdAt: new Date(day(15)), createdBy: 'u5', approvalWorkflow: steps('SITE_SUPERVISOR') },
      { id: 'po2', createdAt: new Date(day(7)), createdBy: 'u4', approvalWorkflow: null },
    ]);
    db.approvalWorkflow = { findMany: vi.fn().mockResolvedValue([]) };
    const r = await getPendingTable('p1', viewer, { pendingOn: [''] });
    const reason = (n: string) => r.rows.find((x) => x.number === n)!.unassignedReason;
    expect(reason('VGH-PO001')).toBe('Waiting for SITE_SUPERVISOR: no active user holds that role.');
    expect(reason('VGH-PO002')).toBe('No approval workflow exists for this record, so no approval step can be matched to a person.');
    expect(r.rows.find((x) => x.number === 'VGH-MPR001')).toBeUndefined();
  });

  it.each([
    ['AWAITING_AUTHORIZATION', 'Vinod'],
    ['PAYMENT_INITIATED', 'Shafi'],
    ['PAYMENT_RETURNED', 'Srinivas'],
    ['REPAYMENT_INITIATED', 'Shafi'],
  ])('a payout at %s is pending on %s', async (stage, who) => {
    db.paymentPayout.findMany.mockResolvedValue([{ paymentRequestId: 'pay1', stage, attempts: 2, bankReference: 'UTR1', returnReason: 'Account closed' }]);
    const pay = (await getPendingTable('p1', viewer, { module: ['PAYMENT'] })).rows[0];
    expect(pay.status).toBe(stage);
    expect(pay.pendingOn.map((x) => x.name)).toEqual([who]);
    expect(pay.payout).toEqual({ attempts: 2, bankReference: 'UTR1', returnReason: 'Account closed' });
  });

  it('filters by the payout status', async () => {
    db.paymentPayout.findMany.mockResolvedValue([{ paymentRequestId: 'pay1', stage: 'PAYMENT_INITIATED', attempts: 1, bankReference: null, returnReason: null }]);
    expect((await getPendingTable('p1', viewer, { status: ['PAYMENT_INITIATED'] })).rows.map((x) => x.number)).toEqual(['VGH-PAY001']);
    expect((await getPendingTable('p1', viewer, { status: ['APPROVED_UNPAID'] })).rows).toEqual([]);
  });

  it('names nobody, with the reason, when no one holds the permission for the next step', async () => {
    db.user.findMany.mockResolvedValue(users.filter((u) => u.id !== 'u8'));
    db.paymentPayout.findMany.mockResolvedValue([{ paymentRequestId: 'pay1', stage: 'PAYMENT_INITIATED', attempts: 1, bankReference: null, returnReason: null }]);
    const pay = (await getPendingTable('p1', viewer, { module: ['PAYMENT'] })).rows[0];
    expect(pay.pendingOn).toEqual([]);
    expect(pay.unassignedReason).toMatch(/Payout: Verify next day/);
  });

  it('whyNobody names the cases: no open step, switched-off module, payments', () => {
    const u = { id: 'x', name: 'Asha', role: 'PROJECT_HEAD', extraPermissions: [], moduleAccess: null } as never;
    const wf = (steps: unknown[]) => ({ approvalPolicy: null, steps }) as never;
    expect(whyNobody('PO', wf([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'APPROVED' }]), [], () => false)).toMatch(/no step left open/);
    expect(whyNobody('PO', wf([{ approverRole: 'PROJECT_HEAD', approverUserId: null, status: 'PENDING' }]), [u], () => true)).toBe('The holders of PROJECT_HEAD (Asha) have this module switched off.');
    expect(whyNobody('PAYMENT', null, [], () => false, 'AUTHORIZE_PAYOUT')).toMatch(/Payout: Authorise at bank/);
  });
});
