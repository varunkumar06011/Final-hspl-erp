import { prisma } from '../config/prisma';
import { lineLabel } from '@hospital-erp/shared';

/**
 * Read-only report of descriptions that disagree today, to review before relying on the
 * unified description (it never writes). Two kinds of shared description exist:
 *
 *  - Purchase description: the request's `description` is the master; its quotations (`notes`),
 *    POs (`notes`) and invoice / advance payment requests (`description`) must carry the same text.
 *  - Item description: the catalog item's name (+ specification) is the master; every line
 *    (request, quotation, PO, gate pass, receipt, stock entry) and stock item must carry it.
 *
 * Gate pass purpose / remarks, stock-entry and asset notes, invoice notes and expense descriptions
 * are transaction-specific and deliberately not compared.
 */
export interface DescriptionConflict {
  kind: 'PURCHASE' | 'ITEM';
  /** DIFFERENT = both filled, text differs; MISSING = master has text, the copy is empty. */
  problem: 'DIFFERENT' | 'MISSING';
  projectId: string | null;
  master: { table: string; id: string; label: string; text: string };
  copy: { table: string; id: string; label: string; text: string };
}

const norm = (v: string | null | undefined): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/** Compares a master text with a copy. Returns null when they agree or the master is empty. */
export function compareText(master: string | null | undefined, copy: string | null | undefined): 'DIFFERENT' | 'MISSING' | null {
  const m = norm(master);
  if (!m) return null;
  const c = norm(copy);
  if (!c) return 'MISSING';
  return c.toLowerCase() === m.toLowerCase() ? null : 'DIFFERENT';
}

export async function findDescriptionConflicts(projectId?: string): Promise<DescriptionConflict[]> {
  const out: DescriptionConflict[] = [];
  const scope = projectId ? { projectId } : {};
  const push = (
    kind: DescriptionConflict['kind'],
    pid: string | null,
    master: DescriptionConflict['master'],
    copy: DescriptionConflict['copy'],
  ) => {
    const problem = compareText(master.text, copy.text);
    if (problem) out.push({ kind, problem, projectId: pid, master, copy });
  };

  // ── purchase description ──
  const mprs = await prisma.materialPurchaseRequest.findMany({
    where: { ...scope, deletedAt: null, isSiteBill: false, description: { not: null } },
    select: { id: true, projectId: true, mprNumber: true, description: true },
  });
  for (const mpr of mprs) {
    const m = { table: 'material_purchase_requests', id: mpr.id, label: mpr.mprNumber, text: mpr.description ?? '' };
    const quotations = await prisma.quotation.findMany({
      where: { mprId: mpr.id, deletedAt: null },
      select: { id: true, quotationNumber: true, notes: true },
    });
    for (const q of quotations) push('PURCHASE', mpr.projectId, m, { table: 'quotations', id: q.id, label: q.quotationNumber, text: q.notes ?? '' });
    const pos = await prisma.purchaseOrder.findMany({
      where: { deletedAt: null, OR: [{ mprId: mpr.id }, ...(quotations.length ? [{ quotationId: { in: quotations.map((q) => q.id) } }] : [])] },
      select: { id: true, poNumber: true, notes: true },
    });
    for (const po of pos) push('PURCHASE', mpr.projectId, m, { table: 'purchase_orders', id: po.id, label: po.poNumber, text: po.notes ?? '' });
    if (pos.length) {
      const invoices = await prisma.vendorInvoice.findMany({ where: { poId: { in: pos.map((p) => p.id) } }, select: { id: true } });
      const prs = await prisma.paymentRequest.findMany({
        where: {
          deletedAt: null,
          type: { in: ['INVOICE', 'ADVANCE'] },
          OR: [{ poId: { in: pos.map((p) => p.id) } }, ...(invoices.length ? [{ invoiceId: { in: invoices.map((i) => i.id) } }] : [])],
        },
        select: { id: true, paymentCode: true, requestNumber: true, description: true },
      });
      for (const pr of prs) push('PURCHASE', mpr.projectId, m, { table: 'payment_requests', id: pr.id, label: pr.paymentCode ?? pr.requestNumber ?? pr.id, text: pr.description ?? '' });
    }
  }

  // ── item description (name + specification) ──
  const tables = ['materialPurchaseRequestItem', 'quotationItem', 'pOItem', 'gatePassItem', 'goodsReceiptItem', 'stockEntryItem'] as const;
  type LineRow = { id: string; materialName: string; specification: string | null; item: { id: string; name: string } | null };
  for (const t of tables) {
    const rows = (await (prisma[t] as unknown as { findMany: (a: unknown) => Promise<LineRow[]> }).findMany({
      where: { itemId: { not: null } },
      select: { id: true, materialName: true, specification: true, item: { select: { id: true, name: true } } },
    })) as LineRow[];
    for (const r of rows) {
      if (!r.item) continue;
      push('ITEM', null, { table: 'catalog_items', id: r.item.id, label: r.item.name, text: r.item.name }, { table: t, id: r.id, label: r.materialName, text: r.materialName });
    }
  }
  const stock = await prisma.inventoryItem.findMany({
    where: { ...scope, deletedAt: null, catalogItemId: { not: null } },
    select: { id: true, projectId: true, name: true, specification: true, catalogItem: { select: { id: true, name: true } } },
  });
  for (const s of stock) {
    if (!s.catalogItem) continue;
    const expected = lineLabel({ materialName: s.catalogItem.name, specification: s.specification });
    push('ITEM', s.projectId, { table: 'catalog_items', id: s.catalogItem.id, label: s.catalogItem.name, text: expected }, { table: 'inventory_items', id: s.id, label: s.name, text: s.name });
  }
  return out;
}
