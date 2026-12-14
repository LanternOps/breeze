/**
 * The install incarnation of each device an automation run is created for.
 *
 * `automation_runs.target_device_incarnations` is parallel to
 * `target_device_ids`. The executor sends nothing to a device whose current
 * install incarnation differs from the one recorded here
 * (automationRuntime.ts, reinstalledSinceRunSql). Every writer of a run row
 * with a target list records both in the same statement.
 */
import { sql } from 'drizzle-orm';
import { sqlUuidArray } from '../db/sqlValues';

/**
 * The value for `target_device_incarnations`: the current
 * `devices.install_incarnation` of each id, in the order given, read by the
 * statement that writes the run row. A device the writing context cannot read
 * (or that no longer exists) records NULL. NULL for an empty list.
 */
export function targetDeviceIncarnationsSql(deviceIds: readonly string[]) {
  if (deviceIds.length === 0) return sql<number[] | null>`NULL::integer[]`;
  return sql<number[] | null>`(
    SELECT array_agg(d.install_incarnation ORDER BY t.ord)
      FROM unnest(${sqlUuidArray(deviceIds)}) WITH ORDINALITY AS t(id, ord)
      LEFT JOIN devices d ON d.id = t.id
  )`;
}
