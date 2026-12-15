import { Router, Response, NextFunction } from 'express';
import { Permission, isModuleSwitchedOff } from '@hospital-erp/shared';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { findUnpaidPos, STAGE_SLA_DAYS, UnpaidStage } from '../services/unpaid-po.service';

const router = Router();
router.use(authMiddleware);

const STAGES: UnpaidStage[] = ['PO_APPROVAL', 'NOT_REQUESTED', 'INVOICE_NO_REQUEST', 'PAYMENT_APPROVAL', 'AWAITING_PAYMENT', 'PARTIALLY_PAID'];

// GET /unpaid-pos: POs not paid in full (or with no payment recorded), earliest first,
// with the stage each one is stuck in. Filters: vendorId, stage, overdueOnly=true, search.
// Read-only, scoped to the caller's project.
router.get(
  '/',
  rbacMiddleware(Permission.VIEW_FINANCIALS),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const user = req.user!;
      if (isModuleSwitchedOff({ role: user.role, extraPermissions: user.directPermissions, moduleAccess: user.moduleAccess }, 'unpaidPos')) {
        res.status(403).json({ error: 'Unpaid POs report is switched off for you', code: 'MODULE_DISABLED' });
        return;
      }
      const { vendorId, stage, overdueOnly, search } = req.query as Record<string, string | undefined>;
      const items = await findUnpaidPos(requireProjectId(req), {
        vendorId: vendorId || undefined,
        stage: STAGES.includes(stage as UnpaidStage) ? (stage as UnpaidStage) : undefined,
        overdueOnly: overdueOnly === 'true',
        search: search || undefined,
      });
      const byStage: Record<string, { count: number; balance: number }> = {};
      for (const i of items) {
        const s = (byStage[i.stage] ??= { count: 0, balance: 0 });
        s.count += 1;
        s.balance = Math.round((s.balance + i.balance) * 100) / 100;
      }
      res.json({
        slaDays: STAGE_SLA_DAYS,
        total: items.length,
        overdue: items.filter((i) => i.overdue).length,
        totalBalance: Math.round(items.reduce((a, i) => a + i.balance, 0) * 100) / 100,
        byStage,
        items,
      });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
