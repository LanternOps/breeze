import { and, eq, or, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { deviceWakeAttempts } from '../db/schema/deviceWake';
import { captureException } from './sentry';
import type { WakeFailureCode } from './wakeOnLan';

export const WAKE_OUTCOME_WINDOW_MS = 600_000;

interface WakeRequest {
  deviceId: string;
  orgId: string;
  requestedBy: string;
  bulkId?: string;
}

/** Uses the caller's tenant context; dispatchWake has already checked eligibility. */
export async function openOrJoinWakeAttempt(input: WakeRequest & {
  relayDeviceId: string;
  relayHostname: string;
  macs: string[];
  broadcast: string;
}): Promise<{ attemptId: string; joined: boolean }> {
  const now = new Date();
  const [row] = await db.insert(deviceWakeAttempts).values({
    ...input, outcome: 'pending', sendCount: 1, requestedAt: now,
    deadlineAt: new Date(now.getTime() + WAKE_OUTCOME_WINDOW_MS),
  }).onConflictDoUpdate({
    target: deviceWakeAttempts.deviceId,
    targetWhere: sql`${deviceWakeAttempts.outcome} IN ('pending','sent')`,
    set: { sendCount: sql`${deviceWakeAttempts.sendCount} + 1` },
  }).returning({ id: deviceWakeAttempts.id, joined: sql<boolean>`(xmax <> 0)` });
  if (!row) throw new Error('Failed to record wake attempt');
  return { attemptId: row.id, joined: row.joined };
}

const RECORDED_REFUSALS = new Set<WakeFailureCode>([
  'NO_MACS', 'NO_SUBNET', 'IPV6_ONLY', 'NO_RELAY', 'RELAY_OVERRIDE_INVALID', 'WAKE_NOT_READY',
]);

export async function recordWakeRefusal(input: WakeRequest & { code: WakeFailureCode }): Promise<void> {
  if (!RECORDED_REFUSALS.has(input.code)) return;
  try {
    // Even a failed ledger insert must leave the caller able to return its
    // original refusal and commit the enclosing request transaction.
    await withDbTransaction(async () => {
      await db.insert(deviceWakeAttempts).values({
        deviceId: input.deviceId, orgId: input.orgId, requestedBy: input.requestedBy,
        bulkId: input.bulkId, outcome: 'refused', refusalCode: input.code,
        resolvedAt: new Date(), deadlineAt: null, relayDeviceId: null, relayHostname: null,
      });
    });
  } catch (error) {
    console.error('[wakeAttempts] failed to record wake refusal', { deviceId: input.deviceId, code: input.code, error });
    captureException(error);
  }
}

/**
 * A relay's result for one wake command of the attempt, or the dispatcher's failed push of `commandId`. Agent
 * result handlers already hold the caller's transaction and RLS context.
 *
 * Joined requests share one attempt and each sends its own command (#14332 item 2), so the results can come in
 * either order:
 * - A failure closes the attempt (`send_failed`) only while it is `pending` and no OTHER wake command for it is
 *   still `pending` or `sent`: one of those can still send the packet. With none left, the last failure closes it.
 * - A success records `sent` on a `pending` attempt, and also on a `send_failed` one inside its window
 *   (`deadline_at` not passed) when no newer attempt for the device is open: a command that a failed push gave
 *   back may still reach the relay with a heartbeat. Past the window the sweep's verdict stands.
 */
export async function applyWakeRelayResult(attemptId: string, sent: boolean, commandId?: string): Promise<void> {
  if (sent) {
    await db.update(deviceWakeAttempts)
      .set({ outcome: 'sent', resolvedAt: null })
      .where(and(
        eq(deviceWakeAttempts.id, attemptId),
        or(
          eq(deviceWakeAttempts.outcome, 'pending'),
          and(
            eq(deviceWakeAttempts.outcome, 'send_failed'),
            sql`${deviceWakeAttempts.deadlineAt} > now()`,
            sql`NOT EXISTS (
              SELECT 1 FROM ${deviceWakeAttempts} AS newer
              WHERE newer.device_id = ${deviceWakeAttempts.deviceId}
                AND newer.id <> ${deviceWakeAttempts.id}
                AND newer.outcome IN ('pending', 'sent')
            )`,
          ),
        ),
      ));
    return;
  }
  await db.update(deviceWakeAttempts)
    .set({ outcome: 'send_failed', resolvedAt: new Date() })
    .where(and(
      eq(deviceWakeAttempts.id, attemptId),
      eq(deviceWakeAttempts.outcome, 'pending'),
      sql`NOT EXISTS (${otherOpenWakeCommand(commandId)})`,
    ));
}

/**
 * Another wake command of the attempt being updated that is still `pending` or `sent`. Its rows are addressed to
 * relays, which share the target's site (`dispatchWake` refuses any other), and created with or after the attempt
 * (the margin covers the first command, whose `created_at` is its transaction's start), so the scan stays on the
 * `(device_id, created_at)` index of the site's devices.
 */
function otherOpenWakeCommand(commandId: string | undefined) {
  return sql`
    SELECT 1 FROM device_commands AS c
    WHERE c.device_id IN (
            SELECT d.id FROM devices AS d
            WHERE d.site_id = (SELECT t.site_id FROM devices AS t WHERE t.id = ${deviceWakeAttempts.deviceId})
          )
      AND c.type = 'wake_on_lan'
      AND c.created_at >= ${deviceWakeAttempts.requestedAt} - interval '1 minute'
      AND c.status IN ('pending', 'sent')
      AND c.payload->>'wakeAttemptId' = ${deviceWakeAttempts.id}::text
      ${commandId ? sql`AND c.id <> ${commandId}` : sql``}`;
}
