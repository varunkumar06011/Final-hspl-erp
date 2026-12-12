/**
 * Performance monitoring on the existing infrastructure (no new service).
 *
 * - Per request: number of database queries and total database time
 *   (AsyncLocalStorage + one Prisma `$use` timer). Exposed as a `Server-Timing`
 *   header, in the request log line, and in the in-memory stats below.
 * - Slow queries (> SLOW_QUERY_MS, default 300) are logged as `slow_query`
 *   with only `model.action` and duration. Arguments are never logged, so no
 *   record data or filters reach the logs.
 * - Rolling per-route statistics (count, avg, p95, max, queries per request)
 *   and cache hit/miss counters, read through `GET /api/perf` (admins only).
 *
 * Everything is in memory and bounded; nothing is written to the database.
 */
import { AsyncLocalStorage } from 'async_hooks';
import type { Request, Response, NextFunction } from 'express';
import { prisma } from '../../config/prisma';
import { logger } from '../../utils/logger';

interface RequestPerf {
  queries: number;
  dbMs: number;
}

const als = new AsyncLocalStorage<RequestPerf>();

const SLOW_QUERY_MS = Number(process.env.SLOW_QUERY_MS ?? 300);
const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_MS ?? 1000);
const MAX_ROUTES = 300;
const SAMPLES = 200;

interface RouteStat {
  count: number;
  totalMs: number;
  maxMs: number;
  queries: number;
  dbMs: number;
  errors: number;
  samples: number[];
  next: number;
}

const routes = new Map<string, RouteStat>();
const slowQueries = new Map<string, { count: number; maxMs: number; totalMs: number }>();
const caches = new Map<string, { hits: number; misses: number }>();
const startedAt = Date.now();
let totalQueries = 0;
let totalRequests = 0;
let inFlight = 0;
let peakInFlight = 0;

/** Current request's counters (undefined outside a request). */
export function currentRequestPerf(): RequestPerf | undefined {
  return als.getStore();
}

/** Count a cache lookup. `name` is a short constant such as 'authUser'. */
export function recordCache(name: string, hit: boolean): void {
  let c = caches.get(name);
  if (!c) caches.set(name, (c = { hits: 0, misses: 0 }));
  if (hit) c.hits++;
  else c.misses++;
}

let started = false;
/** Registers the Prisma timer once. Safe to call repeatedly. */
export function startPerfMonitor(): void {
  if (started) return;
  started = true;
  const client = prisma as unknown as {
    $use?: (fn: (params: { model?: string; action: string }, next: (p: unknown) => Promise<unknown>) => Promise<unknown>) => void;
  };
  if (typeof client.$use !== 'function') return;
  client.$use(async (params, next) => {
    const t0 = process.hrtime.bigint();
    try {
      return await next(params);
    } finally {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      totalQueries++;
      const store = als.getStore();
      if (store) {
        store.queries++;
        store.dbMs += ms;
      }
      if (ms >= SLOW_QUERY_MS) {
        const key = `${params.model ?? 'raw'}.${params.action}`;
        const s = slowQueries.get(key) ?? { count: 0, maxMs: 0, totalMs: 0 };
        s.count++;
        s.totalMs += ms;
        s.maxMs = Math.max(s.maxMs, ms);
        if (slowQueries.size < 200) slowQueries.set(key, s);
        logger.warn({ event: 'slow_query', query: key, durationMs: Math.round(ms) });
      }
    }
  });
}

function routeKey(req: Request): string {
  const pattern = req.route?.path;
  const base = req.baseUrl || '';
  // Unmatched paths are bucketed so ids / probes cannot grow the map.
  return `${req.method} ${pattern !== undefined ? base + (pattern === '/' ? '' : pattern) : base + ' (unmatched)'}`;
}

function percentile95(stat: RouteStat): number {
  if (stat.samples.length === 0) return 0;
  const sorted = [...stat.samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
}

/** Express middleware: mount before the routes (and before auth). */
export function perfMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.path === '/health') return next();
  const store: RequestPerf = { queries: 0, dbMs: 0 };
  const start = process.hrtime.bigint();
  inFlight++;
  peakInFlight = Math.max(peakInFlight, inFlight);

  // Server-Timing is visible in browser dev tools: total time, db time, query count.
  const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => Response;
  (res as unknown as { writeHead: (...args: unknown[]) => Response }).writeHead = (...args: unknown[]) => {
    if (!res.headersSent) {
      const total = Number(process.hrtime.bigint() - start) / 1e6;
      res.setHeader('Server-Timing', `app;dur=${total.toFixed(1)}, db;dur=${store.dbMs.toFixed(1)};desc="${store.queries} queries"`);
    }
    return writeHead(...args);
  };

  res.on('close', () => {
    inFlight--;
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    totalRequests++;
    const key = routeKey(req);
    let stat = routes.get(key);
    if (!stat) {
      if (routes.size >= MAX_ROUTES) return;
      stat = { count: 0, totalMs: 0, maxMs: 0, queries: 0, dbMs: 0, errors: 0, samples: [], next: 0 };
      routes.set(key, stat);
    }
    stat.count++;
    stat.totalMs += ms;
    stat.maxMs = Math.max(stat.maxMs, ms);
    stat.queries += store.queries;
    stat.dbMs += store.dbMs;
    if (res.statusCode >= 500) stat.errors++;
    if (stat.samples.length < SAMPLES) stat.samples.push(ms);
    else {
      stat.samples[stat.next] = ms;
      stat.next = (stat.next + 1) % SAMPLES;
    }
    if (ms >= SLOW_REQUEST_MS) {
      logger.warn({ event: 'slow_request', route: key, durationMs: Math.round(ms), queries: store.queries, dbMs: Math.round(store.dbMs) });
    }
  });

  als.run(store, next);
}

const round = (n: number) => Math.round(n * 10) / 10;

export function perfSnapshot() {
  const mem = process.memoryUsage();
  return {
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    requests: { total: totalRequests, inFlight, peakInFlight },
    database: { totalQueries, slowQueryThresholdMs: SLOW_QUERY_MS },
    memoryMb: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) },
    routes: [...routes.entries()]
      .map(([route, s]) => ({
        route,
        count: s.count,
        avgMs: round(s.totalMs / s.count),
        p95Ms: round(percentile95(s)),
        maxMs: round(s.maxMs),
        avgQueries: round(s.queries / s.count),
        avgDbMs: round(s.dbMs / s.count),
        errors: s.errors,
      }))
      .sort((a, b) => b.avgMs * b.count - a.avgMs * a.count)
      .slice(0, 100),
    slowQueries: [...slowQueries.entries()]
      .map(([query, s]) => ({ query, count: s.count, avgMs: round(s.totalMs / s.count), maxMs: round(s.maxMs) }))
      .sort((a, b) => b.maxMs - a.maxMs),
    caches: [...caches.entries()].map(([name, c]) => ({
      name,
      hits: c.hits,
      misses: c.misses,
      hitRate: c.hits + c.misses ? round((c.hits / (c.hits + c.misses)) * 100) : 0,
    })),
  };
}

/** Test helper. */
export function resetPerfStats(): void {
  routes.clear();
  slowQueries.clear();
  caches.clear();
  totalQueries = 0;
  totalRequests = 0;
}
