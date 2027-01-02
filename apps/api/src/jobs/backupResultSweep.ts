import { and, asc, eq, inArray, isNotNull, lt, lte, type SQL } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { backupJobs } from '../db/schema';
import { RECEIVED_RESULT_MAX_AGE_MS, RECEIVED_RESULT_MAX_TRIES, RECEIVED_RESULT_TRY_WAITS_MS } from '../services/backupReceivedResult';
import { captureException } from '../services/sentry';
import { offerAfterCommit } from './offerEach';

const SWEEP_LIMIT = 200;
/** When the queue still has the entry: look again soon, and count no try. */
const IN_HAND_WAIT_MS = 2 * 60_000;

export const RESULT_NOT_RECORDED_MESSAGE =
  'The device finished this backup, but its result could not be recorded, so there is no restore point. Run the backup again.';

/**
 * Hands a stored result that nothing has recorded to the queue again: five tries
 * in all, about 1, 6, 21 and 66 minutes after the first. Then the server gives
 * up, so that the device can start its next backup. The result is dropped, and a
 * job that still waits for it ends as failed with the reason. A job that ended
 * otherwise keeps its end. While Redis is away no try is counted, and a result
 * is given up after a day.
 *
 * Each look moves the time of the next one, so results that cannot be recorded
 * make room for newer ones.
 *
 * Runs in the stale command reaper's tick. Returns how many results were too old.
 */
export async function sweepReceivedBackupResults(now = new Date()): Promise<number> {
  const tooOld = await giveUp(lt(backupJobs.resultReceivedAt, new Date(now.getTime() - RECEIVED_RESULT_MAX_AGE_MS)), now);
  if (tooOld.length > 0) report(tooOld, 'within a day');

  // Ids only: one result can be 5 MB.
  const due = await db.select({ id: backupJobs.id, tries: backupJobs.resultTries }).from(backupJobs).where(and(
    isNotNull(backupJobs.receivedResult),
    lte(backupJobs.resultNextTryAt, now),
  )).orderBy(asc(backupJobs.resultNextTryAt)).limit(SWEEP_LIMIT);
  if (due.length === 0) return tooOld.length;
  const { enqueueStoredBackupResult, storedBackupResultState } = await import('./backupEnqueue');
  offerAfterCommit('BackupResultSweep', due, async ({ id, tries: stored }) => {
    const tries = stored ?? 1;
    const state = await storedBackupResultState(id);
    if (state === 'in_hand') return lookAgain(id, tries, IN_HAND_WAIT_MS);
    if (tries >= RECEIVED_RESULT_MAX_TRIES) {
      const given = await withSystemDbAccessContext(() => giveUp(eq(backupJobs.id, id), new Date()));
      // The worker has reported a last try that failed, with its error.
      if (given.length > 0 && state !== 'failed') report(given, `in ${RECEIVED_RESULT_MAX_TRIES} tries`);
      return;
    }
    await enqueueStoredBackupResult(id);
    await lookAgain(id, tries + 1, RECEIVED_RESULT_TRY_WAITS_MS[tries]!);
  });
  return tooOld.length;
}

async function lookAgain(id: string, tries: number, waitMs: number): Promise<void> {
  await withSystemDbAccessContext(() => db.update(backupJobs)
    .set({ resultTries: tries, resultNextTryAt: new Date(Date.now() + waitMs) })
    .where(and(eq(backupJobs.id, id), isNotNull(backupJobs.receivedResult))));
}

/** Drops the stored results that match, and ends the jobs that still wait for them. */
async function giveUp(which: SQL, now: Date): Promise<string[]> {
  const dropped = await db.update(backupJobs)
    .set({ receivedResult: null })
    .where(and(isNotNull(backupJobs.receivedResult), which))
    .returning({ id: backupJobs.id });
  const ids = dropped.map(({ id }) => id);
  if (ids.length > 0) {
    await db.update(backupJobs)
      .set({ status: 'failed', completedAt: now, updatedAt: now, errorLog: RESULT_NOT_RECORDED_MESSAGE })
      .where(and(inArray(backupJobs.id, ids), inArray(backupJobs.status, ['pending', 'running'])));
  }
  return ids;
}

function report(ids: string[], limit: string): void {
  const message = `[BackupResultSweep] ${ids.length} backup result(s) could not be recorded ${limit}`;
  console.error(message, ids);
  captureException(new Error(message));
}
