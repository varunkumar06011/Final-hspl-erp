/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Site photos: a description is required, it and the date of work can be corrected later
 * (only inside the user's project, never into the future), and a batch of photos sends
 * one notification. Auth, database, storage and push are faked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const { state } = vi.hoisted(() => ({ state: { updates: [] as any[], pushes: [] as any[] } }));
const ID = '11111111-1111-4111-8111-111111111111';

vi.mock('../src/config/prisma', () => ({
  prisma: {
    sitePhoto: {
      findFirst: vi.fn(async ({ where }: any) =>
        where.id === ID && where.projectId === 'p' ? { id: ID, caption: 'old', takenAt: new Date('2026-09-08') } : null,
      ),
      update: vi.fn(async ({ data }: any) => {
        state.updates.push(data);
        return { id: ID, ...data };
      }),
      create: vi.fn(async ({ data }: any) => ({ id: ID, ...data })),
    },
  },
}));
vi.mock('../src/middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: 'u1', role: 'SUPERVISOR', projectId: 'p', extraPermissions: [] };
    next();
  },
  requireProjectId: (req: any) => req.user.projectId,
}));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));
vi.mock('../src/services/storage.service', () => ({
  getStorageService: () => ({ upload: async () => ({ filePath: 'photos/a.png' }) }),
  serveFile: vi.fn(),
}));
vi.mock('../src/services/push.service', () => ({
  notifyAllHeads: vi.fn(async (_p: string, note: any) => {
    state.pushes.push(note);
  }),
}));

import router from '../src/routes/photo.routes';

const app = express().use(express.json()).use('/photos', router);
const upload = (fields: Record<string, string>) => {
  const req = request(app).post('/photos/upload');
  Object.entries(fields).forEach(([k, v]) => req.field(k, v));
  return req.attach('file', Buffer.from('x'), { filename: 'a.png', contentType: 'image/png' });
};

describe('site photos', () => {
  beforeEach(() => {
    state.updates = [];
    state.pushes = [];
  });

  it('refuses an upload without a description', async () => {
    expect((await upload({ caption: '   ' })).status).toBe(400);
  });

  it('only the first photo of a batch notifies', async () => {
    expect((await upload({ caption: 'Slab done' })).status).toBe(201);
    expect((await upload({ caption: 'Slab done', quiet: 'true' })).status).toBe(201);
    expect(state.pushes).toHaveLength(1);
  });

  it('corrects the description and the date of work', async () => {
    const res = await request(app).patch(`/photos/${ID}`).send({ caption: ' Slab done ', takenAt: '2026-10-05' });
    expect(res.status).toBe(200);
    expect(state.updates[0]).toEqual({ caption: 'Slab done', takenAt: new Date('2026-10-05') });
  });

  it('keeps the date when only the words change', async () => {
    await request(app).patch(`/photos/${ID}`).send({ caption: 'Slab done' });
    expect(state.updates[0]).toEqual({ caption: 'Slab done' });
  });

  it('refuses an empty description, a future date and a photo of another project', async () => {
    expect((await request(app).patch(`/photos/${ID}`).send({ caption: '' })).status).toBe(400);
    expect((await request(app).patch(`/photos/${ID}`).send({ caption: 'a', takenAt: '2999-01-01' })).status).toBe(400);
    const other = '22222222-2222-4222-8222-222222222222';
    expect((await request(app).patch(`/photos/${other}`).send({ caption: 'a' })).status).toBe(404);
    expect(state.updates).toHaveLength(0);
  });
});
