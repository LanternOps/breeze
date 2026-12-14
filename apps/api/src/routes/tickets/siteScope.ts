import { and, eq, inArray, isNull, or, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { tickets, devices } from '../../db/schema';
import { siteAccessCheck } from '../../middleware/auth';
import type { AuthContext } from '../../middleware/auth';

/**
 * Site-axis (sub-org) device gate. `auth.allowedSiteIds` is only populated for
 * organization-scope users with a site restriction — everyone else passes.
 * A restricted caller is denied for a device with no site assignment
 * (matches siteAccessCheck semantics in middleware/auth.ts).
 *
 * This is a site gate, not an existence check: a nonexistent deviceId is
 * denied for restricted callers but passes for unrestricted ones — device
 * existence is enforced in the service layer.
 *
 * Exact-device axis (#6086 finding 6): a device-bound AI agent run carries
 * `auth.allowedDeviceIds`, and a device-LESS analysis run carries it with NO
 * `allowedSiteIds` at all — so the site check alone let both shapes reach a
 * SIBLING device's tickets/alerts. The device axis is checked FIRST and is
 * independent of the site axis (never `if (allowedSiteIds && …)`, which
 * silently no-ops for the device-less shape). It is a no-op for human
 * callers, who never carry `allowedDeviceIds`.
 */
export async function deviceInSiteScope(
  auth: Pick<AuthContext, 'allowedSiteIds' | 'allowedDeviceIds'>,
  deviceId: string,
): Promise<boolean> {
  if (auth.allowedDeviceIds && !auth.allowedDeviceIds.includes(deviceId)) return false;
  if (!auth.allowedSiteIds) return true;
  const rows = await db
    .select({ siteId: devices.siteId })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);
  return siteAccessCheck(auth.allowedSiteIds)(rows[0]?.siteId);
}

/**
 * By-id site gate for an ALERT (M3-D6). The exact-device axis binds the
 * alert's device exactly as {@link deviceInSiteScope}; the site axis follows
 * the alert's OWNING site — its topology site when it is a site-owned topology
 * policy alert (whose origin device is provenance only and may since have
 * moved site or org), else its device's current site.
 */
export async function alertInSiteScope(
  auth: Pick<AuthContext, 'allowedSiteIds' | 'allowedDeviceIds'>,
  alert: { deviceId: string | null; topologySiteId: string | null },
): Promise<boolean> {
  if (auth.allowedDeviceIds && (!alert.deviceId || !auth.allowedDeviceIds.includes(alert.deviceId))) return false;
  if (alert.topologySiteId) {
    return auth.allowedSiteIds ? siteAccessCheck(auth.allowedSiteIds)(alert.topologySiteId) : true;
  }
  return alert.deviceId ? deviceInSiteScope(auth, alert.deviceId) : auth.allowedSiteIds === undefined;
}

/**
 * Site-axis filter for a batch of alert-like rows. Mirrors the alert list
 * narrowing (`alerts.ts` GET /): a site-restricted caller sees alerts owned by
 * their allowed topology sites or devices in their allowed sites; alerts
 * on out-of-site devices (or devices that no longer exist) are dropped.
 * Unrestricted callers (partner/system scope, or org users with no site
 * restriction) get the input back unchanged.
 *
 * Uses a single batched device→site lookup rather than an IN-subquery so the
 * same JS predicate is reused by the in-memory correlation grouping and the
 * bulk endpoint, and so it evaluates the site axis (which RLS does NOT enforce)
 * uniformly across both call sites.
 */
export async function filterAlertsBySiteScope<T extends { deviceId: string | null; topologySiteId: string | null }>(
  auth: Pick<AuthContext, 'allowedSiteIds'> & { orgId?: string | null },
  rows: T[],
): Promise<T[]> {
  const allowed = auth.allowedSiteIds;
  if (!allowed) return rows;

  // A site-owned topology alert (M3-D6) is gated by its topology site alone;
  // its origin device is provenance and is never looked up for the site axis.
  const deviceIds = [...new Set(rows
    .filter((row) => !row.topologySiteId)
    .map((row) => row.deviceId)
    .filter((id): id is string => Boolean(id)))];
  const deviceSites = new Map<string, string | null>();
  if (deviceIds.length > 0) {
    // Belt-and-suspenders org scope on the device lookup (mirrors alerts.ts:186):
    // RLS already confines breeze_app to accessible orgs, but pinning orgId here
    // means a cross-org device id can never resolve to a same-site match. A site-
    // restricted caller is always organization scope, so auth.orgId is present.
    const deviceWhere = auth.orgId
      ? and(inArray(devices.id, deviceIds), eq(devices.orgId, auth.orgId))
      : inArray(devices.id, deviceIds);
    const deviceRows = await db
      .select({ id: devices.id, siteId: devices.siteId })
      .from(devices)
      .where(deviceWhere);
    for (const device of deviceRows) {
      deviceSites.set(device.id, device.siteId ?? null);
    }
  }

  const allowSite = siteAccessCheck(allowed);
  return rows.filter((row) => {
    if (row.topologySiteId) return allowSite(row.topologySiteId);
    // Org-level alerts have no site ownership and require unrestricted access.
    if (!row.deviceId) return false;
    return allowSite(deviceSites.get(row.deviceId) ?? null);
  });
}

/**
 * Site-axis list condition (spec §7): device-bound tickets are limited to
 * devices in the caller's allowed sites; deviceless (org-level) tickets stay
 * visible. Uses an IN-subquery on devices instead of a join so the same
 * condition works for the list, count, and stats queries unchanged. Empty
 * allowlist = deviceless tickets only. Returns undefined for unrestricted
 * callers (partner/system scope, or org users without a site restriction).
 * Exported for direct unit testing of the tri-state contract.
 */
export function ticketSiteScopeCondition(auth: Pick<AuthContext, 'allowedSiteIds'>): SQL | undefined {
  const allowed = auth.allowedSiteIds;
  if (!allowed) return undefined;
  if (allowed.length === 0) return isNull(tickets.deviceId);
  return or(
    isNull(tickets.deviceId),
    inArray(
      tickets.deviceId,
      db.select({ id: devices.id }).from(devices).where(inArray(devices.siteId, allowed))
    )
  )!;
}

/**
 * The reach of the `manage_tickets` list action (aiToolsTicketing.ts) as WHERE
 * fragments: never a soft-deleted ticket, the caller's org condition, the site
 * axis ({@link ticketSiteScopeCondition}) and the exact-device axis of a
 * device-bound run (deviceless tickets stay visible on both, as there). The
 * list action and Wisp's standing state (#11677) both read through this, so
 * what Wisp is told about and what its tool would list cannot drift.
 *
 * `auth.orgCondition` is undefined for a system-scope auth: a caller running
 * in system DB context must add its own explicit org list.
 */
export function ticketListReachConditions(auth: AuthContext): SQL[] {
  const conditions: SQL[] = [isNull(tickets.deletedAt)];
  const orgCond = auth.orgCondition(tickets.orgId);
  if (orgCond) conditions.push(orgCond);
  const scope = ticketCounterpartScopeCondition(auth);
  if (scope) conditions.push(scope);
  return conditions;
}

/**
 * The visibility getScopedTicketOr404 applies to ONE ticket, as a list
 * condition on the other end of a ticket link: the site axis, plus the
 * exact-device axis of a device-bound AI run (allowedDeviceIds), which
 * {@link ticketSiteScopeCondition} does not cover. Deviceless tickets stay
 * visible on both axes, as there. Shared by GET /tickets/:id/links and the
 * manage_tickets `list_links` action so the two cannot drift.
 */
export function ticketCounterpartScopeCondition(auth: Pick<AuthContext, 'allowedSiteIds' | 'allowedDeviceIds'>): SQL | undefined {
  const site = ticketSiteScopeCondition(auth);
  const allowed = auth.allowedDeviceIds;
  if (!allowed) return site;
  const device = allowed.length === 0
    ? isNull(tickets.deviceId)
    : or(isNull(tickets.deviceId), inArray(tickets.deviceId, allowed))!;
  return site ? and(site, device) : device;
}
