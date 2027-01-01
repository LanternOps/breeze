import { timeEntryChangeProblem, timeEntryStartProblem, type TimeEntryLimitCode } from '@breeze/shared';
import { clockTimeOf, instantAt, localDayOf } from './timeEntryDay';

/**
 * Correcting the start and end of a finished time entry. Days and times are
 * those of the person's own clock, as in Log time; the timesheet lists the entry
 * under the UTC day of its start (see timeEntryDay.ts). A day and time that were
 * not changed stand for the instant the entry had, so an entry never moves
 * because its time comes twice in the night summer time ends. The one exception:
 * once the length changes, the start loses the seconds that the form does not show,
 * so that the length is the one between the two times on the page (#15546). A typed time that
 * comes twice is the first of the two, or the second where the field's instant
 * was the second.
 */

export interface EntryTimes { startedAt: string; endedAt: string }
/** What the form shows: days as `YYYY-MM-DD`, times as `HH:MM`. */
export interface TimesDraft { startDay: string; startClock: string; endDay: string; endClock: string }
export interface TimesProblem { field: 'start' | 'end'; reason: TimeEntryLimitCode | 'missing' | 'skipped' | 'endNotAfterStart' | 'endInFuture' }
export interface TimesPlan {
  /** Null while its day or time is empty, half typed or skipped by a clock change. */
  start: Date | null;
  end: Date | null;
  /** Whole minutes as the server counts them; null while there is no length. */
  minutes: number | null;
  problem: TimesProblem | null;
  /** What the person changed, the start without its seconds, and what has to be sent again. Empty while there is a problem. */
  changed: Partial<EntryTimes>;
}

const MINUTE = 60_000;

export function timesDraftOf(times: EntryTimes): TimesDraft {
  const start = new Date(times.startedAt);
  const end = new Date(times.endedAt);
  return { startDay: localDayOf(start), startClock: clockTimeOf(start), endDay: localDayOf(end), endClock: clockTimeOf(end) };
}

/** How much later an instant is than the first time its day and time come: 0, except in the second of two hours. */
function afterFirst(d: Date): number {
  return Math.floor(d.getTime() / MINUTE) * MINUTE - instantAt(localDayOf(d), clockTimeOf(d)).getTime();
}

/** The instant of a day and time, or why there is none. A time that was not changed keeps its seconds, which the form does not show. */
function instantOf(day: string, clock: string, original: string): { at: Date; reason?: undefined } | { at: null; reason: 'missing' | 'skipped' } {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !/^\d\d:\d\d$/.test(clock)) return { at: null, reason: 'missing' };
  const was = new Date(original);
  const sameClock = clock === clockTimeOf(was);
  if (sameClock && day === localDayOf(was)) return { at: was };
  const stands = (d: Date) => localDayOf(d) === day && clockTimeOf(d) === clock;
  const first = instantAt(day, clock);
  if (!stands(first)) return { at: null, reason: 'skipped' };
  const second = new Date(first.getTime() + afterFirst(was));
  const at = stands(second) ? second : first;
  if (sameClock) at.setTime(at.getTime() + was.getSeconds() * 1000 + was.getMilliseconds());
  return { at };
}

/**
 * What a draft means for an entry that stood at `from`, judged by the server's
 * own rules. `resend`: fields sent before without an answer. What the server
 * holds for them is not known, so they are sent even when put back to `from`.
 */
export function planTimes(from: EntryTimes, draft: TimesDraft, now: Date = new Date(), resend: ReadonlyArray<keyof EntryTimes> = []): TimesPlan {
  const startOf = instantOf(draft.startDay, draft.startClock, from.startedAt);
  const endOf = instantOf(draft.endDay, draft.endClock, from.endedAt);
  let start = startOf.at;
  const end = endOf.at;
  if (!start || !end) {
    const problem: TimesProblem = startOf.reason ? { field: 'start', reason: startOf.reason } : { field: 'end', reason: endOf.reason ?? 'missing' };
    return { start, end, minutes: null, problem, changed: {} };
  }
  const before = { startedAt: new Date(from.startedAt), endedAt: new Date(from.endedAt) };
  const endChanged = end.getTime() !== before.endedAt.getTime();
  const startTyped = start.getTime() !== before.startedAt.getTime();
  if (end.getTime() - start.getTime() !== before.endedAt.getTime() - before.startedAt.getTime()) {
    start = new Date(Math.floor(start.getTime() / MINUTE) * MINUTE);
  }
  const startChanged = start.getTime() !== before.startedAt.getTime();
  const length = end.getTime() - start.getTime();

  let problem: TimesProblem | null = null;
  // The start first: a mistyped year is that, not an end before the start.
  const startProblem = startTyped ? timeEntryStartProblem(start, now) : null;
  if (startProblem) problem = { field: 'start', reason: startProblem.code };
  else if ((startChanged || endChanged) && length <= 0) problem = { field: 'end', reason: 'endNotAfterStart' };
  // As in Log time, which allows for no difference between clocks here.
  else if (endChanged && end > now) problem = { field: 'end', reason: 'endInFuture' };
  else {
    const lengthProblem = timeEntryChangeProblem(before, { startedAt: start, endedAt: end }, now);
    if (lengthProblem) problem = { field: 'end', reason: lengthProblem.code };
  }

  return {
    start, end, problem,
    minutes: length > 0 ? Math.floor(length / MINUTE) : null,
    changed: problem ? {} : {
      ...(startChanged || resend.includes('startedAt') ? { startedAt: start.toISOString() } : {}),
      ...(endChanged || resend.includes('endedAt') ? { endedAt: end.toISOString() } : {}),
    },
  };
}

/** Beside which field a refusal of the server belongs; null for one that is about the entry as a whole. */
export function refusedField(code: string | undefined): 'start' | 'end' | null {
  switch (code) {
    case 'TIME_ENTRY_START_IN_FUTURE':
    case 'TIME_ENTRY_START_TOO_EARLY':
      return 'start';
    case 'TIME_ENTRY_TOO_LONG':
    case 'TIME_ENTRY_ONLY_SHORTER':
    case 'INVALID_RANGE':
      return 'end';
    default:
      return null;
  }
}
