import { Router, Response, NextFunction, Request } from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import {
  PHOTO_TARGETS,
  PHOTO_UPLOAD_LIMITS,
  Permission,
  photoRecordsQuerySchema,
  photoUploadFieldsSchema,
  photoUploadListQuerySchema,
  photoUploaderProjectIds,
  getPhotoTarget,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { serveFile } from '../services/storage.service';
import { listRecordOptions, listSiteOptions } from '../services/photo-upload/targets';
import { photoUploadInclude, PhotoUploadError, storePhoto, toItem } from '../services/photo-upload/upload.service';
import { ImageRejectedError } from '../services/photo-upload/image-processor';

/**
 * Photo Upload portal API (/api/photo-uploader). Used by the restricted PHOTO_UPLOADER login;
 * it is also the ONLY API that role can reach (see authMiddleware). There is deliberately no
 * delete, edit or admin route here: a submitted photo can only be changed from the ERP modules.
 */
const router = Router();
router.use(authMiddleware);
router.use(rbacMiddleware(Permission.PHOTO_UPLOAD_PORTAL));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PHOTO_UPLOAD_LIMITS.maxUploadBytes, files: 1, fields: 20 },
});

// Per account, on top of the app-wide limit: a stuck app cannot flood storage.
const uploadLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req as AuthenticatedRequest).user?.id ?? 'anonymous',
  validate: false,
  message: { error: 'Too many uploads in a short time. Please wait a few minutes.' },
});

/** GET /config — authorised projects, the places a photo can go, and the limits. */
router.get('/config', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const me = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { role: true, projectId: true, photoProjectIds: true },
    });
    const allowed = me ? photoUploaderProjectIds(me) : null;
    const projects = await prisma.project.findMany({
      where: { deletedAt: null, ...(allowed ? { id: { in: allowed } } : { id: projectId }) },
      select: { id: true, name: true, code: true },
      orderBy: { name: 'asc' },
    });
    res.json({
      activeProjectId: projectId,
      projects,
      targets: PHOTO_TARGETS,
      limits: PHOTO_UPLOAD_LIMITS,
    });
  } catch (error) {
    next(error);
  }
});

/** GET /records?target=&q= — records of the project a photo can be filed under (id + number/name only). */
router.get('/records', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = photoRecordsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request' });
      return;
    }
    const { target, q } = parsed.data;
    if (!getPhotoTarget(target)?.entityType) {
      res.json({ data: [] });
      return;
    }
    res.json({ data: await listRecordOptions(requireProjectId(req), target, q) });
  } catch (error) {
    next(error);
  }
});

/** GET /site-options — phases and their activities, for "Site progress" photos. */
router.get('/site-options', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    res.json({ data: await listSiteOptions(requireProjectId(req)) });
  } catch (error) {
    next(error);
  }
});

function acceptOneFile(req: Request, res: Response, next: NextFunction): void {
  upload.single('file')(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: 'This photo is too large to upload.', code: 'FILE_TOO_LARGE' });
      return;
    }
    res.status(400).json({ error: 'The upload could not be read. Please try again.' });
  });
}

/** POST /upload — one photo (multipart: `file` + fields). 201 when stored, 200 when it was already stored. */
router.post(
  '/upload',
  uploadLimiter,
  acceptOneFile,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: 'No photo was sent.' });
        return;
      }
      const parsed = photoUploadFieldsSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Validation failed',
          details: parsed.error.errors.map((e) => ({ path: e.path.join('.'), message: e.message })),
        });
        return;
      }
      const item = await storePhoto({
        user: { id: req.user!.id, name: req.user!.name },
        projectId: requireProjectId(req),
        file: { buffer: req.file.buffer },
        fields: parsed.data,
      });
      res.status(item.duplicate ? 200 : 201).json(item);
    } catch (error) {
      if (error instanceof PhotoUploadError || error instanceof ImageRejectedError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      next(error);
    }
  },
);

/** GET /uploads — the signed-in user's own uploads in this project, newest first. */
router.get('/uploads', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const parsed = photoUploadListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid request' });
      return;
    }
    const { page, pageSize } = parsed.data;
    const where = { projectId: requireProjectId(req), uploadedBy: req.user!.id };
    const [rows, total] = await Promise.all([
      prisma.photoUpload.findMany({
        where,
        include: photoUploadInclude,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.photoUpload.count({ where }),
    ]);
    res.json({
      data: rows.map((r) => toItem(r)),
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    });
  } catch (error) {
    next(error);
  }
});

/** GET /uploads/:id/thumb | /file — own photos only; streamed through here, never a public link. */
for (const kind of ['thumb', 'file'] as const) {
  router.get(`/uploads/:id/${kind}`, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const row = await prisma.photoUpload.findFirst({
        where: { id: req.params.id, projectId: requireProjectId(req), uploadedBy: req.user!.id },
        select: { filePath: true, thumbPath: true, mimeType: true },
      });
      if (!row) {
        res.status(404).json({ error: 'Photo not found' });
        return;
      }
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      await serveFile(res, kind === 'thumb' ? row.thumbPath ?? row.filePath : row.filePath, row.mimeType);
    } catch (error) {
      next(error);
    }
  });
}

export default router;
