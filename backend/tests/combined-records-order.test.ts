import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({ mprs: [] as any[], pos: [] as any[], payments: [] as any[] }));

vi.mock('../src/config/prisma', () => ({
  prisma: {
    materialPurchaseRequest: { findMany: async (a: any) => (a.where.sitePoId ? [] : db.mprs) },
    quotation: { findMany: async () => [] },
    purchaseOrder: { findMany: async () => db.pos },
    goodsReceipt: { findMany: async () => [] },
    vendorInvoice: { findMany: async () => [] },
    paymentRequest: { findMany: async () => db.payments },
  },
}));
vi.mock('../src/services/voucher-settlement.service', () => ({ allocationsAsPayments: async () => [] }));

import { listCombinedRecords } from '../src/services/combined-records.service';

const viewer = { id: 'u', role: 'ADMIN_1' };
const day = (d: number) => new Date(Date.UTC(2026, 0, d));

/** One request, with a 1000 PO unless `po` is false. */
function add(id: string, d: number, opts: { po?: boolean; status?: string; pay?: [string, number][] } = {}) {
  db.mprs.push({
    id, mprNumber: id, date: day(d), updatedAt: day(d), status: opts.status ?? 'APPROVED',
    isSiteBill: false, vendor: null, items: [], approvalWorkflow: null,
  });
  if (opts.po === false) return;
  db.pos.push({
    id: `po-${id}`, poNumber: `PO-${id}`, mprId: id, quotationId: null, contractPoId: null, isContract: false,
    status: 'APPROVED', grandTotal: 1000, netPayable: 1000, date: day(d), updatedAt: day(d),
    vendor: { name: 'V' }, items: [], approvalWorkflow: null,
  });
  for (const [status, amount] of opts.pay ?? []) {
    db.payments.push({ poId: `po-${id}`, invoiceId: null, status, amount, updatedAt: day(d) });
  }
}

const list = async (query: { page?: number; pageSize?: number; q?: string; stage?: string } = {}) =>
  (await listCombinedRecords('p', viewer, query)).data.map((r) => r.id);

describe('combined records order', () => {
  beforeEach(() => {
    db.mprs.length = db.pos.length = db.payments.length = 0;
    add('paid-new', 20, { pay: [['PAID', 1000]] });
    add('unpaid', 15);
    add('partial', 16, { pay: [['PAID', 400]] });
    add('pending-old', 1, { pay: [['PENDING', 1000]] });
    add('new-request', 10, { po: false, status: 'SUBMITTED' });
    add('rejected', 18, { po: false, status: 'REJECTED' });
  });

  const expected = ['new-request', 'pending-old', 'partial', 'unpaid', 'paid-new', 'rejected'];

  it('pending, then unpaid / partial, then paid and closed; newest first inside each', async () => {
    expect(await list()).toEqual(expected);
  });

  it('orders before cutting pages', async () => {
    const pages = [];
    for (const page of [1, 2, 3]) pages.push(...(await list({ page, pageSize: 2 })));
    expect(pages).toEqual(expected);
  });

  it('moves a record to the bottom once it is fully paid', async () => {
    db.payments.find((p) => p.poId === 'po-pending-old').status = 'PAID';
    expect(await list()).toEqual(['new-request', 'partial', 'unpaid', 'paid-new', 'rejected', 'pending-old']);
  });

  it('keeps the order under search and stage filter', async () => {
    expect(await list({ q: 'V' })).toEqual(['pending-old', 'partial', 'unpaid', 'paid-new']);
    expect(await list({ stage: 'REQUEST' })).toEqual(['new-request']);
  });
});
