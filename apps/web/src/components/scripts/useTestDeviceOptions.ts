import { useMemo, useRef } from 'react';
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
 *
 * `chosenId` is a device to hold whatever the search and its system are; `chosenGone`
 * says that the server does not know it any more. Beside two lists it is read apart:
 * asked for in both, it would make the one without it start again, and the rows would
 * be inactive under the keyboard. That read never counts for the state of the list.
 */
export function useTestDeviceOptions({ search, osTypes, chosenId, enabled }: {
  search: string; osTypes: string[]; chosenId: string; enabled: boolean;
}): UseDeviceOptionsResult & { chosenGone: boolean } {
  const two = osTypes.length === 2;
  const includeIds = chosenId ? [chosenId] : [];
  const shared = { search, includeIds: two ? [] : includeIds, limit: PAGE };
  const first = useDeviceOptions({ ...shared, osType: osTypes.length <= 2 ? osTypes[0] : undefined, enabled });
  const second = useDeviceOptions({ ...shared, osType: osTypes[1], enabled: enabled && two });
  const apart = useDeviceOptions({ includeIds: two ? includeIds : [], limit: 1, enabled: enabled && two && !!chosenId });
  // Rows that only the read apart gave: they stay until the list is another one, also when the choice moves on.
  const held = useRef({ list: '', rows: new Map<string, DeviceOption>() });
  const listKey = [...osTypes, search].join('\u0000');

  return useMemo(() => {
    const lists = two ? [first, second] : [first];
    const rows = new Map<string, { device: DeviceOption; page: number }>();
    for (const list of lists) {
      list.options.forEach((device, index) => {
        const page = Math.floor(index / PAGE);
        if (page < (rows.get(device.id)?.page ?? Infinity)) rows.set(device.id, { device, page });
      });
    }
    const chosenGone = two
      ? !!chosenId && apart.state === 'truncated'
      : first.state === 'truncated' || first.state === 'empty';
    if (two) {
      if (held.current.list !== listKey) held.current = { list: listKey, rows: new Map() };
      const extra = held.current.rows;
      // A limit of 1 also brings the first row of the whole list: only the one asked for counts.
      const chosen = apart.options.find((device) => device.id === chosenId);
      if (chosen && (extra.has(chosenId) || !rows.has(chosenId))) extra.set(chosenId, chosen);
      if (chosenGone) extra.delete(chosenId);
      // On the first page also once its own page is read: it must not move then.
      for (const [id, device] of extra) rows.set(id, { device, page: 0 });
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
      chosenGone,
      retry: () => [...lists, ...(two ? [apart] : [])].filter((list) => list.state === 'error').forEach((list) => list.retry()),
    };
  }, [first, second, apart, two, chosenId, listKey]);
}
