import type { Device, DeviceStatus } from '../../services/api';

/** The web's words (`statuses.full` in its devices.json). */
const WORDS: Record<DeviceStatus, string> = {
  online: 'Online',
  offline: 'Offline',
  maintenance: 'Maintenance',
  decommissioned: 'Removed',
  quarantined: 'Quarantined',
  updating: 'Updating',
  pending: 'Pending',
  unknown: 'Unknown',
};

export function deviceStatusWord(status: DeviceStatus): string {
  return WORDS[status];
}

export type DeviceStatusTone = 'good' | 'attention' | 'down' | 'none';

export function deviceStatusTone(status: DeviceStatus): DeviceStatusTone {
  if (status === 'online') return 'good';
  if (status === 'offline') return 'down';
  return status === 'decommissioned' || status === 'unknown' ? 'none' : 'attention';
}

/** After this long without a sign of life the server calls a device offline. */
const OFFLINE_AFTER_MS = 5 * 60 * 1000;

/**
 * Whether the device is connected, by the web's rule (its `deviceConnection.ts`):
 * maintenance writes its own status over the connection until the next
 * heartbeat, and until then the time it was last seen decides.
 */
export function connectionStatus(
  device: Pick<Device, 'status' | 'lastSeen'>,
  now: number = Date.now()
): DeviceStatus {
  if (device.status !== 'maintenance') return device.status;
  const seen = device.lastSeen ? new Date(device.lastSeen).getTime() : NaN;
  return now - seen <= OFFLINE_AFTER_MS ? 'online' : 'offline';
}

/**
 * The sentence about maintenance, for beside the connection, or null. A
 * heartbeat writes `online` all through the window, so the window's end decides.
 */
export function maintenanceText(
  device: Pick<Device, 'status' | 'maintenanceUntil'>,
  now: number = Date.now()
): string | null {
  // As on the web: what these say matters more than the maintenance.
  if (device.status === 'decommissioned' || device.status === 'quarantined') return null;
  const until = device.maintenanceUntil ? new Date(device.maintenanceUntil).getTime() : NaN;
  if (until > now) return `In maintenance until ${new Date(until).toLocaleString()}.`;
  return device.status === 'maintenance' ? 'In maintenance.' : null;
}

/**
 * Which actions the device page offers. Shut down follows the web: only for a
 * device that is connected, so that it does not go off when it comes back hours
 * later. Without a known status nothing is offered.
 */
export function deviceActionsFor(
  device: Pick<Device, 'status' | 'lastSeen' | 'wakeAvailability'>,
  now: number = Date.now()
): { reboot: boolean; shutdown: boolean; wake: boolean } {
  const { status } = device;
  const reachable = status !== 'offline' && status !== 'decommissioned' && status !== 'unknown';
  return {
    reboot: reachable,
    shutdown: connectionStatus(device, now) === 'online',
    wake:
      status !== 'online'
      && status !== 'decommissioned'
      && status !== 'unknown'
      && device.wakeAvailability?.show !== false,
  };
}
