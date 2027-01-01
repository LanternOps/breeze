import { eq, and, inArray, sql } from 'drizzle-orm';
import {
  assertInTransaction,
  db,
  getCurrentDbAccessContext,
  runAfterDbContextCommit,
  runOutsideDbContext,
  withDbAccessContext,
  withSystemDbAccessContext,
  type DbAccessContext,
} from '../db';
import { deviceCommands, devices, auditLogs, users } from '../db/schema';
import {
  agentReachability,
  dispatchCommandToAgent,
  dispatchDisposition,
  type DispatchDisposition,
  type DispatchOutcome,
} from './agentCommandRelay';
import type { AgentCommand } from '../routes/agentWs';
import { noteBeforeCommand } from './commandPhase';
import { captureException, captureMessage } from './sentry';
import { recordBackupCommandTimeout, recordRestoreTimeout } from './backupMetrics';
import { randomUUID } from 'node:crypto';
import {
  claimPendingCommandForDelivery,
  releaseClaimedCommandDelivery,
} from './commandDispatch';
import { mustWaitBehindOlder } from './commandOrderCheck';
import { refreshClaimedPayloadForPush } from './commandDelivery';
import { cancelledCommandError } from './commandCancelMessage';
import { BACKUP_WRITE_CREDENTIAL_COMMAND_TYPES } from './backupCommandCredentials';
import { commandAuditDetails } from './commandAudit';
import {
  AGENT_BINARY_UPDATE_COMMAND_TYPES,
  agentBinaryUpdateDispatchRefusal,
} from './agentEditionCompat';
import { agentOsFloorRefusal } from './agentOsFloorCommands';
import { authorizationSubjectFor, type RequesterToRecheck } from './commandAuthorizationSubject';
import { assertDeviceExecuteAllowed, TrustDeniedError } from './partnerTrust.commands';
import { assertDeviceExecuteAllowedOnHeldTransaction } from './orgTrustSnapshot';
import {
  assertNoRestartSuspendKey,
  payloadCarriesRestartSuspendKey,
  RESTART_SUSPEND_NOT_ALLOWED_MESSAGE,
  withRestartSuspendKey,
} from './restartSuspendFence';
import { backupReadHelperRefusal } from './backupReadHelperGate';
import { restoreIntegrityHelperRefusal } from './backupRestoreGate';
import {
  backupWriteHelperRefusal,
  hypervCheckpointHelperRefusal,
  hypervStagingHelperRefusal,
} from './backupWriteHelperGate';
import {
  assertCommandDeliverable,
  isParkedDeliverableCommandType,
  isParkedDevice,
  PARKED_DEVICE_COMMAND_REFUSAL_MESSAGE,
} from './unassignedPool/deliveryEligibility';
import {
  TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
  TenantInactiveCommandRefusedError,
  assertDeviceTenantAcceptsCommand,
  deviceTenantAcceptsCommand,
} from './tenantWorkEligibility';
import { recordCommandDispatch } from './anomalyMetrics';
// #5128. `dispatchDeviceCommand` imports back from this module; both uses are
// function-level (neither evaluates the other's exports at module load), so the
// ESM cycle resolves.
import {
  dispatchDeviceCommand,
  dispatchDeviceCommandWithSystemPrecheck,
  type DispatchDeviceCommandResult,
} from './dispatchDeviceCommand';
import { deliverByFor, type OfflinePolicy } from './commandOfflinePolicy';
import {
  decryptCommandForDelivery,
  needsStorageDestinationSeal,
  sealStorageCredentialsForPersistence,
  terminalPayloadErasureSet,
  toAgentCommandFrame,
} from './sensitiveCommandPayload';

// Sentinel error string for the WS-pre-check fast-fail path. The fileBrowser
// route (and any other interactive caller) matches on this substring to map
// the failure to a "transiently unreachable" UI message distinct from offline.
export const DEVICE_UNREACHABLE_ERROR =
  'Device is not currently reachable over the live connection. Please try again in a moment.';

// How fresh `watchdogLastSeen` must be for a watchdog-targeted command to be
// dispatched. The watchdog only heartbeats while supervising/failing over a
// silent agent, so a stale value means either the agent is healthy (no
// watchdog to receive the command) or the whole box is down — in both cases
// the command can't be delivered, so fail fast instead of queueing forever.
export const WATCHDOG_STALE_MS = 10 * 60 * 1000;

// Maximum dispatch attempts before releasing the claim and short-circuiting
// with DEVICE_UNREACHABLE_ERROR. With a 500 ms gap this gives a transient WS
// hiccup ~1s of grace before the user sees a failure. Only an `offline`
// answer is retried (#4142); any other answer ends the loop on that attempt.
// Exported so tests can derive the expected call count.
export const SEND_RETRY_ATTEMPTS = 3;
export const SEND_RETRY_DELAY_MS = 500;

/**
 * Push a frame through the relay facade (#4142). The facade never rejects; if
 * it does anyway, the frame may have gone out, so the answer is treated as
 * `uncertain` (claim kept) and reported.
 */
async function dispatchToAgent(
  agentId: string,
  frame: AgentCommand,
  recordUnder: Date | undefined,
): Promise<{ outcome: DispatchOutcome | null; disposition: DispatchDisposition }> {
  try {
    const outcome = await dispatchCommandToAgent(agentId, frame, { recordUnder });
    return { outcome, disposition: dispatchDisposition(outcome) };
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    return { outcome: null, disposition: 'uncertain' };
  }
}

// Command types for system tools.
// #5128: the table itself now lives in the leaf module ./commandTypes so the
// fail-closed offline-policy registry can build from it at module load without
// forming an initialisation cycle through this file. Re-exported here so every
// existing `import { CommandTypes } from './commandQueue'` keeps working.
export { CommandTypes, type CommandType } from './commandTypes';
import { CommandTypes, type CommandType } from './commandTypes';
import type { WatchdogRecoveryCommandType } from './watchdogCommands';
import { isRestartCommandType, type AiOriginRef } from '@breeze/shared';
import { aiOriginAuditActor, aiOriginColumns } from './aiOriginColumns';
import { createAuditLogAsync } from './auditService';
import { markRequestAuditWritten } from './auditRequestTracking';
import {
  findDevicesOutsideRequesterScriptAuthority,
  REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE,
} from './scriptRequesterAuthority';
import { RESULT_PROCESSING_FAILED_RESULT_STATUS } from './commandResultAcceptance';
import { reportDeviceCommand } from './deviceCommandReports';
import {
  assertNotProtectedSoftwareUninstall,
  isProtectedSoftwareUninstall,
  PROTECTED_SOFTWARE_TITLE_MESSAGE,
} from './softwareProtectedTitles';

export interface CommandPayload {
  [key: string]: unknown;
}

export interface CommandResult {
  status: 'completed' | 'failed' | 'timeout';
  /**
   * #12956 W02: the agent's own answer on a row parked after its result
   * could not be recorded (`provenance` `agent_result`, `status` the server's
   * marker). Absent otherwise: an accepted result's `status` is the agent's.
   */
  agentStatus?: 'completed' | 'failed';
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  error?: string;
  /**
   * Typed refusal code from the agent (#4026), persisted alongside `error`.
   * Any string: an agent may be newer than this API. Narrow with
   * isAgentCommandErrorCode before branching — classifyCommandFailure does.
   */
  errorCode?: string;
  durationMs?: number;
  data?: unknown;
  trust?: { capability: 'device_execute'; reason: string };
  /**
   * Set when the server refused to create the command because the device's
   * organization or partner is not active (`isTenantInactiveRefusal`).
   * Absent on every other result.
   */
  refusal?: 'tenant_inactive';
  /**
   * The device_commands row id, attached by executeCommand once a command row
   * exists (success or failure). Lets callers point at the persisted result
   * (e.g. the AI pprof tool references GET /devices/:id/commands/:commandId
   * instead of inlining the artifact). Absent only on failures that occur
   * before the row is created (device missing/offline, insert failure).
   */
  commandId?: string;
  /** Set on a `timeout` when no device ever got the command, nor can get it later. Read its exception at `ObservedCommand`. */
  neverSent?: true;
  /**
   * Where this outcome came from (#12956 W02, R2/R3). Set at every return of
   * the dispatch phase (`dispatchPreparedCommand`, `waitForCommandResult` and
   * the `executeCommand*` precheck refusals); a static test
   * (`commandQueue.provenanceInventory.test.ts`) fails on a return without it.
   * A Wisp attempt's disposition is decided from it, never from the text the
   * model sees. See {@link CommandProvenance}.
   */
  provenance?: CommandProvenance;
}

/**
 * Where a `CommandResult`'s outcome came from (#12956 W02, plan D4).
 *
 * - `no_row` — the `device_commands` row was never created (precheck refusal,
 *   insert returned nothing). Nothing can have been sent.
 * - `refused_before_send` — the row exists, but this call refused it before
 *   any frame left: a claim-time cancellation, or a payload-refresh refusal
 *   after the claim and before the push. Also used by callers that refuse
 *   before reaching the queue at all (the AI dispatch door, a tool handler).
 * - `agent_result` — the row is terminal with a result written by an accepted
 *   agent result frame (`commandResultAcceptance.ts`), i.e. none of the
 *   server-side markers (`timedOutBy`, a cancellation), or a row parked after
 *   that frame's result could not be recorded (`processingFailedAt` with the
 *   agent's `agentStatus`; see `terminalCommandProvenance`).
 * - `server_outcome` — anything else: a server timeout, a cancellation after a
 *   send attempt, a send that did not deliver and released its claim (the row
 *   can still be delivered later by the heartbeat claim), a row with no result.
 *
 * `device_commands.executed_at` is never read as delivery evidence: delivery
 * sets it, a failed send resets it to NULL, and an agent result is accepted on
 * a `pending` row too.
 */
export type CommandProvenance = 'no_row' | 'refused_before_send' | 'agent_result' | 'server_outcome';

/**
 * What a tool handler hands the intent release worker about the device command
 * it ran, before it returns (#12956 W02): through `reportDeviceCommand` on the
 * handler context, so it is taken before artifact capture, truncation and the
 * returned-error heuristic ever see the tool's string.
 */
export interface DeviceCommandReport {
  provenance: CommandProvenance;
  status: CommandResult['status'];
  /** Absent when no row exists (`no_row`, or a refusal before the queue). */
  commandId?: string;
}

export interface QueuedCommand {
  id: string;
  deviceId: string;
  type: string;
  payload: CommandPayload | null;
  status: string;
  createdBy: string | null;
  createdAt: Date;
  executedAt: Date | null;
  completedAt: Date | null;
  result: CommandResult | null;
}

export type CommandQueueTx = Parameters<Parameters<typeof db.transaction>[0]>[0];


/**
 * The `ai.command.executed` audit row (#5022 W01).
 *
 * Written for EVERY command dispatched with an `aiOrigin`, independent of
 * `AUDITED_COMMANDS`: that set answers "is this command type interesting in
 * general"; the device page asks "what touched this machine", which is a
 * different question.
 *
 * Field contract (do not vary it):
 *  - `actorType`/`actorId` derive from the PRINCIPAL and are always mutually
 *    consistent. `ai_agent` only when the origin says so.
 *  - `resourceType`/`resourceId`/`resourceName` match `ai.script.executed`, so
 *    the device events feed's RESOURCE arm (audit_logs_device_feed_resource_idx,
 *    predicate actor_type <> 'agent') serves it. Every actor type used here
 *    satisfies that predicate.
 *  - `details.deviceId` is set as well, so the feed's DETAILS arm can also find
 *    it if the resource id is ever repurposed.
 *
 * Fire-and-forget, like every other audit caller in this file: a lost row must
 * never fail a dispatch that already succeeded. This is BEST EFFORT and the UI
 * copy says so (spec OD-10 A); a completeness guarantee would need a durable
 * outbox, which is a platform follow-up.
 */
function writeAiCommandAudit(input: {
  aiOrigin: AiOriginRef;
  orgId: string;
  deviceId: string;
  hostname: string | null;
  commandId: string;
  commandType: string;
  actorId: string | null;
}): void {
  // Tool catalog W04 (#5219), Decision 16: one mapping for every AI dispatch
  // audit row — a flow origin is system automation carrying its run.
  const actor = aiOriginAuditActor(input.aiOrigin, { agentActorId: input.actorId, humanActorId: input.actorId });
  void createAuditLogAsync({
    orgId: input.orgId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    action: 'ai.command.executed',
    resourceType: 'device',
    resourceId: input.deviceId,
    ...(input.hostname ? { resourceName: input.hostname } : {}),
    initiatedBy: actor.initiatedBy,
    result: 'dispatched',
    details: {
      deviceId: input.deviceId,
      commandId: input.commandId,
      commandType: input.commandType,
      ...actor.originDetails,
    },
  }).catch(() => {
    // Already retried + Sentry-captured inside createAuditLogAsync.
  });
}

// The transaction-scoped insert chokepoint lives in its own leaf module so
// that `services/peripheralPolicyState.ts` can reach it WITHOUT pulling this
// file and its large import graph into two global-placement worker closures
// (it once reached `routes/agentWs.ts`; since #4142 it reaches agents only
// through the relay facade) — see the header of commandQueueInsert.ts. Re-exported here so
// every existing importer keeps working.
export { insertQueuedCommandInTransaction } from './commandQueueInsert';

// Use the directly-imported runOutsideDbContext, NOT db.runOutsideDbContext.
// The `db` proxy delegates property lookups to the active transaction when
// inside withDbAccessContext, so db.runOutsideDbContext resolves to
// tx.runOutsideDbContext (undefined), causing the fallback to run fn()
// inside the transaction — which is exactly what we're trying to avoid.
const runOutsideDbContextSafe = runOutsideDbContext;

/**
 * Why a dispatch did not go out, as a closed set (#8022): the dispatch seam's
 * own refusal codes, plus `cancelled` for a row the push's claim-time
 * eligibility check terminalised. Unlike `error` (free text that can carry
 * ids), this is safe to use as a Sentry tag or metric label, as long as the
 * union stays a closed set of literals.
 */
export type CommandDispatchRefusal =
  | Extract<DispatchDeviceCommandResult, { ok: false }>['code']
  | 'cancelled';

export interface QueueCommandForExecutionResult {
  command?: QueuedCommand;
  error?: string;
  /**
   * The class of a refusal from the dispatch seam, set on every one of them.
   * Other `error` results built outside the seam (the backup-stop immediate
   * dispatch failure, an AI remote-tools policy block) carry none.
   */
  refusal?: CommandDispatchRefusal;
  trust?: { capability: 'device_execute'; reason: string };
  /** #13202: on a `bitlocker_agent_too_old` refusal, the versions it compared. */
  bitlockerAgent?: { agentVersion: string | null; minAgentVersion: string };
  /**
   * #5128. `delivered` = pushed over the live socket. `indeterminate` = the
   * push may have reached the agent; the row stays `sent` and the result or
   * the reaper settles it (#4142). `queued_live` = device online, waiting for
   * the next heartbeat. `queued_offline` = the device was not online and the
   * command is waiting for it to come back.
   */
  delivery?: 'delivered' | 'indeterminate' | 'queued_offline' | 'queued_live';
  /**
   * #5128. The instant after which the row expires undelivered. NULL for a
   * `reject` policy — those rows stay on the legacy execution clock.
   */
  deliverBy?: Date | null;
  /**
   * Present only for a `deferDelivery` call to a device with a live socket:
   * claims and pushes the row the call persisted. Run it only after the
   * caller's transaction commits (`runAfterDbContextCommit`); a rollback must
   * drop it. Never rejects.
   */
  deliver?: () => Promise<DispatchDeviceCommandResult>;
}

export type RearmIdempotentCommandResult =
  | { delivered: true }
  | {
      delivered: false;
      /**
       * `delivery_indeterminate`: the push may have reached the agent (#4142);
       * the claim is kept and the result or the reaper settles it.
       */
      reason:
        | 'agent_disconnected'
        | 'delivery_failed'
        | 'delivery_indeterminate'
        | 'command_conflict'
        | 'command_cancelled';
    };

/**
 * Re-arm and immediately redeliver only the intrinsically idempotent,
 * finalization-ID-bound desktop stop command. The stable command row remains
 * the durable identity across API/agent restarts; this helper never allocates
 * or replaces it.
 */
export async function rearmIdempotentCommandForDelivery(input: {
  commandId: string;
  deviceId: string;
  type: 'desktop_stream_stop';
  payload: { sessionId: string; finalizationId: string };
}): Promise<RearmIdempotentCommandResult> {
  const prepared = await withSystemDbAccessContext(async () => {
    const [command] = await db
      .select()
      .from(deviceCommands)
      .where(eq(deviceCommands.id, input.commandId))
      .limit(1);
    if (
      !command
      || command.deviceId !== input.deviceId
      || command.type !== input.type
      || command.targetRole !== 'agent'
      || !command.payload
      || typeof command.payload !== 'object'
      || Array.isArray(command.payload)
      || Object.keys(command.payload as Record<string, unknown>).length !== 2
      || (command.payload as Record<string, unknown>).sessionId !== input.payload.sessionId
      || (command.payload as Record<string, unknown>).finalizationId
        !== input.payload.finalizationId
    ) {
      return { ok: false as const };
    }

    const [device] = await db
      .select({ agentId: devices.agentId })
      .from(devices)
      .where(eq(devices.id, input.deviceId))
      .limit(1);
    if (!device?.agentId) return { ok: true as const, agentId: null };

    // A confirmed result is filtered by ensureDesktopStreamStopped before this
    // helper is called. Re-arm every other state using the same row identity.
    //
    // #3409 PR4a: this resurrects a row that may already be TERMINAL, and a
    // terminal row has had its sensitive payload keys stripped
    // (terminalPayloadErasureSet) — re-delivering a command whose secrets are
    // gone would be a silent wrong run. Safe here only because the guard above
    // admits exactly one type (`desktop_stream_stop`) whose payload must be
    // exactly `{sessionId, finalizationId}` — neither key is ever stripped.
    // Widening that guard to another command type requires re-checking this.
    await db
      .update(deviceCommands)
      .set({
        status: 'pending',
        executedAt: null,
        completedAt: null,
        result: null,
      })
      .where(and(
        eq(deviceCommands.id, input.commandId),
        inArray(deviceCommands.status, ['pending', 'sent', 'failed', 'completed']),
      ));
    return { ok: true as const, agentId: device.agentId };
  });

  if (!prepared.ok) {
    return { delivered: false, reason: 'command_conflict' };
  }
  // #4142: only a lease read that answered "no lease" means disconnected. An
  // agent on another instance is reachable through the relay, and an
  // unreadable Redis proceeds to the claim, where the dispatch answers.
  if (!prepared.agentId || (await agentReachability(prepared.agentId)) === 'absent') {
    return { delivered: false, reason: 'agent_disconnected' };
  }

  const claimed = await withSystemDbAccessContext(() =>
    claimPendingCommandForDelivery(input.commandId),
  );
  // Claim-time eligibility terminalised the row: it will never be delivered,
  // so do not report it as a retryable delivery failure.
  if (claimed.status === 'cancelled') {
    return { delivered: false, reason: 'command_cancelled' };
  }
  if (claimed.status !== 'claimed') {
    return { delivered: false, reason: 'delivery_failed' };
  }
  // #8318 §6.4: push to the agent_id read IN the claim. The one read above,
  // before it, can belong to an install a reattach or re-enroll retired since.
  const { disposition } = await dispatchToAgent(claimed.agentId, {
    id: input.commandId,
    type: input.type,
    payload: claimed.payload ?? input.payload,
  }, claimed.recordUnder);
  if (disposition === 'delivered') return { delivered: true };
  if (disposition === 'uncertain') {
    // It may have reached the agent: keep the claim, never re-push it.
    return { delivered: false, reason: 'delivery_indeterminate' };
  }
  await withSystemDbAccessContext(() =>
    releaseClaimedCommandDelivery(input.commandId, claimed.executedAt),
  );
  return { delivered: false, reason: 'delivery_failed' };
}

// Backup-related command types — used to guard backup-specific Prometheus metrics
const BACKUP_COMMAND_TYPES = new Set([
  'backup_run', 'backup_stop', 'backup_restore', 'backup_verify',
  'backup_test_restore', 'backup_cleanup', 'vm_restore_from_backup',
  'vm_instant_boot', 'bmr_recover', 'bare_metal_rebuild', 'mssql_backup', 'mssql_restore',
  'hyperv_backup', 'hyperv_restore',
]);

// Commands that modify system state or access sensitive data (e.g., screen capture) and should always be audit-logged
const AUDITED_COMMANDS: Set<string> = new Set([
  CommandTypes.KILL_PROCESS,
  CommandTypes.START_SERVICE,
  CommandTypes.STOP_SERVICE,
  CommandTypes.RESTART_SERVICE,
  CommandTypes.TASK_RUN,
  CommandTypes.TASK_ENABLE,
  CommandTypes.TASK_DISABLE,
  CommandTypes.REGISTRY_SET,
  CommandTypes.REGISTRY_DELETE,
  CommandTypes.REGISTRY_KEY_CREATE,
  CommandTypes.REGISTRY_KEY_DELETE,
  // Registry reads run on the endpoint under devices:execute and can return
  // configuration secrets, so every door (route, AI tool, MCP) records which
  // device, hive and path was read.
  CommandTypes.REGISTRY_KEYS,
  CommandTypes.REGISTRY_VALUES,
  CommandTypes.REGISTRY_GET,
  CommandTypes.FILE_WRITE,
  CommandTypes.FILE_DELETE,
  CommandTypes.FILE_MKDIR,
  CommandTypes.FILE_RENAME,
  CommandTypes.FILE_COPY,
  CommandTypes.FILE_TRASH_RESTORE,
  CommandTypes.FILE_TRASH_PURGE,
  CommandTypes.TERMINAL_START,
  CommandTypes.SCRIPT,
  // #3525: stopping someone else's running script on a customer endpoint is an
  // operator action with a real blast radius — audit the dispatch, same as the
  // run it interrupts. Note this covers the queueCommand/executeCommand insert
  // sites only; insertQueuedCommandInTransaction has no audit block at all.
  CommandTypes.SCRIPT_CANCEL,
  CommandTypes.PATCH_SCAN,
  CommandTypes.INSTALL_PATCHES,
  // #14130: a verify can run a restore install as SYSTEM; a repair installs.
  CommandTypes.VERIFY_PACKAGES,
  CommandTypes.REPAIR_PACKAGE,
  CommandTypes.ROLLBACK_PATCHES,
  CommandTypes.SOFTWARE_INSTALL,
  CommandTypes.SOFTWARE_UNINSTALL,
  CommandTypes.SOFTWARE_UPDATE,
  // Installing a package manager onto an endpoint is a privileged,
  // state-changing action — always audited.
  CommandTypes.HOMEBREW_BOOTSTRAP,
  CommandTypes.CIS_BENCHMARK,
  CommandTypes.APPLY_CIS_REMEDIATION,
  CommandTypes.SECURITY_SCAN,
  CommandTypes.SECURITY_THREAT_QUARANTINE,
  CommandTypes.SECURITY_THREAT_REMOVE,
  CommandTypes.SECURITY_THREAT_RESTORE,
  CommandTypes.SENSITIVE_DATA_SCAN,
  CommandTypes.ENCRYPT_FILE,
  CommandTypes.SECURE_DELETE_FILE,
  CommandTypes.QUARANTINE_FILE,
  CommandTypes.TAKE_SCREENSHOT,
  CommandTypes.COMPUTER_ACTION,
  // Runtime diagnostics — profiling the agent process is a privileged
  // diagnostic action; keep a durable audit trail of who triggered it (#2401).
  CommandTypes.CAPTURE_PPROF,
  CommandTypes.MANAGE_STARTUP_ITEM,
  CommandTypes.APPLY_AUDIT_POLICY_BASELINE,
  // Peripheral control — pushes full active policy set to agent
  CommandTypes.PERIPHERAL_POLICY_SYNC,
  CommandTypes.PERIPHERAL_POLICY_SYNC_V2,
  // Reboots — manual and maintenance-window-automated
  'reboot',
  'schedule_reboot',
  // Safe mode reboot
  CommandTypes.REBOOT_SAFE_MODE,
  // Vendor updates (#11065): can flash firmware on a customer's machine.
  CommandTypes.OEM_UPDATE_RUN,
  // Vendor updates (#11065): hands the vendor tool's schedule back; runs its binary as SYSTEM.
  CommandTypes.OEM_UPDATE_RELEASE,
  // Read-only vendor observation (canary only): audited like the run it precedes.
  CommandTypes.OEM_OBSERVE,
  // (Wake-on-LAN audit is written by the wakeOnLan service against the target device,
  // not by the auto-audit path. The deviceCommands row is addressed to the relay agent
  // so the result handler in agentWs matches, but the user-visible action belongs to
  // the target. See apps/api/src/services/wakeOnLan.ts.)
  // Self-uninstall (remote wipe)
  CommandTypes.SELF_UNINSTALL,
  CommandTypes.BACKUP_RUN,
  CommandTypes.BACKUP_STOP,
  CommandTypes.BACKUP_RESTORE,
  CommandTypes.BACKUP_VERIFY,
  CommandTypes.BACKUP_TEST_RESTORE,
  // VSS
  CommandTypes.VSS_WRITER_LIST,
  // MSSQL
  CommandTypes.MSSQL_BACKUP,
  CommandTypes.MSSQL_RESTORE,
  CommandTypes.MSSQL_VERIFY,
  CommandTypes.MSSQL_DISCOVER,
  // Hyper-V
  CommandTypes.HYPERV_BACKUP,
  CommandTypes.HYPERV_RESTORE,
  CommandTypes.HYPERV_CHECKPOINT,
  CommandTypes.HYPERV_VM_STATE,
  CommandTypes.HYPERV_DISCOVER,
  // BMR
  CommandTypes.VM_RESTORE_FROM_BACKUP,
  CommandTypes.VM_INSTANT_BOOT,
  CommandTypes.BMR_RECOVER,
  CommandTypes.BARE_METAL_REBUILD,
  // Vault
  CommandTypes.VAULT_SYNC,
  CommandTypes.VAULT_CONFIGURE,
  // Incident response
  CommandTypes.COLLECT_EVIDENCE,
  CommandTypes.EXECUTE_CONTAINMENT,
  CommandTypes.RELEASE_CONTAINMENT,
]);

// User-interactive command types — the UI is actively waiting on the result
// and a 15–30 s silent timeout is a bad experience. For these, executeCommand
// pre-checks the WS pool and short-circuits with DEVICE_UNREACHABLE_ERROR if
// no live connection exists, instead of queueing and waiting for the timeout.
const INTERACTIVE_COMMAND_TYPES: Set<string> = new Set([
  CommandTypes.FILE_LIST,
  CommandTypes.FILE_LIST_DRIVES,
  CommandTypes.FILE_READ,
  CommandTypes.DIAG_FILE_LIST,
  CommandTypes.DIAG_FILE_READ,
  CommandTypes.FILE_WRITE,
  CommandTypes.FILE_DELETE,
  CommandTypes.FILE_MKDIR,
  CommandTypes.FILE_RENAME,
  CommandTypes.FILE_COPY,
  CommandTypes.FILE_TRASH_LIST,
  CommandTypes.FILE_TRASH_RESTORE,
  CommandTypes.FILE_TRASH_PURGE,
  CommandTypes.TERMINAL_START,
  CommandTypes.TERMINAL_DATA,
  CommandTypes.TERMINAL_RESIZE,
  CommandTypes.TERMINAL_STOP,
  CommandTypes.TAKE_SCREENSHOT,
  CommandTypes.COMPUTER_ACTION,
]);

/**
 * Resolve the value to stamp into `device_commands.created_by`.
 *
 * `created_by` carries a FK to `users(id)`, but several synthetic-auth classes
 * reach the command-queue insert sites with an `auth.user.id` that is NOT a
 * `users` row:
 *
 *  - **Helper sessions** — `auth.user.id` IS the device id (settled by the
 *    equality check below, no DB read needed).
 *  - **`ai_agent` principals** (wave 3b, #3824) — `buildAgentAuthContext` sets
 *    `auth.user.id` to the agent's `ai_agents` id. The intent release worker
 *    executes approved agent intents through the same tool handlers every human
 *    path uses, and they all pass `auth.user.id` verbatim.
 *
 * The handlers cannot cheaply know which ids resolve to users, so it is settled
 * here: one indexed PK probe per dispatch, and any id that is not a `users` row
 * degrades to `created_by NULL` rather than raising a 23503 FK violation. For an
 * agent-released intent that violation would land AFTER a human approved the
 * action, at execution time — the worst possible moment (#3978). Attribution for
 * agent commands lives on the intent/run (`requesting_agent_run_id`), not this
 * column.
 *
 * **Why the probe must open its own system context.** `users` is RLS-protected:
 *
 *     breeze_has_partner_access(partner_id)
 *     OR (org_id IS NOT NULL AND breeze_has_org_access(org_id))
 *     OR id = breeze_current_user_id()
 *
 * `withSystemDbAccessContext` alone is NOT enough: `withDbAccessContext`
 * short-circuits when a context store already exists (`db/index.ts`, "if
 * (dbContextStorage.getStore()) return fn()"), so inside a caller's context the
 * probe would silently run under the CALLER's scope instead of system scope.
 *
 * The shape that actually breaks is an already-open **org-scoped** context. The
 * AI-tool handlers run under exactly that: `dbAccessContextFromAuth`
 * (`middleware/auth.ts`) keeps `scope: 'organization'` while forcing
 * `userId: null` for an `ai_agent` principal. A partner-level user
 * (`users.org_id IS NULL`) then matches NO branch of the policy above —
 * partner access is not granted to an org-scoped caller, the org branch is
 * skipped on a NULL `org_id`, and `breeze_current_user_id()` is null. The probe
 * reads zero rows and degrades a REAL human to NULL, silently destroying
 * attribution while an agent-only test suite still passes.
 *
 * (The other two caller shapes happen to be safe on their own — a contextless
 * call opens a genuine system context, and most BullMQ workers already wrap
 * their dispatch in `withSystemDbAccessContext` — but that is incidental, not a
 * guarantee any caller is obliged to preserve.)
 *
 * So exit the caller's context first: `runOutsideDbContext` clears both stores,
 * which is what lets the nested `withSystemDbAccessContext` open a genuinely
 * fresh system-scoped transaction. This mirrors the audit block below, which
 * escapes the caller's context for the same reason.
 *
 * This is the one probe for both `device_commands` insert sites (`queueCommand`
 * and `executeCommand`) so neither can drift back to a verbatim stamp. Note
 * `services/scriptDispatch.ts` still carries its own independent copy of this
 * probe for `script_executions.triggered_by`/`created_by`; it is FK-safe today
 * but is NOT wired to this helper, so a new synthetic-principal class added here
 * must be mirrored there until the two are converged.
 */
export async function resolveCommandCreatedBy(
  deviceId: string,
  userId?: string | null,
  /**
   * #5022 W01 — the caller's AI origin, when it has one. Used ONLY to label
   * the degrade warning below; never written here.
   */
  aiOrigin?: AiOriginRef,
): Promise<string | null> {
  const candidateUserId = userId && userId !== deviceId ? userId : null;
  if (!candidateUserId) {
    return null;
  }

  return runOutsideDbContextSafe(() =>
    withSystemDbAccessContext(async () => {
      const [userRow] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, candidateUserId))
        .limit(1);
      // NOT logged here, deliberately. For an `ai_agent` or other synthetic
      // principal this degrade is the DESIGNED outcome, not an anomaly, so a
      // per-dispatch warn would fire on every agent-issued command — the
      // cry-wolf shape that buried `db/index.ts`'s contextless-write reporter
      // under thousands of events/day. Telling an expected degrade apart from a
      // genuinely anomalous one (a stale or deleted user id) needs the caller's
      // principal kind, which `queueCommand` does not receive; plumbing it
      // through ~50 call sites is the very coupling this helper exists to
      // avoid.
      //
      // The degrade is still observable without it: `dispatchActor` below keys
      // on this resolved value, so every degraded dispatch is counted with
      // actor="system" instead of actor="user" on the existing
      // `commandsDispatchedTotal` counter. A spike there is the signal; a log
      // line per command is not.
      if (userRow) return candidateUserId;
      // #5022 W01: the probe is CORRECT to return null -- created_by is an FK
      // to `users` and an ai_agents.id is not a users row. What was wrong is
      // that the drop was SILENT, which left agent-issued device work with no
      // actor at all. The row now carries ai_initiator_kind / ai_agent_run_id
      // and the audit row carries actor_type='ai_agent' + the agent id, so
      // this is a NARROWING of attribution, not a loss -- log it once so a
      // future lane that loses BOTH is visible.
      //
      // The block above explains why this was deliberately NOT logged before:
      // without the caller's principal kind, an expected agent degrade and an
      // anomalous one (a stale or deleted user id) were indistinguishable, and
      // a warn per dispatch was the cry-wolf shape. `hasAiOrigin` is exactly
      // that missing discriminator, which is what makes the line worth
      // emitting now.
      const hasAiOrigin = Boolean(aiOrigin);
      console.warn('[commandQueue] created_by degraded to NULL: actor is not a users row', {
        candidateUserId,
        deviceId,
        hasAiOrigin,
        aiInitiatorKind: aiOrigin?.kind ?? null,
      });
      // `hasAiOrigin: false` means this degrade was NOT the expected
      // ai_agent/synthetic-principal case above -- the caller claimed a plain
      // user id, and it does not resolve to a users row (stale or deleted
      // user). That is anomalous enough to want triage, not just a log line
      // nobody greps for.
      if (!hasAiOrigin) {
        captureException(
          new Error('[commandQueue] created_by degraded to NULL for a non-AI dispatch: candidate user id does not resolve to a users row'),
        );
      }
      return null;
    })
  );
}

/**
 * The payload as it may be written to `device_commands`, plus the command id
 * to insert with. Only a payload carrying an inline storage destination is
 * changed (sealed — see `sealStorageCredentialsForPersistence`), and only then
 * is an id reserved; everything else keeps the column default exactly as
 * before.
 */
function persistableCommandPayload(
  deviceId: string,
  type: string,
  payload: CommandPayload,
  reservedCommandId: string | undefined,
): { commandId: string | undefined; payload: CommandPayload } {
  if (!needsStorageDestinationSeal(type, payload)) {
    return { commandId: reservedCommandId, payload };
  }
  const commandId = reservedCommandId ?? randomUUID();
  return {
    commandId,
    payload: sealStorageCredentialsForPersistence(type, payload, { commandId, deviceId }),
  };
}

/** See `queueCommand`'s `preread` option. */
export interface QueueCommandPreread {
  /** `deviceTenantAcceptsCommand` for this device and command type. */
  tenantAccepts: boolean;
  /** The device's organization, for the partner trust read. */
  orgId: string;
  /** The acting id when it is a `users` row, else null (`resolveCommandCreatedBy`). */
  createdBy: string | null;
}

/**
 * Queue a command for execution on a device
 */
export async function queueCommand(
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload = {},
  userId?: string,
  // #3409 PR4a: the script secret envelope's AAD binds the command id, so the
  // id has to exist BEFORE the payload is encrypted. Callers that seal a
  // payload reserve a UUID and pass it here; everyone else keeps the column
  // default. Never accept a client-supplied value.
  // #5128: `deliverBy` is the DELIVERY deadline (the instant by which an agent
  // must have CLAIMED the row) and `submittedOrgId` is the device's org at
  // enqueue, compared at claim time to cancel rows whose device has since moved
  // org. Both are optional so legacy callers keep today's semantics
  // (deliver_by NULL = the reaper's created_at + execution-timeout rule).
  options: {
    commandId?: string;
    deliverBy?: Date | null;
    submittedOrgId?: string;
    /** #5022 W01 — who DECIDED this command, when an AI surface did. */
    aiOrigin?: AiOriginRef;
    /**
     * #5022 W01 — suppress the `ai.command.executed` audit row for this
     * dispatch because the CALLER already writes one for the same mutation
     * (scriptDispatch writes `ai.script.executed` for the script_executions
     * row and then queues its command through here). Keeps the
     * one-row-per-dispatched-mutation property W02's count depends on.
     */
    suppressAiCommandAudit?: boolean;
    /**
     * The caller's transaction decides whether this command exists: write its
     * audit rows once that has committed, and none when it has not.
     */
    auditAfterCommit?: boolean;
    /**
     * #13202 — SERVER-ONLY. The restart decision (services/restartBitLocker.ts,
     * called by `prepareDeviceCommand`) asks this restart to suspend BitLocker:
     * the key is added to the payload here, after the fence below has checked
     * the caller's own payload, and the row gets the `bitlocker_suspend`
     * marker the claim-time check requires. Never map a route or tool input
     * onto it (contract: __tests__/restartSuspendKey.contract.test.ts).
     */
    bitlockerSuspend?: boolean;
    /**
     * #5137 — what `userId` is re-checked on when the device claims this row.
     * Set by `prepareDeviceCommand` for a person acting in their own session
     * (services/commandAuthorizationCapture.ts). Stored with the resolved user
     * id; ignored when the id is not a `users` row.
     */
    requester?: RequesterToRecheck;
    /**
     * #15416 — SERVER-ONLY. Facts `dispatchScriptToDevice` has already read.
     * It holds a transaction with locks on the device by now, so the tenant and
     * requester reads below must not open a second connection. The
     * checks themselves still run here; partner trust is read on the held
     * transaction. Never map a route or tool input onto it.
     */
    preread?: QueueCommandPreread;
  } = {}
): Promise<QueuedCommand> {
  // #12321: the BitLocker-suspend key is server-only. A pure key lookup, so it
  // is checked first, with the binary-update refusal below. Checked on the
  // caller's payload whatever the options say.
  assertNoRestartSuspendKey(payload);
  // #8959: no caller may uninstall the Breeze agent or Breeze Assist. A pure
  // name check, before any read or write.
  assertNotProtectedSoftwareUninstall(type, payload);
  const bitlockerSuspend = options.bitlockerSuspend === true;
  if (bitlockerSuspend && !isRestartCommandType(type)) {
    throw new Error(`bitlockerSuspend is only for a restart command, not ${type}`);
  }

  // #4093 — agent-binary updates must not be created here. This insert site
  // cannot set target_role (the row would default to 'agent', which has no
  // handler for these types) and has no device row to evaluate the
  // artifact-edition gate against. `executeCommand` is the one dispatch path
  // that does both; refuse loudly rather than let this become the ungated
  // back door. Checked FIRST: it is a pure Set lookup, so a refused type never
  // pays for the `resolveCommandCreatedBy` users probe below.
  if (AGENT_BINARY_UPDATE_COMMAND_TYPES.has(type)) {
    throw new Error(
      `${type} cannot be queued through queueCommand — dispatch it via ` +
        `executeCommand(deviceId, '${type}', payload, { targetRole: 'watchdog' }) ` +
        `so the artifact-edition gate (#4093) and the watchdog target role are applied.`,
    );
  }

  // A device of a tenant that is not active receives removal and teardown
  // only. Before trust (nothing about trust is revealed for such a device) and
  // before any payload is sealed or row written.
  const { preread } = options;
  if (preread) {
    if (!preread.tenantAccepts) throw new TenantInactiveCommandRefusedError(deviceId, type);
    await assertDeviceExecuteAllowedOnHeldTransaction({ id: deviceId, orgId: preread.orgId }, type, userId);
  } else {
    await assertDeviceTenantAcceptsCommand({ deviceId, commandType: type });
    await assertDeviceExecuteAllowed(deviceId, type, userId);
  }

  // Never stamp `userId` verbatim — it may be a synthetic-auth id with no
  // `users` row, which would fail the created_by FK with 23503 (#3978).
  const safeUserId = preread
    ? preread.createdBy
    : await resolveCommandCreatedBy(deviceId, userId, options.aiOrigin);

  // An inline storage destination is never persisted in plaintext: it is
  // sealed under an AAD bound to this command's id, so the id is reserved
  // here when the caller did not reserve one.
  const persisted = persistableCommandPayload(
    deviceId,
    type,
    bitlockerSuspend ? withRestartSuspendKey(payload) : payload,
    options.commandId,
  );

  // Insert under a system context (device_commands has no RLS, but a bare-pool
  // write with no access context trips the #1375 contextless-write guard, which
  // CI runs in strict mode). BullMQ workers and other background callers reach
  // here with no request context; when a caller context IS open this is a no-op
  // and the insert stays on the caller's transaction, exactly as before. Matches
  // executeCommand's insert site, which was already wrapped for this reason.
  //
  // A device parked in a holding org receives lifecycle removal only. Checked
  // on the same context as the insert, so a background caller with no context
  // of its own reads the device under system scope rather than seeing nothing.
  const [command] = await withSystemDbAccessContext(async () => {
    await assertCommandDeliverable(db, { deviceId, commandType: type });
    return db
      .insert(deviceCommands)
      .values({
        ...(persisted.commandId ? { id: persisted.commandId } : {}),
        deviceId,
        type,
        payload: persisted.payload,
        status: 'pending',
        createdBy: safeUserId,
        ...(options.deliverBy ? { deliverBy: options.deliverBy } : {}),
        ...(options.submittedOrgId ? { submittedOrgId: options.submittedOrgId } : {}),
        ...aiOriginColumns(options.aiOrigin),
        ...(bitlockerSuspend ? { bitlockerSuspend: true } : {}),
        ...(options.requester && safeUserId
          ? { authorizationSubject: authorizationSubjectFor(safeUserId, options.requester) }
          : {}),
      })
      .returning();
  });

  // Audit log for mutating commands — fire-and-forget under a system-scope
  // connection outside any caller tx, matching `services/auditService.ts`.
  // Both the `devices` lookup and the `audit_logs` insert must run under
  // system scope: BullMQ workers (e.g. `jobs/softwareRemediationWorker.ts`,
  // `jobs/cisJobs.ts`, `jobs/peripheralJobs.ts`) call `queueCommand` with no
  // request DB context, so an org-scoped `devices` SELECT would be rejected
  // by RLS and the audit block would silently no-op before ever reaching
  // the insert. `runOutsideDbContext` escapes any caller tx so a failed
  // audit can't poison the caller's transaction.
  // Anomaly signal (launch-readiness #5): count every dispatch so a command
  // flood is visible regardless of command type. Tenant attribution happens
  // in the audited block below (where the device's org is already loaded) to
  // avoid adding a devices lookup to the dispatch hot path. Non-audited
  // dispatches are still counted, just with an unattributed tenant label.
  // Keyed on the RESOLVED id, matching executeCommand: an id that is not a
  // users row is not a human actor, so labelling it 'user' would misreport the
  // dispatch (and, below, write an audit row claiming a user acted).
  const dispatchActor: 'user' | 'system' = safeUserId ? 'user' : 'system';
  const whenWritten = (audit: () => void): void => {
    if (options.auditAfterCommit) runAfterDbContextCommit('commandQueue.audit', audit);
    else audit();
  };
  if (!AUDITED_COMMANDS.has(type)) {
    recordCommandDispatch(type, dispatchActor);
  }

  // #5022 W01: an AI-initiated mutation is audited regardless of whether the
  // command type is in AUDITED_COMMANDS. `suppressAiCommandAudit` is how
  // scriptDispatch keeps this to ONE `ai.` row per dispatched mutation: it
  // already writes `ai.script.executed` for the script_executions row and then
  // queues the command through here. W02's Overview count depends on that
  // one-row-per-mutation property.
  //
  // The device lookup is its own read rather than reusing the AUDITED_COMMANDS
  // block below, because that block only runs for audited types and this must
  // run for all of them. System scope for the same reason the block below
  // explains: BullMQ callers hold no request context, so an org-scoped devices
  // SELECT would be rejected by RLS and silently no-op.
  if (command && options.aiOrigin && !options.suppressAiCommandAudit) {
    const aiOrigin = options.aiOrigin;
    const aiCommandId = command.id;
    const aiActorId = safeUserId ?? (userId ?? null);
    whenWritten(() => void runOutsideDbContext(() =>
      withSystemDbAccessContext(async () => {
        const [device] = await db
          .select({ orgId: devices.orgId, hostname: devices.hostname })
          .from(devices)
          .where(eq(devices.id, deviceId))
          .limit(1);
        if (!device) return;
        writeAiCommandAudit({
          aiOrigin,
          orgId: device.orgId,
          deviceId,
          hostname: device.hostname,
          commandId: aiCommandId,
          commandType: type,
          actorId: aiActorId,
        });
      }),
    ).catch((err) => {
      console.error('Failed to write ai.command.executed audit log', {
        commandId: aiCommandId,
        deviceId,
        type,
        error: err,
      });
      captureException(err);
    }));
  }

  if (command && AUDITED_COMMANDS.has(type)) {
    const commandId = command.id;
    // Claimed up front, like createAuditLogAsync: the write below is
    // fire-and-forget and may land after the request has returned.
    markRequestAuditWritten();
    whenWritten(() => void runOutsideDbContext(() =>
      withSystemDbAccessContext(async () => {
        const [device] = await db
          .select({ orgId: devices.orgId, hostname: devices.hostname })
          .from(devices)
          .where(eq(devices.id, deviceId))
          .limit(1);

        if (!device) {
          recordCommandDispatch(type, dispatchActor);
          return;
        }

        recordCommandDispatch(type, dispatchActor, device.orgId);

        await db.insert(auditLogs).values({
          orgId: device.orgId,
          actorType: safeUserId ? 'user' : 'system',
          actorId: safeUserId || '00000000-0000-0000-0000-000000000000',
          action: `agent.command.${type}`,
          resourceType: 'device',
          resourceId: deviceId,
          resourceName: device.hostname,
          details: commandAuditDetails(commandId, type, persisted.payload),
          // Dispatch-time row: the agent hasn't reported back yet, so this
          // cannot claim 'success' (#4225). A completion-time audit event
          // DOES exist (action: 'agent.command.result.submit', written in
          // agentWs.ts and routes/agents/commands.ts with a real success/
          // failure result) — but it can't join THIS device's feed: it's
          // keyed on resourceId = commandId with no deviceId in `details`,
          // while the device feed matches on resourceId = deviceId OR
          // details->>'deviceId' (events.ts). Adding a deviceId to that
          // existing event's details would close the loop; this PR does not
          // do that — out of scope per the issue.
          result: 'dispatched',
        });
      })
    ).catch((err) => {
      console.error('Failed to write audit log', {
        commandId,
        deviceId,
        type,
        error: err,
      });
      captureException(err);
    }));
  }

  return command as QueuedCommand;
}

/**
 * The keys `buildStoredCommandResult` (storedCommandResult.ts) can write from
 * an agent's result frame. A stored result with any other key was written, or
 * rewritten, by the server.
 */
const AGENT_STORED_RESULT_KEYS: ReadonlySet<string> = new Set([
  'status', 'exitCode', 'stdout', 'stderr', 'durationMs', 'error', 'errorCode', 'restorePoint',
]);

/**
 * Whether a TERMINAL `device_commands` row holds an accepted agent result
 * (#12956 W02, R3). `agent_result` only when the row is `completed`/`failed`
 * and its `result` is exactly what the ingest CAS writes from an agent frame:
 * `status` `completed`/`failed` (an agent-reported `timeout` is stored as
 * `failed`, collapseAgentReportedTimeoutStatus), and no server marker — no
 * `timedOutBy` (the wait deadline, the stale reaper, the operator mark,
 * verification timeouts), no `processingFailedAt` (a result whose persistence
 * failed), no queue-ack, no cancellation record, no key the ingest never
 * writes. Everything else is `server_outcome`.
 *
 * One server rewrite IS an agent answer: a row parked by
 * `markCommandResultProcessingFailed` (commandResultProcessingFailure.ts).
 * An authenticated agent reported a result that passed the same acceptance
 * predicate as the ingest CAS, but persisting it failed and rolled back; the
 * park then writes top-level `failed`, `status: 'result_processing_failed'`,
 * the `processingFailedAt` stamp (server-only: the agent schema cannot send
 * it), `processingError`, and the agent's own status as `agentStatus`, keeping
 * the agent's other fields. That row is `agent_result` with the agent's
 * status (`completed` or `failed`) — see `terminalCommandAgentStatus`.
 * Without this, an agent's real `failed` answer recorded a Wisp attempt as
 * `indeterminate`, which never suspends its operation.
 *
 * Known server-written exception: the secret-env delivery gate
 * (scriptSecretDelivery.ts) fails a `script` row it withholds with
 * `{ status: 'failed', error, exitCode }`, which carries no server marker and
 * so reads as `agent_result`. It never sent a frame. Only `script` rows that
 * need secret env reach it, never a command a Wisp attempt reports today
 * (`manage_services`); a server marker there is that file's change to make.
 *
 * Reads `status` and `result` only. `executed_at` is a server reservation
 * (set by the claim, reset by a failed send) and is never delivery evidence.
 */
export function terminalCommandProvenance(row: { status: string; result: unknown }): 'agent_result' | 'server_outcome' {
  return terminalCommandAgentStatus(row) ? 'agent_result' : 'server_outcome';
}

/** The extra keys `markCommandResultProcessingFailed` writes on a parked row. */
const PARKED_RESULT_SERVER_KEYS: ReadonlySet<string> = new Set(['agentStatus', 'processingFailedAt', 'processingError']);

/**
 * The agent's own answer on a terminal row that holds one (see
 * `terminalCommandProvenance`): the stored status for an accepted result,
 * `agentStatus` for a parked one. `null` for every server outcome.
 */
export function terminalCommandAgentStatus(row: { status: string; result: unknown }): 'completed' | 'failed' | null {
  if (row.status !== 'completed' && row.status !== 'failed') return null;
  const result = row.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const record = result as Record<string, unknown>;

  if (record.status === RESULT_PROCESSING_FAILED_RESULT_STATUS) {
    if (row.status !== 'failed') return null;
    if (typeof record.processingFailedAt !== 'string') return null;
    const agentStatus = record.agentStatus;
    if (agentStatus !== 'completed' && agentStatus !== 'failed') return null;
    for (const key of Object.keys(record)) {
      if (!AGENT_STORED_RESULT_KEYS.has(key) && !PARKED_RESULT_SERVER_KEYS.has(key)) return null;
    }
    return agentStatus;
  }

  if (record.status !== 'completed' && record.status !== 'failed') return null;
  if (record.status !== row.status) return null;
  for (const key of Object.keys(record)) {
    if (!AGENT_STORED_RESULT_KEYS.has(key)) return null;
  }
  return record.status;
}

/** The row `waitForCommandResult` observed, with where its outcome came from. */
export type ObservedCommand = QueuedCommand & {
  provenance: 'agent_result' | 'server_outcome';
  /**
   * Set when this wait closed the row while it was still `pending`. Every sender
   * claims the row (`sent`) before a frame can leave and gives it back only when
   * none did, so no device got the command, and a closed row is never handed out.
   * Not true of `schedule_reboot`: `releaseStrandedPatchRestart`
   * (services/patchJobFinalizer.ts) also gives back one that may have arrived.
   */
  neverSent?: true;
};

/** The first poll delay, which then backs off to `pollIntervalMs`: an agent often answers within milliseconds. */
const FIRST_POLL_DELAY_MS = 10;

/**
 * Wait for a command to complete with polling.
 *
 * Every return carries `provenance` (#12956 W02): `agent_result` only for a
 * row holding an accepted agent result (see `terminalCommandProvenance`),
 * otherwise `server_outcome` — including the row this function itself timed
 * out, and a cancellation.
 *
 * The row it returns is also reported to an open device-command report scope
 * (`deviceCommandReports.ts`; a Wisp release), so a tool that dispatches and
 * waits reports the agent's answer without a call of its own.
 */
export async function waitForCommandResult(
  commandId: string,
  timeoutMs: number = 30000,
  pollIntervalMs: number = 500,
  /** Awaited after each look that finds the row still `pending`. */
  whilePending?: () => Promise<void>,
): Promise<ObservedCommand> {
  const observed = await observeCommandResult(commandId, timeoutMs, pollIntervalMs, whilePending);
  const agentStatus = observed.provenance === 'agent_result' ? terminalCommandAgentStatus(observed) : null;
  reportDeviceCommand({
    provenance: observed.provenance,
    // Only an agent's own answer is a status; a server outcome reads `failed`
    // (the disposition of a server outcome never depends on it).
    status: agentStatus ?? 'failed',
    commandId: observed.id,
  });
  return observed;
}

/** `waitForCommandResult`'s poll: the row it observed, stamped with where its outcome came from. */
async function observeCommandResult(
  commandId: string,
  timeoutMs: number,
  pollIntervalMs: number,
  whilePending?: () => Promise<void>,
): Promise<ObservedCommand> {
  const startTime = Date.now();
  let lastObservedCommand: QueuedCommand | null = null;
  let delayMs = FIRST_POLL_DELAY_MS;

  while (Date.now() - startTime < timeoutMs) {
    const [command] = await db
      .select()
      .from(deviceCommands)
      .where(eq(deviceCommands.id, commandId))
      .limit(1);

    if (!command) {
      throw new Error(`Command ${commandId} not found`);
    }

    lastObservedCommand = command as QueuedCommand;

    // Check if command is complete. `cancelled` is terminal too (a claim-time
    // refusal, an operator cancel): nothing will ever complete it, so waiting
    // out the timeout would only stall the caller and then overwrite the
    // cancellation with a timeout.
    if (command.status === 'completed' || command.status === 'failed' || command.status === 'cancelled') {
      return { ...(command as QueuedCommand), provenance: terminalCommandProvenance(command) };
    }

    if (command.status === 'pending') await whilePending?.();

    // Wait before next poll
    await new Promise(resolve => setTimeout(resolve, Math.min(delayMs, pollIntervalMs)));
    delayMs *= 1.5;
  }

  // Timeout - update command status. device_commands is system-scoped and this
  // can run from a runOutsideDbContext poll loop — wrap in a system context so
  // the write isn't a contextless bare-pool write (#1375).
  const completedAt = new Date();
  const closeAsTimedOut = (open: Array<'pending' | 'sent'>) => withSystemDbAccessContext(() =>
    db
      .update(deviceCommands)
      .set({
        status: 'failed',
        completedAt,
        result: {
          status: 'timeout',
          error: `Command timed out after ${timeoutMs}ms`,
          // Required by commandAcceptsAgentResultCondition to distinguish
          // this server-written marker from an agent-reported `status:
          // 'timeout'` (buildStoredCommandResult never copies this key from
          // the agent's payload). Matches the other two server-side timeout
          // writers (staleCommandReaper.ts, verificationScheduled.ts).
          timedOutBy: 'server',
        },
        ...terminalPayloadErasureSet(),
      })
      .where(and(
        eq(deviceCommands.id, commandId),
        inArray(deviceCommands.status, open),
      ))
      .returning({
        id: deviceCommands.id,
        status: deviceCommands.status,
      }),
  );
  // `pending` alone first: only the update itself can tell that no sender had
  // claimed the row (`neverSent`). `executed_at` is no proof of a delivery.
  const [closedUnsent] = await closeAsTimedOut(['pending']);
  const timedOutUpdate = closedUnsent ?? (await closeAsTimedOut(['pending', 'sent']))[0];

  const timedOutType = lastObservedCommand?.type;
  if (timedOutUpdate && timedOutType) {
    if (BACKUP_COMMAND_TYPES.has(timedOutType)) {
      recordBackupCommandTimeout(timedOutType, 'sync_wait');
    }
    if (
      timedOutType === CommandTypes.BACKUP_RESTORE
      || timedOutType === CommandTypes.VM_RESTORE_FROM_BACKUP
      || timedOutType === CommandTypes.VM_INSTANT_BOOT
      || timedOutType === CommandTypes.BMR_RECOVER
      || timedOutType === CommandTypes.BARE_METAL_REBUILD
    ) {
      recordRestoreTimeout(timedOutType);
    }
  }

  const [timedOutCommand] = await db
    .select()
    .from(deviceCommands)
    .where(eq(deviceCommands.id, commandId))
    .limit(1);

  if (!timedOutCommand) {
    throw new Error(`Command ${commandId} not found`);
  }
  // Usually the timeout marker written above (`server_outcome`); an agent
  // result that landed between the last poll and that write keeps the row.
  return {
    ...(timedOutCommand as QueuedCommand),
    provenance: terminalCommandProvenance(timedOutCommand),
    ...(closedUnsent ? { neverSent: true as const } : {}),
  };
}

/**
 * Queue a command and attempt immediate dispatch to the agent websocket.
 *
 * #5128: this is now a thin adapter over `dispatchDeviceCommand`, the single
 * enqueue seam. Offline delivery follows the command type registry.
 */
export async function queueCommandForExecution(
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload = {},
  options: {
    userId?: string;
    preferHeartbeat?: boolean;
    expectedOrgId?: string;
    /** Explicit override; wins over the registry default and the flag. */
    offlinePolicy?: OfflinePolicy;
    /** #5022 W01 — who DECIDED this command, when an AI surface did. */
    aiOrigin?: AiOriginRef;
    /**
     * Reserve the command id up front: a restore confirmed with a step-up is
     * authorized for exactly this id before the command exists
     * (services/backupRestoreAuthorization.ts).
     */
    commandId?: string;
    /**
     * Persist the row through the caller's open transaction but do not push it;
     * the result carries `deliver` for the caller to run after commit.
     */
    deferDelivery?: boolean;
    /** See `DispatchDeviceCommandInput`. */
    deliverWithinMs?: number;
    /** #5137 — see `DispatchDeviceCommandInput`. */
    requesterSession?: boolean;
    requesterScope?: 'partner';
  } = {}
): Promise<QueueCommandForExecutionResult> {
  // #8959: answered as an error, like the refusals made outside the seam.
  if (isProtectedSoftwareUninstall(type, payload)) return { error: PROTECTED_SOFTWARE_TITLE_MESSAGE };
  const res = await dispatchDeviceCommand({
    deviceId,
    type,
    payload,
    ...(options.commandId !== undefined ? { commandId: options.commandId } : {}),
    ...(options.userId !== undefined ? { userId: options.userId } : {}),
    ...(options.aiOrigin !== undefined ? { aiOrigin: options.aiOrigin } : {}),
    ...(options.preferHeartbeat !== undefined ? { preferHeartbeat: options.preferHeartbeat } : {}),
    ...(options.expectedOrgId !== undefined ? { expectedOrgId: options.expectedOrgId } : {}),
    ...(options.offlinePolicy !== undefined ? { offlinePolicy: options.offlinePolicy } : {}),
    ...(options.deferDelivery ? { deferDelivery: true } : {}),
    ...(options.deliverWithinMs !== undefined ? { deliverWithinMs: options.deliverWithinMs } : {}),
    ...(options.requesterSession !== undefined ? { requesterSession: options.requesterSession } : {}),
    ...(options.requesterScope !== undefined ? { requesterScope: options.requesterScope } : {}),
  });

  return toQueueCommandForExecutionResult(res);
}

/** Queue without holding a database transaction across socket delivery. */
export async function queueCommandForExecutionWithSystemPrecheck(
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload = {},
  options: NonNullable<Parameters<typeof queueCommandForExecution>[3]> & { expectedOrgId: string },
): Promise<QueueCommandForExecutionResult> {
  if (isProtectedSoftwareUninstall(type, payload)) return { error: PROTECTED_SOFTWARE_TITLE_MESSAGE };
  const res = await dispatchDeviceCommandWithSystemPrecheck({ deviceId, type, payload, ...options });
  return toQueueCommandForExecutionResult(res);
}

/** The dispatch seam's result in the shape both queueCommandForExecution entry points return. */
function toQueueCommandForExecutionResult(res: DispatchDeviceCommandResult): QueueCommandForExecutionResult {
  if (!res.ok) {
    if (res.code === 'bitlocker_agent_too_old') {
      return {
        error: res.error,
        refusal: res.code,
        bitlockerAgent: { agentVersion: res.agentVersion, minAgentVersion: res.minAgentVersion },
      };
    }
    return res.code === 'trust_denied' && res.trust
      ? { error: res.error, refusal: res.code, trust: res.trust }
      : { error: res.error, refusal: res.code };
  }
  if (res.delivery === 'cancelled') {
    // The push's claim-time eligibility check cancelled the row: it exists but
    // will never run. Report it as the refusal it is, with the reason.
    return { command: res.command, error: cancelledCommandError(res.cancelReason), refusal: 'cancelled' };
  }
  return {
    command: res.command,
    delivery: res.delivery,
    deliverBy: res.deliverBy,
    ...(res.deliver ? { deliver: res.deliver } : {}),
  };
}

export async function queueBackupStopCommand(
  deviceId: string,
  options: {
    userId?: string;
    jobId?: string;
  } = {}
): Promise<QueueCommandForExecutionResult> {
  return runOutsideDbContextSafe(() =>
    withSystemDbAccessContext(async () => {
      const result = await queueCommandForExecution(
        deviceId,
        CommandTypes.BACKUP_STOP,
        // jobId targets one workload on a queue-capable helper
        // (BACKUP_QUEUE_MIN_HELPER_VERSION). Older helpers ignore the field
        // and stop every backup on the device — the pre-queue behaviour.
        { reason: 'cancelled', ...(options.jobId ? { jobId: options.jobId } : {}) },
        options
      );

      if (result.error) {
        return result;
      }

      if (result.command?.status !== 'sent' && result.command?.id) {
        await db
          .delete(deviceCommands)
          .where(
            and(
              eq(deviceCommands.id, result.command.id),
              eq(deviceCommands.status, 'pending')
            )
          );
        return {
          error: 'Backup stop could not be dispatched immediately',
        };
      }

      return result;
    })
  );
}

export interface ExecuteCommandOptions {
  /** Preallocated ID for callers that must commit result-handler state before dispatch. */
  commandId?: string;
  userId?: string;
  timeoutMs?: number;
  preferHeartbeat?: boolean;
  /**
   * The organization the caller made its dispatch decision under. When set,
   * the precheck refuses the dispatch unless the device is STILL in that org
   * (#5264).
   *
   * Why this is a parameter and not just RLS: `precheckCommandExecution`
   * resolves the device by id alone, and `executeCommandWithSystemPrecheck`
   * runs that read under a SYSTEM scope that bypasses RLS entirely. Any
   * background caller holding a device id from an earlier decision — an
   * approved intent, a queued act step, a durable Operator task — can
   * therefore dispatch a live command to a device that has since been moved
   * to another organization, attributed to the ORIGINAL org's agent
   * principal. That is an active cross-tenant command dispatch, not a stale
   * read.
   *
   * REQUIRED (not optional) on `executeCommandWithSystemPrecheck` — see
   * `SystemPrecheckCommandOptions`. Optional here because `executeCommand`
   * runs the precheck inside the caller's OWN org-scoped RLS transaction,
   * where the `devices` SELECT already cannot see another tenant's row; the
   * request routes get their guarantee from RLS and pass nothing. Passing it
   * there anyway is harmless defence in depth.
   */
  expectedOrgId?: string;
  /**
   * Which polling consumer on the device picks up this command.
   * - 'agent' (default): the long-lived Go agent. Has a WS connection, so
   *   executeCommand dispatches over WS for low latency.
   * - 'watchdog': the separate breeze-watchdog process. Has NO WebSocket —
   *   it polls via heartbeat (`claimPendingCommandsForDevice(..., 'watchdog')`
   *   in routes/agents/heartbeat.ts). When targetRole is 'watchdog' we
   *   MUST skip the WS dispatch path entirely and just write the row;
   *   otherwise the command is sent to the agent WS (wrong consumer) and
   *   the row's default target_role='agent' hides it from the heartbeat
   *   claim query, leaving it pending forever.
   *
   * NOTE: because the watchdog polls every heartbeat (~5–10s per device,
   * sometimes slower), callers targeting the watchdog should pass a larger
   * timeoutMs than they would for an agent command.
   */
  targetRole?: 'agent' | 'watchdog';
  /** #5022 W01 — who DECIDED this command, when an AI surface did. */
  aiOrigin?: AiOriginRef;
  /**
   * #5022 W01 — suppress the `ai.command.executed` row because the CALLER
   * already writes one for the same mutation. See the twin field on
   * `queueCommand`'s options.
   */
  suppressAiCommandAudit?: boolean;
}

/**
 * `ExecuteCommandOptions` for the SYSTEM entry point, where `expectedOrgId` is
 * mandatory rather than optional (#5264).
 *
 * `executeCommandWithSystemPrecheck` runs its device lookup under a scope that
 * bypasses RLS, so nothing else in the stack can tell the caller's tenant from
 * anyone else's. Requiring the field at the type level makes the omission a
 * compile error at the call site rather than a silent cross-tenant dispatch in
 * production — the same reason the RLS contract tests exist rather than a
 * review checklist.
 */
export type SystemPrecheckCommandOptions =
  Omit<ExecuteCommandOptions, 'expectedOrgId'> & { expectedOrgId: string };

/**
 * Watchdog-targeted commands have no WS consumer; the WS pre-check and the
 * dispatch path must be skipped entirely for them. The heartbeat poll path in
 * routes/agents/heartbeat.ts picks them up. Derived in ONE place so the
 * precheck and the dispatch phase can never disagree about it.
 */
function dispatchesViaWs(options: ExecuteCommandOptions): boolean {
  return (options.targetRole ?? 'agent') === 'agent' && !(options.preferHeartbeat ?? false);
}

/**
 * The columns of the device row the dispatch phase still needs once the
 * precheck's DB context has closed — the WS target, and the org/hostname the
 * audit row is stamped with. Deliberately just these three: everything else
 * the precheck selects (status, the watchdog freshness fields, the
 * agent-edition triple) is consumed by a gate that runs BEFORE the context
 * closes, and carrying it forward would invite the dispatch phase to start
 * reasoning about a snapshot whose gate has already passed.
 */
interface PreparedCommandDevice {
  agentId: string;
  orgId: string;
  hostname: string;
}

type CommandPrecheckOutcome =
  | { ok: true; device: PreparedCommandDevice }
  | { ok: false; result: CommandResult };

/**
 * At most one Sentry event per deciding org per window for the #5264
 * cross-tenant refusal below.
 *
 * Same reasoning as `reportHeldContextDispatch` further down this file, which
 * exists because a hot path emitting one event per call has previously burned
 * thousands of events/day off the org quota. The refusal is rare by design,
 * but it is NOT rare by construction: a durable AI Operator task re-runs its
 * verification read on a schedule for as long as it stays `waiting`, and a
 * bulk org move can strand many device ids at once — either one would fire an
 * event per attempt, and the Nth is worth nothing the first was not.
 *
 * A SEPARATE map from `heldContextDispatchLastCapture` on purpose: sharing one
 * would let a burst of either signal silently suppress the other for a whole
 * window, and "a dispatch was refused across tenants" and "a dispatch was made
 * from inside a held context" are problems an operator needs to see
 * independently.
 *
 * Keyed by the DECIDING org rather than the device, so one misbehaving caller
 * cannot evict everyone else's window by cycling device ids — and capped,
 * because unlike the three-valued `scope` key the sibling uses, the org space
 * is unbounded. Blowing past the cap inside one window IS the storm this
 * throttle exists for, so dropping the whole map (rather than growing it) is
 * the right failure mode: the next refusal per org re-alerts and the map
 * restarts small.
 *
 * The console line stays unthrottled: it carries the deviceId, the command
 * type and the ACTUAL org, none of which may ride a Sentry tag. Logs have no
 * quota, so the event is the alert and the log line is the attribution.
 */
const CROSS_TENANT_REFUSAL_CAPTURE_THROTTLE_MS = 15 * 60 * 1000;
const CROSS_TENANT_REFUSAL_MAX_TRACKED_ORGS = 200;
const crossTenantRefusalLastCapture = new Map<string, number>();

function shouldCaptureCrossTenantRefusal(expectedOrgId: string): boolean {
  const now = Date.now();
  const last = crossTenantRefusalLastCapture.get(expectedOrgId);
  if (last !== undefined && now - last < CROSS_TENANT_REFUSAL_CAPTURE_THROTTLE_MS) return false;
  if (crossTenantRefusalLastCapture.size >= CROSS_TENANT_REFUSAL_MAX_TRACKED_ORGS) {
    crossTenantRefusalLastCapture.clear();
  }
  crossTenantRefusalLastCapture.set(expectedOrgId, now);
  return true;
}

/**
 * Phase 1 of `executeCommand` — every gate that must clear BEFORE a
 * `device_commands` row exists: the device lookup, the partner-trust
 * capability check, the artifact-edition gate, the liveness gates and the
 * interactive WS fast-fail, in exactly that order.
 *
 * Reads `devices` and evaluates partner trust, so it needs an RLS access
 * context — and deliberately does NOT open one of its own, because which
 * context is correct belongs to the caller: a request route runs this inside
 * its auth transaction (RLS-gated, the security property `executeCommand` has
 * always had), while a background caller uses
 * `executeCommandWithSystemPrecheck` to get a short system context that closes
 * before anything waits on the device.
 *
 * THE DEVICE LOOKUP IS NOT SELF-TENANTING (#5264). It is
 * `WHERE devices.id = $1` with no org predicate, so its isolation comes
 * ENTIRELY from the ambient RLS context — which is exactly what the system
 * path does not have. `options.expectedOrgId` closes that: when the caller
 * says which org it decided under, a device that has since moved refuses the
 * dispatch here, before any `device_commands` row exists. The system entry
 * point makes it mandatory; see `SystemPrecheckCommandOptions`.
 *
 * Every terminal `CommandResult` returned here predates the row, so none of
 * them carries a `commandId` — that preserves the "commandId present ⇔ row
 * exists" contract the dispatch phase relies on.
 */
async function precheckCommandExecution(
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload,
  options: ExecuteCommandOptions,
): Promise<CommandPrecheckOutcome> {
  const { userId } = options;
  const targetRole = options.targetRole ?? 'agent';
  const dispatchViaWs = dispatchesViaWs(options);

  // #12321: every executeCommand variant prechecks here, so this is the one
  // place the second insert lane refuses the server-only BitLocker-suspend key.
  if (payloadCarriesRestartSuspendKey(payload)) {
    return { ok: false, result: { status: 'failed', error: RESTART_SUSPEND_NOT_ALLOWED_MESSAGE } };
  }

  // 1. Verify device inside the caller's transaction (RLS-protected ONLY when
  // the caller holds a tenant-scoped context — see the header note on #5264
  // and the explicit `expectedOrgId` gate immediately after this SELECT).
  // agentEdition/watchdogEdition/agentVersion/watchdogVersion feed the
  // artifact-edition gate below (#4093, #4297) — cheap here because this
  // SELECT already runs.
  const [device] = await db
    .select({
      id: devices.id,
      status: devices.status,
      agentId: devices.agentId,
      orgId: devices.orgId,
      siteId: devices.siteId,
      hostname: devices.hostname,
      watchdogLastSeen: devices.watchdogLastSeen,
      agentEdition: devices.agentEdition,
      agentVersion: devices.agentVersion,
      watchdogVersion: devices.watchdogVersion,
      watchdogEdition: devices.watchdogEdition,
      backupReadProtocolVersion: devices.backupReadProtocolVersion,
      backupWriteProtocolVersion: devices.backupWriteProtocolVersion,
      backupIntegrityProtocolVersion: devices.backupIntegrityProtocolVersion,
      backupHypervCheckpointProtocolVersion: devices.backupHypervCheckpointProtocolVersion,
    })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);

  if (!device) {
    return { ok: false, result: { status: 'failed', error: 'Device not found' } };
  }

  // #5264 — fail-closed tenancy gate. The SELECT above has no org predicate,
  // and under the system scope RLS is not filtering it either, so this is the
  // ONLY thing standing between a device that moved organizations and a live
  // command dispatched into its new tenant under the old tenant's principal.
  // It runs FIRST — before trust, edition and liveness — because none of those
  // gates mean anything once the device is known to be the wrong tenant's, and
  // because their refusal strings would otherwise leak that a device with this
  // id exists and what state it is in.
  if (options.expectedOrgId !== undefined && device.orgId !== options.expectedOrgId) {
    // The deviceId and the two org ids are attribution, so they ride the log
    // line, not the Sentry event: a device id never belongs in a tag, and the
    // event's job is only to alert that the class occurred at all.
    console.error(
      '[commandQueue] refusing dispatch: device is no longer in the deciding organization (#5264)',
      { deviceId, type, expectedOrgId: options.expectedOrgId, actualOrgId: device.orgId },
    );
    if (shouldCaptureCrossTenantRefusal(options.expectedOrgId)) {
      // Invariant text: it is the Sentry grouping key, so the varying part
      // rides the allowlisted `org_id` tag rather than the message.
      captureMessage(
        '[commandQueue] command dispatch refused: device left the deciding organization between '
          + 'decision and dispatch (#5264)',
        { eventCode: 'command_dispatch_cross_tenant_refused', tags: { org_id: options.expectedOrgId } },
      );
    }
    // Deliberately indistinguishable from a genuine miss — byte-identical to
    // the sibling gate on the QUEUE lane (`dispatchDeviceCommand.ts`, which
    // has carried this same `expectedOrgId` contract for the
    // `queueCommandForExecution` callers). The two are one contract: a caller
    // holding a device id it no longer has any claim to must not learn from
    // the error string that the device still exists somewhere.
    return { ok: false, result: { status: 'failed', error: 'Device not found' } };
  }

  // A device parked in a holding org receives lifecycle removal only. After
  // the tenancy gate (a wrong-tenant device answers not-found first) and
  // before trust, so nothing about the device's trust state is revealed.
  if (!isParkedDeliverableCommandType(type) && (await isParkedDevice(db, deviceId))) {
    return {
      ok: false,
      result: { status: 'failed', error: PARKED_DEVICE_COMMAND_REFUSAL_MESSAGE },
    };
  }

  // A device of a tenant that is not active receives removal and teardown
  // only. After the tenancy gate (a wrong-tenant device answers not-found
  // first) and before trust.
  if (!(await deviceTenantAcceptsCommand({ deviceId, commandType: type }))) {
    return {
      ok: false,
      result: { status: 'failed', error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE, refusal: 'tenant_inactive' },
    };
  }

  // #13624: the executeCommand lane's twin of dispatchDeviceCommand's gate —
  // a `script` command whose requester the delivery-time check would cancel
  // for is refused before the row exists (scriptRequesterAuthority.ts).
  if (type === CommandTypes.SCRIPT && userId) {
    const outside = await findDevicesOutsideRequesterScriptAuthority(userId, [device]);
    if (outside.size > 0) {
      return { ok: false, result: { status: 'failed', error: REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE } };
    }
  }

  try {
    await assertDeviceExecuteAllowed(deviceId, type, userId);
  } catch (e) {
    if (e instanceof TrustDeniedError) {
      return {
        ok: false,
        result: {
          status: 'failed',
          error: e.code,
          trust: { capability: e.capability, reason: e.reason },
        },
      };
    }
    throw e;
  }

  // #4093 — artifact-edition gate for agent-binary updates, at the dispatch
  // chokepoint. Runs BEFORE the liveness gates below on purpose: an edition
  // mismatch is a permanent property of the installed build, so reporting the
  // transient "watchdog is not reporting" first would send the operator back
  // to retry a dispatch that can never succeed. Inert for every other command
  // type (see AGENT_BINARY_UPDATE_COMMAND_TYPES).
  const editionRefusal = agentBinaryUpdateDispatchRefusal({
    commandType: type,
    targetRole,
    device,
  });
  if (editionRefusal) {
    console.warn(
      `[commandQueue] ${type} dispatch refused for device ${deviceId} (#4093): ${editionRefusal}`,
    );
    return { ok: false, result: { status: 'failed', error: editionRefusal } };
  }

  // #12169 — minimum-OS gate for the same agent-binary updates: never send a
  // Mac a build its macOS is below. Permanent until the OS is upgraded, so it
  // also runs before the liveness gates. Inert for every other command type.
  const osFloorRefusal = await agentOsFloorRefusal(db, { type, deviceId, payload });
  if (osFloorRefusal) {
    console.warn(`[commandQueue] ${type} dispatch refused for device ${deviceId} (#12169): ${osFloorRefusal}`);
    return { ok: false, result: { status: 'failed', error: osFloorRefusal } };
  }

  // Same rule as the queue lane (dispatchDeviceCommand.ts): a storage read to
  // a helper that cannot use a storage session is refused before a row exists.
  // A backup to S3 storage is written only through a write-scoped storage
  // session, so a helper that cannot use one is refused the same way.
  // A privileged restore also needs a helper that checks restored bytes
  // against the snapshot attestation (services/backupRestoreGate.ts).
  const helperRefusal = backupReadHelperRefusal(type, payload, device.backupReadProtocolVersion)
    ?? backupWriteHelperRefusal(type, payload, device.backupWriteProtocolVersion)
    ?? restoreIntegrityHelperRefusal(type, device.backupIntegrityProtocolVersion)
    ?? hypervStagingHelperRefusal(type, payload, device.backupWriteProtocolVersion)
    ?? hypervCheckpointHelperRefusal(type, payload, device.backupHypervCheckpointProtocolVersion);
  if (helperRefusal) {
    return { ok: false, result: { status: 'failed', error: helperRefusal } };
  }

  if (targetRole === 'watchdog') {
    // `device.status` reflects the MAIN agent's liveness (only the main-agent
    // heartbeat branch writes status/lastSeenAt; the watchdog branch does
    // not — see routes/agents/heartbeat.ts). A wedged/silent agent is exactly
    // when a watchdog restart is needed, so gating watchdog commands on
    // `status === 'online'` would reject the entire population this path
    // exists for. Gate on the WATCHDOG's own liveness instead. Nothing ever
    // sets watchdogStatus='offline', so freshness of watchdogLastSeen is the
    // only reliable signal — and the watchdog only heartbeats while in
    // FAILOVER (when it actually polls for these commands), so a fresh
    // watchdogLastSeen also means the command will be claimed.
    const watchdogAgeMs = device.watchdogLastSeen
      ? Date.now() - device.watchdogLastSeen.getTime()
      : Infinity;
    if (watchdogAgeMs > WATCHDOG_STALE_MS) {
      return {
        ok: false,
        result: {
          status: 'failed',
          error: 'Watchdog is not reporting; cannot dispatch watchdog command',
        },
      };
    }
  } else if (device.status !== 'online') {
    return {
      ok: false,
      result: { status: 'failed', error: `Device is ${device.status}, cannot execute command` },
    };
  }

  // Fast-fail interactive commands when the WS is known-dead. The user is
  // actively waiting in the UI; queueing and burning the full timeout when
  // we already know the connection is gone wastes ~15–30 s and surfaces a
  // misleading error. Non-interactive callers (and the heartbeat fallback)
  // can still queue normally.
  //
  // "Known-dead" is `absent` only (#4142): no local socket AND a presence
  // read that answered with no lease. An agent connected to another instance
  // is reached through the relay, and an unreadable Redis is not evidence the
  // agent is gone.
  if (
    device.agentId &&
    dispatchViaWs &&
    INTERACTIVE_COMMAND_TYPES.has(type) &&
    (await agentReachability(device.agentId)) === 'absent'
  ) {
    // Log so ops can correlate spikes of unreachable-fast-fails with WS pool
    // health. This is the single most useful signal for diagnosing recurrences
    // of issue #391 — without it the failure is invisible until users complain.
    console.warn('[commandQueue] interactive command fast-fail (WS not connected)', {
      deviceId,
      agentId: device.agentId,
      type,
    });
    return { ok: false, result: { status: 'failed' as const, error: DEVICE_UNREACHABLE_ERROR } };
  }

  return { ok: true, device };
}

interface InsertedCommand {
  command: typeof deviceCommands.$inferSelect;
  /**
   * Settles when the dispatch-time audit entry is written, or could not be
   * (reported here). It never rejects.
   */
  auditWritten: Promise<void>;
}

/**
 * The row-writing half of the dispatch phase, shared by `dispatchPreparedCommand`
 * (which then pushes over WS and waits) and `enqueueWatchdogCommand` (which
 * returns as soon as the row exists). Inserts the `device_commands` row and
 * writes the dispatch-time audit rows. Must run OUTSIDE the caller's DB context
 * (both callers wrap it in `runOutsideDbContextSafe`) so the INSERT commits
 * immediately. Returns undefined only when the INSERT returned no row.
 */
async function insertPreparedCommand(
  device: PreparedCommandDevice,
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload,
  options: ExecuteCommandOptions,
): Promise<InsertedCommand | undefined> {
  const { timeoutMs = 30000, userId } = options;
  const targetRole = options.targetRole ?? 'agent';

  // #12321: the precheck already refuses the BitLocker-suspend key with a clean
  // result; this is the insert lane's own guard, so no future caller of this
  // function can write it.
  assertNoRestartSuspendKey(payload);

  // Validate userId for the created_by FK. Shared with queueCommand — see
  // `resolveCommandCreatedBy` for why synthetic-auth ids degrade to NULL and
  // why the probe opens its own system context. The sibling drift this used
  // to warn about (queueCommand/queueCommandForExecution stamping verbatim,
  // breaking the hyperv/backup/vault/mssql/incident/agent-logs tools) is
  // closed: both insert sites now go through that one helper (#3978).
  const safeUserId = await resolveCommandCreatedBy(deviceId, userId, options.aiOrigin);

  // #3112: the caller's budget has to travel WITH the command, not merely bound
  // the server-side wait below. The agent's helper-IPC path used a hardcoded
  // per-attempt timeout, so raising `timeoutMs` here changed only how long the
  // server waited while the device gave up on its own schedule underneath.
  // Publishing it as `timeoutSeconds` — the key the agent's script path already
  // reads — lets the device bound its own work by what the caller is waiting for.
  //
  // Never clobber an explicit value: callers that set their own `timeoutSeconds`
  // (script execution, for one) carry the more specific intent.
  //
  // Agent-targeted only. The watchdog is a different consumer with no helper-IPC
  // path to bound, and its callers are explicitly told to pass a LARGER
  // timeoutMs than they would for an agent command (see the targetRole doc
  // above) — publishing that inflated number into its payload would be
  // misleading rather than useful.
  const payloadWithBudget = (
    targetRole === 'agent'
    && payload
    && typeof payload === 'object'
    && !Array.isArray(payload)
    && (payload as Record<string, unknown>).timeoutSeconds === undefined
  )
    ? { ...(payload as Record<string, unknown>), timeoutSeconds: Math.ceil(timeoutMs / 1000) }
    : payload;

  const persisted = persistableCommandPayload(deviceId, type, payloadWithBudget, options.commandId);

  // Insert command (device_commands — no RLS, but establish a system context
  // so it isn't a contextless bare-pool write under runOutsideDbContext, #1375).
  const [command] = await withSystemDbAccessContext(() =>
    db
      .insert(deviceCommands)
      .values({
        deviceId,
        type,
        payload: persisted.payload,
        ...(persisted.commandId ? { id: persisted.commandId } : {}),
        status: 'pending',
        createdBy: safeUserId,
        targetRole,
        // #5128. executeCommand is synchronous by contract (the caller waits
        // via waitForCommandResult), so it stays `reject` — and a `reject`
        // row gets NO `deliver_by`. Review round 2 (J): stamping the
        // 5-minute race grace here cut every executeCommand row's pending
        // window from the legacy 30-minute execution clock to 5 minutes,
        // including watchdog-targeted binary/restart work and other
        // `preferHeartbeat` callers, and it expired a barrier-held reboot
        // while the power-state barrier was deliberately holding it. NULL
        // keeps the legacy clock, so nothing changes for reject callers.
        // (Deliberately no literal command-type names here: the #4093 scan in
        // agentEditionCompat.test.ts greps raw file text, and this hub file
        // must stay off its allowlist so a real raw insert still trips it.)
        deliverBy: deliverByFor({ kind: 'reject' }),
        submittedOrgId: device.orgId,
        ...aiOriginColumns(options.aiOrigin),
      })
      .returning(),
  );

  if (!command) return undefined;

  // #5022 W01 — see the twin in `queueCommand`. This path already holds the
  // device row from step 1, so no extra lookup is needed.
  if (options.aiOrigin && !options.suppressAiCommandAudit) {
    writeAiCommandAudit({
      aiOrigin: options.aiOrigin,
      orgId: device.orgId,
      deviceId,
      hostname: device.hostname,
      commandId: command.id,
      commandType: type,
      actorId: safeUserId ?? options.userId ?? null,
    });
  }

  // Audit log for mutating commands. Not awaited here, so it does not hold up
  // the send; `dispatchPreparedCommand` awaits it before it waits for the device.
  // Uses device info fetched in step 1 to avoid an RLS-gated query.
  let auditWritten: Promise<void> = Promise.resolve();
  if (AUDITED_COMMANDS.has(type)) {
    // Claimed up front, like createAuditLogAsync (fire-and-forget write).
    markRequestAuditWritten();
    auditWritten = withDbAccessContext(
      { scope: 'organization', orgId: device.orgId, accessibleOrgIds: [device.orgId] },
      () =>
        db
          .insert(auditLogs)
          .values({
            orgId: device.orgId,
            actorType: safeUserId ? 'user' : 'system',
            actorId: safeUserId || '00000000-0000-0000-0000-000000000000',
            action: `agent.command.${type}`,
            resourceType: 'device',
            resourceId: deviceId,
            resourceName: device.hostname,
            details: commandAuditDetails(command.id, type, persisted.payload),
            // Dispatch-time row: the agent hasn't reported back yet, so
            // this cannot claim 'success' (#4225).
            result: 'dispatched',
          })
          .execute()
    )
      .then(() => undefined, (err) => {
        console.error('Failed to write audit log', {
          commandId: command.id,
          deviceId,
          type,
          orgId: device.orgId,
          error: err,
        });
        captureException(err);
      });
  }

  return { command, auditWritten };
}

/**
 * The one push of a command that `dispatchPreparedCommand` has queued: claim,
 * prepare, send over the WebSocket, and give the claim back when nothing was
 * delivered. Retries briefly on send failure: a transient WS hiccup (e.g.
 * mid-reconnect) can fail a single send even when the connection comes back
 * ~hundreds of ms later. Retrying gives the pool a chance to recover before we
 * fall through to the multi-second timeout.
 *
 * Returns the caller's answer when the command can get no other, or null when the
 * row is to be polled. `behind_older`: polled too, but nothing was sent, because the
 * claim found an older command of its group ahead (services/commandOlderInFlight.ts).
 */
async function claimAndPushCommand(
  command: { id: string },
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload,
  /** The end of the caller's wait for the answer. */
  waitEndsAt: () => Date,
): Promise<CommandResult | 'behind_older' | null> {
  const claimed = await claimPendingCommandForDelivery(command.id);
  if (claimed.status === 'held' && claimed.reason === 'behind_older_command') return 'behind_older';
  if (claimed.status === 'cancelled') {
    // Claim-time eligibility refused and terminalised the row: it will
    // never reach the agent, so fail now with the reason instead of
    // polling a terminal row until `timeoutMs`.
    return {
      status: 'failed' as const,
      error: cancelledCommandError(claimed.reason),
      commandId: command.id,
      // This call's own claim refused the row it just inserted, before any push.
      provenance: 'refused_before_send' as const,
    };
  }
  if (claimed.status === 'claimed') {
    // Same late-binding preparation as the heartbeat claim and the
    // enqueue-time push: the registered refresher runs FIRST (it resolves
    // anything the row stores only by reference, e.g. a storage
    // destination), then decryption. The refresher sees the stored
    // payload — the reference, never an inline credential.
    const queuedPayload = claimed.payload ?? payload;
    const refreshed = await refreshClaimedPayloadForPush(
      type,
      queuedPayload && typeof queuedPayload === 'object' && !Array.isArray(queuedPayload)
        ? (queuedPayload as Record<string, unknown>)
        : {},
      { commandId: command.id, deviceId, type, claimedAt: claimed.executedAt },
    );
    if (!refreshed.ok && refreshed.refusal !== null) {
      // Refused: the row is already expired (the reaper reports it), and
      // no retry can succeed — fail now instead of burning `timeoutMs`.
      // We hold the claim and have not pushed: no frame left.
      return { status: 'failed' as const, error: refreshed.refusal, commandId: command.id, provenance: 'refused_before_send' as const };
    }
    // Decrypt once up-front; null means the payload can't be refreshed or
    // decrypted, so there's nothing deliverable to retry — skip the send
    // loop and release.
    const delivered = refreshed.ok
      ? decryptCommandForDelivery({ id: command.id, type, deviceId, payload: refreshed.payload })
      : null;
    // #8318 §6.4: every attempt goes to the agent_id read IN the claim,
    // never to `device.agentId`, read before it: a reattach or re-enroll
    // that committed in between hands the row to a different install.
    const claimedAgentId = claimed.agentId;
    // #4142: through the relay facade, so an agent on another instance is
    // reached. Same command id on every attempt. Only `offline` is retried
    // (a WS hiccup mid-reconnect); `uncertain` keeps the claim and falls
    // through to polling (a re-push could run the command twice); any other
    // not-delivered answer is final and releases once.
    let disposition: DispatchDisposition = 'not_delivered';
    let lastStatus: DispatchOutcome['status'] | 'rejected' | 'undeliverable' = 'undeliverable';
    for (let attempt = 0; delivered && attempt < SEND_RETRY_ATTEMPTS; attempt++) {
      const sent = await dispatchToAgent(claimedAgentId, toAgentCommandFrame(delivered), claimed.recordUnder);
      disposition = sent.disposition;
      lastStatus = sent.outcome?.status ?? 'rejected';
      if (disposition !== 'not_delivered') {
        if (attempt > 0) {
          console.warn('[commandQueue] dispatch recovered after retry', {
            commandId: command.id,
            deviceId,
            agentId: claimedAgentId,
            type,
            attempt: attempt + 1,
            status: lastStatus,
          });
        }
        break;
      }
      if (lastStatus !== 'offline') break;
      console.warn('[commandQueue] dispatch found the agent offline, will retry', {
        commandId: command.id,
        deviceId,
        agentId: claimedAgentId,
        type,
        attempt: attempt + 1,
        maxAttempts: SEND_RETRY_ATTEMPTS,
      });
      if (attempt < SEND_RETRY_ATTEMPTS - 1) {
        await new Promise((resolve) => setTimeout(resolve, SEND_RETRY_DELAY_MS));
      }
    }
    if (disposition === 'not_delivered') {
      // An interactive command that goes on waiting (`expired`, below) gets the
      // end of the wait as its delivery deadline (#15350): the wait closes the
      // row, but not when this process stops during it, and the next heartbeat
      // would then run what the user was told had failed.
      if (INTERACTIVE_COMMAND_TYPES.has(type) && lastStatus === 'expired') {
        await releaseClaimedCommandDelivery(command.id, claimed.executedAt, undefined, waitEndsAt());
      } else {
        await releaseClaimedCommandDelivery(command.id, claimed.executedAt);
      }
      console.warn('[commandQueue] dispatch did not deliver; claim released', {
        commandId: command.id,
        deviceId,
        agentId: claimedAgentId,
        type,
        status: lastStatus,
      });
      // Nothing was delivered. For interactive commands the user is
      // staring at a spinner — short-circuit with the unreachable error
      // rather than burning the full poll timeout. (An `uncertain` push
      // never lands here: it polls, claim kept.)
      // For non-interactive commands, fall through to polling: the agent
      // may still pick the command up via the heartbeat path before the
      // timeout fires, in which case the user gets a real result.
      // So after `expired`: the seconds have been spent, on an agent whose
      // process does not answer the relay (#15336) and which is about to come
      // back on another. Told "not reachable" now, the user would try again, and
      // the heartbeat would then deliver this one as well, an older file write
      // after the newer. The end of the wait closes a row that nobody took.
      if (INTERACTIVE_COMMAND_TYPES.has(type) && lastStatus !== 'expired') {
        // Row already exists at this point — attach its id so the
        // "commandId present ⇔ row exists" contract holds on this path too.
        // A push was attempted and the claim released; the heartbeat claim
        // can still deliver the row. Not evidence that nothing was sent.
        return { status: 'failed' as const, error: DEVICE_UNREACHABLE_ERROR, commandId: command.id, provenance: 'server_outcome' as const };
      }
    }
  }
  return null;
}

/** How often a command that waits behind an older one looks whether that one has ended. */
export const OLDER_COMMAND_RECHECK_MS = 2_000;

/**
 * For the poll of a command that had to wait behind an older one: runs `push`
 * once, when the older one has ended. When its claim finds another one ahead, it
 * goes on looking. Asked only while the row is `pending`, so
 * one that a heartbeat took is left alone, and `push` claims the row like any
 * other sender. A claim that is refused ends the row, which the poll then reads.
 * Not near the end of the wait, also when the look itself took long: the caller
 * would be told of a timeout for a command that then ran.
 */
function onceOlderHasEnded(
  command: { id: string; type: string; agentId: string },
  timeoutMs: number,
  push: () => ReturnType<typeof claimAndPushCommand>,
): () => Promise<void> {
  const lastLookAt = Date.now() + timeoutMs - OLDER_COMMAND_RECHECK_MS;
  let nextLookAt = Date.now() + OLDER_COMMAND_RECHECK_MS;
  return async () => {
    const now = Date.now();
    if (now < nextLookAt || now > lastLookAt) return;
    nextLookAt = now + OLDER_COMMAND_RECHECK_MS;
    if (await mustWaitBehindOlder(command) || Date.now() > lastLookAt) return;
    if (await push() !== 'behind_older') nextLookAt = Infinity;
  };
}

/**
 * Phase 2 of `executeCommand` — queue, dispatch, and poll. Runs entirely
 * OUTSIDE the caller's DB context so the INSERT commits immediately and is
 * visible to the WebSocket handler that processes the agent's response
 * (a separate transaction); its own short system contexts cover the writes
 * that would otherwise be contextless bare-pool writes (#1375).
 *
 * `device` is the snapshot the precheck resolved. Re-reading it here would
 * defeat the point of the split, and there was never an atomic
 * authorisation-to-insert guarantee to lose: the precheck's SELECT has always
 * been a non-locking read.
 */
async function dispatchPreparedCommand(
  device: PreparedCommandDevice,
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload,
  options: ExecuteCommandOptions,
): Promise<CommandResult> {
  // #8959: the executeCommand insert site refuses the protected titles too.
  assertNotProtectedSoftwareUninstall(type, payload);
  const { timeoutMs = 30000 } = options;
  const dispatchViaWs = dispatchesViaWs(options);

  return runOutsideDbContextSafe(async () => {
    const inserted = await notingBeforeCommand('insert', () => insertPreparedCommand(device, deviceId, type, payload, options));
    if (!inserted) {
      // No row: nothing can have been sent.
      return { status: 'failed' as const, error: 'Failed to create command', provenance: 'no_row' as const };
    }
    const { command, auditWritten } = inserted;

    // Dispatch via WebSocket. Watchdog-targeted commands skip this entirely —
    // the watchdog has no WS and is picked up by the heartbeat claim query in
    // heartbeat.ts. Behind an older one of its type (a log level: #14978) the
    // command waits for the heartbeat, or until the older one has ended, and its
    // answer is polled for like any other.
    let whilePending: (() => Promise<void>) | undefined;
    let waitStartedAt: number | undefined;
    const waitEndsAt = () => new Date((waitStartedAt ?? Date.now()) + timeoutMs);
    if (device.agentId && dispatchViaWs) {
      const ordered = { id: command.id, type, agentId: device.agentId };
      const push = () => claimAndPushCommand(command, deviceId, type, payload, waitEndsAt);
      const pushAnswer = await mustWaitBehindOlder(ordered) ? 'behind_older' : await push();
      if (pushAnswer === 'behind_older') whilePending = onceOlderHasEnded(ordered, timeoutMs, push);
      else if (pushAnswer) return pushAnswer;
    }

    // What was sent is on record before the wait, which can outlive this process.
    await auditWritten;

    // Poll for result
    waitStartedAt = Date.now();
    const result = await waitForCommandResult(command.id, timeoutMs, undefined, whilePending);

    if (result.status === 'cancelled') {
      // Cancelled while we waited (e.g. by the heartbeat claim's eligibility
      // check). Its `result` is a cancellation record, not a CommandResult.
      // A push may have been attempted before the cancel: ambiguous.
      const reason = (result.result as { reason?: string } | null)?.reason;
      return { status: 'failed' as const, error: cancelledCommandError(reason), commandId: command.id, provenance: 'server_outcome' as const };
    }

    const finalResult = result.result ?? {
      status: 'failed' as const,
      error: 'Command did not complete',
    };
    // #12956 W02 review: the agent's own answer rides beside the stored
    // status as `agentStatus`. `status` is left exactly as every caller saw it
    // before (for a parked row, the server's `result_processing_failed`
    // marker); only the Wisp report (manage_services) reads `agentStatus`.
    const agentStatus = result.result && result.provenance === 'agent_result' ? terminalCommandAgentStatus(result) : null;
    // Last, so nothing stored in the row's result can override it.
    return {
      ...finalResult,
      // Only where it differs (a parked row): an accepted result's stored
      // status already IS the agent's, so its shape is unchanged.
      ...(agentStatus && agentStatus !== finalResult.status ? { agentStatus } : {}),
      commandId: command.id,
      ...(result.neverSent ? { neverSent: true as const } : {}),
      provenance: result.result ? result.provenance : 'server_outcome' as const,
    };
  });
}

/**
 * A backup write (MSSQL / Hyper-V) carries only a reference to its storage
 * destination; what the helper receives is decided at delivery, on the
 * delivery path's own connection. A helper that reports brokered writes is
 * given a write session scoped to the command's backup job — but only when
 * that connection can see the job. Dispatched from inside a held context, the
 * job the caller just created is still uncommitted, so delivery cannot see it
 * and falls back to sending the storage destination itself. That is decided by
 * dispatch timing, not by the helper, so it is refused here rather than left
 * to each caller to remember: create the job in a context that commits, then
 * dispatch at depth 0 (`executeCommandWithSystemPrecheck`).
 */
function assertBackupWriteDispatchedAfterCommit(type: CommandType | string): void {
  if (!BACKUP_WRITE_CREDENTIAL_COMMAND_TYPES.includes(type)) return;
  if (!getCurrentDbAccessContext()) return;
  throw new Error(
    `${type} must be dispatched after the transaction that created its backup job has committed, `
      + 'with no DB access context held — create the job in its own context, then dispatch with '
      + 'executeCommandWithSystemPrecheck.',
  );
}

/**
 * Execute a command and wait for result (convenience wrapper).
 *
 * When called from routes protected by authMiddleware, the entire request
 * handler runs inside a long-lived PostgreSQL transaction (via
 * withDbAccessContext).  If the device_commands INSERT stays inside that
 * transaction it is invisible to the WebSocket handler that processes the
 * agent's response (separate transaction) — so the result is silently
 * dropped and waitForCommandResult times out after 30 s.
 *
 * Fix: fetch the device (needs RLS → runs in the auth transaction), then
 * break out of the DB context for the device_commands lifecycle.
 * device_commands has no org_id column so RLS does not apply.
 *
 * NOTE for background callers (workers, schedulers, AI-agent runs): the
 * `runOutsideDbContext` inside the dispatch phase exits the AsyncLocalStorage,
 * but it CANNOT release a transaction the caller opened — so wrapping this
 * call in `withSystemDbAccessContext` just to satisfy the precheck pins a
 * pooled connection idle-in-transaction for the whole `timeoutMs` wait (#1105).
 * Use `executeCommandWithSystemPrecheck` instead.
 */
export async function executeCommand(
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload = {},
  options: ExecuteCommandOptions = {}
): Promise<CommandResult> {
  assertBackupWriteDispatchedAfterCommit(type);
  const precheck = await notingBeforeCommand('precheck', () => precheckCommandExecution(deviceId, type, payload, options));
  // Every precheck refusal predates the row.
  if (!precheck.ok) return { ...precheck.result, provenance: 'no_row' };
  return dispatchPreparedCommand(precheck.device, deviceId, type, payload, options);
}

/** Runs a step that comes before the command is sent, and marks what it throws (commandPhase.ts). */
async function notingBeforeCommand<T>(name: 'precheck' | 'insert', step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (err) {
    noteBeforeCommand(err, name);
    throw err;
  }
}

/**
 * At most one Sentry event per scope per window for the held-context guard
 * below. The same `db_operation_inside_held_context` code is deduped by call
 * site in `db/index.ts` for exactly this reason: a hot path emitting it per
 * call has previously burned thousands of events/day off the org quota, and
 * the Nth event from a scope you have already seen tells you nothing the first
 * did not. Bounded by construction — there are three scopes.
 *
 * The console line is deliberately NOT throttled: it carries the deviceId and
 * command type that attribute the violation to a caller, neither of which can
 * ride a Sentry tag (`commandType` is not in `ALLOWED_TAG_NAMES` and would be
 * scrubbed; a device id never belongs in one). Logs have no quota. So the
 * Sentry event is the alert and the log line is the attribution — the same
 * division of labour `reportContextlessWrite` uses.
 *
 * Deliberately NOT `db/index.ts`'s exported `shouldCaptureHeldContext`, even
 * though it is the same per-scope shape: its map is shared with the
 * `db_context_held_too_long` capture, so one signal would silently suppress the
 * other for a whole window. These are different problems — "a context was held
 * too long" vs "this dispatch was made from inside one" — and an operator needs
 * to see both. The cost of keeping them apart is the six lines below.
 */
const HELD_CONTEXT_DISPATCH_CAPTURE_THROTTLE_MS = 15 * 60 * 1000;
const heldContextDispatchLastCapture = new Map<string, number>();

function reportHeldContextDispatch(
  scope: string,
  deviceId: string,
  type: CommandType | string,
): void {
  // Invariant text: it is the Sentry grouping key, so the varying part rides
  // the allowlisted `scope` tag rather than the message.
  const message = '[commandQueue] executeCommandWithSystemPrecheck was called from inside an '
    + "existing DB access context. The caller's pooled connection stays pinned "
    + 'idle-in-transaction for the whole device round-trip (#1105/#4150) — call it at depth 0, '
    + 'or use executeCommand if the caller genuinely wants its own context to gate the precheck.';
  console.warn(message, { deviceId, type, scope });

  const now = Date.now();
  const last = heldContextDispatchLastCapture.get(scope);
  if (last !== undefined && now - last < HELD_CONTEXT_DISPATCH_CAPTURE_THROTTLE_MS) return;
  heldContextDispatchLastCapture.set(scope, now);
  captureMessage(message, {
    eventCode: 'db_operation_inside_held_context',
    tags: { scope },
  });
}

/**
 * `executeCommand` for callers that hold NO DB access context of their own —
 * BullMQ workers, schedulers, and the AI-agent run loop (which deliberately
 * runs contextless; see jobs/aiAgentRunner.ts).
 *
 * Such a caller cannot invoke `executeCommand` directly: the precheck's
 * `devices` SELECT would run on the bare pool, RLS would deny it, and every
 * dispatch would report "Device not found". Wrapping the whole call in a
 * system context makes it work — and pins a pooled Postgres connection
 * idle-in-transaction for the entire device round-trip, which is the #1105
 * pool-exhaustion shape (#4150, and #4133/3ec0439d2 before it in the workers).
 *
 * This entry point opens a system context for the PRECHECK ONLY and closes it
 * before anything waits on the device. The dispatch phase — the WS send and
 * the `waitForCommandResult` poll — runs at depth 0, holding nothing.
 *
 * Scope is system, matching what the background callers already passed. A
 * caller that needs the command gated by a specific tenant's RLS must open
 * that context itself and call `executeCommand` — but see the note there
 * about how long it will then hold a connection.
 *
 * BECAUSE the scope is system, the precheck's `devices` read is not filtered
 * by RLS at all, so `options.expectedOrgId` is MANDATORY here (#5264): every
 * caller must name the organization it made the dispatch decision under, and
 * a device that has moved since then is refused. It is a required parameter
 * rather than a lint rule so that adding a new background dispatch site
 * cannot compile without answering the question.
 *
 * PRECONDITION: no ambient DB access context. It is reported (not thrown) when
 * broken, because from inside someone else's transaction the no-held-context
 * promise is unrecoverable — see the guard below.
 */
export async function executeCommandWithSystemPrecheck(
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload = {},
  options: SystemPrecheckCommandOptions,
): Promise<CommandResult> {
  assertBackupWriteDispatchedAfterCommit(type);
  const ambient = getCurrentDbAccessContext();
  if (ambient) {
    reportHeldContextDispatch(ambient.scope, deviceId, type);
  }

  // ANY ambient context is joined, never nested inside. Two reasons, and the
  // second is why this is not just `scope === 'system'`:
  //
  //  - A nested `withSystemDbAccessContext` checks out a SECOND pooled
  //    connection while the caller's is still held for the whole round-trip —
  //    strictly worse than the bug this entry point exists to fix.
  //  - Escaping a caller's 'organization'/'partner' context to open a system
  //    one would run the precheck's `devices` read and trust check with FULL
  //    cross-tenant visibility, i.e. more permissively than the caller's own
  //    scope allows. Joining instead degrades toward "Device not found" — the
  //    fail-CLOSED direction, and the repo's standing contract that too little
  //    context denies rather than bypasses.
  //
  // Reaching here with an ambient context is a caller bug either way; the
  // guard above says so out loud. It must not also widen what the caller can
  // reach while it is being wrong.
  const precheck = ambient
    ? await precheckCommandExecution(deviceId, type, payload, options)
    : await runOutsideDbContextSafe(() =>
      withSystemDbAccessContext(
        () => precheckCommandExecution(deviceId, type, payload, options),
        'commandQueue.executeCommandWithSystemPrecheck',
      ));

  if (!precheck.ok) return { ...precheck.result, provenance: 'no_row' };
  return dispatchPreparedCommand(precheck.device, deviceId, type, payload, options);
}

/**
 * `executeCommand` for a caller that holds NO DB access context but must have
 * the precheck gated by a specific TENANT's RLS — a self-managed AI tool
 * handler (#7918; `AiTool.selfManagedDbContext`), which the chat wrapper,
 * the MCP route and the intent-release worker deliberately run without a
 * per-call transaction so the device wait below pins no connection; and a
 * route listed in middleware/selfManagedDbContextRoutes.ts for the same reason.
 *
 * Same two phases as `executeCommandWithSystemPrecheck`, with the caller's own
 * context in place of system scope: the precheck's `devices` read (and the
 * trust/parked/edition checks on it) runs in a SHORT `withDbAccessContext`
 * built from that context, which commits before anything waits; the dispatch
 * and the `waitForCommandResult` poll then run at depth 0. A device outside
 * the caller's tenant reads as "Device not found" exactly as it would under
 * `executeCommand` inside the caller's request transaction.
 *
 * An ambient context is JOINED rather than nested, for the reasons spelled
 * out in `executeCommandWithSystemPrecheck`. That is plain `executeCommand`
 * behaviour, and the caller then owns the connection it pins for the wait.
 */
export async function executeCommandWithCallerPrecheck(
  deviceId: string,
  type: CommandType | string,
  payload: CommandPayload,
  precheckContext: DbAccessContext,
  options: ExecuteCommandOptions = {},
): Promise<CommandResult> {
  assertBackupWriteDispatchedAfterCommit(type);
  const precheck = await notingBeforeCommand('precheck', () => (getCurrentDbAccessContext()
    ? precheckCommandExecution(deviceId, type, payload, options)
    : withDbAccessContext(
      precheckContext,
      () => precheckCommandExecution(deviceId, type, payload, options),
    )));
  if (!precheck.ok) return { ...precheck.result, provenance: 'no_row' };
  return dispatchPreparedCommand(precheck.device, deviceId, type, payload, options);
}


export type EnqueueWatchdogCommandResult =
  | { status: 'queued'; commandId: string }
  | {
      status: 'failed';
      /**
       * Why, so a caller maps it without matching prose:
       * `not_found` — no such device in the deciding org (or it moved);
       * `trust_denied` — partner trust refused (`trust` is set);
       * `refused` — the device cannot take it now (watchdog not reporting,
       *   parked device, edition gate);
       * `tenant_inactive` — the device's organization or partner is not active;
       * `insert_failed` — the INSERT returned no row (a server fault).
       */
      reason: 'not_found' | 'trust_denied' | 'refused' | 'tenant_inactive' | 'insert_failed';
      error: string;
      trust?: CommandResult['trust'];
    };

/**
 * Queue a watchdog recovery command and return as soon as the row exists
 * (#9234 step 1, the device-page "Restart agent" action).
 *
 * The same path the `trigger_agent_restart` AI tool takes through
 * `executeCommand(..., { targetRole: 'watchdog' })` — the same precheck (device
 * lookup, `expectedOrgId` tenancy gate, parked-device refusal, partner trust,
 * watchdog freshness) and the same row — minus the wait. The watchdog has no
 * socket and claims its commands on a ~30s failover poll, so a request handler
 * that waited would hold the request open across that poll, and a short wait
 * would be worse: `waitForCommandResult` marks a still-pending row failed when
 * it gives up, cancelling a restart the watchdog had not yet seen. An
 * unclaimed row is expired by the stale-command reaper instead.
 *
 * Call it from a request handler: the precheck runs in the caller's RLS
 * context, the INSERT outside it so it commits immediately.
 */
export async function enqueueWatchdogCommand(
  deviceId: string,
  type: WatchdogRecoveryCommandType,
  options: { userId?: string; expectedOrgId?: string } = {},
): Promise<EnqueueWatchdogCommandResult> {
  const execOptions: ExecuteCommandOptions = {
    ...(options.userId !== undefined ? { userId: options.userId } : {}),
    ...(options.expectedOrgId !== undefined ? { expectedOrgId: options.expectedOrgId } : {}),
    targetRole: 'watchdog',
  };
  const precheck = await precheckCommandExecution(deviceId, type, {}, execOptions);
  if (!precheck.ok) {
    const error = precheck.result.error ?? 'Command refused';
    if (precheck.result.trust) {
      return { status: 'failed', reason: 'trust_denied', error, trust: precheck.result.trust };
    }
    if (precheck.result.refusal === 'tenant_inactive') {
      return { status: 'failed', reason: 'tenant_inactive', error };
    }
    // The precheck's not-found string is shared by a genuine miss and the
    // `expectedOrgId` refusal on purpose (#5264); this module owns it.
    return { status: 'failed', reason: error === 'Device not found' ? 'not_found' : 'refused', error };
  }
  const inserted = await runOutsideDbContextSafe(() =>
    insertPreparedCommand(precheck.device, deviceId, type, {}, execOptions),
  );
  if (!inserted) return { status: 'failed', reason: 'insert_failed', error: 'Failed to create command' };
  return { status: 'queued', commandId: inserted.command.id };
}

/**
 * Get pending commands for a device (used by heartbeat endpoint)
 */
export async function getPendingCommands(
  deviceId: string,
  limit: number = 10
): Promise<QueuedCommand[]> {
  const commands = await db
    .select()
    .from(deviceCommands)
    .where(
      and(
        eq(deviceCommands.deviceId, deviceId),
        eq(deviceCommands.status, 'pending')
      )
    )
    .orderBy(deviceCommands.createdAt)
    .limit(limit);

  return commands as QueuedCommand[];
}

/**
 * A claimed command the one-shot delivery never wrote (#12956 W03b, D6):
 * `sent → cancelled`, with a result that says the server cancelled it before
 * any write (`cancelledBy: 'server'`, `notWritten: true`). The claim
 * (`claimPendingCommandForDelivery`) leaves the row `sent`; only that status
 * is moved, in one statement fenced on it.
 *
 * Runs on the caller's AMBIENT context: the caller holds a system transaction
 * under the operation lock and moves the intent in the same transaction.
 * Throws without one, before any statement.
 *
 * `not_sent_state`: the row is no longer `sent` (an agent result already
 * arrived, or another writer settled it). Nothing is written; the caller
 * honours what is there.
 *
 * Only services/wisp/unattendedDelivery.ts calls it
 * (oneShotDelivery.contract.test.ts).
 */
export async function cancelUnwrittenCommand(
  commandId: string,
  opts: { reason?: string } = {},
): Promise<'cancelled' | 'not_sent_state'> {
  assertInTransaction('cancelUnwrittenCommand');
  const reason = opts.reason ?? 'not_written';
  const rows = await db
    .update(deviceCommands)
    .set({
      status: 'cancelled',
      completedAt: sql`clock_timestamp()`,
      result: {
        status: 'cancelled',
        cancelledBy: 'server',
        notWritten: true,
        reason,
        error: cancelledCommandError(reason),
      },
      ...terminalPayloadErasureSet(),
    })
    .where(and(eq(deviceCommands.id, commandId), eq(deviceCommands.status, 'sent')))
    .returning({ id: deviceCommands.id });
  return rows.length > 0 ? 'cancelled' : 'not_sent_state';
}

/**
 * Mark commands as sent (called after returning to agent)
 */
export async function markCommandsSent(commandIds: string[]): Promise<void> {
  if (commandIds.length === 0) return;

  for (const id of commandIds) {
    await db
      .update(deviceCommands)
      .set({
        status: 'sent',
        executedAt: new Date()
      })
      .where(and(
        eq(deviceCommands.id, id),
        eq(deviceCommands.status, 'pending'),
      ));
  }
}

/**
 * Submit command result (called by agent)
 */
export async function submitCommandResult(
  commandId: string,
  result: CommandResult
): Promise<void> {
  await db
    .update(deviceCommands)
    .set({
      status: result.status === 'completed' ? 'completed' : 'failed',
      completedAt: new Date(),
      result,
      ...terminalPayloadErasureSet(),
    })
    .where(and(
      eq(deviceCommands.id, commandId),
      eq(deviceCommands.status, 'sent'),
    ));
}
