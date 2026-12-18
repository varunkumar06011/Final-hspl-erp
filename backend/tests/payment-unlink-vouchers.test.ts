/**
 * POST /payments/:id/unlink-vouchers — undo a wrong voucher link.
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
    deleted: [] as string[],
    claimWhere: null as any,
    claimCount: 1,
  },
}));

vi.mock('../src/config/prisma', () => {
  const tx = {
    $queryRaw: vi.fn(async () => []),
    payment: {
      findFirst: vi.fn(async () => db.existingLink),
      deleteMany: vi.fn(async ({ where }: any) => { db.deleted.push(...where.id.in); return { count: where.id.in.length }; }),
      create: vi.fn(async ({ data }: any) => {
        db.created.push(data);
        return { id: `pay-${db.created.length}`, ...data };
      }),
    },
    paymentRequest: {
      updateMany: vi.fn(async ({ where, data }: any) => {
        db.claimed.push(where.id);
        db.claimWhere = { where, data };
        return { count: db.claimCount };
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

const NOW = new Date('2026-12-10T10:00:00Z');
const pay = (n: number, over: Record<string, unknown> = {}) => ({
  id: `pay-${n}`, status: 'PAID', createdAt: NOW, journalVoucherId: `v-${n}`,
  journalVoucher: { jvNumber: `PAY010${n}`, createdAt: new Date('2026-12-01T10:00:00Z') }, ...over,
});
const unlink = () => request.post(`/payments/${REQUEST_ID}/unlink-vouchers`).send({});

describe('POST /payments/:id/unlink-vouchers', () => {
  beforeEach(() => {
    db.request = { id: REQUEST_ID, requestNumber: 'ADV-PO1', status: 'PAID', type: 'ADVANCE', invoiceId: null, payments: [pay(1), pay(2)] };
    db.claimed = []; db.deleted = []; db.claimCount = 1; db.claimWhere = null;
  });

  it('removes the link: payment rows deleted, request back to APPROVED, vouchers untouched', async () => {
    const res = await unlink();
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('APPROVED');
    expect(res.body.unlinkedVouchers).toEqual(['PAY0101', 'PAY0102']);
    expect(db.deleted).toEqual(['pay-1', 'pay-2']);
    expect(db.claimWhere.where.status).toBe('PAID');
    expect(db.claimWhere.data.status).toBe('APPROVED');
  });

  it('refuses a payment that created its own voucher (cancel the voucher instead)', async () => {
    db.request.payments = [pay(1, { journalVoucher: { jvNumber: 'PAY0101', createdAt: NOW } })];
    const res = await unlink();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/Cancel that voucher/);
    expect(db.deleted).toEqual([]);
  });

  it('refuses a request that is not PAID', async () => {
    db.request.status = 'APPROVED';
    expect((await unlink()).status).toBe(400);
  });

  it('refuses a payment against vouchers (use Reverse)', async () => {
    db.request.type = 'VOUCHERS';
    const res = await unlink();
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Reverse/);
  });

  it('is refused cleanly when someone else changed the request first', async () => {
    db.claimCount = 0;
    const res = await unlink();
    expect(res.status).toBe(409);
    expect(db.deleted).toEqual([]);
  });
});
