import { Queue, Worker } from 'bullmq';
import { runAdvisoryAggregation, type AdvisoryAggregationResult } from '../services/patchAdvisories/aggregate';
import { advisoryAggregationEnabled } from '../services/patchAdvisories/thresholds';
import { getBullMQConnection } from '../services/redis';
import { attachWorkerObservability } from './workerObservability';

/**
 * The instance-advisory aggregator (#14129, plan W4a Task 3, spec §9), every 15 minutes. One run is
 * one system-scope transaction (services/patchAdvisories/aggregate.ts); a failed run is logged,
 * reported by the worker's failure handler, and leaves every existing advisory as it was (spec §13).
 *
 * `PATCH_ADVISORY_AGGREGATION_ENABLED=false` is the kill switch: the schedule is removed before the
 * flag is read, so switching it off and restarting leaves no repeatable behind, and a job already
 * queued does nothing.
 */

export const PATCH_ADVISORY_AGGREGATOR_QUEUE = 'patch-advisory-aggregator';
const JOB_NAME = 'patch-advisory-aggregator';
export const PATCH_ADVISORY_AGGREGATOR_EVERY_MS = 15 * 60_000;

let queue: Queue | null = null;
let worker: Worker | null = null;

function getQueue(): Queue {
  if (!queue) queue = new Queue(PATCH_ADVISORY_AGGREGATOR_QUEUE, { connection: getBullMQConnection() });
  return queue;
}

/** One job. Exported for tests. */
export async function runPatchAdvisoryAggregatorJob(): Promise<AdvisoryAggregationResult | { skipped: 'disabled' }> {
  if (!advisoryAggregationEnabled()) {
    console.log('[patchAdvisoryAggregator] PATCH_ADVISORY_AGGREGATION_ENABLED is off; this run does nothing');
    return { skipped: 'disabled' };
  }
  try {
    const result = await runAdvisoryAggregation();
    if (Object.values(result).some((n) => n > 0)) {
      console.log('[patchAdvisoryAggregator] run complete', result);
    }
    return result;
  } catch (err) {
    // Rethrown: the worker's `failed` handler (attachWorkerObservability) reports it to Sentry.
    console.error('[patchAdvisoryAggregator] run failed; existing advisories are unchanged', err);
    throw err;
  }
}

async function scheduleRepeatableJob(): Promise<void> {
  const q = getQueue();
  // Always first, so the kill switch leaves no schedule behind.
  for (const job of await q.getRepeatableJobs()) {
    if (job.name === JOB_NAME) await q.removeRepeatableByKey(job.key);
  }
  if (!advisoryAggregationEnabled()) {
    console.log('[patchAdvisoryAggregator] PATCH_ADVISORY_AGGREGATION_ENABLED is off; not scheduled');
    return;
  }
  await q.add(
    JOB_NAME,
    { type: JOB_NAME, queuedAt: new Date().toISOString() },
    {
      jobId: PATCH_ADVISORY_AGGREGATOR_QUEUE,
      // Sub-hourly, so `every:` by design (scheduleRegistry.ts "HONEST SCOPE").
      repeat: { every: PATCH_ADVISORY_AGGREGATOR_EVERY_MS },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    },
  );
}

export async function initializePatchAdvisoryAggregatorWorker(): Promise<void> {
  if (worker) return;
  worker = new Worker(PATCH_ADVISORY_AGGREGATOR_QUEUE, () => runPatchAdvisoryAggregatorJob(), {
    connection: getBullMQConnection(),
    concurrency: 1,
  });
  attachWorkerObservability(worker, 'patchAdvisoryAggregator');
  try {
    await scheduleRepeatableJob();
  } catch (err) {
    await worker.close();
    worker = null;
    throw err;
  }
  console.log('[patchAdvisoryAggregator] Initialized');
}

export async function shutdownPatchAdvisoryAggregatorWorker(): Promise<void> {
  await worker?.close();
  worker = null;
  await queue?.close();
  queue = null;
}
