import { Router, Response, NextFunction } from 'express';
import { isUmbrellaContract, GoodsReceiptStatus, Permission, AuditAction, InspectionStatus, InventoryItemType, AssetStatus, AssetMovementType, GatePassStatus, VoucherType, LedgerGroup, GST_LEDGER_NAMES, findLine, lineLabel, CatalogItemKind, guessItemType } from '@hospital-erp/shared';
import {
  createGoodsReceiptSchema,
  inspectGoodsReceiptSchema,
  postGoodsReceiptSchema,
} from '@hospital-erp/shared';
import { Prisma } from '@prisma/client';
import { EXCLUDE_PART_POS } from '../services/part-po.service';
import { prisma } from '../config/prisma';
import { findInventoryItemForMaterial, materialCodeForName, suggestItemType } from '../services/inventory-match.service';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { validateMiddleware } from '../middleware/validate';
import { logAudit } from '../services/audit.service';
import { generateProjectSequenceNumber } from '../services/sequence.service';
import { notifyAllHeads } from '../services/push.service';
import { generateAssetId } from './asset.routes';
import { ensureVendorLedger, findLedgerByName } from './ledger.routes';
import { postVoucher, generateVoucherNumber } from './voucher.routes';
import { hasPoAccrual } from '../services/po-accrual.service';
import { applyInbound } from '../services/inventory-valuation.service';
import { goodsReceiptChecklist } from '../services/inventory-checklist.service';
import { recordedLine } from '../utils/recordedWording';

const router = Router();
router.use(authMiddleware);

const receiptInclude = {
  purchaseOrder: { select: { id: true, poNumber: true, notes: true, paymentTerms: true, mpr: { select: { technicalRequirements: true } }, vendor: { select: { id: true, name: true, vendorCode: true } }, budgetHead: { select: { id: true, particulars: true } } } },
  gatePass: { select: { id: true, passNumber: true, status: true, createdBy: true } },
  items: { include: { poItem: { select: { unitPrice: true } } } },
  inspection: { select: { id: true, status: true, inspectorId: true, completedDate: true } },
  createdByUser: { select: { id: true, name: true } },
  inspectedByUser: { select: { id: true, name: true } },
  postedByUser: { select: { id: true, name: true } },
};

const CATEGORY_SKU_PREFIXES: Record<string, string> = {
  MATERIAL: 'MAT',
  ELECTRICAL: 'ELC',
  MACHINERY: 'MCH',
  TOOLS: 'TOL',
  CONSUMABLE: 'CON',
  STEEL: 'STL',
  CEMENT: 'CMT',
  WOOD: 'WOD',
  PLUMBING: 'PLB',
  HARDWARE: 'HRD',
  PAINT: 'PNT',
  SAFETY: 'SAF',
  ASSET: 'AST',
};

function categoryPrefix(category: string | null | undefined): string {
  if (!category) return 'GEN';
  const upper = category.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (CATEGORY_SKU_PREFIXES[upper]) return CATEGORY_SKU_PREFIXES[upper];
  return upper.slice(0, 3) || 'GEN';
}

async function generateInventorySku(tx: Prisma.TransactionClient, projectId: string, category: string | null): Promise<string> {
  const prefix = categoryPrefix(category);
  const existing = await tx.inventoryItem.findMany({
    where: { projectId, sku: { startsWith: `${prefix}-` }, deletedAt: null },
    select: { sku: true },
  });
  const maxNumber = existing.reduce((max, item) => {
    const match = item.sku?.match(/^([A-Z]+)-(\d+)$/);
    return match ? Math.max(max, Number(match[2])) : max;
  }, 0);
  return `${prefix}-${String(maxNumber + 1).padStart(4, '0')}`;
}

async function generateReceiptNumber(projectId: string): Promise<string> {
  return generateProjectSequenceNumber('goodsReceipt', 'receiptNumber', 'GRN', 3, projectId);
}

router.get(
  '/available-gatepasses',
  rbacMiddleware(Permission.MANAGE_INVENTORY),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const gatepasses = await prisma.gatePass.findMany({
        where: { projectId, status: 'APPROVED', deletedAt: null },
        include: {
          purchaseOrder: {
            select: {
              id: true,
              poNumber: true,
              vendor: { select: { id: true, name: true, vendorCode: true } },
              items: { select: { id: true, materialName: true, itemId: true, specification: true, quantity: true, unit: true } },
            },
          },
          items: true,
        },
        orderBy: { createdAt: 'desc' },
      });
      res.json({ data: gatepasses });
    } catch (error) {
      next(error);
    }
  },
);

router.get(
  '/',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const data = await prisma.goodsReceipt.findMany({
        where: { projectId, deletedAt: null },
        include: receiptInclude,
        orderBy: { createdAt: 'desc' },
      });
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

/** Quantity already accepted (posted receipts) and still sitting in open receipts, per PO line. */
async function receivedByPo(poId: string) {
  const receipts = await prisma.goodsReceipt.findMany({
    where: {
      poId,
      deletedAt: null,
      status: { in: [GoodsReceiptStatus.POSTED, GoodsReceiptStatus.PENDING_INSPECTION, GoodsReceiptStatus.READY_TO_POST] },
    },
    select: { status: true, items: { select: { poItemId: true, materialName: true, acceptedQty: true, deliveredQty: true } } },
  });
  const accepted = new Map<string, number>();
  const pending = new Map<string, number>();
  const bump = (m: Map<string, number>, key: string, qty: number) => m.set(key, (m.get(key) ?? 0) + qty);
  for (const r of receipts) {
    for (const line of r.items) {
      const key = line.poItemId ?? line.materialName.toLowerCase();
      if (r.status === GoodsReceiptStatus.POSTED) bump(accepted, key, Number(line.acceptedQty));
      else bump(pending, key, Number(line.deliveredQty));
    }
  }
  return { accepted, pending };
}

// POs goods can be received against: approved (or part-delivered) POs with what
// is still outstanding per line, plus any open gate passes that could be linked.
router.get(
  '/available-pos',
  rbacMiddleware(Permission.MANAGE_INVENTORY),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const pos = await prisma.purchaseOrder.findMany({
        where: { projectId, deletedAt: null, NOT: { isContract: true, grandTotal: 0 }, AND: [EXCLUDE_PART_POS], status: { in: ['APPROVED', 'PARTIALLY_DELIVERED'] } },
        include: {
          vendor: { select: { id: true, name: true, vendorCode: true } },
          items: true,
          gatePasses: {
            where: { deletedAt: null, status: 'APPROVED', goodsReceipts: { none: {} } },
            select: { id: true, passNumber: true, date: true, photoProofPath: true },
            orderBy: { createdAt: 'desc' },
          },
        },
        orderBy: { createdAt: 'desc' },
      });
      const data = await Promise.all(
        pos.map(async (po) => {
          const { accepted, pending } = await receivedByPo(po.id);
          return {
            id: po.id,
            poNumber: po.poNumber,
            paymentType: po.paymentType,
            vendor: po.vendor,
            gatePasses: po.gatePasses.map(({ photoProofPath, ...gp }) => ({ ...gp, hasPhoto: !!photoProofPath })),
            items: po.items.map((item) => {
              const ordered = Number(item.quantity);
              const key = item.id;
              const nameKey = item.materialName.toLowerCase();
              const receivedQty = accepted.get(key) ?? accepted.get(nameKey) ?? 0;
              const pendingQty = pending.get(key) ?? pending.get(nameKey) ?? 0;
              return {
                id: item.id,
                materialName: item.materialName,
                itemId: item.itemId,
                specification: item.specification,
                unit: item.unit,
                orderedQuantity: ordered,
                receivedQuantity: receivedQty,
                pendingQuantity: pendingQty,
                remainingQuantity: Math.max(0, ordered - receivedQty - pendingQty),
              };
            }),
          };
        }),
      );
      res.json({ data: data.filter((po) => po.items.some((i) => i.remainingQuantity > 0)) });
    } catch (error) {
      next(error);
    }
  },
);

// Declared after the fixed GET paths above, or '/:id' would catch them.
// GET /:id — single goods receipt with full traceability (PO, vendor, gate
// pass, inspection, users, and every individual asset generated from it).
router.get(
  '/:id',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const receipt = await prisma.goodsReceipt.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        select: {
          id: true,
          receiptNumber: true,
          status: true,
          createdAt: true,
          inspectedAt: true,
          postedAt: true,
          items: {
            select: {
              id: true, recordedName: true, recordedSpecification: true, itemId: true, specification: true, materialName: true, unit: true, deliveredQty: true, acceptedQty: true,
              rejectedQty: true, rejectionReason: true, itemType: true,
              poItem: { select: { unitPrice: true, gstRate: true, quantity: true } },
            },
          },
          inspection: { select: { id: true, status: true, completedDate: true } },
          purchaseOrder: {
            select: {
              id: true, poNumber: true, date: true, status: true, paymentType: true, grandTotal: true,
              vendor: { select: { id: true, name: true, vendorCode: true, referenceBy: true, contactPersonName: true, phone: true } },
              quotation: { select: { id: true, quotationNumber: true, date: true } },
              budgetHead: { select: { id: true, particulars: true } },
              createdByUser: { select: { id: true, name: true } },
            },
          },
          gatePass: {
            select: {
              id: true, passNumber: true, date: true, status: true, gatePassType: true,
              vehicleNumber: true, driverName: true, driverMobile: true,
              items: { select: { id: true, materialName: true, itemId: true, specification: true, quantity: true, unit: true } },
              createdByUser: { select: { id: true, name: true } },
            },
          },
          assets: {
            orderBy: { assetId: 'asc' },
            select: {
              id: true, assetId: true, status: true, location: true, serialNumber: true,
              totalCost: true, warrantyExpiry: true,
              inventoryItem: { select: { id: true, name: true } },
            },
          },
          createdByUser: { select: { id: true, name: true } },
          inspectedByUser: { select: { id: true, name: true } },
          postedByUser: { select: { id: true, name: true } },
        },
      });
      if (!receipt) {
        res.status(404).json({ error: 'Goods receipt not found' });
        return;
      }
      res.json(receipt);
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/',
  rbacMiddleware(Permission.MANAGE_INVENTORY),
  validateMiddleware(createGoodsReceiptSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);

      // The approved PO authorises receiving goods; the delivery's gate pass and its photo are mandatory.
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.body.poId, projectId, deletedAt: null },
        include: { items: true },
      });
      if (!po) {
        res.status(400).json({ error: 'Purchase order not found' });
        return;
      }
      if (isUmbrellaContract(po)) {
        res.status(400).json({ error: 'This is a contract PO. Receive against one of its sub-POs' });
        return;
      }
      if (!['APPROVED', 'PARTIALLY_DELIVERED'].includes(po.status)) {
        res.status(400).json({ error: 'Goods can only be received against an approved purchase order' });
        return;
      }

      const gatePass = await prisma.gatePass.findFirst({
        where: { id: req.body.gatePassId, projectId, poId: po.id, status: 'APPROVED', deletedAt: null },
        include: { items: true },
      });
      if (!gatePass) {
        res.status(400).json({ error: 'The gate pass must be an approved gate pass of this purchase order' });
        return;
      }
      if (!gatePass.photoProofPath) {
        res.status(400).json({ error: `Gate pass ${gatePass.passNumber} has no photo. Add the gate pass photo before receiving the goods`, code: 'GATE_PASS_PHOTO_MISSING' });
        return;
      }
      const existing = await prisma.goodsReceipt.findFirst({ where: { gatePassId: gatePass.id, deletedAt: null }, select: { receiptNumber: true } });
      if (existing) {
        res.status(409).json({ error: `Gate pass ${gatePass.passNumber} already has goods receipt ${existing.receiptNumber}` });
        return;
      }

      // Delivered quantities come from the request — the user enters what actually arrived.
      // Each line is the PO line it names (by id, else same item + spec, else same name), so
      // two PO lines of one material in different specs stay apart.
      const deliveredItems = req.body.items as { materialName: string; specification?: string | null; poItemId?: string; deliveredQty: number; unit?: string | null }[];
      // A line may be named as the approved PO still shows it (the wording kept before a rename).
      const poLineFor = (item: (typeof deliveredItems)[number]) => {
        const hit = findLine(po.items, item) ?? findLine(po.items.map(recordedLine), item);
        return hit && po.items.find((line) => line.id === hit.id);
      };

      // Cumulative received (accepted + still in open receipts) must not pass the ordered quantity.
      const { accepted, pending } = await receivedByPo(po.id);
      const seenPoLines = new Set<string>();
      for (const item of deliveredItems) {
        const name = item.materialName.toLowerCase();
        const poItem = poLineFor(item);
        if (!poItem) {
          res.status(400).json({ error: `Item ${lineLabel(item)} is not part of the purchase order` });
          return;
        }
        if (seenPoLines.has(poItem.id)) {
          res.status(400).json({ error: `${lineLabel(poItem)} is listed twice on this receipt` });
          return;
        }
        seenPoLines.add(poItem.id);
        if (gatePass) {
          // Gate pass lines carry current names, so match them through the PO line.
          const gpItem = findLine(gatePass.items, { materialName: poItem.materialName, itemId: poItem.itemId, specification: poItem.specification });
          if (!gpItem) {
            res.status(400).json({ error: `Item ${item.materialName} was not on gate pass ${gatePass!.passNumber}` });
            return;
          }
          if (Number(item.deliveredQty) > Number(gpItem.quantity) + 0.01) {
            res.status(400).json({
              error: `Delivered quantity (${item.deliveredQty}) for ${item.materialName} exceeds gate pass quantity (${gpItem.quantity})`,
            });
            return;
          }
        }
        const already = (accepted.get(poItem.id) ?? accepted.get(name) ?? 0) + (pending.get(poItem.id) ?? pending.get(name) ?? 0);
        const ordered = Number(poItem.quantity);
        if (already + Number(item.deliveredQty) > ordered + 0.01) {
          res.status(400).json({
            error: `Cannot receive ${item.deliveredQty} ${item.materialName}: ${already} already received or awaiting inspection, only ${ordered} ordered`,
          });
          return;
        }
      }

      // Pre-fill asset / consumable for the inspector, who can still change it.
      const suggestedTypes = new Map<unknown, InventoryItemType>();
      for (const item of deliveredItems) {
        suggestedTypes.set(item, (await suggestItemType(prisma, projectId, {
          materialName: poLineFor(item)?.materialName ?? item.materialName,
          quantity: Number(item.deliveredQty),
          itemId: poLineFor(item)?.itemId,
          specification: poLineFor(item)?.specification,
        })) as InventoryItemType);
      }

      const receiptNumber = await generateReceiptNumber(projectId);
      const receipt = await prisma.goodsReceipt.create({
        data: {
          projectId,
          poId: po.id,
          gatePassId: gatePass?.id ?? null,
          receiptNumber,
          status: GoodsReceiptStatus.PENDING_INSPECTION,
          createdBy: req.user!.id,
          items: {
            create: deliveredItems.map((item) => ({
              poItemId: poLineFor(item)?.id ?? undefined,
              // The receipt line takes the PO line's own name, item and spec.
              materialName: poLineFor(item)?.materialName ?? item.materialName,
              itemId: poLineFor(item)?.itemId ?? null,
              specification: poLineFor(item)?.specification ?? null,
              unit: item.unit || poLineFor(item)?.unit || null,
              deliveredQty: item.deliveredQty,
              itemType: suggestedTypes.get(item) ?? InventoryItemType.CONSUMABLE,
            })),
          },
        },
        include: receiptInclude,
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'GOODS_RECEIPT',
        entityId: receipt.id,
        projectId,
        newValue: { receiptNumber, poId: po.id, gatePassId: gatePass?.id ?? null },
      });
      notifyAllHeads(projectId, {
        entityType: 'GOODS_RECEIPT',
        entityId: receipt.id,
        title: 'Goods Receipt Created',
        body: `${receiptNumber} created for ${po.poNumber}${gatePass ? ` (gate pass ${gatePass.passNumber})` : ''}`,
        url: '/inventory',
      }).catch((error) => console.error('[Push] Goods receipt notification error:', error));

      res.status(201).json(receipt);
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/:id/inspect',
  rbacMiddleware(Permission.MANAGE_INSPECTIONS),
  validateMiddleware(inspectGoodsReceiptSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const receipt = await prisma.goodsReceipt.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { items: true, inspection: true },
      });
      if (!receipt) {
        res.status(404).json({ error: 'Goods receipt not found' });
        return;
      }
      if (receipt.status !== GoodsReceiptStatus.PENDING_INSPECTION && receipt.status !== GoodsReceiptStatus.READY_TO_POST) {
        res.status(400).json({ error: 'This goods receipt has already been posted' });
        return;
      }

      const submitted = new Map((req.body.items as { id: string; acceptedQty: number; rejectedQty: number; rejectionReason?: string; itemType?: string }[]).map((item) => [item.id, item]));
      if (submitted.size !== receipt.items.length || receipt.items.some((item) => !submitted.has(item.id))) {
        res.status(400).json({ error: 'A disposition is required for every receipt item' });
        return;
      }
      for (const item of receipt.items) {
        const disposition = submitted.get(item.id)!;
        const acceptedQty = Number(disposition.acceptedQty);
        const rejectedQty = Number(disposition.rejectedQty);
        if (acceptedQty < 0 || rejectedQty < 0 || Math.abs(acceptedQty + rejectedQty - Number(item.deliveredQty)) > 0.01) {
          res.status(400).json({ error: `Accepted plus rejected quantity must equal delivered quantity for ${item.materialName}` });
          return;
        }
        if (rejectedQty > 0 && !disposition.rejectionReason?.trim()) {
          res.status(400).json({ error: `A rejection reason is required for ${item.materialName}` });
          return;
        }
        const lineItemType = (disposition.itemType as InventoryItemType) || InventoryItemType.CONSUMABLE;
        if (lineItemType === InventoryItemType.ASSET && acceptedQty > 0 && acceptedQty !== Math.floor(acceptedQty)) {
          res.status(400).json({ error: `Asset items must have whole-number quantities. ${item.materialName} has ${acceptedQty} accepted.` });
          return;
        }
      }

      const rejected = (req.body.items as { rejectedQty: number }[]).some((item) => Number(item.rejectedQty) > 0);
      const isReinspection = receipt.status === GoodsReceiptStatus.READY_TO_POST;
      const result = await prisma.$transaction(async (tx) => {
        for (const item of receipt.items) {
          const disposition = submitted.get(item.id)!;
          await tx.goodsReceiptItem.update({
            where: { id: item.id },
            data: {
              acceptedQty: Number(disposition.acceptedQty),
              rejectedQty: Number(disposition.rejectedQty),
              rejectionReason: disposition.rejectionReason?.trim() || null,
              itemType: disposition.itemType ?? InventoryItemType.CONSUMABLE,
            },
          });
        }
        if (isReinspection && receipt.inspection) {
          await tx.inspection.update({
            where: { id: receipt.inspection.id },
            data: {
              status: rejected ? InspectionStatus.DEFECTS_FOUND : InspectionStatus.PASSED,
              inspectorId: req.user!.id,
              completedDate: new Date(),
            },
          });
        } else {
          await tx.inspection.create({
            data: {
              projectId,
              name: `Goods receipt inspection ${receipt.receiptNumber}`,
              status: rejected ? InspectionStatus.DEFECTS_FOUND : InspectionStatus.PASSED,
              inspectorId: req.user!.id,
              createdBy: req.user!.id,
              completedDate: new Date(),
              goodsReceiptId: receipt.id,
            },
          });
        }
        return tx.goodsReceipt.update({
          where: { id: receipt.id },
          data: { status: GoodsReceiptStatus.READY_TO_POST, inspectedBy: req.user!.id, inspectedAt: new Date() },
          include: receiptInclude,
        });
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'GOODS_RECEIPT',
        entityId: receipt.id,
        projectId,
        newValue: { status: GoodsReceiptStatus.READY_TO_POST, rejected, inspectedBy: req.user!.id },
      });

      // A full accept goes straight into inventory. Any rejection stays with a person, and a
      // checklist that is not complete leaves the receipt ready to post, as before.
      if (autoReceiptEnabled() && !rejected && receipt.createdAt >= autoReceiptFrom()) {
        try {
          const posted = await postGoodsReceipt(receipt.id, projectId, { id: req.user!.id, name: req.user!.name });
          res.json({ ...posted, autoPosted: true });
          return;
        } catch (error) {
          const note = error instanceof ReceiptPostError ? error.body : { error: 'Automatic posting failed' };
          if (!(error instanceof ReceiptPostError)) console.error('[GRN] Automatic post failed, it can be posted by hand:', error);
          res.json({ ...result, autoPosted: false, autoPostNote: note });
          return;
        }
      }
      res.json(result);
    } catch (error) {
      next(error);
    }
  },
);

// GET /:id/checklist — the final checklist (request, quotation, vendor path, PO, gate pass,
// proof, inspection, items) that must be complete before the goods can go into inventory.
router.get(
  '/:id/checklist',
  rbacMiddleware(Permission.MANAGE_INVENTORY),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const checklist = await goodsReceiptChecklist(req.params.id, requireProjectId(req));
      if (!checklist) {
        res.status(404).json({ error: 'Goods receipt not found' });
        return;
      }
      res.json(checklist);
    } catch (error) {
      next(error);
    }
  },
);

/**
 * Automatic receipts and posting. On unless AUTO_RECEIPT=false, so it can be switched off without
 * a deploy of new code.
 */
export const autoReceiptEnabled = () => process.env.AUTO_RECEIPT !== 'false';

/**
 * Only gate passes and receipts made on or after this moment are handled automatically. Everything
 * that already exists keeps the manual way, even if it is inspected or given a photo later.
 * AUTO_RECEIPT_FROM (an ISO date) overrides the default.
 */
const AUTO_RECEIPT_DEFAULT_FROM = '2027-01-02T14:30:40+05:30';
export const autoReceiptFrom = () => {
  const from = new Date(process.env.AUTO_RECEIPT_FROM || AUTO_RECEIPT_DEFAULT_FROM);
  return Number.isNaN(from.getTime()) ? new Date(AUTO_RECEIPT_DEFAULT_FROM) : from;
};

/**
 * Open the goods receipt for a material gate pass by itself, with the gate pass quantities, so
 * nobody types them again. It only acts when everything a manual receipt needs is in place
 * (approved PO, approved gate pass with photo, every line on the PO, nothing above what is still
 * to receive); otherwise it does nothing and the receipt is made by hand as before. Never throws.
 */
export async function createReceiptFromGatePass(gatePassId: string, projectId: string, user: { id: string }) {
  try {
    if (!autoReceiptEnabled()) return null;
    const gatePass = await prisma.gatePass.findFirst({
      where: { id: gatePassId, projectId, deletedAt: null, status: 'APPROVED', poId: { not: null } },
      include: { items: true },
    });
    if (!gatePass?.poId || !gatePass.photoProofPath || gatePass.items.length === 0) return null;
    if (gatePass.createdAt < autoReceiptFrom()) return null; // an older pass is received by hand
    const existing = await prisma.goodsReceipt.findFirst({ where: { gatePassId: gatePass.id, deletedAt: null }, select: { id: true } });
    if (existing) return null;
    const po = await prisma.purchaseOrder.findFirst({ where: { id: gatePass.poId, projectId, deletedAt: null }, include: { items: true } });
    if (!po || isUmbrellaContract(po) || !['APPROVED', 'PARTIALLY_DELIVERED'].includes(po.status)) return null;

    const { accepted, pending } = await receivedByPo(po.id);
    const lines: { poLine: (typeof po.items)[number]; qty: number; unit: string | null }[] = [];
    for (const item of gatePass.items) {
      const hit = findLine(po.items, item) ?? findLine(po.items.map(recordedLine), item);
      const poLine = hit && po.items.find((line) => line.id === hit.id);
      if (!poLine || lines.some((l) => l.poLine.id === poLine.id)) return null;
      const qty = Number(item.quantity);
      const already = (accepted.get(poLine.id) ?? accepted.get(poLine.materialName.toLowerCase()) ?? 0) + (pending.get(poLine.id) ?? pending.get(poLine.materialName.toLowerCase()) ?? 0);
      if (!(qty > 0) || already + qty > Number(poLine.quantity) + 0.01) return null;
      lines.push({ poLine, qty, unit: item.unit ?? poLine.unit ?? null });
    }

    const typed = new Map<string, InventoryItemType>();
    for (const { poLine, qty } of lines) {
      typed.set(poLine.id, (await suggestItemType(prisma, projectId, { materialName: poLine.materialName, quantity: qty, itemId: poLine.itemId, specification: poLine.specification })) as InventoryItemType);
    }
    const receiptNumber = await generateReceiptNumber(projectId);
    const receipt = await prisma.goodsReceipt.create({
      data: {
        projectId,
        poId: po.id,
        gatePassId: gatePass.id,
        receiptNumber,
        status: GoodsReceiptStatus.PENDING_INSPECTION,
        createdBy: user.id,
        items: {
          create: lines.map(({ poLine, qty, unit }) => ({
            poItemId: poLine.id,
            materialName: poLine.materialName,
            itemId: poLine.itemId ?? null,
            specification: poLine.specification ?? null,
            unit,
            deliveredQty: qty,
            itemType: typed.get(poLine.id) ?? InventoryItemType.CONSUMABLE,
          })),
        },
      },
      include: receiptInclude,
    });
    await logAudit({
      userId: user.id,
      action: AuditAction.CREATE,
      entityType: 'GOODS_RECEIPT',
      entityId: receipt.id,
      projectId,
      newValue: { receiptNumber, poId: po.id, gatePassId: gatePass.id, automatic: true },
    });
    notifyAllHeads(projectId, {
      entityType: 'GOODS_RECEIPT',
      entityId: receipt.id,
      title: 'Goods Receipt Ready To Inspect',
      body: `${receiptNumber} was opened for ${po.poNumber} (gate pass ${gatePass.passNumber})`,
      url: '/inventory',
    }).catch((error) => console.error('[Push] Goods receipt notification error:', error));
    return receipt;
  } catch (error) {
    console.error('[GRN] Automatic receipt failed, it can be made by hand:', error);
    return null;
  }
}

/** A refusal from posting a receipt: the HTTP status and body the route answers with. */
export class ReceiptPostError extends Error {
  constructor(
    public status: number,
    public body: Record<string, unknown>,
  ) {
    super(String(body.error ?? 'Goods receipt could not be posted'));
  }
}

/**
 * Post an inspected goods receipt to inventory (stock, assets, ledgers, PO status). Used by the
 * "Post to inventory" button and by the automatic post after a full accept.
 */
export async function postGoodsReceipt(receiptId: string, projectId: string, user: { id: string; name: string }) {
  const receipt = await prisma.goodsReceipt.findFirst({
    where: { id: receiptId, projectId, deletedAt: null },
    include: {
      items: { include: { poItem: true } },
      gatePass: { include: { invoice: true } },
      purchaseOrder: {
        include: {
          vendor: { select: { id: true, name: true, vendorCode: true } },
          quotation: { select: { quotationNumber: true, date: true } },
          createdByUser: { select: { id: true, name: true } },
          items: true,
        },
      },
      createdByUser: { select: { id: true, name: true } },
      inspectedByUser: { select: { id: true, name: true } },
    },
  });
  if (!receipt) {
    throw new ReceiptPostError(404, { error: 'Goods receipt not found' });
  }
  if (receipt.status !== GoodsReceiptStatus.READY_TO_POST) {
    throw new ReceiptPostError(400, { error: 'Only an inspected goods receipt can be posted to inventory' });
  }
  // Final checklist: nothing goes into inventory until the whole chain checks out.
  const checklist = await goodsReceiptChecklist(receipt.id, projectId);
  if (!checklist?.complete) {
    throw new ReceiptPostError(409, {
      error: 'The final checklist is not complete, so these goods cannot go into inventory yet',
      code: 'CHECKLIST_INCOMPLETE',
      checklist,
  });
  }
  // Services (labour, hire, transport...) are signed off here but never become stock.
  const lineItemIds = receipt.items.map((l) => l.itemId ?? l.poItem?.itemId).filter((id): id is string => !!id);
  const serviceItemIds = new Set(
    (await prisma.catalogItem.findMany({ where: { id: { in: lineItemIds }, kind: CatalogItemKind.SERVICE }, select: { id: true } })).map((i) => i.id),
  );

  const posted = await prisma.$transaction(async (tx) => {
    const claimed = await tx.goodsReceipt.updateMany({
      where: { id: receipt.id, status: GoodsReceiptStatus.READY_TO_POST },
      data: { status: GoodsReceiptStatus.POSTED, postedBy: user.id, postedAt: new Date() },
    });
    if (claimed.count !== 1) throw new Error('Goods receipt is already being posted or has changed');

    for (const line of receipt.items) {
      if (Number(line.acceptedQty) <= 0) continue;
      if (serviceItemIds.has(line.itemId ?? line.poItem?.itemId ?? '')) continue;
      const lineItemType = (line.itemType as InventoryItemType) || InventoryItemType.CONSUMABLE;
      // Matched by material code first (then merged-duplicate aliases, then name), so a
      // misspelt line still lands on the right stock item.
      const link = { itemId: line.itemId ?? line.poItem?.itemId ?? null, specification: line.specification ?? line.poItem?.specification ?? null };
      let inventoryItem = await findInventoryItemForMaterial(tx, projectId, line.materialName, link);
      if (inventoryItem && inventoryItem.itemType !== lineItemType) {
        throw new Error(`Item "${line.materialName}" already exists in inventory as ${inventoryItem.itemType.toLowerCase()}, but this receipt marks it as ${lineItemType.toLowerCase()}. Change the item type on this receipt to match, or rename the material.`);
      }
      if (!inventoryItem) {
        // ── B23: Use item-type-appropriate category, not hard-coded MATERIAL ──
        // Assets should get ASSET category (AST- prefix), consumables get
        // CONSUMABLE (CNS-), etc. This prevents all auto-created items from
        // getting MAT- SKUs regardless of their actual type.
        const autoCategory = lineItemType === InventoryItemType.ASSET ? 'ASSET' : 'CONSUMABLE';
        const catalogItem = link.itemId ? await tx.catalogItem.findUnique({ where: { id: link.itemId }, select: { code: true } }) : null;
        inventoryItem = await tx.inventoryItem.create({
          data: {
            projectId,
            // One stock item per catalog item + spec: "Steel - 12mm TMT Bar".
            name: lineLabel({ materialName: line.materialName, specification: link.specification }),
            sku: await generateInventorySku(tx, projectId, autoCategory),
            materialCode: catalogItem?.code ?? (await materialCodeForName(tx, projectId, line.materialName)),
            catalogItemId: link.itemId,
            specification: link.specification,
            category: guessItemType(line.materialName)?.category ?? autoCategory,
            unit: line.unit || 'nos',
            itemType: lineItemType,
            currentStock: 0,
            minStockLevel: 0,
          },
        });
      }
      // ── A18: Atomic stock increment ──
      // DB applies the delta, preventing lost updates when a stock issue
      // (or another GRN) touches this item concurrently. The resulting
      // balance is read back for the transaction log's balanceAfter.
      // Valued at the PO unit price (ex-GST: input GST is claimed, not stock cost).
      const moved = await applyInbound(
        tx,
        inventoryItem.id,
        Number(line.acceptedQty),
        line.poItem ? Number(line.poItem.unitPrice) : 0,
      );
      await tx.inventoryTransaction.create({
        data: {
          itemId: inventoryItem.id,
          gatePassId: receipt.gatePassId,
          goodsReceiptId: receipt.id,
          type: 'IN',
          quantity: line.acceptedQty,
          balanceAfter: moved.balance,
          unitCost: moved.unitCost,
          totalCost: moved.totalCost,
          userId: user.id,
          notes: `Accepted from ${receipt.receiptNumber}`,
        },
      });

      // If this is an ASSET-type item, generate individual asset records
      if (inventoryItem.itemType === InventoryItemType.ASSET) {
        const acceptedCount = Math.floor(Number(line.acceptedQty));
        const poItem = line.poItem;
        const po = receipt.purchaseOrder;
        const invoice = receipt.gatePass?.invoice ?? null;
        const unitPrice = poItem ? Number(poItem.unitPrice) : null;
        const gstRate = poItem ? Number(poItem.gstRate) : null;
        const gstAmount = unitPrice && gstRate ? unitPrice * gstRate / 100 : null;
        const totalCost = unitPrice && gstAmount ? unitPrice + gstAmount : unitPrice;

        for (let i = 0; i < acceptedCount; i++) {
          const assetId = await generateAssetId(tx, projectId);
          await tx.asset.create({
            data: {
              projectId,
              inventoryItemId: inventoryItem.id,
              assetId,
              status: AssetStatus.ACTIVE,
              location: 'Main Store',
              // Frozen purchase chain
              vendorName: po?.vendor?.name ?? null,
              vendorCode: po?.vendor?.vendorCode ?? null,
              quotationNumber: po?.quotation?.quotationNumber ?? null,
              quotationDate: po?.quotation?.date ?? null,
              poNumber: po?.poNumber ?? null,
              poDate: po?.date ?? null,
              poPaymentType: po?.paymentType ?? null,
              invoiceNumber: invoice?.invoiceNumber ?? null,
              invoiceDate: invoice?.date ?? null,
              unitPrice: unitPrice ?? null,
              gstRate: gstRate ?? null,
              gstAmount: gstAmount ?? null,
              totalCost: totalCost ?? null,
              poCreatedBy: po?.createdByUser?.name ?? null,
              receiptNumber: receipt.receiptNumber,
              receiptDate: receipt.createdAt,
              gatePassNumber: receipt.gatePass?.passNumber ?? null,
              receivedBy: receipt.inspectedByUser?.name ?? null,
              postedBy: user.name,
              // Live traceability links
              poId: po?.id ?? null,
              grnId: receipt.id,
              vendorId: po?.vendor?.id ?? null,
              quotationId: po?.quotationId ?? null,
              gatePassId: receipt.gatePassId,
            },
          });
          await tx.assetMovement.create({
            data: {
              assetId: (await tx.asset.findUnique({ where: { assetId }, select: { id: true } }))!.id,
              type: AssetMovementType.CREATED,
              toLocation: 'Main Store',
              toStatus: AssetStatus.ACTIVE,
              notes: `Created from ${receipt.receiptNumber} (PO: ${po?.poNumber ?? 'N/A'})`,
              userId: user.id,
            },
          });
        }
      }
    }
    if (receipt.gatePass?.invoiceId) {
      await tx.vendorInvoice.update({
        where: { id: receipt.gatePass.invoiceId },
        data: { stockStatus: 'RECEIVED' },
      });
    }

    // ── Mark the gate pass as DELIVERED so it is no longer counted as in-transit ──
    // Once a goods receipt is posted, the authorized shipment has been received;
    // keeping it APPROVED would cause the in-transit calculation to double-count
    // already-delivered quantities against the PO remaining quantity.
    if (receipt.gatePassId) {
      await tx.gatePass.update({
        where: { id: receipt.gatePassId },
        data: { status: GatePassStatus.DELIVERED },
      });
    }

    // ── A24: Update PO status inside the same transaction ──
    // Previously this was done after the transaction committed, so a
    // failure left the GRN POSTED but the PO in the wrong state.
    const allReceipts = await tx.goodsReceipt.findMany({
      where: { poId: receipt.poId, deletedAt: null, status: GoodsReceiptStatus.POSTED },
      select: { items: { select: { poItemId: true, materialName: true, acceptedQty: true } } },
    });
    const poItems = await tx.pOItem.findMany({
      where: { poId: receipt.poId },
      select: { id: true, materialName: true, quantity: true },
    });
    const acceptedByPoItemId = new Map<string, number>();
    const acceptedByName = new Map<string, number>();
    for (const r of allReceipts) {
      for (const item of r.items) {
        const qty = Number(item.acceptedQty);
        if (item.poItemId) {
          acceptedByPoItemId.set(item.poItemId, (acceptedByPoItemId.get(item.poItemId) ?? 0) + qty);
        }
        const name = item.materialName.toLowerCase();
        acceptedByName.set(name, (acceptedByName.get(name) ?? 0) + qty);
      }
    }
    const fullyReceived = poItems.every(
      (item) =>
        (item.id && acceptedByPoItemId.has(item.id)
          ? acceptedByPoItemId.get(item.id)!
          : acceptedByName.get(item.materialName.toLowerCase()) ?? 0) >= Number(item.quantity),
    );
    await tx.purchaseOrder.update({
      where: { id: receipt.poId },
      data: { status: fullyReceived ? 'DELIVERED' : 'PARTIALLY_DELIVERED' },
    });
    // No gate pass to carry an invoice link: once the PO is fully received, its
    // pending invoices are marked as received too.
    if (fullyReceived && !receipt.gatePass?.invoiceId) {
      await tx.vendorInvoice.updateMany({
        where: { poId: receipt.poId, projectId, deletedAt: null, stockStatus: 'PENDING' },
        data: { stockStatus: 'RECEIVED' },
      });
    }

    // ── Accounting: create a PURCHASE voucher for the goods received ──
    // Dr Purchase (consumables) / Dr Fixed Assets (asset items) + Dr Input GST, Cr Sundry Creditor
    // This posts the GRN to the general ledger so the books reflect the
    // inventory increase and the corresponding liability to the vendor.
    // Skipped when this PO's items were already posted to ledgers
    // individually via the PO "Post to Ledger" action — the payable and
    // expense are already booked, so an auto voucher would double-book.
    const itemLedgerPost = await tx.pOItemLedgerPost.findFirst({
      where: { poItem: { poId: receipt.poId } },
      select: { id: true },
    });
    const vendor = receipt.purchaseOrder?.vendor;
    if (vendor && itemLedgerPost) {
      console.warn(`[GRN] Skipping auto purchase voucher for GRN ${receipt.receiptNumber}: PO items were already posted to ledgers individually`);
    }

    // The vendor payable (Dr Purchase / Cr Vendor) is booked when the PO is
    // approved, so a GRN must not credit the vendor again. It only moves the
    // cost of received ASSET items from Purchase to Fixed Assets.
    const poAccrued = await hasPoAccrual(receipt.poId, tx);
    if (vendor && poAccrued && !itemLedgerPost) {
      const assetCost = receipt.items.reduce((sum, line) => {
        if ((line.itemType as InventoryItemType) !== InventoryItemType.ASSET) return sum;
        if (!line.poItem || Number(line.acceptedQty) <= 0) return sum;
        return sum + Number(line.poItem.unitPrice) * Number(line.acceptedQty);
      }, 0);
      const reclassAmount = Math.round(assetCost * 100) / 100;
      if (reclassAmount > 0) {
        let purchaseLedgerId = await findLedgerByName('Purchase', projectId);
        if (!purchaseLedgerId) {
          purchaseLedgerId = (
            await prisma.ledger.create({
              data: { projectId, name: 'Purchase', group: LedgerGroup.PURCHASE, linkedEntityType: 'NONE', openingBalance: 0, currentBalance: 0, isActive: true },
            })
          ).id;
        }
        let fixedAssetLedgerId = await findLedgerByName('Fixed Assets', projectId);
        if (!fixedAssetLedgerId) {
          fixedAssetLedgerId = (
            await prisma.ledger.create({
              data: { projectId, name: 'Fixed Assets', group: LedgerGroup.FIXED_ASSET, linkedEntityType: 'NONE', openingBalance: 0, currentBalance: 0, isActive: true },
            })
          ).id;
        }
        const ledgers = await prisma.ledger.findMany({ where: { id: { in: [purchaseLedgerId, fixedAssetLedgerId] }, projectId } });
        const ledgerMap = new Map(ledgers.map((l) => [l.id, { id: l.id, name: l.name, group: l.group, linkedEntityType: l.linkedEntityType, linkedEntityId: l.linkedEntityId }]));
        await postVoucher({
          projectId,
          jvNumber: await generateVoucherNumber(VoucherType.PURCHASE, projectId),
          voucherType: VoucherType.PURCHASE,
          voucherDate: new Date(),
          description: `GRN ${receipt.receiptNumber} - asset items moved to Fixed Assets`,
          totalDebit: reclassAmount,
          totalCredit: reclassAmount,
          entries: [
            { ledgerId: fixedAssetLedgerId, debit: reclassAmount, credit: 0, description: `Fixed Asset - GRN ${receipt.receiptNumber}` },
            { ledgerId: purchaseLedgerId, debit: 0, credit: reclassAmount, description: `Reclassify to Fixed Assets - GRN ${receipt.receiptNumber}` },
          ],
          ledgerMap,
          budgetHeadMap: new Map(),
          sourceInvoiceId: null,
          billSettlements: [],
          userId: user.id,
          tx,
        });
      }
    }

    if (vendor && !itemLedgerPost && !poAccrued) {
      const vendorLedgerId = await ensureVendorLedger(vendor.id, projectId);

      // Find or create Purchase ledger
      let purchaseLedgerId = await findLedgerByName('Purchase', projectId);
      if (!purchaseLedgerId) {
        const ledger = await prisma.ledger.create({
          data: {
            projectId,
            name: 'Purchase',
            group: LedgerGroup.PURCHASE,
            linkedEntityType: 'NONE',
            openingBalance: 0,
            currentBalance: 0,
            isActive: true,
          },
        });
        purchaseLedgerId = ledger.id;
      }

      // Find or create Fixed Assets ledger
      let fixedAssetLedgerId = await findLedgerByName('Fixed Assets', projectId);
      if (!fixedAssetLedgerId) {
        const ledger = await prisma.ledger.create({
          data: {
            projectId,
            name: 'Fixed Assets',
            group: LedgerGroup.FIXED_ASSET,
            linkedEntityType: 'NONE',
            openingBalance: 0,
            currentBalance: 0,
            isActive: true,
          },
        });
        fixedAssetLedgerId = ledger.id;
      }

      // Find GST ledgers (use IGST as fallback for all GST at GRN time)
      const igstLedgerId = await findLedgerByName(GST_LEDGER_NAMES.INPUT_IGST, projectId);
      const cgstLedgerId = await findLedgerByName(GST_LEDGER_NAMES.INPUT_CGST, projectId);
      const sgstLedgerId = await findLedgerByName(GST_LEDGER_NAMES.INPUT_SGST, projectId);

      // Build entries from GRN line items
      const voucherEntries: Array<{ ledgerId: string; debit: number; credit: number; description?: string }> = [];
      let totalTaxable = 0;
      let totalGst = 0;

      for (const line of receipt.items) {
        if (Number(line.acceptedQty) <= 0) continue;
        const poItem = line.poItem;
        if (!poItem) continue;

        const lineAmount = Number(poItem.unitPrice) * Number(line.acceptedQty);
        const lineGst = lineAmount * Number(poItem.gstRate) / 100;
        totalTaxable += lineAmount;
        totalGst += lineGst;

        const lineItemType = (line.itemType as InventoryItemType) || InventoryItemType.CONSUMABLE;
        const debitLedgerId = lineItemType === InventoryItemType.ASSET ? fixedAssetLedgerId : purchaseLedgerId;

        voucherEntries.push({
          ledgerId: debitLedgerId,
          debit: lineAmount,
          credit: 0,
          description: `${lineItemType === InventoryItemType.ASSET ? 'Fixed Asset' : 'Purchase'} - ${line.materialName}`,
        });
      }

      // Add GST entries — use CGST+SGST if both ledgers exist, otherwise IGST
      if (totalGst > 0) {
        if (cgstLedgerId && sgstLedgerId) {
          const halfGst = Math.round(totalGst / 2 * 100) / 100;
          const otherHalf = Math.round((totalGst - halfGst) * 100) / 100;
          voucherEntries.push({ ledgerId: cgstLedgerId, debit: halfGst, credit: 0, description: 'Input CGST' });
          voucherEntries.push({ ledgerId: sgstLedgerId, debit: otherHalf, credit: 0, description: 'Input SGST' });
        } else if (igstLedgerId) {
          voucherEntries.push({ ledgerId: igstLedgerId, debit: totalGst, credit: 0, description: 'Input IGST' });
        }
      }

      // Credit Vendor (total payable)
      const totalPayable = totalTaxable + totalGst;
      if (totalPayable > 0) {
        voucherEntries.push({
          ledgerId: vendorLedgerId,
          debit: 0,
          credit: totalPayable,
          description: `Payable to ${vendor.name} - GRN ${receipt.receiptNumber}`,
        });

        // Validate totals balance
        const totalDebit = voucherEntries.reduce((s, e) => s + e.debit, 0);
        const totalCredit = voucherEntries.reduce((s, e) => s + e.credit, 0);
        if (Math.abs(totalDebit - totalCredit) > 0.01) {
          // Adjust vendor credit to match debits (rounding safety)
          voucherEntries[voucherEntries.length - 1].credit = totalDebit;
        }

        // Fetch all ledgers for the ledgerMap
        const ledgerIds = voucherEntries.map((e) => e.ledgerId);
        const ledgers = await prisma.ledger.findMany({ where: { id: { in: ledgerIds }, projectId, deletedAt: null, isActive: true } });
        if (ledgers.length === ledgerIds.length) {
          const ledgerMap = new Map(ledgers.map((l) => [l.id, { id: l.id, name: l.name, group: l.group, linkedEntityType: l.linkedEntityType, linkedEntityId: l.linkedEntityId }]));

          const jvNumber = await generateVoucherNumber(VoucherType.PURCHASE, projectId);
          await postVoucher({
            projectId,
            jvNumber,
            voucherType: VoucherType.PURCHASE,
            voucherDate: new Date(),
            description: `GRN ${receipt.receiptNumber} - ${vendor.name}`,
            totalDebit,
            totalCredit,
            entries: voucherEntries,
            ledgerMap,
            budgetHeadMap: new Map(),
            sourceInvoiceId: receipt.gatePass?.invoiceId ?? null,
            billSettlements: [],
            userId: user.id,
            tx,
          });
        }
      }
    }

    return tx.goodsReceipt.findUnique({ where: { id: receipt.id }, include: receiptInclude });
  });

  await logAudit({
    userId: user.id,
    action: AuditAction.UPDATE,
    entityType: 'GOODS_RECEIPT',
    entityId: receipt.id,
    projectId,
    newValue: { status: GoodsReceiptStatus.POSTED, postedBy: user.id },
  });
  return posted;
}

router.post(
  '/:id/post',
  rbacMiddleware(Permission.MANAGE_INVENTORY),
  validateMiddleware(postGoodsReceiptSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      res.json(await postGoodsReceipt(req.params.id, projectId, { id: req.user!.id, name: req.user!.name }));
    } catch (error) {
      if (error instanceof ReceiptPostError) {
        res.status(error.status).json(error.body);
        return;
      }
      next(error);
    }
  },
);

export default router;
