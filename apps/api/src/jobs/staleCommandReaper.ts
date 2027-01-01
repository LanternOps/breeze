import { clearBackupWriterPhase } from '../services/backupWriterPhase';
import { RESTORE_POINT_PAYLOAD_KEY, SOFTWARE_INSTALL_SERVER_TIMEOUT_MS } from '@breeze/shared';
import { REMOTE_SESSION_ACTIVE_MAX_AGE_MS } from '../services/remoteSessionStaleness';
import { Job, Queue, Worker } from 'bullmq';
import { and, eq, lt, lte, ne, sql, inArray, isNotNull, isNull, or, type SQL } from 'drizzle-orm';
import * as dbModule from '../db';
import { db, hasDbAccessContext, runAfterDbContextCommit, withDbTransaction, withDbTransactionIfHeld } from '../db';
import { nudgeConnectionHealth } from '../services/connectionHealth/nudge';
import {
  deviceCommands,
  scriptExecutions,
  scripts,
  patchJobs,
  patchJobResults,
  deployments,
  deploymentDevices,
  softwareDeployments,
  deploymentResults,
  remoteSessions,
  restoreJobs,
  backupJobs,
  devices,
  organizations,
  partners,
  STALE_BACKUP_REAP_MARKER,
} from '../db/schema';
import { DEPLOYMENT_NOT_SENT_TO_DEVICE_ERROR } from '../services/deploymentSending';
import { getBullMQConnection } from '../services/redis';
import { featureWorkerName } from '../services/serverFeatureNames';
import {
  getCommandTimeoutMs,
  getCommandUndeliveredTimeoutMs,
  BACKUP_JOB_ABSOLUTE_TIMEOUT_MS,
  BACKUP_STALL_TIMEOUT_MS,
  EXCLUDED_COMMAND_TYPES,
  SCRIPT_GRACE_BUFFER_MS,
} from '../services/commandTimeouts';
import { DEFAULT_OFFLINE_THRESHOLD_MINUTES } from '../services/deviceLiveness';
import { UNINSTALL_REASON_DEVICE_REMOVE } from '../services/deviceUninstallDrain';
import { captureException } from '../services/sentry';
import { releaseFilesystemScanGenerationForCommand } from '../services/filesystemScanGenerationRelease';
import { failSensitiveDataScanWithoutResult } from '../services/sensitiveDataScanClose';
import { failVaultSyncWithoutResult } from '../services/vaultSyncPersistence';
import { finalizeContainmentAction } from '../services/incidentContainmentResults';
import { recordBackupCommandTimeout, recordRestoreTimeout } from '../services/backupMetrics';
import { revokeViewerSession } from '../services/viewerTokenRevocation';
import { runTerminalWrite, terminalIntentSet } from '../services/remoteDesktopTerminalIntent';
import { backupJobIdFromCommandPayload } from '../services/backupCommandLink';
import { SEED_INVENTORY_TIMEOUT_MS } from '../services/backupProgress';
import { backupHelperSupportsQueue } from '../services/backupHelperCapabilities';
import { catchUpExpiryReason } from './backupCatchUp';
import {
  noteDatabaseReadOnly,
  noteReadOnlyProbeUnreadable,
  noteSignalRecordingFailure,
  noteSignalRecordingHealthy,
} from './backupSignalRecording';
import { queueBackupStopCommand, CommandTypes } from '../services/commandQueue';
import { envInt } from '../utils/envInt';
import { lockExpiredMessage } from '../services/deviceLock';

import { resolveBackupBaseLeaseMs } from '../services/backupGcKnobs';
import { terminalPayloadErasureSet } from '../services/sensitiveCommandPayload';
import { deploymentIdOfInstall, lockInstallRowOfCommand, type InstallRowLock } from '../services/softwareInstallRowLock';
import {
  attemptOf, policyWindowRowOf, returnRowToWaiting, rowOfCommandCondition, wasSentOnce,
} from '../services/softwareDeploymentWaiting';
import { CANCELLED_TOO_LATE, sweepPolicyWindowRows } from './policyWindowRowSweep';
import {
  batchIdFromPayload,
  finalizeScriptExecutionTerminal,
} from '../services/scriptExecutionTerminal';
import { attachWorkerObservability } from './workerObservability';
import { applyAutomationActionTerminal } from '../services/automationActionResults';
import { CANCEL_GRACE_MS } from '../services/scriptCancellation';
import { SERVER_TIMEOUT_RESULT_STATUS } from '../services/commandResultAcceptance';
import { createAuditLogAsync } from '../services/auditService';
import { ANONYMOUS_ACTOR_ID } from '../services/auditEvents';
import { recordCancelUnconfirmed } from '../services/scriptCancellationMetrics';
const QUEUE_NAME = 'stale-command-reaper';
const REAP_INTERVAL_MS = 2 * 60 * 1000; // every 2 minutes
// Per-run cap (env-tunable). Was a hardcoded 200 which silently truncated the
// reaper above ~200 stale items per type — see scaling audit 2026-05-17. The
// per-row update logic still runs sequentially inside JS to preserve metrics
// and propagation side-effects; this just lets us cover more rows per cycle.
//
// `STALE_REAPER_MAX_PER_RUN=0` means UNLIMITED (matches the convention
// `alertWorker` + `offlineDetector` adopt in this PR). Passing `.limit(0)`
// to drizzle disables the limit clause is NOT a Postgres semantic —
// `.limit(0)` returns zero rows, which would silently disable the
// reaper. Normalize to `Number.MAX_SAFE_INTEGER` so the consistent
// "cap=0 == unlimited" knob actually behaves that way here.
//
// Exported (and pure) so the mapping is testable without re-importing this
// module: the env read stays at module scope, only the derivation moves.
export function resolveMaxReapPerRun(raw: number): number {
  if (raw > 0) return raw;
  if (raw === 0) return Number.MAX_SAFE_INTEGER;
  return 5000; // negative falls back to the default rather than disabling the reaper
}

const MAX_REAP_PER_RUN = resolveMaxReapPerRun(envInt('STALE_REAPER_MAX_PER_RUN', 5000));
const SHORTEST_TIMEOUT_MS = 5 * 60 * 1000; // conservative SQL pre-filter

// Backup-related command types — used to guard backup-specific Prometheus metrics
const BACKUP_COMMAND_TYPES = new Set([
  'backup_run', 'backup_stop', 'backup_restore', 'backup_verify',
  'backup_test_restore', 'backup_cleanup', 'vm_restore_from_backup',
  'vm_instant_boot', 'bmr_recover', 'bare_metal_rebuild', 'mssql_backup', 'mssql_restore',
  'hyperv_backup', 'hyperv_restore',
]);

// Deployment/patch stale thresholds
const DEPLOYMENT_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours

// Software deployment (`deployment_results`) stale thresholds — §1.5 of the
// 2026-07-28 software-deployment-visibility plan. Exported for tests.
//
// Tier 1 (delivered but silent): 75 min sits above the agent's worst-case
// budget: download 15 + installer 30 (software_install.go) + two install
// scripts 2×10 (#6958; agent-side enforcement lands with the agent PR) +
// detection settle window 1 = 66 min, plus margin. The server only declares a
// timeout after the agent's ceilings have provably lapsed.
// Lives in @breeze/shared (#3578) so the web deployment view's "no update from
// the agent" hint quotes the same number this reaper enforces.
export const SOFTWARE_INSTALL_TIMEOUT_MS = SOFTWARE_INSTALL_SERVER_TIMEOUT_MS;
// #5128: the old Tier 2 constant (a flat 7-day expiry for an install queued
// against an offline device) is gone. `device_commands.deliver_by` is the one
// delivery deadline now, and `reapStaleSoftwareInstallCommands` is its only owner.
const REMOTE_SESSION_PENDING_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const REMOTE_SESSION_ACTIVE_TIMEOUT_MS = REMOTE_SESSION_ACTIVE_MAX_AGE_MS; // 24 hours (zombie safety net)

// Backup job orphan/stall reconciliation thresholds.
const BACKUP_OFFLINE_GRACE_MS = 10 * 60 * 1000;      // device offline mid-job (covers reboot)
const BACKUP_ABSOLUTE_TIMEOUT_MS = BACKUP_JOB_ABSOLUTE_TIMEOUT_MS; // legacy agents: no progress signal exists
const BACKUP_PENDING_TIMEOUT_MS = 60 * 60 * 1000;    // dispatch enqueued but never flipped/failed

// #2798 no-transfer rule: the agent is alive (keepalive fresh) but neither
// bytes nor files have advanced — nor, since #11014, the verified counters a
// resume or dedupe check pass reports (applyBackupProgress folds all of them
// into last_progress_at). Helpers before v0.118.0 report counters only
// when a whole FILE completes, so a single large file legitimately shows zero
// advance for its entire upload. The window is therefore sized from the bytes
// still to go, not a flat timer: the file in flight is at most
// `total - transferred`, and at the floor rate below it would have finished
// inside the window. The 2h floor also covers the pre-upload phases (VSS,
// scan, manifest), which report 0/0 counters throughout.
//
// #7097 (v0.118.0) added in-file byte progress, but this window can NOT yet
// shrink to a flat value for those helpers (#7105): the in-file counter is a
// per-file HIGH-WATER mark kept across the file's retry
// (agent/internal/backup/inflight_progress.go `track`), so a large file that
// fails part-way and is retried reports no advance until the retry re-reads
// past the old offset. A flat 2h window would reap that healthy retry on any
// link where the catch-up takes longer. Shortening needs the agent to make a
// retry's progress observable first.
export const BACKUP_NO_TRANSFER_MIN_WINDOW_MS = 2 * 60 * 60 * 1000;
export const BACKUP_NO_TRANSFER_MAX_WINDOW_MS = 24 * 60 * 60 * 1000;
export const BACKUP_NO_TRANSFER_FLOOR_RATE_BYTES_PER_SEC = 512 * 1024; // ~4 Mbit/s

/**
 * How long a live backup may go without any byte/file/verified advance before
 * the reaper treats it as wedged. See BACKUP_NO_TRANSFER_MIN_WINDOW_MS.
 */
export function backupNoTransferWindowMs(
  totalSize: number | null | undefined,
  transferredSize: number | null | undefined,
): number {
  const remaining = Math.max(0, (totalSize ?? 0) - (transferredSize ?? 0));
  const scaled = (remaining / BACKUP_NO_TRANSFER_FLOOR_RATE_BYTES_PER_SEC) * 1000;
  return Math.min(BACKUP_NO_TRANSFER_MAX_WINDOW_MS, Math.max(BACKUP_NO_TRANSFER_MIN_WINDOW_MS, scaled));
}

function formatWindow(ms: number): string {
  const totalMinutes = Math.round(ms / 60_000);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}
// D18 W01 (#5429/§3.2 F8): a restore_jobs row created pending BEFORE its
// command_id exists — see reapCommandlessPendingRestores's docstring.
const RESTORE_COMMANDLESS_PENDING_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour

// Reads the threshold from services/deviceLiveness, its single owner (D7).
// This file used to carry its own `= 5` copy, mirroring what was then a
// private const in jobs/offlineDetector.ts. Same condition shape: a device
// counts as offline once it's flipped to 'offline', OR it's still marked
// online/updating but hasn't heartbeat-ed in this long — i.e. disconnected
// but the async offline-detection sweep hasn't caught up yet.

function isDeviceOfflineForReap(status: string | null | undefined, lastSeenAt: Date | null | undefined): boolean {
  if (status === 'offline') return true;
  if (status !== 'online' && status !== 'updating') return false;
  if (!lastSeenAt) return false;
  const thresholdTime = Date.now() - DEFAULT_OFFLINE_THRESHOLD_MINUTES * 60 * 1000;
  return lastSeenAt.getTime() < thresholdTime;
}

type ReaperJobData = { type: 'reap-stale-commands'; queuedAt: string };

const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') {
    throw new Error('[StaleCommandReaper] withSystemDbAccessContext not available — reaper cannot run without system DB access');
  }
  return withSystem(fn);
};

let reaperQueue: Queue<ReaperJobData> | null = null;
let reaperWorker: Worker<ReaperJobData> | null = null;

function getQueue(): Queue<ReaperJobData> {
  if (!reaperQueue) {
    reaperQueue = new Queue<ReaperJobData>(QUEUE_NAME, {
      connection: getBullMQConnection(),
    });
  }
  return reaperQueue;
}

/**
 * How a command ended without an answer, for the record that owns it. A field,
 * so that nobody has to read it out of the message.
 * - `refused`: Breeze refused to hand it over, and would refuse again.
 * - `deferred`: it could not be prepared for a passing reason, and was never handed over.
 * - `never_handed_over`: nobody took it in time. It can have been sent once and given back (`result.sentOnce`).
 * - `no_answer`: it was handed over.
 */
export type CommandEndKind = 'refused' | 'deferred' | 'never_handed_over' | 'no_answer';

/**
 * Terminalise the higher-level records that own a device command the reaper
 * just failed.
 *
 * #5128 — `kind` distinguishes the two clocks. `'expired'` means the delivery
 * deadline passed and the agent never claimed the row; `'timeout'` means it was
 * delivered and never answered. Since the per-feature reapers no longer expire
 * undelivered work themselves (§C), this is the ONLY path by which a
 * `script_executions` or `deployment_results` row learns that its command
 * expired undelivered — a miss here leaves that row waiting forever.
 */
export async function propagateTimedOutDeviceCommand(params: {
  commandId: string;
  payload: Record<string, unknown> | null;
  errorMsg: string;
  completedAt: Date;
  kind?: 'expired' | 'timeout';
  /** Required, so that no caller forgets it. */
  endKind: CommandEndKind;
  /**
   * The device never claimed the command. Not the same as `kind`: a row with no
   * `deliver_by` that was never claimed ages out on the execution clock and is
   * reported as a `timeout`. Omitted: true for `expired` only.
   */
  neverDelivered?: boolean;
  /** Needed to fail an owning `backup_jobs` row (#7105); omitted = skipped. */
  commandType?: string;
  deviceId?: string | null;
}): Promise<void> {
  const { commandId, payload, errorMsg, completedAt } = params;

  // Script executions: the command reaper is now the single owner of the
  // delivery clock, so an execution whose command expired undelivered is
  // failed here rather than by reapStaleScriptExecutions' own timer.
  const executionId =
    payload && typeof payload.executionId === 'string' && payload.executionId.trim().length > 0
      ? payload.executionId
      : null;
  if (executionId) {
    // Through the shared terminaliser so the owning `script_execution_batches`
    // counters advance. Terminalising here without them left the batch
    // non-terminal forever — `reapStaleScriptExecutions` (the only other place
    // that maintained them) never revisits an already-terminal execution.
    await finalizeScriptExecutionTerminal({
      executionId,
      batchId: batchIdFromPayload(payload),
      outcome: 'failed',
      errorMessage: errorMsg,
      completedAt,
      // The delivery clock: the script never reached the device, so a fix
      // attempt riding on it is inconclusive rather than a failed fix.
      neverDelivered: params.kind === 'expired',
    });
  }

  // #5128 W3 — patch installs. A queued install whose delivery deadline passed
  // (or whose execution clock ran out) has to release the device from the patch
  // job's counters through the shared finalizer, or the job never terminalises
  // and its `queued` rows sit there forever: reapStalePatchJobResults only
  // selects `pending`/`running`, deliberately, because the DELIVERY clock owns
  // a queued row and this is where that clock reports.
  // Cheap local discriminator so the dynamic import below only happens for a
  // command that actually belongs to a patch job (the finalizer re-checks).
  const carriesPatchJobId =
    typeof payload?.patchJobId === 'string' && payload.patchJobId.trim().length > 0;
  if (carriesPatchJobId) {
    try {
      // Dynamic, like the drExecution reconcile below: `patchJobFinalizer`
      // registers its claim-time hold with `commandClaimEligibility`, which this
      // module already reaches through `commandQueue`. A static edge would close
      // that into an import cycle.
      const { finalizePatchDeviceForCommand } = await import('../services/patchJobFinalizer');
      // Deliberately no savepoint: a failed statement here must take the command's
      // status flip back with it, so the command is never final without its rows.
      await finalizePatchDeviceForCommand({
        commandId,
        payload,
        terminal: { kind: params.kind ?? 'timeout', message: errorMsg },
        completedAt,
      });
    } catch (err) {
      console.error(`[StaleCommandReaper] Failed to finalize patch device for command ${commandId}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }

  // Software deployment results, keyed on the owning command row. An install that
  // nobody took goes back to waiting for its next window, in a `policy_window`
  // deployment. The callers hold the row already, so this lock waits for nobody.
  const owned = { id: commandId, type: params.commandType ?? CommandTypes.SOFTWARE_INSTALL, payload };
  const windowRow = (params.endKind === 'deferred' || params.endKind === 'never_handed_over') && deploymentIdOfInstall(owned) !== null
    ? policyWindowRowOf(await lockInstallRowOfCommand(db, commandId))
    : null;
  if (windowRow && windowRow.retryCount === attemptOf(payload)) {
    // Not `completedAt`: a caller can have waited for the row since.
    await returnRowToWaiting(db, { row: windowRow, commandId, now: new Date() });
  } else {
    await db
      .update(deploymentResults)
      .set({ status: 'failed', errorMessage: errorMsg, completedAt })
      .where(rowOfCommandCondition(owned));
  }

  await db
    .update(restoreJobs)
    .set({
      status: 'failed',
      completedAt,
      updatedAt: completedAt,
      targetConfig: sql`coalesce(${restoreJobs.targetConfig}, '{}'::jsonb) || jsonb_build_object(
        'error', ${errorMsg}::text,
        'result', jsonb_build_object(
          'status', 'failed',
          'error', ${errorMsg}::text,
          'timedOutBy', 'server'
        )
      )`,
    })
    .where(
      and(
        eq(restoreJobs.commandId, commandId),
        inArray(restoreJobs.status, ['pending', 'running']),
      ),
    );

  // #7105 — a backup command that owns a backup_jobs row. Before this only
  // the device_commands row was failed and the job sat `running` until the
  // backup reaper's 24 h absolute cap.
  if (params.commandType && BACKUP_JOB_OWNING_COMMAND_TYPES.has(params.commandType) && params.deviceId) {
    const backupJobId = backupJobIdFromCommandPayload(payload);
    if (backupJobId) {
      // Contained like the patch finalizer above: a failure here must not
      // skip the DR reconcile below. The backup reaper's own rules remain
      // the backstop for the job row.
      try {
        await failBackupJobForTimedOutCommand(backupJobId, params.deviceId, errorMsg);
      } catch (err) {
        console.error(`[StaleCommandReaper] Failed to fail backup job ${backupJobId} for timed-out command ${commandId}:`, err);
        captureException(err instanceof Error ? err : new Error(String(err)));
      }
    } else if (payload && ('jobId' in payload || 'backupJobId' in payload)) {
      console.warn(
        `[StaleCommandReaper] Timed-out ${params.commandType} command ${commandId} names no valid backup job id; ` +
        'its job is left to the backup reaper',
      );
    }
  }

  // #9105 — a filesystem_analysis command the reaper times out never reaches
  // handleFilesystemAnalysisCommandResult, so release the volume's scan
  // generation here (conditionally on this command still owning it) or older
  // good results keep being dropped as superseded. Contained like the blocks
  // above: a failure must not skip the DR reconcile.
  if (params.commandType === 'filesystem_analysis' && params.deviceId) {
    try {
      await releaseFilesystemScanGenerationForCommand(
        { id: commandId, deviceId: params.deviceId, payload },
        params.kind ?? 'timeout',
      );
    } catch (err) {
      console.error(`[StaleCommandReaper] Failed to release filesystem scan generation for timed-out command ${commandId}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }

  // #5137 — a sensitive_data_scan that expired undelivered or never answered
  // leaves its scan row `running` otherwise, holding a scan slot. Contained
  // like the blocks above, in a savepoint for the manual mark-timed-out route's
  // request transaction.
  if (params.commandType === CommandTypes.SENSITIVE_DATA_SCAN) {
    try {
      await withDbTransactionIfHeld(() =>
        failSensitiveDataScanWithoutResult(db, { payload, error: errorMsg, completedAt }));
    } catch (err) {
      console.error(`[StaleCommandReaper] Failed to close the sensitive-data scan for timed-out command ${commandId}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }

  // #11905 — a vault_sync that never answers leaves its vault `pending`
  // forever otherwise: the Sync route marks it pending before queueing, and
  // only an agent result moved it on. This covers both clocks and a delivery
  // refusal (expired by the refresher, failed here on the delivery clock).
  // Contained like the blocks above, in a savepoint for the manual
  // mark-timed-out route's request transaction (see the containment block).
  if (params.commandType === CommandTypes.VAULT_SYNC) {
    try {
      await withDbTransactionIfHeld(() =>
        failVaultSyncWithoutResult({ commandId, payload, reason: errorMsg, completedAt }));
    } catch (err) {
      console.error(`[StaleCommandReaper] Failed to record the vault sync outcome for timed-out command ${commandId}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }

  // #14640 W1: a policy uninstall that expired undelivered or timed out
  // leaves its compliance row `pending` forever otherwise (the compliance pass
  // reads `pending` as in progress and never queues the title again). Only a
  // command carrying a policyId is the policy's. Contained like the blocks
  // above, inside withDbTransactionIfHeld for the manual mark-timed-out
  // route's request transaction. A late real result still overwrites the
  // settled row.
  if (
    params.commandType === CommandTypes.SOFTWARE_UNINSTALL
    && typeof payload?.policyId === 'string' && payload.policyId.length > 0
  ) {
    try {
      const { settleSoftwareUninstallWithoutResult } = await import('../routes/agents/helpers');
      const expired = params.kind === 'expired';
      await withDbTransactionIfHeld(() => settleSoftwareUninstallWithoutResult(db, {
        commandId,
        payload,
        status: expired ? 'expired' : 'timeout',
        message: expired
          ? 'Expired before the device checked in'
          : 'Timed out waiting for the device to report the uninstall result',
      }));
    } catch (err) {
      console.error(`[StaleCommandReaper] Failed to settle the compliance row for timed-out uninstall ${commandId}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }

  // #8959 W3b: a removal-run uninstall that expired undelivered or timed out
  // settles its run target from the run's commands (this row now reads as
  // expired or failed) and recounts the run. Contained like the blocks above,
  // in a savepoint for the manual mark-timed-out route's request transaction.
  // A late real result re-derives the target again.
  if (
    params.commandType === CommandTypes.SOFTWARE_UNINSTALL
    && typeof payload?.removalRunId === 'string' && payload.removalRunId.length > 0
    && params.deviceId
  ) {
    const deviceId = params.deviceId;
    try {
      const { removalRunIdFromPayload, settleRemovalTarget } = await import('../services/softwareRemoval/outcomes');
      const runId = removalRunIdFromPayload(payload);
      if (runId) await withDbTransactionIfHeld(() => settleRemovalTarget(db, { runId, deviceId }));
    } catch (err) {
      console.error(`[StaleCommandReaper] Failed to settle the removal target for timed-out uninstall ${commandId}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }

  // #15470: a CIS fix that expired undelivered or never answered leaves its
  // remediation action `in_progress` forever otherwise. Contained like the
  // blocks above, inside withDbTransactionIfHeld for the manual
  // mark-timed-out route's request transaction. A late real result still
  // overwrites the closed action.
  if (params.commandType === CommandTypes.APPLY_CIS_REMEDIATION) {
    try {
      const { settleCisRemediationWithoutResult } = await import('../services/cisRemediationSettle');
      const neverDelivered = params.neverDelivered ?? params.kind === 'expired';
      await withDbTransactionIfHeld(() => settleCisRemediationWithoutResult(db, {
        commandId,
        actionId: params.payload?.actionId,
        end: neverDelivered ? 'not_delivered' : 'no_answer',
        completedAt,
      }));
    } catch (err) {
      console.error(`[StaleCommandReaper] Failed to close the CIS remediation for timed-out command ${commandId}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }

  // #9662 — an execute_containment command the server stopped waiting for
  // leaves its incident action `in_progress` forever otherwise; nothing else
  // ever revisits it. Recorded as a server timeout, which a late real agent
  // result may still repair. Contained like the blocks above: a failure must
  // not skip the DR reconcile — and, because the manual mark-timed-out route
  // calls this inside its request transaction, it runs in a real savepoint so
  // a caught SQL fault does not leave that transaction aborted.
  // Delivery failure cannot prove absence. Legacy AI actions without an episode
  // still require the generic finalizer to stop waiting for a terminal transport row.
  if (params.commandType === CommandTypes.EXECUTE_CONTAINMENT || params.commandType === CommandTypes.RELEASE_CONTAINMENT) {
    const finalize = async () => {
      const episode = (payload?.actionType === 'network_isolation' || params.commandType === CommandTypes.RELEASE_CONTAINMENT)
        ? await (await import('../services/networkIsolation/episodeStore')).findEpisodeByCommand(db, commandId) : null;
      if (episode) {
        const { journalIsolationEvent } = await import('../services/networkIsolation/reconcile');
        await journalIsolationEvent(db, episode, 'isolate_command_timed_out', completedAt);
        console.warn('[isolation] command timed out; heartbeat intent retained', { commandId, deviceId: episode.deviceId, isolationId: episode.id });
      } else if (params.commandType === CommandTypes.EXECUTE_CONTAINMENT) {
        await finalizeContainmentAction({ commandId, payload, outcome: { kind: 'timeout', error: errorMsg }, completedAt });
      }
    };
    try {
      await (hasDbAccessContext() ? withDbTransaction(finalize) : finalize());
    } catch (err) {
      console.error(`[StaleCommandReaper] Failed to finalize the containment action for timed-out command ${commandId}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }

  const drExecutionId =
    payload && typeof payload.drExecutionId === 'string' && payload.drExecutionId.trim().length > 0
      ? payload.drExecutionId
      : null;

  if (!drExecutionId) {
    return;
  }

  const { enqueueDrExecutionReconcile } = await import('./drExecutionWorker');
  await enqueueDrExecutionReconcile(drExecutionId, 0);
}

/**
 * Cancel propagation moved to `services/commandCancelPropagation.ts` (#5128
 * review round 2): claim-time eligibility has to call it from inside the
 * heartbeat claim transaction, and this module imports `services/commandQueue`,
 * which reaches `commandClaimEligibility` — importing the reaper from there
 * would close an import cycle. Re-exported so the existing route importers are
 * unchanged.
 */
export {
  propagateCancelledDeviceCommand,
  propagateCancelledDeviceCommands,
  type DeviceCommandCancelSubject,
} from '../services/commandCancelPropagation';

/**
 * The queue wait `software_install` carried before #5128 gave it a real
 * `deliver_by` deadline. Applies ONLY to legacy rows (`deliver_by IS NULL`),
 * where the execution timeout is also the queue wait; rows created before
 * deliver_by existed (2026-10-13 migration). Remove once no pending
 * software_install row predates it.
 */
const LEGACY_SOFTWARE_INSTALL_QUEUE_MS = 7 * 24 * 60 * 60 * 1000;

// ── Reap functions ────────────────────────────────────────────────

/** Every type but `software_install`, which has a domain and so a transaction of its own. */
export async function reapStaleDeviceCommands(): Promise<number> {
  return reapStaleCommands('others');
}

/**
 * Installs. A path that takes an install's deployment result row and then its
 * command must never meet this one waiting, so it waits for neither: what is
 * busy is left for the next run.
 */
export async function reapStaleSoftwareInstallCommands(): Promise<number> {
  return reapStaleCommands('installs');
}

/** Thrown to undo a savepoint, never seen outside {@link lockInstallForReap}. */
const INSTALL_LEFT = new Error('install left for the next run');

/**
 * Row, then command, without waiting. Null: one of them is held by another
 * transaction, or the command is no longer as it was read. The savepoint is then
 * undone, which gives the row back: the run goes on and can wait for an
 * automation run, and must not hold the row of an install it leaves.
 */
async function lockInstallForReap(commandId: string, asObserved: SQL | undefined): Promise<InstallRowLock | null> {
  try {
    return await withDbTransaction(async () => {
      const lock = await lockInstallRowOfCommand(db, commandId, { skipLocked: true });
      if (lock.kind === 'busy') throw INSTALL_LEFT;
      const locked = await db
        .select({ id: deviceCommands.id })
        .from(deviceCommands)
        .where(asObserved)
        .for('update', { skipLocked: true });
      if (locked.length === 0) throw INSTALL_LEFT;
      return lock;
    });
  } catch (err) {
    if (err === INSTALL_LEFT) return null;
    throw err;
  }
}

/** The kind of the end of a command that is closed in this state. A refusal is permanent, so it counts before an earlier deferral. */
export function endKindOf(command: { status: string; result: unknown }): CommandEndKind {
  if (command.status !== 'pending') return 'no_answer';
  const notes = command.result as Record<string, unknown> | null | undefined;
  if (typeof notes?.deliveryRefusal === 'string') return 'refused';
  return typeof notes?.deliveryDeferred === 'string' ? 'deferred' : 'never_handed_over';
}

async function reapStaleCommands(which: 'installs' | 'others'): Promise<number> {
  const now = Date.now();
  const conservativeCutoff = new Date(now - SHORTEST_TIMEOUT_MS);
  const excludedTypes = [...EXCLUDED_COMMAND_TYPES];

  const nowDate = new Date(now);

  // Build WHERE conditions, guarding against empty exclusion set.
  //
  // #5128 — TWO CLOCKS. A `pending` row carrying a `deliver_by` is on the
  // DELIVERY clock: it is due only when its own deadline has passed, however
  // long its execution timeout happens to be. Legacy `pending` rows
  // (deliver_by NULL) and every `sent` row stay on the EXECUTION clock and keep
  // the conservative `created_at` age cutoff, which is what stops a 7-day row
  // from being re-scanned every two minutes. The OR arm is what gets genuinely
  // due rows selected BEFORE the per-run cap is applied.
  const whereConditions = [
    inArray(deviceCommands.status, ['pending', 'sent']),
    or(
      and(
        eq(deviceCommands.status, 'pending'),
        isNotNull(deviceCommands.deliverBy),
        lt(deviceCommands.deliverBy, nowDate),
      ),
      and(isNull(deviceCommands.deliverBy), lt(deviceCommands.createdAt, conservativeCutoff)),
      and(eq(deviceCommands.status, 'sent'), lt(deviceCommands.createdAt, conservativeCutoff)),
    ),
  ];
  if (excludedTypes.length > 0) {
    whereConditions.push(
      sql`${deviceCommands.type} NOT IN (${sql.join(
        excludedTypes.map((t) => sql`${t}`),
        sql`, `,
      )})`,
    );
  }

  // #2774 — a drain-window self_uninstall must outlive the 30-minute command
  // timeout: the whole point of the `offboarding` state is waiting (up to
  // OFFBOARDING_DRAIN_WINDOW_HOURS) for offline devices to come collect it.
  // Scoped to tenants CURRENTLY offboarding, deliberately NOT a blanket
  // self_uninstall exemption: abuse-queued uninstalls (partner `suspended`)
  // must keep expiring, or an abuse suspension reversed days later would
  // deliver stale uninstalls to a reinstated fleet. The offboarding drain
  // reaper cancels these rows itself (with a never-drained report) when the
  // window closes, so they cannot linger past the drain either.
  //
  // #3986 Task 10 — a SECOND, independent arm for the device-remove drain
  // (deviceUninstallDrain.ts). Three features queue a self_uninstall row:
  // device remove (this arm), tenant offboarding (the arm above), and abuse
  // suspension (routes/admin/abuse.ts, no status filter — it queues
  // self_uninstall onto already-decommissioned devices too). The exemption
  // below therefore keys on the explicit `device_remove` reason PLUS an
  // unexpired deadline, never on devices.status alone: a status-only or
  // bare-self_uninstall predicate would sweep up the abuse rows, hold them
  // for the drain window, and on un-suspension deliver a fleet-wide
  // uninstall to a reinstated customer. This arm deliberately does NOT
  // reuse the EXISTS/JOIN above — that join is INNER on partners, so an org
  // with partner_id IS NULL silently drops out of the EXISTS (a known gap
  // in the offboarding arm) — this arm needs no join at all, so it can't
  // inherit that bug. When the deadline passes the row reaps normally, the
  // device stops satisfying the drain predicate, and agentAuth's 30-minute
  // window reverts to a hard 403 on its own; no new sweeper needed.
  //
  // NULL-SAFETY (`COALESCE(..., FALSE)`) IS LOAD-BEARING, NOT DEFENSIVE POLISH.
  // Both halves of the device-remove arm are NULL for exactly the rows this
  // exemption must never cover: `NULL @> ARRAY['device_remove']` is NULL (not
  // false), and `NULL > now()` is NULL. `TRUE AND NULL AND NULL` is NULL, so
  // the whole disjunction goes NULL and `NOT NULL` is NULL — and a NULL WHERE
  // term does not match, which drops the row from the reaper's candidate set
  // ENTIRELY. Unguarded, that inverts the arm's meaning for every
  // reason-less self_uninstall: abuse.ts's fleet-wide suspension rows and
  // every row predating the provenance column would become permanently
  // un-reapable, sit `pending` forever, and deliver on the first heartbeat
  // after an un-suspension — precisely the incident this arm's own comment
  // says it prevents. Caught by deviceUninstallDrain.integration.test.ts's
  // incident guard; a compiled-SQL unit assertion cannot see it, because the
  // clause SHAPE is correct and only Postgres's three-valued evaluation of it
  // is not.
  // DELIBERATE PREDICATE DRIFT, recorded so nobody "fixes" it into a bug:
  // this arm omits the `devices.status = 'decommissioned'` conjunct that
  // `isDeviceUninstallDraining` (services/deviceUninstallDrain.ts) requires,
  // so it is strictly LOOSER than the auth-side predicate. That is safe, and
  // the safe direction is the only one available here:
  //
  //   - Looser here means a row can be EXEMPT from reaping while the device
  //     is not (yet, or any longer) `decommissioned`. Exemption only leaves a
  //     `pending` row alive; it never grants authentication or delivery. The
  //     narrower auth predicate still 403s such a device, and the row's own
  //     deadline still expires it, so the exemption self-closes with no
  //     sweeper.
  //   - Tighter here would be the dangerous direction: the reaper would time
  //     out a self_uninstall that `agentAuth` is still holding a live drain
  //     window open for, and the removed machine would authenticate for the
  //     rest of the window with nothing left to collect — the uninstall
  //     silently never delivered.
  //
  // The set where they differ is empty in practice anyway: only
  // `queueDeviceUninstall` writes the `device_remove` reason, and it runs
  // inside the caller's decommission transaction, so a row carrying that
  // reason and a future deadline belongs to a `decommissioned` device. A
  // restore strips BOTH the reason and the deadline in one UPDATE (see
  // `releaseDeviceRemoveReason`), which drops the row out of this arm at the
  // same instant it drops out of the auth predicate. Joining `devices` here
  // purely to re-derive that would add a per-row join to the hot reaper scan
  // for no reachable behaviour change.
  whereConditions.push(
    sql`NOT COALESCE((
      (
        ${deviceCommands.type} = 'self_uninstall'
        AND EXISTS (
          SELECT 1
          FROM ${devices}
          JOIN ${organizations} ON ${organizations.id} = ${devices.orgId}
          JOIN ${partners} ON ${partners.id} = ${organizations.partnerId}
          WHERE ${devices.id} = ${deviceCommands.deviceId}
            AND (${organizations.status} = 'offboarding' OR ${partners.status} = 'offboarding')
        )
      )
      OR (
        ${deviceCommands.type} = 'self_uninstall'
        AND ${deviceCommands.uninstallReasons} @> ARRAY[${UNINSTALL_REASON_DEVICE_REMOVE}]::text[]
        AND ${deviceCommands.deviceRemoveExpiresAt} > now()
      )
    ), FALSE)`,
    which === 'installs'
      ? eq(deviceCommands.type, CommandTypes.SOFTWARE_INSTALL)
      : ne(deviceCommands.type, CommandTypes.SOFTWARE_INSTALL),
  );

  const staleCommands = await db
    .select({
      id: deviceCommands.id,
      type: deviceCommands.type,
      status: deviceCommands.status,
      payload: deviceCommands.payload,
      deviceId: deviceCommands.deviceId,
      createdAt: deviceCommands.createdAt,
      executedAt: deviceCommands.executedAt,
      deliverBy: deviceCommands.deliverBy,
      result: deviceCommands.result,
      // As text, for the guard below: what JavaScript makes of a jsonb is not always equal to it.
      pendingResultText: sql<string | null>`CASE WHEN ${deviceCommands.status} = 'pending' THEN ${deviceCommands.result}::text END`,
    })
    .from(deviceCommands)
    .where(and(...whereConditions))
    .orderBy(deviceCommands.createdAt)
    .limit(MAX_REAP_PER_RUN);

  let reaped = 0;
  for (const cmd of staleCommands) {
    const timeoutMs = getCommandTimeoutMs(
      cmd.type,
      cmd.payload as Record<string, unknown> | null,
    );

    // #5128 — pick the clock this row is on. The DELIVERY clock (deadline
    // passed, the agent never claimed it) is deliberately distinguished from
    // the EXECUTION clock (delivered, the agent never answered): only the
    // second is evidence about the agent. That distinction is carried in
    // `result.reason`/`result.clock`, NOT in `result.status` — see the comment
    // on `result` below. The reason is `not_delivered_before_deadline` rather
    // than "never reconnected", because a protocol-capability exclusion can
    // leave a row undelivered on a device that is connected.
    let due: boolean;
    let kind: 'expired' | 'timeout';
    let errorMsg: string;
    // A row whose delivery was REFUSED (commandDispatch
    // `expireRefusedClaimedCommandDelivery`) sits `pending` with a deadline of
    // the refusal instant and the reason in `result.deliveryRefusal`. It is on
    // the delivery clock like any other expired row, but the device may well
    // be connected, so report the refusal rather than a reconnect deadline.
    const pendingResult = cmd.result as Record<string, unknown> | null | undefined;
    const deliveryRefusal =
      cmd.status === 'pending' && typeof pendingResult?.deliveryRefusal === 'string'
        ? pendingResult.deliveryRefusal
        : null;
    // A row a delivery refresher DEFERRED (released with
    // `result.deliveryDeferred`) was offered to a connected device but could
    // not be prepared yet; if it ages out, that is why it was never delivered.
    const deliveryDeferred =
      cmd.status === 'pending' && typeof pendingResult?.deliveryDeferred === 'string'
        ? pendingResult.deliveryDeferred
        : null;
    if (cmd.status === 'pending' && cmd.deliverBy) {
      due = cmd.deliverBy.getTime() <= now;
      kind = 'expired';
      errorMsg = deliveryRefusal
        ? `Command was not delivered: ${deliveryRefusal}`
        : deliveryDeferred
          ? `Command was not delivered: ${deliveryDeferred}`
          : cmd.type === 'lock'
            // #14375: the command history says a lock expired, unsent.
            ? lockExpiredMessage(cmd.deliverBy)
            : `Device did not reconnect before ${cmd.deliverBy.toISOString()}; command was never delivered`;
    } else if (cmd.status === 'sent' && cmd.executedAt) {
      due = now - cmd.executedAt.getTime() >= timeoutMs;
      kind = 'timeout';
      errorMsg = `Server-side timeout: no response from agent after ${Math.round(timeoutMs / 60000)} minutes`;
    } else {
      // LEGACY rows only (`deliver_by IS NULL`). #5128 folded
      // `software_install` into the 2-hour LONG_TIMEOUT_TYPES tier because its
      // queue wait is now expressed as a `deliver_by` deadline — but rows
      // written before the 2026-10-13 migration have no deadline and land
      // here, where the execution timeout doubles as the queue wait. Applying
      // 2 h to them would reap a week's worth of legitimately-waiting installs
      // on the first pass after deploy, so their retired 7-day rule is kept
      // for exactly this branch.
      // backup_verify / backup_test_restore scale their EXECUTION budget with
      // the snapshot (up to 12 h) but not their wait to be delivered, so this
      // branch reads the undelivered limit, which is the 2 h base for them
      // and the execution timeout for everything else.
      const legacyTimeoutMs =
        cmd.type === 'software_install'
          ? LEGACY_SOFTWARE_INSTALL_QUEUE_MS
          : getCommandUndeliveredTimeoutMs(cmd.type, cmd.payload as Record<string, unknown> | null);
      due = now - cmd.createdAt.getTime() >= legacyTimeoutMs;
      kind = 'timeout';
      errorMsg = deliveryDeferred
        ? `Command was not delivered: ${deliveryDeferred}`
        : `Command expired: agent never received the command (${Math.round(legacyTimeoutMs / 60000)} min timeout)`;
    }

    if (!due) continue;

    const completedAt = new Date();
    // `status` STAYS 'timeout' on both clocks. It is not a description, it is
    // the marker `commandAcceptsAgentResultCondition` keys on to let a LATE
    // agent result overwrite a server-side timeout
    // (services/commandResultAcceptance.ts — "a new one MUST keep writing
    // result.status = 'timeout'"). A row can genuinely be both: the frame
    // reached the agent, the send was reported failed, the row was released
    // back to `pending`, and it then aged out on the delivery clock. Writing
    // 'expired' there would drop the real result into the orphan path.
    // The clock distinction lives in `reason`/`clock` instead.
    const result =
      kind === 'expired'
        ? {
            status: SERVER_TIMEOUT_RESULT_STATUS,
            reason: deliveryRefusal
              ? 'delivery_refused'
              : deliveryDeferred ? 'delivery_deferred' : 'not_delivered_before_deadline',
            clock: 'delivery',
            error: errorMsg,
            timedOutBy: 'server',
          }
        : {
            status: SERVER_TIMEOUT_RESULT_STATUS,
            ...(deliveryDeferred ? { reason: 'delivery_deferred' } : {}),
            error: errorMsg,
            timedOutBy: 'server',
          };

    // #5128 — CAS on the OBSERVED state, not `status IN ('pending','sent')`.
    // A row observed `pending` here but claimed between the SELECT and this
    // UPDATE would otherwise be failed the instant it was delivered. Mirrors
    // the `(id, status='sent', executed_at=<claim ts>)` fence
    // `releaseClaimedCommandDelivery` already uses.
    const observedGuard =
      cmd.status === 'sent'
        ? and(
            eq(deviceCommands.id, cmd.id),
            eq(deviceCommands.status, 'sent'),
            cmd.type === CommandTypes.BACKUP_RESTORE
              ? sql`${deviceCommands.payload}->'restoreProgress' IS NOT DISTINCT FROM
                  ${JSON.stringify((cmd.payload as Record<string, unknown> | null)?.restoreProgress) ?? null}::jsonb`
              : undefined,
            cmd.executedAt
              ? eq(deviceCommands.executedAt, cmd.executedAt)
              : isNull(deviceCommands.executedAt),
          )
        : and(
            eq(deviceCommands.id, cmd.id),
            eq(deviceCommands.status, 'pending'),
            // Claimed and given back since the read, it is pending again, but with a
            // note that says why. The next run reads the note.
            sql`${deviceCommands.result} IS NOT DISTINCT FROM ${cmd.pendingResultText ?? null}::jsonb`,
          );

    const installRow = which === 'installs' ? await lockInstallForReap(cmd.id, observedGuard) : undefined;
    if (installRow === null) continue;
    const windowRow = policyWindowRowOf(installRow);
    const inPolicyWindow = windowRow !== null;
    const endKind = endKindOf(cmd);

    const updated = await db
      .update(deviceCommands)
      .set({
        status: 'failed',
        completedAt,
        // The note stays for policyWindowRowSweep.ts, should the row not be written below:
        // the device may have this install, so it must not start again by itself.
        result: inPolicyWindow && wasSentOnce(cmd.result) ? { ...result, sentOnce: true } : result,
        ...terminalPayloadErasureSet(),
      })
      .where(observedGuard)
      .returning({ id: deviceCommands.id });

    if (updated.length === 0) continue;

    reaped++;
    // An automation never creates a `policy_window` deployment.
    if (!inPolicyWindow) await applyAutomationActionTerminal({
      source: 'reaper',
      commandId: updated[0]!.id,
      terminalStatus: 'timed_out',
      error: errorMsg,
      completedAt,
    });
    if (BACKUP_COMMAND_TYPES.has(cmd.type)) {
      recordBackupCommandTimeout(cmd.type, 'reaper');
    }
    if (cmd.type === 'backup_restore' || cmd.type === 'vm_restore_from_backup' || cmd.type === 'vm_instant_boot' || cmd.type === 'bmr_recover' || cmd.type === 'bare_metal_rebuild') {
      recordRestoreTimeout(cmd.type);
    }

    try {
      const propagate = () => propagateTimedOutDeviceCommand({
        commandId: cmd.id,
        payload: (cmd.payload as Record<string, unknown> | null) ?? null,
        // A person cancelled when the device had the install already, and it never answered.
        errorMsg: endKind === 'no_answer' && windowRow?.cancelRequestedAt ? CANCELLED_TOO_LATE : errorMsg,
        completedAt,
        kind,
        endKind,
        neverDelivered: cmd.status === 'pending',
        commandType: cmd.type,
        deviceId: cmd.deviceId,
      });
      // A savepoint: a return that fails undoes itself only, and the run goes on.
      await (inPolicyWindow ? withDbTransaction(propagate) : propagate());
    } catch (error) {
      console.error(`[StaleCommandReaper] Failed to propagate stale command ${cmd.id}:`, error);
      captureException(error instanceof Error ? error : new Error(String(error)));
    }
  }

  if (staleCommands.length === MAX_REAP_PER_RUN) {
    console.warn(`[StaleCommandReaper] ${which === 'installs' ? 'softwareInstallCommands' : 'deviceCommands'} hit ${MAX_REAP_PER_RUN}-item cap — backlog may be growing`);
  }

  return reaped;
}

/** Mirrors scripts.timeout_seconds' own DEFAULT 300 (schema/scripts.ts:47). */
const DEFAULT_EXECUTION_TIMEOUT_SECONDS = 300;

function resolveExecutionTimeoutSeconds(
  row: { timeoutSeconds: number | null; scriptTimeoutSeconds: number | null },
): number {
  return row.timeoutSeconds ?? row.scriptTimeoutSeconds ?? DEFAULT_EXECUTION_TIMEOUT_SECONDS;
}

export const __testOnly = { resolveExecutionTimeoutSeconds, DEFAULT_EXECUTION_TIMEOUT_SECONDS };

export async function reapStaleScriptExecutions(): Promise<number> {
  // #3190: this used to be a flat `300s + 5min grace` for every execution,
  // ignoring the script's own `timeoutSeconds`. That is wrong in both
  // directions: a legitimately long script was reaped and reported as stale
  // while it was still running correctly, and a short-timeout script sat
  // pending far past its own contract.
  //
  // The deadline now comes from the script row, through the same
  // `getCommandTimeoutMs` used by the device-command reaper above — one source
  // of truth for "how long may a script take", rather than a second copy that
  // can drift from it.
  //
  // The SQL pre-filter uses the grace buffer alone as a conservative floor:
  // `timeoutSeconds` is a non-negative integer, so every per-script deadline is
  // at least SCRIPT_GRACE_BUFFER_MS and nothing younger than that can be due.
  // Rows selected here are re-checked per row below against their own script's
  // deadline, mirroring reapStaleDeviceCommands.
  const conservativeCutoff = new Date(Date.now() - SCRIPT_GRACE_BUFFER_MS);

  const staleExecs = await db
    .select({
      id: scriptExecutions.id,
      status: scriptExecutions.status,
      scriptId: scriptExecutions.scriptId,
      createdAt: scriptExecutions.createdAt,
      startedAt: scriptExecutions.startedAt,
      // Snapshot first. The join stays only to serve rows written before
      // 2026-10-16-100200 — and it is a LEFT join now, because a
      // proposal-backed execution has no scripts parent and an inner join
      // would drop it from the reaper entirely (it would then run forever).
      timeoutSeconds: scriptExecutions.timeoutSeconds,
      scriptTimeoutSeconds: scripts.timeoutSeconds,
    })
    .from(scriptExecutions)
    .leftJoin(scripts, eq(scripts.id, scriptExecutions.scriptId))
    .where(
      and(
        inArray(scriptExecutions.status, ['pending', 'queued', 'running']),
        lt(scriptExecutions.createdAt, conservativeCutoff),
      ),
    )
    .orderBy(scriptExecutions.createdAt)
    .limit(MAX_REAP_PER_RUN);

  const now = Date.now();
  let reaped = 0;

  for (const exec of staleExecs) {
    // The per-row deadline must use the script's own value too. Leaving this
    // check on a fixed constant would keep enforcing the old floor and make
    // the fix inert for exactly the short-timeout case #3190 describes.
    const timeoutSeconds = resolveExecutionTimeoutSeconds(exec);
    const referenceTime = exec.status === 'running' && exec.startedAt
      ? exec.startedAt.getTime()
      : exec.createdAt.getTime();

    // Cheap first pass on the execution row alone. The restore-point budget
    // below can only LENGTHEN the deadline, so a row not due without it is not
    // due at all — and skips the command lookup.
    if (now - referenceTime < getCommandTimeoutMs(CommandTypes.SCRIPT, { timeoutSeconds })) continue;

    // #3097: this lookup used to happen AFTER the update, purely to find the
    // batch. It runs first now because it also answers whether the agent
    // actually replied.
    //
    // Historically (#3097) HTTP-path script results never reached
    // `script_executions`, so a row whose command had completed landed here and
    // was stamped `timeout` / "no response from agent" — false, the agent DID
    // respond. Both transports now dispatch through the shared
    // services/commandResultHandlers.ts, so a terminal command with a
    // non-terminal execution means the result write missed the row (e.g. the
    // #3445 send-before-commit race). This records the outcome the command
    // actually reached.
    //
    // A command `failed` with `result.timedOutBy = 'server'` is NOT an agent
    // reply: `reapStaleDeviceCommands` wrote it earlier in this same tick when
    // the command's own deadline passed (#3445). That is a timeout.
    const relatedCmd = await db
      .select({
        payload: deviceCommands.payload,
        status: deviceCommands.status,
        result: deviceCommands.result,
      })
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.type, 'script'),
          sql`${deviceCommands.payload}->>'executionId' = ${exec.id}`,
        ),
      )
      .limit(1);

    const cmd = relatedCmd[0];

    // #9162: the restore-point stamp lives on the COMMAND payload, not the
    // execution row. Re-check the deadline with it, so this reaper and
    // `reapStaleDeviceCommands` (which passes the full payload) agree on when a
    // stamped script is overdue. Only the stamp is taken from the command: the
    // timeout stays the execution's own snapshot.
    const cmdPayload = cmd?.payload as Record<string, unknown> | null | undefined;
    const timeoutMs = getCommandTimeoutMs(CommandTypes.SCRIPT, {
      timeoutSeconds,
      [RESTORE_POINT_PAYLOAD_KEY]: cmdPayload?.[RESTORE_POINT_PAYLOAD_KEY],
    });
    if (now - referenceTime < timeoutMs) continue;

    // #5128 — THE DELIVERY CLOCK HAS ONE OWNER. A not-yet-running execution
    // whose command row is still `pending` or `sent` is waiting for the device,
    // not stalled: only `reapStaleDeviceCommands` may expire it (at the row's
    // own `deliver_by`), and it propagates the outcome here. Without this,
    // a script queued for an offline laptop had its execution row failed under
    // it by the script's own 300 s execution timeout while the command row was
    // legitimately waiting days for the machine to come back.
    if (exec.status !== 'running' && (cmd?.status === 'pending' || cmd?.status === 'sent')) continue;

    // #5128: a command CANCELLED before delivery (user cancel, org move,
    // decommission, claim-time ineligibility) already terminalised its
    // execution through `propagateCancelledDeviceCommand`. If one still reaches
    // here, reporting "no response from agent" would be a false diagnosis about
    // an agent that was never asked. Mark it cancelled instead.
    if (cmd?.status === 'cancelled') {
      // Batch bookkeeping runs here too. The CAS inside the helper is what
      // stops a double count: if `propagateCancelledDeviceCommand` already
      // terminalised this execution, the UPDATE matches zero rows and the
      // counter is untouched.
      await finalizeScriptExecutionTerminal({
        executionId: exec.id,
        batchId: batchIdFromPayload(cmd?.payload),
        outcome: 'cancelled',
        errorMessage: 'Cancelled before the device received it',
        completedAt: new Date(),
      });
      continue;
    }

    const cmdResult = cmd?.result as Record<string, unknown> | null | undefined;
    const cmdResultStatus = cmdResult?.status;
    const cmdTimedOutByServer = cmd?.status === 'failed' && cmdResult?.timedOutBy === 'server';
    const cmdIsTerminal = !cmdTimedOutByServer && (cmd?.status === 'completed' || cmd?.status === 'failed');
    // Mirror handleScriptResult's mapping so a reaped row agrees with what the
    // WS path would have written for the same command.
    const reapedStatus: 'timeout' | 'completed' | 'failed' = !cmdIsTerminal
      ? 'timeout'
      : cmd?.status === 'completed' && cmdResultStatus !== 'failed' && cmdResultStatus !== 'timeout'
        ? 'completed'
        : 'failed';
    const reapedError = cmdIsTerminal
      ? 'Agent result was delivered but never recorded on this execution; recovered from the device command (#3097)'
      : 'Server-side timeout: no response from agent';

    const scriptCompletedAt = new Date();
    // Terminalisation + batch attribution both live in the shared helper now
    // (services/scriptExecutionTerminal.ts), so the propagation paths that also
    // terminalise an execution keep the counters in step. The atomicity the
    // old inline `db.transaction` provided moves with it: increment + check +
    // terminalise run on one executor.
    const { terminalised } = await finalizeScriptExecutionTerminal({
      executionId: exec.id,
      batchId: batchIdFromPayload(cmd?.payload),
      outcome: reapedStatus,
      errorMessage: reapedError,
      completedAt: scriptCompletedAt,
    });

    if (!terminalised) continue;
    reaped++;

    await applyAutomationActionTerminal({
      source: 'reaper',
      scriptExecutionId: exec.id,
      terminalStatus: reapedStatus === 'completed'
        ? 'succeeded'
        : reapedStatus === 'failed'
          ? 'failed'
          : 'timed_out',
      error: reapedError,
      completedAt: scriptCompletedAt,
    });
  }

  return reaped;
}

/** Audit action written when the sweep gives up on a cancel (spec OD3-A). */
export const CANCEL_UNCONFIRMED_AUDIT_ACTION = 'script.execution.cancel.unconfirmed';

/**
 * #3525 closers 4 and 5 — cancel-command expiry and the cancellation sweep.
 *
 * Owns the `cancelling` state EXCLUSIVELY. `reapStaleScriptExecutions` above is
 * deliberately blind to it (its predicate is `pending|queued|running` and stays
 * that way), because the two reapers answer different questions: that one asks
 * "did the script finish in time", this one asks "did the cancel REQUEST get
 * resolved". Widening the first to cover `cancelling` would make a failed
 * cancel look like a failed script.
 *
 * Nothing here terminalises a row as `cancelled` — only proof does, and proof
 * arrives through the agent's ack (`applyScriptCancelAck`) or the original
 * script result. This sweep only ever REVERTS `status` to the value the
 * execution held when the cancel was requested and records `unconfirmed`. That
 * hands ownership straight back to `reapStaleScriptExecutions`, whose predicate
 * the reverted status is inside, so a failed cancel can never strand a row.
 *
 * Three ways a cancel gets resolved here:
 *
 *  - the cancel command reached a terminal status (closer 4 — its own 2-hour
 *    LONG_TIMEOUT tier expired it, or an ack landed that resolved nothing);
 *  - it was DELIVERED more than `CANCEL_GRACE_MS` ago (closer 5). The clock
 *    starts at delivery (`device_commands.executed_at`), never at the request:
 *    losing the WS connection does not kill the agent or its script, so a
 *    cancel queued against an offline device is still deliverable on reconnect
 *    and must not be given up on early;
 *  - the cancel command row is GONE. `script_executions.cancel_command_id` is a
 *    bare uuid precisely because command rows are reaped independently, and
 *    once the row is gone neither of the two clocks above can ever fire again.
 *    Bounded by `cancel_requested_at` so that the write window between stamping
 *    an execution `cancelling` and its command row becoming visible cannot
 *    revert a cancel that is still being dispatched.
 */
export async function reapStaleCancellations(): Promise<number> {
  const rows = await db
    .select({
      executionId: scriptExecutions.id,
      deviceId: scriptExecutions.deviceId,
      orgId: scriptExecutions.orgId,
      prevStatus: scriptExecutions.cancelPrevStatus,
      cancelCommandId: scriptExecutions.cancelCommandId,
      cancelRequestedAt: scriptExecutions.cancelRequestedAt,
      cmdStatus: deviceCommands.status,
      cmdExecutedAt: deviceCommands.executedAt,
      cmdCompletedAt: deviceCommands.completedAt,
    })
    .from(scriptExecutions)
    .leftJoin(deviceCommands, eq(deviceCommands.id, scriptExecutions.cancelCommandId))
    .where(eq(scriptExecutions.status, 'cancelling'))
    .limit(MAX_REAP_PER_RUN);

  if (rows.length === MAX_REAP_PER_RUN) {
    console.warn(`[StaleCommandReaper] scriptCancellations hit ${MAX_REAP_PER_RUN}-item cap — backlog may be growing`);
  }

  const now = Date.now();
  let reaped = 0;

  for (const row of rows) {
    const cmdTerminal = row.cmdStatus === 'failed'
      || row.cmdStatus === 'completed'
      || row.cmdStatus === 'cancelled';
    // A terminal command is not INSTANTLY ours to act on. Both transports CAS
    // `device_commands` to a terminal status BEFORE dispatching the result
    // handler, so between that flip and `applyScriptCancelAck` writing its
    // verdict there is a window where a genuine `outcome: 'terminated'` ack is
    // in flight against a row that already reads terminal. Reverting inside
    // that window would win the CAS, make the ack a no-op ("must not resurrect
    // a decided row") and silently downgrade a PROVEN cancel to `unconfirmed`.
    // Requiring the terminal flip to have settled for a full grace window
    // costs one extra sweep cycle and removes the race. A NULL `completed_at`
    // on a terminal row is unmeasurable, so it counts as settled rather than
    // becoming a way to strand the execution.
    const cmdSettled = cmdTerminal
      && (row.cmdCompletedAt === null || now - row.cmdCompletedAt.getTime() >= CANCEL_GRACE_MS);
    const deliveredLongAgo = row.cmdExecutedAt !== null
      && now - row.cmdExecutedAt.getTime() >= CANCEL_GRACE_MS;
    // A left-join miss: no command row exists for this cancel any more (or one
    // was never written). A NULL `cancel_requested_at` on a `cancelling` row is
    // already broken data — resolve it rather than let it sit forever.
    const orphaned = row.cmdStatus === null
      && (row.cancelRequestedAt === null || now - row.cancelRequestedAt.getTime() >= CANCEL_GRACE_MS);
    // An undelivered `pending` cancel has not started its clock. Its own
    // 2-hour tier will expire it, and that arrives here as `cmdTerminal`.
    if (!cmdSettled && !deliveredLongAgo && !orphaned) continue;

    // Two DIFFERENT broken-writer shapes reach the orphan arm, and only one of
    // them is expected. A row whose `cancel_command_id` was never set was never
    // dispatchable at all, which is a bug in whoever requested the cancel —
    // report it the way `applyScriptCancelAck` reports a NULL
    // `cancel_prev_status`, rather than letting the sweep launder it into
    // ordinary operational noise. A set id with no surviving command row is the
    // expected case (command rows are reaped independently) and stays silent.
    if (orphaned && row.cancelCommandId === null) {
      const err = new Error('script_executions.cancel_command_id was NULL on a cancelling row');
      console.error('[StaleCommandReaper]', err.message, { executionId: row.executionId });
      captureException(err, undefined, { executionId: row.executionId, deviceId: row.deviceId });
    }

    // `cancel_prev_status` is written alongside the cancel, so a NULL here is a
    // broken writer, not a race. `applyScriptCancelAck` captures the identical
    // condition (`scriptCancellation.ts`) — staying silent about it HERE, on
    // the path that runs precisely when no ack ever arrives, would be the one
    // place fleet-wide misreporting of execution history could hide.
    const revertedTo = row.prevStatus ?? 'running';
    if (row.prevStatus === null) {
      const err = new Error(
        'script_executions.cancel_prev_status was NULL on a cancelling row; reverting to running',
      );
      console.error('[StaleCommandReaper]', err.message, { executionId: row.executionId });
      captureException(err, undefined, {
        executionId: row.executionId,
        cancelCommandId: row.cancelCommandId ?? 'none',
      });
    }

    // Compare-and-swap on `cancelling`: if the agent's ack or the original
    // script result landed between the SELECT and here, that closer owns the
    // outcome and this sweep must claim nothing — no revert, no command close,
    // no audit row, no metric.
    const updated = await db
      .update(scriptExecutions)
      .set({
        // `running` is the safe floor for a NULL prev status: it keeps the row
        // inside reapStaleScriptExecutions' predicate rather than stranding it.
        status: revertedTo,
        cancelState: 'unconfirmed',
      })
      .where(and(
        eq(scriptExecutions.id, row.executionId),
        eq(scriptExecutions.status, 'cancelling'),
      ))
      .returning({ id: scriptExecutions.id });

    if (updated.length === 0) continue;
    reaped++;

    // The status revert is COMMITTED at this point. Everything below is
    // secondary bookkeeping, so it is isolated per row: a failure closing one
    // cancel command or writing one audit row must not abort the sweep and
    // leave the remaining rows stuck in `cancelling` for another cycle. Same
    // pattern the deployment-result and backup-job reapers above use.
    try {
      // `cmdStatus !== null` excludes the orphan arm: the join already proved
      // there is no command row left to close.
      if (row.cancelCommandId && row.cmdStatus !== null && !cmdTerminal) {
        // Close the still-open cancel command with the ONLY marker
        // `commandResultAcceptance` reopens (`failed` + `result.status =
        // 'timeout'`), so a late ack from a slow device still lands instead of
        // being rejected as a result for a closed command.
        await db
          .update(deviceCommands)
          .set({
            status: 'failed',
            completedAt: new Date(),
            result: {
              status: SERVER_TIMEOUT_RESULT_STATUS,
              error: 'Cancellation not acknowledged within the grace window',
              timedOutBy: 'server',
            },
            ...terminalPayloadErasureSet(),
          })
          .where(and(
            eq(deviceCommands.id, row.cancelCommandId),
            inArray(deviceCommands.status, ['pending', 'sent']),
          ));
      }

      // OD3-A: the row field (`cancel_state`) plus an audit event plus a metric.
      // Deliberately NO device alert and NO captureException FOR THE ORDINARY
      // CASE — an unacknowledged cancel is an operational condition (agent
      // offline, script already gone, agent too old to know the command), not a
      // code defect. Paging on it would train the on-call to ignore the signal.
      // The two broken-writer shapes above are captured separately.
      await createAuditLogAsync({
        orgId: row.orgId,
        actorType: 'system',
        actorId: ANONYMOUS_ACTOR_ID,
        action: CANCEL_UNCONFIRMED_AUDIT_ACTION,
        resourceType: 'script_execution',
        resourceId: row.executionId,
        details: {
          deviceId: row.deviceId,
          cancelCommandId: row.cancelCommandId,
          // The value actually WRITTEN, not the raw column — an audit row that
          // says `null` where the code wrote `running` destroys the trail.
          revertedTo,
        },
        result: 'success',
        initiatedBy: 'schedule',
      });
      recordCancelUnconfirmed();
    } catch (err) {
      console.error(`[StaleCommandReaper] Failed cancellation bookkeeping for execution ${row.executionId}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        executionId: row.executionId,
        cancelCommandId: row.cancelCommandId ?? 'none',
      });
    }
  }

  if (reaped > 0) {
    console.warn(`[StaleCommandReaper] Reverted ${reaped} unacknowledged script cancellation(s) to cancel_state 'unconfirmed'`);
  }

  return reaped;
}

async function reapStalePatchJobResults(): Promise<number> {
  const cutoff = new Date(Date.now() - DEPLOYMENT_TIMEOUT_MS);

  const staleResults = await db
    .select({
      id: patchJobResults.id,
      jobId: patchJobResults.jobId,
    })
    .from(patchJobResults)
    .where(
      and(
        inArray(patchJobResults.status, ['pending', 'running']),
        lt(patchJobResults.createdAt, cutoff),
      ),
    )
    .limit(MAX_REAP_PER_RUN);

  let reaped = 0;
  const reapedPerJob = new Map<string, number>();

  for (const result of staleResults) {
    const updated = await db
      .update(patchJobResults)
      .set({
        status: 'failed',
        completedAt: new Date(),
        errorMessage: 'Server-side timeout: no response from agent',
      })
      .where(
        and(
          eq(patchJobResults.id, result.id),
          inArray(patchJobResults.status, ['pending', 'running']),
        ),
      )
      .returning({ id: patchJobResults.id });

    if (updated.length > 0) {
      reaped++;
      reapedPerJob.set(result.jobId, (reapedPerJob.get(result.jobId) ?? 0) + 1);
    }
  }

  // Update parent patch job counters (increment by actual count, not 1)
  for (const [jobId, count] of reapedPerJob) {
    await db.transaction(async (tx) => {
      await tx
        .update(patchJobs)
        .set({
          devicesFailed: sql`${patchJobs.devicesFailed} + ${count}`,
        })
        .where(eq(patchJobs.id, jobId));

      // Check if job is now complete
      const remainingActive = await tx
        .select({ id: patchJobResults.id })
        .from(patchJobResults)
        .where(
          and(
            eq(patchJobResults.jobId, jobId),
            inArray(patchJobResults.status, ['pending', 'running']),
          ),
        )
        .limit(1);

      if (remainingActive.length === 0) {
        const [jobStats] = await tx
          .select({ devicesFailed: patchJobs.devicesFailed })
          .from(patchJobs)
          .where(eq(patchJobs.id, jobId));

        await tx
          .update(patchJobs)
          .set({
            status: (jobStats?.devicesFailed ?? 0) > 0 ? 'failed' : 'completed',
            completedAt: new Date(),
          })
          .where(
            and(
              eq(patchJobs.id, jobId),
              inArray(patchJobs.status, ['scheduled', 'running']),
            ),
          );
      }
    });
  }

  return reaped;
}

export async function reapStaleDeploymentDevices(): Promise<number> {
  const cutoff = new Date(Date.now() - DEPLOYMENT_TIMEOUT_MS);

  // Fetch stale devices: running with old startedAt, OR pending with null startedAt
  // (join to parent deployment for createdAt fallback when startedAt is null)
  const staleDevices = await db
    .select({
      id: deploymentDevices.id,
      deploymentId: deploymentDevices.deploymentId,
    })
    .from(deploymentDevices)
    .innerJoin(deployments, eq(deployments.id, deploymentDevices.deploymentId))
    .where(
      and(
        inArray(deploymentDevices.status, ['pending', 'running']),
        sql`COALESCE(${deploymentDevices.startedAt}, ${deployments.createdAt}) < ${cutoff.toISOString()}`,
      ),
    )
    .limit(MAX_REAP_PER_RUN);

  let reaped = 0;
  const affectedDeploymentIds = new Set<string>();

  for (const dev of staleDevices) {
    const updated = await db
      .update(deploymentDevices)
      .set({
        status: 'failed',
        completedAt: new Date(),
        result: { error: DEPLOYMENT_NOT_SENT_TO_DEVICE_ERROR, timedOutBy: 'server' },
      })
      .where(
        and(
          eq(deploymentDevices.id, dev.id),
          inArray(deploymentDevices.status, ['pending', 'running']),
        ),
      )
      .returning({ id: deploymentDevices.id });

    if (updated.length > 0) {
      reaped++;
      affectedDeploymentIds.add(dev.deploymentId);
    }
  }

  // Recompute parent deployment status
  for (const deploymentId of affectedDeploymentIds) {
    const remainingActive = await db
      .select({ id: deploymentDevices.id })
      .from(deploymentDevices)
      .where(
        and(
          eq(deploymentDevices.deploymentId, deploymentId),
          inArray(deploymentDevices.status, ['pending', 'running']),
        ),
      )
      .limit(1);

    if (remainingActive.length === 0) {
      // Check if any device actually succeeded
      const [stats] = await db
        .select({
          failedCount: sql<number>`count(*) filter (where ${deploymentDevices.status} = 'failed')`,
          totalCount: sql<number>`count(*)`,
        })
        .from(deploymentDevices)
        .where(eq(deploymentDevices.deploymentId, deploymentId));

      const allFailed = stats && stats.failedCount === stats.totalCount;

      await db
        .update(deployments)
        .set({
          status: allFailed ? 'failed' : 'completed',
          completedAt: new Date(),
        })
        .where(
          and(
            eq(deployments.id, deploymentId),
            inArray(deployments.status, ['pending', 'running', 'paused', 'downloading', 'installing']),
          ),
        );
    }
  }

  return reaped;
}

/**
 * Reap stale System-A software deployment result rows (`deployment_results`)
 * that the agent result path will never terminate on its own.
 *
 *  DELIVERED BUT SILENT: the install command provably reached the agent — the
 *  linked `device_commands` row is 'sent'/'completed', or there is no linked
 *  row at all (pre-#5128 WS dispatches, which created none) — and more than
 *  SOFTWARE_INSTALL_TIMEOUT_MS has passed SINCE DELIVERY.
 *
 * #5128 — two corrections here:
 *
 *  1. The "delivered but silent" clock now measures from the command's
 *     `executed_at` (the instant the agent CLAIMED it), not the deployment's
 *     `dispatched_at`. Measuring from dispatch timed out an install that was
 *     delivered three days later on the reaper's very next pass, purely
 *     because the device had been offline in between.
 *  2. The old Tier 2 ("queued, never delivered", expiring at a flat 7 days from
 *     dispatch) is GONE. Undelivered work belongs to exactly one clock owner —
 *     `reapStaleSoftwareInstallCommands`, which expires the row at its own `deliver_by`
 *     and propagates the outcome through `propagateTimedOutDeviceCommand`.
 *     Two independent reapers racing on the same undelivered row is what made
 *     "queued — device offline" unreliable in the first place.
 *
 * Rows whose deployment has `dispatched_at` NULL (scheduled, not yet
 * dispatched) are NEVER candidates — the SQL filter excludes them. Nor are the
 * rows of a `policy_window` deployment, whose devices start one by one: a
 * waiting one is not late, and policyWindowRowSweep.ts ends the others.
 */
export async function reapStaleSoftwareDeploymentResults(): Promise<number> {
  const now = Date.now();
  const timeoutCutoff = new Date(now - SOFTWARE_INSTALL_TIMEOUT_MS);

  // Conservative SQL pre-filter on the deployment's dispatch age: delivery can
  // only ever be at or after dispatch, so nothing younger than this cutoff can
  // be due on the delivery clock either. The precise per-row threshold is
  // applied below (the precise-threshold-in-JS pattern used elsewhere here).
  const candidates = await db
    .select({
      id: deploymentResults.id,
      deviceCommandId: deploymentResults.deviceCommandId,
      dispatchedAt: softwareDeployments.dispatchedAt,
      commandStatus: deviceCommands.status,
      commandExecutedAt: deviceCommands.executedAt,
    })
    .from(deploymentResults)
    .innerJoin(softwareDeployments, eq(softwareDeployments.id, deploymentResults.deploymentId))
    .leftJoin(deviceCommands, eq(deviceCommands.id, deploymentResults.deviceCommandId))
    .where(
      and(
        eq(deploymentResults.status, 'pending'),
        isNull(deploymentResults.windowWaitUntil),
        isNotNull(softwareDeployments.dispatchedAt),
        lt(softwareDeployments.dispatchedAt, timeoutCutoff),
      ),
    )
    .limit(MAX_REAP_PER_RUN);

  let reaped = 0;

  for (const row of candidates) {
    // Never reap a not-yet-dispatched (scheduled) deployment's rows.
    // The SQL filter already excludes these; keep the guard for defense.
    if (!row.dispatchedAt) continue;

    // ORPHANED: the row names a command that no longer exists. There is no FK
    // on `deployment_results.device_command_id` (device_commands is the agent
    // hot path and stays unconstrained), so a deleted or purged command row
    // leaves the LEFT JOIN with a NULL status — which read as "not delivered"
    // and skipped the row FOREVER, since nothing else ever revisits it either
    // (#5128 review round 2, O). Nobody can answer for it, so fail it on the
    // install timeout measured from the deployment's dispatch.
    const orphaned = row.deviceCommandId !== null && row.commandStatus === null;

    const delivered =
      row.deviceCommandId === null ||
      row.commandStatus === 'sent' ||
      row.commandStatus === 'completed';

    if (!delivered && !orphaned) {
      // #5128 — NOT this reaper's clock. The row is either still waiting for
      // the device (`pending`) or already terminal by another path; either way
      // `reapStaleSoftwareInstallCommands` owns the delivery deadline and propagates.
      continue;
    }

    // Measure from the claim timestamp when we have one; fall back to the
    // deployment's dispatch time for rows with no linked command (pre-#5128
    // WS dispatches created none), an orphaned link, or a claim timestamp that
    // was never written.
    const deliveredRef = row.commandExecutedAt ?? row.dispatchedAt;
    if (now - deliveredRef.getTime() < SOFTWARE_INSTALL_TIMEOUT_MS) continue;
    const errorMessage = orphaned
      ? 'Command row missing — install outcome unknown'
      : 'Server-side timeout: no response from agent';

    const completedAt = new Date();

    // Guarded on status='pending' so a concurrent real result always wins.
    // The row is taken without waiting first: a busy one is left for the next run.
    const updated = await db
      .update(deploymentResults)
      .set({
        status: 'failed',
        completedAt,
        errorMessage,
      })
      .where(
        and(
          eq(deploymentResults.id, row.id),
          eq(deploymentResults.status, 'pending'),
          sql`${deploymentResults.id} IN (
            SELECT free.id FROM ${deploymentResults} AS free WHERE free.id = ${row.id} FOR UPDATE SKIP LOCKED
          )`,
        ),
      )
      .returning({ id: deploymentResults.id });

    if (updated.length === 0) continue;
    reaped++;

    await applyAutomationActionTerminal({
      source: 'reaper',
      deploymentResultId: updated[0]!.id,
      terminalStatus: 'timed_out',
      error: errorMessage,
      completedAt,
    });

    // #5128 — the old Tier 2 cancel of the still-queued device_commands row is
    // gone with Tier 2 itself. An undelivered row is never reached here now,
    // and cancelling one from this reaper would race the single owner of the
    // delivery clock.
  }

  return reaped;
}

async function reapStaleRemoteSessions(): Promise<number> {
  const pendingCutoff = new Date(Date.now() - REMOTE_SESSION_PENDING_TIMEOUT_MS);
  const activeCutoff = new Date(Date.now() - REMOTE_SESSION_ACTIVE_TIMEOUT_MS);

  // Pending/connecting sessions with no start attempt in 10 minutes. Not keyed on
  // created_at: a live session re-offering is `connecting` on its original row
  // (#11149).
  const pendingResult = await runTerminalWrite(() => db
    .update(remoteSessions)
    .set(terminalIntentSet({
      status: 'disconnected',
      endedAt: new Date(),
      errorMessage: 'Session timed out: connection was never established',
      endReason: 'never_connected',
    }, 'pending'))
    .where(
      and(
        inArray(remoteSessions.status, ['pending', 'connecting']),
        lt(remoteSessions.lastStartAttemptAt, pendingCutoff),
      ),
    )
    .returning({ id: remoteSessions.id }));

  // Zombie active sessions older than 24 hours
  const activeResult = await runTerminalWrite(() => db
    .update(remoteSessions)
    .set(terminalIntentSet({
      status: 'disconnected',
      endedAt: new Date(),
      errorMessage: 'Session timed out: exceeded maximum session duration',
      endReason: 'max_duration',
    }, 'pending'))
    .where(
      and(
        eq(remoteSessions.status, 'active'),
        lt(remoteSessions.startedAt, activeCutoff),
        isNotNull(remoteSessions.startedAt),
      ),
    )
    .returning({ id: remoteSessions.id }));

  // Revoke viewer tokens for every session we just force-disconnected so a
  // lingering (up to 2h) viewer token can't resurrect it via /viewer/offer (#5).
  // The agent's max-session-duration timer is the authoritative teardown for the
  // live peer-to-peer stream of a zombie session (when a max-session-duration
  // policy is set; default 8h) (#2).
  const reapedIds = [...pendingResult, ...activeResult].map((r) => r.id);
  await Promise.all(
    reapedIds.map((id) =>
      revokeViewerSession(id).catch((err) =>
        console.warn('[reaper] viewer revoke failed', id, err)
      )
    )
  );

  return pendingResult.length + activeResult.length;
}

/**
 * Fail a stale/orphaned `backup_jobs` row, guarded so a concurrent terminal
 * transition (the real result arriving mid-reap) always wins. Appends to any
 * existing errorLog rather than clobbering it.
 */
async function reapBackupJobRow(
  jobId: string,
  existingErrorLog: string | null | undefined,
  errorMsg: string,
  opts: { deviceId?: string; inventoryCutoff?: Date } = {},
): Promise<boolean> {
  const now = new Date();
  // Stamp the reaper marker so the result-persistence path can later recognize a
  // "failed-because-reaped" job and still record a late-but-genuine `completed`
  // result (flipping failed→completed) instead of stranding its snapshot — see
  // STALE_BACKUP_REAP_MARKER / FIX 7 in backupResultPersistence.ts.
  const markedMsg = `${STALE_BACKUP_REAP_MARKER} ${errorMsg}`;
  const errorLog = existingErrorLog ? `${existingErrorLog}\n${markedMsg}` : markedMsg;

  const updated = await db
    .update(backupJobs)
    .set({
      status: 'failed',
      completedAt: now,
      updatedAt: now,
      errorLog,
      seedResult: clearBackupWriterPhase(),
    })
    .where(
      and(
        eq(backupJobs.id, jobId),
        inArray(backupJobs.status, ['pending', 'running']),
        // The result may have arrived since the candidate read.
        isNull(backupJobs.receivedResult),
        ...(opts.deviceId ? [eq(backupJobs.deviceId, opts.deviceId)] : []),
        // Transfer or verification may have begun since the candidate read.
        ...(opts.inventoryCutoff ? [inventoryOnlyTimeout(opts.inventoryCutoff)] : []),
      ),
    )
    .returning({ id: backupJobs.id });

  return updated.length > 0;
}

/**
 * Command types whose device_commands row drives a `backup_jobs` row (#7105).
 * mssql_backup / hyperv_backup are the live case: `routes/backup/{mssql,hyperv}.ts`
 * (payload.jobId) and the `trigger_*_backup` AI tools (payload.backupJobId)
 * both write a command row. backup_run is here for completeness — the
 * scheduled path (`jobs/backupWorker.ts`) sends it over the socket without a
 * command row, keyed by the backup_jobs id itself.
 */
const BACKUP_JOB_OWNING_COMMAND_TYPES = new Set<string>([
  CommandTypes.BACKUP_RUN,
  CommandTypes.MSSQL_BACKUP,
  CommandTypes.HYPERV_BACKUP,
]);

/**
 * Fail the backup job a timed-out backup command owns. Stamped with the stale
 * reaper marker, like every other reaper-driven failure, so a late genuine
 * `completed` result still lands (FIX 7 in backupResultPersistence.ts) — the
 * device_commands row stays open to a late result for the same reason
 * (`result.status = 'timeout'`). Fenced on the command's own device, so a
 * payload naming another device's job touches nothing.
 *
 * A job with a recent sign of life is left alone: its helper took the backup
 * and is reporting on it, only the reply to the command was lost. It ends by
 * the backup reaper's own rules, like any other running backup.
 *
 * No backup_stop is queued: a command timeout is not evidence the helper is
 * dead (a legacy helper with no queue ack simply never answers), and a late
 * result is still accepted. The backup reaper's own rules stop genuinely
 * wedged jobs.
 */
async function failBackupJobForTimedOutCommand(
  backupJobId: string,
  deviceId: string,
  errorMsg: string,
): Promise<void> {
  const [job] = await db
    .select({ errorLog: backupJobs.errorLog, lastKeepaliveAt: backupJobs.lastKeepaliveAt })
    .from(backupJobs)
    .where(
      and(
        eq(backupJobs.id, backupJobId),
        eq(backupJobs.deviceId, deviceId),
        inArray(backupJobs.status, ['pending', 'running']),
      ),
    )
    .limit(1);
  if (!job) return;
  if (job.lastKeepaliveAt && Date.now() - job.lastKeepaliveAt.getTime() <= BACKUP_STALL_TIMEOUT_MS) return;

  const reaped = await reapBackupJobRow(backupJobId, job.errorLog, `Backup command timed out: ${errorMsg}`, { deviceId });
  if (reaped) {
    console.warn(`[StaleCommandReaper] Failed backup job ${backupJobId} after its command timed out: ${errorMsg}`);
  }
}

/**
 * Reap orphaned/stalled `backup_jobs` rows the normal WS result path will
 * never terminate on its own: a silently-dead agent (stall), a device that
 * went offline mid-upload, a legacy agent with no progress signal at all
 * (absolute cap), or a dispatch that never flipped out of `pending`.
 *
 * Two clocks (#2798): liveness = lastKeepaliveAt (any agent signal; falls
 * back to lastProgressAt for rows written before the column existed), and
 * progress = lastProgressAt (bytes or files actually advanced, or — #11014 —
 * the agent's verified counters: files/bytes it finished checking during a
 * resume or dedupe pass, which can run for hours before the first upload;
 * see applyBackupProgress).
 *
 * A `running` job is reaped when ANY of:
 *  A (silent):   liveness is set and stale past BACKUP_STALL_TIMEOUT_MS
 *  B (offline):  the owning device is offline (see isDeviceOfflineForReap)
 *                AND coalesce(liveness, startedAt, createdAt) is stale past
 *                BACKUP_OFFLINE_GRACE_MS
 *  D (no transfer): liveness is fresh but coalesce(lastProgressAt,
 *                startedAt, createdAt) is stale past backupNoTransferWindowMs
 *                — a live agent whose upload has wedged. A SQL Server or
 *                Hyper-V backup is held to C's cap instead while no
 *                counter has ever advanced: its helper reports only that
 *                it is still running (see reportsNoCounters)
 *  C (absolute): no signal was ever reported (legacy agent) and
 *                startedAt is stale past BACKUP_ABSOLUTE_TIMEOUT_MS
 *
 * A `pending` job is reaped when coalesce(startedAt, createdAt) is stale past
 * BACKUP_PENDING_TIMEOUT_MS (dispatch never completed), unless a catch-up is
 * still waiting (catchUpUntil in the future) or its liveness is within
 * BACKUP_STALL_TIMEOUT_MS. That liveness spares a job that waits in its
 * device's queue until its publish lease has passed (a row without one: the
 * same length from createdAt): once such a job is given up, a late result is
 * recorded only within that lease.
 *
 * Silence is counted only inside the signal-recording window (#11766, see
 * backupSignalRecording.ts): the A, B, D and pending-liveness clocks start at
 * the later of the recorded signal and the window start, because a signal the
 * server could not write (database read-only or unreachable, API down) is not
 * evidence the agent stopped. Each rule still needs its full limit inside the
 * window (15 min for A and pending, 10 min for B, the no-transfer window for
 * D). C is a total-duration cap, not a silence clock, and is unchanged.
 *
 * Per reaped running job on an online device: best-effort
 * queueBackupStopCommand so a live-but-silent agent stops uploading.
 */
export async function reapStaleBackupJobs(): Promise<number> {
  const now = Date.now();
  try {
    if (await databaseRefusesWrites()) {
      if (noteDatabaseReadOnly()) {
        console.warn(
          '[StaleCommandReaper] Database is read-only: agent backup signals cannot be recorded, so no backup job ' +
          'is judged stale until it accepts writes again and each silence limit has run inside the recorded window',
        );
      }
      return 0;
    }
    return await reapStaleBackupJobsInWindow(now, noteSignalRecordingHealthy(now));
  } catch (err) {
    // A pass the database could not serve (unreachable, read-only, out of
    // disk) means keepalive writes were failing too, so silence up to here is
    // not counted. Any other error is a reaper bug: it still fails the domain
    // (logged and reported by runStaleCommandReaperCycle) but must not hold
    // every backup reap behind a window that never ages. When the database
    // context cannot even be opened, this catch never runs: the cycle notes
    // that case (runStaleCommandReaperCycle).
    noteSignalRecordingFailure(err);
    throw err;
  }
}

/**
 * True when this transaction cannot write: managed Postgres sets
 * default_transaction_read_only when its disk fills, and a replica in recovery
 * is read-only. Keepalive writes fail the same way, so the reaper must not
 * read the resulting silence as dead agents (#11766).
 */
async function databaseRefusesWrites(): Promise<boolean> {
  const result = await db.execute<{ read_only: boolean }>(
    sql`SELECT (current_setting('transaction_read_only') = 'on' OR pg_is_in_recovery()) AS read_only`,
  );
  const rows: unknown = Array.isArray(result) ? result : (result as { rows?: unknown } | undefined)?.rows;
  const first = Array.isArray(rows) ? (rows[0] as { read_only?: unknown } | undefined) : undefined;
  if (typeof first?.read_only !== 'boolean') {
    // Fail open (the pre-#11766 behaviour), but loudly: a driver or shape
    // change here silently turns the outage protection off.
    if (noteReadOnlyProbeUnreadable()) {
      const message = '[StaleCommandReaper] Read-only probe returned an unexpected result; treating the database as writable';
      console.error(message, result);
      captureException(new Error(message));
    }
    return false;
  }
  return first.read_only;
}

function hasOnlySeedInventory(result: unknown) {
  const frame = result as { seedEntriesInventoried?: number; seedFilesInventoried?: number; phaseFiles?: number } | null;
  if (frame?.phaseFiles) return false;
  return Number(frame?.seedEntriesInventoried ?? frame?.seedFilesInventoried) > 0;
}

// A fresh inventory report can pass the ordinary progress cutoff. Include
// these jobs explicitly and repeat this predicate on the terminal write.
function inventoryOnlyTimeout(cutoff: Date) {
  return sql`${backupJobs.seedOrdinal} IS NOT NULL
    AND COALESCE(${backupJobs.startedAt}, ${backupJobs.createdAt}) <= ${cutoff.toISOString()}
    AND COALESCE(${backupJobs.seedResult}->>'seedEntriesInventoried',
      ${backupJobs.seedResult}->>'seedFilesInventoried')::bigint > 0
    AND COALESCE((${backupJobs.seedResult}->>'phaseFiles')::bigint, 0) = 0
    AND COALESCE(${backupJobs.transferredSize}, 0) = 0 AND COALESCE(${backupJobs.fileCount}, 0) = 0
    AND COALESCE(${backupJobs.verifiedSize}, 0) = 0 AND COALESCE(${backupJobs.verifiedFiles}, 0) = 0`;
}

/**
 * A SQL Server or Hyper-V backup whose helper has reported no bytes or files.
 * That is the normal course for these: the helper says "executing" every 15
 * seconds and never a counter, so "nothing transferred" is no evidence of a
 * wedge and only the total duration bounds the run. Once a counter has
 * advanced, the no-transfer rule applies as for any other backup.
 */
function reportsNoCounters(job: { backupType: string | null; lastProgressAt: Date | null }): boolean {
  return (job.backupType === 'database' || job.backupType === 'application')
    && job.lastProgressAt === null;
}

async function reapStaleBackupJobsInWindow(now: number, windowStart: number): Promise<number> {
  let reaped = 0;
  // A silence clock starts at the later of its recorded signal and the
  // signal-recording window's start: time the server could not record a
  // signal is not counted as the agent's silence (#11766).
  const countedFrom = (ref: Date): number => Math.max(ref.getTime(), windowStart);

  // Conservative SQL pre-filter on the loosest (smallest) of the three
  // running-job thresholds; precise per-row logic below picks the actual
  // rule (mirrors the SHORTEST_TIMEOUT_MS pattern used elsewhere in this
  // file) — precise filtering happens in JS either way, so this only bounds
  // the candidate set size.
  const conservativeCutoff = new Date(now - BACKUP_OFFLINE_GRACE_MS);

  const inventoryCutoff = new Date(now - SEED_INVENTORY_TIMEOUT_MS);
  const runningCandidates = await db
    .select({
      id: backupJobs.id,
      backupType: backupJobs.backupType,
      seedOrdinal: backupJobs.seedOrdinal,
      seedResult: backupJobs.seedResult,
      fileCount: backupJobs.fileCount,
      verifiedFiles: backupJobs.verifiedFiles,
      verifiedSize: backupJobs.verifiedSize,
      deviceId: backupJobs.deviceId,
      lastProgressAt: backupJobs.lastProgressAt,
      lastKeepaliveAt: backupJobs.lastKeepaliveAt,
      totalSize: backupJobs.totalSize,
      transferredSize: backupJobs.transferredSize,
      startedAt: backupJobs.startedAt,
      createdAt: backupJobs.createdAt,
      errorLog: backupJobs.errorLog,
      deviceStatus: devices.status,
      deviceLastSeenAt: devices.lastSeenAt,
    })
    .from(backupJobs)
    .innerJoin(devices, eq(backupJobs.deviceId, devices.id))
    .where(
      and(
        eq(backupJobs.status, 'running'),
        // Its result has arrived and waits to be recorded (jobs/backupResultSweep.ts).
        isNull(backupJobs.receivedResult),
        // Fall back to createdAt so a `running` row with BOTH last_progress_at
        // and started_at NULL is still a candidate (createdAt is NOT NULL) —
        // otherwise COALESCE(null, null) is NULL, the `< cutoff` is never true,
        // and the row is an unreapable zombie. Keyed on progress, not
        // liveness: last_progress_at <= last_keepalive_at always, so a
        // silent job is selected too, and a live-but-wedged one (fresh
        // keepalive, stale progress) is no longer filtered out here (#2798).
        or(
          sql`COALESCE(${backupJobs.lastProgressAt}, ${backupJobs.startedAt}, ${backupJobs.createdAt}) < ${conservativeCutoff.toISOString()}`,
          inventoryOnlyTimeout(inventoryCutoff),
        ),
      ),
    )
    .limit(MAX_REAP_PER_RUN);

  for (const job of runningCandidates) {
    if (reaped >= MAX_REAP_PER_RUN) break;

    // Liveness falls back to lastProgressAt for rows last touched before
    // last_keepalive_at existed (the old column meant liveness then).
    const liveness = job.lastKeepaliveAt ?? job.lastProgressAt ?? null;
    // createdAt is NOT NULL, so these are always defined even for a row whose
    // timestamps are otherwise all NULL (the zombie case).
    const livenessRef = liveness ?? job.startedAt ?? job.createdAt;
    const transferRef = job.lastProgressAt ?? job.startedAt ?? job.createdAt;
    if (!livenessRef || !transferRef) continue;

    const deviceOffline = isDeviceOfflineForReap(job.deviceStatus, job.deviceLastSeenAt);
    // Size the stall window from remaining work, including progress through reused files.
    const processed = (job.seedResult as { bytesProcessed?: number } | null)?.bytesProcessed;
    const noTransferWindowMs = backupNoTransferWindowMs(job.totalSize, processed ?? job.transferredSize);

    let errorMsg: string | null = null;
    if (liveness && now - countedFrom(liveness) > BACKUP_STALL_TIMEOUT_MS) {
      // Rule A measures agent signal (keepalives), not progress — progress
      // has rule D. Say which signal was missing and since when (#11766).
      const discounted = windowStart > liveness.getTime()
        ? `, and none in the ${formatWindow(now - windowStart)} since the server could record signals again`
        : '';
      errorMsg = `Backup stalled: no agent signal since ${liveness.toISOString()}${discounted} (limit ${formatWindow(BACKUP_STALL_TIMEOUT_MS)})`;
    } else if (deviceOffline && now - countedFrom(livenessRef) > BACKUP_OFFLINE_GRACE_MS) {
      errorMsg = 'Device went offline during backup';
    } else if (
      job.seedOrdinal != null && (job.startedAt ?? job.createdAt) <= inventoryCutoff &&
      hasOnlySeedInventory(job.seedResult) &&
      !job.transferredSize && !job.fileCount && !job.verifiedSize && !job.verifiedFiles
    ) {
      errorMsg = 'seed_inventory_timeout';
    } else if (liveness && reportsNoCounters(job)) {
      if (now - (job.startedAt ?? job.createdAt).getTime() > BACKUP_ABSOLUTE_TIMEOUT_MS) {
        errorMsg = 'Backup timed out (no completion after 24h)';
      }
    } else if (liveness && now - countedFrom(transferRef) > noTransferWindowMs) {
      const discounted = windowStart > transferRef.getTime()
        ? `${formatWindow(now - windowStart)} since the server could record signals again; `
        : '';
      errorMsg = `Backup stalled: no data transferred or verified for ${formatWindow(now - transferRef.getTime())} while the agent was still responding (${discounted}limit ${formatWindow(noTransferWindowMs)})`;
    } else if (!liveness && now - livenessRef.getTime() > BACKUP_ABSOLUTE_TIMEOUT_MS) {
      // No progress signal ever (legacy agent) OR a zombie with no started_at —
      // reap on the absolute cap against progressRef (started_at ?? createdAt).
      errorMsg = 'Backup timed out (no completion after 24h)';
    }

    if (!errorMsg) continue;

    const wasReaped = await reapBackupJobRow(job.id, job.errorLog, errorMsg,
      errorMsg === 'seed_inventory_timeout' ? { inventoryCutoff } : {});
    if (!wasReaped) continue; // concurrent terminal transition won the race
    reaped++;

    if (!deviceOffline) {
      try {
        await queueBackupStopCommand(job.deviceId, { jobId: job.id });
      } catch (err) {
        console.warn(`[StaleCommandReaper] Failed to queue backup_stop for reaped backup job ${job.id}:`, err);
      }
    }
  }

  const pendingCutoff = new Date(now - BACKUP_PENDING_TIMEOUT_MS);
  // Queued acknowledgements / pings keep a `pending` job alive by bumping
  // last_keepalive_at WITHOUT promoting it to `running`, so a pending job that
  // is still receiving pings is alive and must NOT be reaped on createdAt
  // alone. Spare any pending job whose liveness is recent (within the stall
  // window). COALESCE covers rows written before last_keepalive_at existed.
  const pendingProgressCutoff = new Date(now - BACKUP_STALL_TIMEOUT_MS);
  // A long queue is no fault by itself: such a job waits until its
  // publish lease has passed. Without a lease, the same length counts from the
  // creation of the row.
  const leaseMs = resolveBackupBaseLeaseMs();
  const pendingLeaselessCutoff = new Date(now - leaseMs);
  const pendingCandidates = await db
    .select({
      id: backupJobs.id,
      deviceId: backupJobs.deviceId,
      errorLog: backupJobs.errorLog,
      createdAt: backupJobs.createdAt,
      lastProgressAt: backupJobs.lastProgressAt,
      lastKeepaliveAt: backupJobs.lastKeepaliveAt,
      startedAt: backupJobs.startedAt,
      catchUpUntil: backupJobs.catchUpUntil,
      publishLeaseExpiresAt: backupJobs.publishLeaseExpiresAt,
      deviceStatus: devices.status,
      deviceLastSeenAt: devices.lastSeenAt,
      deviceBackupVersion: devices.backupVersion,
    })
    .from(backupJobs)
    .innerJoin(devices, eq(backupJobs.deviceId, devices.id))
    .where(
      and(
        eq(backupJobs.status, 'pending'),
        isNull(backupJobs.receivedResult),
        // #11013: a pending job's started_at is set only by the claim of a job
        // that waited for its device, whose clock starts there, not at the
        // schedule. A job still waiting is left out until its window lapses, so
        // waiting rows cannot use up this run's MAX_REAP_PER_RUN.
        sql`COALESCE(${backupJobs.startedAt}, ${backupJobs.createdAt}) < ${pendingCutoff.toISOString()}`,
        sql`(${backupJobs.catchUpUntil} IS NULL OR ${backupJobs.catchUpUntil} <= ${new Date(now).toISOString()})`,
        sql`(COALESCE(${backupJobs.lastKeepaliveAt}, ${backupJobs.lastProgressAt}) IS NULL OR COALESCE(${backupJobs.lastKeepaliveAt}, ${backupJobs.lastProgressAt}) < ${pendingProgressCutoff.toISOString()}
          OR ${backupJobs.publishLeaseExpiresAt} <= ${new Date(now).toISOString()}
          OR (${backupJobs.publishLeaseExpiresAt} IS NULL AND ${backupJobs.createdAt} <= ${pendingLeaselessCutoff.toISOString()}))`,
      ),
    )
    .limit(MAX_REAP_PER_RUN);

  for (const job of pendingCandidates) {
    if (reaped >= MAX_REAP_PER_RUN) break;
    if (now - (job.startedAt ?? job.createdAt).getTime() < BACKUP_PENDING_TIMEOUT_MS) continue;

    // #11013: never sent, so there is no late result to recognise and nothing on
    // the helper to stop. Settled with the exact reason reporting keys on.
    if (job.catchUpUntil) {
      if (job.catchUpUntil.getTime() > now) continue;
      const failedAt = new Date();
      const expired = await db
        .update(backupJobs)
        .set({
          status: 'failed',
          completedAt: failedAt,
          updatedAt: failedAt,
          errorLog: catchUpExpiryReason(job.deviceLastSeenAt, job.createdAt),
        })
        .where(and(
          eq(backupJobs.id, job.id),
          eq(backupJobs.status, 'pending'),
          // Still waiting and still lapsed: never a row a catch-up claimed.
          isNotNull(backupJobs.catchUpUntil),
          lte(backupJobs.catchUpUntil, new Date(now)),
        ))
        .returning({ id: backupJobs.id });
      if (expired.length > 0) reaped++;
      continue;
    }

    // A pending job still being kept alive by recent pings is not dead. Nor
    // is one the server has not been able to hear for a full stall window
    // (#11766): its acknowledgement may have been sent while signals could
    // not be recorded.
    const pendingLiveness = job.lastKeepaliveAt ?? job.lastProgressAt ?? null;
    const pendingSilenceFrom = Math.max(pendingLiveness?.getTime() ?? 0, windowStart);
    let pendingError = 'Backup dispatch never completed';
    if (now - pendingSilenceFrom < BACKUP_STALL_TIMEOUT_MS) {
      const acceptedUntil = job.publishLeaseExpiresAt?.getTime() ?? job.createdAt.getTime() + leaseMs;
      if (!pendingLiveness || acceptedUntil > now) continue;
      pendingError = `Backup timed out: it was still waiting to start when the time for its result ran out (limit ${formatWindow(leaseMs)})`;
    }

    const wasReaped = await reapBackupJobRow(job.id, job.errorLog, pendingError);
    if (!wasReaped) continue;
    reaped++;

    // Pending can now mean admitted to the helper FIFO. Reconcile the helper
    // too, otherwise a stale waiter runs after its row failed and produces an
    // orphaned backup. The job ID keeps the stop from touching another
    // workload on the device — but only a queue-capable helper honours it; a
    // pre-queue helper treats every backup_stop as device-wide and would kill
    // whatever is actually running. So send it when either the persisted
    // admission ack proves the helper speaks the protocol, or the device's
    // reported helper version does (covers an ack lost on the agent WS).
    const deviceOffline = isDeviceOfflineForReap(job.deviceStatus, job.deviceLastSeenAt);
    const helperQueues = !!pendingLiveness || backupHelperSupportsQueue(job.deviceBackupVersion);
    if (deviceOffline || !helperQueues) {
      if (!deviceOffline) {
        console.warn(`[StaleCommandReaper] Reaped pending backup job ${job.id} without helper reconciliation (helper ${job.deviceBackupVersion ?? 'unknown'} predates the execution queue)`);
      }
      continue;
    }
    try {
      await queueBackupStopCommand(job.deviceId, { jobId: job.id });
    } catch (err) {
      console.warn(`[StaleCommandReaper] Failed to cancel queued backup job ${job.id}:`, err);
    }
  }

  if (reaped > 0) {
    console.log(`[StaleCommandReaper] Reaped ${reaped} stale/orphaned backup jobs`);
    // #11772: reaped jobs can change a destination's verdict. One nudge per
    // cycle, after commit; it coalesces per kind and never throws.
    runAfterDbContextCommit('backupDestinationHealth.nudge', () => nudgeConnectionHealth('backup_destination'));
  }

  return reaped;
}

/**
 * D18 §3.2 (Codex F8): a restore_jobs row is created `pending` BEFORE its
 * command_id exists (routes/backup/restore.ts:281,361) — a crash between
 * those two statements leaves a row propagateTimedOutDeviceCommand can never
 * reach, because that path matches restores ONLY by command_id
 * (`WHERE command_id = $1`). Without this reaper, such a row keeps
 * retention's restore pin alive past its linger only by luck of the linger
 * window, then pins forever with no path to a terminal status. This rule is
 * independent of that linger: any commandless pending row older than one
 * hour is failed outright, regardless of the (separately configurable)
 * BACKUP_RESTORE_PIN_LINGER_MS retention uses for its own pin check.
 */
export async function reapCommandlessPendingRestores(): Promise<number> {
  const cutoff = new Date(Date.now() - RESTORE_COMMANDLESS_PENDING_TIMEOUT_MS);
  const completedAt = new Date();
  const reapedRows = await db
    .update(restoreJobs)
    .set({
      status: 'failed',
      completedAt,
      updatedAt: completedAt,
      targetConfig: sql`coalesce(${restoreJobs.targetConfig}, '{}'::jsonb) || jsonb_build_object(
        'error', 'Restore never received a command (crashed before dispatch)'
      )`,
    })
    .where(
      and(
        isNull(restoreJobs.commandId),
        eq(restoreJobs.status, 'pending'),
        lt(restoreJobs.createdAt, cutoff),
      ),
    )
    .returning({ id: restoreJobs.id });

  if (reapedRows.length > 0) {
    console.log(`[StaleCommandReaper] Reaped ${reapedRows.length} commandless pending restore(s)`);
  }
  return reapedRows.length;
}

// ── Worker & queue management ─────────────────────────────────────

/**
 * The reaper's domains, in run order. Module-scope and exported so the set is
 * assertable without constructing a BullMQ worker — a domain that exists but is
 * never registered reaps nothing, and that omission is invisible to every test
 * of the function itself.
 *
 * `scriptCancellations` runs AFTER `scriptExecutions` on purpose: a cancel it
 * reverts lands back in the `pending|queued|running` predicate, and the next
 * cycle (not this one) is where the script reaper should judge its deadline.
 */
async function reapRemovalTargets(): Promise<number> {
  const { repairRemovalTargets } = await import('../services/softwareRemoval/outcomes');
  return repairRemovalTargets();
}

async function sweepStoredBackupResults(): Promise<number> {
  const { sweepReceivedBackupResults } = await import('./backupResultSweep');
  return sweepReceivedBackupResults();
}

/** It ends nothing, so it counts nothing. */
async function stampDrDeadlines(): Promise<number> {
  const { stampDrCommandDeadlines } = await import('../services/drRunDispatch');
  await stampDrCommandDeadlines();
  return 0;
}

async function sweepDrExecutions(): Promise<number> {
  const { sweepOpenDrExecutions } = await import('./drExecutionSweep');
  return sweepOpenDrExecutions();
}

async function sweepRecoveryMediaRequests(): Promise<number> {
  const { sweepRecoveryMedia } = await import('./recoveryMediaSweep');
  return sweepRecoveryMedia();
}

async function reapCisRemediations(): Promise<number> {
  const { repairCisRemediations } = await import('../services/cisRemediationSettle');
  return repairCisRemediations();
}

async function closeSettledPatchInstallRows(): Promise<number> {
  const { closeSettledPatchInstalls } = await import('../services/patchSettledInstalls');
  return closeSettledPatchInstalls();
}

export const REAPER_DOMAINS = [
  ['deviceCommands', reapStaleDeviceCommands],
  ['softwareInstallCommands', reapStaleSoftwareInstallCommands],
  ['scriptExecutions', reapStaleScriptExecutions],
  ['scriptCancellations', reapStaleCancellations],
  ['patchJobResults', reapStalePatchJobResults],
  // #15406: queued patch rows whose install command is already final.
  ['settledPatchInstalls', closeSettledPatchInstallRows],
  ['deploymentDevices', reapStaleDeploymentDevices],
  ['softwareDeploymentResults', reapStaleSoftwareDeploymentResults],
  // #15456: rows of `policy_window` deployments that nothing else ends. After
  // `softwareInstallCommands`, which ends most of them with their command.
  ['policyWindowRows', () => sweepPolicyWindowRows()],
  // #8959 W3b: open removal-run targets whose settle was lost.
  ['removalTargets', reapRemovalTargets],
  // #15470: CIS fixes still open although their command ended.
  ['cisRemediations', reapCisRemediations],
  ['remoteSessions', reapStaleRemoteSessions],
  // Before the silence rules below, so a result that nothing recorded in a day
  // ends with that reason.
  ['backupResults', sweepStoredBackupResults],
  ['backupJobs', reapStaleBackupJobs],
  ['commandlessRestores', reapCommandlessPendingRestores],
  // Its own transaction, which ends before the next one locks a run (drExecutionSweep.ts).
  ['drCommandDeadlines', stampDrDeadlines],
  ['drExecutions', sweepDrExecutions],
  ['recoveryMedia', sweepRecoveryMediaRequests],
] as const;

/** Domains that open their own, shorter transactions. The cycle must not hold one around them. */
const SELF_CONTEXTED_DOMAINS: ReadonlySet<string> = new Set<(typeof REAPER_DOMAINS)[number][0]>([
  'settledPatchInstalls', 'policyWindowRows',
]);

/**
 * One reaper pass over every domain. Shared by the BullMQ worker and the
 * Redis-less fallback below, so the two can never reap different things.
 * Throws only when EVERY domain failed. Exported for tests.
 */
export async function runStaleCommandReaperCycle(): Promise<Record<string, number>> {
  const results: Record<string, number> = {};

  const domains = REAPER_DOMAINS;

  // Each domain runs in its own transaction (or several) so a failure in one
  // doesn't abort the Postgres transaction for the others.
  for (const [name, fn] of domains) {
    try {
      results[name] = await (SELF_CONTEXTED_DOMAINS.has(name) ? fn() : runWithSystemDbAccess(fn));
    } catch (err) {
      // #11766: when the database is unreachable, the system context (pool
      // slot, BEGIN, RLS setup queries) fails before reapStaleBackupJobs runs,
      // so its own catch never sees the error. Close the signal-recording
      // window here, or the first cycle after a long outage fails every
      // running backup for silence the server could not record. An error the
      // backup pass already noted is counted once.
      if (name === 'backupJobs') noteSignalRecordingFailure(err);
      console.error(`[StaleCommandReaper] Error reaping ${name}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
      results[name] = -1;
    }
  }

  const total = Object.values(results).filter((n) => n > 0).reduce((a, b) => a + b, 0);
  if (total > 0) {
    console.log(
      `[StaleCommandReaper] Reaped ${total} stale items:`,
      Object.entries(results)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${k}=${n}`)
        .join(', '),
    );
  }

  // Log and escalate failures
  const failures = Object.entries(results).filter(([, n]) => n === -1);
  if (failures.length > 0) {
    console.error(
      `[StaleCommandReaper] ${failures.length}/${domains.length} domains failed:`,
      failures.map(([k]) => k).join(', '),
    );
  }
  if (failures.length === domains.length) {
    throw new Error(`All reaper domains failed: ${failures.map(([k]) => k).join(', ')}`);
  }

  return results;
}

function createWorker(): Worker<ReaperJobData> {
  return new Worker<ReaperJobData>(
    QUEUE_NAME,
    async (_job: Job<ReaperJobData>) => runStaleCommandReaperCycle(),
    {
      connection: getBullMQConnection(),
      name: featureWorkerName(),
      concurrency: 1,
    },
  );
}

// ── Redis-less fallback (#7105) ───────────────────────────────────

/** Same cadence as the repeatable job, so reaping latency does not change. */
export const STALE_REAPER_INLINE_INTERVAL_MS = REAP_INTERVAL_MS;

/** A cycle running this long is reported as stuck (see the interval below). */
export const STALE_REAPER_INLINE_STUCK_MS = 5 * STALE_REAPER_INLINE_INTERVAL_MS;

let inlineTimer: ReturnType<typeof setInterval> | null = null;
let inlineCycleRunning = false;
let inlineCycleStartedAt = 0;
let inlineStuckReported = false;
let inlineGeneration = 0;

/**
 * Run the reaper on an in-process interval instead of the BullMQ repeatable
 * job. Used when Redis is unavailable: at boot, index.ts skips every BullMQ
 * worker (`skipped-no-redis`, #2798's "reaper disabled when Redis is down at
 * boot"), and `initializeStaleCommandReaper` falls back here if scheduling the
 * repeatable job fails. The reaper needs only Postgres, and it is what
 * terminalises commands and backup jobs whose agent went silent — without it
 * they sit `running` forever. Same pattern as `reportScheduleWorker`'s inline
 * scheduler.
 *
 * Every API replica in this state runs its own interval, where BullMQ would
 * have run one. That is safe: every reaper write is a compare-and-set on the
 * observed status, so a row reaped by one replica is a 0-row no-op for the
 * next. The cost is a few duplicate candidate SELECTs per cycle.
 *
 * Reported to Sentry once, on start: the process is degraded (no queues are
 * consumed, /ready stays not-ready) and an operator should know the reaper is
 * the one thing still running.
 *
 * Idempotent. Stopped by `shutdownStaleCommandReaper`.
 */
export function startStaleCommandReaperWithoutRedis(): void {
  if (inlineTimer) return;

  const message =
    '[StaleCommandReaper] Redis unavailable: running the stale command reaper on an in-process ' +
    `interval (${Math.round(STALE_REAPER_INLINE_INTERVAL_MS / 1000)}s) instead of the BullMQ repeatable job`;
  console.error(message);
  captureException(new Error(message));

  inlineTimer = setInterval(() => {
    // A slow cycle must not stack a second one on top of it (BullMQ gives
    // the same guarantee with concurrency: 1).
    if (inlineCycleRunning) {
      // A cycle that never settles would silently stop the fallback, the only
      // reaper this process has. Say so once per stuck cycle.
      const runningMs = Date.now() - inlineCycleStartedAt;
      if (!inlineStuckReported && runningMs >= STALE_REAPER_INLINE_STUCK_MS) {
        inlineStuckReported = true;
        const stuck = new Error(
          `[StaleCommandReaper] Inline reaper cycle still running after ${Math.round(runningMs / 60000)} minutes; ` +
          'no further cycles run until it settles',
        );
        console.error(stuck.message);
        captureException(stuck);
      }
      return;
    }
    inlineCycleRunning = true;
    inlineCycleStartedAt = Date.now();
    inlineStuckReported = false;
    const generation = inlineGeneration;
    runStaleCommandReaperCycle()
      .catch((err) => {
        console.error('[StaleCommandReaper] Inline reaper cycle failed:', err);
        captureException(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        // A cycle from before a stop/restart must not clear the new timer's flag.
        if (generation === inlineGeneration) inlineCycleRunning = false;
      });
  }, STALE_REAPER_INLINE_INTERVAL_MS);
  inlineTimer.unref?.();
}

function stopInlineReaper(): void {
  if (inlineTimer) {
    clearInterval(inlineTimer);
    inlineTimer = null;
  }
  inlineGeneration++;
  inlineCycleRunning = false;
}

async function scheduleRepeatableJob(): Promise<void> {
  const queue = getQueue();

  // Remove any existing repeatable jobs (in case interval changed)
  const repeatables = await queue.getRepeatableJobs();
  for (const job of repeatables) {
    if (job.name === 'reap-stale-commands') {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    'reap-stale-commands',
    { type: 'reap-stale-commands', queuedAt: new Date().toISOString() },
    {
      jobId: 'stale-command-reaper',
      repeat: { every: REAP_INTERVAL_MS },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    },
  );
}

export async function initializeStaleCommandReaper(): Promise<void> {
  if (reaperWorker) return;

  try {
    reaperWorker = createWorker();
    attachWorkerObservability(reaperWorker, 'staleCommandReaper');
    reaperWorker.on('error', (error) => {
      console.error('[StaleCommandReaper] Worker error:', error);
      captureException(error);
    });
    reaperWorker.on('failed', (job, error) => {
      console.error(`[StaleCommandReaper] Job ${job?.id} failed:`, error);
      captureException(error);
    });

    await scheduleRepeatableJob();
  } catch (err) {
    const worker = reaperWorker;
    reaperWorker = null;
    if (worker) {
      try { await worker.close(); } catch (closeErr) {
        console.error('[StaleCommandReaper] Error closing worker after failed init:', closeErr);
      }
    }
    // #7105: never leave the process with no reaper at all. Still rethrow, so
    // the registry records the failure (CRITICAL log, Sentry, readiness).
    startStaleCommandReaperWithoutRedis();
    throw err;
  }

  // A reaper running on the repeatable job no longer needs the fallback.
  stopInlineReaper();
  console.log('[StaleCommandReaper] Initialized');
}

export async function shutdownStaleCommandReaper(): Promise<void> {
  stopInlineReaper();
  const worker = reaperWorker;
  const queue = reaperQueue;
  reaperWorker = null;
  reaperQueue = null;

  if (worker) {
    try { await worker.close(); } catch (err) {
      console.error('[StaleCommandReaper] Error closing worker:', err);
    }
  }
  if (queue) {
    try { await queue.close(); } catch (err) {
      console.error('[StaleCommandReaper] Error closing queue:', err);
    }
  }
}
