/**
 * POST /payments/:id/link-vouchers — several posted vouchers settling ONE approved
 * payment request (a PO paid in instalments), within a ₹15 round-off.
 * POST /payments/:id/link-voucher — single voucher, same round-off rule.
 * Prisma is mocked; this exercises the handler's validation and write set.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import supertest from 'supertest';

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '33333333-3333-4333-8333-333333333331';
const vId = (n: number) => `22222222-2222-4222-8222-22222222222${n}`;

const { db } = vi.hoisted(() => ({
  db: {
    request: null as any,
    vouchers: [] as any[],
    existingLink: null as any,
    claimed: [] as string[],
    created: [] as any[],
  },
}));

vi.mock('../src/config/prisma', () => {
  const tx = {
    $queryRaw: vi.fn(async () => []),
    paymentPayout: { findUnique: async () => null },
    payment: {
      findFirst: vi.fn(async () => db.existingLink),
      create: vi.fn(async ({ data }: any) => {
        db.created.push(data);
        return { id: `pay-${db.created.length}`, ...data };
      }),
    },
    paymentRequest: {
      updateMany: vi.fn(async ({ where }: any) => {
        db.claimed.push(where.id);
        return { count: 1 };
      }),
    },
  };
  const prisma = {
    journalVoucher: {
      findFirst: vi.fn(async ({ where }: any) => db.vouchers.find((v) => v.id === where.id) ?? null),
      findMany: vi.fn(async ({ where }: any) => db.vouchers.filter((v) => where.id.in.includes(v.id))),
    },
    paymentRequest: { findFirst: vi.fn(async () => db.request) },
    $transaction: vi.fn(async (fn: any) => fn(tx)),
  };
  return { prisma };
});

vi.mock('../src/middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: 'user-1', projectId: PROJECT_ID, role: 'ACCOUNTANT' };
    next();
  },
  requireProjectId: () => PROJECT_ID,
}));
vi.mock('../src/middleware/rbac', () => ({ rbacMiddleware: () => (_req: any, _res: any, next: any) => next() }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn(async () => {}) }));
vi.mock('../src/services/sequence.service', () => ({ generateSequenceNumber: vi.fn() }));
vi.mock('../src/services/approval.service', () => ({}));
vi.mock('../src/services/push.service', () => ({ notifyApprovers: vi.fn() }));
vi.mock('../src/services/payment-notify.service', () => ({ notifyPaymentsMade: vi.fn() }));
vi.mock('../src/services/storage.service', () => ({ getStorageService: vi.fn(), serveFile: vi.fn() }));
vi.mock('../src/routes/voucher.routes', () => ({ postVoucher: vi.fn(), generateVoucherNumber: vi.fn() }));
vi.mock('../src/routes/ledger.routes', () => ({
  ensureVendorLedger: vi.fn(),
  ensureBankLedger: vi.fn(),
  ensureCashLedger: vi.fn(),
  findLedgerByName: vi.fn(),
}));
vi.mock('../src/services/invoice-payment.service', () => ({
  getInvoicePaymentSummary: vi.fn(async () => ({ outstanding: 1_000_000 })),
  recalcInvoicePaymentStatus: vi.fn(async () => {}),
}));

import paymentRouter from '../src/routes/payment.routes';

const app = express();
app.use(express.json());
app.use('/payments', paymentRouter);
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.status ?? 500).json({ error: err.message }));
const request = supertest(app);

function makeVoucher(n: number, total: number, overrides: Record<string, unknown> = {}) {
  return {
    id: vId(n),
    jvNumber: `PAY010${n}`,
    status: 'POSTED',
    voucherType: 'PAYMENT',
    totalDebit: total,
    chequeNumber: null,
    postedAt: new Date('2026-09-30'),
    payments: [],
    paymentSheets: [],
    ledgerEntries: [{ credit: total, ledger: { linkedEntityType: 'BANK_ACCOUNT', linkedEntityId: 'bank-1' } }],
    ...overrides,
  };
}

const postMany = (ids: string[]) => request.post(`/payments/${REQUEST_ID}/link-vouchers`).send({ journalVoucherIds: ids });
const postOne = (id: string) => request.post(`/payments/${REQUEST_ID}/link-voucher`).send({ journalVoucherId: id });

describe('POST /payments/:id/link-vouchers', () => {
  beforeEach(() => {
    db.request = {
      id: REQUEST_ID, requestNumber: 'ADV-PO1', status: 'APPROVED', type: 'ADVANCE', amount: 100000,
      vendorId: 'vendor-1', invoiceId: null, poId: null, budgetHeadId: null, payments: [],
    };
    db.vouchers = [makeVoucher(1, 40000), makeVoucher(2, 35000), makeVoucher(3, 25000)];
    db.existingLink = null;
    db.claimed = [];
    db.created = [];
  });

  it('links three instalment vouchers to one request: one payment row each, request claimed once', async () => {
    const res = await postMany([1, 2, 3].map(vId));
    expect(res.status).toBe(201);
    expect(db.claimed).toEqual([REQUEST_ID]);
    expect(db.created).toHaveLength(3);
    expect(db.created.map((p) => p.journalVoucherId)).toEqual([1, 2, 3].map(vId));
    expect(db.created.every((p) => p.paymentRequestId === REQUEST_ID && p.bankAccountId === 'bank-1')).toBe(true);
    expect(db.created.reduce((s, p) => s + p.amount, 0)).toBeCloseTo(100000, 2);
  });

  it('allows a round-off up to ₹15 and records rows that add up to the approved amount', async () => {
    db.vouchers = [makeVoucher(1, 40000), makeVoucher(2, 35000), makeVoucher(3, 24990.5)];
    const res = await postMany([1, 2, 3].map(vId));
    expect(res.status).toBe(201);
    expect(db.created.reduce((s, p) => s + p.amount, 0)).toBeCloseTo(100000, 2);
  });

  it('rejects vouchers more than ₹15 away from the approved amount, writing nothing', async () => {
    db.vouchers = [makeVoucher(1, 40000), makeVoucher(2, 35000), makeVoucher(3, 24984)];
    const res = await postMany([1, 2, 3].map(vId));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/within ₹15/);
    expect(db.created).toHaveLength(0);
    expect(db.claimed).toHaveLength(0);
  });

  it('rejects fewer than two different vouchers', async () => {
    expect((await postMany([vId(1), vId(1)])).status).toBe(400);
    expect(db.created).toHaveLength(0);
  });

  it('rejects a voucher that is already linked', async () => {
    db.vouchers[1] = makeVoucher(2, 35000, { payments: [{ id: 'p' }] });
    const res = await postMany([1, 2, 3].map(vId));
    expect(res.status).toBe(409);
    expect(db.created).toHaveLength(0);
  });

  it('rejects a RECEIPT voucher and a voucher with no bank/cash credit', async () => {
    db.vouchers[0] = makeVoucher(1, 40000, { voucherType: 'RECEIPT' });
    expect((await postMany([1, 2, 3].map(vId))).status).toBe(400);
    db.vouchers[0] = makeVoucher(1, 40000, { ledgerEntries: [] });
    expect((await postMany([1, 2, 3].map(vId))).status).toBe(400);
    expect(db.created).toHaveLength(0);
  });

  it('rejects a request that is not APPROVED or already paid', async () => {
    db.request.status = 'PENDING';
    expect((await postMany([1, 2, 3].map(vId))).status).toBe(400);
    db.request.status = 'APPROVED';
    db.request.payments = [{ id: 'p' }];
    expect((await postMany([1, 2, 3].map(vId))).status).toBe(409);
    expect(db.created).toHaveLength(0);
  });
});

describe('POST /payments/:id/link-voucher round-off', () => {
  beforeEach(() => {
    db.request = {
      id: REQUEST_ID, requestNumber: 'ADV-PO1', status: 'APPROVED', type: 'ADVANCE', amount: 50000.4,
      vendorId: 'vendor-1', invoiceId: null, poId: null, budgetHeadId: null, payments: [],
    };
    db.vouchers = [];
    db.existingLink = null;
    db.claimed = [];
    db.created = [];
  });

  it('accepts a voucher rounded to whole rupees and one up to ₹15 off', async () => {
    db.vouchers = [makeVoucher(1, 50000)];
    expect((await postOne(vId(1))).status).toBe(201);
    expect(db.created[0].amount).toBe(50000.4);
    db.created = [];
    db.vouchers = [makeVoucher(1, 50012)];
    expect((await postOne(vId(1))).status).toBe(201);
  });

  it('rejects a voucher more than ₹15 off', async () => {
    db.vouchers = [makeVoucher(1, 50020)];
    const res = await postOne(vId(1));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/within ₹15/);
    expect(db.created).toHaveLength(0);
  });
});
