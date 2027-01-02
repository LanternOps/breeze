import { and, asc, eq, gt, gte, isNull, lt, type SQL } from 'drizzle-orm';
import * as dbModule from '../db';
import { backupConfigs, backupJobs } from '../db/schema';
import { resolveBackupConfigForDevice } from '../services/featureConfigResolver';
import { captureException } from '../services/sentry';
import { computeBackupCatchUpUntil, isBackupCatchUpEnabled } from './backupCatchUp';
import { offerBackupDispatch } from './backupEnqueue';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

/** A job this young still has the queue entry that its creator made. */
const LOST_DISPATCH_MIN_AGE_MS = 2 * 60_000;
/** A backup does not start later than this; at 60 minutes the reaper ends the job. */
export const LOST_DISPATCH_MAX_AGE_MS = 45 * 60_000;
const SWEEP_LIMIT = 500;
/**
 * The last job that a pass looked at. Jobs that only wait their turn in the
 * queue match too, so a long backlog takes more than one pass; without the
 * cursor each pass would look at the same part of it.
 */
let passCursor: string | null = null;

/**
 * Offers a job whose dispatch was lost to the queue again: still `pending`, and
 * no worker has taken it. That claim (prepareBackupDispatchTargets) is what
 * keeps a job that is offered twice from being sent twice.
 *
 * Left out: a job that waits for its device (jobs/backupCatchUp.ts has its own
 * sweep), a slice of a first backup (jobs/backupSeedMonitor.ts), a SQL Server
 * or Hyper-V backup by hand (its command is a device_commands row, and its
 * publish deadline is set when the job is created), and a job whose destination
 * was edited since: a dispatch runs the configuration it was queued for or fails.
 *
 * Runs on each check-schedules tick, with no DB context open.
 */
export async function offerLostBackupDispatches(now = new Date()): Promise<number> {
  const after = passCursor;
  const lost = await runWithSystemDbAccess(() => selectLost(now, after ? gt(backupJobs.id, after) : undefined));
  // At the end of the list the next pass starts over.
  passCursor = lost.length === SWEEP_LIMIT ? lost.at(-1)!.jobId : null;

  let offered = 0;
  for (const job of lost) {
    try {
      if (await offerBackupDispatch(job, () => runWithSystemDbAccess(() => stillLost(job.jobId, now)))) offered += 1;
    } catch (err) {
      console.error(`[BackupWorker] Failed to offer the lost dispatch of backup job ${job.jobId} again:`, err);
      captureException(err, undefined, { backup_dispatch_issue: 'lost-dispatch-offer-failed' });
    }
  }
  if (offered > 0) console.warn(`[BackupWorker] Offered ${offered} backup job(s) again whose dispatch was lost`);
  return offered;
}

/** At most SWEEP_LIMIT jobs that wait for a dispatch, by id, each with the generation of its configuration. */
const selectLost = (now: Date, which: SQL | undefined) => db
  .select({
    jobId: backupJobs.id, configId: backupJobs.configId, orgId: backupJobs.orgId, deviceId: backupJobs.deviceId,
    type: backupJobs.type, featureLinkId: backupJobs.featureLinkId, createdAt: backupJobs.createdAt,
    configGeneration: backupConfigs.approvalGeneration,
  })
  .from(backupJobs)
  .innerJoin(backupConfigs, eq(backupConfigs.id, backupJobs.configId))
  .where(and(
    eq(backupJobs.status, 'pending'),
    isNull(backupJobs.dispatchClaimedAt),
    isNull(backupJobs.publishLeaseExpiresAt),
    isNull(backupJobs.catchUpUntil),
    isNull(backupJobs.seedSeriesId),
    isNull(backupJobs.lastKeepaliveAt),
    gt(backupJobs.createdAt, new Date(now.getTime() - LOST_DISPATCH_MAX_AGE_MS)),
    lt(backupJobs.createdAt, new Date(now.getTime() - LOST_DISPATCH_MIN_AGE_MS)),
    gte(backupJobs.createdAt, backupConfigs.updatedAt),
    which,
  ))
  .orderBy(asc(backupJobs.id))
  .limit(SWEEP_LIMIT);

type LostJob = Awaited<ReturnType<typeof selectLost>>[number];

/**
 * The same question for one job, after the queue said that it has no entry of
 * it: a worker can have run the dispatch, or somebody can have edited the
 * destination, since the pass selected its jobs. The entry then carries the
 * generation that this answer was read with, so a later edit still stops it.
 */
async function stillLost(jobId: string, now: Date): Promise<{ configGeneration: number; catchUpUntil?: string } | null> {
  const [job] = await selectLost(now, eq(backupJobs.id, jobId));
  if (!job) return null;
  return { configGeneration: job.configGeneration, catchUpUntil: await catchUpWindowOf(job) };
}

/** The window the scheduler gave the job, from the policy that is in force now; none for a job by hand, which can name a policy too. */
async function catchUpWindowOf(job: LostJob): Promise<string | undefined> {
  if (job.type !== 'scheduled' || !job.featureLinkId) return undefined;
  const policy = await resolveBackupConfigForDevice(job.deviceId);
  const schedule = policy?.featureLinkId === job.featureLinkId ? policy.settings?.schedule : null;
  return schedule && isBackupCatchUpEnabled(schedule)
    ? computeBackupCatchUpUntil(schedule, job.createdAt, policy!.resolvedTimezone)
    : undefined;
}
