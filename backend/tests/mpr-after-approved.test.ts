import { describe, it, expect, vi, beforeEach } from 'vitest';

const { findUnique, createNonVendorPoFromMpr, createQuotationFromMpr } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  createNonVendorPoFromMpr: vi.fn(),
  createQuotationFromMpr: vi.fn(),
}));

vi.mock('../src/config/prisma', () => ({ prisma: { materialPurchaseRequest: { findUnique } } }));
vi.mock('../src/services/non-vendor-po.service', () => ({ createNonVendorPoFromMpr }));
vi.mock('../src/services/quotation.service', () => ({ createQuotationFromMpr }));

import { afterMprApproved } from '../src/services/mpr-approval.service';

describe('afterMprApproved', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createNonVendorPoFromMpr.mockResolvedValue(null);
    createQuotationFromMpr.mockResolvedValue(null);
  });

  it('reads the site-bill flag only when the caller did not already know it', async () => {
    findUnique.mockResolvedValue({ isSiteBill: false });
    await afterMprApproved('m1', 'p1', 'u1');
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(createNonVendorPoFromMpr).toHaveBeenCalledWith('m1', 'p1', 'u1');
    expect(createQuotationFromMpr).toHaveBeenCalledWith('m1', 'p1', 'u1');

    vi.clearAllMocks();
    await afterMprApproved('m1', 'p1', 'u1', { isSiteBill: false });
    expect(findUnique).not.toHaveBeenCalled();
    expect(createNonVendorPoFromMpr).toHaveBeenCalledTimes(1);
    expect(createQuotationFromMpr).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a site bill, however the flag is learned', async () => {
    await afterMprApproved('m1', 'p1', 'u1', { isSiteBill: true });
    findUnique.mockResolvedValue({ isSiteBill: true });
    await afterMprApproved('m2', 'p1', 'u1');
    expect(createNonVendorPoFromMpr).not.toHaveBeenCalled();
    expect(createQuotationFromMpr).not.toHaveBeenCalled();
  });

  it('a failure of one auto-create never stops the other or the approval', async () => {
    createNonVendorPoFromMpr.mockRejectedValue(new Error('boom'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(afterMprApproved('m1', 'p1', 'u1', { isSiteBill: false })).resolves.toBeUndefined();
    expect(createQuotationFromMpr).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });
});
