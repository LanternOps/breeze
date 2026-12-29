/**
 * The restart a tech agreed to on a Run now, "reboot when finished" (#11065), and the
 * case where the result came in ahead of the first heartbeat after a reconnect
 * (#14713). The vendor tool may have restarted the device already, and nothing the
 * server holds shows it yet, so the restart is decided from the next heartbeat
 * (`oemUpdatesWorker.ts`, `reboot-decision`) rather than queued on a guess.
 */
import { and, eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { deviceCommands, deviceOemUpdateStatus, devices } from '../../db/schema';
import { captureException } from '../sentry';
import { oemRunStartedAt, powerReportedAtField, restartedSince } from './bootReading';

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
export async function scheduleRebootWhenFinished(deviceId: string, orgId: string): Promise<void> {
  try {
    const { executeReboot, resolveRebootPlan } = await import('../patchRebootHandler');
    const plan = await withSystemDbAccessContext(() => resolveRebootPlan(deviceId));
    const queued = await executeReboot(deviceId, 'Vendor updates finished and need a restart', {
      delayMinutes: plan.delayMinutes,
      deferral: plan.deferral,
      promptText: plan.promptText,
      expectedOrgId: orgId,
      source: 'oem_updates',
      commitBeforeDelivery: true,
    });
    if (!queued.success && queued.refusal === 'bitlocker_agent_too_old') {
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
 * to. Nothing to do when the row has moved on: a newer run, a restart already
 * accounted for, or another org's device now.
 */
export async function settleRebootWhenFinished(run: OemRebootDecision): Promise<'settled' | 'no_heartbeat_yet'> {
  const [row] = await withSystemDbAccessContext(() => db
    .select({
      orgId: devices.orgId,
      lastSeenAt: devices.lastSeenAt,
      uptimeSeconds: devices.uptimeSeconds,
      powerReportedAt: powerReportedAtField,
      rebootPendingSince: deviceOemUpdateStatus.rebootPendingSince,
      lastCommandId: deviceOemUpdateStatus.lastCommandId,
      createdAt: deviceCommands.createdAt,
      executedAt: deviceCommands.executedAt,
      completedAt: deviceCommands.completedAt,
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
  if (restarted === 'unknown') return 'no_heartbeat_yet';
  if (restarted === 'no') {
    await scheduleRebootWhenFinished(run.deviceId, run.orgId);
    return 'settled';
  }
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
