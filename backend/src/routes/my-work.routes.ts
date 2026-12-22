import { Router, Response, NextFunction } from 'express';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { getMyWork } from '../services/my-work.service';
import { z } from 'zod';
import { getUniversalPending } from '../services/universal-pending.service';
import { COLUMN_FILTERS, SORT_FIELDS, getAllPending } from '../services/all-pending.service';

const router = Router();

// GET /api/my-work — what needs the signed-in user, and what they started.
// Read-only; scoped to the user's current project. Open to every signed-in
// user: each list is built from what their own role may act on.
router.get('/', authMiddleware, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const user = req.user!;
    const data = await getMyWork(requireProjectId(req), {
      id: user.id,
      role: user.role,
      extraPermissions: user.extraPermissions,
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// GET /api/my-work/universal-pending — approvals this user can decide and approved
// amounts still to be paid, across modules. Read-only.
router.get('/universal-pending', authMiddleware, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const user = req.user!;
    const data = await getUniversalPending(requireProjectId(req), {
      id: user.id,
      role: user.role,
      extraPermissions: user.extraPermissions,
      directPermissions: user.directPermissions,
      moduleAccess: user.moduleAccess,
    });
    res.json(data);
  } catch (error) {
    next(error);
  }
});

const list = z.array(z.string().max(200)).max(200).optional();
const allPendingQuery = z.object({
  q: z.string().max(200).optional(),
  pendingOn: list,
  requestedBy: list,
  module: list,
  status: list,
  vendor: list,
  pendingType: z.enum(['APPROVAL', 'PAYMENT', '']).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  minDays: z.number().int().min(0).optional(),
  maxDays: z.number().int().min(0).optional(),
  columns: z.record(z.enum(COLUMN_FILTERS), z.string().max(200)).optional(),
  sortBy: z.enum(SORT_FIELDS).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  page: z.number().int().min(1).optional(),
  pageSize: z.number().int().min(1).max(200).optional(),
});

// GET /api/my-work/all-pending?query=<json> — every pending approval and payment as one table:
// who it waits on, since when, filtered / sorted / paged on the server. Read-only; a person sees
// only the rows their role allows (see canSee).
router.get('/all-pending', authMiddleware, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    let raw: unknown = {};
    if (typeof req.query.query === 'string' && req.query.query) {
      try {
        raw = JSON.parse(req.query.query);
      } catch {
        res.status(400).json({ error: 'query must be JSON' });
        return;
      }
    }
    const parsed = allPendingQuery.safeParse(raw);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid filters', details: parsed.error.issues });
      return;
    }
    const user = req.user!;
    const data = await getAllPending(
      requireProjectId(req),
      { id: user.id, role: user.role, extraPermissions: user.extraPermissions, directPermissions: user.directPermissions, moduleAccess: user.moduleAccess },
      parsed.data,
    );
    res.json(data);
  } catch (error) {
    next(error);
  }
});

export default router;
