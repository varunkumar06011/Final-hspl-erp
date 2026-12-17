/** A ledger's default budget head fills the party line of a PAYMENT voucher (explicit head wins). */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/config/prisma', () => ({ prisma: {} }));

import { applyLedgerBudgetHead } from '../src/routes/voucher.routes';

const HEAD = '44444444-4444-4444-8444-444444444441';
const OTHER = '44444444-4444-4444-8444-444444444442';
const ledgers = new Map<string, { budgetHeadId?: string | null }>([
  ['rent', { budgetHeadId: HEAD }],
  ['bank', { budgetHeadId: null }],
  ['plain', {}],
]);

describe('applyLedgerBudgetHead', () => {
  it('charges a payment voucher to the party ledger\'s head', () => {
    const entries: any[] = [{ ledgerId: 'rent', debit: 100, credit: 0 }, { ledgerId: 'bank', debit: 0, credit: 100 }];
    applyLedgerBudgetHead('PAYMENT', entries, ledgers);
    expect(entries[0].budgetHeadId).toBe(HEAD);
    expect(entries[1].budgetHeadId).toBeUndefined();
  });

  it('keeps a head picked on the line', () => {
    const entries: any[] = [{ ledgerId: 'rent', debit: 100, credit: 0, budgetHeadId: OTHER }, { ledgerId: 'bank', debit: 0, credit: 100 }];
    applyLedgerBudgetHead('PAYMENT', entries, ledgers);
    expect(entries[0].budgetHeadId).toBe(OTHER);
  });

  it('does nothing when the ledger has no head, or for other voucher types', () => {
    const none: any[] = [{ ledgerId: 'plain', debit: 100, credit: 0 }, { ledgerId: 'bank', debit: 0, credit: 100 }];
    applyLedgerBudgetHead('PAYMENT', none, ledgers);
    expect(none[0].budgetHeadId).toBeUndefined();
    const journal: any[] = [{ ledgerId: 'rent', debit: 100, credit: 0 }, { ledgerId: 'bank', debit: 0, credit: 100 }];
    applyLedgerBudgetHead('JOURNAL', journal, ledgers);
    expect(journal[0].budgetHeadId).toBeUndefined();
  });
});
