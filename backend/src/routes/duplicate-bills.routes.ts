/**
 * Live duplicate check for bill forms, and the finance Duplicate Bill Review section.
 * Reviewing never changes an amount or deletes anything; a duplicate is resolved by releasing it
 * (suspected only), correcting a mistyped bill number, or cancelling / reversing the extra record
 * through its own module.
 */
import { Router, Response, NextFunction } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { AuditAction, Permission, canReviewDuplicateBills, hasPermission } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { validateMiddleware } from '../middleware/validate';
import { logAudit } from '../services/audit.service';
import {
  billFromSource,
  digestFiles,
  ensureVendorRegistered,
  findMatches,
  reasonText,
  registerBill,
  scanExistingBills,
  type BillInput,
} from '../services/bill-registry.service';
import type { BillSourceType } from '../services/bill-rules';
import { describeBill, REPEAT_ATTEMPTS } from '../services/duplicate-attempts.service';

const router = Router();
router.use(authMiddleware);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024, files: 10 } });

const optionalText = z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().max(200).optional());
const optionalId = z.preprocess((v) => (v === '' ? undefined : v), z.string().uuid().optional());
const checkSchema = z.object({
  body: z.object({
    sourceType: z.enum(['VENDOR_INVOICE', 'SITE_BILL', 'VOUCHER']).default('VENDOR_INVOICE'),
    sourceId: optionalId,
    vendorId: optionalId,
    shopName: optionalText,
    billNumber: optionalText,
    billDate: optionalText,
    amount: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().nonnegative().optional()),
    poId: optionalId,
  }),
});

// POST /check — what saving this bill would run into. Writes nothing but the register of older bills.
router.post('/check', upload.array('files'), validateMiddleware(checkSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const user = req.user!;
    const grants = user.directPermissions ?? [];
    const allowed = [Permission.VIEW_FINANCIALS, Permission.VERIFY_INVOICE, Permission.CREATE_MPR].some((p) => hasPermission(user.role, p, grants));
    if (!allowed) {
      res.status(403).json({ error: 'You do not have permission to check bills' });
      return;
    }
    const b = req.body as z.infer<typeof checkSchema>['body'];
    const vendor = b.vendorId ? await prisma.vendor.findFirst({ where: { id: b.vendorId, projectId, deletedAt: null }, select: { name: true, gstNumber: true } }) : null;
    if (vendor) await ensureVendorRegistered(prisma, projectId, b.vendorId!);
    const date = b.billDate ? new Date(b.billDate) : new Date();
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const input: BillInput = {
      projectId,
      sourceType: b.sourceType,
      sourceId: b.sourceId,
      vendorId: vendor ? b.vendorId : null,
      vendorName: vendor?.name ?? b.shopName,
      gstin: vendor?.gstNumber,
      billNumber: b.billNumber,
      billDate: Number.isNaN(date.getTime()) ? new Date() : date,
      amount: b.amount ?? 0,
      poId: b.poId,
      ...(await digestFiles(files)),
    };
    const matches = await findMatches(prisma, input);
    const level = matches[0]?.level ?? 'NONE';
    res.json({
      level,
      matches: await Promise.all(matches.slice(0, 3).map(async (m) => ({ level: m.level, reason: reasonText(m.codes), existing: await describeBill(m.identity, user) }))),
    });
  } catch (error) {
    next(error);
  }
});

// Everything below is for finance reviewers.
router.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (canReviewDuplicateBills(req.user!.role, req.user!.directPermissions)) {
    next();
    return;
  }
  res.status(403).json({ error: 'Only finance reviewers can review duplicate bills' });
});

const listSchema = z.object({ query: z.object({ status: z.enum(['REVIEW', 'CONFIRMED', 'RELEASED']).default('REVIEW') }) });

router.get('/', validateMiddleware(listSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const { status } = req.query as { status: string };
    const [rows, held] = await Promise.all([
      prisma.billIdentity.findMany({ where: { projectId, status }, orderBy: { updatedAt: 'desc' }, take: 200 }),
      prisma.billIdentity.groupBy({ by: ['status'], where: { projectId, status: { not: 'CLEAR' } }, _count: true, _sum: { amount: true } }),
    ]);
    const matches = await prisma.billIdentity.findMany({ where: { id: { in: rows.map((r) => r.matchIdentityId).filter((x): x is string => !!x) } } });
    const byId = new Map(matches.map((m) => [m.id, m]));
    const userIds = [...new Set(rows.flatMap((r) => [r.createdBy, r.reviewedBy]).filter((x): x is string => !!x))];
    const users = new Map((await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
    const data = await Promise.all(
      rows.map(async (r) => {
        const match = r.matchIdentityId ? byId.get(r.matchIdentityId) : undefined;
        return {
          id: r.id,
          status: r.status,
          reason: r.reason,
          bill: await describeBill(r, req.user!),
          match: match ? await describeBill(match, req.user!) : null,
          createdBy: r.createdBy ? users.get(r.createdBy) : null,
          reviewedBy: r.reviewedBy ? users.get(r.reviewedBy) : null,
          reviewedAt: r.reviewedAt,
          justification: r.justification,
        };
      }),
    );
    const summary = Object.fromEntries(held.map((h) => [h.status, { count: h._count, amount: Number(h._sum.amount ?? 0) }]));
    res.json({
      data,
      summary,
      // Money already paid out on records that are confirmed copies.
      paidExposure: status === 'CONFIRMED' ? Math.round(data.reduce((s, d) => s + d.bill.paidAmount, 0) * 100) / 100 : undefined,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/attempts', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const week = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const [attempts, repeats] = await Promise.all([
      prisma.duplicateAttempt.findMany({ where: { projectId }, orderBy: { createdAt: 'desc' }, take: 200 }),
      prisma.duplicateAttempt.groupBy({ by: ['userId'], where: { projectId, createdAt: { gte: week }, action: { not: 'HELD_FOR_REVIEW' } }, _count: true }),
    ]);
    const users = new Map(
      (await prisma.user.findMany({ where: { id: { in: [...new Set(attempts.map((a) => a.userId))] } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]),
    );
    const repeat = new Set(repeats.filter((r) => r._count >= REPEAT_ATTEMPTS).map((r) => r.userId));
    res.json({ data: attempts.map((a) => ({ ...a, amount: a.amount == null ? null : Number(a.amount), userName: users.get(a.userId), repeated: repeat.has(a.userId) })) });
  } catch (error) {
    next(error);
  }
});

router.post('/scan', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const added = await scanExistingBills(projectId, { readFiles: true });
    const found = await prisma.billIdentity.groupBy({ by: ['status'], where: { projectId, status: { in: ['REVIEW', 'CONFIRMED'] } }, _count: true });
    res.json({ added, found: Object.fromEntries(found.map((f) => [f.status, f._count])) });
  } catch (error) {
    next(error);
  }
});

const justification = z.string().trim().min(10, 'Write at least 10 characters explaining the decision').max(1000);
const decisionSchema = z.object({ params: z.object({ id: z.string().uuid() }), body: z.object({ justification }) });
const correctSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: z.object({ billNumber: z.string().trim().min(1).max(50), billDate: z.string().optional(), justification }),
});

async function findRow(req: AuthenticatedRequest, res: Response) {
  const row = await prisma.billIdentity.findFirst({ where: { id: req.params.id, projectId: requireProjectId(req) } });
  if (!row) res.status(404).json({ error: 'Bill not found' });
  return row;
}

const audit = (req: AuthenticatedRequest, row: { id: string; projectId: string }, newValue: Record<string, unknown>) =>
  logAudit({ userId: req.user!.id, action: AuditAction.UPDATE, entityType: 'DUPLICATE_BILL', entityId: row.id, projectId: row.projectId, newValue });

// POST /:id/release — a suspected duplicate turns out to be a real, separate bill.
router.post('/:id/release', validateMiddleware(decisionSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const row = await findRow(req, res);
    if (!row) return;
    if (row.status !== 'REVIEW') {
      res.status(409).json({ error: row.status === 'CONFIRMED' ? 'A confirmed duplicate cannot be released. Cancel or correct the record instead.' : 'This bill is not waiting for review' });
      return;
    }
    const done = await prisma.billIdentity.updateMany({
      where: { id: row.id, status: 'REVIEW' },
      data: { status: 'RELEASED', reviewedBy: req.user!.id, reviewedAt: new Date(), justification: req.body.justification },
    });
    if (done.count !== 1) {
      res.status(409).json({ error: 'Someone else already decided this bill' });
      return;
    }
    await audit(req, row, { decision: 'RELEASED', reference: row.reference, justification: req.body.justification });
    res.json({ message: 'Released' });
  } catch (error) {
    next(error);
  }
});

// POST /:id/confirm — the reviewer confirms it is a duplicate. It stays blocked.
router.post('/:id/confirm', validateMiddleware(decisionSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const row = await findRow(req, res);
    if (!row) return;
    if (row.status !== 'REVIEW') {
      res.status(409).json({ error: 'This bill is not waiting for review' });
      return;
    }
    await prisma.billIdentity.update({
      where: { id: row.id },
      data: { status: 'CONFIRMED', identityKey: null, reviewedBy: req.user!.id, reviewedAt: new Date(), justification: req.body.justification },
    });
    await audit(req, row, { decision: 'CONFIRMED', reference: row.reference, justification: req.body.justification });
    res.json({ message: 'Confirmed as duplicate' });
  } catch (error) {
    next(error);
  }
});

// POST /:id/correct — the bill number or date was typed wrongly. Amounts are not touched.
router.post('/:id/correct', validateMiddleware(correctSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const row = await findRow(req, res);
    if (!row) return;
    const billDate = req.body.billDate ? new Date(req.body.billDate) : null;
    if (billDate && (Number.isNaN(billDate.getTime()) || billDate > new Date())) {
      res.status(400).json({ error: 'Enter a valid bill date that is not in the future' });
      return;
    }
    const result = await prisma.$transaction(async (tx) => {
      if (row.sourceType === 'VENDOR_INVOICE') {
        await tx.vendorInvoice.update({ where: { id: row.sourceId }, data: { invoiceNumber: req.body.billNumber, ...(billDate ? { date: billDate } : {}) } });
      }
      const input = await billFromSource(tx, row.sourceType as BillSourceType, row.sourceId, { billNumber: req.body.billNumber });
      if (!input) return null;
      // The correction must not itself create a confirmed duplicate.
      return registerBill(tx, { ...input, sourceId: row.sourceId, textHashes: row.textHashes }, { mode: 'new', requestReview: true });
    });
    await audit(req, row, { decision: 'CORRECTED', reference: row.reference, from: row.billNumber, to: req.body.billNumber, justification: req.body.justification });
    res.json({ message: 'Corrected', status: result?.identity.status ?? 'CLEAR' });
  } catch (error) {
    next(error);
  }
});

export default router;
