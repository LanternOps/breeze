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
 * Three more backstops (#13430), each at most `BACKSTOP_BATCH` org groups per
 * run:
 *   - fan-out (`fan_out_backstop`), oldest mark first: an org group whose row still carries a
 *     fan-out mark older than `FAN_OUT_BACKSTOP_GRACE_MS` changed its members
 *     but did not finish queueing the groups whose rules reference it (a job
 *     that used all its attempts, or the software sweep's direct evaluation).
 *     Its queued evaluation fans out from the mark.
 *   - status (`status_backstop`), oldest stamp first: an org group whose rule uses Status, last
 *     stamped by a whole evaluation more than `WHOLE_EVALUATION_MAX_AGE_MS` ago
 *     (a group never stamped reads pending, and the pending backstop has it). A
 *     device's status change re-evaluates such groups through the per-device
 *     queue, which does not stamp the group; a request lost there (Redis
 *     unavailable, a job out of attempts, a process that stopped between the
 *     write and the enqueue) is caught up here within the hour. A group whose
 *     evaluation failed within the hour is left for a later run. Partner
 *     groups are not included: the 6-hourly partner sweep evaluates them all.
 *   - age (`age_backstop`), oldest stamp first: every other org group, by the
 *     same rule. The members follow the per-device queue too, and the next
 *     report of a device says nothing about a change that is already stored.
 *     Measured with 200 groups on 5,000 devices, nothing to change: 15 to 20 ms
 *     a group, about 115 ms for a software rule, 6.5 s for all of them. A
 *     fleet with more groups than four runs queue has a longer round, and the
 *     budget is its own so that Status groups keep theirs.
 *
 * Discovery is five SQL queries over `device_groups`, each in its own system
 * transaction (`TIME_RELATIVE_GROUP_SQL`, then the four backstops), with no
 * join; the backstop queries return at most their batch each. The
 * sweep evaluates nothing itself. The queues coalesce per group, so a sweep
 * that finds a group already waiting adds nothing, and a group several
 * queries find is queued once, under the first query's reason.
 */
import { Queue, Worker } from 'bullmq';
import { and, asc, eq, isNotNull, isNull, lt, not, or, sql } from 'drizzle-orm';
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
/** The most org groups one run queues for each of the fan-out, status and age backstops. */
export const BACKSTOP_BATCH = 500;
/**
 * How old a fan-out mark is before the sweep queues its group: a mark this
 * young most likely belongs to a job that is still fanning out or retrying.
 */
export const FAN_OUT_BACKSTOP_GRACE_MS = 5 * 60_000;
/** The status and age backstops queue an org group whose last whole evaluation is older: every 60 to 75 minutes. */
export const WHOLE_EVALUATION_MAX_AGE_MS = 60 * 60_000;

export interface TimeRelativeGroupSweepDeps {
  enqueueOrg?: (groupId: string, reason: OrgGroupEvaluationReason) => Promise<unknown>;
  enqueuePartner?: (groupId: string, reason: string) => Promise<unknown>;
  pendingBatchLimit?: number;
  backstopBatchLimit?: number;
  now?: () => number;
}

export interface TimeRelativeGroupSweepResult {
  orgGroups: number;
  partnerGroups: number;
  pendingGroups: number;
  fanOutGroups: number;
  statusGroups: number;
  agedGroups: number;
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

/** Org groups whose fan-out mark outlived the grace: their referencing groups were never all queued. */
function discoverFanOutOwedOrgGroups(limit: number, now: number): Promise<Array<{ id: string }>> {
  return withSystemDbAccessContext(() => db.select({ id: deviceGroups.id })
    .from(deviceGroups)
    .where(and(isNotNull(deviceGroups.orgId), lt(deviceGroups.fanOutOwedAt, new Date(now - FAN_OUT_BACKSTOP_GRACE_MS))))
    .orderBy(asc(deviceGroups.fanOutOwedAt))
    .limit(limit),
  'timeRelativeGroupSweep.fanOutDiscovery');
}

/** A field list that was never stored reads as one without Status. */
const USES_STATUS = sql`coalesce(${'status'} = any(${deviceGroups.filterFieldsUsed}), false)`;

/** Org groups that no whole evaluation stamped within the hour: those whose rule uses Status, or the others. */
function discoverStaleOrgGroups(rule: 'status' | 'other', limit: number, now: number): Promise<Array<{ id: string }>> {
  const cutoff = new Date(now - WHOLE_EVALUATION_MAX_AGE_MS);
  return withSystemDbAccessContext(() => db.select({ id: deviceGroups.id })
    .from(deviceGroups)
    .where(and(isNotNull(deviceGroups.orgId), eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions),
      // A stored value that is a rule (`isFilterConditionGroup`): one that is
      // not is never evaluated or stamped, and would be queued every run.
      sql`jsonb_typeof(${deviceGroups.filterConditions} -> 'conditions') = 'array'`,
      sql`jsonb_typeof(${deviceGroups.filterConditions} -> 'operator') = 'string'`,
      rule === 'status' ? USES_STATUS : not(USES_STATUS),
      lt(deviceGroups.evaluatedAt, cutoff),
      // A group whose evaluation keeps failing is tried at most once an hour,
      // so it cannot hold the batch from the groups behind it.
      or(isNull(deviceGroups.evaluationFailedAt), lt(deviceGroups.evaluationFailedAt, cutoff))))
    .orderBy(asc(deviceGroups.evaluatedAt))
    .limit(limit),
  `timeRelativeGroupSweep.${rule === 'status' ? 'status' : 'age'}Discovery`);
}

export async function runTimeRelativeGroupSweep(
  deps: TimeRelativeGroupSweepDeps = {},
): Promise<TimeRelativeGroupSweepResult> {
  if (hasDbAccessContext()) throw new Error('time-relative group sweep requires no ambient DB context');
  const enqueueOrg = deps.enqueueOrg ?? requestOrgGroupEvaluation;
  const enqueuePartner = deps.enqueuePartner ?? schedulePartnerGroupEvaluation;
  const pendingLimit = deps.pendingBatchLimit ?? PENDING_BACKSTOP_BATCH;
  const backstopLimit = deps.backstopBatchLimit ?? BACKSTOP_BATCH;
  const now = (deps.now ?? Date.now)();
  const groups = await withSystemDbAccessContext(() => db.select({ id: deviceGroups.id, orgId: deviceGroups.orgId })
    .from(deviceGroups)
    .where(and(eq(deviceGroups.type, 'dynamic'), isNotNull(deviceGroups.filterConditions), TIME_RELATIVE_GROUP_SQL)),
  'timeRelativeGroupSweep.discovery');
  const failures: unknown[] = [];
  // A failed backstop discovery is reported with the run's other failures,
  // after everything else is queued: it does not hold up the rest.
  const discover = async (label: string, run: () => Promise<Array<{ id: string }>>): Promise<Array<{ id: string }>> => {
    try {
      return await run();
    } catch (error) {
      console.error(`[TimeRelativeGroupSweep] ${label} backstop discovery failed:`, error);
      failures.push(error);
      return [];
    }
  };
  const backstops: Array<{ reason: OrgGroupEvaluationReason; label: string; limit: number; groups: Array<{ id: string }> }> = [
    { reason: PENDING_REASON, label: 'pending', limit: pendingLimit,
      groups: await discover('pending', () => discoverPendingOrgGroups(pendingLimit)) },
    { reason: 'fan_out_backstop', label: 'fan-out', limit: backstopLimit,
      groups: await discover('fan-out', () => discoverFanOutOwedOrgGroups(backstopLimit, now)) },
    { reason: 'status_backstop', label: 'status', limit: backstopLimit,
      groups: await discover('status', () => discoverStaleOrgGroups('status', backstopLimit, now)) },
    { reason: 'age_backstop', label: 'aged', limit: backstopLimit,
      groups: await discover('age', () => discoverStaleOrgGroups('other', backstopLimit, now)) },
  ];
  for (const backstop of backstops) {
    if (backstop.groups.length >= backstop.limit) {
      console.warn(`[TimeRelativeGroupSweep] ${backstop.groups.length} ${backstop.label} org groups queued this run, the most one run queues; the rest wait for the next run`);
    }
  }

  let orgGroups = 0;
  let partnerGroups = 0;
  const queuedOrgIds = new Set<string>();
  let attempted = 0;
  for (const group of groups) {
    attempted += 1;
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
  const backstopQueued: number[] = [];
  for (const backstop of backstops) {
    let queued = 0;
    for (const group of backstop.groups) {
      if (queuedOrgIds.has(group.id)) continue;
      queuedOrgIds.add(group.id);
      attempted += 1;
      try {
        await enqueueOrg(group.id, backstop.reason);
        queued += 1;
      } catch (error) {
        console.error(`[TimeRelativeGroupSweep] ${backstop.label} backstop enqueue failed for group ${group.id}:`, error);
        failures.push(error);
      }
    }
    backstopQueued.push(queued);
  }
  // The sweep is the only producer for these groups: a failed enqueue rejects
  // the run so BullMQ retries it and the failure is visible.
  if (failures.length > 0) {
    throw new AggregateError(failures,
      `time-relative group sweep: ${failures.length} failure(s) (backstop discoveries and enqueues; ${attempted} enqueues tried)`);
  }
  const [pendingGroups = 0, fanOutGroups = 0, statusGroups = 0, agedGroups = 0] = backstopQueued;
  return { orgGroups, partnerGroups, pendingGroups, fanOutGroups, statusGroups, agedGroups };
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
