/**
 * The terminal result of a backup between its arrival and its record.
 *
 * A device deletes its copy of a result when the server acknowledges it, so the
 * server stores the result on the job row first. The queue that turns it into a
 * restore point is only the fast way: a stored result that nothing has recorded
 * is offered again (jobs/backupResultSweep.ts).
 *
 * A result is taken once per job, and only for a job that was sent: every
 * dispatch stamps the job before the command goes out, in the transaction that
 * builds it. So a result for a job that was never sent, or a second one for the
 * same job, changes nothing. That is a fact of the job row; it does not depend
 * on a note in Redis.
 *
 * Size: the whole result, at most MAX_COMMAND_RESULT_BYTES (5 MB,
 * routes/agents/schemas.ts), written by one UPDATE. The restore point, its file
 * list and its index are written by the worker.
 */
import { and, eq, isNotNull, isNull, not, or, sql } from 'drizzle-orm';
import { db } from '../db';
import { backupJobs } from '../db/schema';
import { isOnDemandTarget } from './backupSelection';

/** The job ends as failed when its stored result is this old, whatever kept it from being recorded. */
export const RECEIVED_RESULT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const MINUTE_MS = 60_000;
/**
 * How long to wait after each try to record a stored result. The first try is
 * the queue entry of the socket handler. After the last one the job ends as
 * failed, about 70 minutes after the device delivered its result: until then no
 * other backup of the device starts.
 */
export const RECEIVED_RESULT_TRY_WAITS_MS = [1, 5, 15, 45, 5].map((minutes) => minutes * MINUTE_MS);
export const RECEIVED_RESULT_MAX_TRIES = RECEIVED_RESULT_TRY_WAITS_MS.length;

export type StoreBackupResultOutcome =
  /** Stored now. */
  | 'stored'
  /** A result of this job is stored or recorded already. */
  | 'duplicate'
  /** The job was never sent, was sent as a command of its own, or is not a job of this device. */
  | 'not_sent';

/**
 * The same value without NUL characters, which Postgres text cannot hold. A
 * helper can report one inside an error text, and the result would then fail to
 * be recorded on every attempt.
 */
export function withoutNulCharacters<T extends object>(value: T): T {
  const json = JSON.stringify(value);
  if (!json.includes('\\u0000')) return value;
  // An even run of backslashes before it means the escape is real, not the text `\u0000`.
  return JSON.parse(json.replace(/(?<!\\)((?:\\\\)*)\\u0000/g, '$1')) as T;
}

/**
 * `storage_identity` is stamped with every dispatch and stays. The publish
 * deadline goes when the job ends, for example when storage reconciliation
 * completed it before the device could deliver its result.
 *
 * Not a backup of one database or machine by hand: it is stamped too, but it
 * travels as a command of its own, and that command brings its result.
 */
const wasSent = () => and(
  or(
    isNotNull(backupJobs.storageIdentity),
    isNotNull(backupJobs.publishLeaseExpiresAt),
    isNotNull(backupJobs.dispatchClaimedAt),
  ),
  not(sql`coalesce(${isOnDemandTarget()}, false)`),
);

/** Runs in the caller's context. A failure must reach the caller: the device then keeps its copy. */
export async function storeBackupResult(input: {
  jobId: string;
  deviceId: string;
  result: object;
}): Promise<StoreBackupResultOutcome> {
  const thisJob = and(eq(backupJobs.id, input.jobId), eq(backupJobs.deviceId, input.deviceId));
  const [stored] = await db
    .update(backupJobs)
    .set({
      receivedResult: JSON.stringify(input.result), resultReceivedAt: sql`now()`, updatedAt: new Date(),
      resultTries: 1, resultNextTryAt: sql`now() + make_interval(secs => ${RECEIVED_RESULT_TRY_WAITS_MS[0]! / 1000})`,
    })
    .where(and(thisJob, isNull(backupJobs.resultReceivedAt), wasSent()))
    .returning({ id: backupJobs.id });
  if (stored) return 'stored';
  const [job] = await db
    .select({ resultReceivedAt: backupJobs.resultReceivedAt })
    .from(backupJobs)
    .where(thisJob)
    .limit(1);
  return job?.resultReceivedAt ? 'duplicate' : 'not_sent';
}

/** The stored result of a job that nothing has recorded yet. */
export async function readReceivedResult(jobId: string): Promise<{
  orgId: string; deviceId: string; result: string; tries: number;
} | null> {
  const [job] = await db
    .select({ orgId: backupJobs.orgId, deviceId: backupJobs.deviceId, result: backupJobs.receivedResult, tries: backupJobs.resultTries })
    .from(backupJobs)
    .where(eq(backupJobs.id, jobId))
    .limit(1);
  return job?.result ? { ...job, result: job.result, tries: job.tries ?? 1 } : null;
}

/** Whether a result of this job was stored here and has been recorded since. */
export async function receivedResultWasRecorded(jobId: string): Promise<boolean> {
  const [job] = await db
    .select({ recorded: sql<boolean>`${backupJobs.resultReceivedAt} IS NOT NULL AND ${backupJobs.receivedResult} IS NULL` })
    .from(backupJobs)
    .where(eq(backupJobs.id, jobId))
    .limit(1);
  return job?.recorded === true;
}

/** In the transaction that records the result. */
export async function clearReceivedResult(jobId: string): Promise<void> {
  await db.update(backupJobs).set({ receivedResult: null }).where(and(eq(backupJobs.id, jobId), isNotNull(backupJobs.receivedResult)));
}
