/* eslint-disable @typescript-eslint/no-explicit-any -- loose in-memory fake of Prisma tables */
/** Equipment vendors: several per item, one finalized, who may change them, and the monitor read. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Row = Record<string, any>;
const S = vi.hoisted(() => ({ office: [] as Row[], quotes: [] as Row[], events: [] as Row[], acts: [] as Row[], n: 0 }));
const ok = (r: Row, where: Row = {}): boolean => Object.entries(where).every(([k, v]) => (v && typeof v === 'object' && 'not' in v ? r[k] !== v.not : v === undefined ? true : r[k] === v));
const db = vi.hoisted(() => ({} as Row));
Object.assign(db, {
  sitePlan: { findUnique: vi.fn(async () => ({ id: 'plan1', projectId: 'p', openingDate: '2027-10-09', dataDate: '2026-12-28', workDays: [1, 2, 3, 4, 5, 6], holidays: [], rainDays: 0, conditions: {}, config: {}, trackingStartDate: '2026-12-28' })) },
  sitePlanActivity: { findMany: vi.fn(async () => S.acts) },
  sitePlanLink: { findMany: vi.fn(async () => []) },
  sitePlanOfficeItem: {
    findMany: vi.fn(async ({ where }: Row = {}) => S.office.filter((o) => ok(o, where))),
    findFirst: vi.fn(async ({ where }: Row) => S.office.find((o) => ok(o, where)) ?? null),
    create: vi.fn(async ({ data }: Row) => { const r = { id: `o${++S.n}`, ...data }; S.office.push(r); return r; }),
  },
  sitePlanVendorQuote: {
    findMany: vi.fn(async ({ where }: Row = {}) => S.quotes.filter((q) => ok(q, where))),
    findFirst: vi.fn(async ({ where }: Row) => S.quotes.find((q) => ok(q, where)) ?? null),
    create: vi.fn(async ({ data }: Row) => { const r = { id: `q${++S.n}`, finalized: false, finalizedBy: null, finalizedAt: null, createdAt: new Date(), ...data }; S.quotes.push(r); return r; }),
    update: vi.fn(async ({ where, data }: Row) => Object.assign(S.quotes.find((q) => q.id === where.id)!, data)),
    updateMany: vi.fn(async ({ where, data }: Row) => { S.quotes.filter((q) => ok(q, where)).forEach((q) => Object.assign(q, data)); return { count: 1 }; }),
    delete: vi.fn(async ({ where }: Row) => { S.quotes.splice(S.quotes.findIndex((q) => q.id === where.id), 1); }),
  },
  sitePlanEvent: { create: vi.fn(async ({ data }: Row) => { S.events.push(data); }) },
  user: { findMany: vi.fn(async () => [{ id: 'head', name: 'Head One' }]) },
  $transaction: vi.fn(async (fn: any) => fn(db)),
});
vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));

import { UserRole } from '@hospital-erp/shared';
import { addEquipment, addQuote, cleanQuote, deleteQuote, listEquipment, setFinalized, updateQuote } from '../src/services/site-plan-equipment.service';

const head = { id: 'head', role: UserRole.PROJECT_HEAD, extraPermissions: [] as string[] };
const admin = { id: 'adm', role: UserRole.ADMIN, extraPermissions: [] as string[] };
const sup = { id: 'sup', role: UserRole.SITE_SUPERVISOR, extraPermissions: [] as string[] };

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(S, { quotes: [], events: [], n: 0, acts: [{ id: 'a', key: 'M13', name: 'Lifts needed', kind: 'milestone', latestStart: '2027-06-01', forecastStart: '2027-05-20' }] });
  S.office = [
    { id: 'o-lift', projectId: 'p', planId: 'plan1', kind: 'LONG_LEAD', code: 'L01', status: 'NOT_ORDERED', note: null, data: { code: 'L01', item: 'Lifts', category: 'Lifts', need_on_milestone: 'M13', lead_weeks: 18 } },
    { id: 'o-dg', projectId: 'p', planId: 'plan1', kind: 'LONG_LEAD', code: 'L02', status: 'NOT_ORDERED', note: null, data: { code: 'L02', item: 'DG sets', category: 'Power' } },
    { id: 'o-appr', projectId: 'p', planId: 'plan1', kind: 'APPROVAL', code: '0.1', status: 'NOT_APPLIED', note: null, data: { check: '0.1', title: 'Permission' } },
  ];
});

describe('equipment vendors', () => {
  it('several vendors per item with name and phone; one can be finalized; the finalization shows for every item', async () => {
    const a = await addQuote('p', head, 'o-lift', { vendorName: 'Vendor A', phone: '+91 90000 00001', price: 1500000, leadWeeks: 20 });
    const b = await addQuote('p', admin, 'o-lift', { vendorName: 'Vendor B', phone: '9000000002', contactPerson: 'Ravi', leadWeeks: 14, notes: 'faster' });
    await addQuote('p', head, 'o-dg', { vendorName: 'Gen Co' });
    let eq = await listEquipment('p');
    expect(eq.summary).toEqual({ total: 2, finalized: 0, withVendors: 2 });
    expect(eq.items.find((i) => i.code === 'L01')!.quotes.map((q) => q.vendorName)).toEqual(['Vendor A', 'Vendor B']);
    expect(eq.items.find((i) => i.code === 'L01')).toMatchObject({ neededBy: '2027-06-01', orderBy: '2027-01-26' });
    await setFinalized('p', head, a.id, true);
    await setFinalized('p', head, b.id, true); // finalizing another moves it: only one per item
    eq = await listEquipment('p');
    const lift = eq.items.find((i) => i.code === 'L01')!;
    expect(lift.quotes.filter((q) => q.finalized).map((q) => q.vendorName)).toEqual(['Vendor B']);
    expect(lift.finalizedQuote).toMatchObject({ vendorName: 'Vendor B', finalizedByName: 'Head One' });
    expect(eq.summary).toMatchObject({ total: 2, finalized: 1 });
    expect(eq.items.find((i) => i.code === 'L02')!.finalizedQuote).toBeNull();
    await setFinalized('p', head, b.id, false);
    expect((await listEquipment('p')).summary.finalized).toBe(0);
    expect(S.events.some((e) => e.action === 'EQUIPMENT' && e.toData.change === 'vendor finalized')).toBe(true);
  });

  it('only heads and admins change vendors; a supervisor can only read', async () => {
    await expect(addQuote('p', sup, 'o-lift', { vendorName: 'X Vendor' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const a = await addQuote('p', head, 'o-lift', { vendorName: 'Vendor A' });
    await expect(setFinalized('p', sup, a.id, true)).rejects.toMatchObject({ status: 403 });
    await expect(deleteQuote('p', sup, a.id)).rejects.toMatchObject({ status: 403 });
    await expect(listEquipment('p')).resolves.toBeTruthy();
  });

  it('checks the fields: name needed, phone shape, price, lead weeks, email', () => {
    expect(() => cleanQuote({ vendorName: ' ' }, true)).toThrow(/vendor's name/);
    expect(() => cleanQuote({ vendorName: 'Ok', phone: 'abc' }, true)).toThrow(/phone/);
    expect(() => cleanQuote({ vendorName: 'Ok', price: -5 }, true)).toThrow(/price/);
    expect(() => cleanQuote({ vendorName: 'Ok', leadWeeks: 1.5 }, true)).toThrow(/Lead/);
    expect(() => cleanQuote({ vendorName: 'Ok', email: 'nope' }, true)).toThrow(/email/);
    expect(cleanQuote({ vendorName: ' Ok Co ', phone: '+91 98765 43210', price: 10, leadWeeks: 3 }, true)).toMatchObject({ vendorName: 'Ok Co', phone: '+91 98765 43210', price: 10, leadWeeks: 3 });
    expect(cleanQuote({ notes: 'x' }, false)).toEqual({ notes: 'x' }); // an edit sends only what changed
  });

  it('a finalized vendor cannot be removed until the finalization is taken back; an approval is not equipment', async () => {
    const a = await addQuote('p', head, 'o-lift', { vendorName: 'Vendor A' });
    await setFinalized('p', head, a.id, true);
    await expect(deleteQuote('p', head, a.id)).rejects.toMatchObject({ code: 'FINALIZED' });
    await setFinalized('p', head, a.id, false);
    await deleteQuote('p', head, a.id);
    expect(S.quotes).toHaveLength(0);
    await expect(addQuote('p', head, 'o-appr', { vendorName: 'Nobody' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('a head can edit a vendor and add equipment of their own; the item shows in the list', async () => {
    const a = await addQuote('p', head, 'o-lift', { vendorName: 'Vendor A' });
    await updateQuote('p', admin, a.id, { phone: '9000000009', price: 123 });
    expect(S.quotes[0]).toMatchObject({ phone: '9000000009', price: 123, vendorName: 'Vendor A' });
    const added = await addEquipment('p', head, { title: 'CT scanner' });
    expect(added).toMatchObject({ kind: 'LONG_LEAD', code: 'E01' });
    expect((await listEquipment('p')).items.map((i) => i.title)).toContain('CT scanner');
    await expect(addEquipment('p', sup, { title: 'Nope' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
