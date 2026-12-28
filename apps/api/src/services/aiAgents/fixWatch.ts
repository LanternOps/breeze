// apps/api/src/services/aiAgents/fixWatch.ts
/**
 * Wave 6 PR 2 (#3828), Task 3 — the fix-held watch's DB-side logic.
 *
 * After an act-lane remediation VERIFIES (`actVerify.ts`'s `verification:
 * 'passed'`), this module watches whether the alert that triggered the run
 * recovers, and — if it does — whether it recurs within `FIX_HOLD_MINUTES`.
 * The watch NEVER mutates the run's own outcome or status; it is a purely
 * observational, additive record (self-review note in the plan doc).
 *
 * Deliberately BullMQ-free, same reasoning as `runFinishedNotify.ts`: it is
 * imported by `runLoop.ts` (via `jobs/fixWatchWorker.ts`'s `scheduleFixWatch`,
 * see that file's header for why the enqueue side lives there instead), and
 * `runLoop.ts`'s own header keeps BullMQ out of its module graph so its
 * guardrail-hook tests don't have to stub Redis. `jobs/fixWatchWorker.ts` owns
 * the Queue/Worker plumbing and calls the phase functions below; this module
 * has no import of that file (or of `runLoop.ts`), so there is no cycle.
 *
 * Absence of recurrence is `held_qualified`, never an unconditional "held" —
 * alert dedupe/cooldown can suppress a would-be recurrence row, so silence is
 * evidence of nothing (wave-6 quorum, 2026-08-28). A `dismissed` alert can
 * never establish recovery (a human dismissing an alert is not the same as
 * the underlying condition clearing) — it cancels the watch instead.
 */
import { and, asc, desc, eq, getTableColumns, gt, isNull, lt, sql } from 'drizzle-orm';
import type { AgentRunVerdict, AiAgentMode, AiSweepKind } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { createSourcedAlert } from '../alertService';
import { inSystemDbContext, readAlertRecovery, windowElapsed } from '../outcomeProbes';
// Direct module imports, not the schema barrel — same reasoning as
// agentCircuit.ts/runService.ts: this sits on the run-finish path, and the
// barrel would drag every partial-mock unit test of that path into stubbing
// the whole schema surface.
import {
  aiAgentFixWatches,
  type AiAgentFixWatch,
  type NewAiAgentFixWatch,
} from '../../db/schema/aiAgentFixWatches';
import { alerts } from '../../db/schema/alerts';
import { aiAgents, aiAgentRuns } from '../../db/schema/aiAgents';
import { organizations } from '../../db/schema/orgs';
import { createNotification } from '../userNotifications';
import { captureException } from '../sentry';
import { resolveRecipientUserIds } from './recipients';
import { insertOpEvidence, watchEvidenceSourceId } from './opEvidence';
import { probeSweepSubject } from './sweepSubjectProbe';
import {
  demoteSupervisedKey,
  notifyDemotion,
  type NotifyDemotionInput,
} from './supervisedKeyDemote';
import {
  decideWispPhase1,
  decideWispPhase2,
  loadWispWatchTarget,
  lockWispOperation,
  readWispPhase1Evidence,
  readWispPhase2Evidence,
  stampWispVerdict,
  wispVerdictForWatchState,
  type WispWatchTarget,
} from '../wisp/serviceVerification';

// The worker re-delays a Wisp phase-2 job that ran before this margin had
// passed (`fixWatchWorker.ts`); exported from here so the worker's imports
// stay on this module.
export { WISP_VERDICT_SETTLE_SECONDS } from '../wisp/serviceVerification';

/**
 * v1 watch windows are CONSTANTS (plan header) — configurability needs the
 * quorum's own merge-semantics design (OR/max across org+partner-wide
 * policies, not tighten-only min) and is deliberately deferred.
 */
export const FIX_HOLD_MINUTES = 60;
export const RECOVERY_TIMEOUT_HOURS = 24;

/**
 * The minimal shape `isFixWatchEligible`/`createFixWatchRow` need from a
 * finished run. Deliberately NOT imported from `runLoop.ts` (its `RunRow`) —
 * that would pull this module into `runLoop.ts`'s import graph the wrong
 * direction. `AiAgentMode` itself is a leaf type from `@breeze/shared`, so
 * importing it here creates no cycle.
 */
export interface FinishedRunForWatch {
  id: string;
  orgId: string;
  agentId: string;
  alertId: string | null;
  modeAtStart: Exclude<AiAgentMode, 'off'>;
}

/**
 * The minimal shape of `AgentRunOutcome` this module needs — structurally
 * compatible with `runLoop.ts`'s real `OutcomeExecutedAction[]` without
 * importing that type (same "no cycle" reasoning as `FinishedRunForWatch`).
 * `AgentRunVerdict` itself is a leaf type from `@breeze/shared` (same as
 * `AiAgentMode` above), so importing it creates no cycle either.
 */
export interface FixWatchOutcomeInput {
  executedActions: ReadonlyArray<{
    verification?: 'passed' | 'failed' | 'inconclusive' | 'skipped';
    execution?: 'succeeded' | 'failed' | 'timeout' | 'unknown';
    /**
     * The manifest op key of this execution (`manage_services.restart` — a
     * DOT key, unlike an intent's colon key). Snapshotted onto the watch row
     * (P2-5, #4192) so the phase-2 verdict knows which operations its
     * `recurred` / `held_qualified` outcome grades, without re-reading a run
     * outcome that may have been pruned by then. Structurally compatible with
     * `runLoop.ts`'s `OutcomeExecutedAction.actOpKey`; absent on every
     * pre-Part-B (non-act) execution.
     */
    actOpKey?: string;
  }>;
  /**
   * The run's own rollup verdict (`computeRunVerdict`, runLoop.ts). LOCKED:
   * "act-lane clean runs only" — a mixed run whose overall verdict is
   * `needs_attention` is not clean even when one individual action happened
   * to read back `verification: 'passed'` (that's exactly the "one clean,
   * one dirty" case `computeRunVerdict` itself rejects). Optional only for
   * structural-compatibility symmetry with the other fields here; the real
   * caller (`runLoop.ts`'s `finishRun`) always has it set by the time it
   * calls `scheduleFixWatch` (`outcome.runVerdict = computeRunVerdict(outcome)`
   * runs before every terminal branch).
   */
  runVerdict?: AgentRunVerdict;
}

/**
 * Eligibility (plan, Task 3): the triggering alert is known, the run went
 * through the act lane (`modeAtStart === 'act'` — a policy-decided run never
 * sets this, so it is excluded until it gains its own post-execution
 * verification, per the plan's deferral note), the run's own rollup verdict
 * is not `needs_attention`, and at least one act execution both DISPATCHED
 * cleanly (`execution: 'succeeded'`) and VERIFIED clean
 * (`verification: 'passed'`) — mirroring `computeRunVerdict`'s own rule that
 * a dispatch which itself failed/timed out/is unknown is not "clean" even
 * when its read-back reports 'passed'. Anything short of that is not what a
 * fix-held watch is for — that is `actVerify.ts`'s own rule-less attention
 * alert's job, immediately, not 60 minutes from now.
 */
export function isFixWatchEligible(run: FinishedRunForWatch, outcome: FixWatchOutcomeInput): boolean {
  if (!run.alertId) return false;
  if (run.modeAtStart !== 'act') return false;
  if (outcome.runVerdict === 'needs_attention') return false;
  return outcome.executedActions.some(
    (action) => action.verification === 'passed' && action.execution === 'succeeded',
  );
}

/**
 * Inserts the watch row for an eligible run, denormalizing `rule_id` /
 * `device_id` / `config_item_name` from the TRIGGERING ALERT ROW (not the
 * run's own `device_id`, which can be null for a non-device-scoped trigger) —
 * per the plan's Task 3 spec. Returns the new watch id, or `null` when the
 * run is ineligible, the triggering alert can no longer be read (deleted, or
 * moved to another org), the run's org has no resolvable partner, or a watch
 * for this run already exists (`ai_agent_fix_watches_run_id_uq` —
 * `onConflictDoNothing` makes a duplicate call idempotent rather than a
 * thrown 23505).
 */
export async function createFixWatchRow(
  run: FinishedRunForWatch,
  outcome: FixWatchOutcomeInput,
): Promise<string | null> {
  if (!isFixWatchEligible(run, outcome)) return null;
  const alertId = run.alertId as string;

  return inSystemDbContext(async () => {
    const anchor = await loadWatchAnchor({ orgId: run.orgId, alertId, logContext: { runId: run.id } });
    if (!anchor) return null;

    const [watch] = await insertFixWatchRowQuery({
      orgId: run.orgId,
      partnerId: anchor.partnerId,
      agentId: run.agentId,
      runId: run.id,
      alertId,
      ruleId: anchor.ruleId,
      deviceId: anchor.deviceId,
      configItemName: anchor.configItemName,
      state: 'pending',
      sourceKind: 'act_run',
      opKeys: snapshotActOpKeys(outcome),
    });

    return watch?.id ?? null;
  });
}

/**
 * The op keys this run's executions are about to be graded on, de-duplicated
 * and in first-seen order (P2-5, #4192). Every executed action contributes,
 * not just the verified ones: the watch's verdict is about the ALERT the run
 * as a whole was trying to fix, and Task 6 writes one evidence row per key.
 * Duplicates would collide on `watchEvidenceSourceId(watchId, key)` and be
 * absorbed by ON CONFLICT DO NOTHING anyway — dropping them here keeps the
 * stored array honest about what it means. A pre-Part-B run (no act keys at
 * all) snapshots `[]`, which Task 6 reads as "nothing to grade".
 */
function snapshotActOpKeys(outcome: FixWatchOutcomeInput): string[] {
  const keys = new Set<string>();
  for (const action of outcome.executedActions) {
    if (action.actOpKey) keys.add(action.actOpKey);
  }
  return [...keys];
}

/**
 * The statement executor. Defaults to the ambient `db`, but a caller inside a
 * SAVEPOINT (`intentReleaseWorker.ts`'s terminalization) MUST thread the
 * savepoint's own executor: postgres-js records the first failed query of a
 * scope in that scope's `uncaughtError` and rethrows it when the scope ends
 * EVEN IF the caller caught the rejection, so a statement issued through the
 * ambient proxy would abort the OUTER transaction — here, a terminal CAS for
 * an action that already ran. Same contract, same reason, as
 * `insertOpEvidence`'s second parameter.
 */
export type WatchDatabase = Pick<typeof db, 'select' | 'insert'>;

/**
 * The triggering alert's denormalized identity plus the org's partner — the
 * two reads both watch constructors need, in the caller's ambient
 * transaction. Returns null (already logged) when either is unusable, which
 * is a skipped watch, never a thrown error: a watch is observational, and
 * losing one must not fail the run or the release that asked for it.
 */
async function loadWatchAnchor(
  input: { orgId: string; alertId: string; logContext: Record<string, unknown> },
  database: WatchDatabase = db,
): Promise<{ ruleId: string | null; deviceId: string; configItemName: string | null; partnerId: string } | null> {
  const [alertRow] = await database
    .select({ ruleId: alerts.ruleId, deviceId: alerts.deviceId, configItemName: alerts.configItemName })
    .from(alerts)
    .where(and(eq(alerts.id, input.alertId), eq(alerts.orgId, input.orgId)))
    .limit(1);
  if (!alertRow) {
    console.warn('[fixWatch] triggering alert is not (or no longer) in the run org — skipping watch', {
      ...input.logContext, orgId: input.orgId, alertId: input.alertId,
    });
    return null;
  }

  const deviceId = alertRow.deviceId;
  if (deviceId === null) {
    console.warn('[fixWatch] triggering alert has no device — skipping watch', {
      ...input.logContext, orgId: input.orgId, alertId: input.alertId, reason: 'alert_has_no_device',
    });
    return null;
  }

  const [org] = await database
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, input.orgId))
    .limit(1);
  if (!org?.partnerId) {
    console.warn('[fixWatch] run org has no resolvable partner — skipping watch', {
      ...input.logContext, orgId: input.orgId,
    });
    return null;
  }

  return { ...alertRow, deviceId, partnerId: org.partnerId };
}

/**
 * The act-run watch insert, unexecuted — exported so its ON CONFLICT clause
 * (the thing that absorbs a duplicate `finishRun`) can be asserted as
 * compiled SQL rather than against a mocked builder. `run_id`'s UNIQUE became
 * PARTIAL in `2026-10-01-100000-ai-agents-graduation-evidence.sql` (`WHERE
 * source_kind = 'act_run'`, since one run may now also spawn N intent
 * watches), and Postgres cannot infer a partial unique index as the arbiter
 * unless the statement repeats its predicate — without it this is a runtime
 * 42P10 on exactly the redelivery the clause exists for.
 */
export function insertFixWatchRowQuery(values: NewAiAgentFixWatch, database: WatchDatabase = db) {
  return database
    .insert(aiAgentFixWatches)
    .values(values)
    .onConflictDoNothing({
      target: aiAgentFixWatches.runId,
      where: sql`${aiAgentFixWatches.sourceKind} = 'act_run'`,
    })
    .returning({ id: aiAgentFixWatches.id });
}

/** The intent-anchored sibling. Arbitrates on the partial `intent_id` UNIQUE,
 *  never on `run_id` — N independently-released intents legitimately share
 *  one run (#4206). Same predicate-repetition requirement as above. */
export function insertIntentFixWatchRowQuery(values: NewAiAgentFixWatch, database: WatchDatabase = db) {
  return database
    .insert(aiAgentFixWatches)
    .values(values)
    .onConflictDoNothing({
      target: aiAgentFixWatches.intentId,
      where: sql`${aiAgentFixWatches.intentId} is not null`,
    })
    .returning({ id: aiAgentFixWatches.id });
}

/** Everything an intent-anchored watch needs from a just-released intent. */
export interface IntentForWatch {
  intentId: string;
  orgId: string;
  runId: string;
  agentId: string;
  alertId: string;
  /** The colon key `canonicalPolicyKey` resolved for this intent. */
  opKey: string;
}

/**
 * Sibling of `createFixWatchRow` for a released ACTION INTENT rather than an
 * act-mode run (P2-5, #4192 — closes #4206). `createFixWatchRow` rejects
 * anything but an act-mode, execution-succeeded, verification-passed RUN
 * (`isFixWatchEligible`) and cannot be reused: a released intent has no
 * manifest execution and no `actVerify` read-back, and N intents from one run
 * each need their OWN verification episode instead of sharing one run-unique
 * watch.
 *
 * Reuses the same denormalisation (`rule_id` / `device_id` /
 * `config_item_name` off the TRIGGERING ALERT ROW, read predicated by BOTH id
 * and org) and the same partner resolution, and JOINS the caller's ambient
 * system transaction so the watch row commits with the terminal CAS that
 * released the intent.
 *
 * Returns null ONLY when no watch row exists for this intent afterwards — the
 * alert is unreadable in this org, or the org has no resolvable partner. A
 * conflict on the partial `intent_id` UNIQUE returns the EXISTING row's id,
 * because the caller reads null as "nothing will ever verify this operation"
 * and credits it `verified` on the spot; saying null while a live watch is
 * about to render a verdict would write a premature, immutable ledger row.
 */
export async function createIntentFixWatchRow(
  input: IntentForWatch,
  database: WatchDatabase = db,
): Promise<string | null> {
  return inSystemDbContext(async () => {
    const anchor = await loadWatchAnchor(
      { orgId: input.orgId, alertId: input.alertId, logContext: { intentId: input.intentId, runId: input.runId } },
      database,
    );
    if (!anchor) return null;

    const [watch] = await insertIntentFixWatchRowQuery({
      orgId: input.orgId,
      partnerId: anchor.partnerId,
      agentId: input.agentId,
      runId: input.runId,
      intentId: input.intentId,
      alertId: input.alertId,
      ruleId: anchor.ruleId,
      deviceId: anchor.deviceId,
      configItemName: anchor.configItemName,
      state: 'pending',
      sourceKind: 'intent',
      opKeys: [input.opKey],
    }, database);
    if (watch) return watch.id;

    // ON CONFLICT DO NOTHING returned no row: a watch for this intent already
    // exists (only a redelivery that also re-won a terminal CAS can get here,
    // which the release guard makes unreachable in practice). Report ITS id
    // so the null contract above stays literally true.
    const [existing] = await database
      .select({ id: aiAgentFixWatches.id })
      .from(aiAgentFixWatches)
      .where(and(eq(aiAgentFixWatches.intentId, input.intentId), eq(aiAgentFixWatches.orgId, input.orgId)))
      .limit(1);
    return existing?.id ?? null;
  });
}

/** Everything a SUBJECT-anchored watch needs from a just-released
 *  sweep-minted intent (#5751 W02, #5753). */
export interface SweepIntentForWatch {
  intentId: string;
  orgId: string;
  runId: string;
  agentId: string;
  /** The INTENT's `scope_device_id`. A sweep run is device-less by
   *  construction, so the run's own `device_id` is null and must never be
   *  consulted here. */
  deviceId: string;
  subjectKind: AiSweepKind;
  subjectKey: string;
  /** The colon key `canonicalPolicyKey` resolved for this intent. */
  opKey: string;
}

/**
 * The ALERT-LESS sibling of `createIntentFixWatchRow` (#5751 W02, #5753).
 *
 * A sweep run carries no triggering alert, so `loadWatchAnchor` — which reads
 * `rule_id` / `device_id` / `config_item_name` off the alert row — returns
 * null for every sweep intent, and the alert sibling could therefore never
 * open a watch for one. That is the whole reason `watchReleasedIntent` used to
 * fall through to an unconditional `verified` credit for the entire sweep
 * lane. Here the anchor is a SUBJECT instead: `(subject_kind, subject_key)`,
 * re-probed by `sweepSubjectProbe.ts` in both watch phases.
 *
 * Everything else is deliberately identical to the alert sibling:
 *  - `source_kind: 'intent'`, so `recordWatchVerdictEvidence` keeps mapping
 *    these to `namespace: 'policy_key'` — the namespace the graduation ladder
 *    reads — with no change at all to that function;
 *  - the same `insertIntentFixWatchRowQuery`, so the partial `intent_id`
 *    UNIQUE arbiter and its repeated `WHERE intent_id IS NOT NULL` predicate
 *    are written once (a partial unique index cannot be inferred as the
 *    arbiter without its predicate — omitting it is a runtime 42P10 on
 *    exactly the redelivery the clause exists for);
 *  - the same partner fail-closed rule, and the same null contract.
 *
 * Returns null ONLY when no watch row exists for this intent afterwards (the
 * org has no resolvable partner). A conflict returns the EXISTING row's id,
 * because the caller reads null as "nothing will ever verify this operation".
 */
export async function createSweepFixWatchRow(
  input: SweepIntentForWatch,
  database: WatchDatabase = db,
): Promise<string | null> {
  return inSystemDbContext(async () => {
    const [org] = await database
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, input.orgId))
      .limit(1);
    if (!org?.partnerId) {
      console.warn('[fixWatch] run org has no resolvable partner — skipping sweep watch', {
        intentId: input.intentId, runId: input.runId, orgId: input.orgId,
      });
      return null;
    }

    const [watch] = await insertIntentFixWatchRowQuery({
      orgId: input.orgId,
      partnerId: org.partnerId,
      agentId: input.agentId,
      runId: input.runId,
      intentId: input.intentId,
      // There is no alert and no rule behind a sweep finding. `config_item_name`
      // stays null too: it exists to key a rule-LESS alert's recurrence query,
      // and a subject watch's recurrence is a probe, not an alert lookup.
      alertId: null,
      ruleId: null,
      configItemName: null,
      deviceId: input.deviceId,
      subjectKind: input.subjectKind,
      subjectKey: input.subjectKey,
      state: 'pending',
      sourceKind: 'intent',
      opKeys: [input.opKey],
    }, database);
    if (watch) return watch.id;

    const [existing] = await database
      .select({ id: aiAgentFixWatches.id })
      .from(aiAgentFixWatches)
      .where(and(eq(aiAgentFixWatches.intentId, input.intentId), eq(aiAgentFixWatches.orgId, input.orgId)))
      .limit(1);
    return existing?.id ?? null;
  });
}

/** DB page size for one recovery-sweep read. The page is a list of
 *  CANDIDATES, not of proven strandings — nothing in this table records
 *  whether a watch's phase-1 job was ever added, so the sweep's Redis probe
 *  (`fixWatchWorker.ts`) is what actually discriminates. The reader therefore
 *  pages instead of taking one capped slice: a fleet with more concurrently
 *  `pending` watches than the cap would otherwise hand the sweep the same
 *  oldest-N healthy rows every tick and never reach a newer stranded one
 *  until those aged out (review finding, P2-5). */
export const STRANDED_WATCH_SWEEP_PAGE = 200;

/** Keyset position in the pending set, ordered `(created_at, id)`. */
export interface PendingWatchCursor {
  id: string;
  createdAt: Date;
}

/**
 * One page of `pending` watches created more than `olderThanMs` ago, oldest
 * first — the reader behind `fixWatchWorker.ts`'s recovery sweep (P2-5,
 * #4192). Pass the previous page's last row as `after` to continue.
 *
 * A watch row is committed inside a DB transaction and its BullMQ job is
 * added AFTER that transaction closes (`bullmqQueue.ts`'s #1105 tripwire
 * forbids enqueueing inside a held context), so a crash — or a Redis blip —
 * between the two strands the row: `pending` forever, with no job to move it.
 * A phase-1 job that exhausts its `attempts` strands it the same way.
 *
 * Neither mode is visible here: a healthy watch stays `pending` for up to
 * `RECOVERY_TIMEOUT_HOURS` while phase 1 self-re-delays every 5 minutes, so
 * every row this returns may be perfectly healthy. The caller probes Redis
 * per id and acts only on the ones with no live job. Keyset paging (rather
 * than OFFSET) keeps each page an index range scan on
 * `ai_agent_fix_watches_pending_recovery_idx`.
 */
export async function listPendingWatchesForRecovery(
  olderThanMs: number,
  after: PendingWatchCursor | null = null,
  limit = STRANDED_WATCH_SWEEP_PAGE,
): Promise<PendingWatchCursor[]> {
  return inSystemDbContext(async () => {
    const cutoff = new Date(Date.now() - olderThanMs);
    const rows = await db
      .select({ id: aiAgentFixWatches.id, createdAt: aiAgentFixWatches.createdAt })
      .from(aiAgentFixWatches)
      .where(
        and(
          eq(aiAgentFixWatches.state, 'pending'),
          lt(aiAgentFixWatches.createdAt, cutoff),
          // Row-value comparison, so the tuple order matches the ORDER BY
          // exactly and no row is visited twice or skipped when several
          // watches share a `created_at`. Casts are explicit because the
          // driver sends parameters untyped.
          after
            ? sql`(${aiAgentFixWatches.createdAt}, ${aiAgentFixWatches.id}) > (${after.createdAt}::timestamptz, ${after.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(asc(aiAgentFixWatches.createdAt), asc(aiAgentFixWatches.id))
      .limit(limit);
    return rows;
  });
}

/** DB page size for one read of overdue Wisp `watching` watches (#12956 W02). */
export const OVERDUE_WATCHING_SWEEP_PAGE = 50;

/**
 * How long past `due_at` a Wisp watch may sit `watching` before `recover`
 * evaluates it: a healthy phase-2 job runs at about `due_at` (it is enqueued
 * `FIX_HOLD_MINUTES` after recovery was recorded, and recovery is never
 * recorded before the row it rests on), so ten minutes means it was lost.
 */
export const OVERDUE_WATCHING_GRACE_MINUTES = 10;

/**
 * Keyset position in the overdue set, ordered `(due_at, id)`. `dueAt` is
 * Postgres `timestamptz` text, cast back in the next read, so the cursor is
 * exact (a JavaScript Date would drop the microseconds and revisit or skip
 * rows sharing a millisecond).
 */
export interface OverdueWatchingCursor {
  id: string;
  dueAt: string;
}

/**
 * One page of Wisp watches still `watching` more than
 * `OVERDUE_WATCHING_GRACE_MINUTES` after `due_at`, oldest `due_at` first —
 * the reader behind `recover`'s second page (#12956 W02, R5). A phase-2 job
 * that exhausted its attempts, or a phase-1 job whose phase-2 enqueue was
 * lost, leaves a watch `watching` with nothing to evaluate it; a Wisp
 * attempt's verdict (and so its suspension and its effect guard) depends on
 * it. Phase 2 reads a bounded window, so evaluating it late gives the same
 * verdict.
 *
 * Wisp watches only: sweep and alert watches keep today's behaviour.
 * Explicit system scope, one page per transaction. Ordered and paged on
 * `(due_at, id)` with `state = 'watching'`, which
 * `ai_agent_fix_watches_state_due_idx (state, due_at)` serves.
 */
export async function listOverdueWispWatchingWatches(
  after: OverdueWatchingCursor | null = null,
  limit = OVERDUE_WATCHING_SWEEP_PAGE,
): Promise<OverdueWatchingCursor[]> {
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const rows = await db.execute(sql`
      SELECT w.id, w.due_at::text AS due_at
        FROM ai_agent_fix_watches w
        JOIN action_intents i ON i.id = w.intent_id AND i.org_id = w.org_id
       WHERE w.state = 'watching'
         AND w.due_at < now() - make_interval(mins => ${OVERDUE_WATCHING_GRACE_MINUTES}::int)
         AND i.trigger_kind = 'wisp_assessment'
         ${after ? sql`AND (w.due_at, w.id) > (${after.dueAt}::timestamptz, ${after.id}::uuid)` : sql``}
       ORDER BY w.due_at, w.id
       LIMIT ${limit}
    `);
    return Array.from(rows as unknown as Iterable<{ id: string; due_at: string }>).map((r) => ({
      id: r.id,
      dueAt: r.due_at,
    }));
  }));
}

export type FixWatchPhase1Outcome =
  | { action: 'recovered' }
  | { action: 'cancelled' }
  | { action: 'still_pending' }
  | { action: 'timed_out' }
  /** #12956 W02: a WISP watch whose evidence can never show a recovery (the
   *  window was touched by retention, or the service came back on its own
   *  before the command completed). Terminal, verdict `unknown`. */
  | { action: 'inconclusive' }
  | { action: 'not_found' };

/**
 * The watch row plus whether it is a WISP watch (#12956 W02): an intent watch
 * whose intent has `trigger_kind = 'wisp_assessment'`. A Wisp watch has the
 * sweep shape (`subject_kind 'service_down'`), so the subject kind cannot tell
 * them apart; the intent can. Read in the same statement as the row, so
 * telling them apart costs no second read, and a sweep or alert watch reads
 * false and keeps its own path unchanged.
 */
const WATCH_WITH_WISP_FLAG = {
  ...getTableColumns(aiAgentFixWatches),
  // The outer columns are written fully qualified on purpose: in a
  // single-table select drizzle renders `${aiAgentFixWatches.orgId}` as a
  // bare "org_id", which would bind to the inner `wi.org_id` and make the org
  // pin vacuous (#9692).
  isWisp: sql<boolean>`EXISTS (
    SELECT 1 FROM action_intents wi
     WHERE wi.id = "ai_agent_fix_watches"."intent_id"
       AND wi.org_id = "ai_agent_fix_watches"."org_id"
       AND wi.trigger_kind = 'wisp_assessment')`,
};

type LoadedWatch = AiAgentFixWatch & { isWisp?: boolean };

async function loadWatch(watchId: string): Promise<LoadedWatch | undefined> {
  const [watch] = await db
    .select(WATCH_WITH_WISP_FLAG)
    .from(aiAgentFixWatches)
    .where(eq(aiAgentFixWatches.id, watchId))
    .limit(1);
  return watch as LoadedWatch | undefined;
}

/** A Wisp watch's target. Its intent was just read as a Wisp row in this
 *  transaction, so a miss is a fault, never a verdict. */
async function requireWispTarget(watch: LoadedWatch): Promise<WispWatchTarget> {
  const target = await loadWispWatchTarget(watch);
  if (!target) throw new Error(`fix watch ${watch.id} is a Wisp watch but its intent could not be read`);
  return target;
}

/**
 * A Wisp watch's terminal transition, in ONE transaction (the caller's phase
 * transaction), in this order:
 *   1. the per-operation advisory lock (`wisp-operation:<org>:<op key>`);
 *   2. the watch CAS out of `from`;
 *   3. the verdict on the intent — the database trigger accepts it only when
 *      the watch row already holds the matching state, so the CAS comes first;
 *   4. evidence: `verified` for held, `recurred` for did_not_hold, none for
 *      unknown (the caller demotes on did_not_hold, as for every watch).
 * A failure at 3 or 4 throws and rolls back the CAS with it; the job's retry
 * (or `recover`) evaluates the same bounded window again. Returns false on a
 * lost CAS: another delivery owns the outcome.
 */
async function endWispWatch(
  watch: LoadedWatch,
  target: WispWatchTarget,
  from: 'pending' | 'watching',
  to: 'held_qualified' | 'recurred' | 'inconclusive',
): Promise<boolean> {
  await lockWispOperation(target);
  const [moved] = await db
    .update(aiAgentFixWatches)
    .set({
      state: to,
      evaluatedAt: sql`now()`,
      ...(to === 'recurred' ? { notifiedAt: sql`now()` } : {}),
    })
    .where(and(eq(aiAgentFixWatches.id, watch.id), eq(aiAgentFixWatches.state, from)))
    .returning({ id: aiAgentFixWatches.id });
  if (!moved) return false;
  await stampWispVerdict(target, wispVerdictForWatchState(to));
  if (to === 'held_qualified') await recordWatchVerdictEvidence(watch, 'verified');
  if (to === 'recurred') await recordWatchVerdictEvidence(watch, 'recurred');
  return true;
}

/**
 * Phase 1 of a Wisp watch (`serviceVerification.ts` has the rules): recovery
 * is the second running row ingested after the command, in an intact window,
 * stamped from that row's ingestion time in SQL — never from worker time.
 * Self-recovery or a touched window → `unknown` at once; no recovery by
 * `created_at + RECOVERY_TIMEOUT_HOURS` → `unknown`.
 */
async function checkWispPhase1(watch: LoadedWatch): Promise<FixWatchPhase1Outcome> {
  const target = await requireWispTarget(watch);
  const decision = decideWispPhase1(await readWispPhase1Evidence(target, RECOVERY_TIMEOUT_HOURS));
  if (decision.kind === 'wait') return { action: 'still_pending' };

  if (decision.kind === 'recovered') {
    // The recovery time comes back as Postgres text and is cast back here, so
    // it is exactly the row's ingestion time; due_at is computed in SQL.
    const [moved] = await db
      .update(aiAgentFixWatches)
      .set({
        state: 'watching',
        recoveryObservedAt: sql`${decision.recoveryAt}::timestamptz`,
        dueAt: sql`${decision.recoveryAt}::timestamptz + make_interval(mins => ${FIX_HOLD_MINUTES}::int)`,
      })
      .where(and(eq(aiAgentFixWatches.id, watch.id), eq(aiAgentFixWatches.state, 'pending')))
      .returning({ id: aiAgentFixWatches.id });
    return moved ? { action: 'recovered' } : { action: 'not_found' };
  }

  if (!(await endWispWatch(watch, target, 'pending', 'inconclusive'))) return { action: 'not_found' };
  return decision.kind === 'timed_out' ? { action: 'timed_out' } : { action: 'inconclusive' };
}

/**
 * Phase 1: has the triggering alert recovered? `resolved` → recovery
 * observed, watch moves to `watching` with `due_at` set `FIX_HOLD_MINUTES`
 * out. `dismissed` → a human dismissing the alert must NEVER establish
 * recovery (wave-6 quorum) — the watch cancels instead. Anything else
 * (`active`/`acknowledged`/`suppressed`, or the alert row itself having gone
 * missing) keeps waiting, up to `RECOVERY_TIMEOUT_HOURS` from `created_at`,
 * after which it gives up as `inconclusive` — absence of resolution is not
 * proof of anything either way.
 *
 * `not_found` covers both a genuinely missing watch id AND a watch that is
 * no longer `pending` (already progressed past phase 1, or cancelled by a
 * duplicate job delivery) — either way, this call has nothing to do and the
 * caller (the worker) must not re-enqueue.
 *
 * Exception: a watch already `watching` with `recoveryObservedAt` set
 * reports `recovered` again rather than `not_found`. That state is only
 * reachable by THIS function already having committed the 'resolved' branch
 * below — a retried delivery of the SAME phase-1 job (BullMQ `attempts`,
 * fired because the phase-2 enqueue that follows a `recovered` result threw)
 * must re-run that follow-on enqueue, not report `not_found` and strand the
 * watch in `watching` forever with no sweeper over it.
 */
export async function checkFixWatchPhase1(watchId: string): Promise<FixWatchPhase1Outcome> {
  return inSystemDbContext(async () => {
    const watch = await loadWatch(watchId);
    if (!watch) return { action: 'not_found' };
    if (watch.state === 'watching' && watch.recoveryObservedAt) return { action: 'recovered' };
    if (watch.state !== 'pending') return { action: 'not_found' };

    // #12956 W02 — a Wisp watch is graded from service checks observed after
    // the command, never by the sweep probe's newest-sample reading.
    if (watch.isWisp === true) return checkWispPhase1(watch);

    // #5751 W02 (#5753) — a SUBJECT watch has no alert to read. Re-probe the
    // condition instead. `cleared` is the only recovery signal; `present` and
    // `unknown` both keep waiting, and there is deliberately NO cancel path —
    // a condition has no human to dismiss it, and `unknown` is not a
    // dismissal. The 24-hour ceiling below still applies unchanged, which is
    // what stops a permanently-unanswerable probe from waiting forever.
    if (watch.subjectKind) {
      const verdict = await probeSweepSubject(
        watch.subjectKind, watch.orgId, watch.deviceId, watch.subjectKey ?? '',
      );
      if (verdict === 'cleared') return moveToWatching(watchId);
      return giveUpIfTimedOut(watch, watchId);
    }

    // Extracted probe (outcomeProbes.ts). fixWatch keeps its historical rule:
    // ANY resolve counts as recovery here — only the suggestion watcher reads
    // resolutionReason.
    const reading = watch.alertId ? await readAlertRecovery(watch.alertId) : null;
    const alertStatus: string | null = reading?.status ?? null;

    if (alertStatus === 'resolved') return moveToWatching(watchId);

    if (alertStatus === 'dismissed') {
      const [moved] = await db
        .update(aiAgentFixWatches)
        .set({ state: 'cancelled', evaluatedAt: new Date() })
        .where(and(eq(aiAgentFixWatches.id, watchId), eq(aiAgentFixWatches.state, 'pending')))
        .returning({ id: aiAgentFixWatches.id });
      if (!moved) return { action: 'not_found' };
      return { action: 'cancelled' };
    }

    // active / acknowledged / suppressed / the alert row is gone entirely —
    // still open, unless the 24h ceiling has passed.
    return giveUpIfTimedOut(watch, watchId);
  });
}

/**
 * Recovery observed: `pending -> watching`, with the phase-2 hold window
 * stamped. Shared verbatim by both phase-1 branches (#5751 W02, #5753) — an
 * alert reading `resolved` and a probe reading `cleared` are the same
 * transition, and writing it twice is how the two would drift.
 *
 * Callers are already inside `inSystemDbContext`.
 */
async function moveToWatching(watchId: string): Promise<FixWatchPhase1Outcome> {
  const recoveryObservedAt = new Date();
  const dueAt = new Date(recoveryObservedAt.getTime() + FIX_HOLD_MINUTES * 60_000);
  const [moved] = await db
    .update(aiAgentFixWatches)
    .set({ state: 'watching', recoveryObservedAt, dueAt })
    .where(and(eq(aiAgentFixWatches.id, watchId), eq(aiAgentFixWatches.state, 'pending')))
    .returning({ id: aiAgentFixWatches.id });
  // Lost the CAS race (a concurrent delivery already moved this row out of
  // 'pending') — that other call owns the outcome now; this one has nothing
  // more to do.
  if (!moved) return { action: 'not_found' };
  return { action: 'recovered' };
}

/**
 * The 24-hour ceiling, shared by both phase-1 branches. Absence of resolution
 * is not proof of anything either way, so this writes `inconclusive` and NO
 * evidence row — for a subject watch it is also what stops a permanently
 * unanswerable probe (a decommissioned device) from waiting forever.
 */
async function giveUpIfTimedOut(
  watch: Pick<AiAgentFixWatch, 'createdAt'>,
  watchId: string,
): Promise<FixWatchPhase1Outcome> {
  if (!windowElapsed(watch.createdAt, RECOVERY_TIMEOUT_HOURS)) return { action: 'still_pending' };

  const [moved] = await db
    .update(aiAgentFixWatches)
    .set({ state: 'inconclusive', evaluatedAt: new Date() })
    .where(and(eq(aiAgentFixWatches.id, watchId), eq(aiAgentFixWatches.state, 'pending')))
    .returning({ id: aiAgentFixWatches.id });
  if (!moved) return { action: 'not_found' };
  return { action: 'timed_out' };
}

export type FixWatchPhase2Outcome =
  | { action: 'recurred' }
  | { action: 'held_qualified' }
  /** #5751 W02 (#5753): a SUBJECT watch whose probe could not answer. Phase 2
   *  is terminal either way and `processFixWatchJob` discards the result, so
   *  this member needs no worker change. */
  | { action: 'inconclusive' }
  /** #12956 W02: a Wisp watch's phase 2 that ran before `due_at +
   *  WISP_VERDICT_SETTLE_SECONDS` evaluates nothing and leaves the watch
   *  `watching`; the worker re-delays the job by the margin, and `recover`
   *  evaluates a watch left behind once it is overdue. */
  | { action: 'not_due' }
  | { action: 'not_found' };

interface RecurrenceDetected {
  watch: AiAgentFixWatch;
  /** null for a SUBJECT recurrence — the condition came back, and there is no
   *  recurrence ALERT row behind it to point at. */
  recurrenceAlertId: string | null;
  /** One entry per key the recurrence actually revoked — see
   *  `demoteRecurredKeys`. Empty is the normal case. */
  demotions: NotifyDemotionInput[];
}

/**
 * Watch-verdict op evidence (Task 6, P2-5, #4192) — one row per entry of
 * `watch.opKeys`, written INSIDE the caller's winning CAS transaction,
 * before it returns. A pre-P2-5 watch (or one whose `snapshotActOpKeys`
 * snapshotted nothing) carries `op_keys: []` and writes nothing — there is
 * no key to grade.
 *
 * `namespace` follows `source_kind`: an intent-anchored watch grades a
 * released intent's canonical `tool:action` key (`policy_key`); an
 * act-run-anchored watch grades a manifest op key (`act_op`) — same mapping
 * `createIntentFixWatchRow`/`createFixWatchRow` use to pick `source_kind` in
 * the first place.
 *
 * No try/catch here on purpose: an insert failure propagates and rolls back
 * the SAME transaction as the CAS that just won, undoing both together. That
 * is safe (unlike `intentReleaseWorker.ts`'s SAVEPOINT-isolated evidence
 * write) because nothing externally visible has happened yet at this point —
 * `sendRecurrenceNotifications` runs strictly AFTER this function returns,
 * in ITS OWN `inSystemDbContext` call — so a rollback here just means the
 * next redelivery of this phase-2 job re-evaluates from `watching` again.
 */
async function recordWatchVerdictEvidence(watch: AiAgentFixWatch, metric: 'recurred' | 'verified'): Promise<void> {
  if (watch.opKeys.length === 0) return;
  const occurredAt = new Date();
  await insertOpEvidence(
    watch.opKeys.map((opKey) => ({
      orgId: watch.orgId,
      agentId: watch.agentId,
      namespace: watch.sourceKind === 'intent' ? ('policy_key' as const) : ('act_op' as const),
      opKey,
      ruleId: watch.ruleId,
      sourceKind: 'watch' as const,
      sourceId: watchEvidenceSourceId(watch.id, opKey),
      metric,
      runId: watch.runId,
      occurredAt,
    })),
  );
}

/**
 * AUTO-DEMOTE on a `recurred` verdict (Task 16, P2-5, #4192) — the second of
 * the two disqualifying signals, the other being an ATTEMPTED failure in
 * `jobs/intentReleaseWorker.ts`. The fix did not hold, so any key the ORG
 * actually granted for this operation stops running unattended.
 *
 * Runs INSIDE the caller's winning CAS transaction, in a SAVEPOINT of its
 * own — the SAME containment `intentReleaseWorker.ts`'s sibling revoke uses,
 * and for a stronger version of the same reason. **The revoke is the side
 * that yields.** On the happy path it is still one atomic commit with the
 * `recurred` CAS and its evidence rows, which is what the plan asks for; only
 * the losing side changed. If a revoke failure were allowed to propagate it
 * would unwind the CAS, the watch-verdict evidence AND the operator-facing
 * recurrence alert together, leaving the watch back in `watching` — and
 * unlike a `pending` watch, a `watching` one is NOT recoverable:
 * `listPendingWatchesForRecovery` scans `state = 'pending'` only, so once
 * this phase-2 job exhausts its five BullMQ attempts the recurrence is
 * silently never reported at all. A key that outlives its revoke by one
 * sweep is strictly better than a recurrence no human ever hears about.
 *
 * A plain try/catch would NOT be enough, which is why this is a real nested
 * transaction with the executor threaded: postgres-js records the first
 * failed query of a transaction scope in that scope's `uncaughtError` and
 * rethrows it when the scope ends EVEN IF the caller caught the rejection
 * (`postgres/src/index.js`'s `scope()`), so a statement issued through the
 * ambient `db` proxy would abort the outer transaction no matter how it were
 * wrapped. `demoteSupervisedKey`'s second parameter exists for exactly this.
 *
 * Only COLON keys are considered: `policy_key` colon keys are the only thing
 * `supervisedActionKeys` ever holds, while an act-run watch's `op_keys` are
 * the manifest's DOT keys, which are not grantable and would never match.
 * The list is SORTED so that two concurrent multi-key demotes can never take
 * the same pair of `(org, agent, op_key)` advisory locks in opposite orders.
 * (Today an intent-anchored watch carries exactly one key and an act-run
 * watch carries none of this shape, so the multi-key case is defensive; a
 * deadlock there now rolls back to the savepoint and is captured, and the
 * verdict still stands.)
 *
 * Returns the notifications the caller must send AFTER the commit — never
 * from in here. A contained failure returns `[]`: nothing was revoked, so
 * there is nothing to announce.
 */
async function demoteRecurredKeys(watch: AiAgentFixWatch): Promise<NotifyDemotionInput[]> {
  const grantableKeys = watch.opKeys.filter((opKey) => opKey.includes(':')).sort();
  if (grantableKeys.length === 0) return [];

  try {
    return await db.transaction(async (tx) => {
      const demotions: NotifyDemotionInput[] = [];
      for (const opKey of grantableKeys) {
        const { revoked, orgAgentId } = await demoteSupervisedKey({
          orgId: watch.orgId,
          agentId: watch.agentId,
          opKey,
          reason: 'recurrence',
          runId: watch.runId,
          watchId: watch.id,
          intentId: watch.intentId,
        }, tx);
        // Only a key that was really revoked earns a page. A key held only by
        // the partner ceiling was never live for this org, so announcing its
        // "revocation" would report an authority change that did not happen.
        if (revoked && orgAgentId) {
          demotions.push({
            orgId: watch.orgId,
            agentId: watch.agentId,
            orgAgentId,
            opKey,
            reason: 'recurrence',
            runId: watch.runId,
            watchId: watch.id,
          });
        }
      }
      return demotions;
    });
  } catch (error) {
    // Loud, but never at the cost of a verdict a human needs to see.
    // Identifiers only in the message — no alert text, no model-authored
    // text, no op key values beyond the ids this row already carries.
    captureException(
      new Error(
        `auto-demote failed for fix watch ${watch.id} (org ${watch.orgId}, run ${watch.runId}); recurred verdict kept`,
        { cause: error },
      ),
    );
    return [];
  }
}

/**
 * `config_item_name` of the rule-less attention alert this module raises. One
 * definition because the episode guard below and the insert it guards MUST
 * agree — a drift between them silently disables the guard.
 */
const FIX_WATCH_ALERT_CONFIG_ITEM = 'ai_agent_fix_watch';

/**
 * The recurrence notification's dedupe key. Module-private on purpose: the
 * covering test states the key SHAPE literally rather than importing this,
 * so a change here has to be a deliberate one. `recurrenceAlertId` is in the
 * key because a run whose watches were re-armed for a LATER episode must
 * still be able to page — a second, genuinely distinct recurrence carries a
 * different alert id.
 */
function recurrenceEpisodeDedupeKey(runId: string, recurrenceAlertId: string): string {
  return `fix-watch-${runId}-${recurrenceAlertId}-recurred`;
}

/**
 * The same key for a SUBJECT recurrence (#5751 W02, #5753). There is no
 * recurrence alert id to key on — the condition came back, and no alert row
 * was created for it — so the episode is identified by the WATCH instead.
 *
 * That is not a weaker key here: the N-siblings-per-run collapse the alert
 * version exists for cannot arise for subject watches, because N sweep
 * intents of one run carry N DIFFERENT subjects and each is genuinely its own
 * event. Collapsing them on the run would suppress real, distinct recurrences.
 */
function subjectRecurrenceEpisodeDedupeKey(runId: string, watchId: string): string {
  return `fix-watch-${runId}-${watchId}-recurred`;
}

/** `"service_down:MSSQLSERVER"` — which condition came back, for the operator.
 *  Both halves are our own values (a catalog kind and a subject read off a
 *  named column), never model-authored prose. */
function watchSubjectLabel(watch: AiAgentFixWatch): string {
  return `${watch.subjectKind}:${watch.subjectKey}`;
}

/**
 * Sends the recurrence notification + rule-less attention alert. Deliberately
 * a SEPARATE `inSystemDbContext` call from `checkFixWatchPhase2`'s own
 * detection/write transaction (same pattern as `agentCircuit.ts`'s
 * `recordRunTerminal`: notify/alert fan-out runs OUTSIDE the row-locked
 * update so a slow recipient-resolution or notification write can never hold
 * a pooled connection across it, and so a failure here can never roll back
 * the watch's already-committed `recurred` state).
 *
 * **Both artifacts are keyed on the EPISODE, not on the watch** (review fix,
 * P2-5 #4192). Until this wave a run produced exactly ONE watch, so
 * "one per watch" and "one per recurrence" were the same statement. They are
 * not any more: `createIntentFixWatchRow` gives every released intent its own
 * watch, and all N watches of a run denormalize the SAME
 * `alertId`/`ruleId`/`deviceId` off `loadWatchAnchor`. One underlying
 * recurrence therefore wins N independent `watching -> recurred` CAS races
 * and arrives here N times — which without episode keying would page the
 * on-call tech N times and leave the org N duplicate active alerts for one
 * event. That is the same operator-facing double-fire the phase-2 CAS-loser
 * stand-down at `checkFixWatchPhase2` exists to prevent, re-opened through a
 * different door.
 */
async function sendRecurrenceNotifications(
  watch: AiAgentFixWatch,
  recurrenceAlertId: string | null,
): Promise<void> {
  await inSystemDbContext(async () => {
    const [agentRow] = await db
      .select({ name: aiAgents.name, orgId: aiAgents.orgId, partnerId: aiAgents.partnerId })
      .from(aiAgents)
      .where(eq(aiAgents.id, watch.agentId))
      .limit(1);
    const [runRow] = await db
      .select({ policySnapshot: aiAgentRuns.policySnapshot })
      .from(aiAgentRuns)
      .where(eq(aiAgentRuns.id, watch.runId))
      .limit(1);
    if (!agentRow || !runRow) {
      console.warn('[fixWatch] agent or run no longer exists — skipping recurrence notify', {
        watchId: watch.id, agentId: watch.agentId, runId: watch.runId,
      });
      return;
    }

    // The run's immutable snapshot, not the agent row's live `recipients`
    // column — same reasoning as `runFinishedNotify.ts`.
    const userIds = await resolveRecipientUserIds(
      { orgId: agentRow.orgId, partnerId: agentRow.partnerId, recipients: runRow.policySnapshot.effective.recipients },
      watch.orgId,
    );

    for (const userId of userIds) {
      await createNotification({
        userId,
        orgId: watch.orgId,
        type: 'ai',
        title: `Fix did not hold: ${agentRow.name}`,
        message: watch.subjectKind
          ? `${agentRow.name}'s remediation appeared to clear the condition `
            + `${watchSubjectLabel(watch)}, but it returned within ${FIX_HOLD_MINUTES} minutes.`
          : `${agentRow.name}'s remediation appeared to fix the triggering alert, but it recurred within `
            + `${FIX_HOLD_MINUTES} minutes of recovery.`,
        link: `/ai-agents/runs/${watch.runId}`,
        priority: 'high',
        metadata: {
          watchId: watch.id, runId: watch.runId, agentId: watch.agentId, recurrenceAlertId,
        },
        // Discriminated by the EPISODE — the run plus the recurrence alert
        // that ended it — not by the watch. N sibling watches of one run all
        // present this identical key, so `createNotification`'s
        // (user_id, dedupe_key) partial unique index collapses them into the
        // one notification the recipient should actually get.
        dedupeKey: recurrenceAlertId
          ? recurrenceEpisodeDedupeKey(watch.runId, recurrenceAlertId)
          : subjectRecurrenceEpisodeDedupeKey(watch.runId, watch.id),
      });
    }

    // The attention alert has NO dedupe key of its own, so the episode
    // collapse has to be an explicit guard: skip when an earlier sibling of
    // this same episode already raised it. Keyed on the two identifiers the
    // insert below already writes into `context`, and predicated on
    // `device_id` so the probe rides `idx_alerts_device_triggered`
    // (2026-05-17-b) instead of scanning jsonb across the table.
    //
    // Check-then-create rather than a unique index over a jsonb expression:
    // `alerts` is one of the hottest tables in the schema, and such an index
    // would have to be built over every historical row for a guard whose
    // failure mode is cosmetic. Two siblings whose statements interleave
    // inside one READ COMMITTED window can therefore still both insert —
    // that bounds the duplicates by the number of genuinely concurrent
    // phase-2 workers (`concurrency: 5`) instead of by the number of intents
    // the run released, and never affects a ledger fact.
    const [alreadyRaised] = await db
      .select({ id: alerts.id })
      .from(alerts)
      .where(and(
        eq(alerts.orgId, watch.orgId),
        eq(alerts.deviceId, watch.deviceId),
        eq(alerts.configItemName, FIX_WATCH_ALERT_CONFIG_ITEM),
        sql`${alerts.context}->>'runId' = ${watch.runId}`,
        // A subject recurrence has no recurrence alert id, so the episode is
        // keyed on the WATCH instead — see subjectRecurrenceEpisodeDedupeKey.
        recurrenceAlertId
          ? sql`${alerts.context}->>'recurrenceAlertId' = ${recurrenceAlertId}`
          : sql`${alerts.context}->>'watchId' = ${watch.id}`,
      ))
      .limit(1);
    if (alreadyRaised) return;

    // Rule-less attention alert, with the `configItemName`/`context.source`
    // the plan specifies for this alert family. #11328 — through the shared
    // create path so `alert.triggered` publishes (after COMMIT); the raw
    // insert this replaced reached the inbox but no notification channel,
    // routing rule or escalation. The episode guard above keeps a sibling
    // watch from raising, and so publishing, a second one.
    await createSourcedAlert({
      deviceId: watch.deviceId,
      orgId: watch.orgId,
      configItemName: FIX_WATCH_ALERT_CONFIG_ITEM,
      severity: 'high',
      title: `Agent fix did not hold: ${agentRow.name}`,
      message: watch.subjectKind
        ? 'An unattended agent action appeared to clear the condition '
          + `${watchSubjectLabel(watch)}, but it returned within ${FIX_HOLD_MINUTES} minutes.`
        : 'An unattended agent action appeared to remediate the triggering alert, but it recurred within '
          + `${FIX_HOLD_MINUTES} minutes.`,
      context: {
        source: 'ai_agent_fix_watch',
        watchId: watch.id,
        runId: watch.runId,
        agentId: watch.agentId,
        recurrenceAlertId,
      },
      publisher: 'ai-agent-fix-watch',
      eventPayload: { watchId: watch.id, runId: watch.runId, agentId: watch.agentId },
    });
  });
}

/**
 * Phase 2: fires `FIX_HOLD_MINUTES` after observed recovery. Recurrence query
 * is anchored on the SAME rule+device as the triggering alert, restricted to
 * `triggeredAt > recovery_observed_at` — a re-alert from BEFORE recovery was
 * observed is not a recurrence, it's the same episode. A watch whose
 * triggering alert was rule-LESS (`rule_id IS NULL` — e.g. one of
 * `actVerify.ts`'s own rule-less alerts) matches on `device_id` +
 * `config_item_name` instead, since there is no rule to key on (plan, Task
 * 3). Any matching row → `recurred`; none → `held_qualified` — quiet, never
 * an unconditional "held" (module header).
 *
 * `not_found` covers a missing watch id AND a watch that is no longer
 * `watching` (already terminal, or a duplicate job delivery) — the caller
 * must not act further either way.
 */
export async function checkFixWatchPhase2(watchId: string): Promise<FixWatchPhase2Outcome> {
  const detected = await inSystemDbContext(async (): Promise<
    RecurrenceDetected | 'held_qualified' | 'inconclusive' | 'not_due' | null
  > => {
    const watch = await loadWatch(watchId);
    // Unchanged invariant: a subject watch reaches `watching` only through
    // phase 1's `cleared` branch, which sets `recoveryObservedAt`.
    if (!watch || watch.state !== 'watching' || !watch.recoveryObservedAt) return null;

    // #12956 W02 — a Wisp watch reads the bounded window (recovery, due_at],
    // with the retention proof, in one statement; never the newest sample.
    if (watch.isWisp === true) {
      const target = await requireWispTarget(watch);
      const decision = decideWispPhase2(await readWispPhase2Evidence(target));
      if (decision.kind === 'not_due') return 'not_due';
      if (decision.kind === 'did_not_hold') {
        if (!(await endWispWatch(watch, target, 'watching', 'recurred'))) return null;
        return { watch, recurrenceAlertId: null, demotions: await demoteRecurredKeys(watch) };
      }
      if (decision.kind === 'held') {
        return (await endWispWatch(watch, target, 'watching', 'held_qualified')) ? 'held_qualified' : null;
      }
      return (await endWispWatch(watch, target, 'watching', 'inconclusive')) ? 'inconclusive' : null;
    }

    // #5751 W02 (#5753) — a SUBJECT watch's recurrence is a re-probe, not an
    // alert lookup. Three outcomes, not two: `unknown` is `inconclusive` with
    // NO evidence row. A device that is offline, or a probe that cannot
    // answer, is not a failed remediation, and it is not a verified one
    // either — the ledger is immutable, so a guess here is permanent.
    if (watch.subjectKind) {
      const verdict = await probeSweepSubject(
        watch.subjectKind, watch.orgId, watch.deviceId, watch.subjectKey ?? '',
      );

      if (verdict === 'unknown') {
        const [moved] = await db
          .update(aiAgentFixWatches)
          .set({ state: 'inconclusive', evaluatedAt: new Date() })
          .where(and(eq(aiAgentFixWatches.id, watchId), eq(aiAgentFixWatches.state, 'watching')))
          .returning({ id: aiAgentFixWatches.id });
        if (!moved) return null;
        return 'inconclusive';
      }

      if (verdict === 'present') {
        const [moved] = await db
          .update(aiAgentFixWatches)
          .set({ state: 'recurred', evaluatedAt: new Date(), notifiedAt: new Date() })
          .where(and(eq(aiAgentFixWatches.id, watchId), eq(aiAgentFixWatches.state, 'watching')))
          .returning({ id: aiAgentFixWatches.id });
        // Same CAS-loser stand-down as the alert branch below.
        if (!moved) return null;
        await recordWatchVerdictEvidence(watch, 'recurred');
        return { watch, recurrenceAlertId: null, demotions: await demoteRecurredKeys(watch) };
      }

      const [moved] = await db
        .update(aiAgentFixWatches)
        .set({ state: 'held_qualified', evaluatedAt: new Date() })
        .where(and(eq(aiAgentFixWatches.id, watchId), eq(aiAgentFixWatches.state, 'watching')))
        .returning({ id: aiAgentFixWatches.id });
      if (!moved) return null;
      await recordWatchVerdictEvidence(watch, 'verified');
      return 'held_qualified';
    }

    const recurrenceWhere = watch.ruleId
      ? and(
          eq(alerts.orgId, watch.orgId),
          eq(alerts.deviceId, watch.deviceId),
          eq(alerts.ruleId, watch.ruleId),
          gt(alerts.triggeredAt, watch.recoveryObservedAt),
        )
      : and(
          eq(alerts.orgId, watch.orgId),
          eq(alerts.deviceId, watch.deviceId),
          isNull(alerts.ruleId),
          watch.configItemName ? eq(alerts.configItemName, watch.configItemName) : isNull(alerts.configItemName),
          gt(alerts.triggeredAt, watch.recoveryObservedAt),
        );

    const [recurrence] = await db
      .select({ id: alerts.id })
      .from(alerts)
      .where(recurrenceWhere)
      .orderBy(desc(alerts.triggeredAt))
      .limit(1);

    if (recurrence) {
      const [moved] = await db
        .update(aiAgentFixWatches)
        .set({
          state: 'recurred', recurrenceAlertId: recurrence.id, evaluatedAt: new Date(), notifiedAt: new Date(),
        })
        .where(and(eq(aiAgentFixWatches.id, watchId), eq(aiAgentFixWatches.state, 'watching')))
        .returning({ id: aiAgentFixWatches.id });
      // Lost the CAS race — a stalled/duplicate delivery of the SAME phase-2
      // job saw `state: 'watching'` on its own read too, but the other
      // invocation's write already won. Notifying/alerting here as well
      // would double-fire the operator-facing attention alert (it has no
      // dedupe key), so stand down entirely rather than returning 'recurred'
      // a second time.
      if (!moved) return null;
      await recordWatchVerdictEvidence(watch, 'recurred');
      return {
        watch,
        recurrenceAlertId: recurrence.id,
        demotions: await demoteRecurredKeys(watch),
      };
    }

    const [moved] = await db
      .update(aiAgentFixWatches)
      .set({ state: 'held_qualified', evaluatedAt: new Date() })
      .where(and(eq(aiAgentFixWatches.id, watchId), eq(aiAgentFixWatches.state, 'watching')))
      .returning({ id: aiAgentFixWatches.id });
    if (!moved) return null;
    await recordWatchVerdictEvidence(watch, 'verified');
    return 'held_qualified';
  });

  if (detected === null) return { action: 'not_found' };
  if (detected === 'held_qualified') return { action: 'held_qualified' };
  // Nothing to announce: no verdict was rendered and no evidence was written.
  if (detected === 'inconclusive') return { action: 'inconclusive' };
  if (detected === 'not_due') return { action: 'not_due' };

  try {
    await sendRecurrenceNotifications(detected.watch, detected.recurrenceAlertId);
  } catch (error) {
    console.error('[fixWatch] failed to notify a recurrence (non-fatal — the watch state is already committed)', {
      watchId, error,
    });
    // #4582 — a console line is invisible in production, and both catches
    // below/above swallow the only signal a human would ever get that a
    // committed verdict went unannounced. Identifiers only in the message.
    captureException(
      new Error(`recurrence notification failed for fix watch ${watchId}; the verdict is committed`, {
        cause: error,
      }),
    );
  }
  // Separately caught: a failing recurrence notification must not suppress
  // the revoke notice, which is the more consequential of the two (an
  // operator's agent just lost unattended authority). Both are strictly
  // post-commit, so neither can unwind the verdict.
  for (const demotion of detected.demotions) {
    try {
      await notifyDemotion(demotion);
    } catch (error) {
      console.error('[fixWatch] failed to notify a supervised-key revoke (non-fatal — the revoke is already committed)', {
        watchId, opKey: demotion.opKey, error,
      });
      // #4582 — the revoke is COMMITTED: an org just lost unattended
      // authority. `notifyDemotion` reports its own no-recipient outcomes, so
      // a throw reaching here is the last remaining way that becomes silent.
      captureException(
        new Error(
          `supervised-key revoke notification failed for fix watch ${watchId} `
          + `(op key "${demotion.opKey}"); the revoke is committed`,
          { cause: error },
        ),
      );
    }
  }
  return { action: 'recurred' };
}
