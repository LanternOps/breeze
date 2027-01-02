/**
 * #12321 / #13202 Task 3b.5 — why a patch job's restart of a device was held,
 * recorded on the device's summary row for the job (`patch_job_results` with
 * `patch_id IS NULL`, column `restart_hold_reason`):
 *
 *  - `bitlocker_agent_too_old`: the device's patch policy suspends BitLocker
 *    before restarts and its agent is too old to, so the finalizer's restart
 *    was not sent. One audit entry is written beside it.
 *  - `bitlocker_suspend_failed`: the agent reported (heartbeat event `failed`)
 *    that it could not suspend BitLocker for the job's restart and did not
 *    restart. The event's own audit row already records that.
 *  - `install_recorded_late`: the install ended long before its result was
 *    recorded, so its restart was not sent any more
 *    (`RESTART_AFTER_INSTALL_LIMIT_MS`).
 *
 * The reason is set only when the row has none, so the first one stays and a
 * second finalize of the same device and job writes no second audit entry.
 * Rows for (job, device) are serialised with a transaction-scoped advisory
 * lock: `FOR UPDATE` cannot lock a summary row that does not exist yet, and
 * without it two callers could each create one.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContextIsolated } from '../db';
import { auditLogs, deviceCommands, patchJobResults, patchJobs } from '../db/schema';
import { buildAuditLogParams, requestLikeFromSnapshot } from './auditEvents';
import { markRequestAuditWritten } from './auditRequestTracking';

export type PatchRestartHoldReason = 'bitlocker_agent_too_old' | 'bitlocker_suspend_failed' | 'install_recorded_late';

export const BITLOCKER_AGENT_TOO_OLD_AUDIT_ACTION = 'device.reboot.bitlocker_agent_too_old';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_RE.test(value);

/**
 * Sets the reason on the device's summary row for the job, creating the row
 * when there is none. Call inside a transaction (the advisory lock and the row
 * locks are transaction-scoped). Returns true when this call recorded the
 * reason, false when the device already had one.
 */
export async function setPatchRestartHoldReason(input: {
  patchJobId: string;
  deviceId: string;
  reason: PatchRestartHoldReason;
}): Promise<boolean> {
  const { patchJobId, deviceId, reason } = input;
  await db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`patch-job-device-restart-hold:${patchJobId}:${deviceId}`}, 0))`,
  );

  const summaryRows = await db
    .select({ id: patchJobResults.id, restartHoldReason: patchJobResults.restartHoldReason })
    .from(patchJobResults)
    .where(and(
      eq(patchJobResults.jobId, patchJobId),
      eq(patchJobResults.deviceId, deviceId),
      isNull(patchJobResults.patchId),
    ))
    .for('update');

  if (summaryRows.some((row) => row.restartHoldReason !== null)) return false;

  if (summaryRows.length === 0) {
    // The device finished its install, so this row is about the restart only:
    // `completed`, no reboot flag of its own (the per-patch rows carry those).
    const now = new Date();
    await db.insert(patchJobResults).values({
      jobId: patchJobId,
      deviceId,
      patchId: null,
      status: 'completed',
      startedAt: now,
      completedAt: now,
      rebootRequired: false,
      restartHoldReason: reason,
    });
    return true;
  }

  await db
    .update(patchJobResults)
    .set({ restartHoldReason: reason })
    .where(and(
      inArray(patchJobResults.id, summaryRows.map((row) => row.id)),
      isNull(patchJobResults.restartHoldReason),
    ));
  return true;
}

/**
 * The finalizer's restart was not sent because the agent is too old to suspend
 * BitLocker: the reason and one audit entry, in one transaction (a savepoint
 * under a held context, with the caller's catch outside it). The request is
 * marked audited only after that transaction has finished. Returns true when
 * this call recorded it.
 */
export async function recordPatchRestartNotSent(input: {
  patchJobId: string;
  deviceId: string;
  orgId: string;
  agentVersion: string | null;
  minAgentVersion: string | null;
}): Promise<boolean> {
  const audited = await withSystemDbAccessContextIsolated(async () => {
    const recorded = await setPatchRestartHoldReason({
      patchJobId: input.patchJobId,
      deviceId: input.deviceId,
      reason: 'bitlocker_agent_too_old',
    });
    if (!recorded) return false;

    const { actorType = 'system', partnerId: _partnerId, trigger: _trigger, ...row } = buildAuditLogParams(
      requestLikeFromSnapshot({}),
      {
        orgId: input.orgId,
        actorType: 'system',
        action: BITLOCKER_AGENT_TOO_OLD_AUDIT_ACTION,
        resourceType: 'device',
        resourceId: input.deviceId,
        result: 'failure',
        details: {
          patchJobId: input.patchJobId,
          agentVersion: input.agentVersion,
          minAgentVersion: input.minAgentVersion,
        },
      },
    );
    await db.insert(auditLogs).values({ ...row, actorType });
    return true;
  });
  if (audited) markRequestAuditWritten();
  return audited;
}

/**
 * The agent could not suspend BitLocker for a restart and did not restart.
 * When that restart was a patch job's (`schedule_reboot` whose payload names
 * the job), the job's summary row for the device records it. Runs in its own
 * savepoint inside the event's transaction, with the catch outside it
 * (services/restartBitLockerEvents.ts), so a failure here loses only the hold.
 *
 * `device_commands` has no RLS, so the command is matched by id AND the
 * reporting device AND type: an event cannot reach another device's command.
 * The job must belong to the reporting device's organization (read under the
 * caller's RLS context). Ids that are not uuids are ignored before any read,
 * so a malformed owner cannot abort the event's transaction with a cast error.
 */
export async function holdPatchRestartForFailedSuspend(
  ctx: { deviceId: string; orgId: string },
  commandId: string,
): Promise<boolean> {
  if (!isUuid(commandId)) return false;

  const [command] = await db
    .select({ payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.id, commandId),
      eq(deviceCommands.deviceId, ctx.deviceId),
      eq(deviceCommands.type, 'schedule_reboot'),
    ))
    .limit(1);
  const payload = command?.payload;
  const patchJobId = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>).patchJobId
    : undefined;
  if (!isUuid(patchJobId)) return false;

  const [job] = await db
    .select({ id: patchJobs.id })
    .from(patchJobs)
    .where(and(eq(patchJobs.id, patchJobId), eq(patchJobs.orgId, ctx.orgId)))
    .limit(1);
  if (!job) return false;

  return setPatchRestartHoldReason({ patchJobId, deviceId: ctx.deviceId, reason: 'bitlocker_suspend_failed' });
}
