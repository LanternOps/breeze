/**
 * The counts request of the dashboard's Device groups card (#13139): one
 * `POST /devices/query/counts` for every group shown. Each count is the
 * Devices list's total for the state the group's link opens
 * (`deviceGroupListState`), so the number on the card is the number of rows
 * the link shows, for the same user and organization scope.
 */
import { MAX_LIST_COUNTS, type DashboardGroup, type DeviceListCountsRequest } from '@breeze/shared';
import { toDeviceListQuery, type DeviceListContext } from '../../lib/deviceList/deviceListClient';
import type { ListHashState } from '../shared/list/useListHashState';
import type { ListQueryState } from '../shared/list/types';
import { deviceGroupListState } from '../devices/list/devicesHref';

/** The key of the count for the group at `index` of the request. */
export const dashboardGroupCountKey = (index: number): string => `g${index}`;

/** A list's hash state as the list sends it (`ObjectList`); the page fields are not read by a count. */
function queryStateOf(state: ListHashState): ListQueryState {
  return {
    filter: state.filter,
    search: state.search,
    sort: state.sort,
    page: state.page,
    pageSize: state.pageSize ?? 50,
    cls: state.cls ?? undefined,
    groupIds: state.groupIds.length > 0 ? state.groupIds : undefined,
  };
}

/**
 * The list query a group's link opens, less its group filter, with one count
 * per group carrying that filter. Throws above the request's cap.
 */
export function dashboardGroupCountsRequest(context: DeviceListContext, groupIds: readonly string[]): DeviceListCountsRequest {
  if (groupIds.length > MAX_LIST_COUNTS) {
    throw new Error(`A counts request takes at most ${MAX_LIST_COUNTS} groups`);
  }
  const states = groupIds.map(deviceGroupListState);
  // A group's id sets only the filter of its state: without the filter, every
  // group's state is the same, and it is the query the counts share.
  const shared = { ...(states[0] ?? deviceGroupListState('')), filter: null };
  return {
    query: toDeviceListQuery(queryStateOf(shared), context),
    counts: states.map(({ filter }, index) =>
      filter ? { key: dashboardGroupCountKey(index), filter } : { key: dashboardGroupCountKey(index) },
    ),
  };
}

/**
 * The groups the card draws for the switcher's scope. With one organization
 * selected: that organization's groups and partner-wide groups (counted, as
 * the list counts them, over that organization only). With all selected:
 * every group. `hidden` counts the rest, which stay stored.
 */
export function dashboardGroupsInScope(
  groups: readonly DashboardGroup[],
  currentOrgId: string | null,
): { shown: DashboardGroup[]; hidden: number } {
  const shown = currentOrgId === null ? [...groups] : groups.filter((g) => g.orgId === null || g.orgId === currentOrgId);
  return { shown, hidden: groups.length - shown.length };
}

/** The counts answer by group id; throws when a count is missing, so the slot shows an error. */
export function dashboardGroupCountsById(json: unknown, groupIds: readonly string[]): Record<string, number> {
  const counts = (json as { counts?: Record<string, unknown> } | null)?.counts;
  const out: Record<string, number> = {};
  groupIds.forEach((id, index) => {
    const value = counts?.[dashboardGroupCountKey(index)];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`The device counts answer has no count for ${dashboardGroupCountKey(index)}`);
    }
    out[id] = value;
  });
  return out;
}
