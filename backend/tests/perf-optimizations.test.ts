import { describe, it, expect, vi, beforeEach } from 'vitest';

const groupBy = vi.fn();
vi.mock('../src/config/prisma', () => ({
  prisma: { ledgerEntry: { groupBy: (...a: unknown[]) => groupBy(...a) } },
}));

import { sumLedgerEntries } from '../src/utils/ledgerSums';
import { recordCache, perfSnapshot, resetPerfStats } from '../src/services/perf/perfMonitor';

describe('sumLedgerEntries', () => {
  beforeEach(() => groupBy.mockReset());

  it('uses one grouped query for any number of ledgers', async () => {
    groupBy.mockResolvedValue([
      { ledgerId: 'a', _sum: { debit: '100.50', credit: '20' } },
      { ledgerId: 'b', _sum: { debit: null, credit: '5' } },
    ]);
    const asOf = new Date('2026-03-31');
    const out = await sumLedgerEntries(['a', 'b', 'c'], { lte: asOf });
    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(groupBy.mock.calls[0][0].where).toEqual({ ledgerId: { in: ['a', 'b', 'c'] }, voucherDate: { lte: asOf } });
    expect(out.get('a')).toEqual({ debit: 100.5, credit: 20 });
    expect(out.get('b')).toEqual({ debit: 0, credit: 5 });
    expect(out.has('c')).toBe(false); // no entries: caller falls back to 0/0 like Number(null)
  });

  it('skips the query when there are no ledgers', async () => {
    expect((await sumLedgerEntries([], {})).size).toBe(0);
    expect(groupBy).not.toHaveBeenCalled();
  });
});

describe('perf monitor', () => {
  it('tracks cache hit rate', () => {
    resetPerfStats();
    recordCache('x', true);
    recordCache('x', true);
    recordCache('x', false);
    const c = perfSnapshot().caches.find((e) => e.name === 'x');
    expect(c).toMatchObject({ hits: 2, misses: 1, hitRate: 66.7 });
  });
});
