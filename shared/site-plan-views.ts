/**
 * Plan views that need no database: the floor grid, "what blocks this", what an item unblocks, dates for office
 * items (apply-by, order-by, needed-by) worked out from the plan, and when a check counts as complete.
 */
import { toNum } from './site-plan-schedule.js';
import { addCalendarDays, isLate, type TabActivity } from './site-plan.js';

// ── Floor grid ─────────────────────────────────────────────────────────

export const GRID_COLUMNS = ['slab', 'walls', 'services', 'ceiling', 'finishes'] as const;
export type GridColumn = (typeof GRID_COLUMNS)[number];

interface GridItem extends TabActivity {
  key: string;
  name: string;
  category: string | null;
  floor: string | null;
}

const SERVICES = /electric|plumb|medical gas|low current|air conditioning|hvac|fire protection|lift|modular operation|radiation|sewage|nurse call/i;
/** Which column of the floor grid an item belongs to (null = not shown on the grid). */
export function gridColumn(a: Pick<GridItem, 'key' | 'name' | 'category'>): GridColumn | null {
  const cat = a.category ?? '';
  if (/ceiling/i.test(a.name)) return 'ceiling';
  if (/^C\.L\d\./.test(a.key) || /Structure \(cellar and slabs\)/i.test(cat)) return 'slab';
  if (/walls and plaster/i.test(cat) || /\b(blockwork|plaster|brickwork|wall)\b/i.test(a.name)) return 'walls';
  if (/interiors and finishes/i.test(cat) || /\b(putty|primer|paint|tile|tiling|flooring|vinyl|door|window)\b/i.test(a.name)) return 'finishes';
  if (SERVICES.test(cat)) return 'services';
  return null;
}

export interface GridCell {
  total: number;
  done: number;
  inProgress: number;
  late: number;
}
export interface GridRow {
  floor: string;
  cells: Record<GridColumn, GridCell>;
}

export function floorGrid(items: GridItem[], floors: string[], today: string): GridRow[] {
  const rows = floors.map((floor) => ({
    floor,
    cells: Object.fromEntries(GRID_COLUMNS.map((c) => [c, { total: 0, done: 0, inProgress: 0, late: 0 }])) as Record<GridColumn, GridCell>,
  }));
  const byFloor = new Map(rows.map((r) => [r.floor, r]));
  for (const a of items) {
    if (a.isRecord || !a.floor) continue;
    const row = byFloor.get(a.floor);
    const col = gridColumn(a);
    if (!row || !col) continue;
    const cell = row.cells[col];
    cell.total++;
    if (a.status === 'DONE') cell.done++;
    else {
      if (a.status === 'IN_PROGRESS') cell.inProgress++;
      if (isLate(a, today)) cell.late++;
    }
  }
  return rows;
}

// ── What blocks this, what it unblocks ─────────────────────────────────

export interface Edge {
  predKey: string;
  succKey: string;
}
/** Every item that (directly or not) waits for `key`. */
export function downstream(edges: Edge[], key: string): Set<string> {
  const out = new Map<string, string[]>();
  for (const e of edges) {
    if (!out.has(e.predKey)) out.set(e.predKey, []);
    (out.get(e.predKey) as string[]).push(e.succKey);
  }
  const seen = new Set<string>();
  const stack = [...(out.get(key) ?? [])];
  while (stack.length) {
    const x = stack.pop() as string;
    if (seen.has(x)) continue;
    seen.add(x);
    for (const n of out.get(x) ?? []) stack.push(n);
  }
  return seen;
}

// ── Checks ─────────────────────────────────────────────────────────────

export const SIGN_OFFS = ['SITE', 'MEP', 'VENDOR'] as const;
export type SignOff = (typeof SIGN_OFFS)[number];
export interface CheckState {
  siteAt: Date | string | null;
  mepAt: Date | string | null;
  vendorAt: Date | string | null;
  doneAt: Date | string | null;
}
/** A pour checklist is complete with all three sign-offs (site engineer, MEP engineer, OT/ICU vendor); any other check once marked done. */
export function checkComplete(kind: string, c: CheckState): boolean {
  if (kind === 'pour_check') return !!c.siteAt && !!c.mepAt && !!c.vendorAt;
  return !!c.doneAt;
}
/** The sign-offs still missing on a pour checklist, in order. */
export function missingSignOffs(c: CheckState): SignOff[] {
  return SIGN_OFFS.filter((s) => !(s === 'SITE' ? c.siteAt : s === 'MEP' ? c.mepAt : c.vendorAt));
}

// ── Office items ───────────────────────────────────────────────────────

/** Calendar date minus whole days. */
export const minusDays = (date: string, days: number): string => addCalendarDays(date, -days);

export interface NeedDates {
  /** The latest day it must be in hand without pushing the opening: the gate's latest start (else its forecast). */
  neededBy: string | null;
  /** When to apply (approval) or to order (long-lead item): needed-by minus the lead time. */
  startBy: string | null;
  /** The forecast date of the gate, for comparison. */
  forecast: string | null;
  /** startBy is already past today and the item is still open. */
  overdue: boolean;
}

export function needDates(gate: { latestStart: string | null; forecastStart: string | null } | null, leadDays: number | null, today: string, open: boolean): NeedDates {
  const neededBy = gate?.latestStart ?? gate?.forecastStart ?? null;
  const startBy = neededBy && leadDays != null ? minusDays(neededBy, leadDays) : null;
  return { neededBy, startBy, forecast: gate?.forecastStart ?? null, overdue: open && !!startBy && toNum(today) > toNum(startBy) };
}

export const APPROVAL_STATUSES = ['NOT_APPLIED', 'APPLIED', 'APPROVED'] as const;
export const LONG_LEAD_STATUSES = ['NOT_ORDERED', 'ORDERED', 'DELIVERED'] as const;
export const DRAWING_STATUSES = ['OPEN', 'CLOSED'] as const;
export const CONFLICT_STATUSES = ['OPEN', 'RESOLVED'] as const;
export type OfficeKind = 'APPROVAL' | 'LONG_LEAD' | 'DRAWING' | 'CONFLICT';
export const OFFICE_STATUSES: Record<OfficeKind, readonly string[]> = {
  APPROVAL: APPROVAL_STATUSES,
  LONG_LEAD: LONG_LEAD_STATUSES,
  DRAWING: DRAWING_STATUSES,
  CONFLICT: CONFLICT_STATUSES,
};
/** The status of a record from the plan file ("not ordered", "open") in our status words. */
export function normalizeOfficeStatus(kind: OfficeKind, raw: unknown): string {
  const s = String(raw ?? '').trim().toUpperCase().replace(/\s+/g, '_');
  const allowed = OFFICE_STATUSES[kind];
  if (allowed.includes(s)) return s;
  return allowed[0];
}
/** Needs action now: not applied, not ordered, still open. (Applied or ordered items wait on others; the dates still show.) */
export const officeNeedsAction = (kind: OfficeKind, status: string): boolean => status === OFFICE_STATUSES[kind][0];

// ── Connections (blocks) ───────────────────────────────────────────────

export interface BlockDef {
  id: string;
  department: string;
  name: string;
  activities: string[];
}
export interface BlockLinkDef {
  from_block: string;
  to_block: string;
  links: number;
}
export interface BlockSummary {
  id: string;
  department: string;
  name: string;
  total: number;
  done: number;
  late: number;
  waitsFor: { id: string; name: string; links: number; done: number; total: number }[];
  unblocks: { id: string; name: string; links: number }[];
}

export function blockSummaries(blocks: BlockDef[], blockLinks: BlockLinkDef[], statusOf: (key: string) => { status: string; late: boolean; record: boolean } | undefined): BlockSummary[] {
  const stat = new Map<string, { total: number; done: number; late: number }>();
  for (const b of blocks) {
    let total = 0;
    let done = 0;
    let late = 0;
    for (const k of b.activities) {
      const s = statusOf(k);
      if (!s || s.record) continue;
      total++;
      if (s.status === 'DONE') done++;
      else if (s.late) late++;
    }
    stat.set(b.id, { total, done, late });
  }
  const name = new Map(blocks.map((b) => [b.id, b.name]));
  return blocks.map((b) => ({
    id: b.id,
    department: b.department,
    name: b.name,
    ...(stat.get(b.id) as { total: number; done: number; late: number }),
    waitsFor: blockLinks
      .filter((l) => l.to_block === b.id)
      .map((l) => {
        const st = stat.get(l.from_block);
        return { id: l.from_block, name: name.get(l.from_block) ?? l.from_block, links: l.links, done: st?.done ?? 0, total: st?.total ?? 0 };
      })
      .sort((x, y) => y.links - x.links),
    unblocks: blockLinks
      .filter((l) => l.from_block === b.id)
      .map((l) => ({ id: l.to_block, name: name.get(l.to_block) ?? l.to_block, links: l.links }))
      .sort((x, y) => y.links - x.links),
  }));
}
