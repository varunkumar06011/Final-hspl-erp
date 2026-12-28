/** Warnings: every row of the table with a fixed clock, no duplicates, auto-close, holidays and Sundays, record rows. */
import { describe, it, expect } from 'vitest';
import { evaluateWarnings, reconcile, summaryLine, type LastLine, type StoredWarning, type WarnInput, type WarnItem } from '@hospital-erp/shared';

const base = (key: string, name: string, extra: Partial<WarnItem> = {}): WarnItem => ({
  key, code: key, name, floor: 'GF', department: 'Construction & MEP', kind: 'work', status: 'NOT_STARTED', isRecord: false, critical: false,
  plannedStart: '2026-12-29', plannedFinish: '2026-12-31', forecastStart: '2026-12-29', forecastFinish: '2026-12-31', latestFinish: '2027-01-20', ...extra,
});
const input = (items: WarnItem[], extra: Partial<WarnInput> = {}): WarnInput => ({
  today: '2027-01-01', hour: 10, trackingStart: '2026-12-28', workDays: [1, 2, 3, 4, 5, 6], holidays: [], openingDate: '2027-10-09', forecastOpening: '2027-09-30',
  items, links: [], lastLines: new Map<string, LastLine>(), reportedMoves: new Map(), reportDates: new Set<string>(), ...extra,
});
const types = (i: WarnInput) => evaluateWarnings(i).desired.map((d) => `${d.type}:${d.activityKey ?? '-'}:${d.level}`).sort();

describe('each row of the table', () => {
  it('Not finished: after the planned finish and not done. Amber normally, red when critical or past the latest finish', () => {
    expect(types(input([base('POUR', 'GF slab pour')]))).toEqual(['NOT_FINISHED:POUR:AMBER']);
    expect(types(input([base('POUR', 'GF slab pour', { critical: true })]))).toContain('NOT_FINISHED:POUR:RED');
    expect(types(input([base('POUR', 'GF slab pour', { latestFinish: '2026-12-31' })]))).toContain('NOT_FINISHED:POUR:RED');
    // the exact words
    const m = evaluateWarnings(input([base('POUR', 'GF slab pour')])).desired[0];
    expect(m.message).toBe('GF slab pour not done. Planned 31 Dec. 1 day late.');
    // not late yet, or done: nothing
    expect(types(input([base('POUR', 'x')], { today: '2026-12-31' }))).toEqual([]);
    expect(types(input([base('POUR', 'x', { status: 'DONE' })]))).toEqual([]);
  });

  it('Reported not done: site says not done or blocked for an item due today or earlier, with their reason', () => {
    const last = new Map<string, LastLine>([['POUR', { action: 'NOT_DONE', reason: 'pump did not come', reportDate: '2026-12-31', warnReason: null }]]);
    const dueToday = base('POUR', 'GF slab pour', { plannedFinish: '2027-01-01', latestFinish: '2027-01-20' });
    const ev = evaluateWarnings(input([dueToday], { lastLines: last })).desired;
    expect(ev.map((d) => d.type)).toEqual(['REPORTED_NOT_DONE']);
    expect(ev[0].message).toContain('Reason: pump did not come.');
    // not due yet: no warning
    expect(types(input([base('POUR', 'x', { plannedFinish: '2027-01-05' })], { lastLines: last }))).toEqual([]);
    // blocked works the same
    const blocked = new Map(last).set('POUR', { action: 'BLOCKED', reason: 'rain', reportDate: '2027-01-01', warnReason: null });
    expect(evaluateWarnings(input([dueToday], { lastLines: blocked })).desired[0].message).toContain('blocked');
  });

  it('Not started: a critical item after its planned start is amber', () => {
    expect(types(input([base('COL', 'Columns', { critical: true, plannedStart: '2026-12-30', plannedFinish: '2027-01-10' })]))).toEqual(['NOT_STARTED:COL:AMBER']);
    expect(types(input([base('COL', 'Columns', { critical: false, plannedStart: '2026-12-30', plannedFinish: '2027-01-10' })]))).toEqual([]);
    expect(types(input([base('COL', 'Columns', { critical: true, status: 'IN_PROGRESS', plannedStart: '2026-12-30', plannedFinish: '2027-01-10' })]))).toEqual([]);
  });

  it('No entry: a working day, 20:00 or later, site work planned, no report', () => {
    const planned = base('RBR', 'Rod work', { status: 'IN_PROGRESS', plannedStart: '2026-12-30', plannedFinish: '2027-01-10' });
    expect(types(input([planned], { hour: 20 }))).toEqual(['NO_ENTRY:-:AMBER']);
    expect(types(input([planned], { hour: 19 }))).toEqual([]);
    expect(types(input([planned], { hour: 21, reportDates: new Set(['2027-01-01']) }))).toEqual([]);
    expect(types(input([base('HR', 'Doctors', { department: 'HR & Doctors', plannedStart: '2026-12-30', plannedFinish: '2027-01-10' })], { hour: 21 }))).toEqual([]);
  });

  it('Out of order: started or finished while what it waits for has not happened; red for a pour, else amber', () => {
    const items = [base('PCK', 'Pour checklist', { plannedFinish: '2027-02-01' }), base('POUR', 'GF slab pour', { status: 'DONE', plannedFinish: '2027-02-01' }), base('COL', 'Columns', { status: 'IN_PROGRESS', plannedFinish: '2027-02-01' }), base('DEP', 'Footing', { plannedFinish: '2027-02-01' })];
    const links = [{ predKey: 'PCK', succKey: 'POUR', type: 'FS' }, { predKey: 'DEP', succKey: 'COL', type: 'FS' }];
    const moves = new Map<string, 'STARTED' | 'PROGRESS' | 'DONE'>([['POUR', 'DONE'], ['COL', 'STARTED']]);
    expect(types(input(items, { links, reportedMoves: moves }))).toEqual(['OUT_OF_ORDER:COL:AMBER', 'OUT_OF_ORDER:POUR:RED']);
    const warn = evaluateWarnings(input(items, { links, reportedMoves: moves })).desired.find((d) => d.activityKey === 'POUR')!;
    expect(warn.message).toBe('GF slab pour was finished while it still waits for: Pour checklist.');
  });

  it('Check open: a gated item reported done while its check is open, with the "if missed" text', () => {
    const items = [base('POUR', 'GF slab pour', { status: 'DONE', plannedFinish: '2027-02-01' })];
    const moves = new Map<string, 'STARTED' | 'PROGRESS' | 'DONE'>([['POUR', 'DONE']]);
    const checks = [{ gateKey: 'POUR', title: 'Sleeves through beams checked', ifMissed: 'Holes drilled later cut the bars', impact: 'cannot_fix' }];
    const d = evaluateWarnings(input(items, { reportedMoves: moves, openChecks: checks })).desired;
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ type: 'CHECK_OPEN', level: 'RED' });
    expect(d[0].message).toContain('If missed: Holes drilled later cut the bars.');
    expect(evaluateWarnings(input(items, { reportedMoves: moves, openChecks: [{ ...checks[0], impact: 'delay' }] })).desired[0].level).toBe('AMBER');
    // closed once the check is complete (no open checks), or the item is not reported done
    expect(evaluateWarnings(input(items, { reportedMoves: moves, openChecks: [] })).desired).toEqual([]);
    expect(evaluateWarnings(input(items, { openChecks: checks })).desired).toEqual([]);
  });

  it('Opening at risk: forecast after the opening date is red, with or without a baseline', () => {
    const d = evaluateWarnings(input([], { forecastOpening: '2027-10-14', trackingStart: null })).desired;
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ type: 'OPENING_AT_RISK', level: 'RED', audience: 'HEADS' });
    expect(d[0].message).toContain('4 working days'); // Sat 9 Oct is the opening; Mon to Thu = 4
    expect(types(input([], { forecastOpening: '2027-10-09' }))).toEqual([]);
  });
});

describe('who and when', () => {
  it('nothing is compared before Start tracking', () => {
    expect(types(input([base('POUR', 'x')], { trackingStart: null }))).toEqual([]);
  });
  it('never on record rows, Sundays or holidays', () => {
    expect(types(input([base('REC', 'Cement PO placed', { isRecord: true })]))).toEqual([]);
    expect(types(input([base('POUR', 'x')], { today: '2027-01-03' }))).toEqual([]); // a Sunday
    expect(types(input([base('POUR', 'x')], { today: '2027-01-02', holidays: ['2027-01-02'] }))).toEqual([]);
    expect(evaluateWarnings(input([base('POUR', 'x')], { today: '2027-01-03' })).evaluated.has('NOT_FINISHED')).toBe(false);
  });
  it('site items go to supervisors and heads, office items to heads only', () => {
    const ev = evaluateWarnings(input([base('A', 'Site item'), base('B', 'Licence', { department: 'Approvals & Licences' })])).desired;
    expect(ev.find((d) => d.activityKey === 'A')!.audience).toBe('SITE');
    expect(ev.find((d) => d.activityKey === 'B')!.audience).toBe('HEADS');
  });
});

describe('one open warning per item and type, updated in place, closed by itself', () => {
  const stored = (dedupeKey: string, extra: Partial<StoredWarning> = {}): StoredWarning => ({ id: `id-${dedupeKey}`, dedupeKey, type: dedupeKey.split(':')[0], level: 'AMBER', status: 'OPEN', message: 'old', reason: null, pushedRed: false, ...extra });

  it('a first run creates it; the same run again creates nothing and changes nothing', () => {
    const ev = evaluateWarnings(input([base('POUR', 'GF slab pour')]));
    const first = reconcile([], ev, '2027-01-01', new Set());
    expect(first.create).toHaveLength(1);
    const row = stored('NOT_FINISHED:POUR', { message: ev.desired[0].message, level: ev.desired[0].level });
    const again = reconcile([row], ev, '2027-01-01', new Set());
    expect(again).toMatchObject({ create: [], update: [], close: [] });
  });
  it('the days late change in place (an update, not a second warning)', () => {
    const ev1 = evaluateWarnings(input([base('POUR', 'GF slab pour')], { today: '2027-01-01' }));
    const ev2 = evaluateWarnings(input([base('POUR', 'GF slab pour')], { today: '2027-01-04' }));
    const row = stored('NOT_FINISHED:POUR', { message: ev1.desired[0].message, level: 'AMBER' });
    const r = reconcile([row], ev2, '2027-01-04', new Set());
    expect(r.create).toEqual([]);
    expect(r.update).toHaveLength(1);
    expect(r.update[0].d.message).toContain('3 days late');
  });
  it('closes by itself when fixed, and reopens the same row if it comes back', () => {
    const open = stored('NOT_FINISHED:POUR');
    const fixed = evaluateWarnings(input([base('POUR', 'GF slab pour', { status: 'DONE' })]));
    expect(reconcile([open], fixed, '2027-01-01', new Set()).close).toEqual([{ id: 'id-NOT_FINISHED:POUR', note: 'fixed' }]);
    const back = evaluateWarnings(input([base('POUR', 'GF slab pour')]));
    const r = reconcile([stored('NOT_FINISHED:POUR', { status: 'CLOSED' })], back, '2027-01-01', new Set());
    expect(r.create).toEqual([]);
    expect(r.update[0]).toMatchObject({ reopened: true });
  });
  it('a holiday does not close date-based warnings it cannot judge', () => {
    const ev = evaluateWarnings(input([base('POUR', 'x')], { today: '2027-01-03' }));
    expect(reconcile([stored('NOT_FINISHED:POUR')], ev, '2027-01-03', new Set()).close).toEqual([]);
  });
  it('a late entry for the missed day closes "no entry"; an old one closes after 7 days', () => {
    const ev = evaluateWarnings(input([], { today: '2027-01-05' }));
    const row = stored('NO_ENTRY:2027-01-02');
    expect(reconcile([row], ev, '2027-01-05', new Set(['2027-01-02'])).close[0].note).toBe('entry made');
    expect(reconcile([row], ev, '2027-01-05', new Set()).close).toEqual([]);
    expect(reconcile([row], ev, '2027-01-12', new Set()).close[0].note).toBe('too old to fix');
  });
  it('a red warning is pushed once: never again for the same open warning', () => {
    const items = [base('POUR', 'GF slab pour', { critical: true })];
    const ev = evaluateWarnings(input(items));
    expect(reconcile([], ev, '2027-01-01', new Set()).pushRed).toHaveLength(1);
    const row = stored('NOT_FINISHED:POUR', { level: 'RED', message: ev.desired[0].message, pushedRed: true });
    expect(reconcile([row], ev, '2027-01-01', new Set()).pushRed).toEqual([]);
    // amber that turns red is a new red
    const amber = stored('NOT_FINISHED:POUR', { level: 'AMBER', message: ev.desired[0].message });
    expect(reconcile([amber], ev, '2027-01-01', new Set()).pushRed).toHaveLength(1);
  });
  it('the daily summary is one short line', () => {
    expect(summaryLine([{ level: 'AMBER', message: 'b' }, { level: 'RED', message: 'GF slab pour not done.' }])).toBe('1 red, 1 amber. GF slab pour not done.');
  });
});
