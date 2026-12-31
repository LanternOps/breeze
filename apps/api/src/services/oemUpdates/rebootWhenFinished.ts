/**
 * The restart a tech agreed to on a Run now, "reboot when finished" (#11065), and the
 * case where the result came in ahead of the first heartbeat after a reconnect
 * (#14713). The vendor tool may have restarted the device already, and nothing the
 * server holds shows it yet, so the restart is decided from the next heartbeat
 * (`oemUpdatesWorker.ts`, `reboot-decision`) rather than queued on a guess.
 *
 * Both ways can be lost with their process or their job. The worker's tick looks for
 * such runs (`runOemRebootWhenFinishedSweep`). A restart is asked for once, and only
 * within `REBOOT_WHEN_FINISHED_LIMIT_MS` of the run's end. After that it is not sent:
 * the device keeps reading as waiting for a restart, and later as overdue.
 */
import { and, asc, eq, gte, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { deviceCommands, deviceOemUpdateStatus, devices } from '../../db/schema';
import { captureException } from '../sentry';
import { oemRunStartedAt, powerReportedAtField, restartedSince } from './bootReading';
import { parseStoredOemResult } from './storedResult';

/** The queued decisions end after half an hour (`oemUpdatesWorker.ts`); a little over it for the last one. */
export const REBOOT_WHEN_FINISHED_LIMIT_MS = 35 * 60_000;
/** The run's own way goes first: a decision waits two minutes for a heartbeat. */
const SWEEP_AFTER_MS = 3 * 60_000;
const SWEEP_BATCH = 500;
const RESTART_COMMAND_TYPES = ['reboot', 'schedule_reboot', 'reboot_safe_mode'] as const;

function report(error: unknown, errorId: string, deviceId: string): void {
  console.error(`[oemUpdates/rebootWhenFinished] ${errorId} (device=${deviceId}):`, error);
  captureException(error instanceof Error ? error : new Error(String(error)), undefined, { errorId, deviceId });
}

/**
 * Did the tech choose "reboot when finished" on this run? Run Now only: the
 * scheduler plans its own reboots (W06, W07). An unreadable payload is not consent.
 */
export function techChoseRebootWhenFinished(payload: unknown): boolean {
  const { trigger, rebootControlled } = (payload ?? {}) as { trigger?: unknown; rebootControlled?: unknown };
  return trigger === 'on_demand' && rebootControlled === true;
}

/**
 * Hands the reboot the run needs to the existing path, with the patch policy's
 * delay, deferral and prompt text, so it warns the user like any other. Runs with
 * no context held. A refusal leaves `reboot_pending_since` set, so the device reads
 * as waiting for a reboot rather than done.
 *
 * The reboot handler loads lazily so the agents router, which mounts the
 * verification route from `results.ts`, does not pull the command queue in at import.
 */
export async function scheduleRebootWhenFinished(deviceId: string, orgId: string, finishedAt: Date): Promise<void> {
  try {
    const { executeReboot, resolveRebootPlan } = await import('../patchRebootHandler');
    // One restart per run, whoever decides it (the result, its job or the sweep, in any
    // process): the lock is held until the command row has committed. It is pushed after that.
    const queued = await withSystemDbAccessContext(async () => {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oem-reboot-when-finished:${deviceId}`}, 0))`);
      if (await restartAskedForSince(deviceId, finishedAt)) return null;
      const plan = await resolveRebootPlan(deviceId);
      return executeReboot(deviceId, 'Vendor updates finished and need a restart', {
        delayMinutes: plan.delayMinutes,
        deferral: plan.deferral,
        promptText: plan.promptText,
        expectedOrgId: orgId,
        source: 'oem_updates',
        deferDelivery: true,
      });
    });
    if (!queued) return;
    if (queued.deliver) {
      await queued.deliver();
    } else if (!queued.success && queued.refusal === 'bitlocker_agent_too_old') {
      // #13202: the device's patch policy suspends BitLocker before restarts
      // and its agent is too old to. Expected, not a fault: no tracker event.
      console.log(`[oemUpdates/rebootWhenFinished] reboot not sent (device=${deviceId}): ${queued.error}`);
    } else if (!queued.success) {
      report(new Error(queued.error ?? 'schedule_reboot was refused'), 'oem-updates-reboot-dispatch-refused', deviceId);
    }
  } catch (error) {
    report(error, 'oem-updates-reboot-dispatch-failed', deviceId);
  }
}

/**
 * Did this run's own result ask for a restart? The pending clock does not say: a run
 * refused because a restart is already pending starts it too, and an earlier run can
 * have left it. No readable result for the row's vendor is no request.
 */
function runAskedForRestart(row: { lane: string | null; result: unknown }): boolean {
  const result = parseStoredOemResult(row.result);
  return result !== null && result.rebootRequired && (!row.lane || result.lane === row.lane);
}

/** A finished Run now whose restart waits for a heartbeat, in the org that asked for it. */
export type OemRebootDecision = { commandId: string; deviceId: string; orgId: string };

/**
 * Hands a finished Run now to the worker. Never throws: the result is already
 * recorded, and the device keeps reading as waiting for a restart. The worker module
 * loads lazily, as in `policySideRefreshTrigger.ts`.
 */
export async function decideRebootAfterHeartbeat(run: OemRebootDecision): Promise<void> {
  try {
    const { requestOemRebootDecision } = await import('../../jobs/oemUpdatesWorker');
    await requestOemRebootDecision(run);
  } catch (error) {
    report(error, 'oem-updates-reboot-decision-not-requested', run.deviceId);
  }
}

/**
 * The decision, once a heartbeat has followed the result: a device that restarted
 * after the run went out owes nothing, and any other gets the restart the tech agreed
 * to, if the run's result asks for one. Nothing to do when the row has moved on: a
 * newer run, a restart already accounted for, or another org's device now.
 */
export async function settleRebootWhenFinished(run: OemRebootDecision): Promise<'settled' | 'no_heartbeat_yet'> {
  const [row] = await withSystemDbAccessContext(() => db
    .select({
      orgId: devices.orgId,
      lastSeenAt: devices.lastSeenAt,
      uptimeSeconds: devices.uptimeSeconds,
      powerReportedAt: powerReportedAtField,
      lane: deviceOemUpdateStatus.lane,
      rebootPendingSince: deviceOemUpdateStatus.rebootPendingSince,
      lastCommandId: deviceOemUpdateStatus.lastCommandId,
      createdAt: deviceCommands.createdAt,
      executedAt: deviceCommands.executedAt,
      completedAt: deviceCommands.completedAt,
      result: deviceCommands.result,
    })
    .from(deviceOemUpdateStatus)
    .innerJoin(devices, eq(devices.id, deviceOemUpdateStatus.deviceId))
    .innerJoin(deviceCommands, eq(deviceCommands.id, deviceOemUpdateStatus.lastCommandId))
    .where(eq(deviceOemUpdateStatus.deviceId, run.deviceId))
    .limit(1));
  if (!row || !row.rebootPendingSince) return 'settled';
  if (row.lastCommandId !== run.commandId || row.orgId !== run.orgId) {
    // Still owed, but no longer this run's to ask for. The device keeps reading as waiting.
    console.warn('[oemUpdates/rebootWhenFinished] no reboot: a newer run is current, or the device moved org', {
      ...run,
      lastCommandId: row.lastCommandId,
      currentOrgId: row.orgId,
    });
    return 'settled';
  }

  const startedAt = oemRunStartedAt(row);
  const restarted = startedAt ? restartedSince(row, startedAt, row.completedAt ?? startedAt) : 'no';
  if (restarted === 'yes') {
    const { rebootPendingSince } = row;
    await withSystemDbAccessContext(() => db
      .update(deviceOemUpdateStatus)
      .set({ rebootRequired: false, rebootPendingSince: null, updatedAt: new Date() })
      // The run and the clock it was decided on: a run reporting since has its own.
      .where(and(
        eq(deviceOemUpdateStatus.deviceId, run.deviceId),
        eq(deviceOemUpdateStatus.lastCommandId, run.commandId),
        eq(deviceOemUpdateStatus.rebootPendingSince, rebootPendingSince),
      )));
    return 'settled';
  }

  if (!runAskedForRestart(row)) return 'settled';

  const finishedAt = row.completedAt ?? row.executedAt ?? row.createdAt;
  if (Date.now() - finishedAt.getTime() > REBOOT_WHEN_FINISHED_LIMIT_MS) {
    console.warn('[oemUpdates/rebootWhenFinished] too late for the restart the run asked for; the device keeps waiting for one', run);
    return 'settled';
  }
  if (restarted === 'unknown') {
    const asked = await withSystemDbAccessContext(() => restartAskedForSince(run.deviceId, finishedAt));
    return asked ? 'settled' : 'no_heartbeat_yet';
  }
  await scheduleRebootWhenFinished(run.deviceId, run.orgId, finishedAt);
  return 'settled';
}

/** The run's end is the server's clock, a command's creation the database's. */
const CLOCK_SLACK_MS = 60_000;

/** Runs in the caller's context. */
async function restartAskedForSince(deviceId: string, since: Date): Promise<boolean> {
  const rows = await db
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.deviceId, deviceId),
      inArray(deviceCommands.type, [...RESTART_COMMAND_TYPES]),
      gte(deviceCommands.createdAt, new Date(since.getTime() - CLOCK_SLACK_MS)),
    ))
    .limit(1);
  return rows.length > 0;
}

/**
 * Finished Run nows whose agreed restart was neither sent nor decided. Each is decided
 * as its own job would have: one without a heartbeat since is asked again next tick.
 */
export async function runOemRebootWhenFinishedSweep(now: Date): Promise<void> {
  const runs = await withSystemDbAccessContext(() => db
    .select({ commandId: deviceCommands.id, deviceId: devices.id, orgId: devices.orgId })
    .from(deviceOemUpdateStatus)
    .innerJoin(devices, eq(devices.id, deviceOemUpdateStatus.deviceId))
    .innerJoin(deviceCommands, eq(deviceCommands.id, deviceOemUpdateStatus.lastCommandId))
    .where(and(
      isNotNull(deviceOemUpdateStatus.rebootPendingSince),
      // The restart was agreed to in the org that asked for the run.
      eq(deviceCommands.submittedOrgId, devices.orgId),
      gte(deviceCommands.completedAt, new Date(now.getTime() - REBOOT_WHEN_FINISHED_LIMIT_MS)),
      lte(deviceCommands.completedAt, new Date(now.getTime() - SWEEP_AFTER_MS)),
      sql`${deviceCommands.payload}->>'trigger' = 'on_demand'`,
      sql`${deviceCommands.payload}->'rebootControlled' = 'true'::jsonb`,
    ))
    .orderBy(asc(deviceCommands.completedAt))
    .limit(SWEEP_BATCH));
  for (const run of runs) {
    try {
      await settleRebootWhenFinished(run);
    } catch (error) {
      report(error, 'oem-updates-reboot-when-finished-sweep-failed', run.deviceId);
    }
  }
}
