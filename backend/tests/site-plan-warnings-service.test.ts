/* eslint-disable @typescript-eslint/no-explicit-any -- loose in-memory fake of Prisma tables */
/** Warnings service with a fixed clock and an in-memory fake: no duplicates, one red push, auto-close, daily summary once. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, any>;
const S = vi.hoisted(() => ({ plan: null as Row | null, acts: [] as Row[], links: [] as Row[], lines: [] as Row[], reports: [] as Row[], warnings: [] as Row[], events: [] as Row[], notes: [] as Row[], n: 0 }));
const id = () => `w-${++S.n}`;
const ok = (r: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return (v as Row[]).some((w) => ok(r, w));
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(r[k]);
    return v === undefined || r[k] === v;
  });
const db = vi.hoisted(() => ({} as Row));
Object.assign(db, {
  sitePlan: { findUnique: vi.fn(async () => S.plan) },
  sitePlanActivity: { findMany: vi.fn(async () => S.acts), findUnique: vi.fn() },
  sitePlanLink: { findMany: vi.fn(async () => S.links) },
  sitePlanReportLine: { findMany: vi.fn(async () => S.lines) },
  sitePlanReport: { findMany: vi.fn(async () => S.reports) },
  sitePlanCheck: { findMany: vi.fn(async () => [] as Row[]) },
  sitePlanWarning: {
    findMany: vi.fn(async ({ where }: Row = {}) => S.warnings.filter((w) => ok(w, where))),
    count: vi.fn(async ({ where }: Row) => S.warnings.filter((w) => ok(w, where)).length),
    create: vi.fn(async ({ data }: Row) => { if (S.warnings.some((w) => w.projectId === data.projectId && w.dedupeKey === data.dedupeKey)) throw new Error('unique'); const r = { id: id(), status: 'OPEN', pushedRed: false, firstSeenAt: new Date(), ...data }; S.warnings.push(r); return r; }),
    update: vi.fn(async ({ where, data }: Row) => Object.assign(S.warnings.find((w) => w.id === where.id)!, data)),
    updateMany: vi.fn(async ({ where, data }: Row) => { S.warnings.filter((w) => ok(w, where)).forEach((w) => Object.assign(w, data)); return { count: 1 }; }),
  },
  sitePlanEvent: { create: vi.fn(async ({ data }: Row) => { S.events.push(data); return data; }), findFirst: vi.fn(async ({ where }: Row) => S.events.find((e) => ok(e, where)) ?? null) },
  user: { findMany: vi.fn(async () => [{ id: 'sup', role: 'SITE_SUPERVISOR' }, { id: 'head', role: 'PROJECT_HEAD' }, { id: 'acct', role: 'ACCOUNTANT' }]) },
  appNotification: { createMany: vi.fn(async ({ data }: Row) => { S.notes.push(...data); }) },
  $transaction: vi.fn(async (fn: any) => fn(db)),
});
const push = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/services/push.service', () => ({ notifyUsers: push }));

import { refreshWarnings, sendDailySummary, listWarnings } from '../src/services/site-plan-warnings.service';

const act = (key: string, name: string, extra: Row = {}): Row => ({
  id: `a-${key}`, key, code: key, name, floor: 'GF', department: 'Construction & MEP', kind: 'work', isRecord: false, isOpening: false, status: 'NOT_STARTED', critical: false,
  plannedStart: '2026-12-29', plannedFinish: '2026-12-31', forecastStart: '2026-12-29', forecastFinish: '2026-12-31', latestFinish: '2027-02-01', ...extra,
});
const AT = (d: string) => new Date(`${d}Z`);
const MORNING = AT('2027-01-01T05:00:00'); // 10:30 in India, a Friday
const NIGHT = AT('2027-01-01T15:30:00'); // 21:00 in India

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(S, { warnings: [], events: [], notes: [], lines: [], reports: [], n: 0 });
  S.plan = { projectId: 'p', trackingStartDate: '2026-12-28', workDays: [1, 2, 3, 4, 5, 6], holidays: [], openingDate: '2027-10-09' };
  S.acts = [act('POUR', 'GF slab pour', { critical: true }), act('SHT', 'Shuttering', { critical: false, plannedFinish: '2026-12-30' }), act('MS.OPEN', 'Opening', { isOpening: true, kind: 'milestone', forecastFinish: '2027-09-30', plannedFinish: '2027-10-09', plannedStart: '2027-10-09' })];
  S.links = [];
});

describe('refreshWarnings', () => {
  it('creates one warning per item and type, and running it again changes nothing and pushes nothing', async () => {
    const r1 = await refreshWarnings('p', { now: MORNING });
    expect(r1.created).toBeGreaterThan(0);
    const keys = S.warnings.map((w) => w.dedupeKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain('NOT_FINISHED:POUR');
    const pushedAfterFirst = push.mock.calls.length;
    const r2 = await refreshWarnings('p', { now: MORNING });
    expect(r2).toMatchObject({ created: 0, updated: 0, closed: 0, pushed: 0 });
    expect(S.warnings.length).toBe(keys.length);
    expect(push.mock.calls.length).toBe(pushedAfterFirst);
  });

  it('a new red warning is pushed once (to heads and admins only: supervisors are not shown the plan, and the accountant is not told)', async () => {
    await refreshWarnings('p', { now: MORNING });
    const red = S.warnings.find((w) => w.dedupeKey === 'NOT_FINISHED:POUR')!;
    expect(red).toMatchObject({ level: 'RED', pushedRed: true, audience: 'SITE' });
    expect(push).toHaveBeenCalledTimes(1);
    const ids = (push.mock.calls[0] as any[])[0] as string[];
    expect(ids.sort()).toEqual(['head']);
    // amber ones are not pushed
    expect(S.warnings.find((w) => w.dedupeKey === 'NOT_FINISHED:SHT')).toMatchObject({ level: 'AMBER', pushedRed: false });
  });

  it('closes by itself when the item is done', async () => {
    await refreshWarnings('p', { now: MORNING });
    S.acts[0].status = 'DONE';
    const r = await refreshWarnings('p', { now: MORNING });
    expect(r.closed).toBe(2); // not finished, and not started (it was critical)
    expect(S.warnings.find((w) => w.dedupeKey === 'NOT_FINISHED:POUR')).toMatchObject({ status: 'CLOSED', closeNote: 'fixed' });
    expect(S.warnings.filter((w) => w.status === 'OPEN' && w.activityKey === 'POUR')).toEqual([]);
  });

  it('the opening at risk is red and goes to heads only', async () => {
    S.acts[2].forecastFinish = '2027-10-14';
    await refreshWarnings('p', { now: MORNING });
    const w = S.warnings.find((x) => x.type === 'OPENING_AT_RISK')!;
    expect(w).toMatchObject({ level: 'RED', audience: 'HEADS' });
    const call = (push.mock.calls as any[]).find((c) => c[1].title === 'Opening at risk')!;
    expect((call[0] as string[]).sort()).toEqual(['head']);
  });

  it('does nothing before Start tracking, and nothing without a plan', async () => {
    S.plan!.trackingStartDate = null;
    S.acts[2].forecastFinish = '2027-09-30';
    expect((await refreshWarnings('p', { now: MORNING })).open).toBe(0);
    S.plan = null;
    expect((await refreshWarnings('p', { now: MORNING })).open).toBe(0);
  });

  it('no entry after 20:00 when site work was planned and nobody reported', async () => {
    S.acts[1] = act('SHT', 'Shuttering', { status: 'IN_PROGRESS', plannedFinish: '2027-01-20' });
    await refreshWarnings('p', { now: NIGHT });
    expect(S.warnings.map((w) => w.dedupeKey)).toContain('NO_ENTRY:2027-01-01');
    S.reports = [{ reportDate: '2027-01-01' }];
    await refreshWarnings('p', { now: NIGHT });
    expect(S.warnings.find((w) => w.dedupeKey === 'NO_ENTRY:2027-01-01')).toMatchObject({ status: 'CLOSED', closeNote: 'entry made' });
  });
});

describe('daily summary and lists', () => {
  it('goes out once after 20:00 India time, not before, never twice for the same day', async () => {
    await refreshWarnings('p', { now: MORNING });
    push.mockClear();
    expect(await sendDailySummary('p', MORNING)).toBe(false);
    expect(push).not.toHaveBeenCalled();
    expect(await sendDailySummary('p', NIGHT)).toBe(true);
    const sent = push.mock.calls.length;
    expect(sent).toBeGreaterThan(0);
    expect(await sendDailySummary('p', NIGHT)).toBe(false);
    expect(push.mock.calls.length).toBe(sent);
  });

  it('a supervisor sees site warnings only; a head sees all, red first', async () => {
    S.acts[2].forecastFinish = '2027-10-14';
    S.acts.push(act('LIC', 'Licence', { department: 'Approvals & Licences', plannedFinish: '2026-12-30' }));
    await refreshWarnings('p', { now: MORNING });
    db.sitePlanActivity.findMany.mockImplementation(async () => S.acts);
    const sup = await listWarnings('p', 'SITE_SUPERVISOR');
    expect(sup.every((w) => w.type !== 'OPENING_AT_RISK' && w.item?.key !== 'LIC')).toBe(true);
    const head = await listWarnings('p', 'PROJECT_HEAD');
    expect(head.some((w) => w.type === 'OPENING_AT_RISK')).toBe(true);
    expect(head[0].level).toBe('RED');
  });
});
