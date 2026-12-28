import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, eq, or, sql, desc, gte, lte, inArray, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import {
  devices,
  deviceHardware,
  alerts,
  alertRules,
  softwareInventory
} from '../../db/schema';
import { authMiddleware, requirePermission, requireScope, type AuthContext } from '../../middleware/auth';
import { installedTitleColumns, installedTitleGroup } from '../../services/installedSoftwareRows';
import { latest, reportRange, sampleAverages, type TenantScope } from '../../services/metricsStore';
import { PERMISSIONS } from '../../services/permissions';
import {
  resolveRequestReportAuthority,
  resolveRequestReportAuthorityMap,
  type OrgAxisLiveSiteScopeV1,
} from '../../services/siteScope';
import { ensureOrgAccess, getOrgIdsForAuth } from './helpers';
import { dataQuerySchema } from './schemas';
import { alertOwningSiteIdSql } from '../alerts/helpers';

import { notParkedDeviceCondition } from '../../services/unassignedPool/selectorPredicate';
export const dataRoutes = new Hono();

dataRoutes.use('*', authMiddleware);

/** Zero-safe alerts-summary payload, returned before any database call. */
function emptyAlertsSummary() {
  return {
    data: { bySeverity: {}, byStatus: {}, byDay: [], topRules: [] },
    total: 0
  };
}

function normalizeSiteIdList(siteIds: readonly string[]): string[] {
  return [...new Set(siteIds)].sort((left, right) => left.localeCompare(right));
}

/**
 * Alert site condition for one exact-organization live scope, on the alert's
 * OWNING site (a topology policy alert's topology site, M3-D6, else its
 * device's current site). `unrestricted` adds no predicate; `restricted`
 * binds its normalized UUIDs. Queries left-join devices.
 */
function alertsDeviceSiteCondition(scope: OrgAxisLiveSiteScopeV1): SQL | undefined {
  return scope.kind === 'restricted'
    ? inArray(alertOwningSiteIdSql(), normalizeSiteIdList(scope.siteIds))
    : undefined;
}

/**
 * One parameterized predicate of `(alerts.org_id = orgX AND
 * siteCondition(scopeX))` branches for a partner multi-organization request.
 * Denied and restricted-empty organizations get no branch at all, so an empty
 * scope list returns `null` and the caller must answer zero-safe without
 * querying. One organization's site set is never applied to another's rows.
 */
function alertsMultiOrgDeviceCondition(
  scopes: readonly OrgAxisLiveSiteScopeV1[]
): SQL | null {
  const scopesByOrgId = new Map<string, OrgAxisLiveSiteScopeV1>();
  for (const scope of scopes) {
    if (scope.kind === 'restricted' && scope.siteIds.length === 0) continue;
    if (!scopesByOrgId.has(scope.orgId)) scopesByOrgId.set(scope.orgId, scope);
  }

  const branches = [...scopesByOrgId.values()]
    .sort((left, right) => left.orgId.localeCompare(right.orgId))
    .map((scope) => {
      // The ALERT's org: a site-owned topology alert stays in its site's org
      // even after its origin device moved org.
      const orgCondition = eq(alerts.orgId, scope.orgId);
      const siteCondition = alertsDeviceSiteCondition(scope);
      return siteCondition ? and(orgCondition, siteCondition)! : orgCondition;
    });

  if (branches.length === 0) return null;
  return branches.length === 1 ? branches[0]! : or(...branches)!;
}

function scopeAdmitsSite(scope: OrgAxisLiveSiteScopeV1, siteId: string): boolean {
  return scope.kind === 'unrestricted' || scope.siteIds.includes(siteId);
}

/** `(org = X AND site in X's list)` branches over devices, one per organization scope. */
function devicesInScopes(scopes: readonly OrgAxisLiveSiteScopeV1[]): SQL {
  const branches = scopes.map((scope) => and(
    eq(devices.orgId, scope.orgId),
    scope.kind === 'restricted' ? inArray(devices.siteId, normalizeSiteIdList(scope.siteIds)) : undefined,
  )!);
  return branches.length === 1 ? branches[0]! : or(...branches)!;
}

type ReportDeviceScope =
  | { kind: 'denied'; error: string }
  | { kind: 'empty' }
  | {
      kind: 'allowed';
      /** Null is a system caller naming no organization, which is not limited. */
      scopes: OrgAxisLiveSiteScopeV1[] | null;
    };

/**
 * The caller's live site scope in each organization a device report covers,
 * from the same report authority `/data/alerts-summary` uses.
 *
 * The route checks organization access itself, before calling this. This only
 * resolves the scope: `reportDeviceConditions` applies it.
 */
async function resolveReportDeviceScope(
  auth: AuthContext,
  query: { orgId?: string; siteId?: string },
  orgIds: readonly string[] | null,
): Promise<ReportDeviceScope> {
  const { siteId } = query;
  let scopes: OrgAxisLiveSiteScopeV1[] | null = null;
  const exactOrgId =
    query.orgId ?? (auth.scope === 'organization' ? auth.orgId ?? undefined : undefined);

  if (exactOrgId) {
    const result = await resolveRequestReportAuthority(auth, exactOrgId, 'export');
    if (result.ok) {
      const { scope } = result.authority;
      if (scope.kind === 'legacy_unscoped' || scope.kind === 'partner_wide') {
        return { kind: 'denied', error: 'Access to this organization denied' };
      }
      scopes = [scope];
    } else if (result.reason === 'empty_scope') {
      scopes = [];
    } else {
      return { kind: 'denied', error: 'Access to this organization denied' };
    }
  } else if (auth.scope === 'partner') {
    scopes = [];
    for (const result of (await resolveRequestReportAuthorityMap(auth, orgIds ?? [], 'export')).values()) {
      if (!result.ok) continue;
      const { scope } = result.authority;
      if (scope.kind === 'legacy_unscoped' || scope.kind === 'partner_wide') continue;
      scopes.push(scope);
    }
  } else if (auth.scope === 'organization') {
    // Organization token without an organization: nothing is authorized.
    scopes = [];
  }

  if (scopes) {
    if (siteId && !scopes.some((scope) => scopeAdmitsSite(scope, siteId))) {
      return { kind: 'denied', error: 'Device not found or access denied' };
    }
    scopes = scopes.filter((scope) => scope.kind === 'unrestricted' || scope.siteIds.length > 0);
    if (scopes.length === 0) return { kind: 'empty' };
  }
  return { kind: 'allowed', scopes };
}

/** The resolved scope and the requested site, as predicates over `devices`. */
function reportDeviceConditions(scopes: readonly OrgAxisLiveSiteScopeV1[] | null, siteId?: string): SQL[] {
  return [
    ...(scopes ? [devicesInScopes(scopes)] : []),
    ...(siteId ? [eq(devices.siteId, siteId)] : []),
  ];
}

function emptyMetricsData() {
  return {
    data: {
      averages: { cpu: 0, ram: 0, disk: 0 },
      topCpu: [],
      topRam: [],
      topDisk: []
    }
  };
}

// GET /reports/data/device-inventory - Device inventory data
dataRoutes.get(
  '/data/device-inventory',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_EXPORT.resource, PERMISSIONS.REPORTS_EXPORT.action),
  zValidator('query', dataQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    const orgIds = await getOrgIdsForAuth(auth);
    if (orgIds !== null && orgIds.length === 0) {
      return c.json({ data: [], total: 0 });
    }

    // Build conditions. Ephemeral Quick Support devices sit in the hidden
    // 'quick_support' org, which deliberately stays inside accessibleOrgIds so
    // RLS lets a tech reach their own session — every report enumeration in
    // this file has to exclude them explicitly.
    const conditions: SQL[] = [eq(devices.isEphemeral, false), notParkedDeviceCondition()];

    if (query.orgId) {
      const hasAccess = await ensureOrgAccess(query.orgId, auth);
      if (!hasAccess) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
      conditions.push(eq(devices.orgId, query.orgId));
    } else if (orgIds) {
      conditions.push(inArray(devices.orgId, orgIds));
    }

    const deviceScope = await resolveReportDeviceScope(auth, query, orgIds);
    if (deviceScope.kind === 'denied') {
      return c.json({ error: deviceScope.error }, 403);
    }
    if (deviceScope.kind === 'empty') {
      return c.json({ data: [], total: 0 });
    }
    conditions.push(...reportDeviceConditions(deviceScope.scopes, query.siteId));

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    const limit = Math.min(1000, Number.parseInt(query.limit ?? '100', 10) || 100);
    const offset = Number.parseInt(query.offset ?? '0', 10) || 0;

    // Get device inventory with hardware info
    const deviceList = await db
      .select({
        id: devices.id,
        hostname: devices.hostname,
        displayName: devices.displayName,
        osType: devices.osType,
        osVersion: devices.osVersion,
        architecture: devices.architecture,
        agentVersion: devices.agentVersion,
        status: devices.status,
        lastSeenAt: devices.lastSeenAt,
        enrolledAt: devices.enrolledAt,
        tags: devices.tags,
        siteId: devices.siteId,
        cpuModel: deviceHardware.cpuModel,
        cpuCores: deviceHardware.cpuCores,
        ramTotalMb: deviceHardware.ramTotalMb,
        diskTotalGb: deviceHardware.diskTotalGb,
        manufacturer: deviceHardware.manufacturer,
        model: deviceHardware.model,
        serialNumber: deviceHardware.serialNumber,
        productSku: deviceHardware.productSku
      })
      .from(devices)
      .leftJoin(deviceHardware, eq(devices.id, deviceHardware.deviceId))
      .where(whereCondition)
      .orderBy(desc(devices.lastSeenAt), desc(devices.id))
      .limit(limit)
      .offset(offset);

    // Get total count
    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(devices)
      .where(whereCondition);

    return c.json({
      data: deviceList,
      total: Number(countResult[0]?.count ?? 0)
    });
  }
);

// GET /reports/data/software-inventory - Software across all devices
dataRoutes.get(
  '/data/software-inventory',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_EXPORT.resource, PERMISSIONS.REPORTS_EXPORT.action),
  zValidator('query', dataQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    const orgIds = await getOrgIdsForAuth(auth);
    if (orgIds !== null && orgIds.length === 0) {
      return c.json({ data: [], total: 0 });
    }

    // Build conditions
    const conditions: SQL[] = [eq(devices.isEphemeral, false), notParkedDeviceCondition()];

    if (query.orgId) {
      const hasAccess = await ensureOrgAccess(query.orgId, auth);
      if (!hasAccess) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
      conditions.push(eq(devices.orgId, query.orgId));
    } else if (orgIds) {
      conditions.push(inArray(devices.orgId, orgIds));
    }

    const deviceScope = await resolveReportDeviceScope(auth, query, orgIds);
    if (deviceScope.kind === 'denied') {
      return c.json({ error: deviceScope.error }, 403);
    }
    if (deviceScope.kind === 'empty') {
      return c.json({ data: [], summary: [], total: 0 });
    }
    conditions.push(...reportDeviceConditions(deviceScope.scopes, query.siteId));

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    const limit = Math.min(1000, Number.parseInt(query.limit ?? '100', 10) || 100);
    const offset = Number.parseInt(query.offset ?? '0', 10) || 0;

    // One row per installed title, version and device, with device info
    const title = installedTitleColumns();
    // Unique per result row: a stored row is in one group only. It ends the
    // order, so a page neither skips nor repeats a row with an equal name.
    const rowId = sql<string>`min(${softwareInventory.id}::text)`;
    const softwareList = await db
      .select({
        id: rowId,
        name: title.name,
        version: softwareInventory.version,
        publisher: title.publisher,
        installDate: title.installDate,
        // Agents do not report it; the key stays for existing readers.
        isSystem: sql<boolean | null>`null`,
        deviceId: devices.id,
        deviceHostname: devices.hostname
      })
      .from(softwareInventory)
      .innerJoin(devices, eq(softwareInventory.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(...installedTitleGroup())
      .orderBy(title.name, rowId)
      .limit(limit)
      .offset(offset);

    // Get total count: a grouped subquery, far cheaper than count(distinct ...)
    const installedTitles = db
      .select({ deviceId: devices.id })
      .from(softwareInventory)
      .innerJoin(devices, eq(softwareInventory.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(...installedTitleGroup())
      .as('installed_titles');
    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(installedTitles);

    // Devices per name and version. Without a vendor in the answer, one name
    // from two vendors is one entry here and two rows above.
    const deviceCount = sql<number>`count(distinct ${softwareInventory.deviceId})`;
    const softwareSummary = await db
      .select({
        name: title.name,
        version: softwareInventory.version,
        deviceCount
      })
      .from(softwareInventory)
      .innerJoin(devices, eq(softwareInventory.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(sql`lower(${softwareInventory.name})`, softwareInventory.version)
      .orderBy(desc(deviceCount), title.name, softwareInventory.version)
      .limit(50);

    return c.json({
      data: softwareList,
      summary: softwareSummary,
      total: Number(countResult[0]?.count ?? 0)
    });
  }
);

// GET /reports/data/alerts-summary - Alert statistics
dataRoutes.get(
  '/data/alerts-summary',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_EXPORT.resource, PERMISSIONS.REPORTS_EXPORT.action),
  zValidator('query', dataQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    const orgIds = await getOrgIdsForAuth(auth);
    if (orgIds !== null && orgIds.length === 0) {
      return c.json(emptyAlertsSummary());
    }

    if (query.orgId) {
      const hasAccess = await ensureOrgAccess(query.orgId, auth);
      if (!hasAccess) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
    }

    // ── Authority mode: resolved once, before any aggregate query ───────────
    // Organization tokens and any request naming an explicit organization
    // derive one exact-organization scope so an organization membership's
    // site_ids beats a broader partner fallback. A partner without an explicit
    // organization gets one composite per-organization predicate. A system
    // caller without an explicit organization is unrestricted per row.
    let deviceScopeCondition: SQL | undefined;
    const exactOrgId =
      query.orgId ?? (auth.scope === 'organization' ? auth.orgId ?? undefined : undefined);

    if (exactOrgId) {
      const authorityResult = await resolveRequestReportAuthority(auth, exactOrgId, 'export');
      if (!authorityResult.ok) {
        return authorityResult.reason === 'empty_scope'
          ? c.json(emptyAlertsSummary())
          : c.json({ error: 'Access to this organization denied' }, 403);
      }
      const scope = authorityResult.authority.scope;
      // An org resolver never mints partner_wide (#3198 W01); refusing it here
      // narrows the scope to the org axis these device predicates bind.
      if (scope.kind === 'legacy_unscoped' || scope.kind === 'partner_wide') {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
      if (query.siteId && !scopeAdmitsSite(scope, query.siteId)) {
        return c.json({ error: 'Device not found or access denied' }, 403);
      }
      deviceScopeCondition = alertsDeviceSiteCondition(scope);
    } else if (auth.scope === 'organization') {
      // Organization token without an organization: nothing is authorized.
      return c.json(emptyAlertsSummary());
    } else if (auth.scope === 'partner') {
      const authorityMap = await resolveRequestReportAuthorityMap(auth, orgIds ?? [], 'export');
      const authorizedScopes: OrgAxisLiveSiteScopeV1[] = [];
      for (const result of authorityMap.values()) {
        if (!result.ok) continue;
        const scope = result.authority.scope;
        if (scope.kind === 'legacy_unscoped' || scope.kind === 'partner_wide') continue;
        authorizedScopes.push(scope);
      }
      const compositeCondition = alertsMultiOrgDeviceCondition(authorizedScopes);
      if (!compositeCondition) {
        return c.json(emptyAlertsSummary());
      }
      if (
        query.siteId &&
        !authorizedScopes.some((scope) => scopeAdmitsSite(scope, query.siteId!))
      ) {
        return c.json({ error: 'Device not found or access denied' }, 403);
      }
      deviceScopeCondition = compositeCondition;
    }

    // Build conditions. `deviceScopeCondition` is a single object reused by
    // every aggregate below — never re-expressed per query.
    const conditions: SQL[] = [];

    if (query.orgId) {
      conditions.push(eq(alerts.orgId, query.orgId));
    } else if (orgIds) {
      conditions.push(inArray(alerts.orgId, orgIds));
    }

    if (deviceScopeCondition) {
      conditions.push(deviceScopeCondition);
    }

    if (query.siteId) {
      conditions.push(eq(alertOwningSiteIdSql(), query.siteId));
    }

    if (query.startDate) {
      conditions.push(gte(alerts.triggeredAt, new Date(query.startDate)));
    }

    if (query.endDate) {
      conditions.push(lte(alerts.triggeredAt, new Date(query.endDate)));
    }

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    // Get counts by severity
    const bySeverity = await db
      .select({
        severity: alerts.severity,
        count: sql<number>`count(*)`
      })
      .from(alerts)
      .leftJoin(devices, eq(alerts.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(alerts.severity);

    // Get counts by status
    const byStatus = await db
      .select({
        status: alerts.status,
        count: sql<number>`count(*)`
      })
      .from(alerts)
      .leftJoin(devices, eq(alerts.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(alerts.status);

    // Get alerts by day (last 30 days)
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const byDay = await db
      .select({
        date: sql<string>`date_trunc('day', ${alerts.triggeredAt})::date`,
        count: sql<number>`count(*)`
      })
      .from(alerts)
      .leftJoin(devices, eq(alerts.deviceId, devices.id))
      .where(and(...conditions, gte(alerts.triggeredAt, thirtyDaysAgo)))
      .groupBy(sql`date_trunc('day', ${alerts.triggeredAt})`)
      .orderBy(sql`date_trunc('day', ${alerts.triggeredAt})`);

    // Get top alerting rules
    const topRules = await db
      .select({
        ruleId: alerts.ruleId,
        ruleName: alertRules.name,
        count: sql<number>`count(*)`
      })
      .from(alerts)
      .innerJoin(alertRules, eq(alerts.ruleId, alertRules.id))
      .leftJoin(devices, eq(alerts.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(alerts.ruleId, alertRules.name)
      .orderBy(desc(sql`count(*)`))
      .limit(10);

    // Get total count
    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(alerts)
      .leftJoin(devices, eq(alerts.deviceId, devices.id))
      .where(whereCondition);

    return c.json({
      data: {
        bySeverity: Object.fromEntries(bySeverity.map(r => [r.severity, Number(r.count)])),
        byStatus: Object.fromEntries(byStatus.map(r => [r.status, Number(r.count)])),
        byDay: byDay.map(r => ({ date: r.date, count: Number(r.count) })),
        topRules: topRules.map(r => ({ ruleId: r.ruleId, ruleName: r.ruleName, count: Number(r.count) }))
      },
      total: Number(countResult[0]?.count ?? 0)
    });
  }
);

// GET /reports/data/compliance - Compliance summary
dataRoutes.get(
  '/data/compliance',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_EXPORT.resource, PERMISSIONS.REPORTS_EXPORT.action),
  zValidator('query', dataQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    const orgIds = await getOrgIdsForAuth(auth);
    if (orgIds !== null && orgIds.length === 0) {
      return c.json({ data: { overview: {}, byOsType: [], agentVersions: [], issues: [] } });
    }

    // Build conditions
    const conditions: SQL[] = [eq(devices.isEphemeral, false), notParkedDeviceCondition()];

    if (query.orgId) {
      const hasAccess = await ensureOrgAccess(query.orgId, auth);
      if (!hasAccess) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
      conditions.push(eq(devices.orgId, query.orgId));
    } else if (orgIds) {
      conditions.push(inArray(devices.orgId, orgIds));
    }

    const deviceScope = await resolveReportDeviceScope(auth, query, orgIds);
    if (deviceScope.kind === 'denied') {
      return c.json({ error: deviceScope.error }, 403);
    }
    if (deviceScope.kind === 'empty') {
      return c.json({ data: { overview: {}, byOsType: [], agentVersions: [], issues: [] } });
    }
    conditions.push(...reportDeviceConditions(deviceScope.scopes, query.siteId));

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    // Get total device count
    const totalDevices = await db
      .select({ count: sql<number>`count(*)` })
      .from(devices)
      .where(whereCondition);

    // Get devices by status
    const byStatus = await db
      .select({
        status: devices.status,
        count: sql<number>`count(*)`
      })
      .from(devices)
      .where(whereCondition)
      .groupBy(devices.status);

    // Get devices by OS type
    const byOsType = await db
      .select({
        osType: devices.osType,
        count: sql<number>`count(*)`
      })
      .from(devices)
      .where(whereCondition)
      .groupBy(devices.osType);

    // Get agent version distribution
    const agentVersions = await db
      .select({
        version: devices.agentVersion,
        count: sql<number>`count(*)`
      })
      .from(devices)
      .where(whereCondition)
      .groupBy(devices.agentVersion)
      .orderBy(desc(sql`count(*)`));

    // Calculate compliance metrics
    const total = Number(totalDevices[0]?.count ?? 0);
    const onlineCount = byStatus.find(s => s.status === 'online')?.count ?? 0;
    const offlineCount = byStatus.find(s => s.status === 'offline')?.count ?? 0;
    const maintenanceCount = byStatus.find(s => s.status === 'maintenance')?.count ?? 0;
    const pendingCount = byStatus.find(s => s.status === 'pending')?.count ?? 0;

    // Get devices not seen in last 7 days (stale devices)
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

    const staleDevices = await db
      .select({ count: sql<number>`count(*)` })
      .from(devices)
      .where(
        conditions.length > 0
          ? and(...conditions, lte(devices.lastSeenAt, sevenDaysAgo))
          : lte(devices.lastSeenAt, sevenDaysAgo)
      );

    // Identify potential compliance issues
    const issues = [];

    const staleCount = Number(staleDevices[0]?.count ?? 0);
    if (staleCount > 0) {
      issues.push({
        type: 'stale_devices',
        severity: 'warning',
        count: staleCount,
        message: `${staleCount} device(s) haven't checked in for 7+ days`
      });
    }

    if (agentVersions.length > 1) {
      const latestVersion = agentVersions[0]?.version;
      const outdatedCount = agentVersions
        .filter(v => v.version !== latestVersion)
        .reduce((sum, v) => sum + Number(v.count), 0);

      if (outdatedCount > 0) {
        issues.push({
          type: 'outdated_agents',
          severity: 'info',
          count: outdatedCount,
          message: `${outdatedCount} device(s) running outdated agent versions`
        });
      }
    }

    // Exclude pending (admin pre-created, not yet enrolled) from compliance denominator
    const enrolledTotal = total - Number(pendingCount);
    const complianceScore = enrolledTotal > 0 ? Math.round(((Number(onlineCount) + Number(maintenanceCount)) / enrolledTotal) * 100) : 100;

    return c.json({
      data: {
        overview: {
          totalDevices: total,
          onlineDevices: Number(onlineCount),
          offlineDevices: Number(offlineCount),
          maintenanceDevices: Number(maintenanceCount),
          pendingDevices: Number(pendingCount),
          staleDevices: staleCount,
          complianceScore
        },
        byOsType: byOsType.map(r => ({ osType: r.osType, count: Number(r.count) })),
        agentVersions: agentVersions.map(r => ({ version: r.version, count: Number(r.count) })),
        issues
      }
    });
  }
);

// GET /reports/data/metrics - Performance metrics summary
dataRoutes.get(
  '/data/metrics',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.REPORTS_EXPORT.resource, PERMISSIONS.REPORTS_EXPORT.action),
  zValidator('query', dataQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    const orgIds = await getOrgIdsForAuth(auth);
    if (orgIds !== null && orgIds.length === 0) {
      return c.json({ data: { averages: {}, topCpu: [], topRam: [], topDisk: [] } });
    }

    // Build conditions for devices
    const deviceConditions: SQL[] = [eq(devices.isEphemeral, false), notParkedDeviceCondition()];

    if (query.orgId) {
      const hasAccess = await ensureOrgAccess(query.orgId, auth);
      if (!hasAccess) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
      deviceConditions.push(eq(devices.orgId, query.orgId));
    } else if (orgIds) {
      deviceConditions.push(inArray(devices.orgId, orgIds));
    }

    const deviceScope = await resolveReportDeviceScope(auth, query, orgIds);
    if (deviceScope.kind === 'denied') {
      return c.json({ error: deviceScope.error }, 403);
    }
    if (deviceScope.kind === 'empty') {
      return c.json(emptyMetricsData());
    }
    deviceConditions.push(...reportDeviceConditions(deviceScope.scopes, query.siteId));

    const deviceWhereCondition = deviceConditions.length > 0 ? and(...deviceConditions) : undefined;

    const orgDevices = await db
      .select({ id: devices.id, orgId: devices.orgId, siteId: devices.siteId, hostname: devices.hostname })
      .from(devices)
      .where(deviceWhereCondition);

    const deviceIds = orgDevices.map(d => d.id);

    if (deviceIds.length === 0) {
      return c.json({
        ...emptyMetricsData()
      });
    }

    // With a site list in any organization, the sample reads keep to the sites
    // of the devices just resolved: one list cannot say "every site" for one
    // organization and "these sites" for another.
    const siteLimited = query.siteId !== undefined || deviceScope.scopes?.some((s) => s.kind === 'restricted');
    const scope: TenantScope = {
      orgIds: [...new Set(orgDevices.map((d) => d.orgId))],
      siteIds: siteLimited ? [...new Set(orgDevices.map((d) => d.siteId))] : undefined,
      deviceIds,
    };
    const range = reportRange(
      query.startDate ? new Date(query.startDate) : null,
      query.endDate ? new Date(query.endDate) : null,
    );

    const averages = await sampleAverages(scope, range);

    // Top consumers: each device's latest sample in the range, then the highest.
    const hostnames = new Map(orgDevices.map((d) => [d.id, d.hostname]));
    const samples = await latest(scope, deviceIds, ['cpuPercent', 'ramPercent', 'diskPercent'], range);
    const top = (metric: 'cpuPercent' | 'ramPercent' | 'diskPercent') => [...samples]
      .sort((a, b) => b[metric] - a[metric])
      .slice(0, 10)
      .map((s) => ({ deviceId: s.deviceId, hostname: hostnames.get(s.deviceId) ?? '', value: s[metric] }));

    return c.json({
      data: {
        averages: {
          cpu: Math.round((averages.avgCpu ?? 0) * 10) / 10,
          ram: Math.round((averages.avgRam ?? 0) * 10) / 10,
          disk: Math.round((averages.avgDisk ?? 0) * 10) / 10
        },
        topCpu: top('cpuPercent'),
        topRam: top('ramPercent'),
        topDisk: top('diskPercent')
      }
    });
  }
);
