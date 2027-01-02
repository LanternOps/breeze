/**
 * {@link resolveMonitorsForDevice} for many devices (#14572): three statements
 * per 500 devices (hierarchies, candidate assignments, attachments) instead of
 * about six per device, for the script-monitor tick.
 *
 * Not a second algorithm: every device goes through the per-device resolver,
 * which is given its own policy set and the attachments read for the batch.
 * What still costs statements per device is deciding whether the device
 * executes in a group that brings it a monitor that acts, and that is asked
 * only for devices such a group assignment reaches, once each.
 *
 * Nothing is kept: call it once per tick and drop the result with the tick.
 */
import { db } from '../../db';
import { loadDevicePolicySets, POLICY_SET_BATCH_SIZE } from '../devicePolicySetBatch';
import { readMonitorAttachments, resolveMonitorsForDevice, type MonitorResolution } from './monitorResolver';

/** Every requested device has an entry; one that is gone is `device_missing`, as the per-device resolver reports it. */
export async function resolveMonitorsForDevices(deviceIds: readonly string[]): Promise<Map<string, MonitorResolution>> {
  const resolutions = new Map<string, MonitorResolution>();
  const unique = [...new Set(deviceIds)];
  for (let i = 0; i < unique.length; i += POLICY_SET_BATCH_SIZE) {
    const chunk = unique.slice(i, i + POLICY_SET_BATCH_SIZE);
    const sets = await loadDevicePolicySets(chunk, ['monitors']);
    const attachments = await readMonitorAttachments(sets.values());
    for (const deviceId of chunk) {
      const policySet = sets.get(deviceId);
      resolutions.set(deviceId, policySet
        ? await resolveMonitorsForDevice(deviceId, db, { policySet }, { attachments })
        : { kind: 'device_missing' });
    }
  }
  return resolutions;
}
