/**
 * Asset helpers: asset / consumable guess, readable unit names, straight-line
 * depreciation from the purchase date and the life history of one unit.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  assetDisplayName,
  assetPurchaseDate,
  assetTimeline,
  assetUsage,
  guessItemType,
  straightLineDepreciation,
} from '@hospital-erp/shared';

vi.mock('../src/config/prisma', () => ({ prisma: {} }));

import { suggestItemType } from '../src/services/inventory-match.service';

describe('guessItemType', () => {
  it.each([
    ['Ventilator', 'ASSET', 'Medical Equipment'],
    ['ICU Beds', 'ASSET', 'Furniture'],
    ['Split AC 1.5 ton', 'ASSET', 'Electrical Appliances'],
    ['Dell Laptop', 'ASSET', 'IT Equipment'],
    ['Concrete mixer machine', 'ASSET', 'Machinery & Tools'],
    ['Mixer machine', 'ASSET', 'Machinery & Tools'],
    ['Syringe 5ml', 'CONSUMABLE', 'Medical Consumables'],
    ['Syringe pump', 'ASSET', 'Medical Equipment'],
    ['Ventilator filter', 'CONSUMABLE', 'Construction Material'],
    ['Steel almirah', 'ASSET', 'Furniture'],
    ['Surgical Gloves', 'CONSUMABLE', 'Medical Consumables'],
    ['Bed sheet', 'CONSUMABLE', 'Housekeeping'],
    ['Cement OPC 53', 'CONSUMABLE', 'Construction Material'],
    ['PVC pipe 4 inch', 'CONSUMABLE', 'Plumbing Material'],
    ['Drill bit', 'CONSUMABLE', 'Construction Material'],
  ])('%s is %s', (name, itemType, category) => {
    expect(guessItemType(name)).toEqual({ itemType, category });
  });

  it('does not guess for unknown or empty names, or for a word inside another word', () => {
    expect(guessItemType('Zorblat 9')).toBeNull();
    expect(guessItemType('  ')).toBeNull();
    expect(guessItemType('Carpet')).toBeNull();
  });
});

describe('suggestItemType', () => {
  const db = (existing: unknown) =>
    ({ inventoryItem: { findMany: async () => (existing ? [existing] : []), findFirst: async () => existing } }) as never;

  it('keeps the type a known stock item already has', async () => {
    const known = { itemType: 'CONSUMABLE', name: 'Ventilator', specification: null, aliases: [] };
    expect(await suggestItemType(db(known), 'p', { materialName: 'Ventilator', quantity: 2 })).toBe('CONSUMABLE');
  });

  it('guesses for a new item, but never an asset with a part quantity', async () => {
    expect(await suggestItemType(db(null), 'p', { materialName: 'Ventilator', quantity: 2 })).toBe('ASSET');
    expect(await suggestItemType(db(null), 'p', { materialName: 'Ventilator', quantity: 1.5 })).toBe('CONSUMABLE');
    expect(await suggestItemType({} as never, 'p', { materialName: 'Ventilator', quantity: 1 })).toBe('CONSUMABLE');
  });
});

describe('assetDisplayName', () => {
  it('says what, where and which one', () => {
    expect(assetDisplayName('Ventilator', { unitNo: 1, location: 'ICU' })).toBe('Ventilator - ICU - 01');
    expect(assetDisplayName('Bed', { unitNo: 12, location: 'Main Store', issuedToDept: 'Ward 1' })).toBe('Bed - Ward 1 - 12');
    expect(assetDisplayName('Bed', {})).toBe('Bed');
  });
});

describe('depreciation', () => {
  const input = { cost: 1_000_000, lifeYears: 10, from: new Date('2026-01-10') };

  it('counts from the purchase date', () => {
    const r = straightLineDepreciation(input, new Date('2028-01-10'))!;
    expect(Math.round(r.annual)).toBe(100_000);
    expect(r.currentValue).toBeCloseTo(800_000, -3);
  });

  it('never goes below the salvage value, and not above cost before purchase', () => {
    expect(straightLineDepreciation({ ...input, salvage: 100_000 }, new Date('2050-01-01'))!.currentValue).toBe(100_000);
    expect(straightLineDepreciation(input, new Date('2025-01-01'))!.currentValue).toBe(1_000_000);
    expect(straightLineDepreciation({ ...input, lifeYears: 0 })).toBeNull();
    expect(straightLineDepreciation({ ...input, cost: 0 })).toBeNull();
  });

  it('takes the invoice date first and ignores later re-issues', () => {
    const asset = {
      invoiceDate: '2026-01-10',
      createdAt: '2026-02-01',
      movements: [{ type: 'ISSUED', timestamp: '2027-06-01' }],
    };
    expect(assetPurchaseDate(asset)!.toISOString().slice(0, 10)).toBe('2026-01-10');
    expect(assetPurchaseDate({ createdAt: '2026-02-01' })!.toISOString().slice(0, 10)).toBe('2026-02-01');
  });
});

describe('assetTimeline', () => {
  it('lists the life of a unit oldest first and marks what is still to come', () => {
    const events = assetTimeline(
      {
        invoiceDate: '2026-01-10',
        vendorName: 'Acme',
        unitPrice: '1000000',
        warrantyExpiry: '2027-01-10',
        movements: [
          { type: 'ISSUED', timestamp: '2026-02-02', issuedToDept: 'ICU' },
          { type: 'MAINTENANCE_START', timestamp: '2026-08-15' },
          { type: 'SCANNED', timestamp: '2026-03-01' },
        ],
        maintenances: [{ reason: 'Valve', sentAt: '2026-08-15', completedAt: '2026-08-20', finalCost: '8000' }],
      },
      new Date('2026-12-10'),
    );
    expect(events.map((e) => e.kind)).toEqual(['PURCHASED', 'ISSUED', 'REPAIR_SENT', 'REPAIR_DONE', 'WARRANTY_END']);
    expect(events[0]).toMatchObject({ detail: 'Acme', amount: 1_000_000 });
    expect(events[1].detail).toBe('ICU');
    expect(events[3].amount).toBe(8000);
    expect(events[4].upcoming).toBe(true);
  });
});

describe('assetUsage', () => {
  const now = new Date('2026-12-10T00:00:00Z');

  it('counts issued time only, leaving out repair days', () => {
    const usage = assetUsage(
      {
        invoiceDate: '2026-01-10T00:00:00Z',
        movements: [
          { type: 'ISSUED', timestamp: '2026-02-01T00:00:00Z' },
          { type: 'RETURNED', timestamp: '2026-03-03T00:00:00Z' },
          { type: 'ISSUED', timestamp: '2026-11-30T00:00:00Z' },
        ],
        maintenances: [{ reason: 'x', sentAt: '2026-02-10T00:00:00Z', completedAt: '2026-02-15T00:00:00Z' }],
      },
      now,
    );
    expect(usage).toEqual({ daysSinceBought: 334, daysInUse: 35 });
  });

  it('is zero for a unit that was never issued', () => {
    expect(assetUsage({ createdAt: '2026-12-01T00:00:00Z' }, now)).toEqual({ daysSinceBought: 9, daysInUse: 0 });
    expect(assetUsage({}, now)).toEqual({ daysSinceBought: null, daysInUse: 0 });
  });
});

