/**
 * Daily warning before a holding-area deploy key expires (#8318 wave D-2,
 * spec 2026-10-12 §10.5): every active key that expires within
 * DEPLOY_KEY_EXPIRY_WARNING_DAYS gets one notice to its partner's full partner
 * admins (services/deployKeys/alerts.ts), once per key — the notice is keyed on
 * the key and its expiry, and a rotation is a new key with its own expiry.
 *
 * Nothing runs while the platform flag PRE_ASSIGNMENT_ENROLLMENT_ENABLED is
 * off: no key can enroll then. A key that is still inside the window when the
 * flag comes on is warned on the next run.
 *
 * The candidate SELECT reads partner_deploy_keys, which is system-only under
 * RLS, in a system context; each alert then runs in its own (raiseDeployKeyAlert
 * never throws, so one partner's failure does not stop the sweep).
 */
import { Queue, Worker } from 'bullmq';
import { and, asc, eq, gt, lte } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { partnerDeployKeys } from '../db/schema';
import { preAssignmentEnrollmentEnabled } from '../config/env';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { DEPLOY_KEY_EXPIRY_WARNING_DAYS, raiseDeployKeyAlert } from '../services/deployKeys/alerts';
import { attachWorkerObservability } from './workerObservability';
import { jobSchedule } from './scheduleRegistry';

const LOG_PREFIX = '[DeployKeyExpiryWarning]';
const QUEUE_NAME = 'deploy-key-expiry-warning';

/**
 * Upper bound on one run. A partner holds at most 50 active keys
 * (DEPLOY_KEY_MAX_ACTIVE_PER_PARTNER); anything past the bound is warned the
 * next day, soonest expiry first.
 */
export const DEPLOY_KEY_EXPIRY_WARNING_MAX_PER_RUN = 5_000;

export interface DeployKeyExpiryWarningSummary {
  candidates: number;
  sent: number;
  /** Already warned for this key and expiry. */
  duplicate: number;
  failed: number;
  durationMs: number;
}

let warningQueue: Queue | null = null;
let warningWorker: Worker | null = null;

export function getDeployKeyExpiryWarningQueue(): Queue {
  if (!warningQueue) warningQueue = new Queue(QUEUE_NAME, { connection: getBullMQConnection() });
  return warningQueue;
}

export async function runDeployKeyExpiryWarningOnce(now: Date = new Date()): Promise<DeployKeyExpiryWarningSummary> {
  const startedAt = Date.now();
  const summary: DeployKeyExpiryWarningSummary = { candidates: 0, sent: 0, duplicate: 0, failed: 0, durationMs: 0 };
  if (!preAssignmentEnrollmentEnabled()) {
    summary.durationMs = Date.now() - startedAt;
    return summary;
  }

  const horizon = new Date(now.getTime() + DEPLOY_KEY_EXPIRY_WARNING_DAYS * 86_400_000);
  const candidates = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .select({ id: partnerDeployKeys.id, partnerId: partnerDeployKeys.partnerId, expiresAt: partnerDeployKeys.expiresAt })
    .from(partnerDeployKeys)
    .where(and(
      eq(partnerDeployKeys.status, 'active'),
      gt(partnerDeployKeys.expiresAt, now),
      lte(partnerDeployKeys.expiresAt, horizon),
    ))
    .orderBy(asc(partnerDeployKeys.expiresAt), asc(partnerDeployKeys.id))
    .limit(DEPLOY_KEY_EXPIRY_WARNING_MAX_PER_RUN), 'deployKeyExpiryWarning.candidates'));

  summary.candidates = candidates.length;
  for (const key of candidates) {
    const outcome = await raiseDeployKeyAlert(
      { kind: 'expiring', partnerId: key.partnerId, deployKeyId: key.id, expiresAt: key.expiresAt },
      now,
    );
    if (outcome.status === 'sent') summary.sent += 1;
    else if (outcome.status === 'duplicate') summary.duplicate += 1;
    else if (outcome.status === 'failed') summary.failed += 1;
  }

  summary.durationMs = Date.now() - startedAt;
  if (summary.candidates > 0) {
    console.log(`${LOG_PREFIX} ${summary.sent} warned, ${summary.duplicate} already warned, ${summary.failed} failed, of ${summary.candidates} keys expiring within ${DEPLOY_KEY_EXPIRY_WARNING_DAYS} days (${summary.durationMs}ms)`);
  }
  return summary;
}

export async function initializeDeployKeyExpiryWarning(): Promise<void> {
  try {
    warningWorker = new Worker(QUEUE_NAME, () => runDeployKeyExpiryWarningOnce(), {
      connection: getBullMQConnection(),
      concurrency: 1,
    });
    attachWorkerObservability(warningWorker, 'deployKeyExpiryWarning');
    warningWorker.on('error', (error) => {
      console.error(`${LOG_PREFIX} Worker error:`, error);
      captureException(error);
    });

    const queue = getDeployKeyExpiryWarningQueue();
    for (const job of await queue.getRepeatableJobs()) await queue.removeRepeatableByKey(job.key);
    await queue.add('warn', {}, {
      repeat: { pattern: jobSchedule('deploy-key-expiry-warning') },
      removeOnComplete: { count: 5 },
      removeOnFail: { count: 10 },
    });
    console.log(`${LOG_PREFIX} worker initialized`);
  } catch (error) {
    console.error(`${LOG_PREFIX} Failed to initialize:`, error);
    throw error;
  }
}

export async function shutdownDeployKeyExpiryWarning(): Promise<void> {
  if (warningWorker) {
    await warningWorker.close();
    warningWorker = null;
  }
  if (warningQueue) {
    await warningQueue.close();
    warningQueue = null;
  }
}
