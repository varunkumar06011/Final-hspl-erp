/**
 * Site plan warnings: what is wrong today, worked out from the plan, the saved baseline and the daily reports.
 * Pure (no database, no clock): the caller passes "today" (India). One warning per item and type, updated in place,
 * closed by itself when fixed; `reconcile` turns what is wrong now into creates, updates and closes.
 */
import { toNum } from './site-plan-schedule.js';
import { isSiteDepartment, lateLevel, workDaysBetween, type WarnLevel } from './site-plan.js';
import { unfinishedWaits, type WorkItem, type WorkLink } from './site-work.js';

export type WarningType = 'NOT_FINISHED' | 'REPORTED_NOT_DONE' | 'NOT_STARTED' | 'NO_ENTRY' | 'OUT_OF_ORDER' | 'OPENING_AT_RISK' | 'CHECK_OPEN';
export const WARNING_TYPES: readonly WarningType[] = ['NOT_FINISHED', 'REPORTED_NOT_DONE', 'NOT_STARTED', 'NO_ENTRY', 'OUT_OF_ORDER', 'OPENING_AT_RISK', 'CHECK_OPEN'];
/** Site items go to supervisors and heads; office items to heads only. */
export type Audience = 'SITE' | 'HEADS';

export interface WarnItem extends WorkItem {
  latestFinish: string | null;
}
export interface LastLine {
  action: string;
  reason: string | null;
  reportDate: string;
  warnReason: string | null;
}
export interface WarnInput {
  today: string;
  /** Hour of the day in India, 0-23. */
  hour: number;
  /** The day "Start tracking" saved the baseline; null = no baseline yet, so nothing is compared. */
  trackingStart: string | null;
  workDays: number[];
  holidays: string[];
  openingDate: string;
  forecastOpening: string | null;
  items: WarnItem[];
  links: WorkLink[];
  /** Latest applied report line per item key. */
  lastLines: Map<string, LastLine>;
  /** Item keys that a report started, advanced or finished (the out-of-order check only looks at these). */
  reportedMoves: Map<string, 'STARTED' | 'PROGRESS' | 'DONE'>;
  /** Dates (YYYY-MM-DD) that have at least one report. */
  reportDates: Set<string>;
  /** Checks that are not complete yet, each gating one plan item. */
  openChecks?: { gateKey: string; title: string; ifMissed: string | null; impact: string | null }[];
}

export interface DesiredWarning {
  dedupeKey: string;
  type: WarningType;
  level: WarnLevel;
  activityKey: string | null;
  message: string;
  reason: string | null;
  audience: Audience;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "31 Dec" (or "31 Dec 2026"). */
export function shortDate(d: string, withYear = false): string {
  const [y, m, day] = d.split('-').map(Number);
  return `${day} ${MONTHS[m - 1]}${withYear ? ` ${y}` : ''}`;
}
const shortName = (name: string): string => (name.length > 70 ? `${name.slice(0, 67)}...` : name);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const audienceOf = (a: Pick<WorkItem, 'department'>): Audience => (isSiteDepartment(a.department) ? 'SITE' : 'HEADS');
const key = (type: WarningType, activityKey: string | null) => `${type}:${activityKey ?? '-'}`;

export interface Evaluation {
  desired: DesiredWarning[];
  /** Types this run could judge. Warnings of other types are left as they are (a holiday judges no dates). */
  evaluated: Set<WarningType>;
}

export function evaluateWarnings(input: WarnInput): Evaluation {
  const { today, items } = input;
  const desired: DesiredWarning[] = [];
  const evaluated = new Set<WarningType>();
  const t = toNum(today);
  const tracking = !!input.trackingStart;

  // The opening: judged every day, tracking or not.
  evaluated.add('OPENING_AT_RISK');
  if (input.forecastOpening && toNum(input.forecastOpening) > toNum(input.openingDate)) {
    const late = workDaysBetween(input.openingDate, input.forecastOpening, input.workDays, input.holidays);
    desired.push({
      dedupeKey: key('OPENING_AT_RISK', null),
      type: 'OPENING_AT_RISK',
      level: 'RED',
      activityKey: null,
      message: `Opening forecast ${shortDate(input.forecastOpening, true)}, ${plural(late, 'working day')} after ${shortDate(input.openingDate, true)}.`,
      reason: null,
      audience: 'HEADS',
    });
  }

  // Everything below compares with the saved baseline; before "Start tracking" there is none.
  if (!tracking) return { desired, evaluated };

  // Out of order is a state of the plan, not of the date: judged every day.
  evaluated.add('OUT_OF_ORDER');
  const byKey = new Map(items.map((a) => [a.key, a]));
  for (const [k, move] of input.reportedMoves) {
    const a = byKey.get(k);
    if (!a || a.isRecord || a.status === 'NOT_STARTED') continue;
    const waits = unfinishedWaits(a, { items, links: input.links });
    if (!waits.length) continue;
    const pour = /\.POUR$/.test(a.key) || /\bpour\b/i.test(a.name);
    const names = waits.slice(0, 2).map((w) => shortName(w.name));
    const rest = waits.length > 2 ? ` and ${waits.length - 2} more` : '';
    const why = input.lastLines.get(k)?.warnReason ?? null;
    desired.push({
      dedupeKey: key('OUT_OF_ORDER', a.key),
      type: 'OUT_OF_ORDER',
      level: pour ? 'RED' : 'AMBER',
      activityKey: a.key,
      message: `${shortName(a.name)} was ${move === 'DONE' ? 'finished' : 'started'} while it still waits for: ${names.join('; ')}${rest}.`,
      reason: why,
      audience: audienceOf(a),
    });
  }

  // A gated item reported done while one of its checks is still open: say what happens if the check is missed.
  evaluated.add('CHECK_OPEN');
  const open = new Map<string, NonNullable<WarnInput['openChecks']>>();
  for (const c of input.openChecks ?? []) {
    if (!open.has(c.gateKey)) open.set(c.gateKey, []);
    (open.get(c.gateKey) as NonNullable<WarnInput['openChecks']>).push(c);
  }
  for (const [k, move] of input.reportedMoves) {
    const a = byKey.get(k);
    const checks = open.get(k);
    if (!a || a.isRecord || a.status !== 'DONE' || move !== 'DONE' || !checks?.length) continue;
    const first = checks[0];
    const hard = ['cannot_fix', 'safety', 'licence'].includes(String(first.impact));
    desired.push({
      dedupeKey: key('CHECK_OPEN', a.key),
      type: 'CHECK_OPEN',
      level: hard ? 'RED' : 'AMBER',
      activityKey: a.key,
      message: `${shortName(a.name)} marked done while a check is open: ${shortName(first.title)}${checks.length > 1 ? ` (+${checks.length - 1} more)` : ''}.${first.ifMissed ? ` If missed: ${first.ifMissed}.` : ''}`,
      reason: null,
      audience: audienceOf(a),
    });
  }

  // Date-based rules: never on a holiday or a Sunday.
  const working = isWorkingDay(today, input.workDays, input.holidays);
  if (!working) return { desired, evaluated };
  evaluated.add('NOT_FINISHED');
  evaluated.add('REPORTED_NOT_DONE');
  evaluated.add('NOT_STARTED');
  evaluated.add('NO_ENTRY');

  for (const a of items) {
    if (a.isRecord || a.status === 'DONE') continue;
    const lvl = lateLevel({ status: a.status, plannedFinish: a.plannedFinish, forecastFinish: a.forecastFinish, latestFinish: a.latestFinish, critical: a.critical }, today);

    // Not finished: today is after the planned finish and it is not done.
    if (a.plannedFinish && t > toNum(a.plannedFinish)) {
      const late = workDaysBetween(a.plannedFinish, today, input.workDays, input.holidays);
      desired.push({
        dedupeKey: key('NOT_FINISHED', a.key),
        type: 'NOT_FINISHED',
        level: lvl,
        activityKey: a.key,
        message: `${shortName(a.name)} not done. Planned ${shortDate(a.plannedFinish)}. ${plural(Math.max(1, late), 'day')} late.`,
        reason: null,
        audience: audienceOf(a),
      });
    }

    // Reported not done: the latest word from site is "not done" or "blocked", and the item is due today or earlier.
    const last = input.lastLines.get(a.key);
    if (last && (last.action === 'NOT_DONE' || last.action === 'BLOCKED') && a.plannedFinish && t >= toNum(a.plannedFinish)) {
      desired.push({
        dedupeKey: key('REPORTED_NOT_DONE', a.key),
        type: 'REPORTED_NOT_DONE',
        level: lvl,
        activityKey: a.key,
        message: `${shortName(a.name)} reported ${last.action === 'BLOCKED' ? 'blocked' : 'not done'} on ${shortDate(last.reportDate)}.${last.reason ? ` Reason: ${last.reason}.` : ''}`,
        reason: last.reason,
        audience: audienceOf(a),
      });
    }

    // Not started: a critical item that should have started by now.
    if (a.critical && a.status === 'NOT_STARTED' && a.plannedStart && t > toNum(a.plannedStart)) {
      const late = workDaysBetween(a.plannedStart, today, input.workDays, input.holidays);
      desired.push({
        dedupeKey: key('NOT_STARTED', a.key),
        type: 'NOT_STARTED',
        level: 'AMBER',
        activityKey: a.key,
        message: `${shortName(a.name)} (critical) not started. Planned ${shortDate(a.plannedStart)}. ${plural(Math.max(1, late), 'day')} late.`,
        reason: null,
        audience: audienceOf(a),
      });
    }
  }

  // No entry: after 20:00 on a working day, nothing was reported although site work was planned.
  if (input.hour >= 20 && !input.reportDates.has(today)) {
    const planned = items.some(
      (a) =>
        !a.isRecord &&
        isSiteDepartment(a.department) &&
        a.status !== 'DONE' &&
        (a.status === 'IN_PROGRESS' || (!!a.plannedStart && !!a.plannedFinish && toNum(a.plannedStart) <= t && t <= toNum(a.plannedFinish))),
    );
    if (planned) {
      desired.push({
        dedupeKey: `NO_ENTRY:${today}`,
        type: 'NO_ENTRY',
        level: 'AMBER',
        activityKey: null,
        message: `No work entry for ${shortDate(today)}.`,
        reason: null,
        audience: 'SITE',
      });
    }
  }
  return { desired, evaluated };
}

export function isWorkingDay(date: string, workDays: number[], holidays: string[]): boolean {
  const dow = (((toNum(date) + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday
  return (workDays.length ? workDays : [1, 2, 3, 4, 5, 6]).includes(dow) && !holidays.includes(date);
}

// ── Reconcile ──────────────────────────────────────────────────────────

export interface StoredWarning {
  id: string;
  dedupeKey: string;
  type: string;
  level: string;
  status: string;
  message: string;
  reason: string | null;
  pushedRed: boolean;
}
export interface Reconciled {
  create: DesiredWarning[];
  /** Rows to change in place: the new text/level, whether it counts as new (re-opened). */
  update: { id: string; d: DesiredWarning; reopened: boolean }[];
  close: { id: string; note: string }[];
  /** Warnings that are red and have not been pushed yet. */
  pushRed: DesiredWarning[];
}

/** One open warning per key. Creates what is new, updates what changed, closes what is fixed. Never duplicates. */
export function reconcile(existing: StoredWarning[], ev: Evaluation, today: string, reportDates: Set<string>): Reconciled {
  const out: Reconciled = { create: [], update: [], close: [], pushRed: [] };
  const byKey = new Map(existing.map((w) => [w.dedupeKey, w]));
  const seen = new Set<string>();
  for (const d of ev.desired) {
    if (seen.has(d.dedupeKey)) continue; // never two for one key
    seen.add(d.dedupeKey);
    const row = byKey.get(d.dedupeKey);
    if (!row) {
      out.create.push(d);
      if (d.level === 'RED') out.pushRed.push(d);
    } else if (row.status === 'CLOSED') {
      out.update.push({ id: row.id, d, reopened: true });
      if (d.level === 'RED') out.pushRed.push(d);
    } else {
      if (row.message !== d.message || row.level !== d.level || row.reason !== d.reason) out.update.push({ id: row.id, d, reopened: false });
      if (d.level === 'RED' && !row.pushedRed) out.pushRed.push(d);
    }
  }
  for (const row of existing) {
    if (row.status !== 'OPEN' || seen.has(row.dedupeKey)) continue;
    if (row.type === 'NO_ENTRY') {
      const date = row.dedupeKey.slice('NO_ENTRY:'.length);
      if (reportDates.has(date)) out.close.push({ id: row.id, note: 'entry made' });
      else if (toNum(today) - toNum(date) > 7) out.close.push({ id: row.id, note: 'too old to fix' });
      continue;
    }
    if (ev.evaluated.has(row.type as WarningType)) out.close.push({ id: row.id, note: 'fixed' });
  }
  return out;
}

// ── Messages for people ────────────────────────────────────────────────

export const warnLevelRank = (l: string): number => (l === 'RED' ? 0 : 1);

/** One line for the daily push: "2 red, 5 amber. GF slab pour not done...". */
export function summaryLine(rows: { level: string; message: string }[]): string {
  const red = rows.filter((r) => r.level === 'RED').length;
  const amber = rows.length - red;
  const top = [...rows].sort((a, b) => warnLevelRank(a.level) - warnLevelRank(b.level))[0];
  const counts = [red ? `${red} red` : '', amber ? `${amber} amber` : ''].filter(Boolean).join(', ');
  return `${counts}. ${top ? top.message : ''}`.trim().slice(0, 180);
}

