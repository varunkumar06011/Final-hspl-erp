/**
 * Turns site photos into a plain "what happened on which day" story for the
 * Construction Progress page. Only the words typed with each photo are used.
 */
export interface ProgressPhoto {
  caption: string | null;
  zone: string | null;
  takenAt: string;
}

export interface ProgressDay {
  /** Calendar day in India, YYYY-MM-DD. */
  day: string;
  works: string[];
}

/** The calendar day in India, so an upload late at night stays on the right date. */
export const indiaDay = (date: Date | string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(date));

export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

export function buildProgress(photos: ProgressPhoto[], today: string) {
  const byDay = new Map<string, Map<string, string>>();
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
    const works = byDay.get(day) ?? new Map<string, string>();
    // Several photos of the same work are one line.
    works.set(line.toLowerCase(), line);
    byDay.set(day, works);
  }

  const days: ProgressDay[] = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, works]) => ({ day, works: [...works.values()] }));

  // All the work in one short message, no dates; work reported on several days is said once.
  const once = new Map<string, string>();
  for (const day of days) {
    for (const work of day.works) once.set(work.toLowerCase(), work.replace(/[\s.,;]+$/, ''));
  }
  const summary = [...once.values()].map((work) => `${work}.`).join(' ');

  const yesterday = indiaDay(new Date(Date.parse(today) - 86_400_000));
  return {
    summary,
    days,
    latest: days.length ? days[days.length - 1] : null,
    todayWork: days.find((d) => d.day === today) ?? null,
    yesterday,
    yesterdayWork: days.find((d) => d.day === yesterday) ?? null,
    withoutText,
  };
}
