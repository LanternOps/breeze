import { eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { users } from '../../db/schema';
import {
  canAccessOrg,
  getUserPermissions,
  hasPermission,
  PERMISSIONS,
  type UserPermissions,
} from '../permissions';
import { canManagePartnerWidePolicies } from '../partnerWideAccess';
import { normalizeSiteAllowlist } from '../siteAllowlist';
import { canMutateOrgWideGovernance } from '../siteCeilingAccess';
import { getActiveOrgTenant } from '../tenantStatus';

/**
 * Whether the Breeze user who started a Microsoft 365 consent flow still holds
 * the authority the start routes demand, re-read live when the browser comes
 * back from Microsoft. The callback is a bare redirect with no Breeze session,
 * so it acts as the user recorded on the consent session; that user may have
 * been disabled, removed or narrowed in the minutes since.
 *
 * Mirrors the gates on the consent, upgrade-consent and confirm-tenant routes
 * (m365CustomerGraphRead.ts / m365CustomerGraphActions.ts): an active user in
 * an active tenant who holds `organizations:write` for this organization
 * either through an organization membership with no site restriction
 * (canMutateOrgWideGovernance) or through a partner membership with access to
 * every organization (canManagePartnerWidePolicies), or a platform
 * administrator. The two membership axes are checked independently, because
 * the user may have started the flow from either.
 *
 * Runs in the caller's system transaction, holding a share lock on the
 * user row to its end. Permission reads bypass the cache so a revocation
 * takes effect at once.
 */
export async function consentInitiatorHoldsAuthorityInTransaction(input: {
  userId: string;
  orgId: string;
}): Promise<boolean> {
  // FOR SHARE: a revocation that disables the user or advances their epochs
  // updates this row, so it either commits before this read (and is seen) or
  // waits for the caller's transaction, whose bind then lands first.
  const [user] = await db
    .select({ status: users.status, isPlatformAdmin: users.isPlatformAdmin })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)
    .for('share');
  if (!user || user.status !== 'active') return false;
  if (user.isPlatformAdmin) return true;

  const tenant = await getActiveOrgTenant(input.orgId);
  if (!tenant) return false;

  const grantsOrgWrite = (perms: UserPermissions): boolean =>
    hasPermission(perms, PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action)
    && canAccessOrg(perms, input.orgId);

  const orgPerms = await getUserPermissions(input.userId, { orgId: input.orgId }, { bypassCache: true });
  if (
    orgPerms?.scope === 'organization'
    && orgPerms.orgId === input.orgId
    && grantsOrgWrite(orgPerms)
    && canMutateOrgWideGovernance({
      scope: 'organization',
      allowedSiteIds: normalizeSiteAllowlist(orgPerms.allowedSiteIds) as string[] | undefined,
    })
  ) {
    return true;
  }

  const partnerPerms = await getUserPermissions(input.userId, { partnerId: tenant.partnerId }, { bypassCache: true });
  return partnerPerms?.scope === 'partner'
    && canManagePartnerWidePolicies({ scope: 'partner', partnerOrgAccess: partnerPerms.orgAccess })
    && grantsOrgWrite(partnerPerms);
}

/**
 * The same check in its own system transaction, for the callback's identity
 * phase: it runs before the executor is asked to redeem the authorization
 * code, so a user who no longer qualifies causes no executor call.
 */
export function consentInitiatorHoldsAuthority(input: { userId: string; orgId: string }): Promise<boolean> {
  return runOutsideDbContext(() => withSystemDbAccessContext(() => consentInitiatorHoldsAuthorityInTransaction(input)));
}
