import { securityCompliancePostureConfigSchema } from './reportConfigSchemas';
import type { PostureDeviceRowKey, PostureSummary } from '@breeze/shared';
import {
  assertReportExecutionPreflight,
  type ReportResult,
} from './reportGenerationService';
import type { OrgReportExecutionAuthority } from './siteScope';
import {
  buildSecurityProductInventory,
  prettySecurityProvider,
} from './securityComplianceReportProducts';
import { edrReportEvidenceAllowed } from './portal/edrVisibility';
import { countUacInterception, type UacInterceptionCount } from './uacInterceptionCount';
import { loadPostureEvidence, postureEvidencePolicyFromReportConfig } from './postureEvidence';
import { and, sql } from 'drizzle-orm';
import { db } from '../db';
import { devices } from '../db/schema';
import { managedDeviceConditions } from './managedDeviceScope';
import { listLatestPostureScoresByOrgs } from './securityPosture';

const pct = (num: number, denom: number): number =>
  denom === 0 ? 0 : Math.round((num / denom) * 100);

/**
 * Percentage that returns null (not 0) when nothing was assessed, so the PDF can
 * render "N/A — no data" instead of a misleading "0%". Critical for an insurance
 * report: an unmeasured control must never read as a measured failure or pass.
 */
const pctOrNull = (num: number, denom: number): number | null =>
  denom === 0 ? null : Math.round((num / denom) * 100);

/** Build a human label for a device's detected protection products. */
function protectionLabel(opts: {
  managed: string[];
  nativeProvider: string | null;
  rtp: boolean | null;
}): string {
  const parts = [...opts.managed];
  if (opts.nativeProvider && opts.nativeProvider !== 'other' && opts.nativeProvider !== 'unknown') {
    parts.push(prettySecurityProvider(opts.nativeProvider));
  }
  if (parts.length === 0) return 'None detected';
  const rtp = opts.rtp === true ? ' (RTP on)' : opts.rtp === false ? ' (RTP off)' : '';
  return parts.join(' + ') + rtp;
}

/** The answer for the whole population is "on" only when it is on for every Windows device. */
function uacInterceptionFields({ windowsDevices, enabledDevices }: UacInterceptionCount) {
  return {
    ...(windowsDevices > 0 ? { uacInterceptionEnabled: enabledDevices === windowsDevices } : {}),
    uacInterceptionDevices: enabledDevices,
    uacInterceptionWindowsDevices: windowsDevices,
  };
}

function emptySummary(
  orgRow: { id: string; name: string } | undefined,
  generatedAt: string,
  includeCis = true,
  backupRequired = true,
  includeOrgWideEvidence = true,
) {
  return {
    org: { id: orgRow?.id ?? '', name: orgRow?.name ?? 'Unknown' },
    generatedAt,
    deviceCount: 0,
    controls: {
      edrCoveragePct: null,
      edrUnknownCount: 0,
      anyAvCoveragePct: null,
      anyAvUnknownCount: 0,
      avAssessedCount: 0,
      unprotectedCount: 0,
      encryptionPct: null,
      encryptionUnknownCount: 0,
      firewallPct: null,
      firewallUnknownCount: 0,
      patchCurrentPct: null,
      patchUnknownCount: 0,
      passwordComplexityPct: null,
      passwordUnknownCount: 0,
      localAdminExposurePct: null,
      localAdminUnknownCount: 0,
      avDefinitionsCurrentPct: null,
      cisAvgPassRate: null,
      cisIncluded: includeCis,
      cisAssessedCount: 0,
      backupRequired,
      ...(includeOrgWideEvidence ? {
        identityProviderConnected: false,
        backupConfigured: false,
        backupEncrypted: null,
        dnsFilteringActive: false,
        dnsFilteringSyncStatus: null,
      } : {}),
    },
    ...(includeOrgWideEvidence ? { privilegedAccess: {
      ...uacInterceptionFields({ windowsDevices: 0, enabledDevices: 0 }),
      activePamRules: 0,
      elevationsInWindow: 0,
      elevationsApproved: 0,
      elevationsDenied: 0,
      mfaStepUpEnforced: false
    } } : {}),
    securityProducts: [],
    ...(includeOrgWideEvidence ? { postureScore: null } : {}),
  } satisfies PostureSummary;
}

/**
 * Managed devices of the org that the report's site filter left out, so the
 * PDF's "N devices in scope" reconciles with the org's other reports (#12044).
 * Only for an org-wide caller with a site filter: a site-restricted caller is
 * never told how many devices exist outside its sites.
 */
async function countExcludedBySiteFilter(
  orgId: string,
  inScopeCount: number,
  siteFilter: string[],
  authority: OrgReportExecutionAuthority,
): Promise<number | undefined> {
  if (siteFilter.length === 0 || authority.scope.kind !== 'unrestricted') return undefined;
  const [row] = await db
    .select({ managedDeviceCount: sql<number>`count(*)::int` })
    .from(devices)
    .where(and(...managedDeviceConditions(orgId)));
  return Math.max(0, Number(row?.managedDeviceCount ?? 0) - inScopeCount);
}

/**
 * The cover's posture score, for the same devices as every other figure
 * (#12134). An unfiltered org-wide run keeps the org snapshot — the score the
 * dashboard and earlier runs show. A run narrowed by a site filter or a
 * site-restricted authority scores its own devices instead: the mean of each
 * in-scope device's latest score, which is how the org snapshot is built from
 * the whole org. Null when no in-scope device has been scored.
 */
async function scopedPostureScore(
  orgId: string,
  deviceIds: string[],
  siteFilter: string[],
  authority: OrgReportExecutionAuthority,
  orgWideScore: number | null,
): Promise<number | null> {
  if (authority.scope.kind === 'unrestricted' && siteFilter.length === 0) return orgWideScore;
  const scores = await listLatestPostureScoresByOrgs([orgId], deviceIds);
  if (scores.length === 0) return null;
  const mean = scores.reduce((sum, row) => sum + row.overallScore, 0) / scores.length;
  return Math.max(0, Math.min(100, Math.round(mean)));
}

export async function generateSecurityCompliancePostureReport(
  orgId: string,
  rawConfig: Record<string, unknown>,
  authority: OrgReportExecutionAuthority,
): Promise<ReportResult> {
  const cfg = securityCompliancePostureConfigSchema.parse(rawConfig ?? {});
  const generatedAt = new Date().toISOString();

  assertReportExecutionPreflight(
    orgId,
    cfg,
    authority,
    'security_compliance_posture',
  );
  const restrictedScope = authority.scope.kind === 'restricted'
    ? authority.scope
    : null;
  if (restrictedScope && restrictedScope.siteIds.length === 0) {
    return {
      rows: [],
      rowCount: 0,
      generatedAt,
      summary: emptySummary(
        { id: orgId, name: 'Unknown' },
        generatedAt,
        cfg.includeCis,
        cfg.backupRequired,
        false,
      ),
    };
  }

  const evidence = await loadPostureEvidence(
    authority.scope,
    postureEvidencePolicyFromReportConfig(cfg),
    new Date(generatedAt),
    // EDR provider framework (#8166): a portal (customer self-service) run
    // honours the strict portal EDR flag.
    { edrEvidenceAllowed: () => edrReportEvidenceAllowed(orgId, authority) },
  );
  const orgRow = evidence.org ?? undefined;
  const deviceCount = evidence.deviceCount;
  const excludedBySiteFilterCount = await countExcludedBySiteFilter(orgId, deviceCount, cfg.sites, authority);
  const excludedField = excludedBySiteFilterCount === undefined ? {} : { excludedBySiteFilterCount };
  if (deviceCount === 0) {
    return {
      rows: [],
      rowCount: 0,
      generatedAt,
      summary: {
        ...emptySummary(
          orgRow,
          generatedAt,
          cfg.includeCis,
          cfg.backupRequired,
          authority.scope.kind === 'unrestricted',
        ),
        ...excludedField,
      } satisfies PostureSummary,
    };
  }

  const c = evidence.controls;
  const w = evidence.report.orgWide;
  const elevationsApproved = w ? w.elevationRows.filter((e) => e.approvedAt != null).length : 0;
  const elevationsDenied = w ? w.elevationRows.filter((e) => e.deniedByUserId != null).length : 0;

  const rows = evidence.devices.map((d) => {
    const isManaged = d.managed.length > 0;
    const vuln = evidence.report.vulnByDevice.get(d.id) ?? { critical: 0, high: 0 };
    return {
      hostname: d.hostname,
      site: d.siteName ?? null,
      os: d.osType ?? '',
      protection: d.hasStatusRow || isManaged
        ? protectionLabel({ managed: d.managed, nativeProvider: d.nativeProvider, rtp: d.realTimeProtection })
        : 'No data',
      protectionManaged: isManaged,
      realTimeProtection: d.realTimeProtection,
      avDefinitionsAgeDays: d.avDefinitionsAgeDays,
      encryption: d.statusFresh ? d.encryption : 'no data',
      firewall: d.statusFresh ? d.firewall : null,
      localAdmins: d.localAdmins,
      patchAssessed: d.patchAssessed,
      pendingPatches: d.pendingPatches,
      criticalPatches: d.criticalPatches,
      openVulnCritical: vuln.critical,
      openVulnHigh: vuln.high,
      cisPassRate: d.cisPassRate,
      // Lets the PDF tell apart two devices that share a hostname (#12044).
      lastSeenAt: d.lastSeenAt ? new Date(d.lastSeenAt).toISOString() : null,
      posture: null
    } satisfies Record<PostureDeviceRowKey, unknown>;
  });

  // An integration that exists but is failing to sync is not "active" for the
  // purpose of an attestation. Treat lastSyncStatus 'error' as degraded.
  const dnsSyncStatus = w?.dns?.lastSyncStatus ?? null;
  const dnsActive = Boolean(w?.dns) && dnsSyncStatus !== 'error';

  const securityProducts = buildSecurityProductInventory(evidence.report.productEvidence);
  const postureScore = await scopedPostureScore(
    orgId,
    evidence.devices.map((d) => d.id),
    cfg.sites,
    authority,
    w?.postureRow?.overallScore ?? null,
  );

  const summary = {
      org: { id: orgRow?.id ?? orgId, name: orgRow?.name ?? 'Unknown' },
      generatedAt,
      deviceCount,
      ...excludedField,
      controls: {
        // EDR/AV denominators are the ASSESSED devices (spec §19.7): a device
        // Breeze has no evidence about is an explicit unknown, not a failure.
        // EDR counts a self-reported EDR product too, as the inventory does;
        // AV needs protection evidence, so a device that checked in without
        // reporting protection is not assessed rather than unprotected (#12044).
        edrCoveragePct: pctOrNull(evidence.report.edrProtected, c.edr_coverage.assessed),
        edrUnknownCount: evidence.report.edrUnknown,
        anyAvCoveragePct: pctOrNull(evidence.report.avProtected, evidence.report.avAssessed),
        anyAvUnknownCount: evidence.report.anyAvUnknown,
        avAssessedCount: evidence.report.avAssessed,
        unprotectedCount: evidence.report.unprotected,
        encryptionPct: pctOrNull(c.disk_encryption.passing, c.disk_encryption.assessed),
        encryptionUnknownCount: deviceCount - c.disk_encryption.assessed,
        firewallPct: pctOrNull(c.host_firewall.passing, c.host_firewall.assessed),
        firewallUnknownCount: deviceCount - c.host_firewall.assessed,
        patchCurrentPct: pctOrNull(c.os_patch_currency.passing, c.os_patch_currency.assessed),
        patchUnknownCount: deviceCount - c.os_patch_currency.assessed,
        passwordComplexityPct: pctOrNull(c.password_policy.passing, c.password_policy.assessed),
        passwordUnknownCount: deviceCount - c.password_policy.assessed,
        localAdminExposurePct: pctOrNull(c.least_privilege.assessed - c.least_privilege.passing, c.least_privilege.assessed),
        localAdminUnknownCount: deviceCount - c.least_privilege.assessed,
        avDefinitionsCurrentPct: pctOrNull(c.definitions_current.passing, c.definitions_current.assessed),
        cisAvgPassRate: c.hardening_baseline.aggregatePct,
        cisIncluded: cfg.includeCis,
        cisAssessedCount: evidence.report.cisAssessedCount,
        backupRequired: cfg.backupRequired,
        ...(w ? {
          // Proves an identity provider is CONNECTED, not that MFA is enforced.
          // Real MFA enforcement is privilegedAccess.mfaStepUpEnforced.
          identityProviderConnected: Boolean(w.m365 || w.google),
          // A third party counts once it has at least one fresh successful
          // backup on an in-scope device (#6012).
          backupConfigured: Boolean(w.backup || w.c2c || evidence.report.backupProviders.coveredDeviceCount > 0),
          backupEncrypted: w.backup ? Boolean(w.backup.encryption) : null,
          dnsFilteringActive: dnsActive,
          dnsFilteringSyncStatus: dnsSyncStatus,
        } : {}),
      },
      ...(w ? { privilegedAccess: {
        ...uacInterceptionFields(await countUacInterception(orgId, evidence.devices)),
        activePamRules: w.pamRuleRows.length,
        windowDays: cfg.windowDays,
        elevationsInWindow: w.elevationRows.length,
        elevationsApproved,
        elevationsDenied,
        mfaStepUpEnforced: w.mfaStepUpEnforced
      } } : {}),
      securityProducts,
      postureScore,
  } satisfies PostureSummary;

  return { rows, rowCount: rows.length, generatedAt, summary };
}
