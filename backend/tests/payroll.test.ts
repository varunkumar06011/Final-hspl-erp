import { describe, it, expect, vi } from 'vitest';
import { canViewPayroll, payrollKind, payrollNameKey, payrollSums } from '@hospital-erp/shared';
import { manualAdvances, monthRange, skippedRequests } from '../src/services/payroll.service';
import { prisma } from '../src/config/prisma';

vi.mock('../src/config/prisma', () => ({ prisma: { auditLog: { findMany: vi.fn() } } }));

describe('payroll rules', () => {
  it('only admins, super admins and the accountant see it', () => {
    expect(['ADMIN', 'ADMIN_2', 'ADMIN_3', 'ACCOUNTANT'].every((r) => canViewPayroll(r))).toBe(true);
    expect(['PROJECT_HEAD', 'SUPERVISOR', 'SITE_SUPERVISOR', 'ACCOUNTS_HEAD'].some((r) => canViewPayroll(r))).toBe(false);
    expect(canViewPayroll('SUPERVISOR', ['*'])).toBe(true);
  });

  it('tells salary from advance by the request line', () => {
    expect(payrollKind(['Salary December'])).toBe('SALARY');
    expect(payrollKind(['Salary advance'])).toBe('ADVANCE');
    expect(payrollKind(['Advance'])).toBe('ADVANCE');
    expect(payrollKind(['cash'])).toBeNull();
    expect(payrollKind(['Printer toner'])).toBeNull();
  });

  it('matches names ignoring case, dots and spaces', () => {
    expect(payrollNameKey(' K.  Ravi ')).toBe(payrollNameKey('k ravi'));
  });

  it('shows a blank status when nothing is raised', () => {
    expect(payrollSums(20000, [])).toMatchObject({ advancePaid: 0, balance: 20000, status: '', over: 0 });
  });

  it('counts only paid money as taken; the rest is in process', () => {
    const s = payrollSums(20000, [
      { kind: 'ADVANCE', amount: 5000, paid: 5000 },
      { kind: 'ADVANCE', amount: 3000, paid: 0 },
    ]);
    expect(s).toMatchObject({ advancePaid: 5000, balance: 15000, inProcess: 3000, status: 'IN_PROCESS', over: 0 });
  });

  it('is Paid once advance and salary cover the salary', () => {
    const s = payrollSums(20000, [
      { kind: 'ADVANCE', amount: 5000, paid: 5000 },
      { kind: 'SALARY', amount: 15000, paid: 15000 },
    ]);
    expect(s).toMatchObject({ advancePaid: 5000, salaryPaid: 15000, balance: 0, status: 'PAID' });
  });

  it('warns when more than the salary is raised', () => {
    const s = payrollSums(20000, [
      { kind: 'ADVANCE', amount: 15000, paid: 15000 },
      { kind: 'ADVANCE', amount: 8000, paid: 0 },
    ]);
    expect(s.over).toBe(3000);
  });

  it('takes the month in India time', () => {
    const { from, to } = monthRange('2026-12');
    expect(from.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(to.toISOString()).toBe('2026-12-31T18:30:00.000Z');
  });
});

describe('requests left out of payroll', () => {
  it('follows the latest choice for each request', async () => {
    const row = (entityId: string, skipped: boolean) => ({ entityId, newValue: { skipped } });
    vi.mocked(prisma.auditLog.findMany).mockResolvedValue([row('a', true), row('b', true), row('b', false)] as never);
    expect([...(await skippedRequests('p1', ['a', 'b']))]).toEqual(['a']);
  });
});

describe('advances typed by hand', () => {
  const row = (id: string, action: string, newValue: unknown, oldValue: unknown = null) => ({
    id, action, newValue, oldValue, entityId: 'staff1', timestamp: new Date('2026-12-05T06:00:00Z'),
  });

  it('keeps this month only and drops removed ones', async () => {
    vi.mocked(prisma.auditLog.findMany).mockResolvedValue([
      row('a', 'CREATE', { month: '2026-12', amount: 5000 }),
      row('b', 'CREATE', { month: '2026-12', amount: 2000, note: 'cash' }),
      row('c', 'CREATE', { month: '2027-01', amount: 900 }),
      row('d', 'DELETE', null, { advanceId: 'a' }),
    ] as never);
    const list = await manualAdvances('p1', '2026-12', ['staff1']);
    expect(list.map((x) => [x.id, x.amount, x.note])).toEqual([['b', 2000, 'cash']]);
  });
});
