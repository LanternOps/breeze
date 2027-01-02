import { and, asc, eq, inArray, lt, ne, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { drExecutions } from '../db/schema';
import { DR_EXECUTION_ACTIVE_STATUSES } from '../services/drPlanWrites';
import { cancelWaitingDrRecoveries } from '../services/drRunStop';
import { captureException } from '../services/sentry';
import { offerAfterCommit } from './offerEach';

/** A run this young still has the job its start queued. */
const SWEEP_MIN_AGE_MS = 60_000;
/**
 * A run that is still open this long after its start is ended, whatever holds
 * it. Longer than any plan runs: a step waits 24 hours at most.
 */
export const DR_RUN_MAX_AGE_MS = 14 * 24 * 60 * 60_000;
export const DR_RUN_TOO_OLD_MESSAGE =
  'This run was still open after 14 days and was ended. Nothing more is sent to a device. Check the devices, then start a new run if one is still needed.';
/** Far above what one server runs at a time; it only bounds one pass. */
const SWEEP_LIMIT = 500;

/**
 * Offers every open DR run to its queue again. A run is driven by one job; when
 * that job is lost, nothing else moves the run on. Whether a run may still
 * start something is decided by the reconcile itself, under the row of the run
 * (drRunDispatch.ts): one that waited too long ends with the reason.
 *
 * One that is open for 14 days ends here, also one that the reconcile leaves
 * alone because nobody knows who started it: an open run blocks its plan.
 *
 * It locks a run before its commands, as an abort does (routes/dr.ts). What locks
 * commands alone, the deadlines for restores of an earlier version, is a domain of
 * the reaper of its own, before this one.
 *
 * Runs in the stale command reaper's tick. Returns how many runs it ended. A
 * run that cannot be ended stays open for the next pass and keeps no other one
 * from being handled.
 */
export async function sweepOpenDrExecutions(): Promise<number> {
  const tooOld = await db.select({ id: drExecutions.id }).from(drExecutions).where(and(
    inArray(drExecutions.status, [...DR_EXECUTION_ACTIVE_STATUSES]),
    lt(drExecutions.createdAt, new Date(Date.now() - DR_RUN_MAX_AGE_MS)),
  )).orderBy(asc(drExecutions.createdAt)).limit(SWEEP_LIMIT);
  let ended = 0;
  for (const { id } of tooOld) {
    try {
      if (await withDbTransaction(() => endTooOld(id))) ended += 1;
    } catch (error) {
      console.error(`[DrExecutionSweep] run ${id} is open for 14 days and could not be ended:`, error);
      captureException(error, undefined, { drExecutionId: id }, { fingerprint: ['dr-execution-sweep'] });
    }
  }
  const open = await db.select({ id: drExecutions.id }).from(drExecutions).where(and(
    inArray(drExecutions.status, [...DR_EXECUTION_ACTIVE_STATUSES]),
    // The reconcile leaves such a run open and does nothing with it.
    ne(drExecutions.authorizationState, 'quarantined_authorization_unknown'),
    lt(drExecutions.createdAt, new Date(Date.now() - SWEEP_MIN_AGE_MS)),
  )).orderBy(asc(drExecutions.createdAt)).limit(SWEEP_LIMIT);
  if (open.length === 0) return ended;
  const { offerDrExecutionReconcile } = await import('./drExecutionWorker');
  offerAfterCommit('DrExecutionSweep', open, ({ id }) => offerDrExecutionReconcile(id));
  return ended;
}

/** The run and what no device of it has begun end together. */
async function endTooOld(id: string): Promise<boolean> {
  const [run] = await db.update(drExecutions).set({
    status: 'failed',
    completedAt: new Date(),
    results: sql`coalesce(${drExecutions.results}, '{}'::jsonb)
      || jsonb_build_object('dispatchStatus', 'failed', 'haltReason',
        concat_ws(' ', ${DR_RUN_TOO_OLD_MESSAGE}::text, 'Before: ' || (${drExecutions.results}->>'haltReason')), 'activeGroupId', null)`,
  }).where(and(eq(drExecutions.id, id), inArray(drExecutions.status, [...DR_EXECUTION_ACTIVE_STATUSES])))
    .returning({ id: drExecutions.id, orgId: drExecutions.orgId });
  if (!run) return false;
  console.warn(`[DrExecutionSweep] run ${run.id} was still open after 14 days and was ended`);
  // It frees the devices for the next run.
  await cancelWaitingDrRecoveries(run, null);
  return true;
}
