/**
 * Automatic uninstalls of a title (#14796): the ones a software policy queued
 * by itself (keep removing, or the policy's automatic uninstall), which belong
 * to no removal run. Read at request time for the titles row's status line
 * (`summary.ts`) and the drawer's Removal column
 * (`deviceListQuery/projections/softwareRemoval.ts`); nothing is stored.
 *
 * - `queued`, `running`: an open `software_uninstall` command (`pending`,
 *   `sent`) with `source: 'software_policy'` and no requester. A verified
 *   manual remediation carries its requester and is a person's, as in
 *   `softwarePolicyUninstallCancel.ts`.
 * - `waiting` (#14841): a pending one that a maintenance window holds. The claim
 *   path decides that per device (`heldAutomaticUninstalls`), so it is read
 *   beforehand and passed in as `HeldDevices`; a device left out of that read
 *   (its limits are the reader's) shows as `queued`.
 * - `failed`: the device's compliance row is `failed` or `gave_up` and holds an
 *   error for the title from such a command in the last
 *   SOFTWARE_REMOVAL_RECENT_FAILURE_HOURS. A cancelled one is not a failure.
 *   The row is read rather than the finished commands because
 *   `device_commands` has no index that finds those by device. The row is one
 *   per device and policy, and a later success of another of the policy's
 *   titles clears its errors, so such a failure stops showing until the next
 *   compliance pass queues the title again.
 *
 * `device_commands` has no RLS and the command carries no vendor, so both
 * readers join the device under the caller's own scope. A command queued while
 * the device was in another organization is left out.
 */
import { sql, type SQL } from 'drizzle-orm';
import { deviceCommands, softwareComplianceStatus } from '../../db/schema';
import type { TypeHoldRow } from '../commandClaimEligibility';
import { heldAutomaticUninstalls } from '../softwareUninstallClaimHold';

/** Failed, expired or still present within this window count as recent failures. */
export const SOFTWARE_REMOVAL_RECENT_FAILURE_HOURS = 24;

/** Devices whose pending automatic uninstalls a maintenance window holds → when it ends (ISO 8601), or null. */
export type HeldDevices = Readonly<Record<string, string | null>>;

/** How many devices one display asks the maintenance window of. */
export const HELD_DISPLAY_MAX_DEVICES = 500;

const heldEntry = (deviceId: SQL, held: HeldDevices): SQL => sql`(${JSON.stringify(held)}::jsonb -> ${deviceId}::text)`;
export const isHeldDevice = (deviceId: SQL, held: HeldDevices): SQL =>
  Object.keys(held).length === 0 ? sql`false` : sql`${heldEntry(deviceId, held)} IS NOT NULL`;
/** The window's end as text; NULL for a device that is not held. */
export const heldUntil = (deviceId: SQL, held: HeldDevices): SQL =>
  Object.keys(held).length === 0 ? sql`NULL::text` : sql`(${heldEntry(deviceId, held)} #>> '{}')`;

/** The held devices among these pending commands, within a display's limits. */
export async function readHeldDevices(rows: readonly TypeHoldRow[], budgetMs: number): Promise<HeldDevices> {
  const held = await heldAutomaticUninstalls(rows, { maxDevices: HELD_DISPLAY_MAX_DEVICES, budgetMs });
  const devices: Record<string, string | null> = {};
  for (const row of rows) {
    const hold = held.get(row.id);
    if (hold) devices[row.deviceId] = hold.endsAt?.toISOString() ?? null;
  }
  return devices;
}

const isAutomatic = (c: SQL): SQL =>
  sql`${c}.type = 'software_uninstall' AND ${c}.created_by IS NULL AND ${c}.payload ->> 'source' = 'software_policy'`;

/** The open automatic uninstall commands: alias `c`, joined to nothing. */
export const openAutomaticUninstalls = (): SQL => sql`${deviceCommands} c`;
/** Conditions on `c`; `deviceOrgId` is the device's current organization. */
export const isOpenAutomaticUninstall = (deviceOrgId: SQL): SQL =>
  sql`c.status IN ('pending', 'sent') AND ${isAutomatic(sql`c`)}
      AND (c.submitted_org_id IS NULL OR c.submitted_org_id = ${deviceOrgId})`;
export const openAutomaticName: SQL = sql`lower(btrim(c.payload ->> 'name'))`;

/** Compliance rows (`s`) with their recorded uninstall errors (`e`) and the command of each (`f`). */
export const failedAutomaticUninstalls = (): SQL => sql`${softwareComplianceStatus} s
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(s.remediation_errors) = 'array' THEN s.remediation_errors ELSE '[]'::jsonb END
      ) AS e
      JOIN ${deviceCommands} f ON f.id = (e ->> 'commandId')::uuid`;
export const isFailedAutomaticUninstall = (deviceOrgId: SQL): SQL =>
  sql`s.remediation_status IN ('failed', 'gave_up')
      AND e ->> 'status' IS DISTINCT FROM 'cancelled'
      AND (e ->> 'failedAt')::timestamptz > now() - make_interval(hours => ${SOFTWARE_REMOVAL_RECENT_FAILURE_HOURS})
      AND ${isAutomatic(sql`f`)}
      AND (f.submitted_org_id IS NULL OR f.submitted_org_id = ${deviceOrgId})`;
export const failedAutomaticName: SQL = sql`lower(btrim(e ->> 'softwareName'))`;

/**
 * One scalar per device: `running`, `waiting`, `queued`, `failed` or NULL for the title
 * `name`. `deviceId` and `deviceOrgId` are columns of the outer statement.
 */
export function automaticUninstallState(deviceId: SQL, deviceOrgId: SQL, name: string, held: HeldDevices = {}): SQL {
  const title = sql`lower(btrim(${name}::text))`;
  return sql`coalesce(
      (SELECT CASE WHEN bool_or(c.status = 'sent') THEN 'running' WHEN count(*) > 0 THEN CASE WHEN ${isHeldDevice(deviceId, held)} THEN 'waiting' ELSE 'queued' END END
         FROM ${openAutomaticUninstalls()}
        WHERE c.device_id = ${deviceId} AND ${isOpenAutomaticUninstall(deviceOrgId)} AND ${openAutomaticName} = ${title}),
      (SELECT 'failed'
         FROM ${failedAutomaticUninstalls()}
        WHERE s.device_id = ${deviceId} AND ${isFailedAutomaticUninstall(deviceOrgId)} AND ${failedAutomaticName} = ${title}
        LIMIT 1))`;
}
