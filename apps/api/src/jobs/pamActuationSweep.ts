import { sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { PAM_NOT_DISPATCHED_FAILURE_CODE } from '../services/pamOutcomeCodes';
import {
  PAM_APPLY_IS_LATE,
  PAM_APPLY_START_MINUTES,
  PAM_CLEANUP_JOINS,
  PAM_CLEANUP_WAITS,
  PAM_CLEANUP_WAY_IS_CLEAR,
  WITH_PAM_CLEANUPS_STILL_TRIED,
} from '../services/pamCleanupRules';
import { captureException } from '../services/sentry';
import { enqueueOpenPamActuation } from './intentOutboxPublisher';

/**
 * The one-minute pass that keeps an elevation cleanup going until the device
 * confirms it (`observed_state = 'cleaned'`), and picks up an approved
 * elevation whose queue job is gone. It runs in the expiry enforcer's tick
 * (jobs/pamJobs.ts) and reads `pam_actuations` itself, never the outbox mark:
 * a published outbox row says a job was queued, not that it ran.
 *
 * A CLEANUP has no maximum age: taking rights away late is right. It is due
 * while no command for it is on its way, which covers a lost job, a command
 * that expired or was answered with an error, and an attempt the worker had to
 * put off. The agent takes the same generation again (its ledger answers
 * `duplicate` and it re-runs the proof). Which cleanups are tried at all, and
 * when one waits for another elevation of the device, is in
 * services/pamCleanupRules.ts.
 *
 * An APPLY is only queued again in its first ten minutes and inside its own
 * window. After that it is closed as `not_dispatched_in_time`, so staff see
 * that it never started, and its generation moves on, so a late job does
 * nothing. The worker does the same when it gets the job first.
 */
const MAX_PER_RUN = 200;
/** The outbox publisher's normal path is seconds; leave it alone for a minute. */
const FIRST_LOOK_MINUTES = 1;
/**
 * Wait between two attempts: an eighth of the cleanup's age, 1 minute to 6
 * hours. None once what was in the way has ended: until this one is confirmed
 * the agent takes no new elevation.
 */
const MAX_RETRY_WAIT_HOURS = 6;

type DueActuation = { id: string; generation: number };

function rows<T>(result: unknown): T[] {
  const value = (result as { rows?: T[] }).rows ?? result;
  return Array.isArray(value) ? value : [];
}

async function closeLateApplies(): Promise<number> {
  return rows<{ id: string }>(await db.execute(sql`
    UPDATE pam_actuations a
    SET observed_state = 'failed', failure_code = ${PAM_NOT_DISPATCHED_FAILURE_CODE},
        generation = a.generation + 1, updated_at = now()
    WHERE a.observed_state = 'pending_dispatch' AND ${PAM_APPLY_IS_LATE}
    RETURNING a.id
  `)).length;
}

async function readDue(): Promise<DueActuation[]> {
  const applies = rows<DueActuation>(await db.execute(sql`
    SELECT id, generation
    FROM pam_actuations
    WHERE desired_state = 'active' AND observed_state = 'pending_dispatch' AND current_command_id IS NULL
      AND created_at < now() - ${FIRST_LOOK_MINUTES} * interval '1 minute'
      AND expires_at > now()
    ORDER BY created_at
    LIMIT ${MAX_PER_RUN}
  `));

  const cleanups = rows<DueActuation>(await db.execute(sql`
    ${WITH_PAM_CLEANUPS_STILL_TRIED}
    SELECT a.id, a.generation
    FROM a ${PAM_CLEANUP_JOINS}
    WHERE (c.id IS NULL OR c.status NOT IN ('pending', 'sent'))
      AND NOT ${PAM_CLEANUP_WAITS}
      AND (a.updated_at < now() - LEAST(
        ${MAX_RETRY_WAIT_HOURS} * interval '1 hour',
        GREATEST(
          ${FIRST_LOOK_MINUTES} * interval '1 minute',
          (now() - COALESCE(a.cleanup_requested_at, a.updated_at)) / 8
        )
      ) OR ${PAM_CLEANUP_WAY_IS_CLEAR})
    ORDER BY a.updated_at
    LIMIT ${MAX_PER_RUN}
  `));
  return [...cleanups, ...applies];
}

export async function sweepOpenPamActuations(): Promise<{ queued: number; closed: number }> {
  return runOutsideDbContext(async () => {
    let closed = 0;
    try {
      closed = await withSystemDbAccessContext(closeLateApplies, 'pamActuationSweep.closeLate');
    } catch (error) {
      // Must not keep the cleanups below from being tried.
      console.error('[PamActuationSweep] Could not close late elevations:', error);
      captureException(error instanceof Error ? error : new Error(String(error)));
    }
    const due = await withSystemDbAccessContext(readDue, 'pamActuationSweep.read');
    let queued = 0;
    for (const { id, generation } of due) {
      try {
        await enqueueOpenPamActuation(id, generation);
        queued += 1;
      } catch (error) {
        // The row stays due: the next pass takes it again.
        console.error(`[PamActuationSweep] Could not queue actuation ${id}:`, error);
        captureException(error instanceof Error ? error : new Error(String(error)));
      }
    }
    if (closed > 0) {
      console.warn(`[PamActuationSweep] Closed ${closed} approved elevation(s) that were not sent within ${PAM_APPLY_START_MINUTES} minutes`);
    }
    if (due.length >= MAX_PER_RUN) {
      console.warn(`[PamActuationSweep] Hit the ${MAX_PER_RUN}-item cap; the rest follow in the next pass`);
    }
    return { queued, closed };
  });
}
