import { and, asc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { Job, Queue, Worker, type JobsOptions } from 'bullmq';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { fleetRemediationRuns, fleetRemediationRunTargets } from '../db/schema/fleetFindings';
import { enqueueOrReplaceStale } from '../services/bullmqUtils';
import {
  dispatchRunChunk,
  isTerminalRunStatus,
  markRunDispatchFailed,
  NOT_SENT_IN_TIME_REASON,
  pollRunProgress,
  REMEDIATION_CHUNK_SIZE,
  remediationDispatchLimitMs,
} from '../services/fleetFindings/dispatch';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { attachWorkerObservability } from './workerObservability';

const FLEET_REMEDIATION_DISPATCH_QUEUE = 'fleet-remediation-dispatch';
const POLL_INTERVAL_MS = 30_000;

type DispatchChunkJobData = { type: 'dispatch-chunk'; runId: string; chunkIndex: number };
type PollRunJobData = { type: 'poll-run'; runId: string };

export type FleetRemediationDispatchJobData = DispatchChunkJobData | PollRunJobData;

let fleetRemediationDispatchQueue: Queue<FleetRemediationDispatchJobData> | null = null;
let fleetRemediationDispatchWorker: Worker<FleetRemediationDispatchJobData> | null = null;

export function getFleetRemediationDispatchQueue(): Queue<FleetRemediationDispatchJobData> {
  if (!fleetRemediationDispatchQueue) {
    fleetRemediationDispatchQueue = new Queue<FleetRemediationDispatchJobData>(FLEET_REMEDIATION_DISPATCH_QUEUE, {
      connection: getBullMQConnection(),
    });
  }
  return fleetRemediationDispatchQueue;
}

export function buildDispatchChunkJobId(runId: string, chunkIndex: number): string {
  return `fleet-run-dispatch-${runId}-${chunkIndex}`;
}

export function buildPollRunJobId(runId: string): string {
  return `fleet-run-poll-${runId}`;
}

// A chunk that dies on a transient fault (DB blip, Redis hiccup) would
// otherwise strand its whole page of targets as `pending` until the 30-minute
// poll timeout rewrote them as failures. `dispatchRunChunk` is idempotent by
// construction — it claims each target with a conditional UPDATE and skips
// already-claimed rows — so a retry re-dispatches nothing it already sent.
const CHUNK_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5000 },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 200 },
} satisfies JobsOptions;

async function schedulePoll(runId: string): Promise<void> {
  await getFleetRemediationDispatchQueue().upsertJobScheduler(
    buildPollRunJobId(runId),
    { every: POLL_INTERVAL_MS },
    {
      name: 'poll-run',
      data: { type: 'poll-run', runId },
      opts: { removeOnComplete: { count: 20 }, removeOnFail: { count: 50 } },
    }
  );
}

/**
 * Enqueues `ceil(targetCount / REMEDIATION_CHUNK_SIZE)` one-shot dispatch
 * jobs plus a single repeatable (every 30s) poll job for the run. Called by
 * the route right after `createRemediationRun` succeeds.
 *
 * `targetCount` counts ALL of the run's candidate rows — dispatchable ones AND
 * the ones `createRemediationRun` already wrote as `skipped`. So an all-skipped
 * run still enqueues here: its chunk jobs find nothing `pending` and no-op, and
 * the first poll tick recomputes the run to terminal and removes its own
 * scheduler. `targetCount` is 0 only when the request produced no candidate
 * devices at all (empty membership, or a `deviceIds` list that matched
 * nothing), and that is the sole case this short-circuits.
 */
export async function enqueueRemediationDispatch(runId: string, targetCount: number): Promise<void> {
  if (targetCount <= 0) return;

  const queue = getFleetRemediationDispatchQueue();
  const chunkCount = Math.ceil(targetCount / REMEDIATION_CHUNK_SIZE);

  // Scheduler FIRST, chunks second. Reversed, a scheduler-creation failure
  // (Redis blip on the second call) throws out of here with the chunk jobs
  // already enqueued and executing: the route catches, marks the run
  // `dispatch_enqueue_failed` and returns a 502, while real commands go out to
  // real devices behind a run the operator has been told failed. In this order
  // the worst case is a poll scheduler with no chunks — harmless, since the
  // first tick sees a terminal/timed-out run and removes itself.
  //
  // Job Schedulers (not the legacy `queue.add(..., {repeat})` +
  // `getRepeatableJobs()`/`removeRepeatableByKey()` API used by
  // jobs/fleetFindings.ts's singleton `scan-orgs` cron) — deliberately, for
  // this per-RUN dynamic repeatable: a scheduler is addressed by a caller-
  // chosen id (`buildPollRunJobId(runId)`) and removed by that same id via
  // `removeJobScheduler`. The legacy API's `getRepeatableJobs()` returns
  // `RepeatableJob.id` as `undefined` for jobs whose repeat metadata still
  // exists in Redis (see bullmq's `Repeat.getRepeatableData`, which never
  // populates `id` off the live hash) — matching on `.id` there always
  // fails, silently leaking one repeatable poll job per run forever.
  await schedulePoll(runId);

  await queue.addBulk(
    Array.from({ length: chunkCount }, (_, chunkIndex) => ({
      name: 'dispatch-chunk',
      data: { type: 'dispatch-chunk' as const, runId, chunkIndex },
      opts: { ...CHUNK_JOB_OPTIONS, jobId: buildDispatchChunkJobId(runId, chunkIndex) },
    }))
  );
}

const system = <T>(fn: () => Promise<T>): Promise<T> => runOutsideDbContext(() => withSystemDbAccessContext(fn));
const RECOVERY_PAGE = 200;
/** A run younger than this still has its own jobs on the way. */
const RECOVERY_AFTER_MS = 2 * 60_000;

type OpenRun = Pick<typeof fleetRemediationRuns.$inferSelect, 'id' | 'orgId' | 'actionKind' | 'commandType' | 'createdAt'>;

/**
 * Runs that are still open, read from Postgres by the 10-minute findings tick.
 * Their jobs exist only in Redis:
 *
 *  - targets nobody sent a command to: their chunk is queued again while the
 *    run may still send (`remediationDispatchLimitMs`: 10 minutes for a restart,
 *    30 for the rest); after that they are closed as not sent;
 *  - targets with a command: the results are read, and the 30-second poll is
 *    put back when the run is still waiting for some.
 */
export async function recoverOpenRemediationRuns(): Promise<void> {
  const queue = getFleetRemediationDispatchQueue();
  for (let after: string | null = null; ;) {
    const cursor: string | null = after;
    const page: OpenRun[] = await system(() => db
      .select({
        id: fleetRemediationRuns.id,
        orgId: fleetRemediationRuns.orgId,
        actionKind: fleetRemediationRuns.actionKind,
        commandType: fleetRemediationRuns.commandType,
        createdAt: fleetRemediationRuns.createdAt,
      })
      .from(fleetRemediationRuns)
      .where(and(
        inArray(fleetRemediationRuns.status, ['queued', 'running']),
        lt(fleetRemediationRuns.createdAt, new Date(Date.now() - RECOVERY_AFTER_MS)),
        cursor ? gt(fleetRemediationRuns.id, cursor) : undefined,
      ))
      .orderBy(asc(fleetRemediationRuns.id))
      .limit(RECOVERY_PAGE));
    for (const run of page) {
      try {
        await recoverRun(queue, run);
      } catch (error) {
        // The rows are unchanged: the next tick takes the run again.
        console.error(`[FleetRemediationDispatchWorker] Could not recover run ${run.id}:`, error);
        captureException(error, undefined, { org_id: run.orgId }, { fingerprint: ['fleet-remediation-recovery'] });
      }
    }
    if (page.length < RECOVERY_PAGE) return;
    after = page[page.length - 1]!.id;
  }
}

async function recoverRun(
  queue: Queue<FleetRemediationDispatchJobData>,
  run: OpenRun,
): Promise<void> {
  if (Date.now() - run.createdAt.getTime() > remediationDispatchLimitMs(run)) {
    await system(() => markRunDispatchFailed(run.id, NOT_SENT_IN_TIME_REASON));
  } else {
    // Pages as `dispatchRunChunk` cuts them: every target, in the order of its id.
    const chunks = await system(() => db.execute<{ chunk: number }>(sql`
      SELECT DISTINCT chunk FROM (
        SELECT t.status, ((row_number() OVER (ORDER BY t.target_device_uuid) - 1) / ${REMEDIATION_CHUNK_SIZE}::int)::int AS chunk
        FROM ${fleetRemediationRunTargets} t WHERE t.run_id = ${run.id}::uuid
      ) paged WHERE status = 'pending'
    `));
    for (const { chunk } of Array.from(chunks)) {
      await enqueueOrReplaceStale(
        queue as Queue,
        'dispatch-chunk',
        buildDispatchChunkJobId(run.id, chunk),
        { type: 'dispatch-chunk', runId: run.id, chunkIndex: chunk },
        CHUNK_JOB_OPTIONS,
        '[FleetRemediationDispatchWorker]',
      );
    }
  }
  if (await queue.getJobScheduler(buildPollRunJobId(run.id))) return;
  await system(() => pollRunProgress(run.id));
  const [row] = await system(() => db
    .select({ status: fleetRemediationRuns.status }).from(fleetRemediationRuns).where(eq(fleetRemediationRuns.id, run.id)).limit(1));
  if (row && !isTerminalRunStatus(row.status)) await schedulePoll(run.id);
}

async function removePollScheduler(runId: string): Promise<void> {
  const queue = getFleetRemediationDispatchQueue();
  await queue.removeJobScheduler(buildPollRunJobId(runId));
}

export function createFleetRemediationDispatchWorker(): Worker<FleetRemediationDispatchJobData> {
  return new Worker<FleetRemediationDispatchJobData>(
    FLEET_REMEDIATION_DISPATCH_QUEUE,
    async (job: Job<FleetRemediationDispatchJobData>) => {
      if (job.data.type === 'dispatch-chunk') {
        const { runId, chunkIndex } = job.data;
        return runOutsideDbContext(() => withSystemDbAccessContext(() => dispatchRunChunk(runId, chunkIndex)));
      }

      const { runId } = job.data;
      await runOutsideDbContext(() => withSystemDbAccessContext(() => pollRunProgress(runId)));

      const [row] = await runOutsideDbContext(() =>
        withSystemDbAccessContext(() =>
          db.select({ status: fleetRemediationRuns.status }).from(fleetRemediationRuns).where(eq(fleetRemediationRuns.id, runId)).limit(1)
        )
      );

      // No row means the run is gone (deleted, org erasure) — there is nothing
      // left to poll, and leaving the scheduler in place leaks a repeatable job
      // that re-fires every 30s forever. Remove it for BOTH terminal outcomes:
      // "run finished" and "run no longer exists".
      if (!row) {
        console.warn(
          `[FleetRemediationDispatchWorker] Run ${runId} not found while polling — removing its poll scheduler`
        );
      }
      if (!row || isTerminalRunStatus(row.status)) {
        await removePollScheduler(runId);
      }
    },
    {
      connection: getBullMQConnection(),
      concurrency: 4,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

export async function scheduleFleetRemediationDispatchJobs(): Promise<void> {
  fleetRemediationDispatchWorker = createFleetRemediationDispatchWorker();
  attachWorkerObservability(fleetRemediationDispatchWorker, 'fleetRemediationDispatchWorker');
  fleetRemediationDispatchWorker.on('error', (error) => {
    console.error('[FleetRemediationDispatchWorker] Worker error:', error);
  });
  fleetRemediationDispatchWorker.on('failed', (job, error) => {
    console.error(`[FleetRemediationDispatchWorker] Job ${job?.id} (${job?.data?.type}) failed:`, error);
  });
  console.log('[FleetRemediationDispatchWorker] Fleet remediation dispatch worker initialized');
}

export async function shutdownFleetRemediationDispatchJobs(): Promise<void> {
  if (fleetRemediationDispatchWorker) {
    await fleetRemediationDispatchWorker.close();
    fleetRemediationDispatchWorker = null;
  }
  if (fleetRemediationDispatchQueue) {
    await fleetRemediationDispatchQueue.close();
    fleetRemediationDispatchQueue = null;
  }
}
