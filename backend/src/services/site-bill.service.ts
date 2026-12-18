import { assertBillProcessable, registerBill, type BillInput } from './bill-registry.service';
import { billableQuantity } from '@hospital-erp/shared';
import {
  AuditAction,
  FIRST_LEVEL_APPROVER_ROLES,
  MPRStatus,
  POPaymentType,
  POStatus,
  SITE_BILL_LIMIT,
  SITE_PURCHASES_VENDOR_NAME,
  UserRole,
  VendorType,
  CatalogItemKind,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { resolveCatalogLines } from './catalog.service';
import { logAudit } from './audit.service';
import { notifyApprovers } from './push.service';
import { generateProjectSequenceNumber } from './sequence.service';
import { HEAD_THEN_ADMIN_POLICY, headThenAdminSteps, MPR_APPROVAL_POLICY, mprApprovalSteps } from './approval.service';
import { generatePONumber, getActiveAdminRoles } from './non-vendor-po.service';
import { ensureVendorLedger } from '../routes/ledger.routes';

/**
 * Site bills: small purchases (≤ SITE_BILL_LIMIT) the site person pays for and
 * brings a proper bill for. Each bill is stored as an already-approved material
 * request (no approval of its own) with the bill attached. Several bills are then
 * combined into ONE purchase order against the project's "Site Purchases
 * (Reimbursement)" vendor; that PO goes through the normal PO approval.
 */

const DEAD_PO_STATUSES: string[] = [POStatus.DELETED, POStatus.CANCELLED, POStatus.REJECTED];

/** A refused site-bill action; `status` is the HTTP status to answer with. */
export class SiteBillError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface SiteBillItemInput {
  materialName: string;
  itemId?: string | null;
  specification?: string | null;
  quantity: number;
  unit?: string;
  rate: number;
}

/** Line amounts and bill total; refuses an empty bill or one above the limit. */
export function priceSiteBill(items: SiteBillItemInput[]) {
  const lines = items.map((i) => ({ ...i, amount: round2(billableQuantity(i.quantity, i.unit) * Number(i.rate)) }));
  const total = round2(lines.reduce((sum, l) => sum + l.amount, 0));
  if (total <= 0) throw new SiteBillError('Enter the amount of the bill');
  if (total > SITE_BILL_LIMIT) {
    throw new SiteBillError(
      `A site bill can be at most ₹${SITE_BILL_LIMIT.toLocaleString('en-IN')} (this one is ₹${total.toLocaleString('en-IN')}). Raise a normal material request for it.`,
    );
  }
  return { lines, total };
}

/** The project's "Site Purchases (Reimbursement)" vendor, created (or restored) on first use. */
export async function ensureSitePurchasesVendor(projectId: string, userId: string): Promise<string> {
  const existing = await prisma.vendor.findFirst({
    where: { projectId, name: SITE_PURCHASES_VENDOR_NAME },
    select: { id: true, deletedAt: true },
  });
  if (existing) {
    if (existing.deletedAt) {
      await prisma.vendor.update({ where: { id: existing.id }, data: { deletedAt: null, status: 'ACTIVE' } });
    }
    return existing.id;
  }
  const vendorCode = await generateProjectSequenceNumber('vendor', 'vendorCode', '', 3, projectId);
  const vendor = await prisma.vendor.create({
    data: {
      projectId,
      vendorCode,
      name: SITE_PURCHASES_VENDOR_NAME,
      vendorType: VendorType.NON_VENDOR,
      category: 'OTHER',
      status: 'ACTIVE',
      description: 'Bills paid at site and reimbursed to the person who paid',
      createdBy: userId,
    },
  });
  await ensureVendorLedger(vendor.id, projectId).catch((err) =>
    console.error(`[SiteBills] ledger creation failed for vendor ${vendor.id}:`, err),
  );
  return vendor.id;
}

export interface CreateSiteBillInput {
  projectId: string;
  userId: string;
  billDate: Date;
  shopName: string;
  paymentMode: string;
  description?: string | null;
  paidById?: string | null;
  items: SiteBillItemInput[];
  /** The first bill file; it sits on the request itself (receiptFile*). */
  file: { filePath: string; fileName: string; mimeType: string } | null;
  /** Any further bill photos / PDFs; stored as attachments of the request. */
  extraFiles?: { filePath: string; fileName: string; mimeType: string }[];
  voucherNumber?: string | null;
  budgetHeadId?: string | null;
  mprNumber: string;
  /** Duplicate-check facts; registered in the transaction that saves the bill. */
  bill?: { facts: BillInput; requestReview: boolean };
}

/** Entity type the request's attachments are stored under (same as the request's other files). */
const BILL_ATTACHMENT_TYPE = 'MATERIAL_PURCHASE_REQUEST';

async function assertBudgetHead(projectId: string, budgetHeadId: string) {
  const head = await prisma.budgetHead.findFirst({ where: { id: budgetHeadId, projectId, deletedAt: null }, select: { id: true } });
  if (!head) throw new SiteBillError('Budget head not found');
}

export async function createSiteBill(input: CreateSiteBillInput) {
  const { lines: priced, total } = priceSiteBill(input.items);
  // Bill lines are catalog items like every other material line.
  const lines = await resolveCatalogLines(priced, { kind: CatalogItemKind.MATERIAL, userId: input.userId });
  if (input.budgetHeadId) await assertBudgetHead(input.projectId, input.budgetHeadId);
  const vendorId = await ensureSitePurchasesVendor(input.projectId, input.userId);

  const bill = await prisma.$transaction(async (tx) => {
  const created = await tx.materialPurchaseRequest.create({
    data: {
      projectId: input.projectId,
      mprNumber: input.mprNumber,
      vendorId,
      requestType: 'MATERIAL',
      status: MPRStatus.APPROVED,
      isSiteBill: true,
      billDate: input.billDate,
      billShopName: input.shopName,
      billPaymentMode: input.paymentMode,
      description: input.description || null,
      voucherNumber: input.voucherNumber?.trim() || null,
      requestRaisedById: input.paidById || input.userId,
      estimatedSubtotal: total,
      estimatedGstRate: 0,
      estimatedGstAmount: 0,
      estimatedTotal: total,
      billBudgetHeadId: input.budgetHeadId || null,
      receiptFilePath: input.file?.filePath ?? null,
      receiptFileName: input.file?.fileName ?? null,
      receiptFileMimeType: input.file?.mimeType ?? null,
      createdBy: input.userId,
      items: {
        create: lines.map((l) => ({
          materialName: l.materialName,
          materialCode: l.materialCode,
          itemId: l.itemId,
          specification: l.specification,
          quantity: l.quantity,
          unit: l.unit || null,
          estimatedRate: l.rate,
          estimatedAmount: l.amount,
        })),
      },
    },
  });
    if (input.bill) {
      await registerBill(tx, { ...input.bill.facts, sourceId: created.id, reference: created.mprNumber }, { mode: 'new', requestReview: input.bill.requestReview });
    }
    return created;
  });

  if (input.extraFiles?.length) {
    await prisma.attachment.createMany({
      data: input.extraFiles.map((f) => ({
        projectId: input.projectId,
        entityType: BILL_ATTACHMENT_TYPE,
        entityId: bill.id,
        fileName: f.fileName,
        filePath: f.filePath,
        mimeType: f.mimeType,
        fileType: f.mimeType.startsWith('image/') ? 'IMAGE' : 'DOCUMENT',
        uploadedBy: input.userId,
      })),
    });
  }

  await logAudit({
    userId: input.userId,
    action: AuditAction.CREATE_MPR,
    entityType: 'material_purchase_requests',
    entityId: bill.id,
    projectId: input.projectId,
    newValue: {
      mprNumber: bill.mprNumber,
      siteBill: true,
      shopName: input.shopName,
      total,
      paymentMode: input.paymentMode,
      voucherNumber: bill.voucherNumber,
      files: (input.file ? 1 : 0) + (input.extraFiles?.length ?? 0),
    },
  });
  return bill;
}

/** Ids of the POs (among `poIds`) that are still alive. */
async function livePoIds(poIds: string[]): Promise<Set<string>> {
  if (poIds.length === 0) return new Set();
  const pos = await prisma.purchaseOrder.findMany({
    where: { id: { in: poIds }, deletedAt: null, status: { notIn: DEAD_PO_STATUSES } },
    select: { id: true },
  });
  return new Set(pos.map((p) => p.id));
}

export interface ListSiteBillsFilter {
  filter?: 'open' | 'in_po' | 'all';
  dateFrom?: Date;
  dateTo?: Date;
  paymentMode?: string;
  search?: string;
}

export async function listSiteBills(projectId: string, f: ListSiteBillsFilter) {
  const billDate: Record<string, Date> = {};
  if (f.dateFrom) billDate.gte = f.dateFrom;
  if (f.dateTo) billDate.lte = new Date(f.dateTo.getTime() + 24 * 60 * 60 * 1000 - 1);
  const bills = await prisma.materialPurchaseRequest.findMany({
    where: {
      projectId,
      deletedAt: null,
      isSiteBill: true,
      status: { not: MPRStatus.CANCELLED },
      ...(f.paymentMode ? { billPaymentMode: f.paymentMode } : {}),
      ...(Object.keys(billDate).length ? { billDate } : {}),
    },
    include: {
      items: { orderBy: { createdAt: 'asc' } },
      requestRaisedBy: { select: { id: true, name: true } },
      createdByUser: { select: { id: true, name: true } },
      billBudgetHead: { select: { id: true, particulars: true } },
    },
    orderBy: [{ billDate: 'desc' }, { createdAt: 'desc' }],
    take: 1000,
  });

  const poIds = Array.from(new Set(bills.map((b) => b.sitePoId).filter((id): id is string => !!id)));
  const pos = poIds.length
    ? await prisma.purchaseOrder.findMany({ where: { id: { in: poIds } }, select: { id: true, poNumber: true, status: true, deletedAt: true } })
    : [];
  const poById = new Map(pos.map((p) => [p.id, p]));

  // Bill files after the first one are attachments of the request.
  const extras = bills.length
    ? await prisma.attachment.findMany({
        where: { projectId, entityType: BILL_ATTACHMENT_TYPE, entityId: { in: bills.map((b) => b.id) } },
        select: { id: true, entityId: true, fileName: true },
        orderBy: { createdAt: 'asc' },
      })
    : [];
  const extrasByBill = new Map<string, { id: string; fileName: string }[]>();
  for (const e of extras) extrasByBill.set(e.entityId, [...(extrasByBill.get(e.entityId) ?? []), { id: e.id, fileName: e.fileName }]);

  const words = (f.search ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = bills
    .map((b) => {
      const po = b.sitePoId ? poById.get(b.sitePoId) : undefined;
      const livePo = po && !po.deletedAt && !DEAD_PO_STATUSES.includes(po.status) ? po : undefined;
      return {
        id: b.id,
        mprNumber: b.mprNumber,
        status: b.status,
        billDate: b.billDate ?? b.date,
        shopName: b.billShopName,
        paymentMode: b.billPaymentMode,
        description: b.description,
        total: Number(b.estimatedTotal),
        items: b.items.map((i) => ({
          materialName: i.materialName,
          itemId: i.itemId,
          specification: i.specification,
          quantity: Number(i.quantity),
          unit: i.unit,
          rate: Number(i.estimatedRate),
          amount: Number(i.estimatedAmount),
        })),
        paidBy: b.requestRaisedBy,
        createdBy: b.createdByUser,
        createdAt: b.createdAt,
        voucherNumber: b.voucherNumber,
        fileName: b.receiptFileName,
        hasFile: !!b.receiptFilePath,
        extraFiles: extrasByBill.get(b.id) ?? [],
        budgetHead: b.billBudgetHead,
        po: livePo ? { id: livePo.id, poNumber: livePo.poNumber, status: livePo.status } : null,
        // The PO this bill was in before it was rejected/cancelled (bill is free again).
        previousPo: po && !livePo ? { id: po.id, poNumber: po.poNumber, status: po.status } : null,
      };
    })
    .filter((r) => (f.filter === 'open' ? !r.po : f.filter === 'in_po' ? !!r.po : true))
    .filter((r) => {
      if (words.length === 0) return true;
      const text = [r.mprNumber, r.voucherNumber, r.shopName, r.description, r.paidBy?.name, r.po?.poNumber, String(r.total), ...r.items.map((i) => i.materialName)]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return words.every((w) => text.includes(w));
    });

  const open = rows.filter((r) => !r.po);
  return {
    data: rows,
    summary: { count: rows.length, openCount: open.length, openTotal: round2(open.reduce((s, r) => s + r.total, 0)), limit: SITE_BILL_LIMIT },
  };
}

/** Set or clear the budget head of a bill that is not in a live PO. */
export async function setSiteBillBudgetHead(projectId: string, billId: string, userId: string, budgetHeadId: string | null) {
  const bill = await prisma.materialPurchaseRequest.findFirst({
    where: { id: billId, projectId, deletedAt: null, isSiteBill: true, status: { not: MPRStatus.CANCELLED } },
  });
  if (!bill) throw new SiteBillError('Site bill not found', 404);
  if (bill.sitePoId && (await livePoIds([bill.sitePoId])).size > 0) {
    throw new SiteBillError('This bill is already in a purchase order. Change the budget head on that PO instead.');
  }
  if (budgetHeadId) await assertBudgetHead(projectId, budgetHeadId);
  await prisma.materialPurchaseRequest.update({ where: { id: bill.id }, data: { billBudgetHeadId: budgetHeadId } });
  await logAudit({
    userId,
    action: AuditAction.UPDATE,
    entityType: 'material_purchase_requests',
    entityId: bill.id,
    projectId,
    oldValue: { budgetHeadId: bill.billBudgetHeadId },
    newValue: { budgetHeadId, siteBill: true },
  });
}

export interface UpdateSiteBillInput {
  projectId: string;
  userId: string;
  billId: string;
  billDate: Date;
  shopName: string;
  paymentMode: string;
  description?: string | null;
  voucherNumber?: string | null;
  paidById?: string | null;
  budgetHeadId?: string | null;
  items: SiteBillItemInput[];
  /** Duplicate-check facts; checked in the transaction that saves the edit. */
  bill?: { facts: BillInput; requestReview: boolean };
  /** Extra photos / PDFs added while editing (the existing files stay). */
  newFiles?: { filePath: string; fileName: string; mimeType: string }[];
  /** Edited by an admin: saved as is, no new approval round. */
  byAdmin?: boolean;
}

/**
 * Edit a bill that is not in a live PO. Whatever changed, the bill goes back to
 * the Project Head / Head of Construction for approval (a fresh workflow, like an
 * edited material request) and cannot be put into a PO until they approve it.
 */
export async function updateSiteBill(input: UpdateSiteBillInput) {
  const { projectId, userId } = input;
  const bill = await prisma.materialPurchaseRequest.findFirst({
    where: { id: input.billId, projectId, deletedAt: null, isSiteBill: true, status: { not: MPRStatus.CANCELLED } },
    include: { items: true },
  });
  if (!bill) throw new SiteBillError('Site bill not found', 404);
  if (bill.sitePoId && (await livePoIds([bill.sitePoId])).size > 0) {
    throw new SiteBillError('This bill is part of a purchase order. Reject or delete that PO first.');
  }
  const { lines: priced, total } = priceSiteBill(input.items);
  const lines = await resolveCatalogLines(priced, { kind: CatalogItemKind.MATERIAL, userId });
  if (input.budgetHeadId) await assertBudgetHead(projectId, input.budgetHeadId);
  if (input.paidById) {
    const payer = await prisma.user.findFirst({ where: { id: input.paidById, isActive: true }, select: { id: true } });
    if (!payer) throw new SiteBillError('The person who paid was not found');
  }

  const reapprove = !input.byAdmin;
  const updated = await prisma.$transaction(async (tx) => {
    let workflowId: string | null = bill.approvalWorkflowId;
    if (reapprove) {
      await tx.approvalWorkflow.deleteMany({ where: { entityType: 'MATERIAL_PURCHASE_REQUEST', entityId: bill.id } });
      const workflow = await tx.approvalWorkflow.create({
        data: {
          entityType: 'MATERIAL_PURCHASE_REQUEST',
          entityId: bill.id,
          projectId,
          status: 'VERIFICATION',
          currentStep: 0,
          minApprovers: 1,
          approvalPolicy: MPR_APPROVAL_POLICY,
          steps: { create: mprApprovalSteps() },
        },
      });
      workflowId = workflow.id;
    }
    await tx.materialPurchaseRequestItem.deleteMany({ where: { mprId: bill.id } });
    if (input.bill) {
      await registerBill(tx, { ...input.bill.facts, sourceId: bill.id, reference: bill.mprNumber }, { mode: 'new', requestReview: input.bill.requestReview });
    }
    return tx.materialPurchaseRequest.update({
      where: { id: bill.id },
      data: {
        ...(reapprove ? { status: MPRStatus.SUBMITTED, approvalWorkflowId: workflowId } : {}),
        // Only an unchanged-status bill may keep its PO link, and it never has a live one here.
        sitePoId: null,
        billDate: input.billDate,
        billShopName: input.shopName,
        billPaymentMode: input.paymentMode,
        description: input.description || null,
        voucherNumber: input.voucherNumber?.trim() || null,
        ...(input.paidById ? { requestRaisedById: input.paidById } : {}),
        billBudgetHeadId: input.budgetHeadId || null,
        estimatedSubtotal: total,
        estimatedGstAmount: 0,
        estimatedTotal: total,
        items: {
          create: lines.map((l) => ({
            materialName: l.materialName,
            materialCode: l.materialCode,
            itemId: l.itemId,
            specification: l.specification,
            quantity: l.quantity,
            unit: l.unit || null,
            estimatedRate: l.rate,
            estimatedAmount: l.amount,
          })),
        },
      },
    });
  });

  if (input.newFiles?.length) {
    await prisma.attachment.createMany({
      data: input.newFiles.map((f) => ({
        projectId,
        entityType: BILL_ATTACHMENT_TYPE,
        entityId: bill.id,
        fileName: f.fileName,
        filePath: f.filePath,
        mimeType: f.mimeType,
        fileType: f.mimeType.startsWith('image/') ? 'IMAGE' : 'DOCUMENT',
        uploadedBy: userId,
      })),
    });
  }

  await logAudit({
    userId,
    action: AuditAction.UPDATE_MPR,
    entityType: 'material_purchase_requests',
    entityId: bill.id,
    projectId,
    oldValue: { total: Number(bill.estimatedTotal), status: bill.status, items: bill.items.length },
    newValue: { mprNumber: bill.mprNumber, siteBill: true, total, shopName: input.shopName, resubmittedForApproval: reapprove, byAdmin: !!input.byAdmin },
  });

  if (!reapprove) return updated;
  notifyApprovers(projectId, [UserRole.PROJECT_HEAD, UserRole.HEAD_OF_CONSTRUCTION], {
    approvalId: updated.approvalWorkflowId!,
    entityType: 'MATERIAL_PURCHASE_REQUEST',
    entityId: bill.id,
    title: 'Site Bill Edited — Approval Required',
    body: `Site bill ${bill.mprNumber} — ₹${total.toLocaleString('en-IN')}`,
    url: `/site-bills?search=${encodeURIComponent(bill.mprNumber)}`,
  }).catch((err) => console.error('[Push] Site bill notification error:', err));

  return updated;
}

/** Cancel a bill that is not (or no longer) in a live PO. */
export async function cancelSiteBill(projectId: string, billId: string, userId: string) {
  const bill = await prisma.materialPurchaseRequest.findFirst({
    where: { id: billId, projectId, deletedAt: null, isSiteBill: true },
  });
  if (!bill) throw new SiteBillError('Site bill not found', 404);
  if (bill.sitePoId && (await livePoIds([bill.sitePoId])).size > 0) {
    throw new SiteBillError('This bill is part of a purchase order. Reject or delete that PO first.');
  }
  await prisma.materialPurchaseRequest.update({
    where: { id: bill.id },
    data: { status: MPRStatus.CANCELLED, deletedAt: new Date() },
  });
  await logAudit({
    userId,
    action: AuditAction.CANCEL_MPR,
    entityType: 'material_purchase_requests',
    entityId: bill.id,
    projectId,
    newValue: { mprNumber: bill.mprNumber, siteBill: true },
  });
}

export interface GenerateSiteBillPoInput {
  projectId: string;
  userId: string;
  billIds: string[];
  paymentType: string;
  reimburseTo?: string;
  budgetHeadId?: string;
  notes?: string;
}

const fmtDate = (d: Date) => d.toISOString().slice(0, 10);

/**
 * One PO for several site bills: every bill's items become PO lines, the PO goes
 * straight to approval (no budget head needed) and the bills are linked to it.
 */
export async function generateSiteBillPo(input: GenerateSiteBillPoInput) {
  const { projectId, userId } = input;
  const billIds = Array.from(new Set(input.billIds));
  const bills = await prisma.materialPurchaseRequest.findMany({
    where: { id: { in: billIds }, projectId, deletedAt: null, isSiteBill: true, status: { not: MPRStatus.CANCELLED } },
    include: { items: { orderBy: { createdAt: 'asc' } }, requestRaisedBy: { select: { name: true } } },
    orderBy: [{ billDate: 'asc' }, { createdAt: 'asc' }],
  });
  if (bills.length !== billIds.length) throw new SiteBillError('Some of the selected bills were not found. Refresh and try again.');
  // A held or duplicate site bill cannot become a liability.
  for (const b of bills) await assertBillProcessable(prisma, 'SITE_BILL', b.id);
  const unapproved = bills.filter((b) => b.status === MPRStatus.SUBMITTED || b.status === MPRStatus.REJECTED || b.status === MPRStatus.DRAFT);
  if (unapproved.length > 0) {
    throw new SiteBillError(`Waiting for approval (an edit sends a bill back to the heads): ${unapproved.map((b) => b.mprNumber).join(', ')}`);
  }

  const linkedPoIds = Array.from(new Set(bills.map((b) => b.sitePoId).filter((id): id is string => !!id)));
  const alive = await livePoIds(linkedPoIds);
  const taken = bills.filter((b) => b.sitePoId && alive.has(b.sitePoId));
  if (taken.length > 0) {
    throw new SiteBillError(`Already in a purchase order: ${taken.map((b) => b.mprNumber).join(', ')}`);
  }
  const deadPoIds = linkedPoIds.filter((id) => !alive.has(id));

  // The bills carry their own heads. A PO has one head, so it takes it only when every bill
  // shares the same one; mixed or missing heads leave the PO unassigned (change-budget-head later).
  const billHeads = new Set(bills.map((b) => b.billBudgetHeadId ?? null));
  const sharedHead = billHeads.size === 1 ? [...billHeads][0] : null;
  const poBudgetHeadId = input.budgetHeadId ?? sharedHead ?? null;
  if (input.budgetHeadId) await assertBudgetHead(projectId, input.budgetHeadId);

  const lines = bills.flatMap((b) =>
    b.items.map((i) => ({
      materialName: i.materialName,
      itemId: i.itemId,
      specification: i.specification,
      quantity: i.quantity,
      unit: i.unit,
      unitPrice: i.estimatedRate,
      amount: i.estimatedAmount,
      gstRate: 0,
    })),
  );
  const total = round2(bills.reduce((s, b) => s + Number(b.estimatedTotal), 0));
  if (total <= 0) throw new SiteBillError('The selected bills have no amount');

  const payers = Array.from(new Set(bills.map((b) => b.requestRaisedBy?.name).filter((n): n is string => !!n)));
  const reimburseTo = input.reimburseTo?.trim() || payers.join(', ') || null;
  const billList = bills
    .map((b) => `${b.mprNumber} — ${b.billShopName ?? ''} (${fmtDate(b.billDate ?? b.date)}, ₹${Number(b.estimatedTotal).toLocaleString('en-IN')}, ${b.billPaymentMode ?? ''})`)
    .join('\n');
  const notes = `${input.notes?.trim() ? `${input.notes.trim()}\n` : ''}Site bills:\n${billList}`;
  const paymentType = input.paymentType || POPaymentType.FULL_PAYMENT;
  const advanceAmount = paymentType === POPaymentType.AFTER_DELIVERY ? null : total;

  const vendorId = await ensureSitePurchasesVendor(projectId, userId);
  const poNumber = await generatePONumber(projectId);
  const adminRoles = await getActiveAdminRoles(projectId);

  const po = await prisma.$transaction(async (tx) => {
    const created = await tx.purchaseOrder.create({
      data: {
        projectId,
        vendorId,
        poNumber,
        status: POStatus.PENDING_APPROVAL,
        paymentType,
        advanceAmount,
        notes,
        totalAmount: total,
        gstAmount: 0,
        grandTotal: total,
        totalDeductions: 0,
        netPayable: total,
        budgetHeadId: poBudgetHeadId,
        isSiteBillBatch: true,
        reimburseTo,
        createdBy: userId,
        items: { create: lines },
      },
    });
    const workflow = await tx.approvalWorkflow.create({
      data: {
        entityType: 'PURCHASE_ORDER',
        entityId: created.id,
        projectId,
        status: 'VERIFICATION',
        currentStep: 0,
        minApprovers: 1,
        approvalPolicy: HEAD_THEN_ADMIN_POLICY,
        steps: { create: headThenAdminSteps(adminRoles) },
      },
    });
    // Claim the bills; if another PO took one meanwhile, nothing is saved.
    const claimed = await tx.materialPurchaseRequest.updateMany({
      where: {
        id: { in: billIds },
        OR: [{ sitePoId: null }, ...(deadPoIds.length ? [{ sitePoId: { in: deadPoIds } }] : [])],
      },
      data: { sitePoId: created.id, status: MPRStatus.CLOSED },
    });
    if (claimed.count !== billIds.length) {
      throw new SiteBillError('Some of the selected bills were just added to another purchase order. Refresh and try again.', 409);
    }
    return tx.purchaseOrder.update({ where: { id: created.id }, data: { approvalWorkflowId: workflow.id } });
  });

  await logAudit({
    userId,
    action: AuditAction.CREATE,
    entityType: 'PURCHASE_ORDER',
    entityId: po.id,
    projectId,
    newValue: { poNumber, source: 'SITE_BILLS', bills: bills.map((b) => b.mprNumber), grandTotal: total, reimburseTo, acknowledged: true },
  });

  notifyApprovers(projectId, [...FIRST_LEVEL_APPROVER_ROLES] as UserRole[], {
    approvalId: po.approvalWorkflowId ?? '',
    entityType: 'PURCHASE_ORDER',
    entityId: po.id,
    title: 'New Approval Required',
    body: `Purchase Order ${poNumber} — ${bills.length} site bill(s) — ₹${total}`,
    url: `/pos?id=${po.id}`,
  }).catch((err) => console.error('[Push] Site bill PO notification error:', err));

  return po;
}
