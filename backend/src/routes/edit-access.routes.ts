import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { createEditAccessSchema, decideEditAccessSchema } from '@hospital-erp/shared';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { validateMiddleware } from '../middleware/validate';
import {
  EditAccessError,
  cancelEditAccessRequest,
  createEditAccessRequest,
  decideEditAccessRequest,
  myEditAccess,
} from '../services/edit-access.service';

/**
 * Edit access: a Supervisor asks (with a reason) to edit a head-approved request / PO; an admin approves
 * or rejects it in My Work. See services/edit-access.service.ts.
 */
const router = Router();
router.use(authMiddleware);

function fail(err: unknown, res: Response, next: NextFunction) {
  if (err instanceof EditAccessError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  next(err);
}

// GET /mine — my waiting requests, live grants and recent refusals
router.get('/mine', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    res.json({ data: await myEditAccess(requireProjectId(req), req.user!.id) });
  } catch (err) {
    next(err);
  }
});

// POST / — ask for edit access
router.post('/', validateMiddleware(createEditAccessSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const row = await createEditAccessRequest(requireProjectId(req), req.user!, req.body);
    res.status(201).json(row);
  } catch (err) {
    fail(err, res, next);
  }
});

for (const [path, decision] of [['approve', 'APPROVED'], ['reject', 'REJECTED']] as const) {
  router.post(`/:id/${path}`, validateMiddleware(decideEditAccessSchema), async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      res.json(await decideEditAccessRequest(requireProjectId(req), req.user!, req.params.id, decision, req.body.note));
    } catch (err) {
      fail(err, res, next);
    }
  });
}

// POST /:id/cancel — the requester withdraws a waiting request
router.post(
  '/:id/cancel',
  validateMiddleware(z.object({ params: z.object({ id: z.string().uuid() }) })),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      await cancelEditAccessRequest(requireProjectId(req), req.user!.id, req.params.id);
      res.json({ ok: true });
    } catch (err) {
      fail(err, res, next);
    }
  },
);

export default router;
