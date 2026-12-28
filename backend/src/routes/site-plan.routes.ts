// /api/site-plan: the road-to-opening plan. Heads and admins see and work with it (a supervisor only uploads photos);
// import, go-live and the baseline are admin only; heads may correct an item's status. Every query is scoped to the signed-in project.
import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { Permission, canAdminSitePlan, isPlanHead } from '@hospital-erp/shared';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { idempotent } from '../middleware/idempotency';
import { getLookAhead, setLeadDays } from '../services/site-plan-lookahead.service';
import { listPhotoReports, reassess, reviewPhoto, undoPhoto } from '../services/site-photo.service';
import { listWarnings, refreshWarnings } from '../services/site-plan-warnings.service';
import { addEquipment, addQuote, deleteQuote, listEquipment, setFinalized, updateQuote } from '../services/site-plan-equipment.service';
import { getMonitor } from '../services/site-plan-monitor.service';
import { askPlan, MAX_QUESTION_CHARS } from '../services/site-plan-ai.service';
import { blocking, connections, grid, lateItems, listChecks, listOffice, signCheck, unblockCount, updateOffice } from '../services/site-plan-extras.service';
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

// Supervisors reach only the checks (site sign-off); every other plan route is for heads and admins.
router.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (req.path.startsWith('/checks')) return next();
  if (!req.user || !isPlanHead(req.user.role, req.user.extraPermissions)) {
    res.status(403).json({ error: 'The plan is for heads and admins. Supervisors upload photos.' });
    return;
  }
  next();
});

// ── Look-ahead and photo review ──
router.get('/look-ahead', wrap(async (req, res) => {
  const days = Number(req.query.days);
  res.json({ data: await getLookAhead(requireProjectId(req), { days: Number.isFinite(days) && days > 0 ? days : undefined }) });
}));
router.put('/look-ahead/leads', adminOnly, wrap(async (req, res) => {
  const body = z.object({ resource: z.string(), days: z.number().int().nullable() }).parse(req.body);
  res.json({ data: await setLeadDays(requireProjectId(req), req.user!.id, body.resource, body.days) });
}));
const photoActor = (req: AuthenticatedRequest) => ({ id: req.user!.id, role: req.user!.role, extraPermissions: req.user!.extraPermissions });
router.get('/photos', wrap(async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  res.json({ data: await listPhotoReports(requireProjectId(req), photoActor(req), { status }) });
}));
router.post('/photos/:id/review', idempotent, wrap(async (req, res) => {
  const body = z.object({ decision: z.enum(['APPLY', 'REJECT']), key: z.string().nullable().optional(), percent: z.number().int().min(1).max(100).nullable().optional(), note: z.string().max(300).nullable().optional() }).parse(req.body);
  res.json({ data: await reviewPhoto(requireProjectId(req), photoActor(req), String(req.params.id), body) });
}));
router.post('/photos/:id/reassess', idempotent, wrap(async (req, res) => {
  res.json({ data: await reassess(requireProjectId(req), photoActor(req), String(req.params.id)) });
}));
router.post('/photos/:id/undo', idempotent, wrap(async (req, res) => {
  res.json({ data: await undoPhoto(requireProjectId(req), photoActor(req), String(req.params.id)) });
}));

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
    const projectId = requireProjectId(req);
    const key = String(req.params.key);
    const [detail, checks, unblocksCount] = await Promise.all([activityDetail(projectId, key), listChecks(projectId, { activityKey: key }), unblockCount(projectId, key)]);
    res.json({ data: { ...detail, checks, unblocksCount } });
  }),
);

// ── Checks, office items, connections, floor grid, short answers ──
router.get('/checks', wrap(async (req, res) => {
  const activityKey = typeof req.query.activityKey === 'string' ? req.query.activityKey : undefined;
  res.json({ data: await listChecks(requireProjectId(req), { activityKey, open: req.query.open === 'true' }) });
}));
router.post('/checks/:id/sign', idempotent, wrap(async (req, res) => {
  const body = z.object({ who: z.enum(['SITE', 'MEP', 'VENDOR', 'DONE']), name: z.string().max(80).optional(), undo: z.boolean().optional() }).parse(req.body);
  const projectId = requireProjectId(req);
  const out = await signCheck(projectId, { id: req.user!.id, role: req.user!.role, extraPermissions: req.user!.extraPermissions }, String(req.params.id), body);
  await refreshWarnings(projectId).catch(() => undefined);
  res.json({ data: out });
}));
router.get('/office', wrap(async (req, res) => {
  res.json({ data: await listOffice(requireProjectId(req)) });
}));
router.patch('/office/:kind/:code', headOnly, wrap(async (req, res) => {
  const body = z.object({ status: z.string().optional(), note: z.string().max(300).nullable().optional() }).parse(req.body);
  res.json({ data: await updateOffice(requireProjectId(req), { id: req.user!.id }, String(req.params.kind), String(req.params.code), body) });
}));
router.get('/connections', wrap(async (req, res) => {
  res.json({ data: await connections(requireProjectId(req)) });
}));
router.get('/grid', wrap(async (req, res) => {
  res.json({ data: await grid(requireProjectId(req)) });
}));
router.get('/blocking', wrap(async (req, res) => {
  const q = z.object({ q: z.string().min(1).max(120) }).parse(req.query).q;
  res.json({ data: await blocking(requireProjectId(req), q) });
}));
router.get('/late', wrap(async (req, res) => {
  res.json({ data: await lateItems(requireProjectId(req)) });
}));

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

// ── Equipment vendors (heads and admins change; everyone with the plan reads) ──
const quoteSchema = z.object({
  vendorName: z.string().max(120).optional(),
  phone: z.string().max(30).nullable().optional(),
  contactPerson: z.string().max(80).nullable().optional(),
  email: z.string().max(120).nullable().optional(),
  price: z.number().nonnegative().nullable().optional(),
  leadWeeks: z.number().int().nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
});
const who = (req: AuthenticatedRequest) => ({ id: req.user!.id, role: req.user!.role, extraPermissions: req.user!.extraPermissions });
router.get('/equipment', wrap(async (req, res) => {
  res.json({ data: await listEquipment(requireProjectId(req)) });
}));
router.post('/equipment', idempotent, wrap(async (req, res) => {
  const body = z.object({ title: z.string().max(120), category: z.string().max(80).nullable().optional() }).parse(req.body);
  res.status(201).json({ data: await addEquipment(requireProjectId(req), who(req), body) });
}));
router.post('/equipment/:id/quotes', idempotent, wrap(async (req, res) => {
  res.status(201).json({ data: await addQuote(requireProjectId(req), who(req), String(req.params.id), quoteSchema.parse(req.body)) });
}));
router.patch('/quotes/:id', wrap(async (req, res) => {
  res.json({ data: await updateQuote(requireProjectId(req), who(req), String(req.params.id), quoteSchema.parse(req.body)) });
}));
router.delete('/quotes/:id', wrap(async (req, res) => {
  await deleteQuote(requireProjectId(req), who(req), String(req.params.id));
  res.json({ data: { ok: true } });
}));
router.post('/quotes/:id/finalize', idempotent, wrap(async (req, res) => {
  const { finalized } = z.object({ finalized: z.boolean() }).parse(req.body);
  res.json({ data: await setFinalized(requireProjectId(req), who(req), String(req.params.id), finalized) });
}));

// ── Monitor: everything in one read, for heads and admins ──
router.get('/monitor', headOnly, wrap(async (req, res) => {
  res.json({ data: await getMonitor(requireProjectId(req)) });
}));

// ── Ask the plan (AI): any question; reads the plan and the ERP, and searches the web ──
router.post('/ask', wrap(async (req, res) => {
  const body = z
    .object({ messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(MAX_QUESTION_CHARS * 2) })).min(1).max(30) })
    .parse(req.body);
  const user = req.user!;
  const out = await askPlan({ id: user.id, role: user.role, extraPermissions: user.extraPermissions, projectId: requireProjectId(req), auth: String(req.headers.authorization ?? '') }, body.messages);
  res.json({ data: out });
}));

export default router;
