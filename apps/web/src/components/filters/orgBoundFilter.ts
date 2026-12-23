import type { DeploymentTargetConfig } from '@breeze/shared';

const ORG_BOUND_FIELDS = new Set(['orgId', 'siteId', 'groupId']);

/** A condition, at any depth, on an organization, a site or a device group: what it names belongs to one organization. */
function hasOrgBoundCondition(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) return false;
  const { field, conditions } = node as { field?: unknown; conditions?: unknown };
  return ORG_BOUND_FIELDS.has(String(field)) || (Array.isArray(conditions) && conditions.some(hasOrgBoundCondition));
}

/** The target means other devices, or none, once it belongs to another organization. */
export const targetIsOrgBound = (target: DeploymentTargetConfig): boolean =>
  target.type === 'devices' || target.type === 'groups' || (target.type === 'filter' && hasOrgBoundCondition(target.filter));
