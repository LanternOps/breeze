/**
 * Wisp W02 (#12956, R4, R5, R6) — how a released Wisp restart is verified
 * from service checks.
 *
 * A Wisp watch is an intent watch whose intent has `trigger_kind =
 * 'wisp_assessment'` (it has the sweep shape, `subject_kind 'service_down'`,
 * so the subject kind does not tell them apart). `fixWatch.ts` reads the
 * evidence through this module and decides the watch's transitions from it;
 * this module never writes a watch.
 *
 * ## The rows, and the clock
 *
 * `service_process_check_results."timestamp"` is `timestamp without time
 * zone DEFAULT now()`: the server's ingestion time of the whole batch, as the
 * writing session's wall clock in that session's `TimeZone` (the heartbeat
 * route inserts with no timestamp). The API never sets `TimeZone` per
 * session, so the writer and these reads take the same database default, and
 * every read compares in that frame: a `timestamptz` bound (`now()`, the
 * intent's and the watch's own columns) becomes `CAST(<bound> AS timestamp)`,
 * and a row's time comes back as `CAST(r."timestamp" AS timestamptz)`. Never
 * `AT TIME ZONE 'UTC'`: on a database whose default zone is not UTC that
 * shifts every row by the offset.
 *
 * On a zone with daylight saving the column itself is ambiguous: when clocks
 * go back, the same wall-clock hour is written twice, so a stop in the first
 * 01:xx and a recovery in the second cannot be ordered, and a hold window from
 * 01:45 EDT to 01:45 EST is empty on the column's scale. So every phase reads,
 * in the same statement as its evidence, whether the session zone's UTC
 * offset is the same at `WISP_ZONE_SHIFT_MARGIN_SECONDS` before the claim and
 * at the read (`wispZoneSteadySql`). Every row a phase reads was written in
 * that span or before it, and a change up to the margin before the claim can
 * still move an older row into the window. If the offset differs, the attempt
 * is `unknown` (phase 1 records no recovery; phase 2 grades nothing), never
 * `held` and never `did_not_hold`. No
 * boundary passes through a JavaScript `Date`; the one value handed back to
 * the caller (the recovery time) goes as Postgres text and is cast back in the
 * statement that stores it, so it is exact.
 *
 * Evidence is only `watch_type = 'service'` rows of the intent's scope device,
 * the org pinned on both sides of the device join, non-ephemeral, the name
 * matched by the one service-name rule (`effectIdentity.ts`: case-insensitive
 * on Windows, exact elsewhere and when the device row is missing). The name
 * is the intent's immutable `arguments->>'serviceName'`, never the watch's
 * `subject_key` (varchar(200), display only): a 255-character name is graded
 * like any other.
 *
 * `stopped` is stopped, `running` is running. `error` (the agent could not
 * inspect the service, which may be running) and `not_found` are neither.
 *
 * ## C, the command's completion
 *
 * C is the intent's terminal `status_changed_at`. Nothing durable links a
 * watch or an intent to its `device_commands` row, so the command's own
 * `completed_at` cannot be read. The terminal transition commits only after
 * the release worker has seen the command's result, so C is never earlier
 * than the command's completion, and it is frozen once the status is
 * terminal. Using it is strictly more conservative: rows the agent observed
 * after the command but that were ingested before C count as self-recovery
 * (`unknown`) instead of recovery — more `unknown`, never a false `held`.
 *
 * ## Recovery is the second running row after C
 *
 * The agent runs every check, then sends the run's results and waits for that
 * send to return before the next run starts (agent/internal/monitoring/
 * monitor.go: passes run sequentially in one goroutine, and runChecksUntil
 * calls sendResults synchronously; the send is an HTTP PUT with a 15-second
 * context and retries inside it, agent/internal/heartbeat/heartbeat.go). A
 * pass checks its services one after another before it sends, so its first
 * `running` row ingested after C may have been observed before the command.
 * A retry can re-send a batch the server already committed, so ONE
 * observation can be ingested twice, up to ~15 s apart. Hence:
 *   R1 = the first `running` row ingested after C;
 *   R2 = the first `running` row ingested more than 30 s after R1.
 * Any duplicate of R1's observation is ingested inside the 15 s send window;
 * a row ingested later than that comes from a pass that started after R1's
 * send returned, hence after R1's ingestion > C. R2 is recovery;
 * `recovery_observed_at` = R2's ingestion time and `due_at` =
 * `recovery_observed_at + FIX_HOLD_MINUTES`, both computed in SQL. One limit:
 * a monitoring config change starts a new pass without waiting for the
 * previous pass's send (monitor.go `ApplyConfig` calls `Stop` then `Start`),
 * so two passes can overlap; W03 needs a provable observation order before
 * unattended action relies on `held`.
 *
 * Self-recovery → `unknown`: a `running` row ingested in [claim, C], or a
 * `stopped` row in [claim, C] whose `auto_restart_succeeded` is set (the
 * agent's monitor restarted the service itself while the command was in
 * flight). The same `stopped` row inside the hold window is still a
 * recurrence: the service went down after recovery, whoever restarted it.
 *
 * ## The window is intact
 *
 * Retention deletes check rows by age across the table
 * (`serviceProcessCheckRetention.ts`). So the rows a verdict reads are all
 * still there if and only if a row for the same device and name ingested
 * before the claim (the stopped row that admitted the release) still exists.
 * Every phase reads that proof in the same statement as its evidence; without
 * it the verdict is `unknown`, never `held` (and never `did_not_hold`). A
 * stamped verdict is write-once (database trigger), so a later purge cannot
 * reverse it.
 *
 * ## Phase 2 is bounded
 *
 * `did_not_hold`: a `stopped` row ingested in `(recovery_observed_at, due_at]`.
 * `held`: none, and the newest `running`/`stopped` row at or before `due_at`
 * is `running` and ingested at or after `due_at - SWEEP_PROBE_FRESHNESS_MS`.
 * Otherwise `unknown`. Rows after `due_at` are never read, so a job that runs
 * late reads the same window and gives the same answer while the proof
 * stands (and while the zone's offset has not changed since; see the clock).
 *
 * Phase 2 decides only once `now() >= due_at + WISP_VERDICT_SETTLE_SECONDS`;
 * before that it evaluates nothing (`not_due`). A row's `"timestamp"` is its
 * inserting transaction's START (`DEFAULT now()`), so a heartbeat stamped at
 * or before `due_at` can still be uncommitted at `due_at`; read then, a
 * `stopped` row on the boundary would be missed and the attempt graded
 * `held` instead of `did_not_hold`. The margin covers that commit in normal
 * operation, but nothing bounds it: the heartbeat's insert transaction
 * (`routes/agents/heartbeat.ts` monitoring-results) has no statement, lock or
 * idle-in-transaction timeout in a production deployment, and the server sets
 * no request timeout. A batch whose transaction stays open past the margin
 * can still be missed; the verdict is write-once.
 *
 * ## Index use
 *
 * Every row read is a bounded `"timestamp"` range of ONE stored name of the
 * device, so `(device_id, name, "timestamp")` serves it: the names come from
 * `wispMatchedNamesCte` (a loose index scan on the case-insensitive rule,
 * never `lower(r.name)` on the rows), and every bound is written on the raw
 * column, `r."timestamp" <op> CAST(<t> AS timestamp)` (the column's own
 * frame, see the clock). The converted bound is computed once, as a
 * column of a MATERIALIZED CTE (an inlined CTE would put the expression
 * back into the row qual), and the row qual compares the raw column with
 * that column: under forced row-level security the index can apply only
 * a leakproof qual ahead of the policy, and the cast / interval arithmetic
 * are not leakproof — written inline they would be applied as a filter after
 * reading every row of the name. Each question is the FIRST
 * row of a range per name (`firstRowPerName`, LATERAL … LIMIT 1): the
 * retention proof, any row before the claim; self-recovery, a running row in
 * [claim, C]; R1 and R2, the oldest running rows in (C, phase-1 deadline]
 * (an R1 after the deadline leaves no R2 inside it either; the deadline is
 * capped at the read's clock plus `WISP_SERVICE_CHECK_FUTURE_SKEW_SECONDS`, so
 * a row stamped in the future is never recovery); the hold window, a
 * stopped row in (recovery, due_at]; the endpoint, the newest running/stopped
 * row in [due_at - SWEEP_PROBE_FRESHNESS_MS, due_at] (an older endpoint is
 * not fresh, so it could only answer "not held").
 *
 * DB context: every function runs in the caller's SYSTEM context (the fix-watch
 * phase transaction) and opens none of its own.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { WispVerificationVerdict } from '@breeze/shared';
import { db } from '../../db';
import { canonicalPolicyKey } from '../actionIntents/canonicalPolicyKey';
import { SWEEP_PROBE_FRESHNESS_MS } from '../aiAgents/sweepSubjectProbe';
import {
  wispOperationLockKey,
  wispServiceNameRule,
  type WispNameRule,
} from './effectIdentity';
import {
  WISP_SERVICE_CHECK_FUTURE_SKEW_SECONDS,
  WISP_ZONE_SHIFT_MARGIN_SECONDS,
  wispMatchedNamesCte,
  wispZoneSteadySql,
} from './serviceChecks';

/** Rows of one batch, re-sent by the agent's retry, are ingested within this of each other (see header). */
export const WISP_SAME_PASS_WINDOW_SECONDS = 30;

/**
 * Phase 2 decides only this long after `due_at` (see header). A heartbeat's
 * check-row insert is one device lookup and one insert; two minutes covers its
 * commit in normal operation. It is a margin, not a bound: nothing caps how
 * long that transaction stays open (see header).
 */
export const WISP_VERDICT_SETTLE_SECONDS = 120;

/** What a Wisp watch grades, read from its intent. */
export interface WispWatchTarget {
  watchId: string;
  orgId: string;
  intentId: string;
  /** The intent's scope device; null → nothing to grade. */
  deviceId: string | null;
  /** The intent's `arguments->>'serviceName'` when it is a JSON string; null → nothing to grade. */
  serviceName: string | null;
  rule: WispNameRule;
  /** The per-operation lock's op key (stored key, else the legacy key from the stored arguments). */
  opKey: string;
}

export interface WispPhase1Evidence {
  windowIntact: boolean;
  /** The session zone's UTC offset is the same from the margin before the claim to the read (see header). */
  zoneSteady: boolean;
  selfRecovered: boolean;
  /** R2's ingestion time as Postgres `timestamptz` text, or null. */
  recoveryAt: string | null;
  deadlinePassed: boolean;
}

export interface WispPhase2Evidence {
  dueReached: boolean;
  windowIntact: boolean;
  /** The session zone's UTC offset is the same from the margin before the claim to the read (see header). */
  zoneSteady: boolean;
  stoppedInWindow: boolean;
  freshRunningEndpoint: boolean;
}

export type WispPhase1Decision =
  | { kind: 'recovered'; recoveryAt: string }
  | { kind: 'wait' }
  | { kind: 'timed_out' }
  | { kind: 'unknown'; reason: 'ungradeable' | 'window_touched' | 'zone_offset_changed' | 'self_recovered' };

export type WispPhase2Decision =
  | { kind: 'not_due' }
  | { kind: 'held' }
  | { kind: 'did_not_hold' }
  | { kind: 'unknown'; reason: 'ungradeable' | 'window_touched' | 'zone_offset_changed' | 'no_fresh_running' };

type Row = Record<string, unknown>;

async function rowsOf<T extends Row>(statement: SQL): Promise<T[]> {
  return Array.from((await db.execute(statement)) as unknown as Iterable<T>);
}

/**
 * The target of a watch whose intent is a Wisp row, or null when it is not one.
 * The device's OS picks the name rule; a missing device row takes the exact rule.
 */
export async function loadWispWatchTarget(watch: {
  id: string;
  orgId: string;
  intentId: string | null;
}): Promise<WispWatchTarget | null> {
  if (!watch.intentId) return null;
  const [row] = await rowsOf<{
    device_id: string | null;
    service_name: string | null;
    wisp_op_key: string | null;
    action_name: string;
    args: unknown;
    os_type: 'windows' | 'macos' | 'linux' | null;
  }>(sql`
    SELECT i.scope_device_id AS device_id,
           CASE WHEN jsonb_typeof(i.arguments -> 'serviceName') = 'string'
                THEN i.arguments ->> 'serviceName' END AS service_name,
           i.wisp_op_key,
           i.action_name,
           CASE WHEN i.wisp_op_key IS NULL THEN i.arguments END AS args,
           d.os_type
      FROM action_intents i
      LEFT JOIN devices d ON d.id = i.scope_device_id AND d.org_id = i.org_id
     WHERE i.id = ${watch.intentId}
       AND i.org_id = ${watch.orgId}
       AND i.trigger_kind = 'wisp_assessment'
  `);
  if (!row) return null;
  const args = row.args !== null && typeof row.args === 'object' && !Array.isArray(row.args)
    ? (row.args as Record<string, unknown>)
    : {};
  return {
    watchId: watch.id,
    orgId: watch.orgId,
    intentId: watch.intentId,
    deviceId: row.device_id,
    serviceName: row.service_name,
    rule: wispServiceNameRule(row.os_type ?? null),
    opKey: row.wisp_op_key ?? canonicalPolicyKey(row.action_name, args),
  };
}

/**
 * `r."timestamp" <op> <bound>`: a bound on the raw column. `bound` is a
 * `timestamp without time zone` COLUMN of a CTE, computed there as
 * `CAST(<timestamptz> AS timestamp)` (see header), so this qual is one
 * leakproof comparison with a parameter and the index can apply it.
 */
function ingested(op: '<' | '<=' | '>' | '>=', bound: SQL): SQL {
  return sql`r."timestamp" ${sql.raw(op)} ${bound}`;
}

/**
 * Per matched stored name (`wisp_names`, see `wispMatchedNamesCte`), the
 * first evidence row inside `bound` in `order`: this device's service rows,
 * the org pinned on both sides. A LATERAL with `LIMIT 1`, so each name is one
 * ordered probe of `(device_id, name, "timestamp")` — the planner can neither
 * flatten it into a hash join over the device's rows nor read past the first
 * match. Every question phase 1 and 2 ask is a first row: an existence, a
 * minimum, or the newest endpoint (across names, the same order picks the
 * same row). The statement opens with `WITH RECURSIVE <wisp_names>`.
 */
function firstRowPerName(
  target: WispWatchTarget & { deviceId: string; serviceName: string },
  bound: SQL,
  order: 'oldest' | 'newest_stopped_first',
): SQL {
  const orderBy = order === 'oldest'
    ? sql`r."timestamp" ASC`
    : sql`r."timestamp" DESC, (r.status = 'stopped') DESC`;
  return sql`
    SELECT x.status, x.at
      FROM wisp_names n
     CROSS JOIN LATERAL (
       SELECT r.status::text AS status, CAST(r."timestamp" AS timestamptz) AS at
         FROM service_process_check_results r
         JOIN devices d ON d.id = r.device_id
        WHERE r.device_id = ${target.deviceId} AND r.name = n.name
          AND r.org_id = ${target.orgId}
          AND d.org_id = ${target.orgId}
          AND d.is_ephemeral = false
          AND r.watch_type = 'service'
          AND ${bound}
        ORDER BY ${orderBy}
        LIMIT 1
     ) x`;
}

/**
 * A column of CTE `a` (which joins the intent as `i`): no UTC offset change
 * from {@link WISP_ZONE_SHIFT_MARGIN_SECONDS} before the claim to the read's
 * clock — every row a phase can read was written in that span (see header).
 */
function zoneSteadySinceClaim(): SQL {
  return wispZoneSteadySql(
    sql`(i.execution_started_at - make_interval(secs => ${WISP_ZONE_SHIFT_MARGIN_SECONDS}::double precision))`,
    sql`statement_timestamp()`,
  );
}

function namesCte(target: WispWatchTarget & { deviceId: string; serviceName: string }): SQL {
  return wispMatchedNamesCte(target.deviceId, target.serviceName, target.rule);
}

function gradeable(target: WispWatchTarget): target is WispWatchTarget & { deviceId: string; serviceName: string } {
  return target.deviceId !== null && target.serviceName !== null;
}

/**
 * Phase 1's evidence, one statement: the retention proof, self-recovery, R2
 * (within the phase-1 deadline, `watch.created_at + recoveryTimeoutHours`) and
 * whether that deadline has passed. Null when the attempt cannot be graded (no
 * device or name, not completed, or no claim time).
 */
export async function readWispPhase1Evidence(
  target: WispWatchTarget,
  recoveryTimeoutHours: number,
): Promise<WispPhase1Evidence | null> {
  if (!gradeable(target)) return null;
  const [row] = await rowsOf<{
    window_intact: boolean;
    zone_steady: boolean;
    self_recovered: boolean;
    recovery_at: string | null;
    deadline_passed: boolean;
  }>(sql`
    WITH RECURSIVE ${namesCte(target)},
    a AS MATERIALIZED (
      SELECT w.created_at + make_interval(hours => ${recoveryTimeoutHours}::int) AS deadline,
             ${zoneSteadySinceClaim()} AS zone_steady,
             -- The instants on the raw column's scale (see header). A row
             -- stamped after the read's clock (plus the skew) is never read.
             CAST(i.execution_started_at AS timestamp) AS claim_ts,
             CAST(i.status_changed_at AS timestamp) AS done_ts,
             CAST(least(w.created_at + make_interval(hours => ${recoveryTimeoutHours}::int),
                        statement_timestamp() + make_interval(secs => ${WISP_SERVICE_CHECK_FUTURE_SKEW_SECONDS}::double precision))
                  AS timestamp) AS deadline_ts
        FROM ai_agent_fix_watches w
        JOIN action_intents i ON i.id = w.intent_id AND i.org_id = w.org_id
       WHERE w.id = ${target.watchId}
         AND w.org_id = ${target.orgId}
         AND i.status = 'completed'
         AND i.execution_started_at IS NOT NULL
    ),
    -- R1 (the first running row after C) + the same-pass window, on the raw column's scale.
    r1 AS MATERIALIZED (
      SELECT (SELECT CAST(min(e.at) + make_interval(secs => ${WISP_SAME_PASS_WINDOW_SECONDS}::double precision) AS timestamp)
                FROM (${firstRowPerName(target, sql`r.status = 'running'
                 AND ${ingested('>', sql`a.done_ts`)} AND ${ingested('<=', sql`a.deadline_ts`)}`, 'oldest')}) e
             ) AS after_ts
        FROM a
    )
    SELECT
      EXISTS (${firstRowPerName(target, ingested('<', sql`a.claim_ts`), 'oldest')}) AS window_intact,
      -- Running, or stopped and restarted by the agent's own monitor.
      EXISTS (${firstRowPerName(target, sql`(r.status = 'running' OR (r.status = 'stopped' AND r.auto_restart_succeeded IS TRUE))
                 AND ${ingested('>=', sql`a.claim_ts`)} AND ${ingested('<=', sql`a.done_ts`)}`, 'oldest')}) AS self_recovered,
      (SELECT min(e.at)
         FROM (${firstRowPerName(target, sql`r.status = 'running'
                 AND ${ingested('>', sql`r1.after_ts`)} AND ${ingested('<=', sql`a.deadline_ts`)}`, 'oldest')}) e)::text AS recovery_at,
      now() >= a.deadline AS deadline_passed,
      a.zone_steady
    FROM a CROSS JOIN r1
  `);
  if (!row) return null;
  return {
    windowIntact: row.window_intact === true,
    zoneSteady: row.zone_steady === true,
    selfRecovered: row.self_recovered === true,
    recoveryAt: row.recovery_at ?? null,
    deadlinePassed: row.deadline_passed === true,
  };
}

/**
 * Phase 2's evidence, one statement, reading no row ingested after `due_at`:
 * whether `due_at + WISP_VERDICT_SETTLE_SECONDS` has been reached, the retention proof, a stopped row in
 * `(recovery_observed_at, due_at]`, and whether the newest running/stopped row
 * at or before `due_at` is running and fresh. Null when it cannot be graded.
 */
export async function readWispPhase2Evidence(target: WispWatchTarget): Promise<WispPhase2Evidence | null> {
  if (!gradeable(target)) return null;
  const [row] = await rowsOf<{
    due_reached: boolean;
    window_intact: boolean;
    zone_steady: boolean;
    stopped_in_window: boolean;
    fresh_running_endpoint: boolean | null;
  }>(sql`
    WITH RECURSIVE ${namesCte(target)},
    a AS MATERIALIZED (
      SELECT w.due_at AS due,
             ${zoneSteadySinceClaim()} AS zone_steady,
             -- The instants on the raw column's scale (see header).
             CAST(i.execution_started_at AS timestamp) AS claim_ts,
             CAST(w.recovery_observed_at AS timestamp) AS rec_ts,
             CAST(w.due_at AS timestamp) AS due_ts,
             CAST(w.due_at - make_interval(secs => ${SWEEP_PROBE_FRESHNESS_MS / 1000}::double precision) AS timestamp) AS fresh_from_ts
        FROM ai_agent_fix_watches w
        JOIN action_intents i ON i.id = w.intent_id AND i.org_id = w.org_id
       WHERE w.id = ${target.watchId}
         AND w.org_id = ${target.orgId}
         AND w.recovery_observed_at IS NOT NULL
         AND w.due_at IS NOT NULL
         AND i.execution_started_at IS NOT NULL
    )
    SELECT
      now() >= a.due + make_interval(secs => ${WISP_VERDICT_SETTLE_SECONDS}::double precision) AS due_reached,
      EXISTS (${firstRowPerName(target, ingested('<', sql`a.claim_ts`), 'oldest')}) AS window_intact,
      EXISTS (${firstRowPerName(target, sql`r.status = 'stopped'
                 AND ${ingested('>', sql`a.rec_ts`)} AND ${ingested('<=', sql`a.due_ts`)}`, 'oldest')}) AS stopped_in_window,
      -- The newest running/stopped row at or before due_at, if it is fresh at
      -- due_at; on a same-time tie 'stopped' wins (held needs running).
      (SELECT e.status = 'running'
         FROM (${firstRowPerName(target, sql`r.status IN ('running', 'stopped')
                 AND ${ingested('>=', sql`a.fresh_from_ts`)} AND ${ingested('<=', sql`a.due_ts`)}`, 'newest_stopped_first')}) e
        ORDER BY e.at DESC, (e.status = 'stopped') DESC
        LIMIT 1) AS fresh_running_endpoint,
      a.zone_steady
    FROM a
  `);
  if (!row) return null;
  return {
    dueReached: row.due_reached === true,
    windowIntact: row.window_intact === true,
    zoneSteady: row.zone_steady === true,
    stoppedInWindow: row.stopped_in_window === true,
    freshRunningEndpoint: row.fresh_running_endpoint === true,
  };
}

/**
 * W03a (#12956, plan D4 Step 3 and D5): the hold window of a graded watch,
 * re-read now. One statement, the same rows, names, frame and bounds as
 * phase 2.
 *  - `intact`: a row for the device and name ingested before the claim still
 *    exists (the retention proof), so every row of the window is still there;
 *  - `clean`: no row in `(recovery_observed_at, due_at]` is `stopped` or carries
 *    the agent monitor's auto-restart flags (attempted or succeeded). A row
 *    whose heartbeat transaction committed after the verdict is read here;
 *  - `zoneSteady`: no UTC offset change from the margin before the claim to
 *    `due_at` (the span every row of the window was stamped in);
 *  - `deviceInOrg`: the device is still in the watch's org. The window's rows
 *    are read only for a device in that org, so for a device that has left it
 *    `clean` describes no rows at all.
 * Null when the watch cannot be graded (no device or name, or no recovery or
 * deadline).
 *
 * How the readers use it: credit (`wispCredit.ts`, `holdWindowKeepsCredit`)
 * needs `clean && zoneSteady && deviceInOrg` now, whatever `intact` says (a
 * window retention has purged rests on the check the proof read made before
 * it recorded the command); the proof read (`serviceProof.ts`) records its
 * command only when all four hold.
 */
export interface WispHoldWindow {
  intact: boolean;
  clean: boolean;
  zoneSteady: boolean;
  deviceInOrg: boolean;
}

export async function readWispHoldWindow(target: WispWatchTarget): Promise<WispHoldWindow | null> {
  if (!gradeable(target)) return null;
  const [row] = await rowsOf<{ window_intact: boolean; dirty: boolean; zone_steady: boolean; device_in_org: boolean }>(sql`
    WITH RECURSIVE ${namesCte(target)},
    a AS MATERIALIZED (
      -- Steady from the margin before the claim to due_at, not to the read:
      -- every row of the window was stamped in that span (a row committed
      -- late keeps its transaction's start time), so an offset change after
      -- due_at moves none of them, and credit must not vanish at the next
      -- daylight-saving change.
      SELECT ${wispZoneSteadySql(
        sql`(i.execution_started_at - make_interval(secs => ${WISP_ZONE_SHIFT_MARGIN_SECONDS}::double precision))`,
        sql`w.due_at`,
      )} AS zone_steady,
             CAST(i.execution_started_at AS timestamp) AS claim_ts,
             CAST(w.recovery_observed_at AS timestamp) AS rec_ts,
             CAST(w.due_at AS timestamp) AS due_ts
        FROM ai_agent_fix_watches w
        JOIN action_intents i ON i.id = w.intent_id AND i.org_id = w.org_id
       WHERE w.id = ${target.watchId}
         AND w.org_id = ${target.orgId}
         AND w.recovery_observed_at IS NOT NULL
         AND w.due_at IS NOT NULL
         AND i.execution_started_at IS NOT NULL
    )
    SELECT
      EXISTS (${firstRowPerName(target, ingested('<', sql`a.claim_ts`), 'oldest')}) AS window_intact,
      EXISTS (${firstRowPerName(target, sql`(r.status = 'stopped' OR r.auto_restart_attempted IS TRUE OR r.auto_restart_succeeded IS TRUE)
                 AND ${ingested('>', sql`a.rec_ts`)} AND ${ingested('<=', sql`a.due_ts`)}`, 'oldest')}) AS dirty,
      a.zone_steady,
      EXISTS (SELECT 1 FROM devices d WHERE d.id = ${target.deviceId} AND d.org_id = ${target.orgId}) AS device_in_org
    FROM a
  `);
  if (!row) return null;
  return {
    intact: row.window_intact === true,
    clean: row.dirty !== true,
    zoneSteady: row.zone_steady === true,
    deviceInOrg: row.device_in_org === true,
  };
}

/**
 * Phase 1, decided. Self-recovery, a touched window and an offset change
 * outrank a recovery row. An offset change ends the watch at once: the span
 * from the claim to any later read still crosses it, so waiting could only
 * end in a timeout.
 */
export function decideWispPhase1(evidence: WispPhase1Evidence | null): WispPhase1Decision {
  if (!evidence) return { kind: 'unknown', reason: 'ungradeable' };
  if (!evidence.windowIntact) return { kind: 'unknown', reason: 'window_touched' };
  if (!evidence.zoneSteady) return { kind: 'unknown', reason: 'zone_offset_changed' };
  if (evidence.selfRecovered) return { kind: 'unknown', reason: 'self_recovered' };
  if (evidence.recoveryAt !== null) return { kind: 'recovered', recoveryAt: evidence.recoveryAt };
  if (evidence.deadlinePassed) return { kind: 'timed_out' };
  return { kind: 'wait' };
}

/**
 * Phase 2, decided. Nothing is decided before `due_at` + the settle margin; a
 * touched window or an offset change is `unknown` whatever the rows say.
 */
export function decideWispPhase2(evidence: WispPhase2Evidence | null): WispPhase2Decision {
  if (!evidence) return { kind: 'unknown', reason: 'ungradeable' };
  if (!evidence.dueReached) return { kind: 'not_due' };
  if (!evidence.windowIntact) return { kind: 'unknown', reason: 'window_touched' };
  if (!evidence.zoneSteady) return { kind: 'unknown', reason: 'zone_offset_changed' };
  if (evidence.stoppedInWindow) return { kind: 'did_not_hold' };
  if (evidence.freshRunningEndpoint) return { kind: 'held' };
  return { kind: 'unknown', reason: 'no_fresh_running' };
}

/** The verdict a terminal watch state stamps (the database trigger checks the same pairs). */
export function wispVerdictForWatchState(
  state: 'held_qualified' | 'recurred' | 'inconclusive',
): WispVerificationVerdict {
  switch (state) {
    case 'held_qualified':
      return 'held';
    case 'recurred':
      return 'did_not_hold';
    case 'inconclusive':
      return 'unknown';
  }
}

/**
 * The per-operation lock (`wisp-operation:<org>:<op key>`), taken first in the
 * watch's terminal transaction, so a verdict serializes with suspension, the
 * acknowledgement and W03's decisions.
 */
export async function lockWispOperation(target: WispWatchTarget): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${wispOperationLockKey(target.orgId, target.opKey)}, 0))`);
}

/**
 * Stamps the verdict on the intent, in the watch's terminal transaction, AFTER
 * the watch's CAS: the database trigger accepts it only when the watch row
 * already holds the matching state, and stamps `wisp_verified_at` itself.
 * Throws when no row was stamped, which rolls the watch CAS back with it.
 */
export async function stampWispVerdict(target: WispWatchTarget, verdict: WispVerificationVerdict): Promise<void> {
  const rows = await rowsOf<{ id: string }>(sql`
    UPDATE action_intents
       SET wisp_verification = ${verdict}
     WHERE id = ${target.intentId}
       AND org_id = ${target.orgId}
       AND wisp_verification IS NULL
     RETURNING id
  `);
  if (rows.length !== 1) {
    throw new Error(`wisp verdict for intent ${target.intentId} (watch ${target.watchId}) was not stamped`);
  }
}
