/** The calendar day in India (YYYY-MM-DD), so an upload late at night stays on the right date. */
export const indiaDay = (date: Date | string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(date));
