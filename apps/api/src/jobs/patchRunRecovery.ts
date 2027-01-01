import { and, asc, eq, gt, gte, or, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { patchJobs } from '../db/schema';
import { patchRunEndsAt } from '../services/patchSiteInstalls';
import { getRedis } from '../services/redis';
import { captureException } from '../services/sentry';
import { PG_UUID_REGEX } from '../utils/uuid';
import {
  checkPatchJobCompletion,
  closeUnstartedPatchRun,
  COMPLETION_CHECK_DELAY_MS,
  countDevicesWithoutRow,
  isPatchJobDeviceQueued,
  PATCH_RUN_START_LIMIT_MS,
  PATCH_RUN_TIME_SQL,
  readUnrecordedInstalls,
  RECONCILE_MIN_AGE_MS,
  settleSentPatchInstall,
} from './patchJobExecutor';

/**
 * The patch scheduler's one-minute pass over runs that no queue job will
 * finish. Read from `patch_jobs`, the install commands and the result rows; the
 * queue is only asked whether a device's job is still on its way.
 *
 *  - NOT STARTED within PATCH_RUN_START_LIMIT_MS of its time: closed as failed,
 *    with a row per device that says so. (Before that, the scheduler queues it
 *    again: `selectStaleScheduledJobIds`.)
 *  - STARTED: a device without an install waits for its turn, and gets it from
 *    `givePatchTurns` (jobs/patchRunTurns.ts), also when its first job is lost.
 *  - SENT by a version whose task waited for the result, and that task is gone:
 *    the install keeps its own result.
 *  - OVER (`patchRunEndsAt`), or without a device to wait for: the completion
 *    check runs. A device that got no install gets a row that says so. A job
 *    whose installs are still at work, or wait for an offline device, stays open
 *    for them; one that was deleted is not waited for after the end. The check
 *    ends no run whose sent installs this pass has yet to record.
 */
export interface PatchRunRecoveryResult {
  closedUnstarted: number;
  settledInstalls: number;
  checkedAtDeadline: number;
}

const PAGE_SIZE = 200;
/** The pass ends before the next tick; the rest follows then. */
const MAX_PASS_MS = 40_000;
/** The queued completion check goes first. */
const DEADLINE_GRACE_MS = 2 * 60_000;
/** An open job past its deadline can wait for its devices for days: it is looked at in one pass of this many. */
const OPEN_RUN_EVERY = 10;
const LOG = '[PatchRunRecovery]';

const system = <T>(fn: () => Promise<T>, label: string): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn, label));

const STARTED_AT_SQL = sql`COALESCE(${patchJobs.startedAt}, ${patchJobs.scheduledAt}, ${patchJobs.createdAt})`;
const before = (column: SQL, at: number) => sql`${column} < ${new Date(at).toISOString()}`;

type Run = Pick<typeof patchJobs.$inferSelect, 'id' | 'orgId' | 'targets' | 'startedAt' | 'scheduledAt' | 'createdAt' | 'devicesPending'>
  & { pastDeadline: boolean };
type RunStatus = 'scheduled' | 'running';

/** The end of the time a pass has. A handler that sees it says that its run is not finished. */
type Clock = { over: () => boolean };

/** One page of runs in the order of their id. Rows a pass does not change must not hide the ones behind them. */
function readRuns(status: RunStatus, where: SQL | undefined, now: number, from: SQL | undefined): Promise<Run[]> {
  return system(() => db
    .select({
      id: patchJobs.id,
      orgId: patchJobs.orgId,
      targets: patchJobs.targets,
      startedAt: patchJobs.startedAt,
      scheduledAt: patchJobs.scheduledAt,
      createdAt: patchJobs.createdAt,
      devicesPending: patchJobs.devicesPending,
      pastDeadline: sql<boolean>`${before(STARTED_AT_SQL, now - COMPLETION_CHECK_DELAY_MS - DEADLINE_GRACE_MS)}`,
    })
    .from(patchJobs)
    .where(and(eq(patchJobs.status, status), where, from))
    .orderBy(asc(patchJobs.id))
    .limit(PAGE_SIZE), 'patchRunRecovery.read');
}

/**
 * Where a pass that ran out of time stopped: the next one goes on behind that
 * run, and comes back to the ones before it at its end. Only a hint: without it
 * a pass starts at the lowest id.
 */
const stoppedKey = (status: RunStatus) => `patch-run-recovery:stopped-at:${status}`;
async function stoppedAt(status: RunStatus): Promise<string | null> {
  try {
    const id = await getRedis()?.get(stoppedKey(status));
    return id && PG_UUID_REGEX.test(id) ? id : null;
  } catch (error) {
    report('the resume point could not be read', error);
    return null;
  }
}
async function noteStoppedAt(status: RunStatus, runId: string | null): Promise<void> {
  try {
    if (runId) await getRedis()?.set(stoppedKey(status), runId, 'EX', 3600);
    else await getRedis()?.del(stoppedKey(status));
  } catch (error) {
    report('the resume point could not be written', error);
  }
}

async function eachRun(
  status: RunStatus,
  where: SQL | undefined,
  now: number,
  clock: Clock,
  handle: (run: Run) => Promise<void>,
): Promise<void> {
  try {
    const resumeAfter = await stoppedAt(status);
    // Behind the resume point first, then from the start up to it.
    const ranges = resumeAfter
      ? [{ after: resumeAfter as string | null, upTo: null }, { after: null, upTo: resumeAfter }]
      : [{ after: null, upTo: null }];
    for (const range of ranges) {
      for (let after: string | null = range.after; ;) {
        const page: Run[] = await readRuns(status, where, now, and(
          after ? gt(patchJobs.id, after) : undefined,
          range.upTo ? sql`${patchJobs.id} <= ${range.upTo}` : undefined,
        ));
        for (const run of page) {
          try {
            await handle(run);
          } catch (error) {
            // The row is unchanged: the next pass takes it again.
            report(`patch job ${run.id} could not be handled`, error, { org_id: run.orgId });
          }
          if (clock.over()) {
            console.warn(`${LOG} Out of time for this pass; the next one goes on behind patch job ${run.id}`);
            await noteStoppedAt(status, run.id);
            return;
          }
        }
        if (page.length < PAGE_SIZE) break;
        after = page[page.length - 1]!.id;
      }
    }
    if (resumeAfter) await noteStoppedAt(status, null);
  } catch (error) {
    report(`the pass over ${status} runs failed`, error);
  }
}

function report(what: string, error: unknown, tags?: Record<string, string>): void {
  console.error(`${LOG} ${what}:`, error instanceof Error ? error.message : error);
  captureException(error instanceof Error ? error : new Error(String(error)), undefined, tags, { fingerprint: ['patch-run-recovery'] });
}

export async function recoverPatchRuns(now = Date.now(), maxPassMs = MAX_PASS_MS): Promise<PatchRunRecoveryResult> {
  const endAt = Date.now() + maxPassMs;
  const clock: Clock = { over: () => Date.now() >= endAt };
  const result: PatchRunRecoveryResult = { closedUnstarted: 0, settledInstalls: 0, checkedAtDeadline: 0 };

  await eachRun('scheduled', before(PATCH_RUN_TIME_SQL, now - PATCH_RUN_START_LIMIT_MS), now, clock, async (run) => {
    if (await system(() => closeUnstartedPatchRun(run), 'patchRunRecovery.close')) result.closedUnstarted += 1;
  });

  const unfinished = or(
    and(gt(patchJobs.devicesPending, 0), before(STARTED_AT_SQL, now - RECONCILE_MIN_AGE_MS)),
    // Counted as failed by the check, or by a version that did not know waiting devices;
    // or their install is under way, and a device among them can be deleted.
    and(
      or(gte(patchJobs.devicesFailed, 1), gt(patchJobs.devicesQueued, 0)),
      before(STARTED_AT_SQL, now - COMPLETION_CHECK_DELAY_MS - DEADLINE_GRACE_MS),
      sql`(hashtext(${patchJobs.id}::text) & 2147483647) % ${OPEN_RUN_EVERY} = ${Math.floor(now / 60_000) % OPEN_RUN_EVERY}`,
    ),
  );
  await eachRun('running', unfinished, now, clock, async (run) => {
    const unrecorded = await system(() => readUnrecordedInstalls(run), 'patchRunRecovery.unrecorded');
    // A device that fails must not hold back the others, or the deadline below.
    const failures: unknown[] = [];
    for (const { id: deviceId } of unrecorded) {
      if (clock.over()) break;
      try {
        if (await isPatchJobDeviceQueued(run.id, deviceId)) continue;
        if (await settleSentPatchInstall({ patchJobId: run.id, deviceId, orgId: run.orgId }, run.targets)) result.settledInstalls += 1;
      } catch (error) {
        failures.push(error);
      }
    }
    // Asked here first: the check itself keeps every sending task of the run waiting.
    const isOver = now >= patchRunEndsAt(run).getTime();
    if (isOver || (run.pastDeadline && run.devicesPending > 0
      && await system(() => countDevicesWithoutRow(run), 'patchRunRecovery.open') === 0)) {
      await checkPatchJobCompletion(run.id);
      result.checkedAtDeadline += 1;
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `${failures.length} of ${unrecorded.length} device(s) could not be handled: ${String(failures[0])}`);
    }
  });

  if (Object.values(result).some((count) => count > 0)) console.warn(`${LOG} pass`, result);
  return result;
}
