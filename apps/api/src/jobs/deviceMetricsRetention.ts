/**
 * Device-Metrics Retention Worker
 *
 * BullMQ worker that prunes old device_metrics in bounded ctid batches.
 * Default retention: 30 days (configurable via DEVICE_METRICS_RETENTION_DAYS,
 * clamped to 1..365).
 *
 * `device_metrics` is the raw 1-row-per-device-per-heartbeat series. The
 * history views are served from `metric_rollups`, whose partitions already have
 * their own retention (`METRIC_ROLLUP_*_RETENTION_DAYS`) — that retention has
 * never covered this source table, which is why it grew unbounded (#2827).
 *
 * Pruning relies on `device_metrics_timestamp_brin_idx`
 * (migration 2026-07-29-timeseries-retention-brin); without it the predicate
 * plans a Seq Scan per batch.
 *
 * Every device adds one row a minute at the default heartbeat (1,440 a day), so
 * a fleet past about 7,000 devices adds more than one capped run removes. When
 * a run stops at the batch cap or its time budget with rows left, it queues one
 * follow-up of itself after FOLLOW_UP_DELAY_MS, up to MAX_FOLLOW_UPS a chain;
 * past that the remainder waits for the next scheduled run and the backlog
 * warning fires.
 *
 * Pacing: DEVICE_METRICS_RETENTION_BATCH_SIZE, _MAX_BATCHES and _BATCH_PAUSE_MS.
 */

import { Job, Queue, Worker } from 'bullmq';
import { sql } from 'drizzle-orm';

import { getBullMQConnection } from '../services/redis';
import { recordRetentionRun } from '../services/retentionMetrics';
import { captureException } from '../services/sentry';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';
import {
  jobRetentionDays,
  nextRetentionFollowUp,
  PACING_BOUNDS,
  parseBoundedIntEnv,
  pruneInCtidBatches,
  warnOnRetentionBacklog,
} from './retentionBatch';

const QUEUE_NAME = 'device-metrics-retention';
const LOG_PREFIX = '[DeviceMetricsRetention]';
const BATCH_SIZE = parseBoundedIntEnv(LOG_PREFIX, 'DEVICE_METRICS_RETENTION_BATCH_SIZE', 10_000, PACING_BOUNDS.batchSize);
/** Batches per run (10,000,000 rows at the defaults); a larger backlog drains over later runs. */
const MAX_BATCHES = parseBoundedIntEnv(LOG_PREFIX, 'DEVICE_METRICS_RETENTION_MAX_BATCHES', 1_000, PACING_BOUNDS.maxBatches);
/** Wait between batches, with no connection held. 0 runs them back to back. */
const BATCH_PAUSE_MS = parseBoundedIntEnv(LOG_PREFIX, 'DEVICE_METRICS_RETENTION_BATCH_PAUSE_MS', 1_000, PACING_BOUNDS.pauseMs);
/**
 * A run ends here and a follow-up run continues. Short enough that a full chain
 * (24 runs with FOLLOW_UP_DELAY_MS between them) ends before the next scheduled run.
 */
const MAX_RUN_MS = 30 * 60 * 1000;
const MAX_RETENTION_DAYS = 365;
/** Follow-up runs a scheduled run may chain (24 runs a day, 240,000,000 rows). */
const MAX_FOLLOW_UPS = 23;
const FOLLOW_UP_DELAY_MS = 5 * 60 * 1000;
const FOLLOW_UP_JOB_NAME = 'cleanup-follow-up';

export function clampRetentionDays(value: number): number {
  return Math.min(MAX_RETENTION_DAYS, Math.max(1, value));
}

/**
 * Resolve the configured retention window, falling back on anything that isn't
 * a usable positive number.
 *
 * Anything that is not a finite positive number falls back to the default
 * INSTEAD of being clamped, which matters in two ways:
 *
 *  - `parseInt('nonsense', 10)` is NaN, and NaN survives `Math.min`/`Math.max`
 *    unchanged — a clamp alone would carry it into the cutoff, where
 *    `new Date(NaN).toISOString()` throws RangeError and the worker dies on
 *    every run.
 *  - `0` and negatives read as "no retention"/misconfiguration. Clamping those
 *    to the 1-day floor would silently prune almost the entire table on the
 *    next run, so they must fall back rather than clamp.
 */
export function resolveRetentionDays(raw: string | undefined, fallback: number): number {
  const parsed = parseInt(raw || '', 10);
  return clampRetentionDays(Number.isFinite(parsed) && parsed > 0 ? parsed : fallback);
}

const DEFAULT_RETENTION_DAYS = resolveRetentionDays(process.env.DEVICE_METRICS_RETENTION_DAYS, 30);

type RetentionJobData = {
  retentionDays?: number;
  /** Position in a follow-up chain; absent on the scheduled run. */
  followUp?: number;
};

/** Aborted on shutdown, so a paced run does not hold the workers phase open. */
let stopping = new AbortController();

let retentionQueue: Queue<RetentionJobData> | null = null;
let retentionWorker: Worker<RetentionJobData> | null = null;

export function getDeviceMetricsRetentionQueue(): Queue<RetentionJobData> {
  if (!retentionQueue) {
    retentionQueue = new Queue<RetentionJobData>(QUEUE_NAME, { connection: getBullMQConnection() });
  }
  return retentionQueue;
}

/**
 * Queue the next run of a chain. One chain at a time: a run that finds a
 * follow-up already waiting queues nothing, and each follow-up's job id is its
 * chain position, so two runs racing to queue the same position queue it once.
 * The id is freed when the follow-up finishes. A failure to queue is reported,
 * not thrown: the rows this run deleted are already gone, and the next
 * scheduled run picks up the remainder.
 */
async function queueFollowUp(position: number, retentionDays: number): Promise<boolean> {
  try {
    const queue = getDeviceMetricsRetentionQueue();
    const pending = await queue.getJobs(['waiting', 'delayed', 'prioritized']);
    if (pending.some((job) => job?.name === FOLLOW_UP_JOB_NAME)) {
      console.log('[DeviceMetricsRetention] A follow-up run is already waiting; not starting another chain');
      return false;
    }
    await queue.add(
      FOLLOW_UP_JOB_NAME,
      // The window this chain started with travels on: a follow-up consumed by
      // a process configured differently keeps the requested window.
      { followUp: position, retentionDays },
      {
        jobId: `${QUEUE_NAME}-follow-up-${position}`,
        delay: FOLLOW_UP_DELAY_MS,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
    return true;
  } catch (err) {
    console.error(`[DeviceMetricsRetention] Failed to queue follow-up run ${position}:`, err);
    captureException(err);
    return false;
  }
}

export function createDeviceMetricsRetentionWorker(): Worker<RetentionJobData> {
  stopping = new AbortController();
  return new Worker<RetentionJobData>(
    QUEUE_NAME,
    async (job: Job<RetentionJobData>) => {
      // No context wrapper: pruneInCtidBatches commits each batch in its own
      // short system transaction (see retentionBatch.ts), and a run stops
      // after MAX_BATCHES or MAX_RUN_MS, leaving the rest for a follow-up run.
      const retentionDays = jobRetentionDays(job.data.retentionDays, DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS);
      // postgres-js does not coerce JS Date in template-literal params; pass an ISO string.
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
      const startedAt = Date.now();

      const result = await pruneInCtidBatches({
        table: 'device_metrics',
        where: sql`"timestamp" < ${cutoff}`,
        batchSize: BATCH_SIZE,
        maxBatches: MAX_BATCHES,
        pauseMs: BATCH_PAUSE_MS,
        maxRunMs: MAX_RUN_MS,
        signal: stopping.signal,
        label: 'deviceMetricsRetention.prune',
      });
      const deleted = result.deleted;

      const durationMs = Date.now() - startedAt;
      console.log(`[DeviceMetricsRetention] Pruned ${deleted} device metrics older than ${retentionDays} days in ${durationMs}ms`);
      warnOnRetentionBacklog('[DeviceMetricsRetention]', 'device_metrics', result);
      recordRetentionRun('device_metrics_retention', { rowsDeleted: deleted, incomplete: result.hasMore });

      const nextPosition = result.hasMore ? nextRetentionFollowUp(job.data.followUp, MAX_FOLLOW_UPS) : null;
      const followUpQueued = nextPosition !== null ? await queueFollowUp(nextPosition, retentionDays) : false;
      if (followUpQueued) {
        console.log(`[DeviceMetricsRetention] Rows remain; queued follow-up run ${nextPosition} of at most ${MAX_FOLLOW_UPS}`);
      }
      return { retentionDays, deleted, durationMs, batches: result.batches, hasMore: result.hasMore, followUpQueued };
    },
    { connection: getBullMQConnection(), concurrency: 1 }
  );
}

export async function initializeDeviceMetricsRetention(): Promise<void> {
  try {
    retentionWorker = createDeviceMetricsRetentionWorker();
  attachWorkerObservability(retentionWorker, 'deviceMetricsRetention');
    retentionWorker.on('error', (error) => {
      console.error('[DeviceMetricsRetention] Worker error:', error);
      captureException(error);
    });
    retentionWorker.on('failed', (job, error) => {
      console.error(`[DeviceMetricsRetention] Job ${job?.id} failed after ${job?.attemptsMade} attempts:`, error);
      captureException(error);
    });

    const queue = getDeviceMetricsRetentionQueue();
    const existing = await queue.getRepeatableJobs();
    for (const job of existing) {
      await queue.removeRepeatableByKey(job.key);
    }

    await queue.add(
      'cleanup',
      { retentionDays: DEFAULT_RETENTION_DAYS },
      // Daily at a registry-allocated slot. NOT `every: 24h` — BullMQ anchors
      // `every` to the Unix epoch, so every 24h job fires at 00:00:00.000 UTC
      // together (see jobs/scheduleRegistry.ts).
      {
        repeat: { pattern: jobSchedule('device-metrics-retention') },
        removeOnComplete: { count: 5 },
        removeOnFail: { count: 10 }
      }
    );

    console.log('[DeviceMetricsRetention] Retention worker initialized');
  } catch (error) {
    console.error('[DeviceMetricsRetention] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownDeviceMetricsRetention(): Promise<void> {
  stopping.abort();
  if (retentionWorker) { await retentionWorker.close(); retentionWorker = null; }
  if (retentionQueue) { await retentionQueue.close(); retentionQueue = null; }
}

export const __testOnly = { BATCH_SIZE, MAX_BATCHES, BATCH_PAUSE_MS, MAX_RUN_MS, MAX_FOLLOW_UPS, FOLLOW_UP_DELAY_MS };
