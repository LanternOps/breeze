/**
 * The times that keep an alert's notices from being forgotten.
 *
 * `alerts.notices_due_at` says when the regular pass (recovery.ts) must check that
 * the notices of an alert went out. Whoever creates an alert that is announced
 * sets it in the same INSERT, so an alert whose job is lost is found in Postgres.
 * A row without it is not followed up: every alert from before the column existed,
 * and an alert that is deliberately silent.
 *
 * LEAF: drizzle only, so every alert creator can import it.
 */
import { sql, type AnyColumn, type SQL } from 'drizzle-orm';

/** The normal way takes seconds. After this the pass looks. */
export const NOTICE_GRACE_SECONDS = 2 * 60;
/** Time for one try of a send, and for an escalation step to fire. */
export const SEND_GRACE_SECONDS = 5 * 60;
/**
 * No notice goes out later than this after it was due. An outage of Redis or the
 * worker is over within minutes as a rule, and the pass then catches up within two
 * or three. After an hour the news is old: people see the open alert in the
 * console, and a burst of late pages at the end of a long outage hides what is
 * happening now.
 */
export const NOTICE_MAX_AGE_MS = 60 * 60 * 1000;

/** Is this row (an alert or a send) older than `ms`? */
export const isOlderThan = (createdAt: Date, ms: number): boolean => Date.now() - new Date(createdAt).getTime() > ms;

/** Was this step of an escalation due so long ago that it is left out? */
export const isTooLateFor = (dueAt: string | undefined): boolean => dueAt !== undefined && isOlderThan(new Date(dueAt), NOTICE_MAX_AGE_MS);

/** Why a send that is still open does not go out any more; read by staff on the alert. */
export const NOT_SENT_IN_TIME = 'Not sent within an hour';
/** The pass has closed this send: its text begins with one of these reasons. A job that comes after it must not open it again. */
export const isClosedByPass = (row: { status: string; dueAt: Date | null; errorMessage: string | null }): boolean =>
  row.status === 'failed' && row.dueAt === null && (row.errorMessage ?? '').startsWith('Not sent');
/** The same for the WHERE of a claim: the pass can close the row after the job has read it. */
export const notClosedByPass = (row: { status: AnyColumn; dueAt: AnyColumn; errorMessage: AnyColumn }): SQL =>
  sql`NOT (${row.status} = 'failed' AND ${row.dueAt} IS NULL AND coalesce(${row.errorMessage}, '') LIKE 'Not sent%')`;
export function notSentBecause(alertStatus: string): string {
  switch (alertStatus) {
    case 'acknowledged': return 'Not sent: the alert was already acknowledged';
    case 'suppressed': return 'Not sent: the alert was snoozed';
    case 'resolved': return 'Not sent: the alert was already resolved';
    case 'dismissed': return 'Not sent: the alert was already dismissed';
    default: return 'Not sent: the alert was already closed';
  }
}

/** Is the alert snoozed for a time? Its notices wait then; without an end, they are closed. */
export const isSnoozedForATime = (alert: { status: string; suppressedUntil: Date | null }): boolean =>
  alert.status === 'suppressed' && alert.suppressedUntil !== null;

export const inSeconds = (seconds: number): SQL<Date> => sql<Date>`now() + ${seconds}::int * interval '1 second'`;

/**
 * `noticesDueAt` for an UPDATE that ends a snooze: the pass looks at the alert at
 * once, because steps of its escalation can have become due, or their jobs were
 * removed, meanwhile. An alert that was never followed up is not now either.
 */
export const noticesDueAfterSnooze = (alert: { notifiedAt: AnyColumn; noticesDueAt: AnyColumn }): SQL<Date | null> =>
  sql<Date | null>`CASE WHEN ${alert.notifiedAt} IS NOT NULL OR ${alert.noticesDueAt} IS NOT NULL THEN now() END`;

/**
 * The sends that the pass has put off until the end of the snooze (recovery.ts). When a
 * person ends it early they are due at once. A send that is due sooner than a try takes
 * may be under way, and keeps its time.
 */
export const putOffBySnooze = (dueAt: AnyColumn): SQL => sql`${dueAt} > ${inSeconds(SEND_GRACE_SECONDS)}`;

/** `noticesDueAt` for the INSERT of an alert that is announced. */
export const noticesDueAfterInsert = (): SQL<Date> => inSeconds(NOTICE_GRACE_SECONDS);
