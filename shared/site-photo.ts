/**
 * Photo progress: the supervisor only uploads photos (floor, area, work type). A vision model fills a fixed
 * yes / no / unclear checklist; THIS file turns the answers into a percentage and decides what happens:
 * apply at once ("AI-assessed"), send to the admin review queue, or change nothing.
 *
 * Pure (no database, no model, no clock). The model never names a status or a percentage, and nothing it says is trusted
 * on its own: a key outside the shortlist is ignored, a pour / rebar / waterproofing job is never marked done from
 * photos, and a jump of more than PHOTO_MAX_JUMP points goes to a person.
 */
import { itemFloors, type FloorCode, type WorkItem } from './site-work.js';

export type PhotoAnswer = 'yes' | 'no' | 'unclear';
export const COVERAGE_VALUES = ['none', 'quarter', 'half', 'three_quarters', 'full', 'unclear'] as const;
export type Coverage = (typeof COVERAGE_VALUES)[number];
const COVERAGE_PERCENT: Record<Exclude<Coverage, 'unclear'>, number> = { none: 0, quarter: 25, half: 50, three_quarters: 75, full: 100 };

/** A single upload may move an item at most this many points on its own; more goes to a person. */
export const PHOTO_MAX_JUMP = 25;
/** A gated job (pour, rebar, waterproofing) never reaches done from photos: a sign-off or test record closes it. */
export const GATED_CAP = 90;
export const MAX_PHOTOS = 6;

export interface PhotoCheck {
  id: string;
  /** The question put to the model, about what is visible. */
  question: string;
  weight: number;
}
export interface PhotoWorkType {
  key: string;
  /** Stage jobs are scored by the checklist; area jobs by how much of the area is finished. */
  kind: 'stage' | 'area';
  gated: boolean;
  /** Plan items whose name matches any of these words are the candidates. */
  match: RegExp;
  /** What to photograph: shown to the supervisor. */
  checks: PhotoCheck[];
}

export const PHOTO_WORK_TYPES: PhotoWorkType[] = [
  {
    key: 'REBAR', kind: 'stage', gated: true, match: /reinforc|rebar|steel fix|bar bending|\brod\b/i,
    checks: [
      { id: 'bars_placed', question: 'Reinforcement bars are placed in the area shown.', weight: 2 },
      { id: 'bars_tied', question: 'The bars are tied into a mesh or cage, not loose.', weight: 1 },
      { id: 'cover_blocks', question: 'Cover blocks or spacers are visible under or around the bars.', weight: 1 },
      { id: 'area_full', question: 'The whole area in the photos is reinforced.', weight: 2 },
    ],
  },
  {
    key: 'SHUTTERING', kind: 'stage', gated: false, match: /formwork|shutter|centering|centring/i,
    checks: [
      { id: 'panels_up', question: 'Formwork panels or shuttering boards are erected.', weight: 2 },
      { id: 'props_in_place', question: 'Props or supports are in place under or behind the formwork.', weight: 1 },
      { id: 'joints_closed', question: 'The joints between panels look closed, with no big gaps.', weight: 1 },
      { id: 'area_full', question: 'The whole area in the photos has formwork.', weight: 2 },
    ],
  },
  {
    key: 'POUR', kind: 'stage', gated: true, match: /concret|\bcast\b|\bpour|casting/i,
    checks: [
      { id: 'concrete_placed', question: 'Fresh or newly placed concrete is visible in the area.', weight: 3 },
      { id: 'surface_finished', question: 'The concrete surface is levelled and finished.', weight: 2 },
      { id: 'area_full', question: 'The whole area in the photos is covered with concrete.', weight: 2 },
    ],
  },
  { key: 'BLOCKWORK', kind: 'area', gated: false, match: /block|brick|masonry/i, checks: [{ id: 'work_visible', question: 'Block or brick wall work is visible.', weight: 1 }] },
  { key: 'PLASTER', kind: 'area', gated: false, match: /plaster/i, checks: [{ id: 'work_visible', question: 'Plastered wall or ceiling surface is visible.', weight: 1 }] },
  { key: 'WATERPROOFING', kind: 'area', gated: true, match: /waterproof|membrane|puddle/i, checks: [{ id: 'work_visible', question: 'A waterproofing coat or membrane is visible.', weight: 1 }] },
  {
    key: 'MEP_ROUGH', kind: 'stage', gated: false, match: /\bmep\b|conduit|pipe|piping|duct|cable|plumb|sleeve|electrical|hvac|sprinkler/i,
    checks: [
      { id: 'runs_visible', question: 'Pipes, ducts, cable trays or conduits are visible.', weight: 3 },
      { id: 'fixed_in_place', question: 'They are fixed on supports or clamps, not lying loose.', weight: 2 },
      { id: 'area_full', question: 'They run through the whole area in the photos.', weight: 2 },
    ],
  },
  { key: 'CEILING', kind: 'area', gated: false, match: /ceiling/i, checks: [{ id: 'work_visible', question: 'Ceiling frame or ceiling boards are visible.', weight: 1 }] },
  { key: 'FLOORING', kind: 'area', gated: false, match: /tiling|\btiles?\b|flooring|screed|floor finish/i, checks: [{ id: 'work_visible', question: 'Laid floor tiles or floor finish are visible.', weight: 1 }] },
  { key: 'PAINTING', kind: 'area', gated: false, match: /paint|putty|primer/i, checks: [{ id: 'work_visible', question: 'Painted or puttied surfaces are visible.', weight: 1 }] },
];

export const PHOTO_WORK_KEYS = PHOTO_WORK_TYPES.map((t) => t.key);
export const photoWorkType = (key: string): PhotoWorkType | undefined => PHOTO_WORK_TYPES.find((t) => t.key === key);

/** The plan items a set of photos could be about: same floor, matching work words, not a record, not already done. */
export function photoCandidates(items: WorkItem[], floor: string, workType: string): WorkItem[] {
  const wt = photoWorkType(workType);
  if (!wt) return [];
  return items.filter((a) => !a.isRecord && a.kind !== 'milestone' && a.status !== 'DONE' && itemFloors(a).includes(floor as FloorCode) && wt.match.test(a.name));
}

export interface PhotoReading {
  photoOk: boolean;
  checks: Record<string, PhotoAnswer>;
  coverage: Coverage;
  /** The model's pick among the candidates, or null. */
  key: string | null;
}

/** Percent from the answers, or null when the photos cannot say (blurry, dark, an important question unclear). */
export function derivePhotoPercent(wt: PhotoWorkType, r: PhotoReading): number | null {
  if (!r.photoOk) return null;
  if (wt.kind === 'area') {
    if (r.checks.work_visible === 'no') return 0;
    if (r.checks.work_visible === 'unclear' || r.coverage === 'unclear') return null;
    return COVERAGE_PERCENT[r.coverage];
  }
  let total = 0;
  let got = 0;
  for (const c of wt.checks) {
    const a = r.checks[c.id] ?? 'unclear';
    if (a === 'unclear' && c.weight >= 2) return null;
    total += c.weight;
    if (a === 'yes') got += c.weight;
  }
  return total ? Math.round((100 * got) / total) : null;
}

export type PhotoMode = 'AUTO' | 'REVIEW' | 'NO_CHANGE';
export interface PhotoDecision {
  mode: PhotoMode;
  key: string | null;
  action: 'PROGRESS' | 'DONE' | null;
  percent: number | null;
  /** Why a person must look: unclear_photo, no_task, which_task, big_jump, out_of_order. Empty otherwise. */
  reason: string;
  /** Marked as needing a sign-off or test record before it can be done. */
  needsSignoff: boolean;
}

/**
 * One reading of the photos against the plan. `outOfOrder` is the server's own out-of-order test for the picked item
 * (true = something it waits on is unfinished), passed in so this file stays free of the plan's links.
 */
export function decidePhoto(
  workType: string,
  reading: PhotoReading,
  candidates: Pick<WorkItem, 'key' | 'status' | 'percent'>[],
  outOfOrder: (key: string) => boolean,
): PhotoDecision {
  const wt = photoWorkType(workType);
  const base = (over: Partial<PhotoDecision>): PhotoDecision => ({ mode: 'REVIEW', key: null, action: null, percent: null, reason: '', needsSignoff: false, ...over });
  if (!wt) return base({ reason: 'unclear_photo' });

  const raw = derivePhotoPercent(wt, reading);
  const picked = reading.key && candidates.some((c) => c.key === reading.key) ? reading.key : candidates.length === 1 ? candidates[0].key : null;
  if (raw == null) return base({ key: picked, reason: 'unclear_photo' });
  if (!candidates.length) return base({ percent: raw, reason: 'no_task' });
  if (candidates.length > 1) return base({ key: picked, percent: raw, reason: 'which_task' });

  const item = candidates[0];
  const needsSignoff = wt.gated && raw >= GATED_CAP;
  const percent = wt.gated ? Math.min(raw, GATED_CAP) : raw;
  const current = item.percent ?? (item.status === 'DONE' ? 100 : 0);
  if (percent <= 0) return base({ mode: 'NO_CHANGE', key: item.key, percent: 0 });
  if (percent <= current) return base({ mode: 'NO_CHANGE', key: item.key, percent, needsSignoff });
  const action = percent >= 100 ? 'DONE' : 'PROGRESS';
  if (percent - current > PHOTO_MAX_JUMP) return base({ key: item.key, action, percent, reason: 'big_jump', needsSignoff });
  if (outOfOrder(item.key)) return base({ key: item.key, action, percent, reason: 'out_of_order', needsSignoff });
  return { mode: 'AUTO', key: item.key, action, percent, reason: '', needsSignoff };
}
