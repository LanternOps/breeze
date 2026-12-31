/**
 * Delivery checks for the commands of elevations on one device, which share an
 * account. Held, not cancelled: the command goes with a later heartbeat.
 *
 *  - `pam_cleanup_v2`: a repeat can wait in the device's queue for days, so
 *    whether it has to wait for another elevation (pamCleanupRules.ts) is asked
 *    again when it would go out.
 *  - `pam_apply_v2`: a cleanup that is on its way goes first. The agent takes
 *    commands side by side, so two in one answer have no order there, and a
 *    cleanup that comes second disables the account under the new elevation. A
 *    cleanup that itself waits holds nothing, and neither does one the device
 *    has had for longer than it works on it (pamLifecycleOperationTimeout).
 */
import { sql } from 'drizzle-orm';
import { db } from '../db';
import { registerTypeHold } from './commandClaimEligibility';
import { PAM_CLEANUP_JOINS, PAM_CLEANUP_WAITS } from './pamCleanupRules';

const CLEANUP_ANSWERS_WITHIN_MINUTES = 3;

registerTypeHold('pam_cleanup_v2', async (row) => {
  const result = await db.execute(sql`
    SELECT ${PAM_CLEANUP_WAITS} AS waits
    FROM pam_actuations a ${PAM_CLEANUP_JOINS}
    WHERE a.current_command_id = ${row.id}::uuid AND a.device_id = ${row.deviceId}::uuid AND a.desired_state = 'cleanup'
  `) as unknown as Array<{ waits: boolean }>;
  return result[0]?.waits ? 'held_other_elevation_open' : false;
});

registerTypeHold('pam_apply_v2', async (row) => {
  const result = await db.execute(sql`
    SELECT 1
    FROM pam_actuations a ${PAM_CLEANUP_JOINS}
    WHERE a.device_id = ${row.deviceId}::uuid AND a.desired_state = 'cleanup' AND a.observed_state <> 'cleaned'
      AND (
        (c.status = 'pending' AND (c.deliver_by IS NULL OR c.deliver_by > now()) AND ${PAM_CLEANUP_WAITS} IS NOT TRUE)
        OR (c.status = 'sent'
          AND (c.executed_at AT TIME ZONE 'UTC') > now() - ${CLEANUP_ANSWERS_WITHIN_MINUTES} * interval '1 minute')
      )
    LIMIT 1
  `) as unknown as unknown[];
  return result.length > 0 ? 'held_cleanup_first' : false;
});
