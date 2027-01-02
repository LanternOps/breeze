/**
 * What the timesheet says about a time entry the server refused. The entry
 * exists only on this phone, so its times are what the technician needs to log
 * the work again.
 *
 * Pure module: no React Native imports, so it is unit-testable.
 */
import type { NeedsAttentionRow } from '../../services/timeEntryQueue';
import { formatMinutes } from '../../lib/timeFormat';
import { dayTimeLabel } from './timesheetWeek';

export interface ParkedEntryCopy {
  when: string;
  description: string | null;
  reason: string;
}

export function parkedEntryCopy({ write, message }: NeedsAttentionRow): ParkedEntryCopy {
  const text = (key: string) => (typeof write.payload[key] === 'string' ? (write.payload[key] as string) : '');
  // `startedAtWall` is a timer whose length the phone could not measure.
  const startIso = text('startedAt') || text('startedAtWall');
  const start = dayTimeLabel(startIso);
  const end = dayTimeLabel(text('endedAt'));
  let when = `Saved on this phone ${dayTimeLabel(write.queuedAt)}`;
  if (start && end) {
    const minutes = (Date.parse(text('endedAt')) - Date.parse(startIso)) / 60_000;
    when = `${start} to ${end} (${formatMinutes(minutes)})`;
  } else if (start) {
    when = `Started ${start}`;
  } else if (end) {
    when = `Timer stopped ${end}`;
  }
  return { when, description: text('description') || null, reason: message || 'The server refused this entry.' };
}
