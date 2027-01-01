/** The unfinished manual time entry, as the pane keeps it for one email. */
import { TIME_ENTRY_MAX_MINUTES, timeEntryLengthProblem, timeEntryStartProblem } from '@breeze/shared/constants';

export interface TimeDraft {
  mode: 'duration' | 'range';
  duration: string;
  durationTouched: boolean;
  rangeStart: string;
  rangeEnd: string;
  description: string;
  /** `default` sends nothing, so the server decides. */
  billing: 'default' | 'billable' | 'non_billable';
  /** '' = Default: the field is omitted and the server applies the category default. */
  workTypeId: string;
  submitting: boolean;
}

export const EMPTY_TIME_DRAFT: TimeDraft = {
  mode: 'duration',
  duration: '',
  durationTouched: false,
  rangeStart: '',
  rangeEnd: '',
  description: '',
  billing: 'default',
  workTypeId: '',
  submitting: false,
};

export function isTimeDraftTouched(draft: TimeDraft | null): boolean {
  return Boolean(
    draft &&
      (draft.description.trim() ||
        draft.durationTouched ||
        draft.rangeStart ||
        draft.rangeEnd ||
        draft.billing !== 'default'),
  );
}

const TOO_LONG = 'One entry can hold 24 hours at most.';

/** The start and end to send, or the sentence that says why there are none yet. */
export function timeWindow(
  draft: TimeDraft,
  now: Date,
): { startedAt: string; endedAt: string } | { problem: string | null } {
  let start: Date;
  let end: Date;
  if (draft.mode === 'duration') {
    const minutes = Number(draft.duration);
    if (!draft.duration.trim()) return { problem: null };
    if (!(minutes > 0)) return { problem: 'Enter the minutes as a number above 0.' };
    if (minutes > TIME_ENTRY_MAX_MINUTES) return { problem: TOO_LONG };
    end = now;
    start = new Date(end.getTime() - minutes * 60_000);
  } else {
    if (!draft.rangeStart || !draft.rangeEnd) return { problem: null };
    start = new Date(draft.rangeStart);
    end = new Date(draft.rangeEnd);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return { problem: null };
    if (end <= start) return { problem: 'The end must be after the start.' };
    if (timeEntryLengthProblem(start, end)) return { problem: TOO_LONG };
    const startProblem = timeEntryStartProblem(start, now);
    if (startProblem) {
      return {
        problem:
          startProblem.code === 'TIME_ENTRY_START_IN_FUTURE'
            ? 'The start is in the future.'
            : 'The start is too long ago. Check the year.',
      };
    }
  }
  return { startedAt: start.toISOString(), endedAt: end.toISOString() };
}
