import { waitsForCheckIn } from './bulkActionGating';
import { connectionStatus } from './deviceConnection';
import type { Device } from './deviceTypes';

type Connection = Pick<Device, 'status' | 'lastSeen'>;

/** Whether a reboot sent now is queued until the device checks in again (#14905). */
export const rebootWaits = (device: Connection): boolean => waitsForCheckIn(connectionStatus(device));

/** Which `deviceActions.confirm.*` question a reboot asks, on every surface, for the device as it is now. */
export const rebootQuestionKey = (device: Connection): 'reboot' | 'rebootQueued' =>
  rebootWaits(device) ? 'rebootQueued' : 'reboot';
