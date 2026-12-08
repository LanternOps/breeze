import { Job, Queue, Worker } from 'bullmq';
import { inArray, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { db } from '../db';
import { actionIntents, intentOutbox } from '../db/schema/actionIntents';
import type { ActionIntentSource } from '../db/schema/actionIntents';
import { aiToolExecutions } from '../db/schema/ai';
import { getBullMQConnection } from '../services/redis';
import { captureException } from '../services/sentry';
import { writeAuditEvent, requestLikeFromSnapshot } from '../services/auditEvents';
import { recordActionIntentMetric } from '../services/actionIntents/metrics';
import {
  extractRows,
  recordIntentExpiries,
  type ExpiredIntentRow,
} from '../services/actionIntents/intentExpiry';
import { REVEAL_WINDOW_DAYS } from '../services/actionIntents/resultSecrets';
import { scheduleFlowRunWake } from '../services/flows/wake';
import { attachWorkerObservability } from './workerObservability';
import { recordOperationResult } from '../services/aiOperator/operationService';
import { enqueueTaskOutbox, INTENT_TERMINAL_OUTBOX_TRANSITION_SEQ } from '../services/aiOperator/taskOutbox';

/**
 * Reaps `action_intents` rows past their deadline (spec
 * docs/superpowers/specs/ai-mcp/2026-07-18-action-intents-approval-layer-design.md
 * §3.4 + §8). Kept as a sibling of `approvalExpiryReaper.ts` rather than an
 * extension of it: that file's whole shape (queue name, job data type, audit
 * action string, and its `ai_tool_executions` mirror step) is specific to
 * `approval_requests`. This sweep operates on a different table
 * (`action_intents`) with two independent CAS transitions, so folding it in
 * would roughly double that file's size while blurring two distinct
 * concerns — same "split when it improves clarity" guidance CLAUDE.md gives
 * for route/service files.
 *
 * Each pass runs these sweeps, in this order:
 *
 * 1. `reapExpiredIntents` — `pending_approval`/`approved` intents past their
 *    respective deadline → `expired`. The two statuses no longer share one
 *    deadline column (tier3-supervised-four-eyes design §4.2): `pending_approval`
 *    rows expire on `approval_expires_at` (the decide-by deadline; backfilled
 *    from the legacy `expires_at` for pre-split rows) — falling back to
 *    `expires_at` when `approval_expires_at IS NULL`, since some legacy
 *    writers still leave the column unset.
 *    `approved` rows expire on `release_by` — the fixed lease the approve
 *    fan-in (`routes/approvals.ts`) stamps when it flips the intent to
 *    `approved` — falling back to `expires_at` when `release_by IS NULL`
 *    (rows approved before this deploy, which never got a lease stamped).
 *    Approval does NOT stop the clock: an approved-but-not-yet-released
 *    intent still expires if execution never begins within its lease. This
 *    split matters at the boundary: an intent approved just before
 *    `approval_expires_at` gets a FRESH `release_by` lease starting from the
 *    approval moment, so it must NOT be reaped just because
 *    `approval_expires_at` (a deadline that no longer applies once approved)
 *    has since passed — the "59:59 trap". Linked `approval_requests` rows
 *    still `pending` for that intent are expired in the same pass. Uses
 *    `recordActionIntentEvent(..., outcome: 'expired')` — `expired` is one
 *    of the seven canonical outcomes Task 4's metrics helper models (spec
 *    §7), so both the audit row and the Prometheus counter come from one
 *    call.
 *
 * 2. `reapStaleExecutingIntents` — intents stuck in `executing` with no
 *    `executed_at` for longer than STALE_EXECUTING_TIMEOUT_MINUTES (2x+ the
 *    longest tool timeout, spec §8) → `failed` with `error_code:
 *    'execution_lost'`. Keys off `execution_started_at` (the timestamp the
 *    release worker CASes approved -> executing), COALESCE'd to `decided_at`
 *    for rows that predate the column or were never stamped — approval can
 *    lag execution start, so `decided_at` alone under-counts how long a row
 *    has actually been stuck executing. This does NOT use `recordActionIntentEvent`: its
 *    `outcome` enum only treats `rejected`/`expired`/`cancelled` as audit
 *    failures (see metrics.ts's `FAILURE_OUTCOMES`), so recording outcome
 *    `'executed'` would mis-file this as `result: 'success'`. Instead this
 *    writes the audit row directly (`action_intent.executed`, `result:
 *    'failure'`) — the exact fallback CLAUDE.md/the task brief calls for
 *    when an outcome doesn't fit the enum — and bumps the Prometheus counter
 *    separately via `recordActionIntentMetric` so `executed` totals still
 *    include this path.
 *
 * 3. `withdrawOverdueWispAuthorizations` (#12956 W03b) — `approved` Wisp
 *    attempts the policy decided, past their release lease, are withdrawn
 *    (`wisp_withdrawn:lease_expired`) under their operation lock.
 *
 * 4. `reapStaleExecutingWispIntents` (#12956 W02) — the stale-executing sweep
 *    for Wisp attempts, one transaction per operation lock. It ends with the
 *    late-failure pass (`revokeLateWispFailures`, W03b), which revokes the
 *    promotion of an operation whose unconfirmed attempt later got an accepted
 *    device failure.
 *
 * The pass then redacts expired unrevealed result secrets
 * (`redactExpiredUnrevealedSecrets`).
 *
 * Runs every 30 seconds (mirrors approvalExpiryReaper's cadence) inside
 * `withSystemDbAccessContext` — action_intents is org-scoped RLS (shape 1),
 * but expiry/stale-execution reaping is a system job.
 */

const QUEUE_NAME = 'intent-expiry-reaper';
const REAP_INTERVAL_MS = 30 * 1000; // every 30s
const MAX_REAP_PER_RUN = 500;
// >= 2x the longest tool execution timeout (spec §8) — comfortably beyond any
// legitimate in-flight execution, so a still-`executing` row this old means
// the release worker died mid-flight, not that the tool is merely slow.
const STALE_EXECUTING_TIMEOUT_MINUTES = 20;

type ReaperJobData = { type: 'reap-expired-intents'; queuedAt: string };

const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  if (typeof withSystem !== 'function') {
    throw new Error(
      '[IntentExpiryReaper] withSystemDbAccessContext not available — reaper cannot run without system DB access',
    );
  }
  return withSystem(fn);
};

/**
 * Detaches from any ambient DB context so the callback genuinely opens its own
 * transaction. Resolved off the module object for the same reason
 * `runWithSystemDbAccess` above is: the unit suite mocks `../db`, and a missing
 * export must fail loudly here rather than silently degrade into "ran inside
 * the caller's transaction after all" — which is precisely the failure this
 * helper exists to prevent (see its call site in reapStaleExecutingIntents).
 */
const runDetached = async <T>(fn: () => Promise<T>): Promise<T> => {
  const outside = dbModule.runOutsideDbContext;
  if (typeof outside !== 'function') {
    throw new Error(
      '[IntentExpiryReaper] runOutsideDbContext not available — refusing to write the operation '
      + 'result inside the reaper transaction (a swallowed failure there would silently roll the '
      + 'whole batch back)',
    );
  }
  return outside(fn);
};

/** TEST-ONLY seams of the Wisp passes. */
export interface IntentExpiryReaperTestHooks {
  /** Runs after a Wisp stale group read its bound commands and before it writes anything. */
  afterBoundRead?: (intentIds: string[]) => Promise<void> | void;
  /** The late-failure pass's page size (default MAX_REAP_PER_RUN). */
  lateFailurePageSize?: number;
}

let testHooks: IntentExpiryReaperTestHooks = {};

/** TEST-ONLY. Replaces the hooks; `{}` clears them. */
export function __setIntentExpiryReaperTestHooks(hooks: IntentExpiryReaperTestHooks): void {
  testHooks = hooks;
}

let reaperQueue: Queue<ReaperJobData> | null = null;
let reaperWorker: Worker<ReaperJobData> | null = null;

function getQueue(): Queue<ReaperJobData> {
  if (!reaperQueue) {
    reaperQueue = new Queue<ReaperJobData>(QUEUE_NAME, {
      connection: getBullMQConnection(),
    });
  }
  return reaperQueue;
}

type StaleExecutingIntentRow = {
  id: string;
  org_id: string;
  action_name: string;
  argument_digest: string;
  source: string;
  execution_started_at: Date | string | null;
  decided_at: Date | null;
  /** #5205 W04 (#5209): non-null iff this is an AI Operator task-linked intent. */
  task_id: string | null;
  /** Tool catalog W04 (#5219): non-null iff this is a flow-origin intent. */
  requesting_flow_run_id: string | null;
};

/**
 * Flips `pending_approval` intents past `approval_expires_at` and `approved`
 * intents past `release_by` (falling back to `expires_at` for legacy rows
 * with no lease stamped) to `expired`, expires their still-`pending` linked
 * approval rows, and writes one `action_intent.expired` audit event per
 * intent. Bounded to MAX_REAP_PER_RUN via a CTE so a backlog spike can't
 * lock the table for too long. Returns the number of intents transitioned.
 *
 * `approved` Wisp attempts the policy decided (`trigger_kind =
 * 'wisp_assessment'`, `decided_via = 'policy'`) are excluded: the Wisp
 * withdrawal (`withdrawOverdueWispAuthorizations`) owns them.
 */
export async function reapExpiredIntents(): Promise<number> {
  // #12956 W03b (plan B8, B19): an `approved` authorisation Wisp's policy
  // decided is not expired here: `withdrawOverdueWispAuthorizations` withdraws
  // it (`wisp_withdrawn:lease_expired`) under its operation lock.
  const transitioned = await db.execute<ExpiredIntentRow>(sql`
    WITH due AS (
      SELECT id
      FROM ${actionIntents}
      WHERE (
        ${actionIntents.status} = 'pending_approval'
        AND COALESCE(${actionIntents.approvalExpiresAt}, ${actionIntents.expiresAt}) < now()
      ) OR (
        ${actionIntents.status} = 'approved'
        AND COALESCE(${actionIntents.releaseBy}, ${actionIntents.expiresAt}) < now()
        AND NOT (${actionIntents.triggerKind} IS NOT DISTINCT FROM 'wisp_assessment'
                 AND ${actionIntents.decidedVia} IS NOT DISTINCT FROM 'policy')
      )
      ORDER BY CASE
        WHEN ${actionIntents.status} = 'pending_approval' THEN COALESCE(${actionIntents.approvalExpiresAt}, ${actionIntents.expiresAt})
        ELSE COALESCE(${actionIntents.releaseBy}, ${actionIntents.expiresAt})
      END ASC
      LIMIT ${MAX_REAP_PER_RUN}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE ${actionIntents} AS a
    SET status = 'expired'
    FROM due
    WHERE a.id = due.id
      AND a.status IN ('pending_approval', 'approved')
    RETURNING
      a.id,
      a.org_id,
      a.action_name,
      a.argument_digest,
      a.source,
      a.requested_by_user_id,
      a.expires_at,
      a.task_id,
      a.requesting_flow_run_id;
  `);

  const rows = extractRows<ExpiredIntentRow>(transitioned);
  if (rows.length === 0) {
    return 0;
  }

  // The approval-row expiry, outbox rows, wakes and audit events, shared with
  // the chat's own close-out (#12098) so both expiry writers leave the same
  // rows. Its database writes propagate on purpose: this whole pass runs in
  // ONE transaction (`runWithSystemDbAccess(reapExpiredIntents)`), and a
  // swallowed error there would silently roll the intent expiry back while
  // this pass still reported it. Failing the pass lets the next tick retry.
  await recordIntentExpiries(rows);

  if (rows.length === MAX_REAP_PER_RUN) {
    console.warn(`[IntentExpiryReaper] Hit ${MAX_REAP_PER_RUN}-item cap — backlog may be growing`);
  }

  return rows.length;
}

/**
 * Flips intents stuck in `executing` (no `executed_at`,
 * `COALESCE(execution_started_at, decided_at)` older than
 * STALE_EXECUTING_TIMEOUT_MINUTES) to `failed` with `error_code:
 * 'execution_lost'`. Writes an `action_intent.executed` audit event with
 * `result: 'failure'` directly (see file header for why this bypasses
 * `recordActionIntentEvent`). Returns the number of intents transitioned.
 *
 * #12956 W02: Wisp attempts (`trigger_kind = 'wisp_assessment'`) are left to
 * `reapStaleExecutingWispIntents`, which takes their per-operation lock before
 * its CAS and records the disposition. The job runs both.
 */
export async function reapStaleExecutingIntents(): Promise<number> {
  const transitioned = await db.execute<StaleExecutingIntentRow>(sql`
    WITH due AS (
      SELECT id
      FROM ${actionIntents}
      WHERE ${actionIntents.status} = 'executing'
        AND ${actionIntents.executedAt} IS NULL
        AND ${actionIntents.triggerKind} IS DISTINCT FROM 'wisp_assessment'
        AND COALESCE(${actionIntents.executionStartedAt}, ${actionIntents.decidedAt})
              < now() - (${STALE_EXECUTING_TIMEOUT_MINUTES} * interval '1 minute')
      ORDER BY COALESCE(${actionIntents.executionStartedAt}, ${actionIntents.decidedAt}) ASC
      LIMIT ${MAX_REAP_PER_RUN}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE ${actionIntents} AS a
    SET status = 'failed',
        error_code = 'execution_lost'
    FROM due
    WHERE a.id = due.id
      AND a.status = 'executing'
      AND a.executed_at IS NULL
    RETURNING
      a.id,
      a.org_id,
      a.action_name,
      a.argument_digest,
      a.source,
      a.execution_started_at,
      a.decided_at,
      a.task_id,
      a.requesting_flow_run_id;
  `);

  const rows = extractRows<StaleExecutingIntentRow>(transitioned);
  if (rows.length === 0) {
    return 0;
  }
  await recordExecutionLost(rows);
  return rows.length;
}

/** One Wisp stale-executing group (or one unkeyable row) a pass could not reap. */
export type WispStaleReapFailure = {
  /** `wisp-operation:<org>:<op key>`; null when the row's key could not be computed. */
  lockKey: string | null;
  orgId: string;
  intentIds: string[];
  error: unknown;
};

/**
 * Thrown by `reapStaleExecutingWispIntents` AFTER every group has had its turn,
 * when at least one group failed. Carries what the pass did reap, so the job can
 * still report it, and each failure, each already logged and sent to Sentry.
 */
export class WispStaleReapError extends AggregateError {
  readonly reaped: number;
  readonly failures: WispStaleReapFailure[];

  constructor(reaped: number, failures: WispStaleReapFailure[]) {
    super(
      failures.map((f) => f.error),
      `[IntentExpiryReaper] ${failures.length} Wisp stale-executing group(s) failed; ${reaped} intent(s) reaped`,
    );
    this.name = 'WispStaleReapError';
    this.reaped = reaped;
    this.failures = failures;
  }
}

function reportWispReapFailure(failure: WispStaleReapFailure): void {
  const where = failure.lockKey === null
    ? 'its operation key could not be computed'
    : `group ${failure.lockKey} failed`;
  const message = failure.error instanceof Error ? failure.error.message : String(failure.error);
  const report = new Error(
    `[IntentExpiryReaper] Wisp stale-executing reap skipped intent(s) ${failure.intentIds.join(', ')}: ${where}: ${message}`,
    { cause: failure.error },
  );
  console.error(report.message, failure.error);
  // The lock key and intent ids are in the log line above: Sentry's scrubber
  // replaces exception messages, so the event carries only the org tag. The
  // fingerprint keeps every such failure in one Sentry issue.
  captureException(report, undefined, { org_id: failure.orgId }, {
    fingerprint: ['intent-expiry-reaper', failure.lockKey === null ? 'wisp-stale-unkeyable' : 'wisp-stale-group-failed'],
  });
}

type StaleWispCandidateRow = {
  id: string;
  org_id: string;
  wisp_op_key: string | null;
  action_name: string;
  arguments: Record<string, unknown> | null;
};

/**
 * #12956 W02 (plan D4/D8, wave map C7): the stale-executing reaper for Wisp
 * attempts. The same staleness rule and failure side effects as
 * `reapStaleExecutingIntents`, with these differences:
 *
 * - a row whose bound command already holds an accepted device result is not
 *   reaped as lost: it is left out of the CAS and ended from that result
 *   (`completeBoundWispAttempt`), then reported;
 * - the late-failure pass (`revokeLateWispFailures`) runs after the group
 *   pass. It WAITS for the operation lock; the group pass only tries it;
 * - the candidates are grouped by their per-operation lock
 *   `wisp-operation:<org>:<op key>`, and each group is reaped in its OWN
 *   transaction: the lock first, then the CAS and its side effects, then
 *   commit. Taking the lock after the row locks would invert the release
 *   worker's order (lock, then CAS) and deadlock against it. A row written
 *   before W02 stored its op key is keyed from its immutable arguments by the
 *   same `canonicalPolicyKey`;
 * - the lock is TRIED, never waited for: an operation whose lock another
 *   transaction holds (a release in flight, an acknowledgement) is left for
 *   the next pass, so one busy operation never stalls another org's reap, and
 *   this pass never holds more than one operation lock at a time;
 * - `wisp_dispatch = 'indeterminate'` rides in the CAS's own UPDATE: the
 *   server gave up, which proves nothing about whether the command was sent.
 *
 * Opens its own transactions (`runDetached`), so it is called outside any
 * transaction it would otherwise join.
 *
 * A group that throws rolls back alone (its rows stay `executing` for the next
 * pass), is logged and reported with its lock key and intent ids, and the pass
 * goes on to the groups after it: the groups sort the same way every pass, so
 * stopping at the first failure would starve every operation behind it. A row
 * whose operation key cannot be computed is skipped and reported the same way.
 * When anything failed, the pass throws `WispStaleReapError` once every group
 * has had its turn.
 */
export async function reapStaleExecutingWispIntents(): Promise<number> {
  const candidates = await runWithSystemDbAccess(async () =>
    extractRows<StaleWispCandidateRow>(await db.execute<StaleWispCandidateRow>(sql`
      SELECT id, org_id, wisp_op_key, action_name, arguments
        FROM ${actionIntents}
       WHERE ${actionIntents.status} = 'executing'
         AND ${actionIntents.executedAt} IS NULL
         AND ${actionIntents.triggerKind} = 'wisp_assessment'
         AND COALESCE(${actionIntents.executionStartedAt}, ${actionIntents.decidedAt})
               < now() - (${STALE_EXECUTING_TIMEOUT_MINUTES} * interval '1 minute')
       ORDER BY COALESCE(${actionIntents.executionStartedAt}, ${actionIntents.decidedAt}) ASC
       LIMIT ${MAX_REAP_PER_RUN}
    `)));
  const failures: WispStaleReapFailure[] = [];
  const fail = (failure: WispStaleReapFailure) => {
    failures.push(failure);
    reportWispReapFailure(failure);
  };
  const reaped = candidates.length === 0 ? 0 : await reapWispCandidates(candidates, fail);
  // #12956 W03b (plan D7): the late-failure pass, in the same tick. A failure
  // of its read is reported like a group's and fails the pass at the end.
  try {
    await revokeLateWispFailures(fail);
  } catch (error) {
    fail({ lockKey: null, orgId: 'late-failure-pass', intentIds: [], error });
  }
  if (failures.length > 0) throw new WispStaleReapError(reaped, failures);
  return reaped;
}

async function reapWispCandidates(
  candidates: StaleWispCandidateRow[],
  fail: (failure: WispStaleReapFailure) => void,
): Promise<number> {
  // Loaded only when there is a Wisp row to reap: `canonicalPolicyKey` resolves
  // sub-operations through aiGuardrails, whose import graph this reaper does
  // not otherwise need.
  const { canonicalPolicyKey } = await import('../services/actionIntents/canonicalPolicyKey');
  const { wispOperationLockKey } = await import('../services/wisp/effectIdentity');
  const groups = new Map<string, { orgId: string; ids: string[] }>();
  for (const row of candidates) {
    let key: string;
    try {
      key = wispOperationLockKey(
        row.org_id,
        row.wisp_op_key ?? canonicalPolicyKey(row.action_name, row.arguments ?? {}),
      );
    } catch (error) {
      fail({ lockKey: null, orgId: row.org_id, intentIds: [row.id], error });
      continue;
    }
    const group = groups.get(key) ?? { orgId: row.org_id, ids: [] };
    group.ids.push(row.id);
    groups.set(key, group);
  }

  let reaped = 0;
  for (const [lockKey, { orgId, ids }] of [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    let settled: { reaped: number; accepted: string[]; ended: string[] };
    try {
      settled = await reapWispGroup(lockKey, ids);
    } catch (error) {
      fail({ lockKey, orgId, intentIds: ids, error });
      continue;
    }
    reaped += settled.reaped;
    // #12956 W03b (plan D12): each attempt this group recorded lost owes its
    // final report, written now that the group committed (never throws; the
    // reconciler retries). `completeBoundWispAttempt` reports its own.
    if (settled.ended.length > 0) {
      const { reportWispAttemptNow } = await import('../services/wisp/unattendedDelivery');
      for (const intentId of settled.ended) await reportWispAttemptNow(intentId);
    }
    // #12956 W03b (plan D7): a stale attempt whose bound command holds an
    // accepted device result ends through the release's own terminal tail,
    // after the group's transaction committed (the tail takes the operation
    // lock itself). Idempotent: a second run finds the row no longer executing.
    if (settled.accepted.length > 0) {
      const { completeBoundWispAttempt } = await import('../services/wisp/unattendedDelivery');
      for (const intentId of settled.accepted) {
        try {
          if (await completeBoundWispAttempt(intentId)) reaped += 1;
        } catch (error) {
          fail({ lockKey, orgId, intentIds: [intentId], error });
        }
      }
    }
  }
  if (candidates.length === MAX_REAP_PER_RUN) {
    console.warn(`[IntentExpiryReaper] Hit ${MAX_REAP_PER_RUN}-item cap on the Wisp stale-executing sweep — backlog may be growing`);
  }
  return reaped;
}

/**
 * One operation's stale Wisp rows, in their own transaction: try the operation
 * lock, then the CAS and its side effects. Returns `{ reaped, accepted, ended }`:
 * the count of rows failed `execution_lost`, the ids whose bound command holds
 * an accepted device result (left out of the CAS for the caller to complete),
 * and the ids of the rows failed. Zero/empty when the lock is busy.
 */
async function reapWispGroup(lockKey: string, ids: string[]): Promise<{ reaped: number; accepted: string[]; ended: string[] }> {
  return runDetached(() => runWithSystemDbAccess(async () => {
    const [lock] = extractRows<{ locked: boolean }>(await db.execute<{ locked: boolean }>(sql`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) AS locked
    `));
    if (!lock?.locked) return { reaped: 0, accepted: [], ended: [] };

    // #12956 W03b (plan D7): the bound command FIRST. An attempt whose command
    // holds an accepted device result (the one predicate,
    // `terminalCommandAgentStatus`) is not lost: it is left out of the CAS
    // below and ended from that result by the caller. Every other row, and
    // every row with no bound command, is reaped exactly as before.
    const allIds = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
    const bound = extractRows<{ id: string; status: string; result: unknown }>(await db.execute(sql`
      SELECT a.id, dc.status, dc.result
        FROM ${actionIntents} AS a
        JOIN device_commands dc ON dc.id = a.wisp_command_id
       WHERE a.id IN (${allIds})
         AND a.wisp_command_id IS NOT NULL
    `));
    const { terminalCommandAgentStatus } = await import('../services/commandQueue');
    const accepted = bound.filter((row) => terminalCommandAgentStatus(row) !== null).map((row) => row.id);
    await testHooks.afterBoundRead?.(ids);
    const acceptedSet = new Set(accepted);
    let lost = ids.filter((id) => !acceptedSet.has(id));
    if (lost.length === 0) return { reaped: 0, accepted, ended: [] };

    // Plan D7, B23: the commands of the rows about to be recorded lost are
    // read again under FOR SHARE, the lock the result ingest's terminal UPDATE
    // waits on, and held until this transaction ends. A device answer accepted
    // since the read above is seen here and the row is ended from it instead;
    // one accepted after this point lands after the write below.
    const recheckIds = sql.join(lost.map((id) => sql`${id}::uuid`), sql`, `);
    const rechecked = extractRows<{ id: string; status: string; result: unknown }>(await db.execute(sql`
      SELECT a.id, dc.status, dc.result
        FROM ${actionIntents} AS a
        JOIN device_commands dc ON dc.id = a.wisp_command_id
       WHERE a.id IN (${recheckIds})
         AND a.wisp_command_id IS NOT NULL
       FOR SHARE OF dc
    `));
    for (const row of rechecked) {
      if (terminalCommandAgentStatus(row) !== null && !acceptedSet.has(row.id)) {
        acceptedSet.add(row.id);
        accepted.push(row.id);
      }
    }
    lost = lost.filter((id) => !acceptedSet.has(id));
    if (lost.length === 0) return { reaped: 0, accepted, ended: [] };

    const lockedIds = sql.join(lost.map((id) => sql`${id}::uuid`), sql`, `);
    const transitioned = await db.execute<StaleExecutingIntentRow>(sql`
      WITH due AS (
        SELECT id
        FROM ${actionIntents}
        WHERE ${actionIntents.id} IN (${lockedIds})
          AND ${actionIntents.status} = 'executing'
          AND ${actionIntents.executedAt} IS NULL
          AND ${actionIntents.triggerKind} = 'wisp_assessment'
          AND COALESCE(${actionIntents.executionStartedAt}, ${actionIntents.decidedAt})
                < now() - (${STALE_EXECUTING_TIMEOUT_MINUTES} * interval '1 minute')
        FOR UPDATE SKIP LOCKED
      )
      UPDATE ${actionIntents} AS a
      SET status = 'failed',
          error_code = 'execution_lost',
          wisp_dispatch = 'indeterminate'
      FROM due
      WHERE a.id = due.id
        AND a.status = 'executing'
        AND a.executed_at IS NULL
      RETURNING
        a.id,
        a.org_id,
        a.action_name,
        a.argument_digest,
        a.source,
        a.execution_started_at,
        a.decided_at,
        a.task_id,
        a.requesting_flow_run_id;
    `);

    const rows = extractRows<StaleExecutingIntentRow>(transitioned);
    if (rows.length === 0) return { reaped: 0, accepted, ended: [] };
    await recordExecutionLost(rows);
    return { reaped: rows.length, accepted, ended: rows.map((row) => row.id) };
  }));
}

/**
 * #12956 W03b (plan D7 "Late failure pass"): a policy-authorised attempt
 * recorded `indeterminate` ("could not confirm") whose bound command now holds
 * an accepted `failed` result ends the operation's promotion
 * (`revokeWispPromotionForLateFailure`), whether or not someone acknowledged
 * the attempt. One short system transaction per operation, which WAITS for
 * the operation lock (the revoke must not be skipped because a release was in
 * flight), then revokes.
 *
 * The statement selects only what the revoke would act on: an accepted device
 * failure (`WISP_ACCEPTED_DEVICE_FAILURE_SQL`, so server outcomes never fill
 * the page) of an operation whose unrevoked promotion was in force when that
 * failure was accepted (`wispPromotionPredatesLateFailureSql`). A failure
 * already processed, or accepted before the current promotion was granted, is
 * not read again.
 */
async function revokeLateWispFailures(fail: (failure: WispStaleReapFailure) => void): Promise<void> {
  const { WISP_UNCONFIRMED_SQL } = await import('../services/wisp/operationSuspension');
  const {
    WISP_ACCEPTED_DEVICE_FAILURE_SQL,
    WISP_LATE_FAILURE_ACCEPTED_AT_SQL,
    wispPromotionPredatesLateFailureSql,
  } = await import('../services/wisp/wispCredit');
  const rows = await runWithSystemDbAccess(async () =>
    extractRows<{ id: string; org_id: string; wisp_op_key: string }>(await db.execute(sql`
      SELECT a.id, a.org_id, a.wisp_op_key
        FROM ${actionIntents} AS a
        JOIN device_commands dc ON dc.id = a.wisp_command_id
       WHERE ${WISP_UNCONFIRMED_SQL}
         AND a.status = 'failed'
         AND a.wisp_op_key IS NOT NULL
         AND a.wisp_command_id IS NOT NULL
         AND ${WISP_ACCEPTED_DEVICE_FAILURE_SQL}
         AND EXISTS (
           SELECT 1 FROM wisp_operation_promotions p
            WHERE p.org_id = a.org_id AND p.op_key = a.wisp_op_key AND p.revoked_at IS NULL
              AND ${wispPromotionPredatesLateFailureSql()})
       ORDER BY ${WISP_LATE_FAILURE_ACCEPTED_AT_SQL} ASC, a.id ASC
       LIMIT ${testHooks.lateFailurePageSize ?? MAX_REAP_PER_RUN}
    `)));
  if (rows.length === 0) return;
  const { wispOperationLockKey } = await import('../services/wisp/effectIdentity');
  const { revokeWispPromotionForLateFailure } = await import('../services/wisp/promotions');
  const groups = new Map<string, { orgId: string; opKey: string; ids: string[] }>();
  for (const row of rows) {
    const key = wispOperationLockKey(row.org_id, row.wisp_op_key);
    const group = groups.get(key) ?? { orgId: row.org_id, opKey: row.wisp_op_key, ids: [] };
    group.ids.push(row.id);
    groups.set(key, group);
  }
  for (const [lockKey, { orgId, opKey, ids }] of [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    try {
      await runDetached(() => runWithSystemDbAccess(async () => {
        await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
        for (const intentId of ids) {
          await revokeWispPromotionForLateFailure({ orgId, opKey, intentId });
        }
      }));
      // D12: a late failure owes its follow-up report (written only when owed).
      const { reportWispAttemptNow } = await import('../services/wisp/unattendedDelivery');
      for (const intentId of ids) await reportWispAttemptNow(intentId);
    } catch (error) {
      fail({ lockKey, orgId, intentIds: ids, error });
    }
  }
}

type OverdueWispAuthorizationRow = StaleWispCandidateRow;

/**
 * #12956 W03b (plan B8, B19; D6): an authorisation Wisp's policy decided
 * (`decided_via = 'policy'` on a `wisp_assessment` row) that is still
 * `approved` and unbound when its release lease (`release_by`, the database's
 * clock) has passed is WITHDRAWN, `wisp_withdrawn:lease_expired`, exactly as
 * the claim withdraws it (`withdrawWispAttempt`, which also writes the
 * terminal outbox row), never expired by the generic sweep, which skips these
 * rows. Grouped by operation, one transaction per operation: the operation
 * lock first (tried, like the stale pass; a busy operation is left for the
 * next pass, and a claim holding it withdraws the row itself), then the row,
 * re-checked under its own lock. A release job delivered later finds nothing
 * approved and sends nothing. Opens its own transactions.
 */
export async function withdrawOverdueWispAuthorizations(): Promise<number> {
  const candidates = await runWithSystemDbAccess(async () =>
    extractRows<OverdueWispAuthorizationRow>(await db.execute<OverdueWispAuthorizationRow>(sql`
      SELECT id, org_id, wisp_op_key, action_name, arguments
        FROM ${actionIntents}
       WHERE ${actionIntents.status} = 'approved'
         AND ${actionIntents.triggerKind} = 'wisp_assessment'
         AND ${actionIntents.decidedVia} = 'policy'
         AND ${actionIntents.wispCommandId} IS NULL
         AND ${actionIntents.releaseBy} <= clock_timestamp()
       ORDER BY ${actionIntents.releaseBy} ASC
       LIMIT ${MAX_REAP_PER_RUN}
    `)));
  if (candidates.length === 0) return 0;

  const { canonicalPolicyKey } = await import('../services/actionIntents/canonicalPolicyKey');
  const { wispOperationLockKey } = await import('../services/wisp/effectIdentity');
  const { reportWispAttemptNow, withdrawWispAttempt } = await import('../services/wisp/unattendedDelivery');
  const failures: WispStaleReapFailure[] = [];
  const fail = (failure: WispStaleReapFailure) => {
    failures.push(failure);
    reportWispReapFailure(failure);
  };
  const groups = new Map<string, { orgId: string; ids: string[] }>();
  for (const row of candidates) {
    let key: string;
    try {
      key = wispOperationLockKey(row.org_id, row.wisp_op_key ?? canonicalPolicyKey(row.action_name, row.arguments ?? {}));
    } catch (error) {
      fail({ lockKey: null, orgId: row.org_id, intentIds: [row.id], error });
      continue;
    }
    const group = groups.get(key) ?? { orgId: row.org_id, ids: [] };
    group.ids.push(row.id);
    groups.set(key, group);
  }

  let withdrawn = 0;
  for (const [lockKey, { orgId, ids }] of [...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    try {
      const moved = await runDetached(() => runWithSystemDbAccess(async () => {
        const [lock] = extractRows<{ locked: boolean }>(await db.execute<{ locked: boolean }>(sql`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) AS locked
        `));
        const movedIds: string[] = [];
        if (!lock?.locked) return movedIds;
        for (const id of ids) {
          const [due] = extractRows<{ id: string }>(await db.execute<{ id: string }>(sql`
            SELECT id FROM ${actionIntents}
             WHERE ${actionIntents.id} = ${id}
               AND ${actionIntents.status} = 'approved'
               AND ${actionIntents.decidedVia} = 'policy'
               AND ${actionIntents.wispCommandId} IS NULL
               AND ${actionIntents.releaseBy} <= clock_timestamp()
             FOR UPDATE
          `));
          if (!due) continue;
          if (await withdrawWispAttempt({ id, orgId }, 'lease_expired')) movedIds.push(id);
        }
        return movedIds;
      }));
      withdrawn += moved.length;
      // D12: each withdrawal owes its final report, now that it committed.
      for (const id of moved) await reportWispAttemptNow(id);
    } catch (error) {
      fail({ lockKey, orgId, intentIds: ids, error });
    }
  }
  if (failures.length > 0) throw new WispStaleReapError(withdrawn, failures);
  return withdrawn;
}

/**
 * Everything a stale-executing reap owes after its CAS, in the same
 * transaction: the outbox row, the MCP ledger row, the task outbox, the flow
 * wake, the audit event and the operation result. Shared by both passes.
 */
async function recordExecutionLost(rows: StaleExecutingIntentRow[]): Promise<void> {

  // #5205 W05 (#5210), baseline C18: this writer terminalizes intents to
  // `failed` but published NOTHING — the two writers baseline §3.2 calls out
  // as the concrete gap. Same transaction as the CTE UPDATE above (this whole
  // function runs inside ONE Postgres transaction via `runWithSystemDbAccess`
  // — see reapExpiredIntents's header for why a failure here must propagate,
  // not be swallowed: a swallowed error here would leave the CAS committed
  // with no outbox row, exactly the strand this migration exists to close).
  await db.insert(intentOutbox).values(
    rows.map((row) => ({
      intentId: row.id,
      eventType: 'intent_failed' as const,
      payload: { intentId: row.id, orgId: row.org_id },
    })),
  );
  // B-W04 (#6158, D-B29): an MCP-origin release opened an `executing` Tier-3
  // ledger row (ai_tool_executions.intent_id) before dispatch; the intent is
  // now `failed: execution_lost`, so that row must not stay `executing`
  // forever. Same transaction. Only MCP-origin releases set intent_id.
  await db.execute(sql`
    UPDATE ${aiToolExecutions}
    SET status = 'failed',
        error_message = 'execution_lost',
        completed_at = now()
    WHERE ${aiToolExecutions.status} = 'executing'
      AND ${inArray(aiToolExecutions.intentId, rows.map((row) => row.id))}
  `);
  for (const row of rows) {
    if (row.task_id) {
      await enqueueTaskOutbox(db, {
        orgId: row.org_id,
        taskId: row.task_id,
        sourceKind: 'intent',
        sourceId: row.id,
        transitionSeq: INTENT_TERMINAL_OUTBOX_TRANSITION_SEQ.intent_failed,
      });
    }
    // Tool catalog W04 (#5219): execution_lost on a flow intent — the runner
    // maps it to an `unknown_outcome` step (Decision 5). Same transaction.
    if (row.requesting_flow_run_id) scheduleFlowRunWake(row.requesting_flow_run_id);
  }

  const requestLike = requestLikeFromSnapshot({});
  for (const row of rows) {
    try {
      writeAuditEvent(requestLike, {
        orgId: row.org_id,
        action: 'action_intent.executed',
        resourceType: 'action_intent',
        resourceId: row.id,
        actorType: 'system',
        actorId: null,
        result: 'failure',
        details: {
          actionName: row.action_name,
          argumentDigest: row.argument_digest,
          source: row.source,
          errorCode: 'execution_lost',
          executionStartedAt:
            row.execution_started_at instanceof Date
              ? row.execution_started_at.toISOString()
              : row.execution_started_at,
          decidedAt: row.decided_at instanceof Date ? row.decided_at.toISOString() : row.decided_at,
          staleExecutingTimeoutMinutes: STALE_EXECUTING_TIMEOUT_MINUTES,
        },
      });
      recordActionIntentMetric(row.source as ActionIntentSource, row.action_name, 'executed');
    } catch (err) {
      console.error('[IntentExpiryReaper] Failed to write stale-executing audit event:', err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }

    // #5205 W04 (#5209): `failed:execution_lost` on the intent means THIS
    // SERVER gave up after 20 minutes. It does NOT mean the effect failed — the
    // device command reaps at 5 minutes but stays open to a genuine late agent
    // result (`commandAcceptsAgentResultCondition`), so the operation records
    // `unknown`, never `failed`, and W06 reconciles it from the execution
    // reference. Writing `failed` here would assert a non-effect the system
    // cannot prove, which spec §7.3 forbids ("must never display 'nothing
    // happened' if a change may still finish").
    //
    // `recordOperationResult` is rank-ordered, so this `unknown` cannot clobber
    // a definite outcome the release worker already recorded, and a definite
    // outcome arriving afterwards still overwrites this one.
    //
    // `runDetached` (runOutsideDbContext) is LOAD-BEARING, not tidiness. This function runs
    // inside `runWithSystemDbAccess`, i.e. inside ONE Postgres transaction that
    // also carries the CTE UPDATE above. `withSystemDbAccessContext` is a
    // PASSTHROUGH when a context is already active (db/index.ts's "refuses to
    // nest"), so without this wrapper `recordOperationResult` would join that
    // transaction — and `runOperationWrite` SWALLOWS write failures by design.
    // A swallowed error inside a shared transaction is exactly the trap this
    // file's own `reapExpiredIntents` header documents: the backend is left in
    // 25P02, every later statement fails, and the final COMMIT is silently
    // converted to ROLLBACK without raising. The batch's `failed:execution_lost`
    // transitions would be discarded while the caller still logged a success
    // count, leaving those intents stuck in `executing` forever.
    //
    // Detaching gives the operation write its own transaction, which is also
    // what the result contract wants: it must never be gated on the intent's
    // status CAS (baseline §4). It costs a second pooled connection held
    // briefly alongside this one — acceptable in a single background reaper
    // lane, and not the request path the double-hold warning is about.
    if (row.task_id) {
      await runDetached(() =>
        recordOperationResult({
          intentId: row.id,
          resultState: 'unknown',
          result: {
            errorCode: 'execution_lost',
            staleExecutingTimeoutMinutes: STALE_EXECUTING_TIMEOUT_MINUTES,
          },
        }),
      );
    }
  }

  if (rows.length === MAX_REAP_PER_RUN) {
    console.warn(`[IntentExpiryReaper] Hit ${MAX_REAP_PER_RUN}-item cap on stale-executing sweep — backlog may be growing`);
  }
}

/**
 * Redact un-revealed reset-password secrets past the reveal window so no
 * ciphertext (or legacy plaintext) outlives REVEAL_WINDOW_DAYS at rest.
 * Counterpart of the reveal endpoint's lazy redaction; count-only logging.
 */
export async function redactExpiredUnrevealedSecrets(): Promise<number> {
  const res = await db.execute<{ id: string }>(sql`
    UPDATE ${actionIntents}
    SET result = (result - 'temporaryPasswordEnc' - 'temporaryPassword')
                 || jsonb_build_object('temporaryPasswordExpired', true)
    WHERE ${actionIntents.status} = 'completed'
      AND ${actionIntents.result} ?| array['temporaryPasswordEnc', 'temporaryPassword']
      AND ${actionIntents.executedAt} < now() - make_interval(days => ${REVEAL_WINDOW_DAYS})
    RETURNING ${actionIntents.id} AS id;
  `);
  const rows = extractRows<{ id: string }>(res);
  if (rows.length > 0) {
    console.log(
      `[IntentExpiryReaper] Redacted ${rows.length} expired un-revealed temp password(s)`,
    );
  }
  return rows.length;
}

/**
 * One reaper pass. The general sweeps run first, as before: a failure there
 * fails the pass. A failure of the Wisp sweep is held until the secret
 * redaction has run, so a Wisp operation that keeps failing never leaves
 * expired secrets at rest; the pass then throws it, so the job is marked failed.
 */
export async function runIntentExpiryReaperPass(): Promise<{ expired: number; staleFailed: number; secretsRedacted: number }> {
  try {
    const expired = await runWithSystemDbAccess(reapExpiredIntents);
    let staleFailed = await runWithSystemDbAccess(reapStaleExecutingIntents);
    // Wisp attempts in their own pass, one transaction per operation: it
    // tries each operation's lock before any row lock (#12956 W02).
    let wispFailure: { error: unknown } | null = null;
    let wispWithdrawn = 0;
    try {
      wispWithdrawn = await withdrawOverdueWispAuthorizations();
    } catch (error) {
      if (error instanceof WispStaleReapError) wispWithdrawn = error.reaped;
      wispFailure = { error };
    }
    try {
      staleFailed += await reapStaleExecutingWispIntents();
    } catch (error) {
      if (error instanceof WispStaleReapError) staleFailed += error.reaped;
      wispFailure ??= { error };
    }
    const secretsRedacted = await runWithSystemDbAccess(redactExpiredUnrevealedSecrets);
    if (expired > 0 || staleFailed > 0 || wispWithdrawn > 0) {
      console.log(
        `[IntentExpiryReaper] Expired ${expired} intent(s), withdrew ${wispWithdrawn} overdue Wisp authorisation(s), `
        + `failed ${staleFailed} stale-executing intent(s)`,
      );
    }
    if (wispFailure) throw wispFailure.error;
    return { expired, staleFailed, secretsRedacted };
  } catch (err) {
    console.error('[IntentExpiryReaper] Run failed:', err);
    // Each Wisp group failure was reported where it happened, with its context.
    if (!(err instanceof WispStaleReapError)) {
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
    throw err;
  }
}

function createWorker(): Worker<ReaperJobData> {
  return new Worker<ReaperJobData>(
    QUEUE_NAME,
    async (_job: Job<ReaperJobData>) => runIntentExpiryReaperPass(),
    {
      connection: getBullMQConnection(),
      concurrency: 1,
    },
  );
}

async function scheduleRepeatableJob(): Promise<void> {
  const queue = getQueue();

  const repeatables = await queue.getRepeatableJobs();
  for (const job of repeatables) {
    if (job.name === 'reap-expired-intents') {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    'reap-expired-intents',
    { type: 'reap-expired-intents', queuedAt: new Date().toISOString() },
    {
      jobId: 'intent-expiry-reaper',
      repeat: { every: REAP_INTERVAL_MS },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 200 },
    },
  );
}

export async function initializeIntentExpiryReaper(): Promise<void> {
  if (reaperWorker) return;

  reaperWorker = createWorker();
  attachWorkerObservability(reaperWorker, 'intentExpiryReaper');
  reaperWorker.on('error', (error) => {
    console.error('[IntentExpiryReaper] Worker error:', error);
    captureException(error);
  });
  reaperWorker.on('failed', (job, error) => {
    console.error(`[IntentExpiryReaper] Job ${job?.id} failed:`, error);
    captureException(error);
  });

  try {
    await scheduleRepeatableJob();
  } catch (err) {
    await reaperWorker.close();
    reaperWorker = null;
    throw err;
  }

  console.log('[IntentExpiryReaper] Initialized');
}

export async function shutdownIntentExpiryReaper(): Promise<void> {
  const worker = reaperWorker;
  const queue = reaperQueue;
  reaperWorker = null;
  reaperQueue = null;

  if (worker) {
    try {
      await worker.close();
    } catch (err) {
      console.error('[IntentExpiryReaper] Error closing worker:', err);
    }
  }
  if (queue) {
    try {
      await queue.close();
    } catch (err) {
      console.error('[IntentExpiryReaper] Error closing queue:', err);
    }
  }
}
