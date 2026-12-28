/**
 * Agent Log Retention Worker
 *
 * BullMQ worker that prunes old agent diagnostic logs in bounded ctid batches.
 * Default retention: 7 days (configurable via AGENT_LOG_RETENTION_DAYS, clamped
 * to 1..365). Batch bounds: AGENT_LOG_RETENTION_BATCH_SIZE /
 * AGENT_LOG_RETENTION_MAX_BATCHES.
 *
 * `agent_logs` is a hot agent-write table, so this used to be the worst kind of
 * sweeper: a single unbounded DELETE holding a pooled connection (and row locks
 * on a table the agent path is inserting into) for the whole statement (#4343).
 * Pruning rides `agent_logs_created_at_idx`. The agent-reported `timestamp`
 * remains event evidence and must never extend or shorten the receipt-time TTL.
 *
 * Each device may add up to 2,000,000 rows a day, so one capped run can fall
 * behind. When a run stops at the batch cap with rows left, it queues one
 * follow-up of itself after FOLLOW_UP_DELAY_MS, up to MAX_FOLLOW_UPS a chain
 * (AGENT_LOG_RETENTION_MAX_FOLLOW_UPS); past that the remainder waits for the
 * next scheduled run and the backlog warning fires as before.
 */

import { Queue, Worker, Job } from 'bullmq';
import { sql } from 'drizzle-orm';
import { getBullMQConnection } from '../services/redis';
import { recordRetentionRun } from '../services/retentionMetrics';
import { captureException } from '../services/sentry';
import { attachWorkerObservability } from './workerObservability';
import { jobSchedule } from './scheduleRegistry';
import {
  jobBatchBound,
  jobRetentionDays,
  nextRetentionFollowUp,
  parsePositiveIntEnv,
  pruneInCtidBatches,
  resolveRetentionDays,
  warnOnRetentionBacklog,
} from './retentionBatch';

const LOG_PREFIX = '[AgentLogRetention]';
const QUEUE_NAME = 'agent-log-retention';
const MAX_RETENTION_DAYS = 365;
const DEFAULT_RETENTION_DAYS = resolveRetentionDays(process.env.AGENT_LOG_RETENTION_DAYS, 7, MAX_RETENTION_DAYS, LOG_PREFIX);
const BATCH_SIZE = parsePositiveIntEnv(LOG_PREFIX, 'AGENT_LOG_RETENTION_BATCH_SIZE', 10000);
const MAX_BATCHES = parsePositiveIntEnv(LOG_PREFIX, 'AGENT_LOG_RETENTION_MAX_BATCHES', 200);
const MAX_FOLLOW_UPS = parsePositiveIntEnv(LOG_PREFIX, 'AGENT_LOG_RETENTION_MAX_FOLLOW_UPS', 23);
const FOLLOW_UP_DELAY_MS = 5 * 60 * 1000;

let retentionQueue: Queue | null = null;

export function getAgentLogRetentionQueue(): Queue {
  if (!retentionQueue) {
    retentionQueue = new Queue(QUEUE_NAME, {
      connection: getBullMQConnection()
    });
  }
  return retentionQueue;
}

interface RetentionJobData {
  retentionDays?: number;
  batchSize?: number;
  maxBatches?: number;
  /** Position in a follow-up chain; absent on the scheduled run. */
  followUp?: number;
}

const FOLLOW_UP_JOB_NAME = 'cleanup-follow-up';

/**
 * Queue the next run of a chain. One chain at a time: a run that finds a
 * follow-up already waiting queues nothing (a hand-queued run cannot start a
 * second chain beside it), and each follow-up's job id is its chain position,
 * so two runs racing to queue the same position queue it once. The id is
 * freed when the follow-up finishes (removeOnComplete / removeOnFail), so the
 * next chain can use it; a failed follow-up is still reported by the worker's
 * observability. A failure to queue is reported, not thrown: the rows this run
 * deleted are already gone, and the next scheduled run picks up the remainder.
 */
async function queueFollowUp(position: number): Promise<boolean> {
  try {
    const queue = getAgentLogRetentionQueue();
    const pending = await queue.getJobs(['waiting', 'delayed', 'prioritized']);
    if (pending.some((job) => job?.name === FOLLOW_UP_JOB_NAME)) {
      console.log(`${LOG_PREFIX} A follow-up run is already waiting; not starting another chain`);
      return false;
    }
    await queue.add(
      FOLLOW_UP_JOB_NAME,
      { followUp: position },
      {
        jobId: `${QUEUE_NAME}-follow-up-${position}`,
        delay: FOLLOW_UP_DELAY_MS,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
    return true;
  } catch (err) {
    console.error(`${LOG_PREFIX} Failed to queue follow-up run ${position}:`, err);
    captureException(err);
    return false;
  }
}

async function pruneAgentLogsByReceiptTime(input: {
  cutoff: string;
  batchSize: number;
  maxBatches: number;
}) {
  return pruneInCtidBatches({
    table: 'agent_logs',
    where: sql`"created_at" < ${input.cutoff}`,
    batchSize: input.batchSize,
    maxBatches: input.maxBatches,
    label: 'agentLogRetention.prune',
  });
}

export function createAgentLogRetentionWorker(): Worker<RetentionJobData> {
  return new Worker<RetentionJobData>(
    QUEUE_NAME,
    // No context wrapper here: pruneInCtidBatches opens one per batch, so that
    // each batch commits and releases its locks (see retentionBatch.ts).
    async (job: Job<RetentionJobData>) => {
      const startTime = Date.now();
      const retentionDays = jobRetentionDays(job.data.retentionDays, DEFAULT_RETENTION_DAYS, MAX_RETENTION_DAYS);
      const batchSize = jobBatchBound(job.data.batchSize, BATCH_SIZE);
      const maxBatches = jobBatchBound(job.data.maxBatches, MAX_BATCHES);
      // postgres-js does not coerce JS Date in template-literal params; pass an ISO string.
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();

      const { deleted: deletedCount, batches, hasMore } = await pruneAgentLogsByReceiptTime({
        cutoff,
        batchSize,
        maxBatches,
      });

      const durationMs = Date.now() - startTime;
      console.log(`${LOG_PREFIX} Pruned ${deletedCount} agent logs older than ${retentionDays} days (batches=${batches}) in ${durationMs}ms`);
      warnOnRetentionBacklog(LOG_PREFIX, 'agent_logs', { deleted: deletedCount, batches, hasMore });
      recordRetentionRun('agent_log_retention', { rowsDeleted: deletedCount, incomplete: hasMore });

      const nextPosition = hasMore ? nextRetentionFollowUp(job.data.followUp, MAX_FOLLOW_UPS) : null;
      const followUpQueued = nextPosition !== null ? await queueFollowUp(nextPosition) : false;
      if (followUpQueued) {
        console.log(`${LOG_PREFIX} Rows remain; queued follow-up run ${nextPosition} of at most ${MAX_FOLLOW_UPS}`);
      }

      return { durationMs, deletedCount, retentionDays, batches, hasMore, followUpQueued };
    },
    {
      connection: getBullMQConnection(),
      concurrency: 1
    }
  );
}

let retentionWorker: Worker<RetentionJobData> | null = null;

export async function initializeAgentLogRetention(): Promise<void> {
  try {
    retentionWorker = createAgentLogRetentionWorker();
    attachWorkerObservability(retentionWorker, 'agentLogRetention');

    retentionWorker.on('error', (error) => {
      console.error('[AgentLogRetention] Worker error:', error);
    });

    const queue = getAgentLogRetentionQueue();

    // Remove existing repeatable jobs
    const existingJobs = await queue.getRepeatableJobs();
    for (const job of existingJobs) {
      await queue.removeRepeatableByKey(job.key);
    }

    // Daily at a registry-allocated slot (jobs/scheduleRegistry.ts).
    await queue.add(
      'cleanup',
      { retentionDays: DEFAULT_RETENTION_DAYS, batchSize: BATCH_SIZE, maxBatches: MAX_BATCHES },
      {
        // Daily at a registry-allocated slot. NOT `every: 24h` — BullMQ anchors
        // `every` to the Unix epoch, so every 24h job fires at 00:00:00.000 UTC
        // together (see jobs/scheduleRegistry.ts).
        repeat: { pattern: jobSchedule('agent-log-retention') },
        removeOnComplete: { count: 5 },
        removeOnFail: { count: 10 }
      }
    );

    console.log('[AgentLogRetention] Retention worker initialized');
  } catch (error) {
    console.error('[AgentLogRetention] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownAgentLogRetention(): Promise<void> {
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
  MAX_FOLLOW_UPS,
  FOLLOW_UP_DELAY_MS,
  pruneAgentLogsByReceiptTime,
};
