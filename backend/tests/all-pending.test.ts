import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  materialPurchaseRequest: { findMany: vi.fn() },
  quotation: { findMany: vi.fn() },
  purchaseOrder: { findMany: vi.fn() },
  vendorInvoice: { findMany: vi.fn() },
  paymentRequest: { findMany: vi.fn() },
  journalVoucher: { findMany: vi.fn() },
  budgetRevision: { findMany: vi.fn() },
  vendorBankAccount: { findMany: vi.fn() },
  vendor: { findMany: vi.fn() },
  billSettlement: { findMany: vi.fn() },
  approvalWorkflow: { findMany: vi.fn() },
  user: { findMany: vi.fn() },
}));
const summary = vi.hoisted(() => vi.fn());
vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/services/invoice-payment.service', () => ({ getInvoicePaymentSummary: summary }));
vi.mock('../src/socket', () => ({ emitToUserInProject: vi.fn() }));
vi.mock('../src/services/push.service', () => ({ notifyUsers: vi.fn() }));
vi.mock('../src/services/project.service', () => ({ projectTitlePrefix: vi.fn() }));

import { clearAllPendingCache, getAllPending } from '../src/services/all-pending.service';

const day = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * day);
const admin = { id: 'admin', role: 'ADMIN' };

const USERS = [
  { id: 'nag', name: 'Nagarjuna', role: 'PROJECT_HEAD', extraPermissions: [], moduleAccess: null },
  { id: 'kau', name: 'Kaushal', role: 'ACCOUNTANT', extraPermissions: [], moduleAccess: null },
  { id: 'req', name: 'Ravi', role: 'SUPERVISOR', extraPermissions: [], moduleAccess: null },
];
const wf = (role: string, status = 'PENDING') => ({ approvalPolicy: null, steps: [{ approverRole: role, approverUserId: null, status, decidedAt: null }] });

const po = (over: Record<string, unknown> = {}) => ({
  id: 'po1', poNumber: 'VGH-PO001', status: 'PENDING_APPROVAL', grandTotal: 100, notes: null, createdAt: ago(5), createdBy: 'req',
  vendor: { name: 'Sri Traders' }, items: [], mpr: null, approvalWorkflow: wf('PROJECT_HEAD'), ...over,
});
const approvedPo = (over: Record<string, unknown> = {}) => ({
  id: 'po2', poNumber: 'VGH-PO002', status: 'APPROVED', paymentType: 'FULL_PAYMENT', grandTotal: 200, totalDeductions: 0, notes: null,
  createdAt: ago(10), createdBy: 'req', parentPoId: null, regenerationNumber: 0, vendor: { name: 'Lakshmi Steels' }, items: [], mpr: null,
  approvalWorkflow: null, ...over,
});

/** Pending POs come back for the PENDING_APPROVAL query, approved ones for the payable query. */
function givenPos(pending: unknown[], approved: unknown[]) {
  db.purchaseOrder.findMany.mockImplementation(async ({ where }: { where: { status?: unknown; parentPoId?: unknown } }) =>
    where.parentPoId ? [] : typeof where.status === 'string' ? pending : approved,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  clearAllPendingCache();
  for (const table of Object.values(db)) table.findMany.mockResolvedValue([]);
  db.user.findMany.mockResolvedValue(USERS);
});

describe('all pending table', () => {
  it('names the people each record waits on, and lists a record once', async () => {
    givenPos([po()], [approvedPo()]);
    const r = await getAllPending('p1', admin);
    expect(r.rows.map((x) => [x.number, x.pendingType, x.status, x.pendingOn.map((p) => p.name)])).toEqual([
      ['VGH-PO002', 'PAYMENT', 'APPROVED_UNPAID', ['Kaushal']],
      ['VGH-PO001', 'APPROVAL', 'PENDING_APPROVAL', ['Nagarjuna']],
    ]);
    expect(new Set(r.rows.map((x) => x.key)).size).toBe(r.rows.length);
  });

  it('shows the longest-pending first and computes pending days', async () => {
    givenPos([po()], [approvedPo()]);
    const r = await getAllPending('p1', admin);
    expect(r.rows.map((x) => x.pendingDays)).toEqual([10, 5]);
    const asc = await getAllPending('p1', admin, { sortBy: 'pendingDays', sortDir: 'asc' });
    expect(asc.rows.map((x) => x.number)).toEqual(['VGH-PO001', 'VGH-PO002']);
  });

  it('filters by the person it is pending on, with a count and an amount that adds each record once', async () => {
    givenPos([po()], [approvedPo()]);
    const r = await getAllPending('p1', admin, { pendingOn: ['nag'] });
    expect(r.rows.map((x) => x.number)).toEqual(['VGH-PO001']);
    expect(r.summary).toMatchObject({ count: 1, approvalCount: 1, paymentCount: 0, totalAmount: 100, paymentAmount: 0 });
    const both = await getAllPending('p1', admin);
    expect(both.summary).toMatchObject({ count: 2, totalAmount: 300, paymentAmount: 200 });
  });

  it('filters by requester, module, type, status, vendor, dates, days and search', async () => {
    givenPos([po()], [approvedPo()]);
    expect((await getAllPending('p1', admin, { requestedBy: ['req'] })).total).toBe(2);
    expect((await getAllPending('p1', admin, { requestedBy: ['nobody'] })).total).toBe(0);
    expect((await getAllPending('p1', admin, { module: ['PO'] })).total).toBe(2);
    expect((await getAllPending('p1', admin, { module: ['MPR'] })).total).toBe(0);
    expect((await getAllPending('p1', admin, { pendingType: 'PAYMENT' })).rows[0].number).toBe('VGH-PO002');
    expect((await getAllPending('p1', admin, { status: ['PENDING_APPROVAL'] })).rows[0].number).toBe('VGH-PO001');
    expect((await getAllPending('p1', admin, { vendor: ['Lakshmi Steels'] })).rows[0].number).toBe('VGH-PO002');
    expect((await getAllPending('p1', admin, { minDays: 7 })).rows[0].number).toBe('VGH-PO002');
    expect((await getAllPending('p1', admin, { maxDays: 7 })).rows[0].number).toBe('VGH-PO001');
    const from = ago(7).toISOString().slice(0, 10);
    expect((await getAllPending('p1', admin, { from })).rows.map((x) => x.number)).toEqual(['VGH-PO001']);
    expect((await getAllPending('p1', admin, { q: 'kaushal' })).rows.map((x) => x.number)).toEqual(['VGH-PO002']);
    expect((await getAllPending('p1', admin, { columns: { vendor: 'sri' } })).rows.map((x) => x.number)).toEqual(['VGH-PO001']);
  });

  it('pages on the server and offers filter options from the data', async () => {
    givenPos([po()], [approvedPo()]);
    const r = await getAllPending('p1', admin, { pageSize: 1, page: 2 });
    expect(r.total).toBe(2);
    expect(r.rows.map((x) => x.number)).toEqual(['VGH-PO001']);
    expect(r.options.pendingOn.map((o) => o.label)).toEqual(['Kaushal', 'Nagarjuna']);
    expect(r.options.vendor.map((o) => o.label)).toEqual(['Lakshmi Steels', 'Sri Traders']);
  });

  it('moves a record to the payment stage when it is approved, and drops it when paid', async () => {
    givenPos([po()], []);
    expect((await getAllPending('p1', admin)).rows.map((x) => x.pendingType)).toEqual(['APPROVAL']);
    clearAllPendingCache();
    givenPos([], [approvedPo({ id: 'po1', poNumber: 'VGH-PO001' })]);
    expect((await getAllPending('p1', admin)).rows.map((x) => [x.number, x.pendingType])).toEqual([['VGH-PO001', 'PAYMENT']]);
    clearAllPendingCache();
    givenPos([], []);
    expect((await getAllPending('p1', admin)).total).toBe(0);
  });

  it('shows others only what waits on them, what they raised, and payments when they may view finances', async () => {
    givenPos([po()], [approvedPo()]);
    expect((await getAllPending('p1', { id: 'nag', role: 'PROJECT_HEAD' })).rows.map((x) => x.number)).toEqual(['VGH-PO002', 'VGH-PO001']);
    expect((await getAllPending('p1', { id: 'req', role: 'SUPERVISOR' })).total).toBe(2);
    expect((await getAllPending('p1', { id: 'other', role: 'SITE_SUPERVISOR' })).total).toBe(0);
  });
});
