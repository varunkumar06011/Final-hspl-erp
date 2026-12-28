// /api/site-work: photos are the supervisor's only entry (LOG_SITE_WORK: upload photos, see that they were received).
// The plan, the typed entry and its answers are for heads and admins only: a supervisor sees no task and sets no status.
// Writes are idempotent (a retried submit applies once).
import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import multer from 'multer';
import { Permission, WORK_ACTIONS, isPlanHead, todayIST } from '@hospital-erp/shared';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { idempotent } from '../middleware/idempotency';
import { listPhotoReports, submitPhotos } from '../services/site-photo.service';
import {
  answerLine,
  calendarPlanItems,
  listOtherWork,
  listReports,
  plannedToday,
  rematchLine,
  setDaysLeft,
  submitReport,
  submitTaps,
  undoLine,
  type Actor,
} from '../services/site-work.service';

const router = Router();
router.use(authMiddleware);
router.use(rbacMiddleware(Permission.LOG_SITE_WORK));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 12 * 1024 * 1024, files: 6 } });

type Handler = (req: AuthenticatedRequest, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  fn(req, res).catch(next);
};
const actor = (req: AuthenticatedRequest): Actor => ({ id: req.user!.id, role: req.user!.role, extraPermissions: req.user!.extraPermissions });
const action = z.enum(WORK_ACTIONS as unknown as [string, ...string[]]);

// ── Photos: the supervisor's only entry ──
router.post('/photos', upload.array('photos', 6), wrap(async (req, res) => {
  const body = z
    .object({ floor: z.string(), workType: z.string(), area: z.string().max(120).optional(), note: z.string().max(300).optional(), reportDate: z.string().optional() })
    .parse(req.body);
  const files = ((req.files as Express.Multer.File[] | undefined) ?? []).map((f) => ({ buffer: f.buffer, mimetype: f.mimetype, originalname: f.originalname }));
  res.status(201).json({ data: await submitPhotos(requireProjectId(req), actor(req), body, files) });
}));
router.get('/photos', wrap(async (req, res) => {
  res.json({ data: await listPhotoReports(requireProjectId(req), actor(req)) });
}));

// Everything below shows or changes plan items: heads and admins only.
router.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (!req.user || !isPlanHead(req.user.role, req.user.extraPermissions)) {
    res.status(403).json({ error: 'Supervisors upload photos. The plan is for heads and admins.' });
    return;
  }
  next();
});

router.get('/today', wrap(async (req, res) => {
  res.json({ data: await plannedToday(requireProjectId(req), actor(req)) });
}));

router.get('/reports', wrap(async (req, res) => {
  const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : todayIST();
  res.json({ data: await listReports(requireProjectId(req), actor(req), date) });
}));

router.get('/other', wrap(async (req, res) => {
  res.json({ data: await listOtherWork(requireProjectId(req), actor(req)) });
}));

router.get('/calendar', wrap(async (req, res) => {
  const { startDate, endDate } = z.object({ startDate: z.string(), endDate: z.string() }).parse(req.query);
  res.json({ data: await calendarPlanItems(requireProjectId(req), startDate.slice(0, 10), endDate.slice(0, 10)) });
}));

router.post('/reports', idempotent, wrap(async (req, res) => {
  const body = z.object({ text: z.string(), reportDate: z.string().optional() }).parse(req.body);
  res.status(201).json({ data: await submitReport(requireProjectId(req), actor(req), body) });
}));

router.post('/reports/taps', idempotent, wrap(async (req, res) => {
  const body = z
    .object({
      reportDate: z.string().optional(),
      taps: z.array(z.object({ key: z.string(), result: z.enum(['DONE', 'PART', 'NOT_DONE']), percent: z.number().int().min(0).max(100).nullable().optional(), reason: z.string().max(80).nullable().optional() })).max(60),
    })
    .parse(req.body);
  res.status(201).json({ data: await submitTaps(requireProjectId(req), actor(req), body) });
}));

router.post('/lines/:id/answer', idempotent, wrap(async (req, res) => {
  const body = z
    .object({ key: z.string().nullable(), action: action.nullable().optional(), percent: z.number().int().min(0).max(100).nullable().optional(), reason: z.string().max(200).nullable().optional() })
    .parse(req.body);
  res.json({ data: await answerLine(requireProjectId(req), actor(req), String(req.params.id), body as Parameters<typeof answerLine>[3]) });
}));

router.post('/lines/:id/days', idempotent, wrap(async (req, res) => {
  const { days } = z.object({ days: z.number().int() }).parse(req.body);
  res.json({ data: await setDaysLeft(requireProjectId(req), actor(req), String(req.params.id), days) });
}));

router.post('/lines/:id/undo', idempotent, wrap(async (req, res) => {
  res.json({ data: await undoLine(requireProjectId(req), actor(req), String(req.params.id)) });
}));

router.post('/lines/:id/rematch', idempotent, wrap(async (req, res) => {
  const { key, action: act } = z.object({ key: z.string(), action: action.nullable().optional() }).parse(req.body);
  res.json({ data: await rematchLine(requireProjectId(req), actor(req), String(req.params.id), key, (act ?? null) as Parameters<typeof rematchLine>[4]) });
}));

export default router;
