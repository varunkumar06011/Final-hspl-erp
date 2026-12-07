/**
 * A request may be saved as a draft half-filled ("Save as draft"). This is the check that
 * keeps such a draft out of approval until it is complete. Pure: no database access.
 */
import { MPRPaymentMethod } from '@hospital-erp/shared';

export interface DraftToSubmit {
  paymentMethod: string | null;
  vendorId: string | null;
  paymentBankAccountId: string | null;
  vendor?: { bankAccountNumber: string | null; ifscCode: string | null } | null;
  items: { materialName: string; quantity: unknown }[];
}

/** What is still missing, in words for the user; empty when the request can be submitted. */
export function draftSubmitProblems(mpr: DraftToSubmit): string[] {
  const problems: string[] = [];
  if (mpr.items.length === 0) problems.push('add at least one item');
  const noQuantity = mpr.items.filter((i) => !(Number(i.quantity) > 0)).map((i) => i.materialName);
  if (noQuantity.length) problems.push(`enter the quantity of ${noQuantity.join(', ')}`);
  if (!mpr.paymentMethod) problems.push('choose the payment type');
  if (mpr.paymentMethod === MPRPaymentMethod.BANK_TRANSFER) {
    if (!mpr.vendorId) problems.push('choose the vendor for the bank transfer');
    else if (!mpr.paymentBankAccountId && !(mpr.vendor?.bankAccountNumber && mpr.vendor?.ifscCode)) {
      problems.push("add the vendor's account number and IFSC code");
    }
  }
  return problems;
}
