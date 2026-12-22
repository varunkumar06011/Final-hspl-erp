import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { blockingModuleForApiPath } from '@hospital-erp/shared';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { imageInfo, originalFile, RotationError, saveRotation, type Actor } from '../services/image-rotation.service';
import { serveFile } from '../services/storage.service';

const router = Router();
router.use(authMiddleware);

const actorOf = (req: AuthenticatedRequest): Actor => ({
  userId: req.user!.id,
  projectId: requireProjectId(req),
  role: req.user!.role,
  extraPermissions: req.user!.extraPermissions,
  unlockToken: req.headers['x-doc-unlock'] as string | undefined,
});

const route = z.string().min(1).max(300);

/** The module switched off for this person that owns the file, if any: no changes to its images. */
const blockedModule = (req: AuthenticatedRequest, fileRoute: string) =>
  blockingModuleForApiPath(
    { role: req.user!.role, extraPermissions: req.user!.directPermissions, moduleAccess: req.user!.moduleAccess },
    fileRoute.split('?')[0],
  );
const saveSchema = z.object({
  fileRoute: route,
  degrees: z.union([z.literal(90), z.literal(180), z.literal(270)]),
  mode: z.enum(['REPLACE', 'NEW']),
});

const handle =
  (fn: (req: AuthenticatedRequest, res: Response) => Promise<void>) =>
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (error) {
      if (error instanceof RotationError) res.status(error.status).json({ error: error.message });
      else if (error instanceof z.ZodError) res.status(400).json({ error: 'Invalid request' });
      else next(error);
    }
  };

// GET /?fileRoute= — may this person rotate the image, its saved copies and its history
router.get('/', handle(async (req, res) => {
  const fileRoute = route.parse(req.query.fileRoute);
  const info = await imageInfo(actorOf(req), fileRoute);
  res.json(blockedModule(req, fileRoute) ? { ...info, canRotate: false } : info);
}));

// GET /original?fileRoute= — the image as first uploaded (kept for audit)
router.get('/original', handle(async (req, res) => {
  const file = await originalFile(actorOf(req), route.parse(req.query.fileRoute));
  await serveFile(res, file.filePath, file.mimeType);
}));

// POST / — save the rotation: replace the image, or keep it and add a rotated copy
router.post('/', handle(async (req, res) => {
  const body = saveSchema.parse(req.body);
  const blocked = blockedModule(req, body.fileRoute);
  if (blocked) throw new RotationError(`The ${blocked.label} module is switched off for your account. Contact an administrator.`, 403);
  res.json(await saveRotation(actorOf(req), body.fileRoute, body.degrees, body.mode));
}));

export default router;
