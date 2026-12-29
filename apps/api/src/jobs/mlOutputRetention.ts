/**
 * ML Output Retention Worker
 *
 * Prunes model output rows while preserving long-lived feedback labels.
 * Default retention: 365 days (configurable via ML_OUTPUT_RETENTION_DAYS).
 */

import { Job, Queue, Worker } from 'bullmq';
import { sql } from 'drizzle-orm';

import * as dbModule from '../db';
import { extractRowCount } from '../db/rowCount';
import { getBullMQConnection } from '../services/redis';
import { recordRetentionRun } from '../services/retentionMetrics';
import { attachWorkerObservability } from './workerObservability';
import { cronFromEnv } from './scheduleRegistry';
import {
  jobBatchBound,
  jobRetentionDays,
  REPRESENTABLE_RETENTION_DAYS,
  warnOnRetentionBacklog,
} from './retentionBatch';

const { db } = dbModule;

const QUEUE_NAME = 'ml-output-retention';
const JOB_NAME = 'ml-output-retention';
const REPEAT_JOB_ID = 'ml-output-retention';
const DEFAULT_RETENTION_DAYS = Math.max(30, parsePositiveIntEnv('ML_OUTPUT_RETENTION_DAYS', 365));
/**
 * The longest window a queued job may ask for: whatever it asks, up to a
 * bound past any row's age (REPRESENTABLE_RETENTION_DAYS); never shorter.
 */
const MAX_JOB_RETENTION_DAYS = Math.max(DEFAULT_RETENTION_DAYS, REPRESENTABLE_RETENTION_DAYS);
const BATCH_SIZE = parsePositiveIntEnv('ML_OUTPUT_RETENTION_BATCH_SIZE', 5000);
const MAX_BATCHES = parsePositiveIntEnv('ML_OUTPUT_RETENTION_MAX_BATCHES', 50);
// Daily cron slot, not an interval: `every: 24h` is epoch-anchored and piles
// every daily job onto 00:00:00.000 UTC (see jobs/scheduleRegistry.ts).
const RETENTION_CRON = cronFromEnv(
  'ML_OUTPUT_RETENTION_CRON',
  'ml-output-retention',
  'ML_OUTPUT_RETENTION_INTERVAL_MS',
);

type RetentionJobData = {
  retentionDays?: number;
  batchSize?: number;
  maxBatches?: number;
};

type PrunedTable = {
  table: 'remediation_suggestions' | 'metric_anomalies' | 'metric_anomaly_episodes' | 'metric_anomaly_candidates';
  deleted: number;
  batches: number;
  hasMore: boolean;
};

let retentionQueue: Queue<RetentionJobData> | null = null;
let retentionWorker: Worker<RetentionJobData> | null = null;

function parsePositiveIntEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(`[MlOutputRetention] Invalid ${name}="${raw}", using default ${defaultValue}`);
    return defaultValue;
  }
  return parsed;
}

const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  if (typeof dbModule.withSystemDbAccessContext !== 'function') {
    throw new Error('[MlOutputRetention] withSystemDbAccessContext is not available — DB module may not have loaded correctly');
  }
  return dbModule.withSystemDbAccessContext(fn);
};

async function pruneRemediationSuggestions(cutoff: string, batchSize: number, maxBatches: number): Promise<PrunedTable> {
  let deleted = 0;
  let batches = 0;
  let lastBatchDeleted = 0;

  while (batches < maxBatches) {
    const result = await db.execute(sql`
      DELETE FROM remediation_suggestions
      WHERE ctid IN (
        SELECT ctid
        FROM remediation_suggestions
        WHERE created_at < ${cutoff}::timestamptz
        LIMIT ${batchSize}
      )
    `);
    lastBatchDeleted = extractRowCount(result);
    deleted += lastBatchDeleted;
    batches += 1;
    if (lastBatchDeleted < batchSize) break;
  }

  return {
    table: 'remediation_suggestions',
    deleted,
    batches,
    hasMore: batches >= maxBatches && lastBatchDeleted >= batchSize,
  };
}

async function pruneMetricAnomalies(cutoff: string, batchSize: number, maxBatches: number): Promise<PrunedTable> {
  let deleted = 0;
  let batches = 0;
  let lastBatchDeleted = 0;

  while (batches < maxBatches) {
    const result = await db.execute(sql`
      DELETE FROM metric_anomalies
      WHERE ctid IN (
        SELECT ctid
        FROM metric_anomalies
        WHERE detected_at < ${cutoff}::timestamptz
        LIMIT ${batchSize}
      )
    `);
    lastBatchDeleted = extractRowCount(result);
    deleted += lastBatchDeleted;
    batches += 1;
    if (lastBatchDeleted < batchSize) break;
  }

  return {
    table: 'metric_anomalies',
    deleted,
    batches,
    hasMore: batches >= maxBatches && lastBatchDeleted >= batchSize,
  };
}

/**
 * Episodes W01 (spec §14): same 365-day default as the member rows, keyed on
 * `last_seen_at`. Runs after the metric_anomalies pass; any surviving member
 * of a pruned episode keeps its row with episode_id set NULL by the FK.
 */
async function pruneMetricAnomalyEpisodes(cutoff: string, batchSize: number, maxBatches: number): Promise<PrunedTable> {
  let deleted = 0;
  let batches = 0;
  let lastBatchDeleted = 0;

  while (batches < maxBatches) {
    const result = await db.execute(sql`
      DELETE FROM metric_anomaly_episodes
      WHERE ctid IN (
        SELECT ctid
        FROM metric_anomaly_episodes
        WHERE last_seen_at < ${cutoff}::timestamptz
        LIMIT ${batchSize}
      )
    `);
    lastBatchDeleted = extractRowCount(result);
    deleted += lastBatchDeleted;
    batches += 1;
    if (lastBatchDeleted < batchSize) break;
  }

  return {
    table: 'metric_anomaly_episodes',
    deleted,
    batches,
    hasMore: batches >= maxBatches && lastBatchDeleted >= batchSize,
  };
}

async function pruneMetricAnomalyCandidates(cutoff: string, batchSize: number, maxBatches: number): Promise<PrunedTable> {
  let deleted = 0;
  let batches = 0;
  let lastBatchDeleted = 0;

  while (batches < maxBatches) {
    const result = await db.execute(sql`
      DELETE FROM metric_anomaly_candidates
      WHERE ctid IN (
        SELECT ctid
        FROM metric_anomaly_candidates
        WHERE detected_at < ${cutoff}::timestamptz
        LIMIT ${batchSize}
      )
    `);
    lastBatchDeleted = extractRowCount(result);
    deleted += lastBatchDeleted;
    batches += 1;
    if (lastBatchDeleted < batchSize) break;
  }

  return {
    table: 'metric_anomaly_candidates',
    deleted,
    batches,
    hasMore: batches >= maxBatches && lastBatchDeleted >= batchSize,
  };
}

export async function pruneMlOutputs(options: {
  retentionDays: number;
  batchSize?: number;
  maxBatches?: number;
}) {
  const retentionDays = Math.max(30, options.retentionDays);
  const batchSize = jobBatchBound(options.batchSize, BATCH_SIZE);
  const maxBatches = jobBatchBound(options.maxBatches, MAX_BATCHES);
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const startedAt = Date.now();

  const tables = [
    await pruneRemediationSuggestions(cutoff, batchSize, maxBatches),
    await pruneMetricAnomalies(cutoff, batchSize, maxBatches),
    await pruneMetricAnomalyEpisodes(cutoff, batchSize, maxBatches),
    await pruneMetricAnomalyCandidates(cutoff, batchSize, maxBatches),
  ];
  const durationMs = Date.now() - startedAt;

  return {
    retentionDays,
    cutoff,
    batchSize,
    maxBatches,
    tables,
    deleted: tables.reduce((sum, table) => sum + table.deleted, 0),
    hasMore: tables.some((table) => table.hasMore),
    durationMs,
  };
}

export function getMlOutputRetentionQueue(): Queue<RetentionJobData> {
  if (!retentionQueue) {
    retentionQueue = new Queue<RetentionJobData>(QUEUE_NAME, {
      connection: getBullMQConnection(),
    });
  }
  return retentionQueue;
}

export function createMlOutputRetentionWorker(): Worker<RetentionJobData> {
  return new Worker<RetentionJobData>(
    QUEUE_NAME,
    async (job: Job<RetentionJobData>) => {
      return runWithSystemDbAccess(async () => {
        const result = await pruneMlOutputs({
          retentionDays: jobRetentionDays(job.data.retentionDays, DEFAULT_RETENTION_DAYS, MAX_JOB_RETENTION_DAYS),
          batchSize: jobBatchBound(job.data.batchSize, BATCH_SIZE),
          maxBatches: jobBatchBound(job.data.maxBatches, MAX_BATCHES),
        });
        const detail = result.tables
          .map((table) => `${table.table}=${table.deleted}/${table.batches}${table.hasMore ? '+' : ''}`)
          .join(' ');
        console.log(
          `[MlOutputRetention] Pruned ${result.deleted} ML output rows older than ${result.retentionDays} days (${detail}) in ${result.durationMs}ms`,
        );
        // A capped sweep that reports hasMore and says nothing is how a table
        // grows unbounded while its retention job reports success every night
        // (#4343). The `+` marker in `detail` above is far too easy to miss.
        for (const table of result.tables) {
          warnOnRetentionBacklog('[MlOutputRetention]', table.table, table);
        }
        recordRetentionRun('ml_output_retention', {
          rowsDeleted: result.deleted,
          incomplete: result.hasMore,
        });
        return result;
      });
    },
    {
      connection: getBullMQConnection(),
      concurrency: 1,
    },
  );
}

export async function initializeMlOutputRetention(): Promise<void> {
  retentionWorker = createMlOutputRetentionWorker();
  // attachWorkerObservability already routes 'error'/'failed' to Sentry
  // (#1379); the handlers below stay console-only to avoid double-reporting (S5).
  attachWorkerObservability(retentionWorker, 'mlOutputRetention');
  retentionWorker.on('error', (error) => {
    console.error('[MlOutputRetention] Worker error:', error);
  });
  retentionWorker.on('failed', (job, error) => {
    console.error(`[MlOutputRetention] Job ${job?.id} failed after ${job?.attemptsMade} attempts:`, error);
  });

  const queue = getMlOutputRetentionQueue();
  const existing = await queue.getRepeatableJobs();
  for (const job of existing) {
    await queue.removeRepeatableByKey(job.key);
  }

  await queue.add(
    JOB_NAME,
    { retentionDays: DEFAULT_RETENTION_DAYS, batchSize: BATCH_SIZE, maxBatches: MAX_BATCHES },
    {
      jobId: REPEAT_JOB_ID,
      repeat: { pattern: RETENTION_CRON },
      removeOnComplete: { count: 5 },
      removeOnFail: { count: 20 },
    },
  );

  console.log('[MlOutputRetention] Retention worker initialized');
}

export async function shutdownMlOutputRetention(): Promise<void> {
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
  JOB_NAME,
  REPEAT_JOB_ID,
  DEFAULT_RETENTION_DAYS,
  BATCH_SIZE,
  MAX_BATCHES,
  RETENTION_CRON,
};
