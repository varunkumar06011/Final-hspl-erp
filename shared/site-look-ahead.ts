/**
 * Look-ahead: what the owner must line up before work starts. Pure (no database, no clock).
 *
 * Machines and gangs are found from the plan itself: each rule names the plan items that need a resource and how many days
 * ahead it must be booked. `bookBy = start - leadDays`. The lead times are typical defaults, NOT facts; an admin can change
 * every one (stored with the plan), and a supplier's written quote always wins.
 */
import { addCalendarDays } from './site-plan.js';
import { toNum } from './site-plan-schedule.js';
import { itemFloors, type WorkItem } from './site-work.js';

export interface ResourceRule {
  key: string;
  /** Typical days ahead to book it. */
  leadDays: number;
  match: RegExp;
}

export const RESOURCE_RULES: ResourceRule[] = [
  { key: 'EXCAVATOR', leadDays: 10, match: /excavat|earth ?work|backfill|dewater/i },
  { key: 'PILING_SHORING', leadDays: 42, match: /\bpil(e|es|ing)\b|shoring|diaphragm/i },
  { key: 'TOWER_CRANE', leadDays: 42, match: /column|\bslab\b|\bbeam|shear wall|lift core|staircase/i },
  { key: 'CONCRETE_PUMP', leadDays: 10, match: /concret|\bcast\b|\bpour|casting/i },
  { key: 'SHUTTERING_SETS', leadDays: 10, match: /formwork|shutter|centering|centring/i },
  { key: 'BLOCK_HOIST', leadDays: 7, match: /block|brick|masonry/i },
  { key: 'PLASTER_MACHINE', leadDays: 10, match: /plaster/i },
  { key: 'SCISSOR_LIFT', leadDays: 10, match: /ceiling|duct|sprinkler|cable tray|false ceiling/i },
];
export const RESOURCE_KEYS = RESOURCE_RULES.map((r) => r.key);
export const DEFAULT_LOOK_AHEAD_DAYS = 42;
const MAX_PER_RESOURCE = 8;

export type LeadOverrides = Partial<Record<string, number>>;
export type NeedState = 'IN_USE' | 'OVERDUE' | 'BOOK_NOW' | 'UPCOMING';

export interface ResourceNeed {
  resource: string;
  activityKey: string;
  activityName: string;
  floor: string | null;
  needFrom: string;
  bookBy: string;
  leadDays: number;
  state: NeedState;
  daysToBook: number;
}

const startOf = (a: WorkItem): string | null => a.forecastStart ?? a.plannedStart ?? null;

/**
 * Machines and gangs to line up. One line per plan item that needs them, earliest first, at most 8 per resource.
 * A resource whose first item is already under way shows "in use" (the next lines are the follow-on work).
 */
export function resourceNeeds(items: WorkItem[], today: string, windowDays = DEFAULT_LOOK_AHEAD_DAYS, overrides: LeadOverrides = {}): ResourceNeed[] {
  const out: ResourceNeed[] = [];
  const t = toNum(today);
  for (const rule of RESOURCE_RULES) {
    const lead = Math.max(0, Math.round(overrides[rule.key] ?? rule.leadDays));
    const mine = items
      .filter((a) => !a.isRecord && a.kind !== 'milestone' && a.status !== 'DONE' && rule.match.test(a.name) && startOf(a))
      .sort((x, y) => toNum(startOf(x)!) - toNum(startOf(y)!));
    let kept = 0;
    for (const a of mine) {
      if (kept >= MAX_PER_RESOURCE) break;
      const start = a.status === 'IN_PROGRESS' && a.actualStart ? a.actualStart : startOf(a)!;
      const bookBy = addCalendarDays(start, -lead);
      const daysToBook = toNum(bookBy) - t;
      const inUse = a.status === 'IN_PROGRESS';
      // Outside the window only matters when it is overdue or in use.
      if (!inUse && daysToBook > windowDays) continue;
      const state: NeedState = inUse ? 'IN_USE' : daysToBook < 0 ? 'OVERDUE' : daysToBook <= 7 ? 'BOOK_NOW' : 'UPCOMING';
      out.push({ resource: rule.key, activityKey: a.key, activityName: a.name, floor: itemFloors(a)[0] ?? a.floor ?? null, needFrom: start, bookBy, leadDays: lead, state, daysToBook });
      kept++;
    }
  }
  const rank: Record<NeedState, number> = { OVERDUE: 0, BOOK_NOW: 1, UPCOMING: 2, IN_USE: 3 };
  return out.sort((x, y) => rank[x.state] - rank[y.state] || x.daysToBook - y.daysToBook);
}

export interface StartingItem {
  key: string;
  name: string;
  floor: string | null;
  department: string | null;
  start: string;
  critical: boolean;
}

/** Work that starts inside the window (not records or milestones), earliest first. */
export function startingSoon(items: (WorkItem & { critical?: boolean })[], today: string, windowDays = DEFAULT_LOOK_AHEAD_DAYS, limit = 80): StartingItem[] {
  const t = toNum(today);
  return items
    .filter((a) => !a.isRecord && a.kind !== 'milestone' && a.status === 'NOT_STARTED' && startOf(a))
    .map((a) => ({ a, d: toNum(startOf(a)!) - t }))
    .filter((x) => x.d >= 0 && x.d <= windowDays)
    .sort((x, y) => x.d - y.d)
    .slice(0, limit)
    .map(({ a }) => ({ key: a.key, name: a.name, floor: itemFloors(a)[0] ?? a.floor ?? null, department: a.department ?? null, start: startOf(a)!, critical: !!a.critical }));
}

/** Only these resources may be changed from the app. */
export const isResourceKey = (k: string): boolean => RESOURCE_KEYS.includes(k);
