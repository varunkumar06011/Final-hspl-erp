import { Router, Response, NextFunction } from 'express';
import multer from 'multer';
import { Permission, isAdminRole, createSiteBillSchema, updateSiteBillSchema, listSiteBillsSchema, generateSiteBillPoSchema, setSiteBillBudgetHeadSchema } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { validateMiddleware } from '../middleware/validate';
import { generateProjectSequenceNumber } from '../services/sequence.service';
import * as approvalService from '../services/approval.service';
import { getStorageService } from '../services/storage.service';
import { attachSiteBillProof, reservedNumberForProof, skipReservedRequestNumber } from '../services/proof.service';
import { checkSiteBillDuplicate } from '../services/duplicate.service';
import {
  SiteBillError,
  cancelSiteBill,
  createSiteBill,
  updateSiteBill,
  generateSiteBillPo,
  listSiteBills,
  priceSiteBill,
  setSiteBillBudgetHead,
} from '../services/site-bill.service';
import { idempotent } from '../middleware/idempotency';
import { billFromSource, crossCheckDocument, digestFiles, precheckBill, type BillInput } from '../services/bill-registry.service';

/**
 * Site bills (≤ ₹5,000, paid at site, reimbursed). The bill photo is served by
 * GET /material-purchase-requests/:id/receipt, since every bill is a material request.
 */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });
const allowedBillFileTypes = ['application/pdf', 'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff', 'image/heic', 'image/heif'];

const router = Router();
router.use(authMiddleware);

function sendError(res: Response, next: NextFunction, error: unknown) {
  if (error instanceof SiteBillError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  next(error);
}

// GET / — bills, newest first. filter=open (not in a PO yet) | in_po | all
router.get(
  '/',
  rbacMiddleware(Permission.VIEW_MPR),
  validateMiddleware(listSiteBillsSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const q = req.query as Record<string, unknown>;
      res.json(
        await listSiteBills(projectId, {
          filter: (q.filter as 'open' | 'in_po' | 'all' | undefined) ?? 'all',
          dateFrom: q.dateFrom as Date | undefined,
          dateTo: q.dateTo as Date | undefined,
          paymentMode: q.paymentMode as string | undefined,
          search: q.search as string | undefined,
        }),
      );
    } catch (error) {
      next(error);
    }
  },
);

const MAX_BILL_FILES = 10;

// POST / — record one bill (multipart: fields + bill photos/PDFs, optional: `files` for
// several, or a single `file`)
router.post(
  '/',
  idempotent,
  rbacMiddleware(Permission.CREATE_MPR),
  upload.fields([{ name: 'file', maxCount: 1 }, { name: 'files', maxCount: MAX_BILL_FILES }]),
  validateMiddleware(createSiteBillSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const sent = req.files as Record<string, Express.Multer.File[]> | undefined;
      const uploads = [...(sent?.file ?? []), ...(sent?.files ?? [])];
      if (uploads.length > MAX_BILL_FILES) {
        res.status(400).json({ error: `At most ${MAX_BILL_FILES} files can be attached to a bill` });
        return;
      }
      if (uploads.some((f) => !allowedBillFileTypes.includes(f.mimetype))) {
        res.status(400).json({ error: 'The bill must be a PDF or an image' });
        return;
      }
      // Check the amount before the number is taken and the file stored.
      const { total } = priceSiteBill(req.body.items);

      const paidById: string | null = req.body.paidById ?? null;
      if (paidById) {
        const payer = await prisma.user.findFirst({ where: { id: paidById, isActive: true }, select: { id: true } });
        if (!payer) {
          res.status(400).json({ error: 'The person who paid was not found' });
          return;
        }
      }

      // Duplicate check before anything is stored.
      const requestReview = req.header('x-duplicate-review') === 'request';
      const facts: BillInput = {
        projectId,
        sourceType: 'SITE_BILL',
        vendorName: req.body.shopName,
        billNumber: req.body.billNumber ?? null,
        billDate: req.body.billDate,
        amount: total,
        ...(await digestFiles(uploads)),
        createdBy: req.user!.id,
      };
      await precheckBill(facts, requestReview);

      // A proof number issued from the form already holds the bill's request number.
      let mprNumber = (await reservedNumberForProof(projectId, req.header('x-proof-number'))) ?? '';
      if (mprNumber && (await prisma.materialPurchaseRequest.count({ where: { projectId, mprNumber } })) > 0) mprNumber = '';
      if (!mprNumber) mprNumber = await skipReservedRequestNumber(projectId, await generateProjectSequenceNumber('materialPurchaseRequest', 'mprNumber', 'MPR', 3, projectId));
      // The first file is the bill's main file (receiptFile*), the rest are attachments.
      const stored: { filePath: string; fileName: string; mimeType: string }[] = [];
      for (const [idx, f] of uploads.entries()) {
        const subPath = f.mimetype.startsWith('image/') ? 'images' : 'documents';
        const uploaded = await getStorageService().upload(
          f.buffer,
          `site-bills/${subPath}/${mprNumber}-${idx + 1}-${f.originalname}`,
          f.mimetype,
          'documents',
        );
        stored.push({ filePath: uploaded.filePath, fileName: f.originalname, mimeType: f.mimetype });
      }
      const [file = null, ...extraFiles] = stored;

      const bill = await createSiteBill({
        projectId,
        userId: req.user!.id,
        billDate: req.body.billDate,
        shopName: req.body.shopName,
        paymentMode: req.body.paymentMode,
        description: req.body.description,
        voucherNumber: req.body.voucherNumber,
        paidById,
        items: req.body.items,
        file,
        extraFiles,
        budgetHeadId: req.body.budgetHeadId ?? null,
        mprNumber,
        bill: { facts, requestReview },
      });
      if (uploads[0]) void crossCheckDocument('SITE_BILL', bill.id, uploads[0]);
      // Proof number: the one the supervisor wrote on the bill (or a fresh one), and the same-shop check.
      const proofNumber = await attachSiteBillProof(projectId, req.user!.id, bill, req.header('x-proof-number'));
      await checkSiteBillDuplicate(bill, req.user!.id);
      res.status(201).json({ ...bill, proofNumber });
    } catch (error) {
      sendError(res, next, error);
    }
  },
);

// PUT /:id — edit a bill that is not in a PO; it goes back to the heads for approval
router.put(
  '/:id',
  rbacMiddleware(Permission.CREATE_MPR),
  upload.fields([{ name: 'files', maxCount: MAX_BILL_FILES }]),
  validateMiddleware(updateSiteBillSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const sent = req.files as Record<string, Express.Multer.File[]> | undefined;
      const uploads = sent?.files ?? [];
      if (uploads.some((f) => !allowedBillFileTypes.includes(f.mimetype))) {
        res.status(400).json({ error: 'The bill must be a PDF or an image' });
        return;
      }
      const { total } = priceSiteBill(req.body.items);
      const requestReview = req.header('x-duplicate-review') === 'request';
      const known = await prisma.billIdentity.findFirst({ where: { sourceType: 'SITE_BILL', sourceId: req.params.id, projectId } });
      const current = await billFromSource(prisma, 'SITE_BILL', req.params.id, { billNumber: req.body.billNumber ?? known?.billNumber });
      let facts: BillInput | null = null;
      if (current && current.projectId === projectId) {
        const added = await digestFiles(uploads);
        facts = {
          ...current,
          vendorName: req.body.shopName,
          billDate: req.body.billDate,
          amount: total,
          poId: null,
          fileHashes: [...(current.fileHashes ?? []), ...added.fileHashes],
          textHashes: [...(known?.textHashes ?? []), ...added.textHashes],
        };
        await precheckBill(facts, requestReview || known?.status === 'RELEASED');
      }
      const newFiles: { filePath: string; fileName: string; mimeType: string }[] = [];
      for (const [idx, f] of uploads.entries()) {
        const subPath = f.mimetype.startsWith('image/') ? 'images' : 'documents';
        const uploaded = await getStorageService().upload(
          f.buffer,
          `site-bills/${subPath}/${req.params.id}-edit${Date.now()}-${idx + 1}-${f.originalname}`,
          f.mimetype,
          'documents',
        );
        newFiles.push({ filePath: uploaded.filePath, fileName: f.originalname, mimeType: f.mimetype });
      }
      const bill = await updateSiteBill({
        projectId,
        userId: req.user!.id,
        billId: req.params.id,
        billDate: req.body.billDate,
        shopName: req.body.shopName,
        paymentMode: req.body.paymentMode,
        description: req.body.description,
        voucherNumber: req.body.voucherNumber,
        paidById: req.body.paidById ?? null,
        budgetHeadId: req.body.budgetHeadId ?? null,
        items: req.body.items,
        newFiles,
        ...(facts ? { bill: { facts, requestReview } } : {}),
        byAdmin: isAdminRole(req.user!.role) || approvalService.canOverride(req.user!),
      });
      res.json(bill);
    } catch (error) {
      sendError(res, next, error);
    }
  },
);

// POST /:id/budget-head — set or clear the budget head of a bill that is not in a PO yet
router.post(
  '/:id/budget-head',
  rbacMiddleware(Permission.CREATE_MPR),
  validateMiddleware(setSiteBillBudgetHeadSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      await setSiteBillBudgetHead(projectId, req.params.id, req.user!.id, req.body.budgetHeadId);
      res.json({ ok: true });
    } catch (error) {
      sendError(res, next, error);
    }
  },
);

// POST /generate-po —one PO for the selected bills, sent straight for approval
router.post(
  '/generate-po',
  idempotent,
  rbacMiddleware(Permission.CREATE_MPR),
  validateMiddleware(generateSiteBillPoSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const po = await generateSiteBillPo({
        projectId,
        userId: req.user!.id,
        billIds: req.body.billIds,
        paymentType: req.body.paymentType,
        reimburseTo: req.body.reimburseTo,
        budgetHeadId: req.body.budgetHeadId,
        notes: req.body.notes,
      });
      res.status(201).json({ id: po.id, poNumber: po.poNumber });
    } catch (error) {
      sendError(res, next, error);
    }
  },
);

// DELETE /:id — cancel a bill that is not in a live PO
router.delete(
  '/:id',
  rbacMiddleware(Permission.CREATE_MPR),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      await cancelSiteBill(projectId, req.params.id, req.user!.id);
      res.json({ success: true });
    } catch (error) {
      sendError(res, next, error);
    }
  },
);

export default router;
