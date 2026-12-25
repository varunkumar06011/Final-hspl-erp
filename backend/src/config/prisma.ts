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

/**
 * Join loading. By default Prisma loads every `include` / nested `select` with its own query, one
 * after another (a read of a request with its lines, vendor, workflow and steps is ~10 round trips).
 * With the database far from the server each round trip costs ~300 ms, so those reads took seconds.
 * `relationLoadStrategy: 'join'` asks for the whole tree in ONE SQL query with the same result.
 *
 * - Applied to reads only (find*), and only when they load relations.
 * - A query that sets its own `relationLoadStrategy` is left alone.
 * - If Prisma rejects the join form for some argument combination (a validation error), the original
 *   query is run unchanged, so no read can fail because of this.
 * - `PRISMA_JOIN_LOADING=off` switches it off without a deploy. Off under vitest (Prisma is mocked).
 */
const JOIN_READ_ACTIONS = new Set(['findMany', 'findFirst', 'findUnique', 'findFirstOrThrow', 'findUniqueOrThrow']);

type ReadArgs = { include?: unknown; select?: Record<string, unknown>; relationLoadStrategy?: string };

export function loadsRelations(args: ReadArgs | undefined): boolean {
  if (!args) return false;
  if (args.include) return true;
  const select = args.select;
  if (!select || typeof select !== 'object') return false;
  // `field: true` is a plain column; an object value is a relation (or `_count`).
  return Object.values(select).some((v) => typeof v === 'object' && v !== null);
}

export function isJoinRejection(err: unknown): boolean {
  const e = err as { name?: string; message?: string } | null;
  if (!e) return false;
  if (e.name === 'PrismaClientValidationError') return true;
  return typeof e.message === 'string' && /relationLoadStrategy/i.test(e.message);
}

type JoinMiddleware = (
  params: { model?: string; action: string; args?: ReadArgs },
  next: (params: { model?: string; action: string; args?: ReadArgs }) => Promise<unknown>,
) => Promise<unknown>;

export const joinLoadingMiddleware: JoinMiddleware = async (params, next) => {
  if (!params.model || !JOIN_READ_ACTIONS.has(params.action) || params.args?.relationLoadStrategy || !loadsRelations(params.args)) {
    return next(params);
  }
  try {
    return await next({ ...params, args: { ...params.args, relationLoadStrategy: 'join' } });
  } catch (err) {
    if (isJoinRejection(err)) return next(params);
    throw err;
  }
};

function enableJoinLoading(client: unknown): void {
  const c = client as { $use?: (fn: JoinMiddleware) => void };
  if (process.env.PRISMA_JOIN_LOADING === 'off' || process.env.VITEST) return;
  if (typeof c.$use !== 'function') return;
  c.$use(joinLoadingMiddleware);
}

// Registered first, so every other hook sees the final arguments.
enableJoinLoading(prismaClient);

export const prisma = prismaClient;
