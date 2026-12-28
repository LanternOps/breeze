import { eq } from 'drizzle-orm';
import { db } from '../db';
import { devices } from '../db/schema';
import { CommandTypes } from './commandTypes';

/**
 * Takes the device row's key lock before an `apply_audit_policy_baseline` success is written to its command
 * row (#14401). Both transports call it first in the transaction that records the result.
 *
 * That transaction goes on to insert the next collection, and every insert into `device_commands` locks the
 * device row (`breeze_stamp_device_command_incarnation`, FOR KEY SHARE). A move to another organization locks
 * the device row first and then cancels the pending commands, the applied one among them while it is still
 * `pending`. Command row first here would let the two wait for each other.
 *
 * Other results keep their order: they take no lock here. A device that has left the organization is not
 * visible and not locked; the collection is then refused by the queue.
 */
export async function lockDeviceForAuditApplyResult(
  command: { type: string; deviceId: string },
  resultStatus: string,
): Promise<void> {
  if (command.type !== CommandTypes.APPLY_AUDIT_POLICY_BASELINE || resultStatus !== 'completed') return;
  await db.select({ id: devices.id }).from(devices).where(eq(devices.id, command.deviceId)).for('key share');
}
