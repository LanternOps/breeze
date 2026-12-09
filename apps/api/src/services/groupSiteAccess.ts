import { canAccessSite, type UserPermissions } from './permissions';

/**
 * Site-axis gate for an existing device group. RLS only defends the org axis, so a
 * site-restricted org user could otherwise read or mutate a group bound to a
 * site outside their allowlist (same org). Org-wide groups (siteId null) fail
 * closed for site-restricted callers. Empty/unset allowlist (partner/system
 * scope) = full access.
 *
 * The one rule for "can this caller reach this group": the group routes, the
 * saved-filter routes and the backup SLA config reads all apply it.
 */
export function groupSiteAllowed(
  group: { siteId: string | null },
  perms: UserPermissions | undefined
): boolean {
  if (!perms?.allowedSiteIds) return true;
  return typeof group.siteId === 'string' && canAccessSite(perms, group.siteId);
}
