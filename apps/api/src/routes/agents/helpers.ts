import { z } from 'zod';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { randomBytes } from 'crypto';
import { db, withSystemDbAccessContext, getCurrentDbAccessContext, withDbTransaction, withDbTransactionIfHeld } from '../../db';
import type { AgentAuthContext } from '../../middleware/agentAuth';
import {
  devices,
  deviceCommands,
  deviceDisks,
  cisBaselines,
  cisBaselineResults,
  cisRemediationActions,
  softwareComplianceStatus,
  softwarePolicies,
  securityStatus,
  securityThreats,
  securityScans,
  sensitiveDataFindings,
  sensitiveDataScans,
  organizations,
  partners,
  configPolicyAssignments,
  configurationPolicies,
  configPolicyEffectiveFeatureLinks,
  configPolicyFeatureLinks,
  configPolicyEventLogSettings,
  configPolicyHardwareMonitoringSettings,
  configPolicyMonitoringSettings,
  configPolicyOnedriveSettings,
  configPolicyOnedriveLibraries,
  onedriveDeviceState,
  pamOrgConfig,
  agentVersions,
} from '../../db/schema';
import { publishEvent } from '../../services/eventBus';
import { scheduleSoftwareComplianceCheck } from '../../jobs/softwareComplianceWorker';
import {
  recordSensitiveDataFinding,
  recordSensitiveDataRemediationDecision,
  recordSoftwareRemediationDecision
} from '../metrics';
import { queueCommandForExecution } from '../../services/commandQueue';
import { capturedRequesterStillAuthorized, capturedSessionScope } from '../../services/commandAuthorizationSubject';
import { followUpAfterCommit } from '../../services/commandResultFollowUp';
import type { CommandResultAfterCommit } from '../../services/commandResultHandlers';
import { releaseFilesystemScanGenerationForCommand } from '../../services/filesystemScanGenerationRelease';
import { parseCisCollectorOutput } from '../../services/cisHardening';
import { VENDOR_STAGES, vendorStage } from '../../services/vendorCanary';
import {
  claimFilesystemScanGeneration,
  setFilesystemScanGeneration,
  getFilesystemScanState,
  mergeFilesystemAnalysisPayload,
  parseFilesystemAnalysisStdout,
  readCheckpointPendingDirectories,
  readHotDirectories,
  saveFilesystemSnapshot,
  upsertFilesystemScanState,
} from '../../services/filesystemAnalysis';
import {
  AUTOMATIC_SCAN_WORKERS, decideAutomaticScan, loadAutomaticScanFacts, volumeUsedPercent,
  type AutomaticScanDecision,
} from '../../services/filesystemAutomaticScan';
import { BoundedTtlMap } from '../../utils/boundedTtlMap';
import { evaluateSoftwarePolicyArming, recordSoftwarePolicyAudit } from '../../services/softwarePolicyService';
import { MAX_DERIVED_SERVICE_WATCHES, serviceObservationKey } from '../../services/softwarePolicyServiceRules';
import {
  resolvePatchConfigPolicyForDevice,
  patchExclusiveWindowsUpdateFromPolicySet,
  buildRoleOsFilterConditions,
  matchesRoleOsFilter,
} from '../../services/featureConfigResolver';
import { resolveEffectiveWarrantyInlineSettings } from '../../services/warrantyPolicyResolution';
import { resolveWakeOnLanSettingsForDevice } from '../../services/featureConfigResolver';
import { hierarchyFor, type DeviceHierarchyOpts } from '../../services/deviceHierarchy';
import { applicableCandidates, candidatesWithLink, policySetFor, type ApplicabilityRule, type DevicePolicySetOpts } from '../../services/devicePolicySet';
import { candidateGroupIdsForDevice, executionCandidatesWithLink, keepExecutionGroupAssignments, withAdmittedGroups } from '../../services/executionGatedAssignments';
import { storedGroupIdsForDevice } from '../../services/executionGroupMembers';
import { devicePolicyCacheOrg, readDevicePolicyCache, writeDevicePolicyCache, type DevicePolicyCacheOpts } from '../../services/devicePolicyCache';
import { warrantyHpCmslCollectionEffective } from '@breeze/shared/validators';
import { policyOwnershipCondition } from '../../services/configPolicyOwnership';
import { HARDWARE_MONITORING_DEFAULTS, hardwareMonitoringInlineSettingsSchema, type HardwareMonitoringInlineSettings } from '@breeze/shared';
import {
  buildResolvedTimeSyncConfigUpdate,
  type TimeSyncConfigUpdate,
} from '../../services/timeSync/configUpdate';
import {
  buildResolvedWorkloadInventoryConfigUpdate,
  type WorkloadInventoryConfigUpdate,
} from '../../services/workloads/configUpdate';
import { loadLegacyDirectConnection, type LegacyDirectConnection } from '../../services/m365DirectGraph';
import { peekUserGroupMembershipCached, resolveUserGroupMembershipCached, type GroupMembershipResult } from '../../services/onedriveGraph';
import { captureException, captureMessage } from '../../services/sentry';
import { orgAgentUpdateConfigCache } from '../../services/agentOrgSettingsCache';
import { isParkedDevice } from '../../services/unassignedPool/deliveryEligibility';
import { deviceTenantAcceptsCommand } from '../../services/tenantWorkEligibility';
import { checkDeviceRemoteToolsPolicy } from '../../services/aiRemoteToolsPolicy';
import { recordFilesystemAutoTriggerSkipped, type FilesystemAutoTrigger } from '../../services/filesystemAnalysisPolicyMetrics';
import { getBinaryEdition } from '../../services/binaryEdition';
import { isUpgradeTargetServable } from '../../services/localBinaryBuild';
import { evaluateOsFloor, noteOsFloorHold, type DeviceOsFacts, type OsFloorHoldReason } from '../../services/agentOsFloor';
import { redactSecretsDeep, redactOptionalSecretText } from '../../services/secretRedaction';
import { threatDetailsWithActionFailure, usableQuarantinePath, type ThreatAction } from '../../services/threatActions';
import { removalRunIdFromPayload, settleRemovalTarget } from '../../services/softwareRemoval/outcomes';
import { CloudflareMtlsService, parseIssuedLeafCertificate } from '../../services/cloudflareMtls';
import { recordIssuedCertificateForDevice, revokeInlineAfterContextExit } from '../../services/deviceMtlsCertificateIssuance';
import { resolveMonitorsForDevice } from '../../services/monitors/monitorResolver';
import { MONITOR_KIND_SPECS, applyOverrides } from '../../services/monitors/kinds';
import { monitorDefinitions } from '../../db/schema/monitorDefinitions';
import { withSecurityFactChanges } from '../../services/deviceFacts/securityChanges';
import { PAM_APPLICABILITY, PAM_DEFAULTS, parsePamSettings, type PamSettings } from './pamSettings';
import {
  resolveAgentUpdateConfig,
  type AgentUpdateConfig,
  type AgentVersionPins,
} from '../../services/agentUpdateConfig';
import { type AgentUpdateSettings } from './agentUpdatePolicy';
import { payloadCarriesRestartSuspendKey } from '../../services/restartSuspendFence';
import {
  normalizeScanPath,
  osRootScanPath,
  parseMaintenanceWindow,
} from '@breeze/shared';
import {
  type SecurityProviderValue,
  type SecurityStatusPayload,
  commandResultSchema,
  securityStatusIngestSchema,
  securityCommandTypes,
  filesystemAnalysisCommandType,
  sensitiveDataCommandTypes,
  filesystemDiskThresholdPercent,
  filesystemThresholdCooldownMinutes,
  filesystemAutoResumeMaxRuns,
  uuidRegex,
} from './schemas';

// Re-export for convenience — route files import as AgentContext
export type AgentContext = AgentAuthContext;

// ============================================
// Generic Utilities
// ============================================

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asBoolean(value: unknown, defaultValue = false): boolean {
  return typeof value === 'boolean' ? value : defaultValue;
}

export function asInt(value: unknown, defaultValue = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.trunc(value);
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return defaultValue;
}

export function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Validates a string is a valid ISO 8601 date (YYYY-MM-DD) suitable for a
 * PostgreSQL `date` column.  Returns the date string or null.
 */
export function sanitizeDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const d = new Date(trimmed + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return null;
  // `new Date()` silently rolls impossible calendar dates over ('2026-02-31'
  // becomes 2026-03-03) and is therefore NOT a validity check on its own. The
  // original string would then reach a Postgres `date` column and raise 22008,
  // aborting the entire enclosing ingest transaction. Round-trip to confirm the
  // date the caller wrote is the date we parsed.
  return d.toISOString().slice(0, 10) === trimmed ? trimmed : null;
}

/**
 * Strict timestamp parser that requires ISO 8601 / RFC 3339 format before
 * accepting — rejects ambiguous locale-dependent strings that `new Date()`
 * might parse inconsistently across JS engines.
 * Returns a Date or null (never throws).
 */
export function sanitizeTimestamp(value: unknown): Date | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const trimmed = value.trim();
  // Must start with an ISO date prefix to rule out locale strings
  if (!/^\d{4}-\d{2}-\d{2}[T ]/.test(trimmed)) return null;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function normalizeStateValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return null;
}

export function readTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && uuidRegex.test(value);
}

export function parseResultJson(stdout: string | undefined): Record<string, unknown> | undefined {
  if (!stdout) return undefined;
  try {
    const parsed = JSON.parse(stdout);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    console.warn('[agents] Failed to parse command result JSON:', stdout?.slice(0, 500));
    return undefined;
  }
}

// ============================================
// Normalization
// ============================================

export function normalizeAgentArchitecture(architecture: string | null | undefined): 'amd64' | 'arm64' | null {
  if (!architecture) return null;
  const normalized = architecture.trim().toLowerCase();
  if (normalized === 'amd64' || normalized === 'x86_64' || normalized === 'x64') {
    return 'amd64';
  }
  if (normalized === 'arm64' || normalized === 'aarch64') {
    return 'arm64';
  }
  return null;
}

export function normalizeProvider(raw: unknown): SecurityProviderValue {
  if (typeof raw !== 'string') return 'other';
  const value = raw.trim().toLowerCase();
  switch (value) {
    case 'windows_defender':
    case 'microsoft_defender':
    case 'defender':
    case 'prov-defender':
      return 'windows_defender';
    case 'bitdefender':
    case 'prov-bitdefender':
      return 'bitdefender';
    case 'sophos':
      return 'sophos';
    case 'sentinelone':
    case 'sentinel_one':
    case 'sentinel':
    case 'prov-sentinelone':
      return 'sentinelone';
    case 'crowdstrike':
    case 'prov-crowdstrike':
      return 'crowdstrike';
    case 'malwarebytes':
    // ThreatDown is Malwarebytes' business rebrand (#7551).
    case 'threatdown':
      return 'malwarebytes';
    case 'eset':
      return 'eset';
    case 'kaspersky':
      return 'kaspersky';
    case 'elastic_defend':
    case 'elastic_endpoint':
    case 'elastic_agent':
    case 'elastic':
      return 'elastic_defend';
    case 'emsisoft':
      return 'emsisoft';
    case 'webroot':
      return 'webroot';
    // WithSecure is F-Secure's business brand (#7551).
    case 'withsecure':
    case 'f-secure':
    case 'f_secure':
    case 'fsecure':
      return 'withsecure';
    // CylancePROTECT, rebranded Aurora Endpoint Defense (#9178).
    case 'cylance':
      return 'cylance';
    // Trend Micro Apex One / Worry-Free / Vision One (#8171).
    case 'trend_micro':
    case 'trendmicro':
    case 'trend-micro':
      return 'trend_micro';
    case 'unknown':
      return 'unknown';
    default:
      return 'other';
  }
}

export function normalizeEncryptionStatus(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (value === '') return null;
  if (value === 'encrypted' || value === 'partial' || value === 'unencrypted' || value === 'unknown') {
    return value;
  }
  if (value.includes('encrypt')) return 'encrypted';
  if (value.includes('unencrypt')) return 'unencrypted';
  return value.slice(0, 50);
}

export function normalizeSeverity(raw: unknown): 'low' | 'medium' | 'high' | 'critical' {
  if (typeof raw !== 'string') return 'medium';
  const value = raw.trim().toLowerCase();
  if (value === 'critical') return 'critical';
  if (value === 'high') return 'high';
  if (value === 'low') return 'low';
  return 'medium';
}

export function normalizeKnownOsType(raw: unknown): 'windows' | 'macos' | 'linux' | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (value === 'windows' || value === 'macos' || value === 'linux') {
    return value;
  }
  return null;
}

export function inferPatchOsType(source: string, deviceOs: unknown): 'windows' | 'macos' | 'linux' | null {
  const normalizedDeviceOs = normalizeKnownOsType(deviceOs);
  if (normalizedDeviceOs) {
    return normalizedDeviceOs;
  }

  switch (source) {
    case 'microsoft':
      return 'windows';
    case 'apple':
      return 'macos';
    case 'linux':
      return 'linux';
    default:
      return null;
  }
}

// ============================================
// Version Comparison / artifact-edition compatibility
// ============================================
//
// Moved to services/agentEditionCompat.ts (#4093) so the DISPATCH path
// (services/commandQueue.ts) can gate on the same predicate the heartbeat
// offer path uses. This module imports services/commandQueue, so a direct
// import in the other direction would be a cycle. Re-exported here: every
// existing import site (and the suites that mock `./helpers`) keeps working.
export {
  parseComparableVersion,
  compareAgentVersions,
  AGENT_EDITION_CHECK_INTRODUCED,
  agentAcceptsServedEdition,
  editionWithheldDetail,
  type EditionWithheldContext,
} from '../../services/agentEditionCompat';

// ============================================
// Policy Probe Processing
// ============================================
//
// Moved to services/policyStateProbes.ts (#12130) so compliance evaluation can
// ask whether a rule's value is collected without importing this module.
// Re-exported here: every existing import site (and the suites that mock
// `./helpers`) keeps working.
export {
  sortPolicyRegistryProbes,
  sortPolicyConfigProbes,
  derivePolicyStateProbesFromRules,
  buildPolicyProbeConfigUpdate,
  MAX_POLICY_STATE_PROBES_PER_ORG,
} from '../../services/policyStateProbes';

// ============================================
// Security Operations
// ============================================

/**
 * The device's security status in a command result: the object under `status`,
 * or the whole result when the command asked for the status and nothing else.
 * Any other result (a scan, a threat action) says nothing about the status and
 * leaves the stored one as it is.
 */
export function getSecurityStatusFromResult(
  commandType: string,
  resultData: Record<string, unknown> | undefined,
): SecurityStatusPayload | undefined {
  if (!resultData) return undefined;

  const nested = isObject(resultData.status) ? resultData.status : undefined;
  const candidate = nested ?? (commandType === securityCommandTypes.collectStatus ? resultData : undefined);
  if (!candidate) return undefined;
  const parsed = securityStatusIngestSchema.safeParse(candidate);
  if (!parsed.success) {
    // Previously this dropped the whole update with no trace at all, which is
    // the same diagnostic dead end #3641 is about — a security-status update
    // that vanishes between the device and the row.
    console.warn(
      '[agents/helpers] Discarding security status result: payload failed validation:',
      parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    );
    return undefined;
  }
  return parsed.data;
}

/**
 * Upsert the device's single security_status row. Returns the normalized
 * `provider` and `threatCount` it wrote so the ingest route can tell a real
 * change from a re-report (#4340). The facts the write changed are announced
 * to the device's groups once the caller's transaction has committed.
 */
export async function upsertSecurityStatusForDevice(
  deviceId: string,
  orgId: string,
  payload: SecurityStatusPayload,
): Promise<{ provider: SecurityProviderValue; threatCount: number }> {
  const avProducts = Array.isArray(payload.avProducts) ? payload.avProducts : [];
  // `preferredProduct` only backfills the top-level summary when the payload
  // omits it entirely. The Go agent always marshals `provider`; it omits
  // `realTimeProtection` / `firewallEnabled` when that collector failed
  // (#7965). A value that is still missing after the fallback is UNKNOWN and is
  // stored as null — never coalesced to `false`, which the antivirus alert
  // checks read as "protection is off". The array itself is persisted below;
  // it is the evidence behind the derived `realTimeProtection` boolean. See
  // #3641 / #3593.
  const preferredProduct = avProducts.find((p) => p.realTimeProtection) ?? avProducts[0];
  const avProductsValue = payload.avProducts ?? null;
  const realTimeProtection = payload.realTimeProtection ?? preferredProduct?.realTimeProtection ?? null;
  // #8538: the agent marshals provider:"other" as its default even when every
  // applicable AV source failed — the failure is signalled only by omitting
  // realTimeProtection (#7965). "other" with an unknown protection reading is
  // therefore "not collected", not an unmapped product (those carry a real
  // true/false reading). Stored as 'unknown'.
  const normalizedProvider = normalizeProvider(payload.provider ?? preferredProduct?.provider);
  const provider: SecurityProviderValue =
    normalizedProvider === 'other' && typeof payload.provider === 'string' && realTimeProtection === null
      ? 'unknown'
      : normalizedProvider;
  const threatCount = payload.threatCount ?? 0;
  const receivedAt = new Date();

  await withSecurityFactChanges(deviceId, orgId, () => db
    .insert(securityStatus)
    .values({
      deviceId,
      orgId,
      provider,
      providerVersion: asString(payload.providerVersion) ?? null,
      definitionsVersion: asString(payload.definitionsVersion) ?? null,
      definitionsDate: parseDate(payload.definitionsDate),
      realTimeProtection,
      realTimeProtectionOffSince: realTimeProtection === false ? receivedAt : null,
      lastScan: parseDate(payload.lastScan),
      lastScanType: asString(payload.lastScanType) ?? null,
      threatCount,
      firewallEnabled: payload.firewallEnabled ?? null,
      encryptionStatus: normalizeEncryptionStatus(payload.encryptionStatus),
      encryptionDetails: payload.encryptionDetails ?? null,
      localAdminSummary: payload.localAdminSummary ?? null,
      passwordPolicySummary: payload.passwordPolicySummary ?? null,
      avProducts: avProductsValue,
      gatekeeperEnabled: payload.gatekeeperEnabled ?? payload.guardianEnabled ?? null,
      updatedAt: receivedAt
    })
    .onConflictDoUpdate({
      target: securityStatus.deviceId,
      set: {
        provider,
        providerVersion: asString(payload.providerVersion) ?? null,
        definitionsVersion: asString(payload.definitionsVersion) ?? null,
        definitionsDate: parseDate(payload.definitionsDate),
        realTimeProtection,
        // Only a report of "off" goes on counting; "on" and "not known" start over.
        realTimeProtectionOffSince: realTimeProtection === false
          ? sql`coalesce(${securityStatus.realTimeProtectionOffSince}, ${receivedAt.toISOString()}::timestamptz)`
          : null,
        lastScan: parseDate(payload.lastScan),
        lastScanType: asString(payload.lastScanType) ?? null,
        threatCount,
        firewallEnabled: payload.firewallEnabled ?? null,
        encryptionStatus: normalizeEncryptionStatus(payload.encryptionStatus),
        encryptionDetails: payload.encryptionDetails ?? null,
        localAdminSummary: payload.localAdminSummary ?? null,
        passwordPolicySummary: payload.passwordPolicySummary ?? null,
        avProducts: avProductsValue,
        gatekeeperEnabled: payload.gatekeeperEnabled ?? payload.guardianEnabled ?? null,
        updatedAt: receivedAt
      }
    }));

  return { provider, threatCount };
}

/** The threat's details after an action that worked: no reason of an earlier failure, and the place of the file as given. */
function threatDetailsAfterAction(quarantinedTo?: string | null) {
  const { details } = securityThreats;
  if (quarantinedTo) {
    return sql`(CASE WHEN jsonb_typeof(${details}) = 'object' THEN ${details} - 'lastActionFailure' ELSE '{}'::jsonb END) || jsonb_build_object('quarantinedTo', ${quarantinedTo}::text)`;
  }
  return quarantinedTo === undefined
    ? sql`CASE WHEN jsonb_typeof(${details}) = 'object' THEN ${details} - 'lastActionFailure' ELSE ${details} END`
    : sql`CASE WHEN jsonb_typeof(${details}) = 'object' THEN ${details} - 'lastActionFailure' - 'quarantinedTo' ELSE ${details} END`;
}

const THREAT_ACTION_OF_COMMAND: Record<string, ThreatAction> = {
  [securityCommandTypes.quarantine]: 'quarantine',
  [securityCommandTypes.remove]: 'remove',
  [securityCommandTypes.restore]: 'restore',
};

async function updateThreatForAction(
  command: typeof deviceCommands.$inferSelect,
  resultData: z.infer<typeof commandResultSchema>,
  resultJson: Record<string, unknown> | undefined,
): Promise<void> {
  const payload = isObject(command.payload) ? command.payload : {};
  const threatId = payload.threatId;
  const threatPath = asString(payload.path);

  let targetId: string | undefined;
  if (isUuid(threatId)) {
    targetId = threatId;
  } else if (threatPath) {
    const [threat] = await db
      .select({ id: securityThreats.id })
      .from(securityThreats)
      .where(and(eq(securityThreats.deviceId, command.deviceId), eq(securityThreats.filePath, threatPath)))
      .orderBy(desc(securityThreats.detectedAt))
      .limit(1);
    targetId = threat?.id;
  }

  if (!targetId) return;

  // A result changes a threat only on the device the command ran on: the id in
  // the stored payload never reaches a threat of another device.
  const onReportingDevice = and(
    eq(securityThreats.id, targetId),
    eq(securityThreats.deviceId, command.deviceId),
  );
  const now = new Date();
  const action = THREAT_ACTION_OF_COMMAND[command.type];
  if (!action) return;
  if (resultData.status !== 'completed') {
    // The threat stays as it is; its page says why the device could not do it.
    const reason = redactSecretsDeep(asString(resultData.error) ?? asString(resultData.stderr) ?? '');
    await db
      .update(securityThreats)
      .set({ details: threatDetailsWithActionFailure(action, String(reason), now) })
      .where(onReportingDevice);
    return;
  }
  if (action === 'quarantine') {
    // A restore sends the file back from the place the agent reports here
    // (services/threatActions.ts). Redacted like every other string
    // in the details; a place that is not usable is not kept.
    const quarantinedTo = usableQuarantinePath(redactSecretsDeep(resultJson?.quarantinedTo));
    await db
      .update(securityThreats)
      .set({
        status: 'quarantined', resolvedAt: null, resolvedBy: null,
        details: threatDetailsAfterAction(quarantinedTo),
      })
      .where(onReportingDevice);
    return;
  }

  if (action === 'remove') {
    await db
      .update(securityThreats)
      .set({ status: 'removed', resolvedAt: now, resolvedBy: 'agent', details: threatDetailsAfterAction() })
      .where(onReportingDevice);
    return;
  }

  if (action === 'restore') {
    // One file can carry several threats, all kept at one place. The file is
    // back, so none of them is in quarantine any more.
    const restoredFrom = asString(payload.quarantinedPath);
    await db
      .update(securityThreats)
      .set({
        status: 'allowed', resolvedAt: now, resolvedBy: 'agent',
        details: threatDetailsAfterAction(null),
      })
      .where(restoredFrom
        ? and(
            eq(securityThreats.deviceId, command.deviceId),
            or(
              eq(securityThreats.id, targetId),
              and(eq(securityThreats.status, 'quarantined'), sql`${securityThreats.details} ->> 'quarantinedTo' = ${restoredFrom}`),
            ),
          )
        : onReportingDevice);
  }
}

const SCAN_RULE_SET_ERRORS_MAX = 50;
const SCAN_RULE_SET_ERROR_DETAIL_MAX = 512;

type ScanRuleSetError = { id: string; version?: number; code: string; detail?: string };

function parseScanEngine(raw: unknown): 'yara' | 'legacy' | undefined {
  return raw === 'yara' || raw === 'legacy' ? raw : undefined;
}

/**
 * W02 C3 `ruleSetErrors`, bounded and shape-checked: entries without a string
 * id and code are dropped, detail is capped at 512 chars, at most 50 entries.
 * `undefined` when the agent sent no array at all (an agent older than W02).
 */
function parseRuleSetErrors(raw: unknown): ScanRuleSetError[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ScanRuleSetError[] = [];
  for (const item of raw) {
    if (!isObject(item)) continue;
    const id = asString(item.id);
    const code = asString(item.code);
    if (!id || !code) continue;
    const entry: ScanRuleSetError = { id: id.slice(0, 64), code: code.slice(0, 64) };
    if (typeof item.version === 'number' && Number.isInteger(item.version) && item.version > 0) entry.version = item.version;
    const detail = asString(item.detail);
    if (detail) entry.detail = detail.slice(0, SCAN_RULE_SET_ERROR_DETAIL_MAX);
    out.push(entry);
    if (out.length >= SCAN_RULE_SET_ERRORS_MAX) break;
  }
  return out;
}

/**
 * Dispatch-time errors first, then the agent's, de-duplicated on
 * (id, version, code) so a retried result does not append twice; null when
 * there are none.
 */
function mergeRuleSetErrors(existing: unknown, reported: ScanRuleSetError[]): ScanRuleSetError[] | null {
  const merged: ScanRuleSetError[] = [];
  const seen = new Set<string>();
  for (const e of [...(parseRuleSetErrors(existing) ?? []), ...reported]) {
    const key = `${e.id}|${e.version ?? ''}|${e.code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(e);
    if (merged.length >= SCAN_RULE_SET_ERRORS_MAX) break;
  }
  return merged.length > 0 ? merged : null;
}

/** id (lower-case) -> version, from `security_scans.dispatched_rule_sets`. */
function dispatchedRuleSetVersions(raw: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const id = asString(entry.id);
    const version = entry.version;
    if (id && typeof version === 'number' && Number.isInteger(version) && version > 0) out.set(id.toLowerCase(), version);
  }
  return out;
}

function withDispatchedRuleSetVersion(details: unknown, versions: Map<string, number>): unknown {
  if (!isObject(details)) return details;
  const { ruleSetVersion: _agentSupplied, ...rest } = details as Record<string, unknown>;
  const ruleSetId = asString(rest.ruleSetId)?.toLowerCase();
  const version = ruleSetId ? versions.get(ruleSetId) : undefined;
  return version !== undefined ? { ...rest, ruleSetVersion: version } : rest;
}

export async function handleSecurityCommandResult(
  command: typeof deviceCommands.$inferSelect,
  resultData: z.infer<typeof commandResultSchema>
): Promise<void> {
  const [deviceRow] = await db
    .select({ orgId: devices.orgId })
    .from(devices)
    .where(eq(devices.id, command.deviceId))
    .limit(1);
  const orgId = deviceRow?.orgId;
  if (!orgId) return;

  const resultJson = parseResultJson(resultData.stdout);
  const parsedStatus = getSecurityStatusFromResult(command.type, resultJson);
  if (parsedStatus) {
    await upsertSecurityStatusForDevice(command.deviceId, orgId, parsedStatus);
  }

  if (command.type === securityCommandTypes.collectStatus) {
    return;
  }

  if (command.type === securityCommandTypes.scan) {
    const payload = isObject(command.payload) ? command.payload : {};
    const scanType = asString(resultJson?.scanType) ?? asString(payload.scanType) ?? 'quick';
    // #6263 W05-9: the scan this COMMAND was dispatched for — bound by
    // security_scans.command_id (stamped at dispatch), then by the command's
    // own payload. The agent-reported id is only a fallback for a command with
    // neither (dispatched before W05 and its payload erased), and the lookup
    // stays scoped to this device's scans either way.
    const scanRecordId = asString(payload.scanRecordId) ?? asString(resultJson?.scanRecordId);
    const threatsValue = Array.isArray(resultJson?.threats) ? resultJson.threats : [];
    const threatsFoundRaw = resultJson?.threatsFound;
    const threatsFound = typeof threatsFoundRaw === 'number'
      ? Math.max(0, Math.floor(threatsFoundRaw))
      : threatsValue.length;
    const completedAt = new Date();
    const durationSeconds = Math.max(0, Math.round((resultData.durationMs ?? 0) / 1000));

    const timedOut = resultJson?.timedOut === true;
    const filesScannedRaw = resultJson?.filesScanned;
    const itemsScanned = typeof filesScannedRaw === 'number' && Number.isFinite(filesScannedRaw)
      ? Math.max(0, Math.floor(filesScannedRaw))
      : null;
    // #6263 W01: a scan that hit its policy deadline is an outcome, not an
    // error — the threats it did find are real and are ingested below.
    const scanStatus = resultData.status !== 'completed'
      ? 'failed'
      : timedOut ? 'timed_out' : 'completed';

    // #6263 W03 (W02 C3): the agent's engine + per-set errors. Absent on
    // agents that predate W02, in which case the dispatch outcome stands.
    const agentEngine = parseScanEngine(resultJson?.engine);
    const agentRuleSetErrors = parseRuleSetErrors(resultJson?.ruleSetErrors);

    let existingScan:
      | { id: string; engine: string | null; ruleSetErrors: unknown; dispatchedRuleSets: unknown }
      | undefined;
    [existingScan] = await db
      .select({
        id: securityScans.id,
        engine: securityScans.engine,
        ruleSetErrors: securityScans.ruleSetErrors,
        dispatchedRuleSets: securityScans.dispatchedRuleSets,
      })
      .from(securityScans)
      .where(
        and(
          eq(securityScans.deviceId, command.deviceId),
          isUuid(scanRecordId)
            ? or(eq(securityScans.commandId, command.id), eq(securityScans.id, scanRecordId))
            : eq(securityScans.commandId, command.id),
        ),
      )
      .orderBy(sql`(${securityScans.commandId} = ${command.id}) DESC NULLS LAST`)
      .limit(1);

    // Dispatched as YARA but the agent did not confirm an engine (a malformed
    // value, or a build without the W02 result keys): never leave it looking
    // like a clean YARA scan.
    let reportedErrors = agentRuleSetErrors;
    if (existingScan?.engine === 'yara' && !agentEngine) {
      if (resultJson?.engine !== undefined) {
        console.warn('[agents/helpers] security_scan reported an unknown engine', {
          deviceId: command.deviceId, scanRecordId, engine: String(resultJson.engine).slice(0, 32),
        });
      }
      reportedErrors = [...(agentRuleSetErrors ?? []), { id: '*', code: 'engine_unreported' }];
    }

    if (existingScan) {
      await db
        .update(securityScans)
        .set({
          status: scanStatus,
          completedAt,
          duration: durationSeconds,
          threatsFound,
          itemsScanned,
          ...(agentEngine ? { engine: agentEngine } : {}),
          ...(reportedErrors !== undefined
            ? { ruleSetErrors: mergeRuleSetErrors(existingScan.ruleSetErrors, reportedErrors) }
            : {}),
        })
        .where(eq(securityScans.id, existingScan.id));
    } else {
      await db.insert(securityScans).values({
        ...(isUuid(scanRecordId) ? { id: scanRecordId } : {}),
        deviceId: command.deviceId,
        orgId,
        scanType,
        status: scanStatus,
        startedAt: command.createdAt ?? new Date(),
        completedAt,
        threatsFound,
        duration: durationSeconds,
        itemsScanned,
        engine: agentEngine ?? null,
        ruleSetErrors: agentRuleSetErrors && agentRuleSetErrors.length > 0 ? agentRuleSetErrors : null,
      });
    }

    // #6263 W02: a rule set that failed to compile/load on the agent is not a
    // failed scan — surface it for operators and keep ingesting what was found.
    if (Array.isArray(resultJson?.ruleSetErrors) && resultJson.ruleSetErrors.length > 0) {
      console.warn('[agents/helpers] security_scan reported ruleSetErrors', {
        deviceId: command.deviceId,
        scanRecordId,
        ruleSetErrors: resultJson.ruleSetErrors.slice(0, 20),
      });
    }

    if (resultData.status === 'completed' && threatsValue.length > 0) {
      // DECISION W02-d: every security_scan threat (YARA and legacy-signature
      // hits alike) is Breeze's own detection, not the device's AV product.
      const provider = 'breeze' as const;
      // #6263 W05-9: the version a threat matched is the one the scan was
      // DISPATCHED with — the agent verifies the bundle's id/version/sha and
      // the fetch route serves only that version. Server-authoritative: any
      // agent-supplied ruleSetVersion is dropped.
      const dispatchedVersions = dispatchedRuleSetVersions(existingScan?.dispatchedRuleSets);
      const inserts: Array<typeof securityThreats.$inferInsert> = [];

      for (const threat of threatsValue) {
        if (!isObject(threat)) continue;
        const quarantinedTo = asString(threat.quarantinedTo) ?? '';
        inserts.push({
          deviceId: command.deviceId,
          orgId,
          provider,
          threatName: asString(threat.name) ?? asString(threat.threatName) ?? 'Unknown Threat',
          threatType: asString(threat.type) ?? asString(threat.threatType) ?? asString(threat.category) ?? null,
          severity: normalizeSeverity(threat.severity),
          // The agent auto-quarantined this one during the walk (payload
          // autoQuarantine). Recording it as 'detected' would show the tech a
          // live threat and offer them a Quarantine button for a file that is
          // already encoded away.
          status: quarantinedTo ? 'quarantined' : 'detected',
          filePath: asString(threat.path) ?? asString(threat.filePath) ?? null,
          processName: asString(threat.processName) ?? null,
          detectedAt: completedAt,
          // #2434: `threat` is the raw agent/AV threat object parsed out of
          // stdout (stdout is deliberately NOT redacted at the ingest
          // chokepoint). AV records routinely embed the offending command line
          // or script fragment, so redact every string in the blob. quarantinedTo
          // is a local path and belongs in the details blob too.
          details: withDispatchedRuleSetVersion(redactSecretsDeep(threat), dispatchedVersions)
        });
      }

      if (inserts.length > 0) {
        await db.insert(securityThreats).values(inserts);
      }
    }

    return;
  }

  if (
    command.type === securityCommandTypes.quarantine ||
    command.type === securityCommandTypes.remove ||
    command.type === securityCommandTypes.restore
  ) {
    await updateThreatForAction(command, resultData, resultJson);
  }
}

// ============================================
// Sensitive Data Discovery
// ============================================

const sensitiveDataTypeValues = new Set(['pii', 'pci', 'phi', 'credential', 'financial']);
const sensitiveDataRiskValues = new Set(['low', 'medium', 'high', 'critical']);

function normalizeSensitiveDataType(value: unknown): 'pii' | 'pci' | 'phi' | 'credential' | 'financial' | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (!sensitiveDataTypeValues.has(normalized)) return null;
  return normalized as 'pii' | 'pci' | 'phi' | 'credential' | 'financial';
}

function normalizeSensitiveRisk(value: unknown, dataType: string): 'low' | 'medium' | 'high' | 'critical' {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (sensitiveDataRiskValues.has(normalized)) {
      return normalized as 'low' | 'medium' | 'high' | 'critical';
    }
  }

  if (dataType === 'credential' || dataType === 'pci') return 'critical';
  if (dataType === 'phi' || dataType === 'financial') return 'high';
  if (dataType === 'pii') return 'medium';
  return 'low';
}

function normalizeSensitiveConfidence(value: unknown, dataType: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.min(1, value));
  }
  switch (dataType) {
    case 'credential':
      return 0.95;
    case 'pci':
      return 0.9;
    case 'phi':
      return 0.8;
    case 'financial':
      return 0.78;
    case 'pii':
      return 0.72;
    default:
      return 0.5;
  }
}

function mapRemediationActionFromCommandType(commandType: string): 'encrypt' | 'secure_delete' | 'quarantine' | null {
  if (commandType === sensitiveDataCommandTypes.encrypt) return 'encrypt';
  if (commandType === sensitiveDataCommandTypes.secureDelete) return 'secure_delete';
  if (commandType === sensitiveDataCommandTypes.quarantine) return 'quarantine';
  return null;
}

export async function handleSensitiveDataCommandResult(
  command: typeof deviceCommands.$inferSelect,
  resultData: z.infer<typeof commandResultSchema>
): Promise<void> {
  if (
    command.type !== sensitiveDataCommandTypes.scan
    && command.type !== sensitiveDataCommandTypes.encrypt
    && command.type !== sensitiveDataCommandTypes.secureDelete
    && command.type !== sensitiveDataCommandTypes.quarantine
  ) {
    return;
  }

  const payload = isObject(command.payload) ? command.payload : {};
  const resultJson = parseResultJson(resultData.stdout);
  const now = new Date();

  if (command.type === sensitiveDataCommandTypes.scan) {
    const scanId = asString(resultJson?.scanId) ?? asString(payload.scanId);
    if (!isUuid(scanId)) {
      return;
    }

    const [scan] = await db
      .select({
        id: sensitiveDataScans.id,
        orgId: sensitiveDataScans.orgId,
        deviceId: sensitiveDataScans.deviceId,
        summary: sensitiveDataScans.summary
      })
      .from(sensitiveDataScans)
      .where(and(eq(sensitiveDataScans.id, scanId), eq(sensitiveDataScans.deviceId, command.deviceId)))
      .limit(1);

    if (!scan) {
      return;
    }

    const existingSummary = isObject(scan.summary) ? scan.summary : {};
    const scanSummary = isObject(resultJson?.summary) ? resultJson.summary : {};
    const findingsRaw = Array.isArray(resultJson?.findings) ? resultJson.findings : [];

    const normalizedFindings: Array<{
      filePath: string;
      dataType: 'pii' | 'pci' | 'phi' | 'credential' | 'financial';
      patternId: string;
      matchCount: number;
      risk: 'low' | 'medium' | 'high' | 'critical';
      confidence: number;
      fileOwner: string | null;
      fileModifiedAt: Date | null;
    }> = [];
    for (const rawFinding of findingsRaw) {
      if (!isObject(rawFinding)) continue;
      const filePath = readTrimmedString(rawFinding.filePath);
      const dataType = normalizeSensitiveDataType(rawFinding.dataType);
      if (!filePath || !dataType) continue;

      const patternId = readTrimmedString(rawFinding.patternId) ?? 'unknown';
      const matchCount = Math.max(1, asInt(rawFinding.matchCount, 1));
      const risk = normalizeSensitiveRisk(rawFinding.risk, dataType);
      const confidence = normalizeSensitiveConfidence(rawFinding.confidence, dataType);
      normalizedFindings.push({
        filePath,
        dataType,
        patternId,
        matchCount,
        risk,
        confidence,
        fileOwner: readTrimmedString(rawFinding.fileOwner),
        fileModifiedAt: parseDate(rawFinding.fileModifiedAt),
      });
    }

    const dedupedFindings = Array.from(
      new Map(
        normalizedFindings.map((finding) => [
          `${finding.filePath}::${finding.dataType}::${finding.patternId}`,
          finding
        ])
      ).values()
    );

    const byRisk: Record<string, number> = {};
    const byStatus: Record<string, number> = { open: dedupedFindings.length };
    for (const finding of dedupedFindings) {
      byRisk[finding.risk] = (byRisk[finding.risk] ?? 0) + 1;
    }

    await db
      .update(sensitiveDataScans)
      .set({
        status: resultData.status === 'completed' ? 'completed' : 'failed',
        completedAt: now,
        summary: {
          ...existingSummary,
          commandId: command.id,
          commandStatus: resultData.status,
          // #2434: agent-supplied summary blob parsed from raw stdout.
          agentSummary: redactSecretsDeep(scanSummary),
          findingsCount: dedupedFindings.length,
          findings: {
            total: dedupedFindings.length,
            byRisk,
            byStatus,
          },
          completedAt: now.toISOString(),
        }
      })
      .where(eq(sensitiveDataScans.id, scan.id));

    if (resultData.status !== 'completed') {
      return;
    }

    for (const finding of dedupedFindings) {
      const [existingOpen] = await db
        .select({
          id: sensitiveDataFindings.id,
          occurrenceCount: sensitiveDataFindings.occurrenceCount,
        })
        .from(sensitiveDataFindings)
        .where(and(
          eq(sensitiveDataFindings.orgId, scan.orgId),
          eq(sensitiveDataFindings.deviceId, scan.deviceId),
          eq(sensitiveDataFindings.filePath, finding.filePath),
          eq(sensitiveDataFindings.dataType, finding.dataType),
          eq(sensitiveDataFindings.patternId, finding.patternId),
          eq(sensitiveDataFindings.status, 'open')
        ))
        .limit(1);

      if (existingOpen) {
        await db
          .update(sensitiveDataFindings)
          .set({
            matchCount: finding.matchCount,
            risk: finding.risk,
            confidence: finding.confidence,
            fileOwner: finding.fileOwner,
            fileModifiedAt: finding.fileModifiedAt,
            lastSeenAt: now,
            occurrenceCount: (existingOpen.occurrenceCount ?? 1) + 1,
          })
          .where(eq(sensitiveDataFindings.id, existingOpen.id));
        continue;
      }

      await db.insert(sensitiveDataFindings).values({
        orgId: scan.orgId,
        deviceId: scan.deviceId,
        scanId: scan.id,
        filePath: finding.filePath,
        dataType: finding.dataType,
        patternId: finding.patternId,
        matchCount: finding.matchCount,
        risk: finding.risk,
        confidence: finding.confidence,
        fileOwner: finding.fileOwner,
        fileModifiedAt: finding.fileModifiedAt,
        firstSeenAt: now,
        lastSeenAt: now,
        occurrenceCount: 1,
        status: 'open'
      });
    }

    const credentialFindings = dedupedFindings.filter((finding) => finding.dataType === 'credential');
    if (dedupedFindings.length > 0) {
      const findingMetricCounts = new Map<string, number>();
      for (const finding of dedupedFindings) {
        const key = `${finding.dataType}::${finding.risk}`;
        findingMetricCounts.set(key, (findingMetricCounts.get(key) ?? 0) + 1);
      }
      for (const [key, count] of findingMetricCounts.entries()) {
        const [dataType, risk] = key.split('::');
        recordSensitiveDataFinding(dataType ?? 'unknown', risk ?? 'unknown', count);
      }

      await publishEvent(
        'compliance.sensitive_data_found',
        scan.orgId,
        {
          deviceId: scan.deviceId,
          scanId: scan.id,
          findingCount: dedupedFindings.length,
          criticalCount: dedupedFindings.filter((finding) => finding.risk === 'critical').length,
        },
        'agents.command.result'
      );
    }

    if (credentialFindings.length > 0) {
      await publishEvent(
        'compliance.credential_exposed',
        scan.orgId,
        {
          deviceId: scan.deviceId,
          scanId: scan.id,
          findingCount: credentialFindings.length,
          criticalCount: credentialFindings.filter((finding) => finding.risk === 'critical').length,
        },
        'agents.command.result'
      );
    }
    return;
  }

  const findingId = asString(payload.findingId);
  const action = mapRemediationActionFromCommandType(command.type);
  if (!isUuid(findingId) || !action) {
    return;
  }

  const [finding] = await db
    .select({
      id: sensitiveDataFindings.id,
      orgId: sensitiveDataFindings.orgId,
      deviceId: sensitiveDataFindings.deviceId,
      scanId: sensitiveDataFindings.scanId
    })
    .from(sensitiveDataFindings)
    .where(and(
      eq(sensitiveDataFindings.id, findingId),
      eq(sensitiveDataFindings.deviceId, command.deviceId)
    ))
    .limit(1);

  if (!finding) {
    return;
  }

  await db
    .update(sensitiveDataFindings)
    .set({
      remediationAction: action,
      status: resultData.status === 'completed' ? 'remediated' : 'open',
      remediatedAt: resultData.status === 'completed' ? now : null,
      remediationMetadata: {
        commandId: command.id,
        commandStatus: resultData.status,
        completedAt: now.toISOString(),
        keyRef: readTrimmedString(payload.encryptionKeyRef),
        keyVersion: readTrimmedString(payload.encryptionKeyVersion),
        provider: readTrimmedString(payload.encryptionProvider),
      }
    })
    .where(eq(sensitiveDataFindings.id, finding.id));

  if (resultData.status === 'completed') {
    recordSensitiveDataRemediationDecision(`${action}_completed`, 1);
    await publishEvent(
      'compliance.sensitive_data_remediated',
      finding.orgId,
      {
        findingId: finding.id,
        scanId: finding.scanId,
        deviceId: finding.deviceId,
        action,
        remediatedAt: now.toISOString(),
      },
      'agents.command.result'
    );
  } else {
    recordSensitiveDataRemediationDecision(`${action}_failed`, 1);
  }
}

// ============================================
// Software Remediation
// ============================================

const softwareUninstallCommandType = 'software_uninstall';
const cisBenchmarkCommandType = 'cis_benchmark';
const cisRemediationCommandType = 'apply_cis_remediation';

export async function handleSoftwareRemediationCommandResult(
  command: typeof deviceCommands.$inferSelect,
  resultData: z.infer<typeof commandResultSchema>
): Promise<void> {
  if (command.type !== softwareUninstallCommandType) {
    return;
  }

  const payload = isObject(command.payload) ? command.payload : {};
  // #8959 W3b (C4): a removal-run uninstall settles its run target first;
  // one that also names a policy (keep removing) then falls through to its
  // compliance row.
  const removalRunId = removalRunIdFromPayload(payload);
  if (removalRunId) await settleRemovalRunTargetFromResult(command, removalRunId);

  const policyId = readTrimmedString(payload.policyId);
  // A device-tab or removal-run uninstall carries no policyId and has no
  // compliance row to update; since both transports call this (#14640 W1),
  // that is routine and not worth a warning.
  if (!policyId) return;
  if (!isUuid(policyId)) {
    console.warn(
      `[agents/helpers] software_uninstall command ${command.id} for device ${command.deviceId} ` +
      `has missing or invalid policyId — cannot update compliance status`
    );
    return;
  }

  const softwareName = readTrimmedString(payload.name) ?? 'unknown';
  const softwareVersion = readTrimmedString(payload.version);
  const [policy] = await db
    .select({
      id: softwarePolicies.id,
      orgId: softwarePolicies.orgId,
      name: softwarePolicies.name,
    })
    .from(softwarePolicies)
    .where(eq(softwarePolicies.id, policyId))
    .limit(1);

  if (!policy) {
    return;
  }

  const [compliance] = await db
    .select({
      id: softwareComplianceStatus.id,
      remediationStatus: softwareComplianceStatus.remediationStatus,
      remediationErrors: softwareComplianceStatus.remediationErrors,
    })
    .from(softwareComplianceStatus)
    .where(and(
      eq(softwareComplianceStatus.policyId, policyId),
      eq(softwareComplianceStatus.deviceId, command.deviceId),
    ))
    .limit(1);

  if (!compliance) {
    return;
  }

  if (resultData.status !== 'completed') {
    const existingErrors = Array.isArray(compliance.remediationErrors)
      ? compliance.remediationErrors
      : [];
    const entry = {
      commandId: command.id,
      softwareName,
      softwareVersion: softwareVersion ?? null,
      // #2434: self-redact rather than depend on the ingest chokepoint two
      // modules away (idempotent — already-redacted text passes through).
      message: redactOptionalSecretText(resultData.error)
        ?? redactOptionalSecretText(resultData.stderr)
        ?? 'Uninstall command failed',
      status: resultData.status,
      exitCode: resultData.exitCode ?? null,
      failedAt: new Date().toISOString(),
    };
    const nextErrors = [...existingErrors, entry].slice(-25);

    await db
      .update(softwareComplianceStatus)
      .set({
        // #14640 W1: a late failed result (a command the reaper had already
        // timed out) records its error but does not undo a give-up.
        remediationStatus: compliance.remediationStatus === 'gave_up' ? 'gave_up' : 'failed',
        lastRemediationAttempt: new Date(),
        remediationErrors: nextErrors,
      })
      .where(eq(softwareComplianceStatus.id, compliance.id));

    recordSoftwarePolicyAudit({
      orgId: policy.orgId,
      policyId: policy.id,
      deviceId: command.deviceId,
      action: 'remediation_command_failed',
      actor: 'system',
      details: {
        commandId: command.id,
        policyName: policy.name,
        softwareName,
        softwareVersion: softwareVersion ?? null,
        commandStatus: resultData.status,
        exitCode: resultData.exitCode ?? null,
        // #2434: self-redact (see above) — this lands in audit_logs.details.
        error: redactOptionalSecretText(resultData.error) ?? null,
      },
    }).catch((err) => {
      console.error('[agents/helpers] Audit write failed for remediation_command_failed:', err);
    });
    recordSoftwareRemediationDecision('command_result_failed');
    return;
  }

  await db
    .update(softwareComplianceStatus)
    .set({
      // Mark the current remediation attempt as completed and trigger a verification scan.
      // If violations remain after verification, the next evaluation can queue remediation again.
      remediationStatus: 'completed',
      lastRemediationAttempt: new Date(),
      remediationErrors: null,
    })
    .where(eq(softwareComplianceStatus.id, compliance.id));

  let verificationJobId: string | undefined;
  try {
    verificationJobId = await scheduleSoftwareComplianceCheck(policy.id, [command.deviceId]);
  } catch (err) {
    console.error('[agents/helpers] Failed to schedule verification scan after remediation:', err);
  }

  recordSoftwarePolicyAudit({
    orgId: policy.orgId,
    policyId: policy.id,
    deviceId: command.deviceId,
    action: 'software_uninstalled',
    actor: 'system',
    details: {
      commandId: command.id,
      policyName: policy.name,
      softwareName,
      softwareVersion: softwareVersion ?? null,
      verificationJobId: verificationJobId ?? 'schedule_failed',
    },
  }).catch((err) => {
    console.error('[agents/helpers] Audit write failed for software_uninstalled:', err);
  });
  recordSoftwareRemediationDecision('command_result_completed');
}

/**
 * #8959 W3b: re-derive the removal target from the run's commands and recount
 * the run. Both transports call this inside their result transaction; the
 * write runs in a savepoint and its failure is reported, not thrown, so a
 * broken target write never loses the command result or the compliance
 * update. Re-deriving is idempotent: a repeated or late result is a no-op or a
 * repair, never a double count.
 */
async function settleRemovalRunTargetFromResult(
  command: typeof deviceCommands.$inferSelect,
  runId: string,
): Promise<void> {
  try {
    await withDbTransactionIfHeld(() => settleRemovalTarget(db, { runId, deviceId: command.deviceId }));
  } catch (err) {
    console.error(
      `[agents/helpers] could not settle removal run ${runId} for device ${command.deviceId} from command ${command.id}:`,
      err,
    );
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}

/** How a policy uninstall ended without an agent result. */
export type SoftwareUninstallEndedWithoutResult = 'cancelled' | 'expired' | 'timeout';

/** Statuses a command that ended without a result may settle (#14640 W1). */
const SETTLEABLE_UNINSTALL_STATUSES = ['pending', 'in_progress', 'failed'] as const;

/**
 * #14640 W1: a policy uninstall whose command ended without a result (expired
 * undelivered, or timed out) settles its compliance row to `failed` with the
 * reason; a cancelled one goes back to `none` instead (#14794, see
 * settleCancelledSoftwareUninstall). Otherwise nothing ever moves the row off
 * `pending`, and the compliance pass reads `pending` as in progress, so the
 * title is never queued again.
 *
 * Writes through `executor`, the caller's transaction (the cancel or the
 * reaper's propagation), and only a row still waiting on a command
 * (`pending`, `in_progress`) or already `failed`: a row a later pass settled
 * (`completed`, `none`) or that gave up keeps its state. The attempt stamp is
 * left alone, so the cooldown runs from the dispatch. A command without a
 * `policyId` (a device-tab or removal-run uninstall) is not this row's.
 *
 * @returns whether a row was settled.
 */
export async function settleSoftwareUninstallWithoutResult(
  executor: Pick<typeof db, 'select' | 'update'>,
  input: {
    commandId: string;
    payload: Record<string, unknown> | null;
    status: SoftwareUninstallEndedWithoutResult;
    message: string;
  },
): Promise<boolean> {
  const payload = isObject(input.payload) ? input.payload : {};
  const policyId = readTrimmedString(payload.policyId);
  if (!policyId || !isUuid(policyId)) return false;
  const complianceStatusId = readTrimmedString(payload.complianceStatusId);
  if (!complianceStatusId || !isUuid(complianceStatusId)) {
    // Every policy uninstall the remediation worker queues names its row; one
    // that does not cannot be settled, so say so rather than leave it silent.
    console.warn(
      `[agents/helpers] software_uninstall command ${input.commandId} for policy ${policyId} has no valid ` +
      `complianceStatusId; its compliance row is not settled (${input.status})`,
    );
    return false;
  }

  const [row] = await executor
    .select({
      id: softwareComplianceStatus.id,
      deviceId: softwareComplianceStatus.deviceId,
      remediationStatus: softwareComplianceStatus.remediationStatus,
      remediationErrors: softwareComplianceStatus.remediationErrors,
    })
    .from(softwareComplianceStatus)
    .where(and(
      eq(softwareComplianceStatus.id, complianceStatusId),
      eq(softwareComplianceStatus.policyId, policyId),
    ))
    .limit(1)
    .for('update');
  if (!row || !(SETTLEABLE_UNINSTALL_STATUSES as readonly string[]).includes(row.remediationStatus ?? '')) {
    return false;
  }

  if (input.status === 'cancelled') return settleCancelledSoftwareUninstall(executor, row, input.commandId);

  const existingErrors = Array.isArray(row.remediationErrors) ? row.remediationErrors : [];
  const entry = {
    commandId: input.commandId,
    softwareName: readTrimmedString(payload.name) ?? 'unknown',
    softwareVersion: readTrimmedString(payload.version) ?? null,
    message: input.message,
    status: input.status,
    failedAt: new Date().toISOString(),
  };
  const updated = await executor
    .update(softwareComplianceStatus)
    .set({
      remediationStatus: 'failed',
      remediationErrors: [...existingErrors, entry].slice(-25),
    })
    .where(and(
      eq(softwareComplianceStatus.id, row.id),
      inArray(softwareComplianceStatus.remediationStatus, [...SETTLEABLE_UNINSTALL_STATUSES]),
    ))
    .returning({ id: softwareComplianceStatus.id });
  if (updated.length === 0) return false;

  recordSoftwareRemediationDecision('command_settled_without_result');
  return true;
}

/** The row statuses a cancel moves back to `none` (#14794). */
const CANCEL_SETTLEABLE_UNINSTALL_STATUSES = ['pending', 'in_progress'] as const;

/**
 * #14794: a cancel is not a failure. The command never reached the device (a
 * policy save that stops removing, Clear, Approve, Stop removing, or a
 * claim-time re-check), so the row goes back to `none` and the attempt the
 * remediation worker counted when it queued the command is given back: a
 * cancel never brings the device closer to "Gave up". Nothing is appended to
 * `remediation_errors`; the command keeps its own cancel reason.
 *
 * Settled once, by the last of the row's commands: while another of its
 * uninstalls is still queued or on the device, the row keeps waiting on that
 * one (the remediation worker counts one attempt per job, however many titles
 * it queued). A row a result already settled `failed` keeps its failure and
 * its attempt. The attempt stamp is left alone, so the cooldown runs from the
 * dispatch.
 */
async function settleCancelledSoftwareUninstall(
  executor: Pick<typeof db, 'select' | 'update'>,
  row: { id: string; deviceId: string },
  commandId: string,
): Promise<boolean> {
  const [stillInFlight] = await executor
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.deviceId, row.deviceId),
      eq(deviceCommands.type, softwareUninstallCommandType),
      inArray(deviceCommands.status, ['pending', 'sent']),
      sql`${deviceCommands.payload} ->> 'complianceStatusId' = ${row.id}`,
      sql`${deviceCommands.id} <> ${commandId}`,
    ))
    .limit(1);
  if (stillInFlight) return false;

  const updated = await executor
    .update(softwareComplianceStatus)
    .set({
      remediationStatus: 'none',
      uninstallRemediationAttempts: sql`GREATEST(${softwareComplianceStatus.uninstallRemediationAttempts} - 1, 0)`,
    })
    .where(and(
      eq(softwareComplianceStatus.id, row.id),
      inArray(softwareComplianceStatus.remediationStatus, [...CANCEL_SETTLEABLE_UNINSTALL_STATUSES]),
    ))
    .returning({ id: softwareComplianceStatus.id });
  if (updated.length === 0) return false;

  recordSoftwareRemediationDecision('command_cancelled');
  return true;
}

export async function handleCisCommandResult(
  command: typeof deviceCommands.$inferSelect,
  resultData: z.infer<typeof commandResultSchema>
): Promise<void> {
  if (command.type !== cisBenchmarkCommandType && command.type !== cisRemediationCommandType) {
    return;
  }

  const payload = isObject(command.payload) ? command.payload : {};

  if (command.type === cisBenchmarkCommandType) {
    const baselineId = readTrimmedString(payload.baselineId);
    if (!baselineId || !isUuid(baselineId)) {
      console.warn(`[agents/helpers] cis_benchmark command ${command.id} missing valid baselineId`);
      return;
    }

    // Resolve the baseline in the AGENT'S OWN context (#4673 W03).
    //
    // This read used to escape to a system context because the agent's
    // ORG-scoped RLS context had breeze_current_partner_id() NULL, making a
    // partner-wide baseline (org_id NULL) invisible. W02 populates that GUC
    // from the device org's partner, and `cis_baselines_partner_wide_select`
    // (2026-08-10-cis-baselines-partner-ownership.sql) grants exactly the
    // SELECT branch this needs — so the escape is now dead weight: a second
    // pooled connection and a full RLS bypass for a by-primary-key read.
    //
    // This is a deliberate TIGHTENING. The escaped read returned EVERY
    // tenant's baselines and leaned on the org/partner re-check below; under
    // the agent's own context a foreign tenant's baseline now reads as absent
    // and takes the same "not found" branch. Both callers swallow that, so a
    // miss is a discarded scan result plus a log line, never a wrong-tenant
    // write. The re-check below stays as defense in depth.
    const [baseline] = await db
      .select({
        id: cisBaselines.id,
        orgId: cisBaselines.orgId,
        partnerId: cisBaselines.partnerId,
        name: cisBaselines.name,
      })
      .from(cisBaselines)
      .where(eq(cisBaselines.id, baselineId))
      .limit(1);

    if (!baseline) {
      console.warn(`[agents/helpers] cis_benchmark command ${command.id}: baseline ${baselineId} not found`);
      return;
    }

    // Defense-in-depth: the device must actually be governed by this baseline.
    // Org-owned -> same org. Partner-wide -> the device's org must belong to
    // the owning partner. A plain `deviceRow.orgId !== baseline.orgId` would
    // reject every partner-wide result, since baseline.orgId is NULL.
    const [deviceRow] = await db
      .select({ orgId: devices.orgId })
      .from(devices)
      .where(eq(devices.id, command.deviceId))
      .limit(1);

    // The owning partner is only needed for the partner-wide branch, so it is
    // a separate lookup rather than a join on the device query: org-owned
    // baselines are the common case and must not pay for it on every result
    // the fleet reports.
    let devicePartnerId: string | null = null;
    if (deviceRow && baseline.partnerId) {
      const [orgRow] = await db
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, deviceRow.orgId))
        .limit(1);
      devicePartnerId = orgRow?.partnerId ?? null;
    }

    const governed = !!deviceRow && (baseline.partnerId
      ? devicePartnerId === baseline.partnerId
      : deviceRow.orgId === baseline.orgId);
    if (!deviceRow || !governed) {
      console.warn(
        `[agents/helpers] cis_benchmark command ${command.id}: ownership mismatch ` +
        `baseline.orgId=${baseline.orgId} baseline.partnerId=${baseline.partnerId} ` +
        `device.orgId=${deviceRow?.orgId} device.partnerId=${devicePartnerId}`,
      );
      return;
    }

    // Idempotency guard: prevent duplicate result rows if the agent delivers the same command result more than once
    const [existingForCommand] = await db
      .select({ id: cisBaselineResults.id })
      .from(cisBaselineResults)
      .where(and(
        eq(cisBaselineResults.baselineId, baseline.id),
        eq(cisBaselineResults.deviceId, command.deviceId),
        sql`${cisBaselineResults.summary} ->> 'commandId' = ${command.id}`,
      ))
      .limit(1);

    if (existingForCommand) {
      console.debug(`[agents/helpers] cis_benchmark command ${command.id}: duplicate result skipped (idempotency)`);
      return;
    }

    const [previousResult] = await db
      .select({
        score: cisBaselineResults.score,
      })
      .from(cisBaselineResults)
      .where(and(
        eq(cisBaselineResults.baselineId, baseline.id),
        eq(cisBaselineResults.deviceId, command.deviceId),
      ))
      .orderBy(desc(cisBaselineResults.checkedAt))
      .limit(1);

    // #2434: the success path parses findings out of RAW stdout (stdout is not
    // redacted at the ingest chokepoint), and each finding carries free-text
    // `message` / `evidence` / `remediation` produced by the collector — a
    // failing check's evidence can quote the very config value (connection
    // string, service-account password) that made it fail.
    //
    // Redact only the JSON-safe sub-parts. Do NOT hand the whole object to
    // redactSecretsDeep: `checkedAt` is a Date, and a generic object walk
    // would rebuild it as `{}` (Object.entries(new Date()) === []), which
    // makes Drizzle's timestamp mapper throw on insert — a throw the caller
    // swallows, so successful scans would silently stop persisting while
    // failed ones (which rebuild checkedAt below) kept working.
    const collected = parseCisCollectorOutput(resultData.stdout);
    let parsed: ReturnType<typeof parseCisCollectorOutput> = {
      ...collected,
      findings: redactSecretsDeep(collected.findings) as typeof collected.findings,
      rawSummary: redactSecretsDeep(collected.rawSummary) as typeof collected.rawSummary,
    };
    if (resultData.status !== 'completed') {
      // #2434: error/stderr arrive already-redacted from the ingest chokepoint,
      // but redact again here rather than depending on a caller two modules
      // away — this handler is reachable from both ingest legs and the
      // failure branch writes agent text straight into a user-visible finding.
      // Every sibling persistence service (backup/restore/vault) self-redacts
      // for the same reason; redaction is idempotent, so this is free.
      const failureError = redactOptionalSecretText(resultData.error);
      const failureStderr = redactOptionalSecretText(resultData.stderr);
      parsed = {
        checkedAt: new Date(),
        findings: [{
          checkId: 'collector.runtime',
          title: 'CIS collector execution',
          severity: 'high',
          status: 'fail',
          message: failureError ?? failureStderr ?? 'CIS collector execution failed',
          evidence: null,
          remediation: null,
        }],
        totalChecks: 1,
        passedChecks: 0,
        failedChecks: 1,
        score: 0,
        rawSummary: {
          error: failureError ?? null,
          stderr: failureStderr ?? null,
          status: resultData.status,
        },
      };
    }

    const summary = {
      ...(parsed.rawSummary ?? {}),
      commandId: command.id,
      commandStatus: resultData.status,
    };

    const [inserted] = await db
      .insert(cisBaselineResults)
      .values({
        // The DEVICE's org, never the baseline's. cis_baseline_results.org_id
        // is NOT NULL and a partner-wide baseline has no org, so sourcing it
        // from the baseline would throw here for every partner-wide scan.
        orgId: deviceRow.orgId,
        deviceId: command.deviceId,
        baselineId: baseline.id,
        checkedAt: parsed.checkedAt,
        totalChecks: parsed.totalChecks,
        passedChecks: parsed.passedChecks,
        failedChecks: parsed.failedChecks,
        score: parsed.score,
        findings: parsed.findings,
        summary,
      })
      .returning({
        id: cisBaselineResults.id,
        score: cisBaselineResults.score,
        failedChecks: cisBaselineResults.failedChecks,
        checkedAt: cisBaselineResults.checkedAt,
      });

    if (!inserted) {
      console.error(
        `[agents/helpers] cis_benchmark command ${command.id}: failed to insert baseline result (baseline=${baseline.id}, device=${command.deviceId})`,
      );
      return;
    }

    if (inserted.failedChecks > 0) {
      publishEvent(
        'compliance.cis_deviation',
        deviceRow.orgId,
        {
          baselineId: baseline.id,
          baselineName: baseline.name,
          deviceId: command.deviceId,
          resultId: inserted.id,
          failedChecks: inserted.failedChecks,
          checkedAt: inserted.checkedAt.toISOString(),
        },
        'agent-command-result'
      ).catch((error) => {
        console.error('[agents/helpers] Failed to publish compliance.cis_deviation:', error);
        captureException(error);
      });
    }

    const previousScore = previousResult?.score ?? null;
    if (previousScore === null || previousScore !== inserted.score) {
      publishEvent(
        'compliance.cis_score_changed',
        deviceRow.orgId,
        {
          baselineId: baseline.id,
          baselineName: baseline.name,
          deviceId: command.deviceId,
          previousScore,
          currentScore: inserted.score,
          delta: previousScore === null ? null : inserted.score - previousScore,
          resultId: inserted.id,
          checkedAt: inserted.checkedAt.toISOString(),
        },
        'agent-command-result'
      ).catch((error) => {
        console.error('[agents/helpers] Failed to publish compliance.cis_score_changed:', error);
        captureException(error);
      });
    }

    return;
  }

  const actionId = readTrimmedString(payload.actionId);
  if (!actionId || !isUuid(actionId)) {
    console.warn(`[agents/helpers] apply_cis_remediation command ${command.id} missing valid actionId`);
    return;
  }

  const [action] = await db
    .select({
      id: cisRemediationActions.id,
      orgId: cisRemediationActions.orgId,
      baselineId: cisRemediationActions.baselineId,
      baselineResultId: cisRemediationActions.baselineResultId,
      checkId: cisRemediationActions.checkId,
      actionName: cisRemediationActions.action,
      details: cisRemediationActions.details,
      beforeState: cisRemediationActions.beforeState,
      afterState: cisRemediationActions.afterState,
      rollbackHint: cisRemediationActions.rollbackHint,
    })
    .from(cisRemediationActions)
    .where(eq(cisRemediationActions.id, actionId))
    .limit(1);

  if (!action) {
    console.warn(`[agents/helpers] apply_cis_remediation command ${command.id}: remediation action ${actionId} not found`);
    return;
  }

  const payloadDetails = isObject(payload.details) ? payload.details : null;
  const resultPayload = parseResultJson(resultData.stdout);
  // #9604: the remediation's own `success` flag decides too, not just the
  // command status. Agents before the fix report a remediation they could not
  // apply as a COMPLETED command whose stdout says `{ success: false, error }`;
  // fixed agents send a failed command. Only an explicit `false` flips the
  // outcome, so a stdout without the field keeps the command status.
  const agentReportedNotApplied = resultPayload?.success === false;
  const completed = resultData.status === 'completed' && !agentReportedNotApplied;
  const failureError = completed
    ? null
    : readTrimmedString(resultData.error)
      ?? readTrimmedString(resultPayload?.error)
      ?? (agentReportedNotApplied
        ? 'Agent reported the remediation was not applied'
        : `Remediation command ${resultData.status}`);
  const resultDetails = resultPayload && isObject(resultPayload.details)
    ? resultPayload.details
    : null;
  const beforeStateFromResult = resultPayload && isObject(resultPayload.beforeState)
    ? resultPayload.beforeState
    : resultPayload && isObject(resultPayload.before_state)
      ? resultPayload.before_state
      : null;
  const afterStateFromResult = resultPayload && isObject(resultPayload.afterState)
    ? resultPayload.afterState
    : resultPayload && isObject(resultPayload.after_state)
      ? resultPayload.after_state
      : null;
  const rollbackHint = readTrimmedString(
    (resultPayload?.rollbackHint as unknown)
      ?? (resultPayload?.rollback_hint as unknown)
      ?? (resultDetails?.rollbackHint as unknown)
      ?? (resultDetails?.rollback_hint as unknown)
      ?? (payloadDetails?.rollbackHint as unknown)
      ?? (payloadDetails?.rollback_hint as unknown)
      ?? action.rollbackHint
  );

  const updatedDetails = {
    ...(action.details ?? {}),
    ...(payloadDetails ?? {}),
    ...(resultDetails ?? {}),
    commandId: command.id,
    commandStatus: resultData.status,
    exitCode: resultData.exitCode ?? null,
    error: completed ? (resultData.error ?? null) : failureError,
    // Older agents send `completed` + `success:false`; this explains why the
    // action reads failed while commandStatus reads completed.
    ...(agentReportedNotApplied ? { agentReportedNotApplied: true } : {}),
    stderr: resultData.stderr ?? null,
    completedAt: new Date().toISOString(),
  };

  // #2434: resultDetails / beforeState / afterState / rollbackHint are all
  // derived from RAW stdout (unredacted at the chokepoint). before/afterState
  // hold the ACTUAL values of the registry keys or config the remediation
  // changed — a service-account password living in a registry value would be
  // persisted verbatim and rendered in the CIS UI. Redaction is idempotent, so
  // the already-redacted error/stderr in updatedDetails pass through unharmed.
  await db
    .update(cisRemediationActions)
    .set({
      status: completed ? 'completed' : 'failed',
      executedAt: new Date(),
      details: redactSecretsDeep(updatedDetails) as Record<string, unknown>,
      beforeState: redactSecretsDeep(beforeStateFromResult ?? action.beforeState ?? null) as Record<string, unknown> | null,
      afterState: redactSecretsDeep(afterStateFromResult ?? action.afterState ?? null) as Record<string, unknown> | null,
      rollbackHint: redactOptionalSecretText(rollbackHint ?? null),
    })
    .where(eq(cisRemediationActions.id, action.id));

  if (completed) {
    publishEvent(
      'compliance.cis_remediation_applied',
      action.orgId,
      {
        actionId: action.id,
        baselineId: action.baselineId,
        baselineResultId: action.baselineResultId,
        deviceId: command.deviceId,
        checkId: action.checkId,
        action: action.actionName,
        commandId: command.id,
      },
      'agent-command-result'
    ).catch((error) => {
      console.error('[agents/helpers] Failed to publish compliance.cis_remediation_applied:', error);
      captureException(error);
    });
  }
}

// ============================================
// Filesystem Analysis
// ============================================

/**
 * The volume a threshold-triggered scan targets: the device's OS root, in the
 * same normalised form every other producer uses, so the result handler keys
 * its snapshot on the key a `GET /filesystem` with no `?path=` reads back.
 */
export function getFilesystemThresholdScanPath(osType: unknown): string {
  return osRootScanPath(osType);
}

const FILESYSTEM_POLICY_SKIP_LOG_INTERVAL_MS = 60 * 60 * 1000;
const filesystemPolicySkipLoggedAt = new Map<string, number>();
// A refused threshold scan writes no snapshot/command row, so the DB cooldown
// never engages for that device. Remember the refusal briefly so a locked-down
// device, or one whose organization or partner is not active, at >= threshold
// does not repeat the cooldown selects, policy lookup and status read on every
// heartbeat. The answer "no scan is due" is remembered for the same time: it is
// what almost every heartbeat of a nearly full device gets.
const FILESYSTEM_THRESHOLD_ANSWER_TTL_MS = 5 * 60 * 1000;
/** Bounded: a full map forgets its oldest answer, which costs that device one more check. */
export const filesystemThresholdQuiet = new BoundedTtlMap<string, true>({
  maxEntries: 10_000,
  ttlMs: FILESYSTEM_THRESHOLD_ANSWER_TTL_MS,
  now: () => Date.now(),
});

function rememberNoThresholdScan(deviceId: string): { queued: false } {
  // Also the answers of devices that never came back.
  filesystemThresholdQuiet.prune();
  filesystemThresholdQuiet.set(deviceId, true);
  return { queued: false };
}

async function decideThresholdScan(deviceId: string, osType: unknown, scanPath: string): Promise<AutomaticScanDecision> {
  const facts = await loadAutomaticScanFacts(deviceId, osType, scanPath);
  if (!facts) return { due: false };
  return decideAutomaticScan(facts, {
    osType,
    scanPath,
    now: Date.now(),
    intervalMs: filesystemThresholdCooldownMinutes * 60 * 1000,
    maxResumeRuns: filesystemAutoResumeMaxRuns,
  });
}

/**
 * The automatic triggers (disk-threshold scan, auto-resume continuation) must
 * honour the same per-device remote-tools policy the REST route and AI tools
 * enforce (#8509). Fail-closed via `checkDeviceRemoteToolsPolicy`. A refusal
 * is counted and logged at most once an hour per device+trigger; not Sentry.
 */
async function automaticFilesystemScanAllowed(
  deviceId: string,
  trigger: FilesystemAutoTrigger,
): Promise<boolean> {
  const decision = await checkDeviceRemoteToolsPolicy(deviceId);
  if (decision.allowed) return true;
  recordFilesystemAutoTriggerSkipped(trigger);
  const key = `${deviceId}:${trigger}`;
  const now = Date.now();
  if (now - (filesystemPolicySkipLoggedAt.get(key) ?? 0) >= FILESYSTEM_POLICY_SKIP_LOG_INTERVAL_MS) {
    filesystemPolicySkipLoggedAt.set(key, now);
    console.warn(
      `[agents/helpers] skipping automatic filesystem_analysis (${trigger}) for device ${deviceId}: ${decision.reason}`
    );
  }
  return false;
}

export async function maybeQueueThresholdFilesystemAnalysis(
  device: Pick<typeof devices.$inferSelect, 'id' | 'osType' | 'orgId'>,
  diskPercent: number
): Promise<{ queued: boolean; path?: string; thresholdPercent?: number }> {
  if (!Number.isFinite(diskPercent) || diskPercent < filesystemDiskThresholdPercent) {
    return { queued: false };
  }
  if (filesystemThresholdQuiet.has(device.id)) {
    return { queued: false };
  }
  // A device parked in a holding org receives lifecycle removal only.
  if (await isParkedDevice(db, device.id)) {
    return { queued: false };
  }

  const path = getFilesystemThresholdScanPath(device.osType);
  if (!(await decideThresholdScan(device.id, device.osType, path)).due) {
    return rememberNoThresholdScan(device.id);
  }

  // After the interval check, so a device inside it never looks the policy up;
  // a refused one is remembered for FILESYSTEM_THRESHOLD_ANSWER_TTL_MS.
  if (!(await automaticFilesystemScanAllowed(device.id, 'threshold'))) {
    return rememberNoThresholdScan(device.id);
  }
  filesystemThresholdQuiet.delete(device.id);

  // Nor does a device of a tenant that is not active get a new scan. Read
  // last, just before the insert, so a device inside its cooldown (almost
  // every heartbeat) pays no status read. A refusal is remembered like a
  // policy refusal, so the heartbeats that follow skip every read above.
  if (!(await deviceTenantAcceptsCommand({ deviceId: device.id, commandType: 'filesystem_analysis' }))) {
    return rememberNoThresholdScan(device.id);
  }

  // The caller catches: a failed statement in here must not take the rest of
  // the heartbeat's transaction with it.
  const queued = await withDbTransaction(() => queueThresholdFilesystemScan(device, path));
  if (!queued) return { queued: false };

  return {
    queued: true,
    path,
    thresholdPercent: filesystemDiskThresholdPercent,
  };
}

/**
 * Decides again, because a person can have started a scan while the policy and
 * the tenant were read, then writes the command and what goes with it. Two
 * heartbeats of a device are never in here together: each one locks the row of
 * the device with its first statement (`selectOwnDeviceRowForUpdate`) until it
 * commits, and the next one then sees this command.
 */
async function queueThresholdFilesystemScan(
  device: Pick<typeof devices.$inferSelect, 'id' | 'osType' | 'orgId'>,
  path: string,
): Promise<boolean> {
  const decision = await decideThresholdScan(device.id, device.osType, path);
  if (!decision.due) return false;

  const pendingDirs = decision.resume
    ? readCheckpointPendingDirectories((await getFilesystemScanState(device.id, path))?.checkpoint, 50_000)
    : [];
  const resume = pendingDirs.length > 0;
  if (!resume) {
    // A result is added to the stored aggregate. A scan that starts at the root
    // must not count what a dropped checkpoint had already counted.
    await upsertFilesystemScanState(device.id, device.orgId, path, { checkpoint: {}, aggregate: {} });
  }

  // The scan it continues may be a person's: same volume, same picture. Neither
  // their name nor their options go with it.
  const [thresholdCommand] = await db.insert(deviceCommands).values({
    deviceId: device.id,
    type: filesystemAnalysisCommandType,
    payload: {
      path,
      trigger: 'threshold',
      thresholdPercent: filesystemDiskThresholdPercent,
      maxDepth: 32,
      topFiles: 50,
      topDirs: 30,
      maxEntries: 10_000_000,
      workers: AUTOMATIC_SCAN_WORKERS,
      timeoutSeconds: 300,
      // Never 'incremental': the page shows the newest snapshot, and a short
      // scan of a few folders would replace the complete picture.
      scanMode: 'baseline',
      ...(resume ? { checkpoint: { pendingDirs } } : {}),
      autoContinue: true,
      resumeAttempt: resume ? decision.resumeAttempt : 0,
      followSymlinks: false,
    },
    status: 'pending',
  }).returning({ id: deviceCommands.id });

  if (thresholdCommand) {
    await setFilesystemScanGeneration(device.id, device.orgId, path, thresholdCommand.id);
  }
  return true;
}

/**
 * #8509/#8945: this scan ended without a result (agent refused it as
 * scan_in_progress, or it failed / timed out). Producers register a command as its volume's scan generation when they queue
 * it, so a dead command left as the generation would make another scan's
 * (or an older good) result look superseded and be dropped. Release it — conditionally, so
 * a newer producer's registration is never cleared. The running scan then
 * claims through the NULL-generation branch of claimFilesystemScanGeneration.
 */
async function releaseFailedFilesystemScanGeneration(
  command: typeof deviceCommands.$inferSelect,
  status: string,
): Promise<void> {
  await releaseFilesystemScanGenerationForCommand(command, status);
}

/**
 * Returns the delivery of the next scan of the chain, when it queued one: the
 * transport runs it after the transaction that recorded this result commits.
 */
export async function handleFilesystemAnalysisCommandResult(
  command: typeof deviceCommands.$inferSelect,
  resultData: z.infer<typeof commandResultSchema>,
  orgId: string,
  agentId: string
): Promise<CommandResultAfterCommit | void> {
  if (resultData.status !== 'completed') {
    // #8509 (scan_in_progress refusal) and #8945 (any failed/timeout result):
    // a scan that produced no result must not stay registered as the volume's
    // generation, or older good results are dropped as superseded.
    await releaseFailedFilesystemScanGeneration(command, resultData.status);
    return;
  }

  const payload = isObject(command.payload) ? command.payload : {};
  const trigger = asString(payload.trigger);
  const snapshotTrigger = trigger === 'threshold' ? 'threshold' : 'on_demand';
  const scanMode = asString(payload.scanMode) === 'incremental' ? 'incremental' : 'baseline';

  // #8024 (Sentry BREEZE-39): the drops below are reported with captureMessage
  // and a registered event code, never captureException(new Error(...)).
  // scrubEvent replaces an exception's value with '[redacted]', so the old
  // reports all reached Sentry as one contentless "Error: [redacted]"
  // attributed to this function: it read as the handler throwing, and nothing
  // said which drop it was. The ids stay in the console line, out of the event.
  const parsed = parseFilesystemAnalysisStdout(resultData.stdout ?? '');
  if (Object.keys(parsed).length === 0) {
    // A completed scan whose stdout is empty or non-JSON produces no snapshot,
    // which surfaces to the user as an empty Disk Cleanup tab with no error.
    console.warn(
      `[agents/helpers] filesystem_analysis command ${command.id} (device ${command.deviceId}) completed with unparseable/empty stdout (len=${resultData.stdout?.length ?? 0}); no snapshot written`
    );
    captureMessage('filesystem_analysis result dropped: unparseable stdout', {
      eventCode: 'filesystem_analysis_result_unparseable',
    });
    return;
  }

  // orgId comes from the caller's agent-auth context, which already resolved
  // the device's org — no need to re-query it here. The OS, however, is not in
  // that context (AgentAuthContext carries no OS), and the scan-path key is
  // OS-dependent: guessing POSIX would key every Windows device on '/' and
  // recreate the very defect this wave closes. One indexed primary-key lookup.
  const [deviceRow] = await db
    .select({ osType: devices.osType })
    .from(devices)
    .where(eq(devices.id, command.deviceId))
    .limit(1);

  if (!deviceRow) {
    console.warn(
      `[agents/helpers] filesystem_analysis command ${command.id} has no devices row for ${command.deviceId}; no snapshot written`
    );
    captureMessage('filesystem_analysis result dropped: unknown device', {
      eventCode: 'filesystem_analysis_result_unknown_device',
    });
    return;
  }

  const osType = deviceRow.osType;
  // Every producer (the scan route, the AI tool, the threshold queue) already
  // sends the normalised form; normalising again is what makes an in-flight
  // command queued by the PREVIOUS release land on the right key too.
  const scanPath = normalizeScanPath(osType, asString(payload.path) ?? osRootScanPath(osType));

  // A savepoint inside the request context rolls back the receipt along with
  // both writes, even when the caller catches a post-processing failure.
  const persisted = await db.transaction(async (tx) => {
    const claim = await claimFilesystemScanGeneration(command.deviceId, scanPath, command.id, tx, orgId);
    if (claim === 'superseded') {
      // Expected, not an error: a newer scan of this volume was queued after
      // this one (a second click, the AI tool, a threshold or resume trigger)
      // and owns the snapshot. Reporting it put every overlap in Sentry.
      console.warn(
        `[agents/helpers] filesystem_analysis command ${command.id} (device ${command.deviceId}) superseded by a newer scan of ${scanPath}; result not applied`
      );
      return null;
    }
    if (claim === 'already_applied') {
      console.warn(
        `[agents/helpers] filesystem_analysis command ${command.id} (device ${command.deviceId}) was already applied; duplicate result ignored`
      );
      captureMessage('filesystem_analysis result dropped: already applied', {
        eventCode: 'filesystem_analysis_result_duplicate',
      });
      return null;
    }

    // The scan-state read and the disk-usage read are independent; run them
    // together. The disk figure is only consumed by the scan-state upsert below.
    const [currentState, diskRows] = await Promise.all([
      getFilesystemScanState(command.deviceId, scanPath, tx),
      tx
        .select({
          mountPoint: deviceDisks.mountPoint,
          usedPercent: deviceDisks.usedPercent,
        })
        .from(deviceDisks)
        .where(eq(deviceDisks.deviceId, command.deviceId))
        .limit(64),
    ]);

    // Defect 8: match the SCANNED volume's own disk row. The old code took
    // `LIMIT 1` — an arbitrary row — so a `D:\` scan recorded `C:`'s 80% as D's
    // baseline and every later `D:\` scan read a huge delta and forced a full
    // rescan. No match means no figure, which means the next scan takes a
    // baseline rather than comparing against an unrelated disk.
    const currentDiskUsedPercent = volumeUsedPercent(osType, scanPath, diskRows);

    const existingAggregate = isObject(currentState?.aggregate) ? currentState.aggregate : {};
    const mergedPayload = scanMode === 'baseline'
      ? mergeFilesystemAnalysisPayload(existingAggregate, parsed)
      : parsed;
    const pendingDirs = readCheckpointPendingDirectories(mergedPayload.checkpoint, 50_000);
    const hasCheckpoint = scanMode === 'baseline' && pendingDirs.length > 0;
    const snapshotPayload = hasCheckpoint
      ? {
        ...mergedPayload,
        partial: true,
        reason: `checkpoint pending ${pendingDirs.length} directories`,
        checkpoint: { pendingDirs },
        scanMode,
      }
      : {
        ...mergedPayload,
        scanMode,
      };

    await saveFilesystemSnapshot(command.deviceId, orgId, snapshotTrigger, scanPath, snapshotPayload, tx);

    const hotFromRun = extractHotDirectoriesFromSnapshotPayload(snapshotPayload, 24);
    const mergedHotDirectories = Array.from(
      new Set([
        ...hotFromRun,
        ...readHotDirectories(currentState?.hotDirectories, 24),
      ])
    ).slice(0, 24);

    // Baseline completion is defined solely by having no pending checkpoint
    // directories left to resume. The snapshot's `partial` flag must NOT gate
    // this: `partial` is also set (and stays sticky across merges) for routine
    // max-depth truncation, which is not a resumable condition — folding it in
    // here left `lastBaselineCompletedAt` permanently null on any deep tree, which
    // forced every subsequent scan back to a full baseline and defeated the
    // incremental hot-directory path.
    const baselineCompleted = scanMode === 'baseline' && pendingDirs.length === 0;
    await upsertFilesystemScanState(command.deviceId, orgId, scanPath, {
      lastRunMode: scanMode,
      lastBaselineCompletedAt: baselineCompleted
        ? new Date()
        : currentState?.lastBaselineCompletedAt ?? null,
      // The figure belongs to the last COMPLETE scan, which is what later ones
      // are compared with. A short or unfinished scan must not move it, or a
      // disk that fills slowly never looks changed; a complete one without a
      // figure stores none rather than keep an older scan's.
      lastDiskUsedPercent: baselineCompleted ? currentDiskUsedPercent : currentState?.lastDiskUsedPercent ?? null,
      checkpoint: hasCheckpoint ? { pendingDirs } : {},
      aggregate: scanMode === 'baseline' && !baselineCompleted ? mergedPayload : {},
      hotDirectories: mergedHotDirectories,
    }, tx);
    return { hasCheckpoint, pendingDirs };
  });
  if (!persisted) return;
  const { hasCheckpoint, pendingDirs } = persisted;

  if (!hasCheckpoint || scanMode !== 'baseline') {
    return;
  }

  const autoContinue = asBoolean(payload.autoContinue, true);
  if (!autoContinue) {
    return;
  }

  const resumeAttempt = Math.max(0, asInt(payload.resumeAttempt, 0));
  if (resumeAttempt >= filesystemAutoResumeMaxRuns) {
    return;
  }

  const [inFlightScan] = await db
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(
      and(
        eq(deviceCommands.deviceId, command.deviceId),
        eq(deviceCommands.type, filesystemAnalysisCommandType),
        // Only a scan of this volume suppresses its continuation.
        sql`${deviceCommands.payload}->>'path' = ${scanPath}`,
        sql`${deviceCommands.status} IN ('pending', 'sent')`
      )
    )
    .limit(1);

  if (inFlightScan) {
    return;
  }

  // An operator who turned remote tools off stops the chain at its next step
  // (no retroactive cancel of a scan already running on the device).
  if (!(await automaticFilesystemScanAllowed(command.deviceId, 'auto_resume'))) {
    return;
  }

  // #5137: the next step is queued on the strength of whoever started the scan,
  // maybe hours ago, so their access is checked again first. If they have since
  // lost it, the chain stops here and keeps what it found. If that cannot be
  // read, the step waits for the heartbeat claim, which decides.
  let requesterChecked = true;
  try {
    if (!(await capturedRequesterStillAuthorized(db, command.deviceId, command.authorizationSubject))) {
      console.info('[agents] filesystem scan not continued: its requester no longer has access', {
        commandId: command.id, deviceId: command.deviceId,
      });
      return;
    }
  } catch (err) {
    requesterChecked = false;
    console.error('[agents] could not re-check the requester of a filesystem scan; leaving the next step to the heartbeat', {
      commandId: command.id, deviceId: command.deviceId, error: err instanceof Error ? err.message : String(err),
    });
    captureException(err instanceof Error ? err : new Error(String(err)));
  }

  const nextPayload: Record<string, unknown> = {
    ...(isObject(payload) ? payload : {}),
    path: scanPath,
    scanMode: 'baseline',
    checkpoint: { pendingDirs },
    autoContinue: true,
    resumeAttempt: resumeAttempt + 1,
  };
  delete nextPayload.targetDirectories;
  // Also for a chain an earlier release started with more.
  if (trigger === 'threshold') nextPayload.workers = AUTOMATIC_SCAN_WORKERS;

  const queued = await queueCommandForExecution(
    command.deviceId,
    filesystemAnalysisCommandType,
    nextPayload,
    {
      userId: command.createdBy ?? undefined,
      requesterSession: Boolean(command.authorizationSubject),
      requesterScope: capturedSessionScope(command.authorizationSubject),
      preferHeartbeat: !requesterChecked,
      deferDelivery: true,
    }
  );
  if (queued.command) {
    await setFilesystemScanGeneration(command.deviceId, orgId, scanPath, queued.command.id);
    return followUpAfterCommit({
      label: 'commandResult.filesystemContinuation.deliver', agentId, deliver: queued.deliver,
    });
  }

  // The queue refused (or could not reach) the device. Never hand-write the
  // row for a device parked in a holding org: it receives removal only.
  if (await isParkedDevice(db, command.deviceId)) {
    return;
  }
  // Nor for a device of a tenant that is not active.
  if (!(await deviceTenantAcceptsCommand({ deviceId: command.deviceId, commandType: 'filesystem_analysis' }))) {
    return;
  }
  // #12321: the payload is copied from the earlier command, which a caller
  // supplied. Never hand-write a row the queue's own fence would refuse.
  if (payloadCarriesRestartSuspendKey(nextPayload)) {
    return;
  }

  const [fallbackCommand] = await db.insert(deviceCommands).values({
    deviceId: command.deviceId,
    type: filesystemAnalysisCommandType,
    payload: nextPayload,
    status: 'pending',
    createdBy: command.createdBy,
    authorizationSubject: command.authorizationSubject,
  }).returning({ id: deviceCommands.id });

  if (fallbackCommand) {
    await setFilesystemScanGeneration(command.deviceId, orgId, scanPath, fallbackCommand.id);
  }
}

export function extractHotDirectoriesFromSnapshotPayload(payload: Record<string, unknown>, limit: number): string[] {
  const rootPath = asString(payload.path);
  const rawDirs = Array.isArray(payload.topLargestDirectories) ? payload.topLargestDirectories : [];
  const paths = rawDirs
    .map((entry) => {
      if (!isObject(entry)) return null;
      return asString(entry.path) ?? null;
    })
    .filter((path): path is string => path !== null && path !== rootPath);
  return Array.from(new Set(paths)).slice(0, limit);
}

// ============================================
// Event Log Policy Settings
// ============================================

export type EventLogLevel = 'info' | 'warning' | 'error' | 'critical';
export type EventLogCategory = 'security' | 'hardware' | 'application' | 'system';

export interface EventLogSettings {
  retentionDays: number;
  maxEventsPerCycle: number;
  collectCategories: EventLogCategory[];
  minimumLevel: EventLogLevel;
  collectionIntervalMinutes: number;
  rateLimitPerHour: number;
  applicationProviders: string[];
}

/** A cached event-log entry (services/devicePolicyCache) is served only in the resolved shape. */
const cachedEventLogSettingsSchema = z.object({
  retentionDays: z.number(),
  maxEventsPerCycle: z.number(),
  collectCategories: z.array(z.enum(['security', 'hardware', 'application', 'system'])),
  minimumLevel: z.enum(['info', 'warning', 'error', 'critical']),
  collectionIntervalMinutes: z.number(),
  rateLimitPerHour: z.number(),
  // Absent from entries cached by the previous release; the config update
  // sends an empty list for them (buildEventLogConfigUpdate).
  applicationProviders: z.array(z.string()).optional(),
});
function parseCachedEventLogSettings(settings: unknown): EventLogSettings {
  return cachedEventLogSettingsSchema.parse(settings) as EventLogSettings;
}

export const EVENT_LOG_DEFAULTS: EventLogSettings = {
  retentionDays: 30,
  maxEventsPerCycle: 100,
  collectCategories: ['security', 'hardware', 'application', 'system'],
  minimumLevel: 'info',
  // 15m default (was 5m) — issue #2390 subprocess-churn backoff. Keep in sync
  // with eventLogInlineSettingsSchema (shared validators) and the agent's
  // NewEventLogCollector default.
  collectionIntervalMinutes: 15,
  rateLimitPerHour: 12000,
  applicationProviders: [],
};

const LEVEL_PRIORITY: Record<string, number> = {
  device: 5,
  device_group: 4,
  site: 3,
  organization: 2,
  partner: 1,
};

/** #8142: event_log's own rules (raw partner; SQL role/OS here, matchesRoleOsFilter in the ranking). */
const EVENT_LOG_APPLICABILITY: ApplicabilityRule = { ownership: 'orgOrPartner', partnerTarget: 'partner', roleOs: 'sql' };

type EventLogRankRow = {
  level: string; assignmentPriority: number; roleFilter: readonly string[] | null; osFilter: readonly string[] | null;
  retentionDays: number; maxEventsPerCycle: number; collectCategories: string[]; minimumLevel: string;
  collectionIntervalMinutes: number; rateLimitPerHour: number; applicationProviders: string[];
};

function eventLogSettingsFromRows(rows: EventLogRankRow[], device: { deviceRole: string; osType: string }): EventLogSettings {
  const eligibleRows = rows.filter((r) => matchesRoleOsFilter(r, device));
  if (eligibleRows.length === 0) return EVENT_LOG_DEFAULTS;
  eligibleRows.sort(compareLevelThenPriority);
  const winner = eligibleRows[0];
  if (!winner) return EVENT_LOG_DEFAULTS;
  return {
    retentionDays: winner.retentionDays,
    maxEventsPerCycle: winner.maxEventsPerCycle,
    collectCategories: winner.collectCategories as EventLogCategory[],
    minimumLevel: winner.minimumLevel as EventLogLevel,
    collectionIntervalMinutes: winner.collectionIntervalMinutes,
    rateLimitPerHour: winner.rateLimitPerHour,
    applicationProviders: winner.applicationProviders ?? [],
  };
}

async function resolveDeviceEventLogSettings(deviceId: string, opts?: DevicePolicySetOpts): Promise<EventLogSettings> {
  const passed = hierarchyFor(deviceId, opts);
  const set = policySetFor(deviceId, opts);
  if (set) {
    return eventLogSettingsFromRows(candidatesWithLink(set, 'event_log', EVENT_LOG_APPLICABILITY).flatMap(({ candidate, link }) =>
      link.eventLog
        ? [{
          level: candidate.level, assignmentPriority: candidate.priority,
          roleFilter: candidate.roleFilter, osFilter: candidate.osFilter,
          retentionDays: link.eventLog.retentionDays, maxEventsPerCycle: link.eventLog.maxEventsPerCycle,
          collectCategories: link.eventLog.collectCategories, minimumLevel: link.eventLog.minimumLevel,
          applicationProviders: link.eventLog.applicationProviders,
          collectionIntervalMinutes: link.eventLog.collectionIntervalMinutes, rateLimitPerHour: link.eventLog.rateLimitPerHour,
        }]
        : []), set.hierarchy);
  }
  // 1. Load device
  const [device] = passed
    ? [{ orgId: passed.orgId, siteId: passed.siteId, deviceRole: passed.deviceRole, osType: passed.osType }]
    : await db
      .select({
        orgId: devices.orgId,
        siteId: devices.siteId,
        deviceRole: devices.deviceRole,
        osType: devices.osType,
      })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);

  if (!device) return EVENT_LOG_DEFAULTS;

  // 2. Load org (for partnerId)
  const [org] = passed
    ? (passed.org ? [{ partnerId: passed.org.partnerId }] : [])
    : await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, device.orgId))
      .limit(1);

  // 3. Load device group memberships
  const groupIds = passed
    ? [...passed.groupIds]
    : await storedGroupIdsForDevice(deviceId);

  // 4. Build target match conditions
  const targetConditions = [
    and(eq(configPolicyAssignments.level, 'device'), eq(configPolicyAssignments.targetId, deviceId)),
    and(eq(configPolicyAssignments.level, 'site'), eq(configPolicyAssignments.targetId, device.siteId)),
    and(eq(configPolicyAssignments.level, 'organization'), eq(configPolicyAssignments.targetId, device.orgId)),
  ];
  if (groupIds.length > 0) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'device_group'), inArray(configPolicyAssignments.targetId, groupIds))!
    );
  }
  if (org?.partnerId) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'partner'), eq(configPolicyAssignments.targetId, org.partnerId))!
    );
  }

  // 5. Single query: assignments → active policies → event_log feature link → settings
  const rows = await db
    .select({
      level: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
      retentionDays: configPolicyEventLogSettings.retentionDays,
      maxEventsPerCycle: configPolicyEventLogSettings.maxEventsPerCycle,
      collectCategories: configPolicyEventLogSettings.collectCategories,
      minimumLevel: configPolicyEventLogSettings.minimumLevel,
      collectionIntervalMinutes: configPolicyEventLogSettings.collectionIntervalMinutes,
      rateLimitPerHour: configPolicyEventLogSettings.rateLimitPerHour,
      applicationProviders: configPolicyEventLogSettings.applicationProviders,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
    .innerJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, 'event_log'),
    ))
    .innerJoin(configPolicyEventLogSettings, eq(configPolicyEventLogSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id))
    .where(and(
      eq(configurationPolicies.status, 'active'),
      policyOwnershipCondition({ orgId: device.orgId, partnerId: org?.partnerId ?? null }),
      or(...targetConditions),
      ...buildRoleOsFilterConditions({ deviceRole: device.deviceRole, osType: device.osType }),
    ))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id));

  return eventLogSettingsFromRows(rows, device);
}

const EVENT_LOG_CACHE_TTL_SECONDS = 120; // 2 minutes

/**
 * Resolve event_log policy settings for a device via full hierarchy.
 * Uses Redis cache with 2-min TTL, bound to the device's org (#8257; see
 * services/devicePolicyCache). Falls back to defaults if no policy found.
 */
export async function getDeviceEventLogSettings(deviceId: string, opts?: DevicePolicyCacheOpts): Promise<EventLogSettings> {
  // Validate before the cache short-circuit: a foreign hierarchy is a bug even on a hit.
  const cacheOrgId = devicePolicyCacheOrg(deviceId, opts);

  const cached = await readDevicePolicyCache('eventlog', deviceId, cacheOrgId, parseCachedEventLogSettings);
  if (cached) return cached;

  // Resolve via full hierarchy: device → device_group → site → org → partner
  const settings = await resolveDeviceEventLogSettings(deviceId, opts);
  await writeDevicePolicyCache('eventlog', deviceId, cacheOrgId, settings, EVENT_LOG_CACHE_TTL_SECONDS);
  return settings;
}

/**
 * Build event_log config update payload for heartbeat response.
 * Returns agent-facing settings, including defaults when no policy is assigned.
 * This ensures stale non-default agent settings get reset after policy removal.
 */
export async function buildEventLogConfigUpdate(deviceId: string, opts?: DevicePolicyCacheOpts): Promise<{
  max_events_per_cycle: number;
  collect_categories: string[];
  minimum_level: string;
  collection_interval_minutes: number;
  application_providers: string[];
}> {
  const settings = await getDeviceEventLogSettings(deviceId, opts);

  return {
    max_events_per_cycle: settings.maxEventsPerCycle,
    collect_categories: settings.collectCategories,
    minimum_level: settings.minimumLevel,
    collection_interval_minutes: settings.collectionIntervalMinutes,
    // Cached settings from the previous release do not yet carry this field.
    application_providers: settings.applicationProviders ?? [],
  };
}

type HardwareMonitoringPolicyView = { enabled: boolean; source: 'default' | 'policy'; policyName?: string };

const HARDWARE_MONITORING_APPLICABILITY: ApplicabilityRule = { ownership: 'orgOrPartner', partnerTarget: 'partner', roleOs: 'sql' };

type HardwareMonitoringRankRow = {
  policyName: string; level: string; assignmentPriority: number; roleFilter: readonly string[] | null; osFilter: readonly string[] | null;
  enabled: boolean; pollIntervalMinutes: number; diskHealthIntervalMinutes: number;
};

function hardwareMonitoringFromRows(
  rows: HardwareMonitoringRankRow[],
  device: { deviceRole: string; osType: string },
): { settings: HardwareMonitoringInlineSettings; policy: HardwareMonitoringPolicyView } {
  const eligible = rows.filter((r) => matchesRoleOsFilter(r, device));
  eligible.sort(compareLevelThenPriority);
  const winner = eligible[0];
  if (!winner) {
    return { settings: { ...HARDWARE_MONITORING_DEFAULTS }, policy: { enabled: HARDWARE_MONITORING_DEFAULTS.enabled, source: 'default' } };
  }
  return {
    settings: hardwareMonitoringInlineSettingsSchema.parse(winner),
    policy: { enabled: winner.enabled, source: 'policy', policyName: winner.policyName },
  };
}

/**
 * Resolve hardware-monitoring collection settings for a device via the full
 * assignment hierarchy (device → device_group → site → org → partner),
 * mirroring `resolveDeviceEventLogSettings`. Also returns provenance
 * (`policy`/`default` + policy name) for Task 13's AI/read surfaces.
 *
 * Reads in the caller's own context; partner-wide rows are granted by the *_partner_wide_select branches.
 */
async function resolveHardwareMonitoring(deviceId: string, opts?: DevicePolicySetOpts): Promise<{ settings: HardwareMonitoringInlineSettings; policy: HardwareMonitoringPolicyView }> {
  const passed = hierarchyFor(deviceId, opts);
  const set = policySetFor(deviceId, opts);
  if (set) {
    return hardwareMonitoringFromRows(candidatesWithLink(set, 'hardware_monitoring', HARDWARE_MONITORING_APPLICABILITY).flatMap(({ candidate, link }) =>
      link.hardwareMonitoring
        ? [{
          policyName: candidate.policyName, level: candidate.level, assignmentPriority: candidate.priority,
          roleFilter: candidate.roleFilter, osFilter: candidate.osFilter,
          enabled: link.hardwareMonitoring.enabled,
          pollIntervalMinutes: link.hardwareMonitoring.pollIntervalMinutes,
          diskHealthIntervalMinutes: link.hardwareMonitoring.diskHealthIntervalMinutes,
        }]
        : []), set.hierarchy);
  }
  const fallback = { settings: { ...HARDWARE_MONITORING_DEFAULTS }, policy: { enabled: HARDWARE_MONITORING_DEFAULTS.enabled, source: 'default' as const } };

  const [device] = passed
    ? [{ orgId: passed.orgId, siteId: passed.siteId, deviceRole: passed.deviceRole, osType: passed.osType }]
    : await db
      .select({
        orgId: devices.orgId,
        siteId: devices.siteId,
        deviceRole: devices.deviceRole,
        osType: devices.osType,
      })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);

  if (!device) return fallback;

  const [org] = passed
    ? (passed.org ? [{ partnerId: passed.org.partnerId }] : [])
    : await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, device.orgId))
      .limit(1);

  const groupIds = passed
    ? [...passed.groupIds]
    : await storedGroupIdsForDevice(deviceId);

  const targetConditions = [
    and(eq(configPolicyAssignments.level, 'device'), eq(configPolicyAssignments.targetId, deviceId)),
    and(eq(configPolicyAssignments.level, 'site'), eq(configPolicyAssignments.targetId, device.siteId)),
    and(eq(configPolicyAssignments.level, 'organization'), eq(configPolicyAssignments.targetId, device.orgId)),
  ];
  if (groupIds.length > 0) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'device_group'), inArray(configPolicyAssignments.targetId, groupIds))!
    );
  }
  if (org?.partnerId) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'partner'), eq(configPolicyAssignments.targetId, org.partnerId))!
    );
  }

  // #8142: config_policy_hardware_monitoring_settings now carries the
  // SELECT-only partner-wide branch (2026-12-21-110000), so this reads in the
  // caller's own context — no breeze.accessible_partner_ids widening.
  const rows = await db
      .select({
        policyName: configurationPolicies.name,
        level: configPolicyAssignments.level,
        assignmentPriority: configPolicyAssignments.priority,
        roleFilter: configPolicyAssignments.roleFilter,
        osFilter: configPolicyAssignments.osFilter,
        enabled: configPolicyHardwareMonitoringSettings.enabled,
        pollIntervalMinutes: configPolicyHardwareMonitoringSettings.pollIntervalMinutes,
        diskHealthIntervalMinutes: configPolicyHardwareMonitoringSettings.diskHealthIntervalMinutes,
      })
      .from(configPolicyAssignments)
      .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
      .innerJoin(configPolicyEffectiveFeatureLinks, and(
        eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
        eq(configPolicyEffectiveFeatureLinks.featureType, 'hardware_monitoring'),
      ))
      .innerJoin(configPolicyHardwareMonitoringSettings, eq(configPolicyHardwareMonitoringSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id))
      .where(and(
        eq(configurationPolicies.status, 'active'),
        policyOwnershipCondition({ orgId: device.orgId, partnerId: org?.partnerId ?? null }),
        or(...targetConditions),
        ...buildRoleOsFilterConditions({ deviceRole: device.deviceRole, osType: device.osType }),
      ))
      .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id));

  return hardwareMonitoringFromRows(rows, device);
}

export async function resolveDeviceHardwareMonitoringSettings(deviceId: string, opts?: DevicePolicySetOpts): Promise<HardwareMonitoringInlineSettings> {
  return (await resolveHardwareMonitoring(deviceId, opts)).settings;
}

export async function resolveDeviceHardwareMonitoringPolicy(deviceId: string): Promise<HardwareMonitoringPolicyView> {
  return (await resolveHardwareMonitoring(deviceId)).policy;
}

export const HARDWARE_MONITORING_CACHE_TTL_SECONDS = 120;

/**
 * Resolve hardware-monitoring settings for a device with a 2-min Redis cache
 * bound to the device's org, matching `getDeviceEventLogSettings`.
 */
export async function getDeviceHardwareMonitoringSettings(deviceId: string, opts?: DevicePolicyCacheOpts): Promise<HardwareMonitoringInlineSettings> {
  const cacheOrgId = devicePolicyCacheOrg(deviceId, opts);

  const cached = await readDevicePolicyCache('hwmon', deviceId, cacheOrgId, (v) => hardwareMonitoringInlineSettingsSchema.parse(v));
  if (cached) return cached;

  const settings = await resolveDeviceHardwareMonitoringSettings(deviceId, opts);
  await writeDevicePolicyCache('hwmon', deviceId, cacheOrgId, settings, HARDWARE_MONITORING_CACHE_TTL_SECONDS);
  return settings;
}

/**
 * Build hardware_monitoring config update payload for heartbeat response.
 * Returns agent-facing settings, including defaults when no policy is assigned.
 */
export async function buildHardwareMonitoringConfigUpdate(deviceId: string, opts?: DevicePolicyCacheOpts): Promise<{
  enabled: boolean;
  poll_interval_minutes: number;
  disk_health_interval_minutes: number;
}> {
  const settings = await getDeviceHardwareMonitoringSettings(deviceId, opts);

  return {
    enabled: settings.enabled,
    poll_interval_minutes: settings.pollIntervalMinutes,
    disk_health_interval_minutes: settings.diskHealthIntervalMinutes,
  };
}

/**
 * Build time_sync_settings config update payload for heartbeat response
 * (time-sync index §F.2). Defaults are sent when no policy is linked; a
 * resolver error throws so the heartbeat omits the key.
 */
export async function buildTimeSyncConfigUpdate(
  deviceId: string,
  opts?: DevicePolicySetOpts,
): Promise<TimeSyncConfigUpdate> {
  return buildResolvedTimeSyncConfigUpdate(deviceId, opts);
}

/**
 * Build workload_inventory_settings config update payload for heartbeat
 * response (workload inventory spec §7.2). Explicit defaults (enabled: false)
 * are sent when no policy is assigned, so removing a policy turns enumeration
 * off; a resolver error throws so the heartbeat omits the key and the agent
 * keeps its previous settings.
 */
export async function buildWorkloadInventoryConfigUpdate(
  deviceId: string,
  opts?: DeviceHierarchyOpts,
): Promise<WorkloadInventoryConfigUpdate> {
  return buildResolvedWorkloadInventoryConfigUpdate(deviceId, opts);
}

/**
 * Org-scoped retention lookup for the event-log retention worker.
 *
 * Resolves the winning event_log policy for an org across BOTH assignment levels
 * that can reach it — its own `level='organization'` assignment and its
 * partner's `level='partner'` assignment — with the closer (org) level winning,
 * matching `resolveDeviceEventLogSettings`'s precedence. Falls back to
 * `EVENT_LOG_DEFAULTS.retentionDays` when no active policy applies.
 *
 * Before #3963 this filtered on `level='organization'` alone, so an MSP that set
 * fleet-wide retention with one partner-wide policy silently got the 30-day
 * default on every org — no error, no log line, because a partner-wide row is
 * `org_id NULL` and an org-axis-only predicate returns zero rows rather than
 * failing (CLAUDE.md, "Partner-Wide First"). Same shape as #3954/#3962.
 *
 * Two axes are in play and both had to be fixed:
 *  - ASSIGNMENT: `config_policy_assignments.targetId` is polymorphic, so a
 *    `level='partner'` row targets `partners.id` and can never equal an org id.
 *  - OWNERSHIP: a partner-wide policy carries `org_id NULL` + `partner_id`, so
 *    `policyOwnershipCondition` (#2930) is needed to admit it.
 *
 * RLS: the caller must be able to see partner-owned rows. Under a system context
 * every branch short-circuits true; under an org-scoped context the
 * `configuration_policies_partner_wide_select` branch (#4673 W01) grants it, but
 * only when the context carries `currentPartnerId`.
 */
export async function getOrgEventLogRetentionDays(orgId: string): Promise<number> {
  const [org] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);

  // Not reachable by the schema (`organizations.partner_id` is NOT NULL and the
  // caller read this org id out of `organizations` moments earlier), so an empty
  // result means the invariant broke. Say it out loud: falling through quietly
  // would silently resolve org-only — the exact #3963 failure, one join upstream
  // — and this decides how long a customer's event logs are kept.
  if (!org) {
    console.error(
      `[eventlog] organizations row missing for org ${orgId}; partner-wide retention policies cannot apply, falling back to org-level resolution`
    );
    captureException(new Error(`eventLogRetention: organizations row missing for org ${orgId}`));
  }

  const targetConditions = [
    and(eq(configPolicyAssignments.level, 'organization'), eq(configPolicyAssignments.targetId, orgId))!,
  ];
  if (org?.partnerId) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'partner'), eq(configPolicyAssignments.targetId, org.partnerId))!
    );
  }

  const rows = await db
    .select({
      level: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      retentionDays: configPolicyEventLogSettings.retentionDays,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
    .innerJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, 'event_log'),
    ))
    .innerJoin(configPolicyEventLogSettings, eq(configPolicyEventLogSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id))
    .where(and(
      eq(configurationPolicies.status, 'active'),
      policyOwnershipCondition({ orgId, partnerId: org?.partnerId ?? null }),
      or(...targetConditions),
    ));

  if (rows.length === 0) return EVENT_LOG_DEFAULTS.retentionDays;

  // Same precedence as resolveDeviceEventLogSettings: level priority DESC
  // (organization beats partner), then assignment priority ASC — which is what
  // the previous single-level `.orderBy(priority).limit(1)` did, so the
  // org-only case is unchanged.
  rows.sort((a, b) => {
    const levelDiff = (LEVEL_PRIORITY[b.level] ?? 0) - (LEVEL_PRIORITY[a.level] ?? 0);
    if (levelDiff !== 0) return levelDiff;
    return a.assignmentPriority - b.assignmentPriority;
  });

  return rows[0]!.retentionDays;
}

// ============================================
// Monitoring (Service & Process) Policy Settings
// ============================================

export interface MonitoringWatchConfig {
  watch_type: 'service' | 'process';
  name: string;
  alert_on_stop: boolean;
  alert_after_consecutive_failures: number;
  auto_restart: boolean;
  max_restart_attempts: number;
  restart_cooldown_seconds: number;
  cpu_threshold_percent?: number;
  memory_threshold_mb?: number;
  threshold_duration_seconds?: number;
}

export interface MonitoringConfigUpdate {
  check_interval_seconds: number;
  watches: MonitoringWatchConfig[];
}

/** A cached monitoring entry (services/devicePolicyCache) is served only in the resolved shape. */
const cachedMonitoringConfigSchema = z.object({
  check_interval_seconds: z.number(),
  watches: z.array(z.object({
    watch_type: z.enum(['service', 'process']),
    name: z.string(),
    alert_on_stop: z.boolean(),
    alert_after_consecutive_failures: z.number(),
    auto_restart: z.boolean(),
    max_restart_attempts: z.number(),
    restart_cooldown_seconds: z.number(),
    cpu_threshold_percent: z.number().optional(),
    memory_threshold_mb: z.number().optional(),
    threshold_duration_seconds: z.number().optional(),
  })),
});
function parseCachedMonitoringConfig(settings: unknown): MonitoringConfigUpdate {
  return cachedMonitoringConfigSchema.parse(settings);
}

/**
 * The defaults `config_policy_monitoring_watches` itself carries, so a
 * monitor-derived watch and a policy-tab watch for the same service are
 * indistinguishable on the wire (configurationPolicies.ts:425-427).
 * maxRestartAttempts / restartCooldownSeconds are the fallback when a
 * restart_service response carries no explicit values (W05c1).
 */
const MONITOR_WATCH_DEFAULTS = {
  maxRestartAttempts: 3,
  restartCooldownSeconds: 300,
  alertAfterConsecutiveFailures: 2,
} as const;

/** Default `check_interval_seconds` when no `monitors` link resolves. */
const MONITOR_ONLY_CHECK_INTERVAL_SECONDS = 60;

/**
 * Service/process watches derived from the device's EFFECTIVE MONITOR SET
 * (#5287 W04). W02 made `service` and `process` monitors first-class authoring
 * objects but nothing delivered them; this is that delivery.
 *
 * Runs in the CALLER'S OWN DB CONTEXT. `monitor_definitions_partner_wide_select`
 * (W02) is what lets a partner-wide monitor's definition be read on the agent
 * path, because middleware/agentAuth sets `breeze.current_partner_id`. Wrapping
 * this in a system context would be the forbidden request-path escalation
 * (#2417) and would double-hold a pooled connection (#1105).
 *
 * Discriminated so a device that vanished mid-request (raced a delete/org
 * move) is never folded into "resolved with zero monitor-derived watches" —
 * see the `resolveDeviceMonitoringSettings` caller (#5677).
 */
type MonitorDerivedWatchesResult =
  | { kind: 'device_missing' }
  | { kind: 'resolved'; watches: MonitoringWatchConfig[] };

async function resolveMonitorDerivedWatches(deviceId: string, opts?: DevicePolicySetOpts): Promise<MonitorDerivedWatchesResult> {
  const resolution = await resolveMonitorsForDevice(deviceId, undefined, opts);
  if (resolution.kind === 'device_missing') return { kind: 'device_missing' };
  const effective = resolution.monitors;
  const enabledIds = effective.filter((m) => m.enabled).map((m) => m.monitorId);
  if (enabledIds.length === 0) return { kind: 'resolved', watches: [] };

  const definitions = await db
    .select({
      id: monitorDefinitions.id,
      kind: monitorDefinitions.kind,
      condition: monitorDefinitions.condition,
      responses: monitorDefinitions.responses,
    })
    .from(monitorDefinitions)
    .where(and(
      inArray(monitorDefinitions.id, enabledIds),
      eq(monitorDefinitions.enabled, true),
      inArray(monitorDefinitions.kind, ['service', 'process']),
    ));

  const overridesById = new Map(effective.map((m) => [m.monitorId, m.overrides]));
  const watches: MonitoringWatchConfig[] = [];

  for (const def of definitions) {
    const spec = MONITOR_KIND_SPECS[def.kind];
    if (!spec) continue;
    let condition: Record<string, unknown>;
    try {
      condition = applyOverrides(spec, def.condition, overridesById.get(def.id) ?? null);
    } catch (err) {
      // An out-of-range override is an authoring bug on ONE monitor. Dropping
      // that monitor is right; failing the whole heartbeat block would strand
      // every other watch on the device. But it is NOT transient — it recurs on
      // every heartbeat forever — so it must be visible: without this log the
      // watch simply vanishes from the device's config with nothing anywhere
      // to explain it. Mirrors monitorScriptWorker's handling of the same throw.
      console.error('[monitoring] dropping monitor with an invalid override', {
        monitorId: def.id,
        deviceId,
        error: err,
      });
      captureException(err);
      continue;
    }

    const name = def.kind === 'service'
      ? (condition.serviceName as string | undefined)
      : (condition.processName as string | undefined);
    if (!name) continue;

    const restartResponse = (def.responses ?? []).find(
      (a) => a?.type === 'execute_command' && a?.kind === 'restart_service',
    );

    watches.push({
      watch_type: def.kind === 'service' ? 'service' : 'process',
      name,
      alert_on_stop: true,
      alert_after_consecutive_failures:
        (condition.consecutiveFailures as number | undefined) ?? MONITOR_WATCH_DEFAULTS.alertAfterConsecutiveFailures,
      // Spec §Responses: an execute_command response of kind 'restart_service'
      // supersedes the agent-side flag, so the restart still happens locally
      // and offline. A free-text `command` is NOT sniffed for intent — the
      // explicit discriminator is the contract.
      auto_restart: restartResponse !== undefined,
      max_restart_attempts: (restartResponse?.maxAttempts as number | undefined) ?? MONITOR_WATCH_DEFAULTS.maxRestartAttempts,
      restart_cooldown_seconds: (restartResponse?.cooldownSeconds as number | undefined) ?? MONITOR_WATCH_DEFAULTS.restartCooldownSeconds,
    });
  }

  return { kind: 'resolved', watches };
}

// ============================================
// #6958 PR E: service watches derived from software-policy compliance
// ============================================

/** A compliance row older than this no longer contributes watches. */
export const SOFTWARE_SERVICE_WATCH_STALE_MS = 30 * 60 * 1000;
/** `check_interval_seconds` when derived software watches are the only watches. */
export const SOFTWARE_SERVICE_ONLY_CHECK_INTERVAL_SECONDS = 300;

/**
 * Who can hold a software_compliance_status row for this device: the
 * software_policy resolver's rule (resolveSoftwarePolicyForDevice:
 * loadDeviceHierarchy drops the partner — ownership AND target — for an
 * unassigned_pool org; SQL role/OS filter). It and the security_agents resolver take a
 * group assignment only from the device's execution groups. The pre-filter
 * below matches group assignments on the device's stored groups and the groups
 * a person admitted it to, a superset of its execution groups, so it says
 * "maybe" too often, never "no" wrongly.
 */
const SOFTWARE_SERVICE_WATCH_APPLICABILITY: ApplicabilityRule = {
  ownership: 'orgOrPartnerUnlessUnassignedPool', partnerTarget: 'partnerUnlessUnassignedPool', roleOs: 'sql',
};

/**
 * The service watches the software compliance worker derived for this device
 * (`software_compliance_status.service_watches`, from `service_running`
 * clauses of allowlist rules' catalog versions).
 *
 * - Read in the CALLER'S OWN context (agent: org-scoped with currentPartnerId,
 *   so a partner-wide policy is legible through
 *   `software_policies_partner_wide_select`; the compliance row through the
 *   device-join policy). Never a system escape (#2417 / #1105).
 * - Only rows refreshed within SOFTWARE_SERVICE_WATCH_STALE_MS, of ACTIVE
 *   policies.
 * - `auto_restart` is re-derived from the LIVE policy row on every resolution
 *   (`evaluateSoftwarePolicyArming(…, 'install')`), never stored: disarming
 *   or deactivating a policy revokes restart authority without waiting for
 *   the row to age out. A name under several policies is armed if any is. The
 *   result is cached for MONITORING_CACHE_TTL_SECONDS (120 s) by
 *   buildMonitoringConfigUpdate, so a cached entry can carry `auto_restart:
 *   true` for up to 120 s after a disarm — accepted (plan Review Focus 3).
 * - #8142: on the heartbeat the beat's policy set is passed in; when no
 *   applicable candidate carries a `software_policy` or `security_agents`
 *   link, no compliance row can exist for the device, so the answer is []
 *   with ZERO statements. Without a set (display path, set-load error) the
 *   query runs.
 * - Deduped case-insensitively (watchKey semantics), sorted, capped at
 *   MAX_DERIVED_SERVICE_WATCHES.
 */
export async function resolveSoftwarePolicyServiceWatches(
  deviceId: string,
  opts?: DevicePolicySetOpts,
): Promise<MonitoringWatchConfig[]> {
  const set = policySetFor(deviceId, opts);
  if (set) {
    const linked = applicableCandidates(withAdmittedGroups(set), SOFTWARE_SERVICE_WATCH_APPLICABILITY)
      .some((c) => c.links.software_policy !== undefined || c.links.security_agents !== undefined);
    if (!linked) return [];
  }

  const rows = await db
    .select({
      serviceWatches: softwareComplianceStatus.serviceWatches,
      mode: softwarePolicies.mode,
      enforceMode: softwarePolicies.enforceMode,
      remediationOptions: softwarePolicies.remediationOptions,
    })
    .from(softwareComplianceStatus)
    .innerJoin(softwarePolicies, eq(softwarePolicies.id, softwareComplianceStatus.policyId))
    .where(and(
      eq(softwareComplianceStatus.deviceId, deviceId),
      eq(softwarePolicies.isActive, true),
      gt(softwareComplianceStatus.lastChecked, new Date(Date.now() - SOFTWARE_SERVICE_WATCH_STALE_MS)),
      isNotNull(softwareComplianceStatus.serviceWatches),
    ));

  const byKey = new Map<string, { name: string; armed: boolean }>();
  for (const row of rows) {
    if (!Array.isArray(row.serviceWatches)) continue;
    const armed = evaluateSoftwarePolicyArming(
      { mode: row.mode, enforceMode: row.enforceMode, remediationOptions: row.remediationOptions },
      'install',
    ).armed;
    for (const entry of row.serviceWatches as unknown[]) {
      const name = entry && typeof entry === 'object' ? (entry as { name?: unknown }).name : undefined;
      if (typeof name !== 'string' || name.length === 0) continue;
      const key = serviceObservationKey(name);
      const existing = byKey.get(key);
      if (existing) existing.armed = existing.armed || armed;
      else byKey.set(key, { name, armed });
    }
  }

  return Array.from(byKey.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_DERIVED_SERVICE_WATCHES)
    .map(([, { name, armed }]) => ({
      watch_type: 'service' as const,
      name,
      // The agent alerts on derived watches through monitoring.check_failed;
      // software-compliance alerting itself is #6960 W3.
      alert_on_stop: false,
      alert_after_consecutive_failures: MONITOR_WATCH_DEFAULTS.alertAfterConsecutiveFailures,
      auto_restart: armed,
      max_restart_attempts: MONITOR_WATCH_DEFAULTS.maxRestartAttempts,
      restart_cooldown_seconds: MONITOR_WATCH_DEFAULTS.restartCooldownSeconds,
    }));
}

/**
 * Outcome of resolving a device's monitoring config. Three states, because the
 * wire has three meanings (#2949):
 *  - `unresolved`   — the answer is unknown this cycle (the device vanished
 *                     mid-resolution, #5677). The heartbeat must OMIT
 *                     `monitoring_settings` so the agent keeps what it has.
 *  - `none_applies` — resolution completed and authoritatively found no
 *                     monitoring policy and no monitor-derived watch. The agent
 *                     must be told `watches: []`, or a deleted / unassigned /
 *                     deactivated policy's watches keep running forever.
 *  - `resolved`     — a policy and/or monitors produced a watch set (possibly
 *                     empty, e.g. a policy with zero enabled watches).
 * A resolver that THROWS is the fourth case: heartbeat.ts catches it and omits
 * the block, same as `unresolved`.
 */
type DeviceMonitoringResolution =
  | { kind: 'unresolved' }
  | { kind: 'none_applies'; settings: MonitoringConfigUpdate }
  | { kind: 'resolved'; settings: MonitoringConfigUpdate };

async function resolveDeviceMonitoringSettings(deviceId: string, opts?: DevicePolicySetOpts): Promise<DeviceMonitoringResolution> {
  // W05d: monitors alone supply watches; the monitors link supplies the interval.
  const policyResult = await resolvePolicyCheckInterval(deviceId, opts);
  const monitorResult = await resolveMonitorDerivedWatches(deviceId, opts);

  // A device that vanished between authentication and here (raced a
  // delete/org move) must NOT be folded into "resolved with zero watches":
  // that would produce the #2949 "stop watching" clear signal for policies and
  // monitors this device still legitimately has, purely because of the race —
  // not because resolution actually found zero (#5677). Omit the monitoring
  // update entirely this heartbeat instead. Either side missing the device
  // makes the whole answer unreliable, so both are checked.
  if (policyResult.kind === 'device_missing' || monitorResult.kind === 'device_missing') {
    // Surface this: the device just authenticated the heartbeat that reached
    // this code, so a vanish between then and here should be rare. Silently
    // omitting the monitoring update is the right behavior (see above), but
    // silent AND invisible would hide a real bug (e.g. a stale deviceId)
    // behind "just a benign race" forever (#5677 review).
    console.warn(`[monitoring] device vanished mid-resolution, omitting monitoring update for device ${deviceId}`);
    return { kind: 'unresolved' };
  }
  const monitorWatches = monitorResult.watches;
  const policy = policyResult.kind === 'resolved' ? policyResult.settings : null;

  // #6958 PR E: software-policy-derived service watches. A monitor watch of the
  // same service (watchKey, case-insensitive) WINS: its alerting and restart
  // settings are what the operator authored for that service.
  const monitorServiceKeys = new Set(monitorWatches
    .filter((w) => w.watch_type === 'service')
    .map((w) => serviceObservationKey(w.name)));
  const derivedWatches = (await resolveSoftwarePolicyServiceWatches(deviceId, opts))
    .filter((w) => !monitorServiceKeys.has(serviceObservationKey(w.name)));

  // Nothing applies: no policy resolved AND no monitor contributes a watch.
  // This is an authoritative answer, so it is sent as an explicit empty watch
  // set — the agent's ApplyConfig stops the monitor and drops every watch
  // state on `watches: []` (agent/internal/monitoring/monitor.go), and has
  // since monitoring first shipped. Omitting the key instead reads as "no
  // change" on the agent and strands the last delivered watches (#2949).
  // Derived watches count too: answering `watches: []` here would make the
  // agent drop them.
  if (!policy && monitorWatches.length === 0 && derivedWatches.length === 0) {
    return {
      kind: 'none_applies',
      settings: { check_interval_seconds: MONITOR_ONLY_CHECK_INTERVAL_SECONDS, watches: [] },
    };
  }

  return {
    kind: 'resolved',
    settings: {
      check_interval_seconds: policy?.check_interval_seconds
        ?? (monitorWatches.length > 0 ? MONITOR_ONLY_CHECK_INTERVAL_SECONDS : SOFTWARE_SERVICE_ONLY_CHECK_INTERVAL_SECONDS),
      watches: [...monitorWatches, ...derivedWatches],
    },
  };
}

/**
 * Discriminated so a device the policy side cannot find is never read as
 * "no policy applies" — the latter now sends the agent an explicit clear
 * (#2949), the former must omit the update (#5677).
 */
type PolicyCheckIntervalResult =
  | { kind: 'device_missing' }
  | { kind: 'no_policy' }
  | { kind: 'resolved'; settings: { check_interval_seconds: number } };

/** #8142: check-interval's own rules (raw partner; SQL role/OS, then matchesRoleOsFilter). */
const CHECK_INTERVAL_APPLICABILITY: ApplicabilityRule = { ownership: 'orgOrPartner', partnerTarget: 'partner', roleOs: 'sql' };

type CheckIntervalAssignment = { policyId: string; parentPolicyId: string | null; level: string; assignmentPriority: number };

/**
 * Field-level interval inheritance (unchanged): read the RAW `monitors` links of
 * each assigned policy and its immediate parent, in the caller's context.
 */
async function checkIntervalFromAssignments(assignments: CheckIntervalAssignment[]): Promise<PolicyCheckIntervalResult> {
  if (assignments.length === 0) return { kind: 'no_policy' };
  const policyIds = [...new Set(assignments.flatMap((r) =>
    r.parentPolicyId ? [r.policyId, r.parentPolicyId] : [r.policyId]
  ))];
  const settingsRows = await db
    .select({
      policyId: configPolicyFeatureLinks.configPolicyId,
      checkIntervalSeconds: configPolicyMonitoringSettings.checkIntervalSeconds,
    })
    .from(configPolicyFeatureLinks)
    .innerJoin(configPolicyMonitoringSettings, eq(configPolicyMonitoringSettings.featureLinkId, configPolicyFeatureLinks.id))
    .where(and(
      inArray(configPolicyFeatureLinks.configPolicyId, policyIds),
      eq(configPolicyFeatureLinks.featureType, 'monitors'),
    ));
  const intervals = new Map(settingsRows.map((r) => [r.policyId, r.checkIntervalSeconds]));
  const eligibleRows = assignments.flatMap((r) => {
    const checkIntervalSeconds = intervals.get(r.policyId)
      ?? (r.parentPolicyId ? intervals.get(r.parentPolicyId) : undefined);
    return checkIntervalSeconds === undefined ? [] : [{ ...r, checkIntervalSeconds }];
  });
  if (eligibleRows.length === 0) return { kind: 'no_policy' };
  eligibleRows.sort(compareLevelThenPriority);
  const winner = eligibleRows[0];
  if (!winner) return { kind: 'no_policy' };
  return { kind: 'resolved', settings: { check_interval_seconds: winner.checkIntervalSeconds } };
}

async function resolvePolicyCheckInterval(deviceId: string, opts?: DevicePolicySetOpts): Promise<PolicyCheckIntervalResult> {
  const passed = hierarchyFor(deviceId, opts);
  const set = policySetFor(deviceId, opts);
  if (set) {
    if (!set.hierarchy.org) return { kind: 'device_missing' };
    const applicable = applicableCandidates(set, CHECK_INTERVAL_APPLICABILITY)
      .filter((c) => matchesRoleOsFilter(c, set.hierarchy));
    // #8142 — exact, statement-free "no interval": the effective view carries a
    // `monitors` row for policy P iff P or P's parent has a raw `monitors` link,
    // and the raw read below can only return rows for such links.
    if (!applicable.some((c) => c.links.monitors)) return { kind: 'no_policy' };
    return checkIntervalFromAssignments(applicable.map((c) => ({
      policyId: c.policyId, parentPolicyId: c.parentPolicyId, level: c.level, assignmentPriority: c.priority,
    })));
  }
  // 1. Load device
  const [device] = passed
    ? [{ orgId: passed.orgId, siteId: passed.siteId, deviceRole: passed.deviceRole, osType: passed.osType }]
    : await db
      .select({
        orgId: devices.orgId,
        siteId: devices.siteId,
        deviceRole: devices.deviceRole,
        osType: devices.osType,
      })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);

  if (!device) return { kind: 'device_missing' };

  // 2. Load org (for partnerId)
  const [org] = passed
    ? (passed.org ? [{ partnerId: passed.org.partnerId }] : [])
    : await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, device.orgId))
      .limit(1);
  // An org miss (deleted mid-race) would drop the partner-level target and
  // the partner-wide ownership branch below, so a device whose only policy
  // is partner-wide would resolve as `no_policy` and be sent the #2949 clear.
  // The hierarchy is unknown this cycle — same answer as a device miss.
  if (!org) return { kind: 'device_missing' };

  // 3. Load device group memberships
  const groupIds = passed
    ? [...passed.groupIds]
    : await storedGroupIdsForDevice(deviceId);

  // 4. Build target match conditions
  const targetConditions = [
    and(eq(configPolicyAssignments.level, 'device'), eq(configPolicyAssignments.targetId, deviceId)),
    and(eq(configPolicyAssignments.level, 'site'), eq(configPolicyAssignments.targetId, device.siteId)),
    and(eq(configPolicyAssignments.level, 'organization'), eq(configPolicyAssignments.targetId, device.orgId)),
  ];
  if (groupIds.length > 0) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'device_group'), inArray(configPolicyAssignments.targetId, groupIds))!
    );
  }
  if (org?.partnerId) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'partner'), eq(configPolicyAssignments.targetId, org.partnerId))!
    );
  }

  // #4673 W03: read in the CALLER'S OWN context. The partner-wide SELECT
  // branch on the feature-link table and the settings table, plus the
  // agent's breeze.current_partner_id GUC, grant this read without a system
  // escape or a second pooled connection. Keep it pinned to this hierarchy.
  // 5. Load eligible assignments independently of attachment inheritance.
  const rows = await db
    .select({
      policyId: configurationPolicies.id,
      parentPolicyId: configurationPolicies.parentPolicyId,
      level: configPolicyAssignments.level,
      assignmentPriority: configPolicyAssignments.priority,
      roleFilter: configPolicyAssignments.roleFilter,
      osFilter: configPolicyAssignments.osFilter,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
    .where(and(
      eq(configurationPolicies.status, 'active'),
      policyOwnershipCondition({ orgId: device.orgId, partnerId: org?.partnerId ?? null }),
      or(...targetConditions),
      ...buildRoleOsFilterConditions({ deviceRole: device.deviceRole, osType: device.osType }),
    ))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id));

  const assignments = rows.filter((r) =>
    matchesRoleOsFilter(r, { deviceRole: device.deviceRole, osType: device.osType })
  );
  return checkIntervalFromAssignments(assignments);
}

const MONITORING_CACHE_TTL_SECONDS = 120; // 2 minutes

/**
 * #8287: the device's CURRENT watch set for DISPLAY filtering from a user
 * request (summary, status, tab-counts). Same resolver the agent heartbeat
 * uses, but:
 *  - runs in the CALLER'S OWN DB context — no system escalation (#2417) and no
 *    second pooled connection under the request transaction (#1105). Partner-
 *    wide policies/monitors are legible because their tables carry the
 *    SELECT-only `org_id IS NULL AND partner_id = breeze_current_partner_id()`
 *    branch, fed by `currentPartnerId` from `buildDbAccessContext`;
 *  - never writes `monitoring:settings:device:*` (only reads it), so a
 *    user-scoped answer can never poison the cache the agent heartbeat reads;
 *    and reads it only for `orgId`, the device's org as the caller loaded it,
 *    so an entry from before an org move is never shown (#8257).
 *
 * Returns null — "unknown, do not filter" — when:
 *  - the device vanished mid-resolution;
 *  - there is no ambient context, or a non-system context has no
 *    `currentPartnerId` (e.g. organization-scope SSO sessions mint
 *    `partnerId: null`). There, partner-wide rows are invisible and the
 *    resolver would answer a TRUNCATED set (often `watches: []`), which would
 *    hide live alerts. Failing open shows possibly-stale rows instead.
 */
export async function resolveMonitoringConfigForDisplay(deviceId: string, orgId: string): Promise<MonitoringConfigUpdate | null> {
  const cached = await readDevicePolicyCache('monitoring', deviceId, orgId, parseCachedMonitoringConfig);
  if (cached) return cached;
  const ctx = getCurrentDbAccessContext();
  if (!ctx || (ctx.scope !== 'system' && !ctx.currentPartnerId)) return null;
  // Savepoint: a SQL error here is caught upstream (fail open), but on the bare
  // request transaction it would abort/poison the caller's commit (25P02).
  const resolution = await withDbTransaction(() => resolveDeviceMonitoringSettings(deviceId));
  return resolution.kind === 'unresolved' ? null : resolution.settings;
}

export async function buildMonitoringConfigUpdate(deviceId: string, opts?: DevicePolicyCacheOpts): Promise<MonitoringConfigUpdate | null> {
  const cacheOrgId = devicePolicyCacheOrg(deviceId, opts);

  // Try cache first (bound to the device's org, #8257)
  const cached = await readDevicePolicyCache('monitoring', deviceId, cacheOrgId, parseCachedMonitoringConfig);
  if (cached) return cached;

  const resolution = await resolveDeviceMonitoringSettings(deviceId, opts);

  // `unresolved` → null: heartbeat.ts omits monitoring_settings this cycle.
  if (resolution.kind === 'unresolved') return null;

  // Only a `resolved` result is cached. `none_applies` is not, so a policy
  // assigned to a device that had none activates on the very next heartbeat
  // instead of waiting out the TTL (the same reason null was never cached).
  // #8142: a device with no monitors link now answers none_applies with zero statements from the beat's policy set, so this stays uncached (see the W03 plan's decision).
  if (resolution.kind === 'resolved') {
    await writeDevicePolicyCache('monitoring', deviceId, cacheOrgId, resolution.settings, MONITORING_CACHE_TTL_SECONDS);
  }

  return resolution.settings;
}

// ============================================
// Enrollment / Auth
// ============================================

export function generateAgentId(): string {
  return randomBytes(32).toString('hex');
}

export function generateApiKey(): string {
  return `brz_${randomBytes(32).toString('hex')}`;
}

// ============================================
// mTLS
// ============================================

// Per-process dedup for the malformed-maintenance-window warning. The read
// below runs on the heartbeat hot path; without this, a single misconfigured
// org would emit one warn per device per heartbeat. Cleared by tests.
const warnedMalformedWindowOrgs = new Set<string>();

// Same rationale for the "pinned build missing for platform/arch" fail-closed
// path (issue #2124): a persistent misconfig would otherwise fire per device per
// heartbeat. Deduped per (component, platform, arch, version) so Sentry sees the
// freeze ONCE per process rather than a flood. Cleared by tests.
const warnedMissingPinBuilds = new Set<string>();

/** Test-only: reset the malformed-window + missing-pin warn dedup between cases. */
export function __resetMalformedWindowWarnCache(): void {
  warnedMalformedWindowOrgs.clear();
  warnedMissingPinBuilds.clear();
}

/** Pull the `defaults` sub-object out of a settings JSONB blob (safe for null). */
function extractSettingsDefaults(settings: unknown): Record<string, unknown> {
  const root = isObject(settings) ? settings : {};
  return isObject(root.defaults) ? root.defaults : {};
}

// The pure resolution (#9170) and its types live in services/agentUpdateConfig.ts
// so the partner settings inheritance read model can call it without this
// module's import graph. Re-exported for existing importers.
export type { AgentVersionPins, AgentUpdateConfig };

/**
 * Resolve the EFFECTIVE agent update config for an org (Org > General). The
 * update-POLICY fields (`agentUpdatePolicy`, `maintenanceWindow`) use the same
 * partner-locks precedence as the settings UI / `getEffectiveOrgSettings`: a
 * partner-set field wins and locks; the org value applies only where the partner
 * has not set it (merged independently per field).
 *
 * `agentVersionPins` deliberately uses DIFFERENT, weaker precedence —
 * INHERIT-WITH-OVERRIDE (issue #2124, per maintainer): a partner pin is an
 * inherited DEFAULT, but an org-set pin WINS for that org, per component and by
 * presence (so an org may pin 'latest' to override a partner pin back to global
 * latest). Pins are intentionally exempt from the partner lock model in v1 — this
 * is what lets a partner pilot a new version on one org without unsetting the
 * fleet-wide default. See the assertNotLocked exemption in routes/orgs.ts.
 *
 * Returns a normalized policy + raw maintenance-window string (the gating
 * decision lives in `shouldSendAgentUpgrade`) AND the normalized version pins
 * (the heartbeat turns these into concrete upgrade targets, fail-closed when a
 * pinned version has no build for the device's platform/arch). Orgs (and
 * partners) that never configured a field resolve to permissive/no-pin defaults,
 * preserving historical behaviour.
 *
 * Hot path: this runs once per device per heartbeat, so org + partner settings
 * are fetched in a single joined round trip rather than two queries. A thrown
 * error propagates to the heartbeat gate, which fails CLOSED (#2125); a missing
 * org/partner row is NOT an error — it falls back to the permissive default like
 * an unconfigured org, matching the pre-effective-settings behaviour.
 *
 * Issue #2123: before this, the gate read org-local `settings.defaults` only, so
 * a partner-locked policy (e.g. Manual) had zero runtime effect and unconfigured
 * child orgs fell back to the permissive default despite the partner lock.
 * Issue #2124 rides version pins on top of the exact same join and precedence so
 * there is one resolver, not two.
 */
export async function getOrgAgentUpdateConfig(orgId: string): Promise<AgentUpdateConfig> {
  // LEFT JOIN so a missing partner (shouldn't happen) still returns the org row
  // and falls back to org-local settings rather than dropping the whole lookup.
  const [row] = await db
    .select({ orgSettings: organizations.settings, partnerSettings: partners.settings })
    .from(organizations)
    .leftJoin(partners, eq(partners.id, organizations.partnerId))
    .where(eq(organizations.id, orgId))
    .limit(1);

  // Effective merge (partner-locks for the policy fields, inherit-with-override
  // for the version pins via the shared `resolveInheritedAgentVersionPins`, the
  // SAME function `getOrgAgentVersionPinsBatch` calls): see the pure core.
  const config = resolveAgentUpdateConfig(
    extractSettingsDefaults(row?.partnerSettings),
    extractSettingsDefaults(row?.orgSettings),
  );
  const { maintenanceWindow } = config.settings;
  // New writes are validated at save time (issue #1963), but a legacy malformed
  // value still parses to null in the gate and fails open (lifts the time
  // restriction). Surface that so the silently-lifted restriction is observable
  // rather than an invisible 24/7-updates surprise. This runs on the heartbeat
  // hot path (once per device per heartbeat), so dedupe per org for the process
  // lifetime — otherwise one misconfigured org spams the log every heartbeat.
  if (
    maintenanceWindow !== null &&
    parseMaintenanceWindow(maintenanceWindow) === null &&
    !warnedMalformedWindowOrgs.has(orgId)
  ) {
    warnedMalformedWindowOrgs.add(orgId);
    console.warn(
      `[agents/helpers] Ignoring malformed maintenance window for org ${orgId}; ` +
      `agent updates are NOT time-restricted (failing open). value=${JSON.stringify(maintenanceWindow)}`,
    );
  }
  return config;
}

/**
 * Back-compat thin wrapper: resolve only the update-policy gate settings.
 * Retained so existing callers/tests that only need the gate keep their surface;
 * the heartbeat resolves the full config (settings + pins) via
 * getOrgAgentUpdateConfig in a single round trip.
 */
export async function getOrgAgentUpdatePolicy(orgId: string): Promise<AgentUpdateSettings> {
  return (await getOrgAgentUpdateConfig(orgId)).settings;
}

/**
 * The heartbeat's read of {@link getOrgAgentUpdateConfig} (#8053): resolved in
 * its OWN short system context (an org-scoped context cannot read the parent
 * partners row, so a partner-locked policy would be invisible there), served
 * from a per-org process cache for `AGENT_ORG_SETTINGS_CACHE_TTL_MS`. Must be
 * called OUTSIDE any DB context — inside one the cache is bypassed and the read
 * joins the caller's transaction. A thrown lookup is never cached, so the
 * heartbeat's fail-closed gate re-resolves on the next beat.
 */
export async function getOrgAgentUpdateConfigCached(orgId: string): Promise<AgentUpdateConfig> {
  return orgAgentUpdateConfigCache.getOrLoad(orgId, () =>
    withSystemDbAccessContext(() => getOrgAgentUpdateConfig(orgId)),
  );
}

/** Fail-closed pin miss: withheld, logged every time, captured once per key (#2124). */
function warnMissingPinnedBuild(component: string, platform: string, architecture: string, pin: string, agentId?: string): void {
  console.warn(
    `[agents] update withheld for ${agentId ?? 'device'}: pinned ${component} version ` +
      `"${pin}" has no registered ${getBinaryEdition()}-edition build for ` +
      `${platform}/${architecture} (fail closed; a build registered under the other ` +
      `edition does not count — #4072)`,
  );
  const key = `${component}:${platform}:${architecture}:${pin}`;
  if (!warnedMissingPinBuilds.has(key)) {
    warnedMissingPinBuilds.add(key);
    captureException(
      new Error(
        `Agent update withheld (#2124): pinned ${component} version "${pin}" has no ` +
          `registered ${getBinaryEdition()}-edition build for ${platform}/${architecture}; ` +
          `fleet freeze until a build is published under this edition or the pin is corrected.`,
      ),
    );
  }
}

/**
 * Resolve the candidate upgrade-target version for a component on a device's
 * platform/arch, honoring an effective version pin (issue #2124).
 *
 *  - `pin === null` → the globally promoted latest build (`is_latest = true`),
 *    or `null` if none is registered. This is byte-for-byte the pre-#2124
 *    behaviour, so unpinned tenants are unaffected.
 *  - `pin === '<version>'` → that EXACT version, but only if a build is
 *    registered for (component, platform, arch). If not, returns `null` and
 *    logs — a pin whose build is missing for this platform/arch **fails closed**
 *    (withholds the upgrade) rather than silently falling back to latest, which
 *    would defeat the holdback/rollback intent of the pin.
 *
 * Returns only the candidate version string. The caller keeps the existing
 * decision to actually send it (dev-build guard, update-policy gate, version
 * comparison) so heartbeat semantics are otherwise unchanged. `agentVersions`
 * is a global (non-tenant) table, so this is safe to call in any DB context.
 */
export async function resolvePinnedUpgradeTarget(args: {
  component: string;
  platform: string;
  architecture: string;
  pin: string | null;
  agentId?: string;
  /**
   * #12169: the device's OS, judged against the target row's
   * min_os_version. Required so every offer path is gated (tsc finds them).
   */
  deviceOs: DeviceOsFacts;
  /** Called when the minimum-OS gate holds the target (the resolver returns null). */
  onOsHold?: (hold: UpgradeOsHold) => void;
}): Promise<string | null> {
  const { component, platform, architecture, pin, agentId, deviceOs, onOsHold } = args;

  if (pin === null) {
    // LOCKSTEP (#3499): this promoted-row query is duplicated by
    // services/promotedAgentVersion.ts (which resolves the BYTES the download
    // route serves) and by GET /agent-versions/latest (which serves the
    // CHECKSUM). All three must use the same predicates and the same
    // created_at tiebreak — if the version offered here is not the version
    // whose bytes get served, agents are told to upgrade to something that
    // fails checksum verification on arrival.
    const [latest] = await db
      .select({ version: agentVersions.version, minOsVersion: agentVersions.minOsVersion })
      .from(agentVersions)
      .where(
        and(
          eq(agentVersions.platform, platform),
          eq(agentVersions.architecture, architecture),
          eq(agentVersions.component, component),
          eq(agentVersions.isLatest, true),
          // Each server only serves its own build edition (#4072) — same
          // scoping as the download/register/promote paths. Without this, a
          // row registered for the OTHER edition could be resolved and
          // offered, and the agent would hard-refuse it after download.
          eq(agentVersions.edition, getBinaryEdition()),
        ),
      )
      .orderBy(desc(agentVersions.createdAt)) // newest first if multiple isLatest rows exist
      .limit(1);
    return gatedTargetOrNull(
      component, platform, architecture, latest?.version ?? null, latest?.minOsVersion ?? null, deviceOs, onOsHold,
    );
  }

  const [pinned] = await db
    .select({ version: agentVersions.version, minOsVersion: agentVersions.minOsVersion })
    .from(agentVersions)
    .where(
      and(
        eq(agentVersions.platform, platform),
        eq(agentVersions.architecture, architecture),
        eq(agentVersions.component, component),
        eq(agentVersions.version, pin),
        // Edition-scoped like the latest-promoted lookup above (#4072).
        eq(agentVersions.edition, getBinaryEdition()),
      ),
    )
    .limit(1);

  if (!pinned) {
    // Fail-closed, but loudly: an operator pinned a version with no build for
    // this platform/arch (typo, or a build that was never published). Withhold
    // the upgrade AND surface it. Per-heartbeat stdout alone is not enough — this
    // is the same class of invisible, fleet-wide freeze the #2125 gate catch
    // routes to Sentry, so match that bar. Deduped per (component/platform/arch/
    // version) so a persistent misconfig captures ONCE per process, not per beat.
    warnMissingPinnedBuild(component, platform, architecture, pin, agentId);
    return null;
  }
  return gatedTargetOrNull(component, platform, architecture, pinned.version, pinned.minOsVersion, deviceOs, onOsHold);
}

/**
 * A target the minimum-OS gate held (#12169): the device's OS is below the
 * release's floor (`os_below_minimum`), or cannot be read while the release
 * has one (`os_version_unknown`). The device stays on its installed version.
 */
export interface UpgradeOsHold {
  component: string;
  blockedVersion: string;
  reason: OsFloorHoldReason;
  requiredOs: string;
  reportedOs: string | null;
}

/**
 * The servability check (#7516), then the minimum-OS gate (#12169). Pins get
 * no exception: a pinned version above the device's OS floor is held too.
 */
async function gatedTargetOrNull(
  component: string,
  platform: string,
  architecture: string,
  version: string | null,
  minOs: string | null,
  deviceOs: DeviceOsFacts,
  onOsHold: ((hold: UpgradeOsHold) => void) | undefined,
): Promise<string | null> {
  const servable = await servableTargetOrNull(component, platform, architecture, version);
  if (servable === null) return null;
  const decision = evaluateOsFloor(deviceOs, minOs);
  if (decision.kind === 'allow') return servable;
  noteOsFloorHold(deviceOs, decision);
  onOsHold?.({
    component,
    blockedVersion: servable,
    reason: decision.reason,
    requiredOs: decision.requiredOs,
    reportedOs: decision.reportedOs,
  });
  return null;
}

/**
 * #7516 — the last step of every offer resolution: a target whose bytes this
 * server cannot serve (BINARY_SOURCE=local holding a different build) becomes
 * null, i.e. no offer. Withholding at offer time, not refusing at download
 * time: a 409 from the download would still have every device re-try it each
 * heartbeat, while no offer costs nothing and self-heals the moment the
 * promoted target and the local build agree.
 */
async function servableTargetOrNull(
  component: string,
  platform: string,
  architecture: string,
  version: string | null,
): Promise<string | null> {
  if (version === null) return null;
  return (await isUpgradeTargetServable({ component, platform, architecture, version })) ? version : null;
}

export interface PinnedUpgradeRequest {
  component: string;
  pin: string | null;
}

/**
 * `resolvePinnedUpgradeTarget` for several components of ONE device in one
 * statement (#8053 W1a-1: the heartbeat's agent, helper and watchdog offers).
 *
 * LOCKSTEP (#3499): the same predicates as the single resolver and as
 * services/promotedAgentVersion.ts — platform, architecture, component,
 * edition, and is_latest (or the exact pinned version) — and the same
 * `created_at DESC` tiebreak: the first matching row in that order is what
 * `LIMIT 1` would have returned. Not cached: the offered version must be the
 * one whose bytes are served. Parity with three single calls is pinned by
 * agentVersionsBatchParity.integration.test.ts.
 */
export async function resolvePinnedUpgradeTargets(args: {
  platform: string;
  architecture: string;
  requests: readonly PinnedUpgradeRequest[];
  agentId?: string;
  /** #12169 — see resolvePinnedUpgradeTarget. */
  deviceOs: DeviceOsFacts;
  onOsHold?: (hold: UpgradeOsHold) => void;
}): Promise<Map<string, string | null>> {
  const { platform, architecture, requests, agentId, deviceOs, onOsHold } = args;
  const result = new Map<string, string | null>();
  if (requests.length === 0) return result;

  const components = [...new Set(requests.map((r) => r.component))];
  const pinned = requests.filter((r): r is PinnedUpgradeRequest & { pin: string } => r.pin !== null);
  const rows = await db
    .select({
      component: agentVersions.component,
      version: agentVersions.version,
      isLatest: agentVersions.isLatest,
      minOsVersion: agentVersions.minOsVersion,
    })
    .from(agentVersions)
    .where(
      and(
        eq(agentVersions.platform, platform),
        eq(agentVersions.architecture, architecture),
        inArray(agentVersions.component, components),
        eq(agentVersions.edition, getBinaryEdition()),
        or(
          eq(agentVersions.isLatest, true),
          ...pinned.map((r) => and(eq(agentVersions.component, r.component), eq(agentVersions.version, r.pin))),
        ),
      ),
    )
    .orderBy(desc(agentVersions.createdAt));

  for (const request of requests) {
    if (request.pin === null) {
      const latest = rows.find((r) => r.component === request.component && r.isLatest) ?? null;
      result.set(
        request.component,
        await gatedTargetOrNull(
          request.component, platform, architecture, latest?.version ?? null, latest?.minOsVersion ?? null, deviceOs, onOsHold,
        ),
      );
      continue;
    }
    const hit = rows.find((r) => r.component === request.component && r.version === request.pin);
    if (hit) {
      result.set(
        request.component,
        await gatedTargetOrNull(request.component, platform, architecture, hit.version, hit.minOsVersion, deviceOs, onOsHold),
      );
      continue;
    }
    warnMissingPinnedBuild(request.component, platform, architecture, request.pin, agentId);
    result.set(request.component, null);
  }
  return result;
}

export async function getOrgMtlsSettings(orgId: string): Promise<{ certLifetimeDays: number; expiredCertPolicy: 'auto_reissue' | 'quarantine' }> {
  const [org] = await db
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  const settings = isObject(org?.settings) ? org.settings : {};
  const mtls = isObject(settings.mtls) ? settings.mtls : {};
  const certLifetimeDays = typeof mtls.certLifetimeDays === 'number' && mtls.certLifetimeDays >= 1 && mtls.certLifetimeDays <= 365
    ? Math.round(mtls.certLifetimeDays)
    : 90;
  const expiredCertPolicy = mtls.expiredCertPolicy === 'quarantine' ? 'quarantine' : 'auto_reissue';
  return { certLifetimeDays, expiredCertPolicy };
}

/**
 * Issues a Cloudflare mTLS client certificate for a device and records it as
 * the device's active certificate — enrollment, admin provisioning and
 * quarantine approve. Returns null, leaving the device on bearer-only auth,
 * when mTLS isn't configured, issuance fails, or the certificate can't be
 * recorded.
 *
 * Runs in the CALLER's DB context: enrollment's open system transaction, or
 * the admin's request context for provisioning and approve.
 */
export async function issueMtlsCertForDevice(
  deviceId: string,
  orgId: string,
  options: {
    /**
     * Bounds the org policy's lifetime (days in, days out). A pool enrollment
     * passes `parkedCertificateLifetimeDays` (#8318 spec §10.4); every other
     * caller issues the policy lifetime unchanged.
     */
    lifetimeDays?: (policyDays: number) => number;
  } = {},
): Promise<{
  certificate: string;
  privateKey: string;
  expiresAt: string;
  serialNumber: string;
} | null> {
  const cfService = CloudflareMtlsService.fromEnv();
  if (!cfService) return null;

  let cert;
  try {
    const mtlsSettings = await getOrgMtlsSettings(orgId);
    const validityDays = options.lifetimeDays
      ? options.lifetimeDays(mtlsSettings.certLifetimeDays)
      : mtlsSettings.certLifetimeDays;
    cert = await cfService.issueCertificate(validityDays);
  } catch (err) {
    // I9: issueCertificate throws a typed, body-free CloudflareMtlsError now;
    // log the bounded name rather than the whole error object.
    console.error(
      '[agents] mTLS cert issuance failed, falling back to bearer-only auth:',
      err instanceof Error ? err.name : 'unknown',
    );
    return null;
  }

  let parsedCert;
  try {
    parsedCert = parseIssuedLeafCertificate(cert.certificate);
  } catch (err) {
    // No history row is possible without the parsed serial and fingerprint,
    // so this orphan can only be revoked inline (best effort), once the
    // caller's transaction has settled — never while it is held open.
    console.error(
      '[agents] mTLS issued certificate could not be parsed, revoking it:',
      err instanceof Error ? err.name : 'unknown',
    );
    console.error('[agents] ORPHAN_PROVIDER_CERT (cert-parse-failure, no durable row possible):', deviceId);
    revokeInlineAfterContextExit(deviceId, cert, cfService);
    return null;
  }

  // #7431 / #7432: record the certificate as the device's ACTIVE history row,
  // superseding the previous one, together with the legacy columns. One that
  // can't be recorded is revoked instead; never hand it to the agent.
  const recorded = await recordIssuedCertificateForDevice({ orgId, deviceId, cert, parsedCert, cfService });
  if (!recorded) {
    return null;
  }

  return {
    certificate: cert.certificate,
    privateKey: cert.privateKey,
    expiresAt: cert.expiresOn,
    serialNumber: cert.serialNumber,
  };
}

// Helper Settings (policy-driven) — canonical home is services/helperSettings.ts
// (shared with helperAuth and /helper/config); re-exported here for existing callers.
export { buildHelperConfigUpdate, getOrgHelperSettings, readCachedHelperSettings, resolveDeviceHelperSettings, type HelperSettings } from '../../services/helperSettings';

// ============================================
// PAM Settings (policy-driven)
// ============================================

/**
 * Org-level fallback when no 'pam' config-policy feature link resolves for the
 * device. Orgs that had deliberately configured PAM before the opt-in switch
 * carry an explicit uac_interception_enabled=true on their pam_org_config row
 * (grandfathered by migration 2026-07-01); everyone else falls to PAM_DEFAULTS
 * (opt-in: off). An explicit config-policy feature link always wins over this.
 */
export async function resolveOrgPamFallback(orgId: string): Promise<PamSettings> {
  const [cfg] = await db
    .select({ enabled: pamOrgConfig.uacInterceptionEnabled })
    .from(pamOrgConfig)
    .where(eq(pamOrgConfig.orgId, orgId))
    .limit(1);
  if (cfg && typeof cfg.enabled === 'boolean') {
    return { uacInterceptionEnabled: cfg.enabled };
  }
  return PAM_DEFAULTS;
}

export interface PamConfigUpdateOptions extends DevicePolicyCacheOpts {
  /** Source of the org grandfather flag; defaults to resolveOrgPamFallback. */
  loadOrgPamFallback?: (orgId: string) => Promise<PamSettings>;
  /**
   * #8616: resolve without writing the per-device Redis entry. The heartbeat
   * sets it when its own hierarchy load failed: the resolver then reads
   * without the beat's hierarchy and may return defaults for a device it
   * cannot see, which must not be served to later beats as a decision.
   */
  skipCacheWrite?: boolean;
}

/** Level DESC, then assignment priority ASC. */
function compareLevelThenPriority(a: { level: string; assignmentPriority: number }, b: { level: string; assignmentPriority: number }): number {
  const levelDiff = (LEVEL_PRIORITY[b.level] ?? 0) - (LEVEL_PRIORITY[a.level] ?? 0);
  if (levelDiff !== 0) return levelDiff;
  return a.assignmentPriority - b.assignmentPriority;
}

/** The winning PAM policy's settings, or null when no policy decides (the caller applies the org fallback). */
function pamSettingsFromRows(rows: ReadonlyArray<{ level: string; assignmentPriority: number; inlineSettings: unknown }>): PamSettings | null {
  if (rows.length === 0) return null;
  const winner = [...rows].sort(compareLevelThenPriority)[0];
  if (!winner?.inlineSettings) return null;
  return parsePamSettings(winner.inlineSettings);
}

async function resolveDevicePamSettings(deviceId: string, opts?: PamConfigUpdateOptions): Promise<PamSettings> {
  const passed = hierarchyFor(deviceId, opts);
  const set = policySetFor(deviceId, opts);
  if (set) {
    const orgFallbackFromSet = opts?.loadOrgPamFallback ?? resolveOrgPamFallback;
    return pamSettingsFromRows((await executionCandidatesWithLink(set, 'pam', PAM_APPLICABILITY)).map(({ candidate, link }) => ({
      level: candidate.level, assignmentPriority: candidate.priority, inlineSettings: link.inlineSettings,
    }))) ?? orgFallbackFromSet(set.hierarchy.orgId);
  }
  // 1. Load device
  const [device] = passed
    ? [{ orgId: passed.orgId, siteId: passed.siteId, deviceRole: passed.deviceRole, osType: passed.osType }]
    : await db
      .select({ orgId: devices.orgId, siteId: devices.siteId, deviceRole: devices.deviceRole, osType: devices.osType })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);

  if (!device) return PAM_DEFAULTS;
  const orgFallback = opts?.loadOrgPamFallback ?? resolveOrgPamFallback;

  // 2. Load org (for partnerId)
  const [org] = passed
    ? (passed.org ? [{ partnerId: passed.org.partnerId }] : [])
    : await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, device.orgId))
      .limit(1);

  // 3. Candidate groups: stored and admitted. A group's row applies only where
  // the device executes in the group (execution-gated, kept below).
  const groupIds = await candidateGroupIdsForDevice(deviceId, passed);

  // 4. Build target match conditions
  const targetConditions = [
    and(eq(configPolicyAssignments.level, 'device'), eq(configPolicyAssignments.targetId, deviceId)),
    and(eq(configPolicyAssignments.level, 'site'), eq(configPolicyAssignments.targetId, device.siteId)),
    and(eq(configPolicyAssignments.level, 'organization'), eq(configPolicyAssignments.targetId, device.orgId)),
  ];
  if (groupIds.length > 0) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'device_group'), inArray(configPolicyAssignments.targetId, groupIds))!
    );
  }
  if (org?.partnerId) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'partner'), eq(configPolicyAssignments.targetId, org.partnerId))!
    );
  }

  // 5. Single query: assignments → active policies → pam feature link (pure JSONB)
  const rows = await db
    .select({
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      assignmentPriority: configPolicyAssignments.priority,
      inlineSettings: configPolicyEffectiveFeatureLinks.inlineSettings,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
    .innerJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, 'pam'),
    ))
    .where(and(
      eq(configurationPolicies.status, 'active'),
      policyOwnershipCondition({ orgId: device.orgId, partnerId: org?.partnerId ?? null }),
      or(...targetConditions),
      ...buildRoleOsFilterConditions({ deviceRole: device.deviceRole, osType: device.osType }),
    ))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id));

  return pamSettingsFromRows(await keepExecutionGroupAssignments(deviceId, rows)) ?? orgFallback(device.orgId);
}

const PAM_CACHE_TTL_SECONDS = 120;

/** A cached PAM entry (services/devicePolicyCache) is served only in the resolved shape. */
const cachedPamSettingsSchema = z.object({ uacInterceptionEnabled: z.boolean() });
function parseCachedPamSettings(settings: unknown): PamSettings {
  return cachedPamSettingsSchema.parse(settings);
}

/**
 * Build PAM config update payload for heartbeat response.
 * Resolves pam policy settings via the config policy hierarchy, then the
 * org-level grandfather flag, then PAM_DEFAULTS (uacInterceptionEnabled: false).
 * Cached per-device in Redis for 120s, bound to the device's org (#8257) —
 * policy changes propagate within ~2min + heartbeat interval.
 */
export async function buildPamConfigUpdate(deviceId: string, opts?: PamConfigUpdateOptions): Promise<PamSettings> {
  const cacheOrgId = devicePolicyCacheOrg(deviceId, opts);

  const cached = await readDevicePolicyCache('pam', deviceId, cacheOrgId, parseCachedPamSettings);
  if (cached) return cached;

  const settings = await resolveDevicePamSettings(deviceId, opts);
  if (!opts?.skipCacheWrite) {
    await writeDevicePolicyCache('pam', deviceId, cacheOrgId, settings, PAM_CACHE_TTL_SECONDS);
  }
  return settings;
}

// ============================================
// Patch Source Enforcement Config (#1872)
// ============================================

export interface PatchSourceSettings {
  /**
   * When true the Windows agent suppresses the native Windows Update
   * automatic-install channel (NoAutoUpdate=1) so updates flow only through
   * Breeze's approval rings. False explicitly tells the agent to revert any
   * enforcement Breeze previously applied (a pre-existing admin GPO is left
   * untouched, agent-side). Breeze's own WUA-driven install path is unaffected.
   */
  exclusiveWindowsUpdate: boolean;
}

/**
 * Resolves the patch feature link for the device and surfaces the
 * sole-source-enforcement flag for the heartbeat config push. A device with no
 * patch policy assigned resolves to `false`, which the agent treats as "revert
 * any prior Breeze enforcement" — so removing the policy cleanly reverts the
 * endpoint. The caller (heartbeat) omits the block entirely on a resolver error
 * so a transient failure never triggers an unintended revert.
 *
 * #8053 W1a-1: reads only WHICH patch link won. The details variant also
 * resolves the device timezone (a device/org/site join plus a partner-axis
 * `partners` read) that this flag never used.
 */
export async function buildPatchSourceConfigUpdate(deviceId: string, opts?: DevicePolicySetOpts): Promise<PatchSourceSettings> {
  hierarchyFor(deviceId, opts);
  const set = policySetFor(deviceId, opts);
  if (set) return { exclusiveWindowsUpdate: patchExclusiveWindowsUpdateFromPolicySet(set) };
  const patch = await resolvePatchConfigPolicyForDevice(deviceId, opts);
  return { exclusiveWindowsUpdate: patch?.settings.exclusiveWindowsUpdate ?? false };
}

// ============================================
// HP CMSL Warranty Collection Config (#5511 W02)
// ============================================

export interface WarrantySettings {
  /**
   * The device's per-device HP CMSL opt-in: the nearest warranty link has
   * hpCmsl enabled with consent to the current EULA. It is an input to the
   * mode, not the mode: the heartbeat combines it with the vendor canary stage
   * for the agent's partner (services/hpWarrantyGate.ts), and without it the
   * device is `off`. False — unassigning the policy, or a nearer policy
   * replacing the link without an hpCmsl block — cleanly revokes.
   */
  hpCmslOptedIn: boolean;
}

/**
 * Resolves the warranty feature link for the device and surfaces the HP CMSL
 * opt-in for the heartbeat config push. A device with no warranty policy
 * assigned resolves to `false`, which the heartbeat sends as mode `off`. The
 * caller (heartbeat) omits the block entirely on a resolver error so a
 * transient failure never revokes fleet-wide — which is why this function
 * deliberately does NOT catch.
 *
 * `warrantyHpCmslCollectionEffective` additionally requires an acceptance
 * recorded against the CURRENT HP_CMSL_EULA_ID: an enabled block with no
 * consent, or one naming superseded terms, delivers `false` (contract D2/D3).
 * Collection never runs on an acceptance we cannot point at.
 */
export async function buildWarrantyConfigUpdate(deviceId: string, opts?: DevicePolicySetOpts): Promise<WarrantySettings> {
  const inlineSettings = await resolveEffectiveWarrantyInlineSettings(deviceId, opts);
  return { hpCmslOptedIn: warrantyHpCmslCollectionEffective(inlineSettings) };
}

// ============================================
// Wake-on-LAN readiness collection config (#10838 W02)
// ============================================

export interface WakeOnLanConfigUpdate {
  enabled: boolean;
  configureSettings: false;
  firmwareWrites: string[];
  /** Vendors the agent may READ (observe-first amendment §1); never a write grant. */
  observeVendors: string[];
}

/**
 * The wake_on_lan vendors whose canary stage is `observe` or `act` for this
 * partner, sorted. An env and code-table lookup only (services/vendorCanary.ts),
 * so the heartbeat's query budget does not change. Empty for every partner
 * while BREEZE_VENDOR_CANARY_PARTNER_IDS is unset, and for a pair named in
 * BREEZE_VENDOR_CANARY_DISABLED. Dell is not in the table: it follows the
 * plan's own write path (W04, W06).
 */
export function wakeObserveVendors(partnerId: string | null | undefined): string[] {
  return Object.keys(VENDOR_STAGES.wake_on_lan)
    .filter((vendor) => vendorStage('wake_on_lan', vendor, partnerId) !== 'off')
    .sort();
}

/**
 * `enabled` = a wake_on_lan link resolves for the device, which tells the
 * agent to collect and upload its read-only readiness snapshot. Writes are off
 * until W06, so configureSettings is always false and firmwareWrites is empty.
 * `observeVendors` is always sent (`[]` when off) so a revoked vendor reaches
 * the agent on the next heartbeat; it is empty without a link, because observe
 * runs only on a device a wake_on_lan policy opted in.
 * Deliberately does NOT catch: the heartbeat omits the block on a resolver
 * error so a transient failure never stops collection.
 */
export async function buildWakeOnLanConfigUpdate(
  deviceId: string,
  opts?: DevicePolicySetOpts,
  partnerId?: string | null,
): Promise<WakeOnLanConfigUpdate> {
  const settings = await resolveWakeOnLanSettingsForDevice(deviceId, opts);
  const enabled = settings !== null;
  return {
    enabled,
    configureSettings: false,
    firmwareWrites: [],
    observeVendors: enabled ? wakeObserveVendors(partnerId) : [],
  };
}

// ============================================
// OneDrive Helper Config
// ============================================

export interface OnedriveConfigUpdate {
  base: {
    silentAccountConfig: boolean;
    filesOnDemand: boolean;
    kfmSilentOptIn: boolean;
    kfmFolders: string[];
    kfmBlockOptOut: boolean;
    tenantAssociationId: string | null;
    restartOnChange: boolean;
  };
  libraries: Array<{
    libraryId: string;
    displayName: string;
    siteUrl: string | null;
    targetingMode: string;
    groupId: string | null;
    groupName: string | null;
    hiveScope: string;
    allowedUpns: string[];
  }>;
}

/** #8142: OneDrive's own rules — ORG-ONLY ownership (ORG_SCOPED_ONLY_FEATURE_TYPES), raw partner target, the assignment's role and OS filters. */
const ONEDRIVE_APPLICABILITY: ApplicabilityRule = { ownership: 'orgOnly', partnerTarget: 'partner', roleOs: 'sql' };

type OnedriveLibraryRow = typeof configPolicyOnedriveLibraries.$inferSelect;
type OnedriveWinnerRow = {
  level: string; assignmentPriority: number; settingsId: string;
  silentAccountConfig: boolean; filesOnDemand: boolean; kfmSilentOptIn: boolean; kfmFolders: unknown;
  kfmBlockOptOut: boolean; tenantAssociationId: string | null; restartOnChange: boolean;
};

export interface OnedriveUpnLookup {
  readonly upn: string;
  /** The membership-cache result captured in the DB phase; null = a miss the Graph phase resolves. */
  readonly cached: GroupMembershipResult | null;
}

/**
 * Everything the OneDrive build needs from the database (#8142). Built inside
 * the heartbeat's policy context; `finishOnedriveHelperConfig` turns it into the
 * wire payload AFTER that context commits, with no DB access (#1105: no pooled
 * connection is ever held across a Graph call).
 */
export interface OnedriveConfigPlan {
  readonly deviceId: string;
  readonly orgId: string;
  readonly base: Readonly<OnedriveConfigUpdate['base']>;
  readonly libs: readonly OnedriveLibraryRow[];
  /** One per deduplicated reported UPN, in report order; empty when nothing needs Graph tagging. */
  readonly upnLookups: readonly OnedriveUpnLookup[];
  /** Loaded only when some lookup missed: the org's active legacy-direct connection, or null. */
  readonly connection: LegacyDirectConnection | null;
}

function onedriveWinnerFromRows(rows: OnedriveWinnerRow[]): OnedriveWinnerRow | null {
  return [...rows].sort(compareLevelThenPriority)[0] ?? null;
}

async function selectOnedriveWinner(deviceId: string, opts?: DevicePolicySetOpts): Promise<{ orgId: string; winner: OnedriveWinnerRow } | null> {
  const passed = hierarchyFor(deviceId, opts);
  const set = policySetFor(deviceId, opts);
  if (set) {
    const winner = onedriveWinnerFromRows((await executionCandidatesWithLink(set, 'onedrive_helper', ONEDRIVE_APPLICABILITY)).flatMap(({ candidate, link }) =>
      link.onedrive
        ? [{
          level: candidate.level, assignmentPriority: candidate.priority, settingsId: link.onedrive.id,
          silentAccountConfig: link.onedrive.silentAccountConfig, filesOnDemand: link.onedrive.filesOnDemand,
          kfmSilentOptIn: link.onedrive.kfmSilentOptIn, kfmFolders: link.onedrive.kfmFolders,
          kfmBlockOptOut: link.onedrive.kfmBlockOptOut, tenantAssociationId: link.onedrive.tenantAssociationId,
          restartOnChange: link.onedrive.restartOnChange,
        }]
        : []));
    return winner ? { orgId: set.hierarchy.orgId, winner } : null;
  }
  // ---- read path: the former resolveDeviceOnedriveSettings steps 1–6, plus ORDER BY.
  const [device] = passed
    ? [{ orgId: passed.orgId, siteId: passed.siteId, deviceRole: passed.deviceRole, osType: passed.osType }]
    : await db
      .select({ orgId: devices.orgId, siteId: devices.siteId, deviceRole: devices.deviceRole, osType: devices.osType })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);
  if (!device) return null;

  const [org] = passed
    ? (passed.org ? [{ partnerId: passed.org.partnerId }] : [])
    : await db
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, device.orgId))
      .limit(1);

  // Candidate groups: stored and admitted; a group's row applies only where the
  // device executes in the group (execution-gated, kept below).
  const groupIds = await candidateGroupIdsForDevice(deviceId, passed);

  const targetConditions = [
    and(eq(configPolicyAssignments.level, 'device'), eq(configPolicyAssignments.targetId, deviceId)),
    and(eq(configPolicyAssignments.level, 'site'), eq(configPolicyAssignments.targetId, device.siteId)),
    and(eq(configPolicyAssignments.level, 'organization'), eq(configPolicyAssignments.targetId, device.orgId)),
  ];
  if (groupIds.length > 0) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'device_group'), inArray(configPolicyAssignments.targetId, groupIds))!
    );
  }
  if (org?.partnerId) {
    targetConditions.push(
      and(eq(configPolicyAssignments.level, 'partner'), eq(configPolicyAssignments.targetId, org.partnerId))!
    );
  }

  // DELIBERATELY org-only, unlike the sibling resolvers fixed for #2930.
  // `onedrive_helper` is the sole member of ORG_SCOPED_ONLY_FEATURE_TYPES
  // (packages/shared/src/constants/configFeatureTypes.ts): its settings carry
  // per-tenant M365 library mappings that a partner-wide policy has no owning
  // org to anchor to, and featureLinks.ts rejects the link with a 400 at write
  // time. A partner-owned row therefore cannot exist here — adding the
  // dual-axis predicate would be dead code that implies support we don't have.
  const rows = await db
    .select({
      level: configPolicyAssignments.level,
      targetId: configPolicyAssignments.targetId,
      assignmentPriority: configPolicyAssignments.priority,
      settingsId: configPolicyOnedriveSettings.id,
      silentAccountConfig: configPolicyOnedriveSettings.silentAccountConfig,
      filesOnDemand: configPolicyOnedriveSettings.filesOnDemand,
      kfmSilentOptIn: configPolicyOnedriveSettings.kfmSilentOptIn,
      kfmFolders: configPolicyOnedriveSettings.kfmFolders,
      kfmBlockOptOut: configPolicyOnedriveSettings.kfmBlockOptOut,
      tenantAssociationId: configPolicyOnedriveSettings.tenantAssociationId,
      restartOnChange: configPolicyOnedriveSettings.restartOnChange,
    })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, eq(configPolicyAssignments.configPolicyId, configurationPolicies.id))
    .innerJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, 'onedrive_helper'),
    ))
    .innerJoin(configPolicyOnedriveSettings, eq(configPolicyOnedriveSettings.featureLinkId, configPolicyEffectiveFeatureLinks.id))
    .where(and(
      eq(configurationPolicies.status, 'active'),
      eq(configurationPolicies.orgId, device.orgId),
      or(...targetConditions),
      ...buildRoleOsFilterConditions({ deviceRole: device.deviceRole, osType: device.osType }),
    ))
    .orderBy(asc(configPolicyAssignments.createdAt), asc(configPolicyAssignments.id));

  const winner = onedriveWinnerFromRows(await keepExecutionGroupAssignments(deviceId, rows));
  return winner ? { orgId: device.orgId, winner } : null;
}

/** DB phase (#8142). Issues only DB reads; never calls Graph. */
export async function loadOnedriveHelperConfigPlan(deviceId: string, opts?: DevicePolicySetOpts): Promise<OnedriveConfigPlan | null> {
  const selected = await selectOnedriveWinner(deviceId, opts);
  if (!selected) return null;
  const { orgId, winner } = selected;

  // 7. Load enabled libraries for the winning settings row, in sort order
  const libs = await db
    .select()
    .from(configPolicyOnedriveLibraries)
    .where(and(
      eq(configPolicyOnedriveLibraries.settingsId, winner.settingsId),
      eq(configPolicyOnedriveLibraries.enabled, true),
    ))
    .orderBy(configPolicyOnedriveLibraries.sortOrder);

  const [state] = libs.length > 0
    ? await db
      .select()
      .from(onedriveDeviceState)
      .where(eq(onedriveDeviceState.deviceId, deviceId))
      .limit(1)
    : [];

  // Phase 4: graph_group libraries are tagged with the reported UPNs whose
  // transitive Entra membership includes the rule's groupId. Fail closed:
  // no UPNs / no groupId / Graph error → no tag → the agent never mounts it.
  const graphRules = libs.filter((l) => l.targetingMode === 'graph_group' && l.groupId);
  // Guard the jsonb shape: a corrupt/non-array signedInUpns value degrades to
  // no-tagging (delivery of non-graph libraries must survive) instead of throwing.
  // zod validates ingest, so a non-array here means an out-of-band write — worth a log.
  const rawUpns = state?.signedInUpns;
  if (rawUpns != null && !Array.isArray(rawUpns)) {
    console.warn(`[agents] graph_group tagging: signed_in_upns is not an array for device ${deviceId}; treating as empty`);
  }
  const reportedUpns = (Array.isArray(rawUpns) ? rawUpns : []).filter(
    (u): u is string => typeof u === 'string' && u.length > 0
  );
  // Dedupe case-insensitively, keeping the first occurrence's casing: the agent already
  // dedupes case-insensitively via EqualFold before reporting, so which casing survives
  // here is cosmetic. This is defense-in-depth against a stale agent version or an
  // out-of-band write — each duplicate otherwise costs a Graph resolution and produces
  // duplicate allowedUpns entries on the wire.
  const seenUpns = new Set<string>();
  const upns = reportedUpns.filter((u) => {
    const key = u.toLowerCase();
    if (seenUpns.has(key)) return false;
    seenUpns.add(key);
    return true;
  });

  const tagging = graphRules.length > 0 && upns.length > 0;
  const upnLookups: OnedriveUpnLookup[] = tagging
    ? upns.map((upn) => ({ upn, cached: peekUserGroupMembershipCached(orgId, upn) }))
    : [];
  const connection = upnLookups.some((l) => l.cached === null) ? await loadLegacyDirectConnection(orgId) : null;

  return {
    deviceId,
    orgId,
    base: {
      silentAccountConfig: winner.silentAccountConfig,
      filesOnDemand: winner.filesOnDemand,
      kfmSilentOptIn: winner.kfmSilentOptIn,
      kfmFolders: (winner.kfmFolders as string[]) ?? [],
      kfmBlockOptOut: winner.kfmBlockOptOut,
      tenantAssociationId: winner.tenantAssociationId,
      restartOnChange: winner.restartOnChange,
    },
    libs,
    upnLookups,
    connection,
  };
}

/** Graph phase (#8142). No DB access: captured hits are reused, misses use the preloaded connection. */
export async function finishOnedriveHelperConfig(plan: OnedriveConfigPlan): Promise<OnedriveConfigUpdate> {
  // Group ids are GUIDs from two sources (Graph responses vs. the stored rule,
  // which future entry paths may brace/uppercase) — normalize both sides so a
  // formatting mismatch can't silently fail-close the library forever.
  const normalizeGuid = (g: string) => g.replace(/^\{|\}$/g, '').toLowerCase();
  const graphRules = plan.libs.filter((l) => l.targetingMode === 'graph_group' && l.groupId);
  const allowedByLib = new Map<string, string[]>();
  if (graphRules.length > 0 && plan.upnLookups.length > 0) {
    // Aggregate deadline: per-call timeouts bound each round-trip, but 16 UPNs
    // × (token + up to 5 membership pages) can still sum past the agent's
    // heartbeat client timeout — which would drop the WHOLE response including
    // already-claimed commands. Past the budget, remaining UPNs stay untagged
    // this cycle (fail closed) and retry next heartbeat against a warm cache.
    const taggingDeadline = Date.now() + 15_000;

    // Resolved through a small fixed-size worker pool rather than one at a
    // time: a multi-session host (RDS/VDI) reports a UPN per logged-on user,
    // and serialized round-trips sum into the 15s budget fast enough that the
    // last users go untagged — their libraries then silently don't mount. The
    // cap stays small on purpose: these calls share one org's Graph token and
    // rate limit, so widening it trades a burst of 429s for the latency win.
    const TAGGING_CONCURRENCY = 4;
    const memberships = new Array<Set<string> | null>(plan.upnLookups.length).fill(null);
    let nextIndex = 0;
    let budgetExhausted = false;

    const worker = async () => {
      for (;;) {
        const i = nextIndex++;
        if (i >= plan.upnLookups.length) return;
        if (Date.now() > taggingDeadline) {
          budgetExhausted = true;
          return;
        }
        const lookup = plan.upnLookups[i]!;
        const res = lookup.cached
          ?? await resolveUserGroupMembershipCached(plan.orgId, lookup.upn, { connection: plan.connection });
        if (res.kind !== 'ok') {
          // Deliberately no UPN in the log line — it's end-user PII; the code +
          // deviceId is enough to triage.
          console.warn(`[agents] graph_group tagging: membership lookup failed for device ${plan.deviceId}: ${res.code}`);
          continue;
        }
        memberships[i] = new Set(res.data.groupIds.map(normalizeGuid));
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(TAGGING_CONCURRENCY, plan.upnLookups.length) }, () => worker()),
    );

    if (budgetExhausted) {
      console.warn(`[agents] graph_group tagging: time budget exhausted for device ${plan.deviceId}; remaining UPNs untagged this cycle`);
    }

    // Applied in the original UPN order (not completion order) so allowedUpns
    // is deterministic for a given input regardless of how the pool interleaved.
    for (let i = 0; i < plan.upnLookups.length; i++) {
      const groupIds = memberships[i];
      if (!groupIds) continue;
      for (const rule of graphRules) {
        if (rule.groupId && groupIds.has(normalizeGuid(rule.groupId))) {
          const arr = allowedByLib.get(rule.id) ?? [];
          arr.push(plan.upnLookups[i]!.upn);
          allowedByLib.set(rule.id, arr);
        }
      }
    }
  }

  return {
    base: plan.base,
    libraries: plan.libs.map((l) => ({
      libraryId: l.libraryId,
      displayName: l.displayName,
      siteUrl: l.siteUrl,
      targetingMode: l.targetingMode,
      groupId: l.groupId,
      groupName: l.groupName,
      hiveScope: l.hiveScope,
      allowedUpns: allowedByLib.get(l.id) ?? [],
    })),
  };
}

/** Both phases back to back, for every non-heartbeat caller (unchanged contract). */
export async function buildOnedriveHelperConfigUpdate(deviceId: string, opts?: DevicePolicySetOpts): Promise<OnedriveConfigUpdate | null> {
  const plan = await loadOnedriveHelperConfigPlan(deviceId, opts);
  return plan ? finishOnedriveHelperConfig(plan) : null;
}

// The agent-reported role rule lives with the other doors that apply it.
export { PRIVILEGED_AGENT_ROLE_TARGETS, shouldAutoApplyAgentReportedDeviceRole } from '../../services/agentReportedDeviceRole';
