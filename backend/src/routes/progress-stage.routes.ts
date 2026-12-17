import { Router, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import {
  AuditAction,
  PROGRESS_ITEM_STATUSES,
  VGRAND_STAGES,
  canManageProgress,
  overallPercent,
  stagePercent,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { logAudit } from '../services/audit.service';
import { fileUnsortedByDescription, forgetStages } from '../services/progress-match.service';

/**
 * Construction Progress by building stage: the stages of the hospital (made by the project from its
 * construction plan; none exist until then), the work items inside each, and the completed percentage worked out from
 * the item statuses (see shared/progress-stages.ts). Everything is set by people; no AI.
 */
const router = Router();
router.use(authMiddleware);

const name = z.string().trim().min(1).max(120);
const weight = z.coerce.number().int().min(1).max(1000);
const idList = z.array(z.string().uuid()).min(1).max(200);

const canManage = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (canManageProgress(req.user!.role, req.user!.extraPermissions)) return next();
  res.status(403).json({ error: 'Only supervisors, heads and admins can change stages and progress.' });
};

async function loadStages(projectId: string) {
  const [stages, counts, unsorted] = await Promise.all([
    prisma.progressStage.findMany({
      where: { projectId },
      include: { items: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    }),
    prisma.progressPhoto.groupBy({ by: ['stageId', 'itemId'], where: { projectId, stageId: { not: null } }, _count: { _all: true } }),
    prisma.progressPhoto.count({ where: { projectId, stageId: null } }),
  ]);
  const perItem = new Map<string, number>();
  const perStage = new Map<string, number>();
  for (const c of counts) {
    if (c.itemId) perItem.set(c.itemId, (perItem.get(c.itemId) ?? 0) + c._count._all);
    if (c.stageId) perStage.set(c.stageId, (perStage.get(c.stageId) ?? 0) + c._count._all);
  }
  const shaped = stages.map((s) => ({
    id: s.id,
    name: s.name,
    sortOrder: s.sortOrder,
    weight: s.weight,
    percent: stagePercent(s.items),
    photoCount: perStage.get(s.id) ?? 0,
    items: s.items.map((it) => ({
      id: it.id,
      name: it.name,
      weight: it.weight,
      status: it.status,
      statusAt: it.statusAt,
      photoCount: perItem.get(it.id) ?? 0,
    })),
  }));
  return { stages: shaped, overall: overallPercent(shaped), unsorted };
}

router.get('/', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    res.json(await loadStages(projectId));
  } catch (error) {
    next(error);
  }
});

/** Stages or items changed: drop the cached list and let waiting photos find their new place by their words. */
const refile = (projectId: string) => {
  forgetStages(projectId);
  fileUnsortedByDescription(projectId).catch(() => undefined);
};

const audit = (req: AuthenticatedRequest, action: AuditAction, entityType: string, entityId: string, projectId: string, oldValue?: Record<string, unknown>, newValue?: Record<string, unknown>) =>
  logAudit({ userId: req.user!.id, action, entityType, entityId, projectId, oldValue, newValue });

// POST /template : load the V Grand hospital stages into a project that has none yet
router.post('/template', canManage, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    if ((await prisma.progressStage.count({ where: { projectId } })) > 0) {
      return res.status(409).json({ error: 'This project already has stages.' });
    }
    const stages = VGRAND_STAGES.map((s, i) => ({ id: randomUUID(), projectId, name: s.name, sortOrder: i, weight: s.weight }));
    const items = VGRAND_STAGES.flatMap((s, i) => s.items.map((it, j) => ({ id: randomUUID(), stageId: stages[i].id, name: it.name, sortOrder: j, weight: it.weight })));
    await prisma.$transaction([
      prisma.progressStage.createMany({ data: stages, skipDuplicates: true }),
      prisma.progressItem.createMany({ data: items, skipDuplicates: true }),
    ]);
    await audit(req, AuditAction.CREATE, 'PROGRESS_STAGE', stages[0].id, projectId, undefined, { template: 'VGRAND', stages: stages.length });
    refile(projectId);
    res.status(201).json({ stages: stages.length, items: items.length });
  } catch (error) {
    next(error);
  }
});

// ── Stages ─────────────────────────────────────────────────────────────────

router.post('/', canManage, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const body = z.object({ name, weight: weight.default(1) }).parse(req.body);
    if (await prisma.progressStage.findFirst({ where: { projectId, name: body.name } })) {
      return res.status(409).json({ error: 'A stage with this name already exists.' });
    }
    const last = await prisma.progressStage.aggregate({ where: { projectId }, _max: { sortOrder: true } });
    const stage = await prisma.progressStage.create({ data: { projectId, ...body, sortOrder: (last._max.sortOrder ?? -1) + 1 } });
    await audit(req, AuditAction.CREATE, 'PROGRESS_STAGE', stage.id, projectId, undefined, body);
    refile(projectId);
    res.status(201).json(stage);
  } catch (error) {
    next(error);
  }
});

router.post('/reorder', canManage, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const { ids } = z.object({ ids: idList }).parse(req.body);
    await prisma.$transaction(ids.map((id, i) => prisma.progressStage.updateMany({ where: { id, projectId }, data: { sortOrder: i } })));
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.patch('/:id', canManage, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const body = z.object({ name: name.optional(), weight: weight.optional() }).parse(req.body);
    const existing = await prisma.progressStage.findFirst({ where: { id: req.params.id, projectId } });
    if (!existing) return res.status(404).json({ error: 'Stage not found' });
    if (body.name && body.name !== existing.name && (await prisma.progressStage.findFirst({ where: { projectId, name: body.name } }))) {
      return res.status(409).json({ error: 'A stage with this name already exists.' });
    }
    const stage = await prisma.progressStage.update({ where: { id: existing.id }, data: body });
    await audit(req, AuditAction.UPDATE, 'PROGRESS_STAGE', stage.id, projectId, { name: existing.name, weight: existing.weight }, body);
    refile(projectId);
    res.json(stage);
  } catch (error) {
    next(error);
  }
});

// Deleting a stage removes its items; the photos filed there go back to "not sorted".
router.delete('/:id', canManage, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const existing = await prisma.progressStage.findFirst({ where: { id: req.params.id, projectId } });
    if (!existing) return res.status(404).json({ error: 'Stage not found' });
    await prisma.progressStage.delete({ where: { id: existing.id } });
    await audit(req, AuditAction.DELETE, 'PROGRESS_STAGE', existing.id, projectId, { name: existing.name });
    forgetStages(projectId);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// ── Work items ─────────────────────────────────────────────────────────────

router.post('/:id/items', canManage, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const body = z.object({ name, weight: weight.default(1) }).parse(req.body);
    const stage = await prisma.progressStage.findFirst({ where: { id: req.params.id, projectId } });
    if (!stage) return res.status(404).json({ error: 'Stage not found' });
    if (await prisma.progressItem.findFirst({ where: { stageId: stage.id, name: body.name } })) {
      return res.status(409).json({ error: 'This stage already has an item with this name.' });
    }
    const last = await prisma.progressItem.aggregate({ where: { stageId: stage.id }, _max: { sortOrder: true } });
    const item = await prisma.progressItem.create({ data: { stageId: stage.id, ...body, sortOrder: (last._max.sortOrder ?? -1) + 1 } });
    await audit(req, AuditAction.CREATE, 'PROGRESS_ITEM', item.id, projectId, undefined, { stage: stage.name, ...body });
    refile(projectId);
    res.status(201).json(item);
  } catch (error) {
    next(error);
  }
});

router.post('/items/reorder', canManage, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const { ids } = z.object({ ids: idList }).parse(req.body);
    await prisma.$transaction(ids.map((id, i) => prisma.progressItem.updateMany({ where: { id, stage: { projectId } }, data: { sortOrder: i } })));
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

router.patch('/items/:itemId', canManage, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const body = z.object({ name: name.optional(), weight: weight.optional(), status: z.enum(PROGRESS_ITEM_STATUSES).optional() }).parse(req.body);
    const existing = await prisma.progressItem.findFirst({ where: { id: req.params.itemId, stage: { projectId } } });
    if (!existing) return res.status(404).json({ error: 'Item not found' });
    if (body.name && body.name !== existing.name && (await prisma.progressItem.findFirst({ where: { stageId: existing.stageId, name: body.name } }))) {
      return res.status(409).json({ error: 'This stage already has an item with this name.' });
    }
    const statusChanged = body.status !== undefined && body.status !== existing.status;
    const item = await prisma.progressItem.update({
      where: { id: existing.id },
      data: { ...body, ...(statusChanged ? { statusBy: req.user!.id, statusAt: new Date() } : {}) },
    });
    await audit(req, AuditAction.UPDATE, 'PROGRESS_ITEM', item.id, projectId, { name: existing.name, weight: existing.weight, status: existing.status }, body);
    if (body.name) refile(projectId);
    res.json(item);
  } catch (error) {
    next(error);
  }
});

router.delete('/items/:itemId', canManage, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  try {
    const projectId = requireProjectId(req);
    const existing = await prisma.progressItem.findFirst({ where: { id: req.params.itemId, stage: { projectId } } });
    if (!existing) return res.status(404).json({ error: 'Item not found' });
    await prisma.progressItem.delete({ where: { id: existing.id } });
    await audit(req, AuditAction.DELETE, 'PROGRESS_ITEM', existing.id, projectId, { name: existing.name });
    forgetStages(projectId);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

export default router;
