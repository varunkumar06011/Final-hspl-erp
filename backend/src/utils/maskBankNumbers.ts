import { maskAccountNumber } from '@hospital-erp/shared';

/**
 * JSON replacer for every API response: vendor account numbers go out as ••••1234, wherever a
 * vendor, request or payment is included. Full numbers are served only by the vendor
 * bank-account endpoints (field `accountNumber` at the top level), to those allowed to see them.
 */
export function maskBankNumbers(key: string, value: unknown): unknown {
  if (key === 'bankAccountNumber' && typeof value === 'string') return maskAccountNumber(value);
  if ((key === 'paymentBankAccount' || key === 'payeeSnapshot') && value && typeof value === 'object') {
    const account = value as { accountNumber?: unknown };
    if (typeof account.accountNumber === 'string') {
      return { ...account, accountNumber: maskAccountNumber(account.accountNumber) };
    }
  }
  return value;
}
