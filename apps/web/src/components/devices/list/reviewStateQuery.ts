import type { DeviceListQuery, GroupAdmissionState } from '@breeze/shared';
import { referencedGroupId } from '../deviceGroupMenuData';

/**
 * The query of a reviewed group's review list (#14079), narrowed to one
 * admission state. The Devices list's review list builds its query with this,
 * and so does every count that links to that list (the applies-to rows,
 * #8957), so a count and the list it opens are one compiled query.
 *
 * - Always adds the `admission` projection for the group, which reads each
 *   row's state and lets a filter test `admission.state`.
 * - With a state, the group condition gives way to `admission.state equals
 *   <state>`: a device proposed for removal has left the group's members.
 *   The query's other conditions stay. `shownOrg` narrows a partner-wide
 *   group's list to one organization.
 */
export function reviewStateListQuery(
  query: DeviceListQuery,
  groupId: string,
  state: GroupAdmissionState | null,
  shownOrg: string | null,
): DeviceListQuery {
  const next: DeviceListQuery = { ...query, include: [...(query.include ?? []), { name: 'admission', args: { groupId } }] };
  if (!state) return next;
  const { groupIds: _members, ...scope } = next.scope;
  next.scope = shownOrg ? { ...scope, orgIds: [shownOrg] } : scope;
  // A preset's conditions stay; only the group condition gives way.
  const kept = !next.filter ? [] : next.filter.operator === 'AND' ? next.filter.conditions : [next.filter];
  next.filter = {
    operator: 'AND',
    conditions: [
      ...kept.filter((condition) => referencedGroupId({ operator: 'AND', conditions: [condition] }) !== groupId),
      { field: 'admission.state', operator: 'equals', value: state },
    ],
  };
  return next;
}
