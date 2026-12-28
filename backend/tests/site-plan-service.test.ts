/** Site plan service rules with Prisma mocked: import keeps progress, corrections, baseline, tabs. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({
  sitePlan: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
  sitePlanActivity: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), createMany: vi.fn() },
  sitePlanLink: { findMany: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn(), update: vi.fn() },
  sitePlanEvent: { create: vi.fn() },
  user: { findMany: vi.fn() },
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
}));
vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));
vi.mock('../src/services/project.service', () => ({ getProjectCode: vi.fn(async () => 'VGH') }));

import { diffImport, fileActivityContent, inTab, canAdminSitePlan, isPlanHead, UserRole, type PlanFile, type PlanFileActivity } from '@hospital-erp/shared';
import { resolveCorrection, resetBaseline, startTracking, SitePlanError } from '../src/services/site-plan.service';

const mk = (key: string, extra: Partial<PlanFileActivity> = {}): PlanFileActivity => ({
  key, code: key, name: `Item ${key}`, department: 'Construction', category: null, category_code: null, position: 1, floor: 'GF', area: null, kind: 'work', is_record: false,
  duration_days: 2, status: 'NOT_STARTED', confirm_on_site: false, owner: null, is_estimate: false, priority: null, snet: null, feeds_opening: true, condition_key: null, is_opening: false, block: null, note: null, preds: [], ...extra,
});
const file = (acts: PlanFileActivity[]): PlanFile => ({ meta: { opening_date: '2027-10-09' }, activities: acts });

beforeEach(() => vi.clearAllMocks());

describe('import diff', () => {
  it('classifies new, changed, same and missing items; status is never part of the comparison', () => {
    const a = mk('A');
    const existing = [
      { key: 'A', ...fileActivityContent(a) },
      { key: 'B', ...fileActivityContent(mk('B')) },
      { key: 'GONE', ...fileActivityContent(mk('GONE')) },
    ];
    const next = file([mk('A', { status: 'DONE' }), mk('B', { name: 'Renamed' }), mk('NEW')]);
    const d = diffImport(existing, [], next);
    expect(d.unchanged).toEqual(['A']); // the file says DONE, the stored row keeps its own status: not a change
    expect(d.updated).toEqual(['B']);
    expect(d.created).toEqual(['NEW']);
    expect(d.notInFile).toEqual(['GONE']);
  });

  it('stores a numeric priority from the file as text (the column is text)', () => {
    const c = fileActivityContent(mk('P', { priority: 2 as unknown as string }));
    expect(c.priority).toBe('2');
    expect(fileActivityContent(mk('Q')).priority).toBeNull();
  });

  it('counts link changes', () => {
    const next = file([mk('A'), mk('B', { preds: [{ key: 'A', type: 'FS', lag: 1 }] })]);
    const d = diffImport([], [{ predKey: 'A', succKey: 'B', type: 'FS', lag: 0 }, { predKey: 'X', succKey: 'B', type: 'FS', lag: 0 }], next);
    expect(d.linksChanged).toBe(1);
    expect(d.linksRemoved).toBe(1);
    expect(d.linksAdded).toBe(0);
  });
});

describe('corrections', () => {
  const cur = { status: 'NOT_STARTED', actualStart: null, actualFinish: null, remainingDays: null, percent: null };
  it('done sets 100% and clears days left', () => {
    expect(resolveCorrection({ ...cur, status: 'IN_PROGRESS', remainingDays: 3, actualStart: '2026-12-20' }, { status: 'DONE', actualFinish: '2026-12-27' }, '2026-12-28')).toMatchObject({ status: 'DONE', percent: 100, remainingDays: null, actualFinish: '2026-12-27' });
  });
  it('not started clears every actual', () => {
    expect(resolveCorrection({ ...cur, status: 'DONE', actualStart: '2026-12-01', actualFinish: '2026-12-02', percent: 100 }, { status: 'NOT_STARTED' }, '2026-12-28')).toMatchObject({ actualStart: null, actualFinish: null, percent: null });
  });
  it('refuses a future date, finish before start, and a bad percent', () => {
    expect(() => resolveCorrection(cur, { status: 'DONE', actualFinish: '2026-12-30' }, '2026-12-28')).toThrow(SitePlanError);
    expect(() => resolveCorrection(cur, { status: 'DONE', actualStart: '2026-12-10', actualFinish: '2026-12-09' }, '2026-12-28')).toThrow(/before start/);
    expect(() => resolveCorrection(cur, { status: 'IN_PROGRESS', percent: 120 }, '2026-12-28')).toThrow(/Percent/);
  });
});

describe('baseline', () => {
  it('start tracking is refused twice', async () => {
    db.sitePlan.findUnique.mockResolvedValue({ projectId: 'p', trackingStartDate: '2026-12-28', dataDate: '2026-12-28', workDays: [1, 2, 3, 4, 5, 6], holidays: [], rainDays: 0, conditions: {}, openingDate: '2027-10-09' });
    db.sitePlanActivity.findMany.mockResolvedValue([]);
    db.sitePlanLink.findMany.mockResolvedValue([]);
    await expect(startTracking('p', 'u')).rejects.toMatchObject({ code: 'ALREADY_TRACKING', status: 409 });
  });
  it('reset needs a typed reason and a started baseline', async () => {
    await expect(resetBaseline('p', 'u', '  ab ')).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    db.sitePlan.findUnique.mockResolvedValue({ projectId: 'p', trackingStartDate: null, dataDate: '2026-12-28', workDays: [1, 2, 3, 4, 5, 6], holidays: [], rainDays: 0, conditions: {}, openingDate: '2027-10-09' });
    db.sitePlanActivity.findMany.mockResolvedValue([]);
    db.sitePlanLink.findMany.mockResolvedValue([]);
    await expect(resetBaseline('p', 'u', 'owner moved the pour')).rejects.toMatchObject({ code: 'NOT_TRACKING' });
  });
});

describe('tabs and roles', () => {
  const base = { status: 'NOT_STARTED', isRecord: false, critical: false, plannedStart: '2026-12-29', plannedFinish: '2026-12-30', forecastStart: '2026-12-29', forecastFinish: '2026-12-31' };
  it('today = planned window covers today or in progress; week = within 6 days; records never listed', () => {
    expect(inTab(base, 'today', '2026-12-29')).toBe(true);
    expect(inTab(base, 'today', '2026-12-28')).toBe(false);
    expect(inTab(base, 'week', '2026-12-28')).toBe(true);
    expect(inTab(base, 'week', '2027-01-10')).toBe(false);
    expect(inTab({ ...base, isRecord: true }, 'today', '2026-12-29')).toBe(false);
    expect(inTab({ ...base, status: 'DONE' }, 'today', '2026-12-29')).toBe(false);
  });
  it('late needs a baseline and a past planned finish', () => {
    expect(inTab(base, 'late', '2026-12-31')).toBe(true);
    expect(inTab({ ...base, plannedFinish: null }, 'late', '2027-02-01')).toBe(false);
    expect(inTab({ ...base, status: 'DONE' }, 'late', '2026-12-31')).toBe(false);
  });
  it('only admins import; heads may correct', () => {
    expect(canAdminSitePlan(UserRole.ADMIN)).toBe(true);
    expect(canAdminSitePlan(UserRole.PROJECT_HEAD)).toBe(false);
    expect(isPlanHead(UserRole.HEAD_OF_CONSTRUCTION)).toBe(true);
    expect(isPlanHead(UserRole.SITE_SUPERVISOR)).toBe(false);
  });
});
