import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { hasSatisfiedMfa, isInteractiveUserSession, type AuthContext } from '../../middleware/auth';
import { approvalRequests } from '../../db/schema/approvals';
import { actionIntents, type ActionIntent } from '../../db/schema/actionIntents';
import { organizations } from '../../db/schema/orgs';
import { isAgentIntentDecideAuthorized } from '../actionIntents/intentApprovers';
import {
  assertApprovalAssurance,
  StepUpRequiredError,
  ReauthRequiredError,
  type AssuranceDecision,
} from '../authenticatorAssurance';
import { stepUpRequiredBody } from '../stepUpRequiredBody';
import {
  decideApprovalRequest,
  requiresSessionMfaToApprove,
  SESSION_MFA_REQUIRED_BODY,
  type DecideApprovalResult,
} from './decideApprovalRequest';
import {
  APPROVAL_BATCH_MAX,
  approvalBatchGroupKey,
  approvalCrossOrgBatchKey,
  isCrossOrgBatchEligible,
  type ApprovalBatchScope,
  type ApprovalProof,
  type RiskTier,
} from '@breeze/shared';

/**
 * P2-2 (#4189): decide MANY approval cards with ONE assertion ceremony.
 *
 * A scheduled sweep proposes one intent — and therefore one approval card —
 * per device, so a fleet-wide finding lands in the approver's inbox as N
 * identical cards. Deciding them one at a time means N WebAuthn / Secure
 * Enclave ceremonies for what is, to the human, a single decision.
 *
 * The safety of collapsing those N ceremonies into one rests entirely on the
 * HOMOGENEITY rule below: the set must be one decision. Every row must be
 *   - still `pending`,
 *   - fanned out to the deciding user,
 *   - linked to a SUPERVISED, AGENT- or FLOW-ORIGINATED intent
 *     (`approvalScope === 'supervised'` AND `requestingAgentRunId != null`
 *     or `requestingFlowRunId != null`), and
 *   - in the same `(orgId, actionToolName, normalized action)` group.
 * Anything else fails the WHOLE batch with 422 and decides nothing — never a
 * partial decide off a set the approver may have misread. Four-eyes cards are
 * excluded structurally (they are never `supervised`), so the two-person rule
 * can never be satisfied by a batch tap.
 *
 * What is NOT collapsed: every row still runs the full per-row decide core
 * (`decideApprovalRequest`) — live agent-decide authority, digest binding,
 * the approval CAS, the intent fan-in, the release lease, events. Only the
 * assurance LADDER is hoisted, because the challenge it consumes is
 * single-use. A row that fails its own gates (409 on a lost race, 410 on
 * expiry, 403 on lost authority) does not stop the others; its result is
 * reported alongside theirs.
 */

/** Hard cap on one batch. Matches the inbox page size (`PENDING_PAGE_MAX`),
 *  so "select everything on this page" is always expressible in one call.
 *  Re-exported under the historical local name — the value itself lives in
 *  `@breeze/shared`'s `APPROVAL_BATCH_MAX` so the web inbox's client-side
 *  guard (#4460) can import the exact same number instead of a copy that
 *  could drift. */
export const BATCH_MAX = APPROVAL_BATCH_MAX;

/**
 * The `approvalId` namespace ONE ceremony is minted and verified under, so the
 * challenge is bound to the exact set AND direction it was issued for — a
 * challenge taken for "approve these 12" can never be replayed to deny them,
 * nor to decide a 13th card that was not in the signed set.
 *
 * Order- and duplicate-insensitive (sorted, de-duplicated) so the client's
 * selection order cannot change the key between
 * `POST /batch/assertion-challenge` and `POST /batch/decide`.
 *
 * Note this value is only ever a Redis key namespace: `assertApprovalAssurance`
 * passes `approvalId` straight through to `approval-assertion:<id>:<userId>` /
 * `mobile-assertion:<id>:<userId>` and never loads an approval row by it, so a
 * synthetic id here is safe by construction rather than by convention.
 */
export function batchAssertionKey(
  ids: string[],
  decision: 'approved' | 'denied',
  scope: ApprovalBatchScope = 'same_org',
): string {
  const canonical = [...new Set(ids)].sort().join(',');
  const digest = createHash('sha256').update(canonical, 'utf8').digest('hex');
  // The scope is part of the namespace: a challenge minted for a same-org set
  // can never be redeemed by a cross-org decide of the same ids, or vice versa.
  // `same_org` keeps its historical shape so an in-flight challenge survives a
  // deploy.
  return scope === 'cross_org' ? `batch-xorg-${decision}-${digest}` : `batch-${decision}-${digest}`;
}

/** One loaded, validated batch member. */
export interface BatchRow {
  approval: typeof approvalRequests.$inferSelect;
  intent: ActionIntent;
}

export type BatchLoadResult =
  | { ok: true; ids: string[]; rows: BatchRow[]; maxRiskTier: RiskTier }
  | { ok: false; httpStatus: number; body: Record<string, unknown> };

export type BatchRowResult = { id: string; httpStatus: number; body: Record<string, unknown> };

/**
 * Cross-org batches need the caller's session to check partner ownership and
 * org reach per row, so the scope travels with the auth that proves them.
 */
export type BatchLoadOptions =
  | { scope?: 'same_org' }
  | { scope: 'cross_org'; auth: Pick<AuthContext, 'scope' | 'partnerId' | 'canAccessOrg'> };

export type DecideApprovalBatchResult =
  | { ok: true; results: BatchRowResult[] }
  | { ok: false; httpStatus: number; body: Record<string, unknown> };

const RISK_TIER_ORDER: RiskTier[] = ['low', 'medium', 'high', 'critical'];

/**
 * A cross-org batch is only offered from a PARTNER session: the session's
 * partner is the one whose authenticator policy governs the single ceremony,
 * so every row must provably belong to it. An org-scoped session can only
 * ever reach one org anyway, so it loses nothing.
 */
export function crossOrgBatchPermitted(auth: Pick<AuthContext, 'scope' | 'partnerId'>): boolean {
  return auth.scope === 'partner' && typeof auth.partnerId === 'string' && auth.partnerId.length > 0;
}

/**
 * `(orgId, actionToolName, normalized action)` — the whole homogeneity key, for
 * ONE loaded batch member.
 *
 * The rule itself lives in `@breeze/shared`'s `approvalBatchGroupKey` (#4457),
 * NOT here: the web inbox groups its cards with that exact function, so the set
 * the server will accept and the set the approver was offered can no longer
 * drift apart. This wrapper only says which fields of a loaded row feed it — in
 * particular that `action` comes from the row's RAW `action_arguments`, which is
 * deliberately the same value `serialize` projects as the DTO's `action`, so the
 * group the server enforces is the group the approver saw on the cards.
 *
 * Exported for the cross-equivalence cases in `batchDecide.test.ts`, which
 * drive one fixture through this AND through `serialize` -> the shared key, and
 * assert the two agree.
 */
export function batchGroupKey(row: BatchRow): string {
  const args = row.approval.actionArguments as Record<string, unknown> | null;
  return approvalBatchGroupKey({
    orgId: row.intent.orgId,
    actionToolName: row.approval.actionToolName,
    action: args?.action,
  });
}

/** `(actionToolName, normalized action)` for one loaded member — the cross-org
 *  key, from the same raw `action_arguments` field {@link batchGroupKey} uses. */
export function crossOrgBatchGroupKey(row: BatchRow): string {
  const args = row.approval.actionArguments as Record<string, unknown> | null;
  return approvalCrossOrgBatchKey({ actionToolName: row.approval.actionToolName, action: args?.action });
}

/**
 * Load and validate the batch server-side. NOTHING here trusts the client's
 * claim about what these ids are: the rows and their linked intents are read
 * fresh, and every rule is re-derived from them.
 *
 * System-scoped for the same reason the inbox join is: `action_intents` is
 * org-scoped (Shape 1) and the caller's ambient request context is not
 * guaranteed to see it (a partner approver has no `organization_users` row).
 * The tenancy gate is the `approvalRequests.userId` predicate — a row that is
 * not the caller's is simply not returned, and lands in `offending`
 * indistinguishably from an id that does not exist at all.
 *
 * Expiry is deliberately NOT part of homogeneity: an expired-but-still-pending
 * row is a normal per-row outcome (410 from the decide core), not a reason to
 * refuse the whole set.
 */
export async function loadHomogeneousBatch(
  userId: string,
  approvalRequestIds: string[],
  options: BatchLoadOptions = {},
): Promise<BatchLoadResult> {
  const crossOrg = options.scope === 'cross_org' ? options.auth : null;
  if (crossOrg && !crossOrgBatchPermitted(crossOrg)) {
    return { ok: false, httpStatus: 403, body: { error: 'batch_scope_not_permitted' } };
  }
  // De-duplicate but keep the caller's order, so results come back in the
  // order the cards were selected.
  const ids = [...new Set(approvalRequestIds)];
  if (ids.length === 0) {
    return { ok: false, httpStatus: 400, body: { error: 'batch_empty' } };
  }
  if (ids.length > BATCH_MAX) {
    return { ok: false, httpStatus: 400, body: { error: 'batch_too_large', max: BATCH_MAX } };
  }

  const loaded = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ approval: approvalRequests, intent: actionIntents })
        .from(approvalRequests)
        .leftJoin(actionIntents, eq(approvalRequests.intentId, actionIntents.id))
        .where(and(eq(approvalRequests.userId, userId), inArray(approvalRequests.id, ids))),
    ),
  );

  const byId = new Map(loaded.map((r) => [r.approval.id, r]));
  const offending: string[] = [];
  const rows: BatchRow[] = [];
  for (const id of ids) {
    const found = byId.get(id);
    const intent = found?.intent ?? null;
    if (
      !found ||
      found.approval.status !== 'pending' ||
      !intent ||
      intent.approvalScope !== 'supervised' ||
      // Requester-less: an AGENT- or (tool catalog W04, #5219) FLOW-originated
      // intent — the two shapes the decide core sends through the
      // action-and-target pool branch.
      (intent.requestingAgentRunId == null && intent.requestingFlowRunId == null) ||
      // Live authorization, the SAME rule every other read surface applies
      // (`isIntentRowLiveAuthorized` in services/approvals/liveAuthorization.ts), specialised to
      // the one shape a batch member can have. Row ownership alone is a
      // durable bearer capability: the row was fanned out to a user who held
      // action-and-target authority at creation time, and nothing else
      // re-checks that they STILL do. Ordered here — before the caller can
      // reach `POST /batch/assertion-challenge`'s minting or the decide
      // ceremony — for exactly the reason the single-card challenge route
      // orders its own check ahead of the challenge: a caller who can no
      // longer act on a row must never mint (and burn) a challenge against it.
      //
      // Two halves, both from that shared rule:
      //   - the intent must still be `pending_approval` (a settled intent is
      //     nobody's to decide), and
      //   - `isAgentIntentDecideAuthorized` must still hold — the decider's
      //     current RBAC over the tool AND reach over the intent's concrete
      //     target, re-derived, never `approvals:decide` and never requester
      //     identity (which is NULL for an agent intent).
      // The decide core re-runs this per row anyway; doing it here too is the
      // same defence-in-depth double-check the single-card challenge + decide
      // pair already performs, and it is what makes the CHALLENGE route safe.
      intent.status !== 'pending_approval' ||
      !(await isAgentIntentDecideAuthorized(userId, intent))
    ) {
      offending.push(id);
      continue;
    }
    rows.push({ approval: found.approval, intent });
  }

  // Cross-org: the rules the same-org key gets for free by pinning ONE org.
  // Each failing row is offending on its own, so the client can deselect it
  // and keep the rest of the set.
  let candidates = rows;
  if (crossOrg) {
    const orgIds = [...new Set(rows.map((r) => r.intent.orgId).filter((id): id is string => !!id))];
    const owners = orgIds.length === 0
      ? []
      : await runOutsideDbContext(() =>
          withSystemDbAccessContext(() =>
            db
              .select({ id: organizations.id, partnerId: organizations.partnerId })
              .from(organizations)
              .where(inArray(organizations.id, orgIds)),
          ),
        );
    const ownerByOrg = new Map(owners.map((o) => [o.id, o.partnerId]));
    candidates = rows.filter((row) => {
      const ok =
        // Agent runs only: a flow is customer-defined automation, and its
        // effect is not the same thing in every org.
        row.intent.requestingAgentRunId != null &&
        isCrossOrgBatchEligible({
          actionToolName: row.approval.actionToolName,
          action: (row.approval.actionArguments as Record<string, unknown> | null)?.action,
        }) &&
        // Known, non-critical tiers only — enforced HERE rather than left to
        // the assurance ladder, because a deny (and an approve under an
        // opted-out policy) never reaches the L4 dead end.
        RISK_TIER_ORDER.includes(row.approval.riskTier as RiskTier) &&
        row.approval.riskTier !== 'critical' &&
        // Every org must be owned by the SESSION's partner (one identity can
        // hold memberships in several partners, and the ceremony runs under
        // this session's partner policy) and still reachable by the session.
        !!row.intent.orgId &&
        ownerByOrg.get(row.intent.orgId) === crossOrg.partnerId &&
        crossOrg.canAccessOrg(row.intent.orgId);
      if (!ok) offending.push(row.approval.id);
      return ok;
    });
  }

  // One group, decided by the FIRST eligible row — every row outside it is
  // reported so the client can deselect precisely.
  const groupKey = crossOrg ? crossOrgBatchGroupKey : batchGroupKey;
  const anchor = candidates[0];
  if (anchor) {
    const anchorKey = groupKey(anchor);
    for (const row of candidates) {
      if (groupKey(row) !== anchorKey) offending.push(row.approval.id);
    }
  }

  if (offending.length > 0) {
    return {
      ok: false,
      httpStatus: 422,
      // Reported in the caller's own id order, so the response lines up with
      // the selection the approver made.
      body: {
        error: 'batch_not_homogeneous',
        offending: ids.filter((id) => offending.includes(id)),
      },
    };
  }

  // The ceremony runs at the HIGHEST tier present, so one low-risk card can
  // never dilute the floor. An unrecognised tier ranks as `critical`, not as
  // "below low" — `indexOf` returns -1 for it, and letting that lose the max
  // would be the one direction that fails OPEN.
  const coerceTier = (tier: string): RiskTier =>
    RISK_TIER_ORDER.includes(tier as RiskTier) ? (tier as RiskTier) : 'critical';
  const maxRiskTier = rows.reduce<RiskTier>((acc, row) => {
    const tier = coerceTier(row.approval.riskTier);
    return RISK_TIER_ORDER.indexOf(tier) > RISK_TIER_ORDER.indexOf(acc) ? tier : acc;
  }, 'low');

  return { ok: true, ids, rows, maxRiskTier };
}

/**
 * Whether approving this loaded batch needs the session's MFA claim: any row
 * the decide core would gate (`requiresSessionMfaToApprove`), or the coerced
 * maximum tier (an unrecognised tier ranks as critical). Shared by the
 * decide and the challenge route, so a refused batch never reaches a ceremony.
 */
export function batchRequiresSessionMfa(loaded: { rows: BatchRow[]; maxRiskTier: RiskTier }): boolean {
  return (
    requiresSessionMfaToApprove(loaded.maxRiskTier)
    || loaded.rows.some((row) => requiresSessionMfaToApprove(row.approval.riskTier, row.intent))
  );
}

export interface DecideApprovalBatchInput {
  approvalRequestIds: string[];
  decision: 'approved' | 'denied';
  /** Defaults to `same_org`. */
  scope?: ApprovalBatchScope;
  reason?: string;
  proof?: ApprovalProof;
}

export async function decideApprovalBatch(
  auth: AuthContext,
  input: DecideApprovalBatchInput,
): Promise<DecideApprovalBatchResult> {
  // Same allowlist-of-one the single-card core asserts, applied before a row is
  // even loaded — batching must not become the one decide surface a non-human
  // principal can reach.
  if (!isInteractiveUserSession(auth)) {
    return { ok: false, httpStatus: 403, body: { error: 'human_decision_required' } };
  }

  const scope: ApprovalBatchScope = input.scope ?? 'same_org';
  const loaded = await loadHomogeneousBatch(
    auth.user.id,
    input.approvalRequestIds,
    scope === 'cross_org' ? { scope, auth } : {},
  );
  if (!loaded.ok) return loaded;

  // Session MFA for a high-or-above approve, checked for the whole set BEFORE
  // the ceremony so a refused batch never spends its single-use challenge.
  // The decide core re-checks every row (`requiresSessionMfaToApprove`); this
  // only moves the refusal ahead of the challenge. A deny is never gated.
  if (input.decision === 'approved' && batchRequiresSessionMfa(loaded) && !hasSatisfiedMfa(auth)) {
    return { ok: false, httpStatus: 403, body: { ...SESSION_MFA_REQUIRED_BODY } };
  }

  // ONE ceremony for the whole set, at the HIGHEST risk tier present — a
  // single low-risk card can never dilute the floor the batch has to clear.
  //
  // `reauthVerified` is intentionally not plumbed here: a critical (L4) card
  // therefore cannot clear the ladder in a batch and the whole set 401s
  // `reauth_required`, which is the fail-closed direction. Critical cards are
  // decided one at a time, where the re-auth is collected per decision.
  let assurance: AssuranceDecision;
  try {
    assurance = await assertApprovalAssurance({
      approvalId: batchAssertionKey(loaded.ids, input.decision, scope),
      userId: auth.user.id,
      riskTier: loaded.maxRiskTier,
      proof: input.proof,
      partnerId: auth.partnerId ?? null,
      // Every row's org: each owning partner's policy applies too (stricter
      // wins). A same-org batch has one; a cross-org batch's are all owned by
      // the session partner (checked in loadHomogeneousBatch).
      rowOrgIds: loaded.rows.map((row) => row.intent.orgId),
      decision: input.decision,
    });
  } catch (err) {
    if (err instanceof StepUpRequiredError) {
      return {
        ok: false,
        httpStatus: 403,
        body: stepUpRequiredBody(err),
      };
    }
    if (err instanceof ReauthRequiredError) {
      return { ok: false, httpStatus: 401, body: { error: 'reauth_required' } };
    }
    console.error('[approvals] batch assertion verification failed:', err);
    return { ok: false, httpStatus: 401, body: { error: 'assertion_failed' } };
  }

  // Sequential on purpose: each row opens its own decide transaction that takes
  // a `FOR UPDATE` lock on the linked intent, and running them concurrently
  // would multiply this one request's hold on the pool for no latency win worth
  // the deadlock surface (#1105 / the lock-order fix in the decide core).
  const results: BatchRowResult[] = [];
  for (const row of loaded.rows) {
    // Per-row ERROR BOUNDARY. The decide core only try/catches its own decide
    // transaction — its pre-fetch, linked-intent load,
    // `isAgentIntentDecideAuthorized`, `resolveIntentApprovers` and
    // `resolveTargetDevices` can all throw straight out of it. Bare, one such
    // throw on row N would propagate out of this function and discard the
    // response for every row that ALREADY COMMITTED its decision, leaving the
    // caller unable to tell what landed. Catching here reports that row with
    // the same `decide_failed` shape the core returns for its own transaction
    // failures and keeps going — the rows are independent, first-wins
    // transactions, so one failing does not invalidate the others.
    let outcome: DecideApprovalResult;
    try {
      outcome = await decideApprovalRequest({
        auth,
        id: row.approval.id,
        status: input.decision,
        reason: input.reason,
        // The proof is NOT re-presented per row — its challenge was consumed by
        // the batch ceremony above, and the decision it produced is what every
        // row records.
        preverifiedAssurance: assurance,
      });
    } catch (err) {
      console.error(`[approvals] batch decide failed for approval ${row.approval.id}:`, err);
      outcome = { httpStatus: 500, body: { error: 'decide_failed', retryable: true } };
    }
    results.push({ id: row.approval.id, httpStatus: outcome.httpStatus, body: outcome.body });
  }

  return { ok: true, results };
}
