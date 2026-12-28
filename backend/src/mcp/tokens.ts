/**
 * Signed, stateless tickets for the connector: no new tables. The key is derived from JWT_SECRET, so a
 * connector token is never accepted by the app's own API, and the reverse.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { jwtSecret } from './config';

export type Kind = 'client' | 'code' | 'access' | 'refresh';
export const ACCESS_SECONDS = 60 * 60;
export const REFRESH_SECONDS = 30 * 24 * 60 * 60;

const key = () => createHmac('sha256', jwtSecret()).update('erp-mcp-v1').digest();
const mac = (data: string) => createHmac('sha256', key()).update(data).digest('base64url');

export function sign(kind: Kind, payload: object, seconds?: number): string {
  const exp = seconds ? Math.floor(Date.now() / 1000) + seconds : undefined;
  const body = Buffer.from(JSON.stringify({ ...payload, t: kind, j: randomUUID(), exp })).toString('base64url');
  return `${body}.${mac(body)}`;
}

/** The payload, or null when it was not signed here, is of another kind or has run out. */
export function verify<T>(kind: Kind, token: unknown): (T & { j: string; exp?: number }) | null {
  if (typeof token !== 'string' || token.length > 8000) return null;
  const [body, given, extra] = token.split('.');
  if (!body || !given || extra !== undefined) return null;
  const a = Buffer.from(mac(body));
  const b = Buffer.from(given);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const data = JSON.parse(Buffer.from(body, 'base64url').toString()) as T & { t: Kind; j: string; exp?: number };
  if (data.t !== kind || (data.exp !== undefined && data.exp < Date.now() / 1000)) return null;
  return data;
}

/** Changes when the person changes their PIN, which ends every connection they made. */
export const pinStamp = (pinHash: string | null) => mac(`pin:${pinHash ?? ''}`).slice(0, 22);

export function verifierMatches(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return createHash('sha256').update(verifier).digest('base64url') === challenge;
}

/** Remembers one-time tickets until they run out. Kept in memory: the server runs as one process. */
export class OnceStore {
  private seen = new Map<string, number>();

  has(id: string): boolean {
    const until = this.seen.get(id);
    return until !== undefined && until > Date.now();
  }

  add(id: string, seconds: number): void {
    if (this.seen.size > 5000) {
      for (const [k, until] of this.seen) if (until <= Date.now()) this.seen.delete(k);
    }
    this.seen.set(id, Date.now() + seconds * 1000);
  }
}
