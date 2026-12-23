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
  billSettlement: { findMany: vi.fn() },
}));
const summary = vi.hoisted(() => vi.fn());
vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/services/invoice-payment.service', () => ({
  getInvoicePaymentSummaries: async (ids: string[]) => new Map(await Promise.all(ids.map(async (id) => [id, await summary(id)] as const))),
}));

import { getUniversalPending } from '../src/services/universal-pending.service';

const at = new Date('2026-01-01');
const admin = { id: 'a1', role: 'ADMIN' };

const po = (over: Record<string, unknown> = {}) => ({
  id: 'po1', poNumber: 'VGH-PO001', status: 'APPROVED', paymentType: 'FULL_PAYMENT', grandTotal: 100, totalDeductions: 0,
  notes: null, createdAt: at, parentPoId: null, regenerationNumber: 0, vendor: { name: 'Sri Traders' }, items: [], mpr: null, ...over,
});
const request = (over: Record<string, unknown> = {}) => ({
  id: 'pr1', paymentCode: 'VGH-PAY001', type: 'ADVANCE', status: 'APPROVED', amount: 30, description: null, createdAt: at,
  poId: 'po1', invoiceId: null, vendor: null, payments: [], allocations: [], ...over,
});
const invoice = (over: Record<string, unknown> = {}) => ({
  id: 'i1', invoiceCode: 'VGH-INV001', poId: 'po1', paymentStatus: 'PENDING', verificationStatus: 'VERIFIED', advancePaid: 0,
  notes: null, createdAt: at, vendor: { name: 'Sri Traders' }, approvalWorkflow: null, purchaseOrder: null, ...over,
});

/** The PO lists: approved ones for payments, waiting ones for approvals. */
function givenPos(approved: unknown[]) {
  db.purchaseOrder.findMany.mockImplementation(async ({ where }: { where: { status?: unknown; parentPoId?: unknown } }) =>
    where.parentPoId ? [] : typeof where.status === 'string' ? [] : approved,
  );
}

const amounts = async () =>
  (await getUniversalPending('p1', admin)).payments.map((r) => [r.number, r.amount, r.status]);

beforeEach(() => {
  vi.clearAllMocks();
  for (const table of Object.values(db)) table.findMany.mockResolvedValue([]);
});

describe('universal pending payments', () => {
  it('lists an approved unpaid PO once, with its balance', async () => {
    givenPos([po()]);
    expect(await amounts()).toEqual([['VGH-PO001', 100, 'UNPAID']]);
  });

  it('takes a raised request off its PO instead of counting the money twice', async () => {
    givenPos([po()]);
    db.paymentRequest.findMany.mockImplementation(async ({ where }: { where: { status?: string } }) => (where.status ? [] : [request()]));
    expect(await amounts()).toEqual([
      ['VGH-PAY001', 30, 'APPROVED'],
      ['VGH-PO001', 70, 'PARTIALLY_PAID'],
    ]);
  });

  it('splits a part-paid PO between its invoice and the part not yet invoiced', async () => {
    givenPos([po()]);
    db.paymentRequest.findMany.mockImplementation(async ({ where }: { where: { status?: string } }) =>
      where.status ? [] : [request({ status: 'PAID' })],
    );
    db.vendorInvoice.findMany.mockImplementation(async ({ where }: { where: { verificationStatus: unknown } }) =>
      typeof where.verificationStatus === 'string' ? [] : [invoice()],
    );
    summary.mockResolvedValue({ outstanding: 30, paidToDate: 30 });
    expect(await amounts()).toEqual([
      ['VGH-INV001', 30, 'PARTIALLY_PAID'],
      ['VGH-PO001', 40, 'PARTIALLY_PAID'],
    ]);
  });

  it('drops a fully paid PO', async () => {
    givenPos([po()]);
    db.paymentRequest.findMany.mockImplementation(async ({ where }: { where: { status?: string } }) =>
      where.status ? [] : [request({ status: 'PAID', amount: 100 })],
    );
    expect(await amounts()).toEqual([]);
  });

  it('shows nothing financial to a user without finance access', async () => {
    givenPos([po()]);
    const result = await getUniversalPending('p1', { id: 's1', role: 'SITE_SUPERVISOR' });
    expect(result.payments).toEqual([]);
  });
});
