/** The API limiter: signed-in people count on their own with generous limits; anonymous traffic by address, strictly. */
import { describe, it, expect, beforeEach } from 'vitest';
import jwt from 'jsonwebtoken';
import { rateLimitIdentity, READ_LIMIT, WRITE_LIMIT, ANONYMOUS_LIMIT } from '../src/middleware/rateLimitKey';
import { noteRequest, noteBlocked, topPaths, normalizePath, rateLimitSnapshot, resetRateLimitStatsForTests } from '../src/services/rate-limit-stats';

const secret = process.env.JWT_SECRET || 'dev-secret-change-me';
const req = (authorization: string | undefined, method = 'GET', ip = '10.0.0.1') => ({ headers: { authorization }, ip, method }) as never;
const bearer = (userId: string, s = secret) => `Bearer ${jwt.sign({ userId }, s)}`;

describe('rateLimitIdentity', () => {
  it('counts two people on the same address separately', () => {
    expect(rateLimitIdentity(req(bearer('u1'))).key).toBe('u:u1:read');
    expect(rateLimitIdentity(req(bearer('u2'))).key).toBe('u:u2:read');
  });
  it('gives a signed-in person a very high read limit and a normal write limit, counted apart', () => {
    const read = rateLimitIdentity(req(bearer('u1'), 'GET'));
    const write = rateLimitIdentity(req(bearer('u1'), 'POST'));
    expect(read.limit).toBe(READ_LIMIT);
    expect(write.limit).toBe(WRITE_LIMIT);
    expect(read.key).not.toBe(write.key);
    expect(read.who).toBe(write.who);
  });
  it('counts a request with no token by address with the strict limit', () => {
    expect(rateLimitIdentity(req(undefined))).toMatchObject({ key: 'ip:10.0.0.1', limit: ANONYMOUS_LIMIT, authed: false });
  });
  it('does not let a forged or foreign token escape the address limit', () => {
    expect(rateLimitIdentity(req(bearer('u1', 'another-secret'))).key).toBe('ip:10.0.0.1');
    expect(rateLimitIdentity(req('Bearer not-a-jwt')).limit).toBe(ANONYMOUS_LIMIT);
  });
});

describe('rate limit stats', () => {
  beforeEach(resetRateLimitStatsForTests);

  it('replaces ids in paths so counts group by endpoint', () => {
    expect(normalizePath('/purchase-orders/3f2b8c1e-1a2b-4c3d-8e9f-0123456789ab/approve')).toBe('/purchase-orders/:id/approve');
    expect(normalizePath('/chat/12/read')).toBe('/chat/:n/read');
  });
  it('shows what a person hit most, so a refusal can be explained', () => {
    for (let i = 0; i < 5; i++) noteRequest('u:a', 'GET', '/my-work');
    for (let i = 0; i < 2; i++) noteRequest('u:a', 'GET', '/pos');
    noteRequest('u:b', 'GET', '/pos');
    expect(topPaths('u:a')[0]).toEqual({ path: 'GET /my-work', count: 5 });
    const snap = rateLimitSnapshot();
    expect(snap.busiest[0]).toMatchObject({ who: 'u:a', total: 7 });
  });
  it('remembers the most recent refusals, newest first', () => {
    noteBlocked('ip:1', 'GET', '/a', 500);
    noteBlocked('u:b', 'POST', '/b', 1500);
    expect(rateLimitSnapshot().recentlyBlocked.map((b) => b.who)).toEqual(['u:b', 'ip:1']);
  });
});
