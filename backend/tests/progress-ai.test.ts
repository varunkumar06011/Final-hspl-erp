/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Construction Progress AI: it looks at its own photos (each only once), the notes sent to
 * the model, the cleaned-up answer, and the route's cost guards (nothing new reuses the last
 * answer, cooldown, no key, no photos). Auth, database, storage and the AI are faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const { state } = vi.hoisted(() => ({
  state: { photos: [] as any[], key: 'k' as string | undefined, role: 'SUPERVISOR', extra: [] as string[] },
}));

vi.mock('../src/config/env', () => ({
  env: {
    get OPENAI_API_KEY() {
      return state.key;
    },
  },
}));
vi.mock('../src/config/prisma', () => ({
  prisma: {
    progressAiPhoto: {
      findMany: vi.fn(async () => state.photos),
      update: vi.fn(async ({ where, data }: any) => Object.assign(state.photos.find((p) => p.id === where.id), data)),
    },
    project: { findUnique: vi.fn(async () => ({ name: 'Test Hospital' })) },
  },
}));
vi.mock('../src/services/storage.service', () => ({
  getStorageService: () => ({ getFile: vi.fn(async () => Buffer.from('file')) }),
  serveFile: vi.fn(),
}));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));
vi.mock('sharp', () => {
  const chain: any = { rotate: () => chain, resize: () => chain, jpeg: () => chain, toBuffer: async () => Buffer.from('jpg') };
  return { default: () => chain };
});
vi.mock('../src/middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: 'u1', role: state.role, projectId: 'p1', extraPermissions: state.extra };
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
let looks: any[] = [];
beforeEach(() => {
  resetProgressCache();
  calls = [];
  state.key = 'k';
  state.role = 'SUPERVISOR';
  state.extra = [];
  looks = [];
  state.photos = [
    { id: 'a', imageUrl: 'a.jpg', aiNote: 'Bhumi puja', takenAt: new Date('2026-09-08T05:00:00Z') },
    { id: 'b', imageUrl: 'b.jpg', aiNote: '50 pile holes dug', takenAt: new Date('2026-10-05T05:00:00Z') },
  ];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      const images = Array.isArray(body.messages[1].content) ? body.messages[1].content.length : 0;
      (images ? looks : calls).push(body);
      const content = images ? { notes: Array.from({ length: images }, (_, i) => `Seen ${i + 1}`) } : answer;
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }) };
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

describe('who sees the AI answers', () => {
  it('lets supervisors, every admin role and super admins in', async () => {
    for (const role of ['SUPERVISOR', 'ADMIN', 'ADMIN_2', 'ADMIN_3']) {
      state.role = role;
      expect((await request(app).get('/progress-ai')).status, role).toBe(200);
    }
    state.role = 'PROJECT_HEAD';
    state.extra = ['*'];
    expect((await request(app).get('/progress-ai')).status).toBe(200);
  });

  it('refuses everyone else, without calling the AI', async () => {
    await request(app).post('/progress-ai').send({});
    for (const role of ['SITE_SUPERVISOR', 'ACCOUNTANT', 'PROJECT_HEAD', 'HEAD_OF_CONSTRUCTION', 'ACCOUNTS_HEAD']) {
      state.role = role;
      const seen = await request(app).get('/progress-ai');
      expect(seen.status, role).toBe(403);
      expect(seen.body.result).toBeUndefined();
      expect((await request(app).post('/progress-ai').send({})).status, role).toBe(403);
    }
    expect(calls).toHaveLength(1);
  });
});

describe('GET /progress-ai', () => {
  it('has no answer before the first ask and never calls the AI', async () => {
    const res = await request(app).get('/progress-ai');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: true, photos: 2, unread: 0, result: null, stale: false });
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
    expect(user).toContain('2026-10-05 | - | - | 50 pile holes dug');
    expect(looks).toHaveLength(0);
    expect(calls[0].response_format.type).toBe('json_schema');
  });

  it('reuses the answer while the photos are unchanged, and marks it stale after a change', async () => {
    await request(app).post('/progress-ai').send({});
    const again = await request(app).post('/progress-ai').send({});
    expect(again.body.unchanged).toBe(true);
    expect(calls).toHaveLength(1);

    state.photos.push({ id: 'c', imageUrl: 'c.jpg', aiNote: null, takenAt: new Date('2026-10-20T05:00:00Z') });
    const seen = await request(app).get('/progress-ai');
    expect(seen.body.stale).toBe(true);
    expect(seen.body.result).not.toBeNull();
  });

  it('makes a project wait between real asks', async () => {
    await request(app).post('/progress-ai').send({});
    state.photos.push({ id: 'c', imageUrl: 'c.jpg', aiNote: null, takenAt: new Date('2026-10-21T05:00:00Z') });
    const res = await request(app).post('/progress-ai').send({});
    expect(res.status).toBe(429);
    expect(calls).toHaveLength(1);
    expect(COOLDOWN_MS).toBeGreaterThan(0);
  });

  it('says what is missing instead of calling the AI', async () => {
    state.photos = [];
    expect((await request(app).post('/progress-ai').send({})).status).toBe(400);
    state.photos = [{ id: 'a', imageUrl: 'a.jpg', aiNote: 'Slab', takenAt: new Date() }];
    state.key = undefined;
    expect((await request(app).post('/progress-ai').send({})).status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  it('looks at each new photo once, keeps what it saw, and answers from that', async () => {
    state.photos = Array.from({ length: 7 }, (_, i) => ({ id: `n${i}`, imageUrl: `n${i}.jpg`, aiNote: null, takenAt: new Date('2026-10-05T05:00:00Z') }));
    const res = await request(app).post('/progress-ai').send({});
    expect(res.body).toMatchObject({ photos: 7, unread: 0 });
    expect(looks.map((l) => l.messages[1].content.length)).toEqual([5, 2]);
    expect(looks[0].messages[1].content[0].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
    expect(state.photos.every((p) => p.aiNote)).toBe(true);
    expect(calls[0].messages[1].content).toContain('Seen 1');

    await request(app).post('/progress-ai').send({});
    expect(looks).toHaveLength(2);
  });

  it("gives the AI the uploader's description along with what it saw", async () => {
    state.photos = [{ id: 'a', imageUrl: 'a.jpg', caption: 'Block B footing', aiNote: 'Steel tied', takenAt: new Date('2026-10-05T05:00:00Z') }];
    await request(app).post('/progress-ai').send({});
    expect(calls[0].messages[1].content).toContain('Steel tied Staff wrote: Block B footing');
  });

  it('passes on a provider failure with a plain message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 429, text: async () => 'insufficient_quota' })));
    const res = await request(app).post('/progress-ai').send({});
    expect(res.status).toBe(429);
    expect(res.body.error).toContain('run out of credit');
  });
});
