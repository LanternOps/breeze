import { describe, expect, it } from 'vitest';
import { scheduledTimeOutsideWindow } from './backupScheduleWindow';

// The cases of the server's own tests (apps/api/src/routes/backup/helpers.test.ts)
// for isScheduledTimeWithinWindow, and the edges of its rule.
describe('scheduledTimeOutsideWindow', () => {
  const outside = (time: string, start: string, end: string) => scheduledTimeOutsideWindow(time, start, end);

  it.each([
    ['23:59', '23:00', '01:00', 'before midnight in a window across midnight'],
    ['00:30', '23:00', '01:00', 'after midnight in a window across midnight'],
    ['23:00', '23:00', '01:00', 'the start itself'],
    ['03:00', '01:00', '05:00', 'inside a window of one day'],
    ['12:00', '01:00', '01:00', 'start and end equal: all day'],
    ['12:00', '', '', 'no window'],
    ['12:00', '01:00', '', 'only a start'],
    ['12:00', '', '05:00', 'only an end'],
    ['', '22:00', '23:00', 'no time yet'],
  ])('%s fits %s-%s (%s)', (time, start, end) => {
    expect(outside(time, start, end)).toBeNull();
  });

  it.each([
    ['01:00', '23:00', '01:00', 'the end itself, across midnight'],
    ['12:00', '23:00', '01:00', 'by day, across midnight'],
    ['05:00', '01:00', '05:00', 'the end itself'],
    ['00:59', '01:00', '05:00', 'a minute before the start'],
    ['03:00', '00:00', '02:00', 'a window that starts at midnight'],
  ])('%s does not fit %s-%s (%s)', (time, start, end) => {
    expect(outside(time, start, end)).toEqual({ time, start, end });
  });
});
