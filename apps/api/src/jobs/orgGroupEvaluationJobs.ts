/**
 * The org-group evaluation queue (#13184 W1a, contract C3): whole-group
 * evaluations of org-owned dynamic groups that do not run inside a save.
 * Producers: Refresh (`POST /groups/:id/evaluate`), the time-relative sweep
 * and its pending backstop, the software sweep, the one-time stamp of groups
 * that existed before evaluation state, and the groups whose rules reference
 * a group whose members a queued evaluation changed.
 *
 * One job per group (`org-group-eval-<groupId>`): a request while one waits
 * coalesces into it. A request while one runs adds a follow-up, because the
 * running job may have read the group before the change that asked for it.
 *
 * Each job runs `evaluateOrgGroupUnderRowLock` (services/orgGroupEvaluation.ts):
 * the group's row lock, the evaluation and its stamp in one fresh system
 * transaction. When the members changed, the org groups whose rules reference
 * the group directly are enqueued (not evaluated here), and a chain follows by
 * the same rule. Nothing is enqueued when nothing changed, unless an earlier
 * evaluation changed the members and its fan-out did not finish: the group row
 * then still carries its fan-out mark (`fan_out_owed_at`, #13430), which the
 * evaluation that changed the members set in its own transaction.
 *
 * A failed evaluation is recorded on the group (`evaluation_failed_at`) and
 * the job still fails, so BullMQ retries it.
 */
import { Queue, Worker, type Job } from 'bullmq';
import { and, isNotNull, isNull, eq, lt } from 'drizzle-orm';
import { db, runAfterDbContextCommit, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { deviceGroups } from '../db/schema';
import { bullmqJobId, isReusableState } from '../services/bullmqUtils';
import {
  clearOrgGroupFanOutMark, evaluateOrgGroupUnderRowLock, orgGroupsReferencing, readOrgGroupFanOutMark,
  recordOrgGroupEvaluationFailure, type OrgGroupWholeEvaluation,
} from '../services/orgGroupEvaluation';
import { getBullMQConnection, getRedis } from '../services/redis';
import { attachWorkerObservability } from './workerObservability';

export const ORG_GROUP_EVALUATION_QUEUE = 'org-group-evaluation';
const JOB_NAME = 'org-group-evaluation';
/** A short wait so a burst of requests for one group coalesces into one run. */
const ORG_GROUP_EVALUATION_DELAY_MS = 2000;
const WORKER_CONCURRENCY = 2;

export type OrgGroupEvaluationReason =
  | 'refresh'
  | 'conversion'
  | 'time_relative_sweep'
  | 'periodic_sweep'
  | 'initial_stamp'
  | 'referenced_group_changed'
  | 'pending_backstop'
  | 'fan_out_backstop'
  | 'status_backstop'
  | 'age_backstop';

export interface OrgGroupEvaluationJobData {
  type: 'org-group-evaluation';
  groupId: string;
  reason: OrgGroupEvaluationReason;
  queuedAt: string;
  /**
   * Written by releases before the fan-out mark moved to the group row
   * (#13430). A job queued by one of them may still carry it at upgrade: it
   * still means the fan-out is owed. Nothing writes it now.
   */
  fanOutOwed?: boolean;
}

export function orgGroupEvaluationJobId(groupId: string): string {
  return bullmqJobId('org-group-eval', groupId);
}

let queue: Queue<OrgGroupEvaluationJobData> | null = null;
let worker: Worker<OrgGroupEvaluationJobData> | null = null;

export function getOrgGroupEvaluationQueue(): Queue<OrgGroupEvaluationJobData> {
  if (!queue) queue = new Queue<OrgGroupEvaluationJobData>(ORG_GROUP_EVALUATION_QUEUE, { connection: getBullMQConnection() });
  return queue;
}

function jobOptions(jobId: string) {
  return {
    jobId,
    delay: ORG_GROUP_EVALUATION_DELAY_MS,
    attempts: 3,
    backoff: { type: 'exponential' as const, delay: 1000 },
    removeOnComplete: { count: 200 },
    removeOnFail: { count: 200 },
  };
}

/**
 * Adds the job under `jobId` unless one is already waiting there. Returns
 * 'running' when the job under `jobId` is being processed, so the caller can
 * try the follow-up id.
 */
async function addOrCoalesce(target: Queue<OrgGroupEvaluationJobData>, jobId: string, data: OrgGroupEvaluationJobData): Promise<'queued' | 'running'> {
  const existing = await target.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (isReusableState(state)) return state === 'active' ? 'running' : 'queued';
    // A completed or failed record under this id would swallow the add.
    await existing.remove();
  }
  await target.add(JOB_NAME, data, jobOptions(jobId));
  return 'queued';
}

/**
 * Enqueues (or coalesces into) the evaluation of one org group. Throws on a
 * Redis failure; request paths that must not fail use the after-commit form.
 */
export async function requestOrgGroupEvaluation(groupId: string, reason: OrgGroupEvaluationReason): Promise<void> {
  const target = getOrgGroupEvaluationQueue();
  const data: OrgGroupEvaluationJobData = { type: 'org-group-evaluation', groupId, reason, queuedAt: new Date().toISOString() };
  const jobId = orgGroupEvaluationJobId(groupId);
  if (await addOrCoalesce(target, jobId, data) === 'queued') return;
  const followUp = bullmqJobId(jobId, 'follow-up');
  if (await addOrCoalesce(target, followUp, data) === 'queued') return;
  // The follow-up is running too: one more run after it covers this request.
  await target.add(JOB_NAME, data, jobOptions(bullmqJobId(followUp, Date.now())));
}

/** Enqueues once the caller's outermost transaction commits; a rollback drops it. */
export function requestOrgGroupEvaluationAfterCommit(groupId: string, reason: OrgGroupEvaluationReason): void {
  runAfterDbContextCommit(`orgGroupEvaluation.${reason}`, async () => {
    try {
      await requestOrgGroupEvaluation(groupId, reason);
    } catch (error) {
      console.error(`[OrgGroupEvaluation] Failed to enqueue ${groupId} (${reason}):`, error);
    }
  });
}

export interface OrgGroupEvaluationDeps {
  enqueue?: (groupId: string, reason: OrgGroupEvaluationReason) => Promise<void>;
}

export type OrgGroupEvaluationResult = OrgGroupWholeEvaluation & { referencingEnqueued: number };

/**
 * Evaluates one org group, then enqueues the org groups whose rules reference
 * it when its members changed, at least once: the evaluation marks the group
 * row as owing that fan-out in the transaction that changes the members, a
 * failed read or enqueue fails the caller (a job, which BullMQ retries, or the
 * software sweep, which fails and is retried), and any later evaluation of the
 * group fans out from the mark even though it finds nothing left to change.
 * The time-relative sweep queues a group whose mark is left behind.
 *
 * A failed evaluation records its time on the group, and still repays a
 * fan-out an earlier evaluation left owed (a group whose evaluation keeps
 * failing would otherwise hold that debt forever), before it is rethrown.
 */
export async function processOrgGroupEvaluation(
  data: Pick<OrgGroupEvaluationJobData, 'groupId' | 'reason' | 'fanOutOwed'>,
  deps: OrgGroupEvaluationDeps = {},
): Promise<OrgGroupEvaluationResult> {
  const enqueue = deps.enqueue ?? requestOrgGroupEvaluation;
  const attemptStartedAt = new Date();
  let evaluation: OrgGroupWholeEvaluation;
  try {
    evaluation = await evaluateOrgGroupUnderRowLock(data.groupId);
  } catch (error) {
    await recordEvaluationFailure(data.groupId, attemptStartedAt);
    await repayOwedFanOut(data.groupId, enqueue);
    throw error;
  }
  const changed = evaluation.status === 'evaluated' && evaluation.added + evaluation.removed > 0;
  const owed = changed || evaluation.fanOutOwedAt !== null || data.fanOutOwed === true;
  if (evaluation.orgId === null || !owed) return { ...evaluation, referencingEnqueued: 0 };
  // The members changed and are committed (now or in an earlier evaluation):
  // the groups that reference this one read stale members until they are
  // evaluated too. A failure here throws, and the mark stays on the row.
  const referencingEnqueued = await enqueueReferencingGroups(data.groupId, evaluation.orgId, enqueue);
  if (evaluation.fanOutOwedAt !== null) await clearFanOutMark(data.groupId, evaluation.fanOutOwedAt);
  return { ...evaluation, referencingEnqueued };
}

/** Enqueues every org group whose rule references `groupId`; throws once all were tried if any failed. */
async function enqueueReferencingGroups(
  groupId: string,
  orgId: string,
  enqueue: NonNullable<OrgGroupEvaluationDeps['enqueue']>,
): Promise<number> {
  const referencing = (await orgGroupsReferencing(orgId, groupId)).filter((id) => id !== groupId);
  let enqueued = 0;
  const failures: unknown[] = [];
  for (const id of referencing) {
    try {
      await enqueue(id, 'referenced_group_changed');
      enqueued += 1;
    } catch (error) {
      console.error(`[OrgGroupEvaluation] Failed to enqueue referencing group ${id} of ${groupId}:`, error);
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures,
      `org group ${groupId}: ${failures.length} of ${referencing.length} referencing-group enqueues failed`);
  }
  return enqueued;
}

/** The evaluation's own error is what the caller sees; a failure to record it is logged. */
async function recordEvaluationFailure(groupId: string, attemptStartedAt: Date): Promise<void> {
  try {
    await recordOrgGroupEvaluationFailure(groupId, attemptStartedAt);
  } catch (error) {
    console.error(`[OrgGroupEvaluation] could not record the failed evaluation of ${groupId}:`, error);
  }
}

/**
 * After a failed evaluation: the fan-out an earlier evaluation committed and
 * left owed is still owed, whatever this evaluation would have found. A
 * failure here is logged and the mark stays for the next attempt or the
 * sweep; the evaluation's error is what the caller sees.
 */
async function repayOwedFanOut(groupId: string, enqueue: NonNullable<OrgGroupEvaluationDeps['enqueue']>): Promise<void> {
  try {
    const owed = await readOrgGroupFanOutMark(groupId);
    if (!owed) return;
    await enqueueReferencingGroups(groupId, owed.orgId, enqueue);
    await clearFanOutMark(groupId, owed.fanOutOwedAt);
  } catch (error) {
    console.error(`[OrgGroupEvaluation] could not repay the owed fan-out of ${groupId} after its evaluation failed:`, error);
  }
}

/**
 * The fan-out is done. A failure to clear does not fail the caller: the mark
 * stays, and the next evaluation of the group or the sweep's backstop fans
 * out again (redundant, not lost). Logged as an error because a clear that
 * keeps failing repeats that fan-out every sweep.
 */
async function clearFanOutMark(groupId: string, mark: Date): Promise<void> {
  try {
    await clearOrgGroupFanOutMark(groupId, mark);
  } catch (error) {
    console.error(`[OrgGroupEvaluation] could not clear the fan-out mark of ${groupId} (set ${mark.toISOString()}):`, error);
  }
}

/** The worker's processor. */
export function processOrgGroupEvaluationJob(
  job: Pick<Job<OrgGroupEvaluationJobData>, 'data'>,
  deps: OrgGroupEvaluationDeps = {},
): Promise<OrgGroupEvaluationResult> {
  return processOrgGroupEvaluation(job.data, deps);
}

/** Redis marker: the one-time stamp of groups evaluated before evaluation state existed has run. */
export const ORG_GROUP_INITIAL_STAMP_DONE_KEY = 'device-groups:org-initial-stamp:done:v1';

/**
 * Enqueues `initial_stamp` for every dynamic org group with a rule, no
 * evaluated time and an evaluated revision behind its rule revision (a group
 * whose stored rule is not a rule has its revision brought up to date and no
 * time), once: the marker is set only when every enqueue succeeded,
 * so a failure is retried at the next worker start. Replicas starting together
 * enqueue the same job ids, which coalesce.
 */
export async function runOrgGroupInitialStamp(deps: OrgGroupEvaluationDeps = {}): Promise<{ skipped: boolean; enqueued: number; failed: number }> {
  const enqueue = deps.enqueue ?? requestOrgGroupEvaluation;
  const redis = getRedis();
  try {
    if (await redis?.get(ORG_GROUP_INITIAL_STAMP_DONE_KEY)) return { skipped: true, enqueued: 0, failed: 0 };
  } catch (error) {
    console.warn('[OrgGroupEvaluation] could not read the initial stamp marker; running it', error);
  }
  const groups = await runOutsideDbContext(() => withSystemDbAccessContext(() => db.select({ id: deviceGroups.id }).from(deviceGroups)
    .where(and(isNotNull(deviceGroups.orgId), eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions), isNull(deviceGroups.evaluatedAt),
      lt(deviceGroups.evaluatedRevision, deviceGroups.filterRevision))),
  'orgGroupEvaluation.initialStamp.discovery'));
  let enqueued = 0;
  let failed = 0;
  for (const group of groups) {
    try {
      await enqueue(group.id, 'initial_stamp');
      enqueued += 1;
    } catch (error) {
      failed += 1;
      console.error(`[OrgGroupEvaluation] initial stamp enqueue failed for ${group.id}:`, error);
    }
  }
  if (failed === 0) {
    try {
      await redis?.set(ORG_GROUP_INITIAL_STAMP_DONE_KEY, new Date().toISOString());
    } catch (error) {
      // Without the marker the next start enqueues again: the jobs coalesce.
      console.warn('[OrgGroupEvaluation] could not record the initial stamp marker', error);
    }
  }
  return { skipped: false, enqueued, failed };
}

export function createOrgGroupEvaluationWorker(): Worker<OrgGroupEvaluationJobData> {
  return new Worker<OrgGroupEvaluationJobData>(
    ORG_GROUP_EVALUATION_QUEUE,
    (job: Job<OrgGroupEvaluationJobData>) => processOrgGroupEvaluationJob(job),
    { connection: getBullMQConnection(), concurrency: WORKER_CONCURRENCY },
  );
}

export async function initializeOrgGroupEvaluationJobs(): Promise<void> {
  worker = createOrgGroupEvaluationWorker();
  attachWorkerObservability(worker, 'orgGroupEvaluationWorker');
  worker.on('error', (error) => console.error('[OrgGroupEvaluation] worker error:', error));
  worker.on('failed', (job, error) => console.error(`[OrgGroupEvaluation] job ${job?.id} failed:`, error));
  // Not awaited past a failure: a start must not fail because the stamp could not be queued.
  try {
    const stamp = await runOrgGroupInitialStamp();
    if (!stamp.skipped) console.log(`[OrgGroupEvaluation] initial stamp enqueued ${stamp.enqueued} group(s), ${stamp.failed} failed`);
  } catch (error) {
    console.error('[OrgGroupEvaluation] initial stamp failed; it runs again at the next start:', error);
  }
}

export async function shutdownOrgGroupEvaluationJobs(): Promise<void> {
  if (worker) { await worker.close(); worker = null; }
  if (queue) { await queue.close(); queue = null; }
}
