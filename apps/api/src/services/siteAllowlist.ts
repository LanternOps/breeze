/**
 * The one rule for reading a site allowlist (`allowedSiteIds`) — #6790.
 *
 *  - `undefined` → unrestricted (partner/system scope, or an org user with no
 *    site restriction).
 *  - an array    → the allowlist, passed through unchanged (`[]` = no sites).
 *  - anything else (a raw DB `null`, a non-array) → an EMPTY allowlist: no
 *    sites.
 *
 * The declared type is `string[] | undefined`; `permissions.ts` turns a DB
 * `null` into `undefined` before building permissions, so the third case is an
 * invariant breach. It must fail CLOSED — a truthiness check (`if (!ids)
 * return unrestricted`) would silently widen a malformed value to every site.
 *
 * Only for the `string[] | undefined` contract of `UserPermissions` /
 * `AuthContext`. Some internal option types (e.g. `filterEngine`'s
 * `EvaluateFilterOptions.allowedSiteIds`) deliberately document `null` as
 * "no site narrowing"; do not route those through here.
 *
 * Leaf module with no imports so the auth middleware, permissions service and
 * AI-tool helpers can all share it without an import cycle.
 */
export function normalizeSiteAllowlist(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? (raw as string[]) : [];
}

/**
 * Build the AuthContext site-axis closure (`canAccessSite`). An `undefined`
 * allowlist means unrestricted — returns true for every site (partner/system
 * scope, or org users with no site restriction). A restricted caller is denied
 * for a null/undefined siteId (e.g. a device with no site assignment). An empty
 * allowlist denies all sites, matching `permissions.canAccessSite` semantics.
 *
 * Single source of truth for the closure, reused by the request path
 * (authMiddleware), the MCP API-key path (buildAuthFromApiKey) and the inbox
 * notices of alerts (notificationSenders/inAppSender.ts), so they never drift.
 * `middleware/auth.ts` re-exports it.
 */
export function siteAccessCheck(
  allowedSiteIds?: string[]
): (siteId: string | null | undefined) => boolean {
  // A malformed (non-array, e.g. null) allowlist denies every site (#6790).
  const allowed = normalizeSiteAllowlist(allowedSiteIds);
  return (siteId) => {
    if (allowed === undefined) return true;
    if (!siteId) return false;
    return allowed.includes(siteId);
  };
}
