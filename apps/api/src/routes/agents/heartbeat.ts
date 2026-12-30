import type { HeartbeatEpisodeContext } from '../../services/networkIsolation/reconcile';
import { topologyHeartbeat, topologyHeartbeatWithoutMaterialization } from '../../services/topology/heartbeat';
import { hpCmslMode, toWarrantySettingsWire } from '../../services/hpWarrantyGate';
import { loadAgentTopologyFlags, withResolvedTopologyFlags, type TopologyFlags } from '../../services/topology/flags';
import { Hono } from 'hono';
import { timingSafeEqual } from 'node:crypto';
import { bodyLimit } from 'hono/body-limit';
import { zValidator } from '../../lib/validation';
import { and, desc, eq, gte, inArray, notInArray, sql } from 'drizzle-orm';
import { loadDeviceHierarchy, type DeviceHierarchy } from '../../services/deviceHierarchy';
import { loadDevicePolicySet, withPolicySet, type DevicePolicySet } from '../../services/devicePolicySet';
import { db, runAfterDbContextExit, runOutsideDbContext, withDbAccessContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import {
  maybeDispatchEditionMigration,
  shouldConsiderEditionMigration,
} from '../../services/agentEditionAutoMigrate';
import {
  devices,
  agentLogs,
  onedriveDeviceState,
  bareMetalRecoveries,
} from '../../db/schema';
import { ownDeviceRowChangedHands, selectOwnDeviceRowForUpdate, updateOwnDeviceRow } from '../../services/agentOwnDeviceRow';
import type { OsFloorHoldReason } from '../../services/agentOsFloor';
import { hashRecoveryNonce } from '../../services/bareMetalRecoveryCodes';
import type { AssistOwnerRevision, BatteryStatus, ContainmentDesiredBlock, DesktopAccessState, TCCPermissions } from '@breeze/shared';
import { AGENT_SESSION_HEADER, ERROR_CODES, isResolvedTerminalIsolationState } from '@breeze/shared';
import { writeAuditEvent } from '../../services/auditEvents';
import { recordWithheldAgentReportedRole, resolveAgentReportedDeviceRole } from '../../services/agentReportedDeviceRole';
import { raiseRenamedHostnameCollisionAlert } from '../../services/deviceIdentityCollisionAlert';
import { refreshReadinessAfterRecovery } from '../../services/bareMetalReadinessRefresh';
import { recordBackupCapabilityRegressed, type BackupHelperCapability } from '../../services/backupMetrics';
import {
  BACKUP_HELPER_PROTOCOL_MIN_VERSION,
  backupHelperProtocolColumnWrite,
  backupHelperProtocolForDelivery,
  backupHelperVersionPredates,
  normalizeBackupIntegrityProtocolVersion,
  normalizeBackupWriteProtocolVersion,
  hypervCheckpointProtocolColumnWrite,
  backupSeedProtocolColumnWrite,
  manifestProtocolColumnWrite,
} from '../../services/backupHelperProtocols';
import { heartbeatSchema } from './schemas';
import { recordWorkstationCapabilities } from '../../services/callerVerification/workstationCapabilities';
import { notePromptHostReportDropped, recordPromptHostObservation } from '../../services/promptHostObservation';
import { enabledPromptKinds } from '../../services/promptHostConfig';
import { pgErrorCode } from '../../utils/pgErrors';
import { deviceAssistRevisions } from '../../services/assistRequests/revisions';
import { assistRequestsStage, deviceMayMint, shouldEnforceAssistIdentity } from '../../services/assistRollout';
import { buildHeartbeatPromptIdentity } from '../../services/promptIdentity';
import { noteRebootUserActionDropped, recordRebootDropped, recordRebootUserAction } from '../../services/rebootUserActionAudit';
import { callerVerificationEnabled } from '../../config/env';
import type { PolicyProbeConfigUpdate } from './schemas';
import {
  maybeQueueThresholdFilesystemAnalysis,
  buildPolicyProbeConfigUpdate,
  normalizeAgentArchitecture,
  compareAgentVersions,
  buildEventLogConfigUpdate,
  buildHardwareMonitoringConfigUpdate,
  buildTimeSyncConfigUpdate,
  buildWorkloadInventoryConfigUpdate,
  buildMonitoringConfigUpdate,
  buildHelperConfigUpdate,
  buildPamConfigUpdate,
  getOrgHelperSettings,
  readCachedHelperSettings,
  resolveOrgPamFallback,
  loadOnedriveHelperConfigPlan,
  finishOnedriveHelperConfig,
  buildPatchSourceConfigUpdate,
  buildWarrantyConfigUpdate,
  buildWakeOnLanConfigUpdate,
  getOrgAgentUpdateConfigCached,
  resolvePinnedUpgradeTarget,
  resolvePinnedUpgradeTargets,
  agentAcceptsServedEdition,
  type AgentVersionPins,
  type UpgradeOsHold,
  type OnedriveConfigPlan,
  type OnedriveConfigUpdate,
  type HelperSettings,
} from './helpers';
import { buildFeatureUpdateConfigUpdate, toFeatureUpdateSettingsWire } from './featureUpdateConfig';
import type { RingFeatureUpdates } from '@breeze/shared/validators';
import { isolationAgentUpgradeGate, shouldSendAgentUpgrade } from './agentUpdatePolicy';
import { DeferredCacheFills } from '../../services/hotPathCache';
import {
  buildSettingsDecisionFields,
  retainStateKillSwitchEnabled,
  agentEchEnabled,
  tpmAttestationEnabled,
  type RemoteManagementDecision,
} from './heartbeatSettingsDecision';
import { agentCollectorAbsenceCache, agentCollectorAbsenceKey, deviceHasAgentCollectors } from '../../services/unifi/unifiCollectorService';
import { orgHelperSettingsCache, orgPamFallbackCache, orgPolicyProbeCache } from '../../services/agentOrgSettingsCache';
import { withAssistPortalDefault } from '../../services/helperSettings';
import { checkIpHistoryNewRowBudget, processDeviceIPHistoryUpdate, recordIpHistoryNewRows } from '../../services/deviceIpHistory';
import {
  requestDeviceGroupReevaluation, requestDeviceGroupReevaluationAfterCommit, requestStatusTransitionReevaluation,
} from '../../jobs/deviceGroupJobs';
import { changedFactFields, readFactValues } from '../../services/deviceFacts/changes';
import { announcedOnedriveFacts, ONEDRIVE_FACT_NAMES, onedriveValuesRead } from '../../services/deviceFacts/onedrive';
import { enqueueDeviceReliabilityComputation } from '../../jobs/reliabilityWorker';
import { createReliabilityBaseline } from '../../services/reliabilityBaselines';
import { parseAgentSessionHeader } from '../../services/commandDeliveryRecord';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { publishEvent } from '../../services/eventBus';
import { DRAIN_CLAIM_TYPE_ALLOWLIST, staleAgentCredentialRejection } from '../../middleware/agentAuth';
import { computeCredentialMaintenance } from './heartbeatCredentialMaintenance';
import { respondParkedHeartbeat } from './heartbeatParked';
import type { AgentAuthContext } from '../../middleware/agentAuth';
import { captureException } from '../../services/sentry';
import { HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS, resolveRemoteAccessForDevice } from '../../services/remoteAccessPolicy';
import {
  getActiveTrustKeysetCached,
  getActiveManifestKeyDelegationsCached,
  type ManifestTrustKey,
  type ManifestKeyDelegation,
} from '../../services/manifestSigning';
import { recordMetricRowsWritten, recordSample, type MetricWrite } from '../../services/metricsStore';
import { prepareClaimedCommandsForDelivery } from '../../services/commandDelivery';
import { normalizeReportedScriptSecretEnvVersion } from '../../services/scriptSecretDelivery';
import { redactSecretsDeep } from '../../services/secretRedaction';
import { requireAgentRole } from '../../middleware/requireAgentRole';
import {
  applyMonitoringFailureCounters,
  MAX_MONITORING_EVENTS_PER_REQUEST,
  MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE,
  monitoringResultMinIntervalMs,
  parseMonitoringResults,
  planMonitoringWrites,
  selectConfiguredResults,
  type LatestMonitoringRow,
  type MonitoringResult,
} from '../../services/monitoringResultsIngest';
import {
  recordAgentHeartbeat,
  recordAgentHeartbeatEch,
  recordAgentFilterSignatureReport,
  recordAgentControlPlaneBlockReport,
  recordNetworkAttachmentReport,
  resolveResponseStatus,
} from '../metrics';
import { getTrustedClientIpOrUndefined } from '../../services/clientIp';
import {
  applyNetworkAttachmentChange, noteCaptureTimeSkew, planNetworkAttachmentIngest,
} from '../../services/learnedNetworks/ingest';
import { ingestRollbackObservation } from '../../services/agentRollbackResult';
import { recordRestartBitLockerEvents } from '../../services/restartBitLockerEvents';
import {
  editionWithheldDetail,
  effectiveWatchdogEdition,
  type EditionWithheldContext as SharedEditionWithheldContext,
} from '../../services/agentEditionCompat';
import { recordAgentHealthObservation } from '../../services/agentHealthObservations';
import { parseLogShipping, planLogShippingWrite } from '../../services/logShippingHealth';
import { parseWatchdogInstall, planWatchdogInstallWrite } from '../../services/watchdogInstallHealth';
import { parseControlPlaneBlock, planControlPlaneBlockWrite } from '../../services/controlPlaneBlockHealth';
import {
  agentIdentityAssertionRefused,
  agentIdentityAssertionVersionToSign,
  agentIdentityEpochAckToRecord,
  agentIdentityEpochAckUpdateSql,
  normalizeIdentitySyncProtocolVersion,
  signAgentIdentityAssertion,
  type AgentIdentityAssertion,
} from '../../services/agentIdentityAssertion';
import { normalizeRebindProtocolVersion } from '../../services/deviceReattach/protocol';
import { rebindDirectiveForBeat } from '../../services/deviceReattach/rebindDirective';

/**
 * #1121 — pure collapse detector for the watchdogState tolerance gap.
 * Returns the structured-warn payload when the RAW heartbeat body carried a
 * `watchdogState` key but schema validation collapsed it to undefined (the
 * `.catch(undefined)` firing on a corrupted value), else null. Exported for
 * unit tests; the route handler owns the actual console.warn.
 */
export function detectWatchdogStateCollapse(
  rawBody: unknown,
  validatedWatchdogState: string | undefined,
): { field: 'watchdogState'; rawValue: string | undefined } | null {
  if (validatedWatchdogState !== undefined) return null;
  if (!rawBody || typeof rawBody !== 'object') return null;
  const rawState = (rawBody as Record<string, unknown>).watchdogState;
  if (rawState === undefined) return null;
  const rawValue =
    typeof rawState === 'string'
      ? rawState.slice(0, 100)
      : JSON.stringify(rawState)?.slice(0, 100);
  return { field: 'watchdogState', rawValue };
}

// #4072 — one withhold warn per device per process. The edition gate fires on
// every heartbeat of an affected device (~60s apart) for as long as it stays
// on an incompatible build, so an undeduped warn is log spam at fleet scale.
// Uncapped Set, deliberately: growth is bounded by the count of affected
// devices (each entry is one device id), unlike the per-beat watchdog restart
// cache that needs eviction.
// The entry is REMOVED when the device accepts again (heartbeat main branch),
// so a later regression to an incompatible build re-warns instead of being
// permanently consumed by the first episode.
const warnedEditionWithheldDevices = new Set<string>();
// Persisted reason code (devices.update_offer_withheld_reason, #6449).
const EDITION_OFFER_WITHHELD_REASON = 'edition_unconfirmed';

/**
 * #12169 — the minimum-OS reason (or null) this beat should persist, from the
 * holds the resolver reported. A hold counts only when the held build is newer
 * than what the device runs (or the component is missing, i.e. a bootstrap
 * would have been offered): a Mac already on the held version is not "held".
 * The agent's own hold wins over a companion's. Dev builds are never offered
 * an update, so their agent hold does not count.
 */
export function osHoldReasonForBeat(
  holds: readonly UpgradeOsHold[],
  installed: { agent: string; watchdog: string | null; helper: string | null },
): OsFloorHoldReason | null {
  const counts = (hold: UpgradeOsHold): boolean => {
    if (hold.component === 'agent') {
      return !installed.agent.startsWith('dev-') && compareAgentVersions(hold.blockedVersion, installed.agent) > 0;
    }
    const current = hold.component === 'watchdog' ? installed.watchdog : hold.component === 'helper' ? installed.helper : null;
    return current === null || compareAgentVersions(hold.blockedVersion, current) > 0;
  };
  const counted = holds.filter(counts);
  return (counted.find((h) => h.component === 'agent') ?? counted[0])?.reason ?? null;
}
// Separate dedupe for the far more severe failover-recovery withhold (device
// stuck OFFLINE, not idling) — its error must not be suppressed by an earlier
// routine offer-withhold warn for the same device.
const warnedEditionRecoveryWithheldDevices = new Set<string>();
// One aggregate Sentry event per process for routine offer withholds. Console
// lines rotate out of droplet docker logs; this is the same "invisible
// fleet-wide freeze must reach Sentry" bar the pin-miss path documents.
let editionWithheldCaptured = false;

export function __resetEditionWithheldWarnCacheForTests(): void {
  warnedEditionWithheldDevices.clear();
  warnedEditionRecoveryWithheldDevices.clear();
  editionWithheldCaptured = false;
}

// The withhold explanation is shared with the DISPATCH gate (#4093) so both
// doors describe the same condition in the same words. Imported straight from
// the leaf module rather than through `./helpers` (which suites mock) so the
// real text is always what an operator reads.
type EditionWithheldContext = SharedEditionWithheldContext & { deviceId: string };

// Dedupe entries are keyed per (device, reporting role): the main-agent and
// watchdog branches gate on DIFFERENT binaries' capabilities, and a device
// whose two verdicts persistently disagree (e.g. main agent pre-band, watchdog
// inside it) must not have the watchdog's warn re-added by every failover beat
// and deleted by every main beat — that would defeat the dedupe entirely.
function warnEditionOfferWithheld(args: EditionWithheldContext & { role: 'agent' | 'watchdog' }): void {
  const key = `${args.deviceId}:${args.role}`;
  if (warnedEditionWithheldDevices.has(key)) return;
  warnedEditionWithheldDevices.add(key);
  console.warn(
    `[agents] update offers withheld for device ${args.deviceId} (${args.role} path, #4072): ` +
      `${editionWithheldDetail(args)} The device idles on its current version.`,
  );
  if (!editionWithheldCaptured) {
    editionWithheldCaptured = true;
    captureException(
      new Error(
        `Update offers withheld by the artifact-edition gate (#4072) for at least one device ` +
          `(first: ${args.deviceId}). Affected devices idle on their current version until ` +
          `recovered; see per-device [agents] warns for details.`,
      ),
    );
  }
}

// Failover-branch variant: the binary-replacement recovery (#1104) is the
// fallback for a wedged main-agent BINARY, so withholding it can leave the
// device down if the watchdog's restart-based recovery is also failing.
// Error level + per-device Sentry, deduped; the entry is cleared by any live
// main-agent beat (proof of recovery), so a later wedge alerts again.
// Wording stays hedged like editionWithheldDetail: the gate establishes
// non-confirmation, not a certain refusal.
function warnEditionRecoveryWithheld(args: EditionWithheldContext): void {
  if (warnedEditionRecoveryWithheldDevices.has(args.deviceId)) return;
  warnedEditionRecoveryWithheldDevices.add(args.deviceId);
  console.error(
    `[agents] agent RECOVERY withheld for device ${args.deviceId} (#4072): the main agent is ` +
      `silent and the watchdog's binary-replacement recovery path is being withheld because ` +
      `${editionWithheldDetail(args)} If the watchdog's restart-based recovery also fails, ` +
      `this device may stay down until manually recovered.`,
  );
  captureException(
    new Error(
      `Agent recovery withheld by the artifact-edition gate for device ${args.deviceId} ` +
        `(#4072): main agent silent, watchdog cannot be confirmed to accept the served ` +
        `artifact edition. Manual recovery may be required.`,
    ),
  );
}

const WATCHDOG_RESTART_LOG_INTERVAL_MS = 60 * 60 * 1000;
const WATCHDOG_RESTART_LOG_CACHE_MAX = 10_000;
const watchdogRestartLogCache = new Map<string, { signature: string; loggedAt: number }>();

/**
 * #799 flap-log dedupe. Watchdog failover heartbeats arrive every ~30s and
 * carry the same restart counters for hours, and each one wrote an
 * agent_logs row — thousands of identical rows per device per day during the
 * 2026-07-22 restart-storm incident. A row is written only when the restart
 * signature changes, or hourly as a keep-alive trail while the condition
 * persists. The cache is in-memory per API instance, so scaling out (or a
 * process restart) degrades gracefully to at most one extra row per
 * signature-hour per device per instance.
 *
 * Read-only check; call markWatchdogRestartActivityLogged AFTER the insert
 * succeeds. Marking on the check would let one failed insert suppress the
 * trail's first-occurrence row for a stable signature for up to an hour —
 * and a flap episode that resolves within that hour would leave no trace at
 * all. Exported for unit tests.
 */
export function shouldLogWatchdogRestartActivity(
  deviceId: string,
  signature: string,
  nowMs: number,
): boolean {
  const prev = watchdogRestartLogCache.get(deviceId);
  return !(
    prev &&
    prev.signature === signature &&
    nowMs - prev.loggedAt < WATCHDOG_RESTART_LOG_INTERVAL_MS
  );
}

export function markWatchdogRestartActivityLogged(
  deviceId: string,
  signature: string,
  nowMs: number,
): void {
  if (watchdogRestartLogCache.size >= WATCHDOG_RESTART_LOG_CACHE_MAX) {
    const cutoff = nowMs - 24 * 60 * 60 * 1000;
    for (const [key, entry] of watchdogRestartLogCache) {
      if (entry.loggedAt < cutoff) watchdogRestartLogCache.delete(key);
    }
    // Pathological case: cache full of fresh entries — drop oldest-inserted
    // rather than grow unbounded.
    if (watchdogRestartLogCache.size >= WATCHDOG_RESTART_LOG_CACHE_MAX) {
      const oldest = watchdogRestartLogCache.keys().next().value;
      if (oldest !== undefined) watchdogRestartLogCache.delete(oldest);
    }
  }
  watchdogRestartLogCache.set(deviceId, { signature, loggedAt: nowMs });
}

export function resetWatchdogRestartLogCacheForTests(): void {
  watchdogRestartLogCache.clear();
}

// #8317 — bounded logging for the identity sync. A deployment with no signing
// key would otherwise warn once per moved agent per beat, and a signing fault
// (an APP_ENCRYPTION_KEY that no longer decrypts the key, say) would log and
// send a Sentry event once per moved agent per beat.
const IDENTITY_ASSERTION_FAILURE_REPORT_INTERVAL_MS = 10 * 60 * 1000;
let identitySyncNoSigningKeyWarned = false;
let identityAssertionFailureReportedAt = 0;
// #8623 — device-id mismatches are rate-limited per device, not fleet-wide:
// one noisy agent must not hide another's copied agent.yaml. In-memory per API
// instance like watchdogRestartLogCache, and bounded the same way.
const IDENTITY_DEVICE_MISMATCH_LOG_CACHE_MAX = 10_000;
const identityDeviceMismatchReportedAt = new Map<string, number>();

function warnIdentitySyncWithoutSigningKey(): void {
  if (identitySyncNoSigningKeyWarned) return;
  identitySyncNoSigningKeyWarned = true;
  console.warn(
    '[heartbeat] A moved device needs a signed identity assertion (#8317), but this deployment has no '
    + 'deployment signing key and the heartbeat does not create one. Moved agents keep their enrolled '
    + 'org/site until a key exists.',
  );
}

function reportIdentityAssertionFailure(agentId: string, err: unknown): void {
  const now = Date.now();
  if (now - identityAssertionFailureReportedAt < IDENTITY_ASSERTION_FAILURE_REPORT_INTERVAL_MS) return;
  identityAssertionFailureReportedAt = now;
  console.error(`[heartbeat] Failed to sign identity assertion for agentId=${agentId}:`, err);
  captureException(err);
}

/**
 * #8623 — whether a device-id mismatch on this device may be logged now, and
 * if so records that it was. Keyed by the row the credential belongs to (the
 * authenticated device), not by the reported id, which the agent chooses.
 *
 * Bounded: the map is kept in the order devices were last logged, so a full
 * map first drops the entries older than the interval (they no longer hold
 * anything back) and, if every entry is recent, the one logged longest ago.
 * Either way the cost of being full is an extra warning, never a hidden one.
 * Exported for unit tests.
 */
export function claimIdentityDeviceMismatchWarning(rowDeviceId: string, nowMs: number): boolean {
  const last = identityDeviceMismatchReportedAt.get(rowDeviceId);
  // An entry from the future (the clock stepped back) counts as stale, so a
  // clock step cannot mute a device until the clock catches up.
  if (
    last !== undefined
    && last <= nowMs
    && nowMs - last < IDENTITY_ASSERTION_FAILURE_REPORT_INTERVAL_MS
  ) return false;
  identityDeviceMismatchReportedAt.delete(rowDeviceId);
  if (identityDeviceMismatchReportedAt.size >= IDENTITY_DEVICE_MISMATCH_LOG_CACHE_MAX) {
    for (const [deviceId, loggedAt] of identityDeviceMismatchReportedAt) {
      if (loggedAt <= nowMs && nowMs - loggedAt < IDENTITY_ASSERTION_FAILURE_REPORT_INTERVAL_MS) break;
      identityDeviceMismatchReportedAt.delete(deviceId);
    }
    if (identityDeviceMismatchReportedAt.size >= IDENTITY_DEVICE_MISMATCH_LOG_CACHE_MAX) {
      const oldest = identityDeviceMismatchReportedAt.keys().next().value;
      if (oldest !== undefined) identityDeviceMismatchReportedAt.delete(oldest);
    }
  }
  identityDeviceMismatchReportedAt.set(rowDeviceId, nowMs);
  return true;
}

// #8382 — the agent reported a device id other than the row its credential
// belongs to. Never synced (a device id does not change through this path),
// but not silent either: it can mean an agent.yaml copied from another device.
// Rate-limited per device (#8623).
function warnIdentityDeviceMismatch(agentId: string, reportedDeviceId: string, rowDeviceId: string): void {
  if (!claimIdentityDeviceMismatchWarning(rowDeviceId, Date.now())) return;
  console.warn(
    '[heartbeat] Agent reported a device id that is not the device its credential belongs to; no identity '
    + 'assertion is sent. A copied agent.yaml can cause this (#8382).',
    { agentId, reportedDeviceId, rowDeviceId },
  );
}

export function resetIdentitySyncLogStateForTests(): void {
  identitySyncNoSigningKeyWarned = false;
  identityAssertionFailureReportedAt = 0;
  identityDeviceMismatchReportedAt.clear();
}

export function identityDeviceMismatchLogSizeForTests(): number {
  return identityDeviceMismatchReportedAt.size;
}

export function watchdogRestartLogCacheSizeForTests(): number {
  return watchdogRestartLogCache.size;
}

/** Normalize the only peripheral-policy protocol version implemented here. */
export function normalizePeripheralPolicyProtocolVersion(value: unknown): 0 | 2 {
  return value === 2 ? 2 : 0;
}

/** Normalize the only signed rollback protocol version implemented here. */
export function normalizeRollbackProtocolVersion(value: unknown): 0 | 1 {
  return value === 1 ? 1 : 0;
}

/** Normalize the only PAM lifetime protocol version implemented here. */
export function normalizePamLifetimeProtocolVersion(value: unknown): 0 | 2 {
  return value === 2 ? 2 : 0;
}

/**
 * #8928 — normalize the PAM user-notify protocol (pam_request_notify outcome
 * notices).
 *   1 — the agent tracks a request handed to IT and shows outcome notices.
 *   2 — #10190 W07: also decodes `decidedBy` on pam_apply_v2 (whose decoder
 *       rejects unknown fields, so the apply worker adds it only at >= 2) and
 *       draws the elevation prompt states.
 * Anything else means "not capable" (0).
 */
export function normalizePamUserNotifyProtocolVersion(value: unknown): 0 | 1 | 2 {
  return value === 1 || value === 2 ? value : 0;
}

/**
 * Normalize the only revocation-lease protocol version implemented here.
 * Anything other than exactly 1 — absent, malformed, or a future version this
 * server does not speak — is capability 0, and every desktop-start dispatch
 * site refuses the session with 503 agent_upgrade_required.
 */
export function normalizeRevocationLeaseProtocolVersion(value: unknown): 0 | 1 {
  return value === 1 ? 1 : 0;
}

/**
 * Normalize the only desktop start/terminal fence protocol
 * version implemented here. Same tolerance contract as the lease version —
 * absent, malformed, or a future version this server does not speak is 0, and
 * behind REMOTE_DESKTOP_FENCE_REQUIRED every desktop-start dispatch site
 * refuses with 503 agent_upgrade_required.
 */
export function normalizeDesktopFenceProtocolVersion(value: unknown): 0 | 1 {
  return value === 1 ? 1 : 0;
}

/**
 * Normalize the consent/notification prompt protocol versions implemented
 * here. Same tolerance contract as the fence/lease versions: absent,
 * malformed, or a future version this server does not speak is 0, and any
 * dispatch site resolving a policy that requires consent or notification must
 * refuse to start rather than send a `prompt` block a capability-0 agent will
 * silently ignore. Version 2 gates capture exactly like version 1 and also
 * reports whether the prompt was shown and answered, and whether anyone is
 * signed in to the captured session (see consentGate.ts).
 */
export function normalizeConsentPromptProtocolVersion(value: unknown): 0 | 1 | 2 {
  return value === 1 || value === 2 ? value : 0;
}

/**
 * Normalize the retain-state protocol (#8616): whether THIS beat's agent
 * honours the response's `retainState` list. Exactly 1 only; absent,
 * malformed or a future version is 0 and gets the legacy payload. Parse-only,
 * never persisted — each beat is answered from its own report.
 */
export function normalizeRetainStateProtocolVersion(value: unknown): 0 | 1 {
  return value === 1 ? 1 : 0;
}

/**
 * Normalize the only workload-inventory protocol version implemented here
 * (#3834). Absent, malformed, or a future version this server does not speak
 * is 0; the device Workloads view then reports "agent too old" rather than
 * treating a report it cannot interpret as data.
 */
export function normalizeWorkloadInventoryProtocolVersion(value: unknown): 0 | 1 {
  return value === 1 ? 1 : 0;
}

/**
 * Normalize the backup helper's brokered storage-read protocol. Only the
 * version this server implements (1) is recorded; absent, malformed or a
 * future version is 0, and restore-shaped commands are then delivered with
 * the storage destination as before (services/backupStorageSessions.ts).
 */
export function normalizeBackupReadProtocolVersion(value: unknown): 0 | 1 {
  return value === 1 ? 1 : 0;
}

/** Backup-helper protocols reported in the heartbeat, by device column. */
const BACKUP_HELPER_CAPABILITY_FIELDS: ReadonlyArray<
  readonly [
    BackupHelperCapability | 'seed',
    | 'backupReadProtocolVersion'
    | 'backupIntegrityProtocolVersion'
    | 'backupWriteProtocolVersion'
    | 'backupHypervCheckpointProtocolVersion'
    | 'backupManifestProtocolVersion'
    | 'backupSeedProtocolVersion',
  ]
> = [
  ['read', 'backupReadProtocolVersion'],
  ['integrity', 'backupIntegrityProtocolVersion'],
  ['write', 'backupWriteProtocolVersion'],
  ['hyperv_checkpoint', 'backupHypervCheckpointProtocolVersion'],
  ['seed', 'backupSeedProtocolVersion'],
  ['manifest_segments', 'backupManifestProtocolVersion'],
];

// #5250 — the agent recomputes `checkedAt` (and, on macOS/Linux, the whole
// DesktopAccessState) fresh on EVERY heartbeat regardless of whether access
// actually changed (agent/internal/heartbeat/desktop_access_{darwin,linux}.go
// call time.Now().UTC() unconditionally). A raw JSON.stringify diff against
// the stored value would therefore read as "changed" on essentially every
// heartbeat for every mac/Linux device, defeating the point of a
// change-gated publish. Compare only the fields that are actually
// user-visible / decide Connect Desktop availability, ignoring the
// timestamp.
export function desktopAccessMeaningfullyChanged(
  before: DesktopAccessState | null | undefined,
  after: DesktopAccessState | null | undefined,
): boolean {
  if (!before && !after) return false;
  if (!before || !after) return true;
  return (
    before.mode !== after.mode ||
    before.loginUiReachable !== after.loginUiReachable ||
    before.virtualDisplayReady !== after.virtualDisplayReady ||
    (before.reason ?? null) !== (after.reason ?? null) ||
    (before.remoteDesktopPermission ?? null) !== (after.remoteDesktopPermission ?? null)
  );
}

// #4340 — same `checkedAt` trap as desktopAccess above: the agent stamps a
// fresh `checkedAt` on its TCC snapshot, so a raw JSON diff reads as a change
// on every macOS heartbeat. Compare only the permission bits.
export function tccPermissionsMeaningfullyChanged(
  before: TCCPermissions | null | undefined,
  after: TCCPermissions | null | undefined,
): boolean {
  if (!before && !after) return false;
  if (!before || !after) return true;
  return (
    before.screenRecording !== after.screenRecording ||
    before.accessibility !== after.accessibility ||
    before.fullDiskAccess !== after.fullDiskAccess ||
    (before.remoteDesktop ?? null) !== (after.remoteDesktop ?? null)
  );
}

// Bare-metal recovery W04a: the recovery marker's nonce is effectively a
// bearer credential for completing a recovery, so compare it in constant
// time rather than with a plain string/hash equality check.
function timingSafeEqualHex(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

export const heartbeatRoutes = new Hono();

/**
 * Producer for `agent_heartbeat_total`. The counter, its Grafana panel, and the
 * `NoAgentHeartbeats` alert rule all predate this — nothing ever incremented it,
 * so the panel read a flat zero against a live fleet.
 *
 * Recorded from a route-scoped middleware rather than at each `return`: the
 * handler below has five response points plus awaited service calls that can
 * throw, and a per-exit call would inevitably drift out of sync with them. The
 * middleware also sits outside `bodyLimit` and `zValidator`, so a rejected
 * oversized or malformed heartbeat is counted as `failed` instead of vanishing —
 * an agent that has started sending garbage is exactly what this signal is for.
 *
 * It sits INSIDE agent-token auth, though: `agentRoutes.use('/:id/*', ...)` in
 * ./index.ts rejects a bad or missing token before this router is reached. That
 * is deliberate. The counter answers "are enrolled agents checking in", and
 * counting unauthenticated requests to a publicly reachable URL would let anyone
 * inflate it. `failed` means an authenticated agent whose beat was rejected.
 *
 * Scoped to POST because `use()` registers for every method, and an authenticated
 * GET to this path 404s — which would otherwise be counted as a failed heartbeat.
 *
 * Registered before the handler because Hono only wraps handlers declared after
 * the `use()` that is meant to cover them.
 */
heartbeatRoutes.on('POST', '/:id/heartbeat', async (c, next) => {
  try {
    await next();
  } finally {
    // `resolveResponseStatus`, not `c.res.status`: an unfinalized context yields a
    // synthesised 200, which would book a request the client saw as a 500 as a
    // SUCCESSFUL heartbeat. See the helper for the two ways that happens.
    try {
      recordAgentHeartbeat(resolveResponseStatus(c) < 400 ? 'success' : 'failed');
    } catch (error) {
      console.warn('[heartbeat] Failed to record heartbeat metric:', error);
    }
  }
});

heartbeatRoutes.post('/:id/heartbeat', bodyLimit({ maxSize: 5 * 1024 * 1024, onError: (c) => c.json({ error: 'Request body too large' }, 413) }), zValidator('json', heartbeatSchema), async (c) => {
  const received = new Date();
  const agentId = c.req.param('id');
  const data = c.req.valid('json');
  const agent = c.get('agent') as AgentAuthContext | undefined;

  if (!agent?.deviceId) {
    return c.json({ error: 'Agent context not found' }, 401);
  }
  const agentSessionId = parseAgentSessionHeader(c.req.header(AGENT_SESSION_HEADER));

  // #3986 Layer 4 — MINIMAL DRAIN BEAT.
  //
  // The device has been REMOVED and is only still authenticated so it can
  // collect its own `self_uninstall` (middleware/agentAuth.ts). Being on the
  // drain route allowlist is not the same as being harmless: the normal
  // heartbeat path below still ingests metrics into device_metrics, updates IP
  // history, CREATES threshold filesystem-analysis commands, upserts OneDrive
  // state and writes audit events — and its RESPONSE still carries configUpdate
  // (event-log/monitoring/PAM/patch-source/OneDrive/policy-probe settings),
  // agent + helper + watchdog upgrade targets, manifest trust keys and key
  // delegations, renewCert, and rotateToken/confirmTokenRotation. The Go agent
  // ACTS on every one of those (agent/internal/heartbeat), so a removed machine
  // would keep being configured, upgraded and re-keyed for the whole drain
  // window while the operator sees it as gone.
  //
  // So: claim and return the uninstall, nothing else. No device write either —
  // which is what keeps the device correctly showing as Removed (no lastSeenAt
  // bump, no status flip back to 'online', no state-change audit).
  //
  // Keyed on `deviceUninstallDraining`, NOT on `tenantDraining`: an offboarding
  // tenant's machines are still live, still owned by a paying customer until
  // the window closes, and #2774 deliberately keeps serving them a normal beat.
  //
  // `data.role` mismatch is intentionally NOT re-checked here (the normal path
  // 401s `re_enrollment_required` on it). A stale pre-#568 watchdog binary
  // presenting the MAIN agent token would be told to re-enrol instead of being
  // handed the uninstall — turning a cosmetic version skew into an undeliverable
  // uninstall. Only agent-role credentials reach this branch anyway (Layer 1b).
  //
  // KNOWN, ACCEPTED SIDE EFFECT of omitting the payload — do not "fix" it by
  // re-adding the fields this branch exists to withhold. Two response fields
  // are plain `bool` on the Go side (not pointers), so their ABSENCE decodes as
  // `false` rather than "unchanged":
  //   - `helperEnabled`          -> handleHelperEnabled(false) turns the helper flag off
  //   - `manageRemoteManagement` -> SetManagedByPolicy(false) clears the tunnel policy flag
  // Both therefore flip off on every beat for the whole drain window.
  // `uacInterceptionEnabled` is absent too, and the agent reads that absence
  // as "disable" (it switches PAM interception off and runs its disable
  // cleanup) — benign on a machine being removed. This branch deliberately
  // does not emit `retainState` (#8616, plan OD6): it stays minimal.
  // Bounded and self-correcting: these are in-memory flags on a machine that is
  // being uninstalled, and a restore ends the drain, after which the next
  // NORMAL heartbeat carries both fields again and restores them.
  if (agent.deviceUninstallDraining) {
    // Own DB context: this route is self-managed-context (agentAuth opens no
    // request-long wrap for `heartbeat`), and the claim must not run
    // contextless. System scope, matching the command-poll route — the claim
    // writes `device_commands`, which is intentionally RLS-free.
    const drainCommands = await runOutsideDbContext(() =>
      withSystemDbAccessContext(async () => {
        const claimed = await claimPendingCommandsForDevice(
          { deviceId: agent.deviceId, agentId: agent.agentId, installIncarnation: agent.installIncarnation, agentSessionId },
          10,
          'agent',
          // Fail closed: the middleware always populates this while draining,
          // but an `undefined` reaching claimPendingCommandsForDevice means
          // UNRESTRICTED. Fall back to the shared constant, never to undefined.
          agent.claimTypeAllowlist ?? DRAIN_CLAIM_TYPE_ALLOWLIST,
        );
        return prepareClaimedCommandsForDelivery(claimed);
      }),
    );

    // #8318 D-1a: a parked device being removed still tells its agent it is
    // parked, so the agent does not read this minimal beat as an assignment
    // and resume loops every route of which is refused.
    return c.json({
      commands: drainCommands,
      containment: { networkIsolation: null },
      ...(agent.isPreAssignment ? { parked: true } : {}),
    });
  }

  // Pre-assignment — a device parked in its partner's
  // holding org gets the minimal parked beat: liveness, credential rotation and
  // lifecycle removal only. Before the watchdog branch, so both credential roles
  // take it. See ./heartbeatParked.ts.
  if (agent.isPreAssignment) {
    return respondParkedHeartbeat(c, agent, data, {
      authenticatedWithPreviousToken: c.get('agentTokenRotationRequired') === true,
      pendingTokenPresented: c.get('agentPendingTokenPresented') === true,
    });
  }

  // #1121 — observability for the #1065 tolerance trade-off. watchdogState is
  // an optional informational field guarded by .catch(undefined) in
  // heartbeatSchema; if a corrupted value collapses to undefined, the
  // `data.watchdogState === 'FAILOVER'` mapping below silently records
  // watchdogStatus='connected', masking a genuine failover as healthy
  // (pre-#1065 the same corruption produced a loud 400). Detect the collapse
  // — raw body carried the key but the validated payload lost it — and emit
  // a structured warn so it lands in logs/Sentry breadcrumbs instead of
  // being indistinguishable from a healthy heartbeat. Hono caches the parsed
  // JSON body (zValidator already consumed it), so the re-read is free; the
  // check is gated to watchdog-role heartbeats, the only senders of the field.
  if (agent.role === 'watchdog' && data.watchdogState === undefined) {
    try {
      const raw: unknown = await c.req.json();
      const collapse = detectWatchdogStateCollapse(raw, data.watchdogState);
      if (collapse) {
        console.warn(
          '[heartbeat] watchdogState collapsed by schema .catch — possible masked failover (#1121)',
          { deviceId: agent.deviceId, agentId, ...collapse },
        );
      }
    } catch {
      // Raw body unavailable — nothing to report.
    }
  }

  // #1105 — run the RLS-scoped DB work in a SHORT-LIVED context that is
  // released before the manifest-trust-keyset fetch at the end. The heartbeat
  // opts out of agentAuthMiddleware's request-long withDbAccessContext wrap
  // (see agentAuth.ts) and self-manages here, so the org transaction is held
  // only across this block — not across getActiveTrustKeyset(), which acquires
  // its OWN (second) pooled connection. Holding both at once self-deadlocks the
  // pool under a mass agent reconnect (idle-in-transaction → killed → outage).
  const dbContext = {
    scope: 'organization' as const,
    orgId: agent.orgId,
    accessibleOrgIds: [agent.orgId],
    // Partner-AXIS access (breeze_has_partner_access → writes) stays empty.
    accessiblePartnerIds: [],
    // #4673 W02 — this route opts out of agentAuthMiddleware's request-long
    // wrap, so the partner id has to be carried over from the agent context
    // rather than inherited. Without it the `breeze.current_partner_id` GUC is
    // empty here and Wave 1's SELECT-only partner-wide branches can never match.
    //
    // #8142 (scaling W03 / W1a-2): this field is LOAD-BEARING on this route
    // too. The post-commit policy context further down REUSES this context —
    // it used to be two hoisted system contexts — so every partner-wide policy
    // the beat delivers (helper, event log, hardware monitoring, monitoring,
    // PAM, patch source, warranty, time sync, the policy probe) is read
    // through the SELECT-only *_partner_wide_select branches keyed on
    // breeze.current_partner_id. Drop it and those policies silently stop
    // reaching agents, with no error. The patch-source partner-axis timezone
    // read that used to block this was removed in W01 (#8222).
    //
    // Read-only widening to the device's own MSP; see agentAuth.ts.
    currentPartnerId: agent.partnerId,
    // #8142 — an agent is not a user. Explicitly null: a userId would enable
    // the users self-read RLS branch, and DeferredCacheFills refuses to store
    // any per-org fill read under a context that carries one.
    userId: null,
  };

  // Org > General > Agent update policy — governs whether we may hand the agent
  // (or its helper/watchdog) an auto-upgrade target right now. `manual` blocks
  // all auto-upgrades; `auto`/`staged` honour the maintenance window when set.
  // Resolved as EFFECTIVE settings (partner defaults merged over org-local,
  // issue #2123), so it must run in a SYSTEM context: the org-scoped block below
  // has `accessiblePartnerIds: []` and cannot read the parent partners row under
  // RLS, so a partner-locked policy would be silently invisible there. This
  // short-lived context also opens and CLOSES before the org transaction below,
  // so we never hold two pooled connections at once (#1105 mass-reconnect
  // deadlock — same pattern as the trust-keyset/delegation reads at the end).
  // Fails CLOSED (#2125): the gate starts denied and is only opened by a
  // successful policy evaluation; a lookup failure withholds version-to-version
  // targets rather than bypass Manual mode / a maintenance window. Bootstrap
  // installs (a component not yet present) are NOT gated inside the block below.
  //
  // #8053: served from a per-org process cache (60 s, invalidated by the
  // org/partner settings routes), so the system context below opens once per
  // org per TTL instead of once per agent per beat. A failed lookup is never
  // cached, so the fail-closed default below still re-resolves next beat.
  //
  // The SAME resolver also returns the effective per-component version pins
  // (issue #2124), so this one system-context round trip yields both the gate
  // decision and the pins. `versionPins` defaults to no-pin (track global
  // latest). `pinsResolved` gates the UNGATED pin-dependent paths (watchdog
  // bootstrap install + the watchdog-role recovery branch): on a resolver
  // failure we cannot prove the tenant isn't holding a version back, so those
  // paths must withhold rather than fall back to global latest — otherwise a
  // brand-new device would silently install the very build the pin holds back.
  // (The gated version-to-version paths are already withheld via updateGateAllows.)
  let updateGateAllows = false;
  let pinsResolved = false;
  let versionPins: AgentVersionPins = { agent: null, watchdog: null };
  try {
    const updateConfig = await getOrgAgentUpdateConfigCached(agent.orgId);
    versionPins = updateConfig.pins;
    pinsResolved = true;
    const gate = shouldSendAgentUpgrade(updateConfig.settings, new Date());
    updateGateAllows = gate.allow;
    if (!gate.allow) {
      console.log(
        `[agents] auto-upgrade withheld for ${agentId} by org update policy (${gate.reason})`,
      );
    }
  } catch (err) {
    // Fail-closed enlarges the blast radius of a persistent lookup failure: it
    // would silently withhold every version-to-version upgrade for the org's
    // fleet, invisible to the agent (indistinguishable from "already latest").
    // Route to Sentry like every other genuine-failure catch in this file so
    // that freeze is loudly observable, not just a per-heartbeat stdout line.
    console.error(
      `[agents] failed to resolve agent update policy for ${agentId}; ` +
        `withholding version-to-version auto-upgrades (fail closed):`,
      err,
    );
    captureException(err);
  }

  // Topology rollout flags are resolved HERE, in their own short system
  // context, and handed to topology collection below. Resolving them inside
  // the org block wedged US on 2026-09-22: the IP-history write there takes
  // the per-org partner-export advisory lock, and the flags' partner-axis read
  // then escapes to a SECOND pooled connection (readWithPartnerAxisVisibility).
  // Once the pool filled with same-org heartbeats queued on that lock, the
  // holder never got its second connection — a pool deadlock broken only by
  // idle_in_transaction_session_timeout. Same #1105 ordering as the update
  // policy above. On failure topology is skipped for this beat, never
  // re-resolved inside the transaction. Per-org process cache, same as the
  // update policy (#8053).
  let topologyFlags: TopologyFlags | null = null;
  try {
    topologyFlags = await loadAgentTopologyFlags(agent.orgId);
  } catch (err) {
    console.error(`[heartbeat] failed to resolve topology flags for ${agentId}; skipping topology collection:`, err);
    captureException(err);
  }

  // Daily new address-row budget (services/deviceIpHistory.ts): read here,
  // before the org transaction, and charged after it, so no Redis round trip
  // runs while the transaction is open. Only a report that names changes can
  // add rows; any other report runs as if at the limit (reuse first).
  const ipHistoryNewRowsAllowed = (data.ipHistoryUpdate?.changedIPs?.length ?? 0) > 0
    ? await checkIpHistoryNewRowBudget(agent.deviceId)
    : false;
  let ipHistoryInsertedRows = 0;
  let ipHistoryDeviceId: string | null = null;
  // Set by the sample insert, counted once its transaction has committed.
  // The cast keeps the declared type: the only assignment is in the closure below.
  let sampleWritten = null as MetricWrite | null;

  // #8318 §6.4: what the scoped block hands back when this beat turns out to
  // be a stale caller (see `ownDeviceRowChangedHands` below). The rejection is
  // thrown after the block, and agent auth's own error rendering answers it.
  const STALE_CALLER = { staleCaller: true } as const;

  const scoped = await withDbAccessContext(
    dbContext,
    async (): Promise<Response | typeof STALE_CALLER | {
      deviceOrgId: string;
      deviceSiteId: string;
      deviceOwnershipEpoch: number;
      deviceId: string;
      checkAssistCredentials: boolean;
      mainResponse: Record<string, unknown> & { assistRevisions?: AssistOwnerRevision[] };
      remoteManagement: RemoteManagementDecision;
    }> => {

  // #8318 §6.4: the beat's FIRST statement reads its own row bound to the
  // authenticated id + agent_id and locks it (FOR NO KEY UPDATE, see
  // selectOwnDeviceRowForUpdate). Everything below works from this row — the
  // bare-metal check-in, the readiness refresh, the role-flip audit, the
  // watchdog silence event — so a beat that a reattach confirm or an in-place
  // re-enroll overtook must stop HERE, before any of it, not at the device
  // write near the end (which would commit those effects onto the new
  // install's row). The lock makes the answer hold until commit: a confirm
  // that starts after this read waits for the beat, and one that committed
  // before it leaves 0 rows. It is also the beat's first row lock, so it
  // keeps confirm's devices → other-tables order.
  const device = await selectOwnDeviceRowForUpdate(db, agent);

  if (!device) {
    // 0 rows: the row now carries another agent_id (stale caller, the
    // stale-credential 401 below, nothing written) or it is gone (today's
    // not-found answer). The re-read only runs on this path.
    if (await ownDeviceRowChangedHands(db, agent)) {
      console.warn('[heartbeat] stale beat: the device row changed hands after auth; refusing it', {
        deviceId: agent.deviceId,
        agentId,
        role: agent.role,
      });
      return STALE_CALLER;
    }
    return c.json({ error: 'Device not found' }, 404);
  }

  if (data.role && data.role !== agent.role) {
    // Return 401 with re_enrollment_required so the watchdog/agent can drop its
    // stale token and re-provision via IPC or /rotate-token. A 403 here causes
    // a stale pre-#568 watchdog binary (using the main agent token but declaring
    // role=watchdog) to retry forever; the agent's authstate.Monitor only backs
    // off on 401, so this is what breaks the loop.
    console.warn('[heartbeat] Agent credential role mismatch', {
      deviceId: agent.deviceId,
      expected: agent.role,
      declared: data.role,
    });
    return c.json({
      error: 'Agent credential role mismatch',
      code: ERROR_CODES.RE_ENROLLMENT_REQUIRED,
      expected: agent.role,
      declared: data.role,
    }, 401);
  }

  const isWatchdog = agent.role === 'watchdog';

  if (isWatchdog) {
    // #800 Layer C — asymmetry detector. When this watchdog heartbeat
    // arrives, check whether the MAIN agent's lastSeenAt is past the
    // silence threshold. If so, mark the device as
    // `mainAgentSilentSince=NOW()` (idempotent across subsequent
    // watchdog ticks) and emit `device.main_agent_silent` on the first
    // transition. The flag is cleared by the main-agent branch below
    // when the agent recovers.
    //
    // Threshold: 15 minutes = 3x the default 5-min offline-detector
    // window per the issue's "3 * heartbeat_interval" guidance. Stays
    // comfortably above transient network blips while remaining well
    // inside the typical "operator notices something is off" window.
    const MAIN_AGENT_SILENT_THRESHOLD_MS = 15 * 60 * 1000;
    const now = new Date();
    const mainAgentSilent = device.lastSeenAt
      ? now.getTime() - device.lastSeenAt.getTime() > MAIN_AGENT_SILENT_THRESHOLD_MS
      : false;
    const transitioningIntoSilent = mainAgentSilent && !device.mainAgentSilentSince;

    const watchdogUpdates: Record<string, unknown> = {
      watchdogStatus: data.watchdogState === 'FAILOVER' ? 'failover' : 'connected',
      watchdogLastSeen: now,
      watchdogVersion: data.agentVersion,
      // #4297 — the watchdog's own edition, written WITH its version so the
      // pair always describes the same binary. Unconditional: a silent beat
      // clears a value an earlier build reported (a rollback or reinstall to a
      // pre-reporting build must not inherit it); readers then fall back to
      // agentEdition (effectiveWatchdogEdition).
      watchdogEdition: data.agentEdition ?? null,
      updatedAt: now,
    };
    if (transitioningIntoSilent) {
      watchdogUpdates.mainAgentSilentSince = now;
    }

    let watchdogRowsUpdated: number | null = null;
    try {
      // #8318 §6.4: bound to the authenticated id + agent_id, so a watchdog
      // beat of a superseded install matches 0 rows after a reattach confirm.
      watchdogRowsUpdated = (await withDbTransaction(() => updateOwnDeviceRow(db, agent, watchdogUpdates))).length;
    } catch (err) {
      console.error('Failed to update watchdog status:', err);
    }
    // #8318 §6.4: the row changed hands after this beat authenticated (the
    // watchdog write has no status guard, so a 0-row write is that or a
    // vanished row). Same as the main beat below: no silence event, log row,
    // command claim or upgrade target for the retired install — the
    // stale-credential 401. Defence in depth: the bound read at the top of
    // the block already holds the row, so this should not fire.
    if (watchdogRowsUpdated === 0 && (await ownDeviceRowChangedHands(db, agent))) {
      console.warn('[heartbeat] stale watchdog beat: the device row changed hands after auth; refusing it', {
        deviceId: agent.deviceId,
        agentId,
      });
      return STALE_CALLER;
    }

    // Emit only on the silence→silent transition so subscribers (alerts,
    // webhooks) don't fire once per watchdog tick during the outage.
    // The clear-side event fires from the main-agent branch on recovery.
    // (#800 Layer C)
    if (transitioningIntoSilent) {
      publishEvent('device.main_agent_silent', device.orgId, {
        deviceId: device.id,
        hostname: device.hostname,
        mainAgentLastSeenAt: device.lastSeenAt?.toISOString() ?? null,
        watchdogStatus: data.watchdogState === 'FAILOVER' ? 'failover' : 'connected',
        silenceDurationSeconds: device.lastSeenAt
          ? Math.round((now.getTime() - device.lastSeenAt.getTime()) / 1000)
          : null,
      }, 'heartbeat-watchdog-branch', { priority: 'high', siteId: device.siteId }).catch((err) => {
        console.error('[heartbeat] device.main_agent_silent publish failed:', err);
      });
    }

    // #799 Layer B — record any non-zero main-agent restart activity into
    // agent_logs so on-call has a queryable trail of flap-loop scenarios.
    // Do not block the heartbeat path on logging failure.
    const restartCount = data.mainAgentRestartCount24h ?? 0;
    // watchdogState is part of the signature so a RECOVERING→FAILOVER
    // transition with unchanged counters still lands a trail row.
    const restartSignature = `${restartCount}|${data.flapDetected === true}|${data.mainAgentLastRestartAt ?? ''}|${data.watchdogState ?? ''}`;
    if (
      (restartCount > 0 || data.flapDetected === true) &&
      shouldLogWatchdogRestartActivity(device.id, restartSignature, now.getTime())
    ) {
      try {
        await withDbTransaction(() => db.insert(agentLogs).values({
          deviceId: device.id,
          orgId: device.orgId,
          timestamp: new Date(),
          level: data.flapDetected ? 'error' : 'warn',
          component: 'watchdog',
          message: data.flapDetected
            ? `Main agent restart flap detected (${restartCount} restarts in 24h)`
            : `Main agent restart activity: ${restartCount} in 24h`,
          fields: {
            count24h: restartCount,
            lastRestartAt: data.mainAgentLastRestartAt ?? null,
            flapDetected: data.flapDetected === true,
            watchdogState: data.watchdogState ?? null,
          },
          agentVersion: data.agentVersion,
        }));
        // Commit to the dedupe cache only after the row landed — a failed
        // insert must stay retryable on the next heartbeat.
        markWatchdogRestartActivityLogged(device.id, restartSignature, now.getTime());
      } catch (err) {
        console.error('Failed to write watchdog restart-activity log:', err);
      }
    }

    // Claim watchdog-targeted commands (marks as sent to prevent duplicate delivery).
    // #2774 — during an offboarding drain the claim narrows to self_uninstall
    // (targetRole 'agent' only carries it, so the watchdog claims nothing).
    // #3986 — the narrowing is now derived once on the agent context; passing
    // `undefined` here means unrestricted, so read the context value rather
    // than restating the ternary. A watchdog credential can only ever reach
    // this line via a TENANT drain: a device-remove drain admits `role==='agent'`
    // only (middleware/agentAuth.ts Layer 1b).
    const watchdogCommands = await claimPendingCommandsForDevice(
      { deviceId: device.id, agentId: agent.agentId, installIncarnation: agent.installIncarnation },
      10,
      'watchdog',
      agent?.claimTypeAllowlist
    );

    // #4072 — in FAILOVER the WATCHDOG is the binary that downloads (its own
    // self-update and the doUpdateAgent recovery path both run its updater),
    // so the edition gate keys on the watchdog's payload: data.agentVersion
    // is the watchdog's version here, and new watchdog builds report their
    // edition. A watchdog build that would refuse the served artifact edition
    // after download must not be offered it — the refusal just re-arms every
    // failover beat.
    //
    // A SILENT watchdog is NOT evidence of a self-host build the way a silent
    // main agent is: watchdog edition reporting first shipped alongside this
    // gate, so every older watchdog build is silent — including the hosted
    // fleet's, whose recovery path (#1104) must not be withheld.
    //
    // #4297 — this beat's payload IS the watchdog's own report, and it is what
    // watchdogUpdates just wrote to devices.watchdog_edition, so it goes in as
    // the watchdog edition. The stored column is deliberately NOT consulted
    // for a silent beat: it describes an earlier build, and this beat
    // supersedes it. effectiveWatchdogEdition then falls back to the device
    // row's agentEdition, written unconditionally from every MAIN-agent beat
    // — a stated degradation that assumes agent and watchdog install and
    // upgrade from the same lane. If both are silent (the stranded
    // pre-telemetry band), the version-band inference inside the predicate
    // takes over. Known imprecision of the fallback: a device whose main
    // agent already reports 'self-host' (transition-capable) but whose
    // watchdog is still an older silent self-host build gets a hosted offer
    // its watchdog refuses — failover-only, self-heals once the watchdog
    // catches up via the main branch.
    // Hoisted so the warn calls below print the value that actually DECIDED
    // (the fallback included) — logging the silent payload as "none" when the
    // stored edition drove the withhold would steer the operator to the wrong
    // remediation.
    const watchdogEditionForGate = effectiveWatchdogEdition({
      watchdogEdition: data.agentEdition,
      agentEdition: device.agentEdition,
    });
    const watchdogAcceptsServedEdition = agentAcceptsServedEdition({
      reportedEdition: watchdogEditionForGate,
      agentVersion: data.agentVersion,
    });

    // Check for watchdog upgrade. Honors the tenant's watchdog pin (issue
    // #2124) via the same resolver as the main path; fail-closed to no upgrade
    // when the pinned version has no build for this platform/arch.
    let watchdogUpgradeTo: string | undefined;
    const normalizedArch = normalizeAgentArchitecture(device.architecture);
    // `pinsResolved` guard: this recovery path is NOT gated by the update policy,
    // so on a pin-resolution failure it must withhold rather than fall back to
    // global latest (which would defeat a holdback pin). Self-heals next heartbeat.
    if (normalizedArch && pinsResolved) {
      try {
        const targetWatchdog = await resolvePinnedUpgradeTarget({
          component: 'watchdog',
          platform: device.osType,
          architecture: normalizedArch,
          pin: versionPins.watchdog,
          agentId,
          // #12169: gated, but not persisted from this branch (the main
          // agent's beat owns the device's withheld reason).
          deviceOs: { platform: device.osType, reportedOsVersion: data.osVersion ?? null, storedOsVersion: device.osVersion ?? null },
        });

        if (targetWatchdog && watchdogAcceptsServedEdition) {
          if (!data.agentVersion.startsWith('dev-')) {
            const cmp = compareAgentVersions(targetWatchdog, data.agentVersion);
            if (cmp > 0) {
              watchdogUpgradeTo = targetWatchdog;
            }
          }
        } else if (targetWatchdog) {
          warnEditionOfferWithheld({
            deviceId: device.id,
            role: 'watchdog',
            reportedEdition: watchdogEditionForGate,
            agentVersion: data.agentVersion,
          });
        }
      } catch (err) {
        console.error(`[agents] failed to evaluate watchdog upgrade target for ${agentId}:`, err);
      }
    }

    // #1104 — agent recovery via the watchdog. A live watchdog whose main
    // agent is wedged (silent past the #800 threshold) and behind the latest
    // release has no other recovery path: the watchdog's failover loop routes
    // an agent `upgradeTo` into doUpdateAgent(), which replaces the wedged
    // binary. Compute it off the device's RECORDED main-agent version
    // (`device.agentVersion`) — `data.agentVersion` in this branch is the
    // WATCHDOG's own version. Gated on `mainAgentSilent` so a healthy main
    // agent (which self-updates from its own heartbeat) and the watchdog never
    // both write the same binary.
    let agentUpgradeTo: string | undefined;
    if (
      mainAgentSilent &&
      normalizedArch &&
      device.agentVersion &&
      !device.agentVersion.startsWith('dev-') &&
      !watchdogAcceptsServedEdition
    ) {
      // #4072 — the ONLY recovery path for this wedged main agent is being
      // withheld by the edition gate. That leaves the device DOWN, so it must
      // be loudly observable — not folded into the routine withhold warn
      // (which may have fired weeks earlier from the upgrade branch, or never,
      // when no watchdog target resolves).
      warnEditionRecoveryWithheld({
        deviceId: device.id,
        reportedEdition: watchdogEditionForGate,
        agentVersion: data.agentVersion,
      });
    } else if (watchdogAcceptsServedEdition) {
      // Residual re-arm path (manual watchdog reinstall while the main agent
      // stays silent). The PRIMARY re-arm is any live main-agent beat — see
      // the main branch — because a main-agent beat both proves recovery and
      // is what refreshes lastSeenAt, ending mainAgentSilent.
      warnedEditionRecoveryWithheldDevices.delete(device.id);
    }
    if (
      mainAgentSilent &&
      normalizedArch &&
      pinsResolved &&
      // #4072 — the watchdog downloads the recovery binary, so ITS edition
      // capability gates this offer (not the wedged main agent's).
      watchdogAcceptsServedEdition &&
      device.agentVersion &&
      !device.agentVersion.startsWith('dev-')
    ) {
      try {
        // Recovery honors the tenant's agent pin (issue #2124): a wedged agent
        // is recovered TO the pinned version, not blindly to latest. Fail-closed
        // to no recovery if the pin has no build for this platform/arch.
        const targetAgent = await resolvePinnedUpgradeTarget({
          component: 'agent',
          platform: device.osType,
          architecture: normalizedArch,
          pin: versionPins.agent,
          agentId,
          // #12169: a recovery binary the Mac's OS is below is held too.
          deviceOs: { platform: device.osType, reportedOsVersion: data.osVersion ?? null, storedOsVersion: device.osVersion ?? null },
        });

        if (targetAgent && compareAgentVersions(targetAgent, device.agentVersion) > 0) {
          // Supported recovery targets need no episode read. Below-floor targets
          // require absence of an unresolved episode; isolate lookup faults in a savepoint.
          if (isolationAgentUpgradeGate(targetAgent, true).allow) {
            agentUpgradeTo = targetAgent;
          } else {
            try {
              const { findUnresolvedEpisode } = await import('../../services/networkIsolation/episodeStore');
              const unresolved = await withDbTransaction(() => findUnresolvedEpisode(
                db as unknown as import('../../services/networkIsolation/episodeStore').EpisodeTx, device.id,
              ));
              if (isolationAgentUpgradeGate(targetAgent, unresolved !== null).allow) agentUpgradeTo = targetAgent;
            } catch (err) {
              console.error('[heartbeat] watchdog recovery isolation lookup failed', { deviceId: device.id, orgId: device.orgId });
              captureException(err, undefined, { phase: 'isolation_watchdog_upgrade_lookup', deviceId: device.id, orgId: device.orgId });
            }
          }
        }
      } catch (err) {
        console.error(`[agents] failed to evaluate watchdog-branch agent recovery target for ${agentId}:`, err);
      }
    }

    // #2414 — decrypt just-in-time; a command whose payload fails decryption is
    // released back to `pending` (not stranded as `sent`) while its siblings
    // still deliver.
    //
    // #3409 PR4c-2 — hand the gate the capability THIS beat reported rather
    // than letting it re-read the column: the watchdog branch returns before
    // the device update at all, so the stored value here is always from an
    // earlier beat.
    return c.json({
      commands: await prepareClaimedCommandsForDelivery(watchdogCommands, {
        reportedScriptSecretEnvVersion: normalizeReportedScriptSecretEnvVersion(
          data.securityCapabilities?.scriptSecretEnvVersion,
        ),
      }),
      containment: { networkIsolation: null },
      watchdogUpgradeTo,
      upgradeTo: agentUpgradeTo,
    });
  }

  const assistState = {
    assistPrincipalProtocolVersion: data.securityCapabilities?.assistPrincipalProtocolVersion === 1 ? 1 : 0,
    assistIdentityEnforcedAt: device.assistIdentityEnforcedAt,
  };
  const assistMintAllowed = deviceMayMint(assistState, agent.partnerId);
  const deviceUpdates: Record<string, unknown> = {
    assistPrincipalProtocolVersion: assistState.assistPrincipalProtocolVersion,
    ...(shouldEnforceAssistIdentity(assistState, agent.partnerId) ? { assistIdentityEnforcedAt: new Date() } : {}),
    lastSeenAt: new Date(),
    status: 'online',
    agentVersion: data.agentVersion,
    lastUser: data.lastUser ?? null,
    uptimeSeconds: data.uptime ?? null,
    // OS-level pending-reboot flag. Absent (old agents) means false — the
    // conservative default — and writing unconditionally lets the flag
    // self-clear on the first post-reboot heartbeat.
    pendingReboot: data.pendingReboot ?? false,
    // Wave 6 Task 4 (security remediation) — outbound-network-policy
    // capability handshake. Written UNCONDITIONALLY every heartbeat (not
    // sticky): only the recognized integer version 1 is ever recorded as
    // anything other than 0, so an old agent (object omitted entirely) — or
    // a downgrade FROM a capable build back to an old one — correctly
    // reports back down to 0 rather than leaving a stale capability claim
    // that Task 5's dispatch gate would wrongly trust.
    networkIsolationVersion: data.securityCapabilities?.networkIsolationVersion ?? 0,
    networkIsolationMechanism: data.securityCapabilities?.networkIsolationMechanism ?? null,
    networkIsolationUnsupportedReason: data.securityCapabilities?.networkIsolationUnsupportedReason ?? null,
    networkIsolationReady: data.securityCapabilities?.networkIsolationReady ?? false,
    networkIsolationDeadMan: data.securityCapabilities?.networkIsolationDeadMan === true,
    outboundNetworkPolicyVersion: data.securityCapabilities?.outboundNetworkPolicyVersion === 1 ? 1 : 0,
    // #3409 PR4 — same non-sticky contract as the line above: written every
    // beat so a downgrade is detected. PR4c re-checks this at CLAIM time too,
    // not only at enqueue, because an offline-queued command can be claimed
    // after the agent downgraded.
    scriptSecretEnvVersion: normalizeReportedScriptSecretEnvVersion(data.securityCapabilities?.scriptSecretEnvVersion),
    // Device-control capability claims are same-heartbeat, non-sticky truth.
    // Never union with stored values or infer support from agentVersion.
    peripheralPolicyProtocolVersion: normalizePeripheralPolicyProtocolVersion(
      data.securityCapabilities?.peripheralPolicyProtocolVersion,
    ),
    rollbackProtocolVersion: normalizeRollbackProtocolVersion(
      data.securityCapabilities?.rollbackProtocolVersion,
    ),
    pamLifetimeProtocolVersion: normalizePamLifetimeProtocolVersion(
      data.securityCapabilities?.pamLifetimeProtocolVersion,
    ),
    pamReconciliationResetProtocolVersion: data.securityCapabilities?.pamReconciliationResetProtocolVersion === 1 ? 1 : 0,
    pamUserNotifyProtocolVersion: normalizePamUserNotifyProtocolVersion(
      data.securityCapabilities?.pamUserNotifyProtocolVersion,
    ),
    // Revocation-lease capability, same non-sticky contract: rewritten every
    // beat so an agent DOWNGRADE stops the dispatch gate trusting a stale claim
    // and desktop sessions are refused again until the agent is back.
    revocationLeaseProtocolVersion: normalizeRevocationLeaseProtocolVersion(
      data.securityCapabilities?.revocationLeaseProtocolVersion,
    ),
    // Desktop fence capability, same non-sticky contract.
    desktopFenceProtocolVersion: normalizeDesktopFenceProtocolVersion(
      data.securityCapabilities?.desktopFenceProtocolVersion,
    ),
    // Consent/notification prompt capability, same non-sticky contract: an
    // agent that stops reporting it self-heals back to 0 so a policy
    // requiring consent is refused again rather than trusting a stale claim.
    consentPromptProtocolVersion: normalizeConsentPromptProtocolVersion(
      data.securityCapabilities?.consentPromptProtocolVersion,
    ),
    // Workload inventory capability (#3834), same non-sticky contract: an
    // agent that stops reporting it self-heals back to 0.
    workloadInventoryProtocolVersion: normalizeWorkloadInventoryProtocolVersion(
      data.securityCapabilities?.workloadInventoryProtocolVersion,
    ),
    // #8318 §6.2 — rebind capability, same non-sticky contract: a downgrade
    // reports back down to 0, which also stops the `rebind` directive.
    rebindProtocolVersion: normalizeRebindProtocolVersion(
      data.securityCapabilities?.rebindProtocolVersion,
    ),
    // Migration-banner Task 2 — self-reported install edition + migration
    // flag. Written UNCONDITIONALLY every heartbeat, mirroring
    // outboundNetworkPolicyVersion above: an agent that stops reporting these
    // (old build, or a build that no longer believes migration is required)
    // must self-heal back to the default rather than leaving a stale value.
    agentEdition: data.agentEdition ?? null,
    migrationRequired: data.migrationRequired ?? false,
    // Task 5 (#2764) — a live heartbeat is proof the agent is still installed,
    // so it unconditionally clears any uninstall-intent stamp left by a prior
    // /uninstall-intent call (aborted uninstall, or a reinstall on the same
    // device row). Written every beat, sticky or not — this is the cheapest
    // correct form and self-heals the reaper's decommission window without
    // needing to first check whether a stamp is even present.
    uninstallIntentAt: null,
    updatedAt: new Date()
  };
  // Backup helper protocols (brokered read, snapshot integrity, brokered
  // write), same non-sticky contract when the agent reports a value: a helper
  // downgrade (or an agent that stops reporting them) reads as 0 on the next
  // beat, so restore commands stop receiving storage sessions. An explicit
  // null (the agent's probe of its helper got no answer) keeps a positive
  // last-known value unless this beat's helper version predates that
  // protocol, and otherwise leaves the device unreported; it is never written
  // as 0 (services/backupHelperProtocols.ts).
  for (const [field, normalize] of [
    ['backupReadProtocolVersion', normalizeBackupReadProtocolVersion],
    ['backupIntegrityProtocolVersion', normalizeBackupIntegrityProtocolVersion],
    ['backupWriteProtocolVersion', normalizeBackupWriteProtocolVersion],
  ] as const) {
    const value = backupHelperProtocolColumnWrite(data[field], device[field], normalize, {
      helperPredatesProtocol: backupHelperVersionPredates(data.backupVersion, BACKUP_HELPER_PROTOCOL_MIN_VERSION[field]),
    });
    if (value !== undefined) deviceUpdates[field] = value;
  }
  // Hyper-V checkpoint capability (#13125 W05a): written on every beat. A
  // null beat writes NULL and never keeps a stored positive value; an absent
  // field (older agent or helper) writes 0.
  deviceUpdates.backupHypervCheckpointProtocolVersion = hypervCheckpointProtocolColumnWrite(
    data.backupHypervCheckpointProtocolVersion,
  );

  const seedCapability = backupSeedProtocolColumnWrite(data.backupSeedProtocolVersion, data.backupSeedAutoSlice);
  deviceUpdates.backupSeedProtocolVersion = seedCapability;
  deviceUpdates.backupManifestProtocolVersion = manifestProtocolColumnWrite(data.backupManifestProtocolVersion);

  // #6449 — persist the edition-gate withhold on the device row so stranded
  // devices are visible in the UI (the log/Sentry above are once per process
  // for the whole fleet). Same predicate + same beat-payload inputs as the
  // offer gate further down. Written ONLY on a state transition (compared to
  // the row this beat already loaded), so a steady-state beat — withheld or
  // healthy — adds no column write to the hot path; `since` therefore holds
  // when the episode began, not the last beat.
  //
  // #12169: two writers share this column. This one owns ONLY
  // `edition_unconfirmed`: it sets it (the edition reason wins over a
  // minimum-OS hold, since no offer resolves at all while it applies) and
  // clears only its own code, never an `os_*` hold, which the main branch
  // writes after the targets resolve (see osHoldReasonForBeat).
  const editionWithheld = Boolean(
    normalizeAgentArchitecture(device.architecture) &&
    !agentAcceptsServedEdition({ reportedEdition: data.agentEdition, agentVersion: data.agentVersion }),
  );
  const storedWithheldReason = device.updateOfferWithheldReason ?? null;
  if (editionWithheld && storedWithheldReason !== EDITION_OFFER_WITHHELD_REASON) {
    deviceUpdates.updateOfferWithheldReason = EDITION_OFFER_WITHHELD_REASON;
    deviceUpdates.updateOfferWithheldSince = new Date();
  } else if (!editionWithheld && storedWithheldReason === EDITION_OFFER_WITHHELD_REASON) {
    deviceUpdates.updateOfferWithheldReason = null;
    deviceUpdates.updateOfferWithheldSince = null;
  }

  // #4073 — close the update-attempt record (stamped by the WS update_status
  // message before every self-update attempt) once this beat reports the
  // target version or newer. Written only when a record is open, so healthy
  // devices add no column write. A record left open is the stuck-update
  // signal (isAgentUpdateStuck); an unparseable version compares equal and
  // closes it, so the signal never fires on a version we cannot judge.
  if (
    device.updateAttemptTargetVersion &&
    compareAgentVersions(data.agentVersion, device.updateAttemptTargetVersion) >= 0
  ) {
    deviceUpdates.updateAttemptTargetVersion = null;
    deviceUpdates.updateAttemptStartedAt = null;
    deviceUpdates.updateAttemptLastAt = null;
    deviceUpdates.updateAttemptCount = null;
  }

  // #8869 — ECH telemetry: counters only (no persistence). Absent = not counted.
  if (data.echActive !== undefined) recordAgentHeartbeatEch(data.echActive);
  if (data.filterSignatureSeenAt !== undefined) recordAgentFilterSignatureReport();

  // #6925 — persist the agent's Breeze Assist install problem ("enabled but
  // not installed, no server offer", or an abandoned install) so it shows on
  // the device page and device list instead of one agent-side log line.
  // Absent = no problem (the agent omits the field when healthy, and older
  // agents never send it), so a stale value self-clears. Same state-change-only
  // write as #6449 above: steady-state beats add no column write.
  const helperInstallIssue = data.helperInstallIssue ?? null;
  if ((device.helperInstallIssue ?? null) !== helperInstallIssue) {
    deviceUpdates.helperInstallIssue = helperInstallIssue;
    deviceUpdates.helperInstallIssueSince = helperInstallIssue ? new Date() : null;
  }

  // #8608 — log-shipping health (#8406). Classified per beat, persisted ONLY on
  // a state change against the `device` row this beat already loaded, so
  // steady-state beats add zero keys to this single UPDATE. Absent = the agent
  // does not report it (old agent / downgrade) -> reset to unknown; a malformed
  // object changes nothing (neither clears nor extends an episode).
  Object.assign(deviceUpdates, planLogShippingWrite(device, parseLogShipping(data.logShipping), new Date()));

  // #8620 — watchdog install health (#8618). Same contract as above: the plan
  // is compared to the already-loaded `device` row, so a steady-state beat adds
  // zero keys. Absent = healthy/unreported -> cleared; malformed = no change.
  Object.assign(
    deviceUpdates,
    planWatchdogInstallWrite(device, parseWatchdogInstall(data.watchdogInstall), new Date()),
  );

  // #8868 — control-plane block episode. Planned against the already-loaded
  // `device` row: no extra query, and keys are added to this beat's single
  // UPDATE only on a transition (new/changed episode, ECH flip, clear, stale)
  // or at most hourly while an episode stays active. Absent or malformed =
  // never sets or clears; an active record goes stale after 2 h of beats
  // without a valid one. A malformed object is counted (never logged with
  // its values) so contract drift between agent and API is visible.
  const controlPlaneBlock = parseControlPlaneBlock(data.controlPlaneBlock);
  if (controlPlaneBlock.status !== 'absent') recordAgentControlPlaneBlockReport(controlPlaneBlock.status);
  Object.assign(
    deviceUpdates,
    planControlPlaneBlockWrite(device, controlPlaneBlock, data.echActive, new Date()),
  );

  // Learned networks (#12369 W01b, spec §8.1). The planner is pure and runs on the locked `device` row, so a beat
  // without the field, or with an unchanged report, costs no statement here: an unchanged report only folds its
  // confirmation into this beat's single device UPDATE. Only a changed report writes the learned tables, in its own
  // savepoint with the catch outside it, so a learner failure never fails or rolls back the heartbeat; its device
  // fields are merged only after that savepoint committed, so the next beat retries. The parked and watchdog paths
  // returned above. A removed device (status decommissioned, inside its uninstall drain) still beats, but the device
  // write below matches no row for it, so it is treated as carrying no report: it must not learn, and an apply whose
  // digest is never stored would repeat on every beat.
  const attachmentsAt = new Date();
  const attachmentsRaw = device.status === 'decommissioned' || device.status === 'quarantined'
    ? undefined
    : data.networkAttachmentsV1;
  const attachmentPlan = planNetworkAttachmentIngest(device, attachmentsRaw,
    getTrustedClientIpOrUndefined(c) ?? null, attachmentsAt);
  if (attachmentPlan.kind === 'apply') {
    try {
      await withDbTransaction(() =>
        applyNetworkAttachmentChange({ id: device.id, orgId: device.orgId }, attachmentPlan, attachmentsAt));
      Object.assign(deviceUpdates, attachmentPlan.deviceFields);
      recordNetworkAttachmentReport('apply');
    } catch (err) {
      console.error('[heartbeat] learned network ingest failed', {
        deviceId: device.id, orgId: device.orgId, error: err instanceof Error ? err.name : typeof err,
      });
      captureException(err, undefined, { phase: 'learned_network_ingest', deviceId: device.id, orgId: device.orgId });
      recordNetworkAttachmentReport('apply_failed');
    }
  } else if (attachmentPlan.kind === 'confirm') {
    Object.assign(deviceUpdates, attachmentPlan.deviceFields);
    recordNetworkAttachmentReport('confirm');
  } else if (attachmentPlan.reason !== 'absent') {
    recordNetworkAttachmentReport(attachmentPlan.reason);
    if (attachmentPlan.reason === 'capture_time_out_of_bounds') {
      noteCaptureTimeSkew(device.id, attachmentsRaw, attachmentsAt);
    }
  }

  // #800 Layer C — recovery side. If the asymmetry detector previously
  // set mainAgentSilentSince (watchdog kept reporting while we went
  // dark), clear it now that the main agent is heartbeating again. No
  // event emitted on the clear path — the natural `device.online`/
  // status flip already conveys the recovery to subscribers.
  if (device.mainAgentSilentSince) {
    deviceUpdates.mainAgentSilentSince = null;
  }

  // Only update deviceRole if agent provides one, current source is 'auto',
  // and it actually differs. The agent sends deviceRole on EVERY heartbeat and
  // 'auto' is the fleet-wide default, so without the inequality check every
  // steady-state heartbeat would look like a filterable change and trigger a
  // dynamic-group re-evaluation (#4630 review).
  //
  // A flip INTO or OUT OF a privileged role (server/DC-style dynamic-group
  // targeting, per-role contract lines) is agent-reported and
  // server-unverified, so it is not auto-applied: the stored role is left
  // as-is and the claim is recorded for review instead, once per change rather
  // than once per beat. A report of `unknown` keeps a real stored role and
  // records nothing. Re-enrollment applies
  // the same rule (services/agentReportedDeviceRole.ts).
  const roleOutcome = resolveAgentReportedDeviceRole(device, data.deviceRole);
  if (roleOutcome.kind === 'apply') {
    deviceUpdates.deviceRole = roleOutcome.deviceRole;
  } else if (roleOutcome.kind === 'withheld') {
    recordWithheldAgentReportedRole(c, {
      orgId: agent.orgId,
      deviceId: device.id,
      agentId: agent.agentId,
      from: roleOutcome.from,
      reported: roleOutcome.reported,
    });
  }

  // Keep devices.watchdog_version fresh from the main agent's heartbeat (#1802).
  // Previously only watchdog FAILOVER heartbeats wrote it, so a recovered,
  // healthy watchdog (back to monitoring, no longer failover-heartbeating) left
  // the dashboard showing the OLD version. Old agents omit the field (undefined)
  // — leave the stored value untouched in that case.
  if (data.watchdogVersion) {
    deviceUpdates.watchdogVersion = data.watchdogVersion;
    // #4297 — devices.watchdog_edition is the watchdog's own report about the
    // build at watchdog_version. A different installed version (an upgrade,
    // rollback or reinstall through the main agent) means that report no
    // longer describes the binary on disk, so drop it and let readers fall
    // back to agentEdition until the watchdog next reports. No race with a
    // concurrent watchdog beat: both beats take the row's FOR NO KEY UPDATE
    // lock as their first statement (selectOwnDeviceRowForUpdate, above) and
    // hold it to commit, so `device.watchdogVersion` here is the committed
    // value this write replaces.
    if (data.watchdogVersion !== device.watchdogVersion) {
      deviceUpdates.watchdogEdition = null;
    }
  }

  // Keep devices.backup_version fresh from the agent's heartbeat, mirroring
  // watchdog_version above. Absent (old agent, or breeze-backup not installed)
  // leaves the stored value untouched.
  if (data.backupVersion) {
    deviceUpdates.backupVersion = data.backupVersion;
  }

  // Persist the installed Breeze Assist helper version (#6751) — it was read
  // for helperUpgradeTo below and then discarded, so a helper stuck behind the
  // promoted release was invisible. Written only on change: helperVersion is a
  // filter field, and an unconditional write would make every heartbeat look
  // like a filterable change (dynamic-group re-evaluation below). Absent (old
  // agent, or helper not installed) leaves the stored value untouched.
  if (data.helperVersion && data.helperVersion !== device.helperVersion) {
    deviceUpdates.helperVersion = data.helperVersion;
  }

  // Rollback protocol v1 agents must replace this as a complete snapshot on
  // every heartbeat. Missing inventory from a claiming agent clears prior
  // truth so authorization fails closed instead of trusting stale components.
  if (data.securityCapabilities?.rollbackProtocolVersion === 1) {
    deviceUpdates.rollbackComponentVersions = data.rollbackComponentVersions ?? null;
  }

  // #2288 — active control-plane URL. Absent (old agent) leaves the stored
  // value untouched; a malformed value is dropped, never a heartbeat failure.
  // http(s) only: this is agent-reported telemetry that gets echoed into the
  // web UI, so exotic-but-parseable schemes (javascript:, file:, data:) are
  // rejected too. The drop is logged — a real agent only ever reports the
  // URL it just POSTed to, so garbage here means an agent-side bug.
  if (data.serverUrl) {
    try {
      const parsed = new URL(data.serverUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        deviceUpdates.agentServerUrl = data.serverUrl;
      } else {
        console.warn(`[heartbeat] dropping non-http(s) serverUrl from device ${agent.deviceId}`);
      }
    } catch {
      console.warn(`[heartbeat] dropping malformed serverUrl from device ${agent.deviceId}`);
    }
  }

  // Orthogonal virtualization attribute (issue #1387). Old agents omit
  // isVirtual entirely (undefined) — leave the stored value untouched in that
  // case. A present value (true/false) is authoritative; the platform is
  // cleared when the agent reports virtual=false or sends no platform, so a
  // box that stops reporting a hypervisor doesn't keep a stale platform.
  if (data.isVirtual !== undefined) {
    deviceUpdates.isVirtual = data.isVirtual;
    deviceUpdates.virtualizationPlatform = data.isVirtual
      ? (data.virtualizationPlatform ?? null)
      : null;
  }

  // Scheduled-restart status from the agent's RebootManager (#3207 W5).
  //
  // Three-way, matching the wire contract in schemas.ts:
  //   undefined -> no news. A pre-#3207 agent omits `rebootStatus` entirely,
  //                and the whole point of the isVirtual-style `!== undefined`
  //                guard is that such an agent must not wipe a live schedule
  //                out of the console on its next beat.
  //   null      -> news: nothing is scheduled any more. Clear all five.
  //   object    -> store the snapshot as a unit.
  //
  // The snapshot is written whole rather than column-by-column against the
  // stored row. This UPDATE already fires on every heartbeat (lastSeenAt /
  // status / updatedAt are unconditional above) and none of these columns is
  // indexed, so re-assigning an unchanged value costs no extra tuple, no extra
  // WAL record and no index maintenance — while a per-column diff would add
  // Date-vs-Date comparison hazards for nothing. The one case worth skipping is
  // the steady state, below: the overwhelming majority of the fleet has no
  // restart scheduled and reports null forever, so a device whose columns are
  // ALREADY clear contributes nothing to the SET list at all.
  if (data.rebootStatus === null) {
    const alreadyClear = [
      device.rebootScheduledAt,
      device.rebootDeadline,
      device.rebootSource,
      device.rebootDeferralsUsed,
      device.rebootMaxDeferrals,
    ].every((stored) => stored === null || stored === undefined);
    if (!alreadyClear) {
      deviceUpdates.rebootScheduledAt = null;
      deviceUpdates.rebootDeadline = null;
      deviceUpdates.rebootSource = null;
      deviceUpdates.rebootDeferralsUsed = null;
      deviceUpdates.rebootMaxDeferrals = null;
    }
  } else if (data.rebootStatus !== undefined) {
    deviceUpdates.rebootScheduledAt = new Date(data.rebootStatus.scheduledAt);
    deviceUpdates.rebootDeadline = data.rebootStatus.deadline
      ? new Date(data.rebootStatus.deadline)
      : null;
    deviceUpdates.rebootSource = data.rebootStatus.source ?? null;
    deviceUpdates.rebootDeferralsUsed = data.rebootStatus.deferralsUsed ?? null;
    deviceUpdates.rebootMaxDeferrals = data.rebootStatus.maxDeferrals ?? null;
  }

  // Update hostname/OS version when agent reports changes
  if (data.hostname && data.hostname !== device.hostname) {
    deviceUpdates.hostname = data.hostname;
  }
  if (data.osVersion && data.osVersion !== device.osVersion) {
    deviceUpdates.osVersion = data.osVersion;
  }
  if (data.osBuild !== undefined && data.osBuild !== device.osBuild) {
    deviceUpdates.osBuild = data.osBuild;
  }
  // NOTE: truthy guard — a device that STOPS reporting a mode (agent
  // downgrade, host no longer RDS) keeps its last stored value forever.
  // devices.helper_lifecycle_mode is therefore a HINT for the web UI's
  // session pickers, never an authorization gate: a stale 'on-demand' just
  // shows a picker whose live session fetch still returns the truth.
  if (data.helperLifecycleMode && data.helperLifecycleMode !== device.helperLifecycleMode) {
    deviceUpdates.helperLifecycleMode = data.helperLifecycleMode;
  }
  if (data.tccPermissions) {
    deviceUpdates.tccPermissions = data.tccPermissions;
  }
  if (data.desktopAccess) {
    deviceUpdates.desktopAccess = data.desktopAccess;
  }
  if (data.isHeadless !== undefined) {
    // On Windows and macOS, the agent runs as a service/daemon but the machine
    // still has interactive user sessions with displays. The session broker +
    // helper handles Session 0 / LaunchDaemon limitations. Only trust the
    // agent's headless flag on Linux where it checks for graphical sessions.
    const osType = data.osType ?? device.osType;
    if (osType === 'windows' || osType === 'macos' || osType === 'darwin') {
      deviceUpdates.isHeadless = false;
    } else {
      deviceUpdates.isHeadless = data.isHeadless;
    }
  }
  if (data.battery) {
    // Store the latest power snapshot, stamping the server-side receive time as
    // "last reported". Only set fields the agent actually sent so a real 0
    // (0% charge, 0 minutes) is distinct from "not reported" (absent). An old
    // agent omits `battery` entirely, so we never clobber the last snapshot.
    // Typed literal (deviceUpdates is Record<string, unknown>) so the stored
    // shape is checked against BatteryStatus at this — the only — write site.
    const battery: BatteryStatus = {
      present: data.battery.present,
      ...(data.battery.percent !== undefined ? { percent: data.battery.percent } : {}),
      ...(data.battery.chargingState !== undefined ? { chargingState: data.battery.chargingState } : {}),
      ...(data.battery.pluggedIn !== undefined ? { pluggedIn: data.battery.pluggedIn } : {}),
      ...(data.battery.timeRemainingMinutes !== undefined ? { timeRemainingMinutes: data.battery.timeRemainingMinutes } : {}),
      ...(data.battery.timeToFullMinutes !== undefined ? { timeToFullMinutes: data.battery.timeToFullMinutes } : {}),
      reportedAt: new Date().toISOString(),
    };
    deviceUpdates.batteryStatus = battery;
  }

  // Bare-metal recovery W04a: the rebuild engine writes a one-time marker
  // (recoveryId + nonce) into the restored disk before reboot; the agent
  // sends it on every heartbeat until acked. A nonce match while the
  // recovery is in {restoring, validated, rebooted} completes the check-in
  // (the console may lose the network before ever posting `rebooted`); a
  // match on an already `checked_in` recovery just re-acks idempotently so
  // the agent can safely delete its local marker file. Comparison is
  // timing-safe since the nonce is effectively a bearer credential for this
  // one-time completion.
  let recoveryMarkerAck = false;
  if (data.recoveryMarker) {
    const marker = data.recoveryMarker;
    const [rec] = await db
      .select()
      .from(bareMetalRecoveries)
      .where(and(
        eq(bareMetalRecoveries.id, marker.recoveryId),
        eq(bareMetalRecoveries.deviceId, device.id),
        eq(bareMetalRecoveries.orgId, agent.orgId),
      ))
      .limit(1);
    const nonceOk = rec !== undefined && timingSafeEqualHex(rec.nonceHash, hashRecoveryNonce(marker.nonce));
    if (rec && nonceOk && rec.status === 'checked_in') {
      recoveryMarkerAck = true;
    } else if (rec && nonceOk && rec.identity === 'original' && ['restoring', 'validated', 'rebooted'].includes(rec.status)) {
      const checkedInNow = new Date();
      // #5876: guarded transition — only the heartbeat that wins it records the
      // recovery on the device and creates the reliability baseline marker.
      // identity='original' stays in the predicate: a 'new'-identity recovery
      // is a different machine. Losing the race still acks: the recovery IS
      // checked in.
      const [won] = await db.update(bareMetalRecoveries).set({
        status: 'checked_in',
        checkedInAt: checkedInNow,
        rebootedAt: rec.rebootedAt ?? checkedInNow,
        updatedAt: checkedInNow,
      }).where(and(
        eq(bareMetalRecoveries.id, rec.id),
        eq(bareMetalRecoveries.identity, 'original'),
        inArray(bareMetalRecoveries.status, ['restoring', 'validated', 'rebooted']),
      )).returning({ id: bareMetalRecoveries.id });
      recoveryMarkerAck = true;
      if (won) {
        refreshReadinessAfterRecovery(agent.orgId, device.id);
        deviceUpdates.recoveredAt = checkedInNow;
        deviceUpdates.recoveredFromSnapshotId = rec.snapshotId;
        writeAuditEvent(c, {
          orgId: agent.orgId,
          action: 'bmr.recovery.checked_in',
          resourceType: 'bare_metal_recovery',
          resourceId: rec.id,
          result: 'success',
          details: { deviceId: device.id, snapshotId: rec.snapshotId, from: rec.status },
        });
        // The marker is a side effect of the check-in, not part of it: it runs
        // in its own savepoint so a scorer/SQL failure rolls back only the
        // marker and can never 500 the heartbeat or undo the check-in (which
        // would leave the agent resending its marker forever).
        try {
          const baseline = await withDbTransaction(() => createReliabilityBaseline({
            device: { id: device.id, orgId: agent.orgId, deviceRole: device.deviceRole ?? null, enrolledAt: device.enrolledAt ?? null },
            reason: 'reimaged',
            baselineAt: checkedInNow,
            note: null,
            source: 'bare_metal_recovery',
            sourceRef: rec.id,
            createdBy: null,
            recompute: false,
          }));
          if (baseline) {
            // actorType 'system' (actorId resolves to the nil system actor) so
            // the device activity feed, which hides agent-actor rows, shows it.
            writeAuditEvent(c, {
              orgId: agent.orgId,
              actorType: 'system',
              action: 'device.reliability.baseline_set',
              resourceType: 'device',
              resourceId: device.id,
              details: { baselineId: baseline.id, reason: 'reimaged', source: 'bare_metal_recovery', recoveryId: rec.id },
              result: 'success',
            });
            const deviceId = device.id;
            runAfterDbContextExit('reliability-baseline-recompute', () =>
              enqueueDeviceReliabilityComputation(deviceId, { dedupeKey: `bmr-${rec.id}` }).catch((err) => {
                // The marker is committed but the score stays pre-marker until the next scan.
                console.error('[heartbeat] reliability recompute enqueue failed', { deviceId, err });
                captureException(err);
              }));
          }
        } catch (err) {
          console.error('[heartbeat] failed to place reliability baseline marker for recovery', { deviceId: device.id, recoveryId: rec.id, err });
          captureException(err);
        }
      }
    } else {
      writeAuditEvent(c, {
        orgId: agent.orgId,
        action: 'bmr.recovery.checked_in',
        resourceType: 'bare_metal_recovery',
        resourceId: marker.recoveryId,
        result: 'failure',
        details: {
          deviceId: device.id,
          reason: !rec ? 'not_found' : !nonceOk ? 'nonce_mismatch' : `status_${rec.status}`,
        },
      });
    }
  }

  // #8206 — record which ownership epoch's identity the agent has loaded, so
  // PAM dispatch (jobs/pamActuationWorker.ts) waits until the agent holds the
  // identity of the row's current epoch. Rides this beat's existing guarded
  // UPDATE (one write per beat at most, none when nothing advances). The SQL is
  // monotonic and bounded by the row's epoch at write time, so a concurrent
  // move or a stale snapshot can neither lower the ack nor push it past the row.
  const identityEpochAck = agentIdentityEpochAckToRecord(data.reportedIdentity, {
    id: device.id,
    orgId: device.orgId,
    ownershipEpoch: device.ownershipEpoch,
    agentIdentityEpochAck: device.agentIdentityEpochAck ?? null,
  });
  if (identityEpochAck !== null) {
    deviceUpdates.agentIdentityEpochAck = agentIdentityEpochAckUpdateSql(identityEpochAck);
  }

  // agentAuthMiddleware 403s quarantined devices and every decommissioned
  // device EXCEPT one inside the #3986 device-remove uninstall drain, but a
  // decommission landing mid-request (between the auth fetch and this write)
  // would be silently flipped back to 'online' (#2230). Mirrors
  // TERMINAL_DEVICE_STATUSES in routes/agentWs.ts.
  //
  // #3986 — this guard is now load-bearing for the drain, not just a mid-request
  // race backstop: it is what keeps a draining removed device reading as
  // "Removed" (0 rows matched -> no status flip, no lastSeenAt bump, no
  // state-change audit) if it ever reaches this write. Never relax it to admit
  // draining devices.
  //
  // `.returning` reports whether the guarded write actually took effect: a
  // terminal-status device matches 0 rows, so `updatedRows` is empty and the
  // state-transition audit below is skipped (finding #10 — never audit a write
  // that the guard rejected).
  //
  // #8318 §6.4: through updateOwnDeviceRow, so the write is also bound to the
  // agent_id this beat authenticated as. A beat the previous install sent just
  // before a reattach confirm matches 0 rows, exactly like a terminal-status
  // row, and records no phantom transition.
  const updatedRows = await updateOwnDeviceRow(db, agent, deviceUpdates, {
    where: notInArray(devices.status, ['decommissioned', 'quarantined']),
    returning: {
      id: devices.id,
      // One indexed existence check on the already locked device's write. A
      // legacy device without issuances needs no credential-cleanup transaction.
      hasAssistIssuances: sql<boolean>`exists (select 1 from helper_principal_tokens
        where device_id = ${device.id} and revoked_at is null and expires_at > now())`,
    },
  });

  // #8318 §6.4: a 0-row write is either the terminal-status guard (the row
  // still carries this caller's agent_id: carry on exactly as before) or a
  // stale caller — a reattach confirm or an in-place re-enroll gave the row to
  // another install after this beat authenticated. Nothing after this point
  // belongs to a stale caller: no metrics, IP history, child syncs or audit on
  // the new install's row, and no configuration, upgrade or rotation
  // instructions for the retired one. It gets the stale-credential 401 agent
  // auth gives a token that no longer matches. Defence in depth: the bound
  // read at the top of the block already refused a stale beat and holds the
  // row until commit, so only the terminal-status half is expected here.
  if (updatedRows.length === 0 && (await ownDeviceRowChangedHands(db, agent))) {
    console.warn('[heartbeat] stale beat: the device row changed hands after auth; refusing it', {
      deviceId: agent.deviceId,
      agentId,
    });
    return STALE_CALLER;
  }

  // Durable audit of security-relevant device state transitions (finding #10).
  // The heartbeat mutates several security-relevant fields but previously left
  // no persisted trail — only transient Redis pub/sub. This is a high-volume
  // endpoint, so we emit at most ONE `agent.heartbeat.state_change` event per
  // beat, carrying only fields that GENUINELY changed. Routine/noisy fields
  // (lastSeenAt, metrics, uptime, agentVersion, pendingReboot, lastUser) are
  // deliberately excluded so a steady-state heartbeat produces NO audit. Gated
  // on `updatedRows.length` so a guard-rejected (terminal-status) write never
  // records a phantom transition.
  if (updatedRows.length > 0) {
    const changes: Array<{ field: string; before: unknown; after: unknown }> = [];

    // offline→online (status is always written as 'online' here; audit only the
    // transition FROM a non-online value).
    if (device.status !== 'online') {
      changes.push({ field: 'status', before: device.status ?? null, after: 'online' });
    }
    // hostname — deviceUpdates.hostname is set only when it differs (see above),
    // so its presence already means a genuine change.
    if (deviceUpdates.hostname !== undefined) {
      changes.push({ field: 'hostname', before: device.hostname ?? null, after: deviceUpdates.hostname });
    }
    // agentServerUrl / tccPermissions / desktopAccess are written unconditionally
    // when reported, so compare against the pre-update snapshot to avoid auditing
    // an unchanged re-report. tcc/desktop MUST use the semantic comparators, not
    // a JSON diff: their `checkedAt` moves on every beat, and a raw diff chained
    // one audit row per macOS/Linux device per heartbeat (#4340).
    if (deviceUpdates.agentServerUrl !== undefined && deviceUpdates.agentServerUrl !== device.agentServerUrl) {
      changes.push({ field: 'agentServerUrl', before: device.agentServerUrl ?? null, after: deviceUpdates.agentServerUrl });
    }
    if (
      deviceUpdates.tccPermissions !== undefined &&
      tccPermissionsMeaningfullyChanged(device.tccPermissions, deviceUpdates.tccPermissions as TCCPermissions)
    ) {
      changes.push({ field: 'tccPermissions', before: device.tccPermissions ?? null, after: deviceUpdates.tccPermissions });
    }
    if (
      deviceUpdates.desktopAccess !== undefined &&
      desktopAccessMeaningfullyChanged(device.desktopAccess, deviceUpdates.desktopAccess as DesktopAccessState)
    ) {
      changes.push({ field: 'desktopAccess', before: device.desktopAccess ?? null, after: deviceUpdates.desktopAccess });
    }
    // mainAgentSilentSince null↔non-null transition. The main-agent branch only
    // ever CLEARS it (recovery); the watchdog branch owns the SET side. Audit
    // only the actual flip, reported as a boolean `mainAgentSilent`.
    //
    // NB: in practice this only ever records the CLEAR (silent→recovered) side.
    // The SET side (main agent going silent) happens in the watchdog branch,
    // which RETURNS EARLY above — before this audit block — so it never reaches
    // here. That transition is intentionally NOT in audit_logs: it is durably
    // covered by `publishEvent('device.main_agent_silent')` + an agent_logs row
    // written in the watchdog branch. So the absence of a SET-side state_change
    // audit is deliberate, not a coverage gap.
    if ('mainAgentSilentSince' in deviceUpdates) {
      const wasSet = (device.mainAgentSilentSince ?? null) !== null;
      const nowSet = (deviceUpdates.mainAgentSilentSince ?? null) !== null;
      if (wasSet !== nowSet) {
        changes.push({ field: 'mainAgentSilent', before: wasSet, after: nowSet });
      }
    }

    // Backup helper protocols dropping below the stored value (a helper
    // downgrade or reinstall, or an agent that stopped reporting them). Each
    // drop is recorded per device (the metrics have no device dimension) as a
    // state change AND a dedicated capability-regression audit event, so an
    // unexpected downgrade can be found and followed. The stored value is
    // rewritten by this same guarded write, so a steady report afterwards is
    // not a drop and is not audited again.
    for (const [capability, field] of BACKUP_HELPER_CAPABILITY_FIELDS) {
      // An unknown report (explicit null) is never a drop: the column was
      // kept, or a stored 0 moved to "not reported yet", which is recorded
      // as a state change (backups for the device now wait for a report).
      if (data[field] === null) {
        const stored = device[field] ?? null;
        if (field in deviceUpdates && deviceUpdates[field] === null && stored !== null) {
          changes.push({ field, before: stored, after: null });
        }
        continue;
      }
      const before = Number(device[field] ?? 0);
      const after = Number(deviceUpdates[field] ?? 0);
      if (!(after < before)) continue;
      changes.push({ field, before, after });
      writeAuditEvent(c, {
        orgId: device.orgId,
        actorType: 'agent',
        actorId: agentId,
        action: 'device.backup_capability.regressed',
        resourceType: 'device',
        resourceId: device.id,
        result: 'success',
        details: { capability, before, after },
      });
      // The metrics recorder has a fixed set of protocol labels. Seed drops
      // are recorded by the per-device audit above.
      if (capability !== 'seed') recordBackupCapabilityRegressed(capability);
      if (capability === 'read') {
        console.warn('[heartbeat] backup read protocol dropped; restore commands for this device are refused until its backup helper is updated', {
          deviceId: device.id,
          orgId: device.orgId,
          before,
          after,
        });
      }
    }

    if (changes.length > 0) {
      writeAuditEvent(c, {
        orgId: device.orgId,
        actorType: 'agent',
        actorId: agentId,
        action: 'agent.heartbeat.state_change',
        resourceType: 'device',
        resourceId: device.id,
        details: { changes },
      });
    }

    // #4630 — dynamic device group membership re-evaluation. Only the fields a
    // filter can actually key on.
    //
    // NOT awaited, and deliberately no DB or Redis work here: this handler runs
    // inside `withDbAccessContext`, i.e. a real transaction still holding this
    // request's pooled Postgres connection and the `UPDATE devices` row lock.
    // The evaluation itself is unbounded (one filter evaluation per dynamic
    // group in the org, plus a peripheral-policy enqueue per membership flip),
    // so it belongs on the queue — see jobs/deviceGroupJobs.ts for the full
    // rationale. `requestDeviceGroupReevaluation` never rejects.
    const filterableChangedFields = (['hostname', 'osVersion', 'osBuild', 'deviceRole', 'helperVersion'] as const)
      .filter((field) => deviceUpdates[field] !== undefined);
    if (filterableChangedFields.length > 0) {
      void requestDeviceGroupReevaluation({
        deviceId: device.id,
        orgId: device.orgId,
        eventType: 'device.updated',
        changedFields: [...filterableChangedFields],
        reason: 'heartbeat_device_change',
      });
    }

    // A rename runs the hostname-collision check enrollment runs
    // (services/deviceIdentityCollisionAlert.ts). After this context exits,
    // in its own system context: alert creation does Redis/BullMQ work. The
    // check re-reads the stored hostname, so a rolled-back rename raises
    // nothing.
    const renamedHostname = deviceUpdates.hostname;
    if (typeof renamedHostname === 'string') {
      const renamed = { deviceId: device.id, hostname: renamedHostname };
      runAfterDbContextExit('heartbeat-hostname-collision-check', () =>
        runOutsideDbContext(() => withSystemDbAccessContext(() => raiseRenamedHostnameCollisionAlert(renamed)))
          .catch((err) => {
            console.error('[heartbeat] hostname collision check failed', { deviceId: renamed.deviceId, err });
            captureException(err);
          }));
    }

    // Groups whose rule uses `status`, after this transaction commits. The
    // previous status is the one read at the top of the block under the row
    // lock, so no other writer changed it in between; a beat from an online
    // device requests nothing.
    requestStatusTransitionReevaluation({
      deviceId: device.id,
      orgId: device.orgId,
      from: device.status ?? null,
      to: 'online',
    });
  }

  // Publish event when agent version changes (for real-time UI updates)
  if (data.agentVersion && data.agentVersion !== device.agentVersion) {
    publishEvent('device.updated', device.orgId, {
      deviceId: device.id,
      fields: ['agentVersion'],
      agentVersion: data.agentVersion,
    }, 'heartbeat', { siteId: device.siteId }).catch(err => {
      console.error('[Heartbeat] Failed to publish device.updated:', err);
      captureException(err);
    });
  }

  // #5250 — publish event when desktopAccess changes so pages holding the
  // socket open (Remote Tools' Connect Desktop button) pick up a helper
  // recovery / drop without requiring a remount. Mirrors the agentVersion
  // publish above; guarded on deviceUpdates.desktopAccess (only set when the
  // agent actually reported the field) diffed against the pre-update
  // snapshot with desktopAccessMeaningfullyChanged (as the state-change audit
  // above also does, #4340) — a raw JSON.stringify diff would fire on every
  // heartbeat because `checkedAt` is refreshed unconditionally by the agent.
  //
  // `deviceUpdates` is a loosely-typed `Record<string, unknown>`, so TS
  // narrows the `!== undefined` check to `{} | null` rather than the real
  // shape — reassert the type explicitly. Safe: this field is only ever
  // assigned from a truthy `data.desktopAccess` (a `DesktopAccessState`) above.
  const reportedDesktopAccess = deviceUpdates.desktopAccess as DesktopAccessState | undefined;
  if (
    reportedDesktopAccess !== undefined &&
    desktopAccessMeaningfullyChanged(device.desktopAccess, reportedDesktopAccess)
  ) {
    publishEvent('device.updated', device.orgId, {
      deviceId: device.id,
      fields: ['desktopAccess'],
      desktopAccess: reportedDesktopAccess,
    }, 'heartbeat', { siteId: device.siteId }).catch(err => {
      console.error('[Heartbeat] Failed to publish device.updated (desktopAccess):', {
        deviceId: device.id,
        orgId: device.orgId,
        err,
      });
      captureException(err, undefined, { field: 'desktopAccess', deviceId: device.id, orgId: device.orgId });
    });
  }

  if (data.metrics) {
    sampleWritten = await recordSample({
      deviceId: device.id,
      orgId: device.orgId,
      timestamp: new Date(),
      cpuPercent: data.metrics.cpuPercent,
      ramPercent: data.metrics.ramPercent,
      ramUsedMb: data.metrics.ramUsedMb,
      diskPercent: data.metrics.diskPercent,
      diskUsedGb: data.metrics.diskUsedGb,
      diskActivityAvailable: data.metrics.diskActivityAvailable ?? null,
      diskReadBytes: data.metrics.diskReadBytes != null ? BigInt(data.metrics.diskReadBytes) : null,
      diskWriteBytes: data.metrics.diskWriteBytes != null ? BigInt(data.metrics.diskWriteBytes) : null,
      diskReadBps: data.metrics.diskReadBps != null ? BigInt(data.metrics.diskReadBps) : null,
      diskWriteBps: data.metrics.diskWriteBps != null ? BigInt(data.metrics.diskWriteBps) : null,
      diskReadOps: data.metrics.diskReadOps != null ? BigInt(data.metrics.diskReadOps) : null,
      diskWriteOps: data.metrics.diskWriteOps != null ? BigInt(data.metrics.diskWriteOps) : null,
      networkInBytes: data.metrics.networkInBytes != null ? BigInt(data.metrics.networkInBytes) : null,
      networkOutBytes: data.metrics.networkOutBytes != null ? BigInt(data.metrics.networkOutBytes) : null,
      bandwidthInBps: data.metrics.bandwidthInBps != null ? BigInt(data.metrics.bandwidthInBps) : null,
      bandwidthOutBps: data.metrics.bandwidthOutBps != null ? BigInt(data.metrics.bandwidthOutBps) : null,
      interfaceStats: data.metrics.interfaceStats ?? null,
      processCount: data.metrics.processCount,
      // Agent's own Go runtime memory gauges (#2389) — jsonb sidecar, so no
      // migration; null (not {}) when an old agent doesn't send them.
      customMetrics: data.agentRuntime ? { agentRuntime: data.agentRuntime } : null
    });
  } else if (data.agentRuntime) {
    // #2389 — the gauges ride the device_metrics insert, and that table's OS
    // columns are NOT NULL, so a heartbeat whose OS metrics collection failed
    // (metricsAvailable=false) has no row to attach them to. That is exactly
    // the state a memory-sick agent is likely to be in, so the drop must be
    // loud rather than indistinguishable from "old agent never sent gauges".
    console.warn('[heartbeat] agentRuntime received without metrics — runtime gauges dropped', {
      deviceId: device.id,
      goroutines: data.agentRuntime.goroutines,
      heapInuseBytes: data.agentRuntime.heapInuseBytes,
    });
  }

  if (data.ipHistoryUpdate) {
    if (data.ipHistoryUpdate.deviceId && data.ipHistoryUpdate.deviceId !== device.id) {
      console.warn(`[agents] rejecting mismatched ipHistoryUpdate.deviceId for ${agentId}: sent=${data.ipHistoryUpdate.deviceId.slice(0, 64)} expected=${device.id}`);
    } else {
      try {
        const ipResult = await processDeviceIPHistoryUpdate(device.id, device.orgId, {
          ...data.ipHistoryUpdate,
          currentIPs: data.ipHistoryUpdate.currentIPs ?? undefined,
          changedIPs: data.ipHistoryUpdate.changedIPs ?? undefined,
          removedIPs: data.ipHistoryUpdate.removedIPs ?? undefined,
        }, { newRowsAllowed: ipHistoryNewRowsAllowed });
        ipHistoryInsertedRows = ipResult?.insertedRows ?? 0;
        ipHistoryDeviceId = device.id;
      } catch (err) {
        const errorCode = (err as Record<string, unknown>)?.code ?? 'UNKNOWN';
        console.error(`[agents] failed to process ip history update for ${agentId} (device=${device.id}, org=${device.orgId}, dbError=${errorCode}):`, err);
      }
    }
  }

  if (data.metrics) {
    try {
      const thresholdScan = await maybeQueueThresholdFilesystemAnalysis(
        { id: device.id, osType: device.osType, orgId: device.orgId },
        data.metrics.diskPercent
      );
      if (thresholdScan.queued) {
        writeAuditEvent(c, {
          orgId: device.orgId,
          actorType: 'agent',
          actorId: agentId,
          action: 'agent.filesystem.threshold_scan.queued',
          resourceType: 'device',
          resourceId: device.id,
          details: {
            diskPercent: data.metrics.diskPercent,
            thresholdPercent: thresholdScan.thresholdPercent,
            path: thresholdScan.path,
          },
        });
      }
    } catch (err) {
      console.error(`[agents] failed to queue threshold filesystem scan for ${device.id}:`, err);
    }
  }

  if (data.onedriveDeviceState) {
    const s = data.onedriveDeviceState;
    // A map or list the schema dropped (over its bound, another shape, or null) is null: stored as JSON
    // null, unknown, so its stored count is NULL and not 0. The columns are NOT
    // NULL; a JS null would bind as SQL NULL, hence the literal.
    const jsonOrUnknown = (value: unknown) => (value === null ? sql`'null'::jsonb` : value);
    const lists = {
      kfmFolderStates: jsonOrUnknown(s.kfmFolderStates),
      mountedLibraries: jsonOrUnknown(s.mountedLibraries),
      entitledLibraries: jsonOrUnknown(s.entitledLibraries),
      driftEntries: jsonOrUnknown(s.driftEntries),
    };
    try {
      const changedFields = await withDbTransaction(async () => {
        // Reports of one device follow each other: each compares with the state the one before it left. (Two
        // first reports have no row to lock: both find none, and each announces every fact.)
        await db.select({ deviceId: onedriveDeviceState.deviceId }).from(onedriveDeviceState)
          .where(eq(onedriveDeviceState.deviceId, device.id)).for('update');
        const before = await readFactValues(onedriveValuesRead, ONEDRIVE_FACT_NAMES, device.id);
        await db.insert(onedriveDeviceState).values({
          deviceId: device.id,
          orgId: device.orgId,
          signedIn: s.signedIn,
          oneDriveVersion: s.oneDriveVersion ?? null,
          filesOnDemandOn: s.filesOnDemandOn,
          ...lists,
          signedInUpns: s.signedInUpns,
          lastReportedAt: new Date(),
          updatedAt: new Date(),
        }).onConflictDoUpdate({
          target: onedriveDeviceState.deviceId,
          set: {
            signedIn: s.signedIn,
            oneDriveVersion: s.oneDriveVersion ?? null,
            filesOnDemandOn: s.filesOnDemandOn,
            ...lists,
            signedInUpns: s.signedInUpns,
            lastReportedAt: new Date(),
            updatedAt: new Date(),
          },
        });
        const after = await readFactValues(onedriveValuesRead, ONEDRIVE_FACT_NAMES, device.id);
        return announcedOnedriveFacts(changedFactFields(before, after));
      });
      // The transaction above is a savepoint of the heartbeat's own, so its end is not yet the commit.
      if (changedFields.length > 0) {
        requestDeviceGroupReevaluationAfterCommit({
          deviceId: device.id,
          orgId: device.orgId,
          eventType: 'device.updated',
          changedFields,
          reason: 'onedrive_state_change',
        });
      }
    } catch (err) {
      // Drizzle query errors serialize the bound params — including the
      // signedInUpns jsonb (end-user PII) — into their message. Log/report
      // only the underlying driver message, never the wrapped query error.
      const cause = (err as { cause?: { message?: unknown } })?.cause;
      const safeMsg = typeof cause?.message === 'string'
        ? cause.message
        : (err instanceof Error ? err.constructor.name : 'unknown error');
      console.error(`[agents] failed to upsert onedrive device state for ${agentId}: ${safeMsg}`);
      captureException(new Error(`onedrive device state upsert failed: ${safeMsg}`));
    }
  }

  // #2774 / #3986 — during a drain the heartbeat (the primary command carrier)
  // only delivers self_uninstall; everything else stays unclaimed. The
  // allowlist is derived ONCE in agentAuthMiddleware — `undefined` means
  // unrestricted, so read the context value, never restate the literal.
  //
  // DELIVERY CONTRACT — do not move this claim inside the `updatedRows.length`
  // guard above. That guard's UPDATE excludes terminal-status rows, so for a
  // device in the #3986 device-remove drain (status='decommissioned') it
  // matches ZERO rows by design: the device must keep reading as Removed in
  // the UI, with no lastSeenAt bump and no state-change audit, while it drains.
  // The claim is deliberately independent of that result — gating it on
  // `updatedRows` would make the very command the drain exists to deliver
  // permanently unclaimable, and would do so silently (a 200 with an empty
  // `commands` array, indistinguishable from "nothing queued").
  //
  // Today a device-remove drain returns from the minimal branch at the top of
  // this handler and never reaches this line; the invariant is stated here
  // because that branch is what a future refactor is most likely to remove.
  const inventory = c.req.header('X-Breeze-Backup-In-Flight');
  if (inventory && agent.role === 'agent') {
    try {
      const { reconcileBackupStartup } = await import('../../services/backupStartup');
      await withDbTransaction(() => reconcileBackupStartup(db, agent, inventory, received));
    } catch (error) {
      console.warn('[heartbeat] Could not check interrupted backups. The normal timeout checks will continue.', error);
    }
  }
  const commands = await claimPendingCommandsForDevice(
    { deviceId: device.id, agentId: agent.agentId, installIncarnation: agent.installIncarnation, agentSessionId },
    10,
    'agent',
    agent?.claimTypeAllowlist,
    {
      peripheralPolicyProtocolVersion: normalizePeripheralPolicyProtocolVersion(
        data.securityCapabilities?.peripheralPolicyProtocolVersion,
      ),
      rollbackProtocolVersion: normalizeRollbackProtocolVersion(
        data.securityCapabilities?.rollbackProtocolVersion,
      ),
      pamLifetimeProtocolVersion: normalizePamLifetimeProtocolVersion(
        data.securityCapabilities?.pamLifetimeProtocolVersion,
      ),
      pamReconciliationResetProtocolVersion: data.securityCapabilities?.pamReconciliationResetProtocolVersion === 1 ? 1 : 0,
      pamUserNotifyProtocolVersion: normalizePamUserNotifyProtocolVersion(
        data.securityCapabilities?.pamUserNotifyProtocolVersion,
      ),
    },
  );

  // Policy probe config (buildPolicyProbeConfigUpdate) is deliberately NOT
  // built here: it runs AFTER this block commits, in the post-commit policy
  // context (#8142), where automation_policies' partner-wide SELECT branch makes
  // partner-wide compliance policies (org_id NULL, #2129) visible, and where a
  // miss can be cached per org once the context commits.

  // `updateGateAllows` was resolved above (effective partner+org update policy,
  // issue #2123) in a system context BEFORE this org-scoped block opened — see
  // the comment there for why (RLS on partners + #1105 connection ordering). The
  // agent / helper / watchdog version-to-version branches below read it; missing-
  // component bootstrap branches never do, so a first install is never gated.
  let upgradeTo: string | null = null;
  const normalizedArch = normalizeAgentArchitecture(device.architecture);
  // #4072 — the main agent's updater performs EVERY download on this branch
  // (its own binary, the helper, the watchdog), and since v0.105.0 it refuses
  // an artifact whose signed-manifest edition mismatches its build — AFTER
  // download, retrying every heartbeat forever. Offer nothing this build
  // would refuse; the device then idles quietly on its current version.
  // Keyed on THIS beat's payload (not stored columns): the stored edition is
  // one beat stale, exactly wrong on the first beat after a swap.
  const acceptsServedEdition = agentAcceptsServedEdition({
    reportedEdition: data.agentEdition,
    agentVersion: data.agentVersion,
  });

  // A live main-agent beat is proof the agent is not wedged: re-arm the
  // failover-recovery error so a LATER wedge (same process, possibly weeks
  // on) alerts again instead of being consumed by the first episode.
  warnedEditionRecoveryWithheldDevices.delete(device.id);

  // #8053 W1a-1 — the agent, helper and watchdog offers below share one guard,
  // so their three agent_versions reads are one statement. A failure leaves
  // every target null: no offer this beat, the same outcome each per-block
  // catch gave (the first failed read aborted the transaction for the rest).
  let upgradeTargets: Map<string, string | null> | null = null;
  // #12169 — the device's OS for the minimum-OS gate: this beat's value
  // first, the stored one when the beat omits it.
  const deviceOs = { platform: device.osType, reportedOsVersion: data.osVersion ?? null, storedOsVersion: device.osVersion ?? null };
  const osHolds: UpgradeOsHold[] = [];
  if (normalizedArch && acceptsServedEdition) {
    try {
      upgradeTargets = await resolvePinnedUpgradeTargets({
        platform: device.osType,
        architecture: normalizedArch,
        agentId,
        deviceOs,
        onOsHold: (hold) => osHolds.push(hold),
        requests: [
          { component: 'agent', pin: versionPins.agent },
          { component: 'helper', pin: null },
          { component: 'watchdog', pin: versionPins.watchdog },
        ],
      });
    } catch (err) {
      console.error(`[agents] failed to resolve upgrade targets for ${agentId}:`, err);
      captureException(err);
    }
  }

  // #12169 — persist a minimum-OS hold so the device page says why the Mac
  // stays on its version. Only after a SUCCESSFUL lookup (a failed one must
  // not clear an existing hold), only while the edition reason does not
  // apply (it wins, and its own writer owns it), and only on a transition, so
  // a steady-state beat — held or healthy — adds no statement.
  if (upgradeTargets !== null) {
    const desiredOsReason = osHoldReasonForBeat(osHolds, {
      agent: data.agentVersion,
      watchdog: data.watchdogVersion ?? device.watchdogVersion ?? null,
      helper: data.helperVersion ?? null,
    });
    const currentWithheldReason =
      'updateOfferWithheldReason' in deviceUpdates
        ? ((deviceUpdates.updateOfferWithheldReason as string | null) ?? null)
        : (device.updateOfferWithheldReason ?? null);
    if (currentWithheldReason !== EDITION_OFFER_WITHHELD_REASON && currentWithheldReason !== desiredOsReason) {
      try {
        await withDbTransaction(() =>
          updateOwnDeviceRow(
            db,
            agent,
            {
              updateOfferWithheldReason: desiredOsReason,
              updateOfferWithheldSince: desiredOsReason ? new Date() : null,
            },
            // Same terminal-status guard as the main device flush above.
            { where: notInArray(devices.status, ['decommissioned', 'quarantined']) },
          ),
        );
      } catch (err) {
        console.error(`[agents] failed to persist the minimum-OS update hold for ${agentId}:`, err);
        captureException(err);
      }
    }
  }

  let helperUpgradeTo: string | null = null;
  // Check for helper upgrade even if agent doesn't report a version yet
  // (bootstraps the first install or recovers from a broken helper that never
  // wrote status). Gated on acceptsServedEdition like the agent offer above —
  // the MAIN AGENT downloads the helper artifact, so its edition capability is
  // what matters, and bootstrap is not exempt (the download refusal doesn't
  // care why the download started) (#4072).
  if (normalizedArch && acceptsServedEdition) {
    try {
      // Global latest for the helper via the same edition-scoped resolver as
      // the agent/watchdog channels (#4072 — replaces an inline query that
      // was not edition-scoped). The helper channel is unpinnable, hence
      // pin: null — which is exactly the isLatest lookup the inline query did.
      const latestHelperVersion = upgradeTargets?.get('helper') ?? null;

      if (latestHelperVersion) {
        // If agent reports no helper version, always upgrade (bootstraps first install
        // or recovers from broken helper that never wrote its status file) — bootstrap
        // is NOT subject to the org update policy. Version-to-version upgrades are.
        //
        // #13141: 'awaiting_server_offer' means Assist is enabled and NOT
        // installed, so it is a bootstrap too. Agents before the fix reported a
        // deleted helper's last version alongside it (read from status files
        // that outlive the install), which kept the device out of this branch.
        if (!data.helperVersion || data.helperInstallIssue === 'awaiting_server_offer') {
          helperUpgradeTo = latestHelperVersion;
        } else if (updateGateAllows && compareAgentVersions(latestHelperVersion, data.helperVersion) > 0) {
          helperUpgradeTo = latestHelperVersion;
        }
      }
    } catch (err) {
      console.error(`[agents] failed to evaluate helper upgrade target for ${agentId}:`, err);
    }
  }

  let watchdogUpgradeTo: string | null = null;
  // acceptsServedEdition: the main agent downloads the watchdog artifact too,
  // bootstrap included — same gate rationale as the helper block above (#4072).
  if (normalizedArch && acceptsServedEdition) {
    try {
      // Effective watchdog target: the tenant's watchdog pin (issue #2124) when
      // set, else the globally promoted latest. Independent of the agent pin.
      const targetWatchdog = upgradeTargets?.get('watchdog') ?? null;

      // Prefer the version the agent just reported over the stored column so a
      // successful swap stops the re-send on the VERY NEXT heartbeat (#1802),
      // not only after the column is later observed. Old agents omit the field,
      // so fall back to the stored value to preserve existing behavior.
      const installedWatchdogVersion = data.watchdogVersion ?? device.watchdogVersion;

      if (targetWatchdog && installedWatchdogVersion) {
        // Version-to-version upgrade is subject to the org update policy.
        if (updateGateAllows && !installedWatchdogVersion.startsWith('dev-')) {
          const cmp = compareAgentVersions(targetWatchdog, installedWatchdogVersion);
          if (cmp > 0) {
            watchdogUpgradeTo = targetWatchdog;
          }
        }
      } else if (targetWatchdog && !installedWatchdogVersion && pinsResolved) {
        // Watchdog not yet installed — signal to agent to install it. Bootstrap
        // installs are NOT gated by the org update policy. When a pin is set,
        // targetWatchdog is that pinned build (fail-closed to null if it has no
        // build for this platform/arch), so a first install still honors the pin
        // rather than jumping straight to latest. `pinsResolved` guards the case
        // where the pin lookup FAILED: without it we'd install global latest and
        // silently defeat a holdback pin on exactly the new devices most likely
        // to hit it. Withheld installs self-heal on the next successful heartbeat.
        watchdogUpgradeTo = targetWatchdog;
      } else if (targetWatchdog && !installedWatchdogVersion && !pinsResolved) {
        console.warn(
          `[agents] watchdog bootstrap withheld for ${agentId}: version pins unresolved ` +
            `this heartbeat (fail closed; retries next heartbeat)`,
        );
      }
    } catch (err) {
      console.error(`[agents] failed to evaluate watchdog upgrade target for ${agentId}:`, err);
    }
  }

  // Helper settings are resolved AFTER this org-scoped block closes (#1105
  // pattern — see below): a partner-wide helper policy (org_id NULL) is
  // invisible under this context's RLS (accessiblePartnerIds: [] above), so
  // resolving it here would silently miss it regardless of the resolver's own
  // query condition.

  // #2930 — event_log, monitoring, pam and patch_source config are ALSO built
  // after this org transaction closes, for the same reason as helper settings
  // above: each reads configuration_policies, each can match a partner-wide
  // policy (org_id NULL, partner_id set), and such a row is invisible under
  // this context's RLS (accessiblePartnerIds: [] above) no matter how the
  // resolver's own WHERE clause is written. See the post-scoped block below.

  // #1105 — onedrive_helper config is built AFTER this org transaction closes
  // (see the post-scoped section below), because Phase 4 per-UPN Graph
  // resolution can make uncached external HTTP round-trips. Building it here
  // would hold a pooled connection in the open org transaction across those
  // calls. Mirrors buildPolicyProbeConfigUpdate's placement.

  // #2288 — backup control-plane URL. ALWAYS present: the configured value,
  // or '' so agents clear a previously-pushed backup (absent = old API =
  // no change; '' = authoritative clear). Always non-null, so the final
  // configUpdate assembly below always carries the key.
  // event_log_settings / monitoring_settings / patch_source_settings and
  // onedrive_helper_settings are NOT merged here — they are built post-scoped
  // and merged into the final configUpdate below (#1105 / #2930 hoist).
  const mergedConfigUpdate: Record<string, unknown> = {
    backup_server_url: (process.env.AGENT_BACKUP_SERVER_URL ?? '').trim(),
  };

  // #8869 — ECH kill switch, ALWAYS sent as true/false (an absent key means
  // "no change" on the agent, so the explicit value is the only lever).
  // Takes effect on the agent's next connection; never tears down live
  // connections.
  mergedConfigUpdate.ech_enabled = agentEchEnabled();

  // #8318 T1 — TPM EK attestation switch, ALWAYS sent as true/false for the
  // same reason: turning it back off must reach agents that saw it on.
  mergedConfigUpdate.tpm_attestation_enabled = tpmAttestationEnabled();

  // Security remediation Wave 6, Task 9 — ALWAYS sent, as true or false.
  //
  // An earlier revision omitted the key when unset/false, mirroring
  // backup_server_url's "absent = no change" contract. That made the switch
  // ONE-WAY: an agent that had already received `true` persisted it to
  // agent.yaml, and setting AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID back to
  // false never reverted it — the device stayed in require-ID mode until
  // someone hand-edited agent.yaml on every machine. The runbook treats an
  // unexpected `manifest signing key ID required` rejection as a canary STOP
  // condition, and a stop condition whose failure mode is "the fleet can no
  // longer auto-update" must have a rollback lever. Sending the explicit
  // false is that lever: reverting the env var rolls capable agents back on
  // their next heartbeat.
  //
  // Rolling-deploy and server-rollback safety is unaffected: agent builds
  // older than this wave ignore the key entirely whether it arrives as true,
  // as false, or not at all.
  //
  // NOTE: as of deviation D4, an agent build running this wave's Task 6/9
  // code reads this key from configUpdate (applyConfigUpdate in
  // agent/internal/heartbeat/heartbeat.go) and persists it via
  // config.SetAndPersist — this is NOT a no-op. It is also NOT fleet-wide:
  // any agent build older than this one still ignores the pushed key and
  // keeps accepting ID-less manifests. See
  // docs/operations/agent-network-and-manifest-rollout.md before flipping
  // AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID=true in production.
  //
  // The `.trim().toLowerCase()` normalization below is belt-and-suspenders
  // only — apps/api/src/config/validate.ts's envSchema already constrains
  // AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID to the exact strings 'true'/'false'
  // and boot-refuses anything else, so this read can never actually see a
  // value that needs normalizing. The boot-time validator is the real gate;
  // this line stays defensive only to match the read pattern used elsewhere
  // in this function.
  mergedConfigUpdate.require_manifest_signing_key_id =
    (process.env.AGENT_REQUIRE_MANIFEST_SIGNING_KEY_ID ?? '').trim().toLowerCase() === 'true';

  // Certificate renewal, token rotation and staged-rotation confirmation —
  // computed once, the same way the parked beat computes them
  // (./heartbeatCredentialMaintenance.ts). Runs inside this org context
  // because the implicit staged-rotation promotion writes the device row.
  const credentialMaintenance = await computeCredentialMaintenance({
    device,
    tenantDraining: agent?.tenantDraining === true,
    authenticatedWithPreviousToken: c.get('agentTokenRotationRequired') === true,
    pendingTokenPresented: c.get('agentPendingTokenPresented') === true,
    presentedTokenHash: agent.authTokenHash,
  });

  // #8616: `resolved` is false when the resolver threw or found no effective
  // config (its settings are then defaults, not a decision); a protocol-aware
  // agent is then told to retain its remote-management state.
  let remoteManagement: RemoteManagementDecision = { resolved: false, value: false };
  try {
    // #8053: the heartbeat's own (longer) max age — the default 30 s is
    // shorter than the 60 s beat, so it never hit and every beat re-ran the
    // full effective-config resolution inside this org transaction.
    // #8997: `savepoint` confines a failed policy read (e.g. a permission
    // error) to a savepoint taken only on a cache miss. Otherwise the failure
    // aborts the org transaction: this catch "recovers" but the commit
    // re-throws and the whole heartbeat 500s. Cache hits add no statement.
    const remoteAccess = await resolveRemoteAccessForDevice(device.id, {
      maxAgeMs: HEARTBEAT_REMOTE_ACCESS_MAX_AGE_MS,
      savepoint: true,
    });
    remoteManagement = { resolved: remoteAccess.resolved, value: remoteAccess.settings.vncRelay === true };
  } catch (err) {
    console.error('[heartbeat] Failed to resolve remote access policy:', err);
    captureException(err);
  }

  // #2414 — decrypt just-in-time; a command whose payload fails decryption is
  // released back to `pending` (not stranded as `sent`) while its siblings
  // still deliver.
  //
  // #3409 PR4c-2 — the secret-delivery claim gate uses the capability THIS
  // heartbeat reported, not the stored column. The device write above carries
  // the same value but is guarded on the device not being decommissioned/
  // quarantined, so it can be skipped entirely; trusting the stored value
  // could then deliver a sealed secret to an agent that just reported 0.
  const deliverableCommands = await prepareClaimedCommandsForDelivery(commands, {
    reportedScriptSecretEnvVersion: normalizeReportedScriptSecretEnvVersion(
      data.securityCapabilities?.scriptSecretEnvVersion,
    ),
    // Same reasoning for the backup helper's protocols: this beat's report
    // is authoritative over the (guarded) device write.
    // An unknown report (explicit null) leaves the decision to the stored
    // column this beat kept or left unreported.
    reportedBackupReadProtocolVersion: backupHelperProtocolForDelivery(data.backupReadProtocolVersion, normalizeBackupReadProtocolVersion),
    reportedBackupIntegrityProtocolVersion: backupHelperProtocolForDelivery(data.backupIntegrityProtocolVersion, normalizeBackupIntegrityProtocolVersion),
    reportedBackupWriteProtocolVersion: backupHelperProtocolForDelivery(data.backupWriteProtocolVersion, normalizeBackupWriteProtocolVersion),
    // The checkpoint capability's null is carried through: a checkpoint
    // command delivered on a beat whose probe got no answer is deferred
    // (services/hypervCheckpointDelivery.ts).
    // A failed probe still defers an ordinary seed on this beat.
    reportedBackupSeedProtocolVersion: seedCapability,
    reportedBackupManifestProtocolVersion: manifestProtocolColumnWrite(data.backupManifestProtocolVersion),
    reportedBackupHypervCheckpointProtocolVersion: hypervCheckpointProtocolColumnWrite(
      data.backupHypervCheckpointProtocolVersion,
    ),
  });

  let networkContextReceipt;
  const collectionUnavailable = data.networkContextV1 === undefined ? undefined : { accepted: false, reason: 'collection_unavailable', sourceReceipts: [] };
  if (!topologyFlags) {
    // Resolution failed before the org block (already reported there).
    networkContextReceipt = collectionUnavailable;
  } else {
    try {
      const resolvedFlags = topologyFlags;
      // #8053 W1a-1 — with materialization off, negotiation can only answer
      // "not accepted" and ingest nothing; computing that needs no DB and no
      // savepoint. Its one refusal (an ephemeral, suspended or tokenless
      // device) is re-derived from `device` and thrown the same way, so the
      // catch below — collection_unavailable + Sentry — is unchanged.
      // Note: this skip path does not take activeDevice()'s FOR KEY SHARE NOWAIT lock,
      // so under lock contention it returns the real receipt instead of collection_unavailable.
      const topology = resolvedFlags.materialization
        ? await withResolvedTopologyFlags(
          { orgId: agent.orgId, flags: resolvedFlags },
          () => withDbTransaction(() => topologyHeartbeat(device, data)),
        )
        : topologyHeartbeatWithoutMaterialization(device, data);
      mergedConfigUpdate.networkContext = topology.config;
      networkContextReceipt = topology.receipt;
    } catch (error) {
      console.error('[heartbeat] Topology collection failed:', error);
      captureException(error);
      networkContextReceipt = collectionUnavailable;
    }
  }

  const isolationContext: HeartbeatEpisodeContext = {};
  let isolation: typeof import('../../services/networkIsolation/reconcile') | undefined;
  let savepointFreeLookup = false;
  try {
    // Load inside the fault boundary: isolation must not prevent other heartbeat work.
    isolation = await import('../../services/networkIsolation/reconcile');
    const { reconcileContainmentReport, noteIsolationReportDropped } = isolation;
    // Informational input may have collapsed under .catch(undefined); report paths, never values.
    const rawBeat = await c.req.json();
    const rawIsolation = rawBeat?.containment?.networkIsolation;
    if (data.containment?.networkIsolation === undefined) noteIsolationReportDropped(device.id, rawIsolation);
    const reconcile = () => reconcileContainmentReport(db as unknown as import('../../services/networkIsolation/episodeStore').EpisodeTx, device, data.containment?.networkIsolation, new Date(), isolationContext);
    // #4618: without a report reconciliation only does the indexed episode SELECT.
    // Keep that common path at one statement; real reconciliation retains its savepoint.
    if (data.containment?.networkIsolation === undefined) { savepointFreeLookup = true; await reconcile(); savepointFreeLookup = false; }
    else await withDbTransaction(reconcile);
  } catch (err) {
    console.error('[heartbeat] isolation reconcile failed', { deviceId: device.id, isolationId: isolationContext.row?.id, savepointFreeLookup });
    captureException(err, undefined, { phase: 'isolation_heartbeat_block', deviceId: device.id, isolationId: isolationContext.row?.id ?? 'unknown' });
    // A statement that failed outside a savepoint has aborted the org transaction: nothing after
    // this point would commit, so fail the beat rather than return command claims that roll back.
    // (Security review 2026-10-31.) The agent retries on its next beat.
    if (savepointFreeLookup) throw err;
  }
  let containment: ContainmentDesiredBlock = { networkIsolation: null };
  if (isolation) {
    const { buildContainmentHeartbeatBlock, storedContainmentHeartbeatBlock } = isolation;
    // `device` was read before this beat's capability write, and a capability claim is same-heartbeat
    // truth: an agent that just dropped below level 3 would reject a block carrying policy permits.
    // The same holds for the agent version the release-token gate reads (#10102), and for the dead-man
    // flag: an agent that stopped reporting it would refuse a block carrying a window (#10103).
    const beatDevice = { ...device, networkIsolationVersion: data.securityCapabilities?.networkIsolationVersion ?? 0, networkIsolationDeadMan: data.securityCapabilities?.networkIsolationDeadMan === true, agentVersion: data.agentVersion ?? device.agentVersion };
    try {
      // A cached absence needs no block build (and no SAVEPOINT / RELEASE).
      containment = isolationContext.row === null
        ? storedContainmentHeartbeatBlock(null)
        : await withDbTransaction(() => buildContainmentHeartbeatBlock(db as unknown as import('../../services/networkIsolation/episodeStore').EpisodeTx, beatDevice, isolationContext));
    } catch (err) {
      console.error('[heartbeat] isolation block failed', { deviceId: device.id, isolationId: isolationContext.row?.id });
      captureException(err, undefined, { phase: 'isolation_heartbeat_block', deviceId: device.id, isolationId: isolationContext.row?.id ?? 'unknown' });
      containment = storedContainmentHeartbeatBlock(isolationContext.row, beatDevice);
    }
  }

  // Reuse reconciliation's indexed lookup rather than querying again for an upgrade.
  // Unknown evidence withholds a below-floor target; it never changes release delivery.
  const isolationEpisode = isolationContext.row;
  const isolationLookupResolved = isolationEpisode !== undefined;
  const hasUnresolvedIsolation = isolationEpisode === undefined
    || (isolationEpisode !== null && !isResolvedTerminalIsolationState(isolationEpisode.state));

  if (normalizedArch && !acceptsServedEdition) {
    warnEditionOfferWithheld({
      deviceId: device.id,
      role: 'agent',
      reportedEdition: data.agentEdition,
      agentVersion: data.agentVersion,
    });
    // #4072 follow-up — automatic recovery for the stranded device behind the
    // withhold above (default-off env flag; every precondition and the
    // once-per-device claim live in the service). Fire-and-forget: the beat's
    // response must not wait on script dispatch, and a dispatch failure must
    // never fail the heartbeat. The service resolves the pin-honouring target
    // with the SAME resolver as the offer path, so a holdback pin holds
    // auto-migration too.
    // The cheap non-DB gate runs FIRST so a flag-off deployment (or a
    // non-candidate device) costs this hot path nothing beyond a few
    // comparisons — no ALS exit, no system context, no second transaction.
    if (
      // A migration reinstalls the agent via MSI; defer it until isolation is resolved.
      isolationLookupResolved && !hasUnresolvedIsolation
      && shouldConsiderEditionMigration({ device, normalizedArch, updateGateAllows })
    ) {
      // runOutsideDbContext is load-bearing, not defensive: this promise is
      // detached, and the surrounding org-scoped withDbAccessContext
      // TRANSACTION commits when the handler returns — a detached query on the
      // ambient context would run against the dead tx handle (same reason as
      // the manifest-trust keyset at the top of this handler, #1105). The
      // service opens its OWN system context for the claim and the command
      // rows and sends only after it commits (#7103) — wrapping it in one here
      // would make the send precede that commit again. System context is safe:
      // everything dispatched was validated in the org-scoped block, the claim
      // re-binds to the device's org and liveness, and dispatchScriptToDevice's
      // org-equality invariant still applies.
      runOutsideDbContext(() =>
        maybeDispatchEditionMigration({
          device,
          reportedAgentVersion: data.agentVersion,
          normalizedArch,
          updateGateAllows,
          pin: versionPins.agent,
          resolveTarget: () =>
            resolvePinnedUpgradeTarget({
              component: 'agent',
              platform: device.osType,
              architecture: normalizedArch,
              pin: versionPins.agent,
              agentId,
              // #12169: never migrate a Mac onto a build its OS is below.
              deviceOs,
            }),
        }),
        // The service catches everything itself; this catch only exists so a
        // future regression there can never surface as an unhandled rejection
        // on the heartbeat hot path.
      ).catch((err) => {
        console.error(`[agents] auto edition migration hook failed for ${agentId}:`, err);
      });
    }
  } else if (acceptsServedEdition) {
    // Re-arm THIS branch's withhold warn: if the device later regresses to an
    // incompatible build (same process), that is a fresh episode and must log
    // again. Only the agent-role key — the watchdog branch owns its own.
    warnedEditionWithheldDevices.delete(`${device.id}:agent`);
  }

  if (normalizedArch && acceptsServedEdition) {
    try {
      // Resolve the effective target: the tenant's agent pin (issue #2124) when
      // set, else the globally promoted latest. Fails closed if the pinned
      // version has no build for this platform/arch (returns null → no upgrade).
      const targetVersion = upgradeTargets?.get('agent') ?? null;

      if (targetVersion) {
        // Dev builds (dev-*) are local dev-push binaries — never auto-upgrade
        // them back to a release version. The dev-push flow disables auto_update
        // on the agent side; the server also refrains from sending upgradeTo.
        if (data.agentVersion.startsWith('dev-')) {
          // no-op: leave upgradeTo null so agent stays on the dev build
        } else if (updateGateAllows) {
          // Upgrade-only: a pin names the target but never triggers an auto
          // DOWNGRADE through this channel (cmp > 0). Holdback works by keeping
          // devices already on/below the pin from jumping to a newer latest.
          const cmp = compareAgentVersions(targetVersion, data.agentVersion);
          if (cmp > 0 && isolationAgentUpgradeGate(targetVersion, hasUnresolvedIsolation).allow) {
            upgradeTo = targetVersion;
          }
        }
      }
    } catch (err) {
      console.error(`[agents] failed to evaluate upgrade target for ${agentId}:`, err);
    }
  }

  let assistRevisions: AssistOwnerRevision[] | undefined;
  if (data.securityCapabilities?.assistRevisionsProtocolVersion === 1
    && device.assistIdentityEnforcedAt && agent.partnerId && assistRequestsStage(agent.partnerId)) {
    try {
      const rows = await withDbTransaction(() => deviceAssistRevisions(device));
      if (rows.length > 0) assistRevisions = rows.map(({ ownerKey, revision }) => ({ ownerKey, revision }));
    } catch (err) {
      const rawCode = pgErrorCode(err);
      const code = rawCode && /^[A-Z0-9_]{1,64}$/.test(rawCode) ? rawCode : undefined;
      const name = err instanceof Error && /^[A-Za-z]{1,64}$/.test(err.name) ? err.name : 'Error';
      console.warn('[heartbeat] Assist revisions lookup failed', { deviceId: device.id, code, name });
      const failure = Object.assign(new Error('Assist revisions lookup failed'), { code, name });
      captureException(failure, undefined, { phase: 'assist_revisions', deviceId: device.id });
    }
  }

  // Main-branch response payload — built inside the org context, but the
  // manifest-trust-keyset and policy probe config are fetched AFTER this
  // context closes (see below).
  return {
    deviceOrgId: device.orgId,
    deviceSiteId: device.siteId,
    deviceOwnershipEpoch: device.ownershipEpoch,
    checkAssistCredentials: assistMintAllowed || updatedRows[0]?.hasAssistIssuances === true,
    deviceId: device.id,
    remoteManagement,
    mainResponse: {
      ...(assistRevisions ? { assistRevisions } : {}),
      ...(assistState.assistPrincipalProtocolVersion === 1
        ? { assistIdentity: { mint: assistMintAllowed } } : {}),
      containment,
      commands: deliverableCommands,
      configUpdate: mergedConfigUpdate,
      networkContextReceipt,
      upgradeTo,
      helperUpgradeTo: helperUpgradeTo ?? undefined,
      watchdogUpgradeTo: watchdogUpgradeTo ?? undefined,
      renewCert: credentialMaintenance.renewCert,
      rotateToken: credentialMaintenance.rotateToken,
      // Issue #2621 — see heartbeatCredentialMaintenance.ts.
      confirmTokenRotation: credentialMaintenance.confirmTokenRotation,
      // helperEnabled/helperSettings are merged in AFTER this org-scoped block
      // closes — see the #1105 comment below. uacInterceptionEnabled likewise
      // (#2930): the pam resolver moved out with the other policy readers.
      // manageRemoteManagement: this slot only fixes the key's position in the
      // response (unchanged since before #8616); its value is set at final
      // assembly by buildSettingsDecisionFields.
      manageRemoteManagement: undefined,
      // Bare-metal recovery W04a: only present (and only ever `true`) when a
      // recoveryMarker in this beat matched — its absence tells the agent
      // nothing (no ack yet, or no marker was sent), same shape as the other
      // undefined-when-inactive fields above.
      ...(recoveryMarkerAck ? { recoveryMarkerAck: true } : {}),
    },
  };
    },
  );

  if (sampleWritten) recordMetricRowsWritten(sampleWritten.table, sampleWritten.rows);

  // Charge the address rows the org transaction inserted, now that it is
  // released (never throws; see ingestQuota.ts).
  if (ipHistoryDeviceId && ipHistoryInsertedRows > 0) {
    await recordIpHistoryNewRows(ipHistoryDeviceId, ipHistoryInsertedRows);
  }

  // 404 / 401 / watchdog branches returned a Response directly from the scoped
  // block — pass it through.
  if (scoped instanceof Response) return scoped;
  if ('staleCaller' in scoped) throw staleAgentCredentialRejection();

  // Caller verification readiness (#6354 W02), keyed by the authenticated
  // device's org — never a body-supplied identity. Replaced on every main
  // agent beat (absent = cleared, so an old agent reads as unavailable);
  // watchdog beats do not describe the user session and never touch it.
  // Redis only, after the org transaction released; it never throws. Skipped
  // entirely while the feature is dark, so a fleet-wide beat makes no Redis
  // call for it; readiness written before a flag-off lapses on its TTL.
  if (agent.role !== 'watchdog' && callerVerificationEnabled()) {
    await recordWorkstationCapabilities(scoped.deviceOrgId, scoped.deviceId, data.helperCapabilities);
  }

  // #10190 W02 — the live prompt-renderer observation for the device page and
  // the Assist-floor evidence (compatibility rule 8). Main-agent beats only,
  // keyed by the authenticated device. Absent (old agent, no renderer, or a
  // block the schema dropped) DELETES it, so what the page shows is always
  // this beat's report. Redis only, after the org transaction released;
  // bounded and never throws, so it cannot fail or stall the beat. A block the
  // schema dropped would look like "no renderer", so that collapse is logged
  // (throttled); Hono caches the parsed body, so the re-read is free (#1121).
  if (agent.role !== 'watchdog') {
    const promptHostReport = data.helperCapabilities?.promptHost;
    if (promptHostReport === undefined) {
      try {
        notePromptHostReportDropped(scoped.deviceId, await c.req.json(), promptHostReport);
      } catch {
        // Raw body unavailable — nothing to report.
      }
    }
    await recordPromptHostObservation(scoped.deviceId, promptHostReport);
  }

  // #10190 W05 — the restart decision the person at the keyboard made
  // (Postpone / Restart now). The agent re-sends it on every beat while the
  // restart is scheduled; the service writes one audit row per decision
  // (Redis NX on device + decision time). Keyed by the authenticated device
  // and its org (the row's, not the token's), after the org transaction
  // released, and NOT awaited: the beat's answer never waits on Redis or the
  // audit writer, and the service never throws (the catch is belt and braces
  // for the floating promise). A schedule whose lastUserAction the schema
  // dropped is logged (throttled); Hono caches the parsed body, so the
  // re-read is free.
  const rebootStatus = data.rebootStatus;
  const lastUserAction = rebootStatus?.lastUserAction;
  if (agent.role !== 'watchdog' && rebootStatus && !lastUserAction) {
    try {
      noteRebootUserActionDropped(scoped.deviceId, await c.req.json(), lastUserAction);
    } catch {
      // Raw body unavailable — nothing to report.
    }
  }
  if (agent.role !== 'watchdog' && rebootStatus && lastUserAction) {
    void recordRebootUserAction(scoped.deviceId, scoped.deviceOrgId, lastUserAction, {
      c,
      agentId,
      scheduledAt: rebootStatus.scheduledAt,
      deferralsUsed: rebootStatus.deferralsUsed,
      maxDeferrals: rebootStatus.maxDeferrals,
    }).catch((err) => {
      console.error('[heartbeat] restart decision audit failed', { deviceId: scoped.deviceId, err });
    });
  }
  // #12833 — a pending restart the agent dropped instead of performing; same
  // shape as the decision audit above.
  if (agent.role !== 'watchdog' && data.rebootDropped) {
    void recordRebootDropped(scoped.deviceId, scoped.deviceOrgId, data.rebootDropped, { c, agentId })
      .catch((err) => {
        console.error('[heartbeat] dropped restart audit failed', { deviceId: scoped.deviceId, err });
      });
  }

  // Self-health is independent from reachability and is persisted only after
  // the request's org-scoped transaction has released. A failed observation
  // must never turn a valid heartbeat into an outage or roll back the device's
  // online/last-seen update.
  if (data.healthStatus) {
    if (
      data.healthStatus.deviceId !== undefined
      && data.healthStatus.deviceId !== scoped.deviceId
    ) {
      const error = new Error('Agent health observation device identity mismatch');
      console.error(
        `[heartbeat] failed to persist health observation for agentId=${agentId}:`,
        error,
      );
      captureException(error);
    } else {
      try {
        await recordAgentHealthObservation({
          device: { id: scoped.deviceId, orgId: scoped.deviceOrgId },
          observation: data.healthStatus,
          receivedAt: new Date(),
        });
      } catch (err) {
        console.error(
          `[heartbeat] failed to persist health observation for agentId=${agentId}:`,
          err,
        );
        captureException(err);
      }
    }
  }

  // The device heartbeat above has committed before rollback truth is
  // evaluated. This second short org context lets terminal `healthy` rely on
  // persisted live agent/companion versions without holding the main
  // heartbeat transaction or updating the parent device alongside child rows.
  let acknowledgedRollbackObservationId: string | undefined;
  if (data.rollbackObservation) {
    try {
      const result = await withDbAccessContext(dbContext, () =>
        ingestRollbackObservation(scoped.deviceId, data.rollbackObservation!),
      );
      acknowledgedRollbackObservationId = result.acknowledgedObservationId ?? undefined;
    } catch (err) {
      // No acknowledgement means the restart-safe agent retains and resends
      // the observation. Ordinary heartbeat delivery remains available.
      console.error(`[heartbeat] Failed to ingest rollback observation for agentId=${agentId}:`, err);
      captureException(err);
    }
  }

  // #12321 — the agent's BitLocker restart events, after the main heartbeat
  // transaction. Each event is recorded in its own savepoint; the ids come back
  // only once the short org context has committed, so an event is never
  // acknowledged (and deleted by the agent) unless it is on disk. Never throws.
  // Watchdog-role heartbeats are answered before this point.
  const acknowledgedRestartBitLockerEventIds =
    data.restartBitLockerEvents?.length
      ? await recordRestartBitLockerEvents(
        dbContext,
        { deviceId: scoped.deviceId, orgId: scoped.deviceOrgId, agentId, c },
        data.restartBitLockerEvents,
      )
      : [];

  // #1105 — the org transaction is now released. Fetch the manifest trust
  // keyset OUTSIDE it: getActiveTrustKeyset opens its own system-scoped
  // context/connection, so no withDbAccessContext(org) is held while it
  // acquires a second connection. (Returns the active signing keyset from
  // manifest_signing_keys; empty on hosted SaaS — see
  // docs/deploy/agent-update-trust-bootstrap.md, #625.)
  //
  // #8053: both this keyset and the delegations below are global, so they are
  // served from a 60 s process cache — their system context opens once per
  // process per TTL, not once per agent per beat. See MANIFEST_TRUST_CACHE_TTL_MS.
  // #8317 — the device was moved to another org or site after enrollment; the
  // agent still holds the old pair in agent.yaml and rejects every payload
  // bound to the new one. Send a signed assertion of the row's identity that
  // echoes this beat's nonce. Outside the org transaction for the same reason
  // as the keyset (#1105). Never creates the deployment key: without one, no
  // assertion is sent. Non-fatal: a missed assertion is retried next beat.
  //
  // #8382 — an agent that refused the assertion for this org/site says so on
  // its next beat; the assertion is then held back for a while (Redis TTL)
  // instead of being signed, and refused, on every beat.
  //
  // #8206 — a v2 agent gets a v2 assertion carrying the row's ownership epoch,
  // also when only the epoch it holds is behind (see
  // agentIdentityAssertionVersionToSign: an unreported epoch counts as 1, so a
  // never-moved device is never signed for). A v1 agent is unchanged.
  let identityAssertion: AgentIdentityAssertion | undefined;
  const identitySyncVersion = normalizeIdentitySyncProtocolVersion(
    data.securityCapabilities?.identitySyncProtocolVersion,
  );
  const reportedIdentity = identitySyncVersion !== 0 ? data.reportedIdentity : undefined;
  const identityRow = {
    id: scoped.deviceId,
    orgId: scoped.deviceOrgId,
    siteId: scoped.deviceSiteId,
    ownershipEpoch: scoped.deviceOwnershipEpoch,
  };
  if (reportedIdentity && reportedIdentity.deviceId !== identityRow.id) {
    warnIdentityDeviceMismatch(agentId, reportedIdentity.deviceId, identityRow.id);
  }
  const identityAssertionVersion = agentIdentityAssertionVersionToSign(reportedIdentity, identityRow, identitySyncVersion);
  if (
    reportedIdentity
    && identityAssertionVersion !== 0
    && !(await agentIdentityAssertionRefused({
      agentId,
      deviceId: identityRow.id,
      target: { orgId: identityRow.orgId, siteId: identityRow.siteId },
      rejection: data.identityAssertionRejection,
    }))
  ) {
    try {
      const identity = {
        agentId,
        deviceId: identityRow.id,
        orgId: identityRow.orgId,
        siteId: identityRow.siteId,
      };
      const signed = identityAssertionVersion === 2
        ? await signAgentIdentityAssertion({
          ...identity,
          ownershipEpoch: identityRow.ownershipEpoch,
          nonce: reportedIdentity.nonce,
        })
        : await signAgentIdentityAssertion({ ...identity, nonce: reportedIdentity.nonce });
      if (signed) {
        identityAssertion = signed;
      } else {
        warnIdentitySyncWithoutSigningKey();
      }
    } catch (err) {
      reportIdentityAssertionFailure(agentId, err);
    }
  }

  // #8318 §6.2 — the signed `rebind` directive, while this device is the
  // source of an open reattach intent. Only a device that declared the rebind
  // capability on THIS beat is looked up (one indexed system read, outside
  // the org transaction like the assertion above, #1105); every other beat
  // costs nothing. Non-fatal: a missed directive is re-sent next beat.
  const rebind = await rebindDirectiveForBeat({
    deviceId: scoped.deviceId,
    agentId: agent.agentId,
    rebindProtocolVersion: normalizeRebindProtocolVersion(data.securityCapabilities?.rebindProtocolVersion),
  });

  let manifestTrustKeys: ManifestTrustKey[] = [];
  try {
    manifestTrustKeys = await getActiveTrustKeysetCached();
  } catch (err) {
    console.error(`[heartbeat] Failed to load manifest trust keyset for agentId=${agentId}:`, err);
    captureException(err);
  }

  // Signed manifest key delegations (Wave 6 Task 7). This is the path that
  // actually drives fleet adoption of a rotation: enrollment happens once,
  // but every agent heartbeats.
  //
  // #1105 — fetched OUTSIDE the org transaction for the same reason as the
  // trust keyset directly above: getActiveManifestKeyDelegations opens its
  // own system-scoped context/connection, and acquiring that while still
  // holding the org connection self-deadlocks the pool under a mass agent
  // reconnect.
  //
  // A failure is non-fatal — commands, upgrades and token rotation all ride
  // on this response, and a rotation record is not worth failing them for.
  // The agent simply adopts on a later heartbeat.
  let manifestKeyDelegations: ManifestKeyDelegation[] = [];
  try {
    manifestKeyDelegations = await getActiveManifestKeyDelegationsCached();
  } catch (err) {
    console.error(`[heartbeat] Failed to load manifest key delegations for agentId=${agentId}:`, err);
    captureException(err);
  }

  // Policy probe config and helper settings are resolved in the policy context
  // below, but declared here because the merge below reads them. (Initialised
  // via `as` so TypeScript does not narrow them to `null`: it cannot see the
  // assignments made inside that callback.)
  let policyProbeConfig = null as PolicyProbeConfigUpdate | null;
  let helperSettings = null as HelperSettings | null;
  // #8616: read after the context below. Defaults to 'error', which also
  // covers a context that failed before the hierarchy load assigned it.
  let hierarchyOutcome = 'error' as 'loaded' | 'missing' | 'error';

  // #8142 (scaling W03 / W1a-2) — ONE post-commit context for every
  // policy-derived field, ORG-SCOPED: the org block's own `dbContext`
  // (accessibleOrgIds [org], accessiblePartnerIds [], currentPartnerId =
  // the agent's partner). It replaces the OneDrive and shared-policy SYSTEM
  // contexts, so RLS — not any WHERE clause — is the tenant boundary for every
  // read here: rows of other orgs and of other partners are invisible, and a
  // partner-wide policy is visible only through the SELECT-only
  // *_partner_wide_select branches. Opened only after the org transaction has
  // been released; it holds the only pooled connection (#1105), and nothing
  // here makes an HTTP call (OneDrive's Graph phase runs after it commits).
  //
  // 1. Hierarchy + policy set, in ONE savepoint. The hierarchy (W01) is read
  //    by `scoped.deviceId`, the device the agent authenticated as. The set is
  //    every candidate assignment for every heartbeat feature, in ONE statement
  //    (devicePolicySet.ts); each resolver applies its own rules to it.
  //    Outcomes:
  //    - MISSING: the device is not visible to its own org's context, or its
  //      org/partner is not the authenticated one (moved, deleted or
  //      re-parented after the org transaction committed). Skip EVERY policy
  //      builder: generating answers here would send defaults/reverts and cache
  //      them. For a legacy beat helper and PAM read false for this one beat,
  //      as they do whenever this context fails (the agent reads an absent
  //      value as off); a retain-state beat is told to keep both (#8616).
  //    - hierarchy ERROR: every resolver reads its own (W01's fallback). Their
  //      values reach legacy beats as before; a retain-state beat retains PAM
  //      and helper instead, and neither builder writes its device cache.
  //    - set ERROR: the hierarchy is kept (it was read before the failure);
  //      resolvers read their own assignments with it.
  // 2. Every result is written to an outer variable as soon as it is produced.
  //    The transaction is read-only, so a value read before a later statement
  //    aborted it is still right; a context that fails only skips the per-org
  //    cache fills.
  // 3. Order: with the set, everything up to OneDrive is pure TypeScript except
  //    the per-org cache misses (each in its own savepoint). OneDrive's DB phase
  //    (own savepoint, only when the set holds a OneDrive settings row,
  //    always when no set was loaded) runs before monitoring's secondary reads
  //    and the workload-inventory read, which run last: a SQL error there can
  //    then only lose monitoring and/or workload inventory, whose failure
  //    answer (omit) is safe.
  type PolicyConfigUpdates = {
    eventLogSettings: Record<string, unknown> | null;
    monitoringSettings: Record<string, unknown> | null;
    pamSettings: { uacInterceptionEnabled: boolean } | null;
    patchSourceSettings: { exclusiveWindowsUpdate: boolean } | null;
    featureUpdateSettings: RingFeatureUpdates | null;
    warrantySettings: { hpCmslOptedIn: boolean } | null;
    wakeOnLanSettings: { enabled: boolean; observeVendors?: string[] } | null;
    hardwareMonitoringSettings: Awaited<ReturnType<typeof buildHardwareMonitoringConfigUpdate>> | null;
    timeSyncSettings: Awaited<ReturnType<typeof buildTimeSyncConfigUpdate>> | null;
    workloadInventorySettings: Awaited<ReturnType<typeof buildWorkloadInventoryConfigUpdate>> | null;
  };
  const policyConfigs: PolicyConfigUpdates = {
    eventLogSettings: null,
    monitoringSettings: null,
    pamSettings: null,
    patchSourceSettings: null,
    featureUpdateSettings: null,
    warrantySettings: null,
    wakeOnLanSettings: null,
    hardwareMonitoringSettings: null,
    timeSyncSettings: null,
    workloadInventorySettings: null,
  };
  let onedrivePlan = null as OnedriveConfigPlan | null;
  // #7970 — whether this device is a UniFi collector; null = unknown this beat (key omitted).
  let unifiCollectorsAssigned = null as boolean | null;
  // #8053 W1a-1 per-org caches; under this org-scoped context a miss is stored
  // only for the exact org + partner the context was built for (#8142).
  const orgCacheFills = new DeferredCacheFills();
  try {
    await withDbAccessContext(dbContext, async () => {
      let beatHierarchy = null as DeviceHierarchy | null;
      let beatPolicySet = null as DevicePolicySet | null;
      let missingReason = 'absent' as 'absent' | 'org_mismatch' | 'partner_mismatch';
      let missingLoadedOrgId = null as string | null;
      let missingLoadedPartnerId = null as string | null;
      try {
        await withDbTransaction(async () => {
          const loaded = await loadDeviceHierarchy(scoped.deviceId);
          if (!loaded) {
            hierarchyOutcome = 'missing';
            missingReason = 'absent';
            return;
          }
          if (loaded.orgId !== scoped.deviceOrgId || loaded.orgId !== agent.orgId) {
            hierarchyOutcome = 'missing';
            missingReason = 'org_mismatch';
            missingLoadedOrgId = loaded.orgId;
            missingLoadedPartnerId = loaded.org?.partnerId ?? null;
            return;
          }
          if ((loaded.org?.partnerId ?? null) !== agent.partnerId) {
            hierarchyOutcome = 'missing';
            missingReason = 'partner_mismatch';
            missingLoadedOrgId = loaded.orgId;
            missingLoadedPartnerId = loaded.org?.partnerId ?? null;
            return;
          }
          beatHierarchy = loaded;
          hierarchyOutcome = 'loaded';
          beatPolicySet = await loadDevicePolicySet(loaded);
        });
      } catch (err) {
        console.error(`[agents] failed to load the device hierarchy or policy set for ${agentId}; resolvers read their own:`, err);
        captureException(err);
      }
      if (hierarchyOutcome === 'missing') {
        console.warn(`[agents] device ${scoped.deviceId} is not visible to its own org context (moved, deleted or re-parented mid-beat); omitting policy config this heartbeat`);
        // Tags carry the ids (Sentry has no separate extra channel here) so the
        // event says WHICH mismatch fired; ids are never used as a fingerprint.
        captureException(new Error('heartbeat policy context: device hierarchy not visible to its own org'), undefined, {
          reason: missingReason,
          deviceId: scoped.deviceId,
          agentOrgId: agent.orgId,
          loadedOrgId: missingLoadedOrgId ?? 'none',
          agentPartnerId: agent.partnerId ?? 'none',
          loadedPartnerId: missingLoadedPartnerId ?? 'none',
        });
        return;
      }

      const policyOpts = withPolicySet(beatPolicySet, beatHierarchy);
      const fillScope = beatHierarchy?.org
        ? { orgId: beatHierarchy.orgId, partnerId: beatHierarchy.org.partnerId }
        : undefined;
      const probePartnerOpts = beatHierarchy?.org ? { partnerId: beatHierarchy.org.partnerId } : undefined;
      // #8257: the device-keyed Redis policy caches are bound to the device's
      // org. With a hierarchy it supplies the org (already checked equal to
      // scoped.deviceOrgId above); without one this names it. No statement.
      const cachedPolicyOpts = { ...policyOpts, orgId: scoped.deviceOrgId };

      // Helper. Redis first (no statement on a hit). With the set the helper
      // resolves in memory and only the legacy org flag can read (its own
      // savepoint, on a per-org cache miss). Without it, the whole helper read
      // keeps its own savepoint, as before: a null helper delivers
      // helperEnabled:false to a legacy beat (a retain-state beat retains it),
      // so its SQL error must not abort the context.
      try {
        const cachedHelper = await readCachedHelperSettings(scoped.deviceId, scoped.deviceOrgId);
        if (cachedHelper && (cachedHelper.enabled || !scoped.checkAssistCredentials)) {
          helperSettings = cachedHelper;
        } else {
          const helperOpts = {
            ...policyOpts,
            revokeOnDisable: scoped.checkAssistCredentials && hierarchyOutcome === 'loaded',
            skipCacheRead: true,
            // #8616 (decision 13, approved override of the plan's OD13): a
            // value read without this beat's own hierarchy is never cached.
            skipCacheWrite: hierarchyOutcome !== 'loaded',
            loadOrgHelperSettings: (orgId: string) =>
              orgCacheFills.through(orgHelperSettingsCache, orgId, () => withDbTransaction(() => getOrgHelperSettings(orgId)), fillScope),
          };
          helperSettings = beatPolicySet
            ? await buildHelperConfigUpdate(scoped.deviceId, scoped.deviceOrgId, helperOpts)
            : await withDbTransaction(() => buildHelperConfigUpdate(scoped.deviceId, scoped.deviceOrgId, helperOpts));
        }
      } catch (err) {
        console.error(`[agents] failed to read helper settings for ${agentId}:`, err);
        captureException(err);
      }

      // Policy probe (per-org cache; savepoint only on a miss). automation_policies
      // carries its own partner-wide SELECT branch, so partner-wide compliance
      // policies (#2129) are visible in this org-scoped context.
      try {
        const cachedProbe = orgPolicyProbeCache.peek(scoped.deviceOrgId);
        policyProbeConfig = cachedProbe !== undefined
          ? cachedProbe
          : await withDbTransaction(() =>
            orgCacheFills.through(orgPolicyProbeCache, scoped.deviceOrgId, () =>
              buildPolicyProbeConfigUpdate(scoped.deviceOrgId, probePartnerOpts), fillScope),
          );
      } catch (err) {
        console.error(`[agents] failed to build policy probe config update for ${agentId}:`, err);
        captureException(err);
      }

      // Sentry on every feature: losing a policy silently is exactly #2930.
      try {
        policyConfigs.eventLogSettings = await buildEventLogConfigUpdate(scoped.deviceId, cachedPolicyOpts);
      } catch (err) {
        console.error(`[agents] failed to build event log config update for ${agentId}:`, err);
        captureException(err);
      }

      try {
        policyConfigs.hardwareMonitoringSettings = await buildHardwareMonitoringConfigUpdate(scoped.deviceId, cachedPolicyOpts);
      } catch (err) {
        console.error(`[agents] failed to build hardware monitoring config update for ${agentId}:`, err);
        captureException(err);
      }

      try {
        policyConfigs.pamSettings = await buildPamConfigUpdate(scoped.deviceId, {
          ...cachedPolicyOpts,
          // #8616: see the helper read above.
          skipCacheWrite: hierarchyOutcome !== 'loaded',
          loadOrgPamFallback: (orgId) =>
            orgCacheFills.through(orgPamFallbackCache, orgId, () => withDbTransaction(() => resolveOrgPamFallback(orgId)), fillScope),
        });
      } catch (err) {
        // Opt-in default: a resolver failure sends uacInterceptionEnabled:false
        // to a legacy agent (for an org that ENFORCES PAM this momentarily
        // drops elevation gating until the next successful heartbeat), and
        // `retainState: ['pam']` to a protocol-aware one (#8616). Not cached.
        console.error(
          `[agents] failed to build pam config update for ${agentId} — no PAM decision this heartbeat:`,
          err,
        );
        captureException(err);
      }

      // #1872 sole-patch-source enforcement: a resolver error omits the block
      // (never a revert); a successful resolve with no policy returns false.
      try {
        policyConfigs.patchSourceSettings = await buildPatchSourceConfigUpdate(scoped.deviceId, policyOpts);
      } catch (err) {
        console.error(`[agents] failed to build patch_source config update for ${agentId}:`, err);
        captureException(err);
      }

      // Windows feature-update policy from the device's update ring: same
      // posture as patch_source — an error omits the block (the agent keeps
      // its last policy), a successful resolve with no ring says block.
      try {
        policyConfigs.featureUpdateSettings = await buildFeatureUpdateConfigUpdate(scoped.deviceId, policyOpts);
      } catch (err) {
        console.error(`[agents] failed to build feature_update config update for ${agentId}:`, err);
        captureException(err);
      }

      // #5511 W02 HP CMSL: same shape as patch_source — an error only omits.
      try {
        policyConfigs.warrantySettings = await buildWarrantyConfigUpdate(scoped.deviceId, policyOpts);
      } catch (err) {
        console.error(`[agents] failed to build warranty config update for ${agentId}:`, err);
        captureException(err);
      }

      // Wake-on-LAN readiness (#10838 W02): an error only omits the block so
      // the agent keeps its current collection state. The builder's no-policy-set
      // fallback issues a query (a loaded set needs none), so that path runs in
      // its own transaction: a failure
      // is caught outside it and cannot poison the request transaction.
      try {
        // observe_vendors (observe-first amendment §1) is resolved for the
        // authenticated agent's partner: an env and code lookup, no query.
        policyConfigs.wakeOnLanSettings = beatPolicySet
          ? await buildWakeOnLanConfigUpdate(scoped.deviceId, policyOpts, agent.partnerId)
          : await withDbTransaction(() => buildWakeOnLanConfigUpdate(scoped.deviceId, policyOpts, agent.partnerId));
      } catch (err) {
        console.error(`[agents] failed to build wake_on_lan config update for ${agentId}:`, err);
        captureException(err);
      }

      // Time sync (index §F.2): an error only omits time_sync_settings.
      try {
        policyConfigs.timeSyncSettings = await buildTimeSyncConfigUpdate(scoped.deviceId, policyOpts);
      } catch (err) {
        console.error(`[agents] failed to build time sync config update for ${agentId}:`, err);
        captureException(err);
      }

      // OneDrive DB phase (#1105: no Graph call here). Its own savepoint, and
      // skipped outright when the set shows no OneDrive settings link at all.
      // The onedrive_device_state upsert happened in the org block, so
      // ingest-before-delivery ordering is preserved.
      try {
        const mayHaveOnedrive = !beatPolicySet
          || beatPolicySet.candidates.some((c) => c.links.onedrive_helper?.onedrive);
        if (mayHaveOnedrive) {
          onedrivePlan = await withDbTransaction(() => loadOnedriveHelperConfigPlan(scoped.deviceId, policyOpts));
        }
      } catch (err) {
        console.error(`[agents] failed to load onedrive_helper config for ${agentId}:`, err);
        captureException(err);
      }

      // Monitoring, then workload inventory. null = unresolved → omit (agent keeps its watches);
      // "no policy applies" arrives as { watches: [] } and must be sent (#2949).
      // With the set, a device with no monitors link costs no statement.
      try {
        policyConfigs.monitoringSettings = await buildMonitoringConfigUpdate(scoped.deviceId, cachedPolicyOpts) as Record<string, unknown> | null;
      } catch (err) {
        console.error(`[agents] failed to build monitoring config update for ${agentId}:`, err);
        captureException(err);
      }

      // Workload inventory (spec §7.2) after monitoring, in this context like
      // the others: an error, including an earlier resolver's SQL error that
      // aborted the context's transaction, only omits the key (the agent keeps
      // its last applied settings). A settings-cache hit is a Redis read only.
      try {
        policyConfigs.workloadInventorySettings = await buildWorkloadInventoryConfigUpdate(scoped.deviceId, policyOpts);
      } catch (err) {
        console.error(`[agents] failed to build workload inventory config update for ${agentId}:`, err);
        captureException(err);
      }

      // #7970 — UniFi collector presence hint (configUpdate.unifi_collectors_assigned).
      // The agent backs its collector-config fetch off to a long idle interval
      // while it has none; `true` here wakes it. Shares the unifi-collectors
      // route's negative cache (same key, same predicate), so a collector-less
      // device costs one savepoint per TTL, not one per beat. Last in this
      // context: an earlier aborting statement only omits the key (the agent
      // then keeps its idle re-check).
      try {
        unifiCollectorsAssigned = await orgCacheFills.through(
          agentCollectorAbsenceCache,
          agentCollectorAbsenceKey(scoped.deviceId, agent.orgId),
          () => withDbTransaction(() => deviceHasAgentCollectors(db, scoped.deviceId, agent.orgId)),
          fillScope,
          { keyOrgId: agent.orgId, shouldCache: (present) => !present },
        );
      } catch (err) {
        console.error(`[agents] failed to resolve UniFi collector presence for ${agentId}:`, err);
        captureException(err);
      }
    });
    // Stored only now that the context has committed (fillIfCurrent refuses to
    // run inside one). This line is reached ONLY on a real COMMIT: postgres.js
    // remembers the first statement that failed in the context's own scope,
    // even one the code above caught, and then sends ROLLBACK (never COMMIT)
    // and rejects with that error, so the flush is skipped (verified against
    // postgres 3.4.9, #8142). A failure inside a savepoint stays in the
    // savepoint's scope; the context still commits and its fills are safe:
    // every queued load ran in its own savepoint and returned, and a load
    // attempted after an abort fails at SAVEPOINT and is never queued.
    orgCacheFills.flush();
  } catch (err) {
    // Context setup failure, a statement that aborted the context (rejected
    // after ROLLBACK, see above), or a COMMIT failure. Values already written above are kept
    // (see 2.); anything not yet produced keeps its "no update this cycle"
    // null. By now the org transaction has committed and the claimed commands
    // are marked delivered, so this must never 500 the heartbeat.
    console.error(`[agents] policy config context failed for ${agentId}; delivering what was read before the failure:`, err);
    captureException(err);
  }

  // OneDrive Graph phase: after the policy context is released, with no DB
  // access (the plan carries every row it needs) — #1105.
  let onedriveSettings: OnedriveConfigUpdate | null = null;
  if (onedrivePlan) {
    try {
      onedriveSettings = await finishOnedriveHelperConfig(onedrivePlan);
    } catch (err) {
      console.error(`[agents] failed to build onedrive_helper config update for ${agentId}:`, err);
      captureException(err);
    }
  }
  const onedriveConfigUpdate = onedriveSettings
    ? { onedrive_helper_settings: onedriveSettings }
    : null;

  // #10190 W03 — the MSP identity drawn on every device prompt. Only for an
  // agent that speaks the block, and only when this beat's own hierarchy
  // loaded (the device's org and partner were just checked against the
  // authenticated ones). Otherwise, and on any resolution failure, the block
  // is OMITTED, never `cleared`: an absent block keeps the agent's last-known
  // identity, so a transient DB or Redis error never strips the MSP name from
  // a prompt. `cleared` is sent only when the device's org resolves no partner
  // row (services/promptIdentity.ts). Resolved here, after the policy context
  // is released: it runs its own short system read and may fetch the logo
  // (#1105). A sibling of helperSettings, not inside it: native prompts need
  // the identity on a device with no helper policy.
  let promptIdentity: Awaited<ReturnType<typeof buildHeartbeatPromptIdentity>>;
  if (data.securityCapabilities?.promptIdentityProtocolVersion && hierarchyOutcome === 'loaded') {
    try {
      promptIdentity = await buildHeartbeatPromptIdentity({
        deviceId: scoped.deviceId,
        orgId: scoped.deviceOrgId,
        partnerId: agent.partnerId,
      });
      if (!data.securityCapabilities?.promptIdentitySupportVersion && promptIdentity?.state === 'set') {
        const { support: _support, ...baseIdentity } = promptIdentity;
        promptIdentity = baseIdentity;
      }
      if (data.securityCapabilities?.promptIdentityTrayIconVersion !== 1 && promptIdentity?.state === 'set') {
        const { trayIcon: _trayIcon, ...baseIdentity } = promptIdentity;
        promptIdentity = baseIdentity;
      }
    } catch (err) {
      console.error(`[agents] failed to resolve the prompt identity for ${agentId}; block omitted:`, err);
      captureException(err);
    }
  }

  const {
    eventLogSettings,
    monitoringSettings,
    pamSettings,
    patchSourceSettings,
    featureUpdateSettings,
    warrantySettings,
    wakeOnLanSettings,
    hardwareMonitoringSettings,
    timeSyncSettings,
    workloadInventorySettings,
  } = policyConfigs;

  const policyConfigUpdate: Record<string, unknown> = {};
  if (eventLogSettings) {
    policyConfigUpdate.event_log_settings = eventLogSettings;
  }
  if (hardwareMonitoringSettings) {
    policyConfigUpdate.hardware_monitoring_settings = hardwareMonitoringSettings;
  }
  if (timeSyncSettings) {
    policyConfigUpdate.time_sync_settings = timeSyncSettings;
  }
  if (workloadInventorySettings) {
    policyConfigUpdate.workload_inventory_settings = workloadInventorySettings;
  }
  // null = couldn't resolve this cycle (device vanished mid-resolution, #5677,
  // or the resolver threw) → omit, and the agent keeps its watches. "No
  // monitoring policy applies" is NOT null: it arrives as `{ watches: [] }`
  // and must be sent, because the agent reads an absent key as "no change"
  // and would otherwise keep a deleted policy's watches forever (#2949).
  if (monitoringSettings) {
    policyConfigUpdate.monitoring_settings = monitoringSettings;
  }
  if (patchSourceSettings) {
    policyConfigUpdate.patch_source_settings = patchSourceSettings;
  }
  if (featureUpdateSettings) {
    policyConfigUpdate.feature_update_settings = toFeatureUpdateSettingsWire(featureUpdateSettings);
  }
  // Snake_case inside the block as well as outside (contract D6): this
  // assembly is where camelCase resolver output becomes wire keys, and the
  // agent's inner parse accepts either spelling. The mode is the vendor canary
  // stage for the agent's partner (#5511 observe-first §1): env and constants
  // only, no query, and outside the cached resolver so a canary or kill-switch
  // change applies on the next beat. Every key is always sent.
  if (warrantySettings) {
    policyConfigUpdate.warranty_settings = toWarrantySettingsWire(
      hpCmslMode(warrantySettings.hpCmslOptedIn, agent.partnerId),
    );
  }
  if (wakeOnLanSettings) {
    // observe_vendors is always sent, `[]` when off, so a revoked vendor
    // reaches the agent on the next heartbeat rather than waiting on an
    // absent key. It grants reads only; writes stay off (W06).
    policyConfigUpdate.wake_on_lan_settings = {
      enabled: wakeOnLanSettings.enabled,
      configure_settings: false,
      firmware_writes: [],
      observe_vendors: wakeOnLanSettings.observeVendors ?? [],
    };
  }
  const hasPolicyConfigUpdate = Object.keys(policyConfigUpdate).length > 0;

  const scopedConfigUpdate = scoped.mainResponse.configUpdate as Record<string, unknown> | null;
  const unifiHint = unifiCollectorsAssigned === null ? null : { unifi_collectors_assigned: unifiCollectorsAssigned };
  const configUpdate = policyProbeConfig || scopedConfigUpdate || hasPolicyConfigUpdate || onedriveConfigUpdate || unifiHint
    ? {
      ...(policyProbeConfig ?? {}),
      ...(scopedConfigUpdate ?? {}),
      ...policyConfigUpdate,
      ...(onedriveConfigUpdate ?? {}),
      ...(unifiHint ?? {}),
    }
    : null;

  // #8616 — PAM, helper and remote management: the legacy payload for every
  // beat except one that advertised retainStateProtocolVersion 1 (kill switch
  // HEARTBEAT_RETAIN_STATE_ENABLED=false forces legacy for all). Legacy keeps
  // the opt-in default: no PAM decision sends false, so we never prompt users
  // on a device that opted into nothing. Each key below sits at its pre-#8616
  // position (manageRemoteManagement overwrites its mainResponse slot), so a
  // legacy payload is byte-identical to before.
  const settingsDecision = buildSettingsDecisionFields({
    retainProtocol: normalizeRetainStateProtocolVersion(data.securityCapabilities?.retainStateProtocolVersion),
    enabled: retainStateKillSwitchEnabled(),
    policyHierarchyLoaded: hierarchyOutcome === 'loaded',
    pamSettings,
    // The only place helper settings leave for the agent. The customer portal
    // default is applied here, after either source (Redis or a fresh build),
    // so it is never cached and reaches entries cached before it existed.
    helperSettings: helperSettings && withAssistPortalDefault(helperSettings),
    remoteManagement: scoped.remoteManagement,
  });

  return c.json({
    ...scoped.mainResponse,
    manageRemoteManagement: settingsDecision.manageRemoteManagement,
    configUpdate,
    manifestTrustKeys,
    manifestKeyDelegations,
    uacInterceptionEnabled: settingsDecision.uacInterceptionEnabled,
    helperEnabled: settingsDecision.helperEnabled,
    helperSettings: settingsDecision.helperSettings,
    // #10190 — the prompt host kill switch (spec §3.1 rule 2). ALWAYS sent,
    // with or without a helper policy: the agent reads an absent block as an
    // empty list, so omitting it would be indistinguishable from the kill
    // switch. Server config only; the agent still needs the renderer's live
    // advertisement and its own build to speak a kind before using it.
    promptHost: { enabledKinds: enabledPromptKinds() },
    ...(promptIdentity ? { promptIdentity } : {}),
    acknowledgedRollbackObservationId,
    ...(acknowledgedRestartBitLockerEventIds.length > 0 ? { acknowledgedRestartBitLockerEventIds } : {}),
    ...(identityAssertion ? { identityAssertion } : {}),
    ...(rebind ? { rebind } : {}),
    ...(settingsDecision.retainState ? { retainState: settingsDecision.retainState } : {}),
  });
});

/**
 * Upper bound on check results accepted in one monitoring-results submit. The
 * agent sends one result per configured watch per check cycle; a policy holds
 * at most 200 watches (monitoringInlineSettingsSchema) and monitor-derived
 * watches are unioned on top, so this leaves generous headroom while bounding
 * the per-request insert and the per-result Redis/event work below.
 */
export const MAX_MONITORING_RESULTS_PER_REQUEST = 1000;
export { MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE, MAX_MONITORING_EVENTS_PER_REQUEST };

// Receive service/process monitoring check results from agent. Main agent
// credential only, like the other telemetry ingest routes (this router is
// mounted before the wildcard role guards, so it carries its own).
heartbeatRoutes.put('/:id/monitoring-results', requireAgentRole, bodyLimit({ maxSize: 1024 * 1024, onError: (c) => c.json({ error: 'Request body too large' }, 413) }), async (c) => {
  const agentId = c.req.param('id');
  const agent = c.get('agent') as { orgId?: string; partnerId?: string | null } | undefined;

  // `monitoring-results` is in SELF_MANAGED_DB_CONTEXT_ACTIONS (agentAuth.ts):
  // the middleware opens no request-long transaction here, so this handler
  // builds its own org-scoped context from the authenticated agent. Fail fast
  // rather than build a vacuous context that would RLS-deny every read.
  if (!agent?.orgId) {
    console.error(`[monitoring] monitoring-results submit with no org context agent=${agentId}`);
    return c.json({ error: 'Agent context missing organization' }, 401);
  }
  const dbContext = {
    scope: 'organization' as const,
    orgId: agent.orgId,
    accessibleOrgIds: [agent.orgId],
    // Partner-AXIS access (breeze_has_partner_access → writes) stays empty.
    accessiblePartnerIds: [],
    // Self-managed context: carry the partner id across explicitly, exactly
    // as the heartbeat / eventlogs handlers do.
    currentPartnerId: agent.partnerId ?? null,
  };

  let body: { results: Array<Record<string, unknown>> };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  if (!Array.isArray(body?.results) || body.results.length === 0) {
    return c.json({ error: 'results array required' }, 400);
  }
  if (body.results.length > MAX_MONITORING_RESULTS_PER_REQUEST) {
    return c.json({
      error: 'Too many results in one request',
      maxResults: MAX_MONITORING_RESULTS_PER_REQUEST,
    }, 413);
  }

  const { serviceProcessCheckResults } = await import('../../db/schema');
  const { getRedis } = await import('../../services/redis');
  const { publishEvent } = await import('../../services/eventBus');

  // Each element on its own: a malformed one is dropped, not a 500 for all.
  const parsed = parseMonitoringResults(body.results);

  // Phase 1 (one short org-scoped context): resolve the device and its watch
  // set, keep only results for configured watches, and persist them. Nothing
  // but DB work (and the policy-cache read the heartbeat also does) runs
  // while this transaction is open.
  type StoreOutcome =
    | { kind: 'not_found' }
    | { kind: 'insert_failed' }
    | {
        kind: 'stored';
        device: { id: string; orgId: string; siteId: typeof devices.$inferSelect['siteId'] };
        stored: MonitoringResult[];
        dropped: number;
      };
  const outcome = await withDbAccessContext(dbContext, async (): Promise<StoreOutcome> => {
    const [device] = await db
      .select()
      .from(devices)
      .where(eq(devices.agentId, agentId))
      .limit(1);

    if (!device) {
      return { kind: 'not_found' };
    }

    // The watch set the heartbeat delivers to this agent. Its own savepoint,
    // with the catch outside, so a resolver error cannot abort the insert.
    let watchSet: Awaited<ReturnType<typeof buildMonitoringConfigUpdate>> | undefined;
    try {
      watchSet = await withDbTransaction(() => buildMonitoringConfigUpdate(device.id, { orgId: device.orgId }));
    } catch (err) {
      console.warn(`[monitoring] watch set unresolved for device ${device.id}; keeping results unfiltered:`, err);
      watchSet = null;
    }
    const selection = selectConfiguredResults(parsed.results, watchSet);
    const dropped = parsed.dropped + selection.dropped;
    if (dropped > 0) {
      console.warn(
        `[monitoring] dropped ${dropped} of ${body.results.length} check result(s) for device ${device.id} ` +
        `(invalid=${parsed.dropped}, unconfigured_or_repeated=${selection.dropped}, watchSetKnown=${selection.watchSetKnown})`,
      );
    }

    // One stored row per watch per minimum interval: a result that arrives
    // sooner than that after the watch's latest row replaces it. The read is
    // its own savepoint with the catch outside; on failure every result gets
    // a row, so nothing is lost. The device's reports are serialized from
    // this read to commit by a transaction-scoped advisory lock taken in this
    // org transaction (not a savepoint), so two concurrent reports cannot
    // both find no row in the window and both insert.
    const now = new Date();
    const minIntervalMs = monitoringResultMinIntervalMs(watchSet?.check_interval_seconds);
    let latest: LatestMonitoringRow[] = [];
    if (selection.accepted.length > 0) {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`svc-mon-results:${device.id}`}, 0))`);
      try {
        const rows: unknown = await withDbTransaction(() => db
          .select({
            id: serviceProcessCheckResults.id,
            watchType: serviceProcessCheckResults.watchType,
            name: serviceProcessCheckResults.name,
            status: serviceProcessCheckResults.status,
            timestamp: serviceProcessCheckResults.timestamp,
          })
          .from(serviceProcessCheckResults)
          .where(and(
            eq(serviceProcessCheckResults.deviceId, device.id),
            inArray(serviceProcessCheckResults.name, [...new Set(selection.accepted.map((r) => r.name))]),
            gte(serviceProcessCheckResults.timestamp, new Date(now.getTime() - minIntervalMs)),
          ))
          .orderBy(desc(serviceProcessCheckResults.timestamp)));
        latest = Array.isArray(rows) ? rows as LatestMonitoringRow[] : [];
      } catch (err) {
        console.warn(`[monitoring] latest check results unreadable for device ${device.id}; storing every result:`, err);
        latest = [];
      }
    }
    const plan = planMonitoringWrites(selection.accepted, latest, now, minIntervalMs);
    const latestStatus = new Map(
      (latest as Array<LatestMonitoringRow & { status?: unknown }>).map((row) => [row.id, row.status]),
    );

    const rowValues = (r: MonitoringResult) => ({
      status: r.status,
      cpuPercent: r.cpuPercent,
      memoryMb: r.memoryMb,
      pid: r.pid,
      // #2434: details is an agent-supplied free-form blob surfaced in the
      // service-monitoring UI — redact secret-shaped strings before persistence.
      details: r.details ? redactSecretsDeep(r.details) : null,
      autoRestartAttempted: r.autoRestartAttempted,
      autoRestartSucceeded: r.autoRestartSucceeded,
    });
    const insertValues = plan.inserts.map((r) => ({
      orgId: device.orgId,
      deviceId: device.id,
      watchType: r.watchType,
      name: r.name,
      ...rowValues(r),
      timestamp: now,
    }));

    if (insertValues.length > 0 || plan.replacements.length > 0) {
      try {
        await withDbTransaction(async () => {
          if (insertValues.length > 0) {
            await db.insert(serviceProcessCheckResults).values(insertValues);
          }
          // A replacement keeps the row's timestamp, so the window stays
          // anchored at the row's first reading and a run of close results
          // gets a new row once the window has passed. A changed status is
          // dated at this reading, so a reader asking for rows since a time
          // sees the change.
          for (const { id, result } of plan.replacements) {
            const statusChanged = latestStatus.get(id) !== result.status;
            await db
              .update(serviceProcessCheckResults)
              .set(statusChanged ? { ...rowValues(result), timestamp: now } : rowValues(result))
              .where(and(eq(serviceProcessCheckResults.id, id), eq(serviceProcessCheckResults.deviceId, device.id)));
          }
        });
      } catch (err) {
        console.error(`[monitoring] failed to insert check results for device ${device.id}:`, err);
        return { kind: 'insert_failed' };
      }
    }

    return {
      kind: 'stored',
      device: { id: device.id, orgId: device.orgId, siteId: device.siteId },
      stored: selection.accepted,
      dropped,
    };
  });

  if (outcome.kind === 'not_found') {
    return c.json({ error: 'Device not found' }, 404);
  }
  if (outcome.kind === 'insert_failed') {
    return c.json({ error: 'Failed to store results' }, 500);
  }
  const { device, stored, dropped } = outcome;

  // Phase 2 (no DB context held): track consecutive failures in the device's
  // counter hash (one round trip) and publish the real-time events, at most
  // MAX_MONITORING_EVENTS_PER_REQUEST of them.
  const redis = getRedis();
  if (redis && stored.length > 0) {
    let counts: number[] | null = null;
    try {
      counts = await applyMonitoringFailureCounters(redis, device.id, stored);
    } catch (err) {
      // Includes a write refused because Redis is out of memory: no counter
      // moves and no event is published for this batch.
      console.warn(`[monitoring] Redis failure counter error for ${device.id}:`, err);
    }

    if (counts) {
      const notPublished = (error: unknown): void => {
        console.error(`[monitoring] device ${device.id}: a check event was not published:`, error);
        captureException(error);
      };
      let published = 0;
      let suppressed = 0;
      let uncounted = 0;
      stored.forEach((result, i) => {
        const value = counts![i] ?? 0;
        const isFailure = result.status !== 'running';
        if (isFailure && value < 0) {
          uncounted += 1;
          return;
        }
        if (!isFailure && !(value > 0)) return;
        if (published >= MAX_MONITORING_EVENTS_PER_REQUEST) {
          suppressed += 1;
          return;
        }
        published += 1;
        if (isFailure) {
          // Publish event for real-time UI updates
          void publishEvent(
            'monitoring.check_failed',
            device.orgId,
            { deviceId: device.id, name: result.name, watchType: result.watchType, status: result.status, consecutiveFailures: value },
            'agent-monitoring',
            { siteId: device.siteId }
          ).catch(notPublished);
        } else {
          void publishEvent(
            'monitoring.check_recovered',
            device.orgId,
            { deviceId: device.id, name: result.name, watchType: result.watchType, previousFailures: value },
            'agent-monitoring',
            { siteId: device.siteId }
          ).catch(notPublished);
        }
      });
      if (suppressed > 0 || uncounted > 0) {
        console.warn(
          `[monitoring] device ${device.id}: ${suppressed} event(s) over the per-request cap, ` +
          `${uncounted} failure(s) not counted (counter hash at ${MAX_MONITORING_FAILURE_COUNTERS_PER_DEVICE} fields)`,
        );
      }
    }
  }

  return c.json({ accepted: stored.length, ...(dropped > 0 ? { dropped } : {}) });
});

// Get agent config
// Main-agent only, by its own guard: the router as a whole stays open to the
// watchdog credential for its heartbeat.
heartbeatRoutes.get('/:id/config', requireAgentRole, async (c) => {
  // The untyped guard ahead of the handler widens the param type; the path
  // always carries it.
  const agentId = c.req.param('id') ?? '';

  const [device] = await db
    .select()
    .from(devices)
    .where(eq(devices.agentId, agentId))
    .limit(1);

  if (!device) {
    return c.json({ error: 'Device not found' }, 404);
  }

  return c.json({
    heartbeatIntervalSeconds: 60,
    metricsCollectionIntervalSeconds: 30,
    enabledCollectors: ['hardware', 'software', 'metrics', 'network']
  });
});
