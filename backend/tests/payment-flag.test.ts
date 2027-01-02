import { describe, expect, it } from 'vitest';
import { paymentFlag } from '../src/services/payment-flag';

const DAY = 86_400_000;
const now = Date.parse('2026-12-31T10:00:00Z');
const since = (daysAgo: number) => new Date(now - daysAgo * DAY).toISOString();

describe('paymentFlag', () => {
  it.each([
    [0, 'NONE', 0],
    [1, 'NONE', 0],
    [2, 'YELLOW', 1],
    [3, 'ORANGE', 2],
    [4, 'RED', 3],
    [40, 'RED', 39],
  ])('approved %i days ago is %s (%i overdue)', (ago, flag, overdue) => {
    expect(paymentFlag(since(ago), false, now)).toEqual({ flag, overdueDays: overdue });
  });
  it('is green only once verified Paid, however late it was', () => {
    expect(paymentFlag(since(30), true, now)).toEqual({ flag: 'GREEN', overdueDays: 0 });
  });
  it('keeps ageing from the original date, so a returned payment stays overdue', () => {
    expect(paymentFlag(since(5), false, now).flag).toBe('RED');
  });
});
