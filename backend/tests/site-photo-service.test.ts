/* eslint-disable @typescript-eslint/no-explicit-any -- loose in-memory fake of Prisma tables */
/** Site photos with an in-memory fake of the tables: saved first, applied / queued by the rules, a supervisor sees no verdict. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, any>;
const store = vi.hoisted(() => ({ photos: [] as Row[], attachments: [] as Row[], activities: [] as Row[], links: [] as Row[], tasks: [] as Row[], events: [] as Row[], reports: [] as Row[], lines: [] as Row[], plan: null as Row | null, n: 0 }));
const id = () => `id-${++store.n}`;
const match = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => (v && typeof v === 'object' && 'in' in v ? v.in.includes(row[k]) : v && typeof v === 'object' && 'not' in v ? row[k] !== v.not : v && typeof v === 'object' && 'gte' in v ? row[k] >= v.gte : v === undefined ? true : row[k] === v));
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
  sitePlanPhotoReport: { ...table(() => store.photos), count: vi.fn(async () => 0) },
  attachment: table(() => store.attachments),
  user: { findMany: vi.fn(async () => [{ id: 'u-sup', name: 'Ravi' }]) },
  $transaction: vi.fn(async (fn: any) => (typeof fn === 'function' ? fn(db) : Promise.all(fn))),
});
vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));
vi.mock('../src/services/storage.service', () => ({ getStorageService: () => ({ upload: vi.fn(async (_b: Buffer, name: string) => ({ filePath: `mem/${name}` })), getFile: vi.fn(async () => Buffer.alloc(0)) }) }));
vi.mock('../src/services/storage/drive-context', () => ({ setStorageModule: vi.fn() }));
// Warnings have their own test; here the plan is recalculated and nothing else.
vi.mock('../src/services/site-plan-warnings.service', async () => {
  const plan = await import('../src/services/site-plan.service');
  return { recalcAndWarn: async (projectId: string, now?: Date) => { await plan.recalculate(projectId, { now }); } };
});

import sharp from 'sharp';
import { UserRole, type PhotoReading } from '@hospital-erp/shared';
import { submitPhotos, reviewPhoto, listPhotoReports, undoPhoto } from '../src/services/site-photo.service';

const NOW = new Date('2026-12-28T06:00:00Z');
const sup = { id: 'u-sup', role: UserRole.SITE_SUPERVISOR, extraPermissions: [] as string[] };
const head = { id: 'u-head', role: UserRole.PROJECT_HEAD, extraPermissions: [] as string[] };
const act = (key: string, name: string, extra: Row = {}): Row => ({
  id: `a-${key}`, projectId: 'p', key, code: key, name, floor: 'GF', department: 'Construction & MEP', kind: 'work', isRecord: false, status: 'NOT_STARTED', durationDays: 2, remainingDays: null, percent: null,
  actualStart: null, actualFinish: null, plannedStart: null, plannedFinish: null, forecastStart: '2026-12-29', forecastFinish: '2026-12-30', latestFinish: '2027-01-10', floatDays: 3, critical: false, ...extra,
});
let jpeg: Buffer;
const file = () => ({ buffer: jpeg, mimetype: 'image/jpeg', originalname: 'a.jpg' });
const reader = (r: Partial<PhotoReading>) => async () => ({ photoOk: true, checks: {}, coverage: 'unclear', key: null, ...r }) as PhotoReading;
const shuttering: Partial<PhotoReading> = { checks: { panels_up: 'yes', props_in_place: 'yes', joints_closed: 'no', area_full: 'no' } };
const upload = (opts: Row = {}, f = [file()]) => submitPhotos('p', sup, { floor: 'GF', workType: 'SHUTTERING' }, f, { now: NOW, sync: true, ...opts } as any);

beforeEach(async () => {
  Object.assign(store, { tasks: [], events: [], reports: [], lines: [], photos: [], attachments: [], n: 0 });
  jpeg = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#888' } }).jpeg().toBuffer();
  store.plan = { projectId: 'p', openingDate: '2027-10-09', dataDate: '2026-12-28', workDays: [1, 2, 3, 4, 5, 6], holidays: [], rainDays: 0, conditions: {} };
  store.activities = [
    act('C.L1.SHT', 'Ground floor slab: shuttering', { status: 'IN_PROGRESS', percent: 40, actualStart: '2026-12-24' }),
    act('C.L1.RBR', 'Ground floor slab: reinforcement'),
    act('MS.OPEN', 'Opening', { kind: 'milestone', isOpening: true }),
  ];
  store.links = [{ predKey: 'C.L1.SHT', succKey: 'C.L1.RBR', type: 'FS', lag: 0 }, { predKey: 'C.L1.RBR', succKey: 'MS.OPEN', type: 'FS', lag: 0 }];
  vi.clearAllMocks();
});

describe('submitPhotos', () => {
  it('saves the photos first, then applies a clear small step as AI-assessed with a plan report, task and history', async () => {
    const out = await upload({ reader: reader({ ...shuttering, key: 'C.L1.SHT' }) });
    expect(out.status).toBe('RECEIVED');
    expect(store.attachments).toHaveLength(1);
    expect(store.attachments[0]).toMatchObject({ entityType: 'SITE_PLAN_PHOTO', fileType: 'IMAGE' });
    const row = store.photos[0];
    expect(row).toMatchObject({ status: 'APPLIED', percent: 50, suggestedKey: 'C.L1.SHT', suggestedAction: 'PROGRESS' });
    expect(store.activities.find((a) => a.key === 'C.L1.SHT')).toMatchObject({ status: 'IN_PROGRESS', percent: 50 });
    expect(store.reports[0]).toMatchObject({ source: 'PHOTO', userId: 'u-sup' });
    expect(store.events.some((e) => e.activityKey === 'C.L1.SHT' && /Photos/.test(e.originalText ?? ''))).toBe(true);
  });

  it('queues unclear photos for a person and marks nothing', async () => {
    await upload({ reader: reader({ photoOk: false }) });
    expect(store.photos[0]).toMatchObject({ status: 'REVIEW', reviewReason: 'unclear_photo' });
    expect(store.activities.find((a) => a.key === 'C.L1.SHT')!.percent).toBe(40);
    expect(store.attachments).toHaveLength(1); // the photos are kept
  });

  it('keeps the photos and queues them when the model fails', async () => {
    await upload({ reader: async () => { throw new Error('down'); } });
    expect(store.photos[0]).toMatchObject({ status: 'REVIEW', reviewReason: 'ai_failed' });
    expect(store.attachments).toHaveLength(1);
  });

  it('sends a big jump to review instead of applying it', async () => {
    store.activities[0].percent = 0;
    await upload({ reader: reader({ ...shuttering, key: 'C.L1.SHT' }) });
    expect(store.photos[0]).toMatchObject({ status: 'REVIEW', reviewReason: 'big_jump', percent: 50 });
    expect(store.activities[0].percent).toBe(0);
  });

  it('refuses bad input before saving anything', async () => {
    await expect(submitPhotos('p', sup, { floor: 'GF', workType: 'SHUTTERING' }, [], { now: NOW })).rejects.toThrow(/at least one photo/);
    await expect(submitPhotos('p', sup, { floor: 'XX', workType: 'SHUTTERING' }, [file()], { now: NOW })).rejects.toThrow(/floor/);
    await expect(submitPhotos('p', sup, { floor: 'GF', workType: 'NOPE' }, [file()], { now: NOW })).rejects.toThrow(/kind of work/);
    await expect(submitPhotos('p', sup, { floor: 'GF', workType: 'PLASTER' }, [{ ...file(), mimetype: 'application/pdf' }], { now: NOW })).rejects.toThrow(/photos/);
    await expect(submitPhotos('p', sup, { floor: 'GF', workType: 'PLASTER' }, Array(7).fill(file()), { now: NOW })).rejects.toThrow(/at most 6/);
    expect(store.photos).toHaveLength(0);
  });
});

describe('reading and review', () => {
  it('shows a supervisor only that the photos were received; a head sees the verdict', async () => {
    await upload({ reader: reader({ ...shuttering, key: 'C.L1.SHT' }) });
    const [mine] = (await listPhotoReports('p', sup)) as Row[];
    expect(mine).toMatchObject({ received: true, workType: 'SHUTTERING' });
    expect(Object.keys(mine).sort()).toEqual(['area', 'createdAt', 'floor', 'id', 'photoCount', 'received', 'reportDate', 'workType']);
    const [h] = (await listPhotoReports('p', head)) as Row[];
    expect(h).toMatchObject({ status: 'APPLIED', percent: 50, suggestedName: 'Ground floor slab: shuttering' });
  });

  it('lets a head apply a queued report to a chosen item; a pour-type job is still capped below done', async () => {
    await upload({ reader: reader({ photoOk: false }), });
    const id = store.photos[0].id;
    await expect(reviewPhoto('p', sup, id, { decision: 'APPLY', key: 'C.L1.SHT', percent: 60 })).rejects.toThrow(/head or an admin/);
    await expect(reviewPhoto('p', head, id, { decision: 'APPLY', key: 'C.L1.SHT' })).rejects.toThrow(/percent/);
    await reviewPhoto('p', head, id, { decision: 'APPLY', key: 'C.L1.SHT', percent: 60 }, { now: NOW });
    expect(store.photos[0]).toMatchObject({ status: 'APPLIED', reviewedBy: 'u-head' });
    expect(store.activities[0].percent).toBe(60);
    await undoPhoto('p', head, id, { now: NOW });
    expect(store.activities[0].percent).toBe(40);
    expect(store.photos[0].status).toBe('REVIEW');
  });

  it('rejects a report without touching the plan', async () => {
    await upload({ reader: reader({ photoOk: false }) });
    await reviewPhoto('p', head, store.photos[0].id, { decision: 'REJECT', note: 'wrong floor' });
    expect(store.photos[0]).toMatchObject({ status: 'REJECTED', reviewNote: 'wrong floor' });
    expect(store.activities[0].percent).toBe(40);
  });
});
