/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Construction Progress by stage: the percentage rule, the default stage list, who may
 * change stages, and filing photos under a stage / item of the user's own project.
 * Auth, database, storage and push are faked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { itemPercent, overallPercent, stagePercent, canManageProgress } from '@hospital-erp/shared';

const { state } = vi.hoisted(() => ({
  state: { matchStages: [] as any[], role: 'SUPERVISOR', stageCount: 0, created: { stages: [] as any[], items: [] as any[] }, filed: [] as any[], itemUpdates: [] as any[] },
}));
const STAGE = '22222222-2222-4222-8222-222222222222';
const ITEM = '33333333-3333-4333-8333-333333333333';
const PHOTO = '44444444-4444-4444-8444-444444444444';

vi.mock('../src/config/prisma', () => {
  const prisma: any = {
    progressStage: {
      count: vi.fn(async () => state.stageCount),
      createMany: vi.fn(async ({ data }: any) => void state.created.stages.push(...data)),
      findMany: vi.fn(async (args: any) => (args?.select ? state.matchStages : [])),
      findFirst: vi.fn(async ({ where }: any) => (where.id === STAGE && where.projectId === 'p' ? { id: STAGE, name: 'Ground floor' } : null)),
    },
    progressItem: {
      createMany: vi.fn(async ({ data }: any) => void state.created.items.push(...data)),
      findFirst: vi.fn(async ({ where }: any) =>
        where.id === ITEM && where.stage?.projectId === 'p'
          ? { id: ITEM, stageId: STAGE, name: 'Columns', weight: 1, status: 'NOT_STARTED' }
          : null,
      ),
      update: vi.fn(async ({ data }: any) => {
        state.itemUpdates.push(data);
        return { id: ITEM, ...data };
      }),
    },
    progressPhoto: {
      create: vi.fn(async ({ data }: any) => {
        state.filed.push(data);
        return { id: PHOTO, ...data };
      }),
      groupBy: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      updateMany: vi.fn(async ({ data }: any) => {
        state.filed.push(data);
        return { count: 2 };
      }),
    },
  };
  prisma.$transaction = async (ops: any[]) => Promise.all(ops);
  return { prisma };
});
vi.mock('../src/middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: 'u1', role: state.role, projectId: 'p', extraPermissions: [] };
    next();
  },
  requireProjectId: (req: any) => req.user.projectId,
}));
vi.mock('../src/middleware/rbac', () => ({ rbacMiddleware: () => (_req: any, _res: any, next: any) => next() }));
vi.mock('../src/services/audit.service', () => ({ logAudit: vi.fn() }));
vi.mock('../src/services/storage.service', () => ({
  getStorageService: () => ({ upload: async () => ({ filePath: 'p/a.jpg' }), getFile: async () => Buffer.from('x') }),
  serveFile: vi.fn(),
}));
vi.mock('../src/services/push.service', () => ({ notifyAllHeads: vi.fn(async () => undefined) }));

import stageRouter from '../src/routes/progress-stage.routes';
import photoRouter from '../src/routes/progress-photo.routes';
import { forgetStages } from '../src/services/progress-match.service';

const app = express().use(express.json()).use('/stages', stageRouter).use('/photos', photoRouter);

describe('percentage rule', () => {
  it('maps item status to 0 / 50 / 100', () => {
    expect([itemPercent('NOT_STARTED'), itemPercent('IN_PROGRESS'), itemPercent('DONE')]).toEqual([0, 50, 100]);
    expect(itemPercent('???')).toBe(0);
  });

  it('weights items inside a stage', () => {
    expect(stagePercent([{ status: 'DONE', weight: 1 }, { status: 'NOT_STARTED', weight: 1 }])).toBe(50);
    expect(stagePercent([{ status: 'DONE', weight: 3 }, { status: 'NOT_STARTED', weight: 1 }])).toBe(75);
    expect(stagePercent([])).toBe(0);
  });

  it('weights stages in the overall figure', () => {
    const done = { weight: 1, items: [{ status: 'DONE', weight: 1 }] };
    const none = { weight: 3, items: [{ status: 'NOT_STARTED', weight: 1 }] };
    expect(overallPercent([done, none])).toBe(25);
    expect(overallPercent([])).toBe(0);
  });

  it('who may manage', () => {
    expect(canManageProgress('SUPERVISOR')).toBe(true);
    expect(canManageProgress('ADMIN_3')).toBe(true);
    expect(canManageProgress('ACCOUNTS_HEAD')).toBe(false);
    expect(canManageProgress('ACCOUNTS_HEAD', ['*'])).toBe(true);
  });
});

describe('stages and items routes', () => {
  beforeEach(() => {
    state.role = 'SUPERVISOR';
    state.stageCount = 0;
    state.created = { stages: [], items: [] };
    state.filed = [];
    state.itemUpdates = [];
  });

  it('a project with no stages starts empty (stages are made from the construction plan)', async () => {
    const res = await request(app).get('/stages');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ stages: [], overall: 0, unsorted: 0 });
    expect(state.created.stages).toHaveLength(0);
  });

  it('refuses stage changes from people who cannot manage progress', async () => {
    state.role = 'ACCOUNTS_HEAD';
    expect((await request(app).post('/stages').send({ name: '4th floor' })).status).toBe(403);
    expect((await request(app).patch(`/stages/items/${ITEM}`).send({ status: 'DONE' })).status).toBe(403);
  });

  it('records who set an item status and when', async () => {
    const res = await request(app).patch(`/stages/items/${ITEM}`).send({ status: 'DONE' });
    expect(res.status).toBe(200);
    expect(state.itemUpdates[0]).toMatchObject({ status: 'DONE', statusBy: 'u1' });
    expect(state.itemUpdates[0].statusAt).toBeInstanceOf(Date);
  });

  it('rejects an unknown status and an item of another project', async () => {
    expect((await request(app).patch(`/stages/items/${ITEM}`).send({ status: 'HALF' })).status).toBeGreaterThanOrEqual(400);
    expect((await request(app).patch('/stages/items/55555555-5555-4555-8555-555555555555').send({ status: 'DONE' })).status).toBe(404);
  });
});

describe('V Grand template route', () => {
  it('loads the stages into an empty project', async () => {
    state.stageCount = 0;
    state.created = { stages: [], items: [] };
    const res = await request(app).post('/stages/template');
    expect(res.status).toBe(201);
    expect(state.created.stages).toHaveLength(res.body.stages);
    expect(state.created.stages.every((s: any) => s.projectId === 'p')).toBe(true);
    expect(state.created.items.every((i: any) => state.created.stages.some((s: any) => s.id === i.stageId))).toBe(true);
  });

  it('refuses a project that already has stages, and non-managers', async () => {
    state.stageCount = 2;
    expect((await request(app).post('/stages/template')).status).toBe(409);
    state.stageCount = 0;
    state.role = 'ACCOUNTS_HEAD';
    expect((await request(app).post('/stages/template')).status).toBe(403);
    state.role = 'SUPERVISOR';
  });
});

describe('filing by description', () => {
  beforeEach(() => forgetStages('p'));

  it('an upload with no place is filed by the words written on it', async () => {
    state.filed = [];
    state.matchStages = [{ id: STAGE, name: 'Ground floor', items: [{ id: ITEM, name: 'Columns / pillars' }] }];
    const res = await request(app)
      .post('/photos/upload')
      .field('caption', 'ground floor pillars cast')
      .attach('file', Buffer.from('x'), { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(201);
    expect(state.filed[0]).toMatchObject({ stageId: STAGE, itemId: ITEM, fileSource: 'DESCRIPTION' });
  });

  it('words that match nothing leave the photo not sorted', async () => {
    state.filed = [];
    state.matchStages = [{ id: STAGE, name: 'Ground floor', items: [{ id: ITEM, name: 'Columns / pillars' }] }];
    await request(app).post('/photos/upload').field('caption', 'site visit today').attach('file', Buffer.from('x'), { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(state.filed[0]).toMatchObject({ stageId: null, itemId: null });
    expect(state.filed[0].fileSource).toBeUndefined();
  });

  it('a place chosen by the person wins over the words', async () => {
    state.filed = [];
    state.matchStages = [{ id: 'OTHER', name: 'Ground floor', items: [] }];
    await request(app).post('/photos/upload').field('caption', 'ground floor').field('stageId', STAGE).attach('file', Buffer.from('x'), { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(state.filed[0]).toMatchObject({ stageId: STAGE, fileSource: 'MANUAL' });
  });
});

describe('filing photos', () => {
  beforeEach(() => {
    state.filed = [];
  });

  it('files photos under an item (the stage follows the item)', async () => {
    const res = await request(app).post('/photos/file').send({ ids: [PHOTO], itemId: ITEM });
    expect(res.status).toBe(200);
    expect(state.filed[0]).toEqual({ stageId: STAGE, itemId: ITEM, fileSource: 'MANUAL' });
  });

  it('files under a stage only, and un-files with nulls', async () => {
    await request(app).post('/photos/file').send({ ids: [PHOTO], stageId: STAGE });
    await request(app).post('/photos/file').send({ ids: [PHOTO], stageId: null, itemId: null });
    expect(state.filed).toEqual([
      { stageId: STAGE, itemId: null, fileSource: 'MANUAL' },
      { stageId: null, itemId: null, fileSource: 'MANUAL' },
    ]);
  });

  it('refuses a stage or item that is not in this project, or an item that is not in the chosen stage', async () => {
    const other = '66666666-6666-4666-8666-666666666666';
    expect((await request(app).post('/photos/file').send({ ids: [PHOTO], stageId: other })).status).toBe(400);
    expect((await request(app).post('/photos/file').send({ ids: [PHOTO], stageId: other, itemId: ITEM })).status).toBe(400);
    expect(state.filed).toHaveLength(0);
  });

  it('an upload no longer needs a description and can be filed straight away', async () => {
    const res = await request(app)
      .post('/photos/upload')
      .field('itemId', ITEM)
      .attach('file', Buffer.from('x'), { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(201);
    expect(state.filed[0]).toMatchObject({ stageId: STAGE, itemId: ITEM, caption: null, fileSource: 'MANUAL' });
  });
});
