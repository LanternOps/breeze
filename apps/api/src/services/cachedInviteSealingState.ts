/**
 * Whether unsealed staff and portal invites are still honoured on this
 * deployment, decided in the database (`system_one_time_tasks`) so that every
 * API instance gives the same answer.
 *
 * Invites stored by a release before invites were sealed are sealed once by
 * `services/cachedInviteSealing.ts`. Until then the readers honour an unsealed
 * invite. That stops at whichever comes first:
 *   - the step records completion, or
 *   - `UNSEALED_INVITE_WINDOW_SECONDS` have passed since this version first
 *     started (the row's `started_at`, written by the first instance to start,
 *     or by the first reader if that comes first), whether or not the step
 *     ever finished.
 * Both are compared on the database clock, so instances whose clocks differ
 * still agree. The time limit does not depend on the step, the cache or any
 * process staying up: nothing can keep unsealed invites honoured past it.
 *
 * The answer lives in the database, never in the cache the step works on:
 * clearing or rewriting the cache cannot reopen it. "Refused" is kept in
 * process for good (it never goes back); "still honoured" is kept for at most
 * `UNSEALED_INVITE_ANSWER_CACHE_MS`, and never past the time limit, timed on
 * the process's monotonic clock so that a step of the wall clock cannot
 * stretch it. A read error answers "refused", so a database fault refuses an
 * unsealed invite rather than honouring it.
 */
import { eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { systemOneTimeTasks } from '../db/schema';

export const INVITE_SEALING_TASK_KEY = 'seal-cached-invites:v1';
/** Present once a boot has reported the time limit passing without completion. */
export const INVITE_SEALING_LIMIT_REPORTED_KEY = 'seal-cached-invites:v1:limit-reported';

/**
 * How long after this version first started unsealed invites are honoured at
 * most. The step walks a million keys holding 20,000 invites in about 18 s
 * (see the step's header), so a large keyspace finishes in minutes; an hour
 * leaves several times that, plus in-process retries through a cache or
 * database outage of most of the hour. An invite not sealed by then is one the
 * step could not read, and the administrator resends it.
 */
export const UNSEALED_INVITE_WINDOW_SECONDS = 60 * 60;

/** How long a reader keeps a "still honoured" answer before asking the database again. */
export const UNSEALED_INVITE_ANSWER_CACHE_MS = 15_000;

export interface InviteSealingWindow {
  /** The step recorded completion. */
  completed: boolean;
  /** Milliseconds left before the time limit, on the database clock (0 once passed or completed). */
  remainingMs: number;
}

let refusedInProcess = false;
/** On `monotonicMs()`, never the wall clock. */
let honouredUntil = 0;

/** Milliseconds on a clock that only moves forward (unaffected by wall-clock steps). */
export function monotonicMs(): number {
  return performance.now();
}

function inSystemScope<T>(fn: () => Promise<T>): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

function selectWindow() {
  return db
    .select({
      completed: sql<boolean>`${systemOneTimeTasks.completedAt} IS NOT NULL`,
      remainingMs: sql<number>`GREATEST(0, CEIL(EXTRACT(EPOCH FROM (${systemOneTimeTasks.startedAt} + make_interval(secs => ${UNSEALED_INVITE_WINDOW_SECONDS}) - now())) * 1000))::float8`,
    })
    .from(systemOneTimeTasks)
    .where(eq(systemOneTimeTasks.taskKey, INVITE_SEALING_TASK_KEY))
    .limit(1);
}

function note(window: InviteSealingWindow, nowMs: number): boolean {
  if (window.completed || window.remainingMs <= 0) {
    refusedInProcess = true;
    honouredUntil = 0;
    return true;
  }
  honouredUntil = nowMs + Math.min(UNSEALED_INVITE_ANSWER_CACHE_MS, window.remainingMs);
  return false;
}

/**
 * Read the window from the database, recording this version's start first if
 * no instance has yet (the first insert wins). Throws on a database error; the
 * step uses this directly so that an error is retried, never mistaken for an
 * answer.
 */
export async function readInviteSealingWindow(): Promise<InviteSealingWindow> {
  const nowMs = monotonicMs();
  const row = await inSystemScope(async () => {
    const [existing] = await selectWindow();
    if (existing) return existing;
    await db.insert(systemOneTimeTasks).values({ taskKey: INVITE_SEALING_TASK_KEY }).onConflictDoNothing();
    const [created] = await selectWindow();
    return created;
  });
  if (!row) throw new Error('invite sealing record missing after insert');
  const window = { completed: row.completed === true, remainingMs: row.completed ? 0 : Math.max(0, Number(row.remainingMs)) };
  note(window, nowMs);
  return window;
}

/**
 * True once unsealed invites must be refused like an unknown token. Throws on
 * a database error, so a caller can answer a retryable error instead of
 * treating the invite as refused; the error is never cached.
 */
export async function readUnsealedInvitesRefused(): Promise<boolean> {
  if (refusedInProcess) return true;
  const nowMs = monotonicMs();
  if (nowMs < honouredUntil) return false;
  const window = await readInviteSealingWindow();
  return window.completed || window.remainingMs <= 0;
}

/** For the invite readers: true once unsealed invites must be refused like an unknown token. */
export async function unsealedInvitesRefused(): Promise<boolean> {
  try {
    return await readUnsealedInvitesRefused();
  } catch (err) {
    console.error('[invite-sealing] Could not read whether unsealed invites are still honoured; refusing them:', err instanceof Error ? err.message : err);
    return true;
  }
}

/** Record that the step finished. Idempotent across instances (the first completion time is kept). */
export async function markInviteSealingComplete(): Promise<void> {
  await inSystemScope(() =>
    db
      .insert(systemOneTimeTasks)
      .values({ taskKey: INVITE_SEALING_TASK_KEY, completedAt: sql`now()` })
      .onConflictDoUpdate({
        target: systemOneTimeTasks.taskKey,
        set: { completedAt: sql`COALESCE(${systemOneTimeTasks.completedAt}, now())` },
      }),
  );
  refusedInProcess = true;
  honouredUntil = 0;
}

/**
 * True for the first caller on this deployment (any instance, any boot), so
 * the time limit passing without completion is reported once. Throws on a
 * database error.
 */
export async function claimInviteSealingLimitReport(): Promise<boolean> {
  const inserted = await inSystemScope(() =>
    db
      .insert(systemOneTimeTasks)
      .values({ taskKey: INVITE_SEALING_LIMIT_REPORTED_KEY })
      .onConflictDoNothing()
      .returning({ taskKey: systemOneTimeTasks.taskKey }),
  );
  return inserted.length > 0;
}

export const __testOnly = {
  reset(): void {
    refusedInProcess = false;
    honouredUntil = 0;
  },
};
