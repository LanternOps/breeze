// Links into the Devices list, in the new list's hash keys (C8, #13852 W3a4):
// `filters` (the same base64url JSON as the old `filtersV2`) and `class`;
// `orgId` stays the org switcher's. Built with the list's own writer, so a
// link and the list cannot drift. The list still reads the old keys.
import type { DeviceListClass, FilterConditionGroup } from '@breeze/shared';
import { writeHashKeys } from '../../../lib/hashParams';
import { EMPTY_LIST_HASH_STATE, writeListHash, type ListHashState } from '../../shared/list/useListHashState';
import { groupReference } from '../deviceGroupMenuData';

export interface DevicesListLink {
  /** Pins the org switcher (`orgId=`); callers validate it first. */
  orgId?: string | null;
  cls?: DeviceListClass | null;
  filter?: FilterConditionGroup | null;
  /** Further keys the Devices page reads, written after the list's (e.g. `admission`). */
  extra?: Record<string, string>;
}

/** `#…` for the Devices list, or '' when the link carries nothing. */
export function devicesListHash({ orgId, cls, filter, extra }: DevicesListLink): string {
  const withOrg = orgId ? writeHashKeys('', { orgId: [orgId] }, []) : '';
  const withList = writeListHash(withOrg, { ...EMPTY_LIST_HASH_STATE, cls: cls ?? null, filter: filter ?? null });
  if (!extra) return withList;
  const owned: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(extra)) owned[key] = [value];
  return writeHashKeys(withList, owned, []);
}

/** `/devices#…` in the new list's keys. */
export function devicesListHref(link: DevicesListLink): string {
  return `/devices${devicesListHash(link)}`;
}

/**
 * The list state that shows one group's devices: `groupId equals <id>`, the
 * reference the Devices page Groups menu recognises (so it shows the group as
 * chosen). Class `agent` is explicit.
 */
export function deviceGroupListState(groupId: string): ListHashState & { cls: DeviceListClass } {
  return { ...EMPTY_LIST_HASH_STATE, cls: 'agent', filter: groupReference(groupId) };
}

/** `/devices#…` for one group's devices. Never carries `orgId`. */
export function deviceGroupDevicesHref(groupId: string): string {
  const { cls, filter } = deviceGroupListState(groupId);
  return devicesListHref({ cls, filter });
}
