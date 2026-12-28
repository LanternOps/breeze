import { Queue, Worker } from 'bullmq';
import { readPatchAdvisoryFeedConfig } from '../services/patchAdvisories/feedConfig';
import { runPatchAdvisoryFeedSync, type PatchAdvisoryFeedSyncResult } from '../services/patchAdvisories/feedSync';
import { getBullMQConnection } from '../services/redis';
import { jobSchedule } from './scheduleRegistry';
import { attachWorkerObservability } from './workerObservability';

/**
 * Hourly pull of the signed patch advisory feed (#14129, plan W5a Task 3, spec §10.3).
 *
 * The schedule is removed first on every start, then added back only while the feed is enabled
 * (`PATCH_ADVISORY_FEED_ENABLED`, default on) AND configured (a feed URL and at least one feed key).
 * Neither has a default value, so out of the box nothing is scheduled and no request is made.
 * A platform admin's "sync now" (`POST /admin/patch-advisories/feed-sync`) queues one run on the
 * same queue, so it never runs inside an HTTP request's transaction.
 */

export const PATCH_ADVISORY_FEED_SYNC_QUEUE = 'patch-advisory-feed-sync';
const JOB_NAME = 'patch-advisory-feed-sync';
const MANUAL_JOB_NAME = 'patch-advisory-feed-sync-now';

let queue: Queue | null = null;
let worker: Worker | null = null;

function getQueue(): Queue {
  if (!queue) queue = new Queue(PATCH_ADVISORY_FEED_SYNC_QUEUE, { connection: getBullMQConnection() });
  return queue;
}

/** One run. Exported for tests. */
export async function runPatchAdvisoryFeedSyncJob(): Promise<PatchAdvisoryFeedSyncResult> {
  const result = await runPatchAdvisoryFeedSync();
  if (result.status === 'applied') {
    console.log('[patchAdvisoryFeedSync] applied', { lastSeq: result.lastSeq, ...result.result });
  }
  return result;
}

async function scheduleRepeatableJob(): Promise<void> {
  const q = getQueue();
  // Always first, so switching the feed off (or unconfiguring it) leaves no schedule behind.
  for (const job of await q.getRepeatableJobs()) {
    if (job.name === JOB_NAME) await q.removeRepeatableByKey(job.key);
  }
  const config = readPatchAdvisoryFeedConfig();
  if (!config.enabled) {
    console.log('[patchAdvisoryFeedSync] PATCH_ADVISORY_FEED_ENABLED is off; not scheduled');
    return;
  }
  if (!config.configured) {
    console.log('[patchAdvisoryFeedSync] no feed URL or feed key configured; not scheduled');
    return;
  }
  await q.add(
    JOB_NAME,
    { type: JOB_NAME, queuedAt: new Date().toISOString() },
    {
      jobId: PATCH_ADVISORY_FEED_SYNC_QUEUE,
      repeat: { pattern: jobSchedule('patch-advisory-feed-sync') },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    },
  );
}

/**
 * Queues one run now. A run already waiting is not duplicated (fixed job id). Returns false when
 * the feed is off or not configured, in which case nothing is queued.
 */
export async function enqueuePatchAdvisoryFeedSyncNow(): Promise<boolean> {
  const config = readPatchAdvisoryFeedConfig();
  if (!config.enabled || !config.configured) return false;
  await getQueue().add(
    MANUAL_JOB_NAME,
    { type: MANUAL_JOB_NAME, queuedAt: new Date().toISOString() },
    // removeOnFail: a failed run kept under this id would make every later add() a silent no-op.
    { jobId: `${PATCH_ADVISORY_FEED_SYNC_QUEUE}-now`, removeOnComplete: true, removeOnFail: true },
  );
  return true;
}

export async function initializePatchAdvisoryFeedSyncWorker(): Promise<void> {
  if (worker) return;
  worker = new Worker(PATCH_ADVISORY_FEED_SYNC_QUEUE, () => runPatchAdvisoryFeedSyncJob(), {
    connection: getBullMQConnection(),
    concurrency: 1,
  });
  attachWorkerObservability(worker, 'patchAdvisoryFeedSync');
  try {
    await scheduleRepeatableJob();
  } catch (err) {
    await worker.close();
    worker = null;
    throw err;
  }
  console.log('[patchAdvisoryFeedSync] Initialized');
}

export async function shutdownPatchAdvisoryFeedSyncWorker(): Promise<void> {
  await worker?.close();
  worker = null;
  await queue?.close();
  queue = null;
}
