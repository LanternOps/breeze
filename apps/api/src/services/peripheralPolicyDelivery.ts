import { runAfterDbContextCommit } from '../db';
import { schedulePeripheralPolicyDevices } from '../jobs/peripheralJobs';

/**
 * Asks for peripheral policy delivery once the caller's transaction has
 * committed. Queued before the commit, the worker can read the old policy row,
 * find nothing to send and leave the change to the periodic sweep (#15924).
 * A rolled-back change queues nothing. Never throws: the sweep converges a
 * device whose job could not be queued.
 */
export function schedulePeripheralPolicyDevicesAfterCommit(deviceIds: string[], reason: string): void {
  runAfterDbContextCommit(`peripheralPolicyDelivery.${reason}`, async () => {
    try {
      await schedulePeripheralPolicyDevices(deviceIds, reason);
    } catch (error) {
      console.error(
        `[peripheralPolicyDelivery] Failed to queue ${deviceIds.length} device(s) after ${reason}; `
          + 'the periodic sweep will converge:',
        error,
      );
    }
  });
}
