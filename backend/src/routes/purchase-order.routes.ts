import { rejectIfStale } from '../utils/staleEdit';
import { Router, Response, NextFunction } from 'express';
import { Permission, PaymentStatus, POStatus, POPaymentType, AuditAction, UserRole, GoodsReceiptStatus, isAdminRole, isFirstLevelApproverRole, FIRST_LEVEL_APPROVER_ROLES, VoucherType, GST_LEDGER_NAMES, VendorType, MPRStatus, CatalogItemKind, catalogNameKey, lineKey, billableQuantity, needsEditAccess } from '@hospital-erp/shared';
import { createPOSchema, listPOsSchema, approvalActionSchema, editPOSchema, editUnapprovedPOSchema, regeneratePOSchema, changePOPaymentTypeSchema, createContractPOSchema, convertToContractSchema, isUmbrellaContract, createSubPOSchema, createPartPOSchema, updateContractTermsSchema } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { Prisma } from '@prisma/client';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { validateMiddleware } from '../middleware/validate';
import { catalogLinesMiddleware } from '../middleware/catalogLines';
import { logAudit } from '../services/audit.service';
import { notifyAdminsOfFlag } from '../services/duplicate.service';
import { checkEditAccess, isPoLocked } from '../services/edit-access.service';
import * as approvalService from '../services/approval.service';
import { HEAD_THEN_ADMIN_POLICY, headThenAdminSteps } from '../services/approval.service';
import { notifyApprovers } from '../services/push.service';
import { streamPurchaseOrderPdf } from '../services/purchase-order-pdf.service';
import { applySignatureToStep, PO_SIGNING_ROLES } from '../services/signature.service';
import { listProofFiles } from '../services/linked-files.service';
import { buildPoWithProof } from '../services/po-proof-pdf.service';
import { PassThrough } from 'stream';
import { ensureVendorLedger, findLedgerByName } from './ledger.routes';
import { postVoucher, generateVoucherNumber } from './voucher.routes';
import { getActiveAdminRoles, generatePONumber, createNonVendorPoFromMpr, findLivePoForMpr } from '../services/non-vendor-po.service';
import { hasPoAccrual, payableAfterDeductions } from '../services/po-accrual.service';
import { isPartPo, partPoBalance } from '../services/part-po.service';
import { syncChainDescription, chainDescription } from '../services/description-sync.service';
import { propagateFromPo, editsStandWithoutReapproval } from '../services/mpr-revision.service';
import { recordedLine } from '../utils/recordedWording';

import { paidThroughVouchers } from '../services/voucher-settlement.service';

const router = Router();
router.use(authMiddleware);

// ─── Helper: compute accepted quantities from posted Goods Receipts ───
// Keyed by poItemId for correct per-line tracking (a PO may have the same
// material on multiple lines at different rates). A material-name fallback map
// is also returned for legacy GR items that have no poItemId.
async function getAcceptedQuantitiesByPo(poId: string): Promise<{
  byPoItemId: Map<string, number>;
  byName: Map<string, number>;
}> {
  const receipts = await prisma.goodsReceipt.findMany({
    where: { poId, deletedAt: null, status: GoodsReceiptStatus.POSTED },
    select: { items: { select: { poItemId: true, materialName: true, acceptedQty: true } } },
  });
  const byPoItemId = new Map<string, number>();
  const byName = new Map<string, number>();
  for (const receipt of receipts) {
    for (const item of receipt.items) {
      const qty = Number(item.acceptedQty);
      if (item.poItemId) {
        byPoItemId.set(item.poItemId, (byPoItemId.get(item.poItemId) ?? 0) + qty);
      }
      const name = item.materialName.toLowerCase();
      byName.set(name, (byName.get(name) ?? 0) + qty);
    }
  }
  return { byPoItemId, byName };
}

// Lookup accepted qty for a PO item, preferring poItemId, falling back to name.
function acceptedForPoItem(
  acc: { byPoItemId: Map<string, number>; byName: Map<string, number> },
  item: { id?: string; materialName: string },
): number {
  if (item.id && acc.byPoItemId.has(item.id)) {
    return acc.byPoItemId.get(item.id)!;
  }
  return acc.byName.get(item.materialName.toLowerCase()) ?? 0;
}

// PO approver roles now include all dynamic admin roles (ADMIN_3, ADMIN_4, ...)
// via isAdminRole(). The fixed array is kept for backward compatibility with
// approval workflow step creation.

function isPoApprover(role: string): boolean {
  return isAdminRole(role) || isFirstLevelApproverRole(role);
}

/** A contract PO has no items of its own — item-level edits belong on its sub-POs. */
const CONTRACT_PO_ITEM_EDIT_ERROR =
  'This is a contract PO: it has no items. Edit the contract terms, or edit the individual sub-PO.';

/**
 * Generate a regenerated PO number: VGH-REGPO{originalNum}/{regenSeq}
 * e.g. original VGH-PO004 → first regen VGH-REGPO004/1, second VGH-REGPO004/2
 */
async function generateRegeneratedPONumber(parentPo: { poNumber: string; id: string }): Promise<string> {
  // The leading project code (VGH, ABC, ...) is carried over from the parent PO.
  const originalMatch = parentPo.poNumber.match(/^([A-Z][A-Z0-9]*)-(?:REGPO(\d+)\/\d+|PO(\d+))$/);
  const projectCode = originalMatch ? originalMatch[1] : 'VGH';
  const originalNum = originalMatch ? (originalMatch[2] ?? originalMatch[3]) : '001';
  const childCount = await prisma.purchaseOrder.count({
    where: { parentPoId: parentPo.id, regenerationNumber: { gt: 0 } },
  });
  return `${projectCode}-REGPO${originalNum}/${childCount + 1}`;
}

/**
 * Recalculate PO status based on accepted quantities vs ordered quantities.
 * Returns DELIVERED if all items are fully received, else PARTIALLY_DELIVERED.
 */
async function recalculatePoStatus(poId: string): Promise<string> {
  const acc = await getAcceptedQuantitiesByPo(poId);
  const poItems = await prisma.pOItem.findMany({
    where: { poId },
    select: { id: true, materialName: true, quantity: true },
  });
  const fullyReceived = poItems.every(
    (item) => acceptedForPoItem(acc, item) >= Number(item.quantity),
  );
  if (fullyReceived) return POStatus.DELIVERED;
  const anyAccepted = poItems.some((item) => acceptedForPoItem(acc, item) > 0);
  return anyAccepted ? POStatus.PARTIALLY_DELIVERED : POStatus.APPROVED;
}

const poInclude = {
  vendor: { select: { id: true, name: true, vendorCode: true, vendorType: true, phone: true, address: true, contactPersonName: true, contactPersonPhone: true } },
  quotation: {
    select: {
      id: true,
      quotationNumber: true,
      date: true,
      createdAt: true,
      items: { select: { recordedName: true, recordedSpecification: true, materialName: true, quantity: true, unit: true, unitPrice: true } },
      mpr: { select: { id: true, mprNumber: true, technicalRequirements: true, items: { select: { materialName: true, quantity: true, unit: true, estimatedRate: true } } } },
    },
  },
  mpr: { select: { id: true, mprNumber: true, technicalRequirements: true } },
  items: {
    include: {
      ledgerPosts: {
        include: {
          ledger: { select: { id: true, name: true } },
          journalVoucher: { select: { jvNumber: true } },
        },
      },
    },
  },
  createdByUser: { select: { id: true, name: true } },
  editedByUser: { select: { id: true, name: true } },
  parentPo: { select: { id: true, poNumber: true } },
  childPos: { where: { deletedAt: null }, select: { id: true, poNumber: true, regenerationNumber: true, status: true, grandTotal: true } },
  contractPo: { select: { id: true, poNumber: true, contractTitle: true, contractType: true } },
  subPos: {
    where: { deletedAt: null },
    orderBy: { createdAt: 'asc' as const },
    select: { id: true, poNumber: true, status: true, grandTotal: true, periodLabel: true, periodFrom: true, periodTo: true },
  },
  budgetHead: { select: { id: true, particulars: true } },
  advancePaymentRequests: {
    where: { deletedAt: null },
    select: {
      id: true,
      status: true,
      amount: true,
      requestNumber: true,
      type: true,
      payments: {
        where: { status: 'PAID' },
        select: { id: true, amount: true, date: true, mode: true },
      },
    },
  },
  approvalWorkflow: {
    include: {
      steps: {
        orderBy: { stepNumber: 'asc' as const },
        include: { approverUser: { select: { id: true, name: true, role: true } } },
      },
    },
  },
};

// GET / — list POs
router.get(
  '/',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(listPOsSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { page, pageSize, vendorId, status, search, minAmount, maxAmount, dateFilter, kind } = req.query as Record<string, unknown>;
      const pageNum = Number(page) || 1;
      const size = Number(pageSize) || 20;

      const where: Record<string, unknown> = { projectId, deletedAt: null };
      if (vendorId) where.vendorId = vendorId;
      if (status) where.status = status;
      if (kind === 'contract') where.AND = [{ OR: [{ isContract: true }, { contractPoId: { not: null } }] }];
      else if (kind === 'po') where.isContract = false;
      if (search) {
        where.OR = [
          { poNumber: { contains: String(search), mode: 'insensitive' } },
          { vendor: { name: { contains: String(search), mode: 'insensitive' } } },
        ];
      }

      // Amount range filter
      if (minAmount || maxAmount) {
        const range: Record<string, number> = {};
        if (minAmount) range.gte = Number(minAmount);
        if (maxAmount) range.lte = Number(maxAmount);
        where.grandTotal = range;
      }

      // Date range filter
      if (dateFilter) {
        const now = new Date();
        let start: Date | null = null;
        let end: Date | null = null;
        switch (String(dateFilter)) {
          case 'today':
            start = new Date(now); start.setHours(0, 0, 0, 0);
            end = new Date(now); end.setHours(23, 59, 59, 999);
            break;
          case 'this_week':
            start = new Date(now); start.setDate(now.getDate() - now.getDay()); start.setHours(0, 0, 0, 0);
            end = new Date(now); end.setHours(23, 59, 59, 999);
            break;
          case 'this_month':
            start = new Date(now.getFullYear(), now.getMonth(), 1);
            end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
            break;
          case 'last_month':
            start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
            end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
            break;
        }
        if (start && end) where.createdAt = { gte: start, lte: end };
      }

      const [data, total] = await Promise.all([
        prisma.purchaseOrder.findMany({
          where,
          include: poInclude,
          orderBy: { createdAt: 'desc' },
          skip: (pageNum - 1) * size,
          take: size,
        }),
        prisma.purchaseOrder.count({ where }),
      ]);

      // Which of these POs already have their vendor payable booked to the ledger
      const accrualRows = data.length
        ? await prisma.journalVoucher.findMany({
            where: { sourcePoId: { in: data.map((po) => po.id) }, deletedAt: null },
            select: { sourcePoId: true },
          })
        : [];
      const bookedPoIds = new Set(accrualRows.map((r) => r.sourcePoId));

      // Calculate paidToDate and amountToPayNow for each PO
      const dataWithPayments = data.map((po) => {
        const paidToDate = (po.advancePaymentRequests ?? []).reduce(
          (sum, pr) => sum + (pr.payments ?? []).reduce((s, p) => s + Number(p.amount), 0),
          0,
        );
        // Net Payable follows the same priority as the PDF:
        //   1. NET PAYABLE (when deductions exist) — po.netPayable = grandTotal - totalDeductions
        //   2. ADVANCE NOW PAY (when advance amount > 0) — po.advanceAmount
        //   3. GRAND TOTAL (fallback) — po.grandTotal
        const effectiveNetPayable =
          po.totalDeductions !== null && Number(po.totalDeductions) > 0
            ? Number(po.netPayable ?? po.grandTotal)
            : po.advanceAmount !== null && Number(po.advanceAmount) > 0
              ? Number(po.advanceAmount)
              : Number(po.grandTotal);
        const amountToPayNow = Math.max(0, effectiveNetPayable - paidToDate);
        return {
          ...po,
          paidToDate,
          amountToPayNow,
          payableBooked: bookedPoIds.has(po.id),
        };
      });

      res.json({
        data: dataWithPayments,
        pagination: { page: pageNum, pageSize: size, total, totalPages: Math.ceil(total / size) },
      });
    } catch (error) {
      next(error);
    }
  }
);

// GET /my-approved — the signed-in person's own POs among the 100 newest approved ones, for the
// "your PO was approved" pop-up. Only the few fields it shows; the list above carries whole PO chains.
router.get(
  '/my-approved',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const rows = await prisma.purchaseOrder.findMany({
        where: { projectId: requireProjectId(req), deletedAt: null, status: POStatus.APPROVED },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { id: true, poNumber: true, grandTotal: true, createdBy: true, vendor: { select: { name: true } } },
      });
      res.json({ data: rows.filter((po) => po.createdBy === req.user!.id) });
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id — get single PO
router.get(
  '/:id',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const record = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: poInclude,
      });
      if (!record) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      res.json({ ...record, payableBooked: await hasPoAccrual(record.id) });
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/delivery-trail — full delivery history for a PO
router.get(
  '/:id/delivery-trail',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        select: {
          id: true,
          poNumber: true,
          status: true,
          items: true,
          assets: {
            orderBy: { assetId: 'asc' },
            select: {
              id: true,
              assetId: true,
              status: true,
              location: true,
              serialNumber: true,
              totalCost: true,
              receiptNumber: true,
              inventoryItem: { select: { id: true, name: true } },
            },
          },
          // Receipts raised straight against the PO (no gate pass)
          goodsReceipts: {
            where: { deletedAt: null, gatePassId: null },
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              receiptNumber: true,
              status: true,
              createdAt: true,
              inspectedAt: true,
              postedAt: true,
              items: { select: { recordedName: true, recordedSpecification: true, materialName: true, deliveredQty: true, acceptedQty: true, rejectedQty: true, rejectionReason: true } },
            },
          },
          gatePasses: {
            where: { deletedAt: null },
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              passNumber: true,
              status: true,
              createdAt: true,
              otpApprovedAt: true,
              items: { select: { materialName: true, quantity: true, unit: true } },
              goodsReceipts: {
                select: {
                  id: true,
                  receiptNumber: true,
                  status: true,
                  inspectedAt: true,
                  postedAt: true,
                  items: {
                    select: {
                      recordedName: true, recordedSpecification: true, materialName: true,
                      deliveredQty: true,
                      acceptedQty: true,
                      rejectedQty: true,
                      rejectionReason: true,
                    },
                  },
                },
              },
            },
          },
        },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }

      // Build per-item summary using accepted quantities from posted receipts
      const acceptedMap = await getAcceptedQuantitiesByPo(po.id);
      const itemSummary = po.items.map((item) => {
        const ordered = Number(item.quantity);
        const accepted = acceptedForPoItem(acceptedMap, item);
        return {
          id: item.id,
          materialName: recordedLine(item).materialName,
          unit: item.unit,
          orderedQuantity: ordered,
          acceptedQuantity: accepted,
          remainingQuantity: Math.max(0, ordered - accepted),
        };
      });

      // Build delivery instances from gate passes
      const deliveries: Record<string, any>[] = po.gatePasses.map((gp) => ({
        gatePassId: gp.id,
        passNumber: gp.passNumber,
        gatePassStatus: gp.status,
        gatePassDate: gp.createdAt,
        approvedDate: gp.otpApprovedAt,
        items: gp.items.map((gpi) => ({
          materialName: gpi.materialName,
          deliveredQty: Number(gpi.quantity),
          unit: gpi.unit,
        })),
        goodsReceipts: gp.goodsReceipts.map((gr) => ({
          receiptNumber: gr.receiptNumber,
          receiptStatus: gr.status,
          inspectedAt: gr.inspectedAt,
          postedAt: gr.postedAt,
          items: gr.items.map((gri) => ({
            materialName: recordedLine(gri).materialName,
            deliveredQty: Number(gri.deliveredQty),
            acceptedQty: Number(gri.acceptedQty),
            rejectedQty: Number(gri.rejectedQty),
            rejectionReason: gri.rejectionReason,
          })),
        })),
      }));

      // Receipts with no gate pass appear as deliveries without a gate pass.
      for (const gr of po.goodsReceipts) {
        deliveries.push({
          gatePassId: null,
          passNumber: null,
          gatePassStatus: null,
          gatePassDate: gr.createdAt,
          approvedDate: null,
          items: gr.items.map((gri) => ({ materialName: recordedLine(gri).materialName, deliveredQty: Number(gri.deliveredQty), unit: null })),
          goodsReceipts: [
            {
              receiptNumber: gr.receiptNumber,
              receiptStatus: gr.status,
              inspectedAt: gr.inspectedAt,
              postedAt: gr.postedAt,
              items: gr.items.map((gri) => ({
                materialName: recordedLine(gri).materialName,
                deliveredQty: Number(gri.deliveredQty),
                acceptedQty: Number(gri.acceptedQty),
                rejectedQty: Number(gri.rejectedQty),
                rejectionReason: gri.rejectionReason,
              })),
            },
          ],
        });
      }

      res.json({
        poNumber: po.poNumber,
        poStatus: po.status,
        itemSummary,
        deliveries,
        assets: po.assets.map((a) => ({
          id: a.id,
          assetId: a.assetId,
          status: a.status,
          location: a.location,
          serialNumber: a.serialNumber,
          totalCost: a.totalCost ? Number(a.totalCost) : null,
          receiptNumber: a.receiptNumber,
          itemName: a.inventoryItem.name,
        })),
      });
    } catch (error) {
      next(error);
    }
  }
);
router.post(
  '/',
  rbacMiddleware(Permission.CREATE_PO),
  validateMiddleware(createPOSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { vendorId, quotationId, mprId, paymentType, paymentTerms, deliveryDate, budgetHeadId, advanceAmount, deductions, notes, referredBy } = req.body;

      const orderVendor = await prisma.vendor.findFirst({ where: { id: vendorId, projectId }, select: { vendorType: true } });
      if (!orderVendor) {
        res.status(400).json({ error: 'Vendor not found' });
        return;
      }

      // NON_VENDOR suppliers have no quotation: the PO is raised straight from
      // the approved Material Purchase Request with amount 0, and the amounts
      // are filled in by editing the PO afterwards.
      if (orderVendor.vendorType === VendorType.NON_VENDOR) {
        if (!mprId) {
          res.status(400).json({ error: 'Select the approved material request for this non-vendor purchase order' });
          return;
        }
        const mpr = await prisma.materialPurchaseRequest.findFirst({
          where: { id: mprId, projectId, deletedAt: null },
          select: { status: true, vendorId: true },
        });
        if (!mpr) {
          res.status(400).json({ error: 'Material Purchase Request not found' });
          return;
        }
        if (mpr.status !== MPRStatus.APPROVED) {
          res.status(400).json({ error: 'The Material Purchase Request must be approved before a purchase order can be raised' });
          return;
        }
        if (mpr.vendorId !== vendorId) {
          res.status(400).json({ error: 'Vendor does not match the vendor on the Material Purchase Request' });
          return;
        }
        const existingMprPo = await findLivePoForMpr(mprId);
        if (existingMprPo) {
          res.status(400).json({ error: `Purchase Order ${existingMprPo.poNumber} already exists for this request` });
          return;
        }
        const created = await createNonVendorPoFromMpr(mprId, projectId, req.user!.id);
        const nonVendorPo = created && await prisma.purchaseOrder.findUnique({ where: { id: created.id }, include: poInclude });
        res.status(201).json(nonVendorPo);
        return;
      }

      if (!quotationId) {
        res.status(400).json({ error: 'An approved quotation is required' });
        return;
      }
      // The budget head is optional here: it can be set later (change-budget-head).
      if (budgetHeadId) {
        const head = await prisma.budgetHead.findFirst({ where: { id: budgetHeadId, projectId, deletedAt: null }, select: { id: true } });
        if (!head) {
          res.status(400).json({ error: 'Budget head not found' });
          return;
        }
      }

      // Validate quotation exists, belongs to project, is approved, and matches vendor
      const quotation = await prisma.quotation.findFirst({
        where: { id: quotationId, projectId, deletedAt: null },
        include: { items: true, vendor: true },
      });
      if (!quotation) {
        res.status(400).json({ error: 'Quotation not found' });
        return;
      }
      if (quotation.status !== 'APPROVED') {
        res.status(400).json({ error: 'Only approved quotations can be converted to Purchase Orders' });
        return;
      }
      if (quotation.vendorId !== vendorId) {
        res.status(400).json({ error: 'Vendor does not match the quotation vendor' });
        return;
      }

      // Flag (never block) a second PO raised for work that already has one (same vendor, same
      // material, recent). The PO is still created; the response carries `duplicateWarning` and
      // the admins are told, with what was already paid.
      let duplicateFlag: { message: string; matches: Array<Record<string, unknown>> } | null = null;
      {
        const since = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
        const itemIds = quotation.items.map((i) => i.itemId).filter((v): v is string => !!v);
        const names = quotation.items.map((i) => i.materialName);
        const similar = await prisma.purchaseOrder.findMany({
          where: {
            projectId,
            vendorId,
            deletedAt: null,
            quotationId: { not: quotation.id },
            status: { notIn: [POStatus.DELETED, POStatus.CANCELLED, POStatus.REJECTED] },
            createdAt: { gte: since },
            items: { some: { OR: [...(itemIds.length ? [{ itemId: { in: itemIds } }] : []), ...names.map((n) => ({ materialName: { equals: n, mode: 'insensitive' as const } }))] } },
          },
          select: {
            id: true, poNumber: true, date: true, status: true, grandTotal: true,
            items: { select: { recordedName: true, recordedSpecification: true, materialName: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 5,
        });
        const paidRows = similar.length
          ? await prisma.paymentRequest.findMany({
              where: { deletedAt: null, status: PaymentStatus.PAID, OR: [{ poId: { in: similar.map((p) => p.id) } }, { invoice: { poId: { in: similar.map((p) => p.id) } } }] },
              select: { amount: true, poId: true, invoice: { select: { poId: true } } },
            })
          : [];
        if (similar.length > 0) {
          const matches = similar.map((p) => ({
            id: p.id,
            poNumber: p.poNumber,
            date: p.date,
            status: p.status,
            grandTotal: Number(p.grandTotal),
            paid: paidRows.filter((r) => (r.poId ?? r.invoice?.poId) === p.id).reduce((sum, r) => sum + Number(r.amount), 0),
            materials: p.items.map((i) => i.materialName),
          }));
          const list = matches.map((m) => `${m.poNumber} (₹${m.grandTotal.toLocaleString('en-IN')}, paid ₹${m.paid.toLocaleString('en-IN')})`).join(', ');
          duplicateFlag = { message: `A similar PO for this vendor already exists: ${list}.`, matches };
        }
      }

      // One live PO per quotation — after a re-edit/resend the quotation may
      // become APPROVED again while an earlier PO still references it; a
      // second conversion would create a duplicate PO for the same document.
      const existingPo = await prisma.purchaseOrder.findFirst({
        where: {
          quotationId: quotation.id,
          deletedAt: null,
          status: { notIn: ['DELETED', 'CANCELLED', 'REJECTED'] },
        },
        select: { poNumber: true },
      });
      if (existingPo) {
        res.status(400).json({ error: `Purchase Order ${existingPo.poNumber} already exists for this quotation` });
        return;
      }

      const poNumber = await generatePONumber(projectId);
      const totalAmount = Number(quotation.totalAmount);
      // Auto-calculate GST from per-item gstRate (copied from quotation items)
      const gst = quotation.items.reduce((sum, item) => sum + Number(item.amount) * Number(item.gstRate) / 100, 0);
      const grandTotal = totalAmount + gst;

      // ── Compute deductions (TDS, retention, advance adjustment, etc.) ──
      const deductionRows: { amount: number; reason: string }[] = Array.isArray(deductions) ? deductions : [];
      const totalDeductions = deductionRows.reduce((sum, d) => sum + Number(d.amount), 0);
      if (totalDeductions > grandTotal) {
        res.status(400).json({ error: `Total deductions (${totalDeductions}) cannot exceed PO grand total (${grandTotal})` });
        return;
      }
      const netPayable = grandTotal - totalDeductions;

      // Resolve the agreed advance amount based on payment type.
      // ADVANCE / FULL_PAYMENT require an advance amount (≤ grandTotal); AFTER_DELIVERY must have none.
      let resolvedAdvanceAmount: number | null;
      if (paymentType === POPaymentType.ADVANCE || paymentType === POPaymentType.FULL_PAYMENT) {
        const amt = Number(advanceAmount);
        if (!Number.isFinite(amt) || amt <= 0) {
          res.status(400).json({ error: 'Advance amount is required for advance / full payment POs' });
          return;
        }
        if (amt > grandTotal) {
          res.status(400).json({ error: `Advance amount cannot exceed PO grand total of ${grandTotal}` });
          return;
        }
        resolvedAdvanceAmount = amt;
      } else {
        resolvedAdvanceAmount = null;
      }

      // Create PO + approval workflow atomically so a rollback can't leave an
      // orphan workflow or a PO without its workflow linkage.
      const adminRoles = await getActiveAdminRoles(projectId);
      const { po, workflow } = await prisma.$transaction(async (tx) => {
        const po = await tx.purchaseOrder.create({
          data: {
            projectId,
            vendorId,
            quotationId,
            poNumber,
            status: POStatus.PENDING_APPROVAL,
            paymentType,
            advanceAmount: resolvedAdvanceAmount,
            paymentTerms: paymentTerms ?? null,
            deliveryDate: deliveryDate ? new Date(deliveryDate) : null,
            notes: (typeof notes === 'string' && notes.trim() ? notes : null) ?? (await chainDescription({ mprId, quotationId })),
            referredBy: typeof referredBy === 'string' && referredBy.trim() ? referredBy.trim() : null,
            totalAmount,
            gstAmount: gst,
            grandTotal,
            deductions: deductionRows.length > 0 ? deductionRows : Prisma.JsonNull,
            totalDeductions,
            netPayable,
            budgetHeadId: budgetHeadId ?? null,
            createdBy: req.user!.id,
            items: {
              create: quotation.items.map((item) => ({
                materialName: item.materialName,
                itemId: item.itemId,
                specification: item.specification,
                quantity: item.quantity,
                unit: item.unit,
                unitPrice: item.unitPrice,
                amount: item.amount,
                gstRate: item.gstRate,
              })),
            },
          },
          include: poInclude,
        });

        // Initiate approval workflow — one approval from any Admin (ADMIN or ADMIN_2).
        const workflow = await tx.approvalWorkflow.create({
          data: {
            entityType: 'PURCHASE_ORDER',
            entityId: po.id,
            projectId,
            status: 'VERIFICATION',
            currentStep: 0,
            minApprovers: 1,
            approvalPolicy: HEAD_THEN_ADMIN_POLICY,
            steps: {
              create: headThenAdminSteps(adminRoles),
            },
          },
          include: { steps: true },
        });

        await tx.purchaseOrder.update({
          where: { id: po.id },
          data: { approvalWorkflowId: workflow.id },
        });

        return { po, workflow };
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        projectId,
        newValue: { poNumber, vendorId, quotationId, totalAmount, grandTotal, paymentType, advanceAmount: resolvedAdvanceAmount, acknowledged: true },
      });

      // Notify all approvers via push notification (heads + dynamic admin roles)
      notifyApprovers(projectId, [...FIRST_LEVEL_APPROVER_ROLES] as UserRole[], {
        approvalId: workflow.id,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        title: 'New Approval Required',
        body: `Purchase Order ${poNumber} — ₹${grandTotal}`,
        url: `/pos?id=${po.id}`,
      }).catch((err) => console.error('[Push] PO notification error:', err));

      const result = await prisma.purchaseOrder.findUnique({
        where: { id: po.id },
        include: poInclude,
      });

      if (duplicateFlag) {
        void notifyAdminsOfFlag(projectId, req.user!.id, 'Possible duplicate PO', `${poNumber}: ${duplicateFlag.message} Please reconcile.`);
      }

      res.status(201).json({ ...result, duplicateWarning: duplicateFlag ? [duplicateFlag] : undefined });
    } catch (error) {
      next(error);
    }
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// Contract POs: one umbrella PO (approved once) + a sub-PO per billing period.
// A sub-PO is an ordinary PO row (contractPoId -> contract), so approval, goods
// receipt / service sign-off, invoice, payment, budget commitment and the vendor
// payable all work on it exactly as on any PO. The contract itself carries no
// items or amount (grandTotal 0) so nothing is double-counted.
// ═══════════════════════════════════════════════════════════════════════════

const DEAD_PO_STATUSES: string[] = [POStatus.DELETED, POStatus.REJECTED, POStatus.CANCELLED];
const COMMITTED_PO_STATUSES: string[] = [POStatus.APPROVED, POStatus.PARTIALLY_DELIVERED, POStatus.DELIVERED];

// POST /contracts — raise a contract PO (goes through the normal PO approval)
router.post(
  '/contracts',
  rbacMiddleware(Permission.CREATE_PO),
  validateMiddleware(createContractPOSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { vendorId, contractTitle, contractType, estimatedValue, contractStart, contractEnd, budgetHeadId, paymentTerms, notes, referredBy } = req.body;

      const vendor = await prisma.vendor.findFirst({ where: { id: vendorId, projectId, deletedAt: null }, select: { id: true } });
      if (!vendor) {
        res.status(400).json({ error: 'Vendor not found' });
        return;
      }
      if (budgetHeadId) {
        const head = await prisma.budgetHead.findFirst({ where: { id: budgetHeadId, projectId, deletedAt: null }, select: { id: true } });
        if (!head) {
          res.status(400).json({ error: 'Budget head not found' });
          return;
        }
      }
      if (contractStart && contractEnd && new Date(contractEnd) < new Date(contractStart)) {
        res.status(400).json({ error: 'Contract end date cannot be before the start date' });
        return;
      }

      const poNumber = await generatePONumber(projectId);
      const adminRoles = await getActiveAdminRoles(projectId);
      const { po, workflow } = await prisma.$transaction(async (tx) => {
        const po = await tx.purchaseOrder.create({
          data: {
            projectId,
            vendorId,
            poNumber,
            status: POStatus.PENDING_APPROVAL,
            paymentType: POPaymentType.AFTER_DELIVERY,
            paymentTerms: paymentTerms ?? null,
            notes: notes ?? null,
            referredBy: typeof referredBy === 'string' && referredBy.trim() ? referredBy.trim() : null,
            budgetHeadId: budgetHeadId ?? null,
            createdBy: req.user!.id,
            isContract: true,
            contractTitle,
            contractType: contractType || null,
            estimatedValue: estimatedValue === undefined ? null : estimatedValue,
            contractStart: contractStart ? new Date(contractStart) : null,
            contractEnd: contractEnd ? new Date(contractEnd) : null,
          },
        });
        const workflow = await tx.approvalWorkflow.create({
          data: {
            entityType: 'PURCHASE_ORDER',
            entityId: po.id,
            projectId,
            status: 'VERIFICATION',
            currentStep: 0,
            minApprovers: 1,
            approvalPolicy: HEAD_THEN_ADMIN_POLICY,
            steps: { create: headThenAdminSteps(adminRoles) },
          },
          include: { steps: true },
        });
        await tx.purchaseOrder.update({ where: { id: po.id }, data: { approvalWorkflowId: workflow.id } });
        return { po, workflow };
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        projectId,
        newValue: { poNumber, vendorId, isContract: true, contractTitle, contractType, estimatedValue, acknowledged: true },
      });

      notifyApprovers(projectId, [...FIRST_LEVEL_APPROVER_ROLES] as UserRole[], {
        approvalId: workflow.id,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        title: 'New Contract — Approval Required',
        body: `Contract ${poNumber} — ${contractTitle}`,
        url: `/pos?id=${po.id}`,
      }).catch((err) => console.error('[Push] Contract PO notification error:', err));

      res.status(201).json(await prisma.purchaseOrder.findUnique({ where: { id: po.id }, include: poInclude }));
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/convert-to-contract — turn an existing PO into a contract. The PO stays exactly as it
// is (items, amount, budget commitment, receipts, invoices, payments carry over untouched); it just
// becomes the contract's main PO, and sub-POs (<PO>-SUB01 ...) can be added until the contract is closed.
router.post(
  '/:id/convert-to-contract',
  rbacMiddleware(Permission.CREATE_PO),
  validateMiddleware(convertToContractSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { items: { select: { recordedName: true, recordedSpecification: true, materialName: true }, take: 1, orderBy: { createdAt: 'asc' } } },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (po.isContract) {
        res.status(400).json({ error: 'This purchase order is already a contract' });
        return;
      }
      if (po.contractPoId) {
        res.status(400).json({ error: 'A sub-PO cannot be converted into a contract' });
        return;
      }
      if (po.isSiteBillBatch) {
        res.status(400).json({ error: 'A site-bill reimbursement PO cannot be converted into a contract' });
        return;
      }
      if (DEAD_PO_STATUSES.includes(po.status)) {
        res.status(400).json({ error: 'A rejected, cancelled or deleted purchase order cannot be converted into a contract' });
        return;
      }

      const b = req.body;
      if (b.contractStart && b.contractEnd && new Date(b.contractEnd) < new Date(b.contractStart)) {
        res.status(400).json({ error: 'Contract end date cannot be before the start date' });
        return;
      }
      const contractTitle = (b.contractTitle as string | undefined)?.trim() || po.items[0]?.materialName || po.notes?.slice(0, 200) || po.poNumber;

      const updated = await prisma.purchaseOrder.update({
        where: { id: po.id },
        data: {
          isContract: true,
          contractTitle,
          contractType: b.contractType || null,
          estimatedValue: b.estimatedValue === undefined ? null : b.estimatedValue,
          contractStart: b.contractStart ?? po.date,
          contractEnd: b.contractEnd ?? null,
        },
        include: poInclude,
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        projectId,
        oldValue: { isContract: false },
        newValue: { isContract: true, convertedToContract: true, contractTitle, grandTotal: Number(po.grandTotal), acknowledged: true },
      });

      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/attach-to-contract — make an existing PO a sub-PO of an approved contract.
// Body: { contractId }. Only the link changes: the PO keeps its number, items, approval,
// budget commitment, vendor and payments, which now sit under the contract. The contract
// itself carries no amount (grandTotal 0), so nothing is counted twice. The vendor may differ
// from the contract's vendor.
router.post(
  '/:id/attach-to-contract',
  rbacMiddleware(Permission.CREATE_PO),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const contractId = typeof req.body?.contractId === 'string' ? req.body.contractId : '';
      if (!contractId) {
        res.status(400).json({ error: 'Choose the contract PO to attach to' });
        return;
      }
      if (contractId === req.params.id) {
        res.status(400).json({ error: 'A purchase order cannot be attached to itself' });
        return;
      }

      const [po, contract] = await Promise.all([
        prisma.purchaseOrder.findFirst({
          where: { id: req.params.id, projectId, deletedAt: null },
          select: { id: true, poNumber: true, vendorId: true, status: true, isContract: true, contractPoId: true, isSiteBillBatch: true },
        }),
        prisma.purchaseOrder.findFirst({
          where: { id: contractId, projectId, deletedAt: null, isContract: true },
          select: { id: true, poNumber: true, vendorId: true, status: true, contractClosedAt: true },
        }),
      ]);
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (!contract) {
        res.status(404).json({ error: 'Contract not found. Pick a contract PO of this project.' });
        return;
      }
      if (po.isContract) {
        res.status(400).json({ error: 'A contract cannot be attached under another contract' });
        return;
      }
      if (po.contractPoId) {
        res.status(400).json({ error: po.contractPoId === contract.id ? 'This PO is already a sub-PO of this contract' : 'This PO is already a sub-PO of another contract' });
        return;
      }
      if (po.isSiteBillBatch) {
        res.status(400).json({ error: 'A site-bill reimbursement PO cannot be attached to a contract' });
        return;
      }
      if (DEAD_PO_STATUSES.includes(po.status)) {
        res.status(400).json({ error: 'A rejected, cancelled or deleted purchase order cannot be attached to a contract' });
        return;
      }
      if (!COMMITTED_PO_STATUSES.includes(contract.status)) {
        res.status(400).json({ error: 'Sub-POs can only be attached to an approved contract' });
        return;
      }
      if (contract.contractClosedAt) {
        res.status(400).json({ error: 'This contract is closed. Reopen it before attaching more sub-POs' });
        return;
      }

      const updated = await prisma.purchaseOrder.update({
        where: { id: po.id },
        data: { contractPoId: contract.id },
        include: poInclude,
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        projectId,
        oldValue: { contractPoId: null },
        newValue: { contractPoId: contract.id, contractPoNumber: contract.poNumber, attachedAsSubPo: true, vendorId: po.vendorId, contractVendorId: contract.vendorId, acknowledged: true },
      });

      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/part-balance — how much of a PO is still unpaid and not covered by a sub-PO.
router.get(
  '/:id/part-balance',
  rbacMiddleware(Permission.CREATE_PO),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({ where: { id: req.params.id, projectId, deletedAt: null } });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      res.json(await partPoBalance(po));
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/part-pos — raise the next part-payment sub-PO (<PO>-SUB01 ...) of an approved normal PO.
// Own approval and payment, but no extra budget commitment / vendor payable (see part-po.service.ts).
router.post(
  '/:id/part-pos',
  rbacMiddleware(Permission.CREATE_PO),
  validateMiddleware(createPartPOSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const main = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { items: { orderBy: { createdAt: 'asc' } } },
      });
      if (!main) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (main.isContract || main.parentPoId || main.contractPoId || main.isSiteBillBatch) {
        res.status(400).json({ error: 'Balance sub-POs can only be raised on a normal purchase order' });
        return;
      }
      if (!COMMITTED_PO_STATUSES.includes(main.status)) {
        res.status(400).json({ error: 'Sub-POs can only be raised against an approved purchase order' });
        return;
      }

      const amount = Math.round(Number(req.body.amount) * 100) / 100;
      const balance = await partPoBalance(main);
      if (amount > balance.remaining) {
        res.status(400).json({ error: `Amount (${amount}) exceeds the balance of ${balance.remaining} left on ${main.poNumber}` });
        return;
      }
      const paymentType: string = req.body.paymentType ?? POPaymentType.FULL_PAYMENT;
      let advanceAmount: number | null = null;
      if (paymentType === POPaymentType.ADVANCE || paymentType === POPaymentType.FULL_PAYMENT) {
        advanceAmount = paymentType === POPaymentType.FULL_PAYMENT ? amount : Number(req.body.advanceAmount);
        if (!Number.isFinite(advanceAmount) || advanceAmount <= 0 || advanceAmount > amount) {
          res.status(400).json({ error: 'Advance amount must be more than 0 and not more than the sub-PO amount' });
          return;
        }
      }

      // The sub-PO lists the main PO's materials (same names, quantities, units); the sub-PO amount is
      // spread over them in proportion to each line's value, so the lines add up to the amount exactly.
      const weights = main.items.map((i) => Number(i.amount) * (1 + Number(i.gstRate ?? 0) / 100));
      const weightSum = weights.reduce((s, w) => s + w, 0);
      let subItems: { materialName: string; itemId?: string | null; specification?: string | null; quantity: number; unit: string | null; unitPrice: number; amount: number; gstRate: number }[];
      if (main.items.length === 0 || weightSum <= 0) {
        subItems = [{ materialName: `Balance payment of ${main.poNumber}`, quantity: 1, unit: 'lot', unitPrice: amount, amount, gstRate: 0 }];
      } else {
        let assigned = 0;
        subItems = main.items.map((i, idx) => {
          const isLast = idx === main.items.length - 1;
          const lineAmount = isLast ? Math.round((amount - assigned) * 100) / 100 : Math.round(((amount * weights[idx]) / weightSum) * 100) / 100;
          assigned += lineAmount;
          const qty = Number(i.quantity);
          return {
            materialName: i.materialName,
            itemId: i.itemId,
            specification: i.specification,
            quantity: qty,
            unit: i.unit,
            unitPrice: qty > 0 ? Math.round((lineAmount / qty) * 100) / 100 : lineAmount,
            amount: lineAmount,
            gstRate: 0,
          };
        });
      }

      const adminRoles = await getActiveAdminRoles(projectId);
      const existingCount = await prisma.purchaseOrder.count({ where: { parentPoId: main.id, regenerationNumber: 0 } });
      let created: { id: string; poNumber: string; approvalWorkflowId: string | null } | null = null;
      for (let attempt = 0; attempt < 5 && !created; attempt++) {
        const poNumber = `${main.poNumber}-SUB${String(existingCount + 1 + attempt).padStart(2, '0')}`;
        try {
          created = await prisma.$transaction(async (tx) => {
            const sub = await tx.purchaseOrder.create({
              data: {
                projectId,
                vendorId: main.vendorId,
                poNumber,
                status: POStatus.PENDING_APPROVAL,
                paymentType,
                advanceAmount,
                paymentTerms: req.body.paymentTerms ?? main.paymentTerms ?? null,
                notes: req.body.notes ?? null,
                referredBy: main.referredBy,
                totalAmount: amount,
                gstAmount: 0,
                grandTotal: amount,
                totalDeductions: 0,
                netPayable: amount,
                budgetHeadId: main.budgetHeadId,
                phaseId: main.phaseId,
                createdBy: req.user!.id,
                parentPoId: main.id,
                regenerationNumber: 0,
                items: {
                  create: subItems,
                },
              },
            });
            const workflow = await tx.approvalWorkflow.create({
              data: {
                entityType: 'PURCHASE_ORDER',
                entityId: sub.id,
                projectId,
                status: 'VERIFICATION',
                currentStep: 0,
                minApprovers: 1,
                approvalPolicy: HEAD_THEN_ADMIN_POLICY,
                steps: { create: headThenAdminSteps(adminRoles) },
              },
            });
            await tx.purchaseOrder.update({ where: { id: sub.id }, data: { approvalWorkflowId: workflow.id } });
            return { id: sub.id, poNumber, approvalWorkflowId: workflow.id };
          });
        } catch (err) {
          const duplicate = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
          if (!duplicate) throw err;
        }
      }
      if (!created) {
        res.status(409).json({ error: 'Could not allocate a sub-PO number, please try again' });
        return;
      }

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PURCHASE_ORDER',
        entityId: created.id,
        projectId,
        newValue: { poNumber: created.poNumber, partOfPoId: main.id, partOfPoNumber: main.poNumber, amount, paymentType },
      });

      notifyApprovers(projectId, [...FIRST_LEVEL_APPROVER_ROLES] as UserRole[], {
        approvalId: created.approvalWorkflowId ?? '',
        entityType: 'PURCHASE_ORDER',
        entityId: created.id,
        title: 'New Approval Required',
        body: `Sub-PO ${created.poNumber} (${main.poNumber}) — ₹${amount}`,
        url: `/pos?id=${created.id}`,
      }).catch((err) => console.error('[Push] Part sub-PO notification error:', err));

      res.status(201).json(await prisma.purchaseOrder.findUnique({ where: { id: created.id }, include: poInclude }));
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/sub-pos — raise the sub-PO for one billing period of an approved contract.
// Same vendor/budget as the contract, amounts entered per period (no cap), own approval.
router.post(
  '/:id/sub-pos',
  rbacMiddleware(Permission.CREATE_PO),
  validateMiddleware(createSubPOSchema),
  // Contract billing lines (labour, hire, civil work) are services in the catalog.
  catalogLinesMiddleware({ kind: () => CatalogItemKind.SERVICE }),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const contract = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null, isContract: true },
      });
      if (!contract) {
        res.status(404).json({ error: 'Contract not found' });
        return;
      }
      if (!COMMITTED_PO_STATUSES.includes(contract.status)) {
        res.status(400).json({ error: 'Sub-POs can only be raised against an approved contract' });
        return;
      }
      if (contract.contractClosedAt) {
        res.status(400).json({ error: 'This contract is closed. Reopen it to raise more sub-POs' });
        return;
      }

      const { periodLabel, periodFrom, periodTo, paymentType, advanceAmount, paymentTerms, notes, items, deductions } = req.body;
      if (periodFrom && periodTo && new Date(periodTo) < new Date(periodFrom)) {
        res.status(400).json({ error: 'Period end cannot be before the period start' });
        return;
      }

      const budgetHeadId: string | null = req.body.budgetHeadId ?? contract.budgetHeadId ?? null;
      if (!budgetHeadId) {
        res.status(400).json({ error: 'Budget head is required' });
        return;
      }
      const head = await prisma.budgetHead.findFirst({ where: { id: budgetHeadId, projectId, deletedAt: null }, select: { id: true } });
      if (!head) {
        res.status(400).json({ error: 'Budget head not found' });
        return;
      }

      const lines = items as { materialName: string; itemId?: string | null; specification?: string | null; quantity: number; unit: string; unitPrice: number; gstRate: number }[];
      const totalAmount = lines.reduce((s, i) => s + billableQuantity(i.quantity, i.unit) * i.unitPrice, 0);
      const gstAmount = lines.reduce((s, i) => s + (billableQuantity(i.quantity, i.unit) * i.unitPrice * i.gstRate) / 100, 0);
      const grandTotal = totalAmount + gstAmount;

      const deductionRows: { amount: number; reason: string }[] = Array.isArray(deductions) ? deductions : [];
      const totalDeductions = deductionRows.reduce((s, d) => s + Number(d.amount), 0);
      if (totalDeductions > grandTotal) {
        res.status(400).json({ error: `Total deductions (${totalDeductions}) cannot exceed the sub-PO grand total (${grandTotal})` });
        return;
      }

      let resolvedAdvanceAmount: number | null = null;
      if (paymentType === POPaymentType.ADVANCE || paymentType === POPaymentType.FULL_PAYMENT) {
        const amt = Number(advanceAmount);
        if (!Number.isFinite(amt) || amt <= 0) {
          res.status(400).json({ error: 'Advance amount is required for advance / full payment' });
          return;
        }
        if (amt > grandTotal) {
          res.status(400).json({ error: `Advance amount cannot exceed the sub-PO grand total of ${grandTotal}` });
          return;
        }
        resolvedAdvanceAmount = amt;
      }

      const adminRoles = await getActiveAdminRoles(projectId);
      // Numbered <contract>-SUB01, -SUB02 ... (deleted ones keep their number); retry if two are raised at once.
      const existingCount = await prisma.purchaseOrder.count({ where: { contractPoId: contract.id } });
      let created: { id: string; poNumber: string; approvalWorkflowId: string | null } | null = null;
      for (let attempt = 0; attempt < 5 && !created; attempt++) {
        const poNumber = `${contract.poNumber}-SUB${String(existingCount + 1 + attempt).padStart(2, '0')}`;
        try {
          created = await prisma.$transaction(async (tx) => {
            const sub = await tx.purchaseOrder.create({
              data: {
                projectId,
                vendorId: contract.vendorId,
                poNumber,
                status: POStatus.PENDING_APPROVAL,
                paymentType,
                advanceAmount: resolvedAdvanceAmount,
                paymentTerms: paymentTerms ?? contract.paymentTerms ?? null,
                notes: notes ?? null,
                referredBy: contract.referredBy,
                totalAmount,
                gstAmount,
                grandTotal,
                deductions: deductionRows.length > 0 ? deductionRows : Prisma.JsonNull,
                totalDeductions,
                netPayable: grandTotal - totalDeductions,
                budgetHeadId,
                phaseId: contract.phaseId,
                createdBy: req.user!.id,
                contractPoId: contract.id,
                contractType: contract.contractType,
                periodLabel,
                periodFrom: periodFrom ? new Date(periodFrom) : null,
                periodTo: periodTo ? new Date(periodTo) : null,
                items: {
                  create: lines.map((i) => ({
                    materialName: i.materialName,
                    itemId: i.itemId ?? null,
                    specification: i.specification ?? null,
                    quantity: i.quantity,
                    unit: i.unit,
                    unitPrice: i.unitPrice,
                    amount: billableQuantity(i.quantity, i.unit) * i.unitPrice,
                    gstRate: i.gstRate,
                  })),
                },
              },
            });
            const workflow = await tx.approvalWorkflow.create({
              data: {
                entityType: 'PURCHASE_ORDER',
                entityId: sub.id,
                projectId,
                status: 'VERIFICATION',
                currentStep: 0,
                minApprovers: 1,
                approvalPolicy: HEAD_THEN_ADMIN_POLICY,
                steps: { create: headThenAdminSteps(adminRoles) },
              },
            });
            await tx.purchaseOrder.update({ where: { id: sub.id }, data: { approvalWorkflowId: workflow.id } });
            return { id: sub.id, poNumber, approvalWorkflowId: workflow.id };
          });
        } catch (err) {
          const duplicate = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
          if (!duplicate) throw err;
        }
      }
      if (!created) {
        res.status(409).json({ error: 'Could not allocate a sub-PO number, please try again' });
        return;
      }

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PURCHASE_ORDER',
        entityId: created.id,
        projectId,
        newValue: { poNumber: created.poNumber, contractPoId: contract.id, contractPoNumber: contract.poNumber, periodLabel, totalAmount, grandTotal, paymentType, acknowledged: true },
      });

      notifyApprovers(projectId, [...FIRST_LEVEL_APPROVER_ROLES] as UserRole[], {
        approvalId: created.approvalWorkflowId ?? '',
        entityType: 'PURCHASE_ORDER',
        entityId: created.id,
        title: 'New Approval Required',
        body: `Sub-PO ${created.poNumber} (${contract.poNumber}) — ₹${grandTotal}`,
        url: `/pos?id=${created.id}`,
      }).catch((err) => console.error('[Push] Sub-PO notification error:', err));

      res.status(201).json(await prisma.purchaseOrder.findUnique({ where: { id: created.id }, include: poInclude }));
    } catch (error) {
      next(error);
    }
  }
);

// PATCH /:id/contract-terms — edit the contract's own terms any time (estimate, dates, title,
// close / reopen). No re-approval: the estimate is indicative, each sub-PO is approved separately.
router.patch(
  '/:id/contract-terms',
  rbacMiddleware(Permission.CREATE_PO),
  validateMiddleware(updateContractTermsSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const contract = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null, isContract: true },
      });
      if (!contract) {
        res.status(404).json({ error: 'Contract not found' });
        return;
      }
      if (contract.status === POStatus.DELETED) {
        res.status(400).json({ error: 'Cannot edit a deleted contract' });
        return;
      }

      const b = req.body;
      if (b.budgetHeadId) {
        const head = await prisma.budgetHead.findFirst({ where: { id: b.budgetHeadId, projectId, deletedAt: null }, select: { id: true } });
        if (!head) {
          res.status(400).json({ error: 'Budget head not found' });
          return;
        }
      }
      const start = b.contractStart !== undefined ? b.contractStart : contract.contractStart;
      const end = b.contractEnd !== undefined ? b.contractEnd : contract.contractEnd;
      if (start && end && new Date(end) < new Date(start)) {
        res.status(400).json({ error: 'Contract end date cannot be before the start date' });
        return;
      }

      const data: Prisma.PurchaseOrderUncheckedUpdateInput = {};
      if (b.contractTitle !== undefined) data.contractTitle = b.contractTitle;
      if (b.contractType !== undefined) data.contractType = b.contractType || null;
      if (b.estimatedValue !== undefined) data.estimatedValue = b.estimatedValue;
      if (b.contractStart !== undefined) data.contractStart = b.contractStart;
      if (b.contractEnd !== undefined) data.contractEnd = b.contractEnd;
      if (b.budgetHeadId !== undefined) data.budgetHeadId = b.budgetHeadId;
      if (b.paymentTerms !== undefined) data.paymentTerms = b.paymentTerms || null;
      if (b.notes !== undefined) data.notes = b.notes || null;
      if (b.closed !== undefined) data.contractClosedAt = b.closed ? (contract.contractClosedAt ?? new Date()) : null;
      if (Object.keys(data).length === 0) {
        res.status(400).json({ error: 'Nothing to update' });
        return;
      }

      const updated = await prisma.purchaseOrder.update({ where: { id: contract.id }, data, include: poInclude });
      // The contract's description is its purchase's one description (no-op when it has no request behind it).
      if (b.notes !== undefined) await syncChainDescription({ poId: contract.id }, b.notes || null);

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PURCHASE_ORDER',
        entityId: contract.id,
        projectId,
        oldValue: {
          contractTitle: contract.contractTitle,
          contractType: contract.contractType,
          estimatedValue: contract.estimatedValue === null ? null : Number(contract.estimatedValue),
          contractStart: contract.contractStart,
          contractEnd: contract.contractEnd,
          closed: !!contract.contractClosedAt,
        },
        newValue: { ...b },
      });

      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/contract-summary — live totals for a contract: what has been raised, approved,
// paid and what is still to pay, with the sub-PO list. The estimate is shown for reference only.
router.get(
  '/:id/contract-summary',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const contract = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null, isContract: true },
        include: { vendor: { select: { id: true, name: true, vendorCode: true } } },
      });
      if (!contract) {
        res.status(404).json({ error: 'Contract not found' });
        return;
      }

      const subs = await prisma.purchaseOrder.findMany({
        where: { contractPoId: contract.id, projectId, deletedAt: null },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          poNumber: true,
          status: true,
          paymentType: true,
          grandTotal: true,
          totalDeductions: true,
          periodLabel: true,
          periodFrom: true,
          periodTo: true,
          date: true,
        },
      });
      // A contract converted from a PO keeps that PO's own amount: it is the contract's main row.
      const hasMain = Number(contract.grandTotal) > 0;
      const mainRow = hasMain
        ? {
            id: contract.id,
            poNumber: contract.poNumber,
            status: contract.status,
            paymentType: contract.paymentType,
            grandTotal: contract.grandTotal,
            totalDeductions: contract.totalDeductions,
            periodLabel: null,
            periodFrom: null,
            periodTo: null,
            date: contract.date,
          }
        : null;
      const allRows = mainRow ? [mainRow, ...subs] : subs;
      const ids = allRows.map((s) => s.id);
      const payments = ids.length
        ? await prisma.payment.findMany({
            where: {
              status: 'PAID',
              paymentRequest: { deletedAt: null, OR: [{ poId: { in: ids } }, { invoice: { poId: { in: ids } } }] },
            },
            select: { amount: true, paymentRequest: { select: { poId: true, invoice: { select: { poId: true } } } } },
          })
        : [];
      const paidBySub = new Map<string, number>();
      for (const p of payments) {
        const subId = p.paymentRequest?.poId ?? p.paymentRequest?.invoice?.poId;
        if (subId) paidBySub.set(subId, (paidBySub.get(subId) ?? 0) + Number(p.amount));
      }
      for (const id of ids) {
        const viaVouchers = await paidThroughVouchers(prisma, { poId: id });
        if (viaVouchers > 0) paidBySub.set(id, (paidBySub.get(id) ?? 0) + viaVouchers);
      }

      const rows = allRows.map((s) => {
        const grandTotal = Number(s.grandTotal);
        const payable = payableAfterDeductions(grandTotal, Number(s.totalDeductions ?? 0));
        const paid = paidBySub.get(s.id) ?? 0;
        const committed = COMMITTED_PO_STATUSES.includes(s.status);
        return {
          id: s.id,
          isMain: s.id === contract.id,
          poNumber: s.poNumber,
          status: s.status,
          paymentType: s.paymentType,
          periodLabel: s.periodLabel,
          periodFrom: s.periodFrom,
          periodTo: s.periodTo,
          date: s.date,
          grandTotal,
          netPayable: payable,
          paid,
          outstanding: committed ? Math.max(0, payable - paid) : 0,
        };
      });

      const sum = (list: typeof rows, pick: (r: (typeof rows)[number]) => number) => list.reduce((a, r) => a + pick(r), 0);
      const approved = rows.filter((r) => COMMITTED_PO_STATUSES.includes(r.status));
      const mainPo = rows.find((r) => r.isMain) ?? null;
      const pending = rows.filter((r) => r.status === POStatus.PENDING_APPROVAL);
      const approvedValue = sum(approved, (r) => r.grandTotal);
      const pendingValue = sum(pending, (r) => r.grandTotal);
      const estimatedValue = contract.estimatedValue === null ? null : Number(contract.estimatedValue);
      const raisedValue = approvedValue + pendingValue;

      res.json({
        contract: {
          id: contract.id,
          poNumber: contract.poNumber,
          status: contract.status,
          contractTitle: contract.contractTitle,
          contractType: contract.contractType,
          estimatedValue,
          contractStart: contract.contractStart,
          contractEnd: contract.contractEnd,
          contractClosedAt: contract.contractClosedAt,
          vendor: contract.vendor,
        },
        mainPo,
        totals: {
          subPoCount: rows.filter((r) => !r.isMain && !DEAD_PO_STATUSES.includes(r.status)).length,
          approvedValue,
          pendingValue,
          paid: sum(rows, (r) => r.paid),
          outstanding: sum(rows, (r) => r.outstanding),
          estimatedValue,
          remainingVsEstimate: estimatedValue === null ? null : estimatedValue - raisedValue,
          exceedsEstimate: estimatedValue !== null && raisedValue > estimatedValue,
        },
        subPos: rows,
      });
    } catch (error) {
      next(error);
    }
  }
);

// PATCH /:id — update PO notes (allowed for any status, including APPROVED/DELIVERED)
router.patch(
  '/:id',
  rbacMiddleware(Permission.CREATE_PO),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }

      if (rejectIfStale(req, res, 'purchase order', existing.updatedAt)) return;

      // DELETED POs are frozen — no edits allowed
      if (existing.status === POStatus.DELETED) {
        res.status(400).json({ error: 'Cannot edit a deleted purchase order' });
        return;
      }

      // Only notes/description and Referred By can be edited — allowed for ALL other statuses
      const data: Record<string, unknown> = {};
      if (req.body.notes !== undefined) data.notes = req.body.notes || null;
      if (req.body.referredBy !== undefined) {
        data.referredBy = typeof req.body.referredBy === 'string' && req.body.referredBy.trim() ? req.body.referredBy.trim() : null;
      }
      if (Object.keys(data).length === 0) {
        res.status(400).json({ error: 'Only description/notes and Referred By can be updated' });
        return;
      }

      const updated = await prisma.purchaseOrder.update({
        where: { id: existing.id },
        data,
        include: poInclude,
      });
      if (req.body.notes !== undefined) await syncChainDescription({ poId: existing.id }, req.body.notes);

      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// DELETE /:id — mark as DELETED (stays visible in list, excluded from counts/ledger)
router.delete(
  '/:id',
  rbacMiddleware(Permission.CREATE_PO),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      const isAdmin = isAdminRole(req.user!.role);
      // A contract that still has live sub-POs cannot be deactivated: they would be orphaned.
      if (existing.isContract) {
        const liveSubPos = await prisma.purchaseOrder.count({
          where: {
            contractPoId: existing.id,
            deletedAt: null,
            status: { notIn: [POStatus.DELETED, POStatus.REJECTED, POStatus.CANCELLED] },
          },
        });
        if (liveSubPos > 0) {
          res.status(400).json({ error: `This contract has ${liveSubPos} active sub-PO(s). Deactivate them first.` });
          return;
        }
      }
      const isCreator = existing.createdBy === req.user!.id;
      if (!isAdmin && !isCreator) {
        res.status(403).json({ error: 'Only the creator or an admin can deactivate this purchase order' });
        return;
      }
      if (!isAdmin && (existing.status === POStatus.APPROVED || existing.status === POStatus.PARTIALLY_DELIVERED || existing.status === POStatus.DELIVERED)) {
        res.status(400).json({ error: 'Only an admin can deactivate an approved, partially delivered, or delivered purchase order' });
        return;
      }
      if (existing.status === POStatus.DELETED) {
        res.status(400).json({ error: 'Purchase order is already deleted' });
        return;
      }

      // Deactivating reverses the vendor payable booked at approval. If items were
      // also moved to expense ledgers, those postings sit on top of it and must be
      // cancelled first (Vouchers page) — otherwise the books end up half-reversed.
      if (await hasPoAccrual(existing.id)) {
        const itemPost = await prisma.pOItemLedgerPost.findFirst({
          where: { poItem: { poId: existing.id } },
          select: { id: true },
        });
        if (itemPost) {
          res.status(400).json({
            error: 'Items of this PO were posted to expense ledgers. Cancel those vouchers first, then deactivate the PO.',
          });
          return;
        }
      }

      // ── Release committed budget when a PO is deleted ──
      // Only genuinely-committed statuses contribute to committedAmount
      // (APPROVED / PARTIALLY_DELIVERED / DELIVERED). Releasing here keeps the
      // cached total in sync with the source events and prevents deleted POs
      // from inflating the committed card on the budget head.
      const committedStatuses: string[] = [
        POStatus.APPROVED,
        POStatus.PARTIALLY_DELIVERED,
        POStatus.DELIVERED,
      ];
      const bhId = existing.budgetHeadId;
      if (bhId && committedStatuses.includes(existing.status) && !isPartPo(existing)) {
        await prisma.$transaction(async (tx) => {
          await tx.purchaseOrder.update({
            where: { id: existing.id },
            data: { status: POStatus.DELETED },
          });
          const head = await tx.budgetHead.findUnique({
            where: { id: bhId },
            select: { committedAmount: true },
          });
          if (head) {
            const release = Math.min(
              Number(existing.grandTotal),
              Number(head.committedAmount)
            );
            if (release > 0) {
              await tx.budgetHead.update({
                where: { id: bhId },
                data: { committedAmount: { decrement: release } },
              });
            }
          }
        });
      } else {
        await prisma.purchaseOrder.update({
          where: { id: existing.id },
          data: { status: POStatus.DELETED },
        });
      }

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.DELETE,
        entityType: 'PURCHASE_ORDER',
        entityId: existing.id,
        projectId,
        newValue: { status: 'DELETED', previousStatus: existing.status },
      });

      res.json({ message: 'Purchase order marked as deleted' });
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/approve — approve PO (Kaushal Sir or Vinod Sir)
router.post(
  '/:id/approve',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(approvalActionSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { approvalWorkflow: { include: { steps: true } } },
      });
      if (!po || !po.approvalWorkflow) {
        res.status(404).json({ error: 'Purchase order or approval workflow not found' });
        return;
      }

      // Prevent approving a deleted PO
      if (po.status === POStatus.DELETED) {
        res.status(400).json({ error: 'Cannot approve a deleted purchase order' });
        return;
      }

      // Check user is one of the PO approver roles (Admin or Admin 2)
      if (!isPoApprover(req.user!.role) && !approvalService.canOverride(req.user!)) {
        res.status(403).json({ error: 'Only Project Head, Head of Construction or Admin can approve purchase orders' });
        return;
      }

      // Find the step for this user's role
      const step = approvalService.findApprovableStep(po.approvalWorkflow.steps, req.user!);
      if (!step) {
        res.status(400).json({ error: 'No pending approval step for your role, or you may have already approved' });
        return;
      }

      // Check same person hasn't already approved
      const alreadyApproved = po.approvalWorkflow.steps.find(
        (s) => s.approverUserId === req.user!.id && s.status === 'APPROVED'
      );
      if (alreadyApproved && !approvalService.canOverride(req.user!)) {
        res.status(400).json({ error: 'You have already approved this purchase order' });
        return;
      }

      // The only thing that stops an approval is a missing amount. Budget head,
      // description and payment type can be filled in any time (no re-approval).
      // Contract POs carry no amount of their own, so they are never blocked.
      if (!isUmbrellaContract(po) && Number(po.grandTotal) <= 0) {
        res.status(400).json({ error: 'Enter the item prices on this purchase order (Edit) before approving it — the amount is 0', code: 'PO_AMOUNT_MISSING' });
        return;
      }

      // ── Budget overrun check: warn but allow approval with override reason ──
      // If committing this PO's grand total would exceed the budget head's allocated
      // amount, require a non-empty comment (override reason) from the approver.
      // An edited PO's commitment was already booked at edit time, so for it the
      // head's committed amount already includes this PO (nothing more is added).
      // A balance sub-PO adds no commitment (its main PO already holds the whole amount).
      if (po.budgetHeadId && !isPartPo(po)) {
        const head = await prisma.budgetHead.findFirst({
          where: { id: po.budgetHeadId, projectId, deletedAt: null },
          select: { allocatedAmount: true, committedAmount: true, particulars: true },
        });
        if (head) {
          const projectedCommitted = Number(head.committedAmount) + (po.editedAt ? 0 : Number(po.grandTotal));
          if (projectedCommitted > Number(head.allocatedAmount)) {
            if (!req.body.comments || req.body.comments.trim().length === 0) {
              res.status(400).json({
                error: `Budget overrun: approving this PO will push budget head "${head.particulars}" committed amount to ${projectedCommitted}, exceeding the allocated ${Number(head.allocatedAmount)}. Provide an override reason in the comments to proceed.`,
                code: 'BUDGET_OVERRUN',
                budget: {
                  budgetHead: head.particulars,
                  allocated: Number(head.allocatedAmount),
                  committed: Number(head.committedAmount),
                  afterApproval: projectedCommitted,
                },
              });
              return;
            }
          }
        }
      }

      // Approve the step
      const result = await approvalService.approve(step.id, req.user!.id, req.body.comments);

      // Digital signature: a step is signed when the person who decided it holds that step's own
      // role (Project Head, Head of Construction, Admin 1, Admin 2) — also when they are a super
      // admin. A super admin deciding someone else's step leaves it unsigned. Never blocks the approval.
      if (PO_SIGNING_ROLES.includes(req.user!.role)) {
        try {
          const mine = await prisma.approvalStep.findMany({
            where: {
              workflowId: po.approvalWorkflow.id,
              approverUserId: req.user!.id,
              approverRole: req.user!.role,
              status: 'APPROVED',
              digitallySigned: false,
            },
            select: { id: true },
          });
          for (const m of mine) await applySignatureToStep(m.id, req.user!.id);
        } catch (err) {
          console.error('[PO] Failed to apply digital signature:', err instanceof Error ? err.message : err);
        }
      }

      // Only update PO status to APPROVED when fully approved (2 approvals)
      if (result.isFullyApproved) {
        // If this PO was edited (has editedAt), recalculate status based on accepted quantities
        // An edited PO that matches what was delivered should be DELIVERED, not just APPROVED
        if (po.editedAt) {
          const newStatus = await recalculatePoStatus(po.id);
          await prisma.purchaseOrder.update({
            where: { id: po.id },
            data: { status: newStatus },
          });
        } else {
          await prisma.purchaseOrder.update({
            where: { id: po.id },
            data: { status: POStatus.APPROVED },
          });
        }

        // ── Finance integration: increase budget head committedAmount ──
        // Skip for edited POs: their commitment was already adjusted at edit time
        // (delta = newGrandTotal - oldGrandTotal). Adding grandTotal again here
        // would double-count and permanently inflate the committed budget.
        // A balance sub-PO skips both this and the payable below: its main PO already holds them.
        if (po.budgetHeadId && !po.editedAt && !isPartPo(po)) {
          // Atomic increment — DB applies the delta, preventing lost updates
          // when multiple POs against the same budget head are approved concurrently.
          await prisma.budgetHead.update({
            where: { id: po.budgetHeadId },
            data: { committedAmount: { increment: Number(po.grandTotal) } },
          });
        }
        // No ledger posting here: the books take the vendor's invoice amount, not the PO amount.
      }

      const updated = await prisma.purchaseOrder.findUnique({
        where: { id: po.id },
        include: poInclude,
      });
      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/reject — reject PO (Admin or Admin 2)
router.post(
  '/:id/reject',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(approvalActionSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { approvalWorkflow: { include: { steps: true } } },
      });
      if (!po || !po.approvalWorkflow) {
        res.status(404).json({ error: 'Purchase order or approval workflow not found' });
        return;
      }

      // Prevent rejecting a deleted PO
      if (po.status === POStatus.DELETED) {
        res.status(400).json({ error: 'Cannot reject a deleted purchase order' });
        return;
      }

      if (!isPoApprover(req.user!.role) && !approvalService.canOverride(req.user!)) {
        res.status(403).json({ error: 'Only Project Head, Head of Construction or Admin can reject purchase orders' });
        return;
      }

      const step = approvalService.findApprovableStep(po.approvalWorkflow.steps, req.user!);
      if (!step) {
        res.status(400).json({ error: 'No pending step for your role' });
        return;
      }

      const reason = req.body.reason || req.body.comments || 'Rejected';
      const result = await approvalService.reject(step.id, req.user!.id, reason);

      if (result.isFullyRejected) {
        await prisma.purchaseOrder.update({
          where: { id: po.id },
          data: { status: POStatus.REJECTED },
        });

        // ── Reverse commitment for edited POs on rejection ──
        // When an edited PO is rejected, the commitment that was adjusted at edit
        // time must be reversed. The remaining commitment for this PO is:
        //   grandTotal - paymentsAlreadyMadeAgainstThisPO
        // (payments already released part of the commitment via postVoucher;
        // GRNs no longer affect budget — they are inventory only.)
        if (po.budgetHeadId && po.editedAt) {
          const paymentsAgg = await prisma.payment.aggregate({
            where: { budgetHeadId: po.budgetHeadId, paymentRequest: { poId: po.id, deletedAt: null } },
            _sum: { amount: true },
          });
          const paidSoFar = (Number(paymentsAgg._sum.amount) || 0) + (await paidThroughVouchers(prisma, { poId: po.id }));
          const remainingCommitment = Number(po.grandTotal) - paidSoFar;
          if (remainingCommitment > 0) {
            // Atomic decrement — DB applies the delta.
            await prisma.budgetHead.update({
              where: { id: po.budgetHeadId },
              data: { committedAmount: { decrement: remainingCommitment } },
            });
          }
        }
      }

      const updated = await prisma.purchaseOrder.findUnique({
        where: { id: po.id },
        include: poInclude,
      });
      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/resubmit — send a REJECTED PO back for approval without editing it.
// Resets the approval workflow to fresh pending steps and flips the PO to
// PENDING_APPROVAL. Use edit-unapproved instead if the content must change.
router.post(
  '/:id/resubmit',
  rbacMiddleware(Permission.CREATE_PO),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (po.status !== POStatus.REJECTED) {
        res.status(400).json({ error: 'Only rejected purchase orders can be resubmitted for approval' });
        return;
      }

      const adminRoles = await getActiveAdminRoles(projectId);
      await prisma.$transaction(async (tx) => {
        // Rejecting an edited PO reversed its commitment (see /reject). Its
        // re-approval skips the commitment step, so restore it here.
        if (po.budgetHeadId && po.editedAt) {
          const paymentsAgg = await tx.payment.aggregate({
            where: { budgetHeadId: po.budgetHeadId, paymentRequest: { poId: po.id, deletedAt: null } },
            _sum: { amount: true },
          });
          const remainingCommitment =
            Number(po.grandTotal) - (Number(paymentsAgg._sum.amount) || 0) - (await paidThroughVouchers(tx, { poId: po.id }));
          if (remainingCommitment > 0) {
            await tx.budgetHead.update({
              where: { id: po.budgetHeadId },
              data: { committedAmount: { increment: remainingCommitment } },
            });
          }
        }

        await tx.purchaseOrder.update({
          where: { id: po.id },
          data: { status: POStatus.PENDING_APPROVAL },
        });

        if (po.approvalWorkflowId) {
          await tx.approvalStep.deleteMany({ where: { workflowId: po.approvalWorkflowId } });
          await tx.approvalWorkflow.update({
            where: { id: po.approvalWorkflowId },
            data: {
              status: 'VERIFICATION',
              currentStep: 0,
              approvalPolicy: HEAD_THEN_ADMIN_POLICY,
              steps: {
                create: headThenAdminSteps(adminRoles),
              },
            },
          });
        }
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        projectId,
        oldValue: { status: POStatus.REJECTED },
        newValue: { status: POStatus.PENDING_APPROVAL, resubmitted: true },
      });

      notifyApprovers(projectId, [...FIRST_LEVEL_APPROVER_ROLES] as UserRole[], {
        approvalId: po.approvalWorkflowId ?? '',
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        title: 'PO Resubmitted — Approval Required',
        body: `${po.poNumber} was resubmitted for approval`,
        url: `/pos?id=${po.id}`,
      }).catch((err) => console.error('[Push] PO resubmit notification error:', err));

      const updated = await prisma.purchaseOrder.findUnique({ where: { id: po.id }, include: poInclude });
      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

const PDF_ALLOWED_STATUSES: POStatus[] = [
  POStatus.APPROVED,
  POStatus.DELIVERED,
  POStatus.PARTIALLY_DELIVERED,
];

// GET /:id/pdf — generate and download PDF (approved POs only)
router.get(
  '/:id/pdf',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: {
          vendor: true,
          quotation: { select: { quotationNumber: true } },
          contractPo: { select: { poNumber: true, contractTitle: true } },
          parentPo: { select: { poNumber: true } },
          items: true,
          createdByUser: { select: { name: true } },
          approvalWorkflow: {
            include: {
              steps: {
                orderBy: { stepNumber: 'asc' as const },
                include: { approverUser: { select: { name: true, role: true } }, signature: { select: { imageData: true } } },
              },
            },
          },
          project: { select: { name: true, officeAddress: true, hospitalAddress: true, gstNumber: true, panNumber: true, logoUrl: true } },
        },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }

      // The PO document is only issued once it has been approved.
      if (!PDF_ALLOWED_STATUSES.includes(po.status as POStatus)) {
        res.status(409).json({
          error: 'PO PDF can be downloaded only after the PO is approved',
          code: 'PO_NOT_APPROVED',
        });
        return;
      }

      // ?proof=1 — the PO followed by every bill / photo / receipt of its chain, as one PDF.
      if (req.query.proof === '1' || req.query.proof === 'true') {
        const sink = new PassThrough();
        const chunks: Buffer[] = [];
        sink.on('data', (c: Buffer) => chunks.push(c));
        const done = new Promise<void>((resolve, reject) => {
          sink.on('end', resolve);
          sink.on('error', reject);
        });
        await streamPurchaseOrderPdf(sink, po);
        await done;
        const files = await listProofFiles(projectId, req.user!.role, po.id);
        const { pdf, included, skipped } = await buildPoWithProof(Buffer.concat(chunks), files);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${po.poNumber}-with-proof.pdf"`);
        res.setHeader('X-Proof-Included', String(included));
        res.setHeader('X-Proof-Skipped', String(skipped.length));
        res.setHeader('Access-Control-Expose-Headers', 'X-Proof-Included, X-Proof-Skipped, Content-Disposition');
        res.send(pdf);
        return;
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${po.poNumber}.pdf"`);
      await streamPurchaseOrderPdf(res as unknown as NodeJS.WritableStream, po);
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/gate-pass-eligible — check if PO is eligible for gate pass creation
router.get(
  '/:id/gate-pass-eligible',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        select: { id: true, status: true, createdBy: true },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      res.json({
        eligible: po.status === POStatus.APPROVED,
        status: po.status,
      });
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/edit-unapproved — edit a PENDING_APPROVAL or REJECTED PO (all fields editable)
router.post(
  '/:id/edit-unapproved',
  rbacMiddleware(Permission.CREATE_PO),
  validateMiddleware(editUnapprovedPOSchema),
  catalogLinesMiddleware(),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { items: true },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (rejectIfStale(req, res, 'purchase order', po.updatedAt)) return;
      if (isUmbrellaContract(po)) {
        res.status(400).json({ error: CONTRACT_PO_ITEM_EDIT_ERROR });
        return;
      }
      if (isPartPo(po)) {
        res.status(400).json({ error: 'A balance sub-PO cannot be edited. Delete it and raise a new one from the main PO.' });
        return;
      }
      const isApprovedPo = po.status === POStatus.APPROVED;
      if (po.status !== POStatus.PENDING_APPROVAL && po.status !== POStatus.REJECTED && !isApprovedPo) {
        res.status(400).json({ error: 'Only pending, rejected, or approved POs can be edited' });
        return;
      }
      // Editing an already-approved PO is an admin-only action; the PO returns
      // to PENDING_APPROVAL and must pass the approval workflow again.
      // Admins, Project Head and Head of Construction edit it in place: no new approval round.
      // Anyone else (e.g. a Supervisor) can edit too, but the PO then goes for approval again
      // at whatever stage it is in. A rejected PO is always re-submitted.
      // A Supervisor needs an approved edit-access request once a head has approved the PO; that
      // edit then stands like an admin's (no new approval round).
      const headApproved =
        po.status === POStatus.PENDING_APPROVAL && po.approvalWorkflowId
          ? (await prisma.approvalStep.count({ where: { workflowId: po.approvalWorkflowId, status: 'APPROVED' } })) > 0
          : false;
      const access = await checkEditAccess(req.user!, 'PURCHASE_ORDER', po.id, isPoLocked(po.status, headApproved));
      if (!access.ok) {
        res.status(403).json({ error: access.message, code: access.code });
        return;
      }
      const keepStanding = (editsStandWithoutReapproval(req.user!) || access.viaGrant) && po.status !== POStatus.REJECTED;
      const { paymentTerms, deliveryDate, items: newItems, deductions, notes, referredBy } = req.body;
      // The budget head is optional: omitted keeps the PO's current one (which may be none).
      const budgetHeadId: string | null = req.body.budgetHeadId ?? po.budgetHeadId ?? null;

      // Validate budget head exists and belongs to project
      if (budgetHeadId) {
        const budgetHead = await prisma.budgetHead.findFirst({
          where: { id: budgetHeadId, projectId, deletedAt: null },
        });
        if (!budgetHead) {
          res.status(400).json({ error: 'Budget head not found' });
          return;
        }
      }

      // Recalculate amounts from new items
      const totalAmount = newItems.reduce((sum: number, i: { quantity: number; unit?: string; unitPrice: number }) => sum + billableQuantity(i.quantity, i.unit) * i.unitPrice, 0);
      const gstAmount = newItems.reduce((sum: number, i: { quantity: number; unit?: string; unitPrice: number; gstRate: number }) => sum + (billableQuantity(i.quantity, i.unit) * i.unitPrice) * i.gstRate / 100, 0);
      const grandTotal = totalAmount + gstAmount;

      // ── Compute deductions ──
      // When the request omits deductions entirely, keep the PO's existing
      // deductions rather than silently clearing them.
      const deductionRows: { amount: number; reason: string }[] =
        deductions === undefined
          ? (Array.isArray(po.deductions) ? (po.deductions as { amount: number; reason: string }[]) : [])
          : (Array.isArray(deductions) ? deductions : []);
      const totalDeductions = deductionRows.reduce((sum, d) => sum + Number(d.amount), 0);
      if (totalDeductions > grandTotal) {
        res.status(400).json({ error: `Total deductions (${totalDeductions}) cannot exceed PO grand total (${grandTotal})` });
        return;
      }
      const netPayable = grandTotal - totalDeductions;

      // Payment type is editable here (keeps existing value when omitted).
      // ADVANCE / FULL_PAYMENT need an agreed advance amount ≤ grandTotal;
      // AFTER_DELIVERY carries none.
      const newPaymentType: string = req.body.paymentType ?? po.paymentType;
      let newAdvanceAmount: number | null;
      if (newPaymentType === POPaymentType.ADVANCE || newPaymentType === POPaymentType.FULL_PAYMENT) {
        // Full payment follows the edited total unless an amount is given.
        const amt = Number(req.body.advanceAmount ?? (newPaymentType === POPaymentType.FULL_PAYMENT ? grandTotal : po.advanceAmount ?? 0));
        if (!Number.isFinite(amt) || amt <= 0) {
          res.status(400).json({ error: 'Advance amount is required for advance / full payment POs' });
          return;
        }
        if (amt > grandTotal) {
          res.status(400).json({ error: `Advance amount (${amt}) cannot exceed the edited grand total (${grandTotal})` });
          return;
        }
        newAdvanceAmount = amt;
      } else {
        newAdvanceAmount = null;
      }

      // Snapshot old values for audit
      const oldValue = {
        paymentType: po.paymentType,
        paymentTerms: po.paymentTerms,
        deliveryDate: po.deliveryDate,
        budgetHeadId: po.budgetHeadId,
        items: po.items.map((i) => ({ materialName: i.materialName, quantity: Number(i.quantity), unitPrice: Number(i.unitPrice), gstRate: Number(i.gstRate ?? 0) })),
        totalAmount: Number(po.totalAmount),
        gstAmount: Number(po.gstAmount),
        grandTotal: Number(po.grandTotal),
      };

      const adminRoles = await getActiveAdminRoles(projectId);
      const result = await prisma.$transaction(async (tx) => {
        // Adjust budget head commitment if budget head or total changed. After this
        // edit the PO counts as committed (editedAt set, approval adds nothing), so a
        // PO that had committed nothing yet (never approved, never edited) books its
        // full total now instead of a delta.
        const committedBefore = po.status === POStatus.APPROVED || (po.status === POStatus.PENDING_APPROVAL && !!po.editedAt);
        if (!budgetHeadId) {
          // PO stays without a budget head
        } else if (!committedBefore) {
          await tx.budgetHead.update({
            where: { id: budgetHeadId },
            data: { committedAmount: { increment: grandTotal } },
          });
        } else if (po.budgetHeadId && po.budgetHeadId !== budgetHeadId) {
          // Old budget head: remove commitment
          await tx.budgetHead.update({
            where: { id: po.budgetHeadId },
            data: { committedAmount: { decrement: Number(po.grandTotal) } },
          });
          // New budget head: add commitment
          await tx.budgetHead.update({
            where: { id: budgetHeadId },
            data: { committedAmount: { increment: grandTotal } },
          });
        } else if (po.budgetHeadId === budgetHeadId) {
          // Same budget head — adjust by delta
          const delta = grandTotal - Number(po.grandTotal);
          if (delta !== 0) {
            await tx.budgetHead.update({
              where: { id: budgetHeadId },
              data: { committedAmount: { increment: delta } },
            });
          }
        } else if (!po.budgetHeadId) {
          // No previous budget head — add commitment to new one
          await tx.budgetHead.update({
            where: { id: budgetHeadId },
            data: { committedAmount: { increment: grandTotal } },
          });
        }

        // Delete existing items
        await tx.pOItem.deleteMany({ where: { poId: po.id } });

        // Create new items
        await tx.pOItem.createMany({
          data: newItems.map((i: { materialName: string; itemId?: string | null; specification?: string | null; quantity: number; unit: string; unitPrice: number; gstRate: number }) => ({
            poId: po.id,
            materialName: i.materialName,
            itemId: i.itemId ?? null,
            specification: i.specification ?? null,
            quantity: i.quantity,
            unit: i.unit,
            unitPrice: i.unitPrice,
            amount: billableQuantity(i.quantity, i.unit) * i.unitPrice,
            gstRate: i.gstRate,
          })),
        });

        // Update PO fields
        const updated = await tx.purchaseOrder.update({
          where: { id: po.id },
          data: {
            paymentType: newPaymentType,
            advanceAmount: newAdvanceAmount,
            paymentTerms: paymentTerms ?? null,
            deliveryDate: deliveryDate ? new Date(deliveryDate) : null,
            notes: notes === undefined ? po.notes : (notes || null),
            referredBy: referredBy === undefined ? po.referredBy : (typeof referredBy === 'string' && referredBy.trim() ? referredBy.trim() : null),
            budgetHeadId,
            totalAmount,
            gstAmount,
            grandTotal,
            deductions: deductionRows.length > 0 ? deductionRows : Prisma.JsonNull,
            totalDeductions,
            netPayable,
            editedAt: new Date(),
            editedBy: req.user!.id,
            ...(keepStanding ? {} : { status: POStatus.PENDING_APPROVAL }),
          },
          include: poInclude,
        });
        if (notes !== undefined) await syncChainDescription({ poId: po.id }, notes, tx as any);

        // Reset approval workflow if it exists
        if (!keepStanding && po.approvalWorkflowId) {
          await tx.approvalStep.deleteMany({ where: { workflowId: po.approvalWorkflowId } });
          await tx.approvalWorkflow.update({
            where: { id: po.approvalWorkflowId },
            data: {
              status: 'VERIFICATION',
              currentStep: 0,
              approvalPolicy: HEAD_THEN_ADMIN_POLICY,
              steps: {
                create: headThenAdminSteps(adminRoles),
              },
            },
          });
        }

        return updated;
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        projectId,
        oldValue,
        newValue: { paymentTerms, deliveryDate, budgetHeadId, items: newItems, notes, totalAmount, gstAmount, grandTotal, ...(access.ok && access.requestId ? { editAccessRequestId: access.requestId } : {}) },
      });

      // The edit flows into its quotation, the request and the other quotations / POs of that
      // request (quantities, prices, items); those POs follow the same approval rule.
      await propagateFromPo(po.id, projectId, req.user!.id, !keepStanding, `Items revised on ${po.poNumber}`);

      // Notify approvers
      if (!keepStanding) {
        notifyApprovers(projectId, [...FIRST_LEVEL_APPROVER_ROLES] as UserRole[], {
          approvalId: po.approvalWorkflowId ?? '',
          entityType: 'PURCHASE_ORDER',
          entityId: po.id,
          title: 'PO Edited — Re-approval Required',
          body: `${po.poNumber} was edited and needs re-approval`,
          url: `/pos?id=${po.id}`,
        }).catch((err) => console.error('[Push] PO edit notification error:', err));
      }

      res.json(result);
    } catch (error) {
      next(error);
    }
  },
);

// POST /:id/change-payment-type — set or change the payment type on a PO that is
// waiting for approval or already approved. NO re-approval: the type only drives
// how advances / invoices are paid, and it is recorded in the audit log.
router.post(
  '/:id/change-payment-type',
  rbacMiddleware(Permission.CREATE_PO),
  validateMiddleware(changePOPaymentTypeSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (![POStatus.PENDING_APPROVAL, POStatus.APPROVED, POStatus.PARTIALLY_DELIVERED, POStatus.DELIVERED].includes(po.status as POStatus)) {
        res.status(400).json({ error: 'The payment type can only be changed on pending, approved or delivered POs' });
        return;
      }
      const { paymentType, advanceAmount, reason } = req.body;
      // Same rules as PO creation: ADVANCE / FULL_PAYMENT need an agreed
      // advance amount ≤ grandTotal; AFTER_DELIVERY carries none.
      let resolvedAdvanceAmount: number | null;
      if (paymentType === POPaymentType.ADVANCE || paymentType === POPaymentType.FULL_PAYMENT) {
        const amt = Number(advanceAmount);
        if (!Number.isFinite(amt) || amt <= 0) {
          res.status(400).json({ error: 'Advance amount is required for advance / full payment POs' });
          return;
        }
        if (amt > Number(po.grandTotal)) {
          res.status(400).json({ error: `Advance amount cannot exceed PO grand total of ${Number(po.grandTotal)}` });
          return;
        }
        resolvedAdvanceAmount = amt;
      } else {
        resolvedAdvanceAmount = null;
      }

      const oldValue = { paymentType: po.paymentType, advanceAmount: po.advanceAmount ? Number(po.advanceAmount) : null };

      // Only the payment fields change; status, approval and commitment stay as they are.
      // (editedAt is deliberately NOT touched: it would make a later approval skip the
      // budget commitment.)
      const updated = await prisma.purchaseOrder.update({
        where: { id: po.id },
        data: {
          paymentType,
          advanceAmount: resolvedAdvanceAmount,
          editReason: reason ?? null,
          editedBy: req.user!.id,
        },
        include: poInclude,
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        projectId,
        oldValue,
        newValue: { paymentType, advanceAmount: resolvedAdvanceAmount, reason, noReapproval: true },
      });

      res.json(updated);
    } catch (error) {
      next(error);
    }
  },
);

// POST /:id/edit — edit a PARTIALLY_DELIVERED PO (reduce quantities to match delivered, re-approve)
router.post(
  '/:id/edit',
  rbacMiddleware(Permission.CREATE_PO),
  validateMiddleware(editPOSchema),
  catalogLinesMiddleware(),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { items: true },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (rejectIfStale(req, res, 'purchase order', po.updatedAt)) return;
      if (po.status !== POStatus.PARTIALLY_DELIVERED) {
        res.status(400).json({ error: 'Only partially delivered POs can be edited' });
        return;
      }
      const access = await checkEditAccess(req.user!, 'PURCHASE_ORDER', po.id, true);
      if (!access.ok) {
        res.status(403).json({ error: access.message, code: access.code });
        return;
      }
      if (po.parentPoId) {
        res.status(400).json({ error: 'Regenerated POs cannot be edited. Edit the original PO instead.' });
        return;
      }

      // Compute accepted quantities per material
      const acceptedMap = await getAcceptedQuantitiesByPo(po.id);

      // Validate: each submitted item's quantity must be >= accepted qty for that material.
      // Items are matched to the original PO line by poItemId when provided (allows
      // material-name edits), falling back to name matching for older payloads.
      const newItems = req.body.items as { poItemId?: string; materialName: string; itemId?: string | null; specification?: string | null; quantity: number; unit: string; unitPrice: number; gstRate: number }[];
      const sameLine = (i: { poItemId?: string; materialName: string; specification?: string | null }, o: { id: string; materialName: string; specification: string | null }) =>
        i.poItemId ? i.poItemId === o.id : lineKey(i) === lineKey(o) || (!o.specification && catalogNameKey(i.materialName) === catalogNameKey(o.materialName));
      const matchOrig = (i: { poItemId?: string; materialName: string; specification?: string | null }) => po.items.find((o) => sameLine(i, o));
      for (const item of newItems) {
        const orig = matchOrig(item);
        const accepted = orig ? acceptedForPoItem(acceptedMap, orig) : 0;
        if (item.quantity < accepted) {
          res.status(400).json({
            error: `Cannot reduce "${item.materialName}" below accepted quantity (${accepted}). Already delivered.`,
          });
          return;
        }
      }

      // Compute remaining items for regeneration (items from original PO not included in edit, or reduced quantity)
      const remainingItems: { materialName: string; itemId?: string | null; specification?: string | null; quantity: number; unit: string; unitPrice: number; gstRate: number }[] = [];

      for (const origItem of po.items) {
        const accepted = acceptedForPoItem(acceptedMap, origItem);
        const editedItem = newItems.find((i) => sameLine(i, origItem));

        if (!editedItem) {
          // Item was deselected — remaining = original ordered - accepted
          const remaining = Number(origItem.quantity) - accepted;
          if (remaining > 0) {
            remainingItems.push({
              materialName: origItem.materialName,
              itemId: origItem.itemId,
              specification: origItem.specification,
              quantity: remaining,
              unit: origItem.unit ?? 'nos',
              unitPrice: Number(origItem.unitPrice),
              gstRate: Number(origItem.gstRate ?? 0),
            });
          }
        } else {
          // Item was edited — remaining = original qty - edited qty (the portion cut from the PO that needs a new vendor)
          const remaining = Number(origItem.quantity) - editedItem.quantity;
          if (remaining > 0) {
            remainingItems.push({
              materialName: origItem.materialName,
              itemId: origItem.itemId,
              specification: origItem.specification,
              quantity: remaining,
              unit: editedItem.unit,
              unitPrice: editedItem.unitPrice,
              gstRate: editedItem.gstRate,
            });
          }
        }
      }

      // Recalculate amounts from new items
      const totalAmount = newItems.reduce((sum, i) => sum + billableQuantity(i.quantity, i.unit) * i.unitPrice, 0);
      const gstAmount = newItems.reduce((sum, i) => sum + (billableQuantity(i.quantity, i.unit) * i.unitPrice) * i.gstRate / 100, 0);
      const grandTotal = totalAmount + gstAmount;

      // Snapshot old values for audit
      const oldValue = {
        items: po.items.map((i) => ({ materialName: i.materialName, quantity: Number(i.quantity), unitPrice: Number(i.unitPrice), gstRate: Number(i.gstRate ?? 0) })),
        totalAmount: Number(po.totalAmount),
        gstAmount: Number(po.gstAmount),
        grandTotal: Number(po.grandTotal),
      };

      // ── Compute commitment adjustment for the PO edit ──
      // In the new budget model, GRNs no longer affect budget (inventory only).
      // Payments reduce committed and increase actual/paid. So the commitment
      // adjustment for a PO edit is simply the delta: newGrandTotal - oldGrandTotal.
      // Payments already made against this PO are unaffected by the edit.
      const commitmentAdjustment = grandTotal - Number(po.grandTotal);

      // Items being removed must not carry goods-receipt history — those rows
      // hold GoodsReceiptItem.poItemId references that a delete would orphan.
      const removedOrig = po.items.filter((o) => !newItems.some((i) => sameLine(i, o)));
      if (removedOrig.length > 0) {
        const linkedCount = await prisma.goodsReceiptItem.count({ where: { poItemId: { in: removedOrig.map((r) => r.id) } } });
        if (linkedCount > 0) {
          const names = removedOrig.map((r) => r.materialName).join(', ');
          res.status(400).json({ error: `Cannot remove item(s) with delivery records: ${names}` });
          return;
        }
      }

      const adminRoles = await getActiveAdminRoles(projectId);
      const result = await prisma.$transaction(async (tx) => {
        // Update existing lines in place (keeps POItem ids stable so linked
        // GoodsReceiptItem rows stay attached), create only genuinely new
        // lines, and delete deselected ones that passed the guard above.
        const keptIds = new Set<string>();
        for (const i of newItems) {
          const orig = matchOrig(i);
          if (orig) {
            keptIds.add(orig.id);
            await tx.pOItem.update({
              where: { id: orig.id },
              data: {
                materialName: i.materialName,
                itemId: i.itemId ?? null,
                specification: i.specification ?? null,
                recordedName: null,
                recordedSpecification: null,
                quantity: i.quantity,
                unit: i.unit,
                unitPrice: i.unitPrice,
                amount: billableQuantity(i.quantity, i.unit) * i.unitPrice,
                gstRate: i.gstRate,
              },
            });
          } else {
            await tx.pOItem.create({
              data: {
                poId: po.id,
                materialName: i.materialName,
                itemId: i.itemId ?? null,
                specification: i.specification ?? null,
                quantity: i.quantity,
                unit: i.unit,
                unitPrice: i.unitPrice,
                amount: billableQuantity(i.quantity, i.unit) * i.unitPrice,
                gstRate: i.gstRate,
              },
            });
          }
        }
        const deleteIds = po.items.filter((o) => !keptIds.has(o.id)).map((o) => o.id);
        if (deleteIds.length > 0) {
          await tx.pOItem.deleteMany({ where: { id: { in: deleteIds } } });
        }

        // Store regeneration data for later, set edit metadata, reset status to PENDING_APPROVAL
        const updated = await tx.purchaseOrder.update({
          where: { id: po.id },
          data: {
            totalAmount,
            gstAmount,
            grandTotal,
            editReason: req.body.editReason,
            editedAt: new Date(),
            editedBy: req.user!.id,
            regenerationData: remainingItems.length > 0 ? remainingItems : Prisma.JsonNull,
            status: POStatus.PENDING_APPROVAL,
          },
          include: poInclude,
        });

        // ── Adjust budget head commitment ──
        // The adjustment is the delta (newGrandTotal - oldGrandTotal).
        // This is done at edit time so re-approval does NOT re-add the full total.
        if (po.budgetHeadId && commitmentAdjustment !== 0) {
          // Atomic adjustment — increment handles both directions (negative
          // commitmentAdjustment decrements). Prevents lost updates.
          await tx.budgetHead.update({
            where: { id: po.budgetHeadId },
            data: { committedAmount: { increment: commitmentAdjustment } },
          });
        }

        // Reset the existing approval workflow — create fresh steps
        if (po.approvalWorkflowId) {
          // Delete old steps and reset workflow
          await tx.approvalStep.deleteMany({ where: { workflowId: po.approvalWorkflowId } });
          await tx.approvalWorkflow.update({
            where: { id: po.approvalWorkflowId },
            data: {
              status: 'VERIFICATION',
              currentStep: 0,
              approvalPolicy: HEAD_THEN_ADMIN_POLICY,
              steps: {
                create: headThenAdminSteps(adminRoles),
              },
            },
          });
        }

        return updated;
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        projectId,
        oldValue,
        newValue: { items: newItems, editReason: req.body.editReason, remainingItems },
      });

      // Notify approvers
      notifyApprovers(projectId, [...FIRST_LEVEL_APPROVER_ROLES] as UserRole[], {
        approvalId: po.approvalWorkflowId ?? '',
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        title: 'PO Edited — Re-approval Required',
        body: `${po.poNumber} was edited and needs re-approval`,
        url: `/pos?id=${po.id}`,
      }).catch((err) => console.error('[Push] PO edit notification error:', err));

      res.json(result);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/regenerate — generate a new PO for remaining items from an edited PO
router.post(
  '/:id/regenerate',
  rbacMiddleware(Permission.CREATE_PO),
  validateMiddleware(regeneratePOSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (po.parentPoId) {
        res.status(400).json({ error: 'Cannot regenerate a regenerated PO. Regenerate from the original PO.' });
        return;
      }
      if (!po.regenerationData || !Array.isArray(po.regenerationData) || (po.regenerationData as unknown[]).length === 0) {
        res.status(400).json({ error: 'No remaining items to regenerate. Edit the PO first to reduce quantities.' });
        return;
      }
      // Must be DELIVERED (i.e. edited PO was re-approved and status recalculated)
      if (po.status !== POStatus.DELIVERED) {
        res.status(400).json({ error: 'PO must be delivered (edited and re-approved) before regenerating.' });
        return;
      }
      // Check no child PO already exists
      const existingChild = await prisma.purchaseOrder.findFirst({
        where: { parentPoId: po.id, deletedAt: null, regenerationNumber: { gt: 0 } },
      });
      if (existingChild) {
        res.status(400).json({ error: `Already regenerated to ${existingChild.poNumber}` });
        return;
      }

      const remainingItems = po.regenerationData as { materialName: string; itemId?: string | null; specification?: string | null; quantity: number; unit: string; unitPrice: number; gstRate: number }[];
      const regenNumber = await generateRegeneratedPONumber(po);
      const totalAmount = remainingItems.reduce((sum, i) => sum + billableQuantity(i.quantity, i.unit) * i.unitPrice, 0);
      const gstAmount = remainingItems.reduce((sum, i) => sum + (billableQuantity(i.quantity, i.unit) * i.unitPrice) * i.gstRate / 100, 0);
      const grandTotal = totalAmount + gstAmount;

      const adminRoles = await getActiveAdminRoles(projectId);
      const result = await prisma.$transaction(async (tx) => {
        // Create regenerated PO
        const regenPo = await tx.purchaseOrder.create({
          data: {
            projectId,
            vendorId: po.vendorId,
            quotationId: po.quotationId,
            phaseId: po.phaseId,
            poNumber: regenNumber,
            status: POStatus.PENDING_APPROVAL,
            paymentType: po.paymentType,
            totalAmount,
            gstAmount,
            grandTotal,
            budgetHeadId: po.budgetHeadId,
            referredBy: po.referredBy,
            createdBy: req.user!.id,
            parentPoId: po.id,
            regenerationNumber: 1,
            contractPoId: po.contractPoId,
            periodLabel: po.periodLabel,
            periodFrom: po.periodFrom,
            periodTo: po.periodTo,
          },
          include: poInclude,
        });

        // Create items
        await tx.pOItem.createMany({
          data: remainingItems.map((i) => ({
            poId: regenPo.id,
            materialName: i.materialName,
            itemId: i.itemId ?? null,
            specification: i.specification ?? null,
            quantity: i.quantity,
            unit: i.unit,
            unitPrice: i.unitPrice,
            amount: billableQuantity(i.quantity, i.unit) * i.unitPrice,
            gstRate: i.gstRate,
          })),
        });

        // Initiate approval workflow
        const workflow = await tx.approvalWorkflow.create({
          data: {
            entityType: 'PURCHASE_ORDER',
            entityId: regenPo.id,
            projectId,
            status: 'VERIFICATION',
            currentStep: 0,
            minApprovers: 1,
            approvalPolicy: HEAD_THEN_ADMIN_POLICY,
            steps: {
              create: headThenAdminSteps(adminRoles),
            },
          },
          include: { steps: true },
        });

        await tx.purchaseOrder.update({
          where: { id: regenPo.id },
          data: { approvalWorkflowId: workflow.id },
        });

        return tx.purchaseOrder.findUnique({ where: { id: regenPo.id }, include: poInclude });
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PURCHASE_ORDER',
        entityId: result!.id,
        projectId,
        newValue: { poNumber: regenNumber, parentPoId: po.id, parentPoNumber: po.poNumber, items: remainingItems },
      });

      // Notify approvers
      notifyApprovers(projectId, [...FIRST_LEVEL_APPROVER_ROLES] as UserRole[], {
        approvalId: result!.approvalWorkflowId ?? '',
        entityType: 'PURCHASE_ORDER',
        entityId: result!.id,
        title: 'Regenerated PO — Approval Required',
        body: `${regenNumber} (from ${po.poNumber}) needs approval`,
        url: `/pos?id=${result!.id}`,
      }).catch((err) => console.error('[Push] Regen PO notification error:', err));

      res.json(result);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/change-vendor — move a PO to another vendor (an existing one, or one just added).
// Only while nothing has been booked against the old vendor: no payment request, invoice, gate
// pass, goods receipt or payable entry. The PO number stays; its quotation and request follow
// the new vendor so the whole chain agrees. Approval is not asked again.
router.post(
  '/:id/change-vendor',
  rbacMiddleware(Permission.CREATE_PO),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { vendorId: newVendorId, reason } = req.body as { vendorId?: string; reason?: string };
      if (!newVendorId || typeof newVendorId !== 'string') {
        res.status(400).json({ error: 'New vendor is required' });
        return;
      }
      if (needsEditAccess(req.user!.role, req.user!.extraPermissions)) {
        res.status(403).json({ error: 'Ask an admin to change the vendor on this purchase order', code: 'VENDOR_CHANGE_NOT_ALLOWED' });
        return;
      }

      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { vendor: { select: { id: true, name: true, vendorType: true } } },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      const allowed: string[] = [POStatus.PENDING_APPROVAL, POStatus.REJECTED, POStatus.APPROVED];
      if (!allowed.includes(po.status)) {
        res.status(400).json({ error: 'The vendor can only be changed before goods are received' });
        return;
      }
      if (po.isContract || po.contractPoId || po.parentPoId || po.isSiteBillBatch || isPartPo(po)) {
        res.status(400).json({ error: 'The vendor cannot be changed on a contract, sub-PO, part PO or site-bill PO' });
        return;
      }
      if (po.vendorId === newVendorId) {
        res.status(400).json({ error: 'New vendor is the same as the current one' });
        return;
      }
      const newVendor = await prisma.vendor.findFirst({
        where: { id: newVendorId, projectId, deletedAt: null },
        select: { id: true, name: true, vendorType: true, status: true },
      });
      if (!newVendor) {
        res.status(400).json({ error: 'Vendor not found' });
        return;
      }
      if (newVendor.vendorType !== po.vendor.vendorType) {
        res.status(400).json({ error: `This PO is for a ${po.vendor.vendorType === 'NON_VENDOR' ? 'non-vendor' : 'vendor'}; pick one of the same kind` });
        return;
      }

      const [payments, invoices, gatePasses, receipts, accrued] = await Promise.all([
        prisma.paymentRequest.count({ where: { deletedAt: null, status: { not: PaymentStatus.REJECTED }, OR: [{ poId: po.id }, { invoice: { poId: po.id } }] } }),
        prisma.vendorInvoice.count({ where: { poId: po.id, deletedAt: null } }),
        prisma.gatePass.count({ where: { poId: po.id, deletedAt: null } }),
        prisma.goodsReceipt.count({ where: { poId: po.id, deletedAt: null } }),
        hasPoAccrual(po.id),
      ]);
      const blockers = [
        payments && 'a payment request',
        invoices && 'an invoice',
        gatePasses && 'a gate pass',
        receipts && 'a goods receipt',
        accrued && 'a payable entry in the books',
      ].filter(Boolean) as string[];
      if (blockers.length) {
        res.status(400).json({
          error: `The vendor cannot be changed: this PO already has ${blockers.join(', ')} under ${po.vendor.name}. Cancel those first, or raise a new PO.`,
          code: 'VENDOR_CHANGE_BLOCKED',
        });
        return;
      }

      const updated = await prisma.$transaction(async (tx) => {
        const row = await tx.purchaseOrder.update({ where: { id: po.id }, data: { vendorId: newVendorId }, include: poInclude });
        if (po.quotationId) await tx.quotation.updateMany({ where: { id: po.quotationId, projectId, vendorId: po.vendorId }, data: { vendorId: newVendorId } });
        if (po.mprId) await tx.materialPurchaseRequest.updateMany({ where: { id: po.mprId, projectId, vendorId: po.vendorId }, data: { vendorId: newVendorId } });
        return row;
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        projectId,
        oldValue: { vendorId: po.vendorId, vendorName: po.vendor.name },
        newValue: { vendorId: newVendorId, vendorName: newVendor.name, reason: typeof reason === 'string' ? reason.trim() || undefined : undefined, changeVendor: true },
      });

      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/change-budget-head — assign or change the budget head of a PO.
// Pending / rejected POs just take the new head. Approved (or partially delivered /
// delivered) POs move the committed and actual amounts from the old budget head to
// the new one atomically, or — when no head was set yet — commit the PO to the new
// head. NO re-approval in either case.
router.post(
  '/:id/change-budget-head',
  rbacMiddleware(Permission.CREATE_PO),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { budgetHeadId: newBudgetHeadId, reason } = req.body as { budgetHeadId: string; reason?: string };

      if (!newBudgetHeadId || typeof newBudgetHeadId !== 'string') {
        res.status(400).json({ error: 'New budget head ID is required' });
        return;
      }

      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { items: true, budgetHead: { select: { particulars: true } } },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }

      if (isPartPo(po)) {
        res.status(400).json({ error: 'A balance sub-PO follows its main PO. Change the budget head on the main PO.' });
        return;
      }

      const isCommitted = [POStatus.APPROVED, POStatus.PARTIALLY_DELIVERED, POStatus.DELIVERED].includes(po.status as POStatus);
      if (!isCommitted && po.status !== POStatus.PENDING_APPROVAL && po.status !== POStatus.REJECTED) {
        res.status(400).json({ error: 'The budget head cannot be changed on this purchase order' });
        return;
      }

      if (po.budgetHeadId === newBudgetHeadId) {
        res.status(400).json({ error: 'New budget head is the same as the current one' });
        return;
      }

      // Validate the new budget head exists and belongs to the project
      const newBudgetHead = await prisma.budgetHead.findFirst({
        where: { id: newBudgetHeadId, projectId, deletedAt: null },
        select: { id: true, particulars: true, allocatedAmount: true, committedAmount: true, actualAmount: true },
      });
      if (!newBudgetHead) {
        res.status(400).json({ error: 'New budget head not found' });
        return;
      }

      // Not committed yet (waiting for approval): the head is just recorded; the
      // commitment is added when the PO is approved.
      // An edited PO is the exception: its commitment was booked at edit time
      // (approval then skips it), so the commitment moves with the head.
      if (!isCommitted) {
        const tagged = await prisma.$transaction(async (tx) => {
          if (po.editedAt && po.status === POStatus.PENDING_APPROVAL) {
            if (po.budgetHeadId) {
              await tx.budgetHead.update({ where: { id: po.budgetHeadId }, data: { committedAmount: { decrement: Number(po.grandTotal) } } });
            }
            await tx.budgetHead.update({ where: { id: newBudgetHeadId }, data: { committedAmount: { increment: Number(po.grandTotal) } } });
          }
          return tx.purchaseOrder.update({
            where: { id: po.id },
            data: { budgetHeadId: newBudgetHeadId },
            include: poInclude,
          });
        });
        await logAudit({
          userId: req.user!.id,
          action: AuditAction.UPDATE,
          entityType: 'PURCHASE_ORDER',
          entityId: po.id,
          projectId,
          oldValue: { budgetHeadId: po.budgetHeadId },
          newValue: { budgetHeadId: newBudgetHeadId, budgetHead: newBudgetHead.particulars, noReapproval: true },
        });
        res.json(tagged);
        return;
      }

      // Approved PO that never had a head: commit its remaining value to the new head.
      if (!po.budgetHeadId) {
        const toCommit = Number(po.grandTotal);
        const tagged = await prisma.$transaction(async (tx) => {
          await tx.budgetHead.update({
            where: { id: newBudgetHeadId },
            data: { committedAmount: { increment: toCommit } },
          });
          return tx.purchaseOrder.update({
            where: { id: po.id },
            data: { budgetHeadId: newBudgetHeadId },
            include: poInclude,
          });
        });
        await logAudit({
          userId: req.user!.id,
          action: AuditAction.UPDATE,
          entityType: 'PURCHASE_ORDER',
          entityId: po.id,
          projectId,
          oldValue: { budgetHeadId: null },
          newValue: { budgetHeadId: newBudgetHeadId, budgetHead: newBudgetHead.particulars, committed: toCommit, noReapproval: true },
        });
        res.json(tagged);
        return;
      }

      // A voucher payment's budget posting can cover several POs at once, so it cannot be moved from here.
      if ((await paidThroughVouchers(prisma, { poId: po.id })) > 0) {
        res.status(409).json({ error: 'This PO was paid through a payment against vouchers. Reverse that payment before changing the budget head.' });
        return;
      }

      // Compute how much of this PO's value is still committed vs already
      // paid via payments. GRNs no longer affect budget — they are inventory only.
      const grandTotal = Number(po.grandTotal);
      const paymentsAgg = await prisma.payment.aggregate({
        where: { budgetHeadId: po.budgetHeadId, paymentRequest: { poId: po.id, deletedAt: null } },
        _sum: { amount: true },
      });
      const paidSoFar = Number(paymentsAgg._sum.amount) || 0;
      const remainingCommitted = Math.max(0, grandTotal - paidSoFar);

      const oldBudgetHeadId = po.budgetHeadId;
      const oldParticulars = po.budgetHead?.particulars ?? 'unknown';
      const newParticulars = newBudgetHead.particulars;

      // Atomic transaction: move committed + actual + paid amounts from old
      // head to new head, re-tag the linked payments and their bank/cash
      // transactions + ledger entries, and update the PO's budgetHeadId.
      const updated = await prisma.$transaction(async (tx) => {
        // Old budget head: return the remaining committed amount AND the
        // actual/paid amount that was already moved via payments.
        await tx.budgetHead.update({
          where: { id: oldBudgetHeadId },
          data: {
            committedAmount: { decrement: remainingCommitted },
            actualAmount: { decrement: paidSoFar },
            paidAmount: { decrement: paidSoFar },
          },
        });

        // New budget head: add the remaining committed amount AND the
        // actual/paid amount (so the new head reflects the full PO value).
        await tx.budgetHead.update({
          where: { id: newBudgetHeadId },
          data: {
            committedAmount: { increment: remainingCommitted },
            actualAmount: { increment: paidSoFar },
            paidAmount: { increment: paidSoFar },
          },
        });

        // Re-tag linked payments and their bank/cash transactions + ledger
        // entries so the recompute stays consistent with the cached totals.
        const poPayments = await tx.payment.findMany({
          where: { budgetHeadId: oldBudgetHeadId, paymentRequest: { poId: po.id, deletedAt: null } },
          select: { id: true, journalVoucherId: true },
        });
        for (const pmt of poPayments) {
          await tx.payment.update({
            where: { id: pmt.id },
            data: { budgetHeadId: newBudgetHeadId },
          });
          if (pmt.journalVoucherId) {
            await tx.bankTransaction.updateMany({
              where: { referenceId: pmt.journalVoucherId, budgetHeadId: oldBudgetHeadId },
              data: { budgetHeadId: newBudgetHeadId },
            });
            await tx.cashTransaction.updateMany({
              where: { referenceId: pmt.journalVoucherId, budgetHeadId: oldBudgetHeadId },
              data: { budgetHeadId: newBudgetHeadId },
            });
            await tx.ledgerEntry.updateMany({
              where: { journalVoucherId: pmt.journalVoucherId, budgetHeadId: oldBudgetHeadId },
              data: { budgetHeadId: newBudgetHeadId },
            });
          }
        }

        // Update the PO's budget head
        return tx.purchaseOrder.update({
          where: { id: po.id },
          data: { budgetHeadId: newBudgetHeadId },
          include: poInclude,
        });
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        projectId,
        oldValue: { budgetHeadId: oldBudgetHeadId, budgetHead: oldParticulars },
        newValue: {
          budgetHeadId: newBudgetHeadId,
          budgetHead: newParticulars,
          movedCommitted: remainingCommitted,
          movedActual: paidSoFar,
          reason: reason ?? 'Admin budget head change',
        },
      });

      console.log(
        `[PO] Budget head changed for ${po.poNumber}: ` +
        `"${oldParticulars}" → "${newParticulars}" ` +
        `(committed: ₹${remainingCommitted}, paid: ₹${paidSoFar})`
      );

      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/items/:itemId/post-ledger — post a single PO item to a chosen
// ledger (Tally-style item-wise expense booking). Creates a PURCHASE voucher:
//   Dr <selected ledger>          (item taxable amount)
//   Dr Input CGST/SGST or IGST    (item GST portion, when gstRate > 0)
//   Cr Vendor ledger              (item total incl. GST) — when the payable
//                                 isn't booked yet; consumes a paid advance
//                                 or books the payable to the vendor
//   Cr Purchase ledger            (reclassification) — when the item's value
//                                 was already booked via a posted GRN or an
//                                 invoice posted to books
// Every posting is recorded in POItemLedgerPost so an item can never be
// posted for more than its amount.
router.post(
  '/:id/items/:itemId/post-ledger',
  rbacMiddleware(Permission.MANAGE_FINANCE),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { ledgerId, amount: reqAmount } = req.body as { ledgerId?: string; amount?: number };

      if (!ledgerId || typeof ledgerId !== 'string') {
        res.status(400).json({ error: 'Ledger is required' });
        return;
      }

      const po = await prisma.purchaseOrder.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: {
          vendor: { select: { id: true, name: true } },
          invoices: { select: { id: true } },
          items: { where: { id: req.params.itemId }, include: { ledgerPosts: true } },
        },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (![POStatus.APPROVED, POStatus.PARTIALLY_DELIVERED, POStatus.DELIVERED].includes(po.status as POStatus)) {
        res.status(400).json({ error: 'Items can only be posted to ledgers after the PO is approved' });
        return;
      }
      const item = po.items[0];
      if (!item) {
        res.status(404).json({ error: 'PO item not found' });
        return;
      }

      const ledger = await prisma.ledger.findFirst({
        where: { id: ledgerId, projectId, deletedAt: null, isActive: true },
      });
      if (!ledger) {
        res.status(400).json({ error: 'Ledger not found or inactive' });
        return;
      }

      // Linked ledgers are rejected — posting an item to a bank/cash ledger
      // would fake a deposit, and to another vendor/owner would debit someone
      // else's account. The one exception is THIS PO's own vendor ledger:
      // selecting it means "mark this amount as utilised in the vendor
      // account" — handled below by debiting the generic Purchase pool
      // instead of the ledger itself (avoids a self-cancelling Dr/Cr pair).
      const isLinked = !!ledger.linkedEntityType && ledger.linkedEntityType !== 'NONE';
      const isOwnVendorLedger = ledger.linkedEntityType === 'VENDOR' && ledger.linkedEntityId === po.vendorId;
      if (isLinked && !isOwnVendorLedger) {
        res.status(400).json({
          error: 'Items can only be posted to expense/asset ledgers — not to bank, cash, owner, or other vendor accounts. Create a ledger (e.g. "Office Rent") if needed.',
        });
        return;
      }

      const postedSoFar = item.ledgerPosts.reduce((s, p) => s + Number(p.taxableAmount), 0);
      const remaining = Math.round((Number(item.amount) - postedSoFar) * 100) / 100;
      if (remaining <= 0) {
        res.status(400).json({ error: `"${item.materialName}" is already fully posted to ledgers` });
        return;
      }
      const taxable = reqAmount !== undefined ? Math.round(Number(reqAmount) * 100) / 100 : remaining;
      if (!Number.isFinite(taxable) || taxable <= 0) {
        res.status(400).json({ error: 'Amount must be greater than 0' });
        return;
      }
      if (taxable > remaining + 0.01) {
        res.status(400).json({ error: `Amount exceeds the unposted balance of ₹${remaining.toFixed(2)} for "${item.materialName}"` });
        return;
      }

      const gstRate = Number(item.gstRate ?? 0);
      const fullGst = Math.round(taxable * gstRate) / 100;

      // ── Credit side ──
      // If this item's value is already booked in the generic "Purchase"
      // ledger (the vendor payable booked when the PO was approved, a posted
      // GRN containing this item, or a linked invoice that was posted to
      // books), the payable was already recorded — so this posting
      // reclassifies it: Cr Purchase → Dr <selected ledger>.
      // Otherwise the payable isn't booked yet: Cr the vendor ledger, which
      // consumes an advance already paid to the vendor or books the payable.
      const invoiceIds = po.invoices.map((i) => i.id);
      const [grnBooking, invoiceVoucher, poAccrued] = await Promise.all([
        prisma.goodsReceiptItem.findFirst({
          where: {
            poItemId: item.id,
            acceptedQty: { gt: 0 },
            goodsReceipt: { status: GoodsReceiptStatus.POSTED, deletedAt: null },
          },
          select: { id: true },
        }),
        invoiceIds.length > 0
          ? prisma.journalVoucher.findFirst({
              where: { sourceInvoiceId: { in: invoiceIds }, status: 'POSTED', deletedAt: null },
              select: { id: true },
            })
          : Promise.resolve(null),
        hasPoAccrual(po.id),
      ]);
      const alreadyBooked = !!grnBooking || !!invoiceVoucher || poAccrued;

      // A reclassification only moves the taxable cost between ledgers: the
      // Input GST was already booked together with the payable, so debiting it
      // again here would double-count it.
      const gst = alreadyBooked ? 0 : fullGst;
      const total = Math.round((taxable + gst) * 100) / 100;

      // Resolve the generic "Purchase" pool — needed as the debit target when
      // the user posts into the vendor's own ledger, and as the credit target
      // when the item was already booked via GRN/invoice.
      const getPurchaseLedgerId = async (): Promise<string> => {
        const existing = await findLedgerByName('Purchase', projectId);
        if (existing) return existing;
        const created = await prisma.ledger.create({
          data: {
            projectId,
            name: 'Purchase',
            group: 'PURCHASE',
            linkedEntityType: 'NONE',
            openingBalance: 0,
            currentBalance: 0,
            isActive: true,
          },
        });
        return created.id;
      };

      // Debit target: normally the selected ledger. When the user picks the
      // vendor's own ledger, the item must land as a Credit (usage) inside
      // that account — the debit therefore goes to the generic Purchase pool
      // instead, so the vendor ledger never shows a self-cancelling pair.
      // (Only valid when the payable isn't already booked — posting into the
      // vendor ledger would then need Cr Purchase AND Dr Purchase.)
      let debitLedgerId = ledger.id;
      if (isOwnVendorLedger) {
        if (alreadyBooked) {
          res.status(400).json({
            error: `"${item.materialName}" is already booked to the vendor (PO approval, GRN or invoice) — post it to an expense ledger to reclassify.`,
          });
          return;
        }
        debitLedgerId = await getPurchaseLedgerId();
      }

      let creditLedgerId: string;
      let creditDesc: string;
      if (alreadyBooked) {
        creditLedgerId = await getPurchaseLedgerId();
        creditDesc = `Reclassify ${item.materialName} - PO ${po.poNumber}`;
      } else {
        creditLedgerId = await ensureVendorLedger(po.vendorId, projectId);
        // Reads like Tally: in the vendor's statement this credit row shows
        // the contra account ("By Office Rent - First floor rent - PO ...").
        creditDesc = `By ${isOwnVendorLedger ? 'Purchase' : ledger.name} - ${item.materialName} - PO ${po.poNumber}`;
      }

      // Safety net: a posting whose debit and credit land on the same ledger
      // would show a self-cancelling pair — e.g. selecting "Purchase" while
      // the item is already booked (Cr Purchase) — always reject it.
      if (debitLedgerId === creditLedgerId) {
        res.status(400).json({
          error: `Cannot post "${item.materialName}" to "${ledger.name}" — the credit side resolves to the same ledger.`,
        });
        return;
      }

      const entries: Array<{ ledgerId: string; debit: number; credit: number; description: string }> = [
        { ledgerId: debitLedgerId, debit: taxable, credit: 0, description: `${item.materialName} - PO ${po.poNumber}` },
      ];
      if (gst > 0) {
        const cgstLedgerId = await findLedgerByName(GST_LEDGER_NAMES.INPUT_CGST, projectId);
        const sgstLedgerId = await findLedgerByName(GST_LEDGER_NAMES.INPUT_SGST, projectId);
        const igstLedgerId = await findLedgerByName(GST_LEDGER_NAMES.INPUT_IGST, projectId);
        if (cgstLedgerId && sgstLedgerId) {
          const half = Math.round(gst / 2 * 100) / 100;
          entries.push({ ledgerId: cgstLedgerId, debit: half, credit: 0, description: `Input CGST - PO ${po.poNumber}` });
          entries.push({ ledgerId: sgstLedgerId, debit: Math.round((gst - half) * 100) / 100, credit: 0, description: `Input SGST - PO ${po.poNumber}` });
        } else if (igstLedgerId) {
          entries.push({ ledgerId: igstLedgerId, debit: gst, credit: 0, description: `Input IGST - PO ${po.poNumber}` });
        } else {
          entries[0].debit += gst; // no GST ledgers seeded — keep the voucher balanced
        }
      }
      entries.push({
        ledgerId: creditLedgerId,
        debit: 0,
        credit: total,
        description: creditDesc,
      });

      const ledgerIds = entries.map((e) => e.ledgerId);
      const ledgers = await prisma.ledger.findMany({
        where: { id: { in: ledgerIds }, projectId, deletedAt: null, isActive: true },
      });
      if (ledgers.length !== new Set(ledgerIds).size) {
        res.status(400).json({ error: 'One or more required ledgers not found. Run ledger sync first.' });
        return;
      }
      const ledgerMap = new Map(ledgers.map((l) => [l.id, { id: l.id, name: l.name, group: l.group, linkedEntityType: l.linkedEntityType, linkedEntityId: l.linkedEntityId }]));

      const jvNumber = await generateVoucherNumber(VoucherType.PURCHASE, projectId);

      const result = await prisma.$transaction(async (tx) => {
        // Re-check the unposted balance inside the transaction so two
        // concurrent posts cannot exceed the item amount.
        const posted = await tx.pOItemLedgerPost.aggregate({
          where: { poItemId: item.id },
          _sum: { taxableAmount: true },
        });
        const inTxRemaining = Math.round((Number(item.amount) - Number(posted._sum.taxableAmount ?? 0)) * 100) / 100;
        if (taxable > inTxRemaining + 0.01) {
          throw new Error(`Amount exceeds the unposted balance of ₹${inTxRemaining.toFixed(2)} for "${item.materialName}"`);
        }

        const voucherResult = await postVoucher({
          projectId,
          jvNumber,
          voucherType: VoucherType.PURCHASE,
          voucherDate: new Date(),
          description: `PO ${po.poNumber} - ${item.materialName}`,
          totalDebit: total,
          totalCredit: total,
          entries,
          ledgerMap,
          budgetHeadMap: new Map(),
          sourceInvoiceId: null,
          billSettlements: [],
          userId: req.user!.id,
          tx,
        });

        await tx.pOItemLedgerPost.create({
          data: {
            poItemId: item.id,
            journalVoucherId: voucherResult.voucherId,
            ledgerId: ledger.id,
            taxableAmount: taxable,
            gstAmount: gst,
            createdBy: req.user!.id,
          },
        });

        return voucherResult;
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PURCHASE_ORDER',
        entityId: po.id,
        projectId,
        newValue: {
          action: 'POST_ITEM_TO_LEDGER',
          poNumber: po.poNumber,
          itemId: item.id,
          materialName: item.materialName,
          ledgerId: ledger.id,
          ledgerName: ledger.name,
          creditLedgerId,
          taxableAmount: taxable,
          gstAmount: gst,
          jvNumber,
        },
      });

      res.json({ message: `"${item.materialName}" posted to ${ledger.name}`, jvNumber, voucherId: result.voucherId });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
