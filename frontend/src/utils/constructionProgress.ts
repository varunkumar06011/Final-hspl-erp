/**
 * Turns site photos into a "what happened on which day" story for the
 * Construction Progress page, from the words typed with each photo.
 */
export interface ProgressPhoto {
  id: string;
  uploadedByUser?: { name: string } | null;
  caption: string | null;
  zone: string | null;
  takenAt: string;
}

export interface ProgressDay {
  /** Calendar day in India, YYYY-MM-DD. */
  day: string;
  works: string[];
  photos: { id: string; caption: string }[];
  /** Who reported the day's work. */
  by: string[];
}

/** The calendar day in India, so an upload late at night stays on the right date. */
export const indiaDay = (date: Date | string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(date));

export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

export function buildProgress(photos: ProgressPhoto[], today: string) {
  const byDay = new Map<string, { works: Map<string, string>; photos: ProgressDay['photos']; by: Set<string> }>();
  let withoutText = 0;
  // Oldest first, so a day reads in the order the work was reported.
  for (const photo of [...photos].sort((a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt))) {
    const text = photo.caption?.trim();
    if (!text) {
      withoutText += 1;
      continue;
    }
    const zone = photo.zone?.trim();
    const line = zone ? `${text} (${zone})` : text;
    const day = indiaDay(photo.takenAt);
    const entry = byDay.get(day) ?? { works: new Map<string, string>(), photos: [], by: new Set<string>() };
    // Several photos of the same work are one line.
    entry.works.set(line.toLowerCase(), line);
    entry.photos.push({ id: photo.id, caption: line });
    if (photo.uploadedByUser?.name) entry.by.add(photo.uploadedByUser.name);
    byDay.set(day, entry);
  }

  const days: ProgressDay[] = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, e]) => ({ day, works: [...e.works.values()], photos: e.photos, by: [...e.by] }));

  const yesterday = indiaDay(new Date(Date.parse(today) - 86_400_000));
  return {
    days,
    latest: days.length ? days[days.length - 1] : null,
    todayWork: days.find((d) => d.day === today) ?? null,
    yesterday,
    yesterdayWork: days.find((d) => d.day === yesterday) ?? null,
    withoutText,
  };
}

export interface ProgressMonth {
  /** YYYY-MM. */
  month: string;
  /** Newest first; `entry` is null on a day nobody uploaded anything. */
  rows: { day: string; entry: ProgressDay | null }[];
  updated: number;
  missed: number;
}

/**
 * Every calendar day from the first report until today, month by month, newest first,
 * so a day without an upload is seen. Today is not "missed" while it is still going on.
 */
export function buildMonths(days: ProgressDay[], today: string): ProgressMonth[] {
  if (!days.length) return [];
  const byDay = new Map(days.map((d) => [d.day, d]));
  const months: ProgressMonth[] = [];
  const first = Date.parse(days[0].day);
  for (let at = Date.parse(today); at >= first; at -= 86_400_000) {
    const day = new Date(at).toISOString().slice(0, 10);
    const entry = byDay.get(day) ?? null;
    if (!entry && day === today) continue;
    const month = day.slice(0, 7);
    if (months[months.length - 1]?.month !== month) months.push({ month, rows: [], updated: 0, missed: 0 });
    const group = months[months.length - 1];
    group.rows.push({ day, entry });
    if (entry) group.updated += 1;
    else group.missed += 1;
  }
  return months;
}
