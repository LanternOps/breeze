import { timeEntryChangeProblem, timeEntryStartProblem, type TimeEntryLimitCode } from '@breeze/shared';

/**
 * Correcting the start and end of a finished time entry. Days and times are
 * UTC, as the days of the timesheet are (see timeEntryDay.ts), so no clock
 * change of the browser's zone can move or swallow an hour.
 */

export interface EntryTimes { startedAt: string; endedAt: string }
/** What the form shows: days as `YYYY-MM-DD`, times as `HH:MM`. */
export interface TimesDraft { startDay: string; startClock: string; endDay: string; endClock: string }
export interface TimesProblem { field: 'start' | 'end'; reason: TimeEntryLimitCode | 'missing' | 'endNotAfterStart' }
export interface TimesPlan {
  /** Null while its day or time is empty or half typed. */
  start: Date | null;
  end: Date | null;
  /** Whole minutes as the server counts them; null while there is no length. */
  minutes: number | null;
  problem: TimesProblem | null;
  /** Only what the person changed, and what has to be sent again. Empty while there is a problem. */
  changed: Partial<EntryTimes>;
}

const MINUTE = 60_000;
const dayOf = (iso: string) => new Date(iso).toISOString().slice(0, 10);
const clockOf = (iso: string) => new Date(iso).toISOString().slice(11, 16);

export function timesDraftOf(times: EntryTimes): TimesDraft {
  return {
    startDay: dayOf(times.startedAt), startClock: clockOf(times.startedAt),
    endDay: dayOf(times.endedAt), endClock: clockOf(times.endedAt),
  };
}

/** The instant of a day and time. A time that was not changed keeps its seconds, which the form does not show. */
function instantOf(day: string, clock: string, original: string): Date | null {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !/^\d\d:\d\d$/.test(clock)) return null;
  const hidden = clock === clockOf(original) ? new Date(original).getTime() % MINUTE : 0;
  const instant = new Date(Date.parse(`${day}T${clock}:00.000Z`) + hidden);
  return Number.isNaN(instant.getTime()) ? null : instant;
}

/**
 * What a draft means for an entry that stood at `from`, judged by the server's
 * own rules. `resend`: fields sent before without an answer. What the server
 * holds for them is not known, so they are sent even when put back to `from`.
 */
export function planTimes(from: EntryTimes, draft: TimesDraft, now: Date = new Date(), resend: ReadonlyArray<keyof EntryTimes> = []): TimesPlan {
  const start = instantOf(draft.startDay, draft.startClock, from.startedAt);
  const end = instantOf(draft.endDay, draft.endClock, from.endedAt);
  if (!start || !end) {
    return { start, end, minutes: null, problem: { field: start ? 'end' : 'start', reason: 'missing' }, changed: {} };
  }
  const before = { startedAt: new Date(from.startedAt), endedAt: new Date(from.endedAt) };
  const startChanged = start.getTime() !== before.startedAt.getTime();
  const endChanged = end.getTime() !== before.endedAt.getTime();
  const length = end.getTime() - start.getTime();

  let problem: TimesProblem | null = null;
  // The start first: a mistyped year is that, not an end before the start.
  const startProblem = startChanged ? timeEntryStartProblem(start, now) : null;
  if (startProblem) problem = { field: 'start', reason: startProblem.code };
  else if ((startChanged || endChanged) && length <= 0) problem = { field: 'end', reason: 'endNotAfterStart' };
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
