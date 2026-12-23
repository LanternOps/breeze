/**
 * Which day a time entry belongs to. Two rules meet here:
 *  - the person means a day in their own time zone;
 *  - the timesheet lists an entry under the UTC day of its start (the API's
 *    `getTimesheet`), and invoices and hour blocks count it on the UTC day of
 *    its end.
 * An entry for an earlier day stands, start and end, where they agree, unless
 * the person chooses its start.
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

const MINUTE = 60_000;
const QUARTER = 15 * MINUTE;

/** First and last minute that a day of the person and the UTC day share. */
function sharedPart(day: string): { first: number; last: number } {
  const [y, m, d] = day.split('-').map(Number);
  const utcStart = Date.UTC(y, m - 1, d);
  return {
    first: Math.max(new Date(y, m - 1, d).getTime(), utcStart),
    last: Math.min(new Date(y, m - 1, d + 1).getTime(), utcStart + 86_400_000) - MINUTE,
  };
}

/** The most minutes an entry of an earlier day can have and stay on that day. */
export function longestEntryOf(day: string): number {
  const { first, last } = sharedPart(day);
  return Math.floor((last - first) / MINUTE);
}

/**
 * Start and end of an entry of `minutes` logged for `day`.
 *
 * Today: it ends now. An earlier day: it starts at noon, or at the first moment
 * the two days share where noon is before that (far east of Greenwich). One too
 * long for that starts at an earlier quarter of an hour, so that its end stays
 * on the day too. Longer than `longestEntryOf(day)` does not fit: check first.
 * `startTime` (`HH:MM`, the person's clock) is a start they chose for an
 * earlier day, and is taken as it is.
 */
export function entrySpan(day: string, minutes: number, now: Date = new Date(), startTime?: string | null): { start: Date; end: Date } {
  const length = minutes * MINUTE;
  if (day === localDayOf(now)) return { start: new Date(now.getTime() - length), end: now };
  const [y, m, d] = day.split('-').map(Number);
  const from = (start: number) => ({ start: new Date(start), end: new Date(start + length) });
  if (startTime) {
    const [hours, mins] = startTime.split(':').map(Number);
    return from(new Date(y, m - 1, d, hours, mins).getTime());
  }
  const { first, last } = sharedPart(day);
  const noon = new Date(y, m - 1, d, 12).getTime();
  const latest = last - length;
  return from(Math.max(first, noon <= latest ? noon : Math.floor(latest / QUARTER) * QUARTER));
}

/** The person's day one year before `now`: the earliest an entry is logged for. */
export function earliestLogDay(now: Date): string {
  return localDayOf(new Date(now.getFullYear() - 1, now.getMonth(), now.getDate(), 12));
}

/** The person's clock time of an instant, as a time field takes it. */
export function clockTimeOf(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
