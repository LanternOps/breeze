import { failingSettingsLeftOut } from './passwordPolicySettings';
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, lte, ne, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';

import { db } from '../db';
import {
  deviceConnections,
  devicePatches,
  devices,
  OUTSTANDING_DEVICE_PATCH_STATUSES,
  patches,
  securityPostureOrgSnapshots,
  securityPostureSnapshots,
  securityStatus,
  securityThreats
} from '../db/schema';
import { loadPatchScannedDevices } from './patchScanEvidence';
import { EFFECTIVE_PATCH_SEVERITY_SQL } from './patchSeverityOverlay';
import { AV_START_SCORE, AV_UNDATED_PENALTY, hasSecurityReading } from './securityFactorReading';
import { normalizeSiteAllowlist } from './siteAllowlist';

import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
const SECURITY_FACTOR_WEIGHTS = {
  patch_compliance: 25,
  encryption: 15,
  av_health: 15,
  firewall: 10,
  open_ports: 10,
  password_policy: 10,
  os_currency: 10,
  admin_exposure: 5
} as const;

type SecurityFactorKey = keyof typeof SECURITY_FACTOR_WEIGHTS;
type SecurityRiskLevel = 'low' | 'medium' | 'high' | 'critical';

const factorLabels: Record<SecurityFactorKey, string> = {
  patch_compliance: 'Patch Compliance',
  encryption: 'Disk Encryption',
  av_health: 'AV Health',
  firewall: 'Firewall Status',
  open_ports: 'Open Ports Exposure',
  password_policy: 'Password Policy',
  os_currency: 'OS Currency',
  admin_exposure: 'Admin Exposure'
};

type FactorResult = {
  score: number;
  confidence: number;
  dataGap?: string;
  evidence?: Record<string, unknown>;
};

type FactorScores = Record<SecurityFactorKey, FactorResult>;

export interface SecurityPostureItem {
  orgId: string;
  deviceId: string;
  deviceName: string;
  osType: 'windows' | 'macos' | 'linux';
  deviceStatus: 'online' | 'offline' | 'maintenance' | 'decommissioned' | 'quarantined' | 'updating' | 'pending';
  capturedAt: string;
  overallScore: number;
  riskLevel: SecurityRiskLevel;
  factors: FactorScores;
  recommendations: Array<{
    id: string;
    category: SecurityFactorKey;
    title: string;
    priority: 'critical' | 'high' | 'medium' | 'low';
    impact: number;
    summary: string;
  }>;
}

export interface SecurityPostureSummary {
  overallScore: number;
  devicesAudited: number;
  lowRiskDevices: number;
  mediumRiskDevices: number;
  highRiskDevices: number;
  criticalRiskDevices: number;
  factors: Record<SecurityFactorKey, number>;
  topIssues: Array<{ category: SecurityFactorKey; label: string; score: number }>;
}

export interface SecurityPostureFilter {
  orgId?: string;
  orgIds?: string[];
  /**
   * Exact-device allowlist (`auth.allowedDeviceIds`, set only for AI agent
   * runs — and for a device-LESS analysis run it is the ONLY axis present).
   * Undefined = unrestricted; `[]` = nothing in scope, which returns no rows.
   * Narrowing here rather than post-fetch matters because `limit` is applied
   * by the query: filtering afterwards produced short pages (#6096).
   */
  deviceIds?: readonly string[];
  /**
   * Site allowlist (`auth.allowedSiteIds`). Undefined = unrestricted; `[]` (or
   * a malformed value) = nothing in scope. Matches the device's CURRENT site.
   * Applied in SQL so `limit` and the counts cover visible devices only.
   */
  siteIds?: readonly string[];
  minScore?: number;
  maxScore?: number;
  riskLevel?: SecurityRiskLevel;
  search?: string;
  limit?: number;
}

type DeviceInput = {
  orgId: string;
  deviceId: string;
  deviceName: string;
  osType: 'windows' | 'macos' | 'linux';
  deviceStatus: 'online' | 'offline' | 'maintenance' | 'decommissioned' | 'quarantined' | 'updating' | 'pending';
  osVersion: string;
  security: {
    realTimeProtection: boolean | null;
    definitionsDate: Date | null;
    threatCount: number | null;
    firewallEnabled: boolean | null;
    encryptionStatus: string | null;
    encryptionDetails: unknown;
    localAdminSummary: unknown;
    passwordPolicySummary: unknown;
  };
  /** Whether the device ever sent a patch scan, by the rule of the patch compliance numbers. */
  patchScanned: boolean;
  patchStats: {
    totalCriticalAndImportant: number;
    installedCriticalAndImportant: number;
  };
  activeThreats: number;
  portStats: {
    listeningPortCount: number;
    riskyPortCount: number;
  };
};

type DeviceSnapshotRecord = typeof securityPostureSnapshots.$inferSelect;

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function toRiskLevel(score: number): SecurityRiskLevel {
  if (score >= 85) return 'low';
  if (score >= 70) return 'medium';
  if (score >= 45) return 'high';
  return 'critical';
}

function normalizeEncryptionStatus(raw?: string | null): 'encrypted' | 'partial' | 'unencrypted' | 'unknown' {
  if (!raw) return 'unknown';
  const value = raw.toLowerCase();
  if (value.includes('partial')) return 'partial';
  // 'unencrypted' must be checked before 'encrypted' -- 'encrypted' is a
  // substring of 'unencrypted', so the original order classified every
  // unencrypted device as encrypted and scored it 100 in the posture score
  // (the same #1831 substring bug fixed in routes/security/helpers.ts).
  if (value.includes('unencrypted') || value.includes('off') || value.includes('disabled')) return 'unencrypted';
  if (value.includes('encrypted')) return 'encrypted';
  return 'unknown';
}

function getEncryptionVolumeCoverage(rawDetails: unknown): number | null {
  if (!rawDetails || typeof rawDetails !== 'object') return null;
  const details = rawDetails as Record<string, unknown>;
  const volumes = Array.isArray(details.volumes) ? details.volumes : null;
  if (!volumes || volumes.length === 0) return null;
  const protectedCount = volumes.filter((volume) => {
    if (!volume || typeof volume !== 'object') return false;
    const v = volume as Record<string, unknown>;
    return Boolean(v.protected ?? v.encrypted);
  }).length;
  return Math.round((protectedCount / volumes.length) * 100);
}

export function scorePatchCompliance(input: DeviceInput): FactorResult {
  const total = input.patchStats.totalCriticalAndImportant;
  if (total <= 0 && input.patchScanned) {
    return {
      score: 100,
      confidence: 0.9,
      evidence: { totalCriticalAndImportant: 0, installedCriticalAndImportant: 0 }
    };
  }
  if (total <= 0) {
    return {
      score: 100,
      confidence: 0.35,
      dataGap: 'No patch scan was received from this device.',
      evidence: { totalCriticalAndImportant: 0, installedCriticalAndImportant: 0 }
    };
  }

  const score = clampScore((input.patchStats.installedCriticalAndImportant / total) * 100);
  return {
    score,
    confidence: 0.9,
    evidence: {
      totalCriticalAndImportant: total,
      installedCriticalAndImportant: input.patchStats.installedCriticalAndImportant
    }
  };
}

export function scoreEncryption(input: DeviceInput): FactorResult {
  const volumeCoverage = getEncryptionVolumeCoverage(input.security.encryptionDetails);
  if (volumeCoverage !== null) {
    return {
      score: clampScore(volumeCoverage),
      confidence: 0.95,
      evidence: { volumeCoverage }
    };
  }

  const normalized = normalizeEncryptionStatus(input.security.encryptionStatus);
  if (normalized === 'encrypted') {
    return { score: 100, confidence: 0.7, evidence: { encryptionStatus: normalized } };
  }
  if (normalized === 'partial') {
    return { score: 60, confidence: 0.65, evidence: { encryptionStatus: normalized } };
  }
  if (normalized === 'unencrypted') {
    return { score: 0, confidence: 0.7, evidence: { encryptionStatus: normalized } };
  }
  return {
    score: 50,
    confidence: 0.3,
    dataGap: 'Encryption status was unavailable.',
    // The agent's own word tells a device that cannot encrypt (`unsupported`) from one nobody read.
    evidence: { encryptionStatus: normalized, reportedStatus: input.security.encryptionStatus?.trim() || null }
  };
}

export function scoreAvHealth(input: DeviceInput): FactorResult {
  // A null reading means the agent's AV collector failed (#8043): score it as a
  // neutral data gap like firewall/encryption do, not as protection off (#8252).
  const rtp = input.security.realTimeProtection;
  let score: number = rtp === true ? AV_START_SCORE.on : rtp === null ? AV_START_SCORE.unread : AV_START_SCORE.off;
  let confidence = input.security.realTimeProtection === null ? 0.3 : 0.9;
  const evidence: Record<string, unknown> = {
    realTimeProtection: input.security.realTimeProtection ?? null,
    activeThreats: input.activeThreats,
    threatCount: input.security.threatCount ?? 0
  };

  if (input.security.definitionsDate) {
    const ageHours = (Date.now() - input.security.definitionsDate.getTime()) / (1000 * 60 * 60);
    evidence.definitionsAgeHours = Math.round(ageHours);
    if (ageHours > 72) score -= 35;
    else if (ageHours > 24) score -= 20;
  } else {
    confidence = Math.min(confidence, 0.6);
    evidence.definitionsAgeHours = null;
    score -= AV_UNDATED_PENALTY;
  }

  const activeThreats = Math.max(0, input.activeThreats, input.security.threatCount ?? 0);
  score -= Math.min(30, activeThreats * 5);

  return {
    score: clampScore(score),
    confidence,
    dataGap: input.security.realTimeProtection === null ? 'Real-time AV status is unavailable.' : undefined,
    evidence
  };
}

function scoreFirewall(input: DeviceInput): FactorResult {
  if (input.security.firewallEnabled === true) {
    return { score: 100, confidence: 0.95, evidence: { firewallEnabled: true } };
  }
  if (input.security.firewallEnabled === false) {
    return { score: 0, confidence: 0.95, evidence: { firewallEnabled: false } };
  }
  return {
    score: 50,
    confidence: 0.3,
    dataGap: 'Firewall status was unavailable.',
    evidence: { firewallEnabled: null }
  };
}

const riskyPorts = new Set([22, 23, 445, 3389, 5900, 3306, 5432, 6379, 27017]);
const riskyPortValues = Array.from(riskyPorts.values());

function scoreOpenPorts(input: DeviceInput): FactorResult {
  const portCount = input.portStats.listeningPortCount;
  const riskyCount = input.portStats.riskyPortCount;

  if (portCount === 0) {
    return {
      score: input.deviceStatus === 'online' ? STAND_IN_PORTS_SCORE.online : STAND_IN_PORTS_SCORE.offline,
      confidence: 0.35,
      dataGap: 'No listening-port telemetry available.',
      evidence: { listeningPortCount: 0, riskyPortCount: 0 }
    };
  }

  const basePenalty = Math.max(0, portCount - 12) * 3;
  const riskyPenalty = riskyCount * 10;

  return {
    score: clampScore(100 - basePenalty - riskyPenalty),
    confidence: 0.65,
    evidence: {
      listeningPortCount: portCount,
      riskyPortCount: riskyCount
    }
  };
}

export function scorePasswordPolicy(input: DeviceInput): FactorResult {
  const raw = input.security.passwordPolicySummary;
  if (!raw || typeof raw !== 'object') {
    return {
      score: 60,
      confidence: 0.25,
      dataGap: 'Password policy summary was unavailable.',
      evidence: {}
    };
  }

  const policy = raw as Record<string, unknown>;
  const minLength = typeof policy.minLength === 'number' ? policy.minLength : null;
  const complexityEnabled = typeof policy.complexityEnabled === 'boolean' ? policy.complexityEnabled : null;
  const maxAgeDays = typeof policy.maxAgeDays === 'number' ? policy.maxAgeDays : null;
  const lockoutThreshold = typeof policy.lockoutThreshold === 'number' ? policy.lockoutThreshold : null;

  // Not scored (the weighting is unchanged), but a measured failure to a reader that counts devices.
  const failingLeftOut = failingSettingsLeftOut(raw, input.osType);

  const checks = [
    minLength !== null ? minLength >= 12 : null,
    complexityEnabled !== null ? complexityEnabled : null,
    // 0 means passwords never expire (the Windows agent reports it that way).
    maxAgeDays !== null ? maxAgeDays > 0 && maxAgeDays <= 90 : null,
    lockoutThreshold !== null ? lockoutThreshold > 0 && lockoutThreshold <= 5 : null
  ];
  const knownChecks = checks.filter((value): value is boolean => value !== null);
  if (knownChecks.length === 0) {
    return {
      score: 60,
      confidence: 0.25,
      dataGap: 'Password policy summary had no parseable checks.',
      evidence: { minLength, complexityEnabled, maxAgeDays, lockoutThreshold, failingLeftOut }
    };
  }

  const passed = knownChecks.filter(Boolean).length;
  return {
    score: clampScore((passed / knownChecks.length) * 100),
    confidence: Math.max(0.35, Math.min(0.9, knownChecks.length / 4)),
    evidence: { minLength, complexityEnabled, maxAgeDays, lockoutThreshold, checksEvaluated: knownChecks.length, failingLeftOut }
  };
}

function scoreOsCurrency(input: DeviceInput): FactorResult {
  const value = input.osVersion.toLowerCase();
  let score = 75;

  if (input.osType === 'windows') {
    if (value.includes('windows 11')) score = 100;
    else if (value.includes('windows 10')) score = 85;
    else if (value.includes('server 2022')) score = 95;
    else if (value.includes('server 2019')) score = 80;
    else if (value.includes('server 2016')) score = 60;
    else score = 45;
  } else if (input.osType === 'macos') {
    const major = Number.parseInt(value.split(/[. ]/).find((chunk) => /^\d+$/.test(chunk)) ?? '0', 10);
    if (major >= 14) score = 100;
    else if (major >= 13) score = 90;
    else if (major >= 12) score = 70;
    else score = 50;
  } else {
    if (value.includes('ubuntu 24') || value.includes('debian 12') || value.includes('rhel 9')) score = 90;
    else if (value.includes('ubuntu 22') || value.includes('debian 11') || value.includes('rhel 8')) score = 80;
    else score = 70;
  }

  return {
    score,
    confidence: 0.55,
    evidence: { osType: input.osType, osVersion: input.osVersion }
  };
}

function scoreAdminExposure(input: DeviceInput): FactorResult {
  const raw = input.security.localAdminSummary;
  if (!raw || typeof raw !== 'object') {
    return {
      score: 70,
      confidence: 0.3,
      dataGap: 'Local admin summary was unavailable.',
      evidence: {}
    };
  }

  const summary = raw as Record<string, unknown>;
  const adminCount = typeof summary.adminCount === 'number'
    ? summary.adminCount
    : typeof summary.count === 'number'
      ? summary.count
      : null;

  if (adminCount === null) {
    return {
      score: 70,
      confidence: 0.3,
      dataGap: 'Local admin summary did not include admin count.',
      evidence: summary
    };
  }

  let score = 100;
  if (adminCount > 6) score = 15;
  else if (adminCount > 4) score = 40;
  else if (adminCount > 2) score = 70;

  return {
    score,
    confidence: 0.75,
    evidence: { adminCount }
  };
}

function computeDeviceFactors(input: DeviceInput): FactorScores {
  return {
    patch_compliance: scorePatchCompliance(input),
    encryption: scoreEncryption(input),
    av_health: scoreAvHealth(input),
    firewall: scoreFirewall(input),
    open_ports: scoreOpenPorts(input),
    password_policy: scorePasswordPolicy(input),
    os_currency: scoreOsCurrency(input),
    admin_exposure: scoreAdminExposure(input)
  };
}

function computeOverallScore(factors: FactorScores): number {
  const weightedSum = Object.entries(SECURITY_FACTOR_WEIGHTS).reduce((sum, [key, weight]) => {
    const score = factors[key as SecurityFactorKey].score;
    return sum + score * (weight / 100);
  }, 0);
  return clampScore(weightedSum);
}

function priorityFromImpact(impact: number): 'critical' | 'high' | 'medium' | 'low' {
  if (impact >= 20) return 'critical';
  if (impact >= 12) return 'high';
  if (impact >= 7) return 'medium';
  return 'low';
}

function buildRecommendations(factors: FactorScores): Array<{
  id: string;
  category: SecurityFactorKey;
  title: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  impact: number;
  summary: string;
}> {
  return (Object.keys(factors) as SecurityFactorKey[])
    .map((category) => {
      const factor = factors[category];
      const weight = SECURITY_FACTOR_WEIGHTS[category];
      const impact = Math.round(((100 - factor.score) * weight) / 100);
      return {
        id: `rec-${category}`,
        category,
        title: `Improve ${factorLabels[category]}`,
        priority: priorityFromImpact(impact),
        impact,
        summary: factor.dataGap
          ? `${factorLabels[category]} data is incomplete. Collect richer telemetry before remediation.`
          : `${factorLabels[category]} is below target. Focus this factor to improve posture quickly.`
      };
    })
    .filter((item) => item.impact > 0)
    .sort((a, b) => b.impact - a.impact)
    .slice(0, 8);
}

function toDevicePosture(input: DeviceInput, capturedAt: Date): SecurityPostureItem {
  const factors = computeDeviceFactors(input);
  const overallScore = computeOverallScore(factors);
  return {
    orgId: input.orgId,
    deviceId: input.deviceId,
    deviceName: input.deviceName,
    osType: input.osType,
    deviceStatus: input.deviceStatus,
    capturedAt: capturedAt.toISOString(),
    overallScore,
    riskLevel: toRiskLevel(overallScore),
    factors,
    recommendations: buildRecommendations(factors)
  };
}

function buildSummary(items: SecurityPostureItem[]): SecurityPostureSummary {
  if (items.length === 0) {
    return {
      overallScore: 0,
      devicesAudited: 0,
      lowRiskDevices: 0,
      mediumRiskDevices: 0,
      highRiskDevices: 0,
      criticalRiskDevices: 0,
      factors: {
        patch_compliance: 0,
        encryption: 0,
        av_health: 0,
        firewall: 0,
        open_ports: 0,
        password_policy: 0,
        os_currency: 0,
        admin_exposure: 0
      },
      topIssues: []
    };
  }

  const factorTotals: Record<SecurityFactorKey, number> = {
    patch_compliance: 0,
    encryption: 0,
    av_health: 0,
    firewall: 0,
    open_ports: 0,
    password_policy: 0,
    os_currency: 0,
    admin_exposure: 0
  };

  for (const item of items) {
    for (const factorKey of Object.keys(factorTotals) as SecurityFactorKey[]) {
      factorTotals[factorKey] += item.factors[factorKey].score;
    }
  }

  const averages = Object.fromEntries(
    (Object.keys(factorTotals) as SecurityFactorKey[]).map((factorKey) => [
      factorKey,
      clampScore(factorTotals[factorKey] / items.length)
    ])
  ) as Record<SecurityFactorKey, number>;

  const overallScore = clampScore(items.reduce((sum, item) => sum + item.overallScore, 0) / items.length);
  const lowRiskDevices = items.filter((item) => item.riskLevel === 'low').length;
  const mediumRiskDevices = items.filter((item) => item.riskLevel === 'medium').length;
  const highRiskDevices = items.filter((item) => item.riskLevel === 'high').length;
  const criticalRiskDevices = items.filter((item) => item.riskLevel === 'critical').length;

  const topIssues = (Object.keys(averages) as SecurityFactorKey[])
    .map((key) => ({ category: key, label: factorLabels[key], score: averages[key] }))
    .sort((a, b) => a.score - b.score)
    .slice(0, 3);

  return {
    overallScore,
    devicesAudited: items.length,
    lowRiskDevices,
    mediumRiskDevices,
    highRiskDevices,
    criticalRiskDevices,
    factors: averages,
    topIssues
  };
}

async function loadDeviceInputsForOrg(orgId: string): Promise<DeviceInput[]> {
  const baseRows = await db
    .select({
      orgId: devices.orgId,
      deviceId: devices.id,
      deviceName: devices.hostname,
      osType: devices.osType,
      deviceStatus: devices.status,
      osVersion: devices.osVersion,
      realTimeProtection: securityStatus.realTimeProtection,
      definitionsDate: securityStatus.definitionsDate,
      threatCount: securityStatus.threatCount,
      firewallEnabled: securityStatus.firewallEnabled,
      encryptionStatus: securityStatus.encryptionStatus,
      encryptionDetails: securityStatus.encryptionDetails,
      localAdminSummary: securityStatus.localAdminSummary,
      passwordPolicySummary: securityStatus.passwordPolicySummary
    })
    .from(devices)
    .leftJoin(securityStatus, eq(securityStatus.deviceId, devices.id))
    // Ephemeral Quick Support devices sit in the hidden 'quick_support' org that
    // deliberately stays inside accessibleOrgIds for RLS — keep them out of the
    // posture coverage denominator.
    .where(and(
      eq(devices.orgId, orgId),
      eq(devices.isEphemeral, false), notParkedDeviceCondition(),
      sql`${devices.status} <> 'decommissioned'`,
    ));

  if (baseRows.length === 0) return [];

  const deviceIds = baseRows.map((row) => row.deviceId);

  const [scannedDevices, patchRows, threatRows, portRows] = await Promise.all([
    loadPatchScannedDevices(deviceIds),
    db
      .select({
        deviceId: devicePatches.deviceId,
        // Effective per-device severity (patchSeverityOverlay.ts): falls back
        // to this device's own reported severity when the shared, un-tenanted
        // `patches.severity` is 'unknown' (the permanent state for
        // microsoft/apple/linux/custom sources). Computed per device_patches
        // row, inside a query already pinned to this org's deviceIds, before
        // the groupBy below folds rows together — never mixed across orgs.
        severity: EFFECTIVE_PATCH_SEVERITY_SQL,
        status: devicePatches.status,
        count: sql<number>`count(*)`
      })
      .from(devicePatches)
      .innerJoin(patches, eq(devicePatches.patchId, patches.id))
      // The score is installed / (installed + outstanding). A 'missing' row is
      // one the last scan no longer reported, and a failed install is counted
      // while the device still reports the patch as pending.
      .where(and(
        inArray(devicePatches.deviceId, deviceIds),
        inArray(devicePatches.status, ['installed', ...OUTSTANDING_DEVICE_PATCH_STATUSES]),
      ))
      .groupBy(devicePatches.deviceId, EFFECTIVE_PATCH_SEVERITY_SQL, devicePatches.status),
    db
      .select({
        deviceId: securityThreats.deviceId,
        count: sql<number>`count(*)`
      })
      .from(securityThreats)
      .where(and(inArray(securityThreats.deviceId, deviceIds), inArray(securityThreats.status, ['detected', 'failed']),
        // No action in Breeze can clear a Defender detection without a file path (#3695).
        or(ne(securityThreats.provider, 'windows_defender'), isNotNull(securityThreats.filePath))))
      .groupBy(securityThreats.deviceId),
    db
      .select({
        deviceId: deviceConnections.deviceId,
        listeningPortCount: sql<number>`count(distinct ${deviceConnections.localPort}) filter (where ${deviceConnections.remoteAddr} is null or coalesce(lower(${deviceConnections.state}), '') like 'listen%')`,
        riskyPortCount: sql<number>`count(distinct ${deviceConnections.localPort}) filter (where (${deviceConnections.remoteAddr} is null or coalesce(lower(${deviceConnections.state}), '') like 'listen%') and ${deviceConnections.localPort} in (${sql.join(riskyPortValues.map((port) => sql`${port}`), sql`, `)}))`
      })
      .from(deviceConnections)
      .where(inArray(deviceConnections.deviceId, deviceIds))
      .groupBy(deviceConnections.deviceId)
  ]);

  const patchMap = new Map<string, { totalCriticalAndImportant: number; installedCriticalAndImportant: number }>();
  for (const row of patchRows) {
    if (row.severity !== 'critical' && row.severity !== 'important') continue;
    const current = patchMap.get(row.deviceId) ?? { totalCriticalAndImportant: 0, installedCriticalAndImportant: 0 };
    const count = Number(row.count ?? 0);
    current.totalCriticalAndImportant += count;
    if (row.status === 'installed') {
      current.installedCriticalAndImportant += count;
    }
    patchMap.set(row.deviceId, current);
  }

  const threatMap = new Map<string, number>();
  for (const row of threatRows) {
    threatMap.set(row.deviceId, Number(row.count ?? 0));
  }

  const portStatsMap = new Map<string, { listeningPortCount: number; riskyPortCount: number }>();
  for (const row of portRows) {
    portStatsMap.set(row.deviceId, {
      listeningPortCount: Number(row.listeningPortCount ?? 0),
      riskyPortCount: Number(row.riskyPortCount ?? 0)
    });
  }

  return baseRows.map((row) => ({
    orgId: row.orgId,
    deviceId: row.deviceId,
    deviceName: row.deviceName,
    osType: row.osType,
    deviceStatus: row.deviceStatus,
    osVersion: row.osVersion,
    security: {
      realTimeProtection: row.realTimeProtection,
      definitionsDate: row.definitionsDate,
      threatCount: row.threatCount,
      firewallEnabled: row.firewallEnabled,
      encryptionStatus: row.encryptionStatus,
      encryptionDetails: row.encryptionDetails,
      localAdminSummary: row.localAdminSummary,
      passwordPolicySummary: row.passwordPolicySummary
    },
    patchScanned: scannedDevices.has(row.deviceId),
    patchStats: patchMap.get(row.deviceId) ?? { totalCriticalAndImportant: 0, installedCriticalAndImportant: 0 },
    activeThreats: threatMap.get(row.deviceId) ?? 0,
    portStats: portStatsMap.get(row.deviceId) ?? { listeningPortCount: 0, riskyPortCount: 0 }
  }));
}

async function getLatestDeviceSnapshotsForOrg(orgId: string): Promise<Map<string, DeviceSnapshotRecord>> {
  const rankedSnapshots = db
    .select({
      id: securityPostureSnapshots.id,
      orgId: securityPostureSnapshots.orgId,
      deviceId: securityPostureSnapshots.deviceId,
      capturedAt: securityPostureSnapshots.capturedAt,
      overallScore: securityPostureSnapshots.overallScore,
      riskLevel: securityPostureSnapshots.riskLevel,
      patchComplianceScore: securityPostureSnapshots.patchComplianceScore,
      encryptionScore: securityPostureSnapshots.encryptionScore,
      avHealthScore: securityPostureSnapshots.avHealthScore,
      firewallScore: securityPostureSnapshots.firewallScore,
      openPortsScore: securityPostureSnapshots.openPortsScore,
      passwordPolicyScore: securityPostureSnapshots.passwordPolicyScore,
      osCurrencyScore: securityPostureSnapshots.osCurrencyScore,
      adminExposureScore: securityPostureSnapshots.adminExposureScore,
      factorDetails: securityPostureSnapshots.factorDetails,
      recommendations: securityPostureSnapshots.recommendations,
      rn: sql<number>`row_number() over (partition by ${securityPostureSnapshots.deviceId} order by ${securityPostureSnapshots.capturedAt} desc)`.as('rn')
    })
    .from(securityPostureSnapshots)
    .where(eq(securityPostureSnapshots.orgId, orgId))
    .as('ranked_security_posture_snapshots');

  const rows = await db
    .select({
      id: rankedSnapshots.id,
      orgId: rankedSnapshots.orgId,
      deviceId: rankedSnapshots.deviceId,
      capturedAt: rankedSnapshots.capturedAt,
      overallScore: rankedSnapshots.overallScore,
      riskLevel: rankedSnapshots.riskLevel,
      patchComplianceScore: rankedSnapshots.patchComplianceScore,
      encryptionScore: rankedSnapshots.encryptionScore,
      avHealthScore: rankedSnapshots.avHealthScore,
      firewallScore: rankedSnapshots.firewallScore,
      openPortsScore: rankedSnapshots.openPortsScore,
      passwordPolicyScore: rankedSnapshots.passwordPolicyScore,
      osCurrencyScore: rankedSnapshots.osCurrencyScore,
      adminExposureScore: rankedSnapshots.adminExposureScore,
      factorDetails: rankedSnapshots.factorDetails,
      recommendations: rankedSnapshots.recommendations
    })
    .from(rankedSnapshots)
    .where(eq(rankedSnapshots.rn, 1));

  const latest = new Map<string, DeviceSnapshotRecord>();
  for (const row of rows) {
    latest.set(row.deviceId, row as DeviceSnapshotRecord);
  }
  return latest;
}

function changedTopFactors(previous: DeviceSnapshotRecord, next: SecurityPostureItem): boolean {
  const previousFactors: Array<[SecurityFactorKey, number]> = [
    ['patch_compliance', previous.patchComplianceScore],
    ['encryption', previous.encryptionScore],
    ['av_health', previous.avHealthScore],
    ['firewall', previous.firewallScore],
    ['open_ports', previous.openPortsScore],
    ['password_policy', previous.passwordPolicyScore],
    ['os_currency', previous.osCurrencyScore],
    ['admin_exposure', previous.adminExposureScore]
  ];
  const nextFactors: Array<[SecurityFactorKey, number]> = [
    ['patch_compliance', next.factors.patch_compliance.score],
    ['encryption', next.factors.encryption.score],
    ['av_health', next.factors.av_health.score],
    ['firewall', next.factors.firewall.score],
    ['open_ports', next.factors.open_ports.score],
    ['password_policy', next.factors.password_policy.score],
    ['os_currency', next.factors.os_currency.score],
    ['admin_exposure', next.factors.admin_exposure.score]
  ];
  const prevTop = previousFactors.sort((a, b) => a[1] - b[1]).slice(0, 3).map(([key]) => key).join(',');
  const nextTop = nextFactors.sort((a, b) => a[1] - b[1]).slice(0, 3).map(([key]) => key).join(',');
  return prevTop !== nextTop;
}

export async function computeAndPersistOrgSecurityPosture(orgId: string): Promise<{
  capturedAt: string;
  devices: SecurityPostureItem[];
  summary: SecurityPostureSummary;
  changedDevices: Array<{
    orgId: string;
    deviceId: string;
    previousScore: number | null;
    currentScore: number;
    delta: number;
    previousRiskLevel: SecurityRiskLevel | null;
    currentRiskLevel: SecurityRiskLevel;
    changedFactors: SecurityFactorKey[];
  }>;
}> {
  const capturedAt = new Date();
  const inputs = await loadDeviceInputsForOrg(orgId);
  const devicesPosture = inputs.map((input) => toDevicePosture(input, capturedAt));
  const summary = buildSummary(devicesPosture);
  const previousMap = await getLatestDeviceSnapshotsForOrg(orgId);
  const changedDevices: Array<{
    orgId: string;
    deviceId: string;
    previousScore: number | null;
    currentScore: number;
    delta: number;
    previousRiskLevel: SecurityRiskLevel | null;
    currentRiskLevel: SecurityRiskLevel;
    changedFactors: SecurityFactorKey[];
  }> = [];

  await db.transaction(async (tx) => {
    if (devicesPosture.length > 0) {
      await tx.insert(securityPostureSnapshots).values(
        devicesPosture.map((item) => ({
          orgId: item.orgId,
          deviceId: item.deviceId,
          capturedAt,
          overallScore: item.overallScore,
          riskLevel: item.riskLevel,
          patchComplianceScore: item.factors.patch_compliance.score,
          encryptionScore: item.factors.encryption.score,
          avHealthScore: item.factors.av_health.score,
          firewallScore: item.factors.firewall.score,
          openPortsScore: item.factors.open_ports.score,
          passwordPolicyScore: item.factors.password_policy.score,
          osCurrencyScore: item.factors.os_currency.score,
          adminExposureScore: item.factors.admin_exposure.score,
          factorDetails: item.factors,
          recommendations: item.recommendations
        }))
      );
    }

    await tx.insert(securityPostureOrgSnapshots).values({
      orgId,
      capturedAt,
      overallScore: summary.overallScore,
      devicesAudited: summary.devicesAudited,
      lowRiskDevices: summary.lowRiskDevices,
      mediumRiskDevices: summary.mediumRiskDevices,
      highRiskDevices: summary.highRiskDevices,
      criticalRiskDevices: summary.criticalRiskDevices,
      patchComplianceScore: summary.factors.patch_compliance,
      encryptionScore: summary.factors.encryption,
      avHealthScore: summary.factors.av_health,
      firewallScore: summary.factors.firewall,
      openPortsScore: summary.factors.open_ports,
      passwordPolicyScore: summary.factors.password_policy,
      osCurrencyScore: summary.factors.os_currency,
      adminExposureScore: summary.factors.admin_exposure,
      topIssues: summary.topIssues,
      summary: {
        generatedBy: 'security-posture-service',
        devicesAudited: summary.devicesAudited,
        devicesMeasured: devicesPosture.filter(hasSecurityReading).length
      }
    });
  });

  for (const item of devicesPosture) {
    const previous = previousMap.get(item.deviceId);
    const changedFactors = (Object.keys(SECURITY_FACTOR_WEIGHTS) as SecurityFactorKey[])
      .filter((key) => {
        if (!previous) return true;
        const prevValue = key === 'patch_compliance'
          ? previous.patchComplianceScore
          : key === 'encryption'
            ? previous.encryptionScore
            : key === 'av_health'
              ? previous.avHealthScore
              : key === 'firewall'
                ? previous.firewallScore
                : key === 'open_ports'
                  ? previous.openPortsScore
                  : key === 'password_policy'
                    ? previous.passwordPolicyScore
                    : key === 'os_currency'
                      ? previous.osCurrencyScore
                      : previous.adminExposureScore;
        return Math.abs(prevValue - item.factors[key].score) >= 5;
      });

    const delta = previous ? item.overallScore - previous.overallScore : item.overallScore;
    const riskChanged = previous ? previous.riskLevel !== item.riskLevel : true;
    const significantDelta = previous ? Math.abs(delta) >= 5 : true;
    const topFactorsChanged = previous ? changedTopFactors(previous, item) : true;
    if (!significantDelta && !riskChanged && !topFactorsChanged) continue;

    changedDevices.push({
      orgId: item.orgId,
      deviceId: item.deviceId,
      previousScore: previous?.overallScore ?? null,
      currentScore: item.overallScore,
      delta,
      previousRiskLevel: previous?.riskLevel ?? null,
      currentRiskLevel: item.riskLevel,
      changedFactors
    });
  }

  return {
    capturedAt: capturedAt.toISOString(),
    devices: devicesPosture,
    summary,
    changedDevices
  };
}

type LatestPostureRow = {
  id: string;
  orgId: string;
  deviceId: string;
  capturedAt: Date;
  overallScore: number;
  riskLevel: SecurityRiskLevel;
  patchComplianceScore: number;
  encryptionScore: number;
  avHealthScore: number;
  firewallScore: number;
  openPortsScore: number;
  passwordPolicyScore: number;
  osCurrencyScore: number;
  adminExposureScore: number;
  factorDetails: unknown;
  recommendations: unknown;
};

function hydratePostureRows(rows: LatestPostureRow[], deviceRows: Array<{
  id: string;
  orgId: string;
  hostname: string;
  osType: 'windows' | 'macos' | 'linux';
  status: 'online' | 'offline' | 'maintenance' | 'decommissioned' | 'quarantined' | 'updating' | 'pending';
}>): SecurityPostureItem[] {
  const deviceMap = new Map(deviceRows.map((row) => [row.id, row]));
  return rows
    .map((row) => {
      const device = deviceMap.get(row.deviceId);
      if (!device) return null;
      const factors: FactorScores = {
        patch_compliance: { score: row.patchComplianceScore, confidence: 1 },
        encryption: { score: row.encryptionScore, confidence: 1 },
        av_health: { score: row.avHealthScore, confidence: 1 },
        firewall: { score: row.firewallScore, confidence: 1 },
        open_ports: { score: row.openPortsScore, confidence: 1 },
        password_policy: { score: row.passwordPolicyScore, confidence: 1 },
        os_currency: { score: row.osCurrencyScore, confidence: 1 },
        admin_exposure: { score: row.adminExposureScore, confidence: 1 }
      };
      if (row.factorDetails && typeof row.factorDetails === 'object') {
        const detailObj = row.factorDetails as Record<string, FactorResult>;
        for (const key of Object.keys(factors) as SecurityFactorKey[]) {
          if (detailObj[key] && typeof detailObj[key].score === 'number') {
            factors[key] = detailObj[key];
          }
        }
      }

      return {
        orgId: row.orgId,
        deviceId: row.deviceId,
        deviceName: device.hostname,
        osType: device.osType,
        deviceStatus: device.status,
        capturedAt: row.capturedAt.toISOString(),
        overallScore: row.overallScore,
        riskLevel: row.riskLevel,
        factors,
        recommendations: Array.isArray(row.recommendations)
          ? row.recommendations as SecurityPostureItem['recommendations']
          : []
      };
    })
    .filter((row): row is SecurityPostureItem => row !== null);
}

export async function listLatestSecurityPosture(filter: SecurityPostureFilter): Promise<SecurityPostureItem[]> {
  // A restricted caller with nothing in scope must see nothing. `inArray(col, [])`
  // already compiles to `false`, but short-circuiting keeps it explicit and
  // saves the round trip.
  if (filter.deviceIds && filter.deviceIds.length === 0) return [];
  const siteIds = normalizeSiteAllowlist(filter.siteIds);
  if (siteIds && siteIds.length === 0) return [];

  const maxLimit = Math.min(Math.max(Number(filter.limit ?? 500), 1), 2000);
  const scopeConditions: SQL[] = [];
  if (filter.orgId) {
    scopeConditions.push(eq(securityPostureSnapshots.orgId, filter.orgId));
  } else if (filter.orgIds && filter.orgIds.length > 0) {
    scopeConditions.push(inArray(securityPostureSnapshots.orgId, filter.orgIds));
  }
  if (filter.deviceIds) {
    scopeConditions.push(inArray(securityPostureSnapshots.deviceId, [...filter.deviceIds]));
  }

  const rankedSnapshots = db
    .select({
      id: securityPostureSnapshots.id,
      orgId: securityPostureSnapshots.orgId,
      deviceId: securityPostureSnapshots.deviceId,
      capturedAt: securityPostureSnapshots.capturedAt,
      overallScore: securityPostureSnapshots.overallScore,
      riskLevel: securityPostureSnapshots.riskLevel,
      patchComplianceScore: securityPostureSnapshots.patchComplianceScore,
      encryptionScore: securityPostureSnapshots.encryptionScore,
      avHealthScore: securityPostureSnapshots.avHealthScore,
      firewallScore: securityPostureSnapshots.firewallScore,
      openPortsScore: securityPostureSnapshots.openPortsScore,
      passwordPolicyScore: securityPostureSnapshots.passwordPolicyScore,
      osCurrencyScore: securityPostureSnapshots.osCurrencyScore,
      adminExposureScore: securityPostureSnapshots.adminExposureScore,
      factorDetails: securityPostureSnapshots.factorDetails,
      recommendations: securityPostureSnapshots.recommendations,
      rn: sql<number>`row_number() over (partition by ${securityPostureSnapshots.deviceId} order by ${securityPostureSnapshots.capturedAt} desc)`.as('rn')
    })
    .from(securityPostureSnapshots)
    .where(scopeConditions.length > 0 ? and(...scopeConditions) : undefined)
    .as('ranked_security_posture_snapshots');

  const latestConditions: SQL[] = [eq(rankedSnapshots.rn, 1)];
  if (typeof filter.minScore === 'number') {
    latestConditions.push(gte(rankedSnapshots.overallScore, filter.minScore));
  }
  if (typeof filter.maxScore === 'number') {
    latestConditions.push(lte(rankedSnapshots.overallScore, filter.maxScore));
  }
  if (filter.riskLevel) {
    latestConditions.push(eq(rankedSnapshots.riskLevel, filter.riskLevel));
  }
  if (filter.search) {
    latestConditions.push(ilike(devices.hostname, `%${filter.search}%`));
  }
  if (siteIds) {
    latestConditions.push(inArray(devices.siteId, [...siteIds]));
  }

  const rows = await db
    .select({
      id: rankedSnapshots.id,
      orgId: rankedSnapshots.orgId,
      deviceId: rankedSnapshots.deviceId,
      capturedAt: rankedSnapshots.capturedAt,
      overallScore: rankedSnapshots.overallScore,
      riskLevel: rankedSnapshots.riskLevel,
      patchComplianceScore: rankedSnapshots.patchComplianceScore,
      encryptionScore: rankedSnapshots.encryptionScore,
      avHealthScore: rankedSnapshots.avHealthScore,
      firewallScore: rankedSnapshots.firewallScore,
      openPortsScore: rankedSnapshots.openPortsScore,
      passwordPolicyScore: rankedSnapshots.passwordPolicyScore,
      osCurrencyScore: rankedSnapshots.osCurrencyScore,
      adminExposureScore: rankedSnapshots.adminExposureScore,
      factorDetails: rankedSnapshots.factorDetails,
      recommendations: rankedSnapshots.recommendations,
      idForDevice: devices.id,
      orgIdForDevice: devices.orgId,
      hostname: devices.hostname,
      osType: devices.osType,
      status: devices.status
    })
    .from(rankedSnapshots)
    .innerJoin(devices, eq(devices.id, rankedSnapshots.deviceId))
    .where(and(...latestConditions))
    .orderBy(asc(rankedSnapshots.overallScore), desc(rankedSnapshots.capturedAt))
    .limit(maxLimit);

  if (rows.length === 0) return [];

  const latestRows: LatestPostureRow[] = rows.map((row) => ({
    id: row.id,
    orgId: row.orgId,
    deviceId: row.deviceId,
    capturedAt: row.capturedAt,
    overallScore: row.overallScore,
    riskLevel: row.riskLevel,
    patchComplianceScore: row.patchComplianceScore,
    encryptionScore: row.encryptionScore,
    avHealthScore: row.avHealthScore,
    firewallScore: row.firewallScore,
    openPortsScore: row.openPortsScore,
    passwordPolicyScore: row.passwordPolicyScore,
    osCurrencyScore: row.osCurrencyScore,
    adminExposureScore: row.adminExposureScore,
    factorDetails: row.factorDetails,
    recommendations: row.recommendations
  }));

  const deviceRows = rows.map((row) => ({
    id: row.idForDevice,
    orgId: row.orgIdForDevice,
    hostname: row.hostname,
    osType: row.osType,
    status: row.status
  }));

  return hydratePostureRows(latestRows, deviceRows);
}

export interface SecurityPostureCounts {
  total: number;
  averageScore: number;
  lowRiskDevices: number;
  mediumRiskDevices: number;
  highRiskDevices: number;
  criticalRiskDevices: number;
}

const EMPTY_SECURITY_POSTURE_COUNTS: SecurityPostureCounts = {
  total: 0, averageScore: 0, lowRiskDevices: 0, mediumRiskDevices: 0, highRiskDevices: 0, criticalRiskDevices: 0
};

/**
 * A-W05 fix 1: `listLatestSecurityPosture` returns a bounded, worst-first
 * page. Reducing a fleet summary over just that page (the old behavior)
 * silently reports the N worst devices as the whole fleet's posture once
 * N < the true device count. This runs the SAME scope/filter conditions
 * with no limit/offset as a SQL aggregate, so the counts are exact over the
 * entire filtered set regardless of page size.
 */
export async function getSecurityPostureCounts(filter: SecurityPostureFilter): Promise<SecurityPostureCounts> {
  if (filter.deviceIds && filter.deviceIds.length === 0) return EMPTY_SECURITY_POSTURE_COUNTS;
  const siteIds = normalizeSiteAllowlist(filter.siteIds);
  if (siteIds && siteIds.length === 0) return EMPTY_SECURITY_POSTURE_COUNTS;

  const scopeConditions: SQL[] = [];
  if (filter.orgId) {
    scopeConditions.push(eq(securityPostureSnapshots.orgId, filter.orgId));
  } else if (filter.orgIds && filter.orgIds.length > 0) {
    scopeConditions.push(inArray(securityPostureSnapshots.orgId, filter.orgIds));
  }
  if (filter.deviceIds) {
    scopeConditions.push(inArray(securityPostureSnapshots.deviceId, [...filter.deviceIds]));
  }

  const rankedSnapshots = db
    .select({
      deviceId: securityPostureSnapshots.deviceId,
      overallScore: securityPostureSnapshots.overallScore,
      riskLevel: securityPostureSnapshots.riskLevel,
      rn: sql<number>`row_number() over (partition by ${securityPostureSnapshots.deviceId} order by ${securityPostureSnapshots.capturedAt} desc)`.as('rn')
    })
    .from(securityPostureSnapshots)
    .where(scopeConditions.length > 0 ? and(...scopeConditions) : undefined)
    .as('ranked_security_posture_counts');

  const latestConditions: SQL[] = [eq(rankedSnapshots.rn, 1)];
  if (typeof filter.minScore === 'number') {
    latestConditions.push(gte(rankedSnapshots.overallScore, filter.minScore));
  }
  if (typeof filter.maxScore === 'number') {
    latestConditions.push(lte(rankedSnapshots.overallScore, filter.maxScore));
  }
  if (filter.riskLevel) {
    latestConditions.push(eq(rankedSnapshots.riskLevel, filter.riskLevel));
  }
  if (filter.search) {
    latestConditions.push(ilike(devices.hostname, `%${filter.search}%`));
  }
  if (siteIds) {
    latestConditions.push(inArray(devices.siteId, [...siteIds]));
  }

  const [row] = await db
    .select({
      total: sql<number>`count(*)`,
      avgScore: sql<number>`avg(${rankedSnapshots.overallScore})`,
      low: sql<number>`count(*) filter (where ${rankedSnapshots.riskLevel} = 'low')`,
      medium: sql<number>`count(*) filter (where ${rankedSnapshots.riskLevel} = 'medium')`,
      high: sql<number>`count(*) filter (where ${rankedSnapshots.riskLevel} = 'high')`,
      critical: sql<number>`count(*) filter (where ${rankedSnapshots.riskLevel} = 'critical')`,
    })
    .from(rankedSnapshots)
    .innerJoin(devices, eq(devices.id, rankedSnapshots.deviceId))
    .where(and(...latestConditions));

  if (!row || Number(row.total) === 0) return EMPTY_SECURITY_POSTURE_COUNTS;

  return {
    total: Number(row.total),
    averageScore: Math.round(Number(row.avgScore ?? 0)),
    lowRiskDevices: Number(row.low),
    mediumRiskDevices: Number(row.medium),
    highRiskDevices: Number(row.high),
    criticalRiskDevices: Number(row.critical),
  };
}

/**
 * Latest persisted overall posture score per device for a set of orgs — one
 * batched query, no limit, scores only (no factor hydration). Same
 * latest-snapshot-per-device ranking as `listLatestSecurityPosture`; used by
 * the partner dashboard rollup (#11039). Callers pass already-authorized
 * orgIds plus the exact device ids they display, so hidden (ephemeral, parked,
 * decommissioned) devices never skew the score and the window only ranks
 * snapshots of those devices.
 */
export async function listLatestPostureScoresByOrgs(
  orgIds: readonly string[],
  deviceIds: readonly string[]
): Promise<Array<{ orgId: string; deviceId: string; overallScore: number }>> {
  if (orgIds.length === 0 || deviceIds.length === 0) return [];
  const ranked = db
    .select({
      orgId: securityPostureSnapshots.orgId,
      deviceId: securityPostureSnapshots.deviceId,
      overallScore: securityPostureSnapshots.overallScore,
      rn: sql<number>`row_number() over (partition by ${securityPostureSnapshots.deviceId} order by ${securityPostureSnapshots.capturedAt} desc)`.as('rn')
    })
    .from(securityPostureSnapshots)
    .where(and(
      inArray(securityPostureSnapshots.orgId, [...orgIds]),
      inArray(securityPostureSnapshots.deviceId, [...deviceIds])
    ))
    .as('ranked_partner_posture_scores');
  const rows = await db
    .select({ orgId: ranked.orgId, deviceId: ranked.deviceId, overallScore: ranked.overallScore })
    .from(ranked)
    .where(eq(ranked.rn, 1));
  return rows.map((r) => ({ orgId: r.orgId, deviceId: r.deviceId, overallScore: Number(r.overallScore) }));
}

export async function getLatestSecurityPostureForDevice(deviceId: string): Promise<SecurityPostureItem | null> {
  const [row] = await db
    .select({
      id: securityPostureSnapshots.id,
      orgId: securityPostureSnapshots.orgId,
      deviceId: securityPostureSnapshots.deviceId,
      capturedAt: securityPostureSnapshots.capturedAt,
      overallScore: securityPostureSnapshots.overallScore,
      riskLevel: securityPostureSnapshots.riskLevel,
      patchComplianceScore: securityPostureSnapshots.patchComplianceScore,
      encryptionScore: securityPostureSnapshots.encryptionScore,
      avHealthScore: securityPostureSnapshots.avHealthScore,
      firewallScore: securityPostureSnapshots.firewallScore,
      openPortsScore: securityPostureSnapshots.openPortsScore,
      passwordPolicyScore: securityPostureSnapshots.passwordPolicyScore,
      osCurrencyScore: securityPostureSnapshots.osCurrencyScore,
      adminExposureScore: securityPostureSnapshots.adminExposureScore,
      factorDetails: securityPostureSnapshots.factorDetails,
      recommendations: securityPostureSnapshots.recommendations
    })
    .from(securityPostureSnapshots)
    .where(eq(securityPostureSnapshots.deviceId, deviceId))
    .orderBy(desc(securityPostureSnapshots.capturedAt))
    .limit(1);

  if (!row) return null;

  const [device] = await db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      hostname: devices.hostname,
      osType: devices.osType,
      status: devices.status
    })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);

  if (!device) return null;
  return hydratePostureRows([row], [device])[0] ?? null;
}

type TrendScoreRow = {
  /** Organization the snapshot (or rebuilt run) belongs to. */
  orgId: string;
  capturedAt: Date;
  /** Weight across orgs within a day (#9643): the snapshot's device count. */
  devicesAudited: number;
  /** Devices with a reading, as the run stored it or as its device snapshots say; null for an older run. */
  devicesMeasured?: number | null;
  overallScore: number;
  patchComplianceScore: number;
  encryptionScore: number;
  avHealthScore: number;
  firewallScore: number;
  openPortsScore: number;
  passwordPolicyScore: number;
  osCurrencyScore: number;
  adminExposureScore: number;
};

/** The open ports score of a device that sent no ports, by its status. */
const STAND_IN_PORTS_SCORE = { online: 60, offline: 75 } as const;

/**
 * The scores a run stores when no device sent anything: `computeDeviceFactors`
 * gives every device the same stand-ins. The open ports one differs by device
 * status, and the OS version is known from enrollment and says nothing.
 */
const STAND_IN_SCORES = {
  patchComplianceScore: 100,
  encryptionScore: 50,
  avHealthScore: AV_START_SCORE.unread - AV_UNDATED_PENALTY,
  firewallScore: 50,
  passwordPolicyScore: 60,
  adminExposureScore: 70
} as const;

/**
 * Whether a run says anything about its organization. A run without readings has
 * a score too (about 65, from stand-ins), which is not a point of the trend. A
 * run that did not store its number of measured devices is judged by its scores.
 */
function runWasMeasured(row: TrendScoreRow): boolean {
  if (row.devicesAudited === 0 || row.devicesMeasured === 0) return false;
  if (row.devicesMeasured != null) return true;
  const ports = Number(row.openPortsScore);
  return ports < STAND_IN_PORTS_SCORE.online || ports > STAND_IN_PORTS_SCORE.offline
    || (Object.keys(STAND_IN_SCORES) as Array<keyof typeof STAND_IN_SCORES>)
      .some((key) => Number(row[key]) !== STAND_IN_SCORES[key]);
}

/** A factor with a reading, the rule of `hasSecurityReading`: no data gap, or a gap that still tells something. */
const MEASURED_FACTOR_PATH = `$.* ? (!exists(@.dataGap) || @.evidence.failingLeftOut > 0
  || (@.evidence.reportedStatus.type() == "string" && !(@.evidence.reportedStatus like_regex "^unknown$" flag "i")))`;

/**
 * How many devices of a run had a reading, from their own snapshots: any score
 * that is no stand-in, or else a factor with a reading (a clean patch scan
 * scores as a missing one). The scores come first, so the details are read only
 * for a device that seems silent. Averages would not do: one firewall that is on
 * and one that is off average to the stand-in.
 */
function measuredDevicesInRun(): SQL<number> {
  const snapshot = securityPostureSnapshots;
  const otherScore = sql.join(
    (Object.keys(STAND_IN_SCORES) as Array<keyof typeof STAND_IN_SCORES>)
      .map((key) => sql`${snapshot[key]} <> ${STAND_IN_SCORES[key]}`),
    sql` or `,
  );
  return sql<number>`count(*) filter (where case
    when ${otherScore} or ${snapshot.openPortsScore} not in (${STAND_IN_PORTS_SCORE.online}, ${STAND_IN_PORTS_SCORE.offline}) then true
    else jsonb_path_exists(${snapshot.factorDetails} - 'os_currency', ${MEASURED_FACTOR_PATH}::jsonpath)
  end)::int`;
}

/**
 * One trend point per UTC day. Posture runs hourly, so an org writes many
 * snapshots a day; each day keeps only each org's LAST snapshot of that day,
 * and those are then device-weighted across orgs (#9643). Averaging the
 * hourly snapshots made the latest point ("Current score") drift from the
 * overview score, which reflects the latest posture (#9926).
 */
function groupTrendPoints(rows: TrendScoreRow[]): Array<Record<string, string | number>> {
  const latestByDayAndOrg = new Map<string, Map<string, TrendScoreRow>>();
  for (const row of rows) {
    if (!runWasMeasured(row)) continue;
    const day = row.capturedAt.toISOString().slice(0, 10);
    let byOrg = latestByDayAndOrg.get(day);
    if (!byOrg) {
      byOrg = new Map();
      latestByDayAndOrg.set(day, byOrg);
    }
    const existing = byOrg.get(row.orgId);
    if (!existing || row.capturedAt.getTime() > existing.capturedAt.getTime()) {
      byOrg.set(row.orgId, row);
    }
  }

  return Array.from(latestByDayAndOrg.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([timestamp, byOrg]) => computeTrendPoint(timestamp, Array.from(byOrg.values())));
}

/**
 * Organization snapshots carry no device or site lineage, so a site-restricted
 * trend is rebuilt from the per-device snapshots of devices currently in an
 * allowed site. Each posture run writes every device snapshot and the org
 * snapshot with one `captured_at`, so grouping by (org, captured_at) yields the
 * org snapshot that run would have written for the visible devices; those then
 * go through the same latest-per-org daily grouping as stored org snapshots.
 */
async function listSiteScopedTrendRuns(
  params: { orgId?: string; orgIds?: string[] },
  since: Date,
  siteIds: readonly string[],
): Promise<TrendScoreRow[]> {
  const conditions: SQL[] = [
    gte(securityPostureSnapshots.capturedAt, since),
    inArray(devices.siteId, [...siteIds]),
  ];
  if (params.orgId) {
    conditions.push(eq(securityPostureSnapshots.orgId, params.orgId));
  } else if (params.orgIds && params.orgIds.length > 0) {
    conditions.push(inArray(securityPostureSnapshots.orgId, params.orgIds));
  }

  const avgScore = (column: AnyColumn) =>
    sql<number>`round(avg(${column}))::int`;

  return db
    .select({
      orgId: securityPostureSnapshots.orgId,
      capturedAt: securityPostureSnapshots.capturedAt,
      devicesAudited: sql<number>`count(*)::int`,
      devicesMeasured: measuredDevicesInRun(),
      overallScore: avgScore(securityPostureSnapshots.overallScore),
      patchComplianceScore: avgScore(securityPostureSnapshots.patchComplianceScore),
      encryptionScore: avgScore(securityPostureSnapshots.encryptionScore),
      avHealthScore: avgScore(securityPostureSnapshots.avHealthScore),
      firewallScore: avgScore(securityPostureSnapshots.firewallScore),
      openPortsScore: avgScore(securityPostureSnapshots.openPortsScore),
      passwordPolicyScore: avgScore(securityPostureSnapshots.passwordPolicyScore),
      osCurrencyScore: avgScore(securityPostureSnapshots.osCurrencyScore),
      adminExposureScore: avgScore(securityPostureSnapshots.adminExposureScore)
    })
    .from(securityPostureSnapshots)
    .innerJoin(devices, eq(devices.id, securityPostureSnapshots.deviceId))
    .where(and(...conditions))
    .groupBy(securityPostureSnapshots.orgId, securityPostureSnapshots.capturedAt)
    .orderBy(desc(securityPostureSnapshots.capturedAt));
}

export async function getSecurityPostureTrend(params: {
  orgId?: string;
  orgIds?: string[];
  /** Site allowlist: undefined = unrestricted; `[]` (or malformed) = no points. */
  siteIds?: readonly string[];
  days: number;
}): Promise<Array<Record<string, string | number>>> {
  const since = new Date(Date.now() - params.days * 24 * 60 * 60 * 1000);
  const siteIds = normalizeSiteAllowlist(params.siteIds);
  if (siteIds) {
    if (siteIds.length === 0) return [];
    return groupTrendPoints(await listSiteScopedTrendRuns(params, since, siteIds));
  }

  const conditions = [gte(securityPostureOrgSnapshots.capturedAt, since)];
  if (params.orgId) {
    conditions.push(eq(securityPostureOrgSnapshots.orgId, params.orgId));
  } else if (params.orgIds && params.orgIds.length > 0) {
    conditions.push(inArray(securityPostureOrgSnapshots.orgId, params.orgIds));
  }

  const rows = await db
    .select({
      orgId: securityPostureOrgSnapshots.orgId,
      capturedAt: securityPostureOrgSnapshots.capturedAt,
      devicesAudited: securityPostureOrgSnapshots.devicesAudited,
      devicesMeasured: sql<number | null>`(${securityPostureOrgSnapshots.summary}->>'devicesMeasured')::int`,
      overallScore: securityPostureOrgSnapshots.overallScore,
      patchComplianceScore: securityPostureOrgSnapshots.patchComplianceScore,
      encryptionScore: securityPostureOrgSnapshots.encryptionScore,
      avHealthScore: securityPostureOrgSnapshots.avHealthScore,
      firewallScore: securityPostureOrgSnapshots.firewallScore,
      openPortsScore: securityPostureOrgSnapshots.openPortsScore,
      passwordPolicyScore: securityPostureOrgSnapshots.passwordPolicyScore,
      osCurrencyScore: securityPostureOrgSnapshots.osCurrencyScore,
      adminExposureScore: securityPostureOrgSnapshots.adminExposureScore
    })
    .from(securityPostureOrgSnapshots)
    .where(and(...conditions))
    .orderBy(desc(securityPostureOrgSnapshots.capturedAt));

  return groupTrendPoints(rows);
}

export function computeTrendPoint(
  timestamp: string,
  entries: Array<{
    /**
     * Device count behind the snapshot. Entries are weighted by it so the
     * book-wide trend equals the device-weighted overview score (#9643).
     * Omitted/zero-total falls back to an equal average.
     */
    devicesAudited?: number;
    overallScore: number;
    patchComplianceScore: number;
    encryptionScore: number;
    avHealthScore: number;
    firewallScore: number;
    openPortsScore: number;
    passwordPolicyScore: number;
    osCurrencyScore: number;
    adminExposureScore: number;
  }>
): Record<string, string | number> {
  if (entries.length === 0) {
    return {
      timestamp,
      overall: 0,
      antivirus: 0,
      firewall: 0,
      encryption: 0,
      open_ports: 0,
      password_policy: 0,
      os_currency: 0,
      admin_accounts: 0,
      patch_compliance: 0,
      vulnerability_management: 0
    };
  }

  const weightOf = (entry: (typeof entries)[number]) => Math.max(0, Number(entry.devicesAudited ?? 1));
  const totalWeight = entries.reduce((sum, entry) => sum + weightOf(entry), 0);
  const avg = (
    key: Exclude<keyof (typeof entries)[number], 'devicesAudited'>
  ) => totalWeight > 0
    ? clampScore(entries.reduce((sum, entry) => sum + Number(entry[key] ?? 0) * weightOf(entry), 0) / totalWeight)
    : clampScore(entries.reduce((sum, entry) => sum + Number(entry[key] ?? 0), 0) / entries.length);

  const overall = avg('overallScore');
  const antivirus = avg('avHealthScore');
  const firewall = avg('firewallScore');
  const encryption = avg('encryptionScore');
  const openPorts = avg('openPortsScore');
  const passwordPolicy = avg('passwordPolicyScore');
  const osCurrency = avg('osCurrencyScore');
  const adminAccounts = avg('adminExposureScore');
  const patchCompliance = avg('patchComplianceScore');
  // Keep vulnerability trend aligned with recommendation logic: exposure + OS currency.
  const vulnerabilityManagement = clampScore((openPorts + osCurrency) / 2);

  return {
    timestamp,
    overall,
    antivirus,
    firewall,
    encryption,
    open_ports: openPorts,
    password_policy: passwordPolicy,
    os_currency: osCurrency,
    admin_accounts: adminAccounts,
    patch_compliance: patchCompliance,
    vulnerability_management: vulnerabilityManagement
  };
}
