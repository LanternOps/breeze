import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { groupReference } from '../../devices/deviceGroupMenuData';
import { devicesListHref } from '../../devices/list/devicesHref';
import type { ConfigPolicyTargetLevel } from '../appliesToSummary';
import { normalizeFilter } from './appliesToDraft';

// The set of devices one applies-to row names, as the Devices list reads it
// (#8957, spec 5.2). The row's count is read with this set and its link opens
// the list on the same set, so the two are one compiled query.
//
// - The row's own condition: a site `siteId equals`, a device group its
//   reference (`groupId equals`, the condition the review list recognises).
//   An organization row reads inside that organization instead of adding a
//   condition; a partner row adds none.
// - Role and OS as `deviceRole in` / `osType in`. `[]` and null both mean
//   every device, as the API stores them.
// - The context: the row's own organization, pinned in the link, when the row
//   belongs to one; otherwise (a partner row, a partner-wide group) the org
//   switcher's, which the link leaves as it is.

export type RowSetContext = { scope: 'all' } | { scope: 'org'; orgId: string };

export interface AssignmentRowSet {
  /** What the count reads and the link opens in. */
  context: RowSetContext;
  /** Written into the link as `orgId=`, or null to keep the switcher. */
  pinOrgId: string | null;
  filter: FilterConditionGroup | null;
  /** Set for a device group row. */
  groupId: string | null;
}

export interface RowSetInput {
  level: ConfigPolicyTargetLevel;
  targetId: string;
  roleFilter: string[] | null;
  osFilter: string[] | null;
}

/**
 * The row's set, or null for a device row (its name is the link).
 * `targetOrgId` is the target's organization: null for a partner row, a
 * partner-wide group, or a target whose organization is not known.
 */
export function assignmentRowSet(row: RowSetInput, targetOrgId: string | null, switcher: RowSetContext): AssignmentRowSet | null {
  if (row.level === 'device') return null;
  const ownOrg = row.level === 'organization' ? row.targetId : row.level === 'partner' ? null : targetOrgId;
  const conditions: FilterCondition[] = [];
  if (row.level === 'site') conditions.push({ field: 'siteId', operator: 'equals', value: row.targetId });
  if (row.level === 'device_group') conditions.push(...(groupReference(row.targetId).conditions as FilterCondition[]));
  const roles = normalizeFilter(row.roleFilter);
  const oses = normalizeFilter(row.osFilter);
  if (roles) conditions.push({ field: 'deviceRole', operator: 'in', value: roles });
  if (oses) conditions.push({ field: 'osType', operator: 'in', value: oses });
  return {
    context: ownOrg ? { scope: 'org', orgId: ownOrg } : switcher,
    pinOrgId: ownOrg,
    filter: conditions.length > 0 ? { operator: 'AND', conditions } : null,
    groupId: row.level === 'device_group' ? row.targetId : null,
  };
}

/** The Devices list on the row's set. */
export function rowSetHref(set: AssignmentRowSet): string {
  return devicesListHref({ orgId: set.pinOrgId, cls: 'agent', filter: set.filter });
}
