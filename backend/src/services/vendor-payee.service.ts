import { Prisma, VendorBankAccount } from '@prisma/client';
import { BankVerificationStatus } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { BankAccountError } from './vendor-bank.service';

/**
 * Which vendor account a bank transfer goes to. The payer picks and confirms it; the details are
 * frozen on the record (payeeSnapshot) so later edits of the account never rewrite history.
 */

export interface PayeeSnapshot {
  accountId: string;
  accountHolderName: string | null;
  bankName: string | null;
  branchName: string | null;
  accountType: string | null;
  accountNumber: string;
  ifscCode: string;
}

export interface Payee {
  accountId: string;
  snapshot: PayeeSnapshot & Prisma.InputJsonObject;
}

function toPayee(a: VendorBankAccount): Payee {
  return {
    accountId: a.id,
    snapshot: {
      accountId: a.id,
      accountHolderName: a.accountHolderName ?? null,
      bankName: a.bankName ?? null,
      branchName: a.branchName ?? null,
      accountType: a.accountType ?? null,
      accountNumber: a.accountNumber,
      ifscCode: a.ifscCode,
    },
  };
}

/**
 * The account to freeze on a bank payment to `vendorId`, or null when there is nothing to choose
 * (no vendor, or a vendor with no saved account, who is paid as before).
 *  - `accountId` chosen now: must be this vendor's, verified, and confirmed by the payer.
 *  - otherwise `confirmed` on the request earlier: still valid only while the account is unchanged.
 */
export async function resolvePayee(args: {
  projectId: string;
  vendorId: string | null | undefined;
  accountId?: string | null;
  confirmed?: boolean;
  earlier?: { vendorBankAccountId?: string | null; payeeSnapshot?: unknown } | null;
}): Promise<Payee | null> {
  if (!args.vendorId) return null;
  const accounts = await prisma.vendorBankAccount.findMany({
    where: { vendorId: args.vendorId, deletedAt: null, vendor: { projectId: args.projectId } },
  });
  if (accounts.length === 0) {
    if (args.accountId) throw new BankAccountError('The selected bank account does not belong to this vendor');
    return null;
  }

  const id = args.accountId ?? args.earlier?.vendorBankAccountId;
  if (!id) throw new BankAccountError("Select and confirm the vendor's bank account before paying");
  const account = accounts.find((a) => a.id === id);
  if (!account) {
    throw new BankAccountError(
      args.accountId ? 'The selected bank account does not belong to this vendor' : 'The confirmed bank account was removed. Select and confirm another',
    );
  }
  if (account.verificationStatus !== BankVerificationStatus.VERIFIED) {
    throw new BankAccountError('This bank account is waiting for verification and cannot be paid yet');
  }
  if (args.accountId) {
    if (!args.confirmed) throw new BankAccountError("Confirm the vendor's bank account before paying");
  } else {
    const seen = args.earlier?.payeeSnapshot as Partial<PayeeSnapshot> | null | undefined;
    if (!seen || seen.accountNumber !== account.accountNumber || seen.ifscCode !== account.ifscCode) {
      throw new BankAccountError('The bank details changed after they were confirmed. Select and confirm the account again');
    }
  }
  return toPayee(account);
}
