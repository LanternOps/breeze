/**
 * When a device is in maintenance, and the status the Devices list shows for
 * it, in SQL over the device's own row. The one server-side home of the rule;
 * the browser and the CSV's cells use the same two rules from `@breeze/shared`
 * (`isInMaintenance`, `shownDeviceStatus`).
 *
 * `devices.status` is written `online` by each heartbeat, so the running lease
 * (`devices.maintenance_until`) says it as well.
 *
 * For the device list and the device counts. Stored rules (dynamic groups,
 * deployments, flows, ...) read the column itself through `filterEngine.ts`,
 * so no group's members change when a technician starts maintenance.
 *
 * No bind parameters: a caller may SELECT and GROUP BY the same expression.
 */
import { sql, type SQL } from 'drizzle-orm';
import { devices } from '../db/schema';

/** Status `maintenance`, or a lease that still runs; never NULL. */
export const deviceInMaintenanceSql = (): SQL<boolean> =>
  sql<boolean>`(${devices.status} = 'maintenance' OR coalesce(${devices.maintenanceUntil} > now(), false))`;

/** `maintenance` while the lease runs, except for a removed or quarantined device; else the status column, as text. */
export const shownDeviceStatusSql = (): SQL<string> =>
  sql<string>`(CASE WHEN ${devices.status} NOT IN ('decommissioned', 'quarantined') AND ${devices.maintenanceUntil} > now() THEN 'maintenance' ELSE ${devices.status}::text END)`;
