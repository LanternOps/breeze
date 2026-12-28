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
 *  - `CLOSED_PROPOSAL_LIFECYCLE` / `closedProposalLifecycle(now)` (re-exported
 *    from closedProposalLifecycle.ts): the lifecycle columns every closed
 *    proposal carries. `createActionIntent`'s Record-only branch spreads the
 *    same values, so the two writers cannot drift.
 *  - `recordRefusedProposal`: the refused-proposal writer. It stores no
 *    executable payload (wave map C1, "Content columns").
 *  - `classifyCreateError`: whether a `createActionIntent` failure is a
 *    deterministic refusal (stored closed) or a fault (stored nothing).
 *
 * Import note: this module imports `ActionIntentError` from intentService.ts.
 * The lifecycle constant lives in the leaf module closedProposalLifecycle.ts,
 * which intentService.ts imports directly, so intentService.ts never imports
 * this file and there is no import cycle.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import {
  ASSESSMENT_AUTONOMY_REASON_MAX,
  WISP_PROPOSAL_REFUSAL_CODES,
  isBuiltAssessmentAutonomyLevel,
  serializeAiOrigin,
  wispAssessmentTriggerKey,
  wispProposalIdempotencyKey,
  wispRefusedErrorCode,
  type BuiltAssessmentAutonomyLevel,
  type WispProposalRefusalCode,
} from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { aiAgentRuns, aiAgents } from '../../db/schema/aiAgents';
import { organizations } from '../../db/schema/orgs';
import type { AuthContext } from '../../middleware/auth';
import { canonicalizeArguments, computeArgumentDigest } from './canonicalize';
import { CLOSED_PROPOSAL_LIFECYCLE, closedProposalLifecycle } from './closedProposalLifecycle';
import { ActionIntentError } from './intentService';
import { recordActionIntentEvent } from './metrics';
import type { RunScriptGroupTargetErrorCode } from './runScriptGroupTarget';
import { resolveWispProposalIdentity, runWispEffectGuard, type WispEffectHolder } from './wispEffectGuard';

// ---------------------------------------------------------------------------
// Lifecycle (wave map C1, "Representation")
// ---------------------------------------------------------------------------

// The lifecycle constant lives in the leaf module closedProposalLifecycle.ts
// (imported above), so intentService.ts can share it without importing this
// file. Re-exported here so tests can import every closed-proposal symbol from
// one place.
export { CLOSED_PROPOSAL_LIFECYCLE, closedProposalLifecycle };

// ---------------------------------------------------------------------------
// Refusal or fault (wave map C1b)
// ---------------------------------------------------------------------------

/**
 * `run_script { groupId }` resolution refusals (runScriptGroupTarget.ts),
 * re-thrown by `createActionIntent` with their own code. Each is a property of
 * the proposal's arguments and the org's groups, so the same proposal fails
 * the same way every run: the target cannot be resolved.
 */
const RUN_SCRIPT_GROUP_TARGET_REFUSALS = [
  'group_target_invalid',
  'group_target_not_found',
  'group_target_no_targets',
  'group_target_partner_unsupported',
  'group_target_too_large',
  'group_target_out_of_scope',
] as const satisfies readonly RunScriptGroupTargetErrorCode[];

/**
 * `diagnose_connectivity` proposal refusals (topology/aiDiagnosticApproval.ts,
 * including the gate codes it passes through), re-thrown by
 * `createActionIntent` with their own code. An assessment's ai_agent principal
 * is always refused `topology_session_required` (only a person's topology
 * session may propose one); every code is deterministic for the proposal, and
 * a database error there is not one of these codes, so it stays a fault.
 * `topology_site_mismatch` is mapped with the literal throws below. The
 * coverage test reads this family's codes from source.
 */
const TOPOLOGY_PROPOSAL_REFUSALS = [
  'topology_session_required',
  'topology_site_unavailable',
  'topology_ai_disabled',
  'ai_not_configured',
  'topology_permission_denied',
  'diagnostics_disabled',
  'graph_revision_changed',
  'diagnostic_not_plannable',
  'invalid_input',
] as const;

/** A `createActionIntent` code that is deterministic for the proposal, and the C1a code it is stored as. */
const REFUSAL_BY_ERROR_CODE: Readonly<Record<string, WispProposalRefusalCode>> = Object.freeze({
  ...Object.fromEntries(RUN_SCRIPT_GROUP_TARGET_REFUSALS.map((code) => [code, 'target_unresolved' as const])),
  ...Object.fromEntries(TOPOLOGY_PROPOSAL_REFUSALS.map((code) => [code, 'create_refused' as const])),
  agent_policy_denied: 'agent_policy_denied',
  tool_blocked: 'tool_blocked',
  coordinator_carrier_only: 'tool_blocked',
  // #12956 W03a (review B-1): a Wisp promotion is filed only by the promote
  // route, never by a tool call (an agent run included). Deterministic.
  wisp_promotion_route_only: 'tool_blocked',
  tool_not_tier3: 'not_tier3',
  site_ceiling: 'outside_ceiling',
  scope_device_invalid: 'target_not_in_org',
  org_argument_mismatch: 'target_not_in_org',
  topology_site_mismatch: 'target_not_in_org',
  scope_argument_mismatch: 'scope_argument_mismatch',
  effect_digest_unresolvable: 'effect_unpinnable',
  proposal_not_runnable: 'script_not_runnable',
  // W02 (wave map C7): the op key is over 200 characters, so the proposal has
  // no effect identity and cannot be guarded. Deterministic for the proposal.
  wisp_effect_unkeyable: 'create_refused',
  // W02 (wave map C7 Identity): a Linux service name with another systemd unit
  // suffix (or an empty name) cannot be sent as the service it names.
  wisp_service_name_unsupported: 'create_refused',
  // W02 (wave map C5): a device scope on a tool whose device arguments are not
  // its complete target — the finalizer's own `target_indirect`.
  wisp_target_indirect: 'target_indirect',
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
  /** A level a grant may store (the built list), as for `createActionIntent`. */
  level: BuiltAssessmentAutonomyLevel;
  /** The resolver's reason, 1..ASSESSMENT_AUTONOMY_REASON_MAX characters. */
  levelReason: string;
  concernId: string | null;
  /** Only a target `resolveProposalDeviceTarget` resolved and validated (wave map C5); else null. */
  target: { deviceId: string; displayName: string } | null;
}

/** The one argument a refused row keeps: a plain identifier `action`. */
const ACTION_IDENTIFIER = /^[a-z][a-z0-9_]{0,63}$/;
const ACTION_NAME_MAX = 255; // action_intents.action_name varchar(255)
const REFUSAL_CODE_SET: ReadonlySet<string> = new Set(WISP_PROPOSAL_REFUSAL_CODES);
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
 * What `recordRefusedProposal` returns.
 *  - Stored: `id` is the new row, `replayed: false`.
 *  - Replay: the proposal's own (run, ordinal) row already existed; `id` is
 *    that row, `replayed: true`.
 *  - Guarded (W02, wave map C7): a same-effect Wisp proposal on the resolved
 *    device still holds the effect. NOTHING was stored: `id` is the holder's,
 *    `replayed: true` (no row was written by this call), and
 *    `effectGuardedBy` names the holder with its status as read under the
 *    effect lock.
 */
export interface RecordRefusedProposalResult {
  id: string;
  replayed: boolean;
  effectGuardedBy?: WispEffectHolder;
}

/**
 * Stores a refused Wisp proposal closed, under the proposal's one identity
 * (run, ordinal). Atomic on `action_intents_wisp_proposal_uq`: a second writer
 * of the same identity (any outcome, any status) gets the existing row back
 * with `replayed: true`.
 *
 * W02 (wave map C7, plan D5, R7) — identity and the effect guard, in the same
 * system transaction as the insert:
 *  - The keys (`wisp_op_key`, `wisp_effect_key`) come from the FULL input the
 *    finalizer passes, never the redacted `{ action }` the row stores, under
 *    the resolved device's service-name rule (exact when no target resolved).
 *    They are stamped on every refused row that can be keyed, with or without
 *    a target: the op key is what suspension and the trust report read per
 *    org, so an early refusal keeps it too.
 *  - An unkeyable input (op key over 200 characters, which is itself how
 *    `create_refused` from `wisp_effect_unkeyable` arrives here) is stored
 *    with NULL keys and is not guarded: it has no effect identity to lock on,
 *    and refusing to store the refusal would lose the record.
 *  - Only a refusal whose C5 target resolved to a device is guarded: the lock
 *    and the holder are per device. Under the lock it reads its own
 *    (run, ordinal) row first (a replay returns it), then a holder (a hit
 *    stores nothing). A refusal is never "Record only", so rule (c) is off.
 *
 * Only the `ai_agent` principal of a run with `profile = 'assessment'` and a
 * grant may stamp `trigger_kind = 'wisp_assessment'` (wave map C4); the run is
 * read server-side and must match the input, else `wisp_input_invalid`.
 */
export async function recordRefusedProposal(input: RecordRefusedProposalInput): Promise<RecordRefusedProposalResult> {
  const principal = input.agentAuth.principal;
  // A flow run never records a Wisp proposal, even for a tool a flow may call.
  if (principal.kind === 'flow') invalid('A flow run cannot record a Wisp assessment proposal');
  if (principal.kind !== 'ai_agent' || principal.runId !== input.run.id || principal.agentId !== input.run.agentId) {
    invalid('A refused proposal is recorded only by the ai_agent principal of its own run');
  }
  if (!Number.isInteger(input.ordinal) || input.ordinal < 0) invalid('Proposal ordinal must be a non-negative integer');
  if (!REFUSAL_CODE_SET.has(input.refusal)) invalid('Unknown refusal code');
  if (!isBuiltAssessmentAutonomyLevel(input.level)) invalid('Assessment autonomy level is not built');
  if (
    typeof input.levelReason !== 'string'
    || input.levelReason.length === 0
    || input.levelReason.length > ASSESSMENT_AUTONOMY_REASON_MAX
  ) {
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

      const readOwn = async (): Promise<{ id: string } | undefined> => {
        const [own] = await db
          .select({ id: actionIntents.id })
          .from(actionIntents)
          .where(and(
            eq(actionIntents.orgId, run.orgId),
            eq(actionIntents.requestingAgentRunId, run.id),
            eq(actionIntents.idempotencyKey, idempotencyKey),
            eq(actionIntents.triggerKind, 'wisp_assessment'),
          ))
          .limit(1);
        return own;
      };
      const ids = { orgId: run.orgId, agentId: run.agentId, runId: run.id };

      // W02: identity from the FULL input, then the guard when a device resolved.
      const identity = await resolveWispProposalIdentity({
        orgId: run.orgId,
        deviceId: input.target?.deviceId ?? null,
        toolName: input.toolName,
        fullArgs: input.input,
      });
      if (identity.ok && input.target) {
        const guard = await runWispEffectGuard({
          orgId: run.orgId,
          deviceId: input.target.deviceId,
          effectKey: identity.effectKey,
          rule: identity.rule,
          newIsRecordOnly: false,
          readOwn,
        });
        if (guard.kind === 'own') return { id: guard.own.id, replayed: true, ...ids };
        if (guard.kind === 'guarded') {
          return { id: guard.holder.intentId, replayed: true, effectGuardedBy: guard.holder, ...ids };
        }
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
          // Never decided, so the strictest approval scope. The row is never
          // classified for approval either: classification_version keeps its
          // column default (0).
          approvalScope: 'four_eyes',
          idempotencyKey,
          correlationId: randomUUID(),
          // W02: NULL when the full input cannot be keyed (see the header).
          wispOpKey: identity.ok ? identity.opKey : null,
          wispEffectKey: identity.ok ? identity.effectKey : null,
        })
        // The arbiter is action_intents_wisp_proposal_uq; its predicate must
        // match the index exactly, as literal SQL, for Postgres to infer it.
        .onConflictDoNothing({
          target: [actionIntents.orgId, actionIntents.requestingAgentRunId, actionIntents.idempotencyKey],
          where: sql`${actionIntents.triggerKind} = 'wisp_assessment'`,
        })
        .returning({ id: actionIntents.id });
      if (inserted) return { id: inserted.id, replayed: false, ...ids };

      const existing = await readOwn();
      if (!existing) {
        throw new ActionIntentError('The proposal conflicted but its row could not be read back', 'idempotency_race');
      }
      return { id: existing.id, replayed: true, ...ids };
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
  return {
    id: outcome.id,
    replayed: outcome.replayed,
    ...('effectGuardedBy' in outcome && outcome.effectGuardedBy ? { effectGuardedBy: outcome.effectGuardedBy } : {}),
  };
}
