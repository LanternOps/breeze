import { Job, Queue, Worker } from 'bullmq';
import * as dbModule from '../db';
import { getBullMQConnection } from '../services/redis';
import { attachWorkerObservability } from './workerObservability';
import {
  dispatchScheduledTestRestore,
  ensurePostBackupIntegrityChecks,
  planScheduledTestRestores,
  recalculateReadinessScores,
  timeoutStaleVerifications,
  type ScheduledTestRestoreTarget,
} from '../routes/backup/verificationService';
import { testRestoreDispatchDelayMs } from '../routes/backup/testRestoreSampling';
import { jobSchedule } from './scheduleRegistry';

const BACKUP_VERIFICATION_QUEUE = 'backup-verification';
const POST_BACKUP_EVERY_MS = 10 * 60 * 1000;
const DAILY_READINESS_CRON = jobSchedule('backup-readiness-score');
const TEST_RESTORE_SAMPLER_CRON = jobSchedule('backup-test-restore-sampler');
/** The weekly job this replaced (#13262); its repeatable is removed on start. */
const LEGACY_WEEKLY_RESTORE_JOB = 'weekly-test-restore';
const DISPATCH_ENQUEUE_BATCH = 500;

type BackupVerificationJobData =
  | { type: 'post-backup-integrity-check'; queuedAt: string }
  | { type: 'readiness-score-calculator'; queuedAt: string }
  | { type: 'test-restore-sampler'; queuedAt: string }
  /** Legacy: a weekly job already queued when this version deploys runs the sampler. */
  | { type: typeof LEGACY_WEEKLY_RESTORE_JOB; queuedAt: string }
  | { type: 'test-restore-dispatch'; target: ScheduledTestRestoreTarget }
  | { type: 'verification-timeout-check'; queuedAt: string };

const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

let backupVerificationQueue: Queue<BackupVerificationJobData> | null = null;
let backupVerificationWorker: Worker<BackupVerificationJobData> | null = null;

function getBackupVerificationQueue(): Queue<BackupVerificationJobData> {
  if (!backupVerificationQueue) {
    backupVerificationQueue = new Queue<BackupVerificationJobData>(BACKUP_VERIFICATION_QUEUE, {
      connection: getBullMQConnection(),
    });
  }
  return backupVerificationQueue;
}

function createBackupVerificationWorker(): Worker<BackupVerificationJobData> {
  return new Worker<BackupVerificationJobData>(
    BACKUP_VERIFICATION_QUEUE,
    async (job: Job<BackupVerificationJobData>) => {
      // Has a transaction of its own for each backup.
      if (job.data.type === 'post-backup-integrity-check') {
        const created = await ensurePostBackupIntegrityChecks();
        return { created };
      }
      return runWithSystemDbAccess(async () => {
        if (job.data.type === 'test-restore-sampler' || job.data.type === LEGACY_WEEKLY_RESTORE_JOB) {
          return enqueueScheduledTestRestores();
        }
        if (job.data.type === 'test-restore-dispatch') {
          const dispatched = await dispatchScheduledTestRestore(job.data.target);
          return { dispatched };
        }
        if (job.data.type === 'verification-timeout-check') {
          const timedOut = await timeoutStaleVerifications();
          return { timedOut };
        }
        const computed = await recalculateReadinessScores();
        return { computed };
      });
    },
    {
      connection: getBullMQConnection(),
      concurrency: 3,
      lockDuration: 120_000,
      lockRenewTime: 60_000,
    }
  );
}

/**
 * The daily test restore pass (#13262): choose today's devices per
 * organization, then enqueue each as its own delayed job, spread over the
 * dispatch window by a per-device, per-day offset. The job id dedupes a device
 * within a day if the pass is retried.
 */
async function enqueueScheduledTestRestores(): Promise<Record<string, number>> {
  const { targets, stats } = await planScheduledTestRestores();
  const queue = getBackupVerificationQueue();
  for (let i = 0; i < targets.length; i += DISPATCH_ENQUEUE_BATCH) {
    await queue.addBulk(targets.slice(i, i + DISPATCH_ENQUEUE_BATCH).map((target) => {
      const dayKey = target.plannedAt.slice(0, 10);
      return {
        name: 'test-restore-dispatch',
        data: { type: 'test-restore-dispatch' as const, target },
        opts: {
          jobId: `test-restore-dispatch-${target.deviceId}-${dayKey}`,
          delay: testRestoreDispatchDelayMs(target.deviceId, dayKey),
          // Kept by age, not count, so the per-day jobId still dedupes a
          // retried pass after a busy day's dispatches have completed.
          removeOnComplete: { age: 2 * 24 * 60 * 60 },
          removeOnFail: { age: 2 * 24 * 60 * 60 },
        },
      };
    }));
  }
  console.info('[BackupVerificationJobs] Test restore pass planned', stats);
  return { planned: targets.length, ...stats };
}

async function scheduleRepeatableJobs(): Promise<void> {
  const queue = getBackupVerificationQueue();
  const repeatables = await queue.getRepeatableJobs();

  for (const job of repeatables) {
    if (
      job.name === 'post-backup-integrity-check'
      || job.name === 'readiness-score-calculator'
      || job.name === 'test-restore-sampler'
      || job.name === LEGACY_WEEKLY_RESTORE_JOB
      || job.name === 'verification-timeout-check'
    ) {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    'post-backup-integrity-check',
    { type: 'post-backup-integrity-check', queuedAt: new Date().toISOString() },
    {
      jobId: 'backup-verification-post-backup',
      repeat: { every: POST_BACKUP_EVERY_MS },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    }
  );

  await queue.add(
    'readiness-score-calculator',
    { type: 'readiness-score-calculator', queuedAt: new Date().toISOString() },
    {
      jobId: 'backup-verification-readiness-daily',
      repeat: { pattern: DAILY_READINESS_CRON },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    }
  );

  await queue.add(
    'test-restore-sampler',
    { type: 'test-restore-sampler', queuedAt: new Date().toISOString() },
    {
      jobId: 'backup-verification-test-restore-sampler',
      repeat: { pattern: TEST_RESTORE_SAMPLER_CRON },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    }
  );

  await queue.add(
    'verification-timeout-check',
    { type: 'verification-timeout-check', queuedAt: new Date().toISOString() },
    {
      jobId: 'backup-verification-timeout-check',
      repeat: { every: 5 * 60 * 1000 }, // every 5 minutes
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    }
  );
}

export async function initializeBackupVerificationJobs(): Promise<void> {
  if (backupVerificationWorker) {
    return;
  }

  backupVerificationWorker = createBackupVerificationWorker();
  attachWorkerObservability(backupVerificationWorker, 'backupVerificationWorker');
  backupVerificationWorker.on('error', (error) => {
    console.error('[BackupVerificationJobs] Worker error:', error);
  });
  backupVerificationWorker.on('failed', (job, error) => {
    console.error(`[BackupVerificationJobs] Job ${job?.id} (${job?.data?.type}) failed:`, error);
  });

  await scheduleRepeatableJobs();
  console.log('[BackupVerificationJobs] Initialized');
}

export async function shutdownBackupVerificationJobs(): Promise<void> {
  if (backupVerificationWorker) {
    await backupVerificationWorker.close();
    backupVerificationWorker = null;
  }
  if (backupVerificationQueue) {
    await backupVerificationQueue.close();
    backupVerificationQueue = null;
  }
}
