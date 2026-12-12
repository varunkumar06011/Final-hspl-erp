import { Router, Response, NextFunction } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { z } from 'zod';
import { AuditAction, canSeeProgressAi } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { env } from '../config/env';
import { AssistantProviderError } from '../services/assistant/openai';
import { logAudit } from '../services/audit.service';
import { getStorageService, serveFile } from '../services/storage.service';
import {
  VISION_BATCH,
  VISION_MAX_PER_RUN,
  buildEntries,
  cachedProgress,
  describePhotos,
  fingerprint,
  indiaDay,
  refreshProgress,
  type ProgressLang,
} from '../services/progress-ai.service';

/**
 * Construction Progress "AI" section: its own photos, which the AI looks at to say where
 * the work is and what usually comes next. Daily Progress and Site Photos are never read.
 * The last answer is kept in memory per project and language. Supervisors and admins only.
 */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const router = Router();
router.use(authMiddleware);
router.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (canSeeProgressAi(req.user!.role, req.user!.extraPermissions)) return next();
  res.status(403).json({ error: 'Only supervisors and admins can see the AI answers.' });
});

const langOf = (v: unknown): ProgressLang => (v === 'te' ? 'te' : 'en');

async function loadPhotos(projectId: string) {
  const photos = await prisma.progressAiPhoto.findMany({
    where: { projectId },
    select: { id: true, imageUrl: true, caption: true, aiNote: true, takenAt: true },
    orderBy: { takenAt: 'asc' },
  });
  return {
    total: photos.length,
    unread: photos.filter((p) => !p.aiNote),
    // One line per photo the AI has looked at, with the uploader's words if there are any.
    entries: buildEntries(
      photos.map((p) => ({
        caption: p.aiNote && p.caption ? `${p.aiNote} Staff wrote: ${p.caption.slice(0, 180)}` : p.aiNote,
        zone: null,
        tag: null,
        takenAt: p.takenAt,
      })),
    ),
  };
}

/** Photos the AI has not looked at yet are read now, a few at a time; each is read only once. */
const reading = new Map<string, Promise<void>>();
function readNewPhotos(projectId: string, unread: { id: string; imageUrl: string }[]): Promise<void> {
  const running = reading.get(projectId);
  if (running) return running;
  const run = (async () => {
    const storage = getStorageService();
    const batch = unread.slice(0, VISION_MAX_PER_RUN);
    for (let i = 0; i < batch.length; i += VISION_BATCH) {
      const part = batch.slice(i, i + VISION_BATCH);
      const images = await Promise.all(
        part.map(async (p) =>
          sharp(await storage.getFile(p.imageUrl))
            .rotate()
            .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 75 })
            .toBuffer(),
        ),
      );
      const notes = await describePhotos(images);
      await Promise.all(part.map((p, j) => prisma.progressAiPhoto.update({ where: { id: p.id }, data: { aiNote: notes[j] } })));
    }
  })().finally(() => reading.delete(projectId));
  reading.set(projectId, run);
  return run;
}

type Loaded = Awaited<ReturnType<typeof loadPhotos>>;

const shape = (loaded: Loaded, cached: ReturnType<typeof cachedProgress>, extra: Record<string, unknown> = {}) => ({
  configured: Boolean(env.OPENAI_API_KEY),
  photos: loaded.total,
  unread: loaded.unread.length,
  result: cached?.result ?? null,
  generatedAt: cached?.generatedAt ?? null,
  // New photos since the last answer.
  stale: Boolean(cached) && (loaded.unread.length > 0 || cached!.fingerprint !== fingerprint(loaded.entries)),
  ...extra,
});

// ── The AI section's own photos ─────────────────────────────────────────────

router.get('/photos', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const data = await prisma.progressAiPhoto.findMany({
      where: { projectId: requireProjectId(req) },
      select: { id: true, takenAt: true, caption: true, aiNote: true },
      orderBy: { takenAt: 'desc' },
      take: 200,
    });
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

router.post('/photos/upload', upload.single('file'), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded' });
      return;
    }
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(req.file.mimetype)) {
      res.status(400).json({ error: 'Only JPEG, PNG, and WebP images are allowed' });
      return;
    }
    const takenAt = req.body.takenAt ? new Date(req.body.takenAt) : new Date();
    if (Number.isNaN(takenAt.getTime()) || indiaDay(takenAt) > indiaDay(new Date())) {
      res.status(400).json({ error: 'The date of work cannot be in the future' });
      return;
    }
    const { filePath } = await getStorageService().upload(req.file.buffer, req.file.originalname, req.file.mimetype, 'progress-ai');
    const record = await prisma.progressAiPhoto.create({
      data: { projectId, imageUrl: filePath, caption: String(req.body.caption ?? '').trim().slice(0, 500) || null, takenAt, uploadedBy: req.user!.id },
      select: { id: true, takenAt: true, caption: true, aiNote: true },
    });
    await logAudit({
      userId: req.user!.id,
      action: AuditAction.CREATE,
      entityType: 'PROGRESS_AI_PHOTO',
      entityId: record.id,
      projectId,
      newValue: { fileName: req.file.originalname },
    });
    res.status(201).json(record);
  } catch (error) {
    next(error);
  }
});

router.get('/photos/:id/file', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const existing = await prisma.progressAiPhoto.findFirst({ where: { id: req.params.id, projectId: requireProjectId(req) } });
    if (!existing) {
      res.status(404).json({ error: 'Photo not found' });
      return;
    }
    await serveFile(res, existing.imageUrl, 'image/jpeg');
  } catch (error) {
    next(error);
  }
});

// ── The answer ──────────────────────────────────────────────────────────────

// GET /progress-ai?lang=en|te : the last answer, if any. Never calls the AI.
router.get('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    res.json(shape(await loadPhotos(projectId), cachedProgress(projectId, langOf(req.query.lang))));
  } catch (error) {
    next(error);
  }
});

// POST /progress-ai { lang } : read any new photos, then answer (free if nothing is new).
router.post('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const { lang } = z.object({ lang: z.enum(['en', 'te']).default('en') }).parse(req.body ?? {});
    let loaded = await loadPhotos(projectId);
    if (!loaded.total) {
      return res.status(400).json({ error: 'Upload photos for the AI first.' });
    }
    if (!env.OPENAI_API_KEY) {
      return res.status(503).json({ error: 'The AI is not configured on this server.' });
    }
    if (loaded.unread.length) {
      await readNewPhotos(projectId, loaded.unread);
      loaded = await loadPhotos(projectId);
    }
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { name: true } });
    const { cached, unchanged } = await refreshProgress(projectId, loaded.entries, {
      lang,
      projectName: project?.name ?? 'Construction project',
    });
    res.json(shape(loaded, cached, { unchanged }));
  } catch (error) {
    if (error instanceof AssistantProviderError) {
      return res.status(error.status).json({ error: error.message });
    }
    next(error);
  }
});

export default router;
