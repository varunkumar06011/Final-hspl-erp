/* eslint-disable @typescript-eslint/no-explicit-any */
/** Old stock gets asset numbers, with the purchase details its receipts carry. Database faked. */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { db, state } = vi.hoisted(() => {
  const state = { item: null as any, numbered: 0, receipts: [] as any[], assets: [] as any[], updates: [] as any[] };
  const db: any = {
    inventoryItem: {
      findFirst: vi.fn(async () => state.item),
      findMany: vi.fn(async () => [state.item]),
      update: vi.fn(async ({ data }: any) => state.updates.push(data)),
    },
    asset: {
      count: vi.fn(async () => state.numbered),
      findMany: vi.fn(async () => Array.from({ length: state.numbered }, () => ({ inventoryItemId: 'i1' }))),
      create: vi.fn(async ({ data }: any) => {
        state.assets.push(data);
        return { id: `a${state.assets.length}`, ...data };
      }),
    },
    assetMovement: { create: vi.fn(async () => ({})) },
    inventoryTransaction: { findMany: vi.fn(async () => state.receipts) },
    goodsReceipt: { findUnique: vi.fn(async () => null) },
    stockEntry: {
      findUnique: vi.fn(async () => ({ entryNumber: 'VGH-STK001', entryDate: new Date('2026-03-01'), supplierName: 'Sri Medicals' })),
    },
  };
  db.$transaction = vi.fn(async (run: any) => run(db));
  return { db, state };
});

vi.mock('../src/config/prisma', () => ({ prisma: db }));
vi.mock('../src/routes/asset.routes', () => ({ generateAssetId: vi.fn(async () => `VGH-AST-${state.assets.length + 1}`) }));

import { findUnnumberedAssets, legacyNeed, numberItem } from '../src/services/asset-legacy.service';

const item = (over: Record<string, unknown> = {}) => ({
  id: 'i1', name: 'Ventilator', itemType: 'CONSUMABLE', category: 'CONSUMABLE', location: 'ICU', currentStock: 3, ...over,
});

beforeEach(() => {
  Object.assign(state, { item: item(), numbered: 0, receipts: [], assets: [], updates: [] });
});

describe('which old stock needs numbers', () => {
  it('offers equipment saved as consumable, and asset items short of units', () => {
    expect(legacyNeed(item(), 0)).toEqual({ units: 3, reason: 'LOOKS_ASSET' });
    expect(legacyNeed(item({ itemType: 'ASSET' }), 1)).toEqual({ units: 2, reason: 'NO_NUMBERS' });
    expect(legacyNeed(item({ name: 'Xyz gadget' }), 0)).toEqual({ units: 3, reason: 'UNSURE' });
  });

  it('leaves material alone', () => {
    expect(legacyNeed(item({ name: 'Cement' }), 0)).toBeNull();
    expect(legacyNeed(item({ currentStock: 2.5 }), 0)).toBeNull();
    expect(legacyNeed(item({ currentStock: 5000 }), 0)).toBeNull();
    expect(legacyNeed(item({ itemType: 'ASSET' }), 3)).toBeNull();
  });

  it('does not list an item whose stock is already numbered', async () => {
    state.item = item({ itemType: 'ASSET' });
    state.numbered = 3;
    expect(await findUnnumberedAssets('p')).toEqual([]);
  });
});

describe('numberItem', () => {
  it('turns the consumable into an asset and numbers every piece, with its purchase details', async () => {
    state.receipts = [{ stockEntryId: 's1', goodsReceiptId: null, quantity: 2, unitCost: 500, timestamp: new Date() }];
    const done = await numberItem('p', 'i1', 'u1');

    expect(done?.assetIds).toEqual(['VGH-AST-1', 'VGH-AST-2', 'VGH-AST-3']);
    expect(state.updates).toEqual([{ itemType: 'ASSET', category: 'Medical Equipment' }]);
    expect(state.assets[0]).toMatchObject({ location: 'ICU', unitPrice: 500, vendorName: 'Sri Medicals', receiptNumber: 'VGH-STK001' });
    // The receipt covered two pieces only: the third has no made-up purchase date or price.
    expect(state.assets[2].receiptDate).toBeUndefined();
    expect(state.assets[2].unitPrice).toBeUndefined();
  });

  it('does nothing when there is nothing to number', async () => {
    state.item = item({ name: 'Cement' });
    expect(await numberItem('p', 'i1', 'u1')).toBeNull();
    expect(state.assets).toEqual([]);
    expect(state.updates).toEqual([]);
  });
});
