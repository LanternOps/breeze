/**
 * Which day a time entry belongs to. Two rules meet here:
 *  - the person means a day in their own time zone;
 *  - the timesheet lists an entry under the UTC day of its start (the API's
 *    `getTimesheet`).
 * An entry for an earlier day must satisfy both.
 */

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** The person's calendar day (`YYYY-MM-DD`) of an instant. */
export function localDayOf(d: Date): string {
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The day (`YYYY-MM-DD`) the timesheet lists an entry under. */
export function timesheetDayOf(startedAt: string): string {
  return new Date(startedAt).toISOString().slice(0, 10);
}

/** The Monday (`YYYY-MM-DD`) of the timesheet week that holds a timesheet day. */
export function timesheetWeekOf(day: string): string {
  const monday = new Date(`${day}T00:00:00Z`);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return monday.toISOString().slice(0, 10);
}

/**
 * Start and end of an entry of `minutes` logged for `day`.
 *
 * Today: it ends now. An earlier day: it starts at noon of that day, which no
 * clock change touches. Where noon falls on another timesheet day (far east of
 * Greenwich) it starts at the first moment the two days share. A long entry
 * starts earlier, so that it ends by midnight and never in the future, as far
 * as the shared part of the day allows.
 */
export function entrySpan(day: string, minutes: number, now: Date = new Date()): { start: Date; end: Date } {
  const length = minutes * 60_000;
  if (day === localDayOf(now)) return { start: new Date(now.getTime() - length), end: now };
  const [y, m, d] = day.split('-').map(Number);
  const localEnd = new Date(y, m - 1, d + 1).getTime();
  const utcStart = Date.UTC(y, m - 1, d);
  const first = Math.max(new Date(y, m - 1, d).getTime(), utcStart);
  const last = Math.min(localEnd, utcStart + 86_400_000) - 60_000;
  const wanted = Math.min(new Date(y, m - 1, d, 12).getTime(), localEnd - length, now.getTime() - length);
  const start = Math.min(last, Math.max(first, wanted));
  return { start: new Date(start), end: new Date(start + length) };
}
