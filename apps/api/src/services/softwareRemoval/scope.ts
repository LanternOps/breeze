/**
 * Who a removal may reach (#8959 W3a): the organizations the caller asked for
 * (one, or every organization they can reach), and the devices in them that
 * report the title. Runs in the request's DB context, so RLS applies on top.
 *
 * Site is an app-layer-only authorization axis (RLS does not defend it). For a
 * caller with a site ceiling the candidate query itself is limited to their
 * sites, so the preview covers only the sites the caller can manage: devices
 * elsewhere are never loaded, listed, sampled or counted.
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { devices, softwareInventory } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import type { UserPermissions } from '../permissions';
import type { SoftwareInventoryRow } from '../softwarePolicyService';
import { notParkedDeviceCondition } from '../unassignedPool/selectorPredicate';

export interface RemovalTitle {
  name: string;
  vendor?: string;
}

export interface RemovalScope {
  /** Device org filter: one requested organization, or every organization the caller can reach. */
  orgCondition: SQL | undefined;
  /** The caller's site ceiling; null when the caller has none. An empty list reaches no device. */
  allowedSiteIds: string[] | null;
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
  };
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
