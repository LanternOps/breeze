/**
 * What the last heartbeat says about when a device started (#14713, spec 4.5), and
 * when it says nothing: an uptime from before the device's last reconnect cannot show
 * a restart that happened in between. Pure, apart from the select field.
 *
 * The HTTP heartbeat, every minute, writes `devices.last_seen_at` together with
 * `uptime_seconds` and, a moment later on the clock, the server's own stamp on the power
 * snapshot. The agent's socket writes `last_seen_at` alone: when it opens, when it
 * repairs a device marked offline, and when the agent says it is updating. So a
 * `last_seen_at` later than that stamp means the device has come back, or is about to go
 * away, with no heartbeat since. The next heartbeat settles it. Windows agents send the
 * power snapshot with every heartbeat, desktops included. A row without the stamp is
 * read as it was before there was one, so such a device never waits for a heartbeat that
 * will not settle it.
 */
import { sql } from 'drizzle-orm';
import { devices } from '../../db/schema';

export type BootReadingRow = {
  lastSeenAt: Date | null;
  uptimeSeconds: number | null;
  /** The server's time of the last heartbeat that carried a power snapshot. */
  powerReportedAt: string | null;
};

/** Selected beside `last_seen_at` and `uptime_seconds` as `powerReportedAt`. */
export const powerReportedAtField = sql<string | null>`${devices.batteryStatus} ->> 'reportedAt'`;

/**
 * The uptime is as old as the heartbeat request when it is stored, so the start it
 * implies reads that much too late.
 */
export const UPTIME_LAG_MS = 60_000;

function heartbeatStamp(row: BootReadingRow): number | null {
  const at = row.powerReportedAt ? Date.parse(row.powerReportedAt) : Number.NaN;
  return Number.isFinite(at) ? at : null;
}

/** The device has reconnected since the heartbeat its uptime came with. */
export function uptimePredatesReconnect(row: BootReadingRow): boolean {
  const stamp = heartbeatStamp(row);
  return stamp !== null && row.lastSeenAt !== null && row.lastSeenAt.getTime() > stamp;
}

/**
 * Did the device start again after `since`? `unknown` when its last heartbeat is from
 * before its last reconnect, or from before `readingFrom`: a restart since that
 * heartbeat would not show. `no` without the evidence to tell.
 */
export function restartedSince(row: BootReadingRow, since: Date, readingFrom: Date): 'yes' | 'no' | 'unknown' {
  if (!row.lastSeenAt || row.uptimeSeconds === null || heartbeatStamp(row) === null) return 'no';
  if (uptimePredatesReconnect(row)) return 'unknown';
  const startedAt = row.lastSeenAt.getTime() - row.uptimeSeconds * 1000;
  if (startedAt > since.getTime() + UPTIME_LAG_MS) return 'yes';
  return row.lastSeenAt.getTime() < readingFrom.getTime() ? 'unknown' : 'no';
}

/**
 * When a run's command went out to the agent, or null when that is not recorded. Never
 * at or before `created_at`, which another clock wrote, to the microsecond: the reboot
 * sweep finds the run a clock belongs to as the newest one queued at or before it.
 */
export function oemRunStartedAt(command: { createdAt: Date | null; executedAt: Date | null }): Date | null {
  if (!command.executedAt) return null;
  return new Date(Math.max(command.executedAt.getTime(), (command.createdAt?.getTime() ?? 0) + 1));
}
