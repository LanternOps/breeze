import { type JobsOptions, Queue, Worker, type Job } from 'bullmq';
import { eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { cippIntegrations } from '../db/schema';
import { getRedisConnection } from '../services/redis';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';

export const CIPP_SYNC_QUEUE = 'cipp-sync';
const CIPP_SYNC_CRON = jobSchedule('cipp-sync');

export type CippSyncJobData =
  | { type: 'sync-integration'; integrationId: string }
  | { type: 'sync-all' };

let cippQueue: Queue<CippSyncJobData> | null = null;
let cippWorker: Worker<CippSyncJobData> | null = null;

export function getCippSyncQueue(): Queue<CippSyncJobData> {
  if (!cippQueue) {
    cippQueue = new Queue<CippSyncJobData>(CIPP_SYNC_QUEUE, { connection: getRedisConnection() });
  }
  return cippQueue;
}

async function addUniqueCippJob(
  jobId: string,
  data: CippSyncJobData,
  opts: Omit<JobsOptions, 'jobId'>,
): Promise<string> {
  const queue = getCippSyncQueue();
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state === 'completed' || state === 'failed') {
      await existing.remove().catch((err) => {
        console.warn(`[cipp-sync] Failed to remove stale job ${jobId}, proceeding with re-add:`, err);
      });
    } else {
      return String(existing.id);
    }
  }
  const created = await queue.add('sync-integration', data, { jobId, ...opts });
  return String(created.id);
}

export async function enqueueCippSync(integrationId: string): Promise<string> {
  return addUniqueCippJob(
    `cipp-sync-${integrationId}`,
    { type: 'sync-integration', integrationId },
    {
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 500 },
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
    },
  );
}

export async function processCippSyncAll(): Promise<{ queued: number; failed: number }> {
  const integrations = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db.select({ id: cippIntegrations.id })
        .from(cippIntegrations)
        .where(eq(cippIntegrations.isActive, true)),
    ),
  );

  let queued = 0;
  let failed = 0;
  for (const integration of integrations) {
    try {
      await enqueueCippSync(integration.id);
      queued++;
    } catch (err) {
      failed++;
      console.error('[cipp-sync] failed to queue sync', `integrationId=${integration.id}`, err instanceof Error ? err.message : err);
    }
  }
  return { queued, failed };
}

async function scheduleCippSyncJobs(): Promise<void> {
  const queue = getCippSyncQueue();
  const existing = await queue.getRepeatableJobs();
  for (const job of existing) {
    await queue.removeRepeatableByKey(job.key);
  }
  await queue.add(
    'sync-all',
    { type: 'sync-all' },
    {
      repeat: { pattern: CIPP_SYNC_CRON },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 50 },
    },
  );
  console.log('[cipp-sync] Scheduled hourly CIPP sync');
}

export async function initCippSyncWorker(): Promise<void> {
  try {
    if (cippWorker) return;
    cippWorker = new Worker<CippSyncJobData>(
      CIPP_SYNC_QUEUE,
      async (job: Job<CippSyncJobData>) => {
        switch (job.data.type) {
          case 'sync-integration': {
            const { syncCippIntegration } = await import('../services/cippSyncService');
            return syncCippIntegration(job.data.integrationId);
          }
          case 'sync-all':
            return processCippSyncAll();
          default:
            throw new Error(`Unknown CIPP sync job: ${(job.data as { type: string }).type}`);
        }
      },
      { connection: getRedisConnection(), concurrency: 1 },
    );
    attachWorkerObservability(cippWorker, 'cippSyncWorker');
    cippWorker.on('completed', (job, result) => {
      console.log(`[cipp-sync] Job ${job.id} completed`, result);
    });
    cippWorker.on('failed', (job, err) => {
      console.error(`[cipp-sync] Job ${job?.id} failed`, err.message);
    });
    await scheduleCippSyncJobs();
    console.log('[cipp-sync] Worker initialized');
  } catch (error) {
    console.error('[cipp-sync] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownCippSyncWorker(): Promise<void> {
  if (cippWorker) {
    await cippWorker.close();
    cippWorker = null;
  }
  if (cippQueue) {
    await cippQueue.close();
    cippQueue = null;
  }
  console.log('[cipp-sync] Worker shut down');
}
