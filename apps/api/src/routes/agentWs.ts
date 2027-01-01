import { Hono } from 'hono';
import type { WSContext } from 'hono/ws';
import type Redis from 'ioredis';
import { z } from 'zod';
import { renewRevocationLease } from '../services/remoteRevocationLease';
import { applyProbeResult, parseProbeCommandId } from '../services/assetProbe';
import { eq, and, or, ne, inArray, notInArray, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'crypto';
import { db, systemDbAccessContext, withDbAccessContext, withDbTransaction, withSystemDbAccessContext, runAfterDbContextCommit, runOutsideDbContext } from '../db';
import { dbWriteExpectingRows } from '../db/dbWriteExpectingRows';
import { isStatementTimeoutError } from '../db/requestStatementTimeout';
import { commandCasPriorStatusTags } from '../services/commandCasDiagnostics';
import { devices, deviceCommands, discoveryJobs, scriptExecutions, scriptExecutionBatches, remoteSessions, backupJobs, restoreJobs, tunnelSessions, supportSessions, organizations, partners } from '../db/schema';
import {
  handleTerminalOutput,
  getActiveTerminalSession,
  failTerminalStartForExactCommand,
} from './terminalWs';
import {
  closeDesktopRelayForStop,
  handleDesktopFrame,
  isDesktopSessionOwnedByAgent,
  settleDesktopStreamStart,
} from './desktopWs';
import { handleTunnelDataFromAgent, isTunnelOwnedByAgent, registerTunnelOwnership } from './tunnelWs';
import {
  endTunnelWithoutViewer,
  noteTunnelAgentDisconnected,
  noteTunnelAgentReconnected,
  releaseTunnelRelayState,
} from './tunnelRelayState';
import type { DiscoveredHostResult, DeviceAdjacency } from '../jobs/discoveryWorker';
import { verifiedNetworkSchema, type VerifiedNetwork } from '@breeze/shared';
import { lockSitesForNetworkGate } from '../services/learnedNetworks/siteLock';
import { attemptFromRecord, verifyDiscoveryResult } from '../services/learnedNetworks/verify';
import { GATE_FAILURE_MESSAGES } from '../services/learnedNetworks/messages';
import {
  buildBackupResultsJob,
  queueStoredBackupResult,
  type BackupResultsJob,
  type ProcessResultsResult,
} from '../jobs/backupEnqueue';
import { deviceHasBackupCatchUp, dispatchBackupCatchUpJobs } from '../jobs/backupCatchUp';
import { enqueueSnmpPollResults, type SnmpMetricResult } from '../jobs/snmpWorker';
import { enqueueMonitorCheckResult, recordMonitorCheckResult, type MonitorCheckResult } from '../jobs/monitorWorker';
import { deviceRowVersion, transitionDeviceOffline } from '../jobs/offlineDetector';
import { getRedis, isRedisAvailable } from '../services/redis';
import { isIP } from 'node:net';
import { checkIpHistoryNewRowBudget, processDeviceIPHistoryUpdate, recordIpHistoryNewRows } from '../services/deviceIpHistory';
import { processBackupVerificationResult } from './backup/verificationService';
import { storeBackupResult } from '../services/backupReceivedResult';
import {
  applyVaultSyncCommandResult,
  findRecentCompletedSnapshotForDevice,
  resolveVaultForResult,
} from '../services/vaultSyncPersistence';
import { claimConsumeOnce } from '../services/agentWorkExpectation';
import {
  applyBackupCommandAck,
  applyBackupProgress,
  applyBackupStartedAck,
  isBackupStartedAck,
  isBackupQueuedAck,
  isLegacyBackupTimeoutResult,
  tryParseBackupResultPayload,
} from '../services/backupProgress';
import { applyCommandProgress } from '../services/commandProgress';
import { backupCommandResultSchema } from './backup/resultSchemas';
import { unreadableBackupResultError } from '../services/backupResultPayload';
import { describeZodIssues } from '../lib/zodIssues';
import { matchRoleScopedAgentTokenHash, suspendAgentToken, type AgentCredentialRole } from '../middleware/agentAuth';
import { PARKED_DEVICE_REFUSAL, PARKED_REFUSAL_HEADER } from '../middleware/agentAuthParked';
import { AGENT_TOKEN_SUSPEND_REASON } from '../services/agentTokenSuspension';
import {
  enforceAgentCertificateBinding,
  readAgentCertificateAssertion,
  type AgentCertificateAssertion,
} from '../services/agentCertificateBinding';
import {
  checkDeviceStatus,
  checkDeviceTenantState,
  checkDeviceTokenSuspension,
} from '../middleware/deviceCredentialLifecycle';
import { agentTenantStateFromRow, isTenantStateActive } from '../services/tenantStatus';
import { agentAuthNegativeCache, type AgentAuthTerminalRejection } from '../middleware/agentAuthNegativeCache';
import { isUnassignedPoolOrgType } from '../services/unassignedPool/orgType';
import { isParkedDeliverableCommandType } from '../services/unassignedPool/deliveryEligibility';
import { createAuditLogAsync } from '../services/auditService';
import { ANONYMOUS_ACTOR_ID, writeAuditEvent, requestLikeFromSnapshot } from '../services/auditEvents';
import { redactSecretsFromOutput, redactOptionalSecretText, redactAgentResultErrorFields } from '../services/secretRedaction';
import { buildStoredCommandResult } from '../services/storedCommandResult';
import { detectResultValidationFamily, validateCriticalCommandResult, DR_COMMAND_TYPES, type CriticalResultFamily } from '../services/agentCommandResultValidation';
import { updateRestoreJobByCommandId, updateRestoreJobFromResult } from '../services/restoreResultPersistence';
import { captureException } from '../services/sentry';
import {
  AGENT_CREDENTIAL_REVOKED_CHANNEL,
  parseAgentCredentialRevocation,
} from '../services/agentCredentialRevocation';
import {
  DESKTOP_RECONNECT_GRACE_MS,
  endHeldDesktopSessionNow,
  holdDesktopPeerDropForReconnect,
} from '../services/desktopReconnectGrace';
import { ingestRestorePointOutcome } from '../services/restorePointIngest';
import { publishEvent } from '../services/eventBus';
import { revokeViewerSession } from '../services/viewerTokenRevocation';
import {
  commitDesktopTerminalIntent,
  confirmDesktopTerminalIntent,
  parseDesktopStopCommandId,
} from '../services/remoteDesktopTerminalIntent';
import {
  logSessionAudit,
  classifyConsentDenyAction,
  isUnsolicitedConsentReason,
  consentMarkerAuditDetails,
  consentMarkerIsCoherent,
  UNSOLICITED_CONSENT_REASONS,
  resolveConsentMarkerSessionId,
  parseDesktopStartCommandId,
} from './remote/helpers';
import { recordDesktopClipboardSummary, type DesktopClipboardSummary } from '../services/desktopClipboardAudit';
import { recordDesktopSessionEndedByUser } from '../services/desktopUserEnd';
import { originalRemoteSessionStart } from '../services/remoteSessionStaleness';
import { consentDeniedMessage } from './remote/consentTiming';
import { CONSENT_OCCUPANCIES, CONSENT_OUTCOMES } from './remote/consentGate';
import {
  activateDesktopStreamStart,
  type DesktopStreamStartActivation,
} from '../services/desktopStreamStartActivation';
import { getActiveTrustKeyset } from '../services/manifestSigning';
import { AGENT_SESSION_HEADER, COMMAND_RECONCILE_CAPABILITY, ERROR_CODES, nextAgentUpdateAttempt } from '@breeze/shared';
import { resolvePendingAgentCommand } from '../services/agentCommandAwait';
import {
  reconcileSoftwareInstallResult,
} from '../services/softwareDeploymentResult';
import { deploymentIdOfInstall, lockInstallRowOfCommand, type InstallRowLock } from '../services/softwareInstallRowLock';
import { policyWindowRowOf } from '../services/softwareDeploymentWaiting';
import { retryOnTransientLockError } from '../utils/pgErrors';
import { PG_UUID_REGEX, UUID_REGEX } from '../utils/uuid';
import { BoundedTtlMap } from '../utils/boundedTtlMap';
import {
  commandResultSchema as baseCommandResultSchema,
  commandResultResultByteLength,
  MAX_AGENT_COMMAND_ID_LENGTH,
  MAX_COMMAND_RESULT_BYTES,
} from './agents/schemas';
import {
  recordSnmpPollFailure,
  commandResultHandlers,
  deliverDiscoveryResults,
  type CommandResultAfterCommit,
} from '../services/commandResultHandlers';

import { terminalPayloadErasureSet } from '../services/sensitiveCommandPayload';
import { applyCommandAutomationTerminal } from '../services/automationTerminalEvidence';
import {
  commandAcceptsAgentResult,
  commandAcceptsAgentResultCondition,
  BACKUP_QUEUE_ACK_RESULT_STATUS,
} from '../services/commandResultAcceptance';
import { lockDeviceForAuditApplyResult } from '../services/auditApplyResultLock';
import {
  commandIncarnationAcceptedForCallerCondition,
  type CommandCallerIncarnation,
} from '../services/commandIncarnation';
import { updateOwnDeviceRow, type OwnDeviceRowIdentity } from '../services/agentOwnDeviceRow';
import { previousDeviceStatus, requestStatusTransitionReevaluation } from '../jobs/deviceGroupJobs';
import { recordAgentCredentialUse } from '../services/agentCredentialUse';
import { markCommandResultProcessingFailed } from '../services/commandResultProcessingFailure';
import { QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES } from '../services/commandTypes';
import { redactResultAgainstCommandSecrets } from '../services/commandSecretRedaction';
import { INSTANCE_ID } from '../services/instanceIdentity';
import { acceptAgentSocket, fixAgentPresenceEpoch, releaseAgentPresence, type AgentPresenceIdentity } from '../services/agentPresence';
import { createAgentSocketPresence, type AgentSocketPresence } from '../services/agentSocketPresence';
import {
  ORPHANED_RESULT_EXPECTATION_TTL_MS,
  consumeOrphanedResultExpectation,
  peekOrphanedResultExpectation,
  recordOrphanedResultExpectation as storeOrphanedResultExpectation,
  type OrphanedResultExpectation,
} from '../services/orphanedResultExpectations';
import { beginOfflineTransition } from '../services/admission/admissionRuntime';
import { DRAIN_CLOSE_CODE, DRAIN_CLOSE_REASON, type DrainableSocket } from '../services/apiProcessDrain';
import type { WsSetupSlot } from '../services/admission/wsUpgradeGate';
import { breezeRole } from '../config/env';
import { partnerTrustMode } from '../config/partnerTrustMode';
import type { PartnerTrustState } from '../db/schema/orgs';
import type { AgentEvictCloseCode } from '../services/agentCommandRelayEvict';
import {
  databaseTimeUpperBound,
  type DatabaseClockReading,
  type OneShotBinding,
  type OneShotNotSentReason,
  type OneShotWriteOutcome,
} from '../services/agentCommandOneShot';
import {
  evaluateCapability,
  isLifecycleCommand,
  loadTrustState,
  partnerIdForDevice,
} from '../services/partnerTrust';
import { checkAgentWsMessageBudget, checkAgentWsTunnelBudget, readTunnelFrame, rememberTunnelOverLimit } from '../services/agentWsMessageBudget';
import { teardownDisconnectedTunnels } from '../services/remoteSessionTeardown';
import {
  agentIceCandidateMessageSchema,
  appendAgentIceCandidate,
  type DesktopIceCandidateRelayFrame,
} from '../services/remoteDesktopIceTrickle';
import { beginAgentUpdateStatusWrite, finishAgentUpdateStatusWrite } from '../services/agentUpdateStatusCoalescer';
import { createLatestFrameRunner } from '../services/latestFrameRunner';
import { sniffCommandId, sniffTerminalMessageType } from '../services/agentWsTerminalMessageSniff';
import { registerConnectedAgentSource } from '../services/capacityMetrics';
import { registerLocalAgentSockets } from '../services/localAgentSockets';
import {
  commandDeliveryRecordTtlMs,
  countWithheldDelivery,
  deviceHasOpenSentCommands,
  parseAgentSessionHeader,
  recordCommandDeliveries,
  trackAgentSessionConnection,
} from '../services/commandDeliveryRecord';
import { deliveryHeld, inDeliveryTurn } from '../services/commandDeliveryOrder';
import { commandReconcileEnabledForOrg } from '../services/commandReconcileRollout';
import { AgentReconcile, isReconcileFrame } from './agentWsReconcile';
import { agentOnlineWriteSettled, agentReconnectedHere } from '../services/agentReconnectGrace';
import { deliverAgentStopUntilTaken, noteAgentStopAnswer } from '../services/agentStopDelivery';
import { apiSlotsConfigured } from '../services/apiSlots';
import { agentSocketEnded, endRemoteSessionsOnAgentMove } from './agentMoveTeardown';
import {
  recordAgentWsCredentialClose,
  recordAgentWsCredentialRecheck,
  recordAgentWsOnlineWriteFailure,
  type AgentWsOnlineWrite,
} from '../services/agentWsCredentialMetrics';
import { runWithPoolLane } from '../db/poolLane';
import { withPoolLane } from '../middleware/poolLane';
/** Capabilities advertised to agents in the post-connect `connected` message. */
export const AGENT_WS_CAPABILITIES = [
  'terminal_output_base64',
  'backup_run_async',
  'backup_queue_async',
  // #3578: agents send `command_progress` frames only when this is advertised.
  // Literal (not the imported constant) so the tuple stays `as const`; the
  // agentWs test pins it to COMMAND_PROGRESS_CAPABILITY.
  'command_progress',
  // #9182: agents trickle late desktop ICE candidates only when this is
  // advertised. Literal for the same reason as above; the agentWs test pins it
  // to DESKTOP_ICE_TRICKLE_CAPABILITY.
  'desktop_ice_trickle',
  // #12796: desktopCommandResultSchema declares result.consentRenderer, so an
  // agent may put it on a consent result. That object is .strict(): an API
  // without the field drops the whole result, which is why agents send it only
  // when this is advertised. Pinned to consentRendererCapability in
  // agent/internal/heartbeat/consent_gate.go.
  'consent_renderer',
] as const;

declare module 'hono' {
  interface ContextVariableMap {
    agentDb: AgentDbContext;
  }
}

const VALID_MONITOR_STATUSES = new Set(['online', 'offline', 'degraded']);
const PROVIDER_BACKED_BACKUP_COMMAND_TYPES = new Set(['hyperv_backup', 'mssql_backup']);
const MAX_DESKTOP_SESSION_ID_BYTES = 128;
type TunnelSessionStatus = 'pending' | 'connecting' | 'active' | 'disconnected' | 'failed';

function normalizeMonitorStatus(raw: string | undefined): 'online' | 'offline' | 'degraded' {
  if (raw && VALID_MONITOR_STATUSES.has(raw)) return raw as 'online' | 'offline' | 'degraded';
  return 'offline';
}

async function updateTunnelSessionForAuthenticatedDevice(
  tunnelId: string,
  authenticatedDeviceId: string,
  values: Partial<typeof tunnelSessions.$inferInsert>,
  statusGuard?: TunnelSessionStatus | readonly TunnelSessionStatus[]
): Promise<{ id: string; deviceId: string } | null> {
  if (!authenticatedDeviceId) return null;

  const conditions = [
    eq(tunnelSessions.id, tunnelId),
    eq(tunnelSessions.deviceId, authenticatedDeviceId),
  ];
  if (statusGuard) {
    conditions.push(typeof statusGuard === 'string'
      ? eq(tunnelSessions.status, statusGuard)
      : inArray(tunnelSessions.status, [...statusGuard]));
  }

  const [row] = await withSystemDbAccessContext(() =>
    db
      .update(tunnelSessions)
      .set(values)
      .where(and(...conditions))
      .returning({
        id: tunnelSessions.id,
        deviceId: tunnelSessions.deviceId,
      })
  );

  return row ?? null;
}

const OPEN_TUNNEL_STATUSES = ['pending', 'connecting', 'active'] as const satisfies readonly TunnelSessionStatus[];

/**
 * A result of the agent that comes late must not rewrite how, when and why a
 * tunnel ended: the first verdict stands (#13656 W3b; with one process too
 * since #14399 item 7). The page around a tunnel reads the reason.
 */
const FIRST_VERDICT_ONLY = OPEN_TUNNEL_STATUSES;

/**
 * Whether this is a tunnel of the device and it has ended. False for a row not
 * committed yet. Asked only when a guarded update matched nothing, to tell a
 * late result from a refused one.
 */
async function isEndedTunnelOfDevice(tunnelId: string, authenticatedDeviceId: string): Promise<boolean> {
  const [row] = await withSystemDbAccessContext(() =>
    db
      .select({ status: tunnelSessions.status })
      .from(tunnelSessions)
      .where(and(eq(tunnelSessions.id, tunnelId), eq(tunnelSessions.deviceId, authenticatedDeviceId)))
      .limit(1)
  );
  return row !== undefined && !(OPEN_TUNNEL_STATUSES as readonly string[]).includes(row.status);
}

const TUNNEL_OVER_BUDGET_REASON =
  'The device sent more data than the server accepts for one session. Start the session again.';

/**
 * End a tunnel whose agent sent more than its lane takes: a piece was refused,
 * and a stream with a gap is of no use. The reason goes on the row first, so the
 * teardown, which closes the viewer and the agent's side, does not write its own.
 */
async function endTunnelOverBudget(tunnelId: string, authenticatedDeviceId: string): Promise<void> {
  rememberTunnelOverLimit(tunnelId);
  if (await endTunnelWithoutViewer(tunnelId, TUNNEL_OVER_BUDGET_REASON)) return;
  try {
    await updateTunnelSessionForAuthenticatedDevice(tunnelId, authenticatedDeviceId, {
      status: 'disconnected',
      endedAt: new Date(),
      errorMessage: TUNNEL_OVER_BUDGET_REASON,
    }, FIRST_VERDICT_ONLY);
  } catch (err) {
    console.error(`[AgentWs] Failed to record why tunnel ${tunnelId} ended:`, err);
  }
  await teardownDisconnectedTunnels([{ id: tunnelId, type: 'tunnel', deviceId: authenticatedDeviceId }]);
}

function extractDesktopSessionId(commandId: string, prefix: 'desk-disconnect-' | 'desk-clipsum-' | 'desk-userend-'): string | null {
  if (!commandId.startsWith(prefix)) return null;
  const sessionId = commandId.slice(prefix.length);
  if (!sessionId || sessionId.length > MAX_DESKTOP_SESSION_ID_BYTES) {
    return null;
  }
  return sessionId;
}

function asObjectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function inferRestoreCommandType(restoreJob: {
  restoreType?: string | null;
  targetConfig?: unknown;
}): string {
  const targetConfig = asObjectRecord(restoreJob.targetConfig);
  const result = asObjectRecord(targetConfig.result);

  if (typeof result.commandType === 'string' && result.commandType.trim()) {
    return result.commandType;
  }
  if (restoreJob.restoreType === 'bare_metal') {
    return 'bmr_recover';
  }
  // #6974: application-level restores (routes/backup/{mssql,hyperv}.ts) stamp
  // `targetConfig.engine`; check it before the `hypervisor` heuristic below.
  if (targetConfig.engine === 'mssql') {
    return 'mssql_restore';
  }
  if (targetConfig.engine === 'hyperv') {
    return 'hyperv_restore';
  }
  if (targetConfig.mode === 'instant_boot') {
    return 'vm_instant_boot';
  }
  if (typeof targetConfig.hypervisor === 'string' && targetConfig.hypervisor.trim()) {
    return 'vm_restore_from_backup';
  }
  return 'backup_restore';
}

/**
 * Signature for per-command-type result handlers dispatched from processCommandResult.
 */
// #3097: the command-result handlers and their registry now live in
// `services/commandResultHandlers.ts` so the HTTP transport can dispatch the
// same code. See that module for the handler bodies.

// IMPORTANT #1 (#2556): when a verify/restore result is REJECTED by validation
// (malformed payload deepJsonParse can't rescue, or oversize stdout tripping the
// size limits), device_commands transitions to 'failed' but the per-type handler
// dispatch is skipped by the early return below — stranding the associated
// backup_verifications / restore_jobs row in 'running'/'pending' until the 30-min
// stale-timeout sweep. For these families we still run the handler on rejection
// so it drives the linked record to a terminal 'failed' via its normal failure
// path (normalizedResult.status === 'failed', error === the validation reason).
// Scoped to the verify (backup_verify / backup_test_restore) and restore
// (backup_restore) families — exactly the command types whose handlers finalize
// a linked record. The 'dr' family is deliberately excluded: its records are
// reconciled by the separate drExecution path above, not by a single handler.
const TERMINAL_TRANSITION_FAMILIES_ON_VALIDATION_FAILURE = new Set<CriticalResultFamily>([
  'verification',
  'restore',
]);

interface ActiveAgentConnection {
  ws: WSContext;
  partnerId: string | null;
  trustState: PartnerTrustState;
  /** Counts the announcements of a trust change that reached this socket. */
  trustAnnouncements?: number;
  credentialTokenHash?: string;
  credentialRevoked: boolean;
  /**
   * The device's org was a holding org when this socket was admitted. The
   * upgrade refuses such a device, so this is false for every real socket; it
   * is carried so the send primitive refuses non-removal commands on its own
   * should that admission ever change.
   */
  parked: boolean;
  /**
   * The fencing token this connection wrote into its presence lease. A
   * relay-evict job carries the token the producer read from the lease, and
   * disconnectAgentConnection closes this socket only when they match, so an
   * eviction can never close a newer connection (#4142).
   */
  connectionToken: string;
  /** This connection's presence lifecycle. Absent only on registerConnection's test sockets. */
  presence?: AgentSocketPresence;
  /**
   * A newer connection for the agent holds its presence lease (on another
   * process), and this socket is closing itself. It stays mapped until its
   * onClose; a command send skips it (#13656 W2b).
   */
  superseded?: true;
  /**
   * The device identity this socket cached at its handshake, for the batched
   * re-check (#13656 W2c, {@link revalidateLocalAgentSockets}). Absent only on
   * registerConnection's test sockets that do not give one.
   */
  identity?: AgentSocketIdentity;
  /** The agent session the upgrade named (#14621), or null: an agent without a command store, or an unusable header. */
  agentSessionId: string | null;
  /**
   * Whether this connection's welcome offers reconcile (#14621). Settled at the
   * upgrade, by this process's switch. A claim made elsewhere, or later, can want
   * its delivery recorded all the same.
   */
  reconcileOffered: boolean;
}

// Store active WebSocket connections and their connect-time trust snapshot by agentId.
const activeConnections = new Map<string, ActiveAgentConnection>();

/**
 * Production sockets that are upgraded but not in `activeConnections` yet:
 * onOpen still waits on a subscription or a trust read. Without a frame nothing
 * else would check their credential, however long that wait is, so the periodic
 * re-check covers them too (#14299).
 */
interface OpeningAgentSocket {
  agentId: string;
  ws: WSContext;
  credentialTokenHash: string;
  identity: ActiveAgentConnection['identity'];
  /** Closes the socket for good: every later frame on it is refused too. May throw. */
  end(decision: 'denied' | 'identity_changed'): void;
}
const openingSockets = new Set<OpeningAgentSocket>();

/**
 * Sockets an operator drain closed (#14262, services/apiProcessDrain.ts). The
 * agent was told when to come back, so their close or error leaves the
 * offline flip to the offline detector, as admission does under load: the
 * lease is still released at once. Weak: an entry goes with its socket.
 */
const drainedSockets = new WeakSet<WSContext>();

const PARTNER_TRUST_CHANGED_CHANNEL = 'partner-trust:changed';
let partnerTrustSubscriber: Redis | null = null;
let partnerTrustSubscriptionPromise: Promise<void> | null = null;

let agentCredentialSubscriber: Redis | null = null;
let agentCredentialSubscriptionPromise: Promise<void> | null = null;

// The Redis revocation signal is the immediate path for a credential reset;
// this DB lease is the fallback when Redis is unavailable. 30 s keeps that
// fallback bounded without a `devices` read every few seconds per socket.
export const AGENT_CREDENTIAL_RECHECK_TTL_MS = 30_000;
export const AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS = 2_000;
/**
 * How long a socket may keep its last confirmed authorization while every
 * re-check is indeterminate (DB error, pool-acquire timeout, bounded wait
 * exceeded), measured from the last confirmed check (#8838). A definitive
 * denial or the Redis revocation signal still closes at once.
 */
export const AGENT_CREDENTIAL_RECHECK_GRACE_MS = 120_000;
/** Close reason for a definitive negative lifecycle/credential answer. */
const AGENT_CREDENTIAL_DENIED_CLOSE_REASON = 'Device no longer authorized';
/**
 * Close reason when authorization could not be confirmed within the grace
 * window. Deliberately distinct from the denial reason so a mass close caused
 * by an infrastructure failure is recognisable in agent logs (#8838).
 */
const AGENT_CREDENTIAL_UNVERIFIED_CLOSE_REASON = 'Device authorization could not be verified';
/**
 * #8318 §6.4 (F5): the device row no longer matches the identity the socket
 * cached at its handshake (it moved org or site, or the partner changed). The
 * credential itself still holds, so this is not a denial: the socket closes
 * with 4040, the code the Go agent treats as a plain reconnect
 * (agent/internal/websocket/reconnect_backoff.go `closeReconnectRequired`), as
 * an org move or a pool assignment does, and the agent re-authenticates and
 * caches the row's current identity.
 */
export const AGENT_IDENTITY_CHANGED_CLOSE_CODE = 4040;
export const AGENT_IDENTITY_CHANGED_CLOSE_REASON = 'Device identity changed, reconnect required';
/** Close code for a definitive credential/lifecycle denial (abnormal backoff on the agent). */
const AGENT_CREDENTIAL_DENIED_CLOSE_CODE = 4001;
/**
 * #13656 W2a: a newer socket for the same agent, usually on another API
 * process, holds the presence lease, so this leftover closes itself. The Go
 * agent treats any code but 1000/1001/4040 as abnormal and backs off.
 */
export const AGENT_LEASE_SUPERSEDED_CLOSE_CODE = 4042;
export const AGENT_LEASE_SUPERSEDED_CLOSE_REASON = 'superseded';
/** WebSocket readyState OPEN (WSContext reports the ws library's value). */
const WS_READY_STATE_OPEN = 1;
const AGENT_CREDENTIAL_UNKNOWN_WARN_INTERVAL_MS = 60_000;
/**
 * After an indeterminate re-check, the socket waits this long before asking
 * the DB again. A fast-failing outage (connection refused) would otherwise
 * re-query and log on every frame of every socket.
 */
export const AGENT_CREDENTIAL_RECHECK_UNKNOWN_RETRY_MS = 5_000;

/**
 * Outcome of a live lifecycle/credential re-check. `unknown` means the check
 * could not be answered (query error, pool-acquire timeout); it is never a
 * denial on its own (#8838). `identity_changed` (#8318 §6.4, F5) is only ever
 * returned when the caller passes the socket's cached identity: the credential
 * still holds but the row's id/org/site/partner differs from it, which closes
 * the socket for a reconnect (4040), not as a credential denial (4001).
 */
export type AgentDeviceAuthorization = 'authorized' | 'denied' | 'identity_changed' | 'unknown';
export const AGENT_CREDENTIAL_SUBSCRIBE_TIMEOUT_MS = 1_000;

/**
 * The close codes a revocation may ask for: 4001 (a credential denial, the
 * default; the agent backs off) or 4040 (reconnect at once: #8318 §6.4, the
 * install was reattached and its next connection is as the target device).
 */
export type AgentCredentialRevocationCloseCode = typeof AGENT_CREDENTIAL_DENIED_CLOSE_CODE | typeof AGENT_IDENTITY_CHANGED_CLOSE_CODE;
const AGENT_CREDENTIAL_REVOKED_CLOSE_REASON = 'Agent credentials revoked';


/** Apply a cluster revocation only to the socket admitted by a revoked hash. */
export function handleAgentCredentialRevocation(msg: unknown): boolean {
  const event = parseAgentCredentialRevocation(msg);
  if (!event) return false;
  return disconnectAgentCredentialGeneration(
    event.agentId,
    event.revokedTokenHashes,
    event.closeReason ?? AGENT_CREDENTIAL_REVOKED_CLOSE_REASON,
    event.closeCode ?? AGENT_CREDENTIAL_DENIED_CLOSE_CODE,
  ) !== 'not-connected';
}

export function disconnectAgentCredentialGeneration(
  agentId: string,
  revokedTokenHashes: string[],
  reason: string,
  closeCode: AgentCredentialRevocationCloseCode = AGENT_CREDENTIAL_DENIED_CLOSE_CODE,
): AgentWsDisconnectResult {
  const connection = activeConnections.get(agentId);
  if (!connection?.credentialTokenHash) return 'not-connected';
  if (!revokedTokenHashes.includes(connection.credentialTokenHash)) return 'not-connected';
  connection.credentialRevoked = true;
  recordAgentWsCredentialClose('revoked');
  try {
    connection.ws.close(closeCode, reason);
  } catch (error) {
    console.error(`credential revocation close failed for ${agentId.slice(0, 12)}:`, error);
    captureException(error instanceof Error ? error : new Error(String(error)));
    return 'close-failed';
  }
  return 'closed';
}

function initializeAgentCredentialSubscription(): Promise<void> {
  if (agentCredentialSubscriptionPromise) return agentCredentialSubscriptionPromise;
  const redis = getRedis();
  if (!redis || typeof redis.duplicate !== 'function') return Promise.resolve();

  // Allow resubscription to wait for Redis recovery beyond the request deadline.
  const subscriber = redis.duplicate({
    connectionName: 'breeze:agent-ws:credential-revocation',
    commandTimeout: undefined,
  });
  agentCredentialSubscriber = subscriber;
  subscriber.on('message', (channel: string, message: string) => {
    if (channel === AGENT_CREDENTIAL_REVOKED_CHANNEL) {
      handleAgentCredentialRevocation(message);
    }
  });
  subscriber.on('error', (error: Error) => {
    console.error('[AgentWs] Credential-revocation Redis subscriber error:', error.message);
  });

  let subscribePromise: Promise<unknown>;
  try {
    subscribePromise = subscriber.subscribe(AGENT_CREDENTIAL_REVOKED_CHANNEL);
  } catch (error) {
    console.error('[AgentWs] Failed to start credential-revocation subscription:', error);
    try {
      subscriber.disconnect();
    } catch {
      // Best-effort cleanup of a subscriber that failed during construction.
    }
    agentCredentialSubscriber = null;
    return Promise.resolve();
  }

  let boundedStartup: Promise<void>;
  boundedStartup = new Promise<void>((resolve) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.warn('[AgentWs] Credential-revocation subscription startup timed out; using DB lease');
      try {
        subscriber.disconnect();
      } catch {
        // The authoritative DB generation check below remains available.
      }
      if (agentCredentialSubscriber === subscriber) agentCredentialSubscriber = null;
      if (agentCredentialSubscriptionPromise === boundedStartup) agentCredentialSubscriptionPromise = null;
      resolve();
    }, AGENT_CREDENTIAL_SUBSCRIBE_TIMEOUT_MS);

    void subscribePromise.then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve();
    }).catch((error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      console.error('[AgentWs] Failed to subscribe to credential revocations:', error);
      try {
        subscriber.disconnect();
      } catch {
        // Best-effort cleanup; admission still falls back to the DB lease.
      }
      if (agentCredentialSubscriber === subscriber) agentCredentialSubscriber = null;
      if (agentCredentialSubscriptionPromise === boundedStartup) agentCredentialSubscriptionPromise = null;
      resolve();
    });
  });
  agentCredentialSubscriptionPromise = boundedStartup;
  return boundedStartup;
}

// The publisher and the message shape live in services/agentCredentialRevocation.ts
// (#13656 W2c), so routing publishes on every role without loading this module.
export {
  publishAgentCredentialRevocation,
  type AgentCredentialRevocation,
  type AgentCredentialRevocationPublishResult,
} from '../services/agentCredentialRevocation';

/**
 * The partner whose trust a socket follows: without one at the handshake, the
 * one the upgrade authenticated. The announcement and the re-check ask here,
 * so neither misses a socket that the other changes.
 */
function trustPartnerOf(conn: ActiveAgentConnection): string | null {
  return conn.partnerId ?? conn.identity?.partnerId ?? null;
}

export async function handleTrustChanged(msg: unknown): Promise<void> {
  let parsed: unknown = msg;
  if (typeof msg === 'string') {
    try {
      parsed = JSON.parse(msg);
    } catch {
      return;
    }
  }
  if (!parsed || typeof parsed !== 'object') return;

  const { partnerId, trustState } = parsed as {
    partnerId?: unknown;
    trustState?: unknown;
  };
  if (
    typeof partnerId !== 'string'
    || !['probation', 'trusted', 'restricted'].includes(String(trustState))
  ) {
    return;
  }

  for (const connection of activeConnections.values()) {
    if (trustPartnerOf(connection) === partnerId) {
      connection.partnerId = partnerId;
      connection.trustState = trustState as PartnerTrustState;
      connection.trustAnnouncements = (connection.trustAnnouncements ?? 0) + 1;
    }
  }
}

function initializePartnerTrustSubscription(): Promise<void> {
  if (partnerTrustSubscriptionPromise) return partnerTrustSubscriptionPromise;
  const redis = getRedis();
  if (!redis || typeof redis.duplicate !== 'function') return Promise.resolve();

  // Allow resubscription to wait for Redis recovery beyond the request deadline.
  const subscriber = redis.duplicate({
    connectionName: 'breeze:agent-ws:partner-trust',
    commandTimeout: undefined,
  });
  partnerTrustSubscriber = subscriber;
  subscriber.on('message', (channel: string, message: string) => {
    if (channel === PARTNER_TRUST_CHANGED_CHANNEL) {
      void handleTrustChanged(message);
    }
  });
  subscriber.on('error', (error: Error) => {
    console.error('[AgentWs] Partner-trust Redis subscriber error:', error.message);
  });
  partnerTrustSubscriptionPromise = subscriber.subscribe(PARTNER_TRUST_CHANGED_CHANNEL)
    .then(() => undefined)
    .catch((error: unknown) => {
      console.error('[AgentWs] Failed to subscribe to partner-trust changes:', error);
      partnerTrustSubscriber = null;
      partnerTrustSubscriptionPromise = null;
    });
  return partnerTrustSubscriptionPromise;
}

// Delivery epoch, monotonic per agent. Bumped every time a socket is installed
// in `activeConnections`, so every command is dispatched on a known epoch.
//
// A superseded socket stays readable for as long as its close frame takes to
// land, and its onMessage closure keeps its original authorization. Without an
// epoch, a result (including a desktop/terminal stop result) submitted on that
// dying socket is indistinguishable from one submitted on the live connection —
// which is exactly how a stale generation gets to speak for the current one.
// Result-bearing frames therefore require proof that they arrived on the same
// epoch the command was delivered on: the socket must still be the mapped one.
const agentSocketEpochs = new Map<string, number>();
let lastAgentSocketEpoch = 0;

function installAgentSocketEpoch(agentId: string): number {
  lastAgentSocketEpoch += 1;
  agentSocketEpochs.set(agentId, lastAgentSocketEpoch);
  return lastAgentSocketEpoch;
}

/**
 * Exact delivery-epoch proof for a frame received on `ws`. Both halves matter:
 * the epoch rules out a socket that was replaced and re-replaced, and the map
 * identity rules out a socket that was never installed at all.
 */
function ownsCurrentAgentSocket(agentId: string, ws: WSContext, epoch: number): boolean {
  return agentSocketEpochs.get(agentId) === epoch && activeConnections.get(agentId)?.ws === ws;
}

/**
 * Drop an agent's connection outright. Both maps move together: leaving an
 * epoch behind is harmless for correctness (the proof ANDs epoch equality with
 * map identity, so it stays closed) but the map would never shrink for an agent
 * that never reconnects.
 */
function evictAgentSocket(agentId: string): void {
  const evicted = activeConnections.get(agentId);
  activeConnections.delete(agentId);
  agentSocketEpochs.delete(agentId);
  // Fenced by the evicted connection's own identity (#13656 W2a): a newer
  // socket's lease, here or on another process, is never touched.
  if (evicted?.presence) evicted.presence.release();
  else if (evicted) void releaseAgentPresence(agentId, { connectionToken: evicted.connectionToken, acceptedAt: 0, epoch: null });
  agentSocketEnded(agentId);
}

/**
 * The presence epoch of the socket this process holds for `agentId`, or
 * `null` (no socket here, or Redis has not given it one yet). #13656 W2a.
 */
export function getAgentPresenceEpoch(agentId: string): number | null {
  return activeConnections.get(agentId)?.presence?.identity.epoch ?? null;
}

/**
 * The agent whose socket here carries `connectionToken`, with that socket's
 * presence epoch (`null` while unknown); `null` when this process holds no such
 * socket. A scan: called when a viewer connects, never per agent message. #13656 W3a1.
 */
export function findAgentSocketByToken(connectionToken: string): { agentId: string; epoch: number | null } | null {
  for (const [agentId, conn] of activeConnections) {
    if (conn.connectionToken === connectionToken) return { agentId, epoch: conn.presence?.identity.epoch ?? null };
  }
  return null;
}

// Track per-agent ping/pong state for stale connection detection
interface AgentPingState {
  pingInterval: ReturnType<typeof setInterval>;
  lastPongAt: number;
  // Finding #4: the socket this ping state belongs to. onClose/onError use it to
  // delete ONLY their own ping state — a superseded orphan closing must never
  // clobber the live (newer) socket's ping state, mirroring the
  // `activeConnections.get(agentId) === ws` guard on the connection map.
  ws: WSContext;
}
const agentPingStates = new Map<string, AgentPingState>();
const AGENT_PING_INTERVAL_MS = 30_000;
const AGENT_PONG_TIMEOUT_MS = 10_000;

// F5: a `vault-auto-sync-<snapshotID>` result is only honored if a real,
// recently-COMPLETED backup snapshot exists for the authenticated device with
// that snapshot id. Auto-sync runs right after a backup, but the agent may be
// slow or reconnect, so the window is generous; dropping a legitimate late
// result only degrades vault state to "not-synced" (fail-safe).
const VAULT_AUTO_SYNC_SNAPSHOT_FRESHNESS_MS = 24 * 60 * 60 * 1000; // 24h
const MONITOR_COMMAND_TYPES = new Set(['network_ping', 'network_tcp_check', 'network_http_check', 'network_dns_check']);

// #4135: the dispatch records behind orphaned results live in Redis (see
// services/orphanedResultExpectations.ts), so a result that reaches a replica
// other than the one that sent the command is still honored.
function recordOrphanedResultExpectation(agentId: string, command: AgentCommand): void {
  const payload = command.payload ?? {};
  const expiresAt = Date.now() + ORPHANED_RESULT_EXPECTATION_TTL_MS;
  // The send path is synchronous. The store never rejects, and a later read on
  // this process waits for the write, so the promise can be dropped here.
  const record = (expectation: OrphanedResultExpectation) =>
    void storeOrphanedResultExpectation(command.id, expectation);

  if (command.type === 'snmp_poll') {
    const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId : null;
    if (!deviceId) return;
    record({ agentId, kind: 'snmp', targetId: deviceId, expiresAt });
    return;
  }

  // Spec §5 — a probe is a network_ping carrying probeAssetId instead of a
  // monitorId. Checked FIRST: the monitor branch below would otherwise swallow
  // it and record nothing, because a probe has no monitorId.
  if (command.type === 'network_ping' && typeof payload.probeAssetId === 'string') {
    const probeAssetId = payload.probeAssetId;
    const probeSiteId = typeof payload.probeSiteId === 'string' ? payload.probeSiteId : null;
    const target = typeof payload.target === 'string' ? payload.target : null;
    if (!probeSiteId || !target) return;
    record({ agentId, kind: 'probe', targetId: probeAssetId, ipAddress: target, siteId: probeSiteId, expiresAt });
    return;
  }

  if (MONITOR_COMMAND_TYPES.has(command.type)) {
    const monitorId = typeof payload.monitorId === 'string' ? payload.monitorId : null;
    if (!monitorId) return;
    record({ agentId, kind: 'monitor', targetId: monitorId, expiresAt });
  }
}

// Message types from agent
// #3097: one definition of the agent command-result payload for BOTH transports.
//
// The shared base lives in `routes/agents/schemas.ts`; the websocket envelope is
// that base plus the two fields only a socket needs — `type` (discriminator) and
// `commandId` (no URL path to read it from). REST consumes the base directly and
// takes its id from the path.
//
// This also retires a real divergence: the copy that used to live here measured
// the 1 MB `result` cap with `.length` (UTF-16 code units), so this path accepted
// roughly 3x the intended budget for CJK-heavy output while REST rejected at
// 1 MB. The base's cap is a `.refine()` on the `result` FIELD rather than on the
// object, which is what makes `.extend()` possible here — a `.refine()` on the
// object would return a `ZodEffects` with no `.extend()`, and we would be back to
// duplicating the very thing this removes.
const commandResultSchema = baseCommandResultSchema.extend({
  type: z.literal('command_result'),
  commandId: z.string().max(MAX_AGENT_COMMAND_ID_LENGTH),
});

type AgentCommandResult = z.infer<typeof commandResultSchema>;

/**
 * MAX_PRECISE_RESULT_MEASURE_BYTES bounds when the rejection path is willing to
 * re-serialise a `result` body to report its exact size.
 *
 * `commandResultResultByteLength` runs a synchronous `JSON.stringify` over a
 * just-parsed object, and this branch is reached by definition on messages that
 * failed validation — including unbounded ones. No `maxPayload` is configured
 * on the agent WebSocket server, so `ws` allows frames up to its 100 MiB
 * default, and pre-fix agents still in the field send genuinely unbounded
 * results (#3001's original report was a 64 MB payload). Stringifying that on
 * the event loop to produce a log field is a self-inflicted stall, and this
 * repo has form for exactly that (#3236).
 *
 * Above the threshold the frame size is reported instead — a lower bound that
 * is already enough to diagnose an oversize rejection, and free to compute.
 */
export const MAX_PRECISE_RESULT_MEASURE_BYTES = 8_000_000;

/**
 * MAX_ECHOED_FIELD_CHARS clamps the agent-supplied strings echoed back in a
 * rejection. They come off an UNVALIDATED message — that is the whole point of
 * this branch — so their length is whatever the agent chose to send.
 */
export const MAX_ECHOED_FIELD_CHARS = 200;

/** MAX_ECHOED_ISSUES clamps how many Zod issues ride back in the reply. */
export const MAX_ECHOED_ISSUES = 10;

/**
 * buildAgentMessageRejection assembles the log line and the error frame for a
 * message that failed schema validation.
 *
 * #3001: this branch used to be a bare `console.warn` carrying only the raw Zod
 * issues. When it rejected a `command_result` — the terminal status of a job
 * the server is actively waiting on — the operator saw no commandId, no size
 * and no message type, and none of the downstream backup logs, which live in
 * `processCommandResult` past this early return. The result read as having
 * vanished in transit, and a backup that had succeeded was reaped as stalled 15
 * minutes later.
 *
 * A rejected `command_result` is a LOST TERMINAL STATUS, so it logs at error
 * with everything needed to identify the job; anything else stays a warning.
 *
 * Pure and exported so the frame shape can be pinned by a test: the agent side
 * parses `messageType`/`commandId` off this object (see `logServerErrorFrame`
 * in agent/internal/websocket/client.go), and a rename on either side silently
 * returns the agent to the no-trace state this issue was about.
 */
export function buildAgentMessageRejection(args: {
  agentId: string;
  message: unknown;
  frameBytes: number;
  issues: z.ZodIssue[];
}): {
  level: 'error' | 'warn';
  log: string;
  frame: {
    type: 'error';
    code: 'INVALID_MESSAGE';
    message: string;
    messageType: string;
    commandId?: string;
    details: z.ZodIssue[];
  };
} {
  const { agentId, message, frameBytes, issues } = args;
  // `message` is unvalidated and need not even be an object (a bare JSON number
  // or null both reach here), so every read is guarded.
  const raw = (message ?? {}) as Record<string, unknown>;
  const clamp = (v: unknown): string | undefined =>
    typeof v === 'string' ? v.slice(0, MAX_ECHOED_FIELD_CHARS) : undefined;

  const messageType = clamp(raw.type) ?? 'unknown';
  const commandId = clamp(raw.commandId);
  const details = issues.slice(0, MAX_ECHOED_ISSUES);
  const frame = {
    type: 'error' as const,
    code: 'INVALID_MESSAGE' as const,
    message: 'Invalid message format',
    // Echoed so the agent can attribute the rejection to the command it sent.
    // Without these the agent sees an unattributable error frame and has
    // nothing to log against the job.
    messageType,
    ...(commandId !== undefined ? { commandId } : {}),
    details,
  };

  if (messageType !== 'command_result') {
    return {
      level: 'warn',
      log: `Invalid message from agent ${agentId} (type=${messageType}, frameBytes=${frameBytes}):`,
      frame,
    };
  }

  let resultBytes: string;
  if (frameBytes >= MAX_PRECISE_RESULT_MEASURE_BYTES) {
    resultBytes = `unmeasured(frame ${frameBytes}B exceeds the ${MAX_PRECISE_RESULT_MEASURE_BYTES}B measure threshold)`;
  } else {
    const measured = commandResultResultByteLength(raw.result);
    resultBytes = measured === null ? 'unencodable' : String(measured);
  }

  return {
    level: 'error',
    log:
      `[AgentWs] REJECTED command_result from agent ${agentId} — the job will have no ` +
      `terminal status and will be failed by a reaper. commandId=${commandId ?? 'unknown'} ` +
      `frameBytes=${frameBytes} resultBytes=${resultBytes} ` +
      `resultLimitBytes=${MAX_COMMAND_RESULT_BYTES}:`,
    frame,
  };
}

function commandResultToStdout(result: AgentCommandResult): string | undefined {
  return result.stdout ??
    (result.result !== undefined ? JSON.stringify(result.result) : undefined);
}

function rejectMalformedCriticalResult(
  commandType: string,
  result: AgentCommandResult,
  error: unknown
): { normalizedResult: AgentCommandResult; stdout: string | undefined; message: string } {
  const message = error instanceof Error ? error.message : 'unknown validation error';
  const reason = `Rejected malformed ${commandType} result: ${message}`;
  return {
    normalizedResult: {
      ...result,
      status: 'failed',
      error: reason,
    },
    stdout: commandResultToStdout(result),
    message: reason,
  };
}

function normalizeCriticalResultIfNeeded(
  commandType: string,
  result: AgentCommandResult,
  commandPayload?: unknown
): { normalizedResult: AgentCommandResult; stdout: string | undefined; validationError: string | null } {
  if (!detectResultValidationFamily(commandType)) {
    return {
      normalizedResult: result,
      stdout: commandResultToStdout(result),
      validationError: null,
    };
  }

  try {
    const validated = validateCriticalCommandResult(commandType, {
      commandId: result.commandId,
      status: result.status,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
      error: result.error,
      result: result.result,
    }, { commandPayload });
    if (!validated) {
      return {
        normalizedResult: result,
        stdout: commandResultToStdout(result),
        validationError: null,
      };
    }

    const stdout = validated.normalizedStdout ?? result.stdout;
    return {
      normalizedResult: {
        ...result,
        stdout,
        result: validated.structuredResult,
      },
      stdout,
      validationError: null,
    };
  } catch (error) {
    const rejected = rejectMalformedCriticalResult(commandType, result, error);
    return {
      normalizedResult: rejected.normalizedResult,
      stdout: rejected.stdout,
      validationError: rejected.message,
    };
  }
}

const ipHistoryEntrySchema = z.object({
  interfaceName: z.string().min(1).max(100),
  ipAddress: z.string().trim().max(45).refine(
    (value) => {
      const withoutZone = value.includes('%') ? value.slice(0, Math.max(value.indexOf('%'), 0)) : value;
      return isIP(withoutZone) !== 0;
    },
    { message: 'Invalid IP address format' }
  ),
  ipType: z.enum(['ipv4', 'ipv6']).optional(),
  assignmentType: z.enum(['dhcp', 'static', 'vpn', 'link-local', 'unknown']).optional(),
  macAddress: z.string().max(17).optional(),
  subnetMask: z.string().max(45).optional(),
  gateway: z.string().max(45).optional(),
  dnsServers: z.array(z.string().max(45)).max(8).optional()
});

// Exported for agentWs.heartbeatSchema.test.ts: it pins that this message does not carry networkAttachmentsV1
// (learned networks plan call 2: the learner runs on the REST heartbeat only).
export const heartbeatMessageSchema = z.object({
  type: z.literal('heartbeat'),
  timestamp: z.number(),
  ipHistoryUpdate: z.object({
    // The agent's own device id (a UUID); only compared and, on a mismatch, logged.
    deviceId: z.string().max(64).optional(),
    currentIPs: z.array(ipHistoryEntrySchema).max(100).optional(),
    changedIPs: z.array(ipHistoryEntrySchema).max(100).optional(),
    removedIPs: z.array(ipHistoryEntrySchema).max(100).optional(),
    detectedAt: z.string().datetime({ offset: true }).optional(),
  }).optional()
});

const terminalOutputSchema = z.object({
  type: z.literal('terminal_output'),
  sessionId: z.string(),
  data: z.string(),
  encoding: z.enum(['base64']).optional(),
});

function decodeTerminalOutput(data: string, encoding?: 'base64'): string | null {
  if (encoding !== 'base64') {
    return data;
  }
  const decoded = Buffer.from(data, 'base64');
  const roundTrip = decoded.toString('base64');
  const normalizeBase64 = (value: string) => value.replace(/\s/g, '').replace(/=+$/, '');
  if (normalizeBase64(roundTrip) !== normalizeBase64(data)) {
    return null;
  }
  return decoded.toString('utf8');
}

// Live upload-progress ping for an in-flight backup_run (agent side:
// websocket.Client.SendBackupProgress in agent/internal/websocket/client.go).
// `progress` is intentionally loose here (z.record/z.any-ish) —
// applyBackupProgress does the strict field-level validation so a malformed
// progress body is dropped rather than failing the whole WS message parse.
const backupProgressMessageSchema = z.object({
  type: z.literal('backup_progress'),
  commandId: z.string().max(MAX_AGENT_COMMAND_ID_LENGTH),
  progress: z.record(z.string(), z.unknown()).optional(),
});

// Revocation-lease renewal ping from the agent. Handled on the fast path
// (before the id-less-frame skip) rather than through agentMessageSchema,
// alongside terminal_output and update_status.
const revocationLeaseRenewSchema = z.object({
  type: z.literal('revocation_lease_renew'),
  sessionId: z.string().uuid(),
  /**
   * An opaque correlator the agent generates for a fence resync
   * and echoes back on the answer, so a stalled answer to an EARLIER renewal
   * can never satisfy a later resync. Optional — the watchdog's ordinary
   * renewals send none, and older agents do not send it at all.
   */
  syncNonce: z.string().min(1).max(64).optional(),
  /**
   * #11840: the agent's own monotonic reading (ms) when it queued this
   * request, opaque to the server. Echoed on a renewed answer so the agent
   * measures the lease from when it ASKED: the decision came after that, so
   * no delay on the way can stretch the lease past what was granted. A bad
   * value is dropped rather than failing the renew — losing the renewal would
   * push the session into its grace window — and the agent then measures
   * from receipt. Older agents send none.
   */
  renewAnchor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().catch(undefined),
});

// #3578: in-flight stage for a command the agent is executing (agent side:
// websocket.Client.SendCommandProgress). Sent only to servers advertising the
// `command_progress` capability. `stage` is loose here on purpose — an agent
// newer than this server may know stages this server does not, and that must
// be a quiet drop in applyCommandProgress, not an INVALID_MESSAGE error frame.
const commandProgressMessageSchema = z.object({
  type: z.literal('command_progress'),
  commandId: z.string().max(MAX_AGENT_COMMAND_ID_LENGTH),
  stage: z.string().max(32),
});

const agentMessageSchema = z.discriminatedUnion('type', [
  commandResultSchema,
  heartbeatMessageSchema,
  terminalOutputSchema,
  backupProgressMessageSchema,
  commandProgressMessageSchema,
]);

// Command types sent to agent
export interface AgentCommand {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  /** Only on a reconcile re-send (#14621): the request whose answer proved that the command was never accepted. */
  redeliveryOf?: string;
}

type AgentDbContext = {
  deviceId: string;
  /**
   * #8318 §6.4 — the `devices.agent_id` this socket authenticated as. Every
   * own-row `devices` update on the socket goes through `updateOwnDeviceRow`
   * with this identity, so a socket of a superseded install matches 0 rows.
   */
  agentId: string;
  orgId: string;
  /** The device's site at handshake; the lease re-check denies when it moves (F5). */
  siteId: string;
  /**
   * #8318 §6.4 — `devices.install_incarnation` at handshake. A command result
   * on this socket is accepted only for a row stamped with this incarnation
   * AND the device's current one.
   */
  installIncarnation: number;
  /** SHA-256 of the exact bearer credential that authorized this socket. */
  credentialTokenHash?: string;
  /**
   * #4673 W02 — the MSP that owns this device's org, from the auth select's
   * join to `organizations` (NOT NULL, so always present after a successful
   * token validation). Feeds `currentPartnerId` on every org context this
   * socket opens, so Wave 1's SELECT-only partner-wide branches can match.
   *
   * Read-only axis. It must never be spread into `accessiblePartnerIds`,
   * which is the write-capable partner-AXIS predicate.
   */
  partnerId: string;
  role?: AgentCredentialRole;
  /** The device's org is a holding org (see ActiveAgentConnection.parked). */
  parked?: boolean;
  /**
   * `Date.now()` when validateAgentToken read the device row and confirmed this
   * exact agent-role credential generation, with the same lifecycle/holding-org
   * predicates the lease re-check applies (and tenant/certificate checks on
   * top). It is the socket's first confirmed authorization: the credential
   * lease's grace window is anchored here, so an indeterminate onOpen re-check
   * does not close a socket validated moments earlier (#8838).
   */
  credentialValidatedAt?: number;
};

type AgentTokenValidation =
  | { ok: true; ctx: AgentDbContext }
  | { ok: false; reason: 'unauthorized' | 're_enrollment_required' | 'pending_assignment' };

// Finding #8: WS command-result ingest has no Hono request context. The
// header-less shim returns undefined for all client-IP/user-agent headers, so
// client IP is simply absent on the WS audit path (expected on a persistent
// socket). This lets the WS path emit the same append-only audit as the REST
// path via the canonical snapshot-backed RequestLike helper.
const WS_AUDIT_REQUEST = requestLikeFromSnapshot({});

/**
 * Re-verify a live agent's lifecycle and the exact credential generation that
 * admitted its socket, as a tri-state (#8838):
 *
 * - `denied`: a definitive negative — a missing row when a token hash was
 *   supplied, a contained/decommissioned status, a suspended token, a holding
 *   org, a tenant that is no longer active (the upgrade's tenant rule, read in
 *   this same query), or a hash that no longer matches the agent role. An admin reset or
 *   in-place re-enrollment therefore takes effect through the cluster
 *   revocation signal or the socket's database-validation lease.
 * - `unknown`: the question could not be answered (query error,
 *   `DbPoolAcquireTimeoutError`, anything thrown). Callers must not treat this
 *   as a denial; the socket lease bounds how long it may persist.
 * - `authorized`: otherwise.
 *
 * Production sockets pass the authenticated token hash. Direct handler unit
 * tests may omit it and retain the older lifecycle-only compatibility seam, in
 * which a missing row is `authorized`.
 *
 * #8318 §6.4 "Live sockets" (F5): with `identity`, the row's `id`, `org_id`,
 * `site_id` and the org's `partner_id` are compared against the socket's
 * cached context, and any difference is `identity_changed` — so a socket
 * cached under a device that has since moved org or site closes at its next
 * re-check and reconnects with the row's current identity. Every credential
 * and lifecycle check runs first, so a socket that is also denied (a
 * reattach retired its agent_id, its hash was revoked) reads `denied`. The
 * compatibility seam for handler unit
 * tests: a mocked row that reports none of those columns (all `undefined`;
 * production rows never do, the columns are NOT NULL) skips the comparison,
 * exactly as the absent-hash branch skips the generation check.
 *
 * System DB context is required because `devices` is RLS-guarded and this runs
 * outside a tenant request context.
 */
export type AgentSocketIdentity = Pick<AgentDbContext, 'deviceId' | 'orgId' | 'siteId' | 'partnerId'>;

/**
 * The columns the lifecycle/credential re-check reads, per device row. Shared
 * by the per-socket re-check and the batched one (#13656 W2c), so the two
 * decide on the same facts.
 */
function agentAuthorizationColumns() {
  return {
    id: devices.id,
    orgId: devices.orgId,
    siteId: devices.siteId,
    partnerId: sql<string | null>`(SELECT o.partner_id FROM organizations o WHERE o.id = ${devices.orgId})`,
    status: devices.status,
    agentTokenSuspendedAt: devices.agentTokenSuspendedAt,
    agentTokenHash: devices.agentTokenHash,
    previousTokenHash: devices.previousTokenHash,
    previousTokenExpiresAt: devices.previousTokenExpiresAt,
    watchdogTokenHash: devices.watchdogTokenHash,
    previousWatchdogTokenHash: devices.previousWatchdogTokenHash,
    previousWatchdogTokenExpiresAt: devices.previousWatchdogTokenExpiresAt,
    pendingTokenHash: devices.pendingTokenHash,
    pendingWatchdogTokenHash: devices.pendingWatchdogTokenHash,
    pendingTokenExpiresAt: devices.pendingTokenExpiresAt,
    // The device's org type, for the holding-org refusal below.
    orgType: sql<string | null>`(SELECT o.type FROM organizations o WHERE o.id = ${devices.orgId})`,
    // The tenant's status, for the rule the connection upgrade applies
    // (below). NULL when the organization or partner row is missing.
    // The outer column is nested in sql`` so it keeps its table
    // qualifier in this single-table selection.
    orgStatus: sql<string | null>`(SELECT o.status::text FROM organizations o WHERE o.id = ${sql`${devices.orgId}`})`,
    orgDeletedAt: sql<string | null>`(SELECT o.deleted_at FROM organizations o WHERE o.id = ${sql`${devices.orgId}`})`,
    partnerStatus: sql<string | null>`(SELECT p.status::text FROM organizations o JOIN partners p ON p.id = o.partner_id WHERE o.id = ${sql`${devices.orgId}`})`,
    partnerDeletedAt: sql<string | null>`(SELECT p.deleted_at FROM organizations o JOIN partners p ON p.id = o.partner_id WHERE o.id = ${sql`${devices.orgId}`})`,
  };
}

function selectAgentAuthorization() {
  return db.select(agentAuthorizationColumns()).from(devices);
}
type AgentAuthorizationRow = Awaited<ReturnType<ReturnType<typeof selectAgentAuthorization>['where']>>[number];

/** The decision of {@link isAgentDeviceStillAuthorized} on a row it read (or none). */
function decideAgentAuthorization(
  row: AgentAuthorizationRow | undefined,
  authenticatedTokenHash?: string,
  identity?: AgentSocketIdentity,
): AgentDeviceAuthorization {
  // Production sockets always carry authenticatedTokenHash. A missing row is
  // a definitive denial for those sockets: credential reset and in-place
  // re-enrollment can remove/change the row between upgrade and the next
  // frame. The absent-hash compatibility branch exists only for direct
  // unit-test handler seams.
  if (!row) return authenticatedTokenHash === undefined ? 'authorized' : 'denied';
  // Shared predicates — middleware/deviceCredentialLifecycle.ts.
  if (checkDeviceStatus(row)) return 'denied';
  if (checkDeviceTokenSuspension(row)) return 'denied';
  // A device parked in a holding org never holds a socket: the upgrade
  // refuses it, and this re-check closes any socket that finds its device
  // there, whatever admitted it.
  if (isUnassignedPoolOrgType(row.orgType)) return 'denied';
  if (authenticatedTokenHash !== undefined) {
    const match = matchRoleScopedAgentTokenHash({
      ...row,
      tokenHash: authenticatedTokenHash,
    });
    if (!match || match.role !== 'agent') return 'denied';
  }
  // A socket stays open only while its tenant is active by the same rule
  // the upgrade applies (validateAgentToken → checkDeviceTenantState):
  // organization active or trial, not soft-deleted, under an active
  // partner. A tenant that left active is a denial (4001), checked before
  // the identity comparison.
  if (!agentTenantStillActive(row)) return 'denied';
  if (identity && !agentSocketIdentityMatches(row, identity)) return 'identity_changed';
  return 'authorized';
}

export async function isAgentDeviceStillAuthorized(
  agentId: string,
  authenticatedTokenHash?: string,
  identity?: AgentSocketIdentity,
): Promise<AgentDeviceAuthorization> {
  try {
    const [row] = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db
          .select(agentAuthorizationColumns())
          .from(devices)
          .where(eq(devices.agentId, agentId))
          .limit(1)
      )
    );
    return decideAgentAuthorization(row, authenticatedTokenHash, identity);
  } catch (err) {
    // A failed lookup says nothing about the credential. During a pool stall
    // every socket's re-check fails at once; reporting that as a denial closed
    // healthy sockets fleet-wide and fed a reconnect storm (#8838).
    console.error(
      `[AgentWs] lifecycle/credential recheck query failed for ${agentId}; result unknown:`,
      err,
    );
    return 'unknown';
  }
}

/**
 * The identity half of the lease re-check (#8318 §6.4, F5). Exported for the
 * unit suite. A row that reports none of the four columns is the handler-test
 * seam described on isAgentDeviceStillAuthorized; any reported column must
 * equal the socket's cached value, a NULL included (it never is in production).
 */
export function agentSocketIdentityMatches(
  row: { id?: string | null; orgId?: string | null; siteId?: string | null; partnerId?: string | null },
  identity: AgentSocketIdentity,
): boolean {
  const reported = [row.id, row.orgId, row.siteId, row.partnerId].some((v) => v !== undefined);
  if (!reported) return true;
  return (
    row.id === identity.deviceId
    && row.orgId === identity.orgId
    && row.siteId === identity.siteId
    && row.partnerId === identity.partnerId
  );
}

/**
 * The tenant half of the lease re-check. All four tenant columns must be
 * present on the row: a row that lacks any of them is refused, never passed.
 * A subquery that finds no row answers NULL, which the rule also refuses.
 */
function agentTenantStillActive(row: {
  orgStatus?: string | null;
  orgDeletedAt?: Date | string | null;
  partnerStatus?: string | null;
  partnerDeletedAt?: Date | string | null;
}): boolean {
  const { orgStatus, orgDeletedAt, partnerStatus, partnerDeletedAt } = row;
  if ([orgStatus, orgDeletedAt, partnerStatus, partnerDeletedAt].some((v) => v === undefined)) return false;
  return isTenantStateActive(agentTenantStateFromRow({ orgStatus, orgDeletedAt, partnerStatus, partnerDeletedAt }));
}

// Per-agent (one socket per agent) timestamp of the last "could not verify"
// warning from the hash-less command-result / heartbeat re-checks, so a DB
// outage logs once a minute per socket instead of once per frame.
const unverifiedLifecycleRecheckWarnedAt = new Map<string, number>();

function warnUnverifiedLifecycleRecheck(agentId: string, context: string): void {
  const now = Date.now();
  const last = unverifiedLifecycleRecheckWarnedAt.get(agentId);
  if (last !== undefined && now - last < AGENT_CREDENTIAL_UNKNOWN_WARN_INTERVAL_MS) return;
  if (unverifiedLifecycleRecheckWarnedAt.size >= 10_000) {
    for (const [id, at] of unverifiedLifecycleRecheckWarnedAt) {
      if (now - at >= AGENT_CREDENTIAL_UNKNOWN_WARN_INTERVAL_MS) unverifiedLifecycleRecheckWarnedAt.delete(id);
    }
  }
  unverifiedLifecycleRecheckWarnedAt.set(agentId, now);
  console.warn(
    `[AgentWs] lifecycle recheck for ${agentId} could not be verified (${context}); proceeding without severing the socket`,
  );
}

/**
 * Lifecycle re-check for the hash-less sensitive-operation call sites. Only a
 * definitive denial severs; an indeterminate answer proceeds (#8838).
 */
async function isAgentLifecycleDenied(agentId: string, context: string): Promise<boolean> {
  const decision = await isAgentDeviceStillAuthorized(agentId);
  if (decision === 'unknown') warnUnverifiedLifecycleRecheck(agentId, context);
  return decision === 'denied';
}

// Default: no certificate assertion presented / no trusted source. Safe for
// the (only) production caller below, which always supplies a real one built
// from the pre-upgrade request; also lets existing direct callers of
// validateAgentToken(agentId, token) — e.g. this file's unit tests — omit the
// parameter without affecting behavior (the binding check only ever runs
// when AGENT_MTLS_BINDING_MODE is not `off`; it fails closed on a genuinely
// missing assertion in that case, same as any other caller).
const NO_CERTIFICATE_ASSERTION: AgentCertificateAssertion = {
  assertionTrusted: false,
  assertedVerified: false,
  assertedSerial: null,
};

/**
 * Validate agent token by hashing it and comparing against the stored hash.
 * Returns `re_enrollment_required` when the device row exists but predates the
 * token-hash migration so the agent can prompt the operator instead of looping.
 *
 * Security remediation Wave 5, Task 6: after every other check passes, also
 * runs the shared certificate/device binding decision
 * (services/agentCertificateBinding.ts) — the SAME pure check
 * agentAuthMiddleware calls for REST — so the WS upgrade and REST agent auth
 * agree on the same reason for the same inputs. `device.id` here is the
 * ALREADY bearer-token-matched device row, never client input, so a stolen
 * token cannot bind against a different device's certificate identity.
 */
export async function validateAgentToken(
  agentId: string,
  token: string,
  certAssertion: AgentCertificateAssertion = NO_CERTIFICATE_ASSERTION,
): Promise<AgentTokenValidation> {
  if (!token || !token.startsWith('brz_')) {
    return { ok: false, reason: 'unauthorized' };
  }

  const tokenHash = createHash('sha256').update(token).digest('hex');

  // #8050 — replay a recent TERMINAL rejection of this exact (agentId, token)
  // before any DB work. Same contract as the REST middleware (see
  // middleware/agentAuthNegativeCache.ts): keyed on the token hash so a forged
  // token can never lock the real agent out, and only the rejections passed to
  // `rejectTerminally` are stored. The caller renders the reason, so returning
  // the same reason replays the identical status and body.
  const cachedRejection = agentAuthNegativeCache.lookup('ws', agentId, tokenHash);
  if (cachedRejection) {
    return { ok: false, reason: wsReasonForTerminalRejection(cachedRejection) };
  }
  const rejectTerminally = (kind: AgentAuthTerminalRejection): AgentTokenValidation => {
    agentAuthNegativeCache.remember('ws', agentId, tokenHash, kind);
    return { ok: false, reason: wsReasonForTerminalRejection(kind) };
  };

  // Authentication must work even when tenant RLS is deny-by-default.
  // Use system DB context for lookup, then scope all downstream queries to this org.
  const device = await withSystemDbAccessContext(async () => {
    const [row] = await db
      .select({
        id: devices.id,
        orgId: devices.orgId,
        // #8318 §6.4: the identity and incarnation this socket authenticates
        // as, cached on the context for own-row updates, result acceptance
        // and the lease re-check's identity comparison.
        agentId: devices.agentId,
        siteId: devices.siteId,
        installIncarnation: devices.installIncarnation,
        agentTokenHash: devices.agentTokenHash,
        previousTokenHash: devices.previousTokenHash,
        previousTokenExpiresAt: devices.previousTokenExpiresAt,
        watchdogTokenHash: devices.watchdogTokenHash,
        previousWatchdogTokenHash: devices.previousWatchdogTokenHash,
        previousWatchdogTokenExpiresAt: devices.previousWatchdogTokenExpiresAt,
        pendingTokenHash: devices.pendingTokenHash,
        pendingWatchdogTokenHash: devices.pendingWatchdogTokenHash,
        pendingTokenExpiresAt: devices.pendingTokenExpiresAt,
        status: devices.status,
        agentTokenSuspendedAt: devices.agentTokenSuspendedAt,
        // #4673 W02 — owning MSP, for `currentPartnerId` on this socket's org
        // contexts. INNER join: org_id and partner_id are both NOT NULL behind
        // an FK, so a device with no org row is not authenticable anyway, and a
        // LEFT join would silently degrade it to the pre-W02 blind behaviour.
        partnerId: organizations.partnerId,
        // Pre-assignment: a device parked in a holding org is refused below.
        organizationType: organizations.type,
      })
      .from(devices)
      .innerJoin(organizations, eq(organizations.id, devices.orgId))
      .where(eq(devices.agentId, agentId))
      .limit(1);
    return row ?? null;
  });
  // When the row below was read: the earliest point at which it confirms the
  // credential, so the lease grace that hangs off it is never overstated.
  const credentialValidatedAt = Date.now();

  if (!device) {
    return rejectTerminally('device_not_found');
  }

  if (!device.agentTokenHash && !device.watchdogTokenHash) {
    // Logged once per negative-cache TTL per (agentId, token): repeats within
    // the TTL are replayed above without reaching here.
    console.warn(
      `[agentWs] Device ${agentId} has no token hash — predates hash migration; signaling re_enrollment_required`
    );
    return rejectTerminally('re_enrollment_required');
  }

  // Shared predicates (middleware/deviceCredentialLifecycle.ts). Every denial
  // collapses to this path's opaque `unauthorized`: a decommissioned or
  // quarantined device and a token auto-suspended for cross-tenant probing all
  // fail closed, and the agent's reconnect loop is the intended ops signal.
  //
  // #8050 — `decommissioned` is cached (the WS upgrade never admits a
  // decommissioned device, draining or not, so it is terminal here);
  // quarantine is not, so an admin approval takes effect immediately.
  const statusDenial = checkDeviceStatus(device);
  if (statusDenial) {
    return statusDenial.reason === 'decommissioned'
      ? rejectTerminally('decommissioned')
      : { ok: false, reason: 'unauthorized' };
  }

  if (checkDeviceTokenSuspension(device)) {
    return rejectTerminally('token_suspended');
  }

  const match = matchRoleScopedAgentTokenHash({
    agentTokenHash: device.agentTokenHash,
    previousTokenHash: device.previousTokenHash,
    previousTokenExpiresAt: device.previousTokenExpiresAt,
    watchdogTokenHash: device.watchdogTokenHash,
    previousWatchdogTokenHash: device.previousWatchdogTokenHash,
    previousWatchdogTokenExpiresAt: device.previousWatchdogTokenExpiresAt,
    // Issue #2621 — an agent that persisted a staged rotation and restarted
    // before confirming reconnects with the staged token. The WS path must
    // accept it, or the control channel dies in exactly the crash window the
    // two-phase design exists to make survivable.
    pendingTokenHash: device.pendingTokenHash,
    pendingWatchdogTokenHash: device.pendingWatchdogTokenHash,
    pendingTokenExpiresAt: device.pendingTokenExpiresAt,
    tokenHash,
  });
  if (!match || match.role !== 'agent') {
    // A watchdog credential is a mismatch for this surface: only the agent
    // role may hold the control channel, and that is fixed per token.
    return rejectTerminally('token_mismatch');
  }

  // Tenant-status gate (mirror of the REST agent-auth path): refuse the WS
  // upgrade for a suspended/churned/soft-deleted org or partner before we
  // accept the persistent control channel.
  //
  // #2774 — 'draining' (offboarding) is refused here too, even though the
  // REST drain surface stays open: ~20 call sites (terminal, desktop, tunnel,
  // software installs, workers) push commands over this socket WITHOUT a
  // device_commands row, so any WS session is a fully-capable control channel
  // that the drain-mode command filtering can't see. The agent falls back to
  // heartbeat polling, which is the actual self_uninstall delivery path.
  //
  // #8050 — resolved with `allowDraining: true` purely so the two refusals can
  // be told apart: an inactive tenant is cached, a draining one is NOT (an
  // aborted offboarding must restore the socket at once). Both still refuse.
  const tenantVerdict = await checkDeviceTenantState(device.orgId, { allowDraining: true });
  if (tenantVerdict.denied) {
    return rejectTerminally('tenant_denied');
  }
  if (tenantVerdict.tenantState !== 'active') {
    return { ok: false, reason: 'unauthorized' };
  }

  // Pre-assignment: a device parked in its partner's
  // holding org gets credential rotation and lifecycle removal over REST, and
  // nothing else. A socket is a fully-capable control channel (the same reason
  // a draining tenant is refused above), so the upgrade is refused here — one
  // closed door instead of gating every push primitive on an open socket. The
  // agent keeps its REST heartbeat, which carries everything it may receive.
  //
  // #8318 D-1a: refused with its own reason, rendered as the REST parked
  // refusal (403 device_pending_assignment), so the agent can tell "waiting
  // for assignment" from a credential failure and wait for assignment
  // instead of redialing every minute. It reveals nothing new: every gate
  // before this one (token, status, tenant) has passed, so the caller holds
  // this device's valid credential, and the REST middleware already answers
  // it with the same body. Not cached: an assignment admits the next dial.
  if (isUnassignedPoolOrgType(device.organizationType)) {
    console.warn('[agentWs] agent_ws_refused_pending_assignment', { agentId, deviceId: device.id });
    return { ok: false, reason: 'pending_assignment' };
  }

  // Security remediation Wave 5, Task 6 — shared certificate/device binding
  // decision. Runs after every other auth/lifecycle/tenant check and BEFORE
  // the WS upgrade is accepted. In the default `off` mode this never touches
  // the DB (no extra round trip for the common case).
  const bindingDecision = await enforceAgentCertificateBinding({
    deviceId: device.id,
    assertion: certAssertion,
    pathClass: 'ws',
  });
  if (!bindingDecision.allowed) {
    return { ok: false, reason: 'unauthorized' };
  }

  // #8318 §6.5: the liveness marker the reattach confirm reads. Every gate
  // passed, so this is a successful authentication of the agent credential.
  recordAgentCredentialUse(device.id);

  return {
    ok: true,
    ctx: {
      deviceId: device.id,
      agentId: device.agentId,
      orgId: device.orgId,
      siteId: device.siteId,
      installIncarnation: device.installIncarnation,
      partnerId: device.partnerId,
      role: match.role,
      credentialTokenHash: tokenHash,
      credentialValidatedAt,
      parked: isUnassignedPoolOrgType(device.organizationType),
    },
  };
}

/**
 * #8050 — how each cached terminal rejection renders on the WS upgrade. Only
 * re-enrollment is distinguishable; everything else is the opaque refusal.
 */
function wsReasonForTerminalRejection(
  kind: AgentAuthTerminalRejection,
): 'unauthorized' | 're_enrollment_required' {
  return kind === 're_enrollment_required' ? 're_enrollment_required' : 'unauthorized';
}

// Statuses that agent-driven writes must never overwrite. Mirrored inline in
// routes/agents/heartbeat.ts (the REST polling counterpart).
const TERMINAL_DEVICE_STATUSES = ['decommissioned', 'quarantined'] as const;

/**
 * How long after an `update_status` an open still keeps the status 'updating'.
 * Normally the next heartbeat ends it. When heartbeats keep failing while the
 * socket reconnects, each open refreshes last_seen_at, so the offline detector
 * never expires it either (#14284).
 */
export const OPEN_KEEPS_UPDATING_MS = 15 * 60 * 1000;

/**
 * Update device status when WebSocket connects/disconnects.
 *
 * Never overwrites terminal lifecycle statuses: decommission/quarantine are
 * only enforced at WS connect time, so an agent whose socket was already open
 * when the device was decommissioned keeps sending heartbeats — an unguarded
 * write here flipped the row back to 'online' and resurrected the device in
 * the dashboard (#2230). The disconnect path has the same hole
 * ('decommissioned' → 'offline' makes the row visible again).
 */
interface UpdateDeviceStatusOptions {
  /** Which write this is, for breeze_agent_ws_online_write_failures_total. */
  write: AgentWsOnlineWrite;
  /** Runs immediately before the UPDATE is sent. */
  beforeSend?: () => void;
}

/** `false` when the write failed (counted and logged); `true` otherwise, also when it matched no row. */
async function updateDeviceStatus(
  agent: OwnDeviceRowIdentity,
  status: 'online',
  { write, beforeSend }: UpdateDeviceStatusOptions,
): Promise<boolean> {
  try {
    // #8318 §6.4: id + agent_id as the socket authenticated them, so a socket
    // of a superseded install matches 0 rows (updateOwnDeviceRow).
    // A savepoint, so this catch survives: every caller holds a context (#11225).
    const [written] = await withDbTransaction(async () => {
      beforeSend?.();
      return updateOwnDeviceRow(
        db,
        agent,
        {
          // A repair changes only an offline status ('updating' stays). An
          // open keeps a recent 'updating' too: it runs after its lease answer,
          // so an `update_status` the agent sent at once can commit before it.
          status: write === 'repair'
            ? sql`CASE WHEN ${devices.status} = 'offline' THEN 'online' ELSE ${devices.status} END`
            : write === 'open'
              ? sql`CASE WHEN ${devices.status} = 'updating' AND ${devices.updateAttemptLastAt} > now() - ${OPEN_KEEPS_UPDATING_MS}::int * interval '1 millisecond' THEN ${devices.status} ELSE 'online' END`
              : status,
          lastSeenAt: new Date(),
          updatedAt: new Date(),
        },
        {
          where: notInArray(devices.status, [...TERMINAL_DEVICE_STATUSES]),
          returning: { orgId: devices.orgId, status: devices.status, previousStatus: previousDeviceStatus() },
        },
      );
    });
    // Groups whose rule uses `status`, after the caller's transaction commits;
    // nothing when the device already had this status.
    const kept = write !== 'heartbeat' && written?.status !== status;
    if (written && !kept) {
      requestStatusTransitionReevaluation({
        deviceId: agent.deviceId,
        orgId: written.orgId,
        from: written.previousStatus,
        to: status,
      });
    }
    if (write === 'repair' && written?.previousStatus === 'offline') {
      console.warn(`[AgentWs] Agent ${agent.agentId}: device was offline while its socket is live; repaired to online`);
    }
    return true;
  } catch (error) {
    recordAgentWsOnlineWriteFailure(write);
    console.error(`Failed to update device status for ${agent.agentId} (${write}):`, error);
    return false;
  }
}

/**
 * Only the fast way to the restore point: what the queue does not take, the
 * sweep offers again (jobs/backupResultSweep.ts). A function of its own, so
 * that a queue call that waits for Redis holds the id and not the result.
 */
function storedBackupResultDelivery(jobId: string): CommandResultAfterCommit {
  return {
    kind: 'afterCommit',
    label: `backup: enqueue the result of job ${jobId}`,
    run: async () => queueStoredBackupResult(jobId),
  };
}

/**
 * Handle command results for commands dispatched directly via WebSocket
 * (without a deviceCommands DB record). This covers discovery scans
 * and SNMP polls which use their own job tracking tables.
 */
export async function processOrphanedCommandResult(
  agentId: string,
  authenticatedDeviceId: string,
  result: z.infer<typeof commandResultSchema>,
  options: {
    /**
     * #12502: receives queue work owed once the caller's transaction commits
     * (an accepted discovery result's enqueue), for the caller to await after
     * that commit. Without it, the work is registered with
     * runAfterDbContextCommit on the caller's context.
     */
    afterCommit?: (work: CommandResultAfterCommit) => void;
  } = {},
): Promise<void> {
  // #2434 chokepoint: redact agent-supplied error/stderr ONCE at ingest so
  // every persistence branch below (discovery job errors, tunnel session
  // errorMessage, backup job errorLog, restore metadata, vault sync state)
  // stores redacted text. stdout is left raw — structured-JSON consumers
  // (vault sync resolution) parse it; its persisted forms are redacted at
  // their write sites.
  result = redactAgentResultErrorFields(result);

  // Check if this is an SNMP poll result
  const snmpData = result.result as {
    deviceId?: string;
    metrics?: SnmpMetricResult[];
    protocol?: number;
    success?: boolean;
  } | undefined;

  const snmpByPayload = Boolean(snmpData?.deviceId && snmpData.metrics && snmpData.metrics.length > 0);
  // Spec §5 — a manual "Check now" result is matched on its command id.
  const probeAssetId = parseProbeCommandId(result.commandId);
  // A network monitor result is matched on its payload.
  const monitorData = result.result as {
    monitorId?: string;
    status?: string;
    responseMs?: number;
    statusCode?: number;
    error?: string;
  } | undefined;
  const monitorByPayload = Boolean(monitorData?.monitorId && monitorData.status);

  // Failed polls carry no result payload. Recover their target from dispatch
  // evidence, without consuming expectations belonging to other command kinds.
  // That lookup is a Redis read inside the org-scoped transaction (#4135), so a
  // result its own payload or command id already places skips it.
  const isSnmpDispatch = !snmpByPayload && !probeAssetId && !monitorByPayload
    && (await peekOrphanedResultExpectation(agentId, result.commandId))?.kind === 'snmp';
  if (snmpByPayload || isSnmpDispatch) {
    const expectation = await consumeOrphanedResultExpectation(agentId, result.commandId);
    if (!expectation || expectation.kind !== 'snmp' || (snmpData?.deviceId && expectation.targetId !== snmpData.deviceId)) {
      console.warn(
        `[AgentWs] Rejecting unexpected SNMP result ${result.commandId} from agent ${agentId}: ` +
        `sentDevice=${snmpData?.deviceId ?? 'none'} expected=${expectation?.kind === 'snmp' ? expectation.targetId : 'none'} authDevice=${authenticatedDeviceId}`
      );
      return;
    }
    const snmpDeviceId = expectation.targetId;
    try {
      if (result.status !== 'completed' || snmpData?.success === false) {
        await recordSnmpPollFailure(snmpDeviceId, authenticatedDeviceId, result.error || 'SNMP poll failed', result.commandId);
        return;
      }
      if (!snmpData?.deviceId || !Array.isArray(snmpData.metrics)) return;
      console.log(`[AgentWs] Processing SNMP poll result for device ${snmpDeviceId} from agent ${agentId}`);
      if (isRedisAvailable() || snmpData.metrics.length === 0) {
        const { snmpDevices } = await import('../db/schema');
        // Only while this poll is the one pending for the device: a late
        // result of an earlier poll does not touch a newer poll's status.
        await db.update(snmpDevices)
          .set({ lastError: null, lastErrorAt: null })
          .where(and(eq(snmpDevices.id, snmpDeviceId), eq(snmpDevices.pendingPollId, result.commandId)));
        if (snmpData.metrics.length === 0) return;
        // Exit the held org-scoped transaction context for the Redis
        // round-trips (#1105) — see the note on the monitor-result branch.
        await runOutsideDbContext(() =>
          enqueueSnmpPollResults(snmpData.deviceId!, snmpData.metrics!, result.commandId, snmpData.protocol)
        );
      } else {
        console.warn(`[AgentWs] Redis unavailable, dropping ${snmpData.metrics.length} SNMP metrics for device ${snmpData.deviceId}`);
        const { snmpDevices } = await import('../db/schema');
        await db
          .update(snmpDevices)
          .set({
            lastPolled: new Date(),
            // See the sibling branch above: the device replied, so the failure
            // backoff must not accumulate on a Redis outage (#3217).
            lastPollAttemptedAt: new Date(),
            consecutiveFailures: 0,
            lastStatus: 'warning',
            lastError: null,
            lastErrorAt: null
          })
          .where(and(eq(snmpDevices.id, snmpDeviceId), eq(snmpDevices.pendingPollId, result.commandId)));
      }
    } catch (err) {
      console.error(`[AgentWs] Failed to process SNMP poll results for ${agentId}:`, err);
      captureException(err);
    }
    return;
  }

  // Spec §5 — a manual "Check now" result. Matched on the command id (the agent
  // echoes an empty monitorId for a probe, so the monitor branch below would
  // fall through anyway; matching here first keeps the intent explicit).
  if (probeAssetId) {
    const expectation = await consumeOrphanedResultExpectation(agentId, result.commandId);
    if (!expectation || expectation.kind !== 'probe' || expectation.targetId !== probeAssetId) {
      console.warn(
        `[AgentWs] Rejecting unexpected probe result ${result.commandId} from agent ${agentId}: ` +
        `sentAsset=${probeAssetId} expected=${expectation?.kind === 'probe' ? expectation.targetId : 'none'}`
      );
      return;
    }
    const probeData = result.result as { status?: string; responseMs?: number; error?: string } | undefined;
    // The agent reports monitor-shaped statuses ('online' | 'offline' |
    // 'degraded'). Only an explicit success is `ok`; everything else, including
    // a transport-level failure with no body at all, is `failed`.
    const probeStatus: 'ok' | 'failed' =
      result.status === 'completed' && (probeData?.status === 'online' || probeData?.status === 'degraded')
        ? 'ok'
        : 'failed';
    try {
      const applied = await applyProbeResult({
        commandId: result.commandId,
        assetId: probeAssetId,
        expectedIp: expectation.ipAddress,
        expectedSiteId: expectation.siteId,
        status: probeStatus,
        responseMs: typeof probeData?.responseMs === 'number' ? probeData.responseMs : null,
        error: probeData?.error ?? result.error ?? null,
      });
      if (!applied) {
        // The asset moved, was re-addressed, or a newer probe superseded this
        // dispatch. Dropping it is the point — a stale reachability claim about
        // a host we are no longer describing is worse than no claim.
        console.warn(
          `[AgentWs] Probe result ${result.commandId} for asset ${probeAssetId} did not correlate ` +
          '(asset moved, re-addressed, or superseded); dropped.'
        );
      }
    } catch (err) {
      console.error(`[AgentWs] Failed to persist probe result for ${agentId}:`, err);
      captureException(err);
    }
    return;
  }

  // Check if this is a network monitor result
  if (monitorData?.monitorId && monitorData.status) {
    const expectation = await consumeOrphanedResultExpectation(agentId, result.commandId);
    if (!expectation || expectation.kind !== 'monitor' || expectation.targetId !== monitorData.monitorId) {
      console.warn(
        `[AgentWs] Rejecting unexpected monitor result ${result.commandId} from agent ${agentId}: ` +
        `sentMonitor=${monitorData.monitorId} expected=${expectation?.kind === 'monitor' ? expectation.targetId : 'none'}`
      );
      return;
    }
    console.log(`[AgentWs] Processing monitor check result for monitor ${monitorData.monitorId} from agent ${agentId}`);
    try {
      const monitorId = monitorData.monitorId;
      // #5291 W04 - the probing device and ITS org tenant-scope the result row.
      // For a partner-wide network check the definition owns no org at all, so
      // this is the ONLY thing that can say which tenant the result belongs to.
      // A miss is a deny: we pass null rather than guess a tenant.
      const [probeDevice] = await withSystemDbAccessContext(() =>
        db
          .select({ id: devices.id, orgId: devices.orgId })
          .from(devices)
          .where(eq(devices.id, authenticatedDeviceId))
          .limit(1)
      );
      const reporter = { orgId: probeDevice?.orgId ?? null, deviceId: probeDevice?.id ?? null };
      const checkResult = {
        monitorId,
        checkId: result.commandId,
        status: normalizeMonitorStatus(monitorData.status),
        responseMs: monitorData.responseMs ?? 0,
        statusCode: monitorData.statusCode,
        error: monitorData.error,
        details: monitorData as Record<string, unknown>
      };
      if (isRedisAvailable()) {
        // Orphaned results run inside a SHORT org-scoped transaction
        // (agentWs.commandResult.orphaned, #3021). runOutsideDbContext exits
        // the ALS context so instrumented-queue tripwires pass and any nested
        // DB work routes to the pool — it does NOT release the outer
        // transaction's connection, which stays held for the (normally short)
        // Redis round-trips; the full fix is dispatching enqueues after the
        // context closes (#1105).
        await runOutsideDbContext(() =>
          enqueueMonitorCheckResult(
            monitorId,
            checkResult,
            {
              actorType: 'agent',
              actorId: agentId,
              source: 'route:agentWs:monitor-result',
            },
            // #5291 W04 - the probing device and ITS org. For a partner-wide
            // network check this is the fanned-out org, which is the only
            // thing that can tenant-scope the result row.
            reporter,
          )
        );
      } else {
        console.warn(`[AgentWs] Redis unavailable, recording monitor result directly for ${monitorId}`);
        await recordMonitorCheckResult(monitorId, checkResult, reporter);
      }
    } catch (err) {
      console.error(`[AgentWs] Failed to process monitor check result for ${agentId}:`, err);
      captureException(err);
    }
    return;
  }

  // Ignore non-persistent command IDs that are expected to have no DB row.
  if (result.commandId.startsWith('dev-push-')) {
    return;
  }

  if (result.commandId.startsWith('vault-auto-sync-')) {
    try {
      // Integrity gate (F5): the `vault-auto-sync-<snapshotID>` command id is
      // agent-generated — there is no server dispatch to bind to. Derive
      // legitimacy from a server-known event instead: a real, recently-completed
      // backup snapshot for THIS device carrying that snapshot id. Without a
      // matching snapshot, a compromised agent could forge sync-completed/failed
      // state on the device's vault, so we log + drop (mutate nothing).
      const snapshotId = result.commandId.slice('vault-auto-sync-'.length);
      if (!snapshotId) {
        console.warn(`[AgentWs] Dropping vault auto-sync result from agent ${agentId}: empty snapshot id. reason=empty-snapshot-id`);
        return;
      }

      const snapshot = await findRecentCompletedSnapshotForDevice(
        authenticatedDeviceId,
        snapshotId,
        VAULT_AUTO_SYNC_SNAPSHOT_FRESHNESS_MS,
      );
      if (!snapshot) {
        console.warn(
          `[AgentWs] Dropping vault auto-sync result for snapshot ${snapshotId} from agent ${agentId} ` +
          `(device ${authenticatedDeviceId}): no recent completed backup snapshot matches. reason=no-matching-snapshot`
        );
        return;
      }

      const { normalizedResult, stdout, validationError } = normalizeCriticalResultIfNeeded('vault_sync', result);

      // Resolve the target vault unambiguously (no single-active-vault fallback)
      // so we can key consume-once on (deviceId, snapshotId, vaultId) and refuse
      // to guess which vault a forged result is "for".
      const vault = await resolveVaultForResult(authenticatedDeviceId, stdout);
      if (!vault) {
        console.warn(
          `[AgentWs] Dropping vault auto-sync result for snapshot ${snapshotId} from agent ${agentId} ` +
          `(device ${authenticatedDeviceId}): vault could not be unambiguously derived. reason=ambiguous-vault`
        );
        return;
      }

      // Consume-once on the derived tuple: the same snapshot can't drive repeated
      // or overwriting vault-state updates. Fail-closed (Redis down ⇒ dropped).
      const claim = await claimConsumeOnce('vault_sync', authenticatedDeviceId, `${snapshotId}:${vault.id}`);
      if (!claim.ok) {
        console.warn(
          `[AgentWs] Dropping vault auto-sync result for snapshot ${snapshotId} (vault ${vault.id}) from agent ${agentId}: ` +
          `already consumed or Redis unavailable. reason=consume-once-rejected`
        );
        return;
      }

      if (validationError) {
        console.warn(`[AgentWs] ${validationError} for orphaned auto-sync ${result.commandId}`);
        // Snapshot-correlated + consumed: a malformed payload from an otherwise
        // legitimate sync is surfaced to operators as a failure on the resolved vault.
        await applyVaultSyncCommandResult({
          deviceId: authenticatedDeviceId,
          resultStatus: 'failed',
          error: validationError,
          allowSingleVaultFallback: false,
        });
        return;
      }
      await applyVaultSyncCommandResult({
        deviceId: authenticatedDeviceId,
        resultStatus: normalizedResult.status,
        stdout,
        stderr: normalizedResult.stderr,
        error: normalizedResult.error,
        allowSingleVaultFallback: false,
      });
    } catch (err) {
      console.error(`[AgentWs] Failed to process vault auto-sync result for ${agentId}:`, err);
      captureException(err);
    }
    return;
  }

  // Tunnel open results: update tunnel session status on failure.
  if (result.commandId.startsWith('tun-open-')) {
    const tunnelId = result.commandId.slice('tun-open-'.length);
    if (result.status !== 'completed') {
      try {
        const updated = await updateTunnelSessionForAuthenticatedDevice(tunnelId, authenticatedDeviceId, {
          status: 'failed',
          errorMessage: result.error || result.stderr || 'Agent failed to open tunnel',
          endedAt: new Date(),
        }, FIRST_VERDICT_ONLY);
        if (!updated) {
          if (await isEndedTunnelOfDevice(tunnelId, authenticatedDeviceId)) return;
          console.warn(
            `[AgentWs] Rejected tunnel ${tunnelId} open failure from agent ${agentId}: ` +
            `authenticatedDevice=${authenticatedDeviceId}`
          );
          return;
        }
        releaseTunnelRelayState(tunnelId);
        await revokeViewerSession(tunnelId);
        console.warn(`[AgentWs] Tunnel ${tunnelId} open failed: ${result.error || result.stderr}`);
      } catch (err) {
        console.error(`[AgentWs] Failed to update tunnel session ${tunnelId}:`, err);
      }
    } else {
      try {
        const updated = await updateTunnelSessionForAuthenticatedDevice(
          tunnelId,
          authenticatedDeviceId,
          { status: 'connecting' },
          'pending'
        );
        if (updated) {
          // Register ownership so agent binary frames are accepted
          // and early data can be buffered before the browser connects.
          registerTunnelOwnership(tunnelId, agentId, updated.deviceId);
        } else if (apiSlotsConfigured() && await isEndedTunnelOfDevice(tunnelId, authenticatedDeviceId)) {
          // With slots: the tunnel was closed while the agent was still connecting it. The
          // agent then drops the close and finishes the open, so nothing would
          // end it. Not the id of the first close: the agent runs an id once.
          deliverAgentStopUntilTaken(agentId, { id: `tun-close-${tunnelId}-late`, type: 'tunnel_close', payload: { tunnelId } });
        } else {
          console.warn(
            `[AgentWs] Rejected tunnel ${tunnelId} open success from agent ${agentId}: ` +
            `authenticatedDevice=${authenticatedDeviceId}`
          );
        }
      } catch (err) {
        console.error(`[AgentWs] Failed to update tunnel session ${tunnelId}:`, err);
      }
    }
    return;
  }

  // Tunnel close/data command results are fire-and-forget, but for the close
  // of a session that moved: that one is repeated until it is answered.
  if (result.commandId.startsWith('tun-close-') || result.commandId.startsWith('tun-data-')) {
    noteAgentStopAnswer(agentId, result.commandId, result.status, result.error || result.stderr);
    return;
  }

  // Agent-initiated tunnel close notification (TCP peer disconnected or idle reaper).
  if (result.commandId.startsWith('tun-closed-')) {
    const tunnelId = result.commandId.slice('tun-closed-'.length);
    try {
      const updated = await updateTunnelSessionForAuthenticatedDevice(tunnelId, authenticatedDeviceId, {
        status: 'disconnected',
        endedAt: new Date(),
        errorMessage: result.error || null,
      }, FIRST_VERDICT_ONLY);
      if (!updated) {
        if (await isEndedTunnelOfDevice(tunnelId, authenticatedDeviceId)) return;
        console.warn(
          `[AgentWs] Rejected tunnel ${tunnelId} close from agent ${agentId}: ` +
          `authenticatedDevice=${authenticatedDeviceId}`
        );
        return;
      }
      releaseTunnelRelayState(tunnelId);
      await revokeViewerSession(tunnelId);
      console.log(`[AgentWs] Tunnel ${tunnelId} closed by agent${result.error ? ': ' + result.error : ''}`);
    } catch (err) {
      console.error(`[AgentWs] Failed to update tunnel session ${tunnelId} on close:`, err);
    }
    return;
  }

  // Discovery jobs use UUID IDs; skip lookup for non-UUID command IDs.
  if (!UUID_REGEX.test(result.commandId)) {
    console.warn(`[AgentWs] Command ${result.commandId} not found in deviceCommands or discovery jobs for agent ${agentId}`);
    return;
  }

  // Check if this is a discovery job result
  const [discoveryJob] = await db
    .select({
      id: discoveryJobs.id,
      orgId: discoveryJobs.orgId,
      siteId: discoveryJobs.siteId,
      agentId: discoveryJobs.agentId,
      status: discoveryJobs.status,
      profileId: discoveryJobs.profileId,
      networkDispatch: discoveryJobs.networkDispatch
    })
    .from(discoveryJobs)
    .where(eq(discoveryJobs.id, result.commandId))
    .limit(1);

  if (discoveryJob) {
    if (!discoveryJob.agentId || discoveryJob.agentId !== agentId) {
      console.warn(`[AgentWs] Rejecting discovery result for job ${discoveryJob.id} from unexpected agent ${agentId}`);
      return;
    }
    // A job that already left 'running' (completed, failed, cancelled) has
    // either finished or been superseded by a later dispatch of the same job
    // id. Accepting a late/replayed result here would let the probe agent
    // rewrite site assets or job history at any later time, with no time
    // bound. Guarding on status also serves as a coarse consume-once: the
    // conditional updates below only take effect for the first result to
    // land while the job is still 'running'.
    if (discoveryJob.status !== 'running') {
      console.warn(`[AgentWs] Rejecting stale discovery result for job ${discoveryJob.id} (status=${discoveryJob.status})`);
      return;
    }
    console.log(`[AgentWs] Processing discovery result for job ${discoveryJob.id} from agent ${agentId}`);
    const discoveryData = result.result as {
      jobId?: string;
      hosts?: DiscoveredHostResult[];
      hostsScanned?: number;
      hostsDiscovered?: number;
      adjacency?: DeviceAdjacency[];
      verifiedNetwork?: unknown;
    } | undefined;

    // Learned networks (#12369 spec §8.2-8.4). Both run before the try below and
    // outside any catch, so a failed lock or read fails the transaction instead of
    // being caught next to a later write.
    // A guarded refusal is recorded with its code; nothing was scanned or kept.
    if (result.status === 'failed' && (result.errorCode === 'network_mismatch' || result.errorCode === 'network_changed')) {
      const code = result.errorCode;
      await db
        .update(discoveryJobs)
        .set({
          status: 'failed',
          completedAt: new Date(),
          errors: { code, message: GATE_FAILURE_MESSAGES[code] },
          updatedAt: new Date()
        })
        .where(and(eq(discoveryJobs.id, discoveryJob.id), eq(discoveryJobs.status, 'running')));
      console.warn(`[AgentWs] Discovery job ${discoveryJob.id} refused by the agent's network guard: ${code}`);
      return;
    }
    // A result with hosts is checked against the attempt record and the current
    // state before anything is enqueued.
    let verifiedNetwork: VerifiedNetwork | undefined;
    if (result.status === 'completed' && discoveryData?.hosts) {
      await lockSitesForNetworkGate([discoveryJob.siteId], 'shared');
      const verification = await verifyDiscoveryResult({
        orgId: discoveryJob.orgId,
        siteId: discoveryJob.siteId,
        profileId: discoveryJob.profileId,
        attempt: attemptFromRecord(discoveryJob.networkDispatch),
        verifiedNetwork: discoveryData.verifiedNetwork,
      });
      if (!verification.ok) {
        await db
          .update(discoveryJobs)
          .set({ status: 'failed', completedAt: new Date(), errors: verification.error, updatedAt: new Date() })
          .where(and(eq(discoveryJobs.id, discoveryJob.id), eq(discoveryJobs.status, 'running')));
        console.warn(`[AgentWs] Discarding unverified discovery result for job ${discoveryJob.id}`);
        return;
      }
      const parsedNetwork = verifiedNetworkSchema.safeParse(discoveryData.verifiedNetwork);
      verifiedNetwork = parsedNetwork.success ? parsedNetwork.data : undefined;
    }

    if (result.status !== 'completed' || !discoveryData?.hosts) {
      try {
        const errorMsg = result.error || result.stderr || `Agent returned status: ${result.status}`;
        await db
          .update(discoveryJobs)
          .set({
            status: 'failed',
            completedAt: new Date(),
            errors: { message: errorMsg },
            updatedAt: new Date()
          })
          .where(and(eq(discoveryJobs.id, discoveryJob.id), eq(discoveryJobs.status, 'running')));
        console.warn(`[AgentWs] Discovery job ${discoveryJob.id} failed: ${errorMsg}`);
      } catch (err) {
        console.error(`[AgentWs] Failed to process discovery results for ${agentId}:`, err);
        captureException(err);
        try {
          await db
            .update(discoveryJobs)
            .set({
              status: 'failed',
              completedAt: new Date(),
              errors: { message: err instanceof Error ? err.message : 'Failed to enqueue discovery results' },
              updatedAt: new Date()
            })
            .where(and(eq(discoveryJobs.id, discoveryJob.id), eq(discoveryJobs.status, 'running')));
        } catch (dbErr) {
          // #3530: the orphaned-result twin of the registry handler's fallback.
          console.error(`[AgentWs] Additionally failed to mark discovery job ${discoveryJob.id} as failed:`, dbErr);
          captureException(dbErr, undefined, { command_result_phase: 'discovery_mark_failed' });
        }
      }
      return;
    }

    // #12502: this transaction holds the shared site lock until it ends,
    // so the enqueue runs only after it has committed (never after a
    // rollback). A failed enqueue, or no queue, fails the job then, in a
    // fresh context, only while it is still 'running'.
    const hosts = discoveryData.hosts;
    const delivery: CommandResultAfterCommit = {
      kind: 'afterCommit',
      label: `discovery: enqueue results for job ${discoveryJob.id}`,
      run: () => deliverDiscoveryResults({
        agentId,
        jobId: discoveryJob.id,
        orgId: discoveryJob.orgId,
        siteId: discoveryJob.siteId,
        hosts,
        hostsScanned: discoveryData.hostsScanned ?? 0,
        hostsDiscovered: discoveryData.hostsDiscovered ?? 0,
        adjacency: discoveryData.adjacency ?? [],
        meta: {
          actorType: 'agent',
          actorId: agentId,
          source: 'route:agentWs:discovery-result',
        },
        verifiedNetwork,
        failWhileStatus: ['running'],
      }),
    };
    if (options.afterCommit) options.afterCommit(delivery);
    else runAfterDbContextCommit(delivery.label, delivery.run);
    return;
  }

  // Check if this is a backup job result
  const [backupJob] = await db
    .select({ id: backupJobs.id, orgId: backupJobs.orgId, deviceId: backupJobs.deviceId, agentId: devices.agentId })
    .from(backupJobs)
    .innerJoin(devices, eq(backupJobs.deviceId, devices.id))
    .where(eq(backupJobs.id, result.commandId))
    .limit(1);

  if (backupJob) {
    if (!backupJob.agentId || backupJob.agentId !== agentId) {
      console.warn(`[AgentWs] Rejecting backup result for job ${backupJob.id} from unexpected agent ${agentId}`);
      return;
    }

    // Both guards below MUST run before the result is stored: a job takes one
    // result, and storing a non-terminal signal would cause the real terminal
    // result to be ignored later as a second one.

    // Started-ack guard: an async-capable agent (backup_run_async) reports an
    // immediate `{"started":true}` result right after dispatch, well before
    // the backup completes. Treat it as a progress ping, not a terminal
    // result.
    const startedAckPayload = tryParseBackupResultPayload(result.result, result.stdout);
    if (isBackupStartedAck(startedAckPayload) || isBackupQueuedAck(startedAckPayload)) {
      // applyBackupStartedAck's guarded update no-ops (returns false) when the
      // job is already terminal — only log the "started-ack" line when it
      // actually applied, so an incident timeline isn't misled by a started-ack
      // that landed after the job had already completed/failed/been reaped.
      const startedAckApplied = await applyBackupStartedAck({ jobId: backupJob.id, deviceId: backupJob.deviceId, queued: isBackupQueuedAck(startedAckPayload) });
      if (startedAckApplied) {
        console.log(`[AgentWs] Backup job ${backupJob.id} started-ack from agent ${agentId}`);
      } else {
        console.debug(`[AgentWs] Ignoring started-ack for already-terminal backup job ${backupJob.id} from agent ${agentId} (no-op)`);
      }
      return;
    }

    // Legacy timed-out guard: old agents' forwardToBackupHelper
    // (agent/internal/heartbeat/backup_forwarder.go, timing out via
    // sessionbroker Session.SendCommand) surfaces a "command timed out" result
    // at exactly 10 minutes while the upload helper is still running. This
    // falsely fails every backup over 10 minutes today; the stale-backup-job
    // reaper now owns deciding when a silent job is actually dead.
    if (isLegacyBackupTimeoutResult({ status: result.status, error: result.error, stderr: result.stderr })) {
      console.warn(
        `[AgentWs] Ignoring legacy 10-minute timed-out result for backup job ${backupJob.id} from agent ${agentId}: ` +
        `agent may still be uploading; the stale-backup reaper owns deciding when this job is actually dead.`
      );
      return;
    }

    console.log(`[AgentWs] Processing backup result for job ${backupJob.id} from agent ${agentId}`);
    // backup_run is not a "critical family", so the WS layer does not populate
    // result.result from the agent's stdout. The agent forwards backup stdout
    // as a JSON *string* in result.result (or result.stdout), never a
    // pre-parsed object. Decode it so the schema can read snapshot id / total
    // size / file count (F13). Without this a completed backup shows Size "-"
    // and Storage Used stays 0 B.
    const parsedBackup = backupCommandResultSchema.safeParse(
      tryParseBackupResultPayload(result.result, result.stdout) ?? {});
    const backupData = parsedBackup.success ? parsedBackup.data : undefined;
    // A success without details at all is refused where it is recorded.
    const ownError = result.error || result.stderr;
    const resultError = parsedBackup.success ? ownError : unreadableBackupResultError(result.status, parsedBackup.error, ownError);

    const queueJobFor = (reported: ProcessResultsResult) => buildBackupResultsJob(
      backupJob.id,
      backupJob.orgId,
      backupJob.deviceId,
      reported,
      { actorType: 'agent', actorId: agentId, source: 'route:agentWs:backup-result' },
      // storeBackupResult below admits only the first result of a job that was
      // sent, so the consumer may record an attestation for it.
      { dispatchExpectationVerified: true },
    );
    let resultJob: BackupResultsJob;
    try {
      resultJob = queueJobFor(
        {
          // A malformed stdout must not ride an agent-reported 'completed'
          // through to a completed job with no snapshot. Without this, a
          // truncated/invalid system_image result completes green and the
          // parse error is discarded.
          status: result.status === 'completed' && parsedBackup.success ? 'completed' : 'failed',
          // The agent's own terminal status, carried alongside (not instead
          // of) the outer one — `partial` cannot be expressed by the outer
          // completed/failed pair (#3000).
          agentStatus: backupData?.status,
          snapshotId: backupData?.snapshotId,
          filesBackedUp: backupData?.filesBackedUp,
          bytesBackedUp: backupData?.bytesBackedUp,
          uploadedBytes: backupData?.uploadedBytes,
          warning: backupData?.warning,
          errorCount: backupData?.errorCount,
          referencedFiles: backupData?.referencedFiles,
          referencedBytes: backupData?.referencedBytes,
          backupType: backupData?.backupType,
          metadata: backupData?.metadata,
          systemStateManifest: backupData?.systemStateManifest,
          layoutManifest: backupData?.layoutManifest,
          bareMetal: backupData?.bareMetal,
          vssMetadata: backupData?.vssMetadata,
          snapshot: backupData?.snapshot,
          attestation: backupData?.attestation,
          ...(backupData && Object.keys(backupData).some(key => key.startsWith('seed')) ? {
            ...(backupData.jobId ? {jobId: backupData.jobId} : {}),
            seedFit: backupData.seedFit,
            seedCoverageKind: backupData.seedCoverageKind,
            seedSeriesId: backupData.seedSeriesId,
            seedOrdinal: backupData.seedOrdinal,
            seedBaseEpoch: backupData.seedBaseEpoch,
            seedCaptureStartedAt: backupData.seedCaptureStartedAt,
            seedCaptureEndedAt: backupData.seedCaptureEndedAt,
            seedCutoffAt: backupData.seedCutoffAt,
            seedFilesCovered: backupData.seedFilesCovered,
            seedFilesCoveredOnly: backupData.seedFilesCoveredOnly,
            seedBytesCovered: backupData.seedBytesCovered,
            seedBytesCoveredCumulative: backupData.seedBytesCoveredCumulative,
            seedFilesInventoried: backupData.seedFilesInventoried,
            seedBytesInventoried: backupData.seedBytesInventoried,
            seedFilesCarried: backupData.seedFilesCarried,
            seedFilesReplaced: backupData.seedFilesReplaced,
            seedFilesDroppedByFilter: backupData.seedFilesDroppedByFilter,
            seedFilesDroppedDeleted: backupData.seedFilesDroppedDeleted,
            seedBytesRemaining: backupData.seedBytesRemaining,
            seedInventoryComplete: backupData.seedInventoryComplete,
            seedStopReason: backupData.seedStopReason,
            seedUnknownSubtrees: backupData.seedUnknownSubtrees,
            seedOutstandingFiles: backupData.seedOutstandingFiles,
            seedLiveRoots: backupData.seedLiveRoots,
            seedDeclinedReason: backupData.seedDeclinedReason,
          } : {}),
          error: resultError,
        },
      );
    } catch (err) {
      // Scope note: this catches a ZodError from ANY strict schema of the queue
      // payload (backupQueueJobDataSchema wraps the actor meta and the job keys
      // too), not only the backup-result fields. That breadth is deliberate —
      // every one of them is a deterministic server-side rejection, and
      // describeZodIssues names which field failed.
      if (!(err instanceof z.ZodError)) throw err;
      captureException(err);
      // #5413 lesson (a): a schema rejection is DETERMINISTIC — the strict
      // queue schema (jobs/queueSchemas.ts) refused a payload the route schema
      // already accepted, and every retry of the identical result will be
      // refused again. The job takes a failure that names the field instead, so
      // the class fails fast and loudly.
      const detail = describeZodIssues(err);
      console.error(
        `[AgentWs] Backup result for job ${backupJob.id} was REJECTED by the queue schema ` +
          `(${detail}) — failing the job instead of dropping the result. This is a ` +
          'server-side schema gap: a field accepted by routes/backup/resultSchemas.ts must ' +
          'also be declared in jobs/queueSchemas.ts (#5413).'
      );
      resultJob = queueJobFor({
        status: 'failed',
        error: `Backup result rejected by the server queue-result schema: ${detail}`,
      });
    }

    // The agent deletes its copy when it is acknowledged, so the result is
    // stored on the job first (services/backupReceivedResult.ts). A failure to
    // store throws: the caller then answers with an error frame, no ack, and
    // the agent sends the result again. This is also the integrity gate (F6):
    // a result for a job that was never sent, and a second result for the same
    // job, are not taken, whatever they say.
    const stored = await storeBackupResult({ jobId: backupJob.id, deviceId: backupJob.deviceId, result: resultJob.result });
    if (stored !== 'stored') {
      const log = stored === 'duplicate' ? console.debug : console.warn;
      log(
        `[AgentWs] Dropping backup result for job ${backupJob.id} from agent ${agentId}: ` +
          (stored === 'duplicate' ? 'the job has its result already' : 'the job was never sent')
      );
      return;
    }
    const delivery = storedBackupResultDelivery(backupJob.id);
    if (options.afterCommit) options.afterCommit(delivery);
    else runAfterDbContextCommit(delivery.label, delivery.run);
    return;
  }

  // Check if this is a restore job result
  const [restoreJob] = await db
    .select({
      id: restoreJobs.id,
      orgId: restoreJobs.orgId,
      agentId: devices.agentId,
      status: restoreJobs.status,
      restoreType: restoreJobs.restoreType,
      targetConfig: restoreJobs.targetConfig,
    })
    .from(restoreJobs)
    .innerJoin(devices, eq(restoreJobs.deviceId, devices.id))
    .where(eq(restoreJobs.commandId, result.commandId))
    .limit(1);

  if (restoreJob) {
    if (!restoreJob.agentId || restoreJob.agentId !== agentId) {
      console.warn(`[AgentWs] Rejecting restore result for job ${restoreJob.id} from unexpected agent ${agentId}`);
      return;
    }
    console.log(`[AgentWs] Processing restore result for job ${restoreJob.id} from agent ${agentId}`);
    try {
      const commandType = inferRestoreCommandType(restoreJob);
      const { normalizedResult, validationError } = normalizeCriticalResultIfNeeded(commandType, result);
      if (validationError) {
        console.warn(`[AgentWs] ${validationError} for restore job ${restoreJob.id}`);
        // Mark restore job as failed so it doesn't stay stuck in pending/running
        await updateRestoreJobFromResult(restoreJob, commandType, {
          ...normalizedResult,
          status: 'failed',
          error: validationError,
        });
        return;
      }
      await updateRestoreJobFromResult(restoreJob, commandType, normalizedResult);
    } catch (err) {
      console.error(`[AgentWs] Failed to process restore results for ${agentId}:`, err);
      captureException(err);
    }
    return;
  }

  console.warn(`[AgentWs] Command ${result.commandId} not found in deviceCommands, discovery/backup jobs, or restore jobs for agent ${agentId}`);
}

/**
 * Open a SHORT org-scoped DB access context for one agent-message DB
 * operation. Module-level twin of the per-connection `runWithAgentDbAccess`
 * closure in createAgentWsHandlers (which delegates here) so module-level
 * paths like processCommandResult can scope individual operations instead of
 * running under a message-long wrap.
 *
 * #3021: be deliberate about context-opening helpers nested under this wrap —
 * there are two DISTINCT failure modes:
 *
 * - a BARE nested `withSystemDbAccessContext` opens nothing:
 *   withDbAccessContext early-returns when a context is already active
 *   (db/index.ts), so the "system" work silently runs inside THIS org
 *   transaction under org RLS (one connection, wrong-scope hazard).
 * - the `runOutsideDbContext(() => withSystemDbAccessContext(...))` form
 *   genuinely opens a second context, but runOutsideDbContext does NOT
 *   release this context's pooled connection — two connections held at
 *   once, the #1105 class (#2765 is the HTTP twin).
 *
 * The direct callees under the #3021 command-result wraps use neither form.
 * Indirect residues remain (e.g. publishEvent subscribers open system
 * contexts after exiting the ALS, and some desktop-path callees use the
 * outside+system form) — those still double-hold briefly, a known #1105
 * follow-up, now bounded by short per-operation wraps instead of a
 * message-long one.
 */
/** See processCommandResult's @returns. */
type CommandResultIngestOutcome = 'handled' | 'processing_failed';

/**
 * #3530 — the frame sent instead of an `ack` when a command result reached the
 * server but could not be recorded. Same shape as buildAgentMessageRejection's
 * frame (`type`/`code`/`message`/`messageType`/`commandId`), which is what the
 * agent's `logServerErrorFrame` (agent/internal/websocket/client.go) parses, so
 * the failure is attributable to the job in the agent's own log. Agents with
 * #7365 resend the result a bounded number of times on this frame (the row is
 * reopenable, and a duplicate after a successful record is a 0-row CAS no-op);
 * older agents only log it. agent/internal/websocket/result_resend_test.go pins
 * this frame's shape from the agent side.
 */
export function buildResultProcessingFailedFrame(commandId: string) {
  return {
    type: 'error' as const,
    code: 'RESULT_PROCESSING_FAILED' as const,
    message: 'Command result received but could not be recorded',
    messageType: 'command_result',
    commandId: commandId.slice(0, MAX_ECHOED_FIELD_CHARS),
  };
}

async function runWithAgentOrgDbAccess<T>(
  label: string,
  orgId: string,
  partnerId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withDbAccessContext(
    {
      scope: 'organization',
      orgId,
      accessibleOrgIds: [orgId],
      // Partner-AXIS access gates `breeze_has_partner_access`, which admits
      // WRITES to partner-owned rows. Agents get none of it — this stays empty.
      accessiblePartnerIds: [],
      // #4673 W02 — the device org's owning MSP. Feeds the
      // `breeze.current_partner_id` GUC that Wave 1's SELECT-ONLY branches read
      // (`org_id IS NULL AND partner_id = breeze_current_partner_id()`), so an
      // agent socket can see its own MSP's partner-wide config directly.
      // A separate, read-only axis from `accessiblePartnerIds` above.
      currentPartnerId: partnerId,
      label
    },
    fn
  );
}

/**
 * Process command result from agent.
 *
 * #3021: deliberately NOT wrapped in a message-level org context by the
 * `command_result` case (the WS twin of #2765). The primary device_commands
 * lookup deliberately runs contextless on the bare pool (no RLS on that
 * table); the fallback lookup, lifecycle recheck, terminal CAS, and audit
 * write each manage their own short-lived context; and the per-type handler
 * dispatch and orphaned branches get their own short org-scoped wraps — so
 * no step on this path directly acquires a second pooled connection while
 * another context's connection is held open (#1105).
 *
 * #3530: the terminal CAS no longer commits independently. It runs in ONE
 * short org-scoped transaction (`agentWs.commandResult.finalize`) with the
 * per-type persistence, so a persistence failure rolls the terminal
 * transition back with it; the row is then parked as a reopenable
 * `result_processing_failed` and the caller answers the agent with an error
 * frame instead of an ack. The terminal audit and the automation-ledger
 * terminal run only after that transaction committed.
 *
 * @returns 'processing_failed' when the result could not be recorded — a
 *   persistence failure (row parked reopenable) or an unexpected error before
 *   the finalize transaction settled (logged + captured, row untouched);
 *   'handled' for everything else (recorded, duplicate, orphaned, ignored, or
 *   an error in a post-commit follow-up).
 */
/**
 * Late caller-verification rejection on the WS transport (#6354 W02).
 *
 * Returns false (nothing done) unless the result is a readable "not_me" for
 * a caller_verify command owned by THIS socket's agent. Otherwise: re-check
 * containment, commit a durable receipt on the command row in its own short
 * system context, then apply the decision in the agent's org context. If the
 * decision step fails the committed receipt lets reconciliation finish it.
 */
async function applyLateCallerVerifyRejection(
  agentId: string,
  result: z.infer<typeof commandResultSchema>,
  orgId: string,
  partnerId: string,
  caller: CommandCallerIncarnation,
  credentialAlreadyReauthorized: boolean,
): Promise<boolean> {
  const late = await import('../services/callerVerification/workstationResult');
  if (!late.isCallerNotMe(result.stdout, result.result)) return false;
  const [owned] = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ command: deviceCommands, deviceId: devices.id })
        .from(deviceCommands)
        .innerJoin(devices, eq(deviceCommands.deviceId, devices.id))
        .where(and(
          eq(deviceCommands.id, result.commandId),
          eq(devices.agentId, agentId),
          eq(deviceCommands.type, 'caller_verify'),
          eq(deviceCommands.targetRole, 'agent'),
          // #8318 §5.2/§6.4: never for a command of an earlier install
          // incarnation, nor from a caller of an earlier one (the REST twin
          // refuses both before its late-receipt branch).
          commandIncarnationAcceptedForCallerCondition(caller),
        ))
        .limit(1),
    'callerVerification.wsLateRejection.owner'),
  );
  if (!owned) return false;
  if (!credentialAlreadyReauthorized && (await isAgentLifecycleDenied(agentId, 'late caller rejection'))) {
    recordAgentWsCredentialClose('denied');
    disconnectAgent(agentId, 4001, AGENT_CREDENTIAL_DENIED_CLOSE_REASON);
    return true;
  }
  const recorded = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() => late.persistCallerNotMeReceipt({
      commandId: result.commandId, deviceId: owned.deviceId, stdout: result.stdout, result: result.result,
    }), 'callerVerification.wsLateRejection.receipt'),
  );
  if (!recorded) {
    console.warn(`[AgentWs] late caller rejection for command ${result.commandId} could not be recorded; ignored`);
    return true;
  }
  try {
    await runWithAgentOrgDbAccess('agentWs.commandResult.callerRejection', orgId, partnerId, () =>
      late.handleCallerVerifyResult({
        agentId, command: owned.command, commandId: result.commandId, result,
        resolvedDeviceId: owned.deviceId, stdout: result.stdout,
      }),
    );
  } catch (err) {
    // The receipt is committed; reconciliation re-applies the rejection.
    console.error(`[AgentWs] late caller rejection for command ${result.commandId} not applied yet; reconciliation will retry`, err);
    captureException(err, undefined, { command_result_phase: 'ws_caller_late_rejection', commandId: result.commandId });
  }
  return true;
}

async function processCommandResult(
  agentId: string,
  result: z.infer<typeof commandResultSchema>,
  deviceId: string | undefined,
  orgId: string,
  // #4673 W02 — threaded in (rather than re-looked-up) so every short-lived
  // org context this function opens carries the same `currentPartnerId` the
  // socket authenticated with. Without it these contexts would be the one
  // remaining agent path where partner-wide rows stay invisible.
  partnerId: string,
  // #8318 §6.4 — the install incarnation this socket authenticated under.
  // Every lookup and the terminal CAS below accept a row only when its stamp
  // equals this AND the device's current incarnation.
  caller: CommandCallerIncarnation,
  credentialAlreadyReauthorized = false,
): Promise<CommandResultIngestOutcome> {
  // #3530: set once the finalize transaction has committed (or found the
  // result already recorded). An unexpected error BEFORE that point means
  // nothing was recorded, so the function-level catch nacks rather than acks.
  let resultSettled = false;
  try {
    // #2434 chokepoint — FIRST statement, so "any agent result that enters this
    // function is redacted" is a true invariant for every exit path below
    // (in-process awaiter, orphaned-result branch, device_commands write, and
    // the per-type handler dispatch). Mirrors processOrphanedCommandResult,
    // which redacts at its own top. Idempotent, so downstream re-redaction of
    // the same text is harmless.
    result = redactAgentResultErrorFields(result);

    // Resolve any in-process promise awaiting this command id (e.g. http_request
    // sent via sendCommandToAgentAwaitResult). No-op for all other result types.
    // When consumed, the result has no device_commands row and needs no further
    // dispatch — short-circuit to avoid 3 needless DB lookups + a console.warn
    // per result (matters for a proxy issuing many http_request commands).
    const consumed = resolvePendingAgentCommand(result.commandId, {
      status: result.status,
      result: result.result,
      stdout: result.stdout,
      error: result.error,
    });
    if (consumed) return 'handled';

    // The orphaned branches in a short org wrap (#3021). Queue work they owe
    // (an accepted discovery result's enqueue, #12502) runs only after that
    // wrap has committed, and before the agent is acknowledged; a rollback
    // propagates and delivers nothing. The work never throws.
    const processOrphanedResultThenDeliver = async (): Promise<void> => {
      let owed: CommandResultAfterCommit | undefined;
      await runWithAgentOrgDbAccess('agentWs.commandResult.orphaned', orgId, partnerId, () =>
        processOrphanedCommandResult(agentId, deviceId ?? '', result, { afterCommit: (work) => { owed = work; } })
      );
      if (owed) await owed.run();
    };

    // Non-UUID command IDs (for example mon-* and snmp-*) are dispatched directly
    // over WebSocket and do not have a device_commands row.
    // Short org wrap (#3021): the orphaned branches read/write RLS-guarded
    // org tables (discovery jobs, snmp devices, backup/restore jobs) through
    // the ambient db, so they need the tenant context the removed
    // message-level wrap used to provide.
    if (!UUID_REGEX.test(result.commandId)) {
      await processOrphanedResultThenDeliver();
      return 'handled';
    }

    // Look up command by ID + deviceId directly (device_commands has no RLS).
    // Previous approach JOINed through devices table which has RLS and could
    // fail when the DB context didn't grant access to the org's devices.
    let command: typeof deviceCommands.$inferSelect | undefined;
    let resolvedDeviceId: string | undefined = deviceId;

    if (resolvedDeviceId) {
      // Query device_commands OUTSIDE any ambient transaction context.
      // device_commands has no RLS. Since #3021 removed the message-level org
      // wrap there normally IS no ambient context here, but runOutsideDbContext
      // is kept as defense: if a future caller reintroduces one, escaping it
      // preserves fresh-snapshot visibility of rows the dispatcher committed
      // after that transaction began.
      //
      // The READ deliberately stays on the bare pool while the write below
      // takes an explicit system context. Only insert/update/delete are
      // instrumented by the contextless-write guard
      // (CONTEXTLESS_WRITE_GUARD_METHODS, db/index.ts), and a bare-pool read of
      // an RLS-free table returns exactly the rows a system-context read would
      // — so wrapping it would buy no #1375 coverage while costing a full
      // BEGIN + set_config×6 + COMMIT round-trip per command result on the
      // hottest agent path, against a connection pool we are actively trying to
      // relieve (#1105). Contrast isAgentDeviceStillAuthorized below, which
      // reads `devices` — that table DOES have RLS, so its read genuinely needs
      // the system context. If device_commands ever gains an RLS policy, this
      // read becomes a silent 0-row no-op and MUST move into
      // withSystemDbAccessContext — same caveat as services/commandDispatch.ts.
      const did = resolvedDeviceId;
      const [row] = await runOutsideDbContext(() =>
        db
          .select()
          .from(deviceCommands)
          .where(
            and(
              eq(deviceCommands.id, result.commandId),
              eq(deviceCommands.deviceId, did),
              eq(deviceCommands.targetRole, 'agent'),
              or(
                // Carries the #8318 incarnation checks itself (device current
                // AND this socket's own).
                commandAcceptsAgentResultCondition(caller),
                // #8318 §5.2/§6.4: the cleanup-evidence branches never take an
                // earlier install incarnation's row either, nor a later one
                // from a stale socket.
                and(
                  commandIncarnationAcceptedForCallerCondition(caller),
                  or(
                    and(eq(deviceCommands.type, 'file_delete'), sql`${deviceCommands.payload} ? 'cleanupRunId'`),
                    and(eq(deviceCommands.type, 'system_cleanup_run'), sql`${deviceCommands.payload} ? 'runId'`),
                  ),
                ),
              )
            )
          )
          .limit(1)
      );
      command = row;
    } else {
      // Fallback: resolve deviceId from agentId via devices table. `devices`
      // IS RLS-guarded, so with no ambient tenant context (#3021) this join
      // genuinely needs an explicit system context — a bare-pool read would
      // silently return 0 rows and misroute the result to the orphaned path.
      // System (not org) scope matches isAgentDeviceStillAuthorized: the
      // predicate binds devices.agentId to the socket's authenticated agent,
      // so tenancy is enforced by the key, not the context.
      const [ownedCommand] = await runOutsideDbContext(() =>
        withSystemDbAccessContext(() =>
          db
            .select({
              command: deviceCommands,
              deviceId: devices.id
            })
            .from(deviceCommands)
            .innerJoin(devices, eq(deviceCommands.deviceId, devices.id))
            .where(
              and(
                eq(deviceCommands.id, result.commandId),
                eq(devices.agentId, agentId),
                eq(deviceCommands.targetRole, 'agent'),
                or(
                  commandAcceptsAgentResultCondition(caller),
                  and(
                    commandIncarnationAcceptedForCallerCondition(caller),
                    or(
                      and(eq(deviceCommands.type, 'file_delete'), sql`${deviceCommands.payload} ? 'cleanupRunId'`),
                      and(eq(deviceCommands.type, 'system_cleanup_run'), sql`${deviceCommands.payload} ? 'runId'`),
                    ),
                  ),
                )
              )
            )
            .limit(1)
        )
      );
      command = ownedCommand?.command;
      resolvedDeviceId = ownedCommand?.deviceId;
    }

    if (!command || !resolvedDeviceId) {
      // Caller verification (#6354 W02): a "This is not me" for a caller_verify
      // command that is already terminal never matches the lookup above, but
      // must still be honoured. Owned/authorized inside; anything else falls
      // through to the orphaned path exactly as before.
      if (await applyLateCallerVerifyRejection(agentId, result, orgId, partnerId, caller, credentialAlreadyReauthorized)) {
        return 'handled';
      }
      // Discovery and SNMP commands are dispatched directly via WebSocket
      // without creating a deviceCommands record. Handle them here (short org
      // wrap for the same reason as the non-UUID branch above, #3021).
      await processOrphanedResultThenDeliver();
      return 'handled';
    }

    if (command.targetRole && command.targetRole !== 'agent') {
      console.warn(`[AgentWs] Ignoring ${command.targetRole} command result ${result.commandId} on agent websocket for ${agentId}`);
      return 'handled';
    }

    // Finding #3 (defense-in-depth): before terminally updating a device-bound
    // command row + firing downstream handlers, re-verify the device wasn't
    // decommissioned/quarantined or its token suspended (org/partner tenant
    // suspension denormalizes onto devices.agentTokenSuspendedAt) after this
    // long-lived socket was established. Cost: one extra indexed row read per
    // device-bound (UUID) command result — acceptable, and NOT run on the
    // high-frequency pong/terminal-output frames. If contained, sever
    // the authoritative socket and abort without persisting the result. An
    // indeterminate re-check (DB unavailable) proceeds: it is not a denial.
    if (!credentialAlreadyReauthorized && (await isAgentLifecycleDenied(agentId, 'command result'))) {
      console.warn(
        `[AgentWs] Aborting command result ${result.commandId} for ${agentId}: device contained (decommissioned/quarantined/suspended). Severing socket.`
      );
      recordAgentWsCredentialClose('denied');
      disconnectAgent(agentId, 4001, AGENT_CREDENTIAL_DENIED_CLOSE_REASON);
      return 'handled';
    }

    // `result` was already redacted at the top of this function (#2434), and
    // normalizeCriticalResultIfNeeded only ever REPLACES `error` with a
    // server-generated rejection reason — so normalizedResult.error/stderr are
    // redacted by construction and feed both the device_commands write and the
    // per-type handler dispatch below.
    const {
      normalizedResult: rawNormalizedResult,
      stdout: rawStdout,
      validationError,
    } = normalizeCriticalResultIfNeeded(command.type, result, command.payload);

    // #3409 PR4a — exact-value redaction against the secrets THIS command
    // carried, before either the device_commands.result write below or (via
    // the per-type handler dispatch further down) script_executions. The
    // name-based heuristic pass at the top of this function stays: it catches
    // secrets this command never carried, which the exact pass cannot see.
    // Live since PR4c-2: scriptDispatch sets `secretEnv` for `tenantSecret`
    // parameters, so script commands can carry a sealed envelope.
    const { result: normalizedResult, stdout } = redactResultAgainstCommandSecrets(
      { id: command.id, type: command.type, deviceId: resolvedDeviceId, payload: command.payload },
      rawNormalizedResult,
      rawStdout,
    );

    const cleanupCommand = command;
    const recordSupplementalCleanup = async () => {
      const payload = cleanupCommand.payload as { cleanupRunId?: unknown; runId?: unknown } | null;
      const runId = cleanupCommand.type === 'system_cleanup_run' ? payload?.runId : payload?.cleanupRunId;
      if (!['file_delete', 'system_cleanup_run'].includes(cleanupCommand.type) || typeof runId !== 'string' || !runId) return;
      await runWithAgentOrgDbAccess('agentWs.commandResult.cleanupEvidence', orgId, partnerId, () =>
        commandResultHandlers[cleanupCommand.type]!({
          agentId, command: cleanupCommand, commandId: result.commandId, result: normalizedResult,
          resolvedDeviceId: resolvedDeviceId!, stdout,
        })
      );
    };
    if (['file_delete', 'system_cleanup_run'].includes(command.type) && !commandAcceptsAgentResult(command.status, command.result, command.type)) {
      await recordSupplementalCleanup();
      return 'handled';
    }

    // D20-D: mssql_backup/hyperv_backup are QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES
    // — the agent's FIRST reply for these can be a non-terminal queue-
    // admission/started ack ({"queued":true}/{"started":true}), not the real
    // backup outcome (agent/cmd/breeze-backup/main.go's QueueAsync/Async
    // branches). Detected the same way the backup_run orphaned-result branch
    // already does (tryParseBackupResultPayload + isBackupQueuedAck/
    // isBackupStartedAck) so this is one guard, not two. `normalizedResult`
    // survives the reparse in toWSCommandResult (heartbeat.go) into `.result`
    // as a real object for a single-encoded ack (post D20-B agent) and as a
    // once-parseable JSON string for a double-encoded one (pre-fix agent) —
    // tryParseBackupResultPayload already tolerates both.
    const isQueuedBackupWorkload = QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES.includes(
      command.type as (typeof QUEUED_BACKUP_WORKLOAD_COMMAND_TYPES)[number],
    );
    const isBackupAck =
      isQueuedBackupWorkload &&
      (() => {
        const parsed = tryParseBackupResultPayload(normalizedResult.result, stdout);
        return isBackupQueuedAck(parsed) || isBackupStartedAck(parsed);
      })();

    // #3530 — the terminal compare-and-set and the per-type persistence
    // (script_executions, backup verification, restore job, CIS / sensitive-
    // data findings, deployment_results, DR state, …) now commit in ONE org-
    // scoped transaction. Previously the CAS committed on its own first and the
    // handlers swallowed their failures, so the history said "completed" while
    // the feature record was missing, and the row — already terminal — refused
    // every resubmission. Now a persistence failure rolls the CAS back with
    // it, and the row is parked below as a reopenable `result_processing_failed`.
    //
    // Why the CAS moved from outside+system into the org transaction:
    // device_commands has no RLS (intentionally system-scoped), so the org
    // context changes nothing about what the write can touch — it is still an
    // explicit context, satisfying the #1375 contextless-write guard — and it
    // is the only way to share a transaction with the handlers, which need the
    // tenant RLS context. One pooled connection, as before (#3021 / #1105).
    // Holding the row lock across the handlers is safe: no handler writes or
    // locks this device_commands row on a separate connection (swept for
    // #3530); a concurrent duplicate's CAS simply waits and then matches 0 rows.
    //
    // dbWriteExpectingRows (#1379 A2): the SELECT above matched this exact
    // predicate and returned a row, so a 0-row result here means another writer
    // drove the command terminal in the intervening window. Several BENIGN
    // writers can, not just the REST twin:
    //   - routes/agents/commands.ts (the REST twin) or a second socket — a
    //     duplicate result: terminal with a real agent result;
    //   - jobs/staleCommandReaper.ts — fleet-wide and on a schedule; an agent
    //     replying just past the timeout boundary is exactly this race, and is
    //     probably the most common non-REST cause;
    //   - the cancellation paths (admin/abuse.ts, software.ts, scripts.ts,
    //     cisHardening.ts, discovery.ts, backup/restore.ts, maintenance.ts,
    //     playbookRetention.ts, backup/verificationScheduled.ts).
    // Every other cause — a denied write, a future RLS policy on
    // device_commands, a misrouted connection — is a defect that would
    // otherwise vanish into the console.warn below. The prior_status tag
    // (resolved ONLY on the 0-row branch, so the happy path pays nothing) is
    // what tells those apart in Sentry. Non-throwing, so the stale-result
    // early-return keeps its existing behaviour.
    const terminalCompletedAt = new Date();
    // D20-D: the ack write still sets device_commands.status: 'completed' —
    // NOT some other non-terminal status — so executeCommand()'s
    // waitForCommandResult poll (commandQueue.ts, which only ever checks the
    // top-level status column) returns promptly with the ack instead of
    // blocking for the whole backup/restore. What makes the row reopenable
    // for the REAL result later is the BACKUP_QUEUE_ACK_RESULT_STATUS marker
    // written into the STORED result.status (see commandAcceptsAgentResultCondition).
    const storedResult = buildStoredCommandResult(command.type, normalizedResult, stdout, command.payload);
    const finalizedCommand = command;
    const commandPayload =
      command.payload && typeof command.payload === 'object' && !Array.isArray(command.payload)
        ? command.payload as Record<string, unknown>
        : {};
    const drExecutionId =
      DR_COMMAND_TYPES.has(command.type) && typeof commandPayload.drExecutionId === 'string'
        ? commandPayload.drExecutionId
        : null;
    const handlerInput = {
      agentId,
      command: finalizedCommand,
      commandId: result.commandId,
      result: normalizedResult,
      resolvedDeviceId: resolvedDeviceId!,
      stdout,
    };

    let finalized: 'stale' | 'queue_ack' | 'recorded';
    // #12502: queue work the handler owes once the finalize transaction commits.
    let afterCommit: CommandResultAfterCommit | undefined;
    let installRow: InstallRowLock | undefined;
    try {
      const finalize = (): Promise<typeof finalized> => runWithAgentOrgDbAccess('agentWs.commandResult.finalize', orgId, partnerId, async () => {
        // An install's result row before its command, as every path takes them
        // (softwareInstallRowLock.ts).
        if (deploymentIdOfInstall(finalizedCommand) !== null) installRow = await lockInstallRowOfCommand(db, result.commandId);
        await lockDeviceForAuditApplyResult(finalizedCommand, normalizedResult.status);
        const updatedCommands = await dbWriteExpectingRows(
          'device_commands.ws_result_terminal_cas',
          () =>
            db
              .update(deviceCommands)
              .set({
                  status: normalizedResult.status === 'completed' ? 'completed' : 'failed',
                  completedAt: terminalCompletedAt,
                  result: isBackupAck
                    ? { ...storedResult, status: BACKUP_QUEUE_ACK_RESULT_STATUS }
                    : storedResult,
                  ...terminalPayloadErasureSet(),
              })
              .where(
                and(
                  eq(deviceCommands.id, result.commandId),
                  eq(deviceCommands.deviceId, resolvedDeviceId!),
                  eq(deviceCommands.targetRole, 'agent'),
                  // #3607: re-evaluated here, not just at the lookup. A row
                  // terminalized by a server-side timeout is still acceptable,
                  // but the first late result rewrites `result.status` away
                  // from 'timeout', so a duplicate frame still finds 0 rows.
                  // D20-D: same idea for a queue-ack-marked row — see
                  // BACKUP_QUEUE_ACK_RESULT_STATUS. #3530: and for a row parked
                  // as result_processing_failed. #8318 §6.4: and only for this
                  // socket's own incarnation.
                  commandAcceptsAgentResultCondition(caller)
                )
              )
              .returning({ id: deviceCommands.id }),
          () => commandCasPriorStatusTags(result.commandId)
        );
        if (updatedCommands.length === 0) return 'stale';

        if (isBackupAck) {
          // Non-terminal signal: device_commands is 'completed' only so the
          // synchronous executeCommand() caller unblocks with the ack (item C
          // in routes/backup/mssql.ts, hyperv.ts decides what to do with it
          // from there). No terminal side effect fires for a mere queue
          // admission — NOT applyCommandAutomationTerminal, NOT the audit
          // event, and critically NOT the per-type handler dispatch
          // (handleProviderBackedBackupResult would otherwise parse
          // {"queued":true}/{"started":true} against backupCommandResultSchema
          // — which is all-optional-fields and would vacuously "succeed" — and
          // mark the backup_jobs row completed with no snapshot at all).
          return 'queue_ack';
        }

        if (validationError) {
          // Still dispatch to the per-type handler for verify/restore
          // families so the linked backup_verifications / restore_jobs record
          // transitions to a terminal 'failed' state instead of stranding
          // until the stale-timeout sweep. normalizedResult already carries
          // status 'failed' + the rejection reason as `error`, so the
          // handler's normal failure path applies.
          const rejectedFamily = detectResultValidationFamily(finalizedCommand.type);
          if (rejectedFamily && TERMINAL_TRANSITION_FAMILIES_ON_VALIDATION_FAILURE.has(rejectedFamily)) {
            const rejectedHandler = commandResultHandlers[finalizedCommand.type];
            if (rejectedHandler) await rejectedHandler(handlerInput);
          }
          return 'recorded';
        }

        if (drExecutionId) {
          const { handleDrCommandResult } = await import('./backup/drResultHandler');
          await handleDrCommandResult({
            commandId: result.commandId,
            commandType: finalizedCommand.type,
            deviceId: resolvedDeviceId!,
            status: normalizedResult.status,
            result: normalizedResult.result,
            payload: commandPayload,
          });
        }

        // Software installs use persisted command UUIDs on both transports.
        // Reconciliation is idempotent (pending status + matching attempt), so
        // a result reaching both transports — or resubmitted after a
        // rolled-back attempt — is applied once.
        if (finalizedCommand.type === 'software_install') {
          await reconcileSoftwareInstallResult(finalizedCommand, resolvedDeviceId!, normalizedResult, installRow);
        }

        // #14640 W1: a policy uninstall's result settles its compliance row on
        // this transport too, in this transaction; before, only the HTTP route
        // called it and a socket result left the row `pending`. The CAS above
        // already made a replay a no-op. Dynamic import, as the registry's
        // helpers.ts handlers do.
        if (finalizedCommand.type === 'software_uninstall') {
          const { handleSoftwareRemediationCommandResult } = await import('./agents/helpers');
          await handleSoftwareRemediationCommandResult(finalizedCommand, normalizedResult);
        }

        const handler = commandResultHandlers[finalizedCommand.type];
        if (handler) {
          const outcome = await handler(handlerInput);
          if (outcome && outcome.kind === 'afterCommit') afterCommit = outcome;
        }
        return 'recorded';
      });
      // An install that loses a lock race is stored again instead of parked.
      finalized = await (finalizedCommand.type === 'software_install'
        ? retryOnTransientLockError('agentWs.commandResult.finalize', finalize)
        : finalize());
    } catch (persistErr) {
      // The transaction rolled back: the CAS and any partial persistence are
      // gone, so the row still holds its pre-result state. Park it as failed +
      // reopenable in a FRESH system context (the failed one is closed), so
      // the history is honest and a resubmission is reprocessed. No terminal
      // audit and no automation terminal — neither describes what happened.
      console.error(
        `[AgentWs] Failed to record ${finalizedCommand.type} result ${result.commandId} for agent ${agentId}; ` +
        'command parked as result_processing_failed:',
        persistErr,
      );
      captureException(persistErr, undefined, {
        command_result_phase: 'ws_result_persistence',
        commandType: finalizedCommand.type,
        commandId: result.commandId,
      });
      try {
        await runOutsideDbContext(() =>
          withSystemDbAccessContext(() =>
            markCommandResultProcessingFailed({
              commandId: result.commandId,
              deviceId: resolvedDeviceId!,
              targetRole: 'agent',
              caller,
              storedResult,
            })
          )
        );
      } catch (markErr) {
        // The row keeps its pre-result (sent / timeout-marked) state and the
        // stale reaper will fail it; the persistence failure above is already
        // reported.
        console.error(`[AgentWs] Failed to park command ${result.commandId} as result_processing_failed:`, markErr);
        captureException(markErr, undefined, {
          command_result_phase: 'ws_result_processing_failed_mark',
          commandId: result.commandId,
        });
      }
      return 'processing_failed';
    }

    resultSettled = true;

    if (finalized === 'stale') {
      await recordSupplementalCleanup();
      console.warn(`[AgentWs] Ignoring stale or already-processed command result ${result.commandId} for agent ${agentId}`);
      return 'handled';
    }
    if (finalized === 'queue_ack') {
      // The job records that the device took the backup, whoever queued it. In
      // its own transaction: the command's ack is settled, and a failure here
      // must not undo it — the helper's next progress frame repairs the job.
      try {
        await runWithAgentOrgDbAccess('agentWs.commandResult.backupAck', orgId, partnerId, () =>
          applyBackupCommandAck({
            command: { deviceId: resolvedDeviceId!, payload: finalizedCommand.payload },
            queued: isBackupQueuedAck(tryParseBackupResultPayload(normalizedResult.result, stdout)),
          }));
      } catch (err) {
        console.error(`[AgentWs] Failed to record the backup acknowledgement of command ${result.commandId}:`, err);
        captureException(err instanceof Error ? err : new Error(String(err)));
      }
      return 'handled';
    }

    // #12502: the finalize transaction (and any lock its handler took) has
    // committed. Awaited, so the agent is acknowledged only after the queue
    // work returned; it never throws and records its own failure.
    if (afterCommit) await afterCommit.run();

    // #4757 W06: terminalise the restore-point ledger only now -- the CAS won
    // and its transaction committed, so a losing duplicate frame never reaches
    // here. Before the validationError return: the command still went
    // terminal, so the observation is real. Skipped entirely when the agent
    // sent no restorePoint (every agent shipped to date). The ingest opens its
    // own system context and is non-throwing; the catch is the last line
    // keeping a ledger problem out of an already-recorded command result.
    if (result.restorePoint !== undefined) {
      try {
        await ingestRestorePointOutcome(result.restorePoint, {
          orgId, deviceId: resolvedDeviceId!, deviceCommandId: result.commandId,
        });
      } catch (err) {
        console.error(`[AgentWs] restore-point ledger ingest failed for ${result.commandId}; result unaffected:`, err);
        captureException(err, undefined, { restore_point_ingest: 'call_site' });
      }
    }

    // Derived from the authoritative command state, so it runs only AFTER that
    // state committed. It opens its own system context (automation ledger).
    // Never for a `policy_window` deployment: no automation creates one.
    if (!policyWindowRowOf(installRow)) await applyCommandAutomationTerminal({
      commandId: result.commandId,
      result: normalizedResult,
      output: stdout ?? null,
      error: normalizedResult.error ?? normalizedResult.stderr ?? null,
      completedAt: terminalCompletedAt,
    });

    // Finding #8: emit the append-only audit event for a WS-ingested command
    // result, matching the REST path (routes/agents/commands.ts). Emitted
    // EXACTLY ONCE and ONLY once the terminal transition AND its persistence
    // committed (#3530) — a duplicate/late result no-ops the CAS and returns
    // above, and a persistence failure returns before this, never audited.
    // Emitted before the validationError return because a validation-rejected
    // result still transitioned the row to 'failed'.
    writeAuditEvent(WS_AUDIT_REQUEST, {
      orgId: orgId ?? null,
      actorType: 'agent',
      actorId: agentId,
      action: 'agent.command.result.submit',
      resourceType: 'device_command',
      resourceId: result.commandId,
      details: {
        commandType: command.type,
        status: normalizedResult.status,
        exitCode: normalizedResult.exitCode ?? null,
      },
      result: normalizedResult.status === 'completed' ? 'success' : 'failure',
    });

    if (validationError) {
      console.warn(`[AgentWs] ${validationError} — command ${result.commandId} rejected for agent ${agentId}`);
      return 'handled';
    }

    console.log(`Command ${result.commandId} ${normalizedResult.status} for agent ${agentId}`);

    // Best-effort after commit: the DR worker's reconcile also runs on its own
    // schedule, so a failed enqueue only delays it.
    if (drExecutionId) {
      try {
        const { enqueueDrExecutionReconcile } = await import('../jobs/drExecutionWorker');
        // No ambient context here since #3021; runOutsideDbContext kept so the
        // instrumented-queue tripwire stays satisfied if one is reintroduced.
        await runOutsideDbContext(() => enqueueDrExecutionReconcile(drExecutionId));
      } catch (err) {
        console.error(`[AgentWs] Failed to enqueue DR reconciliation for ${result.commandId}:`, err);
        captureException(err);
      }
    }

    // Topology ingestion stays OUTSIDE the transaction and best-effort (#3530
    // classification): both sinks deliberately open their own bounded system
    // transaction (runOutsideDbContext + withSystemDbAccessContext), so they
    // cannot share the CAS's transaction, and they are observational telemetry
    // re-collected on the next diagnostic / poll cycle.
    if (command.type === 'network_diagnostic') {
      try {
        // No org wrap: the topology result path establishes its own bounded
        // system context, and the producer identity comes from this connection.
        const { ingestTopologyDiagnosticCommandResult } = await import('../services/topology/diagnosticResults');
        await ingestTopologyDiagnosticCommandResult({
          commandType: command.type,
          deviceId: resolvedDeviceId!,
          agentId,
          commandId: result.commandId,
          result: normalizedResult.result,
        });
      } catch (err) {
        console.error(`[AgentWs] Failed to persist topology diagnostic result ${result.commandId}:`, err);
        captureException(err);
      }
    }

    if (command.type === 'topology_interface_poll') {
      try {
        // Own bounded system context; scope/authority come from the stored
        // command and the registered telemetry authority, never this reply.
        const { ingestTopologyInterfacePollResult } = await import('../services/topology/snmpInterfaceMetrics');
        await ingestTopologyInterfacePollResult({
          commandType: command.type,
          commandId: result.commandId,
          deviceId: resolvedDeviceId!,
          status: normalizedResult.status,
          result: normalizedResult.result,
          stdout: normalizedResult.stdout,
        });
      } catch (err) {
        console.error(`[AgentWs] Failed to persist topology interface poll result ${result.commandId}:`, err);
        captureException(err);
      }
    }
    return 'handled';
  } catch (error) {
    console.error(`[AgentWs] Failed to process command result for ${agentId}:`, error);
    captureException(error);
    // After the result was recorded, a failing follow-up (automation ledger,
    // audit) must not tell the agent the result was lost.
    return resultSettled ? 'handled' : 'processing_failed';
  }
}

/**
 * Create WebSocket handlers for a given agentId with a pre-validated context.
 * Authentication is done BEFORE the WebSocket upgrade in the HTTP middleware,
 * so onOpen no longer needs to validate the token.
 */
function buildAgentWsHandlers(
  agentId: string,
  preValidatedAgent: AgentDbContext,
  socket: AgentPresenceIdentity,
  agentSessionId: string | null,
) {
  const agentDb = preValidatedAgent;

  /**
   * `label` is REQUIRED, and deliberately so. Every context on this socket
   * funnels through this one closure, so in a minified production build all of
   * them collapse to an anonymous arrow inside `onMessage` — the #1105
   * held-connection warning could not name which agent message was responsible.
   * That is how BREEZE-A became ~7k events that could not be triaged. A
   * required parameter means a handler added later cannot silently rejoin that
   * pile: it will not compile without a label.
   *
   * Keep labels stable and low-cardinality (a handler name, never an id or
   * sessionId) — they become a Sentry tag and part of the grouping message.
   */
  const runWithAgentDbAccess = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    return runWithAgentOrgDbAccess(label, agentDb.orgId, agentDb.partnerId, fn);
  };

  // `heartbeat` frames for this socket. The socket library does not await
  // onMessage, so frames overlap; each write takes this device's row lock in
  // an org transaction, so at most one runs and at most the newest one waits.
  const heartbeatFrames = createLatestFrameRunner<{
    message: z.infer<typeof heartbeatMessageSchema>;
    ws: WSContext;
  }>(async ({ message: heartbeatMessage, ws }) => {
    // Finding #3 (defense-in-depth): the heartbeat's command-claim
    // path used to re-verify containment on the device row it
    // fetched. The claim is gone (#2407), but keep the sever so a
    // socket that outlived a containment change (decommission,
    // quarantine, token/tenant suspension) still drops on the next
    // heartbeat instead of staying online. An indeterminate
    // re-check (DB unavailable) proceeds: it is not a denial.
    if (
      agentDb.credentialTokenHash === undefined
      && (await isAgentLifecycleDenied(agentId, 'heartbeat'))
    ) {
      console.warn(
        `[AgentWs] Severing heartbeat socket for ${agentId}: device contained (decommissioned/quarantined/suspended).`
      );
      recordAgentWsCredentialClose('denied');
      disconnectAgent(agentId, 4001, AGENT_CREDENTIAL_DENIED_CLOSE_REASON);
      return;
    }

    // Daily new address-row budget: read before the org transaction and
    // charged after it (services/deviceIpHistory.ts).
    const ipHistoryNewRowsAllowed = (heartbeatMessage.ipHistoryUpdate?.changedIPs?.length ?? 0) > 0
      ? await checkIpHistoryNewRowBudget(agentDb.deviceId)
      : false;
    let ipHistoryInsertedRows = 0;

    // Update last seen timestamp
    await runWithAgentDbAccess('agentWs.heartbeat', async () => {
      await updateDeviceStatus(agentDb, 'online', { write: 'heartbeat' });
      if (heartbeatMessage.ipHistoryUpdate) {
        if (heartbeatMessage.ipHistoryUpdate.deviceId && heartbeatMessage.ipHistoryUpdate.deviceId !== agentDb.deviceId) {
          console.warn(`[AgentWs] rejecting mismatched ipHistoryUpdate.deviceId from ${agentId}: sent=${heartbeatMessage.ipHistoryUpdate.deviceId} expected=${agentDb.deviceId}`);
        } else {
          try {
            const ipResult = await processDeviceIPHistoryUpdate(
              agentDb.deviceId,
              agentDb.orgId,
              heartbeatMessage.ipHistoryUpdate,
              { newRowsAllowed: ipHistoryNewRowsAllowed },
            );
            ipHistoryInsertedRows = ipResult.insertedRows;
          } catch (err) {
            const errorCode = (err as Record<string, unknown>)?.code ?? 'UNKNOWN';
            console.error(`[AgentWs] failed to process ip history (device=${agentDb.deviceId}, org=${agentDb.orgId}, dbError=${errorCode}):`, err);
          }
        }
      }
    });

    await recordIpHistoryNewRows(agentDb.deviceId, ipHistoryInsertedRows);

    // Pending commands are deliberately NOT claimed here (#2407).
    // No shipped agent sends WS heartbeats (the agent heartbeats
    // over HTTP), and the agent's readPump skips ID-less frames —
    // heartbeat_ack included — so any commands embedded here would
    // be silently dropped while their rows sat falsely marked
    // 'sent'. `commands` stays in the ack, always empty, for
    // wire-shape stability with the REST heartbeat response.

    // Match the REST heartbeat: ship the active deployment trust
    // keyset on every ack so WS-connected agents (re-)pin the same
    // way REST-polling agents do. runOutsideDbContext is required
    // because the WS handler runs inside a tenant-scoped DB
    // context; the inner withSystemDbAccessContext in
    // getActiveTrustKeyset would otherwise be short-circuited and
    // RLS would return zero rows. Wrapped in try/catch so a
    // transient trust-keyset failure never breaks the ack (#644).
    //
    // On failure we emit `manifestTrustKeys: []` to mirror the REST
    // heartbeat handler in routes/agents/heartbeat.ts. The agent
    // gates pin updates on `len(ManifestTrustKeys) > 0` (see
    // agent/internal/heartbeat/heartbeat.go:2174), so empty and
    // omission are equivalent on the wire — emitting `[]` keeps the
    // two heartbeat paths byte-for-byte consistent and avoids
    // wire-shape divergence between WS and REST.
    let manifestTrustKeys: unknown[] = [];
    try {
      manifestTrustKeys = await runOutsideDbContext(() =>
        getActiveTrustKeyset(),
      );
    } catch (err) {
      console.error(
        `[AgentWs] Failed to load manifest trust keyset for agentId=${agentId}:`,
        err,
      );
      captureException(err);
      manifestTrustKeys = [];
    }

    ws.send(JSON.stringify({
      type: 'heartbeat_ack',
      timestamp: Date.now(),
      commands: [],
      manifestTrustKeys,
    }));
  });

  // The delivery epoch this handler set owns, stamped when its socket is
  // installed. Zero until then, which never matches a live epoch.
  let socketEpoch = 0;

  // This socket's presence lease (wave 3.5b, #4084) and the device status that
  // goes with it (#13656 W2a): services/agentSocketPresence.ts.
  let openedWs: WSContext | null = null;
  // Set first thing by onClose, onError and a superseded close: from then on
  // this socket is never installed and starts no online write.
  let socketClosed = false;
  let opening: OpeningAgentSocket | null = null;
  // #14621: absent while the switch is off for this organization, so nothing below reaches Redis.
  const sessionMarkers = agentSessionId !== null && commandReconcileEnabledForOrg(agentDb.orgId)
    ? trackAgentSessionConnection(agentId, agentSessionId, socket)
    : null;
  const isLiveSocket = (): boolean =>
    !socketClosed && openedWs !== null && activeConnections.get(agentId)?.ws === openedWs;
  // #14621: also absent while the switch is off, so the welcome offers nothing and a hello is ignored.
  const reconcile = commandReconcileEnabledForOrg(agentDb.orgId)
    ? new AgentReconcile({
        agentId,
        deviceId: agentDb.deviceId,
        orgId: agentDb.orgId,
        installIncarnation: agentDb.installIncarnation,
        connectionToken: socket.connectionToken,
        sessionId: agentSessionId,
        epoch: () => socket.epoch,
        isCurrent: () => {
          const conn = activeConnections.get(agentId);
          return isLiveSocket() && conn !== undefined && !conn.superseded && isSocketOpen(conn);
        },
        send: (frame) => openedWs!.send(frame),
      })
    : null;
  const closeSuperseded = (ws: WSContext): void => {
    socketClosed = true;
    const conn = activeConnections.get(agentId);
    if (conn?.ws === ws) {
      conn.superseded = true;
      endRemoteSessionsOnAgentMove(agentId);
    }
    console.warn(`[AgentWs] Agent ${agentId}: a newer connection holds the agent; closing this one`);
    recordAgentWsCredentialClose('superseded');
    try {
      ws.close(AGENT_LEASE_SUPERSEDED_CLOSE_CODE, AGENT_LEASE_SUPERSEDED_CLOSE_REASON);
    } catch {
      // Already torn down.
    }
  };
  const presence = createAgentSocketPresence(agentId, INSTANCE_ID, socket, {
    isLive: isLiveSocket,
    closeSuperseded: () => closeSuperseded(openedWs!),
    // #6607: this MUST NOT be allowed to reject. At open it is the first DB
    // call, and the WS adapter drops the promise onOpen returns: an unguarded
    // rejection (observed: a `DbAccessContextPrologueTimeoutError` during a
    // 21-second Postgres stall) escaped as a process-level unhandled rejection
    // AND skipped every side effect after it: no device.online event, no
    // welcome frame, no ping loop, on a socket that was nonetheless open and
    // serving messages. Count, log, report and continue: the next pong's
    // repair or the HTTP heartbeat marks the device online, and the stall is
    // the DB's problem, not the agent's, so the socket stays up.
    writeOnline: async (write, beforeSend) => {
      const label = write === 'open' ? 'agentWs.onOpen.markOnline' : 'agentWs.presence.repairOnline';
      try {
        return await runWithAgentDbAccess(label, () => updateDeviceStatus(agentDb, 'online', { write, beforeSend }));
      } catch (err) {
        recordAgentWsOnlineWriteFailure(write);
        console.error(`[AgentWs] ${label} failed for agent ${agentId}; the next pong or heartbeat will correct status:`, err);
        captureException(err instanceof Error ? err : new Error(String(err)));
        return false;
      }
    },
    // W08: in enforce mode, admission may leave the offline flip to the
    // offline detector — lastSeenAt still ages out within 5 min — instead
    // of two pool permits per socket at the moment hundreds drop at once:
    // always at level 1+, and past a small in-flight cap at level 0, so a
    // planned drain's own writes cannot escalate the level (#9520). The lease
    // is released either way, so command routing treats the agent as gone.
    // #14262: a drained socket's agent redials within its hint; writing it
    // offline would flap every device of a rolling deploy and fire their
    // device.offline effects. A restart without a drain does not either.
    admitOfflineWrite: (kind) => (openedWs !== null && drainedSockets.has(openedWs)
      ? null
      : (agentDb ? beginOfflineTransition(kind) : null)),
    readStatus: async (kind) => {
      const [current] = await runWithAgentDbAccess(`agentWs.${kind === 'close' ? 'onClose' : 'onError'}.markOffline`, () =>
        withDbTransaction(() => db
          .select({ status: devices.status, version: deviceRowVersion() })
          .from(devices)
          .where(eq(devices.agentId, agentId))
          .limit(1)));
      return current;
    },
    // No publishEvent('device.offline') here: when the row actually flips,
    // transitionDeviceOffline persists an 'offline-event' effect whose worker
    // publishes it (offlineTransitionEffects.ts). Publishing here too fired
    // webhooks/automations twice (#6566).
    transitionOffline: (observedVersion) => transitionDeviceOffline(agentId, ['online'], { observedVersion }),
    // #6836: a rejection here would surface as an unhandled one. A failed read
    // writes nothing (#13656 W2a): without the row's version an offline write
    // cannot tell whether the agent has already reconnected.
    reportCloseFailure: (kind, step, err) => {
      console.error(`[AgentWs] ${step === 'read' ? 'Failed to read status' : 'Failed to write offline'} for agent ${agentId} on ${kind}; the offline detector will correct it:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    },
  });

  // Credential lease (#5474, #8838). `credentialValidUntil` is the end of the
  // current confirmed lease; `credentialConfirmedAt` is when the DB last
  // confirmed this socket's generation, and anchors the indeterminate grace
  // window. The upgrade's validateAgentToken is the first confirmation, so an
  // indeterminate onOpen re-check falls into the same bounded grace as any
  // later frame. A context without that timestamp has no confirmation to
  // extend (null): its first check must succeed outright. The grace window
  // extends a confirmed authorization, it never stands in for one.
  // validUntil stays 0 so onOpen still re-checks the validate→upgrade race.
  let credentialValidUntil = 0;
  let credentialConfirmedAt: number | null = agentDb.credentialValidatedAt ?? null;
  // At most one re-check query per socket. A query that outlives its bounded
  // wait is usually queued for a pooled connection; later frames must not
  // stack another one behind it, or a pool stall amplifies itself.
  let credentialQueryInFlight = false;
  // The bounded wait on that query, null once it has resolved (on the query's
  // answer or on AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS).
  let credentialBoundedWait: Promise<AgentDeviceAuthorization> | null = null;
  // Earliest time to retry after an indeterminate answer.
  let credentialRetryNotBefore = 0;
  // Terminal for this socket once set: every later frame closes with the same
  // code and reason and never re-queries.
  let credentialCloseReason: string | null = null;
  let credentialCloseCode = AGENT_CREDENTIAL_DENIED_CLOSE_CODE;

  const failCredential = (
    ws: WSContext,
    reason: string,
    metricReason?: 'denied' | 'unverified_grace_expired',
  ): void => {
    if (credentialCloseReason === null) {
      credentialCloseReason = reason;
      credentialCloseCode = AGENT_CREDENTIAL_DENIED_CLOSE_CODE;
      if (metricReason) recordAgentWsCredentialClose(metricReason);
    }
    // Close this exact socket. An old orphan must never be able to make the
    // agentId registry close a newer, valid connection.
    const active = activeConnections.get(agentId);
    if (active?.ws === ws) active.credentialRevoked = true;
    ws.close(credentialCloseCode, credentialCloseReason);
  };

  // #8318 §6.4 (F5): the row no longer matches this socket's cached identity.
  // Not a credential failure: no `credentialRevoked`, its own close label, and
  // 4040 so the agent reconnects at once instead of backing off as abnormal.
  // Latched like a denial, so every later frame on this socket closes the same way.
  const closeForIdentityChange = (ws: WSContext): void => {
    if (credentialCloseReason === null) {
      credentialCloseReason = AGENT_IDENTITY_CHANGED_CLOSE_REASON;
      credentialCloseCode = AGENT_IDENTITY_CHANGED_CLOSE_CODE;
      recordAgentWsCredentialClose('identity_changed');
    }
    ws.close(credentialCloseCode, credentialCloseReason);
  };

  const startCredentialRecheck = (ws: WSContext): void => {
    credentialQueryInFlight = true;
    // #8318 §6.4 (F5): the re-check also compares the row's identity (id,
    // org, site, partner) with what this socket cached at its handshake.
    // #8840: agent lane with NO tenant, so a tenant at its (PR-B) ceiling can
    // never time out its own sockets' re-checks into unverified_grace_expired
    // closes, nor delay DB-fallback revocation for that tenant.
    const query = runWithPoolLane(
      'agent',
      () => isAgentDeviceStillAuthorized(agentId, agentDb.credentialTokenHash, agentDb),
      { tenantKey: null },
    )
      .catch((): AgentDeviceAuthorization => 'unknown')
      .then((decision) => {
        credentialQueryInFlight = false;
        if (decision === 'authorized') {
          const confirmedAt = Date.now();
          credentialConfirmedAt = confirmedAt;
          credentialValidUntil = confirmedAt + AGENT_CREDENTIAL_RECHECK_TTL_MS;
        } else if (decision === 'unknown') {
          credentialRetryNotBefore = Date.now() + AGENT_CREDENTIAL_RECHECK_UNKNOWN_RETRY_MS;
        } else if (credentialCloseReason === null) {
          // Also applies an answer that arrives after its bounded wait expired:
          // a late definitive denial (or identity change) still closes the
          // socket. The latch is set before ws.close, so a throwing close
          // cannot reopen the socket.
          try {
            if (decision === 'identity_changed') closeForIdentityChange(ws);
            else failCredential(ws, AGENT_CREDENTIAL_DENIED_CLOSE_REASON, 'denied');
          } catch (err) {
            console.error(`[AgentWs] credential ${decision} close failed for ${agentId}:`, err);
          }
        }
        return decision;
      });
    credentialBoundedWait = new Promise<AgentDeviceAuthorization>((resolve) => {
      const timeout = setTimeout(() => resolve('unknown'), AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS);
      // Never leave the wait pending: frames await it.
      void query.then(resolve, () => resolve('unknown')).finally(() => clearTimeout(timeout));
    }).then((decision) => {
      // One sample per re-check: what the socket saw within its bounded wait.
      recordAgentWsCredentialRecheck(decision);
      return decision;
    }).finally(() => {
      credentialBoundedWait = null;
    });
  };

  const reauthorizeCredentialGeneration = async (ws: WSContext): Promise<boolean> => {
    if (agentDb.credentialTokenHash === undefined) return true;
    if (credentialCloseReason !== null) {
      ws.close(credentialCloseCode, credentialCloseReason);
      return false;
    }
    // Redis revocation fast path. The close itself is counted where the
    // revocation was applied (disconnectAgentCredentialGeneration).
    const active = activeConnections.get(agentId);
    if (active?.ws === ws && active.credentialRevoked) {
      failCredential(ws, 'Agent credentials revoked');
      return false;
    }
    if (Date.now() < credentialValidUntil) return true;

    if (!credentialQueryInFlight && Date.now() >= credentialRetryNotBefore) startCredentialRecheck(ws);
    // A query that already outlived its bounded wait is still pending, or the
    // last answer was indeterminate and the retry backoff has not elapsed:
    // this frame is indeterminate too, without waiting or re-querying.
    const decision: AgentDeviceAuthorization = credentialBoundedWait
      ? await credentialBoundedWait
      : 'unknown';
    // A denial or identity change (applied by the query itself) or a
    // concurrent revocation.
    if (credentialCloseReason !== null) return false;
    if (decision === 'authorized') return true;
    if (decision === 'denied' || decision === 'identity_changed') return false;

    // Indeterminate: keep the last confirmed authorization for a bounded
    // window and retry on a later frame. A DB outage must not, by itself,
    // sever healthy sockets fleet-wide (#8838).
    const sinceConfirmedMs = credentialConfirmedAt === null ? null : Date.now() - credentialConfirmedAt;
    if (sinceConfirmedMs !== null && sinceConfirmedMs <= AGENT_CREDENTIAL_RECHECK_GRACE_MS) return true;
    console.warn(
      sinceConfirmedMs === null
        ? `[AgentWs] Closing agent ${agentId}: credential authorization could not be verified and was never confirmed on this socket`
        : `[AgentWs] Closing agent ${agentId}: credential authorization could not be verified for ${sinceConfirmedMs}ms (grace ${AGENT_CREDENTIAL_RECHECK_GRACE_MS}ms)`,
    );
    failCredential(ws, AGENT_CREDENTIAL_UNVERIFIED_CLOSE_REASON, 'unverified_grace_expired');
    return false;
  };

  return {
    onOpen: async (_event: unknown, ws: WSContext) => {
      if (agentDb.credentialTokenHash !== undefined) {
        opening = {
          agentId,
          ws,
          credentialTokenHash: agentDb.credentialTokenHash,
          identity: { deviceId: agentDb.deviceId, orgId: agentDb.orgId, siteId: agentDb.siteId, partnerId: agentDb.partnerId },
          end: (decision) => {
            if (decision === 'identity_changed') closeForIdentityChange(ws);
            else failCredential(ws, AGENT_CREDENTIAL_DENIED_CLOSE_REASON, 'denied');
          },
        };
        openingSockets.add(opening);
      }
      // Healthy Redis closes revoked sockets immediately across API instances.
      // If subscription setup is unavailable, the DB lease below still bounds
      // stale authority to TTL + query timeout (32 seconds) while the DB
      // answers, and to AGENT_CREDENTIAL_RECHECK_GRACE_MS (120 seconds) from
      // the last confirmed check while it cannot (#8838). For this first check
      // the last confirmation is the upgrade's validateAgentToken: a definitive
      // denial here (a reset that won the validate→upgrade race) still closes at
      // once; an indeterminate answer keeps the socket inside that grace.
      await initializeAgentCredentialSubscription();
      // Close the validate→upgrade race before presence, status or socket-map
      // side effects. A reset can commit after HTTP auth but before onOpen.
      if (!(await reauthorizeCredentialGeneration(ws))) return;

      const trustMode = partnerTrustMode();
      if (trustMode !== 'off') {
        await initializePartnerTrustSubscription();
      }
      // Trust mode off preserves the pre-gate connection path without trust DB reads.
      // Shadow/enforce keep the socket open but fail closed in the cached snapshot
      // whenever partner or trust resolution is missing or unavailable.
      let partnerId: string | null = null;
      let trustState: PartnerTrustState = 'trusted';
      if (trustMode !== 'off') {
        try {
          partnerId = await partnerIdForDevice(agentDb.deviceId);
          const trust = partnerId ? await loadTrustState(partnerId) : null;
          if (!trust) {
            trustState = 'restricted';
            console.warn(`[AgentWs] Partner trust unresolved for device ${agentDb.deviceId}; restricting connection`);
          } else {
            trustState = trust.trustState;
          }
        } catch {
          trustState = 'restricted';
          console.warn(`[AgentWs] Partner trust resolution failed for device ${agentDb.deviceId}; restricting connection`);
        }
      }

      // From here to the lease write nothing is awaited, so the socket the lease
      // names is always the one this process routes to (#13656 W2a).
      if (socketClosed) return;
      const previous = activeConnections.get(agentId);
      // Accepted before the socket already installed here, but slower to open:
      // it must not replace the newer one (whose lease it could not take).
      if (previous?.presence && previous.presence.identity.acceptedAt > socket.acceptedAt) {
        closeSuperseded(ws);
        return;
      }
      // Finding #4: enforce the one-socket-per-agent invariant. A second socket
      // for the same agentId would otherwise overwrite the map entry WITHOUT
      // closing the previous socket, leaving an orphaned-but-authorized socket
      // whose onMessage handler + captured authorization keep working while
      // revocation/disconnect (which only act on the mapped socket) miss it.
      // Close the previous socket before replacing it so `activeConnections`
      // stays authoritative and disconnectAgent can never miss a live socket.
      if (previous && previous.ws !== ws) {
        try {
          previous.ws.close(4002, 'Superseded by newer connection');
        } catch {
          // Best-effort: the orphan may already be torn down.
        }
      }

      // Clean up any existing ping state from a previous connection
      const existingPingState = agentPingStates.get(agentId);
      if (existingPingState) {
        clearInterval(existingPingState.pingInterval);
        agentPingStates.delete(agentId);
      }

      // Store connection and stamp this socket's delivery epoch.
      if (opening) openingSockets.delete(opening);
      activeConnections.set(agentId, {
        ws,
        partnerId,
        trustState,
        credentialTokenHash: agentDb.credentialTokenHash,
        credentialRevoked: false,
        parked: agentDb.parked === true,
        connectionToken: socket.connectionToken,
        presence,
        identity: { deviceId: agentDb.deviceId, orgId: agentDb.orgId, siteId: agentDb.siteId, partnerId: agentDb.partnerId },
        agentSessionId,
        reconcileOffered: reconcile !== null,
      });
      socketEpoch = installAgentSocketEpoch(agentId);
      openedWs = ws;
      sessionMarkers?.opened();
      const markedOnline = presence.open(previous?.presence);
      // Tunnels survive a socket reconnect; a later drop starts a new grace.
      noteTunnelAgentReconnected(agentId);
      // The same for every other session, with slots configured (#13656 W3b).
      // Until this socket's online write settles (bounded), the periodic check
      // of a viewer socket leaves the device row's offline to the grace (#14399 item 1).
      const returned = agentReconnectedHere(agentId);
      void markedOnline.then(
        () => agentOnlineWriteSettled(agentId, returned),
        () => agentOnlineWriteSettled(agentId, returned),
      );
      console.log(`Agent ${agentId} connected via WebSocket. Active connections: ${activeConnections.size}`);

      // Update device status under tenant DB context. Pending commands are
      // deliberately NOT claimed here (#2407): no agent version has ever
      // parsed `pendingCommands` out of the welcome frame
      // (handleConnectedMessage negotiates capabilities only), so claiming
      // them marked rows 'sent' that were never delivered or executed —
      // they sat falsely 'sent' until the stale-command reaper flipped them
      // to 'failed' with a misleading agent-timeout error. Queued commands
      // stay 'pending' and reach the agent through the working paths: the
      // HTTP heartbeat claim (the agent heartbeats immediately on startup)
      // and executeCommand's direct per-command push while the socket is
      // live.
      await markedOnline;
      // Closed or replaced meanwhile: nothing below is true of this socket.
      if (!isLiveSocket()) return;

      // Publish device.online event for real-time UI updates
      if (agentDb) {
        try {
          const [deviceInfo] = await runWithAgentDbAccess('agentWs.onOpen.loadDevice', async () =>
            db.select({
              id: devices.id,
              siteId: devices.siteId,
              hostname: devices.hostname,
              agentVersion: devices.agentVersion,
              isEphemeral: devices.isEphemeral,
              // #11013: read on this row so a connect with no missed backup,
              // nearly all of them, pays no extra query (partial index).
              hasBackupCatchUp: deviceHasBackupCatchUp(),
              // #14621: read here for the same reason. Before the welcome, so before any hello.
              ...(reconcile ? { hasOpenSentCommands: deviceHasOpenSentCommands() } : {}),
            })
              .from(devices)
              .where(eq(devices.agentId, agentId))
              .limit(1)
          );
          if (deviceInfo?.hasOpenSentCommands) reconcile?.noteOpenCommands();
          // #11013: run the backups this device missed while it was off. Not
          // awaited, as the check-schedules sweep retries a failure, and outside
          // the agent's context because the enqueue opens system contexts.
          if (deviceInfo?.hasBackupCatchUp) {
            void dispatchBackupCatchUpJobs(deviceInfo.id).catch((err) => {
              console.error(`[AgentWs] Failed to dispatch backup catch-ups for device ${deviceInfo.id}:`, err);
              captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
                backup_dispatch_issue: 'catch-up-connect-failed',
              });
            });
          }
          if (deviceInfo) {
            publishEvent('device.online', agentDb.orgId, {
              deviceId: deviceInfo.id,
              hostname: deviceInfo.hostname,
              agentVersion: deviceInfo.agentVersion,
              status: 'online',
            }, 'agent-ws', { siteId: deviceInfo.siteId }).catch(err => {
              console.error('[AgentWs] Failed to publish device.online:', err);
              captureException(err);
            });
          }

          // Quick Support: this socket coming up is the only signal that the
          // ephemeral agent actually installed and reached us, so it is what
          // moves the claimed session to 'ready' for the tech waiting on it.
          //
          // The isEphemeral guard is load-bearing for throughput, not just
          // tidiness: onOpen runs on EVERY agent reconnect across a 10k-device
          // fleet, and a normal device must pay zero extra queries here. The
          // flag is already on the row we just loaded, so the guard costs
          // nothing. The agent's context org IS the hidden Quick Support org
          // that owns the support_sessions row, so org RLS passes.
          if (deviceInfo?.isEphemeral) {
            // Own try/catch: sharing the enclosing one would file this under
            // "failed to query device for online event" and misdirect whoever
            // debugs a session stuck at 'claimed'. Failure is not fatal — the
            // reaper expires claimed-limbo sessions after 20 minutes — so log
            // and let the connection proceed.
            try {
              await runWithAgentDbAccess('agentWs.onOpen.supportSessionReady', async () =>
                db.update(supportSessions)
                  .set({ status: 'ready' })
                  .where(and(
                    eq(supportSessions.deviceId, deviceInfo.id),
                    eq(supportSessions.status, 'claimed'),
                  ))
              );
            } catch (err) {
              console.error('[AgentWs] Failed to mark quick support session ready:', err);
              captureException(err instanceof Error ? err : new Error(String(err)));
            }
          }
        } catch (err) {
          console.error('[AgentWs] Failed to query device for online event:', err);
          captureException(err instanceof Error ? err : new Error(String(err)));
        }
      }

      // Send welcome message (capabilities negotiation only — see the
      // pending-commands note above).
      ws.send(JSON.stringify({
        type: 'connected',
        agentId,
        timestamp: Date.now(),
        capabilities: [...AGENT_WS_CAPABILITIES, ...(reconcile ? [COMMAND_RECONCILE_CAPABILITY] : [])],
      }));

      // Asked again after the reads above. No ping loop either: its interval
      // would act on the newer socket's ping state, whose pongs renew the lease
      // (#13656 W2a).
      if (!isLiveSocket()) return;

      // Start server-side ping/pong for stale connection detection
      const now = Date.now();
      const pingInterval = setInterval(() => {
        const state = agentPingStates.get(agentId);
        if (!state) {
          clearInterval(pingInterval);
          return;
        }
        const elapsed = Date.now() - state.lastPongAt;
        if (elapsed > AGENT_PING_INTERVAL_MS + AGENT_PONG_TIMEOUT_MS) {
          console.warn(`Agent ${agentId} pong timeout (${elapsed}ms), closing`);
          clearInterval(pingInterval);
          agentPingStates.delete(agentId);
          ws.close(4008, 'Pong timeout');
          // An agent that moved off a half-open socket is noticed here first:
          // the close above waits for an answer that will not come.
          if (activeConnections.get(agentId)?.ws === ws) agentSocketEnded(agentId);
          return;
        }
        try {
          ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
        } catch (err) {
          console.warn(`[AgentWs] Ping send failed for agent ${agentId}, cleaning up`, err);
          clearInterval(pingInterval);
          agentPingStates.delete(agentId);
        }
      }, AGENT_PING_INTERVAL_MS);
      agentPingStates.set(agentId, { pingInterval, lastPongAt: now, ws });
    },

    onMessage: async (event: MessageEvent, ws: WSContext) => {
      try {
        // Per-socket message-rate budget: cheaper than any other check on
        // this path (in-memory, synchronous), so it runs before even the
        // reauthorization check below — a flooding socket should be shed
        // before it costs a single allocation or DB round trip, not after.
        //
        // command_result/update_status carry TERMINAL STATUS (#3001: a
        // silently dropped command_result reads as a job vanishing, reaped as
        // "stalled" 15 minutes later with zero trace). A cheap, bounded-prefix
        // sniff of the raw frame — NOT a full JSON.parse, which stays exactly
        // as expensive as before and still only runs once, below — routes
        // each type to its OWN lane instead of sharing the general one:
        // command_result gets real headroom for a reconnect-burst of queued
        // results, while update_status — the frame type that serializes most on
        // the devices row — stays capped at or below the general
        // lane's own ceiling, never wider (see agentWsMessageBudget.ts).
        const rawFrameText = typeof event.data === 'string' ? event.data : null;
        const terminalMessageType = rawFrameText ? sniffTerminalMessageType(rawFrameText) : null;
        const budgetKind = terminalMessageType ?? 'general';
        // The data of a tunnel the agent owns has a lane of its own as well.
        const tunnelFrame = readTunnelFrame(event.data);
        const budgetVerdict = tunnelFrame
          ? checkAgentWsTunnelBudget(ws, agentId, tunnelFrame, isTunnelOwnedByAgent(tunnelFrame.tunnelId, agentId))
          : checkAgentWsMessageBudget(ws, agentId, Date.now(), budgetKind);
        if (budgetVerdict === 'late') return;
        if (budgetVerdict === 'close') {
          if (terminalMessageType) {
            // Sustained abuse dressed up as terminal-status frames is still
            // sustained abuse — closes exactly like the general lane — but the
            // loss of whatever terminal status was in flight gets the same
            // error-level trace a dropped one does, for the same #3001 reason.
            const commandId = sniffCommandId(rawFrameText!);
            console.error(
              `[AgentWs] Closing connection for agent ${agentId} after sustained abuse on the ` +
              `${terminalMessageType} lane; last frame's commandId=${commandId ?? 'unknown'}`,
            );
          }
          ws.close(1008, 'Message rate budget exceeded');
          return;
        }
        if (budgetVerdict === 'drop') {
          if (terminalMessageType) {
            // A dropped terminal-state frame must never be silent — log at
            // error with everything needed to find the job, matching
            // buildAgentMessageRejection's posture for the validation-
            // rejection path below, and tell the agent so it can log the loss
            // locally instead of assuming delivery.
            const commandId = sniffCommandId(rawFrameText!);
            console.error(
              `[AgentWs] DROPPED ${terminalMessageType} from agent ${agentId} by the message-rate ` +
              `budget — the job will have no terminal status and will be failed by a reaper. ` +
              `commandId=${commandId ?? 'unknown'}`,
            );
            ws.send(JSON.stringify({
              type: 'error',
              code: 'MESSAGE_RATE_BUDGET_EXCEEDED',
              message: 'Message dropped by rate budget',
              messageType: terminalMessageType,
              ...(commandId !== undefined ? { commandId } : {}),
            }));
          }
          return;
        }

        const authenticatedAgent = agentDb;

        // This is deliberately the first frame operation: stale oversized or
        // malformed input must not allocate/convert/parse, log, or reach a sink.
        if (!(await reauthorizeCredentialGeneration(ws))) return;
        if (budgetVerdict === 'end') {
          if (tunnelFrame) await endTunnelOverBudget(tunnelFrame.tunnelId, agentDb.deviceId);
          return;
        }

        // Binary fast-path for desktop frames: [0x02][36-byte sessionId][JPEG data]
        if (event.data instanceof ArrayBuffer || Buffer.isBuffer(event.data)) {
          const buf = Buffer.isBuffer(event.data) ? event.data : Buffer.from(event.data);
          // Size limit: 5MB max for binary frames
          if (buf.length > 5_000_000) {
            console.warn(`[AgentWs] Dropping oversized binary frame from agent ${agentId}: ${buf.length} bytes`);
            return;
          }
          if (buf.length > 37 && buf[0] === 0x02) {
            const sessionId = buf.subarray(1, 37).toString('utf8');
            if (!isDesktopSessionOwnedByAgent(sessionId, agentId)) {
              return; // agent does not own this desktop session
            }
            const frameData = buf.subarray(37);
            handleDesktopFrame(sessionId, new Uint8Array(frameData));
            return;
          }
          // Tunnel data frames: [0x03][36-byte tunnelId][payload]
          if (buf.length > 37 && buf[0] === 0x03) {
            // Tighter size limit for tunnel data: 1MB
            if (buf.length > 1_000_000) {
              console.warn(`[AgentWs] Dropping oversized tunnel frame from agent ${agentId}: ${buf.length} bytes`);
              return;
            }
            const tunnelId = buf.subarray(1, 37).toString('utf8');
            if (!isTunnelOwnedByAgent(tunnelId, agentId)) {
              return;
            }
            handleTunnelDataFromAgent(tunnelId, new Uint8Array(buf.subarray(37)));
            return;
          }
        }

        const data = typeof event.data === 'string'
          ? event.data
          : event.data.toString();

        const message = JSON.parse(data);

        // Handle pong responses for server-initiated ping
        if (message.type === 'pong') {
          const state = agentPingStates.get(agentId);
          if (state) {
            state.lastPongAt = Date.now();
            if (isLiveSocket()) void presence.renew();
          }
          return;
        }

        // Agent heartbeats also prove the connection is alive
        if (message.type === 'heartbeat') {
          const state = agentPingStates.get(agentId);
          if (state) {
            state.lastPongAt = Date.now();
            if (isLiveSocket()) void presence.renew();
          }
        }

        // Handle terminal_output messages directly (high-frequency streaming
        // data that doesn't need full schema validation, but H5: validate the
        // shape before any field access).
        if (message?.type === 'terminal_output') {
          const parsed = terminalOutputFastPathSchema.safeParse(message);
          if (!parsed.success) {
            console.warn(`[AgentWs] Dropping malformed terminal_output from agent ${agentId}: ${parsed.error.issues[0]?.message}`);
            return;
          }
          if (!ownsCurrentAgentSocket(agentId, ws, socketEpoch)) {
            console.warn(`[AgentWs] Dropping terminal_output from superseded socket for agent ${agentId}`);
            return;
          }
          const { sessionId, data: termData, encoding } = parsed.data;
          const termSession = getActiveTerminalSession(sessionId);
          if (termSession && termSession.agentId !== agentId) {
            // The session IS tracked locally, and this process's own memory
            // already says it belongs to a DIFFERENT, specific agent — an
            // unambiguous same-process ownership conflict, not something a
            // restart or a just-closed socket could produce. No lookup
            // needed; count it exactly as before.
            console.warn(`[AgentWs] Dropping terminal_output for unowned session ${sessionId} from agent ${agentId}`);
            recordCrossTenantDrop(agentId, authenticatedAgent?.deviceId, 'terminal_output');
            return;
          }
          if (!termSession) {
            // A session missing from THIS process's in-memory map is not, on
            // its own, evidence of a cross-tenant probe: it's also exactly
            // what a just-closed session (the socket closed mid-output) or an
            // API replica restart (the map is process-local and starts empty)
            // looks like from here, and the agent's shell/PTY can still be
            // producing real output for either of those for a while after.
            // Resolve the session's actual owning device (short-lived local
            // cache, else one DB read — this branch is rare on the hot path;
            // ordinary owned output never reaches it) and only count this as
            // a probe when that device is provably NOT the sender's own.
            const ownerDeviceId = await resolveTerminalSessionOwnerDeviceId(
              sessionId,
              runWithAgentDbAccess,
            );
            const senderDeviceId = authenticatedAgent?.deviceId;
            if (ownerDeviceId && senderDeviceId && ownerDeviceId !== senderDeviceId) {
              console.warn(`[AgentWs] Dropping terminal_output for unowned session ${sessionId} from agent ${agentId} (belongs to a different device)`);
              recordCrossTenantDrop(agentId, senderDeviceId, 'terminal_output');
            } else {
              console.warn(`[AgentWs] Dropping terminal_output for session ${sessionId} not tracked locally from agent ${agentId} (own device — not counted toward auto-suspension)`);
            }
            return;
          }
          const decodedOutput = decodeTerminalOutput(termData, encoding);
          if (decodedOutput === null) {
            console.warn(`[AgentWs] Dropping terminal_output with invalid base64 from agent ${agentId} session ${sessionId}`);
            return;
          }
          handleTerminalOutput(
            sessionId,
            decodedOutput,
          );
          return;
        }

        // #14621: ignored without an error where reconcile is off for the organization.
        if (isReconcileFrame(message?.type)) {
          await reconcile?.onFrame(message);
          return;
        }

        // Revocation-lease renewal from the agent (fail-closed desktop session
        // revalidation). The agent renews every 25s over this socket; the API
        // runs the live authorization recheck and answers on the same socket.
        //
        // No `id` on this frame, so it must be handled BEFORE the id-less skip
        // further down. A superseded socket may not renew: the answer carries
        // authority to keep a live screen/input session running.
        if (message?.type === 'revocation_lease_renew') {
          const parsedRenew = revocationLeaseRenewSchema.safeParse(message);
          if (!parsedRenew.success) {
            console.warn(
              `[AgentWs] Dropping malformed revocation_lease_renew from agent ${agentId}: ` +
              `${parsedRenew.error.issues[0]?.message ?? 'invalid shape'}`
            );
            return;
          }
          if (!ownsCurrentAgentSocket(agentId, ws, socketEpoch)) {
            console.warn(`[AgentWs] Dropping revocation_lease_renew from superseded socket for agent ${agentId}`);
            return;
          }
          const { sessionId: leaseSessionId, syncNonce, renewAnchor } = parsedRenew.data;
          const nonceEcho = syncNonce ? { syncNonce } : {};
          // Bind the renew to the device this socket authenticated as: an agent
          // must never be able to renew (or learn about) another tenant's
          // session by guessing a session id.
          const leaseResult = await renewRevocationLease(leaseSessionId, {
            expectDeviceId: authenticatedAgent.deviceId,
          });
          if (leaseResult.status === 'renewed') {
            ws.send(JSON.stringify({
              type: 'revocation_lease',
              sessionId: leaseSessionId,
              expiresAt: leaseResult.expiresAt,
              hardDeadline: leaseResult.hardDeadline,
              // The same deadlines as time remaining at the decision (#11840).
              // A current agent measures these from the echoed renewAnchor
              // (else from receipt), so its own clock skew cannot cut the
              // lease short or stretch it; an older agent ignores them.
              expiresInMs: leaseResult.expiresInMs,
              hardDeadlineInMs: leaseResult.hardDeadlineInMs,
              ...(renewAnchor !== undefined ? { renewAnchor } : {}),
              renewEverySec: leaseResult.renewEverySec,
              graceSec: leaseResult.graceSec,
              // The agent's durable start fence resyncs from these.
              ...(leaseResult.startGeneration !== undefined
                ? { startGeneration: leaseResult.startGeneration }
                : {}),
              ...(leaseResult.terminationPhase !== undefined
                ? { terminationPhase: leaseResult.terminationPhase }
                : {}),
              ...nonceEcho,
            }));
          } else if (leaseResult.status === 'revoked' || leaseResult.status === 'forbidden') {
            // `forbidden` is reported as a revocation on purpose: from the
            // agent's point of view a session it may not renew is a session it
            // must stop streaming. It reveals nothing about the real session.
            ws.send(JSON.stringify({
              type: 'revocation_lease_revoked',
              sessionId: leaseSessionId,
              reason: leaseResult.status === 'revoked' ? leaseResult.reason : 'not_authorized',
              // `forbidden` never carries a generation: it must reveal nothing
              // about a session belonging to another device.
              ...(leaseResult.status === 'revoked' && leaseResult.terminalGeneration !== undefined
                ? { terminalGeneration: leaseResult.terminalGeneration }
                : {}),
              ...nonceEcho,
            }));
          } else {
            // Infrastructure blip: say nothing conclusive and let the agent ride
            // its grace window. Silence here is the whole point of the grace.
            ws.send(JSON.stringify({
              type: 'revocation_lease_unavailable',
              sessionId: leaseSessionId,
              ...nonceEcho,
            }));
          }
          return;
        }

        // #9182: a late local ICE candidate (or the end-of-gathering marker)
        // for a desktop session this agent hosts. Id-less, so handled before
        // the id-less skip. Fire-and-forget: no ack, and a frame that matches
        // no live session (superseded start, ended session, another device's
        // session, over cap) is a quiet no-op — the session keeps the
        // candidates in its answer, as before trickle existed.
        if (message?.type === 'desktop_ice_candidate') {
          const parsedIce = agentIceCandidateMessageSchema.safeParse(message);
          if (!parsedIce.success) {
            console.warn(
              `[AgentWs] Dropping malformed desktop_ice_candidate from agent ${agentId}: ` +
              `${parsedIce.error.issues[0]?.message ?? 'invalid shape'}`
            );
            return;
          }
          if (!ownsCurrentAgentSocket(agentId, ws, socketEpoch)) {
            console.warn(`[AgentWs] Dropping desktop_ice_candidate from superseded socket for agent ${agentId}`);
            return;
          }
          const ice = parsedIce.data;
          try {
            const recorded = await runWithAgentDbAccess('agentWs.desktop.iceCandidate', () =>
              appendAgentIceCandidate({
                // Bound to the device this socket authenticated as — never an
                // agent-supplied id.
                deviceId: authenticatedAgent.deviceId,
                sessionId: ice.sessionId,
                startGeneration: ice.startGeneration,
                seq: ice.seq,
                ...(ice.complete ? { complete: true as const } : { candidate: ice.candidate }),
              })
            );
            if (!recorded) {
              console.debug(
                `[AgentWs] desktop ICE entry matched no live session (superseded start, ended, or over cap): ` +
                `session=${ice.sessionId} generation=${ice.startGeneration} seq=${ice.seq} complete=${ice.complete === true}`
              );
            }
          } catch (error) {
            console.warn(
              `[AgentWs] Failed to record desktop_ice_candidate for session ${ice.sessionId} from agent ${agentId}:`,
              error,
            );
          }
          return;
        }

        // Handle update_status messages: agent is about to self-update
        if (message.type === 'update_status' && typeof message.targetVersion === 'string') {
          const targetVersion: string = message.targetVersion;
          // Coalesce repeats per agent (services/agentUpdateStatusCoalescer.ts):
          // a frame arriving while a write is in flight, or naming the same
          // target version just written, is absorbed without opening a
          // transaction against the devices row. The dedupe window is shorter
          // than the heartbeat-driven retry cadence, so every real update
          // attempt still reaches the attempt record below.
          if (agentDb && beginAgentUpdateStatusWrite(agentId, targetVersion)) {
            let written = false;
            try {
              // The catch is outside the context, so a failed write rolls this
              // transaction back rather than failing its commit (#11225).
              written = await runWithAgentDbAccess('agentWs.updateStatus', async () => {
                const now = new Date();
                // #4073 — every update_status precedes an update ATTEMPT (a
                // wedged update re-sends it on every heartbeat), so record the
                // episode on the device row: first attempt, last attempt,
                // count. The heartbeat clears it on convergence; an old open
                // record that is still retrying is a stuck update, visible
                // without depending on log shipping. A failed read must never
                // cost the status flip — it just starts a fresh episode.
                // Oversized targets (column is varchar(50)) are not recorded.
                let attempt: ReturnType<typeof nextAgentUpdateAttempt> | null = null;
                if (targetVersion.length > 0 && targetVersion.length <= 50) {
                  let prev: {
                    targetVersion: string | null;
                    startedAt: Date | null;
                    lastAttemptAt: Date | null;
                    attemptCount: number | null;
                  } | undefined;
                  try {
                    [prev] = await withDbTransaction(() => db
                      .select({
                        targetVersion: devices.updateAttemptTargetVersion,
                        startedAt: devices.updateAttemptStartedAt,
                        lastAttemptAt: devices.updateAttemptLastAt,
                        attemptCount: devices.updateAttemptCount,
                      })
                      .from(devices)
                      .where(eq(devices.agentId, agentId))
                      .limit(1));
                  } catch (readError) {
                    console.error(`[AgentWs] Failed to read update attempt record for ${agentId}:`, readError);
                  }
                  attempt = nextAgentUpdateAttempt(
                    prev ?? { targetVersion: null, startedAt: null, lastAttemptAt: null, attemptCount: null },
                    targetVersion,
                    now,
                  );
                } else {
                  console.warn(`[AgentWs] Not recording update attempt for ${agentId}: targetVersion length ${targetVersion.length} is outside 1..50`);
                }
                // Same terminal-status guard as updateDeviceStatus (#2230):
                // this write must not resurrect a decommissioned/quarantined
                // row to 'updating'. #8318 §6.4: bound to the socket's
                // authenticated id + agent_id through updateOwnDeviceRow.
                const flipped = await updateOwnDeviceRow(
                  db,
                  agentDb,
                  {
                    status: 'updating',
                    lastSeenAt: now,
                    updatedAt: now,
                    ...(attempt
                      ? {
                          updateAttemptTargetVersion: attempt.targetVersion,
                          updateAttemptStartedAt: attempt.startedAt,
                          updateAttemptLastAt: attempt.lastAttemptAt,
                          updateAttemptCount: attempt.attemptCount,
                        }
                      : {}),
                  },
                  {
                    where: notInArray(devices.status, [...TERMINAL_DEVICE_STATUSES]),
                    returning: { orgId: devices.orgId, previousStatus: previousDeviceStatus() },
                  },
                );
                if (flipped[0]) {
                  // Groups whose rule uses `status`, after this transaction commits.
                  requestStatusTransitionReevaluation({
                    deviceId: agentDb.deviceId,
                    orgId: flipped[0].orgId,
                    from: flipped[0].previousStatus,
                    to: 'updating',
                  });
                }
                // Only a write that matched the row counts: a terminal-status
                // row, or one a reattach / re-enroll handed to another
                // install after this socket authenticated, recorded nothing,
                // so the coalescer must not absorb the next frame as if it had.
                if (flipped.length > 0) {
                  console.log(`[AgentWs] Agent ${agentId} entering update to ${targetVersion}`);
                  return true;
                }
                console.warn(`[AgentWs] update_status from ${agentId} matched no device row (terminal status or the row changed hands); nothing recorded`);
                return false;
              });
            } catch (error) {
              console.error(`[AgentWs] Failed to set updating status for ${agentId}:`, error);
              captureException(error instanceof Error ? error : new Error(String(error)));
            } finally {
              finishAgentUpdateStatusWrite(agentId, targetVersion, written);
            }
          }
          return;
        }

        // Handle command_result for terminal/desktop commands (non-UUID IDs).
        // H5: validate the message shape with Zod BEFORE any field access. On
        // parse failure we drop + log without touching the DB or downstream.
        // An id over the limit is not read here: it falls through to the
        // schema below, which refuses it like any other malformed frame.
        if (message?.type === 'command_result' && typeof message.commandId === 'string' &&
            message.commandId.length <= MAX_AGENT_COMMAND_ID_LENGTH &&
            (message.commandId.startsWith('term-') || message.commandId.startsWith('desk-'))) {
          // Exact delivery-epoch proof: a stop/start result carries authority
          // to tear down a live session, so a superseded socket may not submit
          // one. (Applies to desk-stop results too — those finalize a desktop.)
          if (!ownsCurrentAgentSocket(agentId, ws, socketEpoch)) {
            console.warn(
              `[AgentWs] Dropping ${message.commandId.slice(0, 12)} result from superseded socket for agent ${agentId}`
            );
            return;
          }
          const isTerm = message.commandId.startsWith('term-');
          const fastPathParse = isTerm
            ? terminalCommandResultSchema.safeParse(message)
            : desktopCommandResultSchema.safeParse(message);
          if (!fastPathParse.success) {
            console.warn(
              `[AgentWs] Dropping malformed ${isTerm ? 'term-' : 'desk-'}command_result from agent ${agentId}: ` +
              `${fastPathParse.error.issues[0]?.message ?? 'invalid shape'}`
            );
            // A start result this server cannot read would otherwise leave
            // its session `connecting` until the viewer gives up. When the
            // command id still names the start, fail that start with a reason
            // (same ownership predicates as any other start result).
            if (!isTerm && message.commandId.startsWith('desk-start-')) {
              await failUnreadableDesktopStart(message.commandId, authenticatedAgent.deviceId, runWithAgentDbAccess);
              // A WebSocket-fallback relay waiting on this exact start tells
              // the viewer and closes; a no-op for a WebRTC start.
              const unreadableStart = parseDesktopStartCommandId(message.commandId);
              if (unreadableStart) {
                settleDesktopStreamStart(unreadableStart.sessionId, agentId, message.commandId, {
                  outcome: 'failed',
                  error: UNREADABLE_DESKTOP_START_MESSAGE,
                });
              }
            }
            return;
          }
          const fastMsg = fastPathParse.data;
          const fastCommandId = fastMsg.commandId;
          const fastStatus = fastMsg.status;
          // Narrow to a uniform record so downstream desk-* / term-* handlers
          // can read fields the schema already validated.
          const fastResult: Record<string, unknown> | undefined =
            fastMsg.result as Record<string, unknown> | undefined;
          const fastError = fastMsg.error;
          const answersStop = isTerm && noteAgentStopAnswer(agentId, fastCommandId, fastStatus, fastError);
          if (isTerm && fastStatus === 'failed' && !answersStop) {
            // The start command id embeds the terminal connection generation
            // that issued it, so the failure is resolved against that exact
            // lease rather than against whatever currently holds the session
            // id. A late failure from a superseded generation therefore cannot
            // close, notify, or unregister the generation that owns the
            // session now — the previous identifier-only lookup did exactly
            // that whenever a user reconnected while a start was in flight.
            const errorDetail = fastError ?? 'Unknown error';
            const outcome = await failTerminalStartForExactCommand(
              fastCommandId,
              agentId,
              errorDetail,
            );
            if (outcome === 'delivered') {
              console.warn(`[AgentWs] Terminal start failed for command ${fastCommandId}: ${errorDetail}`);
            } else if (outcome === 'foreign_agent') {
              // A live start claimed by an agent that never received it.
              recordCrossTenantDrop(agentId, authenticatedAgent?.deviceId, 'term_failed');
            } else {
              // Benign: a superseded generation, or a start issued before this
              // instance restarted. Ignored, but NOT counted as a probe — doing
              // so would let a rolling deploy auto-suspend healthy agents.
              console.warn(`[AgentWs] Ignoring terminal start failure for unknown command ${fastCommandId}`);
            }
          }
          // Handle WebRTC peer disconnect notifications from agent
          if (fastCommandId.startsWith('desk-disconnect-') &&
              fastStatus === 'completed' &&
              fastResult) {
            const expectedSessionId = extractDesktopSessionId(fastCommandId, 'desk-disconnect-');
            const resultSessionId = typeof fastResult.sessionId === 'string' && fastResult.sessionId.length <= MAX_DESKTOP_SESSION_ID_BYTES
              ? fastResult.sessionId
              : null;
            const sessionId =
              expectedSessionId && (!resultSessionId || resultSessionId === expectedSessionId)
                ? expectedSessionId
                : null;
            if (sessionId && fastResult.event === 'peer_disconnected') {
              // #5300: the no-video watchdog records the swallowed capture
              // error via Session.StopWithReason/LastStopReason and the agent
              // rides it here as `stopReason` (agentWs.desktop.peerDisconnected
              // path — heartbeat.sendDesktopDisconnectNotification). Every
              // other disconnect (peer-connection grace timeout, lifetime
              // policy, operator stop, darwin handoff) omits the field, so
              // this stays null for them, same as before this change.
              const stopReason = redactSecretsFromOutput(
                typeof fastResult.stopReason === 'string' ? fastResult.stopReason.slice(0, 1024) : ''
              ) || null;
              // #10542: a drop the viewer's own reconnect caused (the viewer
              // marked the reconnect via its ICE-server fetch, then closed the
              // old peer) waits DESKTOP_RECONNECT_GRACE_MS for the new offer
              // instead of ending the session and revoking the token under it.
              // A drop handled before the mark landed, every other drop, and
              // any failure to decide end it now (Finding #5).
              let peerDropHeld = false;
              try {
                peerDropHeld = await holdDesktopPeerDropForReconnect({
                  sessionId,
                  deviceId: authenticatedAgent.deviceId,
                  stopReason,
                  relayOwned: isDesktopSessionOwnedByAgent(sessionId, agentId),
                }) === 'held';
              } catch (err) {
                console.error(`[AgentWs] Reconnect-hold decision failed for session ${sessionId}; ending it now:`, err);
                captureException(err instanceof Error ? err : new Error(String(err)));
              }
              if (peerDropHeld) {
                console.log(`[AgentWs] Session ${sessionId} peer dropped during a viewer reconnect; holding its end for ${DESKTOP_RECONNECT_GRACE_MS} ms`);
              } else {
                try {
                  await runWithAgentDbAccess('agentWs.desktop.peerDisconnected', async () => {
                    // Through the terminal-intent contract. The
                    // endpoint is the source of this terminal fact — the agent
                    // has already stopped — so the phase is 'confirmed' at once.
                    const result = await commitDesktopTerminalIntent({
                      sessionId,
                      write: {
                        status: 'disconnected',
                        endedAt: new Date(),
                        // #11839: only the agent's no-video watchdog sets a
                        // stopReason on a peer drop (#5300); every other
                        // agent-side stop (operator, lifetime, lease, ICE
                        // failure) reports it empty today.
                        endReason: stopReason ? 'capture_failed' : 'peer_disconnected',
                        // Only fills errorMessage when it's still empty — never
                        // overwrites a startup-probe failure text (#5284/#5295)
                        // that a `desk-start` failure already stored there.
                        ...(stopReason
                          ? { errorMessage: sql`COALESCE(${remoteSessions.errorMessage}, ${stopReason})` }
                          : {}),
                      },
                      phase: 'confirmed',
                      where: [
                        eq(remoteSessions.deviceId, authenticatedAgent.deviceId),
                        eq(remoteSessions.status, 'active'),
                      ],
                    });
                    if (result.ok) {
                      // Kill the viewer token too: a peer drop (tab crash, network
                      // blip, agent restart) must not leave a still-valid token that
                      // can resurrect the session via /viewer/offer. Finding #5.
                      await revokeViewerSession(sessionId);
                      console.log(`[AgentWs] Session ${sessionId} marked disconnected (peer dropped)`);
                    }
                  });
                  // A WebSocket-fallback stream this agent stopped on its own
                  // (its lease lapsed or was revoked): end the local relay now
                  // so the viewer is told instead of left on a frozen frame.
                  if (isDesktopSessionOwnedByAgent(sessionId, agentId)) {
                    closeDesktopRelayForStop(sessionId);
                  }
                } catch (err) {
                  console.error(`[AgentWs] Failed to update session disconnect:`, err);
                }
              }
            }
          }

          // The session's clipboard transfer counters, sent once at teardown
          // as their own result (#1012). Audit-only: never touches the row.
          if (fastCommandId.startsWith('desk-clipsum-') &&
              fastStatus === 'completed' &&
              fastResult?.event === 'clipboard_summary' &&
              fastResult.clipboard) {
            const expectedSessionId = extractDesktopSessionId(fastCommandId, 'desk-clipsum-');
            if (expectedSessionId && fastResult.sessionId === expectedSessionId) {
              await recordDesktopClipboardSummary({
                sessionId: expectedSessionId,
                deviceId: authenticatedAgent.deviceId,
                clipboard: fastResult.clipboard as DesktopClipboardSummary,
              }).then((outcome) => {
                if (outcome === 'unknown_session') {
                  console.warn(`[AgentWs] Clipboard summary for session ${expectedSessionId} names no session on this device; not recorded`);
                }
              }).catch((err) => {
                // The audit row is lost: report it, not just to stdout.
                console.error('[AgentWs] Failed to record desktop clipboard summary:', err);
                captureException(err);
              });
            }
          }

          // #10190 W06: the person at the keyboard ended this session from the
          // on-screen indicator (policy allow_user_end_session). The agent
          // sends this just before its own stop; that stop's desk-disconnect
          // result stays the one terminal writer. This records why
          // (remote_sessions.end_reason + audit remote.session.ended_by_user).
          if (fastCommandId.startsWith('desk-userend-') &&
              fastStatus === 'completed' &&
              fastResult?.event === 'ended_by_user') {
            const expectedSessionId = extractDesktopSessionId(fastCommandId, 'desk-userend-');
            if (expectedSessionId && fastResult.sessionId === expectedSessionId) {
              const userEndDeviceId = authenticatedAgent.deviceId;
              // #10542: if this session's end is being held for a viewer
              // reconnect, the person at the device ending it ends it now.
              await endHeldDesktopSessionNow(expectedSessionId, userEndDeviceId).catch((err) => {
                console.error(`[AgentWs] Failed to end held session ${expectedSessionId} after the user ended it:`, err);
                captureException(err instanceof Error ? err : new Error(String(err)));
              });
              await recordDesktopSessionEndedByUser({
                sessionId: expectedSessionId,
                deviceId: userEndDeviceId,
              }).then((outcome) => {
                if (outcome === 'not_recorded') {
                  // Unknown, foreign, failed, long-ended, or already recorded.
                  console.warn(`[AgentWs] Ended-by-user report for session ${expectedSessionId} from device ${userEndDeviceId} matches no live or just-ended desktop session of that device without an end reason; not recorded`);
                }
              }).catch((err) => {
                // The reason and its audit row are lost (they commit together).
                console.error(`[AgentWs] Failed to record session ${expectedSessionId} (device ${userEndDeviceId}) as ended by the user:`, err);
                captureException(err instanceof Error ? err : new Error(String(err)));
              });
            } else {
              console.warn(`[AgentWs] Ignoring desk-userend report from agent ${agentId}: the command id and result.sessionId do not name the same session`);
            }
          }

          // The agent acknowledged a generation-bound stop. Move
          // the row's teardown phase pending → confirmed — but only when the
          // result's identity names the exact terminal generation the row is
          // waiting on and the reporting agent owns the device. A legacy
          // `desk-stop-<sessionId>` id (no generation), an older generation,
          // a failed stop or a foreign device all match nothing, and the
          // terminal intent stands. Never a status write: the row is already
          // terminal; this is bookkeeping about the endpoint, not the row.
          if (fastCommandId.startsWith('desk-stop-') && fastStatus === 'completed') {
            const stop = parseDesktopStopCommandId(fastCommandId);
            if (stop) {
              try {
                await runWithAgentDbAccess('agentWs.desktop.stopConfirmed', async () => {
                  const outcome = await confirmDesktopTerminalIntent({
                    sessionId: stop.sessionId,
                    deviceId: authenticatedAgent.deviceId,
                    terminalGeneration: stop.terminalGeneration,
                  });
                  if (outcome === 'confirmed') {
                    console.log(`[AgentWs] Session ${stop.sessionId} teardown confirmed at generation ${stop.terminalGeneration}`);
                  }
                });
              } catch (err) {
                console.error(`[AgentWs] Failed to confirm desktop stop:`, err);
              }
            }
          }

          // Consent denial from the agent's consent gate (Task 9). The agent
          // returns a COMPLETED desk-start result carrying a `consent_denied`
          // marker (no capture started) when the end user declined, the prompt
          // timed out, or the consent-unavailable policy chose to block. Finalize
          // the session as `denied` and audit the authenticated endpoint report.
          if (fastCommandId.startsWith('desk-start-') &&
              fastStatus === 'completed' &&
              fastResult &&
              fastResult.event === 'consent_denied') {
            const startCommand = parseDesktopStartCommandId(fastCommandId);
            const expectedSessionId = startCommand?.sessionId ?? null;
            const resultSessionId = typeof fastResult.sessionId === 'string' && fastResult.sessionId.length <= MAX_DESKTOP_SESSION_ID_BYTES
              ? fastResult.sessionId
              : null;
            const sessionId = resolveConsentMarkerSessionId(expectedSessionId, resultSessionId);
            const reason = typeof fastResult.reason === 'string' ? fastResult.reason : 'no_user';
            if (sessionId) {
              try {
                await runWithAgentDbAccess('agentWs.desktop.consentDenied', async () => {
                  // Through the terminal-intent contract; the
                  // endpoint refused the start, so the phase is 'confirmed'.
                  const denied = await commitDesktopTerminalIntent({
                    sessionId,
                    // #6818: record why, so the viewer's answer poll can tell the
                    // technician "declined" / "did not respond" instead of a
                    // generic "session ended".
                    write: {
                      status: 'denied',
                      endedAt: new Date(),
                      endReason: 'consent_denied',
                      errorMessage: consentDeniedMessage(
                        reason,
                        typeof fastResult.consentDetail === 'string' ? fastResult.consentDetail : undefined,
                      ),
                    },
                    phase: 'confirmed',
                    where: [
                      eq(remoteSessions.deviceId, authenticatedAgent.deviceId),
                      eq(remoteSessions.status, 'connecting'),
                      eq(remoteSessions.desktopStartCommandId, fastCommandId),
                    ],
                  });
                  const updated = denied.ok ? denied.row : undefined;

                  if (updated) {
                    // Kill the viewer token so a lingering token can't resurrect
                    // a denied session via /viewer/offer.
                    await revokeViewerSession(sessionId);
                    // The start was refused, so never `session_consent_bypassed`: an
                    // explicit user denial, an unanswered prompt, and a prompt
                    // that could not be shown/answered are audited distinctly.
                    const action = classifyConsentDenyAction(reason);
                    await logSessionAudit(
                      action,
                      authenticatedAgent.deviceId,
                      updated.orgId,
                      {
                        sessionId,
                        type: updated.type,
                        reason,
                        ...consentMarkerAuditDetails(fastResult),
                        sessionOwnerId: updated.userId,
                        deviceId: authenticatedAgent.deviceId,
                        startCommandId: fastCommandId,
                        promptMode: updated.promptMode,
                        reportedBy: 'authenticated_agent',
                      },
                      undefined,
                      'agent',
                    );
                    console.log(`[AgentWs] Session ${sessionId} denied by consent gate (reason=${reason})`);
                  } else {
                    console.warn(`[AgentWs] Consent-denied session ${sessionId} not found or not in connecting state`);
                  }
                });
              } catch (err) {
                console.error(`[AgentWs] Failed to mark session denied:`, err);
              }
              // A WebSocket-fallback relay waiting on this exact start tells
              // the viewer why and closes; a no-op for a WebRTC start.
              settleDesktopStreamStart(sessionId, agentId, fastCommandId, {
                outcome: 'denied',
                reason,
                ...(typeof fastResult.consentDetail === 'string' ? { detail: fastResult.consentDetail } : {}),
              });
            }
          }

          // Store WebRTC answer from start_desktop command results
          if (fastCommandId.startsWith('desk-start-') &&
              fastStatus === 'completed' &&
              fastResult &&
              fastResult.event !== 'consent_denied') {
            const startCommand = parseDesktopStartCommandId(fastCommandId);
            const expectedSessionId = startCommand?.sessionId ?? null;
            const resultSessionId = typeof fastResult.sessionId === 'string' && fastResult.sessionId.length <= MAX_DESKTOP_SESSION_ID_BYTES
              ? fastResult.sessionId
              : null;
            const sessionId = resolveConsentMarkerSessionId(expectedSessionId, resultSessionId);
            const answer = typeof fastResult.answer === 'string' ? fastResult.answer : null;
            if (sessionId && answer && answer.length < 65536) {
              try {
                await runWithAgentDbAccess('agentWs.desktop.webrtcAnswer', async () => {
                  // A consent-mode generation may become active only when the
                  // exact agent result carries a consent marker it is entitled
                  // to: 'user' (the end user allowed), or — #6819 — an
                  // unsolicited-consent reason (helper_absent / timeout /
                  // no_user_session) when
                  // THIS start shipped consentUnavailableBehavior='proceed'. A
                  // NULL/'block' binding fails closed. Notify/off generations
                  // need no marker. Older agents send 'user' for every
                  // consent-mode start; that path is unchanged.
                  const consentReason = fastResult.consentReason;
                  // A version 2 marker must be backed by its own outcome (a
                  // `user` grant by `granted`, `timeout` by
                  // `presented_expired`); an incoherent one is not entitled
                  // to activate a consent-mode start.
                  const coherent = consentMarkerIsCoherent(fastResult);
                  if (!coherent) {
                    console.warn(`[AgentWs] Session ${sessionId}: consentReason=${String(consentReason)} is not backed by consentOutcome=${String(fastResult.consentOutcome)}; not activating a consent-mode start`);
                  }
                  const consentPredicate = !coherent
                    ? [ne(remoteSessions.desktopPromptMode, 'consent')]
                    : consentReason === 'user'
                    ? []
                    : isUnsolicitedConsentReason(consentReason)
                      ? [or(
                          ne(remoteSessions.desktopPromptMode, 'consent'),
                          eq(remoteSessions.desktopConsentUnavailableBehavior, 'proceed'),
                        )]
                      : [ne(remoteSessions.desktopPromptMode, 'consent')];
                  const [updated] = await db
                    .update(remoteSessions)
                    .set({
                      webrtcAnswer: answer,
                      status: 'active',
                      // Only the first answer starts the clock. A reconnect's
                      // answer must not extend the max duration (#11113).
                      startedAt: originalRemoteSessionStart(),
                      lastStartAttemptAt: new Date(),
                    })
                    .where(
                      and(
                        eq(remoteSessions.id, sessionId),
                        eq(remoteSessions.deviceId, authenticatedAgent.deviceId),
                        eq(remoteSessions.status, 'connecting'),
                        eq(remoteSessions.desktopStartCommandId, fastCommandId),
                        ...consentPredicate,
                      )
                    )
                    .returning({
                      id: remoteSessions.id,
                      orgId: remoteSessions.orgId,
                      userId: remoteSessions.userId,
                      type: remoteSessions.type,
                      promptMode: remoteSessions.desktopPromptMode,
                      consentUnavailableBehavior: remoteSessions.desktopConsentUnavailableBehavior,
                    });

                  if (updated) {
                    console.log(`[AgentWs] Stored WebRTC answer for session ${sessionId}`);
                    // When the session was gated by a `consent` prompt that the
                    // user allowed, the agent rides a `consentReason: 'user'`
                    // marker alongside the answer. Emit a dedicated
                    // `session_consent_granted` audit so the grant is recorded
                    // independently of activation.
                    if (coherent && fastResult.consentReason === 'user' && updated.promptMode === 'consent') {
                      await logSessionAudit(
                        'session_consent_granted',
                        authenticatedAgent.deviceId,
                        updated.orgId,
                        {
                          sessionId,
                          type: updated.type,
                          reason: 'user',
                          ...consentMarkerAuditDetails(fastResult),
                          sessionOwnerId: updated.userId,
                          deviceId: authenticatedAgent.deviceId,
                          startCommandId: fastCommandId,
                          promptMode: updated.promptMode,
                          reportedBy: 'authenticated_agent',
                        },
                        undefined,
                        'agent',
                      );
                    } else if (coherent && isUnsolicitedConsentReason(consentReason) && updated.promptMode === 'consent') {
                      // #6819: nobody was asked, or nobody answered, and the
                      // policy fallback let the session proceed. Audit it as a
                      // bypass carrying the true reason — never as a grant.
                      await logSessionAudit(
                        'session_consent_bypassed',
                        authenticatedAgent.deviceId,
                        updated.orgId,
                        {
                          sessionId,
                          type: updated.type,
                          reason: consentReason,
                          outcome: 'proceeded',
                          ...consentMarkerAuditDetails(fastResult),
                          consentUnavailableBehavior: updated.consentUnavailableBehavior,
                          sessionOwnerId: updated.userId,
                          deviceId: authenticatedAgent.deviceId,
                          startCommandId: fastCommandId,
                          promptMode: updated.promptMode,
                          reportedBy: 'authenticated_agent',
                        },
                        undefined,
                        'agent',
                      );
                    }
                  } else if (isUnsolicitedConsentReason(consentReason)) {
                    // Distinct from the generic miss below: this is also what a
                    // refused unsolicited-consent activation looks like (#6819 —
                    // the start did not bind a `proceed` fallback), so keep it
                    // greppable and carry the reason.
                    console.warn(`[AgentWs] Session ${sessionId} not activated: consentReason=${consentReason} requires a bound consentUnavailableBehavior=proceed on the current start (or the session was not found / not owned by agent ${agentId})`);
                  } else {
                    console.warn(`[AgentWs] Session ${sessionId} not found or not owned by agent ${agentId}`);
                  }
                });
              } catch (err) {
                console.error(`[AgentWs] Failed to store WebRTC answer:`, err);
              }
            }
          }

          // WebSocket-fallback start accepted by the agent: capture is running
          // (after the consent gate, where one applies). The result carries the
          // screen size rather than an SDP answer. Activate the exact connecting
          // start under the same consent predicate the WebRTC answer path uses,
          // then release the relay — it forwards no frames or input before this.
          if (fastCommandId.startsWith('desk-start-') &&
              fastStatus === 'completed' &&
              fastResult &&
              fastResult.event !== 'consent_denied' &&
              typeof fastResult.answer !== 'string' &&
              typeof fastResult.screenWidth === 'number') {
            const startCommand = parseDesktopStartCommandId(fastCommandId);
            const expectedSessionId = startCommand?.sessionId ?? null;
            const resultSessionId = typeof fastResult.sessionId === 'string' && fastResult.sessionId.length <= MAX_DESKTOP_SESSION_ID_BYTES
              ? fastResult.sessionId
              : null;
            const sessionId = resolveConsentMarkerSessionId(expectedSessionId, resultSessionId);
            if (sessionId) {
              let activation: DesktopStreamStartActivation | null = null;
              try {
                activation = await runWithAgentDbAccess('agentWs.desktop.streamAccepted', async () => {
                  const consentReason = fastResult.consentReason;
                  if (!consentMarkerIsCoherent(fastResult)) {
                    console.warn(`[AgentWs] Stream start for session ${sessionId}: consentReason=${String(consentReason)} is not backed by consentOutcome=${String(fastResult.consentOutcome)}; not activating a consent-mode start`);
                  }
                  const outcome = await activateDesktopStreamStart({
                    sessionId,
                    deviceId: authenticatedAgent.deviceId,
                    startCommandId: fastCommandId,
                    consentReason,
                    consentMarker: fastResult,
                  });
                  if (!outcome.activated) {
                    console.warn(`[AgentWs] Stream start for session ${sessionId} not activated (consentReason=${String(consentReason)}, terminal=${outcome.terminal}; not the connecting start, not owned by agent ${agentId}, or no consent marker it is entitled to)`);
                    return outcome;
                  }
                  console.log(`[AgentWs] Stream start accepted for session ${sessionId}`);
                  await auditDesktopConsentActivation({
                    sessionId,
                    deviceId: authenticatedAgent.deviceId,
                    startCommandId: fastCommandId,
                    consentReason,
                    markerDetails: consentMarkerAuditDetails(fastResult),
                    updated: outcome.row,
                  });
                  return outcome;
                });
              } catch (err) {
                console.error(`[AgentWs] Failed to activate stream start:`, err);
              }
              settleDesktopStreamStart(
                sessionId,
                agentId,
                fastCommandId,
                activation?.activated ? { outcome: 'accepted' } : { outcome: 'refused' },
              );
              if (activation && !activation.activated && activation.terminal) {
                // The session has ended, yet the agent reports a running
                // capture for it: an agent build that does not fence this
                // path started after the stop meant to cancel it. Nothing else
                // would stop that capture. Not sent when the session is live
                // under a newer start — that stream must keep running.
                sendCommandToAgent(agentId, {
                  id: `desk-stream-stop-${sessionId}`,
                  type: 'desktop_stream_stop',
                  payload: { sessionId },
                });
              }
            }
          }

          // Propagate start_desktop failures to the session so the viewer
          // sees the error immediately instead of polling until timeout.
          if (fastCommandId.startsWith('desk-start-') &&
              fastStatus === 'failed') {
            const failResult = fastResult ?? {};
            const startCommand = parseDesktopStartCommandId(fastCommandId);
            const expectedSessionId = startCommand?.sessionId ?? null;
            const resultSessionId = typeof failResult.sessionId === 'string' && failResult.sessionId.length <= MAX_DESKTOP_SESSION_ID_BYTES
              ? failResult.sessionId
              : null;
            const sessionId =
              expectedSessionId && (!resultSessionId || resultSessionId === expectedSessionId)
                ? expectedSessionId
                : null;
            // #2434: agent-supplied failure text is persisted to
            // remote_sessions.errorMessage and shown to viewers — redact
            // secrets first (fast path bypasses the command-result chokepoint).
            const errorMsg = redactSecretsFromOutput(
              typeof failResult.error === 'string'
                ? failResult.error.slice(0, 1024)
                : fastError
                  ? fastError.slice(0, 1024)
                  : 'Desktop capture failed on agent'
            );
            if (sessionId) {
              try {
                await runWithAgentDbAccess('agentWs.desktop.captureFailed', async () => {
                  // Through the terminal-intent contract; the
                  // capture never started, so the phase is 'confirmed'.
                  const result = await commitDesktopTerminalIntent({
                    sessionId,
                    write: {
                      status: 'failed',
                      errorMessage: errorMsg,
                      endedAt: new Date(),
                      endReason: 'start_failed',
                    },
                    phase: 'confirmed',
                    where: [
                      eq(remoteSessions.deviceId, authenticatedAgent.deviceId),
                      eq(remoteSessions.status, 'connecting'),
                      eq(remoteSessions.desktopStartCommandId, fastCommandId),
                    ],
                  });

                  if (result.ok) {
                    await revokeViewerSession(sessionId);
                    console.log(`[AgentWs] Session ${sessionId} marked failed: ${errorMsg}`);
                  } else {
                    console.warn(`[AgentWs] Failed session ${sessionId} not found or not in connecting state`);
                  }
                });
              } catch (err) {
                console.error(`[AgentWs] Failed to mark session as failed:`, err);
              }
              settleDesktopStreamStart(sessionId, agentId, fastCommandId, { outcome: 'failed', error: errorMsg });
            }
          }

          ws.send(JSON.stringify({
            type: 'ack',
            commandId: fastCommandId
          }));
          return;
        }

        const parsed = agentMessageSchema.safeParse(message);

        if (!parsed.success) {
          const rejection = buildAgentMessageRejection({
            agentId,
            message,
            frameBytes: Buffer.byteLength(data, 'utf8'),
            issues: parsed.error.issues,
          });
          if (rejection.level === 'error') {
            console.error(rejection.log, rejection.frame.details);
          } else {
            console.warn(rejection.log, rejection.frame.details);
          }
          ws.send(JSON.stringify(rejection.frame));
          return;
        }

        switch (parsed.data.type) {
          case 'command_result':
            // Exact delivery-epoch proof. Desktop finalization stop results
            // arrive here, not on the `desk-` fast path — their command id IS
            // the finalization UUID — so this is the path that actually carries
            // authority to finalize a session. A superseded socket submitting
            // one would let a dying connection speak for the agent.
            if (!ownsCurrentAgentSocket(agentId, ws, socketEpoch)) {
              console.warn(
                `[AgentWs] Dropping command_result ${parsed.data.commandId} from superseded socket for agent ${agentId}`
              );
              return;
            }
            // #3021: NO message-level org wrap here (the WS twin of #2765).
            // processCommandResult manages its own short-lived contexts — the
            // old request-long wrap held one pooled connection idle-in-
            // transaction while the nested system contexts inside acquired a
            // second, doubling pool pressure per command result (#1105).
            const ingestOutcome = await processCommandResult(
              agentId,
              parsed.data as z.infer<typeof commandResultSchema>,
              authenticatedAgent.deviceId,
              authenticatedAgent.orgId,
              authenticatedAgent.partnerId,
              { installIncarnation: authenticatedAgent.installIncarnation },
              authenticatedAgent.credentialTokenHash !== undefined,
            );
            // #3530: never ack a result that was not recorded.
            ws.send(JSON.stringify(
              ingestOutcome === 'processing_failed'
                ? buildResultProcessingFailedFrame(parsed.data.commandId)
                : { type: 'ack', commandId: parsed.data.commandId }
            ));
            break;

          case 'backup_progress': {
            const progressMessage = parsed.data as z.infer<typeof backupProgressMessageSchema>;
            await runWithAgentDbAccess('agentWs.backupProgress', async () => {
              const applied = await applyBackupProgress({
                agentId,
                commandId: progressMessage.commandId,
                // Default to {} so a bare keepalive ping (no counters) still
                // parses and bumps last_keepalive_at (liveness; #2798 — it no
                // longer touches last_progress_at) instead of being dropped as
                // invalid-payload. All fields on the progress schema are
                // optional, so an empty body is a valid "still alive" signal.
                progress: progressMessage.progress ?? {},
              });
              if (!applied.applied) {
                // #5393: a repeat of an already-reported unmatched commandId
                // (restore progress is emitted per file) is dropped silently.
                if (applied.suppressed) return;
                // agent-mismatch is a real anomaly (an agent pinging another
                // device's job) and stays at warn. invalid-payload joins it:
                // since #3006 it means an agent is sending progress this server
                // cannot understand, which starves last_keepalive_at and gets
                // healthy uploads reaped. Everything else is routine traffic —
                // restore progress reuses this WS type with a commandId that
                // matches no backup job (not-found), a garbage or non-UUID
                // commandId is dropped pre-DB (invalid-command-id), and
                // terminal-status is a benign completion race — so those drop
                // quietly at debug.
                const dropLog =
                  applied.reason === 'agent-mismatch' || applied.reason === 'invalid-payload'
                    ? console.warn
                    : console.debug;
                dropLog(
                  `[AgentWs] Dropping backup_progress for ${progressMessage.commandId} from agent ${agentId}: reason=${applied.reason}`
                );
              } else if (applied.snapshotIdDropped) {
                // #3006 mid-run snapshot registration is inert for this agent:
                // if its terminal result is lost, the uploaded objects will be
                // stranded exactly as before the fix. A snapshot-id format that
                // outgrew the column would do this fleet-wide, so it must be
                // louder than a debug line nobody greps.
                console.warn(
                  `[AgentWs] backup_progress for ${progressMessage.commandId} from agent ${agentId} carried an ` +
                    `unusable snapshotId — mid-run snapshot registration is not working for this agent version.`
                );
              }
            });
            // Fire-and-forget: no ack expected by the agent for progress pings.
            break;
          }

          case 'command_progress': {
            // Same delivery-epoch fence as command_result: a dying socket must
            // not speak for the live connection.
            if (!ownsCurrentAgentSocket(agentId, ws, socketEpoch)) {
              console.debug(
                `[AgentWs] Dropping command_progress ${parsed.data.commandId} from superseded socket for agent ${agentId}`
              );
              break;
            }
            const progressMessage = parsed.data as z.infer<typeof commandProgressMessageSchema>;
            // Advisory and fire-and-forget (no ack): a lost stage costs the UI
            // a label, never the command. A failure is logged and swallowed so
            // it can never surface as an error frame or break the socket loop.
            try {
              const applied = await applyCommandProgress({
                // The AUTHENTICATED device — never anything the agent sent.
                deviceId: authenticatedAgent.deviceId,
                commandId: progressMessage.commandId,
                stage: progressMessage.stage,
              });
              if (!applied.applied) {
                // Routine: the terminal result won the race, a duplicate or
                // out-of-order frame, or a stage this server predates.
                console.debug(
                  `[AgentWs] Dropping command_progress for ${progressMessage.commandId} from agent ${agentId}: reason=${applied.reason}`
                );
              }
            } catch (err) {
              console.warn(
                `[AgentWs] Failed to record command_progress for ${progressMessage.commandId} from agent ${agentId}:`,
                err instanceof Error ? err.message : err,
              );
            }
            break;
          }

          case 'heartbeat':
            {
              // One heartbeat write per socket at a time; frames that arrive
              // meanwhile collapse into the newest (latestFrameRunner.ts).
              await heartbeatFrames.submit({
                message: parsed.data as z.infer<typeof heartbeatMessageSchema>,
                ws,
              });
              break;
            }

        }
      } catch (error) {
        console.error(`Error processing message from agent ${agentId}:`, error);
        ws.send(JSON.stringify({
          type: 'error',
          code: 'PROCESSING_ERROR',
          message: 'Failed to process message'
        }));
      }
    },

onClose: async (_event: unknown, ws: WSContext) => {
      socketClosed = true;
      if (opening) openingSockets.delete(opening);
      sessionMarkers?.closed();
      reconcile?.closed();
      // A heartbeat frame still waiting behind a running one must not mark
      // the device online after this close marks it offline.
      heartbeatFrames.close();

      // Clean up ping interval — but ONLY this ws's own ping state (Finding #4).
      // A superseded orphan closing must not clear the live (newer) socket's
      // ping state, so gate the delete on connection identity, mirroring the
      // `activeConnections.get(agentId) === ws` guard below.
      const pingState = agentPingStates.get(agentId);
      if (pingState && pingState.ws === ws) {
        clearInterval(pingState.pingInterval);
        agentPingStates.delete(agentId);
      }

      // Only remove from active connections if this ws is still the current one.
      // A reconnecting agent may have already replaced us in the map — deleting
      // the new connection's entry would make the agent unreachable.
      if (activeConnections.get(agentId)?.ws === ws) {
        // Only the exact authoritative socket generation owns this counter.
        // A delayed close from an old socket must not forgive the new socket's
        // cross-tenant probes.
        if (agentSocketEpochs.get(agentId) === socketEpoch) {
          clearCrossTenantDropCounter(agentId);
        }
        activeConnections.delete(agentId);
        if (agentSocketEpochs.get(agentId) === socketEpoch) {
          agentSocketEpochs.delete(agentId);
        }
        // Tunnels not yet attached by a browser are released if the agent
        // does not reconnect within the grace (routes/tunnelRelayState.ts).
        noteTunnelAgentDisconnected(agentId);
        agentSocketEnded(agentId);
        console.log(`Agent ${agentId} disconnected. Active connections: ${activeConnections.size}`);

        // Gives up the lease and writes the device offline, unless another
        // connection holds the agent.
        await presence.close('close');
      } else {
        console.log(`Agent ${agentId} stale connection closed (newer connection active). Active connections: ${activeConnections.size}`);
      }
    },

    onError: (event: unknown, ws: WSContext) => {
      socketClosed = true;
      if (opening) openingSockets.delete(opening);
      sessionMarkers?.closed();
      reconcile?.closed();
      console.error(`WebSocket error for agent ${agentId}:`, event);
      // Clean up ping interval — ONLY this ws's own ping state (Finding #4), so a
      // superseded orphan erroring out can't clobber the live socket's state.
      const pingState = agentPingStates.get(agentId);
      if (pingState && pingState.ws === ws) {
        clearInterval(pingState.pingInterval);
        agentPingStates.delete(agentId);
      }
      // Only the installed socket, as in onClose: one that was replaced, evicted
      // or never installed says nothing about the agent (#13656 W2a).
      if (activeConnections.get(agentId)?.ws === ws) {
        activeConnections.delete(agentId);
        if (agentSocketEpochs.get(agentId) === socketEpoch) {
          agentSocketEpochs.delete(agentId);
        }
        noteTunnelAgentDisconnected(agentId);
        agentSocketEnded(agentId);
        void presence.close('error');
      }
    }
  };
}

/**
 * #8840: WS event callbacks do not reliably inherit the upgrade request's
 * AsyncLocalStorage, so each handler is put on the agent lane explicitly,
 * charged to the socket's org.
 */
function onAgentPoolLane<H extends Record<string, (...args: any[]) => unknown>>(handlers: H, orgId: string): H {
  const wrapped: Record<string, (...args: any[]) => unknown> = {};
  for (const [name, handler] of Object.entries(handlers)) {
    wrapped[name] = (...args: unknown[]) => runWithPoolLane('agent', () => handler(...args), { tenantKey: orgId });
  }
  return wrapped as H;
}

/**
 * W08: the agent WS handlers, optionally holding an admission setup slot
 * (middleware/agentAdmission.ts) that bounds how many upgrades are between
 * admission and the end of onOpen at once. The slot is returned when onOpen
 * finishes — however it exits — or on close/error if onOpen never ran; release
 * is idempotent, and the slot's own 30 s backstop covers handlers that never fire.
 */
export function createAgentWsHandlers(
  agentId: string,
  preValidatedAgent: AgentDbContext,
  setupSlot?: WsSetupSlot,
  socket: AgentPresenceIdentity = acceptAgentSocket(),
  agentSessionId: string | null = null,
): ReturnType<typeof buildAgentWsHandlers> {
  const handlers = onAgentPoolLane(
    buildAgentWsHandlers(agentId, preValidatedAgent, socket, agentSessionId),
    preValidatedAgent.orgId,
  );
  if (!setupSlot) return handlers;
  return {
    ...handlers,
    onOpen: async (event: unknown, ws: WSContext) => {
      try {
        await handlers.onOpen(event, ws);
      } finally {
        setupSlot.release();
      }
    },
    onClose: async (event: unknown, ws: WSContext) => {
      setupSlot.release();
      await handlers.onClose(event, ws);
    },
    onError: (event: unknown, ws: WSContext) => {
      setupSlot.release();
      handlers.onError(event, ws);
    },
  };
}

// M-D2: Distributed sliding-window rate limiter for agent WS connections.
// Uses Redis so multi-replica deployments share the limit. Falls back to a
// per-process in-memory limiter if Redis is degraded so a Redis blip cannot
// stop ALL agents from reconnecting (worse than the rate cap being slightly
// loose for the duration of the outage).
const WS_RATE_WINDOW_SECONDS = 60; // 1 minute window
const WS_RATE_MAX_CONNECTIONS = 6; // max 6 connections per agent per minute
const WS_RATE_WINDOW_MS = WS_RATE_WINDOW_SECONDS * 1000;
const wsConnTimestamps = new Map<string, number[]>(); // in-memory fallback only

// Wrapper around the shared rateLimiter so tests can mock the call surface.
// Lazy-imported to keep the surface trivially mockable without dragging redis
// into unit-test mocks.
async function checkAgentWsRateLimitDistributed(agentId: string): Promise<{ allowed: boolean; degraded: boolean }> {
  // Lazy require to avoid pulling redis client into hot import path / tests.
  const [{ getRedis }, { rateLimiter }] = await Promise.all([
    import('../services/redis'),
    import('../services/rate-limit'),
  ]);
  const redis = getRedis();
  if (!redis) {
    return { allowed: !inMemoryWsRateLimited(agentId), degraded: true };
  }
  try {
    const result = await rateLimiter(redis, `agentws:conn:${agentId}`, WS_RATE_MAX_CONNECTIONS, WS_RATE_WINDOW_SECONDS);
    return { allowed: result.allowed, degraded: false };
  } catch (err) {
    console.error(`[AgentWs] Redis rate-limit error for agent ${agentId}, falling back to in-memory:`, err);
    return { allowed: !inMemoryWsRateLimited(agentId), degraded: true };
  }
}

function inMemoryWsRateLimited(agentId: string): boolean {
  const now = Date.now();
  const cutoff = now - WS_RATE_WINDOW_MS;
  let timestamps = wsConnTimestamps.get(agentId);

  if (timestamps) {
    timestamps = timestamps.filter(t => t > cutoff);
  } else {
    timestamps = [];
  }

  if (timestamps.length >= WS_RATE_MAX_CONNECTIONS) {
    wsConnTimestamps.set(agentId, timestamps);
    return true;
  }

  timestamps.push(now);
  wsConnTimestamps.set(agentId, timestamps);
  return false;
}

// Periodic cleanup of stale in-memory entries (only used when Redis is degraded).
// Unref'd: a script that imports the route tree exits once its own work is done.
setInterval(() => {
  const cutoff = Date.now() - WS_RATE_WINDOW_MS * 2;
  for (const [agentId, timestamps] of wsConnTimestamps) {
    if (timestamps.length === 0 || timestamps[timestamps.length - 1]! < cutoff) {
      wsConnTimestamps.delete(agentId);
    }
  }
}, 120_000).unref();

// H4: One-time deprecation warning per agent for missing Bearer header.
// Long-lived agent WS reconnects often, so debounce per agent. The id comes
// straight from the URL before any credential check, so the debounce state is
// a fixed-size map with a time to live, and an id that does not look like an
// agent id is never used as a key or written to the log.
const MISSING_BEARER_WARN_DEBOUNCE_MS = 60 * 60 * 1000; // 1h
export const MISSING_BEARER_WARN_MAX_TRACKED = 512;
const MISSING_BEARER_WELL_FORMED_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MISSING_BEARER_MALFORMED_KEY = '\u0000malformed';
const missingBearerWarnedAt = new BoundedTtlMap<string, true>({
  maxEntries: MISSING_BEARER_WARN_MAX_TRACKED,
  ttlMs: MISSING_BEARER_WARN_DEBOUNCE_MS,
});
// The map cap bounds memory but not log volume: a stream of distinct ids
// evicts old entries and each new id would earn a line. So the lines written
// per debounce period are capped at the same number, and the excess is
// reported as one count line when the period ends (a timer, so the count does
// not wait for a later warning). The cap is process-wide: once a period's
// lines are spent, warnings about every agent appear only in that count, and
// a suppressed id stays debounced for its full time to live.
let missingBearerPeriodStartedAt = 0;
let missingBearerLinesThisPeriod = 0;
let missingBearerSuppressedThisPeriod = 0;
let missingBearerCountTimer: ReturnType<typeof setTimeout> | null = null;
function writeMissingBearerSuppressedCount(): void {
  if (missingBearerCountTimer) {
    clearTimeout(missingBearerCountTimer);
    missingBearerCountTimer = null;
  }
  if (missingBearerSuppressedThisPeriod > 0) {
    console.warn(
      `[AgentWs] DEPRECATION: suppressed ${missingBearerSuppressedThisPeriod} further missing-Bearer warnings ` +
      `in the last period (limit ${MISSING_BEARER_WARN_MAX_TRACKED} lines per hour).`
    );
  }
  missingBearerSuppressedThisPeriod = 0;
}
function takeMissingBearerLineBudget(): boolean {
  const now = Date.now();
  if (now - missingBearerPeriodStartedAt >= MISSING_BEARER_WARN_DEBOUNCE_MS) {
    writeMissingBearerSuppressedCount();
    missingBearerPeriodStartedAt = now;
    missingBearerLinesThisPeriod = 0;
  }
  if (missingBearerLinesThisPeriod >= MISSING_BEARER_WARN_MAX_TRACKED) {
    missingBearerSuppressedThisPeriod += 1;
    if (!missingBearerCountTimer) {
      const periodEndsIn = Math.max(0, missingBearerPeriodStartedAt + MISSING_BEARER_WARN_DEBOUNCE_MS - now);
      missingBearerCountTimer = setTimeout(writeMissingBearerSuppressedCount, periodEndsIn);
      missingBearerCountTimer.unref?.();
    }
    return false;
  }
  missingBearerLinesThisPeriod += 1;
  return true;
}
function warnAgentMissingBearer(agentId: string) {
  const wellFormed = MISSING_BEARER_WELL_FORMED_ID.test(agentId);
  const key = wellFormed ? agentId : MISSING_BEARER_MALFORMED_KEY;
  if (missingBearerWarnedAt.has(key)) return;
  missingBearerWarnedAt.set(key, true);
  if (!takeMissingBearerLineBudget()) return;
  const who = wellFormed ? `agent ${agentId}` : 'an agent with a malformed id';
  console.warn(
    `[AgentWs] DEPRECATION: ${who} attempted WS connection without Authorization: Bearer header. ` +
    `Query-param token is no longer accepted. Update agent to send Bearer header (Go client already does as of v0.x).`
  );
}
export function __missingBearerWarnStateSizeForTests(): number {
  return missingBearerWarnedAt.size;
}
export function __resetMissingBearerWarnStateForTests(): void {
  if (missingBearerCountTimer) clearTimeout(missingBearerCountTimer);
  missingBearerCountTimer = null;
  missingBearerWarnedAt.clear();
  missingBearerPeriodStartedAt = 0;
  missingBearerLinesThisPeriod = 0;
  missingBearerSuppressedThisPeriod = 0;
}

// H5: Strict Zod schemas for fast-path command_result messages. We reject
// (drop + log) malformed payloads BEFORE any DB call or downstream side-effect.
const TERMINAL_OUTPUT_MAX_BYTES = 5 * 1024 * 1024; // 5MB ceiling
const SESSION_ID_MIN = 8;
const SESSION_ID_MAX = 128;

const terminalOutputFastPathSchema = z.object({
  type: z.literal('terminal_output'),
  sessionId: z.string().min(SESSION_ID_MIN).max(SESSION_ID_MAX),
  data: z.string().max(TERMINAL_OUTPUT_MAX_BYTES),
  encoding: z.enum(['base64']).optional(),
});

export const terminalCommandResultSchema = z.object({
  type: z.literal('command_result'),
  commandId: z.string().regex(/^term-[a-zA-Z0-9_-]+$/).max(128),
  status: z.enum(['completed', 'failed', 'cancelled']),
  error: z.string().max(8192).optional(),
  exitCode: z.number().int().optional(),
  // #3167: this object is `.strict()`, and it used to list only
  // event/sessionId/exitCode — none of which is the shape the agent actually
  // sends. `agent/internal/remote/tools/terminal.go` returns
  // {sessionId, cols, rows, started} for start, {sessionId, written} for write,
  // {sessionId, cols, rows, resized} for resize and {sessionId, stopped} for
  // stop, so EVERY successful terminal command_result failed validation and was
  // dropped as malformed, and the ack below was never sent.
  //
  // The `event` enum here has never had a consumer: the only reads of
  // `fastResult.event` are the desktop path's `peer_disconnected` /
  // `consent_denied`, which come from desktopCommandResultSchema. It is kept
  // (optional, harmless) rather than removed, since removing it would reject any
  // agent build that does start sending it — the same failure this fixes.
  //
  // Kept `.strict()` deliberately. Switching to passthrough would also stop the
  // drops, but this is an unauthenticated-shape fast path on the agent socket and
  // bounding what can be pushed through it is worth keeping; the fix is to
  // describe reality, not to stop checking.
  //
  // cols/rows are bounded generously rather than mirroring the agent's current
  // clamps (20-500 / 5-200). Pinning the server to the agent's exact constants
  // would mean a future agent widening them silently reintroduces this same
  // dropped-result bug.
  result: z.object({
    event: z.enum(['session_started', 'session_ended', 'session_error']).optional(),
    sessionId: z.string().min(SESSION_ID_MIN).max(SESSION_ID_MAX).optional(),
    exitCode: z.number().int().optional(),
    cols: z.number().int().nonnegative().max(10_000).optional(),
    rows: z.number().int().nonnegative().max(10_000).optional(),
    written: z.number().int().nonnegative().optional(),
    started: z.boolean().optional(),
    resized: z.boolean().optional(),
    stopped: z.boolean().optional(),
  }).strict().optional(),
}).passthrough();

/**
 * Audit a consent-mode activation of a WebSocket-fallback stream start, exactly
 * as the WebRTC answer path does inline: a dedicated `session_consent_granted` when
 * the end user allowed it, or (#6819) `session_consent_bypassed` carrying the
 * true reason when nobody could be asked or nobody answered and the policy
 * fallback let it proceed — never a grant.
 */
async function auditDesktopConsentActivation(input: {
  sessionId: string;
  deviceId: string;
  startCommandId: string;
  consentReason: unknown;
  /** The structured consent record from the agent's result (consentMarkerAuditDetails). */
  markerDetails: Record<string, unknown>;
  updated: {
    orgId: string;
    userId: string;
    type: string;
    promptMode: string | null;
    consentUnavailableBehavior: string | null;
  };
}): Promise<void> {
  const { sessionId, deviceId, startCommandId, consentReason, markerDetails, updated } = input;
  if (consentReason === 'user' && updated.promptMode === 'consent') {
    await logSessionAudit(
      'session_consent_granted',
      deviceId,
      updated.orgId,
      {
        sessionId,
        type: updated.type,
        reason: 'user',
        ...markerDetails,
        sessionOwnerId: updated.userId,
        deviceId,
        startCommandId,
        promptMode: updated.promptMode,
        reportedBy: 'authenticated_agent',
      },
      undefined,
      'agent',
    );
  } else if (isUnsolicitedConsentReason(consentReason) && updated.promptMode === 'consent') {
    await logSessionAudit(
      'session_consent_bypassed',
      deviceId,
      updated.orgId,
      {
        sessionId,
        type: updated.type,
        reason: consentReason,
        outcome: 'proceeded',
        ...markerDetails,
        consentUnavailableBehavior: updated.consentUnavailableBehavior,
        sessionOwnerId: updated.userId,
        deviceId,
        startCommandId,
        promptMode: updated.promptMode,
        reportedBy: 'authenticated_agent',
      },
      undefined,
      'agent',
    );
  }
}

export const desktopCommandResultSchema = z.object({
  type: z.literal('command_result'),
  commandId: z.string().regex(/^desk-[a-zA-Z0-9_-]+$/).max(256),
  status: z.enum(['completed', 'failed', 'cancelled']),
  error: z.string().max(8192).optional(),
  result: z.object({
    // `ended_by_user` (#10190 W06) rides only on `desk-userend-<id>`.
    event: z.enum(['answer', 'ice_candidate', 'peer_disconnected', 'session_started', 'consent_denied', 'clipboard_summary', 'ended_by_user']).optional(),
    sessionId: z.string().min(SESSION_ID_MIN).max(SESSION_ID_MAX).optional(),
    answer: z.string().max(65536).optional(),
    error: z.string().max(8192).optional(),
    candidate: z.unknown().optional(),
    // Consent gate markers (Task 9). `reason` accompanies a `consent_denied`
    // event; `consentReason` rides alongside a successful consent-mode start:
    // 'user' when the end user allowed it, or (#6819) 'helper_absent' /
    // 'timeout' when consent could not be solicited and the start's
    // consentUnavailableBehavior='proceed' let it through. Older agents send
    // 'user' for all three.
    // Version 2 agents (consentPromptProtocolVersion 2) never send
    // helper_absent: they say no_user_session (nobody is signed in to the
    // captured session) or helper_unreachable (someone is, but the prompt
    // could not be shown to them — only ever a refusal, so it is not an
    // accepted consentReason).
    reason: z.enum(['user', 'timeout', 'no_user', 'helper_absent', 'no_user_session', 'helper_unreachable']).optional(),
    consentReason: z.enum(['user', ...UNSOLICITED_CONSENT_REASONS] as const).optional(),
    // Version 2 structured consent record, carried into the audit row: what
    // happened to the prompt, whether anyone is signed in to the captured
    // session (only evaluated when the prompt could not be shown), a short
    // machine-readable detail, and the protocol the agent spoke.
    consentOutcome: z.enum(CONSENT_OUTCOMES).optional(),
    consentOccupancy: z.enum(CONSENT_OCCUPANCIES).optional(),
    consentDetail: z.string().max(64).regex(/^[a-z0-9_]+$/).optional(),
    consentProtocol: z.number().int().min(1).max(2).optional(),
    // #10190 W06: which renderer asked (Breeze Assist, the native helper, or
    // the Linux daemon-drawn fallback), carried into the consent audit row.
    // `result` is `.strict()`, so agents send it only to an API that
    // advertises the `consent_renderer` capability (AGENT_WS_CAPABILITIES). A
    // bounded token, NOT an enum: an unknown (future) renderer must never drop
    // the whole consent result; consentMarkerAuditDetails maps it to 'unknown'.
    consentRenderer: z.string().max(32).regex(/^[a-z0-9_]+$/).optional(),
    // Desk-stop confirmations from fielded agents send {"stopped": true}
    // (agent/internal/heartbeat/handlers_desktop.go). Not consumed
    // server-side, but must be accepted so the result isn't dropped as
    // malformed (#2307).
    stopped: z.boolean().optional(),
    // #5300: rides alongside a `peer_disconnected` event when the session's
    // Session.LastStopReason() was non-empty — currently only the no-video
    // watchdog's swallowed capture error. Bounded to match the agent's own
    // cap (Session.StopWithReason / desktopStopReasonMaxBytes). Absent on
    // every routine disconnect and from any agent build predating this field.
    stopReason: z.string().max(300).optional(),
    // The WebSocket fallback's successful desktop_stream_start result carries
    // the captured screen size instead of an SDP answer. Accepted so that
    // result is no longer dropped as malformed: it is what activates the
    // session and releases the relay (settleDesktopStreamStart).
    screenWidth: z.number().int().nonnegative().max(100_000).optional(),
    screenHeight: z.number().int().nonnegative().max(100_000).optional(),
    // `desk-clipsum-<id>`: the session's clipboard transfer counters, sent once
    // at teardown as their own result rather than on desk-disconnect (a field
    // an older API does not declare would drop the disconnect itself). Counts
    // only; the .strict() objects refuse anything that could carry content.
    clipboard: z.object({
      transfers: z.array(z.object({
        direction: z.enum(['host_to_viewer', 'viewer_to_host']),
        type: z.enum(['text', 'rtf', 'image']),
        count: z.number().int().nonnegative().max(1_000_000),
        bytes: z.number().int().nonnegative().max(1_000_000_000_000),
      }).strict()).max(6),
      blocked: z.number().int().nonnegative().max(1_000_000),
      // The agent Session that counted this; one server session can span
      // several (reconnect, Retry, session switch), one audit row each.
      segmentId: z.string().regex(/^[0-9a-f]{16,64}$/).optional(),
    }).strict().optional(),
  }).strict().optional(),
}).passthrough();

const UNREADABLE_DESKTOP_START_MESSAGE =
  'The remote device\'s answer to this session start could not be read, so the session was not started. '
  + 'Make sure the agent and server are on matching releases, then try again.';

/**
 * Fail the desktop start named by a `desk-start-*` command id whose result
 * did not match the result schema. Only a start that is still `connecting`,
 * owned by the reporting device and dispatched under exactly this command id
 * is touched — the same predicates every other start result uses.
 */
async function failUnreadableDesktopStart(
  commandId: string,
  deviceId: string,
  runWithAgentDbAccess: <T>(label: string, fn: () => Promise<T>) => Promise<T>,
): Promise<void> {
  const startCommand = parseDesktopStartCommandId(commandId);
  if (!startCommand) return;
  try {
    await runWithAgentDbAccess('agentWs.desktop.unreadableStart', async () => {
      const result = await commitDesktopTerminalIntent({
        sessionId: startCommand.sessionId,
        write: { status: 'failed', errorMessage: UNREADABLE_DESKTOP_START_MESSAGE, endedAt: new Date(), endReason: 'start_failed' },
        phase: 'confirmed',
        where: [
          eq(remoteSessions.deviceId, deviceId),
          eq(remoteSessions.status, 'connecting'),
          eq(remoteSessions.desktopStartCommandId, commandId),
        ],
      });
      if (result.ok) {
        await revokeViewerSession(startCommand.sessionId);
        console.warn(`[AgentWs] Session ${startCommand.sessionId} failed: its start result could not be read`);
      }
    });
  } catch (err) {
    console.error('[AgentWs] Failed to fail a desktop start with an unreadable result:', err);
  }
}

// Short-lived local cache for the owner-device lookup below — bounds DB load
// from a burst of trailing frames for the SAME just-closed/unknown session
// (leg a: socket closed mid-output; leg b: a fresh replica with an empty
// in-memory map) without adding a persistence dependency. Deliberately tiny
// TTL: this only needs to survive one burst, not become a second source of
// truth for session ownership.
const TERMINAL_OUTPUT_OWNER_CACHE_TTL_MS = 30_000;
const TERMINAL_OUTPUT_OWNER_CACHE_MAX_ENTRIES = 500;
const terminalOutputOwnerCache = new Map<string, { deviceId: string | null; expiresAt: number }>();

/**
 * Resolve which device a `remote_sessions` row actually belongs to, for a
 * sessionId this process's in-memory `activeTerminalSessions` map does not
 * (or no longer) recognize. Used ONLY to distinguish a genuine cross-tenant
 * probe (a sessionId naming a DIFFERENT device) from the two benign cases
 * that look identical from the in-memory map alone: a session that just
 * closed on this same device, or a session this replica never saw because it
 * started after the session did (restart). Returns null on "not found" or on
 * any lookup failure — the caller treats null as "don't count toward
 * auto-suspension", which is the fail-safe direction for a signal whose whole
 * purpose is to avoid falsely locking a device's management channel.
 */
async function resolveTerminalSessionOwnerDeviceId(
  sessionId: string,
  runWithAgentDbAccess: <T>(label: string, fn: () => Promise<T>) => Promise<T>,
): Promise<string | null> {
  const now = Date.now();
  const cached = terminalOutputOwnerCache.get(sessionId);
  if (cached && cached.expiresAt > now) {
    return cached.deviceId;
  }
  let deviceId: string | null = null;
  try {
    const [row] = await runWithAgentDbAccess('agentWs.terminalOutput.resolveOwner', async () =>
      db.select({ deviceId: remoteSessions.deviceId })
        .from(remoteSessions)
        .where(eq(remoteSessions.id, sessionId))
        .limit(1)
    );
    deviceId = row?.deviceId ?? null;
  } catch {
    // Fail toward "unknown" (not counted), not toward "probe" — see doc
    // comment above.
    deviceId = null;
  }
  if (terminalOutputOwnerCache.size >= TERMINAL_OUTPUT_OWNER_CACHE_MAX_ENTRIES) {
    for (const [key, entry] of terminalOutputOwnerCache) {
      if (entry.expiresAt <= now) terminalOutputOwnerCache.delete(key);
    }
  }
  if (terminalOutputOwnerCache.size < TERMINAL_OUTPUT_OWNER_CACHE_MAX_ENTRIES) {
    terminalOutputOwnerCache.set(sessionId, { deviceId, expiresAt: now + TERMINAL_OUTPUT_OWNER_CACHE_TTL_MS });
  }
  return deviceId;
}

// M-D1 / Task 18: Cross-tenant probe detection.
//
// Increments per agentId on each schema-passing-but-ownership-failing
// fast-path drop. Two thresholds:
//
//   1. SUSPEND_THRESHOLD (5) — first action. We persistently suspend the
//      agent token in the DB (`agent_token_suspended_at`) and emit one
//      audit row + one Sentry capture. Subsequent reconnects and REST
//      calls fail at the auth gate with 401, producing a noisy reconnect
//      loop that surfaces the suspension to ops. A flaky agent making one
//      mistake every restart could never accumulate 5 in a 5-minute window
//      on a single WS connection.
//
//   2. WARN_THRESHOLD (10) — legacy diagnostic breadcrumb retained for
//      operators who watched for the M-D1 signal. Mostly redundant now
//      that we suspend earlier, but cheap to keep.
//
// The window is per-agent-per-WS-process. A stolen token spraying probes
// will hit threshold 1 within seconds; intentional separation from the
// REST rate limiter avoids polluting the org budget on hostile traffic.
const CROSS_TENANT_DROP_SUSPEND_THRESHOLD = 5;
const CROSS_TENANT_DROP_WARN_THRESHOLD = 10;
const CROSS_TENANT_DROP_WINDOW_MS = 5 * 60 * 1000;
type ProbeCounter = { drops: number; firstAt: number; warned: boolean; suspended: boolean };
const crossTenantDrops = new Map<string, ProbeCounter>();

function recordCrossTenantDrop(agentId: string, deviceId: string | undefined, kind: string) {
  const now = Date.now();
  let counter = crossTenantDrops.get(agentId);
  if (!counter || now - counter.firstAt > CROSS_TENANT_DROP_WINDOW_MS) {
    counter = { drops: 0, firstAt: now, warned: false, suspended: false };
    crossTenantDrops.set(agentId, counter);
  }
  counter.drops += 1;

  // Task 18: suspend the token at the lower threshold + emit one audit row.
  if (
    counter.drops >= CROSS_TENANT_DROP_SUSPEND_THRESHOLD &&
    !counter.suspended &&
    deviceId
  ) {
    counter.suspended = true;
    console.warn(
      `[AgentWs] auto-suspending agent token: agent=${agentId} device=${deviceId} ` +
      `kind=${kind} drops=${counter.drops} window_ms=${now - counter.firstAt}`
    );
    // Fire-and-forget — the DB write must not block the message loop. The
    // suspension is reconciled at the next auth gate, so a delayed write
    // simply means one or two extra probes get through before the token
    // becomes invalid.
    //
    // #8318 §6.4: the audit follows the write's outcome. When the row changed
    // hands after this socket authenticated (a reattach confirm or an in-place
    // re-enroll), nothing was suspended and the row belongs to another
    // install, so no `agent.token.suspended` row is attributed to it; the
    // superseded socket closes at its next lease re-check (4040). The probe
    // itself still happened, so it gets its own durable row (wave 1b-2, from
    // the #9896 review): `agent.cross_tenant_probe.stale_caller`, denied.
    const drops = counter.drops;
    void suspendAgentToken({ deviceId, agentId }, AGENT_TOKEN_SUSPEND_REASON.crossTenantProbe).then((outcome) => {
      if (outcome === 'stale_caller') {
        console.warn(
          `[AgentWs] cross-tenant probe from a superseded install: agent=${agentId} device=${deviceId} ` +
          `kind=${kind}; the device row changed hands, nothing suspended, audited as a stale-caller probe`
        );
        void createAuditLogAsync({
          orgId: null,
          actorType: 'system',
          actorId: ANONYMOUS_ACTOR_ID,
          action: 'agent.cross_tenant_probe.stale_caller',
          resourceType: 'device',
          resourceId: deviceId,
          details: {
            reason: 'cross-tenant-probe',
            kind,
            dropsInWindow: drops,
            agentId,
            suspended: false,
          },
          result: 'denied',
          initiatedBy: 'automation',
        });
        return;
      }
      void createAuditLogAsync({
        orgId: null,
        actorType: 'system',
        actorId: ANONYMOUS_ACTOR_ID,
        action: 'agent.token.suspended',
        resourceType: 'device',
        resourceId: deviceId,
        details: {
          reason: 'cross-tenant-probe',
          kind,
          dropsInWindow: drops,
          agentId,
        },
        result: 'denied',
        initiatedBy: 'automation',
      });
    });
    try {
      captureException(
        new Error(
          `agent_ws auto-suspend (agent=${agentId}, device=${deviceId}, kind=${kind}, drops=${counter.drops})`
        )
      );
    } catch {
      // Sentry capture is best-effort.
    }

    // Close any active WS for this agent so it has to re-auth (and fail).
    const activeWs = activeConnections.get(agentId)?.ws;
    if (activeWs) {
      try {
        activeWs.close(4001, 'Token suspended');
      } catch {
        // Connection may already be torn down.
      }
      evictAgentSocket(agentId);
    }
  }

  if (counter.drops >= CROSS_TENANT_DROP_WARN_THRESHOLD && !counter.warned) {
    counter.warned = true;
    console.warn(
      `[AgentWs] cross-tenant probe pattern: agent=${agentId} device=${deviceId ?? 'unknown'} ` +
      `kind=${kind} drops=${counter.drops} window_ms=${now - counter.firstAt}`
    );
    try {
      captureException(new Error(`agent_ws cross-tenant drop pattern (agent=${agentId}, kind=${kind})`));
    } catch {
      // Sentry breadcrumb is best-effort; never let it surface.
    }
  }
}

function clearCrossTenantDropCounter(agentId: string) {
  crossTenantDrops.delete(agentId);
}

// Test-only: reset the entire cross-tenant counter map so tests don't bleed
// state across `it()` cases. Not exported for production use.
export function __resetCrossTenantDropsForTest() {
  crossTenantDrops.clear();
}

// Test-only: install a fake agent socket directly into `activeConnections`
// without going through the real WS upgrade/auth handshake. Needed by the
// wave 3.5b (#4084) relay integration suite, which needs a "locally connected"
// agent on ONE simulated process while dispatching from another. Never usable
// in production — a real socket must come through createAgentWsHandlers.
export function registerConnection(
  agentId: string,
  ws: { readyState: number; send(data: string): void },
  trust: {
    partnerId: string | null;
    trustState: PartnerTrustState;
    parked?: boolean;
    connectionToken?: string;
    credentialTokenHash?: string;
    identity?: AgentSocketIdentity;
    /** A presence epoch for the socket (fan-out fence tests); no lease is written. */
    presenceEpoch?: number;
    /** The socket closed itself for a newer connection elsewhere (#13656 W2b). */
    superseded?: boolean;
    agentSessionId?: string | null;
  } = {
    partnerId: 'test-partner',
    trustState: 'trusted',
  },
): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('registerConnection is test-only');
  }
  activeConnections.set(agentId, {
    ws: ws as never,
    partnerId: trust.partnerId,
    trustState: trust.trustState,
    credentialRevoked: false,
    parked: trust.parked === true,
    ...(trust.superseded ? { superseded: true as const } : {}),
    connectionToken: trust.connectionToken ?? randomUUID(),
    ...(trust.credentialTokenHash !== undefined ? { credentialTokenHash: trust.credentialTokenHash } : {}),
    ...(trust.identity !== undefined ? { identity: trust.identity } : {}),
    agentSessionId: trust.agentSessionId ?? null,
    // A test socket has no welcome. One that is not offered it goes through the real route.
    reconcileOffered: true,
    ...(trust.presenceEpoch !== undefined
      ? {
          presence: {
            identity: { connectionToken: trust.connectionToken ?? 'test', acceptedAt: 0, epoch: trust.presenceEpoch },
            release: () => {},
          } as never,
        }
      : {}),
  });
  installAgentSocketEpoch(agentId);
}

export function __installAgentSocketForTest(agentId: string, ws: { readyState: number; send(data: string): void }): void {
  registerConnection(agentId, ws);
}

const AGENT_WS_SOCKET_KEY = 'agentWsAcceptedSocket';
interface AcceptedAgentSocket {
  received: Date;
  socket: AgentPresenceIdentity;
  epochFixed: Promise<void>;
  /** From {@link AGENT_SESSION_HEADER}, readable only here, before the upgrade. */
  agentSessionId: string | null;
}

/**
 * Create the agent WebSocket routes
 * The upgradeWebSocket function must be passed from the main app
 */
export function createAgentWsRoutes(upgradeWebSocket: Function): Hono {
  const app = new Hono();

  // WebSocket route for agent connections
  // GET /api/v1/agent-ws/:id/ws with Authorization: Bearer <agent-token>
  app.get(
    '/:id/ws',
    // #8840: the pre-upgrade validation, rate check and upgrade run on the
    // agent lane. No tenant yet: like the credential re-check, the device
    // lookup is never held back by a tenant ceiling.
    (c, next) => withPoolLane(c, 'agent', () => next(), { tenantKey: null }),
    // Authentication middleware — validates BEFORE WebSocket upgrade
    async (c, next) => {
      const agentId = c.req.param('id');
      const authHeader = c.req.header('Authorization');
      const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;

      // H4: Removed `?token=` query-param fallback. Agent token in URL leaks
      // into LB/CDN/proxy access logs and browser history. Bearer header is
      // mandatory; the Go agent (agent/internal/websocket/client.go) sends it.
      if (!token) {
        // One-time deprecation warning so we can detect any field stragglers.
        warnAgentMissingBearer(agentId);
        return c.json({ error: 'Unauthorized' }, 401);
      }

      // Security remediation Wave 5, Task 6 — read the certificate assertion
      // headers HERE, on the real pre-upgrade Hono context (the only place in
      // this flow with header access), and hand the parsed result to
      // validateAgentToken so the binding decision runs before the upgrade.
      const certAssertion = readAgentCertificateAssertion(c);
      // #13656 W2a: the socket's place in the agent's acceptance order is asked
      // for before anything is awaited, so a request that stalls below keeps
      // the rank of its arrival. Waited for just before the upgrade.
      const socket = acceptAgentSocket();
      c.set(AGENT_WS_SOCKET_KEY as never, {
        socket,
        received: new Date(),
        epochFixed: fixAgentPresenceEpoch(socket),
        agentSessionId: parseAgentSessionHeader(c.req.header(AGENT_SESSION_HEADER)),
      } satisfies AcceptedAgentSocket as never);
      const result = await validateAgentToken(agentId, token, certAssertion);
      if (!result.ok) {
        if (result.reason === 're_enrollment_required') {
          return c.json({ error: 'Re-enrollment required', code: ERROR_CODES.RE_ENROLLMENT_REQUIRED }, 401);
        }
        // #8318 D-1a: 403, not 401. The Go agent's WS client treats every
        // non-101 answer alike (a refused dial, backed off; no auth monitor
        // reads it), so the status changes nothing for an older agent, while
        // the refusal lets a current one suspend its redials until assignment.
        // On a real upgrade @hono/node-ws drops the body and keeps only the
        // allow-listed headers, so the header is what reaches the agent; the
        // body is for clients that see the response itself.
        if (result.reason === 'pending_assignment') {
          c.header(PARKED_REFUSAL_HEADER, PARKED_DEVICE_REFUSAL.error);
          return c.json(PARKED_DEVICE_REFUSAL, 403);
        }
        return c.json({ error: 'Unauthorized' }, 401);
      }

      // Store validated device context for the upgrade handler to access
      c.set('agentDb', result.ctx);
      return next();
    },
    // Charge the device budget only after its credential is validated.
    async (c, next) => {
      const agentId = c.req.param('id');
      const { allowed, degraded } = await checkAgentWsRateLimitDistributed(agentId);
      if (!allowed) {
        c.header('Retry-After', String(WS_RATE_WINDOW_SECONDS));
        return c.json({ error: 'Too many connection attempts' }, 429);
      }
      if (degraded) {
        // Best-effort breadcrumb so we can detect Redis blips affecting agent fleets.
        c.set('agentWsRateLimitDegraded' as never, true as never);
      }
      // Runs since accept, alongside the checks above, and gives up 250 ms after it.
      const accepted = c.get(AGENT_WS_SOCKET_KEY as never) as AcceptedAgentSocket;
      await accepted.epochFixed;
      const inventory = c.req.header('X-Breeze-Backup-In-Flight');
      if (inventory) {
        const agent = c.get('agentDb');
        try {
          const { reconcileBackupStartup } = await import('../services/backupStartup');
          await runWithAgentOrgDbAccess('agentWs.backupStartup', agent.orgId, agent.partnerId,
            () => reconcileBackupStartup(db, agent, inventory, accepted.received));
        } catch (error) {
          console.warn('[AgentWs] Could not check interrupted backups. The normal timeout checks will continue.', error);
        }
      }
      return next();
    },
    upgradeWebSocket((c: { req: { param: (key: string) => string }; get: (key: string) => unknown }) => {
      const agentId = c.req.param('id');
      const agentCtx = c.get('agentDb') as AgentDbContext;
      const setupSlot = c.get('admissionWsSetupSlot') as WsSetupSlot | undefined;
      const { socket, agentSessionId } = c.get(AGENT_WS_SOCKET_KEY) as AcceptedAgentSocket;
      return createAgentWsHandlers(agentId, agentCtx, setupSlot, socket, agentSessionId);
    })
  );

  return app;
}

/**
 * Wave 3.5b (#4084): a worker-role process never holds agent sockets — this
 * throws rather than letting a socket-local entry point silently return
 * false/empty, which would otherwise read as "every agent is offline" instead
 * of "this process cannot answer that question at all". Callers on a process
 * that may own sockets (`all`/`api`) must route through
 * dispatchCommandToAgent/isAgentConnectedAnywhere (services/agentCommandRelay.ts)
 * once BREEZE_ROLE=worker is actually in use (3.5d, #4086).
 */
function assertSocketLocalDispatchAllowed(fn: string): void {
  if (breezeRole() === 'worker') {
    throw new Error(
      `[BREEZE_ROLE] ${fn} is socket-local and cannot run in the worker role — `
      + 'use dispatchCommandToAgent/isAgentConnectedAnywhere (services/agentCommandRelay.ts)',
    );
  }
}

/**
 * Send a session-bound frame (terminal, desktop, tunnel, proxy) or a probe to
 * a connected agent via WebSocket, in the caller's tick. True if it was sent,
 * false if the agent is not connected here.
 *
 * A command that has a `device_commands` row goes through
 * services/agentRouting.ts with its claim, which records the delivery (#14621).
 */
export function sendCommandToAgent(agentId: string, command: AgentCommand): boolean {
  const found = connectionForWrite(agentId, command);
  return typeof found !== 'string' && writeAdmittedCommand(agentId, found, command) === 'written';
}

/**
 * What a command write to this process's socket for the agent did (#13656 W2b):
 *   - `written`: the socket was OPEN and the write did not throw.
 *   - `not_connected`: no OPEN socket here. Nothing was written.
 *   - `superseded`: the socket here is closing because a newer connection
 *     holds the agent's lease elsewhere. Nothing was written.
 *   - `refused`: the parked or partner-trust gate refused the command.
 *     Nothing was written.
 *   - `write_failed`: `ws.send` (or the expectation record after it) threw.
 *     The frame may have been partly written; the socket is evicted.
 *   - `not_recorded`: the delivery record (#14621) could not be written, or a
 *     write before this one was given back. Nothing was sent; the socket stays.
 *   - `withdrawn`: the caller's own check said no once the record was written
 *     (its deadline, or a re-send's `confirm`). Nothing was sent.
 */
export type LocalCommandWrite =
  | 'written' | 'not_connected' | 'superseded' | 'refused' | 'write_failed' | 'not_recorded' | 'withdrawn';

export interface LocalWriteOptions {
  /**
   * The claim a row's command goes out under, when its deliveries are recorded
   * (#14621, `PushClaimOutcome`). The claim settled that, not this process's
   * switch. Backup and discovery jobs have no row, though their ids look the
   * same; a record would only make them depend on Redis.
   */
  recordUnder?: Date;
  /** The caller's own check, made again once the record is written: its deadline. */
  stillWanted?: () => boolean;
  /**
   * This connection or none (a reconcile re-send, #14621). `confirm` is asked
   * once the delivery is recorded; only the write follows it.
   */
  only?: { connectionToken: string; confirm: () => Promise<boolean> };
}

/**
 * Write a command to the agent's socket here. In the caller's tick, unless the
 * command needs a delivery record (#14621): then the record is written first
 * (bounded by COMMAND_DELIVERY_RECORD_WAIT_MS), and every check that was true
 * before the wait is made again, with nothing awaited between it and the write.
 */
export function writeCommandToLocalSocket(
  agentId: string,
  command: AgentCommand,
  opts: LocalWriteOptions = {},
): LocalCommandWrite | Promise<LocalCommandWrite> {
  const found = connectionForWrite(agentId, command);
  if (typeof found === 'string') return found;
  if (opts.only && found.connectionToken !== opts.only.connectionToken) return 'not_connected';
  if (opts.recordUnder) return recordThenWrite(agentId, found, command, opts.recordUnder, opts);
  // A re-send without a record of it could be taken for lost again.
  return opts.only ? 'not_recorded' : writeAdmittedCommand(agentId, found, command);
}

/** A `confirm` that takes longer counts as a no: the writes behind it wait for it. */
const CONFIRM_WAIT_MS = 2_000;

/**
 * Record the delivery, then write, in the order the writes to this agent began
 * (services/commandDeliveryOrder.ts): each waits until the one before it was
 * written or given up. A command is given up when Redis does not take its record
 * in time (counted and logged there), or when its deadline passed or its
 * connection ended in that wait. It arrives later, with a heartbeat as a rule, so
 * those of its group already waiting behind it go to the heartbeat, also when they
 * were to go out on the socket that took its place: written now, they would reach
 * the agent before it. Commands that only read hold up nothing.
 *
 * A re-send (`only`) gives nothing back: its row stays `sent` whatever becomes
 * of it. So it holds up nothing. Nor does a command that was given back hold it
 * up: that one was queued after it, and the agent has already disowned the
 * re-sent command, so there is no second chance for it.
 */
function recordThenWrite(
  agentId: string,
  conn: ActiveAgentConnection,
  command: AgentCommand,
  claimedAt: Date,
  { stillWanted, only }: LocalWriteOptions,
): Promise<LocalCommandWrite> {
  if (!only && deliveryHeld(agentId, command)) {
    countWithheldDelivery();
    return Promise.resolve('not_recorded');
  }
  // The record names this connection's session. A socket that took its place has its own.
  const gone = (): 'superseded' | 'not_connected' | null => {
    if (conn.superseded) return 'superseded';
    return activeConnections.get(agentId) !== conn || !isSocketOpen(conn) ? 'not_connected' : null;
  };
  return inDeliveryTurn(agentId, command, async ({ ahead, giveBack }): Promise<LocalCommandWrite> => {
    const recorded = await recordSocketDelivery(agentId, conn, command, claimedAt);
    const behindGivenBack = (await ahead) === true;
    if (only) {
      if (behindGivenBack) giveBack(); // for those behind both
      if (!recorded) return 'not_recorded';
      const already = gone();
      if (already) return already;
      if (!(await confirmed(command.id, only.confirm))) return 'withdrawn';
    } else if (behindGivenBack || !recorded) {
      if (recorded) countWithheldDelivery();
      giveBack();
      return 'not_recorded';
    }
    // From here to the write nothing is awaited.
    const why = gone() ?? (stillWanted?.() === false ? 'withdrawn' as const : null);
    if (why) {
      if (!only) giveBack();
      return why;
    }
    return writeAdmittedCommand(agentId, conn, command);
  });
}

async function confirmed(commandId: string, confirm: () => Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gaveUp = false;
  const answer = confirm().catch((err: unknown) => {
    console.error(`[AgentWs] the last check before the re-send of command ${commandId} failed; nothing was sent:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return false;
  });
  // Its write may still go through. The row then says it was re-sent, and ends at its deadline.
  void answer.then((yes) => {
    if (gaveUp && yes) console.error(`[AgentWs] command ${commandId} was marked as re-sent too late to be written; it ends at its deadline`);
  });
  try {
    return await Promise.race([
      answer,
      new Promise<false>((resolve) => { timer = setTimeout(() => { gaveUp = true; resolve(false); }, CONFIRM_WAIT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function recordSocketDelivery(
  agentId: string,
  conn: ActiveAgentConnection,
  command: AgentCommand,
  claimedAt: Date,
): Promise<boolean> {
  const deliveries = [{ id: command.id, ttlMs: commandDeliveryRecordTtlMs(command.type, command.payload), claimedAt }];
  // Without the offer the agent may run a command that its store does not have,
  // so its session cannot say later that it never got it (#14985).
  const sessionId = conn.reconcileOffered ? conn.agentSessionId : null;
  try {
    await recordCommandDeliveries(
      agentId,
      deliveries,
      { sessionId, epoch: conn.presence?.identity.epoch ?? null, transport: 'ws' },
      conn.agentSessionId,
    );
    return true;
  } catch {
    return false;
  }
}

/** The connection a command write to this process would use, or why there is none. */
function connectionForWrite(agentId: string, command: AgentCommand): ActiveAgentConnection | 'superseded' | 'not_connected' {
  assertSocketLocalDispatchAllowed('sendCommandToAgent');
  // Every stop_desktop — End, teardown, revocation — passes through here on
  // the instance that holds the agent's socket (directly, or via the relay
  // worker), which is also the only instance a WebSocket-fallback relay for
  // that agent can live on. Cut that relay now instead of at its next
  // revalidation tick. Synchronous: frames and input stop before the send.
  if (command.type === 'stop_desktop') {
    const stopSessionId = (command.payload as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof stopSessionId === 'string') closeDesktopRelayForStop(stopSessionId);
  }
  const conn = activeConnections.get(agentId);
  if (conn?.superseded) return 'superseded';
  if (!conn || !isSocketOpen(conn)) return 'not_connected';
  return conn;
}

/** The parked and trust gates, then the write. Nothing may be awaited between the caller's connection check and this. */
function writeAdmittedCommand(agentId: string, conn: ActiveAgentConnection, command: AgentCommand): 'refused' | 'written' | 'write_failed' {
  if (commandSendRefusal(conn, command) !== null) return 'refused';
  return writeCommandFrame(agentId, conn, command) ? 'written' : 'write_failed';
}

/**
 * A command is written only to an OPEN socket. The ws library discards a write
 * to a CLOSING or CLOSED socket without an error, so `send` returning says
 * nothing there: the command would be reported sent with nothing written. A
 * closing socket stays mapped until its onClose (a superseded close, a
 * credential close, a pong timeout), so the send paths treat it as the
 * disconnected agent it is about to be.
 */
function isSocketOpen(conn: Pick<ActiveAgentConnection, 'ws'>): boolean {
  return conn.ws.readyState === WS_READY_STATE_OPEN;
}

/**
 * The parked and partner-trust gates of a command write, shared by
 * {@link sendCommandToAgent} and {@link sendCommandToAgentOnce} so the two can
 * never drift. `null` admits the write. In shadow trust mode an untrusted
 * connection is admitted and a capability evaluation is fired, as before.
 */
function commandSendRefusal(conn: ActiveAgentConnection, command: AgentCommand): 'parked' | 'untrusted' | null {
  // A device parked in a holding org receives lifecycle removal only. Checked
  // before trust: no trust state makes other work deliverable to it.
  if (conn.parked && !isParkedDeliverableCommandType(command.type)) {
    return 'parked';
  }

  const mode = partnerTrustMode();
  if (mode !== 'off' && conn.trustState !== 'trusted' && !isLifecycleCommand(command.type)) {
    if (mode === 'enforce') return 'untrusted';
    if (conn.partnerId) {
      void evaluateCapability('device_execute', {
        partnerId: conn.partnerId,
        commandType: command.type,
        detail: { via: 'ws_fast_path' },
      });
    }
  }
  return null;
}

/**
 * Write one command frame to `conn`. `false` when `ws.send` (or the
 * expectation record after it) threw: the socket is evicted, and the frame
 * may have been partly written.
 */
function writeCommandFrame(agentId: string, conn: ActiveAgentConnection, command: AgentCommand): boolean {
  try {
    const json = JSON.stringify(command);
    // Send command directly - agent expects {id, type, payload} at top level
    conn.ws.send(json);
    recordOrphanedResultExpectation(agentId, command);
    return true;
  } catch (error) {
    console.error(`Failed to send command to agent ${agentId.slice(0,12)}:`, error);
    evictAgentSocket(agentId);
    return false;
  }
}

/**
 * The one-shot guarded write (#12956 W03b, D6, B20). Only
 * services/agentCommandRelay.ts's `dispatchClaimedCommandOnce` and the
 * `relay-send-once` consumer call it (oneShotDelivery.contract.test.ts).
 *
 * Every check runs synchronously, against the live connection record,
 * immediately before the write, with nothing awaited in between (the model is
 * {@link disconnectAgentConnection}): the connection exists, it is the bound
 * one (`connectionToken`), the bound deadline has not passed by database
 * time, it passes the same parked and trust gates as
 * {@link sendCommandToAgent}, and, stricter than those gates in every
 * partner-trust mode, its trust state is `trusted`. A failed check is
 * `not_sent` and nothing is written. The binding is never replaced: no
 * fallback to another connection or to `sendCommandToAgent`. (The callers
 * read the presence lease before this, only to refuse a binding whose lease
 * has moved: services/agentCommandOneShotGuard.ts.)
 *
 * A throw from `ws.send` is `could_not_confirm` (a partial write may have
 * happened), with the same eviction `sendCommandToAgent` applies.
 *
 * The deadline is database time. `clock` is one reading of the database clock
 * the caller took before calling; the check bounds database time NOW by that
 * reading plus the local monotonic time elapsed since the read was issued
 * (`databaseTimeUpperBound`), so this process's wall clock never decides it.
 *
 * It makes no delivery record (#14621), so its command can never be shown to
 * have been lost and is never sent a second time.
 *
 * Unlike `sendCommandToAgent`, a `stop_desktop` does not cut the desktop relay
 * here: no one-shot sender sends one.
 */
export function sendCommandToAgentOnce(
  binding: OneShotBinding,
  command: AgentCommand,
  clock: DatabaseClockReading,
): OneShotWriteOutcome {
  assertSocketLocalDispatchAllowed('sendCommandToAgentOnce');
  const notSent = (reason: OneShotNotSentReason): OneShotWriteOutcome => ({ outcome: 'not_sent', reason });
  const conn = activeConnections.get(binding.agentId);
  if (!conn || !isSocketOpen(conn)) return notSent('no_connection');
  if (conn.connectionToken !== binding.connectionToken) return notSent('token_mismatch');
  if (!(databaseTimeUpperBound(clock) < binding.deadlineAt)) return notSent('deadline_passed');
  // Stricter than the shared gate, in every partner-trust mode: an unattended
  // action is written only to a socket whose trust state is `trusted`. A
  // healthy agent's socket is: mode off opens every socket `trusted`, and
  // shadow and enforce carry the partner's state. Checked before the shared
  // gate, so a refused one-shot fires no shadow-mode capability evaluation.
  if (conn.trustState !== 'trusted') return notSent('untrusted');
  const refusal = commandSendRefusal(conn, command);
  if (refusal !== null) return notSent(refusal);
  return writeCommandFrame(binding.agentId, conn, command)
    ? { outcome: 'written' }
    : { outcome: 'could_not_confirm', reason: 'write_threw' };
}

/**
 * Relay a viewer's late ICE candidate to the agent hosting the desktop session
 * (#9182). An id-less frame, not a command: it produces no result and no
 * command journal entry, and agents that predate trickle skip it. Delivered
 * under the same parked/trust gates as a start_desktop, since it only means
 * anything to a session such a start created. Socket-local, like the
 * start_desktop dispatch on the viewer offer route.
 */
export function sendDesktopIceCandidateToAgent(agentId: string, frame: DesktopIceCandidateRelayFrame): boolean {
  assertSocketLocalDispatchAllowed('sendDesktopIceCandidateToAgent');
  const conn = activeConnections.get(agentId);
  if (!conn || conn.parked) {
    return false;
  }
  if (partnerTrustMode() === 'enforce' && conn.trustState !== 'trusted') {
    return false;
  }
  try {
    conn.ws.send(JSON.stringify(frame));
    return true;
  } catch (error) {
    console.error(`Failed to relay ICE candidate to agent ${agentId.slice(0, 12)}:`, error);
    evictAgentSocket(agentId);
    return false;
  }
}

export type AgentWsDisconnectResult = 'closed' | 'close-failed' | 'not-connected';

/**
 * Force-close an agent's active WS connection so it reconnects with a fresh
 * handshake (and re-resolves its orgId/siteId via agentAuth). Use this after
 * any server-side change that invalidates the orgId baked into the live
 * connection — e.g. a cross-org move where every per-message
 * runWithAgentDbAccess call would otherwise keep using the stale orgId for
 * RLS (see preValidatedAgent closure capture in createAgentWsHandlers), or a
 * decommission that must sever the live command channel (#2230).
 *
 * Callers that record the outcome (audit trails) must not collapse
 * 'close-failed' into success: a throwing close() plausibly leaves the
 * channel live, which is exactly what e.g. a decommission needs to know.
 *
 * Finding #4: `activeConnections` holds at most ONE socket per agent (onOpen
 * closes any prior socket before replacing it), so closing
 * `activeConnections.get(agentId)` is authoritative — revocation can never miss
 * a live-but-orphaned socket.
 */
export function disconnectAgent(agentId: string, code: number = 4040, reason: string = 'orgId changed, reconnect required'): AgentWsDisconnectResult {
  const conn = activeConnections.get(agentId);
  if (!conn) return 'not-connected';
  try {
    conn.ws.close(code, reason);
  } catch (error) {
    console.error(`disconnectAgent(${agentId.slice(0,12)}) close threw:`, error);
    captureException(error instanceof Error ? error : new Error(String(error)));
    return 'close-failed';
  }
  // Don't delete from map here — the WS onClose handler does that itself
  // (lines ~1905-1907) and we don't want to race with reconnect logic.
  return 'closed';
}

/**
 * Fenced close for the relay-evict consumer (#4142): close the agent's socket
 * only when it is the exact connection whose presence lease the producer read,
 * i.e. its `connectionToken` matches. A replacement socket (a reconnect after
 * the producer's read) answers `token_mismatch` and stays open. Synchronous by
 * design: nothing awaits between the compare and `close()`, so no reconnect can
 * slip in between them on this process. Outcomes otherwise match
 * {@link disconnectAgent}; the map entry is left to onClose the same way. A
 * throwing `close()` is logged here and reported to Sentry by the relay
 * consumer, once per job, so a fleet sever cannot raise one event per socket.
 */
export function disconnectAgentConnection(
  agentId: string,
  connectionToken: string,
  code: AgentEvictCloseCode,
  reason: string,
): AgentWsDisconnectResult | 'token_mismatch' {
  const conn = activeConnections.get(agentId);
  if (!conn) return 'not-connected';
  if (conn.connectionToken !== connectionToken) return 'token_mismatch';
  try {
    conn.ws.close(code, reason);
  } catch (error) {
    console.error(`disconnectAgentConnection(${agentId.slice(0, 12)}) close threw:`, error);
    return 'close-failed';
  }
  return 'closed';
}

/**
 * Check if an agent is connected via WebSocket
 */
export function isAgentConnected(agentId: string): boolean {
  assertSocketLocalDispatchAllowed('isAgentConnected');
  return activeConnections.has(agentId);
}

/** See routes/liveAgentSocket.ts, its only way in. */
function hasLiveSocket(agentId: string, connectionToken?: string): boolean {
  const conn = activeConnections.get(agentId);
  return conn !== undefined && !conn.superseded && isSocketOpen(conn)
    && (connectionToken === undefined || conn.connectionToken === connectionToken);
}

function liveSocketToken(agentId: string): string | null {
  return hasLiveSocket(agentId) ? activeConnections.get(agentId)!.connectionToken : null;
}

/**
 * Get all connected agent IDs
 */
/**
 * The agent sockets an operator drain may close (#14262): every installed
 * socket that is not already closing itself (superseded or revoked).
 */
export function listDrainableAgentSockets(): Array<Omit<DrainableSocket, 'holdsSessions'>> {
  const sockets: Array<Omit<DrainableSocket, 'holdsSessions'>> = [];
  for (const [agentId, conn] of activeConnections) {
    if (conn.superseded || conn.credentialRevoked) continue;
    const ws = conn.ws;
    sockets.push({ key: conn.connectionToken, agentId, drain: (within) => drainAgentSocket(ws, within) });
  }
  return sockets;
}

/**
 * Marks the socket drained, sends the drain frame (agent/internal/websocket/
 * drain.go), then closes with 1001. `hinted` only when the socket was OPEN and
 * the write did not throw: a frame that may not have left is not counted. A
 * close that throws unmarks the socket (its later close writes offline as
 * usual) and reports `closed: false`, so the drain tries it again.
 */
function drainAgentSocket(ws: WSContext, reconnectWithinMs: number): { hinted: boolean; closed: boolean } {
  drainedSockets.add(ws);
  let hinted = false;
  if (ws.readyState === WS_READY_STATE_OPEN) {
    try {
      ws.send(JSON.stringify({ type: 'drain', reconnectWithinMs, reason: DRAIN_CLOSE_REASON }));
      hinted = true;
    } catch (err) {
      // Closed under us: the close below still runs; the frame is not counted.
      console.warn('[AgentWs] drain frame not written:', err instanceof Error ? err.message : err);
    }
  }
  try {
    ws.close(DRAIN_CLOSE_CODE, DRAIN_CLOSE_REASON);
  } catch (err) {
    drainedSockets.delete(ws);
    console.error('[AgentWs] drain close failed:', err instanceof Error ? err.message : err);
    return { hinted, closed: false };
  }
  return { hinted, closed: true };
}

export function getConnectedAgentIds(): string[] {
  return Array.from(activeConnections.keys());
}

/**
 * Get the count of connected agents
 */
export function getConnectedAgentCount(): number {
  return activeConnections.size;
}

// W07 (#8146): publish the owned-socket count as breeze_agent_ws_connections (spec §3 agent-cost denominator).
registerConnectedAgentSource(getConnectedAgentCount);

/** Sockets per query of the batched re-check. */
export const AGENT_SOCKET_REVALIDATE_BATCH = 500;
/**
 * Batches of one pass that run side by side (#14299). Each holds one permit of
 * the background lane; one that timed out can hold its connection for one more
 * AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS, so a pass uses at most twice this many
 * connections of the pool, and only while Postgres does not answer.
 *
 * A batch ends within AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS, so a pass over N
 * batches ends within ceil(N / this) times that, plus one more for the read of
 * the partners' trust: 14,000 sockets in one process fit into the 30 s between
 * two passes even when every read times out.
 */
export const AGENT_SOCKET_REVALIDATE_CONCURRENCY = 2;

export interface AgentSocketRevalidation {
  /** Sockets closed: a denial (4001) or an identity change (4040). */
  closed: number;
  /** Queries by result. A `timeout` or `failed` one closed nothing (#8838). */
  batches: { checked: number; timeout: number; failed: number };
}

const AGENT_SOCKET_BATCH_EXPIRED = Symbol('agent socket re-check batch deadline');

/**
 * The rows of one query of the re-check, or AGENT_SOCKET_BATCH_EXPIRED when they did not
 * arrive within AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS, counted from here: waiting
 * for a connection included. The same limit is the transaction's
 * `statement_timeout`, counted by Postgres from the query's own start, so a
 * query that outlives the deadline is cancelled and its connection is back in
 * the pool at most one more limit later. A connection that arrives after the
 * deadline is given back without a query.
 */
async function readForRecheck<T>(query: () => Promise<T[]>): Promise<T[] | typeof AGENT_SOCKET_BATCH_EXPIRED> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof AGENT_SOCKET_BATCH_EXPIRED>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve(AGENT_SOCKET_BATCH_EXPIRED);
    }, AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS);
  });
  const read = runWithPoolLane('background', () => runOutsideDbContext(() =>
    withDbAccessContext(
      systemDbAccessContext('agentWs.socketRecheck'),
      async () => (expired ? [] : query()),
      { statementTimeoutMs: AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS },
    )));
  try {
    return await Promise.race([read, deadline]);
  } catch (err) {
    if (isStatementTimeoutError(err)) return AGENT_SOCKET_BATCH_EXPIRED;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const readAuthorizationBatch = (agentIds: string[]) => readForRecheck(async () => db
  .select({ ...agentAuthorizationColumns(), agentId: devices.agentId })
  .from(devices)
  .where(inArray(devices.agentId, agentIds)));

/**
 * Bring the partner trust that each socket carries in line with the database.
 * A change is announced over Redis (`handleTrustChanged`); this is what finds
 * one whose announcement was lost, or that was made while this process had no
 * subscription. One query for the whole process, whatever the number of
 * sockets, and none with the trust mode off.
 *
 * Rule: only an answer of the database changes a socket. A failed or late read
 * leaves every socket as it is, so it neither cuts off a trusted device nor
 * trusts one that was not; the next check is 30 seconds away. A partner that
 * the database does not know reads as restricted, as at the handshake. A socket
 * that got an announcement while the query ran keeps what that one said.
 */
async function refreshLocalPartnerTrust(): Promise<void> {
  if (partnerTrustMode() === 'off') return;
  const sockets = [...activeConnections.values()].flatMap((conn) => {
    const partnerId = trustPartnerOf(conn);
    return partnerId && conn.credentialTokenHash !== undefined && isSocketOpen(conn)
      ? [{ conn, partnerId, announcements: conn.trustAnnouncements }]
      : [];
  });
  if (sockets.length === 0) return;
  let rows: Awaited<ReturnType<typeof readForRecheck<{ id: string; trustState: PartnerTrustState }>>>;
  try {
    const partnerIds = [...new Set(sockets.map(({ partnerId }) => partnerId))];
    rows = await readForRecheck(async () => db
      .select({ id: partners.id, trustState: partners.trustState })
      .from(partners)
      .where(inArray(partners.id, partnerIds)));
  } catch (err) {
    console.error('[AgentWs] partner trust re-check failed; every socket keeps its state:', err);
    return;
  }
  if (rows === AGENT_SOCKET_BATCH_EXPIRED) {
    console.error('[AgentWs] partner trust re-check timed out; every socket keeps its state');
    return;
  }
  const trustOf = new Map(rows.map((row) => [row.id, row.trustState]));
  let changed = 0;
  for (const { conn, partnerId, announcements } of sockets) {
    const trustState = trustOf.get(partnerId) ?? 'restricted';
    if (conn.trustAnnouncements !== announcements || conn.trustState === trustState) continue;
    conn.trustState = trustState;
    conn.partnerId = partnerId;
    changed += 1;
  }
  if (changed > 0) console.warn(`[AgentWs] partner trust re-check corrected ${changed} socket(s)`);
}

/**
 * #13656 W2c: re-check every socket this process holds against its device row,
 * one query per {@link AGENT_SOCKET_REVALIDATE_BATCH} sockets, by the rule the
 * per-frame re-check applies ({@link isAgentDeviceStillAuthorized}).
 *
 * This bounds a revocation in wall-clock time, without the agent sending a
 * frame and without Redis: a socket whose credential was revoked, whose device
 * left service, whose tenant left active or whose device moved is closed here
 * when nothing closed it sooner (for example a disconnect another API process
 * broadcast and this one missed). A denial closes 4001 and an identity change
 * 4040, as the per-frame re-check closes them. A batch the DB did not answer
 * in time closes nothing and does not hold up the next one. Only production
 * sockets (those that carry a credential hash) are checked, those still opening
 * included. A socket that a denial could not close (its `close()` threw) is
 * still open and is tried again. `stopped` ends the pass before its next batch.
 * Run every 30 s by services/agentSocketRecheck.ts, never on a request path.
 * Never rejects.
 */
export async function revalidateLocalAgentSockets(stopped: () => boolean = () => false): Promise<AgentSocketRevalidation> {
  await refreshLocalPartnerTrust();
  const sockets = [
    ...[...activeConnections]
      .filter(([, conn]) => conn.credentialTokenHash !== undefined && isSocketOpen(conn))
      .map(([agentId, conn]) => ({ agentId, conn, opening: null })),
    ...[...openingSockets]
      .filter((socket) => isSocketOpen(socket))
      .map((socket) => ({ agentId: socket.agentId, conn: null, opening: socket })),
  ];
  const outcome: AgentSocketRevalidation = { closed: 0, batches: { checked: 0, timeout: 0, failed: 0 } };
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < sockets.length && !stopped()) {
      const batch = sockets.slice(next, next + AGENT_SOCKET_REVALIDATE_BATCH);
      next += AGENT_SOCKET_REVALIDATE_BATCH;
      await revalidateBatch(batch, outcome);
    }
  };
  await Promise.all(Array.from({ length: AGENT_SOCKET_REVALIDATE_CONCURRENCY }, run));
  return outcome;
}

type RevalidatedSocket = { agentId: string } & (
  | { conn: ActiveAgentConnection; opening: null }
  | { conn: null; opening: OpeningAgentSocket }
);

async function revalidateBatch(batch: RevalidatedSocket[], outcome: AgentSocketRevalidation): Promise<void> {
  let rows: Awaited<ReturnType<typeof readAuthorizationBatch>>;
  try {
    rows = await readAuthorizationBatch(batch.map(({ agentId }) => agentId));
  } catch (err) {
    outcome.batches.failed += 1;
    console.error(`[AgentWs] socket re-check of ${batch.length} socket(s) failed; none closed:`, err);
    return;
  }
  if (rows === AGENT_SOCKET_BATCH_EXPIRED) {
    outcome.batches.timeout += 1;
    console.error(`[AgentWs] socket re-check of ${batch.length} socket(s) timed out; none closed`);
    return;
  }
  outcome.batches.checked += 1;
  const byAgent = new Map(rows.map((row) => [row.agentId, row]));
  for (const { agentId, conn, opening } of batch) {
    try {
      if (opening) {
        // Installed meanwhile: it is the same socket, and the answer holds for it.
        if (!openingSockets.has(opening) && activeConnections.get(agentId)?.ws !== opening.ws) continue;
        const decision = decideAgentAuthorization(byAgent.get(agentId), opening.credentialTokenHash, opening.identity);
        if (decision !== 'denied' && decision !== 'identity_changed') continue;
        opening.end(decision);
        outcome.closed += 1;
        continue;
      }
      // Closed or replaced while the query ran: the new socket was admitted on its own.
      if (activeConnections.get(agentId) !== conn || !isSocketOpen(conn)) continue;
      // Already revoked and still open: the close that should have ended it threw.
      const decision = conn.credentialRevoked
        ? 'denied'
        : decideAgentAuthorization(byAgent.get(agentId), conn.credentialTokenHash, conn.identity);
      if (decision !== 'denied' && decision !== 'identity_changed') continue;
      const denied = decision === 'denied';
      if (!conn.credentialRevoked) recordAgentWsCredentialClose(denied ? 'denied' : 'identity_changed');
      // Before the close: a frame that still arrives is refused.
      if (denied) conn.credentialRevoked = true;
      conn.ws.close(
        denied ? AGENT_CREDENTIAL_DENIED_CLOSE_CODE : AGENT_IDENTITY_CHANGED_CLOSE_CODE,
        denied ? AGENT_CREDENTIAL_DENIED_CLOSE_REASON : AGENT_IDENTITY_CHANGED_CLOSE_REASON,
      );
      outcome.closed += 1;
    } catch (err) {
      console.error(`[AgentWs] socket re-check close failed for ${agentId.slice(0, 12)}; the next pass tries again:`, err);
    }
  }
}

// #13656 W2c: services/agentRouting.ts closes this process's sockets, and
// with one API process writes to them (W2b), through this registration,
// synchronously (services/localAgentSockets.ts).
registerLocalAgentSockets({
  isAgentConnected,
  hasLiveSocket,
  liveSocketToken,
  sendCommandToAgent,
  writeCommandToLocalSocket,
  disconnectAgent,
  disconnectAgentCredentialGeneration,
  getAgentPresenceEpoch,
  revalidateLocalAgentSockets,
});

/**
 * Broadcast a message to all connected agents
 */
export function broadcastToAgents(
  message: Record<string, unknown>,
  filter?: (agentId: string) => boolean
): number {
  let sent = 0;
  const payload = JSON.stringify(message);

  for (const [agentId, conn] of activeConnections) {
    if (filter && !filter(agentId)) {
      continue;
    }

    try {
      conn.ws.send(payload);
      sent++;
    } catch (error) {
      console.error(`Failed to broadcast to agent ${agentId}:`, error);
      evictAgentSocket(agentId);
    }
  }

  return sent;
}
