import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { createHash, randomBytes } from 'crypto';
import { z } from 'zod';
import { AuditAction, INTAKE_VERDICTS, canManageProgress } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { env } from '../config/env';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { logAudit } from '../services/audit.service';
import { getStorageService, serveFile } from '../services/storage.service';
import { ingestPhoto, keepReviewed, ignoreReviewed, sha256 } from '../services/progress-intake.service';
import { photosFromExport } from '../services/whatsapp-export';
import { isCloudConfigured } from '../services/whatsapp-cloud.service';
import { logger } from '../utils/logger';

/**
 * Photos that arrive on their own. `router` is the managers' side (/progress-intake: review list,
 * keep / ignore, chat-export upload, settings); `bridgeRouter` is the unofficial WhatsApp bridge's
 * door (/integrations/progress-intake/photo), opened with a per-project token.
 */
const router = Router();
router.use(authMiddleware);

const canManage = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (canManageProgress(req.user!.role, req.user!.extraPermissions)) return next();
  res.status(403).json({ error: 'Only supervisors, heads and admins manage photo intake.', code: 'FORBIDDEN' });
};
router.use(canManage);

const zipUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 400 * 1024 * 1024 } });

const MAX_EXPORT_PHOTOS = 1500;
interface ExportJob {
  total: number;
  done: number;
  kept: number;
  review: number;
  ignored: number;
  duplicate: number;
  failed: number;
  finished: boolean;
  startedAt: number;
}
// One job per project, in memory (single server instance, like Task Hub link codes).
const exportJobs = new Map<string, ExportJob>();

router.get('/summary', async (req: AuthenticatedRequest, res, next) => {
  try {
    const projectId = requireProjectId(req);
    const since = new Date(Date.now() - 7 * 24 * 3600_000);
    const [review, kept, ignored] = await Promise.all([
      prisma.progressIntake.count({ where: { projectId, verdict: 'REVIEW' } }),
      prisma.progressIntake.count({ where: { projectId, verdict: 'KEPT', createdAt: { gte: since } } }),
      prisma.progressIntake.count({ where: { projectId, verdict: 'IGNORED', createdAt: { gte: since } } }),
    ]);
    res.json({ review, kept, ignored });
  } catch (error) {
    next(error);
  }
});

const listQuery = z.object({
  verdict: z.enum(INTAKE_VERDICTS).default('REVIEW'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(60).default(24),
});

router.get('/', async (req: AuthenticatedRequest, res, next) => {
  try {
    const projectId = requireProjectId(req);
    const q = listQuery.safeParse(req.query);
    if (!q.success) return res.status(400).json({ error: 'Invalid query' });
    const where = { projectId, verdict: q.data.verdict };
    const [data, total] = await Promise.all([
      prisma.progressIntake.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (q.data.page - 1) * q.data.pageSize,
        take: q.data.pageSize,
        select: { id: true, source: true, sender: true, caption: true, takenAt: true, verdict: true, reason: true, detail: true, imageUrl: true, createdAt: true },
      }),
      prisma.progressIntake.count({ where }),
    ]);
    res.json({
      data: data.map(({ imageUrl, ...row }) => ({ ...row, hasImage: Boolean(imageUrl) })),
      pagination: { page: q.data.page, pageSize: q.data.pageSize, total, totalPages: Math.ceil(total / q.data.pageSize) },
    });
  } catch (error) {
    next(error);
  }
});

router.get('/settings', async (req: AuthenticatedRequest, res, next) => {
  try {
    const projectId = requireProjectId(req);
    const s = await prisma.progressIntakeSettings.findUnique({ where: { projectId } });
    const uploader = s ? await prisma.user.findUnique({ where: { id: s.uploaderUserId }, select: { name: true } }) : null;
    const base = (env.ERP_PUBLIC_URL || env.FRONTEND_URL?.split(',')[0] || '').replace(/\/$/, '');
    res.json({
      configured: Boolean(s),
      enabled: s?.enabled ?? false,
      uploaderName: uploader?.name ?? null,
      hasBridgeToken: Boolean(s?.bridgeTokenHash),
      cloudPhoneNumberId: s?.cloudPhoneNumberId ?? '',
      cloudGroupId: s?.cloudGroupId ?? '',
      cloudConfigured: isCloudConfigured(),
      aiConfigured: Boolean(env.OPENAI_API_KEY),
      bridgeUrl: base ? `${base}/api/integrations/progress-intake/photo` : '/api/integrations/progress-intake/photo',
    });
  } catch (error) {
    next(error);
  }
});

const settingsBody = z.object({
  enabled: z.boolean().optional(),
  cloudPhoneNumberId: z.string().trim().max(64).nullable().optional(),
  cloudGroupId: z.string().trim().max(128).nullable().optional(),
});

/** Makes the settings row on first use; the person who switches intake on becomes the uploader of kept photos. */
async function ensureSettings(projectId: string, userId: string) {
  return prisma.progressIntakeSettings.upsert({ where: { projectId }, create: { projectId, uploaderUserId: userId }, update: {} });
}

router.put('/settings', async (req: AuthenticatedRequest, res, next) => {
  try {
    const projectId = requireProjectId(req);
    const body = settingsBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'Invalid settings' });
    await ensureSettings(projectId, req.user!.id);
    const clean = (v: string | null | undefined) => (v === undefined ? undefined : v || null);
    try {
      await prisma.progressIntakeSettings.update({
        where: { projectId },
        data: { enabled: body.data.enabled, cloudPhoneNumberId: clean(body.data.cloudPhoneNumberId), cloudGroupId: clean(body.data.cloudGroupId) },
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') return res.status(409).json({ error: 'That WhatsApp number is already used by another project.' });
      throw err;
    }
    await logAudit({ userId: req.user!.id, action: AuditAction.UPDATE, entityType: 'PROGRESS_INTAKE_SETTINGS', entityId: projectId, projectId, newValue: body.data });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// A new bridge token replaces the old one (the old bridge stops working); shown once.
router.post('/settings/bridge-token', async (req: AuthenticatedRequest, res, next) => {
  try {
    const projectId = requireProjectId(req);
    await ensureSettings(projectId, req.user!.id);
    const token = randomBytes(24).toString('hex');
    await prisma.progressIntakeSettings.update({ where: { projectId }, data: { bridgeTokenHash: createHash('sha256').update(token).digest('hex') } });
    await logAudit({ userId: req.user!.id, action: AuditAction.UPDATE, entityType: 'PROGRESS_INTAKE_SETTINGS', entityId: projectId, projectId, newValue: { bridgeToken: 'renewed' } });
    res.json({ token });
  } catch (error) {
    next(error);
  }
});

// Option C: a WhatsApp "Export chat (include media)" zip. Answers at once, works in the background.
router.post('/export', zipUpload.single('file'), async (req: AuthenticatedRequest, res, next) => {
  try {
    const projectId = requireProjectId(req);
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const running = exportJobs.get(projectId);
    if (running && !running.finished) return res.status(409).json({ error: 'An export is already being read.' });
    const settings = await prisma.progressIntakeSettings.findUnique({ where: { projectId } });
    if (!settings?.enabled) await ensureSettings(projectId, req.user!.id).then(() => prisma.progressIntakeSettings.update({ where: { projectId }, data: { enabled: true } }));
    let photos;
    try {
      photos = photosFromExport(req.file.buffer);
    } catch (err) {
      return res.status(400).json({ error: `Could not read the export: ${(err as Error).message}` });
    }
    if (photos.length > MAX_EXPORT_PHOTOS) return res.status(400).json({ error: `At most ${MAX_EXPORT_PHOTOS} photos per export.` });
    const job: ExportJob = { total: photos.length, done: 0, kept: 0, review: 0, ignored: 0, duplicate: 0, failed: 0, finished: photos.length === 0, startedAt: Date.now() };
    exportJobs.set(projectId, job);
    res.status(202).json(job);

    const queue = [...photos];
    const worker = async () => {
      for (let p = queue.shift(); p; p = queue.shift()) {
        try {
          const buffer = p.data();
          const mime = /\.png$/i.test(p.fileName) ? 'image/png' : /\.webp$/i.test(p.fileName) ? 'image/webp' : 'image/jpeg';
          const out = await ingestPhoto({ projectId, source: 'EXPORT', externalId: `${p.fileName}:${sha256(Buffer.from(p.fileName)).slice(0, 8)}`, sender: p.sender, caption: p.caption, takenAt: p.takenAt, buffer, mime, fileName: p.fileName });
          if (out.status === 'DUPLICATE') job.duplicate++;
          else if (out.status === 'DONE') job[out.verdict === 'KEPT' ? 'kept' : out.verdict === 'REVIEW' ? 'review' : 'ignored']++;
          else job.failed++;
        } catch (err) {
          job.failed++;
          logger.warn({ msg: `[intake] export photo ${p.fileName}: ${(err as Error).message}` });
        }
        job.done++;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    job.finished = true;
    await logAudit({ userId: req.user!.id, action: AuditAction.CREATE, entityType: 'PROGRESS_INTAKE', entityId: projectId, projectId, newValue: { export: { ...job } } }).catch(() => undefined);
  } catch (error) {
    next(error);
  }
});

router.get('/export/status', (req: AuthenticatedRequest, res, next) => {
  try {
    res.json(exportJobs.get(requireProjectId(req)) ?? null);
  } catch (error) {
    next(error);
  }
});

router.get('/:id/file', async (req: AuthenticatedRequest, res, next) => {
  try {
    const row = await prisma.progressIntake.findFirst({ where: { id: String(req.params.id), projectId: requireProjectId(req) }, select: { imageUrl: true } });
    if (!row?.imageUrl) return res.status(404).json({ error: 'No image' });
    await serveFile(res, row.imageUrl, null, getStorageService());
  } catch (error) {
    next(error);
  }
});

const decide = (action: 'keep' | 'ignore') => async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const id = String(req.params.id);
    const result = action === 'keep' ? await keepReviewed(projectId, id, req.user!.id) : await ignoreReviewed(projectId, id, req.user!.id);
    if ('error' in result) return res.status(result.error === 'NOT_FOUND' ? 404 : 409).json({ error: result.error === 'NOT_FOUND' ? 'Not found' : 'This photo is no longer waiting for review.', code: result.error });
    await logAudit({ userId: req.user!.id, action: AuditAction.UPDATE, entityType: 'PROGRESS_INTAKE', entityId: id, projectId, newValue: { verdict: result.row.verdict } });
    res.json({ id, verdict: result.row.verdict });
  } catch (error) {
    next(error);
  }
};
router.post('/:id/keep', decide('keep'));
router.post('/:id/ignore', decide('ignore'));

// ── Option B: the unofficial bridge posts group photos here with its project token ──
export const bridgeRouter = Router();
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

bridgeRouter.post('/photo', photoUpload.single('file'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const token = req.headers['x-intake-token'];
    if (typeof token !== 'string' || token.length < 20) return res.status(401).json({ error: 'Unauthorized' });
    const settings = await prisma.progressIntakeSettings.findUnique({ where: { bridgeTokenHash: createHash('sha256').update(token).digest('hex') } });
    if (!settings) return res.status(401).json({ error: 'Unauthorized' });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const takenAt = req.body.takenAt ? new Date(req.body.takenAt) : null;
    const out = await ingestPhoto({
      projectId: settings.projectId,
      source: 'BRIDGE',
      externalId: String(req.body.externalId ?? '').slice(0, 128) || null,
      sender: String(req.body.sender ?? '').slice(0, 120) || null,
      caption: String(req.body.caption ?? '') || null,
      takenAt,
      buffer: req.file.buffer,
      mime: req.file.mimetype,
      fileName: req.file.originalname,
    });
    res.status(out.status === 'DONE' ? 201 : 200).json(out);
  } catch (error) {
    next(error);
  }
});

export default router;
