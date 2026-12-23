import { describe, it, expect, vi, beforeEach } from 'vitest';

// A tiny in-memory database, so the bulk version can be checked against the single one.
interface Row { [key: string]: unknown }
const db = vi.hoisted(() => ({ invoices: [] as Row[], requests: [] as Row[], allocations: [] as Row[], queries: 0 }));

vi.mock('../src/config/prisma', () => {
  const inList = (cond: unknown, value: unknown) =>
    cond && typeof cond === 'object' && 'in' in cond ? (cond as { in: unknown[] }).in.includes(value) : cond === value;
  const matches = (row: Row, where: Row) =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'paymentRequest') {
        const parent = db.requests.find((r) => r.id === row.paymentRequestId);
        return !!parent && matches(parent, cond as Row);
      }
      return inList(cond, row[key] ?? null);
    });
  const total = (rows: Row[], field: string) => (rows.length ? rows.reduce((s, r) => s + Number(r[field] ?? 0), 0) : null);
  const model = (rows: () => Row[]) => ({
    findUnique: async ({ where }: { where: Row }) => { db.queries++; return rows().find((r) => matches(r, where)) ?? null; },
    findMany: async ({ where, orderBy }: { where: Row; orderBy?: Row }) => {
      db.queries++;
      const found = rows().filter((r) => matches(r, where));
      return orderBy ? [...found].sort((a, b) => Number(a.date) - Number(b.date)) : found;
    },
    aggregate: async ({ where, _sum }: { where: Row; _sum: Row }) => {
      db.queries++;
      const field = Object.keys(_sum)[0];
      return { _sum: { [field]: total(rows().filter((r) => matches(r, where)), field) } };
    },
    groupBy: async ({ by, where, _sum }: { by: string[]; where: Row; _sum: Row }) => {
      db.queries++;
      const field = Object.keys(_sum)[0];
      const groups = new Map<unknown, Row[]>();
      for (const r of rows().filter((x) => matches(x, where))) groups.set(r[by[0]], [...(groups.get(r[by[0]]) ?? []), r]);
      return [...groups].map(([key, list]) => ({ [by[0]]: key, _sum: { [field]: total(list, field) } }));
    },
  });
  return {
    prisma: { vendorInvoice: model(() => db.invoices), paymentRequest: model(() => db.requests), paymentAllocation: model(() => db.allocations) },
  };
});

import { getInvoicePaymentSummaries, getInvoicePaymentSummary } from '../src/services/invoice-payment.service';

const invoice = (id: string, poId: string | null, totalAmount: number, advancePaid: number, date: number, deletedAt: Date | null = null): Row =>
  ({ id, poId, totalAmount, advancePaid, date, deletedAt });
const request = (id: string, over: Row): Row => ({ id, invoiceId: null, poId: null, type: 'INVOICE', status: 'PAID', deletedAt: null, amount: 0, ...over });

describe('getInvoicePaymentSummaries', () => {
  beforeEach(() => {
    db.invoices = [
      invoice('late', 'po1', 1000, 0, 3),
      invoice('early', 'po1', 400, 100, 1),
      invoice('middle', 'po1', 500, 0, 2),
      invoice('gone', 'po1', 900, 900, 0, new Date()),
      invoice('alone', null, 700, 50, 1),
      invoice('untouched', 'po2', 300, 0, 1),
      invoice('over', 'po3', 100, 80, 1),
    ];
    db.requests = [
      request('adv', { poId: 'po1', type: 'ADVANCE', amount: 1100 }),
      request('advPending', { poId: 'po1', type: 'ADVANCE', amount: 5000, status: 'PENDING' }),
      request('advDeleted', { poId: 'po1', type: 'ADVANCE', amount: 5000, deletedAt: new Date() }),
      request('inst1', { invoiceId: 'late', amount: 120.5 }),
      request('inst2', { invoiceId: 'late', amount: 30.25 }),
      request('instPending', { invoiceId: 'alone', amount: 99, status: 'APPROVED' }),
      request('viaVouchers', { type: 'VOUCHERS', amount: 260 }),
      request('advOver', { poId: 'po3', type: 'ADVANCE', amount: 500 }),
    ];
    db.allocations = [
      { id: 'a1', paymentRequestId: 'viaVouchers', invoiceId: 'alone', poId: null, amount: 200 },
      { id: 'a2', paymentRequestId: 'viaVouchers', invoiceId: null, poId: 'po1', amount: 60 },
      { id: 'a3', paymentRequestId: 'advPending', invoiceId: 'alone', poId: null, amount: 77 },
    ];
    db.queries = 0;
  });

  it('gives exactly the numbers of the single version for every invoice', async () => {
    const ids = db.invoices.map((i) => i.id as string);
    const many = await getInvoicePaymentSummaries(ids);
    expect(many.size).toBe(ids.length);
    for (const id of ids) expect(many.get(id), id).toEqual(await getInvoicePaymentSummary(id));
  });

  it('shares a PO advance between its invoices in date order, never twice', async () => {
    const s = await getInvoicePaymentSummaries(['late', 'middle', 'early']);
    // 1,160 paid on the PO, 100 claimed: 1,060 to share. early takes 300, middle 500, late the last 260.
    expect(s.get('early')!.outstanding).toBe(0);
    expect(s.get('middle')!.outstanding).toBe(0);
    expect(s.get('late')!.outstanding).toBe(1000 - 260 - 150.75);
  });

  it('asks the database 6 times however many invoices there are', async () => {
    for (let i = 0; i < 200; i++) db.invoices.push(invoice(`x${i}`, `po-x${i}`, 100, 0, i));
    await getInvoicePaymentSummaries(db.invoices.map((i) => i.id as string));
    expect(db.queries).toBe(6);
  });

  it('asks nothing for an empty list and leaves unknown invoices out', async () => {
    expect((await getInvoicePaymentSummaries([])).size).toBe(0);
    expect(db.queries).toBe(0);
    expect((await getInvoicePaymentSummaries(['nope'])).size).toBe(0);
  });
});
