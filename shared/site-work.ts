/**
 * "Today's work": turning a supervisor's words into plan changes.
 *
 * Everything here is pure (no database, no model, no clock). The model only proposes: for each piece of work in the
 * entry it names one key from a shortlist this file builds. THIS file decides what is marked at once, what is asked,
 * and what is only saved. The entry text is data, never instructions.
 */
import { words } from './progress-match.js';
import { toNum } from './site-plan-schedule.js';
import { addCalendarDays, plannedWindow, type TabActivity } from './site-plan.js';

export type WorkAction = 'STARTED' | 'PROGRESS' | 'DONE' | 'NOT_DONE' | 'BLOCKED' | 'PLAN';
export const WORK_ACTIONS: readonly WorkAction[] = ['STARTED', 'PROGRESS', 'DONE', 'NOT_DONE', 'BLOCKED', 'PLAN'];

/** What the model returns for one piece of work. */
export interface ModelEntry {
  phrase: string;
  key: string | null;
  others: string[];
  action: WorkAction;
  percent: number | null;
  reason: string | null;
  sure: boolean;
}

export interface WorkItem extends TabActivity {
  key: string;
  code: string | null;
  name: string;
  floor: string | null;
  department: string | null;
  kind: string;
  status: string;
  durationDays?: number;
  remainingDays?: number | null;
  actualStart?: string | null;
  actualFinish?: string | null;
  percent?: number | null;
}
export interface WorkLink {
  predKey: string;
  succKey: string;
  type: string;
}

/** How far ahead "due" reaches, in calendar days. */
export const DUE_HORIZON_DAYS = 14;
export const MAX_CHOICES = 3;
export const MAX_REPORT_DAYS_BACK = 7;

// ── Floors (CONTEXT section 6) ─────────────────────────────────────────

export const FLOOR_CODES = ['CEL', 'GF', 'F1', 'F2', 'F3', 'F4', 'ROOF'] as const;
export type FloorCode = (typeof FLOOR_CODES)[number];
export const FLOOR_WORDS: Record<FloorCode, string> = {
  CEL: 'cellar', GF: 'ground floor', F1: '1st floor', F2: '2nd floor', F3: '3rd floor', F4: '4th floor', ROOF: 'roof',
};

const LEVEL_KEY = /^C\.L(\d)\.([A-Z]+)$/;
/** Slab level and trade suffix of a structure key such as C.L2.RBR (level 2, RBR). */
export function structureKey(key: string): { level: number; suffix: string } | null {
  const m = LEVEL_KEY.exec(key);
  return m ? { level: Number(m[1]), suffix: m[2] } : null;
}

/**
 * Floors an item can be reported under. A column item belongs to the floor BELOW its slab (C.L2.COL = ground floor
 * columns). A slab item carries its own floor, and the floor under it (its roof): C.L1.* is the "ground floor slab"
 * and also the "cellar roof"; C.L2.* is the "1st floor slab" and also the ground floor's roof.
 */
export function itemFloors(a: Pick<WorkItem, 'key' | 'floor'>): FloorCode[] {
  const s = structureKey(a.key);
  if (s) {
    const own = FLOOR_CODES[s.level];
    const below = FLOOR_CODES[s.level - 1];
    if (s.suffix === 'COL') return below ? [below] : [];
    return [own, below].filter((f): f is FloorCode => !!f);
  }
  return a.floor && (FLOOR_CODES as readonly string[]).includes(a.floor) ? [a.floor as FloorCode] : [];
}
/** The floor the model is told for a candidate. */
export const matchFloor = (a: Pick<WorkItem, 'key' | 'floor'>): string | null => {
  const s = structureKey(a.key);
  if (s?.suffix === 'COL') return FLOOR_CODES[s.level - 1] ?? null;
  return a.floor ?? null;
};

export interface FloorMention {
  floor: FloorCode;
  /** "cellar roof", "1st floor roof": the words themselves settle which slab is meant. */
  explicit: boolean;
}

/** Floors named in the entry words (English, Telugu, short forms). */
export function floorsMentioned(text: string): FloorMention[] {
  let t = ` ${text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')} `;
  const out = new Map<FloorCode, boolean>();
  const add = (f: FloorCode, explicit: boolean) => {
    if (!out.has(f) || explicit) out.set(f, explicit);
  };
  // "X roof" names the slab above X: the words settle which slab is meant, and X itself is not a separate mention.
  const roofs: [RegExp, FloorCode][] = [
    [/ (?:cellar|basement|సెల్లార్|బేస్‌మెంట్) (?:roof|top) /, 'GF'],
    [/ (?:ground|gf|g f|గ్రౌండ్)(?: floor)? roof /, 'F1'],
    [/ (?:1st|first|f1|మొదటి)(?: floor)? roof /, 'F2'],
    [/ (?:2nd|second|f2|రెండవ)(?: floor)? roof /, 'F3'],
    [/ (?:3rd|third|f3|మూడవ)(?: floor)? roof /, 'F4'],
  ];
  for (const [re, floor] of roofs) {
    if (re.test(t)) {
      add(floor, true);
      t = t.replace(re, ' ');
    }
  }
  if (/ (cellar|basement|సెల్లార్|బేస్‌మెంట్) /.test(t)) add('CEL', false);
  if (/ (ground|gf|g f|గ్రౌండ్) /.test(t)) add('GF', false);
  if (/ (1st|first|f1|మొదటి) /.test(t)) add('F1', false);
  if (/ (2nd|second|f2|రెండవ) /.test(t)) add('F2', false);
  if (/ (3rd|third|f3|మూడవ) /.test(t)) add('F3', false);
  if (/ (4th|fourth|f4|నాలుగవ) /.test(t)) add('F4', false);
  if (/ (terrace|టెర్రేస్) /.test(t) || / roof slab /.test(t) || / top floor /.test(t)) add('ROOF', false);
  const m = / (\d)(?:st|nd|rd|th)? (?:floor|flr) /.exec(t);
  const f = m && (['', 'F1', 'F2', 'F3', 'F4'] as const)[Number(m[1])];
  if (f) add(f as FloorCode, false);
  return [...out.entries()].map(([floor, explicit]) => ({ floor, explicit }));
}

// ── Words ──────────────────────────────────────────────────────────────

/** Site words that the general matcher does not know yet (CONTEXT section 6). */
const SITE_WORDS: Record<string, string> = {
  rod: 'steel', rods: 'steel', rodwork: 'steel', bending: 'steel', bbs: 'steel', 'రాడ్': 'steel', 'రాడ్లు': 'steel', 'స్టీల్': 'steel',
  concrete: 'pour', concreting: 'pour', casting: 'pour', cast: 'pour', casted: 'pour', pouring: 'pour', poured: 'pour', pump: 'pour', rmc: 'pour',
  'కాంక్రీట్': 'pour', 'కాంక్రీటు': 'pour', 'పోత': 'pour',
  props: 'deshuttering', deshuttering: 'deshuttering', destaging: 'deshuttering', stripping: 'deshuttering',
  sleeve: 'sleeve', sleeves: 'sleeve', embed: 'sleeve', embeds: 'sleeve', embedded: 'sleeve', embedment: 'sleeve', pvc: 'sleeve',
  opening: 'opening', openings: 'opening', hole: 'opening', holes: 'opening', cutout: 'opening', cutouts: 'opening',
  duct: 'shaft', ducts: 'shaft', riser: 'shaft', risers: 'shaft', shafts: 'shaft',
  dg: 'generator', gen: 'generator', genset: 'generator', ot: 'theatre', ots: 'theatre', theater: 'theatre',
  'షట్టరింగ్': 'shuttering', 'సెంట్రింగ్': 'shuttering', 'ఇటుక': 'brickwork', 'ప్లాస్టరింగ్': 'plaster',
  'లిఫ్ట్': 'lift', 'స్లాబ్': 'slab', 'కాలమ్': 'column', 'పిల్లర్': 'column', 'పిల్లర్లు': 'column',
};
/** Words that say little on their own. */
const GENERIC = new Set(['slab', 'floor', 'level', 'work', 'done', 'complete', 'completed', 'half', 'finished', 'started', 'start', 'today', 'part', 'not', 'no', 'ground', 'cellar', 'terrace', '1', '2', '3', '4', 'ongoing', 'going', 'progress']);

function canon(text: string): string[] {
  const swapped = text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .split(' ')
    .filter(Boolean)
    .map((w) => SITE_WORDS[w] ?? w)
    .join(' ');
  return words(swapped);
}
const sameWord = (a: string, b: string): boolean => a === b || (a.length >= 5 && b.length >= 5 && (a.startsWith(b) || b.startsWith(a)));

/** Content words of the entry (floors and filler left out). */
export const contentWords = (text: string): string[] => canon(text).filter((w) => !GENERIC.has(w));

// ── Future / negative wording ──────────────────────────────────────────

const FUTURE = /\b(tomorrow|tmrw|tmw|will|going to|gonna|plan(ned|ning)?|next (week|day)|to be done|shall|expected|by (monday|tuesday|wednesday|thursday|friday|saturday))\b|రేపు|చేస్తాం|చేస్తాము|చేయాలి/i;
/** The words talk about later, not about work that happened. */
export const looksFuture = (text: string): boolean => FUTURE.test(text);

const NEGATIVE = /\b(not done|not complete[d]?|not finished|pending|not yet|could ?n[o']?t|did ?n[o']?t|didn't|not come|not came|no work|stopped|stop|delay(ed)?|waiting|blocked)\b|కాలేదు|రాలేదు|జరగలేదు|ఆగింది/i;
const HALF = /\b(half|partly|partial|ongoing|in progress|going on|continuing|\d{1,3} ?%)\b|సగం|జరుగుతోంది/i;
const START = /\b(started|begin|began|begun|starting|commenced)\b|మొదలు|ప్రారంభ/i;
const DONE_RE = /\b(done|complete[d]?|finish(ed)?|over|ready|cast|poured|fixed|laid|marked|left)\b|అయిపోయింది|పూర్తయింది|పూర్తి|అయింది/i;
/** A guess at what happened, used only to pre-fill a button when the AI is off. Never marks anything. */
export function suggestAction(text: string): WorkAction | null {
  if (looksFuture(text)) return 'PLAN';
  if (NEGATIVE.test(text)) return 'NOT_DONE';
  if (HALF.test(text)) return 'PROGRESS';
  if (START.test(text)) return 'STARTED';
  if (DONE_RE.test(text)) return 'DONE';
  return null;
}

// ── Shortlist ──────────────────────────────────────────────────────────

const isDone = (a: Pick<WorkItem, 'status'>): boolean => a.status === 'DONE';

/** Not done and in progress, late, or planned to start within the horizon. */
export function isDue(a: WorkItem, today: string): boolean {
  if (a.isRecord || isDone(a)) return false;
  if (a.status === 'IN_PROGRESS') return true;
  const w = plannedWindow(a);
  if (w.finish && toNum(today) > toNum(w.finish)) return true; // late
  return !!w.start && toNum(w.start) <= toNum(addCalendarDays(today, DUE_HORIZON_DAYS));
}

export interface Candidate {
  key: string;
  code: string | null;
  name: string;
  floor: string | null;
  department: string | null;
  status: string;
  due: boolean;
  matched: boolean;
}

/** Overlap between the entry and an item: matched content words, plus a bonus for a named floor. */
function overlap(entryWords: string[], mentions: FloorMention[], a: WorkItem): number {
  const nameWords = canon(`${a.name} ${a.code ?? ''}`);
  let n = 0;
  for (const w of entryWords) if (nameWords.some((x) => sameWord(w, x))) n++;
  if (!n) return 0;
  const fl = itemFloors(a);
  if (mentions.length && mentions.some((m) => fl.includes(m.floor))) n += 1.5;
  return n;
}

/** How many of the entry's different content words appear in the item's name. */
export function matchedWords(text: string, a: Pick<WorkItem, 'name' | 'code'>): number {
  const ew = [...new Set(contentWords(text))];
  const nw = canon(`${a.name} ${a.code ?? ''}`);
  return ew.filter((w) => nw.some((x) => sameWord(w, x))).length;
}

/**
 * The only items the model may name: not-done items in progress, late or planned within 14 days, plus items whose
 * name, floor and trade words match the entry. Never a record row. Capped so the model call stays small.
 */
export function buildShortlist(items: WorkItem[], text: string, today: string, max = 60): Candidate[] {
  const entryWords = contentWords(text);
  const mentions = floorsMentioned(text);
  const real = items.filter((a) => !a.isRecord);
  const scored = real.map((a) => ({ a, score: overlap(entryWords, mentions, a), due: isDue(a, today) }));
  const picked = new Map<string, { a: WorkItem; score: number; due: boolean }>();
  // Items that match the words best come first (any status: "already done" is worth knowing).
  scored
    .filter((s) => s.score > 0)
    .sort((x, y) => y.score - x.score)
    .slice(0, 30)
    .forEach((s) => picked.set(s.a.key, s));
  // Then what is in progress, late or due, most urgent first.
  const urgency = (a: WorkItem) => (a.status === 'IN_PROGRESS' ? 0 : 1);
  scored
    .filter((s) => s.due)
    .sort((x, y) => urgency(x.a) - urgency(y.a) || String(plannedWindow(x.a).start).localeCompare(String(plannedWindow(y.a).start)))
    .forEach((s) => {
      if (picked.size < max && !picked.has(s.a.key)) picked.set(s.a.key, s);
    });
  return [...picked.values()].slice(0, max).map(({ a, score, due }) => ({
    key: a.key, code: a.code, name: a.name, floor: matchFloor(a), department: a.department, status: a.status, due, matched: score > 0,
  }));
}

// ── Decisions ──────────────────────────────────────────────────────────

export type LineMode = 'AUTO' | 'ASK' | 'UNMATCHED';
export type AskKind = 'CHOOSE' | 'WARN' | 'FLOOR' | 'ALREADY_DONE';

export interface Waiting {
  key: string;
  code: string | null;
  name: string;
  status: string;
}

export interface Decision {
  phrase: string;
  mode: LineMode;
  action: WorkAction;
  /** The item to change (AUTO) or the one in question (a warning). */
  key: string | null;
  /** Buttons for an ASK (1 to 3), plus "None of these" in the screen. */
  choices: string[];
  askKind: AskKind | null;
  /** Unfinished items an item being started or finished still waits for. */
  waiting: Waiting[];
  percent: number | null;
  reason: string | null;
  /** Short note for the supervisor and the history: why it was asked or saved. */
  note: string;
}

export interface DecideContext {
  items: WorkItem[];
  links: WorkLink[];
  today: string;
  /** Keys the model was allowed to name. */
  shortlist: Candidate[];
  /** Status already changed by earlier lines of the same entry (so a line that finishes one item and a next line that moves its successor are not out of order). */
  overlay?: Map<string, string>;
  /** The person chose the item themselves (a tap or an answer): skip the word checks, keep the out-of-order warning. */
  trusted?: boolean;
}

const isPour = (a: Pick<WorkItem, 'key' | 'name'>): boolean => /\.POUR$/.test(a.key) || /\bpour\b/i.test(a.name);

/**
 * Items this one still waits for that have not even started (a pour: that have not finished). Milestones and record
 * rows never count. Work already under way is normal overlap on site, except for a pour.
 */
export function unfinishedWaits(item: WorkItem, ctx: Pick<DecideContext, 'items' | 'links' | 'overlay'>): Waiting[] {
  const byKey = new Map(ctx.items.map((a) => [a.key, a]));
  const strict = isPour(item);
  const out: Waiting[] = [];
  for (const l of ctx.links) {
    if (l.succKey !== item.key) continue;
    const p = byKey.get(l.predKey);
    if (!p || p.isRecord || p.kind === 'milestone') continue;
    const st = ctx.overlay?.get(p.key) ?? p.status;
    if (st === 'DONE') continue;
    if (st === 'IN_PROGRESS' && !strict) continue;
    out.push({ key: p.key, code: p.code, name: p.name, status: st });
  }
  return out;
}

/** Items worth offering as buttons: not records, not already done (unless nothing else), most likely first. */
function offer(keys: string[], ctx: Pick<DecideContext, 'items' | 'shortlist'>, action: WorkAction): string[] {
  const byKey = new Map(ctx.items.map((a) => [a.key, a]));
  const uniq = [...new Set(keys)].filter((k) => byKey.has(k) && !byKey.get(k)!.isRecord);
  const open = uniq.filter((k) => byKey.get(k)!.status !== 'DONE');
  const pool = action === 'NOT_DONE' || action === 'BLOCKED' || action === 'PLAN' ? uniq : open.length ? open : uniq;
  return pool.slice(0, MAX_CHOICES);
}

const blank = (e: ModelEntry, over: Partial<Decision>): Decision => ({
  phrase: e.phrase, mode: 'UNMATCHED', action: e.action, key: null, choices: [], askKind: null, waiting: [], percent: e.percent, reason: e.reason, note: '', ...over,
});

/** Decide one model entry. The model's key is checked against the shortlist; nothing it says is trusted on its own. */
export function decideEntry(entry: ModelEntry, ctx: DecideContext): Decision {
  const e: ModelEntry = { ...entry, phrase: String(entry.phrase ?? '').slice(0, 300) };
  if (e.percent != null) e.percent = Math.max(0, Math.min(100, Math.round(e.percent)));
  const allowed = new Set(ctx.shortlist.map((c) => c.key));
  const byKey = new Map(ctx.items.map((a) => [a.key, a]));
  const usable = (k: string | null | undefined): k is string => !!k && allowed.has(k) && !!byKey.get(k) && !byKey.get(k)!.isRecord;

  if (e.action === 'PLAN' || (!ctx.trusted && looksFuture(e.phrase))) {
    return blank(e, { action: 'PLAN', note: 'plan' });
  }

  let key: string | null = usable(e.key) ? e.key : null;
  const others = [...new Set(e.others.filter(usable))].filter((k) => k !== key);
  if (!key && others.length) {
    // The model could name no single item but gave possibilities: ask.
    const choices = offer(others, ctx, e.action);
    return blank(e, { mode: 'ASK', askKind: floorsMentioned(e.phrase).length ? 'CHOOSE' : 'FLOOR', choices, note: 'several' });
  }
  if (!key) {
    // Blocked day or other work: saved, nothing marked.
    return blank(e, { note: e.action === 'BLOCKED' ? 'blocked' : 'other' });
  }

  const item = byKey.get(key)!;
  const mentions = ctx.trusted ? [] : floorsMentioned(e.phrase);
  const floors = itemFloors(item);

  // Floor named and it is not this item's floor: the model may have picked the wrong floor.
  if (mentions.length && floors.length && !mentions.some((m) => floors.includes(m.floor))) {
    // Offer the items on the floor that was named which share the work words, best first, before the model's pick.
    const ew = contentWords(e.phrase);
    const onFloor = ctx.shortlist
      .map((c) => ctx.items.find((a) => a.key === c.key)!)
      .filter((a) => a && !a.isRecord && itemFloors(a).some((f) => mentions.some((m) => m.floor === f)))
      .map((a) => ({ key: a.key, n: ew.filter((w) => canon(a.name).some((x) => sameWord(w, x))).length }))
      .filter((x) => x.n > 0)
      .sort((x, y) => y.n - x.n)
      .map((x) => x.key);
    return blank(e, { mode: 'ASK', askKind: 'CHOOSE', key: null, choices: offer([...onFloor, key, ...others], ctx, e.action), note: 'floor_conflict' });
  }

  // The slab naming trap: "ground floor slab" is C.L1 (the slab on the ground) and also C.L2 (the ground floor's roof).
  const s = structureKey(key);
  if (!ctx.trusted && s && s.suffix !== 'COL' && mentions.some((m) => m.floor === 'GF' && !m.explicit)) {
    const siblings = [1, 2]
      .map((lvl) => `C.L${lvl}.${s.suffix}`)
      .filter((k) => byKey.has(k) && !byKey.get(k)!.isRecord && allowed.has(k));
    const live = siblings.filter((k) => isDue(byKey.get(k)!, ctx.today));
    if (live.length > 1) {
      return blank(e, { mode: 'ASK', askKind: 'CHOOSE', key: null, choices: live, note: 'slab_trap' });
    }
    if (live.length === 1 && live[0] !== key) key = live[0];
  }
  const target = byKey.get(key)!;

  // No floor in the words: AUTO only when this is the one item of its kind in progress or due.
  if (!ctx.trusted && !mentions.length && structureKey(key)) {
    const kind = structureKey(key)!.suffix;
    const same = ctx.items.filter((a) => !a.isRecord && structureKey(a.key)?.suffix === kind && isDue(a, ctx.today) && allowed.has(a.key));
    if (same.length !== 1 || same[0].key !== key) {
      const upcoming = ctx.items
        .filter((a) => !a.isRecord && a.status !== 'DONE' && structureKey(a.key)?.suffix === kind && allowed.has(a.key))
        .sort((x, y) => String(plannedWindow(x).start).localeCompare(String(plannedWindow(y).start)))
        .map((a) => a.key);
      const choices = offer([key, ...others, ...same.map((a) => a.key), ...upcoming], ctx, e.action);
      return blank(e, { mode: 'ASK', askKind: 'FLOOR', key: null, choices, note: 'no_floor' });
    }
  }

  // Already finished: reporting it done again changes nothing; starting it again asks.
  if (isDone(target) && e.action === 'DONE') {
    return blank(e, { mode: 'AUTO', key, note: 'already_done' });
  }
  if (isDone(target) && (e.action === 'STARTED' || e.action === 'PROGRESS')) {
    return blank(e, { mode: 'ASK', askKind: 'ALREADY_DONE', key, choices: [key], note: 'already_done' });
  }

  // Out of order: starting or finishing while what it waits for has not happened. Warn, ask a short reason, never block.
  const status = ctx.overlay?.get(key) ?? target.status;
  const moving = e.action === 'STARTED' || e.action === 'DONE' || (e.action === 'PROGRESS' && status === 'NOT_STARTED');
  if (moving) {
    const waiting = unfinishedWaits({ ...target, status }, ctx);
    if (waiting.length) {
      return blank(e, { mode: 'ASK', askKind: 'WARN', key, choices: [key], waiting: waiting.slice(0, 5), note: 'out_of_order' });
    }
  }

  // Another due item fits the words almost as well (two openings items for "duct holes"): ask, whatever the model says.
  if (!ctx.trusted) {
    const mine = matchedWords(e.phrase, target);
    const rivals = ctx.shortlist
      .filter((c) => c.key !== key && c.due)
      .map((c) => byKey.get(c.key)!)
      .filter((a) => a && !a.isRecord && a.kind === target.kind && a.status !== 'DONE' && (!mentions.length || itemFloors(a).some((f) => mentions.some((m) => m.floor === f))))
      .map((a) => ({ key: a.key, n: matchedWords(e.phrase, a) }))
      .filter((r) => r.n >= Math.max(2, mine - 1))
      .sort((x, y) => y.n - x.n);
    if (rivals.length) {
      return blank(e, { mode: 'ASK', askKind: 'CHOOSE', key, choices: offer([key, ...rivals.map((r) => r.key), ...others], ctx, e.action), note: 'ambiguous' });
    }
  }

  // Work that is neither in progress nor due soon is never marked on a guess: ask. (Early is fine, after a tap.)
  const cand = ctx.shortlist.find((c) => c.key === key);
  if (!ctx.trusted && cand && !cand.due && target.status !== 'IN_PROGRESS') {
    return blank(e, { mode: 'ASK', askKind: 'CHOOSE', key, choices: offer([key, ...others], ctx, e.action), note: 'not_due' });
  }

  // Clear enough to mark at once?
  const clear = (ctx.trusted || e.sure) && others.length === 0 && !looksFuture(e.phrase);
  if (!clear) {
    return blank(e, { mode: 'ASK', askKind: 'CHOOSE', key, choices: offer([key, ...others], ctx, e.action), note: 'not_sure' });
  }
  if (e.action === 'PROGRESS' && e.percent == null && /\bhalf\b|సగం/i.test(e.phrase)) e.percent = 50;
  return blank(e, { mode: 'AUTO', key, percent: e.percent, note: 'clear' });
}

/** Decide every entry of one report, in order; a finished item counts for the lines after it. */
export function decideAll(entries: ModelEntry[], ctx: Omit<DecideContext, 'overlay'>): Decision[] {
  const overlay = new Map<string, string>();
  const out: Decision[] = [];
  for (const e of entries) {
    const d = decideEntry(e, { ...ctx, overlay });
    out.push(d);
    if (d.mode === 'AUTO' && d.key) {
      if (d.action === 'DONE') overlay.set(d.key, 'DONE');
      else if (d.action === 'STARTED' || d.action === 'PROGRESS') overlay.set(d.key, overlay.get(d.key) === 'DONE' ? 'DONE' : 'IN_PROGRESS');
    }
  }
  return out;
}

// ── Effects ────────────────────────────────────────────────────────────

export interface PlanState {
  status: string;
  actualStart: string | null;
  actualFinish: string | null;
  remainingDays: number | null;
  percent: number | null;
}

/**
 * The plan state after a reported action on a report date, or null when the action changes nothing
 * (not done, blocked, plan). DONE sets the actual finish to the report date; early is fine.
 */
export function applyAction(cur: PlanState, action: WorkAction, reportDate: string, percent: number | null): PlanState | null {
  if (action === 'DONE') {
    const start = cur.actualStart && cur.actualStart <= reportDate ? cur.actualStart : cur.actualStart ? reportDate : null;
    return { status: 'DONE', actualStart: start, actualFinish: reportDate, remainingDays: null, percent: 100 };
  }
  if (action === 'STARTED') {
    if (cur.status === 'IN_PROGRESS') return { ...cur };
    return { status: 'IN_PROGRESS', actualStart: cur.actualStart ?? reportDate, actualFinish: null, remainingDays: cur.remainingDays, percent: cur.percent };
  }
  if (action === 'PROGRESS') {
    return {
      status: 'IN_PROGRESS',
      actualStart: cur.actualStart ?? reportDate,
      actualFinish: null,
      remainingDays: cur.remainingDays,
      percent: percent ?? cur.percent,
    };
  }
  return null;
}

/** The report date must be today (India) or up to 7 days back. */
export function reportDateError(reportDate: string, today: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) return 'The date is not valid.';
  if (reportDate > today) return 'The date cannot be in the future.';
  if (toNum(today) - toNum(reportDate) > MAX_REPORT_DAYS_BACK) return 'The date can be at most 7 days back.';
  return null;
}
