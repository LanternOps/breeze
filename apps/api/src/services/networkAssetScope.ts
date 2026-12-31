/**
 * Which network assets a caller sees (#15695). The printer reads resolve their scope here, and the reads of the network
 * asset list are built on both functions.
 *
 * `resolveNetworkAssetScope` answers for the request: refused, restricted to nothing, or a scope.
 * `networkAssetScopeCondition` turns that scope into the condition on `discovered_assets` that every statement of the
 * read carries. A caller's own filter is added to it with AND, so it can only narrow.
 *
 * Organizations come from `resolveAnalyticsOrgScope`, which keeps a partner's full reach when no org is selected (the
 * default view of the pages) and only ever narrows with `orgId`. System scope must name an org, or the scan would cover
 * every tenant. A site-restricted caller is ALWAYS narrowed to its sites (canAccessSite for an explicit `siteId`, the
 * allow-list otherwise). An empty allow-list is `restrictedToNothing`: the route answers empty, never everything.
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { discoveredAssets } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { resolveAnalyticsOrgScope } from '../routes/analyticsQueryScope';
import type { PrinterReadScope } from './networkPrinterFleet';
import { canAccessSite, type UserPermissions } from './permissions';
import { normalizeSiteAllowlist } from './siteAllowlist';

export type NetworkAssetScope = PrinterReadScope;

export type ResolvedNetworkAssetScope =
  | { ok: true; scope: NetworkAssetScope; restrictedToNothing: boolean }
  | { ok: false; status: 400 | 403; error: string };

export function resolveNetworkAssetScope(
  auth: AuthContext,
  permissions: UserPermissions | undefined,
  query: { orgId?: string; siteId?: string },
): ResolvedNetworkAssetScope {
  const org = resolveAnalyticsOrgScope(auth, query.orgId);
  if (!org.ok) return { ok: false, status: org.status, error: org.error };
  if (auth.scope === 'system' && !org.orgId) {
    return { ok: false, status: 400, error: 'orgId is required for system scope' };
  }
  // Fail closed on a malformed allow-list (non-array counts as no sites), the repo rule in siteAllowlist.ts.
  const normalized = normalizeSiteAllowlist(permissions?.allowedSiteIds);
  const allowedSiteIds = normalized ? [...normalized] : undefined;
  if (query.siteId && allowedSiteIds && !canAccessSite(permissions!, query.siteId)) {
    return { ok: false, status: 403, error: 'Access to this site denied' };
  }
  return {
    ok: true,
    scope: { orgCondition: org.orgCondition, orgId: org.orgId, siteId: query.siteId ?? null, allowedSiteIds },
    restrictedToNothing: Array.isArray(allowedSiteIds) && allowedSiteIds.length === 0,
  };
}

/**
 * The one condition on `discovered_assets`: organization, site, the caller's sites. Every statement of the asset list
 * reads carries it. A statement that also reads another table with an organization of its own (a profile, an
 * enrollment, a check) joins that table within the asset's organization as well; this condition limits the asset only.
 * Printers builds the same predicates in `networkPrinterFleet.ts`, and the integration test holds the two together.
 *
 * Fails closed: a scope that yields no organization at all throws, and an empty allow-list matches nothing.
 */
export function networkAssetScopeCondition(scope: NetworkAssetScope): SQL {
  const orgCondition = scope.orgCondition(discoveredAssets.orgId);
  if (!orgCondition && !scope.orgId) throw new Error('network asset read requires an org scope');
  return and(
    orgCondition,
    scope.orgId ? eq(discoveredAssets.orgId, scope.orgId) : undefined,
    scope.siteId ? eq(discoveredAssets.siteId, scope.siteId) : undefined,
    scope.allowedSiteIds && (scope.allowedSiteIds.length > 0
      ? inArray(discoveredAssets.siteId, scope.allowedSiteIds)
      : sql`false`),
  )!;
}
