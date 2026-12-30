/**
 * When the end of an elevation is still tried, and when it waits. One place
 * for the minute pass (jobs/pamActuationSweep.ts), the worker, the delivery
 * checks (pamCleanupHold.ts) and what the API tells staff (routes/pam.ts), so
 * a request never reads "Breeze keeps trying" when nothing is tried.
 *
 * The conditions name fixed aliases. A query that uses them joins
 *   `pam_actuations a`,
 *   `devices d` on id, org and ownership epoch (LEFT JOIN for the API),
 *   `elevation_requests r` on the request, and
 *   `device_commands c` on `a.current_command_id` (LEFT JOIN).
 *
 * All elevations of a device share one Windows account. For a cleanup the
 * agent ends the elevation's own program first, then disables the account, and
 * confirms only when no program runs under it any more. If another elevation's
 * program still does, it answers PAM_ANOTHER_RUNS_FAILURE_CODE. So a repeated
 * cleanup waits for another elevation the device has (one still in the queue
 * is not in the way):
 *  - after a normal expiry that was answered so, until the other one ends;
 *  - otherwise at most PAM_CLEANUP_WAIT_MINUTES: the elevation was revoked, or
 *    nothing says that its program is over. Then the cleanup is delivered. If
 *    the device answers that the other one is in the way, that one is ended as
 *    well (jobs/pamJobs.ts), and its request says so. Without such an answer
 *    no other elevation is ended.
 * It also waits for the few minutes in which another one is being ended.
 * The first attempt of a cleanup does not wait. One that was asked for more
 * than FRESH_CLEANUP_HOURS ago always does, and never ends another: ending an
 * elevation somebody uses now, for one from days ago, helps nobody.
 *
 * The cleanup of an elevation that was never sent only closes its record: the
 * device has nothing to end. So every attempt, the first one too, waits as long
 * as another elevation is live, and it never ends another one.
 */
import { sql, type SQL } from 'drizzle-orm';
import { PAM_SUPERSEDED_FAILURE_CODE } from './deviceInstallBoundary/types';
import {
  PAM_ANOTHER_RUNS_FAILURE_CODE,
  PAM_NOT_DISPATCHED_FAILURE_CODE,
  PAM_UNSUPPORTED_PLATFORM_FAILURE_CODE,
} from './pamOutcomeCodes';

export const PAM_CLEANUP_WAIT_MINUTES = 30;
const FRESH_CLEANUP_HOURS = 24;
/** How long another elevation that just ended is given to be cleaned up on the device. */
const OTHER_ENDS_WITHIN_MINUTES = 5;
/** A refused request (generation 1: nothing was ever granted) is tried for a day. */
const REFUSED_REQUEST_CLEANUP_HOURS = 24;

export type PamCleanupState = 'trying' | 'waiting' | 'stopped';

/** The elevation is of the install the device has now. */
export const PAM_OF_CURRENT_INSTALL: SQL = sql`(d.incarnation_started_at IS NULL OR a.created_at >= d.incarnation_started_at)`;

const HAS_ELEVATION: SQL = sql`(COALESCE(a.failure_code, '') <> ${PAM_UNSUPPORTED_PLATFORM_FAILURE_CODE} AND (d.id IS NULL OR d.os_type = 'windows'))`;

const OPEN_CLEANUP: SQL = sql`(a.desired_state = 'cleanup' AND a.observed_state <> 'cleaned' AND a.observed_state <> 'legacy_untracked')`;

/** The device has not confirmed the end, and an attempt can still change that. */
export const PAM_CLEANUP_STILL_TRIED: SQL = sql`(
  ${OPEN_CLEANUP} AND ${HAS_ELEVATION}
  AND COALESCE(a.failure_code, '') <> ${PAM_SUPERSEDED_FAILURE_CODE}
  AND d.id IS NOT NULL AND d.status <> 'decommissioned'
  AND ${PAM_OF_CURRENT_INSTALL}
  AND (a.generation > 1 OR COALESCE(a.cleanup_requested_at, a.created_at) > now() - ${REFUSED_REQUEST_CLEANUP_HOURS} * interval '1 hour')
)`;

/** How long after its approval an elevation may still be sent for the first time. */
export const PAM_APPLY_START_MINUTES = 10;

/** `clock_timestamp()`, not `now()`: the caller may have waited for the row since its transaction began. */
export const PAM_APPLY_IS_LATE: SQL = sql`(a.desired_state = 'active' AND a.current_command_id IS NULL
  AND a.created_at < clock_timestamp() - ${PAM_APPLY_START_MINUTES} * interval '1 minute')`;

/** The elevation was ended before it was sent (requestPamCleanup records why). */
const NEVER_SENT: SQL = sql`jsonb_exists(a.latest_evidence, 'applyFailureCode')`;

/** `o` is another elevation of the device. */
const IS_ANOTHER: SQL = sql`(o.device_id = a.device_id AND o.device_epoch = a.device_epoch AND o.id <> a.id)`;

/** `o` is another elevation that the device has, so its program can be running. `oc` is its command (LEFT JOIN). */
const OTHER_IS_OPEN: SQL = sql`(
  ${IS_ANOTHER} AND o.desired_state = 'active' AND o.expires_at > now()
  AND (o.observed_state IN ('received', 'verified_active')
    OR (o.observed_state = 'dispatched' AND oc.status IN ('sent', 'completed')))
)`;

/** `o` is another elevation that the device has or will get. */
const OTHER_IS_LIVE: SQL = sql`(
  ${OTHER_IS_OPEN}
  OR (${IS_ANOTHER} AND o.desired_state = 'active' AND o.expires_at > now()
    AND (o.observed_state = 'pending_dispatch' OR (o.observed_state = 'dispatched' AND oc.status = 'pending')))
)`;

const ASKED_AT: SQL = sql`COALESCE(a.cleanup_requested_at, a.created_at)`;

const FRESH: SQL = sql`${ASKED_AT} > now() - ${FRESH_CLEANUP_HOURS} * interval '1 hour'`;

/**
 * No attempt ended yet: there is none, or the first one is on its way. The
 * worker leaves a reason on the row with every repeat it writes, so this needs
 * no look at the device's earlier commands (that table has no index for it).
 */
const FIRST_ATTEMPT: SQL = sql`(
  a.observed_state = 'cleanup_pending'
  OR (a.observed_state IN ('dispatched', 'received') AND a.failure_code IS NULL AND c.status IN ('pending', 'sent'))
)`;

/**
 * The device has said that the program of this elevation is over and another
 * one's runs: in its answer to an attempt from before the wait was over, or in
 * any answer from before the present attempt. The answer to an attempt that
 * went out because the wait was over does not count yet, so that it ends the
 * other one.
 */
const KNOWN_TO_BE_OVER: SQL = sql`(
  (a.failure_code = ${PAM_ANOTHER_RUNS_FAILURE_CODE}
    AND (c.created_at AT TIME ZONE 'UTC') <= ${ASKED_AT} + ${PAM_CLEANUP_WAIT_MINUTES} * interval '1 minute')
  OR EXISTS (
    SELECT 1 FROM pam_actuation_results x
    WHERE x.actuation_id = a.id AND x.generation = a.generation
      AND x.failure_code = ${PAM_ANOTHER_RUNS_FAILURE_CODE} AND x.received_at < (c.created_at AT TIME ZONE 'UTC'))
)`;

/** It waited long enough for the others. */
const WAIT_IS_OVER: SQL = sql`(
  a.generation > 1 AND ${FRESH} AND NOT ${NEVER_SENT}
  AND ${ASKED_AT} < now() - ${PAM_CLEANUP_WAIT_MINUTES} * interval '1 minute'
  AND (r.status <> 'expired' OR ${KNOWN_TO_BE_OVER} IS NOT TRUE)
)`;

/**
 * This cleanup ends the other elevation `o`, too: the device has just said that
 * a program of another elevation is what keeps it from confirming, and it had
 * `o` by then. An attempt that is still on its way, or ran out because the
 * device was away, says nothing about the others.
 */
export const PAM_CLEANUP_ENDS_THE_OTHER: SQL = sql`(
  ${WAIT_IS_OVER} AND a.observed_state = 'failed' AND a.failure_code = ${PAM_ANOTHER_RUNS_FAILURE_CODE}
  AND ${OTHER_IS_OPEN} AND (oc.executed_at AT TIME ZONE 'UTC') < a.updated_at
)`;

/**
 * `o` is ending: its time is over, or its first cleanup is on its way. Its
 * process can still run until the device has done that, so an attempt for
 * another elevation would fail. Bounded, because the device can be away. One
 * that was never sent has no process.
 */
const OTHER_IS_ENDING: SQL = sql`(
  ${IS_ANOTHER}
  AND o.observed_state <> 'failed' AND o.observed_state <> 'legacy_untracked'
  AND (
    (o.desired_state = 'active' AND o.expires_at <= now() AND o.expires_at > now() - ${OTHER_ENDS_WITHIN_MINUTES} * interval '1 minute')
    OR (o.desired_state = 'cleanup' AND o.observed_state <> 'cleaned' AND o.generation > 1 AND o.failure_code IS NULL
      AND NOT jsonb_exists(o.latest_evidence, 'applyFailureCode')
      AND o.cleanup_requested_at > now() - ${OTHER_ENDS_WITHIN_MINUTES} * interval '1 minute')
  )
)`;

/** An attempt now would take the account away from another elevation, or fail because of it, and it should wait. */
export const PAM_CLEANUP_WAITS: SQL = sql`(
  (${FRESH} AND ${FIRST_ATTEMPT} AND NOT ${NEVER_SENT}) IS NOT TRUE
  AND (
    (NOT ${WAIT_IS_OVER} AND EXISTS (
      SELECT 1 FROM pam_actuations o LEFT JOIN device_commands oc ON oc.id = o.current_command_id
      WHERE ${OTHER_IS_OPEN}
    ))
    OR (${NEVER_SENT} AND EXISTS (
      SELECT 1 FROM pam_actuations o LEFT JOIN device_commands oc ON oc.id = o.current_command_id
      WHERE ${OTHER_IS_LIVE}
    ))
    OR EXISTS (SELECT 1 FROM pam_actuations o WHERE ${OTHER_IS_ENDING})
  )
)`;

/** What the device named as in its way was ended since: nothing speaks against the next attempt. */
export const PAM_CLEANUP_WAY_IS_CLEAR: SQL = sql`(
  a.failure_code = ${PAM_ANOTHER_RUNS_FAILURE_CODE}
  AND EXISTS (SELECT 1 FROM pam_actuations o WHERE ${IS_ANOTHER} AND o.cleaned_at > a.updated_at)
)`;

/** {@link PamCleanupState}, or NULL when there is nothing to confirm: no end was asked for, it is confirmed, or nothing was ever granted. */
export const PAM_CLEANUP_STATE: SQL<PamCleanupState | null> = sql<PamCleanupState | null>`(CASE
  WHEN NOT ${OPEN_CLEANUP} OR NOT ${HAS_ELEVATION} OR a.generation = 1
    OR COALESCE(a.failure_code, '') = ${PAM_NOT_DISPATCHED_FAILURE_CODE} THEN NULL
  WHEN NOT ${PAM_CLEANUP_STILL_TRIED} THEN 'stopped'
  WHEN ${PAM_CLEANUP_WAITS} THEN 'waiting'
  ELSE 'trying' END)`;

/**
 * `WITH` clause for a pass over every cleanup that is still tried, as `a`. In
 * steps, each on the few rows of the one before: read through
 * pam_actuations_open_cleanup_idx, then joined to its device, then (by the
 * caller) asked whether it waits. In one query the cost of that last question
 * hides the difference between the device's index and reading every device.
 */
export const WITH_PAM_CLEANUPS_STILL_TRIED: SQL = sql`
  WITH unconfirmed AS MATERIALIZED (
    SELECT * FROM pam_actuations WHERE desired_state = 'cleanup' AND observed_state <> 'cleaned'
  ), a AS MATERIALIZED (
    SELECT a.* FROM unconfirmed a
    JOIN devices d ON d.id = a.device_id AND d.org_id = a.org_id AND d.ownership_epoch = a.device_epoch
    WHERE ${PAM_CLEANUP_STILL_TRIED}
  )`;

export const PAM_CLEANUP_JOINS: SQL = sql`
  JOIN elevation_requests r ON r.id = a.elevation_request_id
  LEFT JOIN device_commands c ON c.id = a.current_command_id`;
