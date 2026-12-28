/**
 * Every /api route of the app, read from the Express routers, and what the connector may do with each.
 */
import apiRoutes from '../routes';

export type Access = 'full' | 'read' | 'hidden';
export interface Route {
  method: string;
  /** As declared, such as /vendors/:id. */
  path: string;
  area: string;
  pattern: RegExp;
  access: Access;
  /** Zod schema of validateMiddleware, when the route declares one. */
  schema?: unknown;
  takesFile: boolean;
}

/** Sign-in, PINs, signatures and server-to-server routes stay in the app. */
const HIDDEN: RegExp[] = [
  /^\/auth\/(verify|register|dev-login|check-pin|pin-login|set-pin|change-pin|switch-project)$/,
  /^\/(integrations|perf|assistant)(\/|$)/,
  /^\/documents\/pin(\/|$)/,
  /^\/documents\/:[^/]+\/(unlock|lock)$/,
  /^\/settings\/signature$/,
  /^\/notifications\/subscribe$/,
];
/** Readable, but changed only in the app: accounts, permissions, sign-in number and payee bank accounts. */
const READ_ONLY: RegExp[] = [
  /^\/auth\//,
  /^\/module-access(\/|$)/,
  /^\/settings\/profile$/,
  /^\/vendors\/:[^/]+\/bank-accounts(\/|$)/,
];

const READS = new Set(['GET']);

export function accessFor(method: string, path: string): Access {
  if (HIDDEN.some((r) => r.test(path))) return 'hidden';
  // POST /data-query is a read, offered through its own tool.
  if (path === '/data-query') return 'hidden';
  if (!READS.has(method) && READ_ONLY.some((r) => r.test(path))) return 'hidden';
  if (READ_ONLY.some((r) => r.test(path))) return 'read';
  return 'full';
}

/** Routes that move money, approve, cancel or delete: the person should say yes to these first. */
export const isSerious = (method: string, path: string) =>
  method === 'DELETE' || /(approve|reject|pay|finali[sz]e|cancel|submit|post|send|reverse|void|disburse|release|close|settle|bulk)/i.test(path);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function toPattern(path: string): RegExp {
  const parts = path.split('/').filter(Boolean).map((seg) => (seg.startsWith(':') ? '[^/]+' : seg === '*' ? '.*' : escapeRe(seg)));
  return new RegExp(`^/${parts.join('/')}$`);
}

/** The fixed path a router was mounted at, from the regular expression Express keeps. */
function mountPath(regexp: RegExp): string {
  const m = /^\^\\\/(.*?)\\\/\?\(\?=\\\/\|\$\)/.exec(regexp.source);
  return m ? `/${m[1]!.replace(/\\(.)/g, '$1')}` : '';
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function walk(router: any, prefix: string, out: Route[], seen: Set<string>): void {
  for (const layer of router.stack ?? []) {
    if (!layer.route) {
      if (layer.handle?.stack) walk(layer.handle, prefix + mountPath(layer.regexp), out, seen);
      continue;
    }
    const handlers: any[] = layer.route.stack.map((l: any) => l.handle);
    for (const declared of [layer.route.path].flat()) {
      if (typeof declared !== 'string') continue;
      const path = `${prefix}${declared === '/' ? '' : declared}` || '/';
      for (const method of Object.keys(layer.route.methods).map((m) => m.toUpperCase())) {
        const key = `${method} ${path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          method,
          path,
          area: path.split('/')[1] ?? '',
          pattern: toPattern(path),
          access: accessFor(method, path),
          schema: handlers.find((h) => h?.zodSchema)?.zodSchema,
          takesFile: handlers.some((h) => h?.name === 'multerMiddleware'),
        });
      }
    }
  }
}

let cache: Route[] | undefined;
/** In Express's own order, so the first match here is the route that will answer. */
export function catalog(): Route[] {
  if (!cache) {
    const out: Route[] = [];
    walk(apiRoutes, '', out, new Set());
    cache = out;
  }
  return cache;
}

/** Only plain paths made of names and ids get through: no dots-segments, encodings, queries or slashes tricks. */
export function cleanPath(input: string): string {
  const path = input.trim().replace(/^\/api(?=\/)/, '').replace(/(?<=.)\/+$/, '');
  const ok = path.startsWith('/') && path.length <= 300
    && path.slice(1).split('/').every((s) => s !== '' && s !== '.' && s !== '..' && /^[A-Za-z0-9 _.~:@+,()&'-]+$/.test(s));
  if (!ok) throw new Error('Give a plain path such as /vendors or /invoices/<id>, with filters in "query".');
  return path;
}

export function resolve(method: string, input: string): { route: Route; path: string } {
  const path = cleanPath(input);
  const route = catalog().find((r) => r.method === method && r.pattern.test(path));
  if (!route) throw new Error(`There is no ${method} ${path}. Use list_actions.`);
  if (route.access === 'hidden') throw new Error(`${method} ${route.path} is not offered here. Do it in the ERP app.`);
  return { route, path: path.split('/').map((s) => encodeURIComponent(s)).join('/') };
}
