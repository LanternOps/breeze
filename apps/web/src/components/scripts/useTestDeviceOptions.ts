import { useMemo } from 'react';
import type { DeviceOption } from '@breeze/shared';
import { useDeviceOptions, type DeviceOptionsState, type UseDeviceOptionsResult } from '../../hooks/useDeviceOptions';

const PAGE = 50;
/** The state of two lists read as one: the one that holds the person up is said. */
const BY_WEIGHT: DeviceOptionsState[] = ['error', 'loading', 'stale', 'truncated', 'ready', 'empty'];
const nameOf = (device: DeviceOption) => (device.displayName?.trim() || device.hostname).toLowerCase();

/**
 * The devices a script can be tested on. The endpoint takes one system or none,
 * so a script of two reads two lists: dropping the third system here would leave
 * whole pages empty. Within each page read, devices that are online come first;
 * rows of a later page go below, so nothing moves under the pointer.
 */
export function useTestDeviceOptions({ search, osTypes, includeIds, enabled }: {
  search: string; osTypes: string[]; includeIds: string[]; enabled: boolean;
}): UseDeviceOptionsResult {
  const two = osTypes.length === 2;
  const shared = { search, includeIds, limit: PAGE };
  const first = useDeviceOptions({ ...shared, osType: osTypes.length <= 2 ? osTypes[0] : undefined, enabled });
  const second = useDeviceOptions({ ...shared, osType: osTypes[1], enabled: enabled && two });

  return useMemo(() => {
    const lists = two ? [first, second] : [first];
    const rows = new Map<string, { device: DeviceOption; page: number }>();
    for (const list of lists) {
      list.options.forEach((device, index) => {
        const page = Math.floor(index / PAGE);
        // The chosen device is in both lists, whatever its system.
        if (page < (rows.get(device.id)?.page ?? Infinity)) rows.set(device.id, { device, page });
      });
    }
    const options = [...rows.values()]
      .sort((a, b) => a.page - b.page
        || Number(b.device.status === 'online') - Number(a.device.status === 'online')
        || (nameOf(a.device) < nameOf(b.device) ? -1 : nameOf(a.device) > nameOf(b.device) ? 1 : 0))
      .map((row) => row.device);
    const pages = lists.flatMap((list) => list.page ?? []);
    return {
      options,
      page: pages.length === 0 ? null : {
        ...pages[0]!,
        nextCursor: pages.find((page) => page.nextCursor)?.nextCursor ?? null,
        returned: options.length,
        total: pages.reduce((sum, page) => sum + page.total, 0),
        hasMore: pages.some((page) => page.hasMore),
      },
      state: BY_WEIGHT.find((state) => lists.some((list) => list.state === state)) ?? 'loading',
      error: lists.find((list) => list.error)?.error ?? null,
      canSubmit: lists.every((list) => list.canSubmit),
      loadMore: async () => { await Promise.all(lists.map((list) => list.loadMore())); },
      retry: () => lists.filter((list) => list.state === 'error').forEach((list) => list.retry()),
    };
  }, [first, second, two]);
}
