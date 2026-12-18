import { Router, Response } from 'express';
import { Permission } from '@hospital-erp/shared';
import { authMiddleware, AuthenticatedRequest } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { perfSnapshot } from '../services/perf/perfMonitor';
import { rateLimitSnapshot } from '../services/rate-limit-stats';
import { prisma } from '../config/prisma';

const router = Router();

// Rolling in-memory performance statistics (per-route latency, queries per request,
// slow queries, cache hit rates). Admin only; contains no record data.
router.get('/', authMiddleware, rbacMiddleware(Permission.MANAGE_PROJECTS), async (_req: AuthenticatedRequest, res: Response) => {
  // `rateLimit` shows who sent the most requests in the last 15 minutes and to which endpoints (names added here).
  const rl = rateLimitSnapshot();
  const ids = [...new Set([...rl.busiest.map((b) => b.who), ...rl.recentlyBlocked.map((b) => b.who)])]
    .filter((w) => w.startsWith('u:'))
    .map((w) => w.slice(2));
  const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : [];
  const names = new Map(users.map((u) => [`u:${u.id}`, u.name]));
  const named = <T extends { who: string }>(rows: T[]) => rows.map((r) => ({ ...r, name: names.get(r.who) ?? null }));
  res.json({ ...perfSnapshot(), rateLimit: { ...rl, busiest: named(rl.busiest), recentlyBlocked: named(rl.recentlyBlocked) } });
});

export default router;
