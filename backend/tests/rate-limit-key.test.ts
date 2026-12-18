/** The API limiter counts a signed-in person on their own, so a shared office address cannot lock everyone out. */
import { describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';
import { rateLimitIdentity, USER_LIMIT, IP_LIMIT } from '../src/middleware/rateLimitKey';

const secret = process.env.JWT_SECRET || 'dev-secret-change-me';
const req = (authorization: string | undefined, ip = '10.0.0.1') => ({ headers: { authorization }, ip }) as never;

describe('rateLimitIdentity', () => {
  it('counts two people on the same address separately, with the larger limit', () => {
    const a = rateLimitIdentity(req(`Bearer ${jwt.sign({ userId: 'u1' }, secret)}`));
    const b = rateLimitIdentity(req(`Bearer ${jwt.sign({ userId: 'u2' }, secret)}`));
    expect(a.key).toBe('u:u1');
    expect(b.key).toBe('u:u2');
    expect(a.limit).toBe(USER_LIMIT);
  });
  it('counts a request with no token by address, with the smaller limit', () => {
    expect(rateLimitIdentity(req(undefined))).toEqual({ key: 'ip:10.0.0.1', limit: IP_LIMIT });
  });
  it('does not let a forged or foreign token escape the address limit', () => {
    expect(rateLimitIdentity(req(`Bearer ${jwt.sign({ userId: 'u1' }, 'another-secret')}`)).key).toBe('ip:10.0.0.1');
    expect(rateLimitIdentity(req('Bearer not-a-jwt')).limit).toBe(IP_LIMIT);
  });
});
