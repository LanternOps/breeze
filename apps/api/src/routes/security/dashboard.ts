import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';

import { requirePermission, requireScope } from '../../middleware/auth';
import {
  listLatestSecurityPosture,
  getSecurityPostureTrend
} from '../../services/securityPosture';
import { siteAllowlistOf } from '../../services/aiToolsSiteScope';
import { dashboardQuerySchema, providerCatalog, postureComponentModel } from './schemas';
import {
  resolveScopedOrgIds,
  listStatusRows,
  listThreatRows,
  toStatusResponse,
  normalizeProvider,
  normalizeEncryption,
  computeSecurityScore,
  averageFactorScore,
  countFactorBelow,
  parseLocalAdminSummary,
  buildBe9Recommendations
} from './helpers';

export const dashboardRoutes = new Hono();

dashboardRoutes.get(
  '/dashboard',
  requireScope('organization', 'partner', 'system'),
  requirePermission('devices', 'read'),
  zValidator('query', dashboardQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const scope = resolveScopedOrgIds(auth, query.orgId);
    if (scope.error) {
      return c.json({ error: scope.error.message }, scope.error.status);
    }
    const siteIds = siteAllowlistOf(auth);

    const [statusRows, threats, posture, recommendationsResult, trendPoints] = await Promise.all([
      listStatusRows(auth, query.orgId),
      listThreatRows(auth, undefined, query.orgId),
      listLatestSecurityPosture({
        orgIds: scope.orgIds,
        siteIds,
        limit: 2000
      }),
      buildBe9Recommendations(auth, query.orgId),
      getSecurityPostureTrend({
        orgIds: scope.orgIds,
        siteIds,
        days: 30
      })
    ]);
    const statuses = statusRows.map(toStatusResponse);

    const providerCounts = new Map<string, number>();
    for (const status of statuses) {
      providerCounts.set(status.providerId, (providerCounts.get(status.providerId) ?? 0) + 1);
    }

    const providers = Array.from(providerCounts.entries()).map(([providerId, deviceCount]) => ({
      providerId,
      providerName: providerCatalog[normalizeProvider(providerId)].name,
      deviceCount,
      coverage: statuses.length === 0 ? 0 : Math.round((deviceCount / statuses.length) * 100)
    }));

    const lastScanAt = statuses
      .map((status) => status.lastScanAt)
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1) ?? null;

    const totalDevices = posture.length > 0 ? posture.length : statuses.length;
    const protectedDevices = posture.length > 0
      ? posture.filter((item) => item.deviceStatus === 'online' && item.riskLevel === 'low').length
      : statuses.filter((status) => status.status === 'protected').length;
    const atRiskDevices = posture.length > 0
      ? posture.filter((item) => item.riskLevel === 'medium' || item.riskLevel === 'high').length
      : statuses.filter((status) => status.status === 'at_risk').length;
    const unprotectedDevices = posture.length > 0
      ? posture.filter((item) => item.riskLevel === 'critical').length
      : statuses.filter((status) => status.status === 'unprotected').length;
    const offlineDevices = posture.length > 0
      ? posture.filter((item) => item.deviceStatus !== 'online').length
      : statuses.filter((status) => status.status === 'offline').length;
    const securityScore = posture.length > 0
      ? Math.round(posture.reduce((sum, item) => sum + item.overallScore, 0) / posture.length)
      : computeSecurityScore(statuses, threats);

    const passwordPolicyCompliance = averageFactorScore(posture, 'password_policy');

    const parsedAdmins = statusRows.map((row) => parseLocalAdminSummary(row.localAdminSummary));
    const defaultAccounts = parsedAdmins.reduce((sum, admin) => sum + admin.issueCounts.defaultAccounts, 0);
    const weakAccounts = parsedAdmins.reduce((sum, admin) => sum + admin.issueCounts.weakPasswords, 0);

    // "Enabled" means fully encrypted (#9643); partially encrypted machines are
    // reported separately instead of inflating the enabled count.
    const countEncryption = (os: string, state: 'encrypted' | 'partial') =>
      statuses.filter((status) => status.os === os && status.encryptionStatus === state).length;
    const bitlockerEnabled = countEncryption('windows', 'encrypted');
    const bitlockerPartial = countEncryption('windows', 'partial');
    const filevaultEnabled = countEncryption('macos', 'encrypted');
    const filevaultPartial = countEncryption('macos', 'partial');

    const chartTrend = trendPoints.map((point) => ({
      timestamp: String(point.timestamp),
      score: Number(point.overall ?? 0)
    }));

    // A null reading is unknown (#8252) and gets its own bucket: counting it as
    // unprotected / disabled reports "protection off" for a failed collection.
    const countTriState = (pick: (status: (typeof statuses)[number]) => boolean | null) => {
      let on = 0;
      let off = 0;
      let unknown = 0;
      for (const status of statuses) {
        const value = pick(status);
        if (value === true) on += 1;
        else if (value === false) off += 1;
        else unknown += 1;
      }
      return { on, off, unknown };
    };
    // The antivirus card counts the antivirus-only status, the one the Antivirus page lists (#14548).
    const av = { on: 0, off: 0, unknown: 0 };
    for (const status of statuses) {
      const antivirus = status.antivirusStatus;
      if (antivirus === 'protected') av.on += 1;
      else if (antivirus === 'unprotected') av.off += 1;
      else av.unknown += 1;
    }
    const fw = countTriState((status) => status.firewallEnabled);

    return c.json({
      data: {
        totalDevices,
        protectedDevices,
        atRiskDevices,
        unprotectedDevices,
        offlineDevices,
        totalThreatsDetected: threats.length,
        activeThreats: threats.filter((threat) => threat.status === 'active').length,
        quarantinedThreats: threats.filter((threat) => threat.status === 'quarantined').length,
        removedThreats: threats.filter((threat) => threat.status === 'removed').length,
        lastScanAt,
        providers,
        securityScore,
        overallScore: securityScore,
        antivirus: {
          protected: av.on,
          unprotected: av.off,
          unknown: av.unknown
        },
        firewall: {
          enabled: fw.on,
          disabled: fw.off,
          unknown: fw.unknown
        },
        firewallEnabled: fw.on,
        firewallDisabled: fw.off,
        encryption: {
          bitlockerEnabled,
          bitlockerPartial,
          filevaultEnabled,
          filevaultPartial,
          total: statuses.length
        },
        passwordPolicyCompliance,
        adminAudit: {
          defaultAccounts,
          weakAccounts,
          deviceCount: statuses.length,
          devices: statusRows
            .map((row) => {
              const parsed = parseLocalAdminSummary(row.localAdminSummary);
              if (parsed.issueTypes.length === 0) return null;
              return {
                id: row.deviceId,
                name: row.deviceName,
                displayName: row.deviceDisplayName,
                issue: parsed.issueTypes[0]
              };
            })
            .filter((row): row is { id: string; name: string; displayName: string | null; issue: 'default_account' | 'weak_password' | 'stale_account' } => row !== null)
            .slice(0, 10)
        },
        recommendations: (recommendationsResult.error ? [] : recommendationsResult.recommendations).map((rec) => ({
          id: rec.id,
          title: rec.title,
          description: rec.description,
          priority: rec.priority,
          category: rec.category
        })),
        trend: chartTrend
      }
    });
  }
);

dashboardRoutes.get(
  '/score-breakdown',
  requireScope('organization', 'partner', 'system'),
  requirePermission('devices', 'read'),
  zValidator('query', dashboardQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    // ?orgId= is the header org switcher's selection (#9639); it can only
    // narrow within the caller's accessible orgs (403 otherwise).
    const { orgId } = c.req.valid('query');
    const scope = resolveScopedOrgIds(auth, orgId);
    if (scope.error) {
      return c.json({ error: scope.error.message }, scope.error.status);
    }

    const posture = await listLatestSecurityPosture({
      orgIds: scope.orgIds,
      siteIds: siteAllowlistOf(auth),
      limit: 2000
    });
    const total = posture.length;
    const stateOf = (score: number) => (score >= 90 ? 'good' : score >= 75 ? 'warning' : 'critical');

    const components = postureComponentModel.map((component) => {
      const score = averageFactorScore(posture, component.category);
      return {
        category: component.category,
        label: component.label,
        score,
        weight: component.weight,
        status: stateOf(score),
        affectedDevices: countFactorBelow(posture, component.category, 80),
        totalDevices: total
      };
    });

    const overallScore = total === 0
      ? 0
      : Math.round(posture.reduce((sum, item) => sum + item.overallScore, 0) / total);

    const grade =
      overallScore >= 90
        ? 'A'
        : overallScore >= 80
          ? 'B'
          : overallScore >= 70
            ? 'C'
            : overallScore >= 60
              ? 'D'
              : 'F';

    return c.json({
      data: {
        overallScore,
        grade,
        devicesAudited: total,
        components
      }
    });
  }
);
