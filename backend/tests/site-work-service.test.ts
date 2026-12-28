/* eslint-disable @typescript-eslint/no-explicit-any -- loose in-memory fake of Prisma tables */
/** Today's work service with an in-memory fake of the tables: raw words first, apply, undo, answer, retry safety. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, any>;
const store = vi.hoisted(() => ({ activities: [] as Row[], links: [] as Row[], tasks: [] as Row[], events: [] as Row[], reports: [] as Row[], lines: [] as Row[], plan: null as Row | null, n: 0 }));
const id = () => `id-${++store.n}`;
const match = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => (v && typeof v === 'object' && 'in' in v ? v.in.includes(row[k]) : v && typeof v === 'object' && 'not' in v ? row[k] !== v.not : v === undefined ? true : row[k] === v));
const table = (rows: () => Row[], defaults: () => Row = () => ({})) => ({
  findMany: vi.fn(async ({ where, take }: Row = {}) => rows().filter((r) => match(r, where)).slice(0, take ?? 1000)),
  findFirst: vi.fn(async ({ where }: Row = {}) => rows().find((r) => match(r, where)) ?? null),
  findUnique: vi.fn(async ({ where }: Row) => {
    const w = where.projectId_key ? { projectId: where.projectId_key.projectId, key: where.projectId_key.key } : where;
    return rows().find((r) => match(r, w)) ?? null;
  }),
  create: vi.fn(async ({ data }: Row) => { const r = { id: id(), createdAt: new Date(), ...defaults(), ...data }; rows().push(r); return r; }),
  update: vi.fn(async ({ where, data }: Row) => { const r = rows().find((x) => x.id === where.id)!; Object.assign(r, data); return r; }),
});
const db = vi.hoisted(() => ({} as Row));
Object.assign(db, {
  sitePlan: { findUnique: vi.fn(async () => store.plan), update: vi.fn() },
  sitePlanActivity: table(() => store.activities),
  sitePlanLink: { findMany: vi.fn(async () => store.links) },
  workTask: table(() => store.tasks),
  sitePlanEvent: table(() => store.events),
  sitePlanReport: { ...table(() => store.reports), findMany: vi.fn(async ({ where }: Row = {}) => store.reports.filter((r) => match(r, where)).map((r) => ({ ...r, lines: store.lines.filter((l) => l.reportId === r.id) }))), findFirst: vi.fn(async ({ where }: Row) => { const r = store.reports.find((x) => match(x, where)); return r ? { ...r, lines: store.lines.filter((l) => l.reportId === r.id) } : null; }) },
  sitePlanReportLine: { ...table(() => store.lines), findFirst: vi.fn(async ({ where }: Row) => { const l = store.lines.find((x) => match(x, where)); return l ? { ...l, report: store.reports.find((r) => r.id === l.reportId) } : null; }) },
  user: { findMany: vi.fn(async () => [{ id: 'u-sup', name: 'Ravi' }]) },
  $transaction: vi.fn(async (fn: any) => (typeof fn === 'function' ? fn(db) : Promise.all(fn))),
});
vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));
// Warnings have their own test; here the plan is recalculated and nothing else.
vi.mock('../src/services/site-plan-warnings.service', async () => {
  const plan = await import('../src/services/site-plan.service');
  return { recalcAndWarn: async (projectId: string, now?: Date) => { await plan.recalculate(projectId, { now }); } };
});

import { UserRole, type ModelEntry } from '@hospital-erp/shared';
import { submitReport, submitTaps, answerLine, undoLine, setDaysLeft } from '../src/services/site-work.service';

const NOW = new Date('2026-12-28T06:00:00Z'); // 11:30 in India, 28 Dec
const sup = { id: 'u-sup', role: UserRole.SITE_SUPERVISOR, extraPermissions: [] as string[] };
const head = { id: 'u-head', role: UserRole.PROJECT_HEAD, extraPermissions: [] as string[] };

const act = (key: string, name: string, extra: Row = {}): Row => ({
  id: `a-${key}`, projectId: 'p', key, code: key, name, floor: 'GF', department: 'Construction & MEP', kind: 'work', isRecord: false, status: 'NOT_STARTED', durationDays: 2, remainingDays: null, percent: null,
  actualStart: null, actualFinish: null, plannedStart: null, plannedFinish: null, forecastStart: '2026-12-29', forecastFinish: '2026-12-30', latestFinish: '2027-01-10', floatDays: 3, critical: false, ...extra,
});

beforeEach(() => {
  Object.assign(store, { tasks: [], events: [], reports: [], lines: [], n: 0 });
  store.plan = { projectId: 'p', openingDate: '2027-10-09', dataDate: '2026-12-28', workDays: [1, 2, 3, 4, 5, 6], holidays: [], rainDays: 0, conditions: {} };
  store.activities = [
    act('C.L1.RBR', 'Ground floor slab: reinforcement', { status: 'IN_PROGRESS', actualStart: '2026-12-26' }),
    act('C.L1.SHT', 'Ground floor slab: shuttering', { status: 'IN_PROGRESS', actualStart: '2026-12-24' }),
    act('C.L1.PCK', 'Ground floor slab: pour checklist'),
    act('C.L1.POUR', 'Ground floor slab: pour'),
    act('MS.OPEN', 'Opening', { kind: 'milestone', isOpening: true }),
  ];
  store.links = [
    { predKey: 'C.L1.SHT', succKey: 'C.L1.RBR', type: 'FS', lag: 0 },
    { predKey: 'C.L1.RBR', succKey: 'C.L1.PCK', type: 'FS', lag: 0 },
    { predKey: 'C.L1.PCK', succKey: 'C.L1.POUR', type: 'FS', lag: 0 },
    { predKey: 'C.L1.POUR', succKey: 'MS.OPEN', type: 'FS', lag: 0 },
  ];
  vi.clearAllMocks();
});

const model = (entries: Partial<ModelEntry>[]) => async () =>
  entries.map((e) => ({ phrase: 'x', key: null, others: [], action: 'DONE', percent: null, reason: null, sure: true, ...e }) as ModelEntry);
const rbr = () => store.activities.find((a) => a.key === 'C.L1.RBR')!;

describe('submitReport', () => {
  it('saves the raw words first, marks done with the report date, creates one SITE_WORK task and a history row with the words', async () => {
    const order: string[] = [];
    db.sitePlanReport.create.mockImplementationOnce(async ({ data }: Row) => { order.push('report'); const r = { id: id(), ...data }; store.reports.push(r); return r; });
    const reader = vi.fn(async () => { order.push('model'); return model([{ phrase: 'GF slab rod work is done', key: 'C.L1.RBR' }])(); });
    const rep = await submitReport('p', sup, { text: 'GF slab rod work is done', reportDate: '2026-12-27' }, { now: NOW, reader });
    expect(order).toEqual(['report', 'model']);
    expect(rbr()).toMatchObject({ status: 'DONE', actualFinish: '2026-12-27', actualStart: '2026-12-26', percent: 100 });
    expect(store.tasks).toHaveLength(1);
    expect(store.tasks[0]).toMatchObject({ type: 'SITE_WORK', status: 'DONE', planActivityId: 'a-C.L1.RBR', projectId: 'p' });
    expect(store.events.find((e) => e.action === 'STATUS')).toMatchObject({ activityKey: 'C.L1.RBR', originalText: 'GF slab rod work is done', byUserId: 'u-sup' });
    expect(rep.lines[0]).toMatchObject({ state: 'APPLIED', canUndo: true });
  });

  it('rejects a date more than 7 days back or in the future, and empty text, before saving anything', async () => {
    await expect(submitReport('p', sup, { text: 'x', reportDate: '2026-12-10' }, { now: NOW })).rejects.toMatchObject({ code: 'BAD_DATE' });
    await expect(submitReport('p', sup, { text: 'x', reportDate: '2026-12-29' }, { now: NOW })).rejects.toMatchObject({ code: 'BAD_DATE' });
    await expect(submitReport('p', sup, { text: '   ' }, { now: NOW })).rejects.toMatchObject({ code: 'EMPTY' });
    expect(store.reports).toHaveLength(0);
  });

  it('AI failing: the words are kept, the shortlist is offered as buttons, nothing is marked', async () => {
    const reader = vi.fn(async () => { throw new Error('boom'); });
    const rep = await submitReport('p', sup, { text: 'rod work done' }, { now: NOW, reader });
    expect(store.reports[0]).toMatchObject({ rawText: 'rod work done', ai: 'FAILED' });
    expect(rep.lines[0]).toMatchObject({ state: 'ASKING', askKind: 'CHOOSE', note: 'ai_off', action: 'DONE' });
    expect(rep.lines[0].choices.length).toBeGreaterThan(0);
    expect(rbr().status).toBe('IN_PROGRESS');
    expect(store.tasks).toHaveLength(0);
  });

  it('an unmatched entry is saved as other work; a plan for later marks nothing', async () => {
    const r1 = await submitReport('p', sup, { text: '3 lorry of sand came' }, { now: NOW, reader: model([{ phrase: '3 lorry of sand came', action: 'PROGRESS', sure: false }]) });
    expect(r1.lines[0].state).toBe('OTHER');
    const r2 = await submitReport('p', sup, { text: 'tomorrow we shall pour the slab' }, { now: NOW, reader: model([{ phrase: 'tomorrow we shall pour the slab', key: 'C.L1.POUR', action: 'PLAN' }]) });
    expect(r2.lines[0].state).toBe('PLAN');
    expect(store.activities.find((a) => a.key === 'C.L1.POUR')!.status).toBe('NOT_STARTED');
  });

  it('not done: nothing changes in the plan, the reason is kept, a task for the day is still written', async () => {
    const rep = await submitReport('p', sup, { text: 'slab concrete not done, pump did not come' }, { now: NOW, reader: model([{ phrase: 'slab concrete not done, pump did not come', key: 'C.L1.POUR', action: 'NOT_DONE', reason: 'pump did not come' }]) });
    expect(rep.lines[0]).toMatchObject({ state: 'APPLIED', action: 'NOT_DONE', reason: 'pump did not come' });
    expect(store.activities.find((a) => a.key === 'C.L1.POUR')!.status).toBe('NOT_STARTED');
    expect(store.events.find((e) => e.action === 'NOT_DONE')).toMatchObject({ reason: 'pump did not come' });
  });
});

describe('asking, reasons, days left and undo', () => {
  it('a pour before its checklist asks; the answer needs a short reason and then goes through, with the reason recorded', async () => {
    const rep = await submitReport('p', sup, { text: 'GF slab concrete is done' }, { now: NOW, reader: model([{ phrase: 'GF slab concrete is done', key: 'C.L1.POUR' }]) });
    const line = rep.lines[0];
    expect(line).toMatchObject({ state: 'ASKING', askKind: 'WARN' });
    expect(line.waiting.map((w: Row) => w.key)).toContain('C.L1.PCK');
    await expect(answerLine('p', sup, line.id, { key: 'C.L1.POUR' }, { now: NOW })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    expect(store.activities.find((a) => a.key === 'C.L1.POUR')!.status).toBe('NOT_STARTED');
    const done = await answerLine('p', sup, line.id, { key: 'C.L1.POUR', reason: 'checklist signed on paper' }, { now: NOW });
    expect(done.lines[0]).toMatchObject({ state: 'APPLIED', warnReason: 'checklist signed on paper' });
    expect(store.activities.find((a) => a.key === 'C.L1.POUR')).toMatchObject({ status: 'DONE', actualFinish: '2026-12-28' });
  });

  it('"None of these" saves the words as other work and marks nothing', async () => {
    const rep = await submitReport('p', sup, { text: 'GF slab concrete is done' }, { now: NOW, reader: model([{ phrase: 'GF slab concrete is done', key: 'C.L1.POUR' }]) });
    const out = await answerLine('p', sup, rep.lines[0].id, { key: null }, { now: NOW });
    expect(out.lines[0].state).toBe('OTHER');
    expect(store.activities.find((a) => a.key === 'C.L1.POUR')!.status).toBe('NOT_STARTED');
  });

  it('a button that was not offered is refused', async () => {
    const rep = await submitReport('p', sup, { text: 'GF slab concrete is done' }, { now: NOW, reader: model([{ phrase: 'GF slab concrete is done', key: 'C.L1.POUR' }]) });
    await expect(answerLine('p', sup, rep.lines[0].id, { key: 'C.L1.SHT', reason: 'ok ok' }, { now: NOW })).rejects.toMatchObject({ code: 'NOT_OFFERED' });
  });

  it('part done stays in progress with the percent; "how many more days" becomes the remaining days', async () => {
    const rep = await submitReport('p', sup, { text: 'rod work half' }, { now: NOW, reader: model([{ phrase: 'GF slab rod work half', key: 'C.L1.RBR', action: 'PROGRESS', percent: 50 }]) });
    expect(rbr()).toMatchObject({ status: 'IN_PROGRESS', percent: 50 });
    const out = await setDaysLeft('p', sup, rep.lines[0].id, 2, { now: NOW });
    expect(rbr().remainingDays).toBe(2);
    expect(out.lines[0].daysLeft).toBe(2);
    await expect(setDaysLeft('p', sup, rep.lines[0].id, 0)).rejects.toMatchObject({ code: 'BAD_DAYS' });
  });

  it('undo restores status, percent and dates, and removes the task it created', async () => {
    const before = { ...rbr() };
    const rep = await submitReport('p', sup, { text: 'GF slab rod work is done' }, { now: NOW, reader: model([{ phrase: 'GF slab rod work is done', key: 'C.L1.RBR' }]) });
    expect(rbr().status).toBe('DONE');
    const out = await undoLine('p', sup, rep.lines[0].id, { now: NOW });
    expect(rbr()).toMatchObject({ status: before.status, actualFinish: before.actualFinish, actualStart: before.actualStart, percent: before.percent });
    expect(store.tasks[0]).toMatchObject({ status: 'CANCELLED' });
    expect(store.tasks[0].deletedAt).toBeTruthy();
    expect(out.lines[0].state).toBe('UNDONE');
    expect(store.events.map((e) => e.action)).toContain('UNDO');
  });

  it('undo is refused when the item changed since, unless a head does it', async () => {
    const rep = await submitReport('p', sup, { text: 'GF slab rod work is done' }, { now: NOW, reader: model([{ phrase: 'GF slab rod work is done', key: 'C.L1.RBR' }]) });
    rbr().actualFinish = '2026-12-20';
    await expect(undoLine('p', sup, rep.lines[0].id, { now: NOW })).rejects.toMatchObject({ code: 'CHANGED_SINCE' });
    await expect(undoLine('p', head, rep.lines[0].id, { now: NOW })).resolves.toBeTruthy();
  });

  it("someone else's entry is not theirs to answer", async () => {
    const rep = await submitReport('p', sup, { text: 'GF slab concrete is done' }, { now: NOW, reader: model([{ phrase: 'GF slab concrete is done', key: 'C.L1.POUR' }]) });
    await expect(answerLine('p', { ...sup, id: 'someone-else' }, rep.lines[0].id, { key: null })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('planned-today taps', () => {
  it('Done / Part done / Not done apply without the model; a tap on an out-of-order item still asks for a reason', async () => {
    const rep = await submitTaps('p', sup, { taps: [{ key: 'C.L1.RBR', result: 'PART', percent: 60 }, { key: 'C.L1.POUR', result: 'DONE' }] }, { now: NOW });
    expect(store.reports[0]).toMatchObject({ source: 'TAPS', ai: 'NONE' });
    expect(rbr()).toMatchObject({ status: 'IN_PROGRESS', percent: 60 });
    expect(rep.lines[1]).toMatchObject({ state: 'ASKING', askKind: 'WARN' });
    expect(store.activities.find((a) => a.key === 'C.L1.POUR')!.status).toBe('NOT_STARTED');
  });
});
