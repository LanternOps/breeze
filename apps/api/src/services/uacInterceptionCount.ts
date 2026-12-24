import { buildPamConfigUpdate, resolveOrgPamFallback } from '../routes/agents/helpers';
import type { PamSettings } from '../routes/agents/pamSettings';
import { loadDevicePolicySets, POLICY_SET_BATCH_SIZE } from './devicePolicySetBatch';

export interface UacInterceptionCount {
  /** Windows devices asked; no other system has UAC. */
  windowsDevices: number;
  /** Of those, the ones the resolver answers "on" for. */
  enabledDevices: number;
}

/**
 * How many Windows devices have UAC interception on, by the resolver that
 * tells the agent: configuration policy first, then the organization's own PAM
 * setting. The policies are read once for each batch of devices. Runs in the
 * caller's context.
 */
export async function countUacInterception(
  orgId: string,
  devices: ReadonlyArray<{ id: string; osType: string | null }>,
): Promise<UacInterceptionCount> {
  const ids = devices.filter((device) => device.osType === 'windows').map((device) => device.id);
  let orgFallback: Promise<PamSettings> | undefined;
  const loadOrgPamFallback = () => (orgFallback ??= resolveOrgPamFallback(orgId));
  let enabledDevices = 0;
  for (let i = 0; i < ids.length; i += POLICY_SET_BATCH_SIZE) {
    for (const [deviceId, policySet] of await loadDevicePolicySets(ids.slice(i, i + POLICY_SET_BATCH_SIZE), ['pam'])) {
      const settings = await buildPamConfigUpdate(deviceId, { policySet, orgId, loadOrgPamFallback, skipCacheWrite: true });
      if (settings.uacInterceptionEnabled) enabledDevices += 1;
    }
  }
  return { windowsDevices: ids.length, enabledDevices };
}
