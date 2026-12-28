/**
 * Today's work: the supervisor's daily entry against the plan.
 *
 * Order of work for a typed entry: (1) save the raw words, (2) build the shortlist in code, (3) one model call
 * (skipped when the AI is off or fails), (4) the server's rules decide: mark at once, ask, or only save,
 * (5) every change is written to the plan history with who, when and the original words, and the plan is recalculated.
 * Every query is scoped by project.
 */
import { Prisma } from '@prisma/client';
import {
  applyAction,
  buildShortlist,
  decideAll,
  decideEntry,
  inTab,
  isPlanHead,
  isSiteDepartment,
  reportDateError,
  suggestAction,
  todayIST,
  type Candidate,
  type Decision,
  type ModelEntry,
  type PlanState,
  type WorkAction,
  type WorkItem,
  type WorkLink,
} from '@hospital-erp/shared';
import { prisma } from '../config/prisma';
import { logger } from '../utils/logger';
import { MAX_ENTRY_CHARS, isSiteWorkAiOn, readEntry } from './site-work/model';
import { SitePlanError, logEvent, requirePlan } from './site-plan.service';
import { recalcAndWarn } from './site-plan-warnings.service';

const fail = (status: number, message: string, code?: string): never => {
  throw new SitePlanError(status, message, code);
};

export interface Actor {
  id: string;
  role: string;
  extraPermissions?: string[];
}
type Reader = (text: string, shortlist: Candidate[], reportDate: string) => Promise<ModelEntry[]>;
interface Opts {
  now?: Date;
  /** Replaces the model call (tests). */
  reader?: Reader;
}

type Activity = Awaited<ReturnType<typeof prisma.sitePlanActivity.findMany>>[number];
type Line = Awaited<ReturnType<typeof prisma.sitePlanReportLine.findMany>>[number];

const toItem = (a: Activity): WorkItem => ({
  key: a.key, code: a.code, name: a.name, floor: a.floor, department: a.department, kind: a.kind, status: a.status, isRecord: a.isRecord, critical: a.critical,
  plannedStart: a.plannedStart, plannedFinish: a.plannedFinish, forecastStart: a.forecastStart, forecastFinish: a.forecastFinish,
  durationDays: a.durationDays, remainingDays: a.remainingDays, actualStart: a.actualStart, actualFinish: a.actualFinish, percent: a.percent,
});
const stateOf = (a: Activity): PlanState => ({ status: a.status, actualStart: a.actualStart, actualFinish: a.actualFinish, remainingDays: a.remainingDays, percent: a.percent });
const samePlanState = (x: PlanState, y: PlanState) =>
  x.status === y.status && x.actualStart === y.actualStart && x.actualFinish === y.actualFinish && x.remainingDays === y.remainingDays && x.percent === y.percent;
const asJson = (v: unknown) => v as Prisma.InputJsonValue;
const dayStart = (d: string) => new Date(`${d}T00:00:00.000Z`);

export async function loadForReport(projectId: string) {
  const { activities, links } = await requirePlan(projectId);
  const items = activities.map(toItem);
  const wl: WorkLink[] = links.map((l) => ({ predKey: l.predKey, succKey: l.succKey, type: l.type }));
  return { activities, items, links: wl, byKey: new Map(activities.map((a) => [a.key, a])) };
}

// ── Applying one change ────────────────────────────────────────────────

const TASK_STATUS: Record<string, string> = { DONE: 'DONE', STARTED: 'IN_PROGRESS', PROGRESS: 'IN_PROGRESS', NOT_DONE: 'PLANNED', BLOCKED: 'PLANNED' };
const EVENT_ACTION: Record<string, string> = { DONE: 'STATUS', STARTED: 'STATUS', PROGRESS: 'PROGRESS', NOT_DONE: 'NOT_DONE', BLOCKED: 'NOT_DONE' };

interface ApplyArgs {
  projectId: string;
  actor: Actor;
  lineId: string;
  reportId: string;
  key: string;
  action: WorkAction;
  percent: number | null;
  reportDate: string;
  phrase: string;
  warnReason?: string | null;
  reason?: string | null;
  eventAction?: string;
}

/** Changes the plan item, its SITE_WORK task for that date, the history and the report line, in one transaction. */
export async function applyToActivity(a: ApplyArgs): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const act = await tx.sitePlanActivity.findUnique({ where: { projectId_key: { projectId: a.projectId, key: a.key } } });
    if (!act || act.isRecord) return fail(404, 'That item is not in the plan.', 'NOT_FOUND');
    const cur = stateOf(act);
    const next = applyAction(cur, a.action, a.reportDate, a.percent);
    if (next && !samePlanState(cur, next)) {
      await tx.sitePlanActivity.update({ where: { id: act.id }, data: { ...next, confirmOnSite: false } });
    }

    // One SITE_WORK task per item per day, so the report shows in Work and the Work Calendar.
    const day = dayStart(a.reportDate);
    const existing = await tx.workTask.findFirst({ where: { projectId: a.projectId, planActivityId: act.id, scheduledDate: day, type: 'SITE_WORK', deletedAt: null } });
    const taskStatus = TASK_STATUS[a.action] ?? 'PLANNED';
    const taskText = [a.phrase, a.reason ?? a.warnReason].filter(Boolean).join(' - ').slice(0, 500);
    let task: { id: string; before: { created: boolean; status?: string; description?: string | null } };
    if (existing) {
      await tx.workTask.update({ where: { id: existing.id }, data: { status: existing.status === 'DONE' && taskStatus !== 'DONE' ? existing.status : taskStatus, description: taskText } });
      task = { id: existing.id, before: { created: false, status: existing.status, description: existing.description } };
    } else {
      const created = await tx.workTask.create({
        data: {
          projectId: a.projectId,
          title: act.name.slice(0, 200),
          description: taskText,
          type: 'SITE_WORK',
          status: taskStatus,
          priority: act.critical ? 'HIGH' : 'MEDIUM',
          scheduledDate: day,
          assignedTo: a.actor.id,
          createdBy: a.actor.id,
          planActivityId: act.id,
        },
      });
      task = { id: created.id, before: { created: true } };
    }

    await logEvent(tx, {
      projectId: a.projectId,
      activityKey: a.key,
      action: a.eventAction ?? EVENT_ACTION[a.action] ?? 'STATUS',
      fromData: { ...cur, reportAction: a.action },
      toData: { ...(next ?? cur), reportAction: a.action, reportDate: a.reportDate, percent: a.percent ?? next?.percent ?? cur.percent },
      originalText: a.phrase,
      reason: a.warnReason ?? a.reason ?? null,
      reportId: a.reportId,
      byUserId: a.actor.id,
    });

    await tx.sitePlanReportLine.update({
      where: { id: a.lineId },
      data: {
        activityKey: a.key, action: a.action, percent: a.percent, reason: a.reason ?? null, mode: 'AUTO', state: 'APPLIED', askKind: null, choices: Prisma.JsonNull, waiting: Prisma.JsonNull,
        warnReason: a.warnReason ?? null, workTaskId: task.id, appliedBy: a.actor.id, appliedAt: new Date(),
        before: asJson({ plan: cur, task: task.before }), after: asJson(next ?? cur),
      },
    });
  });
}

// ── Submitting ─────────────────────────────────────────────────────────

const brief = (a: { key: string; code: string | null; name: string }) => ({ key: a.key, code: a.code, name: a.name });

async function saveDecisionLines(projectId: string, actor: Actor, report: { id: string; reportDate: string }, decisions: Decision[], byKey: Map<string, Activity>) {
  let position = 0;
  for (const d of decisions) {
    const state = d.action === 'PLAN' && d.mode === 'UNMATCHED' ? 'PLAN' : d.mode === 'ASK' ? 'ASKING' : 'OTHER';
    const choices = d.choices.map((k) => byKey.get(k)).filter((x): x is Activity => !!x).map(brief);
    const waiting = d.waiting.map((w) => ({ key: w.key, code: w.code, name: w.name, status: w.status }));
    const line = await prisma.sitePlanReportLine.create({
      data: {
        reportId: report.id, projectId, position: position++, phrase: d.phrase, activityKey: d.key, action: d.action, percent: d.percent, reason: d.reason,
        mode: d.mode, state, askKind: d.askKind, choices: choices.length ? asJson(choices) : Prisma.JsonNull, waiting: waiting.length ? asJson(waiting) : Prisma.JsonNull, note: d.note,
      },
    });
    if (d.mode === 'AUTO' && d.key) {
      await applyToActivity({ projectId, actor, lineId: line.id, reportId: report.id, key: d.key, action: d.action, percent: d.percent, reportDate: report.reportDate, phrase: d.phrase, reason: d.reason });
    }
  }
}

/** The shortlist as buttons, nothing marked: used when the AI is off or failed. */
async function saveFallbackLine(projectId: string, report: { id: string }, text: string, shortlist: Candidate[], byKey: Map<string, Activity>) {
  const pick = [...shortlist].sort((x, y) => Number(y.matched) - Number(x.matched) || Number(y.due) - Number(x.due)).slice(0, 5);
  const choices = pick.map((c) => byKey.get(c.key)).filter((x): x is Activity => !!x).map(brief);
  await prisma.sitePlanReportLine.create({
    data: {
      reportId: report.id, projectId, position: 0, phrase: text.slice(0, 300), action: suggestAction(text), mode: 'ASK', state: choices.length ? 'ASKING' : 'OTHER', askKind: 'CHOOSE',
      choices: choices.length ? asJson(choices) : Prisma.JsonNull, note: 'ai_off',
    },
  });
}

export async function submitReport(projectId: string, actor: Actor, input: { text: string; reportDate?: string }, opts: Opts = {}) {
  const today = todayIST(opts.now);
  const reportDate = input.reportDate || today;
  const bad = reportDateError(reportDate, today);
  if (bad) fail(400, bad, 'BAD_DATE');
  const text = String(input.text ?? '').trim();
  if (!text) fail(400, 'Write what work was done.', 'EMPTY');
  if (text.length > MAX_ENTRY_CHARS) fail(400, `Keep it under ${MAX_ENTRY_CHARS} characters.`, 'TOO_LONG');

  const ctx = await loadForReport(projectId);
  // The raw words are saved first: nothing is lost if matching fails.
  const report = await prisma.sitePlanReport.create({ data: { projectId, userId: actor.id, reportDate, rawText: text, source: 'TEXT', ai: 'NONE' } });
  const shortlist = buildShortlist(ctx.items, text, today);

  let entries: ModelEntry[] | null = null;
  let ai = 'OFF';
  const reader = opts.reader ?? (isSiteWorkAiOn() ? readEntry : null);
  if (reader && shortlist.length) {
    try {
      entries = await reader(text, shortlist, reportDate);
      ai = 'OK';
    } catch (err) {
      ai = 'FAILED';
      logger.warn({ event: 'site_work_ai_failed', message: (err as Error).message });
    }
  }
  await prisma.sitePlanReport.update({ where: { id: report.id }, data: { ai } });

  if (!entries) {
    await saveFallbackLine(projectId, report, text, shortlist, ctx.byKey);
  } else if (!entries.length) {
    await prisma.sitePlanReportLine.create({ data: { reportId: report.id, projectId, phrase: text.slice(0, 300), mode: 'UNMATCHED', state: 'OTHER', note: 'other' } });
  } else {
    const decisions = decideAll(entries, { items: ctx.items, links: ctx.links, today, shortlist });
    await saveDecisionLines(projectId, actor, report, decisions, ctx.byKey);
  }
  await recalcAndWarn(projectId, opts.now);
  return getReport(projectId, actor, report.id);
}

export interface Tap {
  key: string;
  result: 'DONE' | 'PART' | 'NOT_DONE';
  percent?: number | null;
  reason?: string | null;
}

/** "Planned today": three taps per item. No AI; the supervisor chose the item, so only the out-of-order warning can stop it. */
export async function submitTaps(projectId: string, actor: Actor, input: { taps: Tap[]; reportDate?: string }, opts: Opts = {}) {
  const today = todayIST(opts.now);
  const reportDate = input.reportDate || today;
  const bad = reportDateError(reportDate, today);
  if (bad) fail(400, bad, 'BAD_DATE');
  const taps = (input.taps ?? []).slice(0, 60);
  if (!taps.length) fail(400, 'Tap at least one item.', 'EMPTY');
  const ctx = await loadForReport(projectId);
  for (const t of taps) {
    const a = ctx.byKey.get(t.key);
    if (!a || a.isRecord) fail(400, 'One of the items is not in the plan.', 'NOT_FOUND');
  }
  const LABEL = { DONE: 'Done', PART: 'Part done', NOT_DONE: 'Not done' } as const;
  const rawText = taps.map((t) => `${LABEL[t.result]}: ${ctx.byKey.get(t.key)!.name}${t.reason ? ` (${t.reason})` : ''}`).join('; ').slice(0, 4000);
  const report = await prisma.sitePlanReport.create({ data: { projectId, userId: actor.id, reportDate, rawText, source: 'TAPS', ai: 'NONE' } });
  const shortlist: Candidate[] = taps.map((t) => {
    const a = ctx.byKey.get(t.key)!;
    return { key: a.key, code: a.code, name: a.name, floor: a.floor, department: a.department, status: a.status, due: true, matched: true };
  });
  const entries: ModelEntry[] = taps.map((t) => ({
    phrase: `${LABEL[t.result]}: ${ctx.byKey.get(t.key)!.name}`.slice(0, 300),
    key: t.key,
    others: [],
    action: t.result === 'DONE' ? 'DONE' : t.result === 'PART' ? 'PROGRESS' : 'NOT_DONE',
    percent: t.result === 'PART' && typeof t.percent === 'number' ? t.percent : null,
    reason: t.reason?.trim().slice(0, 80) || null,
    sure: true,
  }));
  // Trusted: the person picked the item, so only the out-of-order warning applies.
  const overlay = new Map<string, string>();
  const decisions = entries.map((e) => {
    const d = decideEntry(e, { items: ctx.items, links: ctx.links, today, shortlist, overlay, trusted: true });
    if (d.mode === 'AUTO' && d.key && d.action === 'DONE') overlay.set(d.key, 'DONE');
    return d;
  });
  await saveDecisionLines(projectId, actor, report, decisions, ctx.byKey);
  await recalcAndWarn(projectId, opts.now);
  return getReport(projectId, actor, report.id);
}

// ── Answering, days left, undo, rematch ────────────────────────────────

async function loadLine(projectId: string, lineId: string) {
  const line = await prisma.sitePlanReportLine.findFirst({ where: { id: lineId, projectId }, include: { report: true } });
  return line ?? fail(404, 'That line was not found.', 'NOT_FOUND');
}
const mayTouch = (line: { report: { userId: string } }, actor: Actor) => line.report.userId === actor.id || isPlanHead(actor.role, actor.extraPermissions);

export interface Answer {
  /** The chosen item, or null for "None of these". */
  key: string | null;
  action?: WorkAction | null;
  percent?: number | null;
  /** Short reason when the item is out of order. */
  reason?: string | null;
}

export async function answerLine(projectId: string, actor: Actor, lineId: string, ans: Answer, opts: Opts = {}) {
  const line = await loadLine(projectId, lineId);
  if (!mayTouch(line, actor)) fail(403, 'This is not your entry.', 'FORBIDDEN');
  if (line.state !== 'ASKING') return fail(409, 'This line is already settled.', 'SETTLED');
  if (ans.key === null) {
    await prisma.sitePlanReportLine.update({ where: { id: line.id }, data: { state: 'OTHER', note: 'none_of_these', choices: Prisma.JsonNull, waiting: Prisma.JsonNull } });
    return getReport(projectId, actor, line.reportId);
  }
  const offered = new Set(((line.choices as { key: string }[] | null) ?? []).map((c) => c.key).concat(line.activityKey ? [line.activityKey] : []));
  if (!offered.has(ans.key)) fail(400, 'Choose one of the buttons.', 'NOT_OFFERED');
  const action = (ans.action ?? line.action) as WorkAction | null;
  if (!action || !['STARTED', 'PROGRESS', 'DONE', 'NOT_DONE', 'BLOCKED'].includes(action)) fail(400, 'Choose what happened: done, part done or not done.', 'NEED_ACTION');
  const percent = ans.percent ?? line.percent ?? null;

  const ctx = await loadForReport(projectId);
  const today = todayIST(opts.now);
  const d = decideEntry(
    { phrase: line.phrase, key: ans.key, others: [], action: action as WorkAction, percent, reason: line.reason, sure: true },
    { items: ctx.items, links: ctx.links, today, shortlist: [{ key: ans.key, code: null, name: '', floor: null, department: null, status: '', due: true, matched: true }], trusted: true },
  );
  const reason = String(ans.reason ?? '').trim().slice(0, 200);
  if (d.askKind === 'WARN' && reason.length < 2) {
    // Still waiting for items: a short reason is needed, then it goes through. Never blocked.
    const waiting = d.waiting.map((w) => ({ key: w.key, code: w.code, name: w.name, status: w.status }));
    await prisma.sitePlanReportLine.update({ where: { id: line.id }, data: { askKind: 'WARN', waiting: asJson(waiting), activityKey: ans.key, action, percent } });
    return fail(400, 'Type a short reason.', 'REASON_REQUIRED');
  }
  await applyToActivity({
    projectId, actor, lineId: line.id, reportId: line.reportId, key: ans.key, action: action as WorkAction, percent, reportDate: line.report.reportDate, phrase: line.phrase,
    warnReason: d.askKind === 'WARN' ? reason : null, reason: line.reason,
  });
  await recalcAndWarn(projectId, opts.now);
  return getReport(projectId, actor, line.reportId);
}

/** "How many more days?" after a part-done line. The answer becomes the item's remaining days. */
export async function setDaysLeft(projectId: string, actor: Actor, lineId: string, days: number, opts: Opts = {}) {
  const line = await loadLine(projectId, lineId);
  if (!mayTouch(line, actor)) fail(403, 'This is not your entry.', 'FORBIDDEN');
  if (line.state !== 'APPLIED' || !line.activityKey || !['PROGRESS', 'STARTED'].includes(String(line.action))) fail(409, 'Days left can only be set on a part-done item.', 'NOT_PART_DONE');
  if (!Number.isInteger(days) || days < 1 || days > 400) fail(400, 'Days must be a whole number from 1 to 400.', 'BAD_DAYS');
  await prisma.$transaction(async (tx) => {
    const act = await tx.sitePlanActivity.findUnique({ where: { projectId_key: { projectId, key: line.activityKey as string } } });
    if (!act || act.status !== 'IN_PROGRESS') return fail(409, 'The item is no longer in progress.', 'NOT_IN_PROGRESS');
    const before = stateOf(act);
    await tx.sitePlanActivity.update({ where: { id: act.id }, data: { remainingDays: days } });
    await tx.sitePlanReportLine.update({ where: { id: line.id }, data: { daysLeft: days, after: asJson({ ...before, remainingDays: days }) } });
    await logEvent(tx, { projectId, activityKey: act.key, action: 'PROGRESS', fromData: before, toData: { ...before, remainingDays: days }, originalText: line.phrase, reason: 'days left', reportId: line.reportId, byUserId: actor.id });
  });
  await recalcAndWarn(projectId, opts.now);
  return getReport(projectId, actor, line.reportId);
}

async function revert(projectId: string, actor: Actor, line: Line & { report: { reportDate: string } }, force: boolean, historyAction: 'UNDO' | 'REMATCH', note?: string) {
  const before = line.before as { plan?: PlanState; task?: { created: boolean; status?: string; description?: string | null } } | null;
  const key = line.activityKey;
  if (!key || !before?.plan) return;
  await prisma.$transaction(async (tx) => {
    const act = await tx.sitePlanActivity.findUnique({ where: { projectId_key: { projectId, key } } });
    if (!act) return;
    const cur = stateOf(act);
    const after = line.after as PlanState | null;
    if (!force && after && !samePlanState(cur, after)) fail(409, 'The item has changed since. Ask a head to undo it.', 'CHANGED_SINCE');
    if (!samePlanState(cur, before.plan as PlanState)) {
      await tx.sitePlanActivity.update({ where: { id: act.id }, data: { ...(before.plan as PlanState) } });
    }
    if (line.workTaskId) {
      if (before.task?.created) await tx.workTask.update({ where: { id: line.workTaskId }, data: { deletedAt: new Date(), status: 'CANCELLED' } });
      else if (before.task) await tx.workTask.update({ where: { id: line.workTaskId }, data: { status: before.task.status, description: before.task.description ?? null } });
    }
    await logEvent(tx, { projectId, activityKey: key, action: historyAction, fromData: cur, toData: before.plan, originalText: line.phrase, reason: note ?? null, reportId: line.reportId, byUserId: actor.id });
  });
}

export async function undoLine(projectId: string, actor: Actor, lineId: string, opts: Opts = {}) {
  const line = await loadLine(projectId, lineId);
  if (!mayTouch(line, actor)) fail(403, 'This is not your entry.', 'FORBIDDEN');
  if (line.state !== 'APPLIED') fail(409, 'Nothing to undo.', 'SETTLED');
  await revert(projectId, actor, line, isPlanHead(actor.role, actor.extraPermissions), 'UNDO');
  await prisma.sitePlanReportLine.update({ where: { id: line.id }, data: { state: 'UNDONE' } });
  await recalcAndWarn(projectId, opts.now);
  return getReport(projectId, actor, line.reportId);
}

/** A head moves a line to another item: the old change is reversed and the new one applied. */
export async function rematchLine(projectId: string, actor: Actor, lineId: string, newKey: string, action: WorkAction | null, opts: Opts = {}) {
  if (!isPlanHead(actor.role, actor.extraPermissions)) fail(403, 'Only a head can change the match.', 'FORBIDDEN');
  const line = await loadLine(projectId, lineId);
  const target = await prisma.sitePlanActivity.findUnique({ where: { projectId_key: { projectId, key: newKey } } });
  if (!target || target.isRecord) fail(400, 'That item is not in the plan.', 'NOT_FOUND');
  const useAction = (action ?? line.action) as WorkAction | null;
  if (!useAction || !['STARTED', 'PROGRESS', 'DONE', 'NOT_DONE', 'BLOCKED'].includes(useAction)) fail(400, 'Choose what happened.', 'NEED_ACTION');
  const from = line.activityKey;
  if (line.state === 'APPLIED') await revert(projectId, actor, line, true, 'REMATCH', `moved from ${from} to ${newKey}`);
  await applyToActivity({
    projectId, actor, lineId: line.id, reportId: line.reportId, key: newKey, action: useAction as WorkAction, percent: line.percent, reportDate: line.report.reportDate, phrase: line.phrase,
    reason: line.reason, eventAction: 'REMATCH',
  });
  await recalcAndWarn(projectId, opts.now);
  return getReport(projectId, actor, line.reportId);
}

// ── Reading ────────────────────────────────────────────────────────────

export async function getReport(projectId: string, actor: Actor, reportId: string) {
  const r = await prisma.sitePlanReport.findFirst({ where: { id: reportId, projectId }, include: { lines: { orderBy: { position: 'asc' } } } });
  if (!r) return fail(404, 'That report was not found.', 'NOT_FOUND');
  return (await reportDtos(projectId, actor, [r]))[0];
}

async function reportDtos(projectId: string, actor: Actor, reports: (Awaited<ReturnType<typeof prisma.sitePlanReport.findMany>>[number] & { lines: Line[] })[]) {
  const keys = [...new Set(reports.flatMap((r) => r.lines.map((l) => l.activityKey)).filter((k): k is string => !!k))];
  const acts = keys.length ? await prisma.sitePlanActivity.findMany({ where: { projectId, key: { in: keys } }, select: { key: true, code: true, name: true, status: true } }) : [];
  const byKey = new Map(acts.map((a) => [a.key, a]));
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(reports.map((r) => r.userId))] } }, select: { id: true, name: true } });
  const uname = new Map(users.map((u) => [u.id, u.name]));
  const head = isPlanHead(actor.role, actor.extraPermissions);
  return reports.map((r) => ({
    id: r.id, reportDate: r.reportDate, rawText: r.rawText, source: r.source, ai: r.ai, createdAt: r.createdAt, userId: r.userId, userName: uname.get(r.userId) ?? null,
    lines: r.lines.map((l) => ({
      id: l.id, phrase: l.phrase, state: l.state, mode: l.mode, askKind: l.askKind, action: l.action, percent: l.percent, reason: l.reason, note: l.note, warnReason: l.warnReason, daysLeft: l.daysLeft,
      activity: l.activityKey ? { ...(byKey.get(l.activityKey) ?? { key: l.activityKey, code: null, name: l.activityKey, status: '' }) } : null,
      choices: (l.choices as unknown[] | null) ?? [],
      waiting: (l.waiting as unknown[] | null) ?? [],
      canUndo: l.state === 'APPLIED' && (r.userId === actor.id || head),
      canRematch: head && ['APPLIED', 'OTHER', 'ASKING'].includes(l.state) && l.state !== 'PLAN',
    })),
  }));
}

/** The reports of one day: the signed-in person's own, or everyone's for a head. */
export async function listReports(projectId: string, actor: Actor, date: string) {
  const head = isPlanHead(actor.role, actor.extraPermissions);
  const reports = await prisma.sitePlanReport.findMany({
    where: { projectId, reportDate: date, ...(head ? {} : { userId: actor.id }) },
    orderBy: { createdAt: 'desc' },
    take: 30,
    include: { lines: { orderBy: { position: 'asc' } } },
  });
  return reportDtos(projectId, actor, reports);
}

/** "Other work" lines nobody matched, newest first, for a head to look at. */
export async function listOtherWork(projectId: string, actor: Actor, limit = 40) {
  if (!isPlanHead(actor.role, actor.extraPermissions)) return [];
  const lines = await prisma.sitePlanReportLine.findMany({ where: { projectId, state: 'OTHER' }, orderBy: { createdAt: 'desc' }, take: limit, include: { report: true } });
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(lines.map((l) => l.report.userId))] } }, select: { id: true, name: true } });
  const uname = new Map(users.map((u) => [u.id, u.name]));
  return lines.map((l) => ({ id: l.id, phrase: l.phrase, reportDate: l.report.reportDate, userName: uname.get(l.report.userId) ?? null, reason: l.reason, action: l.action, note: l.note }));
}

/** What is planned for today, for the "Planned today" taps. Site work for everyone; heads also see office items. */
export async function plannedToday(projectId: string, actor: Actor, now: Date = new Date()) {
  const loaded = await requirePlan(projectId).catch(() => null);
  const today = todayIST(now);
  if (!loaded) return { today, hasPlan: false, planned: [] };
  const head = isPlanHead(actor.role, actor.extraPermissions);
  const planned = loaded.activities
    .filter((a) => inTab(toItem(a), 'today', today) && (head || isSiteDepartment(a.department)))
    .slice(0, 80)
    .map((a) => ({ key: a.key, code: a.code, name: a.name, floor: a.floor, status: a.status, percent: a.percent, critical: a.critical, plannedStart: a.plannedStart ?? a.forecastStart, plannedFinish: a.plannedFinish ?? a.forecastFinish }));
  return { today, hasPlan: true, planned };
}

/** Plan items planned inside a date range, shown as read-only chips in the Work Calendar. Site items only. */
export async function calendarPlanItems(projectId: string, start: string, end: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) fail(400, 'The dates are not valid.', 'BAD_DATE');
  const rows = await prisma.sitePlanActivity.findMany({ where: { projectId, isRecord: false, status: { not: 'DONE' } }, select: { key: true, code: true, name: true, department: true, status: true, critical: true, plannedStart: true, plannedFinish: true, forecastStart: true, forecastFinish: true } });
  return rows
    .map((a) => ({ ...a, start: a.plannedStart ?? a.forecastStart, finish: a.plannedFinish ?? a.forecastFinish }))
    .filter((a) => isSiteDepartment(a.department) && a.start && a.finish && a.start <= end && a.finish >= start)
    .slice(0, 400)
    .map((a) => ({ key: a.key, code: a.code, name: a.name, status: a.status, critical: a.critical, start: a.start, finish: a.finish }));
}

