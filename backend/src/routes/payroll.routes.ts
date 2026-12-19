// GET /api/payroll?month=YYYY-MM. Admins and the Accountant, hospital project only.
import { Router, Response, NextFunction } from 'express';
import { PAYROLL_PROJECT_CODE, canViewPayroll } from '@hospital-erp/shared';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { getProjectCode } from '../services/project.service';
import { getPayroll } from '../services/payroll.service';

const router = Router();
router.use(authMiddleware);

router.get('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    if (!canViewPayroll(req.user!.role, req.user!.extraPermissions)) {
      res.status(403).json({ error: 'Only Admins and the Accountant can see payroll' });
      return;
    }
    const projectId = requireProjectId(req);
    if ((await getProjectCode(projectId)) !== PAYROLL_PROJECT_CODE) {
      res.status(403).json({ error: 'Payroll is only for the hospital project' });
      return;
    }
    const month = String(req.query.month ?? '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      res.status(400).json({ error: 'Month must look like 2026-12' });
      return;
    }
    res.json(await getPayroll(projectId, month));
  } catch (error) {
    next(error);
  }
});

export default router;
