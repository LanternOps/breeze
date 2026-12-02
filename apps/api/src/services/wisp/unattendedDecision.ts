/**
 * Wisp autonomy ladder W03b (#12956; plan D2, D4, D4a; wave map C11 "The
 * decision"): THE one place Breeze's policy may accept a Wisp proposal with
 * no person deciding it.
 *
 * **Card first.** Creation is unchanged: every Wisp proposal is a person's
 * card (`human_required`, approval requests, approvers notified, the
 * `intent_created` outbox row). `decideWispUnattended(intentId)` runs later,
 * from the `intent_created` consumer only (`jobs/intentReleaseWorker.ts`),
 * and decides candidacy from the COMMITTED row: never from the event (which
 * carries only `{ intentId, eventType }`) and never from the grant's live
 * level.
 *
 * - **Candidate**: a Wisp assessment proposal of `manage_services:restart`
 *   recorded at `act_within_policy`, still `pending_approval`, with no
 *   unattended reason yet, created less than 120 s ago by the database clock,
 *   in an org where acting is available. **Sample**: the same, recorded at
 *   `ask`. Anything else: `not_candidate`, and nothing is written.
 * - **Sample** (D4a): no lock, no reservation. One system transaction
 *   evaluates (phase `sample`) and records `sample:<reason>` only while the
 *   row is still pending and unrecorded. Never authorises.
 * - **Decision** (D4): one system transaction. The operation lock, then the
 *   exposure lock, then the intent `FOR UPDATE` and candidacy re-checked on
 *   the locked row, then the evaluation (phase `decision`).
 *   - A completed evaluation that refuses records `person:<reason>` once and
 *     is final: the card is already with the person.
 *   - A pass reserves the run's exposure slot (its own row reused) and runs
 *     the ONE authorising compare-and-set, whose predicate repeats the
 *     candidacy terms that can change (`pending_approval`, no reason yet, the
 *     window by the statement's own clock). In the same transaction: the
 *     pending approval requests are closed `expired`, `intent_approved` is
 *     written, and the decision's audit row is inserted with its
 *     deterministic id. If the compare-and-set matches nothing, everything
 *     (the reservation included) rolls back and the outcome is `lost`.
 *   - A fault (any throw) rolls everything back, records nothing, and is
 *     rethrown as `PolicyDecisionTransientError`, so the outbox job is
 *     retried. A retry inside the window whose reads all succeed may decide;
 *     after the window the final statement cannot match.
 *
 * Database time decides every boundary; no JS clock is read for the window,
 * `decided_at` or `release_by`.
 */
import { and, eq, getTableColumns, sql } from 'drizzle-orm';
import {
  WISP_UNATTENDED_AUTHORIZED,
  WISP_UNATTENDED_PERSON_PREFIX,
  WISP_UNATTENDED_SAMPLE_PREFIX,
  type AiAgentPolicySnapshot,
} from '@breeze/shared';
import { wispActingAvailability } from '../../config/env';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { actionIntents, intentOutbox, type ActionIntent } from '../../db/schema/actionIntents';
import { approvalRequests } from '../../db/schema/approvals';
import { auditLogs } from '../../db/schema/audit';
import { canonicalPolicyKey } from '../actionIntents/canonicalPolicyKey';
import { recordActionIntentMetric } from '../actionIntents/metrics';
import { POLICY_DECIDABLE_TIER3_VERSION } from '../actionIntents/policyDecidable';
import { computePolicySnapshotDigest, PolicyDecisionTransientError } from '../actionIntents/policyDecide';
import { markRequestAuditWritten } from '../auditRequestTracking';
import { captureException } from '../sentry';
import { wispOperationLockKey } from './effectIdentity';
import { buildWispDecisionAuditRow } from './unattendedAudit';
import { evaluateWispUnattended, WISP_UNATTENDED_OP_KEY, type WispUnattendedConsent } from './unattendedEligibility';

export type WispUnattendedDecisionOutcome =
  | 'not_candidate'
  | 'sampled'
  | 'not_sampled'
  | 'authorized'
  | 'refused'
  | 'lost';

/**
 * TEST-ONLY pause and fault points inside the decision. Production never
 * sets them: `__setWispDecisionTestHooks` refuses outside the test runner,
 * and every hook defaults to absent.
 */
export interface WispDecisionTestHooks {
  /** After the operation and exposure locks, before the intent is locked. */
  afterLocks?: (intentId: string) => Promise<void> | void;
  /** After the locked candidacy re-check, before the evaluation. */
  afterRecheck?: (intentId: string) => Promise<void> | void;
  /** After the reservation, before the authorising statement. */
  beforeAuthorize?: (intentId: string) => Promise<void> | void;
  /** After the refusal's write, before its commit. */
  afterRefusalWrite?: (intentId: string) => Promise<void> | void;
  /** After the sample's evaluation, before its write. */
  beforeSampleWrite?: (intentId: string) => Promise<void> | void;
}

let testHooks: WispDecisionTestHooks = {};

export function __setWispDecisionTestHooks(hooks: WispDecisionTestHooks): void {
  if (process.env.VITEST !== 'true') {
    throw new Error('__setWispDecisionTestHooks is for the test runner only');
  }
  testHooks = hooks;
}

/** The authorising compare-and-set matched nothing: a person won or the window closed. Rolls the transaction back. */
class WispDecisionLostError extends Error {}

type Candidacy = 'decide' | 'sample' | null;

interface LoadedRow {
  intent: ActionIntent;
  /** `created_at + 120 s > clock_timestamp()`, computed by the database. */
  inWindow: boolean;
}

async function rowsOf<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from((await db.execute(statement)) as unknown as Iterable<T>);
}

const isoOf = (value: unknown): string => new Date(value as string | Date).toISOString();

/** The committed row, with the window judged by the database's clock. Ambient transaction. */
async function loadRow(intentId: string): Promise<LoadedRow | null> {
  const [row] = await db
    .select({
      ...getTableColumns(actionIntents),
      inWindow: sql<boolean>`(${actionIntents.createdAt} + interval '120 seconds' > clock_timestamp())`,
    })
    .from(actionIntents)
    .where(eq(actionIntents.id, intentId))
    .limit(1);
  if (!row) return null;
  const { inWindow, ...intent } = row;
  return { intent: intent as ActionIntent, inWindow: inWindow === true };
}

/**
 * Candidacy from the committed row only. Availability is read at call time,
 * keyed on the row's org.
 */
function candidacyOf(loaded: LoadedRow | null): Candidacy {
  if (!loaded) return null;
  const { intent, inWindow } = loaded;
  if (
    intent.triggerKind !== 'wisp_assessment'
    || intent.wispOpKey !== WISP_UNATTENDED_OP_KEY
    || intent.status !== 'pending_approval'
    || intent.wispUnattendedReason !== null
    || inWindow !== true
  ) {
    return null;
  }
  if (wispActingAvailability(intent.orgId) !== 'available') return null;
  if (intent.assessmentAutonomy === 'act_within_policy') return 'decide';
  if (intent.assessmentAutonomy === 'ask') return 'sample';
  return null;
}

/** Records `sample:<reason>` while the row still awaits a person and has no record. Returns the rows matched. */
async function writeWispSample(intentId: string, reason: string): Promise<number> {
  const rows = await rowsOf<{ id: string }>(sql`
    UPDATE action_intents
       SET wisp_unattended_reason = ${WISP_UNATTENDED_SAMPLE_PREFIX} || ${reason}
     WHERE id = ${intentId} AND status = 'pending_approval' AND wisp_unattended_reason IS NULL
     RETURNING id`);
  return rows.length;
}

/** Records `person:<reason>` (final) while the row still awaits a person and has no record. Returns the rows matched. */
async function writeWispRefusal(intentId: string, reason: string): Promise<number> {
  const rows = await rowsOf<{ id: string }>(sql`
    UPDATE action_intents
       SET wisp_unattended_reason = ${WISP_UNATTENDED_PERSON_PREFIX} || ${reason}
     WHERE id = ${intentId} AND status = 'pending_approval' AND wisp_unattended_reason IS NULL
     RETURNING id`);
  return rows.length;
}

export interface AuthorizeInput {
  intentId: string;
  key: string;
  digest: string;
  version: number;
  reservationId: string;
  killEpoch: string;
  promotionId: string;
}

/**
 * THE authorising compare-and-set (plan B2). One clock read for the whole
 * statement, so `decided_at`, `release_by` and the window agree. Returns the
 * stored times, or null when nothing matched. Runs on the ambient (system)
 * transaction; exported so its predicates are tested on their own.
 */
export async function authorizeWispIntent(input: AuthorizeInput): Promise<{ decidedAt: string; releaseBy: string } | null> {
  const rows = await rowsOf<{ decided_at: string | Date; release_by: string | Date }>(sql`
    WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS t)
    UPDATE action_intents a
       SET status = 'approved',
           policy_decision_state = 'authorized',
           decided_via = 'policy',
           decided_by_user_id = NULL,
           decided_assurance_level = NULL,
           decided_at = clock.t,
           release_by = clock.t + interval '120 seconds',
           policy_authorization_key = ${input.key},
           policy_snapshot_digest = ${input.digest},
           policy_classification_version = ${input.version},
           policy_reservation_id = ${input.reservationId},
           policy_kill_epoch = ${input.killEpoch}::bigint,
           wisp_unattended_reason = ${WISP_UNATTENDED_AUTHORIZED},
           wisp_decision_promotion_id = ${input.promotionId}
      FROM clock
     WHERE a.id = ${input.intentId}
       AND a.status = 'pending_approval'
       AND a.wisp_unattended_reason IS NULL
       AND a.created_at + interval '120 seconds' > clock.t
     RETURNING a.decided_at, a.release_by`);
  const [row] = rows;
  return row ? { decidedAt: isoOf(row.decided_at), releaseBy: isoOf(row.release_by) } : null;
}

/** The run's exposure slot for this intent: its own `policy_intent` row if one exists (a redelivery), else a new one. */
async function reserveRunSlot(intent: ActionIntent, consent: WispUnattendedConsent, partnerId: string): Promise<string> {
  const [existing] = await rowsOf<{ id: string }>(sql`
    SELECT e.id FROM ai_unattended_exposure e
     WHERE e.run_id = ${consent.runId} AND e.intent_id = ${intent.id} AND e.source = 'policy_intent'
     ORDER BY e.reserved_at, e.id
     LIMIT 1`);
  if (existing) return existing.id;
  // Dated when it is made (`clock_timestamp()`), not at the transaction's
  // start (the column default `now()`): a decision that waited on its locks
  // must not leave the rolling 24 h window early (D9).
  const [inserted] = await rowsOf<{ id: string }>(sql`
    INSERT INTO ai_unattended_exposure (org_id, partner_id, agent_id, run_id, device_id, intent_id, source, reserved_at)
    VALUES (${intent.orgId}, ${partnerId}, ${consent.agentId}, ${consent.runId}, ${consent.deviceId}, ${intent.id}, 'policy_intent', clock_timestamp())
    RETURNING id`);
  if (!inserted) throw new Error('ai_unattended_exposure insert returned no row');
  return inserted.id;
}

/** D4a: the read-only sample of an Ask row. */
async function sampleWispUnattended(intentId: string, intent: ActionIntent): Promise<WispUnattendedDecisionOutcome> {
  try {
    return await runOutsideDbContext(() => withSystemDbAccessContext(async (): Promise<WispUnattendedDecisionOutcome> => {
      const evaluation = await evaluateWispUnattended(intent, 'sample');
      if (evaluation.ok) {
        // Unreachable: a row recorded at `ask` fails the last term
        // (`level:recorded`). Record nothing rather than a reason that is not true.
        const err = new Error(`decideWispUnattended: the sample of intent ${intentId} passed every term`);
        console.error(`[wispDecision] ${err.message}`);
        captureException(err);
        return 'not_sampled';
      }
      await testHooks.beforeSampleWrite?.(intentId);
      return (await writeWispSample(intentId, evaluation.reason)) === 1 ? 'sampled' : 'not_sampled';
    }));
  } catch (err) {
    console.error(`[wispDecision] sample fault for intent ${intentId} (nothing recorded):`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    throw new PolicyDecisionTransientError(intentId, err);
  }
}

/** D4: the decision of an Act-within-policy row, one transaction. */
async function decideCandidate(committed: ActionIntent): Promise<WispUnattendedDecisionOutcome> {
  const { id: intentId, orgId } = committed;
  let outcome: WispUnattendedDecisionOutcome;
  try {
    outcome = await runOutsideDbContext(() => withSystemDbAccessContext(async (): Promise<WispUnattendedDecisionOutcome> => {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${wispOperationLockKey(orgId, WISP_UNATTENDED_OP_KEY)}, 0))`);
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ai-exposure:${orgId}`}, 0))`);
      await testHooks.afterLocks?.(intentId);

      // Lock, then read the row afresh (the window judged after the lock wait).
      await db.select({ id: actionIntents.id }).from(actionIntents).where(eq(actionIntents.id, intentId)).for('update');
      const locked = await loadRow(intentId);
      if (candidacyOf(locked) !== 'decide' || locked!.intent.orgId !== orgId) {
        const settled = locked !== null
          && (locked.intent.status !== 'pending_approval' || locked.intent.wispUnattendedReason !== null);
        return settled ? 'lost' : 'not_candidate';
      }
      const intent = locked!.intent;
      await testHooks.afterRecheck?.(intentId);

      const evaluation = await evaluateWispUnattended(intent, 'decision');
      if (!evaluation.ok) {
        if ((await writeWispRefusal(intentId, evaluation.reason)) !== 1) throw new WispDecisionLostError();
        await testHooks.afterRefusalWrite?.(intentId);
        return 'refused';
      }
      const { consent } = evaluation;

      const [context] = await rowsOf<{ partner_id: string; policy_snapshot: AiAgentPolicySnapshot; grantor_user_id: string | null }>(sql`
        SELECT o.partner_id, r.policy_snapshot, g.grantor_user_id
          FROM organizations o
          JOIN ai_agent_runs r ON r.id = ${consent.runId}
          LEFT JOIN wisp_grants g ON g.id = ${consent.grantId}
         WHERE o.id = ${orgId}`);
      if (!context) throw new Error(`decideWispUnattended: the org or run of intent ${intentId} is missing`);

      const key = canonicalPolicyKey(intent.actionName, intent.arguments as Record<string, unknown>);
      if (key !== WISP_UNATTENDED_OP_KEY) throw new Error(`decideWispUnattended: intent ${intentId} keys as ${key}`);
      const digest = computePolicySnapshotDigest(context.policy_snapshot);

      const reservationId = await reserveRunSlot(intent, consent, context.partner_id);
      await testHooks.beforeAuthorize?.(intentId);

      const times = await authorizeWispIntent({
        intentId,
        key,
        digest,
        version: POLICY_DECIDABLE_TIER3_VERSION,
        reservationId,
        killEpoch: consent.killEpoch,
        promotionId: consent.promotionId,
      });
      if (!times) throw new WispDecisionLostError();

      // The person's path closes the other requests the same way (system scope:
      // the requests belong to other users).
      await db
        .update(approvalRequests)
        .set({ status: 'expired', decidedAt: sql`clock_timestamp()` })
        .where(and(eq(approvalRequests.intentId, intentId), eq(approvalRequests.status, 'pending')));

      await db.insert(intentOutbox).values({
        intentId,
        eventType: 'intent_approved',
        // Ids only, no argument content (spec §3.2).
        payload: { intentId, orgId },
      });

      await db.insert(auditLogs).values(buildWispDecisionAuditRow({
        intentId,
        orgId,
        actionName: intent.actionName,
        argumentDigest: intent.argumentDigest,
        consent,
        grantorUserId: context.grantor_user_id,
        level: intent.assessmentAutonomy,
        levelReason: intent.assessmentAutonomyReason,
        reservationId,
        policyAuthorizationKey: key,
        policySnapshotDigest: digest,
        policyClassificationVersion: POLICY_DECIDABLE_TIER3_VERSION,
        decidedAt: times.decidedAt,
        releaseBy: times.releaseBy,
      }));
      // Runs in the outbox consumer, outside any request; inside one, this
      // direct insert is the request's own audit row (no generic fallback).
      markRequestAuditWritten();
      return 'authorized';
    }));
  } catch (err) {
    if (err instanceof WispDecisionLostError) return 'lost';
    console.error(`[wispDecision] decision fault for intent ${intentId} (nothing recorded):`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    throw new PolicyDecisionTransientError(intentId, err);
  }
  if (outcome === 'authorized') recordActionIntentMetric(committed.source, committed.actionName, 'approved');
  return outcome;
}

/**
 * The Wisp branch of the `intent_created` consumer. Must be called from a
 * clean stack (no DB context held): its transactions are its own.
 * Throws `PolicyDecisionTransientError` on any fault, for the outbox job to
 * retry; every other outcome is returned.
 */
export async function decideWispUnattended(intentId: string): Promise<WispUnattendedDecisionOutcome> {
  const ambient = getCurrentDbAccessContext();
  if (ambient) {
    throw new Error(
      `decideWispUnattended: called with a held DB context (scope '${ambient.scope}') for intent ${intentId}; its transactions must be its own`,
    );
  }
  let loaded: LoadedRow | null;
  try {
    loaded = await runOutsideDbContext(() => withSystemDbAccessContext(() => loadRow(intentId)));
  } catch (err) {
    throw new PolicyDecisionTransientError(intentId, err);
  }
  const candidacy = candidacyOf(loaded);
  if (candidacy === null) return 'not_candidate';
  if (candidacy === 'sample') return sampleWispUnattended(intentId, loaded!.intent);
  return decideCandidate(loaded!.intent);
}
