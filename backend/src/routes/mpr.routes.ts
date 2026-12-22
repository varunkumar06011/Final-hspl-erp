import { assertBillProcessable, digestFiles, precheckBill, registerBill, type BillInput } from '../services/bill-registry.service';
import { Router, Response, NextFunction } from 'express';
import {
  Permission,
  MPRStatus,
  AuditAction,
  UserRole,
  VendorType,
  MPRPaymentMethod,
  isSuperAdmin,
} from '@hospital-erp/shared';
import { createMPRSchema, updateMPRSchema, listMPRSchema, approvalActionSchema, changeMPRPaymentMethodSchema, createMPRDraftSchema, updateMPRDraftSchema } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { validateMiddleware } from '../middleware/validate';
import { logAudit } from '../services/audit.service';
import { generateProjectSequenceNumber } from '../services/sequence.service';
import { streamMprPdf } from '../services/mpr-pdf.service';
import * as approvalService from '../services/approval.service';
import { MPR_APPROVAL_POLICY, mprApprovalSteps } from '../services/approval.service';
import { getStorageService, serveFile } from '../services/storage.service';
import { notifyApprovers } from '../services/push.service';
import { findLivePoForMpr } from '../services/non-vendor-po.service';
import { skipReservedRequestNumber } from '../services/proof.service';
import { REVISABLE_PO_STATUSES, syncQuotationsFromMpr, syncPoFromQuotation, hasUnpricedItems, editsStandWithoutReapproval } from '../services/mpr-revision.service';
import { ensureVendorLedger } from './ledger.routes';
import { afterMprApproved } from '../services/mpr-approval.service';
import { nextCode, resolveCatalogLines } from '../services/catalog.service';
import { CatalogItemKind, catalogNameKey, lineKey, isAdminRole, billableQuantity } from '@hospital-erp/shared';
import multer from 'multer';
import { syncChainDescription } from '../services/description-sync.service';
import { addAccount, lockVendor, recordBankChanges, BankActor } from '../services/vendor-bank.service';
import { findMprDuplicates, type DuplicateLine } from '../services/mpr-duplicate.service';
import { checkEditAccess } from '../services/edit-access.service';
import { draftSubmitProblems } from '../services/mpr-draft.service';
import { z } from 'zod';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
const allowedReceiptFileTypes = ['application/pdf', 'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff'];

// An MPR is approved by one of the heads (Project Head or Head of Construction)
// on their own; admins no longer take part (see MPR_APPROVAL_POLICY).
const HEAD_ROLES = [UserRole.PROJECT_HEAD, UserRole.HEAD_OF_CONSTRUCTION];

async function generateVendorCode(projectId: string): Promise<string> {
  return generateProjectSequenceNumber('vendor', 'vendorCode', '', 3, projectId);
}

const router = Router();
router.use(authMiddleware);

export const mprInclude = {
  createdByUser: { select: { id: true, name: true } },
  requestRaisedBy: { select: { id: true, name: true } },
  items: true,
  paymentBankAccount: { select: { id: true, bankName: true, accountHolderName: true, accountNumber: true, ifscCode: true } },
  purchaseOrders: {
    where: { deletedAt: null, status: { notIn: ['DELETED', 'CANCELLED', 'REJECTED'] } },
    select: { id: true, poNumber: true, status: true },
  },
  vendor: { select: { id: true, name: true, vendorCode: true, vendorType: true, phone: true, contactPersonPhone: true, bankName: true, accountHolderName: true, bankAccountNumber: true, ifscCode: true } },
  quotations: {
    where: { deletedAt: null },
    select: { id: true, quotationNumber: true, status: true, totalAmount: true, grandTotal: true },
  },
  approvalWorkflow: {
    include: {
      steps: {
        orderBy: { stepNumber: 'asc' as const },
        include: { approverUser: { select: { id: true, name: true, role: true } } },
      },
    },
  },
  project: { select: { name: true, officeAddress: true, hospitalAddress: true, gstNumber: true, panNumber: true, logoUrl: true } },
};

/**
 * Resolves the vendor to raise this MPR against — either an existing vendor
 * (vendorId) or a brand-new one created inline from just a name + phone +
 * type (newVendor). The inline-created vendor is a real Vendor record, so it
 * immediately shows up in the Vendors module too.
 */
async function resolveVendor(
  body: Record<string, unknown>,
  projectId: string,
  userId: string,
): Promise<string | null> {
  if (body.vendorId) {
    const vendor = await prisma.vendor.findFirst({
      where: { id: body.vendorId as string, projectId, deletedAt: null },
    });
    if (!vendor) {
      throw new Error('Vendor not found');
    }
    return vendor.id;
  }

  const newVendor = body.newVendor as { name: string; phone?: string; vendorType?: string } | undefined;
  if (newVendor?.name) {
    const vendorCode = await generateVendorCode(projectId);
    const vendor = await prisma.vendor.create({
      data: {
        projectId,
        vendorCode,
        name: newVendor.name,
        vendorType: newVendor.vendorType ?? VendorType.VENDOR,
        contactPersonPhone: newVendor.phone ?? null,
        phone: newVendor.phone ?? null,
        category: 'OTHER',
        status: 'ACTIVE',
        createdBy: userId,
      },
    });
    await ensureVendorLedger(vendor.id, projectId).catch((err) =>
      console.error(`[MPR] auto-ledger creation failed for new vendor ${vendor.id}:`, err),
    );
    return vendor.id;
  }

  return null;
}

// ── Payment type (bank transfer / cash / cheque) ──────────────────────────────

/** Bad payment input (missing bank details, non-admin editing after PO approval). */
class PaymentInputError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

interface AccountDetails { accountHolderName?: string; bankName?: string; accountNumber: string; ifscCode: string }

/** PO statuses from which the payment type is frozen for everyone except admins. */
const PO_APPROVED_STATUSES = ['APPROVED', 'PARTIALLY_DELIVERED', 'DELIVERED'];

/** True once a purchase order raised from this request has been approved. */
async function hasApprovedPo(mpr: { id: string; sitePoId?: string | null }): Promise<boolean> {
  const or: Record<string, unknown>[] = [{ mprId: mpr.id }, { quotation: { mprId: mpr.id } }];
  if (mpr.sitePoId) or.push({ id: mpr.sitePoId });
  const n = await prisma.purchaseOrder.count({
    where: { deletedAt: null, status: { in: PO_APPROVED_STATUSES }, OR: or as never },
  });
  return n > 0;
}

/** Before PO approval anyone who can edit the request may change the payment type; afterwards only admins. */
async function assertCanChangePayment(
  user: { role: string; extraPermissions?: readonly string[] | null },
  mpr: { id: string; sitePoId?: string | null },
): Promise<void> {
  if (isAdminRole(user.role) || isSuperAdmin(user.extraPermissions)) return;
  if (await hasApprovedPo(mpr)) {
    throw new PaymentInputError('The purchase order is already approved - only an admin can change the payment type now', 403);
  }
}

/**
 * Checks the payment type before anything is written: bank transfer needs a vendor, and either a
 * saved account of the vendor (vendorBankAccountId), typed details, or the vendor's primary account.
 */
async function validatePayment(
  method: string,
  details: AccountDetails | undefined,
  vendor: { vendorId?: string | null; hasNewVendor?: boolean; vendorBankAccountId?: string | null },
  projectId: string,
): Promise<void> {
  if (method !== MPRPaymentMethod.BANK_TRANSFER) return;
  if (!vendor.vendorId && !vendor.hasNewVendor) {
    throw new PaymentInputError('Choose a vendor before selecting bank transfer');
  }
  if (details || vendor.vendorBankAccountId) return;
  if (vendor.vendorId) {
    const v = await prisma.vendor.findFirst({
      where: { id: vendor.vendorId, projectId, deletedAt: null },
      select: { bankAccountNumber: true, ifscCode: true },
    });
    if (v?.bankAccountNumber && v?.ifscCode) return;
    // A primary account still waiting for approval is not on the vendor's columns yet.
    const primary = await prisma.vendorBankAccount.findFirst({
      where: { vendorId: vendor.vendorId, isPrimary: true, deletedAt: null, vendor: { projectId, deletedAt: null } },
      select: { id: true },
    });
    if (primary) return;
  }
  throw new PaymentInputError('Account number and IFSC code are required for a bank transfer');
}

/**
 * The vendor bank account a bank-transfer request pays to (stored on the request). Returns null for
 * cash / cheque.
 * - A saved account chosen in the form must belong to the vendor and is used as it is.
 * - Typed details reuse an existing account with the same number and IFSC; otherwise they are added
 *   to the vendor's accounts. The primary account does not change, unless the vendor has none yet.
 * - Neither given: the vendor's primary account.
 */
async function resolvePayeeAccount(args: {
  method: string | null | undefined;
  vendorId: string | null;
  details?: AccountDetails;
  vendorBankAccountId?: string | null;
  projectId: string;
  actor: BankActor;
}): Promise<string | null> {
  if (args.method !== MPRPaymentMethod.BANK_TRANSFER) return null;
  if (!args.vendorId) throw new PaymentInputError('Choose a vendor before selecting bank transfer');
  const vendorId = args.vendorId;
  const projectId = args.projectId;
  const ownedBy = { vendorId, deletedAt: null, vendor: { projectId, deletedAt: null } };

  if (args.vendorBankAccountId) {
    const chosen = await prisma.vendorBankAccount.findFirst({ where: { id: args.vendorBankAccountId, ...ownedBy }, select: { id: true } });
    if (!chosen) throw new PaymentInputError('The selected bank account does not belong to this vendor');
    return chosen.id;
  }
  if (!args.details) {
    const primary = await prisma.vendorBankAccount.findFirst({ where: { ...ownedBy, isPrimary: true }, select: { id: true } });
    return primary?.id ?? null;
  }

  const d = args.details;
  const existing = await prisma.vendorBankAccount.findFirst({
    where: { ...ownedBy, accountNumber: d.accountNumber, ifscCode: d.ifscCode },
    select: { id: true },
  });
  if (existing) return existing.id;

  // Typed on a request by someone who cannot approve bank details: it waits for verification.
  const { account, change } = await prisma.$transaction(async (tx) => {
    await lockVendor(tx, vendorId);
    return addAccount(tx, vendorId, d, args.actor);
  });
  await recordBankChanges(projectId, vendorId, args.actor.id, [change]);
  return account.id;
}

/** Whether the account a request would pay to is the one it already pays to (no new account is made). */
async function isCurrentPayee(
  currentPayeeId: string | null,
  vendorBankAccountId: string | null | undefined,
  details: AccountDetails | undefined,
): Promise<boolean> {
  if (vendorBankAccountId) return vendorBankAccountId === currentPayeeId;
  if (!details || !currentPayeeId) return false;
  const cur = await prisma.vendorBankAccount.findUnique({ where: { id: currentPayeeId }, select: { accountNumber: true, ifscCode: true } });
  return cur?.accountNumber === details.accountNumber && cur?.ifscCode === details.ifscCode;
}

/** Statuses that do not count as a real earlier request when flagging repeat shipments. */
const NON_SHIPMENT_STATUSES = [MPRStatus.DRAFT, MPRStatus.REJECTED, MPRStatus.CANCELLED];

const normalizeMaterialName = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');
const materialKey = (item: { materialName: string; materialCode?: string | null }) => normalizeMaterialName(item.materialName);

/**
 * Flags repeat requests: when the same material is asked from the same vendor again,
 * the later request is the "2nd shipment", then the "3rd" and so on. Adds
 * `shipmentFlags` (only for repeated materials) and `shipmentNo` (highest of them,
 * 1 when nothing repeats) to every MPR.
 */
async function withShipmentFlags<T extends { id: string; vendorId: string | null; createdAt: Date; items: { materialName: string; materialCode?: string | null }[] }>(
  projectId: string,
  mprs: T[],
) {
  const vendorIds = Array.from(new Set(mprs.map((m) => m.vendorId).filter((v): v is string => !!v)));
  const earlier = vendorIds.length
    ? await prisma.materialPurchaseRequestItem.findMany({
        where: { mpr: { projectId, deletedAt: null, vendorId: { in: vendorIds }, status: { notIn: NON_SHIPMENT_STATUSES } } },
        select: { materialName: true, materialCode: true, mpr: { select: { id: true, vendorId: true, createdAt: true } } },
      })
    : [];
  // vendor + material -> the distinct requests that contain it, oldest first
  const byKey = new Map<string, { id: string; createdAt: Date }[]>();
  for (const row of earlier) {
    const key = `${row.mpr.vendorId}|${materialKey(row)}`;
    const list = byKey.get(key) ?? [];
    if (!list.some((m) => m.id === row.mpr.id)) list.push({ id: row.mpr.id, createdAt: row.mpr.createdAt });
    byKey.set(key, list);
  }
  for (const list of byKey.values()) list.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));

  return mprs.map((mpr) => {
    const shipmentFlags: { materialName: string; shipmentNo: number }[] = [];
    if (mpr.vendorId && !NON_SHIPMENT_STATUSES.includes(((mpr as unknown as { status?: MPRStatus }).status) as MPRStatus)) {
      for (const item of mpr.items) {
        const list = byKey.get(`${mpr.vendorId}|${materialKey(item)}`) ?? [];
        const position = list.findIndex((m) => m.id === mpr.id);
        if (position >= 1) shipmentFlags.push({ materialName: item.materialName, shipmentNo: position + 1 });
      }
    }
    return { ...mpr, shipmentFlags, shipmentNo: shipmentFlags.reduce((max, f) => Math.max(max, f.shipmentNo), 1) };
  });
}

/**
 * One material, one code. Every requested line is linked to the item catalog (an existing
 * item when the name or picked item matches, else a new one) and takes the item's code and
 * the item's own spec, so the same material can never end up under two codes.
 */
function catalogLines<T extends { materialName: string; materialCode?: string | null; itemId?: string | null; specification?: string | null; unit?: string | null; quantity: unknown; estimatedRate?: unknown; gstRate?: unknown }>(
  items: T[],
  requestType: string | null | undefined,
  userId: string,
) {
  return resolveCatalogLines(items, {
    kind: requestType === 'SERVICE' ? CatalogItemKind.SERVICE : CatalogItemKind.MATERIAL,
    userId,
  });
}

/**
 * Prices the lines of a request. Every line carries its own GST % (a line without one takes
 * the request's %); the request keeps one summary %: the shared rate, or the blended rate
 * (GST / subtotal) when the lines differ.
 */
function priceItems<T extends { quantity: unknown; unit?: string | null; estimatedRate?: unknown; gstRate?: unknown }>(
  items: T[],
  requestRate: number,
) {
  const lines = items.map((item) => {
    const base = billableQuantity(Number(item.quantity), item.unit) * (Number(item.estimatedRate) || 0);
    const gstRate = item.gstRate != null && item.gstRate !== '' ? Number(item.gstRate) : requestRate;
    return { ...item, gstRate, estimatedAmount: base };
  });
  const estimatedSubtotal = lines.reduce((sum, l) => sum + l.estimatedAmount, 0);
  const estimatedGstAmount = lines.reduce((sum, l) => sum + (l.estimatedAmount * l.gstRate) / 100, 0);
  const rates = new Set(lines.filter((l) => l.estimatedAmount > 0).map((l) => l.gstRate));
  const estimatedGstRate = rates.size === 1
    ? [...rates][0]
    : rates.size === 0 ? requestRate : Math.round((estimatedGstAmount / estimatedSubtotal) * 10000) / 100;
  return { lines, estimatedSubtotal, estimatedGstAmount, estimatedGstRate, estimatedTotal: estimatedSubtotal + estimatedGstAmount };
}

/** Material requests are numbered <code>-MPR001, service requests <code>-SR001. */
function nextRequestNumber(projectId: string, requestType: string | null | undefined) {
  return generateProjectSequenceNumber('materialPurchaseRequest', 'mprNumber', requestType === 'SERVICE' ? 'SR' : 'MPR', 3, projectId).then((n) => skipReservedRequestNumber(projectId, n));
}

// GET /material-catalog — older clients' type-ahead: the item catalog in the old shape.
router.get(
  '/material-catalog',
  rbacMiddleware(Permission.VIEW_MPR),
  async (_req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const items = await prisma.catalogItem.findMany({
        where: { isActive: true },
        select: { id: true, name: true, code: true, unit: true, kind: true, _count: { select: { mprItems: true, poItems: true } } },
        take: 10000,
      });
      res.json({
        data: items
          .map((i) => ({ itemId: i.id, materialName: i.name, materialCode: i.code, unit: i.unit, kind: i.kind, uses: i._count.mprItems + i._count.poItems }))
          .sort((a, b) => b.uses - a.uses || a.materialName.localeCompare(b.materialName)),
      });
    } catch (error) {
      next(error);
    }
  },
);

// GET /next-material-code — kept for older clients; codes are now given by the item catalog
// when a new item is saved, so this only reports the next free catalog code.
router.get(
  '/next-material-code',
  rbacMiddleware(Permission.VIEW_MPR),
  async (_req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const code = await nextCode(prisma, CatalogItemKind.MATERIAL);
      res.json({ prefix: 'MAT-', next: Number(code.slice(4)), width: 4 });
    } catch (error) {
      next(error);
    }
  },
);

// GET / — list MPRs
router.get(
  '/',
  rbacMiddleware(Permission.VIEW_MPR),
  validateMiddleware(listMPRSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const page = Number(req.query.page) || 1;
      const limit = Number(req.query.limit) || 20;
      const search = req.query.search as string | undefined;
      const status = req.query.status as string | undefined;
      const vendorId = req.query.vendorId as string | undefined;

      const requestType = req.query.requestType as string | undefined;

      // Site bills live on their own page (Site Bills); keep them out of this list.
      const where: Record<string, unknown> = { projectId, deletedAt: null, isSiteBill: false };
      if (status) where.status = status;
      if (requestType) where.requestType = requestType;
      if (vendorId) where.vendorId = vendorId;
      if (search) where.OR = [{ mprNumber: { contains: search, mode: 'insensitive' } }, { legacyNumber: { contains: search, mode: 'insensitive' } }, { voucherNumber: { contains: search, mode: 'insensitive' } }];

      const [items, total] = await Promise.all([
        prisma.materialPurchaseRequest.findMany({
          where,
          include: mprInclude,
          orderBy: { date: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.materialPurchaseRequest.count({ where }),
      ]);

      res.json({ data: await withShipmentFlags(projectId, items), total, page, limit });
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id — single MPR
router.get(
  '/:id',
  rbacMiddleware(Permission.VIEW_MPR),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const record = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: mprInclude,
      });
      if (!record) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }
      res.json((await withShipmentFlags(projectId, [record]))[0]);
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/variance — MPR requested vs Quotation quoted vs PO ordered,
// matched by material name across the chain (MPR → Quotation(s) → PO(s)).
router.get(
  '/:id/variance',
  rbacMiddleware(Permission.VIEW_MPR),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const mpr = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: {
          items: true,
          quotations: {
            where: { deletedAt: null },
            include: {
              items: true,
              purchaseOrders: { where: { deletedAt: null }, include: { items: true } },
            },
          },
        },
      });
      if (!mpr) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }

      const key = (name: string) => name.trim().toLowerCase();

      type Row = {
        materialName: string;
        unit: string | null;
        requestedQty: number;
        quotedQty: number;
        quotedRate: number;
        orderedQty: number;
        orderedRate: number;
        qtyVarianceVsRequested: number; // quoted - requested
        qtyVarianceVsQuoted: number; // ordered - quoted
        rateVarianceVsQuoted: number; // ordered rate - quoted rate
      };

      const rows = new Map<string, Row>();
      const ensureRow = (materialName: string, unit: string | null) => {
        const k = key(materialName);
        let row = rows.get(k);
        if (!row) {
          row = {
            materialName,
            unit,
            requestedQty: 0,
            quotedQty: 0,
            quotedRate: 0,
            orderedQty: 0,
            orderedRate: 0,
            qtyVarianceVsRequested: 0,
            qtyVarianceVsQuoted: 0,
            rateVarianceVsQuoted: 0,
          };
          rows.set(k, row);
        }
        return row;
      };

      for (const item of mpr.items) {
        const row = ensureRow(item.materialName, item.unit);
        row.requestedQty += Number(item.quantity);
      }
      for (const quotation of mpr.quotations) {
        for (const item of quotation.items) {
          const row = ensureRow(item.materialName, item.unit);
          row.quotedQty += Number(item.quantity);
          row.quotedRate = Number(item.unitPrice); // last quotation wins if multiple
        }
        for (const po of quotation.purchaseOrders) {
          for (const item of po.items) {
            const row = ensureRow(item.materialName, item.unit);
            row.orderedQty += Number(item.quantity);
            row.orderedRate = Number(item.unitPrice);
          }
        }
      }

      const result = Array.from(rows.values()).map((row) => ({
        ...row,
        qtyVarianceVsRequested: row.quotedQty - row.requestedQty,
        qtyVarianceVsQuoted: row.orderedQty - row.quotedQty,
        rateVarianceVsQuoted: row.orderedRate - row.quotedRate,
      }));

      res.json({ mprId: mpr.id, mprNumber: mpr.mprNumber, items: result });
    } catch (error) {
      next(error);
    }
  }
);

// POST /duplicate-check — has this vendor already been asked for the same items and quantities?
// Used by the request form before saving. Read-only (never creates catalog items).
const duplicateCheckSchema = z.object({
  body: z.object({
    vendorId: z.string().uuid().optional(),
    requestType: z.enum(['MATERIAL', 'SERVICE']).optional(),
    excludeId: z.string().uuid().optional(),
    estimatedGstRate: z.coerce.number().min(0).max(100).optional(),
    items: z
      .array(
        z.object({
          itemId: z.string().uuid().nullish(),
          materialName: z.string().trim().min(1),
          specification: z.string().nullish(),
          quantity: z.coerce.number().positive(),
          unit: z.string().nullish(),
          estimatedRate: z.coerce.number().min(0).optional(),
          gstRate: z.coerce.number().min(0).max(100).nullish(),
        }),
      )
      .min(1)
      .max(200),
  }),
});

router.post(
  '/duplicate-check',
  rbacMiddleware(Permission.CREATE_MPR),
  validateMiddleware(duplicateCheckSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { vendorId, requestType, excludeId, items } = req.body;
      const { estimatedTotal } = priceItems(items, Number(req.body.estimatedGstRate) || 0);
      res.json(await findMprDuplicates({ projectId, vendorId, requestType, excludeId, total: estimatedTotal, lines: items as DuplicateLine[] }));
    } catch (error) {
      next(error);
    }
  },
);

// GET /:id/duplicates — is this saved request a repeat of an earlier one (and was it paid already)?
router.get(
  '/:id/duplicates',
  rbacMiddleware(Permission.VIEW_MPR),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const mpr = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        select: { id: true, vendorId: true, requestType: true, estimatedTotal: true, items: { select: { itemId: true, materialName: true, specification: true, quantity: true } } },
      });
      if (!mpr) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }
      res.json(
        await findMprDuplicates({
          projectId,
          vendorId: mpr.vendorId,
          requestType: mpr.requestType,
          excludeId: mpr.id,
          total: Number(mpr.estimatedTotal),
          lines: mpr.items.map((i) => ({ itemId: i.itemId, materialName: i.materialName, specification: i.specification, quantity: Number(i.quantity) })),
        }),
      );
    } catch (error) {
      next(error);
    }
  },
);

// "Save as draft" is validated by the lenient draft schema, everything else as strictly as ever.
function validateRequest(strict: z.ZodTypeAny, draft: z.ZodTypeAny) {
  const full = validateMiddleware(strict);
  const lenient = validateMiddleware(draft);
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) =>
    (req.body?.saveAsDraft === true ? lenient : full)(req, res, next);
}

// POST / — create MPR
router.post(
  '/',
  rbacMiddleware(Permission.CREATE_MPR),
  validateRequest(createMPRSchema, createMPRDraftSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);

      const asDraft = req.body.saveAsDraft === true;
      // Reading the next number and checking the payment details are independent reads: asked together
      // (each database round trip is slow). A refused payment still ends the request before anything is written.
      const [mprNumber] = await Promise.all([
        nextRequestNumber(projectId, req.body.requestType),
        asDraft
          ? Promise.resolve()
          : validatePayment(req.body.paymentMethod, req.body.accountDetails, { vendorId: req.body.vendorId, hasNewVendor: !!req.body.newVendor?.name, vendorBankAccountId: req.body.vendorBankAccountId }, projectId),
      ]);
      const vendorId = await resolveVendor(req.body, projectId, req.user!.id);
      // A draft may have chosen bank transfer before choosing the vendor.
      const paymentBankAccountId = asDraft && !vendorId ? null : await resolvePayeeAccount({
        method: req.body.paymentMethod,
        vendorId,
        details: req.body.accountDetails,
        vendorBankAccountId: req.body.vendorBankAccountId,
        projectId,
        actor: req.user!,
      });

      const items = await catalogLines(req.body.items, req.body.requestType, req.user!.id);
      // Estimated amounts, with each line's own GST %
      const { lines: computedItems, estimatedSubtotal, estimatedGstRate, estimatedGstAmount, estimatedTotal } =
        priceItems(items, Number(req.body.estimatedGstRate) || 0);

      const record = await prisma.materialPurchaseRequest.create({
        data: {
          projectId,
          mprNumber,
          vendorId,
          paymentMethod: req.body.paymentMethod,
          paymentBankAccountId,
          requestType: req.body.requestType || 'MATERIAL',
          serviceCategory: req.body.serviceCategory || null,
          servicePeriodStart: req.body.servicePeriodStart ? new Date(req.body.servicePeriodStart) : null,
          servicePeriodEnd: req.body.servicePeriodEnd ? new Date(req.body.servicePeriodEnd) : null,
          requiredBy: req.body.requiredBy ? new Date(req.body.requiredBy) : null,
          department: req.body.department || null,
          priority: req.body.priority || null,
          status: MPRStatus.DRAFT,
          description: req.body.description || null,
          deliveryAddress: req.body.deliveryAddress || null,
          contactPerson: req.body.contactPerson || null,
          contactNumber: req.body.contactNumber || null,
          voucherNumber: req.body.voucherNumber || null,
          billingAddress: req.body.billingAddress || null,
          stateCode: req.body.stateCode || null,
          requestRaisedById: req.body.requestRaisedById || null,
          estimatedSubtotal,
          estimatedGstRate,
          estimatedGstAmount,
          estimatedTotal,
          technicalRequirements: req.body.technicalRequirements || null,
          createdBy: req.user!.id,
          items: {
            create: computedItems.map((item: any) => ({
              materialName: item.materialName,
              materialCode: item.materialCode || null,
              itemId: item.itemId,
              specification: item.specification || null,
              quantity: item.quantity,
              unit: item.unit || null,
              requiredDate: item.requiredDate ? new Date(item.requiredDate) : null,
              estimatedRate: item.estimatedRate,
              estimatedAmount: item.estimatedAmount,
              gstRate: item.gstRate,
              remarks: item.remarks || null,
            })),
          },
        },
        include: mprInclude,
      });

      // The audit entry and the repeat check are independent: done together.
      // Saved either way; if it repeats an earlier request the response says so (and what was paid).
      const [, duplicate] = await Promise.all([
        logAudit({ userId: req.user!.id, action: AuditAction.CREATE_MPR, entityType: 'material_purchase_requests', entityId: record.id, projectId, newValue: { mprNumber: record.mprNumber } }),
        findMprDuplicates({
          projectId,
          vendorId,
          requestType: record.requestType,
          excludeId: record.id,
          total: Number(record.estimatedTotal),
          lines: record.items.map((i) => ({ itemId: i.itemId, materialName: i.materialName, specification: i.specification, quantity: Number(i.quantity) })),
        }),
      ]);
      res.status(201).json({ ...record, duplicateWarning: duplicate.level === 'NONE' && !duplicate.loosePayments.length ? null : duplicate });
    } catch (error) {
      if (error instanceof PaymentInputError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      if (error instanceof Error && error.message === 'Vendor not found') {
        res.status(400).json({ error: error.message });
        return;
      }
      next(error);
    }
  }
);

// PUT /:id — update MPR. Allowed while DRAFT or SUBMITTED (an edit made
// while awaiting approval resets and re-raises the approval workflow, since
// the numbers/items the approvers saw no longer match).
router.put(
  '/:id',
  rbacMiddleware(Permission.CREATE_MPR),
  validateRequest(updateMPRSchema, updateMPRDraftSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }
      // An approved MPR can be edited too — it goes back through approval.
      const wasApproved = existing.status === MPRStatus.APPROVED || existing.status === MPRStatus.QUOTATIONS_RECEIVED;
      let wasSubmitted = existing.status === MPRStatus.SUBMITTED || wasApproved;
      if (existing.status !== MPRStatus.DRAFT && !wasSubmitted) {
        res.status(400).json({ error: 'Cannot edit MPR after it has been rejected, cancelled, or closed' });
        return;
      }
      const asDraft = req.body.saveAsDraft === true;
      if (asDraft && existing.status !== MPRStatus.DRAFT) {
        res.status(400).json({ error: 'Only a draft can be saved as a draft' });
        return;
      }
      // A Supervisor needs an approved edit-access request once a head has approved the request.
      const access = await checkEditAccess(req.user!, 'MATERIAL_PURCHASE_REQUEST', existing.id, wasApproved);
      if (!access.ok) {
        res.status(403).json({ error: access.message, code: access.code });
        return;
      }
      // Approved MPR with quotation(s) raised: it stays approved, the change is
      // pushed into the quotation(s) and the linked PO is re-approved instead.
      let linkedQuotations: { id: string }[] = [];
      if (wasApproved) {
        const [quotations, po] = await Promise.all([
          prisma.quotation.findMany({
            where: { mprId: existing.id, deletedAt: null, status: { not: 'DELETED' } },
            select: { id: true },
          }),
          findLivePoForMpr(existing.id),
        ]);
        if (po) {
          res.status(400).json({ error: `Purchase Order ${po.poNumber} has been raised from this request — it cannot be edited` });
          return;
        }
        if (quotations.length > 0) {
          linkedQuotations = quotations;
          const livePos = await prisma.purchaseOrder.findMany({
            where: {
              quotationId: { in: quotations.map((q) => q.id) },
              deletedAt: null,
              status: { notIn: ['DELETED', 'CANCELLED', 'REJECTED'] },
            },
            select: { poNumber: true, status: true, invoices: { where: { deletedAt: null }, select: { id: true }, take: 1 } },
          });
          const blocked = livePos.find((p) => !REVISABLE_PO_STATUSES.includes(p.status) || p.invoices.length > 0);
          if (blocked) {
            res.status(400).json({
              error: `Purchase Order ${blocked.poNumber} is already ${blocked.invoices.length > 0 ? 'invoiced' : blocked.status.toLowerCase().replace(/_/g, ' ')} — this request can no longer be edited`,
            });
            return;
          }
          if (req.body.items) {
            const incoming = req.body.items as { materialName: string; itemId?: string | null }[];
            const newNames = new Set(incoming.map((i) => catalogNameKey(i.materialName)));
            const newIds = new Set(incoming.map((i) => i.itemId).filter(Boolean));
            const current = await prisma.materialPurchaseRequestItem.findMany({ where: { mprId: existing.id }, select: { materialName: true, itemId: true } });
            const removed = current.find((i) => !newNames.has(catalogNameKey(i.materialName)) && !(i.itemId && newIds.has(i.itemId)));
            if (removed) {
              res.status(400).json({ error: `"${removed.materialName}" cannot be removed — a quotation/PO exists for this request. You can add items or change quantities.` });
              return;
            }
          }
          wasSubmitted = false;
        } else if (await prisma.purchaseOrder.count({ where: { mprId: existing.id, deletedAt: null, status: 'REJECTED' } })) {
          // Its PO was rejected: the edited request stays approved so a fresh PO
          // can be raised straight away (that PO goes through its own approval).
          wasSubmitted = false;
        }
      }

      const updateData: Record<string, unknown> = {};
      if (req.body.serviceCategory !== undefined) updateData.serviceCategory = req.body.serviceCategory || null;
      if (req.body.servicePeriodStart !== undefined) updateData.servicePeriodStart = req.body.servicePeriodStart ? new Date(req.body.servicePeriodStart) : null;
      if (req.body.servicePeriodEnd !== undefined) updateData.servicePeriodEnd = req.body.servicePeriodEnd ? new Date(req.body.servicePeriodEnd) : null;
      if (req.body.requiredBy !== undefined) updateData.requiredBy = req.body.requiredBy ? new Date(req.body.requiredBy) : null;
      if (req.body.department !== undefined) updateData.department = req.body.department || null;
      if (req.body.priority !== undefined) updateData.priority = req.body.priority || null;
      if (req.body.description !== undefined) updateData.description = req.body.description || null;
      if (req.body.deliveryAddress !== undefined) updateData.deliveryAddress = req.body.deliveryAddress || null;
      if (req.body.contactPerson !== undefined) updateData.contactPerson = req.body.contactPerson || null;
      if (req.body.contactNumber !== undefined) updateData.contactNumber = req.body.contactNumber || null;
      if (req.body.voucherNumber !== undefined) updateData.voucherNumber = req.body.voucherNumber || null;
      if (req.body.billingAddress !== undefined) updateData.billingAddress = req.body.billingAddress || null;
      if (req.body.stateCode !== undefined) updateData.stateCode = req.body.stateCode || null;
      if (req.body.requestRaisedById !== undefined) updateData.requestRaisedById = req.body.requestRaisedById || null;
      if (req.body.technicalRequirements !== undefined) updateData.technicalRequirements = req.body.technicalRequirements || null;
      if (req.body.estimatedGstRate !== undefined) updateData.estimatedGstRate = Number(req.body.estimatedGstRate);

      // Payment type: validated before any vendor is created; bank details go to the vendor.
      const vendorChanged = req.body.vendorId !== undefined || req.body.newVendor !== undefined;
      const effectiveMethod: string | null = req.body.paymentMethod ?? existing.paymentMethod ?? null;
      const paymentTouched = req.body.paymentMethod !== undefined || req.body.accountDetails !== undefined || req.body.vendorBankAccountId !== undefined;
      // The lock only bites when something actually changes (the edit form re-sends the current values).
      let paymentChanged = req.body.paymentMethod !== undefined && req.body.paymentMethod !== existing.paymentMethod;
      if (!paymentChanged && effectiveMethod === MPRPaymentMethod.BANK_TRANSFER && existing.vendorId && !vendorChanged && paymentTouched) {
        // The stored payee, or the vendor's primary account for requests made before accounts were stored.
        const currentPayeeId = existing.paymentBankAccountId
          ?? (await prisma.vendorBankAccount.findFirst({ where: { vendorId: existing.vendorId, isPrimary: true }, select: { id: true } }))?.id
          ?? null;
        paymentChanged = !(await isCurrentPayee(currentPayeeId, req.body.vendorBankAccountId, req.body.accountDetails));
      }
      if (paymentChanged) await assertCanChangePayment(req.user!, existing);
      if (!asDraft && effectiveMethod === MPRPaymentMethod.BANK_TRANSFER && (paymentTouched || vendorChanged)) {
        await validatePayment(
          effectiveMethod,
          req.body.accountDetails,
          { vendorId: vendorChanged ? req.body.vendorId : existing.vendorId, hasNewVendor: !!req.body.newVendor?.name, vendorBankAccountId: req.body.vendorBankAccountId },
          projectId,
        );
      }
      if (req.body.paymentMethod !== undefined) updateData.paymentMethod = req.body.paymentMethod;

      if (vendorChanged) {
        updateData.vendorId = await resolveVendor(req.body, projectId, req.user!.id);
      }
      if (effectiveMethod === MPRPaymentMethod.BANK_TRANSFER) {
        const payeeVendorId = (updateData.vendorId as string | null | undefined) ?? existing.vendorId;
        if ((paymentTouched || vendorChanged) && !(asDraft && !payeeVendorId)) {
          updateData.paymentBankAccountId = await resolvePayeeAccount({
            method: effectiveMethod,
            vendorId: payeeVendorId,
            details: req.body.accountDetails,
            vendorBankAccountId: req.body.vendorBankAccountId,
            projectId,
            actor: req.user!,
          });
        }
      } else {
        updateData.paymentBankAccountId = null;
      }

      // Rates as they were, so a changed rate can be pushed into the quotations.
      const previousItems = linkedQuotations.length > 0 && req.body.items
        ? await prisma.materialPurchaseRequestItem.findMany({ where: { mprId: existing.id } })
        : [];

      // If items are provided, recompute totals and replace items
      if (req.body.items) {
        const items = await catalogLines(req.body.items, req.body.requestType ?? existing.requestType, req.user!.id);
        const { lines: computedItems, estimatedSubtotal, estimatedGstRate, estimatedGstAmount, estimatedTotal } =
          priceItems(items, Number(updateData.estimatedGstRate ?? existing.estimatedGstRate) || 0);

        updateData.estimatedGstRate = estimatedGstRate;
        updateData.estimatedSubtotal = estimatedSubtotal;
        updateData.estimatedGstAmount = estimatedGstAmount;
        updateData.estimatedTotal = estimatedTotal;

        // Delete old items and create new ones
        await prisma.materialPurchaseRequestItem.deleteMany({ where: { mprId: req.params.id } });
        updateData.items = {
          create: computedItems.map((item: any) => ({
            materialName: item.materialName,
            materialCode: item.materialCode || null,
            itemId: item.itemId,
            specification: item.specification || null,
            quantity: item.quantity,
            unit: item.unit || null,
            requiredDate: item.requiredDate ? new Date(item.requiredDate) : null,
            estimatedRate: item.estimatedRate,
            estimatedAmount: item.estimatedAmount,
            gstRate: item.gstRate,
            remarks: item.remarks || null,
          })),
        };
      } else if (req.body.estimatedGstRate !== undefined) {
        // One new rate for every existing line
        const estimatedSubtotal = Number(existing.estimatedSubtotal);
        const estimatedGstRate = Number(updateData.estimatedGstRate);
        const estimatedGstAmount = (estimatedSubtotal * estimatedGstRate) / 100;
        updateData.estimatedGstAmount = estimatedGstAmount;
        updateData.estimatedTotal = estimatedSubtotal + estimatedGstAmount;
        await prisma.materialPurchaseRequestItem.updateMany({ where: { mprId: existing.id }, data: { gstRate: estimatedGstRate } });
      }

      // An edit by an admin, Project Head or Head of Construction stands as it is: no new
      // approval round, status and workflow stay (and the linked PO keeps its approvals).
      const adminEdit = editsStandWithoutReapproval(req.user!) || isAdminRole(req.user!.role) || approvalService.canOverride(req.user!) || access.viaGrant;
      if (adminEdit) wasSubmitted = false;

      let record;
      if (wasSubmitted) {
        record = await prisma.$transaction(async (tx) => {
          await tx.approvalWorkflow.deleteMany({
            where: { entityType: 'MATERIAL_PURCHASE_REQUEST', entityId: existing.id },
          });

          const workflow = await tx.approvalWorkflow.create({
            data: {
              entityType: 'MATERIAL_PURCHASE_REQUEST',
              entityId: existing.id,
              projectId,
              status: 'VERIFICATION',
              currentStep: 0,
              minApprovers: 1,
              approvalPolicy: MPR_APPROVAL_POLICY,
              steps: { create: mprApprovalSteps() },
            },
          });

          return tx.materialPurchaseRequest.update({
            where: { id: req.params.id },
            data: { ...updateData, approvalWorkflowId: workflow.id, status: MPRStatus.SUBMITTED },
            include: mprInclude,
          });
        });
      } else {
        record = await prisma.materialPurchaseRequest.update({
          where: { id: req.params.id },
          data: updateData,
          include: mprInclude,
        });
      }

      await logAudit({ userId: req.user!.id, action: AuditAction.UPDATE_MPR, entityType: 'material_purchase_requests', entityId: record.id, projectId, newValue: { mprNumber: record.mprNumber, ...(access.ok && access.requestId ? { editAccessRequestId: access.requestId } : {}) } });
      // The request's description is the master copy: quotations, POs and payments follow it.
      if (req.body.description !== undefined) await syncChainDescription({ mprId: record.id }, req.body.description);

      if (wasSubmitted) {
        notifyApprovers(projectId, HEAD_ROLES as UserRole[], {
          approvalId: record.approvalWorkflowId!,
          entityType: 'MATERIAL_PURCHASE_REQUEST',
          entityId: record.id,
          title: 'Material Purchase Request Updated — Approval Required',
          body: `Material Purchase Request ${record.mprNumber} — ₹${Number(record.estimatedTotal).toLocaleString('en-IN')}`,
          url: `/material-purchase-requests?id=${record.id}`,
        }).catch((err) => console.error('[Push] MPR notification error:', err));
      }

      // Push the revised lines into the linked quotation(s); the PO is re-sent
      // for approval right away only when every quotation line is priced.
      let revision: { quotationsUpdated: number; pricingPending: boolean; poResubmitted: string[] } | undefined;
      if (linkedQuotations.length > 0 && req.body.items) {
        // Positional: two lines of the same item + spec must each keep their own rate.
        const unusedOld = [...previousItems];
        const rateChanges = record.items.map((i) => {
          const at = unusedOld.findIndex((p) => lineKey(p) === lineKey(i));
          const old = at >= 0 ? unusedOld.splice(at, 1)[0] : undefined;
          return Number(i.estimatedRate) > 0 && (!old || Number(old.estimatedRate) !== Number(i.estimatedRate)) ? Number(i.estimatedRate) : undefined;
        });
        const quotationIds = await syncQuotationsFromMpr(
          record.id,
          record.items.map((i) => ({ materialName: i.materialName, itemId: i.itemId, specification: i.specification, quantity: Number(i.quantity), unit: i.unit })),
          Number(record.estimatedGstRate),
          rateChanges,
        );
        const poResubmitted: string[] = [];
        for (const qid of quotationIds) {
          const poNumber = await syncPoFromQuotation(qid, projectId, req.user!.id, `Items revised on ${record.mprNumber}`, !adminEdit);
          if (poNumber) poResubmitted.push(poNumber);
        }
        const pending = await prisma.quotationItem.findMany({ where: { quotationId: { in: quotationIds } }, select: { unitPrice: true } });
        revision = { quotationsUpdated: quotationIds.length, pricingPending: hasUnpricedItems(pending), poResubmitted };
      }

      res.json(revision ? { ...record, revision } : record);
    } catch (error) {
      if (error instanceof PaymentInputError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      if (error instanceof Error && error.message === 'Vendor not found') {
        res.status(400).json({ error: error.message });
        return;
      }
      next(error);
    }
  }
);

// POST /:id/payment-method — change only the payment type (bank transfer / cash / cheque)
// and, for a bank transfer, the vendor's account details. No re-approval. Anyone who can
// edit requests may do it until a PO from this request is approved; after that, admins only.
router.post(
  '/:id/payment-method',
  rbacMiddleware(Permission.CREATE_MPR),
  validateMiddleware(changeMPRPaymentMethodSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }
      if (existing.status === MPRStatus.CANCELLED) {
        res.status(400).json({ error: 'A cancelled request cannot be changed' });
        return;
      }
      await assertCanChangePayment(req.user!, existing);
      const { paymentMethod, accountDetails, vendorBankAccountId } = req.body;
      await validatePayment(paymentMethod, accountDetails, { vendorId: existing.vendorId, vendorBankAccountId }, projectId);
      const paymentBankAccountId = await resolvePayeeAccount({
        method: paymentMethod,
        vendorId: existing.vendorId,
        details: accountDetails,
        vendorBankAccountId,
        projectId,
        actor: req.user!,
      });
      const record = await prisma.materialPurchaseRequest.update({
        where: { id: existing.id },
        data: { paymentMethod, paymentBankAccountId },
        include: mprInclude,
      });
      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE_MPR,
        entityType: 'material_purchase_requests',
        entityId: existing.id,
        projectId,
        oldValue: { paymentMethod: existing.paymentMethod },
        newValue: { paymentMethod, noReapproval: true },
      });
      res.json(record);
    } catch (error) {
      if (error instanceof PaymentInputError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      next(error);
    }
  }
);

// POST /:id/submit — change status from DRAFT to SUBMITTED and kick off the
// approval workflow: a single ADMIN approval is enough on its own ("full"
// approval — Kaushal Sir); a PROJECT_HEAD or HEAD_OF_CONSTRUCTION approval
// on its own is only "half" — it still needs an admin's sign-off too
// (Nagarjuna Sir / Ashok Sir). Same HEAD_GROUPS policy used for invoices.
router.post(
  '/:id/submit',
  rbacMiddleware(Permission.CREATE_MPR),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { items: true, vendor: { select: { bankAccountNumber: true, ifscCode: true } } },
      });
      if (!existing) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }
      if (existing.status !== MPRStatus.DRAFT) {
        res.status(400).json({ error: 'Only DRAFT MPRs can be submitted' });
        return;
      }
      const problems = draftSubmitProblems(existing);
      if (problems.length) {
        res.status(400).json({ error: `This draft is not complete yet. Open it with Edit and ${problems.join('; ')}.` });
        return;
      }

      const record = await prisma.$transaction(async (tx) => {
        // A prior submit (e.g. before this MPR was cancelled/reset to draft) may have
        // left a workflow behind — entityType+entityId is unique, so clear it first.
        await tx.approvalWorkflow.deleteMany({
          where: { entityType: 'MATERIAL_PURCHASE_REQUEST', entityId: existing.id },
        });

        const workflow = await tx.approvalWorkflow.create({
          data: {
            entityType: 'MATERIAL_PURCHASE_REQUEST',
            entityId: existing.id,
            projectId,
            status: 'VERIFICATION',
            currentStep: 0,
            minApprovers: 1,
            approvalPolicy: MPR_APPROVAL_POLICY,
            steps: { create: mprApprovalSteps() },
          },
        });

        return tx.materialPurchaseRequest.update({
          where: { id: existing.id },
          data: { status: MPRStatus.SUBMITTED, approvalWorkflowId: workflow.id },
          include: mprInclude,
        });
      });

      await logAudit({ userId: req.user!.id, action: AuditAction.SUBMIT_MPR, entityType: 'material_purchase_requests', entityId: record.id, projectId, newValue: { mprNumber: record.mprNumber } });

      notifyApprovers(projectId, HEAD_ROLES as UserRole[], {
        approvalId: record.approvalWorkflowId!,
        entityType: 'MATERIAL_PURCHASE_REQUEST',
        entityId: record.id,
        title: 'New Approval Required',
        body: `Material Purchase Request ${record.mprNumber} — ₹${Number(record.estimatedTotal).toLocaleString('en-IN')}${record.description?.trim() ? ` — For: ${record.description.trim().slice(0, 80)}` : ''}`,
        url: `/material-purchase-requests?id=${record.id}`,
      }).catch((err) => console.error('[Push] MPR notification error:', err));

      res.json(record);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/approve
router.post(
  '/:id/approve',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(approvalActionSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const mpr = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { approvalWorkflow: { include: { steps: true } } },
      });
      if (!mpr || !mpr.approvalWorkflow) {
        res.status(404).json({ error: 'Material Purchase Request or approval workflow not found' });
        return;
      }
      // An APPROVED MPR (e.g. finalised by ADMIN_2) stays open for the
      // remaining approvers to record their sign-off.
      if (mpr.status !== MPRStatus.SUBMITTED && mpr.status !== MPRStatus.APPROVED) {
        res.status(400).json({ error: `Cannot approve an MPR that is ${mpr.status.replace(/_/g, ' ').toLowerCase()}` });
        return;
      }
      if (!HEAD_ROLES.includes(req.user!.role as UserRole) &&!approvalService.canOverride(req.user!)) {
        res.status(403).json({ error: 'Only heads can approve material purchase requests' });
        return;
      }
      if (mpr.isSiteBill) await assertBillProcessable(prisma, 'SITE_BILL', mpr.id);

      const step = approvalService.findApprovableStep(mpr.approvalWorkflow.steps, req.user!);
      if (!step) {
        res.status(400).json({ error: 'No pending step for your role, or you may have already approved' });
        return;
      }
      const alreadyApproved = mpr.approvalWorkflow.steps.find(
        (s) => s.approverUserId === req.user!.id && s.status === 'APPROVED'
      );
      if (alreadyApproved && !approvalService.canOverride(req.user!)) {
        res.status(400).json({ error: 'You have already approved this request' });
        return;
      }

      const result = await approvalService.approve(step.id, req.user!.id, req.body.comments, {
        allowAfterFinal: mpr.status === MPRStatus.APPROVED,
      });

      if (result.isFullyApproved) {
        await prisma.materialPurchaseRequest.update({
          where: { id: mpr.id },
          data: { status: MPRStatus.APPROVED },
        }).catch((err) => console.error('[MPR] Safety-net status sync failed (non-fatal):', err));

        await afterMprApproved(mpr.id, projectId, req.user!.id, { isSiteBill: mpr.isSiteBill });
      }

      const updated = await prisma.materialPurchaseRequest.findUnique({
        where: { id: mpr.id },
        include: mprInclude,
      });
      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/reject
router.post(
  '/:id/reject',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(approvalActionSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const mpr = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { approvalWorkflow: { include: { steps: true } } },
      });
      if (!mpr || !mpr.approvalWorkflow) {
        res.status(404).json({ error: 'Material Purchase Request or approval workflow not found' });
        return;
      }
      if (mpr.status !== MPRStatus.SUBMITTED) {
        res.status(400).json({ error: `Cannot reject an MPR that is ${mpr.status.replace(/_/g, ' ').toLowerCase()}` });
        return;
      }
      if (!HEAD_ROLES.includes(req.user!.role as UserRole) &&!approvalService.canOverride(req.user!)) {
        res.status(403).json({ error: 'Only heads can reject material purchase requests' });
        return;
      }

      const step = approvalService.findApprovableStep(mpr.approvalWorkflow.steps, req.user!);
      if (!step) {
        res.status(400).json({ error: 'No pending step for your role, or you may have already decided' });
        return;
      }

      const reason = req.body.reason || req.body.comments || 'Rejected';
      const result = await approvalService.reject(step.id, req.user!.id, reason);

      if (result.isFullyRejected) {
        await prisma.materialPurchaseRequest.update({
          where: { id: mpr.id },
          data: { status: MPRStatus.REJECTED },
        }).catch((err) => console.error('[MPR] Safety-net status sync failed (non-fatal):', err));
      }

      const updated = await prisma.materialPurchaseRequest.findUnique({
        where: { id: mpr.id },
        include: mprInclude,
      });
      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/receipt — NON_VENDOR fast path: attach a receipt/bill and close
// the MPR directly, skipping the Quotation module entirely.
router.post(
  '/:id/receipt',
  rbacMiddleware(Permission.CREATE_MPR),
  upload.single('file'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const mpr = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { vendor: true },
      });
      if (!mpr) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }
      if (mpr.status !== MPRStatus.APPROVED) {
        res.status(400).json({ error: 'Only an approved MPR can be settled with a receipt' });
        return;
      }
      if (mpr.vendor?.vendorType === VendorType.VENDOR) {
        res.status(400).json({ error: 'This request is raised against a vendor — raise a Quotation instead of uploading a receipt directly' });
        return;
      }
      if (await findLivePoForMpr(mpr.id)) {
        res.status(400).json({ error: 'A Purchase Order has been raised for this request — manage it from the Purchase Orders page' });
        return;
      }
      if (!req.file) {
        res.status(400).json({ error: 'A receipt/bill file is required' });
        return;
      }
      if (!allowedReceiptFileTypes.includes(req.file.mimetype)) {
        res.status(400).json({ error: 'Receipt must be a PDF or supported image' });
        return;
      }

      // The same bill document must not close a second request.
      const requestReview = req.header('x-duplicate-review') === 'request';
      const receiptBill: BillInput & { sourceId: string } = {
        projectId,
        sourceType: 'REQUEST_RECEIPT',
        sourceId: mpr.id,
        reference: mpr.mprNumber,
        vendorId: mpr.vendorId,
        vendorName: mpr.vendor?.name,
        billDate: new Date(),
        amount: Number(mpr.estimatedTotal ?? 0),
        ...(await digestFiles([req.file])),
        createdBy: req.user!.id,
      };
      await precheckBill(receiptBill, requestReview);

      const isImage = req.file.mimetype.startsWith('image/');
      const subPath = isImage ? 'images' : 'documents';
      const prefixedFileName = `mpr-receipts/${subPath}/${mpr.mprNumber}-${req.file.originalname}`;
      const storage = getStorageService();
      const uploadResult = await storage.upload(req.file.buffer, prefixedFileName, req.file.mimetype, 'documents');

      const record = await prisma.materialPurchaseRequest.update({
        where: { id: mpr.id },
        data: {
          receiptFilePath: uploadResult.filePath,
          receiptFileName: req.file.originalname,
          receiptFileMimeType: req.file.mimetype,
          status: MPRStatus.CLOSED,
          description: req.body.notes ? `${mpr.description ? mpr.description + '\n' : ''}${req.body.notes}` : mpr.description,
        },
        include: mprInclude,
      });
      await registerBill(prisma, receiptBill, { mode: 'existing' });

      await logAudit({ userId: req.user!.id, action: AuditAction.CLOSE_MPR, entityType: 'material_purchase_requests', entityId: record.id, projectId, newValue: { mprNumber: record.mprNumber, receiptFileName: req.file.originalname } });
      res.json(record);
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/receipt — serve the uploaded receipt/bill file
router.get(
  '/:id/receipt',
  rbacMiddleware(Permission.VIEW_MPR),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const mpr = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!mpr) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }
      if (!mpr.receiptFilePath) {
        res.status(404).json({ error: 'No receipt attached' });
        return;
      }
      await serveFile(res, mpr.receiptFilePath, mpr.receiptFileMimeType);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/switch-type — flip a request between MATERIAL and SERVICE,
// keeping everything already entered (items, vendor, approvals). Service-only
// fields are cleared when switching back to MATERIAL.
router.post(
  '/:id/switch-type',
  rbacMiddleware(Permission.CREATE_MPR),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }
      if (existing.status === MPRStatus.CLOSED || existing.status === MPRStatus.CANCELLED) {
        res.status(400).json({ error: `A ${existing.status.toLowerCase()} request cannot be switched` });
        return;
      }
      const newType = existing.requestType === 'SERVICE' ? 'MATERIAL' : 'SERVICE';
      // The number follows the type (MPR / SR series); the first number is kept for old references.
      const renumber = {
        mprNumber: await nextRequestNumber(projectId, newType),
        legacyNumber: existing.legacyNumber ?? existing.mprNumber,
      };
      const record = await prisma.materialPurchaseRequest.update({
        where: { id: existing.id },
        data: newType === 'MATERIAL'
          ? { ...renumber, requestType: newType, serviceCategory: null, servicePeriodStart: null, servicePeriodEnd: null }
          : { ...renumber, requestType: newType },
        include: mprInclude,
      });
      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'MATERIAL_PURCHASE_REQUEST',
        entityId: existing.id,
        projectId,
        oldValue: { requestType: existing.requestType, mprNumber: existing.mprNumber },
        newValue: { requestType: newType, mprNumber: record.mprNumber },
      });
      res.json(record);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/cancel — cancel an MPR
router.post(
  '/:id/cancel',
  rbacMiddleware(Permission.CREATE_MPR),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }
      if (existing.status === MPRStatus.CLOSED || existing.status === MPRStatus.CANCELLED) {
        res.status(400).json({ error: 'Cannot cancel a closed or already cancelled MPR' });
        return;
      }

      const record = await prisma.materialPurchaseRequest.update({
        where: { id: req.params.id },
        data: { status: MPRStatus.CANCELLED },
        include: mprInclude,
      });

      await logAudit({ userId: req.user!.id, action: AuditAction.CANCEL_MPR, entityType: 'material_purchase_requests', entityId: record.id, projectId, newValue: { mprNumber: record.mprNumber } });
      res.json(record);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/close — close an MPR (after POs created)
router.post(
  '/:id/close',
  rbacMiddleware(Permission.CREATE_MPR),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }
      if (existing.status === MPRStatus.CANCELLED) {
        res.status(400).json({ error: 'Cannot close a cancelled MPR' });
        return;
      }

      const record = await prisma.materialPurchaseRequest.update({
        where: { id: req.params.id },
        data: { status: MPRStatus.CLOSED },
        include: mprInclude,
      });

      await logAudit({ userId: req.user!.id, action: AuditAction.CLOSE_MPR, entityType: 'material_purchase_requests', entityId: record.id, projectId, newValue: { mprNumber: record.mprNumber } });
      res.json(record);
    } catch (error) {
      next(error);
    }
  }
);

// DELETE /:id — soft delete. DRAFT MPRs can be deleted by their editors; an
// APPROVED MPR can only be deleted by Vinod Sir (ADMIN_2), and only while no
// quotation or purchase order has been raised from it.
router.delete(
  '/:id',
  rbacMiddleware(Permission.CREATE_MPR),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }
      if (existing.status === MPRStatus.APPROVED) {
        if (req.user!.role !== UserRole.ADMIN_2 && !isSuperAdmin(req.user!.extraPermissions)) {
          res.status(403).json({ error: 'Only Vinod Sir can delete an approved request' });
          return;
        }
        const [quotationCount, po] = await Promise.all([
          prisma.quotation.count({ where: { mprId: existing.id, deletedAt: null } }),
          findLivePoForMpr(existing.id),
        ]);
        if (po || quotationCount > 0) {
          res.status(400).json({ error: 'A quotation or purchase order has been raised from this request — remove it first' });
          return;
        }
      } else if (existing.status !== MPRStatus.DRAFT) {
        res.status(400).json({ error: 'Only DRAFT or APPROVED MPRs can be deleted' });
        return;
      }

      await prisma.materialPurchaseRequest.update({
        where: { id: req.params.id },
        data: { deletedAt: new Date() },
      });

      await logAudit({ userId: req.user!.id, action: AuditAction.DELETE_MPR, entityType: 'material_purchase_requests', entityId: req.params.id, projectId, newValue: { mprNumber: existing.mprNumber } });
      res.json({ success: true });
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/pdf — generate and download PDF
router.get(
  '/:id/pdf',
  rbacMiddleware(Permission.VIEW_MPR),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const mpr = await prisma.materialPurchaseRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: {
          ...mprInclude,
          project: { select: { name: true, officeAddress: true, hospitalAddress: true, gstNumber: true, panNumber: true, logoUrl: true } },
        },
      });
      if (!mpr) {
        res.status(404).json({ error: 'Material Purchase Request not found' });
        return;
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${mpr.mprNumber}.pdf"`);
      await streamMprPdf(res as unknown as NodeJS.WritableStream, mpr);
    } catch (error) {
      next(error);
    }
  }
);

export default router;
