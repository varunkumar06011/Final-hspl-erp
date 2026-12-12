import { Router, Response, NextFunction } from 'express';
import {
  Permission,
  canVerifyBankAccount,
  canViewBankNumbers,
  createVendorBankAccountSchema,
  maskAccountNumber,
  updateVendorBankAccountSchema,
  verifyVendorBankAccountSchema,
} from '@hospital-erp/shared';
import { Prisma, VendorBankAccount } from '@prisma/client';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { validateMiddleware } from '../middleware/validate';
import {
  addAccount,
  lockVendor,
  recordBankChanges,
  removeAccount,
  updateAccount,
  verifyAccount,
} from '../services/vendor-bank.service';

/**
 * A vendor's bank accounts (several per vendor, one primary). Mounted under /vendors:
 *   GET    /vendors/:id/bank-accounts            (?masked=true for read-only listings)
 *   POST   /vendors/:id/bank-accounts
 *   PATCH  /vendors/:id/bank-accounts/:accountId
 *   DELETE /vendors/:id/bank-accounts/:accountId
 *   POST   /vendors/:id/bank-accounts/:accountId/verify   (heads / admins)
 */
const router = Router();

async function findVendor(projectId: string, vendorId: string) {
  return prisma.vendor.findFirst({ where: { id: vendorId, projectId, deletedAt: null }, select: { id: true } });
}

function present(a: VendorBankAccount, full: boolean) {
  return full ? a : { ...a, accountNumber: maskAccountNumber(a.accountNumber) };
}

/** Runs one account write in a transaction on a vendor of this project, then audits it. */
async function write<T extends { account?: VendorBankAccount; change?: unknown }>(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
  status: number,
  run: (tx: Prisma.TransactionClient, vendorId: string) => Promise<T>,
) {
  try {
    const projectId = requireProjectId(req);
    const vendorId = req.params.id;
    if (!(await findVendor(projectId, vendorId))) {
      res.status(404).json({ error: 'Vendor not found' });
      return;
    }
    const result = await prisma.$transaction(async (tx) => {
      await lockVendor(tx, vendorId);
      return run(tx, vendorId);
    });
    const change = result.change as Parameters<typeof recordBankChanges>[3][number] | null | undefined;
    if (change) await recordBankChanges(projectId, vendorId, req.user!.id, [change]);
    res.status(status).json(
      result.account
        ? present(result.account, canViewBankNumbers(req.user!.role, req.user!.extraPermissions))
        : { message: 'Bank account removed' },
    );
  } catch (error) {
    next(error);
  }
}

router.get(
  '/:id/bank-accounts',
  authMiddleware,
  rbacMiddleware(Permission.VIEW_VENDORS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      if (!(await findVendor(projectId, req.params.id))) {
        res.status(404).json({ error: 'Vendor not found' });
        return;
      }
      const accounts = await prisma.vendorBankAccount.findMany({
        where: { vendorId: req.params.id, deletedAt: null },
        orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
      });
      const full = req.query?.masked !== 'true' && canViewBankNumbers(req.user!.role, req.user!.extraPermissions);
      res.json(accounts.map((a) => present(a, full)));
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/:id/bank-accounts',
  authMiddleware,
  rbacMiddleware(Permission.CREATE_VENDOR),
  validateMiddleware(createVendorBankAccountSchema),
  (req: AuthenticatedRequest, res: Response, next: NextFunction) =>
    write(req, res, next, 201, (tx, vendorId) => addAccount(tx, vendorId, req.body, req.user!)),
);

router.patch(
  '/:id/bank-accounts/:accountId',
  authMiddleware,
  rbacMiddleware(Permission.CREATE_VENDOR),
  validateMiddleware(updateVendorBankAccountSchema),
  (req: AuthenticatedRequest, res: Response, next: NextFunction) =>
    write(req, res, next, 200, (tx, vendorId) => updateAccount(tx, vendorId, req.params.accountId, req.body, req.user!)),
);

router.delete(
  '/:id/bank-accounts/:accountId',
  authMiddleware,
  rbacMiddleware(Permission.CREATE_VENDOR),
  (req: AuthenticatedRequest, res: Response, next: NextFunction) =>
    write(req, res, next, 200, async (tx, vendorId) => ({
      account: undefined,
      change: await removeAccount(tx, vendorId, req.params.accountId, req.user!),
    })),
);

router.post(
  '/:id/bank-accounts/:accountId/verify',
  authMiddleware,
  rbacMiddleware(Permission.VIEW_VENDORS),
  validateMiddleware(verifyVendorBankAccountSchema),
  (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!canVerifyBankAccount(req.user!.role, req.user!.extraPermissions)) {
      res.status(403).json({ error: 'Only a Project Head, Head of Construction or Admin can approve bank details' });
      return;
    }
    return write(req, res, next, 200, (tx, vendorId) =>
      verifyAccount(tx, vendorId, req.params.accountId, req.body.approve, req.body.updatedAt, req.user!),
    );
  },
);

export default router;
