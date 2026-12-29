/**
 * The limits on the start, end and length of a time entry.
 *
 * Invoices bill the minutes of their time entries, so one mistyped year in a
 * start or an end becomes thousands of billable hours. The API's time entry
 * service applies these rules to every entry it writes; the validators repeat
 * those they can check alone, so that the answer names the field.
 */

/** The most minutes one entry holds. */
export const TIME_ENTRY_MAX_MINUTES = 24 * 60;
const MAX_MS = TIME_ENTRY_MAX_MINUTES * 60_000;

/** How far the clock of a browser or phone may run ahead of the server. */
export const TIME_ENTRY_CLOCK_DIFFERENCE_MS = 5 * 60_000;

/** No entry starts before 2000-01-01 (UTC). */
export const TIME_ENTRY_EARLIEST_START_MS = Date.UTC(2000, 0, 1);

export const TIME_ENTRY_TOO_LONG_MESSAGE = 'A time entry can be at most 24 hours long';

export type TimeEntryLimitCode =
  | 'TIME_ENTRY_TOO_LONG'
  | 'TIME_ENTRY_START_IN_FUTURE'
  | 'TIME_ENTRY_START_TOO_EARLY'
  | 'TIME_ENTRY_ONLY_SHORTER';

export interface TimeEntryLimitProblem {
  code: TimeEntryLimitCode;
  message: string;
}

/** `endedAt: null` is a timer that is still running. */
export interface TimeEntryTimes { startedAt: Date; endedAt: Date | null }

/** The start of an entry: not in the future, not before 2000. */
export function timeEntryStartProblem(startedAt: Date, now: Date = new Date()): TimeEntryLimitProblem | null {
  if (startedAt.getTime() > now.getTime() + TIME_ENTRY_CLOCK_DIFFERENCE_MS) {
    return { code: 'TIME_ENTRY_START_IN_FUTURE', message: 'startedAt cannot be in the future' };
  }
  if (startedAt.getTime() < TIME_ENTRY_EARLIEST_START_MS) {
    return { code: 'TIME_ENTRY_START_TOO_EARLY', message: 'startedAt cannot be before 2000-01-01' };
  }
  return null;
}

/** The length of a new entry, in elapsed time: a clock change does not move the limit. */
export function timeEntryLengthProblem(startedAt: Date, endedAt: Date): TimeEntryLimitProblem | null {
  if (endedAt.getTime() - startedAt.getTime() <= MAX_MS) return null;
  return { code: 'TIME_ENTRY_TOO_LONG', message: TIME_ENTRY_TOO_LONG_MESSAGE };
}

/**
 * A change to the times of an entry that exists. Times sent back as they were
 * are not judged, so an old entry with a wrong date keeps all its other edits.
 *
 * An entry can be longer than 24 hours: a timer nobody stopped, or one from
 * before this limit. It may then become shorter, never longer. The length of a
 * running timer is up to `now`, so its real end is always accepted, also when a
 * phone sends it hours later. The clock difference is allowed here too: a phone
 * whose stop reached the server without an answer repeats it with its own time.
 */
export function timeEntryChangeProblem(
  before: TimeEntryTimes,
  after: TimeEntryTimes,
  now: Date = new Date(),
): TimeEntryLimitProblem | null {
  const startChanged = after.startedAt.getTime() !== before.startedAt.getTime();
  const endChanged = after.endedAt?.getTime() !== before.endedAt?.getTime();
  if (!startChanged && !endChanged) return null;
  const startProblem = startChanged ? timeEntryStartProblem(after.startedAt, now) : null;
  if (startProblem) return startProblem;

  const lengthOf = (times: TimeEntryTimes) => (times.endedAt ?? now).getTime() - times.startedAt.getTime();
  const length = lengthOf(after);
  if (length <= MAX_MS) return null;
  const lengthBefore = lengthOf(before);
  const running = !before.endedAt;
  if ((running || lengthBefore > MAX_MS) && length <= lengthBefore + TIME_ENTRY_CLOCK_DIFFERENCE_MS) return null;

  if (lengthBefore <= MAX_MS) return { code: 'TIME_ENTRY_TOO_LONG', message: TIME_ENTRY_TOO_LONG_MESSAGE };
  return {
    code: 'TIME_ENTRY_ONLY_SHORTER',
    message: running && endChanged
      ? 'This timer has run for more than 24 hours. Its end cannot be later than now'
      : 'This entry is longer than 24 hours. Its times can only be changed to make it shorter',
  };
}
