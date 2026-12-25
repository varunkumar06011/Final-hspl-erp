import jwt from 'jsonwebtoken';
import type { Request } from 'express';

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';

/**
 * Requests per 15 minutes.
 *  - READ: a signed-in person viewing lists, dashboards, My Work. Only a circuit breaker for a client
 *    stuck in a loop; normal use (even an office sharing one WiFi address) never gets near it.
 *  - WRITE: a signed-in person saving things.
 *  - ANONYMOUS: no valid token, counted by address (login guessing, scanners).
 */
export const READ_LIMIT = 20000;
export const WRITE_LIMIT = 3000;
export const ANONYMOUS_LIMIT = 3000;

export interface RateIdentity {
  key: string;
  limit: number;
  /** Who the counter belongs to: a person (`u:<id>`) or an address (`ip:<ip>`). */
  who: string;
  authed: boolean;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Who a request counts against. A request with a valid app login token counts against that PERSON,
 * so a whole office or site sharing one WiFi address does not share one budget. The token is verified
 * with the signing secret, so it cannot be faked to escape the limit. Anything else (no token, expired
 * or forged token, Firebase token) counts against its address with the small limit.
 */
export function rateLimitIdentity(req: Pick<Request, 'headers' | 'ip' | 'method'>): RateIdentity {
  const header = req.headers.authorization;
  const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET) as { userId?: string };
      if (decoded?.userId) {
        const read = SAFE_METHODS.has((req.method ?? 'GET').toUpperCase());
        const who = `u:${decoded.userId}`;
        return { key: `${who}:${read ? 'read' : 'write'}`, limit: read ? READ_LIMIT : WRITE_LIMIT, who, authed: true };
      }
    } catch {
      /* not an app token: counted by address below */
    }
  }
  const who = `ip:${req.ip ?? 'unknown'}`;
  return { key: who, limit: ANONYMOUS_LIMIT, who, authed: false };
}
