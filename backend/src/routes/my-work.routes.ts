import { Router, Response, NextFunction } from 'express';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { getMyWork } from '../services/my-work.service';
import { getUniversalPending } from '../services/universal-pending.service';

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

export default router;
