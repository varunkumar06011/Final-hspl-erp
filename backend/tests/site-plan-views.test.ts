/* eslint-disable @typescript-eslint/no-explicit-any -- loose in-memory fake of Prisma tables */
/** Checks (three sign-offs), office dates, the floor grid, connections and blocking answers. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

type Row = Record<string, any>;
const S = vi.hoisted(() => ({ plan: null as Row | null, acts: [] as Row[], links: [] as Row[], checks: [] as Row[], office: [] as Row[], events: [] as Row[] }));
const db = vi.hoisted(() => ({} as Row));
Object.assign(db, {
  sitePlan: { findUnique: vi.fn(async () => S.plan) },
  sitePlanActivity: { findMany: vi.fn(async () => S.acts) },
  sitePlanLink: { findMany: vi.fn(async () => S.links) },
  sitePlanCheck: {
    findMany: vi.fn(async ({ where }: Row = {}) => S.checks.filter((c) => !where?.gateKey || where.gateKey === c.gateKey)),
    findFirst: vi.fn(async ({ where }: Row) => S.checks.find((c) => c.id === where.id) ?? null),
    update: vi.fn(async ({ where, data }: Row) => Object.assign(S.checks.find((c) => c.id === where.id)!, data)),
  },
  sitePlanOfficeItem: {
    findMany: vi.fn(async () => S.office),
    findUnique: vi.fn(async ({ where }: Row) => S.office.find((o) => o.kind === where.projectId_kind_code.kind && o.code === where.projectId_kind_code.code) ?? null),
    update: vi.fn(async ({ where, data }: Row) => Object.assign(S.office.find((o) => o.id === where.id)!, data)),
  },
  sitePlanEvent: { create: vi.fn(async ({ data }: Row) => { S.events.push(data); }) },
  user: { findMany: vi.fn(async () => [{ id: 'u1', name: 'Ravi' }]) },
  $transaction: vi.fn(async (fn: any) => fn(db)),
});
vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));

import { checkComplete, downstream, floorGrid, gridColumn, missingSignOffs, needDates, normalizeOfficeStatus, scheduleFromFile, blockSummaries, UserRole, type PlanFile } from '@hospital-erp/shared';
import { signCheck, listChecks, listOffice, updateOffice, blocking, lateItems, findItems } from '../src/services/site-plan-extras.service';

const NOW = new Date('2027-01-05T06:00:00Z');
const act = (key: string, name: string, extra: Row = {}): Row => ({ id: `a-${key}`, key, code: key, name, floor: 'GF', category: null, kind: 'work', isRecord: false, status: 'NOT_STARTED', critical: false, plannedStart: '2026-12-29', plannedFinish: '2026-12-31', forecastStart: '2026-12-29', forecastFinish: '2026-12-31', latestStart: '2027-01-10', latestFinish: '2027-01-12', ...extra });
const head = { id: 'u1', role: UserRole.PROJECT_HEAD, extraPermissions: [] as string[] };
const sup = { id: 'u2', role: UserRole.SITE_SUPERVISOR, extraPermissions: [] as string[] };

beforeEach(() => {
  vi.clearAllMocks();
  S.events = [];
  S.plan = { projectId: 'p', trackingStartDate: '2026-12-28', config: { checkTemplates: [{ code: '2.1', kind: 'pour_check', if_missed: 'Shafts cut later weaken the slab', impact: 'cannot_fix', authority: null }, { code: '0.1', kind: 'approval', if_missed: 'Stop-work notice', impact: 'licence', authority: 'Municipality' }], floors: [{ code: 'GF', name: 'Ground floor' }, { code: 'F1', name: '1st floor' }], blocks: [{ id: 'B1', department: 'X', name: 'Design', activities: ['A'] }, { id: 'B2', department: 'X', name: 'Slab', activities: ['POUR'] }], blockLinks: [{ from_block: 'B1', to_block: 'B2', links: 3 }] } };
  S.acts = [act('PCK', 'Pour checklist'), act('POUR', 'GF slab pour', { category: 'Structure (cellar and slabs)', critical: true }), act('A', 'Design', { status: 'DONE', department: 'X' }), act('M13', 'Lifts needed', { kind: 'milestone', latestStart: '2027-06-01', forecastStart: '2027-05-20' }), act('M02', 'Permission in hand', { kind: 'gate', latestStart: '2027-02-15', forecastStart: '2027-02-10' })];
  S.links = [{ predKey: 'PCK', succKey: 'POUR', type: 'FS', lag: 0 }, { predKey: 'POUR', succKey: 'A', type: 'FS', lag: 0 }];
  S.checks = [{ id: 'c1', projectId: 'p', key: 'Q010', template: '2.1', floor: 'GF', title: 'Vertical shafts sized and located', gateKey: 'POUR', ownerUsername: null, siteAt: null, mepAt: null, vendorAt: null, doneAt: null, siteBy: null, mepBy: null, vendorBy: null, vendorName: null, doneBy: null }, { id: 'c2', projectId: 'p', key: 'Q001', template: '0.1', floor: null, title: 'Building permission', gateKey: 'M02', ownerUsername: 'kaushal', siteAt: null, mepAt: null, vendorAt: null, doneAt: null }];
  S.office = [
    { id: 'o1', kind: 'APPROVAL', code: '0.1', status: 'NOT_APPLIED', note: null, data: { check: '0.1', title: 'Building permission', authority: 'Municipality', lead_days: 30, gate: 'M02', tasks: ['PCK'] } },
    { id: 'o2', kind: 'LONG_LEAD', code: 'L01', status: 'NOT_ORDERED', note: null, data: { code: 'L01', item: 'Lifts', category: 'Lifts', need_on_milestone: 'M13', lead_weeks: 18 } },
    { id: 'o3', kind: 'DRAWING', code: 'D1', status: 'OPEN', note: null, data: { code: 'D1', title: 'Waste room', must_close_before: 'M02', close_by: '2027-01-01' } },
  ];
});

describe('checks and sign-offs', () => {
  it('a pour checklist is complete only with the site engineer, MEP engineer and OT/ICU vendor', async () => {
    expect(checkComplete('pour_check', { siteAt: 'a', mepAt: 'b', vendorAt: null, doneAt: null })).toBe(false);
    expect(checkComplete('pour_check', { siteAt: 'a', mepAt: 'b', vendorAt: 'c', doneAt: null })).toBe(true);
    expect(checkComplete('site', { siteAt: null, mepAt: null, vendorAt: null, doneAt: 'x' })).toBe(true);
    expect(missingSignOffs({ siteAt: 'a', mepAt: null, vendorAt: null, doneAt: null })).toEqual(['MEP', 'VENDOR']);
    await signCheck('p', sup, 'c1', { who: 'SITE' });
    await signCheck('p', sup, 'c1', { who: 'MEP' });
    let c = (await listChecks('p')).find((x) => x.id === 'c1')!;
    expect(c).toMatchObject({ complete: false, missing: ['VENDOR'], pour: true, ifMissed: 'Shafts cut later weaken the slab' });
    await expect(signCheck('p', sup, 'c1', { who: 'VENDOR' })).rejects.toMatchObject({ code: 'NAME_REQUIRED' });
    await signCheck('p', sup, 'c1', { who: 'VENDOR', name: 'Suresh (OT vendor)' });
    c = (await listChecks('p')).find((x) => x.id === 'c1')!;
    expect(c).toMatchObject({ complete: true, missing: [] });
    expect(c.signOffs.VENDOR?.by).toBe('Suresh (OT vendor)');
    expect(S.events.filter((e) => e.action === 'CHECK')).toHaveLength(3);
  });
  it('a pour check cannot be marked done in one tap; a single check cannot take a role sign-off; only a head takes one back', async () => {
    await expect(signCheck('p', sup, 'c1', { who: 'DONE' })).rejects.toMatchObject({ code: 'NEEDS_SIGNOFFS' });
    await expect(signCheck('p', sup, 'c2', { who: 'SITE' })).rejects.toMatchObject({ code: 'SINGLE' });
    await signCheck('p', sup, 'c2', { who: 'DONE' });
    await expect(signCheck('p', sup, 'c2', { who: 'DONE', undo: true })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await signCheck('p', head, 'c2', { who: 'DONE', undo: true });
    expect((await listChecks('p', { open: true })).map((c) => c.key)).toContain('Q001');
  });
  it('lists the checks of one item with the if-missed text', async () => {
    const list = await listChecks('p', { activityKey: 'POUR' });
    expect(list).toHaveLength(1);
    expect(list[0].ifMissed).toContain('weaken the slab');
  });
});

describe('office items', () => {
  it('apply-by and order-by come from the plan: needed-by minus the lead time', async () => {
    const o = await listOffice('p', NOW);
    const approval = o.find((x) => x.kind === 'APPROVAL')!;
    expect(approval).toMatchObject({ neededBy: '2027-02-15', applyBy: '2027-01-16', overdue: false, gateName: 'Permission in hand' });
    const lead = o.find((x) => x.kind === 'LONG_LEAD')!;
    expect(lead).toMatchObject({ neededBy: '2027-06-01', orderBy: '2027-01-26', leadWeeks: 18 }); // 18 weeks = 126 days before 1 Jun
    const drawing = o.find((x) => x.kind === 'DRAWING')!;
    expect(drawing).toMatchObject({ neededBy: '2027-01-01', overdue: true });
  });
  it('overdue apply-by shows once the date has passed and nothing was applied', () => {
    expect(needDates({ latestStart: '2027-02-15', forecastStart: null }, 30, '2027-01-20', true).overdue).toBe(true);
    expect(needDates({ latestStart: '2027-02-15', forecastStart: null }, 30, '2027-01-20', false).overdue).toBe(false);
  });
  it('heads change the status; a status that does not exist is refused', async () => {
    const out = await updateOffice('p', head, 'APPROVAL', '0.1', { status: 'APPLIED', note: 'filed 4 Jan' });
    expect(out).toMatchObject({ status: 'APPLIED', note: 'filed 4 Jan' });
    await expect(updateOffice('p', head, 'APPROVAL', '0.1', { status: 'SOLD' })).rejects.toMatchObject({ code: 'BAD_STATUS' });
    await expect(updateOffice('p', head, 'APPROVAL', 'nope', { status: 'APPLIED' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(normalizeOfficeStatus('LONG_LEAD', 'not ordered')).toBe('NOT_ORDERED');
    expect(normalizeOfficeStatus('DRAWING', 'open')).toBe('OPEN');
  });
});

describe('what blocks, what is late, connections, floor grid', () => {
  it('"what is blocking" names what it waits for and the open checks, in a few lines', async () => {
    const b = await blocking('p', 'gf slab pour');
    expect(b).toMatchObject({ found: true, key: 'POUR' });
    expect(b.lines.join(' ')).toContain('Pour checklist');
    expect(b.lines.join(' ')).toContain('check open');
    expect(b.lines.length).toBeLessThanOrEqual(6);
    expect((await blocking('p', 'nothing like this xyz')).found).toBe(false);
  });
  it('"what is late" needs a baseline, lists critical first, and is short', async () => {
    const late = await lateItems('p', NOW);
    expect(late.tracking).toBe(true);
    expect(late.lines[0]).toMatch(/late/);
    expect(late.items[0].key).toBe('POUR'); // critical first
    S.plan!.trackingStartDate = null;
    expect((await lateItems('p', NOW)).lines[0]).toMatch(/not started/);
  });
  it('finds an item by code or by its words', async () => {
    expect((await findItems('p', 'POUR'))[0].key).toBe('POUR');
    expect((await findItems('p', 'slab pour'))[0].key).toBe('POUR');
  });
  it('downstream counts everything that waits, directly or not', () => {
    expect([...downstream([{ predKey: 'A', succKey: 'B' }, { predKey: 'B', succKey: 'C' }, { predKey: 'X', succKey: 'Y' }], 'A')].sort()).toEqual(['B', 'C']);
  });
  it('connections: each block shows what it waits for and what it unblocks, with progress', () => {
    const b = blockSummaries(S.plan!.config.blocks, S.plan!.config.blockLinks, (k) => (k === 'A' ? { status: 'DONE', late: false, record: false } : { status: 'NOT_STARTED', late: true, record: false }));
    const slab = b.find((x) => x.id === 'B2')!;
    expect(slab.waitsFor).toEqual([{ id: 'B1', name: 'Design', links: 3, done: 1, total: 1 }]);
    expect(slab.late).toBe(1);
    expect(b.find((x) => x.id === 'B1')!.unblocks[0]).toMatchObject({ id: 'B2', links: 3 });
  });
  it('floor grid counts items per floor and column', () => {
    const g = floorGrid(S.acts as any, ['GF', 'F1'], '2027-01-05');
    expect(g[0].cells.slab.total).toBe(1);
    expect(g[0].cells.slab.late).toBe(1);
    expect(g[1].cells.slab.total).toBe(0);
  });
});

const packDir = path.resolve(__dirname, '../../plan-context/data');
describe.skipIf(!fs.existsSync(path.join(packDir, 'plan.json')))('floor grid on the real programme (private pack)', () => {
  const plan = (fs.existsSync(path.join(packDir, 'plan.json')) ? JSON.parse(fs.readFileSync(path.join(packDir, 'plan.json'), 'utf8')) : null) as PlanFile;
  it('puts the floor work in the five columns', () => {
    const sched = scheduleFromFile(plan, '2026-12-28');
    expect('cycle' in sched).toBe(false);
    const items = plan.activities.map((a) => ({ key: a.key, name: a.name, category: a.category, floor: a.floor, status: a.status, isRecord: a.is_record, critical: false, plannedStart: null, plannedFinish: null, forecastStart: null, forecastFinish: null }));
    const g = floorGrid(items as any, ['CEL', 'GF', 'F1', 'F2', 'F3', 'F4', 'ROOF'], '2026-12-28');
    const f2 = g.find((r) => r.floor === 'F2')!;
    for (const col of ['slab', 'walls', 'services', 'ceiling', 'finishes'] as const) expect(f2.cells[col].total, `F2 ${col}`).toBeGreaterThan(0);
    expect(gridColumn({ key: 'CEIL.F2', name: '2nd floor: false ceiling grid and boards', category: 'Interiors and finishes' })).toBe('ceiling');
    expect(gridColumn({ key: 'C.L3.POUR', name: '2nd floor slab: pour', category: 'Structure (cellar and slabs)' })).toBe('slab');
    expect(gridColumn({ key: 'HVAC.F2', name: '2nd floor: HVAC ducts', category: 'Air conditioning and ventilation (HVAC)' })).toBe('services');
  });
});
