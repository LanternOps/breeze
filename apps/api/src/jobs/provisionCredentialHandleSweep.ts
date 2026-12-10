/**
 * Provisioning credential handle sweep
 *
 * `POST /devices/provision` stores the new device's config blob (agent,
 * watchdog and helper tokens and the mTLS private key) in
 * `provision_credential_handles` behind a short-lived, single-use fetch
 * handle. A fetch deletes the row, and so does a fetch after expiry; a handle
 * that is never fetched used to stay until its device or org was deleted,
 * and the credentials in it stayed valid on the still-pending device.
 *
 * This sweep deletes every expired handle and retires the credentials it was
 * minted with on its device when that device is still pending and still
 * carries them (`sweepExpiredProvisionCredentialHandles`,
 * services/provisionCredentialHandle.ts). A device that has since connected
 * is left alone. The pending device row itself stays, for the admin to
 * delete or provision again.
 *
 * Scheduling: a sub-hourly `every:` tick (exempt from scheduleRegistry, which
 * allocates hourly and coarser schedules). `jobId` dedupes the repeatable
 * across API replicas. The handle TTL is minutes, so the sweep runs often
 * enough that an expired handle does not outlive its expiry by long.
 *
 * Idempotency: deletes are keyed on `expires_at < now()`; a second run finds
 * nothing. Safe to retry on failure.
 *
 * RLS: background jobs have no request context; each batch of the sweep
 * runs in its own `withSystemDbAccessContext`, system-wide by design, so one
 * batch's commit releases its locks and its audit writes (at most one batch
 * of them at a time).
 */

import { Queue, Worker, Job } from 'bullmq';
import { captureException } from '../services/sentry';
import { sweepExpiredProvisionCredentialHandles } from '../services/provisionCredentialHandle';
import { getBullMQConnection } from '../services/redis';
import { attachWorkerObservability } from './workerObservability';

const QUEUE_NAME = 'provision-credential-handle-sweep';
const JOB_NAME = 'provision-credential-handle-sweep';
const REPEAT_JOB_ID = 'provision-credential-handle-sweep';
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

let sweepQueue: Queue | null = null;
let sweepWorker: Worker | null = null;

export function getProvisionCredentialHandleSweepQueue(): Queue {
  if (!sweepQueue) {
    sweepQueue = new Queue(QUEUE_NAME, { connection: getBullMQConnection() });
  }
  return sweepQueue;
}

export function createProvisionCredentialHandleSweepWorker(): Worker {
  return new Worker(
    QUEUE_NAME,
    async (job: Job) => {
      if (job.name !== JOB_NAME) {
        console.warn(`[ProvisionCredentialHandleSweep] Ignoring unknown job name: ${job.name}`);
        return { handlesDeleted: 0, deviceCredentialsCleared: 0, skipped: true };
      }
      const startedAt = Date.now();
      // No context around the whole run: each batch commits in its own system context.
      const result = await sweepExpiredProvisionCredentialHandles();
      const durationMs = Date.now() - startedAt;
      if (result.handlesDeleted > 0) {
        console.log(
          `[ProvisionCredentialHandleSweep] Deleted ${result.handlesDeleted} expired handle(s), `
          + `retired credentials on ${result.deviceCredentialsCleared} pending device(s) in ${durationMs}ms`,
        );
      }
      return { ...result, durationMs };
    },
    {
      connection: getBullMQConnection(),
      concurrency: 1,
    },
  );
}

export async function scheduleProvisionCredentialHandleSweep(
  queue: Queue = getProvisionCredentialHandleSweepQueue(),
): Promise<void> {
  // Clear a previously-registered repeatable so a changed interval takes
  // effect on redeploy.
  const existingJobs = await queue.getRepeatableJobs();
  for (const job of existingJobs) {
    if (job.name === JOB_NAME) {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    JOB_NAME,
    {},
    {
      jobId: REPEAT_JOB_ID,
      repeat: { every: SWEEP_INTERVAL_MS },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 25 },
    },
  );
}

export async function initializeProvisionCredentialHandleSweepWorker(): Promise<void> {
  try {
    sweepWorker = createProvisionCredentialHandleSweepWorker();
    attachWorkerObservability(sweepWorker, 'provisionCredentialHandleSweep');

    sweepWorker.on('error', (error) => {
      console.error('[ProvisionCredentialHandleSweep] Worker error:', error);
      captureException(error);
    });

    sweepWorker.on('failed', (job, error) => {
      console.error(`[ProvisionCredentialHandleSweep] Job ${job?.id} failed:`, error);
      captureException(error);
    });

    await scheduleProvisionCredentialHandleSweep();
    console.log('[ProvisionCredentialHandleSweep] Worker initialized');
  } catch (error) {
    console.error('[ProvisionCredentialHandleSweep] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownProvisionCredentialHandleSweepWorker(): Promise<void> {
  if (sweepWorker) {
    await sweepWorker.close();
    sweepWorker = null;
  }
  if (sweepQueue) {
    await sweepQueue.close();
    sweepQueue = null;
  }
}

// Exported for test introspection.
export const __testOnly = {
  QUEUE_NAME,
  JOB_NAME,
  REPEAT_JOB_ID,
  SWEEP_INTERVAL_MS,
};
