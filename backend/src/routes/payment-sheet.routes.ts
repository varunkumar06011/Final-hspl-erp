import { idempotent } from '../middleware/idempotency';
import { assertRequestBillsProcessable, assertVoucherBillsProcessable, BillDuplicateError } from '../services/bill-registry.service';
import { Router, Response, NextFunction } from 'express';
import { Permission, AuditAction, PaymentStatus, POStatus, isAdminRole } from '@hospital-erp/shared';
import { createPaymentSheetSchema, listPaymentSheetsSchema, updatePaymentSheetSchema, upsertPaymentSheetNarrationSchema } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { validateMiddleware } from '../middleware/validate';
import { logAudit } from '../services/audit.service';
import { getStorageService, serveFile } from '../services/storage.service';
import { streamPaymentSheetPdf } from '../services/payment-sheet-pdf.service';
import multer from 'multer';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const router = Router();
router.use(authMiddleware);

// PO statuses that can appear on a payment sheet — any state where the order
// is confirmed and money is legitimately owed (approved or already delivering).
const SHEETABLE_PO_STATUSES: POStatus[] = [POStatus.APPROVED, POStatus.PARTIALLY_DELIVERED, POStatus.DELIVERED];

// Include for list/detail — joins the full PO (with items + vendor) or the
// voucher (with ledger lines) so the printable sheet carries all source
// document details without duplicating them.
const sheetInclude = {
  purchaseOrder: {
    include: {
      vendor: { select: { id: true, name: true, vendorCode: true, phone: true, address: true, contactPersonName: true, contactPersonPhone: true } },
      items: true,
      budgetHead: { select: { id: true, particulars: true } },
      createdByUser: { select: { id: true, name: true } },
    },
  },
  voucher: {
    include: {
      ledgerEntries: {
        include: {
          ledger: { select: { id: true, name: true, group: true } },
          budgetHead: { select: { id: true, particulars: true } },
        },
        orderBy: { createdAt: 'asc' as const },
      },
      createdByUser: { select: { id: true, name: true } },
    },
  },
  createdByUser: { select: { id: true, name: true } },
};

// GET / — list payment sheet entries for a date (defaults to today)
router.get(
  '/',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(listPaymentSheetsSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { date, startDate, endDate, poId, status, page, pageSize } = req.query as Record<string, string | undefined>;
      const pageNum = Number(page) || 1;
      const size = Number(pageSize) || 100;

      const where: Record<string, unknown> = { projectId, deletedAt: null };
      if (poId) where.poId = poId;
      if (status) where.status = status;

      // narrationDate is the calendar day at UTC midnight — the narration
      // column is @db.Date, so local-midnight boundaries would shift the day.
      let narrationDate: Date | null = null;
      if (startDate || endDate) {
        const range: Record<string, Date> = {};
        if (startDate) range.gte = new Date(String(startDate));
        if (endDate) {
          const e = new Date(String(endDate));
          e.setHours(23, 59, 59, 999);
          range.lte = e;
        }
        where.date = range;
      } else if (date) {
        const start = new Date(String(date));
        start.setHours(0, 0, 0, 0);
        const end = new Date(String(date));
        end.setHours(23, 59, 59, 999);
        where.date = { gte: start, lte: end };
        narrationDate = new Date(String(date));
      } else {
        // Default to today
        const now = new Date();
        const start = new Date(now);
        start.setHours(0, 0, 0, 0);
        const end = new Date(now);
        end.setHours(23, 59, 59, 999);
        where.date = { gte: start, lte: end };
        narrationDate = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
      }

      const [data, total, totalsByStatus, narrationRow] = await Promise.all([
        prisma.paymentSheet.findMany({
          where,
          include: sheetInclude,
          orderBy: { createdAt: 'desc' },
          skip: (pageNum - 1) * size,
          take: size,
        }),
        prisma.paymentSheet.count({ where }),
        // Totals must cover the full filtered set, not just the current page
        prisma.paymentSheet.groupBy({
          by: ['status'],
          where,
          _sum: { amount: true },
        }),
        // Day-level narration only applies to single-date queries
        narrationDate
          ? prisma.paymentSheetNarration.findUnique({
              where: { projectId_date: { projectId, date: narrationDate } },
            })
          : Promise.resolve(null),
      ]);

      const totalAmount = totalsByStatus.reduce(
        (sum, g) => (g.status === PaymentStatus.PENDING ? sum : sum + Number(g._sum.amount ?? 0)),
        0,
      );
      const payableAmount = totalsByStatus.reduce(
        (sum, g) => (g.status === PaymentStatus.PENDING ? sum + Number(g._sum.amount ?? 0) : sum),
        0,
      );

      res.json({
        data,
        totalAmount,
        payableAmount,
        grandTotal: totalAmount + payableAmount,
        narration: narrationRow?.narration ?? '',
        pagination: { page: pageNum, pageSize: size, total, totalPages: Math.ceil(total / size) },
      });
    } catch (error) {
      next(error);
    }
  }
);

// GET /pos — list approved POs for the picker (PO-first entry flow)
router.get(
  '/pos',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { search } = req.query as Record<string, string | undefined>;

      const where: Record<string, unknown> = {
        projectId,
        deletedAt: null,
        status: { in: SHEETABLE_PO_STATUSES },
      };
      if (search) {
        where.OR = [
          { poNumber: { contains: String(search), mode: 'insensitive' } },
          { vendor: { name: { contains: String(search), mode: 'insensitive' } } },
        ];
      }

      const pos = await prisma.purchaseOrder.findMany({
        where,
        select: {
          id: true,
          poNumber: true,
          date: true,
          grandTotal: true,
          netPayable: true,
          advanceAmount: true,
          paymentType: true,
          paymentTerms: true,
          notes: true,
          status: true,
          vendor: { select: { id: true, name: true, vendorCode: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });

      res.json({ data: pos });
    } catch (error) {
      next(error);
    }
  }
);

// GET /vouchers — list vouchers for the picker (voucher entry flow).
// With `date` (YYYY-MM-DD) only that day's vouchers are returned; a `search`
// term matches voucher number or description. Ledger lines ride along so the
// client can show the party and pre-fill amount/mode.
router.get(
  '/vouchers',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { search, date } = req.query as Record<string, string | undefined>;

      const where: Record<string, unknown> = {
        projectId,
        deletedAt: null,
        // Same scope as the Vouchers page — only new-style vouchers (which
        // carry ledger entries), not legacy journal vouchers.
        ledgerEntries: { some: {} },
      };
      if (date) {
        const start = new Date(String(date));
        start.setHours(0, 0, 0, 0);
        const end = new Date(String(date));
        end.setHours(23, 59, 59, 999);
        where.date = { gte: start, lte: end };
      }
      if (search) {
        where.OR = [
          { jvNumber: { contains: String(search), mode: 'insensitive' } },
          { description: { contains: String(search), mode: 'insensitive' } },
        ];
      }

      const vouchers = await prisma.journalVoucher.findMany({
        where,
        select: {
          id: true,
          jvNumber: true,
          voucherType: true,
          date: true,
          description: true,
          totalDebit: true,
          totalCredit: true,
          status: true,
          chequeNumber: true,
          ledgerEntries: {
            select: {
              debit: true,
              credit: true,
              ledger: { select: { id: true, name: true, group: true } },
            },
            orderBy: { createdAt: 'asc' },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });

      res.json({ data: vouchers });
    } catch (error) {
      next(error);
    }
  }
);

// GET /money-summary — every rupee that actually went out or came in, from the
// posted bank and cash account transactions (the books, not the sheet entries).
//   direction: PAID | RECEIVED | BOTH (default BOTH)
//   startDate / endDate: YYYY-MM-DD (default today)
// Transfers between our own accounts (contra) are left out: they are not money
// paid or received. A reversal counts against the side it reverses (a cancelled
// payment is negative under Paid), so the totals are net.
const MONEY_OUT_TYPES = ['WITHDRAWAL', 'OUT'];
const MONEY_IN_TYPES = ['DEPOSIT', 'IN'];
const MONEY_ROW_LIMIT = 5000;

router.get(
  '/money-summary',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const q = req.query as Record<string, string | undefined>;
      const direction = q.direction === 'PAID' || q.direction === 'RECEIVED' ? q.direction : 'BOTH';

      const dayStart = (v: string | undefined) => {
        const d = v && !isNaN(Date.parse(v)) ? new Date(v) : new Date();
        d.setHours(0, 0, 0, 0);
        return d;
      };
      const start = dayStart(q.startDate);
      const end = q.endDate && !isNaN(Date.parse(q.endDate)) ? new Date(q.endDate) : new Date(start);
      end.setHours(23, 59, 59, 999);

      // Per side: the types that count, and the reversal that undoes them.
      const sideTypes = {
        PAID: { out: MONEY_OUT_TYPES, reversal: ['REVERSAL_IN'] },
        RECEIVED: { out: MONEY_IN_TYPES, reversal: ['REVERSAL_OUT'] },
      };
      const wantedTypes = (['PAID', 'RECEIVED'] as const)
        .filter((side) => direction === 'BOTH' || direction === side)
        .flatMap((side) => [...sideTypes[side].out, ...sideTypes[side].reversal]);

      const where = { status: 'POSTED', type: { in: wantedTypes }, date: { gte: start, lte: end } };
      const [bank, cash] = await Promise.all([
        prisma.bankTransaction.findMany({
          where: { ...where, bankAccount: { projectId, deletedAt: null } },
          include: { bankAccount: { select: { accountName: true } } },
          orderBy: { date: 'asc' },
          take: MONEY_ROW_LIMIT,
        }),
        prisma.cashTransaction.findMany({
          where: { ...where, cashAccount: { projectId, deletedAt: null } },
          include: { cashAccount: { select: { name: true } } },
          orderBy: { date: 'asc' },
          take: MONEY_ROW_LIMIT,
        }),
      ]);

      const voucherIds = Array.from(
        new Set([...bank, ...cash].map((t) => t.referenceId).filter((id): id is string => !!id)),
      );
      const vouchers = voucherIds.length
        ? await prisma.journalVoucher.findMany({
            where: { id: { in: voucherIds }, projectId },
            select: { id: true, jvNumber: true, description: true },
          })
        : [];
      const voucherById = new Map(vouchers.map((v) => [v.id, v]));

      type Row = {
        id: string; date: Date; direction: 'PAID' | 'RECEIVED'; amount: number; account: string;
        accountKind: 'BANK' | 'CASH'; voucherNumber: string | null; description: string | null; isReversal: boolean;
      };
      const toRow = (t: { id: string; type: string; amount: unknown; date: Date; description: string | null; referenceId: string | null }, account: string, accountKind: 'BANK' | 'CASH'): Row => {
        const isReversal = t.type.startsWith('REVERSAL');
        // REVERSAL_IN undoes money that went out; REVERSAL_OUT undoes money that came in.
        const rowDirection: 'PAID' | 'RECEIVED' = MONEY_OUT_TYPES.includes(t.type) || t.type === 'REVERSAL_IN' ? 'PAID' : 'RECEIVED';
        const v = t.referenceId ? voucherById.get(t.referenceId) : undefined;
        return {
          id: t.id,
          date: t.date,
          direction: rowDirection,
          amount: (isReversal ? -1 : 1) * Number(t.amount),
          account,
          accountKind,
          voucherNumber: v?.jvNumber ?? null,
          description: t.description ?? v?.description ?? null,
          isReversal,
        };
      };
      const rows: Row[] = [
        ...bank.map((t) => toRow(t, t.bankAccount.accountName, 'BANK')),
        ...cash.map((t) => toRow(t, t.cashAccount.name, 'CASH')),
      ].sort((a, b) => a.date.getTime() - b.date.getTime());

      const sum = (side: 'PAID' | 'RECEIVED') => rows.filter((r) => r.direction === side).reduce((n, r) => n + r.amount, 0);
      const paid = direction === 'RECEIVED' ? 0 : sum('PAID');
      const received = direction === 'PAID' ? 0 : sum('RECEIVED');

      res.json({
        data: rows,
        totals: { paid, received, net: received - paid },
        truncated: bank.length >= MONEY_ROW_LIMIT || cash.length >= MONEY_ROW_LIMIT,
      });
    } catch (error) {
      next(error);
    }
  }
);

// GET /pdf — download the day's payment sheet as a branded PDF (must precede /:id)
router.get(
  '/pdf',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { date } = req.query as Record<string, string | undefined>;

      const day = date ? new Date(String(date)) : new Date();
      const start = new Date(day);
      start.setHours(0, 0, 0, 0);
      const end = new Date(day);
      end.setHours(23, 59, 59, 999);

      const [entries, project, narrationRow] = await Promise.all([
        prisma.paymentSheet.findMany({
          where: { projectId, deletedAt: null, date: { gte: start, lte: end } },
          include: {
            ...sheetInclude,
            purchaseOrder: {
              include: {
                ...sheetInclude.purchaseOrder.include,
                project: { select: { name: true, officeAddress: true, hospitalAddress: true, gstNumber: true, panNumber: true, logoUrl: true } },
              },
            },
          },
          orderBy: { createdAt: 'asc' },
        }),
        prisma.project.findUnique({
          where: { id: projectId },
          select: { name: true, officeAddress: true, hospitalAddress: true, gstNumber: true, panNumber: true, logoUrl: true },
        }),
        // Keyed the same way as the list endpoint: the requested YYYY-MM-DD
        // parsed as UTC midnight (the narration column is @db.Date).
        prisma.paymentSheetNarration.findUnique({
          where: {
            projectId_date: {
              projectId,
              date: date
                ? new Date(String(date))
                : new Date(Date.UTC(day.getFullYear(), day.getMonth(), day.getDate())),
            },
          },
        }),
      ]);

      const dateStr = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="payment-sheet-${dateStr}.pdf"`);
      await streamPaymentSheetPdf(res as unknown as NodeJS.WritableStream, day, entries, project, {
        summaryOnly: true,
        narration: narrationRow?.narration ?? '',
      });
    } catch (error) {
      next(error);
    }
  }
);

// PUT /narration — upsert the day-level narration shown on the exported sheet
router.put(
  '/narration',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(upsertPaymentSheetNarrationSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { date, narration } = req.body as { date: string; narration: string };
      const day = new Date(String(date)); // YYYY-MM-DD → UTC midnight (column is @db.Date)

      const row = await prisma.paymentSheetNarration.upsert({
        where: { projectId_date: { projectId, date: day } },
        create: { projectId, date: day, narration, updatedBy: req.user!.id },
        update: { narration, updatedBy: req.user!.id },
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PAYMENT_SHEET_NARRATION',
        entityId: row.id,
        projectId,
        newValue: { date: day.toISOString().slice(0, 10), narration },
      });

      res.json({ narration: row.narration });
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id — single payment sheet entry (with full PO details for printing)
router.get(
  '/:id',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const record = await prisma.paymentSheet.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: sheetInclude,
      });
      if (!record) {
        res.status(404).json({ error: 'Payment sheet entry not found' });
        return;
      }
      res.json(record);
    } catch (error) {
      next(error);
    }
  }
);

// GET /:id/file — serve the attached bill/receipt
router.get(
  '/:id/file',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.paymentSheet.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Payment sheet entry not found' });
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

// GET /:id/pdf — download a single entry's payment sheet PDF
router.get(
  '/:id/pdf',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const entry = await prisma.paymentSheet.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
        include: {
          ...sheetInclude,
          purchaseOrder: {
            include: {
              ...sheetInclude.purchaseOrder.include,
              project: { select: { name: true, officeAddress: true, hospitalAddress: true, gstNumber: true, panNumber: true, logoUrl: true } },
            },
          },
        },
      });
      if (!entry) {
        res.status(404).json({ error: 'Payment sheet entry not found' });
        return;
      }

      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { name: true, officeAddress: true, hospitalAddress: true, gstNumber: true, panNumber: true, logoUrl: true },
      });

      const docLabel = entry.purchaseOrder?.poNumber ?? entry.voucher?.jvNumber ?? 'entry';
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="payment-sheet-${docLabel}-${entry.id.slice(0, 8)}.pdf"`);
      await streamPaymentSheetPdf(res as unknown as NodeJS.WritableStream, new Date(entry.date), [entry], project);
    } catch (error) {
      next(error);
    }
  }
);

// POST / — create a payment sheet entry against a PO (must be approved) or a voucher
router.post(
  '/',
  idempotent,
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  upload.single('file'),
  validateMiddleware(createPaymentSheetSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { poId, voucherId, date, amount, paymentMode, reference, notes, status } = req.body;

      // Validate the source document — exactly one of poId / voucherId is set
      // (enforced by the schema). docLabel feeds the uploaded file's prefix.
      let docLabel: string;
      if (poId) {
        const po = await prisma.purchaseOrder.findFirst({
          where: { id: poId, projectId, deletedAt: null },
        });
        if (!po) {
          res.status(404).json({ error: 'Purchase order not found' });
          return;
        }
        if (!SHEETABLE_PO_STATUSES.includes(po.status as POStatus)) {
          res.status(400).json({ error: 'Only approved, partially delivered, or delivered purchase orders can be added to a payment sheet' });
          return;
        }
        docLabel = po.poNumber;
      } else {
        const voucher = await prisma.journalVoucher.findFirst({
          where: { id: voucherId, projectId, deletedAt: null },
        });
        if (!voucher) {
          res.status(404).json({ error: 'Voucher not found' });
          return;
        }
        docLabel = voucher.jvNumber;
      }

      if (poId) await assertRequestBillsProcessable(prisma, { poId });
      else await assertVoucherBillsProcessable(prisma, [voucherId]);
      // The same payment (document, amount and reference) entered twice.
      if (reference?.trim()) {
        const twin = await prisma.paymentSheet.findFirst({
          where: {
            projectId,
            deletedAt: null,
            ...(poId ? { poId } : { voucherId }),
            amount: Number(amount),
            reference: { equals: reference.trim(), mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (twin) {
          throw new BillDuplicateError(
            'DUPLICATE_BILL',
            { projectId, reference, amount: Number(amount) },
            null,
            `A payment of this amount with reference ${reference} is already on the sheet for ${docLabel}`,
          );
        }
      }

      // Handle file upload (bill / receipt)
      let filePath: string | null = null;
      let fileName: string | null = null;
      let fileMimeType: string | null = null;
      if (req.file) {
        const isImage = req.file.mimetype.startsWith('image/');
        const subPath = isImage ? 'images' : 'documents';
        const prefixedFileName = `payment-sheets/${subPath}/${docLabel}-${req.file.originalname}`;
        const storage = getStorageService();
        const uploadResult = await storage.upload(req.file.buffer, prefixedFileName, req.file.mimetype, 'documents');
        filePath = uploadResult.filePath;
        fileName = req.file.originalname;
        fileMimeType = req.file.mimetype;
      }

      const created = await prisma.paymentSheet.create({
        data: {
          projectId,
          poId: poId ?? null,
          voucherId: voucherId ?? null,
          date: date ? new Date(date) : new Date(),
          amount: Number(amount),
          paymentMode,
          reference: reference ?? null,
          notes: notes ?? null,
          filePath,
          fileName,
          fileMimeType,
          status: status ?? PaymentStatus.PENDING,
          createdBy: req.user!.id,
        },
        include: sheetInclude,
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PAYMENT_SHEET',
        entityId: created.id,
        projectId,
        newValue: { poId: poId ?? null, voucherId: voucherId ?? null, amount: String(amount), paymentMode, date: String(created.date) },
      });

      res.status(201).json(created);
    } catch (error) {
      next(error);
    }
  }
);

// PATCH /:id — edit a register entry. Creators edit their own rows; admins can
// correct any row, including PAID ones (the sheet is a daily register — the
// underlying voucher/payment records are untouched). No approval is required.
router.patch(
  '/:id',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  validateMiddleware(updatePaymentSheetSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.paymentSheet.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Payment sheet entry not found' });
        return;
      }
      if (existing.createdBy !== req.user!.id && !isAdminRole(req.user!.role)) {
        res.status(403).json({ error: 'Only the creator or an admin can edit this entry' });
        return;
      }

      const { poId, voucherId, date, amount, paymentMode, reference, notes, status } = req.body;

      // Relinking the source document clears the other link — exactly one of
      // poId / voucherId stays set. Re-validate whichever target is provided.
      let relink: { poId: string | null; voucherId: string | null } | null = null;
      if (poId && poId !== existing.poId) {
        const po = await prisma.purchaseOrder.findFirst({
          where: { id: poId, projectId, deletedAt: null },
        });
        if (!po) {
          res.status(404).json({ error: 'Purchase order not found' });
          return;
        }
        if (!SHEETABLE_PO_STATUSES.includes(po.status as POStatus)) {
          res.status(400).json({ error: 'Only approved, partially delivered, or delivered purchase orders can be added to a payment sheet' });
          return;
        }
        relink = { poId, voucherId: null };
      } else if (voucherId && voucherId !== existing.voucherId) {
        const voucher = await prisma.journalVoucher.findFirst({
          where: { id: voucherId, projectId, deletedAt: null },
        });
        if (!voucher) {
          res.status(404).json({ error: 'Voucher not found' });
          return;
        }
        relink = { poId: null, voucherId };
      }

      const updated = await prisma.paymentSheet.update({
        where: { id: existing.id },
        data: {
          ...(relink && relink),
          ...(date && { date: new Date(date) }),
          ...(amount !== undefined && { amount: Number(amount) }),
          ...(paymentMode && { paymentMode }),
          ...(reference !== undefined && { reference: reference || null }),
          ...(notes !== undefined && { notes: notes || null }),
          ...(status && { status }),
        },
        include: sheetInclude,
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PAYMENT_SHEET',
        entityId: existing.id,
        projectId,
        oldValue: { amount: String(existing.amount), poId: existing.poId, voucherId: existing.voucherId, status: existing.status },
        newValue: { amount: String(updated.amount), poId: updated.poId, voucherId: updated.voucherId, status: updated.status },
      });

      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// PATCH /:id/approve — creator marks the entry as done (APPROVED)
router.patch(
  '/:id/approve',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.paymentSheet.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Payment sheet entry not found' });
        return;
      }
      if (existing.createdBy !== req.user!.id) {
        res.status(403).json({ error: 'Only the creator can mark this entry as done' });
        return;
      }
      if (existing.status === PaymentStatus.PAID || existing.status === PaymentStatus.APPROVED) {
        res.status(400).json({ error: 'Entry is already marked paid' });
        return;
      }

      const oldValue = { status: existing.status };
      const updated = await prisma.paymentSheet.update({
        where: { id: existing.id },
        data: { status: PaymentStatus.PAID },
        include: sheetInclude,
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.APPROVE,
        entityType: 'PAYMENT_SHEET',
        entityId: existing.id,
        projectId,
        oldValue,
        newValue: { status: PaymentStatus.PAID },
      });

      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
);

// DELETE /:id — soft delete (only by creator, only if not yet approved)
router.delete(
  '/:id',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const existing = await prisma.paymentSheet.findFirst({
        where: { id: req.params.id, projectId, deletedAt: null },
      });
      if (!existing) {
        res.status(404).json({ error: 'Payment sheet entry not found' });
        return;
      }
      if (existing.createdBy !== req.user!.id) {
        res.status(403).json({ error: 'Only the creator can delete this entry' });
        return;
      }
      if (existing.status === PaymentStatus.PAID || existing.status === PaymentStatus.APPROVED) {
        res.status(400).json({ error: 'Cannot delete a paid entry' });
        return;
      }

      await prisma.paymentSheet.update({
        where: { id: existing.id },
        data: { deletedAt: new Date() },
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.DELETE,
        entityType: 'PAYMENT_SHEET',
        entityId: existing.id,
        projectId,
        oldValue: { amount: String(existing.amount), poId: existing.poId },
      });

      res.json({ success: true });
    } catch (error) {
      next(error);
    }
  }
);

export default router;
