/**
 * Who may read a device group, and which of its membership rows they may
 * count. Shared by the group routes (`routes/groups.ts`) and the execution
 * verdicts (`routes/groupsExecution.ts`), so a group one hides is hidden by the
 * other too. The site axis is `groupSiteAllowed` (`groupSiteAccess.ts`).
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { deviceGroupMemberships } from '../db/schema';
import type { AuthContext } from '../middleware/auth';

type OrgAccessAuth = Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>;

export type GroupReadAuth = Pick<AuthContext, 'scope' | 'partnerId' | 'partnerOrgAccess' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>;

/** The caller may act in this organization. */
export async function ensureOrgAccess(orgId: string, auth: OrgAccessAuth): Promise<boolean> {
  if (auth.scope === 'organization') {
    return auth.orgId === orgId;
  }

  if (auth.scope === 'partner') {
    return auth.canAccessOrg(orgId);
  }

  return true;
}

/**
 * The caller may read this group: an organization's group through access to
 * that organization; a partner's group (`orgId` null) in a partner session of
 * the same partner with organization access, or in system scope.
 */
export async function canReadGroup(
  group: { orgId: string | null; partnerId: string | null },
  auth: GroupReadAuth,
): Promise<boolean> {
  if (group.orgId !== null) return ensureOrgAccess(group.orgId, auth);
  return auth.scope === 'system' || (auth.scope === 'partner' && auth.partnerOrgAccess !== 'none' && group.partnerId !== null && group.partnerId === auth.partnerId);
}

/**
 * The caller may list this group's members in its own organizations: every
 * group {@link canReadGroup} allows, plus, in an organization session, a group
 * of that organization's own partner (the read view `GET /groups/:id` gives
 * such a caller). The device list (`services/deviceListQuery/groups.ts`) uses
 * it for `scope.groupIds` and `groupId` conditions, and limits the members to
 * the caller's organizations and sites.
 */
export async function canListGroupMembers(
  group: { orgId: string | null; partnerId: string | null },
  auth: GroupReadAuth,
): Promise<boolean> {
  if (await canReadGroup(group, auth)) return true;
  return auth.scope === 'organization'
    && group.orgId === null
    && group.partnerId !== null
    && auth.partnerId !== null
    && group.partnerId === auth.partnerId;
}

/**
 * A partner group read outside a partner or system session (an organization
 * session reading its own partner's group) is answered redacted: no rule,
 * description, evaluation or execution. Shared by the group routes and the
 * dashboard group read (`routes/userDashboardGroups.ts`).
 */
export function redactsPartnerGroup(group: { orgId: string | null }, auth: Pick<AuthContext, 'scope'>): boolean {
  return group.orgId === null && auth.scope !== 'partner' && auth.scope !== 'system';
}

/**
 * The membership rows the caller may count: those of the organizations it can
 * access, narrowed to `requestedOrgId` when given (an organization outside its
 * access matches nothing).
 */
export function memberOrgCondition(auth: AuthContext, requestedOrgId?: string): SQL | undefined {
  if (requestedOrgId && auth.scope !== 'system' && !(auth.accessibleOrgIds ?? []).includes(requestedOrgId)) return sql`false`;
  if (auth.scope === 'organization') return auth.orgId ? eq(deviceGroupMemberships.orgId, auth.orgId) : sql`false`;
  if (auth.scope === 'partner') return and(
    inArray(deviceGroupMemberships.orgId, auth.accessibleOrgIds ?? []),
    requestedOrgId ? eq(deviceGroupMemberships.orgId, requestedOrgId) : undefined,
  );
  return requestedOrgId ? eq(deviceGroupMemberships.orgId, requestedOrgId) : undefined;
}
