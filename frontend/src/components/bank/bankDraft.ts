import { IFSC_PATTERN, VendorBankAccountType } from '@hospital-erp/shared';
import type { SavedBankAccount } from '../PaymentMethodFields';

/** One bank account as typed in a form. `id` is set once it exists on the server. */
export interface BankDraft {
  key: string;
  id?: string;
  accountHolderName: string;
  bankName: string;
  accountNumber: string;
  confirmAccountNumber: string;
  ifscCode: string;
  branchName: string;
  accountType: VendorBankAccountType | '';
  isPrimary: boolean;
  /** The saved values, to send only what changed. */
  saved?: SavedBankAccount;
}

/** The vendor form's bank section: the accounts shown plus the saved ones being removed. */
export interface BankSectionValue {
  entries: BankDraft[];
  removedIds: string[];
}

let nextKey = 0;

export function newDraft(isPrimary: boolean): BankDraft {
  return {
    key: `new-${++nextKey}`,
    accountHolderName: '',
    bankName: '',
    accountNumber: '',
    confirmAccountNumber: '',
    ifscCode: '',
    branchName: '',
    accountType: VendorBankAccountType.CURRENT,
    isPrimary,
  };
}

export function draftOf(a: SavedBankAccount): BankDraft {
  return {
    key: a.id,
    id: a.id,
    accountHolderName: a.accountHolderName ?? '',
    bankName: a.bankName ?? '',
    accountNumber: a.accountNumber,
    confirmAccountNumber: a.accountNumber,
    ifscCode: a.ifscCode,
    branchName: a.branchName ?? '',
    accountType: (a.accountType as VendorBankAccountType | null) ?? '',
    isPrimary: a.isPrimary,
    saved: a,
  };
}

export type BankFieldErrors = Partial<Record<keyof BankDraft, string>>;

/** i18n keys (vendors namespace) of what is wrong with each field. */
export function draftErrors(d: BankDraft, others: BankDraft[]): BankFieldErrors {
  const errors: BankFieldErrors = {};
  // Accounts saved before these fields existed may lack a holder or bank name.
  if (!d.accountHolderName.trim() && (!d.saved || d.saved.accountHolderName)) errors.accountHolderName = 'bankErrRequired';
  if (!d.bankName.trim() && (!d.saved || d.saved.bankName)) errors.bankName = 'bankErrRequired';
  if (!/^[0-9]{6,20}$/.test(d.accountNumber) || /^0+$/.test(d.accountNumber)) errors.accountNumber = 'bankAccountErrNumber';
  if (d.confirmAccountNumber !== d.accountNumber) errors.confirmAccountNumber = 'bankErrConfirm';
  if (!IFSC_PATTERN.test(d.ifscCode)) errors.ifscCode = 'bankAccountErrIfsc';
  if (d.accountNumber && others.some((o) => o.key !== d.key && o.accountNumber === d.accountNumber && o.ifscCode === d.ifscCode)) {
    errors.accountNumber = 'bankErrDuplicate';
  }
  return errors;
}

export function draftBody(d: BankDraft) {
  return {
    accountHolderName: d.accountHolderName.trim(),
    bankName: d.bankName.trim(),
    accountNumber: d.accountNumber,
    confirmAccountNumber: d.confirmAccountNumber,
    ifscCode: d.ifscCode,
    branchName: d.branchName.trim(),
    accountType: d.accountType || undefined,
  };
}

function isChanged(d: BankDraft): boolean {
  if (!d.saved) return true;
  const a = draftOf(d.saved);
  return (
    (['accountHolderName', 'bankName', 'accountNumber', 'ifscCode', 'branchName', 'accountType', 'isPrimary'] as const).some(
      (k) => a[k] !== d[k],
    )
  );
}

/** What the vendor API gets: only new and changed accounts, and the removed ids. */
export function bankPayload(value: BankSectionValue | '' | undefined) {
  if (!value) return {};
  const changed = value.entries.filter(isChanged);
  return {
    ...(changed.length
      ? {
          bankAccounts: changed.map((d) => ({
            ...(d.id ? { id: d.id } : {}),
            ...draftBody(d),
            makePrimary: d.isPrimary && !d.saved?.isPrimary ? true : undefined,
          })),
        }
      : {}),
    ...(value.removedIds.length ? { removedBankAccountIds: value.removedIds } : {}),
  };
}
