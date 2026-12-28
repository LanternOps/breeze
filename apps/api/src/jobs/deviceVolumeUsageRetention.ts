/**
 * Device Volume Usage Retention Worker (disk space over time, #13090, spec 6.4)
 *
 * Prunes `device_volume_usage_daily` rows older than the retention window in
 * bounded ctid batches, then removes `device_volumes` catalog rows that were
 * last recorded before the cutoff and have no history left.
 *
 * Window: DEVICE_VOLUME_USAGE_RETENTION_DAYS, default 1095 (three years, the
 * same as daily rollups), floor 365, ceiling 3650.
 *
 * It always enforces: there is no report-only flag. The table is new, so no
 * install has rows older than the window when this ships and there is nothing
 * to report first. It therefore calls `pruneInCtidBatches` directly, as
 * `ipHistoryRetention.ts` does, not the report-then-enforce runner in
 * `retentionTarget.ts`.
 */

import { Queue, Worker, Job } from 'bullmq';
import { sql } from 'drizzle-orm';
import { getBullMQConnection } from '../services/redis';
import { recordRetentionRun } from '../services/retentionMetrics';
import { captureException } from '../services/sentry';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';
import {
  jobRetentionDays,
  pruneInCtidBatches,
  resolveRetentionDays,
  warnOnRetentionBacklog,
  type BatchedPruneResult,
} from './retentionBatch';

const LOG_PREFIX = '[DeviceVolumeUsageRetention]';
const QUEUE_NAME = 'device-volume-usage-retention';
const DEFAULT_RETENTION_DAYS = 1095;
const MIN_RETENTION_DAYS = 365;
const MAX_RETENTION_DAYS = 3650;
// One row per volume per day: about 30,000 a day at the 10,000-agent target,
// so one nightly run clears a day's expiry many times over.
const BATCH_SIZE = 10_000;
const MAX_BATCHES = 200;
const DAY_MS = 86_400_000;

/**
 * The retention window in days from the env value or a job payload: unusable
 * values fall back to 1095, values above 3650 are capped, and values below 365
 * are raised to it (with a warning). A forecast needs history; a window shorter
 * than a year would quietly starve it.
 */
export function resolveVolumeUsageRetentionDays(raw: string | number | undefined): number {
  const days = resolveRetentionDays(raw, DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS, LOG_PREFIX);
  if (days < MIN_RETENTION_DAYS) {
    console.warn(`${LOG_PREFIX} Configured retention of ${days} days is below the ${MIN_RETENTION_DAYS}-day floor; using ${MIN_RETENTION_DAYS}.`);
    return MIN_RETENTION_DAYS;
  }
  return days;
}

const CONFIGURED_RETENTION_DAYS = resolveVolumeUsageRetentionDays(process.env.DEVICE_VOLUME_USAGE_RETENTION_DAYS);

let retentionQueue: Queue | null = null;

export function getDeviceVolumeUsageRetentionQueue(): Queue {
  if (!retentionQueue) {
    retentionQueue = new Queue(QUEUE_NAME, { connection: getBullMQConnection() });
  }
  return retentionQueue;
}

interface RetentionJobData {
  retentionDays?: number;
}

/**
 * One retention pass: history rows before the cutoff day, then catalog rows
 * last recorded before it with no history left. Each batch runs in its own
 * fresh system context (pruneInCtidBatches); call it with no context held.
 */
export async function pruneDeviceVolumeUsage(
  retentionDays: number,
  now: Date,
  batches: { batchSize: number; maxBatches: number } = { batchSize: BATCH_SIZE, maxBatches: MAX_BATCHES },
): Promise<{ cutoffDay: string; history: BatchedPruneResult; catalog: BatchedPruneResult }> {
  // A UTC day: sample_day and last_recorded_on hold UTC days.
  const cutoffDay = new Date(now.getTime() - retentionDays * DAY_MS).toISOString().slice(0, 10);

  const history = await pruneInCtidBatches({
    table: 'device_volume_usage_daily',
    where: sql`sample_day < ${cutoffDay}::date`,
    ...batches,
    label: 'deviceVolumeUsageRetention.pruneHistory',
  });
  // A catalog row whose history has all expired, and that has not been
  // recorded since the cutoff, describes nothing. A row with history left
  // (the sweep above hit its cap) waits for a later run.
  const catalog = await pruneInCtidBatches({
    table: 'device_volumes',
    where: sql`last_recorded_on < ${cutoffDay}::date AND NOT EXISTS (
      SELECT 1 FROM device_volume_usage_daily h WHERE h.volume_id = device_volumes.id
    )`,
    ...batches,
    label: 'deviceVolumeUsageRetention.pruneCatalog',
  });
  return { cutoffDay, history, catalog };
}

export function createDeviceVolumeUsageRetentionWorker(): Worker<RetentionJobData> {
  return new Worker<RetentionJobData>(
    QUEUE_NAME,
    // No context wrapper here: pruneInCtidBatches opens one per batch, so that
    // each batch commits and releases its locks (see retentionBatch.ts).
    async (job: Job<RetentionJobData>) => {
      const startTime = Date.now();
      const retentionDays = jobRetentionDays(job.data.retentionDays, CONFIGURED_RETENTION_DAYS, MAX_RETENTION_DAYS);
      const { cutoffDay, history, catalog } = await pruneDeviceVolumeUsage(retentionDays, new Date(startTime));

      const deletedCount = history.deleted + catalog.deleted;
      const hasMore = history.hasMore || catalog.hasMore;
      const durationMs = Date.now() - startTime;
      console.log(
        `${LOG_PREFIX} Pruned ${history.deleted} history rows and ${catalog.deleted} catalog rows before ${cutoffDay}`
        + ` (${retentionDays} days) in ${durationMs}ms`,
      );
      warnOnRetentionBacklog(LOG_PREFIX, 'device_volume_usage_daily', history);
      warnOnRetentionBacklog(LOG_PREFIX, 'device_volumes', catalog);
      recordRetentionRun('device_volume_usage_retention', { rowsDeleted: deletedCount, incomplete: hasMore });

      return { durationMs, deletedCount, retentionDays, cutoffDay, hasMore };
    },
    {
      connection: getBullMQConnection(),
      concurrency: 1,
    },
  );
}

let retentionWorker: Worker<RetentionJobData> | null = null;

export async function initializeDeviceVolumeUsageRetention(): Promise<void> {
  try {
    retentionWorker = createDeviceVolumeUsageRetentionWorker();
    attachWorkerObservability(retentionWorker, 'deviceVolumeUsageRetention');

    retentionWorker.on('error', (error) => {
      console.error(`${LOG_PREFIX} Worker error:`, error);
      captureException(error);
    });

    retentionWorker.on('failed', (job, err) => {
      console.error(`${LOG_PREFIX} job ${job?.id} failed:`, err);
      captureException(err);
    });

    const queue = getDeviceVolumeUsageRetentionQueue();
    const existingJobs = await queue.getRepeatableJobs();
    for (const job of existingJobs) {
      await queue.removeRepeatableByKey(job.key);
    }

    await queue.add(
      'cleanup',
      { retentionDays: CONFIGURED_RETENTION_DAYS },
      {
        // Daily at a registry-allocated slot, never `every: 24h` (epoch-aligned;
        // see jobs/scheduleRegistry.ts).
        repeat: { pattern: jobSchedule('device-volume-usage-retention') },
        removeOnComplete: { count: 5 },
        removeOnFail: { count: 10 },
      },
    );

    console.log(`${LOG_PREFIX} Retention worker initialized`);
  } catch (error) {
    console.error(`${LOG_PREFIX} Failed to initialize:`, error);
    throw error;
  }
}

export async function shutdownDeviceVolumeUsageRetention(): Promise<void> {
  if (retentionWorker) {
    await retentionWorker.close();
    retentionWorker = null;
  }
  if (retentionQueue) {
    await retentionQueue.close();
    retentionQueue = null;
  }
}

export const __testOnly = {
  QUEUE_NAME,
  DEFAULT_RETENTION_DAYS,
  BATCH_SIZE,
  MAX_BATCHES,
};
