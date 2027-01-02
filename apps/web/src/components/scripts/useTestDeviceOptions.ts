import { useMemo, useRef } from 'react';
import type { DeviceOption } from '@breeze/shared';
import type { UseDeviceOptionsResult } from '../../hooks/useDeviceOptions';
import { useScriptDeviceOptions } from './useScriptDeviceOptions';

const PAGE = 50;
const nameOf = (device: DeviceOption) => (device.displayName?.trim() || device.hostname).toLowerCase();

/**
 * The devices a script can be tested on. Within each page read, devices that are
 * online come first; rows of a later page go below, so nothing moves under the pointer.
 *
 * `chosenId` is a device to hold whatever the search and its system are; `chosenGone`
 * says that the server does not know it any more.
 */
export function useTestDeviceOptions({ search, osTypes, chosenId, enabled }: {
  search: string; osTypes: string[]; chosenId: string; enabled: boolean;
}): UseDeviceOptionsResult & { chosenGone: boolean } {
  const list = useScriptDeviceOptions({ search, osTypes, includeIds: chosenId ? [chosenId] : [], limit: PAGE, enabled });
  // The first page is longer when the chosen device comes with it from further down.
  const firstPage = useRef(PAGE);

  return useMemo(() => {
    if (list.page && list.page.returned === list.options.length) firstPage.current = Math.max(PAGE, list.options.length);
    const pageOf = (index: number) => (index < firstPage.current ? 0 : 1 + Math.floor((index - firstPage.current) / PAGE));
    const options = list.options
      .map((device, index) => ({ device, page: pageOf(index) }))
      .sort((a, b) => a.page - b.page
        || Number(b.device.status === 'online') - Number(a.device.status === 'online')
        || (nameOf(a.device) < nameOf(b.device) ? -1 : nameOf(a.device) > nameOf(b.device) ? 1 : 0))
      .map((row) => row.device);
    return { ...list, options, chosenGone: list.state === 'truncated' || list.state === 'empty' };
  }, [list]);
}
