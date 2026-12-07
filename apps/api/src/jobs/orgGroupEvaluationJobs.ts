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
 * attempt of the same job changed the members and failed before enqueueing
 * them (`fanOutOwed`).
 */
import { Queue, Worker, type Job } from 'bullmq';
import { and, isNotNull, isNull, eq, lt } from 'drizzle-orm';
import { db, runAfterDbContextCommit, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { deviceGroups } from '../db/schema';
import { bullmqJobId, isReusableState } from '../services/bullmqUtils';
import { evaluateOrgGroupUnderRowLock, orgGroupsReferencing, type OrgGroupWholeEvaluation } from '../services/orgGroupEvaluation';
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
  | 'pending_backstop';

export interface OrgGroupEvaluationJobData {
  type: 'org-group-evaluation';
  groupId: string;
  reason: OrgGroupEvaluationReason;
  queuedAt: string;
  /**
   * Set before the evaluation, cleared once the referencing groups are all
   * enqueued: an attempt that starts with it set owes their fan-out even when
   * its own evaluation changes nothing (an earlier attempt committed the
   * change and failed before enqueueing them).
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
  /**
   * Persists the fan-out mark on the job (the worker passes BullMQ's
   * `job.updateData`). A direct call without it still fans out and throws on
   * a failure, but a retry of that caller does not know a fan-out is owed.
   */
  setFanOutOwed?: (owed: boolean) => Promise<void>;
}

export type OrgGroupEvaluationResult = OrgGroupWholeEvaluation & { referencingEnqueued: number };

/**
 * Evaluates one org group, then enqueues the org groups whose rules reference
 * it when its members changed, at least once: the job is marked as owing that
 * fan-out before the evaluation, a failed read or enqueue fails the job so
 * BullMQ retries it, and the retry fans out from the mark even though its own
 * evaluation finds nothing left to change.
 */
export async function processOrgGroupEvaluation(
  data: Pick<OrgGroupEvaluationJobData, 'groupId' | 'reason' | 'fanOutOwed'>,
  deps: OrgGroupEvaluationDeps = {},
): Promise<OrgGroupEvaluationResult> {
  const enqueue = deps.enqueue ?? requestOrgGroupEvaluation;
  const owedAtStart = data.fanOutOwed === true;
  if (!owedAtStart) await deps.setFanOutOwed?.(true);
  const evaluation = await evaluateOrgGroupUnderRowLock(data.groupId);
  const changed = evaluation.status === 'evaluated' && evaluation.added + evaluation.removed > 0;
  if (evaluation.orgId === null || (!changed && !owedAtStart)) {
    await clearFanOutMark(data.groupId, deps);
    return { ...evaluation, referencingEnqueued: 0 };
  }
  // The members changed and are committed (now or in an earlier attempt): the
  // groups that reference this one read stale members until they are
  // evaluated too. A failure here throws, and the mark stays for the retry.
  const referencing = (await orgGroupsReferencing(evaluation.orgId, data.groupId)).filter((id) => id !== data.groupId);
  let referencingEnqueued = 0;
  const failures: unknown[] = [];
  for (const id of referencing) {
    try {
      await enqueue(id, 'referenced_group_changed');
      referencingEnqueued += 1;
    } catch (error) {
      console.error(`[OrgGroupEvaluation] Failed to enqueue referencing group ${id} of ${data.groupId}:`, error);
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures,
      `org group ${data.groupId}: ${failures.length} of ${referencing.length} referencing-group enqueues failed`);
  }
  await clearFanOutMark(data.groupId, deps);
  return { ...evaluation, referencingEnqueued };
}

/** The fan-out is done; a failure to clear only costs a redundant fan-out if this job runs again. */
async function clearFanOutMark(groupId: string, deps: OrgGroupEvaluationDeps): Promise<void> {
  try {
    await deps.setFanOutOwed?.(false);
  } catch (error) {
    console.warn(`[OrgGroupEvaluation] could not clear the fan-out mark of ${groupId}:`, error);
  }
}

/** The worker's processor: the fan-out mark lives on the job's data. */
export function processOrgGroupEvaluationJob(
  job: Pick<Job<OrgGroupEvaluationJobData>, 'data' | 'updateData'>,
  deps: Omit<OrgGroupEvaluationDeps, 'setFanOutOwed'> = {},
): Promise<OrgGroupEvaluationResult> {
  return processOrgGroupEvaluation(job.data, {
    ...deps,
    setFanOutOwed: (owed) => job.updateData({ ...job.data, fanOutOwed: owed }),
  });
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
