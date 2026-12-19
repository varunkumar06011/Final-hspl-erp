// GET /api/payroll?month=YYYY-MM, and advances typed by hand. Admins and the
// Accountant, hospital project only.
import { Router, Response, NextFunction } from 'express';
import { AuditAction, PAYROLL_ADVANCE_ENTITY, PAYROLL_PROJECT_CODE, PAYROLL_SKIP_ENTITY, canViewPayroll } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { logAudit } from '../services/audit.service';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { getProjectCode } from '../services/project.service';
import { getPayroll } from '../services/payroll.service';

const router = Router();
router.use(authMiddleware);
router.use(async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    if (!canViewPayroll(req.user!.role, req.user!.extraPermissions)) {
      res.status(403).json({ error: 'Only Admins and the Accountant can see payroll' });
      return;
    }
    if ((await getProjectCode(requireProjectId(req))) !== PAYROLL_PROJECT_CODE) {
      res.status(403).json({ error: 'Payroll is only for the hospital project' });
      return;
    }
    next();
  } catch (error) {
    next(error);
  }
});

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

router.get('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const month = String(req.query.month ?? '');
    if (!MONTH.test(month)) {
      res.status(400).json({ error: 'Month must look like 2026-12' });
      return;
    }
    res.json(await getPayroll(projectId, month));
  } catch (error) {
    next(error);
  }
});

// POST /advances: an advance given without a PO.
router.post('/advances', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const { staffId, month, amount, note } = req.body as Record<string, unknown>;
    const value = Math.round(Number(amount) * 100) / 100;
    if (typeof staffId !== 'string' || typeof month !== 'string' || !MONTH.test(month) || !(value > 0)) {
      res.status(400).json({ error: 'Choose the person and enter an amount above zero' });
      return;
    }
    const row = (await getPayroll(projectId, month)).data.find((r) => r.id === staffId);
    if (!row) {
      res.status(404).json({ error: 'This person is not on payroll' });
      return;
    }
    const left = Math.max(0, row.balance - row.inProcess);
    if (value > left) {
      res.status(400).json({ error: `Only ${left} is left of this salary` });
      return;
    }
    await logAudit({
      userId: req.user!.id,
      action: AuditAction.CREATE,
      entityType: PAYROLL_ADVANCE_ENTITY,
      entityId: staffId,
      projectId,
      newValue: { month, amount: value, note: String(note ?? '').trim().slice(0, 200) },
    });
    res.status(201).json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// DELETE /advances/:id: a wrong entry. The record stays; a second one cancels it.
router.delete('/advances/:id', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const advance = await prisma.auditLog.findFirst({
      where: { id: req.params.id, projectId, entityType: PAYROLL_ADVANCE_ENTITY, action: AuditAction.CREATE },
    });
    if (!advance) {
      res.status(404).json({ error: 'Advance not found' });
      return;
    }
    await logAudit({
      userId: req.user!.id,
      action: AuditAction.DELETE,
      entityType: PAYROLL_ADVANCE_ENTITY,
      entityId: advance.entityId,
      projectId,
      oldValue: { advanceId: advance.id },
    });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// PUT /requests/:id/counted: leave a request out of Payroll, or put it back.
router.put('/requests/:id/counted', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const { counted } = req.body as { counted?: unknown };
    if (typeof counted !== 'boolean') {
      res.status(400).json({ error: 'Say whether it is counted' });
      return;
    }
    const request = await prisma.materialPurchaseRequest.findFirst({
      where: { id: req.params.id, projectId },
      select: { id: true },
    });
    if (!request) {
      res.status(404).json({ error: 'Request not found' });
      return;
    }
    await logAudit({
      userId: req.user!.id,
      action: AuditAction.UPDATE,
      entityType: PAYROLL_SKIP_ENTITY,
      entityId: request.id,
      projectId,
      newValue: { skipped: !counted },
    });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

export default router;
