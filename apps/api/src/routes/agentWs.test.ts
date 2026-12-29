import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resetUnmatchedBackupProgressCache } from '../services/backupProgress';
import { createHash, randomUUID } from 'node:crypto';

// #3409 PR4a: sealing a secret envelope requires v3 (AAD-bound) encryption,
// which only happens when a key id and keyring are configured. Set before the
// secretCrypto import so the module sees them.
process.env.APP_ENCRYPTION_KEY_ID = 'current';
process.env.APP_ENCRYPTION_KEYRING = JSON.stringify({ current: 'current-key-material' });
import { and, eq, inArray, notInArray } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const updateRestoreJobFromResultMock = vi.fn().mockResolvedValue(true);
const applyCommandAutomationTerminalMock = vi.fn().mockResolvedValue(true);
const applyAutomationActionTerminalMock = vi.fn().mockResolvedValue(true);

const { recordPamActuationResultMock } = vi.hoisted(() => ({
  recordPamActuationResultMock: vi.fn(),
}));

vi.mock('../services/pamActuationResult', async (importOriginal) => {
  const original = await importOriginal<typeof import('../services/pamActuationResult')>();
  return { ...original, recordPamActuationResult: recordPamActuationResultMock };
});

const { requestStatusTransitionReevaluationMock } = vi.hoisted(() => ({
  requestStatusTransitionReevaluationMock: vi.fn(),
}));
vi.mock('../jobs/deviceGroupJobs', async (importOriginal) => {
  const original = await importOriginal<typeof import('../jobs/deviceGroupJobs')>();
  return { ...original, requestStatusTransitionReevaluation: requestStatusTransitionReevaluationMock };
});

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  db: {
    select: vi.fn(),
    update: vi.fn()
  },
  withSystemDbAccessContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn((_ctx: any, fn: any) => fn()),
  withDbTransaction: vi.fn((fn: any) => fn()),
  withDbTransactionIfHeld: vi.fn((fn: any) => fn()),
}));

// #6354 W02: the late caller-rejection branch imports the caller leaf module.
const { callerReceiptMock, callerLateDecisionMock } = vi.hoisted(() => ({
  callerReceiptMock: vi.fn(),
  callerLateDecisionMock: vi.fn(),
}));
vi.mock('../services/callerVerification/workstationResult', () => ({
  isCallerNotMe: (stdout: string | undefined, result: unknown) => {
    try {
      const value = stdout !== undefined ? JSON.parse(stdout) : result;
      return (value as { choice?: string } | null)?.choice === 'not_me';
    } catch { return false; }
  },
  persistCallerNotMeReceipt: (...args: unknown[]) => callerReceiptMock(...args),
  handleCallerVerifyResult: (...args: unknown[]) => callerLateDecisionMock(...args),
}));

// #6503: the WS close/error handlers delegate the actual offline transition +
// transition-effects persistence to offlineDetector.ts's transitionDeviceOffline
// (which itself opens a BullMQ queue / hits offlineEffectsStore internals this
// file's mocks don't cover). Mocked at the module boundary like the other
// external-service collaborators below (redis, presence, ...) so every onClose
// test in this file exercises the WIRING (which args agentWs.ts passes) without
// depending on offlineDetector's own internals, which are covered directly by
// jobs/offlineDetector.test.ts.
const { transitionDeviceOfflineMock } = vi.hoisted(() => ({
  transitionDeviceOfflineMock: vi.fn(async () => ({ transitioned: true })),
}));
vi.mock('../jobs/offlineDetector', () => ({
  transitionDeviceOffline: transitionDeviceOfflineMock,
  deviceRowVersion: () => 'row-version',
}));

const { beginOfflineTransitionMock, releaseOfflineWriteMock } = vi.hoisted(() => {
  const releaseOfflineWriteMock = vi.fn();
  return {
    releaseOfflineWriteMock,
    beginOfflineTransitionMock: vi.fn((_event: 'close' | 'error'): (() => void) | null => releaseOfflineWriteMock),
  };
});
vi.mock('../services/admission/admissionRuntime', () => ({
  beginOfflineTransition: beginOfflineTransitionMock,
}));

const { recordDesktopClipboardSummaryMock } = vi.hoisted(() => ({
  recordDesktopClipboardSummaryMock: vi.fn(async () => 'recorded'),
}));
vi.mock('../services/desktopClipboardAudit', () => ({
  recordDesktopClipboardSummary: recordDesktopClipboardSummaryMock,
}));

const { recordDesktopSessionEndedByUserMock } = vi.hoisted(() => ({
  recordDesktopSessionEndedByUserMock: vi.fn(async () => 'recorded'),
}));
vi.mock('../services/desktopUserEnd', () => ({
  recordDesktopSessionEndedByUser: recordDesktopSessionEndedByUserMock,
}));

vi.mock('../db/schema', () => ({
  snmpDevices: { id: 'snmpDevices.id', orgId: 'snmpDevices.orgId', pendingPollId: 'snmpDevices.pendingPollId' },
  // #4673 W02 — validateAgentToken innerJoins organizations to resolve the
  // owning MSP's partnerId; the query is fully mocked at each call site, but
  // the module still evaluates `organizations.partnerId` when building the
  // select projection, so the mock needs the export to exist.
  organizations: {
    id: 'organizations.id',
    partnerId: 'organizations.partnerId',
    type: 'organizations.type',
  },
  devices: {
    id: 'devices.id',
    agentId: 'devices.agentId',
    agentTokenHash: 'devices.agentTokenHash',
    previousTokenHash: 'devices.previousTokenHash',
    previousTokenExpiresAt: 'devices.previousTokenExpiresAt',
    watchdogTokenHash: 'devices.watchdogTokenHash',
    previousWatchdogTokenHash: 'devices.previousWatchdogTokenHash',
    previousWatchdogTokenExpiresAt: 'devices.previousWatchdogTokenExpiresAt',
    orgId: 'devices.orgId',
    status: 'devices.status',
    lastSeenAt: 'devices.lastSeenAt',
    updatedAt: 'devices.updatedAt',
    siteId: 'devices.siteId',
    hostname: 'devices.hostname',
    agentVersion: 'devices.agentVersion',
    isEphemeral: 'devices.isEphemeral'
  },
  supportSessions: {
    deviceId: 'supportSessions.deviceId',
    status: 'supportSessions.status',
  },
  deviceCommands: {
    id: 'deviceCommands.id',
    deviceId: 'deviceCommands.deviceId',
    status: 'deviceCommands.status',
    targetRole: 'deviceCommands.targetRole',
  },
  discoveryJobs: {
    id: 'discoveryJobs.id',
    orgId: 'discoveryJobs.orgId',
    siteId: 'discoveryJobs.siteId',
    agentId: 'discoveryJobs.agentId',
  },
  remoteSessions: {
    id: 'remoteSessions.id',
    deviceId: 'remoteSessions.deviceId',
    status: 'remoteSessions.status',
    // #5300: the peer-disconnect handler references this inside a
    // sql`COALESCE(...)` fragment to only fill errorMessage when empty.
    errorMessage: 'remoteSessions.errorMessage',
    desktopStartCommandId: 'remoteSessions.desktopStartCommandId',
    desktopPromptMode: 'remoteSessions.desktopPromptMode',
  },
  // The delivery-epoch suites drive the REAL terminalWs (see the './terminalWs'
  // mock below), which reaches for these alongside remoteSessions/devices.
  users: { id: 'users.id', status: 'users.status' },
  organizationUsers: {},
  partnerUsers: {},
  permissions: {},
  rolePermissions: {},
  tunnelSessions: {
    id: 'tunnelSessions.id',
    deviceId: 'tunnelSessions.deviceId',
    status: 'tunnelSessions.status',
    errorMessage: 'tunnelSessions.errorMessage',
    endedAt: 'tunnelSessions.endedAt',
  },
  scriptExecutions: {
    id: 'scriptExecutions.id',
    deviceId: 'scriptExecutions.deviceId',
    status: 'scriptExecutions.status',
    scriptId: 'scriptExecutions.scriptId',
  },
  scriptExecutionBatches: {
    id: 'scriptExecutionBatches.id',
    scriptId: 'scriptExecutionBatches.scriptId',
    devicesCompleted: 'scriptExecutionBatches.devicesCompleted',
    devicesFailed: 'scriptExecutionBatches.devicesFailed',
  },
  backupJobs: {},
  // Real services/backupProgress.ts and services/backupResultPersistence.ts run
  // in these tests and import these two from ../db/schema, so the mock must
  // provide them (otherwise inArray(status, undefined) throws mid-handler).
  IN_FLIGHT_BACKUP_JOB_STATUSES: ['pending', 'running'] as const,
  STALE_BACKUP_REAP_MARKER: '[stale-backup-reaper]',
  restoreJobs: {
    id: 'restoreJobs.id',
    commandId: 'restoreJobs.commandId',
    deviceId: 'restoreJobs.deviceId',
    restoreType: 'restoreJobs.restoreType',
    status: 'restoreJobs.status',
    targetConfig: 'restoreJobs.targetConfig',
  },
  patchPolicies: {},
  alertRules: {},
  backupConfigs: {},
  securityPolicies: {},
  automationPolicies: {},
  maintenanceWindows: {},
  softwarePolicies: {},
  sensitiveDataPolicies: {},
  peripheralPolicies: {},
  // Security remediation Wave 5, Task 6 — services/agentCertificateBinding.ts
  // (imported transitively via validateAgentToken) reads this table.
  deviceMtlsCertificates: {
    deviceId: 'deviceMtlsCertificates.deviceId',
    state: 'deviceMtlsCertificates.state',
    serialNumber: 'deviceMtlsCertificates.serialNumber',
    createdAt: 'deviceMtlsCertificates.createdAt',
  },
}));

// Security remediation Wave 5, Task 6 — validateAgentToken now calls
// enforceAgentCertificateBinding, which resolves the certificate-assertion
// trust gate via trustsForwardedHeadersFrom. This file's real (unmocked)
// terminalWs/tunnelWs/etc. chain also pulls getTrustedClientIp and friends
// from the SAME module, so this must stay a partial mock (importOriginal)
// rather than replacing the whole module — a full replacement here would be
// the "missing mock export = suite-wide import failure" trap.
vi.mock('../services/clientIp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/clientIp')>();
  return { ...actual, trustsForwardedHeadersFrom: vi.fn(() => false) };
});

// terminalWs is only PARTIALLY mocked. The late-`terminal_start`-failure
// regressions have to resolve a failure against the exact connection
// generation that issued the start, which lives in terminalWs's real session
// map — a hand-rolled stub cannot express "generation 1 is gone, generation 2
// owns this session id now". So the real module is loaded and only the two
// functions agentWs calls into are spied, keeping every existing call-arg
// assertion in this file working unchanged. `terminalWsReal` hands the genuine
// implementations back to the suites that want real behaviour.
const terminalWsReal = vi.hoisted(() => ({}) as {
  getActiveTerminalSession: typeof import('./terminalWs').getActiveTerminalSession;
  handleTerminalOutput: typeof import('./terminalWs').handleTerminalOutput;
});

vi.mock('./terminalWs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./terminalWs')>();
  terminalWsReal.getActiveTerminalSession = actual.getActiveTerminalSession;
  terminalWsReal.handleTerminalOutput = actual.handleTerminalOutput;
  return {
    ...actual,
    handleTerminalOutput: vi.fn(),
    getActiveTerminalSession: vi.fn(),
    unregisterTerminalOutputCallback: vi.fn()
  };
});

// Pulled in by the real terminalWs; mocked so its onOpen is drivable without
// Redis, a real ticket store, or the configuration-policy graph.
vi.mock('../services/remoteSessionAuth', () => ({ consumeWsTicket: vi.fn() }));

vi.mock('../services/remoteAccessPolicy', () => ({
  checkRemoteAccess: vi.fn(async () => ({ allowed: true })),
}));

vi.mock('./desktopWs', () => ({
  handleDesktopFrame: vi.fn(),
  isDesktopSessionOwnedByAgent: vi.fn(() => true),
  settleDesktopStreamStart: vi.fn(),
  closeDesktopRelayForStop: vi.fn(),
}));

vi.mock('./tunnelWs', () => ({
  handleTunnelDataFromAgent: vi.fn(),
  isTunnelOwnedByAgent: vi.fn(() => true),
  registerTunnelOwnership: vi.fn(),
}));

vi.mock('../services/remoteSessionTeardown', () => ({ teardownDisconnectedTunnels: vi.fn(async () => {}) }));
vi.mock('./agentMoveTeardown', () => ({ agentSocketEnded: vi.fn(), endRemoteSessionsOnAgentMove: vi.fn() }));
vi.mock('../services/agentReconnectGrace', () => ({ agentReconnectedHere: vi.fn(), agentOnlineWriteSettled: vi.fn() }));
vi.mock('../services/agentStopDelivery', () => ({ deliverAgentStopUntilTaken: vi.fn(), noteAgentStopAnswer: vi.fn(() => false) }));
vi.mock('./tunnelRelayState', () => ({
  endTunnelWithoutViewer: vi.fn(async () => false),
  releaseTunnelRelayState: vi.fn(() => true),
  noteTunnelAgentDisconnected: vi.fn(),
  noteTunnelAgentReconnected: vi.fn(),
}));

vi.mock('../jobs/discoveryWorker', () => ({
  enqueueDiscoveryResults: vi.fn()
}));

// Learned networks (#12369 W03a): discovery results are verified under the site lock. Lock a no-op; the verifier
// accepts (an unrestricted result on a site that is not gated) unless a test says otherwise.
vi.mock('../services/learnedNetworks/siteLock', () => ({ lockSitesForNetworkGate: vi.fn(async () => {}) }));
vi.mock('../services/learnedNetworks/verify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/learnedNetworks/verify')>()),
  verifyDiscoveryResult: vi.fn(async () => ({ ok: true, networkId: null })),
}));

vi.mock('../jobs/snmpWorker', () => ({
  enqueueSnmpPollResults: vi.fn()
}));

vi.mock('../jobs/monitorWorker', () => ({
  enqueueMonitorCheckResult: vi.fn(),
  recordMonitorCheckResult: vi.fn()
}));

vi.mock('../services/redis', () => ({
  isRedisAvailable: vi.fn(() => false),
  getRedis: vi.fn(() => null)
}));

vi.mock('../config/partnerTrustMode', () => ({
  partnerTrustMode: vi.fn(() => 'off'),
}));

vi.mock('../services/partnerTrust', () => ({
  evaluateCapability: vi.fn(async () => ({ allow: true })),
  isLifecycleCommand: vi.fn((type: string) => type === 'self_uninstall'),
  loadTrustState: vi.fn(async () => ({ trustState: 'trusted', probationEnrollments: 0 })),
  partnerIdForDevice: vi.fn(async () => 'p1'),
}));

// Wave 3.5b (#4084) / #13656 W2a: the two Redis calls of the presence
// lifecycle; services/agentSocketPresence.ts itself runs for real. Defaults are
// chosen so every OTHER describe block in this file, which never asserts on
// presence, sees harmless behaviour: a socket's first write creates its lease,
// later ones refresh it, and a release succeeds (so the close and error
// handlers still write the device offline).
const { presenceRenewMock, presenceReleaseMock, presenceEpochMock } = vi.hoisted(() => {
  type Socket = { connectionToken: string; acceptedAt: number; epoch: number | null };
  type Write = { result: 'created' | 'refreshed'; since: number } | { result: 'superseded' | 'error' };
  const since = new Map<string, number>();
  return {
    presenceRenewMock: vi.fn(async (_agentId: string, _instanceId: string, socket: Socket): Promise<Write> => {
      const known = since.get(socket.connectionToken);
      if (known !== undefined) return { result: 'refreshed', since: known };
      since.set(socket.connectionToken, since.size + 1);
      return { result: 'created', since: since.size };
    }),
    presenceReleaseMock: vi.fn(async (_agentId: string, _socket: Socket): Promise<string> => 'released'),
    presenceEpochMock: vi.fn(async (_socket: Socket): Promise<void> => undefined),
  };
});
vi.mock('../services/agentPresence', async (importOriginal) => ({
  acceptAgentSocket: (await importOriginal<typeof import('../services/agentPresence')>()).acceptAgentSocket,
  fixAgentPresenceEpoch: presenceEpochMock,
  writeAgentPresenceFenced: presenceRenewMock,
  releaseAgentPresence: presenceReleaseMock,
  readAgentPresence: vi.fn(async () => null),
}));

// #10542: the peer-drop reconnect hold. Default (and after resetAllMocks):
// undefined, i.e. not 'held', so every other suite sees the immediate end.
vi.mock('../services/desktopReconnectGrace', () => ({
  DESKTOP_RECONNECT_GRACE_MS: 20_000,
  holdDesktopPeerDropForReconnect: vi.fn(async () => 'end_now'),
  endHeldDesktopSessionNow: vi.fn(async () => false),
}));

vi.mock('../services/viewerTokenRevocation', () => ({
  revokeViewerSession: vi.fn(async () => undefined),
  // The real terminalWs ping loop consults this; never revoked in these suites.
  isViewerSessionRevoked: vi.fn(async () => false),
}));

vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn().mockResolvedValue({ allowed: true, remaining: 5, resetAt: new Date() })
}));

vi.mock('../services/eventBus', () => ({
  publishEvent: vi.fn().mockResolvedValue('event-id'),
}));

vi.mock('./backup/verificationService', () => ({
  processBackupVerificationResult: vi.fn(),
}));

vi.mock('../services/restoreResultPersistence', () => ({
  updateRestoreJobByCommandId: vi.fn(),
  updateRestoreJobFromResult: vi.fn((...args: unknown[]) => updateRestoreJobFromResultMock(...(args as []))),
}));

vi.mock('../services/automationTerminalEvidence', () => ({
  applyCommandAutomationTerminal: (...args: unknown[]) =>
    applyCommandAutomationTerminalMock(...(args as [])),
}));

vi.mock('../services/automationActionResults', () => ({
  applyAutomationActionTerminal: (...args: unknown[]) =>
    applyAutomationActionTerminalMock(...(args as [])),
}));

// Keep the real software result module exports while mocking reconciliation.
vi.mock('../services/remoteDesktopIceTrickle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/remoteDesktopIceTrickle')>();
  return {
    ...actual,
    appendAgentIceCandidate: vi.fn(),
  };
});
vi.mock('../services/commandProgress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/commandProgress')>();
  return {
    ...actual,
    applyCommandProgress: vi.fn(),
  };
});
vi.mock('../services/softwareDeploymentResult', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/softwareDeploymentResult')>();
  return {
    ...actual,
    applySoftwareInstallResult: vi.fn(),
    reconcileSoftwareInstallResult: vi.fn(),
  };
});

// #14640 W1: software_uninstall results reach the compliance row over the
// socket too. Only the result handler is replaced; the rest of the module is real.
vi.mock('./agents/helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agents/helpers')>();
  return {
    ...actual,
    handleSoftwareRemediationCommandResult: vi.fn(),
  };
});

vi.mock('../services/auditService', () => ({
  createAuditLogAsync: vi.fn().mockResolvedValue(undefined),
  createAuditLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/auditEvents', () => ({
  ANONYMOUS_ACTOR_ID: '00000000-0000-0000-0000-000000000000',
  writeAuditEvent: vi.fn(),
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
}));

vi.mock('../services/tenantStatus', async () => {
  // The tenant rule itself is pure: the real functions, as plain functions so
  // vi.resetAllMocks() in a describe's beforeEach cannot blank them.
  const actual = await vi.importActual<typeof import('../services/tenantStatus')>('../services/tenantStatus');
  return {
    getAgentTenantState: vi.fn(async () => 'active'),
    agentTenantStateFromRow: actual.agentTenantStateFromRow,
    isTenantStateActive: actual.isTenantStateActive,
  };
});

vi.mock('../services/commandDispatch', () => ({
  claimPendingCommandForDelivery: vi.fn(),
  releaseClaimedCommandDelivery: vi.fn(),
  claimPendingCommandsForDevice: vi.fn(async () => []),
}));

// Task 7 backup-result guard-ordering tests exercise the REAL
// services/backupProgress.ts predicates/appliers (unit-tested separately in
// backupProgress.test.ts) through the agentWs message-handling path, so only
// the Redis-backed expectation service and the DB-writing job-completion
// persister are mocked here — everything else in the guard chain is real.
vi.mock('../services/agentWorkExpectation', () => ({
  checkDispatchedExpectation: vi.fn(),
  claimConsumeOnce: vi.fn(),
  consumeDispatchedExpectation: vi.fn(),
  recordDispatchedExpectation: vi.fn(),
  releaseConsumeOnce: vi.fn(),
  refreshDispatchedExpectation: vi.fn(),
}));

// #3000: the Redis-available branch of the backup-result handler enqueues
// instead of persisting inline. Mocked so both transports can be asserted —
// previously the queued branch had no coverage at all.
vi.mock('../jobs/backupCatchUp', () => ({
  deviceHasBackupCatchUp: vi.fn(() => 'has-backup-catch-up'),
  dispatchBackupCatchUpJobs: vi.fn(async () => 0),
}));

vi.mock('../jobs/backupEnqueue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../jobs/backupEnqueue')>();
  return {
    ...actual,
    enqueueBackupResults: vi.fn(async () => 'queued-job-1'),
  };
});

vi.mock('../services/backupResultPersistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/backupResultPersistence')>();
  return {
    ...actual,
    applyBackupCommandResultToJob: vi.fn(),
  };
});

// BREEZE-X: only captureMessage is replaced — dbWriteExpectingRows calls it on
// the 0-row CAS branch and this file drives the real helper. Everything else in
// services/sentry (captureException, the request-scope helpers) stays real, so
// this must be a partial mock.
const renewRevocationLeaseMock = vi.fn<() => Promise<Record<string, unknown>>>(async () => ({
  status: 'renewed', expiresAt: 111, hardDeadline: 222, renewEverySec: 25, graceSec: 90,
}));
vi.mock('../services/remoteRevocationLease', () => ({
  renewRevocationLease: (...a: unknown[]) => renewRevocationLeaseMock(...(a as [])),
}));

// #4757 W06: the restore-point ledger ingest, mocked at the module boundary
// (its own behaviour is covered in services/restorePointIngest.test.ts). Never
// called for a result without a `restorePoint` key.
const { ingestRestorePointOutcomeMock } = vi.hoisted(() => ({
  ingestRestorePointOutcomeMock: vi.fn(),
}));
vi.mock('../services/restorePointIngest', () => ({
  ingestRestorePointOutcome: ingestRestorePointOutcomeMock,
}));
vi.mock('../services/sentry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/sentry')>();
  // captureException is also stubbed (#5128 review round 2): the generic
  // software_install reconcile branch must REPORT a reconcile failure rather
  // than rethrow it into the socket handler, and that is only assertable with
  // a spy. The real implementation is a no-op without a Sentry DSN anyway.
  return { ...actual, captureMessage: vi.fn(), captureException: vi.fn() };
});

import { agentSocketEnded, endRemoteSessionsOnAgentMove } from './agentMoveTeardown';
import { agentOnlineWriteSettled, agentReconnectedHere } from '../services/agentReconnectGrace';
import { deliverAgentStopUntilTaken, noteAgentStopAnswer } from '../services/agentStopDelivery';
import { localAgentSockets } from '../services/localAgentSockets';
import { holdsLiveAgentSocket } from './liveAgentSocket';
import { db, runOutsideDbContext, withSystemDbAccessContext, withDbAccessContext } from '../db';
import { getPoolLaneStore, type PoolLaneStore } from '../db/poolLane';
import { devices, deviceCommands, discoveryJobs, scriptExecutions, supportSessions, tunnelSessions } from '../db/schema';
import { captureException, captureMessage } from '../services/sentry';
import { dispatchBackupCatchUpJobs } from '../jobs/backupCatchUp';
import {
  createAgentWsHandlers,
  createAgentWsRoutes,
  findAgentSocketByToken,
  getAgentPresenceEpoch,
  AGENT_LEASE_SUPERSEDED_CLOSE_CODE,
  AGENT_LEASE_SUPERSEDED_CLOSE_REASON,
  validateAgentToken,
  disconnectAgent,
  disconnectAgentConnection,
  disconnectAgentCredentialGeneration,
  isAgentConnected,
  sendCommandToAgent,
  handleTrustChanged,
  handleAgentCredentialRevocation,
  publishAgentCredentialRevocation,
  registerConnection,
  isAgentDeviceStillAuthorized,
  processOrphanedCommandResult,
  __resetCrossTenantDropsForTest,
  AGENT_WS_CAPABILITIES,
  sendDesktopIceCandidateToAgent,
  AGENT_CREDENTIAL_RECHECK_TTL_MS,
  AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS,
  AGENT_CREDENTIAL_RECHECK_GRACE_MS,
  AGENT_CREDENTIAL_RECHECK_UNKNOWN_RETRY_MS,
  AGENT_CREDENTIAL_SUBSCRIBE_TIMEOUT_MS,
  AGENT_IDENTITY_CHANGED_CLOSE_CODE,
  AGENT_IDENTITY_CHANGED_CLOSE_REASON,
  MISSING_BEARER_WARN_MAX_TRACKED,
  __missingBearerWarnStateSizeForTests,
  __resetMissingBearerWarnStateForTests,
  listDrainableAgentSockets,
} from './agentWs';
import { metricsRegistry } from '../services/metricsRegistry';
import { sendCommandToAgentAwaitResult } from '../services/agentCommandAwait';
import { applyCommandProgress, COMMAND_PROGRESS_CAPABILITY } from '../services/commandProgress';
import { appendAgentIceCandidate, DESKTOP_ICE_TRICKLE_CAPABILITY } from '../services/remoteDesktopIceTrickle';
import { dispatchCommandToAgent } from '../services/agentCommandRelay';
import {
  applySoftwareInstallResult,
  reconcileSoftwareInstallResult,
} from '../services/softwareDeploymentResult';
import { handleSoftwareRemediationCommandResult } from './agents/helpers';
import { getRedis, isRedisAvailable } from '../services/redis';
import { orphanedResultExpectationKey } from '../services/orphanedResultExpectations';
import { openServerSealedGrant } from '../services/serverSealedGrant';
import { MAX_AGENT_COMMAND_ID_LENGTH } from './agents/schemas';
import { BACKUP_SNAPSHOT_ID_MAX_LENGTH } from '../db/schema/backupConstants';
import { partnerTrustMode } from '../config/partnerTrustMode';
import {
  evaluateCapability,
  loadTrustState,
  partnerIdForDevice,
} from '../services/partnerTrust';
import { acceptAgentSocket } from '../services/agentPresence';
import { AGENT_PRESENCE_LEASE_WAIT_MS } from '../services/agentSocketPresence';
import { INSTANCE_ID } from '../services/instanceIdentity';
import { checkAgentCertificateBinding } from '../services/agentCertificateBinding';
import { claimPendingCommandsForDevice } from '../services/commandDispatch';
import { writeAuditEvent } from '../services/auditEvents';
import { getAgentTenantState } from '../services/tenantStatus';
import { enqueueDiscoveryResults } from '../jobs/discoveryWorker';
import { verifyDiscoveryResult } from '../services/learnedNetworks/verify';
import { lockSitesForNetworkGate } from '../services/learnedNetworks/siteLock';
import { GATE_FAILURE_MESSAGES } from '../services/learnedNetworks/messages';
import { enqueueSnmpPollResults } from '../jobs/snmpWorker';
import { enqueueMonitorCheckResult } from '../jobs/monitorWorker';
import {
  getActiveTerminalSession,
  handleTerminalOutput,
  createTerminalWsRoutes,
  __createTerminalSharedLeasesForTest,
  __resetTerminalWsForTest,
} from './terminalWs';
import { consumeWsTicket } from '../services/remoteSessionAuth';
import { createAuditLogAsync } from '../services/auditService';
import { handleTunnelDataFromAgent, isTunnelOwnedByAgent, registerTunnelOwnership } from './tunnelWs';
import { teardownDisconnectedTunnels } from '../services/remoteSessionTeardown';
import {
  endTunnelWithoutViewer,
  noteTunnelAgentDisconnected,
  noteTunnelAgentReconnected,
  releaseTunnelRelayState,
} from './tunnelRelayState';
import { handleDesktopFrame, settleDesktopStreamStart, closeDesktopRelayForStop, isDesktopSessionOwnedByAgent } from './desktopWs';
import { processBackupVerificationResult } from './backup/verificationService';
import { updateRestoreJobFromResult } from '../services/restoreResultPersistence';
import { rateLimiter } from '../services/rate-limit';
import { revokeViewerSession } from '../services/viewerTokenRevocation';
import { endHeldDesktopSessionNow, holdDesktopPeerDropForReconnect } from '../services/desktopReconnectGrace';
import { publishEvent } from '../services/eventBus';
import {
  checkDispatchedExpectation,
  consumeDispatchedExpectation,
  refreshDispatchedExpectation,
} from '../services/agentWorkExpectation';
import { applyBackupCommandResultToJob } from '../services/backupResultPersistence';
import { BACKUP_QUEUE_ACK_RESULT_STATUS, RESULT_PROCESSING_FAILED_RESULT_STATUS } from '../services/commandResultAcceptance';
import { enqueueBackupResults } from '../jobs/backupEnqueue';
import { encryptSensitivePayloadFields } from '../services/sensitiveCommandPayload';
import { resetAgentUpdateStatusCoalescerForTests } from '../services/agentUpdateStatusCoalescer';

// `readyState` as the ws library reports it: 1 OPEN, 2 CLOSING, 3 CLOSED.
function wsMock(readyState = 1) {
  return {
    readyState,
    send: vi.fn(),
    close: vi.fn()
  };
}

async function counterValue(name: string, label: string, value: string): Promise<number> {
  const metric = metricsRegistry.getSingleMetric(name) as unknown as
    | { get: () => Promise<{ values: Array<{ labels: Record<string, string | number>; value: number }> }> }
    | undefined;
  if (!metric) return 0;
  const { values } = await metric.get();
  return values.find((v) => v.labels[label] === value)?.value ?? 0;
}
const supersededCloses = () => counterValue('breeze_agent_ws_closed_total', 'reason', 'superseded');
const onlineWriteFailures = (write: string) => counterValue('breeze_agent_ws_online_write_failures_total', 'write', write);

/**
 * Establish an agent socket the way the real upgrade path does, then wipe the
 * handshake's own traffic (device-online write, device lookup, welcome frame)
 * so a test only sees what the frame under test caused.
 *
 * Every result-bearing frame now demands proof that it arrived on the socket
 * the command was delivered on, so a test that calls `onMessage` on a socket
 * that was never opened is exercising the superseded-socket drop path, not the
 * behaviour it claims to cover.
 */
async function connectAgentSocket(
  handlers: Pick<ReturnType<typeof createAgentWsHandlers>, 'onOpen'>,
  ws: ReturnType<typeof wsMock>,
  authorizationRows: unknown[] = [],
): Promise<void> {
  vi.mocked(db.select).mockReturnValue(selectAgentDevice(authorizationRows) as any);
  vi.mocked(db.update).mockReturnValue(updateResult() as any);
  await handlers.onOpen({}, ws as any);
  vi.mocked(db.select).mockReset();
  vi.mocked(db.update).mockReset();
  ws.send.mockClear();
}

/**
 * Create a handler set and put its socket on the wire in one step. Call this
 * BEFORE rigging the test's own `db.select`/`db.update` mocks — the handshake
 * consumes queued `mockReturnValueOnce` values, and `connectAgentSocket` resets
 * both mocks on the way out.
 */
async function connectedAgent(
  agentId: string,
  preValidatedAgent: { deviceId: string; orgId: string; partnerId: string },
) {
  // #8318 §6.4: the handshake now caches the socket's agent_id, site and
  // install incarnation; these tests exercise neither, so fixed values do.
  const handlers = createAgentWsHandlers(agentId, {
    agentId,
    siteId: 'site-test',
    installIncarnation: 1,
    ...preValidatedAgent,
  });
  const ws = wsMock();
  await connectAgentSocket(handlers, ws);
  return { handlers, ws };
}

describe('partner-trust WebSocket fast path', () => {
  beforeEach(() => {
    vi.mocked(partnerTrustMode).mockReturnValue('enforce');
    vi.mocked(evaluateCapability).mockClear();
    vi.mocked(loadTrustState).mockClear();
    vi.mocked(partnerIdForDevice).mockClear();
    vi.mocked(loadTrustState).mockResolvedValue({ trustState: 'trusted', probationEnrollments: 0 });
    vi.mocked(partnerIdForDevice).mockResolvedValue('p1');
  });

  it('mode off skips trust resolution and caches a trusted connection', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('off');
    const { ws } = await connectedAgent(
      'trust-agent-off',
      { deviceId: 'device-trust-off', orgId: 'org-trust-off', partnerId: 'partner-trust-off' },
    );

    expect(partnerIdForDevice).not.toHaveBeenCalled();
    expect(loadTrustState).not.toHaveBeenCalled();
    expect(ws.close).not.toHaveBeenCalled();

    vi.mocked(partnerTrustMode).mockReturnValue('enforce');
    expect(sendCommandToAgent('trust-agent-off', {
      id: 'c-off',
      type: 'script',
      payload: {},
    })).toBe(true);
  });

  it('keeps the connection open and caches restricted when the partner is unresolved', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(partnerIdForDevice).mockResolvedValueOnce(null);

    const { ws } = await connectedAgent(
      'trust-agent-null-partner',
      { deviceId: 'device-null-partner', orgId: 'org-null-partner', partnerId: 'partner-null-partner' },
    );

    expect(ws.close).not.toHaveBeenCalled();
    expect(loadTrustState).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('device-null-partner'));
    expect(sendCommandToAgent('trust-agent-null-partner', {
      id: 'c-null-partner',
      type: 'script',
      payload: {},
    })).toBe(false);
    warn.mockRestore();
  });

  it('keeps the connection open and caches restricted when the trust row is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(loadTrustState).mockResolvedValueOnce(null);

    const { ws } = await connectedAgent(
      'trust-agent-null-row',
      { deviceId: 'device-null-row', orgId: 'org-null-row', partnerId: 'partner-null-row' },
    );

    expect(ws.close).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('device-null-row'));
    expect(sendCommandToAgent('trust-agent-null-row', {
      id: 'c-null-row',
      type: 'script',
      payload: {},
    })).toBe(false);
    warn.mockRestore();
  });

  it('keeps the connection open and caches restricted when partner resolution throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(partnerIdForDevice).mockRejectedValueOnce(new Error('database unavailable'));

    const { ws } = await connectedAgent(
      'trust-agent-throw',
      { deviceId: 'device-trust-throw', orgId: 'org-trust-throw', partnerId: 'partner-trust-throw' },
    );

    expect(ws.close).not.toHaveBeenCalled();
    expect(loadTrustState).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('device-trust-throw'));
    expect(sendCommandToAgent('trust-agent-throw', {
      id: 'c-throw',
      type: 'script',
      payload: {},
    })).toBe(false);
    warn.mockRestore();
  });

  it('fast path refuses a gated command for a probation connection and returns false', () => {
    const fakeWs = wsMock();
    registerConnection('trust-agent-1', fakeWs, { partnerId: 'p1', trustState: 'probation' });

    expect(sendCommandToAgent('trust-agent-1', { id: 'c1', type: 'script', payload: {} })).toBe(false);
    expect(fakeWs.send).not.toHaveBeenCalled();
  });

  it('fast path sends lifecycle commands regardless of trust', () => {
    const fakeWs = wsMock();
    registerConnection('trust-agent-2', fakeWs, { partnerId: 'p1', trustState: 'probation' });

    expect(sendCommandToAgent('trust-agent-2', {
      id: 'c2',
      type: 'self_uninstall',
      payload: {},
    })).toBe(true);
    expect(fakeWs.send).toHaveBeenCalledOnce();
  });

  it('refuses every non-removal command for a connection registered as parked', () => {
    const fakeWs = wsMock();
    registerConnection('parked-agent-1', fakeWs, { partnerId: 'p1', trustState: 'trusted', parked: true });

    expect(sendCommandToAgent('parked-agent-1', { id: 'c1', type: 'script', payload: {} })).toBe(false);
    expect(sendCommandToAgent('parked-agent-1', { id: 'c2', type: 'desktop_stream_stop', payload: {} })).toBe(false);
    expect(fakeWs.send).not.toHaveBeenCalled();

    expect(sendCommandToAgent('parked-agent-1', { id: 'c3', type: 'self_uninstall', payload: {} })).toBe(true);
    expect(fakeWs.send).toHaveBeenCalledOnce();
  });

  it('the cross-process dispatch facade reports a parked connection as not delivered', async () => {
    const fakeWs = wsMock();
    registerConnection('parked-agent-2', fakeWs, { partnerId: 'p1', trustState: 'trusted', parked: true });

    await expect(
      dispatchCommandToAgent('parked-agent-2', { id: 'c1', type: 'snmp_poll', payload: {} }),
    ).resolves.toEqual({ status: 'offline' });
    expect(fakeWs.send).not.toHaveBeenCalled();
  });

  // The ws library discards a write to a closing socket without an error, so a
  // send there would be reported as delivered with nothing written (a 4042
  // superseded close, a credential close, a pong timeout: each leaves the
  // socket mapped until its onClose).
  it.each([['closing', 2], ['closed', 3]] as const)('a %s socket (readyState %s) is not sent to: offline, nothing written', async (_state, readyState) => {
    const agentId = `not-open-agent-${readyState}`;
    const fakeWs = wsMock(readyState);
    registerConnection(agentId, fakeWs, { partnerId: 'p1', trustState: 'trusted' });

    expect(sendCommandToAgent(agentId, { id: 'c1', type: 'script', payload: {} })).toBe(false);
    await expect(
      dispatchCommandToAgent(agentId, { id: 'c2', type: 'snmp_poll', payload: {} }),
    ).resolves.toEqual({ status: 'offline' });
    expect(fakeWs.send).not.toHaveBeenCalled();
    // Left to its own onClose, as every close path leaves it.
    expect(isAgentConnected(agentId)).toBe(true);
  });

  describe('holdsLiveAgentSocket, the guard of a remote session setup (#13656 W3b)', () => {
    afterEach(() => { vi.unstubAllEnvs(); });
    const sockets: Array<[string, number, boolean, boolean]> = [
      ['an open socket', 1, false, true], ['a closing socket', 2, false, false], ['a closed socket', 3, false, false], ['a superseded socket', 1, true, false],
    ];

    it.each(sockets)('%s (readyState %s, superseded %s) passes with slots: %s; with none, as on main, always', (name, readyState, superseded, live) => {
      const agentId = `live-${name}`;
      registerConnection(agentId, wsMock(readyState), { partnerId: 'p1', trustState: 'trusted', superseded, connectionToken: 'token-1' });
      vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
      expect(holdsLiveAgentSocket(agentId)).toBe(live);
      expect(holdsLiveAgentSocket(agentId, 'token-1')).toBe(live);
      expect(holdsLiveAgentSocket(agentId, 'token-of-an-earlier-socket')).toBe(false);
      expect(holdsLiveAgentSocket('nobody')).toBe(false);
      expect(localAgentSockets()!.liveSocketToken(agentId)).toBe(live ? 'token-1' : null);
      expect(localAgentSockets()!.liveSocketToken('nobody')).toBeNull();
      vi.stubEnv('BREEZE_API_SLOTS', '');
      expect(holdsLiveAgentSocket(agentId)).toBe(isAgentConnected(agentId));
      expect(holdsLiveAgentSocket(agentId, 'token-of-an-earlier-socket')).toBe(true);
      expect(holdsLiveAgentSocket('nobody')).toBe(false);
    });
  });

  it('a partner-trust:changed message updates every cached connection for that partner', async () => {
    const firstWs = wsMock();
    const secondWs = wsMock();
    registerConnection('trust-agent-3', firstWs, { partnerId: 'p1', trustState: 'probation' });
    registerConnection('trust-agent-4', secondWs, { partnerId: 'p1', trustState: 'probation' });

    await handleTrustChanged({ partnerId: 'p1', trustState: 'trusted' });

    expect(sendCommandToAgent('trust-agent-3', { id: 'c3', type: 'script', payload: {} })).toBe(true);
    expect(sendCommandToAgent('trust-agent-4', { id: 'c4', type: 'script', payload: {} })).toBe(true);
  });
});

describe('agent credential revocation cluster signal', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('bounds a never-settling subscriber startup, disposes it, and retries without skipping DB admission', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const firstSubscriber = {
      on: vi.fn(),
      subscribe: vi.fn(() => new Promise<never>(() => {})),
      disconnect: vi.fn(),
    };
    const secondSubscriber = {
      on: vi.fn(),
      subscribe: vi.fn().mockRejectedValue(new Error('redis unavailable')),
      disconnect: vi.fn(),
    };
    const duplicate = vi.fn()
      .mockReturnValueOnce(firstSubscriber)
      .mockReturnValueOnce(secondSubscriber);
    vi.mocked(getRedis).mockReturnValue({ duplicate } as never);

    const tokenHash = createHash('sha256').update('subscription-timeout-token').digest('hex');
    const authorizedRow = {
      status: 'online',
      agentTokenSuspendedAt: null,
      agentTokenHash: tokenHash,
      previousTokenHash: null,
      previousTokenExpiresAt: null,
      watchdogTokenHash: null,
      previousWatchdogTokenHash: null,
      previousWatchdogTokenExpiresAt: null,
      pendingTokenHash: null,
      pendingWatchdogTokenHash: null,
      pendingTokenExpiresAt: null,
      ...ACTIVE_TENANT_COLUMNS,
    };
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([authorizedRow]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult() as any);

    const firstHandlers = createAgentWsHandlers('agent-subscribe-timeout', {
      agentId: 'agent-subscribe-timeout',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-subscribe-timeout',
      orgId: 'org-subscribe-timeout',
      partnerId: 'partner-subscribe-timeout',
      credentialTokenHash: tokenHash,
    });
    const firstWs = wsMock();
    const firstOpen = firstHandlers.onOpen({}, firstWs as any);

    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_SUBSCRIBE_TIMEOUT_MS - 1);
    expect(db.select).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await firstOpen;

    expect(firstSubscriber.disconnect).toHaveBeenCalledTimes(1);
    expect(db.select).toHaveBeenCalled();
    expect(firstWs.close).not.toHaveBeenCalledWith(4001, expect.any(String));
    expect(presenceRenewMock).toHaveBeenCalledWith('agent-subscribe-timeout', INSTANCE_ID, expect.anything());

    // Timeout reset the shared startup promise, so the next connection gets a
    // fresh duplicate. A prompt subscription rejection is also disposed and
    // still falls through to the mandatory DB generation check.
    vi.mocked(db.select).mockClear();
    const retryHandlers = createAgentWsHandlers('agent-subscribe-retry', {
      agentId: 'agent-subscribe-retry',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-subscribe-retry',
      orgId: 'org-subscribe-retry',
      partnerId: 'partner-subscribe-retry',
      credentialTokenHash: tokenHash,
    });
    await retryHandlers.onOpen({}, wsMock() as any);

    expect(duplicate).toHaveBeenCalledTimes(2);
    expect(secondSubscriber.disconnect).toHaveBeenCalledTimes(1);
    expect(db.select).toHaveBeenCalled();

    vi.clearAllTimers();
    vi.useRealTimers();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('closes the local socket only when the broadcast names its admitted hash', async () => {
    const tokenHash = createHash('sha256').update('revoked-token').digest('hex');
    const handlers = createAgentWsHandlers('agent-revocation-event', {
      agentId: 'agent-revocation-event',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-revocation-event',
      orgId: 'org-revocation-event',
      partnerId: 'partner-revocation-event',
      credentialTokenHash: tokenHash,
    });
    const ws = wsMock();
    await connectAgentSocket(handlers, ws, [{
      status: 'online',
      agentTokenSuspendedAt: null,
      agentTokenHash: tokenHash,
      previousTokenHash: null,
      previousTokenExpiresAt: null,
      watchdogTokenHash: null,
      previousWatchdogTokenHash: null,
      previousWatchdogTokenExpiresAt: null,
      pendingTokenHash: null,
      pendingWatchdogTokenHash: null,
      pendingTokenExpiresAt: null,
      ...ACTIVE_TENANT_COLUMNS,
    }]);

    expect(handleAgentCredentialRevocation({
      agentId: 'agent-revocation-event',
      revokedTokenHashes: [createHash('sha256').update('different-token').digest('hex')],
    })).toBe(false);
    expect(ws.close).not.toHaveBeenCalledWith(4001, 'Agent credentials revoked');

    expect(handleAgentCredentialRevocation(JSON.stringify({
      agentId: 'agent-revocation-event',
      revokedTokenHashes: [tokenHash],
    }))).toBe(true);
    expect(ws.close).toHaveBeenCalledWith(4001, 'Agent credentials revoked');
  });

  it('publishes only the credential hashes needed by peer API instances', async () => {
    const { getRedis } = await import('../services/redis');
    const publish = vi.fn().mockResolvedValue(1);
    vi.mocked(getRedis).mockReturnValue({ publish } as any);
    const tokenHash = createHash('sha256').update('revoked-token').digest('hex');

    await expect(publishAgentCredentialRevocation({
      agentId: 'agent-revocation-publish',
      revokedTokenHashes: [tokenHash, tokenHash],
    })).resolves.toBe('published');

    expect(publish).toHaveBeenCalledWith(
      'agent-credential:revoked',
      JSON.stringify({
        agentId: 'agent-revocation-publish',
        revokedTokenHashes: [tokenHash],
      }),
    );
  });

  // #8318 review of wave 1b-2, finding 7: a reattach confirm asks every node
  // to close the SOURCE install's socket with 4040 (reconnect), not 4001.
  it('closes with the code the broadcast asks for (4040 reconnect), default 4001, and ignores any other code', async () => {
    const tokenHash = createHash('sha256').update('reattached-token').digest('hex');
    const connect = async (agentId: string) => {
      const handlers = createAgentWsHandlers(agentId, {
        agentId, siteId: 'site-test', installIncarnation: 1,
        deviceId: `device-${agentId}`, orgId: 'org-close-code', partnerId: 'partner-close-code',
        credentialTokenHash: tokenHash,
      });
      const ws = wsMock();
      await connectAgentSocket(handlers, ws, [{
        status: 'online', agentTokenSuspendedAt: null, agentTokenHash: tokenHash,
        previousTokenHash: null, previousTokenExpiresAt: null, watchdogTokenHash: null,
        previousWatchdogTokenHash: null, previousWatchdogTokenExpiresAt: null,
        pendingTokenHash: null, pendingWatchdogTokenHash: null, pendingTokenExpiresAt: null,
        ...ACTIVE_TENANT_COLUMNS,
      }]);
      return ws;
    };

    const reattached = await connect('agent-close-4040');
    expect(handleAgentCredentialRevocation(JSON.stringify({
      agentId: 'agent-close-4040', revokedTokenHashes: [tokenHash], closeCode: 4040, closeReason: 'Device reattached, reconnect required',
    }))).toBe(true);
    expect(reattached.close).toHaveBeenCalledWith(4040, 'Device reattached, reconnect required');

    const forged = await connect('agent-close-forged');
    expect(handleAgentCredentialRevocation({
      agentId: 'agent-close-forged', revokedTokenHashes: [tokenHash], closeCode: 1000, closeReason: 'normal',
    })).toBe(true);
    expect(forged.close).toHaveBeenCalledWith(4001, 'Agent credentials revoked');
  });

  it('publishes the close code and reason when asked to', async () => {
    const { getRedis } = await import('../services/redis');
    const publish = vi.fn().mockResolvedValue(1);
    vi.mocked(getRedis).mockReturnValue({ publish } as any);
    const tokenHash = createHash('sha256').update('reattached-publish').digest('hex');
    await expect(publishAgentCredentialRevocation({
      agentId: 'agent-close-publish', revokedTokenHashes: [tokenHash], closeCode: 4040, closeReason: 'Device reattached, reconnect required',
    })).resolves.toBe('published');
    expect(JSON.parse(publish.mock.calls[0]![1] as string)).toEqual({
      agentId: 'agent-close-publish', revokedTokenHashes: [tokenHash], closeCode: 4040, closeReason: 'Device reattached, reconnect required',
    });
  });

  it('a delayed old-generation event cannot close the newer socket', async () => {
    const oldHash = createHash('sha256').update('old-token').digest('hex');
    const newHash = createHash('sha256').update('new-token').digest('hex');
    const oldHandlers = createAgentWsHandlers('agent-revocation-race', {
      agentId: 'agent-revocation-race',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-revocation-race', orgId: 'org-race', partnerId: 'partner-race',
      credentialTokenHash: oldHash,
    });
    const oldWs = wsMock();
    await connectAgentSocket(oldHandlers, oldWs, [{
      status: 'online', agentTokenSuspendedAt: null, agentTokenHash: oldHash,
      previousTokenHash: null, previousTokenExpiresAt: null, watchdogTokenHash: null,
      previousWatchdogTokenHash: null, previousWatchdogTokenExpiresAt: null,
      pendingTokenHash: null, pendingWatchdogTokenHash: null, pendingTokenExpiresAt: null,
      ...ACTIVE_TENANT_COLUMNS,
    }]);

    const newHandlers = createAgentWsHandlers('agent-revocation-race', {
      agentId: 'agent-revocation-race',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-revocation-race', orgId: 'org-race', partnerId: 'partner-race',
      credentialTokenHash: newHash,
    });
    const newWs = wsMock();
    await connectAgentSocket(newHandlers, newWs, [{
      status: 'online', agentTokenSuspendedAt: null, agentTokenHash: newHash,
      previousTokenHash: null, previousTokenExpiresAt: null, watchdogTokenHash: null,
      previousWatchdogTokenHash: null, previousWatchdogTokenExpiresAt: null,
      pendingTokenHash: null, pendingWatchdogTokenHash: null, pendingTokenExpiresAt: null,
      ...ACTIVE_TENANT_COLUMNS,
    }]);
    vi.mocked(newWs.close).mockClear();

    expect(handleAgentCredentialRevocation({
      agentId: 'agent-revocation-race',
      revokedTokenHashes: [oldHash],
    })).toBe(false);
    expect(newWs.close).not.toHaveBeenCalled();
  });
});

describe('validateAgentToken — tenant-status gate', () => {
  const TOKEN = 'brz_ws_test_token';
  const deviceRow = {
    id: 'device-1',
    orgId: 'org-1',
    partnerId: 'partner-1',
    // #8318 §6.4: cached on the socket context for own-row updates, result
    // acceptance and the lease re-check's identity comparison.
    agentId: 'agent-1',
    siteId: 'site-1',
    installIncarnation: 3,
    agentTokenHash: createHash('sha256').update(TOKEN).digest('hex'),
    previousTokenHash: null,
    previousTokenExpiresAt: null,
    watchdogTokenHash: null,
    previousWatchdogTokenHash: null,
    previousWatchdogTokenExpiresAt: null,
    status: 'online',
    agentTokenSuspendedAt: null,
  };

  function queueDeviceSelect(row: unknown | undefined) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({ limit: vi.fn().mockResolvedValue(row ? [row] : []) })),
        })),
      })),
    } as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAgentTenantState).mockResolvedValue('active');
  });

  it('accepts a valid agent token for an active tenant', async () => {
    queueDeviceSelect(deviceRow);

    const before = Date.now();
    const result = await validateAgentToken('agent-1', TOKEN);
    const after = Date.now();

    expect(result).toEqual({
      ok: true,
      ctx: {
        deviceId: 'device-1',
        agentId: 'agent-1',
        siteId: 'site-1',
        installIncarnation: 3,
        orgId: 'org-1',
        partnerId: 'partner-1',
        role: 'agent',
        credentialTokenHash: createHash('sha256').update(TOKEN).digest('hex'),
        credentialValidatedAt: expect.any(Number),
        parked: false,
      },
    });
    // #8838: the upgrade's confirmation anchors the socket's lease grace.
    const validatedAt = (result as { ctx: { credentialValidatedAt: number } }).ctx.credentialValidatedAt;
    expect(validatedAt).toBeGreaterThanOrEqual(before);
    expect(validatedAt).toBeLessThanOrEqual(after);
    expect(getAgentTenantState).toHaveBeenCalledWith('org-1');
  });

  it('refuses the upgrade when the device tenant is not active', async () => {
    queueDeviceSelect(deviceRow);
    vi.mocked(getAgentTenantState).mockResolvedValue(null);

    const result = await validateAgentToken('agent-1', TOKEN);

    expect(result).toEqual({ ok: false, reason: 'unauthorized' });
  });

  // #2774 — a draining (offboarding) tenant keeps its REST drain surface but
  // must NOT get a WS session: ~20 push call sites bypass device_commands, so
  // any accepted socket is a fully-capable control channel.
  it('refuses the upgrade for a draining (offboarding) tenant', async () => {
    queueDeviceSelect(deviceRow);
    vi.mocked(getAgentTenantState).mockResolvedValue('draining');

    const result = await validateAgentToken('agent-1', TOKEN);

    expect(result).toEqual({ ok: false, reason: 'unauthorized' });
  });

  // Pre-assignment — a device parked in its partner's
  // holding org gets credential rotation and nothing else, and a WS socket is a
  // fully-capable control channel. The upgrade is refused at authentication,
  // with its own reason (#8318 D-1a) so the route can answer the REST parked
  // refusal instead of an opaque 401.
  it('refuses the upgrade for a device parked in a holding org', async () => {
    queueDeviceSelect({ ...deviceRow, organizationType: 'unassigned_pool' });
    const logSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await validateAgentToken('agent-1', TOKEN);

    expect(result).toEqual({ ok: false, reason: 'pending_assignment' });
    expect(logSpy.mock.calls.some((call) => String(call[0]).includes('agent_ws_refused_pending_assignment'))).toBe(true);
    logSpy.mockRestore();
  });

  it('accepts a device in a regular org (positive control for the holding-org refusal)', async () => {
    queueDeviceSelect({ ...deviceRow, organizationType: 'customer' });

    const result = await validateAgentToken('agent-1', TOKEN);

    expect(result.ok).toBe(true);
  });

  it.each([
    { report: undefined, watchdog: false },
    { report: '[invalid', watchdog: false },
    { report: '[]', watchdog: true },
    { report: '[]', watchdog: false },
  ])('backup startup with report $report and watchdog $watchdog', async ({ report, watchdog }) => {
    const startup = await import('../services/backupStartup');
    const reconcile = startup.reconcileBackupStartup;
    const update = vi.fn(() => { throw new Error('database error'); });
    const check = vi.spyOn(startup, 'reconcileBackupStartup').mockImplementation((_db, agent, value, received) =>
      reconcile({ update }, agent, value, received));
    try {
      const headers = new Headers();
      if (report) headers.set('X-Breeze-Backup-In-Flight', report);
      headers.set('Authorization', `Bearer ${TOKEN}`);
      queueDeviceSelect(watchdog
        ? { ...deviceRow, watchdogTokenHash: deviceRow.agentTokenHash, agentTokenHash: null }
        : deviceRow);
      vi.mocked(rateLimiter).mockResolvedValue({ allowed: true, remaining: 5, resetAt: new Date() });
      const upgrade = vi.fn(async () => new Response('ws'));
      const app = createAgentWsRoutes((() => upgrade) as any);
      const response = await app.request('/agent-1/ws', { headers });
      expect(response.status).toBe(watchdog ? 401 : 200);
      expect(upgrade).toHaveBeenCalledTimes(watchdog ? 0 : 1);
      expect(check).toHaveBeenCalledTimes(report && !watchdog ? 1 : 0);
      expect(update).toHaveBeenCalledTimes(report === '[]' && !watchdog ? 1 : 0);
    } finally {
      check.mockRestore();
    }
  });

  it('never runs the upgrade handler for a parked device', async () => {
    queueDeviceSelect({ ...deviceRow, organizationType: 'unassigned_pool' });
    const logSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const upgradeHandler = vi.fn(async () => new Response('ws', { status: 101 }));
    const handlerFactory = vi.fn();
    const app = createAgentWsRoutes(((factory: unknown) => {
      handlerFactory(factory);
      return upgradeHandler;
    }) as any);

    const res = await app.request('/agent-1/ws', { headers: { Authorization: `Bearer ${TOKEN}` } });

    // #8318 D-1a: the REST parked refusal, so the agent waits for assignment
    // instead of redialing. An older agent treats any non-101 alike.
    expect(res.status).toBe(403);
    // The header is what survives a real upgrade (node-ws drops the body).
    expect(res.headers.get('x-breeze-refusal')).toBe('device_pending_assignment');
    expect(await res.json()).toEqual({ error: 'device_pending_assignment' });
    expect(upgradeHandler).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it('keeps the opaque 401 for a credential refusal (positive control for the parked 403)', async () => {
    queueDeviceSelect({ ...deviceRow, status: 'quarantined' });
    const upgradeHandler = vi.fn(async () => new Response('ws', { status: 101 }));
    const app = createAgentWsRoutes((() => upgradeHandler) as any);

    const res = await app.request('/agent-1/ws', { headers: { Authorization: `Bearer ${TOKEN}` } });

    expect(res.status).toBe(401);
    expect(res.headers.get('x-breeze-refusal')).toBeNull();
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(upgradeHandler).not.toHaveBeenCalled();
  });

  function queueRecheckSelect(orgType: string) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue([{ ...deviceRow, ...ACTIVE_TENANT_COLUMNS, orgType }]),
        })),
      })),
    } as any);
  }

  it('the periodic re-check refuses a device whose org is a holding org', async () => {
    queueRecheckSelect('unassigned_pool');

    await expect(isAgentDeviceStillAuthorized('agent-1', deviceRow.agentTokenHash)).resolves.toBe('denied');
  });

  it('the periodic re-check keeps a device in a regular org (positive control)', async () => {
    queueRecheckSelect('customer');

    await expect(isAgentDeviceStillAuthorized('agent-1', deviceRow.agentTokenHash)).resolves.toBe('authorized');
  });
});

// Security remediation Wave 5, Task 6 — the shared certificate/device
// binding decision (services/agentCertificateBinding.ts) runs inside
// validateAgentToken after every other check, using the SAME pure check as
// agentAuthMiddleware (REST).
describe('validateAgentToken — certificate/device binding (Wave 5 Task 6)', () => {
  const TOKEN = 'brz_ws_binding_test_token';
  const ACTIVE_SERIAL = 'AABBCCDDEEFF00112233';
  const OTHER_SERIAL = '00112233AABBCCDDEEFF';
  const deviceRow = {
    id: 'device-1',
    orgId: 'org-1',
    partnerId: 'partner-1',
    // #8318 §6.4: cached on the socket context for own-row updates, result
    // acceptance and the lease re-check's identity comparison.
    agentId: 'agent-1',
    siteId: 'site-1',
    installIncarnation: 3,
    agentTokenHash: createHash('sha256').update(TOKEN).digest('hex'),
    previousTokenHash: null,
    previousTokenExpiresAt: null,
    watchdogTokenHash: null,
    previousWatchdogTokenHash: null,
    previousWatchdogTokenExpiresAt: null,
    status: 'online',
    agentTokenSuspendedAt: null,
  };

  // The device lookup innerJoins organizations (#4673 W02); every later
  // select in the same test (certificate identity lookups) does not.
  function queueDeviceSelectOnce(rows: unknown[]) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn().mockResolvedValue(rows),
          })),
        })),
      })),
    } as any);
  }

  function queueSelectOnce(rows: unknown[]) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue(rows),
          orderBy: vi.fn(() => ({ limit: vi.fn().mockResolvedValue(rows) })),
        })),
      })),
    } as any);
  }

  function assertion(overrides: Partial<{ assertionTrusted: boolean; assertedVerified: boolean; assertedSerial: string | null }> = {}) {
    return {
      assertionTrusted: false,
      assertedVerified: false,
      assertedSerial: null,
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAgentTenantState).mockResolvedValue('active');
    delete process.env.AGENT_MTLS_BINDING_MODE;
  });

  afterEach(() => {
    delete process.env.AGENT_MTLS_BINDING_MODE;
  });

  it('mode off (default): never queries the certificate identity table', async () => {
    queueDeviceSelectOnce([deviceRow]);

    const result = await validateAgentToken('agent-1', TOKEN);

    expect(result.ok).toBe(true);
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
  });

  it('mode enforce: allows through with a trusted, matching certificate assertion', async () => {
    process.env.AGENT_MTLS_BINDING_MODE = 'enforce';
    queueDeviceSelectOnce([deviceRow]);
    queueSelectOnce([{ serialNumber: ACTIVE_SERIAL, state: 'active' }]);

    const result = await validateAgentToken(
      'agent-1',
      TOKEN,
      assertion({ assertionTrusted: true, assertedVerified: true, assertedSerial: ACTIVE_SERIAL }),
    );

    expect(result).toEqual({
      ok: true,
      ctx: {
        deviceId: 'device-1',
        agentId: 'agent-1',
        siteId: 'site-1',
        installIncarnation: 3,
        orgId: 'org-1',
        partnerId: 'partner-1',
        role: 'agent',
        credentialTokenHash: createHash('sha256').update(TOKEN).digest('hex'),
        credentialValidatedAt: expect.any(Number),
        parked: false,
      },
    });
  });

  it('mode enforce: refuses the upgrade when no assertion is presented and an active cert is on file', async () => {
    process.env.AGENT_MTLS_BINDING_MODE = 'enforce';
    queueDeviceSelectOnce([deviceRow]);
    queueSelectOnce([{ serialNumber: ACTIVE_SERIAL, state: 'active' }]);

    const result = await validateAgentToken('agent-1', TOKEN, assertion());

    expect(result).toEqual({ ok: false, reason: 'unauthorized' });
  });

  it("mode enforce: refuses an assertion naming a DIFFERENT device's serial (bearer token cannot choose another device's identity)", async () => {
    process.env.AGENT_MTLS_BINDING_MODE = 'enforce';
    queueDeviceSelectOnce([deviceRow]);
    queueSelectOnce([{ serialNumber: ACTIVE_SERIAL, state: 'active' }]);

    const result = await validateAgentToken(
      'agent-1',
      TOKEN,
      assertion({ assertionTrusted: true, assertedVerified: true, assertedSerial: OTHER_SERIAL }),
    );

    expect(result).toEqual({ ok: false, reason: 'unauthorized' });
  });

  it('mode enforce: ignores a verified claim from an untrusted source (spoofed header) and refuses', async () => {
    process.env.AGENT_MTLS_BINDING_MODE = 'enforce';
    queueDeviceSelectOnce([deviceRow]);
    queueSelectOnce([{ serialNumber: ACTIVE_SERIAL, state: 'active' }]);

    const result = await validateAgentToken(
      'agent-1',
      TOKEN,
      assertion({ assertionTrusted: false, assertedVerified: true, assertedSerial: ACTIVE_SERIAL }),
    );

    expect(result).toEqual({ ok: false, reason: 'unauthorized' });
  });

  it('mode audit: a mismatched assertion is observed but never blocks the upgrade', async () => {
    process.env.AGENT_MTLS_BINDING_MODE = 'audit';
    queueDeviceSelectOnce([deviceRow]);
    queueSelectOnce([{ serialNumber: ACTIVE_SERIAL, state: 'active' }]);

    const result = await validateAgentToken(
      'agent-1',
      TOKEN,
      assertion({ assertionTrusted: true, assertedVerified: true, assertedSerial: OTHER_SERIAL }),
    );

    expect(result.ok).toBe(true);
  });

  it('mode enforce: a legacy device with no certificate identity at all is allowed through (compatibility)', async () => {
    process.env.AGENT_MTLS_BINDING_MODE = 'enforce';
    queueDeviceSelectOnce([deviceRow]);
    queueSelectOnce([]); // no active row
    queueSelectOnce([]); // no historical row either
    queueSelectOnce([{ legacySerial: null }]); // no legacy column either

    const result = await validateAgentToken('agent-1', TOKEN, assertion());

    expect(result.ok).toBe(true);
  });

  // REST (agentAuthMiddleware) and WS (validateAgentToken) both delegate to
  // enforceAgentCertificateBinding, so identical inputs are structurally
  // guaranteed to agree — this pins that for the WS side directly against
  // the pure decision function REST also calls.
  it('produces the same decision the pure checkAgentCertificateBinding function would for identical inputs', async () => {
    process.env.AGENT_MTLS_BINDING_MODE = 'enforce';
    queueDeviceSelectOnce([deviceRow]);
    queueSelectOnce([{ serialNumber: ACTIVE_SERIAL, state: 'active' }]);

    const result = await validateAgentToken(
      'agent-1',
      TOKEN,
      assertion({ assertionTrusted: true, assertedVerified: true, assertedSerial: OTHER_SERIAL }),
    );

    const pureDecision = checkAgentCertificateBinding({
      mode: 'enforce',
      assertionTrusted: true,
      assertedVerified: true,
      assertedSerial: OTHER_SERIAL,
      storedSerial: ACTIVE_SERIAL,
      storedState: 'active',
    });

    expect(result.ok).toBe(pureDecision.allowed);
  });
});

function selectOwnedCommandResult(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows)
      })
    })
  };
}

// The tenant columns the lease re-check reads, for an active organization
// under an active partner. A re-check row without them is refused.
const ACTIVE_TENANT_COLUMNS = {
  orgStatus: 'active',
  orgDeletedAt: null,
  partnerStatus: 'active',
  partnerDeletedAt: null,
} as const;

function selectAgentDevice(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows)
      })
    })
  };
}

function selectWithInnerJoin(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(rows)
        })
      })
    })
  };
}

// Recursively collects string leaves out of a Drizzle `sql`/`and`/`eq` query
// tree (mirrors the identical helper in installer.test.ts / discovery.test.ts).
// Used to assert the shape of a sql`COALESCE(...)` fragment passed to a
// mocked `.set()` without depending on Drizzle's internal node classes.
function collectSqlLeafStrings(node: unknown, seen = new Set<unknown>(), acc: string[] = []): string[] {
  if (typeof node === 'string') {
    acc.push(node);
    return acc;
  }
  if (typeof node === 'number' || typeof node === 'boolean') {
    acc.push(String(node));
    return acc;
  }
  if (node === null || typeof node !== 'object' || seen.has(node)) return acc;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectSqlLeafStrings(item, seen, acc);
    return acc;
  }
  const queryChunks = (node as { queryChunks?: unknown[] }).queryChunks;
  if (Array.isArray(queryChunks)) {
    for (const item of queryChunks) collectSqlLeafStrings(item, seen, acc);
    return acc;
  }
  const value = (node as { value?: unknown }).value;
  if (Array.isArray(value)) {
    for (const item of value) collectSqlLeafStrings(item, seen, acc);
    return acc;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    acc.push(String(value));
    return acc;
  }
  return acc;
}

function updateResult(rows: unknown[] = []) {
  const returning = vi.fn().mockResolvedValue(rows);
  return {
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ returning }),
      returning,
    })
  };
}

// #8050 — the WS upgrade shares the agent-auth negative cache (its own
// 'ws' namespace). A repeat of the same terminally-rejected (agentId, token)
// must return the identical validation result with ZERO DB work, while every
// non-terminal refusal (quarantine, draining tenant, parked, cert binding) and
// every success keeps paying its own lookup.
describe('validateAgentToken — negative cache for terminal rejections (#8050)', () => {
  const TOKEN = 'brz_ws_negcache_token';
  const OTHER_TOKEN = 'brz_ws_negcache_other';
  const tokenHash = createHash('sha256').update(TOKEN).digest('hex');
  const deviceRow = {
    id: 'device-1',
    orgId: 'org-1',
    partnerId: 'partner-1',
    agentTokenHash: tokenHash,
    previousTokenHash: null,
    previousTokenExpiresAt: null,
    watchdogTokenHash: null,
    previousWatchdogTokenHash: null,
    previousWatchdogTokenExpiresAt: null,
    status: 'online',
    agentTokenSuspendedAt: null,
    organizationType: 'customer',
  };

  // Persistent (not Once), so a second lookup — a cache MISS — succeeds and
  // is counted; the assertions below rely on that. The device lookup goes
  // through innerJoin; the enforce-mode certificate lookup selects without a
  // join and returns `certRows`.
  function armDeviceSelect(row: unknown | undefined, certRows: unknown[] = []) {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({ limit: vi.fn().mockResolvedValue(row ? [row] : []) })),
        })),
        where: vi.fn(() => ({
          limit: vi.fn().mockResolvedValue(certRows),
          orderBy: vi.fn(() => ({ limit: vi.fn().mockResolvedValue(certRows) })),
        })),
      })),
    } as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAgentTenantState).mockResolvedValue('active');
    delete process.env.AGENT_MTLS_BINDING_MODE;
  });

  afterEach(() => {
    delete process.env.AGENT_MTLS_BINDING_MODE;
    vi.mocked(db.select).mockReset();
  });

  const terminalCases: Array<{ name: string; row: unknown | undefined; tenant?: null; reason: string }> = [
    { name: 'no device row', row: undefined, reason: 'unauthorized' },
    {
      name: 're-enrollment required',
      row: { ...deviceRow, agentTokenHash: null, watchdogTokenHash: null },
      reason: 're_enrollment_required',
    },
    { name: 'decommissioned', row: { ...deviceRow, status: 'decommissioned' }, reason: 'unauthorized' },
    {
      name: 'token suspended',
      row: { ...deviceRow, agentTokenSuspendedAt: new Date('2026-01-01T00:00:00Z') },
      reason: 'unauthorized',
    },
    {
      name: 'token-hash mismatch',
      row: { ...deviceRow, agentTokenHash: createHash('sha256').update('brz_someone_else').digest('hex') },
      reason: 'unauthorized',
    },
    { name: 'tenant-state denied', row: deviceRow, tenant: null, reason: 'unauthorized' },
  ];

  for (const tc of terminalCases) {
    it(`${tc.name}: the repeat makes no DB call and returns the same result`, async () => {
      armDeviceSelect(tc.row);
      if (tc.tenant === null) vi.mocked(getAgentTenantState).mockResolvedValue(null);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const first = await validateAgentToken('agent-1', TOKEN);
      expect(first).toEqual({ ok: false, reason: tc.reason });
      const selects = vi.mocked(db.select).mock.calls.length;
      const systemCtx = vi.mocked(withSystemDbAccessContext).mock.calls.length;
      const tenantLookups = vi.mocked(getAgentTenantState).mock.calls.length;
      expect(selects).toBe(1);

      const second = await validateAgentToken('agent-1', TOKEN);
      expect(second).toEqual(first);
      expect(vi.mocked(db.select).mock.calls.length).toBe(selects);
      expect(vi.mocked(withSystemDbAccessContext).mock.calls.length).toBe(systemCtx);
      expect(vi.mocked(getAgentTenantState).mock.calls.length).toBe(tenantLookups);
      warnSpy.mockRestore();
    });
  }

  it('the upgrade route replays the identical re-enrollment 401 body with no second lookup', async () => {
    armDeviceSelect({ ...deviceRow, agentTokenHash: null, watchdogTokenHash: null });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const app = createAgentWsRoutes((() => vi.fn()) as any);

    const r1 = await app.request('/agent-1/ws', { headers: { Authorization: `Bearer ${TOKEN}` } });
    const r2 = await app.request('/agent-1/ws', { headers: { Authorization: `Bearer ${TOKEN}` } });

    expect(r1.status).toBe(401);
    expect(r2.status).toBe(401);
    expect(await r2.json()).toEqual(await r1.json());
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });

  it('the upgrade route replays the identical opaque 401 body with no second lookup', async () => {
    armDeviceSelect(undefined);
    const app = createAgentWsRoutes((() => vi.fn()) as any);

    for (let i = 0; i < 2; i++) {
      const res = await app.request('/agent-1/ws', { headers: { Authorization: `Bearer ${TOKEN}` } });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Unauthorized' });
    }
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
  });

  it('a cached rejection expires after the TTL and a reinstated tenant is admitted', async () => {
    vi.useFakeTimers();
    try {
      armDeviceSelect(deviceRow);
      vi.mocked(getAgentTenantState).mockResolvedValue(null);
      expect(await validateAgentToken('agent-1', TOKEN)).toEqual({ ok: false, reason: 'unauthorized' });

      vi.mocked(getAgentTenantState).mockResolvedValue('active');
      vi.advanceTimersByTime(59_999);
      expect(await validateAgentToken('agent-1', TOKEN)).toEqual({ ok: false, reason: 'unauthorized' });
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      expect((await validateAgentToken('agent-1', TOKEN)).ok).toBe(true);
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a cached rejection for one token does not affect a different token for the same agentId', async () => {
    armDeviceSelect(deviceRow);

    expect(await validateAgentToken('agent-1', OTHER_TOKEN)).toEqual({ ok: false, reason: 'unauthorized' });
    expect(await validateAgentToken('agent-1', OTHER_TOKEN)).toEqual({ ok: false, reason: 'unauthorized' });
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);

    expect((await validateAgentToken('agent-1', TOKEN)).ok).toBe(true);
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(2);
  });

  it('a REST-surface cache entry never answers the WS upgrade', async () => {
    const { agentAuthNegativeCache } = await import('../middleware/agentAuthNegativeCache');
    agentAuthNegativeCache.remember('rest', 'agent-1', tokenHash, 'tenant_denied');
    armDeviceSelect(deviceRow);

    expect((await validateAgentToken('agent-1', TOKEN)).ok).toBe(true);
  });

  const nonTerminalCases: Array<{ name: string; row: unknown; certRows?: unknown[]; setup?: () => void; reason?: string }> = [
    { name: 'quarantined', row: { ...deviceRow, status: 'quarantined' } },
    {
      name: 'draining (offboarding) tenant',
      row: deviceRow,
      setup: () => vi.mocked(getAgentTenantState).mockResolvedValue('draining'),
    },
    { name: 'parked (holding org)', row: { ...deviceRow, organizationType: 'unassigned_pool' }, reason: 'pending_assignment' },
    {
      // enforce mode, an active certificate on file, and no assertion
      // presented: the binding check fails closed.
      name: 'certificate-binding failure',
      row: deviceRow,
      certRows: [{ serialNumber: 'AABBCCDDEEFF00112233', state: 'active' }],
      setup: () => {
        process.env.AGENT_MTLS_BINDING_MODE = 'enforce';
      },
    },
  ];

  for (const tc of nonTerminalCases) {
    it(`${tc.name}: is NOT cached — every attempt re-checks the DB`, async () => {
      armDeviceSelect(tc.row, tc.certRows);
      tc.setup?.();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const reason = tc.reason ?? 'unauthorized';
      expect(await validateAgentToken('agent-1', TOKEN)).toEqual({ ok: false, reason });
      const firstSelects = vi.mocked(db.select).mock.calls.length;
      expect(await validateAgentToken('agent-1', TOKEN)).toEqual({ ok: false, reason });
      expect(vi.mocked(db.select).mock.calls.length).toBe(firstSelects * 2);
      warnSpy.mockRestore();
    });
  }

  it('a successful upgrade auth is never cached and never blocked', async () => {
    armDeviceSelect(deviceRow);
    for (let i = 0; i < 3; i++) {
      expect((await validateAgentToken('agent-1', TOKEN)).ok).toBe(true);
    }
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(3);
  });
});

describe('agent websocket handshake', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('advertises terminal_output_base64 in the connected message', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();

    await handlers.onOpen({}, ws as any);

    expect(ws.send).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string);
    expect(payload.type).toBe('connected');
    expect(payload.capabilities).toEqual([...AGENT_WS_CAPABILITIES]);
  });

  it('decodes base64 terminal_output and relays UTF-8 to the terminal consumer', async () => {
    const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    vi.mocked(getActiveTerminalSession).mockReturnValue({
      agentId: 'agent-123',
      userId: 'user-1',
      deviceId: 'device-123',
      startedAt: new Date(),
      lastPongAt: Date.now(),
      userWs: wsMock() as any,
    } as any);

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    const base64Payload = Buffer.from('café\n', 'utf8').toString('base64');

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'terminal_output',
        sessionId,
        data: base64Payload,
        encoding: 'base64',
      }),
    } as any, ws as any);

    expect(vi.mocked(handleTerminalOutput)).toHaveBeenCalledWith(sessionId, 'café\n');
  });
});

// Regression coverage for #2230 — see the updateDeviceStatus() doc comment in
// agentWs.ts for the full incident writeup. These tests pin the terminal-status
// guard on every agent-driven status write: connect, WS heartbeat (the actual
// resurrection vector), disconnect, and the update_status self-update message.
describe('WS lifecycle status writes — terminal-status guard (#2230)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const TERMINAL_GUARD = notInArray(devices.status, ['decommissioned', 'quarantined']);

  function rigStatusUpdateCapture() {
    // updateOwnDeviceRow (#8318 §6.4) always asks for the matched rows back.
    const whereMock = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) });
    const setMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as any);
    return { whereMock, setMock };
  }

  // #8318 §6.4: every own-row write is bound to the socket's cached id + agent_id.
  const OWN_ROW = (deviceId: string, agentId: string) => and(eq(devices.id, deviceId), eq(devices.agentId, agentId));

  it('excludes decommissioned/quarantined rows when flipping a device online on connect', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { whereMock, setMock } = rigStatusUpdateCapture();
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    await handlers.onOpen({}, wsMock() as any);

    // Online unless 'updating' (agentPresenceLifecycle.integration runs it on Postgres).
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ status: expect.anything() }));
    expect(whereMock).toHaveBeenCalledWith(
      and(OWN_ROW('device-123', 'agent-test'), TERMINAL_GUARD)
    );
  });

  describe('missed-schedule backup catch-up on connect (#11013)', () => {
    const agent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const deviceRow = (hasBackupCatchUp: boolean) => ({
      id: 'device-123', siteId: 'site-test', hostname: 'h', agentVersion: '1', isEphemeral: false, hasBackupCatchUp,
    });

    beforeEach(() => {
      vi.mocked(dispatchBackupCatchUpJobs).mockReset();
      vi.mocked(dispatchBackupCatchUpJobs).mockResolvedValue(1);
      vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any);
    });

    it('dispatches the device\'s waiting jobs', async () => {
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([deviceRow(true)]) as any);

      await createAgentWsHandlers('agent-123', agent).onOpen({}, wsMock() as any);

      expect(dispatchBackupCatchUpJobs).toHaveBeenCalledWith('device-123');
    });

    it('pays no further query for a device with nothing waiting', async () => {
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([deviceRow(false)]) as any);

      await createAgentWsHandlers('agent-123', agent).onOpen({}, wsMock() as any);

      expect(dispatchBackupCatchUpJobs).not.toHaveBeenCalled();
    });

    it('keeps the connection up and reports when the dispatch fails', async () => {
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([deviceRow(true)]) as any);
      const failure = new Error('redis down');
      vi.mocked(dispatchBackupCatchUpJobs).mockRejectedValueOnce(failure);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const ws = wsMock();

      await createAgentWsHandlers('agent-123', agent).onOpen({}, ws as any);
      await vi.waitFor(() => expect(captureException).toHaveBeenCalledWith(
        failure, undefined, { backup_dispatch_issue: 'catch-up-connect-failed' },
      ));

      expect(ws.close).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });
  });

  it('excludes decommissioned/quarantined rows when flipping a device offline on disconnect', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();

    // Connect first so onClose sees this ws as the active connection.
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    await handlers.onOpen({}, ws as any);

    vi.clearAllMocks();
    vi.mocked(publishEvent).mockResolvedValue('event-id');
    transitionDeviceOfflineMock.mockClear();
    transitionDeviceOfflineMock.mockResolvedValue({ transitioned: true });

    // #6503: the offline write no longer goes through updateDeviceStatus's
    // bare notInArray(TERMINAL) update — it delegates to
    // transitionDeviceOffline (offlineDetector.ts), which persists the
    // durable offline-transition effect the sweep-driven mark-offline path
    // produces and applies its own inArray(status, ['online']) guard (a
    // strictly narrower condition that still excludes decommissioned/
    // quarantined rows, since neither is 'online' — covered directly by
    // jobs/offlineDetector.test.ts). This test pins the WIRING: onClose must
    // call it with ['online'] only, never widening to preserve 'updating'.
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([
      { id: 'device-123', siteId: 'site-1', status: 'online', hostname: 'host-1' },
    ]) as any);

    await handlers.onClose({}, ws as any);

    expect(transitionDeviceOfflineMock).toHaveBeenCalledWith('agent-123', ['online'], expect.any(Object));
    expect(noteTunnelAgentDisconnected).toHaveBeenCalledWith('agent-123');
  });

  it('does not publish device.offline itself on disconnect — the offline-event effect owns it (#6566 double publish)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();

    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    await handlers.onOpen({}, ws as any);

    vi.clearAllMocks();
    vi.mocked(publishEvent).mockResolvedValue('event-id');
    transitionDeviceOfflineMock.mockClear();
    // transitioned:true means transitionDeviceOffline persisted an
    // 'offline-event' effect, whose worker publishes device.offline. A second
    // publish here made webhooks and device.offline automations fire twice.
    transitionDeviceOfflineMock.mockResolvedValue({ transitioned: true });
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([
      { id: 'device-123', siteId: 'site-1', status: 'online', hostname: 'host-1' },
    ]) as any);

    await handlers.onClose({}, ws as any);

    expect(transitionDeviceOfflineMock).toHaveBeenCalledWith('agent-123', ['online'], expect.any(Object));
    expect(vi.mocked(publishEvent).mock.calls.filter(([type]) => type === 'device.offline')).toEqual([]);
  });

  describe('operator drain (#14262)', () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    async function openSocket(readyState = 1) {
      const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
      const ws = wsMock(readyState);
      vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any);
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
      await handlers.onOpen({}, ws as any);
      vi.clearAllMocks();
      transitionDeviceOfflineMock.mockClear();
      transitionDeviceOfflineMock.mockResolvedValue({ transitioned: true });
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([
        { id: 'device-123', siteId: 'site-1', status: 'online', hostname: 'host-1' },
      ]) as any);
      return { handlers, ws };
    }

    it('sends the drain frame before closing with 1001, and that close leaves the offline flip to the offline detector', async () => {
      const { handlers, ws } = await openSocket();
      const socket = listDrainableAgentSockets().find((s) => s.agentId === 'agent-123');
      expect(socket).toBeDefined();
      expect(socket!.drain(10_000)).toEqual({ hinted: true, closed: true });
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'drain', reconnectWithinMs: 10_000, reason: 'api-drain' }));
      expect(ws.close).toHaveBeenCalledWith(1001, 'api-drain');
      expect(ws.send.mock.invocationCallOrder[0]).toBeLessThan(ws.close.mock.invocationCallOrder[0]!);

      await handlers.onClose({}, ws as any);
      expect(transitionDeviceOfflineMock).not.toHaveBeenCalled();
      expect(beginOfflineTransitionMock).not.toHaveBeenCalled();
      expect(isAgentConnected('agent-123')).toBe(false);
    });

    it('an ordinary socket (not drained) that errors does write offline', async () => {
      const { handlers, ws } = await openSocket();
      handlers.onError({}, ws as any);
      await vi.waitFor(() => expect(transitionDeviceOfflineMock).toHaveBeenCalledWith('agent-123', ['online'], expect.any(Object)));
    });

    it('a drained socket that errors instead of closing writes no offline either', async () => {
      const { handlers, ws } = await openSocket();
      listDrainableAgentSockets().find((s) => s.agentId === 'agent-123')!.drain(10_000);
      handlers.onError({}, ws as any);
      await new Promise((r) => setImmediate(r));
      expect(transitionDeviceOfflineMock).not.toHaveBeenCalled();
    });

    it('a socket that is not OPEN, or whose write throws, is closed without counting a hint', async () => {
      const { ws } = await openSocket(2);
      expect(listDrainableAgentSockets().find((s) => s.agentId === 'agent-123')!.drain(10_000)).toEqual({ hinted: false, closed: true });
      expect(ws.send).not.toHaveBeenCalled();
      expect(ws.close).toHaveBeenCalledWith(1001, 'api-drain');

      const second = await openSocket();
      second.ws.send.mockImplementation(() => { throw new Error('write after end'); });
      expect(listDrainableAgentSockets().find((s) => s.agentId === 'agent-123')!.drain(10_000)).toEqual({ hinted: false, closed: true });
      expect(second.ws.close).toHaveBeenCalledWith(1001, 'api-drain');
    });

    it('lists neither a superseded nor a revoked socket: they are closing themselves', () => {
      const trust = { partnerId: 'p', trustState: 'trusted' as const };
      registerConnection('agent-live', { readyState: 1, send: vi.fn(), close: vi.fn() } as any, { ...trust, connectionToken: 'tok-live' });
      registerConnection('agent-superseded', { readyState: 1, send: vi.fn(), close: vi.fn() } as any, { ...trust, connectionToken: 'tok-sup', superseded: true });
      registerConnection('agent-revoked', { readyState: 1, send: vi.fn(), close: vi.fn() } as any, { ...trust, connectionToken: 'tok-rev', credentialTokenHash: 'hash-rev' });
      const listed = () => listDrainableAgentSockets().map((s) => s.agentId).filter((id) => ['agent-live', 'agent-superseded', 'agent-revoked'].includes(id));
      expect(listed().sort()).toEqual(['agent-live', 'agent-revoked']);
      expect(disconnectAgentCredentialGeneration('agent-revoked', ['hash-rev'], 'revoked')).toBe('closed');
      expect(listed()).toEqual(['agent-live']);
      for (const id of ['agent-live', 'agent-superseded', 'agent-revoked']) disconnectAgent(id);
    });

    it('a close that throws reports the socket not closed and unmarks it, so its later close writes offline as usual', async () => {
      const { handlers, ws } = await openSocket();
      ws.close.mockImplementationOnce(() => { throw new Error('socket in a bad state'); });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(listDrainableAgentSockets().find((s) => s.agentId === 'agent-123')!.drain(10_000)).toEqual({ hinted: true, closed: false });
      errorSpy.mockRestore();
      await handlers.onClose({}, ws as any);
      expect(transitionDeviceOfflineMock).toHaveBeenCalledWith('agent-123', ['online'], expect.any(Object));
    });

    it('an ordinary close still writes the device offline', async () => {
      const { handlers, ws } = await openSocket();
      await handlers.onClose({}, ws as any);
      expect(transitionDeviceOfflineMock).toHaveBeenCalledWith('agent-123', ['online'], expect.any(Object));
    });
  });

  it('never calls transitionDeviceOffline on disconnect while the device is updating (#6503)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();

    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    await handlers.onOpen({}, ws as any);

    vi.clearAllMocks();
    transitionDeviceOfflineMock.mockClear();

    // The pre-existing 'updating' preserve check must still short-circuit
    // BEFORE transitionDeviceOffline is reached — a WS disconnect mid-update
    // must not race the offline detector's own timeout-based handling of
    // stale 'updating' devices.
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([
      { id: 'device-123', siteId: 'site-1', status: 'updating', hostname: 'host-1' },
    ]) as any);

    await handlers.onClose({}, ws as any);

    expect(transitionDeviceOfflineMock).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('transitions the device offline via transitionDeviceOffline on a WS error (#6503)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();

    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    await handlers.onOpen({}, ws as any);

    vi.clearAllMocks();
    transitionDeviceOfflineMock.mockClear();
    transitionDeviceOfflineMock.mockResolvedValue({ transitioned: true });
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([{ status: 'online' }]) as any);

    handlers.onError({}, ws as any);
    // onError fires the DB-access work fire-and-forget (`void runWithAgentDbAccess(...)`);
    // flush the microtask queue so its awaited select + transitionDeviceOffline call land.
    await new Promise((r) => setImmediate(r));

    expect(transitionDeviceOfflineMock).toHaveBeenCalledWith('agent-123', ['online'], expect.any(Object));
  });

  it('never calls transitionDeviceOffline on a WS error while the device is updating (#6503)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();

    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    await handlers.onOpen({}, ws as any);

    vi.clearAllMocks();
    transitionDeviceOfflineMock.mockClear();
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([{ status: 'updating' }]) as any);

    handlers.onError({}, ws as any);
    await new Promise((r) => setImmediate(r));

    expect(transitionDeviceOfflineMock).not.toHaveBeenCalled();
  });

  it('excludes decommissioned/quarantined rows when a WS heartbeat flips a device online', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { whereMock, setMock } = rigStatusUpdateCapture();
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();

    await handlers.onMessage({
      data: JSON.stringify({ type: 'heartbeat', timestamp: 1234567890 }),
    } as any, ws as any);

    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'online' }));
    expect(whereMock).toHaveBeenCalledWith(
      and(OWN_ROW('device-123', 'agent-test'), TERMINAL_GUARD)
    );
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"heartbeat_ack"'));
    // The guarded write matched no row, so no status changed.
    expect(requestStatusTransitionReevaluationMock).not.toHaveBeenCalled();
  });

  it('a WS heartbeat requests a status re-evaluation with the status the same UPDATE replaced', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const whereMock = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ orgId: 'org-123', previousStatus: 'offline' }]),
    });
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: whereMock }) } as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    await handlers.onMessage({
      data: JSON.stringify({ type: 'heartbeat', timestamp: 1234567890 }),
    } as any, wsMock() as any);

    expect(requestStatusTransitionReevaluationMock).toHaveBeenCalledWith({
      deviceId: 'device-123', orgId: 'org-123', from: 'offline', to: 'online',
    });
  });

  it('runs at most one heartbeat write per socket at a time and folds the frames that arrive meanwhile into one', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    rigStatusUpdateCapture();
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    let inFlight = 0;
    let maxInFlight = 0;
    let heartbeatContexts = 0;
    const releases: Array<() => void> = [];
    vi.mocked(withDbAccessContext).mockImplementation((async (ctx: any, fn: any) => {
      if (ctx?.label !== 'agentWs.heartbeat') return fn();
      heartbeatContexts += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => releases.push(resolve));
      try {
        return await fn();
      } finally {
        inFlight -= 1;
      }
    }) as any);

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    const frame = { data: JSON.stringify({ type: 'heartbeat', timestamp: 1 }) } as any;

    // The socket library does not await onMessage, so frames overlap.
    const pending = Array.from({ length: 6 }, () => handlers.onMessage(frame, ws as any));
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
    await settle();
    while (releases.length > 0) {
      releases.shift()!();
      await settle();
    }
    await Promise.all(pending);

    expect(maxInFlight).toBe(1);
    // The first frame runs; the five that arrived while it ran become one more.
    expect(heartbeatContexts).toBe(2);
    const acks = vi.mocked(ws.send).mock.calls.filter(([raw]) => String(raw).includes('"heartbeat_ack"'));
    expect(acks).toHaveLength(2);
  });

  it('drops a heartbeat frame still waiting when its socket closes, so it cannot mark the device online again', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    rigStatusUpdateCapture();
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    let heartbeatContexts = 0;
    const releases: Array<() => void> = [];
    vi.mocked(withDbAccessContext).mockImplementation((async (ctx: any, fn: any) => {
      if (ctx?.label !== 'agentWs.heartbeat') return fn();
      heartbeatContexts += 1;
      await new Promise<void>((resolve) => releases.push(resolve));
      return fn();
    }) as any);

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    const frame = { data: JSON.stringify({ type: 'heartbeat', timestamp: 1 }) } as any;
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

    const running = handlers.onMessage(frame, ws as any);
    await settle();
    const waiting = handlers.onMessage(frame, ws as any);
    await settle();
    expect(heartbeatContexts).toBe(1);

    await handlers.onClose({}, ws as any);
    while (releases.length > 0) {
      releases.shift()!();
      await settle();
    }
    await Promise.all([running, waiting]);

    // Only the frame already running when the socket closed reached the DB.
    expect(heartbeatContexts).toBe(1);
  });

  it('refuses a heartbeat whose ipHistoryUpdate.deviceId is longer than a device id, without logging it', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    rigStatusUpdateCapture();
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    const logged: string[] = [];
    const capture = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    const warn = vi.spyOn(console, 'warn').mockImplementation(capture);
    const error = vi.spyOn(console, 'error').mockImplementation(capture);
    try {
      await handlers.onMessage({
        data: JSON.stringify({ type: 'heartbeat', timestamp: 123, ipHistoryUpdate: { deviceId: 'd'.repeat(1_000_000) } }),
      } as any, ws as any);
      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('INVALID_MESSAGE'));
      expect(Math.max(0, ...logged.map((line) => line.length))).toBeLessThan(10_000);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('excludes decommissioned/quarantined rows when update_status flips a device to updating', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { whereMock, setMock } = rigStatusUpdateCapture();

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);

    await handlers.onMessage({
      data: JSON.stringify({ type: 'update_status', targetVersion: '1.2.3' }),
    } as any, wsMock() as any);

    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'updating' }));
    expect(whereMock).toHaveBeenCalledWith(
      and(OWN_ROW('device-123', 'agent-test'), TERMINAL_GUARD)
    );
  });

  // #4073 — every update_status is an attempt; the device row records the
  // episode so a stuck update is visible server-side without any logs.
  describe('update attempt record (#4073)', () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    // Every case sends update_status for the same agent and target version;
    // the per-agent update_status coalescer would absorb the repeats as
    // duplicates inside its dedupe window, so each case starts clean.
    beforeEach(() => {
      resetAgentUpdateStatusCoalescerForTests();
    });

    async function sendUpdateStatus(targetVersion: unknown) {
      const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
      await handlers.onMessage({
        data: JSON.stringify({ type: 'update_status', targetVersion }),
      } as any, wsMock() as any);
    }

    it('starts an episode on the first attempt', async () => {
      const { setMock } = rigStatusUpdateCapture();
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([{
        targetVersion: null,
        startedAt: null,
        lastAttemptAt: null,
        attemptCount: null,
      }]) as any);

      await sendUpdateStatus('0.110.0');

      const set = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(set.status).toBe('updating');
      expect(set.updateAttemptTargetVersion).toBe('0.110.0');
      expect(set.updateAttemptStartedAt).toBeInstanceOf(Date);
      expect(set.updateAttemptLastAt).toBeInstanceOf(Date);
      expect(set.updateAttemptCount).toBe(1);
    });

    it('continues the episode on a retry of the same target (start kept, count incremented)', async () => {
      const { setMock } = rigStatusUpdateCapture();
      const startedAt = new Date(Date.now() - 90 * 60_000);
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([{
        targetVersion: '0.110.0',
        startedAt,
        lastAttemptAt: new Date(Date.now() - 60_000),
        attemptCount: 89,
      }]) as any);

      await sendUpdateStatus('0.110.0');

      const set = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(set.updateAttemptStartedAt).toEqual(startedAt);
      expect(set.updateAttemptCount).toBe(90);
    });

    it('still flips the device to updating when the prior-record read fails', async () => {
      const { setMock } = rigStatusUpdateCapture();
      vi.mocked(db.select).mockImplementation(() => { throw new Error('read failed'); });
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await sendUpdateStatus('0.110.0');
      } finally {
        errSpy.mockRestore();
      }

      const set = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(set.status).toBe('updating');
      expect(set.updateAttemptTargetVersion).toBe('0.110.0');
      expect(set.updateAttemptCount).toBe(1);
    });

    it('ignores an oversized target version instead of failing the write', async () => {
      const { setMock } = rigStatusUpdateCapture();
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

      await sendUpdateStatus('9'.repeat(51));

      const set = setMock.mock.calls[0]![0] as Record<string, unknown>;
      expect(set.status).toBe('updating');
      expect(set).not.toHaveProperty('updateAttemptTargetVersion');
    });
  });
});

describe('agent websocket command results', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('rejects cross-device command result updates', async () => {
    // Auth is now pre-validated before WS upgrade, so we pass the context directly
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult() as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '11111111-1111-4111-8111-111111111111',
        status: 'completed',
        exitCode: 0
      })
    } as any, ws as any);

    expect(db.update).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  describe('late caller_verify rejection (#6354 W02)', () => {
    const commandId = '44444444-4444-4444-8444-444444444444';
    const owned = { id: commandId, type: 'caller_verify', targetRole: 'agent', status: 'completed', deviceId: 'device-123', payload: {} };
    const authorizedDevice = [{ status: 'online', agentTokenSuspendedAt: null, orgType: 'customer', ...ACTIVE_TENANT_COLUMNS }];
    const notMe = { type: 'command_result', commandId, status: 'completed', result: { delivered: true, choice: 'not_me' } };

    it.each(['completed', 'failed', 'cancelled'])('honours a rejection after the command was %s', async (status) => {
      const { handlers, ws } = await connectedAgent('agent-123', { deviceId: 'device-123', orgId: 'org-123', partnerId: 'partner-123' });
      vi.mocked(db.select)
        .mockReturnValueOnce(selectOwnedCommandResult([]) as any) // terminal: the accepting lookup misses
        .mockReturnValueOnce(selectWithInnerJoin([{ command: { ...owned, status }, deviceId: 'device-123' }]) as any)
        .mockReturnValueOnce(selectAgentDevice(authorizedDevice) as any);
      callerReceiptMock.mockResolvedValue(true);
      callerLateDecisionMock.mockResolvedValue(undefined);
      await handlers.onMessage({ data: JSON.stringify(notMe) } as any, ws as any);
      expect(callerReceiptMock).toHaveBeenCalledWith(expect.objectContaining({ commandId, deviceId: 'device-123' }));
      expect(callerLateDecisionMock).toHaveBeenCalledWith(expect.objectContaining({ commandId, resolvedDeviceId: 'device-123' }));
      expect(db.update).not.toHaveBeenCalled(); // never reopens the command row
      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    });

    it('never records a receipt for a command another agent owns', async () => {
      const { handlers, ws } = await connectedAgent('agent-123', { deviceId: 'device-123', orgId: 'org-123', partnerId: 'partner-123' });
      vi.mocked(db.select)
        .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
        .mockReturnValueOnce(selectWithInnerJoin([]) as any)
        .mockReturnValue(selectWithInnerJoin([]) as any);
      await handlers.onMessage({ data: JSON.stringify(notMe) } as any, ws as any);
      expect(callerReceiptMock).not.toHaveBeenCalled();
      expect(callerLateDecisionMock).not.toHaveBeenCalled();
    });

    it('re-checks containment before writing anything', async () => {
      const { handlers, ws } = await connectedAgent('agent-123', { deviceId: 'device-123', orgId: 'org-123', partnerId: 'partner-123' });
      vi.mocked(db.select)
        .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
        .mockReturnValueOnce(selectWithInnerJoin([{ command: owned, deviceId: 'device-123' }]) as any)
        .mockReturnValueOnce(selectAgentDevice([{ status: 'decommissioned', agentTokenSuspendedAt: null, orgType: 'customer', ...ACTIVE_TENANT_COLUMNS }]) as any);
      await handlers.onMessage({ data: JSON.stringify(notMe) } as any, ws as any);
      expect(callerReceiptMock).not.toHaveBeenCalled();
      expect(callerLateDecisionMock).not.toHaveBeenCalled();
    });

    it('keeps the committed receipt when the decision fails (reconciliation finishes it)', async () => {
      const { handlers, ws } = await connectedAgent('agent-123', { deviceId: 'device-123', orgId: 'org-123', partnerId: 'partner-123' });
      vi.mocked(db.select)
        .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
        .mockReturnValueOnce(selectWithInnerJoin([{ command: owned, deviceId: 'device-123' }]) as any)
        .mockReturnValueOnce(selectAgentDevice(authorizedDevice) as any);
      callerReceiptMock.mockResolvedValue(true);
      callerLateDecisionMock.mockRejectedValue(new Error('db down'));
      await handlers.onMessage({ data: JSON.stringify(notMe) } as any, ws as any);
      expect(callerReceiptMock).toHaveBeenCalledTimes(1);
      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    });
  });

  it('updates command result when command belongs to connected agent', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([
        {
          id: 'cmd-1',
          type: 'run_script',
          payload: {},
          deviceId: 'device-123'
        }
      ]) as any);

    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'cmd-1' }]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '22222222-2222-4222-8222-222222222222',
        status: 'completed',
        exitCode: 0,
        stdout: 'ok'
      })
    } as any, ws as any);

    expect(db.update).toHaveBeenCalledTimes(1);
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  // ── #5128: software_install results on the GENERIC owned-command path ────
  //
  // Dispatches persist a device_commands row and push with its UUID.
  // The result must reconcile deployment_results on the WebSocket transport.
  it('reconciles a software_install result delivered under a real command UUID', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    const commandId = '33333333-3333-4333-8333-333333333333';
    const command = {
      id: commandId,
      type: 'software_install',
      payload: { deploymentId: 'dep-1', attempt: 1 },
      deviceId: 'device-123',
    };

    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([command]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: commandId }]) as any);

    await handlers.onMessage({ data: JSON.stringify({
      type: 'command_result', commandId, status: 'completed', exitCode: 0, stdout: 'installed',
    }) } as any, ws as any);

    expect(reconcileSoftwareInstallResult).toHaveBeenCalledTimes(1);
    const [passedCommand, passedDeviceId, passedResult] =
      vi.mocked(reconcileSoftwareInstallResult).mock.calls[0]!;
    expect(passedCommand).toMatchObject({ id: commandId, type: 'software_install' });
    expect(passedDeviceId).toBe('device-123');
    expect(passedResult).toMatchObject({ status: 'completed' });
    expect(captureException).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  // ── #14640 W1: software_uninstall results over the socket ────
  //
  // Only the HTTP route used to call the compliance-row handler, so a policy
  // uninstall answered over the socket left its row `pending` forever.
  it('a software_uninstall result over the socket calls handleSoftwareRemediationCommandResult once with the finalized command', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    const commandId = '35353535-3535-4353-8353-353535353535';
    const command = {
      id: commandId,
      type: 'software_uninstall',
      payload: { name: 'Unwanted App', version: '1.0', policyId: 'pol-1', complianceStatusId: 'cs-1', source: 'software_policy' },
      deviceId: 'device-123',
    };

    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([command]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: commandId }]) as any);

    await handlers.onMessage({ data: JSON.stringify({
      type: 'command_result', commandId, status: 'failed', exitCode: 1603, error: 'uninstaller exited with 1603',
    }) } as any, ws as any);

    expect(handleSoftwareRemediationCommandResult).toHaveBeenCalledTimes(1);
    const [passedCommand, passedResult] = vi.mocked(handleSoftwareRemediationCommandResult).mock.calls[0]!;
    expect(passedCommand).toMatchObject({ id: commandId, type: 'software_uninstall', deviceId: 'device-123' });
    expect(passedResult).toMatchObject({ status: 'failed', exitCode: 1603, error: 'uninstaller exited with 1603' });
    expect(reconcileSoftwareInstallResult).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('a software_uninstall handler failure rolls the result back and is nacked, never acked', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    const commandId = '37373737-3737-4373-8373-373737373737';

    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([{
      id: commandId,
      type: 'software_uninstall',
      payload: { name: 'Unwanted App', policyId: 'pol-1' },
      deviceId: 'device-123',
    }]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: commandId }]) as any);
    vi.mocked(handleSoftwareRemediationCommandResult).mockRejectedValueOnce(new Error('compliance write failed'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(handlers.onMessage({ data: JSON.stringify({
        type: 'command_result', commandId, status: 'failed', exitCode: 1,
      }) } as any, ws as any)).resolves.toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }

    expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"RESULT_PROCESSING_FAILED"'));
  });

  it('a replayed software_uninstall result is a no-op: the terminal CAS finds no row and the handler is not called', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    const commandId = '36363636-3636-4363-8363-363636363636';

    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([{
      id: commandId,
      type: 'software_uninstall',
      payload: { name: 'Unwanted App', policyId: 'pol-1' },
      deviceId: 'device-123',
    }]) as any);
    // The row is already terminal: the CAS updates nothing.
    vi.mocked(db.update).mockReturnValue(updateResult([]) as any);

    await handlers.onMessage({ data: JSON.stringify({
      type: 'command_result', commandId, status: 'completed', exitCode: 0,
    }) } as any, ws as any);

    expect(handleSoftwareRemediationCommandResult).not.toHaveBeenCalled();
  });

  it('a reconcile failure is reported and nacked, never rethrown into the socket handler (#3530)', async () => {
    // Never rethrown out of onMessage (one bad row must not look like an
    // unresponsive agent) — but since #3530 it is also never ACKED: the
    // command's terminal transition rolls back with the failed reconcile, the
    // row is parked as result_processing_failed, and the agent gets an error
    // frame naming the command.
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    const commandId = '44444444-4444-4444-8444-444444444444';

    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([{
      id: commandId,
      type: 'software_install',
      payload: { deploymentId: 'dep-1' },
      deviceId: 'device-123',
    }]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: commandId }]) as any);
    vi.mocked(reconcileSoftwareInstallResult).mockRejectedValueOnce(new Error('deployment_results write failed'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(
        handlers.onMessage({ data: JSON.stringify({
          type: 'command_result', commandId, status: 'failed', exitCode: 1,
        }) } as any, ws as any),
      ).resolves.toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }

    expect(captureException).toHaveBeenCalledTimes(1);
    expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"RESULT_PROCESSING_FAILED"'));
    // CAS, then the park write.
    expect(db.update).toHaveBeenCalledTimes(2);
    expect(writeAuditEvent).not.toHaveBeenCalled();
  });

  it.each(['pam_apply_v2', 'pam_cleanup_v2'])(
    'dispatches authenticated %s results through the shared PAM transaction',
    async (commandType) => {
      const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
      const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
      const commandId = '11111111-1111-4111-8111-111111111111';
      vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([{
        id: commandId, type: commandType, payload: {}, deviceId: 'device-123',
      }]) as any);
      vi.mocked(db.update).mockReturnValue(updateResult([{ id: commandId }]) as any);
      const protocolResult = {
        protocolVersion: 2,
        observationId: '22222222-2222-4222-8222-222222222222',
        actuationId: '33333333-3333-4333-8333-333333333333',
        generation: 2,
        state: 'received',
        observedAt: '2026-08-25T12:00:00.000Z',
        evidence: { bootId: 'boot-1' },
      };
      await handlers.onMessage({ data: JSON.stringify({
        type: 'command_result', commandId, status: 'completed', result: protocolResult,
      }) } as any, ws as any);
      expect(recordPamActuationResultMock).toHaveBeenCalledTimes(1);
      expect(recordPamActuationResultMock).toHaveBeenCalledWith({
        agentId: 'agent-123', deviceId: 'device-123', commandId, result: protocolResult,
      });
    },
  );

  it('keeps terminal PAM WebSocket results on orphan handling without supplemental dispatch', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    const commandId = '11111111-1111-4111-8111-111111111111';

    // The production lookup includes commandAcceptsAgentResultCondition, so a
    // terminal command is absent here and follows the existing orphan branch.
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult() as any);

    await handlers.onMessage({ data: JSON.stringify({
      type: 'command_result',
      commandId,
      status: 'completed',
      result: {
        protocolVersion: 2,
        observationId: '22222222-2222-4222-8222-222222222222',
        actuationId: '33333333-3333-4333-8333-333333333333',
        generation: 2,
        state: 'verified_active',
        observedAt: '2026-08-25T12:00:00.000Z',
        evidence: { bootId: 'boot-1' },
      },
    }) } as any, ws as any);

    expect(db.select).toHaveBeenCalledTimes(4);
    expect(recordPamActuationResultMock).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('stores capture_pprof stdout byte-for-byte on the WS leg (secret redaction would corrupt the base64 profiles, #2401)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([
        {
          id: 'cmd-pprof',
          type: 'capture_pprof',
          payload: { profile: 'heap' },
          deviceId: 'device-123'
        }
      ]) as any);

    const updateChain = updateResult([{ id: 'cmd-pprof' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);

    // Contains substrings the redaction patterns fire on (case-insensitive
    // AKIA + 16 alnum; token=...); must be persisted unmodified.
    const pprofStdout = JSON.stringify({
      capturedAt: '2026-07-12T10:00:00Z',
      heapProfileBase64: `QUJDakiAABCDEF1234567890abToken=abcdefgh12345678REVG${'Zm9v'.repeat(100)}`,
      heapProfileBytes: 4096,
    });

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '22222222-2222-4222-8222-222222222222',
        status: 'completed',
        exitCode: 0,
        stdout: pprofStdout,
        stderr: 'password=supersecret123'
      })
    } as any, ws as any);

    expect(db.update).toHaveBeenCalledTimes(1);
    const stored = updateChain.set.mock.calls[0]![0] as { result: { stdout: string; stderr: string } };
    expect(stored.result.stdout).toBe(pprofStdout);
    // stderr is NOT exempt.
    expect(stored.result.stderr).toContain('[REDACTED]');
    expect(stored.result.stderr).not.toContain('supersecret123');
  });

  it('rejects watchdog-targeted command results on the agent websocket', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([
        {
          id: 'cmd-1',
          type: 'update_agent',
          payload: {},
          deviceId: 'device-123',
          targetRole: 'watchdog',
        }
      ]) as any);

    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'cmd-1' }]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '33333333-3333-4333-8333-333333333333',
        status: 'completed',
        exitCode: 0,
        stdout: 'spoofed'
      })
    } as any, ws as any);

    expect(db.update).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('ignores replayed command results when no in-flight command row exists', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult() as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'completed',
        stdout: 'stale'
      })
    } as any, ws as any);

    expect(db.update).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('reconciles orphaned restore results using restore_jobs.command_id and inferred command type', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([
        {
          id: 'restore-1',
          orgId: 'org-123',
          agentId: 'agent-123',
          restoreType: 'full',
          status: 'running',
          targetConfig: {
            mode: 'instant_boot',
          },
        }
      ]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '33333333-3333-4333-8333-333333333333',
        status: 'completed',
        result: {
          status: 'completed',
          backgroundSyncActive: true,
          syncProgress: 58,
        }
      })
    } as any, ws as any);

    expect(updateRestoreJobFromResult).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'restore-1',
        restoreType: 'full',
        targetConfig: {
          mode: 'instant_boot',
        },
      }),
      'vm_instant_boot',
      expect.objectContaining({
        status: 'completed',
        result: expect.objectContaining({
          backgroundSyncActive: true,
          syncProgress: 58,
        }),
      })
    );
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('bypasses device_commands lookup for non-UUID command IDs', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'dev-push-test-123',
        status: 'completed'
      })
    } as any, ws as any);

    expect(db.select).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('does not register tunnel ownership when a tunnel open result is not DB-bound to the authenticated device', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.update).mockReturnValue(updateResult([]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'tun-open-44444444-4444-4444-8444-444444444444',
        status: 'completed'
      })
    } as any, ws as any);

    expect(registerTunnelOwnership).not.toHaveBeenCalled();
    expect(revokeViewerSession).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('registers tunnel ownership only after a DB-backed transition for the authenticated device', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.update).mockReturnValue(updateResult([
      { id: '44444444-4444-4444-8444-444444444444', deviceId: 'device-123' }
    ]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'tun-open-44444444-4444-4444-8444-444444444444',
        status: 'completed'
      })
    } as any, ws as any);

    expect(registerTunnelOwnership).toHaveBeenCalledWith('44444444-4444-4444-8444-444444444444', 'agent-123', 'device-123');
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('releases tunnel relay state when the agent reports the tunnel open failed', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.update).mockReturnValue(updateResult([
      { id: '44444444-4444-4444-8444-444444444444', deviceId: 'device-123' }
    ]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'tun-open-44444444-4444-4444-8444-444444444444',
        status: 'failed',
        error: 'connection refused',
      })
    } as any, ws as any);

    expect(releaseTunnelRelayState).toHaveBeenCalledWith('44444444-4444-4444-8444-444444444444');
  });

  it('releases tunnel relay state when the agent reports the tunnel closed', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.update).mockReturnValue(updateResult([
      { id: '44444444-4444-4444-8444-444444444444', deviceId: 'device-123' }
    ]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'tun-closed-44444444-4444-4444-8444-444444444444',
        status: 'completed',
      })
    } as any, ws as any);

    expect(releaseTunnelRelayState).toHaveBeenCalledWith('44444444-4444-4444-8444-444444444444');
  });

  it('leaves tunnel relay state alone when a close report is not DB-bound to the authenticated device', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.update).mockReturnValue(updateResult([]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'tun-closed-44444444-4444-4444-8444-444444444444',
        status: 'completed',
      })
    } as any, ws as any);

    expect(releaseTunnelRelayState).not.toHaveBeenCalled();
  });

  describe('results of the agent for a remote session that has ended (#13656 W3b)', () => {
    const TUNNEL = '44444444-4444-4444-8444-444444444444';
    const OPEN = ['pending', 'connecting', 'active'];
    beforeEach(() => {
      vi.mocked(deliverAgentStopUntilTaken).mockClear();
      vi.mocked(noteAgentStopAnswer).mockReset().mockReturnValue(false);
      vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    /** The agent answers for TUNNEL, whose row is `status` (none: not committed, or not this device's). Returns the update's condition. */
    async function answer(frame: object, updated: boolean, status?: string) {
      const { handlers, ws } = await connectedAgent('agent-123', { deviceId: 'device-123', orgId: 'org-123', partnerId: 'partner-123' });
      const update = updateResult(updated ? [{ id: TUNNEL, deviceId: 'device-123' }] : []);
      vi.mocked(db.update).mockReturnValue(update as any);
      vi.mocked(db.select).mockReturnValue(selectAgentDevice(status ? [{ status }] : []) as any);
      await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', ...frame }) } as any, ws as any);
      return JSON.stringify(update.set.mock.results[0]?.value.where.mock.calls[0] ?? null);
    }
    const opened = { commandId: `tun-open-${TUNNEL}`, status: 'completed' };

    it.each([
      ['a failed open', { commandId: `tun-open-${TUNNEL}`, status: 'failed', error: 'refused' }],
      ['a close', { commandId: `tun-closed-${TUNNEL}`, status: 'completed' }],
    ])('%s never rewrites a verdict, and releases nothing; with no slots too (#14399 item 7)', async (_name, frame) => {
      for (const slots of ['api-1,api-2', '']) {
        vi.stubEnv('BREEZE_API_SLOTS', slots);
        vi.mocked(releaseTunnelRelayState).mockClear();
        vi.mocked(revokeViewerSession).mockClear();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const guarded = await answer(frame, false, 'disconnected');
        for (const status of OPEN) expect(guarded, `slots '${slots}'`).toContain(`"${status}"`);
        expect(releaseTunnelRelayState).not.toHaveBeenCalled();
        expect(revokeViewerSession).not.toHaveBeenCalled();
        expect(warn, 'an ended tunnel of the device is no rejected one').not.toHaveBeenCalledWith(expect.stringContaining('Rejected tunnel'));
        warn.mockRestore();
        // A tunnel still open takes the result as before.
        const open = await answer(frame, true);
        for (const status of OPEN) expect(open).toContain(`"${status}"`);
        expect(releaseTunnelRelayState).toHaveBeenCalledExactlyOnceWith(TUNNEL);
        expect(revokeViewerSession).toHaveBeenCalledExactlyOnceWith(TUNNEL);
      }
    });

    it.each([
      ['a failed open', { commandId: `tun-open-${TUNNEL}`, status: 'failed', error: 'refused' }],
      ['a close', { commandId: `tun-closed-${TUNNEL}`, status: 'completed' }],
    ])('%s for a tunnel that is not the device\'s is still refused and logged, with no slots too', async (_name, frame) => {
      for (const slots of ['api-1,api-2', '']) {
        vi.stubEnv('BREEZE_API_SLOTS', slots);
        vi.mocked(releaseTunnelRelayState).mockClear();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await answer(frame, false);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('Rejected tunnel'));
        expect(releaseTunnelRelayState).not.toHaveBeenCalled();
        warn.mockRestore();
      }
    });

    it('an open that succeeds after its tunnel was closed is closed again, under an id the agent has not seen', async () => {
      await answer(opened, false, 'disconnected');
      expect(deliverAgentStopUntilTaken).toHaveBeenCalledExactlyOnceWith('agent-123', {
        id: `tun-close-${TUNNEL}-late`, type: 'tunnel_close', payload: { tunnelId: TUNNEL },
      });
    });

    it.each([
      ['a browser was quicker and the row is active', 'active', 'api-1,api-2'],
      ['the row is not committed yet, or is another device\'s', undefined, 'api-1,api-2'],
      ['no slots are configured, as on main', 'disconnected', ''],
    ])('but not when %s', async (_name, status, slots) => {
      vi.stubEnv('BREEZE_API_SLOTS', slots);
      await answer(opened, false, status);
      expect(deliverAgentStopUntilTaken).not.toHaveBeenCalled();
    });

    it('the answer to a stop goes to its delivery, with the authenticated agent', async () => {
      await answer({ commandId: 'tun-close-x', status: 'failed', error: 'command rejected, worker pool full' }, false);
      expect(noteAgentStopAnswer).toHaveBeenCalledExactlyOnceWith('agent-123', 'tun-close-x', 'failed', 'command rejected, worker pool full');
      vi.mocked(noteAgentStopAnswer).mockClear();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(noteAgentStopAnswer).mockReturnValueOnce(true);
      await answer({ commandId: 'term-stop-x', status: 'failed', error: 'session x not found' }, false);
      expect(noteAgentStopAnswer).toHaveBeenCalledExactlyOnceWith('agent-123', 'term-stop-x', 'failed', 'session x not found');
      expect(warn, 'it is no failed start').not.toHaveBeenCalledWith(expect.stringContaining('terminal start failure'));
      warn.mockRestore();
    });
  });

  it('rejects unexpected orphaned monitor results without a recorded dispatch', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'mon-monitor-1-123',
        status: 'completed',
        result: {
          monitorId: 'monitor-1',
          status: 'online',
          responseMs: 12
        }
      })
    } as any, ws as any);

    expect(db.select).not.toHaveBeenCalled();
    expect(vi.mocked(enqueueMonitorCheckResult)).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  // BREEZE-H: the orphaned monitor branch runs inside a SHORT org-scoped
  // transaction (agentWs.commandResult.orphaned since #3021); BullMQ enqueues
  // must still be wrapped in runOutsideDbContext so the #1105 tripwire in
  // bullmqQueue passes and nested DB work routes to the pool (the wrap does
  // not release the outer transaction's connection — dispatching after the
  // context closes is the deeper #1105 fix).
  it('enqueues an accepted monitor result via runOutsideDbContext (#1105, BREEZE-H)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    // onOpen: register the socket so sendCommandToAgent records the
    // orphaned-result expectation the monitor result is matched against.
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await handlers.onOpen({}, ws as any);

    sendCommandToAgent('agent-123', {
      id: 'mon-monitor-1-123',
      type: 'network_ping',
      payload: { monitorId: 'monitor-1' },
    } as any);

    // #5291 W04 — the monitor branch looks the probing device up so the result
    // row can be tenant-scoped (a partner-wide network check's definition owns
    // no org, so the device is the only tenant evidence there is).
    vi.mocked(db.select).mockReturnValue(
      selectAgentDevice([{ id: 'device-123', orgId: 'org-123' }]) as any,
    );

    vi.mocked(isRedisAvailable).mockReturnValue(true);
    let outsideDepth = 0;
    vi.mocked(runOutsideDbContext).mockImplementation((fn: any) => {
      outsideDepth++;
      try {
        return fn();
      } finally {
        outsideDepth--;
      }
    });
    // Record (not assert) inside the mock: the handler catches enqueue errors,
    // so a failing expect() inside the implementation would be swallowed.
    let enqueuedOutsideContext: boolean | null = null;
    vi.mocked(enqueueMonitorCheckResult).mockImplementation(async () => {
      enqueuedOutsideContext = outsideDepth > 0;
      return 'job-1';
    });

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'mon-monitor-1-123',
        status: 'completed',
        result: {
          monitorId: 'monitor-1',
          status: 'online',
          responseMs: 12
        }
      })
    } as any, ws as any);

    expect(enqueueMonitorCheckResult).toHaveBeenCalledTimes(1);
    expect(enqueueMonitorCheckResult).toHaveBeenCalledWith(
      'monitor-1',
      expect.objectContaining({ monitorId: 'monitor-1', status: 'online', responseMs: 12 }),
      expect.objectContaining({ source: 'route:agentWs:monitor-result' }),
      // #5291 W04 — the reporting device and ITS org travel with the result.
      { orgId: 'org-123', deviceId: 'device-123' },
    );
    expect(enqueuedOutsideContext).toBe(true);
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('drops terminal output for sessions not owned by the connected agent', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    vi.mocked(getActiveTerminalSession).mockReturnValue({
      agentId: 'agent-999',
      userId: 'user-1',
      deviceId: 'device-999',
      startedAt: new Date(),
      lastPongAt: Date.now(),
      userWs: wsMock() as any,
    } as any);

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'terminal_output',
        sessionId: 'session-123',
        data: 'whoami'
      })
    } as any, ws as any);

    expect(vi.mocked(handleTerminalOutput)).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('does not activate a desktop session from a desk-stop result', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'session-123' }]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-stop-session-123',
        status: 'completed',
        result: {
          sessionId: 'session-123',
          answer: 'fake-answer'
        }
      })
    } as any, ws as any);

    expect(db.update).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  // #2307: fielded agents confirm desk-stop with result {"stopped": true}.
  // The strict result schema must accept the key instead of dropping the
  // message as a malformed desk-command_result.
  it('accepts a desk-stop result carrying {"stopped": true} without a malformed-drop warn (#2307)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-stop-session-123',
        status: 'completed',
        result: { stopped: true }
      })
    } as any, ws as any);

    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('Dropping malformed desk-command_result')
    );
    // Message passes the fast-path schema and is acked like any other result.
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    warnSpy.mockRestore();
  });

  it('rejects desktop disconnect results with mismatched session IDs', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'session-123' }]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-disconnect-session-123',
        status: 'completed',
        result: {
          sessionId: 'session-other',
          event: 'peer_disconnected'
        }
      })
    } as any, ws as any);

    expect(db.update).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('hands a desk-clipsum summary to the clipboard audit, bound to the reporting device', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    recordDesktopClipboardSummaryMock.mockClear();

    const clipboard = {
      transfers: [{ direction: 'viewer_to_host', type: 'text', count: 1, bytes: 12 }],
      blocked: 0,
    };
    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-clipsum-session-123',
        status: 'completed',
        result: { sessionId: 'session-123', event: 'clipboard_summary', clipboard },
      }),
    } as any, ws as any);

    expect(recordDesktopClipboardSummaryMock).toHaveBeenCalledTimes(1);
    expect(recordDesktopClipboardSummaryMock).toHaveBeenCalledWith({
      sessionId: 'session-123',
      deviceId: 'device-123',
      clipboard,
    });
    // A summary never touches the session row.
    expect(db.update).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('hands a desk-userend report to the user-end recorder, bound to the reporting device (#10190 W06)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    recordDesktopSessionEndedByUserMock.mockClear();

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-userend-session-123',
        status: 'completed',
        result: { sessionId: 'session-123', event: 'ended_by_user' },
      }),
    } as any, ws as any);

    expect(recordDesktopSessionEndedByUserMock).toHaveBeenCalledTimes(1);
    expect(recordDesktopSessionEndedByUserMock).toHaveBeenCalledWith({ sessionId: 'session-123', deviceId: 'device-123' });
    // The report never ends the session itself: the agent's own stop sends
    // the normal desk-disconnect result, which stays the one terminal writer.
    expect(db.update).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('ignores a desk-userend report whose session id does not match its command id', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    recordDesktopSessionEndedByUserMock.mockClear();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-userend-session-123',
        status: 'completed',
        result: { sessionId: 'session-other', event: 'ended_by_user' },
      }),
    } as any, ws as any);

    expect(recordDesktopSessionEndedByUserMock).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Ignoring desk-userend report'));
    warnSpy.mockRestore();
  });

  it('reports a failed user-end record to error tracking', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    const failure = new Error('update failed');
    recordDesktopSessionEndedByUserMock.mockClear();
    recordDesktopSessionEndedByUserMock.mockRejectedValueOnce(failure);
    vi.mocked(captureException).mockClear();

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-userend-session-123',
        status: 'completed',
        result: { sessionId: 'session-123', event: 'ended_by_user' },
      }),
    } as any, ws as any);

    expect(captureException).toHaveBeenCalledWith(failure);
  });

  it('reports a clipboard audit write that failed instead of only logging it', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    const failure = new Error('audit insert failed');
    recordDesktopClipboardSummaryMock.mockClear();
    recordDesktopClipboardSummaryMock.mockRejectedValueOnce(failure);
    vi.mocked(captureException).mockClear();

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-clipsum-session-123',
        status: 'completed',
        result: { sessionId: 'session-123', event: 'clipboard_summary', clipboard: { transfers: [], blocked: 1 } },
      }),
    } as any, ws as any);

    // The audit row is lost; that must reach error tracking, not just stdout.
    expect(captureException).toHaveBeenCalledWith(failure);
  });

  it('ignores a desk-clipsum summary whose session id does not match its command id', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    recordDesktopClipboardSummaryMock.mockClear();

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-clipsum-session-123',
        status: 'completed',
        result: { sessionId: 'session-other', event: 'clipboard_summary', clipboard: { transfers: [], blocked: 1 } },
      }),
    } as any, ws as any);

    expect(recordDesktopClipboardSummaryMock).not.toHaveBeenCalled();
  });

  // #5300: the no-video watchdog records the swallowed capture error via
  // Session.StopWithReason/LastStopReason and the agent rides it as
  // `stopReason` in the desk-disconnect result (heartbeat.
  // sendDesktopDisconnectNotification / desktopDisconnectResultPayload).
  // remote_sessions.errorMessage should pick it up, the same channel the
  // startup-probe path (#5284/#5295) already fills on a desk-start failure.
  it('persists the agent stopReason into remote_sessions.errorMessage on peer disconnect (#5300)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    const sessionSetSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'session-123' }]),
      }),
    });
    vi.mocked(db.update).mockReturnValue({ set: sessionSetSpy } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-disconnect-session-123',
        status: 'completed',
        result: {
          sessionId: 'session-123',
          event: 'peer_disconnected',
          stopReason: 'GetDIBits failed: Win32 error 87 (0x57)',
        },
      }),
    } as any, ws as any);

    expect(sessionSetSpy).toHaveBeenCalledTimes(1);
    const setArg = sessionSetSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(setArg.status).toBe('disconnected');
    expect(setArg.endedAt).toBeInstanceOf(Date);
    // errorMessage is a sql`COALESCE(...)` fragment, not a plain string —
    // walk its leaves for the reason text and the column it guards on.
    const leaves = collectSqlLeafStrings(setArg.errorMessage);
    expect(leaves).toContain('GetDIBits failed: Win32 error 87 (0x57)');
    expect(leaves).toContain('remoteSessions.errorMessage');
  });

  it('leaves errorMessage untouched on a peer disconnect with no stopReason', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    const sessionSetSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'session-123' }]),
      }),
    });
    vi.mocked(db.update).mockReturnValue({ set: sessionSetSpy } as any);

    // Every non-#5300 disconnect (grace timeout, lifetime policy, operator
    // stop, darwin handoff, or simply an agent build predating this field)
    // omits stopReason entirely — behavior must be identical to before #5300.
    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-disconnect-session-123',
        status: 'completed',
        result: { sessionId: 'session-123', event: 'peer_disconnected' },
      }),
    } as any, ws as any);

    expect(sessionSetSpy).toHaveBeenCalledTimes(1);
    const setArg = sessionSetSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(setArg.status).toBe('disconnected');
    expect('errorMessage' in setArg).toBe(false);
  });

  describe('#10542 — peer drop during a viewer reconnect', () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const peerDrop = (result: Record<string, unknown> = {}) => ({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-disconnect-session-123',
        status: 'completed',
        result: { sessionId: 'session-123', event: 'peer_disconnected', ...result },
      }),
    });

    it('holds the end (no terminal write, no token revoke) when the drop follows a viewer reconnect', async () => {
      const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);
      vi.mocked(holdDesktopPeerDropForReconnect).mockResolvedValue('held');
      vi.mocked(isDesktopSessionOwnedByAgent).mockReturnValue(false);
      vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'session-123', terminalGeneration: 1 }]) as any);

      await handlers.onMessage(peerDrop() as any, ws as any);

      expect(holdDesktopPeerDropForReconnect).toHaveBeenCalledWith({
        sessionId: 'session-123',
        deviceId: 'device-123',
        stopReason: null,
        relayOwned: false,
      });
      expect(db.update).not.toHaveBeenCalled();
      expect(revokeViewerSession).not.toHaveBeenCalled();
      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    });

    it('Finding #5 unchanged: a drop with no reconnect in flight ends the session and revokes the viewer token at once', async () => {
      const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);
      vi.mocked(holdDesktopPeerDropForReconnect).mockResolvedValue('end_now');
      const sessionSetSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'session-123', terminalGeneration: 1 }]),
        }),
      });
      vi.mocked(db.update).mockReturnValue({ set: sessionSetSpy } as any);

      await handlers.onMessage(peerDrop() as any, ws as any);

      expect(sessionSetSpy).toHaveBeenCalledTimes(1);
      expect((sessionSetSpy.mock.calls[0]![0] as Record<string, unknown>).status).toBe('disconnected');
      expect(revokeViewerSession).toHaveBeenCalledWith('session-123');
    });

    it('passes the agent stop reason through, so a deliberate stop is never held', async () => {
      const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);
      vi.mocked(holdDesktopPeerDropForReconnect).mockResolvedValue('end_now');
      vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'session-123', terminalGeneration: 1 }]) as any);

      await handlers.onMessage(peerDrop({ stopReason: 'capture failed' }) as any, ws as any);

      expect(holdDesktopPeerDropForReconnect).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: 'capture failed' }),
      );
      expect(revokeViewerSession).toHaveBeenCalledWith('session-123');
    });

    it('ends at once when the hold decision itself throws', async () => {
      const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(holdDesktopPeerDropForReconnect).mockRejectedValue(new Error('boom'));
      vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'session-123', terminalGeneration: 1 }]) as any);

      await handlers.onMessage(peerDrop() as any, ws as any);

      expect(db.update).toHaveBeenCalled();
      expect(revokeViewerSession).toHaveBeenCalledWith('session-123');
      errSpy.mockRestore();
    });

    it('tells the hold decision when this agent owns a WebSocket-relay stream for the session', async () => {
      const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);
      vi.mocked(holdDesktopPeerDropForReconnect).mockResolvedValue('end_now');
      vi.mocked(isDesktopSessionOwnedByAgent).mockReturnValue(true);
      vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'session-123', terminalGeneration: 1 }]) as any);

      await handlers.onMessage(peerDrop() as any, ws as any);

      expect(holdDesktopPeerDropForReconnect).toHaveBeenCalledWith(expect.objectContaining({ relayOwned: true }));
    });

    it('a desk-userend report cuts a held session short, bound to the reporting device', async () => {
      const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);
      recordDesktopSessionEndedByUserMock.mockResolvedValue('recorded');

      await handlers.onMessage({
        data: JSON.stringify({
          type: 'command_result',
          commandId: 'desk-userend-session-123',
          status: 'completed',
          result: { sessionId: 'session-123', event: 'ended_by_user' },
        }),
      } as any, ws as any);

      expect(endHeldDesktopSessionNow).toHaveBeenCalledWith('session-123', 'device-123');
    });
  });

  it('rejects desktop start failures with mismatched session IDs', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'session-123' }]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-start-session-123',
        status: 'failed',
        result: {
          sessionId: 'session-other',
          error: 'bad session'
        }
      })
    } as any, ws as any);

    expect(db.update).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('rejects mismatched discovery job IDs in command results', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([
        {
          id: 'cmd-1',
          type: 'network_discovery',
          payload: { jobId: 'job-expected' },
          deviceId: 'device-123'
        }
      ]) as any);

    vi.mocked(db.update).mockReturnValue(updateResult() as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '33333333-3333-4333-8333-333333333333',
        status: 'completed',
        result: {
          jobId: 'job-other',
          hosts: [{ ip: '10.0.0.1', assetType: 'server', methods: ['ping'] }]
        }
      })
    } as any, ws as any);

    expect(vi.mocked(enqueueDiscoveryResults)).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  // #3530: the orphaned discovery path's mark-job-failed fallback used to only
  // console.error; a failure there left the job 'running' with nothing reported.
  it('reports an orphaned discovery result whose job cannot be marked failed', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    const jobId = '66666666-6666-4666-8666-666666666666';

    // Every lookup misses except the discovery job, so the result is orphaned
    // and lands on the discovery branch.
    vi.mocked(db.select).mockImplementation((() => ({
      from: (table: unknown) => {
        const rows = table === discoveryJobs
          ? [{ id: jobId, orgId: 'org-123', siteId: 'site-1', agentId: 'agent-123', status: 'running' }]
          : [];
        const tail: any = {
          where: () => tail, innerJoin: () => tail, leftJoin: () => tail, orderBy: () => tail,
          limit: () => Promise.resolve(rows),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
        };
        return tail;
      },
    })) as any);
    const writeErr = new Error('db unavailable');
    vi.mocked(db.update).mockReturnValue({
      set: () => ({ where: () => Promise.reject(writeErr), returning: () => Promise.reject(writeErr) }),
    } as any);

    await handlers.onMessage({
      data: JSON.stringify({ type: 'command_result', commandId: jobId, status: 'failed', error: 'scan aborted' })
    } as any, ws as any);

    expect(vi.mocked(captureException)).toHaveBeenCalledWith(writeErr, undefined,
      { command_result_phase: 'discovery_mark_failed' });
  });

  // A replayed command_result for a job that already left 'running' (completed,
  // failed or cancelled) must not be re-applied: no status write, no
  // enqueueDiscoveryResults. Only the recorded probe agent is checked today —
  // job status is not.
  it('rejects an orphaned discovery result for a job that is no longer running', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    const jobId = '77777777-7777-4777-8777-777777777777';

    vi.mocked(db.select).mockImplementation((() => ({
      from: (table: unknown) => {
        const rows = table === discoveryJobs
          ? [{ id: jobId, orgId: 'org-123', siteId: 'site-1', agentId: 'agent-123', status: 'completed' }]
          : [];
        const tail: any = {
          where: () => tail, innerJoin: () => tail, leftJoin: () => tail, orderBy: () => tail,
          limit: () => Promise.resolve(rows),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
        };
        return tail;
      },
    })) as any);
    vi.mocked(db.update).mockReturnValue(updateResult() as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: jobId,
        status: 'completed',
        result: {
          jobId,
          hosts: [{ ip: '10.0.0.1', assetType: 'server', methods: ['ping'] }]
        }
      })
    } as any, ws as any);

    expect(db.update).not.toHaveBeenCalled();
    expect(vi.mocked(enqueueDiscoveryResults)).not.toHaveBeenCalled();
  });

  describe('learned networks: the direct discovery result branch (#12369 W03a)', () => {
    const JOB_ID = '88888888-8888-4888-8888-888888888888';
    const PROFILE_ID = '99999999-9999-4999-8999-999999999999';
    const RECORD = { version: 1, mode: 'guarded', agentId: 'agent-123', deviceId: 'device-123',
      allowedNetworkIds: ['6c1d2e3f-4a5b-4c6d-8e7f-001122334455'], allowedGatewayIds: ['7c1d2e3f-4a5b-4c6d-8e7f-001122334455'],
      decidedAt: '2026-11-22T01:00:00.000Z' };
    const VN = { networkId: '6c1d2e3f-4a5b-4c6d-8e7f-001122334455', gatewayId: '7c1d2e3f-4a5b-4c6d-8e7f-001122334455',
      gatewayAddress: '192.168.1.1', gatewayMac: 'a4:2b:b0:11:22:9c', interfaceName: 'Ethernet' };
    const UNVERIFIED = { code: 'network_unverified' as const, message: GATE_FAILURE_MESSAGES.network_unverified };
    let sets: Array<Record<string, unknown>>;

    async function runningDiscoveryJob() {
      const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
      const connected = await connectedAgent('agent-123', preValidatedAgent);
      vi.mocked(db.select).mockImplementation((() => ({
        from: (table: unknown) => {
          const rows = table === discoveryJobs
            ? [{ id: JOB_ID, orgId: 'org-123', siteId: 'site-1', agentId: 'agent-123', status: 'running', profileId: PROFILE_ID, networkDispatch: RECORD }]
            : [];
          const tail: any = {
            where: () => tail, innerJoin: () => tail, leftJoin: () => tail, orderBy: () => tail,
            limit: () => Promise.resolve(rows),
            then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(rows).then(res, rej),
          };
          return tail;
        },
      })) as any);
      sets = [];
      vi.mocked(db.update).mockReturnValue({
        set: (v: Record<string, unknown>) => { sets.push(v); return { where: () => Promise.resolve([]), returning: () => Promise.resolve([]) }; },
      } as any);
      return connected;
    }

    it('stores a guarded refusal with its code', async () => {
      const { handlers, ws } = await runningDiscoveryJob();
      await handlers.onMessage({ data: JSON.stringify({
        type: 'command_result', commandId: JOB_ID, status: 'failed', errorCode: 'network_mismatch', error: 'x',
      }) } as any, ws as any);

      expect(sets).toEqual([expect.objectContaining({
        status: 'failed', errors: { code: 'network_mismatch', message: GATE_FAILURE_MESSAGES.network_mismatch },
      })]);
      expect(vi.mocked(verifyDiscoveryResult)).not.toHaveBeenCalled();
      expect(vi.mocked(enqueueDiscoveryResults)).not.toHaveBeenCalled();
    });

    it('stores a network_changed refusal with its code', async () => {
      const { handlers, ws } = await runningDiscoveryJob();
      await handlers.onMessage({ data: JSON.stringify({
        type: 'command_result', commandId: JOB_ID, status: 'failed', errorCode: 'network_changed', error: 'moved',
      }) } as any, ws as any);

      expect(sets).toEqual([expect.objectContaining({
        errors: { code: 'network_changed', message: GATE_FAILURE_MESSAGES.network_changed },
      })]);
    });

    it('discards an unverified result and enqueues nothing', async () => {
      const { handlers, ws } = await runningDiscoveryJob();
      vi.mocked(isRedisAvailable).mockReturnValue(true);
      vi.mocked(verifyDiscoveryResult).mockResolvedValueOnce({ ok: false, error: UNVERIFIED });

      await handlers.onMessage({ data: JSON.stringify({
        type: 'command_result', commandId: JOB_ID, status: 'completed',
        result: { jobId: JOB_ID, hosts: [{ ip: '192.168.1.20', assetType: 'printer', methods: ['ping'] }], verifiedNetwork: VN },
      }) } as any, ws as any);

      expect(vi.mocked(lockSitesForNetworkGate)).toHaveBeenCalledWith(['site-1'], 'shared');
      expect(vi.mocked(verifyDiscoveryResult)).toHaveBeenCalledWith({
        orgId: 'org-123', siteId: 'site-1', profileId: PROFILE_ID,
        attempt: { mode: 'guarded', allowedGatewayIds: RECORD.allowedGatewayIds }, verifiedNetwork: VN,
      });
      expect(sets).toEqual([expect.objectContaining({ status: 'failed', errors: UNVERIFIED })]);
      expect(vi.mocked(enqueueDiscoveryResults)).not.toHaveBeenCalled();
      vi.mocked(isRedisAvailable).mockReturnValue(false);
    });

    it('enqueues a verified result with its verifiedNetwork', async () => {
      const { handlers, ws } = await runningDiscoveryJob();
      vi.mocked(isRedisAvailable).mockReturnValue(true);
      vi.mocked(verifyDiscoveryResult).mockResolvedValueOnce({ ok: true, networkId: VN.networkId });

      await handlers.onMessage({ data: JSON.stringify({
        type: 'command_result', commandId: JOB_ID, status: 'completed',
        result: { jobId: JOB_ID, hosts: [{ ip: '192.168.1.20', assetType: 'printer', methods: ['ping'] }], verifiedNetwork: VN },
      }) } as any, ws as any);

      expect(vi.mocked(enqueueDiscoveryResults)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(enqueueDiscoveryResults).mock.calls[0]![9]).toEqual(VN);
      expect(sets).toEqual([]);
      vi.mocked(isRedisAvailable).mockReturnValue(false);
    });

    it('passes no verifiedNetwork to the queue for an unrestricted result', async () => {
      const { handlers, ws } = await runningDiscoveryJob();
      vi.mocked(isRedisAvailable).mockReturnValue(true);

      await handlers.onMessage({ data: JSON.stringify({
        type: 'command_result', commandId: JOB_ID, status: 'completed',
        result: { jobId: JOB_ID, hosts: [{ ip: '192.168.1.20', assetType: 'printer', methods: ['ping'] }] },
      }) } as any, ws as any);

      expect(vi.mocked(enqueueDiscoveryResults)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(enqueueDiscoveryResults).mock.calls[0]![9]).toBeUndefined();
      vi.mocked(isRedisAvailable).mockReturnValue(false);
    });
  });

  it('skips downstream processing when the command row was already completed by another result', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([
        {
          id: 'cmd-1',
          type: 'network_discovery',
          payload: { jobId: 'job-expected' },
          deviceId: 'device-123'
        }
      ]) as any);

    vi.mocked(db.update).mockReturnValue(updateResult([]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '55555555-5555-4555-8555-555555555555',
        status: 'completed',
        result: {
          jobId: 'job-expected',
          hosts: [{ ip: '10.0.0.1', assetType: 'server', methods: ['ping'] }]
        }
      })
    } as any, ws as any);

    expect(vi.mocked(enqueueDiscoveryResults)).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('fails the backup_verifications record when a critical verification payload is malformed (not left running)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([
        {
          id: 'cmd-verify-1',
          type: 'backup_verify',
          payload: {},
          deviceId: 'device-123'
        }
      ]) as any);

    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'cmd-verify-1' }]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '66666666-6666-4666-8666-666666666666',
        status: 'completed',
        // Missing the required `status` field — schema rejects, so the result is
        // a genuine malformed payload deepJsonParse cannot rescue.
        result: {
          filesVerified: 10
        }
      })
    } as any, ws as any);

    // device_commands still transitions to failed...
    expect(db.update).toHaveBeenCalled();
    // ...AND the linked backup_verifications row is driven to a terminal failed
    // state via the normal failure path (IMPORTANT #1, #2556) rather than being
    // stranded in 'running'/'pending' until the 30-min stale-timeout sweep.
    expect(vi.mocked(processBackupVerificationResult)).toHaveBeenCalledTimes(1);
    const [commandId, handed] = vi.mocked(processBackupVerificationResult).mock.calls[0]! as [
      string,
      { status: string; error?: string }
    ];
    expect(commandId).toBe('66666666-6666-4666-8666-666666666666');
    expect(handed.status).toBe('failed');
    expect(handed.error).toContain('Rejected malformed backup_verify result');
    expect(applyCommandAutomationTerminalMock).toHaveBeenCalledWith(expect.objectContaining({
      commandId: '66666666-6666-4666-8666-666666666666',
      result: expect.objectContaining({ status: 'failed' }),
    }));
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  // #11813: a verification the agent failed without starting it carries why
  // in errorCode; the verification row persists it as its reasonCode.
  it('hands a failed verification result its errorCode', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([
        { id: 'cmd-verify-queued', type: 'backup_verify', payload: {}, deviceId: 'device-123' },
      ]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'cmd-verify-queued' }]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '77777777-7777-4777-8777-777777777777',
        status: 'failed',
        exitCode: 1,
        error: 'verification was not started',
        errorCode: 'verification_queue_expired',
      })
    } as any, ws as any);

    expect(vi.mocked(processBackupVerificationResult)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(processBackupVerificationResult).mock.calls[0]![1]).toMatchObject({
      status: 'failed',
      errorCode: 'verification_queue_expired',
    });
  });

  it('fails the backup_verifications record when verification stdout exceeds the size limit', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([
        {
          id: 'cmd-verify-2',
          type: 'backup_verify',
          payload: {},
          deviceId: 'device-123'
        }
      ]) as any);

    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'cmd-verify-2' }]) as any);

    // stdout beyond CRITICAL_RESULT_STDOUT_MAX_BYTES (1 MiB) trips
    // ensureCriticalResultSizeLimits, which is the second way a critical result
    // gets rejected.
    const oversizeStdout = 'x'.repeat(1_048_576 + 16);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '77777777-7777-4777-8777-777777777777',
        status: 'completed',
        stdout: oversizeStdout,
      })
    } as any, ws as any);

    expect(db.update).toHaveBeenCalled();
    expect(vi.mocked(processBackupVerificationResult)).toHaveBeenCalledTimes(1);
    const [, handed] = vi.mocked(processBackupVerificationResult).mock.calls[0]! as [
      string,
      { status: string; error?: string }
    ];
    expect(handed.status).toBe('failed');
    expect(handed.error).toContain('exceeds');
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('rejects mismatched SNMP device IDs in command results', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([
        {
          id: 'cmd-1',
          type: 'snmp_poll',
          payload: { deviceId: 'snmp-expected' },
          deviceId: 'device-123'
        }
      ]) as any);

    vi.mocked(db.update).mockReturnValue(updateResult() as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '44444444-4444-4444-8444-444444444444',
        status: 'completed',
        result: {
          deviceId: 'snmp-other',
          metrics: [{ oid: '1.3.6.1.2.1.1.3.0', name: 'sysUpTime', value: 42, timestamp: new Date().toISOString() }]
        }
      })
    } as any, ws as any);

    expect(vi.mocked(enqueueSnmpPollResults)).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  // #5393: restore progress reuses backup_progress with a non-job commandId,
  // emitted per file. Only the first drop may log; repeats are silent.
  it('logs an unmatched backup_progress drop once, not per message (#5393)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const handlers = createAgentWsHandlers('agent-5393', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    resetUnmatchedBackupProgressCache();
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});

    for (let i = 0; i < 5; i++) {
      await handlers.onMessage({
        data: JSON.stringify({
          type: 'backup_progress',
          commandId: 'restore-5393-not-a-uuid',
          progress: { filesDone: i },
        })
      } as any, ws as any);
    }

    const dropLogs = debugSpy.mock.calls.filter((c) => String(c[0]).includes('Dropping backup_progress'));
    expect(dropLogs).toHaveLength(1);
    debugSpy.mockRestore();
  });

  // H5: malformed term-* command_result is dropped without DB call
  it('drops malformed term-* command_result without touching DB (H5)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Invalid status value — schema rejects before any DB lookup
    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'term-start-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'totally-not-a-real-status',
        result: { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
      })
    } as any, ws as any);

    expect(db.update).not.toHaveBeenCalled();
    expect(db.select).not.toHaveBeenCalled();
    // No ack on malformed fast-path messages — they are silently dropped after warn.
    expect(ws.send).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Dropping malformed term-command_result'));
    warnSpy.mockRestore();
  });

  it('drops malformed terminal_output without invoking handleTerminalOutput (H5)', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Missing required `data` field
    await handlers.onMessage({
      data: JSON.stringify({
        type: 'terminal_output',
        sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      })
    } as any, ws as any);

    expect(vi.mocked(handleTerminalOutput)).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Dropping malformed terminal_output'));
    warnSpy.mockRestore();
  });

  // M-D1: 10 cross-tenant drops within 5 min triggers warn
  it('emits cross-tenant probe warning after threshold drops (M-D1)', async () => {
    __resetCrossTenantDropsForTest();
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
    const handlers = createAgentWsHandlers('agent-malicious', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    // Owner mismatch: session belongs to a DIFFERENT agent
    vi.mocked(getActiveTerminalSession).mockReturnValue({
      agentId: 'other-agent',
      userId: 'user-1',
      deviceId: 'device-other',
      startedAt: new Date(),
      lastPongAt: Date.now(),
      userWs: wsMock() as any,
    } as any);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Send 10 schema-passing-but-ownership-failing terminal_output messages.
    for (let i = 0; i < 10; i += 1) {
      // DO NOT "simplify" this reconnect away — without it the loop cannot
      // reach 10 drops at all, and the test silently stops proving anything.
      // The 5th drop auto-suspends the token, which closes the socket AND
      // evicts it from `activeConnections`. An evicted socket now fails the
      // delivery-epoch proof, so its later frames are dropped before they can
      // be counted — reaching the legacy 10-drop breadcrumb takes an actual
      // reconnect, which is exactly what a hostile client does while the
      // fire-and-forget suspend write is still in flight. The probe counter is
      // per-agent-per-process and deliberately survives that reconnect.
      if (!isAgentConnected('agent-malicious')) {
        await connectAgentSocket(handlers, ws);
      }
      await handlers.onMessage({
        data: JSON.stringify({
          type: 'terminal_output',
          sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          data: 'probe',
        })
      } as any, ws as any);
    }

    // The probe-pattern warning is emitted exactly once after the threshold.
    const probeWarnings = warnSpy.mock.calls.filter(call =>
      typeof call[0] === 'string' && call[0].includes('cross-tenant probe pattern')
    );
    expect(probeWarnings.length).toBe(1);
    expect(probeWarnings[0]?.[0]).toContain('agent=agent-malicious');
    expect(probeWarnings[0]?.[0]).toContain('drops=10');
    warnSpy.mockRestore();
  });

  // Task 18: 5 cross-tenant drops within 5 min auto-suspends the agent token.
  // A session missing from THIS process's local map (never seen the mismatch
  // getActiveTerminalSession mocks above exercise) is not, on its own,
  // evidence of a probe — it's also what a just-closed session or an API
  // restart looks like from here. These prove the discriminator: only a
  // session that resolves (via DB) to a DIFFERENT device counts.
  describe('terminal_output for a session absent from the local map', () => {
    it('does NOT count the drop, and does NOT suspend, when the session resolves to the SENDER\'S OWN device', async () => {
      __resetCrossTenantDropsForTest();
      const preValidatedAgent = { deviceId: 'device-own', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-own', partnerId: 'partner-own' };
      const handlers = createAgentWsHandlers('agent-absent-own', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);

      vi.mocked(getActiveTerminalSession).mockReturnValue(undefined);
      // The session's real device_id (as a DB lookup would report it) IS the
      // sender's own device — a just-closed session or a fresh replica that
      // never saw this session, not a probe.
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([{ deviceId: 'device-own' }]) as any);
      const updateSet = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
      vi.mocked(db.update).mockReturnValue({ set: updateSet } as any);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      for (let i = 0; i < 10; i += 1) {
        await handlers.onMessage({
          data: JSON.stringify({
            type: 'terminal_output',
            sessionId: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
            data: 'trailing output after close',
          }),
        } as any, ws as any);
      }
      await new Promise((r) => setImmediate(r));

      expect(updateSet).not.toHaveBeenCalled();
      expect(vi.mocked(handleTerminalOutput)).not.toHaveBeenCalled();
      const suspendLogs = warnSpy.mock.calls.filter(call =>
        typeof call[0] === 'string' && call[0].includes('auto-suspending agent token'));
      expect(suspendLogs.length).toBe(0);
      warnSpy.mockRestore();
    });

    it('DOES count the drop, and DOES suspend after threshold, when the session resolves to a DIFFERENT device', async () => {
      __resetCrossTenantDropsForTest();
      const preValidatedAgent = { deviceId: 'device-mine', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-mine', partnerId: 'partner-mine' };
      const handlers = createAgentWsHandlers('agent-absent-foreign', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);

      vi.mocked(getActiveTerminalSession).mockReturnValue(undefined);
      // DB says this session genuinely belongs to a DIFFERENT device — a real
      // cross-tenant probe, indistinguishable from the benign case above by
      // the local in-memory map alone.
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([{ deviceId: 'device-someone-elses' }]) as any);
      const updateSet = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
      vi.mocked(db.update).mockReturnValue({ set: updateSet } as any);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      for (let i = 0; i < 5; i += 1) {
        await handlers.onMessage({
          data: JSON.stringify({
            type: 'terminal_output',
            sessionId: 'ffffffff-ffff-4fff-8fff-fffffffffff2',
            data: 'probe',
          }),
        } as any, ws as any);
      }
      await new Promise((r) => setImmediate(r));

      expect(updateSet).toHaveBeenCalledTimes(1);
      expect(updateSet.mock.calls[0]?.[0]).toMatchObject({ agentTokenSuspendedReason: 'cross-tenant-probe' });
      warnSpy.mockRestore();
    });

    it('does NOT count the drop when the session does not resolve in the DB at all (fail-safe on lookup failure/no row)', async () => {
      __resetCrossTenantDropsForTest();
      const preValidatedAgent = { deviceId: 'device-fs', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-fs', partnerId: 'partner-fs' };
      const handlers = createAgentWsHandlers('agent-absent-norow', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);

      vi.mocked(getActiveTerminalSession).mockReturnValue(undefined);
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any); // no such session in the DB
      const updateSet = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
      vi.mocked(db.update).mockReturnValue({ set: updateSet } as any);

      for (let i = 0; i < 10; i += 1) {
        await handlers.onMessage({
          data: JSON.stringify({
            type: 'terminal_output',
            sessionId: 'ffffffff-ffff-4fff-8fff-fffffffffff3',
            data: 'probe',
          }),
        } as any, ws as any);
      }
      await new Promise((r) => setImmediate(r));

      expect(updateSet).not.toHaveBeenCalled();
    });
  });

  describe('Task 18 — agent token auto-suspend on cross-tenant probe', () => {
    it('suspends the agent token after SUSPEND_THRESHOLD (5) cross-tenant drops', async () => {
      __resetCrossTenantDropsForTest();
      const preValidatedAgent = { deviceId: 'device-abc', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-abc', partnerId: 'partner-abc' };
      const handlers = createAgentWsHandlers('agent-task18-suspend', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);

      // Owner mismatch: every terminal_output is for a session owned by
      // somebody else, so each one increments the cross-tenant counter.
      vi.mocked(getActiveTerminalSession).mockReturnValue({
        agentId: 'other-agent',
        userId: 'user-1',
        deviceId: 'device-other',
        startedAt: new Date(),
        lastPongAt: Date.now(),
        userWs: wsMock() as any,
      } as any);

      // Capture the suspend UPDATE so we can assert it ran exactly once.
      const updateSet = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.update).mockReturnValue({ set: updateSet } as any);

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // Fire 5 probes — the 5th should trip the suspend.
      for (let i = 0; i < 5; i += 1) {
        await handlers.onMessage({
          data: JSON.stringify({
            type: 'terminal_output',
            sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            data: 'probe',
          }),
        } as any, ws as any);
      }

      // Let the fire-and-forget suspend microtask settle.
      await new Promise((r) => setImmediate(r));

      // The DB UPDATE fires once with the suspend columns set.
      expect(updateSet).toHaveBeenCalledTimes(1);
      const updateArg = updateSet.mock.calls[0]?.[0];
      expect(updateArg).toMatchObject({
        agentTokenSuspendedReason: 'cross-tenant-probe',
      });
      expect(updateArg.agentTokenSuspendedAt).toBeInstanceOf(Date);

      // Console log surfaced the suspension.
      const suspendLogs = warnSpy.mock.calls.filter(call =>
        typeof call[0] === 'string' && call[0].includes('auto-suspending agent token')
      );
      expect(suspendLogs.length).toBe(1);
      expect(suspendLogs[0]?.[0]).toContain('device=device-abc');
      expect(suspendLogs[0]?.[0]).toContain('drops=5');
      warnSpy.mockRestore();
    });

    it('does NOT suspend after only 4 drops (below the threshold)', async () => {
      __resetCrossTenantDropsForTest();
      const preValidatedAgent = { deviceId: 'device-not-yet', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-x', partnerId: 'partner-x' };
      const handlers = createAgentWsHandlers('agent-task18-undercount', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);

      vi.mocked(getActiveTerminalSession).mockReturnValue({
        agentId: 'other-agent',
        userId: 'user-1',
        deviceId: 'device-other',
        startedAt: new Date(),
        lastPongAt: Date.now(),
        userWs: wsMock() as any,
      } as any);

      const updateSet = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.update).mockReturnValue({ set: updateSet } as any);

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      for (let i = 0; i < 4; i += 1) {
        await handlers.onMessage({
          data: JSON.stringify({
            type: 'terminal_output',
            sessionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            data: 'probe',
          }),
        } as any, ws as any);
      }

      await new Promise((r) => setImmediate(r));

      // No suspend yet — the counter is at 4, threshold is 5.
      expect(updateSet).not.toHaveBeenCalled();
      const suspendLogs = warnSpy.mock.calls.filter(call =>
        typeof call[0] === 'string' && call[0].includes('auto-suspending agent token')
      );
      expect(suspendLogs.length).toBe(0);
      warnSpy.mockRestore();
    });

    it('a delayed old-socket close cannot clear the current generation probe counter', async () => {
      __resetCrossTenantDropsForTest();
      const context = {
        deviceId: 'device-counter-race',
        agentId: 'agent-counter-race',
        siteId: 'site-test',
        installIncarnation: 1,
        orgId: 'org-race',
        partnerId: 'partner-race',
      };
      const oldHandlers = createAgentWsHandlers('agent-counter-race', context);
      const oldWs = wsMock();
      await connectAgentSocket(oldHandlers, oldWs);
      const currentHandlers = createAgentWsHandlers('agent-counter-race', context);
      const currentWs = wsMock();
      await connectAgentSocket(currentHandlers, currentWs);

      vi.mocked(getActiveTerminalSession).mockReturnValue({
        agentId: 'other-agent',
        userId: 'user-1',
        deviceId: 'device-other',
        startedAt: new Date(),
        lastPongAt: Date.now(),
        userWs: wsMock() as any,
      } as any);
      const updateSet = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.update).mockReturnValue({ set: updateSet } as any);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const probe = {
        data: JSON.stringify({
          type: 'terminal_output',
          sessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          data: 'probe',
        }),
      } as any;

      for (let i = 0; i < 4; i += 1) {
        await currentHandlers.onMessage(probe, currentWs as any);
      }
      await oldHandlers.onClose({}, oldWs as any);
      await currentHandlers.onMessage(probe, currentWs as any);
      await new Promise((resolve) => setImmediate(resolve));

      expect(updateSet).toHaveBeenCalledTimes(1);
      warnSpy.mockRestore();
    });

    it('suspends only once even when probes continue past threshold', async () => {
      __resetCrossTenantDropsForTest();
      const preValidatedAgent = { deviceId: 'device-once', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-y', partnerId: 'partner-y' };
      const handlers = createAgentWsHandlers('agent-task18-once', preValidatedAgent);
      const ws = wsMock();
      await connectAgentSocket(handlers, ws);

      vi.mocked(getActiveTerminalSession).mockReturnValue({
        agentId: 'other-agent',
        userId: 'user-1',
        deviceId: 'device-other',
        startedAt: new Date(),
        lastPongAt: Date.now(),
        userWs: wsMock() as any,
      } as any);

      const updateSet = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.update).mockReturnValue({ set: updateSet } as any);

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // 15 probes — only the 5th should trip the suspend.
      for (let i = 0; i < 15; i += 1) {
        await handlers.onMessage({
          data: JSON.stringify({
            type: 'terminal_output',
            sessionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
            data: 'probe',
          }),
        } as any, ws as any);
      }

      await new Promise((r) => setImmediate(r));

      expect(updateSet).toHaveBeenCalledTimes(1);
      warnSpy.mockRestore();
    });
  });

  // H4: connection without Bearer header returns 401 (and rejects ?token=)
  describe('H4 — agent WS auth', () => {
    function makeStubUpgrade() {
      // Stub upgradeWebSocket so route mounting doesn't require a real WS.
      // If middleware lets the request through, this is what runs.
      return (_handler: unknown) => async (_c: any) => new Response('ws', { status: 101 });
    }

    it('rejects connection without Authorization: Bearer header', async () => {
      const app = createAgentWsRoutes(makeStubUpgrade());
      const res = await app.request('/00000000-0000-4000-8000-000000000000/ws');
      expect(res.status).toBe(401);
    });

    it('does NOT accept token via ?token= query param (H4 fallback removed)', async () => {
      const app = createAgentWsRoutes(makeStubUpgrade());
      const res = await app.request('/00000000-0000-4000-8000-000000000000/ws?token=brz_should_be_ignored');
      // Without a Bearer header we reject as 401 even when ?token= is supplied.
      expect(res.status).toBe(401);
    });
  });

  function queueWsCredential(token: string) {
    vi.mocked(getAgentTenantState).mockResolvedValue("active");
    vi.mocked(db.select).mockReturnValueOnce({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [{
      id: 'ws-budget-device', orgId: 'ws-budget-org', partnerId: 'ws-budget-partner', status: 'online',
      agentTokenHash: createHash('sha256').update(token).digest('hex'), previousTokenHash: null,
      previousTokenExpiresAt: null, watchdogTokenHash: null, previousWatchdogTokenHash: null,
      previousWatchdogTokenExpiresAt: null, agentTokenSuspendedAt: null,
    }] }) }) }) } as any);
  }

  it('leaves device connection budget untouched for a credential-free request', async () => {
    vi.mocked(rateLimiter).mockClear();
    const app = createAgentWsRoutes((() => async () => new Response('ok')) as any);
    expect((await app.request('/budget-unauthenticated/ws')).status).toBe(401);
    expect(rateLimiter).not.toHaveBeenCalled();
  });

  describe('missing-Bearer warning state', () => {
    afterEach(() => {
      __resetMissingBearerWarnStateForTests();
    });

    it('keeps the warned-agent map at or below its cap over a long run of distinct ids', async () => {
      __resetMissingBearerWarnStateForTests();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const app = createAgentWsRoutes((() => async () => new Response('ok')) as any);
      const total = MISSING_BEARER_WARN_MAX_TRACKED * 3;
      for (let i = 0; i < total; i += 1) {
        expect((await app.request(`/agent-distinct-${i}/ws`)).status).toBe(401);
        expect(__missingBearerWarnStateSizeForTests()).toBeLessThanOrEqual(MISSING_BEARER_WARN_MAX_TRACKED);
      }
      warn.mockRestore();
    });

    it('does not write a long or unusual URL id into the log or the map key', async () => {
      __resetMissingBearerWarnStateForTests();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const app = createAgentWsRoutes((() => async () => new Response('ok')) as any);
      const longId = 'a'.repeat(4000);
      expect((await app.request(`/${longId}/ws`)).status).toBe(401);
      expect((await app.request(`/bad%0Aline/ws`)).status).toBe(401);
      const logged = warn.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logged).not.toContain(longId);
      expect(logged).not.toContain('bad\nline');
      expect(__missingBearerWarnStateSizeForTests()).toBeLessThanOrEqual(1);
      warn.mockRestore();
    });

    it('writes at most the tracked-id cap of missing-Bearer lines per period, however many distinct ids arrive', async () => {
      __resetMissingBearerWarnStateForTests();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const app = createAgentWsRoutes((() => async () => new Response('ok')) as any);
      const total = MISSING_BEARER_WARN_MAX_TRACKED * 3;
      for (let i = 0; i < total; i += 1) {
        await app.request(`/agent-volume-${i}/ws`);
      }
      const lines = warn.mock.calls.filter((args) => String(args[0]).includes('without Authorization: Bearer'));
      expect(lines.length).toBeLessThanOrEqual(MISSING_BEARER_WARN_MAX_TRACKED);
      warn.mockRestore();
    });

    it('reports the number of suppressed missing-Bearer lines once the period ends', async () => {
      __resetMissingBearerWarnStateForTests();
      vi.useFakeTimers({ toFake: ['Date'] });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
        const app = createAgentWsRoutes((() => async () => new Response('ok')) as any);
        const total = MISSING_BEARER_WARN_MAX_TRACKED + 40;
        for (let i = 0; i < total; i += 1) {
          await app.request(`/agent-suppressed-${i}/ws`);
        }
        vi.setSystemTime(new Date('2026-12-05T01:00:01Z'));
        await app.request('/agent-after-period/ws');
        const logged = warn.mock.calls.map((args) => args.join(' '));
        expect(logged.some((line) => /suppressed 40 /.test(line))).toBe(true);
        expect(logged.some((line) => line.includes('agent-after-period'))).toBe(true);
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it('reports the suppressed count when the period ends even if no later warning arrives', async () => {
      __resetMissingBearerWarnStateForTests();
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
        const app = createAgentWsRoutes((() => async () => new Response('ok')) as any);
        for (let i = 0; i < MISSING_BEARER_WARN_MAX_TRACKED + 7; i += 1) {
          await app.request(`/agent-quiet-after-${i}/ws`);
        }
        const countLines = () => warn.mock.calls.map((args) => args.join(' ')).filter((line) => /suppressed \d+ /.test(line));
        expect(countLines()).toEqual([]);
        vi.advanceTimersByTime(60 * 60 * 1000 + 1);
        expect(countLines()).toHaveLength(1);
        expect(countLines()[0]).toMatch(/suppressed 7 /);
        // Written once: a later warning does not repeat it.
        await app.request('/agent-quiet-later/ws');
        expect(countLines()).toHaveLength(1);
      } finally {
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it('still warns once per well-formed agent id within the debounce window', async () => {
      __resetMissingBearerWarnStateForTests();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const app = createAgentWsRoutes((() => async () => new Response('ok')) as any);
      await app.request('/agent-repeat/ws');
      await app.request('/agent-repeat/ws');
      const hits = warn.mock.calls.filter((args) => String(args[0]).includes('agent-repeat'));
      expect(hits).toHaveLength(1);
      warn.mockRestore();
    });
  });

  it('leaves the device connection budget untouched for a missing or wrong credential while the budget store is up', async () => {
    const { getRedis } = await import('../services/redis');
    vi.mocked(getRedis).mockReturnValue({} as any);
    vi.mocked(rateLimiter).mockClear();
    const app = createAgentWsRoutes((() => async () => new Response('ok')) as any);
    expect((await app.request('/budget-unauthenticated/ws')).status).toBe(401);
    queueWsCredential('brz_budget_token_right');
    const wrong = await app.request('/budget-unauthenticated/ws', { headers: { Authorization: 'Bearer brz_budget_token_wrong' } });
    expect(wrong.status).toBe(401);
    expect(rateLimiter).not.toHaveBeenCalled();
  });

  // M-D2: rate limiter calls the Redis helper with the expected key/limit
  it('M-D2 rate limiter delegates to Redis sliding-window helper', async () => {
    const { getRedis } = await import('../services/redis');
    // Pretend Redis is available so the helper is consulted (not in-memory fallback).
    const fakeRedis = {} as any;
    vi.mocked(getRedis).mockReturnValue(fakeRedis);
    queueWsCredential("brz_budget_token_one");

    const app = createAgentWsRoutes(((_handler: unknown) => async (_c: any) => new Response('ws', { status: 101 })) as any);
    await app.request('/agent-xyz/ws', { headers: { Authorization: 'Bearer brz_budget_token_one' } });

    expect(rateLimiter).toHaveBeenCalledWith(
      fakeRedis,
      'agentws:conn:agent-xyz',
      6,
      60
    );
  });

  it('M-D2 rejects with 429 when Redis rate-limit helper returns not allowed', async () => {
    const { getRedis } = await import('../services/redis');
    vi.mocked(getRedis).mockReturnValue({} as any);
    queueWsCredential("brz_budget_token_two");
    vi.mocked(rateLimiter).mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date() });

    const app = createAgentWsRoutes(((_handler: unknown) => async (_c: any) => new Response('ws', { status: 101 })) as any);
    const res = await app.request('/agent-overlimit/ws', { headers: { Authorization: 'Bearer brz_budget_token_two' } });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
  });
});

// Task 7 — backup command_result non-terminal guards. Unit coverage for the
// extracted predicates/appliers (isBackupStartedAck, isLegacyBackupTimeoutResult,
// applyBackupStartedAck, tryParseBackupResultPayload) lives in
// backupProgress.test.ts. These tests instead exercise the REAL guard
// placement inside agentWs's orphaned command_result path — a backup job's
// commandId has no device_commands row, so a result for it always resolves
// via processOrphanedCommandResult — proving the started-ack and legacy
// timeout guards return BEFORE consumeDispatchedExpectation runs (so the
// one-shot expectation survives for the real terminal result), while a
// genuine failure or a completed result still falls through to consume it.
describe('backup command_result non-terminal guards (guard ordering integration)', () => {
  const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
  const jobId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const backupJobRow = { id: jobId, orgId: 'org-123', deviceId: 'device-123', agentId: 'agent-123' };

  async function sendRunResult(result: object | string, queued: boolean) {
    vi.mocked(isRedisAvailable).mockReturnValue(queued);
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([backupJobRow]) as any);
    vi.mocked(checkDispatchedExpectation).mockResolvedValue('outstanding');
    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result', commandId: jobId, status: 'completed', result,
      }),
    } as any, ws as any);
  }

  async function enqueueRunResult(stdout: object) {
    await sendRunResult(JSON.stringify(stdout), true);
    expect(enqueueBackupResults).toHaveBeenCalledOnce();
    return JSON.stringify(vi.mocked(enqueueBackupResults).mock.calls[0]![3]);
  }

  const fit = { seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0, seedFit: true };
  it.each([true, false])('keeps the fit echoes from an outbox replay (queued %s)', async (queued) => {
    const result = {
      ...fit, jobId, status: 'completed', snapshot: { id: 'new', baseSnapshotId: 'parent' },
      filesBackedUp: 3, bytesBackedUp: 18, referencedFiles: 1, attestation: { statement: 'signed' },
    };
    vi.mocked(applyBackupCommandResultToJob).mockResolvedValue({
      applied: true, snapshotDbId: 'db-new', providerSnapshotId: 'new',
    });
    await sendRunResult(result, queued);
    if (queued) {
      const { backupProcessResultSchema } = await import('../jobs/queueSchemas');
      const { backupCommandResultSchema } = await import('./backup/resultSchemas');
      const call = vi.mocked(enqueueBackupResults).mock.calls[0]!;
      expect(call[0]).toBe(jobId);
      expect(call[5]).toMatchObject({ dispatchExpectationVerified: true });
      const payload = backupProcessResultSchema.parse(JSON.parse(JSON.stringify(call[3])));
      expect(backupCommandResultSchema.parse(payload)).toEqual(result);
    } else {
      expect(applyBackupCommandResultToJob).toHaveBeenCalledWith(expect.objectContaining({
        jobId, dispatchExpectationVerified: true, result: expect.objectContaining(result),
      }));
    }
  });

  it('preserves a fit with coverage for the job to reject', async () => {
    const result = { ...fit, seedCoverageKind: 'seed_checkpoint', snapshotId: 'new' };
    expect(JSON.parse(await enqueueRunResult(result))).toMatchObject(result);
  });

  it('keeps snapshot coverage identifiers and the parent for fit checks without forwarding paths', async () => {
    const { backupProcessResultSchema } = await import('../jobs/queueSchemas');
    const { backupCommandResultSchema } = await import('./backup/resultSchemas');
    const snapshot = {
      id: 'new', baseSnapshotId: 'parent', coverageKind: 'seed_checkpoint',
      coverage: { seriesId: null, ordinal: 1 }, seedExcludeFingerprint: 'a'.repeat(64),
    };
    const queued = backupProcessResultSchema.parse(JSON.parse(await enqueueRunResult({
      status: 'partial', seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0, seedCoverageKind: 'seed_checkpoint',
      snapshot: { ...snapshot, coverage: { ...snapshot.coverage, pendingRoots: ['private'] } },
    })));
    expect(queued.agentStatus).toBe('partial');
    expect(backupCommandResultSchema.parse(queued).snapshot).toStrictEqual(snapshot);
  });

  // Outbox Flush resends the original CommandResult, including its JSON string.
  // Exercise both schemas and the hand-maintained forwarding literal.
  it.each(['outbox', 'tier 3', 'tier 4', 'declined'] as const)('forwards seed result through Redis (%s)', async (transport) => {
    const { backupProcessResultSchema } = await import('../jobs/queueSchemas');
    const { backupCommandResultSchema, pickSeedResult } = await import('./backup/resultSchemas');
    const seed = {
      seedCoverageKind: 'seed_checkpoint', seedSeriesId: jobId, seedOrdinal: 2, seedBaseEpoch: 1,
      seedCaptureStartedAt: '2026-12-08T10:00:00Z', seedCaptureEndedAt: '2026-12-08T11:00:00Z',
      seedCutoffAt: '2026-12-08T10:00:00Z', seedFilesCovered: 5, seedFilesCoveredOnly: 3, seedBytesCovered: 100, seedBytesCoveredCumulative: true,
      seedFilesInventoried: 6, seedBytesInventoried: 120, seedFilesCarried: 4, seedFilesReplaced: 1,
      seedFilesDroppedByFilter: 1, seedFilesDroppedDeleted: 0, seedBytesRemaining: 20,
      seedInventoryComplete: true, seedStopReason: 'slice_time', seedUnknownSubtrees: 0,
      seedOutstandingFiles: 1, seedLiveRoots: 0,
    };
    const snapshot = { id: 'snap-2', timestamp: seed.seedCaptureEndedAt, size: 100, formatVersion: 3, baseSnapshotId: 'snap-1' };
    const summary = { id: jobId, startedAt: seed.seedCaptureStartedAt, completedAt: seed.seedCaptureEndedAt,
      filesBackedUp: 5, bytesBackedUp: 100, status: 'completed' };
    const decline = { seedDeclinedReason: 'unsupported_destination' };
    const stdout = {
      outbox: { ...summary, ...seed, snapshot, attestation: { statement: 'signed' } },
      declined: { ...summary, ...decline, snapshot },
      // reduceToScalars keeps snapshotIdentityKeys and clears the files array.
      'tier 3': { ...summary, ...seed, snapshot: { ...snapshot, files: [] },
        warning: 'detail field(s) omitted (attestation, snapshot): the result exceeded the 4934464 byte server result budget' },
      // lastResortStdout promotes snapshot.id and drops every seed scalar.
      'tier 4': { id: jobId, status: 'completed', snapshotId: snapshot.id,
        warning: 'backup result exceeded the 4934464 byte server result budget and was reduced to a terminal status; detail was dropped' },
    }[transport]!;
    const queued = backupProcessResultSchema.parse(JSON.parse(await enqueueRunResult(stdout)));
    const result = backupCommandResultSchema.parse(queued);
    if (transport === 'outbox' || transport === 'tier 3') expect(result).toMatchObject(seed);
    if (transport === 'declined') expect(result).toMatchObject(decline);
    expect(pickSeedResult(result)).toStrictEqual(transport === 'declined' ? decline : transport === 'tier 4' ? {} : seed);
    if (transport === 'tier 4') expect(result.snapshotId).toBe(snapshot.id);
    if (transport === 'tier 3') expect(result.snapshot).toEqual({ ...snapshot, files: [] });
  });

  it('rejects malformed seed result fields at both ingress and queue boundaries', async () => {
    const { backupProcessResultSchema } = await import('../jobs/queueSchemas');
    const { backupCommandResultSchema } = await import('./backup/resultSchemas');
    for (const schema of [backupCommandResultSchema, backupProcessResultSchema]) {
      for (const invalid of [
        { seedOrdinal: 0 }, { seedFilesCarried: -1 }, { seedBytesCovered: 1.5 }, { seedBaseEpoch: '1' },
        { seedCoverageKind: 'completed' }, { seedSeriesId: 'bogus' }, { seedCaptureEndedAt: 'not-a-date' },
        { seedDeclinedReason: 'unknown' }, { seedStopReason: {} }, { seedInventoryComplete: 1 },
        { seedFit: 'true' }, { seedFit: null }, { seedFit: false },
      ]) {
        expect(schema.safeParse({ status: 'completed', ...invalid }).success).toBe(false);
      }
    }
  });

  it.each(['off', 'on'])('ordinary backup without capability keeps queue bytes (flag %s)', async (flag) => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
    try {
      const bytes = await enqueueRunResult({
        status: 'partial', snapshotId: 'snap-1', filesBackedUp: 2, bytesBackedUp: 18, errorCount: 1,
      });
      expect(bytes).toBe('{"status":"completed","agentStatus":"partial","snapshotId":"snap-1","filesBackedUp":2,"bytesBackedUp":18,"errorCount":1}');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('started-ack result bumps lastKeepaliveAt, refreshes the dispatch TTL, and does NOT consume the expectation (job stays in-flight)', async () => {
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any) // device_commands: no row → orphaned path
      .mockReturnValueOnce(selectAgentDevice([]) as any) // discoveryJobs: none
      .mockReturnValueOnce(selectWithInnerJoin([backupJobRow]) as any); // backupJobs: found

    const updateChain = updateResult([{ id: jobId }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    vi.mocked(refreshDispatchedExpectation).mockResolvedValue(true);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: jobId,
        status: 'completed',
        result: JSON.stringify({ started: true }),
      })
    } as any, ws as any);

    // Legacy started acknowledgements promote pending jobs if the worker's
    // post-send write has not landed yet.
    expect(db.update).toHaveBeenCalledTimes(1);
    const setArg = updateChain.set.mock.calls[0]![0] as Record<string, unknown>;
    expect(setArg).toHaveProperty('lastKeepaliveAt');
    expect(setArg).not.toHaveProperty('lastProgressAt');
    expect(setArg.status).toBe('running');

    expect(refreshDispatchedExpectation).toHaveBeenCalledWith('backup', 'device-123', jobId);
    expect(consumeDispatchedExpectation).not.toHaveBeenCalled();
    expect(applyBackupCommandResultToJob).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('queued acknowledgement keeps terminal expectation available until the selected workload completes', async () => {
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any) // device_commands: no row → orphaned path
      .mockReturnValueOnce(selectAgentDevice([]) as any) // discoveryJobs: none
      .mockReturnValueOnce(selectWithInnerJoin([backupJobRow]) as any); // backupJobs: found

    const updateChain = updateResult([{ id: jobId }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    vi.mocked(refreshDispatchedExpectation).mockResolvedValue(true);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: jobId,
        status: 'completed',
        result: JSON.stringify({ queued: true }),
      })
    } as any, ws as any);

    // A queued admission is liveness only: it bumps lastKeepaliveAt and, when
    // no lifecycle signal has landed yet, demotes the worker's dispatch-time
    // running marker back to pending (guarded in SQL, see applyBackupStartedAck).
    expect(db.update).toHaveBeenCalledTimes(1);
    const setArg = updateChain.set.mock.calls[0]![0] as Record<string, unknown>;
    expect(setArg).toHaveProperty('lastKeepaliveAt');
    expect(setArg).not.toHaveProperty('lastProgressAt');
    expect(JSON.stringify(setArg.status)).toContain("'pending'::backup_status");

    expect(refreshDispatchedExpectation).toHaveBeenCalledWith('backup', 'device-123', jobId);
    expect(consumeDispatchedExpectation).not.toHaveBeenCalled();
    expect(applyBackupCommandResultToJob).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('started-ack on an already-terminal job is a no-op: does not log the "started-ack" line (FIX 10)', async () => {
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([backupJobRow]) as any);

    // Guarded update matches zero rows → applyBackupStartedAck returns false.
    vi.mocked(db.update).mockReturnValue(updateResult([]) as any);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: jobId,
        status: 'completed',
        result: JSON.stringify({ started: true }),
      })
    } as any, ws as any);

    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('started-ack from agent'));
    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('Ignoring started-ack for already-terminal backup job'));
    expect(refreshDispatchedExpectation).not.toHaveBeenCalled();
    expect(consumeDispatchedExpectation).not.toHaveBeenCalled();

    logSpy.mockRestore();
    debugSpy.mockRestore();
  });

  it('legacy "command timed out" result is dropped without consuming the expectation or failing the job', async () => {
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([backupJobRow]) as any);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: jobId,
        status: 'failed',
        error: 'command timed out after 10m0s',
      })
    } as any, ws as any);

    expect(db.update).not.toHaveBeenCalled();
    expect(consumeDispatchedExpectation).not.toHaveBeenCalled();
    expect(applyBackupCommandResultToJob).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Ignoring legacy 10-minute timed-out result'));
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));

    warnSpy.mockRestore();
  });

  it('a genuine (non-timeout) failure result still consumes the expectation and fails the job', async () => {
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([backupJobRow]) as any);

    vi.mocked(checkDispatchedExpectation).mockResolvedValue('outstanding');
    vi.mocked(applyBackupCommandResultToJob).mockResolvedValue({
      applied: true,
      snapshotDbId: null,
      providerSnapshotId: null,
    });

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: jobId,
        status: 'failed',
        error: 'disk full',
      })
    } as any, ws as any);

    expect(consumeDispatchedExpectation).toHaveBeenCalledWith('backup', 'device-123', jobId);
    expect(applyBackupCommandResultToJob).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId,
        orgId: 'org-123',
        deviceId: 'device-123',
        resultStatus: 'failed',
      })
    );
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('a completed result still consumes the expectation and completes the job', async () => {
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([backupJobRow]) as any);

    vi.mocked(checkDispatchedExpectation).mockResolvedValue('outstanding');
    vi.mocked(applyBackupCommandResultToJob).mockResolvedValue({
      applied: true,
      snapshotDbId: 'snap-db-1',
      providerSnapshotId: 'snap-1',
    });

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: jobId,
        status: 'completed',
        result: JSON.stringify({ snapshotId: 'snap-1', filesBackedUp: 5, bytesBackedUp: 1000 }),
      })
    } as any, ws as any);

    expect(consumeDispatchedExpectation).toHaveBeenCalledWith('backup', 'device-123', jobId);
    expect(applyBackupCommandResultToJob).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId,
        resultStatus: 'completed',
        result: expect.objectContaining({ snapshotId: 'snap-1' }),
      })
    );
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  // #3000 wire plumbing, Redis-DOWN (inline) path. The agent reports a partial
  // run as success:true with an inner status of `partial`; the outer status
  // stays `completed`, so `agentStatus` is the ONLY carrier. Deleting that one
  // argument makes the whole feature a silent no-op, which is why it is
  // asserted explicitly rather than via objectContaining on `result`.
  it('forwards the agent partial status inline when Redis is unavailable', async () => {
    vi.mocked(isRedisAvailable).mockReturnValue(false);
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([backupJobRow]) as any);

    vi.mocked(checkDispatchedExpectation).mockResolvedValue('outstanding');
    vi.mocked(applyBackupCommandResultToJob).mockResolvedValue({
      applied: true,
      snapshotDbId: 'snap-db-1',
      providerSnapshotId: 'snap-1',
    });

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: jobId,
        status: 'completed',
        result: JSON.stringify({
          snapshotId: 'snap-1',
          status: 'partial',
          filesBackedUp: 1,
          bytesBackedUp: 85,
          errorCount: 21,
        }),
      })
    } as any, ws as any);

    expect(applyBackupCommandResultToJob).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId,
        resultStatus: 'completed',
        agentStatus: 'partial',
      })
    );
  });

  // Same, Redis-UP (queued) path. This one also pins the two-key design: the
  // outer `status` must stay `completed` while the agent's own status rides
  // `agentStatus`. Collapsing them into one key would make `partial`
  // unreachable through the queue.
  it('enqueues the agent partial status alongside the outer status when Redis is up', async () => {
    vi.mocked(isRedisAvailable).mockReturnValue(true);
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([backupJobRow]) as any);

    vi.mocked(checkDispatchedExpectation).mockResolvedValue('outstanding');

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: jobId,
        status: 'completed',
        result: JSON.stringify({
          snapshotId: 'snap-1',
          status: 'partial',
          filesBackedUp: 1,
          errorCount: 21,
        }),
      })
    } as any, ws as any);

    expect(enqueueBackupResults).toHaveBeenCalledWith(
      jobId,
      'org-123',
      'device-123',
      expect.objectContaining({ status: 'completed', agentStatus: 'partial' }),
      expect.anything(),
      // The expectation was checked before enqueueing, so the consumer may
      // record a snapshot attestation for this result.
      { dispatchExpectationVerified: true }
    );
  });

  // #5413 lesson (a). The strict queue schema (jobs/queueSchemas.ts) validates
  // the SAME payload the route schema already accepted. When the two drift —
  // as they did over `originalPath` on VSS-backed Windows runs — the enqueue
  // throws a ZodError AFTER the dispatch expectation was consumed, and the old
  // catch just re-recorded the expectation and dropped the result. That left
  // three Windows file jobs `running` forever with the device online, a full
  // transferredSize, a snapshotId, no snapshot row and no reaper rule covering
  // "result rejected". A schema rejection is deterministic — retrying the same
  // result can only be rejected again — so it must fail the job loudly.
  it('fails the backup job loudly when the strict queue schema rejects the result (#5413)', async () => {
    vi.mocked(isRedisAvailable).mockReturnValue(true);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockReturnValueOnce(selectAgentDevice([]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([backupJobRow]) as any);

    vi.mocked(checkDispatchedExpectation).mockResolvedValue('outstanding');
    vi.mocked(applyBackupCommandResultToJob).mockResolvedValue({
      applied: true,
      snapshotDbId: null,
      providerSnapshotId: null,
    });
    // Reproduce the real failure: the queue-side parse refuses an unmodeled key.
    vi.mocked(enqueueBackupResults).mockImplementationOnce(async () => {
      throw new z.ZodError([
        {
          code: 'unrecognized_keys',
          keys: ['originalPath'],
          path: ['result', 'snapshot', 'files', 0],
          message: 'Unrecognized key: "originalPath"',
        } as never,
      ]);
    });

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: jobId,
        status: 'completed',
        result: JSON.stringify({
          snapshotId: 'snap-1',
          status: 'completed',
          filesBackedUp: 1,
          snapshot: {
            id: 'snap-1',
            files: [{ sourcePath: '\\\\?\\GLOBALROOT\\x', originalPath: 'C:\\x', backupPath: 'o/1' }],
          },
        }),
      })
    } as any, ws as any);

    // The job is driven terminal with a diagnosable error rather than left running.
    expect(applyBackupCommandResultToJob).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId,
        orgId: 'org-123',
        deviceId: 'device-123',
        resultStatus: 'failed',
        result: expect.objectContaining({
          error: expect.stringContaining('rejected by the server queue-result schema'),
        }),
      })
    );
    // And the expectation is used up — a retry of the identical payload
    // would be rejected identically, so keeping it only re-hangs the job.
    expect(consumeDispatchedExpectation).toHaveBeenCalledWith('backup', 'device-123', jobId);
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));

    errorSpy.mockRestore();
  });

  // #14835: an `ack` makes the agent delete its copy, so it may only follow a recorded result.
  describe('a result that cannot be recorded now is not acknowledged (#14835)', () => {
    const report = async () => {
      const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
      vi.mocked(db.select)
        .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
        .mockReturnValueOnce(selectAgentDevice([]) as any)
        .mockReturnValueOnce(selectWithInnerJoin([backupJobRow]) as any);
      await handlers.onMessage({
        data: JSON.stringify({ type: 'command_result', commandId: jobId, status: 'completed', result: JSON.stringify({ snapshotId: 'snap-1' }) }),
      } as any, ws as any);
      return vi.mocked(ws.send).mock.calls.map(([frame]) => JSON.parse(String(frame))).filter((frame) => frame.commandId === jobId);
    };
    let errorSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {}); });
    afterEach(() => errorSpy.mockRestore());

    it('when the dispatch cannot be checked', async () => {
      vi.mocked(checkDispatchedExpectation).mockResolvedValue('unavailable');
      expect(await report()).toMatchObject([{ type: 'error', code: 'RESULT_PROCESSING_FAILED' }]);
      expect(enqueueBackupResults).not.toHaveBeenCalled();
      expect(applyBackupCommandResultToJob).not.toHaveBeenCalled();
    });

    it('when the queue refuses it, and the dispatch stays open for the retry', async () => {
      vi.mocked(isRedisAvailable).mockReturnValue(true);
      vi.mocked(checkDispatchedExpectation).mockResolvedValue('outstanding');
      vi.mocked(enqueueBackupResults).mockRejectedValueOnce(new Error('Connection is closed.')).mockResolvedValueOnce('job');
      expect(await report()).toMatchObject([{ type: 'error', code: 'RESULT_PROCESSING_FAILED' }]);
      expect(consumeDispatchedExpectation).not.toHaveBeenCalled();
      expect(await report()).toMatchObject([{ type: 'ack' }]);
      expect(consumeDispatchedExpectation).toHaveBeenCalledTimes(1);
    });

    it('when the inline write fails', async () => {
      vi.mocked(isRedisAvailable).mockReturnValue(false);
      vi.mocked(checkDispatchedExpectation).mockResolvedValue('outstanding');
      vi.mocked(applyBackupCommandResultToJob).mockRejectedValueOnce(new Error('connection lost'));
      expect(await report()).toMatchObject([{ type: 'error', code: 'RESULT_PROCESSING_FAILED' }]);
      expect(consumeDispatchedExpectation).not.toHaveBeenCalled();
    });

    it('when a restore result cannot be written', async () => {
      const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
      const restore = { id: 'restore-1', orgId: 'org-123', agentId: 'agent-123', status: 'running', restoreType: 'selective', targetConfig: null };
      vi.mocked(db.select)
        .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
        .mockReturnValueOnce(selectAgentDevice([]) as any)
        .mockReturnValueOnce(selectWithInnerJoin([]) as any)
        .mockReturnValueOnce(selectWithInnerJoin([restore]) as any);
      vi.mocked(updateRestoreJobFromResult).mockRejectedValueOnce(new Error('connection lost'));
      await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId: jobId, status: 'completed', stdout: '{}' }) } as any, ws as any);
      expect(updateRestoreJobFromResult).toHaveBeenCalledTimes(1);
      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"RESULT_PROCESSING_FAILED"'));
    });

    it('but a repeated or unexpected result is', async () => {
      vi.mocked(checkDispatchedExpectation).mockResolvedValue('missing');
      expect(await report()).toMatchObject([{ type: 'ack' }]);
      expect(enqueueBackupResults).not.toHaveBeenCalled();
      expect(consumeDispatchedExpectation).not.toHaveBeenCalled();
    });
  });
});

// D20 items C/D/E — mssql_backup and hyperv_backup DO create a device_commands
// row (routes/backup/mssql.ts, hyperv.ts call executeCommand()), unlike
// backup_run above, so their results land on the GENERIC owned-command path,
// not processOrphanedCommandResult's backupJobs-by-commandId branch. Before
// this fix the agent's FIRST reply — a queue-admission ack — was written as
// the row's ONE terminal result, so the real outcome that arrived later found
// the row already terminal and was dropped ("Ignoring stale or
// already-processed command result"), and — once item E starts putting jobId
// in the payload — the ack itself would otherwise reach
// handleProviderBackedBackupResult and vacuously "complete" the backup_jobs
// row with no snapshot at all (backupCommandResultSchema is all-optional).
describe('D20 — queued-workload (mssql_backup/hyperv_backup) queue-ack handling', () => {
  const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };
  const commandId = '55555555-5555-4555-8555-555555555555';
  // Must be UUID-shaped: handleProviderBackedBackupResult's jobId fallback
  // gates on UUID_REGEX.test(payload.jobId) (backupJobId is the unconstrained
  // field; jobId is reused from generic command payloads, hence the guard).
  const jobId = '99999999-9999-4999-8999-999999999999';

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each(['mssql_backup', 'hyperv_backup'])(
    'a %s queue-admission ack marks device_commands completed-with-marker WITHOUT firing terminal side effects',
    async (commandType) => {
      const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
      const commandRow = {
        id: commandId,
        type: commandType,
        payload: { jobId, instance: 'MSSQLSERVER', database: 'AppDb', backupType: 'full' },
        deviceId: 'device-123',
        status: 'sent',
      };
      vi.mocked(db.select)
        .mockReturnValueOnce(selectOwnedCommandResult([commandRow]) as any)
        .mockReturnValueOnce(selectOwnedCommandResult([]) as any) // isAgentDeviceStillAuthorized: no row → fail-open
        .mockReturnValueOnce(selectOwnedCommandResult([]) as any); // the job the ack is recorded on
      const updateChain = updateResult([{ id: commandId }]);
      vi.mocked(db.update).mockReturnValue(updateChain as any);

      await handlers.onMessage({
        data: JSON.stringify({
          type: 'command_result',
          commandId,
          status: 'completed',
          exitCode: 0,
          result: JSON.stringify({ queued: true }),
        }),
      } as any, ws as any);

      // Exactly one CAS write — the ack, marked non-terminal via the stored
      // result.status (device_commands.status column itself stays
      // 'completed' so executeCommand()'s waitForCommandResult poll returns
      // promptly with the ack — see commandAcceptsAgentResultCondition).
      expect(db.update).toHaveBeenCalledTimes(1);
      const setArg = updateChain.set.mock.calls[0]![0] as Record<string, unknown>;
      expect(setArg.status).toBe('completed');
      expect((setArg.result as Record<string, unknown>).status).toBe(BACKUP_QUEUE_ACK_RESULT_STATUS);

      // No terminal side effect for a mere queue admission.
      expect(applyCommandAutomationTerminalMock).not.toHaveBeenCalled();
      expect(writeAuditEvent).not.toHaveBeenCalled();
      // The critical regression this guards: the per-type handler
      // (handleProviderBackedBackupResult) must NOT run on the ack, or it
      // would parse {"queued":true} against backupCommandResultSchema
      // (all fields optional → vacuous success) and complete the backup job
      // with no snapshot.
      expect(applyBackupCommandResultToJob).not.toHaveBeenCalled();
      // The device_commands lookup, the Finding #3 lifecycle recheck and the
      // ack's own job lookup only — a FOURTH db.select would mean the handler
      // dispatched and tried its own backupJobs lookup.
      expect(db.select).toHaveBeenCalledTimes(3);

      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    },
  );

  it('keeps the acknowledgement when recording it on the job fails', async () => {
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([{
        id: commandId, type: 'mssql_backup', payload: { jobId }, deviceId: 'device-123', status: 'sent',
      }]) as any)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any)
      .mockImplementationOnce(() => { throw new Error('connection lost'); });
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: commandId }]) as any);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    await handlers.onMessage({
      data: JSON.stringify({ type: 'command_result', commandId, status: 'completed', result: JSON.stringify({ queued: true }) }),
    } as any, ws as any);

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('Failed to record the backup acknowledgement'), expect.any(Error));
    logged.mockRestore();
    // Acknowledged to the agent, not parked as a processing failure.
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('a started-ack (legacy async, non-queue) is treated the same as a queued-ack', async () => {
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    const commandRow = {
      id: commandId,
      type: 'mssql_backup',
      payload: { jobId, instance: 'MSSQLSERVER', database: 'AppDb', backupType: 'full' },
      deviceId: 'device-123',
      status: 'sent',
    };
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([commandRow]) as any)
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any); // isAgentDeviceStillAuthorized: no row → fail-open
    const updateChain = updateResult([{ id: commandId }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId,
        status: 'completed',
        result: JSON.stringify({ started: true }),
      }),
    } as any, ws as any);

    const setArg = updateChain.set.mock.calls[0]![0] as Record<string, unknown>;
    expect((setArg.result as Record<string, unknown>).status).toBe(BACKUP_QUEUE_ACK_RESULT_STATUS);
    expect(applyBackupCommandResultToJob).not.toHaveBeenCalled();
  });

  it('the REAL terminal result correlates to the job via payload.jobId and reaches the handler (D20 D+E)', async () => {
    const { handlers, ws } = await connectedAgent('agent-123', preValidatedAgent);
    const commandRow = {
      id: commandId,
      type: 'mssql_backup',
      payload: { jobId, instance: 'MSSQLSERVER', database: 'AppDb', backupType: 'full' },
      deviceId: 'device-123',
      // Row already ack-marked in the DB — irrelevant to this test's mocks
      // (which don't enforce the WHERE clause), but reflects the real state
      // a second frame for this commandId would find. The SQL-level
      // reopening itself is proven in commandResultAcceptance.test.ts.
      status: 'completed',
    };
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([commandRow]) as any) // device_commands lookup
      .mockReturnValueOnce(selectOwnedCommandResult([]) as any) // isAgentDeviceStillAuthorized: no row → fail-open
      .mockReturnValueOnce(selectOwnedCommandResult([ // handleProviderBackedBackupResult's backupJobs lookup
        { id: jobId, orgId: 'org-123', deviceId: 'device-123' },
      ]) as any);
    const updateChain = updateResult([{ id: commandId }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    vi.mocked(applyBackupCommandResultToJob).mockResolvedValue({
      applied: true,
      snapshotDbId: 'snap-db-1',
      providerSnapshotId: 'snap-1',
    });

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId,
        status: 'completed',
        // A genuine terminal result's `.result` arrives as a real OBJECT, not
        // a string: toWSCommandResult's stdout->Result reparse
        // (heartbeat.go) already json.Unmarshal's a correctly single-encoded
        // (post D20-B) success stdout into a structured value before it hits
        // the wire — unlike the queue-ack tests above, which stay
        // JSON.stringify'd to match tryParseBackupResultPayload's tolerance
        // of a legacy/double-encoded string on that narrower ack-only path.
        result: {
          status: 'completed',
          snapshotId: 'snap-1',
          filesBackedUp: 2,
          bytesBackedUp: 2048,
        },
      }),
    } as any, ws as any);

    // The real result is terminal: CAS write carries the ordinary stored
    // status, not the ack marker.
    const setArg = updateChain.set.mock.calls[0]![0] as Record<string, unknown>;
    expect((setArg.result as Record<string, unknown>).status).toBe('completed');

    expect(applyCommandAutomationTerminalMock).toHaveBeenCalledTimes(1);
    // handleProviderBackedBackupResult read payload.jobId and persisted the
    // real result to the correct backup_jobs row.
    expect(applyBackupCommandResultToJob).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId,
        orgId: 'org-123',
        deviceId: 'device-123',
        resultStatus: 'completed',
        agentStatus: 'completed',
        result: expect.objectContaining({ snapshotId: 'snap-1' }),
      }),
    );
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });
});

// Finding #4 — one authorized socket per agent. A second socket must close the
// first, and disconnectAgent/revocation must always act on the authoritative
// (newest) socket so no orphan survives.
describe('Finding #4 — one-socket-per-agent invariant', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('closes the previous socket when a second socket opens for the same agent', async () => {
    const preValidatedAgent = { deviceId: 'device-dup', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-dup', partnerId: 'partner-dup' };
    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    // Empty device select: onOpen registers the socket without reaching the
    // (unmocked) command-claim path.
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    const handlers = createAgentWsHandlers('agent-dup', preValidatedAgent);
    const ws1 = wsMock();
    const ws2 = wsMock();

    await handlers.onOpen({}, ws1 as any);
    await handlers.onOpen({}, ws2 as any);

    expect(ws1.close).toHaveBeenCalledWith(4002, 'Superseded by newer connection');
    expect(ws2.close).not.toHaveBeenCalled();
    expect(isAgentConnected('agent-dup')).toBe(true);
  });

  it('disconnectAgent closes the current authoritative socket', async () => {
    const preValidatedAgent = { deviceId: 'device-auth', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-auth', partnerId: 'partner-auth' };
    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    const handlers = createAgentWsHandlers('agent-auth', preValidatedAgent);
    const ws = wsMock();
    await handlers.onOpen({}, ws as any);

    const outcome = disconnectAgent('agent-auth', 4041, 'Device decommissioned');

    expect(outcome).toBe('closed');
    expect(ws.close).toHaveBeenCalledWith(4041, 'Device decommissioned');
  });

  it('an orphaned socket cannot outlive its replacement — onClose of the orphan never evicts the live socket', async () => {
    const preValidatedAgent = { deviceId: 'device-orphan', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-orphan', partnerId: 'partner-orphan' };
    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    const handlers = createAgentWsHandlers('agent-orphan', preValidatedAgent);
    const ws1 = wsMock();
    const ws2 = wsMock();

    await handlers.onOpen({}, ws1 as any); // ws1 authoritative
    await handlers.onOpen({}, ws2 as any); // ws2 supersedes; ws1 closed as orphan

    // The orphan's late onClose must NOT evict ws2 from the connection map or
    // clobber its ping state (both guarded by connection identity).
    await handlers.onClose({}, ws1 as any);

    expect(isAgentConnected('agent-orphan')).toBe(true);
    disconnectAgent('agent-orphan');
    expect(ws2.close).toHaveBeenCalled();
  });
});

// Wave 3.5b (#4084) / #13656 W2a: the presence lease and the device status,
// maintained from the WS lifecycle. These tests pin how routes/agentWs.ts wires
// a socket to services/agentSocketPresence.ts, which runs for real here with
// its two Redis calls mocked. The interleavings are covered by
// services/agentSocketPresence.test.ts, the scripts and SQL statements by
// __tests__/integration/agentPresenceLifecycle.integration.test.ts.
describe('presence lifecycle (wave 3.5b #4084, #13656 W2a)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    beginOfflineTransitionMock.mockReturnValue(releaseOfflineWriteMock);
    transitionDeviceOfflineMock.mockResolvedValue({ transitioned: true });
    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
  });

  /** Let every microtask chain in flight finish. */
  const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

  const agent = (id: string) => ({ agentId: id, siteId: 'site-test', installIncarnation: 1, deviceId: `device-${id}`, orgId: `org-${id}`, partnerId: `partner-${id}` });
  const pong = { data: JSON.stringify({ type: 'pong' }) } as any;
  const VERSION = '4711';

  function connectionTokenFromRenewCall(callIndex = 0): string {
    const call = presenceRenewMock.mock.calls[callIndex];
    if (!call) throw new Error(`no presence renew call at index ${callIndex}`);
    return call[2].connectionToken;
  }

  async function connect(id: string, socket?: ReturnType<typeof acceptAgentSocket>) {
    const handlers = createAgentWsHandlers(id, agent(id), undefined, socket);
    const ws = wsMock();
    await handlers.onOpen({}, ws as any);
    await settle();
    return { handlers, ws, token: connectionTokenFromRenewCall(presenceRenewMock.mock.calls.length - 1) };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  }

  /** The next `devices` UPDATE does not answer until `finish()`. */
  function holdNextUpdate() {
    const gate = deferred<unknown[]>();
    const returning = vi.fn().mockReturnValue(gate.promise);
    vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning }) }) } as any);
    return { finish: () => gate.resolve([]) };
  }

  /** Records lease releases, device reads and offline transitions in order. */
  function recordClose(): string[] {
    const events: string[] = [];
    presenceReleaseMock.mockImplementation(async () => { events.push('release'); return 'released'; });
    vi.mocked(db.select).mockImplementation((() => {
      events.push('read');
      return selectAgentDevice([{ status: 'online', version: VERSION }]);
    }) as any);
    transitionDeviceOfflineMock.mockImplementation(async () => { events.push('transition'); return { transitioned: true }; });
    return events;
  }

  it('onOpen writes a lease for this instance and this socket, once', async () => {
    const socket = { ...acceptAgentSocket(), epoch: 4242 };
    await connect('agent-p1', socket);

    expect(presenceRenewMock).toHaveBeenCalledTimes(1);
    expect(presenceRenewMock).toHaveBeenCalledWith('agent-p1', INSTANCE_ID, socket);
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(getAgentPresenceEpoch('agent-p1')).toBe(4242);
    expect(getAgentPresenceEpoch('agent-never-connected')).toBeNull();
    expect(findAgentSocketByToken(socket.connectionToken)).toEqual({ agentId: 'agent-p1', epoch: 4242 });
    expect(findAgentSocketByToken('no-such-token')).toBeNull();
  });

  it('the upgrade route asks for the epoch before validation, waits for it, and builds the socket it was given to', async () => {
    const events: string[] = [];
    const deviceRow = {
      id: 'ws-epoch-device', orgId: 'ws-epoch-org', partnerId: 'ws-epoch-partner', siteId: 'site-test', status: 'online', orgType: 'customer',
      agentTokenHash: createHash('sha256').update('brz_route_epoch').digest('hex'), previousTokenHash: null,
      previousTokenExpiresAt: null, watchdogTokenHash: null, previousWatchdogTokenHash: null,
      previousWatchdogTokenExpiresAt: null, agentTokenSuspendedAt: null, ...ACTIVE_TENANT_COLUMNS,
    };
    const epoch = deferred<void>();
    presenceEpochMock.mockImplementation((socket) => {
      events.push('epoch asked');
      return epoch.promise.then(() => { socket.epoch = 99; });
    });
    vi.mocked(getAgentTenantState).mockResolvedValue('active');
    vi.mocked(rateLimiter).mockResolvedValue({ allowed: true, remaining: 5, resetAt: new Date() });
    vi.mocked(db.select).mockImplementationOnce((() => {
      events.push('validation');
      return { from: () => ({ innerJoin: () => ({ where: () => ({ limit: async () => [deviceRow] }) }) }) };
    }) as any);
    let built: ReturnType<typeof createAgentWsHandlers> | undefined;
    const app = createAgentWsRoutes(((f: (c: unknown) => ReturnType<typeof createAgentWsHandlers>) => async (c: any) => {
      events.push('upgrade');
      built = f(c);
      return new Response('ws', { status: 200 });
    }) as any);

    const request = app.request('/agent-route-epoch/ws', { headers: { Authorization: 'Bearer brz_route_epoch' } });
    await settle();
    await settle();
    expect(events).toEqual(['epoch asked', 'validation']);
    epoch.resolve();
    expect((await request).status).toBe(200);

    vi.mocked(db.select).mockReturnValue(selectAgentDevice([deviceRow]) as any);
    await built!.onOpen({}, wsMock() as any);
    expect(getAgentPresenceEpoch('agent-route-epoch')).toBe(99);
  });

  describe('a reconnect: the lease never names a socket this process does not route to', () => {
    /** An established socket, and a second one whose online write has not answered: mid-open. */
    async function midOpen(id: string) {
      const first = await connect(id);
      const held = holdNextUpdate();
      let installedWhenLeaseWritten: boolean | undefined;
      const ws = wsMock();
      const socket = acceptAgentSocket();
      const write = presenceRenewMock.getMockImplementation()!;
      presenceRenewMock.mockImplementationOnce((...args) => {
        installedWhenLeaseWritten = disconnectAgentConnection(id, 'not-this-token', 4040, 'x') === 'token_mismatch'
          && sendCommandToAgent(id, { id: 'cmd-at-lease', type: 'network_ping', payload: {} } as any)
          && ws.send.mock.calls.length === 1;
        return write(...args);
      });
      const handlers = createAgentWsHandlers(id, { ...agent(id), credentialTokenHash: undefined }, undefined, socket);
      const opening = handlers.onOpen({}, ws as any);
      await settle();
      return { first, ws, socket, opening, held, installedWhenLeaseWritten: () => installedWhenLeaseWritten };
    }

    it('relay send reaches the new socket from the moment its lease is written, while its online write hangs', async () => {
      const s = await midOpen('agent-mid-send');
      expect(s.installedWhenLeaseWritten()).toBe(true);
      s.first.ws.send.mockClear();
      s.ws.send.mockClear();
      expect(sendCommandToAgent('agent-mid-send', { id: 'cmd-mid', type: 'network_ping', payload: {} } as any)).toBe(true);
      expect(s.ws.send).toHaveBeenCalledWith(expect.stringContaining('cmd-mid'));
      expect(s.first.ws.send).not.toHaveBeenCalled();
      s.held.finish();
      await s.opening;
    });

    it('a tenant sever carrying the new lease\'s token closes the new socket', async () => {
      const s = await midOpen('agent-mid-sever');
      expect(disconnectAgentConnection('agent-mid-sever', s.socket.connectionToken, 4001, 'Tenant suspended')).toBe('closed');
      expect(s.ws.close).toHaveBeenCalledWith(4001, 'Tenant suspended');
      s.held.finish();
      await s.opening;
    });

    it('a credential rotation revokes the new socket', async () => {
      const id = 'agent-mid-rotate';
      const hash = createHash('sha256').update('rotated').digest('hex');
      await connect(id);
      const held = holdNextUpdate();
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([{
        status: 'online', agentTokenSuspendedAt: null, agentTokenHash: hash, previousTokenHash: null, previousTokenExpiresAt: null,
        ...ACTIVE_TENANT_COLUMNS, orgType: 'customer', id: `device-${id}`, orgId: `org-${id}`, siteId: 'site-test', partnerId: `partner-${id}`,
      }]) as any);
      const ws = wsMock();
      const handlers = createAgentWsHandlers(id, { ...agent(id), credentialTokenHash: hash, credentialValidatedAtMs: Date.now() } as any);
      const opening = handlers.onOpen({}, ws as any);
      await vi.waitFor(() => expect(db.update).toHaveBeenCalledTimes(2));

      expect(disconnectAgentCredentialGeneration(id, [hash], 'Agent credentials revoked')).toBe('closed');
      expect(ws.close).toHaveBeenCalledWith(4001, 'Agent credentials revoked');
      held.finish();
      await opening;
    });
  });

  it('healthy hot path: a pong is one lease write and no database query; a heartbeat adds one lease write to its status update', async () => {
    const { handlers, ws } = await connect('agent-hot');
    const count = () => [presenceRenewMock, presenceReleaseMock, db.select, db.update, withDbAccessContext]
      .map((f) => vi.mocked(f as any).mock.calls.length);
    const before = count();
    for (let i = 0; i < 3; i += 1) {
      await handlers.onMessage(pong, ws as any);
      await settle();
    }
    expect(count().map((n, i) => n - before[i]!)).toEqual([3, 0, 0, 0, 0]);

    const beforeBeat = count();
    await handlers.onMessage({ data: JSON.stringify({ type: 'heartbeat', timestamp: 123 }) } as any, ws as any);
    await vi.waitFor(() => expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('heartbeat_ack')));
    await settle();
    const beat = count().map((n, i) => n - beforeBeat[i]!);
    expect(beat[0]).toBe(1);
    expect(beat[3]).toBe(1);
  });

  it('a Redis error on renew keeps the socket open, and the next pong asks again', async () => {
    const { handlers, ws } = await connect('agent-p3');
    presenceRenewMock.mockResolvedValueOnce({ result: 'error' });
    await handlers.onMessage(pong, ws as any);
    await settle();
    await handlers.onMessage(pong, ws as any);
    await settle();
    expect(presenceRenewMock).toHaveBeenCalledTimes(3);
    expect(ws.close).not.toHaveBeenCalled();
    expect(isAgentConnected('agent-p3')).toBe(true);
  });

  it('the online write at open waits for the lease answer, with the socket already installed; after 250 ms it goes ahead', async () => {
    const answer = deferred<{ result: 'created'; since: number }>();
    presenceRenewMock.mockReturnValueOnce(answer.promise);
    const prompt = createAgentWsHandlers('agent-wait', agent('agent-wait')).onOpen({}, wsMock() as any);
    await settle();
    expect(isAgentConnected('agent-wait')).toBe(true);
    expect(db.update).not.toHaveBeenCalled();
    answer.resolve({ result: 'created', since: 9_003 });
    await prompt;
    expect(db.update).toHaveBeenCalledTimes(1);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.mocked(db.update).mockClear();
      presenceRenewMock.mockReturnValueOnce(new Promise(() => {}));
      const ws = wsMock();
      const stalled = createAgentWsHandlers('agent-wait-hung', agent('agent-wait-hung')).onOpen({}, ws as any);
      await vi.advanceTimersByTimeAsync(AGENT_PRESENCE_LEASE_WAIT_MS - 1);
      expect(db.update).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await stalled;
      expect(db.update).toHaveBeenCalledTimes(1);
      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"connected"'));
    } finally {
      vi.useRealTimers();
    }
  });

  describe('every way an agent socket ends is reported once it is no longer the agent\'s (#13656 W3b)', () => {
    type Opened = Awaited<ReturnType<typeof connect>>;
    it('superseded by a newer connection on another process: its sessions end at once', async () => {
      const { handlers, ws } = await connect('agent-ends-superseded');
      vi.mocked(agentSocketEnded).mockClear();
      presenceRenewMock.mockResolvedValueOnce({ result: 'superseded' });
      await handlers.onMessage(pong, ws as any);
      await settle();
      expect(endRemoteSessionsOnAgentMove).toHaveBeenCalledExactlyOnceWith('agent-ends-superseded');
      expect(agentSocketEnded).not.toHaveBeenCalled();
    });

    it.each<[string, (id: string, opened: Opened) => unknown]>([
      ['closed', (_id, { handlers, ws }) => handlers.onClose({}, ws as any)],
      ['failed', (_id, { handlers, ws }) => handlers.onError({}, ws as any)],
      ['dropped by a write that threw', (id, { ws }) => {
        ws.send.mockImplementationOnce(() => { throw new Error('broken pipe'); });
        sendCommandToAgent(id, { id: 'c1', type: 'network_ping', payload: {} } as any);
      }],
    ])('%s: its sessions wait for it', async (name, end) => {
      const id = `agent-ends-${name.replace(/ /g, '-')}`;
      const opened = await connect(id);
      vi.mocked(agentSocketEnded).mockClear();
      await end(id, opened);
      expect(agentSocketEnded).toHaveBeenCalledExactlyOnceWith(id);
      expect(endRemoteSessionsOnAgentMove).not.toHaveBeenCalled();
    });

    it('replaced by a newer connection here: that one is its return, and nothing ends, also when the old one closes', async () => {
      const id = 'agent-ends-replaced';
      const old = await connect(id);
      let installed: boolean | undefined;
      vi.mocked(agentReconnectedHere).mockClear();
      vi.mocked(agentReconnectedHere).mockImplementationOnce(() => { installed = disconnectAgentConnection(id, old.token!, 4040, 'x') === 'token_mismatch'; return undefined; });
      const current = await connect(id);
      expect(agentReconnectedHere).toHaveBeenCalledExactlyOnceWith(id);
      expect(installed, 'the new socket is the agent\'s before its sessions are told').toBe(true);
      await old.handlers.onClose({}, old.ws as any);
      expect(agentSocketEnded).not.toHaveBeenCalled();
      expect(endRemoteSessionsOnAgentMove).not.toHaveBeenCalled();
      expect(current.ws.close).not.toHaveBeenCalled();
    });

    it('a return here is reported settled once the online write of its socket is, with its own token (#14399 item 1)', async () => {
      const id = 'agent-returns-settles';
      const token = { until: 1 };
      vi.mocked(agentReconnectedHere).mockClear();
      vi.mocked(agentOnlineWriteSettled).mockClear();
      vi.mocked(agentReconnectedHere).mockReturnValueOnce(token);
      await connect(id);
      expect(agentReconnectedHere).toHaveBeenCalledExactlyOnceWith(id);
      expect(agentOnlineWriteSettled).toHaveBeenCalledExactlyOnceWith(id, token);
    });

    it('an older connection never ends the sessions of the one that holds the agent', async () => {
      const id = 'agent-ends-stale';
      const early = acceptAgentSocket();
      await new Promise((resolve) => { setTimeout(resolve, 2); });
      const first = await connect(id);
      await connect(id);
      first.handlers.onError({}, first.ws as any);
      const slow = await connect(id, early);
      expect(slow.ws.close, 'accepted first, opened last').toHaveBeenCalledWith(4042, 'superseded');
      await slow.handlers.onClose({}, slow.ws as any);
      expect(agentSocketEnded).not.toHaveBeenCalled();
      expect(endRemoteSessionsOnAgentMove).not.toHaveBeenCalled();
    });

    it('silent past the pong timeout: at once, without waiting for an answer to the close', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
      try {
        const { ws } = await connect('agent-ends-silent');
        await vi.advanceTimersByTimeAsync(59_999);
        expect(agentSocketEnded).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(ws.close).toHaveBeenCalledWith(4008, 'Pong timeout');
        expect(agentSocketEnded, '60 s after the last pong').toHaveBeenCalledExactlyOnceWith('agent-ends-silent');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('a superseded lease closes the socket with 4042 "superseded" and counts the close', async () => {
    const { handlers, ws } = await connect('agent-p3s');
    const before = await supersededCloses();
    presenceRenewMock.mockResolvedValueOnce({ result: 'superseded' });

    await handlers.onMessage(pong, ws as any);
    await settle();

    expect(ws.close).toHaveBeenCalledWith(AGENT_LEASE_SUPERSEDED_CLOSE_CODE, AGENT_LEASE_SUPERSEDED_CLOSE_REASON);
    expect([AGENT_LEASE_SUPERSEDED_CLOSE_CODE, AGENT_LEASE_SUPERSEDED_CLOSE_REASON]).toEqual([4042, 'superseded']);
    expect(await supersededCloses()).toBe(before + 1);
  });

  it.each([
    ['superseded by its first lease answer', async (_handlers: ReturnType<typeof createAgentWsHandlers>, _ws: ReturnType<typeof wsMock>) => {}, 'superseded'],
    ['closed while it waits for its first lease answer', async (handlers: ReturnType<typeof createAgentWsHandlers>, ws: ReturnType<typeof wsMock>) => {
      void handlers.onClose({}, ws as any);
    }, 'created'],
  ] as const)('a socket %s writes nothing online and announces nothing', async (name, act, result) => {
    const id = `agent-open-${result}`;
    const answer = deferred<any>();
    presenceRenewMock.mockReturnValueOnce(answer.promise);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([{ id: 'd', siteId: 's', hostname: 'h', agentVersion: '1', status: 'online' }]) as any);
    const handlers = createAgentWsHandlers(id, agent(id));
    const ws = wsMock();
    const opening = handlers.onOpen({}, ws as any);
    await settle();
    vi.mocked(publishEvent).mockClear();
    await act(handlers, ws);
    answer.resolve({ result, since: 9_004 });
    await opening;
    await settle();
    expect(db.update, name).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
  });

  /** Every `set()` of a devices UPDATE. */
  function recordSets(): Array<Record<string, unknown>> {
    const sets: Array<Record<string, unknown>> = [];
    vi.mocked(db.update).mockImplementation((() => {
      const result = updateResult();
      const set = result.set;
      result.set = vi.fn((values: Record<string, unknown>) => { sets.push(values); return set(values); }) as any;
      return result;
    }) as any);
    return sets;
  }
  const sqlText = (value: unknown) => JSON.stringify((value as { queryChunks?: unknown }).queryChunks ?? value);

  it('a re-created lease owes one online write, which keeps a status other than offline; a kept lease owes nothing', async () => {
    const sets = recordSets();
    const { handlers, ws } = await connect('agent-repair');
    const settled = sets.length;
    expect(settled).toBe(1);
    // The open keeps 'updating' (agentPresenceLifecycle.integration runs it on Postgres).
    expect(sets[0]).toEqual({ status: expect.anything(), lastSeenAt: expect.any(Date), updatedAt: expect.any(Date) });
    expect(sqlText(sets[0]!.status)).toContain("= 'updating' THEN");

    // A failed answer, then the same lease: it never lapsed.
    presenceRenewMock.mockResolvedValueOnce({ result: 'error' });
    await handlers.onMessage(pong, ws as any);
    await handlers.onMessage(pong, ws as any);
    await settle();
    expect(sets).toHaveLength(settled);

    // The same socket, another lease. `refreshed`: the answer that created it was lost.
    presenceRenewMock.mockResolvedValue({ result: 'refreshed', since: 9_000 });
    await handlers.onMessage(pong, ws as any);
    await settle();
    expect(sets).toHaveLength(settled + 1);
    expect(sqlText(sets.at(-1)!.status)).toContain("= 'offline' THEN 'online'");
    await handlers.onMessage(pong, ws as any);
    await settle();
    expect(sets).toHaveLength(settled + 1);
  });

  it('finding 7: a repair that fails stays owed, is counted, and is retried by each pong until one succeeds', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, ws } = await connect('agent-owed');
    await handlers.onMessage(pong, ws as any);
    await settle();
    vi.mocked(db.update).mockClear();
    const failures = await onlineWriteFailures('repair');
    vi.mocked(db.update).mockImplementation((() => { throw new Error('write failed'); }) as any);
    presenceRenewMock.mockResolvedValue({ result: 'refreshed', since: 9_001 });

    for (let i = 0; i < 2; i += 1) {
      await handlers.onMessage(pong, ws as any);
      await settle();
    }
    expect(db.update).toHaveBeenCalledTimes(2);
    expect(await onlineWriteFailures('repair')).toBe(failures + 2);
    vi.mocked(db.update).mockImplementation((() => updateResult()) as any);
    for (let i = 0; i < 2; i += 1) {
      await handlers.onMessage(pong, ws as any);
      await settle();
    }
    expect(db.update).toHaveBeenCalledTimes(3);
    error.mockRestore();
  });

  it('a failed online write at open is counted and leaves the socket up', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failures = await onlineWriteFailures('open');
    vi.mocked(db.update).mockImplementationOnce((() => { throw new Error('write failed'); }) as any);
    const { ws } = await connect('agent-open-fails');
    expect(await onlineWriteFailures('open')).toBe(failures + 1);
    expect(isAgentConnected('agent-open-fails')).toBe(true);
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"connected"'));
    error.mockRestore();
  });

  it('a socket closing as superseded writes nothing online any more', async () => {
    const { handlers, ws } = await connect('agent-sup-repair');
    await handlers.onMessage(pong, ws as any);
    await settle();
    vi.mocked(db.update).mockClear();
    const slow = deferred<{ result: 'created'; since: number }>();
    presenceRenewMock.mockReturnValueOnce(slow.promise);
    await handlers.onMessage(pong, ws as any);
    await handlers.onClose({}, ws as any);
    slow.resolve({ result: 'created', since: 9_002 });
    await settle();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('a socket replaced while its onOpen is still running never takes or deletes the live socket\'s ping state', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const gate = deferred<unknown[]>();
      const ws1 = wsMock();
      // The first socket pauses on its first read after install (the device lookup).
      vi.mocked(db.select).mockImplementationOnce((() => ({ from: () => ({ where: () => ({ limit: () => gate.promise }) }) })) as any);
      const opening = createAgentWsHandlers('agent-ping', agent('agent-ping')).onOpen({}, ws1 as any);
      await settle();
      expect(isAgentConnected('agent-ping')).toBe(true);
      const second = await connect('agent-ping'); // replaces the first
      gate.resolve([]);
      await opening; // the first socket's onOpen finishes after the replacement
      ws1.send.mockImplementation(() => { throw new Error('socket closed'); });

      await vi.advanceTimersByTimeAsync(2 * 30_000 + 1);
      presenceRenewMock.mockClear();
      await second.handlers.onMessage(pong, second.ws as any);

      expect(second.ws.send).toHaveBeenCalledWith(expect.stringContaining('"type":"ping"'));
      expect(presenceRenewMock).toHaveBeenCalledTimes(1); // the live socket still renews on its pongs
    } finally {
      vi.useRealTimers();
    }
  });

  it('does NOT renew when the pong arrives on a socket replaced in this process', async () => {
    const first = await connect('agent-p4');
    await connect('agent-p4');
    expect(first.ws.close).toHaveBeenCalledWith(4002, 'Superseded by newer connection');
    presenceRenewMock.mockClear();
    await first.handlers.onMessage(pong, first.ws as any);
    await settle();
    expect(presenceRenewMock).not.toHaveBeenCalled();
  });

  it('an older socket that finishes opening after a newer one on this process closes itself and writes nothing', async () => {
    const olderSocket = acceptAgentSocket();
    await settle();
    const newerSocket = { ...acceptAgentSocket(), acceptedAt: olderSocket.acceptedAt + 1 };
    const newer = await connect('agent-late', newerSocket);
    vi.mocked(db.update).mockClear();
    presenceRenewMock.mockClear();
    const older = wsMock();

    await createAgentWsHandlers('agent-late', agent('agent-late'), undefined, olderSocket).onOpen({}, older as any);

    expect(older.close).toHaveBeenCalledWith(4042, 'superseded');
    expect(newer.ws.close).not.toHaveBeenCalled();
    expect(presenceRenewMock).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(disconnectAgentConnection('agent-late', newerSocket.connectionToken, 4040, 'x')).toBe('closed');
  });

  it('a socket closed before onOpen reaches the install is never installed', async () => {
    const handlers = createAgentWsHandlers('agent-early', agent('agent-early'));
    const ws = wsMock();
    const opening = handlers.onOpen({}, ws as any);
    await handlers.onClose({}, ws as any);
    await opening;
    await settle();
    expect(isAgentConnected('agent-early')).toBe(false);
    expect(presenceRenewMock).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  describe('close', () => {
    it('gives the lease up at once, reads the row version, asks for the lease again, then writes offline against what it read', async () => {
      const { handlers, ws, token } = await connect('agent-p5');
      const events = recordClose();
      await handlers.onClose({}, ws as any);
      expect(events).toEqual(['release', 'read', 'release', 'transition']);
      expect(presenceReleaseMock.mock.calls.map(([id, s]) => [id, s.connectionToken])).toEqual([['agent-p5', token], ['agent-p5', token]]);
      expect(transitionDeviceOfflineMock).toHaveBeenCalledWith('agent-p5', ['online'], { observedVersion: VERSION });
      expect(releaseOfflineWriteMock).toHaveBeenCalledTimes(1);
      expect(isAgentConnected('agent-p5')).toBe(false);
    });

    it('writes nothing when the release after the read answers superseded', async () => {
      const { handlers, ws } = await connect('agent-p5-superseded');
      recordClose();
      presenceReleaseMock.mockResolvedValueOnce('released').mockResolvedValueOnce('superseded');
      await handlers.onClose({}, ws as any);
      expect(transitionDeviceOfflineMock).not.toHaveBeenCalled();
      expect(releaseOfflineWriteMock).toHaveBeenCalledTimes(1); // the admission slot is returned
      expect(isAgentConnected('agent-p5-superseded')).toBe(false);
      expect(noteTunnelAgentDisconnected).toHaveBeenCalledWith('agent-p5-superseded');
    });

    // Main wrote offline whatever Redis said; only a definite "another socket
    // holds the agent" skips the write.
    it.each([
      ['the release after the read', ['released', 'error']],
      ['both releases', ['error', 'error']],
    ] as const)('Redis does not answer %s: writes offline against what it read, as before presence leases', async (_label, answers) => {
      const { handlers, ws } = await connect(`agent-p5-error-${answers[0]}`);
      recordClose();
      presenceReleaseMock.mockResolvedValueOnce(answers[0]).mockResolvedValueOnce(answers[1]);
      await handlers.onClose({}, ws as any);
      expect(presenceReleaseMock).toHaveBeenCalledTimes(2);
      expect(transitionDeviceOfflineMock).toHaveBeenCalledWith(`agent-p5-error-${answers[0]}`, ['online'], { observedVersion: VERSION });
      expect(releaseOfflineWriteMock).toHaveBeenCalledTimes(1);
    });

    it('a deferred offline write still gives the lease up', async () => {
      const { handlers, ws } = await connect('agent-p5-defer');
      const events = recordClose();
      beginOfflineTransitionMock.mockReturnValue(null);
      await handlers.onClose({}, ws as any);
      expect(events).toEqual(['release']);
    });

    it('waits for the socket\'s own online write, so an offline write cannot be undone by it', async () => {
      const held = holdNextUpdate();
      const handlers = createAgentWsHandlers('agent-mid', agent('agent-mid'));
      const ws = wsMock();
      const opening = handlers.onOpen({}, ws as any);
      await settle();
      expect(db.update).toHaveBeenCalledTimes(1);
      const events = recordClose();
      const closing = handlers.onClose({}, ws as any);
      await settle();
      expect(events).toEqual(['release']);
      held.finish();
      await Promise.all([opening, closing]);
      expect(events.filter((e) => e !== 'read').at(-1)).toBe('transition');
    });

    it('finding 3: a close stuck in its offline write never holds up the next connection', async () => {
      const first = await connect('agent-stuck');
      recordClose();
      transitionDeviceOfflineMock.mockImplementation(() => new Promise(() => {}));
      void first.handlers.onClose({}, first.ws as any);
      await settle();
      expect(transitionDeviceOfflineMock).toHaveBeenCalled();

      vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
      const second = await connect('agent-stuck');
      expect(isAgentConnected('agent-stuck')).toBe(true);
      expect(second.ws.send).toHaveBeenCalledWith(expect.stringContaining('"connected"'));
    });

    it('finding 3: a close stuck in its status read never holds up the next connection', async () => {
      const first = await connect('agent-stuck-read');
      vi.mocked(db.select).mockReturnValue({ from: () => ({ where: () => ({ limit: () => new Promise(() => {}) }) }) } as any);
      void first.handlers.onClose({}, first.ws as any);
      await settle();

      vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
      const second = await connect('agent-stuck-read');
      expect(second.ws.send).toHaveBeenCalledWith(expect.stringContaining('"connected"'));
    });

    it("a replaced (orphan) socket's close or error touches neither the lease nor the status", async () => {
      const first = await connect('agent-p6');
      await connect('agent-p6');
      const events = recordClose();
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      first.handlers.onError({}, first.ws as any);
      await first.handlers.onClose({}, first.ws as any);
      await settle();
      spy.mockRestore();
      expect(events).toEqual([]);
      expect(isAgentConnected('agent-p6')).toBe(true);
    });

    it('an error on a socket that was never installed says nothing about the agent', async () => {
      const handlers = createAgentWsHandlers('agent-p7n', agent('agent-p7n'));
      const events = recordClose();
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      handlers.onError({}, wsMock() as any);
      await settle();
      spy.mockRestore();
      expect(events).toEqual([]);
    });

    it('onError of the current socket runs the same steps, and the close event after it adds none', async () => {
      const { handlers, ws } = await connect('agent-p7');
      const events = recordClose();
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      handlers.onError({}, ws as any);
      await handlers.onClose({}, ws as any);
      await settle();
      spy.mockRestore();
      expect(events).toEqual(['release', 'read', 'release', 'transition']);
      expect(beginOfflineTransitionMock).toHaveBeenCalledWith('error');
      expect(isAgentConnected('agent-p7')).toBe(false);
    });
  });

  it('evicting a socket gives up its own lease, and its later pong never takes it back', async () => {
    const { handlers, ws, token } = await connect('agent-p-evict');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    ws.send.mockImplementation(() => { throw new Error('gone'); });
    expect(sendCommandToAgent('agent-p-evict', { id: 'cmd-evict', type: 'network_ping', payload: {} } as any)).toBe(false);
    spy.mockRestore();

    expect(isAgentConnected('agent-p-evict')).toBe(false);
    expect(presenceReleaseMock).toHaveBeenCalledTimes(1);
    expect(presenceReleaseMock).toHaveBeenCalledWith('agent-p-evict', expect.objectContaining({ connectionToken: token }));
    presenceRenewMock.mockClear();
    await handlers.onMessage(pong, ws as any);
    expect(presenceRenewMock).not.toHaveBeenCalled();
  });

  it('onError of the current socket starts the tunnel reconnect grace', async () => {
    const handlers = createAgentWsHandlers('agent-p8', { agentId: 'agent-p8', siteId: 'site-test', installIncarnation: 1, deviceId: 'device-p8', orgId: 'org-p8', partnerId: 'partner-p8' });
    const ws = wsMock();
    await handlers.onOpen({}, ws as any);
    vi.mocked(noteTunnelAgentDisconnected).mockClear();

    handlers.onError({}, ws as any);

    expect(noteTunnelAgentDisconnected).toHaveBeenCalledWith('agent-p8');
  });

  it('a socket that connects clears any tunnel disconnect recorded for the agent', async () => {
    const handlers = createAgentWsHandlers('agent-p9', { agentId: 'agent-p9', siteId: 'site-test', installIncarnation: 1, deviceId: 'device-p9', orgId: 'org-p9', partnerId: 'partner-p9' });
    const ws = wsMock();
    vi.mocked(noteTunnelAgentReconnected).mockClear();

    await handlers.onOpen({}, ws as any);

    expect(noteTunnelAgentReconnected).toHaveBeenCalledWith('agent-p9');
  });
  // #4142 W2: the relay-evict consumer closes a socket only when it is the
  // exact connection the producer's presence lease named.
  describe('disconnectAgentConnection (fenced close)', () => {
    it('closes only when the token matches the live connection', async () => {
      const handlers = createAgentWsHandlers('agent-f1', { agentId: 'agent-f1', siteId: 'site-test', installIncarnation: 1, deviceId: 'device-f1', orgId: 'org-f1', partnerId: 'partner-f1' });
      const ws = wsMock();
      await handlers.onOpen({}, ws as any);
      const token = connectionTokenFromRenewCall();

      expect(disconnectAgentConnection('agent-f1', token, 4041, 'quick support session ended')).toBe('closed');
      expect(ws.close).toHaveBeenCalledWith(4041, 'quick support session ended');
    });

    it('returns token_mismatch and leaves a replacement socket open', async () => {
      const handlers = createAgentWsHandlers('agent-f2', { agentId: 'agent-f2', siteId: 'site-test', installIncarnation: 1, deviceId: 'device-f2', orgId: 'org-f2', partnerId: 'partner-f2' });
      const first = wsMock();
      const replacement = wsMock();
      await handlers.onOpen({}, first as any);
      const staleToken = connectionTokenFromRenewCall(0);
      // A second handler set is a new connection with its own token.
      const replacementHandlers = createAgentWsHandlers('agent-f2', { agentId: 'agent-f2', siteId: 'site-test', installIncarnation: 1, deviceId: 'device-f2', orgId: 'org-f2', partnerId: 'partner-f2' });
      await replacementHandlers.onOpen({}, replacement as any);
      expect(connectionTokenFromRenewCall(1)).not.toBe(staleToken);

      expect(disconnectAgentConnection('agent-f2', staleToken, 4001, 'Tenant suspended')).toBe('token_mismatch');
      expect(replacement.close).not.toHaveBeenCalled();
      expect(isAgentConnected('agent-f2')).toBe(true);
    });

    it('returns not-connected when no socket is held', () => {
      expect(disconnectAgentConnection('agent-never-connected', 'any-token', 4001, 'Tenant suspended')).toBe('not-connected');
    });

    it('returns close-failed when close() throws on the matching connection', async () => {
      const handlers = createAgentWsHandlers('agent-f3', { agentId: 'agent-f3', siteId: 'site-test', installIncarnation: 1, deviceId: 'device-f3', orgId: 'org-f3', partnerId: 'partner-f3' });
      const ws = wsMock();
      ws.close.mockImplementation(() => { throw new Error('socket gone'); });
      await handlers.onOpen({}, ws as any);
      const token = connectionTokenFromRenewCall();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});

      expect(disconnectAgentConnection('agent-f3', token, 4040, 'orgId changed')).toBe('close-failed');
      error.mockRestore();
    });
  });
});

// Wave 3.5b (#4084) — socket-local dispatch must fail LOUDLY in the worker
// role rather than silently returning false/offline (the every-agent-reads-
// offline failure mode this wave exists to kill). A worker-role process never
// holds sockets, so these three entry points are unreachable there by design.
describe('worker-role runtime assertions (wave 3.5b #4084)', () => {
  const originalRole = process.env.BREEZE_ROLE;

  afterEach(() => {
    if (originalRole === undefined) delete process.env.BREEZE_ROLE;
    else process.env.BREEZE_ROLE = originalRole;
  });

  it('sendCommandToAgent throws (never returns false) in the worker role', () => {
    process.env.BREEZE_ROLE = 'worker';

    expect(() =>
      sendCommandToAgent('agent-role-1', { id: 'c1', type: 'ping', payload: {} } as any)
    ).toThrow(/BREEZE_ROLE/);
  });

  it('isAgentConnected throws in the worker role', () => {
    process.env.BREEZE_ROLE = 'worker';

    expect(() => isAgentConnected('agent-role-1')).toThrow(/BREEZE_ROLE/);
  });

  it('sendCommandToAgentAwaitResult throws (never resolves as offline) in the worker role', () => {
    process.env.BREEZE_ROLE = 'worker';

    // Not `async` — the guard throws synchronously, before a Promise is ever
    // constructed, so callers see a real throw rather than a rejected Promise.
    expect(() =>
      sendCommandToAgentAwaitResult('agent-role-1', { id: 'c1', type: 'ping', payload: {} }, 1_000)
    ).toThrow(/BREEZE_ROLE/);
  });

  it('does not throw for any of the three outside the worker role', () => {
    process.env.BREEZE_ROLE = 'all';
    expect(() => isAgentConnected('agent-role-2')).not.toThrow();

    delete process.env.BREEZE_ROLE;
    expect(() => isAgentConnected('agent-role-2')).not.toThrow();
  });
});

// Finding #3 — established sockets must stop acting once containment changes.
describe('Finding #3 — lifecycle recheck on sensitive operations', () => {
  let now: number;

  beforeEach(() => {
    vi.resetAllMocks();
    now = Date.parse('2026-09-06T12:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['pong', 'heartbeat'] as const)(
    'severs a %s before presence/status side effects when the authenticating credential was replaced',
    async (type) => {
      const oldCredentialHash = createHash('sha256').update('old-agent-token').digest('hex');
      const handlers = createAgentWsHandlers('agent-generation', {
        agentId: 'agent-generation',
        siteId: 'site-test',
        installIncarnation: 1,
        deviceId: 'device-generation',
        orgId: 'org-generation',
        partnerId: 'partner-generation',
        credentialTokenHash: oldCredentialHash,
      });
      const ws = wsMock();
      await connectAgentSocket(handlers, ws, [{
        status: 'online',
        agentTokenSuspendedAt: null,
        agentTokenHash: oldCredentialHash,
        previousTokenHash: null,
        previousTokenExpiresAt: null,
        watchdogTokenHash: null,
        previousWatchdogTokenHash: null,
        previousWatchdogTokenExpiresAt: null,
        pendingTokenHash: null,
        pendingWatchdogTokenHash: null,
        pendingTokenExpiresAt: null,
        ...ACTIVE_TENANT_COLUMNS,
      }]);
      vi.mocked(presenceRenewMock).mockClear();
      now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;

      vi.mocked(db.select).mockReturnValue(selectAgentDevice([{
        status: 'online',
        agentTokenSuspendedAt: null,
        agentTokenHash: createHash('sha256').update('replacement-token').digest('hex'),
        previousTokenHash: null,
        previousTokenExpiresAt: null,
        watchdogTokenHash: null,
        previousWatchdogTokenHash: null,
        previousWatchdogTokenExpiresAt: null,
        pendingTokenHash: null,
        pendingWatchdogTokenHash: null,
        pendingTokenExpiresAt: null,
        ...ACTIVE_TENANT_COLUMNS,
      }]) as any);

      await handlers.onMessage({ data: JSON.stringify({ type, timestamp: 123 }) } as any, ws as any);

      expect(ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
      expect(presenceRenewMock).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    },
  );

  it('fails closed before pong presence renewal when the generation row disappears', async () => {
    const oldCredentialHash = createHash('sha256').update('old-agent-token').digest('hex');
    const handlers = createAgentWsHandlers('agent-generation-missing', {
      agentId: 'agent-generation-missing',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-generation-missing',
      orgId: 'org-generation-missing',
      partnerId: 'partner-generation-missing',
      credentialTokenHash: oldCredentialHash,
    });
    const ws = wsMock();
    await connectAgentSocket(handlers, ws, [{
      status: 'online',
      agentTokenSuspendedAt: null,
      agentTokenHash: oldCredentialHash,
      previousTokenHash: null,
      previousTokenExpiresAt: null,
      watchdogTokenHash: null,
      previousWatchdogTokenHash: null,
      previousWatchdogTokenExpiresAt: null,
      pendingTokenHash: null,
      pendingWatchdogTokenHash: null,
      pendingTokenExpiresAt: null,
      ...ACTIVE_TENANT_COLUMNS,
    }]);
    vi.mocked(presenceRenewMock).mockClear();
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    await handlers.onMessage({ data: JSON.stringify({ type: 'pong' }) } as any, ws as any);

    expect(ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
    expect(presenceRenewMock).not.toHaveBeenCalled();
  });

  it.each([
    ['its partner is no longer active', { partnerStatus: 'pending' }],
    ['its organization is no longer active', { orgStatus: 'suspended' }],
  ])('closes the socket at the next lease re-check when %s', async (_label, change) => {
    const credentialHash = createHash('sha256').update('tenant-agent-token').digest('hex');
    const handlers = createAgentWsHandlers('agent-tenant-recheck', {
      agentId: 'agent-tenant-recheck',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-tenant-recheck',
      orgId: 'org-tenant-recheck',
      partnerId: 'partner-tenant-recheck',
      credentialTokenHash: credentialHash,
    });
    const liveRow = {
      status: 'online',
      agentTokenSuspendedAt: null,
      agentTokenHash: credentialHash,
      previousTokenHash: null,
      previousTokenExpiresAt: null,
      watchdogTokenHash: null,
      previousWatchdogTokenHash: null,
      previousWatchdogTokenExpiresAt: null,
      pendingTokenHash: null,
      pendingWatchdogTokenHash: null,
      pendingTokenExpiresAt: null,
      orgStatus: 'active',
      orgDeletedAt: null,
      partnerStatus: 'active',
      partnerDeletedAt: null,
    };
    const ws = wsMock();
    await connectAgentSocket(handlers, ws, [liveRow]);
    expect(ws.close).not.toHaveBeenCalled();
    vi.mocked(presenceRenewMock).mockClear();
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([{ ...liveRow, ...change }]) as any);

    await handlers.onMessage({ data: JSON.stringify({ type: 'pong' }) } as any, ws as any);

    expect(ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
    expect(presenceRenewMock).not.toHaveBeenCalled();
  });

  it('fails closed at onOpen when the first bounded query does not return and no upgrade validation was recorded', async () => {
    const handlers = createAgentWsHandlers('agent-generation-timeout', {
      agentId: 'agent-generation-timeout',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-generation-timeout',
      orgId: 'org-generation-timeout',
      partnerId: 'partner-generation-timeout',
      credentialTokenHash: createHash('sha256').update('old-agent-token').digest('hex'),
    });
    const ws = wsMock();
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn(() => new Promise(() => {})),
        }),
      }),
    } as any);

    await handlers.onOpen({}, ws as any);

    // No authorization has been confirmed on this socket yet, so there is no
    // grace window to extend: an indeterminate first check fails closed, with
    // the reason that says it could not be verified (#8838), not "denied".
    expect(ws.close).toHaveBeenCalledWith(4001, 'Device authorization could not be verified');
    expect(ws.close).not.toHaveBeenCalledWith(4001, 'Device no longer authorized');
    expect(isAgentConnected('agent-generation-timeout')).toBe(false);
    expect(presenceRenewMock).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();

    // The failed decision is terminal for this socket. Frames queued before
    // the close handshake completes must not start another hanging DB query.
    expect(db.select).toHaveBeenCalledTimes(1);
    await handlers.onMessage({ data: JSON.stringify({ type: 'pong' }) } as any, ws as any);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('fails closed at onOpen when credential replacement wins the validate-to-upgrade race', async () => {
    const handlers = createAgentWsHandlers('agent-generation-open-race', {
      agentId: 'agent-generation-open-race',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-generation-open-race',
      orgId: 'org-generation-open-race',
      partnerId: 'partner-generation-open-race',
      credentialTokenHash: createHash('sha256').update('old-agent-token').digest('hex'),
    });
    const ws = wsMock();
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([{
      status: 'online',
      agentTokenSuspendedAt: null,
      agentTokenHash: createHash('sha256').update('replacement-token').digest('hex'),
      previousTokenHash: null,
      previousTokenExpiresAt: null,
      watchdogTokenHash: null,
      previousWatchdogTokenHash: null,
      previousWatchdogTokenExpiresAt: null,
      pendingTokenHash: null,
      pendingWatchdogTokenHash: null,
      pendingTokenExpiresAt: null,
      ...ACTIVE_TENANT_COLUMNS,
    }]) as any);

    await handlers.onOpen({}, ws as any);

    expect(ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
    expect(presenceRenewMock).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it.each(['terminal_output', 'desktop_binary'] as const)(
    'blocks the %s sibling sink after credential replacement',
    async (kind) => {
      const oldCredentialHash = createHash('sha256').update('old-agent-token').digest('hex');
      const handlers = createAgentWsHandlers('agent-generation-sink', {
        agentId: 'agent-generation-sink',
        siteId: 'site-test',
        installIncarnation: 1,
        deviceId: 'device-generation-sink',
        orgId: 'org-generation-sink',
        partnerId: 'partner-generation-sink',
        credentialTokenHash: oldCredentialHash,
      });
      const ws = wsMock();
      await connectAgentSocket(handlers, ws, [{
        status: 'online',
        agentTokenSuspendedAt: null,
        agentTokenHash: oldCredentialHash,
        previousTokenHash: null,
        previousTokenExpiresAt: null,
        watchdogTokenHash: null,
        previousWatchdogTokenHash: null,
        previousWatchdogTokenExpiresAt: null,
        pendingTokenHash: null,
        pendingWatchdogTokenHash: null,
        pendingTokenExpiresAt: null,
        ...ACTIVE_TENANT_COLUMNS,
      }]);
      vi.mocked(handleTerminalOutput).mockClear();
      vi.mocked(handleDesktopFrame).mockClear();
      now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([{
        status: 'online',
        agentTokenSuspendedAt: null,
        agentTokenHash: createHash('sha256').update('replacement-token').digest('hex'),
        previousTokenHash: null,
        previousTokenExpiresAt: null,
        watchdogTokenHash: null,
        previousWatchdogTokenHash: null,
        previousWatchdogTokenExpiresAt: null,
        pendingTokenHash: null,
        pendingWatchdogTokenHash: null,
        pendingTokenExpiresAt: null,
        ...ACTIVE_TENANT_COLUMNS,
      }]) as any);

      const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const data = kind === 'terminal_output'
        ? JSON.stringify({ type: 'terminal_output', sessionId, data: 'stale output' })
        : Buffer.concat([Buffer.from([0x02]), Buffer.from(sessionId), Buffer.from('frame')]);
      await handlers.onMessage({ data } as any, ws as any);

      expect(ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
      expect(handleTerminalOutput).not.toHaveBeenCalled();
      expect(handleDesktopFrame).not.toHaveBeenCalled();
    },
  );

  it('keeps DB validation independent of frame rate inside the bounded lease', async () => {
    const tokenHash = createHash('sha256').update('current-agent-token').digest('hex');
    const handlers = createAgentWsHandlers('agent-generation-throughput', {
      agentId: 'agent-generation-throughput',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-generation-throughput',
      orgId: 'org-generation-throughput',
      partnerId: 'partner-generation-throughput',
      credentialTokenHash: tokenHash,
    });
    const ws = wsMock();
    await connectAgentSocket(handlers, ws, [{
      status: 'online',
      agentTokenSuspendedAt: null,
      agentTokenHash: tokenHash,
      previousTokenHash: null,
      previousTokenExpiresAt: null,
      watchdogTokenHash: null,
      previousWatchdogTokenHash: null,
      previousWatchdogTokenExpiresAt: null,
      pendingTokenHash: null,
      pendingWatchdogTokenHash: null,
      pendingTokenExpiresAt: null,
      ...ACTIVE_TENANT_COLUMNS,
    }]);

    await Promise.all(Array.from({ length: 10_000 }, () =>
      handlers.onMessage({ data: JSON.stringify({ type: 'pong' }) } as any, ws as any),
    ));

    expect(db.select).not.toHaveBeenCalled();
    expect(ws.close).not.toHaveBeenCalledWith(4001, expect.any(String));
  });

  it.each([
    ['oversized binary', Buffer.alloc(5_000_001)],
    ['malformed JSON', '{'],
    ['oversized malformed JSON', 'x'.repeat(5_000_001)],
  ] as const)('rejects stale %s before allocation/logging/parsing sinks', async (_label, data) => {
    const oldCredentialHash = createHash('sha256').update('old-agent-token').digest('hex');
    const handlers = createAgentWsHandlers('agent-generation-hostile-frame', {
      agentId: 'agent-generation-hostile-frame',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-generation-hostile-frame',
      orgId: 'org-generation-hostile-frame',
      partnerId: 'partner-generation-hostile-frame',
      credentialTokenHash: oldCredentialHash,
    });
    const ws = wsMock();
    await connectAgentSocket(handlers, ws, [{
      status: 'online',
      agentTokenSuspendedAt: null,
      agentTokenHash: oldCredentialHash,
      previousTokenHash: null,
      previousTokenExpiresAt: null,
      watchdogTokenHash: null,
      previousWatchdogTokenHash: null,
      previousWatchdogTokenExpiresAt: null,
      pendingTokenHash: null,
      pendingWatchdogTokenHash: null,
      pendingTokenExpiresAt: null,
      ...ACTIVE_TENANT_COLUMNS,
    }]);
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await handlers.onMessage({ data } as any, ws as any);

    expect(ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
    expect(handleTerminalOutput).not.toHaveBeenCalled();
    expect(handleDesktopFrame).not.toHaveBeenCalled();
  });

  it('severs the socket on a command result when the device was quarantined after connect', async () => {
    const preValidatedAgent = { deviceId: 'device-q', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-q', partnerId: 'partner-q' };
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'cmd-1' }]) as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any); // onOpen: register only

    const handlers = createAgentWsHandlers('agent-q', preValidatedAgent);
    const ws = wsMock();
    await handlers.onOpen({}, ws as any);
    vi.mocked(ws.close).mockClear();
    vi.mocked(db.update).mockClear();

    // command lookup returns a live row, then the lifecycle recheck sees the
    // device is now quarantined.
    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([
        { id: 'cmd-1', type: 'run_script', payload: {}, deviceId: 'device-q' },
      ]) as any)
      .mockReturnValueOnce(selectAgentDevice([{ status: 'quarantined', agentTokenSuspendedAt: null }]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '77777777-7777-4777-8777-777777777777',
        status: 'completed',
        stdout: 'ok',
      }),
    } as any, ws as any);

    expect(ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
    // Aborted before persisting: the command row is never terminally updated.
    expect(db.update).not.toHaveBeenCalled();
  });

  it('severs the socket on a heartbeat when the token was suspended after connect', async () => {
    const preValidatedAgent = { deviceId: 'device-s', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-s', partnerId: 'partner-s' };
    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any); // onOpen: register only

    const handlers = createAgentWsHandlers('agent-s', preValidatedAgent);
    const ws = wsMock();
    await handlers.onOpen({}, ws as any);
    vi.mocked(ws.close).mockClear();

    // The heartbeat handler re-checks the device lifecycle row: a suspended
    // token (org/partner tenant suspension denormalizes here) severs the socket.
    vi.mocked(db.select).mockReturnValue(
      selectAgentDevice([{ id: 'device-s', status: 'online', agentTokenSuspendedAt: new Date() }]) as any
    );

    await handlers.onMessage({
      data: JSON.stringify({ type: 'heartbeat', timestamp: 123 }),
    } as any, ws as any);

    expect(ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
  });

  it('severs the socket on a heartbeat when the device was decommissioned after connect', async () => {
    const preValidatedAgent = { deviceId: 'device-d', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-d', partnerId: 'partner-d' };
    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any); // onOpen: register only

    const handlers = createAgentWsHandlers('agent-d', preValidatedAgent);
    const ws = wsMock();
    await handlers.onOpen({}, ws as any);
    vi.mocked(ws.close).mockClear();
    vi.mocked(db.update).mockClear();

    vi.mocked(db.select).mockReturnValue(
      selectAgentDevice([{ id: 'device-d', status: 'decommissioned', agentTokenSuspendedAt: null }]) as any
    );

    await handlers.onMessage({
      data: JSON.stringify({ type: 'heartbeat', timestamp: 123 }),
    } as any, ws as any);

    expect(ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
    // Severed BEFORE the status write — a contained device must not be
    // flipped back online by its own heartbeat.
    expect(db.update).not.toHaveBeenCalled();
  });
});

// #8838 — the credential lease must tell a definitive "no" from "could not
// ask". A DB pool stall once closed hundreds of healthy sockets fleet-wide
// because a timed-out re-check was treated as a denial.
describe('#8838 — indeterminate credential re-check keeps the socket inside a bounded grace', () => {
  let now: number;
  const tokenHash = createHash('sha256').update('current-agent-token').digest('hex');
  const UNVERIFIED = 'Device authorization could not be verified';
  const DENIED = 'Device no longer authorized';

  function generationRow(overrides: Record<string, unknown> = {}) {
    return {
      status: 'online',
      agentTokenSuspendedAt: null,
      agentTokenHash: tokenHash,
      previousTokenHash: null,
      previousTokenExpiresAt: null,
      watchdogTokenHash: null,
      previousWatchdogTokenHash: null,
      previousWatchdogTokenExpiresAt: null,
      pendingTokenHash: null,
      pendingWatchdogTokenHash: null,
      pendingTokenExpiresAt: null,
      ...ACTIVE_TENANT_COLUMNS,
      orgType: 'customer',
      ...overrides,
    };
  }

  /** The error the pool raises when no connection frees up in time. */
  function poolAcquireTimeout(): Error {
    const err = new Error('Timed out acquiring a database connection after 10000ms');
    err.name = 'DbPoolAcquireTimeoutError';
    return err;
  }

  function selectRejecting(err: Error) {
    return {
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockRejectedValue(err),
        }),
      }),
    };
  }

  function selectPending(): { select: unknown; resolve: (rows: unknown[]) => void } {
    let resolve!: (rows: unknown[]) => void;
    const pending = new Promise<unknown[]>((r) => { resolve = r; });
    return {
      select: {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn(() => pending),
          }),
        }),
      },
      resolve,
    };
  }

  async function openSocket(agentId: string) {
    const handlers = createAgentWsHandlers(agentId, {
      agentId: agentId,
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: `device-${agentId}`,
      orgId: `org-${agentId}`,
      partnerId: `partner-${agentId}`,
      credentialTokenHash: tokenHash,
    });
    const ws = wsMock();
    await connectAgentSocket(handlers, ws, [generationRow()]);
    vi.mocked(presenceRenewMock).mockClear();
    return { handlers, ws };
  }

  const pong = () => ({ data: JSON.stringify({ type: 'pong' }) }) as any;

  async function counterValue(name: string, labels: Record<string, string>): Promise<number> {
    const metric = metricsRegistry.getSingleMetric(name) as unknown as
      | { get: () => Promise<{ values: Array<{ labels: Record<string, string | number>; value: number }> }> }
      | undefined;
    if (!metric) throw new Error(`metric ${name} is not registered`);
    const { values } = await metric.get();
    return values.find((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val))?.value ?? 0;
  }

  beforeEach(() => {
    vi.resetAllMocks();
    now = Date.parse('2026-10-15T19:40:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps the socket open and processes the frame when the re-check throws a pool-acquire timeout', async () => {
    const { handlers, ws } = await openSocket('agent-pool-error');
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    vi.mocked(db.select).mockReturnValue(selectRejecting(poolAcquireTimeout()) as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await handlers.onMessage(pong(), ws as any);

    expect(ws.close).not.toHaveBeenCalled();
    expect(presenceRenewMock).toHaveBeenCalledTimes(1);

    // The next frame is still processed. Inside the retry backoff it does not
    // re-query (a fast-failing outage must not query on every frame)...
    await handlers.onMessage(pong(), ws as any);
    expect(ws.close).not.toHaveBeenCalled();
    expect(presenceRenewMock).toHaveBeenCalledTimes(2);
    expect(db.select).toHaveBeenCalledTimes(1);

    // ...and after it, the check is retried: an indeterminate result never
    // extended the lease.
    now += AGENT_CREDENTIAL_RECHECK_UNKNOWN_RETRY_MS;
    await handlers.onMessage(pong(), ws as any);
    expect(ws.close).not.toHaveBeenCalled();
    expect(presenceRenewMock).toHaveBeenCalledTimes(3);
    expect(db.select).toHaveBeenCalledTimes(2);
  });

  it('concurrent frames share one bounded re-check', async () => {
    const { handlers, ws } = await openSocket('agent-concurrent-frames');
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    const hung = selectPending();
    vi.mocked(db.select).mockReturnValue(hung.select as any);

    const frames = [handlers.onMessage(pong(), ws as any), handlers.onMessage(pong(), ws as any)];
    hung.resolve([generationRow()]);
    await Promise.all(frames);

    expect(db.select).toHaveBeenCalledTimes(1);
    expect(presenceRenewMock).toHaveBeenCalledTimes(2);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('a re-check that never returns still fails closed once the grace window expires', async () => {
    const { handlers, ws } = await openSocket('agent-hung-forever');
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    const hung = selectPending();
    vi.mocked(db.select).mockReturnValue(hung.select as any);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const frame = handlers.onMessage(pong(), ws as any);
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS + 1);
    await frame;
    expect(ws.close).not.toHaveBeenCalled();

    now += AGENT_CREDENTIAL_RECHECK_GRACE_MS;
    await handlers.onMessage(pong(), ws as any);

    expect(ws.close).toHaveBeenCalledWith(4001, UNVERIFIED);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('a late confirmation from a re-check that outlived its bounded wait renews the lease and the grace anchor', async () => {
    const openedAt = now;
    const { handlers, ws } = await openSocket('agent-late-authorized');
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    const hung = selectPending();
    vi.mocked(db.select).mockReturnValue(hung.select as any);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const frame = handlers.onMessage(pong(), ws as any);
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS + 1);
    await frame;

    now = openedAt + AGENT_CREDENTIAL_RECHECK_GRACE_MS - 1;
    hung.resolve([generationRow()]);
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();

    // Past onOpen + grace, but inside the lease the late answer granted.
    now = openedAt + AGENT_CREDENTIAL_RECHECK_GRACE_MS + 10;
    await handlers.onMessage(pong(), ws as any);

    expect(ws.close).not.toHaveBeenCalled();
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(presenceRenewMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the socket open when the re-check exceeds its bounded wait, without piling up DB queries', async () => {
    const { handlers, ws } = await openSocket('agent-recheck-timeout');
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    const hung = selectPending();
    vi.mocked(db.select).mockReturnValue(hung.select as any);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const frame = handlers.onMessage(pong(), ws as any);
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS + 1);
    await frame;

    expect(ws.close).not.toHaveBeenCalled();
    expect(presenceRenewMock).toHaveBeenCalledTimes(1);

    // While the first query is still waiting for a pooled connection, later
    // frames proceed at once and do not queue another query behind it.
    await handlers.onMessage(pong(), ws as any);
    expect(ws.close).not.toHaveBeenCalled();
    expect(presenceRenewMock).toHaveBeenCalledTimes(2);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('applies a late definitive denial from a re-check that outlived its bounded wait', async () => {
    const { handlers, ws } = await openSocket('agent-late-denial');
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    const hung = selectPending();
    vi.mocked(db.select).mockReturnValue(hung.select as any);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const frame = handlers.onMessage(pong(), ws as any);
    await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS + 1);
    await frame;
    expect(ws.close).not.toHaveBeenCalled();

    hung.resolve([generationRow({
      agentTokenHash: createHash('sha256').update('replacement-token').digest('hex'),
    })]);

    await vi.waitFor(() => expect(ws.close).toHaveBeenCalledWith(4001, DENIED));
    vi.mocked(presenceRenewMock).mockClear();
    await handlers.onMessage(pong(), ws as any);
    expect(presenceRenewMock).not.toHaveBeenCalled();
  });

  it('fails closed with a distinct reason once indeterminate results outlast the grace window', async () => {
    const { handlers, ws } = await openSocket('agent-grace-expired');
    vi.mocked(db.select).mockReturnValue(selectRejecting(poolAcquireTimeout()) as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unverifiedBefore = await counterValue('breeze_agent_ws_closed_total', { reason: 'unverified_grace_expired' });

    // Just inside the grace window (measured from onOpen's confirmed check):
    // still open.
    now += AGENT_CREDENTIAL_RECHECK_GRACE_MS;
    await handlers.onMessage(pong(), ws as any);
    expect(ws.close).not.toHaveBeenCalled();
    expect(presenceRenewMock).toHaveBeenCalledTimes(1);

    now += 1;
    await handlers.onMessage(pong(), ws as any);

    expect(ws.close).toHaveBeenCalledWith(4001, UNVERIFIED);
    expect(ws.close).not.toHaveBeenCalledWith(4001, DENIED);
    expect(presenceRenewMock).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(
      new RegExp(`agent-grace-expired.*${AGENT_CREDENTIAL_RECHECK_GRACE_MS + 1}ms`),
    ));
    expect(await counterValue('breeze_agent_ws_closed_total', { reason: 'unverified_grace_expired' }))
      .toBe(unverifiedBefore + 1);

    // Terminal for this socket: queued frames neither re-query nor process.
    const selectsAtClose = vi.mocked(db.select).mock.calls.length;
    await handlers.onMessage(pong(), ws as any);
    expect(vi.mocked(db.select).mock.calls.length).toBe(selectsAtClose);
    expect(presenceRenewMock).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenLastCalledWith(4001, UNVERIFIED);
  });

  it('measures the grace window from the last confirmed authorization, not from onOpen', async () => {
    const { handlers, ws } = await openSocket('agent-grace-renewed');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Indeterminate, then a confirmed check late in the window...
    vi.mocked(db.select).mockReturnValue(selectRejecting(poolAcquireTimeout()) as any);
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    await handlers.onMessage(pong(), ws as any);
    now += AGENT_CREDENTIAL_RECHECK_GRACE_MS - AGENT_CREDENTIAL_RECHECK_TTL_MS - 10;
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([generationRow()]) as any);
    await handlers.onMessage(pong(), ws as any);

    // ...so indeterminate results past onOpen + grace keep the socket open.
    vi.mocked(db.select).mockReturnValue(selectRejecting(poolAcquireTimeout()) as any);
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    await handlers.onMessage(pong(), ws as any);

    expect(ws.close).not.toHaveBeenCalled();
    expect(presenceRenewMock).toHaveBeenCalledTimes(3);
  });

  it('a definitive denial still closes immediately, even while inside an indeterminate grace window', async () => {
    const { handlers, ws } = await openSocket('agent-denied-in-grace');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const deniedBefore = await counterValue('breeze_agent_ws_credential_recheck_total', { result: 'denied' });
    const unknownBefore = await counterValue('breeze_agent_ws_credential_recheck_total', { result: 'unknown' });

    vi.mocked(db.select).mockReturnValue(selectRejecting(poolAcquireTimeout()) as any);
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    await handlers.onMessage(pong(), ws as any);
    expect(ws.close).not.toHaveBeenCalled();

    vi.mocked(db.select).mockReturnValue(selectAgentDevice([generationRow({ status: 'decommissioned' })]) as any);
    now += AGENT_CREDENTIAL_RECHECK_UNKNOWN_RETRY_MS;
    await handlers.onMessage(pong(), ws as any);

    expect(ws.close).toHaveBeenCalledWith(4001, DENIED);
    expect(presenceRenewMock).toHaveBeenCalledTimes(1);
    expect(await counterValue('breeze_agent_ws_credential_recheck_total', { result: 'unknown' })).toBe(unknownBefore + 1);
    expect(await counterValue('breeze_agent_ws_credential_recheck_total', { result: 'denied' })).toBe(deniedBefore + 1);
  });

  // #8318 §6.4 (F5): the device moved org/site under the socket. The
  // credential still holds, so it is a reconnect (4040, the agent's plain
  // reconnect code), never the 4001 credential denial with its abnormal
  // backoff, and it is counted under its own label.
  it('an identity change closes with 4040 reconnect required, not the credential denial, under its own metric label', async () => {
    const agentId = 'agent-identity-moved';
    const { handlers, ws } = await openSocket(agentId);
    const closedIdentityBefore = await counterValue('breeze_agent_ws_closed_total', { reason: 'identity_changed' });
    const closedDeniedBefore = await counterValue('breeze_agent_ws_closed_total', { reason: 'denied' });
    const recheckIdentityBefore = await counterValue('breeze_agent_ws_credential_recheck_total', { result: 'identity_changed' });
    const recheckDeniedBefore = await counterValue('breeze_agent_ws_credential_recheck_total', { result: 'denied' });

    // Same credential generation; the row now sits in another org and site.
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([generationRow({
      id: `device-${agentId}`, orgId: 'org-moved', siteId: 'site-moved', partnerId: `partner-${agentId}`,
    })]) as any);
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    await handlers.onMessage(pong(), ws as any);

    expect(AGENT_IDENTITY_CHANGED_CLOSE_CODE).toBe(4040);
    expect(ws.close).toHaveBeenCalledWith(4040, AGENT_IDENTITY_CHANGED_CLOSE_REASON);
    expect(ws.close).not.toHaveBeenCalledWith(4001, expect.anything());
    expect(presenceRenewMock).not.toHaveBeenCalled();
    expect(await counterValue('breeze_agent_ws_closed_total', { reason: 'identity_changed' })).toBe(closedIdentityBefore + 1);
    expect(await counterValue('breeze_agent_ws_closed_total', { reason: 'denied' })).toBe(closedDeniedBefore);
    expect(await counterValue('breeze_agent_ws_credential_recheck_total', { result: 'identity_changed' })).toBe(recheckIdentityBefore + 1);
    expect(await counterValue('breeze_agent_ws_credential_recheck_total', { result: 'denied' })).toBe(recheckDeniedBefore);

    // Latched like a denial: a queued frame neither re-queries nor processes,
    // and closes the same way.
    const selectsAtClose = vi.mocked(db.select).mock.calls.length;
    await handlers.onMessage(pong(), ws as any);
    expect(vi.mocked(db.select).mock.calls.length).toBe(selectsAtClose);
    expect(presenceRenewMock).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenLastCalledWith(4040, AGENT_IDENTITY_CHANGED_CLOSE_REASON);
    expect(ws.close).not.toHaveBeenCalledWith(4001, expect.anything());
  });

  it('a credential denial on a socket whose identity also changed is still the 4001 denial', async () => {
    const agentId = 'agent-identity-and-denied';
    const { handlers, ws } = await openSocket(agentId);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([generationRow({
      status: 'decommissioned',
      id: `device-${agentId}`, orgId: 'org-moved', siteId: 'site-test', partnerId: `partner-${agentId}`,
    })]) as any);
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    await handlers.onMessage(pong(), ws as any);

    expect(ws.close).toHaveBeenCalledWith(4001, DENIED);
    expect(ws.close).not.toHaveBeenCalledWith(4040, expect.anything());
  });

  it('the Redis revocation fast path still closes with its own reason, grace or not', async () => {
    const { handlers, ws } = await openSocket('agent-revoked-in-grace');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(db.select).mockReturnValue(selectRejecting(poolAcquireTimeout()) as any);
    now += AGENT_CREDENTIAL_RECHECK_TTL_MS + 1;
    await handlers.onMessage(pong(), ws as any);
    expect(ws.close).not.toHaveBeenCalled();

    expect(handleAgentCredentialRevocation({
      agentId: 'agent-revoked-in-grace',
      revokedTokenHashes: [tokenHash],
    })).toBe(true);
    expect(ws.close).toHaveBeenCalledWith(4001, 'Agent credentials revoked');

    vi.mocked(presenceRenewMock).mockClear();
    await handlers.onMessage(pong(), ws as any);
    expect(presenceRenewMock).not.toHaveBeenCalled();
  });

  describe('onOpen: the upgrade validation is the first confirmation', () => {
    function validatedHandlers(agentId: string, validatedAt: number) {
      return createAgentWsHandlers(agentId, {
        agentId: agentId,
        siteId: 'site-test',
        installIncarnation: 1,
        deviceId: `device-${agentId}`,
        orgId: `org-${agentId}`,
        partnerId: `partner-${agentId}`,
        credentialTokenHash: tokenHash,
        credentialValidatedAt: validatedAt,
      });
    }

    it('an onOpen re-check that throws keeps the socket and completes setup', async () => {
      const handlers = validatedHandlers('agent-open-throws', now);
      const ws = wsMock();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(db.update).mockReturnValue(updateResult() as any);
      vi.mocked(db.select).mockReturnValue(selectRejecting(poolAcquireTimeout()) as any);

      await handlers.onOpen({}, ws as any);

      expect(ws.close).not.toHaveBeenCalled();
      expect(isAgentConnected('agent-open-throws')).toBe(true);
      expect(presenceRenewMock).toHaveBeenCalledWith('agent-open-throws', INSTANCE_ID, expect.anything());
    });

    it('an onOpen re-check that exceeds its bounded wait keeps the socket and completes setup', async () => {
      const handlers = validatedHandlers('agent-open-timeout', now);
      const ws = wsMock();
      const hung = selectPending();
      vi.mocked(db.update).mockReturnValue(updateResult() as any);
      vi.mocked(db.select).mockReturnValueOnce(hung.select as any).mockReturnValue(selectAgentDevice([]) as any);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      const open = handlers.onOpen({}, ws as any);
      await vi.advanceTimersByTimeAsync(AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS + 1);
      await open;

      expect(ws.close).not.toHaveBeenCalled();
      expect(isAgentConnected('agent-open-timeout')).toBe(true);
      expect(presenceRenewMock).toHaveBeenCalledWith('agent-open-timeout', INSTANCE_ID, expect.anything());
    });

    it('a definitive denial at onOpen still closes 4001 before any setup', async () => {
      const handlers = validatedHandlers('agent-open-denied', now);
      const ws = wsMock();
      vi.mocked(db.select).mockReturnValue(selectAgentDevice([generationRow({
        agentTokenHash: createHash('sha256').update('replacement-token').digest('hex'),
      })]) as any);

      await handlers.onOpen({}, ws as any);

      expect(ws.close).toHaveBeenCalledWith(4001, DENIED);
      expect(isAgentConnected('agent-open-denied')).toBe(false);
      expect(presenceRenewMock).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });

    it('a socket that opens during an outage fails closed once the grace window from upgrade validation elapses', async () => {
      const validatedAt = now;
      const handlers = validatedHandlers('agent-open-outage', validatedAt);
      const ws = wsMock();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(db.update).mockReturnValue(updateResult() as any);
      vi.mocked(db.select).mockReturnValue(selectRejecting(poolAcquireTimeout()) as any);

      // onOpen runs a little after the upgrade validated the token.
      now = validatedAt + 500;
      await handlers.onOpen({}, ws as any);
      expect(ws.close).not.toHaveBeenCalled();

      // Never confirmed since: open up to validatedAt + grace...
      now = validatedAt + AGENT_CREDENTIAL_RECHECK_GRACE_MS;
      await handlers.onMessage(pong(), ws as any);
      expect(ws.close).not.toHaveBeenCalled();
      // One renew at open, one for this pong (#13656 W2a: one renew primitive).
      expect(presenceRenewMock).toHaveBeenCalledTimes(2);

      // ...and closed with the unverified reason just after it.
      now = validatedAt + AGENT_CREDENTIAL_RECHECK_GRACE_MS + 1;
      await handlers.onMessage(pong(), ws as any);
      expect(ws.close).toHaveBeenCalledWith(4001, UNVERIFIED);
      expect(presenceRenewMock).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(
        new RegExp(`agent-open-outage.*${AGENT_CREDENTIAL_RECHECK_GRACE_MS + 1}ms`),
      ));
    });
  });

  it('a command result on a hash-less socket proceeds when the lifecycle re-check is indeterminate', async () => {
    const preValidatedAgent = { deviceId: 'device-cr-unknown', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-cr-unknown', partnerId: 'partner-cr-unknown' };
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'cmd-1' }]) as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    const handlers = createAgentWsHandlers('agent-cr-unknown', preValidatedAgent);
    const ws = wsMock();
    await handlers.onOpen({}, ws as any);
    vi.mocked(db.update).mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.mocked(db.select)
      .mockReturnValueOnce(selectOwnedCommandResult([
        { id: 'cmd-1', type: 'run_script', payload: {}, deviceId: 'device-cr-unknown' },
      ]) as any)
      .mockReturnValueOnce(selectRejecting(poolAcquireTimeout()) as any)
      .mockReturnValue(selectAgentDevice([]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '88888888-8888-4888-8888-888888888888',
        status: 'completed',
        stdout: 'ok',
      }),
    } as any, ws as any);

    expect(ws.close).not.toHaveBeenCalled();
    // Not aborted: the result reached persistence.
    expect(db.update).toHaveBeenCalled();
  });

  it('a heartbeat on a hash-less socket proceeds on an indeterminate re-check and rate-limits the warning', async () => {
    const preValidatedAgent = { deviceId: 'device-hb-unknown', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-hb-unknown', partnerId: 'partner-hb-unknown' };
    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    const handlers = createAgentWsHandlers('agent-hb-unknown', preValidatedAgent);
    const ws = wsMock();
    await handlers.onOpen({}, ws as any);
    vi.mocked(db.update).mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(db.select).mockReturnValue(selectRejecting(poolAcquireTimeout()) as any);

    const heartbeat = { data: JSON.stringify({ type: 'heartbeat', timestamp: 123 }) } as any;
    await handlers.onMessage(heartbeat, ws as any);
    await handlers.onMessage(heartbeat, ws as any);

    expect(ws.close).not.toHaveBeenCalled();
    // Not severed: the status write ran for each heartbeat.
    expect(db.update).toHaveBeenCalledTimes(2);
    const unverifiedWarnings = () => warn.mock.calls.filter(([msg]) =>
      typeof msg === 'string' && msg.includes('could not be verified') && msg.includes('agent-hb-unknown'));
    expect(unverifiedWarnings()).toHaveLength(1);

    now += 60_001;
    await handlers.onMessage(heartbeat, ws as any);
    expect(unverifiedWarnings()).toHaveLength(2);
  });
});

describe('#8838 — isAgentDeviceStillAuthorized is tri-state', () => {
  const tokenHash = createHash('sha256').update('tri-state-token').digest('hex');
  const credentialRow = {
    status: 'online',
    agentTokenSuspendedAt: null,
    agentTokenHash: tokenHash,
    previousTokenHash: null,
    previousTokenExpiresAt: null,
    watchdogTokenHash: null,
    previousWatchdogTokenHash: null,
    previousWatchdogTokenExpiresAt: null,
    pendingTokenHash: null,
    pendingWatchdogTokenHash: null,
    pendingTokenExpiresAt: null,
    orgType: 'customer',
  };
  const row = { ...credentialRow, ...ACTIVE_TENANT_COLUMNS };

  function queueRows(rows: unknown[]) {
    vi.mocked(db.select).mockReturnValueOnce(selectAgentDevice(rows) as any);
  }

  function queueRejection(err: Error) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockRejectedValue(err) }),
      }),
    } as any);
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('authorizes the admitting generation in a live, unsuspended device', async () => {
    queueRows([row]);
    await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash)).resolves.toBe('authorized');
  });

  it('denies when the row is gone and a credential hash was supplied', async () => {
    queueRows([]);
    await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash)).resolves.toBe('denied');
  });

  it('keeps the hash-less compatibility seam: a missing row is authorized', async () => {
    queueRows([]);
    await expect(isAgentDeviceStillAuthorized('agent-t')).resolves.toBe('authorized');
  });

  it.each([
    ['decommissioned', { status: 'decommissioned' }],
    ['quarantined', { status: 'quarantined' }],
    ['token suspended', { agentTokenSuspendedAt: new Date('2026-10-15T00:00:00Z') }],
    ['holding org', { orgType: 'unassigned_pool' }],
  ] as const)('denies a %s device', async (_label, overrides) => {
    queueRows([{ ...row, ...overrides }]);
    await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash)).resolves.toBe('denied');
  });

  it('denies a lifecycle-contained device on the hash-less seam too', async () => {
    queueRows([{ ...row, status: 'decommissioned' }]);
    await expect(isAgentDeviceStillAuthorized('agent-t')).resolves.toBe('denied');
  });

  it('denies a replaced credential generation', async () => {
    queueRows([{ ...row, agentTokenHash: createHash('sha256').update('replacement').digest('hex') }]);
    await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash)).resolves.toBe('denied');
  });

  describe('#8318 §6.4 (F5): the identity comparison is its own outcome', () => {
    const identity = { deviceId: 'dev-1', orgId: 'org-1', siteId: 'site-1', partnerId: 'partner-1' };
    const located = { id: 'dev-1', orgId: 'org-1', siteId: 'site-1', partnerId: 'partner-1' };

    it('authorizes a row that still matches the cached identity', async () => {
      queueRows([{ ...row, ...located }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('authorized');
    });

    it.each([
      ['org', { orgId: 'org-2' }],
      ['site', { siteId: 'site-2' }],
      ['partner', { partnerId: 'partner-2' }],
      ['device id', { id: 'dev-2' }],
    ] as const)('reports identity_changed, not denied, when the %s differs', async (_label, overrides) => {
      queueRows([{ ...row, ...located, ...overrides }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('identity_changed');
    });

    it('a credential or lifecycle denial outranks an identity change', async () => {
      queueRows([{ ...row, ...located, orgId: 'org-2', status: 'decommissioned' }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('denied');
      queueRows([{ ...row, ...located, orgId: 'org-2', agentTokenHash: createHash('sha256').update('replacement').digest('hex') }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('denied');
    });

    it('never reports identity_changed without a cached identity (hash-less and lifecycle-only callers)', async () => {
      queueRows([{ ...row, ...located, orgId: 'org-2' }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash)).resolves.toBe('authorized');
      queueRows([{ ...row, ...located, orgId: 'org-2' }]);
      await expect(isAgentDeviceStillAuthorized('agent-t')).resolves.toBe('authorized');
    });
  });

  it('denies a hash that matches only the watchdog role', async () => {
    queueRows([{
      ...row,
      agentTokenHash: createHash('sha256').update('agent-generation').digest('hex'),
      watchdogTokenHash: tokenHash,
    }]);
    await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash)).resolves.toBe('denied');
  });

  describe('the tenant rule the connection upgrade applies', () => {
    // Written out, not derived: every organization status × every partner
    // status (the enums in db/schema/orgs.ts). A connection stays open only for
    // an active or trial organization under an active partner.
    const ORG_STATUSES = ['active', 'suspended', 'trial', 'churned', 'offboarding', 'merging', 'archived', 'purging'];
    const PARTNER_STATUSES = ['pending', 'active', 'suspended', 'churned', 'offboarding'];
    const STAYS_OPEN = new Set(['active/active', 'trial/active']);
    const tenant = { orgStatus: 'active', orgDeletedAt: null, partnerStatus: 'active', partnerDeletedAt: null };
    const identity = { deviceId: 'dev-1', orgId: 'org-1', siteId: 'site-1', partnerId: 'partner-1' };
    const located = { id: 'dev-1', orgId: 'org-1', siteId: 'site-1', partnerId: 'partner-1' };

    const pairs = ORG_STATUSES.flatMap((orgStatus) => PARTNER_STATUSES.map((partnerStatus) => ({
      orgStatus,
      partnerStatus,
      expected: STAYS_OPEN.has(`${orgStatus}/${partnerStatus}`) ? 'authorized' : 'denied',
    })));

    it('covers every organization and partner status pair', () => {
      expect(pairs).toHaveLength(40);
      expect(pairs.filter((p) => p.expected === 'authorized')).toHaveLength(2);
    });

    it.each(pairs)('$orgStatus organization under a $partnerStatus partner → $expected', async ({ orgStatus, partnerStatus, expected }) => {
      queueRows([{ ...row, ...located, ...tenant, orgStatus, partnerStatus }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe(expected);
    });

    it.each(pairs)('a soft-deleted $orgStatus organization under a $partnerStatus partner → denied', async ({ orgStatus, partnerStatus }) => {
      queueRows([{ ...row, ...located, ...tenant, orgStatus, partnerStatus, orgDeletedAt: new Date('2026-11-01T00:00:00Z') }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('denied');
    });

    it.each([
      ['the organization row is missing', { orgStatus: null, orgDeletedAt: null, partnerStatus: null, partnerDeletedAt: null }],
      ['the partner row is missing', { partnerStatus: null, partnerDeletedAt: null }],
      ['the partner is soft-deleted', { partnerDeletedAt: new Date('2026-11-01T00:00:00Z') }],
    ] as const)('denies when %s', async (_label, overrides) => {
      queueRows([{ ...row, ...located, ...tenant, ...overrides }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('denied');
    });

    it('applies the rule on the hash-less lifecycle seam too', async () => {
      queueRows([{ ...row, ...tenant, partnerStatus: 'pending' }]);
      await expect(isAgentDeviceStillAuthorized('agent-t')).resolves.toBe('denied');
      queueRows([{ ...row, ...tenant, orgStatus: 'trial' }]);
      await expect(isAgentDeviceStillAuthorized('agent-t')).resolves.toBe('authorized');
    });

    it('a tenant that is no longer active is a denial, not an identity change', async () => {
      queueRows([{ ...row, ...located, ...tenant, orgId: 'org-2', partnerStatus: 'suspended' }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('denied');
    });

    it('reads the tenant status in the same single query as the credential', async () => {
      queueRows([{ ...row, ...located, ...tenant, partnerStatus: 'pending' }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('denied');
      queueRows([{ ...row, ...located, ...tenant }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('authorized');
      // One statement per re-check, each projecting the tenant columns.
      expect(db.select).toHaveBeenCalledTimes(2);
      for (const [projection] of vi.mocked(db.select).mock.calls) {
        expect(Object.keys(projection as object)).toEqual(
          expect.arrayContaining(['orgStatus', 'orgDeletedAt', 'partnerStatus', 'partnerDeletedAt']),
        );
      }
    });

    it('a failed read stays unknown (the socket keeps its grace), never a tenant denial', async () => {
      queueRejection(new Error('connection terminated unexpectedly'));
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('unknown');
      expect(db.select).toHaveBeenCalledTimes(1);
    });

    it('refuses a row that carries no tenant columns on an authenticated connection', async () => {
      queueRows([{ ...credentialRow, ...located }]);
      await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('denied');
    });

    it.each(['orgStatus', 'orgDeletedAt', 'partnerStatus', 'partnerDeletedAt'] as const)(
      'refuses an active tenant row that lacks the %s column',
      async (column) => {
        const partial: Record<string, unknown> = { ...credentialRow, ...located, ...tenant };
        delete partial[column];
        queueRows([partial]);
        await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash, identity)).resolves.toBe('denied');
      },
    );

    it('refuses a row that carries no tenant columns on the hash-less seam too', async () => {
      queueRows([{ ...credentialRow }]);
      await expect(isAgentDeviceStillAuthorized('agent-t')).resolves.toBe('denied');
    });
  });

  it.each([
    ['a pool-acquire timeout', Object.assign(new Error('acquire timed out'), { name: 'DbPoolAcquireTimeoutError' })],
    ['a query error', new Error('connection terminated unexpectedly')],
  ])('is unknown, not denied, on %s', async (_label, err) => {
    queueRejection(err);
    await expect(isAgentDeviceStillAuthorized('agent-t', tokenHash)).resolves.toBe('unknown');
    queueRejection(err);
    await expect(isAgentDeviceStillAuthorized('agent-t')).resolves.toBe('unknown');
  });
});

// Finding #8 — WS command results emit the same append-only audit as REST.
// Finding #5 — WS result stdout/stderr are redacted before persistence.
describe('Findings #8 / #5 — WS command-result audit + secret redaction', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('emits agent.command.result.submit exactly once after a real terminal transition', async () => {
    const preValidatedAgent = { deviceId: 'device-a', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-a', partnerId: 'partner-a' };
    const { handlers, ws } = await connectedAgent('agent-a', preValidatedAgent);
    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([
      { id: 'cmd-1', type: 'run_script', payload: {}, deviceId: 'device-a' },
    ]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'cmd-1' }]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '88888888-8888-4888-8888-888888888888',
        status: 'completed',
        exitCode: 0,
        stdout: 'done',
      }),
    } as any, ws as any);

    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    const auditEvent = vi.mocked(writeAuditEvent).mock.calls[0]![1];
    expect(auditEvent).toMatchObject({
      action: 'agent.command.result.submit',
      actorType: 'agent',
      actorId: 'agent-a',
      orgId: 'org-a',
      resourceType: 'device_command',
      resourceId: '88888888-8888-4888-8888-888888888888',
      result: 'success',
      details: { commandType: 'run_script', status: 'completed', exitCode: 0 },
    });
    expect(applyCommandAutomationTerminalMock).toHaveBeenCalledWith(expect.objectContaining({
      commandId: '88888888-8888-4888-8888-888888888888',
      result: expect.objectContaining({ status: 'completed', exitCode: 0 }),
      output: 'done',
    }));
  });

  it('does NOT audit when the compare-and-set no-ops (duplicate/late result)', async () => {
    const preValidatedAgent = { deviceId: 'device-a', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-a', partnerId: 'partner-a' };
    const { handlers, ws } = await connectedAgent('agent-a', preValidatedAgent);
    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([
      { id: 'cmd-1', type: 'run_script', payload: {}, deviceId: 'device-a' },
    ]) as any);
    // returning [] — the row was already terminal, so no transition occurred.
    vi.mocked(db.update).mockReturnValue(updateResult([]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '88888888-8888-4888-8888-888888888888',
        status: 'completed',
        exitCode: 0,
        stdout: 'done',
      }),
    } as any, ws as any);

    expect(writeAuditEvent).not.toHaveBeenCalled();
    expect(applyCommandAutomationTerminalMock).not.toHaveBeenCalled();
  });

  it('redacts a PEM private key from stdout, stderr, AND error before persistence (#2419)', async () => {
    const preValidatedAgent = { deviceId: 'device-r', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-r', partnerId: 'partner-r' };
    const { handlers, ws } = await connectedAgent('agent-r', preValidatedAgent);
    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([
      { id: 'cmd-1', type: 'run_script', payload: {}, deviceId: 'device-r' },
    ]) as any);

    // Capture the persisted result payload from the terminal UPDATE .set(...).
    const setSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-1' }]) }),
    });
    vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

    const pem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKe0m0h\n-----END RSA PRIVATE KEY-----';

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '99999999-9999-4999-8999-999999999999',
        status: 'failed',
        exitCode: 1,
        stdout: `key follows:\n${pem}\nend`,
        stderr: `warning, leaked key:\n${pem}`,
        error: `command failed while handling key:\n${pem}`,
      }),
    } as any, ws as any);

    expect(setSpy).toHaveBeenCalledTimes(1);
    const stored = setSpy.mock.calls[0]![0] as {
      result: { stdout: string; stderr: string; error: string };
    };
    for (const field of ['stdout', 'stderr', 'error'] as const) {
      expect(stored.result[field]).toContain('[PRIVATE_KEY_REDACTED]');
      expect(stored.result[field]).not.toContain('BEGIN RSA PRIVATE KEY');
    }
  });

  it('persists the agent errorCode on the WebSocket leg so the classifier can use it (#4026)', async () => {
    const preValidatedAgent = { deviceId: 'device-e', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-e', partnerId: 'partner-e' };
    const { handlers, ws } = await connectedAgent('agent-e', preValidatedAgent);
    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([
      { id: 'cmd-1', type: 'file_read', payload: {}, deviceId: 'device-e' },
    ]) as any);
    const setSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-1' }]) }),
    });
    vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '99999999-9999-4999-8999-999999999999',
        status: 'failed',
        exitCode: 1,
        error: 'no such item at /nope',
        errorCode: 'path_not_found',
      }),
    } as any, ws as any);

    expect(setSpy).toHaveBeenCalledTimes(1);
    const stored = setSpy.mock.calls[0]![0] as { result: { errorCode?: string; error?: string } };
    expect(stored.result.errorCode).toBe('path_not_found');
    expect(stored.result.error).toBe('no such item at /nope');
  });

  // #3409 PR4a. The heuristic redaction above is NAME-based: it only fires when
  // a secret sits next to a recognized key name, so a bare echoed credential
  // survives it. These pin the exact-value layer at the WS chokepoint.
  it('redacts the exact secret values the command carried, from stdout/stderr/error', async () => {
    const preValidatedAgent = { deviceId: 'device-s', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-s', partnerId: 'partner-s' };
    const { handlers, ws } = await connectedAgent('agent-s', preValidatedAgent);

    // The AAD binds the command id and device id, so seal with the same pair
    // the route will reconstruct from the device_commands row.
    const payload = encryptSensitivePayloadFields(
      'script',
      { scriptId: 's', secretEnv: { api_token: 'sup3r-s3cret-token' } },
      { commandId: 'cmd-secret', deviceId: 'device-s' },
    );
    expect(payload.secretEnvEnvelope).toBeDefined();

    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([
      { id: 'cmd-secret', type: 'script', payload, deviceId: 'device-s' },
    ]) as any);
    const setSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-secret' }]) }),
    });
    vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '77777777-7777-4777-8777-777777777777',
        status: 'completed',
        exitCode: 0,
        stdout: 'echoed sup3r-s3cret-token here',
        stderr: 'also sup3r-s3cret-token',
        error: 'failed using sup3r-s3cret-token',
      }),
    } as any, ws as any);

    expect(setSpy).toHaveBeenCalledTimes(1);
    const stored = setSpy.mock.calls[0]![0] as {
      result: { stdout: string; stderr: string; error: string };
    };
    for (const field of ['stdout', 'stderr', 'error'] as const) {
      expect(stored.result[field]).not.toContain('sup3r-s3cret-token');
      expect(stored.result[field]).toContain('[REDACTED]');
    }
  });

  it('discards all output when the command envelope will not open', async () => {
    const preValidatedAgent = { deviceId: 'device-t', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-t', partnerId: 'partner-t' };
    const { handlers, ws } = await connectedAgent('agent-t', preValidatedAgent);

    // Sealed against a DIFFERENT device: the AAD will not verify, so the
    // server cannot know what to redact and must not persist raw output.
    const payload = encryptSensitivePayloadFields(
      'script',
      { scriptId: 's', secretEnv: { api_token: 'sup3r-s3cret-token' } },
      { commandId: 'cmd-mismatch', deviceId: 'some-other-device' },
    );

    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([
      { id: 'cmd-mismatch', type: 'script', payload, deviceId: 'device-t' },
    ]) as any);
    const setSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'cmd-mismatch' }]) }),
    });
    vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '66666666-6666-4666-8666-666666666666',
        status: 'completed',
        exitCode: 0,
        stdout: 'echoed sup3r-s3cret-token here',
      }),
    } as any, ws as any);

    const stored = setSpy.mock.calls[0]![0] as { result: { stdout: string }; status: string };
    expect(stored.result.stdout).toBe('[OUTPUT_REDACTED:VERIFICATION_FAILED]');
    // Status survives — the operator still learns the script completed.
    expect(stored.status).toBe('completed');
  });
});

// Regression for #2407: pending commands must never be claimed into agent WS
// frames. No agent version has ever parsed `pendingCommands` out of the
// `connected` welcome frame or `commands` out of `heartbeat_ack` (the agent's
// readPump skips ID-less frames), so a WS-side claim marked rows 'sent' that
// were never delivered or executed — they sat falsely 'sent' until the stale
// command reaper flipped them to 'failed' with a misleading agent-timeout
// error. Commands must stay 'pending' for the HTTP heartbeat claim and
// executeCommand's direct per-command push.
describe('WS frames never claim pending commands (#2407)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('onOpen sends the welcome frame without pendingCommands and claims nothing', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();

    await handlers.onOpen({}, ws as any);

    expect(claimPendingCommandsForDevice).not.toHaveBeenCalled();
    const payload = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string);
    expect(payload.type).toBe('connected');
    expect(payload).not.toHaveProperty('pendingCommands');
  });

  it('heartbeat_ack always carries an empty commands array and claims nothing', async () => {
    const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);

    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();

    await handlers.onMessage({
      data: JSON.stringify({ type: 'heartbeat', timestamp: 1234567890 }),
    } as any, ws as any);

    expect(claimPendingCommandsForDevice).not.toHaveBeenCalled();
    const ack = vi.mocked(ws.send).mock.calls
      .map(call => JSON.parse(call[0] as string))
      .find(frame => frame.type === 'heartbeat_ack');
    expect(ack).toBeDefined();
    expect(ack!.commands).toEqual([]);
  });
});

// Quick Support: the ephemeral agent's socket is the readiness signal, so onOpen
// owns the claimed -> ready transition. The isEphemeral guard is the reason this
// is affordable on a 10k-device fleet — the "no extra query" case is pinned here
// as behaviour, not left to review.
describe('Quick Support — support_sessions claimed -> ready on agent connect', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  /** Capture every db.update(table).set(...).where(...) the handshake performs. */
  function rigOnOpen(deviceRow: Record<string, unknown>) {
    const updates: Array<{ table: unknown; values: unknown; where: unknown }> = [];
    vi.mocked(db.update).mockImplementation(((table: unknown) => ({
      set: (values: unknown) => ({
        where: (where: unknown) => {
          updates.push({ table, values, where });
          return Promise.resolve([]);
        },
      }),
    })) as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([deviceRow]) as any);
    vi.mocked(publishEvent).mockResolvedValue('event-id');
    return updates;
  }

  it('flips the claimed session to ready when an ephemeral agent connects', async () => {
    const updates = rigOnOpen({
      id: 'device-eph', siteId: null, hostname: 'quick-support-pc', agentVersion: '1.0.0', isEphemeral: true,
    });

    const handlers = createAgentWsHandlers('agent-eph', { agentId: 'agent-eph', siteId: 'site-test', installIncarnation: 1, deviceId: 'device-eph', orgId: 'org-qs', partnerId: 'partner-qs' });
    await handlers.onOpen({}, wsMock() as any);

    const sessionUpdate = updates.find(u => u.table === supportSessions);
    expect(sessionUpdate).toBeDefined();
    expect(sessionUpdate!.values).toEqual({ status: 'ready' });
    expect(sessionUpdate!.where).toEqual(
      and(eq(supportSessions.deviceId, 'device-eph'), eq(supportSessions.status, 'claimed'))
    );
  });

  it('touches support_sessions not at all for a normal (non-ephemeral) device', async () => {
    const updates = rigOnOpen({
      id: 'device-normal', siteId: 'site-1', hostname: 'workstation-7', agentVersion: '1.0.0', isEphemeral: false,
    });

    const handlers = createAgentWsHandlers('agent-normal', { agentId: 'agent-normal', siteId: 'site-test', installIncarnation: 1, deviceId: 'device-normal', orgId: 'org-1', partnerId: 'partner-1' });
    await handlers.onOpen({}, wsMock() as any);

    expect(updates.some(u => u.table === supportSessions)).toBe(false);
  });
});

// #2434 — agent-supplied error/output strings persisted OUTSIDE device_commands
// must be redacted too (script_executions, tunnel_sessions, remote_sessions).
describe('#2434 — secret redaction on non-device_commands persistence surfaces', () => {
  const pem2434 =
    '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKe0m0h\n-----END RSA PRIVATE KEY-----';

  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('redacts stdout/stderr/errorMessage persisted to script_executions', async () => {
    const preValidatedAgent = { deviceId: 'device-se', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-se', partnerId: 'partner-se' };
    const { handlers, ws } = await connectedAgent('agent-se', preValidatedAgent);
    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([
      { id: 'cmd-se', type: 'script', payload: { executionId: '0e1c1e1a-1111-4111-8111-111111111111' }, deviceId: 'device-se' },
    ]) as any);

    // 1st update: device_commands terminal transition. 2nd: script_executions.
    const scriptSetSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'exec-1', scriptId: 'script-1' }]),
      }),
    });
    vi.mocked(db.update)
      .mockReturnValueOnce(updateResult([{ id: 'cmd-se' }]) as any)
      .mockReturnValueOnce({ set: scriptSetSpy } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '99999999-9999-4999-8999-999999999999',
        status: 'failed',
        exitCode: 1,
        stdout: `out with key:\n${pem2434}`,
        stderr: `err with key:\n${pem2434}`,
        error: `boom with key:\n${pem2434}`,
      }),
    } as any, ws as any);

    expect(scriptSetSpy).toHaveBeenCalledTimes(1);
    const stored = scriptSetSpy.mock.calls[0]![0] as {
      stdout: string; stderr: string; errorMessage: string;
    };
    for (const field of ['stdout', 'stderr', 'errorMessage'] as const) {
      expect(stored[field]).toContain('[PRIVATE_KEY_REDACTED]');
      expect(stored[field]).not.toContain('BEGIN RSA PRIVATE KEY');
    }
  });

  // #3162: `script_executions.id` is a uuid column. A non-uuid executionId
  // (the automation `execute_command` action still mints a synthetic
  // `${runId}:${deviceId}:${actionIndex}` one, and the Go agent rejects an
  // empty executionId) used to make the UPDATE raise 22P02, which the handler's
  // catch swallowed. Skip those explicitly rather than throwing.
  it('skips the script_executions update for a non-uuid executionId instead of throwing', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const preValidatedAgent = { deviceId: 'device-syn', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-syn', partnerId: 'partner-syn' };
      const { handlers, ws } = await connectedAgent('agent-syn', preValidatedAgent);
      vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([
        {
          id: 'cmd-syn',
          type: 'script',
          payload: { executionId: 'run-1:device-syn:0' },
          deviceId: 'device-syn',
        },
      ]) as any);

      const scriptSetSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
      });
      vi.mocked(db.update)
        .mockReturnValueOnce(updateResult([{ id: 'cmd-syn' }]) as any)
        .mockReturnValueOnce({ set: scriptSetSpy } as any);

      await handlers.onMessage({
        data: JSON.stringify({
          type: 'command_result',
          commandId: '88888888-8888-4888-8888-888888888888',
          status: 'completed',
          exitCode: 0,
          stdout: 'ok',
        }),
      } as any, ws as any);

      expect(scriptSetSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('non-uuid executionId run-1:device-syn:0'),
      );
      // The old behaviour landed in the catch — prove it no longer does.
      expect(errorSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('Failed to process script result'),
        expect.anything(),
      );
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  // Pins PG_UUID_REGEX (any hex) over UUID_REGEX (RFC-4122 version+variant).
  // Postgres casts this id happily, so "tightening" the guard to UUID_REGEX
  // would start silently discarding real script output again — the exact class
  // of bug #3162 was.
  it('still persists results for a uuid Postgres accepts but RFC-4122 rejects', async () => {
    const preValidatedAgent = { deviceId: 'device-nil', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-nil', partnerId: 'partner-nil' };
    const { handlers, ws } = await connectedAgent('agent-nil', preValidatedAgent);
    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([
      {
        id: 'cmd-nil',
        type: 'script',
        // Version nibble 0 and variant nibble 0: valid for `uuid`, rejected by UUID_REGEX.
        payload: { executionId: '00000000-0000-0000-0000-000000000000' },
        deviceId: 'device-nil',
      },
    ]) as any);

    const scriptSetSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'exec-nil', scriptId: 'script-1' }]),
      }),
    });
    vi.mocked(db.update)
      .mockReturnValueOnce(updateResult([{ id: 'cmd-nil' }]) as any)
      .mockReturnValueOnce({ set: scriptSetSpy } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '77777777-7777-4777-8777-777777777777',
        status: 'completed',
        exitCode: 0,
        stdout: 'output that must not be dropped',
      }),
    } as any, ws as any);

    expect(scriptSetSpy).toHaveBeenCalledTimes(1);
    expect((scriptSetSpy.mock.calls[0]![0] as { stdout: string }).stdout)
      .toBe('output that must not be dropped');
  });

  it('redacts tunnel_sessions.errorMessage on a failed tun-open result (orphaned-path chokepoint)', async () => {
    const preValidatedAgent = { deviceId: 'device-tn', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-tn', partnerId: 'partner-tn' };
    const { handlers, ws } = await connectedAgent('agent-tn', preValidatedAgent);
    const tunnelSetSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'tunnel1', deviceId: 'device-tn' }]),
      }),
    });
    vi.mocked(db.update).mockReturnValue({ set: tunnelSetSpy } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'tun-open-tunnel1',
        status: 'failed',
        error: `tunnel bind failed, key follows:\n${pem2434}`,
      }),
    } as any, ws as any);

    expect(tunnelSetSpy).toHaveBeenCalledTimes(1);
    const stored = tunnelSetSpy.mock.calls[0]![0] as { errorMessage: string };
    expect(stored.errorMessage).toContain('[PRIVATE_KEY_REDACTED]');
    expect(stored.errorMessage).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  it('hands per-type handlers a redacted result — pins the processCommandResult chokepoint', async () => {
    // Regression guard for the chokepoint itself. Several downstream handlers
    // (CIS failure branch, software-remediation audit) persist agent error text
    // that ONLY this call redacts on the WS leg. Without this test, deleting the
    // chokepoint leaves every other suite green while raw key material lands in
    // cis_baseline_results. `backup_verify` is the probe: its handler is mocked,
    // so we can assert exactly what the dispatch handed it.
    const preValidatedAgent = { deviceId: 'device-ck', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-ck', partnerId: 'partner-ck' };
    const { handlers, ws } = await connectedAgent('agent-ck', preValidatedAgent);
    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([
      { id: 'cmd-ck', type: 'backup_verify', payload: {}, deviceId: 'device-ck' },
    ]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: 'cmd-ck' }]) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '99999999-9999-4999-8999-999999999999',
        status: 'failed',
        exitCode: 1,
        error: `verify failed, key follows:\n${pem2434}`,
        stderr: `stderr, key follows:\n${pem2434}`,
      }),
    } as any, ws as any);

    expect(processBackupVerificationResult).toHaveBeenCalledTimes(1);
    const handed = vi.mocked(processBackupVerificationResult).mock.calls[0]![1] as {
      error?: string;
    };
    expect(handed.error).toContain('[PRIVATE_KEY_REDACTED]');
    expect(JSON.stringify(handed)).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  it('redacts remote_sessions.errorMessage on a failed desk-start result (fast path)', async () => {
    const preValidatedAgent = { deviceId: 'device-rs', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-rs', partnerId: 'partner-rs' };

    const handlers = createAgentWsHandlers('agent-rs', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    const sessionSetSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: 'sess1' }]),
      }),
    });
    vi.mocked(db.update).mockReturnValue({ set: sessionSetSpy } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'desk-start-sess1-22222222-2222-4222-8222-222222222222',
        status: 'failed',
        error: `capture init failed, key follows: ${pem2434}`,
      }),
    } as any, ws as any);

    expect(sessionSetSpy).toHaveBeenCalledTimes(1);
    const stored = sessionSetSpy.mock.calls[0]![0] as { errorMessage: string };
    expect(stored.errorMessage).toContain('[PRIVATE_KEY_REDACTED]');
    expect(stored.errorMessage).not.toContain('BEGIN RSA PRIVATE KEY');
  });
});

// #1375 / BREEZE-7: the device_commands lookup + terminal compare-and-set on the
// WS result path deliberately run OUTSIDE any ambient org-scoped transaction
// (since #3021 there normally is none — runOutsideDbContext is kept as defense
// and for fresh-snapshot visibility if a caller reintroduces one), but for a
// long time they ran with NO DB access context at
// all — tripping the contextless-write guard in db/index.ts on every fresh
// process and flooding Sentry. device_commands has no RLS so the write always
// landed; the bug was the false invariant + the noise. The fix nested
// withSystemDbAccessContext INSIDE runOutsideDbContext (same shape as
// isAgentDeviceStillAuthorized here and the insert in services/commandQueue.ts).
//
// #3530 moved the WRITE: the terminal CAS now runs inside the short org-scoped
// `agentWs.commandResult.finalize` transaction, so it commits (or rolls back)
// together with the per-type persistence. That is still an explicit context —
// the #1375 invariant ("no contextless device_commands write") holds — and
// device_commands has no RLS, so org vs system scope changes nothing it can
// touch. The inverted-nesting mutant this suite was built to catch
// (a context opened and then immediately escaped) must still fail: the write
// has to sit in exactly the finalize frame, with nothing outside/system
// between it and the transaction.
//
// The READ is intentionally NOT wrapped in a system context: only
// insert/update/delete are instrumented by the guard, and device_commands has
// no RLS, so wrapping the read would add a BEGIN + set_config×6 + COMMIT per
// command result on the hottest agent path for zero #1375 coverage (#1105).
//
// NOTE ON WHAT THIS SUITE CAN AND CANNOT PROVE: `../db` is mocked wholesale
// here, so these assertions cover the WRAPPER COMPOSITION only — they cannot
// prove the real guard goes quiet, because the real proxy, the real
// AsyncLocalStorage, and withDbAccessContext's already-in-a-context early
// return never execute. The real-guard assertions live in
// db/contextlessWriteGuard.test.ts ('wrapper composition around a
// device_commands-style write'), which drives the actual proxy. Keep both:
// this one pins the call site, that one pins the mechanism.
describe('device_commands access context on the WS result path (#1375)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('runs the device_commands write inside the explicit finalize transaction, and the read outside any context', async () => {
    // Open first, before the wrapper/DB spies below, so the handshake's own
    // traffic can never land in `observed`.
    const { handlers, ws } = await connectedAgent('agent-123', { deviceId: 'device-123', orgId: 'org-123', partnerId: 'partner-123' });

    // Track the ACTIVE WRAPPER STACK, not just depth counters. Depth counters
    // are order-blind: `org(outside(write))` — the inverted nesting, which
    // is the #1375 bug re-introduced, since runOutsideDbContext exits the
    // context that was just established — produces the same non-zero counts as
    // the correct `org(write)`. Snapshotting the stack at the moment of each
    // DB call is what makes that mutant detectable.
    const stack: string[] = [];
    const observed: Array<{ op: 'select' | 'update'; table: unknown; stack: string[] }> = [];

    vi.mocked(withDbAccessContext).mockImplementation((async (ctx: any, fn: any) => {
      stack.push(`org:${ctx.label}`);
      try {
        return await fn();
      } finally {
        stack.pop();
      }
    }) as any);
    vi.mocked(runOutsideDbContext).mockImplementation((async (fn: any) => {
      stack.push('outside');
      try {
        return await fn();
      } finally {
        stack.pop();
      }
    }) as any);
    vi.mocked(withSystemDbAccessContext).mockImplementation((async (fn: any) => {
      stack.push('system');
      try {
        return await fn();
      } finally {
        stack.pop();
      }
    }) as any);

    const record = (op: 'select' | 'update', table: unknown) => {
      observed.push({ op, table, stack: [...stack] });
    };

    // device_commands lookup returns the owned command; every other select
    // (the devices lifecycle recheck) returns no rows and fails open.
    const commandRow = { id: 'cmd-1375', type: 'run_script', payload: {}, deviceId: 'device-123' };
    vi.mocked(db.select).mockImplementation((() => ({
      from: vi.fn((table: unknown) => {
        record('select', table);
        const rows = table === deviceCommands ? [commandRow] : [];
        return {
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        };
      }),
    })) as any);

    vi.mocked(db.update).mockImplementation(((table: unknown) => {
      record('update', table);
      const returning = vi.fn().mockResolvedValue([{ id: 'cmd-1375' }]);
      return {
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning }),
          returning,
        }),
      };
    }) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '33333333-3333-4333-8333-333333333333',
        status: 'completed',
        exitCode: 0,
        stdout: 'ok',
      }),
    } as any, ws as any);

    const commandOps = observed.filter((o) => o.table === deviceCommands);
    expect(commandOps.map((o) => o.op)).toEqual(['select', 'update']);

    const read = commandOps.find((o) => o.op === 'select')!;
    const write = commandOps.find((o) => o.op === 'update')!;

    // Read: outside the held tenant transaction for fresh-snapshot visibility,
    // and deliberately NOT in a system context (see the note above).
    expect(read.stack).toEqual(['outside']);

    // Write (#3530): inside exactly the explicit finalize transaction — the
    // one the per-type persistence shares. Asserting the full stack is what
    // fails if a runOutsideDbContext ever sneaks in between (contextless write,
    // and no longer atomic with the persistence).
    expect(write.stack).toEqual(['org:agentWs.commandResult.finalize']);
  });
});

// #3530: the terminal compare-and-set used to commit on its own, BEFORE the
// per-type persistence ran — and the handlers swallowed their failures — so
// the history said "completed" while the script output / backup verification
// / CIS findings were never written, and nothing could resubmit. The CAS now
// runs in the SAME org transaction as the persistence; a persistence failure
// rolls both back, parks the row as a reopenable `result_processing_failed`,
// emits no terminal audit, and answers the agent with an error frame instead
// of an ack.
//
// `../db` is mocked wholesale (same caveat as the suites below), so the
// rollback itself is not observable here — what IS pinned is the composition
// that makes it true: the CAS and the persistence share one transaction
// frame. The rollback mechanism is withDbAccessContext's own transaction.
describe('#3530: terminal CAS commits with the per-type persistence, or not at all', () => {
  const COMMAND_ID = '35303530-3530-4530-8530-353035303530';

  beforeEach(() => {
    vi.resetAllMocks();
  });

  async function harness(commandType: string) {
    const { handlers, ws } = await connectedAgent('agent-3530', {
      deviceId: 'device-3530', orgId: 'org-3530', partnerId: 'partner-3530',
    });

    const stack: string[] = [];
    const wrap = (label: string) => (async (...args: any[]) => {
      const fn = args[args.length - 1];
      stack.push(label === 'org' ? `org:${args[0].label}` : label);
      try {
        return await fn();
      } finally {
        stack.pop();
      }
    }) as any;
    vi.mocked(withDbAccessContext).mockImplementation(wrap('org'));
    vi.mocked(runOutsideDbContext).mockImplementation(wrap('outside'));
    vi.mocked(withSystemDbAccessContext).mockImplementation(wrap('system'));

    const commandRow = { id: COMMAND_ID, type: commandType, payload: {}, deviceId: 'device-3530', status: 'sent' };
    vi.mocked(db.select).mockImplementation((() => ({
      from: vi.fn((table: unknown) => {
        const rows = table === deviceCommands ? [commandRow] : [];
        return {
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        };
      }),
    })) as any);

    const commandWrites: Array<{ set: Record<string, any>; stack: string[] }> = [];
    let casRows: unknown[] = [{ id: COMMAND_ID }];
    let parkError: Error | null = null;
    vi.mocked(db.update).mockImplementation(((table: unknown) => ({
      set: vi.fn((set: Record<string, any>) => {
        if (table === deviceCommands) commandWrites.push({ set, stack: [...stack] });
        const isPark = table === deviceCommands && set.result?.status === RESULT_PROCESSING_FAILED_RESULT_STATUS;
        const returning = isPark && parkError
          ? vi.fn().mockRejectedValue(parkError)
          : vi.fn().mockResolvedValue(table === deviceCommands ? casRows : []);
        return { where: vi.fn().mockReturnValue({ returning }), returning };
      }),
    })) as any);

    const send = (stdout = '{}') => handlers.onMessage({
      data: JSON.stringify({ type: 'command_result', commandId: COMMAND_ID, status: 'completed', exitCode: 0, stdout }),
    } as any, ws as any);
    const frames = () => ws.send.mock.calls.map((c: unknown[]) => JSON.parse(c[0] as string));

    return {
      ws, stack, commandWrites, send, frames,
      setCasRows: (rows: unknown[]) => { casRows = rows; },
      failPark: (err: Error) => { parkError = err; },
    };
  }

  it('a failing park write is captured with its own tag and the agent is still nacked', async () => {
    const { commandResultHandlers } = await import('../services/commandResultHandlers');
    const h = await harness('cis_benchmark');
    const parkErr = new Error('pool exhausted');
    h.failPark(parkErr);
    const spy = vi.spyOn(commandResultHandlers, 'cis_benchmark').mockRejectedValue(new Error('persist failed'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await h.send();
      expect(captureException).toHaveBeenCalledWith(parkErr, undefined, expect.objectContaining({
        command_result_phase: 'ws_result_processing_failed_mark',
        commandId: COMMAND_ID,
      }));
      expect(h.frames()).toContainEqual(expect.objectContaining({ code: 'RESULT_PROCESSING_FAILED' }));
      expect(h.frames().find((f: any) => f.type === 'ack')).toBeUndefined();
      expect(writeAuditEvent).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('a validation-rejected result whose family handler fails is parked too, not left failed-and-final', async () => {
    const { commandResultHandlers } = await import('../services/commandResultHandlers');
    // backup_verify is a critical family: a '{}' stdout fails validation, the
    // result is normalized to failed, and the family handler still runs to
    // close the backup_verifications row — inside the same transaction.
    const h = await harness('backup_verify');
    let handlerStack: string[] | null = null;
    const spy = vi.spyOn(commandResultHandlers, 'backup_verify').mockImplementation(async () => {
      handlerStack = [...h.stack];
      throw new Error('backup_verifications write failed');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await h.send();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(handlerStack).toEqual(['org:agentWs.commandResult.finalize']);
      expect(h.commandWrites).toHaveLength(2);
      expect(h.commandWrites[0]!.stack).toEqual(['org:agentWs.commandResult.finalize']);
      expect(h.commandWrites[1]!.set.result).toMatchObject({ status: RESULT_PROCESSING_FAILED_RESULT_STATUS });
      expect(writeAuditEvent).not.toHaveBeenCalled();
      expect(h.frames()).toContainEqual(expect.objectContaining({ code: 'RESULT_PROCESSING_FAILED' }));
    } finally {
      spy.mockRestore();
    }
  });

  it('an unexpected error before the result settled is nacked, not acked', async () => {
    const h = await harness('cis_benchmark');
    vi.mocked(db.select).mockImplementation((() => {
      throw new Error('device_commands lookup failed');
    }) as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await h.send();
    expect(h.commandWrites).toHaveLength(0);
    expect(h.frames()).toContainEqual(expect.objectContaining({ code: 'RESULT_PROCESSING_FAILED' }));
    expect(h.frames().find((f: any) => f.type === 'ack')).toBeUndefined();
  });

  it('a failing post-commit follow-up does not tell the agent a recorded result was lost', async () => {
    const { commandResultHandlers } = await import('../services/commandResultHandlers');
    const h = await harness('cis_benchmark');
    const spy = vi.spyOn(commandResultHandlers, 'cis_benchmark').mockResolvedValue(undefined);
    applyCommandAutomationTerminalMock.mockRejectedValueOnce(new Error('ledger lock timeout'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await h.send();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(h.commandWrites).toHaveLength(1);
      expect(h.ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
      expect(h.frames().find((f: any) => f.code === 'RESULT_PROCESSING_FAILED')).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it('persistence failure: CAS and persistence share one transaction, row parked reopenable, no audit, error frame', async () => {
    const { commandResultHandlers } = await import('../services/commandResultHandlers');
    const boom = new Error('cis_results write failed');
    let handlerStack: string[] | null = null;
    const h = await harness('cis_benchmark');
    const spy = vi.spyOn(commandResultHandlers, 'cis_benchmark').mockImplementation(async () => {
      handlerStack = [...h.stack];
      throw boom;
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await h.send();

      // The CAS ran in the same transaction frame as the failing persistence,
      // so the thrown error rolls it back with it.
      expect(h.commandWrites.length).toBe(2);
      const [cas, park] = h.commandWrites;
      expect(cas!.stack).toEqual(['org:agentWs.commandResult.finalize']);
      expect(handlerStack).toEqual(cas!.stack);

      // …then the row is parked, in its OWN fresh system context (the failed
      // transaction is gone), as failed + the reopenable marker.
      expect(park!.stack).toEqual(['outside', 'system']);
      expect(park!.set.status).toBe('failed');
      expect(park!.set.result).toMatchObject({
        status: RESULT_PROCESSING_FAILED_RESULT_STATUS,
        agentStatus: 'completed',
        processingFailedAt: expect.any(String),
      });

      // No terminal side effects for a result that was not recorded.
      expect(writeAuditEvent).not.toHaveBeenCalled();
      expect(applyCommandAutomationTerminalMock).not.toHaveBeenCalled();
      expect(captureException).toHaveBeenCalledWith(boom, undefined, expect.objectContaining({
        command_result_phase: 'ws_result_persistence',
        commandType: 'cis_benchmark',
        commandId: COMMAND_ID,
      }));

      // The agent is told, not acked.
      const frames = h.ws.send.mock.calls.map((c: unknown[]) => JSON.parse(c[0] as string));
      expect(frames.find((f: any) => f.type === 'ack')).toBeUndefined();
      expect(frames).toContainEqual(expect.objectContaining({
        type: 'error',
        code: 'RESULT_PROCESSING_FAILED',
        messageType: 'command_result',
        commandId: COMMAND_ID,
      }));
    } finally {
      spy.mockRestore();
    }
  });

  it('success: CAS and persistence share one transaction; audit + automation terminal only after; ack', async () => {
    const { commandResultHandlers } = await import('../services/commandResultHandlers');
    let handlerStack: string[] | null = null;
    const h = await harness('cis_benchmark');
    const spy = vi.spyOn(commandResultHandlers, 'cis_benchmark').mockImplementation(async () => {
      handlerStack = [...h.stack];
    });
    try {
      await h.send();

      expect(h.commandWrites.length).toBe(1);
      expect(h.commandWrites[0]!.stack).toEqual(['org:agentWs.commandResult.finalize']);
      expect(h.commandWrites[0]!.set.status).toBe('completed');
      expect(handlerStack).toEqual(['org:agentWs.commandResult.finalize']);

      expect(writeAuditEvent).toHaveBeenCalledTimes(1);
      expect(applyCommandAutomationTerminalMock).toHaveBeenCalledTimes(1);
      // Emitted after the persistence committed, never before it.
      expect(vi.mocked(writeAuditEvent).mock.invocationCallOrder[0]!)
        .toBeGreaterThan(spy.mock.invocationCallOrder[0]!);
      expect(applyCommandAutomationTerminalMock.mock.invocationCallOrder[0]!)
        .toBeGreaterThan(spy.mock.invocationCallOrder[0]!);
      expect(h.ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    } finally {
      spy.mockRestore();
    }
  });

  it('a duplicate / already-recorded result (CAS 0 rows) runs no persistence and is acked', async () => {
    const { commandResultHandlers } = await import('../services/commandResultHandlers');
    const h = await harness('cis_benchmark');
    h.setCasRows([]);
    const spy = vi.spyOn(commandResultHandlers, 'cis_benchmark').mockResolvedValue(undefined);
    try {
      await h.send();
      expect(spy).not.toHaveBeenCalled();
      expect(h.commandWrites.length).toBe(1);
      expect(writeAuditEvent).not.toHaveBeenCalled();
      expect(h.ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    } finally {
      spy.mockRestore();
    }
  });
});

// #3021: the command_result message must NOT run under a message-level org
// context. The old `runWithAgentDbAccess('agentWs.commandResult', ...)` wrap
// held one pooled connection idle-in-transaction for the whole message while
// the nested `runOutsideDbContext(() => withSystemDbAccessContext(...))` steps
// inside processCommandResult (terminal CAS, lifecycle recheck, audit write)
// each acquired a SECOND connection — two pool slots per command result, the
// same defect #2765 fixed on the HTTP /commands route. The fix scopes the org
// context to exactly the pieces that need ambient tenant RLS (the per-type
// handler dispatch and the orphaned-result branches), so no org transaction is
// ever open while a fresh system context acquires.
//
// Same caveat as the #1375 suite above: `../db` is mocked wholesale, so this
// pins WRAPPER COMPOSITION at the call sites, not real pool behaviour.
describe('#3021: command_result opens no message-level org context', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('runs the device_commands steps with no enclosing org context and the per-type handler under a short org wrap', async () => {
    // Open first, before the wrapper/DB spies below, so the handshake's own
    // traffic can never land in `observed`.
    const { handlers, ws } = await connectedAgent('agent-3021', { deviceId: 'device-3021', orgId: 'org-3021', partnerId: 'partner-3021' });

    // Track the ACTIVE WRAPPER STACK at the moment of every DB call. An
    // `org:*` frame present during the deviceCommands select/update or the
    // devices lifecycle recheck is the #3021 bug re-introduced: an org
    // transaction held open while other work runs (and, for the CAS, while a
    // nested system context acquires a second pooled connection).
    const stack: string[] = [];
    const orgContexts: Array<Record<string, unknown>> = [];

    vi.mocked(withDbAccessContext).mockImplementation((async (ctx: any, fn: any) => {
      orgContexts.push(ctx);
      stack.push(`org:${ctx.label}`);
      try {
        return await fn();
      } finally {
        stack.pop();
      }
    }) as any);
    vi.mocked(runOutsideDbContext).mockImplementation((async (fn: any) => {
      stack.push('outside');
      try {
        return await fn();
      } finally {
        stack.pop();
      }
    }) as any);
    vi.mocked(withSystemDbAccessContext).mockImplementation((async (fn: any) => {
      stack.push('system');
      try {
        return await fn();
      } finally {
        stack.pop();
      }
    }) as any);

    const observed: Array<{ op: 'select' | 'update'; table: unknown; stack: string[] }> = [];
    const record = (op: 'select' | 'update', table: unknown) => {
      observed.push({ op, table, stack: [...stack] });
    };

    // A `script`-type command with an executionId payload so the dispatch
    // reaches handleScriptResult, whose scriptExecutions update NEEDS ambient
    // tenant RLS — the piece that proves the short handler wrap exists.
    const commandRow = {
      id: 'cmd-3021',
      type: 'script',
      payload: { executionId: '0e1c1e1a-3021-4021-8021-302130213021' },
      deviceId: 'device-3021',
    };
    vi.mocked(db.select).mockImplementation((() => ({
      from: vi.fn((table: unknown) => {
        record('select', table);
        const rows = table === deviceCommands ? [commandRow] : [];
        return {
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        };
      }),
    })) as any);
    vi.mocked(db.update).mockImplementation(((table: unknown) => {
      record('update', table);
      const returning = vi.fn().mockResolvedValue([{ id: 'row-1', scriptId: 'script-1' }]);
      return {
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning }),
          returning,
        }),
      };
    }) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '44444444-4444-4444-8444-444444444444',
        status: 'completed',
        exitCode: 0,
        stdout: 'ok',
      }),
    } as any, ws as any);

    // The deviceCommands lookup keeps its #1375 composition with NO enclosing
    // `org:*` frame (#3021). The terminal CAS runs in the short finalize
    // transaction alongside the per-type persistence (#3530) — ONE org frame,
    // with no system context nested inside it (no second pooled connection).
    const commandOps = observed.filter((o) => o.table === deviceCommands);
    expect(commandOps.map((o) => o.op)).toEqual(['select', 'update']);
    expect(commandOps.find((o) => o.op === 'select')!.stack).toEqual(['outside']);
    expect(commandOps.find((o) => o.op === 'update')!.stack).toEqual(['org:agentWs.commandResult.finalize']);

    // The devices lifecycle recheck likewise runs outside any org context.
    const deviceReads = observed.filter((o) => o.table === devices && o.op === 'select');
    expect(deviceReads.length).toBeGreaterThan(0);
    for (const read of deviceReads) {
      expect(read.stack).toEqual(['outside', 'system']);
    }

    // The per-type handler's tenant-RLS write runs under EXACTLY the same
    // short labelled org wrap as the CAS — present (RLS visibility preserved)
    // and alone on the stack (no system context nested inside it).
    const scriptOps = observed.filter((o) => o.table === scriptExecutions);
    expect(scriptOps.map((o) => o.op)).toEqual(['update']);
    expect(scriptOps[0]!.stack).toEqual(['org:agentWs.commandResult.finalize']);
    expect(applyAutomationActionTerminalMock).toHaveBeenCalledWith(expect.objectContaining({
      source: 'script_execution',
      scriptExecutionId: 'row-1',
      terminalStatus: 'succeeded',
      output: 'ok',
    }));

    // The short wrap carries the authenticated agent's org, and no context
    // anywhere in the message used the removed message-level label.
    const handlerCtx = orgContexts.find((c) => c.label === 'agentWs.commandResult.finalize');
    // #4673 W02 — `currentPartnerId` is asserted here because
    // `runWithAgentOrgDbAccess(label, orgId, partnerId, fn)` takes orgId and
    // partnerId as ADJACENT positional strings across five call sites in
    // processCommandResult. Transposing them typechecks cleanly (both are
    // `string`), so only a value assertion catches it — and reverting the field
    // to `null` otherwise passes this whole file (verified by mutation).
    expect(handlerCtx).toMatchObject({
      scope: 'organization',
      orgId: 'org-3021',
      accessibleOrgIds: ['org-3021'],
      currentPartnerId: 'partner-3021',
      accessiblePartnerIds: [],
    });
    expect(orgContexts.map((c) => c.label)).not.toContain('agentWs.commandResult');

    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('runs the deviceId-less fallback lookup under outside+system so the RLS-guarded devices join cannot silently 0-row', async () => {
    // deviceId deliberately absent: this is the one lookup branch whose
    // composition changed with #3021. Pre-fix it read `devices` through the
    // ambient message-level org context; post-fix it MUST carry its own
    // explicit system context — with no ambient context, a bare-pool read of
    // RLS-guarded `devices` returns 0 rows without error and misroutes a
    // legitimate result to the orphaned path.
    const { handlers, ws } = await connectedAgent('agent-3021c', {
      deviceId: undefined as unknown as string,
      orgId: 'org-3021c',
      partnerId: 'partner-3021c',
    });

    const stack: string[] = [];
    vi.mocked(withDbAccessContext).mockImplementation((async (ctx: any, fn: any) => {
      stack.push(`org:${ctx.label}`);
      try {
        return await fn();
      } finally {
        stack.pop();
      }
    }) as any);
    vi.mocked(runOutsideDbContext).mockImplementation((async (fn: any) => {
      stack.push('outside');
      try {
        return await fn();
      } finally {
        stack.pop();
      }
    }) as any);
    vi.mocked(withSystemDbAccessContext).mockImplementation((async (fn: any) => {
      stack.push('system');
      try {
        return await fn();
      } finally {
        stack.pop();
      }
    }) as any);

    const observed: Array<{ op: 'select' | 'update'; table: unknown; stack: string[] }> = [];
    const record = (op: 'select' | 'update', table: unknown) => {
      observed.push({ op, table, stack: [...stack] });
    };

    const commandRow = {
      id: 'cmd-3021c',
      type: 'script',
      payload: { executionId: '0e1c1e1a-302c-402c-802c-302c302c302c' },
      deviceId: 'device-3021c',
      targetRole: 'agent',
    };
    vi.mocked(db.select).mockImplementation((() => ({
      from: vi.fn((table: unknown) => {
        record('select', table);
        return {
          // Plain where().limit() — the devices lifecycle recheck; empty
          // result fails open.
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          // The fallback lookup joins deviceCommands -> devices and resolves
          // the owned command + deviceId.
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue(
                table === deviceCommands ? [{ command: commandRow, deviceId: 'device-3021c' }] : []
              ),
            }),
          }),
        };
      }),
    })) as any);
    vi.mocked(db.update).mockImplementation(((table: unknown) => {
      record('update', table);
      const returning = vi.fn().mockResolvedValue([{ id: 'row-1', scriptId: 'script-1' }]);
      return {
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning }),
          returning,
        }),
      };
    }) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '55555555-5555-4555-8555-555555555555',
        status: 'completed',
        exitCode: 0,
        stdout: 'ok',
      }),
    } as any, ws as any);

    // The fallback lookup ran under exactly outside+system — dropping either
    // wrapper (or swapping the order, which would exit the context just
    // opened) fails this exact-stack assertion.
    const commandOps = observed.filter((o) => o.table === deviceCommands);
    expect(commandOps.map((o) => o.op)).toEqual(['select', 'update']);
    expect(commandOps.find((o) => o.op === 'select')!.stack).toEqual(['outside', 'system']);

    // And the result was honored as an owned command (terminal CAS +
    // handler dispatch), not misrouted to the orphaned path.
    expect(commandOps.find((o) => o.op === 'update')!.stack).toEqual(['org:agentWs.commandResult.finalize']);
    const scriptOps = observed.filter((o) => o.table === scriptExecutions);
    expect(scriptOps.map((o) => o.op)).toEqual(['update']);
    expect(scriptOps[0]!.stack).toEqual(['org:agentWs.commandResult.finalize']);
  });

  it('wraps a non-UUID orphaned result in the short orphaned org context, not a message-level wrap', async () => {
    const { handlers, ws } = await connectedAgent('agent-3021b', { deviceId: 'device-3021b', orgId: 'org-3021b', partnerId: 'partner-3021b' });

    const orgLabels: string[] = [];
    vi.mocked(withDbAccessContext).mockImplementation((async (ctx: any, fn: any) => {
      orgLabels.push(ctx.label);
      return fn();
    }) as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult() as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: 'mon-monitor-3021-1',
        status: 'completed',
        result: { monitorId: 'monitor-3021', status: 'online', responseMs: 5 },
      }),
    } as any, ws as any);

    expect(orgLabels).toContain('agentWs.commandResult.orphaned');
    expect(orgLabels).not.toContain('agentWs.commandResult');
  });
});

// BREEZE-X: the terminal CAS above fires a Sentry warning when it moves 0 rows,
// but the event carried no evidence of WHY the row was already terminal — the
// REST twin, the stale-command reaper, and the cancellation paths all produce
// the same anonymous warning. The 0-row branch now re-reads the row and tags
// the prior status. The read MUST stay on that branch: the sibling suite above
// pins the exact op sequence ['select','update'] on the happy path, and this
// is the hot agent path under the #1105 pool pressure.
describe('BREEZE-X: WS terminal CAS reports why it moved 0 rows', () => {
  const commandRow = {
    id: 'cmd-breeze-x',
    type: 'run_script',
    payload: {},
    deviceId: 'device-cas',
    status: 'sent',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(runOutsideDbContext).mockImplementation(((fn: any) => fn()) as any);
    vi.mocked(withSystemDbAccessContext).mockImplementation(((fn: any) => fn()) as any);
  });

  /**
   * Drive one command_result frame. `updatedRows` is what the CAS returns
   * (empty = the branch under test); `priorRow` is what a re-read of the row
   * would find. Returns every db.select made against device_commands.
   */
  async function driveResult(updatedRows: unknown[], priorRow?: unknown) {
    const { handlers, ws } = await connectedAgent('agent-cas', {
      deviceId: 'device-cas',
      orgId: 'org-cas',
      partnerId: 'partner-cas',
    });

    const commandSelects: unknown[][] = [];
    vi.mocked(db.select).mockImplementation(((...args: unknown[]) => ({
      from: vi.fn((table: unknown) => {
        const isCommandTable = table === deviceCommands;
        if (isCommandTable) commandSelects.push(args);
        // First device_commands read is the command lookup; a second one can
        // only be the 0-row diagnostic re-read.
        const rows = isCommandTable
          ? commandSelects.length === 1
            ? [commandRow]
            : priorRow === undefined ? [] : [priorRow]
          : [];
        return {
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        };
      }),
    })) as any);

    vi.mocked(db.update).mockImplementation((() => {
      const returning = vi.fn().mockResolvedValue(updatedRows);
      return {
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning }),
          returning,
        }),
      };
    }) as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: '44444444-4444-4444-8444-444444444444',
        status: 'completed',
        exitCode: 0,
        stdout: 'ok',
      }),
    } as any, ws as any);

    return commandSelects;
  }

  it('tags prior_status + cas_label when the CAS moves 0 rows because the reaper timed the command out', async () => {
    const commandSelects = await driveResult([], {
      status: 'failed',
      result: { status: 'timeout', error: 'no response', timedOutBy: 'server' },
    });

    // The diagnostic re-read happened exactly once.
    expect(commandSelects).toHaveLength(2);
    expect(captureMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureMessage).mock.calls[0]![1].eventCode).toBe(
      'db_write_expecting_rows_zero',
    );
    expect(vi.mocked(captureMessage).mock.calls[0]![1].tags).toEqual({
      cas_label: 'device_commands.ws_result_terminal_cas',
      prior_status: 'failed:server-timeout',
    });
  });

  it('distinguishes a cancellation from the reaper on the same 0-row branch', async () => {
    await driveResult([], { status: 'cancelled', result: null });

    expect(vi.mocked(captureMessage).mock.calls[0]![1].tags).toEqual({
      cas_label: 'device_commands.ws_result_terminal_cas',
      prior_status: 'cancelled',
    });
  });

  it('does NOT re-read the row (or capture anything) when the CAS moves a row', async () => {
    const commandSelects = await driveResult([{ id: commandRow.id }]);

    // One select only: the command lookup. A second one would be an
    // unconditional diagnostic read on the hot agent path (#1105).
    expect(commandSelects).toHaveLength(1);
    expect(captureMessage).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Wave 4 / Task 4 — delivery-epoch proof for result-bearing agent frames.
//
// A superseded agent socket stays readable until its close frame lands, and
// its `onMessage` closure keeps the authorization it was created with. Before
// this change nothing distinguished a result submitted on that dying socket
// from one submitted on the live connection, so a stale generation could speak
// for the current one: relay terminal output into somebody else's live shell,
// or finalize/tear down a desktop session it no longer owned. Result-bearing
// frames now require proof that they arrived on the same epoch the command was
// delivered on.
// ---------------------------------------------------------------------------
describe('superseded agent socket cannot submit results (delivery epoch)', () => {
  const preValidatedAgent = { deviceId: 'device-sup', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-sup', partnerId: 'partner-sup' };
  const SESSION_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

  beforeEach(() => {
    vi.resetAllMocks();
  });

  /** Open socket A, then socket B for the SAME agent so B supersedes A. */
  async function openSupersededPair(agentId: string) {
    const handlersA = createAgentWsHandlers(agentId, preValidatedAgent);
    const wsA = wsMock();
    await connectAgentSocket(handlersA, wsA);

    const handlersB = createAgentWsHandlers(agentId, preValidatedAgent);
    const wsB = wsMock();
    await connectAgentSocket(handlersB, wsB);

    // The one-socket-per-agent invariant closed A, but a real socket keeps
    // delivering already-buffered frames until that close lands.
    expect(wsA.close).toHaveBeenCalledWith(4002, 'Superseded by newer connection');
    return { handlersA, wsA, handlersB, wsB };
  }

  it('drops a terminal_output frame submitted on the superseded socket', async () => {
    const { handlersA, wsA } = await openSupersededPair('agent-sup-output');

    // The session is legitimately owned by THIS agent, so every check that
    // existed before the epoch proof passes: schema, agent ownership, decode.
    // Only the epoch tells the two sockets apart.
    vi.mocked(getActiveTerminalSession).mockReturnValue({
      agentId: 'agent-sup-output',
      userId: 'user-1',
      deviceId: 'device-sup',
      startedAt: new Date(),
      lastPongAt: Date.now(),
      userWs: wsMock() as any,
    } as any);

    await handlersA.onMessage({
      data: JSON.stringify({
        type: 'terminal_output',
        sessionId: SESSION_ID,
        data: 'stolen-shell-output',
      }),
    } as any, wsA as any);

    expect(vi.mocked(handleTerminalOutput)).not.toHaveBeenCalled();
  });

  it('drops desk-* results submitted on the superseded socket: no DB write, no revocation, no ack', async () => {
    const { handlersA, wsA } = await openSupersededPair('agent-sup-desk');

    const sessionSetSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: SESSION_ID }]),
      }),
    });
    vi.mocked(db.update).mockReturnValue({ set: sessionSetSpy } as any);

    // A desk-stop confirmation — the frame that finalizes a desktop.
    await handlersA.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: `desk-stop-${SESSION_ID}`,
        status: 'completed',
        result: { stopped: true },
      }),
    } as any, wsA as any);

    // ...and a peer-disconnect, which on the live socket ends the session row
    // and kills the viewer token. Both must be inert here.
    await handlersA.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: `desk-disconnect-${SESSION_ID}`,
        status: 'completed',
        result: { sessionId: SESSION_ID, event: 'peer_disconnected' },
      }),
    } as any, wsA as any);

    expect(db.update).not.toHaveBeenCalled();
    expect(sessionSetSpy).not.toHaveBeenCalled();
    expect(revokeViewerSession).not.toHaveBeenCalled();
    // No ack either: the superseded socket gets no acknowledgement it can
    // treat as "the server accepted my stop".
    expect(wsA.send).not.toHaveBeenCalled();
  });

  // The generic UUID `command_result` path is where a desktop finalization stop
  // result actually lands — its command id IS the finalization UUID, so it never
  // matches the `desk-` fast path. That makes this the path carrying real
  // authority to finalize a session, and it must demand the same epoch proof.
  it('drops a desktop finalization stop result submitted on the superseded socket', async () => {
    const FINALIZATION_ID = '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a';
    const { handlersA, wsA } = await openSupersededPair('agent-sup-finalize');

    // Rigged so that, had the frame been processed, the compare-and-set would
    // have found a live `desktop_stream_stop` row and terminally transitioned it.
    vi.mocked(db.select).mockReturnValue(selectOwnedCommandResult([
      { id: FINALIZATION_ID, type: 'desktop_stream_stop', payload: {}, deviceId: 'device-sup' },
    ]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: FINALIZATION_ID }]) as any);

    await handlersA.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: FINALIZATION_ID,
        status: 'completed',
        exitCode: 0,
        result: { sessionId: SESSION_ID, finalizationId: FINALIZATION_ID, stopped: true },
      }),
    } as any, wsA as any);

    // The handler returns before it even looks the command up: no device_commands
    // read, no terminal transition, no downstream dispatch, no audit, no ack.
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(writeAuditEvent).not.toHaveBeenCalled();
    expect(wsA.send).not.toHaveBeenCalled();
  });

  it('still processes a desktop finalization stop result on the live socket (control)', async () => {
    const FINALIZATION_ID = '6b6b6b6b-6b6b-4b6b-8b6b-6b6b6b6b6b6b';
    const { wsA, handlersB, wsB } = await openSupersededPair('agent-sup-finalize-live');

    vi.mocked(db.select).mockReturnValueOnce(selectOwnedCommandResult([
      { id: FINALIZATION_ID, type: 'desktop_stream_stop', payload: {}, deviceId: 'device-sup' },
    ]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult([{ id: FINALIZATION_ID }]) as any);

    await handlersB.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: FINALIZATION_ID,
        status: 'completed',
        exitCode: 0,
        result: { sessionId: SESSION_ID, finalizationId: FINALIZATION_ID, stopped: true },
      }),
    } as any, wsB as any);

    expect(db.update).toHaveBeenCalledTimes(1);
    expect(writeAuditEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(writeAuditEvent).mock.calls[0]![1]).toMatchObject({
      action: 'agent.command.result.submit',
      resourceId: FINALIZATION_ID,
      details: expect.objectContaining({ commandType: 'desktop_stream_stop' }),
    });
    expect(wsB.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    expect(wsA.send).not.toHaveBeenCalled();
  });

  it('still processes the SAME frames on the live socket after the supersede (control)', async () => {
    const { wsA, handlersB, wsB } = await openSupersededPair('agent-sup-live');

    vi.mocked(getActiveTerminalSession).mockReturnValue({
      agentId: 'agent-sup-live',
      userId: 'user-1',
      deviceId: 'device-sup',
      startedAt: new Date(),
      lastPongAt: Date.now(),
      userWs: wsMock() as any,
    } as any);

    await handlersB.onMessage({
      data: JSON.stringify({
        type: 'terminal_output',
        sessionId: SESSION_ID,
        data: 'legitimate-output',
      }),
    } as any, wsB as any);

    expect(vi.mocked(handleTerminalOutput)).toHaveBeenCalledWith(SESSION_ID, 'legitimate-output');

    const sessionSetSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        // `commitDesktopTerminalIntent` normalizes this RETURNING
        // row via `toTerminalSessionRow`, which throws without a
        // `terminalGeneration` — the row needs the full contract shape for the
        // peer-disconnected handler to reach `result.ok` and revoke the token.
        returning: vi.fn().mockResolvedValue([{
          id: SESSION_ID,
          type: 'desktop',
          deviceId: 'device-sup',
          status: 'disconnected',
          terminalGeneration: 1n,
          terminationPhase: 'confirmed',
        }]),
      }),
    });
    vi.mocked(db.update).mockReturnValue({ set: sessionSetSpy } as any);

    await handlersB.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: `desk-disconnect-${SESSION_ID}`,
        status: 'completed',
        result: { sessionId: SESSION_ID, event: 'peer_disconnected' },
      }),
    } as any, wsB as any);

    expect(sessionSetSpy).toHaveBeenCalledTimes(1);
    expect(revokeViewerSession).toHaveBeenCalledWith(SESSION_ID);
    expect(wsB.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    // The guard is a scalpel, not a blanket: the superseded socket stayed silent
    // through all of the above.
    expect(wsA.send).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Wave 4 / Task 4 — late `terminal_start` failures resolve to the EXACT
// connection generation that issued the start.
//
// These drive the real terminalWs session map (see the partial './terminalWs'
// mock at the top of this file) because the whole point is that "which
// generation owns this session id" is a fact only that map holds.
// ---------------------------------------------------------------------------
describe('late terminal_start failure binds to the exact terminal generation', () => {
  const TERM_ORG_ID = 'org-term-epoch';
  const TERM_PARTNER_ID = 'partner-term-epoch';
  const TERM_DEVICE_ID = 'device-term-epoch';
  let terminalUserCounter = 0;

  beforeEach(() => {
    vi.resetAllMocks();
    __resetTerminalWsForTest();
    __resetCrossTenantDropsForTest();
    // Route these two back to the real implementations: the assertions below
    // are about terminalWs's live registry, not about call arguments.
    vi.mocked(getActiveTerminalSession).mockImplementation(terminalWsReal.getActiveTerminalSession);
    vi.mocked(handleTerminalOutput).mockImplementation(terminalWsReal.handleTerminalOutput);
    // The terminal upgrade is Redis-rate-limited and fails CLOSED, so the
    // reset above (which drops the factory's mockResolvedValue) has to be
    // undone or every onOpen dies at the limiter.
    vi.mocked(rateLimiter).mockResolvedValue({
      allowed: true,
      remaining: 9,
      resetAt: new Date(Date.now() + 60_000),
    });
  });

  function captureTerminalHandlers(sessionId: string) {
    let factory: any;
    const upgradeWebSocket = vi.fn((f: any) => {
      factory = f;
      return () => {};
    });
    // A fresh lease manager per connection, exactly as the terminal suites do.
    // Generations stay globally monotonic, so a replaced generation can never
    // reuse a prior identity.
    createTerminalWsRoutes(upgradeWebSocket, { sharedLeases: __createTerminalSharedLeasesForTest() });
    return factory({
      req: {
        param: (key: string) => (key === 'id' ? sessionId : undefined),
        query: (key: string) => (key === 'ticket' ? 'ticket-term-epoch' : undefined),
        header: () => undefined,
      },
    });
  }

  /** Connect an agent socket the terminal route can dispatch commands onto. */
  async function openAgentSocket(agentId: string, deviceId: string) {
    const handlers = createAgentWsHandlers(agentId, { agentId: agentId, siteId: 'site-test', installIncarnation: 1, deviceId, orgId: TERM_ORG_ID, partnerId: TERM_PARTNER_ID });
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    return { handlers, ws };
  }

  /**
   * Drive a real terminal onOpen to completion and hand back the exact
   * `terminal_start` command id the agent received for THIS generation.
   */
  async function openTerminalGeneration(
    sessionId: string,
    agentId: string,
    agentWs: ReturnType<typeof wsMock>,
  ) {
    const userId = `user-term-${++terminalUserCounter}`;
    vi.mocked(consumeWsTicket).mockResolvedValue({
      ok: true as const,
      sessionId,
      sessionType: 'terminal' as const,
      userId,
      expiresAt: Date.now() + 60_000,
    } as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectAgentDevice([{ id: userId, status: 'active' }]) as any)
      .mockReturnValueOnce(selectWithInnerJoin([{
        session: { id: sessionId, type: 'terminal', userId, status: 'pending', deviceId: TERM_DEVICE_ID },
        device: {
          id: TERM_DEVICE_ID,
          agentId,
          hostname: 'term-host',
          osType: 'linux',
          status: 'online',
          orgId: TERM_ORG_ID,
        },
      }]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult() as any);

    agentWs.send.mockClear();
    const userWs = wsMock();
    const handlers = captureTerminalHandlers(sessionId);
    await handlers.onOpen({}, userWs as any);

    const startFrame = agentWs.send.mock.calls
      .map((call) => JSON.parse(call[0] as string))
      .find((frame) => frame?.type === 'terminal_start');
    expect(startFrame).toBeDefined();
    return { userWs, handlers, startCommandId: startFrame.id as string };
  }

  function failedStartResult(commandId: string, error = 'pty spawn failed') {
    return {
      data: JSON.stringify({ type: 'command_result', commandId, status: 'failed', error }),
    } as any;
  }

  const suspendAudits = () =>
    vi.mocked(createAuditLogAsync).mock.calls.filter(
      (call) => (call[0] as { action?: string } | undefined)?.action === 'agent.token.suspended',
    );

  it('does not tear down the current owner when a superseded generation reports a late start failure', async () => {
    const sessionId = '10000000-0000-4000-8000-000000000001';
    const agent = await openAgentSocket('agent-term-stale', TERM_DEVICE_ID);

    const gen1 = await openTerminalGeneration(sessionId, 'agent-term-stale', agent.ws);
    // The user's socket drops while the start is still in flight on the agent.
    await gen1.handlers.onClose({}, gen1.userWs as any);
    const gen2 = await openTerminalGeneration(sessionId, 'agent-term-stale', agent.ws);

    // Distinct generations, therefore distinct start command ids — that is the
    // entire mechanism under test.
    expect(gen2.startCommandId).not.toBe(gen1.startCommandId);
    expect(getActiveTerminalSession(sessionId)?.startCommandId).toBe(gen2.startCommandId);

    gen2.userWs.send.mockClear();
    gen2.userWs.close.mockClear();
    agent.ws.send.mockClear();

    // Generation 1's failure finally arrives, on a live agent socket.
    await agent.handlers.onMessage(failedStartResult(gen1.startCommandId), agent.ws as any);

    // Generation 2 is untouched: socket open, no error frame, no terminal_stop.
    expect(gen2.userWs.close).not.toHaveBeenCalled();
    expect(gen2.userWs.send).not.toHaveBeenCalledWith(
      expect.stringContaining('TERMINAL_START_FAILED'),
    );
    expect(agent.ws.send).not.toHaveBeenCalledWith(expect.stringContaining('terminal_stop'));

    // Its output callback is still registered, and still points at generation 2.
    handleTerminalOutput(sessionId, 'generation 2 is alive');
    expect(gen2.userWs.send).toHaveBeenCalledWith(
      expect.stringContaining('generation 2 is alive'),
    );
    expect(gen1.userWs.send).not.toHaveBeenCalledWith(
      expect.stringContaining('generation 2 is alive'),
    );

    // The session entry is still generation 2's, not a stale reinstall.
    expect(getActiveTerminalSession(sessionId)?.startCommandId).toBe(gen2.startCommandId);

    // Benign outcome: logged, never counted as a cross-tenant probe.
    expect(suspendAudits()).toHaveLength(0);
  });

  it('delivers the failure to the generation that actually issued the start (positive control)', async () => {
    const sessionId = '10000000-0000-4000-8000-000000000002';
    const agent = await openAgentSocket('agent-term-exact', TERM_DEVICE_ID);

    const gen = await openTerminalGeneration(sessionId, 'agent-term-exact', agent.ws);
    gen.userWs.send.mockClear();
    agent.ws.send.mockClear();

    await agent.handlers.onMessage(
      failedStartResult(gen.startCommandId, 'no pty available'),
      agent.ws as any,
    );

    expect(gen.userWs.send).toHaveBeenCalledWith(expect.stringContaining('TERMINAL_START_FAILED'));
    expect(gen.userWs.send).toHaveBeenCalledWith(expect.stringContaining('no pty available'));
    expect(gen.userWs.close).toHaveBeenCalledWith(4003, 'Terminal start failed');
    // The PTY is stopped on the agent and the session entry is gone.
    expect(agent.ws.send).toHaveBeenCalledWith(expect.stringContaining('terminal_stop'));
    expect(getActiveTerminalSession(sessionId)).toBeUndefined();
    // A legitimate delivery is never a probe.
    expect(suspendAudits()).toHaveLength(0);
  });

  it('does not auto-suspend a healthy agent after a burst of unknown-command start failures (rolling deploy)', async () => {
    const sessionId = '10000000-0000-4000-8000-000000000003';
    const agent = await openAgentSocket('agent-term-rollout', TERM_DEVICE_ID);

    // The generation that issued these starts is gone — the shape of a rolling
    // deploy where the API instance that dispatched them has been replaced.
    const gen = await openTerminalGeneration(sessionId, 'agent-term-rollout', agent.ws);
    await gen.handlers.onClose({}, gen.userWs as any);

    // Well past SUSPEND_THRESHOLD (5).
    for (let i = 0; i < 8; i += 1) {
      await agent.handlers.onMessage(failedStartResult(gen.startCommandId), agent.ws as any);
    }
    await new Promise((r) => setImmediate(r));

    expect(suspendAudits()).toHaveLength(0);
    // The socket is still the live one — nothing evicted it.
    expect(isAgentConnected('agent-term-rollout')).toBe(true);
  });

  // #8318 §6.4 (review of wave 1b-1): a superseded install's socket whose
  // suspension write finds the row in another install's hands suspends
  // nothing, so no `agent.token.suspended` row is attributed to the device;
  // the probe is still recorded, as `agent.cross_tenant_probe.stale_caller`
  // (wave 1b-2).
  it('writes no suspension audit when the suspending write finds the row in another install\'s hands', async () => {
    const sessionId = '10000000-0000-4000-8000-000000000005';
    const owner = await openAgentSocket('agent-term-owner-2', TERM_DEVICE_ID);
    const foreign = await openAgentSocket('agent-term-superseded', 'device-term-superseded');

    const gen = await openTerminalGeneration(sessionId, 'agent-term-owner-2', owner.ws);
    // The suspension write matches 0 rows, and the one re-read shows another agent_id.
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }) }),
    } as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([{ agentId: 'agent-after-reattach' }]) as any);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    for (let i = 0; i < 5; i += 1) {
      await foreign.handlers.onMessage(failedStartResult(gen.startCommandId), foreign.ws as any);
    }
    await new Promise((r) => setImmediate(r));

    expect(suspendAudits()).toHaveLength(0);
    expect(warnSpy.mock.calls.some((call) =>
      typeof call[0] === 'string' && call[0].includes('cross-tenant probe from a superseded install'))).toBe(true);
    warnSpy.mockRestore();

    // The probe itself is a durable, denied audit row of its own kind.
    const probeAudits = vi.mocked(createAuditLogAsync).mock.calls.filter(
      (call) => (call[0] as { action?: string } | undefined)?.action === 'agent.cross_tenant_probe.stale_caller',
    );
    expect(probeAudits).toHaveLength(1);
    expect(probeAudits[0]![0]).toMatchObject({
      action: 'agent.cross_tenant_probe.stale_caller',
      result: 'denied',
      resourceType: 'device',
      resourceId: 'device-term-superseded',
      details: expect.objectContaining({
        reason: 'cross-tenant-probe',
        kind: 'term_failed',
        agentId: 'agent-term-superseded',
        suspended: false,
      }),
    });
  });

  it('a suspension that did happen writes no stale-caller probe row', async () => {
    const sessionId = '10000000-0000-4000-8000-000000000006';
    const owner = await openAgentSocket('agent-term-owner-3', TERM_DEVICE_ID);
    const foreign = await openAgentSocket('agent-term-foreign-3', 'device-term-foreign-3');
    const gen = await openTerminalGeneration(sessionId, 'agent-term-owner-3', owner.ws);
    for (let i = 0; i < 5; i += 1) {
      await foreign.handlers.onMessage(failedStartResult(gen.startCommandId), foreign.ws as any);
    }
    await new Promise((r) => setImmediate(r));
    expect(suspendAudits()).toHaveLength(1);
    expect(vi.mocked(createAuditLogAsync).mock.calls.some(
      (call) => (call[0] as { action?: string } | undefined)?.action === 'agent.cross_tenant_probe.stale_caller',
    )).toBe(false);
  });

  it('counts a LIVE start failure claimed by a different agent as a cross-tenant probe', async () => {
    const sessionId = '10000000-0000-4000-8000-000000000004';
    const owner = await openAgentSocket('agent-term-owner', TERM_DEVICE_ID);
    const foreign = await openAgentSocket('agent-term-foreign', 'device-term-foreign');

    const gen = await openTerminalGeneration(sessionId, 'agent-term-owner', owner.ws);
    gen.userWs.close.mockClear();
    gen.userWs.send.mockClear();

    // The foreign agent claims the owner's in-flight start failed.
    for (let i = 0; i < 5; i += 1) {
      await foreign.handlers.onMessage(failedStartResult(gen.startCommandId), foreign.ws as any);
    }
    await new Promise((r) => setImmediate(r));

    // The victim's session is untouched...
    expect(gen.userWs.close).not.toHaveBeenCalled();
    expect(getActiveTerminalSession(sessionId)?.startCommandId).toBe(gen.startCommandId);

    // ...and the claim is treated as hostile, unlike the unknown-command case.
    const audits = suspendAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]![0]).toMatchObject({
      resourceId: 'device-term-foreign',
      details: expect.objectContaining({ kind: 'term_failed', reason: 'cross-tenant-probe' }),
    });
  });
});

describe('retired software-install WS results', () => {
  it.each(['', '-2'])('ignores IDs without a persisted command row (suffix %s)', async (suffix) => {
    vi.mocked(applySoftwareInstallResult).mockClear();
    const deviceId = '33333333-3333-4333-8333-333333333333';
    await processOrphanedCommandResult('agent-sw', deviceId, {
      type: 'command_result',
      commandId: `sw-install-11111111-1111-4111-8111-111111111111-${deviceId}${suffix}`,
      status: 'completed',
      exitCode: 0,
      stdout: 'installed',
    });
    expect(applySoftwareInstallResult).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Revocation-lease renewal over the agent command socket
// ---------------------------------------------------------------------------

describe('agent websocket revocation_lease_renew', () => {
  const SESSION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

  beforeEach(() => {
    vi.resetAllMocks();
    renewRevocationLeaseMock.mockResolvedValue({
      status: 'renewed', expiresAt: 111, expiresInMs: 60_000, hardDeadline: 222, hardDeadlineInMs: 3_600_000,
      renewEverySec: 25, graceSec: 90,
    });
  });

  async function sendRenew(body: Record<string, unknown>) {
    const handlers = createAgentWsHandlers('agent-123', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    vi.mocked(ws.send).mockClear();
    await handlers.onMessage({ data: JSON.stringify(body) } as any, ws as any);
    return ws;
  }

  it('binds the renew to the socket-authenticated device and answers revocation_lease', async () => {
    const ws = await sendRenew({ type: 'revocation_lease_renew', sessionId: SESSION_ID });

    expect(renewRevocationLeaseMock).toHaveBeenCalledWith(SESSION_ID, {
      expectDeviceId: 'device-123',
    });
    expect(JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string)).toEqual({
      type: 'revocation_lease',
      sessionId: SESSION_ID,
      expiresAt: 111,
      hardDeadline: 222,
      // #11840: the agent measures these from receipt, so its clock skew
      // cannot shorten or stretch the lease.
      expiresInMs: 60_000,
      hardDeadlineInMs: 3_600_000,
      renewEverySec: 25,
      graceSec: 90,
    });
  });

  it('answers revocation_lease_revoked with the reason', async () => {
    renewRevocationLeaseMock.mockResolvedValue({ status: 'revoked', reason: 'membership_removed' });
    const ws = await sendRenew({ type: 'revocation_lease_renew', sessionId: SESSION_ID });

    expect(JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string)).toEqual({
      type: 'revocation_lease_revoked',
      sessionId: SESSION_ID,
      reason: 'membership_removed',
    });
  });

  it('reports a session belonging to another device as revoked, leaking nothing about it', async () => {
    renewRevocationLeaseMock.mockResolvedValue({ status: 'forbidden' });
    const ws = await sendRenew({ type: 'revocation_lease_renew', sessionId: SESSION_ID });

    expect(JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string)).toEqual({
      type: 'revocation_lease_revoked',
      sessionId: SESSION_ID,
      reason: 'not_authorized',
    });
  });

  it('answers revocation_lease_unavailable on an infrastructure failure so the agent rides its grace', async () => {
    renewRevocationLeaseMock.mockResolvedValue({ status: 'unavailable' });
    const ws = await sendRenew({ type: 'revocation_lease_renew', sessionId: SESSION_ID });

    expect(JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string)).toEqual({
      type: 'revocation_lease_unavailable',
      sessionId: SESSION_ID,
    });
  });

  it('drops a malformed renew without touching the lease service', async () => {
    const ws = await sendRenew({ type: 'revocation_lease_renew', sessionId: 'not-a-uuid' });

    expect(renewRevocationLeaseMock).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
  });

  // The renewal answer is also how an agent resyncs its durable
  // desktop start fence, so it echoes the session's current start generation
  // and termination phase — as canonical decimal strings, never JSON numbers,
  // because the generation is a bigint.
  it('echoes the start generation and termination phase on a renewed answer', async () => {
    renewRevocationLeaseMock.mockResolvedValue({
      status: 'renewed',
      expiresAt: 111,
      hardDeadline: 222,
      renewEverySec: 25,
      graceSec: 90,
      startGeneration: '9007199254740993',
      terminationPhase: 'none',
    });
    const ws = await sendRenew({ type: 'revocation_lease_renew', sessionId: SESSION_ID });

    expect(JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string)).toEqual({
      type: 'revocation_lease',
      sessionId: SESSION_ID,
      expiresAt: 111,
      hardDeadline: 222,
      renewEverySec: 25,
      graceSec: 90,
      startGeneration: '9007199254740993',
      terminationPhase: 'none',
    });
  });

  it('echoes the terminal generation on a revoked answer', async () => {
    renewRevocationLeaseMock.mockResolvedValue({
      status: 'revoked',
      reason: 'membership_removed',
      terminalGeneration: '12',
    });
    const ws = await sendRenew({ type: 'revocation_lease_renew', sessionId: SESSION_ID });

    expect(JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string)).toEqual({
      type: 'revocation_lease_revoked',
      sessionId: SESSION_ID,
      reason: 'membership_removed',
      terminalGeneration: '12',
    });
  });

  it('omits the terminal generation when the service could not determine one', async () => {
    renewRevocationLeaseMock.mockResolvedValue({ status: 'forbidden' });
    const ws = await sendRenew({ type: 'revocation_lease_renew', sessionId: SESSION_ID });

    const answer = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string);
    expect(answer.type).toBe('revocation_lease_revoked');
    // Non-disclosure: another device's session metadata never leaves here.
    expect(answer).not.toHaveProperty('terminalGeneration');
  });

  // The agent correlates its fence resync with a nonce so a stalled answer to
  // an earlier renewal cannot certify a later one. Every answer type echoes it.
  it('echoes the sync nonce on every answer type', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ status: 'renewed', expiresAt: 1, hardDeadline: 2, renewEverySec: 25, graceSec: 90 }, 'revocation_lease'],
      [{ status: 'revoked', reason: 'membership_removed' }, 'revocation_lease_revoked'],
      [{ status: 'unavailable' }, 'revocation_lease_unavailable'],
    ];
    for (const [result, type] of cases) {
      renewRevocationLeaseMock.mockResolvedValue(result);
      const ws = await sendRenew({
        type: 'revocation_lease_renew',
        sessionId: SESSION_ID,
        syncNonce: 'nonce-1',
      });
      const answer = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string);
      expect(answer.type).toBe(type);
      expect(answer.syncNonce).toBe('nonce-1');
    }
  });

  // #11840: the agent measures a renewed lease from when it ASKED, using the
  // anchor it sent. Only the renewed answer carries deadlines, so only it
  // needs the echo.
  it('echoes the renew anchor verbatim on a renewed answer', async () => {
    const ws = await sendRenew({
      type: 'revocation_lease_renew',
      sessionId: SESSION_ID,
      renewAnchor: 123_456,
    });
    const answer = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string);
    expect(answer.type).toBe('revocation_lease');
    expect(answer.renewAnchor).toBe(123_456);
  });

  it('sends no renew anchor to an agent that sent none (older agent)', async () => {
    const ws = await sendRenew({ type: 'revocation_lease_renew', sessionId: SESSION_ID });
    const answer = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string);
    expect(answer).not.toHaveProperty('renewAnchor');
  });

  // A bad anchor must not cost the agent its renewal (it would then ride the
  // grace window to a stop): it is dropped, and the agent measures from
  // receipt instead.
  it.each([[-1], [1.5], ['123'], [Number.MAX_SAFE_INTEGER + 2]])(
    'still renews, without an echo, when the renew anchor is %s',
    async (renewAnchor) => {
      const ws = await sendRenew({ type: 'revocation_lease_renew', sessionId: SESSION_ID, renewAnchor });
      expect(renewRevocationLeaseMock).toHaveBeenCalled();
      const answer = JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string);
      expect(answer.type).toBe('revocation_lease');
      expect(answer).not.toHaveProperty('renewAnchor');
    },
  );

  it('drops a renew whose sync nonce is not a short opaque string', async () => {
    const ws = await sendRenew({
      type: 'revocation_lease_renew',
      sessionId: SESSION_ID,
      syncNonce: 'x'.repeat(200),
    });
    expect(renewRevocationLeaseMock).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
  });
});


describe('orphaned SNMP poll outcomes (#6021)', () => {
  const snmpDeviceId = '11111111-1111-4111-8111-111111111111';
  const deviceId = '22222222-2222-4222-8222-222222222222';
  const orgId = '33333333-3333-4333-8333-333333333333';

  beforeEach(() => vi.clearAllMocks());

  async function dispatch(commandId: string) {
    await connectedAgent('agent-snmp-errors', { deviceId, orgId, partnerId: 'partner-123' });
    expect(sendCommandToAgent('agent-snmp-errors', {
      id: commandId, type: 'snmp_poll', payload: { deviceId: snmpDeviceId },
    })).toBe(true);
    const set = vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ orgId }]) })) }));
    vi.mocked(db.update).mockClear().mockReturnValue({ set } as any);
    return set;
  }

  it('persists a failure without payload using the dispatched target and consumes it once', async () => {
    const commandId = 'snmp-error-test';
    const set = await dispatch(commandId);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = { type: 'command_result' as const, commandId, status: 'failed' as const, error: 'walk timeout' };
    await processOrphanedCommandResult('agent-snmp-errors', deviceId, result);
    expect(set).toHaveBeenCalledWith({ lastError: 'walk timeout', lastErrorAt: expect.any(Date), lastStatus: 'warning', pendingPollId: null });
    expect(warning).toHaveBeenCalledWith('[AgentWs] SNMP poll failed', { deviceId, orgId, snmpDeviceId, error: 'walk timeout' });
    await processOrphanedCommandResult('agent-snmp-errors', deviceId, result);
    expect(set).toHaveBeenCalledTimes(1);
    warning.mockRestore();
  });

  it.each([true, false])('clears the error on a successful poll (Redis: %s)', async (redisAvailable) => {
    const commandId = `snmp-recovery-test-${redisAvailable}`;
    const set = await dispatch(commandId);
    vi.mocked(isRedisAvailable).mockReturnValue(redisAvailable);
    await processOrphanedCommandResult('agent-snmp-errors', deviceId, {
      type: 'command_result', commandId, status: 'completed', result: {
        deviceId: snmpDeviceId, metrics: [{ oid: '1.3.6.1.2.1.1.3.0', name: 'uptime', value: 42 }],
      },
    });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ lastError: null, lastErrorAt: null }));
  });

  it('clears the previous error for a successful empty poll', async () => {
    const commandId = 'snmp-empty-recovery-test';
    const set = await dispatch(commandId);
    await processOrphanedCommandResult('agent-snmp-errors', deviceId, {
      type: 'command_result', commandId, status: 'completed',
      result: { deviceId: snmpDeviceId, metrics: [] },
    });
    expect(set).toHaveBeenCalledWith({ lastError: null, lastErrorAt: null });
    expect(enqueueSnmpPollResults).not.toHaveBeenCalled();
  });

  async function dispatchCapturingWhere(commandId: string) {
    await dispatch(commandId);
    const where = vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ orgId }]) }));
    const set = vi.fn(() => ({ where }));
    vi.mocked(db.update).mockClear().mockReturnValue({ set } as any);
    return { set, where };
  }
  const pendingPollWhere = (commandId: string) =>
    and(eq('snmpDevices.id' as never, snmpDeviceId), eq('snmpDevices.pendingPollId' as never, commandId));

  it('matches a failure on the poll pending for the device, and clears it', async () => {
    const commandId = 'snmp-pending-failure-test';
    const { set, where } = await dispatchCapturingWhere(commandId);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await processOrphanedCommandResult('agent-snmp-errors', deviceId, {
      type: 'command_result', commandId, status: 'failed', error: 'walk timeout',
    });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ pendingPollId: null }));
    expect(where).toHaveBeenCalledWith(pendingPollWhere(commandId));
  });

  it.each([true, false])('matches a success status write on the poll pending for the device (Redis: %s)', async (redisAvailable) => {
    const commandId = `snmp-pending-success-test-${redisAvailable}`;
    const { where } = await dispatchCapturingWhere(commandId);
    vi.mocked(isRedisAvailable).mockReturnValue(redisAvailable);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await processOrphanedCommandResult('agent-snmp-errors', deviceId, {
      type: 'command_result', commandId, status: 'completed', result: {
        deviceId: snmpDeviceId, metrics: [{ oid: '1.3.6.1.2.1.1.3.0', name: 'uptime', value: 42 }],
      },
    });
    expect(where).toHaveBeenCalledTimes(1);
    expect(where).toHaveBeenCalledWith(pendingPollWhere(commandId));
  });

  it('rejects failure from another agent and a mismatched target', async () => {
    const commandId = 'snmp-forged-error-test';
    const set = await dispatch(commandId);
    await processOrphanedCommandResult('other-agent', deviceId, {
      type: 'command_result', commandId, status: 'failed', error: 'forged',
    });
    expect(set).not.toHaveBeenCalled();
    await processOrphanedCommandResult('agent-snmp-errors', deviceId, {
      type: 'command_result', commandId, status: 'failed', error: 'forged', result: { deviceId },
    });
    expect(set).not.toHaveBeenCalled();
  });
});

// #4135: the dispatch record that authorizes an orphaned result lives in
// Redis, so a result that reaches a replica other than the one that sent the
// command (the agent reconnected elsewhere) is still honored.
describe('orphaned result expectations are shared across replicas (#4135)', () => {
  const agentId = 'agent-replica-hop';
  const snmpDeviceId = '44444444-4444-4444-8444-444444444444';
  const deviceId = '55555555-5555-4555-8555-555555555555';
  const orgId = '66666666-6666-4666-8666-666666666666';

  /** One Redis that several replicas would share: a TTL-aware key/value map. */
  function sharedRedis(entries: Map<string, { value: string; expiresAt: number }> = new Map()) {
    const live = (key: string): string | null => {
      const entry = entries.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= Date.now()) {
        entries.delete(key);
        return null;
      }
      return entry.value;
    };
    return {
      entries,
      status: 'ready',
      get: vi.fn(async (key: string) => live(key)),
      set: vi.fn(async (key: string, value: string, _px: 'PX', ttlMs: number) => {
        entries.set(key, { value, expiresAt: Date.now() + ttlMs });
        return 'OK';
      }),
      getdel: vi.fn(async (key: string) => {
        const value = live(key);
        entries.delete(key);
        return value;
      }),
    };
  }

  async function dispatchSnmpPoll(commandId: string, redis: ReturnType<typeof sharedRedis>) {
    await connectedAgent(agentId, { deviceId, orgId, partnerId: 'partner-123' });
    vi.mocked(getRedis).mockReturnValue(redis as never);
    expect(sendCommandToAgent(agentId, {
      id: commandId, type: 'snmp_poll', payload: { deviceId: snmpDeviceId },
    })).toBe(true);
    await vi.waitFor(() => expect(redis.set).toHaveBeenCalledTimes(1));
  }

  function failedPoll(commandId: string) {
    return { type: 'command_result' as const, commandId, status: 'failed' as const, error: 'walk timeout' };
  }

  function captureSnmpWrites() {
    const set = vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ orgId }]) })) }));
    vi.mocked(db.update).mockClear().mockReturnValue({ set } as any);
    return set;
  }

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    vi.mocked(getRedis).mockReturnValue(null);
    vi.mocked(isRedisAvailable).mockReturnValue(false);
  });

  it('records the dispatch in Redis with the 30-minute expectation TTL', async () => {
    const redis = sharedRedis();
    await dispatchSnmpPoll('snmp-replica-record', redis);

    const [key, value, mode, ttlMs] = redis.set.mock.calls[0]!;
    expect(key).toBe(orphanedResultExpectationKey(agentId, 'snmp-replica-record'));
    expect(mode).toBe('PX');
    expect(ttlMs).toBeGreaterThan(29 * 60 * 1000);
    expect(ttlMs).toBeLessThanOrEqual(30 * 60 * 1000);
    const opened = openServerSealedGrant('orphaned-result-expectation', key, value);
    expect(opened.ok && opened.claims).toMatchObject({ agentId, kind: 'snmp', targetId: snmpDeviceId });
  });

  it('honors a result whose dispatch record exists only in Redis, exactly once', async () => {
    const dispatcher = sharedRedis();
    await dispatchSnmpPoll('snmp-replica-consume', dispatcher);
    // The replica that receives the result sees the same Redis contents.
    const receiver = sharedRedis(new Map(dispatcher.entries));
    vi.mocked(getRedis).mockReturnValue(receiver as never);
    const set = captureSnmpWrites();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await processOrphanedCommandResult(agentId, deviceId, failedPoll('snmp-replica-consume'));
      expect(set).toHaveBeenCalledWith({ lastError: 'walk timeout', lastErrorAt: expect.any(Date), lastStatus: 'warning', pendingPollId: null });
      expect(receiver.getdel).toHaveBeenCalledWith(dispatchedKey(dispatcher));
      expect(receiver.entries.size).toBe(0);

      await processOrphanedCommandResult(agentId, deviceId, failedPoll('snmp-replica-consume'));
      expect(set).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
    }
  });

  it('accepts a command id as long as a vault auto-sync result for the longest snapshot id', async () => {
    expect(MAX_AGENT_COMMAND_ID_LENGTH).toBeGreaterThanOrEqual('vault-auto-sync-'.length + BACKUP_SNAPSHOT_ID_MAX_LENGTH);
    const { handlers, ws } = await connectedAgent(agentId, { deviceId, orgId, partnerId: 'partner-123' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await handlers.onMessage({
        data: JSON.stringify(failedPoll(`vault-auto-sync-${'s'.repeat(BACKUP_SNAPSHOT_ID_MAX_LENGTH)}`)),
      } as any, ws as any);
      expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('INVALID_MESSAGE'));
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('refuses a command_result whose command id is longer than the agent command-id limit, without a Redis read', async () => {
    const redis = sharedRedis();
    const { handlers, ws } = await connectedAgent(agentId, { deviceId, orgId, partnerId: 'partner-123' });
    vi.mocked(getRedis).mockReturnValue(redis as never);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await handlers.onMessage({
        data: JSON.stringify(failedPoll(`snmp-${'x'.repeat(MAX_AGENT_COMMAND_ID_LENGTH)}`)),
      } as any, ws as any);

      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.getdel).not.toHaveBeenCalled();
      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('INVALID_MESSAGE'));
      expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    } finally {
      warning.mockRestore();
      error.mockRestore();
    }
  });

  it('keeps no in-process copy while Redis is reachable', async () => {
    await dispatchSnmpPoll('snmp-replica-no-shadow', sharedRedis());
    // Redis no longer holds the record (another replica consumed it, or it
    // expired): this process must not resurrect it from memory.
    vi.mocked(getRedis).mockReturnValue(sharedRedis() as never);
    const set = captureSnmpWrites();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await processOrphanedCommandResult(agentId, deviceId, failedPoll('snmp-replica-no-shadow'));
      expect(set).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it('honors a monitor result from Redis with a single read (no dispatch peek)', async () => {
    const redis = sharedRedis();
    await connectedAgent(agentId, { deviceId, orgId, partnerId: 'partner-123' });
    vi.mocked(getRedis).mockReturnValue(redis as never);
    expect(sendCommandToAgent(agentId, {
      id: 'mon-replica-1', type: 'network_ping', payload: { monitorId: 'monitor-replica' },
    })).toBe(true);
    await vi.waitFor(() => expect(redis.set).toHaveBeenCalledTimes(1));
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([{ id: deviceId, orgId }]) as any);
    vi.mocked(isRedisAvailable).mockReturnValue(true);
    vi.mocked(enqueueMonitorCheckResult).mockResolvedValue('job-1' as never);

    await processOrphanedCommandResult(agentId, deviceId, {
      type: 'command_result', commandId: 'mon-replica-1', status: 'completed',
      result: { monitorId: 'monitor-replica', status: 'online', responseMs: 7 },
    });

    expect(enqueueMonitorCheckResult).toHaveBeenCalledWith(
      'monitor-replica', expect.objectContaining({ status: 'online' }), expect.anything(), { orgId, deviceId },
    );
    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.getdel).toHaveBeenCalledTimes(1);
    expect(redis.entries.size).toBe(0);
  });

  function dispatchedKey(redis: ReturnType<typeof sharedRedis>): string {
    return redis.set.mock.calls[0]![0];
  }
});


describe('cleanup supplemental command results', () => {
  beforeEach(() => { vi.resetAllMocks(); });
  it.each(['cancelled', 'completed', 'failed'])('records a %s cleanup result without changing the command', async (status) => {
    const { commandResultHandlers } = await import('../services/commandResultHandlers');
    const handler = vi.spyOn(commandResultHandlers, 'file_delete').mockResolvedValue(undefined);
    try {
      const { handlers, ws } = await connectedAgent('agent-cleanup-late', {
        deviceId: 'device-cleanup', orgId: 'org-cleanup', partnerId: 'partner-cleanup',
      });
      const commandId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const command = { id: commandId, deviceId: 'device-cleanup', type: 'file_delete', status, targetRole: 'agent',
        payload: { cleanupRunId: 'stored-run', path: '/tmp/a' }, result: { status } };
      const where = vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([command]) });
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where }) } as never)
        .mockReturnValue(selectAgentDevice([{ status: 'online', agentTokenSuspendedAt: null, orgType: 'customer', ...ACTIVE_TENANT_COLUMNS }]) as never);
      await handlers.onMessage({ data: JSON.stringify({ type: 'command_result', commandId, status: 'failed', error: 'password=secret-value' }) } as never, ws as never);
      const lookup = new PgDialect().sqlToQuery(where.mock.calls[0]![0]);
      expect(lookup.params).toEqual(expect.arrayContaining([commandId, 'device-cleanup', 'agent', 'file_delete']));
      expect(lookup.sql).toContain("? 'cleanupRunId'");
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({
        command, result: expect.objectContaining({ status: 'failed', error: expect.not.stringContaining('secret-value') }),
      }));
      expect(db.update).not.toHaveBeenCalled();
    } finally { handler.mockRestore(); }
  });
});

// #6607: `markOnline` was the only DB call in onOpen without a try/catch. A
// Postgres stall (DbAccessContextPrologueTimeoutError) therefore rejected
// onOpen itself — the WS adapter drops that promise, so it surfaced as a
// process-level unhandled rejection while the socket stayed open, the device
// stayed 'offline', and NONE of the post-open side effects (device.online
// publish, welcome frame, ping loop) ever ran.
describe('#6607 — onOpen survives a markOnline DB failure', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(withDbAccessContext).mockImplementation((async (_ctx: any, fn: any) => fn()) as never);
    vi.mocked(publishEvent).mockResolvedValue('event-id');
  });

  afterEach(() => {
    vi.mocked(withDbAccessContext).mockImplementation((async (_ctx: any, fn: any) => fn()) as never);
  });

  it('resolves, keeps the socket registered, and still runs the post-open side effects', async () => {
    const markOnlineFailure = new Error(
      'RLS GUC prologue for withDbAccessContext(agentWs.onOpen.markOnline) did not complete within 15000ms',
    );
    vi.mocked(withDbAccessContext).mockImplementation((async (ctx: any, fn: any) => {
      if (ctx?.label === 'agentWs.onOpen.markOnline') throw markOnlineFailure;
      return fn();
    }) as never);
    vi.mocked(db.update).mockReturnValue(updateResult() as never);
    // A real device row, so the device.online publish below is actually
    // reachable — an empty row set would skip that block and make the
    // "side effects still run" claim vacuous.
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([{
      id: 'device-6607', siteId: 'site-6607', hostname: 'host-6607',
      agentVersion: '0.115.0', isEphemeral: false,
    }]) as never);

    const handlers = createAgentWsHandlers('agent-6607', {
      agentId: 'agent-6607',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-6607', orgId: 'org-6607', partnerId: 'partner-6607',
    });
    const ws = wsMock();

    try {
      // The bug: this rejected instead of resolving.
      await expect(handlers.onOpen({}, ws as never)).resolves.toBeUndefined();

      // The socket is live and usable: registered, welcomed, not closed.
      expect(isAgentConnected('agent-6607')).toBe(true);
      expect(ws.close).not.toHaveBeenCalled();
      const welcome = vi.mocked(ws.send).mock.calls
        .map(call => JSON.parse(call[0] as string))
        .find(frame => frame.type === 'connected');
      expect(welcome).toBeDefined();

      // The side effects that the escaping rejection used to skip still run.
      expect(publishEvent).toHaveBeenCalledWith(
        'device.online',
        'org-6607',
        expect.objectContaining({ deviceId: 'device-6607', status: 'online' }),
        'agent-ws',
        expect.objectContaining({ siteId: 'site-6607' }),
      );

      // The failure is reported, not swallowed.
      expect(captureException).toHaveBeenCalledWith(markOnlineFailure);
    } finally {
      // onClose (not disconnectAgent) is what actually evicts the connection
      // and clears this socket's ping interval — leaving either behind leaks
      // a live timer and a stale activeConnections entry into later suites.
      await handlers.onClose({} as never, ws as never);
    }
  });
});

// #6836: same shape as #6607, but for onClose's markOffline path. The inner
// try/catch there only covers the query/transition body — when the context
// PROLOGUE itself fails (a `DbAccessContextPrologueTimeoutError`), the
// rejection used to escape the whole `runWithAgentDbAccess` call, the WS
// adapter drops the promise onClose returns, and it surfaced as a
// process-level unhandled rejection while the device was never marked
// offline here (left for the offline detector, which is the intended
// fallback — just not via an unhandled rejection).
describe('#6836 — onClose survives a markOffline context-prologue failure', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(withDbAccessContext).mockImplementation((async (_ctx: any, fn: any) => fn()) as never);
    vi.mocked(publishEvent).mockResolvedValue('event-id');
  });

  afterEach(() => {
    vi.mocked(withDbAccessContext).mockImplementation((async (_ctx: any, fn: any) => fn()) as never);
  });

  it('resolves (does not reject), reports the failure, and leaves the offline flip to the detector', async () => {
    const markOfflineFailure = new Error(
      'RLS GUC prologue for withDbAccessContext(agentWs.onClose.markOffline) did not complete within 15000ms',
    );

    // onOpen must succeed normally so the connection is registered as
    // active — onClose's markOffline branch only runs for the current
    // connection.
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as never);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as never);

    const handlers = createAgentWsHandlers('agent-6836', {
      agentId: 'agent-6836',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-6836', orgId: 'org-6836', partnerId: 'partner-6836',
    });
    const ws = wsMock();
    await handlers.onOpen({}, ws as never);

    // Now make only the onClose markOffline context prologue reject.
    vi.mocked(withDbAccessContext).mockImplementation((async (ctx: any, fn: any) => {
      if (ctx?.label === 'agentWs.onClose.markOffline') throw markOfflineFailure;
      return fn();
    }) as never);
    transitionDeviceOfflineMock.mockClear();

    // The bug: this rejected instead of resolving, which the WS adapter
    // drops as a process-level unhandled rejection.
    await expect(handlers.onClose({}, ws as never)).resolves.toBeUndefined();

    // #13656 W2a: without the row's lastSeenAt nothing proves the agent has not
    // already reconnected, so nothing is written.
    expect(transitionDeviceOfflineMock).not.toHaveBeenCalled();

    // The failure is reported, not swallowed.
    expect(captureException).toHaveBeenCalledWith(markOfflineFailure);

    // #9520: the admission write slot is returned even though the context never opened.
    expect(beginOfflineTransitionMock).toHaveBeenCalledWith('close');
    expect(releaseOfflineWriteMock).toHaveBeenCalledTimes(1);
  });
});

// Message-rate budget: terminal-state (command_result/update_status) frames
// get a SEPARATE, higher-ceiling budget than general traffic, and a drop on
// that budget is never silent (#3001 — see agentWsMessageBudget.ts and the
// onMessage wiring in agentWs.ts).
describe('message-rate budget — terminal-state exemption and drop signalling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not drop a command_result merely because the GENERAL budget is exhausted', async () => {
    const { checkAgentWsMessageBudget } = await import('../services/agentWsMessageBudget');
    const preValidatedAgent = { deviceId: 'device-budget-1', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-budget-1', partnerId: 'partner-budget-1' };
    const { handlers, ws } = await connectedAgent('agent-budget-1', preValidatedAgent);

    const now = Date.now();
    vi.setSystemTime(now);
    // Drain the GENERAL bucket only (default capacity 300) on this exact socket.
    for (let i = 0; i < 300; i += 1) {
      checkAgentWsMessageBudget(ws as never, 'agent-budget-1', now);
    }
    expect(checkAgentWsMessageBudget(ws as never, 'agent-budget-1', now)).toBe('drop');

    ws.send.mockClear();
    await handlers.onMessage({
      data: JSON.stringify({ type: 'command_result', commandId: 'cmd-budget-1', status: 'success' }),
    } as never, ws as never);

    // Not dropped: routed to its own separate budget, which is still fresh.
    const errorFrames = vi.mocked(ws.send).mock.calls
      .map((call) => JSON.parse(call[0] as string))
      .filter((frame) => frame.type === 'error' && frame.code === 'MESSAGE_RATE_BUDGET_EXCEEDED');
    expect(errorFrames).toHaveLength(0);
  });

  it('logs at error level and sends an error frame when the TERMINAL budget itself is exhausted', async () => {
    const { checkAgentWsMessageBudget } = await import('../services/agentWsMessageBudget');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const preValidatedAgent = { deviceId: 'device-budget-2', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-budget-2', partnerId: 'partner-budget-2' };
    const { handlers, ws } = await connectedAgent('agent-budget-2', preValidatedAgent);

    const now = Date.now();
    vi.setSystemTime(now);
    // Drain the command_result bucket (default capacity 600) on this exact socket.
    for (let i = 0; i < 600; i += 1) {
      checkAgentWsMessageBudget(ws as never, 'agent-budget-2', now, 'command_result');
    }

    ws.send.mockClear();
    await handlers.onMessage({
      data: JSON.stringify({ type: 'command_result', commandId: 'cmd-budget-2', status: 'success' }),
    } as never, ws as never);

    // Logged at ERROR (not warn), matching buildAgentMessageRejection's
    // posture for a lost command_result, with the commandId extracted.
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('cmd-budget-2'),
    );
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringMatching(/DROPPED command_result/),
    );

    // The agent gets an error frame back, unlike a plain silent general-budget drop.
    const frames = vi.mocked(ws.send).mock.calls.map((call) => JSON.parse(call[0] as string));
    expect(frames).toContainEqual(expect.objectContaining({
      type: 'error',
      code: 'MESSAGE_RATE_BUDGET_EXCEEDED',
      messageType: 'command_result',
      commandId: 'cmd-budget-2',
    }));

    consoleErrorSpy.mockRestore();
  });

  it('closes the connection on sustained abuse dressed up as command_result frames, with an error-level trace', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const preValidatedAgent = { deviceId: 'device-budget-3', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-budget-3', partnerId: 'partner-budget-3' };
    const { handlers, ws } = await connectedAgent('agent-budget-3', preValidatedAgent);

    const now = Date.now();
    vi.setSystemTime(now);
    const flood = () => handlers.onMessage({
      data: JSON.stringify({ type: 'command_result', commandId: 'cmd-budget-3', status: 'success' }),
    } as never, ws as never);

    // Drain the command_result lane, then keep sending past the sustained-
    // abuse close threshold — a socket that floods exclusively with
    // terminal-tagged frames must still be closable, same as the general lane.
    for (let i = 0; i < 600; i += 1) await flood();
    let closed = false;
    for (let i = 0; i < 250 && !closed; i += 1) {
      await flood();
      closed = vi.mocked(ws.close).mock.calls.length > 0;
    }
    expect(closed).toBe(true);
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringMatching(/command_result lane/));

    consoleErrorSpy.mockRestore();
  });

  it('a real update_status frame through onMessage is throttled at or before the general lane\'s own ceiling', async () => {
    const preValidatedAgent = { deviceId: 'device-budget-4', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-budget-4', partnerId: 'partner-budget-4' };
    const { handlers, ws } = await connectedAgent('agent-budget-4', preValidatedAgent);

    const now = Date.now();
    vi.setSystemTime(now);
    const sendUpdateStatus = () => handlers.onMessage({
      data: JSON.stringify({ type: 'update_status', targetVersion: '1.2.3' }),
    } as never, ws as never);

    // update_status (the most DB-serializing frame type) must never get MORE room
    // than the general lane — drained here through the real onMessage path
    // (sniff + budget together), not the budget module directly.
    for (let i = 0; i < 300; i += 1) await sendUpdateStatus();
    ws.send.mockClear();
    await sendUpdateStatus();
    const errorFrames = vi.mocked(ws.send).mock.calls
      .map((call) => JSON.parse(call[0] as string))
      .filter((frame) => frame.type === 'error' && frame.code === 'MESSAGE_RATE_BUDGET_EXCEEDED');
    expect(errorFrames).toHaveLength(1);
    expect(errorFrames[0].messageType).toBe('update_status');
  });
});

// Tunnel data is a byte stream: it has a lane of its own, and one that is over
// its limit ends instead of getting a gap (#15164).
describe('message-rate budget — tunnel data', () => {
  let TUNNEL_A = '';
  let TUNNEL_B = '';
  const agent = { deviceId: 'device-tunnel', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-tunnel', partnerId: 'partner-tunnel' };
  const tunnelFrame = (tunnelId: string, n: number) => ({
    data: Buffer.concat([Buffer.from([0x03]), Buffer.from(tunnelId), Buffer.from(String(n))]),
  });
  const relayed = (tunnelId: string) => vi.mocked(handleTunnelDataFromAgent).mock.calls
    .filter(([id]) => id === tunnelId).map(([, data]) => Number(Buffer.from(data).toString()));
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);
  let rowSet: ReturnType<typeof vi.fn>;
  let rowWhere: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.mocked(endTunnelWithoutViewer).mockReset().mockResolvedValue(false);
    [TUNNEL_A, TUNNEL_B] = [randomUUID(), randomUUID()]; // an ended tunnel is remembered
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(handleTunnelDataFromAgent).mockReset();
    vi.mocked(teardownDisconnectedTunnels).mockReset().mockResolvedValue(undefined);
    vi.mocked(isTunnelOwnedByAgent).mockReset().mockReturnValue(true);
    rowWhere = vi.fn(() => ({ returning: vi.fn(async () => [{ id: TUNNEL_A, deviceId: 'device-tunnel' }]) }));
    rowSet = vi.fn(() => ({ where: rowWhere }));
  });

  afterEach(() => {
    vi.mocked(isTunnelOwnedByAgent).mockReset().mockReturnValue(true);
    vi.mocked(console.warn).mockRestore();
    vi.useRealTimers();
  });

  /** An agent whose tunnel row updates are recorded from now on. */
  async function tunnelAgent(agentId: string) {
    const connected = await connectedAgent(agentId, agent);
    vi.mocked(db.update).mockReturnValue({ set: rowSet } as never);
    connected.ws.close.mockClear();
    return connected;
  }

  it('relays 5,000 small frames in 50 ms, all of them and in order', async () => {
    const { handlers, ws } = await tunnelAgent('agent-tunnel-1');
    const sent: Promise<unknown>[] = [];
    for (let i = 0; i < 5_000; i += 1) {
      if (i % 100 === 0) vi.advanceTimersByTime(1);
      sent.push(handlers.onMessage(tunnelFrame(TUNNEL_A, i) as never, ws as never));
    }
    await Promise.all(sent);
    expect(relayed(TUNNEL_A)).toEqual(upTo(5_000));
    expect(ws.close).not.toHaveBeenCalled();
    expect(teardownDisconnectedTunnels).not.toHaveBeenCalled();
  });

  it('over the limit ends that tunnel once, with its reason, and keeps the connection', async () => {
    const { handlers, ws } = await tunnelAgent('agent-tunnel-2');
    await Promise.all(upTo(11_000).map((i) => handlers.onMessage(tunnelFrame(TUNNEL_A, i) as never, ws as never)));
    await Promise.all(upTo(50).map((i) => handlers.onMessage(tunnelFrame(TUNNEL_B, i) as never, ws as never)));

    expect(relayed(TUNNEL_A)).toEqual(upTo(10_000)); // whole up to the end, and nothing after it
    expect(relayed(TUNNEL_B)).toEqual(upTo(50));
    expect(endTunnelWithoutViewer).toHaveBeenCalledTimes(1);
    expect(rowSet).toHaveBeenCalledExactlyOnceWith({
      status: 'disconnected',
      endedAt: expect.any(Date),
      errorMessage: 'The device sent more data than the server accepts for one session. Start the session again.',
    });
    expect(teardownDisconnectedTunnels).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ id: TUNNEL_A, deviceId: 'device-tunnel' }),
    ]);
    // The reason is on the row before the teardown closes the viewer.
    expect(rowSet.mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(teardownDisconnectedTunnels).mock.invocationCallOrder[0]!);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('writes its reason only on a row that is still open', async () => {
    const { handlers, ws } = await tunnelAgent('agent-tunnel-7');
    await Promise.all(upTo(10_001).map((i) => handlers.onMessage(tunnelFrame(TUNNEL_A, i) as never, ws as never)));
    expect(rowWhere).toHaveBeenCalledTimes(1);
    // Two conditions name the tunnel and the device, the third the statuses.
    const open = inArray(tunnelSessions.status, ['pending', 'connecting', 'active']);
    expect(rowWhere.mock.calls[0]![0]).toEqual(and(
      eq(tunnelSessions.id, TUNNEL_A), eq(tunnelSessions.deviceId, 'device-tunnel'), open,
    ));
  });

  it('leaves the end to the relay state, which tries again, while no viewer is attached', async () => {
    vi.mocked(endTunnelWithoutViewer).mockResolvedValue(true);
    const { handlers, ws } = await tunnelAgent('agent-tunnel-8');
    await Promise.all(upTo(10_001).map((i) => handlers.onMessage(tunnelFrame(TUNNEL_A, i) as never, ws as never)));
    expect(endTunnelWithoutViewer).toHaveBeenCalledExactlyOnceWith(TUNNEL_A, expect.stringContaining('sent more data than the server accepts'));
    expect(rowSet).not.toHaveBeenCalled();
    expect(teardownDisconnectedTunnels).not.toHaveBeenCalled();
  });

  it('still ends the tunnel for viewer and agent when its row cannot be written', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, ws } = await tunnelAgent('agent-tunnel-3');
    vi.mocked(db.update).mockImplementation(() => { throw new Error('no database'); });
    await Promise.all(upTo(10_001).map((i) => handlers.onMessage(tunnelFrame(TUNNEL_A, i) as never, ws as never)));
    expect(teardownDisconnectedTunnels).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(TUNNEL_A), expect.any(Error));
    error.mockRestore();
  });

  it('asks for the authorization before it ends a tunnel', async () => {
    const handlers = createAgentWsHandlers('agent-tunnel-6', { ...agent, credentialTokenHash: 'hash' });
    const ws = wsMock();
    await connectAgentSocket(handlers, ws, [{
      status: 'online', agentTokenSuspendedAt: null, agentTokenHash: 'hash', previousTokenHash: null, previousTokenExpiresAt: null,
      ...ACTIVE_TENANT_COLUMNS,
    }]);
    vi.mocked(db.update).mockReturnValue({ set: rowSet } as never);
    await Promise.all(upTo(10_000).map((i) => handlers.onMessage(tunnelFrame(TUNNEL_A, i) as never, ws as never)));
    // The next frame is the first over the limit, and its socket is not authorized any more.
    expect(relayed(TUNNEL_A)).toHaveLength(10_000);
    expect(disconnectAgentCredentialGeneration('agent-tunnel-6', ['hash'], 'Agent credentials revoked')).toBe('closed');
    await handlers.onMessage(tunnelFrame(TUNNEL_A, 10_000) as never, ws as never);
    expect(rowSet).not.toHaveBeenCalled();
    expect(endTunnelWithoutViewer).not.toHaveBeenCalled();
    expect(teardownDisconnectedTunnels).not.toHaveBeenCalled();

    // Nor is anything of it left for another connection.
    vi.mocked(handleTunnelDataFromAgent).mockClear();
    const next = await tunnelAgent('agent-tunnel-9');
    await next.handlers.onMessage(tunnelFrame(TUNNEL_A, 0) as never, next.ws as never);
    expect(relayed(TUNNEL_A)).toEqual([0]);
  });

  it('ends a tunnel that went over its limit again on the next connection', async () => {
    const first = await tunnelAgent('agent-tunnel-10');
    await Promise.all(upTo(10_001).map((i) => first.handlers.onMessage(tunnelFrame(TUNNEL_A, i) as never, first.ws as never)));
    vi.mocked(handleTunnelDataFromAgent).mockClear();
    vi.mocked(teardownDisconnectedTunnels).mockClear();
    const next = await tunnelAgent('agent-tunnel-10');
    await next.handlers.onMessage(tunnelFrame(TUNNEL_A, 0) as never, next.ws as never);
    expect(relayed(TUNNEL_A)).toEqual([]);
    expect(teardownDisconnectedTunnels).toHaveBeenCalledTimes(1);
  });

  it('counts frames for a tunnel of another agent in the general lane', async () => {
    vi.mocked(isTunnelOwnedByAgent).mockImplementation((id) => id === TUNNEL_A);
    const { handlers, ws } = await tunnelAgent('agent-tunnel-4');
    for (let i = 0; i < 499; i += 1) await handlers.onMessage(tunnelFrame(TUNNEL_B, i) as never, ws as never);
    expect(ws.close).not.toHaveBeenCalled();
    await handlers.onMessage(tunnelFrame(TUNNEL_A, 0) as never, ws as never);
    await handlers.onMessage(tunnelFrame(TUNNEL_B, 0) as never, ws as never);
    expect(ws.close).toHaveBeenCalledWith(1008, 'Message rate budget exceeded');
    expect(relayed(TUNNEL_B)).toEqual([]);
    expect(relayed(TUNNEL_A)).toEqual([0]);
  });

  it('late frames of a tunnel that has ended are dropped, and the connection stays', async () => {
    const { handlers, ws } = await tunnelAgent('agent-tunnel-5');
    await handlers.onMessage(tunnelFrame(TUNNEL_A, 0) as never, ws as never);
    vi.mocked(isTunnelOwnedByAgent).mockReturnValue(false); // the viewer closed it
    for (let i = 1; i < 2_000; i += 1) await handlers.onMessage(tunnelFrame(TUNNEL_A, i) as never, ws as never);
    expect(ws.close).not.toHaveBeenCalled();
    expect(relayed(TUNNEL_A)).toEqual([0]);
    // The general lane was not touched: a desktop frame still gets through.
    vi.mocked(handleDesktopFrame).mockClear();
    vi.mocked(isDesktopSessionOwnedByAgent).mockReturnValue(true);
    const desktop = Buffer.concat([Buffer.from([0x02]), Buffer.from(TUNNEL_B), Buffer.from('jpeg')]);
    for (let i = 0; i < 301; i += 1) await handlers.onMessage({ data: desktop } as never, ws as never);
    expect(handleDesktopFrame).toHaveBeenCalledTimes(300); // and has its old limit
  });
});

// update_status is a one-shot "about to self-update" notice. Repeated frames
// for the same device must coalesce instead of each opening its own DB
// transaction against the same devices row.
describe('update_status write coalescing', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const preValidatedAgent = { deviceId: 'device-upd', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

  function rigUpdate(whereImpl: () => Promise<unknown> = async () => [{ id: 'device-upd' }]) {
    // updateOwnDeviceRow (#8318 §6.4) resolves the write at `.returning()`;
    // `whereImpl` still decides whether it resolves or rejects.
    const whereMock = vi.fn(() => ({ returning: vi.fn(whereImpl) }));
    const setMock = vi.fn().mockReturnValue({ where: whereMock });
    vi.mocked(db.update).mockReturnValue({ set: setMock } as any);
    vi.mocked(withDbAccessContext).mockImplementation(((_ctx: any, fn: any) => fn()) as any);
    return { whereMock, setMock };
  }

  const frame = (targetVersion: string) => ({
    data: JSON.stringify({ type: 'update_status', targetVersion }),
  }) as any;

  it('a concurrent burst of identical frames performs a single devices write', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { setMock } = rigUpdate(async () => { await gate; return [{ id: 'device-upd' }]; });

    const handlers = createAgentWsHandlers('agent-upd-burst', preValidatedAgent);
    const ws = wsMock();

    const pending = Array.from({ length: 50 }, () => handlers.onMessage(frame('2.0.0'), ws as any));
    await new Promise((r) => setImmediate(r));
    release();
    await Promise.all(pending);

    expect(setMock).toHaveBeenCalledTimes(1);
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'updating' }));
    expect(vi.mocked(withDbAccessContext)).toHaveBeenCalledTimes(1);
  });

  it('an update_status write requests a status re-evaluation with the status the same UPDATE replaced', async () => {
    rigUpdate(async () => [{ orgId: 'org-123', previousStatus: 'online' }]);

    const handlers = createAgentWsHandlers('agent-upd-status', preValidatedAgent);
    await handlers.onMessage(frame('3.0.0'), wsMock() as any);

    expect(requestStatusTransitionReevaluationMock).toHaveBeenCalledWith({
      deviceId: 'device-upd', orgId: 'org-123', from: 'online', to: 'updating',
    });
  });

  it('sequential repeats of the same target version write once', async () => {
    const { setMock } = rigUpdate();

    const handlers = createAgentWsHandlers('agent-upd-seq', preValidatedAgent);
    const ws = wsMock();
    for (let i = 0; i < 10; i++) {
      await handlers.onMessage(frame('2.0.0'), ws as any);
    }

    expect(setMock).toHaveBeenCalledTimes(1);
  });

  it('a new target version is written again', async () => {
    const { setMock } = rigUpdate();

    const handlers = createAgentWsHandlers('agent-upd-change', preValidatedAgent);
    const ws = wsMock();
    await handlers.onMessage(frame('2.0.0'), ws as any);
    await handlers.onMessage(frame('2.0.0'), ws as any);
    await handlers.onMessage(frame('2.0.1'), ws as any);

    expect(setMock).toHaveBeenCalledTimes(2);
  });

  it('a failed write does not suppress the next frame', async () => {
    let calls = 0;
    const { setMock } = rigUpdate(async () => {
      calls += 1;
      if (calls === 1) throw new Error('db unavailable');
      return [{ id: 'device-upd' }];
    });

    const handlers = createAgentWsHandlers('agent-upd-retry', preValidatedAgent);
    const ws = wsMock();
    await handlers.onMessage(frame('2.0.0'), ws as any);
    await handlers.onMessage(frame('2.0.0'), ws as any);
    await handlers.onMessage(frame('2.0.0'), ws as any);

    expect(setMock).toHaveBeenCalledTimes(2);
  });

  // #8318 §6.4 (review of wave 1b-1): `written` is the row count, not "no throw".
  it('a write that matched no row (terminal status, or the row changed hands) does not suppress the next frame', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    const { setMock } = rigUpdate(async () => {
      calls += 1;
      return calls === 1 ? [] : [{ id: 'device-upd' }];
    });

    const handlers = createAgentWsHandlers('agent-upd-zero-rows', preValidatedAgent);
    const ws = wsMock();
    await handlers.onMessage(frame('2.0.0'), ws as any);
    await handlers.onMessage(frame('2.0.0'), ws as any);
    await handlers.onMessage(frame('2.0.0'), ws as any);

    // 0 rows → not written → the second frame writes again; that one lands → the third is absorbed.
    expect(setMock).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('matched no device row'))).toBe(true);
    warnSpy.mockRestore();
  });

  it('different devices are coalesced independently', async () => {
    const { setMock } = rigUpdate();

    const a = createAgentWsHandlers('agent-upd-a', preValidatedAgent);
    const b = createAgentWsHandlers('agent-upd-b', { ...preValidatedAgent, deviceId: 'device-upd-b' });
    await a.onMessage(frame('2.0.0'), wsMock() as any);
    await b.onMessage(frame('2.0.0'), wsMock() as any);

    expect(setMock).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// #3578 — command_progress: the agent reports in-flight stages (downloading →
// installing) for a long-running command so a software install stops reading
// as an opaque "Pending" for up to 45 minutes.
// ---------------------------------------------------------------------------
describe('command_progress frames (#3578)', () => {
  const preValidatedAgent = { deviceId: 'device-3578', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-3578', partnerId: 'partner-3578' };
  const COMMAND_ID = '35783578-3578-4578-8578-357835783578';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(applyCommandProgress).mockResolvedValue({ applied: true });
  });

  it('advertises the command_progress capability so agents know to send it', () => {
    expect(AGENT_WS_CAPABILITIES).toContain(COMMAND_PROGRESS_CAPABILITY);
  });

  it('records the stage against the AUTHENTICATED device, and sends no ack', async () => {
    const handlers = createAgentWsHandlers('agent-3578', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    vi.mocked(ws.send).mockClear();

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_progress',
        commandId: COMMAND_ID,
        stage: 'installing',
        // An agent-supplied device id must never be trusted.
        deviceId: 'some-other-device',
      }),
    } as any, ws as any);

    expect(vi.mocked(applyCommandProgress)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(applyCommandProgress)).toHaveBeenCalledWith({
      deviceId: 'device-3578',
      commandId: COMMAND_ID,
      stage: 'installing',
    });
    // Fire-and-forget: no ack and no INVALID_MESSAGE error frame.
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('drops a frame from a superseded socket without writing', async () => {
    const handlersA = createAgentWsHandlers('agent-3578-sup', preValidatedAgent);
    const wsA = wsMock();
    await connectAgentSocket(handlersA, wsA);
    const handlersB = createAgentWsHandlers('agent-3578-sup', preValidatedAgent);
    const wsB = wsMock();
    await connectAgentSocket(handlersB, wsB);

    await handlersA.onMessage({
      data: JSON.stringify({ type: 'command_progress', commandId: COMMAND_ID, stage: 'downloading' }),
    } as any, wsA as any);

    expect(vi.mocked(applyCommandProgress)).not.toHaveBeenCalled();
  });

  it('does not let a failed progress write escape the message handler', async () => {
    vi.mocked(applyCommandProgress).mockRejectedValue(new Error('db down'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handlers = createAgentWsHandlers('agent-3578-err', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    await expect(handlers.onMessage({
      data: JSON.stringify({ type: 'command_progress', commandId: COMMAND_ID, stage: 'downloading' }),
    } as any, ws as any)).resolves.toBeUndefined();

    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('command_progress'))).toBe(true);
    warnSpy.mockRestore();
  });
});

// #9182 — trickle ICE: the agent sends late local candidates for a desktop
// session; viewer candidates are relayed to it as id-less frames.
// ---------------------------------------------------------------------------
describe('desktop_ice_candidate frames (#9182)', () => {
  const preValidatedAgent = { deviceId: 'device-9182', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-9182', partnerId: 'partner-9182' };
  const SESSION_ID = '91829182-9182-4182-8182-918291829182';
  const RELAY = 'candidate:9 1 udp 16777215 198.51.100.7 3478 typ relay raddr 203.0.113.5 rport 50000';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(appendAgentIceCandidate).mockResolvedValue(true);
  });

  it('advertises the desktop_ice_trickle capability so agents know to send candidates', () => {
    expect(AGENT_WS_CAPABILITIES).toContain(DESKTOP_ICE_TRICKLE_CAPABILITY);
  });

  it('records a late candidate against the AUTHENTICATED device, and sends no ack or error', async () => {
    const handlers = createAgentWsHandlers('agent-9182', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    vi.mocked(ws.send).mockClear();

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'desktop_ice_candidate',
        sessionId: SESSION_ID,
        startGeneration: '9007199254740993',
        seq: 1,
        candidate: { candidate: RELAY, sdpMid: '0', sdpMLineIndex: 0 },
        deviceId: 'some-other-device',
      }),
    } as any, ws as any);

    expect(vi.mocked(appendAgentIceCandidate)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(appendAgentIceCandidate)).toHaveBeenCalledWith({
      deviceId: 'device-9182',
      sessionId: SESSION_ID,
      startGeneration: '9007199254740993',
      seq: 1,
      candidate: { candidate: RELAY, sdpMid: '0', sdpMLineIndex: 0 },
    });
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('records the end-of-gathering marker', async () => {
    const handlers = createAgentWsHandlers('agent-9182-done', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    await handlers.onMessage({
      data: JSON.stringify({ type: 'desktop_ice_candidate', sessionId: SESSION_ID, startGeneration: '4', seq: 2, complete: true }),
    } as any, ws as any);

    expect(vi.mocked(appendAgentIceCandidate)).toHaveBeenCalledWith({
      deviceId: 'device-9182',
      sessionId: SESSION_ID,
      startGeneration: '4',
      seq: 2,
      complete: true,
    });
  });

  it('treats a frame that matched no live session as a quiet no-op', async () => {
    vi.mocked(appendAgentIceCandidate).mockResolvedValue(false);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handlers = createAgentWsHandlers('agent-9182-nomatch', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    vi.mocked(ws.send).mockClear();

    await expect(handlers.onMessage({
      data: JSON.stringify({ type: 'desktop_ice_candidate', sessionId: SESSION_ID, startGeneration: '4', seq: 0, candidate: { candidate: RELAY } }),
    } as any, ws as any)).resolves.toBeUndefined();

    expect(vi.mocked(appendAgentIceCandidate)).toHaveBeenCalledTimes(1);
    expect(ws.send).not.toHaveBeenCalled();
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('desktop_ice_candidate'))).toBe(false);
    warnSpy.mockRestore();
  });

  it('drops a malformed frame without writing or answering', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handlers = createAgentWsHandlers('agent-9182-bad', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    vi.mocked(ws.send).mockClear();

    await handlers.onMessage({
      data: JSON.stringify({ type: 'desktop_ice_candidate', sessionId: 'not-a-uuid', startGeneration: '4', seq: 0, candidate: { candidate: RELAY } }),
    } as any, ws as any);

    expect(vi.mocked(appendAgentIceCandidate)).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('drops a frame from a superseded socket without writing', async () => {
    const handlersA = createAgentWsHandlers('agent-9182-sup', preValidatedAgent);
    const wsA = wsMock();
    await connectAgentSocket(handlersA, wsA);
    const handlersB = createAgentWsHandlers('agent-9182-sup', preValidatedAgent);
    const wsB = wsMock();
    await connectAgentSocket(handlersB, wsB);

    await handlersA.onMessage({
      data: JSON.stringify({ type: 'desktop_ice_candidate', sessionId: SESSION_ID, startGeneration: '4', seq: 0, candidate: { candidate: RELAY } }),
    } as any, wsA as any);

    expect(vi.mocked(appendAgentIceCandidate)).not.toHaveBeenCalled();
  });

  it('does not let a failed write escape the message handler', async () => {
    vi.mocked(appendAgentIceCandidate).mockRejectedValue(new Error('db down'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handlers = createAgentWsHandlers('agent-9182-err', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);

    await expect(handlers.onMessage({
      data: JSON.stringify({ type: 'desktop_ice_candidate', sessionId: SESSION_ID, startGeneration: '4', seq: 0, candidate: { candidate: RELAY } }),
    } as any, ws as any)).resolves.toBeUndefined();

    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('desktop_ice_candidate'))).toBe(true);
    warnSpy.mockRestore();
  });

  it('relays a viewer candidate to the connected agent as an id-less frame', async () => {
    const handlers = createAgentWsHandlers('agent-9182-relay', preValidatedAgent);
    const ws = wsMock();
    await connectAgentSocket(handlers, ws);
    vi.mocked(ws.send).mockClear();

    const frame = {
      type: 'desktop_ice_candidate' as const,
      sessionId: SESSION_ID,
      startGeneration: '4',
      candidate: { candidate: RELAY, usernameFragment: 'abcd' },
    };
    expect(sendDesktopIceCandidateToAgent('agent-9182-relay', frame)).toBe(true);
    expect(JSON.parse(vi.mocked(ws.send).mock.calls[0]![0] as string)).toEqual(frame);
    expect(sendDesktopIceCandidateToAgent('agent-not-connected', frame)).toBe(false);
  });
});

// The WebSocket desktop fallback's start is bound to a one-off command identity
// and stays `connecting` until the agent's result for that exact command
// arrives. Its success result carries the captured screen size instead of an
// SDP answer; its denial and failure reuse the WebRTC finalizers. Every outcome
// is handed to the relay, which forwards nothing before an accepted result.
describe('WebSocket desktop fallback start results', () => {
  const SESSION = '12121212-1212-4121-8121-121212121212';
  const COMMAND = `desk-start-${SESSION}-34343434-3434-4343-8343-343434343434`;
  const AGENT = 'agent-stream';
  const DEVICE = { deviceId: 'device-stream', orgId: 'org-stream', partnerId: 'partner-stream' };

  beforeEach(() => {
    vi.mocked(settleDesktopStreamStart).mockClear();
    vi.mocked(closeDesktopRelayForStop).mockClear();
  });

  it('refuses a desk- result whose command id is over the agent command-id limit before reading it', async () => {
    const { handlers, ws } = await connectedAgent(AGENT, DEVICE);
    vi.mocked(db.update).mockClear();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await handlers.onMessage({
        data: JSON.stringify({
          type: 'command_result',
          commandId: `${COMMAND}${'x'.repeat(MAX_AGENT_COMMAND_ID_LENGTH)}`,
          status: 'completed',
          result: { unexpected: true },
        }),
      } as any, ws as any);
      expect(db.update).not.toHaveBeenCalled();
      expect(settleDesktopStreamStart).not.toHaveBeenCalled();
      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('INVALID_MESSAGE'));
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('accepts the screen-size result shape, activates the exact connecting start and settles the relay as accepted', async () => {
    const { handlers, ws } = await connectedAgent(AGENT, DEVICE);
    const setSpy = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{
          id: SESSION, orgId: DEVICE.orgId, userId: 'user-1', type: 'desktop',
          promptMode: 'off', consentUnavailableBehavior: null,
        }]),
      }),
    });
    vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: COMMAND,
        status: 'completed',
        result: { sessionId: SESSION, screenWidth: 1920, screenHeight: 1080 },
      }),
    } as any, ws as any);

    expect(setSpy).toHaveBeenCalledTimes(1);
    const written = setSpy.mock.calls[0]![0] as Record<string, unknown>;
    expect(written).toMatchObject({ status: 'active' });
    expect(written).not.toHaveProperty('webrtcAnswer');
    expect(settleDesktopStreamStart).toHaveBeenCalledWith(SESSION, AGENT, COMMAND, { outcome: 'accepted' });
  });

  it('settles the relay as refused when the start is no longer the connecting one (nothing activated)', async () => {
    const { handlers, ws } = await connectedAgent(AGENT, DEVICE);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
      }),
    } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: COMMAND,
        status: 'completed',
        result: { sessionId: SESSION, screenWidth: 1280, screenHeight: 720, consentReason: 'helper_absent' },
      }),
    } as any, ws as any);

    expect(settleDesktopStreamStart).toHaveBeenCalledWith(SESSION, AGENT, COMMAND, { outcome: 'refused' });
  });

  it('hands a failed start to the relay with the redacted agent error', async () => {
    const { handlers, ws } = await connectedAgent(AGENT, DEVICE);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
      }),
    } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: COMMAND,
        status: 'failed',
        error: 'start_desktop refused by the desktop start fence (terminal)',
      }),
    } as any, ws as any);

    expect(settleDesktopStreamStart).toHaveBeenCalledWith(SESSION, AGENT, COMMAND, {
      outcome: 'failed',
      error: 'start_desktop refused by the desktop start fence (terminal)',
    });
  });

  it('hands a consent denial to the relay with the reason', async () => {
    const { handlers, ws } = await connectedAgent(AGENT, DEVICE);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
      }),
    } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: COMMAND,
        status: 'completed',
        result: { sessionId: SESSION, event: 'consent_denied', reason: 'user' },
      }),
    } as any, ws as any);

    expect(settleDesktopStreamStart).toHaveBeenCalledWith(SESSION, AGENT, COMMAND, { outcome: 'denied', reason: 'user' });
  });

  it('passes the agent\'s consent detail on to a waiting WebSocket relay', async () => {
    const { handlers, ws } = await connectedAgent(AGENT, DEVICE);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
      }),
    } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: COMMAND,
        status: 'completed',
        result: { sessionId: SESSION, event: 'consent_denied', reason: 'no_user', consentDetail: 'capture_target_changed', consentOutcome: 'granted', consentProtocol: 2 },
      }),
    } as any, ws as any);

    expect(settleDesktopStreamStart).toHaveBeenCalledWith(SESSION, AGENT, COMMAND, { outcome: 'denied', reason: 'no_user', detail: 'capture_target_changed' });
  });

  function rigRefusedActivation(row: Record<string, unknown> | null) {
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
      }),
    } as any);
    vi.mocked(db.select).mockReturnValue(selectOwnedCommandResult(row ? [row] : []) as any);
  }

  function streamAcceptedResult(extra: Record<string, unknown> = {}) {
    return {
      data: JSON.stringify({
        type: 'command_result',
        commandId: COMMAND,
        status: 'completed',
        result: { sessionId: SESSION, screenWidth: 1280, screenHeight: 720, ...extra },
      }),
    } as any;
  }

  // An agent build that does not fence this path can start capturing for a
  // session that has already ended (its stop overtook the start). Nothing else
  // would ever stop that capture, so the refused activation stops it.
  it('stops the capture when an accepted start arrives for a session that has ended', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('off');
    const { handlers, ws } = await connectedAgent(AGENT, DEVICE);
    rigRefusedActivation({ status: 'disconnected', terminationPhase: 'confirmed', desktopStartCommandId: COMMAND });
    ws.send.mockClear();

    await handlers.onMessage(streamAcceptedResult(), ws as any);

    const sent = ws.send.mock.calls.map((c: any[]) => JSON.parse(c[0])).filter((m: any) => m.type === 'desktop_stream_stop');
    expect(sent).toHaveLength(1);
    expect(sent[0].payload).toEqual({ sessionId: SESSION });
    expect(settleDesktopStreamStart).toHaveBeenCalledWith(SESSION, AGENT, COMMAND, { outcome: 'refused' });
  });

  it('does not stop the capture when the session is live under a newer start', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('off');
    const { handlers, ws } = await connectedAgent(AGENT, DEVICE);
    rigRefusedActivation({ status: 'connecting', terminationPhase: 'none', desktopStartCommandId: `${COMMAND}-newer` });
    ws.send.mockClear();

    await handlers.onMessage(streamAcceptedResult(), ws as any);

    const sent = ws.send.mock.calls.map((c: any[]) => JSON.parse(c[0])).filter((m: any) => m.type === 'desktop_stream_stop');
    expect(sent).toHaveLength(0);
  });

  it('still tells the relay the start was declined when recording the denial fails', async () => {
    const { handlers, ws } = await connectedAgent(AGENT, DEVICE);
    vi.mocked(db.update).mockImplementation(() => { throw new Error('db down'); });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: COMMAND,
        status: 'completed',
        result: { sessionId: SESSION, event: 'consent_denied', reason: 'user' },
      }),
    } as any, ws as any);

    expect(settleDesktopStreamStart).toHaveBeenCalledWith(SESSION, AGENT, COMMAND, { outcome: 'denied', reason: 'user' });
    err.mockRestore();
  });

  it('closes the relay when the agent reports the stream stopped on its own', async () => {
    const { handlers, ws } = await connectedAgent(AGENT, DEVICE);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{
            id: SESSION, orgId: DEVICE.orgId, userId: 'u', deviceId: DEVICE.deviceId, type: 'desktop',
            status: 'disconnected', terminationPhase: 'confirmed', terminalGeneration: 3n,
          }]),
        }),
      }),
    } as any);

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: `desk-disconnect-${SESSION}`,
        status: 'completed',
        result: { sessionId: SESSION, event: 'peer_disconnected', stopReason: 'revoked' },
      }),
    } as any, ws as any);

    expect(closeDesktopRelayForStop).toHaveBeenCalledWith(SESSION);
  });

  it('tells the relay the start failed when its result cannot be read', async () => {
    const { handlers, ws } = await connectedAgent(AGENT, DEVICE);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
      }),
    } as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await handlers.onMessage({
      data: JSON.stringify({
        type: 'command_result',
        commandId: COMMAND,
        status: 'completed',
        result: { sessionId: SESSION, screenWidth: 1280, notAField: true },
      }),
    } as any, ws as any);

    expect(settleDesktopStreamStart).toHaveBeenCalledWith(
      SESSION, AGENT, COMMAND, expect.objectContaining({ outcome: 'failed' }),
    );
    warn.mockRestore();
  });

  it('closes any local desktop relay for the session the moment stop_desktop is sent', async () => {
    vi.mocked(partnerTrustMode).mockReturnValue('off');
    await connectedAgent('agent-stop-relay', DEVICE);

    expect(sendCommandToAgent('agent-stop-relay', {
      id: `desk-stop-${SESSION}-9`,
      type: 'stop_desktop',
      payload: { sessionId: SESSION, terminalGeneration: '9' },
    })).toBe(true);
    expect(closeDesktopRelayForStop).toHaveBeenCalledWith(SESSION);

    vi.mocked(closeDesktopRelayForStop).mockClear();
    sendCommandToAgent('agent-stop-relay', { id: 'c-script', type: 'script', payload: { sessionId: SESSION } });
    expect(closeDesktopRelayForStop).not.toHaveBeenCalled();
  });
});

describe('W08 admission integration', () => {
  const preValidatedAgent = { deviceId: 'device-123', agentId: 'agent-test', siteId: 'site-test', installIncarnation: 1, orgId: 'org-123', partnerId: 'partner-123' };

  beforeEach(() => {
    vi.resetAllMocks();
    // resetAllMocks drops the hoisted default; re-arm "write now".
    beginOfflineTransitionMock.mockReturnValue(releaseOfflineWriteMock);
  });

  async function openThenClose(handlers: ReturnType<typeof createAgentWsHandlers>, ws: ReturnType<typeof wsMock>) {
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    await handlers.onOpen({}, ws as any);
    transitionDeviceOfflineMock.mockClear();
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([
      { id: 'device-123', siteId: 'site-1', status: 'online', hostname: 'host-1' },
    ]) as any);
    await handlers.onClose({}, ws as any);
  }

  it('leaves the offline flip to the offline detector when admission defers the write', async () => {
    beginOfflineTransitionMock.mockReturnValue(null);
    await openThenClose(createAgentWsHandlers('agent-123', preValidatedAgent), wsMock());
    expect(beginOfflineTransitionMock).toHaveBeenCalledWith('close');
    expect(transitionDeviceOfflineMock).not.toHaveBeenCalled();
    expect(presenceReleaseMock).toHaveBeenCalled(); // presence still cleared at once
  });

  it('flips offline at once when admission admits the write, and returns the write slot after it', async () => {
    transitionDeviceOfflineMock.mockImplementation(async () => {
      expect(releaseOfflineWriteMock).not.toHaveBeenCalled();         // held for the whole write
      return { transitioned: true };
    });
    await openThenClose(createAgentWsHandlers('agent-123', preValidatedAgent), wsMock());
    expect(transitionDeviceOfflineMock).toHaveBeenCalledWith('agent-123', ['online'], expect.any(Object));
    expect(releaseOfflineWriteMock).toHaveBeenCalledTimes(1);
  });

  it('returns the write slot when the offline write fails (#9520)', async () => {
    transitionDeviceOfflineMock.mockRejectedValue(new Error('pool timeout'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await openThenClose(createAgentWsHandlers('agent-123', preValidatedAgent), wsMock());
    spy.mockRestore();
    expect(transitionDeviceOfflineMock).toHaveBeenCalled();
    expect(releaseOfflineWriteMock).toHaveBeenCalledTimes(1);
  });

  async function openThenError(handlers: ReturnType<typeof createAgentWsHandlers>, ws: ReturnType<typeof wsMock>) {
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }) } as any);
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    await handlers.onOpen({}, ws as any);
    transitionDeviceOfflineMock.mockClear();
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([{ status: 'online' }]) as any);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    handlers.onError({}, ws as any);
    await new Promise((r) => setImmediate(r));
    spy.mockRestore();
  }

  it('onError leaves the offline flip to the offline detector when admission defers the write', async () => {
    beginOfflineTransitionMock.mockReturnValue(null);
    await openThenError(createAgentWsHandlers('agent-123', preValidatedAgent), wsMock());
    expect(beginOfflineTransitionMock).toHaveBeenCalledWith('error');
    expect(transitionDeviceOfflineMock).not.toHaveBeenCalled();
    expect(presenceReleaseMock).toHaveBeenCalled();
  });

  it('onError flips offline at once when admission admits the write, and returns the write slot after it', async () => {
    await openThenError(createAgentWsHandlers('agent-123', preValidatedAgent), wsMock());
    expect(transitionDeviceOfflineMock).toHaveBeenCalledWith('agent-123', ['online'], expect.any(Object));
    expect(releaseOfflineWriteMock).toHaveBeenCalledTimes(1);
  });

  it('onError returns the write slot when the offline write fails (#9520)', async () => {
    transitionDeviceOfflineMock.mockRejectedValue(new Error('pool timeout'));
    await openThenError(createAgentWsHandlers('agent-123', preValidatedAgent), wsMock());
    expect(transitionDeviceOfflineMock).toHaveBeenCalled();
    expect(releaseOfflineWriteMock).toHaveBeenCalledTimes(1);
  });

  it('returns the admission setup slot even when onOpen throws', async () => {
    const slot = { release: vi.fn() };
    vi.mocked(db.update).mockImplementation(() => { throw new Error('open boom'); });
    vi.mocked(db.select).mockImplementation(() => { throw new Error('open boom'); });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await createAgentWsHandlers('agent-123', preValidatedAgent, slot).onOpen({}, wsMock() as any).catch(() => {});
    spy.mockRestore();
    expect(slot.release).toHaveBeenCalledTimes(1);
  });

  it('returns the admission setup slot when onOpen finishes, and on a close that skipped onOpen', async () => {
    const opened = { release: vi.fn() };
    await openThenClose(createAgentWsHandlers('agent-123', preValidatedAgent, opened), wsMock());
    expect(opened.release).toHaveBeenCalled();

    const neverOpened = { release: vi.fn() };
    await createAgentWsHandlers('agent-456', preValidatedAgent, neverOpened).onClose({}, wsMock() as any);
    expect(neverOpened.release).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// #4757 W06 — restore-point outcome ingest on the WS transport
// ---------------------------------------------------------------------------

describe('#4757: restore-point outcome ingest after the WS terminal CAS', () => {
  const COMMAND_ID = '55555555-5555-4555-8555-555555555555';
  const REQUEST_ID = '3f1d1a0e-0000-4000-8000-000000000001';
  const outcome = {
    status: 'created', requestId: REQUEST_ID, sequenceNumber: '42',
    attemptedAt: '2026-09-02T18:03:11Z', durationMs: 1234,
  };
  const commandRow = {
    id: COMMAND_ID, type: 'install_patches', payload: {}, deviceId: 'device-rp', status: 'sent',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(runOutsideDbContext).mockImplementation(((fn: any) => fn()) as any);
    vi.mocked(withSystemDbAccessContext).mockImplementation(((fn: any) => fn()) as any);
    vi.mocked(withDbAccessContext).mockImplementation(((_ctx: any, fn: any) => fn()) as any);
  });

  /** Drive one command_result frame; returns the CAS `.set()` payloads and the socket. */
  async function driveResult(
    frame: Record<string, unknown>,
    opts: { casRows?: unknown[]; commandRows?: unknown[] } = {},
  ) {
    const { handlers, ws } = await connectedAgent('agent-rp', {
      deviceId: 'device-rp', orgId: 'org-rp', partnerId: 'partner-rp',
    });
    let commandReads = 0;
    vi.mocked(db.select).mockImplementation((() => ({
      from: vi.fn((table: unknown) => {
        const rows = table === deviceCommands && commandReads++ === 0 ? (opts.commandRows ?? [commandRow]) : [];
        return {
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        };
      }),
    })) as any);
    const sets: Array<Record<string, unknown>> = [];
    vi.mocked(db.update).mockImplementation((() => {
      const returning = vi.fn().mockResolvedValue(opts.casRows ?? [{ id: COMMAND_ID }]);
      return {
        set: vi.fn((set: Record<string, unknown>) => {
          sets.push(set);
          return { where: vi.fn().mockReturnValue({ returning }), returning };
        }),
      };
    }) as any);
    await handlers.onMessage({
      data: JSON.stringify({ type: 'command_result', commandId: COMMAND_ID, status: 'completed', exitCode: 0, ...frame }),
    } as any, ws as any);
    return { sets, ws };
  }

  it('terminalises the ledger after the CAS wins, with the command link, and stores the outcome', async () => {
    ingestRestorePointOutcomeMock.mockResolvedValue({ outcome: 'terminalised' });
    const { sets, ws } = await driveResult({ restorePoint: outcome });

    expect(ingestRestorePointOutcomeMock).toHaveBeenCalledTimes(1);
    expect(ingestRestorePointOutcomeMock).toHaveBeenCalledWith(outcome, {
      orgId: 'org-rp', deviceId: 'device-rp', deviceCommandId: COMMAND_ID,
    });
    expect((sets[0]!.result as Record<string, unknown>).restorePoint).toEqual(outcome);
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
  });

  it('terminalises for a FAILED command result too (the command went terminal)', async () => {
    ingestRestorePointOutcomeMock.mockResolvedValue({ outcome: 'terminalised' });
    const failedOutcome = { ...outcome, status: 'failed', sequenceNumber: undefined, message: 'vss error' };
    const { sets } = await driveResult({ status: 'failed', exitCode: 1, restorePoint: failedOutcome });
    expect(sets[0]!.status).toBe('failed');
    expect(ingestRestorePointOutcomeMock).toHaveBeenCalledTimes(1);
    expect(ingestRestorePointOutcomeMock.mock.calls[0]![0]).toMatchObject({ status: 'failed', message: 'vss error' });
  });

  it('does NOT terminalise when the CAS lost (duplicate / late frame)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await driveResult({ restorePoint: outcome }, { casRows: [] });
    } finally {
      warnSpy.mockRestore();
    }
    expect(ingestRestorePointOutcomeMock).not.toHaveBeenCalled();
  });

  it('does NOT terminalise for a UUID result with no acceptable command row (orphan branch, no CAS)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await driveResult({ restorePoint: outcome }, { commandRows: [] });
    } finally {
      warnSpy.mockRestore();
    }
    expect(db.update).not.toHaveBeenCalled();
    expect(ingestRestorePointOutcomeMock).not.toHaveBeenCalled();
  });

  it('never calls ingest and stores no restorePoint key when the agent sent none', async () => {
    const { sets } = await driveResult({});
    expect(ingestRestorePointOutcomeMock).not.toHaveBeenCalled();
    expect('restorePoint' in (sets[0]!.result as Record<string, unknown>)).toBe(false);
  });

  it('an invalid / unknown-status outcome leaves the command result accepted and stored without it', async () => {
    ingestRestorePointOutcomeMock.mockResolvedValue({ outcome: 'invalid', reason: 'unknown_status' });
    const { sets, ws } = await driveResult({ restorePoint: { ...outcome, status: 'probably_fine' } });
    expect(sets[0]!.status).toBe('completed');
    expect('restorePoint' in (sets[0]!.result as Record<string, unknown>)).toBe(false);
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
    expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('"error"'));
  });

  it('a ledger ingest failure does not fail the command result', async () => {
    ingestRestorePointOutcomeMock.mockRejectedValue(new Error('ledger down'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { sets, ws } = await driveResult({ restorePoint: outcome });
      expect(sets).toHaveLength(1); // the CAS only -- no park as result_processing_failed
      expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
      expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('RESULT_PROCESSING_FAILED'));
    } finally {
      errorSpy.mockRestore();
    }
    expect(captureException).toHaveBeenCalled();
  });
});

describe('#8840 pool lanes on the agent WebSocket', () => {
  const snapshot = (store: PoolLaneStore | undefined) =>
    store ? { lane: store.lane, tenantKey: store.tenantKey } : undefined;

  afterEach(() => {
    vi.mocked(withSystemDbAccessContext).mockImplementation((fn: any) => fn());
    vi.mocked(withDbAccessContext).mockImplementation((_ctx: any, fn: any) => fn());
  });

  it('the pre-upgrade validator and the upgrade run on the agent lane, with no tenant', async () => {
    const TOKEN = 'brz_pool_lane_token';
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn().mockResolvedValue([{
              id: 'device-lane',
              orgId: 'org-lane',
              partnerId: 'partner-lane',
              agentId: 'agent-lane',
              siteId: 'site-lane',
              installIncarnation: 1,
              agentTokenHash: createHash('sha256').update(TOKEN).digest('hex'),
              previousTokenHash: null,
              previousTokenExpiresAt: null,
              watchdogTokenHash: null,
              previousWatchdogTokenHash: null,
              previousWatchdogTokenExpiresAt: null,
              status: 'online',
              agentTokenSuspendedAt: null,
              organizationType: 'customer',
            }]),
          })),
        })),
      })),
    } as any);
    const lookups: Array<ReturnType<typeof snapshot>> = [];
    vi.mocked(withSystemDbAccessContext).mockImplementation((fn: any) => {
      lookups.push(snapshot(getPoolLaneStore()));
      return fn();
    });
    let upgradeStore: ReturnType<typeof snapshot>;
    const app = createAgentWsRoutes((() => async (c: any) => {
      upgradeStore = snapshot(getPoolLaneStore());
      return c.text('upgraded');
    }) as any);

    const res = await app.request('/agent-lane/ws', { headers: { Authorization: `Bearer ${TOKEN}` } });

    expect(res.status).toBe(200);
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups.every((store) => store?.lane === 'agent' && store.tenantKey === null)).toBe(true);
    expect(upgradeStore).toEqual({ lane: 'agent', tenantKey: null });
  });

  it('every handler createAgentWsHandlers returns runs on the agent lane, charged to the agent org', async () => {
    const seen: Record<string, ReturnType<typeof snapshot>> = {};
    let current = '';
    vi.mocked(withDbAccessContext).mockImplementation((_ctx: any, fn: any) => {
      seen[current] ??= snapshot(getPoolLaneStore());
      return fn();
    });
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    const socket = (agentId: string) => ({
      handlers: createAgentWsHandlers(agentId, {
        agentId,
        siteId: 'site-test',
        installIncarnation: 1,
        deviceId: `device-${agentId}`,
        orgId: 'org-lane-handlers',
        partnerId: 'partner-lane-handlers',
      }, { release: vi.fn() } as any),
      ws: wsMock(),
    });
    // onError and onClose each mark the socket offline once, so one socket each.
    const closing = socket('agent-lane-close');
    const erroring = socket('agent-lane-error');

    expect(getPoolLaneStore()).toBeUndefined();
    current = 'onOpen';
    await closing.handlers.onOpen({}, closing.ws as any);
    await erroring.handlers.onOpen({}, erroring.ws as any);
    // An ordinary frame, not the credential re-check: its write is the tenant's own.
    current = 'onMessage';
    await closing.handlers.onMessage(
      { data: JSON.stringify({ type: 'update_status', targetVersion: '1.2.3' }) } as any,
      closing.ws as any,
    );
    current = 'onClose';
    await closing.handlers.onClose({}, closing.ws as any);
    current = 'onError';
    erroring.handlers.onError({}, erroring.ws as any);
    await new Promise((resolve) => setImmediate(resolve));

    const expected = { lane: 'agent', tenantKey: 'org-lane-handlers' };
    expect(seen).toEqual({ onOpen: expected, onMessage: expected, onError: expected, onClose: expected });
    expect(getPoolLaneStore()).toBeUndefined();
  });

  it('the credential re-check runs on the agent lane with no tenant, so a tenant ceiling can never block it', async () => {
    const rechecks: Array<ReturnType<typeof snapshot>> = [];
    vi.mocked(withSystemDbAccessContext).mockImplementation((fn: any) => {
      rechecks.push(snapshot(getPoolLaneStore()));
      return fn();
    });
    vi.mocked(db.select).mockReturnValue(selectAgentDevice([]) as any);
    vi.mocked(db.update).mockReturnValue(updateResult() as any);
    const handlers = createAgentWsHandlers('agent-lane-recheck', {
      agentId: 'agent-lane-recheck',
      siteId: 'site-test',
      installIncarnation: 1,
      deviceId: 'device-lane-recheck',
      orgId: 'org-lane-recheck',
      partnerId: 'partner-lane-recheck',
      credentialTokenHash: createHash('sha256').update('brz_recheck').digest('hex'),
    });

    await handlers.onMessage({ data: JSON.stringify({ type: 'pong' }) } as any, wsMock() as any);

    expect(rechecks.length).toBeGreaterThan(0);
    expect(rechecks[0]).toEqual({ lane: 'agent', tenantKey: null });
  });
});
