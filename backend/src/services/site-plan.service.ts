/**
 * Site plan ("road to opening"): load, recalculate, import, correct, go-live and baseline.
 * The maths lives in shared/ (pure); this file only reads and writes rows. Every query is scoped by project.
 */
import { Prisma } from '@prisma/client';
import {
  AuditAction,
  computePlan,
  diffImport,
  effectiveDataDate,
  fileActivityContent,
  isDateStr,
  todayIST,
  validatePlanFile,
  workDaysBetween,
  addCalendarDays,
  IMPORT_CONTENT_FIELDS,
  normalizeOfficeStatus,
  type OfficeKind,
  SITE_PLAN_PROJECT_CODE,
  type ImportDiff,
  type PlanFile,
  type PlanValidation,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { logAudit } from './audit.service';
import { getProjectCode } from './project.service';

export class SitePlanError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = 'SITE_PLAN_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const fail = (status: number, message: string, code?: string): never => {
  throw new SitePlanError(status, message, code);
};

type Db = Prisma.TransactionClient | typeof prisma;

export async function loadPlan(projectId: string, db: Db = prisma) {
  const plan = await db.sitePlan.findUnique({ where: { projectId } });
  if (!plan) return null;
  const [activities, links] = await Promise.all([
    db.sitePlanActivity.findMany({ where: { projectId }, orderBy: [{ position: 'asc' }, { key: 'asc' }] }),
    db.sitePlanLink.findMany({ where: { projectId } }),
  ]);
  return { plan, activities, links };
}

export async function requirePlan(projectId: string, db: Db = prisma) {
  const loaded = await loadPlan(projectId, db);
  return loaded ?? fail(404, 'No plan has been imported yet.', 'NO_PLAN');
}

export async function logEvent(
  db: Db,
  e: {
    projectId: string;
    activityKey?: string | null;
    action: string;
    fromData?: unknown;
    toData?: unknown;
    originalText?: string | null;
    reason?: string | null;
    reportId?: string | null;
    byUserId?: string | null;
  },
): Promise<void> {
  await db.sitePlanEvent.create({
    data: {
      projectId: e.projectId,
      activityKey: e.activityKey ?? null,
      action: e.action,
      fromData: e.fromData === undefined ? undefined : (e.fromData as Prisma.InputJsonValue),
      toData: e.toData === undefined ? undefined : (e.toData as Prisma.InputJsonValue),
      originalText: e.originalText ?? null,
      reason: e.reason ?? null,
      reportId: e.reportId ?? null,
      byUserId: e.byUserId ?? null,
    },
  });
}

// ── Recalculate ────────────────────────────────────────────────────────

export interface RecalcResult {
  changed: number;
  opening: { early: string | null; target: string; float: number | null; projected?: string };
  dataDate: string;
}

/** Runs the engine over the stored plan and saves forecast, latest dates, float and critical. Call after every change. */
export async function recalculate(projectId: string, opts: { now?: Date; db?: Db } = {}): Promise<RecalcResult> {
  const db = opts.db ?? prisma;
  const { plan, activities, links } = await requirePlan(projectId, db);
  const dataDate = effectiveDataDate(plan.dataDate, todayIST(opts.now));
  const res = computePlan(
    activities.map((a) => ({
      key: a.key,
      durationDays: a.durationDays,
      status: a.status,
      remainingDays: a.remainingDays,
      actualStart: a.actualStart,
      actualFinish: a.actualFinish,
      snet: a.snet,
      feedsOpening: a.feedsOpening,
      conditionKey: a.conditionKey,
      isOpening: a.isOpening,
    })),
    links.map((l) => ({ predKey: l.predKey, succKey: l.succKey, type: l.type, lag: l.lag })),
    {
      openingDate: plan.openingDate,
      dataDate,
      workDays: plan.workDays,
      holidays: plan.holidays,
      rainDays: plan.rainDays,
      conditions: (plan.conditions ?? {}) as Record<string, boolean>,
    },
  );
  if ('cycle' in res) return fail(422, 'The plan has a loop: some items wait for each other.', 'PLAN_CYCLE');

  const updates: Prisma.PrismaPromise<unknown>[] = [];
  for (const a of activities) {
    const r = res.rows.get(a.key);
    if (!r) continue;
    if (
      a.forecastStart === r.forecastStart &&
      a.forecastFinish === r.forecastFinish &&
      a.latestStart === r.latestStart &&
      a.latestFinish === r.latestFinish &&
      a.floatDays === r.floatDays &&
      a.critical === r.critical
    )
      continue;
    updates.push(
      db.sitePlanActivity.update({
        where: { id: a.id },
        data: {
          forecastStart: r.forecastStart,
          forecastFinish: r.forecastFinish,
          latestStart: r.latestStart,
          latestFinish: r.latestFinish,
          floatDays: r.floatDays,
          critical: r.critical,
        },
        select: { id: true },
      }),
    );
  }
  if (updates.length) {
    if ('$transaction' in db) {
      for (let i = 0; i < updates.length; i += 200) await (db as typeof prisma).$transaction(updates.slice(i, i + 200));
    } else {
      await Promise.all(updates);
    }
  }
  return { changed: updates.length, opening: res.opening, dataDate };
}

// ── Import ─────────────────────────────────────────────────────────────

export interface ImportPreview {
  validation: PlanValidation;
  diff: ImportDiff | null;
  firstImport: boolean;
  projectCode: string;
}

function planFileOrFail(raw: unknown): { file: PlanFile; validation: PlanValidation } {
  const validation = validatePlanFile(raw);
  if (!validation.ok) fail(400, validation.errors[0] ?? 'The plan file is not valid.', 'PLAN_INVALID');
  return { file: raw as PlanFile, validation };
}

export async function previewImport(projectId: string, raw: unknown): Promise<ImportPreview> {
  const validation = validatePlanFile(raw);
  const projectCode = await getProjectCode(projectId);
  if (!validation.ok) return { validation, diff: null, firstImport: false, projectCode };
  const file = raw as PlanFile;
  const loaded = await loadPlan(projectId);
  const diff = diffImport(loaded?.activities ?? [], loaded?.links ?? [], file);
  return { validation, diff, firstImport: !loaded, projectCode };
}

export async function importPlan(projectId: string, userId: string, raw: unknown): Promise<ImportPreview & { opening: RecalcResult['opening'] }> {
  const projectCode = await getProjectCode(projectId);
  if (projectCode !== SITE_PLAN_PROJECT_CODE) fail(403, `The plan belongs to project ${SITE_PLAN_PROJECT_CODE}. Switch to it first.`, 'WRONG_PROJECT');
  const { file, validation } = planFileOrFail(raw);
  if (file.meta.project_code && file.meta.project_code !== SITE_PLAN_PROJECT_CODE) fail(400, 'The file is for another project.', 'WRONG_PROJECT');

  const existing = await loadPlan(projectId);
  const diff = diffImport(existing?.activities ?? [], existing?.links ?? [], file);

  const conditions: Record<string, boolean> = { ...((existing?.plan.conditions ?? {}) as Record<string, boolean>) };
  for (const c of file.conditions ?? []) if (!(c.key in conditions)) conditions[c.key] = !!c.default;
  const config = {
    floors: file.floors ?? [],
    stages: file.stages ?? [],
    conditions: file.conditions ?? [],
    blocks: file.blocks ?? [],
    blockLinks: file.block_links ?? [],
    checkTemplates: file.check_templates ?? [],
    programme: file.meta.programme ?? null,
    source: file.meta.source ?? null,
  };

  await prisma.$transaction(
    async (tx) => {
      const planData = {
        name: String(file.meta.programme ?? 'Road to opening'),
        openingDate: file.meta.opening_date,
        siteStartDate: file.meta.site_start_date ?? null,
        workDays: file.meta.work_days ?? [1, 2, 3, 4, 5, 6],
        holidays: file.meta.holidays ?? [],
        rainDays: file.meta.rain_days ?? 0,
        conditions: conditions as Prisma.InputJsonValue,
        config: config as unknown as Prisma.InputJsonValue,
        importedAt: new Date(),
        importedBy: userId,
      };
      const plan = existing
        ? await tx.sitePlan.update({ where: { projectId }, data: planData })
        : await tx.sitePlan.create({ data: { ...planData, projectId, dataDate: file.meta.snapshot_date ?? todayIST() } });

      const byKey = new Map((existing?.activities ?? []).map((a) => [a.key, a]));
      const created: Prisma.SitePlanActivityCreateManyInput[] = [];
      for (const a of file.activities) {
        const content = fileActivityContent(a);
        const row = byKey.get(a.key);
        if (!row) {
          created.push({ projectId, planId: plan.id, key: a.key, ...(content as object), status: a.status, confirmOnSite: !!a.confirm_on_site } as Prisma.SitePlanActivityCreateManyInput);
        } else if (diff.updated.includes(a.key)) {
          const data: Record<string, unknown> = {};
          for (const f of IMPORT_CONTENT_FIELDS) data[f] = content[f];
          await tx.sitePlanActivity.update({ where: { id: row.id }, data: data as Prisma.SitePlanActivityUpdateInput });
        }
      }
      if (created.length) await tx.sitePlanActivity.createMany({ data: created });

      // Links: the file is the truth for what waits for what.
      const want = new Map<string, { predKey: string; succKey: string; type: string; lag: number }>();
      for (const a of file.activities) for (const p of a.preds ?? []) want.set(`${p.key}>${a.key}:${p.type}`, { predKey: p.key, succKey: a.key, type: p.type, lag: Number(p.lag) || 0 });
      const have = new Map((existing?.links ?? []).map((l) => [`${l.predKey}>${l.succKey}:${l.type}`, l]));
      const drop = [...have.entries()].filter(([k]) => !want.has(k)).map(([, l]) => l.id);
      if (drop.length) await tx.sitePlanLink.deleteMany({ where: { projectId, id: { in: drop } } });
      const add = [...want.entries()].filter(([k]) => !have.has(k)).map(([, l]) => ({ projectId, planId: plan.id, ...l }));
      if (add.length) await tx.sitePlanLink.createMany({ data: add });
      for (const [k, l] of want) {
        const old = have.get(k);
        if (old && old.lag !== l.lag) await tx.sitePlanLink.update({ where: { id: old.id }, data: { lag: l.lag } });
      }

      // Checks that gate items, and the office records. A re-import updates their wording and never touches sign-offs or status.
      await syncChecksAndOffice(tx, projectId, plan.id, file);

      await logEvent(tx, {
        projectId,
        action: 'IMPORT',
        toData: { created: diff.created.length, updated: diff.updated.length, unchanged: diff.unchanged.length, linksAdded: diff.linksAdded, linksRemoved: diff.linksRemoved },
        byUserId: userId,
      });
    },
    { timeout: 120_000, maxWait: 20_000 },
  );
  await logAudit({
    userId,
    action: existing ? AuditAction.UPDATE : AuditAction.CREATE,
    entityType: 'SITE_PLAN',
    entityId: projectId,
    projectId,
    newValue: { created: diff.created.length, updated: diff.updated.length, activities: validation.counts.activities, links: validation.counts.links },
  });
  const rc = await recalculate(projectId);
  return { validation, diff, firstImport: !existing, projectCode, opening: rc.opening };
}

// ── Corrections (go-live and heads) ────────────────────────────────────

export interface CorrectionInput {
  status?: 'NOT_STARTED' | 'IN_PROGRESS' | 'DONE';
  actualStart?: string | null;
  actualFinish?: string | null;
  remainingDays?: number | null;
  percent?: number | null;
}

/** Validates a status/date correction. Returns the column values to store. Pure. */
export function resolveCorrection(
  current: { status: string; actualStart: string | null; actualFinish: string | null; remainingDays: number | null; percent: number | null },
  input: CorrectionInput,
  today: string,
): { status: string; actualStart: string | null; actualFinish: string | null; remainingDays: number | null; percent: number | null } {
  const status = input.status ?? current.status;
  let actualStart = input.actualStart === undefined ? current.actualStart : input.actualStart;
  let actualFinish = input.actualFinish === undefined ? current.actualFinish : input.actualFinish;
  let remainingDays = input.remainingDays === undefined ? current.remainingDays : input.remainingDays;
  let percent = input.percent === undefined ? current.percent : input.percent;
  for (const [label, d] of [['Start date', actualStart], ['Finish date', actualFinish]] as const) {
    if (d != null && !isDateStr(d)) fail(400, `${label} is not a valid date.`, 'BAD_DATE');
    if (d != null && d > today) fail(400, `${label} cannot be in the future.`, 'FUTURE_DATE');
  }
  if (actualStart && actualFinish && actualFinish < actualStart) fail(400, 'Finish cannot be before start.', 'BAD_DATE');
  if (remainingDays != null && (!Number.isInteger(remainingDays) || remainingDays < 0 || remainingDays > 400)) fail(400, 'Days left is not valid.', 'BAD_DAYS');
  if (percent != null && (!Number.isInteger(percent) || percent < 0 || percent > 100)) fail(400, 'Percent must be 0 to 100.', 'BAD_PERCENT');
  if (status === 'NOT_STARTED') {
    actualStart = null;
    actualFinish = null;
    remainingDays = null;
    percent = null;
  } else if (status === 'IN_PROGRESS') {
    actualFinish = null;
  } else {
    remainingDays = null;
    percent = 100;
  }
  return { status, actualStart, actualFinish, remainingDays, percent };
}

export async function correctActivity(
  projectId: string,
  userId: string,
  key: string,
  input: CorrectionInput,
  opts: { now?: Date; note?: string | null } = {},
) {
  const row = await prisma.sitePlanActivity.findUnique({ where: { projectId_key: { projectId, key } } });
  if (!row) return fail(404, 'That item is not in the plan.', 'NOT_FOUND');
  const today = todayIST(opts.now);
  const next = resolveCorrection(row, input, today);
  const before = { status: row.status, actualStart: row.actualStart, actualFinish: row.actualFinish, remainingDays: row.remainingDays, percent: row.percent };
  await prisma.$transaction(async (tx) => {
    await tx.sitePlanActivity.update({ where: { id: row.id }, data: { ...next, confirmOnSite: false } });
    await logEvent(tx, { projectId, activityKey: key, action: 'CORRECT', fromData: before, toData: next, reason: opts.note ?? null, byUserId: userId });
  });
  await recalculate(projectId, { now: opts.now });
  return prisma.sitePlanActivity.findUnique({ where: { projectId_key: { projectId, key } } });
}

// ── Go-live and baseline ───────────────────────────────────────────────

export async function goLiveList(projectId: string, now: Date = new Date()) {
  const { plan, activities } = await requirePlan(projectId);
  const today = todayIST(now);
  const horizon = addCalendarDays(today, 7);
  const pick = (a: (typeof activities)[number]) => ({
    key: a.key, code: a.code, name: a.name, department: a.department, floor: a.floor, status: a.status, confirmOnSite: a.confirmOnSite, isRecord: a.isRecord,
    actualStart: a.actualStart, actualFinish: a.actualFinish, remainingDays: a.remainingDays, percent: a.percent, forecastStart: a.forecastStart, forecastFinish: a.forecastFinish, durationDays: a.durationDays,
  });
  const marked = activities.filter((a) => a.status !== 'NOT_STARTED').map(pick).sort((x, y) => Number(y.confirmOnSite) - Number(x.confirmOnSite));
  const next7 = activities
    .filter((a) => a.status === 'NOT_STARTED' && !a.isRecord && a.forecastStart && a.forecastStart >= today && a.forecastStart <= horizon)
    .map(pick)
    .sort((x, y) => String(x.forecastStart).localeCompare(String(y.forecastStart)));
  return { today, tracking: !!plan.trackingStartDate, trackingStartDate: plan.trackingStartDate, marked, next7 };
}

async function saveBaseline(projectId: string, tx: Prisma.TransactionClient): Promise<number> {
  return tx.$executeRaw`UPDATE site_plan_activities SET "plannedStart" = "forecastStart", "plannedFinish" = "forecastFinish" WHERE "projectId" = ${projectId}::uuid`;
}

export async function startTracking(projectId: string, userId: string, now: Date = new Date()) {
  const { plan } = await requirePlan(projectId);
  if (plan.trackingStartDate) fail(409, 'Tracking has already started.', 'ALREADY_TRACKING');
  await recalculate(projectId, { now });
  const today = todayIST(now);
  const saved = await prisma.$transaction(async (tx) => {
    const n = await saveBaseline(projectId, tx);
    await tx.sitePlan.update({ where: { projectId }, data: { trackingStartDate: today, trackingStartedBy: userId, trackingStartedAt: new Date() } });
    await logEvent(tx, { projectId, action: 'TRACKING_START', toData: { date: today, items: n }, byUserId: userId });
    return n;
  });
  await logAudit({ userId, action: AuditAction.UPDATE, entityType: 'SITE_PLAN', entityId: projectId, projectId, newValue: { trackingStart: today, items: saved } });
  return { trackingStartDate: today, items: saved };
}

/** Admin only, with a typed reason. Saves the baseline again from today's forecast. */
export async function resetBaseline(projectId: string, userId: string, reason: string, now: Date = new Date()) {
  const clean = String(reason ?? '').trim();
  if (clean.length < 5) fail(400, 'Type a reason of at least 5 characters.', 'REASON_REQUIRED');
  const { plan } = await requirePlan(projectId);
  if (!plan.trackingStartDate) fail(409, 'Tracking has not started yet.', 'NOT_TRACKING');
  await recalculate(projectId, { now });
  const today = todayIST(now);
  const saved = await prisma.$transaction(async (tx) => {
    const n = await saveBaseline(projectId, tx);
    await tx.sitePlan.update({ where: { projectId }, data: { trackingStartDate: today, trackingStartedBy: userId, trackingStartedAt: new Date() } });
    await logEvent(tx, { projectId, action: 'TRACKING_RESET', fromData: { date: plan.trackingStartDate }, toData: { date: today, items: n }, reason: clean, byUserId: userId });
    return n;
  });
  await logAudit({
    userId,
    action: AuditAction.UPDATE,
    entityType: 'SITE_PLAN_BASELINE_RESET',
    entityId: projectId,
    projectId,
    oldValue: { trackingStartDate: plan.trackingStartDate },
    newValue: { trackingStartDate: today, reason: clean, items: saved },
  });
  return { trackingStartDate: today, items: saved };
}

// ── Reads for the screens ──────────────────────────────────────────────

export async function planOverview(projectId: string, now: Date = new Date()) {
  const loaded = await loadPlan(projectId);
  if (!loaded) return null;
  const { plan, activities } = loaded;
  const today = todayIST(now);
  const opening = activities.find((a) => a.isOpening);
  const forecast = opening?.forecastFinish ?? null;
  const target = plan.openingDate;
  return {
    name: plan.name,
    today,
    openingDate: plan.openingDate,
    forecastOpening: forecast,
    /** Working days between the forecast and the opening date; positive = early. */
    floatDays: forecast ? workDaysBetween(forecast, target, plan.workDays, plan.holidays) : null,
    daysLate: forecast && forecast > target ? workDaysBetween(target, forecast, plan.workDays, plan.holidays) : 0,
    trackingStartDate: plan.trackingStartDate,
    dataDate: effectiveDataDate(plan.dataDate, today),
    counts: {
      total: activities.length,
      done: activities.filter((a) => a.status === 'DONE').length,
      inProgress: activities.filter((a) => a.status === 'IN_PROGRESS').length,
      critical: activities.filter((a) => a.critical && a.status !== 'DONE').length,
    },
    floors: (plan.config as { floors?: unknown[] } | null)?.floors ?? [],
  };
}

export async function activityDetail(projectId: string, key: string) {
  const { activities, links } = await requirePlan(projectId);
  const me = activities.find((a) => a.key === key);
  if (!me) return fail(404, 'That item is not in the plan.', 'NOT_FOUND');
  const byKey = new Map(activities.map((a) => [a.key, a]));
  const brief = (k: string, l: (typeof links)[number]) => {
    const a = byKey.get(k);
    return a && { key: a.key, code: a.code, name: a.name, status: a.status, isRecord: a.isRecord, forecastFinish: a.forecastFinish, type: l.type, lag: l.lag };
  };
  const waitsFor = links.filter((l) => l.succKey === key).map((l) => brief(l.predKey, l)).filter(Boolean);
  const unblocks = links.filter((l) => l.predKey === key).map((l) => brief(l.succKey, l)).filter(Boolean);
  const events = await prisma.sitePlanEvent.findMany({ where: { projectId, activityKey: key }, orderBy: { createdAt: 'desc' }, take: 50 });
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(events.map((e) => e.byUserId).filter((x): x is string => !!x))] } }, select: { id: true, name: true } });
  const name = new Map(users.map((u) => [u.id, u.name]));
  return { activity: me, waitsFor, unblocks, history: events.map((e) => ({ ...e, byName: e.byUserId ? name.get(e.byUserId) ?? null : null })) };
}

type FileCheck = { key: string; template: string; floor?: string | null; title: string; gate_activity?: string | null; owner_username?: string | null };

async function syncChecksAndOffice(tx: Prisma.TransactionClient, projectId: string, planId: string, file: PlanFile): Promise<void> {
  const checks = ((file.checks ?? []) as FileCheck[]).filter((c) => c && typeof c.key === 'string');
  const have = new Map((await tx.sitePlanCheck.findMany({ where: { projectId }, select: { id: true, key: true } })).map((c) => [c.key, c.id]));
  const create: Prisma.SitePlanCheckCreateManyInput[] = [];
  for (const c of checks) {
    const content = { template: String(c.template), floor: c.floor ?? null, title: String(c.title).slice(0, 500), gateKey: c.gate_activity ?? null, ownerUsername: c.owner_username ?? null };
    const id = have.get(c.key);
    if (id) await tx.sitePlanCheck.update({ where: { id }, data: content });
    else create.push({ projectId, planId, key: c.key, ...content });
  }
  if (create.length) await tx.sitePlanCheck.createMany({ data: create });

  const groups: [OfficeKind, unknown[] | undefined, (r: Record<string, unknown>) => string][] = [
    ['APPROVAL', file.approvals, (r) => String(r.check)],
    ['LONG_LEAD', file.long_lead, (r) => String(r.code)],
    ['DRAWING', file.drawing_issues, (r) => String(r.code)],
    ['CONFLICT', file.conflicts, (r) => String(r.code)],
  ];
  const existing = await tx.sitePlanOfficeItem.findMany({ where: { projectId }, select: { id: true, kind: true, code: true } });
  const idOf = new Map(existing.map((e) => [`${e.kind}:${e.code}`, e.id]));
  const fresh: Prisma.SitePlanOfficeItemCreateManyInput[] = [];
  for (const [kind, rows, codeOf] of groups) {
    for (const r of (rows ?? []) as Record<string, unknown>[]) {
      const code = codeOf(r);
      if (!code || code === 'undefined') continue;
      const id = idOf.get(`${kind}:${code}`);
      if (id) await tx.sitePlanOfficeItem.update({ where: { id }, data: { data: r as Prisma.InputJsonValue } });
      else fresh.push({ projectId, planId, kind, code, data: r as Prisma.InputJsonValue, status: normalizeOfficeStatus(kind, r.status) });
    }
  }
  if (fresh.length) await tx.sitePlanOfficeItem.createMany({ data: fresh });
}
