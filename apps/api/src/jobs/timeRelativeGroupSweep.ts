/**
 * The time-relative group sweep (#13184 W1a, contract C5).
 *
 * A rule that compares against the current time (`withinLast`,
 * `notWithinLast`, `daysSinceLastSeen`, `daysSinceEnrolled`,
 * `logShippingFailing`) can change who is in a group when nothing about a
 * device is written, so no device event re-evaluates it. Four times an hour
 * this sweep queues an evaluation of every dynamic group with such a rule:
 * org groups on the org-group evaluation queue, partner groups on the partner
 * queue. The stated maximum lag for these rules is 15 minutes.
 *
 * Each run is also the backstop for org groups that read `pending` (their
 * evaluated revision is behind their rule revision): a queued evaluation that
 * exhausted its attempts, or a one-time initial stamp whose enqueue or
 * discovery failed, leaves such a group, and this run queues it again
 * (`pending_backstop`), at most `PENDING_BACKSTOP_BATCH` per run in id order.
 *
 * Discovery is two SQL queries, each in its own system transaction
 * (`TIME_RELATIVE_GROUP_SQL`, then the pending backstop); the sweep evaluates
 * nothing itself. The queues coalesce per group, so a sweep that finds a group
 * already waiting adds nothing, and a group both queries find is queued once.
 */
import { Queue, Worker } from 'bullmq';
import { and, asc, eq, isNotNull, lt } from 'drizzle-orm';
import { db, hasDbAccessContext, withSystemDbAccessContext } from '../db';
import { deviceGroups } from '../db/schema';
import { TIME_RELATIVE_GROUP_SQL } from '../services/groupFilterRefs';
import { getBullMQConnection } from '../services/redis';
import { requestOrgGroupEvaluation, type OrgGroupEvaluationReason } from './orgGroupEvaluationJobs';
import { schedulePartnerGroupEvaluation } from './partnerGroupEvaluationJobs';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';

export const TIME_RELATIVE_GROUP_SWEEP_QUEUE = 'device-group-time-relative-sweep';
const JOB_NAME = 'time-relative-group-sweep';
const REASON: OrgGroupEvaluationReason = 'time_relative_sweep';
const PENDING_REASON: OrgGroupEvaluationReason = 'pending_backstop';
/** The most pending org groups one run queues. */
export const PENDING_BACKSTOP_BATCH = 500;

export interface TimeRelativeGroupSweepDeps {
  enqueueOrg?: (groupId: string, reason: OrgGroupEvaluationReason) => Promise<unknown>;
  enqueuePartner?: (groupId: string, reason: string) => Promise<unknown>;
  pendingBatchLimit?: number;
}

/** Org groups with a rule whose evaluated revision is behind: the SQL form of reading `pending` (C2). */
function discoverPendingOrgGroups(limit: number): Promise<Array<{ id: string }>> {
  return withSystemDbAccessContext(() => db.select({ id: deviceGroups.id })
    .from(deviceGroups)
    .where(and(isNotNull(deviceGroups.orgId), eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions),
      lt(deviceGroups.evaluatedRevision, deviceGroups.filterRevision)))
    .orderBy(asc(deviceGroups.id))
    .limit(limit),
  'timeRelativeGroupSweep.pendingDiscovery');
}

export async function runTimeRelativeGroupSweep(
  deps: TimeRelativeGroupSweepDeps = {},
): Promise<{ orgGroups: number; partnerGroups: number; pendingGroups: number }> {
  if (hasDbAccessContext()) throw new Error('time-relative group sweep requires no ambient DB context');
  const enqueueOrg = deps.enqueueOrg ?? requestOrgGroupEvaluation;
  const enqueuePartner = deps.enqueuePartner ?? schedulePartnerGroupEvaluation;
  const pendingLimit = deps.pendingBatchLimit ?? PENDING_BACKSTOP_BATCH;
  const groups = await withSystemDbAccessContext(() => db.select({ id: deviceGroups.id, orgId: deviceGroups.orgId })
    .from(deviceGroups)
    .where(and(eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions), TIME_RELATIVE_GROUP_SQL)),
  'timeRelativeGroupSweep.discovery');
  const pending = await discoverPendingOrgGroups(pendingLimit);
  if (pending.length >= pendingLimit) {
    console.warn(`[TimeRelativeGroupSweep] ${pending.length} pending org groups queued this run, the most one run queues; the rest wait for the next run`);
  }

  let orgGroups = 0;
  let partnerGroups = 0;
  let pendingGroups = 0;
  const queuedOrgIds = new Set<string>();
  const failures: unknown[] = [];
  for (const group of groups) {
    try {
      if (group.orgId === null) {
        await enqueuePartner(group.id, REASON);
        partnerGroups += 1;
      } else {
        queuedOrgIds.add(group.id);
        await enqueueOrg(group.id, REASON);
        orgGroups += 1;
      }
    } catch (error) {
      console.error(`[TimeRelativeGroupSweep] enqueue failed for group ${group.id}:`, error);
      failures.push(error);
    }
  }
  const pendingToQueue = pending.filter((group) => !queuedOrgIds.has(group.id));
  for (const group of pendingToQueue) {
    try {
      await enqueueOrg(group.id, PENDING_REASON);
      pendingGroups += 1;
    } catch (error) {
      console.error(`[TimeRelativeGroupSweep] pending backstop enqueue failed for group ${group.id}:`, error);
      failures.push(error);
    }
  }
  // The sweep is the only producer for these groups: a failed enqueue rejects
  // the run so BullMQ retries it and the failure is visible.
  if (failures.length > 0) {
    throw new AggregateError(failures,
      `time-relative group sweep: ${failures.length} of ${groups.length + pendingToQueue.length} enqueues failed`);
  }
  return { orgGroups, partnerGroups, pendingGroups };
}

let queue: Queue | null = null;
let worker: Worker | null = null;

function getQueue(): Queue {
  if (!queue) queue = new Queue(TIME_RELATIVE_GROUP_SWEEP_QUEUE, { connection: getBullMQConnection() });
  return queue;
}

export async function scheduleTimeRelativeGroupSweep(): Promise<void> {
  const target = getQueue();
  for (const job of await target.getRepeatableJobs()) {
    if (job.name === JOB_NAME) await target.removeRepeatableByKey(job.key);
  }
  await target.add(JOB_NAME, { queuedAt: new Date().toISOString() }, {
    jobId: JOB_NAME,
    repeat: { pattern: jobSchedule('device-group-time-relative-sweep') },
    attempts: 3,
    backoff: { type: 'exponential', delay: 30_000 },
    removeOnComplete: { count: 20 },
    removeOnFail: { count: 50 },
  });
}

export async function initializeTimeRelativeGroupSweep(): Promise<void> {
  worker = new Worker(TIME_RELATIVE_GROUP_SWEEP_QUEUE, () => runTimeRelativeGroupSweep(), { connection: getBullMQConnection(), concurrency: 1 });
  attachWorkerObservability(worker, 'timeRelativeGroupSweepWorker');
  worker.on('error', (error) => console.error('[TimeRelativeGroupSweep] worker error:', error));
  worker.on('failed', (job, error) => console.error(`[TimeRelativeGroupSweep] sweep ${job?.id} failed:`, error));
  await scheduleTimeRelativeGroupSweep();
}

export async function shutdownTimeRelativeGroupSweep(): Promise<void> {
  if (worker) { await worker.close(); worker = null; }
  if (queue) { await queue.close(); queue = null; }
}
