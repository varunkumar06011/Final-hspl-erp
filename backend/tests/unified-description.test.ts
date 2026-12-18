/**
 * Unified description (no database needed):
 *  - purchase description: editing it from the request, quotation, PO or an invoice/advance payment
 *    changes it on every record of THAT purchase and on no other purchase, expense or transaction note
 *  - the payment screen's edit goes through the same sync (inside its transaction), expenses stay their own
 *  - the conflict report finds differing / missing copies and is read-only
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';

type Row = Record<string, any>;
const h = vi.hoisted(() => ({
  pr: {} as Row,
  tx: {} as Row,
  sync: vi.fn(async () => {}),
  prisma: {} as Row,
}));

vi.mock('../src/middleware/auth', () => ({
  authMiddleware: (req: Row, _r: Row, n: () => void) => { req.user = { id: 'u1', role: 'ADMIN', projectId: 'p1', extraPermissions: [] }; n(); },
  requireProjectId: () => 'p1',
}));
vi.mock('../src/middleware/rbac', () => ({ rbacMiddleware: () => (_a: Row, _b: Row, n: () => void) => n() }));
vi.mock('../src/middleware/validate', () => ({ validateMiddleware: () => (_a: Row, _b: Row, n: () => void) => n() }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn(async () => {}) }));
vi.mock('../src/services/description-sync.service', async (orig) => ({ ...(await orig<any>()), syncChainDescription: h.sync, chainDescription: vi.fn() }));
vi.mock('../src/config/prisma', () => ({ prisma: h.prisma }));

h.prisma.paymentRequest = { findFirst: vi.fn(async () => h.pr), findUnique: vi.fn(async () => h.pr) };
h.prisma.budgetHead = { findFirst: vi.fn() };
h.prisma.$transaction = async (fn: (tx: Row) => Promise<unknown>) => fn(h.tx);

import { compareText, findDescriptionConflicts } from '../src/services/description-report.service';

const realSync = async (...a: any[]) => ((await vi.importActual<any>('../src/services/description-sync.service')).syncChainDescription as any)(...a);

// ── an in-memory database with just the tables / filters the sync uses ──
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return (v as Row[]).some((w) => matches(row, w));
    if (v && typeof v === 'object' && 'in' in v) return (v.in as unknown[]).includes(row[k]);
    return row[k] === v;
  });
}
function table(rows: Row[]) {
  return {
    findUnique: async ({ where }: Row) => rows.find((r) => r.id === where.id) ?? null,
    findMany: async ({ where }: Row = {}) => rows.filter((r) => matches(r, where ?? {})),
    update: async ({ where, data }: Row) => { Object.assign(rows.find((r) => r.id === where.id)!, data); },
    updateMany: async ({ where, data }: Row) => { rows.filter((r) => matches(r, where)).forEach((r) => Object.assign(r, data)); },
  };
}
function world() {
  const d = {
    mprs: [{ id: 'm1', description: 'Hospital Bed' }, { id: 'm2', description: 'Other purchase' }],
    quotations: [{ id: 'q1', mprId: 'm1', notes: 'Hospital Bed' }, { id: 'q2', mprId: 'm2', notes: 'Other purchase' }],
    pos: [{ id: 'po1', mprId: 'm1', quotationId: 'q1', notes: 'Hospital Bed' }, { id: 'po2', mprId: 'm2', quotationId: 'q2', notes: 'Other purchase' }],
    invoices: [{ id: 'i1', poId: 'po1', notes: 'vendor invoice remark' }],
    payments: [
      { id: 'pay1', type: 'INVOICE', poId: 'po1', invoiceId: null, description: 'Hospital Bed' },
      { id: 'pay2', type: 'ADVANCE', poId: null, invoiceId: 'i1', description: 'Hospital Bed' },
      { id: 'pay3', type: 'EXPENSE', poId: null, invoiceId: null, description: 'Tea and snacks' },
      { id: 'pay4', type: 'INVOICE', poId: 'po2', invoiceId: null, description: 'Other purchase' },
    ],
  };
  const db = {
    materialPurchaseRequest: table(d.mprs), quotation: table(d.quotations), purchaseOrder: table(d.pos),
    vendorInvoice: table(d.invoices), paymentRequest: table(d.payments),
  };
  return { d, db: db as any };
}
const NEW = 'Adjustable Electric Hospital Bed';
const expectPurchaseUpdated = (d: ReturnType<typeof world>['d']) => {
  expect(d.mprs[0].description).toBe(NEW);
  expect(d.quotations[0].notes).toBe(NEW);
  expect(d.pos[0].notes).toBe(NEW);
  expect(d.payments[0].description).toBe(NEW);
  expect(d.payments[1].description).toBe(NEW); // reached through its invoice
  // nothing else moves
  expect(d.mprs[1].description).toBe('Other purchase');
  expect(d.quotations[1].notes).toBe('Other purchase');
  expect(d.pos[1].notes).toBe('Other purchase');
  expect(d.payments[2].description).toBe('Tea and snacks');
  expect(d.payments[3].description).toBe('Other purchase');
  expect(d.invoices[0].notes).toBe('vendor invoice remark');
};

describe('purchase description sync (same result from any module)', () => {
  it.each([
    ['purchase request', { mprId: 'm1' }],
    ['quotation', { quotationId: 'q1' }],
    ['purchase order', { poId: 'po1' }],
  ])('edited from the %s', async (_name, ref) => {
    const { d, db } = world();
    await realSync(ref, NEW, db);
    expectPurchaseUpdated(d);
  });
  it('clearing it clears it everywhere on that purchase', async () => {
    const { d, db } = world();
    await realSync({ poId: 'po1' }, '  ', db);
    expect(d.mprs[0].description).toBeNull();
    expect(d.payments[1].description).toBeNull();
    expect(d.mprs[1].description).toBe('Other purchase');
  });
});

const app = express();
app.use(express.json());

beforeEach(async () => {
  vi.clearAllMocks();
  h.sync.mockClear();
  h.tx = {
    paymentRequest: { update: vi.fn(async () => ({})) },
    vendorInvoice: { findUnique: vi.fn(async () => ({ poId: 'po1' })) },
  };
  const router = (await import('../src/routes/payment.routes')).default;
  app.use('/payments', router);
});

describe('payment screen edit', () => {
  const base = { id: 'pr1', projectId: 'p1', payments: [], amount: 100, paymentCode: 'C1' };
  it('an invoice payment: description follows the whole purchase, inside the same transaction', async () => {
    h.pr = { ...base, type: 'INVOICE', poId: 'po1', invoiceId: null };
    const res = await supertest(app).patch('/payments/pr1').send({ description: NEW });
    expect(res.status).toBe(200);
    expect(h.sync).toHaveBeenCalledWith({ poId: 'po1' }, NEW, h.tx);
  });
  it('an advance payment known only through its invoice reaches the PO', async () => {
    h.pr = { ...base, type: 'ADVANCE', poId: null, invoiceId: 'i1' };
    await supertest(app).patch('/payments/pr1').send({ description: NEW });
    expect(h.sync).toHaveBeenCalledWith({ poId: 'po1' }, NEW, h.tx);
  });
  it('an expense keeps its own description', async () => {
    h.pr = { ...base, type: 'EXPENSE', poId: null, invoiceId: null };
    await supertest(app).patch('/payments/pr1').send({ description: 'Tea' });
    expect(h.sync).not.toHaveBeenCalled();
  });
  it('editing something else on a purchase payment does not touch the description', async () => {
    h.pr = { ...base, type: 'INVOICE', poId: 'po1', invoiceId: null };
    await supertest(app).patch('/payments/pr1').send({ notes: 'cheque in hand' });
    expect(h.sync).not.toHaveBeenCalled();
  });
});

describe('description conflict report', () => {
  it('compares ignoring spacing and case; an empty master is never a conflict', () => {
    expect(compareText('Hospital  Bed', ' hospital bed ')).toBeNull();
    expect(compareText('Hospital Bed', 'Electric Bed')).toBe('DIFFERENT');
    expect(compareText('Hospital Bed', null)).toBe('MISSING');
    expect(compareText('', 'anything')).toBeNull();
  });
  it('lists differing and missing copies across a purchase and across item lines, and writes nothing', async () => {
    const p = h.prisma;
    const writes = vi.fn();
    p.materialPurchaseRequest = { findMany: vi.fn(async () => [{ id: 'm1', projectId: 'p1', mprNumber: 'MPR1', description: 'Hospital Bed' }]), update: writes };
    p.quotation = { findMany: vi.fn(async () => [{ id: 'q1', quotationNumber: 'Q1', notes: 'Hospital Bed' }]), update: writes };
    p.purchaseOrder = { findMany: vi.fn(async () => [{ id: 'po1', poNumber: 'PO1', notes: 'Electric Bed' }]), update: writes };
    p.vendorInvoice = { findMany: vi.fn(async () => []) };
    p.paymentRequest = { findMany: vi.fn(async () => [{ id: 'pr1', paymentCode: 'PAY1', requestNumber: null, description: null }]), update: writes };
    const line = (t: string) => ({ findMany: vi.fn(async () => (t === 'pOItem' ? [{ id: 'l1', materialName: 'Hospital Bed', specification: null, item: { id: 'c1', name: 'Adjustable Electric Hospital Bed' } }] : [])) });
    for (const t of ['materialPurchaseRequestItem', 'quotationItem', 'pOItem', 'gatePassItem', 'goodsReceiptItem', 'stockEntryItem']) p[t] = line(t);
    p.inventoryItem = { findMany: vi.fn(async () => [{ id: 's1', projectId: 'p1', name: 'Hospital Bed - Old', specification: '5 ft', catalogItem: { id: 'c1', name: 'Adjustable Electric Hospital Bed' } }]) };

    const rows = await findDescriptionConflicts();
    const summary = rows.map((r) => `${r.kind}/${r.problem}/${r.copy.table}`).sort();
    expect(summary).toEqual([
      'ITEM/DIFFERENT/inventory_items',
      'ITEM/DIFFERENT/pOItem',
      'PURCHASE/DIFFERENT/purchase_orders',
      'PURCHASE/MISSING/payment_requests',
    ]);
    expect(writes).not.toHaveBeenCalled();
  });
});
