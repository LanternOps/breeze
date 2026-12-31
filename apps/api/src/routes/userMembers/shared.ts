/**
 * Member-management pieces shared by `routes/users.ts` and the partner-side
 * organization routes in `routes/orgUsers.ts` (#12683 spec D5). The handlers
 * in `./invite.ts` and `./manage.ts` take the scope and the role resolver as
 * arguments, so both routers run the same code.
 */
import type { Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { db } from '../../db';
import { organizationUsers, partnerUsers, roles } from '../../db/schema';
import { createAuditLogAsync } from '../../services/auditService';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import type { AssignableRoleRow, ScopeContext } from '../../services/roleAssignment';

export type MemberTx = Pick<typeof db, 'select'>;

/** What differs between `/users` and the partner-side org routes. */
export interface MemberManagementOptions {
  /** `getScopedRole` on `/users`; `getOrgRoleForPartnerCaller` on the org routes (D3). */
  resolveRole: (roleId: string) => Promise<AssignableRoleRow | null>;
  /**
   * Runs first in each write transaction. The org routes re-check the
   * caller's full-partner membership here (D1, `lockFullPartnerCaller`).
   */
  lockCaller?: (tx: MemberTx) => Promise<void>;
  /** Added to every audit row, e.g. `{ actorScope: 'partner' }` (D7). */
  auditDetails?: Record<string, unknown>;
}

/**
 * The target's CURRENT membership in the caller's own tenant — role and (org
 * scope) site allowlist — for the rank + scope check on member-management
 * mutations. Reads only the membership row and its role, never `users`: a
 * member's `users` row is homed in one org, and an org-scoped RLS context
 * hides it when that home is another org, even though the member is this
 * org's to manage through this org's membership row.
 */
export async function getScopedMembership(
  userId: string,
  scopeContext: ScopeContext
): Promise<{ roleId: string; roleName: string; roleIsSystem: boolean; siteIds?: string[] | null } | null> {
  if (scopeContext.scope === 'partner') {
    const [row] = await db
      .select({ roleId: roles.id, roleName: roles.name, roleIsSystem: roles.isSystem })
      .from(partnerUsers)
      .innerJoin(roles, eq(partnerUsers.roleId, roles.id))
      .where(and(eq(partnerUsers.partnerId, scopeContext.partnerId), eq(partnerUsers.userId, userId)))
      .limit(1);
    return row ?? null;
  }

  const [row] = await db
    .select({ roleId: roles.id, roleName: roles.name, roleIsSystem: roles.isSystem, siteIds: organizationUsers.siteIds })
    .from(organizationUsers)
    .innerJoin(roles, eq(organizationUsers.roleId, roles.id))
    .where(and(eq(organizationUsers.orgId, scopeContext.orgId), eq(organizationUsers.userId, userId)))
    .limit(1);
  return row ?? null;
}

/** Thrown inside the MFA-reset or resend-invite transaction when the target's
 * membership no longer matches the row the rank + scope check was made against. */
export class ScopedMembershipChangedError extends Error {
  constructor(readonly removed: boolean) {
    super(removed ? 'membership removed' : 'membership changed');
  }
}

function sameSiteIds(a: string[] | null | undefined, b: string[] | null | undefined): boolean {
  if (a == null || b == null) return (a ?? null) === (b ?? null);
  if (a.length !== b.length) return false;
  const sorted = [...b].sort();
  return [...a].sort().every((v, i) => v === sorted[i]);
}

/**
 * Lock the target's membership row in the caller's tenant (FOR UPDATE, inside
 * the mutation's own transaction) and require it to still carry the role and
 * site allowlist the rank + scope check saw. A concurrent role change takes
 * the same row lock first, so check and write become atomic.
 */
export async function lockAndVerifyScopedMembership(
  tx: MemberTx,
  userId: string,
  scopeContext: ScopeContext,
  checked: { roleId: string; siteIds?: string[] | null },
): Promise<void> {
  if (scopeContext.scope === 'partner') {
    const [row] = await tx
      .select({ roleId: partnerUsers.roleId })
      .from(partnerUsers)
      .where(and(eq(partnerUsers.partnerId, scopeContext.partnerId), eq(partnerUsers.userId, userId)))
      .limit(1)
      .for('update');
    if (!row) throw new ScopedMembershipChangedError(true);
    if (row.roleId !== checked.roleId) throw new ScopedMembershipChangedError(false);
    return;
  }
  const [row] = await tx
    .select({ roleId: organizationUsers.roleId, siteIds: organizationUsers.siteIds })
    .from(organizationUsers)
    .where(and(eq(organizationUsers.orgId, scopeContext.orgId), eq(organizationUsers.userId, userId)))
    .limit(1)
    .for('update');
  if (!row) throw new ScopedMembershipChangedError(true);
  if (row.roleId !== checked.roleId || !sameSiteIds(row.siteIds, checked.siteIds)) {
    throw new ScopedMembershipChangedError(false);
  }
}

function resolveAuditOrgId(auth: { orgId: string | null }, scopeContext: ScopeContext): string | null {
  if (scopeContext.scope === 'organization') {
    return scopeContext.orgId;
  }
  return auth.orgId ?? null;
}

export function writeUserAudit(
  c: Context | any,
  auth: { orgId: string | null; partnerId?: string | null; user: { id: string; email?: string; name?: string } },
  scopeContext: ScopeContext | null,
  event: {
    action: string;
    resourceId?: string;
    resourceName?: string;
    details?: Record<string, unknown>;
  }
): void {
  const orgId = scopeContext ? resolveAuditOrgId(auth, scopeContext) : auth.orgId;

  createAuditLogAsync({
    orgId: orgId ?? undefined,
    partnerId: orgId ? undefined : (scopeContext?.scope === 'partner' ? scopeContext.partnerId : auth.partnerId) ?? undefined,
    actorId: auth.user.id,
    actorEmail: auth.user.email,
    action: event.action,
    resourceType: 'user',
    resourceId: event.resourceId,
    resourceName: event.resourceName,
    details: event.details,
    ipAddress: getTrustedClientIpOrUndefined(c),
    userAgent: c.req.header('user-agent'),
    result: 'success'
  });
}
