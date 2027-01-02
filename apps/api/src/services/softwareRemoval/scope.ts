/**
 * Who a removal may reach (#8959 W3a): the organizations the caller asked for
 * (one, or every organization they can reach), and the devices in them that
 * report the title. Runs in the request's DB context, so RLS applies on top.
 *
 * Site is an app-layer-only authorization axis (RLS does not defend it). For a
 * caller with a site ceiling the candidate query itself is limited to their
 * sites, so the preview covers only the sites the caller can manage: devices
 * elsewhere are never loaded, listed, sampled or counted.
 *
 * Under a site (`siteId`, the inventory's site scope chip, #14786) the scope is
 * narrowed to that one site: devices whose CURRENT site is another one are
 * outside it exactly as they are for a caller limited to that site.
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { devices, sites, softwareInventory } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { canAccessSite, type UserPermissions } from '../permissions';
import { canMutateOrgWideGovernance } from '../siteCeilingAccess';
import type { SoftwareInventoryRow } from '../softwarePolicyService';
import { notParkedDeviceCondition } from '../unassignedPool/selectorPredicate';
import { machineWideSoftware } from '../softwareInventoryScope';

export interface RemovalTitle {
  name: string;
  vendor?: string;
}

export interface RemovalScope {
  /** Device org filter: one requested organization, or every organization the caller can reach. */
  orgCondition: SQL | undefined;
  /** The caller's site ceiling; null when the caller has none. An empty list reaches no device. */
  allowedSiteIds: string[] | null;
  /**
   * The caller may change organization-wide settings (`canMutateOrgWideGovernance`):
   * no site ceiling and no exact-device ceiling. Keep removing needs it, so the
   * preview offers its coverage only when it is true.
   */
  orgWideGovernance: boolean;
}

export type RemovalScopeResult = RemovalScope | { error: string; status: 403 };

export function resolveRemovalScope(
  auth: AuthContext,
  perms: Pick<UserPermissions, 'allowedSiteIds'> | undefined,
  requestedOrgId?: string,
): RemovalScopeResult {
  if (requestedOrgId && !auth.canAccessOrg(requestedOrgId)) {
    return { error: 'Access to this organization denied', status: 403 };
  }
  return {
    orgCondition: requestedOrgId ? eq(devices.orgId, requestedOrgId) : auth.orgCondition(devices.orgId),
    allowedSiteIds: perms?.allowedSiteIds ?? null,
    orgWideGovernance: canMutateOrgWideGovernance(auth),
  };
}

export type RemovalSiteRefusal =
  | { error: string; code: 'SOFTWARE_REMOVAL_SITE_DENIED'; status: 403 }
  | { error: string; code: 'SOFTWARE_REMOVAL_SITE_NOT_FOUND'; status: 404 };

/**
 * Narrows a resolved scope to one site (#14786). A site outside the caller's
 * site ceiling is refused with 403 before any read. The site is then read under
 * the request's DB context, so RLS decides whether it is visible; no row, an
 * organization the caller cannot reach, or a site of another organization than
 * the requested one is 404. The narrowed scope pins both the organization and
 * the site to the site's own, so a site id can never widen the reach.
 */
export async function narrowRemovalScopeToSite(
  scope: RemovalScope,
  auth: AuthContext,
  siteId: string,
  requestedOrgId?: string,
): Promise<{ scope: RemovalScope; orgId: string } | RemovalSiteRefusal> {
  if (!canAccessSite({ allowedSiteIds: scope.allowedSiteIds ?? undefined }, siteId)) {
    return { error: 'Access to this site denied', code: 'SOFTWARE_REMOVAL_SITE_DENIED', status: 403 };
  }
  const [site] = await db
    .select({ id: sites.id, orgId: sites.orgId })
    .from(sites)
    .where(eq(sites.id, siteId))
    .limit(1);
  if (!site || !auth.canAccessOrg(site.orgId) || (requestedOrgId && requestedOrgId !== site.orgId)) {
    return { error: 'Site not found', code: 'SOFTWARE_REMOVAL_SITE_NOT_FOUND', status: 404 };
  }
  return {
    scope: { ...scope, orgCondition: eq(devices.orgId, site.orgId), allowedSiteIds: [site.id] },
    orgId: site.orgId,
  };
}

/**
 * The posted ids a caller with a site ceiling (or under a site) can see in
 * their sites; null when the scope has no ceiling, so nothing is outside it.
 * The same rule the remove route refuses on (`run.ts` postedIdsOutsideSites):
 * an id the caller cannot see at all counts as outside, like one of another site.
 */
export async function removalIdsInSites(scope: RemovalScope, deviceIds: readonly string[]): Promise<Set<string> | null> {
  if (!scope.allowedSiteIds) return null;
  if (scope.allowedSiteIds.length === 0 || deviceIds.length === 0) return new Set();
  const conditions: SQL[] = [inArray(devices.id, [...deviceIds]), inArray(devices.siteId, scope.allowedSiteIds)];
  if (scope.orgCondition) conditions.push(scope.orgCondition);
  const rows = await db.select({ id: devices.id }).from(devices).where(and(...conditions));
  return new Set(rows.map((r) => r.id));
}

/** One device that reports the title, with every inventory row it has under that name. */
export interface RemovalCandidate {
  deviceId: string;
  orgId: string;
  siteId: string;
  hostname: string;
  status: string;
  /** Distinct reported versions of the title on this device; empty when none is reported. */
  versions: string[];
  /** The device's inventory rows that are the title (name, and vendor when one was asked for). */
  rows: SoftwareInventoryRow[];
  /**
   * The device also reports the same name from another vendor. The uninstall
   * command carries no vendor and the agent matches by name, so removing it
   * could remove the other product.
   */
  ambiguous: boolean;
}

const vendorKey = (vendor: string | null | undefined) => (vendor ?? '').trim().toLowerCase();

/**
 * Devices in scope that report the title. Ephemeral (Quick Support) devices,
 * devices parked in a holding organization and, for a caller with a site
 * ceiling, devices outside their sites are left out; decommissioned devices
 * are returned and skipped by classification, so they are counted. Network
 * and manual assets have no inventory rows, so they never appear.
 *
 * With `deviceIds`, only those devices are read (the confirm path).
 */
export async function loadRemovalCandidates(
  scope: RemovalScope,
  title: RemovalTitle,
  opts: { deviceIds?: readonly string[] } = {},
): Promise<RemovalCandidate[]> {
  if (opts.deviceIds && opts.deviceIds.length === 0) return [];
  if (scope.allowedSiteIds && scope.allowedSiteIds.length === 0) return [];

  const conditions: SQL[] = [
    sql`lower(${softwareInventory.name}) = lower(${title.name})`,
    eq(devices.isEphemeral, false),
    notParkedDeviceCondition(),
    machineWideSoftware(),
  ];
  if (scope.orgCondition) conditions.push(scope.orgCondition);
  if (scope.allowedSiteIds) conditions.push(inArray(devices.siteId, scope.allowedSiteIds));
  if (opts.deviceIds) conditions.push(inArray(devices.id, [...opts.deviceIds]));

  const rows = await db
    .select({
      deviceId: devices.id,
      orgId: devices.orgId,
      siteId: devices.siteId,
      hostname: devices.hostname,
      status: devices.status,
      name: softwareInventory.name,
      vendor: softwareInventory.vendor,
      version: softwareInventory.version,
      catalogId: softwareInventory.catalogId,
    })
    .from(softwareInventory)
    .innerJoin(devices, eq(softwareInventory.deviceId, devices.id))
    .where(and(...conditions));

  const wantedVendor = title.vendor ? vendorKey(title.vendor) : null;
  const byDevice = new Map<string, RemovalCandidate & { vendors: Set<string> }>();
  for (const row of rows) {
    let entry = byDevice.get(row.deviceId);
    if (!entry) {
      entry = {
        deviceId: row.deviceId,
        orgId: row.orgId,
        siteId: row.siteId,
        hostname: row.hostname,
        status: row.status,
        versions: [],
        rows: [],
        ambiguous: false,
        vendors: new Set(),
      };
      byDevice.set(row.deviceId, entry);
    }
    entry.vendors.add(vendorKey(row.vendor));
    if (wantedVendor !== null && vendorKey(row.vendor) !== wantedVendor) continue;
    entry.rows.push({ name: row.name, vendor: row.vendor, version: row.version, catalogId: row.catalogId });
    if (row.version && !entry.versions.includes(row.version)) entry.versions.push(row.version);
  }

  const candidates: RemovalCandidate[] = [];
  for (const { vendors, ...entry } of byDevice.values()) {
    // A device that reports the name only from another vendor does not have the title.
    if (entry.rows.length === 0) continue;
    entry.versions.sort();
    candidates.push({ ...entry, ambiguous: vendors.size > 1 });
  }
  return candidates;
}
