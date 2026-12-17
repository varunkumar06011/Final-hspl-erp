import { describe, expect, it } from 'vitest';
import { computeRecordStatus } from '../src/services/combined-records.service';

const po = (status: string) => [{ status }];

describe('computeRecordStatus', () => {
  it('is Initiated before a PO exists and while the PO waits for approval', () => {
    expect(computeRecordStatus('REQUEST', [], null)).toBe('INITIATED');
    expect(computeRecordStatus('PO', po('PENDING_APPROVAL'), 'UNPAID')).toBe('INITIATED');
  });

  it('is Processing once a PO is approved, including part-paid', () => {
    expect(computeRecordStatus('DELIVERY', po('APPROVED'), 'UNPAID')).toBe('PROCESSING');
    expect(computeRecordStatus('INVOICE', po('DELIVERED'), 'PARTIAL')).toBe('PROCESSING');
    expect(computeRecordStatus('PAYMENT', po('PARTIALLY_DELIVERED'), 'PENDING')).toBe('PROCESSING');
  });

  it('is Paid once fully paid, even if goods are still to come', () => {
    expect(computeRecordStatus('DELIVERY', po('APPROVED'), 'PAID')).toBe('PAID');
    expect(computeRecordStatus('DONE', po('DELIVERED'), 'PAID')).toBe('PAID');
  });

  it('has no status when rejected or cancelled', () => {
    expect(computeRecordStatus('CLOSED', [], null)).toBeNull();
  });
});
