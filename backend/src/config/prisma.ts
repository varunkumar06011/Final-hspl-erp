import { PrismaClient } from '@prisma/client';

/**
 * Connection pool sizing. Prisma opens `num_cpus * 2 + 1` connections by default,
 * which is too few for a busy API on a many-core host and too many for a small
 * hosted database. If the connection string already carries `connection_limit`
 * / `pool_timeout` they win; otherwise `DB_CONNECTION_LIMIT` / `DB_POOL_TIMEOUT`
 * (seconds) from the environment are appended. With neither set nothing changes.
 */
function withPoolSettings(url: string | undefined): string | undefined {
  if (!url) return url;
  const limit = process.env.DB_CONNECTION_LIMIT;
  const timeout = process.env.DB_POOL_TIMEOUT;
  if (!limit && !timeout) return url;
  try {
    const u = new URL(url);
    if (limit && !u.searchParams.has('connection_limit') && Number(limit) > 0) u.searchParams.set('connection_limit', String(Number(limit)));
    if (timeout && !u.searchParams.has('pool_timeout') && Number(timeout) > 0) u.searchParams.set('pool_timeout', String(Number(timeout)));
    return u.toString();
  } catch {
    return url;
  }
}

const pooledUrl = withPoolSettings(process.env.DATABASE_URL);
const prismaClient = pooledUrl && pooledUrl !== process.env.DATABASE_URL
  ? new PrismaClient({ datasources: { db: { url: pooledUrl } } })
  : new PrismaClient();

export const prisma = prismaClient;
