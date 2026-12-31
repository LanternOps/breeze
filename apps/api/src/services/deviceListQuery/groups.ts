/**
 * Device groups named by a `POST /devices/query` request (feature #13852,
 * contract C2): every id in `scope.groupIds` and in any `groupId` condition of
 * the filter, positive or negated, must be a group the caller may read, or the
 * whole request is the 404. Read in one batched statement under the caller's
 * RLS context (organization sessions see their own partner's groups through the
 * table's partner-wide SELECT branch), then held to the group routes' own
 * checks: {@link canListGroupMembers} for the organization and partner axes,
 * {@link groupSiteAllowed} for site-restricted callers.
 *
 * Members are matched through `device_group_memberships` on the listed device
 * itself, so they are always limited by the outer organization and site
 * conditions of the same statement.
 */
import { inArray, sql, type SQL } from 'drizzle-orm';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { deviceGroupMemberships, deviceGroups, devices } from '../../db/schema';
import type { FilterQueryTx } from '../filterEngine';
import { canListGroupMembers } from '../deviceGroupReadAccess';
import { groupSiteAllowed } from '../groupSiteAccess';
import type { DeviceListAuth, DeviceListPermissions } from './scope';
import { deviceGroupNotFound } from './errors';

function isGroup(node: FilterCondition | FilterConditionGroup): node is FilterConditionGroup {
  return 'conditions' in node && Array.isArray((node as FilterConditionGroup).conditions);
}

/** Every group id a filter names in a `groupId` condition, at any depth, with any operator. */
export function groupIdsInFilter(filter: FilterConditionGroup | undefined): string[] {
  if (!filter) return [];
  const ids: string[] = [];
  const stack: Array<FilterCondition | FilterConditionGroup> = [filter];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isGroup(node)) {
      stack.push(...(node.conditions as Array<FilterCondition | FilterConditionGroup>));
      continue;
    }
    if (node.field !== 'groupId') continue;
    for (const value of Array.isArray(node.value) ? node.value : [node.value]) {
      if (typeof value === 'string') ids.push(value);
    }
  }
  return ids;
}

/** The distinct group ids a request names, lower-cased. */
export function requestedGroupIds(scopeGroupIds: readonly string[] | undefined, filter: FilterConditionGroup | undefined): string[] {
  return [...new Set([...(scopeGroupIds ?? []), ...groupIdsInFilter(filter)].map((id) => id.toLowerCase()))];
}

/**
 * The ids among `ids` (lower-cased) of the groups the caller may read here:
 * {@link canListGroupMembers} and {@link groupSiteAllowed}, the checks the
 * list applies. A missing id is simply absent. `tx` is the statement-timeout
 * transaction of the read budget (`run.ts`) or the request's `db`; ids must be
 * uuid-shaped.
 */
export async function readableGroupIds(
  tx: Pick<FilterQueryTx, 'select'>,
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  ids: readonly string[],
): Promise<Set<string>> {
  const readable = new Set<string>();
  if (ids.length === 0) return readable;
  const rows = await tx
    .select({ id: deviceGroups.id, orgId: deviceGroups.orgId, partnerId: deviceGroups.partnerId, siteId: deviceGroups.siteId })
    .from(deviceGroups)
    .where(inArray(deviceGroups.id, [...ids]));
  for (const row of rows) {
    if (await canListGroupMembers(row, auth) && groupSiteAllowed(row, permissions)) readable.add(row.id.toLowerCase());
  }
  return readable;
}

/**
 * Throws the 404 unless the caller may read every named group. `tx` is the
 * statement-timeout transaction of the read budget (`run.ts`).
 */
export async function assertReadableGroups(
  tx: FilterQueryTx,
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  const readable = await readableGroupIds(tx, auth, permissions, ids);
  if (ids.some((id) => !readable.has(id))) throw deviceGroupNotFound();
}

/** Devices that are members of any of `groupIds` (OR across the ids, like `GET /devices?groupIds=`). */
export function groupScopeCondition(groupIds: readonly string[]): SQL | undefined {
  if (groupIds.length === 0) return undefined;
  return sql`EXISTS (
    SELECT 1 FROM ${deviceGroupMemberships}
     WHERE ${deviceGroupMemberships.deviceId} = ${devices.id}
       AND ${deviceGroupMemberships.groupId} IN (${sql.join(groupIds.map((id) => sql`${id}::uuid`), sql`, `)})
  )`;
}
