/**
 * Site plan ("road to opening"): plan file validation, the glue between stored rows and the schedule engine,
 * and the small pure helpers the screens and the warnings share. No database, no clock of its own.
 */
import { schedule, makeCalendar, toNum, toStr, type ScheduleActivity, type ScheduleLink, type PlanStatus } from './site-plan-schedule.js';
import { UserRole, SUPER_ADMIN_GRANT, isAdminRole } from './enums.js';

export type SitePlanStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'DONE';
export const SITE_PLAN_STATUSES: readonly SitePlanStatus[] = ['NOT_STARTED', 'IN_PROGRESS', 'DONE'];
export const SITE_PLAN_PROJECT_CODE = 'VGH';
/** Departments whose items are worked on site; everything else is office work (heads only). */
export const SITE_DEPARTMENTS: readonly string[] = ['Construction', 'MEP'];

export const isSiteDepartment = (department: string | null | undefined): boolean =>
  SITE_DEPARTMENTS.some((d) => String(department ?? '').toLowerCase().startsWith(d.toLowerCase()));

// ── Dates ──────────────────────────────────────────────────────────────

/** Today's date in India ('YYYY-MM-DD'), whatever time zone the server runs in. */
export function todayIST(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
/** Hour of the day (0-23) in India. */
export function hourIST(now: Date = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23' }).format(now));
}
export const isDateStr = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && toStr(toNum(s)) === s;
export const addCalendarDays = (date: string, days: number): string => toStr(toNum(date) + days);
export const daysBetween = (a: string, b: string): number => toNum(b) - toNum(a);
/** The later of two dates. */
export const laterDate = (a: string, b: string): string => (toNum(a) >= toNum(b) ? a : b);

// ── Plan file ──────────────────────────────────────────────────────────

export interface PlanFilePred {
  key: string;
  type: 'FS' | 'SS' | 'FF';
  lag: number;
}
export interface PlanFileActivity {
  key: string;
  code: string | null;
  name: string;
  department: string | null;
  category: string | null;
  category_code: string | null;
  position: number | null;
  floor: string | null;
  area: string | null;
  kind: string;
  is_record: boolean;
  duration_days: number;
  status: SitePlanStatus;
  confirm_on_site: boolean;
  owner: string | null;
  is_estimate: boolean;
  priority: string | null;
  snet: string | null;
  feeds_opening: boolean;
  condition_key: string | null;
  is_opening: boolean;
  block: string | null;
  note: string | null;
  preds: PlanFilePred[];
}
export interface PlanFile {
  meta: {
    programme?: string;
    project_code?: string;
    opening_date: string;
    site_start_date?: string;
    snapshot_date?: string;
    work_days?: number[];
    holidays?: string[];
    rain_days?: number;
    [k: string]: unknown;
  };
  floors?: unknown[];
  stages?: unknown[];
  conditions?: { key: string; name?: string; default?: boolean; activities?: string[]; feeds?: string; note?: string }[];
  activities: PlanFileActivity[];
  blocks?: unknown[];
  block_links?: unknown[];
  check_templates?: unknown[];
  checks?: unknown[];
  approvals?: unknown[];
  long_lead?: unknown[];
  drawing_issues?: unknown[];
  conflicts?: unknown[];
}

export interface PlanValidation {
  ok: boolean;
  errors: string[];
  counts: { activities: number; links: number; checks: number; blocks: number; critical?: number };
}

/** Checks a parsed plan.json: shape, unique keys, every link resolves, no cycles. Never throws. */
export function validatePlanFile(raw: unknown): PlanValidation {
  const errors: string[] = [];
  const counts: PlanValidation['counts'] = { activities: 0, links: 0, checks: 0, blocks: 0 };
  const plan = raw as Partial<PlanFile> | null;
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.activities)) {
    return { ok: false, errors: ['The file has no activities list.'], counts };
  }
  const meta = plan.meta;
  if (!meta || !isDateStr(meta.opening_date)) errors.push('meta.opening_date is missing or not a date.');
  if (meta?.snapshot_date != null && !isDateStr(meta.snapshot_date)) errors.push('meta.snapshot_date is not a date.');
  const keys = new Set<string>();
  const dup = new Set<string>();
  let openings = 0;
  for (const a of plan.activities) {
    if (!a || typeof a.key !== 'string' || !a.key) {
      errors.push('An activity has no key.');
      continue;
    }
    if (keys.has(a.key)) dup.add(a.key);
    keys.add(a.key);
    if (typeof a.name !== 'string' || !a.name) errors.push(`${a.key}: name is missing.`);
    if (!Number.isFinite(Number(a.duration_days)) || Number(a.duration_days) < 0) errors.push(`${a.key}: duration is not valid.`);
    if (!SITE_PLAN_STATUSES.includes(a.status)) errors.push(`${a.key}: status "${String(a.status)}" is not valid.`);
    if (a.snet != null && !isDateStr(a.snet)) errors.push(`${a.key}: start-no-earlier-than is not a date.`);
    if (a.is_opening) openings++;
  }
  if (dup.size) errors.push(`Keys used twice: ${[...dup].slice(0, 5).join(', ')}${dup.size > 5 ? '...' : ''}.`);
  if (openings !== 1) errors.push(`Exactly one activity must be the opening (found ${openings}).`);
  const links: { pred: string; succ: string }[] = [];
  let unresolved = 0;
  for (const a of plan.activities) {
    for (const p of a?.preds ?? []) {
      links.push({ pred: p.key, succ: a.key });
      if (!keys.has(p.key)) {
        unresolved++;
        if (unresolved <= 5) errors.push(`${a.key} waits for ${p.key}, which is not in the plan.`);
      }
      if (!['FS', 'SS', 'FF'].includes(p.type)) errors.push(`${a.key}: link type "${String(p.type)}" is not valid.`);
    }
  }
  if (unresolved > 5) errors.push(`${unresolved - 5} more links point at missing activities.`);
  counts.activities = plan.activities.length;
  counts.links = links.length;
  counts.checks = Array.isArray(plan.checks) ? plan.checks.length : 0;
  counts.blocks = Array.isArray(plan.blocks) ? plan.blocks.length : 0;
  if (!errors.length) {
    const res = scheduleFromFile(plan as PlanFile);
    if ('cycle' in res) errors.push('The plan has a loop: some activities wait for each other.');
    else counts.critical = [...res.rows.values()].filter((r) => r.critical).length;
  }
  return { ok: errors.length === 0, errors, counts };
}

// ── Engine glue ────────────────────────────────────────────────────────

export interface EngineActivityRow {
  key: string;
  durationDays: number;
  status: string;
  remainingDays?: number | null;
  actualStart?: string | null;
  actualFinish?: string | null;
  snet?: string | null;
  feedsOpening?: boolean;
  conditionKey?: string | null;
  isOpening?: boolean;
}
export interface EngineLinkRow {
  predKey: string;
  succKey: string;
  type: string;
  lag: number;
}
export interface EngineConfig {
  openingDate: string;
  dataDate: string;
  workDays: number[];
  holidays: string[];
  rainDays: number;
  /** condition key -> switched on. A condition not listed is on. */
  conditions?: Record<string, boolean>;
}
export interface ForecastRow {
  forecastStart: string;
  forecastFinish: string;
  latestStart: string | null;
  latestFinish: string | null;
  floatDays: number | null;
  critical: boolean;
}
export interface PlanComputation {
  rows: Map<string, ForecastRow>;
  opening: { early: string | null; target: string; float: number | null; projected?: string };
}

const toEngineStatus = (s: string): PlanStatus => (s === 'DONE' ? 'done' : s === 'IN_PROGRESS' ? 'in_progress' : 'not_started');

/** The data date: today in India, or the stored data date when that is later. */
export const effectiveDataDate = (stored: string | null | undefined, today: string): string => (stored ? laterDate(stored, today) : today);

export function computePlan(activities: EngineActivityRow[], links: EngineLinkRow[], cfg: EngineConfig): PlanComputation | { cycle: true } {
  const acts: ScheduleActivity[] = activities.map((a) => ({
    id: a.key,
    duration: a.durationDays,
    status: toEngineStatus(a.status),
    remaining_days: a.remainingDays ?? null,
    actual_start: a.actualStart ?? null,
    actual_finish: a.actualFinish ?? null,
    snet: a.snet ?? null,
    // A switched-off condition keeps the activity in the plan (it still gets dates) but it no longer holds up the opening.
    feeds_opening: a.feedsOpening !== false && (a.conditionKey ? cfg.conditions?.[a.conditionKey] !== false : true),
    is_opening: !!a.isOpening,
  }));
  const ls: ScheduleLink[] = links.map((l) => ({ pred: l.predKey, succ: l.succKey, type: l.type, lag: l.lag }));
  const res = schedule({
    activities: acts,
    links: ls,
    dataDate: cfg.dataDate,
    opening: cfg.openingDate,
    workDays: cfg.workDays,
    holidays: cfg.holidays,
    rainDays: cfg.rainDays,
  });
  if ('cycle' in res && res.cycle) return { cycle: true };
  const ok = res as Exclude<typeof res, { cycle: true }>;
  const rows = new Map<string, ForecastRow>();
  for (const [id, r] of ok.byId) {
    rows.set(id, {
      forecastStart: r.early_start,
      forecastFinish: r.early_finish,
      latestStart: r.late_start,
      latestFinish: r.late_finish,
      floatDays: r.total_float,
      critical: r.is_critical,
    });
  }
  return { rows, opening: ok.opening };
}

/** Runs the engine on a plan file as it stands (used to validate an import and in tests). */
export function scheduleFromFile(plan: PlanFile, dataDate?: string): PlanComputation | { cycle: true } {
  const conditions: Record<string, boolean> = {};
  for (const c of plan.conditions ?? []) conditions[c.key] = !!c.default;
  const activities: EngineActivityRow[] = plan.activities.map((a) => ({
    key: a.key,
    durationDays: a.duration_days,
    status: a.status,
    snet: a.snet,
    feedsOpening: a.feeds_opening,
    conditionKey: a.condition_key,
    isOpening: a.is_opening,
  }));
  const links: EngineLinkRow[] = plan.activities.flatMap((a) => a.preds.map((p) => ({ predKey: p.key, succKey: a.key, type: p.type, lag: p.lag })));
  return computePlan(activities, links, {
    openingDate: plan.meta.opening_date,
    dataDate: dataDate ?? plan.meta.snapshot_date ?? todayIST(),
    workDays: plan.meta.work_days ?? [1, 2, 3, 4, 5, 6],
    holidays: plan.meta.holidays ?? [],
    rainDays: plan.meta.rain_days ?? 0,
    conditions,
  });
}

// ── Lateness helpers (shared by the screens and the warnings) ──────────

export interface LatenessInput {
  status: string;
  plannedFinish: string | null;
  forecastFinish: string | null;
  latestFinish: string | null;
  critical: boolean;
}
export type WarnLevel = 'AMBER' | 'RED';

/** Working days between two dates on the project calendar (positive when b is later). */
export function workDaysBetween(a: string, b: string, workDays: number[], holidays: string[]): number {
  return makeCalendar(workDays, holidays).between(toNum(a), toNum(b));
}

/** Red when past the latest finish, or the item is critical; otherwise amber. */
export function lateLevel(item: LatenessInput, today: string): WarnLevel {
  if (item.critical) return 'RED';
  if (item.latestFinish && toNum(today) > toNum(item.latestFinish)) return 'RED';
  return 'AMBER';
}

// ── Who may do what ────────────────────────────────────────────────────

/** Import, go-live and baseline reset: Admin 1, Admin 2 and super admins. */
export function canAdminSitePlan(role: string, extraPermissions?: readonly string[] | null): boolean {
  return isAdminRole(role) || !!extraPermissions?.includes(SUPER_ADMIN_GRANT);
}
/** Heads may fix plan statuses and which item a report line was matched to. */
export function isPlanHead(role: string, extraPermissions?: readonly string[] | null): boolean {
  return canAdminSitePlan(role, extraPermissions) || role === UserRole.PROJECT_HEAD || role === UserRole.HEAD_OF_CONSTRUCTION;
}

// ── Import diff (re-import updates by key and never touches progress) ──

/** Columns a re-import may change. Status, actual dates, remaining days, percent and the baseline are never in this list. */
export const IMPORT_CONTENT_FIELDS = [
  'code', 'name', 'department', 'category', 'categoryCode', 'position', 'floor', 'area', 'kind', 'isRecord',
  'durationDays', 'owner', 'isEstimate', 'priority', 'snet', 'feedsOpening', 'conditionKey', 'isOpening', 'block', 'note',
] as const;
export type ImportContentField = (typeof IMPORT_CONTENT_FIELDS)[number];
export type ImportContent = Record<ImportContentField, string | number | boolean | null>;

export function fileActivityContent(a: PlanFileActivity): ImportContent {
  return {
    code: a.code ?? null,
    name: a.name,
    department: a.department ?? null,
    category: a.category ?? null,
    categoryCode: a.category_code ?? null,
    position: a.position ?? null,
    floor: a.floor ?? null,
    area: a.area ?? null,
    kind: a.kind ?? 'work',
    isRecord: !!a.is_record,
    durationDays: Number(a.duration_days) || 0,
    owner: a.owner ?? null,
    isEstimate: !!a.is_estimate,
    priority: a.priority == null ? null : String(a.priority),
    snet: a.snet ?? null,
    feedsOpening: a.feeds_opening !== false,
    conditionKey: a.condition_key ?? null,
    isOpening: !!a.is_opening,
    block: a.block ?? null,
    note: a.note ?? null,
  };
}

export interface ImportDiff {
  created: string[];
  updated: string[];
  unchanged: string[];
  /** In the database but not in the file: kept as they are. */
  notInFile: string[];
  linksAdded: number;
  linksRemoved: number;
  linksChanged: number;
}

export function diffImport(
  existing: ({ key: string } & Partial<ImportContent>)[],
  existingLinks: { predKey: string; succKey: string; type: string; lag: number }[],
  file: PlanFile,
): ImportDiff {
  const byKey = new Map(existing.map((e) => [e.key, e]));
  const seen = new Set<string>();
  const out: ImportDiff = { created: [], updated: [], unchanged: [], notInFile: [], linksAdded: 0, linksRemoved: 0, linksChanged: 0 };
  for (const a of file.activities) {
    seen.add(a.key);
    const row = byKey.get(a.key);
    if (!row) {
      out.created.push(a.key);
      continue;
    }
    const next = fileActivityContent(a);
    const same = IMPORT_CONTENT_FIELDS.every((f) => (row[f] ?? null) === next[f]);
    (same ? out.unchanged : out.updated).push(a.key);
  }
  for (const e of existing) if (!seen.has(e.key)) out.notInFile.push(e.key);
  const have = new Map(existingLinks.map((l) => [`${l.predKey}>${l.succKey}:${l.type}`, l.lag]));
  const want = new Map<string, number>();
  for (const a of file.activities) for (const p of a.preds ?? []) want.set(`${p.key}>${a.key}:${p.type}`, Number(p.lag) || 0);
  for (const [k, lag] of want) {
    if (!have.has(k)) out.linksAdded++;
    else if (have.get(k) !== lag) out.linksChanged++;
  }
  for (const k of have.keys()) if (!want.has(k)) out.linksRemoved++;
  return out;
}

// ── Screen tabs ────────────────────────────────────────────────────────

export type PlanTab = 'today' | 'week' | 'late' | 'critical' | 'all';
export interface TabActivity {
  status: string;
  isRecord: boolean;
  critical: boolean;
  plannedStart: string | null;
  plannedFinish: string | null;
  forecastStart: string | null;
  forecastFinish: string | null;
}
/** The dates people are held to: the saved baseline, else the current forecast. */
export const plannedWindow = (a: TabActivity): { start: string | null; finish: string | null } => ({
  start: a.plannedStart ?? a.forecastStart,
  finish: a.plannedFinish ?? a.forecastFinish,
});
/** Not done, and past its planned finish. Needs a baseline: before "Start tracking" nothing is late. */
export const isLate = (a: TabActivity, today: string): boolean =>
  !a.isRecord && a.status !== 'DONE' && !!a.plannedFinish && toNum(today) > toNum(a.plannedFinish);

export function inTab(a: TabActivity, tab: PlanTab, today: string): boolean {
  if (tab === 'all') return true;
  if (a.isRecord) return false;
  if (tab === 'critical') return a.critical && a.status !== 'DONE';
  if (tab === 'late') return isLate(a, today);
  if (a.status === 'DONE') return false;
  const w = plannedWindow(a);
  if (!w.start || !w.finish) return false;
  const t = toNum(today);
  if (tab === 'today') return a.status === 'IN_PROGRESS' || (toNum(w.start) <= t && t <= toNum(w.finish)) ;
  // week: planned window touches today .. today + 6
  return toNum(w.start) <= t + 6 && toNum(w.finish) >= t;
}
