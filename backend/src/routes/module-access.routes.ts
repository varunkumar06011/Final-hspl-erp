import { Router, Response, NextFunction } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import {
  AuditAction,
  SocketEvents,
  canManageModuleAccess,
  isInvestorModule,
  isInvestorRole,
  isSuperAdmin,
  normalizeModuleAccess,
  updateModuleAccessSchema,
  type ModuleAccessMap,
  type UpdateModuleAccessInput,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest } from '../middleware/auth';
import { validateMiddleware } from '../middleware/validate';
import { logAudit } from '../services/audit.service';
import { emitToUsers } from '../socket';
import { allowExtraSignIn, listInvestors } from '../services/investor-session.service';

// Module Access page: which modules each user sees. Users are shared by every
// project, so these lists are not project-scoped. Only Admin 1, Admin 2 and
// super admins may read or change them, and they may change anyone's, admins and themselves included.
// Investor logins are the exception: only a super admin sees or changes those.
const router = Router();
router.use(authMiddleware);
router.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const user = req.user!;
  if (!canManageModuleAccess(user.role, user.directPermissions)) {
    res.status(403).json({ error: 'You do not have permission to manage module access' });
    return;
  }
  next();
});

const USER_SELECT = {
  id: true,
  name: true,
  phone: true,
  role: true,
  isActive: true,
  extraPermissions: true,
  moduleAccess: true,
  approvalPopup: true,
} as const;

const superAdmin = (req: AuthenticatedRequest) => isSuperAdmin(req.user!.directPermissions);
const INVESTOR_REFUSED = { error: 'Only a super admin can change an investor login.', code: 'SUPER_ADMIN_ONLY' };

const superAdminOnly = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (superAdmin(req)) next();
  else res.status(403).json(INVESTOR_REFUSED);
};

type AccessRow = Prisma.UserGetPayload<{ select: typeof USER_SELECT }>;

function toDto(u: AccessRow) {
  return {
    id: u.id,
    name: u.name,
    phone: u.phone,
    role: u.role,
    isActive: u.isActive,
    extraPermissions: u.extraPermissions,
    moduleAccess: normalizeModuleAccess(u.moduleAccess),
    approvalPopup: u.approvalPopup,
  };
}

// GET /api/module-access/users — every user with their module overrides
router.get('/users', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const where = superAdmin(req) ? {} : { role: { not: 'INVESTOR' } };
    const users = await prisma.user.findMany({ where, select: USER_SELECT, orderBy: [{ isActive: 'desc' }, { name: 'asc' }] });
    res.json({ data: users.map(toDto) });
  } catch (error) {
    next(error);
  }
});

// PATCH /api/module-access/users — switch modules on/off (or back to default) for one or more users
router.patch(
  '/users',
  validateMiddleware(updateModuleAccessSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const { userIds, changes, replace } = req.body as UpdateModuleAccessInput;
      const targets = await prisma.user.findMany({ where: { id: { in: userIds } }, select: USER_SELECT });
      if (targets.length !== new Set(userIds).size) {
        res.status(404).json({ error: 'One or more users were not found' });
        return;
      }

      if (targets.some((u) => isInvestorRole(u.role)) && !superAdmin(req)) {
        res.status(403).json(INVESTOR_REFUSED);
        return;
      }

      const editable = targets;
      const skipped = 0;

      const updates: { before: ModuleAccessMap; after: ModuleAccessMap; user: AccessRow }[] = [];
      for (const user of editable) {
        const before = normalizeModuleAccess(user.moduleAccess);
        const after: ModuleAccessMap = replace ? {} : { ...before };
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) delete after[key];
          // Modules with vendors, bank accounts or salaries cannot be opened for an investor.
          else if (!isInvestorRole(user.role) || isInvestorModule(key)) after[key] = value;
        }
        updates.push({ before, after, user });
      }

      const saved = await prisma.$transaction(
        updates.map(({ user, after }) =>
          prisma.user.update({
            where: { id: user.id },
            data: { moduleAccess: Object.keys(after).length ? after : Prisma.DbNull },
            select: USER_SELECT,
          }),
        ),
      );

      await Promise.all(
        updates.map(({ user, before, after }) =>
          logAudit({
            userId: req.user!.id,
            action: AuditAction.UPDATE,
            entityType: 'UserModuleAccess',
            entityId: user.id,
            projectId: req.user!.projectId,
            oldValue: { user: user.name, moduleAccess: before },
            newValue: { user: user.name, moduleAccess: after },
          }),
        ),
      );

      // Open sessions of these users refresh their profile and sidebar.
      emitToUsers(saved.map((u) => u.id), SocketEvents.MODULE_ACCESS_CHANGED, {});

      res.json({ data: saved.map(toDto), skipped });
    } catch (error) {
      next(error);
    }
  },
);

// PATCH /api/module-access/approval-popup — switch the approval pop-up on/off for one or more users.
// Not a module: it only decides whether the app shows that user a pop-up for requests waiting on them.
const approvalPopupSchema = z.object({
  body: z.object({ userIds: z.array(z.string().uuid()).min(1).max(500), enabled: z.boolean() }),
});

router.patch(
  '/approval-popup',
  validateMiddleware(approvalPopupSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const { userIds, enabled } = req.body as { userIds: string[]; enabled: boolean };
      const targets = await prisma.user.findMany({ where: { id: { in: userIds } }, select: USER_SELECT });
      if (targets.length !== new Set(userIds).size) {
        res.status(404).json({ error: 'One or more users were not found' });
        return;
      }
      if (targets.some((u) => isInvestorRole(u.role))) {
        res.status(400).json({ error: 'Investors do not approve anything, so they have no approval pop-up.' });
        return;
      }
      const changed = targets.filter((u) => u.approvalPopup !== enabled);
      const saved = await prisma.$transaction(
        changed.map((u) => prisma.user.update({ where: { id: u.id }, data: { approvalPopup: enabled }, select: USER_SELECT })),
      );
      await Promise.all(
        changed.map((u) =>
          logAudit({
            userId: req.user!.id,
            action: AuditAction.UPDATE,
            entityType: 'UserApprovalPopup',
            entityId: u.id,
            projectId: req.user!.projectId,
            oldValue: { user: u.name, approvalPopup: u.approvalPopup },
            newValue: { user: u.name, approvalPopup: enabled },
          }),
        ),
      );
      // Open sessions pick the change up at once.
      emitToUsers(saved.map((u) => u.id), SocketEvents.APPROVAL_POPUP_REFRESH, {});
      res.json({ data: saved.map(toDto) });
    } catch (error) {
      next(error);
    }
  },
);

// GET /api/module-access/investors — investor logins with today's use and their latest sign-ins
router.get('/investors', superAdminOnly, async (_req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    res.json({ data: await listInvestors() });
  } catch (error) {
    next(error);
  }
});

// POST /api/module-access/investors/:id/extra-sign-in — one more sign-in today
router.post('/investors/:id/extra-sign-in', superAdminOnly, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const id = z.string().uuid().safeParse(req.params.id);
    const user = id.success ? await prisma.user.findUnique({ where: { id: id.data }, select: { id: true, name: true, role: true } }) : null;
    if (!user || !isInvestorRole(user.role)) {
      res.status(404).json({ error: 'Investor not found' });
      return;
    }
    await allowExtraSignIn(user.id, req.user!.id);
    await logAudit({
      userId: req.user!.id,
      action: AuditAction.UPDATE,
      entityType: 'InvestorSignIn',
      entityId: user.id,
      projectId: req.user!.projectId,
      newValue: { user: user.name, extraSignInToday: true },
    });
    res.status(201).json({ data: await listInvestors() });
  } catch (error) {
    next(error);
  }
});

export default router;
