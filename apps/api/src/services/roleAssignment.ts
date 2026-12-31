import { eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { db } from '../db';
import { roles } from '../db/schema';
import {
  getUserPermissions,
  hasPermission,
  isAssignablePermission,
  type UserPermissions,
} from './permissions';
import { normalizeSiteAllowlist } from './siteAllowlist';
import { getEffectiveRolePermissionSources } from './roleInheritance';

/**
 * Canonical assignable-role validation. Lifted VERBATIM out of routes/users.ts
 * (where it was module-private) so SSO default-role configuration and JIT
 * provisioning enforce the SAME permission-subset ceiling as ordinary user
 * administration (SR2-10). Do not fork a second copy: routes/users.ts and
 * routes/sso.ts both consume this module.
 *
 * Every returned message string is byte-identical to the pre-extraction
 * behavior. routes/users.test.ts only asserts on the resulting HTTP status
 * (403) and that db.update was never called for the rejected assignment — it
 * does not pin any message string. The actual byte-identity safety net is
 * roleAssignment.test.ts, which asserts on the returned strings directly.
 *
 * DB CONTEXT: these functions use the ambient `db`. routes/users.ts calls them
 * inside the authenticated request's RLS context (correct). A caller with NO
 * request context — the unauthenticated /sso/callback — must wrap the call in
 * withSystemDbAccessContext itself.
 */

export type ScopeContext =
  | { scope: 'partner'; partnerId: string }
  | { scope: 'organization'; orgId: string };

export interface AuthLike {
  user: { id: string };
  scope: string;
  partnerId: string | null;
  orgId: string | null;
}

export interface AssignableRoleRow {
  id: string;
  scope: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  parentRoleId: string | null;
  partnerId: string | null;
  orgId: string | null;
}

export function getScopeContext(auth: { scope: string; partnerId: string | null; orgId: string | null }): ScopeContext {
  if (auth.scope === 'partner' && auth.partnerId) {
    return { scope: 'partner', partnerId: auth.partnerId };
  }

  if (auth.scope === 'organization' && auth.orgId) {
    return { scope: 'organization', orgId: auth.orgId };
  }

  throw new HTTPException(403, { message: 'Partner or organization context required' });
}

export async function getScopedRole(roleId: string, scopeContext: ScopeContext): Promise<AssignableRoleRow | null> {
  const [role] = await db
    .select({
      id: roles.id,
      scope: roles.scope,
      name: roles.name,
      description: roles.description,
      isSystem: roles.isSystem,
      parentRoleId: roles.parentRoleId,
      partnerId: roles.partnerId,
      orgId: roles.orgId
    })
    .from(roles)
    .where(eq(roles.id, roleId))
    .limit(1);

  if (!role || role.scope !== scopeContext.scope) {
    return null;
  }

  if (role.isSystem) {
    return role as AssignableRoleRow;
  }

  if (scopeContext.scope === 'partner' && role.partnerId === scopeContext.partnerId) {
    return role as AssignableRoleRow;
  }

  if (scopeContext.scope === 'organization' && role.orgId === scopeContext.orgId) {
    return role as AssignableRoleRow;
  }

  return null;
}

/**
 * The role a full-partner member may give someone in one organization of the
 * partner (#12683 spec D3): a global organization template (`scope =
 * 'organization'`, `is_system`, no partner, no org) or a custom role of that
 * organization (`scope = 'organization'`, not system, `org_id = orgId`).
 * Everything else is null: partner-scope roles, another org's custom roles,
 * and any system row that names a partner or an org.
 *
 * Unlike `getScopedRole`, the system branch checks the row's own axis in
 * code. `getScopedRole` relies on RLS hiding foreign system rows, which holds
 * only on the request path; this resolver gives the same answer under a
 * system context too.
 */
export async function getOrgRoleForPartnerCaller(
  roleId: string,
  target: { orgId: string },
): Promise<AssignableRoleRow | null> {
  const [role] = await db
    .select({
      id: roles.id,
      scope: roles.scope,
      name: roles.name,
      description: roles.description,
      isSystem: roles.isSystem,
      parentRoleId: roles.parentRoleId,
      partnerId: roles.partnerId,
      orgId: roles.orgId
    })
    .from(roles)
    .where(eq(roles.id, roleId))
    .limit(1);

  if (!role || role.scope !== 'organization') return null;
  if (role.isSystem) {
    return role.partnerId === null && role.orgId === null ? (role as AssignableRoleRow) : null;
  }
  return role.orgId === target.orgId ? (role as AssignableRoleRow) : null;
}

/**
 * SR2-10 Fix 1: the STRICT role resolver shared by SSO config-time
 * (`routes/sso.ts` `validateProviderDefaultRole`) and SSO JIT-time
 * (`routes/sso.ts` callback pre-check and `revalidateSsoDefaultRole`).
 * Deliberately the SAME query as `getScopedRole` above, MINUS its
 * `if (role.isSystem) return role;` escape hatch: the role must carry a real,
 * exact `roles.orgId` / `roles.partnerId` equal to the provider's own axis. A
 * built-in system role always has `org_id` AND `partner_id` NULL (seed.ts), so
 * it can never satisfy this — which is intentional: SSO JIT-provisioning
 * inserts the id straight into `organization_users.role_id` for the
 * PROVIDER'S org, and a role that isn't actually scoped to that org has no
 * business being a standing SSO delegation, `isSystem` or not.
 *
 * `getScopedRole`'s permissiveness IS correct for its own caller
 * (`routes/users.ts`'s ordinary role-assignment flow, where "isSystem" means
 * "usable in any tenant") and must not be tightened — that would silently
 * break ordinary user/role administration. SSO uses this function instead, at
 * every site that resolves a provider's `defaultRoleId`, so config time and
 * JIT time can never disagree about which roles are resolvable again.
 *
 * The org/partner-equality check is done here in application code (not left
 * to the SQL `WHERE`) for the same defense-in-depth reason `getScopedRole`
 * does it this way: correctness doesn't depend on trusting a query string.
 */
export async function getProviderAxisRole(roleId: string, scopeContext: ScopeContext): Promise<AssignableRoleRow | null> {
  const [role] = await db
    .select({
      id: roles.id,
      scope: roles.scope,
      name: roles.name,
      description: roles.description,
      isSystem: roles.isSystem,
      parentRoleId: roles.parentRoleId,
      partnerId: roles.partnerId,
      orgId: roles.orgId
    })
    .from(roles)
    .where(eq(roles.id, roleId))
    .limit(1);

  if (!role || role.scope !== scopeContext.scope) {
    return null;
  }

  if (scopeContext.scope === 'partner' && role.partnerId === scopeContext.partnerId) {
    return role as AssignableRoleRow;
  }

  if (scopeContext.scope === 'organization' && role.orgId === scopeContext.orgId) {
    return role as AssignableRoleRow;
  }

  return null;
}

/**
 * The role's effective grants — its own plus its "Inherit From" ancestors' —
 * from the same cycle-safe, depth-bounded, tenant-confined walk the runtime
 * resolver uses (services/roleInheritance.ts, #9600), so an assignment ceiling
 * can never be computed over a different set than the member will hold.
 */
export async function getEffectiveRolePermissions(
  roleId: string
): Promise<Array<{ resource: string; action: string }>> {
  const sources = await getEffectiveRolePermissionSources(roleId);
  return sources.map(({ resource, action }) => ({ resource, action }));
}

export async function getCallerPermissions(
  c: any,
  auth: AuthLike
): Promise<UserPermissions | null> {
  const existing = c?.get?.('permissions') as UserPermissions | undefined;
  if (existing) return existing;

  return getUserPermissions(auth.user.id, {
    partnerId: auth.partnerId || undefined,
    orgId: auth.orgId || undefined
  });
}

/**
 * Ceiling check body, shared by `checkRolePermissionCeiling` and
 * `validateAssignableRole`. Kept module-private (not exported) so nothing
 * outside this file can substitute a `rolePermissions` array that doesn't
 * match what the role actually carries — see `checkRolePermissionCeiling`'s
 * docstring for why that matters. `rolePermissions` is always the real,
 * freshly (or singly) resolved effective-permissions array for `role`, never
 * caller-supplied.
 */
async function applyCeiling(
  callerPermissions: UserPermissions | null,
  role: Pick<AssignableRoleRow, 'id' | 'isSystem'>,
  rolePermissions: Array<{ resource: string; action: string }>
): Promise<string | null> {
  if (rolePermissions.length === 0) {
    return null;
  }

  if (!callerPermissions) {
    return 'No permissions found';
  }

  for (const permission of rolePermissions) {
    if (permission.resource === '*' || permission.action === '*') {
      if (!role.isSystem) {
        return 'Custom roles with wildcard permissions cannot be assigned';
      }
      if (!hasPermission(callerPermissions, permission.resource, permission.action)) {
        return 'Cannot assign a role broader than caller permissions';
      }
      continue;
    }

    if (!isAssignablePermission(permission)) {
      return `Role contains unknown permission: ${permission.resource}:${permission.action}`;
    }

    if (!hasPermission(callerPermissions, permission.resource, permission.action)) {
      return `Cannot assign a role with permission not held by caller: ${permission.resource}:${permission.action}`;
    }
  }

  return null;
}

/**
 * Full ceiling check against an ALREADY-RESOLVED caller permission set. Walks
 * the role's effective permissions itself — there is deliberately no
 * caller-supplied override for that walk. (An earlier revision took an
 * optional `precomputedRolePermissions` 3rd arg; it was removed because it let
 * a caller short-circuit the ceiling with an unvalidated array — e.g. an empty
 * array would report ANY role, including a wildcard system role, as
 * assignable without ever reading its real permissions, and it did so before
 * the null-caller guard even ran. `validateAssignableRole` still gets the
 * single-walk sharing it needs for the I7 short-circuit and to keep the
 * db.select call count/ordering routes/users.test.ts's mock queues assume —
 * it does so via the private `applyCeiling` helper below, not through this
 * exported function's signature.)
 */
export async function checkRolePermissionCeiling(
  callerPermissions: UserPermissions | null,
  role: Pick<AssignableRoleRow, 'id' | 'isSystem'>
): Promise<string | null> {
  return applyCeiling(callerPermissions, role, await getEffectiveRolePermissions(role.id));
}

/**
 * Behavior-preserving façade retained for routes/users.ts.
 *
 * ORDER IS LOAD-BEARING. The original resolved the ROLE's effective permissions
 * first and early-returned null on an empty set, only THEN touching
 * getCallerPermissions. Calling getCallerPermissions unconditionally would make
 * a permission-less role trigger a getUserPermissions resolution that never ran
 * before — which on the system-scope path opens a fresh system transaction
 * (services/permissions.ts:135). So: short-circuit FIRST, resolve the caller
 * SECOND.
 */
export async function validateAssignableRole(
  c: any,
  auth: AuthLike,
  role: Pick<AssignableRoleRow, 'id' | 'isSystem'>
): Promise<string | null> {
  const rolePermissionsForAssignment = await getEffectiveRolePermissions(role.id);
  if (rolePermissionsForAssignment.length === 0) {
    return null; // no caller resolution — matches the original's side effects exactly
  }
  const callerPermissions = await getCallerPermissions(c, auth);
  return applyCeiling(callerPermissions, role, rolePermissionsForAssignment);
}

/**
 * Minimal shape needed to rank-and-scope-check a target of a user-management
 * mutation (role assign, MFA reset, membership removal). `siteIds` mirrors
 * `organizationUsers.siteIds` — `null`/`undefined` means the target is
 * unrestricted within its org; present only for organization scope.
 */
export interface ManageableTarget {
  roleId: string;
  isSystem: boolean;
  siteIds?: string[] | null;
}

/**
 * Shared caller-vs-target check for every mutation that acts on an EXISTING
 * user (as opposed to `validateAssignableRole`, which ceilings a role being
 * newly assigned). Two independent checks, both must pass:
 *
 *  - Rank: the caller must hold every permission the target's CURRENT role
 *    carries (same ceiling walk as a role assignment — "outrank or equal").
 *    Without this, a lower-privileged admin could demote, MFA-reset or
 *    remove a higher-ranked admin even though they could never have been
 *    granted that admin's role themselves.
 *  - Scope (organization only): a site-restricted caller may act only on a
 *    target whose own site access is a non-null subset of the caller's.
 *    A site-restricted caller can never manage an unrestricted target, nor
 *    one holding a site outside the caller's own allowlist. Partner scope
 *    has no site axis, so this half is a no-op there.
 *
 * Returns an error message when the caller may not manage the target, or
 * `null` when allowed.
 */
export async function assertCanManageTarget(
  c: any,
  auth: AuthLike,
  scopeContext: ScopeContext,
  target: ManageableTarget
): Promise<string | null> {
  const callerPermissions = await getCallerPermissions(c, auth);

  if (scopeContext.scope === 'organization') {
    // No resolvable caller permissions fails closed (empty allowlist), same as
    // a malformed DB value — never treated as unrestricted.
    const allowed = callerPermissions
      ? normalizeSiteAllowlist(callerPermissions.allowedSiteIds)
      : ([] as readonly string[]);
    if (allowed !== undefined) {
      // Caller is site-restricted. A target with no site restriction of its
      // own (org-wide access) is always broader than any restricted caller.
      const targetSites = target.siteIds;
      if (!targetSites || targetSites.length === 0) {
        return 'Cannot manage a user outside your site access';
      }
      const allowedSet = new Set(allowed);
      const targetOutOfReach = targetSites.some((siteId) => !allowedSet.has(siteId));
      if (targetOutOfReach) {
        return 'Cannot manage a user outside your site access';
      }
    }
  }

  return checkRolePermissionCeiling(callerPermissions, { id: target.roleId, isSystem: target.isSystem });
}
