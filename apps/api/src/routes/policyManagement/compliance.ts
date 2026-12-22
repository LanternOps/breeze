import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import {
  automationPolicies,
  automationPolicyCompliance,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  devices,
} from '../../db/schema';
import { requireScope, requirePermission } from '../../middleware/auth';
import {
  AuthContext,
  listComplianceSchema,
  policyIdSchema,
} from './schemas';
import { PERMISSIONS, canAccessSite, type UserPermissions } from '../../services/permissions';
import { withoutObservedStateValues } from '../../services/complianceRuleResults';
import {
  getPagination,
  ensureOrgAccess,
  getPolicyWithOrgCheck,
  automationPolicyOwnershipCondition,
  getPolicyComplianceMap,
  getDistinctDeviceCompliance,
  complianceSiteCondition,
  buildComplianceSummary,
  extractViolationsFromComplianceDetails,
  getConfigPolicyComplianceRuleInfo,
  getConfigPolicyComplianceStats,
  getConfigPolicyNonCompliantDevices,
  getConfigPolicyComplianceForDevice,
} from './helpers';

export const complianceRoutes = new Hono();

// GET /policies/compliance/stats (legacy analytics shape)
complianceRoutes.get(
  '/compliance/stats',
  requireScope('organization', 'partner', 'system'),
  // DEVICES_READ populates c.get('permissions'); without it the site gate
  // below would be dead code (#4880).
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { orgId } = c.req.query();

    let orgIds: string[] = [];

    if (auth.scope === 'organization') {
      if (!auth.orgId) {
        return c.json({ error: 'Organization context required' }, 403);
      }
      orgIds = [auth.orgId];
    } else if (auth.scope === 'partner') {
      if (orgId) {
        const hasAccess = ensureOrgAccess(orgId, auth);
        if (!hasAccess) {
          return c.json({ error: 'Access to this organization denied' }, 403);
        }
        orgIds = [orgId];
      } else {
        orgIds = auth.accessibleOrgIds ?? [];
      }
    } else if (auth.scope === 'system' && orgId) {
      orgIds = [orgId];
    }

    // Partner "all orgs" view also counts this partner's partner-wide
    // templates (org_id NULL, #2129); a specific-org view stays org-only.
    const policyCondition = automationPolicyOwnershipCondition(
      auth,
      orgIds,
      auth.scope === 'partner' && !orgId
    );

    const configPolicyCondition = orgIds.length > 0
      ? inArray(configurationPolicies.orgId, orgIds)
      : undefined;

    const policyCounts = await db
      .select({
        total: sql<number>`count(*)`,
        enabled: sql<number>`count(*) filter (where ${automationPolicies.enabled} = true)`,
      })
      .from(automationPolicies)
      .where(policyCondition);

    const configPolicyCounts = await db
      .select({
        total: sql<number>`count(*)`,
        active: sql<number>`count(*) filter (where ${configurationPolicies.status} = 'active')`,
      })
      .from(configurationPolicies)
      .where(configPolicyCondition);

    const policyIds = await db
      .select({ id: automationPolicies.id })
      .from(automationPolicies)
      .where(policyCondition);

    const policyIdList = policyIds.map((policy) => policy.id);

    // Legacy compliance rows. Counts describe devices, so a site-restricted
    // caller only sees rows for devices in their allowlist (#4880).
    let complianceRows: Array<{ status: string; count: number }> = [];
    if (policyIdList.length > 0 && perms?.allowedSiteIds?.length !== 0) {
      complianceRows = await db
        .select({
          status: automationPolicyCompliance.status,
          count: sql<number>`count(*)`,
        })
        .from(automationPolicyCompliance)
        .where(and(
          inArray(automationPolicyCompliance.policyId, policyIdList),
          complianceSiteCondition(perms?.allowedSiteIds)
        ))
        .groupBy(automationPolicyCompliance.status);
    }

    // Config policy compliance rows
    const configRuleInfoMap = await getConfigPolicyComplianceRuleInfo(orgIds);
    const configFeatureLinkIds = Array.from(configRuleInfoMap.keys());
    const configComplianceResult = await getConfigPolicyComplianceStats(
      configFeatureLinkIds,
      perms?.allowedSiteIds
    );

    // Merge legacy + config policy compliance rows
    const mergedStatusMap = new Map<string, number>();
    for (const row of complianceRows) {
      mergedStatusMap.set(row.status, (mergedStatusMap.get(row.status) ?? 0) + Number(row.count));
    }
    for (const row of configComplianceResult.complianceRows) {
      mergedStatusMap.set(row.status, (mergedStatusMap.get(row.status) ?? 0) + Number(row.count));
    }
    const mergedRows = Array.from(mergedStatusMap.entries()).map(([status, count]) => ({
      status,
      count,
    }));

    const compliance = buildComplianceSummary(mergedRows);
    const totalChecks = compliance.total;
    const complianceRate = totalChecks > 0
      ? Math.round((compliance.compliant / totalChecks) * 100)
      : 0;

    const legacyPolicyTotal = Number(policyCounts[0]?.total ?? 0);
    const configPolicyTotal = Number(configPolicyCounts[0]?.total ?? 0);
    const legacyEnabled = Number(policyCounts[0]?.enabled ?? 0);
    const configActive = Number(configPolicyCounts[0]?.active ?? 0);

    return c.json({
      data: {
        complianceRate,
        complianceScore: complianceRate,
        totalPolicies: legacyPolicyTotal + configPolicyTotal,
        enabledPolicies: legacyEnabled + configActive,
        complianceOverview: {
          compliant: compliance.compliant,
          non_compliant: compliance.nonCompliant,
          pending: compliance.pending + compliance.error,
        },
      },
    });
  }
);

// GET /policies/compliance/summary
complianceRoutes.get(
  '/compliance/summary',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { orgId } = c.req.query();

    let orgIds: string[] = [];

    if (auth.scope === 'organization') {
      if (!auth.orgId) {
        return c.json({ error: 'Organization context required' }, 403);
      }
      orgIds = [auth.orgId];
    } else if (auth.scope === 'partner') {
      if (orgId) {
        const hasAccess = ensureOrgAccess(orgId, auth);
        if (!hasAccess) {
          return c.json({ error: 'Access to this organization denied' }, 403);
        }
        orgIds = [orgId];
      } else {
        orgIds = auth.accessibleOrgIds ?? [];
      }
    } else if (auth.scope === 'system' && orgId) {
      orgIds = [orgId];
    }

    // Partner "all orgs" view also counts this partner's partner-wide
    // templates (org_id NULL, #2129); a specific-org view stays org-only.
    const policyCondition = automationPolicyOwnershipCondition(
      auth,
      orgIds,
      auth.scope === 'partner' && !orgId
    );

    const configPolicyCondition = orgIds.length > 0
      ? inArray(configurationPolicies.orgId, orgIds)
      : undefined;

    // --- Legacy automation policies ---
    const policiesList = await db
      .select({
        id: automationPolicies.id,
        name: automationPolicies.name,
        enforcement: automationPolicies.enforcement,
      })
      .from(automationPolicies)
      .where(policyCondition);

    const policyIds = policiesList.map((policy) => policy.id);
    const complianceMap = await getPolicyComplianceMap(policyIds, perms?.allowedSiteIds);

    // Policy inventory (policyCounts, configPolicyCounts, enforcementCounts)
    // stays org/partner-wide: policies have no site owner. Every device-derived
    // figure below (per-policy compliance, overall, complianceRate,
    // nonCompliantDevices) is narrowed to perms.allowedSiteIds when the caller
    // is site-restricted; null/undefined means unrestricted.
    const policyCounts = await db
      .select({
        total: sql<number>`count(*)`,
        enabled: sql<number>`count(*) filter (where ${automationPolicies.enabled} = true)`,
      })
      .from(automationPolicies)
      .where(policyCondition);

    const configPolicyCounts = await db
      .select({
        total: sql<number>`count(*)`,
        active: sql<number>`count(*) filter (where ${configurationPolicies.status} = 'active')`,
      })
      .from(configurationPolicies)
      .where(configPolicyCondition);

    const enforcementCounts = await db
      .select({
        enforcement: automationPolicies.enforcement,
        count: sql<number>`count(*)`,
      })
      .from(automationPolicies)
      .where(policyCondition)
      .groupBy(automationPolicies.enforcement);

    // --- Config policy compliance ---
    const configRuleInfoMap = await getConfigPolicyComplianceRuleInfo(orgIds);
    const configFeatureLinkIds = Array.from(configRuleInfoMap.keys());
    const configComplianceResult = await getConfigPolicyComplianceStats(configFeatureLinkIds, perms?.allowedSiteIds);

    // Build legacy policy entries
    const policies = policiesList.map((policy) => {
      const compliance = complianceMap.get(policy.id) ?? buildComplianceSummary([]);
      return {
        policyId: policy.id,
        policyName: policy.name,
        enforcementLevel: policy.enforcement,
        source: 'legacy' as const,
        compliance: {
          total: compliance.total,
          compliant: compliance.compliant,
          nonCompliant: compliance.nonCompliant,
          unknown: compliance.unknown,
        },
      };
    });

    // Build config policy compliance entries grouped by config policy
    // Multiple feature links can belong to the same config policy, so group by configPolicyId
    const configPolicyGrouped = new Map<string, {
      configPolicyId: string;
      configPolicyName: string;
      enforcementLevel: string;
      compliance: { total: number; compliant: number; nonCompliant: number; unknown: number };
    }>();

    const enforcementRank = { monitor: 0, warn: 1, enforce: 2 } as Record<string, number>;
    const stricter = (a: string, b: string) =>
      (enforcementRank[b] ?? 0) > (enforcementRank[a] ?? 0) ? b : a;

    for (const [featureLinkId, ruleInfos] of configRuleInfoMap.entries()) {
      const first = ruleInfos[0];
      if (!first) continue;
      const featureLinkCompliance = configComplianceResult.byFeatureLink.get(featureLinkId)
        ?? buildComplianceSummary([]);
      // Compliance rows are keyed by feature link, and every rule under a link
      // shares its config policy, so the link's totals are added exactly once.
      // Rules only contribute their enforcement level (strictest wins).
      const linkEnforcement = ruleInfos
        .map((rule) => rule.enforcementLevel)
        .reduce(stricter, 'monitor');

      const existing = configPolicyGrouped.get(first.configPolicyId);
      if (existing) {
        existing.compliance.total += featureLinkCompliance.total;
        existing.compliance.compliant += featureLinkCompliance.compliant;
        existing.compliance.nonCompliant += featureLinkCompliance.nonCompliant;
        existing.compliance.unknown += featureLinkCompliance.unknown;
        existing.enforcementLevel = stricter(existing.enforcementLevel, linkEnforcement);
      } else {
        configPolicyGrouped.set(first.configPolicyId, {
          configPolicyId: first.configPolicyId,
          configPolicyName: first.configPolicyName,
          enforcementLevel: linkEnforcement,
          compliance: {
            total: featureLinkCompliance.total,
            compliant: featureLinkCompliance.compliant,
            nonCompliant: featureLinkCompliance.nonCompliant,
            unknown: featureLinkCompliance.unknown,
          },
        });
      }
    }

    const configPolicyEntries = Array.from(configPolicyGrouped.values()).map((entry) => ({
      policyId: entry.configPolicyId,
      policyName: entry.configPolicyName,
      enforcementLevel: entry.enforcementLevel,
      source: 'config_policy' as const,
      compliance: entry.compliance,
    }));

    // Merge all policies for summary
    const allPolicies = [...policies, ...configPolicyEntries];

    // --- Non-compliant devices: legacy ---
    const policyIdSet = new Set(policyIds);
    let nonCompliantDevices: Array<{
      deviceId: string;
      /** The hostname; consumers may match on it. `displayName` is the name to show. */
      deviceName: string;
      displayName: string | null;
      siteName?: string;
      status: 'non_compliant';
      violationCount: number;
      violations: Array<{
        policyId: string;
        policyName: string;
        ruleName: string;
        message: string;
      }>;
      lastCheckedAt: string;
    }> = [];

    if (policyIds.length > 0 && perms?.allowedSiteIds?.length !== 0) {
      const violationRows = await db
        .select({
          policyId: automationPolicyCompliance.policyId,
          status: automationPolicyCompliance.status,
          details: automationPolicyCompliance.details,
          lastCheckedAt: automationPolicyCompliance.lastCheckedAt,
          deviceId: devices.id,
          hostname: devices.hostname,
          displayName: devices.displayName,
        })
        .from(automationPolicyCompliance)
        .innerJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
        .where(
          and(
            inArray(automationPolicyCompliance.policyId, policyIds),
            eq(automationPolicyCompliance.status, 'non_compliant'),
            perms?.allowedSiteIds ? inArray(devices.siteId, perms.allowedSiteIds) : undefined
          )
        );

      const policyNameMap = new Map(policiesList.map((policy) => [policy.id, policy.name]));
      const deviceMap = new Map<string, {
        deviceId: string;
        deviceName: string;
        displayName: string | null;
        status: 'non_compliant';
        violations: Array<{
          policyId: string;
          policyName: string;
          ruleName: string;
          message: string;
        }>;
        lastCheckedAt: string;
      }>();

      for (const row of violationRows) {
        if (!row.policyId || !policyIdSet.has(row.policyId)) {
          continue;
        }

        const existing = deviceMap.get(row.deviceId) ?? {
          deviceId: row.deviceId,
          deviceName: row.hostname,
          displayName: row.displayName,
          status: 'non_compliant' as const,
          violations: [],
          lastCheckedAt: row.lastCheckedAt?.toISOString() ?? new Date().toISOString(),
        };

        const policyName = policyNameMap.get(row.policyId) ?? 'Policy';
        existing.violations.push(
          ...extractViolationsFromComplianceDetails(
            row.details,
            row.policyId,
            policyName
          )
        );

        if (row.lastCheckedAt && row.lastCheckedAt.toISOString() > existing.lastCheckedAt) {
          existing.lastCheckedAt = row.lastCheckedAt.toISOString();
        }

        deviceMap.set(row.deviceId, existing);
      }

      nonCompliantDevices = Array.from(deviceMap.values()).map((device) => {
        const dedupedViolations = Array.from(
          new Map(
            device.violations.map((violation) => [
              `${violation.policyId}:${violation.ruleName}:${violation.message}`,
              violation,
            ])
          ).values()
        );

        return {
          ...device,
          violations: dedupedViolations,
          violationCount: dedupedViolations.length,
        };
      });
    }

    // --- Non-compliant devices: config policy ---
    const configNonCompliantDevices = await getConfigPolicyNonCompliantDevices(
      configFeatureLinkIds,
      configRuleInfoMap,
      perms?.allowedSiteIds
    );

    // Merge non-compliant devices from both sources
    const mergedDeviceMap = new Map<string, typeof nonCompliantDevices[number]>();
    for (const device of nonCompliantDevices) {
      mergedDeviceMap.set(device.deviceId, device);
    }
    for (const device of configNonCompliantDevices) {
      const existing = mergedDeviceMap.get(device.deviceId);
      if (existing) {
        existing.violations.push(...device.violations);
        // Deduplicate
        const dedupedViolations = Array.from(
          new Map(
            existing.violations.map((v) => [
              `${v.policyId}:${v.ruleName}:${v.message}`,
              v,
            ])
          ).values()
        );
        existing.violations = dedupedViolations;
        existing.violationCount = dedupedViolations.length;
        if (device.lastCheckedAt > existing.lastCheckedAt) {
          existing.lastCheckedAt = device.lastCheckedAt;
        }
      } else {
        mergedDeviceMap.set(device.deviceId, device);
      }
    }
    const allNonCompliantDevices = Array.from(mergedDeviceMap.values());

    // --- Enforcement counts (legacy + config policy) ---
    const byEnforcement = { monitor: 0, warn: 0, enforce: 0 };
    for (const row of enforcementCounts) {
      byEnforcement[row.enforcement as keyof typeof byEnforcement] = Number(row.count);
    }
    // Add config policy enforcement counts
    for (const entry of configPolicyGrouped.values()) {
      const key = entry.enforcementLevel as keyof typeof byEnforcement;
      if (key in byEnforcement) {
        byEnforcement[key] += 1;
      }
    }

    // Device-level overview: every device counted once at its worst status
    // across all policies (#8967). Per-policy `compliance` entries above stay
    // per-policy observations.
    const overall = await getDistinctDeviceCompliance(
      policyIds,
      configFeatureLinkIds,
      perms?.allowedSiteIds
    );

    const complianceOverview = {
      compliant: overall.compliant,
      non_compliant: overall.nonCompliant,
      pending: overall.unknown,
      error: 0,
    };

    const complianceRate = overall.total > 0
      ? Math.round((overall.compliant / overall.total) * 100)
      : 0;

    const legacyPolicyTotal = Number(policyCounts[0]?.total ?? 0);
    const configPolicyTotal = Number(configPolicyCounts[0]?.total ?? 0);
    const legacyEnabled = Number(policyCounts[0]?.enabled ?? 0);
    const configActive = Number(configPolicyCounts[0]?.active ?? 0);

    return c.json({
      totalPolicies: legacyPolicyTotal + configPolicyTotal,
      enabledPolicies: legacyEnabled + configActive,
      byEnforcement,
      complianceOverview,
      complianceRate,
      overall,
      trend: [],
      policies: allPolicies,
      nonCompliantDevices: allNonCompliantDevices,
    });
  }
);

// GET /policies/compliance/device/:deviceId
//
// Per-device config-policy compliance: how one device fares across every
// config policy assigned to it. Registered BEFORE `/:id/compliance` so the
// literal `/compliance/...` segment wins over the `:id` param.
//
// The underlying helper (`getConfigPolicyComplianceForDevice`) does NO
// tenant/site authz, so this route is the only guard. Mirrors the device-access
// gate at `monitoring.ts:872-889`: resolve the device's org/site, deny by org
// (canAccessOrg), then deny by site (allowedSiteIds). DEVICES_READ is granted to
// every device-viewing role and only serves to populate `permissions` so the
// site narrowing below is live.
complianceRoutes.get(
  '/compliance/device/:deviceId',
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const perms = c.get('permissions') as UserPermissions | undefined;
    const deviceId = c.req.param('deviceId');

    if (!deviceId) {
      return c.json({ error: 'Device ID required' }, 400);
    }

    // Resolve the device's org/site for the authz gate.
    const [device] = await db
      .select({ orgId: devices.orgId, siteId: devices.siteId })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);

    if (!device) {
      return c.json({ error: 'Device not found' }, 404);
    }

    // Org gate (RLS-independent authz; the helper does none of its own).
    if (device.orgId === null || !ensureOrgAccess(device.orgId, auth)) {
      return c.json({ error: 'Access to this device denied' }, 403);
    }

    // Site gate: RLS does not defend the site axis, so enforce `allowedSiteIds`
    // here exactly as the sibling monitoring/device routes do.
    if (perms?.allowedSiteIds && (typeof device.siteId !== 'string' || !canAccessSite(perms, device.siteId))) {
      return c.json({ error: 'Access to this site denied' }, 403);
    }

    // Scope the rule-info lookup to the device's own org only — we have already
    // confirmed the caller may access it, and the rows are device-filtered.
    const { rows, ruleInfoMap } = await getConfigPolicyComplianceForDevice(
      deviceId,
      [device.orgId]
    );

    // Serialize the rule-info map (keyed by feature-link id) alongside the rows.
    // Mirrors the `/:id/compliance` shape so clients can resolve rule names from
    // a compliance row's `configPolicyId` (a feature-link id) when needed.
    const serializedRuleInfo: Record<string, unknown[]> = {};
    for (const [featureLinkId, infos] of ruleInfoMap.entries()) {
      serializedRuleInfo[featureLinkId] = infos;
    }

    return c.json({
      data: rows.map((row) => ({
        id: row.id,
        policyId: row.policyId,
        configPolicyId: row.configPolicyId,
        configItemName: row.configItemName,
        deviceId: row.deviceId,
        status: row.status,
        details: withoutObservedStateValues(row.details),
        lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
        remediationAttempts: row.remediationAttempts,
        updatedAt: row.updatedAt?.toISOString() ?? null,
        deviceHostname: row.deviceHostname,
        deviceStatus: row.deviceStatus,
        deviceOsType: row.deviceOsType,
      })),
      ruleInfo: serializedRuleInfo,
    });
  }
);

// GET /policies/:id/compliance
complianceRoutes.get(
  '/:id/compliance',
  requireScope('organization', 'partner', 'system'),
  // Populates `permissions` so the site narrowing below is live (only
  // requirePermission sets it, not authMiddleware/requireScope). DEVICES_READ is
  // granted to every device-viewing role, so this adds no lockout.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('param', policyIdSchema),
  zValidator('query', listComplianceSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const perms = c.get('permissions') as UserPermissions | undefined;
    const { id } = c.req.valid('param');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    // Try legacy automation policy first
    const policy = await getPolicyWithOrgCheck(id, auth);

    if (policy) {
      // --- Legacy automation policy compliance ---
      const conditions: SQL[] = [eq(automationPolicyCompliance.policyId, id)];

      if (query.status) {
        conditions.push(eq(automationPolicyCompliance.status, query.status));
      }
      if (perms?.allowedSiteIds) {
        if (perms.allowedSiteIds.length === 0) {
          const compliance = buildComplianceSummary([]);
          return c.json({
            data: [],
            pagination: { page, limit, total: 0 },
            overall: {
              total: 0,
              compliant: 0,
              nonCompliant: 0,
              unknown: 0,
            },
            trend: [],
            policies: [
              {
                policyId: id,
                policyName: policy.name,
                enforcementLevel: policy.enforcement,
                source: 'legacy' as const,
                compliance: {
                  total: compliance.total,
                  compliant: compliance.compliant,
                  nonCompliant: compliance.nonCompliant,
                  unknown: compliance.unknown,
                },
              },
            ],
            nonCompliantDevices: [],
            policyName: policy.name,
          });
        }
        conditions.push(inArray(devices.siteId, perms.allowedSiteIds));
      }

      const whereCondition = and(...conditions);

      const countResult = perms?.allowedSiteIds
        ? await db
          .select({ count: sql<number>`count(*)` })
          .from(automationPolicyCompliance)
          .innerJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
          .where(whereCondition)
        : await db
          .select({ count: sql<number>`count(*)` })
          .from(automationPolicyCompliance)
          .where(whereCondition);

      const total = Number(countResult[0]?.count ?? 0);

      const rows = await db
        .select({
          id: automationPolicyCompliance.id,
          policyId: automationPolicyCompliance.policyId,
          configPolicyId: automationPolicyCompliance.configPolicyId,
          configItemName: automationPolicyCompliance.configItemName,
          deviceId: automationPolicyCompliance.deviceId,
          status: automationPolicyCompliance.status,
          details: automationPolicyCompliance.details,
          lastCheckedAt: automationPolicyCompliance.lastCheckedAt,
          remediationAttempts: automationPolicyCompliance.remediationAttempts,
          updatedAt: automationPolicyCompliance.updatedAt,
          deviceHostname: devices.hostname,
          deviceDisplayName: devices.displayName,
          deviceStatus: devices.status,
          deviceOsType: devices.osType,
        })
        .from(automationPolicyCompliance)
        .leftJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
        .where(whereCondition)
        .orderBy(desc(automationPolicyCompliance.updatedAt), desc(automationPolicyCompliance.id))
        .limit(limit)
        .offset(offset);

      const compliance = buildComplianceSummary([
        { status: 'compliant', count: rows.filter((row) => row.status === 'compliant').length },
        { status: 'non_compliant', count: rows.filter((row) => row.status === 'non_compliant').length },
        { status: 'pending', count: rows.filter((row) => row.status === 'pending').length },
        { status: 'error', count: rows.filter((row) => row.status === 'error').length },
      ]);

      const overall = {
        total: compliance.total,
        compliant: compliance.compliant,
        nonCompliant: compliance.nonCompliant,
        unknown: compliance.unknown,
      };

      const nonCompliantDevices = rows
        .filter((row) => row.status === 'non_compliant')
        .map((row) => {
          const violations = extractViolationsFromComplianceDetails(
            row.details,
            id,
            policy.name
          );

          return {
            deviceId: row.deviceId,
            deviceName: row.deviceHostname,
            displayName: row.deviceDisplayName,
            status: 'non_compliant' as const,
            violationCount: violations.length,
            violations,
            lastCheckedAt: row.lastCheckedAt?.toISOString() ?? new Date().toISOString(),
          };
        });

      return c.json({
        data: rows.map((row) => ({ ...row, details: withoutObservedStateValues(row.details) })),
        pagination: { page, limit, total },
        overall,
        trend: [],
        policies: [
          {
            policyId: id,
            policyName: policy.name,
            enforcementLevel: policy.enforcement,
            source: 'legacy' as const,
            compliance: {
              total: compliance.total,
              compliant: compliance.compliant,
              nonCompliant: compliance.nonCompliant,
              unknown: compliance.unknown,
            },
          },
        ],
        nonCompliantDevices,
        policyName: policy.name,
      });
    }

    // --- Try as a configuration policy ---
    const [configPolicy] = await db
      .select({
        id: configurationPolicies.id,
        orgId: configurationPolicies.orgId,
        name: configurationPolicies.name,
        status: configurationPolicies.status,
      })
      .from(configurationPolicies)
      .where(eq(configurationPolicies.id, id))
      .limit(1);

    // Partner-owned policies (org_id NULL, #1724) have no owning org to
    // tenant-check against on this org-scoped compliance path; treat as not found.
    if (!configPolicy || configPolicy.orgId === null || !ensureOrgAccess(configPolicy.orgId, auth)) {
      return c.json({ error: 'Policy not found' }, 404);
    }

    // EFFECTIVE links (#5080), not authored ones. `automationPolicyCompliance`
    // keys its config-policy rows on the FEATURE LINK id
    // (policyEvaluationService: `configPolicyId: complianceRule.featureLinkId`),
    // and since W02 the compliance scanner evaluates a child policy against the
    // rules it INHERITS — which hang off the parent's link id. Reading the
    // authored table here would report "no compliance rules configured" for a
    // child whose devices are actively being evaluated, and for a partner-wide
    // parent the org tech cannot open the parent to see them either (this route
    // 404s on `orgId === null`). Read-only report; nothing mutates these ids.
    const featureLinks = await db
      .select({ id: configPolicyEffectiveFeatureLinks.id })
      .from(configPolicyEffectiveFeatureLinks)
      .where(eq(configPolicyEffectiveFeatureLinks.configPolicyId, id));

    const featureLinkIds = featureLinks.map((link) => link.id);

    // Build conditions for config policy compliance rows
    const configConditions: SQL[] = [
      isNull(automationPolicyCompliance.policyId),
      isNotNull(automationPolicyCompliance.configPolicyId),
    ];

    if (featureLinkIds.length > 0) {
      configConditions.push(
        inArray(automationPolicyCompliance.configPolicyId, featureLinkIds)
      );
    } else {
      // No feature links, so no compliance rows possible
      const emptyCompliance = buildComplianceSummary([]);
      return c.json({
        data: [],
        pagination: { page, limit, total: 0 },
        overall: {
          total: 0,
          compliant: 0,
          nonCompliant: 0,
          unknown: 0,
        },
        trend: [],
        policies: [
          {
            policyId: id,
            policyName: configPolicy.name,
            enforcementLevel: 'monitor',
            source: 'config_policy' as const,
            compliance: {
              total: 0,
              compliant: 0,
              nonCompliant: 0,
              unknown: 0,
            },
          },
        ],
        nonCompliantDevices: [],
        policyName: configPolicy.name,
      });
    }

    if (query.status) {
      configConditions.push(eq(automationPolicyCompliance.status, query.status));
    }
    if (perms?.allowedSiteIds) {
      if (perms.allowedSiteIds.length === 0) {
        const emptyCompliance = buildComplianceSummary([]);
        return c.json({
          data: [],
          pagination: { page, limit, total: 0 },
          overall: {
            total: 0,
            compliant: 0,
            nonCompliant: 0,
            unknown: 0,
          },
          trend: [],
          policies: [
            {
              policyId: id,
              policyName: configPolicy.name,
              enforcementLevel: 'monitor',
              source: 'config_policy' as const,
              compliance: {
                total: emptyCompliance.total,
                compliant: emptyCompliance.compliant,
                nonCompliant: emptyCompliance.nonCompliant,
                unknown: emptyCompliance.unknown,
              },
            },
          ],
          nonCompliantDevices: [],
          policyName: configPolicy.name,
        });
      }
      configConditions.push(inArray(devices.siteId, perms.allowedSiteIds));
    }

    const configWhereCondition = and(...configConditions);

    const configCountResult = perms?.allowedSiteIds
      ? await db
        .select({ count: sql<number>`count(*)` })
        .from(automationPolicyCompliance)
        .innerJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
        .where(configWhereCondition)
      : await db
        .select({ count: sql<number>`count(*)` })
        .from(automationPolicyCompliance)
        .where(configWhereCondition);

    const configTotal = Number(configCountResult[0]?.count ?? 0);

    const configRows = await db
      .select({
        id: automationPolicyCompliance.id,
        policyId: automationPolicyCompliance.policyId,
        configPolicyId: automationPolicyCompliance.configPolicyId,
        configItemName: automationPolicyCompliance.configItemName,
        deviceId: automationPolicyCompliance.deviceId,
        status: automationPolicyCompliance.status,
        details: automationPolicyCompliance.details,
        lastCheckedAt: automationPolicyCompliance.lastCheckedAt,
        remediationAttempts: automationPolicyCompliance.remediationAttempts,
        updatedAt: automationPolicyCompliance.updatedAt,
        deviceHostname: devices.hostname,
        deviceDisplayName: devices.displayName,
        deviceStatus: devices.status,
        deviceOsType: devices.osType,
      })
      .from(automationPolicyCompliance)
      .leftJoin(devices, eq(automationPolicyCompliance.deviceId, devices.id))
      .where(configWhereCondition)
      .orderBy(desc(automationPolicyCompliance.updatedAt), desc(automationPolicyCompliance.id))
      .limit(limit)
      .offset(offset);

    const configCompliance = buildComplianceSummary([
      { status: 'compliant', count: configRows.filter((row) => row.status === 'compliant').length },
      { status: 'non_compliant', count: configRows.filter((row) => row.status === 'non_compliant').length },
      { status: 'pending', count: configRows.filter((row) => row.status === 'pending').length },
      { status: 'error', count: configRows.filter((row) => row.status === 'error').length },
    ]);

    const configOverall = {
      total: configCompliance.total,
      compliant: configCompliance.compliant,
      nonCompliant: configCompliance.nonCompliant,
      unknown: configCompliance.unknown,
    };

    // Get rule info for violation display
    const ruleInfoMap = await getConfigPolicyComplianceRuleInfo([configPolicy.orgId]);

    // Determine enforcement level from compliance rules
    let enforcementLevel = 'monitor';
    for (const [, ruleInfos] of ruleInfoMap.entries()) {
      for (const info of ruleInfos) {
        if (info.configPolicyId === id) {
          if (info.enforcementLevel === 'enforce') {
            enforcementLevel = 'enforce';
          } else if (info.enforcementLevel === 'warn' && enforcementLevel !== 'enforce') {
            enforcementLevel = 'warn';
          }
        }
      }
    }

    const configNonCompliantDevices = configRows
      .filter((row) => row.status === 'non_compliant')
      .map((row) => {
        const ruleName = row.configItemName ?? 'Compliance rule';
        const violations = extractViolationsFromComplianceDetails(
          row.details,
          id,
          `${configPolicy.name}: ${ruleName}`
        );

        return {
          deviceId: row.deviceId,
          deviceName: row.deviceHostname,
          displayName: row.deviceDisplayName,
          status: 'non_compliant' as const,
          violationCount: violations.length,
          violations,
          lastCheckedAt: row.lastCheckedAt?.toISOString() ?? new Date().toISOString(),
        };
      });

    return c.json({
      data: configRows.map((row) => ({ ...row, details: withoutObservedStateValues(row.details) })),
      pagination: { page, limit, total: configTotal },
      overall: configOverall,
      trend: [],
      policies: [
        {
          policyId: id,
          policyName: configPolicy.name,
          enforcementLevel,
          source: 'config_policy' as const,
          compliance: {
            total: configCompliance.total,
            compliant: configCompliance.compliant,
            nonCompliant: configCompliance.nonCompliant,
            unknown: configCompliance.unknown,
          },
        },
      ],
      nonCompliantDevices: configNonCompliantDevices,
      policyName: configPolicy.name,
    });
  }
);
