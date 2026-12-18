import { Router, Response, NextFunction } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { z } from 'zod';
import { Permission, AuditAction, listPhotosSchema, updateProgressPhotoSchema } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { validateMiddleware } from '../middleware/validate';
import { logAudit } from '../services/audit.service';
import { getStorageService, serveFile } from '../services/storage.service';
import { notifyAllHeads } from '../services/push.service';
import { indiaDay } from '../utils/india-day';
import { fileUnsortedByDescription, placeByDescription } from '../services/progress-match.service';

/**
 * Construction Progress photos: uploaded any time, in any number, and filed by hand under a
 * building stage and one of its work items (stageId / itemId; both null = not sorted yet).
 * Its own table, never mixed with Site Photos.
 */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const router = Router();
router.use(authMiddleware);

/** The stage / item a photo is filed under, checked to belong to this project. null/undefined = not sorted. */
async function resolveFiling(projectId: string, stageId: unknown, itemId: unknown) {
  const sid = typeof stageId === 'string' && stageId ? stageId : null;
  const iid = typeof itemId === 'string' && itemId ? itemId : null;
  if (!sid && !iid) return { stageId: null, itemId: null };
  if (iid) {
    const item = await prisma.progressItem.findFirst({ where: { id: iid, stage: { projectId } }, select: { stageId: true } });
    if (!item || (sid && sid !== item.stageId)) return 'invalid' as const;
    return { stageId: item.stageId, itemId: iid };
  }
  const stage = await prisma.progressStage.findFirst({ where: { id: sid!, projectId }, select: { id: true } });
  return stage ? { stageId: stage.id, itemId: null } : ('invalid' as const);
}

router.get('/', validateMiddleware(listPhotosSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const { page = 1, pageSize = 20, stageId, itemId, unsorted } = req.query as Record<string, unknown>;
    const where = {
      projectId: requireProjectId(req),
      ...(itemId ? { itemId: String(itemId) } : stageId ? { stageId: String(stageId) } : {}),
      ...(unsorted === 'true' ? { stageId: null } : {}),
    };
    const [data, total] = await Promise.all([
      prisma.progressPhoto.findMany({
        where,
        include: { uploadedByUser: { select: { id: true, name: true } } },
        orderBy: { takenAt: 'desc' },
        skip: (Number(page) - 1) * Number(pageSize),
        take: Number(pageSize),
      }),
      prisma.progressPhoto.count({ where }),
    ]);
    res.json({
      data,
      pagination: { page: Number(page), pageSize: Number(pageSize), total, totalPages: Math.ceil(total / Number(pageSize)) },
    });
  } catch (error) {
    next(error);
  }
});

router.post(
  '/upload',
  rbacMiddleware(Permission.UPLOAD_PHOTOS),
  upload.single('file'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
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
      const caption = String(req.body.caption ?? '').trim().slice(0, 500) || null;
      const chosen = await resolveFiling(projectId, req.body.stageId, req.body.itemId);
      if (chosen === 'invalid') {
        res.status(400).json({ error: 'That stage or work item does not exist.' });
        return;
      }
      let filing: { stageId: string | null; itemId: string | null } = chosen;
      // No place chosen: use the words the uploader wrote ("ground floor pillars").
      let fileSource: string | null = filing.stageId ? 'MANUAL' : null;
      if (!filing.stageId) {
        const match = await placeByDescription(projectId, caption);
        if (match) {
          filing = { stageId: match.stageId, itemId: match.itemId };
          fileSource = 'DESCRIPTION';
        }
      }
      const takenAt = req.body.takenAt ? new Date(req.body.takenAt) : new Date();
      if (Number.isNaN(takenAt.getTime()) || indiaDay(takenAt) > indiaDay(new Date())) {
        res.status(400).json({ error: 'The date of work cannot be in the future' });
        return;
      }

      const { filePath } = await getStorageService().upload(req.file.buffer, req.file.originalname, req.file.mimetype, 'progress');
      const record = await prisma.progressPhoto.create({
        data: {
          projectId,
          zone: req.body.zone || null,
          imageUrl: filePath,
          caption,
          ...filing,
          ...(fileSource ? { fileSource } : {}),
          takenAt,
          tag: req.body.tag || 'DURING',
          uploadedBy: req.user!.id,
        },
      });

      await logAudit({
        userId: req.user!.id,
        action: AuditAction.CREATE,
        entityType: 'PROGRESS_PHOTO',
        entityId: record.id,
        projectId,
        newValue: { fileName: req.file.originalname, caption },
      });

      // When many photos are sent together only the first one notifies.
      if (req.body.quiet !== 'true') {
        notifyAllHeads(projectId, {
          entityType: 'PROGRESS_PHOTO',
          entityId: record.id,
          title: 'Construction progress',
          body: caption ?? 'New site photos were added',
          url: '/construction-progress',
        }).catch((err) => console.error('[Push] Progress notification error:', err));
      }

      res.status(201).json(record);
    } catch (error) {
      next(error);
    }
  },
);

// PATCH /:id — correct the description or the date of work
router.patch(
  '/:id',
  rbacMiddleware(Permission.UPLOAD_PHOTOS),
  validateMiddleware(updateProgressPhotoSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { caption, takenAt } = req.body as { caption?: string; takenAt?: Date };
      const existing = await prisma.progressPhoto.findFirst({ where: { id: req.params.id, projectId } });
      if (!existing) {
        res.status(404).json({ error: 'Photo not found' });
        return;
      }
      if (takenAt && indiaDay(takenAt) > indiaDay(new Date())) {
        res.status(400).json({ error: 'The date of work cannot be in the future' });
        return;
      }
      const record = await prisma.progressPhoto.update({
        where: { id: existing.id },
        data: { ...(caption !== undefined ? { caption: caption || null } : {}), ...(takenAt ? { takenAt } : {}) },
      });
      await logAudit({
        userId: req.user!.id,
        action: AuditAction.UPDATE,
        entityType: 'PROGRESS_PHOTO',
        entityId: record.id,
        projectId,
        oldValue: { caption: existing.caption, takenAt: existing.takenAt },
        newValue: { caption: record.caption, takenAt: record.takenAt },
      });
      res.json(record);
    } catch (error) {
      next(error);
    }
  },
);

// POST /file { ids, stageId, itemId } : file many photos at once (stageId null = back to "not sorted")
router.post('/file', rbacMiddleware(Permission.UPLOAD_PHOTOS), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const body = z
      .object({ ids: z.array(z.string().uuid()).min(1).max(500), stageId: z.string().uuid().nullish(), itemId: z.string().uuid().nullish() })
      .parse(req.body);
    const filing = await resolveFiling(projectId, body.stageId, body.itemId);
    if (filing === 'invalid') {
      res.status(400).json({ error: 'That stage or work item does not exist.' });
      return;
    }
    const result = await prisma.progressPhoto.updateMany({ where: { id: { in: body.ids }, projectId }, data: { ...filing, fileSource: 'MANUAL' } });
    await logAudit({
      userId: req.user!.id,
      action: AuditAction.UPDATE,
      entityType: 'PROGRESS_PHOTO',
      entityId: body.ids[0],
      projectId,
      newValue: { photos: result.count, ...filing },
    });
    res.json({ updated: result.count });
  } catch (error) {
    next(error);
  }
});

// POST /file-by-description : try the not-yet-sorted photos again by the words written on them
router.post('/file-by-description', rbacMiddleware(Permission.UPLOAD_PHOTOS), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    res.json({ filed: await fileUnsortedByDescription(requireProjectId(req)) });
  } catch (error) {
    next(error);
  }
});

// Small preview for the grids: the stored photo is already about 1600 px, this is ~320 px.
router.get('/:id/thumb', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const existing = await prisma.progressPhoto.findFirst({ where: { id: req.params.id, projectId: requireProjectId(req) } });
    if (!existing) {
      res.status(404).json({ error: 'Photo not found' });
      return;
    }
    const buffer = await sharp(await getStorageService().getFile(existing.imageUrl))
      .rotate()
      .resize({ width: 320, height: 320, fit: 'cover' })
      .jpeg({ quality: 70 })
      .toBuffer();
    res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' }).send(buffer);
  } catch (error) {
    next(error);
  }
});

router.get('/:id/file', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const existing = await prisma.progressPhoto.findFirst({ where: { id: req.params.id, projectId: requireProjectId(req) } });
    if (!existing) {
      res.status(404).json({ error: 'Photo not found' });
      return;
    }
    await serveFile(res, existing.imageUrl, 'image/jpeg');
  } catch (error) {
    next(error);
  }
});

export default router;
