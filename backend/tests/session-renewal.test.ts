/** Sliding session: a PIN-login token in the last half of its life is swapped for a fresh one. */
import { describe, it, expect, vi } from 'vitest';
import jwt from 'jsonwebtoken';

vi.mock('../src/config/firebase', () => ({ verifyFirebaseToken: vi.fn() }));
vi.mock('../src/config/prisma', () => ({
  prisma: {
    user: { findUnique: vi.fn(async () => ({ id: 'u1', role: 'SUPERVISOR', isActive: true, termsAcceptedAt: new Date(), termsVersion: 'x', projectId: null, extraPermissions: [], moduleAccess: null })) },
    project: { findFirst: vi.fn(async () => null) },
  },
}));

import { authMiddleware } from '../src/middleware/auth';

const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const run = async (expiresIn: number) => {
  const token = jwt.sign({ userId: 'u1' }, SECRET, { expiresIn });
  const headers: Record<string, string> = {};
  const res = { setHeader: (k: string, v: string) => { headers[k] = v; }, status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  const next = vi.fn();
  await authMiddleware({ headers: { authorization: `Bearer ${token}` }, method: 'GET', path: '/x', body: {}, query: {} } as never, res as never, next);
  return { headers, res, next };
};

describe('session renewal', () => {
  it('hands out a fresh token when under half the life is left', async () => {
    const { headers } = await run(3 * 86400);
    expect(headers['x-refreshed-token']).toBeTruthy();
    const fresh = jwt.verify(headers['x-refreshed-token'], SECRET) as { exp: number };
    expect(fresh.exp - Date.now() / 1000).toBeGreaterThan(29 * 86400);
  });
  it('leaves a young token alone', async () => {
    const { headers } = await run(25 * 86400);
    expect(headers['x-refreshed-token']).toBeUndefined();
  });
});
