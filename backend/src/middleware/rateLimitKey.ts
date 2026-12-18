import jwt from 'jsonwebtoken';
import type { Request } from 'express';

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';

/** Requests per 15 minutes: one signed-in person, versus everything from one address. */
export const USER_LIMIT = 3000;
export const IP_LIMIT = 500;

/**
 * Who a request counts against. A request with a valid app login token counts against that PERSON,
 * so a whole office or site sharing one WiFi address does not share one budget (every screen makes
 * ~25 requests, and a shared address ran out in minutes: everyone got 429 and saw no data).
 * Anything else (no token, expired or forged token, Firebase token) counts against its IP address,
 * with the smaller limit. The token is verified with the signing secret, so it cannot be faked
 * to escape the limit.
 */
export function rateLimitIdentity(req: Pick<Request, 'headers' | 'ip'>): { key: string; limit: number } {
  const header = req.headers.authorization;
  const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET) as { userId?: string };
      if (decoded?.userId) return { key: `u:${decoded.userId}`, limit: USER_LIMIT };
    } catch {
      /* not an app token: counted by address below */
    }
  }
  return { key: `ip:${req.ip ?? 'unknown'}`, limit: IP_LIMIT };
}
