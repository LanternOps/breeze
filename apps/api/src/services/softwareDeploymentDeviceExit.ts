/**
 * The software deployment rows of a device that leaves its organization, is
 * decommissioned, is deleted, or gets a new install of the agent.
 *
 * These paths take their locks in the order of every other path: device, result
 * rows by id, commands (softwareInstallRowLock.ts). So each of them calls one of
 * these functions after it locked the device and before it touches a command.
 */
import { and, eq, inArray } from 'drizzle-orm';
import type { db } from '../db';
import { deploymentResults } from '../db/schema';
import { lockInstallRowsWhere, type InstallRow } from './softwareInstallRowLock';

type RowLocker = Pick<typeof db, 'select'>;

/** What a person reads on a row that was waiting for its maintenance window. */
export const ENDED_BECAUSE = {
  moved_org: 'The device moved to another organization. The software was not installed.',
  decommissioned: 'The device was decommissioned. The software was not installed.',
} as const;

/** Locks every pending row of the device by id, then ends the waiting ones. Call after the device lock, before any command. */
export async function endWaitingRowsOfDevice(
  tx: RowLocker & Pick<typeof db, 'update'>,
  input: { deviceId: string; reason: keyof typeof ENDED_BECAUSE },
): Promise<number> {
  // A row with a command is not waiting. It ends with its command, in the caller.
  const waiting = (await lockPendingRowsOfDevice(tx, input.deviceId)).filter((row) => row.windowNextCheckAt !== null);
  if (waiting.length === 0) return 0;
  await tx
    .update(deploymentResults)
    .set({ status: 'cancelled', errorMessage: ENDED_BECAUSE[input.reason], windowNextCheckAt: null, completedAt: new Date() })
    .where(inArray(deploymentResults.id, waiting.map((row) => row.id)));
  return waiting.length;
}

/** The same locks without an end. */
export function lockPendingRowsOfDevice(tx: RowLocker, deviceId: string): Promise<InstallRow[]> {
  return lockInstallRowsWhere(tx, and(eq(deploymentResults.deviceId, deviceId), eq(deploymentResults.status, 'pending')));
}

/** The same for several devices, for a transaction that goes on with one after the other: one statement, by id over all of them. */
export function lockPendingRowsOfDevices(tx: RowLocker, deviceIds: string[]): Promise<InstallRow[]> {
  return lockInstallRowsWhere(tx, and(inArray(deploymentResults.deviceId, deviceIds), eq(deploymentResults.status, 'pending')));
}

/**
 * Every row of the device, also the ended ones: for the deletion, which removes
 * them all. A late answer to an ended install locks its row before its command
 * like any other answer.
 */
export function lockRowsOfDevice(tx: RowLocker, deviceId: string): Promise<InstallRow[]> {
  return lockInstallRowsWhere(tx, eq(deploymentResults.deviceId, deviceId));
}
