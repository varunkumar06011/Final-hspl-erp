/**
 * Unified editing rules (Prisma, auth and RBAC mocked; no database needed):
 *  - a save made from a screen opened before someone else's save is refused (409 STALE_EDIT), not overwritten
 *  - without the header the old behaviour is unchanged
 *  - name / unit / category of a catalogued stock item are edited through the item catalog master
 *  - users without catalog rights cannot change those through Inventory
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';

const PROJECT = '00000000-0000-0000-0000-00000000000a';
const ROW = '40000000-0000-0000-0000-000000000001';
const CAT = '50000000-0000-0000-0000-000000000001';
type Row = Record<string, any>;

const h = vi.hoisted(() => ({
  role: 'ADMIN',
  vendor: { id: '', updatedAt: new Date('2026-12-01T10:00:00.000Z'), name: 'A' } as Row,
  item: {} as Row,
  update: vi.fn(),
  rename: vi.fn(),
  itemUpdate: vi.fn(),
}));

vi.mock('../src/middleware/auth', () => ({
  authMiddleware: (req: Row, _res: Row, next: () => void) => {
    req.user = { id: 'u1', name: 'U', role: h.role, projectId: PROJECT, isActive: true, extraPermissions: [] };
    next();
  },
  requireProjectId: () => PROJECT,
}));
vi.mock('../src/middleware/rbac', () => ({ rbacMiddleware: () => (_r: Row, _s: Row, n: () => void) => n() }));
vi.mock('../src/middleware/validate', () => ({ validateMiddleware: () => (_r: Row, _s: Row, n: () => void) => n() }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn(async () => {}) }));
vi.mock('../src/services/push.service', () => ({ notifyAllHeads: vi.fn(async () => {}) }));
vi.mock('../src/routes/asset.routes', () => ({ generateAssetId: vi.fn() }));
vi.mock('../src/services/inventory-match.service', () => ({ findDuplicateGroups: vi.fn(), mergeInventoryItems: vi.fn() }));
vi.mock('../src/services/catalog.service', () => ({ resolveCatalogLines: vi.fn() }));
vi.mock('../src/services/inventory-valuation.service', () => ({ applyOutbound: vi.fn(), applyReturn: vi.fn(), applyAdjustment: vi.fn() }));
vi.mock('../src/services/catalog-admin.service', () => ({
  CatalogError: class CatalogError extends Error { status = 400; },
  renameCatalogItem: h.rename,
}));
vi.mock('../src/config/prisma', () => ({
  prisma: {
    vendor: {
      findFirst: vi.fn(async () => h.vendor),
      update: (a: Row) => h.update(a),
    },
    inventoryItem: {
      findFirst: vi.fn(async () => h.item),
      update: (a: Row) => h.itemUpdate(a),
    },
    catalogItem: { findUnique: vi.fn(async () => ({ id: CAT, name: 'Steel', code: 'MAT-0001', unit: 'kg' })) },
  },
}));

import { createCrudRouter } from '../src/utils/crudFactory';
import inventoryRouter from '../src/routes/inventory.routes';

const z = { parse: (v: unknown) => v } as any;
const crud = createCrudRouter({
  entityType: 'VENDOR', model: 'vendor', createPermission: 'x' as any,
  createSchema: z, updateSchema: z, listSchema: z,
});
const app = express();
app.use(express.json());
app.use('/vendors', crud);
app.use('/inventory', inventoryRouter);

beforeEach(() => {
  vi.clearAllMocks();
  h.role = 'ADMIN';
  h.vendor = { id: ROW, updatedAt: new Date('2026-12-01T10:00:00.000Z'), name: 'A' };
  h.update.mockImplementation(async ({ data }: Row) => ({ ...h.vendor, ...data }));
  h.item = { id: ROW, projectId: PROJECT, name: 'Steel', unit: 'kg', category: null, itemType: 'CONSUMABLE', currentStock: 0, catalogItemId: CAT, specification: null };
  h.itemUpdate.mockImplementation(async ({ data }: Row) => ({ ...h.item, ...data }));
});

describe('stale-edit guard', () => {
  it('refuses a save from a screen opened before someone else saved', async () => {
    const res = await supertest(app).patch(`/vendors/${ROW}`).set('x-expected-updated-at', '2026-12-01T09:00:00.000Z').send({ name: 'B' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('STALE_EDIT');
    expect(h.update).not.toHaveBeenCalled();
  });
  it('accepts a save from an up-to-date screen, and a save with no header', async () => {
    const ok = await supertest(app).patch(`/vendors/${ROW}`).set('x-expected-updated-at', '2026-12-01T10:00:00.000Z').send({ name: 'B' });
    expect(ok.status).toBe(200);
    const legacy = await supertest(app).patch(`/vendors/${ROW}`).send({ name: 'C' });
    expect(legacy.status).toBe(200);
  });
});

describe('inventory edits of shared material data', () => {
  it('rename goes to the catalog master, not just this stock row', async () => {
    const res = await supertest(app).patch(`/inventory/items/${ROW}`).send({ name: 'Steel Bars', unit: 'ton', location: 'Yard' });
    expect(res.status).toBe(200);
    expect(h.rename).toHaveBeenCalledWith(CAT, { name: 'Steel Bars', unit: 'ton' });
    // only the project-specific field is written to the stock row directly
    expect(h.itemUpdate).toHaveBeenCalledWith({ where: { id: ROW }, data: { location: 'Yard' } });
  });
  it('a user without catalog rights cannot change shared fields from Inventory', async () => {
    h.role = 'ACCOUNTANT';
    const res = await supertest(app).patch(`/inventory/items/${ROW}`).send({ name: 'Steel Bars' });
    expect(res.status).toBe(403);
    expect(h.rename).not.toHaveBeenCalled();
  });
  it('a specification stock row cannot be renamed to something else from Inventory', async () => {
    h.item.specification = '12mm';
    const res = await supertest(app).patch(`/inventory/items/${ROW}`).send({ name: 'Random' });
    expect(res.status).toBe(400);
    expect(h.rename).not.toHaveBeenCalled();
  });
  it('project-only fields are saved directly with no catalog involvement', async () => {
    const res = await supertest(app).patch(`/inventory/items/${ROW}`).send({ location: 'Store 2' });
    expect(res.status).toBe(200);
    expect(h.rename).not.toHaveBeenCalled();
  });
});
