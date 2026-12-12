import { Router, Response, NextFunction } from 'express';
import multer from 'multer';
import { Permission, AuditAction, listPhotosSchema, updatePhotoSchema } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { validateMiddleware } from '../middleware/validate';
import { logAudit } from '../services/audit.service';
import { getStorageService, serveFile } from '../services/storage.service';
import { notifyAllHeads } from '../services/push.service';
import { indiaDay } from '../services/progress-ai.service';

/**
 * Construction Progress daily updates: the supervisor's photos and words for a day.
 * Its own table, never mixed with Site Photos.
 */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const router = Router();
router.use(authMiddleware);

router.get('/', validateMiddleware(listPhotosSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const { page = 1, pageSize = 20 } = req.query as Record<string, unknown>;
    const where = { projectId: requireProjectId(req) };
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
      const caption = String(req.body.caption ?? '').trim();
      if (!caption) {
        res.status(400).json({ error: 'Write a description for the photo' });
        return;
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
          title: 'Daily construction progress',
          body: caption,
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
  validateMiddleware(updatePhotoSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const projectId = requireProjectId(req);
      const { caption, takenAt } = req.body as { caption: string; takenAt?: Date };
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
        data: { caption, ...(takenAt ? { takenAt } : {}) },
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
