/**
 * What the API limiter has seen, for admins (GET /api/perf) and for the log line written when it refuses
 * a request: per person / address, which endpoints they hit most in the current 15 minute window.
 * In memory only, bounded, no record data (paths have ids replaced).
 */
const WINDOW_MS = 15 * 60 * 1000;
const MAX_KEYS = 2000;
const MAX_PATHS_PER_KEY = 60;
const MAX_BLOCKED = 50;

interface KeyStats {
  total: number;
  paths: Map<string, number>;
}

let windowStart = Date.now();
let perWho = new Map<string, KeyStats>();
const blocked: { at: string; who: string; method: string; path: string; limit: number }[] = [];

/** `/purchase-orders/<uuid>/approve` -> `/purchase-orders/:id/approve` */
export function normalizePath(path: string): string {
  return path
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/\d+(?=\/|$)/g, '/:n');
}

function roll(now: number): void {
  if (now - windowStart >= WINDOW_MS) {
    windowStart = now;
    perWho = new Map();
  }
}

export function noteRequest(who: string, method: string, path: string, now = Date.now()): void {
  roll(now);
  let s = perWho.get(who);
  if (!s) {
    if (perWho.size >= MAX_KEYS) return;
    s = { total: 0, paths: new Map() };
    perWho.set(who, s);
  }
  s.total += 1;
  const p = `${method} ${normalizePath(path)}`;
  if (s.paths.has(p) || s.paths.size < MAX_PATHS_PER_KEY) s.paths.set(p, (s.paths.get(p) ?? 0) + 1);
}

export function topPaths(who: string, n = 6): { path: string; count: number }[] {
  const s = perWho.get(who);
  if (!s) return [];
  return [...s.paths.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([path, count]) => ({ path, count }));
}

export function noteBlocked(who: string, method: string, path: string, limit: number): void {
  blocked.push({ at: new Date().toISOString(), who, method, path: normalizePath(path), limit });
  if (blocked.length > MAX_BLOCKED) blocked.shift();
}

export function rateLimitSnapshot(top = 20) {
  roll(Date.now());
  return {
    windowStartedAt: new Date(windowStart).toISOString(),
    windowMinutes: WINDOW_MS / 60000,
    busiest: [...perWho.entries()]
      .sort((a, b) => b[1].total - a[1].total)
      .slice(0, top)
      .map(([who, s]) => ({ who, total: s.total, top: topPaths(who, 8) })),
    recentlyBlocked: [...blocked].reverse(),
  };
}

/** Test helper. */
export function resetRateLimitStatsForTests(): void {
  windowStart = Date.now();
  perWho = new Map();
  blocked.length = 0;
}
