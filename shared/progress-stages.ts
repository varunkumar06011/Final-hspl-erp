/**
 * Construction Progress by building stage: the default stage list, the status of a work
 * item and the percentage rule. Pure, so the server, the screen and the tests agree.
 *
 * Rule (shown to the user on the page):
 *   item   = 0% not started, 50% in progress, 100% done (set by a supervisor / admin)
 *   stage  = weighted average of its items (item weight, default 1)
 *   overall = weighted average of the stages (stage weight)
 */
export const PROGRESS_ITEM_STATUSES = ['NOT_STARTED', 'IN_PROGRESS', 'DONE'] as const;
export type ProgressItemStatus = (typeof PROGRESS_ITEM_STATUSES)[number];

export const STATUS_PERCENT: Record<ProgressItemStatus, number> = { NOT_STARTED: 0, IN_PROGRESS: 50, DONE: 100 };

export interface PercentItem {
  status: string;
  weight: number;
}
export interface PercentStage {
  weight: number;
  items: PercentItem[];
}

const weightOf = (w: number) => (Number.isFinite(w) && w > 0 ? w : 1);

export function itemPercent(status: string): number {
  return STATUS_PERCENT[status as ProgressItemStatus] ?? 0;
}

/** Weighted average of the items, rounded to a whole number. A stage with no items is 0. */
export function stagePercent(items: PercentItem[]): number {
  let total = 0;
  let sum = 0;
  for (const it of items) {
    const w = weightOf(it.weight);
    total += w;
    sum += w * itemPercent(it.status);
  }
  return total ? Math.round(sum / total) : 0;
}

/** Weighted average of the stages (stages without items count as 0). */
export function overallPercent(stages: PercentStage[]): number {
  let total = 0;
  let sum = 0;
  for (const st of stages) {
    const w = weightOf(st.weight);
    total += w;
    sum += w * stagePercent(st.items);
  }
  return total ? Math.round(sum / total) : 0;
}

/** Who may add / rename / reorder stages and confirm item status. */
export function canManageProgress(role: string, extraPermissions?: readonly string[] | null): boolean {
  if (extraPermissions?.includes('*')) return true;
  if (['SUPERVISOR', 'PROJECT_HEAD', 'HEAD_OF_CONSTRUCTION', 'ADMIN', 'ADMIN_2'].includes(role)) return true;
  return /^ADMIN_\d+$/.test(role);
}
