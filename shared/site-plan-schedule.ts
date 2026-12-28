/**
 * Pure schedule maths for the site plan (a network of activities with FS / SS / FF links), no database.
 * A TypeScript port of the schedule engine used by TaskHub; the rules are the same.
 *
 * Calendar: working days are the weekdays in `workDays` (0 = Sunday ... 6 = Saturday, default Mon-Sat) minus the
 * holidays. Dates travel as 'YYYY-MM-DD' strings (never `new Date('YYYY-MM-DD')`, which shifts with the time zone);
 * inside, a date is a whole number of days since 1970-01-01 (UTC).
 *
 * Forward pass (early dates): a work activity with duration d >= 1 that starts on day s finishes on the (d-1)th working
 *   day after s. A zero-duration activity (a milestone, a gate) starts and finishes on the same day.
 *   FS: start >= the working day after the predecessor's finish + lag working days
 *       (a zero-duration predecessor lets the successor start on the same day)
 *   SS: start >= predecessor's start + lag      FF: finish >= predecessor's finish + lag
 *   snet (start no earlier than). A done activity is fixed at its actual dates. An in-progress activity has
 *   `remaining_days` left from the data date.
 * Backward pass: from the opening date, over activities that feed the opening (others are not constrained by it).
 * Total float = working days between early and late start. Critical = feeds the opening and float <= the float of the
 *   opening itself.
 */

const DAY_MS = 86400000;

export type PlanStatus = 'not_started' | 'in_progress' | 'done';
export type LinkType = 'FS' | 'SS' | 'FF';

export interface ScheduleActivity {
  id: string;
  duration: number;
  status: PlanStatus;
  remaining_days?: number | null;
  actual_start?: string | null;
  actual_finish?: string | null;
  snet?: string | null;
  feeds_opening?: boolean;
  /** false = left out of the plan (its condition is switched off). */
  condition_on?: boolean;
  is_opening?: boolean;
}

export interface ScheduleLink {
  pred: string;
  succ: string;
  type: LinkType | string;
  lag?: number;
}

export interface ScheduleInput {
  activities: ScheduleActivity[];
  links: ScheduleLink[];
  dataDate: string;
  opening: string;
  workDays?: number[];
  holidays?: string[];
  rainDays?: number;
}

export interface ScheduleRow {
  id: string;
  early_start: string;
  early_finish: string;
  late_start: string | null;
  late_finish: string | null;
  total_float: number | null;
  is_critical: boolean;
}

export interface Calendar {
  isWork: (n: number) => boolean;
  onOrAfter: (n: number) => number;
  onOrBefore: (n: number) => number;
  add: (n: number, k: number) => number;
  between: (a: number, b: number) => number;
}

export interface ScheduleResult {
  cycle?: false;
  byId: Map<string, ScheduleRow>;
  order: string[];
  opening: { early: string | null; projected?: string; target: string; float: number | null };
  calendar: Calendar;
}

export const toNum = (s: string): number => {
  const [y, m, d] = String(s).slice(0, 10).split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
};
export const toStr = (n: number): string => new Date(n * DAY_MS).toISOString().slice(0, 10);
export const dowOf = (n: number): number => (((n + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday

export function makeCalendar(workDays: number[] = [1, 2, 3, 4, 5, 6], holidays: string[] = []): Calendar {
  const days = new Set(workDays.length ? workDays : [1, 2, 3, 4, 5, 6]);
  const off = new Set(holidays.map((h) => toNum(h)));
  const isWork = (n: number): boolean => days.has(dowOf(n)) && !off.has(n);
  const onOrAfter = (n: number): number => {
    let x = n;
    for (let i = 0; i < 4000 && !isWork(x); i++) x += 1;
    return x;
  };
  const onOrBefore = (n: number): number => {
    let x = n;
    for (let i = 0; i < 4000 && !isWork(x); i++) x -= 1;
    return x;
  };
  /** Move k working days from a working day (k may be negative). */
  const add = (n: number, k: number): number => {
    let x = n;
    const step = k < 0 ? -1 : 1;
    for (let left = Math.abs(k); left > 0; left--) {
      do {
        x += step;
      } while (!isWork(x));
    }
    return x;
  };
  /** Working days from a to b (positive when b is later). */
  const between = (a: number, b: number): number => {
    if (a === b) return 0;
    const sign = a < b ? 1 : -1;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    let count = 0;
    for (let x = lo + 1; x <= hi; x++) if (isWork(x)) count++;
    return sign * count;
  };
  return { isWork, onOrAfter, onOrBefore, add, between };
}

/** Order the activities so every predecessor comes before its successors. Returns null when there is a cycle. */
export function topoOrder(ids: string[], links: { pred: string; succ: string }[]): string[] | null {
  const indeg = new Map(ids.map((id) => [id, 0]));
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const l of links) {
    if (!indeg.has(l.pred) || !indeg.has(l.succ)) continue;
    indeg.set(l.succ, (indeg.get(l.succ) as number) + 1);
    (out.get(l.pred) as string[]).push(l.succ);
  }
  const queue = ids.filter((id) => indeg.get(id) === 0);
  const order: string[] = [];
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++];
    order.push(id);
    for (const s of out.get(id) as string[]) {
      indeg.set(s, (indeg.get(s) as number) - 1);
      if (indeg.get(s) === 0) queue.push(s);
    }
  }
  return order.length === ids.length ? order : null;
}

/** Would adding pred -> succ close a loop? */
export function wouldCycle(links: { pred: string; succ: string }[], pred: string, succ: string): boolean {
  if (pred === succ) return true;
  const out = new Map<string, string[]>();
  for (const l of links) {
    if (!out.has(l.pred)) out.set(l.pred, []);
    (out.get(l.pred) as string[]).push(l.succ);
  }
  const seen = new Set<string>();
  const stack = [succ];
  while (stack.length) {
    const x = stack.pop() as string;
    if (x === pred) return true;
    if (seen.has(x)) continue;
    seen.add(x);
    for (const n of out.get(x) || []) stack.push(n);
  }
  return false;
}

interface Fwd {
  es: number;
  ef: number;
  len: number;
  eff?: number;
}
interface Bwd {
  lf: number;
  ls: number;
  blen: number;
  zero: boolean;
}

export function schedule(input: ScheduleInput): ScheduleResult | { cycle: true } {
  const { activities, links, dataDate, opening, workDays, holidays, rainDays = 0 } = input;
  const cal = makeCalendar(workDays, holidays || []);
  const live = activities.filter((a) => a.condition_on !== false);
  const liveIds = new Set(live.map((a) => a.id));
  const ls = links.filter((l) => liveIds.has(l.pred) && liveIds.has(l.succ));
  const order = topoOrder(
    live.map((a) => a.id),
    ls,
  );
  if (!order) return { cycle: true };
  const act = new Map(live.map((a) => [a.id, a]));
  const preds = new Map<string, ScheduleLink[]>(live.map((a) => [a.id, []]));
  const succs = new Map<string, ScheduleLink[]>(live.map((a) => [a.id, []]));
  for (const l of ls) {
    (preds.get(l.succ) as ScheduleLink[]).push(l);
    (succs.get(l.pred) as ScheduleLink[]).push(l);
  }

  const data = cal.onOrAfter(toNum(dataDate));
  const lenOf = (a: ScheduleActivity): number => {
    if (a.status === 'done') return Math.max(0, Number(a.duration) || 0);
    if (a.status === 'in_progress' && a.remaining_days != null) return Math.max(0, Number(a.remaining_days));
    return Math.max(0, Number(a.duration) || 0);
  };
  const finishFrom = (start: number, len: number): number => (len <= 0 ? start : cal.add(start, len - 1));
  const startFrom = (finish: number, len: number): number => (len <= 0 ? finish : cal.add(finish, -(len - 1)));

  const r = new Map<string, Fwd>();
  // forward
  for (const id of order) {
    const a = act.get(id) as ScheduleActivity;
    const len = lenOf(a);
    if (a.status === 'done') {
      // Finished work is fixed. Without a recorded date it counts as finished on the working day before the data date.
      const f = a.actual_finish ? toNum(a.actual_finish) : data;
      const st = a.actual_start ? toNum(a.actual_start) : f;
      // Shown on the data date, but what waits for it may start that day (it was finished before).
      r.set(id, { es: st, ef: f, len, eff: a.actual_finish ? f : cal.add(data, -1) });
      continue;
    }
    if (a.status === 'in_progress') {
      // Already under way: it started on its actual start and has `remaining_days` left from the data date.
      const es0 = a.actual_start ? toNum(a.actual_start) : data;
      r.set(id, { es: es0, ef: finishFrom(Math.max(data, cal.onOrAfter(es0)), len), len });
      continue;
    }
    let es = data;
    if (a.snet) es = Math.max(es, cal.onOrAfter(toNum(a.snet)));
    let minEf = -Infinity;
    for (const l of preds.get(id) as ScheduleLink[]) {
      const p = r.get(l.pred) as Fwd;
      const lag = Number(l.lag) || 0;
      if (l.type === 'SS') es = Math.max(es, cal.add(cal.onOrAfter(p.es), lag));
      else if (l.type === 'FF') minEf = Math.max(minEf, cal.add(cal.onOrAfter(p.ef), lag));
      else {
        // Finish to start. A zero-length activity (milestone) on either side lets the other start the same day.
        const pf = cal.onOrAfter(p.eff ?? p.ef);
        const same = len <= 0 || (p.len <= 0 && p.ef <= data);
        es = Math.max(es, same ? cal.add(pf, lag) : cal.add(pf, 1 + lag));
      }
    }
    let ef = finishFrom(es, len);
    if (minEf > ef) {
      ef = minEf;
      es = Math.max(es, startFrom(ef, len));
    }
    r.set(id, { es, ef, len });
  }

  // opening
  const openId = live.find((a) => a.is_opening)?.id;
  const openRes = openId != null ? (r.get(openId) as Fwd) : null;
  const openDate = cal.onOrBefore(toNum(opening));
  const target = rainDays ? cal.add(openDate, -rainDays) : openDate;

  // backward. Finished work takes no future time. An activity that does not feed the opening is only held back by
  // its own successors (and by the opening date itself when it has none).
  const late = new Map<string, Bwd>();
  for (const id of [...order].reverse()) {
    const a = act.get(id) as ScheduleActivity;
    const x = r.get(id) as Fwd;
    const blen = a.status === 'done' ? 0 : x.len;
    let lf = Infinity;
    if (id === openId) lf = target;
    for (const l of a.feeds_opening === false ? [] : (succs.get(id) as ScheduleLink[])) {
      const sl = late.get(l.succ);
      if (!sl) continue;
      if ((act.get(l.succ) as ScheduleActivity).feeds_opening === false) continue;
      const lag = Number(l.lag) || 0;
      let cand: number;
      if (l.type === 'SS') cand = finishFrom(cal.add(sl.ls, -lag), blen);
      else if (l.type === 'FF') cand = cal.add(sl.lf, -lag);
      else {
        const same = sl.zero || (blen <= 0 && x.ef <= data);
        cand = same ? cal.add(sl.ls, -lag) : cal.add(sl.ls, -(1 + lag));
      }
      lf = Math.min(lf, cand);
    }
    if (lf === Infinity) lf = target;
    late.set(id, { lf, ls: startFrom(lf, blen), blen, zero: x.len <= 0 });
  }

  const openFloat = openRes ? cal.between(openRes.ef, target) : 0;
  const byId = new Map<string, ScheduleRow>();
  for (const a of live) {
    const x = r.get(a.id) as Fwd;
    const l = late.get(a.id);
    const out: ScheduleRow = {
      id: a.id,
      early_start: toStr(x.es),
      early_finish: toStr(x.ef),
      late_start: l ? toStr(l.ls) : null,
      late_finish: l ? toStr(l.lf) : null,
      total_float: l ? cal.between(x.es, l.ls) : null,
      is_critical: false,
    };
    if (l && a.status !== 'done' && a.feeds_opening !== false) out.is_critical = (out.total_float as number) <= openFloat;
    byId.set(a.id, out);
  }
  return {
    byId,
    order,
    opening: openRes
      ? {
          early: toStr(openRes.ef),
          projected: toStr(rainDays ? cal.add(openRes.ef, rainDays) : openRes.ef),
          target: toStr(target),
          float: openFloat,
        }
      : { early: null, target: toStr(target), float: null },
    calendar: cal,
  };
}
