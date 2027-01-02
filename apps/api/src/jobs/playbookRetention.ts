/**
 * Playbook Execution Retention Worker
 *
 * BullMQ worker that:
 * 1. Prunes old playbook executions in terminal states (completed, failed, rolled_back, cancelled)
 * 2. Marks stale running/waiting/pending executions as cancelled (no update for 2+ hours)
 */

import { Queue, Worker, Job } from 'bullmq';
import * as dbModule from '../db';
import { playbookExecutions } from '../db/schema';
import { and, lt, inArray, sql } from 'drizzle-orm';
import { getBullMQConnection } from '../services/redis';
import { recordRetentionRun } from '../services/retentionMetrics';
import { captureException } from '../services/sentry';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  if (typeof dbModule.withSystemDbAccessContext !== 'function') {
    throw new Error('[PlaybookRetention] withSystemDbAccessContext is not available — DB module may not have loaded correctly');
  }
  return dbModule.withSystemDbAccessContext(fn);
};

const QUEUE_NAME = 'playbook-execution-retention';
const DEFAULT_RETENTION_DAYS = 90;
const STALE_EXECUTION_HOURS = 2;
// Both are matched by `DevicePlaybookHistory.tsx` in the web app.
const STALE_RUN_MESSAGE = `Automatically cancelled: no update for ${STALE_EXECUTION_HOURS}+ hours`;
const CHAT_RUN_MESSAGE = 'Started in a chat; its end is not recorded.';

let retentionQueue: Queue | null = null;

export function getPlaybookRetentionQueue(): Queue {
  if (!retentionQueue) {
    retentionQueue = new Queue(QUEUE_NAME, {
      connection: getBullMQConnection()
    });
  }
  return retentionQueue;
}

interface RetentionJobData {
  retentionDays?: number;
}

const TERMINAL_STATUSES = ['completed', 'failed', 'rolled_back', 'cancelled'] as const;
const STALE_STATUSES = ['running', 'waiting', 'pending'] as const;

/**
 * A run that Breeze AI started in a chat: the assistant does the steps itself,
 * so nothing ever records that it began or ended. `playbookActExecutor` stores
 * `started_at` with its runs, and an agent's own run has neither a user nor a
 * conversation. `DevicePlaybookHistory.tsx` in the web app tells them apart by
 * the same facts.
 */
const STARTED_IN_A_CHAT = sql`(
  ${playbookExecutions.status} = 'pending'
  AND ${playbookExecutions.triggeredBy} = 'ai'
  AND ${playbookExecutions.startedAt} IS NULL
  AND ${playbookExecutions.steps} = '[]'::jsonb
  AND (${playbookExecutions.triggeredByUserId} IS NOT NULL OR ${playbookExecutions.context} ->> 'conversationId' IS NOT NULL)
)`;

/** Marks the runs without an update for 2+ hours as cancelled, with a reason that is true for each. */
export async function cancelStaleExecutions(): Promise<void> {
  const staleCutoff = new Date(Date.now() - STALE_EXECUTION_HOURS * 60 * 60 * 1000);
  await db
    .update(playbookExecutions)
    .set({
      status: 'cancelled',
      errorMessage: sql`CASE WHEN ${STARTED_IN_A_CHAT} THEN ${CHAT_RUN_MESSAGE} ELSE ${STALE_RUN_MESSAGE} END`,
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(
      inArray(playbookExecutions.status, [...STALE_STATUSES]),
      lt(playbookExecutions.updatedAt, staleCutoff),
    ));
}

export function createPlaybookRetentionWorker(): Worker<RetentionJobData> {
  return new Worker<RetentionJobData>(
    QUEUE_NAME,
    async (job: Job<RetentionJobData>) => {
      return runWithSystemDbAccess(async () => {
        const startTime = Date.now();
        // The window can be lengthened by the job, never shortened: the
        // scheduler enqueues no window, so a job asking for less than the
        // default (or a zero / negative / non-numeric value) keeps the default.
        const requested = Number(job.data.retentionDays);
        const retentionDays = Number.isFinite(requested) && requested > DEFAULT_RETENTION_DAYS
          ? Math.trunc(requested)
          : DEFAULT_RETENTION_DAYS;

        // Each step runs in its own savepoint with its catch outside: a failed
        // statement would otherwise abort the transaction that both steps share.

        // 1. Prune terminal executions older than retention period
        const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
        let pruneError: unknown;
        try {
          await dbModule.withDbTransaction(() => db
            .delete(playbookExecutions)
            .where(and(
              inArray(playbookExecutions.status, [...TERMINAL_STATUSES]),
              lt(playbookExecutions.createdAt, cutoff),
            )));
        } catch (err) {
          pruneError = err;
          console.error('[PlaybookRetention] Failed to prune old executions:', err);
          captureException(err);
        }

        // 2. Mark stale non-terminal executions as cancelled
        let staleError: unknown;
        try {
          await dbModule.withDbTransaction(cancelStaleExecutions);
        } catch (err) {
          staleError = err;
          console.error('[PlaybookRetention] Failed to cancel stale executions:', err);
          captureException(err);
        }

        // If both operations failed, throw so BullMQ retries
        if (pruneError && staleError) {
          throw new Error('[PlaybookRetention] Both prune and stale-cancel operations failed');
        }

        const durationMs = Date.now() - startTime;
        console.log(`[PlaybookRetention] Completed in ${durationMs}ms`);

        // Both operations discard their row counts, so no rows-deleted signal.
        // Reached only when at least one of the two halves succeeded (the
        // both-failed case throws above) — so `incomplete` is what distinguishes
        // a fully healthy run from the half-broken one that still returns here.
        recordRetentionRun('playbook_retention', {
          incomplete: Boolean(pruneError || staleError),
        });
        return { durationMs };
      });
    },
    {
      connection: getBullMQConnection(),
      concurrency: 1
    }
  );
}

let retentionWorker: Worker<RetentionJobData> | null = null;

export async function initializePlaybookRetention(): Promise<void> {
  try {
    retentionWorker = createPlaybookRetentionWorker();
  attachWorkerObservability(retentionWorker, 'playbookRetention');

    retentionWorker.on('error', (error) => {
      console.error('[PlaybookRetention] Worker error:', error);
      captureException(error);
    });

    retentionWorker.on('failed', (job, error) => {
      console.error(`[PlaybookRetention] Job ${job?.id} failed:`, error);
      captureException(error);
    });

    const queue = getPlaybookRetentionQueue();

    // Remove existing repeatable jobs
    const existingJobs = await queue.getRepeatableJobs();
    for (const job of existingJobs) {
      await queue.removeRepeatableByKey(job.key);
    }

    // Daily at a registry-allocated slot (jobs/scheduleRegistry.ts).
    await queue.add(
      'cleanup',
      {},
      {
        // Daily at a registry-allocated slot. NOT `every: 24h` — BullMQ anchors
        // `every` to the Unix epoch, so every 24h job fires at 00:00:00.000 UTC
        // together (see jobs/scheduleRegistry.ts).
        repeat: { pattern: jobSchedule('playbook-execution-retention') },
        removeOnComplete: { count: 5 },
        removeOnFail: { count: 10 }
      }
    );

    console.log('[PlaybookRetention] Retention worker initialized');
  } catch (error) {
    console.error('[PlaybookRetention] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownPlaybookRetention(): Promise<void> {
  if (retentionWorker) {
    await retentionWorker.close();
    retentionWorker = null;
  }
  if (retentionQueue) {
    await retentionQueue.close();
    retentionQueue = null;
  }
}
