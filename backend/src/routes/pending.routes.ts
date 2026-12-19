import { Router, Response, NextFunction } from 'express';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { getPending } from '../services/pending.service';

const router = Router();

// GET /api/pending — everything still waiting in the current project. Read-only,
// open to every signed-in user; each stage is filtered by what they may see.
router.get('/', authMiddleware, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const user = req.user!;
    res.json({ data: await getPending(requireProjectId(req), { role: user.role, extraPermissions: user.extraPermissions, moduleAccess: user.moduleAccess }) });
  } catch (error) {
    next(error);
  }
});

export default router;
