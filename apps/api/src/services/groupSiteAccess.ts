import { canAccessSite, type UserPermissions } from './permissions';

/**
 * Site-axis gate for an existing device group. RLS only defends the org axis, so a
 * site-restricted org user could otherwise read or mutate a group bound to a
 * site outside their allowlist (same org). Org-wide groups (siteId null) fail
 * closed for site-restricted callers. Empty/unset allowlist (partner/system
 * scope) = full access.
 *
 * Shared by the group routes, the saved-filter routes, the backup SLA config
 * reads and what a refusal discloses (`groupRefusalDisclosure.ts`), so a group one of them hides is hidden by the others too.
 */
export function groupSiteAllowed(
  group: { siteId: string | null },
  perms: Pick<UserPermissions, 'allowedSiteIds'> | undefined
): boolean {
  if (!perms?.allowedSiteIds) return true;
  return typeof group.siteId === 'string' && canAccessSite(perms, group.siteId);
}
