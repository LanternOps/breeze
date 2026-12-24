/**
 * When a device is in maintenance, and the status a device list shows for it.
 *
 * `devices.status` alone does not say it: every heartbeat writes `online`
 * (deliberately), so a device a technician put into maintenance reads online
 * again within seconds. The running lease, `maintenanceUntil`, is what stays.
 *
 * The API's SQL for the same two rules is `services/deviceMaintenanceStatus.ts`.
 */
export interface MaintenanceState {
  status?: string;
  /** The end of the maintenance lease (ISO 8601); null or absent without one. */
  maintenanceUntil?: string | null;
}

/**
 * Status `maintenance`, or a lease that still runs. The two are OR-ed: a row
 * may still say `maintenance` after its lease ended, and then only End
 * maintenance clears it.
 */
export function isInMaintenance(device: MaintenanceState, now: number = Date.now()): boolean {
  if (device.status === 'maintenance') return true;
  if (device.maintenanceUntil == null) return false;
  const until = new Date(device.maintenanceUntil).getTime();
  return !Number.isNaN(until) && until > now;
}

/** Statuses a running lease never hides: what they say matters more than the maintenance. */
export const STATUSES_ABOVE_MAINTENANCE: readonly string[] = ['decommissioned', 'quarantined'];

/** The status a device list shows, filters, sorts and counts by. */
export function shownDeviceStatus<S extends string>(
  device: { status: S; maintenanceUntil?: string | null },
  now?: number,
): S | 'maintenance' {
  return !STATUSES_ABOVE_MAINTENANCE.includes(device.status) && isInMaintenance(device, now) ? 'maintenance' : device.status;
}
