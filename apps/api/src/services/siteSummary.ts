/**
 * Site record Overview counts (#14514 W08), behind `GET /orgs/sites/:id/summary`
 * (`routes/siteSummary.ts`). The response type is `SiteSummary` in
 * `@breeze/shared` (`packages/shared/src/types/siteSummary.ts`).
 *
 * Each section equals the row total of the list its link opens, because each
 * is built from that list's own definition, never a copy of its conditions:
 *
 * - devices: the device list (`runDeviceListQuery`, `POST /devices/query`) with
 *   the Devices tab's query: the site's organization, `siteId equals`, every
 *   class, default settings. Its per-class counts are the class segment's.
 * - alerts: `GET /alerts?siteId=&status=active,acknowledged`: the owning-site
 *   predicate with the organization-qualified device join
 *   (`alertOwnedBySiteCondition`, `alertDevicesJoinOn`), plus the list's
 *   site-scope predicate for a site-restricted caller.
 * - discoveredAssets: `GET /discovery/assets?orgId=&siteId=`
 *   (`discoveredAssetListWhere`).
 * - policies: `GET /configuration-policies/assignments/target?level=site`
 *   (`listVisibleAssignmentsForTarget`), after its visibility filter.
 *
 * Every section is constrained to the site's organization as well as the site
 * (policies through their target: the site itself, which lives in one
 * organization). A section is computed only when the caller holds the
 * permission its list enforces, and is absent otherwise, never zero. A failing
 * section rejects the whole summary: no section is dropped or zeroed silently.
 *
 * The caller resolves and access-checks the site first (organization access,
 * site allowlist), and calls this inside the request's DB access context, so
 * every read runs under RLS.
 */
import { and, inArray, sql } from 'drizzle-orm';
import type { SiteSummary } from '@breeze/shared';
import { db } from '../db';
import { alerts, devices, discoveredAssets } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { alertDevicesJoinOn, alertOwnedBySiteCondition, alertSiteScopeCondition } from '../routes/alerts/helpers';
import { listVisibleAssignmentsForTarget } from './configPolicyTargetAssignments';
import { discoveredAssetListWhere } from './discoveredAssetListConditions';
import { runDeviceListQuery } from './deviceListQuery/run';
import { hasPermission, PERMISSIONS, type UserPermissions } from './permissions';

export type { SiteSummary } from '@breeze/shared';

export interface SummarySite {
  id: string;
  orgId: string;
}

/** The alert statuses the site's "open" count and its link (`status=active,acknowledged`) cover. */
const OPEN_ALERT_STATUSES = ['active', 'acknowledged'] as const;

/**
 * Postgres `count(*)` arrives as a string, and always as one row. A missing or
 * non-numeric value is a failure, never a zero: it fails the whole read.
 */
function toCount(value: unknown, what: string): number {
  const n = value === null || value === undefined ? Number.NaN : Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Site summary: ${what} is not a count`);
  return n;
}

async function deviceCounts(site: SummarySite, auth: AuthContext, permissions: UserPermissions): Promise<NonNullable<SiteSummary['devices']>> {
  const { classCounts } = await runDeviceListQuery(auth, permissions, {
    scope: { orgIds: [site.orgId] },
    class: 'all',
    filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: site.id }] },
    page: 1,
    pageSize: 10,
  }, { countOnly: true });
  if (!classCounts) throw new Error(`Site summary: the device list returned no class counts for site ${site.id}`);
  return { agent: classCounts.agent, network: classCounts.network, manual: classCounts.manual };
}

async function alertCounts(site: SummarySite, permissions: UserPermissions): Promise<NonNullable<SiteSummary['alerts']>> {
  const [row] = await db
    .select({
      open: sql<string>`count(*)`,
      critical: sql<string>`count(*) filter (where ${alerts.severity} = 'critical')`,
      high: sql<string>`count(*) filter (where ${alerts.severity} = 'high')`,
    })
    .from(alerts)
    .leftJoin(devices, alertDevicesJoinOn())
    .where(and(
      alertOwnedBySiteCondition(site),
      inArray(alerts.status, [...OPEN_ALERT_STATUSES]),
      alertSiteScopeCondition(permissions.allowedSiteIds),
    ));
  return { open: toCount(row?.open, 'alerts.open'), critical: toCount(row?.critical, 'alerts.critical'), high: toCount(row?.high, 'alerts.high') };
}

async function discoveredAssetCount(site: SummarySite, permissions: UserPermissions): Promise<NonNullable<SiteSummary['discoveredAssets']>> {
  const listWhere = discoveredAssetListWhere({ orgId: site.orgId, siteId: site.id }, permissions);
  // The caller checked the site against the allowlist, so this is unreachable;
  // failing loudly beats a count of rows the list would refuse to show.
  if (listWhere.kind !== 'where') throw new Error(`Discovered asset list refused an access-checked site (${listWhere.kind})`);
  const [row] = await db
    .select({ total: sql<string>`count(*)` })
    .from(discoveredAssets)
    .where(listWhere.where);
  return { total: toCount(row?.total, 'discoveredAssets.total') };
}

/**
 * The summary of an access-checked site. Sections run one after another on the
 * request's transaction (never in parallel: they share one connection).
 */
export async function buildSiteSummary(
  site: SummarySite,
  auth: AuthContext,
  permissions: UserPermissions,
): Promise<SiteSummary> {
  const summary: SiteSummary = { siteId: site.id, orgId: site.orgId };
  const can = (grant: { resource: string; action: string }) => hasPermission(permissions, grant.resource, grant.action);

  const devicesRead = can(PERMISSIONS.DEVICES_READ);
  if (devicesRead) {
    summary.devices = await deviceCounts(site, auth, permissions);
  }
  if (can(PERMISSIONS.ALERTS_READ)) {
    summary.alerts = await alertCounts(site, permissions);
  }
  if (devicesRead) {
    summary.discoveredAssets = await discoveredAssetCount(site, permissions);
    const policies = await listVisibleAssignmentsForTarget(auth, 'site', site.id);
    // The Policies tab answers 403 to this caller (an exact-device credential:
    // `authorizeAssignmentTarget` refuses a site target), so it has no list to
    // count: absent, as without permission. Not a failure: it is the same
    // authorization decision the tab makes, with no read behind it.
    if (policies.ok) summary.policies = { assignedHere: policies.rows.length };
  }
  return summary;
}
