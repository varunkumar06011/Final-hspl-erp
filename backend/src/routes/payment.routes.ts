import { idempotent } from '../middleware/idempotency';
import {
  assertBillProcessable,
  assertPaymentReferenceUnused,
  assertRequestBillsProcessable,
  assertVoucherBillsProcessable,
  digestFiles,
  precheckBill,
  registerBill,
  type BillInput,
} from '../services/bill-registry.service';
import { Router, Response, NextFunction } from 'express';
import { Permission, AuditAction, PaymentStatus, InvoiceVerificationStatus, VoucherType, PAYMENT_MATCH_TOLERANCE, splitPaidAmount, isLinkedAfterwards } from '@hospital-erp/shared';
import {
  createPaymentRequestSchema,
  listPaymentRequestsSchema,
  recordPaymentSchema,
  linkPaymentVoucherSchema,
  linkPaymentVoucherMultiSchema,
  linkPaymentVouchersSchema,
  unlinkPaymentVouchersSchema,
  createExpenseSchema,
  createAdvancePaymentSchema,
  updatePaymentRequestSchema,
  POPaymentType,
  createVoucherPaymentSchema,
  updateVoucherPaymentSchema,
  VOUCHER_PAYMENT_TYPE,
} from '@hospital-erp/shared';
import {
  assertAdvanceFits,
  assertNoTwin,
  assertSettlable,
  checkAllocations,
  paidThroughVouchers,
  payableVouchers,
  recalcAllocationInvoices,
  splitByBudgetHead,
  vendorLedgerPayable,
} from '../services/voucher-settlement.service';
import { prisma } from '../config/prisma';
import { resolvePayee } from '../services/vendor-payee.service';
import { Prisma } from '@prisma/client';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { validateMiddleware } from '../middleware/validate';
import { logAudit } from '../services/audit.service';
import { generateProjectSequenceNumber } from '../services/sequence.service';
import { notifyPaymentsMade } from '../services/payment-notify.service';
import { streamPaymentConfirmationPdf } from '../services/payment-confirmation-pdf.service';
import { paymentMessageText, isStaffRole } from '../services/payment-message.service';
import { sendPaymentDone, waNumber, whatsappConfigured } from '../services/whatsapp-send.service';
import { loadConfirmation, messageFacts, confirmationRecipients, autoSendPaymentDone } from '../services/payment-confirmation.service';
import { getStorageService, serveFile } from '../services/storage.service';
import { postVoucher, generateVoucherNumber } from './voucher.routes';
import { assertNoOpenPayout } from '../services/payout.service';
import { LINK_CHECK_INCLUDE, LINKABLE_VOUCHER_TYPES, isVoucherLinked } from '../services/voucher-link.service';
import { ensureVendorLedger, ensureBankLedger, ensureCashLedger, findLedgerByName } from './ledger.routes';
import { getInvoicePaymentSummary, recalcInvoicePaymentStatus } from '../services/invoice-payment.service';
import multer from 'multer';
import { chainDescription, syncChainDescription } from '../services/description-sync.service';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const router = Router();
router.use(authMiddleware);

async function generatePaymentCode(projectId: string): Promise<string> {
  return generateProjectSequenceNumber('paymentRequest', 'paymentCode', 'PAY', 3, projectId);
}

/**
 * requestNumber is unique per project — auto-generated values like
 * ADV-<poNumber> / PAY-<invoiceCode> collide with earlier rejected or
 * deleted requests. Append -2, -3, ... until free.
 */
async function resolveUniqueRequestNumber(projectId: string, base: string): Promise<string> {
  let candidate = base;
  for (let i = 2; await prisma.paymentRequest.findFirst({ where: { projectId, requestNumber: candidate }, select: { id: true } }); i++) {
    candidate = `${base}-${i}`;
  }
  return candidate;
}

const prInclude = {
  vendor: { select: { id: true, name: true, vendorCode: true } },
  invoice: { select: { id: true, invoiceCode: true, invoiceNumber: true, totalAmount: true, purchaseOrder: { select: { paymentTerms: true, mpr: { select: { technicalRequirements: true } }, items: { select: { recordedName: true, recordedSpecification: true, materialName: true, quantity: true, unit: true, unitPrice: true, amount: true, gstRate: true } } } } } },
  purchaseOrder: { select: { id: true, poNumber: true, grandTotal: true, paymentType: true, paymentTerms: true, mpr: { select: { technicalRequirements: true } }, items: { select: { recordedName: true, recordedSpecification: true, materialName: true, quantity: true, unit: true, unitPrice: true, amount: true, gstRate: true } } } },
  createdByUser: { select: { id: true, name: true } },
  payments: {
    select: {
      id: true,
      amount: true,
      mode: true,
      reference: true,
      date: true,
      payeeSnapshot: true,
      bankAccountId: true,
      cashAccountId: true,
      bankAccount: { select: { id: true, accountName: true } },
      cashAccount: { select: { id: true, name: true } },
      journalVoucherId: true,
      journalVoucher: { select: { jvNumber: true, createdAt: true } },
      createdAt: true,
      status: true,
    },
  },
  budgetHead: { select: { id: true, particulars: true } },
  allocations: {
    select: {
      id: true,
      amount: true,
      journalVoucherId: true,
      journalVoucher: { select: { jvNumber: true, date: true, description: true, status: true } },
    },
    orderBy: { createdAt: 'asc' as const },
  },
};

/** Frozen payee for a payment recorded from an existing voucher (bank payments only). */
function payeeCopy(bankAccountId: string | null, snapshot: unknown) {
  return bankAccountId && snapshot ? { payeeSnapshot: snapshot as Prisma.InputJsonValue } : {};
}

// GET / — list all payment requests (invoices + expenses)
router.get(
  '/',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(listPaymentRequestsSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { page, pageSize, status, vendorId, type, search, minAmount, maxAmount, dateFilter, paymentDate } = req.query as Record<string, unknown>;
      const pageNum = Number(page) || 1;
      const size = Number(pageSize) || 20;

      const where: Record<string, unknown> = { projectId, deletedAt: null };
      if (status) where.status = status;
      if (vendorId) where.vendorId = vendorId;
      if (type) where.type = type;
      if (search) {
        where.OR = [
          { paymentCode: { contains: String(search), mode: 'insensitive' } },
          { requestNumber: { contains: String(search), mode: 'insensitive' } },
          { description: { contains: String(search), mode: 'insensitive' } },
          { vendor: { name: { contains: String(search), mode: 'insensitive' } } },
        ];
      }

      // Amount range filter
      if (minAmount || maxAmount) {
        const range: Record<string, number> = {};
        if (minAmount) range.gte = Number(minAmount);
        if (maxAmount) range.lte = Number(maxAmount);
        where.amount = range;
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

      // Exact-day filter — "payments made on a previous date". Matches the
      // expense/payment date when present, else the request creation date.
      if (paymentDate) {
        const dayStart = new Date(`${paymentDate}T00:00:00`);
        const dayEnd = new Date(`${paymentDate}T23:59:59.999`);
        if (!Number.isNaN(dayStart.getTime())) {
          where.OR = [
            { expenseDate: { gte: dayStart, lte: dayEnd } },
            { AND: [{ expenseDate: null }, { createdAt: { gte: dayStart, lte: dayEnd } }] },
          ];
        }
      }

      const [data, total] = await Promise.all([
        prisma.paymentRequest.findMany({
          where,
          include: prInclude,
          orderBy: { createdAt: 'desc' },
          skip: (pageNum - 1) * size,
          take: size,
        }),
        prisma.paymentRequest.count({ where }),
      ]);

      res.json({
        data,
        pagination: { page: pageNum, pageSize: size, total, totalPages: Math.ceil(total / size) },
      });
    } catch (error) {
      next(error);
    }
  }
);

// GET /pending-invoices — list verified invoices eligible for a new payment request
router.get(
  '/pending-invoices',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);

      // Get all verified invoices that are not fully paid
      const verifiedInvoices = await prisma.vendorInvoice.findMany({
        where: {
          projectId,
          deletedAt: null,
          verificationStatus: InvoiceVerificationStatus.VERIFIED,
          paymentStatus: { not: PaymentStatus.PAID },
        },
        include: {
          vendor: { select: { id: true, name: true, vendorCode: true } },
          createdByUser: { select: { id: true, name: true } },
          purchaseOrder: { select: { budgetHead: { select: { id: true, particulars: true } } } },
          paymentRequests: {
            where: { deletedAt: null },
            select: { id: true, status: true, amount: true, requestNumber: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      // Keep invoices visible while an installment request is pending so the remaining balance is not hidden.
      const result = await Promise.all(
        verifiedInvoices.map(async (inv) => {
          const activeRequest = inv.paymentRequests.find(
            (pr) => pr.status === PaymentStatus.PENDING || pr.status === PaymentStatus.APPROVED
          );
          const summary = await getInvoicePaymentSummary(inv.id);
          return {
            id: inv.id,
            invoiceCode: inv.invoiceCode,
            invoiceNumber: inv.invoiceNumber,
            vendorId: inv.vendorId,
            vendor: inv.vendor,
            budgetHead: inv.purchaseOrder?.budgetHead ?? null,
            totalAmount: summary.totalAmount,
            advancePaid: summary.advancePaid,
            installmentsPaid: summary.installmentsPaid,
            paidToDate: summary.paidToDate,
            outstanding: summary.outstanding,
            poAdvancePaid: summary.poAdvancePaid,
            unclaimedAdvance: summary.unclaimedAdvance,
            activePaymentRequest: activeRequest
              ? {
                  id: activeRequest.id,
                  status: activeRequest.status,
                  amount: Number(activeRequest.amount),
                  requestNumber: activeRequest.requestNumber,
                }
              : null,
            createdBy: inv.createdByUser?.name ?? '—',
            createdAt: inv.createdAt,
          };
        })
      );

      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  }
);

// GET /pending-pos — list approved POs with ADVANCE or FULL_PAYMENT type that don't have an active advance payment request
router.get(
  '/pending-pos',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);

      const pos = await prisma.purchaseOrder.findMany({
        where: {
          projectId,
          deletedAt: null,
          status: { in: ['APPROVED', 'PARTIALLY_DELIVERED', 'DELIVERED'] },
          paymentType: { in: [POPaymentType.ADVANCE, POPaymentType.FULL_PAYMENT] },
        },
        include: {
          vendor: { select: { id: true, name: true, vendorCode: true, bankName: true, bankAccountNumber: true, ifscCode: true } },
          budgetHead: { select: { id: true, particulars: true } },
          // How the request said this will be paid (bank transfer / cash / cheque).
          mpr: { select: { paymentMethod: true } },
          quotation: { select: { mpr: { select: { paymentMethod: true } } } },
          advancePaymentRequests: {
            where: { deletedAt: null, status: { in: [PaymentStatus.PENDING, PaymentStatus.APPROVED, PaymentStatus.PAID] } },
            select: { id: true, status: true, amount: true, requestNumber: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      const viaVouchers = await prisma.paymentAllocation.groupBy({
        by: ['poId'],
        where: { poId: { in: pos.map((po) => po.id) }, paymentRequest: { status: PaymentStatus.PAID, deletedAt: null } },
        _sum: { amount: true },
      });
      const voucherPaid = new Map(viaVouchers.map((r) => [r.poId, Number(r._sum.amount ?? 0)]));

      const result = pos.map((po) => {
        const activeRequest = po.advancePaymentRequests.find(
          (pr) => pr.status === PaymentStatus.PENDING || pr.status === PaymentStatus.APPROVED
        );
        const paidAdvances = po.advancePaymentRequests
          .filter((pr) => pr.status === PaymentStatus.PAID)
          .reduce((sum, pr) => sum + Number(pr.amount), 0) + (voucherPaid.get(po.id) ?? 0);
        const payable = Number(po.grandTotal) - Number(po.totalDeductions ?? 0);
        return {
          id: po.id,
          poNumber: po.poNumber,
          paymentType: po.paymentType,
          grandTotal: Number(po.grandTotal),
          totalDeductions: Number(po.totalDeductions ?? 0),
          netPayable: payable,
          advanceAmount: po.advanceAmount !== null ? Number(po.advanceAmount) : null,
          vendor: po.vendor,
          budgetHead: po.budgetHead,
          date: po.date,
          requestedPaymentMethod: po.mpr?.paymentMethod ?? po.quotation?.mpr?.paymentMethod ?? null,
          advancePaidToDate: paidAdvances,
          outstanding: Math.max(0, payable - paidAdvances),
          activePaymentRequest: activeRequest
            ? { id: activeRequest.id, status: activeRequest.status, amount: Number(activeRequest.amount), requestNumber: activeRequest.requestNumber }
            : null,
        };
      });

      res.json({ data: result });
    } catch (error) {
      next(error);
    }
  }
);

// POST /po-advance — create advance payment request against a PO (with file upload + approval workflow)
router.post(
  '/po-advance',
  idempotent,
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  upload.single('file'),
  validateMiddleware(createAdvancePaymentSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { poId, vendorId, requestNumber, amount, paymentMode, chequeNumber, notes } = req.body;
      if (paymentMode === 'CHEQUE' && !String(chequeNumber ?? '').trim()) {
        res.status(400).json({ error: 'Cheque number is required when payment mode is CHEQUE' });
        return;
      }

      // Validate PO exists, belongs to project, is approved, and has the right payment type
      const po = await prisma.purchaseOrder.findFirst({
        where: { id: poId, projectId, deletedAt: null },
        include: {
          advancePaymentRequests: {
            where: { deletedAt: null, status: { in: [PaymentStatus.PENDING, PaymentStatus.APPROVED] } },
          },
        },
      });
      if (!po) {
        res.status(404).json({ error: 'Purchase order not found' });
        return;
      }
      if (!['APPROVED', 'PARTIALLY_DELIVERED', 'DELIVERED'].includes(po.status)) {
        res.status(400).json({ error: 'Purchase order must be approved first' });
        return;
      }
      if (po.paymentType !== POPaymentType.ADVANCE && po.paymentType !== POPaymentType.FULL_PAYMENT) {
        res.status(400).json({ error: 'Advance payments can only be created for POs with payment type ADVANCE or FULL_PAYMENT' });
        return;
      }
      if (po.vendorId !== vendorId) {
        res.status(400).json({ error: 'Vendor does not match the purchase order vendor' });
        return;
      }

      await assertRequestBillsProcessable(prisma, { poId });

      // Check for existing active advance payment request
      if (po.advancePaymentRequests.length > 0) {
        res.status(409).json({ error: 'An active advance payment request already exists for this PO. Complete or reject it before creating another.' });
        return;
      }

      // Check amount doesn't exceed net payable (grand total minus deductions)
      const paidAdvances = await prisma.paymentRequest.aggregate({
        where: { poId, status: PaymentStatus.PAID, deletedAt: null, type: 'ADVANCE' },
        _sum: { amount: true },
      });
      const alreadyPaid = (Number(paidAdvances._sum.amount) || 0) + (await paidThroughVouchers(prisma, { poId }));
      const payable = Number(po.grandTotal) - Number(po.totalDeductions ?? 0);
      const outstanding = payable - alreadyPaid;
      if (Number(amount) > outstanding) {
        res.status(400).json({ error: `Advance amount cannot exceed net payable outstanding of ${outstanding}` });
        return;
      }
      if (Number(amount) <= 0) {
        res.status(400).json({ error: 'Advance amount must be greater than zero' });
        return;
      }

      const payee = paymentMode === 'BANK_TRANSFER'
        ? await resolvePayee({ projectId, vendorId: po.vendorId, accountId: req.body.vendorBankAccountId, confirmed: req.body.payeeConfirmed })
        : null;

      // Handle file upload (proof of advance payment — e.g. bank transfer receipt)
      let filePath: string | null = null;
      let fileName: string | null = null;
      let fileMimeType: string | null = null;
      if (req.file) {
        const isImage = req.file.mimetype.startsWith('image/');
        const subPath = isImage ? 'images' : 'documents';
        const paymentCode = await generatePaymentCode(projectId);
        const prefixedFileName = `advance-payments/${subPath}/${paymentCode}-${req.file.originalname}`;
        const storage = getStorageService();
        const uploadResult = await storage.upload(req.file.buffer, prefixedFileName, req.file.mimetype, 'documents');
        filePath = uploadResult.filePath;
        fileName = req.file.originalname;
        fileMimeType = req.file.mimetype;
      }

      const paymentCode = await generatePaymentCode(projectId);
      const finalRequestNumber = await resolveUniqueRequestNumber(projectId, String(requestNumber));

      const result = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "purchase_orders" WHERE id = ${poId}::uuid FOR UPDATE`;
        const open = await tx.paymentRequest.count({
          where: { poId, type: 'ADVANCE', deletedAt: null, status: { in: [PaymentStatus.PENDING, PaymentStatus.APPROVED] } },
        });
        if (open > 0) throw Object.assign(new Error('An active advance payment request already exists for this PO.'), { status: 409 });
        const created = await tx.paymentRequest.create({
          data: {
            projectId,
            // No approval step: a request is ready to record the moment it is raised.
            status: PaymentStatus.APPROVED,
            ...(payee ? { vendorBankAccountId: payee.accountId, payeeSnapshot: payee.snapshot } : {}),
            poId,
            vendorId,
            paymentCode,
            requestNumber: finalRequestNumber,
            type: 'ADVANCE',
            // Same description as the request / quotation / PO this payment is for.
            description: (await chainDescription({ poId })) ?? undefined,
            amount: Number(amount),
            paymentMode: paymentMode ?? null,
            chequeNumber: chequeNumber ?? null,
            notes: notes ?? null,
            filePath,
            fileName,
            fileMimeType,
            // ── C26: Inherit budgetHeadId from the PO if not explicitly provided ──
            budgetHeadId: req.body.budgetHeadId ?? po.budgetHeadId ?? null,
            createdBy: req.user!.id,
          },
        });


        return created;
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PAYMENT_REQUEST',
        entityId: result.id,
        projectId,
        newValue: { paymentCode, requestNumber: finalRequestNumber, amount: String(amount), type: 'ADVANCE', poId },
      });

      const record = await prisma.paymentRequest.findUnique({
        where: { id: result.id },
        include: prInclude,
      });

      res.status(201).json(record);
    } catch (error) {
      next(error);
    }
  }
);

// POST /invoice-payment — create payment request for a verified invoice
router.post(
  '/invoice-payment',
  idempotent,
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(createPaymentRequestSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { invoiceId, vendorId, requestNumber, amount, paymentMode, chequeNumber, notes } = req.body;
      if (paymentMode === 'CHEQUE' && !String(chequeNumber ?? '').trim()) {
        res.status(400).json({ error: 'Cheque number is required when payment mode is CHEQUE' });
        return;
      }

      const invoice = await prisma.vendorInvoice.findFirst({
        where: { id: invoiceId, projectId, deletedAt: null },
        include: { purchaseOrder: { select: { budgetHeadId: true } } },
      });
      if (!invoice) {
        res.status(404).json({ error: 'Invoice not found' });
        return;
      }
      if (invoice.verificationStatus !== InvoiceVerificationStatus.VERIFIED) {
        res.status(400).json({ error: 'Invoice must be verified before creating a payment request' });
        return;
      }

      const existingPR = await prisma.paymentRequest.findFirst({
        where: {
          invoiceId,
          projectId,
          deletedAt: null,
          status: { in: [PaymentStatus.PENDING, PaymentStatus.APPROVED] },
        },
      });
      if (existingPR) {
        res.status(409).json({ error: 'An active payment request already exists for this invoice. Complete or reject it before creating another.' });
        return;
      }

      await assertBillProcessable(prisma, 'VENDOR_INVOICE', invoiceId);

      const { outstanding } = await getInvoicePaymentSummary(invoiceId);
      if (Number(amount) > outstanding) {
        res.status(400).json({ error: `Payment amount cannot exceed outstanding balance of ${outstanding}` });
        return;
      }
      if (Number(amount) <= 0) {
        res.status(400).json({ error: 'Payment amount must be greater than zero' });
        return;
      }

      const payee = paymentMode === 'BANK_TRANSFER'
        ? await resolvePayee({ projectId, vendorId: invoice.vendorId, accountId: req.body.vendorBankAccountId, confirmed: req.body.payeeConfirmed })
        : null;

      const paymentCode = await generatePaymentCode(projectId);
      const finalRequestNumber = await resolveUniqueRequestNumber(projectId, String(requestNumber));

      const result = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "vendor_invoices" WHERE id = ${invoiceId}::uuid FOR UPDATE`;
        const open = await tx.paymentRequest.count({
          where: { invoiceId, deletedAt: null, status: { in: [PaymentStatus.PENDING, PaymentStatus.APPROVED] } },
        });
        if (open > 0) throw Object.assign(new Error('An active payment request already exists for this invoice.'), { status: 409 });
        const created = await tx.paymentRequest.create({
          data: {
            projectId,
            // No approval step: a request is ready to record the moment it is raised.
            status: PaymentStatus.APPROVED,
            ...(payee ? { vendorBankAccountId: payee.accountId, payeeSnapshot: payee.snapshot } : {}),
            invoiceId,
            vendorId,
            paymentCode,
            requestNumber: finalRequestNumber,
            type: 'INVOICE',
            // Same description as the request / quotation / PO this payment is for.
            description: (await chainDescription({ poId: invoice.poId })) ?? undefined,
            amount: Number(amount),
            paymentMode: paymentMode ?? null,
            chequeNumber: chequeNumber ?? null,
            notes: notes ?? null,
            // ── C26: Inherit budgetHeadId from the invoice's PO if not provided ──
            budgetHeadId: req.body.budgetHeadId ?? invoice.purchaseOrder?.budgetHeadId ?? null,
            createdBy: req.user!.id,
          },
        });


        return created;
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PAYMENT_REQUEST',
        entityId: result.id,
        projectId,
        newValue: { paymentCode, requestNumber: finalRequestNumber, amount: String(amount), type: 'INVOICE' },
      });

      const record = await prisma.paymentRequest.findUnique({
        where: { id: result.id },
        include: prInclude,
      });

      res.status(201).json(record);
    } catch (error) {
      next(error);
    }
  }
);

// POST /expense — create daily expense with file upload
router.post(
  '/expense',
  idempotent,
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  upload.single('file'),
  validateMiddleware(createExpenseSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { description, amount, category, expenseDate, paymentMode } = req.body;

      if (!description || !amount || !category) {
        res.status(400).json({ error: 'Description, amount, and category are required' });
        return;
      }

      // An expense bill that is already on another record is refused before anything is stored.
      const requestReview = req.header('x-duplicate-review') === 'request';
      const expenseBill: Omit<BillInput, 'sourceId' | 'reference'> | null = req.file
        ? {
            projectId,
            sourceType: 'EXPENSE',
            billDate: expenseDate ? new Date(expenseDate) : new Date(),
            amount: Number(amount),
            ...(await digestFiles([req.file])),
            createdBy: req.user!.id,
          }
        : null;
      if (expenseBill) await precheckBill(expenseBill, requestReview);

      const paymentCode = await generatePaymentCode(projectId);

      // Handle file upload
      let filePath: string | null = null;
      let fileName: string | null = null;
      let fileMimeType: string | null = null;
      if (req.file) {
        const isImage = req.file.mimetype.startsWith('image/');
        const subPath = isImage ? 'images' : 'documents';
        const prefixedFileName = `expenses/${subPath}/${paymentCode}-${req.file.originalname}`;
        const storage = getStorageService();
        const uploadResult = await storage.upload(req.file.buffer, prefixedFileName, req.file.mimetype, 'documents');
        filePath = uploadResult.filePath;
        fileName = req.file.originalname;
        fileMimeType = req.file.mimetype;
      }

      const result = await prisma.$transaction(async (tx) => {
        const created = await tx.paymentRequest.create({
          data: {
            projectId,
            // No approval step: a request is ready to record the moment it is raised.
            status: PaymentStatus.APPROVED,
            paymentCode,
            requestNumber: paymentCode,
            type: 'EXPENSE',
            amount: Number(amount),
            description,
            category,
            expenseDate: expenseDate ? new Date(expenseDate) : new Date(),
            paymentMode: paymentMode ?? null,
            filePath,
            fileName,
            fileMimeType,
            budgetHeadId: req.body.budgetHeadId ?? null,
            createdBy: req.user!.id,
          },
        });


        if (expenseBill) await registerBill(tx, { ...expenseBill, sourceId: created.id, reference: paymentCode }, { mode: 'new', requestReview });
        return created;
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PAYMENT_REQUEST',
        entityId: result.id,
        projectId,
        newValue: { paymentCode, description, amount: String(amount), category, type: 'EXPENSE' },
      });

      const record = await prisma.paymentRequest.findUnique({
        where: { id: result.id },
        include: prInclude,
      });

      res.status(201).json(record);
    } catch (error) {
      next(error);
    }
  }
);

// GET /payable-vouchers?vendorId= — a vendor's unpaid and part-paid vouchers for one payment
router.get(
  '/payable-vouchers',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const vendorId = String(req.query.vendorId ?? '');
      const excludeRequestId = req.query.excludeRequestId ? String(req.query.excludeRequestId) : undefined;
      const vendor = await prisma.vendor.findFirst({ where: { id: vendorId, projectId, deletedAt: null }, select: { id: true } });
      if (!vendor) {
        res.status(404).json({ error: 'Vendor not found' });
        return;
      }
      const all = await payableVouchers(projectId, [vendorId], { excludeRequestId });
      const data = all.filter((v) => v.outstanding > 0);
      const ledgerPayable = await vendorLedgerPayable(projectId, vendorId);
      const outstanding = Math.round(data.reduce((s, v) => s + v.outstanding, 0) * 100) / 100;
      res.json({
        data,
        ledgerPayable,
        // Paid to the vendor without saying against which voucher.
        unlinkedPaid: ledgerPayable === null ? 0 : Math.max(0, Math.round((outstanding - ledgerPayable) * 100) / 100),
      });
    } catch (error) {
      next(error);
    }
  }
);

const describeVouchers = (numbers: string[]) => `Payment against ${numbers.join(', ')}`.slice(0, 200);

async function voucherNumbers(ids: string[]) {
  const rows = await prisma.journalVoucher.findMany({ where: { id: { in: ids } }, select: { jvNumber: true }, orderBy: { jvNumber: 'asc' } });
  return rows.map((r) => r.jvNumber);
}

interface VoucherPaymentBody {
  allocations: Array<{ voucherId: string; amount: number }>;
  amount: number;
  paymentMode: string;
  chequeNumber?: string | null;
  vendorBankAccountId?: string;
  payeeConfirmed?: boolean;
}

/** Shared checks for saving a payment against vouchers. */
async function voucherPaymentInput(
  projectId: string,
  vendorId: string,
  body: VoucherPaymentBody,
  earlier?: { vendorBankAccountId: string | null; payeeSnapshot: unknown },
) {
  const { allocations } = body;
  const total = allocations.reduce((s, a) => s + Math.round(Number(a.amount) * 100), 0) / 100;
  const refuse = (message: string) => {
    const err = new Error(message) as Error & { status: number };
    err.status = 400;
    throw err;
  };
  if (Math.round(Number(body.amount) * 100) !== Math.round(total * 100)) {
    refuse(`The payment amount ${Number(body.amount).toFixed(2)} does not match the allocations ${total.toFixed(2)}`);
  }
  if (body.paymentMode === 'CHEQUE' && !String(body.chequeNumber ?? '').trim()) {
    refuse('Cheque number is required when payment mode is CHEQUE');
  }
  const payee = body.paymentMode === 'BANK_TRANSFER'
    ? await resolvePayee({ projectId, vendorId, accountId: body.vendorBankAccountId, confirmed: body.payeeConfirmed, earlier })
    : null;
  return { allocations, total, payee };
}

// POST /voucher-payment — one payment against several payable vouchers (a draft until recorded)
router.post(
  '/voucher-payment',
  idempotent,
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(createVoucherPaymentSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const vendorId = String(req.body.vendorId);
      const vendor = await prisma.vendor.findFirst({ where: { id: vendorId, projectId, deletedAt: null }, select: { id: true } });
      if (!vendor) {
        res.status(404).json({ error: 'Vendor not found' });
        return;
      }
      const { allocations, total, payee } = await voucherPaymentInput(projectId, vendorId, req.body);
      await assertVoucherBillsProcessable(prisma, allocations.map((a) => a.voucherId));
      const paymentCode = await generatePaymentCode(projectId);
      const requestNumber = await resolveUniqueRequestNumber(projectId, paymentCode);
      const description = describeVouchers(await voucherNumbers(allocations.map((a) => a.voucherId)));

      const created = await prisma.$transaction(async (tx) => {
        const checked = await checkAllocations(tx, { projectId, vendorId, allocations, against: 'available' }).catch(async (error) => {
          // An identical unrecorded payment is the likelier mistake: name it.
          await assertNoTwin(tx, { vendorId, allocations });
          throw error;
        });
        await assertNoTwin(tx, { vendorId, allocations });
        const heads = splitByBudgetHead(checked.rows);
        return tx.paymentRequest.create({
          data: {
            projectId,
            // Like the other payment requests: no approval step, ready to record once raised.
            status: PaymentStatus.APPROVED,
            type: VOUCHER_PAYMENT_TYPE,
            vendorId,
            paymentCode,
            requestNumber,
            amount: total,
            description,
            paymentMode: req.body.paymentMode,
            chequeNumber: req.body.chequeNumber ?? null,
            notes: req.body.notes ?? null,
            budgetHeadId: heads.length === 1 ? heads[0].budgetHeadId : null,
            ...(payee ? { vendorBankAccountId: payee.accountId, payeeSnapshot: payee.snapshot } : {}),
            createdBy: req.user!.id,
            allocations: { create: checked.rows },
          },
        });
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PAYMENT_REQUEST',
        entityId: created.id,
        projectId,
        newValue: { paymentCode, amount: String(total), type: VOUCHER_PAYMENT_TYPE, allocations },
      });

      res.status(201).json(await prisma.paymentRequest.findUnique({ where: { id: created.id }, include: prInclude }));
    } catch (error) {
      next(error);
    }
  }
);

// PUT /:id/allocations — change the vouchers / amounts of a voucher payment that is not recorded yet
router.put(
  '/:id/allocations',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(updateVoucherPaymentSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const pr = await prisma.paymentRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null, type: VOUCHER_PAYMENT_TYPE },
        include: { payments: { select: { id: true } }, allocations: { select: { journalVoucherId: true, amount: true } } },
      });
      if (!pr || !pr.vendorId) {
        res.status(404).json({ error: 'Voucher payment not found' });
        return;
      }
      const vendorId = pr.vendorId;
      const editable = ([PaymentStatus.PENDING, PaymentStatus.APPROVED] as string[]).includes(pr.status) && pr.payments.length === 0;
      if (!editable) {
        res.status(409).json({ error: 'This payment is already recorded or cancelled and cannot be changed. Reverse it and raise a new one.' });
        return;
      }
      const { allocations, total, payee } = await voucherPaymentInput(projectId, vendorId, req.body, pr);
      await assertVoucherBillsProcessable(prisma, allocations.map((a) => a.voucherId));
      const description = describeVouchers(await voucherNumbers(allocations.map((a) => a.voucherId)));

      await prisma.$transaction(async (tx) => {
        const checked = await checkAllocations(tx, { projectId, vendorId, allocations, excludeRequestId: pr.id, against: 'available' });
        await assertNoTwin(tx, { vendorId, allocations, excludeRequestId: pr.id });
        const heads = splitByBudgetHead(checked.rows);
        // Claimed again under the vendor lock: it may have been recorded while we were checking.
        const claimed = await tx.paymentRequest.updateMany({
          where: { id: pr.id, status: pr.status, deletedAt: null, payments: { none: {} } },
          data: {
            amount: total,
            description,
            paymentMode: req.body.paymentMode,
            chequeNumber: req.body.chequeNumber ?? null,
            notes: req.body.notes ?? null,
            budgetHeadId: heads.length === 1 ? heads[0].budgetHeadId : null,
            vendorBankAccountId: payee?.accountId ?? null,
            payeeSnapshot: payee ? payee.snapshot : Prisma.DbNull,
          },
        });
        if (claimed.count !== 1) {
          const err = new Error('This payment was just recorded and can no longer be changed');
          (err as Error & { status: number }).status = 409;
          throw err;
        }
        await tx.paymentAllocation.deleteMany({ where: { paymentRequestId: pr.id } });
        await tx.paymentAllocation.createMany({ data: checked.rows.map((r) => ({ ...r, paymentRequestId: pr.id })) });
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PAYMENT_REQUEST',
        entityId: pr.id,
        projectId,
        oldValue: { amount: String(pr.amount), allocations: pr.allocations.map((a) => ({ voucherId: a.journalVoucherId, amount: Number(a.amount) })) },
        newValue: { amount: String(total), allocations },
      });

      res.json(await prisma.paymentRequest.findUnique({ where: { id: pr.id }, include: prInclude }));
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id — single payment request
router.get(
  '/:id',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const record = await prisma.paymentRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: prInclude,
      });
      if (!record) {
        res.status(404).json({ error: 'Payment request not found' });
        return;
      }
      res.json(record);
    } catch (error) {
      next(error);
    }
  }
);

// PATCH /:id — edit payment request details directly (e.g. correcting an entry
// recorded on a previous date). Never touches status, requestNumber, or the
// approval workflow. When the request is already posted to a voucher, amount /
// date / budget-head changes are propagated into the voucher entries, ledger
// balances, bank/cash transactions and budget head totals inside one
// transaction so the books stay consistent — no re-approval is required.
router.patch(
  '/:id',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(updatePaymentRequestSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const pr = await prisma.paymentRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { payments: true },
      });
      if (!pr) {
        res.status(404).json({ error: 'Payment request not found' });
        return;
      }

      const { description, notes, expenseDate, category, paymentMode, chequeNumber, budgetHeadId, amount } = req.body;
      const round2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

      let newExpenseDate: Date | null | undefined;
      if (expenseDate !== undefined) {
        if (!expenseDate) {
          newExpenseDate = null;
        } else {
          const d = new Date(`${expenseDate}T00:00:00`);
          if (Number.isNaN(d.getTime())) {
            res.status(400).json({ error: 'Invalid expense date' });
            return;
          }
          newExpenseDate = d;
        }
      }
      let newAmount: number | undefined;
      if (amount !== undefined) {
        newAmount = Number(amount);
        if (!Number.isFinite(newAmount) || newAmount <= 0) {
          res.status(400).json({ error: 'Amount must be a positive number' });
          return;
        }
      }
      if (budgetHeadId) {
        const bh = await prisma.budgetHead.findFirst({ where: { id: String(budgetHeadId), projectId, deletedAt: null } });
        if (!bh) {
          res.status(400).json({ error: 'Budget head not found' });
          return;
        }
      }

      const data: Record<string, unknown> = {};
      if (description !== undefined) data.description = description ? String(description).trim() : null;
      if (notes !== undefined) data.notes = notes ? String(notes).trim() : null;
      if (newExpenseDate !== undefined) data.expenseDate = newExpenseDate;
      if (category !== undefined) data.category = category ? String(category).trim() : null;
      if (paymentMode !== undefined) data.paymentMode = paymentMode || null;
      if (chequeNumber !== undefined) data.chequeNumber = chequeNumber || null;
      if (budgetHeadId !== undefined) data.budgetHeadId = budgetHeadId || null;
      if (newAmount !== undefined) data.amount = newAmount;

      if (Object.keys(data).length === 0) {
        res.status(400).json({ error: 'No editable fields provided' });
        return;
      }

      if (pr.type === VOUCHER_PAYMENT_TYPE) {
        // Amount and budget heads follow the allocations; a recorded payment only takes text edits.
        const differs = (key: string) => {
          if (!(key in data)) return false;
          const plain = (v: unknown) => (v instanceof Date ? v.getTime() : key === 'amount' ? Number(v) : (v ?? null));
          return plain(data[key]) !== plain((pr as unknown as Record<string, unknown>)[key]);
        };
        const recorded = pr.payments.length > 0;
        const money = ['amount', 'budgetHeadId'];
        const posting = recorded ? ['paymentMode', 'chequeNumber', 'expenseDate'] : [];
        if ([...money, ...posting].some(differs)) {
          res.status(409).json({
            error: recorded
              ? 'A recorded voucher payment cannot be changed. Reverse it and raise a new one.'
              : 'Change the linked vouchers to change the amount of this payment.',
          });
          return;
        }
        for (const key of [...money, ...posting]) delete data[key];
        await prisma.paymentRequest.update({ where: { id: pr.id }, data });
        await logAudit({
          userId: req.user!.id,
          action: AuditAction.UPDATE,
          entityType: 'PAYMENT_REQUEST',
          entityId: pr.id,
          projectId,
          oldValue: { description: pr.description, notes: pr.notes },
          newValue: data as never,
        });
        res.json(await prisma.paymentRequest.findUnique({ where: { id: pr.id }, include: prInclude }));
        return;
      }

      await prisma.$transaction(async (tx) => {
        await tx.paymentRequest.update({ where: { id: pr.id }, data });

        // A purchase payment (invoice / advance) shares its description with the request, quotations,
        // PO and the other payments of that purchase: editing it here edits it for all of them.
        // Expenses have no purchase behind them, so theirs stays their own.
        if (description !== undefined && (pr.type === 'INVOICE' || pr.type === 'ADVANCE')) {
          const poId = pr.poId ?? (pr.invoiceId ? (await tx.vendorInvoice.findUnique({ where: { id: pr.invoiceId }, select: { poId: true } }))?.poId : null);
          if (poId) await syncChainDescription({ poId }, data.description as string | null, tx as any);
        }

        // Propagate into each posted payment + its voucher so ledgers,
        // account balances and budget heads reflect the correction.
        for (const p of pr.payments) {
          const payData: Record<string, unknown> = {};
          if (newAmount !== undefined) payData.amount = newAmount;
          if (paymentMode !== undefined && paymentMode) payData.mode = paymentMode;
          if (chequeNumber !== undefined) payData.reference = chequeNumber || null;
          if (budgetHeadId !== undefined) payData.budgetHeadId = budgetHeadId || null;
          if (newExpenseDate) payData.date = newExpenseDate;
          if (Object.keys(payData).length > 0) {
            await tx.payment.update({ where: { id: p.id }, data: payData });
          }

          const jv = p.journalVoucherId
            ? await tx.journalVoucher.findUnique({
                where: { id: p.journalVoucherId },
                include: { entries: true },
              })
            : null;

          const oldAmt = Number(p.amount);
          const delta = newAmount !== undefined ? round2(newAmount - oldAmt) : 0;
          const headChanged = budgetHeadId !== undefined && (budgetHeadId || null) !== (p.budgetHeadId ?? null);
          const effectiveHeadId = headChanged ? (budgetHeadId ? String(budgetHeadId) : null) : p.budgetHeadId;

          // Over-budget guard when the tagged head's actual would increase
          if (effectiveHeadId && (delta > 0 || headChanged)) {
            const head = await tx.budgetHead.findFirst({ where: { id: effectiveHeadId, projectId, deletedAt: null } });
            if (head) {
              const growBy = headChanged ? (newAmount ?? oldAmt) : delta;
              if (Number(head.actualAmount) + growBy > Number(head.allocatedAmount) + 0.01) {
                throw new Error(
                  `This change would exceed the allocated budget for "${head.particulars}" ` +
                  `(allocated: ₹${Number(head.allocatedAmount).toFixed(2)}, current actual: ₹${Number(head.actualAmount).toFixed(2)})`
                );
              }
            }
          }

          if (jv) {
            // Scale every entry side proportionally so each side totals
            // newAmount exactly; fix rounding on the largest entry per side.
            if (delta !== 0 && oldAmt > 0) {
              const ratio = newAmount! / oldAmt;
              const scaled = jv.entries.map((e) => ({
                e,
                debit: e.debit ? round2(Number(e.debit) * ratio) : 0,
                credit: e.credit ? round2(Number(e.credit) * ratio) : 0,
              }));
              const fixSide = (side: 'debit' | 'credit') => {
                const sideRows = scaled.filter((s) => Number(s.e[side]) > 0);
                if (sideRows.length === 0) return;
                const sum = round2(sideRows.reduce((a, s) => a + s[side], 0));
                const diff = round2(newAmount! - sum);
                if (diff !== 0) {
                  const largest = sideRows.reduce((a, b) => (a[side] >= b[side] ? a : b));
                  largest[side] = round2(largest[side] + diff);
                }
              };
              fixSide('debit');
              fixSide('credit');

              for (const s of scaled) {
                const dDelta = round2(s.debit - Number(s.e.debit));
                const cDelta = round2(s.credit - Number(s.e.credit));
                await tx.journalEntry.update({ where: { id: s.e.id }, data: { debit: s.debit, credit: s.credit } });
                // Mirror the delta into the ledger-entry row + ledger balance
                const le = await tx.ledgerEntry.findFirst({ where: { journalVoucherId: jv.id, debit: Number(s.e.debit), credit: Number(s.e.credit) } });
                if (le) {
                  await tx.ledgerEntry.update({ where: { id: le.id }, data: { debit: s.debit, credit: s.credit } });
                  await tx.ledger.update({ where: { id: le.ledgerId }, data: { currentBalance: { increment: round2(dDelta - cDelta) } } });
                }
              }
              await tx.journalVoucher.update({
                where: { id: jv.id },
                data: { totalDebit: newAmount!, totalCredit: newAmount! },
              });
            }

            // Date correction flows through to the voucher + its ledger rows
            if (newExpenseDate) {
              await tx.journalVoucher.update({ where: { id: jv.id }, data: { date: newExpenseDate } });
              await tx.ledgerEntry.updateMany({ where: { journalVoucherId: jv.id }, data: { voucherDate: newExpenseDate } });
            }

            // Cheque number flows through to the posted voucher
            if (chequeNumber !== undefined) {
              await tx.journalVoucher.update({ where: { id: jv.id }, data: { chequeNumber: chequeNumber || null } });
            }

            // Budget-head retag: move this payment's totals between heads
            if (headChanged) {
              const amt = newAmount ?? oldAmt;
              if (p.budgetHeadId) {
                await tx.budgetHead.update({
                  where: { id: p.budgetHeadId },
                  data: { actualAmount: { decrement: amt }, paidAmount: { decrement: amt } },
                });
              }
              if (effectiveHeadId) {
                await tx.budgetHead.update({
                  where: { id: effectiveHeadId },
                  data: { actualAmount: { increment: amt }, paidAmount: { increment: amt } },
                });
              }
              await tx.journalEntry.updateMany({
                where: p.budgetHeadId
                  ? { journalVoucherId: jv.id, budgetHeadId: p.budgetHeadId }
                  : { journalVoucherId: jv.id, debit: { gt: 0 } },
                data: { budgetHeadId: effectiveHeadId },
              });
              await tx.bankTransaction.updateMany({ where: { referenceId: jv.id }, data: { budgetHeadId: effectiveHeadId } });
              await tx.cashTransaction.updateMany({ where: { referenceId: jv.id }, data: { budgetHeadId: effectiveHeadId } });
            }
          }

          // Amount delta on the same head (no retag) adjusts actual + paid
          if (delta !== 0 && !headChanged && p.budgetHeadId) {
            await tx.budgetHead.update({
              where: { id: p.budgetHeadId },
              data: { actualAmount: { increment: delta }, paidAmount: { increment: delta } },
            });
          }

          // Funding account: the credit side grew/shrank by delta
          if (delta !== 0) {
            if (p.bankAccountId) {
              await tx.bankAccount.update({ where: { id: p.bankAccountId }, data: { currentBalance: { decrement: delta } } });
              await tx.bankTransaction.updateMany({ where: { referenceId: p.journalVoucherId ?? undefined, type: 'WITHDRAWAL' }, data: { amount: newAmount! } });
            } else if (p.cashAccountId) {
              await tx.cashAccount.update({ where: { id: p.cashAccountId }, data: { currentBalance: { decrement: delta } } });
              await tx.cashTransaction.updateMany({ where: { referenceId: p.journalVoucherId ?? undefined, type: 'OUT' }, data: { amount: newAmount! } });
            }
          }
          // Date correction on the account transaction rows too
          if (newExpenseDate && p.journalVoucherId) {
            await tx.bankTransaction.updateMany({ where: { referenceId: p.journalVoucherId }, data: { date: newExpenseDate } });
            await tx.cashTransaction.updateMany({ where: { referenceId: p.journalVoucherId }, data: { date: newExpenseDate } });
          }
        }

        // Invoice/PO paid-to-date figures derive from payment rows — refresh status
        if (newAmount !== undefined && pr.invoiceId) {
          await recalcInvoicePaymentStatus(pr.invoiceId, tx);
        }
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PAYMENT_REQUEST',
        entityId: pr.id,
        projectId,
        oldValue: { paymentCode: pr.paymentCode, amount: String(pr.amount), expenseDate: pr.expenseDate, paymentMode: pr.paymentMode, budgetHeadId: pr.budgetHeadId, category: pr.category },
        newValue: data as never,
      });

      const record = await prisma.paymentRequest.findUnique({ where: { id: pr.id }, include: prInclude });
      res.json(record);
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/voucher-prefill — data to prefill a PAYMENT voucher for an approved,
// unpaid request ("Post to Ledgers" flow). Resolves the party-side ledger:
// vendor ledger for INVOICE/ADVANCE (auto-created if missing), expense ledger
// for EXPENSE requests.
router.get(
  '/:id/voucher-prefill',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const pr = await prisma.paymentRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: {
          payments: { select: { id: true } },
          vendor: { select: { id: true, name: true, vendorCode: true } },
          invoice: { select: { id: true, invoiceCode: true, invoiceNumber: true } },
          purchaseOrder: { select: { id: true, poNumber: true } },
          budgetHead: { select: { id: true, particulars: true } },
        },
      });
      if (!pr) {
        res.status(404).json({ error: 'Payment request not found' });
        return;
      }
      if (pr.status !== PaymentStatus.APPROVED) {
        res.status(400).json({ error: `Payment request must be APPROVED to post a voucher. Current status: ${pr.status}` });
        return;
      }
      if (pr.payments.length > 0) {
        res.status(409).json({ error: 'Payment has already been recorded for this request' });
        return;
      }
      if (pr.type === VOUCHER_PAYMENT_TYPE) {
        res.status(400).json({ error: 'Record a payment against vouchers from the Payments page' });
        return;
      }

      let partyLedgerId: string | null = null;
      if (pr.vendorId) {
        partyLedgerId = await ensureVendorLedger(pr.vendorId, projectId);
      } else {
        const expenseName = pr.category || pr.description || 'Miscellaneous Expense';
        partyLedgerId = (await findLedgerByName(expenseName, projectId))
          ?? (await findLedgerByName('Miscellaneous Expense', projectId));
      }
      const ledger = partyLedgerId
        ? await prisma.ledger.findUnique({ where: { id: partyLedgerId } })
        : null;

      res.json({
        paymentRequest: {
          id: pr.id,
          paymentCode: pr.paymentCode,
          type: pr.type,
          amount: Number(pr.amount),
          description: pr.description,
          paymentMode: pr.paymentMode,
          chequeNumber: pr.chequeNumber,
          vendorBankAccountId: pr.vendorBankAccountId,
          vendor: pr.vendor,
          invoice: pr.invoice,
          purchaseOrder: pr.purchaseOrder,
          budgetHead: pr.budgetHead,
        },
        partyLedger: ledger
          ? {
              id: ledger.id,
              name: ledger.name,
              group: ledger.group,
              currentBalance: Number(ledger.currentBalance),
              isActive: ledger.isActive,
              linkedEntityType: ledger.linkedEntityType,
            }
          : null,
      });
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/file — serve the expense attachment file
router.get(
  '/:id/file',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.paymentRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Payment request not found' });
        return;
      }
      if (!existing.filePath) {
        res.status(404).json({ error: 'No file attached' });
        return;
      }
      await serveFile(res, existing.filePath, existing.fileMimeType);
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/confirmation — the message and the people it can go to (vendor ticked; heads by relevance)
router.get(
  '/:id/confirmation',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const loaded = await loadConfirmation(requireProjectId(req), req.params.id);
      if (!loaded) { res.status(404).json({ error: 'Payment request not found' }); return; }
      if ('error' in loaded) { res.status(400).json({ error: loaded.error }); return; }
      const facts = messageFacts(loaded.data);
      const recipients = (await confirmationRecipients(loaded.data)).map((r) => ({
        ...r,
        message: paymentMessageText(facts, isStaffRole(r.role)),
      }));
      res.json({
        paymentCode: loaded.data.paymentCode,
        vendorName: loaded.data.vendorName,
        status: loaded.pr.status,
        scope: loaded.data.scope,
        autoSend: whatsappConfigured(),
        message: paymentMessageText(facts, false),
        staffMessage: paymentMessageText(facts, true),
        recipients,
      });
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/confirmation/send — sends the message from the server (no WhatsApp window)
router.post(
  '/:id/confirmation/send',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      if (!whatsappConfigured()) { res.status(503).json({ error: 'Automatic WhatsApp sending is not switched on yet', code: 'WHATSAPP_NOT_CONFIGURED' }); return; }
      const projectId = requireProjectId(req);
      const loaded = await loadConfirmation(projectId, req.params.id);
      if (!loaded) { res.status(404).json({ error: 'Payment request not found' }); return; }
      if ('error' in loaded) { res.status(400).json({ error: loaded.error }); return; }
      const keys: string[] = Array.isArray(req.body?.keys) ? req.body.keys.filter((k: unknown): k is string => typeof k === 'string') : [];
      const extra: Array<{ name: string; phone: string }> = Array.isArray(req.body?.extra)
        ? req.body.extra.filter((e: { name?: unknown; phone?: unknown }) => typeof e?.name === 'string' && typeof e?.phone === 'string')
        : [];
      // Only people the server itself listed for this payment, plus numbers typed in by hand.
      const allowed = await confirmationRecipients(loaded.data);
      const targets = [
        ...allowed.filter((r) => keys.includes(r.key) && r.role !== 'LEAD').map((r) => ({ key: r.key, name: r.name, phone: r.phone, staff: isStaffRole(r.role) })),
        ...extra.slice(0, 10).map((e) => ({ key: `extra:${waNumber(e.phone) ?? e.phone}`, name: e.name, phone: e.phone, staff: true })),
      ];
      if (!targets.length) { res.status(400).json({ error: 'Pick at least one person' }); return; }
      const facts = messageFacts(loaded.data);
      const results: Array<{ key: string; name: string; ok: boolean; error?: string }> = [];
      for (const t of targets) {
        try {
          if (!waNumber(t.phone)) throw new Error('No phone number saved');
          await sendPaymentDone(t.phone as string, facts, t.staff);
          results.push({ key: t.key, name: t.name, ok: true });
        } catch (err) {
          results.push({ key: t.key, name: t.name, ok: false, error: err instanceof Error ? err.message : 'Failed' });
        }
      }
      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PAYMENT_REQUEST',
        entityId: loaded.pr.id,
        projectId,
        newValue: { whatsappPaymentDone: results.map((r) => ({ to: r.name, ok: r.ok })) },
      }).catch(() => undefined);
      res.json({ results });
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/confirmation.pdf — the generated "payment done" slip
router.get(
  '/:id/confirmation.pdf',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const loaded = await loadConfirmation(requireProjectId(req), req.params.id);
      if (!loaded) { res.status(404).json({ error: 'Payment request not found' }); return; }
      if ('error' in loaded) { res.status(400).json({ error: loaded.error }); return; }
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${loaded.pr.paymentCode}-payment-confirmation.pdf"`);
      streamPaymentConfirmationPdf(res as unknown as NodeJS.WritableStream, loaded.data);
    } catch (error) {
      next(error);
    }
  }
);

/** An error the route handlers report with its own status code. */
class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** The recording of an approved payment: voucher posting, payment row, request marked PAID. Throws HttpError for refusals. */
export async function recordApprovedPayment(args: {
  projectId: string;
  paymentRequestId: string;
  body: Record<string, any>;
  userId: string;
}) {
  const { projectId, paymentRequestId, body, userId } = args;
    const pr = await prisma.paymentRequest.findFirst({
      where: { id: paymentRequestId, projectId, deletedAt: null },
      include: { payments: true, invoice: true, purchaseOrder: true },
    });
    if (!pr) {
      throw new HttpError(404, 'Payment request not found');
    }
    if (pr.status !== PaymentStatus.APPROVED) {
      throw new HttpError(400, `Payment request must be APPROVED. Current status: ${pr.status}`);
    }
    if (pr.payments.length > 0) {
      throw new HttpError(409, 'Payment has already been recorded');
    }
    const againstVouchers = pr.type === VOUCHER_PAYMENT_TYPE;
    if (Number(body.amount) !== Number(pr.amount)) {
      throw new HttpError(400, `Payment amount must match the approved amount of ${pr.amount}`);
    }

    // A bank transfer needs the vendor account confirmed, now or when the request was raised.
    const payee = body.mode === 'BANK_TRANSFER' && body.bankAccountId
      ? await resolvePayee({ projectId, vendorId: pr.vendorId, accountId: body.vendorBankAccountId, confirmed: body.payeeConfirmed, earlier: pr })
      : null;

    // Last check before money is recorded: no held or duplicate bill, no reused reference.
    await assertRequestBillsProcessable(prisma, pr);

    const payment = await prisma.$transaction(async (tx) => {
      const paymentAmount = Number(body.amount);
      await assertPaymentReferenceUnused(tx, {
        projectId,
        vendorId: pr.vendorId,
        reference: body.reference ?? pr.chequeNumber,
        amount: paymentAmount,
        paymentRequestId: pr.id,
      });
      const bankAccountId = (body.bankAccountId as string) ?? null;
      const cashAccountId = (body.cashAccountId as string) ?? null;

      // ── C20: Guard against overpaying beyond the current outstanding ──
      // Check the invoice outstanding BEFORE marking this request as PAID.
      // If we mark it first, getInvoicePaymentSummary would count this very
      // request as an already-paid installment, making outstanding=0 and
      // falsely rejecting the payment as "already fully paid".
      //
      // ── C30: Serialize concurrent payments on the same invoice ──
      // Two different APPROVED payment requests for the same invoice can both
      // compute the same outstanding balance and pay, because the read and the
      // claim are separate. SELECT ... FOR UPDATE on the invoice row forces
      // them to run one-at-a-time, so the outstanding check is always based on
      // the latest recorded payments.
      if (pr.invoiceId) {
        await tx.$queryRaw`SELECT id FROM "vendor_invoices" WHERE id = ${pr.invoiceId}::uuid FOR UPDATE`;
        const { outstanding } = await getInvoicePaymentSummary(pr.invoiceId, tx);
        if (outstanding <= 0.01) {
          throw new Error('Invoice is already fully paid; cannot record this payment');
        }
        if (paymentAmount > outstanding + 0.01) {
          throw new Error(`Payment amount ${paymentAmount} exceeds current outstanding ${outstanding.toFixed(2)}`);
        }
      }

      // Voucher balances are re-checked under lock before the request counts as paid.
      const allocations = againstVouchers ? await assertSettlable(tx, pr) : [];
      if (pr.type === 'ADVANCE' && pr.poId) await assertAdvanceFits(tx, pr.poId, Number(pr.amount));
      // One debit and one funding line per budget head; a single head (or none) is one line each.
      const heads = againstVouchers
        ? splitByBudgetHead(allocations)
        : [{ budgetHeadId: pr.budgetHeadId ?? null, amount: paymentAmount }];

      // ── A15: Atomically claim the payment request to prevent double payment ──
      // Two concurrent /pay calls can both pass the pre-transaction check
      // (pr.payments.length === 0). This atomic updateMany ensures only one
      // call can transition the request from APPROVED → PAID; the other gets
      // count=0 and aborts. The `status: APPROVED` filter is the lock.
      const claimed = await tx.paymentRequest.updateMany({
        where: { id: pr.id, status: PaymentStatus.APPROVED },
        data: { status: PaymentStatus.PAID },
      });
      if (claimed.count !== 1) {
        throw new Error('Payment has already been recorded by another request');
      }

      // ── Enforce exactly one funding account ──
      // A payment must debit either a bank account or a cash account, never both
      // and never neither. Without this, a payment with no funding account would
      // mark the request as PAID and increase budget paidAmount without actually
      // decreasing any bank or cash balance — a phantom payment.
      if (!bankAccountId && !cashAccountId) {
        const err = new Error('A funding account (bankAccountId or cashAccountId) is required to record a payment');
        (err as Error & { status: number }).status = 400;
        throw err;
      }
      if (bankAccountId && cashAccountId) {
        const err = new Error('Specify either a bank account or a cash account, not both');
        (err as Error & { status: number }).status = 400;
        throw err;
      }

      // ── Tally-style double-entry: post a PAYMENT voucher ──
      // Dr Vendor ledger (reduces payable) or Dr Expense ledger (for EXPENSE type)
      // Cr Bank or Cash ledger (reduces asset)
      // postVoucher also handles bank/cash balance update + bank/cash transaction record.

      // 1. Determine the debit ledger (vendor for INVOICE/ADVANCE, expense for EXPENSE)
      let debitLedgerId: string;
      if (pr.vendorId) {
        debitLedgerId = await ensureVendorLedger(pr.vendorId, projectId);
      } else {
        // EXPENSE with no vendor: find an expense ledger by category, fall back to Miscellaneous Expense
        const expenseName = pr.category || pr.description || 'Miscellaneous Expense';
        debitLedgerId = (await findLedgerByName(expenseName, projectId))
          ?? (await findLedgerByName('Miscellaneous Expense', projectId))!;
        if (!debitLedgerId) {
          throw new Error('No expense ledger found. Run ledger sync to seed default expense ledgers.');
        }
      }

      // 2. Determine the credit ledger (bank or cash)
      let creditLedgerId: string;
      if (bankAccountId) {
        creditLedgerId = await ensureBankLedger(bankAccountId, projectId);
      } else if (cashAccountId) {
        creditLedgerId = await ensureCashLedger(cashAccountId!, projectId);
      } else {
        throw new Error('A funding account (bankAccountId or cashAccountId) is required');
      }

      // 3. Fetch both ledgers for the ledgerMap
      const debitLedger = await tx.ledger.findUnique({ where: { id: debitLedgerId } });
      const creditLedger = await tx.ledger.findUnique({ where: { id: creditLedgerId } });
      if (!debitLedger || !creditLedger) {
        throw new Error('Failed to load debit or credit ledger');
      }

      const ledgerMap = new Map([
        [debitLedger.id, { id: debitLedger.id, name: debitLedger.name, group: debitLedger.group, linkedEntityType: debitLedger.linkedEntityType, linkedEntityId: debitLedger.linkedEntityId }],
        [creditLedger.id, { id: creditLedger.id, name: creditLedger.name, group: creditLedger.group, linkedEntityType: creditLedger.linkedEntityType, linkedEntityId: creditLedger.linkedEntityId }],
      ]);

      // 4. Pre-check insufficient balance (postVoucher also checks, but we want a clear error before claiming)
      if (bankAccountId) {
        const bankAccount = await tx.bankAccount.findFirst({ where: { id: bankAccountId, projectId, deletedAt: null } });
        if (!bankAccount) throw new Error('Bank account not found in this project');
        if (!bankAccount.isActive) throw new Error('Bank account is inactive');
        if (Number(bankAccount.currentBalance) < paymentAmount) {
          throw new Error(`Insufficient balance in bank account ${bankAccount.accountName}`);
        }
      } else if (cashAccountId) {
        const cashAccount = await tx.cashAccount.findFirst({ where: { id: cashAccountId, projectId, deletedAt: null } });
        if (!cashAccount) throw new Error('Cash account not found in this project');
        if (!cashAccount.isActive) throw new Error('Cash account is inactive');
        if (Number(cashAccount.currentBalance) < paymentAmount) {
          throw new Error(`Insufficient balance in cash account ${cashAccount.name}`);
        }
      }

      // 5. Over-budget check for payments with a budget head.
      //    All payment types (EXPENSE/INVOICE/ADVANCE) increase actualAmount
      //    when posted, so the check applies to all of them.
      for (const share of heads) {
        if (!share.budgetHeadId) continue;
        const head = await tx.budgetHead.findFirst({
          where: { id: share.budgetHeadId, projectId, deletedAt: null },
        });
        if (head) {
          const projectedActual = Number(head.actualAmount) + share.amount;
          if (projectedActual > Number(head.allocatedAmount) + 0.01) {
            throw new Error(
              `Payment of ₹${share.amount.toFixed(2)} would exceed the allocated budget for "${head.particulars}" ` +
              `(allocated: ₹${Number(head.allocatedAmount).toFixed(2)}, current actual: ₹${Number(head.actualAmount).toFixed(2)})`
            );
          }
        }
      }

      // 6. Generate voucher number and post.
      //    budgetHeadId is passed to postVoucher so the bank/cash transaction
      //    and the debit ledger entry are tagged with the budget head — this
      //    makes the payment visible in the budget head's expenditure breakdown.
      //    postVoucher also updates the budget head totals atomically:
      //      actualAmount + paidAmount increase, committedAmount decreases
      //      (capped at 0). GRNs no longer affect budget — they are inventory only.
      const jvNumber = await generateVoucherNumber(VoucherType.PAYMENT, projectId);
      const voucherResult = await postVoucher({
        projectId,
        jvNumber,
        voucherType: VoucherType.PAYMENT,
        voucherDate: new Date(),
        description: againstVouchers
          ? `${pr.paymentCode}: ${pr.description ?? 'Payment against vouchers'}`
          : `Payment: ${pr.paymentCode} (${pr.type})`,
        totalDebit: paymentAmount,
        totalCredit: paymentAmount,
        entries: [
          ...heads.map((h) => ({ ledgerId: debitLedgerId, debit: h.amount, credit: 0, description: `Payment: ${pr.paymentCode}`, budgetHeadId: h.budgetHeadId ?? undefined })),
          ...heads.map((h) => ({ ledgerId: creditLedgerId, debit: 0, credit: h.amount, description: `Payment: ${pr.paymentCode}`, txnBudgetHeadId: h.budgetHeadId })),
        ],
        ledgerMap,
        budgetHeadMap: new Map(),
        sourceInvoiceId: null,
        billSettlements: [],
        userId: userId,
        tx,
        budgetHeadId: againstVouchers ? null : (pr.budgetHeadId ?? null),
        budgetSplit: againstVouchers ? heads : undefined,
      });

      // ── Create Payment record with finance links ──
      const records = [];
      for (const share of heads) {
        records.push(
          await tx.payment.create({
            data: {
              paymentRequestId: pr.id,
              // A single record keeps what was actually paid (may differ from the approved amount by ≤ ₹1).
              amount: share.amount,
              mode: body.mode,
              reference: body.reference ?? null,
              bankAccountId,
              cashAccountId,
              budgetHeadId: share.budgetHeadId,
              journalVoucherId: voucherResult.voucherId,
              postedAt: new Date(),
              ...(payee ? { payeeSnapshot: payee.snapshot } : {}),
            },
          }),
        );
      }
      const created = records[0];

      if (againstVouchers) {
        await tx.paymentAllocation.updateMany({
          where: { paymentRequestId: pr.id, budgetHeadId: { not: null } },
          data: { budgetPosted: true },
        });
        await recalcAllocationInvoices(tx, pr.id);
      }

      // Recalculate invoice payment status inside the transaction
      if (pr.invoiceId) {
        await recalcInvoicePaymentStatus(pr.invoiceId, tx);
      }

      return created;
    });

    await logAudit({
      userId: userId,
      action: AuditAction.UPDATE,
      entityType: 'PAYMENT_REQUEST',
      entityId: pr.id,
      projectId,
      oldValue: { status: PaymentStatus.APPROVED },
      newValue: { status: PaymentStatus.PAID, paymentAmount: String(body.amount) },
    });
    void notifyPaymentsMade(projectId, [pr.id], userId);
    void autoSendPaymentDone(projectId, [pr.id]);

  return payment;
}

// POST /:id/pay — record payment after approval.
// Approved payments are paid through the payout flow (initiate, authorise at the bank, verify next day) so
// nothing is marked Paid before the bank result is checked. Only voucher settlements post directly.
router.post(
  '/:id/pay',
  idempotent,
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(recordPaymentSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const pr = await prisma.paymentRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        select: { type: true, payout: { select: { stage: true } } },
      });
      if (!pr) {
        res.status(404).json({ error: 'Payment request not found' });
        return;
      }
      if (pr.payout) {
        res.status(409).json({ error: 'A bank payout is already in progress for this payment. It is marked Paid when it is verified.' });
        return;
      }
      if (pr.type !== VOUCHER_PAYMENT_TYPE) {
        res.status(409).json({ error: 'Approved payments are paid through All Pending → Payments Initiated: initiate, authorise at the bank, then verify.' });
        return;
      }
      const payment = await recordApprovedPayment({ projectId, paymentRequestId: req.params.id, body: req.body, userId: req.user!.id });
      res.status(201).json(payment);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/link-voucher — mark an approved request as PAID by linking an
// already-posted PAYMENT voucher. Used when the payment was recorded on the
// Vouchers page before/without going through this request — posting a new
// voucher here would double-book the expense and deduct the account again.
router.post(
  '/:id/link-voucher',
  idempotent,
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(linkPaymentVoucherSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const pr = await prisma.paymentRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { payments: { select: { id: true } } },
      });
      if (!pr) {
        res.status(404).json({ error: 'Payment request not found' });
        return;
      }
      if (pr.status !== PaymentStatus.APPROVED) {
        res.status(400).json({ error: `Payment request must be APPROVED. Current status: ${pr.status}` });
        return;
      }
      if (pr.payments.length > 0) {
        res.status(409).json({ error: 'Payment has already been recorded' });
        return;
      }

      const voucher = await prisma.journalVoucher.findFirst({
        where: { id: String(req.body.journalVoucherId), projectId, deletedAt: null },
        include: {
          ...LINK_CHECK_INCLUDE,
          ledgerEntries: {
            where: { credit: { gt: 0 } },
            include: { ledger: { select: { linkedEntityType: true, linkedEntityId: true } } },
          },
        },
      });
      if (!voucher) {
        res.status(404).json({ error: 'Voucher not found' });
        return;
      }
      if (voucher.status !== 'POSTED') {
        res.status(400).json({ error: `Voucher must be POSTED. Current status: ${voucher.status}` });
        return;
      }
      if (!LINKABLE_VOUCHER_TYPES.includes(voucher.voucherType as VoucherType)) {
        res.status(400).json({ error: 'Only PAYMENT, JOURNAL or CONTRA vouchers can be linked to a payment request' });
        return;
      }
      if (isVoucherLinked(voucher)) {
        res.status(409).json({ error: 'This voucher is already linked to a payment' });
        return;
      }
      // Paise / a few rupees of round-off are fine (the accountant pays whole rupees);
      // a request against vouchers settles specific bills, so it stays exact.
      const linkTolerance = pr.type === VOUCHER_PAYMENT_TYPE ? 0.01 : PAYMENT_MATCH_TOLERANCE;
      if (Math.abs(Number(voucher.totalDebit) - Number(pr.amount)) > linkTolerance) {
        res.status(400).json({
          error: linkTolerance > 1
            ? `Voucher amount must be within ₹${PAYMENT_MATCH_TOLERANCE} of the approved amount of ${Number(pr.amount)}`
            : `Voucher amount must equal the approved amount of ${Number(pr.amount)}`,
        });
        return;
      }

      // The voucher's credit side must hit a bank/cash ledger linked to a real
      // account — otherwise it never moved money and linking it would mark the
      // request paid against a phantom payment.
      let bankAccountId: string | null = null;
      let cashAccountId: string | null = null;
      for (const entry of voucher.ledgerEntries) {
        if (entry.ledger.linkedEntityType === 'BANK_ACCOUNT' && entry.ledger.linkedEntityId) bankAccountId = entry.ledger.linkedEntityId;
        if (entry.ledger.linkedEntityType === 'CASH_ACCOUNT' && entry.ledger.linkedEntityId) cashAccountId = entry.ledger.linkedEntityId;
      }
      if (!bankAccountId && !cashAccountId) {
        res.status(400).json({ error: 'The voucher does not credit a bank or cash account ledger' });
        return;
      }

      if (pr.type === VOUCHER_PAYMENT_TYPE) {
        // The existing voucher must have paid exactly this much to this vendor.
        const toVendor = await prisma.ledgerEntry.aggregate({
          where: { journalVoucherId: voucher.id, ledger: { linkedEntityType: 'VENDOR', linkedEntityId: pr.vendorId } },
          _sum: { debit: true, credit: true },
        });
        const paidToVendor = Number(toVendor._sum.debit ?? 0) - Number(toVendor._sum.credit ?? 0);
        if (Math.abs(paidToVendor - Number(pr.amount)) > 0.005 || Math.abs(Number(voucher.totalDebit) - Number(pr.amount)) > 0.005) {
          res.status(400).json({ error: `The voucher must pay exactly ${Number(pr.amount).toFixed(2)} to this vendor` });
          return;
        }
      }

      await assertRequestBillsProcessable(prisma, pr);

      const payment = await prisma.$transaction(async (tx) => {
        if (pr.type === VOUCHER_PAYMENT_TYPE) await assertSettlable(tx, pr);
        if (pr.type === 'ADVANCE' && pr.poId) await assertAdvanceFits(tx, pr.poId, Number(pr.amount));

        // Serialize with other payments against the same invoice (same as /pay):
        // lock the invoice row and verify the approved amount still fits the
        // outstanding before this request is counted as paid.
        if (pr.invoiceId) {
          await tx.$queryRaw`SELECT id FROM "vendor_invoices" WHERE id = ${pr.invoiceId}::uuid FOR UPDATE`;
          const { outstanding } = await getInvoicePaymentSummary(pr.invoiceId, tx);
          if (Number(pr.amount) > outstanding + 0.01) {
            const err = new Error(`Approved amount ${Number(pr.amount)} exceeds current invoice outstanding ${outstanding.toFixed(2)}`);
            (err as Error & { status: number }).status = 400;
            throw err;
          }
        }

        await assertNoOpenPayout(tx, pr.id);

        const claimed = await tx.paymentRequest.updateMany({
          where: { id: pr.id, status: PaymentStatus.APPROVED },
          data: { status: PaymentStatus.PAID },
        });
        if (claimed.count !== 1) {
          throw new Error('Payment has already been recorded by another request');
        }

        // Re-check inside the transaction — two requests can't link the same voucher
        const existingLink = await tx.payment.findFirst({
          where: { journalVoucherId: voucher.id },
          select: { id: true },
        });
        if (existingLink) {
          const err = new Error('This voucher is already linked to a payment');
          (err as Error & { status: number }).status = 409;
          throw err;
        }

        const created = await tx.payment.create({
          data: {
            paymentRequestId: pr.id,
            amount: Number(pr.amount),
            mode: bankAccountId ? 'BANK_TRANSFER' : 'CASH',
            reference: voucher.chequeNumber ?? null,
            bankAccountId,
            cashAccountId,
            budgetHeadId: pr.budgetHeadId ?? null,
            journalVoucherId: voucher.id,
            postedAt: voucher.postedAt ?? new Date(),
            ...payeeCopy(bankAccountId, voucher.payeeSnapshot ?? pr.payeeSnapshot),
          },
        });

        if (pr.invoiceId) {
          await recalcInvoicePaymentStatus(pr.invoiceId, tx);
        }
        if (pr.type === VOUCHER_PAYMENT_TYPE) await recalcAllocationInvoices(tx, pr.id);

        return created;
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PAYMENT_REQUEST',
        entityId: pr.id,
        projectId,
        oldValue: { status: PaymentStatus.APPROVED },
        newValue: { status: PaymentStatus.PAID, linkedVoucher: voucher.jvNumber },
      });
      void notifyPaymentsMade(projectId, [pr.id], req.user!.id);
      void autoSendPaymentDone(projectId, [pr.id]);

      res.status(201).json(payment);
    } catch (error) {
      next(error);
    }
  }
);

// POST /:id/link-vouchers — settle ONE approved request with SEVERAL already-posted
// vouchers (the same PO paid in instalments). Books are untouched: nothing is posted,
// each voucher just gets a Payment row against the request. The vouchers must add up
// to the approved amount within the round-off limit; the recorded rows are adjusted by
// that difference so they sum exactly to the approved amount.
router.post(
  '/:id/link-vouchers',
  idempotent,
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(linkPaymentVouchersSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const voucherIds = [...new Set((req.body.journalVoucherIds as string[]).map(String))];
      if (voucherIds.length < 2) {
        res.status(400).json({ error: 'Select at least two different vouchers' });
        return;
      }

      const pr = await prisma.paymentRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: { payments: { select: { id: true } } },
      });
      if (!pr) {
        res.status(404).json({ error: 'Payment request not found' });
        return;
      }
      if (pr.type === VOUCHER_PAYMENT_TYPE) {
        res.status(400).json({ error: `${pr.requestNumber} is a payment against vouchers; link a single voucher to it` });
        return;
      }
      if (pr.status !== PaymentStatus.APPROVED) {
        res.status(400).json({ error: `Payment request must be APPROVED. Current status: ${pr.status}` });
        return;
      }
      if (pr.payments.length > 0) {
        res.status(409).json({ error: 'Payment has already been recorded' });
        return;
      }

      const vouchers = await prisma.journalVoucher.findMany({
        where: { id: { in: voucherIds }, projectId, deletedAt: null },
        include: {
          ...LINK_CHECK_INCLUDE,
          ledgerEntries: {
            where: { credit: { gt: 0 } },
            include: { ledger: { select: { linkedEntityType: true, linkedEntityId: true } } },
          },
        },
      });
      if (vouchers.length !== voucherIds.length) {
        res.status(404).json({ error: 'One or more vouchers were not found' });
        return;
      }
      const ordered = voucherIds.map((id) => vouchers.find((v) => v.id === id)!);

      const accounts = new Map<string, { bankAccountId: string | null; cashAccountId: string | null }>();
      for (const v of ordered) {
        if (v.status !== 'POSTED') {
          res.status(400).json({ error: `${v.jvNumber} must be POSTED. Current status: ${v.status}` });
          return;
        }
        if (!LINKABLE_VOUCHER_TYPES.includes(v.voucherType as VoucherType)) {
          res.status(400).json({ error: `${v.jvNumber}: only PAYMENT, JOURNAL or CONTRA vouchers can be linked to a payment request` });
          return;
        }
        if (isVoucherLinked(v)) {
          res.status(409).json({ error: `${v.jvNumber} is already linked to a payment` });
          return;
        }
        let bankAccountId: string | null = null;
        let cashAccountId: string | null = null;
        for (const entry of v.ledgerEntries) {
          if (entry.ledger.linkedEntityType === 'BANK_ACCOUNT' && entry.ledger.linkedEntityId) bankAccountId = entry.ledger.linkedEntityId;
          if (entry.ledger.linkedEntityType === 'CASH_ACCOUNT' && entry.ledger.linkedEntityId) cashAccountId = entry.ledger.linkedEntityId;
        }
        if (!bankAccountId && !cashAccountId) {
          res.status(400).json({ error: `${v.jvNumber} does not credit a bank or cash account ledger` });
          return;
        }
        accounts.set(v.id, { bankAccountId, cashAccountId });
      }

      const vouchersTotal = ordered.reduce((sum, v) => sum + Number(v.totalDebit), 0);
      const shares = splitPaidAmount(ordered.map((v) => Number(v.totalDebit)), Number(pr.amount));
      if (!shares) {
        res.status(400).json({
          error: `The selected vouchers add up to ${vouchersTotal.toFixed(2)} but the approved amount is ${Number(pr.amount).toFixed(2)}. They must be within ₹${PAYMENT_MATCH_TOLERANCE} of each other.`,
        });
        return;
      }

      await assertRequestBillsProcessable(prisma, pr);

      const payments = await prisma.$transaction(async (tx) => {
        for (const v of ordered) {
          await tx.$queryRaw`SELECT id FROM "journal_vouchers" WHERE id = ${v.id}::uuid FOR UPDATE`;
        }
        const existingLink = await tx.payment.findFirst({
          where: { journalVoucherId: { in: voucherIds } },
          select: { id: true },
        });
        if (existingLink) {
          const err = new Error('One of these vouchers is already linked to a payment');
          (err as Error & { status: number }).status = 409;
          throw err;
        }

        if (pr.type === 'ADVANCE' && pr.poId) await assertAdvanceFits(tx, pr.poId, Number(pr.amount));
        if (pr.invoiceId) {
          await tx.$queryRaw`SELECT id FROM "vendor_invoices" WHERE id = ${pr.invoiceId}::uuid FOR UPDATE`;
          const { outstanding } = await getInvoicePaymentSummary(pr.invoiceId, tx);
          if (Number(pr.amount) > outstanding + 0.01) {
            const err = new Error(`Approved amount ${Number(pr.amount)} exceeds current invoice outstanding ${outstanding.toFixed(2)}`);
            (err as Error & { status: number }).status = 400;
            throw err;
          }
        }

        await assertNoOpenPayout(tx, pr.id);

        const claimed = await tx.paymentRequest.updateMany({
          where: { id: pr.id, status: PaymentStatus.APPROVED },
          data: { status: PaymentStatus.PAID },
        });
        if (claimed.count !== 1) {
          throw new Error('Payment has already been recorded by another request');
        }

        const created = [];
        for (const [i, v] of ordered.entries()) {
          const acct = accounts.get(v.id)!;
          created.push(
            await tx.payment.create({
              data: {
                paymentRequestId: pr.id,
                amount: shares[i],
                mode: acct.bankAccountId ? 'BANK_TRANSFER' : 'CASH',
                reference: v.chequeNumber ?? null,
                bankAccountId: acct.bankAccountId,
                cashAccountId: acct.cashAccountId,
                budgetHeadId: pr.budgetHeadId ?? null,
                journalVoucherId: v.id,
                postedAt: v.postedAt ?? new Date(),
                ...payeeCopy(acct.bankAccountId, v.payeeSnapshot ?? pr.payeeSnapshot),
              },
            }),
          );
        }

        if (pr.invoiceId) await recalcInvoicePaymentStatus(pr.invoiceId, tx);
        return created;
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PAYMENT_REQUEST',
        entityId: pr.id,
        projectId,
        oldValue: { status: PaymentStatus.APPROVED },
        newValue: { status: PaymentStatus.PAID, linkedVouchers: ordered.map((v) => v.jvNumber) },
      });
      void notifyPaymentsMade(projectId, [pr.id], req.user!.id);

      res.status(201).json({ vouchers: ordered.map((v) => v.jvNumber), payments });
    } catch (error) {
      next(error);
    }
  },
);

// POST /:id/unlink-vouchers — undo a wrong "link voucher" (single, instalments, or one of
// several requests sharing a voucher). Only the link is removed: the Payment rows go, the
// request returns to APPROVED and the invoice status is recalculated. The vouchers stay
// posted (books, bank/cash and budget heads are untouched) and can be linked again.
// A payment that made its own voucher (Pay / post to ledgers) is refused: cancel that voucher.
router.post(
  '/:id/unlink-vouchers',
  idempotent,
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(unlinkPaymentVouchersSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const pr = await prisma.paymentRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: {
          payments: {
            select: { id: true, status: true, createdAt: true, journalVoucherId: true, journalVoucher: { select: { jvNumber: true, createdAt: true } } },
          },
        },
      });
      if (!pr) {
        res.status(404).json({ error: 'Payment request not found' });
        return;
      }
      if (pr.type === VOUCHER_PAYMENT_TYPE) {
        res.status(400).json({ error: 'A payment against vouchers is undone with Reverse, not Unlink' });
        return;
      }
      if (pr.status !== PaymentStatus.PAID) {
        res.status(400).json({ error: `Only a PAID request can be unlinked. Current status: ${pr.status}` });
        return;
      }
      const live = pr.payments.filter((p) => p.status === PaymentStatus.PAID);
      if (live.length === 0) {
        res.status(400).json({ error: 'This request has no linked voucher' });
        return;
      }
      const own = live.filter((p) => !p.journalVoucher || !isLinkedAfterwards(p.createdAt, p.journalVoucher.createdAt));
      if (own.length > 0) {
        res.status(409).json({
          error: `Voucher ${own.map((p) => p.journalVoucher?.jvNumber ?? '—').join(', ')} was created by this payment, so it cannot be unlinked. Cancel that voucher instead.`,
        });
        return;
      }

      await prisma.$transaction(async (tx) => {
        const claimed = await tx.paymentRequest.updateMany({
          where: { id: pr.id, status: PaymentStatus.PAID },
          data: { status: PaymentStatus.APPROVED },
        });
        if (claimed.count !== 1) {
          const err = new Error('This request was already changed by someone else. Refresh and try again.');
          (err as Error & { status: number }).status = 409;
          throw err;
        }
        await tx.payment.deleteMany({ where: { id: { in: live.map((p) => p.id) } } });
        if (pr.invoiceId) await recalcInvoicePaymentStatus(pr.invoiceId, tx);
      });

      const voucherNumbers = [...new Set(live.map((p) => p.journalVoucher?.jvNumber).filter(Boolean))];
      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PAYMENT_REQUEST',
        entityId: pr.id,
        projectId,
        oldValue: { status: PaymentStatus.PAID, linkedVouchers: voucherNumbers },
        newValue: { status: PaymentStatus.APPROVED, unlinkedVouchers: voucherNumbers },
      });

      res.json({ id: pr.id, status: PaymentStatus.APPROVED, unlinkedVouchers: voucherNumbers });
    } catch (error) {
      next(error);
    }
  }
);

// POST /link-voucher-multi — settle several approved requests (e.g. 4 POs to the
// same vendor) with ONE already-posted PAYMENT voucher. Books are untouched: no
// voucher is posted; each request just gets a Payment row pointing at the voucher.
// The request amounts must add up exactly to the voucher total.
router.post(
  '/link-voucher-multi',
  idempotent,
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(linkPaymentVoucherMultiSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const journalVoucherId = String(req.body.journalVoucherId);
      const requestIds = [...new Set((req.body.paymentRequestIds as string[]).map(String))];
      if (requestIds.length < 2) {
        res.status(400).json({ error: 'Select at least two different payment requests' });
        return;
      }

      const voucher = await prisma.journalVoucher.findFirst({
        where: { id: journalVoucherId, projectId, deletedAt: null },
        include: {
          ...LINK_CHECK_INCLUDE,
          ledgerEntries: {
            where: { credit: { gt: 0 } },
            include: { ledger: { select: { linkedEntityType: true, linkedEntityId: true } } },
          },
        },
      });
      if (!voucher) {
        res.status(404).json({ error: 'Voucher not found' });
        return;
      }
      if (voucher.status !== 'POSTED') {
        res.status(400).json({ error: `Voucher must be POSTED. Current status: ${voucher.status}` });
        return;
      }
      if (!LINKABLE_VOUCHER_TYPES.includes(voucher.voucherType as VoucherType)) {
        res.status(400).json({ error: 'Only PAYMENT, JOURNAL or CONTRA vouchers can be linked to payment requests' });
        return;
      }
      if (isVoucherLinked(voucher)) {
        res.status(409).json({ error: 'This voucher is already linked to a payment' });
        return;
      }

      const requests = await prisma.paymentRequest.findMany({
        where: { id: { in: requestIds }, projectId, deletedAt: null },
        include: { payments: { select: { id: true } } },
      });
      if (requests.length !== requestIds.length) {
        res.status(404).json({ error: 'One or more payment requests were not found' });
        return;
      }
      for (const pr of requests) {
        if (pr.type === VOUCHER_PAYMENT_TYPE) {
          res.status(400).json({ error: `${pr.requestNumber} is a payment against vouchers; link it on its own` });
          return;
        }
        if (pr.status !== PaymentStatus.APPROVED) {
          res.status(400).json({ error: `${pr.requestNumber} must be APPROVED. Current status: ${pr.status}` });
          return;
        }
        if (pr.payments.length > 0) {
          res.status(409).json({ error: `Payment has already been recorded for ${pr.requestNumber}` });
          return;
        }
      }

      const requestsTotal = requests.reduce((s, pr) => s + Number(pr.amount), 0);
      if (Math.abs(Number(voucher.totalDebit) - requestsTotal) > PAYMENT_MATCH_TOLERANCE) {
        res.status(400).json({
          error: `The selected requests add up to ${requestsTotal.toFixed(2)} but the voucher is ${Number(voucher.totalDebit).toFixed(2)}. They must be within ₹${PAYMENT_MATCH_TOLERANCE} of each other.`,
        });
        return;
      }

      // Same rule as the single link: the credit side must be a real bank/cash account
      let bankAccountId: string | null = null;
      let cashAccountId: string | null = null;
      for (const entry of voucher.ledgerEntries) {
        if (entry.ledger.linkedEntityType === 'BANK_ACCOUNT' && entry.ledger.linkedEntityId) bankAccountId = entry.ledger.linkedEntityId;
        if (entry.ledger.linkedEntityType === 'CASH_ACCOUNT' && entry.ledger.linkedEntityId) cashAccountId = entry.ledger.linkedEntityId;
      }
      if (!bankAccountId && !cashAccountId) {
        res.status(400).json({ error: 'The voucher does not credit a bank or cash account ledger' });
        return;
      }

      for (const pr of requests) await assertRequestBillsProcessable(prisma, pr);

      const payments = await prisma.$transaction(async (tx) => {
        // Serialize concurrent links of the same voucher, then re-check inside the lock
        await tx.$queryRaw`SELECT id FROM "journal_vouchers" WHERE id = ${voucher.id}::uuid FOR UPDATE`;
        const existingLink = await tx.payment.findFirst({ where: { journalVoucherId: voucher.id }, select: { id: true } });
        if (existingLink) {
          const err = new Error('This voucher is already linked to a payment');
          (err as Error & { status: number }).status = 409;
          throw err;
        }

        const created = [];
        for (const pr of requests) {
          if (pr.type === 'ADVANCE' && pr.poId) await assertAdvanceFits(tx, pr.poId, Number(pr.amount));
          if (pr.invoiceId) {
            await tx.$queryRaw`SELECT id FROM "vendor_invoices" WHERE id = ${pr.invoiceId}::uuid FOR UPDATE`;
            const { outstanding } = await getInvoicePaymentSummary(pr.invoiceId, tx);
            if (Number(pr.amount) > outstanding + 0.01) {
              const err = new Error(`${pr.requestNumber}: approved amount ${Number(pr.amount)} exceeds current invoice outstanding ${outstanding.toFixed(2)}`);
              (err as Error & { status: number }).status = 400;
              throw err;
            }
          }

          await assertNoOpenPayout(tx, pr.id);

          const claimed = await tx.paymentRequest.updateMany({
            where: { id: pr.id, status: PaymentStatus.APPROVED },
            data: { status: PaymentStatus.PAID },
          });
          if (claimed.count !== 1) {
            throw new Error(`Payment for ${pr.requestNumber} has already been recorded by another request`);
          }

          created.push(
            await tx.payment.create({
              data: {
                paymentRequestId: pr.id,
                amount: Number(pr.amount),
                mode: bankAccountId ? 'BANK_TRANSFER' : 'CASH',
                reference: voucher.chequeNumber ?? null,
                bankAccountId,
                cashAccountId,
                budgetHeadId: pr.budgetHeadId ?? null,
                journalVoucherId: voucher.id,
                postedAt: voucher.postedAt ?? new Date(),
                ...payeeCopy(bankAccountId, voucher.payeeSnapshot ?? pr.payeeSnapshot),
              },
            }),
          );

          if (pr.invoiceId) {
            await recalcInvoicePaymentStatus(pr.invoiceId, tx);
          }
        }
        return created;
      });

      for (const pr of requests) {
        await logAudit({
          userId: req.user!.id,
          action: AuditAction.UPDATE,
          entityType: 'PAYMENT_REQUEST',
          entityId: pr.id,
          projectId,
          oldValue: { status: PaymentStatus.APPROVED },
          newValue: { status: PaymentStatus.PAID, linkedVoucher: voucher.jvNumber, sharedWithRequests: requests.length },
        });
      }

      void notifyPaymentsMade(projectId, requests.map((r) => r.id), req.user!.id);
      void autoSendPaymentDone(projectId, requests.map((r) => r.id));
      res.status(201).json({ voucher: voucher.jvNumber, payments });
    } catch (error) {
      next(error);
    }
  }
);

// DELETE /:id — soft delete (only by creator, only while nothing is recorded/paid)
router.delete(
  '/:id',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.paymentRequest.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Payment request not found' });
        return;
      }
      if (existing.createdBy !== req.user!.id) {
        res.status(403).json({ error: 'Only the creator can delete this payment request' });
        return;
      }
      if (existing.status === PaymentStatus.PAID) {
        res.status(400).json({ error: 'Cannot delete a paid payment request' });
        return;
      }
      const recorded = await prisma.payment.count({ where: { paymentRequestId: existing.id } });
      if (recorded > 0) {
        res.status(400).json({ error: 'A payment is already recorded against this request' });
        return;
      }

      const storage = getStorageService();
      if (existing.filePath) {
        await storage.deleteFile(existing.filePath).catch(() => {});
      }

      await prisma.paymentRequest.update({
        where: { id: existing.id },
        data: { deletedAt: new Date() },
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.DELETE,
        entityType: 'PAYMENT_REQUEST',
        entityId: existing.id,
        projectId,
      });

      res.json({ message: 'Payment request deleted' });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
