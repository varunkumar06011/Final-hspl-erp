import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => {
  const d: Record<string, any> = {
    paymentRequest: { findFirst: vi.fn() },
    paymentPayout: { findUnique: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
    paymentPayoutEvent: { create: vi.fn() },
    user: { findMany: vi.fn() },
  };
  d.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(d));
  return d;
});
vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));
const push = vi.hoisted(() => ({ notifyUsers: vi.fn() }));
vi.mock('../src/services/push.service', () => push);

import { assertNoOpenPayout, assertNoSecrets, authorizePayout, initiatePayout, repayPayout, verifyPayout, permissionForNext, PayoutError } from '../src/services/payout.service';

const plan = { mode: 'BANK_TRANSFER', amount: 5000, bankAccountId: 'b1', reference: null };
const request = { id: 'pr1', paymentCode: 'VGH-PAY001', requestNumber: 'R1', amount: 5000, status: 'APPROVED', vendor: { name: 'Sri Lakshmi' }, payments: [] };
const payout = (stage: string, extra: Record<string, unknown> = {}) => ({ paymentRequestId: 'pr1', stage, plan, attempts: 1, initiatedBy: 'srinivas', authorizedBy: null, bankReference: null, ...extra });
const users = [
  { id: 'srinivas', name: 'Srinivas', role: 'ACCOUNTANT', extraPermissions: ['INITIATE_PAYOUT'], moduleAccess: null },
  { id: 'vinod', name: 'Vinod', role: 'ACCOUNTANT', extraPermissions: ['AUTHORIZE_PAYOUT'], moduleAccess: null },
  { id: 'shafi', name: 'Shafi', role: 'ACCOUNTANT', extraPermissions: ['VERIFY_PAYOUT'], moduleAccess: null },
];
const base = { projectId: 'p1', paymentRequestId: 'pr1' };

beforeEach(() => {
  vi.clearAllMocks();
  db.paymentRequest.findFirst.mockResolvedValue(request);
  db.paymentPayout.updateMany.mockResolvedValue({ count: 1 });
  db.user.findMany.mockResolvedValue(users);
});

describe('payout flow', () => {
  it('initiating creates an awaiting-authorisation payout, logs it and tells the authoriser only', async () => {
    await initiatePayout({ ...base, actorId: 'srinivas', plan });
    expect(db.paymentPayout.create.mock.calls[0][0].data).toMatchObject({ stage: 'AWAITING_AUTHORIZATION', initiatedBy: 'srinivas' });
    expect(db.paymentPayoutEvent.create.mock.calls[0][0].data).toMatchObject({ type: 'INITIATED', actorId: 'srinivas' });
    await vi.waitFor(() => expect(push.notifyUsers).toHaveBeenCalled());
    expect(push.notifyUsers.mock.calls[0][0]).toEqual(['vinod']);
  });

  it('refuses a second payout for the same payment, an unapproved one, and a wrong amount', async () => {
    db.paymentPayout.create.mockRejectedValue(Object.assign(Object.create((await import('@prisma/client')).Prisma.PrismaClientKnownRequestError.prototype), { code: 'P2002' }));
    await expect(initiatePayout({ ...base, actorId: 'srinivas', plan })).rejects.toMatchObject({ status: 409 });
    db.paymentRequest.findFirst.mockResolvedValue({ ...request, status: 'PENDING' });
    await expect(initiatePayout({ ...base, actorId: 'srinivas', plan })).rejects.toMatchObject({ status: 400 });
    db.paymentRequest.findFirst.mockResolvedValue(request);
    await expect(initiatePayout({ ...base, actorId: 'srinivas', plan: { ...plan, amount: 10 } })).rejects.toMatchObject({ status: 400 });
    await expect(initiatePayout({ ...base, actorId: 'srinivas', plan: { ...plan, bankAccountId: null } })).rejects.toMatchObject({ status: 400 });
  });

  it('authorising moves it to Payment Initiated and tells the verifier; the initiator cannot authorise', async () => {
    db.paymentPayout.findUnique.mockResolvedValue(payout('AWAITING_AUTHORIZATION'));
    await expect(authorizePayout({ ...base, actorId: 'srinivas' })).rejects.toMatchObject({ status: 403 });
    await authorizePayout({ ...base, actorId: 'vinod', bankReference: ' UTR123 ' });
    expect(db.paymentPayout.updateMany.mock.calls[0][0].data).toMatchObject({ stage: 'PAYMENT_INITIATED', authorizedBy: 'vinod', bankReference: 'UTR123' });
    await vi.waitFor(() => expect(push.notifyUsers).toHaveBeenCalled());
    expect(push.notifyUsers.mock.calls[0][0]).toEqual(['shafi']);
  });

  it('cannot authorise a payment that is not waiting for it', async () => {
    db.paymentPayout.findUnique.mockResolvedValue(payout('PAYMENT_INITIATED'));
    await expect(authorizePayout({ ...base, actorId: 'vinod' })).rejects.toMatchObject({ status: 409 });
  });

  it('is not Paid until verified: Paid posts the payment with the bank reference; a failed posting leaves it unverified', async () => {
    db.paymentPayout.findUnique.mockResolvedValue(payout('PAYMENT_INITIATED', { authorizedBy: 'vinod', bankReference: 'UTR1' }));
    const record = vi.fn().mockResolvedValue(undefined);
    expect(await verifyPayout({ ...base, actorId: 'shafi', result: 'PAID', record })).toBe('PAID');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ reference: 'UTR1', amount: 5000 }));
    expect(db.paymentPayoutEvent.create.mock.calls.at(-1)![0].data).toMatchObject({ type: 'VERIFIED_PAID', actorId: 'shafi' });

    db.paymentPayoutEvent.create.mockClear();
    db.paymentPayout.updateMany.mockClear();
    const failing = vi.fn().mockRejectedValue(new Error('Insufficient balance'));
    await expect(verifyPayout({ ...base, actorId: 'shafi', result: 'PAID', record: failing })).rejects.toThrow('Insufficient balance');
    expect(db.paymentPayout.updateMany.mock.calls.at(-1)![0].data).toMatchObject({ stage: 'PAYMENT_INITIATED' });
    expect(db.paymentPayoutEvent.create).not.toHaveBeenCalled();
  });

  it('a repayment is verified the next morning exactly like the first attempt, and can be returned again', async () => {
    db.paymentPayout.findUnique.mockResolvedValue(payout('REPAYMENT_INITIATED', { attempts: 2, bankReference: 'UTR2' }));
    const record = vi.fn().mockResolvedValue(undefined);
    expect(await verifyPayout({ ...base, actorId: 'shafi', result: 'PAID', record })).toBe('PAID');
    expect(db.paymentPayout.updateMany.mock.calls.at(-1)![0].where).toMatchObject({ stage: 'REPAYMENT_INITIATED' });
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ reference: 'UTR2' }));
    expect(await verifyPayout({ ...base, actorId: 'shafi', result: 'RETURNED', reason: 'Returned again', record })).toBe('PAYMENT_RETURNED');
  });

  it('the initiator and the authoriser cannot verify, and nobody verifies twice', async () => {
    db.paymentPayout.findUnique.mockResolvedValue(payout('PAYMENT_INITIATED', { authorizedBy: 'vinod' }));
    const record = vi.fn();
    await expect(verifyPayout({ ...base, actorId: 'srinivas', result: 'PAID', record })).rejects.toMatchObject({ status: 403 });
    await expect(verifyPayout({ ...base, actorId: 'vinod', result: 'PAID', record })).rejects.toMatchObject({ status: 403 });
    db.paymentPayout.updateMany.mockResolvedValue({ count: 0 });
    await expect(verifyPayout({ ...base, actorId: 'shafi', result: 'PAID', record })).rejects.toMatchObject({ status: 409 });
    expect(record).not.toHaveBeenCalled();
  });

  it('a returned payment needs a reason, is stored with it, and goes back to the initiator', async () => {
    db.paymentPayout.findUnique.mockResolvedValue(payout('PAYMENT_INITIATED', { authorizedBy: 'vinod' }));
    const record = vi.fn();
    await expect(verifyPayout({ ...base, actorId: 'shafi', result: 'RETURNED', record })).rejects.toMatchObject({ status: 400 });
    expect(await verifyPayout({ ...base, actorId: 'shafi', result: 'RETURNED', reason: 'Beneficiary account closed', record })).toBe('PAYMENT_RETURNED');
    expect(db.paymentPayout.updateMany.mock.calls.at(-1)![0].data).toMatchObject({ stage: 'PAYMENT_RETURNED', returnReason: 'Beneficiary account closed' });
    expect(db.paymentPayoutEvent.create.mock.calls.at(-1)![0].data).toMatchObject({ type: 'RETURNED', reason: 'Beneficiary account closed' });
    expect(record).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(push.notifyUsers).toHaveBeenCalled());
    expect(push.notifyUsers.mock.calls.at(-1)![0]).toEqual(['srinivas']);
  });

  it('repayment only after Shafi verified the return, with the original confirmed not debited, as a new attempt', async () => {
    db.paymentPayout.findUnique.mockResolvedValue(payout('PAYMENT_INITIATED'));
    await expect(repayPayout({ ...base, actorId: 'srinivas', originalNotDebited: true })).rejects.toMatchObject({ status: 409 });
    db.paymentPayout.findUnique.mockResolvedValue(payout('PAYMENT_RETURNED'));
    await expect(repayPayout({ ...base, actorId: 'srinivas', originalNotDebited: false })).rejects.toMatchObject({ status: 400 });
    await repayPayout({ ...base, actorId: 'srinivas', originalNotDebited: true });
    expect(db.paymentPayout.updateMany.mock.calls.at(-1)![0].data).toMatchObject({ stage: 'REPAYMENT_INITIATED', attempts: 2, authorizedBy: null, bankReference: null });
    expect(db.paymentPayoutEvent.create.mock.calls.at(-1)![0].data).toMatchObject({ type: 'REPAYMENT_INITIATED', attempt: 2 });
  });

  it('another route cannot mark a payment paid while a payout exists', async () => {
    db.paymentPayout.findUnique.mockResolvedValue(payout('PAYMENT_INITIATED'));
    await expect(assertNoOpenPayout(db as never, 'pr1')).rejects.toBeInstanceOf(PayoutError);
    db.paymentPayout.findUnique.mockResolvedValue(null);
    await expect(assertNoOpenPayout(db as never, 'pr1')).resolves.toBeUndefined();
  });

  it('never accepts a bank OTP or password', () => {
    expect(() => assertNoSecrets({ otp: '123456' })).toThrow(/never entered/);
    expect(() => assertNoSecrets({ bankOtp: '1' })).toThrow();
    expect(() => assertNoSecrets({ password: 'x' })).toThrow();
    expect(() => assertNoSecrets({ bankReference: 'UTR1', reference: 'x' })).not.toThrow();
  });

  it('who acts next: initiator, authoriser, verifier, initiator again, nobody once paid', () => {
    expect([null, 'AWAITING_AUTHORIZATION', 'PAYMENT_INITIATED', 'PAYMENT_RETURNED', 'REPAYMENT_INITIATED', 'PAID'].map(permissionForNext)).toEqual([
      'INITIATE_PAYOUT', 'AUTHORIZE_PAYOUT', 'VERIFY_PAYOUT', 'INITIATE_PAYOUT', 'VERIFY_PAYOUT', null,
    ]);
  });
});
