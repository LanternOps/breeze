/**
 * Service/Process Check-Result Retention Worker
 *
 * BullMQ worker that prunes old service_process_check_results in bounded ctid
 * batches. Default retention: 14 days (configurable via
 * SERVICE_PROCESS_CHECK_RESULTS_RETENTION_DAYS, clamped to 1..365).
 *
 * This table is one row per watched service/process per check tick, so it
 * multiplies by watches-per-device and outgrows even `device_metrics` — it had
 * no retention path at all before #2827.
 *
 * Pruning relies on `spc_results_timestamp_brin_idx`
 * (migration 2026-07-29-timeseries-retention-brin); without it the predicate
 * plans a Seq Scan per batch.
 */

import { Job, Queue, Worker } from 'bullmq';
import { sql } from 'drizzle-orm';

import { getBullMQConnection } from '../services/redis';
import { recordRetentionRun } from '../services/retentionMetrics';
import { captureException } from '../services/sentry';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';
import { jobRetentionDays, pruneInCtidBatches, warnOnRetentionBacklog } from './retentionBatch';

const QUEUE_NAME = 'service-process-check-retention';
const BATCH_SIZE = 10000;
/** Batches per run (10,000,000 rows); a larger backlog drains over later runs. */
const MAX_BATCHES = 1000;
const MAX_RETENTION_DAYS = 365;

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

const DEFAULT_RETENTION_DAYS = resolveRetentionDays(
  process.env.SERVICE_PROCESS_CHECK_RESULTS_RETENTION_DAYS,
  14
);

type RetentionJobData = { retentionDays?: number };

let retentionQueue: Queue<RetentionJobData> | null = null;
let retentionWorker: Worker<RetentionJobData> | null = null;

export function getServiceProcessCheckRetentionQueue(): Queue<RetentionJobData> {
  if (!retentionQueue) {
    retentionQueue = new Queue<RetentionJobData>(QUEUE_NAME, { connection: getBullMQConnection() });
  }
  return retentionQueue;
}

export function createServiceProcessCheckRetentionWorker(): Worker<RetentionJobData> {
  return new Worker<RetentionJobData>(
    QUEUE_NAME,
    async (job: Job<RetentionJobData>) => {
      // No context wrapper: pruneInCtidBatches commits each batch in its own
      // short system transaction (see retentionBatch.ts), and a run stops
      // after MAX_BATCHES, leaving the rest for the next run.
      const retentionDays = jobRetentionDays(job.data.retentionDays, DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS);
      // postgres-js does not coerce JS Date in template-literal params; pass an ISO string.
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
      const startedAt = Date.now();

      const result = await pruneInCtidBatches({
        table: 'service_process_check_results',
        where: sql`"timestamp" < ${cutoff}`,
        batchSize: BATCH_SIZE,
        maxBatches: MAX_BATCHES,
        label: 'serviceProcessCheckRetention.prune',
      });
      const deleted = result.deleted;

      const durationMs = Date.now() - startedAt;
      console.log(`[ServiceProcessCheckRetention] Pruned ${deleted} check results older than ${retentionDays} days in ${durationMs}ms`);
      warnOnRetentionBacklog('[ServiceProcessCheckRetention]', 'service_process_check_results', result);
      recordRetentionRun('service_process_check_retention', { rowsDeleted: deleted, incomplete: result.hasMore });
      return { retentionDays, deleted, durationMs, batches: result.batches, hasMore: result.hasMore };
    },
    { connection: getBullMQConnection(), concurrency: 1 }
  );
}

export async function initializeServiceProcessCheckRetention(): Promise<void> {
  try {
    retentionWorker = createServiceProcessCheckRetentionWorker();
  attachWorkerObservability(retentionWorker, 'serviceProcessCheckRetention');
    retentionWorker.on('error', (error) => {
      console.error('[ServiceProcessCheckRetention] Worker error:', error);
      captureException(error);
    });
    retentionWorker.on('failed', (job, error) => {
      console.error(`[ServiceProcessCheckRetention] Job ${job?.id} failed after ${job?.attemptsMade} attempts:`, error);
      captureException(error);
    });

    const queue = getServiceProcessCheckRetentionQueue();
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
        repeat: { pattern: jobSchedule('service-process-check-retention') },
        removeOnComplete: { count: 5 },
        removeOnFail: { count: 10 }
      }
    );

    console.log('[ServiceProcessCheckRetention] Retention worker initialized');
  } catch (error) {
    console.error('[ServiceProcessCheckRetention] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownServiceProcessCheckRetention(): Promise<void> {
  if (retentionWorker) { await retentionWorker.close(); retentionWorker = null; }
  if (retentionQueue) { await retentionQueue.close(); retentionQueue = null; }
}
