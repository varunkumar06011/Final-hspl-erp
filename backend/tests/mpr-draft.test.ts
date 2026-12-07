import { describe, it, expect } from 'vitest';
import { createMPRSchema, createMPRDraftSchema, updateMPRDraftSchema } from '@hospital-erp/shared';
import { draftSubmitProblems, type DraftToSubmit } from '../src/services/mpr-draft.service';

const id = '22222222-2222-4222-8222-222222222222';

describe('saving a request as a draft', () => {
  it('accepts an empty form, and a line without a quantity', () => {
    expect(createMPRDraftSchema.safeParse({ body: { saveAsDraft: true } }).success).toBe(true);
    const r = createMPRDraftSchema.safeParse({ body: { saveAsDraft: true, items: [{ materialName: 'Sand' }] } });
    expect(r.success && r.data.body.items[0].quantity).toBe(0);
  });

  it('keeps the normal create as strict as before', () => {
    expect(createMPRSchema.safeParse({ body: { saveAsDraft: true } }).success).toBe(false);
    expect(createMPRSchema.safeParse({ body: { paymentMethod: 'CASH', items: [{ materialName: 'Sand', quantity: 0 }] } }).success).toBe(false);
  });

  it('can empty the lines of a draft being edited', () => {
    expect(updateMPRDraftSchema.safeParse({ params: { id }, body: { saveAsDraft: true, items: [] } }).success).toBe(true);
  });
});

describe('submitting a draft', () => {
  const complete: DraftToSubmit = {
    paymentMethod: 'CASH',
    vendorId: null,
    paymentBankAccountId: null,
    items: [{ materialName: 'Sand', quantity: 5 }],
  };

  it('lets a complete request through', () => {
    expect(draftSubmitProblems(complete)).toEqual([]);
  });

  it('names everything that is missing', () => {
    expect(draftSubmitProblems({ ...complete, paymentMethod: null, items: [] })).toEqual(['add at least one item', 'choose the payment type']);
    expect(draftSubmitProblems({ ...complete, items: [{ materialName: 'Sand', quantity: 0 }] })).toEqual(['enter the quantity of Sand']);
  });

  it('needs a vendor and an account for a bank transfer', () => {
    const bank = { ...complete, paymentMethod: 'BANK_TRANSFER' };
    expect(draftSubmitProblems(bank)).toHaveLength(1);
    expect(draftSubmitProblems({ ...bank, vendorId: id })).toHaveLength(1);
    expect(draftSubmitProblems({ ...bank, vendorId: id, paymentBankAccountId: id })).toEqual([]);
    expect(draftSubmitProblems({ ...bank, vendorId: id, vendor: { bankAccountNumber: '123456', ifscCode: 'SBIN0001234' } })).toEqual([]);
  });
});
