import { and, eq, ne } from 'drizzle-orm';
import { getCurrentDbAccessContext, type db } from '../db';
import { organizations, organizationUsers, partnerUsers, users } from '../db/schema';
import type { ScopeContext } from './roleAssignment';

type Tx = Pick<typeof db, 'select'>;

export type MembershipOutsideScopeReason = 'outside_scope' | 'platform_admin' | 'organization_member';

export function membershipOutsideScopeMessage(
  scope: ScopeContext['scope'],
  reason: MembershipOutsideScopeReason = 'outside_scope',
): string {
  // 'platform_admin' uses the scope's message: the refusal does not tell a
  // tenant administrator the account's platform role.
  if (reason === 'organization_member') {
    return 'This user is also a member of a customer organization. Contact support to make this change.';
  }
  return scope === 'organization'
    ? "This user also has access outside this organization. Ask your service provider's administrator to make this change."
    : 'This user also has access outside this partner. Contact support to make this change.';
}

export class MembershipOutsideScopeError extends Error {
  constructor(
    readonly scope: ScopeContext['scope'],
    readonly reason: MembershipOutsideScopeReason = 'outside_scope',
  ) {
    super(membershipOutsideScopeMessage(scope, reason));
    this.name = 'MembershipOutsideScopeError';
  }
}

/**
 * Every membership an account holds, in any tenant. An account counts as a
 * removed one only when both lists are empty: being disabled with no password
 * does not prove it, because an SSO member never had a password and keeps the
 * membership when the account is disabled.
 *
 * Must run in a SYSTEM DB context (it throws anywhere else): a tenant context
 * hides other tenants' rows. To act on the answer, hold the `users` row FOR
 * UPDATE first; inserting a membership takes FOR KEY SHARE on that row.
 */
export async function listAccountMemberships(
  tx: Tx,
  userId: string,
): Promise<{ orgIds: string[]; partnerIds: string[] }> {
  if (getCurrentDbAccessContext()?.scope !== 'system') {
    throw new Error('listAccountMemberships must run in a system DB context');
  }
  const orgRows = await tx
    .select({ orgId: organizationUsers.orgId })
    .from(organizationUsers)
    .where(eq(organizationUsers.userId, userId));
  const partnerRows = await tx
    .select({ partnerId: partnerUsers.partnerId })
    .from(partnerUsers)
    .where(eq(partnerUsers.userId, userId));
  return { orgIds: orgRows.map((row) => row.orgId), partnerIds: partnerRows.map((row) => row.partnerId) };
}

/**
 * Authority gate for member-management mutations whose effect is account-wide
 * rather than limited to the caller's tenant: an MFA reset clears every factor
 * on the account, and a role change, removal or access-review revocation
 * advances the account's epochs and revokes every refresh family and remote
 * session; a resent invite issues the credential that activates the whole
 * account.
 *
 * `assertCanManageTarget` proves the caller outranks the target's membership
 * in the caller's own tenant, and nothing more. When the target also holds a
 * membership the caller has no authority over, that proof does not cover the
 * account, so the mutation is refused:
 *   - either scope: the account is a platform administrator (an account-wide
 *     attribute no tenant role outranks);
 *   - organization scope: any partner membership, or a membership in another
 *     organization;
 *   - partner scope: a membership in another partner, or any organization
 *     membership. The partner-scope rank check compares only the partner
 *     role; the account's role inside an organization, even one of the
 *     caller's own partner, is never compared against the caller. Partner
 *     staff and organization members are separate accounts.
 *
 * Call it inside the mutation's own transaction, after the caller's own
 * membership row has been locked or written. It locks the target's `users` row
 * FOR UPDATE first: inserting a membership takes FOR KEY SHARE on that row
 * (the `user_id` foreign key), so no membership can appear between this read
 * and the mutation's commit.
 *
 * Must run in a SYSTEM DB context: under a tenant context RLS hides
 * memberships outside the caller's tenant and the check would pass vacuously.
 * It throws rather than running anywhere else.
 */
export async function assertNoMembershipOutsideScope(
  tx: Tx,
  userId: string,
  scopeContext: ScopeContext,
): Promise<void> {
  if (getCurrentDbAccessContext()?.scope !== 'system') {
    throw new Error('assertNoMembershipOutsideScope must run in a system DB context');
  }

  const [identity] = await tx
    .select({ id: users.id, isPlatformAdmin: users.isPlatformAdmin })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
    .for('update');
  if (identity?.isPlatformAdmin === true) {
    throw new MembershipOutsideScopeError(scopeContext.scope, 'platform_admin');
  }

  if (scopeContext.scope === 'organization') {
    const [partnerMembership] = await tx
      .select({ id: partnerUsers.id })
      .from(partnerUsers)
      .where(eq(partnerUsers.userId, userId))
      .limit(1);
    if (partnerMembership) throw new MembershipOutsideScopeError('organization');

    const [otherOrgMembership] = await tx
      .select({ id: organizationUsers.id })
      .from(organizationUsers)
      .where(and(eq(organizationUsers.userId, userId), ne(organizationUsers.orgId, scopeContext.orgId)))
      .limit(1);
    if (otherOrgMembership) throw new MembershipOutsideScopeError('organization');
    return;
  }

  const [otherPartnerMembership] = await tx
    .select({ id: partnerUsers.id })
    .from(partnerUsers)
    .where(and(eq(partnerUsers.userId, userId), ne(partnerUsers.partnerId, scopeContext.partnerId)))
    .limit(1);
  if (otherPartnerMembership) throw new MembershipOutsideScopeError('partner');

  // A membership in another partner's organization is outside the caller's
  // visibility: it gets the neutral refusal, which does not say what kind of
  // membership it is.
  const [otherPartnerOrgMembership] = await tx
    .select({ id: organizationUsers.id })
    .from(organizationUsers)
    .innerJoin(organizations, eq(organizations.id, organizationUsers.orgId))
    .where(and(eq(organizationUsers.userId, userId), ne(organizations.partnerId, scopeContext.partnerId)))
    .limit(1);
  if (otherPartnerOrgMembership) throw new MembershipOutsideScopeError('partner');

  const [orgMembership] = await tx
    .select({ id: organizationUsers.id })
    .from(organizationUsers)
    .where(eq(organizationUsers.userId, userId))
    .limit(1);
  if (orgMembership) throw new MembershipOutsideScopeError('partner', 'organization_member');
}
