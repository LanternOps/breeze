import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../../stores/auth';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { asList } from '@/lib/asList';

/** How many devices, and how many groups, one SLA rule names. */
export const NAMED_TARGETS = 3;

type Scope = { targetDevices?: string[] | null; targetGroups?: string[] | null };

/**
 * The names of the first devices and groups of each rule; its answer holds ids
 * only. An id that could not be named (a failed read, a device out of the
 * person's reach) is not in the maps: the page counts it.
 */
export function useSlaTargetNames(configs: readonly Scope[]): { devices: ReadonlyMap<string, string>; groups: ReadonlyMap<string, string> } {
  const includeIds = configs.flatMap((config) => (config.targetDevices ?? []).slice(0, NAMED_TARGETS));
  const { options } = useDeviceOptions({ includeIds, limit: 1, enabled: includeIds.length > 0 });
  const devices = new Map(options.map((device) => [device.id, device.displayName?.trim() || device.hostname]));

  const [groups, setGroups] = useState<ReadonlyMap<string, string>>(new Map());
  const withGroups = configs.some((config) => config.targetGroups?.length);
  useEffect(() => {
    if (!withGroups) return undefined;
    let current = true;
    void (async () => {
      try {
        const response = await fetchWithAuth('/device-groups');
        const list = response.ok ? asList<{ id: string; name: string }>(await response.json()) : [];
        if (current && Array.isArray(list)) setGroups(new Map(list.map((group) => [group.id, group.name])));
      } catch (err) {
        console.warn('[SLADashboard] The names of the device groups could not be read:', err);
      }
    })();
    return () => { current = false; };
  }, [withGroups, configs]);

  return { devices, groups };
}
