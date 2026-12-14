/**
 * Process-Sample Retention Worker
 *
 * BullMQ worker that prunes old device_process_samples in bounded ctid batches.
 * Default retention: 7 days (configurable via PROCESS_SAMPLE_RETENTION_DAYS, max 14).
 */

import { Job, Queue, Worker } from 'bullmq';
import { sql } from 'drizzle-orm';

import { getBullMQConnection } from '../services/redis';
import { recordRetentionRun } from '../services/retentionMetrics';
import { captureException } from '../services/sentry';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';
import { jobRetentionDays, pruneInCtidBatches, warnOnRetentionBacklog } from './retentionBatch';

const QUEUE_NAME = 'process-sample-retention';
const BATCH_SIZE = 10000;
/** Batches per run (10,000,000 rows); a larger backlog drains over later runs. */
const MAX_BATCHES = 1000;
const DEFAULT_RETENTION_DAYS = Math.min(14, Math.max(1, parseInt(process.env.PROCESS_SAMPLE_RETENTION_DAYS || '7', 10)));

type RetentionJobData = { retentionDays?: number };

let retentionQueue: Queue<RetentionJobData> | null = null;
let retentionWorker: Worker<RetentionJobData> | null = null;

export function getProcessSampleRetentionQueue(): Queue<RetentionJobData> {
  if (!retentionQueue) {
    retentionQueue = new Queue<RetentionJobData>(QUEUE_NAME, { connection: getBullMQConnection() });
  }
  return retentionQueue;
}

export function createProcessSampleRetentionWorker(): Worker<RetentionJobData> {
  return new Worker<RetentionJobData>(
    QUEUE_NAME,
    async (job: Job<RetentionJobData>) => {
      // No context wrapper: pruneInCtidBatches commits each batch in its own
      // short system transaction (see retentionBatch.ts), and a run stops
      // after MAX_BATCHES, leaving the rest for the next run.
      const retentionDays = jobRetentionDays(job.data.retentionDays, DEFAULT_RETENTION_DAYS, 14);
      // postgres-js does not coerce JS Date in template-literal params; pass an ISO string.
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
      const startedAt = Date.now();

      const result = await pruneInCtidBatches({
        table: 'device_process_samples',
        where: sql`"timestamp" < ${cutoff}`,
        batchSize: BATCH_SIZE,
        maxBatches: MAX_BATCHES,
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
  if (retentionWorker) { await retentionWorker.close(); retentionWorker = null; }
  if (retentionQueue) { await retentionQueue.close(); retentionQueue = null; }
}
