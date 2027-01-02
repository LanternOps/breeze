/**
 * The permission a family of device facts needs beside `devices:read`, checked
 * on every read of the device list (rows, counts, export, targets) before its
 * first statement. A request names a family by its projection (`include`, an
 * export column) or by a key under it (`securityStatus.firewallEnabled`, in the
 * filter at any depth, a count's filter or the sort). One family the caller may
 * not use refuses the whole request, so no answer is a partial one.
 */
import {
  DEVICE_FACTS,
  type DeviceFactFamily,
  type DeviceFactFamilyDefinition,
  type DeviceListQueryInput,
  type FilterCondition,
  type FilterConditionGroup,
} from '@breeze/shared';
import { hasPermission, type UserPermissions } from '../permissions';
import { listAccessDenied } from './errors';
import type { DeviceListPermissions } from './scope';

/** The fields a filter tests, at any depth. */
export function factNamesInFilter(filter: FilterConditionGroup | undefined): string[] {
  const names: string[] = [];
  const stack: Array<FilterCondition | FilterConditionGroup> = filter ? [filter] : [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if ('conditions' in node && Array.isArray(node.conditions)) {
      stack.push(...(node.conditions as Array<FilterCondition | FilterConditionGroup>));
    } else {
      names.push((node as FilterCondition).field);
    }
  }
  return names;
}

/** The projections, filter fields and sort key a list query names. */
export function factNamesInQuery(query: Pick<DeviceListQueryInput, 'include' | 'filter' | 'sort'>): string[] {
  return [
    ...(query.include ?? []).map(({ name }) => name),
    ...factNamesInFilter(query.filter),
    ...(query.sort ? [query.sort.key] : []),
  ];
}

/** Whether the caller may use the family. A caller without a permissions object holds none. */
export function mayUseFactFamily(
  { permission }: Pick<DeviceFactFamilyDefinition, 'permission'>,
  permissions: DeviceListPermissions,
): boolean {
  if (!permission) return true;
  if (!permissions?.permissions) return false;
  // `hasPermission` reads the grants only.
  return hasPermission({ permissions: permissions.permissions } as UserPermissions, permission.resource, permission.action);
}

/** Throws the 403 when `names` holds anything of a family the caller may not use. */
export function assertFactPermissions(
  names: readonly string[],
  permissions: DeviceListPermissions,
  families: Readonly<Record<DeviceFactFamily, DeviceFactFamilyDefinition>> = DEVICE_FACTS,
): void {
  for (const family of Object.values(families)) {
    if (mayUseFactFamily(family, permissions)) continue;
    if (names.some((name) => name === family.projection || name.startsWith(`${family.projection}.`))) {
      throw listAccessDenied(`Access to the device facts of ${family.projection} denied`);
    }
  }
}
