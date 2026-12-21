/**
 * Cancels a software policy's automatic uninstalls of some titles that no
 * agent has claimed yet (#8959 W4a). Used when a person ends a decision to
 * remove: Stop removing (the rule's autoRemove flag is cleared) and Clear (the
 * rule goes). Nothing is reinstalled.
 *
 * Only automatic, policy-sourced commands are cancelled: `source =
 * 'software_policy'` and no requester. A person's removal run, a one-device
 * uninstall and a verified manual remediation each carry their requester and
 * are left alone. The command payload carries no vendor, so every uninstall of
 * the name queued by that policy is cancelled. The cancel propagation settles
 * each command's compliance row, so the next pass may decide again.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db';
import { deviceCommands, devices } from '../db/schema';
import { cancelDeviceCommands } from './commandCancelPropagation';
import { CommandTypes } from './commandQueue';

export async function cancelAutomaticPolicyUninstalls(params: {
  orgId: string;
  policyId: string;
  names: readonly string[];
  reason: string;
}): Promise<number> {
  const names = Array.from(new Set(params.names.map((name) => name.trim().toLowerCase()).filter(Boolean)));
  if (names.length === 0) return 0;
  const cancelled = await cancelDeviceCommands({
    where: and(
      eq(deviceCommands.type, CommandTypes.SOFTWARE_UNINSTALL),
      eq(deviceCommands.status, 'pending'),
      isNull(deviceCommands.createdBy),
      sql`${deviceCommands.payload} ->> 'source' = 'software_policy'`,
      sql`${deviceCommands.payload} ->> 'policyId' = ${params.policyId}`,
      sql`lower(${deviceCommands.payload} ->> 'name') IN (${sql.join(names.map((name) => sql`${name}`), sql`, `)})`,
      inArray(deviceCommands.deviceId, db.select({ id: devices.id }).from(devices).where(eq(devices.orgId, params.orgId))),
    )!,
    result: { status: 'cancelled', error: params.reason },
  });
  return cancelled.length;
}
