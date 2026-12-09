/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Construction Progress AI: the notes sent to the model, the cleaned-up answer, and the
 * route's cost guards (unchanged photos reuse the last answer, cooldown, no key, nothing to read).
 * Auth, database and the AI provider are faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const { state } = vi.hoisted(() => ({ state: { photos: [] as any[], key: 'k' as string | undefined } }));

vi.mock('../src/config/env', () => ({
  env: {
    get OPENAI_API_KEY() {
      return state.key;
    },
  },
}));
vi.mock('../src/config/prisma', () => ({
  prisma: {
    sitePhoto: { findMany: vi.fn(async () => state.photos) },
    project: { findUnique: vi.fn(async () => ({ name: 'Test Hospital' })) },
  },
}));
vi.mock('../src/middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: 'u1', role: 'SUPERVISOR', projectId: 'p1', extraPermissions: [] };
    next();
  },
  requireProjectId: (req: any) => req.user.projectId,
}));

import router from '../src/routes/progress-ai.routes';
import {
  buildEntries,
  normalizeProgress,
  resetProgressCache,
  COOLDOWN_MS,
} from '../src/services/progress-ai.service';

const app = express().use(express.json()).use('/progress-ai', router);

const answer = {
  summary: 'Pile work is going on.',
  stage: 'Foundation: piling',
  areas: [
    { name: 'Bhumi puja', status: 'DONE', note: '8 Sep' },
    { name: 'Pile holes', status: 'IN_PROGRESS', note: '50 holes dug' },
  ],
  next: [{ step: 'Pile caps', why: 'They follow piling' }],
  watch: [],
};

let calls: any[] = [];
beforeEach(() => {
  resetProgressCache();
  calls = [];
  state.key = 'k';
  state.photos = [
    { caption: 'Bhumi puja', zone: 'Site', tag: 'DURING', takenAt: new Date('2026-09-08T05:00:00Z') },
    { caption: '50 pile holes dug', zone: null, tag: 'DURING', takenAt: new Date('2026-10-05T05:00:00Z') },
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: any) => {
      calls.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(answer) } }] }) };
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('notes sent to the model', () => {
  it('lists words only, oldest first, one line per distinct note', () => {
    const lines = buildEntries([
      { caption: ' Slab  done ', zone: 'Block A', tag: 'DURING', takenAt: '2026-10-06T05:00:00Z' },
      { caption: 'Slab done', zone: 'Block A', tag: 'DURING', takenAt: '2026-10-06T09:00:00Z' },
      { caption: 'Footing', zone: null, tag: null, takenAt: '2026-10-01T05:00:00Z' },
      { caption: '   ', zone: 'x', tag: 'DURING', takenAt: '2026-10-02T05:00:00Z' },
      { caption: null, zone: null, tag: null, takenAt: '2026-10-03T05:00:00Z' },
    ]);
    expect(lines).toEqual(['2026-10-01 | - | - | Footing', '2026-10-06 | DURING | Block A | Slab done']);
  });

  it('keeps the start and the latest notes of a very long history', () => {
    const photos = Array.from({ length: 500 }, (_, i) => ({
      caption: `work ${i}`,
      zone: null,
      tag: null,
      takenAt: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000),
    }));
    const lines = buildEntries(photos);
    expect(lines).toHaveLength(400);
    expect(lines[0]).toContain('work 0');
    expect(lines[399]).toContain('work 499');
  });
});

describe('answer clean-up', () => {
  it('trims, limits and repairs a messy answer', () => {
    const r = normalizeProgress({
      summary: '  ok  ',
      areas: [{ name: '', status: 'DONE' }, { name: 'A', status: 'weird' }],
      next: [{ step: '', why: 'x' }, { step: 'B' }],
      watch: ['  w ', 5, ''],
    });
    expect(r.summary).toBe('ok');
    expect(r.areas).toEqual([{ name: 'A', status: 'DONE', note: '' }]);
    expect(r.next).toEqual([{ step: 'B', why: '' }]);
    expect(r.watch).toEqual(['w']);
  });
});

describe('GET /progress-ai', () => {
  it('has no answer before the first ask and never calls the AI', async () => {
    const res = await request(app).get('/progress-ai');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: true, notes: 2, result: null, stale: false });
    expect(calls).toHaveLength(0);
  });
});

describe('POST /progress-ai', () => {
  it('asks the AI with the notes, in the chosen language, and returns the answer', async () => {
    const res = await request(app).post('/progress-ai').send({ lang: 'te' });
    expect(res.status).toBe(200);
    expect(res.body.result.stage).toBe('Foundation: piling');
    expect(calls).toHaveLength(1);
    const [system, user] = calls[0].messages.map((m: any) => m.content);
    expect(system).toContain('Telugu');
    expect(system).toContain('Test Hospital');
    expect(user).toContain('2026-10-05 | DURING | - | 50 pile holes dug');
    expect(calls[0].response_format.type).toBe('json_schema');
  });

  it('reuses the answer while the photos are unchanged, and marks it stale after a change', async () => {
    await request(app).post('/progress-ai').send({});
    const again = await request(app).post('/progress-ai').send({});
    expect(again.body.unchanged).toBe(true);
    expect(calls).toHaveLength(1);

    state.photos.push({ caption: 'Pile caps started', zone: null, tag: 'DURING', takenAt: new Date('2026-10-20T05:00:00Z') });
    const seen = await request(app).get('/progress-ai');
    expect(seen.body.stale).toBe(true);
    expect(seen.body.result).not.toBeNull();
  });

  it('makes a project wait between real asks', async () => {
    await request(app).post('/progress-ai').send({});
    state.photos.push({ caption: 'More work', zone: null, tag: null, takenAt: new Date('2026-10-21T05:00:00Z') });
    const res = await request(app).post('/progress-ai').send({});
    expect(res.status).toBe(429);
    expect(calls).toHaveLength(1);
    expect(COOLDOWN_MS).toBeGreaterThan(0);
  });

  it('says what is missing instead of calling the AI', async () => {
    state.photos = [{ caption: '  ', zone: null, tag: null, takenAt: new Date() }];
    expect((await request(app).post('/progress-ai').send({})).status).toBe(400);
    state.photos = [{ caption: 'Slab', zone: null, tag: null, takenAt: new Date() }];
    state.key = undefined;
    expect((await request(app).post('/progress-ai').send({})).status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  it('passes on a provider failure with a plain message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 429, text: async () => 'insufficient_quota' })));
    const res = await request(app).post('/progress-ai').send({});
    expect(res.status).toBe(429);
    expect(res.body.error).toContain('run out of credit');
  });
});
