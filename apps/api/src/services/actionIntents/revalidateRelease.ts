import type { ActionIntent } from '../../db/schema/actionIntents';
import type { AuthContext } from '../../middleware/auth';
import { getToolTier } from '../aiTools';
import { checkPermissionRequirements, checkToolPermission } from '../aiGuardrails';
import { loadTenantToolBindingState, loadTenantToolForExecution, type TenantToolDescriptor } from '../toolSources/resolver';
import { tenantToolPermissionRequirement } from '../toolSources/guardrails';
import { getActiveOrgTenant } from '../tenantStatus';
import { policyDecideEnabled } from '../../config/env';
import { validateAuthorizationKeys } from './policyDecidable';
import { buildAuthContextForIntent } from './actorContext';
import { releaseActionTakesPartnerAxis } from './partnerAxisReleaseActions';
import { isMcpOriginIntent } from '../mcpIntentEligibility';
import {
  checkAgentReleaseAuthority,
  checkWispUnattendedReleaseAuthority,
  type WispUnattendedReleaseCheck,
} from './agentReleaseAuthority';
import { checkFlowReleaseAuthority } from '../flows/releaseAuthority';
import { isFlowToolName } from '../flows/toolNames';
import { isFlowBuiltinIntent } from '../flows/builtins/intentKind';
import { flowBuiltinTierFor } from '@breeze/shared';
import { isOrgWideGovernanceIntent } from './orgWideGovernanceTools';
import { APPROVER_SCOPE_REQUIRED, approverRefusal, isPartnerSideAction, mayHavePartnerWideEffect } from './partnerWideEffect';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../siteCeilingAccess';
import { IntentScopeLostError } from './intentTargetScope';
import { canonicalizeArguments, computeArgumentDigest } from './canonicalize';
import { revalidateScriptReviewerEvidence } from './scriptReviewerAutonomy';
import { refuseForeignTargetRelease } from './intentTargetRelease';
import { checkSweepScheduleBrake } from '../aiAgents/sweepActMode';
import { captureException } from '../sentry';
import {
  checkPlanEffectMembershipSystem,
  checkToolCeiling,
  loadTaskAgentToolAllowlists,
} from '../aiOperator/planApproval';
import { planOrdinalFromOperationKey } from '../aiOperator/operationKey';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { callerAction, loadPinnedCallerBackend } from './callerTarget';
import { requireCallerVerification } from '../callerVerification/gate';
import { getEffectivePolicy } from '../callerVerification/policy';
import {
  CallerVerificationRequiredError, CallerVerificationValidationError, type CallerVerificationRefusal,
} from '../callerVerification/errors';
import { CALLER_VERIFICATION_REQUIRED_CODE } from '../callerVerification/refusal';

/**
 * Shared release-time revalidation for an approved action intent (spec
 * docs/superpowers/specs/ai-mcp/2026-07-18-action-intents-approval-layer-design.md
 * §5 step 2). Extracted so the TWO release paths — the durable
 * `jobs/intentReleaseWorker.ts` and the inline chat path in
 * `services/aiAgentSdk.ts` — run the IDENTICAL fail-closed checks. Previously
 * only the worker revalidated; the inline path executed the still-live chat
 * session's tool under the ORIGINAL `session.auth` the moment it won the
 * `approved -> executing` CAS, so a requester demoted, deactivated, or stripped
 * of org access during the approval wait still had their action executed if the
 * live session won the race against the worker.
 *
 * Returns the freshly-rebuilt actor `auth` on success. Callers decide how to
 * EXECUTE: the worker executes under this rebuilt context; the inline chat path
 * executes under its live `session.toolAuth` (which alone carries the
 * session-aware M365/Google connection context — and, for device-bound
 * sessions since #3087, is narrowed to the session/device org, whereas
 * `session.auth` stays the raw login context) — but only AFTER this returns
 * ok, i.e. only once the requester's CURRENT authorization has been
 * re-proven. The two describe the same user, not the same reach: the rebuilt
 * `auth` is cut to the intent's org, while a partner session's `toolAuth` may
 * reach several. That is why the target's org is compared here
 * (`refuseForeignTargetRelease`) and not left to the handler's own reach.
 *
 * Every failure carries the same `errorCode` the worker has always CASed
 * `executing -> failed` with, so audit/metrics semantics are unchanged.
 */
export type IntentReleaseRevalidation =
  | {
      ok: true;
      auth: AuthContext;
      /**
       * Tool catalog W01 PR B (#5216): set iff the intent carries an external
       * tool binding (`tool_source_tool_id`). The descriptor the releaser
       * must dispatch through (`executeTenantTool`) — reloaded HERE under
       * the rebuilt actor's owner predicate, so the release never trusts a
       * descriptor a chat session captured hours ago. Absent for every core
       * intent, whose release path is unchanged.
       */
      tenantTool?: TenantToolDescriptor;
    }
  | { ok: false; errorCode: string; details?: Record<string, unknown> };

/**
 * Tool catalog W01 PR B (#5216) — the external-tool half of check (b) below.
 * An approved intent bound to a `tool_source_tools` row + revision may run
 * only if the LIVE row still says what the approver saw:
 *   - row gone / disabled / removed          → `external_tool_disabled`
 *   - source no longer `active`              → `external_tool_source_unavailable`
 *   - revision differs (schema/desc changed) → `external_tool_drift`
 * Classified from an unfiltered by-id read so the audit `error_code` names
 * the cause; the actor-scoped owner/kill-switch reload happens later, in
 * `revalidateExternalToolForActor`, once the rebuilt auth exists.
 */
async function revalidateExternalToolBinding(
  intent: ActionIntent,
): Promise<{ ok: true } | { ok: false; errorCode: string; details?: Record<string, unknown> }> {
  const toolId = intent.toolSourceToolId!;
  // The pairing CHECK makes a half-binding unreachable through the app;
  // treat one as drift rather than comparing against NULL.
  if (!intent.toolRevision) {
    return { ok: false, errorCode: 'external_tool_drift', details: { reason: 'intent carries no tool_revision' } };
  }
  // A THROW here (Postgres blip mid-release) must not escape: the intent is
  // already CAS'd `executing`, the release job carries no BullMQ retry, and an
  // escaping error strands it until the 20-minute stale-executing reaper
  // rewrites the cause as the generic `execution_lost`. Fail closed and
  // CATEGORIZED instead, exactly like the worker's own `digest_check_failed`
  // treatment of a throwing effect-digest recompute — and like
  // `executeTenantToolDetailed`'s own defensive wrapper around this same
  // loader (toolSources/execute.ts).
  let live: Awaited<ReturnType<typeof loadTenantToolBindingState>>;
  try {
    live = await loadTenantToolBindingState(toolId);
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    return {
      ok: false,
      errorCode: 'external_tool_check_failed',
      details: { toolSourceToolId: toolId, reason: err instanceof Error ? err.message : String(err) },
    };
  }
  if (!live || !live.tool.enabled || live.tool.removedAt) {
    return {
      ok: false,
      errorCode: 'external_tool_disabled',
      details: { toolSourceToolId: toolId, reason: !live ? 'tool row missing' : live.tool.removedAt ? 'tool removed' : 'tool disabled' },
    };
  }
  if (live.source.status !== 'active') {
    return {
      ok: false,
      errorCode: 'external_tool_source_unavailable',
      details: { toolSourceToolId: toolId, sourceId: live.source.id, sourceStatus: live.source.status },
    };
  }
  if (live.tool.revision !== intent.toolRevision) {
    return {
      ok: false,
      errorCode: 'external_tool_drift',
      details: { toolSourceToolId: toolId, approvedRevision: intent.toolRevision, currentRevision: live.tool.revision },
    };
  }
  return { ok: true };
}

/**
 * Wave 5 Part B (#3827) — the policy-evidence checks specific to a
 * `decidedVia: 'policy'` intent, run BEFORE the (DB-backed)
 * `checkAgentReleaseAuthority` call so a cheap, purely-local failure never
 * pays for the extra round trips. NEVER touches `approval_requests` — a
 * policy-decided intent has no approval row BY DESIGN (the whole point of
 * policy-decide is skipping human fanout), and nothing in this module or
 * `policyDecide.ts` ever inserts one; see the plan header's "NEVER synthesize
 * a human approval row" constraint.
 *
 * All three failure kinds share `policy_authorization_revoked` —
 * `checkAgentReleaseAuthority`'s own stricter predicate (agentReleaseAuthority.ts)
 * uses the SAME errorCode for its supervisedActionKeys/mode re-check, so
 * every "the authorization behind this decision no longer holds" failure
 * reads as one thing to an operator scanning `error_code`, not four
 * near-synonyms.
 */
function checkPolicyDecisionEvidence(
  intent: ActionIntent,
): { ok: true } | { ok: false; errorCode: string; details?: Record<string, unknown> } {
  // Provenance present: the five columns `runAuthorizeTransaction` stamps
  // together, atomically, at decision time (policyDecide.ts). Missing any
  // one is a data-integrity anomaly this branch should never legitimately
  // reach — fail closed rather than trust a partial record.
  if (
    !intent.policyAuthorizationKey
    || !intent.policySnapshotDigest
    || intent.policyClassificationVersion === null
    || !intent.policyReservationId
    || intent.policyKillEpoch === null
    || intent.policyKillEpoch === undefined
  ) {
    return {
      ok: false,
      errorCode: 'policy_authorization_revoked',
      details: { reason: 'policy decision provenance is incomplete' },
    };
  }

  // The mechanism itself must still be live — an operator emergency-flipping
  // BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED off must stop an already-
  // authorized-but-not-yet-released intent from executing unattended, same
  // as it stops a new one from ever being attempted (policyDecide.ts).
  if (!policyDecideEnabled()) {
    return {
      ok: false,
      errorCode: 'policy_authorization_revoked',
      details: { reason: 'policy-decide is disabled' },
    };
  }

  // The registry entry that authorized this key must still exist AND still
  // be headlessCompatible/non-four_eyes/non-secret — `validateAuthorizationKeys`
  // is the SAME defense-in-depth re-classification `attemptPolicyDecision`
  // ran at decision time (policyDecidable.ts), re-run here against whatever
  // POLICY_DECIDABLE_TIER3 looks like NOW. A registry drop between decision
  // and release is exactly what this catches.
  const registryCheck = validateAuthorizationKeys([intent.policyAuthorizationKey]);
  if (registryCheck.ok.length === 0) {
    return {
      ok: false,
      errorCode: 'policy_authorization_revoked',
      details: {
        key: intent.policyAuthorizationKey,
        reason: registryCheck.rejected[0]?.reason ?? 'no longer registered in POLICY_DECIDABLE_TIER3',
      },
    };
  }

  return { ok: true };
}

/**
 * P2-4 Task A3 (#4191) — a `decidedVia: 'ticket_autonomy'` row (creation-
 * transaction ticket autonomy, `services/actionIntents/ticketAutonomy.ts`)
 * shares the policy-decided row's defining shape: no `approval_requests`
 * row by construction, no human ever reviewed it. Unlike a policy-decided
 * row, it carries NONE of the five `policyAuthorizationKey`/
 * `policySnapshotDigest`/`policyClassificationVersion`/`policyReservationId`/
 * `policyKillEpoch` provenance columns — those are written ONLY by
 * `runAuthorizeTransaction` (policyDecide.ts) — so `checkPolicyDecisionEvidence`
 * (policy-specific: it re-validates the POLICY_DECIDABLE_TIER3 registry
 * entry) must never run for one; release authority for it comes entirely
 * from `checkAgentReleaseAuthority`'s own structural re-check below, same as
 * every human-approved agent intent.
 */
function isSystemDecided(intent: ActionIntent): boolean {
  return intent.decidedVia === 'policy'
    || intent.decidedVia === 'ticket_autonomy'
    // W04 (#5612): the unattended script lane. Same defining shape — no
    // approval_requests row by construction, no human ever reviewed it —
    // decided at creation like ticket_autonomy, not by a post-commit attempt.
    || intent.decidedVia === 'script_reviewer';
}

/**
 * The approver must STILL hold the partner axis at release, and an intent with no
 * recorded approver has nobody to hold it. Loaded on demand: only a registered action
 * reaches this, and every other release keeps its import graph.
 *
 * A throw must not escape: the intent is already CAS'd `executing`, and an escaping
 * error leaves it to the stale-executing reaper's generic `execution_lost`. A failed
 * read refuses under its own code, so nobody reads it as the approver lacking authority.
 */
async function refuseApproverRelease(
  intent: ActionIntent,
): Promise<{ ok: false; errorCode: string; details: Record<string, unknown> } | null> {
  try {
    const { isApproverInAudience, resolveApproverAudience } = await import('./partnerAxisApprover');
    const audience = await resolveApproverAudience(intent);
    if (!audience) return null;
    if (intent.decidedByUserId && await isApproverInAudience(audience, intent.decidedByUserId, intent)) return null;
    const { error, message } = approverRefusal(audience);
    return { ok: false, errorCode: error, details: { reason: message } };
  } catch (error) {
    console.error('[revalidateRelease] could not verify the approver; refusing the release', error);
    captureException(error instanceof Error ? error : new Error(String(error)));
    return {
      ok: false,
      errorCode: 'approver_scope_check_failed',
      details: { reason: "Could not verify the approver's partner-level access, so the release was refused." },
    };
  }
}

export async function revalidateApprovedIntentForRelease(
  intent: ActionIntent,
  winningApproval: { boundArgumentDigest: string | null } | null,
): Promise<IntentReleaseRevalidation> {
  let revalidation = await revalidateApprovedIntentCore(intent, winningApproval);
  if (!revalidation.ok) return revalidation;
  // Wisp W04a: a chat-originated intent (`ai_origin_session_id`) from a Wisp
  // session is held to the session's delegation ceiling at release too — the
  // approval wait can outlive the grant, and the durable worker has no live
  // chat gate. Ordinary sessions pass unchanged after one by-id session read;
  // intents with no chat origin never load the Wisp module. On success the
  // release runs under the ceiling-narrowed auth. Before the caller-verification
  // consume, so a refusal never spends that single-use grant.
  if (intent.aiOriginSessionId) {
    const { checkWispCeilingForRelease } = await import('../wisp/releaseCeiling');
    const wisp = await checkWispCeilingForRelease(intent, revalidation.auth);
    if (!wisp.ok) return wisp;
    revalidation = { ...revalidation, auth: wisp.auth };
  }
  // Caller verification (#6354 W05) runs LAST: only an intent that passed
  // every other release check may spend the caller's single-use grant.
  return consumeCallerVerificationForRelease(intent, revalidation);
}

/**
 * Caller verification W05 (#6354): the consume step for the two protected M365
 * identity actions, after every RBAC / org / digest / authority check has
 * passed and AFTER the caller already won the `approved -> executing` CAS.
 *
 *  - Agent-originated or requester-less protected intents refuse
 *    (`technician_mismatch`): a verified caller authorizes a human technician.
 *  - An intent without a pinned target (created before W05, or tampered)
 *    refuses (`subject_unmatched`); nothing is resolved from its UPN.
 *  - The gate consumes in its own committed transaction. A pre-consume
 *    refusal leaves the grant untouched; a same-intent retry gets the grant it
 *    already consumed back; a different intent can never spend it.
 *
 * Every refusal is the typed `caller_verification_required` failure carrying
 * the gate's payload in `details.requiresCallerVerification` — never a retry.
 * The pinned connection being gone is `connection_unavailable` (nothing sent).
 */
async function consumeCallerVerificationForRelease(
  intent: ActionIntent,
  revalidation: Extract<IntentReleaseRevalidation, { ok: true }>,
): Promise<IntentReleaseRevalidation> {
  const action = callerAction(intent.actionName);
  if (!action) return revalidation;
  let requiredTier = 2;
  const refusal = (reason: CallerVerificationRefusal): IntentReleaseRevalidation => ({
    ok: false,
    errorCode: CALLER_VERIFICATION_REQUIRED_CODE,
    details: {
      requiresCallerVerification: {
        orgId: intent.orgId, contactId: null, action, requiredTier, reason, latest: null,
      },
    },
  });
  try {
    // Short org-filtered system reads, between DB contexts (the gate itself
    // escapes into its own transactions and commits the consume).
    const backend = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      const policy = await getEffectivePolicy(intent.orgId);
      requiredTier = action === 'reset_password' ? policy.requiredTierResetPassword : policy.requiredTierDisableUser;
      if (!intent.targetConnectionRef) return null;
      return loadPinnedCallerBackend(intent.orgId, intent.targetConnectionRef);
    }, 'callerVerification.release.prepare'));
    if (!intent.requestedByUserId || intent.requestingAgentRunId) return refusal('technician_mismatch');
    if (!intent.targetEntraTenantId || !intent.targetEntraOid || !backend) return refusal('subject_unmatched');
    await requireCallerVerification({
      orgId: intent.orgId, action,
      target: { entraTenantId: intent.targetEntraTenantId, entraOid: intent.targetEntraOid },
      backendTenantId: backend.tenantId,
      technicianUserId: intent.requestedByUserId,
      intentId: intent.id,
      mode: 'consume',
    });
  } catch (error) {
    if (error instanceof CallerVerificationRequiredError) {
      return {
        ok: false,
        errorCode: CALLER_VERIFICATION_REQUIRED_CODE,
        details: { requiresCallerVerification: error.payload },
      };
    }
    if (error instanceof CallerVerificationValidationError && error.code === 'connection_not_ready') {
      return { ok: false, errorCode: 'connection_unavailable', details: { reason: error.message } };
    }
    throw error;
  }
  return revalidation;
}

async function revalidateApprovedIntentCore(
  intent: ActionIntent,
  winningApproval: { boundArgumentDigest: string | null } | null,
): Promise<IntentReleaseRevalidation> {
  // Wave 5 Part B (#3827): a policy-decided intent has NO approval_requests
  // row by construction — `runAuthorizeTransaction` (policyDecide.ts) CASes
  // straight to `approved` and NEVER inserts one, so `winningApproval` being
  // null here is the EXPECTED shape for one of these, not a release-time
  // integrity failure. Detected off the intent's own columns, immutable
  // once Part B's decision path writes them (never re-derived, never a
  // synthetic stand-in for a human decision).
  //
  // Review fix: `requestingAgentRunId` MUST be part of this predicate.
  // Policy-decide only ever authorizes agent-originated proposals
  // (attemptPolicyDecision requires a run), so a row with these three
  // columns set but no run is exactly the tamper shape defense-in-depth (a2)
  // above exists to catch (superuser write, disabled immutability trigger,
  // restore) — without this clause such a row would have BOTH the
  // approval-row gate below (a) AND the entire evidence/authority branch at
  // (e) skipped, since both of those only run inside
  // `if (intent.requestingAgentRunId)`, and fall through to plain user RBAC
  // with no approval row and no policy evidence at all.
  //
  // P2-4 Task A3 (#4191): widened to `isSystemDecided` (`decidedVia ===
  // 'policy' || 'ticket_autonomy'`) — a ticket_autonomy row is the SAME
  // "no human ever reviewed this, do not require an approval row" shape,
  // just decided at creation time rather than by a post-commit attempt.
  // `policyDecisionState === 'authorized'` is deliberately NOT required for
  // the ticket_autonomy half: that column's three-value CHECK
  // ('unattempted'|'authorized'|'human_required') is policy-decide's own
  // lifecycle — a ticket_autonomy row stamps `policyDecisionState:
  // 'human_required'` at creation (the `resolvePolicyDecisionState` stub
  // forces it whenever a scope is present) and is never touched by
  // `attemptPolicyDecision`, so requiring 'authorized' here would make this
  // branch permanently unreachable for it.
  const isPolicyDecided = !winningApproval
    && !!intent.requestingAgentRunId
    && intent.decidedVia === 'policy'
    && intent.policyDecisionState === 'authorized';
  // Widened via `isSystemDecided`: a ticket_autonomy row needs no
  // `policyDecisionState` check at all (see the comment above) — the extra
  // `intent.decidedVia !== 'policy'` clause keeps this OR from re-admitting
  // an `authorized: false` policy row through the back door.
  //
  // W04 (#5612): `requestingAgentRunId` is required for the POLICY and
  // TICKET branches (policy-decide only ever authorizes agent proposals, and
  // a row carrying those columns without a run is the tamper shape the
  // clause exists to catch). The SCRIPT LANE covers chat sessions too
  // (spec D1/§4.6 "Release"), so a chat-origin lane intent has no run id by
  // design — and would fail `digest_mismatch` here against an approval row
  // that never existed.
  //
  // The run-id clause is therefore scoped to the two branches that need it,
  // and the lane substitutes a STRONGER proof: a typed evidence blob that
  // revalidates against current policy, proposal, review, circuit, authority
  // and device state (`revalidateScriptReviewerEvidence`). A forged row with
  // `decided_via = 'script_reviewer'` and no valid evidence fails there and
  // never reaches the exception. Only consulted when no approval row exists:
  // a lane row that somehow has one takes the ordinary human path
  // (defense-in-depth: never both).
  const laneEvidence = !winningApproval && intent.decidedVia === 'script_reviewer'
    ? await revalidateScriptReviewerEvidence(intent)
    : null;
  if (laneEvidence && !laneEvidence.ok) {
    return { ok: false, errorCode: 'lane_revoked', details: { reason: laneEvidence.reason } };
  }

  // Recipe Library E4 (#6169) — the PLAN-APPROVAL lane, modelled on the
  // script lane above: a child effect carries NO approval row of its own and
  // is admitted only because a stronger, row-backed proof revalidates against
  // CURRENT state, here, inside release — plan membership at the task's LIVE
  // revision (a superseded / expired / moved plan refuses), the set re-sealed
  // from rows, and the operation identity derived from the approved slot.
  // Unlike the script lane it runs for EVERY plan_approval row, even one that
  // somehow has an approval row: a row never substitutes for the plan (codex
  // quorum). `isSystemDecided` is NOT widened — `decided_via` alone
  // authorizes nothing.
  const planChildAdmitted = intent.decidedVia === 'plan_approval';
  if (planChildAdmitted) {
    const planRefusal = await revalidatePlanApprovedChild(intent);
    if (planRefusal) return planRefusal;
  }

  // #4442 W04 §3.6 — the ORDINARY brake. The release checks above cover the
  // policy flag, the registry entry and the key authorization but know nothing
  // of SCHEDULES, so flipping `act_mode` off could not revoke an intent that
  // is already `approved`. Narrowly scoped, on purpose:
  //   - `trigger_kind === 'sweep_finding'` — no other lane has a schedule;
  //   - `decidedVia === 'policy'` — a sweep card a HUMAN approved is a human
  //     decision, not policy autonomy, and must not be revoked by this.
  // The brake also re-checks the sub-flag itself, for the same reason
  // `checkPolicyDecisionEvidence` re-checks `policyDecideEnabled()` above.
  const sweepBrake = intent.triggerKind === 'sweep_finding' && intent.decidedVia === 'policy'
    ? await checkSweepScheduleBrake(intent)
    : null;
  if (sweepBrake && !sweepBrake.ok) {
    return { ok: false, errorCode: 'agent_policy_denied', details: { reason: sweepBrake.reason } };
  }

  // E4: `planChildAdmitted` is only true here if revalidatePlanApprovedChild
  // above returned no refusal.
  const noApprovalRowRequired = (!winningApproval && planChildAdmitted) || (!winningApproval
    && isSystemDecided(intent)
    && (intent.decidedVia === 'script_reviewer'
      ? laneEvidence?.ok === true
      : !!intent.requestingAgentRunId
        && (intent.decidedVia !== 'policy' || intent.policyDecisionState === 'authorized')));

  if (!noApprovalRowRequired) {
    // (a) UNCHANGED — the human-approval-row path, byte-identical to every
    // release before this wave. The winning approval row must still exist
    // and must have approved the SAME content the intent currently carries
    // (action_intents content is DB-immutable; this is defense-in-depth).
    if (!winningApproval || winningApproval.boundArgumentDigest !== intent.argumentDigest) {
      return { ok: false, errorCode: 'digest_mismatch' };
    }
  }
  // (a2) Recompute the digest FROM the stored arguments. The comparison above
  // is two stored strings; it cannot detect a write that changed `arguments`
  // while leaving `argument_digest` alone. The immutability trigger makes that
  // unreachable through the app, so this is defense-in-depth against a path
  // that bypassed it (superuser, disabled trigger, restore). Deliberately
  // compares against the STORED digest — the value the approval bound — never
  // a fresh computation used as its own authority (§5.2).
  const recomputed = computeArgumentDigest(
    canonicalizeArguments(intent.arguments as Record<string, unknown>),
  );
  if (recomputed !== intent.argumentDigest) {
    return { ok: false, errorCode: 'digest_mismatch' };
  }

  // (b) The tool must still exist and must not have been reclassified to a
  // HIGHER tier since the intent was created (lower/equal only tightens what
  // the approval covered).
  //
  // Tool catalog W01 PR B (#5216): an EXTERNAL tool has no entry in the core
  // registry (`getToolTier` would answer `undefined` for a `<slug>__<name>`
  // and fail every such release as `tier_escalated`). Its "still exists and
  // unchanged" check is the live `tool_source_tools` row instead; the tier
  // is fixed at 3 by construction (createActionIntent only accepts Tier-3
  // external bindings).
  const isExternalTool = !!intent.toolSourceToolId;
  // W5 PR C (#5220): an INVOKED-FLOW intent has no registry entry either. Its
  // binding (flow + publication) is revalidated against the live flow by the
  // worker's flow-tool branch (`flows/flowToolRelease.ts`), atomically with
  // the run insert; here only its shape is asserted, so a flow tool name never
  // reaches `getToolTier` (which would fail it as `tier_escalated`).
  const isInvokedFlow = !!intent.invokedFlowId || isFlowToolName(intent.actionName);
  if (isInvokedFlow) {
    if (!intent.invokedFlowId || !isFlowToolName(intent.actionName) || !intent.toolRevision?.startsWith('flowpub:')) {
      return { ok: false, errorCode: 'flow_tool_changed', details: { reason: 'malformed invoked-flow binding' } };
    }
  } else if (isExternalTool) {
    const binding = await revalidateExternalToolBinding(intent);
    if (!binding.ok) return binding;
  } else if (isFlowBuiltinIntent(intent)) {
    // Tool catalog W05 (#5220), Decision 12: a flow built-in step (an
    // http_request write) is not a registered tool — its tier is its own
    // `tierFor` on the stored arguments, and must not exceed the approved tier.
    const currentTier = flowBuiltinTierFor(intent.actionName as Parameters<typeof flowBuiltinTierFor>[0], intent.arguments);
    if (currentTier > intent.riskTier) {
      return { ok: false, errorCode: 'tier_escalated', details: { currentTier, intentRiskTier: intent.riskTier } };
    }
  } else {
    const currentTier = getToolTier(intent.actionName);
    if (currentTier === undefined || currentTier > intent.riskTier) {
      return {
        ok: false,
        errorCode: 'tier_escalated',
        details: { currentTier: currentTier ?? null, intentRiskTier: intent.riskTier },
      };
    }
  }

  // (c) The actor must still be valid: rebuild the AuthContext from scratch,
  // re-checking the user is active and still has access to intent.orgId.
  //
  // P2-2 (#4189): the rebuild runs BEFORE the agent-authority check in (e),
  // so it — not `checkAgentReleaseAuthority` — is what actually observes a
  // lost device scope first. `IntentScopeLostError` is the one typed
  // exception it raises (everything else still collapses to `null` ⇒
  // `actor_invalid`); mapping it here keeps the terminal errorCode
  // `agent_scope_lost` rather than letting it escape as an unhandled throw
  // that BullMQ would redeliver forever for a device that is never coming
  // back. `checkAgentReleaseAuthority` returns the SAME code for the case
  // where it gets there first (a policy-decided intent, or a future caller
  // that skips this step).
  let auth: AuthContext | null;
  if (isMcpOriginIntent(intent)) {
    // B-W04 (#6158, D-B26): rebuild from the live origin credential directly
    // (not via buildAuthContextForIntent's null-collapsing branch) to keep the
    // specific errorCode, then re-run the creation gates against live state.
    // RBAC and the governance site ceiling below still run, unchanged.
    const { rebuildMcpOriginAuthContext, checkMcpOriginReleaseAuthority } = await import('../mcpPrincipalAuth');
    const rebuilt = await rebuildMcpOriginAuthContext(intent);
    if ('error' in rebuilt) {
      return { ok: false, errorCode: rebuilt.error };
    }
    const authority = checkMcpOriginReleaseAuthority(intent, rebuilt);
    if (!authority.ok) {
      return { ok: false, errorCode: authority.errorCode };
    }
    auth = rebuilt.auth;
  } else if (intent.requestingFlowRunId) {
    // Tool catalog W04 (#5219): rebuild the RUN's flow principal directly
    // (not via buildAuthContextForIntent's null-collapsing branch) so the
    // refusal reason survives into the audit trail.
    const authority = await checkFlowReleaseAuthority(intent);
    if (!authority.ok) {
      return { ok: false, errorCode: 'actor_invalid', details: { reason: authority.code } };
    }
    auth = authority.auth;
  } else {
    try {
      auth = await buildAuthContextForIntent(intent);
    } catch (error) {
      if (error instanceof IntentScopeLostError) {
        return { ok: false, errorCode: error.code, details: { reason: error.message } };
      }
      throw error;
    }
  }
  if (!auth) {
    return { ok: false, errorCode: 'actor_invalid' };
  }

  // (d) The org (and its owning partner) must still be active.
  const activeOrg = await getActiveOrgTenant(intent.orgId);
  if (!activeOrg) {
    return { ok: false, errorCode: 'org_inactive' };
  }

  // (d') Who the second person had to be: the release-time twin of the decide gate.
  // Placed before every origin's return below, so no origin skips it.
  if (mayHavePartnerWideEffect(intent.actionName, intent.arguments) || isPartnerSideAction(intent.actionName, intent.arguments)) {
    const refused = await refuseApproverRelease(intent);
    if (refused) return refused;
  }

  // (d'') What the action names is still in the org whose people approved it. Before every
  // origin's return below, so no origin skips it. An external tool, an invoked flow and a
  // flow built-in have no registry entry: their own bindings are revalidated above.
  if (!isInvokedFlow && !isExternalTool && !isFlowBuiltinIntent(intent)) {
    const foreign = await refuseForeignTargetRelease(intent);
    if (foreign) return foreign;
  }

  // (e) Authority re-check. For an AGENT-originated intent there is no user
  // RBAC to consult — checkToolPermission denies the ai_agent principal as
  // its first statement, and that deny is deliberately untouched. Release
  // branches into the STRUCTURAL authority check instead: the stricter
  // combination of the run's immutable policy_snapshot and the agent's
  // CURRENT effective policy (agentReleaseAuthority.ts).
  if (intent.requestingAgentRunId) {
    // Wave 5 Part B (#3827): policy-decision evidence FIRST — purely local
    // (env read + a frozen-array lookup, no I/O), so a stale/revoked
    // registry entry or a flag flip fails fast without paying for
    // `checkAgentReleaseAuthority`'s several round trips. A HUMAN-approved
    // agent intent (decidedVia !== 'policy') skips this entirely and reaches
    // `checkAgentReleaseAuthority` exactly as it always has.
    if (isPolicyDecided) {
      const evidence = checkPolicyDecisionEvidence(intent);
      if (!evidence.ok) {
        return evidence;
      }
    }
    const authority = await checkAgentReleaseAuthority(intent);
    if (!authority.ok) {
      return authority;
    }
    return { ok: true, auth };
  }

  // (e') Tool catalog W04 (#5219): a FLOW-originated intent is likewise never
  // checked against user RBAC (checkToolPermission denies automation
  // principals as its first statement). Its release authority is structural:
  // the dispatch claim (services/flows/intentClaim.ts) re-proved, under lock,
  // that the run is still parked on this intent, the flow is enabled on the
  // run's publication, the delegator still holds what they delegated and the
  // step still matches its pin; (c) rebuilt the run's flow principal and
  // refused an org the flow does not own. Here only the structural
  // consistency of that rebuild is asserted, and an external step reloads its
  // descriptor under the flow principal (owner predicate + kill switch).
  if (intent.requestingFlowRunId) {
    const principal = auth.principal;
    if (principal?.kind !== 'flow' || principal.runId !== intent.requestingFlowRunId || auth.orgId !== intent.orgId) {
      return { ok: false, errorCode: 'actor_invalid', details: { reason: 'flow_principal_mismatch' } };
    }
    if (isExternalTool) return revalidateExternalToolForActor(intent, auth);
    return { ok: true, auth };
  }

  // (f) Site / exact-device ceiling on ORG-WIDE GOVERNANCE intents — the
  // release-time twin of the raise gate in `createActionIntent`.
  //
  // `createActionIntent` refuses a ceilinged RAISER, but the ceiling is
  // mutable state: a technician who was unrestricted when they raised an
  // identity-tenant mutation can be confined to a site during the approval
  // wait. The rebuilt `auth` from (c) carries the LIVE `allowedSiteIds`
  // (actorContext.ts re-derives it from the DB), so checking it here is what
  // makes the ceiling hold across the durable boundary — and it is the only
  // check that can, because the m365/google release path dispatches through
  // the HEADLESS `*Action` functions, which take no AuthContext at all and so
  // never reach the in-handler gate.
  //
  // RBAC alone does not cover this: `organizations:write` is exactly what a
  // site-restricted org technician legitimately holds for their own sites.
  //
  // Agent-originated intents returned above: they have no user RBAC to
  // consult and are governed by `checkAgentReleaseAuthority` instead. No
  // agent can reach these tools anyway — every m365/google tool is
  // session-only, so `listAgentReachableTools` excludes the whole surface.
  if (isOrgWideGovernanceIntent(intent.actionName, intent.arguments) && !canMutateOrgWideGovernance(auth)) {
    return {
      ok: false,
      errorCode: 'site_ceiling',
      details: { reason: SITE_CEILING_WRITE_DENIED_MESSAGE },
    };
  }

  // The actor must STILL hold the specific RBAC permission the tool
  // requires, checked against the rebuilt `auth` from (c) — not the caller's
  // original, now possibly stale, permission check.
  if (isInvokedFlow) {
    // W5 PR C: starting a Tier ≥ 2 flow is `automations.write` (the chat gate
    // applied it at creation). The APPROVER, who becomes the run's triggerer,
    // is re-authorized per step by the worker's flow-tool branch.
    const permissionDenial = await checkPermissionRequirements(auth, [{ resource: 'automations', action: 'write' }]);
    if (permissionDenial) {
      return { ok: false, errorCode: 'rbac_denied', details: { reason: permissionDenial } };
    }
    return { ok: true, auth };
  }
  if (isExternalTool) {
    // Tool catalog W01 PR B (#5216): `checkToolPermission` keys on the core
    // registry and would deny a qualified name outright. External tools
    // carry the generic `external_tools:write` grant (Tier 3), the same
    // requirement the chat PreToolUse gate applied at creation.
    const permissionDenial = await checkPermissionRequirements(auth, [tenantToolPermissionRequirement(3)]);
    if (permissionDenial) {
      return { ok: false, errorCode: 'rbac_denied', details: { reason: permissionDenial } };
    }
    return revalidateExternalToolForActor(intent, auth);
  }
  // A release that takes the partner axis rebuilt the actor from an uncached
  // permission read (actorContext.ts); its tool RBAC check reads the same fresh
  // state, so a grant removed in the last few minutes is not honoured from a
  // stale per-process cache entry. The fresh read also refreshes that entry.
  // Loaded on demand, like the approver check: every other release keeps its
  // import graph.
  const permissionDenial = releaseActionTakesPartnerAxis(intent.actionName, intent.arguments)
    ? await (await import('../permissions')).runWithUncachedPermissionsFor(
      auth.user.id,
      () => checkToolPermission(intent.actionName, intent.arguments, auth),
    )
    : await checkToolPermission(intent.actionName, intent.arguments, auth);
  if (permissionDenial) {
    return { ok: false, errorCode: 'rbac_denied', details: { reason: permissionDenial } };
  }

  return { ok: true, auth };
}

/**
 * Tool catalog W01 PR B (#5216) — the last external-tool stop: the
 * dispatch-time reload under the REBUILT actor's owner predicate, which is
 * also where the `TOOL_SOURCES_ENABLED` kill switch is enforced
 * (`loadTenantToolForExecution`). A `null` here after the binding
 * classification above passed means the tool is no longer visible to THIS
 * actor (owner mismatch after an org move, flag flipped off, or a descriptor
 * that no longer compiles) — none of which the approver's org-pinned row can
 * be released against. Reported as `external_tool_disabled`: to the operator
 * the tool is gone, whichever gate removed it.
 */
async function revalidateExternalToolForActor(
  intent: ActionIntent,
  auth: AuthContext,
): Promise<IntentReleaseRevalidation> {
  let loaded: Awaited<ReturnType<typeof loadTenantToolForExecution>>;
  try {
    loaded = await loadTenantToolForExecution(intent.toolSourceToolId!, auth);
  } catch (err) {
    // Same reasoning as `revalidateExternalToolBinding`'s wrapper: a thrown
    // reload is an infrastructure fault, not a revocation, and must not be
    // reported as one — nor allowed to strand the claimed intent.
    captureException(err instanceof Error ? err : new Error(String(err)));
    return {
      ok: false,
      errorCode: 'external_tool_check_failed',
      details: { toolSourceToolId: intent.toolSourceToolId, reason: err instanceof Error ? err.message : String(err) },
    };
  }
  if (!loaded) {
    return {
      ok: false,
      errorCode: 'external_tool_disabled',
      details: { toolSourceToolId: intent.toolSourceToolId, reason: 'tool not resolvable for the releasing actor' },
    };
  }
  return { ok: true, auth, tenantTool: loaded.descriptor };
}

/**
 * Recipe Library E4 (#6169): the plan-approval arm of release. Returns a
 * refusal, or null when the child may continue to the ordinary checks (a2
 * digest recompute, tier, actor rebuild AS THE APPROVER, org, site ceiling,
 * RBAC) — none of which it skips.
 */
async function revalidatePlanApprovedChild(intent: ActionIntent): Promise<IntentReleaseRevalidation | null> {
  const revoked = (refusal: string, reason: string): IntentReleaseRevalidation =>
    ({ ok: false, errorCode: 'plan_approval_revoked', details: { refusal, reason } });

  if (!intent.taskId || !intent.taskStepKey || !intent.operationKey) {
    return revoked('not_task_linked', 'a plan-approved effect must be task-linked');
  }
  // Human-shaped, minted and decided as the plan's approver (plan D-E4-2).
  if (intent.requestingAgentRunId || !intent.requestedByUserId || !intent.decidedByUserId
    || intent.requestedByUserId !== intent.decidedByUserId) {
    return revoked('actor_shape', 'a plan-approved effect is minted and decided as the plan approver');
  }
  const membership = await checkPlanEffectMembershipSystem({
    orgId: intent.orgId,
    taskId: intent.taskId,
    ordinal: planOrdinalFromOperationKey(intent.operationKey),
    toolName: intent.actionName,
    argumentDigest: intent.argumentDigest,
    taskStepKey: intent.taskStepKey,
    operationKey: intent.operationKey,
  });
  if (!membership.ok) return revoked(membership.refusal, membership.detail);
  if (membership.approverUserId !== intent.decidedByUserId) {
    return revoked('approver_mismatch', 'the intent was not decided by the plan approver');
  }
  // The ALLOWLIST ceiling, re-run at release. Its mint-time twin fails fast;
  // this one is what makes a NARROWED agent policy revoke an
  // approved-but-undispatched effect.
  const ceiling = checkToolCeiling(
    await loadTaskAgentToolAllowlists(intent.orgId, intent.taskId),
    intent.actionName,
    intent.arguments as Record<string, unknown>,
  );
  if (!ceiling.ok) {
    return { ok: false, errorCode: 'tool_not_in_agent_allowlist', details: { reason: ceiling.detail } };
  }
  return null;
}

/**
 * #12956 W03b (plan D5 step 4): the release checks for an UNATTENDED Wisp
 * restart, run on the claim's held system transaction with the consent the
 * eligibility function returned on that same transaction.
 *
 * The same checks as `revalidateApprovedIntentForRelease` takes for a
 * policy-decided agent intent, in the same order: the decision's provenance
 * and its registry entry (`checkPolicyDecisionEvidence`, which also re-reads
 * the policy-decide switch), the digest recomputed from the stored arguments,
 * the live tier, the org still active, and the agent's authority on the
 * snapshot and current policy (`checkWispUnattendedReleaseAuthority`). Not
 * used: the user actor rebuild (an agent intent never consults user RBAC; the
 * grantor's permission is the grant-ceiling check) and every lane that cannot
 * be a Wisp restart (MCP, flow, external tool, plan child, sweep brake).
 *
 * Every read joins the ambient system context; nothing opens its own context
 * or reads a cache. A refusal names its `release:*` reason.
 */
export async function revalidateWispUnattendedRelease(
  intent: ActionIntent,
  consent: { orgId: string; runId: string; agentId: string; deviceId: string; grantId: string; grantRevisionId: string },
  killRow: { killed: boolean; epoch: number | string | bigint },
): Promise<WispUnattendedReleaseCheck> {
  if (
    intent.decidedVia !== 'policy'
    || intent.policyDecisionState !== 'authorized'
    || !intent.requestingAgentRunId
    || consent.orgId !== intent.orgId
  ) {
    return { ok: false, reason: 'release:other', errorCode: 'policy_authorization_revoked', details: { reason: 'not a policy-decided Wisp row' } };
  }
  const evidence = checkPolicyDecisionEvidence(intent);
  if (!evidence.ok) {
    const registry = !!evidence.details && 'key' in evidence.details;
    return { ok: false, reason: registry ? 'release:registry' : 'release:other', errorCode: evidence.errorCode, details: evidence.details };
  }
  const recomputed = computeArgumentDigest(canonicalizeArguments(intent.arguments as Record<string, unknown>));
  if (recomputed !== intent.argumentDigest) {
    return { ok: false, reason: 'release:digest', errorCode: 'digest_mismatch' };
  }
  const currentTier = getToolTier(intent.actionName);
  if (currentTier === undefined || currentTier > intent.riskTier) {
    return {
      ok: false,
      reason: 'release:tier',
      errorCode: 'tier_escalated',
      details: { currentTier: currentTier ?? null, intentRiskTier: intent.riskTier },
    };
  }
  const activeOrg = await getActiveOrgTenant(intent.orgId);
  if (!activeOrg) return { ok: false, reason: 'release:other', errorCode: 'org_inactive' };
  if (mayHavePartnerWideEffect(intent.actionName, intent.arguments)) {
    return { ok: false, reason: 'release:other', errorCode: APPROVER_SCOPE_REQUIRED };
  }
  return checkWispUnattendedReleaseAuthority(intent, consent, killRow);
}
