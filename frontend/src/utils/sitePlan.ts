import { dateLocale } from '../i18n';

/** 'YYYY-MM-DD' shown as "9 Oct 2027" in the active language (no time zone shifts). */
export function fmtPlanDate(d: string | null | undefined, withYear = true): string {
  if (!d) return '-';
  const [y, m, day] = d.split('-').map(Number);
  if (!y || !m || !day) return d;
  return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString(dateLocale(), {
    day: 'numeric',
    month: 'short',
    ...(withYear ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  });
}

export const STATUS_COLOR: Record<string, 'default' | 'warning' | 'success'> = {
  NOT_STARTED: 'default',
  IN_PROGRESS: 'warning',
  DONE: 'success',
};

/** The server's one-line message from a failed request, else the fallback. */
export function apiError(err: unknown, fallback: string): string {
  const e = err as { response?: { data?: { error?: string } } };
  return e?.response?.data?.error || fallback;
}

export interface PlanItem {
  key: string;
  code: string | null;
  name: string;
  department: string | null;
  floor: string | null;
  area: string | null;
  kind: string;
  isRecord: boolean;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'DONE';
  durationDays: number;
  remainingDays: number | null;
  percent: number | null;
  actualStart: string | null;
  actualFinish: string | null;
  plannedStart: string | null;
  plannedFinish: string | null;
  forecastStart: string | null;
  forecastFinish: string | null;
  latestFinish: string | null;
  floatDays: number | null;
  critical: boolean;
  confirmOnSite: boolean;
  isOpening: boolean;
  block: string | null;
  category: string | null;
}
