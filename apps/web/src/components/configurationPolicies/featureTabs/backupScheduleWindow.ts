const minutes = (time: string): number => {
  const [hour, minute] = time.split(':');
  return (Number.parseInt(hour ?? '', 10) || 0) * 60 + (Number.parseInt(minute ?? '', 10) || 0);
};

/**
 * The scheduled time and the backup window, when the server would start no
 * scheduled backup because the one is outside the other; otherwise null.
 *
 * The rule of `isScheduledTimeWithinWindow` in apps/api/src/routes/backup/helpers.ts,
 * which the web app cannot import: a window with one bound missing is no window,
 * equal bounds are the whole day, the end is outside, and a start after the end
 * crosses midnight. A time that is not filled in yet is no conflict; the API
 * refuses a schedule without one.
 */
export function scheduledTimeOutsideWindow(
  time: string,
  start: string,
  end: string,
): { time: string; start: string; end: string } | null {
  if (!time || !start || !end) return null;
  const at = minutes(time);
  const from = minutes(start);
  const to = minutes(end);
  if (from === to) return null;
  const inside = from < to ? at >= from && at < to : at >= from || at < to;
  return inside ? null : { time, start, end };
}
