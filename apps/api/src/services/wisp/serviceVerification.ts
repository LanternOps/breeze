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
 * zone DEFAULT now()`: the server's ingestion time of the whole batch, in UTC
 * (the heartbeat route inserts with no timestamp). Every read converts it
 * with `AT TIME ZONE 'UTC'` and compares it, in SQL, with `timestamptz`
 * values (`now()`, the intent's and the watch's own columns). No boundary
 * passes through a JavaScript `Date`; the one value handed back to the
 * caller (the recovery time) goes as Postgres text and is cast back in the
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
 * ## Recovery is a row from a later pass
 *
 * The agent runs every check, then sends the run's results and waits for that
 * send to return before the next run starts (agent/internal/monitoring/
 * monitor.go: passes run sequentially in one goroutine, and runChecksUntil
 * calls sendResults synchronously; the send is an HTTP PUT with a 15-second
 * context and retries inside it, agent/internal/heartbeat/heartbeat.go). A
 * retry can re-send a batch the server already committed, so ONE observation
 * can be ingested twice, up to ~15 s apart. Hence:
 *   R1 = the first service row (any status) ingested after C;
 *   R2 = the first `running` row ingested more than 30 s after R1.
 * Any duplicate of R1's observation is ingested inside the 15 s send window;
 * a row ingested later than that comes from a pass that started after R1's
 * send returned, hence after R1's ingestion > C. R2 is recovery;
 * `recovery_observed_at` = R2's ingestion time and `due_at` =
 * `recovery_observed_at + FIX_HOLD_MINUTES`, both computed in SQL. A
 * `running` row ingested in [claim, C] is self-recovery → `unknown`.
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
 * stands. Before `due_at` phase 2 evaluates nothing.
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
  wispCanonicalServiceName,
  wispOperationLockKey,
  wispServiceNameRule,
  type WispNameRule,
} from './effectIdentity';

/** Rows of one batch, re-sent by the agent's retry, are ingested within this of each other (see header). */
export const WISP_SAME_PASS_WINDOW_SECONDS = 30;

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
  selfRecovered: boolean;
  /** R2's ingestion time as Postgres `timestamptz` text, or null. */
  recoveryAt: string | null;
  deadlinePassed: boolean;
}

export interface WispPhase2Evidence {
  dueReached: boolean;
  windowIntact: boolean;
  stoppedInWindow: boolean;
  freshRunningEndpoint: boolean;
}

export type WispPhase1Decision =
  | { kind: 'recovered'; recoveryAt: string }
  | { kind: 'wait' }
  | { kind: 'timed_out' }
  | { kind: 'unknown'; reason: 'ungradeable' | 'window_touched' | 'self_recovered' };

export type WispPhase2Decision =
  | { kind: 'not_due' }
  | { kind: 'held' }
  | { kind: 'did_not_hold' }
  | { kind: 'unknown'; reason: 'ungradeable' | 'window_touched' | 'no_fresh_running' };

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

/** `r.name` against the graded name, by the one rule. */
function nameMatches(rule: WispNameRule, name: string): SQL {
  const canonical = wispCanonicalServiceName(name, rule);
  return rule === 'case_insensitive' ? sql`lower(r.name) = ${canonical}` : sql`r.name = ${canonical}`;
}

/** The evidence rows: this device's service rows of this name, the org pinned on both sides. */
function evidenceRows(target: WispWatchTarget & { deviceId: string; serviceName: string }, bound: SQL): SQL {
  return sql`
    SELECT r.status::text AS status, (r."timestamp" AT TIME ZONE 'UTC') AS at
      FROM service_process_check_results r
      JOIN devices d ON d.id = r.device_id
     WHERE r.org_id = ${target.orgId}
       AND d.org_id = ${target.orgId}
       AND r.device_id = ${target.deviceId}
       AND d.is_ephemeral = false
       AND r.watch_type = 'service'
       AND ${nameMatches(target.rule, target.serviceName)}
       AND ${bound}`;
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
    self_recovered: boolean;
    recovery_at: string | null;
    deadline_passed: boolean;
  }>(sql`
    WITH a AS (
      SELECT i.execution_started_at AS claim_at,
             i.status_changed_at AS done_at,
             w.created_at + make_interval(hours => ${recoveryTimeoutHours}::int) AS deadline
        FROM ai_agent_fix_watches w
        JOIN action_intents i ON i.id = w.intent_id AND i.org_id = w.org_id
       WHERE w.id = ${target.watchId}
         AND w.org_id = ${target.orgId}
         AND i.status = 'completed'
         AND i.execution_started_at IS NOT NULL
    ),
    ev AS (${evidenceRows(target, sql`TRUE`)}),
    r1 AS (
      SELECT min(ev.at) AS at FROM ev, a WHERE ev.at > a.done_at
    )
    SELECT
      EXISTS (SELECT 1 FROM ev WHERE ev.at < a.claim_at) AS window_intact,
      EXISTS (SELECT 1 FROM ev
               WHERE ev.status = 'running' AND ev.at >= a.claim_at AND ev.at <= a.done_at) AS self_recovered,
      (SELECT min(ev.at) FROM ev, r1
        WHERE ev.status = 'running'
          AND ev.at > r1.at + make_interval(secs => ${WISP_SAME_PASS_WINDOW_SECONDS}::double precision)
          AND ev.at <= a.deadline)::text AS recovery_at,
      now() >= a.deadline AS deadline_passed
    FROM a
  `);
  if (!row) return null;
  return {
    windowIntact: row.window_intact === true,
    selfRecovered: row.self_recovered === true,
    recoveryAt: row.recovery_at ?? null,
    deadlinePassed: row.deadline_passed === true,
  };
}

/**
 * Phase 2's evidence, one statement, reading no row ingested after `due_at`:
 * whether `due_at` has been reached, the retention proof, a stopped row in
 * `(recovery_observed_at, due_at]`, and whether the newest running/stopped row
 * at or before `due_at` is running and fresh. Null when it cannot be graded.
 */
export async function readWispPhase2Evidence(target: WispWatchTarget): Promise<WispPhase2Evidence | null> {
  if (!gradeable(target)) return null;
  const [row] = await rowsOf<{
    due_reached: boolean;
    window_intact: boolean;
    stopped_in_window: boolean;
    fresh_running_endpoint: boolean | null;
  }>(sql`
    WITH a AS (
      SELECT i.execution_started_at AS claim_at,
             w.recovery_observed_at AS rec,
             w.due_at AS due
        FROM ai_agent_fix_watches w
        JOIN action_intents i ON i.id = w.intent_id AND i.org_id = w.org_id
       WHERE w.id = ${target.watchId}
         AND w.org_id = ${target.orgId}
         AND w.recovery_observed_at IS NOT NULL
         AND w.due_at IS NOT NULL
         AND i.execution_started_at IS NOT NULL
    ),
    ev AS (${evidenceRows(target, sql`(r."timestamp" AT TIME ZONE 'UTC') <= (SELECT a.due FROM a)`)}),
    endpoint AS (
      SELECT ev.status, ev.at
        FROM ev
       WHERE ev.status IN ('running', 'stopped')
       ORDER BY ev.at DESC, (ev.status = 'stopped') DESC
       LIMIT 1
    )
    SELECT
      now() >= a.due AS due_reached,
      EXISTS (SELECT 1 FROM ev WHERE ev.at < a.claim_at) AS window_intact,
      EXISTS (SELECT 1 FROM ev WHERE ev.status = 'stopped' AND ev.at > a.rec AND ev.at <= a.due) AS stopped_in_window,
      (SELECT e.status = 'running'
              AND e.at >= a.due - make_interval(secs => ${SWEEP_PROBE_FRESHNESS_MS / 1000}::double precision)
         FROM endpoint e) AS fresh_running_endpoint
    FROM a
  `);
  if (!row) return null;
  return {
    dueReached: row.due_reached === true,
    windowIntact: row.window_intact === true,
    stoppedInWindow: row.stopped_in_window === true,
    freshRunningEndpoint: row.fresh_running_endpoint === true,
  };
}

/** Phase 1, decided. Self-recovery and a touched window outrank a recovery row. */
export function decideWispPhase1(evidence: WispPhase1Evidence | null): WispPhase1Decision {
  if (!evidence) return { kind: 'unknown', reason: 'ungradeable' };
  if (!evidence.windowIntact) return { kind: 'unknown', reason: 'window_touched' };
  if (evidence.selfRecovered) return { kind: 'unknown', reason: 'self_recovered' };
  if (evidence.recoveryAt !== null) return { kind: 'recovered', recoveryAt: evidence.recoveryAt };
  if (evidence.deadlinePassed) return { kind: 'timed_out' };
  return { kind: 'wait' };
}

/** Phase 2, decided. Nothing is decided before `due_at`; a touched window is `unknown` whatever the rows say. */
export function decideWispPhase2(evidence: WispPhase2Evidence | null): WispPhase2Decision {
  if (!evidence) return { kind: 'unknown', reason: 'ungradeable' };
  if (!evidence.dueReached) return { kind: 'not_due' };
  if (!evidence.windowIntact) return { kind: 'unknown', reason: 'window_touched' };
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
