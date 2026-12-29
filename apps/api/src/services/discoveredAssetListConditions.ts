/**
 * The conditions of the discovered asset list, `GET /discovery/assets`
 * (`routes/discovery.ts`), on `discovered_assets`. The site summary's asset
 * count (`services/siteSummary.ts`, #14514 W08) builds its WHERE here too, so
 * the count and the list its link opens cannot disagree.
 *
 * Site isolation is app-layer (RLS does not enforce `allowedSiteIds`):
 * - a named site outside the caller's allowlist is refused (`site_denied`, the
 *   route's 403);
 * - with no site named, an empty allowlist matches nothing (`no_sites`, the
 *   route's empty list) and any other allowlist narrows to its sites.
 */
import { and, eq, inArray, type SQL } from 'drizzle-orm';
import { discoveredAssets } from '../db/schema';
import { canAccessSite, type UserPermissions } from './permissions';

type DiscoveredAssetRow = typeof discoveredAssets.$inferSelect;

export interface DiscoveredAssetListFilter {
  /** The organization the route resolved for the caller (`resolveOrgId`); null applies none. */
  orgId: string | null;
  siteId?: string;
  approvalStatus?: DiscoveredAssetRow['approvalStatus'];
  assetType?: DiscoveredAssetRow['assetType'];
  linkedDeviceId?: string;
}

export type DiscoveredAssetListWhere =
  | { kind: 'site_denied' }
  | { kind: 'no_sites' }
  | { kind: 'where'; where: SQL | undefined };

export function discoveredAssetListWhere(
  filter: DiscoveredAssetListFilter,
  perms: Pick<UserPermissions, 'allowedSiteIds'> | undefined,
): DiscoveredAssetListWhere {
  const conditions: SQL[] = [];
  if (filter.orgId) conditions.push(eq(discoveredAssets.orgId, filter.orgId));
  if (filter.siteId) {
    if (perms?.allowedSiteIds && !canAccessSite(perms, filter.siteId)) {
      return { kind: 'site_denied' };
    }
    conditions.push(eq(discoveredAssets.siteId, filter.siteId));
  } else if (perms?.allowedSiteIds) {
    if (perms.allowedSiteIds.length === 0) {
      return { kind: 'no_sites' };
    }
    conditions.push(inArray(discoveredAssets.siteId, perms.allowedSiteIds));
  }
  if (filter.approvalStatus) conditions.push(eq(discoveredAssets.approvalStatus, filter.approvalStatus));
  if (filter.assetType) conditions.push(eq(discoveredAssets.assetType, filter.assetType));
  if (filter.linkedDeviceId) conditions.push(eq(discoveredAssets.linkedDeviceId, filter.linkedDeviceId));
  return { kind: 'where', where: conditions.length ? and(...conditions) : undefined };
}
