/**
 * Wisp autonomy ladder W03a (#12956; plan D5, D6 / A9–A12; wave map C7
 * "Proof (W03a)", C10 "From W03a") — what Wisp's own graduation lane counts.
 *
 * Nothing here writes. These reads decide which of Wisp's restarts count as
 * proven, and from when; `graduationService.ts` turns them into the lane's
 * numbers (`loadWispAssessmentGraduations`, `evaluateWispPromotion`). Every
 * Wisp-lane count goes through {@link readWispCreditedHeld}: there is no
 * second definition of credit.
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
 *  - its hold window is re-read NOW (`readWispHoldWindow`), the device is
 *    still in the watch's org, and the window holds no `stopped` row and no
 *    auto-restart flag in `(recovery_observed_at, due_at]`, with no UTC offset
 *    change across it. A heartbeat whose transaction
 *    committed after the verdict is seen here and removes the credit; the
 *    verdict itself is write-once and does not change.
 *
 * When retention has removed the row before the claim (`intact = false`), the
 * rows that are left can no longer show the whole window, so the credit rests
 * on the same check the proof read made before it recorded the command (it
 * records nothing otherwise). A stopped or auto-restart row that is still
 * there removes the credit even then: rows only ever disappear, so one that is
 * present is real. An ungradeable watch (no device, no name, no recovery or
 * deadline) earns nothing.
 *
 * Shape: one SQL statement lists the candidates (held, proven, `verified`, in
 * the window), then each candidate's hold window is re-read on its own, in
 * sequence, with the same per-device name rule and frame wave 2 graded it
 * with. A read that throws fails the whole count (never a partial credit).
 *
 * ## The window and its cutoff
 *
 * The lane's window starts at `GREATEST(now() - 30 days, <newest adverse time
 * of (org, op)>)` ({@link readWispLaneLowerBound}). An adverse attempt is wave
 * 2's (`operationSuspension.ts`): a dispatched failure, a legacy failure
 * (no disposition, `executed_at` set, not `execution_lost`), or a
 * `did_not_hold` verdict, ACKNOWLEDGED OR NOT: acknowledging a failure lifts
 * the suspension, it does not bring back the credit earned before it. Its time
 * is `wisp_verified_at` for `did_not_hold`, else `status_changed_at`, both the
 * database's `clock_timestamp()` taken under the per-operation lock. A legacy
 * row (no `wisp_op_key`) is keyed in SQL from its stored `action_name` and
 * `arguments` exactly as `canonicalPolicyKey` keys it (see
 * {@link wispIntentOpKeySql}).
 *
 * A credited row is placed in time by its verdict, `wisp_verified_at` (the
 * database's clock, under the same lock as every adverse transition), never by
 * the evidence row's `occurred_at`, which the API's clock wrote. Both the
 * cutoff and the 14-day minimum age compare database times only.
 *
 * DB context: every function runs in the caller's SYSTEM context (the
 * graduation module's `inSystemDbContext`) and opens none of its own.
 */
import { sql, type SQL } from 'drizzle-orm';
import { AI_AGENT_GRADUATION_MIN_AGE_DAYS, AI_AGENT_GRADUATION_WINDOW_DAYS } from '@breeze/shared';
import { db, getCurrentDbAccessContext } from '../../db';
import { TOOL_ACTION_INPUT_KEYS } from '../aiToolActionKey';
import { WISP_ADVERSE_AT_SQL, WISP_ADVERSE_SQL } from './operationSuspension';
import { loadWispWatchTarget, readWispHoldWindow, type WispHoldWindow } from './serviceVerification';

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
 * The newest adverse time of `(org, op)` as UTC text with microseconds (the
 * suspension wire format), or null. Reads in the caller's context.
 */
export async function newestWispAdverseAt(orgId: string, opKey: string): Promise<string | null> {
  const [row] = await rowsOf<{ at: string | null }>(sql`
    SELECT to_char(${newestWispAdverseAtSql(orgId, opKey)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`);
  return row?.at ?? null;
}

/**
 * The lower bound of Wisp's lane window for `(org, op)`:
 * `GREATEST(now() - 30 days, <newest adverse time>)`, as Postgres
 * `timestamptz` text (exact; cast it back with `::timestamptz` in the same
 * session). Read once per evaluation, so every count of one evaluation uses
 * the same bound.
 */
export async function readWispLaneLowerBound(orgId: string, opKey: string): Promise<string> {
  assertSystemContext('readWispLaneLowerBound');
  const [row] = await rowsOf<{ lower_bound: string }>(sql`
    SELECT GREATEST(
             now() - make_interval(days => ${AI_AGENT_GRADUATION_WINDOW_DAYS}::int),
             ${newestWispAdverseAtSql(orgId, opKey)}
           )::text AS lower_bound`);
  if (!row?.lower_bound) throw new Error('readWispLaneLowerBound: no bound');
  return row.lower_bound;
}

/**
 * Whether a re-read hold window keeps a held, proven restart's credit (see the
 * header): the device is still in the watch's org, no stopped or auto-restart
 * row among the rows still there, no offset change across it. `intact` does
 * not enter: an intact window was re-read in full; a purged one rests on the
 * check the proof read made. A device that has left the org earns nothing:
 * its window's rows are no longer read, so "clean" would mean "unread".
 * Null (ungradeable) earns nothing.
 */
export function holdWindowKeepsCredit(window: WispHoldWindow | null): boolean {
  if (window === null) return false;
  return window.deviceInOrg && window.clean && window.zoneSteady;
}

export interface WispCreditedHeld {
  /** Credited `verified` rows in the window. */
  creditedHeld: number;
  /** ISO 8601 (UTC, ms) of the earliest credited verdict, or null. */
  earliestCreditedAt: string | null;
  /** The earliest credited verdict is at least the 14-day minimum age old (database time). */
  earliestCreditedOldEnough: boolean;
}

interface CandidateRow extends Row {
  watch_id: string;
  watch_org_id: string;
  intent_id: string;
  credited_at: string;
  old_enough: boolean;
}

/**
 * The ONE definition of Wisp credit (see the header): the credited `verified`
 * rows of `(org, agent, op)` whose evidence and verdict both fall after
 * `lowerBound` (from {@link readWispLaneLowerBound}). Must run in a system
 * context; throws on any read fault.
 */
export async function readWispCreditedHeld(input: {
  orgId: string;
  agentId: string;
  opKey: string;
  lowerBound: string;
}): Promise<WispCreditedHeld> {
  assertSystemContext('readWispCreditedHeld');
  const { orgId, agentId, opKey, lowerBound } = input;
  const candidates = await rowsOf<CandidateRow>(sql`
    SELECT w.id AS watch_id,
           w.org_id AS watch_org_id,
           wi.id AS intent_id,
           to_char(wi.wisp_verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS credited_at,
           (wi.wisp_verified_at <= now() - make_interval(days => ${AI_AGENT_GRADUATION_MIN_AGE_DAYS}::int)) AS old_enough
      FROM ai_agent_op_evidence e
      JOIN ai_agent_fix_watches w
        -- Guarded cast: a malformed source id must not raise 22P02 mid-count.
        ON w.id = (CASE WHEN split_part(e.source_id, ':', 1) ~ '^[0-9a-fA-F-]{36}$'
                        THEN split_part(e.source_id, ':', 1)::uuid END)
       AND w.org_id = e.org_id
      JOIN action_intents wi
        ON wi.id = w.intent_id
       AND wi.org_id = w.org_id
     WHERE e.org_id = ${orgId}
       AND e.agent_id = ${agentId}
       AND e.namespace = 'policy_key'
       AND e.op_key = ${opKey}
       AND e.metric = 'verified'
       AND e.source_kind = 'watch'
       AND e.source_id = w.id::text || ':' || e.op_key
       AND e.occurred_at > ${lowerBound}::timestamptz
       AND wi.trigger_kind = 'wisp_assessment'
       AND wi.wisp_verification = 'held'
       AND wi.wisp_verified_at > ${lowerBound}::timestamptz
       AND w.wisp_proof_command_id IS NOT NULL
     ORDER BY wi.wisp_verified_at, e.id`);

  let creditedHeld = 0;
  let earliest: CandidateRow | null = null;
  // In sequence, on the caller's transaction (never beside each other).
  for (const candidate of candidates) {
    const target = await loadWispWatchTarget({
      id: candidate.watch_id,
      orgId: candidate.watch_org_id,
      intentId: candidate.intent_id,
    });
    const window = target === null ? null : await readWispHoldWindow(target);
    if (!holdWindowKeepsCredit(window)) continue;
    creditedHeld += 1;
    // Candidates are ordered by verdict time, so the first credited is the earliest.
    earliest ??= candidate;
  }

  return {
    creditedHeld,
    earliestCreditedAt: earliest?.credited_at ?? null,
    earliestCreditedOldEnough: earliest?.old_enough === true,
  };
}
