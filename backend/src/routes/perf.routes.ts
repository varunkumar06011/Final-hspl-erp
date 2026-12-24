import { Router, Response } from 'express';
import { Permission } from '@hospital-erp/shared';
import { authMiddleware, AuthenticatedRequest } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { perfSnapshot } from '../services/perf/perfMonitor';
import { rateLimitSnapshot } from '../services/rate-limit-stats';
import { prisma } from '../config/prisma';

const router = Router();

/**
 * Time of one trip to the database and back, in ms (best of 5 tiny queries), and the pool size in use.
 * Same region: about 1-3 ms. Every query of every screen pays this at least once.
 */
async function databaseDistance() {
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    const start = process.hrtime.bigint();
    await prisma.$queryRaw`SELECT 1`;
    times.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  let connectionLimit: string | null = null;
  try {
    connectionLimit = new URL(process.env.DATABASE_URL ?? '').searchParams.get('connection_limit');
  } catch {
    /* not a URL: leave it unknown */
  }
  return {
    roundTripMs: Math.round(Math.min(...times) * 10) / 10,
    // null = not set, so Prisma uses (CPU count x 2) + 1
    connectionLimit: Number(connectionLimit ?? process.env.DB_CONNECTION_LIMIT) || null,
    serverRegion: process.env.RAILWAY_REPLICA_REGION ?? null,
  };
}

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
  const distance = await databaseDistance().catch(() => null);
  res.json({ ...perfSnapshot(), databaseDistance: distance, rateLimit: { ...rl, busiest: named(rl.busiest), recentlyBlocked: named(rl.recentlyBlocked) } });
});

export default router;
