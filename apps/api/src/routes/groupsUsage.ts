/**
 * `GET /groups/:id/usage` (#14313): the configuration policies assigned to a
 * device group, and the automations and other groups' rules that name it, for
 * the group delete confirmation. Deleting the group stays allowed: the policy
 * assignments go with it, an automation or a rule keeps the id.
 *
 * Counted only among what the caller can read, as the lists that show them:
 *
 *  - policies: `policyReadCondition`, as `GET /configuration-policies`;
 *  - automations: `automations:read`, the caller's organizations and its own
 *    partner-wide ones, and for a site-restricted caller the target check of
 *    `GET /automations`; retired ones are left out. Without the permission the
 *    key is absent;
 *  - groups: the caller's organizations, its partner's groups for a partner
 *    session, and the caller's site scope.
 *
 * Reports have their own read (`groupsReportUsage.ts`). Called by
 * `routes/groups.ts` after its group read and site gates.
 */
import { and, asc, eq, inArray, isNull, ne, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { automations, configPolicyAssignments, configurationPolicies, deviceGroups } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { checkAutomationTargetsWithinSiteScope } from '../services/automationRuntime';
import { policyReadCondition } from '../services/configPolicyReadScope';
import { hasPermission, PERMISSIONS, type UserPermissions } from '../services/permissions';

/** At most this many names per list; `count` is always the full count. */
export const GROUP_USAGE_NAME_LIMIT = 20;

export interface GroupUsageList {
  count: number;
  items: Array<{ id: string; name: string }>;
}

export interface GroupUsage {
  policies: GroupUsageList;
  automations?: GroupUsageList;
  groups: GroupUsageList;
}

const toList = (rows: Array<{ id: string; name: string }>): GroupUsageList => ({
  count: rows.length,
  items: rows.slice(0, GROUP_USAGE_NAME_LIMIT).map(({ id, name }) => ({ id, name })),
});

/** The id anywhere in the stored JSON: a group target, or a group condition at any depth. */
function namesGroup(column: AnyColumn, groupId: string): SQL {
  return sql`position(${groupId.toLowerCase()} in lower(${column}::text)) > 0`;
}

/** The caller's organizations, and for a partner session the rows of its partner itself. */
function readableOwner(auth: AuthContext, orgId: AnyColumn, partnerId: AnyColumn): SQL | undefined {
  const inOrganization = auth.orgCondition(orgId as never);
  if (auth.scope !== 'partner' || !auth.partnerId || auth.partnerOrgAccess === 'none') return inOrganization;
  return or(inOrganization, and(isNull(orgId), eq(partnerId, auth.partnerId)));
}

export async function readGroupUsage(
  groupId: string,
  auth: AuthContext,
  permissions: UserPermissions | undefined,
): Promise<GroupUsage> {
  const sites = permissions?.allowedSiteIds;

  const policies = await db
    .selectDistinct({ id: configurationPolicies.id, name: configurationPolicies.name })
    .from(configurationPolicies)
    .innerJoin(configPolicyAssignments, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
    .where(and(
      eq(configPolicyAssignments.level, 'device_group'),
      eq(configPolicyAssignments.targetId, groupId),
      policyReadCondition(auth),
    ))
    .orderBy(asc(configurationPolicies.name), asc(configurationPolicies.id));

  const groups = await db
    .select({ id: deviceGroups.id, name: deviceGroups.name })
    .from(deviceGroups)
    .where(and(
      ne(deviceGroups.id, groupId),
      eq(deviceGroups.type, 'dynamic'),
      namesGroup(deviceGroups.filterConditions, groupId),
      readableOwner(auth, deviceGroups.orgId, deviceGroups.partnerId),
      sites ? inArray(deviceGroups.siteId, sites) : undefined,
    ))
    .orderBy(asc(deviceGroups.name), asc(deviceGroups.id));

  const usage: GroupUsage = { policies: toList(policies), groups: toList(groups) };
  if (!permissions || !hasPermission(permissions, PERMISSIONS.AUTOMATIONS_READ.resource, PERMISSIONS.AUTOMATIONS_READ.action)) {
    return usage;
  }

  const named = await db
    .select()
    .from(automations)
    .where(and(
      isNull(automations.retiredAt),
      namesGroup(automations.conditions, groupId),
      readableOwner(auth, automations.orgId, automations.partnerId),
    ))
    .orderBy(asc(automations.name), asc(automations.id));
  const readable: typeof named = [];
  for (const automation of named) {
    // One after another, as the automation list does it.
    if (!sites || (await checkAutomationTargetsWithinSiteScope(automation, permissions)).ok) readable.push(automation);
  }
  usage.automations = toList(readable);
  return usage;
}
