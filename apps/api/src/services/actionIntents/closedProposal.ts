/**
 * Closed Wisp proposals (#12956, wave map C1 / C1a / C1b).
 *
 * A proposal that nobody may accept is stored as one `action_intents` row that
 * is already terminal at insert: `status 'cancelled'`, its reason in
 * `error_code` (`wisp_record_only`, or `wisp_refused:<refusal code>`), and
 * `policy_decision_state 'human_required'` so the deferred policy fan-out CAS
 * can never pick it up. It gets no `approval_requests`, `intent_outbox` or
 * `ai_unattended_exposure` row and sends no notification.
 *
 * This module holds:
 *  - `CLOSED_PROPOSAL_LIFECYCLE` / `closedProposalLifecycle(now)`: the lifecycle
 *    columns every closed proposal carries. `createActionIntent`'s Record-only
 *    branch spreads the same values, so the two writers cannot drift.
 *  - `recordRefusedProposal`: the refused-proposal writer. It stores no
 *    executable payload (wave map C1, "Content columns").
 *  - `classifyCreateError`: whether a `createActionIntent` failure is a
 *    deterministic refusal (stored closed) or a fault (stored nothing).
 *
 * Import note: this module imports `ActionIntentError` from intentService.ts,
 * and intentService.ts imports the lifecycle constant from here. Neither side
 * may read the other's bindings at module top level (only inside functions),
 * which keeps the cycle safe.
 */
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
  ASSESSMENT_AUTONOMY_LEVELS,
  ASSESSMENT_AUTONOMY_REASON_MAX,
  WISP_PROPOSAL_REFUSAL_CODES,
  serializeAiOrigin,
  wispAssessmentTriggerKey,
  wispProposalIdempotencyKey,
  wispRefusedErrorCode,
  type AssessmentAutonomyLevel,
  type WispProposalRefusalCode,
} from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { aiAgentRuns, aiAgents } from '../../db/schema/aiAgents';
import { organizations } from '../../db/schema/orgs';
import type { AuthContext } from '../../middleware/auth';
import { canonicalizeArguments, computeArgumentDigest } from './canonicalize';
import { ActionIntentError } from './intentService';
import { recordActionIntentEvent } from './metrics';

// ---------------------------------------------------------------------------
// Lifecycle (wave map C1, "Representation")
// ---------------------------------------------------------------------------

/**
 * The lifecycle columns of every closed proposal that do not depend on the
 * insert time. `error_code` is not here: it is per outcome. The insert-time
 * columns (`decided_at`, `expires_at`, `approval_expires_at`) come from
 * `closedProposalLifecycle(now)`; a writer spreads that, never this alone.
 */
export const CLOSED_PROPOSAL_LIFECYCLE = Object.freeze({
  status: 'cancelled' as const,
  // Load-bearing: the deferred policy fan-out CAS only matches 'unattempted'.
  policyDecisionState: 'human_required' as const,
  policyAuthorizationKey: null,
  policySnapshotDigest: null,
  policyClassificationVersion: null,
  policyReservationId: null,
  policyKillEpoch: null,
  decidedByUserId: null,
  decidedVia: null,
  decidedAssuranceLevel: null,
  releaseBy: null,
  // Never the refusal reason: retention nulls `result` on terminal rows.
  result: null,
});

/**
 * `CLOSED_PROPOSAL_LIFECYCLE` plus the insert-time columns. `expires_at` is
 * NOT NULL and the reaper reads both deadlines; neither matters for a row
 * that is terminal from its first write, so both are the insert time.
 */
export function closedProposalLifecycle(now: Date) {
  return {
    ...CLOSED_PROPOSAL_LIFECYCLE,
    decidedAt: now,
    expiresAt: now,
    approvalExpiresAt: now,
  };
}

// ---------------------------------------------------------------------------
// Refusal or fault (wave map C1b)
// ---------------------------------------------------------------------------

/** A `createActionIntent` code that is deterministic for the proposal, and the C1a code it is stored as. */
const REFUSAL_BY_ERROR_CODE: Readonly<Record<string, WispProposalRefusalCode>> = Object.freeze({
  agent_policy_denied: 'agent_policy_denied',
  tool_blocked: 'tool_blocked',
  coordinator_carrier_only: 'tool_blocked',
  tool_not_tier3: 'not_tier3',
  site_ceiling: 'outside_ceiling',
  scope_device_invalid: 'target_not_in_org',
  org_argument_mismatch: 'target_not_in_org',
  topology_site_mismatch: 'target_not_in_org',
  scope_argument_mismatch: 'scope_argument_mismatch',
  effect_digest_unresolvable: 'effect_unpinnable',
  proposal_not_runnable: 'script_not_runnable',
});

/** Refusal-class `createActionIntent` codes: stored as a closed `wisp_refused:<code>` row. */
export const REFUSAL_ERROR_CODES: readonly string[] = Object.freeze(Object.keys(REFUSAL_BY_ERROR_CODE));

/**
 * Fault-class codes: transient, or a caller bug that must surface. The
 * finalizer stores nothing and fails the item, so the next assessment proposes
 * again. Listed for the coverage test; any code in neither list is a fault too.
 */
export const FAULT_ERROR_CODES: readonly string[] = Object.freeze([
  // transient or wrapping
  'fanout_failed',
  'idempotency_race',
  'idempotency_conflict',
  'agent_run_invalid',
  'agent_target_invalid',
  'org_resolution_failed',
  'connection_unavailable',
  'operation_replay',
  'too_many_pending_actions',
  // inputs an assessment never passes
  'agent_source_mismatch',
  'builtin_intent_invalid',
  'external_tool_not_allowed_for_agent',
  'flow_run_invalid',
  'flow_source_mismatch',
  'flow_target_invalid',
  'invalid_binding',
  'invalid_correlation_id',
  'invalid_external_tool',
  'invalid_invoked_flow',
  'invalid_scope',
  'invoked_flow_not_allowed',
  'mcp_proposal_autonomy_not_allowed',
  'plan_approval_invalid',
  'principal_not_supported',
  'scope_not_allowed',
  'scope_ticket_invalid',
  'task_context_invalid',
  'task_context_not_allowed',
  'tool_not_in_agent_allowlist',
  // the Wisp input guards
  'wisp_input_invalid',
  'idempotency_key_reserved',
]);

export type CreateErrorClass = { kind: 'refusal'; code: WispProposalRefusalCode } | { kind: 'fault' };

/** Wave map C1b. An unknown code is a fault: fail closed to "not stored". */
export function classifyCreateError(err: ActionIntentError): CreateErrorClass {
  const code = Object.prototype.hasOwnProperty.call(REFUSAL_BY_ERROR_CODE, err.code)
    ? REFUSAL_BY_ERROR_CODE[err.code]
    : undefined;
  return code ? { kind: 'refusal', code } : { kind: 'fault' };
}

// ---------------------------------------------------------------------------
// recordRefusedProposal
// ---------------------------------------------------------------------------

export interface RecordRefusedProposalInput {
  agentAuth: AuthContext;
  run: { id: string; orgId: string; agentId: string };
  partnerId: string;
  ordinal: number;
  toolName: string;
  input: Record<string, unknown>;
  reason: string;
  tier: number;
  refusal: WispProposalRefusalCode;
  level: AssessmentAutonomyLevel;
  levelReason: string;
  concernId: string | null;
  /** Only a target `resolveProposalDeviceTarget` resolved and validated (wave map C5); else null. */
  target: { deviceId: string; displayName: string } | null;
}

/** The one argument a refused row keeps: a plain identifier `action`. */
const ACTION_IDENTIFIER = /^[a-z][a-z0-9_]{0,63}$/;
const ACTION_NAME_MAX = 255; // action_intents.action_name varchar(255)
const REFUSAL_CODE_SET: ReadonlySet<string> = new Set(WISP_PROPOSAL_REFUSAL_CODES);
const LEVEL_SET: ReadonlySet<string> = new Set(ASSESSMENT_AUTONOMY_LEVELS);
const TARGET_NOT_RESOLVED = 'Target not resolved';

function invalid(message: string): never {
  throw new ActionIntentError(message, 'wisp_input_invalid');
}

/** No executable payload: `{ action }` only when it is a plain identifier, else nothing. */
function redactedArguments(input: Record<string, unknown>): Record<string, unknown> {
  const action = input.action;
  return typeof action === 'string' && ACTION_IDENTIFIER.test(action) ? { action } : {};
}

function clampTier(tier: number): number {
  return Math.min(4, Math.max(1, Math.trunc(tier)));
}

/**
 * Stores a refused Wisp proposal closed, under the proposal's one identity
 * (run, ordinal). Atomic on `action_intents_wisp_proposal_uq`: a second writer
 * of the same identity (any outcome, any status) gets the existing row back
 * with `replayed: true`. There is no lookup before the insert.
 *
 * Only the `ai_agent` principal of a run with `profile = 'assessment'` and a
 * grant may stamp `trigger_kind = 'wisp_assessment'` (wave map C4); the run is
 * read server-side and must match the input, else `wisp_input_invalid`.
 */
export async function recordRefusedProposal(input: RecordRefusedProposalInput): Promise<{ id: string; replayed: boolean }> {
  const principal = input.agentAuth.principal;
  if (principal.kind !== 'ai_agent' || principal.runId !== input.run.id || principal.agentId !== input.run.agentId) {
    invalid('A refused proposal is recorded only by the ai_agent principal of its own run');
  }
  if (!Number.isInteger(input.ordinal) || input.ordinal < 0) invalid('Proposal ordinal must be a non-negative integer');
  if (!REFUSAL_CODE_SET.has(input.refusal)) invalid('Unknown refusal code');
  if (!LEVEL_SET.has(input.level)) invalid('Unknown assessment autonomy level');
  if (typeof input.levelReason !== 'string' || input.levelReason.length > ASSESSMENT_AUTONOMY_REASON_MAX) {
    invalid('Assessment autonomy reason is missing or too long');
  }
  if (!Number.isFinite(input.tier)) invalid('Proposal tier must be a finite number');
  if (!input.toolName || input.toolName.length > ACTION_NAME_MAX) invalid('Proposal tool name is missing or too long');

  const idempotencyKey = wispProposalIdempotencyKey(input.run.id, input.ordinal);
  const args = redactedArguments(input.input);
  const argumentDigest = computeArgumentDigest(canonicalizeArguments(args));
  const errorCode = wispRefusedErrorCode(input.refusal);
  const triggerKey = wispAssessmentTriggerKey(input.concernId);

  // runOutsideDbContext is load-bearing: a bare system wrapper inside an
  // ambient request context is a passthrough, and these reads and the insert
  // must not run under whatever org context the caller holds.
  const outcome = await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const [run] = await db
        .select({
          id: aiAgentRuns.id,
          agentId: aiAgentRuns.agentId,
          orgId: aiAgentRuns.orgId,
          profile: aiAgentRuns.profile,
          grantId: aiAgentRuns.grantId,
          partnerId: organizations.partnerId,
          agentName: aiAgents.name,
        })
        .from(aiAgentRuns)
        .innerJoin(organizations, eq(organizations.id, aiAgentRuns.orgId))
        .innerJoin(aiAgents, eq(aiAgents.id, aiAgentRuns.agentId))
        .where(eq(aiAgentRuns.id, input.run.id))
        .limit(1);
      if (
        !run
        || run.agentId !== input.run.agentId
        || run.orgId !== input.run.orgId
        || run.profile !== 'assessment'
        || !run.grantId
        || run.partnerId !== input.partnerId
      ) {
        invalid('The run is missing, is not a granted assessment run, or does not match the proposal');
      }

      const [inserted] = await db
        .insert(actionIntents)
        .values({
          ...closedProposalLifecycle(new Date()),
          errorCode,
          orgId: run.orgId,
          partnerId: run.partnerId,
          triggerKind: 'wisp_assessment',
          triggerRefId: run.id,
          triggerKey,
          assessmentAutonomy: input.level,
          assessmentAutonomyReason: input.levelReason,
          // Agent intents are requester-less: the run is the actor root
          // (action_intents_one_actor_chk / _agent_origin_chk / _agent_source_chk).
          requestedByUserId: null,
          requestingAgentRunId: run.id,
          source: 'ai_agent',
          originPrincipalKind: 'ai_agent',
          originPrincipalId: run.agentId,
          ...serializeAiOrigin(input.agentAuth.aiOrigin),
          requestingClientLabel: run.agentName,
          // Scope only from a target C5 resolved and validated.
          scopeKind: input.target ? ('device' as const) : null,
          scopeDeviceId: input.target?.deviceId ?? null,
          // action_intents.operation_key is task-only (action_intents_task_link_chk).
          taskId: null,
          taskStepKey: null,
          operationKey: null,
          actionName: input.toolName,
          arguments: args,
          argumentDigest,
          effectDigest: null,
          targetSummary: input.target?.displayName || TARGET_NOT_RESOLVED,
          impactSummary: `Not sent for approval: ${input.refusal}`,
          reason: input.reason || null,
          riskTier: clampTier(input.tier),
          // Never classified (no guardrail ran) and never decided: the
          // strictest scope, and the column default for the version.
          approvalScope: 'four_eyes',
          idempotencyKey,
          correlationId: randomUUID(),
        })
        // The arbiter is action_intents_wisp_proposal_uq; its predicate must
        // match the index exactly for Postgres to infer it.
        .onConflictDoNothing({
          target: [actionIntents.orgId, actionIntents.requestingAgentRunId, actionIntents.idempotencyKey],
          where: eq(actionIntents.triggerKind, 'wisp_assessment'),
        })
        .returning({ id: actionIntents.id });
      if (inserted) return { id: inserted.id, replayed: false, orgId: run.orgId, agentId: run.agentId, runId: run.id };

      const [existing] = await db
        .select({ id: actionIntents.id })
        .from(actionIntents)
        .where(and(
          eq(actionIntents.orgId, run.orgId),
          eq(actionIntents.requestingAgentRunId, run.id),
          eq(actionIntents.idempotencyKey, idempotencyKey),
          eq(actionIntents.triggerKind, 'wisp_assessment'),
        ))
        .limit(1);
      if (!existing) {
        throw new ActionIntentError('The proposal conflicted but its row could not be read back', 'idempotency_race');
      }
      return { id: existing.id, replayed: true, orgId: run.orgId, agentId: run.agentId, runId: run.id };
    }),
  );

  if (!outcome.replayed) {
    recordActionIntentEvent({
      orgId: outcome.orgId,
      intentId: outcome.id,
      actionName: input.toolName,
      argumentDigest,
      source: 'ai_agent',
      outcome: 'cancelled',
      actorType: 'ai_agent',
      details: {
        errorCode,
        agentId: outcome.agentId,
        agentRunId: outcome.runId,
        triggerKind: 'wisp_assessment',
        triggerRefId: outcome.runId,
        triggerKey,
      },
    });
  }
  return { id: outcome.id, replayed: outcome.replayed };
}
