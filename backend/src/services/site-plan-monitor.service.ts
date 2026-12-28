/**
 * The admin / head monitor: everything about the plan in one read. Who reported today and who did not, what is waiting
 * for an answer, warnings, late items, open checks, equipment finalization, office items that need action, progress by
 * department, and the latest changes with who made them. Read-only; every query is scoped by project.
 */
import { UserRole, isLate, todayIST } from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { planOverview, requirePlan } from './site-plan.service';
import { listChecks, listOffice } from './site-plan-extras.service';
import { listEquipment } from './site-plan-equipment.service';

const SUPERVISOR_ROLES: string[] = [UserRole.SUPERVISOR, UserRole.SITE_SUPERVISOR];

export async function getMonitor(projectId: string, now: Date = new Date()) {
  const { activities } = await requirePlan(projectId);
  const today = todayIST(now);
  const overview = await planOverview(projectId, now);
  const byKey = new Map(activities.map((a) => [a.key, a]));

  const warnings = await prisma.sitePlanWarning.findMany({ where: { projectId, status: 'OPEN' }, orderBy: [{ level: 'desc' }, { firstSeenAt: 'asc' }], take: 200 });
  const byType: Record<string, number> = {};
  for (const w of warnings) byType[w.type] = (byType[w.type] ?? 0) + 1;

  // Who reported today (any date up to 7 days back counts as an entry made today by that person).
  const since = new Date(now.getTime() - 24 * 3600 * 1000);
  const reports = await prisma.sitePlanReport.findMany({ where: { projectId, OR: [{ reportDate: today }, { createdAt: { gte: since } }] }, orderBy: { createdAt: 'desc' }, take: 300, include: { lines: true } });
  const supervisors = await prisma.user.findMany({ where: { isActive: true, role: { in: SUPERVISOR_ROLES } }, select: { id: true, name: true, role: true } });
  const reporterIds = [...new Set(reports.map((r) => r.userId))];
  const names = new Map((await prisma.user.findMany({ where: { id: { in: reporterIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const people = reporterIds.map((id) => {
    const mine = reports.filter((r) => r.userId === id);
    const lines = mine.flatMap((r) => r.lines);
    return {
      userId: id, name: names.get(id) ?? '-', reports: mine.length, lines: lines.length, applied: lines.filter((l) => l.state === 'APPLIED').length,
      asking: lines.filter((l) => l.state === 'ASKING').length, other: lines.filter((l) => l.state === 'OTHER').length, lastAt: mine[0]?.createdAt ?? null,
    };
  });
  const notReported = supervisors.filter((s) => !reporterIds.includes(s.id)).map((s) => ({ userId: s.id, name: s.name, role: s.role }));

  const [asking, other, checks, equipment, office] = await Promise.all([
    prisma.sitePlanReportLine.count({ where: { projectId, state: 'ASKING' } }),
    prisma.sitePlanReportLine.count({ where: { projectId, state: 'OTHER', createdAt: { gte: new Date(now.getTime() - 7 * 86400000) } } }),
    listChecks(projectId, { open: true }),
    listEquipment(projectId, now),
    listOffice(projectId, now),
  ]);

  const dept = new Map<string, { department: string; total: number; done: number; inProgress: number; late: number }>();
  for (const a of activities) {
    if (a.isRecord) continue;
    const d = a.department ?? '-';
    const row = dept.get(d) ?? { department: d, total: 0, done: 0, inProgress: 0, late: 0 };
    row.total++;
    if (a.status === 'DONE') row.done++;
    else {
      if (a.status === 'IN_PROGRESS') row.inProgress++;
      if (isLate(a, today)) row.late++;
    }
    dept.set(d, row);
  }

  const events = await prisma.sitePlanEvent.findMany({ where: { projectId, action: { notIn: ['DAILY_SUMMARY'] } }, orderBy: { createdAt: 'desc' }, take: 30 });
  const evUsers = await prisma.user.findMany({ where: { id: { in: [...new Set(events.map((e) => e.byUserId).filter((x): x is string => !!x))] } }, select: { id: true, name: true } });
  const evName = new Map(evUsers.map((u) => [u.id, u.name]));

  return {
    today,
    overview,
    lateCount: activities.filter((a) => isLate(a, today)).length,
    warnings: { total: warnings.length, red: warnings.filter((w) => w.level === 'RED').length, byType, top: warnings.slice(0, 8).map((w) => ({ id: w.id, level: w.level, type: w.type, message: w.message, activityKey: w.activityKey })) },
    people,
    notReported,
    waiting: { asking, other },
    openChecks: { total: checks.length, pour: checks.filter((c) => c.pour).length },
    equipment: equipment.summary,
    office: {
      needAction: office.filter((o) => o.status === o.statuses[0]).length,
      overdue: office.filter((o) => o.overdue).length,
    },
    byDepartment: [...dept.values()].sort((a, b) => b.total - a.total),
    recent: events.map((e) => ({
      id: e.id, action: e.action, createdAt: e.createdAt, by: e.byUserId ? evName.get(e.byUserId) ?? null : null, activityKey: e.activityKey,
      item: e.activityKey ? byKey.get(e.activityKey)?.name ?? e.activityKey : null, text: e.originalText, reason: e.reason,
    })),
  };
}
