/**
 * The admin dashboard as an investor gets it: totals, budget heads, timeline and
 * the movement of money, with no vendor, bank account, person or document on it.
 * Built by picking fields, so anything added to the admin summary later stays out
 * until it is listed here.
 */
interface SummaryRow {
  id: string;
  accountType: 'BANK' | 'CASH';
  type: string;
  isInflow: boolean;
  amount: number;
  date: string;
}

const SAFE_KEYS = [
  'project',
  'pureBankInward',
  'shortAdvance',
  'outstandingLoans',
  'loanRepayments',
  'totalInwardFunds',
  'totalExpenditure',
  'balance',
  'budgetHeads',
  'budgetTotals',
  'phases',
  'projectTimeline',
] as const;

export function investorDashboard(summary: Record<string, unknown> & { recentTransactions: SummaryRow[] }) {
  return {
    ...Object.fromEntries(SAFE_KEYS.map((k) => [k, summary[k]])),
    // Transfers between our own accounts are neither received nor spent.
    recentTransactions: summary.recentTransactions
      .filter((t) => !t.type.startsWith('TRANSFER'))
      .map(({ id, accountType, isInflow, amount, date }) => ({ id, accountType, isInflow, amount, date })),
  };
}
