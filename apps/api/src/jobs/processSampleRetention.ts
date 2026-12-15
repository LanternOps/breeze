/**
 * Process-Sample Retention Worker
 *
 * BullMQ worker that prunes old device_process_samples in bounded ctid batches.
 * Default retention: 7 days (configurable via PROCESS_SAMPLE_RETENTION_DAYS, max 14).
 *
 * The prune relies on `device_process_samples_timestamp_idx`. A btree, not the
 * BRIN index its sibling tables use: new rows refill the pages the prune frees,
 * and BRIN ranges only ever widen, so on this table a BRIN index ends up
 * matching most of the table (#14166).
 *
 * Pacing: PROCESS_SAMPLE_RETENTION_BATCH_SIZE, _MAX_BATCHES and _BATCH_PAUSE_MS.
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
  PACING_BOUNDS,
  parseBoundedIntEnv,
  pruneInCtidBatches,
  warnOnRetentionBacklog,
} from './retentionBatch';

const QUEUE_NAME = 'process-sample-retention';
const LOG_PREFIX = '[ProcessSampleRetention]';
const BATCH_SIZE = parseBoundedIntEnv(LOG_PREFIX, 'PROCESS_SAMPLE_RETENTION_BATCH_SIZE', 10_000, PACING_BOUNDS.batchSize);
/** Batches per run (10,000,000 rows at the defaults); a larger backlog drains over later runs. */
const MAX_BATCHES = parseBoundedIntEnv(LOG_PREFIX, 'PROCESS_SAMPLE_RETENTION_MAX_BATCHES', 1_000, PACING_BOUNDS.maxBatches);
/** Wait between batches, with no connection held. 0 runs them back to back. */
const BATCH_PAUSE_MS = parseBoundedIntEnv(LOG_PREFIX, 'PROCESS_SAMPLE_RETENTION_BATCH_PAUSE_MS', 1_000, PACING_BOUNDS.pauseMs);
/**
 * A run ends here and the next day's run continues. One day of samples from
 * 2,200 devices is 106 batches, so this keeps up at up to about 33 s a batch.
 */
const MAX_RUN_MS = 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = Math.min(14, Math.max(1, parseInt(process.env.PROCESS_SAMPLE_RETENTION_DAYS || '7', 10)));

type RetentionJobData = { retentionDays?: number };

/** Aborted on shutdown, so a paced run does not hold the workers phase open. */
let stopping = new AbortController();

let retentionQueue: Queue<RetentionJobData> | null = null;
let retentionWorker: Worker<RetentionJobData> | null = null;

export function getProcessSampleRetentionQueue(): Queue<RetentionJobData> {
  if (!retentionQueue) {
    retentionQueue = new Queue<RetentionJobData>(QUEUE_NAME, { connection: getBullMQConnection() });
  }
  return retentionQueue;
}

export function createProcessSampleRetentionWorker(): Worker<RetentionJobData> {
  stopping = new AbortController();
  return new Worker<RetentionJobData>(
    QUEUE_NAME,
    async (job: Job<RetentionJobData>) => {
      // No context wrapper: pruneInCtidBatches commits each batch in its own
      // short system transaction (see retentionBatch.ts), and a run stops
      // after MAX_BATCHES or MAX_RUN_MS, leaving the rest for the next run.
      const retentionDays = jobRetentionDays(job.data.retentionDays, DEFAULT_RETENTION_DAYS, 14);
      // postgres-js does not coerce JS Date in template-literal params; pass an ISO string.
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
      const startedAt = Date.now();

      const result = await pruneInCtidBatches({
        table: 'device_process_samples',
        where: sql`"timestamp" < ${cutoff}`,
        batchSize: BATCH_SIZE,
        maxBatches: MAX_BATCHES,
        pauseMs: BATCH_PAUSE_MS,
        maxRunMs: MAX_RUN_MS,
        signal: stopping.signal,
        label: 'processSampleRetention.prune',
      });
      const deleted = result.deleted;

      const durationMs = Date.now() - startedAt;
      console.log(`[ProcessSampleRetention] Pruned ${deleted} process samples older than ${retentionDays} days in ${durationMs}ms`);
      warnOnRetentionBacklog('[ProcessSampleRetention]', 'device_process_samples', result);
      recordRetentionRun('process_sample_retention', { rowsDeleted: deleted, incomplete: result.hasMore });
      return { retentionDays, deleted, durationMs, batches: result.batches, hasMore: result.hasMore };
    },
    { connection: getBullMQConnection(), concurrency: 1 }
  );
}

export async function initializeProcessSampleRetention(): Promise<void> {
  try {
    retentionWorker = createProcessSampleRetentionWorker();
  attachWorkerObservability(retentionWorker, 'processSampleRetention');
    retentionWorker.on('error', (error) => {
      console.error('[ProcessSampleRetention] Worker error:', error);
      captureException(error);
    });
    retentionWorker.on('failed', (job, error) => {
      console.error(`[ProcessSampleRetention] Job ${job?.id} failed after ${job?.attemptsMade} attempts:`, error);
      captureException(error);
    });

    const queue = getProcessSampleRetentionQueue();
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
        repeat: { pattern: jobSchedule('process-sample-retention') },
        removeOnComplete: { count: 5 },
        removeOnFail: { count: 10 }
      }
    );

    console.log('[ProcessSampleRetention] Retention worker initialized');
  } catch (error) {
    console.error('[ProcessSampleRetention] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownProcessSampleRetention(): Promise<void> {
  stopping.abort();
  if (retentionWorker) { await retentionWorker.close(); retentionWorker = null; }
  if (retentionQueue) { await retentionQueue.close(); retentionQueue = null; }
}
