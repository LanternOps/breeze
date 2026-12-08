/**
 * Wisp autonomy ladder W03a (#12956; plan D2, D3, D7, D9; wave map C12) — the
 * Wisp promotion record: reading it, granting it, an operator revoking it.
 *
 * A Wisp promotion is a RECORD ONLY in W03a. Nothing reads it to decide an
 * intent, change a policy decision, or widen what Wisp may do. It is one row of
 * `wisp_operation_promotions` per promotion of one operation for one org,
 * approved by two different people.
 *
 * ## Validity is derived when read ({@link readWispPromotion})
 *
 * The newest row for (org, op) is valid while ALL of:
 *  - it is not revoked;
 *  - its `agent_id` is still the org's current, enabled partner baseline
 *    triage agent (the agent Wisp's evidence is keyed by);
 *  - no adverse Wisp attempt for (org, op) — wave 2's predicate, legacy rows
 *    included, ACKNOWLEDGED OR NOT — has an adverse time later than
 *    `promoted_at`.
 * The row and all three checks are read in ONE statement (one snapshot), so
 * a revoke or a baseline change committed during the read cannot pair an old
 * row with a new check.
 * Acknowledging a failure lifts a suspension; it never revives a promotion.
 * The demoter is not consulted: a demotion that fails or returns early cannot
 * keep a promotion valid. A read that throws is a fault; every caller treats a
 * fault as "not valid".
 *
 * Ordering: the grant ({@link grantWispPromotion}) runs under the per-operation
 * lock `wisp-operation:<org>:<op>` and stamps `promoted_at = clock_timestamp()`
 * after it; every adverse transition takes the same lock and stamps its own
 * time with `clock_timestamp()`. Whichever commits second sees the first, so a
 * comparison of the two times is never made across unlocked transactions.
 *
 * ## Writers (enforced by `wisp_operation_promotions_guard()`)
 *
 *  - {@link grantWispPromotion}: the promotion intent's executor only
 *    (`aiAgents/supervisedKeyGrant.ts`), in system scope, under the locks;
 *  - {@link revokeWispPromotionByOperator}: a signed-in person, in their own
 *    request context, by promotion id;
 *  - the org-merge executor (`orgMergeCustomExecutors.ts`), which revokes the
 *    survivor's promotions inside the merge transaction;
 *  - {@link revokeWispPromotionForLateFailure} (W03b): the stale-executing
 *    reaper's late-failure pass, in system scope, under the operation lock.
 * The static contracts `wispPromotionWriters.contract.test.ts` and
 * `wispPromotionReaders.contract.test.ts` hold every other file away from the
 * table.
 *
 * One read outside this file: the effect-digest pin
 * (`actionIntents/effectDigest.ts`, `manage_ai_agents`) reads the id of the
 * org's current unrevoked promotion to bind a waiting Wisp-lane request, so a
 * promotion granted, revoked or replaced while it waits fails the release. It
 * never decides validity; that is decided here, when read.
 */
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { WispPromotionInvalidBy } from '@breeze/shared';
import { assertInTransaction, db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { auditLogs } from '../../db/schema/audit';
import { wispOperationPromotions, type WispOperationPromotion } from '../../db/schema/wispOperationPromotions';
import { ANONYMOUS_ACTOR_ID } from '../auditEvents';
import { markRequestAuditWritten } from '../auditRequestTracking';
import { wispOperationLockKey } from './effectIdentity';
import { WISP_UNCONFIRMED_SQL } from './operationSuspension';
import {
  newestWispAdverseAtSql,
  WISP_ACCEPTED_DEVICE_FAILURE_SQL,
  wispPromotionPredatesLateFailureSql,
} from './wispCredit';

/** The agent kind Wisp's assessment runs as, and so the baseline its evidence is keyed by. */
export const WISP_BASELINE_AGENT_KIND = 'triage' as const;

/** Reason stored on an operator revoke that carried none (the column requires 1..500 characters). */
export const WISP_OPERATOR_REVOKE_DEFAULT_REASON = 'Removed by an operator.';

type Executor = Pick<typeof db, 'execute' | 'select'>;

export interface WispPromotionReading {
  /** The newest promotion row for (org, op), revoked or not; null when there has never been one. */
  row: WispOperationPromotion | null;
  valid: boolean;
  /** Why the newest row does not count; null when it is valid or there is none. */
  invalidBy: WispPromotionInvalidBy | null;
}

async function rowsOf<T extends Record<string, unknown>>(executor: Pick<typeof db, 'execute'>, statement: SQL): Promise<T[]> {
  return Array.from((await executor.execute(statement)) as unknown as Iterable<T>);
}

/** Join the ambient system context, or open one (the partner baseline row is invisible to an org session). */
async function inSystemDbContext<T>(fn: () => Promise<T>): Promise<T> {
  if (getCurrentDbAccessContext()?.scope === 'system') return fn();
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, 'wisp.promotions'));
}

/**
 * SQL: whether `agentIdSql` is the org's current, enabled partner baseline
 * triage agent. One baseline per (partner, kind) is live at a time
 * (`ai_agents_partner_kind_uq`).
 */
function isCurrentBaselineSql(orgId: string, agentIdSql: SQL): SQL {
  return sql`EXISTS (
    SELECT 1
      FROM ai_agents ag
      JOIN organizations o ON o.partner_id = ag.partner_id
     WHERE o.id = ${orgId}
       AND ag.id = ${agentIdSql}
       AND ag.org_id IS NULL
       AND ag.kind = ${WISP_BASELINE_AGENT_KIND}
       AND ag.disabled_at IS NULL
       AND ag.enabled
  )`;
}

/**
 * The org's current, enabled partner baseline triage agent id, or null. Read
 * only (no row lock): the same resolution the ordinary promotion executor
 * makes (organization → partner → the partner's baseline of the kind), plus
 * `enabled`. Runs in the caller's system context.
 */
export async function readWispBaselineAgentId(orgId: string, executor: Executor = db): Promise<string | null> {
  const [row] = await rowsOf<{ id: string }>(executor, sql`
    SELECT ag.id
      FROM ai_agents ag
      JOIN organizations o ON o.partner_id = ag.partner_id
     WHERE o.id = ${orgId}
       AND ag.org_id IS NULL
       AND ag.kind = ${WISP_BASELINE_AGENT_KIND}
       AND ag.disabled_at IS NULL
       AND ag.enabled
     LIMIT 1`);
  return row?.id ?? null;
}

/**
 * The newest Wisp promotion of `(orgId, opKey)` and whether it is valid now
 * (plan D3). Joins the caller's system context or opens one; `executor` is
 * used only when the caller already holds a system context. Throws on a read
 * fault: a caller treats a throw as "not valid".
 */
export async function readWispPromotion(
  orgId: string,
  opKey: string,
  executor: Executor = db,
): Promise<WispPromotionReading> {
  const inSystem = getCurrentDbAccessContext()?.scope === 'system';
  const read = async (database: Executor): Promise<WispPromotionReading> => {
    // ONE statement, so the row, its revocation, the baseline and the adverse
    // times all come from one snapshot. Two statements could pair a row read
    // before a revoke with a baseline read after it re-enabled, and call a
    // promotion valid that was valid at no moment. Both checks compare
    // database values only (`promoted_at` and the adverse times are
    // clock_timestamp() taken under the operation lock).
    const [reading] = await database
      .select({
        row: wispOperationPromotions,
        baselineCurrent: sql<boolean>`${isCurrentBaselineSql(orgId, sql`${wispOperationPromotions.agentId}`)}`,
        adverseAfter: sql<boolean>`COALESCE(${newestWispAdverseAtSql(orgId, opKey)} > ${wispOperationPromotions.promotedAt}, false)`,
      })
      .from(wispOperationPromotions)
      .where(and(eq(wispOperationPromotions.orgId, orgId), eq(wispOperationPromotions.opKey, opKey)))
      .orderBy(
        desc(wispOperationPromotions.promotedAt),
        desc(wispOperationPromotions.createdAt),
        desc(wispOperationPromotions.id),
      )
      .limit(1);
    if (!reading) return { row: null, valid: false, invalidBy: null };
    const { row } = reading;
    if (row.revokedAt !== null) return { row, valid: false, invalidBy: 'revoked' };
    if (reading.baselineCurrent !== true) return { row, valid: false, invalidBy: 'baseline_replaced' };
    if (reading.adverseAfter !== false) return { row, valid: false, invalidBy: 'adverse_after' };
    return { row, valid: true, invalidBy: null };
  };
  return inSystem ? read(executor) : inSystemDbContext(() => read(db));
}

export interface GrantWispPromotionInput {
  orgId: string;
  /** The partner baseline triage agent the evidence was keyed by, resolved under the locks. */
  agentId: string;
  opKey: string;
  promotingIntentId: string;
  requestedByUserId: string;
  approvedByUserId: string;
}

export type GrantWispPromotionResult =
  | { inserted: true; id: string }
  /** A row for this promoting intent already exists; nothing was written. */
  | { inserted: false };

/**
 * Inserts the promotion. Called ONLY by the promotion intent's executor
 * (`authorizeSupervisedKey`, Wisp lane), in its system transaction, after it
 * took `wisp-operation:<org>:<op>` and the graduation lock and recomputed
 * eligibility under them. `promoted_at` is `clock_timestamp()` at this
 * statement, which is after the operation lock. Idempotent per promoting
 * intent: a second insert for the same intent writes nothing and says so.
 */
export async function grantWispPromotion(
  input: GrantWispPromotionInput,
  executor: Executor = db,
): Promise<GrantWispPromotionResult> {
  if (getCurrentDbAccessContext()?.scope !== 'system') {
    throw new Error('grantWispPromotion must run in the promotion executor\'s system transaction');
  }
  const [row] = await rowsOf<{ id: string }>(executor, sql`
    INSERT INTO wisp_operation_promotions
      (org_id, agent_id, op_key, promoting_intent_id, requested_by_user_id, approved_by_user_id, promoted_at)
    VALUES
      (${input.orgId}, ${input.agentId}, ${input.opKey}, ${input.promotingIntentId},
       ${input.requestedByUserId}, ${input.approvedByUserId}, clock_timestamp())
    ON CONFLICT (promoting_intent_id) DO NOTHING
    RETURNING id`);
  return row ? { inserted: true, id: row.id } : { inserted: false };
}

export interface RevokeWispPromotionInput {
  orgId: string;
  /** The promotion the person was shown. Never resolved from (org, op). */
  promotionId: string;
  reason?: string | null;
}

export type RevokeWispPromotionOutcome = 'revoked' | 'already_revoked' | 'not_found';

/**
 * An operator removes one promotion, named by its id. Runs in the signed-in
 * person's own request context, recording that person: in org or partner
 * scope the guard trigger checks `revoked_by_user_id` against
 * `breeze_current_user_id()`; a system-scope login's request context is
 * `system`, where the trigger accepts an operator revoke that names a user.
 * The route supplies the person; this writer never runs without one. Only an
 * unrevoked row of `orgId` with that id changes; a stale id (already revoked,
 * or another org's) changes nothing, and a newer promotion is never touched.
 */
export async function revokeWispPromotionByOperator(
  input: RevokeWispPromotionInput,
  actor: { userId: string },
  executor: Executor = db,
): Promise<RevokeWispPromotionOutcome> {
  if (!getCurrentDbAccessContext()) {
    throw new Error('revokeWispPromotionByOperator runs in the signed-in person\'s request context');
  }
  if (!actor.userId) {
    throw new Error('revokeWispPromotionByOperator records the person who revoked');
  }
  const reason = input.reason?.trim() || WISP_OPERATOR_REVOKE_DEFAULT_REASON;
  const revoked = await rowsOf<{ id: string }>(executor, sql`
    UPDATE wisp_operation_promotions
       SET revoked_at = clock_timestamp(),
           revoked_by_user_id = ${actor.userId},
           revoked_via = 'operator',
           revoked_reason = ${reason}
     WHERE id = ${input.promotionId}
       AND org_id = ${input.orgId}
       AND revoked_at IS NULL
    RETURNING id`);
  if (revoked.length > 0) return 'revoked';
  const [existing] = await rowsOf<{ id: string }>(executor, sql`
    SELECT id FROM wisp_operation_promotions
     WHERE id = ${input.promotionId}
       AND org_id = ${input.orgId}`);
  return existing ? 'already_revoked' : 'not_found';
}

/**
 * W03b (plan D7, B24; wave map C12 "Late failure"): the reason stored on a
 * late-failure revoke. D7's sentence, exactly; the attempt is named in the
 * audit row, not here.
 */
export const WISP_LATE_FAILURE_REVOKE_REASON = 'A restart Wisp could not confirm later turned out to have failed.';

/** The audit action of a late-failure revoke (resource `wisp_operation_promotion`, as the operator revoke). */
export const WISP_LATE_FAILURE_REVOKE_AUDIT_ACTION = 'ai_agent.wisp_promotion.revoke_late_failure';

export interface RevokeWispPromotionForLateFailureInput {
  orgId: string;
  opKey: string;
  /** The policy-authorised attempt recorded `indeterminate` whose failure was accepted later. */
  intentId: string;
}

export interface RevokeWispPromotionForLateFailureResult {
  revoked: boolean;
  /** The promotion this call revoked; null when it revoked nothing. */
  promotionId: string | null;
}

type LateFailureExecutor = Pick<typeof db, 'execute' | 'insert'>;

/**
 * A failure learned late ends the promotion (plan D7 "Late failure pass").
 * Called by the stale-executing reaper's late-failure pass for a
 * policy-authorised attempt recorded `indeterminate` ("could not confirm")
 * whose bound command now has an accepted `failed` result, acknowledged or
 * not. It revokes the org's unrevoked Wisp promotion of the operation in ONE
 * statement: `revoked_at = clock_timestamp()`, `revoked_via = 'late_failure'`,
 * no person, {@link WISP_LATE_FAILURE_REVOKE_REASON}; and writes the audit row
 * (actor system, the attempt named) in the same transaction. The attempt
 * keeps its disposition and acknowledgement; nothing else is written.
 *
 * Runs on the CALLER's system transaction, which must already hold the
 * per-operation lock `pg_advisory_xact_lock(hashtextextended(
 * 'wisp-operation:<org>:<op>', 0))` (C7): the lock the grant, the terminal
 * transitions and the acknowledgement take, so the revocation time is ordered
 * against `promoted_at` and the verdict times. It checks that this
 * transaction holds the lock and throws when it does not, rather than take it
 * itself after other locks.
 *
 * Each accepted failure is processed once, keyed by the time the device's
 * failure was accepted (`WISP_LATE_FAILURE_ACCEPTED_AT_SQL`): it revokes the
 * unrevoked promotion only when that promotion was in force when the failure
 * was accepted (`wispPromotionPredatesLateFailureSql`). A promotion two
 * people granted after it was earned on credit after it (the failure starts
 * the earning window in `wispCredit.ts`), so the same failure seen again on a
 * later pass never ends it, while a different attempt's failure accepted
 * after that grant does. Nothing is revoked when there is no unrevoked
 * promotion, or while the bound command holds no accepted `failed` result.
 *
 * Throws (a fault, nothing written) outside system scope, without the lock, or
 * for an attempt that is not a policy-authorised attempt of this org and
 * operation recorded `indeterminate`.
 */
export async function revokeWispPromotionForLateFailure(
  input: RevokeWispPromotionForLateFailureInput,
  executor: LateFailureExecutor = db,
): Promise<RevokeWispPromotionForLateFailureResult> {
  if (getCurrentDbAccessContext()?.scope !== 'system') {
    throw new Error('revokeWispPromotionForLateFailure must run in the reaper\'s system transaction');
  }
  assertInTransaction('revokeWispPromotionForLateFailure');
  // Ids as Postgres renders a uuid; the lock string must be byte-identical to
  // the one every other holder takes.
  const orgId = input.orgId.trim().toLowerCase();
  const intentId = input.intentId.trim().toLowerCase();
  const { opKey } = input;

  // pg_advisory_xact_lock(bigint) is recorded with the key's high 32 bits as
  // classid, its low 32 bits as objid, and objsubid 1.
  const [lock] = await rowsOf<{ held: boolean }>(executor, sql`
    SELECT EXISTS (
      SELECT 1
        FROM pg_locks l
        CROSS JOIN (SELECT hashtextextended(${wispOperationLockKey(orgId, opKey)}, 0) AS k) h
       WHERE l.locktype = 'advisory'
         AND l.pid = pg_backend_pid()
         AND l.granted
         AND l.objsubid = 1
         AND l.classid::bigint = ((h.k >> 32) & 4294967295)
         AND l.objid::bigint = (h.k & 4294967295)
    ) AS held`);
  if (lock?.held !== true) {
    throw new Error('revokeWispPromotionForLateFailure: the caller must hold the operation lock wisp-operation:<org>:<op>');
  }

  const [attempt] = await rowsOf<{ unconfirmed: boolean }>(executor, sql`
    SELECT ${WISP_UNCONFIRMED_SQL} AS unconfirmed
      FROM action_intents a
     WHERE a.id = ${intentId}
       AND a.org_id = ${orgId}
       AND a.wisp_op_key = ${opKey}`);
  if (attempt?.unconfirmed !== true) {
    throw new Error('revokeWispPromotionForLateFailure: not a policy-authorised attempt of this operation that Wisp could not confirm');
  }

  const revoked = await rowsOf<{ id: string }>(executor, sql`
    UPDATE wisp_operation_promotions AS p
       SET revoked_at = clock_timestamp(),
           revoked_via = 'late_failure',
           revoked_by_user_id = NULL,
           revoked_reason = ${WISP_LATE_FAILURE_REVOKE_REASON}
     WHERE p.org_id = ${orgId}
       AND p.op_key = ${opKey}
       AND p.revoked_at IS NULL
       AND EXISTS (
         SELECT 1
           FROM action_intents a
           JOIN device_commands dc ON dc.id = a.wisp_command_id
          WHERE a.id = ${intentId}
            AND a.org_id = ${orgId}
            AND ${WISP_ACCEPTED_DEVICE_FAILURE_SQL}
            AND ${wispPromotionPredatesLateFailureSql()})
    RETURNING p.id`);
  const promotionId = revoked[0]?.id ?? null;
  if (promotionId === null) return { revoked: false, promotionId: null };

  // In the caller's transaction: the revoke and its audit row commit or roll
  // back together. Identifiers only.
  await executor.insert(auditLogs).values({
    orgId,
    actorType: 'system',
    actorId: ANONYMOUS_ACTOR_ID,
    action: WISP_LATE_FAILURE_REVOKE_AUDIT_ACTION,
    resourceType: 'wisp_operation_promotion',
    resourceId: promotionId,
    details: { promotionId, opKey, intentId, revokedVia: 'late_failure' },
    result: 'success',
    initiatedBy: 'automation',
  });
  // Runs in the reaper, outside any request; inside one, this direct insert is
  // the request's own audit row and the generic fallback must not add another.
  markRequestAuditWritten();
  return { revoked: true, promotionId };
}
