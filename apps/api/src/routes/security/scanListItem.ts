import { and, eq, inArray, sql } from 'drizzle-orm';

import { db } from '../../db';
import { deviceCommands, devices, type securityScans } from '../../db/schema';

type Scan = Pick<
  typeof securityScans.$inferSelect,
  'id' | 'scanType' | 'status' | 'commandId' | 'startedAt' | 'completedAt' | 'threatsFound' | 'duration' | 'sweepId' | 'ruleSetErrors' | 'queueExpiresAt'
>;
type Device = Pick<typeof devices.$inferSelect, 'id' | 'hostname' | 'displayName' | 'orgId'>;

/**
 * Of these scans' commands, the ones the device has not fetched yet. The claim marks a
 * scan `running` when it queues the command, so that it counts against the limits.
 * The scans must be ones the caller was let through for.
 */
export async function undeliveredCommandIds(
  scans: ReadonlyArray<{ deviceId: string; status: string; commandId: string | null }>,
): Promise<Set<string>> {
  const sent = scans.flatMap((scan) => (scan.status === 'running' && scan.commandId ? [{ deviceId: scan.deviceId, commandId: scan.commandId }] : []));
  if (sent.length === 0) return new Set();
  const rows = await db
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(and(
      inArray(deviceCommands.deviceId, [...new Set(sent.map((scan) => scan.deviceId))]),
      inArray(deviceCommands.id, sent.map((scan) => scan.commandId)),
      eq(deviceCommands.status, 'pending'),
    ));
  return new Set(rows.map((row) => row.id));
}

/** A reason is a sentence of the agent; the list does not carry a whole log. */
const REASON_MAX_CHARS = 500;

/**
 * Why these scans failed, by scan id, in the words their command ended with. Only of a
 * command that was queued for the organization the device is in now: what a device said
 * while it was another organization's is not shown to this one.
 * The scans must be ones the caller was let through for.
 */
export async function scanFailureReasons(
  scans: ReadonlyArray<{ id: string; deviceId: string; status: string; commandId: string | null }>,
): Promise<Map<string, string>> {
  const failed = scans.flatMap((scan) => (scan.status === 'failed' && scan.commandId ? [{ ...scan, commandId: scan.commandId }] : []));
  if (failed.length === 0) return new Map();
  const rows = await db
    .select({ id: deviceCommands.id, error: sql<string | null>`left(${deviceCommands.result}->>'error', ${REASON_MAX_CHARS})` })
    .from(deviceCommands)
    .innerJoin(devices, and(eq(devices.id, deviceCommands.deviceId), eq(devices.orgId, deviceCommands.submittedOrgId)))
    .where(and(
      inArray(deviceCommands.deviceId, [...new Set(failed.map((scan) => scan.deviceId))]),
      inArray(deviceCommands.id, failed.map((scan) => scan.commandId)),
    ));
  const errors = new Map(rows.map((row) => [row.id, row.error?.trim()]));
  return new Map(failed.flatMap((scan) => {
    const error = errors.get(scan.commandId);
    return error ? [[scan.id, error] as const] : [];
  }));
}

/** One scan of a list: of one device, and of all devices. */
export function toScanListItem(scan: Scan, device: Device, undelivered: ReadonlySet<string>) {
  return {
    id: scan.id,
    deviceId: device.id,
    deviceName: device.hostname,
    deviceDisplayName: device.displayName ?? null,
    orgId: device.orgId,
    scanType: scan.scanType,
    status: scan.status,
    waitingForDevice: scan.status === 'running' && !!scan.commandId && undelivered.has(scan.commandId),
    startedAt: scan.startedAt?.toISOString() ?? null,
    finishedAt: scan.completedAt?.toISOString() ?? null,
    threatsFound: scan.threatsFound ?? 0,
    durationSeconds: scan.duration ?? null,
    // The sweep this scan belongs to, and the rule-set errors it reported
    // (e.g. `rule_set_changed` when a pinned set was republished) (#10049).
    sweepId: scan.sweepId ?? null,
    ruleSetErrors: Array.isArray(scan.ruleSetErrors) ? scan.ruleSetErrors : null,
    // #10057 gap 2: set on a Scan now; while `queued` it is waiting for a slot.
    queueExpiresAt: scan.queueExpiresAt?.toISOString() ?? null,
  };
}
