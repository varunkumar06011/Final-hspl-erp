import { Router, Response, NextFunction } from 'express';
import { ZodSchema } from 'zod';
import { Prisma } from '@prisma/client';
import { rejectIfStale } from './staleEdit';
import { prisma } from '../config/prisma';
import { authMiddleware, AuthenticatedRequest, requireProjectId } from '../middleware/auth';
import { rbacMiddleware } from '../middleware/rbac';
import { validateMiddleware } from '../middleware/validate';
import { logAudit } from '../services/audit.service';
import { AuditAction, Permission, fuzzyFilter } from '@hospital-erp/shared';

interface CrudConfig {
  entityType: string;
  model: string;
  createPermission: Permission;
  /** Replaces the createPermission check on create/update/delete (e.g. role-based rules). */
  createGuard?: (req: AuthenticatedRequest, res: Response, next: NextFunction) => void;
  viewPermission?: Permission;
  createSchema: ZodSchema;
  updateSchema: ZodSchema;
  listSchema: ZodSchema;
  include?: Record<string, unknown>;
  defaultSort?: Record<string, 'asc' | 'desc'>;
  searchFields?: string[];
  /** Text column(s) to match with spelling-mistake tolerance when the plain search finds nothing. */
  fuzzyFields?: string[];
  intSearchFields?: string[];
  /** Field name used for minAmount/maxAmount range filtering (e.g. 'grandTotal', 'totalAmount', 'amount') */
  amountField?: string;
  /** Field name used for date range filtering (defaults to 'createdAt') */
  dateField?: string;
  transformCreate?: (body: Record<string, unknown>, userId: string, projectId: string) => Record<string, unknown> | Promise<Record<string, unknown>>;
  transformUpdate?: (body: Record<string, unknown>, userId: string, projectId: string, existingId: string) => Record<string, unknown> | Promise<Record<string, unknown>>;
  transformList?: (records: Record<string, unknown>[], projectId: string, viewer: { role: string; extraPermissions?: readonly string[] | null }) => Record<string, unknown>[] | Promise<Record<string, unknown>[]>;
  beforeDelete?: (id: string) => Promise<void>;
  /**
   * Extra writes for related rows, run in the same transaction as the create / update. The
   * function it returns runs after the commit (audit, notifications).
   */
  writeRelated?: (
    tx: Prisma.TransactionClient,
    recordId: string,
    body: Record<string, unknown>,
    req: AuthenticatedRequest,
  ) => Promise<(() => Promise<void>) | void>;
  afterCreate?: (record: Record<string, unknown>, userId: string, projectId: string) => void | Promise<void>;
  afterUpdate?: (record: Record<string, unknown>, userId: string, projectId: string) => void | Promise<void>;
}

export function createCrudRouter(config: CrudConfig): Router {
  const router = Router();
  const model = (prisma as any)[config.model];

  router.use(authMiddleware);

  // GET / — list with pagination, project scoping, search
  router.get(
    '/',
    config.viewPermission ? rbacMiddleware(config.viewPermission) : (_req: AuthenticatedRequest, _res: Response, next: NextFunction) => next(),
    validateMiddleware(config.listSchema),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const { page = 1, pageSize = 20, search, minAmount, maxAmount, dateFilter, ...filters } = req.query as Record<string, unknown>;
        const projectId = requireProjectId(req);

        const where: Record<string, unknown> = {
          projectId,
          deletedAt: null,
          ...buildFilterWhere(filters),
        };

        // Amount range filter
        if (config.amountField && (minAmount || maxAmount)) {
          const range: Record<string, number> = {};
          if (minAmount) range.gte = Number(minAmount);
          if (maxAmount) range.lte = Number(maxAmount);
          where[config.amountField] = range;
        }

        // Date range filter (today, this_week, this_month, last_month)
        if (dateFilter) {
          const dateField = config.dateField ?? 'createdAt';
          const now = new Date();
          let start: Date | null = null;
          let end: Date | null = null;
          switch (String(dateFilter)) {
            case 'today': {
              start = new Date(now); start.setHours(0, 0, 0, 0);
              end = new Date(now); end.setHours(23, 59, 59, 999);
              break;
            }
            case 'this_week': {
              start = new Date(now);
              start.setDate(now.getDate() - now.getDay()); start.setHours(0, 0, 0, 0);
              end = new Date(now); end.setHours(23, 59, 59, 999);
              break;
            }
            case 'this_month': {
              start = new Date(now.getFullYear(), now.getMonth(), 1);
              end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
              break;
            }
            case 'last_month': {
              start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
              end = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
              break;
            }
          }
          if (start && end) {
            where[dateField] = { gte: start, lte: end };
          }
        }

        if (search && config.searchFields?.length) {
          const orConditions: Record<string, unknown>[] = config.searchFields.map((field) => ({
            [field]: { contains: String(search), mode: 'insensitive' },
          }));

          const searchNum = Number(search);
          if (!isNaN(searchNum) && config.intSearchFields?.length) {
            config.intSearchFields.forEach((field) => {
              orConditions.push({ [field]: searchNum });
            });
          }

          where.OR = orConditions;

          // Nothing contains what was typed: retry tolerating spelling mistakes.
          if (config.fuzzyFields?.length && (await model.count({ where })) === 0) {
            const fields = config.fuzzyFields;
            const candidates = (await model.findMany({
              where: { projectId, deletedAt: null, ...buildFilterWhere(filters) },
              select: { id: true, ...Object.fromEntries(fields.map((f) => [f, true])) },
            })) as Record<string, unknown>[];
            const ids = fuzzyFilter(candidates, String(search), (row) => fields.map((f) => String(row[f] ?? ''))).map((row) => row.id);
            delete where.OR;
            where.id = { in: ids };
          }
        }

        const [data, total] = await Promise.all([
          model.findMany({
            where,
            include: config.include,
            orderBy: config.defaultSort ?? { createdAt: 'desc' },
            skip: (Number(page) - 1) * Number(pageSize),
            take: Number(pageSize),
          }),
          model.count({ where }),
        ]);

        const transformedData = config.transformList
          ? await config.transformList(data as Record<string, unknown>[], projectId, { role: req.user!.role, extraPermissions: req.user!.extraPermissions })
          : data;

        res.json({
          data: transformedData,
          pagination: {
            page: Number(page),
            pageSize: Number(pageSize),
            total,
            totalPages: Math.ceil(total / Number(pageSize)),
          },
        });
      } catch (error) {
        next(error);
      }
    }
  );

  // GET /:id — single record
  router.get(
    '/:id',
    config.viewPermission ? rbacMiddleware(config.viewPermission) : (_req: AuthenticatedRequest, _res: Response, next: NextFunction) => next(),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const record = await model.findFirst({
          where: { id: req.params.id, projectId: requireProjectId(req), deletedAt: null },
          include: config.include,
        });
        if (!record) {
          res.status(404).json({ error: `${config.entityType} not found` });
          return;
        }
        res.json(record);
      } catch (error) {
        next(error);
      }
    }
  );

  // POST / — create
  router.post(
    '/',
    config.createGuard ?? rbacMiddleware(config.createPermission),
    validateMiddleware(config.createSchema),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const projectId = requireProjectId(req);

        let data: Record<string, unknown> = {
          ...req.body,
          projectId,
          createdBy: req.user!.id,
        };

        if (config.transformCreate) {
          data = await config.transformCreate(req.body, req.user!.id, projectId);
        }

        const record = await saveWithRelated(config, req, (client) => client.create({ data, include: config.include }));

        await logAudit({
          userId: req.user!.id,
          action: AuditAction.CREATE,
          entityType: config.entityType,
          entityId: record.id,
          projectId,
          newValue: sanitizeForAudit(record),
        });

        if (config.afterCreate) {
          Promise.resolve(config.afterCreate(record, req.user!.id, projectId)).catch((err: unknown) =>
            console.error(`[CrudFactory] afterCreate error for ${config.entityType}:`, err)
          );
        }

        res.status(201).json(record);
      } catch (error: unknown) {
        if (isUniqueConstraintError(error)) {
          res.status(409).json({ error: `A ${config.entityType.toLowerCase()} with this identifier already exists` });
          return;
        }
        next(error);
      }
    }
  );

  // PATCH /:id — update
  router.patch(
    '/:id',
    config.createGuard ?? rbacMiddleware(config.createPermission),
    validateMiddleware(config.updateSchema),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const existing = await model.findFirst({
          where: { id: req.params.id, projectId: requireProjectId(req), deletedAt: null },
        });
        if (!existing) {
          res.status(404).json({ error: `${config.entityType} not found` });
          return;
        }

        // Stale-edit guard (opt-in): see utils/staleEdit.ts.
        if (rejectIfStale(req, res, config.entityType.toLowerCase().replace(/_/g, ' '), (existing as { updatedAt?: Date | null }).updatedAt)) return;

        let updateData: Record<string, unknown> = req.body;
        if (config.transformUpdate) {
          updateData = await config.transformUpdate(req.body, req.user!.id, requireProjectId(req), req.params.id);
        }

        const updated = await saveWithRelated(config, req, (client) =>
          client.update({ where: { id: req.params.id }, data: updateData, include: config.include }),
        );

        await logAudit({
          userId: req.user!.id,
          action: AuditAction.UPDATE,
          entityType: config.entityType,
          entityId: req.params.id,
          projectId: req.user!.projectId,
          oldValue: sanitizeForAudit(existing),
          newValue: sanitizeForAudit(updated),
        });

        if (config.afterUpdate) {
          Promise.resolve(config.afterUpdate(updated, req.user!.id, req.user!.projectId!)).catch((err: unknown) =>
            console.error(`[CrudFactory] afterUpdate error for ${config.entityType}:`, err)
          );
        }

        res.json(updated);
      } catch (error) {
        next(error);
      }
    }
  );

  // DELETE /:id — soft delete
  router.delete(
    '/:id',
    config.createGuard ?? rbacMiddleware(config.createPermission),
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const existing = await model.findFirst({
          where: { id: req.params.id, projectId: requireProjectId(req), deletedAt: null },
        });
        if (!existing) {
          res.status(404).json({ error: `${config.entityType} not found` });
          return;
        }

        if (config.beforeDelete) {
          try {
            await config.beforeDelete(req.params.id);
          } catch (err) {
            res.status(400).json({ error: err instanceof Error ? err.message : 'Cannot delete this record' });
            return;
          }
        }

        await model.update({
          where: { id: req.params.id },
          data: { deletedAt: new Date() },
        });

        await logAudit({
          userId: req.user!.id,
          action: AuditAction.DELETE,
          entityType: config.entityType,
          entityId: req.params.id,
          projectId: req.user!.projectId,
          oldValue: sanitizeForAudit(existing),
        });

        res.json({ message: `${config.entityType} deleted` });
      } catch (error) {
        next(error);
      }
    }
  );

  return router;
}

/** The create / update itself, plus config.writeRelated in one transaction when there is one. */
async function saveWithRelated(
  config: CrudConfig,
  req: AuthenticatedRequest,
  write: (client: any) => Promise<any>,
): Promise<any> {
  if (!config.writeRelated) return write((prisma as any)[config.model]);
  const after: { commit?: () => Promise<void> } = {};
  const record = await prisma.$transaction(
    async (tx) => {
      const saved = await write((tx as any)[config.model]);
      after.commit = (await config.writeRelated!(tx, saved.id, req.body, req)) || undefined;
      // Related writes may have changed the record itself (mirrored columns): read it again.
      return after.commit
        ? (tx as any)[config.model].findUnique({ where: { id: saved.id }, include: config.include })
        : saved;
    },
    { timeout: 20000 },
  );
  await after.commit?.();
  return record;
}

function buildFilterWhere(filters: Record<string, unknown>): Record<string, unknown> {
  const where: Record<string, unknown> = {};
  const skipKeys = ['page', 'pageSize', 'search', 'minAmount', 'maxAmount', 'dateFilter'];
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '' && !skipKeys.includes(key)) {
      where[key] = value;
    }
  }
  return where;
}

function sanitizeForAudit(record: Record<string, unknown>): Record<string, unknown> {
  const { deletedAt, ...rest } = record;
  return rest;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as Prisma.PrismaClientKnownRequestError).code === 'P2002'
  );
}
