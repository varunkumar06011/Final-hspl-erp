/** The calendar day in India (YYYY-MM-DD), so a late-night upload stays on the right date. */
export const indiaDay = (d: Date | string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(d));
