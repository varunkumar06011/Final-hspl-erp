/**
 * Site plan warnings: read the plan, the baseline and the daily reports, work out what is wrong today (pure rules in
 * shared/site-plan-warnings.ts), keep ONE open warning per item and type, update it in place, close it when fixed,
 * and tell the right people: one push for a new red warning, one daily summary after 20:00 India time.
 * Site items go to supervisors and heads; office items to heads only.
 */
import { UserRole, checkComplete, evaluateWarnings, hourIST, isAdminRole, reconcile, summaryLine, todayIST, type DesiredWarning, type LastLine, type WarnItem } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { logger } from '../utils/logger';
import { notifyUsers } from './push.service';
import { loadPlan, logEvent, recalculate } from './site-plan.service';

const SUPERVISOR_ROLES: string[] = [UserRole.SUPERVISOR, UserRole.SITE_SUPERVISOR];
const HEAD_ROLES: string[] = [UserRole.PROJECT_HEAD, UserRole.HEAD_OF_CONSTRUCTION, UserRole.ADMIN, UserRole.ADMIN_2];

/** Who hears about a warning: supervisors and heads for site items, heads only for the rest. */
export async function recipientsFor(audience: 'SITE' | 'HEADS'): Promise<string[]> {
  const users = await prisma.user.findMany({ where: { isActive: true }, select: { id: true, role: true } });
  return users
    .filter((u) => HEAD_ROLES.includes(u.role) || isAdminRole(u.role) || (audience === 'SITE' && SUPERVISOR_ROLES.includes(u.role)))
    .map((u) => u.id);
}

async function tell(projectId: string, audience: 'SITE' | 'HEADS', title: string, body: string, entityId: string, kind: string, url = '/site-plan'): Promise<void> {
  const ids = await recipientsFor(audience);
  if (!ids.length) return;
  await prisma.appNotification.createMany({ data: ids.map((userId) => ({ userId, projectId, type: kind, title, body, url, entityType: 'SITE_PLAN', entityId })) });
  try {
    await notifyUsers(ids, { entityType: 'SITE_PLAN', entityId, title, body, url }, 'site_plan_warning');
  } catch (err) {
    logger.warn({ event: 'site_plan_push_failed', message: (err as Error).message });
  }
}

export interface RefreshResult {
  open: number;
  created: number;
  updated: number;
  closed: number;
  pushed: number;
}

/** Re-evaluates every warning for the project. Safe to run any time and as often as wanted: it never duplicates. */
export async function refreshWarnings(projectId: string, opts: { now?: Date; push?: boolean } = {}): Promise<RefreshResult> {
  const now = opts.now ?? new Date();
  const loaded = await loadPlan(projectId);
  const empty: RefreshResult = { open: 0, created: 0, updated: 0, closed: 0, pushed: 0 };
  if (!loaded) return empty;
  const { plan, activities, links } = loaded;
  const today = todayIST(now);

  const items: WarnItem[] = activities.map((a) => ({
    key: a.key, code: a.code, name: a.name, floor: a.floor, department: a.department, kind: a.kind, status: a.status, isRecord: a.isRecord, critical: a.critical,
    plannedStart: a.plannedStart, plannedFinish: a.plannedFinish, forecastStart: a.forecastStart, forecastFinish: a.forecastFinish, latestFinish: a.latestFinish,
  }));

  // What site reported, from the baseline day on: the latest word per item, and which items a report started or finished.
  const since = plan.trackingStartDate ?? today;
  const lines = await prisma.sitePlanReportLine.findMany({
    where: { projectId, state: 'APPLIED', activityKey: { not: null }, report: { reportDate: { gte: since } } },
    orderBy: { createdAt: 'desc' },
    take: 3000,
    include: { report: { select: { reportDate: true } } },
  });
  const lastLines = new Map<string, LastLine>();
  const reportedMoves = new Map<string, 'STARTED' | 'PROGRESS' | 'DONE'>();
  for (const l of lines) {
    const k = l.activityKey as string;
    if (!lastLines.has(k)) lastLines.set(k, { action: String(l.action), reason: l.reason, reportDate: l.report.reportDate, warnReason: l.warnReason });
    if (!reportedMoves.has(k) && (l.action === 'STARTED' || l.action === 'PROGRESS' || l.action === 'DONE')) reportedMoves.set(k, l.action);
  }
  // A line that was later undone does not count (only APPLIED lines are read).
  const recent = new Date(now.getTime() - 12 * 86400000);
  const reportRows = await prisma.sitePlanReport.findMany({ where: { projectId, createdAt: { gte: recent } }, select: { reportDate: true } });
  const reportDates = new Set(reportRows.map((r) => r.reportDate));

  // Checks still open, with the "if missed" text of their template.
  const templates = new Map(((plan.config as { checkTemplates?: { code: string; kind: string; if_missed?: string; impact?: string }[] } | null)?.checkTemplates ?? []).map((t) => [t.code, t]));
  const checkRows = await prisma.sitePlanCheck.findMany({ where: { projectId, gateKey: { not: null } } });
  const openChecks = checkRows
    .filter((c) => !checkComplete(templates.get(c.template)?.kind ?? '', c))
    .map((c) => ({ gateKey: c.gateKey as string, title: c.title, ifMissed: templates.get(c.template)?.if_missed ?? null, impact: templates.get(c.template)?.impact ?? null }));

  const opening = activities.find((a) => a.isOpening);
  const ev = evaluateWarnings({
    today,
    hour: hourIST(now),
    trackingStart: plan.trackingStartDate,
    workDays: plan.workDays,
    holidays: plan.holidays,
    openingDate: plan.openingDate,
    forecastOpening: opening?.forecastFinish ?? null,
    items,
    links: links.map((l) => ({ predKey: l.predKey, succKey: l.succKey, type: l.type })),
    lastLines,
    reportedMoves,
    reportDates,
    openChecks,
  });

  const existing = await prisma.sitePlanWarning.findMany({ where: { projectId, OR: [{ status: 'OPEN' }, { dedupeKey: { in: ev.desired.map((d) => d.dedupeKey) } }] } });
  const rec = reconcile(existing, ev, today, reportDates);

  await prisma.$transaction(async (tx) => {
    for (const d of rec.create) {
      await tx.sitePlanWarning.create({ data: row(projectId, d) });
    }
    for (const u of rec.update) {
      await tx.sitePlanWarning.update({
        where: { id: u.id },
        data: { ...row(projectId, u.d), status: 'OPEN', closedAt: null, closeNote: null, ...(u.reopened ? { pushedRed: false, firstSeenAt: now } : {}) },
      });
    }
    for (const c of rec.close) {
      await tx.sitePlanWarning.update({ where: { id: c.id }, data: { status: 'CLOSED', closedAt: now, closeNote: c.note } });
    }
  });

  // A new red warning is pushed once, to the people it concerns.
  let pushed = 0;
  if (opts.push !== false) {
    for (const d of rec.pushRed) {
      const title = d.type === 'OPENING_AT_RISK' ? 'Opening at risk' : 'Site plan: red warning';
      await tell(projectId, d.audience, title, d.message, projectId, 'SITE_PLAN_RED');
      await prisma.sitePlanWarning.updateMany({ where: { projectId, dedupeKey: d.dedupeKey }, data: { pushedRed: true } });
      pushed++;
    }
  } else {
    for (const d of rec.pushRed) await prisma.sitePlanWarning.updateMany({ where: { projectId, dedupeKey: d.dedupeKey }, data: { pushedRed: true } });
  }
  const open = await prisma.sitePlanWarning.count({ where: { projectId, status: 'OPEN' } });
  return { open, created: rec.create.length, updated: rec.update.length, closed: rec.close.length, pushed };
}

const row = (projectId: string, d: DesiredWarning) => ({
  projectId, dedupeKey: d.dedupeKey, type: d.type, level: d.level, activityKey: d.activityKey, audience: d.audience, message: d.message, reason: d.reason,
});

/** After a change: recalculate the plan, then the warnings. A failure here never fails the entry that caused it. */
export async function recalcAndWarn(projectId: string, now?: Date): Promise<void> {
  await recalculate(projectId, { now });
  try {
    await refreshWarnings(projectId, { now });
  } catch (err) {
    logger.warn({ event: 'site_plan_warnings_failed', message: (err as Error).message });
  }
}

/** Once a day, after 20:00 India time: one summary push per audience, never twice for the same day. */
export async function sendDailySummary(projectId: string, now: Date = new Date()): Promise<boolean> {
  if (hourIST(now) < 20) return false;
  const today = todayIST(now);
  const done = await prisma.sitePlanEvent.findFirst({ where: { projectId, action: 'DAILY_SUMMARY', reason: today } });
  if (done) return false;
  const open = await prisma.sitePlanWarning.findMany({ where: { projectId, status: 'OPEN' }, select: { level: true, message: true, audience: true } });
  // Claim the day first so two servers or two runs cannot both send.
  await logEvent(prisma, { projectId, action: 'DAILY_SUMMARY', reason: today, toData: { open: open.length } });
  if (!open.length) return true;
  const site = open.filter((w) => w.audience === 'SITE');
  if (site.length) {
    // Supervisors and heads see the site warnings; heads below see everything.
    const siteIds = new Set(await recipientsFor('SITE'));
    const headIds = new Set(await recipientsFor('HEADS'));
    const supervisorsOnly = [...siteIds].filter((id) => !headIds.has(id));
    if (supervisorsOnly.length) {
      const body = summaryLine(site);
      await prisma.appNotification.createMany({ data: supervisorsOnly.map((userId) => ({ userId, projectId, type: 'SITE_PLAN_SUMMARY', title: 'Site plan: today', body, url: '/site-plan', entityType: 'SITE_PLAN', entityId: projectId })) });
      await notifyUsers(supervisorsOnly, { entityType: 'SITE_PLAN', entityId: projectId, title: 'Site plan: today', body, url: '/site-plan' }, 'site_plan_warning').catch(() => undefined);
    }
  }
  const heads = [...new Set(await recipientsFor('HEADS'))];
  if (heads.length) {
    const body = summaryLine(open);
    await prisma.appNotification.createMany({ data: heads.map((userId) => ({ userId, projectId, type: 'SITE_PLAN_SUMMARY', title: 'Site plan: today', body, url: '/site-plan', entityType: 'SITE_PLAN', entityId: projectId })) });
    await notifyUsers(heads, { entityType: 'SITE_PLAN', entityId: projectId, title: 'Site plan: today', body, url: '/site-plan' }, 'site_plan_warning').catch(() => undefined);
  }
  return true;
}

/** What the signed-in person should see: the open warnings for their audience, red first. */
export async function listWarnings(projectId: string, role: string, extra?: readonly string[] | null) {
  const head = HEAD_ROLES.includes(role) || isAdminRole(role) || !!extra?.includes('*') || role === UserRole.ACCOUNTS_HEAD;
  const rows = await prisma.sitePlanWarning.findMany({
    where: { projectId, status: 'OPEN', ...(head ? {} : { audience: 'SITE' }) },
    orderBy: [{ level: 'desc' }, { firstSeenAt: 'asc' }], // RED sorts after AMBER, so descending puts red first
    take: 200,
  });
  const keys = rows.map((r) => r.activityKey).filter((k): k is string => !!k);
  const acts = keys.length ? await prisma.sitePlanActivity.findMany({ where: { projectId, key: { in: keys } }, select: { key: true, code: true, name: true } }) : [];
  const by = new Map(acts.map((a) => [a.key, a]));
  return rows.map((r) => ({
    id: r.id, type: r.type, level: r.level, message: r.message, reason: r.reason, activityKey: r.activityKey, firstSeenAt: r.firstSeenAt, updatedAt: r.updatedAt,
    item: r.activityKey ? by.get(r.activityKey) ?? null : null,
  }));
}

