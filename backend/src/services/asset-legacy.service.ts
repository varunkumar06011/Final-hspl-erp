/**
 * Backward compatibility for stock that was in the ERP before assets were typed and numbered:
 * equipment saved as "consumable", and asset items whose units were never created. Nothing
 * happens by itself: an admin, head or supervisor picks the items.
 */
import { Prisma } from '@prisma/client';
import { AssetMovementType, AssetStatus, InventoryItemType, guessItemType } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { generateAssetId } from '../routes/asset.routes';

/** More units than this on one item is a quantity of material, not pieces of equipment. */
export const MAX_UNITS_PER_ITEM = 200;

export type LegacyReason = 'NO_NUMBERS' | 'LOOKS_ASSET' | 'UNSURE';

export interface LegacyCandidate {
  id: string;
  name: string;
  category: string | null;
  location: string | null;
  units: number;
  reason: LegacyReason;
}

type Db = Prisma.TransactionClient;

/** Units that make up the item's current stock: issued and retired ones have already left it. */
const inStore = (projectId: string, inventoryItemId: Prisma.AssetWhereInput['inventoryItemId']): Prisma.AssetWhereInput => ({
  projectId,
  inventoryItemId,
  OR: [
    { status: AssetStatus.ACTIVE },
    { status: AssetStatus.UNDER_MAINTENANCE, issuedToDept: null, issuedToPerson: null },
  ],
});

/** What an item needs, or null when there is nothing to number. */
export function legacyNeed(
  item: { name: string; itemType: string; currentStock: unknown },
  numbered: number,
): { units: number; reason: LegacyReason } | null {
  const stock = Number(item.currentStock);
  if (item.itemType === InventoryItemType.ASSET) {
    const units = Math.floor(stock) - numbered;
    return units > 0 && units <= MAX_UNITS_PER_ITEM ? { units, reason: 'NO_NUMBERS' } : null;
  }
  // Half a bag is not a piece of equipment.
  if (!Number.isInteger(stock) || stock < 1 || stock > MAX_UNITS_PER_ITEM) return null;
  const guess = guessItemType(item.name);
  if (guess?.itemType === InventoryItemType.CONSUMABLE) return null;
  return { units: stock - numbered, reason: guess ? 'LOOKS_ASSET' : 'UNSURE' };
}

export async function findUnnumberedAssets(projectId: string): Promise<LegacyCandidate[]> {
  const items = await prisma.inventoryItem.findMany({
    where: { projectId, deletedAt: null, currentStock: { gt: 0 } },
    select: { id: true, name: true, itemType: true, category: true, location: true, currentStock: true },
    orderBy: { name: 'asc' },
  });
  const units = await prisma.asset.findMany({
    where: inStore(projectId, { in: items.map((i) => i.id) }),
    select: { inventoryItemId: true },
  });
  const numbered = new Map<string, number>();
  for (const u of units) numbered.set(u.inventoryItemId, (numbered.get(u.inventoryItemId) ?? 0) + 1);

  const order: LegacyReason[] = ['NO_NUMBERS', 'LOOKS_ASSET', 'UNSURE'];
  return items
    .flatMap((item) => {
      const need = legacyNeed(item, numbered.get(item.id) ?? 0);
      return need && need.units > 0
        ? [{ id: item.id, name: item.name, category: item.category, location: item.location, ...need }]
        : [];
    })
    .sort((a, b) => order.indexOf(a.reason) - order.indexOf(b.reason));
}

/**
 * Purchase details for the stock in hand, one entry per unit, newest receipt first (older
 * stock is taken to have been used first). Shorter than `count` when receipts do not cover it.
 */
async function purchaseDetails(db: Db, itemId: string, count: number): Promise<Prisma.AssetUncheckedCreateInput[]> {
  const receipts = await db.inventoryTransaction.findMany({
    where: { itemId, type: 'IN', OR: [{ goodsReceiptId: { not: null } }, { stockEntryId: { not: null } }] },
    orderBy: { timestamp: 'desc' },
    take: count,
  });
  const details: Prisma.AssetUncheckedCreateInput[] = [];
  for (const txn of receipts) {
    if (details.length >= count) break;
    const grn = txn.goodsReceiptId
      ? await db.goodsReceipt.findUnique({
          where: { id: txn.goodsReceiptId },
          include: { purchaseOrder: { include: { vendor: true } } },
        })
      : null;
    const entry = txn.stockEntryId ? await db.stockEntry.findUnique({ where: { id: txn.stockEntryId } }) : null;
    const po = grn?.purchaseOrder;
    const price = Number(txn.unitCost) > 0 ? Number(txn.unitCost) : null;
    const data = {
      receiptNumber: grn?.receiptNumber ?? entry?.entryNumber ?? null,
      receiptDate: grn?.createdAt ?? entry?.entryDate ?? txn.timestamp,
      unitPrice: price,
      totalCost: price,
      vendorName: po?.vendor?.name ?? entry?.supplierName ?? null,
      vendorId: po?.vendor?.id ?? null,
      poNumber: po?.poNumber ?? null,
      poDate: po?.date ?? null,
      poId: po?.id ?? null,
      grnId: grn?.id ?? null,
    } as Prisma.AssetUncheckedCreateInput;
    const here = Math.min(Math.max(Math.floor(Number(txn.quantity)), 0), count - details.length);
    for (let i = 0; i < here; i++) details.push(data);
  }
  return details;
}

/** Gives the item's unnumbered stock asset numbers, turning a consumable into an asset first. */
export async function numberItem(
  projectId: string,
  itemId: string,
  userId: string,
): Promise<{ name: string; wasType: string; assetIds: string[] } | null> {
  return prisma.$transaction(
    async (tx) => {
      const item = await tx.inventoryItem.findFirst({ where: { id: itemId, projectId, deletedAt: null } });
      if (!item) return null;
      const need = legacyNeed(item, await tx.asset.count({ where: inStore(projectId, item.id) }));
      if (!need || need.units <= 0) return null;

      if (item.itemType !== InventoryItemType.ASSET) {
        // A category that only says "consumable" would be wrong from now on.
        const vague = !item.category || ['CONSUMABLE', 'MATERIAL'].includes(item.category.toUpperCase());
        await tx.inventoryItem.update({
          where: { id: item.id },
          data: {
            itemType: InventoryItemType.ASSET,
            ...(vague ? { category: guessItemType(item.name)?.category ?? 'ASSET' } : {}),
          },
        });
      }

      const bought = await purchaseDetails(tx, item.id, need.units);
      const location = item.location ?? 'Main Store';
      const assetIds: string[] = [];
      for (let i = 0; i < need.units; i++) {
        const assetId = await generateAssetId(tx, projectId);
        const asset = await tx.asset.create({
          data: { ...bought[i], projectId, inventoryItemId: item.id, assetId, status: AssetStatus.ACTIVE, location },
        });
        await tx.assetMovement.create({
          data: {
            assetId: asset.id,
            type: AssetMovementType.CREATED,
            toLocation: location,
            toStatus: AssetStatus.ACTIVE,
            notes: 'Numbered from existing stock',
            userId,
          },
        });
        assetIds.push(assetId);
      }
      return { name: item.name, wasType: item.itemType, assetIds };
    },
    // Many units over a hosted database take longer than Prisma's 5 s default.
    { timeout: 60_000 },
  );
}
