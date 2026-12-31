// Whether a device restarted after a result of a patch job. Apart from the other
// rules (`patchJobResultRows.ts`), whose constants the route schemas read.
import { UPTIME_LAG_MS, type BootReadingRow } from './oemUpdates/bootReading';

/** How far the clock of a device may be off. */
export const RESTART_CLOCK_TOLERANCE_MS = 5 * 60_000;

/**
 * When the device started, by the uptime of its last heartbeat, in the time of
 * the server. The agent's socket moves `lastSeenAt` without a new uptime
 * (`oemUpdates/bootReading.ts`), so the uptime is read at the time of its
 * heartbeat; without that time it says nothing.
 */
function heartbeatStart({ lastSeenAt, uptimeSeconds, powerReportedAt }: BootReadingRow): number | null {
  const heartbeat = powerReportedAt ? Date.parse(powerReportedAt) : Number.NaN;
  if (!lastSeenAt || uptimeSeconds === null || !Number.isFinite(heartbeat)) return null;
  return Math.min(heartbeat, lastSeenAt.getTime()) - uptimeSeconds * 1000;
}

/**
 * When the device last started, if that was after the result; else null. The
 * heartbeat decides where it can: its time and that of the result are both of
 * the server. A reported start has the clock of the device, so it counts by
 * itself only beyond what that clock may be off.
 */
export function restartAfter(completedAt: Date | null, device: BootReadingRow, reportedStart: Date | null): Date | null {
  if (!completedAt) return null;
  const done = completedAt.getTime();
  const start = heartbeatStart(device);
  if (start === null) return reportedStart && reportedStart.getTime() > done + RESTART_CLOCK_TOLERANCE_MS ? reportedStart : null;
  if (start <= done + UPTIME_LAG_MS) return null;
  // The reported time of the same start is more exact, and does not move with each heartbeat.
  const isSameStart = reportedStart !== null && Math.abs(reportedStart.getTime() - start) <= RESTART_CLOCK_TOLERANCE_MS;
  return isSameStart && reportedStart.getTime() > done ? reportedStart : new Date(start);
}
