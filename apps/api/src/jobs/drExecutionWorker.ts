import { DelayedError, Job, Queue, Worker } from 'bullmq';
import { getBullMQConnection } from '../services/redis';
import { createInstrumentedQueue } from '../services/bullmqQueue';
import { withSystemDbAccessContext } from '../db';
import { reconcileDrExecution } from '../services/drExecutionService';
import { enqueueOrReplaceStale, isReusableState } from '../services/bullmqUtils';
import { attachWorkerObservability } from './workerObservability';
import { assertQueueJobName, parseQueueJobData } from '../services/bullmqValidation';
import {
  drExecutionQueueJobDataSchema,
  type DrExecutionQueueJobData,
  withQueueMeta,
} from './queueSchemas';

const DR_EXECUTION_QUEUE = 'dr-execution';
const RECONCILE_JOB_OPTIONS = {
  attempts: 3,
  backoff: {
    type: 'exponential' as const,
    delay: 1_000,
  },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 100 },
};

let drExecutionQueue: Queue<DrExecutionQueueJobData> | null = null;
let drExecutionWorkerInstance: Worker<DrExecutionQueueJobData> | null = null;

function getDrExecutionReconcileJobId(executionId: string): string {
  return `dr-execution-${executionId}`;
}

function reconcilePayload(executionId: string): DrExecutionQueueJobData {
  return drExecutionQueueJobDataSchema.parse(withQueueMeta(
    { type: 'reconcile-execution', executionId, limits: 1 },
    { actorType: 'system', actorId: null, source: 'service:dr:reconcile' },
  ));
}

/** Marks an entry that an earlier version queued, so that only a worker that keeps to the time limits takes its next turn. */
async function markLimits(job: Pick<Job<DrExecutionQueueJobData>, 'data' | 'updateData'>): Promise<void> {
  if (job.data.limits !== 1) await job.updateData({ ...job.data, limits: 1 });
}

function getDrExecutionQueue(): Queue<DrExecutionQueueJobData> {
  if (!drExecutionQueue) {
    drExecutionQueue = createInstrumentedQueue<DrExecutionQueueJobData>(DR_EXECUTION_QUEUE);
  }
  return drExecutionQueue;
}

export async function processDrExecutionReconcileJob(
  job: Job<DrExecutionQueueJobData>,
): Promise<{ executionId: string; status: string }> {
  const outcome = await withSystemDbAccessContext(async () => {
    const data = parseQueueJobData(DR_EXECUTION_QUEUE, job, drExecutionQueueJobDataSchema);
    if (data.type !== 'reconcile-execution') {
      throw new Error(`Unknown DR execution job type: ${(data as { type: string }).type}`);
    }
    assertQueueJobName(DR_EXECUTION_QUEUE, job, 'reconcile-execution');
    return {
      data,
      outcome: await reconcileDrExecution(data.executionId),
    };
  });

  // The commands of this tick are committed with the run. They are sent only
  // now: sending from inside the block above would hold two pooled connections
  // at once (#2417, #6671). A worker that dies here loses nothing. Each row
  // waits for the next contact of its device, and no later tick writes another.
  for (const deliver of outcome.outcome.deliveries) await deliver();

  if (outcome.outcome.nextDelayMs !== null) {
    if (!job.token) throw new Error('Active DR reconcile job is missing its worker token');
    await markLimits(job);
    await job.moveToDelayed(Date.now() + outcome.outcome.nextDelayMs, job.token);
    throw new DelayedError();
  }

  return {
    executionId: outcome.data.executionId,
    status: outcome.outcome.execution?.status ?? 'missing',
  };
}

function createDrExecutionWorker(): Worker<DrExecutionQueueJobData> {
  return new Worker<DrExecutionQueueJobData>(
    DR_EXECUTION_QUEUE,
    processDrExecutionReconcileJob,
    {
      connection: getBullMQConnection(),
      concurrency: 4,
      lockDuration: 120_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

export async function enqueueDrExecutionReconcile(executionId: string, delayMs = 0): Promise<string> {
  const queue = getDrExecutionQueue();
  const stableJobId = getDrExecutionReconcileJobId(executionId);
  const existing = await queue.getJob(stableJobId);
  if (existing) {
    const state = await existing.getState();
    if (isReusableState(state)) {
      if (state === 'delayed' && delayMs === 0) {
        await existing.changeDelay(0);
      }
      return existing.id!;
    }
    if (state === 'completed' || state === 'failed') {
      await existing.remove().catch((error) => {
        console.error(`[DrExecutionWorker] Failed to remove stale job:`, error);
      });
    }
  }
  const job = await queue.add(
    'reconcile-execution',
    reconcilePayload(executionId),
    { jobId: stableJobId, delay: Math.max(0, delayMs), ...RECONCILE_JOB_OPTIONS },
  );
  return job.id!;
}

/**
 * Offers a run to the queue again, for the sweep. A job that is waiting, delayed
 * or active stays as it is; a finished or failed one is replaced.
 */
export async function offerDrExecutionReconcile(executionId: string): Promise<void> {
  const existing = await getDrExecutionQueue().getJob(getDrExecutionReconcileJobId(executionId));
  if (existing && isReusableState(await existing.getState())) return markLimits(existing);
  await enqueueOrReplaceStale(
    getDrExecutionQueue(),
    'reconcile-execution',
    getDrExecutionReconcileJobId(executionId),
    reconcilePayload(executionId),
    RECONCILE_JOB_OPTIONS,
    '[DrExecutionWorker]',
  );
}

export async function initializeDrExecutionWorker(): Promise<void> {
  drExecutionWorkerInstance = createDrExecutionWorker();
  attachWorkerObservability(drExecutionWorkerInstance, 'drExecutionWorker');

  drExecutionWorkerInstance.on('error', (error) => {
    console.error('[DrExecutionWorker] Worker error:', error);
  });

  drExecutionWorkerInstance.on('failed', (job, error) => {
    console.error(`[DrExecutionWorker] Job ${job?.id} failed:`, error);
  });

  console.log('[DrExecutionWorker] DR execution worker initialized');
}

export async function shutdownDrExecutionWorker(): Promise<void> {
  if (drExecutionWorkerInstance) {
    await drExecutionWorkerInstance.close();
    drExecutionWorkerInstance = null;
  }

  if (drExecutionQueue) {
    await drExecutionQueue.close();
    drExecutionQueue = null;
  }
}
