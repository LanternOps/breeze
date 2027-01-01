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

/**
 * Which actions the device page offers in a status. Shut down follows the web:
 * only for a device that is connected, so that it never waits for one that is
 * not. Without a known status nothing is offered.
 */
export function deviceActionsFor(
  device: Pick<Device, 'status' | 'wakeAvailability'>
): { reboot: boolean; shutdown: boolean; wake: boolean } {
  const { status } = device;
  const reachable = status !== 'offline' && status !== 'decommissioned' && status !== 'unknown';
  return {
    reboot: reachable,
    shutdown: reachable && status !== 'quarantined' && status !== 'pending',
    wake:
      status !== 'online'
      && status !== 'decommissioned'
      && status !== 'unknown'
      && device.wakeAvailability?.show !== false,
  };
}
