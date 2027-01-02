/**
 * The ONE writer of a per-device patch outcome (#5128 §F.2, W3).
 *
 * The per-device BullMQ task ends when it has written and sent the install. The
 * `install_patches` command finishes later, through one of four doors:
 *
 *   - the agent's result, minutes or days later, via `commandResultHandlers`;
 *   - delivery expiry / execution timeout, via the stale-command reaper;
 *   - a cancel (user, org move, decommission, claim-time ineligibility);
 *   - supersession by the next scheduled occurrence of the same policy.
 *
 * Every one of those has to write the same `patch_job_results` rows and move the
 * same `patch_jobs` counters, so they all come through here. The synchronous
 * path (`recordDeviceExecution`) is the caller that already knows the job
 * context: it records an install that ended before the device had rows, which a
 * version before this one sent.
 *
 * IDEMPOTENCY IS THE POINT, AT TWO LEVELS. The rows for `(jobId, deviceId)` are
 * the key: the finalizer applies only while at least one of them is
 * non-terminal (or there are none yet, the synchronous first-write case). That
 * read is not enough on its own, because two doors on two processes can both
 * see the same non-terminal rows before either commits — so the per-row UPDATE
 * is compare-and-swapped on the row still being non-terminal, and the
 * `patch_jobs` counter moves ONLY when that CAS actually wrote a row. A second
 * arrival returns `{ applied: false }` and touches no counter. Never move a
 * `patch_jobs` counter outside this module.
 */

import { and, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db, withSystemDbAccessContextIsolated } from '../db';
import { patchJobResults, patchJobs, patches, deviceCommands, devices } from '../db/schema';
import { evaluateRebootPolicy, executeReboot, type RebootResult } from './patchRebootHandler';
import { recordPatchRestartNotSent, setPatchRestartHoldReason } from './patchRestartHold';
import { checkDeviceMaintenanceWindow } from './featureConfigResolver';
import { cancelledCommandError } from './commandCancelMessage';
import { registerTypeHold, type ClaimHoldReason, type TypeHoldRow } from './commandClaimEligibility';
import { isQueuedBefore } from './commandOlderInFlight';
import { followUpAfterCommit } from './commandResultFollowUp';
import { captureException } from './sentry';
import { emitPatchJobFailureAlert } from './patchAlerts';
import type { CommandResultAfterCommit, CommandResultHandler } from './commandResultHandlers';
import { applyOutcomeToPatchStatus, type PatchRowStatus } from './patchOutcomes/statusRule';
import { isPatchOutcome } from './patchOutcomes/outcomeVocabulary';
import type { DispatchDeviceCommandResult } from './dispatchDeviceCommand';
import { patchesLeftOutByDecision, type PatchLeftOutReason } from './patchDecisionLeftOut';
import { installHasPlaceAtClaim } from './patchSiteInstalls';

/**
 * Anything that can run the finalizer's statements: the ambient `db`, or a
 * caller's open transaction handle (the cancel-on-event sweeps terminalise the
 * owning records inside the transaction that cancels the command).
 */
export type PatchFinalizerExecutor = Pick<typeof db, 'select' | 'update' | 'insert'>;

/**
 * Non-terminal `patch_job_results` states. `queued` joins `pending`/`running`
 * here: it is waiting on the DELIVERY clock (the `device_commands` reaper via
 * `deliver_by`) rather than on an agent that already has the work, but it is
 * every bit as unfinished.
 */
export const NON_TERMINAL_RESULT_STATUSES = ['pending', 'running', 'queued'] as const;
type NonTerminalResultStatus = (typeof NON_TERMINAL_RESULT_STATUSES)[number];

function isNonTerminal(status: string): status is NonTerminalResultStatus {
  return (NON_TERMINAL_RESULT_STATUSES as readonly string[]).includes(status);
}

/**
 * A whole-device summary row carries `patch_id = NULL` — it records the
 * device's outcome for the job, not a patch's. It used to carry the nil UUID,
 * which no `patches` row has, so every such insert raised 23503 against a real
 * database; `2026-10-13-100200` made the column nullable (#5128 W3).
 */

/**
 * The agent's install summary, normalised across both result transports.
 *
 * `status` is deliberately the agent-reported enum from `commandResultSchema`,
 * NOT the `device_commands` envelope status — those are two different
 * vocabularies (what the agent claims vs. where the delivery row currently is)
 * and conflating them under a bare `string` is how a `pending`/`cancelled`
 * envelope value could reach the success predicate.
 */
export type PatchCommandOutcome = {
  status: 'completed' | 'failed' | 'timeout';
  exitCode?: number | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: string | null;
};

export type PatchDeviceTerminal =
  /**
   * The agent answered. There is deliberately no null arm here: "no result ever
   * came back" is `kind: 'timeout'`, so a command that is gone and
   * the reaper's execution clock produce the same rows and the same log line
   * instead of two shapes that read differently for the same fact.
   */
  | { kind: 'result'; commandResult: PatchCommandOutcome }
  /** Delivery deadline passed undelivered, or the execution clock ran out. */
  | { kind: 'expired' | 'timeout'; message: string }
  /** User cancel, org move, decommission, claim-time ineligibility. */
  | { kind: 'cancelled'; reason: string }
  /** The next occurrence of the same policy created a fresh job for this device. */
  | { kind: 'superseded'; byJobId: string };

export type ApprovedPatchRef = {
  patchId: string;
  externalId: string | null;
  requiresReboot: boolean;
};

/**
 * What the finalizer needs beyond the rows themselves. The synchronous executor
 * already holds all of it, so it passes it in rather than re-reading the job;
 * every deferred path omits it and the finalizer loads it.
 */
export type PatchDeviceContext = {
  /** When the install ended, for a result that may be recorded later than that. */
  installFinishedAt?: Date | null;
  orgId: string;
  rebootPolicy: string;
  approvedPatches: readonly ApprovedPatchRef[];
};

/**
 * WHICH DOOR IS CALLING — a discriminant, not an optional field.
 *
 * It decides more than where the job context comes from: it decides whether
 * ZERO existing `patch_job_results` rows is legal. Only the synchronous
 * executor may write a device's rows for the first time; a deferred door with
 * no rows is looking at an install that a version before this one sent and whose
 * task still waits for the result, and counting it would move
 * `devices_pending` a second time when that task records the same result.
 *
 * Expressed as a union so that invariant is a compile error to violate rather
 * than a comment a future caller has to notice — this module exists because
 * double-counted patch counters have been expensive here before.
 */
export type PatchFinalizeSource =
  | { kind: 'synchronous'; context: PatchDeviceContext }
  | { kind: 'deferred' };

export const SUPERSEDED_ERROR_MESSAGE = 'superseded_by_next_occurrence';

/**
 * The row of a device its run ended without an install for: the completion check, or the device's own task when it
 * comes too late, writes it. It is the one terminal row a real result may still replace.
 */
export const RUN_STOPPED_BEFORE_DEVICE = 'run_stopped_before_device';

/**
 * The counters of a job when a device WITHOUT a row leaves `devices_pending`. The completion check counts every
 * pending device as failed and empties that counter while tasks of the job may still be waiting for a worker or
 * for their agent; a device that leaves after that takes its place in `devices_failed` back, so that each device
 * is counted once.
 */
export function leavePending(to: 'completed' | 'failed' | 'queued') {
  const { devicesPending: pending, devicesFailed: failed } = patchJobs;
  return {
    devicesPending: sql`GREATEST(${pending} - 1, 0)`,
    devicesFailed: to === 'failed'
      ? sql`CASE WHEN ${pending} > 0 THEN ${failed} + 1 ELSE GREATEST(${failed}, 1) END`
      : sql`CASE WHEN ${pending} > 0 THEN ${failed} ELSE GREATEST(${failed} - 1, 0) END`,
    ...(to === 'completed' ? { devicesCompleted: sql`${patchJobs.devicesCompleted} + 1` } : {}),
    ...(to === 'queued' ? { devicesQueued: sql`${patchJobs.devicesQueued} + 1` } : {}),
  };
}

/** #14129: the error a patch row carries when winget reported success but the app was gone after. */
export const APP_MISSING_AFTER_UPDATE_MESSAGE = 'The app was missing after the update';

// ---------------------------------------------------------------------------
// Claim-time hold: never deliver an install inside a suppression window
// ---------------------------------------------------------------------------

/**
 * #5128 §E predicate 3. Breeze maintenance windows are SUPPRESSION windows, and
 * the scheduler already refuses to target a device inside one — but a queued
 * install can reconnect at any hour, including inside a window opened after it
 * was enqueued. The hold leaves the row `pending` and re-evaluates on the next
 * heartbeat; it never cancels, because the window will close.
 */
export async function installPatchesClaimHold(row: TypeHoldRow): Promise<boolean | ClaimHoldReason> {
  const maintenance = await checkDeviceMaintenanceWindow(row.deviceId);
  if (maintenance.active && maintenance.suppressPatching) return true;
  // An install of a run also needs a place at its site. One that a person sent to
  // a device does not wait for it.
  if (!patchJobIdFromPayload(row.payload)) return false;
  return await installHasPlaceAtClaim(row.id) ? false : 'held_site_installs';
}

// Registered at module load. `commandResultHandlers` imports this module, and
// `agentWs` imports that, so the hold is installed at boot on every process
// that can serve a heartbeat claim.
registerTypeHold('install_patches', installPatchesClaimHold);

// ---------------------------------------------------------------------------
// Result parsing (moved from patchJobExecutor.recordDeviceExecution)
// ---------------------------------------------------------------------------

type ParsedAgentSummary = {
  success?: boolean;
  results?: Array<{
    /** The agent's own patch reference, keyed off `patches.id` server-side —
     *  NOT `patchId`, which the agent never sends. Kept as a fallback. */
    id?: string;
    patchId?: string;
    externalId?: string;
    success?: boolean;
    /** Agent's per-patch outcome: 'installed' | 'failed' | 'rolled_back' |
     *  'skipped' (#6910: nothing to do — already current / no longer offered). */
    status?: string;
    error?: string;
    /** The agent's explanation; for a 'skipped' entry, why it was skipped. */
    message?: string;
    /** 'already_current' | 'already_installed' | 'not_offered' on a 'skipped' entry. */
    skipReason?: string;
    rebootRequired?: boolean;
    /** #14129: what the machine showed after a verified winget install (spec §6.1). */
    outcome?: string;
  }>;
  rebootRequired?: boolean;
  installedCount?: number;
  failedCount?: number;
};

/**
 * Shared per-patch success predicate (#4267, factoring the #4228 gate and the
 * `patch_job_results` row status onto one rule).
 *
 * The Windows agent's `results[]` entries (`patchCommandResultFields` in
 * `agent/internal/heartbeat/heartbeat.go`) carry a
 * `status: 'installed' | 'failed' | 'rolled_back'` field and never emit a
 * boolean `success` — so keying off `entry.success` alone leaves it permanently
 * `undefined` and the caller's `fallback` (the *batch's* overall status) wins
 * for every patch. One failed patch in a 13-patch batch then reads as 13
 * failures.
 */
export function isPatchResultSuccessful(
  entry: { success?: boolean; status?: string } | undefined,
  fallback: boolean,
): boolean {
  if (entry === undefined) return fallback;
  if (typeof entry.success === 'boolean') return entry.success;
  if (entry.status) return entry.status === 'installed' || entry.status === 'rolled_back';
  return fallback;
}

// ---------------------------------------------------------------------------
// The finalizer
// ---------------------------------------------------------------------------

type ExistingResultRow = {
  id: string;
  /** NULL for a whole-device summary row. */
  patchId: string | null;
  status: string;
  errorMessage: string | null;
  rebootRequired: boolean;
};

type RowWrite = {
  /** NULL writes a whole-device summary row. */
  patchId: string | null;
  status: 'completed' | 'failed' | 'skipped';
  exitCode: number | null;
  output: string | null;
  errorMessage: string | null;
  rebootRequired: boolean;
};

/**
 * What the post-commit reboot evaluation needs. Carried OUT of the transaction
 * rather than run inside it: `executeReboot` dispatches a device command of its
 * own, and holding a pooled connection across that is the #1105 conn-hold that
 * starved the pool under worker concurrency.
 */
type PendingRebootEvaluation = {
  installFinishedAt: Date | null;
  patchJobId: string;
  deviceId: string;
  orgId: string;
  rebootPolicy: string;
  approvedPatches: readonly ApprovedPatchRef[];
  parsed: ParsedAgentSummary | null;
  overallSuccess: boolean;
  resultUnparsable: boolean;
};

/**
 * What `emitPatchJobFailureAlert` needs. Populated only for a terminal that is
 * a GENUINE install failure — see the `isGenuineFailure` classification in
 * `applyDeviceTransition` below. `hostname` is deliberately absent: the
 * emitter loads it itself, so this module never pays for the query on every
 * device, only on the ones that actually failed.
 */
type PendingFailureAlert = {
  orgId: string;
  patchJobId: string;
  deviceId: string;
  failedCount: number;
  errorMessage: string | null;
};

export type FinalizePatchJobDeviceInput = {
  patchJobId: string;
  deviceId: string;
  commandId: string;
  /**
   * The command's stored payload, null when its row is gone. It says which
   * patches a claim left out for a later decision (patchDecisionLeftOut.ts);
   * without it a patch the agent never got would take the install's outcome.
   */
  commandPayload: unknown;
  terminal: PatchDeviceTerminal;
  completedAt: Date;
  /** Which door is calling — see `PatchFinalizeSource`. */
  source: PatchFinalizeSource;
  /**
   * A caller's open transaction. The cancel-on-event sweeps terminalise the
   * owning records inside the transaction that cancels the command; when it is
   * absent the finalizer opens its own, so the row writes and the counter move
   * commit together or not at all.
   */
  executor?: PatchFinalizerExecutor;
  /**
   * The outcome is history (services/patchSettledInstalls.ts): write the rows and
   * the counters, and nothing else. No restart is evaluated and no failure alert
   * is raised, and a job this closes ends at `jobEndedAt`, not now.
   */
  recordOnly?: { jobEndedAt: Date };
};

/**
 * Why a call wrote nothing. `job_task_owns` is the normal case of an online
 * device: its own task still waits for the command and records it. Every other
 * one is logged, because the command is final and no row followed it (for
 * `recordOnly`, not when another door closed the rows first).
 */
export type PatchFinalizeMiss = 'no_rows' | 'already_closed' | 'job_not_found' | 'lost_race' | 'job_task_owns';

/** Queues the restart a run owes: `executeReboot`, or a wrapper of it that leaves the push to the caller. */
type QueueReboot = (
  deviceId: string,
  reason: string,
  options: { expectedOrgId: string; windowEndsAt: Date | null; patchJobId: string },
) => Promise<RebootResult>;

export async function finalizePatchJobDevice(
  input: FinalizePatchJobDeviceInput,
): Promise<{ applied: boolean }> {
  const { applied } = await finalizeWithReboot(input, executeReboot);
  return { applied };
}

/**
 * The synchronous door (the per-device patch task) inside a transaction the CALLER holds (#14423): as
 * {@link finalizePatchJobDevice}, but the restart a run owes is written with `deferDelivery` through that
 * transaction, and `afterCommit` pushes it. The caller runs `afterCommit.run()` after its transaction has committed,
 * with no DB context held, and never after a rollback: pushed from inside it, the restart reached the agent before its
 * row was visible, or for a recording that then rolled back, and with a second API process the relay refused it.
 *
 * The push goes through `followUpAfterCommit`, as a result handler's does: it takes a follow-up turn for the agent, so
 * a later send to that agent from this process (a newer restart schedule among them) waits for it, and a push that
 * outlives its turn has expired and gives its row back. A process that dies before the claim leaves the row
 * `pending` for the heartbeat; one that dies between the claim and the write leaves it `sent`, and the retried task
 * gives it back (`releaseStrandedPatchRestart`). `run` never rejects.
 */
export async function finalizePatchJobDeviceDeliveringAfterCommit(
  input: FinalizePatchJobDeviceInput,
): Promise<{ applied: boolean; afterCommit?: CommandResultAfterCommit }> {
  const { applied, deliver } = await finalizeWithReboot(input, (deviceId, reason, options) =>
    executeReboot(deviceId, reason, { ...options, deferDelivery: true }));
  if (!deliver) return { applied };
  const onDelivered = (pushed: DispatchDeviceCommandResult) => {
    // The claim's own checks refused the restart: reported as when it was pushed inside executeReboot.
    if (pushed.ok && pushed.delivery === 'cancelled') {
      reportRebootDispatchFailure(input.deviceId, cancelledCommandError(pushed.cancelReason));
    }
  };
  // The turn is the agent's: read through the caller's transaction, the row's own device.
  const [device] = await db.select({ agentId: devices.agentId }).from(devices).where(eq(devices.id, input.deviceId)).limit(1);
  if (device?.agentId) {
    return {
      applied,
      afterCommit: followUpAfterCommit({ label: 'patchJob.restart.deliver', agentId: device.agentId, deliver, onDelivered }),
    };
  }
  // No agent: no send can reach the device, so there is no order to keep. The push answers `queued_live`.
  return {
    applied,
    afterCommit: {
      kind: 'afterCommit',
      label: 'patchJob.restart.deliver',
      run: async () => {
        try {
          onDelivered(await deliver());
        } catch (err) {
          captureException(err instanceof Error ? err : new Error(String(err)));
        }
      },
    },
  };
}

/**
 * How long after its claim a restart push has certainly ended (#14423). A push writes within the relay's transport
 * deadline or not at all (`FOLLOW_UP_TURN_MS`, 7 s, bounds its turn), and an agent answers `schedule_reboot` as soon
 * as it has scheduled it. A minute leaves room for both.
 */
export const STRANDED_RESTART_AFTER_MS = 60_000;

/** A restart outside a window is sent at most this long after the end of its install. */
export const RESTART_AFTER_INSTALL_LIMIT_MS = 15 * 60_000;
/** An install that ended longer ago restarts no device, not in an open window either, and raises no alert. */
export const OLD_INSTALL_MS = 24 * 60 * 60_000;

/**
 * Gives back to the heartbeat the restart this job owes this device when a push claimed it and never wrote it
 * (#14423): the claim commits `sent` before the socket write, so a process that dies in between leaves a row no
 * heartbeat claims, and the reaper later fails it. Called by the per-device task when it finds the device already
 * recorded, which is how a retried task (after such a death) sees it.
 *
 * The rule: a `schedule_reboot` row for this device that carries this job's id, still `sent`, never answered
 * (no `completed_at`), claimed longer ago than {@link STRANDED_RESTART_AFTER_MS}, whose delivery deadline (when it
 * has one) has not passed, goes back to `pending` with no claim. Same release as a failed push
 * (`releaseClaimedCommandDelivery`), fenced on the claim it read. The heartbeat then claims it, oldest first, with
 * every claim-time check. An agent that did receive it and whose answer was lost receives the same schedule again;
 * it keeps the last schedule it receives, so that only restarts its countdown. For the same reason a newer
 * `schedule_reboot` whose claim has committed stands: this one would replace it (#15086), so it is left to the reaper.
 * One that still waits goes after this one, and one that failed replaced nothing. Runs inside the caller's context.
 */
export async function releaseStrandedPatchRestart(patchJobId: string, deviceId: string): Promise<number> {
  const newer = alias(deviceCommands, 'newer');
  const released = await db
    .update(deviceCommands)
    .set({ status: 'pending', executedAt: null })
    .where(and(
      eq(deviceCommands.deviceId, deviceId),
      eq(deviceCommands.type, 'schedule_reboot'),
      eq(deviceCommands.status, 'sent'),
      isNull(deviceCommands.completedAt),
      sql`${deviceCommands.payload}->>'patchJobId' = ${patchJobId}`,
      lt(deviceCommands.executedAt, new Date(Date.now() - STRANDED_RESTART_AFTER_MS)),
      or(isNull(deviceCommands.deliverBy), gt(deviceCommands.deliverBy, sql`now()`)),
      // Counted, not NOT EXISTS: that could be planned as a join that reads the table when nothing is stranded.
      sql`(SELECT count(*) FROM ${deviceCommands} AS "newer" WHERE ${and(
        eq(newer.deviceId, deviceCommands.deviceId),
        eq(newer.type, 'schedule_reboot'),
        eq(newer.targetRole, deviceCommands.targetRole),
        inArray(newer.status, ['sent', 'completed']),
        isQueuedBefore(deviceCommands, newer),
      )}) = 0`,
    ))
    .returning({ id: deviceCommands.id });
  if (released.length > 0) {
    console.warn('[PatchJobExecutor] a restart claimed but never written was given back to the heartbeat', {
      patchJobId, deviceId, commandIds: released.map(({ id }) => id),
    });
  }
  return released.length;
}

async function finalizeWithReboot(
  input: FinalizePatchJobDeviceInput,
  queueReboot: QueueReboot,
): Promise<{ applied: boolean; deliver?: RebootResult['deliver'] }> {
  const outcome = input.executor
    ? await applyDeviceTransition(input.executor, input)
    : await db.transaction((tx) => applyDeviceTransition(tx as PatchFinalizerExecutor, input));

  // The periodic pass works on what it read earlier: a door that was first is normal there.
  const expected = outcome.miss === 'job_task_owns'
    || (input.recordOnly && (outcome.miss === 'already_closed' || outcome.miss === 'lost_race'));
  if (outcome.miss && !expected) {
    console.warn('[PatchJobFinalizer] a final install command closed no patch result row', {
      patchJobId: input.patchJobId,
      deviceId: input.deviceId,
      commandId: input.commandId,
      terminal: input.terminal.kind,
      reason: outcome.miss,
    });
  }
  if (input.recordOnly) return { applied: outcome.applied };

  // AFTER the write commits, never inside it (#4228 evaluation, #1105 conn-hold).
  // A reboot dispatched from inside the transaction would either hold a pooled
  // connection across a device command, or be rolled back after the agent had
  // already been told to restart.
  const reboot = outcome.reboot ? await evaluateRebootForResult(outcome.reboot, queueReboot) : undefined;

  // Same reasoning as the reboot evaluation above: fire the alert only once
  // the write has actually committed. `emitPatchJobFailureAlert` never throws
  // (alerting must not break finalisation), so no try/catch is needed here.
  if (outcome.failureAlert) await emitPatchJobFailureAlert(outcome.failureAlert);

  return { applied: outcome.applied, deliver: reboot?.deliver };
}

async function jobIsVisible(executor: PatchFinalizerExecutor, patchJobId: string): Promise<boolean> {
  const [job] = await executor.select({ id: patchJobs.id }).from(patchJobs).where(eq(patchJobs.id, patchJobId)).limit(1);
  return job !== undefined;
}

/** Loaded on use: this module is part of every agent transport, and the patch attribute queries are needed for this rare case only. */
async function patchesSentTo(executor: PatchFinalizerExecutor, deviceId: string, payload: unknown): Promise<ApprovedPatchRef[]> {
  const { patchesOfInstall } = await import('./patchInstallRedelivery');
  return patchesOfInstall(executor, deviceId, payload);
}

async function applyDeviceTransition(
  executor: PatchFinalizerExecutor,
  input: FinalizePatchJobDeviceInput,
): Promise<{
  applied: boolean;
  reboot: PendingRebootEvaluation | null;
  failureAlert: PendingFailureAlert | null;
  miss?: PatchFinalizeMiss;
}> {
  const { patchJobId, deviceId, terminal, completedAt, source } = input;

  let existing: ExistingResultRow[] = await executor
    .select({
      id: patchJobResults.id,
      patchId: patchJobResults.patchId,
      status: patchJobResults.status,
      errorMessage: patchJobResults.errorMessage,
      rebootRequired: patchJobResults.rebootRequired,
    })
    .from(patchJobResults)
    .where(and(eq(patchJobResults.jobId, patchJobId), eq(patchJobResults.deviceId, deviceId)));

  // "Not sent" was wrong: here is what the install did. The row is opened again
  // for the first patch of the install. The UPDATE decides between two callers.
  const [stopped] = existing;
  const replacesStopped = terminal.kind === 'result' && existing.length === 1
    && stopped!.patchId === null && stopped!.errorMessage === RUN_STOPPED_BEFORE_DEVICE;
  if (replacesStopped) {
    // A device that moved since: its row went with it, but the job stays behind,
    // where this context cannot see it. The row is not opened for nobody to close.
    if (source.kind === 'deferred' && !(await jobIsVisible(executor, patchJobId))) {
      return { applied: false, reboot: null, failureAlert: null, miss: 'job_not_found' };
    }
    const [first] = source.kind === 'synchronous'
      ? source.context.approvedPatches
      : await patchesSentTo(executor, deviceId, input.commandPayload);
    const reopened = await executor
      .update(patchJobResults)
      .set({ patchId: first?.patchId ?? null, status: 'running', completedAt: null, errorMessage: null })
      .where(and(eq(patchJobResults.id, stopped!.id), eq(patchJobResults.errorMessage, RUN_STOPPED_BEFORE_DEVICE)))
      .returning({ id: patchJobResults.id });
    if (reopened.length === 0) return { applied: false, reboot: null, failureAlert: null, miss: 'lost_race' };
    existing = [{ ...stopped!, patchId: first?.patchId ?? null, status: 'running', errorMessage: null }];
  }

  const active = existing.filter((row) => isNonTerminal(row.status));

  // The double-write fence. Rows exist and every one of them is already
  // terminal ⇒ some other door closed this device first. Return without
  // touching a counter — a second decrement is how `devices_pending` goes
  // negative and the job never finalises.
  if (existing.length > 0 && active.length === 0) {
    return { applied: false, reboot: null, failureAlert: null, miss: 'already_closed' };
  }

  // A deferred door with no rows is looking at an install whose task writes them.
  // See `PatchFinalizeSource`.
  if (source.kind === 'deferred' && active.length === 0) {
    return { applied: false, reboot: null, failureAlert: null, miss: await missOfRowlessDevice(executor, input) };
  }

  // Which counter this device is leaving. A `queued` row was moved out of
  // `devices_pending` into `devices_queued` when it was enqueued, so it must
  // come back out of `devices_queued`.
  const wasQueued = active.some((row) => row.status === 'queued');

  const loaded =
    source.kind === 'synchronous'
      ? source.context
      : await loadDeviceContext(executor, patchJobId, active, terminal, replacesStopped ? { deviceId, payload: input.commandPayload } : null);
  if (!loaded) {
    // No job row: the job was hard-deleted under us, or it belongs to another
    // organization than this context (the device moved after it took the
    // install). Nothing is written here; the settled-install sweep closes the second.
    return { applied: false, reboot: null, failureAlert: null, miss: 'job_not_found' };
  }

  // A patch a claim left out of the command keeps its own reason, whatever became
  // of the install. The claim closed its row already when there was one; a row
  // written since (the hand-off of a running install) or not yet (the job's own
  // task) is closed here.
  const leftOut = patchesLeftOutByDecision(input.commandPayload);
  const wasLeftOut = (patchId: string | null) => patchId !== null && leftOut.has(patchId);
  const leftOutRows = [...leftOut].filter(([patchId]) =>
    active.some((row) => row.patchId === patchId)
    || (source.kind === 'synchronous' && !existing.some((row) => row.patchId === patchId)),
  ).map(([patchId, reason]) => leftOutRow(patchId, reason));
  const context = { ...loaded, approvedPatches: loaded.approvedPatches.filter((p) => !wasLeftOut(p.patchId)) };

  const writes = buildRowWrites(
    terminal,
    context,
    active.filter((row) => !wasLeftOut(row.patchId)),
    leftOut.size > 0,
  );
  writes.rows.push(...leftOutRows);

  const written = await applyRowWrites(executor, patchJobId, deviceId, active, writes.rows, completedAt);

  // THE COUNTER MOVES ONLY IF THIS CALL ACTUALLY WROTE THE ROWS.
  //
  // The read above and the write below are two statements, so two doors can
  // both observe the same non-terminal rows before either commits — a reaper
  // sweep on the worker process and a reconnecting agent's result on the API
  // process, say, which `commandAcceptsAgentResultCondition` deliberately
  // allows to follow a server-side timeout. The per-row UPDATE is fenced on
  // `status IN (pending, running, queued)`, so under READ COMMITTED the loser
  // re-evaluates that predicate after the winner commits and matches zero rows.
  // Gating the counter on that count is what turns the row-level fence into a
  // counter-level one; without it BOTH callers decremented `devices_queued`,
  // and a job could reach 0/0 and report `completed` while another device was
  // still genuinely waiting to reconnect (OD-9).
  if (writes.rows.length > 0 && written === 0) {
    return { applied: false, reboot: null, failureAlert: null, miss: 'lost_race' };
  }

  const counters = existing.length === 0
    ? leavePending(writes.countsAsCompleted ? 'completed' : 'failed')
    : {
        ...(writes.countsAsCompleted
          ? { devicesCompleted: sql`${patchJobs.devicesCompleted} + 1` }
          : { devicesFailed: sql`${patchJobs.devicesFailed} + 1` }),
        ...(wasQueued
          ? { devicesQueued: sql`${patchJobs.devicesQueued} - 1` }
          : replacesStopped
            // Recorded as not sent, it is counted as failed: out of there, or no move.
            ? { devicesFailed: writes.countsAsCompleted ? sql`GREATEST(${patchJobs.devicesFailed} - 1, 0)` : sql`${patchJobs.devicesFailed}` }
            : { devicesPending: sql`GREATEST(${patchJobs.devicesPending} - 1, 0)` }),
      };
  await executor.update(patchJobs).set(counters).where(eq(patchJobs.id, patchJobId));

  await checkAndFinalizeJob(patchJobId, executor, { endedAt: input.recordOnly?.jobEndedAt });

  // A GENUINE install failure — the alert-worthy subset of "not completed".
  // Deliberately narrower than `!writes.countsAsCompleted`: that is also false
  // for `expired` (the device never got the command — it did not fail an
  // install, #5128 W3) and would over-fire there if used directly. `timeout`
  // (the execution clock ran out on a device that WAS running the command) is
  // a genuine failure; `cancelled`/`superseded` are not failures at all.
  // Nobody is alerted today about an install that ended last week.
  const endedAt = context.installFinishedAt?.getTime();
  const endedLongAgo = endedAt !== undefined && Date.now() - endedAt > OLD_INSTALL_MS;
  const isGenuineFailure = !endedLongAgo
    && ((terminal.kind === 'result' && !writes.countsAsCompleted) || terminal.kind === 'timeout');

  const failedRows = writes.rows.filter((row) => row.status === 'failed');
  const firstFailedRow = failedRows[0];

  return {
    applied: true,
    // Reboot evaluation is a property of what actually INSTALLED, so it only
    // runs when the agent actually reported (#4228). An expired / cancelled /
    // superseded device installed nothing.
    reboot:
      terminal.kind === 'result'
        ? {
            patchJobId,
            deviceId,
            orgId: context.orgId,
            rebootPolicy: context.rebootPolicy,
            installFinishedAt: context.installFinishedAt ?? null,
            approvedPatches: context.approvedPatches,
            parsed: writes.parsed,
            overallSuccess: writes.countsAsCompleted,
            resultUnparsable: writes.resultUnparsable,
          }
        : null,
    failureAlert: isGenuineFailure
      ? {
          orgId: context.orgId,
          patchJobId,
          deviceId,
          // "1 when only a summary row" falls out of the same filter: a
          // summary row (patchId null) carrying `status: 'failed'` is exactly
          // one row.
          failedCount: failedRows.length,
          errorMessage: firstFailedRow?.errorMessage ?? null,
        }
      : null,
  };
}

/**
 * How long the task of an online device can still be the one to record it, in a
 * version before this one: it waits for the result for 30 minutes, and some slack.
 * Remove when no such version can run beside this one.
 */
const JOB_TASK_OWNS_MS = 35 * 60_000;

/**
 * A deferred door found no rows. While the command is young that is an online
 * device whose own task still waits, in a version before this one; `devices_pending`
 * cannot say so, because that version's completion check clears it meanwhile.
 */
async function missOfRowlessDevice(
  executor: PatchFinalizerExecutor,
  { patchJobId, commandId }: FinalizePatchJobDeviceInput,
): Promise<PatchFinalizeMiss> {
  const taskOwnsSince = new Date(Date.now() - JOB_TASK_OWNS_MS).toISOString();
  const [job] = await executor
    .select({
      taskOwns: sql<boolean>`EXISTS (SELECT 1 FROM ${deviceCommands} WHERE ${deviceCommands.id} = ${commandId} AND ${deviceCommands.createdAt} > ${taskOwnsSince}::timestamp)`,
    })
    .from(patchJobs)
    .where(eq(patchJobs.id, patchJobId))
    .limit(1);
  if (!job) return 'job_not_found';
  return job.taskOwns ? 'job_task_owns' : 'no_rows';
}

/**
 * Loads the job context for a DEFERRED terminal, where the caller has only the
 * command. The approved set comes from the rows the executor wrote when it
 * queued the install — re-resolving approvals days later could return a
 * different set than the one the device was actually handed.
 */
async function loadDeviceContext(
  executor: PatchFinalizerExecutor,
  patchJobId: string,
  active: ExistingResultRow[],
  terminal: PatchDeviceTerminal,
  /** The command, for a device that has no rows to read the patches from. */
  sent: { deviceId: string; payload: unknown } | null,
): Promise<PatchDeviceContext | null> {
  const [job] = await executor
    .select({ orgId: patchJobs.orgId, targets: patchJobs.targets })
    .from(patchJobs)
    .where(eq(patchJobs.id, patchJobId))
    .limit(1);
  if (!job) return null;

  const rebootPolicy =
    (job.targets as { deployment?: { rebootPolicy?: string } } | null)?.deployment?.rebootPolicy ??
    'if_required';

  if (sent) return { orgId: job.orgId, rebootPolicy, approvedPatches: await patchesSentTo(executor, sent.deviceId, sent.payload) };

  const patchIds = active
    .map((row) => row.patchId)
    .filter((id): id is string => id !== null);

  // externalId is only needed to match the agent's per-patch entries, so the
  // join is skipped entirely for the terminals that carry no agent payload.
  let externalIds = new Map<string, string | null>();
  if (terminal.kind === 'result' && patchIds.length > 0) {
    const rows = await executor
      .select({ id: patches.id, externalId: patches.externalId })
      .from(patches)
      .where(inArray(patches.id, patchIds));
    externalIds = new Map(rows.map((r) => [r.id, r.externalId ?? null]));
  }

  return {
    orgId: job.orgId,
    rebootPolicy,
    approvedPatches: active
      .filter((row): row is ExistingResultRow & { patchId: string } => row.patchId !== null)
      .map((row) => ({
        patchId: row.patchId,
        externalId: externalIds.get(row.patchId) ?? null,
        requiresReboot: row.rebootRequired,
      })),
  };
}

function leftOutRow(patchId: string, reason: PatchLeftOutReason): RowWrite {
  return { patchId, status: 'skipped', exitCode: null, output: null, errorMessage: reason, rebootRequired: false };
}

/** `othersRecorded`: the device has rows for patches left out, so it needs no summary row when nothing else is left. */
function buildRowWrites(
  terminal: PatchDeviceTerminal,
  context: PatchDeviceContext,
  active: ExistingResultRow[],
  othersRecorded: boolean,
): {
  rows: RowWrite[];
  countsAsCompleted: boolean;
  parsed: ParsedAgentSummary | null;
  resultUnparsable: boolean;
} {
  if (terminal.kind !== 'result') {
    // A device that never ran is `failed` when the work was lost to a deadline
    // and `skipped` when a human (or the scheduler) took it away. `skipped`
    // counts toward devicesCompleted, matching markDeviceSkipped.
    const isSkip = terminal.kind === 'cancelled' || terminal.kind === 'superseded';
    const status = isSkip ? ('skipped' as const) : ('failed' as const);
    const errorMessage =
      terminal.kind === 'cancelled'
        ? terminal.reason
        : terminal.kind === 'superseded'
          ? SUPERSEDED_ERROR_MESSAGE
          : terminal.message;

    // Rows the queue path already wrote win, so a queued device's per-patch rows
    // are updated in place. Otherwise the approved set the synchronous caller
    // handed us still gives one row per patch, not a single summary. The summary row is the last resort, matching
    // markDeviceSkipped for a device with no approved set at all.
    const targets =
      active.length > 0
        ? active.map((row) => ({ patchId: row.patchId, rebootRequired: row.rebootRequired }))
        : context.approvedPatches.length > 0
          ? context.approvedPatches.map((p) => ({
              patchId: p.patchId,
              rebootRequired: p.requiresReboot,
            }))
          : othersRecorded
            ? []
            : [{ patchId: null, rebootRequired: false }];

    return {
      rows: targets.map((t) => ({
        patchId: t.patchId,
        status,
        exitCode: null,
        output: null,
        errorMessage,
        rebootRequired: t.rebootRequired,
      })),
      countsAsCompleted: isSkip,
      parsed: null,
      resultUnparsable: false,
    };
  }

  const commandResult = terminal.commandResult;

  // A well-formed agent ALWAYS emits the install summary as JSON
  // (`executePatchInstallCommand` marshals it on both the success and the
  // failure return), so unparsable stdout is an anomaly, not a shrug. It is
  // also load-bearing since #4228: the reboot decision is read out of this
  // payload, so a parse failure is the one way a genuine partial success can
  // still look like "nothing installed". It must leave a trail.
  let parsed: ParsedAgentSummary | null = null;
  let resultUnparsable = false;
  if (commandResult?.stdout) {
    try {
      parsed = JSON.parse(commandResult.stdout) as ParsedAgentSummary;
    } catch (err) {
      resultUnparsable = true;
      console.warn(`[PatchJobFinalizer] unparsable patch result stdout: ${String(err)}`);
      captureException(new Error('[PatchJobFinalizer] unparsable patch install result'));
    }
  }

  const overallSuccess =
    commandResult?.status === 'completed' &&
    (parsed?.success ?? true) &&
    (typeof commandResult?.exitCode !== 'number' || commandResult.exitCode === 0);

  let outcomeChangedStatus = false;
  const rows: RowWrite[] = context.approvedPatches.map((patch) => {
    // The agent echoes the id back as `id` (mirroring the `patches.id` this job
    // sent it), not `patchId` — matching on `r.patchId` alone would always be
    // undefined and silently degrade to the `externalId` branch (#4267).
    const perPatch = parsed?.results?.find(
      (r) =>
        r.id === patch.patchId ||
        r.patchId === patch.patchId ||
        (patch.externalId !== null && r.externalId === patch.externalId),
    );

    // Per-patch status, not the batch aggregate (#4267): a batch with one
    // failure among twelve successes records twelve `completed` rows and one
    // `failed` row, not thirteen `failed` rows.
    const patchSuccess = isPatchResultSuccessful(perPatch, overallSuccess);

    // #6910: the agent had nothing to do (winget 0x8A15002B "no applicable
    // upgrade", or a WUA update superseded between scan and install). Not a
    // failure — it never feeds the alert's failedCount — but recorded as a
    // visible `skipped` row carrying the agent's reason, never dropped.
    const wingetStatus: PatchRowStatus = !commandResult
      ? 'failed'
      : perPatch?.status === 'skipped'
        ? 'skipped'
        : patchSuccess
          ? 'installed'
          : 'failed';
    // #14129 (spec §7.3): what the machine shows overrides what winget said,
    // in one rule. Only an agent that verified reports an outcome.
    const outcome = commandResult && isPatchOutcome(perPatch?.outcome) ? perPatch.outcome : undefined;
    const status = applyOutcomeToPatchStatus(wingetStatus, outcome);
    if (status !== wingetStatus) outcomeChangedStatus = true;

    if (status === 'skipped') {
      return {
        patchId: patch.patchId,
        status: 'skipped' as const,
        exitCode: commandResult?.exitCode ?? null,
        output: perPatch?.message ?? null,
        errorMessage: perPatch?.message ?? `Skipped (${perPatch?.skipReason ?? 'nothing to install'})`,
        rebootRequired: false,
      };
    }

    return {
      patchId: patch.patchId,
      status: status === 'installed' ? ('completed' as const) : ('failed' as const),
      exitCode: commandResult?.exitCode ?? null,
      output: perPatch?.error ?? commandResult?.stdout?.substring(0, 2000) ?? null,
      errorMessage: !commandResult
        ? 'Command timed out'
        : status === 'failed'
          ? (outcome === 'missing'
              ? (perPatch?.error ?? APP_MISSING_AFTER_UPDATE_MESSAGE)
              : (perPatch?.error ?? commandResult?.error ?? commandResult?.stderr ?? null))
          : null,
      rebootRequired: perPatch?.rebootRequired ?? patch.requiresReboot,
    };
  });

  // Any leftover non-terminal row whose patch is not in the approved set (a
  // summary row, or a patch dropped from the set) still has to be closed, or
  // the job would never reach zero.
  const covered = new Set(rows.map((r) => r.patchId));
  for (const row of active) {
    if (covered.has(row.patchId)) continue;
    rows.push({
      patchId: row.patchId,
      status: overallSuccess ? 'completed' : 'failed',
      exitCode: commandResult?.exitCode ?? null,
      output: null,
      errorMessage: overallSuccess ? null : (commandResult?.error ?? 'Command timed out'),
      rebootRequired: row.rebootRequired,
    });
  }

  // When an outcome moved a patch across failed / not failed, the device's
  // count follows its rows (spec §7.3: the counters follow the rule).
  const countsAsCompleted = outcomeChangedStatus
    ? commandResult?.status === 'completed' && rows.every((row) => row.status !== 'failed')
    : overallSuccess;

  return { rows, countsAsCompleted, parsed, resultUnparsable };
}

/**
 * Writes each per-patch outcome, updating the row the queue path already wrote
 * when there is one and inserting otherwise, and returns HOW MANY rows it
 * actually wrote.
 *
 * The count is the caller's counter fence. The UPDATE is compare-and-swapped on
 * the row still being non-terminal, so a finaliser that lost the race to
 * another door matches zero rows here — and the caller must not move a
 * `patch_jobs` counter on the strength of a write that did not happen. This is
 * the same "increment by the actual count, not by 1" rule
 * `reapStalePatchJobResults` already follows.
 */
async function applyRowWrites(
  executor: PatchFinalizerExecutor,
  patchJobId: string,
  deviceId: string,
  active: ExistingResultRow[],
  rows: RowWrite[],
  completedAt: Date,
): Promise<number> {
  const byPatchId = new Map(active.map((row) => [row.patchId, row]));
  let written = 0;

  for (const write of rows) {
    const existingRow = byPatchId.get(write.patchId);
    if (existingRow) {
      const updated = await executor
        .update(patchJobResults)
        .set({
          status: write.status,
          completedAt,
          exitCode: write.exitCode,
          output: write.output,
          errorMessage: write.errorMessage,
          rebootRequired: write.rebootRequired,
        })
        .where(
          and(
            eq(patchJobResults.id, existingRow.id),
            inArray(patchJobResults.status, [...NON_TERMINAL_RESULT_STATUSES]),
          ),
        )
        .returning({ id: patchJobResults.id });
      written += updated.length;
      continue;
    }

    await executor.insert(patchJobResults).values({
      jobId: patchJobId,
      deviceId,
      patchId: write.patchId,
      status: write.status,
      startedAt: new Date(),
      completedAt,
      exitCode: write.exitCode,
      output: write.output,
      errorMessage: write.errorMessage,
      rebootRequired: write.rebootRequired,
    });
    written += 1;
  }

  return written;
}

async function evaluateRebootForResult(params: {
  patchJobId: string;
  deviceId: string;
  orgId: string;
  rebootPolicy: string;
  approvedPatches: readonly ApprovedPatchRef[];
  parsed: ParsedAgentSummary | null;
  overallSuccess: boolean;
  resultUnparsable: boolean;
  installFinishedAt: Date | null;
}, queueReboot: QueueReboot): Promise<Pick<RebootResult, 'deliver'> | void> {
  const { patchJobId, deviceId, orgId, rebootPolicy, approvedPatches, parsed, overallSuccess } =
    params;

  // Did the run actually change anything on the device? Deliberately NOT
  // `overallSuccess`: the agent returns Status "failed" / exit 1 the moment ONE
  // patch in the batch fails, while the other twelve are installed and pending a
  // reboot (#4228).
  const installedCount = parsed?.installedCount;
  const anyPatchInstalled =
    (typeof installedCount === 'number' && installedCount > 0) ||
    (parsed?.results?.some((r) => isPatchResultSuccessful(r, false)) ?? false);

  // The agent ORs `rebootRequired` across every SUCCESSFUL install, so a partial
  // failure still carries an accurate value — use it verbatim, including a
  // reported `false`. The fallback only covers a result we could not parse at
  // all: reading the static flags off the approved set assumes every one of them
  // installed, which is only sound for a success-shaped run.
  const anyRebootRequired =
    parsed?.rebootRequired ??
    (overallSuccess ? approvedPatches.some((p) => p.requiresReboot) : false);

  const rebootLog = `[PatchJobExecutor] job ${patchJobId} device ${deviceId} reboot policy "${rebootPolicy}"`;

  if (!overallSuccess && !anyPatchInstalled) {
    // Say which of the two it is. "No patch installed" is a fact when the agent
    // told us so; when its output was unparsable it is an assumption, and an
    // operator chasing a device that did not reboot needs to tell them apart.
    console.log(
      `${rebootLog}: not evaluated — ${
        params.resultUnparsable
          ? 'result unparsable, cannot confirm any install (see prior warning)'
          : 'no patch installed successfully'
      } (rebootRequired=${anyRebootRequired})`,
    );
    return;
  }

  const rebootEval = await evaluateRebootPolicy(deviceId, rebootPolicy, anyRebootRequired);
  if (!rebootEval.shouldReboot) {
    console.log(
      `${rebootLog}: no reboot — ${rebootEval.reason}${rebootEval.deferred ? ' (deferred)' : ''}`,
    );
    return;
  }

  // A restart follows its install or an open window. One owed by an install that
  // ended long ago would hit a user in the middle of the day: staff see it on
  // the job instead, and the device keeps reporting its pending restart.
  // Known limit: a result the agent itself reports says nothing about when the
  // install ended, so a device that was cut off right after it is asked to
  // restart when it is back.
  const finishedAt = params.installFinishedAt?.getTime();
  const restartLimitMs = rebootEval.windowEndsAt === null ? RESTART_AFTER_INSTALL_LIMIT_MS : OLD_INSTALL_MS;
  if (finishedAt !== undefined && Date.now() - finishedAt > restartLimitMs) {
    console.warn(`${rebootLog}: restart not sent — the install ended more than ${restartLimitMs / 60_000} minutes ago`);
    try {
      await withSystemDbAccessContextIsolated(() =>
        setPatchRestartHoldReason({ patchJobId, deviceId, reason: 'install_recorded_late' }));
    } catch (err) {
      // As for the held restart below: the finalize must not fail with it.
      console.warn(`[PatchJobExecutor] could not record the held restart for job ${patchJobId} device ${deviceId}: ${String(err)}`);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
    return;
  }

  // No delay passed: executeReboot resolves it from the device's effective patch
  // policy (#3197). It used to default to 5 minutes, which reached none of the
  // agent's warning thresholds, so the user got no notice.
  const rebootResult = await queueReboot(deviceId, rebootEval.reason, {
    expectedOrgId: orgId,
    // #3207: a reboot fired inside a maintenance window may not be postponed
    // past the close of that window. Null for every other policy.
    windowEndsAt: rebootEval.windowEndsAt,
    // #13202: the agent's BitLocker report on this restart is recorded on the job.
    patchJobId,
  });
  const partialSuffix = overallSuccess
    ? ''
    : ' (job partially failed; successfully installed patches still require a reboot)';
  if (!rebootResult.success && rebootResult.refusal === 'bitlocker_agent_too_old') {
    // #13202: the device's patch policy suspends BitLocker before restarts and
    // its agent is too old to, so the restart was not sent. An expected
    // outcome until the agent updates, not a fault: no tracker event. The job
    // records it (reason + one audit entry, in their own transaction: the
    // finalizer's has committed before any restart is evaluated). A failure
    // to record it must not fail the finalize that already committed.
    console.log(
      `${rebootLog}: restart not sent — the agent is too old to suspend BitLocker as the patch policy requires`,
    );
    try {
      await recordPatchRestartNotSent({
        patchJobId,
        deviceId,
        orgId,
        agentVersion: rebootResult.bitlockerAgent?.agentVersion ?? null,
        minAgentVersion: rebootResult.bitlockerAgent?.minAgentVersion ?? null,
      });
    } catch (err) {
      console.warn(
        `[PatchJobExecutor] could not record the held restart for job ${patchJobId} device ${deviceId}: ${String(err)}`,
      );
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
    return;
  }
  if (!rebootResult.success) {
    reportRebootDispatchFailure(deviceId, rebootResult.error);
    return;
  }
  console.log(
    `${rebootLog}: scheduled reboot in ${rebootResult.delayMinutes}m — ${rebootEval.reason}${partialSuffix}`,
  );
  return { deliver: rebootResult.deliver };
}

function reportRebootDispatchFailure(deviceId: string, error: string | undefined): void {
  // captureException, not just a console line: a failure here leaves the
  // device patched but never restarted while the job still records success.
  const message = `[PatchJobExecutor] reboot dispatch failed for device ${deviceId}: ${error}`;
  console.warn(message);
  captureException(new Error(message));
}

/**
 * Terminalises the job once nothing is outstanding.
 *
 * #5128 W3: `devices_queued` joins `devices_pending` in the guard. A job with a
 * device still waiting to reconnect is NOT finished, and calling it `completed`
 * would report unfinished patching as done (OD-9). Lives here rather than in
 * `patchJobExecutor` so the deferred paths can reach it without importing the
 * BullMQ workers.
 */
export async function checkAndFinalizeJob(
  patchJobId: string,
  executor: PatchFinalizerExecutor = db,
  /** `endedAt`: for a job closed after the fact. Kept between the job's start and now. */
  { endedAt }: { endedAt?: Date } = {},
): Promise<void> {
  const [job] = await executor
    .select({
      status: patchJobs.status,
      devicesPending: patchJobs.devicesPending,
      devicesQueued: patchJobs.devicesQueued,
      devicesFailed: patchJobs.devicesFailed,
      startedAt: patchJobs.startedAt,
      createdAt: patchJobs.createdAt,
    })
    .from(patchJobs)
    .where(eq(patchJobs.id, patchJobId))
    .limit(1);

  if (!job) return;
  if (job.devicesPending > 0) return;
  if ((job.devicesQueued ?? 0) > 0) return;
  // The completion check failed the job for devices that were still at work, and
  // the last of them has succeeded.
  const failedForNobody = job.status === 'failed' && job.devicesFailed === 0;
  if (job.status !== 'running' && !failedForNobody) return;

  const finalStatus = job.devicesFailed > 0 ? 'failed' : 'completed';
  let completedAt = new Date();
  if (endedAt) {
    // Never read back from patch_job_results: it has no index on job_id.
    const startedAt = job.startedAt ?? job.createdAt;
    completedAt = new Date(Math.min(completedAt.getTime(), Math.max(startedAt.getTime(), endedAt.getTime())));
  }
  await executor
    .update(patchJobs)
    .set({ status: finalStatus, completedAt })
    .where(and(eq(patchJobs.id, patchJobId), eq(patchJobs.status, job.status)));
}

// ---------------------------------------------------------------------------
// Entry points for the deferred doors
// ---------------------------------------------------------------------------

/** Reads a `patchJobId` out of an arbitrary command payload, or null. */
export function patchJobIdFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const value = (payload as Record<string, unknown>).patchJobId;
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/**
 * A claim delivers an install without some of its patches: their waiting result
 * rows are `skipped` with the reason, in the claim's transaction. The device
 * itself still waits for the rest, so no counter moves here; the terminal that
 * closes the device does that. No rows (the job's own task has yet to write
 * them): the finalizer reads the same record from the command.
 */
export async function recordPatchesLeftOutByDecision(params: {
  deviceId: string;
  payload: Readonly<Record<string, unknown>>;
  completedAt: Date;
  executor: PatchFinalizerExecutor;
}): Promise<void> {
  const patchJobId = patchJobIdFromPayload(params.payload);
  if (!patchJobId) return;
  const byReason = new Map<PatchLeftOutReason, string[]>();
  for (const [patchId, reason] of patchesLeftOutByDecision(params.payload)) {
    byReason.set(reason, [...(byReason.get(reason) ?? []), patchId]);
  }
  for (const [reason, patchIds] of byReason) {
    await params.executor
      .update(patchJobResults)
      .set({ status: 'skipped', completedAt: params.completedAt, errorMessage: reason, rebootRequired: false })
      .where(and(
        eq(patchJobResults.jobId, patchJobId),
        eq(patchJobResults.deviceId, params.deviceId),
        inArray(patchJobResults.patchId, patchIds),
        inArray(patchJobResults.status, [...NON_TERMINAL_RESULT_STATUSES]),
      ));
  }
}

/**
 * Finalise the patch device that owns `commandId`.
 *
 * The reaper and the cancel propagator hold a command, not a device: neither
 * `propagateTimedOutDeviceCommand` nor `propagateCancelledDeviceCommand` is
 * given a device id, and the `install_patches` payload does not carry one
 * either (it is addressed BY the row). So the device is read back off the
 * command row — a primary-key lookup, and only for commands that actually carry
 * a `patchJobId`.
 */
export async function finalizePatchDeviceForCommand(params: {
  commandId: string;
  payload: unknown;
  terminal: PatchDeviceTerminal;
  completedAt: Date;
  executor?: PatchFinalizerExecutor;
}): Promise<{ applied: boolean }> {
  const patchJobId = patchJobIdFromPayload(params.payload);
  if (!patchJobId) return { applied: false };

  const executor: PatchFinalizerExecutor = params.executor ?? db;
  const [row] = await executor
    .select({ deviceId: deviceCommands.deviceId, type: deviceCommands.type })
    .from(deviceCommands)
    .where(eq(deviceCommands.id, params.commandId))
    .limit(1);
  if (!row?.deviceId) return { applied: false };
  // Only an install closes the device out. A patch job's restart
  // (`schedule_reboot`, #13202) carries the job id too, and its timeout or
  // cancel must not reach the install's rows.
  if (row.type !== 'install_patches') return { applied: false };

  return finalizePatchJobDevice({
    patchJobId,
    deviceId: row.deviceId,
    commandId: params.commandId,
    commandPayload: params.payload,
    terminal: params.terminal,
    completedAt: params.completedAt,
    source: { kind: 'deferred' },
    executor,
  });
}

/**
 * `install_patches` result handler for BOTH agent transports. Registered in
 * `commandResultHandlers`, so a result that arrives days after the per-device
 * BullMQ task exited still closes the device out.
 */
export const handleInstallPatchesResult: CommandResultHandler = async ({
  agentId,
  command,
  commandId,
  result,
  resolvedDeviceId,
  stdout,
}) => {
  const patchJobId = patchJobIdFromPayload(command.payload);
  if (!patchJobId) {
    // Not of a patch job, so there is nothing to record here.
    return;
  }

  const { deliver } = await finalizeWithReboot({
    patchJobId,
    deviceId: resolvedDeviceId,
    commandId,
    commandPayload: command.payload,
    terminal: {
      kind: 'result',
      commandResult: {
        status: result.status,
        exitCode: result.exitCode ?? null,
        stdout: stdout ?? result.stdout ?? null,
        stderr: result.stderr ?? null,
        error: result.error ?? null,
      },
    },
    completedAt: new Date(),
    source: { kind: 'deferred' },
  }, (deviceId, reason, options) =>
    // #14401: the transport's transaction is still open here. The row commits with it, and the push follows.
    executeReboot(deviceId, reason, { ...options, deferDelivery: true }));
  return followUpAfterCommit({
    label: 'commandResult.patchReboot.deliver',
    agentId,
    deliver,
    onDelivered: (pushed) => {
      // The claim's own checks refused the restart: reported as when it was pushed inside executeReboot.
      if (pushed.ok && pushed.delivery === 'cancelled') {
        reportRebootDispatchFailure(resolvedDeviceId, cancelledCommandError(pushed.cancelReason));
      }
    },
  });
};
