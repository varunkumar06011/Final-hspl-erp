/**
 * Site plan engine. The first block uses a small invented plan. The second runs the real programme when the
 * private context pack is on disk (plan-context/ is git-ignored); without it that block is skipped.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  computePlan,
  scheduleFromFile,
  validatePlanFile,
  effectiveDataDate,
  todayIST,
  type EngineActivityRow,
  type EngineLinkRow,
  type PlanFile,
} from '@hospital-erp/shared';

const cfg = { openingDate: '2027-02-27', dataDate: '2027-01-04', workDays: [1, 2, 3, 4, 5, 6], holidays: [] as string[], rainDays: 0 };
const act = (key: string, durationDays: number, extra: Partial<EngineActivityRow> = {}): EngineActivityRow => ({ key, durationDays, status: 'NOT_STARTED', ...extra });
const link = (predKey: string, succKey: string, type = 'FS', lag = 0): EngineLinkRow => ({ predKey, succKey, type, lag });

describe('site plan engine (invented fixture)', () => {
  const acts = [act('A', 3), act('B', 2), act('C', 0), act('OPEN', 0, { isOpening: true })];
  const links = [link('A', 'B'), link('B', 'C'), link('C', 'OPEN')];

  it('forward pass: FS starts the next working day, milestones take no time', () => {
    const res = computePlan(acts, links, cfg);
    if ('cycle' in res) throw new Error('cycle');
    expect(res.rows.get('A')).toMatchObject({ forecastStart: '2027-01-04', forecastFinish: '2027-01-06' });
    expect(res.rows.get('B')).toMatchObject({ forecastStart: '2027-01-07', forecastFinish: '2027-01-08' });
    expect(res.rows.get('C')).toMatchObject({ forecastStart: '2027-01-08', forecastFinish: '2027-01-08' });
    expect(res.opening.early).toBe('2027-01-08');
  });

  it('skips Sundays and holidays', () => {
    const res = computePlan([act('A', 3), act('OPEN', 0, { isOpening: true })], [link('A', 'OPEN')], { ...cfg, dataDate: '2027-01-08', holidays: ['2027-01-11'] });
    if ('cycle' in res) throw new Error('cycle');
    // Fri 8, Sat 9, (Sun 10, holiday Mon 11) Tue 12
    expect(res.rows.get('A')?.forecastFinish).toBe('2027-01-12');
  });

  it('float and critical: a long path is critical, a short side path has float', () => {
    const res = computePlan([act('A', 5), act('S', 1), act('OPEN', 0, { isOpening: true })], [link('A', 'OPEN'), link('S', 'OPEN')], { ...cfg, openingDate: '2027-01-09' });
    if ('cycle' in res) throw new Error('cycle');
    expect(res.rows.get('A')?.critical).toBe(true);
    expect(res.rows.get('S')?.floatDays).toBeGreaterThan(res.rows.get('A')?.floatDays as number);
    expect(res.rows.get('S')?.critical).toBe(false);
  });

  it('done work is fixed at its actual dates; in progress uses the days left', () => {
    const res = computePlan(
      [act('A', 4, { status: 'DONE', actualStart: '2027-01-04', actualFinish: '2027-01-05' }), act('B', 4, { status: 'IN_PROGRESS', remainingDays: 2, actualStart: '2027-01-04' }), act('C', 1), act('OPEN', 0, { isOpening: true })],
      [link('A', 'C'), link('B', 'C'), link('C', 'OPEN')],
      cfg,
    );
    if ('cycle' in res) throw new Error('cycle');
    expect(res.rows.get('A')).toMatchObject({ forecastStart: '2027-01-04', forecastFinish: '2027-01-05' });
    expect(res.rows.get('B')?.forecastFinish).toBe('2027-01-05');
    expect(res.rows.get('C')?.forecastStart).toBe('2027-01-06');
  });

  it('reports a cycle instead of looping', () => {
    const res = computePlan([act('A', 1), act('B', 1)], [link('A', 'B'), link('B', 'A')], cfg);
    expect('cycle' in res).toBe(true);
  });

  it('the data date is today (India) or the stored date, whichever is later', () => {
    expect(effectiveDataDate('2026-12-28', '2026-12-27')).toBe('2026-12-28');
    expect(effectiveDataDate('2026-12-28', '2027-01-02')).toBe('2027-01-02');
    // 20:00 UTC on 31 Dec is already 1 Jan in India
    expect(todayIST(new Date('2026-12-31T20:00:00Z'))).toBe('2027-01-01');
  });

  it('validatePlanFile: duplicate key, missing link target, loop', () => {
    const base = (): PlanFile => ({
      meta: { opening_date: '2027-10-09', snapshot_date: '2026-12-28' },
      activities: ['A', 'B', 'OPEN'].map((key) => ({ key, code: key, name: key, department: 'Construction', category: null, category_code: null, position: 1, floor: null, area: null, kind: 'work', is_record: false, duration_days: 1, status: 'NOT_STARTED' as const, confirm_on_site: false, owner: null, is_estimate: false, priority: null, snet: null, feeds_opening: true, condition_key: null, is_opening: key === 'OPEN', block: null, note: null, preds: [] })),
    });
    expect(validatePlanFile(base()).ok).toBe(true);
    const dup = base();
    dup.activities[1].key = 'A';
    expect(validatePlanFile(dup).errors.join(' ')).toMatch(/twice/);
    const missing = base();
    missing.activities[1].preds = [{ key: 'ZZ', type: 'FS', lag: 0 }];
    expect(validatePlanFile(missing).errors.join(' ')).toMatch(/ZZ/);
    const loop = base();
    loop.activities[0].preds = [{ key: 'B', type: 'FS', lag: 0 }];
    loop.activities[1].preds = [{ key: 'A', type: 'FS', lag: 0 }];
    expect(validatePlanFile(loop).errors.join(' ')).toMatch(/loop/);
  });
});

const packDir = path.resolve(__dirname, '../../plan-context/data');
const havePack = fs.existsSync(path.join(packDir, 'plan.json')) && fs.existsSync(path.join(packDir, 'golden_dates.json'));

describe.skipIf(!havePack)('site plan engine against the real programme (private pack)', () => {
  const plan = (havePack ? JSON.parse(fs.readFileSync(path.join(packDir, 'plan.json'), 'utf8')) : null) as PlanFile;
  const golden = (havePack ? JSON.parse(fs.readFileSync(path.join(packDir, 'golden_dates.json'), 'utf8')) : null) as {
    data_date: string;
    expected: { early_opening: string; opening_float_working_days: number; critical_count: number; activities: number; links: number };
    activities: Record<string, [string, string, string, string, number, boolean]>;
  };

  it('validates: 775 activities, 1,534 links', () => {
    const v = validatePlanFile(plan);
    expect(v.errors).toEqual([]);
    expect(v.counts.activities).toBe(golden.expected.activities);
    expect(v.counts.links).toBe(golden.expected.links);
  });

  it('matches every golden date, float and critical flag exactly', () => {
    const res = scheduleFromFile(plan, golden.data_date);
    if ('cycle' in res) throw new Error('cycle');
    expect(res.opening.early).toBe(golden.expected.early_opening);
    expect(res.opening.float).toBe(golden.expected.opening_float_working_days);
    const wrong: string[] = [];
    for (const [key, [es, ef, ls, lf, fl, crit]] of Object.entries(golden.activities)) {
      const r = res.rows.get(key);
      const got = r && [r.forecastStart, r.forecastFinish, r.latestStart, r.latestFinish, r.floatDays, r.critical];
      if (JSON.stringify(got) !== JSON.stringify([es, ef, ls, lf, fl, crit])) wrong.push(`${key}: want ${[es, ef, ls, lf, fl, crit]} got ${got}`);
    }
    expect(wrong).toEqual([]);
    expect([...res.rows.values()].filter((r) => r.critical).length).toBe(golden.expected.critical_count);
  });
});
