/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Photo intake end to end with the database, storage and OpenAI faked: the pipeline (file rules, model
 * look, kept / review / ignored, duplicates), the signed WhatsApp webhook, the bridge token door,
 * and the managers' review actions.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import sharp from 'sharp';
import { createHash, createHmac } from 'crypto';

const { state } = vi.hoisted(() => ({
  state: {
    role: 'SUPERVISOR',
    settings: { id: 's1', projectId: 'p1', enabled: true, uploaderUserId: 'u9', bridgeTokenHash: null as string | null, cloudPhoneNumberId: '1555', cloudGroupId: null as string | null },
    rows: [] as any[],
    photos: [] as any[],
    uploaded: [] as string[],
    deleted: [] as string[],
    ai: { category: 'WORK', confidence: 0.95, sharp: true, reason: 'columns' } as any,
    aiCalls: 0,
  },
}));

vi.mock('../src/config/env', () => ({
  env: { OPENAI_API_KEY: 'sk-test', WHATSAPP_VERIFY_TOKEN: 'verify-me', WHATSAPP_APP_SECRET: 'app-secret', WHATSAPP_ACCESS_TOKEN: 'tok', WHATSAPP_GRAPH_VERSION: 'v21.0', FRONTEND_URL: 'https://erp.test', NODE_ENV: 'test' },
}));
vi.mock('../src/config/prisma', () => {
  const match = (row: any, where: any): boolean => {
    if (where.OR) return where.OR.some((w: any) => match(row, w));
    return Object.entries(where).every(([k, v]) => row[k] === v);
  };
  const prisma: any = {
    progressIntakeSettings: {
      findUnique: vi.fn(async ({ where }: any) => {
        const s = state.settings;
        if (where.projectId) return where.projectId === s.projectId ? s : null;
        if (where.cloudPhoneNumberId) return where.cloudPhoneNumberId === s.cloudPhoneNumberId ? s : null;
        if (where.bridgeTokenHash) return where.bridgeTokenHash === s.bridgeTokenHash ? s : null;
        return null;
      }),
      upsert: vi.fn(async () => state.settings),
      update: vi.fn(async ({ data }: any) => Object.assign(state.settings, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)))),
    },
    progressIntake: {
      findFirst: vi.fn(async ({ where }: any) => state.rows.find((r) => match(r, where)) ?? null),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `i${state.rows.length + 1}`, createdAt: new Date(), ...data };
        state.rows.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: any) => Object.assign(state.rows.find((r) => r.id === where.id), data)),
      count: vi.fn(async ({ where }: any) => state.rows.filter((r) => match(r, { projectId: where.projectId, verdict: where.verdict })).length),
      findMany: vi.fn(async ({ where }: any) => state.rows.filter((r) => r.projectId === where.projectId && r.verdict === where.verdict)),
    },
    progressPhoto: { create: vi.fn(async ({ data }: any) => (state.photos.push(data), { id: `ph${state.photos.length}`, ...data })) },
    progressStage: {
      findMany: vi.fn(async () => [{ id: 'gf', name: 'Ground floor', items: [{ id: 'gf-col', name: 'Columns / pillars' }] }]),
    },
    user: { findUnique: vi.fn(async () => ({ name: 'Uploader' })) },
  };
  return { prisma };
});
vi.mock('../src/middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: 'u1', role: state.role, projectId: 'p1', extraPermissions: [] };
    next();
  },
  requireProjectId: (req: any) => req.user.projectId,
}));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));
vi.mock('../src/services/storage.service', () => ({
  getStorageService: () => ({
    upload: async (_b: Buffer, name: string) => (state.uploaded.push(name), { filePath: `progress/${name}` }),
    deleteFile: async (p: string) => void state.deleted.push(p),
  }),
  serveFile: vi.fn(async (res: any) => res.send('img')),
}));

import intakeRouter, { bridgeRouter } from '../src/routes/progress-intake.routes';
import whatsappRouter from '../src/routes/whatsapp.routes';
import { ingestPhoto, photoSharpness } from '../src/services/progress-intake.service';
import { photosInWebhook } from '../src/services/whatsapp-cloud.service';

const noise = (seed: number) =>
  sharp({ create: { width: 1000, height: 800, channels: 3, noise: { type: 'gaussian', mean: 120 + seed, sigma: 70 } } }).jpeg({ quality: 92 }).toBuffer();
const flat = () => sharp({ create: { width: 1000, height: 800, channels: 3, background: '#808080' } }).jpeg().toBuffer();

const app = express();
app.use(
  express.json({ verify: (req: any, _res, buf) => void (req.url.startsWith('/wa') && (req.rawBody = buf)) }),
);
app.use('/intake', intakeRouter);
app.use('/bridge', bridgeRouter);
app.use('/wa', whatsappRouter);

beforeEach(() => {
  state.role = 'SUPERVISOR';
  state.settings.enabled = true;
  state.settings.bridgeTokenHash = null;
  state.settings.cloudGroupId = null;
  state.rows = [];
  state.photos = [];
  state.uploaded = [];
  state.deleted = [];
  state.ai = { category: 'WORK', confidence: 0.95, sharp: true, reason: 'columns' };
  state.aiCalls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).includes('openai.com')) {
        state.aiCalls++;
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(state.ai) } }] }), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const input = async (extra: any = {}) => ({ projectId: 'p1', source: 'EXPORT' as const, buffer: await noise(1), mime: 'image/jpeg', ...extra });

describe('intake pipeline', () => {
  it('measures sharpness: noise is sharp, a flat picture is not', async () => {
    expect(await photoSharpness(await noise(1))).toBeGreaterThan(100);
    expect(await photoSharpness(await flat())).toBeLessThan(1);
  });

  it('keeps a work photo as a progress photo, filed by its caption', async () => {
    const out = await ingestPhoto(await input({ caption: 'Ground floor pillars cast', sender: 'Ravi' }));
    expect(out).toMatchObject({ status: 'DONE', verdict: 'KEPT' });
    expect(state.photos).toHaveLength(1);
    expect(state.photos[0]).toMatchObject({ projectId: 'p1', uploadedBy: 'u9', caption: 'Ground floor pillars cast', stageId: 'gf', itemId: 'gf-col', fileSource: 'DESCRIPTION' });
    expect(state.rows[0]).toMatchObject({ verdict: 'KEPT', sender: 'Ravi' });
  });

  it('keeps a captionless photo unsorted', async () => {
    await ingestPhoto(await input());
    expect(state.photos[0].stageId).toBeUndefined();
  });

  it('ignores a selfie: nothing stored but the fingerprint', async () => {
    state.ai = { category: 'PEOPLE', confidence: 0.95, sharp: true, reason: 'selfie' };
    const out: any = await ingestPhoto(await input());
    expect(out).toMatchObject({ verdict: 'IGNORED', reason: 'PEOPLE' });
    expect(state.uploaded).toHaveLength(0);
    expect(state.photos).toHaveLength(0);
    expect(state.rows[0].imageUrl).toBeNull();
    expect(state.rows[0].sha256).toHaveLength(64);
  });

  it('ignores blurred and tiny files without asking the model', async () => {
    expect(await ingestPhoto(await input({ buffer: await flat() }))).toMatchObject({ verdict: 'IGNORED' });
    const small = await sharp(await noise(2)).resize(300, 300).jpeg().toBuffer();
    expect(await ingestPhoto(await input({ buffer: small }))).toMatchObject({ verdict: 'IGNORED' });
    expect(state.aiCalls).toBe(0);
  });

  it('sends materials to review and stores the file', async () => {
    state.ai = { category: 'MATERIALS', confidence: 0.9, sharp: true, reason: 'steel stack' };
    expect(await ingestPhoto(await input())).toMatchObject({ verdict: 'REVIEW', reason: 'MATERIALS' });
    expect(state.uploaded).toHaveLength(1);
    expect(state.photos).toHaveLength(0);
  });

  it('sends to review when the model call fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x', { status: 500 })));
    expect(await ingestPhoto(await input())).toMatchObject({ verdict: 'REVIEW', reason: 'NO_AI' });
  });

  it('recognises the same picture and the same message again', async () => {
    const i = await input({ externalId: 'm1' });
    await ingestPhoto(i);
    expect(await ingestPhoto(i)).toEqual({ status: 'DUPLICATE' });
    expect(await ingestPhoto({ ...i, buffer: await noise(7), externalId: 'm1' })).toEqual({ status: 'DUPLICATE' });
    expect(state.aiCalls).toBe(1);
  });

  it('does nothing when intake is off for the project', async () => {
    state.settings.enabled = false;
    expect(await ingestPhoto(await input())).toEqual({ status: 'DISABLED' });
  });
});

describe('WhatsApp Cloud webhook', () => {
  const body = (extra: any = {}) => ({
    entry: [{ changes: [{ value: { metadata: { phone_number_id: '1555' }, contacts: [{ wa_id: '9199', profile: { name: 'Ravi' } }], messages: [{ id: 'wamid.1', from: '9199', type: 'image', timestamp: '1765500000', image: { id: 'media1', caption: 'ground floor pillars', mime_type: 'image/jpeg' }, ...extra }] } }] }],
  });
  const sign = (raw: string) => `sha256=${createHmac('sha256', 'app-secret').update(raw).digest('hex')}`;

  it('answers the subscribe handshake only with the right token', async () => {
    const ok = await request(app).get('/wa/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '4242' });
    expect([ok.status, ok.text]).toEqual([200, '4242']);
    expect((await request(app).get('/wa/webhook').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '1' })).status).toBe(403);
  });

  it('rejects an unsigned or wrongly signed post', async () => {
    expect((await request(app).post('/wa/webhook').send(body())).status).toBe(401);
    expect((await request(app).post('/wa/webhook').set('x-hub-signature-256', 'sha256=' + '0'.repeat(64)).send(body())).status).toBe(401);
  });

  it('accepts a signed post', async () => {
    const raw = JSON.stringify(body());
    const res = await request(app).post('/wa/webhook').set('Content-Type', 'application/json').set('x-hub-signature-256', sign(raw)).send(raw);
    expect(res.status).toBe(200);
  });

  it('reads only image messages, keeping the sender name and never the phone number', () => {
    const photos = photosInWebhook(body());
    expect(photos).toEqual([expect.objectContaining({ phoneNumberId: '1555', messageId: 'wamid.1', mediaId: 'media1', caption: 'ground floor pillars', sender: 'Ravi' })]);
    expect(JSON.stringify(photos)).not.toContain('9199');
    expect(photosInWebhook(body({ type: 'text', image: undefined }))).toEqual([]);
  });
});

describe('bridge door', () => {
  const TOKEN = 'a'.repeat(48);

  it('refuses a missing or unknown token', async () => {
    state.settings.bridgeTokenHash = createHash('sha256').update(TOKEN).digest('hex');
    expect((await request(app).post('/bridge/photo').attach('file', await noise(1), 'a.jpg')).status).toBe(401);
    expect((await request(app).post('/bridge/photo').set('x-intake-token', 'b'.repeat(48)).attach('file', await noise(1), 'a.jpg')).status).toBe(401);
  });

  it('files a photo for the project the token belongs to', async () => {
    state.settings.bridgeTokenHash = createHash('sha256').update(TOKEN).digest('hex');
    const res = await request(app).post('/bridge/photo').set('x-intake-token', TOKEN).field('caption', 'ground floor pillars').field('externalId', 'm9').attach('file', await noise(3), { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ verdict: 'KEPT' });
    expect(state.rows[0]).toMatchObject({ projectId: 'p1', source: 'BRIDGE', externalId: 'm9' });
  });
});

describe('managers', () => {
  it('lets only progress managers in', async () => {
    state.role = 'ACCOUNTS_HEAD';
    expect((await request(app).get('/intake/summary')).status).toBe(403);
  });

  it('lists the review queue, keeps one and ignores another', async () => {
    state.ai = { category: 'MATERIALS', confidence: 0.9, sharp: true, reason: 'x' };
    await ingestPhoto(await input({ caption: 'ground floor pillars' }));
    await ingestPhoto(await input({ buffer: await noise(9) }));
    const list = await request(app).get('/intake');
    expect(list.body.data).toHaveLength(2);
    expect((await request(app).get('/intake/summary')).body.review).toBe(2);

    const [a, b] = state.rows;
    const keep = await request(app).post(`/intake/${a.id}/keep`);
    expect(keep.status).toBe(200);
    expect(state.photos[0]).toMatchObject({ uploadedBy: 'u9', stageId: 'gf' });
    expect(state.rows[0]).toMatchObject({ verdict: 'KEPT', reason: 'MANAGER', decidedBy: 'u1' });

    expect((await request(app).post(`/intake/${a.id}/keep`)).status).toBe(409);
    const bFile = b.imageUrl;
    const ignore = await request(app).post(`/intake/${b.id}/ignore`);
    expect(ignore.status).toBe(200);
    expect(state.deleted).toEqual([bFile]);
    expect(state.rows[1]).toMatchObject({ verdict: 'IGNORED', imageUrl: null });
  });

  it('shows settings and makes a bridge token that is stored only as a hash', async () => {
    const before = await request(app).get('/intake/settings');
    expect(before.body).toMatchObject({ enabled: true, cloudConfigured: true, aiConfigured: true, hasBridgeToken: false });
    const res = await request(app).post('/intake/settings/bridge-token');
    expect(res.body.token).toHaveLength(48);
    expect(state.settings.bridgeTokenHash).toBe(createHash('sha256').update(res.body.token).digest('hex'));
    expect(JSON.stringify(state.settings)).not.toContain(res.body.token);
    expect((await request(app).put('/intake/settings').send({ enabled: false })).status).toBe(200);
    expect(state.settings.enabled).toBe(false);
  });
});
