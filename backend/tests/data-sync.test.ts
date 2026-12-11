import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Mw = (p: unknown, next: (p: unknown) => Promise<unknown>) => Promise<unknown>;
const h = vi.hoisted(() => ({
  mw: null as null | ((p: unknown, next: (p: unknown) => Promise<unknown>) => Promise<unknown>),
  db: {
    $use: vi.fn(),
    $transaction: vi.fn(async (fn: unknown) => (typeof fn === 'function' ? fn({}) : fn)),
    vendor: { findUnique: vi.fn(), updateMany: vi.fn() },
    cashAccount: { findUnique: vi.fn(), updateMany: vi.fn() },
    ownerAccount: { findUnique: vi.fn(), updateMany: vi.fn() },
    ledger: { findUnique: vi.fn(), findMany: vi.fn(async () => [{ id: 'l1', name: 'Old', projectId: 'p1' }]), updateMany: vi.fn() },
    auditLog: { create: vi.fn() },
  },
  emit: vi.fn(),
}));
h.db.$use.mockImplementation((fn: Mw) => { h.mw = fn; });
vi.mock('../src/config/prisma', () => ({ prisma: h.db }));
vi.mock('../src/socket', () => ({ emitToProject: h.emit }));

import { startDataSync, flush, resetDataSyncForTests } from '../src/services/data-sync/changeFeed';
import { enterSyncContext } from '../src/services/data-sync/context';

const write = (params: Record<string, unknown>, result: unknown) =>
  h.mw!(params, async () => result);

let inner: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.clearAllMocks();
  resetDataSyncForTests();
  h.db.$use.mockImplementation((fn: Mw) => { h.mw = fn; });
  // startDataSync wraps whatever $transaction is at that moment.
  inner = vi.fn(async () => undefined);
  (h.db as { $transaction: unknown }).$transaction = inner;
  startDataSync();
  enterSyncContext({ projectId: 'p1', userId: 'u1' });
});
afterEach(() => resetDataSyncForTests());

describe('data sync change feed', () => {
  it('sends one batched event per project listing every table written', async () => {
    await write({ model: 'PurchaseOrder', action: 'update', args: { data: { notes: 'x' } } }, { id: 'po1' });
    await write({ model: 'POItem', action: 'updateMany', args: {} }, { count: 2 });
    await flush();
    expect(h.emit).toHaveBeenCalledTimes(1);
    const [project, event, payload] = h.emit.mock.calls[0];
    expect(project).toBe('p1');
    expect(event).toBe('data:changed');
    expect(payload.by).toBe('u1');
    expect(payload.changes.map((c: { model: string }) => c.model).sort()).toEqual(['POItem', 'PurchaseOrder']);
    expect(payload.changes.find((c: { model: string }) => c.model === 'PurchaseOrder').ids).toEqual(['po1']);
  });

  it('ignores reads and excluded tables', async () => {
    await write({ model: 'PurchaseOrder', action: 'findMany' }, []);
    await write({ model: 'AuditLog', action: 'create', args: {} }, { id: 'a' });
    await flush();
    expect(h.emit).not.toHaveBeenCalled();
  });

  it('renaming a vendor renames its ledger (current committed name)', async () => {
    h.db.vendor.findUnique.mockResolvedValue({ name: 'New Traders' });
    await write({ model: 'Vendor', action: 'update', args: { data: { name: 'New Traders' } } }, { id: 'v1' });
    await flush();
    expect(h.db.ledger.updateMany).toHaveBeenCalledWith({
      where: { linkedEntityType: 'VENDOR', linkedEntityId: 'v1', deletedAt: null, name: { not: 'New Traders' } },
      data: { name: 'New Traders' },
    });
    // The cascaded change is audited with who caused it, the old value and the source module.
    const audit = h.db.auditLog.create.mock.calls[0][0].data;
    expect(audit).toMatchObject({ userId: 'u1', entityType: 'LEDGER', entityId: 'l1', oldValue: { name: 'Old' } });
    expect(audit.newValue).toMatchObject({ name: 'New Traders', sourceModule: 'Vendor' });
  });

  it('renaming a linked ledger renames the owner account; unlinked ledgers change nothing', async () => {
    h.db.ledger.findUnique.mockResolvedValue({ id: 'l1', name: 'Mr Rao', linkedEntityType: 'OWNER_ACCOUNT', linkedEntityId: 'o1', projectId: 'p1' });
    h.db.ownerAccount.findUnique.mockResolvedValue({ ownerName: 'Old Rao' });
    await write({ model: 'Ledger', action: 'update', args: { data: { name: 'Mr Rao' } } }, { id: 'l1' });
    await flush();
    expect(h.db.ownerAccount.updateMany).toHaveBeenCalledWith({
      where: { id: 'o1', ownerName: { not: 'Mr Rao' } },
      data: { ownerName: 'Mr Rao' },
    });

    h.db.ownerAccount.updateMany.mockClear();
    h.db.ledger.findUnique.mockResolvedValue({ id: 'l2', name: 'Rent', linkedEntityType: 'NONE', linkedEntityId: null });
    await write({ model: 'Ledger', action: 'update', args: { data: { name: 'Rent' } } }, { id: 'l2' });
    await flush();
    expect(h.db.ownerAccount.updateMany).not.toHaveBeenCalled();
  });

  it('holds the event while a transaction is open, then sends it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    inner.mockImplementationOnce(async () => { await gate; });
    const tx = (h.db.$transaction as unknown as () => Promise<void>)();
    await write({ model: 'Payment', action: 'create', args: {} }, { id: 'pay1' });
    await flush();
    expect(h.emit).not.toHaveBeenCalled();
    release();
    await tx;
    await flush();
    expect(h.emit).toHaveBeenCalledTimes(1);
  });
});
