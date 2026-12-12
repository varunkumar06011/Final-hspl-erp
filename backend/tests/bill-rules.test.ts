import { describe, expect, it } from 'vitest';
import { compareBills, financialYear, identityKey, looseKey, numberKey, type BillFacts } from '../src/services/bill-rules';

const bill = (over: Partial<BillFacts> & { number?: string | null; date?: string } = {}): BillFacts => {
  const { number = 'INV-001', date = '2026-10-05', ...rest } = over;
  const billDate = new Date(date);
  return {
    sourceType: 'VENDOR_INVOICE',
    vendorId: 'v1',
    gstin: null,
    nameKey: 'ACME',
    numberKey: numberKey(number),
    looseKey: looseKey(number),
    financialYear: financialYear(billDate),
    billDate,
    amount: 1000,
    poId: null,
    fileHashes: [],
    textHashes: [],
    ...rest,
  };
};
const level = (a: BillFacts, b: BillFacts, poTotal?: number) => compareBills(a, b, poTotal)?.level ?? 'NONE';

describe('bill number normalisation', () => {
  it('treats capitals, spacing and punctuation as the same number', () => {
    for (const n of ['inv-001', 'INV-001   ', ' Inv 001', 'INV/001', 'INV001']) expect(numberKey(n)).toBe(numberKey('INV-001'));
  });
  it('keeps numbers that only look alike apart', () => {
    expect(numberKey('1/23')).not.toBe(numberKey('12/3'));
    expect(numberKey('INV-1')).not.toBe(numberKey('INV-001'));
  });
  it('uses the April to March financial year in Indian time', () => {
    expect(financialYear(new Date('2027-03-31T10:00:00Z'))).toBe('2026-27');
    expect(financialYear(new Date('2027-03-31T19:00:00Z'))).toBe('2027-28');
  });
});

describe('duplicate levels', () => {
  it('confirms the same vendor, number and financial year, whatever the amount or date', () => {
    expect(level(bill({ number: 'inv 001', amount: 5, date: '2026-12-01' }), bill())).toBe('CONFIRMED');
  });
  it('confirms across two vendor records with one GSTIN', () => {
    const g = '37ABCDE1234F1Z5';
    expect(level(bill({ vendorId: 'v2', nameKey: 'OTHER', gstin: g }), bill({ gstin: g }))).toBe('CONFIRMED');
  });
  it('allows the same number from different vendors', () => {
    expect(level(bill({ vendorId: 'v2', nameKey: 'BETA', amount: 5 }), bill())).toBe('NONE');
  });
  it('allows the same number again in another financial year', () => {
    expect(level(bill({ date: '2027-05-01', amount: 7 }), bill())).toBe('NONE');
    expect(level(bill({ date: '2027-05-01' }), bill())).toBe('SUSPECTED');
  });
  it('allows identical amounts on different dates with different numbers', () => {
    expect(level(bill({ number: 'INV-002', date: '2026-11-05' }), bill())).toBe('NONE');
  });
  it('only suspects the same amount and date, never confirms it', () => {
    expect(level(bill({ number: 'INV-002' }), bill())).toBe('SUSPECTED');
    expect(level(bill({ number: 'INV-1', amount: 5, date: '2026-11-05' }), bill())).toBe('SUSPECTED');
  });
  it('confirms an identical file even under another vendor and number', () => {
    expect(level(bill({ vendorId: 'v2', nameKey: 'BETA', number: 'X9', fileHashes: ['abc'] }), bill({ fileHashes: ['abc'] }))).toBe('CONFIRMED');
  });
  it('suspects the same PO and amount only when together they exceed the order', () => {
    const a = bill({ number: 'A2', date: '2026-11-05', poId: 'po' });
    const b = bill({ number: 'A1', poId: 'po' });
    expect(level(a, b, 1500)).toBe('SUSPECTED');
    expect(level(a, b, 4000)).toBe('NONE');
  });
  it('compares a site bill with a vendor invoice by shop name', () => {
    expect(level(bill({ sourceType: 'SITE_BILL', vendorId: null, number: 'INV-001' }), bill())).toBe('CONFIRMED');
  });
  it('has no database identity without a bill number', () => {
    expect(identityKey(bill({ number: null }))).toBeNull();
  });
});
