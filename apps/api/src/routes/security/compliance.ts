import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, eq, inArray } from 'drizzle-orm';

import { db } from '../../db';
import { deviceRecoveryKeys, organizations } from '../../db/schema';
import { requireScope } from '../../middleware/auth';
import { getSecurityPostureTrend } from '../../services/securityPosture';
import { siteAllowlistOf } from '../../services/aiToolsSiteScope';
import {
  trendsQuerySchema,
  firewallQuerySchema,
  encryptionQuerySchema,
  passwordPolicyQuerySchema,
  adminAuditQuerySchema
} from './schemas';
import {
  getPagination,
  deviceNameMatches,
  paginate,
  resolveScopedOrgIds,
  listStatusRows,
  toStatusResponse,
  normalizeEncryption,
  parsePasswordPolicySummary,
  passwordComplianceCounts,
  passwordComplianceOf,
  parseLocalAdminSummary,
  parseEncryptionVolumes,
  deriveEncryptionMethod,
  commonPasswordPolicyFailures
} from './helpers';
import { requireSecurityReadAccess } from './readAuthorization';

export const complianceRoutes = new Hono();

/** The state the /encryption filter and counts use: a device with no report is `not_reported`, whatever its default. */
const encryptionStateOf = (device: { reported: boolean; encryptionStatus: ReturnType<typeof normalizeEncryption> }) =>
  device.reported ? device.encryptionStatus : 'not_reported' as const;

/** What "With issues" counts on /admin-audit, and what `issue=any_issue` lists. */
const hasAnyAdminIssue = (device: { hasIssues: boolean }) => device.hasIssues;

/** The names of the organizations of these devices. The devices must be ones the caller was let through for. */
async function organizationNames(rows: ReadonlyArray<{ orgId: string }>): Promise<Map<string, string>> {
  if (rows.length === 0) return new Map();
  const found = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(inArray(organizations.id, [...new Set(rows.map((row) => row.orgId))]));
  return new Map(found.map((org) => [org.id, org.name]));
}

complianceRoutes.get(
  '/trends',
  requireScope('organization', 'partner', 'system'),
  requireSecurityReadAccess,
  zValidator('query', trendsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { period, orgId } = c.req.valid('query');
    const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;

    // ?orgId= is the header org switcher's selection (#9639); it can only
    // narrow within the caller's accessible orgs (403 otherwise).
    let orgIds: string[] | undefined;
    if (orgId) {
      const scope = resolveScopedOrgIds(auth, orgId);
      if (scope.error) {
        return c.json({ error: scope.error.message }, scope.error.status);
      }
      orgIds = scope.orgIds;
    } else {
      // Deliberately not resolveScopedOrgIds(auth): that 400s a caller with no
      // org context, where this route has always fallen back to RLS scoping.
      orgIds = auth.orgId
        ? [auth.orgId]
        : auth.accessibleOrgIds && auth.accessibleOrgIds.length > 0
          ? auth.accessibleOrgIds
          : undefined;
    }

    const dataPoints = await getSecurityPostureTrend({
      orgIds,
      siteIds: siteAllowlistOf(auth),
      days
    });

    const previous = Number(dataPoints[0]?.overall ?? 0);
    const current = Number(dataPoints[dataPoints.length - 1]?.overall ?? 0);

    return c.json({
      data: {
        period,
        dataPoints,
        summary: {
          current,
          previous,
          change: current - previous,
          trend: current > previous ? 'improving' : current < previous ? 'declining' : 'stable'
        }
      }
    });
  }
);

complianceRoutes.get(
  '/firewall',
  requireScope('organization', 'partner', 'system'),
  requireSecurityReadAccess,
  zValidator('query', firewallQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit } = getPagination(query);

    const statuses = (await listStatusRows(auth, query.orgId)).map(toStatusResponse);

    // `firewallEnabled: null` is unknown (#8252): the collector failed or never
    // reported, so no profile or rule data is synthesized for it.
    let devicesData = statuses.map((status) => ({
      deviceId: status.deviceId,
      deviceName: status.deviceName,
      os: status.os,
      firewallEnabled: status.firewallEnabled,
      profiles: status.firewallEnabled === null
        ? []
        : status.os === 'windows'
        ? [
            { name: 'Domain', enabled: status.firewallEnabled, inboundPolicy: 'block', outboundPolicy: 'allow' },
            { name: 'Private', enabled: status.firewallEnabled, inboundPolicy: 'block', outboundPolicy: 'allow' },
            { name: 'Public', enabled: status.firewallEnabled, inboundPolicy: 'block', outboundPolicy: 'block' }
          ]
        : [{ name: status.os === 'macos' ? 'Application Firewall' : 'iptables/nftables', enabled: status.firewallEnabled, inboundPolicy: 'block', outboundPolicy: 'allow' }],
      rulesCount: status.firewallEnabled === null
        ? null
        : status.firewallEnabled ? (status.os === 'windows' ? 142 : 38) : 0
    }));

    if (query.status) {
      const enabled = query.status === 'enabled';
      devicesData = devicesData.filter((device) => device.firewallEnabled === enabled);
    }

    if (query.os) {
      devicesData = devicesData.filter((device) => device.os === query.os);
    }

    if (query.search) {
      const term = query.search.toLowerCase();
      devicesData = devicesData.filter((device) => device.deviceName.toLowerCase().includes(term));
    }

    const enabledCount = statuses.filter((status) => status.firewallEnabled === true).length;
    const disabledCount = statuses.filter((status) => status.firewallEnabled === false).length;
    const unknownCount = statuses.length - enabledCount - disabledCount;

    return c.json({
      ...paginate(devicesData, page, limit),
      summary: {
        total: statuses.length,
        enabled: enabledCount,
        disabled: disabledCount,
        unknown: unknownCount,
        coveragePercent: statuses.length ? Math.round((enabledCount / statuses.length) * 100) : 0
      }
    });
  }
);

complianceRoutes.get(
  '/encryption',
  requireScope('organization', 'partner', 'system'),
  requireSecurityReadAccess,
  zValidator('query', encryptionQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit } = getPagination(query);

    const rows = await listStatusRows(auth, query.orgId);

    // Real escrow status: devices with at least one active escrowed key.
    // Constrained to the org-scoped device set already resolved by
    // listStatusRows so the enrichment never touches a device outside the
    // caller's accessible orgs (and avoids an unbounded cross-tenant scan).
    const deviceIds = rows.map((row) => row.deviceId);
    const escrowRows = deviceIds.length
      ? await db
          .selectDistinct({ deviceId: deviceRecoveryKeys.deviceId })
          .from(deviceRecoveryKeys)
          .where(
            and(
              eq(deviceRecoveryKeys.status, 'active'),
              inArray(deviceRecoveryKeys.deviceId, deviceIds)
            )
          )
      : [];
    const escrowedDeviceIds = new Set(escrowRows.map((r) => r.deviceId));

    const FALLBACK_VOLUME_METHOD_LABELS: Record<string, string> = {
      bitlocker: 'BitLocker',
      filevault: 'FileVault',
      luks: 'LUKS',
      none: 'None',
      unknown: 'Unknown'
    };

    let devicesData = rows.map((row) => {
      const status = toStatusResponse(row);
      const encStatus = status.encryptionStatus;
      // What the agent reported, never inferred from the OS (#9607).
      const method = deriveEncryptionMethod(row.encryptionDetails, encStatus);
      // No per-volume detail reported: synthesize one row for the system
      // volume. Its method mirrors the device-level method, which is itself
      // only what the agent reported.
      const fallbackVolume = {
        drive: status.os === 'windows' ? 'C:' : status.os === 'macos' ? 'Macintosh HD' : '/dev/sda1',
        encrypted: encStatus === 'unknown' ? null : encStatus !== 'unencrypted',
        method: FALLBACK_VOLUME_METHOD_LABELS[method] ?? method,
        status: null as string | null,
        percentEncrypted: null as number | null
      };

      return {
        deviceId: status.deviceId,
        deviceName: status.deviceName,
        os: status.os,
        /** `false`: the device has no security report, so its state is `unknown` for want of one. */
        reported: status.reported,
        encryptionMethod: method,
        encryptionStatus: encStatus,
        volumes: parseEncryptionVolumes(row.encryptionDetails) ?? [fallbackVolume],
        // The agent does not collect TPM state; null renders as "not
        // reported" rather than a value guessed from the OS (#9607).
        tpmPresent: null as boolean | null,
        recoveryKeyEscrowed: escrowedDeviceIds.has(status.deviceId)
      };
    });

    if (query.status) {
      devicesData = devicesData.filter((device) => encryptionStateOf(device) === query.status);
    }

    if (query.os) {
      devicesData = devicesData.filter((device) => device.os === query.os);
    }

    if (query.escrow) {
      const wantEscrowed = query.escrow === 'escrowed';
      devicesData = devicesData.filter((device) => device.recoveryKeyEscrowed === wantEscrowed);
    }

    if (query.search) {
      const term = query.search.toLowerCase();
      devicesData = devicesData.filter((device) => device.deviceName.toLowerCase().includes(term));
    }

    // Every tile (state, escrow and method) counts the same filtered set so
    // they never disagree under a filter (#9609).
    const inState = (state: ReturnType<typeof encryptionStateOf>) => devicesData.filter((device) => encryptionStateOf(device) === state).length;
    // A device with no report has no method either: it is in `notReported` alone.
    const withMethod = (method: string) => devicesData.filter((device) => device.reported && device.encryptionMethod === method).length;

    return c.json({
      ...paginate(devicesData, page, limit),
      summary: {
        total: devicesData.length,
        fullyEncrypted: inState('encrypted'),
        partial: inState('partial'),
        unencrypted: inState('unencrypted'),
        unknown: inState('unknown'),
        notReported: inState('not_reported'),
        recoveryKeysEscrowed: devicesData.filter((device) => device.recoveryKeyEscrowed).length,
        methodCounts: {
          bitlocker: withMethod('bitlocker'),
          filevault: withMethod('filevault'),
          luks: withMethod('luks'),
          zfs: withMethod('zfs'),
          none: withMethod('none'),
          unknown: withMethod('unknown')
        }
      }
    });
  }
);

complianceRoutes.get(
  '/password-policy',
  requireScope('organization', 'partner', 'system'),
  requireSecurityReadAccess,
  zValidator('query', passwordPolicyQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit } = getPagination(query);
    const statusRows = await listStatusRows(auth, query.orgId);

    let devicesData = statusRows.map((row) => {
      const policy = parsePasswordPolicySummary(row.passwordPolicySummary, row.os);
      const adminSummary = parseLocalAdminSummary(row.localAdminSummary);

      return {
        deviceId: row.deviceId,
        deviceName: row.deviceName,
        os: row.os,
        /** `false`: the device has no security report. */
        reported: row.hasStatusRow,
        compliant: policy.compliant,
        compliance: passwordComplianceOf(row),
        checks: policy.checks,
        localAccounts: adminSummary.localAccounts,
        adminAccounts: adminSummary.totalAdmins
      };
    });

    if (query.compliance) {
      devicesData = devicesData.filter((device) => device.compliance === query.compliance);
    }

    if (query.os) {
      devicesData = devicesData.filter((device) => device.os === query.os);
    }

    if (query.search) {
      const term = query.search.toLowerCase();
      devicesData = devicesData.filter((device) => device.deviceName.toLowerCase().includes(term));
    }

    const commonFailures = commonPasswordPolicyFailures(devicesData, statusRows);

    return c.json({
      ...paginate(devicesData, page, limit),
      summary: {
        ...passwordComplianceCounts(devicesData),
        commonFailures
      }
    });
  }
);

complianceRoutes.get(
  '/admin-audit',
  requireScope('organization', 'partner', 'system'),
  requireSecurityReadAccess,
  zValidator('query', adminAuditQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const { page, limit } = getPagination(query);
    const statusRows = await listStatusRows(auth, query.orgId);

    let rows = statusRows.map((row) => {
      const parsed = parseLocalAdminSummary(row.localAdminSummary);
      return {
        deviceId: row.deviceId,
        deviceName: row.deviceName,
        deviceDisplayName: row.deviceDisplayName,
        orgId: row.orgId,
        os: row.os,
        reported: parsed.reported,
        adminAccounts: parsed.accounts,
        totalAdmins: parsed.totalAdmins,
        hasIssues: parsed.issueTypes.length > 0,
        issueTypes: parsed.issueTypes,
        issueCounts: parsed.issueCounts
      };
    });

    if (query.issue) {
      const issue = query.issue;
      if (issue === 'any_issue') {
        rows = rows.filter(hasAnyAdminIssue);
      } else if (issue === 'no_issues') {
        rows = rows.filter((row) => row.reported && !hasAnyAdminIssue(row));
      } else if (issue === 'not_reported') {
        rows = rows.filter((row) => !row.reported);
      } else {
        rows = rows.filter((row) => row.issueTypes.includes(issue));
      }
    }

    if (query.os) {
      rows = rows.filter((row) => row.os === query.os);
    }

    if (query.search) {
      const term = query.search.toLowerCase();
      rows = rows.filter((row) => {
        return deviceNameMatches(row, term) || row.adminAccounts.some((account) => account.username.toLowerCase().includes(term));
      });
    }

    const devicesWithIssues = rows.filter(hasAnyAdminIssue).length;
    const totalAdmins = rows.reduce((sum, row) => sum + row.totalAdmins, 0);
    const defaultAccounts = rows.reduce((sum, row) => sum + row.issueCounts.defaultAccounts, 0);
    const weakPasswords = rows.reduce((sum, row) => sum + row.issueCounts.weakPasswords, 0);
    const staleAccounts = rows.reduce((sum, row) => sum + row.issueCounts.staleAccounts, 0);

    const shown = paginate(rows, page, limit);
    const orgNames = await organizationNames(shown.data);

    return c.json({
      ...shown,
      data: shown.data.map((row) => ({
        deviceId: row.deviceId,
        deviceName: row.deviceName,
        deviceDisplayName: row.deviceDisplayName,
        orgId: row.orgId,
        orgName: orgNames.get(row.orgId) ?? null,
        os: row.os,
        /** `false`: the device never sent its administrators, so `totalAdmins` 0 is not a reading. */
        reported: row.reported,
        adminAccounts: row.adminAccounts,
        totalAdmins: row.totalAdmins,
        hasIssues: row.hasIssues,
        issueTypes: row.issueTypes
      })),
      summary: {
        totalDevices: rows.length,
        devicesWithIssues,
        notReported: rows.filter((row) => !row.reported).length,
        totalAdmins,
        defaultAccounts,
        weakPasswords,
        staleAccounts
      }
    });
  }
);
