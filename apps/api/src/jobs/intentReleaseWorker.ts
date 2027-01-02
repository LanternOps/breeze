import { Job, Worker } from 'bullmq';
import { ticketReplyHoldErrorCode } from '../services/ticketReply/releaseErrorCode';
import {
  isWispWatchableOpKey,
  parseSweepTriggerKey,
  parseWispWithdrawnErrorCode,
  WISP_NOT_DELIVERED_ERROR_CODE,
  type AiAgentRecipients,
  type WispDispatchDisposition,
} from '@breeze/shared';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { actionIntents, type ActionIntent, type ActionIntentStatus } from '../db/schema/actionIntents';
import { aiAgentRuns, aiAgents } from '../db/schema/aiAgents';
import { approvalRequests } from '../db/schema/approvals';
import { devices } from '../db/schema/devices';
import { organizationUsers } from '../db/schema/users';
import { getBullMQConnection } from '../services/redis';
import { featureWorkerName } from '../services/serverFeatureNames';
import { ACTION_INTENTS_QUEUE_NAME } from './actionIntentsQueue';
import { isToolMaturityHidden, toolMaturityFeature } from '../services/aiToolEnvGates';
import { captureException } from '../services/sentry';
import {
  claimTaskLinkedIntentForDispatch,
  revertTaskLinkedDispatchClaim,
} from '../services/aiOperator/dispatchClaim';
import {
  isTaskLinkedIntent,
  markOperationDispatchFailed,
  recordOperationExecutionRef,
  recordOperationResult,
  type OperationResultState,
} from '../services/aiOperator/operationService';
import { publishIntentTerminalOutbox } from '../services/aiOperator/taskOutbox';
import { writeAuditEvent, requestLikeFromSnapshot } from '../services/auditEvents';
import { recordActionIntentEvent, recordActionIntentMetric } from '../services/actionIntents/metrics';
import { createNotification } from '../services/userNotifications';
import { resolveRecipientUserIds } from '../services/aiAgents/recipients';
import { transitionIntent, type ActionIntentTransitionPatch } from '../services/actionIntents/intentService';
import { buildActionLabel } from '../services/actionIntents/actionLabel';
import { isMcpOriginIntent } from '../services/mcpIntentEligibility';
import { stripPageResumeJson } from '../services/aiToolPageResume';
import { beginMcpReleaseLifecycle, writeMcpIntentOutcomeAudit, type McpReleaseLifecycle } from '../services/mcpTier3Lifecycle';
import {
  beginOperatorReleaseLedger,
  isOperatorOriginIntent,
  type OperatorReleaseLedger,
  type OperatorReleaseOutcome,
} from '../services/aiOperator/operatorReleaseLedger';
import { canonicalPolicyKey } from '../services/actionIntents/canonicalPolicyKey';
import { classifyWispDisposition, type WispDispositionEvidence } from '../services/actionIntents/wispDisposition';
import { wispOperationLockKey } from '../services/wisp/effectIdentity';
import { decideWispRestartRelease, readNewestServiceSample } from '../services/wisp/serviceChecks';
import type { DeviceCommandReport } from '../services/commandQueue';
import { mergeDeviceCommandReports } from '../services/deviceCommandReports';
import { insertOpEvidence, intentEvidenceSourceId } from '../services/aiAgents/opEvidence';
import { createIntentFixWatchRow, createSweepFixWatchRow } from '../services/aiAgents/fixWatch';
import { isActEligibleSweepKind } from '../services/aiAgents/sweepSubjectProbe';
import {
  demoteSupervisedKey,
  notifyDemotion,
  type NotifyDemotionInput,
} from '../services/aiAgents/supervisedKeyDemote';
import { enqueueFixWatchPhase1 } from './fixWatchWorker';
import { attemptPolicyDecision, PolicyDecisionTransientError } from '../services/actionIntents/policyDecide';
import { decideWispUnattended } from '../services/wisp/unattendedDecision';
import { revalidateApprovedIntentForRelease } from '../services/actionIntents/revalidateRelease';
import {
  callerRefusal,
  callerRefusalFromPayload,
  CALLER_VERIFICATION_REQUIRED_CODE,
  type CallerRefusalPayload,
} from '../services/callerVerification/refusal';
import { buildApproverAuthContextForIntent, buildFlowToolApproverAuthContext } from '../services/actionIntents/actorContext';
import { checkToolPermission } from '../services/aiGuardrails';
import { ensureLaneCheckpointBeforeRelease } from '../services/actionIntents/laneCheckpoint';
import { readAiKillState } from '../services/aiKillState';
import { computeEffectDigestForRelease, hasPinnedDigest } from '../services/actionIntents/effectDigest';
import { requiresPinnedEffectDigest } from '../services/actionIntents/pinnedEffectPolicy';
import type { ToolExecutionContext } from '../services/toolExecutionContext';
import { aiTools, executeTool, requiresLiveSession, toolManagesDbContext } from '../services/aiTools';
import { executeTenantToolDetailed } from '../services/toolSources/execute';
import { claimFlowLinkedIntentForDispatch } from '../services/flows/intentClaim';
import { releaseFlowToolIntent } from '../services/flows/flowToolRelease';
import { isFlowBuiltinIntent } from '../services/flows/builtins/intentKind';
import { executeReleasedFlowBuiltin, FlowBuiltinNotRunError } from '../services/flows/builtins/release';
import { withFlowExecutionContext, type FlowExecutionFrame } from '../services/flows/flowExecutionContext';
import { withAuthDbAccessContext } from '../middleware/auth';
import { isTopologyAiToolName, withTopologyReleasePreconditions } from '../services/topology/aiToolGate';
import { compactToolResultForChat } from '../services/aiToolOutput';
import { isSecretBearingTool } from '../services/actionIntents/secretBearingTools';
import { getToolTimeout, withToolTimeout } from '../services/toolTimeouts';
import {
  isHeadlessGoogleTool,
  executeGoogleToolHeadless,
  executeGoogleSecretToolHeadless,
  GOOGLE_HEADLESS_SECRET_ACTIONS,
  GoogleConnectionUnavailableError,
} from '../services/googleToolsHeadless';
import {
  isHeadlessM365Tool,
  executeM365ToolHeadless,
  M365ConnectionUnavailableError,
} from '../services/m365ToolsHeadless';
import { sealActionResultSecrets, TEMP_PASSWORD_ENC_KEY } from '../services/actionIntents/resultSecrets';
import {
  sealToolSecrets,
  assertNoPlaintextSecret,
  SECRET_SEAL_INVARIANT_VIOLATED_ERROR_CODE,
  MAX_RESULT_BYTES,
  type SecretToolResult,
} from '../services/actionIntents/secretBearingTools';
import { attachWorkerObservability, type WorkerFailureClassification } from './workerObservability';
import { releaseArgumentsForStoredIntent } from './intentReleaseLegacyArgs';

/**
 * Durable release worker (spec
 * docs/superpowers/specs/ai-mcp/2026-07-18-action-intents-approval-layer-design.md
 * §5 / §10.3 / §8) — consumes `intent_approved` jobs off the `action-intents`
 * BullMQ queue (populated by `jobs/intentOutboxPublisher.ts`) and, for each,
 * re-validates the approval is still good and RE-EXECUTES the tool through a
 * freshly rebuilt actor identity.
 *
 * SECURITY-CRITICAL trust boundary: a reconstructed identity is about to
 * execute a real, privileged Tier-3 action on behalf of a decision made
 * possibly minutes to (for `mcp_api` intents) a day earlier. Every step below
 * is fail-closed — any doubt CASes the intent straight to `failed` with a
 * categorized `error_code` and skips execution entirely. Never a silent
 * no-op, never a downgrade to "execute anyway."
 *
 * Job data: `{ intentId, eventType }`. `eventType === 'intent_approved'` is
 * the release trigger; `intent_created` is the wave 5 Part B (#3827)
 * policy-decide recovery hook (NOT flag-gated at this call site —
 * `attemptPolicyDecision` itself is the single source of truth for flag-off
 * inertness, see its own header); anything else is acknowledged as a no-op.
 *
 * CAS-idempotent by construction: the `approved -> executing` transition at
 * step 1 is a single-use release guard (mirrors the PAM `actuating` pattern).
 * A duplicate delivery of the same job (BullMQ jobId dedupe normally
 * prevents this, but retries happen) finds the intent already
 * `executing`/terminal, the CAS returns zero rows, and the handler exits
 * without calling `executeTool` a second time.
 */

// MAX_RESULT_BYTES (spec §5 step 4) is imported from secretBearingTools.ts,
// shared with the inline (chat-session) completion path in aiAgentSdk.ts, so
// the two paths that persist to the same action_intents.result column
// cannot drift apart on the size cap.

type IntentReleaseJobData = { intentId: string; eventType: string };

let releaseWorker: Worker<IntentReleaseJobData> | null = null;

/**
 * Minimal, dependency-free equivalent of `aiAgentSdk.ts`'s `safeParseJson`:
 * normalizes a tool's raw string result into a JSON object suitable for the
 * `action_intents.result` jsonb column. Deliberately NOT imported from
 * `aiAgentSdk.ts` — that module pulls in the entire chat-session dependency
 * graph (streaming session manager, cost tracker, M365 helpers, ...), which
 * has no business being a transitive dependency of the release worker for
 * the sake of one pure formatting helper. Same fallback shape as the chat
 * SDK's normalization (`{ value }` for non-object JSON, `{ raw }` for
 * non-JSON text) so a stored intent result and a stored ai_tool_executions
 * result look the same to anything reading either.
 */
function normalizeToolResult(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw };
  }
}

/**
 * #5205 W04 (#5209), baseline §2.5: pulls the typed execution reference out of
 * a tool result. `manage_services` returns `JSON.stringify(CommandResult)`
 * verbatim (aiToolsScripts.ts, the `manage_services` handler), and
 * `CommandResult.commandId` IS the `device_commands` row id, attached by
 * `executeCommand` "once a command row exists (success or failure)"
 * (commandQueue.ts:76-83). Nothing has to be threaded through: the id is
 * already in the result the release worker holds.
 *
 * `commandId` is OPTIONAL and absent on failures that happen before the row is
 * created (device missing/offline, insert failure), so a null return is a real,
 * expected case — a refusal with no reference — not a parse bug.
 *
 * Deliberately shape-based rather than keyed off the tool name: any tool whose
 * result carries a `commandId` is dispatching a device command, and hard-coding
 * `manage_services` here would silently stop capturing references the day a
 * second device-command tool joins the slice.
 */
function executionRefFromToolResult(
  result: Record<string, unknown>,
): { kind: 'device_command'; id: string } | null {
  const commandId = result.commandId;
  return typeof commandId === 'string' && UUID_RE.test(commandId)
    ? { kind: 'device_command', id: commandId }
    : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Writes the execution reference and the bounded result onto a task-linked
 * intent's operation row. A no-op for a legacy intent. Never throws: it runs
 * after the tool already had its real-world effect, so a bookkeeping failure
 * must not fail an action that already happened (see `recordOperationResult`).
 *
 * The reference is attached first and separately: it is what makes an UNKNOWN
 * effect reconcilable at all, so it must land even if the result write is later
 * out-ranked or the process dies between the two.
 */
async function persistTaskOperationOutcome(
  intent: ActionIntent,
  result: Record<string, unknown>,
  isError: boolean,
): Promise<void> {
  if (!isTaskLinkedIntent(intent)) return;
  const ref = executionRefFromToolResult(result);
  if (ref) await recordOperationExecutionRef(intent.id, ref);
  await recordOperationResult({
    intentId: intent.id,
    resultState: operationResultStateFromToolResult(result, isError),
    result,
    executionRef: ref,
  });
}

/**
 * Maps a tool result onto an operation `result_state`.
 *
 * `CommandResult.status` is `'completed' | 'failed' | 'timeout'`
 * (commandQueue.ts:67-84). **`timeout` becomes `unknown`, never `failed`** —
 * that is the single most important mapping in this file. The tool waits 30 s
 * while the device command itself reaps at 5 min (baseline §2.6), so between
 * those two clocks a `timeout` means "the effect may still be landing", and
 * `commandAcceptsAgentResultCondition` deliberately keeps the device row open
 * to a genuine late agent result. Recording `failed` there would assert a
 * non-effect the system cannot prove, which §7.3 forbids.
 *
 * `isError` is the caller's own returned-error detection, which is a real
 * failure of the tool call itself.
 */
function operationResultStateFromToolResult(
  result: Record<string, unknown>,
  isError: boolean,
): Exclude<OperationResultState, 'pending'> {
  if (result.status === 'timeout') return 'unknown';
  if (isError || result.status === 'failed') return 'failed';
  if (result.status === 'completed') return 'succeeded';
  // No recognisable device-command status (a non-command tool, or a truncated
  // result): the call returned without error, so the dispatch succeeded, but
  // say nothing stronger than that.
  return isError ? 'failed' : 'succeeded';
}

/**
 * Wave-5A review fix (#3827): CAS `executing -> approved` (undoing the claim
 * `releaseApprovedIntent` took at step 1) instead of `failIntent`'s
 * `executing -> failed`. `agentReleaseAuthority.ts`'s 'kill_switch_engaged'
 * errorCode is deliberately distinct from 'agent_policy_denied' for exactly
 * this reason: a kill-derived denial (a real DB kill-switch flip, or the
 * fail-closed synthetic state a transient DB read failure produces) must
 * never terminally fail an already-human-approved intent. Leaving the row
 * `approved` means it stays claimable by the next `intent_approved` job
 * delivery/retry, and — if nothing ever releases it — is reaped into
 * `expired` by `jobs/intentExpiryReaper.ts` once its `release_by` lease
 * passes, same as any other still-`approved` intent. That is a normal,
 * non-destructive terminal state, unlike `failed`.
 *
 * Lost CAS (`won === false`) mirrors `failIntent`'s own race handling: some
 * other delivery already moved this row (e.g. the stale-executing reaper
 * already reaped it to `failed:execution_lost`) — nothing further to do.
 *
 * Wisp W02 generalised this from the kill switch alone: `grant_inactive` (the
 * run's delegation grant is paused, its grantor lost standing, or Wisp is off)
 * is recoverable the same way — the row stays claimable by a later delivery,
 * else the lease reaper expires it. `grant_ceiling_unavailable` (the evaluator
 * itself failed) pauses too, rather than stranding the claim in `executing`.
 * `grant_ended` (revoked / expired) and a ceiling VIOLATION are not in this
 * set: they are terminal, like every other structural denial.
 */
const PAUSABLE_RELEASE_CODES: ReadonlySet<string> = new Set(['kill_switch_engaged', 'grant_inactive', 'grant_ceiling_unavailable']);

async function pauseIntentForRecoverableDenial(
  intent: ActionIntent,
  code: string,
  details?: Record<string, unknown>,
): Promise<void> {
  // #5205 W04 (#5209), spec §7.3: for a task-linked intent the reversal also
  // puts the operation back to `reserved`, in the SAME transaction. Leaving it
  // `dispatched` would tell the reconciler an effect is in flight when the
  // claim was explicitly undone and the intent is claimable again.
  //
  // #12956 W02 (wave map C7 "Guard"): the reversal also clears the claim time
  // the claim stamped. Nothing was sent, and the next claim stamps its own; a
  // row that is later expired or cancelled from `approved` then reads as never
  // claimed, so it does not hold its effect against the next proposal. The
  // lifecycle trigger allows this only in system scope on a non-terminal row,
  // which is what this CAS is.
  const won = isTaskLinkedIntent(intent)
    ? await revertTaskLinkedDispatchClaim(intent.id, code)
    : await transitionIntent(intent.id, 'executing', 'approved', { executionStartedAt: null });
  if (!won) return;
  const message = code === 'kill_switch_engaged'
    ? `[IntentReleaseWorker] intent ${intent.id} release paused — kill switch engaged`
    : `[IntentReleaseWorker] intent ${intent.id} release paused — ${code}`;
  console.warn(message, details);
  captureException(new Error(message));
}

/**
 * A tool handler can return successfully (no thrown error) but hand back a JSON
 * body that IS an error — validation failures, device/org access-denied, etc.
 * (`executeTool` returns `JSON.stringify({ error })` for these; see aiTools.ts).
 * The chat SDK's makeHandler (aiAgentSdkTools.ts) flags exactly these as
 * `isError`; the durable release worker MUST apply the SAME detection or a
 * returned error gets recorded as a successful completion (a real audit-integrity
 * bug — e.g. "device access revoked after approval" would read as success).
 * Kept as a local duplicate of the SDK predicate for the same dependency-graph
 * reason `normalizeToolResult` is (avoid dragging the chat-session graph into
 * this worker); the two must stay in lockstep.
 */
function isReturnedToolError(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw);
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      !('success' in parsed) &&
      !('data' in parsed) &&
      !('configured' in parsed)
    );
  } catch {
    return false;
  }
}

/**
 * Writes the `action_intent.executed` audit row + Prometheus counter for a
 * FAILED release (any revalidation stop, or a thrown `executeTool`).
 *
 * Does NOT use `recordActionIntentEvent`: its `ActionIntentOutcome` enum
 * (services/actionIntents/metrics.ts) only treats `rejected` / `expired` /
 * `cancelled` as audit failures (`FAILURE_OUTCOMES`) — there is no "outcome
 * executed, but it failed" member, so recording outcome `'executed'` through
 * that helper would mis-file every release failure as `result: 'success'`.
 * This mirrors the exact fallback `jobs/intentExpiryReaper.ts`'s
 * `reapStaleExecutingIntents` already uses for the same enum gap: write the
 * audit row directly with `result: 'failure'`, then bump the Prometheus
 * counter separately via `recordActionIntentMetric` so `executed` totals
 * still include this path.
 */
function auditReleaseFailure(
  intent: ActionIntent,
  errorCode: string,
  details?: Record<string, unknown>,
): void {
  try {
    writeAuditEvent(requestLikeFromSnapshot({}), {
      orgId: intent.orgId,
      action: 'action_intent.executed',
      resourceType: 'action_intent',
      resourceId: intent.id,
      actorType: 'system',
      actorId: null,
      result: 'failure',
      details: {
        actionName: intent.actionName,
        argumentDigest: intent.argumentDigest,
        source: intent.source,
        errorCode,
        ...details,
      },
    });
    recordActionIntentMetric(intent.source, intent.actionName, 'executed');
  } catch (err) {
    console.error(`[IntentReleaseWorker] Failed to write failure audit for intent ${intent.id}:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}

/**
 * True iff this durable worker cannot release `toolName` because it requires
 * a live chat SSE session (services/aiTools.ts's requiresLiveSession) and has
 * no headless Google/M365 dispatch path (googleToolsHeadless.ts /
 * m365ToolsHeadless.ts). Exported so
 * jobs/intentReleaseWorker.durable.contract.test.ts (tier3-supervised-four-eyes
 * design task 9) can assert every four_eyes-classified tool is durably
 * releasable — a four_eyes intent's whole reason for existing is to survive
 * past the requesting chat session (a second approver may decide it minutes
 * or hours later), so if the tool is ALSO session_required here, an approved
 * four_eyes intent could sit forever with nothing able to execute it.
 */
export function isSessionRequiredForRelease(toolName: string): boolean {
  return (
    !isHeadlessGoogleTool(toolName)
    && !isHeadlessM365Tool(toolName)
    && requiresLiveSession(toolName)
  );
}

/**
 * The subset of `ActionIntentTransitionPatch` a TERMINAL write may carry.
 * Narrower than the full patch on purpose: `decided*` / `executionStartedAt`
 * belong to the decide and claim transitions, not to terminalization.
 */
// Exported (test-only consumer today) so aiOperatorTerminalWriters.integration.test.ts
// (#5205 W05, #5210) can drive the CAS + evidence + terminal-outbox publish
// path directly, without standing up the full `releaseApprovedIntent` tool
// dispatch — the writer contract test's whole point is the outbox
// publication, not re-proving release/dispatch, which dispatchClaim's own
// integration suite already covers.
export type TerminalPatch = Pick<ActionIntentTransitionPatch, 'executedAt' | 'errorCode' | 'result'> & {
  /**
   * #12956 W02 (plan D4, wave map C7): whether a Wisp attempt's command was
   * sent, written in the SAME statement as the status change (the lifecycle
   * trigger refuses it anywhere else). Ignored — never written — for a row that
   * is not a Wisp attempt. A Wisp terminal write without one records
   * `indeterminate`: `not_dispatched` is only ever written from affirmative
   * evidence.
   */
  wispDispatch?: WispDispatchDisposition;
};

/** A Wisp assessment attempt: the rows `wisp_dispatch` and the operation lock apply to. */
function isWispAttempt(intent: Pick<ActionIntent, 'triggerKind'>): boolean {
  return intent.triggerKind === 'wisp_assessment';
}

/**
 * The op key a Wisp attempt's per-operation lock is taken on: the stored
 * `wisp_op_key`, or, on a row written before W02 stored it, the same
 * `canonicalPolicyKey` computed from the row's immutable arguments.
 */
function wispOpKeyFor(intent: Pick<ActionIntent, 'wispOpKey' | 'actionName' | 'arguments'>): string {
  return intent.wispOpKey
    ?? canonicalPolicyKey(intent.actionName, (intent.arguments ?? {}) as Record<string, unknown>);
}

/** The disposition a release-worker stop records, from the classifier. */
function wispDispatchFor(evidence: WispDispositionEvidence): WispDispatchDisposition {
  return classifyWispDisposition(evidence).disposition;
}

/**
 * True iff this terminal write represents an ATTEMPTED operation — the one
 * discriminator the graduation ledger grades on (P2-5, #4192; spec §4.5).
 *
 * The discriminator is already in this file and already documented: a
 * terminal write stamps `executed_at` exactly when the provider-side effect
 * happened. `failIntent`'s `executed: true` option marks `execution_error`
 * and `secret_seal_invariant_violated` — "both of which mean a real attempt
 * was made … the earlier revalidation stops never touched execution" — and
 * the success CAS stamps it directly, and the `tool_returned_error` CAS does
 * unless the command never left the server (`returnedErrorExecutedAt`). There is
 * deliberately no second, hand-maintained list of "which branches count":
 * a new terminal exit is classified by whether it stamps `executedAt`, so
 * the two can never drift apart.
 */
function isAttemptedTerminal(patch: TerminalPatch): boolean {
  return patch.executedAt != null;
}

/**
 * #12956 W02 review: the `executedAt` of the returned-error terminal write.
 * A tool that returned ran, so it is stamped — except for a Wisp attempt the
 * classifier found `not_dispatched` (its device-command report says
 * `refused_before_send` / `no_row`): that command never left the server, so,
 * like the claim-time refusal in `claimWispServiceRestart`, it is no attempt.
 * No `executedAt` means no `failed` evidence and no `attempted_failure`
 * demotion (`isAttemptedTerminal`). Every other disposition, and every row
 * that is not a Wisp attempt (`wispDispatch` undefined), keeps the stamp.
 */
function returnedErrorExecutedAt(wispDispatch: WispDispatchDisposition | undefined): Date | null {
  return wispDispatch === 'not_dispatched' ? null : new Date();
}

/**
 * What a written evidence row leaves behind for the verification lane: the
 * effective agent, the triggering alert (if any) an intent-anchored fix watch
 * would hang off, and the exact op key + source id the `verified` /
 * `recurred` row must reuse. Loaded once, inside the terminal transaction —
 * a second round trip for `alert_id` alone would be pure waste.
 */
interface IntentEvidenceAnchor {
  agentId: string;
  alertId: string | null;
  opKey: string;
  sourceId: string;
  runId: string;
  /**
   * #5751 W02 (#5753) — the sweep arm's inputs, read off the INTENT row the
   * caller already holds (W01's `trigger_kind`/`trigger_key`, plus P2-2's
   * `scope_device_id`). Carried on the anchor rather than re-read so
   * `watchReleasedIntent` keeps needing no query of its own.
   *
   * `scopeDeviceId` is the device a subject watch probes. It is the INTENT's,
   * never the run's: a sweep run is device-less by construction, and this
   * column tombstones to NULL when the device is deleted or moved org — at
   * which point there is no subject device left and the C4 fallback is the
   * correct answer.
   */
  triggerKind: string | null;
  triggerKey: string | null;
  scopeDeviceId: string | null;
  /**
   * The ORG agent row a key was actually revoked from by the auto-demote that
   * rode this evidence write (P2-5 Task 6), or null when nothing was revoked
   * — a successful outcome, a key held only by the partner ceiling, or an org
   * with no override row at all. It is the ONE thing the post-commit
   * notification needs that the anchor did not already carry.
   */
  demotedOrgAgentId: string | null;
}

/**
 * Writes the ONE `ai_agent_op_evidence` row this terminal outcome earns
 * (P2-5, #4192), in a SAVEPOINT nested inside the terminal CAS's
 * transaction. `terminalizeIntent` is the only caller, and it is what opens
 * that transaction.
 *
 * **The evidence write is the side that yields.** The ledger is a grading
 * side-channel; the terminal state is the record of a real-world side effect
 * and outranks it. If an insert failure (a 23503 on the `agent_id` or the
 * composite `(run_id, org_id)` FK, a CHECK, a transient error) were allowed
 * to propagate, it would unwind an `executing -> completed` CAS for an action
 * that ALREADY RAN: the throw escapes `releaseApprovedIntent`, BullMQ
 * redelivers, the claim CAS `approved -> executing` loses because the row is
 * still `executing`, and the stale-executing reaper terminalizes it
 * `failed:execution_lost` — a successful action permanently recorded as a
 * failure, with no result stored, no success audit and no notification. So a
 * failure here rolls back to the SAVEPOINT and is captured, never rethrown.
 * The happy path is still a single atomic commit, which is what the plan
 * asks for; only the losing side changed.
 *
 * The SAVEPOINT must actually RECEIVE the statements, which is why the
 * executor is threaded explicitly instead of using the ambient `db` proxy:
 * postgres-js records the first failed query of a transaction scope in that
 * scope's `uncaughtError` and rethrows it when the scope ends, EVEN IF the
 * caller caught the rejection (`postgres/src/index.js`'s `scope()`), so a
 * statement issued through the OUTER scope would abort the outer transaction
 * no matter how it is wrapped. `insertOpEvidence`'s second parameter exists
 * for exactly this.
 *
 * Only AGENT-originated intents produce evidence: a human/chat/MCP release
 * has no agent to grade, and `requesting_agent_run_id` is the column that
 * says so. The run row is loaded predicated by BOTH `id` AND `org_id` (RLS
 * passes unconditionally under a system context, so the org predicate is the
 * real isolation here), which also yields the EFFECTIVE agent id the run
 * recorded — `ai_agent_runs.agent_id` is the partner-baseline row, which is
 * exactly the grain graduation tracks. A run that is not readable in this
 * org writes nothing rather than guessing an agent id.
 *
 * `alert_id` rides along on the same read: the released-intent fix watch
 * (Task 5) is anchored to the triggering alert and must not pay for a second
 * round trip inside the same transaction. That is what the RETURN value is —
 * the anchor `watchReleasedIntent` needs. It is null whenever no ledger row
 * was written (a human intent, an unreadable run, or a failed insert), which
 * deliberately suppresses the watch too: a `verified` / `recurred` row whose
 * `executed` counterpart never landed would read to `graduationService` as a
 * verification of an operation that never happened.
 *
 * Leak rules: identifiers only — `op_key`, ids, timestamps. Never a tool
 * result, an error message, or any model-authored text.
 */
async function recordIntentTerminalEvidence(
  intent: ActionIntent,
  metric: 'executed' | 'failed',
): Promise<IntentEvidenceAnchor | null> {
  const runId = intent.requestingAgentRunId;
  if (!runId) return null;

  try {
    return await db.transaction(async (tx) => {
      const [run] = await tx
        .select({ agentId: aiAgentRuns.agentId, alertId: aiAgentRuns.alertId })
        .from(aiAgentRuns)
        .where(and(eq(aiAgentRuns.id, runId), eq(aiAgentRuns.orgId, intent.orgId)))
        .limit(1);
      if (!run) return null;

      const anchor: IntentEvidenceAnchor = {
        agentId: run.agentId,
        alertId: run.alertId,
        // The SHARED resolver, never a second ad hoc parse of `arguments` —
        // the graduation ledger and the policy-decide registry must agree on
        // what "this operation" is called or a promoted key grades the wrong
        // evidence (services/actionIntents/canonicalPolicyKey.ts).
        opKey: canonicalPolicyKey(intent.actionName, intent.arguments),
        sourceId: intentEvidenceSourceId(intent.id),
        runId,
        triggerKind: intent.triggerKind ?? null,
        triggerKey: intent.triggerKey ?? null,
        scopeDeviceId: intent.scopeDeviceId ?? null,
        demotedOrgAgentId: null,
      };

      await insertOpEvidence(
        [
          {
            orgId: intent.orgId,
            agentId: anchor.agentId,
            namespace: 'policy_key',
            opKey: anchor.opKey,
            ruleId: null,
            sourceKind: 'intent',
            sourceId: anchor.sourceId,
            metric,
            runId,
            occurredAt: new Date(),
          },
        ],
        tx,
      );

      // AUTO-DEMOTE (P2-5 Task 6, #4192). An ATTEMPTED failure of a key this
      // org actually granted revokes it, in THIS savepoint — the revoke and
      // the `failed` row that justifies it commit together or not at all, so
      // the ledger can never show a disqualifying failure next to a key that
      // silently kept running unattended, nor the reverse. Always on: no
      // feature flag is consulted (`supervisedKeyDemote.ts`).
      //
      // `tx` is threaded for the same reason `insertOpEvidence` gets it: a
      // statement issued through the ambient `db` proxy inside a savepoint
      // goes to the OUTER scope, and a failure there aborts the terminal CAS
      // of an action that already ran.
      if (metric === 'failed') {
        const { revoked, orgAgentId } = await demoteSupervisedKey(
          {
            orgId: intent.orgId,
            agentId: anchor.agentId,
            opKey: anchor.opKey,
            reason: 'attempted_failure',
            runId,
            watchId: null,
            intentId: intent.id,
          },
          tx,
        );
        if (revoked && orgAgentId) anchor.demotedOrgAgentId = orgAgentId;
      }
      return anchor;
    });
  } catch (error) {
    // Loud, but never at the cost of a terminal state that records a real
    // side effect. Identifiers only in the message — no tool result, no
    // model-authored text.
    captureException(
      new Error(
        `ai_agent_op_evidence write failed for intent ${intent.id} (metric ${metric}); terminal state kept`,
        { cause: error },
      ),
    );
    return null;
  }
}

/**
 * #12956 W02 Task 7 (plan D6/D7, wave map C7) — the fix watch of a released
 * Wisp attempt, opened inside the terminal transaction (`tx`, the watch arm's
 * own savepoint).
 *
 * Every condition is read from the CLAIMED row in this transaction, never from
 * the object the worker loaded while the row was still `approved`: that object
 * has no `execution_started_at` (the claim stamped it) and no `wisp_dispatch`
 * (the terminal CAS just wrote it). The watch is opened only when:
 *  - the row is `completed` with `wisp_dispatch = 'dispatched'` (an accepted
 *    agent result; a failed or indeterminate attempt has no fix to verify);
 *  - the claim time is on the row (verification reads `execution_started_at`
 *    as the start of its window);
 *  - the operation is watchable (`WISP_WATCHABLE_OP_KEYS`);
 *  - the row still targets a device (`scope_device_id` tombstones to NULL);
 *  - `arguments.serviceName` is a non-empty string.
 *
 * `subject_key` is `varchar(200)` and is for display and the existing CHECK
 * only: it holds the first 200 characters of the name. Verification grades the
 * name from the intent's immutable `arguments` and identifies a Wisp watch by
 * its intent's `trigger_kind` (plan D2, R6).
 */
async function openWispFixWatch(
  intent: ActionIntent,
  anchor: IntentEvidenceAnchor,
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
): Promise<string | null> {
  if (!isWispWatchableOpKey(anchor.opKey)) return null;
  const [claimed] = await tx
    .select({
      status: actionIntents.status,
      wispDispatch: actionIntents.wispDispatch,
      executionStartedAt: actionIntents.executionStartedAt,
      scopeDeviceId: actionIntents.scopeDeviceId,
      arguments: actionIntents.arguments,
    })
    .from(actionIntents)
    .where(and(eq(actionIntents.id, intent.id), eq(actionIntents.orgId, intent.orgId)))
    .limit(1);
  if (!claimed) return null;
  if (claimed.status !== 'completed' || claimed.wispDispatch !== 'dispatched') return null;
  if (claimed.executionStartedAt == null || !claimed.scopeDeviceId) return null;
  const serviceName = (claimed.arguments as Record<string, unknown> | null)?.serviceName;
  if (typeof serviceName !== 'string' || serviceName.length === 0) return null;

  return createSweepFixWatchRow(
    {
      intentId: intent.id,
      orgId: intent.orgId,
      runId: anchor.runId,
      agentId: anchor.agentId,
      deviceId: claimed.scopeDeviceId,
      subjectKind: 'service_down',
      // Code points, as `varchar(200)` counts them (never a split surrogate pair).
      subjectKey: Array.from(serviceName).slice(0, 200).join(''),
      opKey: anchor.opKey,
    },
    tx,
  );
}

/**
 * Opens the VERIFICATION episode for a successfully released intent (P2-5
 * Task 5, #4192 — closes #4206), in its OWN SAVEPOINT nested inside the
 * terminal CAS's transaction. Returns the watch id whose phase-1 job the
 * caller must enqueue AFTER that transaction commits, or null when there is
 * nothing to enqueue.
 *
 * A separate savepoint from the ledger write on purpose: the `executed` row
 * is already earned, and a watch insert that trips a constraint must not roll
 * it back — nor, per `recordIntentTerminalEvidence`'s own header, the
 * terminal state of an action that already ran.
 *
 * Three outcomes, and the difference between them is the whole point:
 *  - a watch row exists → return its id; the watch will grade this operation
 *    `verified` or `recurred` (Task 6), so nothing is credited now;
 *  - no watch is POSSIBLE (the run has no triggering alert AND the intent
 *    names no probeable sweep subject, or that alert is no longer readable in
 *    this org) → credit `verified` on the same source id, in the same
 *    transaction. C4: an operation no watch will ever look at must not sit
 *    un-gradeable forever;
 *  - the attempt FAILED → credit nothing. An operation whose verification
 *    lane was lost is not "verified", and the ledger is immutable.
 *
 * #5751 W02 (#5753) NARROWED the middle branch. Its premise — "no watch is
 * possible" — stopped being true for sweep-minted intents: a sweep run has no
 * triggering alert, but a sweep FINDING has a subject, and a subject can be
 * re-probed. Until the sweep arm below existed, every sweep-minted intent fell
 * straight through to the `verified` credit, which made P2-5's graduation
 * ladder a click-counter for the whole sweep lane (spec §1.1). The fallback is
 * narrowed, NOT removed — it still stands for everything else.
 */
async function watchReleasedIntent(
  intent: ActionIntent,
  anchor: IntentEvidenceAnchor | null,
): Promise<string | null> {
  if (!anchor) return null;

  try {
    return await db.transaction(async (tx) => {
      if (anchor.alertId) {
        const watchId = await createIntentFixWatchRow(
          {
            intentId: intent.id,
            orgId: intent.orgId,
            runId: anchor.runId,
            agentId: anchor.agentId,
            alertId: anchor.alertId,
            opKey: anchor.opKey,
          },
          tx,
        );
        if (watchId) return watchId;
      }

      // #5751 W02 (#5753) — the sweep arm, deliberately BETWEEN the alert arm
      // and the unconditional credit, so the fallback is narrowed rather than
      // deleted. All four conditions are required and each has a real failure
      // it excludes: a non-sweep trigger (nothing to probe), a tombstoned
      // scope device (the target is gone, and the run has no device of its
      // own to substitute), an unparseable or subject-less key (a half-record
      // cannot be probed), and a kind with no registered probe (a watch that
      // could only ever answer `unknown` would strand the operation — which is
      // precisely what C4 exists to prevent).
      const subject = anchor.triggerKind === 'sweep_finding'
        ? parseSweepTriggerKey(anchor.triggerKey)
        : null;
      if (subject && anchor.scopeDeviceId && isActEligibleSweepKind(subject.kind)) {
        const watchId = await createSweepFixWatchRow(
          {
            intentId: intent.id,
            orgId: intent.orgId,
            runId: anchor.runId,
            agentId: anchor.agentId,
            deviceId: anchor.scopeDeviceId,
            subjectKind: subject.kind,
            subjectKey: subject.subjectKey,
            opKey: anchor.opKey,
          },
          tx,
        );
        if (watchId) return watchId;
        // Creation failed for a sweep intent: credit NOTHING and return null.
        // Falling through would write the very `verified` row this wave exists
        // to prevent — a LOST verification lane is not a verification, and the
        // ledger is immutable, so there is no undoing it later.
        return null;
      }

      // #12956 W01 — the Wisp arm (wave map C1c), BETWEEN the sweep arm and
      // the unconditional credit. A released Wisp-origin intent earns no
      // unverified evidence (spec §4.5): it credits NOTHING here, ever. The
      // fallback below is closed for `wisp_assessment` only; every other
      // origin keeps it (closing it everywhere is a separate change, spec §8
      // decision 7). The `executed` row written by `recordIntentTerminalEvidence`
      // is unaffected. W02 (#12956 Task 7) opens the fix watch that will grade
      // it, for a watchable operation that was dispatched; otherwise, and when
      // creation fails, it returns null as the sweep arm does.
      if (anchor.triggerKind === 'wisp_assessment') {
        return openWispFixWatch(intent, anchor, tx);
      }

      await insertOpEvidence(
        [
          {
            orgId: intent.orgId,
            agentId: anchor.agentId,
            namespace: 'policy_key',
            opKey: anchor.opKey,
            ruleId: null,
            sourceKind: 'intent',
            sourceId: anchor.sourceId,
            metric: 'verified',
            runId: anchor.runId,
            occurredAt: new Date(),
          },
        ],
        tx,
      );
      return null;
    });
  } catch (error) {
    captureException(
      new Error(
        `fix watch for released intent ${intent.id} could not be opened; terminal state kept`,
        { cause: error },
      ),
    );
    return null;
  }
}

/**
 * Runs a terminal CAS and, only when it WINS, the evidence write, inside ONE
 * outer system transaction (P2-5, #4192).
 *
 * `transitionIntent` opens its own `withSystemDbAccessContext`
 * (intentService.ts), and a nested context JOINS an ambient one
 * (db/index.ts's `withDbAccessContext`: `if (dbContextStorage.getStore())
 * return fn()`), so the CAS and the evidence row land in the same commit.
 * That atomicity is the point in ONE direction: an evidence row can only
 * exist for an outcome that actually became terminal, so a rolled-back CAS
 * can never leave a phantom row behind. It is deliberately NOT symmetric —
 * the evidence insert runs in its own SAVEPOINT and a failure there is
 * captured, not rethrown (see `recordIntentTerminalEvidence`): the ledger is
 * a grading side-channel, while the terminal state is the record of a
 * real-world side effect, and rolling a completed action back to
 * `executing` to protect a counter trades a permanent, silent
 * `failed:execution_lost` for a missing row that Sentry names out loud.
 *
 * NEVER wraps `executeTool` — the worker deliberately executes outside any
 * DB context so a slow external call cannot pin a pooled connection
 * idle-in-transaction. The audit/metric writes stay OUTSIDE too, exactly
 * where they were: they are best-effort reporting, and a failing audit must
 * not undo a committed terminal state.
 *
 * `onWon` is the in-transaction extension hook — Task 5's released-intent fix
 * watch hangs off it. It runs AFTER the evidence insert and only when the CAS
 * won, and receives whatever that insert resolved (the effective agent, the
 * triggering alert, the op key) so it needs no second read of its own.
 */
export async function terminalizeIntent(
  intent: ActionIntent,
  to: 'completed' | 'failed',
  patch: TerminalPatch,
  onWon?: (anchor: IntentEvidenceAnchor | null) => Promise<void>,
): Promise<boolean> {
  // A holder, not a bare `let`: the assignment happens inside the context
  // closure, and TypeScript does not track closure writes back to the outer
  // binding's narrowed type.
  const pending: { demotion: NotifyDemotionInput | null } = { demotion: null };

  // #12956 W02 (plan D4/D8, wave map C7): a Wisp attempt's terminal write
  // takes the per-operation lock BEFORE its CAS, in this same system-context
  // transaction (`transitionIntent` joins it), so suspension, the verdict and
  // the acknowledgement see the attempt either before or after, never half.
  // The disposition rides in the CAS's own UPDATE. Every other row is
  // unchanged: no lock, and `wispDispatch` is never written for it.
  const wisp = isWispAttempt(intent);
  const { wispDispatch, ...statusPatch } = patch;
  const casPatch: TerminalPatch = wisp ? { ...statusPatch, wispDispatch: wispDispatch ?? 'indeterminate' } : statusPatch;

  const won = await withSystemDbAccessContext(async () => {
    if (wisp) {
      await db.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${wispOperationLockKey(intent.orgId, wispOpKeyFor(intent))}, 0))`,
      );
    }
    const casWon = await transitionIntent(intent.id, 'executing', to, casPatch);
    if (!casWon) return false;
    // #5205 W05 (#5210), spec §6.3: the durable "this effect finished" wake —
    // the ONLY writer that publishes nothing today. `transitionIntent` opens
    // its own `withSystemDbAccessContext`, which JOINS this already-open one
    // (db/index.ts's "refuses to nest"), so this insert commits atomically
    // with the CAS above. `intent.taskId` is read from the pre-CAS row, which
    // is safe because task linkage is immutable (action_intents_immutable_trg).
    await publishIntentTerminalOutbox(
      db,
      { id: intent.id, orgId: intent.orgId, taskId: intent.taskId, requestingFlowRunId: intent.requestingFlowRunId ?? null },
      to === 'completed' ? 'intent_completed' : 'intent_failed',
    );
    let anchor: IntentEvidenceAnchor | null = null;
    if (isAttemptedTerminal(patch)) {
      anchor = await recordIntentTerminalEvidence(intent, to === 'completed' ? 'executed' : 'failed');
    }
    if (anchor?.demotedOrgAgentId) {
      pending.demotion = {
        orgId: intent.orgId,
        agentId: anchor.agentId,
        orgAgentId: anchor.demotedOrgAgentId,
        opKey: anchor.opKey,
        reason: 'attempted_failure',
        runId: anchor.runId,
        watchId: null,
      };
    }
    if (onWon) await onWon(anchor);
    return true;
  });

  // STRICTLY after the terminal transaction closed — same discipline as the
  // fix-watch enqueue below: the revoke is committed, and a notification for
  // a revoke that then rolled back is a false alarm an operator cannot tell
  // from a real one. Swallowed on failure for the same reason: the authority
  // change already happened and must not be undone by a notification outage.
  if (won && pending.demotion) {
    try {
      await notifyDemotion(pending.demotion);
    } catch (err) {
      console.error(
        `[IntentReleaseWorker] Failed to notify the supervised-key revoke for intent ${intent.id} — the revoke is committed:`,
        err,
      );
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }
  return won;
}

/**
 * CAS `executing -> failed` with the given `error_code`, then (only if the
 * CAS actually won) writes the failure audit/metric. `executed: true` also
 * stamps `executedAt` — used for `execution_error` and
 * `secret_seal_invariant_violated`, both of which mean a real attempt was
 * made (the provider-side call happened); the earlier revalidation stops
 * (digest/tier/actor/org) never touched execution, so they leave
 * `executedAt` null.
 */
/**
 * #4177 (W04): tool:action pairs whose released effect creates a row that a
 * REAL user must own (a `users` FK), so an agent-originated intent cannot be
 * executed under the rebuilt agent auth — `auth.user.id` there is an
 * `aiAgents.id`, attribution only, never a users row, and the write is a
 * guaranteed 23503 at approval time, in front of the technician.
 *
 * The approver IS the owner: they read the proposal and accepted the work as
 * theirs. So the worker executes these as `decided_by_user_id` (see
 * `resolveUserOwnedReleaseAuth`). An explicit allowlist, not a heuristic —
 * do not generalise speculatively; add a pair only with its own release
 * test and a handler that checks `context.approverRelease`.
 */
/**
 * #6200 added the three `services/aiToolsFleet.ts` writers with the same
 * shape as `log_time_entry`: agent-mintable as an action intent (a tier-3
 * entry in `aiGuardrails.ts`'s `TIER3_SUPERVISED_ACTIONS` /
 * `TIER3_FOUR_EYES_ACTIONS`) AND storing `auth.user.id` in a `users` FK
 * column. Under the rebuilt agent auth that id is an `aiAgents.id`, so the
 * insert was a guaranteed 23503 the technician saw as `execution_error`
 * seconds after their own WebAuthn approval, with nothing done — observed
 * three times on US prod for `install` (2026-09-18).
 *
 * `services/aiToolsFleet.userOwnedRelease.contract.test.ts` pins this set
 * against the source, so a newly agent-mintable `auth.user.id` write into a
 * users FK cannot be added to that file without landing here too.
 *
 * #6911 generalized the sibling alerts contract
 * (`services/aiTools.userOwnedRelease.contract.test.ts`) to scan every
 * `aiTools*.ts` module the same way (fleet keeps its own contract above), so
 * the same guarantee now holds repo-wide, not just for fleet/alerts.
 */
const USER_OWNED_RELEASE_ACTIONS: ReadonlySet<string> = new Set([
  'manage_tickets:log_time_entry',
  // deployments.created_by (db/schema/deployments.ts) — tier 3 supervised.
  'manage_deployments:create',
  // device_groups.created_by (db/schema/devices.ts, #13184 W1a) — tier 3
  // supervised.
  'manage_groups:create',
  // patch_jobs.created_by (db/schema/patches.ts) — tier 3 supervised. The
  // prod failure in #6200.
  'manage_patches:install',
  // patch_rollbacks.initiated_by (db/schema/patches.ts) — tier 3 four_eyes.
  // Same FK, same 23503; only the approval scope differs, and the approver
  // substitution is scope-independent.
  'manage_patches:rollback',
  // #6907: the Tier-2 supervised lane of the alert-triage agent (P2-1,
  // `agentTier2` in `intentService.ts` — NOT a tier-3 entry) mints these as
  // action intents, released here under the rebuilt agent auth. Each one
  // writes `auth.user.id` into a users FK: `alerts.resolved_by` /
  // `alerts.acknowledged_by` (db/schema/alerts.ts) on the row itself, and —
  // for all three, suppress included — `ml_feedback_events.actor_user_id`
  // via `emitAlertStateFeedback`. That feedback write is caught, but a caught
  // 23503 inside `withAuthDbAccessContext` still aborts the release
  // transaction, so `suppress` is not safe under the agent id either. Both
  // approved `resolve` intents on US prod (2026-09-22, 2026-09-24) failed as
  // `execution_error` with the resolved_by FK violation.
  // `services/aiTools.userOwnedRelease.contract.test.ts` (renamed from
  // aiToolsAlerts.userOwnedRelease.contract.test.ts when #6911 generalized it
  // repo-wide) pins these.
  'manage_alerts:acknowledge',
  'manage_alerts:resolve',
  'manage_alerts:suppress',
  // #6911 — repo-wide sweep (services/aiTools.userOwnedRelease.contract.test.ts,
  // the alerts contract generalized to every aiTools*.ts module). Each entry
  // below is tier 3 (base-tier or a TIER3_*_ACTIONS entry), so it has a real
  // approver to substitute; the paired handler branch checks
  // approverReleaseMismatch(auth, context) before its write.
  //
  // cis_remediation_actions.approved_by / .requested_by
  // (db/schema/cisBenchmark.ts) — apply_cis_remediation is a whole-tool
  // TIER3_SUPERVISED_TOOLS member. It has no dispatch multiplexing, but its
  // input accepts an `action` field ('apply' when omitted) that the worker's
  // release key is keyed on regardless of dispatch. `rollback` is refused by the
  // handler before the write (#15501); its key stays so that an approval filed
  // before that still runs as its approver and ends in that refusal.
  'apply_cis_remediation:',
  'apply_cis_remediation:apply',
  'apply_cis_remediation:rollback',
  // software_policies.created_by (db/schema/softwarePolicies.ts) —
  // manage_software_policy is a whole-tool TIER3_SUPERVISED_TOOLS member.
  'manage_software_policy:create',
  // Full-control W06 (#6776). Both are tier 3 supervised, so a real approver exists to own the row:
  // ticket_forms.created_by (db/schema/ticketForms.ts) and the ticket created from an inbound email
  // (ticketService.createTicket actor, via convertEmailInbound). The paired handler branches check
  // approverReleaseMismatch(auth, context) before the write.
  'manage_ticket_forms:create',
  'manage_ticket_inbox:convert',
  // Full-control W07 (#6777). Both tools below stamp `auth.user.id` into ml_feedback_events.actor_user_id
  // (a users FK) through the shared route functions. `manage_device_anomalies:promote` is tier 3
  // supervised; dismiss / resolve and reliability_feedback resolve to tier 2, which an alert-triage
  // agent mints through the agentTier2 lane exactly as it does for manage_alerts. Each handler branch
  // checks approverReleaseMismatch(auth, context) before the write and refuses a direct ai_agent call that
  // carries no approver release. (manage_alert_correlations is AGENT_HUMAN_ONLY_TOOLS: never released.)
  'manage_device_anomalies:dismiss',
  'manage_device_anomalies:resolve',
  'manage_device_anomalies:promote',
  'reliability_feedback:',
  // sensitive_data_findings.remediation_metadata.updatedBy (jsonb, not an
  // actual FK — db/schema/sensitiveData.ts — but the contract's own
  // name-level over-approximation is intentional; guarded the same way
  // regardless) — remediate_sensitive_data is a whole-tool
  // TIER3_SUPERVISED_TOOLS member. `accept_risk`/`false_positive`/
  // `mark_remediated` share one branch; the empty-string entry is the
  // encrypt/quarantine/secure_delete queue path, which is not gated behind
  // an `action === …` check of its own.
  'remediate_sensitive_data:accept_risk',
  'remediate_sensitive_data:false_positive',
  'remediate_sensitive_data:mark_remediated',
  'remediate_sensitive_data:',
  // elevation_requests.subject_user_id / elevation_audit_entries.actor_user_id
  // (db/schema/elevations.ts) — request_elevation is a whole-tool
  // TIER3_FOUR_EYES_TOOLS member, single-action.
  'request_elevation:',
  // peripheral_policies.created_by (db/schema/peripherals.ts) —
  // manage_peripheral_policy is a whole-tool TIER3_SUPERVISED_TOOLS member.
  'manage_peripheral_policy:create',
  // patch_policies.created_by (db/schema/patches.ts) — #3552 policy
  // prerequisite escalation, TIER3_ACTIONS/TIER3_SUPERVISED_ACTIONS.
  'manage_update_rings:create',
  // software_policies.created_by, same table as manage_software_policy above
  // but via the plural policy-prerequisite tool (aiToolsPolicyPrereqs.ts).
  'manage_software_policies:create',
  // peripheral_policies.created_by, same table as manage_peripheral_policy
  // above but via the plural policy-prerequisite tool.
  'manage_peripheral_policies:create',
  // remote_sessions.user_id (db/schema/remote.ts) — create_remote_session is
  // a whole-tool TIER3_FOUR_EYES_TOOLS member, single-action.
  'create_remote_session:',
  // s1_actions.requested_by (db/schema/sentinelOne.ts) — s1_isolate_device is
  // a whole-tool TIER3_INPUT_AWARE_TOOLS member (its scope depends on the
  // `isolate` boolean, not an `action` string), single-action.
  's1_isolate_device:',
  // Same table, via s1_threat_action (whole-tool TIER3_FOUR_EYES_TOOLS
  // member; kill/quarantine resolve supervised, rollback four_eyes — all
  // three write the identical unguarded requestedBy).
  's1_threat_action:kill',
  's1_threat_action:quarantine',
  's1_threat_action:rollback',
  // edr_actions.requested_by (db/schema/edrProviders.ts) — one dispatch site
  // (dispatchEdrAction) serves every action, so every key the agent lane can
  // mint is listed, Tier-2 scan included (the agentTier2 lane mints a
  // supervised intent). Only the actions the tool's schema accepts can be
  // minted; a new action joins this list with its adapter. #8167 W03.
  'edr_endpoint_action:isolate',
  'edr_endpoint_action:unisolate',
  'edr_endpoint_action:scan',
]);

function userOwnedReleaseKey(intent: ActionIntent): string | null {
  if (!intent.requestingAgentRunId) return null;
  const args = intent.arguments as Record<string, unknown> | null;
  const action = typeof args?.action === 'string' ? args.action : null;
  const key = `${intent.actionName}:${action ?? ''}`;
  return USER_OWNED_RELEASE_ACTIONS.has(key) ? key : null;
}

async function failIntent(
  intent: ActionIntent,
  errorCode: string,
  options: { details?: Record<string, unknown>; executed?: boolean; mcpLifecycleAudited?: boolean } = {},
): Promise<void> {
  // B-W04 (#6158, D-B29): an MCP-origin intent refused before dispatch gets
  // the uniform `mcp.tool.<name>` failure audit (deduped). An executed failure,
  // or one the release lifecycle already audited, does not get a second one.
  if (isMcpOriginIntent(intent) && !options.executed && !options.mcpLifecycleAudited) {
    await writeMcpIntentOutcomeAudit(intent, 'release_refused', errorCode);
  }
  // Routed through `terminalizeIntent` so `executed: true` — the ONE
  // attempted-ness discriminator — also writes the `failed` evidence row in
  // the same transaction as the CAS. The non-attempted stops (every
  // revalidation/digest/session refusal) pass no `executedAt` and so write
  // nothing, which is the whole point: an agent is never graded down for an
  // action it was refused permission to try.
  // #5205 W04 (#5209): the operation row is written BEFORE the CAS and
  // regardless of whether the CAS is won — that independence is the whole
  // reason the row exists (baseline §4). `options.executed` is the repo's own
  // attempted-ness discriminator and maps exactly onto the two cases here:
  //   - not executed (every revalidation/digest/session/connection refusal):
  //     nothing was ever sent, so the operation is a terminal dispatch failure.
  //   - executed (execution_error, secret_seal_invariant_violated): the
  //     provider-side call DID happen and its outcome is unknowable from here,
  //     so `unknown` — never `failed`. A device command may still finish and
  //     W06 reconciles it (baseline §2.6, the three clocks).
  if (isTaskLinkedIntent(intent)) {
    if (options.executed) {
      await recordOperationResult({
        intentId: intent.id,
        resultState: 'unknown',
        result: { errorCode, ...(options.details ?? {}) },
      });
    } else {
      await markOperationDispatchFailed(intent.id, errorCode);
    }
  }
  // A typed caller-verification refusal persists its safe, typed payload as
  // the intent's result (never a message/stack) so the UI can render "verify
  // the caller"; no other error code ever sets `result` here.
  const callerPayload = errorCode === CALLER_VERIFICATION_REQUIRED_CODE
    ? (options.details?.requiresCallerVerification as CallerRefusalPayload | undefined)
    : undefined;
  // #12956 W02: `executed` is also the Wisp disposition's evidence. Not
  // executed = a stop before the tool ran → `not_dispatched`; executed (a
  // thrown tool, the secret guard after the tool ran) → `indeterminate`.
  const won = await terminalizeIntent(intent, 'failed', {
    errorCode,
    ...(options.executed ? { executedAt: new Date() } : {}),
    ...(callerPayload ? { result: callerRefusalFromPayload(callerPayload) } : {}),
    wispDispatch: wispDispatchFor({
      kind: !options.executed
        ? 'not_run'
        : errorCode === SECRET_SEAL_INVARIANT_VIOLATED_ERROR_CODE ? 'secret_guard_failed' : 'tool_threw',
    }),
  });
  if (!won) {
    // Lost the race — e.g. the stale-executing reaper (jobs/intentExpiryReaper.ts)
    // already flipped this intent to failed:execution_lost, or a duplicate
    // job delivery got here first. The intent is terminal either way; avoid
    // a duplicate audit write for an event that already happened once.
    return;
  }
  auditReleaseFailure(intent, errorCode, options.details);
}

/**
 * `assertNoPlaintextSecret` is defense-in-depth that should never fire in
 * practice — `sealToolSecrets`/`sealActionResultSecrets` always either seal
 * the credential or drop it (fail closed) before a result reaches either
 * persistence call site. If it DOES fire, that means a bug let a plaintext
 * credential reach the persistence boundary — and by that point the
 * provider-side action already happened (the password WAS reset; this is
 * not a validation stop that ran before execution). Two things follow from
 * that, both required by the "fail closed on confidentiality" + "tell the
 * operator to re-reset" global constraints:
 *
 * 1. `executed: true` MUST be passed to `failIntent` so `executedAt` gets
 *    stamped. Without it, the stale-executing reaper later reaps this intent
 *    to `failed:execution_lost` with `executedAt` still null — which the
 *    reaper's own contract defines as "the worker died mid-flight, unknown
 *    whether the tool ran." That is false here (it definitely ran) and is
 *    the OPPOSITE of the fail-closed signal an operator needs on the one
 *    action class where "did the reset actually happen" matters most. It
 *    would also delay any signal at all for up to the reaper's full sweep
 *    window instead of failing immediately.
 * 2. No `result` (i.e. not the guarded value itself) is ever passed as
 *    `details` — `failIntent` already never sets `result`, and this
 *    deliberately omits it from `details` too, so neither the intent's
 *    `result` column nor the audit event's `details` column can carry the
 *    plaintext this guard exists to keep out of both. `err.message` IS safe
 *    to log/capture as-is: `assertNoPlaintextSecret`'s thrown messages are
 *    static text plus the tool name only — they never interpolate the
 *    offending value.
 */
async function failOnPlaintextSecretGuard(intent: ActionIntent, err: unknown): Promise<void> {
  console.error(
    `[IntentReleaseWorker] plaintext-secret guard tripped for intent ${intent.id} — refusing to persist:`,
    err,
  );
  captureException(err instanceof Error ? err : new Error(String(err)));
  await failIntent(intent, SECRET_SEAL_INVARIANT_VIOLATED_ERROR_CODE, {
    details: { actionName: intent.actionName },
    executed: true,
  });
}

/**
 * Tool catalog W04 (#5219): the flow dispatch claim found the run under a live
 * runner-slice lease and wrote nothing. Thrown so the release job is
 * redelivered with backoff instead of acked — the intent stays `approved`.
 */
export class FlowRunLeasedError extends Error {
  constructor(intentId: string, runId: string) {
    super(`flow run ${runId} is leased by a runner slice; release of intent ${intentId} will be retried`);
    this.name = 'FlowRunLeasedError';
  }
}

/** The op key whose Wisp release is decided by monitoring in its claim transaction. */
const WISP_SERVICE_RESTART_OP_KEY = 'manage_services:restart';

/** A Wisp `manage_services:restart` attempt (stored op key, or computed for a legacy row). */
function isWispServiceRestart(intent: ActionIntent): boolean {
  return isWispAttempt(intent) && wispOpKeyFor(intent) === WISP_SERVICE_RESTART_OP_KEY;
}

/** The database's clock (`clock_timestamp()`), to the millisecond. */
async function databaseClockNow(): Promise<Date> {
  const rows = (await db.execute(
    sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`,
  )) as unknown as Array<{ ms: number | string }>;
  const ms = Number(rows[0]?.ms);
  if (!Number.isFinite(ms)) throw new Error('the database clock could not be read');
  return new Date(ms);
}

type WispRestartClaim =
  | { outcome: 'lost' }
  | { outcome: 'admitted' }
  | { outcome: 'refused'; errorCode: string };

/**
 * #12956 W02 Task 7 (plan D6, wave map C7 "Stale approval"; R1, R4, R10) —
 * the claim of a Wisp service restart, and the check that decides whether it
 * may be sent, in ONE system transaction.
 *
 * An approval can be hours old. The restart is sent only when monitoring shows
 * the service stopped NOW: only a fresh `stopped` row admits it
 * (`decideWispRestartRelease`). Otherwise the attempt ends here, before
 * anything is sent: `failed` with `wisp_service_running` (a fresh `running`
 * row) or `wisp_service_unconfirmed` (no fresh row, `error`, `not_found`, no
 * device or no service name), `wisp_dispatch = 'not_dispatched'`.
 *
 * 1. The claim (`approved -> executing`, the release deadline folded in).
 *    A LOST claim returns at once, INSIDE the transaction, before any read or
 *    write (R1): another worker owns the attempt, and a loser that went on to
 *    read monitoring could refuse — and terminalize — an attempt the winner is
 *    in the middle of sending.
 * 2. The bounded read (`readNewestServiceSample`, 2 s `statement_timeout`).
 *    A timeout or any other fault is NOT caught: it rolls back the whole
 *    transaction, the claim included, so the intent stays `approved` and the
 *    job's retry claims it again (R10). Nothing is half-done: the claim and a
 *    refusal commit together or not at all.
 * 3. A refusal is written by `terminalizeIntent` (the operation lock before
 *    the CAS, the disposition in the CAS's own statement, the terminal outbox
 *    event), which JOINS this transaction. It writes no `executedAt`, so it
 *    earns no evidence and demotes nothing, and its post-commit notification
 *    step has nothing to send.
 *
 * Admitted: the claim commits and the release proceeds. A crash after this
 * point leaves `executing`, which the stale-executing reaper ends
 * `indeterminate` (Task 6). The claim time is `execution_started_at`, stamped
 * from the database clock (`clock_timestamp()`) in the claim transaction; the
 * stopped row that admitted the release is what verification later reads as
 * proof that retention has not touched its window (plan D7).
 */
async function claimWispServiceRestart(intent: ActionIntent): Promise<WispRestartClaim> {
  return withSystemDbAccessContext(async (): Promise<WispRestartClaim> => {
    // #12956 W03b (plan B10): the operation lock BEFORE the claim's CAS, so
    // this transaction takes its locks in the same order as every other Wisp
    // writer (operation lock, then the intent row). Taking the row first and
    // the lock second (inside the refusal's `terminalizeIntent`) could
    // deadlock against the unattended claim, which locks the operation first.
    await db.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${wispOperationLockKey(intent.orgId, wispOpKeyFor(intent))}, 0))`,
    );
    // #12956 W02 review: verification bounds its window by the claim time and
    // compares it with check rows the DATABASE stamped, so the claim time is
    // the database's clock too, never this worker's (which may drift). Read
    // here (the clock, no row) and written by the claim itself, so the claim
    // stays this function's one write to the row. Millisecond precision is
    // enough: nothing is sent until the claim has committed.
    const won = await transitionIntent(
      intent.id,
      'approved',
      'executing',
      { executedAt: null, executionStartedAt: await databaseClockNow() },
      { requireNotExpired: 'release' },
    );
    // R1: nothing below runs for a worker that lost the claim.
    if (!won) return { outcome: 'lost' };

    const args = (intent.arguments ?? {}) as Record<string, unknown>;
    const serviceName = typeof args.serviceName === 'string' && args.serviceName.length > 0 ? args.serviceName : null;
    // `scope_device_id` is immutable except for its tombstone to NULL; a NULL
    // (device gone) or a missing name has no check to read → unconfirmed.
    const sample = intent.scopeDeviceId && serviceName
      ? await readNewestServiceSample({ orgId: intent.orgId, deviceId: intent.scopeDeviceId, serviceName })
      : null;
    const decision = decideWispRestartRelease(sample);
    if (decision.admit) return { outcome: 'admitted' };

    const refused = await terminalizeIntent(intent, 'failed', {
      errorCode: decision.errorCode,
      wispDispatch: wispDispatchFor({ kind: 'not_run' }),
    });
    // This transaction holds the row it just claimed, so the CAS cannot lose.
    // If it ever did, returning would COMMIT an `approved -> executing` claim
    // with nothing sent and nothing ended (#12956 W02 review): throw instead,
    // so the claim rolls back loudly and the job's retry claims it again.
    if (!refused) {
      throw new Error(
        `Wisp restart claim of intent ${intent.id}: the refusal write (${decision.errorCode}) lost its CAS; the claim is rolled back`,
      );
    }
    return { outcome: 'refused', errorCode: decision.errorCode };
  });
}

/**
 * Processes one `intent_approved` job end to end. Exported for direct
 * testing without spinning up a real BullMQ Worker.
 */
/** W5 PR C (#5220): the flow-tool release, after the claim and revalidation (see the call site). */
async function releaseInvokedFlowIntent(intent: ActionIntent): Promise<void> {
  if (!intent.decidedByUserId) {
    await failIntent(intent, 'approver_required', {
      details: { reason: 'a flow-tool intent runs as its approver; the intent has no decided_by_user_id', actionName: intent.actionName },
    });
    return;
  }
  let outcome: Awaited<ReturnType<typeof releaseFlowToolIntent>>;
  try {
    // The approver may be on the ORG axis (an internal-IT org admin): the
    // partner-axis-only `buildApproverAuthContextForIntent` would refuse them.
    const approverAuth = await buildFlowToolApproverAuthContext(intent, intent.decidedByUserId);
    if (!approverAuth) {
      await failIntent(intent, 'actor_invalid', {
        details: {
          reason: 'the approving user is no longer active or can no longer reach the intent org',
          decidedByUserId: intent.decidedByUserId,
          actionName: intent.actionName,
        },
      });
      return;
    }
    outcome = await releaseFlowToolIntent(intent, approverAuth);
  } catch (err) {
    // The intent is already claimed (`executing`): a throw must terminalize
    // it here, never leave it for the stale-executing reaper. createFlowRun is
    // one transaction, so a throw means no run was created.
    console.error(`[IntentReleaseWorker] flow-tool release threw for intent ${intent.id}:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, { intent_id: intent.id, area: 'flow_tool_release' });
    await failIntent(intent, 'execution_error', { details: { error: err instanceof Error ? err.message : String(err) } });
    return;
  }
  if (!outcome.ok) {
    await failIntent(intent, outcome.code, { details: { ...outcome.details, actionName: intent.actionName } });
    return;
  }
  const completed = await terminalizeIntent(intent, 'completed', { executedAt: new Date(), result: outcome.result });
  if (!completed) {
    // The run exists (and a redelivery returns it: the intent id is its
    // idempotency key) but the intent did not record it — say where it is.
    const message = `[IntentReleaseWorker] Lost the executing->completed CAS for flow-tool intent ${intent.id} (run ${outcome.result.runId})`;
    console.error(message);
    captureException(new Error(message), undefined, { intent_id: intent.id, flow_run_id: outcome.result.runId, area: 'flow_tool_release' });
  }
}

export async function releaseApprovedIntent(intentId: string): Promise<void> {
  // Step 1: load the intent + its winning approval row. Both are fast local
  // reads with no external I/O, so they share one short system-scoped
  // transaction — mirrors intentOutboxPublisher.ts's phase discipline
  // (DB-only work gets its own short context; the network/tool-execution
  // step below runs in its own, entirely separate, context boundary so a
  // slow external call never pins a pooled connection idle-in-transaction).
  //
  // `intentRow` is a bare `select()` — every column rides along, including
  // Wave 5 Part B's (#3827) `policy_*` provenance columns and `decided_via`.
  // For a policy-decided intent `approvalRow` comes back null (there is no
  // `approval_requests` row by construction — see revalidateRelease.ts's
  // header), which is exactly what `revalidateApprovedIntentForRelease`
  // reads off `intent` itself to take its policy-evidence branch; no second
  // query is needed to "load the policy columns" separately.
  const { intent, winningApproval } = await withSystemDbAccessContext(async () => {
    const [intentRow] = await db
      .select()
      .from(actionIntents)
      .where(eq(actionIntents.id, intentId))
      .limit(1);
    if (!intentRow) {
      return { intent: null as ActionIntent | null, winningApproval: null };
    }
    const [approvalRow] = await db
      .select({
        id: approvalRequests.id,
        status: approvalRequests.status,
        boundArgumentDigest: approvalRequests.boundArgumentDigest,
      })
      .from(approvalRequests)
      .where(and(eq(approvalRequests.intentId, intentId), eq(approvalRequests.status, 'approved')))
      .limit(1);
    return { intent: intentRow, winningApproval: approvalRow ?? null };
  });

  if (!intent) {
    // The row is gone (erased, or an outbox row outliving its intent). There is
    // nothing to claim and nothing to CAS to failed, so log and stop rather
    // than throwing out of a BullMQ processor. #5205 W04 moved this check ahead
    // of the claim — it used to read "not found after CAS to executing".
    console.error(`[IntentReleaseWorker] intent ${intentId} not found`);
    return;
  }

  // Step 2 (spec §5.1): the single-use release guard. Zero rows = lost race
  // (expiry, cancel, a prior delivery of this exact job, or the stale-
  // executing reaper already claimed it) — exit silently. This is what
  // makes repeated/duplicate `intent_approved` enqueues safe.
  // requireNotExpired folds the deadline into the claim: an approved intent
  // cannot be claimed for execution once past its release_by lease (falling
  // back to expires_at for legacy rows with no lease — see
  // intentService.ts's transitionIntent). release_by, not
  // approval_expires_at, is what governs an already-approved intent — an
  // intent approved just before approval_expires_at gets a FRESH lease
  // starting at approval time (the "59:59 trap" — jobs/intentExpiryReaper.ts's
  // header), so it stays claimable here even though approval_expires_at has
  // since passed. Once release_by itself passes, the 30s expiry reaper
  // terminalizes the leftover approved row. Without this check an action
  // could execute after its authorization window closed.
  //
  // #5205 W04 (#5209), spec §7.3: for a TASK-LINKED intent this same claim
  // additionally carries the task's state, plan revision, deadline and target
  // detachment — one conditional UPDATE inside one transaction that also flips
  // the operation to `dispatched`, not a second claim taken afterwards.
  //
  // The load above used to sit AFTER the claim. It was moved in front of it so
  // the claim can branch on `intent.taskId` without a second read: the row's
  // content columns are DB-immutable, and nothing below reads its `status`
  // (the outcome notifier re-reads the live status itself). Query count on the
  // won path is unchanged; the lost-claim path now pays one read it did not
  // pay before, which is a path that does nothing else.
  let claimed: boolean;
  // Tool catalog W04 (#5219), Decision 5: the run frame a flow step executes
  // under (Decision 14), set only by a won flow claim.
  let flowFrame: FlowExecutionFrame | null = null;
  if (intent.requestingFlowRunId) {
    // A FLOW-originated intent takes the flow-aware claim instead of the plain
    // CAS: it re-proves, under lock, that the run is still parked on this
    // intent and that the flow, its publication, the delegator and the step's
    // pin still hold. A refusal has ALREADY cancelled the intent and written
    // the run outcome (and woken the run); `lost_race` wrote nothing and is a
    // silent no-op, never a drift cancel (quorum Q4).
    const claim = await claimFlowLinkedIntentForDispatch(intent.id);
    if (claim.claimed) {
      claimed = true;
      flowFrame = { runId: claim.runId, chainDepth: claim.chainDepth };
    } else if (claim.reason === 'run_leased') {
      // A runner slice owns the run right now (spurious wake, or the minting
      // slice has not committed its park yet). Nothing was written; throw so
      // BullMQ redelivers this release with backoff (ACTION_INTENT_JOB_ATTEMPTS).
      throw new FlowRunLeasedError(intent.id, intent.requestingFlowRunId);
    } else {
      if (claim.reason !== 'lost_race') {
        console.warn(`[IntentReleaseWorker] flow intent ${intentId} refused the dispatch claim (${claim.reason})`);
      }
      claimed = false;
    }
  } else if (isTaskLinkedIntent(intent) && intent.taskId) {
    const claim = await claimTaskLinkedIntentForDispatch({
      id: intent.id,
      orgId: intent.orgId,
      taskId: intent.taskId,
    });
    claimed = claim.won;
    if (!claim.won) {
      // A lost claim NEVER dispatches and NEVER writes a result. Record why on
      // the operation so the coordinator sees a reason rather than a stall —
      // except when another claimant already owns the row, where writing would
      // overwrite the winner's bookkeeping.
      if (claim.refusal !== 'operation_already_claimed') {
        await markOperationDispatchFailed(intent.id, `${claim.refusal}: ${claim.detail}`);
      }
      const message =
        `[IntentReleaseWorker] task-linked intent ${intentId} refused the dispatch claim `
        + `(${claim.refusal}): ${claim.detail}`;
      if (claim.refusal === 'operation_missing') {
        // A task-linked intent with NO operation row is a broken invariant, not
        // a race: `reserveOperation` commits in the same transaction as the
        // intent insert. There is also no operation row to record the reason
        // ON, so without this the intent would sit `approved` until an
        // unrelated deadline reaper noticed — up to 24 h later for an
        // `mcp_api` source — with nothing naming what actually went wrong.
        console.error(message);
        captureException(new Error(message));
      } else {
        console.warn(message);
      }
    }
  } else if (isWispServiceRestart(intent)) {
    // #12956 W02 Task 7 (plan D6): the claim and the stale-approval check, one
    // transaction. A refusal is already committed with its claim; report it
    // the way `failIntent` reports a stop before the tool ran, and stop.
    const claim = await claimWispServiceRestart(intent);
    if (claim.outcome === 'refused') {
      auditReleaseFailure(intent, claim.errorCode, { actionName: intent.actionName });
      return;
    }
    claimed = claim.outcome === 'admitted';
  } else {
    claimed = await transitionIntent(
      intentId,
      'approved',
      'executing',
      { executedAt: null, executionStartedAt: new Date() },
      { requireNotExpired: 'release' },
    );
  }
  if (!claimed) {
    return;
  }

  // Revalidation chain (spec §5 step 2) — the SHARED fail-closed checks (digest
  // still bound, tier not escalated, actor still active + org-accessible, org
  // still active, actor still holds the tool's RBAC), identical to the inline
  // chat release path (services/aiAgentSdk.ts). Each stop CASes
  // executing -> failed with the exact error_code and returns WITHOUT ever
  // calling executeTool. The rebuilt `auth` is what this worker executes under.
  const revalidation = await revalidateApprovedIntentForRelease(intent, winningApproval);
  if (!revalidation.ok) {
    // Wave-5A review fix (#3827): a kill-derived denial PAUSES, never
    // terminally fails, an already-human-approved intent — see
    // `pauseIntentForRecoverableDenial`'s header. Wisp W02 adds
    // `grant_inactive` to that set. Every other revalidation stop (digest
    // mismatch, tier escalated, actor/org invalid, rbac denied, a non-kill
    // structural policy denial, a grant CEILING violation, …) is unchanged:
    // CAS straight to `failed`.
    if (PAUSABLE_RELEASE_CODES.has(revalidation.errorCode)) {
      await pauseIntentForRecoverableDenial(intent, revalidation.errorCode, revalidation.details);
      return;
    }
    await failIntent(intent, revalidation.errorCode, { details: revalidation.details });
    return;
  }
  let { auth } = revalidation;

  // Feature maturity registry: the tool's feature was hidden after the approval (or the
  // preview list changed). Refuse terminally before any dispatch path (executeTool, the
  // headless providers, a tenant executor), never retry, and log why server-side.
  if (isToolMaturityHidden(intent.actionName)) {
    console.warn(
      `[featureMaturity] refused released intent ${intent.id} (${intent.actionName}): ${toolMaturityFeature(intent.actionName)} is hidden (not in BREEZE_PREVIEW_FEATURES)`,
    );
    await failIntent(intent, 'tool_unavailable', { details: { actionName: intent.actionName } });
    return;
  }

  // W5 PR C (#5220, Decision 8): an INVOKED-FLOW intent (a chat Tier-3
  // `flow__<slug>` call) starts a flow run with the APPROVER as its
  // triggerer. It never reaches executeTool (a flow tool is not a registered
  // tool) and never takes the inline chat release (durableRelease.ts).
  // `releaseFlowToolIntent` re-resolves the flow live for the approver, fails
  // `flow_tool_changed` on any other publication, re-runs rule 7 + the
  // ceiling for the approver, and pins the approved publication on the run
  // insert. Nothing is executed before the run row exists, so every refusal
  // is a non-attempted failure.
  if (intent.invokedFlowId) {
    await releaseInvokedFlowIntent(intent);
    return;
  }

  // #4177 (W04): a user-owned release action executes as the APPROVER, never
  // the agent (see USER_OWNED_RELEASE_ACTIONS). Fail loudly rather than
  // substitute a sentinel — a time entry with no real owner is an invoice
  // line no one can defend. Both stops are terminal (`failed`), like every
  // other structural revalidation stop: a row with no approver is not going
  // to grow one on retry.
  let approverRelease: { approverUserId: string } | undefined;
  const userOwnedKey = userOwnedReleaseKey(intent);
  if (userOwnedKey) {
    if (!intent.decidedByUserId) {
      await failIntent(intent, 'approver_required', {
        details: {
          reason: `${userOwnedKey} requires decided_by_user_id to own the created row; the intent has none`,
          actionName: intent.actionName,
        },
      });
      return;
    }
    const approverAuth = await buildApproverAuthContextForIntent(intent, intent.decidedByUserId);
    if (!approverAuth) {
      await failIntent(intent, 'actor_invalid', {
        details: {
          reason: 'the approving user is no longer active or can no longer reach the intent org',
          decidedByUserId: intent.decidedByUserId,
          actionName: intent.actionName,
        },
      });
      return;
    }
    // The approver must hold the tool's own RBAC (time_entries:write for
    // log_time_entry) — the structural agent authority check above vouched
    // for the AGENT, not for the human the row will be written under. Same
    // check revalidateRelease applies to every user-owned intent.
    const permissionDenial = await checkToolPermission(intent.actionName, intent.arguments, approverAuth);
    if (permissionDenial) {
      await failIntent(intent, 'rbac_denied', {
        details: { reason: permissionDenial, decidedByUserId: intent.decidedByUserId, actionName: intent.actionName },
      });
      return;
    }
    auth = approverAuth;
    approverRelease = { approverUserId: intent.decidedByUserId };
  }

  // Effect-digest revalidation (tier3-supervised-four-eyes design §4.1,
  // services/actionIntents/effectDigest.ts) — the TOCTOU gap argumentDigest
  // alone cannot close: an approver approves a REFERENCE ("run script <id>",
  // "send quote <id>"), and the referenced content can drift during the
  // approval window while the intent's own arguments stay byte-identical.
  //
  // That window is NOT one number. `computeExpiresAt`
  // (services/actionIntents/intentService.ts) keys it off SOURCE first and
  // approval scope only second:
  //   - `CHAT_EXPIRY_MS` (5 min)            — source `chat`, supervised
  //   - `FOUR_EYES_CHAT_EXPIRY_MS` (60 min) — source `chat`, four_eyes
  //   - `MCP_EXPIRY_MS` (24 h)              — ANY non-chat source (`mcp_api`),
  //                                           whatever the scope
  // So the worst-case drift window this check has to cover is a full DAY (an
  // `mcp_api` four_eyes intent), not an hour — matching this file's header
  // ("possibly minutes to (for `mcp_api` intents) a day"). Do not restate the
  // chat numbers as if they were universal.
  //
  // A pinned digest is ABSENT only when no resolver existed for the intent's
  // tool/action at creation (`not_applicable`), or a resolver existed but
  // couldn't resolve the target (`unresolved` — legacy pre-pinning rows, or a
  // missing/deleted target); both skip this check by design. Approval scope
  // is NOT a factor: pinning is scope-independent (changed 2026-08-06, see
  // effectDigest.ts's header) — a SUPERVISED intent whose tool has a
  // resolver (run_script is the flagship case) IS pinned and DOES run this
  // check below, same as a four_eyes intent. It used to be skipped for every
  // supervised intent when pinning was gated on
  // `approvalScope === 'four_eyes'`; that gate is gone — don't assume it's
  // still there and conclude this branch is unreachable for supervised.
  // `hasPinnedDigest` is the SHARED predicate with the inline chat release
  // path (services/aiAgentSdk.ts): the two previously guarded the same
  // invariant with different predicates (`!== null` here, truthiness there),
  // which diverged on `undefined` (a narrower select shape) — this path
  // failed CLOSED (a recompute never equals `undefined`, so EVERY pinned
  // release would have been content_changed) while the SDK failed OPEN
  // (skipped the check entirely). One predicate, one behavior.
  //
  // A pinned digest that no longer matches the freshly-recomputed one means
  // the target changed underneath the approval — fail closed, never execute.
  //
  // #3409 PR4c-1: the recompute below does not just produce a digest — for
  // run_script it reads the script row and resolves the tenant variables. That
  // work is CARRIED to executeTool as `verifiedContext` instead of being
  // thrown away and redone inside the handler, because a second read reopens
  // the very window this check just closed (the digest proves the target was
  // unchanged AS OF THE READ; a later read proves nothing).
  let verifiedContext: ToolExecutionContext | undefined;
  // A tool whose pin is MANDATORY (topology diagnose_connectivity, M4-D3) never
  // inherits the NULL-means-nothing-to-check fallback below: no pinned digest
  // is an explicit refusal, before anything executes.
  if (!hasPinnedDigest(intent) && requiresPinnedEffectDigest(intent.actionName, intent.arguments as Record<string, unknown> | null)) {
    await failIntent(intent, 'digest_required', { details: { actionName: intent.actionName } });
    return;
  }
  if (hasPinnedDigest(intent)) {
    // Runs in its own short system-scoped context (same discipline as Step 2
    // above) — this point in the function is between DB contexts (Step 2's
    // box already closed), and `db` falls back to the raw, GUC-less pool
    // outside any withDbAccessContext/withSystemDbAccessContext, which RLS
    // would silently filter to zero rows rather than error on (see db/index.ts's
    // getCurrentDb). Without this wrap every resolver would read "not found"
    // and this check would fail EVERY pinned release, not just drifted ones.
    let recomputed: { digest: string | null; context?: ToolExecutionContext };
    try {
      recomputed = await withSystemDbAccessContext(() =>
        computeEffectDigestForRelease(intent.actionName, intent.arguments, db, { intentOrgId: intent.orgId }),
      );
    } catch (err) {
      // Fail closed with a categorized code, like every other step in this
      // worker. Left unwrapped, a transient DB fault here throws out of
      // `releaseApprovedIntent` AFTER the intent has already been CASed to
      // `executing`: BullMQ retries the job, the retry's claim CAS sees
      // `executing` and returns silently, and the row then sits untouched
      // until `reapStaleExecutingIntents` flips it to
      // `failed:execution_lost` at STALE_EXECUTING_TIMEOUT_MINUTES (20).
      // That code's contract is "the worker died mid-flight, unknown whether
      // the tool ran" — but nothing ran here, so the operator signal would
      // be actively wrong AND 20 minutes late. `executed` is deliberately
      // NOT set: the digest check runs strictly before execution, so
      // `executed_at` stays null (same as the other pre-execution stops).
      console.error(
        `[IntentReleaseWorker] effect-digest recompute failed for intent ${intent.id}:`,
        err,
      );
      captureException(err instanceof Error ? err : new Error(String(err)));
      await failIntent(intent, 'digest_check_failed', {
        details: {
          actionName: intent.actionName,
          error: err instanceof Error ? err.message : String(err),
        },
      });
      return;
    }
    if (recomputed.digest !== intent.effectDigest) {
      await failIntent(intent, 'content_changed', { details: { actionName: intent.actionName } });
      return;
    }
    // Only a MATCHING digest licenses reuse: the material is what the approver
    // approved. On a mismatch we returned above and nothing is carried.
    verifiedContext = recomputed.context;
  }

  // AI script authoring W04 (#5612), spec §4.6 invariant 11: the recovery
  // prerequisite is a RELEASE precondition, read back immediately before the
  // effect. After the digest recompute (a drifted proposal never costs a
  // checkpoint), before the session gate and the dispatch (nothing mutates
  // the device without a rollback point). No-op for every non-lane intent.
  const laneCheckpoint = await ensureLaneCheckpointBeforeRelease(intent);
  if (!laneCheckpoint.ok) {
    await failIntent(intent, 'checkpoint_unavailable', {
      details: { actionName: intent.actionName, reason: laneCheckpoint.reason },
    });
    return;
  }

  // Phase-1 deferral: the headless worker still cannot run session-aware M365
  // Delegant/inline tools. Google Tier-3 tools ARE headless-executable
  // (org-keyed connection, resolved by intent.orgId) as of Phase 2, and M365
  // Tier-3 tools (the ten in M365_HEADLESS_ACTIONS, m365ToolsHeadless.ts) ARE ALSO
  // headless-executable as of Phase 2 via the control-plane
  // customer-graph-actions executor (executeM365ToolHeadless) — so gate the
  // session_required fail on "not a headless Google tool AND not a headless
  // M365 tool". See docs/superpowers/specs/
  // 2026-07-19-action-intents-phase2-google-headless-design.md.
  if (isSessionRequiredForRelease(intent.actionName)) {
    await failIntent(intent, 'session_required', { details: { actionName: intent.actionName } });
    return;
  }

  // Wave 5 Part B (#3827) final pre-effect kill read: one more fresh
  // `readAiKillState()` immediately before dispatch, for AGENT-ORIGINATED
  // releases only (review fix: an earlier version ran this unconditionally,
  // which reached human-approved chat/mcp_api releases that have never
  // consulted the kill switch and made the flag-off/human lane non-inert —
  // see the plan's dark-ship constraint). The kill switch governs autonomous
  // agent action (`checkAgentReleaseAuthority` is agent-only, and is the
  // only OTHER caller of `readAiKillState` on this path); a human who
  // clicked Approve is not "the agent" and this read must not be able to
  // pause their release. Scoped this way, everything above this line
  // (revalidation, the effect-digest recompute, its own I/O) can still take
  // real wall-clock time, during which an operator's emergency kill can land
  // — `checkAgentReleaseAuthority`'s own kill read (agentReleaseAuthority.ts)
  // only covers the window up through step 2's revalidation, not the gap
  // between there and the tool actually dispatching. Same pause semantics as
  // that read: a real kill (or a transient read failure, which
  // `readAiKillState` maps fail-closed to `killed: true`) PAUSES the intent
  // back to `approved` rather than terminally failing it — see
  // `pauseIntentForRecoverableDenial`'s header.
  if (intent.requestingAgentRunId) {
    const preDispatchKillState = await readAiKillState();
    if (preDispatchKillState.killed) {
      await pauseIntentForRecoverableDenial(intent, 'kill_switch_engaged', {
        epoch: preDispatchKillState.epoch,
        stage: 'pre_dispatch',
      });
      return;
    }
  }

  // Step 3: execute with the rebuilt context. Escape any inherited DB context,
  // then open the SAME org-scoped context a live request would use, bounded by
  // the same per-tool timeout. Headless Google tools resolve their per-tenant
  // OAuth connection by intent.orgId (fresh + re-authorized at execution);
  // headless M365 tools resolve their customer-graph-actions connection the
  // same way via the control-plane write-action service; everything else runs
  // through executeTool. A secret-bearing Google tool (google_reset_password)
  // is checked FIRST and dispatched through executeGoogleSecretToolHeadless,
  // which returns a SecretToolResult carrier instead of a plain string — this
  // is what lets Step 4 below seal the credential instead of storing the
  // tool's prose (`{raw: "...Temporary password: X..."}`) verbatim, which is
  // the confirmed plaintext leak this change closes.
  const secretAction = GOOGLE_HEADLESS_SECRET_ACTIONS[intent.actionName];

  // B-W04 (#6158, D-B29): an MCP-origin release runs inside the same Tier-3
  // lifecycle as the direct MCP call — ledger first (fail closed, nothing
  // dispatched without it), dispatch under the ledger's aiOrigin, then ledger
  // complete + `mcp.tool.<name>` audit. Wraps every dispatch branch below
  // (secret-aware Google, Google/M365 headless, external, executeTool).
  let mcpRelease: McpReleaseLifecycle | null = null;
  if (isMcpOriginIntent(intent)) {
    mcpRelease = await beginMcpReleaseLifecycle(intent, auth);
    if (!mcpRelease) {
      await failIntent(intent, 'mcp_ledger_unavailable');
      return;
    }
    auth = mcpRelease.auth;
  }
  // #10129: an AI Operator child (plan-approver `user_session`, task-linked)
  // gets the same ledger row, on a synthetic `ai_operator` session, so the
  // /ai-risk feed and its credential reveal entry list it. Same fail-closed
  // rule as the MCP ledger: no row, no dispatch.
  let operatorLedger: OperatorReleaseLedger | null = null;
  if (!mcpRelease && isOperatorOriginIntent(intent)) {
    operatorLedger = await beginOperatorReleaseLedger(intent);
    if (!operatorLedger) {
      await failIntent(intent, 'operator_ledger_unavailable');
      return;
    }
  }
  const finishReleaseLedgers = async (outcome: OperatorReleaseOutcome): Promise<void> => {
    await mcpRelease?.finish(outcome);
    await operatorLedger?.finish(outcome);
  };

  // #12956 W02 (R2): a Wisp attempt hands the handler a report callback. The
  // handler and the shared command path (deviceCommandReports.ts) call it
  // before the handler returns, so the report is held HERE before
  // `executeTool` runs artifact capture, and before the truncation and
  // `isReturnedToolError` below. `last` stands for every report the call made
  // (`mergeDeviceCommandReports`: a later report of the same command replaces
  // the earlier one; across commands the worst outcome stands). Every other
  // intent passes nothing and its handler sees exactly today's context.
  const deviceCommandReport: { last: DeviceCommandReport | null } = { last: null };
  const reportDeviceCommand = isWispAttempt(intent)
    ? (report: DeviceCommandReport): void => { deviceCommandReport.last = mergeDeviceCommandReports(deviceCommandReport.last, report); }
    : undefined;

  let carrier: SecretToolResult | null = null;
  let rawResult: string;
  // Tool catalog W01 PR B (#5216): the AUTHORITATIVE failure signal for an
  // external (BYO MCP) call, straight from `executeTenantToolDetailed`.
  // `isReturnedToolError` below is a shape heuristic written against Breeze's
  // own compact tool bodies — it keys on a JSON object carrying `error` and
  // none of `success`/`data`/`configured`. Third-party MCP bodies are not
  // ours to shape: `{"error": null, "result": {...}}` would read as a failure,
  // and an error body over the 64 KiB store cap would be suppressed by the
  // `!truncated` guard and recorded as a COMPLETION. Neither can happen when
  // the executor already told us. Stays null for every core tool.
  let externalIsError: boolean | null = null;
  // Tool catalog W04 (#5219), Decision 14: a released flow step runs inside
  // its run's flowExecutionContext frame, so every event the tool publishes
  // carries the run's ancestry (eventBus.publishEvent stamps it). The frame
  // wraps the whole dispatch, so the tool body starts inside it.
  const inFlowFrame = <T,>(fn: () => Promise<T>): Promise<T> =>
    (flowFrame ? withFlowExecutionContext(flowFrame, fn) : fn());
  try {
    if (flowFrame && isFlowBuiltinIntent(intent)) {
      // Tool catalog W05 (#5220), Decision 12: an approved Tier-3 built-in
      // flow step (an http_request write) is not a registered tool — it runs
      // in-process through executeFlowBuiltin under the run's flow principal,
      // never executeTool. It opens its own short system reads and performs
      // external I/O, so it runs outside any DB context. Its own deadline
      // (≤ 30 s for http_request) is inside the generic tool timeout.
      rawResult = await inFlowFrame(() => withToolTimeout(
        // W6 (#5221): the digest recompute's verified material (the fleet
        // built-in's script snapshot for the frozen devices) rides along.
        runOutsideDbContext(() => executeReleasedFlowBuiltin(intent, auth, verifiedContext)),
        getToolTimeout(intent.actionName),
        intent.actionName,
      ));
    } else if (secretAction) {
      carrier = await inFlowFrame(() => withToolTimeout(
        withAuthDbAccessContext(auth, () =>
          executeGoogleSecretToolHeadless(intent.actionName, intent.arguments, intent.orgId),
        ),
        getToolTimeout(intent.actionName),
        intent.actionName,
      ));
      rawResult = carrier.llmText;
    } else {
      // Tool catalog W01 PR B (#5216): an EXTERNAL (BYO MCP) tool is
      // dispatched through the tenant executor with the descriptor
      // revalidation reloaded under the rebuilt actor — never `executeTool`,
      // which knows nothing about `<slug>__<name>` names. The executor
      // already re-applies the owner predicate + kill switch at call time
      // and returns `JSON.stringify({ error })` on failure, which the
      // `tool_returned_error` classification below reads as a failed release.
      const tenantTool = revalidation.tenantTool;
      const invoke = tenantTool
        ? async () => {
            const outcome = await executeTenantToolDetailed(tenantTool, intent.arguments, auth, {
              // Tool catalog W04 (#5219): a released flow step runs on the
              // 'flow' surface, attributed to its RUN, never to the synthetic
              // flow user id.
              surface: flowFrame ? 'flow' : 'chat',
              orgId: intent.orgId,
              actor: flowFrame ? { kind: 'flow', id: flowFrame.runId } : { kind: 'user', id: auth.user.id },
            });
            externalIsError = outcome.isError;
            // Same string shape `executeTenantTool` produces, so the stored
            // result body is unchanged — only the CLASSIFICATION now comes
            // from `isError` instead of being re-derived from this string.
            return outcome.isError ? JSON.stringify({ error: outcome.text }) : outcome.text;
          }
        : isHeadlessGoogleTool(intent.actionName)
        ? () => executeGoogleToolHeadless(intent.actionName, intent.arguments, intent.orgId)
        : isHeadlessM365Tool(intent.actionName)
        ? () => executeM365ToolHeadless(intent.actionName, intent.arguments, intent.orgId, intent.id)
        : // The context bag is ALWAYS passed on this path (P2-5, #4192): every
          // call the durable worker makes IS the release of an approved
          // intent, and `actionIntentId` is how a handler that may only run
          // as such a release names the approval it is executing —
          // `manage_ai_agents:authorize_supervised_key` stamps it onto the
          // graduation row and re-checks its org. `verifiedRunScript` keeps
          // its previous "only when something was actually verified"
          // semantics, so no existing handler observes a change: it reads
          // `context?.verifiedRunScript`, which is still undefined here
          // unless the effect-digest recompute produced one.
          //
          // Gating the bag on the tool name was considered and rejected:
          // passing it unconditionally is structurally unobservable to every
          // other tool, while a name gate would have to be edited by the next
          // consumer. Exactly TWO core handlers declare a third parameter at
          // all — `run_script` (`aiToolsScripts.ts`, reads `verifiedRunScript`)
          // and `manage_ai_agents`; every other core handler is a
          // two-parameter function, which ignores a third argument
          // structurally, and EXTENSION handlers are called with exactly two
          // arguments by construction (`aiTools.ts`, "Only CORE handlers
          // receive the execution context"). The no-verified-material case in
          // this file's suite asserts the bag's EXACT shape, so a future field
          // cannot ride along unnoticed.
          //
          // `releaseDecision` (#5645) rides with it on the same terms: it is
          // the intent's own decision record (approval scope + decided_via),
          // which `run_script`'s proposal branch turns into the execution
          // row's spec §4.1 `approval_method` — so a reviewer-decided lane
          // run reads as `unattended_reviewer_gated` instead of the
          // constant it used to be stamped with.
          //
          // #11861: the arguments are the stored ones, except that a pre-change
          // AI time-entry proposal drops its two retired keys
          // (intentReleaseLegacyArgs.ts; delete once none remain pending).
          () =>
            executeTool(intent.actionName, releaseArgumentsForStoredIntent(intent), auth, {
              // B-W04: MCP has no session anchor — same binding as the direct path.
              ...(mcpRelease && isTopologyAiToolName(intent.actionName)
                ? { topologyBinding: { kind: 'mcp_site_key' as const } }
                : {}),
              ...(reportDeviceCommand ? { reportDeviceCommand } : {}),
              context: {
                ...verifiedContext,
                actionIntentId: intent.id,
                releaseDecision: { approvalScope: intent.approvalScope, decidedVia: intent.decidedVia ?? null },
                intentSource: intent.source,
                // #4177: present ONLY for a user-owned release (above); the
                // handler asserts the auth it got is this approver and stamps
                // `source: 'ai_suggested'`. Spread so the no-swap case keeps
                // the exact bag shape the existing suite pins.
                ...(approverRelease ? { approverRelease } : {}),
              },
            });
      rawResult = await inFlowFrame(() => withToolTimeout(
        // Review R1 (#6671 shape): a topology diagnostic release re-checks
        // topology AI availability inside its start transaction, under the
        // org lock. Its partner-axis preconditions are resolved HERE, before
        // the release context opens, and carried in — never read through a
        // second pooled connection while that lock is held. A no-op for
        // every other action.
        //
        // #7918: a CORE tool that declares `selfManagedDbContext` (run_script,
        // the screen and agent-management tools, …) opens its own short
        // contexts and waits on the device with none held. Wrapping it here
        // would pin this release's connection idle in transaction for the
        // whole wait — the production idle-in-transaction timeout killed it
        // after one minute. The same predicate the chat wrapper and the MCP
        // route use; external/Google/M365 tools are never self-managed.
        withTopologyReleasePreconditions(intent.actionName, intent.orgId, () =>
          (!tenantTool && !isHeadlessGoogleTool(intent.actionName) && !isHeadlessM365Tool(intent.actionName)
            && toolManagesDbContext(aiTools.get(intent.actionName), intent.arguments)
            ? runOutsideDbContext(invoke)
            : withAuthDbAccessContext(auth, invoke))),
        getToolTimeout(intent.actionName),
        intent.actionName,
      ));
    }
  } catch (err) {
    await finishReleaseLedgers({ status: 'failure', error: err });
    // The backend dispatch guard refused right before the outbound mutation:
    // nothing was sent, so this is a clean, non-retried terminal failure that
    // keeps its typed payload (not `executed`, no rethrow).
    const refusal = callerRefusal(err);
    if (refusal) {
      await failIntent(intent, CALLER_VERIFICATION_REQUIRED_CODE, {
        details: { requiresCallerVerification: refusal.requiresCallerVerification },
        mcpLifecycleAudited: mcpRelease !== null,
      });
      return;
    }
    if (err instanceof FlowBuiltinNotRunError) {
      // Tool catalog W05 (#5220): the approved built-in step could not be
      // started (its run/step is gone, or the principal is not the run's).
      // Nothing was sent: a clean failure, never `executed`.
      await failIntent(intent, 'flow_builtin_not_run', {
        details: { reason: err.message },
        mcpLifecycleAudited: mcpRelease !== null,
      });
      return;
    }
    if (err instanceof GoogleConnectionUnavailableError || err instanceof M365ConnectionUnavailableError) {
      // The org's Google/M365 connection is missing/rotated/inactive (or the
      // M365 write-action ladder refused for a connection-level reason:
      // disabled/rate-limited/executor-down) at release time — no API call
      // was made. Fail closed with a distinct, categorized code.
      await failIntent(intent, 'connection_unavailable', {
        details: { actionName: intent.actionName },
        mcpLifecycleAudited: mcpRelease !== null,
      });
      return;
    }
    console.error(`[IntentReleaseWorker] tool execution threw for intent ${intent.id}:`, err);
    // #12956 W02 (wave map C7 "Disposition"): a device-command report that
    // arrived before the throw decides how a Wisp attempt ended. The handler
    // reports before artifact capture, so this worker's own tool timeout
    // firing during capture must not turn an agent's explicit failure into
    // `indeterminate`. A report that reads as completed keeps the path below.
    const reported = isWispAttempt(intent) && deviceCommandReport.last
      ? classifyWispDisposition({
        kind: 'tool_returned',
        toolName: intent.actionName,
        report: deviceCommandReport.last,
        returnedError: false,
      })
      : null;
    if (reported && 'status' in reported && reported.status === 'failed') {
      const failed = await terminalizeIntent(intent, 'failed', {
        executedAt: returnedErrorExecutedAt(reported.disposition),
        errorCode: 'tool_returned_error',
        wispDispatch: reported.disposition,
      });
      if (failed) {
        auditReleaseFailure(intent, 'tool_returned_error', {
          returnedError: true,
          thrownAfterReport: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    await failIntent(intent, 'execution_error', {
      details: { error: err instanceof Error ? err.message : String(err) },
      executed: true,
    });
    return;
  }

  // #12956 W03b (plan D5 step 8, D7): everything after the tool returned is
  // the terminal tail, shared with the unattended Wisp delivery and the stale
  // reaper's accepted-result branch.
  await completeReleasedIntent(intent, {
    rawResult,
    carrier,
    externalIsError,
    deviceCommandReport: deviceCommandReport.last,
    finishReleaseLedgers,
  });
}

/**
 * #12956 W03b (plan D5 step 8, D7): the inputs of the terminal tail. What the
 * tool returned (`rawResult`, or a secret-bearing `carrier`), the external
 * executor's own failure flag, the device-command report a Wisp attempt's
 * handler made, and the ledger closer (a no-op outside MCP/Operator origins).
 */
export interface ReleasedToolOutcome {
  rawResult: string;
  carrier?: SecretToolResult | null;
  externalIsError?: boolean | null;
  deviceCommandReport?: DeviceCommandReport | null;
  finishReleaseLedgers?: (outcome: OperatorReleaseOutcome) => Promise<void>;
}

/**
 * #12956 W03b (plan D5 step 8, D7): the terminal tail of a release, from the
 * moment the tool returned: cap and seal the result, classify it (a Wisp
 * attempt from its device-command report), record the task-operation outcome,
 * move the intent `executing -> completed|failed` (`terminalizeIntent`, which
 * takes the Wisp operation lock itself), open the fix watch on a completed
 * Wisp restart, and audit. Called by `releaseApprovedIntent`, by the
 * unattended Wisp delivery once the device answered, and by the stale reaper
 * for a bound command with an accepted result. Idempotent: a second caller
 * loses the terminal compare-and-set and writes nothing on the intent.
 */
export async function completeReleasedIntent(intent: ActionIntent, outcome: ReleasedToolOutcome): Promise<void> {
  const { rawResult } = outcome;
  const carrier = outcome.carrier ?? null;
  const externalIsError = outcome.externalIsError ?? null;
  const deviceCommandReport: { last: DeviceCommandReport | null } = { last: outcome.deviceCommandReport ?? null };
  const finishReleaseLedgers = outcome.finishReleaseLedgers ?? (async () => {});

  // Step 4: cap the result to 64 KiB; oversize -> {truncated:true}, which
  // still counts as a completion, never a failure. A carrier result (secret-
  // bearing Google tool) is sealed HERE via sealToolSecrets rather than
  // normalized as prose — this is the fix for the confirmed leak: previously
  // normalizeToolResult wrapped the carrier's llmText prose as {raw: "..."},
  // which sealActionResultSecrets below is a no-op on (its `result.action`
  // gate only matches the M365 structured shape), so the credential was
  // stored in the clear.
  const resultBytes = Buffer.byteLength(rawResult, 'utf8');
  const truncated = resultBytes > MAX_RESULT_BYTES;

  let storedResult: Record<string, unknown>;
  if (truncated) {
    storedResult = { truncated: true };
  } else if (carrier) {
    storedResult = sealToolSecrets(carrier).sealedResult;
  } else {
    // #10385: a paged tool's page-resume descriptor is chat-compaction input,
    // not part of the result — keep it out of the stored record.
    storedResult = normalizeToolResult(stripPageResumeJson(rawResult));
  }

  // A tool that returned an error body (not a throw) is a FAILED release, not a
  // completion — mirrors the chat SDK's isError handling. Store the result for
  // diagnosis but terminalize as failed:tool_returned_error. For a carrier this
  // checks rawResult === carrier.llmText: an error carrier's llmText keeps the
  // errorString() JSON shape ({error, message}), so the existing detection
  // still applies unchanged.
  // `externalIsError` (when set) OVERRIDES both the heuristic and the
  // truncation guard — see its declaration. A truncated external error body is
  // still a failed release; it just stores `{truncated:true}` as its evidence.
  let returnedToolError = externalIsError ?? (!truncated && isReturnedToolError(rawResult));
  // #12956 W02 (R2, R3; plan D4): a Wisp attempt is classified from typed
  // evidence. For a tool that reports its device command (`manage_services`)
  // the report alone decides both the disposition and completed vs failed —
  // `returnedToolError` (the string heuristic, skipped past 64 KiB, blind to a
  // failure carrying only `stderr`, and reading a captured artifact rather than
  // the result) is passed only for any other tool, which has no report.
  let wispDispatch: WispDispatchDisposition | undefined;
  if (isWispAttempt(intent)) {
    const decision = classifyWispDisposition({
      kind: 'tool_returned',
      toolName: intent.actionName,
      report: deviceCommandReport.last,
      returnedError: returnedToolError,
    });
    wispDispatch = decision.disposition;
    returnedToolError = 'status' in decision && decision.status === 'failed';
  }
  // B-W04: close the MCP-origin lifecycle (and #10129's Operator ledger) with
  // the release's own classification. A secret-bearing result is never
  // recorded on the ledger or the audit.
  await finishReleaseLedgers(returnedToolError
    ? { status: 'failure', error: new Error('tool_returned_error') }
    : carrier || isSecretBearingTool(intent.actionName)
      ? { status: 'success' }
      : { status: 'success', ledgerResult: compactToolResultForChat(intent.actionName, rawResult) });
  if (returnedToolError) {
    try {
      assertNoPlaintextSecret(intent.actionName, storedResult);
    } catch (err) {
      await failOnPlaintextSecretGuard(intent, err);
      return;
    }
    // #5205 W04 (#5209): the operation row records the outcome BEFORE the CAS
    // is attempted, so a lost race cannot discard it (baseline §4).
    await persistTaskOperationOutcome(intent, storedResult, true);
    // W07 (#4176, W00 C9): a held AI reply records its hold code.
    const returnedErrorCode = ticketReplyHoldErrorCode(intent.actionName, storedResult) ?? 'tool_returned_error';
    const failed = await terminalizeIntent(intent, 'failed', {
      executedAt: returnedErrorExecutedAt(wispDispatch),
      errorCode: returnedErrorCode,
      result: storedResult,
      wispDispatch,
    });
    if (failed) {
      auditReleaseFailure(intent, returnedErrorCode, { returnedError: true });
    } else {
      // Lost the CAS after the tool ran — the side effect happened; surface it.
      // The operation row above already holds the result, so this is now a
      // reporting gap on the INTENT only, not a lost outcome.
      console.error(
        `[IntentReleaseWorker] Lost the executing->failed CAS for intent ${intent.id} after a returned tool error`,
      );
    }
    return;
  }

  // Seal any secret fields (reset_password temporaryPassword) before storage.
  // Re-check the size cap afterwards: ciphertext is larger than plaintext.
  // sealActionResultSecrets is a no-op on an already-sealed carrier result
  // (its `result.action` gate does not match), so this cannot double-seal —
  // it still covers the M365 structured shape, which is sealed independently.
  let finalResult = sealActionResultSecrets(storedResult);
  if (Buffer.byteLength(JSON.stringify(finalResult), 'utf8') > MAX_RESULT_BYTES) {
    if (TEMP_PASSWORD_ENC_KEY in finalResult) {
      console.warn(
        `[IntentReleaseWorker] Dropping sealed credential for intent ${intent.id} — result exceeded the size cap`,
      );
    }
    finalResult = { truncated: true };
  }
  try {
    assertNoPlaintextSecret(intent.actionName, finalResult);
  } catch (err) {
    await failOnPlaintextSecretGuard(intent, err);
    return;
  }
  // #5205 W04 (#5209), spec §6.3 / baseline §4: execution reference + bounded
  // result land on the operation row in their own write, BEFORE the intent CAS
  // is attempted. The intent is terminal-and-immutable the moment it moves, and
  // the losing-CAS path below used to drop the result entirely.
  await persistTaskOperationOutcome(intent, finalResult, false);

  let fixWatchId: string | null = null;
  const completed = await terminalizeIntent(
    intent,
    'completed',
    { executedAt: new Date(), result: finalResult, wispDispatch },
    async (anchor) => {
      fixWatchId = await watchReleasedIntent(intent, anchor);
    },
  );

  if (!completed) {
    // Lost the executing -> completed CAS AFTER the tool already ran (via
    // executeTool or executeGoogleToolHeadless) and had its real-world side
    // effect (e.g. the stale-executing reaper beat
    // us to failed:execution_lost on an extremely slow tool call, or a
    // duplicate delivery raced this one to the terminal state first). The
    // side effect already happened and cannot be undone; there is nothing
    // more to CAS, but this is worth surfacing — it means the result this
    // execution produced is not recorded anywhere on the intent.
    console.error(
      `[IntentReleaseWorker] Lost the executing->completed CAS for intent ${intent.id} — `
      + 'a reaper or duplicate delivery likely already terminalized it; the tool DID execute',
    );
    captureException(new Error(`intent ${intent.id} executed but lost the completed CAS`));
    // #5205 W04 (#5209): write the outcome AGAIN on the losing path. It already
    // landed above, but repeating it here is deliberate — the reaper may have
    // stamped `unknown` in between, and `recordOperationResult` is rank-ordered
    // so a definite outcome overwrites `unknown` while `unknown` never
    // overwrites a definite one. This is the exact hole baseline §4 documented:
    // "the result this execution produced is not recorded anywhere".
    await persistTaskOperationOutcome(intent, finalResult, false);
    return;
  }

  // STRICTLY after the terminal transaction closed: `bullmqQueue.ts`'s #1105
  // tripwire throws (in strict mode) on a `queue.add` inside a held DB
  // context, and pinning a pooled connection across a Redis round trip is
  // what that tripwire exists to prevent. Swallowed on failure for the same
  // reason `scheduleFixWatch` swallows: the watch row is committed, and
  // `recoverStrandedFixWatches` re-adds its job within PENDING_RECOVERY_MS —
  // failing an action that already had its real-world effect would be far
  // worse than a two-minute-late verification.
  if (fixWatchId) {
    try {
      await enqueueFixWatchPhase1(fixWatchId);
    } catch (err) {
      console.error(
        `[IntentReleaseWorker] Failed to enqueue the fix watch for intent ${intent.id} — the recovery sweep will re-add it:`,
        err,
      );
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  }

  try {
    recordActionIntentEvent({
      orgId: intent.orgId,
      intentId: intent.id,
      actionName: intent.actionName,
      argumentDigest: intent.argumentDigest,
      source: intent.source,
      outcome: 'executed',
      details: { truncated, resultBytes },
    });
  } catch (err) {
    console.error(`[IntentReleaseWorker] Failed to write success audit for intent ${intent.id}:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
}

/**
 * The run + agent behind an agent-originated intent, loaded under GENUINE
 * system scope. `runOutsideDbContext` first is load-bearing: a bare system
 * wrapper inside an ambient context is a passthrough (db/index.ts), and while
 * this worker normally runs contextless, the notify path must stay correct if
 * it is ever invoked from inside a request transaction.
 */
async function loadRunAndAgent(runId: string): Promise<{
  run: {
    id: string;
    agentId: string;
    /**
     * The MERGED recipient set from the run's immutable snapshot — the only
     * correct source. `ai_agents.recipients` on the row `run.agent_id` points
     * at is always the PARTNER BASELINE (resolveEffectiveAgentSystem pins
     * `agentId: partnerRow.id`), so using it silently drops every recipient an
     * organization added through its override, and notifies nobody at all when
     * only the override configured any. `mergeAgentPolicies` already unions
     * the two sets into `effective.recipients`.
     */
    recipients: Partial<AiAgentRecipients>;
  } | null;
  agent: {
    id: string;
    orgId: string | null;
    partnerId: string | null;
    recipients: Partial<AiAgentRecipients>;
  } | null;
}> {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const [run] = await db
        .select({
          id: aiAgentRuns.id,
          agentId: aiAgentRuns.agentId,
          policySnapshot: aiAgentRuns.policySnapshot,
        })
        .from(aiAgentRuns)
        .where(eq(aiAgentRuns.id, runId))
        .limit(1);
      if (!run) return { run: null, agent: null };
      const [agent] = await db
        .select({
          id: aiAgents.id,
          orgId: aiAgents.orgId,
          partnerId: aiAgents.partnerId,
          recipients: aiAgents.recipients,
        })
        .from(aiAgents)
        .where(eq(aiAgents.id, run.agentId))
        .limit(1);
      return {
        run: {
          id: run.id,
          agentId: run.agentId,
          recipients: run.policySnapshot?.effective?.recipients ?? {},
        },
        agent: agent ?? null,
      };
    }));
}

/**
 * The identity of an outcome notification, for dedupe purposes — deliberately
 * NOT the raw status (#4465).
 *
 * One autonomy intent carries TWO outbox rows (`intent_created` and
 * `intent_approved`, both written by `createActionIntent`), so
 * `releaseAndNotify` runs twice for it by design — the second is a backstop
 * for the first — and outbox delivery is at-least-once on top of that. The
 * release itself is CAS-guarded and safely idempotent; this key is the only
 * thing that makes the NOTIFICATION idempotent too. Keying it on
 * `intent.status` broke that the moment the status advanced between the two
 * reads (the CAS loser observes `approved` while the winner is still
 * executing; the winner then observes `completed`), ringing the bell twice
 * for one outcome.
 *
 * Collapsing to a class keeps the property the status key was protecting — a
 * later, MATERIALLY DIFFERENT outcome must still be able to correct an earlier
 * one — without paying a bell for each intermediate observation of the same
 * one:
 *
 * | status          | class       | shares a key with `granted`? | why                                                             |
 * |-----------------|-------------|------------------------------|-----------------------------------------------------------------|
 * | approved        | `waiting`   | no                           | approved, but the release did not start it (paused); it can start later, or not at all |
 * | executing       | `granted`   | —                            | approved and running                                            |
 * | completed       | `granted`   | yes (silent)                 | same outcome, settled as expected                               |
 * | failed          | `failed`    | no (corrects it)             | approved but did NOT run — the earlier "is now running" was wrong |
 * | rejected        | `rejected`  | no                           | terminal negative decision                                      |
 * | cancelled       | `cancelled` | no                           | terminal, withdrawn                                             |
 * | expired         | `expired`   | no                           | terminal: nobody decided, or approved and never started         |
 * | anything else   | `update`    | no                           | unknown/pending — say only what is certain, and never share a key with a real outcome |
 *
 * "no" means only that the two do not share a key — not that both bells
 * normally ring. `rejected` genuinely cannot follow `granted` (a rejected
 * intent is never released), but `cancelled` CAN:
 * `cancelActionIntent` transitions from `['pending_approval', 'approved']`
 * (intentService.ts), so an approver can withdraw an intent that already rang
 * a `granted` bell. `granted` -> `failed` and `granted` -> `cancelled` are
 * therefore both real corrections that must survive the dedupe.
 *
 * #4798: `cancelActionIntent` now writes its own `intent_cancelled` outbox row
 * (in the same transaction as the CAS, mirroring `intent_created` /
 * `intent_approved`) instead of relying solely on a late delivery of some
 * OTHER event (e.g. an `intent_expired` row processed after the cancel
 * landed) to surface the correction. Keeping `cancelled` in its own class is
 * what makes both paths — the dedicated event and a stale late delivery —
 * able to correct an earlier `granted` bell without duplicating it.
 *
 * Every unknown status shares the one `update` key on purpose: they all render
 * the same "changed state" copy, so a second one is noise, not news.
 *
 * Repeating the SAME class always dedupes — that is what makes the intentional
 * duplicate delivery silent.
 */
const OUTCOME_CLASS_BY_STATUS: Record<ActionIntentStatus, string> = {
  // Not yet an outcome. Shares the catch-all key so the generic "changed
  // state" copy can never ring twice.
  pending_approval: 'update',
  approved: 'waiting',
  executing: 'granted',
  completed: 'granted',
  failed: 'failed',
  rejected: 'rejected',
  cancelled: 'cancelled',
  expired: 'expired',
};

function outcomeNotificationClass(status: string): string {
  // The Record is exhaustive over ActionIntentStatus ON PURPOSE: a 9th status
  // added to the enum is a COMPILE error here until somebody decides whether
  // it corrects an earlier bell or is the same outcome seen again. The runtime
  // fallback is for a value the DB holds that the type does not (drift, or a
  // rollback across a status-adding deploy) — not a substitute for that
  // decision.
  return OUTCOME_CLASS_BY_STATUS[status as ActionIntentStatus] ?? 'update';
}

/**
 * An `expired` intent that carries a decision was approved: only its release
 * lease ran out. `decided_at` is written with a decision and never by an
 * expiry (services/actionIntents/intentExpiry.ts).
 */
const APPROVED_NOT_STARTED = 'was approved but did not start within its time limit, and will not run. Request it again if it is still needed.';

/**
 * Same status switch the requester path uses below — the copy MUST derive
 * from the freshly re-read `intent.status`, never the outbox event (see the
 * long rationale in notifyRequesterOfOutcome) — but worded for a recipient
 * who never asked for anything: an AGENT proposed this, a human decided it.
 */
function agentOutcomeCopy(intent: { targetSummary: string; status: string; decidedAt: Date | null }): {
  title: string;
  message: string;
  priority: 'normal' | 'high';
} {
  const summary = intent.targetSummary;
  switch (intent.status) {
    case 'approved':
      return { title: 'Agent action approved', message: `${summary} was approved and is waiting to start.`, priority: 'normal' };
    case 'executing':
      return { title: 'Agent action approved', message: `${summary} was approved and is now running.`, priority: 'normal' };
    case 'completed':
      return { title: 'Agent action completed', message: `${summary} was approved and has finished.`, priority: 'normal' };
    case 'failed':
      // Approved but did not run. The distinction matters most here.
      return { title: 'Agent action failed', message: `${summary} was approved but could not run.`, priority: 'high' };
    case 'rejected':
      return { title: 'Agent proposal denied', message: `${summary} was denied and will not run.`, priority: 'normal' };
    case 'cancelled':
      return { title: 'Agent proposal cancelled', message: `${summary} was cancelled and will not run.`, priority: 'normal' };
    case 'expired':
      if (intent.decidedAt) {
        return { title: 'Agent action did not start', message: `${summary} ${APPROVED_NOT_STARTED}`, priority: 'high' };
      }
      return { title: 'Agent proposal expired', message: `${summary} expired before anyone decided and will not run.`, priority: 'normal' };
    default:
      return { title: 'Agent proposal update', message: `${summary} changed state.`, priority: 'normal' };
  }
}

/**
 * #12956 W03b (plan D11): the outcome copy of a restart Wisp's policy
 * decided (no person approved it). Says only what is known: "Wisp restarted"
 * only with the device's own `completed` answer; no codes, no ids. A
 * person-approved Wisp attempt keeps `agentOutcomeCopy`.
 */
function wispUnattendedOutcomeCopy(
  intent: { status: string; errorCode: string | null; wispDispatch: string | null },
  service: string,
  device: string,
  reasonInWords: (errorCode: string) => string | null,
): { title: string; message: string; priority: 'normal' | 'high' } {
  const target = `${service} on ${device}`;
  if (intent.status === 'cancelled') {
    const words = intent.errorCode ? reasonInWords(intent.errorCode) : null;
    return {
      title: 'Wisp did not restart a service',
      message: words ? `Wisp did not restart ${target}: ${words}.` : `Wisp did not restart ${target}.`,
      priority: 'normal',
    };
  }
  if (intent.status === 'failed' && intent.errorCode === WISP_NOT_DELIVERED_ERROR_CODE) {
    return {
      title: 'Wisp did not restart a service',
      message: `Wisp did not restart ${target}: the device could not be reached.`,
      priority: 'normal',
    };
  }
  if (intent.wispDispatch === 'indeterminate') {
    return {
      title: 'Wisp could not confirm a restart',
      message: 'Wisp could not confirm whether this restart ran. Unattended restarts are paused here until someone reviews it.',
      priority: 'high',
    };
  }
  if (intent.status === 'completed' && intent.wispDispatch === 'dispatched') {
    return {
      title: 'Wisp restarted a service',
      message: `Wisp restarted ${target}. Checking that it stays running.`,
      priority: 'normal',
    };
  }
  if (intent.status === 'failed' && intent.wispDispatch === 'dispatched') {
    return { title: 'Wisp restart failed', message: `Wisp's restart of ${target} failed.`, priority: 'high' };
  }
  if (intent.status === 'approved' || intent.status === 'executing') {
    return { title: 'Wisp is handling a restart', message: 'Handled by Wisp under your policy, in progress.', priority: 'normal' };
  }
  return { title: 'Wisp did not restart a service', message: `Wisp did not restart ${target}.`, priority: 'normal' };
}

type WispOutcomeCopy = { title: string; message: string; priority: 'normal' | 'high' };

/**
 * The D11 copy for one policy-decided Wisp row: the service as proposed and
 * the device's name, read here, for each recipient.
 *
 * The device is named only while it still belongs to the intent's
 * organization (wave map C8): a device moved since is another
 * organization's, and its name there is never sent to this one's
 * recipients. And it is named only to a recipient who can currently see the
 * device's site: an organization member whose membership lists sites
 * (`organization_users.site_ids`) that exclude it gets the same sentence
 * with "the device". A partner user reaches every site of an organization
 * their access covers, as everywhere else.
 */
async function wispUnattendedCopiesFor(
  intent: {
    orgId: string;
    status: string;
    errorCode: string | null;
    wispDispatch: string | null;
    arguments: unknown;
    scopeDeviceId: string | null;
  },
  userIds: readonly string[],
): Promise<(userId: string) => WispOutcomeCopy> {
  const args = (intent.arguments ?? {}) as Record<string, unknown>;
  const service = typeof args.serviceName === 'string' && args.serviceName.length > 0 ? args.serviceName : 'a service';
  const { wispWithdrawalReasonInWords } = await import('../services/wisp/unattendedDelivery');
  const copyNaming = (device: string) => wispUnattendedOutcomeCopy(intent, service, device, (errorCode) => {
    const reason = parseWispWithdrawnErrorCode(errorCode);
    return reason ? wispWithdrawalReasonInWords(reason) : null;
  });
  const generic = copyNaming('the device');
  if (!intent.scopeDeviceId || userIds.length === 0) return () => generic;

  const deviceId = intent.scopeDeviceId;
  const { row, restricted } = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const [device] = await db.select({ hostname: devices.hostname, displayName: devices.displayName, siteId: devices.siteId })
      .from(devices)
      .where(and(eq(devices.id, deviceId), eq(devices.orgId, intent.orgId)))
      .limit(1);
    if (!device) return { row: undefined, restricted: new Set<string>() };
    const memberships = await db.select({ userId: organizationUsers.userId, siteIds: organizationUsers.siteIds })
      .from(organizationUsers)
      .where(and(eq(organizationUsers.orgId, intent.orgId), inArray(organizationUsers.userId, [...userIds])));
    const blocked = new Set<string>();
    for (const membership of memberships) {
      const allowed = membership.siteIds;
      if (allowed && !allowed.includes(device.siteId)) blocked.add(membership.userId);
    }
    return { row: device, restricted: blocked };
  }));
  const name = row?.displayName || row?.hostname;
  if (!name) return () => generic;
  const named = copyNaming(name);
  return (userId) => (restricted.has(userId) ? generic : named);
}

/** A row Wisp's policy decided (no person approved it): its own claim, copy and notification rules (W03b). */
function isWispPolicyDecided(row: { decidedVia: string | null; triggerKind: string | null } | null | undefined): boolean {
  return row?.decidedVia === 'policy' && row.triggerKind === 'wisp_assessment';
}

/** The statuses of a policy-decided Wisp row that are its final outcome (D11). */
const WISP_FINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'expired', 'rejected']);

/**
 * The approver's free-text deny reason for an intent, or null when none.
 * Best-effort: it only decorates the notification, so a failed read degrades
 * to the plain copy rather than throwing the job into retries. A refused
 * approve (refusal_reason set) is excluded — its decision_reason is the
 * approve-time note, not a denial reason.
 */
async function loadDenyReason(intentId: string): Promise<string | null> {
  try {
    const [row] = await withSystemDbAccessContext(() =>
      db
        .select({ decisionReason: approvalRequests.decisionReason })
        .from(approvalRequests)
        .where(
          and(
            eq(approvalRequests.intentId, intentId),
            eq(approvalRequests.status, 'denied'),
            isNull(approvalRequests.refusalReason),
          ),
        )
        .limit(1));
    return row?.decisionReason?.trim() || null;
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    return null;
  }
}

/**
 * Tell the requester how their intent ended.
 *
 * The point of doing this from the outbox rather than inline at decide time:
 * the requester's chat turn is usually long over by then
 * (aiAgentSdk.ts:1030-1040), which is exactly why they never learned the
 * outcome before wave 2.
 *
 * Reads the intent fresh instead of trusting the job payload. Outbox rows are
 * delivered at-least-once and can be processed well after the fact, so the
 * status on the row is the truth and the event is only a nudge to go look.
 */
async function notifyRequesterOfOutcome(
  intentId: string,
  eventType: 'intent_approved' | 'intent_rejected' | 'intent_expired' | 'intent_cancelled' | 'intent_completed' | 'intent_failed',
): Promise<void> {
  const [intent] = await withSystemDbAccessContext(() =>
    db
      .select({
        id: actionIntents.id,
        orgId: actionIntents.orgId,
        requestedByUserId: actionIntents.requestedByUserId,
        targetSummary: actionIntents.targetSummary,
        status: actionIntents.status,
        approvalScope: actionIntents.approvalScope,
        requestingAgentRunId: actionIntents.requestingAgentRunId,
        requestingClientLabel: actionIntents.requestingClientLabel,
        source: actionIntents.source,
        originPrincipalKind: actionIntents.originPrincipalKind,
        originPrincipalId: actionIntents.originPrincipalId,
        actionName: actionIntents.actionName,
        arguments: actionIntents.arguments,
        riskTier: actionIntents.riskTier,
        correlationId: actionIntents.correlationId,
        partnerId: actionIntents.partnerId,
        decidedVia: actionIntents.decidedVia,
        triggerKind: actionIntents.triggerKind,
        decidedAt: actionIntents.decidedAt,
        errorCode: actionIntents.errorCode,
        wispDispatch: actionIntents.wispDispatch,
        scopeDeviceId: actionIntents.scopeDeviceId,
      })
      .from(actionIntents)
      .where(eq(actionIntents.id, intentId))
      .limit(1));

  if (!intent) {
    // Outboxed and then deleted: a genuine anomaly, not an expected case.
    captureException(new Error(`intent ${intentId} not found for outcome notification`));
    return;
  }

  // Tool catalog W04 (#5219): a flow-origin intent has no requester and no
  // agent recipients — the run's step timeline is its outcome surface (the
  // terminal transition already woke the run). Notify nobody.
  if (intent.source === 'flow') return;

  // B-W04 (#6158, D-B29): an MCP-origin intent that ended without executing
  // still gets the uniform `mcp.tool.<name>` failure audit the direct MCP path
  // would have written. Deduped inside the writer (at-least-once delivery).
  if (isMcpOriginIntent(intent)
    && (intent.status === 'rejected' || intent.status === 'expired' || intent.status === 'cancelled')) {
    await writeMcpIntentOutcomeAudit(intent, intent.status);
  }
  // Agent-originated intent (wave 3b): a headless proposal has NO requester,
  // so "the requester was watching" is false at every approval scope — this
  // branch must run BEFORE both the four_eyes early-out and the
  // no-human-requester guard below, either of which would swallow it. Notify
  // the agent's validated recipients, resolved against LIVE membership
  // (resolveRecipientUserIds), never the raw stored ids. Copy derives from
  // the re-read intent.status exactly like the requester path, because the
  // outbox event may be late or release may have failed after approval.
  if (!intent.requestedByUserId && intent.requestingAgentRunId) {
    const { run, agent } = await loadRunAndAgent(intent.requestingAgentRunId);
    if (!run || !agent) return;
    // Merged set from the run snapshot, not the baseline agent row's column
    // (see loadRunAndAgent). resolveRecipientUserIds ignores the owner fields
    // of its first argument and re-derives membership against the intent org.
    const userIds = await resolveRecipientUserIds(
      { orgId: agent.orgId, partnerId: agent.partnerId, recipients: run.recipients },
      intent.orgId,
    );
    const wispUnattended = isWispPolicyDecided(intent);
    const copyFor = wispUnattended
      ? await wispUnattendedCopiesFor(intent, userIds)
      : (() => { const copy = agentOutcomeCopy(intent); return () => copy; })();
    // #12956 W03b (plan D11, B25): a restart Wisp's policy decided gets at
    // most one in-progress bell (D11's sentence, its own key) and exactly one
    // final bell keyed by its outcome class. The final bell comes from the
    // durable terminal event (processIntentReleaseJob), so a worker that dies
    // after ending the attempt, or an attempt the reaper settles, is still
    // told, and an in-progress bell never suppresses it.
    const dedupeClass = wispUnattended && !WISP_FINAL_STATUSES.has(intent.status)
      ? 'wisp_in_progress'
      : outcomeNotificationClass(intent.status);
    for (const userId of userIds) {
      const { title, message, priority } = copyFor(userId);
      // runOutsideDbContext first — a bare system wrapper inside an ambient
      // request context is a passthrough, and this is a cross-user insert.
      await runOutsideDbContext(() =>
        withSystemDbAccessContext(() =>
          createNotification({
            userId,
            orgId: intent.orgId,
            type: 'ai',
            priority,
            title,
            message: `${intent.requestingClientLabel ?? 'AI agent'}: ${message}`,
            link: `/ai-agents/runs/${run.id}`,
            metadata: { intentId: intent.id, agentId: agent.id, agentRunId: run.id, status: intent.status },
            // Outcome-CLASS scoped, never status-scoped (#4465): a later,
            // materially different outcome (granted -> failed) must not be
            // suppressed by the earlier notification's dedupe row, while a
            // mere status advance between two deliveries of the SAME outcome
            // must be. Truth table: outcomeNotificationClass.
            dedupeKey: `agent-intent-outcome:${intent.id}:${dedupeClass}`,
          })));
    }
    return;
  }

  // Defensive today: no creation path sets requestingApiKeyId yet —
  // createActionIntent attributes every intent to auth.user.id (see
  // actorContext.ts). When API-key-owned MCP intents land (Plan 2), those rows
  // have no human requester and correctly stay silent; agent-originated
  // intents (wave 3b) were routed to recipients above, before this early
  // return. org_id is NOT NULL in the schema, so it is deliberately not
  // checked here.
  if (!intent.requestedByUserId) return;

  // A SUPERVISED intent's requester is also its only approver. Every
  // supervised intent today is chat-sourced, so the requester was watching the
  // chat stream that created it — the inline timeout already told them.
  // Notifying here would put a bell row on every abandoned 5-minute chat
  // intent, which is easily the highest-volume producer of this new type, and
  // would train people to ignore the bell. Only four-eyes has a requester who
  // genuinely could not see the outcome. Mirrors the same scope gate the push
  // path uses at intentService.ts. Revisit when supervised mcp_api intents
  // exist: those get a 24h window with NO inline channel (computeExpiresAt,
  // intentService.ts), so the "they were watching" rationale won't hold there.
  // B-W04 (#6158, D-B28): MCP-origin intents are exactly that case — so a
  // supervised one notifies its requester too.
  if (intent.approvalScope !== 'four_eyes' && !isMcpOriginIntent(intent)) return;

  // Copy comes from the intent's CURRENT status, not from the event type.
  //
  // This is the whole reason the status column is selected. `releaseApprovedIntent`
  // returns void and has around a dozen early-return paths that mean it did NOT
  // run — revalidation stopped it, the release_by deadline had passed, it lost
  // the approved->executing CAS, the tool threw. Deriving the copy from
  // `eventType` told the requester "was approved and is now running" in every
  // one of those cases. For an intent that was failed closed because the
  // approver's permission had been revoked, that is an outright false statement
  // about a privileged action.
  //
  // Outbox delivery is also at-least-once and can land minutes late, by which
  // time an approved intent may well have completed, failed or expired.
  // The friendly headline the approver saw ("Manage services: restart
  // Spooler"), not the raw audit signature stored in targetSummary
  // (`manage_services(deviceId=<uuid>, …)`).
  const summary = intent.actionName
    ? buildActionLabel({
        toolName: intent.actionName,
        input: (intent.arguments ?? {}) as Record<string, unknown>,
      })
    : intent.targetSummary;
  // #9658: the deny form promises the reason is "shared with the requester".
  // Only a rejected intent carries one; read it off the denied approval row.
  const denyReason = intent.status === 'rejected' ? await loadDenyReason(intent.id) : null;
  const copy = ((): { title: string; message: string } => {
    switch (intent.status) {
      case 'approved':
        // Still `approved` after a release attempt: paused, or not picked up yet.
        return { title: 'Approval granted', message: `${summary} was approved and is waiting to start.` };
      case 'executing':
        return { title: 'Approval granted', message: `${summary} was approved and is now running.` };
      case 'completed':
        return { title: 'Approval granted', message: `${summary} was approved and has finished.` };
      case 'failed':
        // Approved but did not run. The distinction matters most here.
        return { title: 'Action failed', message: `${summary} was approved but could not run.` };
      case 'rejected':
        return {
          title: 'Approval denied',
          message: `${summary} was denied and will not run.${denyReason ? ` Reason: ${denyReason}` : ''}`,
        };
      case 'cancelled':
        return { title: 'Request cancelled', message: `${summary} was cancelled and will not run.` };
      case 'expired':
        if (intent.decidedAt) return { title: 'Action did not start', message: `${summary} ${APPROVED_NOT_STARTED}` };
        return { title: 'Approval expired', message: `${summary} expired before it was decided and will not run.` };
      default:
        // pending_approval, or a status added later: say only what is certain.
        return { title: 'Approval update', message: `${summary} changed state.` };
    }
  })();

  await withSystemDbAccessContext(() =>
    createNotification({
      userId: intent.requestedByUserId!,
      orgId: intent.orgId,
      type: 'approval',
      title: copy.title,
      message: copy.message,
      link: `/approvals#intent-${intent.id}`,
      metadata: { intentId: intent.id, outcome: eventType, status: intent.status },
      // Scoped to the outcome CLASS, not to the intent alone and not to the raw
      // status (#4465). A per-intent key meant that once a premature "is now
      // running" had been written, the later truthful notification deduped to
      // null and the person was never corrected; a per-status key meant the two
      // deliveries every autonomy intent gets rang the bell twice for one
      // outcome. Truth table: outcomeNotificationClass.
      dedupeKey: `intent-outcome:${intent.id}:${outcomeNotificationClass(intent.status)}`,
    }));
}

/**
 * One job's worth of dispatch logic, factored out of the Worker processor so
 * it can be unit tested without spinning up a real BullMQ Worker.
 *
 * `intent_approved` is the release trigger AND an outcome to report.
 * `intent_rejected` / `intent_expired` / `intent_cancelled` (#4798) are
 * outcome-only. `intent_created` is
 * the policy-decide recovery hook (wave 5 Part B, #3827) — deliberately NOT
 * flag-gated at this call site (see the comment on that branch below for
 * why) and NOT unconditionally acknowledged: a DETERMINISTIC outcome from
 * `attemptPolicyDecision` (it returns normally either way) always acks, but
 * a TRANSIENT failure (it throws `PolicyDecisionTransientError`, review fix
 * #3827) is rethrown so BullMQ redelivers the job. The retry policy lives on
 * the job itself, set at enqueue time by the outbox publisher
 * (intentOutboxPublisher.ts: `ACTION_INTENT_JOB_ATTEMPTS` + exponential
 * backoff, #4156). It applies to ANY throw from EVERY branch here, so each
 * one must stay idempotent under redelivery.
 */
export async function processIntentReleaseJob(data: IntentReleaseJobData): Promise<{ released: boolean }> {
  // #11965: a step reached a final status, committed with this outbox row, so
  // the parked troubleshooting run it belongs to may now settle. Before the
  // requester notification, and never allowed to fail the job: settlement is
  // idempotent, and the Wisp grant reconciler's sweep (Wisp on, as every
  // troubleshooting run is a Wisp specialist) settles a run this misses.
  if (INTENT_FINAL_EVENTS.has(data.eventType)) {
    await settleRunAfterFinalStep(data.intentId);
    await postTicketWorkResultAfterFinalStep(data.intentId);
  }

  if (
    data.eventType === 'intent_rejected' ||
    data.eventType === 'intent_expired' ||
    data.eventType === 'intent_cancelled'
  ) {
    await notifyRequesterOfOutcome(data.intentId, data.eventType);
    return { released: false };
  }

  // Wave 5 Part B (#3827) — the outbox at-least-once recovery branch for a
  // policy-decide attempt that never ran (the creation-time fire-and-forget
  // trigger was dropped by a crash/restart), that only got as far as a
  // TRANSIENT failure (left `unattempted` on purpose — see
  // policyDecide.ts's header), or that never got attempted because the flag
  // was off at creation and has since been flipped back on.
  //
  // Deliberately NOT flag-gated here (review fix, #3827): this is the ONLY
  // durable caller of `attemptPolicyDecision` — the creation-time trigger is
  // fire-and-forget and does not survive a restart — so gating the call site
  // too would strand every intent left `unattempted` by an operator's
  // emergency flag-off: with nothing left to move it out of `unattempted`,
  // it would sit with zero `approval_requests` rows and zero notifications,
  // invisible until the expiry reaper eventually cancels it.
  // `attemptPolicyDecision` itself is the single source of truth for flag-off
  // behavior: it checks the intent is genuinely `unattempted` BEFORE reading
  // the flag, and degrades a flag-off `unattempted` intent to human review
  // rather than leaving it stranded. It also re-derives every other
  // precondition itself (status === 'pending_approval', agent-originated),
  // so a human-authored or already-decided intent's `intent_created` event
  // reaches it and no-ops — this call site does not need to duplicate those
  // checks.
  //
  // Review fix (#3827): a DETERMINISTIC outcome (every no-op above, a
  // degrade-to-human, or a clean authorize — `attemptPolicyDecision` returns
  // normally in all of them) still acks unconditionally, same as before. A
  // TRANSIENT failure now throws `PolicyDecisionTransientError` instead of
  // being swallowed — rethrown here rather than acked, this is what turns
  // "left `unattempted`" into REAL at-least-once recovery: BullMQ redelivers
  // the job per this job's retry policy instead of the event being marked
  // processed and gone forever. Any OTHER error shape reaching this catch
  // would mean `attemptPolicyDecision` grew an exit path that neither
  // returns nor throws the discriminated signal — a bug in that function,
  // not something retrying here can fix — so it stays logged-and-acked
  // rather than retried forever.
  if (data.eventType === 'intent_created') {
    // P2-4 Task A3 (#4191): a `decidedVia: 'ticket_autonomy'` row was
    // ALREADY approved inside `createActionIntent`'s own transaction — its
    // `policyDecisionState` is 'human_required' (the `resolvePolicyDecisionState`
    // stub forces that for every scoped intent), never 'unattempted', so
    // `attemptPolicyDecision`'s own precondition would silently no-op it
    // regardless. Route it straight to release instead: this `intent_created`
    // delivery is a SECOND, independent recovery path alongside the
    // `intent_approved` outbox row `createActionIntent` also wrote for it
    // (see that module's header) — a backstop for the case where that
    // sibling row's own publish is the one that gets stuck.
    const route = await loadIntentCreatedRoute(data.intentId);
    if (route?.decidedVia === 'ticket_autonomy') {
      return releaseAndNotify(data.intentId);
    }
    // #12956 W03b (plan D2, D4; wave map C11): the Wisp branch. A Wisp
    // proposal was created as a person's card; this is the one place its
    // unattended decision is made, from the committed row (the event carries
    // only its ids). It runs BEFORE the generic attempt, which then no-ops on
    // the row's `human_required` state; neither the generic decision nor the
    // generic release gains a Wisp exemption. A routing read that failed
    // (`null`) also reaches it: the decision re-reads the row itself and
    // returns `not_candidate` for anything that is not a Wisp candidate.
    // Only a transient fault is rethrown (BullMQ retries the job); any other
    // error is logged and captured, and the job continues as before.
    if (route === null || route.triggerKind === 'wisp_assessment') {
      try {
        await decideWispUnattended(data.intentId);
      } catch (err) {
        if (err instanceof PolicyDecisionTransientError) {
          console.error(
            `[IntentReleaseWorker] decideWispUnattended transient failure for intent ${data.intentId} — rethrowing for BullMQ retry:`,
            err,
          );
          throw err;
        }
        console.error(`[IntentReleaseWorker] decideWispUnattended failed for intent ${data.intentId}:`, err);
        captureException(err instanceof Error ? err : new Error(String(err)));
      }
    }
    try {
      await attemptPolicyDecision(data.intentId);
    } catch (err) {
      if (err instanceof PolicyDecisionTransientError) {
        console.error(
          `[IntentReleaseWorker] attemptPolicyDecision transient failure for intent ${data.intentId} — rethrowing for BullMQ retry:`,
          err,
        );
        throw err;
      }
      console.error(`[IntentReleaseWorker] attemptPolicyDecision failed for intent ${data.intentId}:`, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
    return { released: false };
  }

  // #12956 W03b (plan D11, B25): the final bell of an attempt Wisp's policy
  // decided comes from its durable terminal event, whichever writer ended it
  // (the release, the not-sent settlement, the stale reaper). Every other
  // intent is told from its release, as before. A routing-read fault throws,
  // so the job is retried (the bell's dedupe key makes the retry safe).
  if (data.eventType === 'intent_completed' || data.eventType === 'intent_failed') {
    const terminalRoute = await loadApprovedRoute(data.intentId);
    if (isWispPolicyDecided(terminalRoute)) await notifyRequesterOfOutcome(data.intentId, data.eventType);
    return { released: false };
  }

  if (data.eventType !== 'intent_approved') {
    return { released: false };
  }

  // #12956 W03b (plan D5): an attempt the Wisp unattended decision authorised
  // (`decided_via = 'policy'` on a `wisp_assessment` row) is delivered by its
  // own claim, never by the generic release, which gains no Wisp exemption
  // and keeps refusing such a row. The read throws on a fault (the job is
  // retried) rather than guessing: a guess of "not Wisp" would hand the row
  // to the generic release, which would refuse it for good.
  const approvedRoute = await loadApprovedRoute(data.intentId);
  if (isWispPolicyDecided(approvedRoute)) {
    return releaseAndNotify(data.intentId, async (intentId) => {
      const { deliverWispUnattended } = await import('../services/wisp/unattendedDelivery');
      await deliverWispUnattended(intentId);
    });
  }

  return releaseAndNotify(data.intentId);
}

/** The routing read of an `intent_approved` event. Throws on a read fault, so the job is retried. */
async function loadApprovedRoute(
  intentId: string,
): Promise<{ decidedVia: string | null; triggerKind: string | null } | null> {
  const [row] = await withSystemDbAccessContext(() =>
    db
      .select({ id: actionIntents.id, decidedVia: actionIntents.decidedVia, triggerKind: actionIntents.triggerKind })
      .from(actionIntents)
      .where(eq(actionIntents.id, intentId))
      .limit(1),
  );
  return row ? { decidedVia: row.decidedVia ?? null, triggerKind: row.triggerKind ?? null } : null;
}

/**
 * Narrow, defensive read used ONLY to route the `intent_created` recovery
 * branch above — `null` (missing row, or any read fault) falls through to
 * the Wisp decision (which re-reads the row and no-ops on anything but a Wisp
 * candidate) and the ordinary `attemptPolicyDecision` call, which is itself a
 * safe no-op for a row it does not recognize as `unattempted`.
 *
 * #4464: the SELECT is wrapped rather than left to throw — this runs once
 * per `intent_created` event in a batch, and an unhandled rejection here
 * previously aborted the whole batch instead of degrading just this one
 * event to the existing fail-open path.
 */
async function loadIntentCreatedRoute(
  intentId: string,
): Promise<{ decidedVia: string | null; triggerKind: string | null } | null> {
  try {
    const [row] = await withSystemDbAccessContext(() =>
      db
        .select({ decidedVia: actionIntents.decidedVia, triggerKind: actionIntents.triggerKind })
        .from(actionIntents)
        .where(eq(actionIntents.id, intentId))
        .limit(1),
    );
    return row ? { decidedVia: row.decidedVia ?? null, triggerKind: row.triggerKind ?? null } : null;
  } catch (err) {
    console.error(`[IntentReleaseWorker] loadIntentCreatedRoute failed for intent ${intentId}:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return null;
  }
}

/**
 * Shared release + best-effort outcome notification, extracted so the
 * `intent_approved` release trigger and the `ticket_autonomy` `intent_created`
 * recovery branch above run the IDENTICAL sequence. `releaseApprovedIntent`
 * is itself CAS-guarded (`approved -> executing`), so calling this twice for
 * the same intent (once from each event) is safe — the loser finds the
 * intent already claimed and returns without executing anything twice.
 */
async function releaseAndNotify(
  intentId: string,
  release: (intentId: string) => Promise<void> = releaseApprovedIntent,
): Promise<{ released: boolean }> {
  await release(intentId);

  // AFTER the release, and deliberately not allowed to undo it. The release
  // already committed; throwing here would retry the whole job and re-run
  // releaseApprovedIntent, which is why the notification is swallowed and the
  // CAS inside the release path is what makes a retry safe.
  try {
    await notifyRequesterOfOutcome(intentId, 'intent_approved');
  } catch (err) {
    console.error(`[IntentReleaseWorker] outcome notification failed for intent ${intentId}:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }

  // Wisp delegation W2 (#11085): a step a device-troubleshooting run proposed
  // reports its outcome into the Wisp thread. Same rule as above — after the
  // release, never allowed to undo it. A no-op (`posted: false`) for every
  // other intent; a redelivered job hits the post's dedupe key, and a failed
  // one is re-swept by the grant reconciler. Lazy: keeps the Wisp notify
  // graph off this worker's import closure.
  try {
    const { postSpecialistStepOutcome } = await import('../services/wisp/specialistResult');
    await runOutsideDbContext(() => postSpecialistStepOutcome(intentId));
  } catch (err) {
    console.error(`[IntentReleaseWorker] specialist step post-back failed for intent ${intentId}:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
      op: 'wisp.specialistResult.release', intentId,
    });
  }

  return { released: true };
}

/** Outbox events that mean a step is final: nothing more will happen to it. */
const INTENT_FINAL_EVENTS: ReadonlySet<string> = new Set([
  'intent_completed', 'intent_failed', 'intent_rejected', 'intent_expired', 'intent_cancelled',
]);

/** Best-effort settle of the step's parked run (#11965). Lazy, like the Wisp post-back above. */
async function settleRunAfterFinalStep(intentId: string): Promise<void> {
  try {
    const { settleApprovalParkedRunForIntent } = await import('../services/aiAgents/runApprovalSettlement');
    await settleApprovalParkedRunForIntent(intentId);
  } catch (err) {
    console.error(`[IntentReleaseWorker] settling the run of intent ${intentId} failed; the grant reconciler's sweep retries it:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
      op: 'aiAgents.approvalSettlement.release', intentId,
    });
  }
}

/**
 * AI-run helpdesk loop W04 (#4176): a ticket_work run's result note, once its
 * last card is final. The final-step outbox event is written with the step's
 * own state change, so this runs after the step committed; a
 * no-op for every other intent and while any of the run's cards is open.
 * Best effort, never allowed to fail the job (the card already settled, and a
 * retried job would re-run the requester notification): a failure is
 * reported to Sentry, and the run's finish hook also attempts the note for
 * cards that settled before the run ended. The note's (run, purpose) key
 * makes any repeat a no-op. Lazy, like the settle above.
 */
async function postTicketWorkResultAfterFinalStep(intentId: string): Promise<void> {
  try {
    const { logTicketWorkNoteSkip, postTicketWorkResultNote } = await import('../services/aiAgents/ticketWorkNotes');
    const post = await runOutsideDbContext(() => postTicketWorkResultNote(intentId));
    if (post.reason !== 'not_ticket_work') logTicketWorkNoteSkip('result', { intentId }, post);
  } catch (err) {
    console.error(`[IntentReleaseWorker] ticket_work result note for intent ${intentId} failed:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
      op: 'aiAgents.ticketWorkNotes.result', intentId,
    });
  }
}

/**
 * #4156 — `PolicyDecisionTransientError` is rethrown from the `intent_created`
 * branch precisely so BullMQ redelivers it (ACTION_INTENT_JOB_ATTEMPTS with
 * exponential backoff, set by the publisher). Its intermediate attempts are an
 * expected, self-healing condition and add volume, not information; a job
 * that EXHAUSTS its attempts on it leaves the intent `unattempted` with no
 * approval rows until the expiry reaper cancels it, so that single report is
 * error level.
 *
 * Every other failure keeps the default every-attempt report on purpose: a
 * throw AFTER the release claim (e.g. a DB fault writing the outcome) is
 * retried too, but the retry loses the `approved -> executing` CAS and
 * completes as a no-op — holding that report until exhaustion would drop it
 * entirely.
 */
export function classifyIntentReleaseFailure(
  _job: Job | undefined,
  err: Error,
): WorkerFailureClassification | null {
  if (err instanceof PolicyDecisionTransientError) {
    return { reason: 'action_intent_policy_decide_transient', level: 'error', reportOnlyWhenExhausted: true };
  }
  // Tool catalog W04 (#5219): a leased flow run is expected and self-healing
  // (the slice releases its lease within a checkpoint); report only a release
  // that exhausted its attempts — that intent then ages out at release_by.
  if (err instanceof FlowRunLeasedError) {
    return { reason: 'action_intent_flow_run_leased', level: 'warning', reportOnlyWhenExhausted: true };
  }
  return null;
}

function createWorker(): Worker<IntentReleaseJobData> {
  return new Worker<IntentReleaseJobData>(
    ACTION_INTENTS_QUEUE_NAME,
    async (job: Job<IntentReleaseJobData>) => {
      try {
        return await processIntentReleaseJob(job.data);
      } catch (err) {
        // Logged here, REPORTED by attachWorkerObservability's `failed`
        // listener (#4156): BullMQ emits `failed` on every attempt, so a
        // capture here as well double-reported each one, and the listener is
        // where classifyIntentReleaseFailure holds an expected transient back
        // until the job actually gives up.
        console.error(
          `[IntentReleaseWorker] Job ${job.id} (intent ${job.data.intentId}) attempt `
          + `${job.attemptsMade + 1}/${job.opts.attempts ?? 1} failed:`,
          err,
        );
        throw err;
      }
    },
    {
      connection: getBullMQConnection(),
      name: featureWorkerName(),
      // Unlike the reapers (concurrency: 1 — cheap, purely-DB sweeps), this
      // worker's executeTool step can block on slow external calls (M365/
      // Google APIs, agent command round-trips, ticketing systems). Modest
      // parallelism so one slow release doesn't stall the whole queue, while
      // staying well below a level that could hammer downstream systems.
      concurrency: 5,
    },
  );
}

export async function initializeIntentReleaseWorker(): Promise<void> {
  if (releaseWorker) return;

  releaseWorker = createWorker();
  // The observability `failed` listener is the ONLY failure reporter for this
  // worker (#4156) — a second local listener used to capture every attempt
  // again.
  attachWorkerObservability(releaseWorker, 'intentReleaseWorker', {
    classifyFailure: classifyIntentReleaseFailure,
  });
  releaseWorker.on('error', (error) => {
    console.error('[IntentReleaseWorker] Worker error:', error);
    captureException(error);
  });

  console.log('[IntentReleaseWorker] Initialized');
}

export async function shutdownIntentReleaseWorker(): Promise<void> {
  const worker = releaseWorker;
  releaseWorker = null;

  if (worker) {
    try {
      await worker.close();
    } catch (err) {
      console.error('[IntentReleaseWorker] Error closing worker:', err);
    }
  }
}
