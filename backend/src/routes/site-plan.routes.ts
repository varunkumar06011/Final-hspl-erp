// /api/site-plan: the road-to-opening plan. Viewing needs LOG_SITE_WORK; import, go-live and the baseline are admin only;
// heads may correct an item's status. Every query is scoped to the signed-in project.
import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { Permission, canAdminSitePlan, isPlanHead } from '@hospital-erp/shared';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { listWarnings, refreshWarnings } from '../services/site-plan-warnings.service';
import {
  activityDetail,
  correctActivity,
  goLiveList,
  importPlan,
  loadPlan,
  planOverview,
  previewImport,
  resetBaseline,
  startTracking,
} from '../services/site-plan.service';

const router = Router();
router.use(authMiddleware);
router.use(rbacMiddleware(Permission.LOG_SITE_WORK));

type Handler = (req: AuthenticatedRequest, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  fn(req, res).catch(next);
};

function adminOnly(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user || !canAdminSitePlan(req.user.role, req.user.extraPermissions)) {
    res.status(403).json({ error: 'Only an admin can do this.' });
    return;
  }
  next();
}
function headOnly(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user || !isPlanHead(req.user.role, req.user.extraPermissions)) {
    res.status(403).json({ error: 'Only a head or an admin can change this.' });
    return;
  }
  next();
}

router.get(
  '/warnings',
  wrap(async (req, res) => {
    res.json({ data: await listWarnings(requireProjectId(req), req.user!.role, req.user!.extraPermissions) });
  }),
);

router.get(
  '/overview',
  wrap(async (req, res) => {
    res.json({ data: await planOverview(requireProjectId(req)) });
  }),
);

// Every item in one go (775 short rows): the screen filters tabs, floors and departments on the phone.
router.get(
  '/activities',
  wrap(async (req, res) => {
    const loaded = await loadPlan(requireProjectId(req));
    if (!loaded) {
      res.json({ data: [] });
      return;
    }
    res.json({
      data: loaded.activities.map((a) => ({
        key: a.key, code: a.code, name: a.name, department: a.department, floor: a.floor, area: a.area, kind: a.kind, isRecord: a.isRecord, status: a.status,
        durationDays: a.durationDays, remainingDays: a.remainingDays, percent: a.percent, actualStart: a.actualStart, actualFinish: a.actualFinish,
        plannedStart: a.plannedStart, plannedFinish: a.plannedFinish, forecastStart: a.forecastStart, forecastFinish: a.forecastFinish,
        latestFinish: a.latestFinish, floatDays: a.floatDays, critical: a.critical, confirmOnSite: a.confirmOnSite, isOpening: a.isOpening, block: a.block, category: a.category,
      })),
    });
  }),
);

router.get(
  '/activities/:key',
  wrap(async (req, res) => {
    res.json({ data: await activityDetail(requireProjectId(req), String(req.params.key)) });
  }),
);

const correctionSchema = z.object({
  status: z.enum(['NOT_STARTED', 'IN_PROGRESS', 'DONE']).optional(),
  actualStart: z.string().nullable().optional(),
  actualFinish: z.string().nullable().optional(),
  remainingDays: z.number().int().nullable().optional(),
  percent: z.number().int().nullable().optional(),
  note: z.string().max(300).nullable().optional(),
});
router.patch(
  '/activities/:key',
  headOnly,
  wrap(async (req, res) => {
    const { note, ...input } = correctionSchema.parse(req.body);
    const projectId = requireProjectId(req);
    const row = await correctActivity(projectId, req.user!.id, String(req.params.key), input, { note });
    await refreshWarnings(projectId).catch(() => undefined);
    res.json({ data: row });
  }),
);

// ── Import (admin) ──
const importSchema = z.object({ plan: z.unknown() });
router.post(
  '/import/preview',
  adminOnly,
  wrap(async (req, res) => {
    const { plan } = importSchema.parse(req.body);
    res.json({ data: await previewImport(requireProjectId(req), plan) });
  }),
);
router.post(
  '/import',
  adminOnly,
  wrap(async (req, res) => {
    const { plan } = importSchema.parse(req.body);
    const projectId = requireProjectId(req);
    const out = await importPlan(projectId, req.user!.id, plan);
    await refreshWarnings(projectId).catch(() => undefined);
    res.json({ data: out });
  }),
);

// ── Go-live and baseline (admin) ──
router.get(
  '/go-live',
  adminOnly,
  wrap(async (req, res) => {
    res.json({ data: await goLiveList(requireProjectId(req)) });
  }),
);
router.post(
  '/tracking/start',
  adminOnly,
  wrap(async (req, res) => {
    const projectId = requireProjectId(req);
    const out = await startTracking(projectId, req.user!.id);
    // The first evaluation after the baseline is saved: no push for what was already late before it.
    await refreshWarnings(projectId, { push: false }).catch(() => undefined);
    res.json({ data: out });
  }),
);
router.post(
  '/tracking/reset',
  adminOnly,
  wrap(async (req, res) => {
    const { reason } = z.object({ reason: z.string() }).parse(req.body);
    const projectId = requireProjectId(req);
    const out = await resetBaseline(projectId, req.user!.id, reason);
    await refreshWarnings(projectId, { push: false }).catch(() => undefined);
    res.json({ data: out });
  }),
);

export default router;
