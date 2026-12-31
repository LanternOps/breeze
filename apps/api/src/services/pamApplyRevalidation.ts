/**
 * Delivery check for `pam_apply_v2` (both transports, through
 * commandDispatch.ts): the elevation must still be wanted, at the generation
 * the command was built for, inside its own window. Asked at delivery, because
 * a command can wait for its device.
 *
 * `clock_timestamp()`, not `now()`: the claim's transaction may have started
 * before the window closed. Read on the claim's own connection, in the agent's
 * org scope: an actuation of another organization is not visible, which cancels.
 */
import { sql } from 'drizzle-orm';
import { registerCommandRevalidation } from './commandClaimEligibility';

registerCommandRevalidation('pam_apply_v2', async (reader, row) => {
  const result = await reader.execute(sql`
    SELECT desired_state = 'active' AS wanted,
           COALESCE(expires_at > clock_timestamp(), false) AS open
    FROM pam_actuations
    WHERE current_command_id = ${row.id}::uuid
      AND device_id = ${row.deviceId}::uuid
      AND id::text = ${String((row.payload as { actuationId?: unknown } | null)?.actuationId ?? '')}
  `) as unknown as Array<{ wanted: boolean; open: boolean }>;
  const actuation = result[0];
  // `current_command_id` moves on with every generation, so a row found here
  // is the generation this command was built for.
  if (!actuation?.wanted) return 'scope_changed';
  return actuation.open ? null : 'expired';
});
