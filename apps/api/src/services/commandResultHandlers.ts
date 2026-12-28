/**
 * Shared agent command-result handlers (#3097).
 *
 * These handlers were defined inside `routes/agentWs.ts`, where only the
 * WebSocket transport could reach them. Results submitted over the HTTP path
 * (`routes/agents/commands.ts`) therefore never ran them at all — most visibly,
 * `script` results never reached `script_executions`, leaving rows pending until
 * the stale reaper stamped them `timeout`.
 *
 * Nothing here is new: the handler bodies below are the ones that were in
 * `agentWs.ts`, moved verbatim so both transports dispatch the same code. The
 * module boundary is the only thing that changed.
 */

import { z } from 'zod';
import { GUARDED_COMMAND_TYPES, verifiedNetworkSchema, type VerifiedNetwork } from '@breeze/shared';
import { CommandTypes } from './commandTypes';
import { applyWakeRelayResult } from './wakeAttempts';
import { requestLikeFromSnapshot, writeAuditEvent } from './auditEvents';
import {
  AGENT_UPDATE_REQUIRED_ERROR,
  isUnknownCommandTypeError,
  parseAgentJson,
  systemCleanupRunResultSchema,
} from './systemCleanup';

import { eq, ne, and, inArray, isNull, sql } from 'drizzle-orm';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../db';
import {
  deviceCommands,
  deviceFilesystemCleanupRuns,
  devices,
  discoveryJobs,
  scriptExecutions,
  scriptExecutionBatches,
  backupJobs,
} from '../db/schema';
import { enqueueDiscoveryResults, type DiscoveredHostResult, type DeviceAdjacency } from '../jobs/discoveryWorker';
import type { QueueActorMeta } from '../jobs/queueSchemas';
import { enqueueSnmpPollResults, type SnmpMetricResult } from '../jobs/snmpWorker';
import { isRedisAvailable } from './redis';
import { processBackupVerificationResult } from '../routes/backup/verificationService';
import { applyBackupCommandResultToJob } from './backupResultPersistence';
import { applyVaultSyncCommandResult } from './vaultSyncPersistence';
import { applyVaultConfigureCommandResult } from './vaultDeviceCommands';
import { tryParseBackupResultPayload } from './backupProgress';
import { readBackupResultPayload } from './backupResultPayload';
import { redactSecretsFromOutput, redactOptionalSecretText } from './secretRedaction';
import { updateRestoreJobByCommandId } from './restoreResultPersistence';
import { applyRebuildCommandResult } from './bareMetalRecoveryService';
import { captureException, captureMessage } from './sentry';
import { applyScriptCustomFieldWrites } from './customFields/scriptWriteBack';
import type { ScriptCustomFieldWriteSummary } from '../db/schema/scripts';
import { PG_UUID_REGEX, UUID_REGEX } from '../utils/uuid';
// #3097: one definition of the agent command-result shape for BOTH transports.
// `schemas.ts` measures the 1 MB cap with `Buffer.byteLength` (bytes); the copy
// that used to live in `agentWs.ts` used `.length` (UTF-16 code units), so the
// websocket path accepted roughly 3x the intended budget for CJK-heavy output
// while the REST path rejected at 1 MB. The byte-accurate one wins.
import { commandResultSchema } from '../routes/agents/schemas';
import { followUpAfterCommit } from './commandResultFollowUp';
import { isTenantInactiveRefusal } from './tenantWorkEligibility';
import { applyAutomationActionTerminal } from './automationActionResults';
import { evaluateScriptExitCodeAlert, type ScriptTriggerType } from './scriptExitCodeAlerts';
import { advanceOutcomesForTerminalExecution } from './fixMemory/scriptTerminalHook';
import { emitScriptTerminalEvent } from './scriptTerminalEvents';
import { enqueueScriptVerify } from './scriptProposals/verify';
import { handlePeripheralPolicyResultV2 } from './peripheralPolicyState';
import {
  pamAgentResultV2Schema,
  recordPamActuationResult,
  type PamActuationResultClassification,
} from './pamActuationResult';
// #5128 W3: patch installs can now be delivered days after the per-device BullMQ
// task exited, so the agent's result must close the device out here rather than
// through the executor's poll.
// #14129: the same handler also records what each winget install did (outcomes,
// broken installs); verify_packages and repair_package report outcomes too.
import {
  handleInstallPatchesWithOutcomes,
  handleRepairPackageResult,
  handleVerifyPackagesResult,
} from './patchOutcomes/resultHandlers';
// #8959 W2: registers the software_uninstall claim-time hold at boot (side effect only).
import './softwareUninstallClaimHold';
// #6354 W02: caller verification's workstation tier. Both transports reach
// this one leaf handler; it decides nothing itself (W01 applyDecision does).
import { handleCallerVerifyResult } from './callerVerification/workstationResult';
import { handleNotifyUserResult, handleRetractMessageResult } from './endpointMessaging/commandResults';
import { handleChatMessageResult, handleChatOpenResult } from './endpointMessaging/chatResults';
// #9662: AI/incident containment actions follow their command's real outcome.
import { handleExecuteContainmentResult } from './incidentContainmentResults';
import { applyOemUpdateRelease, applyOemUpdateResult } from './oemUpdates/results';
import { applyOemObserveResult } from './oemUpdates/observe';
import { lockSitesForNetworkGate } from './learnedNetworks/siteLock';
import { attemptFromRecord, verifyDiscoveryResult } from './learnedNetworks/verify';
import { GATE_FAILURE_MESSAGES } from './learnedNetworks/messages';

export type CommandResultHandlerOutcome =
  | { kind: 'pam'; classification: PamActuationResultClassification }
  | CommandResultAfterCommit
  | void;

/**
 * Work a handler owes once the transport's transaction has COMMITTED: queue work (#12502), or the delivery of a
 * follow-up command (#14401, `followUpAfterCommit`). The handler's transaction may
 * hold a lock that must never wait on Redis, so the handler returns the work instead of doing it. The WebSocket
 * transport awaits `run` after its finalize transaction commits and before it acknowledges the agent; the REST
 * transport registers it with `runAfterDbContextCommit` once its savepoint returned 'recorded', so it starts when
 * the request transaction commits and is dropped on a rollback. `run` never throws.
 */
export type CommandResultAfterCommit = { kind: 'afterCommit'; label: string; run: () => Promise<void> };

export type CommandResultHandler = (params: {
  agentId: string;
  command: typeof deviceCommands.$inferSelect;
  /**
   * #3097: supplied by the transport, never read off the payload.
   *
   * The websocket envelope carries `commandId` inline; the REST route takes it
   * from the path (`/:id/commands/:commandId/result`) and authorizes against
   * that path value. Accepting an agent-supplied id in the body would let a
   * handler act on one command while ownership was checked against another —
   * so there is exactly one id here, and the transport that authorized it is
   * the transport that passes it.
   */
  commandId: string;
  result: z.infer<typeof commandResultSchema>;
  resolvedDeviceId: string;
  stdout: string | undefined;
}) => Promise<CommandResultHandlerOutcome>;

// ---------------------------------------------------------------------------
// Per-command-type result handlers (used by the dispatch map in processCommandResult)
// ---------------------------------------------------------------------------

/** Coerce Date instances in host firstSeen/lastSeen to ISO strings so Zod datetime validation passes. */
export function normalizeDiscoveryHosts(hosts: DiscoveredHostResult[]): DiscoveredHostResult[] {
  return hosts.map(h => ({
    ...h,
    firstSeen: (h.firstSeen as any) instanceof Date ? (h.firstSeen as any).toISOString() : h.firstSeen,
    lastSeen: (h.lastSeen as any) instanceof Date ? (h.lastSeen as any).toISOString() : h.lastSeen,
  }));
}

/** Learned networks (#12369): the agent's guarded refusal codes, compared as raw strings (W02c owns the list). */
const DISCOVERY_REFUSAL_CODES = ['network_mismatch', 'network_changed'] as const;
type DiscoveryRefusalCode = (typeof DISCOVERY_REFUSAL_CODES)[number];

function discoveryRefusalCode(value: unknown): DiscoveryRefusalCode | null {
  return (DISCOVERY_REFUSAL_CODES as readonly unknown[]).includes(value) ? (value as DiscoveryRefusalCode) : null;
}

/**
 * The upload's `verifiedNetwork`: from the structured result, else from stdout (the REST result route may carry
 * the body only there, index C7). Anything unreadable is `undefined`; the verifier decides what that means.
 */
function discoveryVerifiedNetwork(structured: unknown, stdout: string | undefined): unknown {
  if (structured && typeof structured === 'object' && 'verifiedNetwork' in structured) {
    const value = (structured as { verifiedNetwork?: unknown }).verifiedNetwork;
    if (value !== undefined) return value;
  }
  if (!stdout) return undefined;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { verifiedNetwork?: unknown }).verifiedNetwork
      : undefined;
  } catch {
    return undefined;
  }
}

async function handleDiscoveryResult({ agentId, command, result, commandId, stdout }: Parameters<CommandResultHandler>[0]): Promise<CommandResultHandlerOutcome> {
  const payload = command.payload as Record<string, unknown> | null;
  const expectedJobId = typeof payload?.jobId === 'string' ? payload.jobId : null;

  // Learned networks (#12369): a guarded refusal records its code on the job. Only a job-backed command (the AI
  // tool sends none) and only these two codes; every other failure keeps the behavior below.
  const refusal = result.status === 'failed' ? discoveryRefusalCode(result.errorCode) : null;
  if (refusal && expectedJobId) {
    await db
      .update(discoveryJobs)
      .set({
        status: 'failed',
        completedAt: new Date(),
        errors: { code: refusal, message: GATE_FAILURE_MESSAGES[refusal] },
        updatedAt: new Date()
      })
      // A job that already finished or was cancelled keeps its outcome.
      .where(and(eq(discoveryJobs.id, expectedJobId), inArray(discoveryJobs.status, ['scheduled', 'running'])));
    console.warn(`[AgentWs] Discovery job ${expectedJobId} refused by agent ${agentId}'s network guard: ${refusal}`);
    return;
  }

  const discoveryData = result.result as {
    jobId?: string;
    hosts?: DiscoveredHostResult[];
    hostsScanned?: number;
    hostsDiscovered?: number;
    adjacency?: DeviceAdjacency[];
    verifiedNetwork?: unknown;
  } | undefined;

  if (discoveryData?.hosts) {
    if (!expectedJobId || discoveryData.jobId !== expectedJobId) {
      console.warn(
        `[AgentWs] Rejecting mismatched discovery result ${commandId} from agent ${agentId}: ` +
        `sentJob=${discoveryData.jobId ?? 'none'} expected=${expectedJobId ?? 'none'}`
      );
      return;
    }
  }
  if (!expectedJobId || !discoveryData?.hosts) return;

  // Learned networks (#12369, E10): the job read, the shared site lock and the verifier run in the transport's
  // transaction and outside any catch, so a failed query fails that transaction instead of being caught beside a
  // later write (docs/agents/tenancy-rls.md). A rejection is terminal here: the job fails and nothing is queued.
  const [job] = await db
    .select({
      orgId: discoveryJobs.orgId,
      siteId: discoveryJobs.siteId,
      profileId: discoveryJobs.profileId,
      networkDispatch: discoveryJobs.networkDispatch,
    })
    .from(discoveryJobs)
    .where(eq(discoveryJobs.id, expectedJobId))
    .limit(1);

  if (!job) {
    console.warn(
      `[AgentWs] Discovery job ${expectedJobId} not found in DB — ` +
      `discarding ${discoveryData.hosts.length} host(s) from agent ${agentId}`
    );
    return;
  }

  const uploadedNetwork = discoveryVerifiedNetwork(discoveryData, stdout);
  await lockSitesForNetworkGate([job.siteId], 'shared');
  const outcome = await verifyDiscoveryResult({
    orgId: job.orgId,
    siteId: job.siteId,
    profileId: job.profileId,
    attempt: attemptFromRecord(job.networkDispatch),
    verifiedNetwork: uploadedNetwork,
  });
  if (!outcome.ok) {
    console.warn(`[AgentWs] Discarding unverified discovery result for job ${expectedJobId} from agent ${agentId}`);
    await db
      .update(discoveryJobs)
      .set({
        status: 'failed',
        completedAt: new Date(),
        errors: outcome.error,
        updatedAt: new Date()
      })
      .where(and(eq(discoveryJobs.id, expectedJobId), inArray(discoveryJobs.status, ['scheduled', 'running'])));
    return;
  }
  const parsedNetwork = verifiedNetworkSchema.safeParse(uploadedNetwork);
  const verifiedNetwork = parsedNetwork.success ? parsedNetwork.data : undefined;

  // #12502: the transport's transaction holds the shared site lock until it ends, so the enqueue is returned for
  // the transport to run after that transaction commits (CommandResultAfterCommit), never awaited here.
  const delivery: DiscoveryResultsDelivery = {
    agentId,
    jobId: expectedJobId,
    orgId: job.orgId,
    siteId: job.siteId,
    hosts: discoveryData.hosts,
    hostsScanned: discoveryData.hostsScanned ?? 0,
    hostsDiscovered: discoveryData.hostsDiscovered ?? 0,
    adjacency: discoveryData.adjacency ?? [],
    meta: {
      actorType: 'agent',
      actorId: agentId,
      source: 'route:agentWs:script-network-scan',
    },
    verifiedNetwork,
    failWhileStatus: ['scheduled', 'running'],
  };
  return {
    kind: 'afterCommit',
    label: `discovery: enqueue results for job ${expectedJobId}`,
    run: () => deliverDiscoveryResults(delivery),
  };
}

/** An accepted discovery result, ready to enqueue once the transaction that verified it has committed. */
export interface DiscoveryResultsDelivery {
  agentId: string;
  jobId: string;
  orgId: string;
  siteId: string;
  hosts: DiscoveredHostResult[];
  hostsScanned: number;
  hostsDiscovered: number;
  adjacency: DeviceAdjacency[];
  meta: QueueActorMeta;
  verifiedNetwork?: VerifiedNetwork;
  /** A failure is written only while the job is in one of these states: a job that already left keeps its outcome. */
  failWhileStatus: ReadonlyArray<'scheduled' | 'running'>;
}

/**
 * Enqueues an accepted discovery result (#12502). Both result paths (the direct WebSocket branch and the persisted
 * command result) run this only after the transaction that took the shared site lock and verified the result has
 * committed, outside any DB context, so the lock is never held across the Redis round trip.
 *
 * Never throws. A failed enqueue, or a queue that is unavailable, fails the job in a fresh system context with the
 * same messages as before, and only while the job is still in `failWhileStatus`. If that write fails too, the job
 * stays `running` until the stale-running expiry fails it: the command result has already committed, so it can no
 * longer be parked for resubmission (#3530).
 */
export async function deliverDiscoveryResults(d: DiscoveryResultsDelivery): Promise<void> {
  if (!isRedisAvailable()) {
    // Redis not available — mark job failed so user knows results weren't processed
    console.warn(`[AgentWs] Redis unavailable, cannot process ${d.hosts.length} discovery hosts for job ${d.jobId}`);
    await markDiscoveryDeliveryFailed(d, {
      hostsDiscovered: d.hostsDiscovered,
      hostsScanned: d.hostsScanned,
      errors: { message: 'Results received but could not be processed: job queue unavailable' },
    });
    return;
  }
  try {
    // Outside any context, even one a caller still holds (#1105).
    await runOutsideDbContext(() => enqueueDiscoveryResults(
      d.jobId,
      d.orgId,
      d.siteId,
      normalizeDiscoveryHosts(d.hosts),
      d.hostsScanned,
      d.hostsDiscovered,
      undefined,
      d.adjacency,
      d.meta,
      d.verifiedNetwork,
    ));
  } catch (err) {
    console.error(`[AgentWs] Failed to process discovery results for ${d.agentId}:`, err);
    captureException(err, undefined, discoveryDeliveryTags(d, 'discovery_enqueue'));
    await markDiscoveryDeliveryFailed(d, {
      errors: { message: err instanceof Error ? err.message : 'Failed to enqueue discovery results' },
    });
  }
}

async function markDiscoveryDeliveryFailed(
  d: DiscoveryResultsDelivery,
  fields: { errors: { message: string }; hostsDiscovered?: number; hostsScanned?: number },
): Promise<void> {
  try {
    // A fresh context: the transaction that verified the result has already committed.
    await runOutsideDbContext(() => withSystemDbAccessContext(() =>
      db
        .update(discoveryJobs)
        .set({ status: 'failed', completedAt: new Date(), ...fields, updatedAt: new Date() })
        .where(and(eq(discoveryJobs.id, d.jobId), inArray(discoveryJobs.status, [...d.failWhileStatus]))),
    'discovery.resultDelivery.markFailed'));
  } catch (dbErr) {
    console.error(`[AgentWs] Additionally failed to mark discovery job ${d.jobId} as failed:`, dbErr);
    captureException(dbErr, undefined, discoveryDeliveryTags(d, 'discovery_mark_failed'));
  }
}

/** Sentry tags that find the job from the event: after the commit, the event is the only record of a lost delivery. */
function discoveryDeliveryTags(d: DiscoveryResultsDelivery, phase: string): Record<string, string> {
  return { command_result_phase: phase, discovery_job_id: d.jobId, org_id: d.orgId, site_id: d.siteId, source: d.meta.source };
}

// #3530: every persistence handler below PROPAGATES its failure. Both
// transports run it inside the transaction that also holds the command's
// terminal compare-and-set, so a throw rolls that transition back and the
// transport parks the row as `result_processing_failed` (reopenable) — the
// command history never claims "completed" for a result that was not
// recorded. Logging + Sentry capture happen once, at the transport, tagged
// with the command type and id. Only genuinely best-effort side effects
// (custom-field write-back, exit-code alerts, verification enqueues) keep a
// local catch.
async function handleBackupVerificationResult({ result, stdout, commandId }: Parameters<CommandResultHandler>[0]): Promise<void> {
  await processBackupVerificationResult(commandId, {
    status: result.status,
    stdout,
    error: result.error,
    errorCode: result.errorCode,
  });
}

async function handleVmRestoreResult({ command, result, resolvedDeviceId, commandId }: Parameters<CommandResultHandler>[0]): Promise<void> {
  await updateRestoreJobByCommandId({
    commandId: commandId,
    deviceId: resolvedDeviceId,
    commandType: command.type,
    result,
  });
}

/**
 * W05a `bare_metal_rebuild`: close the restore_jobs row by the
 * transport-authorized command id (same as every queued restore), then apply
 * the terminal status to the recovery row for a rebuild host whose
 * /bmr/recover/progress posts never reached the server. The progress route
 * stays the primary path — applyRebuildCommandResult is idempotent on a row
 * it already terminalised.
 */
async function handleBareMetalRebuildResult({ command, result, resolvedDeviceId, commandId }: Parameters<CommandResultHandler>[0]): Promise<void> {
  await updateRestoreJobByCommandId({
    commandId,
    deviceId: resolvedDeviceId,
    commandType: command.type,
    result,
  });

  const payload =
    command.payload && typeof command.payload === 'object' && !Array.isArray(command.payload)
      ? (command.payload as Record<string, unknown>)
      : {};
  const recoveryId = typeof payload.recoveryId === 'string' && UUID_REGEX.test(payload.recoveryId) ? payload.recoveryId : null;
  // The recovery was created in the host's org (queueBareMetalRebuild passes
  // expectedOrgId), so the enqueue-time org is the scope for this write.
  const orgId = typeof command.submittedOrgId === 'string' ? command.submittedOrgId : null;
  if (!recoveryId || !orgId) return;

  // Idempotent on a row the progress route already terminalised, so a
  // resubmission after a rolled-back attempt is safe.
  await applyRebuildCommandResult({ recoveryId, orgId, result: result as unknown as Record<string, unknown> });
}

async function handleProviderBackedBackupResult({ command, result, resolvedDeviceId, stdout }: Parameters<CommandResultHandler>[0]): Promise<void> {
  const payload =
    command.payload && typeof command.payload === 'object' && !Array.isArray(command.payload)
      ? command.payload as Record<string, unknown>
      : {};
  const backupJobId =
    typeof payload.backupJobId === 'string'
      ? payload.backupJobId
      : typeof payload.jobId === 'string' && UUID_REGEX.test(payload.jobId)
        ? payload.jobId
        : null;

  if (backupJobId) {
    const [backupJob] = await db
      .select({
        id: backupJobs.id,
        orgId: backupJobs.orgId,
        deviceId: backupJobs.deviceId,
      })
      .from(backupJobs)
      .where(
        and(
          eq(backupJobs.id, backupJobId),
          eq(backupJobs.deviceId, resolvedDeviceId)
        )
      )
      .limit(1);

    if (backupJob) {
      const read = readBackupResultPayload(
        result.status, tryParseBackupResultPayload(result.result, stdout), result.error || result.stderr);
      if (!read.ok) {
        // The agent's status is not passed on: it did not fail, so the upload
        // stays protected and a search of the storage can still adopt it.
        await applyBackupCommandResultToJob({
          jobId: backupJob.id,
          orgId: backupJob.orgId,
          deviceId: backupJob.deviceId,
          resultStatus: 'failed',
          result: { error: read.error },
        });
      } else {
        await applyBackupCommandResultToJob({
          jobId: backupJob.id,
          orgId: backupJob.orgId,
          deviceId: backupJob.deviceId,
          resultStatus: result.status,
          // Provider-backed backups do not report `partial` today, but this
          // path parses the agent's status and must not be the one place
          // that silently discards it.
          agentStatus: read.data.status,
          result: {
            ...read.data,
            error: read.error,
          },
          // Reached only after the terminal compare-and-set on this
          // device's own dispatched command row.
          dispatchExpectationVerified: true,
        });
      }
    }
  }
}

async function handleVaultConfigureResult({ command, result, resolvedDeviceId }: Parameters<CommandResultHandler>[0]): Promise<void> {
  await applyVaultConfigureCommandResult({
    deviceId: resolvedDeviceId,
    command,
    resultStatus: result.status,
    stderr: result.stderr,
    error: result.error,
  });
}

async function handleVaultSyncResult({ command, result, resolvedDeviceId, stdout }: Parameters<CommandResultHandler>[0]): Promise<void> {
  await applyVaultSyncCommandResult({
    deviceId: resolvedDeviceId,
    command,
    resultStatus: result.status,
    stdout,
    stderr: result.stderr,
    error: result.error,
  });
}

/** Called only after the transport has bound the result to its dispatched target.
 * The update stays in the agent's org-scoped DB context; RETURNING supplies the
 * authoritative org for the log, never an agent-supplied organization id.
 *
 * Only the poll still pending for the device (`pollId`, the poll's command id)
 * writes status, and the failure consumes it: a late failure of an earlier
 * poll does not overwrite the outcome of a newer one.
 */
export async function recordSnmpPollFailure(snmpDeviceId: string, deviceId: string, error: string, pollId: string): Promise<void> {
  const { snmpDevices } = await import('../db/schema');
  const lastError = redactSecretsFromOutput(error).slice(0, 500);
  const [updated] = await db.update(snmpDevices)
    .set({ lastError, lastErrorAt: new Date(), lastStatus: 'warning', pendingPollId: null })
    .where(snmpPendingPollCondition(snmpDevices, snmpDeviceId, pollId))
    .returning({ orgId: snmpDevices.orgId });
  if (updated) {
    console.warn('[AgentWs] SNMP poll failed', { deviceId, orgId: updated.orgId, snmpDeviceId, error: lastError });
  }
}

/** The device row, while `pollId` is the poll pending for it. */
function snmpPendingPollCondition(
  snmpDevices: typeof import('../db/schema').snmpDevices,
  snmpDeviceId: string,
  pollId: string,
) {
  return and(eq(snmpDevices.id, snmpDeviceId), eq(snmpDevices.pendingPollId, pollId));
}

async function handleSnmpPollResult({ agentId, command, result, commandId, resolvedDeviceId }: Parameters<CommandResultHandler>[0]): Promise<void> {
  const payload = command.payload as Record<string, unknown> | null;
  const expectedDeviceId = typeof payload?.deviceId === 'string' ? payload.deviceId : null;
  const snmpData = result.result as {
    deviceId?: string;
    metrics?: SnmpMetricResult[];
    protocol?: number;
    success?: boolean;
  } | undefined;

  if (!expectedDeviceId || (snmpData?.deviceId && snmpData.deviceId !== expectedDeviceId)) {
    console.warn(
      `[AgentWs] Rejecting mismatched SNMP result ${commandId} from agent ${agentId}: ` +
      `sentDevice=${snmpData?.deviceId ?? 'none'} expected=${expectedDeviceId ?? 'none'}`
    );
    return;
  }
  if (result.status !== 'completed' || snmpData?.success === false) {
    await recordSnmpPollFailure(expectedDeviceId, resolvedDeviceId, result.error || 'SNMP poll failed', commandId);
    return;
  }
  if (snmpData?.deviceId && Array.isArray(snmpData.metrics)) {
    if (isRedisAvailable() || snmpData.metrics.length === 0) {
      const { snmpDevices } = await import('../db/schema');
      await db.update(snmpDevices)
        .set({ lastError: null, lastErrorAt: null })
        .where(snmpPendingPollCondition(snmpDevices, expectedDeviceId, commandId));
      if (snmpData.metrics.length === 0) return;
      const metrics = snmpData.metrics;
      // Exit the held org-scoped transaction context for the Redis
      // round-trips (#1105) — see the note on the monitor-result branch.
      // The command id is matched against the device's pending poll by the
      // result worker; a result for a poll the server did not send is refused.
      await runOutsideDbContext(() => enqueueSnmpPollResults(expectedDeviceId, metrics, commandId, snmpData.protocol));
    } else {
      // Redis not available — log warning about dropped metrics and mark status
      console.warn(`[AgentWs] Redis unavailable, dropping ${snmpData.metrics.length} SNMP metrics for device ${expectedDeviceId}`);
      const { snmpDevices } = await import('../db/schema');
      await db
        .update(snmpDevices)
        .set({
          lastPolled: new Date(),
          // The device answered; only our own pipeline failed. Clear the
          // failure backoff (#3217) so a Redis outage doesn't march every
          // healthy SNMP target to 'offline' and a one-hour interval.
          lastPollAttemptedAt: new Date(),
          consecutiveFailures: 0,
          lastStatus: 'warning',
          lastError: null,
          lastErrorAt: null
        })
        .where(snmpPendingPollCondition(snmpDevices, expectedDeviceId, commandId));
    }
  }
}

/** W03 (#5612): `proposalId` rides every CAS rung's RETURNING so the terminal
 *  convergence point below can enqueue verification without a second read.
 *  A function, not a module-level const: many route suites mock `../db/schema`
 *  with a narrow table set, and a const would dereference `scriptExecutions`
 *  at import time and fail every one of them. */
function terminalExecutionProjection() {
  return {
    id: scriptExecutions.id,
    scriptId: scriptExecutions.scriptId,
    proposalId: scriptExecutions.proposalId,
    // #6690: the exit-code alert needs the execution's own org and trigger lane.
    orgId: scriptExecutions.orgId,
    triggerType: scriptExecutions.triggerType,
    // #7277: identifies the automation run that queued the execution, so the
    // public terminal event carries what the fan-out's loop guard needs.
    automationRunId: scriptExecutions.automationRunId,
  } as const;
}

type TerminalExecution = {
  id: string;
  scriptId: string | null;
  proposalId: string | null;
  orgId: string;
  triggerType: ScriptTriggerType;
  automationRunId: string | null;
};

function isCustomFieldWritesEnvelope(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && 'customFieldWrites' in value;
}

async function handleScriptResult({ agentId, command, result, resolvedDeviceId, stdout: transportStdout }: Parameters<CommandResultHandler>[0]): Promise<void> {
  // #6537 — both ingest transports fall back to `JSON.stringify(result.result)`
  // when the agent sent no stdout (generic handlers deliver their structured
  // output that way). The agent sends no stdout at all when every line a script
  // printed was a `::breeze:custom-fields::` marker it stripped, so the
  // transport synthesized the #2698 customFieldWrites envelope as "output".
  // Persisting that showed the operator `{"customFieldWrites":…}` as what the
  // script printed — which reads as proof the write landed even when every
  // field was rejected. Narrowed to exactly that envelope so no other caller's
  // stdout changes meaning.
  const stdout = result.stdout === undefined && isCustomFieldWritesEnvelope(result.result)
    ? undefined
    : transportStdout;
  // Which write we are on, for the shared catch below. This function now runs a
  // five-step compare-and-swap ladder inside ONE try; without a phase tag every
  // failure reaches Sentry with the same three context fields and the same
  // grouping, so "the cancel-confirm CAS threw" is indistinguishable from "the
  // batch counter threw" without reading the stack by hand.
  let phase = 'custom-fields';
  try {
    const payload = command.payload as Record<string, unknown> | null;
    const executionId = payload?.executionId as string | undefined;

    // #2698 — a script may write its own device's custom fields by emitting
    // `::breeze:custom-fields:: {...}` on stdout (or, from agent Wave 3, a
    // versioned `result.customFieldWrites` envelope). Deliberately placed
    // ahead of the executionId guards and outside the exit-code branch: a
    // script that discovers a fact and then exits non-zero, or that was
    // dispatched without a (valid) executionId, has still discovered it.
    //
    // Its own try/catch: losing a custom-field write must never cost the
    // stdout persistence this handler exists for. That is exactly the
    // regression class documented at length below (#3162, #3607).
    let customFieldResult: ScriptCustomFieldWriteSummary | null = null;
    try {
      // #3530: a SAVEPOINT, because both transports now run this handler in
      // the transaction that also holds the command's terminal CAS. Without
      // it a Postgres error in the write-back would be caught here but leave
      // that transaction aborted — the stdout write below would then fail
      // too and the whole result would be parked, the exact loss this catch
      // exists to prevent. Same pattern as evaluateScriptExitCodeAlert.
      customFieldResult = await withDbTransaction(() => applyScriptCustomFieldWrites({
        deviceId: resolvedDeviceId,
        agentId,
        commandId: command.id,
        stdout,
        resultEnvelope: result.result,
      }));
      if (customFieldResult && customFieldResult.rejected.length > 0) {
        console.warn('[AgentWs] script custom-field write-back rejected entries', {
          commandId: command.id,
          deviceId: resolvedDeviceId,
          rejected: customFieldResult.rejected,
        });
      }
    } catch (err) {
      // The summary is discarded rather than partially persisted: a half-built
      // summary would misreport what actually landed. Engineering still sees
      // the failure via Sentry; the operator sees a run with no write-back,
      // which is the honest reading of "we do not know what happened".
      console.error(`[AgentWs] Custom-field write-back failed for command ${command.id}:`, err);
      captureException(err, undefined, { commandId: command.id, agentId });
      customFieldResult = null;
    }

    // #3162: `script_executions.id` is a uuid column, so a non-uuid
    // executionId makes the UPDATE below throw with `invalid input syntax for
    // type uuid` — swallowed by the catch at the bottom of this function,
    // taking the agent's stdout with it.
    //
    // Nothing should mint a non-uuid executionId any more (the automation
    // `execute_command` action, the only producer, now omits the field
    // entirely). This guard is for commands queued BEFORE that deploy and still
    // in flight, so it reports rather than silently skipping: a fresh non-uuid
    // id means an unknown producer is sending garbage.
    if (executionId && !PG_UUID_REGEX.test(executionId)) {
      console.warn(
        `[AgentWs] Skipping script_executions update for non-uuid executionId ${executionId} (command ${command.id})`
      );
      captureException(
        new Error('Non-uuid executionId in script command payload'),
        undefined,
        { commandId: command.id, agentId, executionId },
      );
      return;
    }
    if (executionId) {
      let scriptStatus: 'completed' | 'failed' | 'timeout';
      if (result.status === 'completed') {
        scriptStatus = result.exitCode && result.exitCode !== 0 ? 'failed' : 'completed';
      } else if (result.status === 'timeout') {
        scriptStatus = 'timeout';
      } else {
        scriptStatus = 'failed';
      }

      const executionValues = {
        status: scriptStatus,
        completedAt: new Date(),
        exitCode: result.exitCode ?? null,
        // #2434: script output/errors surface to scripts:read users in the
        // web UI — redact secrets before persistence (idempotent when the
        // ingest chokepoint already redacted error/stderr).
        stdout: stdout != null ? redactSecretsFromOutput(stdout) : null,
        stderr: redactOptionalSecretText(result.stderr) ?? null,
        errorMessage: redactOptionalSecretText(result.error) ?? null,
        // #2698 — null for every run that wrote nothing, the vast majority.
        customFieldResult,
      };

      // #3525 closer 1 of 5 — the ORIGINAL script's own result closing a
      // `cancelling` execution. This MUST run before both branches below:
      // the primary CAS matches `pending|queued|running` and the #3607 branch
      // matches swept `timeout|failed` rows, so a `cancelling` row matches
      // neither and the agent's real output would fall through to the
      // "matched nothing" path at the bottom and be discarded.
      //
      // Two writes, not one, because the honesty contract splits here:
      //
      //  1. PROVEN — the agent marked the result as cancelled AND named the
      //     cancel command it acted on. Pinning `cancel_command_id` is what
      //     stops a stale or retried cancel being credited with a kill it did
      //     not do. `cancelled: true` with no id is what a pre-#3525 agent
      //     answers after a non-blocking signal: a request, not a receipt, so
      //     it is deliberately NOT enough to reach this write (same rule as
      //     `resolveCancelAckOutcome`).
      //  2. UNPROVEN — everything else that arrives while `cancelling`. The
      //     process reached a real outcome, so keep it (OD9-C) and record the
      //     losing cancel request in `cancel_state` alone. `status` is never
      //     `cancelled` here: we cannot prove the stop.
      //
      // Both fields are declared on `commandResultSchema` (#10377). Until they
      // were, the transport parse stripped them and the PROVEN write below was
      // unreachable from a real agent.
      const cancelledMarker = result.cancelled === true;
      const markerCommandId = result.cancelledByCommandId ?? null;

      phase = 'cancel-confirm-cas';
      let cancelClosed: TerminalExecution[] = [];
      let cancelConfirmed = false;
      if (cancelledMarker && markerCommandId) {
        cancelClosed = await db
          .update(scriptExecutions)
          .set({ ...executionValues, status: 'cancelled' as const, cancelState: 'confirmed' as const })
          .where(and(
            eq(scriptExecutions.id, executionId),
            eq(scriptExecutions.deviceId, resolvedDeviceId),
            eq(scriptExecutions.status, 'cancelling'),
            eq(scriptExecutions.cancelCommandId, markerCommandId),
          ))
          .returning(terminalExecutionProjection());
        cancelConfirmed = cancelClosed.length > 0;
      }
      if (cancelClosed.length === 0) {
        phase = 'cancel-unconfirmed-cas';
        cancelClosed = await db
          .update(scriptExecutions)
          .set({ ...executionValues, cancelState: 'unconfirmed' as const })
          .where(and(
            eq(scriptExecutions.id, executionId),
            eq(scriptExecutions.deviceId, resolvedDeviceId),
            eq(scriptExecutions.status, 'cancelling'),
          ))
          .returning(terminalExecutionProjection());
      }

      let updatedExecutions: TerminalExecution[] = [];
      // #7279: set when the #3607 recovery below records this result onto an
      // execution a server sweep already terminalised.
      let recoveredLateResult = false;
      let effectiveExecution = cancelClosed[0] ?? null;

      if (cancelClosed.length === 0) {
        phase = 'primary-cas';
        updatedExecutions = await db
          .update(scriptExecutions)
          .set(executionValues)
          .where(and(
            eq(scriptExecutions.id, executionId),
            eq(scriptExecutions.deviceId, resolvedDeviceId),
            inArray(scriptExecutions.status, ['pending', 'queued', 'running'])
          ))
          .returning(terminalExecutionProjection());
        effectiveExecution = updatedExecutions[0] ?? null;

        // #3607 — second chance for an execution a server-side sweep already
        // stamped terminal.
        //
        // Widening the device_commands acceptance predicate lets a result that
        // arrives after the 60s `waitForCommandResult` deadline reach this
        // handler at all, but the execution row can meanwhile have been stamped
        // by `jobs/staleCommandReaper.ts`. The guard above would then drop the
        // real stdout at the last step — the same defect one table over.
        //
        // The predicate is NOT `status = 'timeout'`. The reaper derives the
        // execution status from the COMMAND row, and in exactly the #3607
        // scenario that row is `failed` with `result.status = 'timeout'`, so the
        // reaper stamps the execution **'failed'** (with its "#3097 delivered but
        // never recorded" message), not 'timeout'. Keying on 'timeout' alone
        // would leave the dominant path still losing output.
        //
        // So the discriminator is "this execution never received the agent's
        // output": no exit code and no stdout. Every server-side sweep leaves
        // both NULL; the only writer that fills them is this function, and it is
        // only reachable once the caller's compare-and-set has already
        // transitioned the command row — so a duplicate frame cannot get here to
        // overwrite a genuine earlier result.
        //
        // Deliberately does NOT touch the batch counters. Every writer of a
        // terminal execution status already incremented one of them for this
        // device, so the batch's slot is spent — bumping again would push
        // devicesCompleted + devicesFailed past devicesTargeted and corrupt the
        // batch's completion accounting. The cost is that a recovered success
        // stays attributed to devicesFailed in the batch summary, which is the
        // approximation the reaper already made; the per-execution row (the one
        // the UI and the AI read) is now correct.
        if (updatedExecutions.length === 0) {
            phase = 'recovery-3607';
          const recovered = await db
            .update(scriptExecutions)
            .set(executionValues)
            .where(and(
              eq(scriptExecutions.id, executionId),
              eq(scriptExecutions.deviceId, resolvedDeviceId),
              inArray(scriptExecutions.status, ['timeout', 'failed']),
              isNull(scriptExecutions.exitCode),
              isNull(scriptExecutions.stdout)
            ))
            .returning(terminalExecutionProjection());

          if (recovered.length > 0) {
            effectiveExecution = recovered[0] ?? null;
            recoveredLateResult = true;
            console.warn(
              `[AgentWs] #3607 recovered late script result onto swept execution ${executionId} (command ${command.id})`
            );
          } else {
            // Both updates matched nothing. Before this PR that outcome was
            // unreachable for a late result — the command lookup rejected it
            // upstream and `processOrphanedCommandResult` logged the drop. Now
            // that acceptance is widened, this is the ONE remaining way an
            // agent's real output can be discarded here, so it must not be
            // silent (the #3162 lesson, two blocks down: report, never skip
            // quietly).
            const [current] = await db
              .select({
                status: scriptExecutions.status,
                exitCode: scriptExecutions.exitCode,
                deviceId: scriptExecutions.deviceId,
              })
              .from(scriptExecutions)
              .where(eq(scriptExecutions.id, executionId))
              .limit(1);
            const currentStatus = current?.status ?? 'row-missing';

            // #3525 closer 3 — a late original result after the cancellation
            // already terminalised the row.
            //
            // This block used to drop the output on the floor, with a comment
            // asserting that was the CORRECT outcome because "the operator asked
            // for the run to be abandoned". That is the design bug written down:
            // an operator who stops a script wants to see how far it got, and
            // the partial stdout is the only record of that. So fill the output
            // columns and NOTHING else — no status change, no cancel_state
            // change, no batch accounting, no automation-action closure, since
            // whichever closer terminalised this row already consumed all four.
            //
            // Deliberately NOT gated on `cancel_state`: a *confirmed* cancel has
            // partial output worth keeping just as much as an unconfirmed one.
            // `exit_code IS NULL` is the idempotency guard — it is the marker
            // every server-side sweep leaves behind and this is its only writer,
            // so a duplicate frame cannot overwrite a genuine earlier recovery.
            if (currentStatus === 'cancelled') {
              phase = 'late-output-3525';
              const outputRecovered = await db
                .update(scriptExecutions)
                .set({
                  stdout: executionValues.stdout,
                  stderr: executionValues.stderr,
                  exitCode: executionValues.exitCode,
                })
                .where(and(
                  eq(scriptExecutions.id, executionId),
                  eq(scriptExecutions.status, 'cancelled'),
                  isNull(scriptExecutions.exitCode),
                ))
                .returning({ id: scriptExecutions.id });
              // The write is CHECKED, not assumed — the #3607 block above does
              // the same. Logging "recovered" unconditionally would print a
              // success line for a frame whose output was in fact discarded,
              // which is precisely what makes a later "why is this execution's
              // output truncated" report un-debuggable.
              if (outputRecovered.length > 0) {
                // No captureException: this is an expected race, not a defect.
                console.warn('[AgentWs] #3525 recovered late output onto a cancelled execution', {
                  executionId,
                  commandId: command.id,
                  resolvedDeviceId,
                });
              } else {
                // A duplicate or second late frame; the first one already filled
                // the output. Still not a defect — but it is a DROP, and saying
                // so is the difference between a trail and a lie.
                console.warn('[AgentWs] #3525 discarded late output for a cancelled execution that already has an exit code', {
                  executionId,
                  commandId: command.id,
                  resolvedDeviceId,
                  currentExitCode: current?.exitCode ?? null,
                });
              }
              return;
            }

            const message = 'Late script result matched no script_executions row';
            console.warn(`[AgentWs] ${message}`, {
              executionId,
              commandId: command.id,
              resolvedDeviceId,
              currentStatus,
              currentExitCode: current?.exitCode ?? null,
              currentDeviceId: current?.deviceId ?? null,
            });
            // The `cancelled` carve-out that used to live here is gone: that
            // case now returns above, having actually kept the output.
            captureException(new Error(message), undefined, {
              executionId,
              commandId: command.id,
              resolvedDeviceId,
              currentStatus,
            });
          }
        }
      }

      if (effectiveExecution) {
        await applyAutomationActionTerminal({
          source: 'script_execution',
          scriptExecutionId: effectiveExecution.id,
          // #3525: a proven cancel closes the automation action as `cancelled`,
          // never `failed`. The agent reports a killed process as `failed` with
          // exit -1, so passing `scriptStatus` straight through would make an
          // automation step read "failed" when the operator stopped it — the
          // same dishonesty the execution row itself now avoids. An UNPROVEN
          // cancel keeps the real outcome here too, for the same reason.
          terminalStatus: cancelConfirmed
            ? 'cancelled'
            : scriptStatus === 'completed' ? 'succeeded' : 'failed',
          output: executionValues.stdout,
          error: executionValues.errorMessage ?? executionValues.stderr,
          completedAt: executionValues.completedAt,
        });

        // #6690 — the script's opt-in exit-code → alert mapping. Runs after the
        // execution row above is written; never throws (own savepoint + catch).
        // Only a real exit code is a verdict: a proven cancel, a timeout or a
        // failure to run neither raises nor clears the alert.
        if (!cancelConfirmed && result.status === 'completed' && typeof result.exitCode === 'number') {
          await evaluateScriptExitCodeAlert({
            executionId: effectiveExecution.id,
            scriptId: effectiveExecution.scriptId,
            orgId: effectiveExecution.orgId,
            deviceId: resolvedDeviceId,
            triggerType: effectiveExecution.triggerType,
            exitCode: result.exitCode,
            stderr: executionValues.stderr,
          });
        }

        // AI Suggested Fixes W1 (D-a) — advance any fix attempt riding on this
        // execution. Inline, own savepoint, never throws; NOT a public event.
        // A late result also reconciles an attempt the sweep's verdict already
        // closed (#7279, scriptTerminalHook lateResultWrites).
        await advanceOutcomesForTerminalExecution({
          executionId: effectiveExecution.id,
          status: cancelConfirmed ? 'cancelled' : scriptStatus,
          completedAt: executionValues.completedAt,
          lateResult: recoveredLateResult,
        });

        if (effectiveExecution.proposalId) {
          // W03 (#5612, spec §4.9): the proposal's verification claim is
          // evaluated AFTER the execution reaches a terminal state, by an
          // independent device read — never inferred from this result frame,
          // which is why a failed run still enqueues. Wrapped: a Redis hiccup
          // must not fail result ingestion, which is the durable record. The
          // proposal simply stays `executed` and the card shows "verification
          // pending" rather than losing the output.
          try {
            // #1105: never hold the ambient DB context across a Redis round-trip.
            await runOutsideDbContext(() => enqueueScriptVerify({
              proposalId: effectiveExecution.proposalId as string,
              executionId: effectiveExecution.id,
              attempt: 1,
            }));
          } catch (err) {
            console.error(`[AgentWs] script-verify enqueue failed for execution ${effectiveExecution.id}:`, err);
            captureException(err, undefined, { area: 'script_verify_enqueue', executionId: effectiveExecution.id });
          }
        }
      }

      // Update batch counters if this is part of a batch.
      //
      // The #3607 recovery is excluded for the reason documented there: the
      // sweep that stamped that row terminal already spent its batch slot, so
      // counting again would push devicesCompleted + devicesFailed past
      // devicesTargeted.
      //
      // #3525: the cancellation CAS is the OPPOSITE case and MUST count. It is
      // the writer that terminalises the row, and no earlier writer spent the
      // slot — `applyScriptCancelAck` never touches the batch, the cancel
      // request only moves the row to the transient `cancelling`, and once this
      // handler lands the row is terminal (`cancelled`, or the real outcome)
      // and therefore outside BOTH reapers' predicates forever. Skipping it
      // meant `devicesCompleted + devicesFailed` could never reach
      // `devicesTargeted`, so the batch's completion check never fired and
      // every multi-device run containing one cancelled device stayed `pending`
      // permanently — the same never-terminal defect this wave exists to kill,
      // one level up. There is no `devicesCancelled` column (batch cancel is
      // out of scope, OD5-B), so a cancel counts through the same
      // completed/failed mapping every other writer uses.
      const countedExecution = updatedExecutions[0] ?? cancelClosed[0] ?? null;
      const batchId = payload?.batchId as string | undefined;
      phase = 'batch-counters';
      // A proposal-backed execution has no library script and is never part of
      // a batch (script_execution_batches.script_id is NOT NULL), so the
      // counter update only applies to rows that carry a script_id.
      if (batchId && countedExecution && countedExecution.scriptId) {
        const counterField = scriptStatus === 'completed' ? 'devicesCompleted' : 'devicesFailed';
        await db
          .update(scriptExecutionBatches)
          .set({
            [counterField]: sql`${scriptExecutionBatches[counterField]} + 1`
          })
          .where(and(
            eq(scriptExecutionBatches.id, batchId),
            eq(scriptExecutionBatches.scriptId, countedExecution.scriptId)
          ));
      }

      // #7277 — public script.completed / script.failed. Keyed on the same fence
      // as the batch counter: only the writer that TERMINALISED the row emits,
      // so the #3607 recovery and #3525 late-output paths (rows a sweep already
      // closed, and already announced) never double-fire automations. A proven
      // cancel emits nothing. Deferred until the surrounding transaction
      // commits. Registered LAST on purpose: the REST ingest path runs this
      // handler in a SAVEPOINT of a request transaction that still commits
      // after the savepoint rolls back (it parks the command), and a task
      // registered inside a rolled-back savepoint is not dropped. Nothing after
      // this point can throw, so the event is only queued for a final state.
      if (countedExecution && !cancelConfirmed) {
        emitScriptTerminalEvent({
          executionId: countedExecution.id,
          orgId: countedExecution.orgId,
          deviceId: resolvedDeviceId,
          scriptId: countedExecution.scriptId,
          triggerType: countedExecution.triggerType,
          automationRunId: countedExecution.automationRunId ?? null,
          exitCode: executionValues.exitCode,
          status: scriptStatus,
        });
      }
    }
  } catch (err) {
    // #3162 lived undetected because this catch logged to the container and
    // nothing else — a swallowed 22P02 silently discarded every automation's
    // script output. #3530 goes further: the failure PROPAGATES, so the
    // transport rolls back the command's terminal transition and parks it as
    // result_processing_failed rather than reporting a completed run with no
    // recorded output. The phase is logged here because the transport's
    // Sentry capture cannot see it.
    console.error(
      `[AgentWs] Failed to process script result for ${agentId} ` +
      `(command ${command.id}, execution ${String((command.payload as Record<string, unknown> | null)?.executionId ?? '')}, phase ${phase}):`,
      err,
    );
    throw err;
  }
}

async function handleSensitiveDataResult({ command, result, stdout }: Parameters<CommandResultHandler>[0]): Promise<void> {
  const { handleSensitiveDataCommandResult } = await import('../routes/agents/helpers');
  await handleSensitiveDataCommandResult(command, {
    status: result.status,
    exitCode: result.exitCode,
    stdout,
    stderr: result.stderr,
    durationMs: result.durationMs,
    error: result.error,
  } as any);
}

async function handleCisResult({ command, result, stdout }: Parameters<CommandResultHandler>[0]): Promise<void> {
  const { handleCisCommandResult } = await import('../routes/agents/helpers');
  await handleCisCommandResult(command, {
    status: result.status,
    exitCode: result.exitCode,
    stdout,
    stderr: result.stderr,
    durationMs: result.durationMs,
    error: result.error,
  } as any);
}

/**
 * #10376: the websocket transport dispatches ONLY through this registry, so
 * until the security types were listed here every WS-delivered security
 * result was dropped — a `security_scans` row stayed `running` (and an IOC
 * sweep never finished), no threat was ingested, and quarantine/remove/restore
 * never moved the threat row. The REST route keeps its inline call (these
 * types are deliberately absent from its REGISTRY_DISPATCHED_COMMAND_TYPES),
 * so each transport runs the same leaf exactly once.
 */
async function handleSecurityResult({ command, result, stdout }: Parameters<CommandResultHandler>[0]): Promise<void> {
  const { handleSecurityCommandResult } = await import('../routes/agents/helpers');
  await handleSecurityCommandResult(command, {
    status: result.status,
    exitCode: result.exitCode,
    stdout,
    stderr: result.stderr,
    durationMs: result.durationMs,
    error: result.error,
  });
}

const peripheralPolicyResultV2Schema = z.object({
  schemaVersion: z.literal(2),
  phase: z.enum(['clear_legacy', 'enforce']),
  revision: z.number().int().positive(),
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  outcome: z.enum(['applied', 'rejected']),
  reasonCode: z.enum([
    'wrong_identity',
    'lower_revision',
    'revision_digest_conflict',
    'malformed_digest',
    'invalid_payload',
    'detection_failed',
    'enforcement_failed',
    'persistence_failed',
  ]).optional(),
});

async function handlePeripheralPolicyV2Result({
  commandId,
  result,
  resolvedDeviceId,
}: Parameters<CommandResultHandler>[0]): Promise<void> {
  const parsed = peripheralPolicyResultV2Schema.safeParse(result.result);
  if (!parsed.success) {
    console.warn(`[AgentWs] Ignoring malformed peripheral v2 result for command ${commandId}`);
    return;
  }
  await handlePeripheralPolicyResultV2(resolvedDeviceId, commandId, parsed.data);
}

async function handlePamActuationV2Result({
  agentId,
  commandId,
  result,
  resolvedDeviceId,
}: Parameters<CommandResultHandler>[0]): Promise<CommandResultHandlerOutcome> {
  const parsed = pamAgentResultV2Schema.safeParse(result.result);
  if (!parsed.success) {
    console.warn(`[AgentWs] Ignoring malformed PAM v2 result for command ${commandId}`);
    return;
  }
  const classification = await recordPamActuationResult({
    agentId,
    deviceId: resolvedDeviceId,
    commandId,
    result: parsed.data,
  });
  return { kind: 'pam', classification };
}

/**
 * #3525 closer 2 of 5. The agent's `script_cancel` ack is the ONLY evidence
 * that lets an execution terminalise as `cancelled`, so it must never be
 * silently dropped on either transport. Imported dynamically for the same
 * reason the route-level dispatch is: `scriptCancellation` pulls the scripts
 * schema module into the graph, and several suites here partially mock
 * `db/schema`.
 */
async function handleScriptCancelResult({ commandId, result }: Parameters<CommandResultHandler>[0]): Promise<void> {
  // #3530: propagates like every persistence handler. A lost ack still leaves
  // the execution in `cancelling` until the sweep (closer 5) records
  // `unconfirmed` — but the cancel command itself is now parked as
  // result_processing_failed (reopenable) instead of reading "completed".
  const { applyScriptCancelAck } = await import('./scriptCancellation');
  await applyScriptCancelAck({
    // The transport-authorized id, never one read off the payload — same
    // invariant as every other handler in this file.
    cancelCommandId: commandId,
    result: (result ?? null) as Record<string, unknown> | null,
  });
}

/**
 * §13 row 9: filesystem_analysis results delivered over the WebSocket were
 * never persisted. The scan is dispatched with `preferHeartbeat: false`, so the
 * socket is the NORMAL leg — the handler existed only on the HTTP route
 * (routes/agents/commands.ts:525), and a completed scan silently wrote nothing.
 *
 * The HTTP leg keeps its direct call: its registry dispatch is gated on the
 * separate REGISTRY_DISPATCHED_COMMAND_TYPES allowlist, which this type is
 * deliberately NOT added to, so nothing is saved twice.
 *
 * `orgId` is not a handler parameter, so it is read from the device the
 * transport already authorized — the same shape handleDiscoveryResult uses for
 * its job lookup.
 */
async function handleFilesystemAnalysisResult({
  agentId,
  command,
  result,
  resolvedDeviceId,
  commandId,
}: Parameters<CommandResultHandler>[0]): Promise<CommandResultHandlerOutcome> {
  const { handleFilesystemAnalysisCommandResult } = await import('../routes/agents/helpers');
  const [device] = await db
    .select({ orgId: devices.orgId })
    .from(devices)
    .where(eq(devices.id, resolvedDeviceId))
    .limit(1);
  if (!device) {
    console.warn(
      `[commandResultHandlers] filesystem_analysis result ${commandId} for unknown device ${resolvedDeviceId}; dropped`
    );
    // A dropped scan result is silent data loss otherwise: nothing but this
    // console line (which most deployments don't ship) ever showed it. An event
    // code, not captureException: scrubEvent redacts an exception's value and
    // drops the unallowlisted id tags, so that report arrived contentless (#8024).
    captureMessage('filesystem_analysis result dropped: unknown device', {
      eventCode: 'filesystem_analysis_result_unknown_device',
    });
    return;
  }
  return handleFilesystemAnalysisCommandResult(command, result, device.orgId, agentId);
}

/**
 * The agent reports each result on both transports and whichever arrives first
 * settles the command, so both run this (#14401). It used to be inline in the
 * REST route: a result the socket delivered first left no policy recorded.
 */
const handleCollectAuditPolicyResult: CommandResultHandler = async ({ result, resolvedDeviceId, stdout }) => {
  if (result.status !== 'completed') return;
  const { processCollectedAuditPolicyCommandResult } = await import('./auditBaselineService');
  await processCollectedAuditPolicyCommandResult(resolvedDeviceId, stdout);
};

/**
 * An applied baseline is verified by collecting the policy again. The row is
 * written with the result, so a heartbeat can still claim it if the process
 * ends before the delivery, and for the organization the agent authenticated
 * under, so a device that has moved since gets none under its new one.
 *
 * Best-effort (#3530 classification): it records nothing about this result, so
 * a failure is reported and does not fail it. Hence the savepoint.
 */
const handleApplyAuditPolicyBaselineResult: CommandResultHandler = async ({ agentId, result, resolvedDeviceId, commandId }) => {
  if (result.status !== 'completed') return;
  const { queueCommandForExecution } = await import('./commandQueue');
  const expectedOrgId = getCurrentDbAccessContext()?.orgId;
  try {
    // Both transports run the handler in the agent's own organization context.
    if (!expectedOrgId) throw new Error('no organization context to queue the collection for');
    const queued = await withDbTransaction(() =>
      queueCommandForExecution(resolvedDeviceId, CommandTypes.COLLECT_AUDIT_POLICY, {}, {
        preferHeartbeat: false, expectedOrgId, deferDelivery: true,
      }));
    if (queued.command) {
      return followUpAfterCommit({
        label: 'commandResult.auditPolicyCollect.deliver', agentId, deliver: queued.deliver,
      });
    }
    if (isTenantInactiveRefusal(queued)) {
      // Expected while the device's organization or partner is not active.
      console.debug(`[commandResultHandlers] post-apply audit policy collection not queued for ${commandId}: tenant not active`);
      return;
    }
    throw new Error(queued.error ?? 'unknown error');
  } catch (err) {
    const message = `failed to enqueue post-apply audit policy collection for ${commandId}: ${err instanceof Error ? err.message : String(err)}`;
    console.error(`[commandResultHandlers] ${message}`);
    captureException(new Error(message, { cause: err }));
  }
};

/** Both transports authorize the command before invoking this registry. */
async function handleFileDeleteResult({ command, commandId, result }: Parameters<CommandResultHandler>[0]): Promise<void> {
  const payload = command.payload as Record<string, unknown> | null;
  if (typeof payload?.cleanupRunId !== 'string' || !payload.cleanupRunId) return;
  const { recordLateCleanupResult } = await import('./filesystemCleanupRuns');
  await recordLateCleanupResult({
    cleanupRunId: payload.cleanupRunId,
    commandId,
    path: typeof payload.path === 'string' ? payload.path : '',
    status: result.status,
    error: result.error,
    completedAt: new Date(),
  });
}

/**
 * Close an OS-native cleanup run (Disk Cleanup v2 §5.3).
 *
 * Registered HERE rather than mirrored off handleFilesystemAnalysisCommandResult
 * in routes/agents/helpers.ts, which is dispatched only by the HTTP leg
 * (routes/agents/commands.ts). agentWs.ts dispatches this registry and nothing
 * else, so a run whose result arrives over the live socket would otherwise
 * stay `running` until the stored run deadline — a failure that depends on
 * which transport the device happened to be using.
 */
export async function handleSystemCleanupRunResult(
  { command, result, resolvedDeviceId, stdout }: Parameters<CommandResultHandler>[0],
): Promise<void> {
  const payload = (command.payload ?? {}) as Record<string, unknown>;
  const runId = typeof payload.runId === 'string' ? payload.runId : null;
  if (!runId || !PG_UUID_REGEX.test(runId)) {
    console.warn(`[commandResultHandlers] system_cleanup_run ${command.id} has no usable runId; nothing to close`);
    return;
  }

  const [run] = await db
    .select({
      id: deviceFilesystemCleanupRuns.id,
      orgId: deviceFilesystemCleanupRuns.orgId,
      requestedBy: deviceFilesystemCleanupRuns.requestedBy,
      status: deviceFilesystemCleanupRuns.status,
    })
    .from(deviceFilesystemCleanupRuns)
    .where(and(
      eq(deviceFilesystemCleanupRuns.id, runId),
      eq(deviceFilesystemCleanupRuns.deviceId, resolvedDeviceId),
      eq(deviceFilesystemCleanupRuns.kind, 'system'),
    ))
    .limit(1);

  if (!run) return;

  // LATE RESULT (spec §13 #13). The run is already terminal — closed by the
  // lazy timeout, by an org-move cancel, or by a racing duplicate. The answer
  // is recorded, not applied: flipping a `failed` row back to `executed`
  // would contradict what the operator was already told and what the audit
  // already says, while dropping it silently would erase the only evidence
  // that the work DID happen (which matters when the freed bytes show up on
  // the next scan and nobody can explain them).
  // ONE representation of late evidence, whichever window the race lands in
  // (here, or below when the timeout commits between this read and the finish
  // CAS): the poll projection reads `executedActions.actions` and
  // `bytesReclaimed` for the run's own outcome, so late evidence must sit
  // beside them under `lateResult`, never replace them.
  const recordLateResult = (late: z.infer<typeof systemCleanupRunResultSchema> | null) =>
    db
      .update(deviceFilesystemCleanupRuns)
      .set({
        executedActions: sql`jsonb_set(
          COALESCE(${deviceFilesystemCleanupRuns.executedActions}, '{}'::jsonb),
          '{lateResult}',
          ${JSON.stringify({
            receivedAt: new Date().toISOString(),
            commandId: command.id,
            commandStatus: result.status,
            ...(late ? { actions: late.actions, volumes: late.volumes, freedBytes: late.freedBytes } : { unreadable: true }),
          })}::jsonb,
          true
        )`,
        updatedAt: new Date(),
      })
      .where(and(
        eq(deviceFilesystemCleanupRuns.id, runId),
        eq(deviceFilesystemCleanupRuns.deviceId, resolvedDeviceId),
        ne(deviceFilesystemCleanupRuns.status, 'running'),
      ));

  if (run.status !== 'running') {
    await recordLateResult(parseAgentJson(systemCleanupRunResultSchema, stdout));
    console.warn(
      `[commandResultHandlers] system_cleanup_run ${command.id} answered a ${run.status} run ${runId}; recorded as lateResult without changing its status`,
    );
    return;
  }

  const now = new Date();
  const finish = async (fields: Record<string, unknown>) => {
    const rows = await db
      .update(deviceFilesystemCleanupRuns)
      .set({ ...fields, updatedAt: now })
      .where(and(
        eq(deviceFilesystemCleanupRuns.id, runId),
        eq(deviceFilesystemCleanupRuns.status, 'running'),
      ))
      .returning({ id: deviceFilesystemCleanupRuns.id });
    return rows.length > 0;
  };

  if (result.status !== 'completed') {
    const agentError = result.error ?? result.stderr ?? null;
    await finish({
      status: 'failed',
      error: isUnknownCommandTypeError(agentError) ? AGENT_UPDATE_REQUIRED_ERROR : (agentError ?? 'the cleanup run failed'),
    });
    return;
  }

  const parsed = parseAgentJson(systemCleanupRunResultSchema, stdout);
  if (!parsed) {
    // Never `executed`: claiming a successful cleanup on output we could not
    // read is the one outcome a tech cannot act on.
    await finish({ status: 'failed', error: 'the agent returned an unreadable cleanup result' });
    return;
  }

  const succeeded = parsed.actions.filter((action) => action.status === 'completed').length;
  const status = succeeded > 0 ? 'executed' : 'failed';
  const failedCount = parsed.actions.length - succeeded;

  const finished = await finish({
    status,
    approvedAt: now,
    bytesReclaimed: parsed.freedBytes,
    executedActions: parsed,
    error: failedCount > 0 ? `${failedCount} cleanup action(s) did not complete` : null,
  });

  if (!finished) {
    // A timeout may win after the initial read. Preserve what ran without
    // contradicting the terminal status already shown to the operator — in
    // the SAME shape as the branch above.
    await recordLateResult(parsed);
  }

  // No Hono context on this path, so the actor is attributed explicitly —
  // the pattern jobs/quoteSendQueue.ts uses for the same reason.
  writeAuditEvent(requestLikeFromSnapshot({}), {
    orgId: run.orgId,
    action: finished ? 'device.filesystem.system_cleanup.run' : 'device.filesystem.system_cleanup.late_result',
    resourceType: 'device',
    resourceId: resolvedDeviceId,
    actorId: run.requestedBy,
    details: {
      cleanupRunId: runId,
      commandId: command.id,
      bytesReclaimed: parsed.freedBytes,
      actions: parsed.actions.map((action) => ({ id: action.id, status: action.status })),
      volumes: parsed.volumes,
    },
    // On `late_result` this describes the agent's answer, not the run's
    // status, which whoever finalised the run already decided.
    result: status === 'executed' ? 'success' : 'failure',
  });
}

async function handleWakeOnLanResult({ command, result, stdout }: Parameters<CommandResultHandler>[0]): Promise<void> {
  const payload = command.payload as Record<string, unknown> | null;
  const attemptId = payload?.wakeAttemptId;
  if (typeof attemptId !== 'string' || !PG_UUID_REGEX.test(attemptId)) return;
  const parsed = parseAgentJson(z.object({ packetsSent: z.number().int().nonnegative() }), stdout);
  if (result.status === 'completed' && parsed === null) {
    console.warn('[wakeAttempts] relay reported completed with unreadable output; recording send_failed', { commandId: command.id, attemptId });
  }
  await applyWakeRelayResult(attemptId, result.status === 'completed' && parsed !== null && parsed.packetsSent > 0);
}

/**
 * Vendor updates (#11065). The agent reports its normalized result as JSON on
 * stdout; anything else reaches the strict parser as-is and is recorded as
 * `result_unparseable`.
 */
async function handleOemUpdateRunResult({ commandId, resolvedDeviceId, stdout }: Parameters<CommandResultHandler>[0]): Promise<void> {
  let result: unknown = stdout;
  try {
    result = JSON.parse(stdout ?? '');
  } catch {
    // Left as the raw text: the parser refuses it.
  }
  await applyOemUpdateResult({ commandId, deviceId: resolvedDeviceId, result });
}

/** The agent's answer to a vendor schedule release, the same way: JSON on stdout. */
async function handleOemUpdateReleaseResult({ commandId, resolvedDeviceId, stdout }: Parameters<CommandResultHandler>[0]): Promise<void> {
  let result: unknown = stdout;
  try {
    result = JSON.parse(stdout ?? '');
  } catch {
    // Left as the raw text: the parser refuses it.
  }
  await applyOemUpdateRelease({ commandId, deviceId: resolvedDeviceId, result });
}

/**
 * A read-only vendor observation (#11065 observe-first). The transport has
 * already stored the envelope in this transaction; the handler rewrites it to
 * the validated observation only (or a rejection), so raw output never persists.
 */
async function handleOemObserveResult({ command, commandId, resolvedDeviceId, result, stdout }: Parameters<CommandResultHandler>[0]): Promise<void> {
  await applyOemObserveResult({
    commandId,
    deviceId: resolvedDeviceId,
    command,
    envelopeStatus: result.status,
    stdout: stdout ?? '',
    error: result.error ?? null,
  });
}

export const commandResultHandlers: Record<string, CommandResultHandler> = {
  [CommandTypes.OEM_UPDATE_RUN]: handleOemUpdateRunResult,
  [CommandTypes.OEM_OBSERVE]: handleOemObserveResult,
  [CommandTypes.OEM_UPDATE_RELEASE]: handleOemUpdateReleaseResult,
  [CommandTypes.WAKE_ON_LAN]: handleWakeOnLanResult,
  network_discovery: handleDiscoveryResult,
  // Learned networks (#12369): the guarded scan's result runs the same handler (and its verification).
  [GUARDED_COMMAND_TYPES.network_discovery]: handleDiscoveryResult,
  backup_verify: handleBackupVerificationResult,
  backup_test_restore: handleBackupVerificationResult,
  backup_restore: handleVmRestoreResult,
  vm_restore_from_backup: handleVmRestoreResult,
  vm_instant_boot: handleVmRestoreResult,
  bmr_recover: handleVmRestoreResult,
  // #6974: async-dispatched (#6437); the restore_jobs row is linked by command id.
  mssql_restore: handleVmRestoreResult,
  hyperv_restore: handleVmRestoreResult,
  bare_metal_rebuild: handleBareMetalRebuildResult,
  hyperv_backup: handleProviderBackedBackupResult,
  mssql_backup: handleProviderBackedBackupResult,
  vault_sync: handleVaultSyncResult,
  // #8385: a configuration the helper could not apply shows on the vault.
  vault_configure: handleVaultConfigureResult,
  snmp_poll: handleSnmpPollResult,
  script: handleScriptResult,
  script_cancel: handleScriptCancelResult,
  sensitive_data_scan: handleSensitiveDataResult,
  encrypt_file: handleSensitiveDataResult,
  secure_delete_file: handleSensitiveDataResult,
  quarantine_file: handleSensitiveDataResult,
  cis_benchmark: handleCisResult,
  apply_cis_remediation: handleCisResult,
  // #10376: security results over the websocket (REST calls the same leaf inline).
  security_collect_status: handleSecurityResult,
  security_scan: handleSecurityResult,
  security_threat_quarantine: handleSecurityResult,
  security_threat_remove: handleSecurityResult,
  security_threat_restore: handleSecurityResult,
  peripheral_policy_sync_v2: handlePeripheralPolicyV2Result,
  pam_apply_v2: handlePamActuationV2Result,
  pam_cleanup_v2: handlePamActuationV2Result,
  install_patches: handleInstallPatchesWithOutcomes,
  verify_packages: handleVerifyPackagesResult,
  repair_package: handleRepairPackageResult,
  system_cleanup_run: handleSystemCleanupRunResult,
  filesystem_analysis: handleFilesystemAnalysisResult,
  [CommandTypes.COLLECT_AUDIT_POLICY]: handleCollectAuditPolicyResult,
  [CommandTypes.APPLY_AUDIT_POLICY_BASELINE]: handleApplyAuditPolicyBaselineResult,
  file_delete: handleFileDeleteResult,
  caller_verify: handleCallerVerifyResult,
  // #8742 W02: endpoint-message deliveries follow their notify_user result.
  notify_user: handleNotifyUserResult,
  retract_message: handleRetractMessageResult,
  // #8743 W03: endpoint live chat. chat_close carries no state to record.
  chat_open: handleChatOpenResult,
  chat_message: handleChatMessageResult,
  // #9662: the incident action (and, on success, the incident) follows the
  // agent's containment result.
  execute_containment: handleExecuteContainmentResult,
  release_containment: async args => {
    const { handleReleaseContainmentResult } = await import('./networkIsolation/finalizer');
    return handleReleaseContainmentResult(args);
  },
};
