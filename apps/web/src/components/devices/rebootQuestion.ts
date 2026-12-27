import { waitsForCheckIn } from './bulkActionGating';
import { connectionStatus } from './deviceConnection';
import type { Device } from './deviceTypes';

/**
 * When a reboot sent now runs (#14905):
 * - `now`: the server hands it over at once.
 * - `next-check-in`: a connected device in maintenance. The server queues what
 *   it gets until the device has reported again.
 * - `waits`: until the device checks in again.
 * - `waits-for-approval`: a quarantined device's check-ins are refused.
 * - `refused`: a removed device.
 */
export type RebootTiming = 'now' | 'next-check-in' | 'waits' | 'waits-for-approval' | 'refused';

export function rebootTiming(device: Pick<Device, 'status' | 'lastSeen'>): RebootTiming {
  if (device.status === 'quarantined') return 'waits-for-approval';
  const connection = connectionStatus(device);
  if (connection === 'online') return device.status === 'maintenance' ? 'next-check-in' : 'now';
  return waitsForCheckIn(connection) ? 'waits' : 'refused';
}

/** The `deviceActions.confirm.*` question a reboot of one device asks, on every surface. */
export const REBOOT_QUESTION: Record<RebootTiming, string> = {
  now: 'reboot',
  'next-check-in': 'rebootNextCheckIn',
  waits: 'rebootQueued',
  'waits-for-approval': 'rebootQuarantined',
  refused: 'reboot',
};
