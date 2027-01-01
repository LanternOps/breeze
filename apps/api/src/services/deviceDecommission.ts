/**
 * Decommission ONE device inside the caller's transaction — the status write,
 * the cancellation of its ordinary queued work (and of the records that own
 * that work), and optionally the queued agent uninstall, all committing or
 * rolling back together. Shared by the device Remove route
 * (routes/devices/core.ts) and parked-device expiry
 * (services/unassignedPool/parkedExpiry.ts) so the two can never drift.
 *
 * `device_commands` has no RLS: the caller's context (request or system) is
 * the one this runs in. Never wrap it in `runOutsideDbContext` — the command
 * writes would then commit independently of the status write.
 */
import { and, eq, ne, sql } from 'drizzle-orm';
import type { db } from '../db';
import { deviceCommands, devices } from '../db/schema';
import { terminalPayloadErasureSet } from './sensitiveCommandPayload';
import { propagateCancelledDeviceCommands } from './commandCancelPropagation';
import { endWaitingRowsOfDevice } from './softwareDeploymentDeviceExit';
import { queueDeviceUninstall } from './deviceUninstallDrain';
import { requestDeviceGroupReevaluationAfterCommit } from '../jobs/deviceGroupJobs';
import { assertNoUnresolvedIsolation } from './networkIsolation/lifecycle';
import { auditEndedAdmissions, deleteDeviceAdmissions } from './deviceGroupAdmissionEnd';

export type DeviceDecommissionTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function decommissionDeviceInTransaction(
  tx: DeviceDecommissionTx,
  input: { deviceId: string; queueUninstall: boolean; actorUserId: string | null },
): Promise<{ updated: typeof devices.$inferSelect | undefined; uninstallQueued: boolean }> {
  const { deviceId } = input;
  // The device first, with the lock that also holds off new work for it: queueing
  // a command takes a key share of this row.
  await tx.execute(sql`SELECT id FROM devices WHERE id = ${deviceId} FOR UPDATE`);
  await assertNoUnresolvedIsolation(tx, { deviceId }, 'decommission');
  // Then its software deployment rows by id, before any command
  // (softwareInstallRowLock.ts). A row that waits for its maintenance window has
  // no command and ends here; a queued install ends with its command below.
  await endWaitingRowsOfDevice(tx, { deviceId, reason: 'decommissioned' });
  // A decommissioned device no longer is what a person admitted (#13824).
  // Before the status write, whose trigger would otherwise end the rows
  // without an audit row; audited after this function's last write.
  const endedAdmissions = await deleteDeviceAdmissions(tx, deviceId);
  const [updated] = await tx
    // own-device-row-allowlisted: decommission-device
    .update(devices)
    .set({
      status: 'decommissioned',
      // #2787 item 4 — the window the `device_lifecycle` retention policy
      // measures ("purge removed devices after N days") starts HERE.
      // `updatedAt` cannot serve: every unrelated write to the row
      // afterwards would push the purge date out. Cleared again on Restore.
      decommissionedAt: new Date(),
      updatedAt: new Date()
    })
    .where(eq(devices.id, deviceId))
    .returning();

  // #5128 — cancel this device's ordinary queued work in the SAME
  // transaction as the status write. `self_uninstall` and `release_containment`
  // are EXCLUDED: teardown must survive decommission and deliver when the
  // machine next checks in, including a resolved episode's unconfirmed release.
  // `queueDeviceUninstall` below may be about to write an uninstall row.
  // Claim-time eligibility refuses to deliver ordinary work to a
  // decommissioned device anyway; this is what stops those rows sitting
  // `pending` until their deadline.
  // Read id/type/payload BEFORE the erasing UPDATE: the propagation below
  // keys on `payload.executionId`, which `terminalPayloadErasureSet()` strips.
  const cancelledOnDecommission = await tx
    .select({
      id: deviceCommands.id,
      type: deviceCommands.type,
      payload: deviceCommands.payload,
    })
    .from(deviceCommands)
    .where(
      and(
        eq(deviceCommands.deviceId, deviceId),
        eq(deviceCommands.status, 'pending'),
        ne(deviceCommands.type, 'self_uninstall'),
        ne(deviceCommands.type, 'release_containment'),
      ),
    );

  const decommissionCancelledAt = new Date();
  const cancelledIds = new Set((await tx
    .update(deviceCommands)
    .set({
      status: 'cancelled',
      completedAt: decommissionCancelledAt,
      result: {
        status: 'cancelled',
        reason: 'device_decommissioned',
        cancelledBy: 'device_decommission',
      },
      ...terminalPayloadErasureSet(),
    })
    .where(
      and(
        eq(deviceCommands.deviceId, deviceId),
        eq(deviceCommands.status, 'pending'),
        ne(deviceCommands.type, 'self_uninstall'),
        ne(deviceCommands.type, 'release_containment'),
      ),
    )
    .returning({ id: deviceCommands.id })).map((row) => row.id));

  // Terminalise the OWNING records in the same transaction — otherwise a
  // cancelled command strands its script_executions / deployment_results
  // row `pending` forever (the command reaper only scans pending/sent
  // COMMANDS, and this one is already terminal).
  // Only what the UPDATE changed: a command that a claim took after the read is
  // with the agent, so its owning record is not "cancelled before delivery". It
  // ends by the agent's answer or by the reaper.
  await propagateCancelledDeviceCommands(
    cancelledOnDecommission.filter((row) => cancelledIds.has(row.id)).map((row) => ({
      id: row.id,
      type: row.type,
      payload: row.payload as Record<string, unknown> | null,
    })),
    decommissionCancelledAt,
    tx,
  );

  let uninstallQueued = false;
  if (input.queueUninstall) {
    const queueResult = await queueDeviceUninstall(tx, deviceId, input.actorUserId);
    uninstallQueued = queueResult.queued || queueResult.mergedIntoExisting;
  }

  // #9933 — dynamic groups leave out removed devices, but nothing re-evaluates
  // a group just because one of its members changed status. Enqueue (after the
  // OUTERMOST transaction commits, dropped on rollback) a re-evaluation of every
  // dynamic group in the device's org so its non-pinned rows drop now, not the
  // next time someone edits the group. Restore does the same in reverse
  // (deviceLifecycle.ts restoreRemovedDevice).
  if (updated) {
    requestDeviceGroupReevaluationAfterCommit({
      deviceId,
      orgId: updated.orgId,
      eventType: 'device.created',
      reason: 'device_decommissioned',
    });
  }

  auditEndedAdmissions(endedAdmissions, 'device_decommissioned');
  return { updated, uninstallQueued };
}
