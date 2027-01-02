import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { getBullMQConnection } from '../services/redis';
import { safeErrorMessage } from '../services/aiModels/safeDbError';

/**
 * BullMQ queues that no code uses any more. What is left of one stays in Redis
 * for good, because no worker will ever consume it: the repeat keys of a deleted
 * recurring job with its next occurrence, or the jobs of a queue that was
 * written but never read. `cleanupRetiredQueues` removes all of it.
 *
 * It runs in the background, so that a large queue does not delay the start of
 * the process, and deletes at most `JOBS_PER_STEP` jobs per Redis call, so that
 * other clients are served in between. It runs again every hour: a process of
 * the previous version may still write to such a queue while it is being
 * replaced, or after a rollback. An empty queue costs one read. A queue's
 * failure is caught and reported in its result; the next run tries again.
 *
 * An entry stays for at least one release after the queue's last producer
 * shipped. Keep it longer when an upgrade may skip that release: a
 * deployment can jump from the last producing release straight to a later one.
 */
export const RETIRED_QUEUES: ReadonlyArray<{ name: string; reason: string }> = [
  {
    name: 'portal-identity-reconcile',
    reason: 'portal registration W10 (#11387, plan D4): the daily drift report read portal_users.entra_*, which release C drops',
  },
  {
    name: 'browser-policy-evaluation',
    reason: 'the browser security API, its AI tools and this worker were removed (#13524)',
  },
  ...['invoice-events', 'quote-events', 'catalog-events', 'time-entry-events', 'agreement-events'].map((name) => ({
    name,
    reason: 'written for a later reader that was never built, so every job stayed in Redis (services/invoiceEvents.ts)',
  })),
];

const JOBS_PER_STEP = 200;
const REPEAT_CLEANUP_MS = 60 * 60 * 1000;

export type RetiredQueueCleanup = { queue: string; repeatablesRemoved: number; jobsRemoved: number; error?: string };

async function hasLeftovers(queue: Queue): Promise<boolean> {
  const client = (await queue.client) as unknown as Redis;
  return (await client.exists(...['meta', 'repeat', 'wait', 'paused', 'delayed'].map((type) => queue.toKey(type)))) > 0;
}

async function cleanup(queue: Queue, result: RetiredQueueCleanup): Promise<void> {
  if (!(await hasLeftovers(queue))) return;
  // By key first: this also tells a process of the previous version that the
  // schedule was removed on purpose (services/jobScheduleRecord.ts).
  for (const job of await queue.getRepeatableJobs()) {
    if (await queue.removeRepeatableByKey(job.key)) result.repeatablesRemoved++;
  }
  const jobs = await queue.getJobCountByTypes();
  try {
    // `drain` deletes the whole queue in one Redis call and leaves its metadata.
    await queue.obliterate({ force: true, count: JOBS_PER_STEP });
  } catch (err) {
    // Another process finished first, and its last step removed the metadata too.
    if (await hasLeftovers(queue)) throw err;
  }
  result.jobsRemoved = jobs;
}

/** Remove everything that is left of each retired queue. */
export async function cleanupRetiredQueues(): Promise<RetiredQueueCleanup[]> {
  const results: RetiredQueueCleanup[] = [];
  for (const { name } of RETIRED_QUEUES) {
    // Without skipMetasUpdate the handle itself would write the queue's metadata again.
    const queue = new Queue(name, { connection: getBullMQConnection(), skipMetasUpdate: true });
    const result: RetiredQueueCleanup = { queue: name, repeatablesRemoved: 0, jobsRemoved: 0 };
    try {
      await cleanup(queue, result);
    } catch (err) {
      result.error = safeErrorMessage(err);
    } finally {
      try { await queue.close(); } catch { /* closing a broken connection is best-effort */ }
    }
    results.push(result);
  }
  return results;
}

let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;

async function cleanupAndReport(): Promise<void> {
  try {
    for (const r of await cleanupRetiredQueues()) {
      if (r.error) console.warn(`[RetiredQueues] ${r.queue}: cleanup failed (${r.error}); retried in an hour`);
      else if (r.repeatablesRemoved + r.jobsRemoved > 0) {
        console.log(`[RetiredQueues] ${r.queue}: removed ${r.jobsRemoved} job(s) and ${r.repeatablesRemoved} repeatable(s)`);
      }
    }
  } catch (err) {
    console.warn(`[RetiredQueues] Cleanup did not run (${safeErrorMessage(err)}); retried in an hour`);
  }
}

/** Starts the cleanup and returns at once. */
export function initializeRetiredQueueCleanup(): void {
  const run = (): void => {
    running ??= cleanupAndReport().finally(() => { running = null; });
  };
  run();
  timer ??= setInterval(run, REPEAT_CLEANUP_MS).unref();
}

export async function shutdownRetiredQueueCleanup(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
}
