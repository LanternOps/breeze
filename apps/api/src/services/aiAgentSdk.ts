/**
 * AI Agent Service (Claude Agent SDK)
 *
 * Provides:
 * - runPreFlightChecks(): validates rate limits, budget, session status, and
 *   sanitizes input before handing off to the streaming session manager
 * - createSessionPreToolUse(): session-scoped pre-execution guardrails callback
 * - createSessionPostToolUse(): session-scoped postToolUse callback factory
 * - safeParseJson(): utility for parsing tool output
 */

import { summarizeToolInputForAudit } from './aiToolAuditInput';
import {
  db,
  withDbAccessContext,
  withSystemDbAccessContext,
  runOutsideDbContext,
  assertOutsideHeldDbContext,
} from '../db';
import { actionIntents } from '../db/schema/actionIntents';
import { aiMessages, aiToolExecutions, aiActionPlans, devices, deviceSessions, approvalRequests } from '../db/schema';
import { randomUUID } from 'node:crypto';
import { eq, and } from 'drizzle-orm';
import { withAuthDbAccessContext, type AuthContext } from '../middleware/auth';
import type { AiPageContext, AiApprovalAskReason, AiApprovalMode, AiApprovalOutcome } from '@breeze/shared/types/ai';
import { DIAGNOSTIC_STATES } from '@breeze/shared/validators/topology';
import { buildApprovalCardDetail } from './approvalCardDetail';
import { resolveInventoryDenialFacts } from './actionIntents/approvalDenialFacts';
import { resolveInventoryActionOrgName } from './actionIntents/approvalOrgName';
import { resolveRemediationPreview } from './actionIntents/remediationImpact';
import { approvalAskReason, targetDeviceCount } from './approvalAskReason';
import { checkGuardrails, checkToolPermission, checkToolRateLimit, checkPermissionRequirements, describeSpecialistRequest, type GuardrailContext } from './aiGuardrails';
import {
  attachProposalToSession, loadProposalGuardrailContext, loadProposalGuardrailContextInReach, resolveProposalOrgInReach,
} from './scriptProposals';
import {
  guardrailCheckForTenantTool,
  tenantToolPermissionRequirement,
  checkTenantToolRateLimit,
} from './toolSources/guardrails';
import { ensureLaneCheckpointBeforeRelease } from './actionIntents/laneCheckpoint';
import { checkBudgetDetailed, checkAiRateLimit } from './aiCostTracker';
import { recordToolOutcomeForAutoFlag } from './aiSessionAutoFlag';
import { aiDenialClientCode, type AiDenialClientCode } from './aiDenialCode';
import { sanitizeUserMessage, sanitizePageContext } from './aiInputSanitizer';
import { getSession, buildSystemPrompt, waitForApproval, type ApprovalWaitDetail } from './aiAgent';
import { TOOL_TIERS, type PreToolUseCallback, type PostToolUseCallback } from './aiAgentSdkTools';
import { isAllowedForSession, stripMcpPrefix } from './mcpToolNames';
import { claimToolUseId } from './aiToolUseCorrelation';
import {
  resolveScriptRunContextForApproval,
  describeScriptRunContext,
  type ScriptApprovalRunContext,
} from './scriptRunContextApproval';
import { loadProposalApprovalSummary } from './scriptProposals/approvalSummary';
import { writeAuditEvent, requestLikeFromSnapshot, type RequestLike } from './auditEvents';
import type { ActiveSession, AuditSnapshot } from './streamingSessionManager';
import { recordWispToolOutcome } from './wisp/turnRecord';
import type { TenantToolDescriptor } from './toolSources/resolver';
// W5 PR C (#5220): the leaf name rule only; the flow gate and resolver are
// loaded on first use so this module's import graph does not widen.
import { isFlowToolName } from './flows/toolNames';
import type { FlowToolCallInput, FlowToolDescriptor } from './flows/flowTools';
import type { GrantCeiling } from './wisp/grantAuthority';
import type { WispCeilingRefusal } from './wisp/chatCeiling';
// Leaf data module (no imports): loading it never pulls in the Wisp graph.
import { WISP_SELF_STATE_TOOLS } from './wisp/selfStateTools';
import {
  NOTE_WRITE_AUTO_MAX_PER_SESSION,
  noteWriteFitsContentBounds,
  TIER2_NOTE_WRITE_TOOLS,
} from './aiNoteWrites';
import { cardFreeNoteFits, countSessionCardFreeNotes, readCardFreeNoteBudget } from './brainDeviceContext';
import { ceilingCoversUnattendedRead, classifyWispUnattendedRead } from './wisp/unattendedReads';
import {
  STANDING_CHECK_UNAVAILABLE_MESSAGE,
  checkStandingInstructionsForCall,
  standingConflictDescription,
} from './wisp/standingInstructionGate';
import { compactToolResultForChat, redactSensitiveToolInput } from './aiToolOutput';
import { toolInputSchemas, validateToolInput } from './aiToolSchemas';
import { aiTools as registeredAiTools } from './aiToolNames';
import { applyHelperDeviceScope } from './helperToolFilter';
import { dispatchApprovalPushToTokens, getUserPushTokens } from './expoPush';
import { decideHelperToolAction } from './pamToolActionGovernance';
import { loadSession, loadConnection } from './m365Helpers';
import type { DelegantM365ConnectionRow } from '../db/schema/delegant';
import {
  createActionIntent,
  waitForIntentDecision,
  waitForIntentTerminalOutcome,
  transitionIntent,
  type ActionIntentTransitionPatch,
} from './actionIntents/intentService';
import { closeOutUndecidedIntent, type IntentCloseOut } from './actionIntents/intentExpiry';
import { buildActionLabel, hasDeviceIdStub } from './actionIntents/actionLabel';
import { argumentTicketId, nameApprovalCardTargets, resolveApprovalOrgName, resolveApprovalTicketContext } from './actionIntents/approvalCardContext';
import { resolveCallerRemovalDeviceList } from './approvals/removalDeviceList';
import { argumentDeviceId } from './actionIntents/approvalDeviceName';
import { publishIntentTerminalOutbox } from './aiOperator/taskOutbox';
import { revalidateApprovedIntentForRelease } from './actionIntents/revalidateRelease';
import {
  callerRefusal,
  callerRefusalFromPayload,
  CALLER_VERIFICATION_REQUIRED_CODE,
  CALLER_VERIFICATION_REQUIRED_ERROR,
  type CallerRefusalPayload,
} from './callerVerification/refusal';
import { requiresDurableRelease } from './actionIntents/durableRelease';
import {
  APPROVED_FAILED_STATUS,
  buildToolHandoffResult,
  describeIntentOutcome,
  handoffDenialForOutcome,
  handoffLedgerStatus,
  type HandoffOutcome,
  type ToolHandoffStatus,
} from './aiToolHandoff';
import { computeEffectDigestForRelease, hasPinnedDigest } from './actionIntents/effectDigest';
import { CHAT_ONLY_INTENT_ORG_ARGUMENT, decideIntentOrg, resolveIntentTarget, type IntentTarget } from './actionIntents/intentTargetOrg';
import { aiSessionRecordOwner, resolveAiRecordOwner } from './aiRecordOwner';
import { decideIntentDeviceOrg, devicesBindOrg, resolveIntentDeviceTarget } from './actionIntents/intentDeviceTarget';
import { requiresPinnedEffectDigest } from './actionIntents/pinnedEffectPolicy';
import type { ToolExecutionContext } from './toolExecutionContext';
import {
  assertNoPlaintextSecret,
  isSecretBearingTool,
  SECRET_SEAL_INVARIANT_VIOLATED_ERROR_CODE,
  MAX_RESULT_BYTES as MAX_INLINE_RESULT_BYTES,
} from './actionIntents/secretBearingTools';
import { TEMP_PASSWORD_ENC_KEY } from './actionIntents/resultSecrets';
import { captureException } from './sentry';
import { recordActionIntentMetric } from './actionIntents/metrics';
import { isPlatformLlmConfigured } from './llm/llmAvailability';
import type { AiModelChoice, AiSurface } from '@breeze/shared';
import type { ResolveFailureReason } from './aiModels/eligibility';
import type { ModelUnavailable, ResolvedModel } from './aiModels/resolveModel';
import { effectiveToolProfile, type ToolExposure } from './aiModels/toolExposure';
import { chatPromptExposure } from './aiModels/sessionToolExposure';
import { resolveSessionTurn } from './aiModels/sessionModel';
import { resolveLiveSessionToolAuthority } from './aiSessionLiveAuthority';
import { PRE_HOOK_THREW_REFUSAL, recordPreHookRefusal, refusalLedgerText, takeLedgeredRefusal } from './aiChatRefusalLedger';
import { executionDiscoveryStamp } from './aiToolDiscoveryObserver';
import { chatGuardrailContext } from './aiChatGuardrailContext';
import { planStepWithinApprovedRisk } from './approvals/chatPlanApproval';
import { affectedRowCount, noteToolCall } from './aiToolDiscoveryMetrics';
import { approvalCardKey, publishPendingCard, resolveApprovalCard } from './sessionPendingCards';

import { SESSION_IDLE_TIMEOUT_MS, SESSION_MAX_AGE_MS } from './aiAgentSessionLimits';
import { expireIfStale, sessionExpiredError } from './aiSessionExpiry';

export { SESSION_IDLE_TIMEOUT_MS, SESSION_MAX_AGE_MS };

/**
 * Total time a single assistant cycle (one assistant message's batch of tool
 * calls) may spend blocked on approval waits, SHARED across every approval
 * wait in that cycle (#3089). Matches the action-intent chat expiry (5 min).
 *
 * Why shared, not per-wait: the SDK executes sibling tool calls sequentially
 * inside the same turn, so two pending approvals used to stack their 5-minute
 * waits (10 min total) past the 6-minute turn timeout
 * (streamingSessionManager.SDK_TURN_TIMEOUT_MS). The turn timeout then fired
 * first, publishing error+done to the UI — and the model's eventual closing
 * message was published into a turn the client had already ended, so sessions
 * ended with raw approval-pending error rows and no closing assistant message.
 * With one shared budget, cumulative approval blocking per cycle is <= 5 min,
 * which always leaves the model headroom to conclude the turn gracefully.
 * A wait that gives up leaves its tier-3 intent pending_approval — an approver
 * can still decide it and the durable release worker executes it (spec §6.1).
 *
 * #6475: this is now only the DEFAULT. The effective budget is per session —
 * `session.approvalWaitBudgetMs`, the org's configurable interactive approval
 * timeout (5-60 min, org override -> partner default -> this value; see
 * services/aiApprovalTimeout.ts) — and the turn timeout / stall window scale
 * with it (streamingSessionManager turnTimeoutMsFor /
 * processingStallTimeoutMsFor), preserving the invariant above.
 */
export const APPROVAL_WAIT_BUDGET_MS = 300_000;

/**
 * How long a handoff exit will wait for the durable worker to terminalize the
 * intent before answering "approved, outcome not yet confirmed" (#6022).
 *
 * Small on purpose. It exists to catch outcomes that are effectively already
 * decided — a guardrail refusal (#5934) terminalizes the intent in
 * milliseconds — not to shadow the worker's real runtime, which can be
 * minutes. It is additionally clamped by the cycle's REMAINING shared
 * approval-wait budget, so it can never extend a turn past
 * `APPROVAL_WAIT_BUDGET_MS`.
 */
export const TERMINAL_READBACK_BUDGET_MS = 3_000;

/**
 * Begin an approval wait for this session's current assistant cycle.
 *
 * Returns the remaining shared budget as `timeoutMs` (0 when a sibling wait
 * already exhausted it — callers pass it straight to waitForApproval /
 * waitForIntentDecision, both of which stop waiting at once on 0 —
 * waitForIntentDecision still takes its one closing read, #12098), plus a
 * combined AbortSignal that settles the wait when EITHER the session is torn
 * down OR settleApprovalWaits() fires (new user message / interrupt). Callers
 * MUST invoke `end()` (in a finally) so the in-flight counter stays accurate.
 *
 * The per-cycle state lives on ActiveSession and is reset by
 * StreamingSessionManager.startTurnTimeout() at each message_start — the same
 * point the 6-minute turn timeout resets — preserving the invariant that a
 * cycle's approval waits always end before the turn timeout fires.
 *
 * `startedAt` (#10416) is when this wait began, so a caller can measure how
 * long the step waited for its decision.
 */
function beginApprovalWait(session: ActiveSession): {
  timeoutMs: number;
  signal: AbortSignal;
  startedAt: number;
  end: () => void;
} {
  const now = Date.now();
  if (session.approvalWaitDeadline == null) {
    session.approvalWaitDeadline = now + (session.approvalWaitBudgetMs ?? APPROVAL_WAIT_BUDGET_MS);
  }
  const timeoutMs = Math.max(0, session.approvalWaitDeadline - now);
  if (!session.approvalWaitAbort) {
    session.approvalWaitAbort = new AbortController();
  }
  const signal = AbortSignal.any([
    session.abortController.signal,
    session.approvalWaitAbort.signal,
  ]);
  session.pendingApprovalWaits = (session.pendingApprovalWaits ?? 0) + 1;
  let ended = false;
  return {
    timeoutMs,
    signal,
    startedAt: now,
    end: () => {
      if (ended) return;
      ended = true;
      session.pendingApprovalWaits = Math.max(0, (session.pendingApprovalWaits ?? 1) - 1);
    },
  };
}

/**
 * #9431: a legacy `waitForApproval` result as a card outcome. `false` means
 * denied, or expired when `detail.expired` says the wait ran out (#12079) —
 * unless the wait was settled (new message, interrupt, teardown), in which
 * case nothing was decided.
 *
 * #12084: what the stored row says comes first. A denial that landed just
 * before a settle is a denial, and a row closed as timed out is expired even
 * if a settle arrived after the close-out, so for a denied or expired row the
 * card says what a late click on the same row is told
 * (`getDecidedExecutionOutcome`). A settled row shows "ended" here while a
 * late click is told "not approved"; both mean it did not run.
 */
function approvalWaitOutcome(approved: boolean, signal: AbortSignal, detail?: ApprovalWaitDetail): AiApprovalOutcome {
  if (approved) return 'approved';
  if (detail?.denied) return 'not_approved';
  if (detail?.expired) return 'expired';
  if (signal.aborted) return 'ended';
  return 'not_approved';
}

/**
 * #12084: the message for a caller's fallback close-out of an unapproved
 * `waitForApproval` row. `waitForApproval` closes the row itself; this write
 * only lands when that close-out failed, and then it must store the same
 * reason the card was shown (a timed-out wait stays "timed out", not "ended").
 * The literal is AI_APPROVAL_WAIT_ENDED_MESSAGE (aiAgent.ts), spelled out
 * because most suites mock './aiAgent' without it; aiAgent.authz.test.ts pins
 * that the two stay equal.
 */
function fallbackCloseOutMessage(detail: ApprovalWaitDetail): string {
  return detail.closeOutMessage ?? 'Approval wait ended before a decision was made';
}

/** #9431: an intent status read by `waitForIntentDecision` as a card outcome. */
function intentDecisionOutcome(status: Awaited<ReturnType<typeof waitForIntentDecision>>): AiApprovalOutcome {
  switch (status) {
    case 'approved':
    case 'executing':
    case 'completed':
    case 'failed':
      return 'approved';
    case 'expired':
      // #12079: ran out of time, not denied. Still not approved.
      return 'expired';
    case 'rejected':
    case 'cancelled':
      return 'not_approved';
    default:
      // pending_approval: the chat stopped waiting, but the intent can still
      // be decided in Approvals.
      return 'ended';
  }
}

/**
 * Settle every in-flight approval wait on this session so the current turn can
 * conclude (#3089). The blocked preToolUse calls return promptly with their
 * "approval still pending" tool error, the model gets to respond (and address
 * whatever prompted the settle), and any tier-3 intent stays pending_approval
 * for the durable release worker to execute once an approver decides.
 *
 * Also exhausts the cycle's remaining wait budget so a sibling tool call later
 * in the SAME cycle cannot immediately re-block the turn — the budget resets
 * at the next assistant cycle (startTurnTimeout).
 *
 * Returns false (and does nothing) when no approval wait is in flight — the
 * session is busy for some other reason and callers should fall back to their
 * existing behavior.
 */
export function settleApprovalWaits(session: ActiveSession): boolean {
  if ((session.pendingApprovalWaits ?? 0) === 0) return false;
  session.approvalWaitDeadline = Date.now();
  session.approvalWaitAbort?.abort();
  session.approvalWaitAbort = null;
  return true;
}

/**
 * Wait (bounded) for a session's current turn to conclude after
 * settleApprovalWaits(). Resolves true once the session leaves 'processing'
 * (the model emitted its closing message and the SDK published result/done);
 * false if it is still processing when the timeout elapses.
 */
export async function waitForTurnToSettle(session: ActiveSession, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (session.state !== 'processing') return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return session.state !== 'processing';
}

/**
 * How long the shared route helper below waits for a settled turn to conclude
 * (covers the model emitting its closing message) before giving up.
 *
 * The wait does no DB work, and it must never run inside a held request
 * transaction: before #3127 all four callers ran it inside the ambient
 * withDbAccessContext opened by their auth middleware, pinning one pooled
 * connection idle-in-transaction per resent message for the whole wait (the
 * #1105 class — runOutsideDbContext cannot release a connection the outer
 * transaction already holds). The four message-send routes are now registered
 * in middleware/selfManagedDbContextRoutes.ts and run the wait between two
 * short contexts; settleBlockedTurnForNewMessage trips
 * assertOutsideHeldDbContext if a caller regresses that. The 3s bound (cut from
 * 15s as the interim mitigation) is kept: it is also the user-visible delay
 * before a still-concluding turn falls back to a 409.
 */
export const TURN_SETTLE_WAIT_MS = 3_000;

export type BlockedTurnSettleResult =
  /** Waits were settled and the turn concluded — retry tryTransitionToProcessing. */
  | 'concluded'
  /** No approval wait was in flight — the session is busy doing real work. */
  | 'not_blocked_on_approvals'
  /** Waits were settled but the turn is still concluding — retry shortly. */
  | 'still_processing';

/**
 * Shared handler for every chat surface's concurrent-message 409 guard
 * (#3089): when tryTransitionToProcessing fails, call this to settle a turn
 * that is blocked only on approval waits and give it a moment to conclude, so
 * the assistant can answer the new message instead of going mute behind the
 * approval. Used by routes/ai.ts, routes/clientAi/sessions.ts,
 * routes/scriptAi.ts, and routes/helper/index.ts — keep them in sync through
 * this helper, not four hand-rolled copies. Callers must not hold a DB access
 * context (see TURN_SETTLE_WAIT_MS).
 */
export async function settleBlockedTurnForNewMessage(
  session: ActiveSession,
  timeoutMs = TURN_SETTLE_WAIT_MS,
): Promise<BlockedTurnSettleResult> {
  // #3127: checked before settling anything, so a strict-mode trip leaves the
  // session's approval waits untouched.
  assertOutsideHeldDbContext('settleBlockedTurnForNewMessage');
  if (!settleApprovalWaits(session)) return 'not_blocked_on_approvals';
  return (await waitForTurnToSettle(session, timeoutMs)) ? 'concluded' : 'still_processing';
}

/**
 * #11989 / #11994: which call a per-call record belongs to. The SDK runs
 * sibling tool calls concurrently, so two calls in one session can both pass
 * the gate before either one's postToolUse runs; a single per-session slot
 * handed the first call to finish the second one's state. The key is the
 * model's tool_use id, which the MCP handler hands to both hooks from the same
 * `extra` (see PreToolUseCallback's `toolUseId`). When the SDK sent no id, the
 * call's own input object is the key: the handler passes that same object to
 * both hooks.
 */
interface CallKey {
  toolUseId: string | undefined;
  input: object;
}

/**
 * State the gate writes for one call and that call's own postToolUse takes
 * back. Id-keyed records live in a per-session map so an evicted/closed
 * session's records are GC'd with it; input-keyed records (no SDK id) are
 * GC'd with the call's input object. Each record carries the tool name it was
 * written under, and a reader ignores a record written under another name.
 */
function createPerCallStore<T extends { toolName: string }>() {
  const byToolUseId = new WeakMap<ActiveSession, Map<string, T>>();
  const byInput = new WeakMap<object, T>();
  return {
    set(session: ActiveSession, call: CallKey, record: T): void {
      if (call.toolUseId === undefined) {
        byInput.set(call.input, record);
        return;
      }
      let byId = byToolUseId.get(session);
      if (!byId) {
        byId = new Map();
        byToolUseId.set(session, byId);
      }
      byId.set(call.toolUseId, record);
    },
    /** Remove and return this call's record, if the gate wrote one. */
    take(session: ActiveSession, call: CallKey): T | undefined {
      if (call.toolUseId === undefined) {
        const record = byInput.get(call.input);
        byInput.delete(call.input);
        return record;
      }
      const byId = byToolUseId.get(session);
      const record = byId?.get(call.toolUseId);
      byId?.delete(call.toolUseId);
      return record;
    },
  };
}

/**
 * The action_intents row an inline Tier-3 execution is running under, so the
 * same call's postToolUse can CAS it `executing -> completed|failed` once the
 * tool actually finishes (see the coordination invariant in the T3 block of
 * createSessionPreToolUse below). `orgId` is the intent's own org (#10384).
 * Per call (#11994): a per-session slot let a second release replace the
 * first one's entry, and let any tier>=2 call that finished first complete
 * the intent with its own output.
 */
const releasedIntents = createPerCallStore<{ toolName: string; intentId: string; orgId: string; targetOrgId: string | null }>();

/**
 * The ai_tool_executions row the gate left `executing` for an allowed tier>=2
 * call, so the same call's postToolUse closes that row by id (#11994). Before,
 * it updated every `executing` row with this session and tool name, so two
 * overlapping calls of one tool (or a refused sibling's echo) wrote the first
 * output to arrive into both rows.
 */
const executingLedgerRows = createPerCallStore<{ toolName: string; executionId: string }>();

/**
 * How a tier>=2 call was authorized, so the postToolUse audit event can record
 * `approved` honestly — true only when a human (or an explicit policy
 * ceremony) decided THIS call — plus the concrete path taken. Before #3130 the
 * audit detail hard-coded `approved: true` for every tier>=2 execution, which
 * was already wrong for auto_approve-mode and plan-free auto executions and
 * would have become actively misleading once read-only Tier-2 calls started
 * auto-executing under per_step. Recorded per call (#11989), see
 * recordApprovalMethod below.
 */
type ApprovalMethod =
  | 'per_step_user' // human decided the lightweight Tier-2 approval card
  | 'action_intent' // durable Tier-3 four_eyes intent decided via the approvals surface
  | 'supervised_self' // Task 6: durable Tier-3 SUPERVISED intent self-decided by the requester (no external approver, no assertion — tier3-supervised-four-eyes split design §4.2)
  | 'pam' // helper session — PAM elevation policy/approver decision
  | 'plan_step' // pre-authorized step of a human-approved action plan
  | 'auto_approve_mode' // session runs auto_approve; Tier 2 executes unprompted
  | 'read_only_auto' // #3130 read-only Tier-2 allowlist; auto-executes in any un-paused mode
  | 'wisp_self_state_auto' // #10392 Wisp bookkeeping write under a live grant (wisp/selfStateTools.ts)
  | 'note_write_auto' // append-only Tier-2 note in a chat (aiNoteWrites.ts); a Wisp chat with unattended reads on records it as wisp_unattended_read
  | 'wisp_unattended_read'; // #10973 a read (or device note) the grant's unattended-reads consents cover

type ApprovalRecord = { toolName: string; method: ApprovalMethod };
/** #11989: the approval path each call took, per call (see CallKey). */
const approvalRecords = createPerCallStore<ApprovalRecord>();

function recordApprovalMethod(
  session: ActiveSession,
  call: CallKey,
  toolName: string,
  method: ApprovalMethod,
): void {
  approvalRecords.set(session, call, { toolName, method });
}

/** Remove and return this call's approval record, if the gate wrote one. */
function takeApprovalRecord(session: ActiveSession, call: CallKey): ApprovalRecord | undefined {
  return approvalRecords.take(session, call);
}

/** A per-call record, only when it was written under this tool name. */
function matchingRecord<T extends { toolName: string }>(record: T | undefined, toolName: string): T | undefined {
  if (!record) return undefined;
  if (record.toolName === toolName) return record;
  console.warn(`[AI-SDK] postToolUse: discarded a per-call record written for ${record.toolName}, not ${toolName}`);
  return undefined;
}

/**
 * #10973: the input objects the gate let through as unattended reads, so the
 * post hook resolves the same tier as the gate. Keyed by the call's own input
 * rather than by session, because a Security query's tier depends on it and
 * the SDK may run sibling calls in parallel.
 */
const unattendedReadInputs = new WeakSet<object>();

// Methods that represent an explicit decision on this specific call (a human
// approver, or the PAM policy ceremony for helper sessions). Plan steps count:
// the user approved exactly this step (digest-matched) when approving the plan.
// `supervised_self` counts too — the requester explicitly decided this call,
// just without an external approver or assertion.
const DECIDED_APPROVAL_METHODS: ReadonlySet<ApprovalMethod> = new Set([
  'per_step_user',
  'action_intent',
  'supervised_self',
  'pam',
  'plan_step',
]);

/**
 * The approval method a decided tier>=2 call records: the durable tier-3
 * intent (requester self-decided a SUPERVISED intent, or a second approver
 * decided a four_eyes one — an unscoped tier 3 never defaults to the weaker
 * `supervised_self`) or the tier-2 lightweight card. Shared by the inline
 * release and the #9530 worker hand-off so the two cannot drift.
 */
function decidedApprovalMethod(check: { tier: number; approvalScope?: string }): ApprovalMethod {
  if (check.tier >= 3) return check.approvalScope === 'supervised' ? 'supervised_self' : 'action_intent';
  return 'per_step_user';
}

/** The audit event's approval details from this call's record (see takeApprovalRecord). */
function approvalAuditDetails(
  record: ApprovalRecord | undefined,
  toolName: string,
): { approved: boolean; approvalMethod: ApprovalMethod | 'unknown' } {
  if (record?.toolName === toolName) {
    return { approved: DECIDED_APPROVAL_METHODS.has(record.method), approvalMethod: record.method };
  }
  return { approved: false, approvalMethod: 'unknown' };
}

/**
 * Categorized `action_intents.error_code` for the inline (chat-session)
 * completion CAS below, matching the durable release worker's short-code
 * style (`tier_escalated`, `execution_lost`, `digest_mismatch`,
 * `actor_invalid`, `execution_error` — jobs/intentReleaseWorker.ts,
 * jobs/intentExpiryReaper.ts). `error_code` must stay a stable, bounded
 * vocabulary a dashboard can group on; the raw tool error text (unbounded,
 * free-form) goes in `result` instead, never in `error_code`.
 */
const INLINE_TOOL_EXECUTION_FAILED_ERROR_CODE = 'tool_execution_failed';

/** A Tier 2 call that needed approval but whose approval request could not be written. */
const APPROVAL_REQUEST_NOT_CREATED_MESSAGE =
  'This action needs approval, but the approval request could not be created; it was not run. The user can ask again.';

/** The exact object `callerRefusal` emits for a thrown typed refusal. */
function isCallerRefusalResult(result: Record<string, unknown>): boolean {
  const payload = result.requiresCallerVerification;
  return result.error === CALLER_VERIFICATION_REQUIRED_ERROR
    && typeof payload === 'object' && payload !== null;
}

// SECRET_SEAL_INVARIANT_VIOLATED_ERROR_CODE and MAX_RESULT_BYTES (aliased
// here as MAX_INLINE_RESULT_BYTES for readability at call sites below) are
// shared with the durable release worker via secretBearingTools.ts, rather
// than declared independently here, so the two paths cannot drift apart —
// see the doc comments at their declaration site.

/**
 * Human-readable verbs for the ten M365 mutation tools that hit per-step
 * approval. The three read tools are tier 1 and never create an approval card,
 * so they are intentionally absent.
 */
const M365_VERB: Record<string, string> = {
  m365_reset_password: 'Reset M365 password for',
  m365_disable_user: 'Disable M365 sign-in for',
  m365_revoke_sessions: 'Revoke all M365 sessions for',
  m365_remove_license: 'Remove M365 licences from',
  m365_assign_license: 'Assign M365 licences to',
  m365_remove_from_group: 'Remove from M365 group',
  m365_add_to_group: 'Add to M365 group',
  m365_retire_intune_device: 'Retire Intune device for',
  m365_create_user: 'Create M365 user',
  m365_set_auto_reply: 'Set M365 auto-reply for',
};

/**
 * Build an enriched approval-card risk summary for M365 mutation tools,
 * surfacing the customer tenant, target user, and the operator's reason.
 * Returns null for non-M365 tools or when no connection is available, so the
 * caller can fall back to the default guardrail description.
 */
export function buildM365RiskSummary(
  toolName: string,
  input: Record<string, unknown>,
  conn: Pick<DelegantM365ConnectionRow, 'customerDisplayName'> | null,
): string | null {
  const verb = M365_VERB[stripMcpPrefix(toolName)] ?? M365_VERB[toolName];
  if (!verb || !conn) return null;
  const user = String(input.userIdentifier ?? 'a user');
  const reason = input.reason ? ` Reason: ${String(input.reason)}.` : '';
  return `${verb} ${user} on ${conn.customerDisplayName}.${reason}`;
}

// ============================================
// Pre-flight checks
// ============================================

export type PreFlightResult = {
  ok: true;
  session: NonNullable<Awaited<ReturnType<typeof getSession>>>;
  sanitizedContent: string;
  systemPrompt: string;
  maxBudgetUsd: number | undefined;
  /**
   * The turn's model from the registry (W03 Task 7): dispatch, admission and
   * settlement all take it unchanged. Always resolved — W06 removed the env
   * OpenAI-compatible chat runtime; an env deployment's chat resolves to its
   * env-managed offering like any other.
   */
  model: ResolvedModel;
  /**
   * #11395: this turn's prompt for another model the route fails over to.
   * Returns `systemPrompt` itself when that model's chat prompt exposure is
   * the same; otherwise rebuilds it for that model's tool profile. Optional:
   * callers that never switch models ignore it.
   */
  systemPromptFor?: (model: ResolvedModel) => Promise<string>;
} | {
  ok: false;
  error: string;
  status?: number;
  /**
   * A recoverable refusal the route answers 409 with: a model-resolution
   * failure (choose another model), or `turn_limit_reached` (the session's
   * turn budget is spent; start a new session — Wisp rolls one itself).
   */
  code?: ResolveFailureReason | 'turn_limit_reached';
  /** The credit / plan gate refused the turn (status is 402): the code the client switches on. */
  billingCode?: AiDenialClientCode;
  /**
   * #11609: the session was closed elsewhere before this turn ran. Typed, not
   * a message match, so the route answers a coded 410 `session_closed`.
   */
  sessionRefusal?: 'session_closed';
};

/**
 * A turn whose model cannot be resolved. `connection_unavailable` while the
 * deployment has no platform credential keeps the pre-registry
 * `ai_not_configured` contract (the web client localizes it); the cutover gate
 * is transient (503); anything else is the recoverable 409 "choose another".
 */
function unresolvedTurn(turn: ModelUnavailable): Extract<PreFlightResult, { ok: false }> {
  if (turn.reason === 'connection_unavailable' && !isPlatformLlmConfigured(process.env.ANTHROPIC_API_KEY, 'agent_sdk')) {
    return { ok: false, error: 'ai_not_configured', status: 503 };
  }
  if (turn.reason === 'registry_unavailable') {
    return { ok: false, error: turn.message, status: 503, code: turn.reason };
  }
  return { ok: false, error: turn.message, status: 409, code: turn.reason };
}


/**
 * Runs one DB phase of the pre-flight inside a short RLS context — the route's
 * `inRequestDb` (a fresh caller-scoped `withAuthDbAccessContext`).
 */
export type PreFlightDbPhaseRunner = <T>(fn: () => Promise<T>) => Promise<T>;

/** No runner: each phase runs in whatever context the caller already holds. */
const runPreFlightPhaseInAmbientContext: PreFlightDbPhaseRunner = (fn) => fn();

type PreFlightSession = NonNullable<Awaited<ReturnType<typeof getSession>>>;

/**
 * Validates rate limits, budget, session status, expiration, and sanitizes input.
 * Returns all values needed to proceed with message processing, or an error.
 *
 * #10415 / #1105: the per-user and per-org message rate limits are Redis
 * round-trips, so they must not run while a `withDbAccessContext` transaction
 * is held — that pins a pooled connection idle-in-transaction for the
 * round-trip, and for any event-loop stall that lands on it. With `inDb` the
 * checks run as two DB phases with the rate limit BETWEEN them and no
 * connection checked out. The order is unchanged: the session read and turn
 * resolution still precede the rate limit (a missing session or an unresolved
 * model consumes no capacity), and the rate limit still precedes the budget
 * and session-state checks (a request those refuse still consumes capacity).
 * Callers that pass `inDb` must NOT also wrap this call in a context, or the
 * rate limit runs inside it again.
 */
/**
 * #11395: the chat tool exposure the prompt is built from, or undefined for
 * the identity exposure (and every non-chat surface), which keeps today's
 * prompt paths untouched. Same resolver and inputs as the chat registration
 * (`chatPromptExposure`).
 */
async function chatPromptExposureFor(model: ResolvedModel): Promise<ToolExposure | undefined> {
  if (model.surface !== 'chat' || !model.toolProfileFacts) return undefined;
  if (effectiveToolProfile(model.toolProfileFacts, 'chat').profile === 'full') return undefined;
  const { listChatSurfaceToolNames, chatToolDomain } = await import('./aiAgentSdkTools');
  return chatPromptExposure(model.toolProfileFacts, { registryNames: listChatSurfaceToolNames, domainOf: chatToolDomain });
}

export async function runPreFlightChecks(
  sessionId: string,
  content: string,
  auth: AuthContext,
  pageContext?: AiPageContext,
  requestContext?: RequestLike,
  /** W05: the composer's model choice on this message (chat only; strict user resolution). */
  choice?: AiModelChoice,
  inDb: PreFlightDbPhaseRunner = runPreFlightPhaseInAmbientContext,
): Promise<PreFlightResult> {
  const loaded = await inDb(() => loadPreFlightTurn(sessionId, auth, choice));
  if (!loaded.ok) return loaded;
  const { session, model } = loaded;

  // Rate limits — between the DB phases (see above). checkAiRateLimit
  // self-contexts its effective-budget read when no context is held (#2190).
  try {
    const rateLimitError = await checkAiRateLimit(auth.user.id, session.orgId);
    if (rateLimitError) return { ok: false, error: rateLimitError };
  } catch (err) {
    console.error('[AI-SDK] Rate limit check failed:', err);
    return { ok: false, error: 'Unable to verify rate limits. Please try again.' };
  }

  return inDb(() => runPreFlightAdmission(sessionId, content, auth, session, model, pageContext, requestContext));
}

/** Pre-flight DB phase 1: the caller's session and this turn's resolved model. */
async function loadPreFlightTurn(
  sessionId: string,
  auth: AuthContext,
  choice: AiModelChoice | undefined,
): Promise<{ ok: true; session: PreFlightSession; model: ResolvedModel } | Extract<PreFlightResult, { ok: false }>> {
  const session = await getSession(sessionId, auth);
  if (!session) {
    return { ok: false, error: 'Session not found' };
  }
  const orgId = session.orgId;

  // Spec §9: every turn re-resolves the session's stored offering + options
  // (bounded fallback, recoverable refusal) — funding included, decided here,
  // before any admission check. One runtime (W06): chat and the script builder
  // both run the Agent SDK on the resolved model.
  const surface: AiSurface = session.type === 'script_builder' ? 'script_builder' : 'chat';
  let turn;
  try {
    turn = await resolveSessionTurn({ sessionId, surface, userId: auth.user.id, ...(choice ? { choice } : {}) });
  } catch (error) {
    captureException(error, undefined, { service: 'aiAgentSdk', orgId });
    return { ok: false, error: 'AI configuration could not be loaded. Try again.', status: 503 };
  }
  if (!turn.ok) return unresolvedTurn(turn);
  return { ok: true, session, model: turn };
}

/**
 * Pre-flight DB phase 2, after the rate limit: budget, session state and
 * expiry, input sanitisation and the system prompt.
 */
async function runPreFlightAdmission(
  sessionId: string,
  content: string,
  auth: AuthContext,
  session: PreFlightSession,
  model: ResolvedModel,
  pageContext: AiPageContext | undefined,
  requestContext: RequestLike | undefined,
): Promise<PreFlightResult> {
  const orgId = session.orgId;

  // Budget
  try {
    // Funding from the RESOLVED offering (quorum #4).
    const denial = await checkBudgetDetailed(orgId, model.funding);
    if (denial) {
      const billingCode = aiDenialClientCode(denial.reason);
      return { ok: false, error: denial.message, status: 402, ...(billingCode ? { billingCode } : {}) };
    }
  } catch (err) {
    console.error('[AI-SDK] Budget check failed:', err);
    return { ok: false, error: 'Unable to verify budget. Please try again.' };
  }

  if (session.status !== 'active') {
    // 'expired' must read as expired to the caller: routes map on the word to
    // return 410, and a session retired eagerly (streamingSessionManager's
    // eviction stamps 'expired') reaches this branch BEFORE the age checks
    // below would have produced that wording lazily. Without this, the same
    // terminal state surfaced as 410 or 400 depending purely on which path
    // got there first.
    // #11609: 'closed' (ended elsewhere, e.g. DELETE /ai/sessions/:id) is worded
    // the same way so the route can code it (410 session_closed) instead of a
    // bare 400 the client can only show raw.
    if (session.status === 'expired') return { ok: false, error: 'Session has expired. Please start a new session.' };
    return { ok: false, error: 'This conversation was closed. Please start a new session.', sessionRefusal: 'session_closed' };
  }

  if (session.turnCount >= session.maxTurns) {
    // Coded 409: a client can roll to a fresh session (Wisp does, on its one
    // thread) instead of showing a dead end. Nothing ran, so a re-send is safe.
    return { ok: false, error: `Session turn limit reached (${session.maxTurns})`, status: 409, code: 'turn_limit_reached' };
  }

  // Session expiration (#11430: the one rule, shared with GET /sessions/:id and
  // the idle sweep): stamps 'expired' and schedules the Wisp summary finalize.
  const expiry = await expireIfStale(session);
  if (expiry) return { ok: false, error: sessionExpiredError(expiry) };

  // Sanitize input
  const { sanitized: sanitizedContent, flags: sanitizeFlags } = sanitizeUserMessage(content);
  if (sanitizeFlags.length > 0) {
    console.warn('[AI-SDK] Input sanitization flags:', sanitizeFlags, 'session:', sessionId);
    if (requestContext) {
      writeAuditEvent(requestContext, {
        ...aiSessionRecordOwner(auth),
        action: 'ai.security.prompt_injection_detected',
        resourceType: 'ai_session',
        resourceId: sessionId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
        initiatedBy: 'ai',
        details: {
          flags: sanitizeFlags,
          originalLength: content.length,
          sanitizedLength: sanitizedContent.length,
          sessionId,
        },
      });
    }
  }

  // Build system prompt
  let sanitizedPageContext: AiPageContext | undefined;
  try {
    sanitizedPageContext = pageContext ? sanitizePageContext(pageContext) : undefined;
  } catch (err) {
    console.error('[AI-SDK] Failed to sanitize page context:', err);
    sanitizedPageContext = undefined;
    if (requestContext) {
      writeAuditEvent(requestContext, {
        ...aiSessionRecordOwner(auth),
        action: 'ai.security.page_context_sanitization_failed',
        resourceType: 'ai_session',
        resourceId: sessionId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
        initiatedBy: 'ai',
        result: 'failure' as const,
        errorMessage: err instanceof Error ? err.message : 'Unknown sanitization error',
      });
    }
  }
  // #11395 (Decision 7): a constrained chat tool exposure gets the compact
  // prompt, rebuilt every turn (the stored prompt is the `full` one and is
  // never overwritten), so switching back to `full` restores it byte-for-byte.
  // Identity exposures take the unchanged paths below.
  const buildTurnPrompt = async (
    forModel: ResolvedModel,
    promptExposure: ToolExposure | undefined,
  ): Promise<{ prompt: string } | { refusal: Extract<PreFlightResult, { ok: false }> }> => {
    // Resolve the live ceiling BEFORE rebuilding a Wisp prompt: record context
    // and the thread seed must both respect the grant, not just the caller.
    // #11395: a constrained exposure rebuilds every turn, page or not, so a
    // Wisp session takes this branch then too (ceiling + thread seed, never
    // the bare rebuild below).
    if (session.wispGrantId && (sanitizedPageContext || promptExposure)) {
      const { lookupWispGrant, wispSeedForSession, WispSessionUnavailableError } = await import('./wisp/chatCeiling');
      const { resolveGrantCeiling, GrantInactiveError } = await import('./wisp/grantAuthority');
      try {
        const grant = await lookupWispGrant(sessionId);
        if (!grant) throw new WispSessionUnavailableError('grant_unpinned', sessionId);
        const ceiling = await resolveGrantCeiling(grant.grantId, grant.revisionId);
        return {
          prompt: [
            promptExposure
              ? await buildSystemPrompt(auth, sanitizedPageContext, undefined, ceiling, promptExposure)
              : await buildSystemPrompt(auth, sanitizedPageContext, undefined, ceiling),
            await wispSeedForSession(grant, auth, ceiling, sanitizedPageContext, forModel.logicalModel),
          ].filter(Boolean).join('\n'),
        };
      } catch (err) {
        if (err instanceof WispSessionUnavailableError) return { refusal: { ok: false, error: err.message, status: 409 } };
        if (err instanceof GrantInactiveError && err.kind !== 'corrupt') {
          return { refusal: { ok: false, error: 'Your Wisp grant is no longer active. Start a new Wisp conversation to continue.', status: 409 } };
        }
        throw err;
      }
    }
    if (promptExposure) {
      return { prompt: await buildSystemPrompt(auth, sanitizedPageContext, undefined, undefined, promptExposure) };
    }
    return {
      prompt: sanitizedPageContext
        ? await buildSystemPrompt(auth, sanitizedPageContext)
        : (session.systemPrompt ?? await buildSystemPrompt(auth)),
    };
  };
  const promptExposure = await chatPromptExposureFor(model);
  const built = await buildTurnPrompt(model, promptExposure);
  if ('refusal' in built) return built.refusal;
  const systemPrompt = built.prompt;
  // #11395: a failover hop (routes/ai.ts) may land on an offering with another
  // tool profile; its registration follows that model, so its prompt must too.
  // Same prompt exposure: this turn's prompt, unchanged.
  const systemPromptFor = async (next: ResolvedModel): Promise<string> => {
    const nextExposure = await chatPromptExposureFor(next);
    if ((nextExposure?.fingerprint ?? null) === (promptExposure?.fingerprint ?? null)) return systemPrompt;
    const rebuilt = await buildTurnPrompt(next, nextExposure);
    if ('refusal' in rebuilt) throw new Error(rebuilt.refusal.error);
    return rebuilt.prompt;
  };

  // A durable reservation is acquired immediately before provider dispatch by
  // the route. Returning an advisory remaining-budget snapshot here would
  // recreate the check-then-spend race this preflight must not authorize.
  return { ok: true, session, sanitizedContent, systemPrompt, maxBudgetUsd: undefined, model, systemPromptFor };
}

/**
 * #5205 W05 (#5210), spec §6.3: wraps a `transitionIntent` CAS to a terminal
 * status with its `intent_outbox` publication in ONE atomic system-scoped
 * transaction — `transitionIntent` opens its own `withSystemDbAccessContext`,
 * which JOINS this already-open one (db/index.ts's "refuses to nest"), so
 * both writes commit together. Only fires when the CAS actually wins,
 * matching every other terminal writer's posture (a lost race means some
 * other writer already terminalized this intent and owns its outbox row).
 *
 * `taskId` is always `null` here by construction: every intent this file
 * transitions was created by THIS session's own
 * `createActionIntent(session.auth, {...})` call above, which never threads a
 * `task` context through — task-linked admission is a durable-worker-only
 * path in the thin slice (spec P3-1: "supervised mode only... no direct
 * act"). `publishIntentTerminalOutbox` is still the call site (not a bare
 * `intentOutbox` insert) because it is the ONE helper every terminal writer
 * in baseline §3.2's inventory uses, and the contract test enumerates that
 * inventory by call site, not by whether task-linkage happens to be reachable
 * today.
 */
async function transitionIntentAndPublish(
  intentId: string,
  to: 'completed' | 'failed',
  patch: ActionIntentTransitionPatch,
  orgId: string,
  event: 'intent_completed' | 'intent_failed',
): Promise<boolean> {
  return withSystemDbAccessContext(async () => {
    const won = await transitionIntent(intentId, 'executing', to, patch);
    if (won) {
      // Chat intents are never flow-originated (this path only transitions
      // intents its own session minted), so there is no run to wake.
      await publishIntentTerminalOutbox(db, { id: intentId, orgId, taskId: null, requestingFlowRunId: null }, event);
    }
    return won;
  });
}

/**
 * #5232: `transitionIntent` returns `false` on a lost compare-and-swap and
 * never throws, so every `transitionIntentAndPublish` call site has to decide
 * what a LOST race means for it. Two cases, and the difference is whether the
 * tool already ran:
 *
 * - `executed: false` — the CAS is attempted BEFORE the tool runs (a
 *   revalidation stop, an effect-digest mismatch, or the tier-3 catch's
 *   self-heal). Losing means some other writer (the stale-executing reaper,
 *   the durable release worker, or a duplicate delivery) already terminalized
 *   this intent. There is no side effect to reconcile and no result to lose —
 *   the intent is terminal either way. Mirrors `intentReleaseWorker.ts`'s
 *   `failIntent`, which returns quietly on the same race rather than writing
 *   a duplicate audit row for an event that already happened once. A warn
 *   line, because "which writer won" is still worth being able to grep, plus
 *   (#5326) a `breeze_action_intents_total{outcome="cas_lost"}` bump so the
 *   contention rate is countable — the warn alone left this path invisible to
 *   Prometheus. Still no Sentry event and no audit row: expected contention
 *   with no side effect to reconcile is not an error.
 *
 * - `executed: true` — the CAS is attempted AFTER the tool had its real-world
 *   side effect. The effect happened and cannot be undone, but the intent now
 *   carries the winner's terminal state, so the result THIS execution produced
 *   is recorded nowhere. That is the hole this helper exists to close: log,
 *   `captureException`, and write an `action_intent.executed` /
 *   `result: 'failure'` audit row carrying an explicit `execution_cas_lost`
 *   marker.
 *
 *   The log + `captureException` half is taken straight from
 *   `intentReleaseWorker.ts`'s own `executing -> completed` loss. The durable
 *   record is NOT: the worker re-persists the outcome on the intent's TASK
 *   OPERATION row (`persistTaskOperationOutcome`, #5209), which is a channel
 *   this file does not have — every intent it transitions is created without a
 *   task context, so `taskId` is null by construction (see
 *   `transitionIntentAndPublish` above). The audit row is this path's
 *   equivalent durable record, not a claim of parity. The worker's own three
 *   lost-CAS branches still write no audit row of their own; backporting one
 *   is a separate change, deliberately not made here.
 *
 * Never retries the tool: a lost CAS means another writer owns the intent, and
 * re-running would double-execute a real side effect — the precise thing the
 * `approved -> executing` CAS exists to prevent.
 *
 * Written as a direct `writeAuditEvent` rather than `recordActionIntentEvent`
 * for the same reason `intentReleaseWorker.ts`'s `auditReleaseFailure` is:
 * `ActionIntentOutcome` has no "outcome executed, but it failed" member, so
 * routing through that helper would file this as `result: 'success'`. The
 * Prometheus counter is bumped separately so `executed` totals still include
 * this path.
 *
 * `actionName`/`source` are supplied by the caller rather than re-read from the
 * intent row: every intent this file transitions was created by its own
 * `createActionIntent(session.auth, { toolName, source: 'chat', ... })` call
 * above, so both are known by construction and a DB read on an error path
 * would only add a second way to fail.
 */
const INLINE_CAS_LOST_ERROR_CODE = 'execution_cas_lost';

function reportLostTerminalCas(opts: {
  intentId: string;
  orgId: string;
  toolName: string;
  intendedStatus: 'completed' | 'failed';
  /** Hardcoded string literal per call site; allowlisted Sentry tag. */
  casLabel: string;
  executed: boolean;
}): void {
  const { intentId, orgId, toolName, intendedStatus, casLabel, executed } = opts;

  if (!executed) {
    console.warn(
      `[AI-SDK] Lost the executing->${intendedStatus} CAS for intent ${intentId} (${casLabel}) — `
      + 'another writer already terminalized it; the tool never ran',
    );
    // #5326: metric only — no Sentry, no audit marker. The tool never ran, so
    // nothing was lost but the transition itself, and losing it to a reaper or
    // the durable worker is expected under contention. It still has to be
    // COUNTABLE: a rising cas_lost rate means the pre-execution paths are
    // racing something, and a console.warn cannot carry that signal.
    try {
      recordActionIntentMetric('chat', toolName, 'cas_lost');
    } catch (err) {
      // Mirrors the `executed: true` branch's guard below, for the same
      // reason: every caller of this helper is reporting SOME other failure
      // (a revalidation stop, a digest mismatch, the tier-3 catch), and a
      // throw out of the metrics layer here would unwind into that caller's
      // outer catch — replacing the specific reason it had already computed
      // with a generic `execution_error`. Observability must never be able
      // to overwrite the diagnosis it exists to support.
      console.error(`[AI-SDK] Failed to record the cas_lost metric for intent ${intentId}:`, err);
    }
    return;
  }

  console.error(
    `[AI-SDK] Lost the executing->${intendedStatus} CAS for intent ${intentId} (${casLabel}) — `
    + 'a reaper or duplicate delivery likely already terminalized it; the tool DID execute',
  );
  captureException(
    new Error(`intent ${intentId} executed but lost the executing->${intendedStatus} CAS`),
    undefined,
    { cas_label: casLabel },
  );

  try {
    writeAuditEvent(requestLikeFromSnapshot({}), {
      orgId,
      action: 'action_intent.executed',
      resourceType: 'action_intent',
      resourceId: intentId,
      actorType: 'system',
      actorId: null,
      result: 'failure',
      details: {
        actionName: toolName,
        source: 'chat',
        errorCode: INLINE_CAS_LOST_ERROR_CODE,
        intendedStatus,
        casLabel,
        executed: true,
      },
    });
    recordActionIntentMetric('chat', toolName, 'executed');
  } catch (err) {
    // Only a SYNCHRONOUS throw reaches here (a bug in the payload sanitiser,
    // say): `writeAuditEvent` is a fire-and-forget `void writeAuditEventAsync`
    // (auditEvents.ts) and the underlying `createAuditLogAsync` never rejects —
    // it catches internally and routes a real DB-write failure to its own retry
    // queue plus `captureException`. So this catch is not what makes a failed
    // marker write observable; it exists so that the one failure mode the audit
    // layer canNOT absorb doesn't take the rest of postToolUse down with it.
    console.error(`[AI-SDK] Failed to write the CAS-lost audit marker for intent ${intentId}:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}

// ============================================
// Session-scoped preToolUse factory
// ============================================

/**
 * #10973: can the grant's unattended-reads switch apply to this call at all?
 * The live ceiling must say on, and the gate must be able to skip the card, under
 * the same carve-outs as every other auto-execution (see the read-only branch in
 * the gate). A call that fails this keeps its base tier: a paused session's
 * Security query stays a durable Tier-3 intent instead of becoming a lighter card.
 */
function unattendedReadsApply(
  session: ActiveSession,
  wispState: WispCallState | null,
  customTool: boolean,
): boolean {
  return !session.isPaused && unattendedReadsApplyUnlessPaused(session, wispState, customTool);
}

/** `unattendedReadsApply` without its pause carve-out. Only for saying why a card asks. */
function unattendedReadsApplyUnlessPaused(
  session: ActiveSession,
  wispState: WispCallState | null,
  customTool: boolean,
): boolean {
  if (wispState?.ceiling.unattendedReads !== true || customTool) return false;
  if (session.auth.principal?.kind !== 'user_session' || session.auth.helperDeviceId) return false;
  const planInFlight = Boolean(session.activePlanId)
    && (session.approvalMode === 'action_plan' || session.approvalMode === 'hybrid_plan');
  return !planInFlight;
}

/**
 * #11990 W01: would this call run without a card if the chat were not paused?
 * Read only to say why the card of a PAUSED chat asks; nothing is decided on it.
 * Follows the card-free paths of the gate below and their plan carve-out, and
 * answers true only where the pause is certainly the difference: a path that
 * depends on a lookup the gate skipped (another person's concern, a shared
 * memory) answers false, and the card then gives no reason rather than a wrong
 * one. The one bound it does not count is how many notes this chat or device
 * already has.
 */
function skipsCardUnlessPaused(
  session: ActiveSession,
  toolName: string,
  input: Record<string, unknown>,
  check: { tier: number; readOnly?: boolean },
  wispState: WispCallState | null,
  customTool: boolean,
): boolean {
  const { tier } = check;
  if (session.activePlanId && (session.approvalMode === 'action_plan' || session.approvalMode === 'hybrid_plan')) {
    // While a plan runs, only its next step goes without a card.
    return tier < 3
      && !isSecretBearingTool(toolName)
      && matchPlanStep(session, toolName, input).matches
      && planStepWithinApprovedRisk(session, tier);
  }
  // The only Tier-3 call any path covers: the switch lowers it (checkGuardrails).
  const read = unattendedReadsApplyUnlessPaused(session, wispState, customTool)
    ? classifyWispUnattendedRead(toolName, input)
    : null;
  if (tier !== 2) return read?.kind === 'security_event_query';
  if (session.approvalMode === 'auto_approve' || check.readOnly === true) return true;
  if (customTool) return false;
  if (TIER2_NOTE_WRITE_TOOLS.has(toolName)) return noteWriteFitsContentBounds(input);
  if (read) return true;
  switch (wispState ? WISP_SELF_STATE_TOOLS.get(toolName) : undefined) {
    case 'adds_row':
    case 'own_thread':
    case 'own_check_in':
      return true;
    case 'own_memory':
      return input.ownerKind === 'user';
    default:
      return false;
  }
}

/**
 * Creates a PreToolUseCallback that enforces guardrails, RBAC, rate limits,
 * and the approval gate before MCP tool execution. This runs inside
 * makeHandler() in aiAgentSdkTools.ts and IS invoked for in-process MCP
 * server tools.
 */
/**
 * The model-facing text for an action intent that could not be created.
 *
 * Generic for every failure the model cannot act on — but a `run_script`
 * whose proposal is no longer runnable is the model's to fix (#7918).
 * `createActionIntent` CAS-claims a proposal for exactly one intent, so a
 * second run of a proposal that already ran is refused with
 * `ActionIntentError('proposal_not_runnable')`. Reported as "Failed to create
 * approval record", the model told the user nothing had run, when the first
 * run had in fact completed on the device. Matched on the error's `code`
 * (the class lives in intentService, whose module this file's tests mock).
 */
export function intentCreationRefusal(toolName: string, input: unknown, err: unknown): string {
  const code = err instanceof Error ? (err as Error & { code?: unknown }).code : undefined;
  const proposalId = (input as { proposalId?: unknown } | null)?.proposalId;
  if (toolName === 'run_script' && code === 'proposal_not_runnable' && typeof proposalId === 'string') {
    return `proposal_not_runnable: proposal ${proposalId} cannot start another run. A proposal runs once, `
      + 'and this one is already claimed by an earlier run_script (one that ran, or one still awaiting approval), '
      + 'has expired, or is no longer reviewed. '
      + 'Call get_script_proposal: its executions list each run\'s executionId, and get_script_execution reads '
      + 'that run\'s output. To run the script again, submit it as a new proposal with propose_script.';
  }
  // #8600: a device-group refusal (too large, not found, empty, out of scope,
  // malformed) says what to do instead. The messages are existence-neutral by
  // construction (actionIntents/runScriptGroupTarget.ts), so they are safe to
  // hand back to the model verbatim.
  if (toolName === 'run_script' && typeof code === 'string' && code.startsWith('group_target_') && err instanceof Error) {
    return `${code}: ${err.message}`;
  }
  // W16 PR B (#6786): nothing pins for a design outside the intent's org or one that
  // is missing. One message for both, so it does not say whether the id exists.
  if (toolName === 'manage_fleet_designs' && code === 'effect_digest_unresolvable') {
    return 'fleet_design_not_found: Nothing was filed. No Fleet Design with this report id could be read in the '
      + 'organization this request belongs to. Check the id with list_fleet_designs and try again.';
  }
  // #12956 W03a (review B-1): a Wisp promotion is requested on the Impact page
  // by a person; the message says where, and is safe to hand back verbatim.
  if (toolName === 'manage_ai_agents' && code === 'wisp_promotion_route_only' && err instanceof Error) {
    return `${code}: ${err.message}`;
  }
  return 'Failed to create approval record';
}

/**
 * #9854: the refusal `executeTool` would return for this input, computed
 * before approval so a call that can never run is not put to a human.
 *
 * Validates exactly what `executeTool` will validate: the helper-scoped input
 * for a Helper session (`applyHelperDeviceScope`), the raw input otherwise.
 * Only core tools with a `toolInputSchemas` entry are checked here — tenant
 * (BYO MCP), extension and session-aware tools validate on their own path,
 * and `validateToolInput` refuses a tool with no schema outright.
 */
function preApprovalInputRefusal(
  session: ActiveSession,
  toolName: string,
  input: Record<string, unknown>,
  isTenantTool: boolean,
): string | null {
  if (isTenantTool || !Object.hasOwn(toolInputSchemas, toolName)) return null;
  let effectiveInput = input;
  if (session.auth.helperDeviceId) {
    const scoped = applyHelperDeviceScope(toolName, input, session.auth.helperDeviceId);
    if ('error' in scoped) return scoped.error;
    effectiveInput = scoped.input;
  }
  const validation = validateToolInput(toolName, effectiveInput);
  return validation.success ? null : validation.error;
}

/**
 * #11432: what `AiTool.validateBeforeFiling` refuses for this call, or null.
 * Read from the shared registry map (`aiToolNames.ts`), which `aiTools.ts`
 * fills, so this module never imports the registry hub itself. A tool without
 * the hook is left to its handler, and its call's reach is never built here.
 */
function preFilingToolRefusal(toolName: string, input: Record<string, unknown>, auth: () => AuthContext): string | null {
  const validate = registeredAiTools.get(toolName)?.validateBeforeFiling;
  if (!validate) return null;
  const verdict = validate(input, auth());
  return verdict.ok ? null : verdict.error;
}

/**
 * #11287: what `AiTool.precheckBeforeFiling` refuses for this call, or null.
 *
 * Its only outputs are a refusal and "no opinion": a pass, a throw and a
 * malformed answer all return null, and the caller then does exactly what it
 * does for a tool with no such check. A throw is reported, not turned into a
 * refusal: the handler repeats the check after approval, so a database hiccup
 * here must not block a call that may well succeed.
 *
 * A Helper call is judged on the input `executeTool` will run (its device
 * forced to the helper's own), as in `preApprovalInputRefusal`.
 */
async function preFilingReadRefusal(
  session: ActiveSession,
  toolName: string,
  input: Record<string, unknown>,
  auth: () => AuthContext,
): Promise<string | null> {
  const precheck = registeredAiTools.get(toolName)?.precheckBeforeFiling;
  if (!precheck) return null;
  try {
    let effectiveInput = input;
    if (session.auth.helperDeviceId) {
      const scoped = applyHelperDeviceScope(toolName, input, session.auth.helperDeviceId);
      if ('error' in scoped) return scoped.error;
      effectiveInput = scoped.input;
    }
    const verdict = await precheck(effectiveInput, auth());
    return verdict.ok ? null : verdict.error;
  } catch (err) {
    console.error(`[AI-SDK] Pre-filing check failed for '${toolName}' (session ${session.breezeSessionId}); asking for approval as before`, err);
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, { service: 'aiAgentSdk', orgId: session.orgId });
    return null;
  }
}

// ============================================
// Wisp W04 Task 4 — the delegation ceiling on every chat tool call
// ============================================

/** A Wisp call's verified ceiling, kept until the call's allowed exit. */
type WispCallState = {
  ceiling: GrantCeiling;
  permissionKeys: string[];
  /** #11432: the thread-focus write default the gate resolved; every narrowing of this call passes it. */
  writeDefaultOrgId: string | null;
  narrow: typeof import('./wisp/chatCeiling').narrowAuthToCeiling;
};

/** The gate itself could not run (DB down, module failure): the call is denied, never ungated. */
export const WISP_GATE_UNAVAILABLE_MESSAGE =
  "Wisp couldn't verify your grant for this action, so it wasn't run. Try again in a moment.";

function auditWispRefusal(
  session: ActiveSession,
  toolName: string,
  refusal: WispCeilingRefusal,
): void {
  if (!session.auditSnapshot || !session.wispGrant) return;
  writeAuditEvent(requestLikeFromSnapshot(session.auditSnapshot), {
    ...aiSessionRecordOwner(session.toolAuth ?? session.auth),
    action: 'wisp.ceiling_refused',
    resourceType: 'ai_session',
    resourceId: session.breezeSessionId,
    actorId: session.auth.user.id,
    actorEmail: session.auth.user.email,
    initiatedBy: 'ai',
    result: 'failure',
    errorMessage: refusal.message,
    details: { toolName, code: refusal.code, detail: refusal.detail, grantId: session.wispGrant.grantId },
  });
}

/**
 * Run `enforceWispCeiling` for one call of a Wisp session against the
 * session's CURRENT `toolAuth`. Never throws: a refusal is audited and returned
 * as the user-visible denial; an unexpected error denies with
 * WISP_GATE_UNAVAILABLE_MESSAGE (fail closed — there is no ungated fallback).
 * The Wisp graph is imported lazily, as in createSession: an ordinary session
 * never loads it.
 */
async function runWispCeilingGate(
  session: ActiveSession,
  toolName: string,
  input: Record<string, unknown>,
  tenant: TenantToolDescriptor | undefined,
): Promise<{ ok: true; state: WispCallState } | { ok: false; denial: { allowed: false; error: string } }> {
  const grant = session.wispGrant;
  try {
    if (!grant) throw new Error('runWispCeilingGate called for a session without a Wisp grant');
    const { enforceWispCeiling, narrowAuthToCeiling } = await import('./wisp/chatCeiling');
    const result = await enforceWispCeiling({
      grant,
      toolName,
      // A tenant (BYO MCP) tool acts in the org its executor is handed
      // (streamingSessionManager's getOrgId), whatever its own arguments say.
      input: tenant ? {} : input,
      sessionOrgId: tenant ? (session.toolAuth.orgId ?? session.orgId) : session.orgId,
      sessionId: session.breezeSessionId,
      toolAuth: session.toolAuth,
      ...(tenant ? { permissionRequirement: tenantToolPermissionRequirement(tenant.tier) } : {}),
    });
    if (!result.ok) {
      auditWispRefusal(session, toolName, result.refusal);
      return { ok: false, denial: { allowed: false, error: result.refusal.message } };
    }
    return {
      ok: true,
      state: {
        ceiling: result.ceiling,
        permissionKeys: result.permissionKeys,
        writeDefaultOrgId: result.writeDefaultOrgId ?? null,
        narrow: narrowAuthToCeiling,
      },
    };
  } catch (err) {
    console.error(`[AI-SDK] Wisp ceiling gate failed for '${toolName}' (session ${session.breezeSessionId}); denying`, err);
    captureException(err, undefined, { service: 'aiAgentSdk', orgId: session.orgId });
    auditWispRefusal(session, toolName, { code: 'wisp_gate_unavailable', detail: 'unavailable', message: WISP_GATE_UNAVAILABLE_MESSAGE });
    return { ok: false, denial: { allowed: false, error: WISP_GATE_UNAVAILABLE_MESSAGE } };
  }
}

/**
 * #10428 W06: the standing-instruction check for one Wisp call, under the
 * ceiling this call passed. Never throws: any failure refuses the call (only
 * a Wisp Tier >= 2 call reaches it).
 */
async function standingInstructionCheck(
  session: ActiveSession,
  wispState: WispCallState,
  toolName: string,
  input: Record<string, unknown>,
): Promise<{ action: 'refuse'; error: string } | { action: 'warn'; text: string } | { action: 'none' }> {
  try {
    // The call's own reach expands a run_script group target to its devices.
    return await checkStandingInstructionsForCall({ ceiling: wispState.ceiling, toolName, input, auth: callReach(session, wispState) });
  } catch (err) {
    console.error(`[AI-SDK] Standing-instruction check failed for '${toolName}'; refusing`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return { action: 'refuse', error: STANDING_CHECK_UNAVAILABLE_MESSAGE };
  }
}

/**
 * #10193 — who an approval raised from this chat session is attributed to on
 * the approval row, the mobile push and the intent: Wisp under a grant (the
 * grant-driven voice, #10131), Breeze AI otherwise.
 */
function chatApprovalClientLabel(session: ActiveSession): string {
  return session.wispGrant ? 'Wisp' : 'Breeze AI';
}

/**
 * The org reach of ONE tool call: the session's tool auth, cut to the Wisp
 * ceiling when a grant governs the session (the same narrowing the allowed
 * exit of `createSessionPreToolUse` hands the handler). Used to resolve a
 * record the call names by id (#10384) without reaching further than the
 * handler itself could.
 */
function callReach(session: ActiveSession, wispState: WispCallState | null): AuthContext {
  const toolAuth = session.toolAuth ?? session.auth;
  return wispState
    ? wispState.narrow(toolAuth, wispState.ceiling, session.breezeSessionId, wispState.permissionKeys, wispState.writeDefaultOrgId)
    : toolAuth;
}

/**
 * #10144 — the coordinator's cheap, deterministic gates for one
 * `launch_specialist` call, run after RBAC and the rate limit but before any
 * approval card: a call the coordinator would refuse (`wisp_grant_required`,
 * `unknown_kind`, `invalid_params`, `no_sweep_schedule`, `no_effective_agent`,
 * `agent_disabled` (#10193), …) is refused here with the SAME code (and
 * `message`) the tool's handler returns, and nobody is asked to approve a
 * request that cannot run. Runs after the Wisp ceiling
 * gate, so the target org is already inside the grant; on a pass it returns
 * that org's name for the card.
 *
 * Advisory, never authority: `requestSpecialist` re-runs every gate when the
 * approved call executes. So a precheck that cannot run (DB hiccup) is
 * reported and the call proceeds to its normal approval — failing it closed
 * would block a request the coordinator may well admit.
 */
async function specialistPreApprovalGate(
  session: ActiveSession,
  input: Record<string, unknown>,
  wispState: WispCallState | null,
): Promise<{ ok: true; orgName: string | null } | { ok: false; denial: { allowed: false; error: string; detail?: string; message?: string } }> {
  // The tool is inert without a grant (aiToolsWisp: GRANT_REQUIRED) — a plain
  // chat session must not ask for approval first.
  if (!session.wispGrant || !wispState) {
    return { ok: false, denial: { allowed: false, error: 'wisp_grant_required' } };
  }
  try {
    // Lazy, as aiToolsWisp does: the coordinator's closure reaches the tool registry.
    const { precheckSpecialistRequest } = await import('./wisp/coordinator');
    const result = await precheckSpecialistRequest({
      orgId: String(input.orgId),
      partnerId: wispState.ceiling.partnerId,
      kind: String(input.kind),
      params: input.params && typeof input.params === 'object' ? input.params as Record<string, unknown> : {},
    });
    if (result.ok) return { ok: true, orgName: result.orgName };
    return {
      ok: false,
      denial: {
        allowed: false,
        error: result.refused,
        ...(result.detail ? { detail: result.detail } : {}),
        // #10193: the sentence the model reads back (names a switched-off agent).
        ...(result.message ? { message: result.message } : {}),
      },
    };
  } catch (err) {
    console.error(`[AI-SDK] launch_specialist precheck failed (session ${session.breezeSessionId}); asking for approval as before`, err);
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, { service: 'aiAgentSdk', orgId: session.orgId });
    return { ok: true, orgName: null };
  }
}

/**
 * #10392 — may this Wisp bookkeeping call run without the per_step card? The
 * per-tool scopes live in wisp/selfStateTools.ts. Any doubt keeps the card:
 * a tool outside the map, a memory that is neither the grantor's own nor a
 * customer fact in the words they just typed (wisp/statedFact.ts), a missing
 * concernId, a concern this grant did not raise, or a lookup that fails.
 */
async function wispSelfStateSkipsCard(
  session: ActiveSession,
  toolName: string,
  input: Record<string, unknown>,
  wispState: WispCallState,
): Promise<boolean> {
  switch (WISP_SELF_STATE_TOOLS.get(toolName)) {
    case 'adds_row':
      return true;
    // The handler pins the row to the call's grant (cancelCheckIn is keyed on
    // grant_id), so the only rows it can touch are this grant's own.
    case 'own_thread':
      return true;
    // A check-in on this grant's own thread. A `run` one admits one capped
    // assessment when it fires; it no longer asks (bounds and cost:
    // selfStateTools.ts). Any other mode is refused by input validation
    // before this; keeping the card here is defense in depth.
    case 'own_check_in':
      return input.mode === undefined || input.mode === 'notify' || input.mode === 'run';
    case 'own_memory': {
      if (input.ownerKind === 'user') return true;
      const turn = session.currentTurn;
      if (!turn || turn.statedFactSaved) return false;
      try {
        const [{ isStatedFact }, { replacesAnothersMemory }, { scrubSubjectKey }] = await Promise.all([
          import('./wisp/statedFact'), import('./wisp/memoryBroker'), import('./wisp/memoryTools'),
        ]);
        const subjectKey = String(input.subjectKey);
        // A key the save would rewrite lands under another one than the lookup below asks about.
        if (!isStatedFact(input, turn.userMessage) || scrubSubjectKey(subjectKey) !== subjectKey) return false;
        // Taken before the lookup, so two calls the SDK runs in parallel cannot both pass.
        if (turn.statedFactSaved) return false;
        turn.statedFactSaved = true;
        const replaces = await replacesAnothersMemory(wispState.ceiling, { orgId: String(input.orgId), blockType: 'fact', subjectKey });
        if (replaces) turn.statedFactSaved = false;
        return !replaces;
      } catch (err) {
        turn.statedFactSaved = false;
        console.error(`[AI-SDK] Wisp stated-fact lookup failed for '${toolName}' (session ${session.breezeSessionId}); asking for approval`, err);
        captureException(err instanceof Error ? err : new Error(String(err)), undefined, { service: 'aiAgentSdk', orgId: session.orgId });
        return false;
      }
    }
    case 'own_concern': {
      if (typeof input.concernId !== 'string') return false;
      try {
        const { isLiveConcernRaisedByGrant } = await import('./wisp/concerns');
        return await isLiveConcernRaisedByGrant(wispState.ceiling, input.concernId);
      } catch (err) {
        console.error(`[AI-SDK] Wisp own-concern lookup failed for '${toolName}' (session ${session.breezeSessionId}); asking for approval`, err);
        captureException(err instanceof Error ? err : new Error(String(err)), undefined, { service: 'aiAgentSdk', orgId: session.orgId });
        return false;
      }
    }
    default:
      return false;
  }
}

/**
 * Card-free note calls in flight per chat session (keyed by the ai_sessions id,
 * so a rebuilt session object shares it): reserved before the gate's first
 * await, released once the call's executing row is written or the call is
 * refused. Together with the durable count of written rows this keeps calls
 * the SDK runs in parallel from sharing one session slot.
 */
const noteWriteInFlight = new Map<string, number>();

type NoteWriteDecision = { skip: false } | { skip: true; release: () => void };
const NOTE_WRITE_ASKS: NoteWriteDecision = { skip: false };

/**
 * Whether this append-only note (aiNoteWrites.ts) may run without the card.
 * Order matters:
 *  1. content: details, expiry and device id fit (no DB);
 *  2. a session slot is reserved synchronously, before any await;
 *  3. the org/site/device access check, under the session's tool auth. A
 *     device the caller cannot reach gets NO device count; past step 4 it is
 *     let through, and the tool dispatch refuses it exactly as it refuses any
 *     other call for that device, so whether a card appeared says nothing
 *     about its notes;
 *  4. the conversation count (for every device, reachable or not): this session's set_device_context rows that ran
 *     with no recorded approver (`ai_tool_executions`, durable across a
 *     session rebuild, restart or deploy) plus the calls in flight;
 *  5. the device counts (active notes and notes in the last 24 h), under the
 *     session's tool auth (RLS). The handler counts again under a per-device
 *     lock before it writes (brainDeviceContext.createDeviceContext).
 * Any failure asks. A `skip: true` result carries `release`, which the gate
 * calls after the call's executing row is written or the call is refused.
 */
async function noteWriteSkipsCard(session: ActiveSession, input: Record<string, unknown>): Promise<NoteWriteDecision> {
  if (!noteWriteFitsContentBounds(input)) return NOTE_WRITE_ASKS;
  const key = session.breezeSessionId;
  // Read with the reservation, before the durable count starts: a call that
  // finished since then wrote its row before this count reads.
  const inFlight = (noteWriteInFlight.get(key) ?? 0) + 1;
  noteWriteInFlight.set(key, inFlight);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    const left = (noteWriteInFlight.get(key) ?? 1) - 1;
    if (left > 0) noteWriteInFlight.set(key, left);
    else noteWriteInFlight.delete(key);
  };
  try {
    const deviceId = input.deviceId as string;
    const device = await withAuthDbAccessContext(session.toolAuth, () => readCardFreeNoteBudget(deviceId, session.toolAuth));
    // The conversation bound applies whether or not the device is reachable:
    // it says nothing about the device.
    const written = await withDbAccessContext(
      { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
      () => countSessionCardFreeNotes(session.breezeSessionId),
    );
    if (!(written + inFlight <= NOTE_WRITE_AUTO_MAX_PER_SESSION)) {
      release();
      return NOTE_WRITE_ASKS;
    }
    // Unreachable: no device count ran; the dispatch refuses the call.
    if (device === null) return { skip: true, release };
    if (!cardFreeNoteFits(device)) {
      release();
      return NOTE_WRITE_ASKS;
    }
    return { skip: true, release };
  } catch (err) {
    console.error(`[AI-SDK] card-free note bounds could not be read (session ${session.breezeSessionId}); asking for approval`, err);
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, { service: 'aiAgentSdk', orgId: session.orgId });
    release();
    return NOTE_WRITE_ASKS;
  }
}

/**
 * The chat pre-tool gate. For a Wisp session (`session.wispGrant` set — always
 * resolved by streamingSessionManager.getOrCreate from the ai_sessions row),
 * every allowed exit carries `toolAuth`: the session's current tool auth cut
 * to the ceiling for THIS call (its org and permissions). It is computed at
 * the exit, so a tier-2 live refresh that replaced `session.toolAuth` is
 * re-narrowed, and it is returned per call rather than written to the shared
 * session because the SDK runs calls concurrently. An allowed exit of a Wisp
 * session that never passed the gate is a wiring bug and is denied.
 */
export function createSessionPreToolUse(session: ActiveSession): PreToolUseCallback {
  const gated = createGatedSessionPreToolUse(session);
  const decide = async (
    ledger: PreHookLedgerState,
    toolName: string,
    input: Record<string, unknown>,
    mcpToolName: string | undefined,
    toolUseId: string | undefined,
  ): ReturnType<PreToolUseCallback> => {
    const wispCall: { current: WispCallState | null } = { current: null };
    const result = await gated(wispCall, ledger, toolName, input, mcpToolName, toolUseId);
    if (!result.allowed || !session.wispGrant) return result;
    if (!wispCall.current) {
      captureException(new Error(`Wisp session ${session.breezeSessionId} reached an allowed exit for '${toolName}' without the ceiling gate`));
      return { allowed: false, error: WISP_GATE_UNAVAILABLE_MESSAGE };
    }
    const { ceiling, permissionKeys, writeDefaultOrgId, narrow } = wispCall.current;
    const toolAuth = narrow(session.toolAuth, ceiling, session.breezeSessionId, permissionKeys, writeDefaultOrgId);
    const autoLinkTags = {
      op: 'wisp.auto_link', toolName, threadId: session.wispGrant.threadId,
      grantId: ceiling.grantId, sessionId: session.breezeSessionId,
    };
    // Load while the gate is still awaited. The detached success hook must
    // enter autoLinkFocalAct (and reserve its slots) synchronously, before the
    // tool result can reach the SDK and settlement can reset the turn count.
    let autoLinkFocalAct: typeof import('./wisp/autoLink').autoLinkFocalAct;
    try {
      ({ autoLinkFocalAct } = await import('./wisp/autoLink'));
    } catch (err) {
      console.error(`[AI-SDK] Auto-link module unavailable for ${toolName}:`, err);
      captureException(err, undefined, autoLinkTags);
      return { ...result, toolAuth };
    }
    return {
      ...result,
      toolAuth,
      onSuccess: async (callInput) => {
        try {
          await autoLinkFocalAct({ session, toolName, input: callInput, auth: toolAuth, ceiling });
        } catch (err) {
          console.error(`[AI-SDK] Auto-link failed for ${toolName}:`, err);
          captureException(err, undefined, autoLinkTags);
        }
      },
    };
  };
  // #10411: every refusal leaves exactly one ai_tool_executions row. A gate
  // that already wrote this call's row (an approval or audit record) owns it;
  // otherwise the refusal is recorded here, and an approval HANDOFF is not a
  // refusal at all (the release worker owns that row).
  return async (toolName, input, mcpToolName, toolUseId) => {
    const ledger: PreHookLedgerState = { rowWritten: false };
    let result: Awaited<ReturnType<PreToolUseCallback>>;
    try {
      result = await decide(ledger, toolName, input, mcpToolName, toolUseId);
    } catch (err) {
      if (!ledger.rowWritten) {
        await recordPreHookRefusal(session, toolName, input, { error: PRE_HOOK_THREW_REFUSAL }, toolUseId);
      }
      throw err;
    }
    if (!result.allowed && !result.handoff && !ledger.rowWritten) {
      await recordPreHookRefusal(session, toolName, input, result, toolUseId);
    }
    return result;
  };
}

/**
 * #10411: a `pending` approval row whose call was refused before any intent
 * or approval could decide it is closed `refused` with the refusal text, so
 * it does not sit in `pending` with no reason. Guarded on `pending` (a racing
 * writer that already terminal-marked it wins). Best-effort.
 */
async function closePendingLedgerRowAsRefused(session: ActiveSession, executionId: string, reason: string): Promise<void> {
  try {
    await withDbAccessContext(
      { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
      () =>
        db
          .update(aiToolExecutions)
          .set({ status: 'refused', errorMessage: refusalLedgerText({ error: reason }), completedAt: new Date() })
          .where(and(eq(aiToolExecutions.id, executionId), eq(aiToolExecutions.status, 'pending'))),
    );
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    console.error('[AI-SDK] Failed to close a refused pending approval record:', executionId, err instanceof Error ? err.message : err);
  }
}

/** #11678 §1: why an intent-backed call that never ran was closed, by its intent's final status. */
const INTENT_NOT_RUN_LEDGER_TEXT = {
  rejected: 'Approval denied; the action was not executed.',
  cancelled: 'Approval request cancelled; the action was not executed.',
  expired: 'Approval request expired before a decision; the action was not executed.',
} as const;

/**
 * #11678 §1: a Tier 3 call whose intent was denied, cancelled or expired while
 * the chat waited never runs, so postToolUse never closes its `pending`
 * ledger row. Close it `rejected` here (the status the Tier 2 path uses for
 * the same outcome). Guarded on `pending`, so a writer that already
 * terminal-marked the row wins. Best-effort: the verdict never depends on it.
 */
async function closePendingLedgerRowAsNotRun(
  session: ActiveSession,
  executionId: string,
  outcome: keyof typeof INTENT_NOT_RUN_LEDGER_TEXT,
): Promise<void> {
  try {
    const closed = await withDbAccessContext(
      { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
      () =>
        db
          .update(aiToolExecutions)
          .set({ status: 'rejected', errorMessage: INTENT_NOT_RUN_LEDGER_TEXT[outcome], completedAt: new Date() })
          .where(and(eq(aiToolExecutions.id, executionId), eq(aiToolExecutions.status, 'pending'))),
    );
    if (affectedRowCount(closed) > 0) noteToolCall('rejected');
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    console.error('[AI-SDK] Failed to close a denied pending approval record:', executionId, err instanceof Error ? err.message : err);
  }
}

/** Per call: set once a gate below has inserted this call's ai_tool_executions row (#10411). */
interface PreHookLedgerState {
  rowWritten: boolean;
}

/** #10400: a tool call after the stream stopped the turn at its work-turn limit. */
export const WORK_TURN_LIMIT_REFUSAL = 'This turn reached the conversation turn limit.';

function createGatedSessionPreToolUse(session: ActiveSession) {
  return async (
    wispCall: { current: WispCallState | null },
    ledger: PreHookLedgerState,
    toolName: string,
    input: Record<string, unknown>,
    mcpToolName?: string,
    toolUseId?: string,
  ): ReturnType<PreToolUseCallback> => {
    // #11989: the approval path this call took, read back by its own
    // postToolUse audit event (approvalAuditDetails).
    const recordApproval = (method: ApprovalMethod): void =>
      recordApprovalMethod(session, { toolUseId, input }, toolName, method);
    // #11994: the ledger row this call left `executing`, closed by id in its
    // own postToolUse. Recorded only on an allowed exit: a refused call's row
    // was already closed here, and its echo must not touch any row.
    const recordExecutingRow = (executionId: string): void =>
      executingLedgerRows.set(session, { toolUseId, input }, { toolName, executionId });
    // The PAM, auto-execute and plan-step branches record their row at their
    // own `return`. The tier-3 intent and tier-2 per-step approval branches
    // set these and fall through to the terminal allowed `return`, which
    // records the row (and the released intent) for postToolUse.
    let executingRowId: string | undefined;
    let releasedIntent: { intentId: string; orgId: string; targetOrgId: string | null } | undefined;
    // Set only by the tier-3 branch below when it creates a durable intent;
    // carried on the terminal `return` so postToolUse can seal against the
    // right intent (the sealed carrier names it as well as releasedIntents).
    let createdIntentId: string | undefined;
    // #10416: how long this call waited on its approval card (tier-2 or a
    // tier-3 intent). Set whenever such a wait completes; returned only on a
    // Wisp session's allowed exit (denials and timeouts discard it).
    let approvalWaitMs: number | undefined;

    // #10400: the stream stopped this turn at its work-turn limit; a call it
    // emitted on the way out gets no gate, intent or approval card.
    if (session.workTurnLimitStopped) return { allowed: false, error: WORK_TURN_LIMIT_REFUSAL };

    // The org a Tier-3 action intent for this call lives in. The session org,
    // except for a run_script whose reviewed proposal resolves to another org
    // in reach (#10384): the intent must share the proposal's org, because
    // consumeProposalForIntent, loadProposalForRelease and the release ceiling
    // all key on `action_intents.org_id`. Every intent-scoped write below
    // (terminal CAS + outbox, pinned card read) uses this, never session.orgId.
    let intentOrgId = session.orgId;

    // Material the inline RELEASE below resolved and verified against the
    // intent's pinned effect digest (#3409 PR4c-1). It rides the same terminal
    // `return` as `createdIntentId` — that return value is the ONLY channel
    // between this callback and aiAgentSdkTools.ts's makeHandler, which is
    // where the tool actually runs. Without it the handler re-reads the script
    // row and re-resolves the tenant variables the digest just verified,
    // reopening the check/use window the digest exists to close.
    let verifiedToolContext: ToolExecutionContext | undefined;

    // Tenant (BYO MCP) tool for this session, if `toolName` names one — Task
    // A10. Resolved once here and threaded through the guardrail/RBAC/rate-
    // limit branches below instead of re-checked at each one. Optional
    // chained even though the field is non-optional on `ActiveSession`:
    // every REAL session (streamingSessionManager.ts) always sets it, but
    // pre-existing test fixtures across this file's sibling suites build a
    // hand-rolled `as any` session and predate this field.
    //
    // W5 PR C (#5220): a FLOW tool (`flow__<slug>`) is checked FIRST — a
    // tenant map entry of that name is never consulted
    // (`splitQualifiedToolName('flow__x')` parses as slug `flow`). The flow is
    // re-resolved LIVE here (gated at its current invocation tier, Decision 8)
    // and its input validated against its declarations; the resolved
    // descriptor rides `verifiedToolContext.flowToolGate` to the SDK handler.
    let flowTool: FlowToolDescriptor | undefined;
    let flowCall: FlowToolCallInput | undefined;
    if (isFlowToolName(toolName)) {
      const { gateFlowToolCall } = await import('./flows/flowToolGate');
      const gate = await gateFlowToolCall(session, toolName, input);
      if (!gate.ok) return { allowed: false, error: gate.error };
      flowTool = gate.descriptor;
      flowCall = gate.call;
      verifiedToolContext = { flowToolGate: { descriptor: gate.descriptor, call: gate.call } };
      (session.flowToolGatedTiers ??= new Map()).set(toolName, gate.descriptor.tier);
    }
    const tenant = flowTool || isFlowToolName(toolName) ? undefined : session.tenantTools?.get(toolName);

    // Reject unknown tools (defense-in-depth — SDK whitelist should already filter)
    if (!TOOL_TIERS[toolName] && !tenant && !flowTool) {
      return { allowed: false, error: `Unknown tool: ${toolName}` };
    }

    // Topology M4 Task 3 (#6000): the host execution gate for an investigation
    // turn. The SDK already exposes only topology tools; this re-checks the
    // allowlist, consumes the six-read budget (refused attempts included) and
    // re-asserts the live investigation scope BEFORE guardrails run.
    if (session.topologyTurnSealed) return { allowed: false, error: 'This topology investigation has ended.' };
    if (session.topologyInvestigation) {
      const verdict = await session.topologyInvestigation.beforeToolCall(stripMcpPrefix(mcpToolName ?? toolName));
      if (!verdict.allowed) return { allowed: false, error: verdict.error };
    }

    // Allowlist check runs on the EXPOSED name, not the handler name. The two
    // coincide for every tool the `breeze` MCP server registers; script
    // builder's `execute_script_on_device` dispatches to the `run_script`
    // handler, and comparing THAT against an allowlist of
    // `mcp__script_builder__*` names denied every call before tier/approval
    // logic ran (#4883). Once this gate resolves, nothing further in this
    // function reads `exposedToolName` — the capability being gated is the
    // handler's, so tier, RBAC, rate limits, approval and audit all stay on
    // `toolName`.
    const exposedToolName = mcpToolName ?? toolName;
    if (session.allowedTools && !isAllowedForSession(exposedToolName, session.allowedTools)) {
      // The SDK is handed the SAME list as `allowedTools` on `query()`, so it
      // should never offer the model a tool this branch then refuses. Reaching
      // here means the two views disagree — a wiring bug, not a user-permission
      // outcome — and #4883 proves that failure is invisible without a signal:
      // it read as an ordinary tool refusal in chat for weeks while every
      // Script Builder test run was dead.
      const wiringError = new Error(
        `Session allowlist denied '${exposedToolName}' (handler '${toolName}') — `
        + 'the SDK exposed a tool the app-layer guard refuses',
      );
      console.error(`[AI-SDK] ${wiringError.message} (session ${session.breezeSessionId})`);
      // Detail rides in the message, not in tags: the Sentry scrubber's tag
      // allowlist silently voids tag keys it does not know.
      captureException(wiringError, undefined, { service: 'aiAgentSdk', orgId: session.orgId });
      return {
        allowed: false,
        error: `Tool '${stripMcpPrefix(exposedToolName)}' is not allowed for this session`,
      };
    }

    // Wisp W04 Task 4 (w00 A14): a session under a delegation grant passes the
    // live ceiling on EVERY call — Tier 1 included — before guardrails, so a
    // refusal never reaches approval, RBAC or the tier-2 live-authority branch.
    if (session.wispGrant) {
      const gate = await runWispCeilingGate(session, toolName, input, tenant);
      if (!gate.ok) return gate.denial;
      wispCall.current = gate.state;
    }

    // #9854: validate the input against the tool's full schema BEFORE any
    // guardrail, approval card, action intent or PAM elevation exists. The SDK
    // tool shapes carry no refinements (e.g. the AI path deny-list on
    // execute_command file_read/file_list), so a call the platform will always
    // refuse used to reach a human for approval and fail only afterwards, in
    // executeTool. Mirrors createMcpActionIntent (mcpIntentCreation.ts).
    // executeTool keeps its own check as the backstop.
    const inputRefusal = preApprovalInputRefusal(session, toolName, input, tenant !== undefined || flowTool !== undefined);
    if (inputRefusal) return { allowed: false, error: inputRefusal };

    // Guardrails (tier check + action-based escalation). A proposal-backed
    // run_script needs the proposal's reviewed risk tier to pick supervised vs
    // four_eyes; every other tool call passes `undefined` and is unchanged. A
    // tenant (BYO MCP) tool has no proposal/action-escalation shape of its
    // own — it maps straight to guardrailCheckForTenantTool's tier.
    //
    // #10384: a run_script proposal is resolved within THIS call's reach (the
    // session's tool auth, cut to the Wisp ceiling under a grant), not pinned
    // to the session org: propose_script files a proposal under its target
    // device's org, which a partner-scope session can reach without being
    // bound to it. Everything keyed on the proposal below (the card summary,
    // the action intent, the intent's terminal writes) uses its org.
    const proposalReach = !flowTool && !tenant && toolName === 'run_script' ? callReach(session, wispCall.current) : null;
    const runScriptProposal = proposalReach
      ? await loadProposalGuardrailContextInReach(input, (orgId) => proposalReach.canAccessOrg(orgId))
      : null;
    if (runScriptProposal?.proposalOrgId) intentOrgId = runScriptProposal.proposalOrgId;
    // The org the call was found to act on, as opposed to the session org an intent defaults to.
    let targetOrgId: string | null = runScriptProposal?.proposalOrgId ?? null;
    // #11181 (generalising W16 PR A and PR B, #6786): a call that changes another org in
    // reach files its intent in THAT org, as a proposal does above. The approvers, the
    // stored reason and a durable release's rebuilt authority are all keyed on
    // `action_intents.org_id`, so a session-org intent would have an approver of org A
    // approving a change to org B, and a worker release would refuse. Which calls name
    // their org, and how, is `actionIntents/intentTargetOrg.ts`: an org ARGUMENT or a ROW
    // named by id (#11222) outside reach refuses below (Tier 3 only, so a read still reaches
    // its handler), and so does a named row that is missing or could not be read; a design
    // tool's row outside reach stays in the session org with nothing about it on the card,
    // so a foreign id reveals nothing; a partner-wide effect stays in the session org. A
    // design tool's failed row lookup is non-fatal: the intent stays in the session org and
    // the card says it is short. A Fleet Design of another org then has no pin for that org,
    // so no intent is filed; a schedule's handler answers not found or refuses at release.
    let designCardDetail: string | undefined;
    let intentOrgRefusal: string | undefined;
    // Whether the devices the call names bind its org, and the org it already names, if any (asked at Tier 3 only, below).
    let devicesPickOrg = false;
    let boundOrgId: string | null = runScriptProposal?.proposalOrgId ?? null;
    if (!flowTool && !tenant) {
      // Only a design tool's row read can throw: an argument target is read from the input
      // alone, and a row-identified write's failed read comes back refused, so the fail-open
      // below never covers either, and neither does a reach failure.
      const reach = callReach(session, wispCall.current);
      let target: IntentTarget | null = null;
      try {
        target = await resolveIntentTarget(toolName, input);
      } catch (err) {
        captureException(err instanceof Error ? err : new Error(String(err)));
        console.error('[AI-SDK] Failed to resolve a design tool\'s target org:', err);
        designCardDetail = 'The details of this change could not be loaded, so this card may not show everything it affects.';
      }
      if (target) {
        const decision = decideIntentOrg(target, reach);
        if (decision.kind === 'target') targetOrgId = intentOrgId = decision.orgId;
        if (decision.kind === 'refuse') intentOrgRefusal = decision.error;
        else designCardDetail = decision.cardDetail;
      }
      // A Helper session's call is forced onto its own device and files no intent, so the raw id decides nothing.
      devicesPickOrg = !session.auth.helperDeviceId && !intentOrgRefusal && !designCardDetail && devicesBindOrg(toolName, input, target);
      if (target && !target.fromRow) boundOrgId ??= target.orgId;
    }
    const unattendedReads = unattendedReadsApply(session, wispCall.current, Boolean(flowTool || tenant));
    const unattendedEventLogs = unattendedReads && wispCall.current?.ceiling.unattendedEventLogs === true;
    let guardrailCheck = flowTool
      ? (await import('./flows/flowToolGate')).guardrailCheckForFlowTool(flowTool)
      : tenant
      ? guardrailCheckForTenantTool(tenant)
      : checkGuardrails(
        toolName,
        input,
        chatGuardrailContext(
          session,
          runScriptProposal ? runScriptProposal.context : await loadProposalGuardrailContext(input, session.orgId),
          { unattendedReads, unattendedEventLogs },
        ),
      );
    // #10973: the classified call, for the card skip below. Tier 2 only, so a
    // Tier-3 resolution (and anything the consents do not name) never takes that
    // path, and a read that is card-free by its own rule keeps that rule's.
    const unattendedRead = unattendedReads && guardrailCheck.tier === 2 && guardrailCheck.readOnly !== true
      ? guardrailCheck.wispUnattendedRead ?? classifyWispUnattendedRead(toolName, input, { eventLogs: unattendedEventLogs })
      : null;

    if (!guardrailCheck.allowed) {
      return { allowed: false, error: guardrailCheck.reason ?? 'Blocked by guardrails' };
    }

    // W5 PR C (#5220, Decision 8): `run_flow` keeps static Tier 3 (contracts
    // and listings read the upper bound), but the chat gate lowers it to the
    // target flow's live invocation tier through the same resolver the flow
    // tools use. Never raised above the static verdict; ANY failure keeps it.
    // The lowered tier is PINNED to the publication it was computed for
    // (`runFlowGate` on the call context): the handler starts the run on that
    // publication only, so a re-enable during a Tier-2 confirmation wait can
    // never run a higher-tier publication at the lowered tier.
    if (toolName === 'run_flow' && guardrailCheck.tier === 3) {
      let gate: Awaited<ReturnType<typeof import('./flows/flowTools').resolveRunFlowGate>> = { tier: 3 };
      try {
        const { resolveRunFlowGate } = await import('./flows/flowTools');
        gate = await resolveRunFlowGate(session.toolAuth ?? session.auth, input, session.orgId);
      } catch (err) {
        console.error('[AI-SDK] run_flow tier resolution failed; keeping tier 3', err);
        gate = { tier: 3 };
      }
      if (gate.tier !== 3) {
        const { approvalScope: _scope, ...rest } = guardrailCheck;
        guardrailCheck = { ...rest, tier: gate.tier, requiresApproval: gate.tier >= 2, readOnly: gate.tier === 1 };
        verifiedToolContext = { ...verifiedToolContext, runFlowGate: { flowId: gate.flowId, publicationSeq: gate.publicationSeq } };
      }
    }

    // #11181: an approval-class call naming an org it cannot reach is refused, never filed
    // in the session org instead (see the target resolution above).
    if (intentOrgRefusal && guardrailCheck.tier === 3) {
      return { allowed: false, error: intentOrgRefusal };
    }
    // The same for a call that names its target as a DEVICE (`actionIntents/intentDeviceTarget.ts`):
    // the intent is filed in the device's org, whose people decide it, and never in the session org
    // instead. Tier 3 only: nothing below it files an intent, and this costs a read.
    if (devicesPickOrg && guardrailCheck.tier === 3) {
      const decision = decideIntentDeviceOrg(await resolveIntentDeviceTarget(toolName, input), {
        reach: callReach(session, wispCall.current),
        approvalScope: guardrailCheck.approvalScope,
        boundOrgId,
      });
      if (decision.kind === 'refuse') return { allowed: false, error: decision.error };
      if (decision.kind === 'target') targetOrgId = intentOrgId = decision.orgId;
    }

    // #7906: a read-only event_logs_query was classified on a strictly-parsed
    // payload; carry those exact values to dispatch on every allowed exit.
    if (guardrailCheck.pinnedEventLogsQuery) {
      verifiedToolContext = { pinnedEventLogsQuery: guardrailCheck.pinnedEventLogsQuery };
    }
    // #12453: the same for a System / Setup browse_device_event_log read.
    if (guardrailCheck.pinnedDeviceEventLogRead) {
      verifiedToolContext = { pinnedDeviceEventLogRead: guardrailCheck.pinnedDeviceEventLogRead };
    }

    // RBAC permission check
    try {
      const permError = flowTool
        // W5 PR C: Tier 1 ⇒ automations.read, Tier ≥ 2 ⇒ automations.write;
        // rule 7 per step is startToolRun's (and the approver's, at release).
        ? await checkPermissionRequirements(session.auth, [
          (await import('./flows/flowToolGate')).flowToolPermissionRequirement(flowTool.tier),
        ])
        : tenant
        ? await checkPermissionRequirements(session.auth, [tenantToolPermissionRequirement(tenant.tier)])
        : await checkToolPermission(toolName, input, session.auth);
      if (permError) {
        return { allowed: false, error: permError };
      }
    } catch (err) {
      console.error('[AI-SDK] Permission check failed for tool:', toolName, err);
      return { allowed: false, error: 'Unable to verify permissions. Please try again.' };
    }

    // Per-tool rate limit
    try {
      const rateLimitErr = tenant
        ? await checkTenantToolRateLimit(tenant, session.auth.user.id)
        // #6476: the session's org picks the toolRateLimitMultiplier; the
        // counter itself stays per user per tool across orgs. W5 PR C: every
        // flow tool shares run_flow's counter (a dynamic name has no limit of
        // its own, and starting a flow is the same capability either way).
        : await checkToolRateLimit(flowTool ? 'run_flow' : toolName, session.auth.user.id, {
          orgId: session.orgId,
          partnerId: session.auth.partnerId ?? null,
        });
      if (rateLimitErr) {
        return { allowed: false, error: rateLimitErr };
      }
    } catch (err) {
      console.error('[AI-SDK] Tool rate limit check failed for:', toolName, err);
      return { allowed: false, error: 'Unable to verify rate limits. Please try again.' };
    }

    // #11432: the tool's own deterministic refusal (`validateBeforeFiling`),
    // judged under the auth its handler will run with (this call's reach),
    // after RBAC and the rate limit (their refusals win) and before any
    // approval card or intent. A create with no orgId on a partner-wide
    // session used to be filed, approved with step-up, and only then refused
    // as ambiguous. The handler keeps the same check.
    if (!flowTool && !tenant) {
      const filingRefusal = preFilingToolRefusal(toolName, input, () => callReach(session, wispCall.current));
      if (filingRefusal) return { allowed: false, error: filingRefusal };
      // #11287: the same, for a refusal that needs a read. Tier 2+ only: a
      // Tier 1 call raises no card, so its handler answers just as soon.
      if (guardrailCheck.tier >= 2) {
        const readRefusal = await preFilingReadRefusal(session, toolName, input, () => callReach(session, wispCall.current));
        if (readRefusal) return { allowed: false, error: readRefusal };
      }
    }

    // #10144: a launch_specialist call the coordinator would refuse
    // deterministically never reaches an approval card; an admitted one gets
    // the org's name on its card. After RBAC and the rate limit (so its reads
    // are permissioned and metered), before any approval below.
    let specialistOrgName: string | null = null;
    if (toolName === 'launch_specialist' && !tenant) {
      const gate = await specialistPreApprovalGate(session, input, wispCall.current);
      if (!gate.ok) return gate.denial;
      specialistOrgName = gate.orgName;
    }

    // #10428 W06 (spec §5.3): a Wisp device-changing call meets the user's
    // remembered standing instructions before any card. A confirmed,
    // enforceable deny on an exact verb refuses it here; any other match
    // forces a card (even under auto-approve) carrying a conflict banner.
    // Narrowing only. Re-checked after a Tier-2 card's wait below.
    let standingConflict: { text: string } | null = null;
    if (guardrailCheck.tier >= 2 && wispCall.current && !flowTool && !tenant) {
      const standing = await standingInstructionCheck(session, wispCall.current, toolName, input);
      if (standing.action === 'refuse') return { allowed: false, error: standing.error };
      if (standing.action === 'warn') standingConflict = { text: standing.text };
    }

    // Tier 2+: Requires user approval (mutating and destructive tools)
    // NOTE: This callback runs inside the background processor which operates
    // outside the request's AsyncLocalStorage DB context (via runOutsideDbContext).
    // All DB operations on RLS-protected tables (those with org_id) must be
    // wrapped in withDbAccessContext({scope:'organization', orgId: session.orgId, ...})
    // to set the correct PostgreSQL GUCs under RLS.
    if (guardrailCheck.tier >= 2) {
      const refreshTier2Authority = async (error: string) => {
        try {
          // W5 PR C: a flow tool has no RBAC mapping of its own; starting a
          // Tier ≥ 2 flow is run_flow's capability (automations.write).
          const live = await resolveLiveSessionToolAuthority(session, flowTool ? 'run_flow' : toolName, flowTool ? {} : input);
          if (!live.ok) {
            if (session.auditSnapshot) {
              writeAuditEvent(requestLikeFromSnapshot(session.auditSnapshot), {
                ...aiSessionRecordOwner(session.toolAuth ?? session.auth),
                action: 'ai.security.tool_authority_changed',
                resourceType: 'ai_session',
                resourceId: session.breezeSessionId,
                actorId: session.auth.user.id,
                actorEmail: session.auth.user.email,
                initiatedBy: 'ai',
                result: 'failure',
                errorMessage: live.reason,
                details: { toolName },
              });
            }
            return { allowed: false as const, error };
          }
          session.auth = live.auth;
          session.toolAuth = live.toolAuth;
          if (session.wispGrant) {
            // An approval wait can outlive the grant: re-read the ceiling
            // against the refreshed auth. The allowed exit narrows the new
            // `toolAuth` from this state (createSessionPreToolUse).
            const recheck = await runWispCeilingGate(session, toolName, input, tenant);
            if (!recheck.ok) return recheck.denial;
            wispCall.current = recheck.state;
          }
          return null;
        } catch (err) {
          console.error('[AI-SDK] Live Tier-2 authority revalidation failed:', toolName, err);
          if (session.auditSnapshot) {
            writeAuditEvent(requestLikeFromSnapshot(session.auditSnapshot), {
              ...aiSessionRecordOwner(session.toolAuth ?? session.auth),
              action: 'ai.security.tool_authority_changed',
              resourceType: 'ai_session',
              resourceId: session.breezeSessionId,
              actorId: session.auth.user.id,
              actorEmail: session.auth.user.email,
              initiatedBy: 'ai',
              result: 'failure',
              errorMessage: 'Live authority revalidation failed',
              details: { toolName },
            });
          }
          return { allowed: false as const, error };
        }
      };
      // Helper sessions: PAM governs (Phase 1, security finding A). This
      // branch precedes the auto_approve/plan shortcuts on purpose — a
      // helper token must never self-relax the approval gate. The
      // approval_requests/mobile bridge is skipped: the synthetic helper
      // "user" id is a device id (no users-FK row, no mobile owner).
      // Approval happens via POST /pam/elevation-requests/:id/respond
      // (separate identity), which mirrors onto this execution row.
      if (session.auth.helperDeviceId) {
        const helperDeviceId = session.auth.helperDeviceId;
        let helperExec: { id: string } | undefined;
        try {
          const [row] = await withDbAccessContext(
            { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
            () =>
              db
                .insert(aiToolExecutions)
                .values({
                  sessionId: session.breezeSessionId,
                  toolName,
                  toolInput: redactSensitiveToolInput(input),
                  status: 'pending',
                  ...executionDiscoveryStamp(session, toolName, toolUseId),
                })
                .returning()
          );
          helperExec = row;
          if (row) ledger.rowWritten = true;
        } catch (err) {
          console.error('[AI-SDK] Failed to create helper approval record:', toolName, err);
          return { allowed: false, error: 'Failed to create approval record' };
        }
        if (!helperExec) {
          return { allowed: false, error: 'Failed to create approval record' };
        }

        // #9427: tracked until the decision below ends, however it ends.
        const helperCardKey = approvalCardKey(helperExec.id);
        publishPendingCard(session, helperCardKey, {
          type: 'approval_required',
          executionId: helperExec.id,
          approvalWindowMs: session.approvalWaitBudgetMs,
          toolName,
          input,
          description: guardrailCheck.description ?? `Execute ${toolName}`,
          requiresAdminApproval: true,
          // #10416: PAM policy or an administrator decides, never the requester.
          waitingOn: 'other_approvers',
        });

        let approved: boolean;
        // #9431: how the card's wait ended, for every other listener.
        let helperOutcome: AiApprovalOutcome = 'ended';
        const helperWaitDetail: ApprovalWaitDetail = {};
        try {
          const decision = await decideHelperToolAction({
            orgId: session.orgId,
            deviceId: helperDeviceId,
            executionId: helperExec.id,
            toolName: stripMcpPrefix(toolName),
            toolInput: input as Record<string, unknown>,
            riskTier: guardrailCheck.tier,
            subjectUsername: session.auth.user.name ?? 'helper',
          });

          if (decision === 'denied') {
            helperOutcome = 'not_approved';
            return { allowed: false, error: 'This action was denied by organization policy' };
          }

          // Block until PAM decides (an auto-approved elevation has already
          // flipped the row, so this returns on the first poll). Draws from the
          // same shared per-cycle approval-wait budget as the tier-2/tier-3
          // flows (#3089) so stacked helper approvals can't outlive the turn
          // timeout, and settleApprovalWaits can conclude a blocked helper turn.
          const helperApprovalWait = beginApprovalWait(session);
          try {
            approved = await waitForApproval(
              helperExec.id,
              helperApprovalWait.timeoutMs,
              helperApprovalWait.signal,
              helperWaitDetail,
            );
            helperOutcome = approvalWaitOutcome(approved, helperApprovalWait.signal, helperWaitDetail);
          } finally {
            helperApprovalWait.end();
          }
        } finally {
          resolveApprovalCard(session, helperExec.id, helperOutcome);
        }
        if (!approved) {
          // Mirrors the tier-2/tier-3 close-out below. waitForApproval closes
          // the row itself (#12084); this is the fallback for when that write
          // failed, so a later PAM decision (decideHelperToolAction/
          // pamToolActionGovernance) cannot CAS a still-'pending' row to
          // 'approved' with nothing left listening on it — a stranded
          // approval that silently never executes. Guarded on
          // status='pending' so a closed or decided row is a no-op, and it
          // stores the reason the card showed (#12084).
          try {
            const closed = await withDbAccessContext(
              { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
              () =>
                db
                  .update(aiToolExecutions)
                  .set({ status: 'rejected', errorMessage: fallbackCloseOutMessage(helperWaitDetail) })
                  .where(and(
                    eq(aiToolExecutions.id, helperExec!.id),
                    eq(aiToolExecutions.status, 'pending'),
                  ))
            );
            if (affectedRowCount(closed) > 0) noteToolCall('rejected');
          } catch (err) {
            captureException(err instanceof Error ? err : new Error(String(err)));
            console.error('[AI-SDK] Failed to close out settled helper approval record:', helperExec.id, err);
          }
          return {
            allowed: false,
            error: 'Tool execution was rejected or timed out awaiting administrator approval',
          };
        }

        try {
          await withDbAccessContext(
            { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
            () =>
              db
                .update(aiToolExecutions)
                .set({ status: 'executing' })
                .where(eq(aiToolExecutions.id, helperExec!.id))
          );
        } catch (err) {
          // #11994: reported, not just logged (see the tier-3 site below).
          console.error('[AI-SDK] Failed to update helper approval to executing:', helperExec.id, err);
          captureException(err instanceof Error ? err : new Error(String(err)));
        }
        recordApproval('pam');
        recordExecutingRow(helperExec.id);
        return { allowed: true };
      }

      // Determine effective approval mode (pause overrides to per_step)
      const effectiveMode: AiApprovalMode = session.isPaused ? 'per_step' : session.approvalMode;

      // Auto-approve mode only skips approval for Tier 2 tools. Tier 3+
      // tools still require an explicit per-step approval.
      // Read-only Tier-2 calls (#3130 — the TIER2_READONLY_* allowlists in
      // aiGuardrails.ts) additionally skip the prompt outside of plan
      // execution: a verified read has nothing to confirm, and per-step
      // prompting per list call is the approval-fatigue scenario #3088
      // measured. Two carve-outs keep existing semantics intact:
      //   - Never on a paused session — pause is the user's hard brake, and
      //     the explicit !isPaused guard is what keeps it one
      //     (effectiveMode === 'auto_approve' already implies !isPaused).
      //   - Never while a plan is actively executing — taking this early
      //     return would skip matchPlanStep, so a read that IS the current
      //     plan step would leave currentPlanStepIndex un-advanced: the next
      //     real step then reads as a deviation, postToolUse mis-attributes
      //     its plan_step_complete SSE to the stale index, and a plan ending
      //     in a read never reaches plan_complete. Plan-matched reads
      //     auto-execute through the plan branch below anyway (tier < 3);
      //     an UNmatched read during a plan is a deviation and deliberately
      //     still prompts, same as before this change.
      const planInFlight = Boolean(session.activePlanId)
        && (effectiveMode === 'action_plan' || effectiveMode === 'hybrid_plan');
      const readOnlyAutoExec = guardrailCheck.readOnly === true && !session.isPaused && !planInFlight;
      // #10392: Wisp's own bookkeeping writes (wisp/selfStateTools.ts —
      // memory, concerns, thread links, check-ins; never a device) skip the
      // card the same way, with the same two carve-outs, but only for a call
      // that passed the live Wisp ceiling gate this turn (`wispCall.current`)
      // and only within the tool's scope (the grantor's own memory, a concern
      // this grant raised, a pure add, or a check-in on its own thread).
      // Tier 2 only, so a Tier-3 resolution never takes this path. Evaluated
      // after the cheaper checks so the own-concern lookup runs only when
      // nothing else already decided the call.
      const wispSelfStateAutoExec = guardrailCheck.tier === 2
        && effectiveMode !== 'auto_approve'
        && !readOnlyAutoExec
        && !unattendedRead
        && wispCall.current !== null
        && !tenant
        && !flowTool
        && !session.isPaused
        && !planInFlight
        && await wispSelfStateSkipsCard(session, toolName, input, wispCall.current);
      // Append-only notes (aiNoteWrites.ts) skip the card in any interactive
      // chat (a helper session returned above, through PAM), with the
      // read-only path's two carve-outs, and only inside the conversation,
      // device (active and per-day) and content bounds (`noteWriteSkipsCard`);
      // past them the note shows the card. A tenant or flow tool that happens
      // to share the name is someone else's tool and keeps its card. Evaluated
      // only when no other path already skips the card, so the counts run
      // only for a call this path decides.
      //
      // The same bounds apply when the grant's unattended-reads switch
      // (#10973) classified the note: in a chat the switch does not lift
      // them, so a note past a bound shows the card either way.
      const chatNote = guardrailCheck.tier === 2
        && TIER2_NOTE_WRITE_TOOLS.has(toolName)
        && !tenant
        && !flowTool;
      const noteDecision = chatNote
        && effectiveMode !== 'auto_approve'
        && !readOnlyAutoExec
        && !wispSelfStateAutoExec
        && !session.isPaused
        && !planInFlight
        && !standingConflict
        ? await noteWriteSkipsCard(session, input)
        : NOTE_WRITE_ASKS;
      const noteWriteAutoExec = noteDecision.skip;
      const unattendedReadSkip = chatNote && !noteWriteAutoExec && effectiveMode !== 'auto_approve' ? null : unattendedRead;
      // The in-flight reservation is held until this block has written the
      // call's executing row (which the durable count then sees) or refused it.
      try {
        // #10428 W06: a standing-instruction warning always reaches a human.
        if (guardrailCheck.tier === 2 && !standingConflict && (effectiveMode === 'auto_approve' || readOnlyAutoExec || wispSelfStateAutoExec || noteWriteAutoExec || unattendedReadSkip)) {
          const liveDenial = await refreshTier2Authority(
            'Authorization changed before execution; the action was not executed.',
          );
          if (liveDenial) return liveDenial;
          // #10973: the refresh re-read the ceiling. The switch turned off in
          // between refuses the call rather than running it on the old answer.
          if (unattendedReadSkip && !(wispCall.current && ceilingCoversUnattendedRead(wispCall.current.ceiling, unattendedReadSkip))) {
            return { allowed: false, error: 'Authorization changed before execution; the action was not executed.' };
          }
          // #11994: the id is chosen here so postToolUse can close this row by id.
          const autoExecId = randomUUID();
          try {
            await withDbAccessContext(
              { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
              () =>
                db.insert(aiToolExecutions).values({
                  id: autoExecId,
                  sessionId: session.breezeSessionId,
                  toolName,
                  toolInput: redactSensitiveToolInput(input),
                  status: 'executing',
                  ...executionDiscoveryStamp(session, toolName, toolUseId),
                })
            );
            ledger.rowWritten = true;
          } catch (err) {
            console.error('[AI-SDK] Failed to create auto-approve audit record:', toolName, err);
            return { allowed: false, error: 'Failed to create audit record. Please try again.' };
          }
          recordApproval(
            unattendedReadSkip
              ? 'wisp_unattended_read'
              : effectiveMode === 'auto_approve'
                ? 'auto_approve_mode'
                : readOnlyAutoExec ? 'read_only_auto'
                  : wispSelfStateAutoExec ? 'wisp_self_state_auto' : 'note_write_auto',
          );
          recordExecutingRow(autoExecId);
          if (unattendedReadSkip) {
            unattendedReadInputs.add(input);
            verifiedToolContext = { ...verifiedToolContext, pinnedWispUnattendedRead: unattendedReadSkip };
          }
          // The handler caps the expiry and recounts under a per-device lock.
          if (noteWriteAutoExec) {
            verifiedToolContext = { ...verifiedToolContext, noteWriteCardFree: true };
          }
          return { allowed: true, ...(verifiedToolContext ? { context: verifiedToolContext } : {}) };
        }
      } finally {
        if (noteDecision.skip) noteDecision.release();
      }

      // Action plan / hybrid plan mode: check if tool matches an approved plan step.
      // Tier-3 (effective, post-escalation) and secret-bearing tools never take
      // this shortcut — they must fall through to the tier-3 createActionIntent
      // branch below so the action has a durable, second-approver intent row.

      // Set when this call matches an approved plan step but declines the
      // shortcut (effective tier 3, or secret-bearing). The durable tier-3
      // approval branch below uses it to advance the plan index only once
      // the step is authorized, and to abort the plan on any non-executing
      // exit.
      let matchedPlanStepIndex: number | null = null;

      // Terminate a matched plan step that is NOT going to execute. The plan
      // must not continue past a step nobody authorized, and with the index
      // no longer advanced early there is nothing to unwind — this
      // exists purely to stop the plan. abortActivePlan swallows its own DB
      // error and still clears in-memory plan state, so the tool's result
      // must not depend on it succeeding.
      //
      // `appendIfAborted` (optional): text appended to `result.error` ONLY
      // when this call actually aborts a plan — never unconditionally. A
      // tier-3 call can reach every one of these exits with
      // `matchedPlanStepIndex === null` (a deviation from the plan, or a
      // paused session, which forces per_step and never sets it at all)
      // while `session.activePlanId` is still live — the message must not
      // claim the plan stopped when it did not, because `check.error` is
      // serialized straight into the tool result the model reads
      // (aiAgentSdkTools.ts).
      const failMatchedPlanStep = async <T extends { allowed: false; error: string }>(
        result: T,
        appendIfAborted?: string,
      ): Promise<T> => {
        if (matchedPlanStepIndex !== null && session.activePlanId) {
          await abortActivePlan(session);
          if (appendIfAborted) {
            return { ...result, error: `${result.error}${appendIfAborted}` };
          }
        }
        return result;
      };

      /**
       * Hand the action off to the durable release worker AND report what it
       * actually did, if it is already known (#6022).
       *
       * Both handoff exits used to return `approvedExecutingDenial()`
       * unconditionally: "approved and running, the outcome is reported
       * separately". Nothing reported it. When the worker's execution FAILED —
       * the #5934 autoInstall guardrail refusing the call, leaving the intent
       * `failed` / `tool_returned_error` — the chat still said "Approved ·
       * running" and the model told the operator the arming had succeeded.
       *
       * So before answering, spend a SHORT slice of the cycle's shared
       * approval-wait budget reading the intent's terminal outcome back. A
       * guardrail refusal terminalizes in milliseconds, so the common failure
       * becomes a truthful tool error; genuinely long-running work times out
       * and still reports "approved, outcome not yet confirmed" — which is now
       * what the message says, instead of promising a report that never comes.
       *
       * The read-back is an OBSERVER ONLY (`waitForIntentTerminalOutcome`
       * never writes): this branch still returns BEFORE/without owning the
       * `approved -> executing` CAS, so the worker's claim stays available and
       * the COORDINATION INVARIANT is untouched. The wait is registered with
       * `beginApprovalWait` so a new user message or an interrupt settles it
       * (#3089) and it can never outlive the turn.
       */
      const releaseHandoffDenial = async (
        intentId: string,
        executionId: string,
      ): Promise<{ allowed: false; error: string; handoff: ToolHandoffStatus }> => {
        const readBack = beginApprovalWait(session);
        let outcome: HandoffOutcome;
        try {
          outcome = describeIntentOutcome(
            await waitForIntentTerminalOutcome(
              intentId,
              Math.min(readBack.timeoutMs, TERMINAL_READBACK_BUDGET_MS),
              readBack.signal,
            ),
            { toolName, input },
          );
        } catch (err) {
          // An unreadable outcome is NOT evidence the action failed — say
          // "still running" rather than inventing a failure.
          //
          // Captured, not just logged: `waitForIntentTerminalOutcome` already
          // swallows every expected DB-poll failure internally, so anything
          // reaching here is an unexpected bug in the read-back itself. Left
          // on console only, a regression would degrade this whole feature
          // back to "approved, running" forever — silently, which is the bug
          // class #6022 is about.
          console.error(`[AI-SDK] terminal read-back failed for intent ${intentId}:`, err);
          captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
            area: 'ai_intent_terminal_readback',
            intent_id: intentId,
            tool_name: toolName,
          });
          outcome = describeIntentOutcome(null);
        } finally {
          readBack.end();
        }

        // #9530: the human DID approve this call — both callers sit behind the
        // decision gate, which only lets approved/executing/completed/failed
        // through — and only the executor differs. That stays true even if the
        // intent later expired or was cancelled before the worker ran it; the
        // audit row's `toolOutcome` (approved_failed) and error carry that
        // half. Without this the postToolUse audit row read approved:false /
        // approvalMethod:'unknown', contradicting `action_intent.approved`.
        recordApproval(decidedApprovalMethod(guardrailCheck));

        // #9530: close the execution-ledger row. Nothing else will — the worker
        // never touches ai_tool_executions, and postToolUse's update is guarded
        // on `executing`, which this branch never sets — so it stayed `pending`
        // with no output forever. The stored output is the hand-off payload the
        // model reads (already default-deny projected), NEVER the raw intent
        // result, which can carry sealed secrets. Guarded on `pending` so it
        // can never clobber a row another path already closed. Best-effort: a
        // failed write leaves the old `pending` row, and must not change what
        // the turn reports.
        const ledgerStatus = handoffLedgerStatus(outcome.handoff);
        try {
          await withDbAccessContext(
            { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
            () =>
              db
                .update(aiToolExecutions)
                .set({
                  status: ledgerStatus,
                  toolOutput: { ...buildToolHandoffResult(outcome.handoff, outcome.message) },
                  ...(ledgerStatus === 'failed'
                    ? { errorMessage: (outcome.reason ?? outcome.message).slice(0, 1000) }
                    : {}),
                  ...(ledgerStatus === 'approved' ? {} : { completedAt: new Date() }),
                })
                .where(and(
                  eq(aiToolExecutions.id, executionId),
                  eq(aiToolExecutions.status, 'pending'),
                )),
          );
        } catch (err) {
          console.error(`[AI-SDK] Failed to close hand-off execution record ${executionId}:`, err);
          captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
            area: 'ai_handoff_ledger_close',
            intent_id: intentId,
            execution_id: executionId,
            session_id: session.breezeSessionId,
            tool_name: toolName,
          });
        }

        return await failMatchedPlanStep(
          handoffDenialForOutcome(outcome),
          // Only a confirmed failure stops the plan; an action that is still
          // running (or completed) has not derailed it.
          outcome.handoff === APPROVED_FAILED_STATUS ? ' The plan has been stopped.' : undefined,
        );
      };

      if ((effectiveMode === 'action_plan' || effectiveMode === 'hybrid_plan') && session.activePlanId) {
        const match = matchPlanStep(session, toolName, input);
        // #10428 W06: a step that now conflicts with a standing instruction
        // takes the card below (the plan's approval never saw the banner).
        // A step riskier at run time than the risk the plan's approval was
        // evaluated at takes its own approval below as well.
        if (
          match.matches
          && guardrailCheck.tier < 3
          && !isSecretBearingTool(toolName)
          && !standingConflict
          && planStepWithinApprovedRisk(session, guardrailCheck.tier)
        ) {
          const liveDenial = await refreshTier2Authority(
            'Authorization changed after plan approval; the action was not executed.',
          );
          if (liveDenial) {
            await abortActivePlan(session);
            return liveDenial;
          }
          // Emit plan_step_start event
          session.eventBus.publish({
            type: 'plan_step_start',
            planId: session.activePlanId,
            stepIndex: match.stepIndex,
            toolName,
          });
          // #11994: the id is chosen here so postToolUse can close this row by id.
          const planStepExecId = randomUUID();
          try {
            await withDbAccessContext(
              { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
              () =>
                db.insert(aiToolExecutions).values({
                  id: planStepExecId,
                  sessionId: session.breezeSessionId,
                  toolName,
                  toolInput: redactSensitiveToolInput(input),
                  status: 'executing',
                  ...executionDiscoveryStamp(session, toolName, toolUseId),
                })
            );
            ledger.rowWritten = true;
          } catch (err) {
            console.error('[AI-SDK] Failed to create plan-step audit record:', toolName, err);
            return { allowed: false, error: 'Failed to create audit record. Please try again.' };
          }
          session.currentPlanStepIndex = match.stepIndex + 1;
          recordApproval('plan_step');
          recordExecutingRow(planStepExecId);
          return { allowed: true, ...(verifiedToolContext ? { context: verifiedToolContext } : {}) };
        }
        if (match.matches) {
          // Matched an approved plan step but declined the shortcut: this
          // call's EFFECTIVE tier is 3 (statically or via action-escalation),
          // or it's a secret-bearing tool — either way it must go through the
          // durable action-intents approval below (second approver, digest
          // binding, immutable record) — the plan's own approval does not
          // cover tier 3.
          //
          // Deliberately do NOT advance session.currentPlanStepIndex here.
          // Advancing before the approval resolves is the defect this change
          // removes: at least eight exits below return allowed:false after
          // this point (denial, timeout, ledger failure, intent-creation
          // failure, lost release CAS, intent-row-vanished, revalidation
          // failure, thrown errors), and a stale index makes postToolUse
          // emit plan_step_complete for a step that never ran and can mark
          // the plan completed. The advance now happens at the authorize
          // point instead, in the durable tier-3 approval branch below.
          //
          // Also deliberately no plan_step_start / aiToolExecutions row here:
          // the tier-3 branch creates its own approval-record row and
          // approval_required event for this same physical call, and emits
          // plan_step_start once the step is actually authorized.
          matchedPlanStepIndex = match.stepIndex;
        }
        // No match at all — deviation from plan — fall through to per-step approval
      }

      // Per-step approval flow (default behavior). ONLY Tier 3 chat tools
      // route through the durable action-intents layer (spec
      // docs/superpowers/specs/ai-mcp/2026-07-18-action-intents-approval-layer-design.md
      // §6.1) — createActionIntent throws ActionIntentTierError for anything
      // below tier 3 (services/actionIntents/intentService.ts), so Tier 2
      // under per_step keeps the legacy lightweight bridge below (regression
      // fix: a prior revision routed both tiers through createActionIntent,
      // which silently failed every Tier-2 per_step approval — reverted so
      // Tier 2 uses the lightweight bridge and only Tier 3 uses the durable
      // intents path).
      // ai_tool_executions is still created here as the execution-ledger row
      // the SSE approval_required event references and the inline-completion
      // path below (via createSessionPostToolUse) updates to completed/
      // failed — but for Tier 3 the actual approval binding (approver
      // fan-out + push) lives on the action_intents row createActionIntent
      // creates.
      let approvalExec: { id: string } | undefined;
      try {
        const [row] = await withDbAccessContext(
          { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
          () =>
            db
              .insert(aiToolExecutions)
              .values({
                sessionId: session.breezeSessionId,
                toolName,
                toolInput: redactSensitiveToolInput(input),
                status: 'pending',
                ...executionDiscoveryStamp(session, toolName, toolUseId),
              })
              .returning()
        );
        approvalExec = row;
        if (row) ledger.rowWritten = true;
      } catch (err) {
        console.error('[AI-SDK] Failed to create approval record:', toolName, err);
        return await failMatchedPlanStep({ allowed: false, error: 'Failed to create approval record' });
      }

      if (!approvalExec) {
        return await failMatchedPlanStep({ allowed: false, error: 'Failed to create approval record' });
      }

      // Look up device + active user sessions for the approval UI
      let deviceContext: {
        hostname: string;
        displayName?: string;
        status: string;
        lastSeenAt?: string;
        activeSessions?: Array<{ username: string; activityState?: string; idleMinutes?: number; sessionType: string }>;
      } | undefined;
      // #11979: the device this call names — `deviceId`, or the one entry of a
      // `deviceIds` list, but only where the headline names it by its stub (a
      // single-device `run_script`). A tool whose headline counts its devices
      // gets no device context, as before.
      const argDeviceId = argumentDeviceId(input as Record<string, unknown>);
      const deviceId = argDeviceId
        && ((input as Record<string, unknown>).deviceId !== undefined
          || hasDeviceIdStub(guardrailCheck.description ?? '', argDeviceId))
        ? argDeviceId
        : undefined;
      if (deviceId) {
        try {
          // Under the call's own reach: the device may be in another org than the session's.
          const [[dev], sessions] = await withAuthDbAccessContext(
            callReach(session, wispCall.current),
            () =>
              Promise.all([
                db.select({
                  hostname: devices.hostname,
                  displayName: devices.displayName,
                  status: devices.status,
                  lastSeenAt: devices.lastSeenAt,
                })
                .from(devices)
                .where(eq(devices.id, deviceId))
                .limit(1),
                db.select({
                  username: deviceSessions.username,
                  activityState: deviceSessions.activityState,
                  idleMinutes: deviceSessions.idleMinutes,
                  sessionType: deviceSessions.sessionType,
                })
                .from(deviceSessions)
                .where(and(eq(deviceSessions.deviceId, deviceId), eq(deviceSessions.isActive, true))),
              ])
          );
          if (dev) {
            deviceContext = {
              hostname: dev.hostname,
              displayName: dev.displayName ?? undefined,
              status: dev.status,
              lastSeenAt: dev.lastSeenAt?.toISOString(),
              activeSessions: sessions.length > 0
                ? sessions.map((s) => ({
                    username: s.username,
                    activityState: s.activityState ?? undefined,
                    idleMinutes: s.idleMinutes ?? undefined,
                    sessionType: s.sessionType,
                  }))
                : undefined,
            };
          }
        } catch (err) {
          console.error('[AI-SDK] Failed to look up device for approval context:', err);
        }
      }

      // #4888 — a script launch is the one approval where the ARGUMENTS decide
      // a privilege level, so the effective run context is resolved here and
      // stated on the card rather than left inside the collapsed parameter
      // JSON. Non-fatal: any failure degrades to no run-context line, never to
      // a failed approval. Returns null for every non-script tool.
      let scriptRunContext: ScriptApprovalRunContext | null = null;
      try {
        scriptRunContext = await resolveScriptRunContextForApproval(
          toolName,
          input as Record<string, unknown>,
          intentOrgId,
        );
      } catch (err) {
        // Reported, not just logged: `resolveScriptRunContextForApproval`
        // already captures its own (expected) DB failure internally and
        // degrades, so anything reaching HERE is a bug in the resolver rather
        // than an outage — and its only symptom is an approval card that
        // quietly stops naming the run context. That must not be invisible in
        // Sentry, whatever the surrounding file's console-only convention.
        captureException(err instanceof Error ? err : new Error(String(err)));
        console.error('[AI-SDK] Failed to resolve script run context for approval:', err);
      }

      // W03 (#5612): the helper card has no API client of its own, so a
      // proposal-backed run_script carries a trimmed summary on the event.
      // Non-fatal and null for every other tool.
      const scriptProposal = toolName === 'run_script'
        ? await loadProposalApprovalSummary(input as Record<string, unknown>, intentOrgId)
        : null;

      const namedDescription = specialistOrgName
        ? describeSpecialistRequest(input, specialistOrgName)
        : guardrailCheck.description ?? `Execute ${toolName}`;
      const baseDescription = designCardDetail ? `${namedDescription} ${designCardDetail}` : namedDescription;
      // Appended to the DESCRIPTION (not only to the SSE field) so it reaches
      // every surface that renders one: the chat card, the durable intent's
      // stored reason, the /approvals queue, and the mobile push.
      const contextDescription = scriptRunContext
        ? `${baseDescription}. ${describeScriptRunContext(scriptRunContext)}`
        : baseDescription;
      // #10428 W06: the conflict leads the description, for the same reason.
      const description = standingConflict
        ? standingConflictDescription(standingConflict.text, contextDescription)
        : contextDescription;
      // #11674: what the chat card shows. The guardrail headline names a
      // ticket or a device by an id stub; the card names them by ticket number
      // and device name (the intent service does the same for the stored label,
      // approvalDeviceName.ts and approvalTicketNumber.ts, so `description`
      // itself — the intent's reason — is left
      // as is). The ticket's subject and requester ride as `ticketContext` for
      // the card body, never in a headline. Both reads are non-fatal.
      const cardTicketId = argumentTicketId(toolName, input as Record<string, unknown>);
      const ticketContext = cardTicketId
        ? await resolveApprovalTicketContext(cardTicketId, intentOrgId, callReach(session, wispCall.current))
        : null;
      // #14795: an assistant removal pins exact devices; the card names them under the call's own reach (the rest
      // counted). Null for every other call; never fatal (the resolver reports and degrades to no list).
      const deviceList = await resolveCallerRemovalDeviceList(
        toolName, input as Record<string, unknown>, intentOrgId, callReach(session, wispCall.current),
      );
      const namedCardDescription = nameApprovalCardTargets(description, {
        deviceId: deviceId ?? null,
        deviceName: deviceContext?.displayName ?? deviceContext?.hostname ?? null,
        ticketId: cardTicketId,
        ticketNumber: ticketContext?.ticketNumber ?? null,
      });
      // A headline that leaves its detail to the impact text (a device group
      // rule) carries that text on the card too, in full. Card only: the
      // description stays the short headline the stored label is cut from.
      // #14640: the text of stop_removal and keep_removing_off names the organization. Null for every other call.
      const cardOrgName = await resolveInventoryActionOrgName(
        toolName, input as Record<string, unknown>, intentOrgId, callReach(session, wispCall.current),
      );
      // #15430: what a Deny or Keep removing changes for other policies and devices. Null for every other call.
      const cardDenial = await resolveInventoryDenialFacts(
        toolName, input as Record<string, unknown>, intentOrgId, callReach(session, wispCall.current),
      );
      const cardDetail = buildApprovalCardDetail(
        toolName, (input as Record<string, unknown>).action as string | undefined, input as Record<string, unknown>,
        {
          orgName: cardOrgName,
          denial: cardDenial,
          remediation: await resolveRemediationPreview(toolName, input as Record<string, unknown>, callReach(session, wispCall.current)),
        },
      );
      // #14795: a headline with no closing punctuation ("Manage software inventory: remove") ends its sentence first.
      const detailedCardDescription = cardDetail
        ? `${namedCardDescription}${/[.!?:]$/.test(namedCardDescription.trim()) ? '' : '.'} ${cardDetail}`
        : namedCardDescription;
      // An approval that goes to another org than the one this chat is open on says so.
      const otherOrgName = intentOrgId !== session.orgId
        ? await resolveApprovalOrgName(intentOrgId, callReach(session, wispCall.current))
        : null;
      const cardDescription = otherOrgName
        ? `${detailedCardDescription}${/[.!?:]$/.test(detailedCardDescription.trim()) ? '' : '.'} Organization: ${otherOrgName}.`
        : detailedCardDescription;

      // #11990 W01: why this card asks, for both cards below. It explains a card
      // already decided on, so a failure here costs the line and nothing else.
      // `cardInput` is the input the card shows (server-pinned for some calls).
      const cardAskReason = (cardInput: Record<string, unknown>): { askReason?: AiApprovalAskReason } => {
        try {
          const customTool = Boolean(tenant || flowTool);
          const askReason = approvalAskReason({
            toolName,
            input: cardInput,
            tier: guardrailCheck.tier,
            approvalScope: guardrailCheck.approvalScope,
            customTool,
            readOnly: guardrailCheck.readOnly === true,
            standingConflict: standingConflict !== null,
            pause: !session.isPaused ? 'none' : session.pauseStateUnknown ? 'unknown' : 'paused',
            skipsCardUnpaused: session.isPaused
              && skipsCardUnlessPaused(session, toolName, input, guardrailCheck, wispCall.current, customTool),
            outsidePlan: planInFlight && !matchPlanStep(session, toolName, input).matches,
            deviceCount: deviceList?.total
              ?? targetDeviceCount(toolName, cardInput, registeredAiTools.get(toolName)?.deviceArgs ?? []),
            runAs: scriptRunContext?.effectiveRunAs ?? null,
          });
          return askReason ? { askReason } : {};
        } catch (err) {
          captureException(err instanceof Error ? err : new Error(String(err)));
          console.error('[AI-SDK] Failed to work out why an approval asks:', toolName, err);
          return {};
        }
      };

      if (guardrailCheck.tier >= 3) {
        // Hoisted above the try below (unlike `intent`, which stays
        // block-scoped inside it): several statements after the
        // approved -> executing CAS win (the system-context select,
        // revalidateApprovedIntentForRelease, the plan_step_start publish)
        // can still throw, and the catch below needs the intent id to
        // self-heal the row back to `failed` — `intent` itself would already
        // be out of scope by the time the catch runs.
        let wonIntentId: string | undefined;
        // Wrapped so an uncaught throw anywhere in this flow (e.g.
        // waitForIntentDecision, transitionIntent, the system-context
        // select, or revalidateApprovedIntentForRelease — none of which are
        // individually try/caught) still funnels through
        // failMatchedPlanStep instead of propagating straight out of
        // createSessionPreToolUse, where it would be converted to a generic
        // tool error further up the stack (aiAgentSdkTools.ts) WITHOUT ever
        // stopping a plan a matched step belonged to.
        try {
          // ---- Tier 3+: durable action-intents flow (spec §6.1) ----
          // For M365 mutation tools, enrich the approval card with the customer
          // tenant + target user + reason. Non-fatal: any DB hiccup falls back to
          // the default description rather than throwing into the approval path.
          let m365Summary: string | null = null;
          try {
            // The control-plane writes resolve the customer from their own org argument and never
            // use the chat's selected connection, so its customer name would be a guess for them.
            const ownConnection = toolName in CHAT_ONLY_INTENT_ORG_ARGUMENT;
            const sessRow = ownConnection ? null : await loadSession(session.breezeSessionId);
            if (ownConnection) {
              const customer = otherOrgName ?? await resolveApprovalOrgName(intentOrgId, callReach(session, wispCall.current));
              m365Summary = buildM365RiskSummary(toolName, input as Record<string, unknown>, customer ? { customerDisplayName: customer } : null);
            } else if (sessRow?.delegantM365ConnectionId) {
              const conn = await loadConnection(sessRow.delegantM365ConnectionId);
              m365Summary = buildM365RiskSummary(toolName, input as Record<string, unknown>, conn);
            }
          } catch { /* non-fatal: fall back to default description */ }
          const riskSummary = m365Summary ?? (description.length > 500 ? `${description.slice(0, 497)}...` : description);
          // #5363: the "on device 6eae0f70..." → "on KIT" substitution that
          // used to live here is now `createActionIntent`'s, for every intent
          // path rather than only a chat with a resolvable deviceContext (see
          // actionIntents/approvalDeviceName.ts). `riskSummary` is passed as
          // the label unchanged so an M365 risk summary still wins over the
          // guardrail description — the intent service rewrites the stub
          // inside whichever string it receives.

          // Create the durable intent. This fans out to eligible org approvers
          // (or the sole-operator self-approval row), dispatches mobile push, and
          // writes the intent_created outbox row — all internally, in one
          // transaction (services/actionIntents/intentService.ts). Replaces the
          // old direct approval_requests insert + dispatchApprovalPushToTokens
          // call: createActionIntent is now the single place that does both.
          let intent: Awaited<ReturnType<typeof createActionIntent>>;
          // W5 PR C (#5220): a Tier-3 FLOW tool binds the intent to the flow +
          // publication this gate resolved (immutable `invoked_flow_id` /
          // `flowpub:<id>`); its arguments are the COERCED call and its org
          // the run org. Released only by the durable worker (durableRelease).
          const flowBinding = flowTool && flowCall
            ? (await import('./flows/flowToolGate')).flowToolIntentBinding(flowTool, flowCall, session.orgId)
            : null;
          try {
            intent = await createActionIntent(session.auth, {
              toolName,
              input: flowBinding ? flowBinding.input : input as Record<string, unknown>,
              source: 'chat',
              reason: riskSummary,
              actionLabel: riskSummary,
              // #10193: a Wisp session's approval is Wisp's; otherwise the
              // intent service's chat default ("Breeze AI") applies.
              ...(session.wispGrant ? { requestingClientLabel: chatApprovalClientLabel(session) } : {}),
              orgId: flowBinding ? flowBinding.orgId : intentOrgId,
              ...(flowBinding ? { invokedFlow: flowBinding.invokedFlow } : {}),
              // #6475 — a supervised chat intent expires with the org's
              // configured interactive approval window, not a fixed 5 min,
              // so the wait below is not cut short by the intent's own expiry.
              chatApprovalWindowMs: session.approvalWaitBudgetMs,
              // #6354 W05 — the chat session id the caller-verification gate
              // matches a fresh verification against (protected M365 actions).
              m365SessionId: session.breezeSessionId,
              // Tool catalog W01 PR B (#5216): a tenant (BYO MCP) tool binds
              // the intent to the exact tool row + revision this session
              // resolved, so release revalidation reloads THAT row and fails
              // closed on drift/disable. createActionIntent skips the core
              // classifier for a bound intent — it would answer "unknown
              // tool" for a qualified name. Absent for every core tool.
              ...(tenant
                ? {
                    externalTool: {
                      toolSourceToolId: tenant.id,
                      revision: tenant.revision,
                      sourceName: tenant.sourceName,
                    },
                  }
                : {}),
            });
          } catch (err) {
            // A typed caller-verification refusal is the gate's answer, not a
            // fault: carry its payload intact instead of the generic wording.
            const refusal = callerRefusal(err);
            const denial = refusal
              ? { allowed: false as const, error: refusal.error, requiresCallerVerification: refusal.requiresCallerVerification }
              : { allowed: false as const, error: intentCreationRefusal(toolName, input, err) };
            if (!refusal) console.error('[AI-SDK] Failed to create action intent:', toolName, err);
            // #10411: no intent exists, so nothing will ever decide this
            // call's `pending` ledger row — close it with the refusal.
            await closePendingLedgerRowAsRefused(session, approvalExec.id, denial.error);
            return await failMatchedPlanStep(denial);
          }

          // Stamp the intent link onto the ledger row so the chat decision (web
          // chat's POST /ai/sessions/:id/approve/:executionId route,
          // services/aiAgent.ts loadSelfDecidableExecution) can detect this is an intent-backed execution
          // and refuse to report a self-approval success for it (whole-branch
          // review CRITICAL-3) — the intents flow is a four-eyes model, decided
          // via the /approvals surface (mobile push or Approvals queue), never
          // this endpoint. Stamped before the SSE event below so the row is
          // already linked by the time the UI could possibly hit approve.
          try {
            await withDbAccessContext(
              { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
              () =>
                db
                  .update(aiToolExecutions)
                  .set({ intentId: intent.id })
                  .where(eq(aiToolExecutions.id, approvalExec!.id))
            );
          } catch (err) {
            console.error('[AI-SDK] Failed to stamp intent id onto execution:', approvalExec.id, err);
          }

          // W04 (#5612): an intent that is ALREADY `approved` at creation was
          // decided by an autonomy path (script_reviewer here; ticket_autonomy
          // too) and has NO approval_requests row for anyone to act on. Showing
          // an approval card for it is a lie that resolves itself a second
          // later. Publish an informational event instead, and fall through to
          // the same wait/CAS/revalidate path — `waitForIntentDecision` returns
          // `approved` on its first poll, so the release below is unchanged.
          // Keyed on `status`, not `decidedVia`: the snapshot exposes `status`,
          // and "already decided, nothing to approve" is the honest condition.
          if (intent.status === 'approved') {
            session.eventBus.publish({
              type: 'unattended_release',
              executionId: approvalExec.id,
              intentId: intent.id,
              toolName,
              description: cardDescription,
              deviceContext,
              scriptRunContext,
              ...(scriptProposal ? { scriptProposal } : {}),
            });
          } else {
          // Topology M4-D3 (#6000): the approver must read the PINNED effect —
          // the server-materialized arguments and approval text the digest
          // binds — never the model's raw input.
          // #8600: same rule for a device-group run_script — the intent froze
          // the group's resolved deviceIds (plus a count + id hash in its
          // reason), and THAT is what the approver must read, not `{groupId}`.
          const pinnedCard = toolName === 'diagnose_connectivity'
            ? await loadPinnedApprovalCard(intentOrgId, intent.id, 'Run one approved topology connectivity check')
            : toolName === 'run_script' && (input as Record<string, unknown>).groupId != null
              ? await loadPinnedApprovalCard(
                intentOrgId,
                intent.id,
                'Device-group script run: the resolved device list could not be loaded here. Review it in the Approvals queue before approving.',
              )
              : null;
          // Emit approval_required event via session event bus. `intentBacked:
          // true` always means the four-eyes waiting state UNLESS
          // selfApprovalRequestId is also set — in that case the sole-operator
          // branch applies and the card offers an inline WebAuthn self-approve
          // for that one row (an L3 proof satisfying, not bypassing, the decide
          // handler's gate).
          // #9427: tracked until the decision wait below ends.
          publishPendingCard(session, approvalCardKey(approvalExec.id), {
            type: 'approval_required',
            executionId: approvalExec.id,
            approvalRequestId: intent.approvalRequestIds[0],
            // Set ONLY when the fan-out created a row for the requester (the
            // sole-operator branch) — the web card offers the inline L3
            // WebAuthn self-approve for exactly that row. In a multi-approver
            // org the requester holds no row and this stays undefined; the
            // card keeps its waiting state (four-eyes preserved).
            selfApprovalRequestId: intent.requesterApprovalRequestId ?? undefined,
            // The tier3-supervised-four-eyes split (Task 1's checkGuardrails):
            // 'supervised' means the card's self-approve button is the
            // requester's OWN authorization, no second approver needed;
            // 'four_eyes' preserves the pre-split waiting-for-someone-else
            // semantics even when selfApprovalRequestId also happens to be
            // set (the four_eyes sole-operator branch). The web card
            // (AiApprovalDialog) uses this to decide whether the self-approve
            // button is itself the whole decision or just this user's half of one.
            approvalScope: guardrailCheck.approvalScope,
            // #4888 — structured twin of the sentence in `description`, so
            // the card can render a localized, always-visible run-context row
            // instead of relying on the English prose.
            scriptRunContext,
            ...(scriptProposal ? { scriptProposal } : {}),
            // The intent's real server-side deadline, so the self-approve card's
            // countdown reflects actual expiry (created_at + CHAT_EXPIRY_MS)
            // rather than a mount-relative client constant that can silently drift
            // from it.
            intentExpiresAt: intent.expiresAt.toISOString(),
            // #6475 — the org's configured interactive window, so the card's
            // countdown/progress bar is not pinned to a client-side 5 minutes.
            approvalWindowMs: session.approvalWaitBudgetMs,
            toolName,
            input: pinnedCard ? pinnedCard.input : input,
            description: pinnedCard ? pinnedCard.description : cardDescription,
            deviceContext,
            ...(ticketContext ? { ticketContext } : {}),
            ...(deviceList ? { deviceList } : {}),
            ...(standingConflict ? { standingInstructionConflict: standingConflict } : {}),
            ...cardAskReason(pinnedCard ? pinnedCard.input : input as Record<string, unknown>),
            intentBacked: true,
            // #10416: the requester can decide only an intent that fanned a
            // row out to them; otherwise someone else must (four-eyes).
            waitingOn: intent.requesterApprovalRequestId ? 'you' : 'other_approvers',
          });
          }

          // Block until an approver decides, OR the cycle's SHARED approval-wait
          // budget (the org's interactive approval timeout, 5 min by default —
          // a supervised intent's own chat expiry is the same window, #6475)
          // elapses, OR the wait is settled early (session teardown, a new user
          // message, or interrupt — see settleApprovalWaits, #3089). Unlike the
          // old waitForApproval, giving up before the intent's own deadline
          // NEVER mutates it: it stays pending_approval so an approver can
          // still decide it — and the durable release worker
          // (jobs/intentReleaseWorker.ts) will execute it — after this session
          // has moved on or died. This is the new durable capability the
          // design adds (spec §6.1). Only an intent already past its deadline
          // is expired here (#12098, below), as the sweep would.
          let decisionStatus: Awaited<ReturnType<typeof waitForIntentDecision>>;
          // #9431: how the card's wait ended, for every other listener.
          let intentOutcome: AiApprovalOutcome = 'ended';
          // #12098: how an undecided wait was settled (see below).
          let closeOut: IntentCloseOut | null = null;
          // #12098: the wait was ended early (teardown, a new user message or
          // an interrupt) rather than running out or seeing a decision.
          let waitEndedEarly = false;
          try {
            const approvalWait = beginApprovalWait(session);
            try {
              decisionStatus = await waitForIntentDecision(
                intent.id,
                approvalWait.timeoutMs,
                approvalWait.signal,
              );
              approvalWaitMs = Date.now() - approvalWait.startedAt;
            } finally {
              approvalWait.end();
            }
            // #12098: an undecided read is not yet an outcome. A decision can
            // land after the wait's last read (approve and deny stay open
            // until the approval row's own deadline), and past the deadline
            // the intent stays `pending_approval` until the 30 s sweep runs, so
            // "expired" told now could describe an intent the release worker
            // then runs. Settle it first, on the database clock:
            // `closeOutUndecidedIntent` expires it in one conditional
            // statement if its deadline has passed (final: it can no longer be
            // approved or released), or returns what it is now (a decision
            // that won, or still pending before the deadline). The card and
            // the tool result below both report what it returned.
            if (decisionStatus === 'pending_approval') {
              closeOut = await closeOutUndecidedIntent(intent.id);
              if (closeOut.kind === 'decided') decisionStatus = closeOut.status;
            }
            // Read after the close-out, so a teardown that arrived while it
            // ran counts too. (A new message or interrupt settles only waits
            // still counted in flight; this one ended above.)
            waitEndedEarly = approvalWait.signal.aborted;
            intentOutcome = closeOut?.kind === 'expired'
              ? 'expired'
              : closeOut?.kind === 'unknown' || closeOut?.kind === 'missing'
                ? 'ended'
                : intentDecisionOutcome(decisionStatus);
          } finally {
            // A no-op for the unattended-release branch, which recorded no card.
            resolveApprovalCard(session, approvalExec.id, intentOutcome);
          }

          // #12098: the close-out expired it, or lost to the 30 s sweep that
          // expired it, so it is final — no later approval can release it —
          // and a re-issue cannot run it twice. Both routes read the same.
          // (#3090: past the deadline this is never "still pending".)
          if (
            closeOut?.kind === 'expired'
            || (closeOut?.kind === 'decided' && closeOut.status === 'expired')
          ) {
            await closePendingLedgerRowAsNotRun(session, approvalExec.id, 'expired');
            return await failMatchedPlanStep(
              {
                allowed: false,
                error:
                  'Approval request expired before a decision was made; the action was not executed. Re-issue the tool call if it is still needed.',
              },
              ' The plan has been stopped.',
            );
          }
          // The intent row is gone (its org was deleted mid-wait): nothing
          // can release it.
          if (closeOut?.kind === 'missing') {
            return await failMatchedPlanStep({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
          }
          // #12098: the close-out failed after the deadline, so the intent may
          // still be pending and an approval in its final seconds may still
          // run through the release worker. Saying "not executed, re-issue
          // it" could run it twice; say only what is known. Before the
          // deadline a failed close-out changes nothing: it is still pending
          // (the branch below).
          if (
            closeOut?.kind === 'unknown'
            && Date.now() >= (intent.approvalExpiresAt ?? intent.expiresAt).getTime()
          ) {
            return await failMatchedPlanStep(
              {
                allowed: false,
                error:
                  'The approval window ended and the outcome of this request could not be confirmed; it may still run if it was approved in its final seconds. Do not re-issue the tool call; ask the user to check the request in Approvals.',
              },
              ' The plan has been stopped.',
            );
          }

          if (decisionStatus === 'pending_approval') {
            // KNOWN OBSERVABILITY GAP (four_eyes) — documented deliberately,
            // not an oversight, and NOT something to paper over with an ad-hoc
            // notification here.
            //
            // The approval-wait budget (5 min by default, up to 60 min per
            // org since #6475) is usually shorter than a four_eyes CHAT intent,
            // which lives for FOUR_EYES_CHAT_EXPIRY_MS (60 min) and an
            // `mcp_api` one for MCP_EXPIRY_MS (24 h) — see
            // services/actionIntents/intentService.ts. Timing out here and
            // having a second human decide later is therefore the NORMAL
            // four_eyes path, not an edge case.
            //
            // The requester is told "Approval still pending…" exactly once,
            // below. After that they are told nothing at all — not when the
            // intent is DENIED, not when it expires at its own deadline, and
            // not when the durable release worker fails it
            // (`content_changed` / `rbac_denied` / `session_required` /
            // `connection_unavailable` — jobs/intentReleaseWorker.ts).
            // `recordActionIntentEvent` (services/actionIntents/metrics.ts)
            // writes an audit row and a Prometheus counter only; the push
            // fan-out in `createActionIntent` targets APPROVERS at creation
            // time, never the requester at outcome time.
            //
            // The real fix is the web approvals inbox, which is Plan 2 and
            // explicitly out of scope for this PR. Until it lands, four_eyes
            // outcomes are unobservable to the requester once this turn ends.
            // Do not add a notification path here — it would become a second,
            // divergent source of truth the inbox then has to reconcile.
            //
            // Reached only when the close-out above found the intent still
            // undecided before its deadline on the database clock (or failed
            // before the deadline): it is genuinely pending, and an approval
            // would still run. A past-deadline wait is answered above
            // (#3090, #12098).
            return await failMatchedPlanStep(
              {
                allowed: false,
                error: 'Approval still pending; this action will complete once approved.',
              },
              ' The plan has been stopped.',
            );
          }

          if (decisionStatus === 'rejected' || decisionStatus === 'cancelled' || decisionStatus === 'expired') {
            await closePendingLedgerRowAsNotRun(session, approvalExec.id, decisionStatus);
            return await failMatchedPlanStep({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
          }

          // decisionStatus is one of approved/executing/completed/failed here.

          // #12098: the wait was ended early, and the close-out then found an
          // approval that landed just before the end. This turn is going away
          // (teardown: the SDK will not call the tool, so a claim here would
          // leave the intent in `executing` until the stale-execution reaper
          // fails it) or the user has moved past it (a new message: the tool
          // would run inside a turn that no longer wants it). Do not claim:
          // hand it to the release worker, which runs it once, as it does
          // for any wait ended before a decision.
          if (waitEndedEarly && closeOut?.kind === 'decided') {
            return await releaseHandoffDenial(intent.id, approvalExec.id);
          }

          // BEFORE the CAS, not after: some tools must be released only by the
          // durable worker, because their safety guarantees live in the
          // headless/executor transport that this inline path does not use
          // (see DURABLE_RELEASE_ONLY_TOOLS). Winning the CAS here and then
          // discovering that would leave the intent claimed by a releaser that
          // must not run it, and the inline path cannot safely un-claim.
          //
          // APPROVAL HANDOFF, NOT A FAILURE (#5107): the human approved and
          // the worker is executing. `allowed: false` here means only "this
          // session will not run it" — so it carries `handoff`, which makes
          // aiAgentSdkTools.ts publish the tool result with `isError: false`
          // and `status: 'approved_executing'`. The COORDINATION INVARIANT is
          // untouched: this branch still returns BEFORE the
          // `approved -> executing` CAS below, so the worker's claim remains
          // available and the intent is never stranded in `executing`.
          if (requiresDurableRelease(toolName)) {
            return await releaseHandoffDenial(intent.id, approvalExec.id);
          }

          // COORDINATION INVARIANT (CRITICAL — prevents double execution): the
          // durable release worker also consumes the intent_approved outbox and
          // may already be executing (or have executed/failed) this same intent.
          // The `approved -> executing` CAS is the SINGLE mutual-exclusion point
          // between this session and the worker — whichever side wins it is the
          // only side allowed to run the tool. transitionIntent re-checks the
          // CURRENT status atomically, so it's correct to attempt it here
          // regardless of which terminal-ish status waitForIntentDecision
          // happened to observe (that read can be stale by the time we get here).
          const wonRelease = await transitionIntent(
            intent.id,
            'approved',
            'executing',
            // Stamp execution_started_at at the claim, symmetric with the durable
            // worker (jobs/intentReleaseWorker.ts) — so the stale-execution reaper
            // keys off a real execution-start time here too, not just the
            // decided_at COALESCE fallback.
            { executedAt: null, executionStartedAt: new Date() },
            { requireNotExpired: 'release' },
          );
          if (!wonRelease) {
            // Lost the race: the release worker (or a duplicate outbox delivery)
            // already claimed this intent for execution. Do NOT run the tool
            // inline — that would double-execute a real side effect. The worker
            // owns the ledger write and the intent's final result/error_code.
            //
            // Same APPROVAL HANDOFF as the durable-release branch above, and
            // the one that fires for most tools (DURABLE_RELEASE_ONLY_TOOLS is
            // still empty — only flow tools, W5 PR C, take the branch above —
            // so a human-approved intent reaches the user as "FAILED" through
            // THIS exit — #5107's recording). Losing the CAS
            // is the mutual-exclusion working, not an error: the action is
            // approved and running under the worker. `handoff` is what stops
            // the chat painting it deny-red.
            //
            // Nothing about the invariant changes: the CAS was attempted and
            // lost, we still refuse to execute inline, and we still do not
            // touch the intent (the winner owns every subsequent transition).
            return await releaseHandoffDenial(intent.id, approvalExec.id);
          }

          // Won the CAS: record the intent id so the outer catch can
          // self-heal `executing -> failed` if anything below throws before
          // the tool actually runs (see the `wonIntentId` declaration above).
          wonIntentId = intent.id;

          // Won the release: re-prove the requester's CURRENT authorization
          // before executing. The inline path runs the tool under the live
          // `session.auth` captured when the tool call began — which can be up to
          // 5 minutes stale by now — so it MUST run the same fail-closed
          // revalidation the durable worker does (actor still active + still has
          // access to intent.orgId, org still active, tier not escalated, RBAC
          // still held). Without this, winning the CAS was a silent bypass of
          // every durability check the worker enforces. We hold the intent in
          // `executing` (we won the CAS), so on any failure we CAS it straight to
          // `failed` with the same error_code the worker uses and refuse to run.
          const { intentRow, winningApproval } = await runOutsideDbContext(() =>
            withSystemDbAccessContext(async () => {
              const [row] = await db
                .select()
                .from(actionIntents)
                .where(eq(actionIntents.id, intent.id))
                .limit(1);
              const [approvalRow] = await db
                .select({ boundArgumentDigest: approvalRequests.boundArgumentDigest })
                .from(approvalRequests)
                .where(and(eq(approvalRequests.intentId, intent.id), eq(approvalRequests.status, 'approved')))
                .limit(1);
              return { intentRow: row ?? null, winningApproval: approvalRow ?? null };
            }),
          );

          if (!intentRow) {
            console.error(`[AI-SDK] intent ${intent.id} vanished after winning release CAS`);
            return await failMatchedPlanStep({ allowed: false, error: 'Approved action could not be revalidated for execution.' });
          }

          const revalidation = await revalidateApprovedIntentForRelease(intentRow, winningApproval);
          if (!revalidation.ok) {
            // Only the typed caller-verification payload is surfaced; the rest
            // of `details` is never exposed for any other code.
            const requiresCallerVerification =
              revalidation.errorCode === CALLER_VERIFICATION_REQUIRED_CODE
                ? (revalidation.details?.requiresCallerVerification as CallerRefusalPayload | undefined)
                : undefined;
            const callerRefusalResult = requiresCallerVerification
              ? callerRefusalFromPayload(requiresCallerVerification)
              : undefined;
            const revalidationCasWon = await transitionIntentAndPublish(
              intent.id,
              'failed',
              {
                errorCode: revalidation.errorCode,
                ...(callerRefusalResult ? { result: callerRefusalResult } : {}),
              },
              intentOrgId,
              'intent_failed',
            );
            if (!revalidationCasWon) {
              reportLostTerminalCas({
                intentId: intent.id,
                orgId: intentOrgId,
                toolName,
                intendedStatus: 'failed',
                casLabel: 'ai_sdk_inline_revalidation_failed',
                executed: false,
              });
            }
            console.error(
              `[AI-SDK] inline release revalidation failed for intent ${intent.id}: ${revalidation.errorCode}`,
            );
            // Wisp W04 (Review Focus 2): a Wisp ceiling refusal at release
            // (services/wisp/releaseCeiling.ts) carries fixed user-facing copy
            // in details.reason; only `wisp_*` codes may surface it, and the
            // standing-instruction refusal (#10428 W06), which uses the same seam.
            const wispReleaseReason =
              (revalidation.errorCode.startsWith('wisp_') || revalidation.errorCode === 'standing_instruction_denied')
              && typeof revalidation.details?.reason === 'string'
                ? revalidation.details.reason
                : undefined;
            return await failMatchedPlanStep({
              allowed: false,
              error: callerRefusalResult?.error
                ?? wispReleaseReason
                ?? 'Authorization for this action could no longer be verified; it was not executed.',
              ...(requiresCallerVerification ? { requiresCallerVerification } : {}),
            });
          }

          // Wisp W04: the approval wait can outlive the grant. Re-read the
          // ceiling before the release runs; a refusal terminalizes the
          // intent we just claimed (it never runs) and tells the user why.
          if (session.wispGrant) {
            const recheck = await runWispCeilingGate(session, toolName, input, tenant);
            if (!recheck.ok) {
              const wispCasWon = await transitionIntentAndPublish(
                intent.id,
                'failed',
                { errorCode: 'wisp_ceiling_refused' },
                intentOrgId,
                'intent_failed',
              );
              if (!wispCasWon) {
                reportLostTerminalCas({
                  intentId: intent.id,
                  orgId: intentOrgId,
                  toolName,
                  intendedStatus: 'failed',
                  casLabel: 'ai_sdk_inline_wisp_ceiling_refused',
                  executed: false,
                });
              }
              return await failMatchedPlanStep(recheck.denial);
            }
            wispCall.current = recheck.state;
          }

          // Effect-digest revalidation (tier3-supervised-four-eyes design §4.1,
          // services/actionIntents/effectDigest.ts) — mirrors the durable release
          // worker's same-named check (jobs/intentReleaseWorker.ts) so the inline
          // chat-session release path closes the exact same TOCTOU gap: an
          // approver approves a REFERENCE ("run script <id>"), and the referenced
          // content can drift during the approval window while the intent's own
          // arguments/argumentDigest stay byte-identical. `intentRow.effectDigest`
          // is NULL only when the tool/action had no resolver at creation
          // (`not_applicable`) or a resolver existed but couldn't resolve the
          // target (`unresolved`) — approval scope plays no part: pinning is
          // scope-independent (changed 2026-08-06, see effectDigest.ts's
          // header), so a SUPERVISED intent whose tool has a resolver
          // (run_script is the flagship case) IS pinned and DOES run this
          // check, same as a four_eyes intent. It used to be skipped for
          // every supervised intent when pinning was gated on
          // `approvalScope === 'four_eyes'`; that gate is gone. Wrapped in
          // withSystemDbAccessContext (via runOutsideDbContext, same discipline as
          // the intentRow/winningApproval read above) because the resolver needs
          // to read the current target row, which the ambient request context may
          // not make visible.
          // `hasPinnedDigest` is the SHARED predicate with the durable worker
          // (jobs/intentReleaseWorker.ts). The two release paths previously
          // guarded this same invariant with DIFFERENT predicates — truthiness
          // here, `!== null` there — which diverged on `undefined` (a narrower
          // select shape): this path failed OPEN (skipped the check) while the
          // worker failed CLOSED (a recompute never equals `undefined`, so
          // every pinned release would have been content_changed). One
          // predicate, one behavior, in one place.
          // Mandatory pin (M4-D3): same explicit refusal as the durable worker.
          if (!hasPinnedDigest(intentRow) && requiresPinnedEffectDigest(intentRow.actionName, intentRow.arguments as Record<string, unknown> | null)) {
            const requiredCasWon = await transitionIntentAndPublish(
              intent.id,
              'failed',
              { errorCode: 'digest_required' },
              intentOrgId,
              'intent_failed',
            );
            if (!requiredCasWon) {
              reportLostTerminalCas({
                intentId: intent.id,
                orgId: intentOrgId,
                toolName,
                intendedStatus: 'failed',
                casLabel: 'ai_sdk_inline_digest_required',
                executed: false,
              });
            }
            return await failMatchedPlanStep({
              allowed: false,
              error: 'This action requires a pinned effect and could not be verified; it was not executed.',
            });
          }
          if (hasPinnedDigest(intentRow)) {
            const recomputed = await runOutsideDbContext(() =>
              withSystemDbAccessContext(() =>
                computeEffectDigestForRelease(intentRow.actionName, intentRow.arguments, db, { intentOrgId: intentRow.orgId }),
              ),
            );
            if (recomputed.digest !== intentRow.effectDigest) {
              const digestCasWon = await transitionIntentAndPublish(
                intent.id,
                'failed',
                { errorCode: 'content_changed' },
                intentOrgId,
                'intent_failed',
              );
              if (!digestCasWon) {
                reportLostTerminalCas({
                  intentId: intent.id,
                  orgId: intentOrgId,
                  toolName,
                  intendedStatus: 'failed',
                  casLabel: 'ai_sdk_inline_content_changed',
                  executed: false,
                });
              }
              console.error(
                `[AI-SDK] inline release effect-digest mismatch for intent ${intent.id}: content_changed`,
              );
              return await failMatchedPlanStep({
                allowed: false,
                error: 'The referenced content changed after approval; it was not executed.',
              });
            }
            // Digest matched, so the material the recompute resolved IS what
            // the approver approved — hand it to the handler rather than
            // letting it read the same rows again. Only reached on a match:
            // the mismatch branch above returns.
            verifiedToolContext = recomputed.context;
          }

          // AI script authoring W04 (#5612), spec §4.6 invariant 11 — the
          // SAME release precondition the durable worker enforces
          // (jobs/intentReleaseWorker.ts): a lane intent whose evidence says a
          // restore checkpoint was required takes one NOW, after the digest
          // check and before the effect. No-op for every non-lane intent.
          const laneCheckpoint = await ensureLaneCheckpointBeforeRelease(intentRow);
          if (!laneCheckpoint.ok) {
            const checkpointCasWon = await transitionIntentAndPublish(
              intent.id,
              'failed',
              { errorCode: 'checkpoint_unavailable' },
              intentOrgId,
              'intent_failed',
            );
            if (!checkpointCasWon) {
              reportLostTerminalCas({
                intentId: intent.id,
                orgId: intentOrgId,
                toolName,
                intendedStatus: 'failed',
                casLabel: 'ai_sdk_inline_checkpoint_unavailable',
                executed: false,
              });
            }
            console.error(
              `[AI-SDK] inline release restore checkpoint unavailable for intent ${intent.id}: ${laneCheckpoint.reason}`,
            );
            return await failMatchedPlanStep({
              allowed: false,
              error: 'A System Restore checkpoint could not be taken before the unattended run; it was not executed.',
            });
          }

          // #5645 — the handler gets the released intent's decision record
          // alongside the verified material, exactly as the durable worker
          // passes it (jobs/intentReleaseWorker.ts): `run_script`'s proposal
          // branch derives the execution row's spec §4.1 `approval_method`
          // from it. Unconditional for the same reason `actionIntentId` is
          // (see toolExecutionContext.ts).
          verifiedToolContext = {
            ...verifiedToolContext,
            releaseDecision: { approvalScope: intentRow.approvalScope, decidedVia: intentRow.decidedVia ?? null },
            // #6268: which surface filed the approval (ioc_hunt sweep origin).
            intentSource: intentRow.source,
          };

          // Won the release: the terminal `return` records the intent for this
          // call, so its own createSessionPostToolUse can CAS it executing ->
          // completed|failed once the tool actually finishes (releasedIntents).
          releasedIntent = { intentId: intent.id, orgId: intentOrgId, targetOrgId };
          createdIntentId = intent.id;

          // The step is now genuinely authorized: the intent was approved, we
          // won the executing CAS, and the requester's authorization was
          // re-proved. Only now is it correct to record plan progress.
          // Advancing any earlier would mark a step complete that may never
          // run (see the plan block above).
          if (matchedPlanStepIndex !== null && session.activePlanId) {
            session.eventBus.publish({
              type: 'plan_step_start',
              planId: session.activePlanId,
              stepIndex: matchedPlanStepIndex,
              toolName,
            });
            session.currentPlanStepIndex = matchedPlanStepIndex + 1;
          }

          // Mark as executing
          try {
            await withDbAccessContext(
              { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
              () =>
                db
                  .update(aiToolExecutions)
                  .set({ status: 'executing' })
                  .where(eq(aiToolExecutions.id, approvalExec!.id))
            );
          } catch (err) {
            // #11994: reported, not just logged. The row stays `pending`, so
            // postToolUse's by-id close (guarded on `executing`) matches nothing.
            console.error('[AI-SDK] Failed to update approval status to executing:', approvalExec.id, err);
            captureException(err instanceof Error ? err : new Error(String(err)));
          }
          executingRowId = approvalExec.id;
        } catch (err) {
          console.error('[AI-SDK] Unexpected error in tier-3 durable-intent flow:', toolName, err);
          captureException(err instanceof Error ? err : new Error(String(err)));
          // Best-effort self-heal: if we already won the approved -> executing
          // CAS above, this row would otherwise be stuck at `executing` until
          // the stale-execution reaper sweeps it (20 min) — CAS it straight to
          // `failed`, mirroring the revalidation branch's pattern just above.
          // Wrapped in its own try/catch so a failure HERE cannot mask the
          // original error being handled.
          if (wonIntentId) {
            try {
              const selfHealCasWon = await transitionIntentAndPublish(
                wonIntentId,
                'failed',
                { errorCode: 'execution_error' },
                intentOrgId,
                'intent_failed',
              );
              if (!selfHealCasWon) {
                reportLostTerminalCas({
                  intentId: wonIntentId,
                  orgId: intentOrgId,
                  toolName,
                  intendedStatus: 'failed',
                  casLabel: 'ai_sdk_inline_self_heal',
                  // This catch wraps the tier-3 admission flow inside
                  // preToolUse — it can only be reached BEFORE the handler
                  // runs the tool, which is exactly why the self-heal is safe
                  // to attempt at all.
                  executed: false,
                });
              }
            } catch (transitionErr) {
              // #5205 W05 (#5210): transitionIntentAndPublish now couples the
              // CAS to a constraint-guarded intentOutbox insert in the SAME
              // transaction — a failure here rolls back the self-heal CAS
              // too, exactly the case this code exists to prevent (a stranded
              // `executing` row). Must not be console-only: this is the same
              // "silent for weeks" risk class as the wiring-error check above.
              console.error(
                '[AI-SDK] Failed to CAS action intent to failed after unexpected tier-3 error:',
                wonIntentId,
                transitionErr,
              );
              captureException(transitionErr instanceof Error ? transitionErr : new Error(String(transitionErr)));
            }
          }
          return await failMatchedPlanStep({
            allowed: false,
            error: 'An unexpected error occurred while processing this action; it was not executed.',
          });
        }
      } else {
        // ---- Tier 2 under per_step: legacy lightweight approval bridge ----
        // Restored verbatim (behavior-for-behavior) from the pre-Task-8
        // revision (commit 84f879b2477846d8cda9dbe50ff0aea97b4e356) — this is
        // a per-step "approve each step" chat UX, NOT a durable, org-approver-
        // pool-backed intent. It must NOT call createActionIntent: that
        // throws ActionIntentTierError('tool_not_tier3') for anything below
        // Tier 3 (services/actionIntents/intentService.ts), which is exactly
        // the regression this restores. No entry goes into
        // releasedIntents here, so the postToolUse completion-CAS hook
        // (keyed off that store) stays a no-op for this path.
        //
        // Bridge to mobile-readable approval_requests row.
        // Mobile clients read from /api/v1/mobile/approvals/* (NEVER from
        // ai_tool_executions). The approve/deny route handlers resolve the
        // execution_id back to the SDK's waitForApproval() poll.
        //
        // Tier → riskTier mapping (documented in the spec): Tier 2 → 'medium'.
        const riskTier: 'medium' | 'high' | 'critical' =
          guardrailCheck.tier >= 4 ? 'critical' : guardrailCheck.tier >= 3 ? 'high' : 'medium';
        // #5363: this row is rendered by the SAME mobile takeover headline as
        // a tier-3 intent's, so it gets the same builder — the id stub
        // ("on device 6eae0f70...") becomes the device's name and a shouted
        // verb is softened. No extra read: `deviceContext` was already
        // resolved above from this call's own `deviceId` argument. This path
        // inserts its approval_requests row directly (it must NOT call
        // createActionIntent — see the comment block above), so the intent
        // service's own resolution never reaches it.
        const actionLabel = buildActionLabel({
          toolName,
          input: input as Record<string, unknown>,
          reason: description,
          deviceHostname: deviceContext?.displayName ?? deviceContext?.hostname ?? null,
        });
        // For M365 mutation tools, enrich the approval card with the customer
        // tenant + target user + reason. Non-fatal: any DB hiccup falls back to
        // the default description rather than throwing into the approval path.
        let m365Summary: string | null = null;
        try {
          const sessRow = await loadSession(session.breezeSessionId);
          if (sessRow?.delegantM365ConnectionId) {
            const conn = await loadConnection(sessRow.delegantM365ConnectionId);
            m365Summary = buildM365RiskSummary(toolName, input as Record<string, unknown>, conn);
          }
        } catch { /* non-fatal: fall back to default description */ }
        const riskSummary = m365Summary ?? (description.length > 500 ? `${description.slice(0, 497)}...` : description);

        // Begin the (shared-budget) approval wait BEFORE the approval
        // ceremony: with zero budget left, this legacy bridge would
        // self-reject instantly (waitForApproval's poll loop never runs on a
        // 0 timeout), so creating the approval_requests row, dispatching the
        // mobile push, and rendering the UI card first would advertise an
        // approval that was already dead on arrival — and unlike tier 3
        // there is no durable worker on this path to honor a late Approve.
        // Close out the ledger row honestly and return instead (#3089).
        const approvalWait = beginApprovalWait(session);
        let approvalRequestId: string | undefined;
        let approved: boolean;
        const cardWaitDetail: ApprovalWaitDetail = {};
        try {
          if (approvalWait.timeoutMs <= 0) {
            try {
              const closed = await withDbAccessContext(
                { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
                () =>
                  db
                    .update(aiToolExecutions)
                    .set({
                      status: 'rejected',
                      errorMessage: "Approval not requested — this turn's approval wait budget was already exhausted",
                    })
                    .where(and(
                      eq(aiToolExecutions.id, approvalExec!.id),
                      eq(aiToolExecutions.status, 'pending'),
                    ))
              );
              if (affectedRowCount(closed) > 0) noteToolCall('rejected');
            } catch (err) {
              captureException(err instanceof Error ? err : new Error(String(err)));
              console.error('[AI-SDK] Failed to close out zero-budget approval record:', approvalExec.id, err);
            }
            return await failMatchedPlanStep({
              allowed: false,
              error: 'This action needs approval, but the approval window for this turn has ended; it was not requested. The user can ask again in a new message.',
            });
          }

          // The mobile card's countdown reflects the wait that will actually
          // happen — the REMAINING shared budget, not a flat 5 minutes.
          const expiresAt = new Date(Date.now() + approvalWait.timeoutMs);

          try {
            const [approvalRow] = await withDbAccessContext(
              {
                scope: 'organization',
                orgId: session.orgId,
                accessibleOrgIds: [session.orgId],
                userId: session.auth.user.id,
              },
              () =>
                db
                  .insert(approvalRequests)
                  .values({
                    userId: session.auth.user.id,
                    executionId: approvalExec!.id,
                    requestingClientLabel: chatApprovalClientLabel(session),
                    requestingMachineLabel: null,
                    actionLabel,
                    actionToolName: stripMcpPrefix(toolName),
                    actionArguments: input as Record<string, unknown>,
                    riskTier,
                    riskSummary,
                    status: 'pending',
                    // The chat session's originating OAuth client is not yet
                    // tracked on aiSessions; until that lands, the AI-agent
                    // path can't be a self-loop with the mobile push target.
                    // (deriveIsRecursive() with a null requestingClientId
                    // returns false — explicit here for documentation.)
                    isRecursive: false,
                    expiresAt,
                  })
                  .returning({ id: approvalRequests.id })
            );
            approvalRequestId = approvalRow?.id;
          } catch (err) {
            captureException(err instanceof Error ? err : new Error(String(err)));
            console.error('[AI-SDK] Failed to create the approval request:', err);
          }

          // An approve (from chat or the Approvals page) is decided on this
          // approval request, where the approval-security policy is
          // evaluated, so without it no card is shown: the call is closed out
          // and refused instead of offering an Approve that cannot succeed.
          if (!approvalRequestId) {
            try {
              const closed = await withDbAccessContext(
                { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
                () =>
                  db
                    .update(aiToolExecutions)
                    .set({ status: 'rejected', errorMessage: APPROVAL_REQUEST_NOT_CREATED_MESSAGE })
                    .where(and(
                      eq(aiToolExecutions.id, approvalExec!.id),
                      eq(aiToolExecutions.status, 'pending'),
                    ))
              );
              if (affectedRowCount(closed) > 0) noteToolCall('rejected');
            } catch (err) {
              captureException(err instanceof Error ? err : new Error(String(err)));
              console.error('[AI-SDK] Failed to close out an approval with no approval request:', approvalExec.id, err);
            }
            return await failMatchedPlanStep({ allowed: false, error: APPROVAL_REQUEST_NOT_CREATED_MESSAGE });
          }

          // Best-effort push notification to the user's mobile device(s).
          // #10416: the card says whether at least one push was accepted for
          // delivery by a push provider (not proof the phone received it).
          let pushedToPhone = false;
          if (approvalRequestId) {
            try {
              // Token read happens INSIDE the org DB context; the push network
              // sends run AFTER it closes so we never hold the transaction open
              // across the round-trip (#1105). dispatchApprovalPushToTokens fans
              // out across every provider (Expo relay + native APNs).
              const tokens = await withDbAccessContext(
                {
                  scope: 'organization',
                  orgId: session.orgId,
                  accessibleOrgIds: [session.orgId],
                  userId: session.auth.user.id,
                },
                () => getUserPushTokens(session.auth.user.id),
              );
              const push = await dispatchApprovalPushToTokens(tokens, {
                approvalId: approvalRequestId,
                actionLabel,
                requestingClientLabel: chatApprovalClientLabel(session),
              });
              pushedToPhone = (push?.dispatched ?? 0) > 0;
            } catch (err) {
              console.error('[AI-SDK] Failed to dispatch approval push notification:', err);
            }
          }

          // Emit approval_required event via session event bus → UI shows Approve/Reject
          // #9427: tracked until the wait below ends, however it ends.
          const cardKey = approvalCardKey(approvalExec.id);
          publishPendingCard(session, cardKey, {
            type: 'approval_required',
            executionId: approvalExec.id,
            approvalRequestId,
            // #6475 — the real deadline of this wait (the remaining shared
            // cycle budget, same value stamped on the mobile approval row)
            // and the configured window, so the web card's countdown matches.
            approvalExpiresAt: expiresAt.toISOString(),
            approvalWindowMs: session.approvalWaitBudgetMs,
            toolName,
            input,
            description: cardDescription,
            deviceContext,
            ...(ticketContext ? { ticketContext } : {}),
            ...(deviceList ? { deviceList } : {}),
            scriptRunContext,
            ...(scriptProposal ? { scriptProposal } : {}),
            ...(standingConflict ? { standingInstructionConflict: standingConflict } : {}),
            ...cardAskReason(input as Record<string, unknown>),
            pushedToPhone,
            waitingOn: 'you',
          });

          // Block until user clicks Approve/Reject, the cycle's shared approval
          // wait budget (the org's interactive approval timeout) elapses, or the wait is settled early
          // (session teardown / new user message / interrupt — #3089).
          // #9431: how the card's wait ended, for every other listener.
          let cardOutcome: AiApprovalOutcome = 'ended';
          try {
            approved = await waitForApproval(
              approvalExec.id,
              approvalWait.timeoutMs,
              approvalWait.signal,
              cardWaitDetail,
            );
            cardOutcome = approvalWaitOutcome(approved, approvalWait.signal, cardWaitDetail);
            approvalWaitMs = Date.now() - approvalWait.startedAt;
          } finally {
            resolveApprovalCard(session, approvalExec.id, cardOutcome);
          }
        } finally {
          approvalWait.end();
        }

        if (!approved) {
          // waitForApproval closes the row itself on every undecided ending
          // (#12084); this write is the fallback for when that close-out
          // failed, so a later Approve click can't flip a still-pending row to
          // a stranded 'approved' that nothing will ever execute (this legacy
          // bridge has no durable release worker). Guarded on
          // status='pending' so a closed or decided row is a no-op, and it
          // stores the reason the card showed, so a timed-out card is not
          // later read back as "not approved" (#12084). The linked mobile approval_requests row is
          // CAS'd out of 'pending' too — the mobile decide handler
          // (routes/approvals.ts) only proceeds from 'pending', so this
          // closes the mobile Approve → stranded-'approved' race at the
          // source. Best-effort, but a failure here re-opens that race, so it
          // is captured to Sentry — and the tool error below must surface
          // regardless.
          try {
            let rejectedRows = 0;
            await withDbAccessContext(
              // userId is REQUIRED here, not just orgId: approval_requests is
              // Shape-6 (user-id-scoped RLS — see routes/approvals.ts's
              // system-scope note), so without it breeze_current_user_id()
              // is NULL and the approvalRequests UPDATE below silently
              // matches zero rows under FORCE RLS — leaving the mobile card
              // 'pending' so a late mobile Approve can still race past
              // decideHandler's CAS after this ledger row has already closed.
              { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId], userId: session.auth.user.id },
              async () => {
                // Request first, then execution: the lock order of the
                // wait's own close-out and the mobile decide (#12084 review).
                if (approvalRequestId) {
                  await db
                    .select({ id: approvalRequests.id })
                    .from(approvalRequests)
                    .where(eq(approvalRequests.id, approvalRequestId))
                    .for('update');
                }
                rejectedRows = affectedRowCount(await db
                  .update(aiToolExecutions)
                  .set({ status: 'rejected', errorMessage: fallbackCloseOutMessage(cardWaitDetail) })
                  .where(and(
                    eq(aiToolExecutions.id, approvalExec!.id),
                    eq(aiToolExecutions.status, 'pending'),
                  )));
                if (approvalRequestId) {
                  await db
                    .update(approvalRequests)
                    .set({ status: 'expired' })
                    .where(and(
                      eq(approvalRequests.id, approvalRequestId),
                      eq(approvalRequests.status, 'pending'),
                    ));
                }
              }
            );
            if (rejectedRows > 0) noteToolCall('rejected');
          } catch (err) {
            captureException(err instanceof Error ? err : new Error(String(err)));
            console.error('[AI-SDK] Failed to close out settled approval record:', approvalExec.id, err);
          }
          // A matched plan step lands in this tier<3 branch when a standing
          // instruction warned on it (#10428 W06) and declined the plan
          // shortcut; a step nobody approved stops the plan.
          // failMatchedPlanStep no-ops when matchedPlanStepIndex is null.
          return await failMatchedPlanStep({ allowed: false, error: 'Tool execution was rejected or timed out' });
        }

        const liveDenial = await refreshTier2Authority(
          'Authorization changed while awaiting approval; the action was not executed.',
        );
        if (liveDenial) {
          try {
            const closed = await withDbAccessContext(
              { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
              () => db.update(aiToolExecutions)
                .set({ status: 'rejected', errorMessage: liveDenial.error })
                .where(eq(aiToolExecutions.id, approvalExec!.id)),
            );
            if (affectedRowCount(closed) > 0) noteToolCall('rejected');
          } catch (err) {
            captureException(err instanceof Error ? err : new Error(String(err)));
          }
          return liveDenial;
        }

        // #10428 W06 (quorum): this in-session card never becomes an intent,
        // so no release re-check would see an instruction confirmed while it
        // waited. Check again before running; a refusal now stops the call.
        if (wispCall.current && !flowTool && !tenant) {
          const standing = await standingInstructionCheck(session, wispCall.current, toolName, input);
          if (standing.action === 'refuse') {
            try {
              const closed = await withDbAccessContext(
                { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
                () => db.update(aiToolExecutions)
                  .set({ status: 'rejected', errorMessage: standing.error })
                  .where(eq(aiToolExecutions.id, approvalExec!.id)),
              );
              if (affectedRowCount(closed) > 0) noteToolCall('rejected');
            } catch (err) {
              captureException(err instanceof Error ? err : new Error(String(err)));
            }
            return await failMatchedPlanStep({ allowed: false, error: standing.error }, ' The plan has been stopped.');
          }
        }

        // A warned plan step that took this card (W06) is authorized now.
        if (matchedPlanStepIndex !== null && session.activePlanId) {
          session.eventBus.publish({
            type: 'plan_step_start',
            planId: session.activePlanId,
            stepIndex: matchedPlanStepIndex,
            toolName,
          });
          session.currentPlanStepIndex = matchedPlanStepIndex + 1;
        }

        // Mark as executing
        try {
          await withDbAccessContext(
            { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
            () =>
              db
                .update(aiToolExecutions)
                .set({ status: 'executing' })
                .where(eq(aiToolExecutions.id, approvalExec!.id))
          );
        } catch (err) {
          // #11994: reported, not just logged (see the tier-3 site above).
          console.error('[AI-SDK] Failed to update approval status to executing:', approvalExec.id, err);
          captureException(err instanceof Error ? err : new Error(String(err)));
        }
        executingRowId = approvalExec.id;
      }
    }

    // #11994: hand this call's row and released intent to its own postToolUse.
    if (executingRowId) recordExecutingRow(executingRowId);
    if (releasedIntent) releasedIntents.set(session, { toolUseId, input }, { toolName, ...releasedIntent });
    if (guardrailCheck.tier >= 2) {
      // Reaching here inside the tier>=2 block means the call was explicitly
      // decided: the durable tier-3 intent flow (approver via the approvals
      // surface, or the requester self-deciding a SUPERVISED intent — Task 6)
      // or the tier-2 lightweight card (user clicked Approve).
      recordApproval(decidedApprovalMethod(guardrailCheck));
    }
    // #10416: a Wisp session's handler adds the wait to the tool result
    // (aiAgentSdkTools withApprovalWait); every other session is unchanged.
    return {
      allowed: true,
      intentId: createdIntentId,
      context: verifiedToolContext,
      ...(session.wispGrant && approvalWaitMs !== undefined ? { approvalWaitMs } : {}),
    };
  };
}

// ============================================
// Session-scoped postToolUse factory
// ============================================

/**
 * Script-builder "apply" tools push their payload to the editor through the
 * SSE tool_result event (see createSessionPostToolUse). Keep in sync with
 * scriptBuilderTools.ts and the frontend scriptAiStore APPLY_TOOL_NAMES.
 */
const SCRIPT_APPLY_TOOL_NAMES = new Set(['apply_script_code', 'apply_script_metadata']);
function isScriptApplyTool(toolName: string): boolean {
  // Tool name may arrive bare or as "mcp__script_builder__apply_script_code".
  const bare = toolName.includes('__') ? toolName.split('__').pop()! : toolName;
  return SCRIPT_APPLY_TOOL_NAMES.has(bare);
}

/**
 * Creates a postToolUse callback that reads auth/auditSnapshot from the active
 * session and publishes tool_result events to the session's event bus.
 */
/**
 * Back-fill `script_proposals.session_id` for a chat-authored proposal. The
 * UPDATE is org-scoped and `session_id IS NULL`-guarded inside
 * attachProposalToSession, so a foreign-org id in the output cannot be claimed.
 * Best-effort: a failure here must not break the tool_result the UI already
 * received. Exported for its unit test.
 *
 * #10384: the org is the PROPOSAL's, resolved within the session's tool reach,
 * not `session.orgId`. propose_script files a proposal under its target
 * device's org, which for a partner-scope session can be any org the session
 * reaches; pinning the update to the session org left every such proposal
 * unattributed. A proposal outside that reach is never claimed.
 */
export async function attachChatProposalToSession(
  session: Pick<ActiveSession, 'orgId' | 'breezeSessionId' | 'toolAuth'>,
  parsedOutput: Record<string, unknown>,
): Promise<void> {
  const proposalId = parsedOutput.proposalId;
  if (typeof proposalId !== 'string' || proposalId.length === 0) return;
  try {
    const orgId = await resolveProposalOrgInReach(proposalId, (id) => session.toolAuth.canAccessOrg(id));
    if (orgId === null) {
      // The id came from this session's own propose_script output, so a
      // proposal that is missing or outside the session's reach is a wiring
      // fault, not a benign retry: keep it distinguishable from the warn below.
      console.error(`[AI-SDK] script proposal ${proposalId} from session ${session.breezeSessionId} is missing or outside the session's reach; not attributed`);
      return;
    }
    const attached = await withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
      () => attachProposalToSession(proposalId, orgId, session.breezeSessionId),
    );
    if (!attached) {
      // Not an error: an idempotent retry of an already-attributed proposal
      // lands here.
      console.warn(`[AI-SDK] script proposal ${proposalId} not attributed to session ${session.breezeSessionId} (already attributed)`);
    }
  } catch (err) {
    console.error('[AI-SDK] Failed to attach script proposal to session:', err instanceof Error ? err.message : err);
    captureException(err, undefined, { service: 'aiAgentSdk', orgId: session.orgId });
  }
}

const FLOW_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Tool Catalog W03 (#5218): chat provenance for a saved flow draft. Same shape
 * as attachChatProposalToSession — the draft_flow handler never sees the
 * Breeze session id, so it is back-filled here from the authenticated session,
 * never from tool input. Best-effort.
 */
export async function attachChatFlowToSession(
  session: Pick<ActiveSession, 'orgId' | 'breezeSessionId'>,
  parsedOutput: Record<string, unknown>,
): Promise<void> {
  if (parsedOutput.saved !== true) return;
  const flowId = (parsedOutput.flow as { id?: unknown } | undefined)?.id;
  if (typeof flowId !== 'string' || !FLOW_ID_RE.test(flowId)) return;
  try {
    const { attachFlowToChatSession } = await import('./flows/service');
    await attachFlowToChatSession(flowId, session.breezeSessionId, session.orgId);
  } catch (err) {
    console.error('[AI-SDK] Failed to attach flow draft to session:', err instanceof Error ? err.message : err);
    captureException(err, undefined, { service: 'aiAgentSdk', orgId: session.orgId });
  }
}

/**
 * Topology M4 Task 3: a tool result inside an investigation turn is model
 * input only. It never reaches SSE or ai_messages (only a fixed progress
 * phase does), and the execution audit row records the call without its
 * site-scoped output — org-level AI analytics are not site-authorized.
 */
/**
 * The stored (immutable) arguments and approval text of a pinned-effect intent
 * (topology M4-D3), or of a device-group run_script whose group the intent
 * resolved and froze (#8600). A read failure yields an EMPTY input and a fixed text —
 * never the model's input — the approval stays bound to the pinned digest
 * server-side either way.
 */
async function loadPinnedApprovalCard(
  orgId: string,
  intentId: string,
  fallbackDescription: string,
): Promise<{ input: Record<string, unknown>; description: string }> {
  const fallback = { input: {}, description: fallbackDescription };
  try {
    const [row] = await withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId] },
      () => db.select({ arguments: actionIntents.arguments, reason: actionIntents.reason })
        .from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1),
    );
    if (!row || !row.arguments || typeof row.arguments !== 'object') {
      console.error('[AI-SDK] Pinned approval effect missing for intent', intentId);
      return fallback;
    }
    return { input: row.arguments as Record<string, unknown>, description: typeof row.reason === 'string' && row.reason ? row.reason : fallback.description };
  } catch (err) {
    console.error('[AI-SDK] Failed to read the pinned approval effect:', err instanceof Error ? err.message : err);
    return fallback;
  }
}

const TOPOLOGY_RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOPOLOGY_RUN_STATES: ReadonlySet<string> = new Set(DIAGNOSTIC_STATES);

/**
 * The accepted run of an approved `diagnose_connectivity` release, reduced to
 * id + state (M4 Task 5) so the Explain panel can follow it through the
 * ordinary site-authorized run route. Anything else — a refusal, an error, a
 * malformed or extra field — publishes nothing.
 */
function approvedTopologyRun(toolName: string, output: string, isError: boolean): { runId: string; state: string } | null {
  if (toolName !== 'diagnose_connectivity' || isError) return null;
  const parsed = safeParseJson(output) as { runId?: unknown; state?: unknown } | null;
  if (!parsed || typeof parsed !== 'object') return null;
  const { runId, state } = parsed;
  if (typeof runId !== 'string' || !TOPOLOGY_RUN_ID.test(runId) || typeof state !== 'string' || !TOPOLOGY_RUN_STATES.has(state)) return null;
  return { runId, state };
}

/**
 * Close the ai_tool_executions row the gate left `executing` for ONE call
 * (#11994): by its id, still `executing`, and bound to this session (#12131).
 * The id comes from an in-memory per-call store, so the filter does not trust
 * it alone. A row already closed (or reaped) matches nothing.
 */
async function closeExecutingLedgerRow(
  session: ActiveSession,
  executionId: string,
  values: Partial<typeof aiToolExecutions.$inferInsert>,
): Promise<unknown> {
  const result = await withDbAccessContext(
    { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
    () =>
      db.update(aiToolExecutions)
        .set(values)
        .where(and(
          eq(aiToolExecutions.id, executionId),
          eq(aiToolExecutions.sessionId, session.breezeSessionId),
          eq(aiToolExecutions.status, 'executing'),
        )),
  );
  // #12421: counted only when this close changed the row (a lost CAS counts nothing).
  if (values.status && affectedRowCount(result) > 0) noteToolCall(values.status);
  return result;
}

/** A topology call's ledger output: the raw tool output is never persisted. */
const TOPOLOGY_WITHHELD_OUTPUT = { topologyInvestigation: true, outputWithheld: true } as const;

/**
 * #12131: the topology early returns in createSessionPostToolUse still close
 * the row the gate left `executing` for this call (an approved
 * `diagnose_connectivity` release leaves one), so the ledger does not show a
 * finished call as running until the stale-execution reaper. Same withheld
 * output as the topology ledger row; never the raw tool output.
 */
async function closeTopologyExecutingRow(session: ActiveSession, toolName: string, executionId: string, isError: boolean, durationMs: number): Promise<void> {
  try {
    await closeExecutingLedgerRow(session, executionId, {
      status: isError ? 'failed' : 'completed',
      toolOutput: TOPOLOGY_WITHHELD_OUTPUT,
      durationMs,
      completedAt: new Date(),
    });
  } catch (err) {
    console.error(`[AI-SDK] Failed to close topology tool execution record for ${toolName}:`, err instanceof Error ? err.message : err);
  }
}

/**
 * #12149: the topology early returns in createSessionPostToolUse still finish
 * the intent this call's release CASed to `executing` (an approved inline
 * `diagnose_connectivity`), with the same executing -> completed|failed CAS
 * the main path uses. Left alone, the stale-execution reaper would later fail
 * a run that succeeded as `execution_lost`, and /approvals would show it red.
 *
 * The result is the withheld marker, never the raw tool output (the topology
 * paths keep that out of every ledger), plus the `{ runId, state }` that
 * `approvedTopologyRun` validates, so the intent still names the run it
 * started. A lost CAS means another writer terminalized it first: reported,
 * never retried.
 */
async function completeTopologyReleasedIntent(
  toolName: string,
  releasedIntent: { intentId: string; orgId: string },
  output: string,
  isError: boolean,
): Promise<void> {
  const { intentId, orgId } = releasedIntent;
  const run = approvedTopologyRun(toolName, output, isError);
  const result: Record<string, unknown> = run ? { ...TOPOLOGY_WITHHELD_OUTPUT, ...run } : { ...TOPOLOGY_WITHHELD_OUTPUT };
  const to = isError ? 'failed' : 'completed';
  try {
    const won = await transitionIntentAndPublish(
      intentId,
      to,
      {
        executedAt: new Date(),
        // Classified from the parsed output (as the main path does); only the
        // stable code is stored, never the output itself.
        ...(isError
          ? {
              errorCode: isCallerRefusalResult(safeParseJson(output))
                ? CALLER_VERIFICATION_REQUIRED_CODE
                : INLINE_TOOL_EXECUTION_FAILED_ERROR_CODE,
              result,
            }
          : { result }),
      },
      orgId,
      isError ? 'intent_failed' : 'intent_completed',
    );
    if (!won) {
      reportLostTerminalCas({ intentId, orgId, toolName, intendedStatus: to, casLabel: 'ai_sdk_topology_inline_completion', executed: true });
    }
  } catch (err) {
    // As on the main path: the CAS shares a transaction with its outbox
    // insert, so a failure leaves the intent `executing` — report, don't just log.
    console.error(`[AI-SDK] Failed to CAS topology action intent to ${to} for ${toolName}:`, intentId, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}

async function topologyPostToolUse(session: ActiveSession, toolName: string, input: Record<string, unknown>, output: string, isError: boolean, durationMs: number, sdkToolUseId: string | undefined, refusalLedgered: boolean, executingRow: { executionId: string } | undefined): Promise<void> {
  session.pendingTurnToolExecutionCount += 1;
  // No tool row is written here, but the call must stop being pending or the
  // dropped-call fallback would misreport it (#7931).
  claimToolUseId(session, toolName, sdkToolUseId);
  session.eventBus.publish({ type: 'topology_progress', phase: 'analyzing' });
  const run = approvedTopologyRun(toolName, output, isError);
  if (run) session.eventBus.publish({ type: 'topology_diagnostic_run', ...run });
  // #10411: the pre hook already wrote this refused call's row.
  if (refusalLedgered) return;
  // #12131: the gate already wrote this call's row (left `executing`); close
  // it rather than writing a second row for the same call.
  if (executingRow) {
    await closeTopologyExecutingRow(session, toolName, executingRow.executionId, isError, durationMs);
    return;
  }
  try {
    await withDbAccessContext(
      { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
      () => db.insert(aiToolExecutions).values({
        sessionId: session.breezeSessionId,
        toolName,
        toolInput: redactSensitiveToolInput(input),
        toolOutput: TOPOLOGY_WITHHELD_OUTPUT,
        status: isError ? 'failed' : 'completed',
        durationMs,
        completedAt: new Date(),
        ...executionDiscoveryStamp(session, toolName, sdkToolUseId),
      }),
    );
    noteToolCall(isError ? 'failed' : 'completed');
  } catch (err) {
    console.error(`[AI-SDK] Failed to save topology tool execution record for ${toolName}:`, err instanceof Error ? err.message : err);
  }
}

export function createSessionPostToolUse(session: ActiveSession): PostToolUseCallback {
  return async (toolName, input, output, isError, durationMs, sealed, handoff, sdkToolUseId) => {
    // #11989: take this call's approval record before any early return, so a
    // call whose audit below writes no approval detail (a refusal echo, a
    // topology turn, a post-hook tier below 2) never leaves it behind.
    const approvalRecord = takeApprovalRecord(session, { toolUseId: sdkToolUseId, input });
    // #11994: likewise this call's own `executing` ledger row and released
    // intent, so neither can be left for (or taken by) a sibling call.
    const executingRow = matchingRecord(executingLedgerRows.take(session, { toolUseId: sdkToolUseId, input }), toolName);
    const releasedIntent = matchingRecord(releasedIntents.take(session, { toolUseId: sdkToolUseId, input }), toolName);
    // #10411: the echo of a refusal whose ledger row the pre hook already
    // wrote — no second row, and no UPDATE of a same-name sibling's row.
    const refusalLedgered = takeLedgeredRefusal(session, toolName, output, isError, sdkToolUseId);
    // A timed-out topology turn (C1): its gate is gone, so a tool that was
    // still in flight must not fall through to the generic path and persist
    // its raw output. It did run, though, so it must stop being pending —
    // otherwise a late SDK echo of its result would reach the dropped-call
    // fallback, which persists that text (#7931).
    if (session.topologyTurnSealed) {
      claimToolUseId(session, toolName, sdkToolUseId);
      // #12131: and its `executing` row closes now, output withheld, rather
      // than waiting for the stale-execution reaper.
      if (executingRow) await closeTopologyExecutingRow(session, toolName, executingRow.executionId, isError, durationMs);
      // #12149: and so does the intent its release left `executing`.
      if (releasedIntent) await completeTopologyReleasedIntent(toolName, releasedIntent, output, isError);
      return;
    }
    if (session.topologyInvestigation) {
      try {
        await topologyPostToolUse(session, toolName, input, output, isError, durationMs, sdkToolUseId, refusalLedgered, executingRow);
      } finally {
        // The tool ran: its intent terminalizes even if the bookkeeping above threw.
        if (releasedIntent) await completeTopologyReleasedIntent(toolName, releasedIntent, output, isError);
      }
      return;
    }
    // Count this tool call toward the turn's tool_execution_count rollup
    // (consumed by streamingSessionManager's `result` handler) regardless of
    // whether the DB writes below succeed — postToolUse only fires for a tool
    // that actually ran, which is the event the counter tracks.
    session.pendingTurnToolExecutionCount += 1;
    // #10428 (W05): a Wisp turn keeps what its tools did for the turn-end hooks
    // (wisp/turnEnd.ts: the `remember` calls the instruction capture skips).
    if (session.wispGrant && session.currentTurn) {
      recordWispToolOutcome(session.currentTurn, { toolName, input, isError, output });
    }
    // Pair this result with its own tool_use by the id the SDK sent with the
    // call, never by queue position (#7931). Claiming also tells the
    // dropped-call fallback (#3094) this call ran, whichever of this and its
    // content_block_start the processor sees first.
    const toolUseId = claimToolUseId(session, toolName, sdkToolUseId);
    if (!toolUseId) {
      console.warn(`[AI-SDK] postToolUse: no tool_use id for ${toolName} (none from the SDK, no pending call of that name) — tool_result will have no toolUseId`);
    }
    const safeOutput = compactToolResultForChat(toolName, output);
    const parsedOutput = safeParseJson(safeOutput);
    const sessionId = session.breezeSessionId;
    // Canonical session org (always set) — `auth.orgId` is null for partner-
    // scope logins, which left tool audit rows without an org attribution.
    const orgId = session.orgId;
    // W5 PR C (#5220): a flow tool is not in the core registry (the
    // classifier would answer tier 4); its tier is the one the pre hook GATED
    // the call on, and an ungated flow call is treated as Tier 3.
    const guardrailCheck: { tier: number } = isFlowToolName(toolName)
      ? { tier: session.flowToolGatedTiers?.get(toolName) ?? 3 }
      // #10384: a run_script proposal is resolved by reach, as in the pre hook.
      // A session-org lookup would answer `proposal_not_found` for a proposal
      // in another org, which checkGuardrails fails closed to tier 4, and the
      // audit event below would record a tier-4 call that ran at tier 3. Only
      // `.tier` is read here, for a call the pre hook already gated under the
      // narrowed per-call reach, so the session tool auth is enough.
      : checkGuardrails(toolName, input, chatGuardrailContext(
        session,
        toolName === 'run_script'
          ? (await loadProposalGuardrailContextInReach(input, (orgId) => session.toolAuth.canAccessOrg(orgId))).context
          : await loadProposalGuardrailContext(input, session.orgId),
        // Both consents: the pre hook already decided this exact call, and only the tier is read here.
        { unattendedReads: unattendedReadInputs.has(input), unattendedEventLogs: unattendedReadInputs.has(input) },
      ));

    // Script-builder "apply" tools deliver their payload (code / metadata) to
    // the editor via this SSE tool_result event, NOT the chat transcript.
    // compactToolResultForChat strips the script body for LLM-context/security
    // reasons (#568), which also emptied the event the editor reads — so the
    // assistant could no longer insert into the page. Re-attach the raw `input`
    // for the UI only; `parsedOutput` (persisted row + LLM content) stays
    // compacted. The editor reads these fields in scriptAiStore.
    const uiOutput =
      !isError && isScriptApplyTool(toolName) && input && typeof input === 'object'
        ? { ...(parsedOutput as Record<string, unknown>), ...(input as Record<string, unknown>) }
        : parsedOutput;

    // 1. Emit SSE events FIRST — these are synchronous and must not be blocked by DB writes.
    //    This ensures the UI always receives tool results even if persistence fails.
    session.eventBus.publish({
      type: 'tool_result',
      toolUseId: toolUseId ?? '',
      output: uiOutput,
      isError,
      // Server-asserted, from the gate's own decision — NOT read back out of
      // `uiOutput` (#5107). `output.status` carries the same value for the
      // model and for replayed history rows, but the tool owns that payload,
      // so a client that trusted the shape alone would let any tool repaint
      // its own failure as an approved, in-flight action.
      ...(handoff ? { handoff } : {}),
    });

    // 1b. Plan step SSE events (also synchronous, emit before DB writes)
    if (session.activePlanId) {
      const planStepIdx = session.currentPlanStepIndex - 1;
      if (planStepIdx >= 0) {
        session.eventBus.publish({
          type: 'plan_step_complete',
          planId: session.activePlanId,
          stepIndex: planStepIdx,
          toolName,
          isError,
        });
      }

      const effectiveMode = session.isPaused ? 'per_step' : session.approvalMode;
      if (effectiveMode === 'hybrid_plan' && planStepIdx >= 0) {
        if (parsedOutput.imageBase64 && typeof parsedOutput.imageBase64 === 'string') {
          session.eventBus.publish({
            type: 'plan_screenshot',
            planId: session.activePlanId,
            stepIndex: planStepIdx,
            imageBase64: parsedOutput.imageBase64 as string,
          });
        }
      }
    }

    // 2. Persist to DB — best-effort with individual error handling.
    //    If any write fails, we warn but don't block the conversation.
    let persistenceError = false;

    // 2-pre. Chat attribution for an AI script proposal. The propose_script
    // handler receives `(input, auth)` and never the Breeze session id, so the
    // row is inserted with session_id NULL and back-filled here, org-scoped,
    // once the output carries the proposal id (roadmap reconciliation).
    if (toolName === 'propose_script' && !isError) {
      await attachChatProposalToSession(session, parsedOutput);
    }
    if (toolName === 'draft_flow' && !isError) {
      await attachChatFlowToSession(session, parsedOutput);
    }

    // 2a. Save tool_result to aiMessages
    try {
      await withDbAccessContext(
        { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
        () =>
          db.insert(aiMessages).values({
            sessionId,
            role: 'tool_result',
            toolName,
            toolOutput: parsedOutput,
            toolUseId: toolUseId ?? null,
          })
      );
    } catch (err) {
      persistenceError = true;
      console.error(`[AI-SDK] Failed to save tool_result message for ${toolName}:`, err instanceof Error ? err.message : err);
    }

    // 2b. Create/update aiToolExecutions record
    //
    // delegantToolCallId correlates this row to Delegant's own audit ledger.
    // Secret-bearing tools (m365_reset_password) no longer emit it inside
    // parsedOutput's JSON — the handler returns prose llmText and the id
    // travels in the sealed carrier's `meta` instead (sealToolSecrets folds
    // `meta` into `sealedResult`). Fall back to that sealed blob so the
    // column is still populated for those tools; parsedOutput.delegantToolCallId
    // remains the source of truth for every other tool that still emits it
    // as JSON.
    const delegantToolCallId =
      typeof parsedOutput.delegantToolCallId === 'string'
        ? parsedOutput.delegantToolCallId
        : (typeof sealed?.sealedResult.delegantToolCallId === 'string'
          ? sealed.sealedResult.delegantToolCallId
          : undefined);
    if (refusalLedgered) {
      // #10411: the pre hook wrote this refused call's one row.
    } else if (guardrailCheck.tier < 2 && !executingRow) {
      try {
        await withDbAccessContext(
          { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
          () =>
            db.insert(aiToolExecutions).values({
              sessionId,
              toolName,
              toolInput: redactSensitiveToolInput(input),
              toolOutput: parsedOutput,
              status: isError ? 'failed' : 'completed',
              errorMessage: isError ? (typeof parsedOutput.error === 'string' ? parsedOutput.error : safeOutput.slice(0, 1000)) : undefined,
              delegantToolCallId,
              durationMs,
              completedAt: new Date(),
              ...executionDiscoveryStamp(session, toolName, sdkToolUseId),
            })
        );
        noteToolCall(isError ? 'failed' : 'completed');
      } catch (err) {
        persistenceError = true;
        console.error(`[AI-SDK] Failed to save tool execution record for ${toolName}:`, err instanceof Error ? err.message : err);
      }
    } else {
      // #11994: close the row the gate left `executing` for THIS call, by id.
      // A call the gate recorded no row for (the echo of a refused call, whose
      // row the gate already closed) has nothing to close here — matching by
      // session + tool name instead wrote that echo, or the first sibling
      // output to arrive, into another call's row.
      if (executingRow) {
        try {
          await closeExecutingLedgerRow(session, executingRow.executionId, {
            status: isError ? 'failed' : 'completed',
            toolOutput: parsedOutput,
            errorMessage: isError ? (typeof parsedOutput.error === 'string' ? parsedOutput.error : safeOutput.slice(0, 1000)) : undefined,
            delegantToolCallId,
            durationMs,
            completedAt: new Date(),
          });
        } catch (err) {
          persistenceError = true;
          console.error(`[AI-SDK] Failed to update approval execution record for ${toolName}:`, err instanceof Error ? err.message : err);
        }
      }

      // 2b-i. Complete the durable intent this inline execution won the
      // approved -> executing release CAS for (createSessionPreToolUse, T3
      // block). This is the "real completion hook" the design calls for
      // (spec §6.1): the intent must reflect ACTUAL completion, not just
      // authorization to run — CASing it to completed the moment inline
      // execution is authorized would be wrong, since the tool hasn't run
      // yet at that point. A lost CAS here just means a reaper or the worker
      // already terminalized the intent first; nothing more to do.
      // #11994: the intent THIS call released (releasedIntents), never a
      // sibling's — a per-session slot let any tier>=2 call that finished
      // first complete another call's intent with its own output.
      const pendingIntentId = sealed?.intentId ?? releasedIntent?.intentId;
      // #10384: the intent's own org (a cross-org run_script proposal's intent
      // lives in the proposal's org), recorded when the pre hook won the
      // release. A sealed id the record does not hold falls back to the session
      // org: `sealed` comes only from secret-bearing tools, never run_script,
      // and every chat intent other than a cross-org proposal run lives there.
      const pendingIntentOrgId = releasedIntent && releasedIntent.intentId === pendingIntentId ? releasedIntent.orgId : session.orgId;
      if (pendingIntentId) {
        // Secret-bearing tools (Task 1/5) hand back a `sealed` result whose
        // credential is already v3/AAD-sealed for action_intents.result — that
        // MUST be what gets persisted, never the plaintext-bearing parsedOutput
        // the model saw. Non-secret tier-3 tools have no `sealed` and keep
        // persisting parsedOutput as before.
        const intentResult: Record<string, unknown> = sealed
          ? sealed.sealedResult
          : (parsedOutput as Record<string, unknown>);

        // Parity with the worker's MAX_RESULT_BYTES re-check (spec §6.3):
        // ciphertext is larger than plaintext, so the cap must be applied
        // AFTER sealing. Mirrors intentReleaseWorker.ts's warn: dropping a
        // sealed credential for size reasons must leave a forensic trail —
        // the operator was already told "credential available for one-time
        // reveal" and this is the only copy of an irreversibly-reset
        // password, so silently discarding it with no signal is worse than
        // the truncation itself.
        let sizedResult: Record<string, unknown>;
        if (Buffer.byteLength(JSON.stringify(intentResult), 'utf8') > MAX_INLINE_RESULT_BYTES) {
          if (TEMP_PASSWORD_ENC_KEY in intentResult) {
            console.warn(`[AI-SDK] Dropping sealed credential for intent ${pendingIntentId} — result exceeded the size cap`);
          }
          sizedResult = { truncated: true };
        } else {
          sizedResult = intentResult;
        }

        // Post-condition guard (Task 1) on the value actually about to be
        // persisted. If it trips, a plaintext credential almost reached
        // action_intents.result — confidentiality is preserved either way
        // (we refuse to write it), but this must not be a silent abort:
        // mirror the durable worker's failOnPlaintextSecretGuard
        // (jobs/intentReleaseWorker.ts) — log, captureException, and CAS the
        // intent straight to failed with the SAME error_code the worker uses
        // (queryable together) and NO `result` field (the guarded value must
        // never reach the result column). Unlike the worker (which returns
        // immediately after), this function keeps going afterward so steps
        // 2c-2e below (session auto-flag, plan completion, audit event)
        // still run for this postToolUse call instead of being silently
        // skipped by an uncaught throw.
        let plaintextGuardTripped = false;
        try {
          assertNoPlaintextSecret(toolName, sizedResult);
        } catch (err) {
          console.error(
            `[AI-SDK] plaintext-secret guard tripped for intent ${pendingIntentId} — refusing to persist:`,
            err,
          );
          captureException(err instanceof Error ? err : new Error(String(err)));
          plaintextGuardTripped = true;
          try {
            const guardCasWon = await transitionIntentAndPublish(
              pendingIntentId,
              'failed',
              { executedAt: new Date(), errorCode: SECRET_SEAL_INVARIANT_VIOLATED_ERROR_CODE },
              pendingIntentOrgId,
              'intent_failed',
            );
            if (!guardCasWon) {
              // The tool ALREADY ran (this is postToolUse) and the credential
              // it produced is being refused persistence — losing the CAS on
              // top of that means the intent records neither the execution nor
              // the guard trip. Loudest possible case for the marker.
              reportLostTerminalCas({
                intentId: pendingIntentId,
                orgId: pendingIntentOrgId,
                toolName,
                intendedStatus: 'failed',
                casLabel: 'ai_sdk_inline_plaintext_guard',
                executed: true,
              });
            }
          } catch (transitionErr) {
            // #5205 W05 (#5210): the CAS is now coupled to a constraint-
            // guarded intentOutbox insert in the SAME transaction — a
            // failure here rolls the CAS back too, stranding the intent
            // `executing`. Report, don't just log.
            console.error(
              `[AI-SDK] Failed to CAS action intent to failed after plaintext-secret guard for ${toolName}:`,
              pendingIntentId,
              transitionErr,
            );
            captureException(transitionErr instanceof Error ? transitionErr : new Error(String(transitionErr)));
          }
        }

        if (!plaintextGuardTripped) {
          try {
            const completionCasWon = await transitionIntentAndPublish(
              pendingIntentId,
              isError ? 'failed' : 'completed',
              {
                executedAt: new Date(),
                // error_code is always the stable short code (matches the
                // release worker's vocabulary); the raw tool error text is
                // unbounded free-form and belongs in `result`, not `error_code`.
                ...(isError
                  ? {
                      // A handler-thrown caller refusal (the backend dispatch
                      // guard) arrives here as the adapter's refusal object.
                      errorCode: isCallerRefusalResult(sizedResult)
                        ? CALLER_VERIFICATION_REQUIRED_CODE
                        : INLINE_TOOL_EXECUTION_FAILED_ERROR_CODE,
                      result: sizedResult,
                    }
                  : { result: sizedResult }),
              },
              pendingIntentOrgId,
              isError ? 'intent_failed' : 'intent_completed',
            );
            if (!completionCasWon) {
              // #5232: the primary inline-execution completion write. The tool
              // ran and had its real-world side effect; losing this CAS means
              // the result it produced is recorded nowhere on the intent.
              // Never retried — the winner owns the intent, and re-running
              // would double-execute the side effect.
              reportLostTerminalCas({
                intentId: pendingIntentId,
                orgId: pendingIntentOrgId,
                toolName,
                intendedStatus: isError ? 'failed' : 'completed',
                casLabel: 'ai_sdk_inline_completion',
                executed: true,
              });
            }
          } catch (err) {
            // #5205 W05 (#5210): this is the primary inline-execution
            // completion write — every non-durable-release tier-3 tool call
            // ends here. The CAS is now coupled to a constraint-guarded
            // intentOutbox insert in the SAME transaction, so a failure here
            // rolls the CAS back too and would otherwise strand the intent
            // `executing` with no signal beyond a console line.
            console.error(`[AI-SDK] Failed to CAS action intent to ${isError ? 'failed' : 'completed'} for ${toolName}:`, pendingIntentId, err);
            captureException(err instanceof Error ? err : new Error(String(err)));
          }
        }
      }
    }

    // 2c. Auto-flag session on tool failure (first failure only). A
    // correctable input refusal is held until the turn ends and dropped if the
    // model's next call to the same tool succeeds (#11968, aiSessionAutoFlag.ts).
    await recordToolOutcomeForAutoFlag(session, toolName, {
      isError,
      errorCode: parsedOutput.error,
      errorMsg: (typeof parsedOutput.error === 'string' ? parsedOutput.error : safeOutput).slice(0, 500),
    });

    // 2d. Plan completion DB update
    if (session.activePlanId && session.currentPlanStepIndex >= session.approvedPlanSteps.size) {
      const planId = session.activePlanId;
      try {
        await withDbAccessContext(
          { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
          () =>
            db.update(aiActionPlans)
              .set({ status: 'completed', completedAt: new Date() })
              .where(eq(aiActionPlans.id, planId))
        );
      } catch (err) {
        persistenceError = true;
        console.error('[AI-SDK] Failed to mark plan as completed:', planId, err instanceof Error ? err.message : err);
      }

      session.eventBus.publish({
        type: 'plan_complete',
        planId,
        status: 'completed',
      });

      session.activePlanId = null;
      session.approvedPlanSteps.clear();
      session.planApproval = null;
      session.currentPlanStepIndex = 0;
    }

    // 2e. Write audit event (fire-and-forget, non-blocking)
    //
    // An approval handoff (#5107) is neither success nor failure: the tool did
    // not fail here, but it also did not run here — the durable worker owns the
    // execution and writes the intent's own terminal record.
    //
    // `result` defaults to 'success' when omitted (auditEvents.ts), so simply
    // flipping isError to false would have made anyone auditing "did the
    // restart happen?" read `ai.tool.manage_services` as SUCCEEDED. Use
    // 'dispatched' — the enum value that already exists for exactly this
    // "handed to another execution path, outcome not yet known" case
    // (AUDIT_RESULTS, and commandQueue.ts's enqueue-time rows). It is the
    // indexed column real audit queries filter on; `details.toolOutcome`
    // is the queryable-by-JSON detail, not a substitute for it.
    //
    // `handoff` comes from the pre-tool-use gate, NOT from `parsedOutput`:
    // stamping this off the tool's own JSON would let a tool forge its own
    // "routine authorized hand-off" audit row.
    const handoffStatus = handoff;
    if (session.auditSnapshot) {
      // A refused call is recorded here too, with its arguments, so it takes the same owner.
      const owner = await resolveAiRecordOwner({
        auth: session.toolAuth ?? session.auth, toolName, input, provenOrgId: releasedIntent?.targetOrgId,
      });
      writeAuditEvent(requestLikeFromSnapshot(session.auditSnapshot), {
        ...owner,
        action: `ai.tool.${toolName}`,
        resourceType: 'ai_session',
        resourceId: sessionId,
        actorId: session.auth.user.id,
        actorEmail: session.auth.user.email,
        initiatedBy: 'ai',
        ...(isError
          ? {
              result: 'failure' as const,
              // `message` is the handoff payload's field — #6022's
              // `approved_failed` carries the worker's reason there, not in
              // `error` — so read it before falling back to the raw output.
              errorMessage:
                typeof parsedOutput.error === 'string'
                  ? parsedOutput.error
                  : typeof parsedOutput.message === 'string'
                    ? parsedOutput.message
                    : safeOutput.slice(0, 500),
            }
          : handoffStatus
            ? { result: 'dispatched' as const }
            : {}),
        details: {
          sessionId,
          // #6268: per-tool input summary (ioc_hunt IOC values never reach audit_logs).
          toolInput: summarizeToolInputForAudit(toolName, input),
          durationMs,
          tier: guardrailCheck.tier,
          ...(handoffStatus ? { toolOutcome: handoffStatus } : {}),
          // `approved` is true only when this specific call was explicitly
          // decided (human approver / PAM / an approved plan step);
          // `approvalMethod` records the concrete path. Auto-executions
          // (auto_approve mode, #3130 read-only Tier 2) report approved: false
          // — before #3130 this hard-coded `approved: true` for every
          // tier>=2 execution, which misrepresented auto-approved calls.
          ...(guardrailCheck.tier >= 2 ? approvalAuditDetails(approvalRecord, toolName) : {}),
        },
      });
    }

    // 3. Warn UI if any DB persistence failed
    if (persistenceError) {
      session.eventBus.publish({
        type: 'warning',
        message: 'Some tool execution data may not have been saved.',
        context: `tool: ${toolName}`,
      });
    }
  };
}

// ============================================
// Plan Step Matching
// ============================================

/**
 * Canonical (stable-key-ordered) serialization used to deep-compare an approved
 * plan step's input against the input the model is about to execute. Object keys
 * are sorted so that key ordering / whitespace can't mask a real argument change.
 * Mirrors the `stableStringify` helper in `routes/agents/changes.ts`.
 */
function canonicalStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((a, b) => a.localeCompare(b));
    const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(record[key])}`);
    return `{${entries.join(',')}}`;
  }

  return JSON.stringify(String(value));
}

/**
 * Check if the current tool call matches the next expected step in an approved plan.
 *
 * SECURITY (TOCTOU / arg-tampering, fail-closed): the executing tool call must
 * match the approved step by toolName (exact) AND by a canonical deep-equality of
 * the FULL input object. A previous version only compared a hardcoded subset of
 * "key fields" and only when both sides defined them — that let a high-impact call
 * run under a stale approval after its arguments (target/command/scope, or any
 * field outside the subset) had been mutated, or by omitting a key field entirely.
 * Any divergence now returns `matches: false`, so the caller falls through to the
 * per-step approval flow and a fresh approval is required.
 */
function matchPlanStep(
  session: ActiveSession,
  toolName: string,
  input: Record<string, unknown>,
): { matches: boolean; stepIndex: number } {
  const idx = session.currentPlanStepIndex;
  const step = session.approvedPlanSteps.get(idx);

  if (!step) return { matches: false, stepIndex: idx };
  if (step.toolName !== toolName) return { matches: false, stepIndex: idx };

  // Require the executing arguments to match the approved step's arguments
  // exactly (canonical, key-order-independent deep equality). Any added,
  // removed, or changed field is a deviation that requires re-approval.
  if (canonicalStringify(step.input) !== canonicalStringify(input)) {
    return { matches: false, stepIndex: idx };
  }

  return { matches: true, stepIndex: idx };
}

// ============================================
// Plan Abort
// ============================================

/**
 * Abort the active plan for a session. Updates DB status to 'aborted',
 * emits plan_complete event, and clears session plan state.
 *
 * If the plan is still waiting for approval, the pending approval is settled
 * as rejected FIRST, synchronously and before any await (#7085). Otherwise
 * the `waitForPlanApproval` resolver stays live on the session and a later
 * `POST /ai/sessions/:id/approve-plan` resolves it with `true` — and the agent
 * runs the plan the user aborted (or paused). Doing it before the DB write
 * also closes the window where an approve lands while the abort write is
 * still in flight.
 */
export async function abortActivePlan(session: ActiveSession): Promise<boolean> {
  const resolver = session.planApprovalResolver;
  if (resolver) {
    session.planApprovalResolver = null;
    resolver(false);
  }

  const planId = session.activePlanId;
  if (!planId) return false;

  // Update DB
  try {
    await withDbAccessContext(
      { scope: 'organization', orgId: session.orgId, accessibleOrgIds: [session.orgId] },
      () =>
        db.update(aiActionPlans)
          .set({ status: 'aborted', completedAt: new Date() })
          .where(eq(aiActionPlans.id, planId))
    );
  } catch (err) {
    console.error('[AI-SDK] Failed to abort plan in DB:', planId, err);
    captureException(err);
    // Still proceed with abort — safety takes priority over DB consistency
  }

  // Emit plan_complete event
  session.eventBus.publish({
    type: 'plan_complete',
    planId,
    status: 'aborted',
  });

  // Clear session plan state
  session.activePlanId = null;
  session.approvedPlanSteps.clear();
  session.planApproval = null;
  session.currentPlanStepIndex = 0;

  return true;
}

// ============================================
// Utility
// ============================================

export function safeParseJson(str: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(str);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw: str };
  }
}
