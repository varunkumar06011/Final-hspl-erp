/** A payment is never held back by bank-account approval or confirmation. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { accounts } = vi.hoisted(() => ({ accounts: { list: [] as any[] } }));
vi.mock('../src/config/prisma', () => ({
  prisma: { vendorBankAccount: { findMany: vi.fn(async () => accounts.list) } },
}));

import { resolvePayee } from '../src/services/vendor-payee.service';

const acct = (id: string, extra: Record<string, unknown> = {}) => ({
  id, accountHolderName: 'A', bankName: 'SBI', branchName: null, accountType: null,
  accountNumber: '123456789', ifscCode: 'SBIN0001', verificationStatus: 'PENDING', ...extra,
});

describe('resolvePayee', () => {
  beforeEach(() => { accounts.list = []; });

  it('a vendor with no bank account is paid with no payee', async () => {
    expect(await resolvePayee({ projectId: 'p', vendorId: 'v' })).toBeNull();
  });

  it('a vendor with accounts but none chosen is not blocked', async () => {
    accounts.list = [acct('a1')];
    expect(await resolvePayee({ projectId: 'p', vendorId: 'v' })).toBeNull();
  });

  it('a chosen account is used with no approval or confirmation', async () => {
    accounts.list = [acct('a1')];
    const payee = await resolvePayee({ projectId: 'p', vendorId: 'v', accountId: 'a1' });
    expect(payee?.accountId).toBe('a1');
  });

  it('an account of another vendor is still refused', async () => {
    accounts.list = [acct('a1')];
    await expect(resolvePayee({ projectId: 'p', vendorId: 'v', accountId: 'zzz' })).rejects.toThrow(/does not belong/);
  });

  it('the account already on the request is kept, even if details changed since', async () => {
    accounts.list = [acct('a1')];
    const payee = await resolvePayee({ projectId: 'p', vendorId: 'v', earlier: { vendorBankAccountId: 'a1', payeeSnapshot: { accountNumber: 'old' } } });
    expect(payee?.accountId).toBe('a1');
  });
});
