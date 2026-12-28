/**
 * Look-ahead for the owner: machines to book, work starting soon, orders and approvals to place, and photos waiting for a
 * decision, all worked out from the plan (nothing is typed in). The lead times are typical defaults an admin can change;
 * they are stored with the plan (config.leadOverrides). Every query is scoped by project.
 */
import { Prisma } from '@prisma/client';
import {
  DEFAULT_LOOK_AHEAD_DAYS,
  RESOURCE_RULES,
  isResourceKey,
  resourceNeeds,
  startingSoon,
  todayIST,
  type LeadOverrides,
  type WorkItem,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { SitePlanError, loadPlan, logEvent, planOverview, requirePlan } from './site-plan.service';
import { listOffice } from './site-plan-extras.service';
import { pendingPhotoCount } from './site-photo.service';

const fail = (status: number, message: string, code?: string): never => {
  throw new SitePlanError(status, message, code);
};

const leadsOf = (config: unknown): LeadOverrides => {
  const raw = ((config ?? {}) as { leadOverrides?: Record<string, unknown> }).leadOverrides ?? {};
  const out: LeadOverrides = {};
  for (const [k, v] of Object.entries(raw)) if (isResourceKey(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = Math.round(v);
  return out;
};

export async function getLookAhead(projectId: string, opts: { days?: number; now?: Date } = {}) {
  const loaded = await loadPlan(projectId);
  if (!loaded) return null;
  const today = todayIST(opts.now);
  const windowDays = Math.min(Math.max(Math.round(opts.days ?? DEFAULT_LOOK_AHEAD_DAYS), 7), 180);
  const overrides = leadsOf(loaded.plan.config);
  const items = loaded.activities.map(
    (a): WorkItem & { critical: boolean } => ({
      key: a.key, code: a.code, name: a.name, floor: a.floor, department: a.department, kind: a.kind, status: a.status, isRecord: a.isRecord, critical: a.critical,
      plannedStart: a.plannedStart, plannedFinish: a.plannedFinish, forecastStart: a.forecastStart, forecastFinish: a.forecastFinish,
      durationDays: a.durationDays, remainingDays: a.remainingDays, actualStart: a.actualStart, actualFinish: a.actualFinish, percent: a.percent,
    }),
  );
  const [office, overview, photosWaiting] = await Promise.all([listOffice(projectId, opts.now), planOverview(projectId, opts.now), pendingPhotoCount(projectId)]);

  // Orders and approvals that must be placed: not yet ordered / applied, with the date they had to start by.
  const horizon = new Date(`${today}T00:00:00Z`).getTime() + windowDays * 86_400_000;
  const orders = office
    .filter((o) => (o.kind === 'LONG_LEAD' && o.status === 'NOT_ORDERED') || (o.kind === 'APPROVAL' && o.status === 'NOT_APPLIED'))
    .map((o) => ({
      kind: o.kind, code: o.code, title: o.title, category: o.category, leadWeeks: o.leadWeeks, leadDays: o.leadDays, neededBy: o.neededBy,
      actBy: o.kind === 'LONG_LEAD' ? o.orderBy : o.applyBy, overdue: o.overdue, gateName: o.gateName,
    }))
    .filter((o) => o.overdue || (o.actBy && new Date(`${o.actBy}T00:00:00Z`).getTime() <= horizon))
    .sort((x, y) => Number(y.overdue) - Number(x.overdue) || String(x.actBy ?? '9').localeCompare(String(y.actBy ?? '9')));

  const machines = resourceNeeds(items, today, windowDays, overrides);
  return {
    today,
    windowDays,
    opening: overview && { openingDate: overview.openingDate, forecastOpening: overview.forecastOpening, floatDays: overview.floatDays, daysLate: overview.daysLate, counts: overview.counts },
    machines,
    starting: startingSoon(items, today, windowDays),
    orders,
    photosWaiting,
    leads: RESOURCE_RULES.map((r) => ({ resource: r.key, defaultDays: r.leadDays, days: overrides[r.key] ?? r.leadDays, changed: overrides[r.key] != null && overrides[r.key] !== r.leadDays })),
  };
}

/** Sets (or clears, with null) the booking lead time of one resource. Admins only (checked by the route). */
export async function setLeadDays(projectId: string, userId: string, resource: string, days: number | null) {
  if (!isResourceKey(resource)) fail(400, 'Unknown resource.', 'BAD_RESOURCE');
  if (days != null && (!Number.isInteger(days) || days < 0 || days > 365)) fail(400, 'Enter days between 0 and 365.', 'BAD_DAYS');
  const { plan } = await requirePlan(projectId);
  const config = { ...((plan.config ?? {}) as Record<string, unknown>) };
  const overrides = { ...leadsOf(config) } as Record<string, number>;
  const before = overrides[resource] ?? null;
  if (days == null) delete overrides[resource];
  else overrides[resource] = days;
  await prisma.$transaction(async (tx) => {
    await tx.sitePlan.update({ where: { projectId }, data: { config: { ...config, leadOverrides: overrides } as Prisma.InputJsonValue } });
    await logEvent(tx, { projectId, action: 'LEAD_TIME', fromData: { resource, days: before }, toData: { resource, days }, byUserId: userId });
  });
  return getLookAhead(projectId);
}
