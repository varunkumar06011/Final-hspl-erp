import { GoodsReceiptStatus, POStatus, QuotationStatus, catalogSpecKey } from '@hospital-erp/shared';

/**
 * Called before an item or specification is renamed: saves the wording of every finalized
 * line that is about to change, once (a later rename never replaces the approved wording).
 * A revision of the document (PO edit, request revision) clears it again.
 */

type Row = { id: string; materialName: string; specification: string | null };
interface Delegate {
  findMany: (args: { where: Record<string, unknown>; select: Record<string, boolean> }) => Promise<Row[]>;
  updateMany: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
}

const FINALIZED: Array<{ table: 'quotationItem' | 'pOItem' | 'goodsReceiptItem'; where: Record<string, unknown> }> = [
  {
    table: 'quotationItem',
    where: {
      quotation: {
        OR: [{ finalizedAt: { not: null } }, { status: { in: [QuotationStatus.APPROVED, QuotationStatus.CONVERTED_TO_PO] } }],
      },
    },
  },
  {
    table: 'pOItem',
    where: { purchaseOrder: { status: { in: [POStatus.APPROVED, POStatus.PARTIALLY_DELIVERED, POStatus.DELIVERED] } } },
  },
  { table: 'goodsReceiptItem', where: { goodsReceipt: { status: GoodsReceiptStatus.POSTED } } },
];

const delegate = (db: unknown, table: string) => (db as Record<string, Delegate>)[table];

/** Saves the approved wording of finalized lines matching `where` (optionally narrowed by `pick`). */
export async function keepRecordedWording(
  db: unknown,
  where: Record<string, unknown>,
  pick: (row: Row) => boolean = () => true,
): Promise<number> {
  let kept = 0;
  for (const f of FINALIZED) {
    const rows = await delegate(db, f.table).findMany({
      where: { ...where, ...f.where, recordedName: null },
      select: { id: true, materialName: true, specification: true },
    });
    const byWording = new Map<string, Row[]>();
    for (const row of rows.filter(pick)) {
      const key = JSON.stringify([row.materialName, row.specification]);
      byWording.set(key, [...(byWording.get(key) ?? []), row]);
    }
    for (const group of byWording.values()) {
      await delegate(db, f.table).updateMany({
        where: { id: { in: group.map((r) => r.id) } },
        data: { recordedName: group[0].materialName, recordedSpecification: group[0].specification },
      });
      kept += group.length;
    }
  }
  return kept;
}

/**
 * A finalized document still shows the old specification, so an entry copied from it must land
 * on the renamed specification instead of adding the old one back to the item's list.
 */
export async function renamedSpecification(db: unknown, itemId: string, valueKey: string): Promise<string | null> {
  for (const f of FINALIZED) {
    const table = delegate(db, f.table);
    if (!table) continue;
    const rows = (await table.findMany({
      where: { itemId, recordedSpecification: { not: null } },
      select: { id: true, specification: true, recordedSpecification: true },
    })) as Array<Row & { recordedSpecification: string | null }>;
    const hit = rows.find((r) => r.specification && catalogSpecKey(r.recordedSpecification) === valueKey);
    if (hit) return hit.specification;
  }
  return null;
}
