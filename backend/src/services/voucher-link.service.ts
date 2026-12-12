import type { Prisma } from '@prisma/client';

/**
 * A voucher counts as linked once a payment row points at it (a payment request settled
 * with it) or a payment sheet entry uses it. Same rule for every voucher type.
 */
export const UNLINKED_VOUCHER = {
  payments: { none: {} },
  paymentSheets: { none: { deletedAt: null } },
} satisfies Prisma.JournalVoucherWhereInput;

export const LINK_CHECK_INCLUDE = {
  payments: { select: { id: true } },
  paymentSheets: { where: { deletedAt: null }, select: { id: true } },
} satisfies Prisma.JournalVoucherInclude;

export const isVoucherLinked = (v: { payments: unknown[]; paymentSheets: unknown[] }) =>
  v.payments.length > 0 || v.paymentSheets.length > 0;
