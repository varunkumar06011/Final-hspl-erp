import { Router, Response } from 'express';
import { Permission } from '@hospital-erp/shared';
import { authMiddleware, AuthenticatedRequest } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { perfSnapshot } from '../services/perf/perfMonitor';

const router = Router();

// Rolling in-memory performance statistics (per-route latency, queries per request,
// slow queries, cache hit rates). Admin only; contains no record data.
router.get('/', authMiddleware, rbacMiddleware(Permission.MANAGE_PROJECTS), (_req: AuthenticatedRequest, res: Response) => {
  res.json(perfSnapshot());
});

export default router;
