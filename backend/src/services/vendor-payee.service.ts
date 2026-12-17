import { Prisma, VendorBankAccount } from '@prisma/client';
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
 * The account to freeze on a bank payment to `vendorId`, or null when none applies (no vendor, no
 * saved account, or none chosen): such a payment goes through as it always did. Nothing blocks a
 * payment: no approval of the account and no confirmation by the payer is needed.
 *  - `accountId` chosen now: must belong to this vendor.
 *  - otherwise the account already on the request, if it still exists.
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
  if (args.accountId) {
    const chosen = accounts.find((a) => a.id === args.accountId);
    if (!chosen) throw new BankAccountError('The selected bank account does not belong to this vendor');
    return toPayee(chosen);
  }
  const earlierId = args.earlier?.vendorBankAccountId;
  const earlier = earlierId ? accounts.find((a) => a.id === earlierId) : undefined;
  return earlier ? toPayee(earlier) : null;
}
