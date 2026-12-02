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
 *    survivor's promotions inside the merge transaction.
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
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { wispOperationPromotions, type WispOperationPromotion } from '../../db/schema/wispOperationPromotions';
import { newestWispAdverseAtSql } from './wispCredit';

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

async function rowsOf<T extends Record<string, unknown>>(executor: Executor, statement: SQL): Promise<T[]> {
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
