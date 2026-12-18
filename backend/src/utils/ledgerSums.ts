import { prisma } from '../config/prisma';

export interface LedgerSum {
  debit: number;
  credit: number;
}

/**
 * Debit/credit totals per ledger in ONE grouped query (replaces one aggregate
 * per ledger). Ledgers with no entries map to 0/0, matching the old
 * `Number(null)` behaviour of the per-ledger aggregate.
 */
export async function sumLedgerEntries(
  ledgerIds: string[],
  voucherDate: { gte?: Date; lte?: Date },
): Promise<Map<string, LedgerSum>> {
  const out = new Map<string, LedgerSum>();
  if (ledgerIds.length === 0) return out;
  const groups = await prisma.ledgerEntry.groupBy({
    by: ['ledgerId'],
    where: { ledgerId: { in: ledgerIds }, voucherDate },
    _sum: { debit: true, credit: true },
  });
  for (const g of groups) {
    out.set(g.ledgerId, { debit: Number(g._sum.debit ?? 0), credit: Number(g._sum.credit ?? 0) });
  }
  return out;
}

export const NO_SUM: LedgerSum = { debit: 0, credit: 0 };
