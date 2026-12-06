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
 * Discovery is one SQL query (`TIME_RELATIVE_GROUP_SQL`); the sweep evaluates
 * nothing itself. The queues coalesce per group, so a sweep that finds a group
 * already waiting adds nothing.
 */
import { Queue, Worker } from 'bullmq';
import { and, eq, isNotNull } from 'drizzle-orm';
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

export interface TimeRelativeGroupSweepDeps {
  enqueueOrg?: (groupId: string, reason: OrgGroupEvaluationReason) => Promise<unknown>;
  enqueuePartner?: (groupId: string, reason: string) => Promise<unknown>;
}

export async function runTimeRelativeGroupSweep(
  deps: TimeRelativeGroupSweepDeps = {},
): Promise<{ orgGroups: number; partnerGroups: number }> {
  if (hasDbAccessContext()) throw new Error('time-relative group sweep requires no ambient DB context');
  const enqueueOrg = deps.enqueueOrg ?? requestOrgGroupEvaluation;
  const enqueuePartner = deps.enqueuePartner ?? schedulePartnerGroupEvaluation;
  const groups = await withSystemDbAccessContext(() => db.select({ id: deviceGroups.id, orgId: deviceGroups.orgId })
    .from(deviceGroups)
    .where(and(eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions), TIME_RELATIVE_GROUP_SQL)),
  'timeRelativeGroupSweep.discovery');

  let orgGroups = 0;
  let partnerGroups = 0;
  const failures: unknown[] = [];
  for (const group of groups) {
    try {
      if (group.orgId === null) {
        await enqueuePartner(group.id, REASON);
        partnerGroups += 1;
      } else {
        await enqueueOrg(group.id, REASON);
        orgGroups += 1;
      }
    } catch (error) {
      console.error(`[TimeRelativeGroupSweep] enqueue failed for group ${group.id}:`, error);
      failures.push(error);
    }
  }
  // The sweep is the only producer for these groups: a failed enqueue rejects
  // the run so BullMQ retries it and the failure is visible.
  if (failures.length > 0) {
    throw new AggregateError(failures, `time-relative group sweep: ${failures.length} of ${groups.length} enqueues failed`);
  }
  return { orgGroups, partnerGroups };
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
