/**
 * Patch Job Executor
 *
 * Two BullMQ queues:
 *   - patch-jobs:        orchestration (pick up job, fan out to devices)
 *   - patch-job-devices: per-device execution (resolve patches, send the install)
 *
 * A device's job ends when its install is sent. The device is closed by what
 * ends the install command: the agent's result, the stale command reaper or a
 * cancel (services/patchJobFinalizer.ts). How many installs run at once is a
 * matter of the site (services/patchSiteInstalls.ts), not of the workers: a
 * device without a free place waits, without a job, until jobs/patchRunTurns.ts
 * gives it its turn.
 */

import { DelayedError, Queue, Worker, Job } from 'bullmq';
import { z } from 'zod';
import * as dbModule from '../db';
import {
  patchJobs,
  patchJobResults,
  patches,
  patchPolicies,
  devices,
  devicePatches,
  deviceCommands,
} from '../db/schema';
import { eq, and, max, ne, or, sql, inArray } from 'drizzle-orm';
import { getBullMQConnection } from '../services/redis';
import { isReusableState } from '../services/bullmqUtils';
import {
  coerceAppRuleList,
  type CategoryRule,
  type PolicyAppRule,
  type RingConfig,
} from '../services/patchApprovalEvaluator';
import { ringFeatureUpdatesSchema, DEFAULT_RING_FEATURE_UPDATES, type RingFeatureUpdates } from '@breeze/shared/validators';
// W02 (#5748): the DB-facing resolver moved to patchEligibility.ts. A job
// without `patches.patchIds` resolves exactly as before (golden-fixture parity
// test there); one with it narrows to those patches, under the device's live
// evaluation config.
import {
  resolveApprovedPatchesForDevice,
  whyNoPendingPatchInstalls,
  resolveDevicePatchEvaluation,
} from '../services/patchEligibility';
import { requestedPatchIdsSchema } from '../services/patchJobRequestedPatchIds';
import { readSnapshotRingSwitches } from '../services/patchJobSnapshot';
import { dispatchDeviceCommand, type DispatchDeviceCommandResult } from '../services/dispatchDeviceCommand';
import { findEarlierPatchInstall, lockPatchJobDevice, lockPatchRun } from '../services/patchInstallRedelivery';
import { devicePatchPolicyIs, isScheduledOccurrence, patchRunPolicyStands, patchRunTime } from '../services/patchRunPolicy';
import type { CommandResultAfterCommit } from '../services/commandResultHandlers';
import {
  deliveryTtlMs,
  type OfflinePolicy,
} from '../services/commandOfflinePolicy';
import { nextOccurrenceFromTargets, patchRunEndsAt, SITE_PLACE_KEY, takeInstallPlace } from '../services/patchSiteInstalls';
import {
  checkAndFinalizeJob,
  finalizePatchJobDevice,
  finalizePatchJobDeviceDeliveringAfterCommit,
  leavePending,
  NON_TERMINAL_RESULT_STATUSES,
  releaseStrandedPatchRestart,
  RUN_STOPPED_BEFORE_DEVICE,
  type ApprovedPatchRef,
  type PatchDeviceContext,
  type PatchDeviceTerminal,
} from '../services/patchJobFinalizer';
import { cancelDeviceCommands } from '../services/commandCancelPropagation';
import { checkDeviceMaintenanceWindow } from '../services/featureConfigResolver';
import { PG_UUID_REGEX } from '../utils/uuid';
import { ALL_PATCHES_LEFT_OUT_BY_DECISION, leftOutReasonOf, patchesLeftOutByDecision, type PatchLeftOutReason } from '../services/patchDecisionLeftOut';
import { captureException } from '../services/sentry';
import { RING_UNAVAILABLE_SKIP_REASON } from '../services/updateRingQueuedWork';

/** Job-history skip reason: every pending update was left to a vendor lane (#11243). Web label: patchJobDetail.skipReasons. */
const ALL_MANAGED_BY_VENDOR_SKIP_REASON = 'all_managed_by_vendor_updates';
/** Job-history skip reason: the job names its patches, and none of them is eligible on this device. */
const REQUESTED_PATCHES_NOT_ELIGIBLE_SKIP_REASON = 'requested_patches_not_eligible';
/** Job-history skip reason: the job's `patches.patchIds` is present but not a non-empty list of UUIDs. */
const INVALID_PATCH_IDS_SKIP_REASON = 'invalid_patch_ids';
/** Job-history skip reasons of a run that ended without an install for the device. */
const RUN_NOT_STARTED_IN_TIME = 'run_not_started_in_time';
/** Job-history skip reason: a run that started late found patching held back on the device. */
const PATCHING_HELD_SKIP_REASON = 'maintenance_window';
/** Job-history skip reason: the run started late, or the device waited for its turn, and the run's policy no longer reaches it. */
const POLICY_NO_LONGER_APPLIES = 'policy_no_longer_applies';
import {
  buildRestorePointRequest,
  discardRestorePointRequest,
  linkRestorePointCommand,
  restorePointPayloadField,
} from '../services/restorePointRequest';
import { attachWorkerObservability } from './workerObservability';
import { buildInstallPatchesPayload, type InstallPayloadRefusal } from '../services/patchOutcomes/installPayload';

// A job that names its patches (`patches.patchIds`, written by the AI tool
// `manage_patches` action `install`); the schema is shared with the delivery
// revalidation (services/installPatchesRevalidation.ts).
const jobPatchIdsSchema = requestedPatchIdsSchema;

// Strict shape for one patches.categoryRules entry as stored in the job JSONB.
// Matches the evaluator's CategoryRule: severityFilter is the legacy stored
// alias for autoApproveSeverities (pre-2026-08 snapshots), both read-only here.
// zod strips undeclared keys, so a field missing here is silently off in jobs
// (#12626); patchJobExecutor.categoryRules.test.ts guards the field list.
export const jobCategoryRuleSchema = z.object({
  category: z.string().min(1),
  autoApprove: z.boolean(),
  autoApproveSeverities: z.array(z.string()).optional(),
  severityFilter: z.array(z.string()).optional(),
  // A present non-boolean fails the parse, and the caller turns the rule into a deny.
  autoApproveUnrated: z.boolean().optional(),
  deferralDaysOverride: z.number().int().min(0).nullable().optional(),
});

/**
 * Parse one stored job-JSONB ring category list (`categories` / `excludeCategories`).
 * Returns:
 *  - `undefined` when the field is absent (legacy job → no category filtering),
 *  - `string[]` (blanks dropped) when the value is a valid array of strings, or
 *  - `null` when present-but-malformed (a non-array, or an array containing a
 *    non-string entry).
 *
 * A malformed value must NOT be silently coerced to "no filter": dropping a
 * `categories` allowlist would widen to "install every category" and dropping an
 * `excludeCategories` denylist would let an excluded category into the install
 * set — the same widen-past-admin-intent hazard the `sources` handler guards
 * against. Callers fail closed (skip the device) on `null`. An empty array is
 * valid and means "no filter" (the schema default), unlike `sources` where an
 * empty set means "install nothing". (#2117)
 */
export function parseJobCategoryList(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  if (value.some((v) => typeof v !== 'string')) return null;
  return (value as string[]).filter((v) => v.length > 0);
}

/**
 * Parse an app-rule list from a job snapshot key (`apps` — policy rules — or
 * `ringAppRules` — ring rules, #8184). Absent → undefined (a job from before
 * that key existed). Present but not an array → undefined, loudly; the caller
 * skips the device for either key. Entries go through `coerceAppRuleList`: malformed but
 * identifiable rules become `block` (dropping a restriction would widen
 * install scope); entries with no usable identity are dropped, loudly.
 */
export function parseJobAppRules(
  value: unknown,
  patchJobId: string,
  key: 'apps' | 'ringAppRules'
): PolicyAppRule[] | undefined {
  if (value === undefined) return undefined;
  const rules = coerceAppRuleList(value, `[PatchJobExecutor] Job ${patchJobId} (patches.${key})`);
  if (rules === null) {
    const message = `[PatchJobExecutor] Job ${patchJobId} has malformed patches.${key}; skipping the device rather than running it without those app rules`;
    console.warn(`${message}:`, JSON.stringify(value));
    captureException(new Error(message));
    return undefined;
  }
  return rules;
}

/**
 * Parse the ring's Windows feature-release policy from a job snapshot
 * (`ringFeatureUpdates`). Absent → block: a job frozen before the control
 * existed never offered feature releases, so block is what it meant. Present
 * but malformed → block, loudly (never widen to allow).
 */
export function parseJobFeatureUpdates(value: unknown, patchJobId: string): RingFeatureUpdates {
  if (value === undefined) return DEFAULT_RING_FEATURE_UPDATES;
  const parsed = ringFeatureUpdatesSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const message = `[PatchJobExecutor] Job ${patchJobId} has malformed patches.ringFeatureUpdates; treating Windows feature updates as blocked`;
  console.warn(`${message}:`, JSON.stringify(value));
  captureException(new Error(message));
  return DEFAULT_RING_FEATURE_UPDATES;
}

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

// ============================================
// Queue names
// ============================================

const PATCH_JOB_QUEUE = 'patch-jobs';
const PATCH_JOB_DEVICE_QUEUE = 'patch-job-devices';
const PATCH_JOB_RETENTION = {
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 200 },
} as const;
const PATCH_JOB_COMPLETION_RETENTION = {
  removeOnComplete: { count: 50 },
  removeOnFail: { count: 100 },
} as const;

// ============================================
// Singleton queues
// ============================================

let patchJobQueue: Queue | null = null;
let patchJobDeviceQueue: Queue | null = null;

// NOTE: BullMQ rejects a custom jobId containing ':' (it reserves that for the
// legacy 3-part repeatable-job form), so these ids use '-' as the separator.
// A ':' here silently breaks queue.add() — see #1101 (SNMP) for the same bug.
// patchJobId/deviceId are UUID-shaped (no ':'), so ids stay stable and unique.
function getPatchJobExecutionId(patchJobId: string): string {
  return `patch-job-${patchJobId}`;
}

function getPatchJobDeviceExecutionId(
  patchJobId: string,
  deviceId: string
): string {
  return `patch-job-device-${patchJobId}-${deviceId}`;
}

function getPatchJobCompletionId(patchJobId: string): string {
  return `patch-job-completion-${patchJobId}`;
}

/**
 * How long after a job starts the completion check looks at it. It ends the job
 * then when no device is left to wait for; otherwise it comes back at the end of
 * the run (`patchRunEndsAt`), and pending devices are failed only then.
 */
export const COMPLETION_CHECK_DELAY_MS = 35 * 60 * 1000;
/** Clock slack between the process that started the job and the one that checks it. */
const COMPLETION_CHECK_CLOCK_SLACK_MS = 60 * 1000;
/** Shortest wait before a deadline check that ran early checks again. */
const COMPLETION_RECHECK_MIN_DELAY_MS = 60 * 1000;
/**
 * Deadline checks that may find themselves early (clock skew beyond the slack)
 * before the check acts regardless: at least this many minutes past the
 * deadline by the checking process's clock.
 */
const COMPLETION_MAX_DUE_ATTEMPTS = 30;

type CompletionNotYetDue = { notYetDue: true; dueAt: string; devicesOpen?: number };

function isCompletionNotYetDue(outcome: unknown): outcome is CompletionNotYetDue {
  return typeof outcome === 'object' && outcome !== null && (outcome as { notYetDue?: unknown }).notYetDue === true;
}

/**
 * A completion check that ran before its job's deadline did nothing; queue one
 * for the deadline so the job is still timed out if that early check was the
 * only one. Keyed by the deadline and the attempt: repeated early ordinary
 * checks queue one (attempt 1), and a deadline check that itself ran early —
 * the checking process's clock behind the one that stamped `startedAt` by more
 * than the slack — queues the next attempt under a new id, which BullMQ
 * accepts while the current one is still active (re-adding its own id would be
 * ignored and no check would follow). Such a re-check waits at least a minute.
 * Runs outside any DB context. Never throws.
 */
async function scheduleCompletionCheckAt(patchJobId: string, dueAt: Date, attempt: number): Promise<void> {
  const minimumDelay = attempt > 1 ? COMPLETION_RECHECK_MIN_DELAY_MS : 0;
  try {
    await getPatchJobQueue().add(
      'check-completion',
      { type: 'check-completion', patchJobId, dueAttempt: attempt } satisfies CheckCompletionData,
      {
        ...PATCH_JOB_COMPLETION_RETENTION,
        delay: Math.max(dueAt.getTime() - Date.now(), minimumDelay),
        jobId: `${getPatchJobCompletionId(patchJobId)}-due-${dueAt.getTime()}-${attempt}`,
      },
    );
  } catch (error) {
    const message = `[PatchJobExecutor] Could not queue the completion check at the deadline of patch job ${patchJobId}`;
    console.error(`${message}:`, error instanceof Error ? error.message : error);
    captureException(new PatchCompletionCheckError(message, { cause: error }), undefined, {
      patch_reconcile_stage: 'completion_check_deadline',
    });
  }
}

/**
 * A stale queue entry that could not be cleared, so re-adding its stable jobId
 * would be a silent no-op. Named (rather than a bare Error) so it survives
 * Sentry's scrubber — `scrubEvent` deletes the message but keeps the exception
 * type. See resolveActiveQueueJob for why this matters.
 */
export class StaleQueueJobRemovalError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StaleQueueJobRemovalError';
  }
}

/**
 * One or more devices of an already-`running` patch job could not be handed to
 * the per-device queue. Named for the same reason as the class above: Sentry's
 * `scrubEvent` deletes the message, so the exception type is the only thing
 * that distinguishes this from every other blank event.
 */
export class PatchDeviceDispatchError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PatchDeviceDispatchError';
  }
}

/**
 * The 35-minute completion check for an already-`running` patch job could not
 * be scheduled on its stable id (fallback used) or at all (no backstop left).
 */
export class PatchCompletionCheckError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PatchCompletionCheckError';
  }
}

/**
 * A per-device job kept finding its parent `scheduled` after every recheck
 * (#6632). The orchestrator commits the claim before it enqueues any device
 * job, so this should be unreachable; if it fires, a new fan-out path is
 * enqueueing ahead of its own commit.
 */
export class PatchParentNotRunningError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PatchParentNotRunningError';
  }
}

/**
 * Return the reusable queue job for one of `candidateIds`, clearing any
 * terminal leftover so the caller can re-add on the same stable jobId.
 *
 * The clearing is load-bearing, not housekeeping: `queue.add(..., { jobId })` is
 * a SILENT NO-OP in BullMQ when a job hash with that id already exists — it
 * returns the existing job and queues nothing. So an "absent" answer from this
 * helper is a promise that the id is free. Two holes broke that promise:
 *
 *   - a `remove()` rejection was swallowed into console.error and the helper
 *     still answered "absent", handing the caller an add that did nothing while
 *     reporting success;
 *   - `getState()` also answers `'unknown'` for a job hash that is in no list,
 *     which matched neither branch and fell through to the same no-op add.
 *
 * Either one strands a `patch_jobs` row in `status='scheduled'` with no queue
 * job forever: the #1733 reconcile sweep then "recovers" the same row on every
 * 60s scan, incrementing its counter and emitting one more identical Sentry
 * event, while nothing actually runs (BREEZE-1A). Failing loudly is the point —
 * the caller reports a lost run as page-worthy.
 */
async function resolveActiveQueueJob(queue: Queue, candidateIds: string[]) {
  for (const candidateId of candidateIds) {
    const existing = await queue.getJob(candidateId);
    if (!existing) continue;
    const state = await existing.getState();
    if (isReusableState(state)) {
      return existing;
    }
    try {
      await existing.remove();
    } catch (error) {
      // A terminal job can race back into the queue between getState() and
      // remove() (BullMQ refuses to remove a locked/active job). That outcome is
      // correct — reuse it rather than reporting a fault.
      const recheck = await existing.getState().catch(() => 'unknown');
      if (isReusableState(recheck)) {
        return existing;
      }
      throw new StaleQueueJobRemovalError(
        `[PatchJobExecutor] Could not remove stale job ${candidateId} (state=${state}); `
        + 're-enqueuing this id would be a silent no-op',
        { cause: error },
      );
    }
  }

  return null;
}

export function getPatchJobQueue(): Queue {
  if (!patchJobQueue) {
    patchJobQueue = new Queue(PATCH_JOB_QUEUE, {
      connection: getBullMQConnection(),
    });
  }
  return patchJobQueue;
}

export function getPatchJobDeviceQueue(): Queue {
  if (!patchJobDeviceQueue) {
    patchJobDeviceQueue = new Queue(PATCH_JOB_DEVICE_QUEUE, {
      connection: getBullMQConnection(),
    });
  }
  return patchJobDeviceQueue;
}

// ============================================
// Job data types
// ============================================

interface ExecutePatchJobData {
  type: 'execute-patch-job';
  patchJobId: string;
}

interface ExecutePatchJobDeviceData {
  type: 'execute-patch-job-device';
  patchJobId: string;
  deviceId: string;
  orgId: string;
  /**
   * How many times this device job has re-delayed itself because its parent
   * was still `scheduled` (#6632). Absent on first run. Written by the job
   * itself via `updateData`, never by the enqueuer.
   */
  parentNotRunningRechecks?: number;
  /** Set by jobs/patchRunTurns.ts: the device waited for its turn, so what the scheduler decided is asked again. */
  turn?: boolean;
}

interface CheckCompletionData {
  type: 'check-completion';
  patchJobId: string;
  /** Set on a check queued for the job's deadline: which re-check this is (1-based). */
  dueAttempt?: number;
  /** The run was interrupted (jobs/patchRunTurns.ts): the devices that still wait get nothing more. Never on a queue job. */
  stopWaiting?: boolean;
}

type PatchJobData = ExecutePatchJobData | CheckCompletionData;
type PatchJobDeviceData = ExecutePatchJobDeviceData;

// ============================================
// Enqueue helper (called from POST route and scheduler)
// ============================================

export async function enqueuePatchJob(patchJobId: string, delayMs?: number): Promise<void> {
  const queue = getPatchJobQueue();
  const stableJobId = getPatchJobExecutionId(patchJobId);
  const existing = await resolveActiveQueueJob(queue, [stableJobId]);
  if (existing) {
    return;
  }
  await queue.add(
    'execute-patch-job',
    { type: 'execute-patch-job', patchJobId } satisfies ExecutePatchJobData,
    delayMs
      ? { ...PATCH_JOB_RETENTION, delay: delayMs, jobId: stableJobId }
      : { ...PATCH_JOB_RETENTION, jobId: stableJobId }
  );
}

// ============================================
// Orphan reconcile sweep (#1733)
// ============================================

// Grace period after a job's intended run time (scheduledAt) before the
// reconcile sweep will re-enqueue it. The scheduler enqueues the Redis job
// immediately after the DB commit, so a row whose run time only just passed is
// almost certainly mid-enqueue (or its execute-patch-job worker is about to
// claim it). Waiting a couple of minutes avoids racing the happy path and only
// acts on jobs that genuinely missed their enqueue (process restart /
// Redis-connection churn in the create->enqueue gap — the #1733 failure
// window).
export const RECONCILE_MIN_AGE_MS = 2 * 60 * 1000;

/**
 * A run starts within this time of its run time, or not at all: patching must
 * not begin hours after the night it was planned for. The sweep below stops
 * asking then, a queue job that comes later closes the run, and
 * `recoverPatchRuns` (jobs/patchRunRecovery.ts) closes one without a queue job.
 */
export const PATCH_RUN_START_LIMIT_MS = 30 * 60 * 1000;

/**
 * A run that no pass looked after for this long was interrupted: it sends new
 * installs only while its policy stands as it was at the run's time. The passes
 * come every minute; a scan of many policies before one can take a few.
 */
export const INTERRUPTED_AFTER_MS = 4 * 60_000;

/**
 * When a running job was last looked after: the last pass over it. A run that an
 * earlier version started has no pass yet; its installs show how long it went on,
 * by when the last one was written, not by when a device answered.
 */
export async function patchRunLookedAfterAt(
  run: Pick<typeof patchJobs.$inferSelect, 'id' | 'turnsCheckedAt' | 'startedAt' | 'scheduledAt' | 'createdAt' | 'targets'>,
  now = Date.now(),
): Promise<Date> {
  if (run.turnsCheckedAt) return run.turnsCheckedAt;
  const startedAt = run.startedAt ?? run.scheduledAt ?? run.createdAt;
  if (now - startedAt.getTime() < INTERRUPTED_AFTER_MS) return startedAt;
  const listed = (run.targets as { deviceIds?: unknown } | null)?.deviceIds;
  const deviceIds = Array.isArray(listed) ? listed.filter((id): id is string => typeof id === 'string' && PG_UUID_REGEX.test(id)) : [];
  const [sent] = await db
    .select({ at: max(deviceCommands.createdAt) })
    .from(deviceCommands)
    .where(and(
      sql`${deviceCommands.deviceId} = ANY(${`{${deviceIds.join(',')}}`}::uuid[])`,
      eq(deviceCommands.type, 'install_patches'),
      sql`${deviceCommands.payload}->>'patchJobId' = ${run.id}`,
    ));
  return sent?.at && sent.at > startedAt ? sent.at : startedAt;
}

/** `patchRunTime` (services/patchRunPolicy.ts) for a query. GREATEST ignores a NULL. */
export const PATCH_RUN_TIME_SQL = sql`CASE
  WHEN ${patchJobs.scheduledAt} IS NOT NULL AND jsonb_exists(${patchJobs.targets}, 'scheduleOccurrenceKey') THEN ${patchJobs.scheduledAt}
  ELSE GREATEST(${patchJobs.scheduledAt}, ${patchJobs.createdAt}) END`;

function patchRunLateByMs(run: Pick<typeof patchJobs.$inferSelect, 'scheduledAt' | 'createdAt' | 'targets'>): number {
  const runAt = patchRunTime(run);
  return runAt ? Date.now() - runAt.getTime() : 0;
}

export interface StaleScheduledJob {
  id: string;
  scheduledAt: Date | null;
}

/**
 * Recover `patch_jobs` rows that committed with `status='scheduled'` but whose
 * Redis enqueue was lost (issue #1733). The scheduler inserts the row inside
 * its DB transaction and enqueues to BullMQ *after* the transaction commits and
 * outside the DB access context (deliberately, to avoid holding a pooled
 * connection idle-in-transaction across Redis round-trips — #1105). That gap is
 * not atomic: a process restart or Redis-connection failure between commit and
 * enqueue leaves the row with no queue job, and the occurrence-idempotency
 * guard then prevents the next scan from ever re-creating it.
 *
 * This sweep finds `scheduled` rows whose intended run time has passed (plus a
 * grace window) that have no active execute-patch-job queue entry and
 * re-enqueues them, preserving any remaining delay. `enqueuePatchJob` is
 * idempotent on the stable jobId, and `processExecutePatchJob` re-checks
 * `status='scheduled'` under a conditional UPDATE, so re-enqueuing a job that is
 * actually fine (or already running) is a safe no-op.
 *
 * The window is keyed off `scheduledAt`, NOT `createdAt`: the POST creation
 * route (`configurationPolicies/patchJobs.ts`) lets an operator schedule a job
 * for a future `scheduledAt` and enqueues it with a matching BullMQ delay. If we
 * gated on `createdAt`, a future-scheduled row whose delayed enqueue was lost
 * would become "stale" 2 minutes after creation and the sweep would re-enqueue
 * it with no delay — firing the patch run early. `scheduledAt` is nullable, and
 * a legacy/null row takes its `createdAt` (PATCH_RUN_TIME_SQL).
 *
 * Split into two phases so the caller can keep the DB read inside its system DB
 * access context and the Redis round-trips outside it (#1105):
 *   1. selectStaleScheduledJobIds — DB-only; the scheduled rows past the grace
 *      window. Runs inside the DB context.
 *   2. filterOrphanedJobIds — Redis-only; drops ids that already have an active
 *      queue job. Runs outside the DB context, alongside the enqueue.
 */
export async function selectStaleScheduledJobIds(now: Date = new Date()): Promise<StaleScheduledJob[]> {
  const minAge = new Date(now.getTime() - RECONCILE_MIN_AGE_MS);
  const maxAge = new Date(now.getTime() - PATCH_RUN_START_LIMIT_MS);

  // The [maxAge, minAge) window over the run time only re-enqueues rows whose
  // time has actually passed (so we never fire early) but not so long ago that
  // the run may no longer start. Dates are bound as ISO strings —
  // postgres.js can't serialize a raw Date param inside a sql template (it must
  // be a string/Buffer); the repo's other windowed sweeps do the same (see
  // staleCommandReaper.ts).
  const candidates = await db
    .select({
      id: patchJobs.id,
      scheduledAt: patchJobs.scheduledAt,
      createdAt: patchJobs.createdAt,
      configPolicyId: patchJobs.configPolicyId,
      targets: patchJobs.targets,
    })
    .from(patchJobs)
    .where(
      and(
        eq(patchJobs.status, 'scheduled'),
        sql`${PATCH_RUN_TIME_SQL} < ${minAge.toISOString()}`,
        sql`${PATCH_RUN_TIME_SQL} >= ${maxAge.toISOString()}`
      )
    );

  const stale: StaleScheduledJob[] = [];
  for (const row of candidates) {
    // A policy that was switched off or changed since is not caught up with:
    // the run stays unstarted, and `recoverPatchRuns` closes it.
    if (await patchRunPolicyStands(row)) stale.push({ id: row.id, scheduledAt: row.scheduledAt });
  }
  return stale;
}

/**
 * Patch job ids already reported as wedged, so the report fires once per
 * episode rather than once per sweep (BREEZE-1A, second time).
 *
 * A wedged id is persistent BY DEFINITION: `resolveActiveQueueJob` threw
 * precisely because it could not clear the job hash, and nothing else clears
 * it. The scheduler sweeps every 60s and `selectStaleScheduledJobIds` keeps
 * selecting the row until PATCH_RUN_START_LIMIT_MS has passed, so an
 * undeduplicated report is one error-level event a minute for ONE stuck job —
 * all collapsing into a single issue, because `scrubEvent` deletes the message.
 *
 * Cleared as soon as the id resolves cleanly again (recovered or genuinely
 * present), which both ends the episode and bounds the set: it only ever holds
 * ids that are currently wedged.
 */
const reportedWedgedJobIds = new Set<string>();

/**
 * Of the given `scheduled` jobs, return those with no active execute-patch-job
 * queue entry — i.e. the rows whose enqueue was lost (#1733). Pure Redis reads;
 * run this outside the DB access context. Carries `scheduledAt` through so the
 * caller can re-enqueue with the correct remaining delay.
 */
export async function filterOrphanedJobIds(jobs: StaleScheduledJob[]): Promise<StaleScheduledJob[]> {
  if (jobs.length === 0) return [];
  const queue = getPatchJobQueue();
  const orphaned: StaleScheduledJob[] = [];
  for (const job of jobs) {
    const stableJobId = getPatchJobExecutionId(job.id);
    let existing: Awaited<ReturnType<typeof resolveActiveQueueJob>>;
    try {
      existing = await resolveActiveQueueJob(queue, [stableJobId]);
    } catch (error) {
      // One wedged id must not cost every OTHER orphan its recovery for as long
      // as it stays wedged — a lost patch run staying lost is the hazard this
      // sweep exists to prevent. Report it and carry on; it is deliberately NOT
      // reported as orphaned, because re-adding onto an id we could not clear
      // would be the silent no-op resolveActiveQueueJob just refused to hide.
      //
      // Reported ONCE per episode (see reportedWedgedJobIds) — the condition
      // does not clear itself, so a per-sweep report is pure volume. The
      // console line still fires every sweep, so the state stays visible in
      // logs; only the Sentry event is gated.
      const detail = error instanceof Error ? error.message : error;
      if (reportedWedgedJobIds.has(job.id)) {
        console.error(
          `[PatchJobExecutor] Patch job ${job.id} still wedged (already reported):`,
          detail,
        );
        continue;
      }
      reportedWedgedJobIds.add(job.id);
      console.error(
        `[PatchJobExecutor] Skipping reconcile of patch job ${job.id}:`,
        detail,
      );
      captureException(
        error instanceof Error
          ? error
          : new StaleQueueJobRemovalError(
            `[PatchJobExecutor] Skipping reconcile of patch job ${job.id}`,
          ),
        undefined,
        { patch_reconcile_stage: 'wedged' },
      );
      continue;
    }
    // Resolved cleanly — whatever wedged it is gone, so the next wedge is a new
    // episode and reports again.
    reportedWedgedJobIds.delete(job.id);
    if (!existing) {
      orphaned.push(job);
    }
  }
  return orphaned;
}

// ============================================
// Job orchestration worker
// ============================================

export function createPatchJobWorker(): Worker<PatchJobData> {
  return new Worker<PatchJobData>(
    PATCH_JOB_QUEUE,
    async (job: Job<PatchJobData>) => {
      const data = job.data;
      switch (data.type) {
        case 'execute-patch-job':
          // NOT wrapped in one runWithSystemDbAccess (#6632): the claim must
          // COMMIT before any per-device job is enqueued, so
          // processExecutePatchJob opens its own short contexts and does every
          // Redis call outside them.
          return processExecutePatchJob(data);
        case 'check-completion': {
          const outcome = await runWithSystemDbAccess(() => processCheckCompletion(data));
          if (isCompletionNotYetDue(outcome)) {
            await scheduleCompletionCheckAt(data.patchJobId, new Date(outcome.dueAt), (data.dueAttempt ?? 0) + 1);
          }
          return outcome;
        }
      }
    },
    {
      connection: getBullMQConnection(),
      concurrency: 5,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

type PatchJobClaim =
  | { kind: 'claimed'; orgId: string; deviceIds: string[] }
  | { kind: 'already_running' }
  | { kind: 'done'; result: unknown };

/**
 * Load the job and flip it `scheduled` → `running`. DB-only; the caller runs it
 * in its own short system context so the flip COMMITS before any per-device job
 * is enqueued (#6632). A device worker picks its job up within about a
 * millisecond and reads the parent in a separate transaction, so a claim still
 * open at enqueue time reads as `scheduled` there.
 */
async function claimPatchJob(patchJobId: string): Promise<PatchJobClaim> {
  const [patchJob] = await db
    .select()
    .from(patchJobs)
    .where(eq(patchJobs.id, patchJobId))
    .limit(1);

  if (!patchJob) {
    console.error(`[PatchJobExecutor] Job ${patchJobId} not found`);
    return { kind: 'done', result: { error: 'Job not found' } };
  }

  if (patchJob.status === 'running') {
    return { kind: 'already_running' };
  }

  if (patchJob.status !== 'scheduled') {
    return { kind: 'done', result: { skipped: true, reason: `Job status is ${patchJob.status}` } };
  }

  if (patchRunLateByMs(patchJob) >= PATCH_RUN_START_LIMIT_MS) {
    await closeUnstartedPatchRun(patchJob);
    return { kind: 'done', result: { skipped: true, reason: 'Too late to start' } };
  }

  const claimed = await db
    .update(patchJobs)
    .set({ status: 'running', startedAt: new Date(), turnsCheckedAt: sql`now()` })
    .where(and(eq(patchJobs.id, patchJobId), eq(patchJobs.status, 'scheduled')))
    .returning({ id: patchJobs.id });

  if (claimed.length === 0) {
    return { kind: 'done', result: { skipped: true, reason: 'Job was already claimed' } };
  }

  // Extract target device IDs from the JSONB targets field
  const targets = patchJob.targets as { deviceIds?: string[] };
  const deviceIds = targets?.deviceIds ?? [];

  if (deviceIds.length === 0) {
    await db
      .update(patchJobs)
      .set({ status: 'completed', completedAt: new Date() })
      .where(eq(patchJobs.id, patchJobId));
    return { kind: 'done', result: { completed: true, reason: 'No target devices' } };
  }

  return { kind: 'claimed', orgId: patchJob.orgId, deviceIds };
}

/** BullMQ's own limit for a priority. */
const MAX_QUEUE_PRIORITY = 2_097_152;

/**
 * Queues one device of a run, unless its job is still on its way; true when it
 * was queued now. Redis only. `rank` is the device's place among those of its
 * run (or organization), from 1: the queue takes all first ones before the
 * second ones, so a long run does not hold up a short one.
 */
export async function enqueuePatchJobDevice(
  { patchJobId, deviceId, orgId, turn }: Pick<ExecutePatchJobDeviceData, 'patchJobId' | 'deviceId' | 'orgId' | 'turn'>,
  rank: number,
): Promise<boolean> {
  const queue = getPatchJobDeviceQueue();
  const jobId = getPatchJobDeviceExecutionId(patchJobId, deviceId);
  if (await resolveActiveQueueJob(queue, [jobId])) return false;
  await queue.add(
    'execute-patch-job-device',
    { type: 'execute-patch-job-device', patchJobId, deviceId, orgId, ...(turn ? { turn } : {}) } satisfies ExecutePatchJobDeviceData,
    { ...PATCH_JOB_RETENTION, jobId, priority: Math.min(rank, MAX_QUEUE_PRIORITY) },
  );
  return true;
}

/** Whether a device's job is still waiting or running. Redis only, and changes nothing. */
export async function isPatchJobDeviceQueued(patchJobId: string, deviceId: string): Promise<boolean> {
  const job = await getPatchJobDeviceQueue().getJob(getPatchJobDeviceExecutionId(patchJobId, deviceId));
  return job ? isReusableState(await job.getState()) : false;
}

/**
 * One `skipped` summary row for each target device this run has no row and no
 * install command for, so the run does not end without a word about them. Only
 * for devices that get nothing any more: the run is closed, or their task is
 * gone (`only`). No counter moves: they are counted as failed already.
 */
export async function recordDevicesWithoutInstall(
  run: Pick<typeof patchJobs.$inferSelect, 'id' | 'orgId' | 'targets'>,
  reason: typeof RUN_NOT_STARTED_IN_TIME | typeof RUN_STOPPED_BEFORE_DEVICE,
  now: Date,
  only?: readonly string[],
): Promise<number> {
  const deviceIds = targetDeviceIdsOf(run).filter((id) => !only || only.includes(id));
  if (deviceIds.length === 0) return 0;
  const unreached = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(
      eq(devices.orgId, run.orgId),
      sql`${devices.id} = ANY(${`{${deviceIds.join(',')}}`}::uuid[])`,
      sql`NOT EXISTS (SELECT 1 FROM ${patchJobResults} WHERE ${and(eq(patchJobResults.jobId, run.id), eq(patchJobResults.deviceId, devices.id))})`,
      sql`NOT EXISTS (SELECT 1 FROM ${deviceCommands} WHERE ${and(
        eq(deviceCommands.deviceId, devices.id),
        eq(deviceCommands.type, 'install_patches'),
        sql`${deviceCommands.payload}->>'patchJobId' = ${run.id}`,
      )})`,
    ));
  for (let n = 0; n < unreached.length; n += 1000) {
    await db.insert(patchJobResults).values(unreached.slice(n, n + 1000).map(({ id }) => ({
      jobId: run.id,
      deviceId: id,
      patchId: null,
      status: 'skipped' as const,
      startedAt: null,
      completedAt: now,
      errorMessage: reason,
      rebootRequired: false,
    })));
  }
  return unreached.length;
}

/**
 * Closes a run that did not start in time. Nothing was sent to a device. The
 * status in the WHERE decides between two callers; call inside a transaction.
 */
export async function closeUnstartedPatchRun(
  run: Pick<typeof patchJobs.$inferSelect, 'id' | 'orgId' | 'targets'>,
): Promise<boolean> {
  const now = new Date();
  const closed = await db
    .update(patchJobs)
    .set({
      status: 'failed',
      completedAt: now,
      devicesFailed: sql`${patchJobs.devicesFailed} + ${patchJobs.devicesPending}`,
      devicesPending: 0,
    })
    .where(and(eq(patchJobs.id, run.id), eq(patchJobs.status, 'scheduled')))
    .returning({ id: patchJobs.id });
  if (closed.length === 0) return false;
  await recordDevicesWithoutInstall(run, RUN_NOT_STARTED_IN_TIME, now);
  console.warn(`[PatchJobExecutor] Patch job ${run.id} did not start within ${PATCH_RUN_START_LIMIT_MS / 60_000} minutes of its time and was closed`);
  return true;
}

async function processExecutePatchJob(data: ExecutePatchJobData): Promise<unknown> {
  const { patchJobId } = data;

  // Phase 1 — claim, in its own transaction, committed on return.
  const claim = await runWithSystemDbAccess(() => claimPatchJob(patchJobId));
  if (claim.kind === 'done') {
    return claim.result;
  }
  if (claim.kind === 'already_running') {
    // The claim commits before fan-out, so a worker that died in between left
    // this row `running` with no device jobs and no completion check. BullMQ's
    // stall detection re-runs this job, and this branch is where that re-run
    // lands. Nothing else would ever settle the row: the #1733 sweep only
    // scans `scheduled`. Device jobs are NOT re-added, because one may already
    // have run and re-adding clears a completed stable id. Guaranteeing the
    // completion check (idempotent on its stable id) means the run ends;
    // undispatched devices wait like any other and get their turn.
    await enqueueCompletionCheck(patchJobId);
    return { skipped: true, reason: 'Job status is running' };
  }
  const { orgId, deviceIds } = claim;

  // Phase 2 — fan out. Runs OUTSIDE any DB context: the claim above is
  // committed, so every device worker reads the parent as `running`, and no
  // pooled connection sits idle-in-transaction across the Redis round-trips
  // below (#1105).
  //
  // Every device is dispatched inside its own try/catch, and a failure costs
  // ONLY that device. This runs AFTER the claim UPDATE above has already
  // flipped the row to `running`, which makes an escaping throw unrecoverable:
  // the orchestration queue sets no `attempts` (BullMQ defaults to no retry),
  // a manual retry re-runs the claim UPDATE against `status='scheduled'` and
  // matches 0 rows, and the #1733 reconcile sweep only scans `scheduled` rows.
  // So one rejected Redis call on device 7 of 200 would strand the whole run
  // in `running` forever, with devices 8-200 never enqueued and no completion
  // checker — invisible, because the row never fails either.
  const dispatchFailures: { deviceId: string; error: unknown }[] = [];
  for (const [index, deviceId] of deviceIds.entries()) {
    try {
      await enqueuePatchJobDevice({ patchJobId, deviceId, orgId }, index + 1);
    } catch (error) {
      console.error(
        `[PatchJobExecutor] Failed to dispatch device ${deviceId} of patch job ${patchJobId}:`,
        error instanceof Error ? error.message : error,
      );
      dispatchFailures.push({ deviceId, error });
    }
  }

  // Settle the devices we could not dispatch. Without this their
  // `devicesPending` slots never drain, so the run could only ever be finished
  // by the 35-minute completion checker — and only if that checker was itself
  // enqueued. Recording them as failed keeps the counters exact and lets the
  // normal `devicesPending === 0` finalization close the job out on its own.
  // One short context per device: DB-only work, never spanning a Redis call.
  for (const failure of dispatchFailures) {
    try {
      await runWithSystemDbAccess(() =>
        markDeviceDispatchFailed(patchJobId, failure.deviceId, failure.error),
      );
    } catch (error) {
      console.error(
        `[PatchJobExecutor] Failed to record dispatch failure for device ${failure.deviceId} `
        + `of patch job ${patchJobId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  if (dispatchFailures.length > 0) {
    const message =
      `[PatchJobExecutor] Patch job ${patchJobId} could not dispatch `
      + `${dispatchFailures.length} of ${deviceIds.length} device(s); they are recorded as failed`;
    captureException(
      new PatchDeviceDispatchError(message, { cause: dispatchFailures[0]?.error }),
      undefined,
      { patch_reconcile_stage: 'device_dispatch_failed' },
    );
  }

  // Enqueue completion checker (35 min delay). This is the backstop that fails
  // a run whose devices never report, so losing it is what turns a wedged
  // dispatch into a row that sits in `running` forever. A wedged stable id
  // therefore falls back to a fresh, unique id rather than giving up:
  // processCheckCompletion re-reads the row and no-ops unless it is still
  // `running`, so a duplicate checker is harmless, while no checker is not.
  await enqueueCompletionCheck(patchJobId);

  return {
    dispatched: deviceIds.length - dispatchFailures.length,
    dispatchFailed: dispatchFailures.length,
  };
}

/**
 * Schedule the 35-minute completion check, tolerating a queue id we cannot
 * clear. Never throws: it is called after the row is already `running`, where
 * an escaping error is unrecoverable (see the fan-out comment above).
 */
async function enqueueCompletionCheck(patchJobId: string): Promise<void> {
  const queue = getPatchJobQueue();
  const completionJobId = getPatchJobCompletionId(patchJobId);
  const completionOptions = {
    ...PATCH_JOB_COMPLETION_RETENTION,
    delay: COMPLETION_CHECK_DELAY_MS,
  };

  try {
    const existingCompletion = await resolveActiveQueueJob(queue, [completionJobId]);
    if (!existingCompletion) {
      await queue.add(
        'check-completion',
        { type: 'check-completion', patchJobId } satisfies CheckCompletionData,
        { ...completionOptions, jobId: completionJobId }
      );
    }
    return;
  } catch (error) {
    console.error(
      `[PatchJobExecutor] Could not schedule the completion check for patch job ${patchJobId} `
      + 'on its stable id; retrying under a unique id:',
      error instanceof Error ? error.message : error,
    );
  }

  // Fallback: the stable id is occupied by something we could not remove, so
  // re-adding it would be a silent no-op. A unique id is not idempotent, but a
  // second checker only re-reads the row, and the alternative is a `running`
  // row that nothing will ever finalize.
  const fallbackJobId = `${completionJobId}-retry-${Date.now()}`;
  try {
    await queue.add(
      'check-completion',
      { type: 'check-completion', patchJobId } satisfies CheckCompletionData,
      { ...completionOptions, jobId: fallbackJobId }
    );
    captureException(
      new PatchCompletionCheckError(
        `[PatchJobExecutor] Completion check for patch job ${patchJobId} was scheduled under a `
        + 'fallback id because its stable queue id could not be cleared',
      ),
      undefined,
      { patch_reconcile_stage: 'completion_check_fallback' },
    );
  } catch (error) {
    // Both ids failed — the row will stay `running` with no backstop until an
    // operator intervenes. Page-worthy, and the only remaining signal.
    const message =
      `[PatchJobExecutor] Patch job ${patchJobId} is running with NO completion check scheduled; `
      + 'it cannot time out on its own';
    console.error(`${message}:`, error instanceof Error ? error.message : error);
    captureException(
      new PatchCompletionCheckError(message, { cause: error }),
      undefined,
      { patch_reconcile_stage: 'completion_check_lost' },
    );
  }
}

/**
 * Record a device we could never hand to the per-device queue as a failed
 * result, mirroring markDeviceSkipped but counting toward `devicesFailed` —
 * a device that was never dispatched did not succeed, and calling it "skipped"
 * (which counts as completed) would let the run finish green.
 */
async function markDeviceDispatchFailed(
  patchJobId: string,
  deviceId: string,
  error: unknown,
): Promise<void> {
  // The pass over waiting devices can have given it its turn meanwhile. Then it
  // is counted already, or its install is on its way.
  await lockPatchRun(patchJobId, 'to-send');
  if ((await findEarlierPatchInstall(patchJobId, deviceId)).kind !== 'none') return;

  await db.insert(patchJobResults).values({
    jobId: patchJobId,
    deviceId,
    // NULL = a whole-device summary row; this device never reached a patch.
    patchId: null,
    status: 'failed',
    startedAt: new Date(),
    completedAt: new Date(),
    errorMessage: `dispatch_failed: ${error instanceof Error ? error.message : String(error)}`,
    rebootRequired: false,
  });

  await db
    .update(patchJobs)
    .set(leavePending('failed'))
    .where(eq(patchJobs.id, patchJobId));

  await checkAndFinalizeJob(patchJobId);
}

/** The target devices, still in the run's organization, that have no row: they wait for their turn, or their install was just sent. */
export async function countDevicesWithoutRow(run: Pick<typeof patchJobs.$inferSelect, 'id' | 'orgId' | 'targets'>): Promise<number> {
  const deviceIds = targetDeviceIdsOf(run);
  if (deviceIds.length === 0) return 0;
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(devices)
    .where(and(
      eq(devices.orgId, run.orgId),
      sql`${devices.id} = ANY(${`{${deviceIds.join(',')}}`}::uuid[])`,
      sql`NOT EXISTS (SELECT 1 FROM ${patchJobResults} WHERE ${and(eq(patchJobResults.deviceId, devices.id), eq(patchJobResults.jobId, run.id))})`,
    ));
  return row?.count ?? 0;
}

/** The target devices with an install command of the run and no row: sent by a version that wrote the rows later. */
export async function readUnrecordedInstalls(run: Pick<typeof patchJobs.$inferSelect, 'id' | 'orgId' | 'targets'>): Promise<Array<{ id: string }>> {
  const deviceIds = targetDeviceIdsOf(run);
  if (deviceIds.length === 0) return [];
  return db
    .select({ id: devices.id })
    .from(devices)
    .where(and(
      eq(devices.orgId, run.orgId),
      sql`${devices.id} = ANY(${`{${deviceIds.join(',')}}`}::uuid[])`,
      sql`NOT EXISTS (SELECT 1 FROM ${patchJobResults} WHERE ${and(eq(patchJobResults.deviceId, devices.id), eq(patchJobResults.jobId, run.id))})`,
      sql`EXISTS (SELECT 1 FROM ${deviceCommands} WHERE ${and(
        eq(deviceCommands.deviceId, devices.id),
        eq(deviceCommands.type, 'install_patches'),
        sql`${deviceCommands.payload}->>'patchJobId' = ${run.id}`,
      )})`,
    ));
}

/** How long after its end a run stays open for installs whose results are not recorded yet. */
const UNRECORDED_INSTALL_LIMIT_MS = 24 * 60 * 60 * 1000;

/** Installs that `recoverPatchRuns` has yet to record: the run must not end before, or their results are lost. */
async function countInstallsToRecord(run: typeof patchJobs.$inferSelect): Promise<number> {
  if (Date.now() >= patchRunEndsAt(run).getTime() + UNRECORDED_INSTALL_LIMIT_MS) return 0;
  return (await readUnrecordedInstalls(run)).length;
}

/**
 * The target devices that the run still waits for: an open result row, or an
 * install command without an end. A deleted device has neither, but is still
 * counted in `devices_queued`.
 */
async function countDevicesWithOpenInstall(run: Pick<typeof patchJobs.$inferSelect, 'id' | 'targets'>): Promise<number> {
  const deviceIds = targetDeviceIdsOf(run);
  if (deviceIds.length === 0) return 0;
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(devices)
    .where(and(
      sql`${devices.id} = ANY(${`{${deviceIds.join(',')}}`}::uuid[])`,
      or(
        sql`EXISTS (SELECT 1 FROM ${patchJobResults} WHERE ${and(
          eq(patchJobResults.deviceId, devices.id),
          eq(patchJobResults.jobId, run.id),
          inArray(patchJobResults.status, [...NON_TERMINAL_RESULT_STATUSES]),
        )})`,
        sql`EXISTS (SELECT 1 FROM ${deviceCommands} WHERE ${and(
          eq(deviceCommands.deviceId, devices.id),
          eq(deviceCommands.type, 'install_patches'),
          inArray(deviceCommands.status, ['pending', 'sent']),
          sql`${deviceCommands.payload}->>'patchJobId' = ${run.id}`,
        )})`,
      ),
    ));
  return row?.count ?? 0;
}

function targetDeviceIdsOf(run: Pick<typeof patchJobs.$inferSelect, 'targets'>): string[] {
  const listed = (run.targets as { deviceIds?: unknown } | null)?.deviceIds;
  return (Array.isArray(listed) ? listed : []).filter((id): id is string => typeof id === 'string' && PG_UUID_REGEX.test(id));
}

async function processCheckCompletion(data: CheckCompletionData): Promise<unknown> {
  const { patchJobId } = data;

  // A task that is preparing an install has read the job as running. Wait for
  // it, so that its command is seen below; the next ones read what this writes.
  await lockPatchRun(patchJobId, 'to-close');

  // FOR UPDATE: this check reads the counters and then writes from what it
  // read (whether queued devices keep the job open), in one transaction. A
  // per-device task moving a device pending → queued (recordDeviceQueued) in
  // between would otherwise be missed, and the job flipped to `failed` with a
  // queued device on it. Holding the row serialises the two: the move either
  // committed first and is read here, or waits and then finds no pending slot.
  const [patchJob] = await db
    .select()
    .from(patchJobs)
    .where(eq(patchJobs.id, patchJobId))
    .for('update')
    .limit(1);

  if (!patchJob || patchJob.status !== 'running') {
    return { skipped: true };
  }

  // #5128 W3 — a device that has its install command, at work on it or offline,
  // is not late: its deadline is the command's own. Terminalising the job here would
  // report unfinished patching as finished (OD-9) and orphan the queued rows.
  let devicesQueued = patchJob.devicesQueued ?? 0;
  const isPastItsEnd = Date.now() >= patchRunEndsAt(patchJob).getTime();
  const runIsOver = data.stopWaiting === true || isPastItsEnd;

  // A device that was deleted during its install sends no result.
  if (devicesQueued > 0 && isPastItsEnd) {
    const gone = devicesQueued - await countDevicesWithOpenInstall(patchJob);
    if (gone > 0) {
      devicesQueued -= gone;
      patchJob.devicesFailed += gone;
      await db.update(patchJobs).set({ devicesQueued, devicesFailed: patchJob.devicesFailed }).where(eq(patchJobs.id, patchJobId));
      console.warn(`[PatchJobExecutor] job ${patchJobId}: ${gone} device(s) with an install are gone and count as failed`);
    }
  }

  if (patchJob.devicesPending === 0) {
    if (devicesQueued === 0) {
      const installsToRecord = await countInstallsToRecord(patchJob);
      if (installsToRecord > 0) return { waitingForUnrecordedInstalls: installsToRecord };
    }
    // A version without turns counts a device that waits as failed.
    if (runIsOver || devicesQueued === 0) await recordDevicesWithoutInstall(patchJob, RUN_STOPPED_BEFORE_DEVICE, new Date());
    if (devicesQueued > 0) {
      console.log(
        `[PatchJobExecutor] job ${patchJobId} stays running — waiting for ${devicesQueued} install(s), at work or not received yet`
      );
      return { waitingForQueuedDevices: devicesQueued };
    }
    const finalStatus = patchJob.devicesFailed > 0 ? 'failed' : 'completed';
    await db
      .update(patchJobs)
      .set({ status: finalStatus, completedAt: new Date() })
      .where(eq(patchJobs.id, patchJobId));
    return { finalStatus };
  }

  // Pending devices are failed only once the job's own deadline has passed: a
  // check that runs early (a redelivered or extra queue entry) must not fail
  // devices whose installs are still within their time. The scheduled check
  // fires at the deadline; an early one queues a check for it and returns.
  const startedAt = patchJob.startedAt ?? patchJob.scheduledAt ?? patchJob.createdAt;
  if (startedAt) {
    const dueAt = new Date(new Date(startedAt).getTime() + COMPLETION_CHECK_DELAY_MS);
    // A deadline check past its last attempt acts, whatever this clock says,
    // so a skewed clock cannot keep a job running.
    const outOfAttempts = (data.dueAttempt ?? 0) >= COMPLETION_MAX_DUE_ATTEMPTS;
    if (!outOfAttempts && !data.stopWaiting && Date.now() < dueAt.getTime() - COMPLETION_CHECK_CLOCK_SLACK_MS) {
      return { notYetDue: true, dueAt: dueAt.toISOString() } satisfies CompletionNotYetDue;
    }
    // A device that waits for its turn is not late either: the run ends when
    // every device has an outcome, or at its own end.
    if (!outOfAttempts && !runIsOver) {
      const devicesOpen = await countDevicesWithoutRow(patchJob);
      if (devicesOpen > 0) {
        return { notYetDue: true, dueAt: patchRunEndsAt(patchJob).toISOString(), devicesOpen } satisfies CompletionNotYetDue;
      }
    }
  }

  // Also while others are queued: the last of them would end the run.
  const installsToRecord = await countInstallsToRecord(patchJob);
  if (installsToRecord > 0) return { waitingForUnrecordedInstalls: installsToRecord };

  // The run is over, or the pending devices are gone from the organization —
  // force-fail exactly those. Queued devices are untouched, and the job only
  // terminalises once they resolve too, so the status flip is skipped while any
  // remain.
  await db
    .update(patchJobs)
    .set({
      ...(devicesQueued > 0 ? {} : { status: 'failed' as const, completedAt: new Date() }),
      devicesFailed: sql`${patchJobs.devicesFailed} + ${patchJobs.devicesPending}`,
      devicesPending: 0,
    })
    .where(eq(patchJobs.id, patchJobId));
  // A run that is over sends nothing more, so what has no install now gets none.
  await recordDevicesWithoutInstall(patchJob, RUN_STOPPED_BEFORE_DEVICE, new Date());

  return {
    timedOut: true,
    pendingAtTimeout: patchJob.devicesPending,
    ...(devicesQueued > 0 ? { waitingForQueuedDevices: devicesQueued } : {}),
  };
}

// ============================================
// Per-device execution worker
// ============================================

export function createPatchJobDeviceWorker(): Worker<PatchJobDeviceData> {
  return new Worker<PatchJobDeviceData>(
    PATCH_JOB_DEVICE_QUEUE,
    async (job: Job<PatchJobDeviceData>, token?: string) => {
      // NOT wrapped in one runWithSystemDbAccess: processExecuteDevice manages its
      // own short contexts, so the push to the agent holds no pooled connection
      // in an open transaction (#1105 conn-hold).
      const outcome = await processExecuteDevice(job.data);
      if (isParentNotStarted(outcome)) {
        // Outside any DB context: the re-delay is Redis-only.
        return deferUntilParentRunning(job, token);
      }
      return outcome;
    },
    {
      connection: getBullMQConnection(),
      concurrency: 10,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

/** A patch of the job that is not installed on this device, and the reason written on its result row. */
type PatchSkip = { patchId: string; reason: InstallPayloadRefusal['reason'] | PatchLeftOutReason };

/** An install that an earlier task of the device sent, without a record of it: it is handed over, never sent again. */
type PreparedDeviceExecution = {
  kind: 'prepared';
  commandId: string;
  approvedPatches: readonly ApprovedPatchRef[];
  targets: { deployment?: { rebootPolicy?: string } };
};

/**
 * The install command is written, and so are the device's `queued` rows, in one
 * transaction: whatever happens to this task afterwards, the device has its
 * install once, and whichever door closes the command (agent result, delivery
 * expiry, execution timeout, cancel, supersession) runs the shared finalizer.
 */
type QueuedDeviceExecution = {
  kind: 'queued';
  commandId: string;
  deliverBy: string | null;
  patchCount: number;
  /**
   * The socket push for a device that is there. Run only after the preparation
   * transaction has committed (processExecuteDevice does), so a rolled-back
   * preparation never reaches the agent. If it is lost, the heartbeat delivers.
   */
  deliver?: () => Promise<DispatchDeviceCommandResult>;
};

/** The site has no free place for an install. The device waits for its turn (jobs/patchRunTurns.ts): no row, no command. */
type WaitingDeviceExecution = { kind: 'waiting' };

/**
 * The push's claim-time eligibility check cancelled the install before it was
 * delivered. Terminal: the device is closed out here (skipped, with the reason,
 * exactly as any other cancel door records it) and nothing is polled.
 */
type CancelledDeviceExecution = {
  kind: 'cancelled';
  commandId: string;
  reason: string;
  applied: boolean;
};

type SkippedDeviceExecution = { kind: 'skipped'; skipped: true; reason: string };
type FailedDeviceExecution = { kind: 'error'; error: string };

/**
 * The parent was still `scheduled` when this device job read it (#6632). Not
 * terminal: the worker wrapper re-delays the job and reads again. Only
 * `scheduled` maps here; a missing, cancelled, completed or failed parent stays
 * a terminal skip.
 */
type ParentNotStartedExecution = { kind: 'parent_not_started' };

const JOB_NOT_RUNNING_SKIP: SkippedDeviceExecution = {
  kind: 'skipped',
  skipped: true,
  reason: 'Job not running',
};

/**
 * Recheck budget for a parent still `scheduled`: delays of 2s, 4s, 8s, 16s,
 * 32s and 64s, about two minutes in total. The orchestrator commits its claim
 * before enqueueing, so in practice the first read already sees `running` —
 * this only bounds how long a regression can hide before it is reported.
 */
const MAX_PARENT_NOT_RUNNING_RECHECKS = 6;
const PARENT_NOT_RUNNING_BASE_DELAY_MS = 2_000;

function isParentNotStarted(outcome: unknown): outcome is ParentNotStartedExecution {
  return (
    typeof outcome === 'object'
    && outcome !== null
    && (outcome as { kind?: unknown }).kind === 'parent_not_started'
  );
}

/**
 * Re-delay this device job until its parent is `running`, via BullMQ's
 * `moveToDelayed` + `DelayedError` (same mechanism as fixWatchWorker.ts). It
 * keeps the stable jobId and consumes no attempt; a re-`add()` on that id
 * would be a silent no-op while this job is still active.
 *
 * When the budget is spent it returns the old terminal skip and reports it.
 * The device stays pending, so the 35-minute completion check still settles
 * the run if the parent ever starts. If the parent is still `scheduled` when
 * the orchestrator does claim it, resolveActiveQueueJob clears this completed
 * job and re-adds it.
 */
async function deferUntilParentRunning(
  job: Job<PatchJobDeviceData>,
  token: string | undefined,
): Promise<SkippedDeviceExecution> {
  const { patchJobId, deviceId } = job.data;
  const raw = job.data.parentNotRunningRechecks;
  const rechecks = typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 0;

  if (rechecks >= MAX_PARENT_NOT_RUNNING_RECHECKS || !token) {
    const message =
      `[PatchJobExecutor] Device job ${patchJobId}/${deviceId} still found its parent `
      + `scheduled after ${rechecks} recheck(s); giving up`
      + (token ? '' : ' (no lock token to re-delay with)');
    console.error(message);
    captureException(new PatchParentNotRunningError(message), undefined, {
      patch_reconcile_stage: 'device_parent_not_running',
    });
    return JOB_NOT_RUNNING_SKIP;
  }

  try {
    await job.updateData({ ...job.data, parentNotRunningRechecks: rechecks + 1 });
    await job.moveToDelayed(
      Date.now() + PARENT_NOT_RUNNING_BASE_DELAY_MS * 2 ** rechecks,
      token,
    );
  } catch (error) {
    // A Redis failure here must not vanish into a bare BullMQ failure. Report
    // it and fall back to the terminal skip. The device stays pending for the
    // completion check, and a later claim clears this job's id and re-adds it.
    const message =
      `[PatchJobExecutor] Device job ${patchJobId}/${deviceId} could not re-delay while its `
      + 'parent is scheduled';
    console.error(`${message}:`, error instanceof Error ? error.message : error);
    captureException(new PatchParentNotRunningError(message, { cause: error }), undefined, {
      patch_reconcile_stage: 'device_parent_not_running',
    });
    return JOB_NOT_RUNNING_SKIP;
  }
  throw new DelayedError();
}

type DeviceExecutionOutcome =
  | PreparedDeviceExecution
  | QueuedDeviceExecution
  | WaitingDeviceExecution
  | CancelledDeviceExecution
  | SkippedDeviceExecution
  | FailedDeviceExecution
  | ParentNotStartedExecution;

async function processExecuteDevice(data: ExecutePatchJobDeviceData): Promise<unknown> {
  // Phased so that nothing outside Postgres happens in an open transaction
  // (#1105 conn-hold): the preparation commits in its own short system context,
  // and the push to the agent follows without one.
  const prep = await runWithSystemDbAccess(() => prepareDeviceExecution(data));
  switch (prep.kind) {
    case 'waiting':
    case 'cancelled':
    case 'skipped':
    case 'error':
    case 'parent_not_started':
      return prep;
    case 'queued': {
      const { deliver, ...queued } = prep;
      const delivered = await deliver?.();
      if (delivered?.ok && delivered.delivery === 'cancelled') {
        // The claim closed the device's rows with the command.
        return { kind: 'cancelled', commandId: prep.commandId, reason: delivered.cancelReason ?? 'cancelled', applied: true } satisfies CancelledDeviceExecution;
      }
      return queued;
    }
    case 'prepared': {
      const owed: OwedRestart = {};
      const recorded = await runWithSystemDbAccess(async () => {
        await lockPatchJobDevice(data.patchJobId, data.deviceId);
        return handOffRunningDevice(data, prep, owed);
      });
      // The restart the recording owes, now that its transaction has committed, in a follow-up turn for the agent
      // as a result handler's (#14423).
      if (owed.afterCommit) await owed.afterCommit.run();
      return recorded;
    }
    default:
      return prep satisfies never;
  }
}

/**
 * The delivery policy for one scheduled install (#5128 §F.4).
 *
 * `skip` reproduces the pre-#5128 behaviour exactly: `reject` makes the seam
 * return `device_offline` and the device is recorded skipped. `queue` bounds the
 * deadline by the NEXT scheduled occurrence so a device that reconnects after
 * it installs once, from the fresh approved set, rather than twice.
 */
function resolvePatchOfflinePolicy(
  offlineBehavior: string | undefined,
  nextOccurrenceAt: Date | null,
  now: Date,
): { policy: OfflinePolicy; staleDeadline: boolean } {
  if (offlineBehavior === 'skip') return { policy: { kind: 'reject' }, staleDeadline: false };

  const ttlMs = deliveryTtlMs('standard');
  const untilNextOccurrence = nextOccurrenceAt
    ? nextOccurrenceAt.getTime() - now.getTime()
    : Number.POSITIVE_INFINITY;
  const deliverWithinMs = Math.min(ttlMs, untilNextOccurrence);

  // A next occurrence already in the past means the stamp is stale (a policy
  // edited under a running job). Queueing for a deadline that has passed would
  // create a row the reaper expires on its very next pass, which is worse than
  // today's honest skip.
  //
  // `staleDeadline` is carried back so the recorded reason can say so. Without
  // it a `queue`-configured org silently degrades to `skip` and the
  // `patch_job_results` row is byte-identical to a deliberate skip — the exact
  // "the fallback hides the real problem" shape support cannot diagnose.
  if (!Number.isFinite(deliverWithinMs) || deliverWithinMs <= 0) {
    return { policy: { kind: 'reject' }, staleDeadline: true };
  }
  return { policy: { kind: 'queue', deliverWithinMs }, staleDeadline: false };
}

async function prepareDeviceExecution(
  data: ExecutePatchJobDeviceData,
): Promise<DeviceExecutionOutcome> {
  const { patchJobId, deviceId, orgId } = data;

  // Before the job is read: see processCheckCompletion.
  await lockPatchRun(patchJobId, 'to-send');

  // Load job to get ring config
  const [patchJob] = await db
    .select()
    .from(patchJobs)
    .where(eq(patchJobs.id, patchJobId))
    .limit(1);

  // `scheduled` means the orchestrator's claim is not visible yet (#6632), so
  // look again later. Every other non-running status is terminal.
  if (patchJob?.status === 'scheduled') {
    return { kind: 'parent_not_started' };
  }
  // A job that ended (its deadline, or its last waiting device) sends nothing
  // more. What this device's earlier task sent is still followed up below.
  const jobEnded = patchJob?.status === 'failed' || patchJob?.status === 'completed';
  if (!patchJob || (patchJob.status !== 'running' && !jobEnded)) {
    return JOB_NOT_RUNNING_SKIP;
  }

  if (orgId !== patchJob.orgId) {
    console.warn(
      `[PatchJobExecutor] Rejected device job ${patchJobId}/${deviceId}: queue org ${orgId} does not match patch job org ${patchJob.orgId}`
    );
    return { kind: 'skipped', skipped: true, reason: 'Queued org does not match patch job org' };
  }

  const targetDeviceIds = Array.isArray((patchJob.targets as { deviceIds?: unknown })?.deviceIds)
    ? ((patchJob.targets as { deviceIds?: string[] }).deviceIds ?? [])
    : [];
  if (!targetDeviceIds.includes(deviceId)) {
    console.warn(
      `[PatchJobExecutor] Rejected device job ${patchJobId}/${deviceId}: device is not a target`
    );
    return { kind: 'skipped', skipped: true, reason: 'Device is not targeted by patch job' };
  }

  const [device] = await db
    .select({ id: devices.id, siteId: devices.siteId, status: devices.status, osType: devices.osType, agentVersion: devices.agentVersion })
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.orgId, patchJob.orgId)))
    .limit(1);

  if (!device) {
    console.warn(
      `[PatchJobExecutor] Rejected device job ${patchJobId}/${deviceId}: device is not in patch job org`
    );
    return { kind: 'skipped', skipped: true, reason: 'Device not found in patch job org' };
  }

  // A redelivered or retried task for a (job, device) that already sent its
  // install must not send a second one. Serialised per (job, device) inside
  // this transaction, so a concurrent run waits and then sees this one's row.
  const earlier = await findEarlierPatchInstall(patchJobId, deviceId);
  if (earlier.kind === 'recorded') {
    // The device already has result rows for this job: the door that wrote
    // them (queued delivery, a result, a cancel) owns the rest, except a
    // restart an earlier run claimed and died before writing (#14423). The
    // recording may also have ended the job.
    await releaseStrandedPatchRestart(patchJobId, deviceId);
    return { kind: 'skipped', skipped: true, reason: 'Install already sent for this job and device' };
  }
  if (earlier.kind === 'in_flight') {
    // The run that sent the install stopped before recording its result:
    // hand that command over rather than sending another.
    return {
      kind: 'prepared',
      commandId: earlier.commandId,
      approvedPatches: earlier.approvedPatches,
      targets: patchJob.targets as PreparedDeviceExecution['targets'],
    };
  }

  // From here on an install would be new.
  if (jobEnded) {
    await recordDevicesWithoutInstall(patchJob, RUN_STOPPED_BEFORE_DEVICE, new Date(), [deviceId]);
    return JOB_NOT_RUNNING_SKIP;
  }
  if (Date.now() >= patchRunEndsAt(patchJob).getTime()) {
    await markDeviceSkipped(patchJobId, deviceId, RUN_STOPPED_BEFORE_DEVICE, 'failed');
    return { kind: 'skipped', skipped: true, reason: 'The run is over' };
  }
  // Nobody looked after the run for so long that it may not go on. The next pass
  // of jobs/patchRunTurns.ts decides that; until then the device waits.
  const silentMs = Date.now() - (await patchRunLookedAfterAt(patchJob)).getTime();
  if (silentMs >= PATCH_RUN_START_LIMIT_MS) return { kind: 'waiting' };
  if (silentMs >= INTERRUPTED_AFTER_MS && !await patchRunPolicyStands(patchJob)) {
    return { kind: 'waiting' };
  }
  // The scheduler decides about its policy, and leaves out a device whose
  // patching is held back, at the run's own time. A run that starts late asks
  // again. For a device that waited for its turn the policy is asked again too;
  // when patching is held back, its install is sent, and the device takes it when
  // it is not any more (`installPatchesClaimHold`). Late counts from when the row
  // was made, if that was after the run's time: the scheduler had just asked then.
  const startedAt = patchJob.startedAt ?? patchJob.scheduledAt ?? patchJob.createdAt;
  const decidedAt = Math.max(...[patchJob.scheduledAt, patchJob.createdAt].map((at) => (at ? new Date(at).getTime() : 0)));
  const startedLate = !!startedAt && new Date(startedAt).getTime() - decidedAt >= RECONCILE_MIN_AGE_MS;
  if (patchJob.configPolicyId && startedLate) {
    const maintenance = await checkDeviceMaintenanceWindow(deviceId);
    if (maintenance.active && maintenance.suppressPatching) {
      await markDeviceSkipped(patchJobId, deviceId, PATCHING_HELD_SKIP_REASON);
      return { kind: 'skipped', skipped: true, reason: 'Patching is held back by a maintenance window' };
    }
  }
  if (patchJob.configPolicyId && (startedLate || data.turn)
    && isScheduledOccurrence(patchJob) && !await devicePatchPolicyIs(deviceId, patchJob.configPolicyId)) {
    await markDeviceSkipped(patchJobId, deviceId, POLICY_NO_LONGER_APPLIES);
    return { kind: 'skipped', skipped: true, reason: 'The policy of the run no longer applies to the device' };
  }

  // Extract ring config from job's patches JSONB
  const patchesConfig = patchJob.patches as {
    ringId?: string | null;
    categoryRules?: unknown[];
    categories?: unknown;
    excludeCategories?: unknown;
    autoApprove?: unknown;
    sources?: unknown;
    // Frozen snapshots may also carry `policyAutoApprove`; it was never
    // consulted by the evaluator and is not read (#8188).
    apps?: unknown;
    ringAppRules?: unknown;
    ringFeatureUpdates?: unknown;
    ringHoldFailingVersions?: unknown;
    ringRestorePreviousOnMissing?: unknown;
    // Only the AI tool `manage_patches` action `install` writes this; scheduled
    // and policy-driven jobs never carry it.
    patchIds?: unknown;
  };
  const targets = patchJob.targets as {
    deployment?: { rebootPolicy?: string; offlineBehavior?: string };
  };

  // A job that names its patches installs ONLY those (still under every
  // eligibility gate below). Absent = every eligible patch, as always. Present
  // but not a non-empty list of UUIDs skips the device: falling back to
  // "every approved patch" would install what nobody asked for.
  let requestedPatchIds: string[] | undefined;
  if (patchesConfig?.patchIds !== undefined) {
    const parsed = jobPatchIdsSchema.safeParse(patchesConfig.patchIds);
    if (!parsed.success) {
      const message = `[PatchJobExecutor] Job ${patchJobId} has malformed patches.patchIds; skipping device rather than installing every approved patch`;
      console.warn(`${message}:`, JSON.stringify(patchesConfig.patchIds));
      captureException(new Error(message));
      await markDeviceSkipped(patchJobId, deviceId, INVALID_PATCH_IDS_SKIP_REASON);
      return { kind: 'skipped', skipped: true, reason: 'Invalid requested patch list' };
    }
    requestedPatchIds = [...new Set(parsed.data)];
  }

  // Distinguish absent sources (legacy job → no filtering) from
  // present-but-malformed (shape drift / bad write). Present malformed sources
  // skip execution rather than widening to no filter.
  let jobSources: string[] | undefined;
  let malformedSources = false;
  if (patchesConfig?.sources !== undefined) {
    const raw = patchesConfig.sources;
    const strings = Array.isArray(raw) ? raw.filter((s): s is string => typeof s === 'string') : [];
    if (!Array.isArray(raw) || strings.length !== raw.length || strings.length === 0) {
      malformedSources = true;
      const message = `[PatchJobExecutor] Job ${patchJobId} has malformed patches.sources; skipping device to avoid widening install scope`;
      console.warn(`${message}:`, JSON.stringify(raw));
      captureException(new Error(message));
    } else {
      jobSources = strings;
    }
  }

  if (malformedSources) {
    await markDeviceSkipped(patchJobId, deviceId, 'invalid_patch_sources');
    return { kind: 'skipped', skipped: true, reason: 'Invalid patch source filter' };
  }

  // App rules from the ring (`ringAppRules`, #8184) and the legacy `apps` key
  // are parsed identically and both enforced by the evaluator. New snapshots
  // no longer write `apps` (#8188), but jobs frozen before that still carry
  // it, so it is still parsed.
  const jobApps = parseJobAppRules(patchesConfig?.apps, patchJobId, 'apps');
  const jobRingAppRules = parseJobAppRules(patchesConfig?.ringAppRules, patchJobId, 'ringAppRules');
  // A present-but-unparseable rule list skips the device rather than running
  // it with no app restrictions: a dropped `block` rule widens the install
  // set. Same posture as the sources and category filters; parseJobAppRules
  // has already reported both.
  if (patchesConfig?.apps !== undefined && jobApps === undefined) {
    await markDeviceSkipped(patchJobId, deviceId, 'invalid_patch_app_rules');
    return { kind: 'skipped', skipped: true, reason: 'Invalid app rules' };
  }
  if (patchesConfig?.ringAppRules !== undefined && jobRingAppRules === undefined) {
    await markDeviceSkipped(patchJobId, deviceId, 'invalid_patch_app_rules');
    return { kind: 'skipped', skipped: true, reason: 'Invalid ring app rules' };
  }

  // Ring category include/exclude filters (#2117). Mirror the sources posture:
  // absent = legacy job (no filtering); present-but-malformed skips the device
  // rather than silently dropping the filter, which would widen install scope
  // past the ring's category intent (an excluded category would flow in, or an
  // allowlist would collapse to "install everything").
  let jobCategories: string[] | undefined;
  let jobExcludeCategories: string[] | undefined;
  let malformedCategoryFilter = false;

  const parsedCategories = parseJobCategoryList(patchesConfig?.categories);
  if (parsedCategories === null) {
    malformedCategoryFilter = true;
    const message = `[PatchJobExecutor] Job ${patchJobId} has malformed patches.categories; skipping device to avoid widening install scope past the ring category filter`;
    console.warn(`${message}:`, JSON.stringify(patchesConfig?.categories));
    captureException(new Error(message));
  } else {
    jobCategories = parsedCategories;
  }

  const parsedExcludeCategories = parseJobCategoryList(patchesConfig?.excludeCategories);
  if (parsedExcludeCategories === null) {
    malformedCategoryFilter = true;
    const message = `[PatchJobExecutor] Job ${patchJobId} has malformed patches.excludeCategories; skipping device to avoid widening install scope past the ring category filter`;
    console.warn(`${message}:`, JSON.stringify(patchesConfig?.excludeCategories));
    captureException(new Error(message));
  } else {
    jobExcludeCategories = parsedExcludeCategories;
  }

  if (malformedCategoryFilter) {
    await markDeviceSkipped(patchJobId, deviceId, 'invalid_patch_categories');
    return { kind: 'skipped', skipped: true, reason: 'Invalid patch category filter' };
  }

  // Category rules were the one snapshot field cast blind while every sibling
  // (sources, apps, categories) is validated loudly — and a
  // matching rule is now TERMINAL in the evaluator, so a malformed entry
  // silently became a deny. Mirror the apps posture: a rule with a usable
  // category but bad shape coerces to an explicit deny (fail-closed, matching
  // what the evaluator's `!rule.autoApprove` would have done — but logged);
  // a rule with no usable category is dropped, loudly.
  const jobCategoryRules: CategoryRule[] = [];
  if (patchesConfig?.categoryRules !== undefined) {
    if (!Array.isArray(patchesConfig.categoryRules)) {
      const message = `[PatchJobExecutor] Job ${patchJobId} has malformed patches.categoryRules; ignoring category rules`;
      console.warn(`${message}:`, JSON.stringify(patchesConfig.categoryRules));
      captureException(new Error(message));
    } else {
      for (const entry of patchesConfig.categoryRules) {
        const parsed = jobCategoryRuleSchema.safeParse(entry);
        if (parsed.success) {
          jobCategoryRules.push(parsed.data);
          continue;
        }
        const e = entry as { category?: unknown } | null;
        if (e !== null && typeof e === 'object' && typeof e.category === 'string' && e.category.length > 0) {
          console.warn(
            `[PatchJobExecutor] Job ${patchJobId} coercing malformed category rule to deny (fail-closed):`,
            JSON.stringify(entry)
          );
          jobCategoryRules.push({ category: e.category, autoApprove: false });
        } else {
          const message = `[PatchJobExecutor] Job ${patchJobId} dropping malformed category rule with unusable category`;
          console.warn(`${message}:`, JSON.stringify(entry));
          captureException(new Error(message));
        }
      }
    }
  }

  // A job that names its patches was approved against the device's CURRENT
  // patch policy and ring: the AI path and the intent's effect digest
  // (manage_patches:install) both judge through `resolvePatchInstallEligibility`,
  // which reads `resolveDevicePatchEvaluationConfig`. So it is judged under that
  // same config here, not the job row (which carries no ring snapshot). The
  // config is used whole: an invalid ring reference keeps `ringReferenceInvalid`
  // and the evaluator denies every candidate, as the resolver does. A resolved
  // ring still goes through the locking read below (#8909).
  let liveConfig: RingConfig | undefined;
  if (requestedPatchIds) {
    let live;
    try {
      // Savepoint: the catch writes the skipped row on this same transaction (#11225).
      live = await dbModule.withDbTransaction(() => resolveDevicePatchEvaluation(deviceId));
    } catch (err) {
      console.error(`[PatchJobExecutor] Failed to resolve the patch policy for device ${deviceId}:`, err instanceof Error ? err.message : err);
      await markDeviceSkipped(patchJobId, deviceId, 'error_resolving_patches');
      return { kind: 'error', error: 'Failed to resolve patches' };
    }
    // The device's ring is disabled or deleted. The evaluator would deny every
    // candidate anyway; record the reason a ring job records (#8909).
    if (live.ringUnavailable) {
      console.warn(`[PatchJobExecutor] Skipping device ${deviceId} of job ${patchJobId}: its update ring is deleted or disabled`);
      await markDeviceSkipped(patchJobId, deviceId, RING_UNAVAILABLE_SKIP_REASON);
      return { kind: 'skipped', skipped: true, reason: 'Update ring deleted or disabled' };
    }
    liveConfig = { ...live.config };
  }

  let ringConfig: RingConfig = liveConfig ?? {
    ringId: patchesConfig?.ringId ?? null,
    categoryRules: jobCategoryRules,
    autoApprove: patchesConfig?.autoApprove ?? {},
    deferralDays: 0,
    categories: jobCategories,
    excludeCategories: jobExcludeCategories,
    sources: jobSources,
    apps: jobApps,
    ringAppRules: jobRingAppRules,
    featureUpdates: parseJobFeatureUpdates(patchesConfig?.ringFeatureUpdates, patchJobId),
    // The ring's outcome switches frozen with the job (#14133); a job frozen
    // before they existed carries neither key and means on.
    ...readSnapshotRingSwitches(patchesConfig),
  };

  // If we have a ringId, load deferralDays and partnerId from the ring.
  // partnerId is threaded into ringConfig so the evaluator can guard against
  // cross-partner ring links (a config policy featurePolicyId is unconstrained).
  //
  // #8909: the ring must still be live at DISPATCH time, not just when the job
  // was created. A deleted ring is soft-deleted (`enabled = false`), so the
  // row survives and only the flag says it is gone; a missing row fails closed
  // the same way. The read takes FOR SHARE and this whole function runs in one
  // transaction that also creates the device command, so:
  //  - a delete/disable that committed first is seen here (the locking read
  //    returns the latest committed row), and the device is skipped;
  //  - a delete/disable still uncommitted makes this read WAIT for it, then
  //    see the disabled row — instead of reading the stale enabled version;
  //  - a delete/disable that arrives after this read waits on the share lock
  //    until this dispatch commits, and its sweep
  //    (services/updateRingQueuedWork.ts) then sees the committed command and
  //    cancels it if it was only queued, never delivered.
  if (ringConfig.ringId) {
    const [ring] = await db
      .select({
        deferralDays: patchPolicies.deferralDays,
        partnerId: patchPolicies.partnerId,
        enabled: patchPolicies.enabled,
      })
      .from(patchPolicies)
      .where(and(eq(patchPolicies.id, ringConfig.ringId), eq(patchPolicies.kind, 'ring')))
      .limit(1)
      .for('share');
    if (!ring || ring.enabled !== true) {
      console.warn(
        `[PatchJobExecutor] Skipping device ${deviceId} of job ${patchJobId}: update ring ${ringConfig.ringId} `
        + `is ${ring ? 'deleted or disabled' : 'missing'} (#8909)`
      );
      await markDeviceSkipped(patchJobId, deviceId, RING_UNAVAILABLE_SKIP_REASON);
      return { kind: 'skipped', skipped: true, reason: 'Update ring deleted or disabled' };
    }

    // A job that names its patches read the ring's rules above WITHOUT a lock.
    // An edit to the ring (an app block, an excluded category) that committed
    // while this dispatch waited on FOR SHARE would otherwise be missed, so the
    // config is read again now: the share lock keeps the ring row as it is
    // until this dispatch commits. If the device now resolves to a different
    // ring (or to none), the locked ring no longer decides and the new one is
    // not locked, so the device is skipped rather than judged under it. Jobs
    // without a list are untouched.
    if (liveConfig) {
      const lockedRingId = ringConfig.ringId;
      let relocked;
      try {
        // Savepoint: the catch writes the skipped row on this same transaction (#11225).
        relocked = await dbModule.withDbTransaction(() => resolveDevicePatchEvaluation(deviceId));
      } catch (err) {
        console.error(`[PatchJobExecutor] Failed to re-read the patch policy for device ${deviceId} under the ring lock:`, err instanceof Error ? err.message : err);
        await markDeviceSkipped(patchJobId, deviceId, 'error_resolving_patches');
        return { kind: 'error', error: 'Failed to resolve patches' };
      }
      if (relocked.config.ringId !== lockedRingId) {
        console.error(
          `[PatchJobExecutor] Skipping device ${deviceId} of job ${patchJobId}: its update ring changed from ${lockedRingId} `
          + `to ${relocked.config.ringId ?? 'none'} during dispatch`
        );
        await markDeviceSkipped(patchJobId, deviceId, 'error_resolving_patches');
        return { kind: 'error', error: 'Failed to resolve patches' };
      }
      ringConfig = { ...relocked.config };
    }
    ringConfig.deferralDays = ring.deferralDays;
    ringConfig.ringPartnerId = ring.partnerId;
  }

  // 1. Resolve approved patches. A job that names its patches also learns which
  //    of them a person's decision keeps out here: each is recorded, so the job
  //    does not read as if it had installed them.
  let approvedPatches;
  const heldSkips: PatchSkip[] = [];
  let everyCandidateHeld = false;
  let everyCandidateDecided = false;
  try {
    // Savepoint: the catch writes the skipped row on this same transaction (#11225).
    //
    // A requested list excludes superseded patches. The AI path judged these
    // ids with `resolvePatchInstallEligibility`, which excludes them, and the
    // intent's effect digest (manage_patches:install) pinned that verdict at
    // approval; with the live config above this is the same evaluation.
    // Installing a patch the approver saw as `superseded` would contradict it.
    // Jobs without a list keep their historical no-exclusion behaviour.
    approvedPatches = await dbModule.withDbTransaction(() => requestedPatchIds
      ? resolveApprovedPatchesForDevice(deviceId, orgId, ringConfig, {
        patchIds: requestedPatchIds,
        excludeSuperseded: true,
        onLeftOut: (entries) => {
          // The list is the job's: a patch this device does not need was never a candidate here.
          const candidates = entries.filter((e) => e.reason !== 'not_outstanding');
          everyCandidateHeld = candidates.length > 0 && candidates.every((e) => e.reason === 'held_version');
          everyCandidateDecided = candidates.length > 0 && candidates.every((e) => leftOutReasonOf(e.reason) !== null);
          for (const { patchId, reason } of candidates) {
            const recorded = reason === 'held_version' ? reason : leftOutReasonOf(reason);
            if (recorded) heldSkips.push({ patchId, reason: recorded });
          }
        },
      })
      : resolveApprovedPatchesForDevice(deviceId, orgId, ringConfig));
  } catch (err) {
    console.error(`[PatchJobExecutor] Failed to resolve patches for device ${deviceId}:`, err instanceof Error ? err.message : err);
    await markDeviceSkipped(patchJobId, deviceId, 'error_resolving_patches');
    return { kind: 'error', error: 'Failed to resolve patches' };
  }

  // Belt and braces over the resolver's own narrowing: never dispatch a patch
  // the job did not name.
  if (requestedPatchIds) {
    const requested = new Set(requestedPatchIds);
    approvedPatches = approvedPatches.filter((p) => requested.has(p.patchId));
  }

  // 2. No approved patches → skip
  if (approvedPatches.length === 0 && requestedPatchIds) {
    // The vendor-lane and "nothing approved" reasons describe every pending
    // update on the device; this job asked about specific ones.
    await recordHeldSkips(patchJobId, deviceId, heldSkips);
    await markDeviceSkipped(patchJobId, deviceId, everyCandidateHeld
      ? ALL_PATCHES_HELD_SKIP_REASON
      : everyCandidateDecided ? ALL_PATCHES_LEFT_OUT_BY_DECISION : REQUESTED_PATCHES_NOT_ELIGIBLE_SKIP_REASON);
    return { kind: 'skipped', skipped: true, reason: 'Requested patches are not eligible' };
  }
  if (approvedPatches.length === 0) {
    // #11243: every pending update left to a vendor lane, or declined or deferred
    // by somebody, is not "nothing approved".
    let why: Awaited<ReturnType<typeof whyNoPendingPatchInstalls>> = null;
    try {
      // Isolated: this runs inside the device transaction, so the read needs its
      // own savepoint for the catch below to contain a failure (CLAUDE.md).
      why = await dbModule.withSystemDbAccessContextIsolated(() =>
        whyNoPendingPatchInstalls(deviceId, orgId, ringConfig));
    } catch (err) {
      // Reason refinement only: fall back to the generic reason, never fail the device.
      console.warn(`[PatchJobExecutor] skip classification failed for device ${deviceId}:`, err instanceof Error ? err.message : err);
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, { patchJobId, deviceId });
    }
    if (why === 'vendor_lane') {
      await markDeviceSkipped(patchJobId, deviceId, ALL_MANAGED_BY_VENDOR_SKIP_REASON);
      return { kind: 'skipped', skipped: true, reason: 'All pending updates are managed by vendor updates' };
    }
    if (why === 'decisions') {
      await markDeviceSkipped(patchJobId, deviceId, ALL_PATCHES_LEFT_OUT_BY_DECISION);
      return { kind: 'skipped', skipped: true, reason: 'All pending updates are declined or deferred' };
    }
    await markDeviceSkipped(patchJobId, deviceId, 'no_approved_patches');
    return { kind: 'skipped', skipped: true, reason: 'No approved patches' };
  }

  // 3. A device that is there starts its install at once, so it takes a place at
  // its site now, or waits for its turn. Two kinds of install are only written
  // down here and take their place when the device claims them: that of an
  // offline device, and one that a maintenance window holds back.
  let sitePlace = false;
  if (device.status === 'online') {
    const maintenance = await checkDeviceMaintenanceWindow(deviceId);
    if (!(maintenance.active && maintenance.suppressPatching)) {
      sitePlace = await takeInstallPlace(device.siteId);
      if (!sitePlace) {
        // A run that an earlier version started: the turns are given from now on.
        if (!patchJob.turnsCheckedAt) {
          await db.update(patchJobs).set({ turnsCheckedAt: sql`now()` }).where(eq(patchJobs.id, patchJobId));
        }
        return { kind: 'waiting' };
      }
    }
  }

  // 4. Send install_patches command
  const patchIds = approvedPatches.map((p) => p.patchId);

  // #4609 W05: the System Restore checkpoint decision is made HERE, when the
  // concrete per-device command is created. Null (no policy, non-Windows)
  // leaves the payload exactly as it was before the feature. A resolution
  // failure fails this device visibly rather than dispatching an install the
  // policy may have wanted protected.
  let restorePoint;
  try {
    restorePoint = await buildRestorePointRequest({
      deviceId,
      orgId,
      osType: device.osType,
      trigger: 'patch',
      label: `install ${patchIds.length} update${patchIds.length === 1 ? '' : 's'}`,
      patchJobId,
    });
  } catch (err) {
    console.error(
      `[PatchJobExecutor] System Restore checkpoint policy resolution failed for device ${deviceId}:`,
      err instanceof Error ? err.message : err,
    );
    captureException(err);
    await recordHeldSkips(patchJobId, deviceId, heldSkips);
    await markDeviceSkipped(patchJobId, deviceId, 'error_resolving_restore_point');
    return { kind: 'error', error: 'Failed to resolve the System Restore checkpoint policy' };
  }

  let patchRecords;
  try {
    patchRecords = await db
      .select({
        id: patches.id,
        source: patches.source,
        externalId: patches.externalId,
        title: patches.title,
        // THIS device's own reported version (#14129), sent as
        // `expectedVersion` on a winget ref for the record only. Never the
        // shared row's version, which other tenants' devices write: null when
        // this device reported none. The join is pinned to this device.
        expectedVersion: devicePatches.availableVersion,
      })
      .from(patches)
      .leftJoin(devicePatches, and(eq(devicePatches.patchId, patches.id), eq(devicePatches.deviceId, deviceId)))
      .where(inArray(patches.id, patchIds));
    // Only alongside a stamped block: the agent's definitions-only skip (W07)
    // needs it, and without a block the payload stays byte-identical. The
    // category is the one the eligibility check read for THIS device
    // (patchSeverityOverlay.ts), never the shared catalog row's.
    if (restorePoint) {
      const categoryByPatchId = new Map(approvedPatches.map((p) => [p.patchId, p.category ?? null]));
      patchRecords = patchRecords.map((record) => ({ ...record, category: categoryByPatchId.get(record.id) ?? null }));
    }
  } catch (err) {
    // No command can exist yet, so the requested row would be a false record.
    await discardRestorePointRequest(restorePoint);
    throw err;
  }

  // Enqueue through the single dispatch seam so offline devices can wait for delivery.
  // `patchJobId` is now in the payload: it is what lets a result arriving days
  // later (or the reaper, or a cancel) find the job this command belongs to.
  const now = new Date();
  const offline = resolvePatchOfflinePolicy(
    targets?.deployment?.offlineBehavior,
    nextOccurrenceFromTargets(patchJob.targets),
    now,
  );
  if (offline.staleDeadline) {
    console.warn(
      `[PatchJobExecutor] job ${patchJobId} device ${deviceId}: targets.scheduleNextOccurrenceAt is in the past; ` +
        'falling back to skipping an offline device instead of queueing an install that would expire immediately'
    );
  }
  // #14129: one payload builder for every install_patches creator. It adds the
  // expected version, the restore flag and (#14133) each winget package's held
  // versions, and the outcome verification flag only for an agent that can
  // verify. The ring's switches decide whether automatic holds count and
  // whether the agent restores a removed app. A patch it refuses (a held
  // version, or an agent too old for a package with held versions) is skipped
  // and the payload is built again without it; nothing installs a held version.
  const refusals: InstallPayloadRefusal[] = [];
  const refusedIds = new Set<string>();
  let remainingRecords = patchRecords;
  let decision;
  for (;;) {
    decision = await buildInstallPatchesPayload({
      orgId: patchJob.orgId,
      agentVersion: device.agentVersion ?? null,
      refs: remainingRecords.map(({ id, expectedVersion, ...record }) => ({
        ...record,
        patchId: id,
        expectedVersion: expectedVersion ?? null,
      })),
      base: {
        patchJobId,
        // Same order as the approved list, minus anything refused.
        patchIds: patchIds.filter((id) => !refusedIds.has(id)),
        ...restorePointPayloadField(restorePoint),
        // Server-side only, like patchJobId (the agent reads neither). A job
        // that names its patches stores no ring, so the ring its eligibility
        // was judged under rides on the command; the ring delete-time sweep
        // (services/updateRingQueuedWork.ts) finds a queued install by it.
        ...(requestedPatchIds && ringConfig.ringId ? { evaluationRingId: ringConfig.ringId } : {}),
        ...(sitePlace ? { [SITE_PLACE_KEY]: true } : {}),
      },
      restoreOnMissing: ringConfig.restorePreviousOnMissing,
      followAutomaticHolds: ringConfig.holdFailingVersions,
    });
    if (decision.ok) break;
    // Every refusal names a ref of this call, so each pass removes at least one.
    for (const r of decision.refused) refusedIds.add(r.patchId);
    refusals.push(...decision.refused);
    remainingRecords = remainingRecords.filter((r) => !refusedIds.has(r.id));
    if (remainingRecords.length === 0) break;
  }
  if (refusals.length > 0) {
    heldSkips.push(...refusals);
    console.warn(
      `[PatchJobExecutor] device ${deviceId} of job ${patchJobId}: ${refusals.length} patch(es) skipped for a version hold`,
      refusals.map((r) => ({ patchId: r.patchId, reason: r.reason, packageId: r.packageId, version: r.version })),
    );
  }
  if (!decision.ok) {
    // Every approved patch was refused: nothing to send. The device closes
    // here, so its per-patch rows can be written before the summary row.
    await discardRestorePointRequest(restorePoint);
    await recordHeldSkips(patchJobId, deviceId, heldSkips);
    await markDeviceSkipped(patchJobId, deviceId, ALL_PATCHES_HELD_SKIP_REASON);
    return { kind: 'skipped', skipped: true, reason: 'Every approved patch is held' };
  }
  if (refusedIds.size > 0) {
    approvedPatches = approvedPatches.filter((p) => !refusedIds.has(p.patchId));
  }
  const res = await dispatchDeviceCommand({
    deviceId,
    type: 'install_patches',
    payload: decision.payload,
    expectedOrgId: patchJob.orgId,
    offlinePolicy: offline.policy,
    // The row is written through this transaction; the push waits for commit
    // (processExecuteDevice runs `deliver`), so a rollback sends nothing.
    deferDelivery: true,
  });

  if (!res.ok) {
    // No command exists, so nothing was asked of the agent.
    await discardRestorePointRequest(restorePoint);
    // An offline device with `offlineBehavior: 'skip'` is still recorded
    // skipped, with the seam's own code as the reason. A stale-deadline
    // fallback gets its own reason so it is not mistaken for a configured skip.
    await recordHeldSkips(patchJobId, deviceId, heldSkips);
    await markDeviceSkipped(
      patchJobId,
      deviceId,
      offline.staleDeadline && res.code === 'device_offline'
        ? 'device_offline_deadline_stale'
        : res.code,
    );
    return { kind: 'error', error: res.error };
  }

  const commandId = res.command?.id;
  if (!commandId) {
    await discardRestorePointRequest(restorePoint);
    await recordHeldSkips(patchJobId, deviceId, heldSkips);
    await markDeviceSkipped(patchJobId, deviceId, 'command_creation_failed');
    return { kind: 'error', error: 'Failed to create command' };
  }

  await linkRestorePointCommand(restorePoint, commandId);

  // The device's rows go in with its command. Nothing is polled: a worker is
  // free again as soon as this install is on its way.
  if (!(await recordDeviceQueued(patchJobId, deviceId, approvedPatches, heldSkips))) {
    // The job was cancelled while this device was prepared.
    console.warn(
      `[PatchJobExecutor] job ${patchJobId} no longer takes device ${deviceId}; `
        + `not sending its install, cancelling command ${commandId}`,
    );
    await cancelRefusedInstall(commandId, restorePoint);
    return { kind: 'error', error: 'job_timed_out_device' };
  }
  return {
    kind: 'queued',
    commandId,
    deliverBy: res.deliverBy ? res.deliverBy.toISOString() : null,
    patchCount: approvedPatches.length,
    ...(res.deliver ? { deliver: res.deliver } : {}),
  };
}

/**
 * The device's rows were refused (the job was cancelled in the meantime),
 * but the `install_patches` row was written through THIS transaction
 * as `pending` with a deliver-by. Left alone it commits, the device installs
 * when it reconnects, and its result lands on a job that no longer tracks it:
 * the finalizer finds no rows and drops it, and its reboot policy never runs.
 *
 * So cancel it here, in the same transaction, through the shared cancel helper
 * (fenced on `pending`; nothing else can have claimed an uncommitted row). Its
 * `install_patches` hook is a deferred door on a device with no result rows, so
 * it writes nothing. The restore
 * point's `requested` row goes too: nothing reaches the agent.
 *
 * Not caught: a failure rolls the whole device transaction back, command
 * included, which is the outcome this is after.
 */
async function cancelRefusedInstall(
  commandId: string,
  restorePoint: Awaited<ReturnType<typeof buildRestorePointRequest>>,
): Promise<void> {
  await cancelDeviceCommands({
    where: and(eq(deviceCommands.id, commandId), eq(deviceCommands.status, 'pending'))!,
    result: { status: 'cancelled', cancelledBy: 'server', reason: 'job_timed_out_device' },
    patchCancelReason: 'job_timed_out_device',
  });
  await discardRestorePointRequest(restorePoint);
}

function synchronousContext(
  orgId: string,
  targets: PreparedDeviceExecution['targets'] | undefined,
  approvedPatches: PreparedDeviceExecution['approvedPatches'],
  installFinishedAt: Date | null = null,
): PatchDeviceContext {
  return {
    orgId,
    installFinishedAt,
    rebootPolicy: targets?.deployment?.rebootPolicy ?? 'if_required',
    approvedPatches: approvedPatches.map(
      (p): ApprovedPatchRef => ({
        patchId: p.patchId,
        externalId: p.externalId,
        requiresReboot: p.requiresReboot,
      }),
    ),
  };
}

/**
 * Moves a device out of `devices_pending` and into `devices_queued`, writing one
 * `queued` `patch_job_results` row per approved patch.
 *
 * The rows are what makes the deferred finalizer possible: approvals are
 * re-evaluated continuously, so re-resolving them when the result lands days
 * later could produce a different set than the one the device was actually
 * handed. They are also the finalizer's idempotency key.
 *
 * Deliberately does NOT call `checkAndFinalizeJob`: a queued device leaves the
 * job non-terminal by construction, and the counters below cannot bring
 * `devicesPending + devicesQueued` to zero.
 *
 * The 35-minute completion check may have run already: with more devices than
 * the worker concurrency, a device that started late reaches this point after it,
 * and was counted as failed there. It is counted as queued from here on, also in
 * a job that check has failed: the install is under way, and its result has a row
 * to land on.
 *
 * Returns `false`, writing nothing, for a cancelled job, and for a device that
 * has rows: the task that sent the install and the sweep that found it gone may
 * both hand it over, and a second time would take another device's pending slot.
 * The caller holds `lockPatchJobDevice`.
 */
async function recordDeviceQueued(
  patchJobId: string,
  deviceId: string,
  approvedPatches: readonly Pick<ApprovedPatchRef, 'patchId' | 'requiresReboot'>[],
  heldSkips: readonly PatchSkip[] = [],
): Promise<boolean> {
  // ONE TRANSACTION, deliberately. The `install_patches` row is ALREADY
  // committed and deliverable by the time this runs, so a partial write here is
  // unrecoverable: with the counter moved but no rows (or some rows and no
  // counter), the device's later terminal — the agent's result, the reaper's
  // expiry — finds a shape the finalizer must treat as "not mine", the outcome
  // is dropped, and the job never reaches devicesPending = devicesQueued = 0.
  // All-or-nothing means the worst case is a retryable task failure instead.
  return db.transaction(async (tx) => {
    const [recorded] = await tx
      .select({ id: patchJobResults.id })
      .from(patchJobResults)
      .where(and(eq(patchJobResults.jobId, patchJobId), eq(patchJobResults.deviceId, deviceId)))
      .limit(1);
    if (recorded) return false;

    // The counter move FIRST, in one UPDATE that reads the counters it moves:
    // the row lock taken here makes the completion check's `devices_failed +
    // devices_pending` see this move, or makes this UPDATE see what the check
    // left, and take the device back out of `devices_failed`.
    const moved = await tx
      .update(patchJobs)
      .set(leavePending('queued'))
      .where(and(eq(patchJobs.id, patchJobId), ne(patchJobs.status, 'cancelled')))
      .returning({ id: patchJobs.id });
    if (moved.length === 0) return false;

    for (const patch of approvedPatches) {
      await tx.insert(patchJobResults).values({
        jobId: patchJobId,
        deviceId,
        patchId: patch.patchId,
        status: 'queued',
        startedAt: null,
        completedAt: null,
        rebootRequired: patch.requiresReboot,
      });
    }
    // Beside the queued rows, so the device always has a non-terminal row and
    // the finalizer still closes it (#14133).
    await recordHeldSkips(patchJobId, deviceId, heldSkips, tx);
    return true;
  });
}

/** The device row the executor writes when every approved patch was refused for a hold (#14133). */
const ALL_PATCHES_HELD_SKIP_REASON = 'all_patches_held';

/**
 * One `skipped` `patch_job_results` row per patch left out of the install
 * (#14133), `errorMessage` its reason (`held_version`,
 * `agent_too_old_for_held_package`, `declined` or `deferred_by_decision`). Written only beside or after the device's
 * own rows (the queued rows, the synchronous terminal, the all-held summary):
 * a device whose only rows are terminal is one the finalizer treats as already
 * closed, and it would drop the agent's result.
 */
async function recordHeldSkips(
  patchJobId: string,
  deviceId: string,
  heldSkips: readonly PatchSkip[],
  executor: Pick<typeof db, 'insert'> = db,
): Promise<void> {
  const now = new Date();
  for (const skip of heldSkips) {
    await executor.insert(patchJobResults).values({
      jobId: patchJobId,
      deviceId,
      patchId: skip.patchId,
      status: 'skipped',
      startedAt: now,
      completedAt: now,
      errorMessage: skip.reason,
      rebootRequired: false,
    });
  }
}

const TERMINAL_COMMAND_STATUSES = new Set(['completed', 'failed', 'cancelled']);

async function readPatchCommand(commandId: string, { lock = false } = {}) {
  const [row] = await runWithSystemDbAccess(() => {
    const read = db.select().from(deviceCommands).where(eq(deviceCommands.id, commandId));
    return lock ? read.for('update').limit(1) : read.limit(1);
  });
  return row;
}

/**
 * Hands over an install that was sent without the device's rows: by a version
 * before this one, whose task waited for the result and is gone. One `queued`
 * row per approved patch, and the device moved from `devices_pending` to
 * `devices_queued`; it is then closed by the doors for the command: the agent's
 * result (`handleInstallPatchesResult`), or the stale-command reaper once the
 * command's own execution budget runs out.
 *
 * A result, or a claim that cancelled the command, that landed before these rows
 * found none, and the finalizer left it: so read the command and record it
 * synchronously if it is terminal. The read locks the command row until these
 * rows are committed, so nothing can close the command in between and miss them.
 */
async function handOffRunningDevice(
  data: ExecutePatchJobDeviceData,
  prep: PreparedDeviceExecution,
  owed: OwedRestart,
): Promise<unknown> {
  const latest = await readPatchCommand(prep.commandId, { lock: true });
  const closed = !latest || TERMINAL_COMMAND_STATUSES.has(latest.status);
  // The claim left these out, so the device does not wait for them. For a command
  // that is over the finalizer below says it: it needs a waiting row to close.
  const leftOut = closed ? new Map<string, PatchLeftOutReason>() : patchesLeftOutByDecision(latest.payload);
  const queued = await recordDeviceQueued(
    data.patchJobId,
    data.deviceId,
    prep.approvedPatches.filter(({ patchId }) => !leftOut.has(patchId)),
    [...leftOut].map(([patchId, reason]) => ({ patchId, reason })),
  );
  if (!queued) {
    // The device was handed over already, or the job was cancelled. Nothing
    // more to record: a second terminal would count the device twice.
    console.warn(
      `[PatchJobExecutor] job ${data.patchJobId} already recorded device ${data.deviceId} or was cancelled `
        + `(command ${prep.commandId}); not handing it over`,
    );
    return {
      deviceId: data.deviceId,
      patchCount: prep.approvedPatches.length,
      commandId: prep.commandId,
      stillRunning: true,
      handedOff: false,
      reason: 'already_recorded_or_cancelled',
    };
  }

  if (closed) {
    return recordDeviceExecution(data, prep, latest ?? null, owed);
  }

  console.log(
    `[PatchJobExecutor] device ${data.deviceId} is still installing (job ${data.patchJobId}, `
      + `command ${prep.commandId}); waiting for the agent's result`,
  );
  return {
    deviceId: data.deviceId,
    patchCount: prep.approvedPatches.length,
    commandId: prep.commandId,
    stillRunning: true,
  };
}

/**
 * Settles a device whose install was sent and whose task is gone: a finished
 * install is recorded with its own result, one still on its way waits for the
 * agent's answer. Sends no install. False when there is nothing to settle.
 */
export async function settleSentPatchInstall(
  data: Pick<ExecutePatchJobDeviceData, 'patchJobId' | 'deviceId' | 'orgId'>,
  targets: unknown,
): Promise<boolean> {
  const owed: OwedRestart = {};
  const settled = await runWithSystemDbAccess(async () => {
    const earlier = await findEarlierPatchInstall(data.patchJobId, data.deviceId);
    if (earlier.kind !== 'in_flight') return false;
    await handOffRunningDevice({ type: 'execute-patch-job-device', ...data }, {
      kind: 'prepared',
      commandId: earlier.commandId,
      approvedPatches: earlier.approvedPatches,
      targets: (targets ?? {}) as PreparedDeviceExecution['targets'],
    }, owed);
    return true;
  });
  if (owed.afterCommit) await owed.afterCommit.run();
  return settled;
}

/** The job's completion check, on demand. Returns what the queued check returns. */
export function checkPatchJobCompletion(patchJobId: string): Promise<unknown> {
  return runWithSystemDbAccess(() => processCheckCompletion({ type: 'check-completion', patchJobId }));
}

/** Ends a run that was interrupted: its devices without an install are recorded as not sent, those with one keep their result. */
export function stopPatchRun(patchJobId: string): Promise<unknown> {
  return runWithSystemDbAccess(() => processCheckCompletion({ type: 'check-completion', patchJobId, stopWaiting: true }));
}

/**
 * The restart a recorded result owes (#14423). `recordDeviceExecution` writes its row through the caller's system
 * transaction and leaves the push here; the caller runs it once that transaction has committed, with no DB context
 * held. Never pushed for a recording that rolled back.
 */
type OwedRestart = { afterCommit?: CommandResultAfterCommit };

/**
 * Thin wrapper over the shared finalizer (#5128 W3). Everything that used to
 * live here — result parsing, the per-patch `patch_job_results` writes, the
 * #4228 reboot evaluation and the `patch_jobs` counters — moved to
 * `services/patchJobFinalizer.ts` so the deferred doors (late agent result,
 * delivery expiry, cancel, supersession) write exactly the same rows this
 * synchronous path does. The context is passed in because this path already
 * holds it and must not re-read the job.
 */
async function recordDeviceExecution(
  data: ExecutePatchJobDeviceData,
  prep: PreparedDeviceExecution,
  finalCommand: Awaited<ReturnType<typeof readPatchCommand>> | null,
  owed: OwedRestart,
): Promise<unknown> {
  // orgId comes off the job payload and processExecuteDevice has already
  // asserted it matches the patch job's org before we get here, so it is safe to
  // use as the cross-tenant guard for the reboot dispatch inside the finalizer.
  const { patchJobId, deviceId, orgId } = data;
  const { approvedPatches, targets } = prep;

  const commandResult = finalCommand?.result as {
    stdout?: string;
    stderr?: string;
    error?: string;
    exitCode?: number;
  } | null;

  // The command is gone, so no result will come. That is the same fact the
  // reaper's execution clock reports, so it takes the same terminal — not a `result` carrying nothing, which would run the agent-result
  // parsing path and log "no patch installed successfully" for a run whose
  // result never arrived at all.
  const terminal: PatchDeviceTerminal = finalCommand?.status === 'cancelled'
    ? {
        kind: 'cancelled',
        reason: (finalCommand.result as { reason?: string } | null)?.reason ?? 'cancelled',
      }
    : finalCommand
    ? {
        kind: 'result',
        commandResult: {
          status: finalCommand.status === 'completed' ? 'completed' : 'failed',
          exitCode: commandResult?.exitCode ?? null,
          stdout: commandResult?.stdout ?? null,
          stderr: commandResult?.stderr ?? null,
          error: commandResult?.error ?? null,
        },
      }
    : { kind: 'timeout', message: 'Command timed out' };

  // The restart is queued through this transaction and pushed by the caller after it commits (#14423).
  const { applied, afterCommit } = await finalizePatchJobDeviceDeliveringAfterCommit({
    patchJobId,
    deviceId,
    commandId: prep.commandId,
    commandPayload: finalCommand?.payload ?? null,
    completedAt: new Date(),
    terminal,
    source: { kind: 'synchronous', context: synchronousContext(orgId, targets, approvedPatches, finalCommand?.completedAt ?? null) },
  });
  if (afterCommit) owed.afterCommit = afterCommit;

  return {
    deviceId,
    patchCount: approvedPatches.length,
    // A device already closed by another door (a cancel, or an expiry that
    // raced this one) is reported as not-applied rather than as a success.
    success: applied && finalCommand?.status === 'completed',
    applied,
  };
}

// ============================================
// Helpers
// ============================================

async function markDeviceSkipped(
  patchJobId: string,
  deviceId: string,
  reason: string,
  countsAs: 'completed' | 'failed' = 'completed',
): Promise<void> {
  // Insert a single summary result for the skipped device. `patch_id` is NULL
  // because no specific patch was targeted — the nil UUID this used to write
  // has no `patches` row and raised 23503 on a real database (#5128 W3).
  await db.insert(patchJobResults).values({
    jobId: patchJobId,
    deviceId,
    patchId: null,
    status: 'skipped',
    startedAt: new Date(),
    completedAt: new Date(),
    errorMessage: reason,
    rebootRequired: false,
  });

  // Update counters — a skipped device counts as completed, unless its run ended without it
  await db
    .update(patchJobs)
    .set(leavePending(countsAs))
    .where(eq(patchJobs.id, patchJobId));

  await checkAndFinalizeJob(patchJobId);
}

// ============================================
// Worker lifecycle
// ============================================

let jobWorker: Worker | null = null;
let deviceWorker: Worker | null = null;

export async function initializePatchJobWorkers(): Promise<void> {
  jobWorker = createPatchJobWorker();
  attachWorkerObservability(jobWorker, 'patchJobWorker');
  deviceWorker = createPatchJobDeviceWorker();
  attachWorkerObservability(deviceWorker, 'patchJobDeviceWorker');
  console.log('[PatchJobExecutor] Workers initialized');
}

export async function shutdownPatchJobWorkers(): Promise<void> {
  await Promise.all([
    jobWorker?.close(),
    deviceWorker?.close(),
    patchJobQueue?.close(),
    patchJobDeviceQueue?.close(),
  ]);
  jobWorker = null;
  deviceWorker = null;
  patchJobQueue = null;
  patchJobDeviceQueue = null;
}

/**
 * Module-level state that the reconcile dedup depends on. Exposed so suites can
 * start each case from a clean slate — the executor is a process singleton.
 */
export const __testOnly = {
  resetWedgedJobReporting(): void {
    reportedWedgedJobIds.clear();
  },
  /**
   * The per-device processor, without its BullMQ wrapper — so an integration
   * test can drive the real prepare → dispatch → record path against real
   * Postgres without a Redis connection.
   */
  processExecuteDevice,
  prepareDeviceExecution,
  processExecutePatchJob,
  processCheckCompletion,
  handOffRunningDevice,
  MAX_PARENT_NOT_RUNNING_RECHECKS,
};
