/**
 * Wisp autonomy ladder W03a (#12956; plan D5, D6, D9 / A9–A12; wave map C7
 * "Proof (W03a)", C10 "From W03a") — what Wisp's own graduation lane counts.
 *
 * Nothing here writes. These reads decide which of Wisp's restarts count as
 * proven, and from when; `graduationService.ts` turns them into the lane's
 * numbers (`loadWispAssessmentGraduations`, `evaluateWispPromotion`). Every
 * Wisp-lane count goes through {@link readWispLane}: there is no second
 * definition of credit.
 *
 * ## Credit
 *
 * A `verified` evidence row of the lane counts when ALL of:
 *  - it is a fix watch's verdict row (`source_kind = 'watch'`, `source_id` =
 *    `<watchId>:<opKey>`) whose watch still exists in the same org, and the
 *    watch's intent is a Wisp attempt (`trigger_kind = 'wisp_assessment'`)
 *    graded `held` by wave 2. Wisp intents never get an intent-anchored
 *    `verified` row (wave 1 closed that fallback for them), so the watch is the
 *    only way a Wisp success reaches the ledger. The joins are on primary keys,
 *    so each evidence row is counted at most once;
 *  - the watch has a recorded proof (`wisp_proof_command_id IS NOT NULL`): the
 *    one `get_service` read after the verdict answered `Running` for that
 *    command, device and service (written by `serviceProof.ts`, guarded by the
 *    database);
 *  - its verdict is newer than the window's lower bound AND newer than the
 *    newest merge of another organization into this one
 *    (`org_merge_events.survivor_org_id`, which outlives the merged-away org's
 *    erasure): after a merge, a promotion is earned again only on restarts
 *    proven after it (plan D9). The merge bounds credit only; failures before
 *    it still count against the lane as before;
 *  - its hold window, re-read NOW, keeps the credit: the device is still in
 *    the watch's org, and the window holds no `stopped` row and no
 *    auto-restart flag in `(recovery_observed_at, due_at]`, with no UTC offset
 *    change across it ({@link holdWindowKeepsCredit} over `readWispHoldWindow`,
 *    computed here in set form, see "One statement"). A heartbeat whose
 *    transaction committed after the verdict is seen here and removes the
 *    credit; the verdict itself is write-once and does not change.
 *
 * When retention has removed the row before the claim (`intact = false`), the
 * rows that are left can no longer show the whole window, so the credit rests
 * on the same check the proof read made before it recorded the command (it
 * records nothing otherwise). A stopped or auto-restart row that is still
 * there removes the credit even then: rows only ever disappear, so one that is
 * present is real. An ungradeable watch (no device, no name, no recovery or
 * deadline) earns nothing.
 *
 * ## The window and its cutoff
 *
 * The lane's window starts at `GREATEST(now() - 30 days, <newest adverse time
 * of (org, op)>, <newest late-failure revocation of (org, op)>)`. An adverse attempt is wave 2's (`operationSuspension.ts`):
 * a dispatched failure, a legacy failure (no disposition, `executed_at` set,
 * not `execution_lost`), or a `did_not_hold` verdict, ACKNOWLEDGED OR NOT:
 * acknowledging a failure lifts the suspension, it does not bring back the
 * credit earned before it. Its time is `wisp_verified_at` for `did_not_hold`,
 * else `status_changed_at`, both the database's `clock_timestamp()` taken
 * under the per-operation lock. A legacy row (no `wisp_op_key`) is keyed in
 * SQL from its stored `action_name` and `arguments` exactly as
 * `canonicalPolicyKey` keys it (see {@link wispIntentOpKeySql}).
 *
 * From W03b the window also starts after the newest `late_failure`
 * revocation of a Wisp promotion of `(org, op)`
 * ({@link newestWispLateFailureRevokedAtSql}): a restart Wisp could not
 * confirm that later turned out to have failed ends the promotion, and the
 * credit earned before that never counts toward a new one. The window also
 * starts after the newest time such a failure was accepted
 * ({@link newestWispLateFailureAcceptedAtSql}), which also covers a failure
 * that arrived while no promotion existed. Nothing else about the window
 * changes.
 *
 * ## Database time on both sides
 *
 * Every comparison against the window's bounds uses the database's times. An
 * evidence row's `occurred_at` is the API process's clock, so a row that
 * belongs to a Wisp attempt is placed at that attempt's own database time
 * ({@link wispEvidencePlacedAtSql}): an intent's `executed` / `failed` row at
 * the intent's `status_changed_at` (its terminal transition, the same value
 * the cutoff reads for a failure), a Wisp watch's verdict row at the verdict's
 * `wisp_verified_at`. So the attempt that set the cutoff is never inside the
 * window it starts, and a success verified after the cutoff is never dropped
 * because the worker's clock is off (within {@link WISP_LEDGER_CLOCK_MARGIN_HOURS}
 * behind: each read first bounds `occurred_at` by the lower bound less that
 * margin, which the window index serves). A row of another lane carries no
 * Wisp time and is placed at its `occurred_at`, as wave 2 placed every row.
 * A credited row is placed by its verdict alone. The 14-day minimum age is
 * elapsed time (`AI_AGENT_GRADUATION_MIN_AGE_DAYS × 24` hours), never
 * calendar days in the session's zone.
 *
 * ## One statement
 *
 * {@link readWispLane} reads the cutoff, the lane's plain counts, the credit
 * candidates and every candidate's hold window in ONE statement, so one
 * evaluation sees one snapshot: a failure and a new proven success committed
 * while it runs are either both seen or both not. The window check is
 * `readWispHoldWindow`'s, per candidate, with the same name rule, frame and
 * index use: the device's rule from its `os_type` (read in the statement),
 * the canonical names under each rule computed by the one TS definition
 * (`wispCanonicalServiceName`) and passed in, the same `(device_id, name,
 * "timestamp")` probes. The only read before the statement is the list of
 * service names of the org's proven Wisp restarts (an intent's `arguments` are
 * immutable); a candidate whose name was not in that list (proven between the
 * two reads) earns nothing in this evaluation, and the next one counts it. The
 * integration suite pins that the statement and `readWispHoldWindow` agree.
 *
 * DB context: every function runs in the caller's SYSTEM context (the
 * graduation module's `inSystemDbContext`) and opens none of its own.
 */
import { sql, type SQL } from 'drizzle-orm';
import { AI_AGENT_GRADUATION_MIN_AGE_DAYS, AI_AGENT_GRADUATION_WINDOW_DAYS } from '@breeze/shared';
import { db, getCurrentDbAccessContext } from '../../db';
import { aiAgentOpEvidence } from '../../db/schema/aiAgentOpEvidence';
import { TOOL_ACTION_INPUT_KEYS } from '../aiToolActionKey';
import { wispCanonicalServiceName } from './effectIdentity';
import {
  WISP_ADVERSE_AT_SQL,
  WISP_ADVERSE_SQL,
  WISP_TERMINAL_AT_SQL,
  WISP_UNCONFIRMED_SQL,
} from './operationSuspension';
import { WISP_ZONE_SHIFT_MARGIN_SECONDS, wispZoneSteadySql } from './serviceChecks';
import type { WispHoldWindow } from './serviceVerification';

/** The minimum age of the earliest credited success, as elapsed hours (336). */
const MIN_AGE_HOURS = AI_AGENT_GRADUATION_MIN_AGE_DAYS * 24;

type Row = Record<string, unknown>;

async function rowsOf<T extends Row>(statement: SQL): Promise<T[]> {
  return Array.from((await db.execute(statement)) as unknown as Iterable<T>);
}

function assertSystemContext(caller: string): void {
  // Under an org session, row-level security could hide check rows, and a
  // window that looks purged would read as credited. Never read credit there.
  if (getCurrentDbAccessContext()?.scope !== 'system') {
    throw new Error(`${caller} must run in a system DB context`);
  }
}

/** A uuid from text, or NULL when the text is not one: a malformed id must not raise 22P02 mid-count. */
function guardedUuid(text: SQL): SQL {
  return sql`(CASE WHEN ${text} ~ '^[0-9a-fA-F-]{36}$' THEN (${text})::uuid END)`;
}

/**
 * The op key of an `action_intents` row (alias `a`): the stored `wisp_op_key`,
 * else the key `canonicalPolicyKey(action_name, arguments)` gives its stored
 * arguments. That function is `tool:<value>` when the tool's sub-operation
 * field (`TOOL_ACTION_INPUT_KEYS`, default `action`) holds a JSON string, else
 * `tool`. Arguments that are not a JSON object have no such field, as in JS.
 * The field names come from the same table the TS keying reads.
 */
export function wispIntentOpKeySql(): SQL {
  const field = sql`(CASE a.action_name ${sql.join(
    Object.entries(TOOL_ACTION_INPUT_KEYS).map(([tool, key]) => sql`WHEN ${tool}::text THEN ${key}::text`),
    sql` `,
  )} ELSE 'action' END)`;
  return sql`COALESCE(
    a.wisp_op_key,
    CASE WHEN jsonb_typeof(a.arguments -> ${field}) = 'string'
         THEN a.action_name || ':' || (a.arguments ->> ${field})
         ELSE a.action_name END
  )`;
}

/**
 * Scalar subquery: the newest adverse time (timestamptz) of `(org, op)`,
 * acknowledged or not, legacy rows included; NULL when there is none.
 */
export function newestWispAdverseAtSql(orgId: string, opKey: string): SQL {
  return sql`(
    SELECT max(${WISP_ADVERSE_AT_SQL})
      FROM action_intents a
     WHERE a.org_id = ${orgId}
       AND ${WISP_ADVERSE_SQL}
       AND (a.wisp_op_key = ${opKey}
            OR (a.wisp_op_key IS NULL AND ${wispIntentOpKeySql()} = ${opKey}))
  )`;
}

/**
 * W03b (plan D7, B24; wave map C12 "Late failure"). Scalar subquery: the
 * newest `late_failure` revocation time (timestamptz) of `(org, op)`'s Wisp
 * promotions; NULL when there is none. It is a cutoff for earning a promotion
 * again: credit earned at or before it never counts. Written by
 * `revokeWispPromotionForLateFailure` (`promotions.ts`) with
 * `clock_timestamp()` under the operation lock, so it is the database's time,
 * comparable with the verdict times the lane places credit at.
 */
export function newestWispLateFailureRevokedAtSql(orgId: string, opKey: string): SQL {
  return sql`(
    SELECT max(p.revoked_at)
      FROM wisp_operation_promotions p
     WHERE p.org_id = ${orgId}
       AND p.op_key = ${opKey}
       AND p.revoked_via = 'late_failure'
  )`;
}

/**
 * The keys `buildStoredCommandResult` can write from an agent's result frame,
 * and the extra keys `markCommandResultProcessingFailed` adds when it parks
 * one. The SQL twin of `AGENT_STORED_RESULT_KEYS` / `PARKED_RESULT_SERVER_KEYS`
 * in `commandQueue.ts`; `wispUnconfirmed.integration.test.ts` checks that the
 * SQL and `terminalCommandAgentStatus` agree.
 */
const AGENT_RESULT_KEYS_SQL = sql.raw(`'status', 'exitCode', 'stdout', 'stderr', 'durationMs', 'error', 'errorCode', 'restorePoint'`);
const PARKED_RESULT_KEYS_SQL = sql.raw(`'agentStatus', 'processingFailedAt', 'processingError'`);

/**
 * #12956 W03b (plan D7, B24). The bound command (alias `dc` =
 * `device_commands`) holds an ACCEPTED `failed` device result: the SQL twin of
 * `terminalCommandAgentStatus(dc) === 'failed'` (`commandQueue.ts`). Either
 * the result the ingest stored from an agent frame (top-level and stored
 * status both `failed`, only the keys the ingest writes), or a parked result
 * whose agent status is `failed`. A server outcome (a timeout marker, a
 * cancellation, any key the ingest never writes) is not one. Applied inside
 * the statement, before any limit, so server outcomes never fill a page.
 */
export const WISP_ACCEPTED_DEVICE_FAILURE_SQL: SQL = sql`COALESCE(
  CASE WHEN dc.status = 'failed' AND jsonb_typeof(dc.result) = 'object' THEN (
    (dc.result->>'status' = 'failed'
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_object_keys(dc.result) k(key)
        WHERE k.key NOT IN (${AGENT_RESULT_KEYS_SQL})))
    OR
    (dc.result->>'status' = 'result_processing_failed'
     AND jsonb_typeof(dc.result->'processingFailedAt') = 'string'
     AND dc.result->>'agentStatus' = 'failed'
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_object_keys(dc.result) k(key)
        WHERE k.key NOT IN (${AGENT_RESULT_KEYS_SQL}, ${PARKED_RESULT_KEYS_SQL})))
  ) END,
  false)`;

/**
 * #12956 W03b (plan D7, B24; wave map C12 "Late failure"). When the device's
 * failure for an unconfirmed attempt (aliases `a` = `action_intents`, `dc` =
 * its bound command) was accepted, as timestamptz: the command's
 * `completed_at`, which the result ingest stamps in the same statement that
 * accepts the result and nothing rewrites afterwards (an accepted `failed`
 * agent result is final; a parked one is accepted again, at its new time, only
 * when the agent resubmits it), never earlier than the attempt's own terminal
 * time (the database's clock, under the operation lock). `completed_at` is a
 * UTC `timestamp` from the ingesting worker's clock, read `AT TIME ZONE 'UTC'`.
 *
 * Each accepted failure is identified by this time: it ends the promotion in
 * force when it was accepted ({@link wispPromotionPredatesLateFailureSql}),
 * and it starts the window for earning promotion again
 * ({@link newestWispLateFailureAcceptedAtSql}).
 */
export const WISP_LATE_FAILURE_ACCEPTED_AT_SQL: SQL = sql`GREATEST(
  dc.completed_at AT TIME ZONE 'UTC',
  ${WISP_TERMINAL_AT_SQL}
)`;

/**
 * W03b (plan D7, B24; wave map C12). Over aliases `p` (a
 * `wisp_operation_promotions` row), `a` and `dc` (an unconfirmed attempt and
 * its bound command holding an accepted failure): the promotion was in force
 * when the failure was accepted, so that failure ends it.
 *
 * "Granted before the failure was accepted" allows the ingesting worker's
 * clock {@link WISP_LEDGER_CLOCK_MARGIN_HOURS} of error, the bound this lane
 * already allows a worker's clock. The margin never reaches a promotion
 * earned after the failure: the failure starts the earning window
 * ({@link newestWispLateFailureAcceptedAtSql}), and a promotion needs its
 * earliest credited success in that window to be
 * `AI_AGENT_GRADUATION_MIN_AGE_DAYS` old, far longer than the margin
 * (`wispCredit.lateFailure.test.ts` holds the two apart). So the same failure
 * seen again on a later pass never ends a later promotion, and another
 * attempt's failure accepted after that promotion was granted does.
 */
export function wispPromotionPredatesLateFailureSql(): SQL {
  return sql`p.promoted_at < ${WISP_LATE_FAILURE_ACCEPTED_AT_SQL} + make_interval(hours => ${WISP_LEDGER_CLOCK_MARGIN_HOURS}::int)`;
}

/**
 * W03b (plan D7, B24; wave map C12). Scalar subquery: the newest time a
 * failure was accepted for a policy-authorised attempt of `(org, op)` that
 * Wisp could not confirm ({@link WISP_LATE_FAILURE_ACCEPTED_AT_SQL}); NULL
 * when there is none. A cutoff for earning promotion again, also when no
 * promotion existed to revoke. The revocation time
 * ({@link newestWispLateFailureRevokedAtSql}) stays a cutoff too, so the
 * window holds after the command row is deleted.
 */
export function newestWispLateFailureAcceptedAtSql(orgId: string, opKey: string): SQL {
  return sql`(
    SELECT max(${WISP_LATE_FAILURE_ACCEPTED_AT_SQL})
      FROM action_intents a
      JOIN device_commands dc ON dc.id = a.wisp_command_id
     WHERE a.org_id = ${orgId}
       AND a.wisp_op_key = ${opKey}
       AND ${WISP_UNCONFIRMED_SQL}
       AND ${WISP_ACCEPTED_DEVICE_FAILURE_SQL}
  )`;
}

/**
 * The newest adverse time of `(org, op)` as UTC text with microseconds (the
 * suspension wire format), or null. Reads in the caller's context.
 */
export async function newestWispAdverseAt(orgId: string, opKey: string): Promise<string | null> {
  const [row] = await rowsOf<{ at: string | null }>(sql`
    SELECT to_char(${newestWispAdverseAtSql(orgId, opKey)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`);
  return row?.at ?? null;
}

/**
 * Where an `ai_agent_op_evidence` row (the table unaliased, as the lane's
 * count reads it) falls in time for the Wisp lane: the database time of the
 * Wisp attempt it belongs to, else its own `occurred_at` (see the header).
 *  - An intent's `executed` / `failed` row of a Wisp intent: the intent's
 *    `COALESCE(status_changed_at, created_at)`, the time the cutoff reads for
 *    a failure (`WISP_ADVERSE_AT_SQL`). Both are written at the terminal
 *    transition, and the status is frozen once terminal.
 *  - A Wisp watch's verdict row (`verified` / `recurred`): the verdict's
 *    `wisp_verified_at`, the time the cutoff reads for `did_not_hold`.
 */
export function wispEvidencePlacedAtSql(): SQL {
  const ev = aiAgentOpEvidence;
  return sql`COALESCE(
    CASE
      WHEN ${ev.sourceKind} = 'intent' AND ${ev.metric} IN ('executed', 'failed') THEN (
        SELECT COALESCE(pi.status_changed_at, pi.created_at)
          FROM action_intents pi
         WHERE pi.id = ${guardedUuid(sql`${ev.sourceId}`)}
           AND pi.org_id = ${ev.orgId}
           AND pi.trigger_kind = 'wisp_assessment')
      WHEN ${ev.sourceKind} = 'watch' THEN (
        SELECT pwi.wisp_verified_at
          FROM ai_agent_fix_watches pw
          JOIN action_intents pwi ON pwi.id = pw.intent_id AND pwi.org_id = pw.org_id
         WHERE pw.id = ${guardedUuid(sql`split_part(${ev.sourceId}, ':', 1)`)}
           AND pw.org_id = ${ev.orgId}
           AND pwi.trigger_kind = 'wisp_assessment')
    END,
    ${ev.occurredAt})`;
}

/**
 * Whether a re-read hold window keeps a held, proven restart's credit (see the
 * header): the device is still in the watch's org, no stopped or auto-restart
 * row among the rows still there, no offset change across it. `intact` does
 * not enter: an intact window was re-read in full; a purged one rests on the
 * check the proof read made. A device that has left the org earns nothing:
 * its window's rows are no longer read, so "clean" would mean "unread".
 * Null (ungradeable) earns nothing.
 *
 * {@link readWispLane} computes this rule in SQL for every candidate in its
 * one statement; this is the rule over `readWispHoldWindow`'s answer, and the
 * integration suite checks the two agree.
 */
export function holdWindowKeepsCredit(window: WispHoldWindow | null): boolean {
  if (window === null) return false;
  return window.deviceInOrg && window.clean && window.zoneSteady;
}

/** One credit candidate of {@link readWispLane}, in verdict order. */
export interface WispLaneCandidate {
  watchId: string;
  /** ISO 8601 (UTC, ms) of the verdict. */
  creditedAt: string;
  /** The verdict is at least the minimum age old (elapsed, database time). */
  oldEnough: boolean;
  /** The hold window, read in the same statement, keeps the credit. */
  keepsCredit: boolean;
}

export interface WispLaneRead {
  /** The window's lower bound as Postgres `timestamptz` text. */
  lowerBound: string;
  /** The caller's `counts` select list, over the lane's window (database placement). */
  counts: Row;
  candidates: WispLaneCandidate[];
  /** Credited `verified` rows in the window. */
  creditedHeld: number;
  /** ISO 8601 (UTC, ms) of the earliest credited verdict, or null. */
  earliestCreditedAt: string | null;
  /** The earliest credited verdict is at least the 14-day minimum age old (database time). */
  earliestCreditedOldEnough: boolean;
}

/**
 * The canonical names, under every rule, of the service names of the org's
 * proven Wisp restarts verified in the trailing window: the one TS
 * definition (`wispCanonicalServiceName`), handed to the statement as JSON.
 * Read just before the statement: a restart proven between the two reads is
 * missing here and earns nothing in that one evaluation (never too much).
 */
async function readWispCreditNames(orgId: string): Promise<string> {
  const rows = await rowsOf<{ name: string }>(sql`
    SELECT DISTINCT wi.arguments ->> 'serviceName' AS name
      FROM ai_agent_fix_watches w
      JOIN action_intents wi ON wi.id = w.intent_id AND wi.org_id = w.org_id
     WHERE w.org_id = ${orgId}
       AND w.wisp_proof_command_id IS NOT NULL
       AND wi.trigger_kind = 'wisp_assessment'
       AND wi.wisp_verification = 'held'
       AND jsonb_typeof(wi.arguments -> 'serviceName') = 'string'
       AND wi.wisp_verified_at > now() - make_interval(days => ${AI_AGENT_GRADUATION_WINDOW_DAYS}::int)`);
  return JSON.stringify(rows.map(({ name }) => ({
    raw: name,
    exact_name: wispCanonicalServiceName(name, 'exact'),
    systemd_name: wispCanonicalServiceName(name, 'systemd_unit'),
    ci_name: wispCanonicalServiceName(name, 'case_insensitive'),
  })));
}

interface LaneStatementRow extends Row {
  lower_bound: string;
  counts: string;
  candidates: string;
}

interface CandidateJson {
  watch_id: string;
  credited_at: string;
  old_enough: boolean;
  keeps_credit: boolean;
}

/**
 * How far behind the database a worker's clock may run and its ledger rows
 * still be read: `occurred_at` is written with the worker's clock, so each
 * evidence read first bounds it by the window's lower bound less this margin
 * (which the window index serves), then places each row at its database time.
 * A row written by a worker more than this far behind is not read.
 */
export const WISP_LEDGER_CLOCK_MARGIN_HOURS = 24;

/**
 * Wisp's lane of `(org, agent, op)` in ONE statement (see the header): the
 * window's lower bound, the caller's `counts` (a select list over the
 * unaliased `ai_agent_op_evidence`, applied to the lane's rows placed after
 * the bound), and every credit candidate with its hold window re-read. Must
 * run in a system context; throws on any read fault (never a partial credit).
 */
export async function readWispLane(input: {
  orgId: string;
  agentId: string;
  opKey: string;
  counts: SQL;
}): Promise<WispLaneRead> {
  assertSystemContext('readWispLane');
  const { orgId, agentId, opKey, counts } = input;
  const names = await readWispCreditNames(orgId);
  const ev = aiAgentOpEvidence;

  const [row] = await rowsOf<LaneStatementRow>(sql`
    WITH RECURSIVE
    lane_bound AS MATERIALIZED (
      -- GREATEST ignores NULLs: no adverse attempt and no late failure leave
      -- the plain window start.
      SELECT GREATEST(
               now() - make_interval(days => ${AI_AGENT_GRADUATION_WINDOW_DAYS}::int),
               ${newestWispAdverseAtSql(orgId, opKey)},
               ${newestWispLateFailureRevokedAtSql(orgId, opKey)},
               ${newestWispLateFailureAcceptedAtSql(orgId, opKey)}
             ) AS lower_bound,
             (SELECT max(m.created_at) FROM org_merge_events m WHERE m.survivor_org_id = ${orgId}) AS merged_at
    ),
    lane_counts AS MATERIALIZED (
      SELECT ${counts}
        FROM ai_agent_op_evidence CROSS JOIN lane_bound b
       WHERE ${ev.orgId} = ${orgId}
         AND ${ev.agentId} = ${agentId}
         AND ${ev.namespace} = 'policy_key'
         AND ${ev.opKey} = ${opKey}
         -- The window index's bound (occurred_at is the writing worker's
         -- clock); the placement below is the real test.
         AND ${ev.occurredAt} > b.lower_bound - make_interval(hours => ${WISP_LEDGER_CLOCK_MARGIN_HOURS}::int)
         AND ${wispEvidencePlacedAtSql()} > b.lower_bound
    ),
    credit_names AS MATERIALIZED (
      SELECT v.raw, v.exact_name, v.systemd_name, v.ci_name
        FROM jsonb_to_recordset(${names}::jsonb) AS v(raw text, exact_name text, systemd_name text, ci_name text)
    ),
    -- Held, proven, verified after the bound and after the newest merge into
    -- the org. Each column the window probes compare with is computed here,
    -- once, on the raw column's scale (CAST(<timestamptz> AS timestamp), the
    -- session's frame; see serviceVerification.ts "The rows, and the clock").
    cand AS MATERIALIZED (
      SELECT e.id AS evidence_id,
             w.id AS watch_id,
             wi.org_id,
             wi.scope_device_id AS device_id,
             wi.wisp_verified_at AS verified_at,
             CASE WHEN jsonb_typeof(wi.arguments -> 'serviceName') = 'string'
                  THEN wi.arguments ->> 'serviceName' END AS service_name,
             -- wispServiceNameRule(os_type); no device row in the org: exact.
             CASE dv.os_type WHEN 'windows' THEN 'case_insensitive'
                             WHEN 'linux' THEN 'systemd_unit'
                             ELSE 'exact' END AS rule,
             (wi.execution_started_at IS NOT NULL
              AND w.recovery_observed_at IS NOT NULL
              AND w.due_at IS NOT NULL) AS window_known,
             COALESCE(${wispZoneSteadySql(
               sql`(wi.execution_started_at - make_interval(secs => ${WISP_ZONE_SHIFT_MARGIN_SECONDS}::double precision))`,
               sql`w.due_at`,
             )}, false) AS zone_steady,
             CAST(w.recovery_observed_at AS timestamp) AS rec_ts,
             CAST(w.due_at AS timestamp) AS due_ts,
             (dv.id IS NOT NULL) AS device_in_org
        FROM lane_bound b
       CROSS JOIN ai_agent_op_evidence e
        JOIN ai_agent_fix_watches w
          ON w.id = ${guardedUuid(sql`split_part(e.source_id, ':', 1)`)}
         AND w.org_id = e.org_id
        JOIN action_intents wi
          ON wi.id = w.intent_id
         AND wi.org_id = w.org_id
        LEFT JOIN devices dv
          ON dv.id = wi.scope_device_id
         AND dv.org_id = wi.org_id
       WHERE e.org_id = ${orgId}
         AND e.agent_id = ${agentId}
         AND e.namespace = 'policy_key'
         AND e.op_key = ${opKey}
         AND e.metric = 'verified'
         AND e.occurred_at > b.lower_bound - make_interval(hours => ${WISP_LEDGER_CLOCK_MARGIN_HOURS}::int)
         AND e.source_kind = 'watch'
         AND e.source_id = w.id::text || ':' || e.op_key
         AND wi.trigger_kind = 'wisp_assessment'
         AND wi.wisp_verification = 'held'
         AND wi.wisp_verified_at > b.lower_bound
         AND (b.merged_at IS NULL OR wi.wisp_verified_at > b.merged_at)
         AND w.wisp_proof_command_id IS NOT NULL
    ),
    -- wispMatchedNamesCte's case-insensitive loose index scan, for every
    -- candidate device at once: one probe per distinct stored name.
    ci_devices AS (
      SELECT DISTINCT c.device_id FROM cand c WHERE c.rule = 'case_insensitive' AND c.device_id IS NOT NULL
    ),
    stored_names(device_id, name) AS (
      SELECT dv.device_id,
             (SELECT r.name FROM service_process_check_results r
               WHERE r.device_id = dv.device_id ORDER BY r.name LIMIT 1)
        FROM ci_devices dv
      UNION ALL
      SELECT s.device_id,
             (SELECT r.name FROM service_process_check_results r
               WHERE r.device_id = s.device_id AND r.name > s.name ORDER BY r.name LIMIT 1)
        FROM stored_names s
       WHERE s.name IS NOT NULL
    ),
    -- wispMatchedNamesCte per candidate: exact → the canonical name;
    -- systemd_unit → it + '.service', and it unless it ends in '.service'
    -- (that spelling is another unit); case_insensitive → the stored
    -- names whose trimmed lower() equals the canonical name.
    cand_names(evidence_id, name) AS (
      SELECT c.evidence_id, CAST(v.exact_name AS varchar)
        FROM cand c JOIN credit_names v ON v.raw = c.service_name
       WHERE c.rule = 'exact'
      UNION ALL
      SELECT c.evidence_id, CAST(v.systemd_name AS varchar)
        FROM cand c JOIN credit_names v ON v.raw = c.service_name
       WHERE c.rule = 'systemd_unit'
         AND right(v.systemd_name, 8) <> '.service'
      UNION ALL
      SELECT c.evidence_id, CAST(v.systemd_name || '.service' AS varchar)
        FROM cand c JOIN credit_names v ON v.raw = c.service_name
       WHERE c.rule = 'systemd_unit'
      UNION ALL
      SELECT c.evidence_id, CAST(s.name AS varchar)
        FROM cand c
        JOIN credit_names v ON v.raw = c.service_name
        JOIN stored_names s ON s.device_id = c.device_id AND s.name IS NOT NULL
       WHERE c.rule = 'case_insensitive'
         AND lower(btrim(s.name)) = lower(v.ci_name)
    ),
    -- holdWindowKeepsCredit(readWispHoldWindow(target)) per candidate: the
    -- same rows (this device's service rows, the org pinned on both sides,
    -- non-ephemeral), the same bounds on the raw column, one ordered probe of
    -- (device_id, name, "timestamp") per name.
    judged AS (
      SELECT c.evidence_id, c.watch_id, c.verified_at,
             (c.device_id IS NOT NULL
              AND c.service_name IS NOT NULL
              AND c.window_known
              AND EXISTS (SELECT 1 FROM credit_names v WHERE v.raw = c.service_name)
              AND c.device_in_org
              AND c.zone_steady
              AND NOT EXISTS (
                SELECT 1
                  FROM cand_names n
                 CROSS JOIN LATERAL (
                   SELECT 1
                     FROM service_process_check_results r
                     JOIN devices d ON d.id = r.device_id
                    WHERE r.device_id = c.device_id AND r.name = n.name
                      AND r.org_id = c.org_id
                      AND d.org_id = c.org_id
                      AND d.is_ephemeral = false
                      AND r.watch_type = 'service'
                      AND (r.status = 'stopped' OR r.auto_restart_attempted IS TRUE OR r.auto_restart_succeeded IS TRUE)
                      AND r."timestamp" > c.rec_ts
                      AND r."timestamp" <= c.due_ts
                    ORDER BY r."timestamp" ASC
                    LIMIT 1
                 ) x
                 WHERE n.evidence_id = c.evidence_id)) AS keeps_credit
        FROM cand c
    )
    SELECT b.lower_bound::text AS lower_bound,
           (SELECT row_to_json(lc) FROM lane_counts lc)::text AS counts,
           COALESCE((
             SELECT json_agg(json_build_object(
                      'watch_id', j.watch_id,
                      'credited_at', to_char(j.verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                      'old_enough', j.verified_at <= now() - make_interval(hours => ${MIN_AGE_HOURS}::int),
                      'keeps_credit', j.keeps_credit)
                    ORDER BY j.verified_at, j.evidence_id)
               FROM judged j), '[]'::json)::text AS candidates
      FROM lane_bound b`);
  if (!row?.lower_bound) throw new Error('readWispLane: no bound');

  const candidates = (JSON.parse(row.candidates) as CandidateJson[]).map((c) => ({
    watchId: c.watch_id,
    creditedAt: c.credited_at,
    oldEnough: c.old_enough === true,
    keepsCredit: c.keeps_credit === true,
  }));
  const credited = candidates.filter((c) => c.keepsCredit);
  // Candidates are in verdict order, so the first credited is the earliest.
  const earliest = credited[0] ?? null;
  return {
    lowerBound: row.lower_bound,
    counts: JSON.parse(row.counts) as Row,
    candidates,
    creditedHeld: credited.length,
    earliestCreditedAt: earliest?.creditedAt ?? null,
    earliestCreditedOldEnough: earliest?.oldEnough === true,
  };
}
