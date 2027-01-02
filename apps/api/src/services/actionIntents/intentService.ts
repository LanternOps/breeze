import { flowBuiltinTierFor, isFlowBuiltin, isTenantToolName, remediationTriggerSchema, type RemediationTrigger, AI_APPROVAL_TIMEOUT_MAX_MINUTES, AI_APPROVAL_TIMEOUT_MIN_MINUTES } from '@breeze/shared';
import { buildActionLabel, describePax8Action, describePax8Submit, hasDeviceIdStub, hasPatchInstallHeadline, hasTicketIdStub, humanizeToolAction } from './actionLabel';
import { argumentDeviceId, resolveApprovalDeviceName } from './approvalDeviceName';
import { argumentTicketId, resolveApprovalTicketNumber } from './approvalTicketNumber';
import { resolveInventoryDenialFacts } from './approvalDenialFacts';
import { resolveInventoryActionOrgName } from './approvalOrgName';
import type { RemediatePreview } from '@breeze/shared';
import { describeRemediationImpact, resolveRemediationPreview } from './remediationImpact';
import { resolveApprovalPatchNames } from './approvalPatchNames';
import { randomUUID, createHash } from 'crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { isMcpOriginIntent } from '../mcpIntentEligibility';
import {
  actionIntentTaskContextSchema,
  type ActionIntentTaskContext,
  type AiAgentPolicySnapshot,
  type AiSweepKind,
  type AssuranceLevel,
  type ScriptReviewerEvidence,
} from '@breeze/shared';
import {
  ASSESSMENT_AUTONOMY_REASON_MAX,
  isBuiltAssessmentAutonomyLevel,
  WISP_PROPOSAL_IDEMPOTENCY_PREFIX,
  WISP_RECORD_ONLY_ERROR_CODE,
  wispAssessmentTriggerKey,
  wispProposalIdempotencyKey,
  type BuiltAssessmentAutonomyLevel,
} from '@breeze/shared';
import { closedProposalLifecycle } from './closedProposalLifecycle';
import { resolveWispProposalIdentity, runWispEffectGuard, type WispEffectHolder } from './wispEffectGuard';
import { wispEffectIdentity } from '../wisp/effectIdentity';
import { wispServiceDispatchName } from '../wisp/serviceNames';
import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type Database, type DbAccessContext } from '../../db';
import { createNotification } from '../userNotifications';
import { captureException } from '../sentry';
import { publishEvent } from '../eventBus';
import { flowApprovalTtlHours, policyDecideEnabled, sweepActEnabled } from '../../config/env';
import { subjectMatchesArguments } from './intentTargetScope';
import {
  actionIntents,
  intentOutbox,
  type ActionIntent,
  type ActionIntentApprovalScope,
  type ActionIntentOriginPrincipalKind,
  type ActionIntentPolicyDecisionState,
  type ActionIntentSource,
  type ActionIntentStatus,
} from '../../db/schema/actionIntents';
import { approvalRequests } from '../../db/schema/approvals';
import { aiAgentRuns, aiAgents } from '../../db/schema/aiAgents';
import { devices } from '../../db/schema/devices';
import { tickets } from '../../db/schema/portal';
import { type AuthContext, dbAccessContextFromAuth } from '../../middleware/auth';
import { isAutomationPrincipal } from '../../middleware/principalKind';
import { aiTools, resolveWritableToolOrgId } from '../aiTools';
import { TICKET_REQUESTER_FIELD_KEYS, TOOL_ACTION_INPUT_KEYS, resolveActionForTool } from '../aiToolActionKey';
import { manageTicketsFieldsSchema } from '../aiToolSchemasTicketFields';
import {
  checkAgentGuardrails,
  checkGuardrails,
  needsRegistryTier3Approval,
  wispPromotionApprovalCopy,
  type AgentGuardrailPolicy,
  type GuardrailCheck,
  type GuardrailContext,
} from '../aiGuardrails';
import { AGENT_COORDINATOR_CARRIER_TOOLS } from '../aiToolExposure';
import {
  consumeProposalForIntent,
  latestCompletedReview,
  loadProposalForRelease,
  loadProposalGuardrailContext,
} from '../scriptProposals';
import { getUserPermissions, userCanDecideApprovals } from '../permissions';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../siteCeilingAccess';
import { PERMISSION_GRANTS, serializeAiOrigin } from '@breeze/shared';
import { dispatchApprovalPushToTokens, getUserPushTokens } from '../expoPush';
import { isTerminalIntentStatus, type IntentOutcomeSnapshot } from '../aiToolHandoff';
import { canonicalizeArguments, computeArgumentDigest } from './canonicalize';
import { recordActionIntentEvent } from './metrics';
import { loadFlowIntentRun, type FlowIntentRunFacts } from '../flows/intentRun';
import { isFlowToolName } from '../flows/toolNames';
import { flowIntentApproverRule } from './flowIntentApproverRule';
import {
  DEVICE_COMPLETE_TARGET_TOOLS,
  isOrgWideGovernanceIntent,
  resolveAgentIntentApprovers,
  resolveIntentApprovers,
  resolveIntentTargetScope,
  type IntentTargetScope,
  type ResolveIntentApproversDiagnostics,
} from './intentApprovers';
import { isPartnerSideAction, mayHavePartnerWideEffect, PARTNER_LEVEL_APPROVER_NOTE, PARTNER_STAFF_APPROVER_NOTE, partnerStaffOrgIds, type ApproverAudience } from './partnerWideEffect';
import { WISP_PROMOTION_ROUTE_ONLY_MESSAGE, isSoleOperatorSelfApprovalForbidden, isWispLanePromotion } from './selfApprovalPolicy';
import { computeEffectDigestOutcome, EffectDigestUnresolvableError, type EffectDigestOutcome } from './effectDigest';
import { DIAGNOSE_CONNECTIVITY_TOOL_NAME, requiresPinnedEffectDigest } from './pinnedEffectPolicy';
import { fleetApprovalScope } from '../flows/builtins/fleetApprovalScope';
import {
  assertArgsMatchScope,
  assertArgsMatchTicketScope,
  effectiveTargetDeviceId,
  resolveIntentTargetDevice,
  IntentScopeArgumentMismatchError,
} from './intentTargetScope';
import { evaluateTicketAutonomy } from './ticketAutonomy';
import { createAuditLogAsync } from '../auditService';
import { isPgUniqueViolation } from '../../utils/pgErrors';
import { evaluateScriptReviewerAutonomy, type ScriptReviewerDecision } from './scriptReviewerAutonomy';
import { aiOperatorOperations, aiOperatorTasks } from '../../db/schema/aiOperatorTasks';
import {
  isTaskLinkedIntent,
  markOperationCancelled,
  markOperationCancelRequested,
  OperationReplayError,
  reserveOperation,
} from '../aiOperator/operationService';
import { publishIntentTerminalOutbox } from '../aiOperator/taskOutbox';
import {
  checkPlanEffectMembershipSystem,
  checkToolCeiling,
  loadTaskAgentToolAllowlists,
  type PlanMembershipResult,
} from '../aiOperator/planApproval';
import { isSecretBearingTool } from './secretBearingTools';
import { callerAction, type CallerBackend } from './callerTarget';
import { requireCallerVerification } from '../callerVerification/gate';
import { getEffectivePolicy as getCallerVerificationPolicy } from '../callerVerification/policy';
import { describeGroupSaveImpact } from '../deviceGroupRuleText';
import {
  describeDenyImpact, describeSoftwareRemovalImpact, describeTitleInOrgImpact, isTitleInOrgAction, type DenialForApproval,
} from './softwareRemovalImpact';
import {
  CallerVerificationRequiredError, CallerVerificationValidationError,
} from '../callerVerification/errors';

/** Statuses the partial `action_intents_org_idem_uniq` index dedupes on
 * (IMPORTANT-4 — migration 2026-07-18-action-intents.sql). The
 * idempotent-replay re-select below uses this list. The onConflictDoNothing
 * predicate repeats it as literal SQL, because a bound value there breaks a
 * generic plan: change both together with the index. */
const LIVE_INTENT_STATUSES: readonly ActionIntentStatus[] = ['pending_approval', 'approved', 'executing'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * B-W04 (#6158, D-B27): a key collision between an MCP-origin request and a
 * live row is only a replay when the SAME credential and the same human
 * asked. Applied whenever either side is MCP-origin, so a different key of
 * the same user (or an in-app request) can never converge on, read or cancel
 * another credential's intent.
 */
function mcpOriginReplayMismatch(
  existing: Pick<ActionIntent, 'source' | 'originPrincipalKind' | 'originPrincipalId' | 'requestedByUserId'>,
  incoming: { source: string; originPrincipalKind: string; originPrincipalId: string | null; requestedByUserId: string | null },
): boolean {
  if (!isMcpOriginIntent(existing) && !isMcpOriginIntent(incoming)) return false;
  return existing.originPrincipalKind !== incoming.originPrincipalKind
    || (existing.originPrincipalId ?? null) !== incoming.originPrincipalId
    || (existing.requestedByUserId ?? null) !== incoming.requestedByUserId;
}

/**
 * Shape of the loaded/verified agent run an agent-originated intent carries
 * (populated by the agent-verification block in createActionIntent, null for
 * every human-originated intent). Named so resolvePolicyDecisionState and
 * runHumanFanout below can share it without re-declaring the inline object
 * type at each use site.
 */
type AgentRunRef = {
  id: string;
  agentId: string;
  orgId: string;
  deviceId: string | null;
  /**
   * #5205 W04: the run's OWN task linkage, read from `ai_agent_runs`. This is
   * the TRUSTED evidence that a caller-supplied `input.task` really belongs to
   * this run — the caller asserting a task id proves nothing on its own.
   */
  taskId: string | null;
  taskStepKey: string | null;
} | null;

// Action intents & durable approval layer — core intent service (spec
// docs/superpowers/specs/ai-mcp/2026-07-18-action-intents-approval-layer-design.md
// §4, §7). Creates a digest-bound intent, fans it out to eligible approvers,
// and provides the CAS primitive later tasks (decide handler, release worker,
// reaper) use to move it through its state machine.

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * The one tool whose `orgId` ARGUMENT must equal the intent's own resolved
 * org. A bare literal rather than an import from
 * `services/aiToolsAiAgentGovernance.ts`: that module reaches the whole
 * `aiTools` registry graph, and this file is imported by the release worker.
 * Kept as a named constant so it is greppable from both ends.
 */
const ORG_PINNED_ARG_TOOL = 'manage_ai_agents';

export class ActionIntentError extends Error {
  constructor(message: string, public code: string) {
    super(message);
    this.name = 'ActionIntentError';
  }
}

/** Tier <=2 tools aren't an intent path at all; Tier 4 is refused outright. */
export class ActionIntentTierError extends ActionIntentError {
  constructor(message: string, code: 'tool_not_tier3' | 'tool_blocked', public tier?: number) {
    super(message, code);
    this.name = 'ActionIntentTierError';
  }
}

export class ActionIntentNotFoundError extends ActionIntentError {
  constructor(intentId: string) {
    super(`Action intent ${intentId} not found`, 'not_found');
    this.name = 'ActionIntentNotFoundError';
  }
}

export class ActionIntentAuthorizationError extends ActionIntentError {
  constructor(message: string) {
    super(message, 'forbidden');
    this.name = 'ActionIntentAuthorizationError';
  }
}

// ---------------------------------------------------------------------------
// Public types (Tasks 5-8 + Plan 2 depend on these exact shapes)
// ---------------------------------------------------------------------------

export interface CreateActionIntentInput {
  /** Creation-time cause; absent for legacy callers. Validated before DB access. */
  trigger?: RemediationTrigger;
  toolName: string;
  input: Record<string, unknown>;
  /** Audit justification (an agent's sweep summary, a ticket-triage rationale). */
  reason?: string;
  /**
   * #12418 W02 — a sentence added to the end of the impact summary, which is
   * what the approver READS (`approval_requests.risk_summary`). TRUSTED,
   * INTERNAL-ONLY: the flow runner builds it; refused from any other principal
   * (`flow_source_mismatch`). Display text: feeds no digest.
   */
  approverNote?: string;
  /**
   * Human headline for the approver — "Restart service "Spooler" on KIT".
   * Distinct from `reason`: callers that pass a justification as `reason`
   * (agent runs, ticket triage) must not have it surface as the action.
   * Optional; falls back to the guardrail description, then a label built
   * from the tool name + recognisable arguments (see actionLabel.ts).
   */
  actionLabel?: string;
  /**
   * 'ai_agent' (wave 3b) is valid ONLY for an ai_agent principal — and
   * required for one: createActionIntent enforces the pairing in both
   * directions (agent_source_mismatch). Kept as an explicit literal union
   * (not ActionIntentSource) so a future source value is opted into this
   * public input on purpose, never inherited.
   */
  source: 'chat' | 'mcp_api' | 'ai_agent' | 'flow';
  /**
   * Tool catalog W04 (#5219), plan Task A5: the parked flow step this intent
   * is minted for. REQUIRED iff `source === 'flow'` (both directions:
   * `flow_source_mismatch`), and only from a flow principal whose `runId`
   * matches. TRUSTED, INTERNAL-ONLY — set by the flow runner (Task A7), never
   * from an HTTP body. `delegatorUserId` / `triggeredByUserId` are cross-checked
   * against the run and its publication (`flow_run_invalid` on disagreement);
   * the four-eyes exclusions always use the SERVER values.
   */
  flowRun?: {
    runId: string;
    stepRowId: string;
    delegatorUserId: string | null;
    triggeredByUserId: string | null;
    flowName: string;
    stepId: string;
    /**
     * Tool catalog W05 (#5220), Decision 12: the step is a Tier-3 built-in
     * (an `http_request` write). A built-in name is accepted ONLY with source
     * 'flow' and this flag (`builtin_intent_invalid` otherwise, both
     * directions). The core classifier is skipped; the tier comes from the
     * built-in's own `tierFor` and must equal the step row's pinned tier;
     * approval is `supervised`; never policy-decidable.
     */
    builtin?: boolean;
  };
  /**
   * #6475 — the org's interactive AI approval timeout (ms) for the chat
   * session minting this intent. Honoured ONLY for `source: 'chat'` +
   * `supervised`, where it replaces the 5-minute CHAT_EXPIRY_MS so the
   * intent lives exactly as long as the chat turn waits on it. Clamped to the
   * setting's 5-60 minute range; ignored for every other source/scope.
   */
  chatApprovalWindowMs?: number;
  requestingClientLabel?: string;
  /** MCP callers pass this explicitly; derived deterministically for chat. */
  idempotencyKey?: string;
  /**
   * Wisp W07 — TRUSTED INTERNAL INPUT, set ONLY by the Wisp coordinator
   * (`wisp/specialistIntent.raiseSpecialistIntent`). A coordinator approval
   * carrier (AGENT_COORDINATOR_CARRIER_TOOLS) is refused without it, so no
   * other agent path (e.g. a model's `propose_action`) can mint one through
   * the agent-guardrail carve-out those carriers get.
   */
  coordinatorCarrier?: true;
  /**
   * #12956 W03a (plan D7; review B-1) — TRUSTED INTERNAL INPUT, set ONLY by
   * `POST /ai/agents/graduation/promote` (`routes/aiAgents.ts`) for its Wisp
   * lane, after its own interactive-session gate. A Wisp-lane promotion
   * (`isWispLanePromotion`: `manage_ai_agents` / `authorize_supervised_key`
   * with `lane: 'wisp'`) is refused without it, whatever carried the call
   * (chat, a personal MCP credential, a delegated OAuth grant, an agent run,
   * a flow): a person requests a promotion on the Impact page and a different
   * person approves it. Never derived from the tool arguments; set with any
   * other intent it is refused too (`wisp_promotion_route_only`).
   */
  wispPromotionRoute?: true;
  /**
   * B-W04 (#6158): the MCP request's server-minted request id, stored as the
   * intent's `correlation_id` so the creation audit row and the intent link.
   * Honoured only for an MCP-origin intent (source mcp_api, api_key/oauth_grant
   * principal); every other intent keeps a fresh randomUUID().
   */
  correlationId?: string;
  /**
   * B-W04 (#6158, D-B27): cap on LIVE MCP-origin intents per origin
   * credential (across orgs). When set (MCP-origin only), the insert takes a
   * per-origin advisory lock, lets a live replay through first, then refuses
   * with `too_many_pending_actions` at or over the cap.
   */
  maxLiveForOrigin?: number;
  /**
   * #9758: the requester's `auth_epoch` the OAuth bearer middleware verified
   * on the filing MCP call. REQUIRED for an MCP-origin `oauth_grant` intent
   * (refused with `principal_not_supported` without a safe integer) and
   * stored as `origin_auth_epoch`; ignored for every other origin.
   */
  originAuthEpoch?: number;
  /**
   * B-W04 (#6158, D-B27): churn charge, invoked outside any DB context only
   * when a NEW row is about to be inserted (a live replay is never charged).
   * Throws ActionIntentError('rate_limited') to refuse. MCP-origin only.
   */
  beforeInsert?: () => Promise<void>;
  /** Resolved via resolveWritableToolOrgId when absent. */
  orgId?: string;
  /**
   * Pins the intent to the M365 connection whose credential will perform the
   * effect (design §5.2). Populates the already-immutable
   * `action_intents.connection_id` / `tenant_id` columns, which the release
   * path compares against the freshly-loaded connection on all four binding
   * fields. Absent for every non-comms tool, which is why it is optional.
   */
  binding?: { connectionId: string; tenantId: string };
  /**
   * Caller verification W05 (#6354): the AI session whose selected Delegant
   * connection the protected M365 identity tools (`m365_disable_user`,
   * `m365_reset_password`) would act through. Internal plumbing set by the SDK
   * pre-tool path only — never a tool argument. Used solely to choose the
   * backend whose canonical target (tenant + object id) is pinned at creation.
   */
  m365SessionId?: string;
  /**
   * P2-2: explicit target device for an intent minted by a DEVICE-LESS run
   * (sweeps). Agent principal only. Becomes `scope_kind='device'`/
   * `scope_device_id`; every downstream reader resolves the target through
   * `resolveIntentTargetDevice` so the run's own device is never consulted
   * when a scope exists.
   *
   * P2-4 (#4191): widened to a discriminated union — `{ ticketId }` is the
   * ticket-triage mirror, agent principal only, becoming
   * `scope_kind='ticket'`/`scope_ticket_id`; every downstream reader
   * resolves it through `resolveIntentTargetTicket`. The two variants are
   * mutually exclusive by construction (the CHECK
   * `action_intents_scope_ticket_chk` pairs `scope_kind='ticket'` with a
   * non-null `scope_ticket_id`, same shape as the device pairing).
   */
  scope?: { deviceId: string } | { ticketId: string };
  /**
   * #4442 W04 — the sweep-act eligibility the CALLER assembled from system
   * state (`sweepFindings.ts`: the effective schedule act mode plus the
   * trusted evidence subject it matched). Agent principal only, and only ever
   * meaningful alongside `trigger.kind === 'sweep_finding'` and a device
   * `scope` — `resolvePolicyDecisionState` re-checks both, so passing this
   * from anywhere else changes nothing.
   */
  sweepAct?: SweepActEligibility;
  /**
   * P2-4 (#4191): requests the creation-transaction ticket-autonomy decision
   * (`ticketAutonomy.ts`'s `evaluateTicketAutonomy`) — honored ONLY for the
   * `ai_agent` principal, and only alongside `scope: { ticketId }` (one of
   * the five gates `evaluateTicketAutonomy` re-checks). A denial never
   * throws: the intent proceeds down the ordinary `human_required` path with
   * an `autonomyDenied` breadcrumb on its `result` column.
   */
  autonomy?: { kind: 'ticket_autonomy' };
  /**
   * Tool catalog W01 PR B (#5216): the intent releases through an EXTERNAL
   * (tenant tool-source, BYO MCP) tool rather than a core one. `toolName`
   * is then the qualified `<slug>__<name>` the chat session resolved, and
   * the binding pins the exact `tool_source_tools` row + `revision` the
   * approver is shown — release revalidation reloads that row and fails
   * closed on drift/disable (revalidateRelease.ts).
   *
   * When set, `checkGuardrails` (the CORE classifier) is NOT consulted: it
   * would answer tier 4 "unknown tool" for a qualified name. The external
   * tool is always Tier 3 / `supervised` here (Tier 1-2 external calls
   * auto-execute in-session and never mint an intent; the caller passes
   * only Tier-3 descriptors). Chat/MCP principals, and a flow principal
   * parking its own Tier-3 external step (#10288 — the step row must be that
   * tool, pinned Tier 3); an ai_agent principal is refused
   * (`external_tool_not_allowed_for_agent`) — agents calling tenant tools is
   * W5 work (flows-as-tools).
   */
  externalTool?: { toolSourceToolId: string; revision: string; sourceName: string };
  /**
   * W5 PR C (#5220, Decision 8): the intent starts a FLOW — a chat Tier-3
   * call of a `flow__<slug>` tool. REQUIRED iff `toolName` is a flow tool
   * name (both directions: `invalid_invoked_flow`), mutually exclusive with
   * `externalTool`, and only for source `chat` from an interactive user
   * session (`invoked_flow_not_allowed`): Tier-3 flows are refused over MCP,
   * agents never propose flows (Decision 9), and a flow is never a step of a
   * flow (Decision 7). `input` is the COERCED call (`{ inputs, orgId,
   * idempotencyKey }`) and `orgId` the run org. Writes `invoked_flow_id` and
   * `tool_revision 'flowpub:<publicationId>'` — immutable content
   * (`action_intents_block_content_update`). Like `externalTool`, the core
   * classifier is skipped (a fixed Tier-3 / `supervised` verdict), the intent
   * is never policy-decidable, and release revalidates the binding
   * (`flowToolRelease.ts`) with the approver as the triggerer.
   */
  invokedFlow?: { flowId: string; publicationId: string; publicationSeq: number; flowName: string };
  /**
   * #5205 W04 (#5209): AI Operator task context. TRUSTED, INTERNAL-ONLY —
   * never accepted from an HTTP body (see `actionIntentTaskContextSchema`'s
   * header in @breeze/shared and `assertTaskContextTrusted` below).
   *
   * When present the intent's `idempotency_key` is derived from TASK identity
   * instead of run identity, so the existing partial unique
   * `action_intents_org_idem_uniq` stays the SINGLE ON CONFLICT arbiter
   * (baseline C6/H1) and a continuation run re-proposing the same operation
   * converges on the live intent instead of minting a second one. The matching
   * `ai_operator_operations` row is reserved in the SAME transaction as the
   * intent insert (spec §6.5).
   *
   * Only valid for the `ai_agent` principal, and only when the calling run's
   * own `ai_agent_runs.task_id` matches.
   */
  task?: ActionIntentTaskContext;
  /**
   * Recipe Library E4 (#6169, spec §6.4): present ONLY on a child effect
   * minted under an already-APPROVED plan (`services/aiOperator/planApproval.ts`).
   * It is what lets a non-agent principal carry `task` context: the
   * run-linkage proof an agent intent gets is replaced by a stronger,
   * row-backed one — plan membership at the task's live revision, the
   * operation identity derived from the approved slot, the allowlist ceiling,
   * and the minting user being the plan's approver. Requires `task`.
   * TRUSTED, INTERNAL-ONLY, like `task`.
   */
  planApproval?: { approvalId: string; ordinal: number };
  /**
   * AI script authoring (spec §4.5): the proposal's reviewed risk tier, when
   * the caller has already loaded it. Absent, `createActionIntent` loads it
   * itself for a `run_script { proposalId }` call (see
   * `resolveGuardrailForIntent`). This is the contract the unattended lane
   * (W04) consumes — keep the field name.
   */
  guardrailContext?: GuardrailContext;
  /**
   * #10027: set only by `createMcpActionIntent` (source `mcp_api`). A call to
   * a registry-Tier-3 tool whose action is rated below Tier 3 and is NOT
   * read-only (`needsRegistryTier3Approval`) is then approved at Tier 3,
   * supervised, instead of being refused as `tool_not_tier3`. It changes
   * nothing for any other call. TRUSTED, INTERNAL-ONLY.
   */
  mcpRegistryTierApproval?: true;
  /**
   * #12956 W01 (wave map C1, C4): this intent is one Wisp assessment proposal.
   * TRUSTED, INTERNAL-ONLY: only the assessment finalizer passes it, never an
   * HTTP body. Valid only for the `ai_agent` principal of a run with
   * `profile = 'assessment'` and a `grant_id` (`wisp_input_invalid` otherwise).
   *
   * Everything else about the proposal is DERIVED from it, never passed:
   * the trigger (`{ kind: 'wisp_assessment', refId: <run>, key:
   * wispAssessmentTriggerKey(concernId) }`), the idempotency key
   * (`wispProposalIdempotencyKey(<run>, ordinal)`), the two
   * `assessment_autonomy*` columns, and "closed at insert" (`level ===
   * 'record_only'`). A caller `trigger`, an explicit `idempotencyKey`, task,
   * plan-approval, autonomy, sweep-act or coordinator-carrier context
   * alongside it is refused (`wisp_input_invalid`). The other bindings are
   * already closed to the ai_agent principal.
   *
   * The insert's ON CONFLICT arbiter is `action_intents_wisp_proposal_uq`
   * (every status): the first stored outcome for (run, ordinal) is final, and a
   * second call returns it with `replayed: true`.
   */
  wispAssessment?: {
    /**
     * The resolved level, any level a grant may store (W03b, #12956 D2): an
     * `act_within_policy` proposal is recorded as such, so the creation event's
     * consumer can read it from the committed row. Creation treats it exactly
     * as `ask` (a card for a person).
     */
    level: BuiltAssessmentAutonomyLevel;
    /** The resolver's machine-readable reason, 1..ASSESSMENT_AUTONOMY_REASON_MAX chars. */
    reason: string;
    /** Zero-based index of the proposal in the run's proposed actions. */
    ordinal: number;
    /** The concern the proposal was raised for, for the trigger key; canonical lowercase UUID. */
    concernId: string | null;
  };
}

export type ActionIntentSnapshot = {
  id: string;
  status: ActionIntentStatus;
  /**
   * B-W04 (#6158): true when this call converged on an existing LIVE intent
   * (idempotent replay) instead of inserting one. Set only by
   * createActionIntent; absent elsewhere.
   */
  replayed?: boolean;
  actionName: string;
  argumentDigest: string;
  source: ActionIntentSource;
  expiresAt: Date;
  result: unknown;
  errorCode: string | null;
  approvalRequestIds: string[];
  /**
   * The approval_requests row fanned out to the REQUESTER, when one exists —
   * i.e. the sole-operator branch (requester is the only eligible approver) OR
   * a supervised intent (always exactly one requester-owned row). null on a
   * multi-approver four_eyes fan-out (spec §4: the requester is excluded) and
   * when there are no approvers. The web chat card uses this to offer an
   * inline L3 self-approve (WebAuthn) for exactly this row and no other.
   */
  requesterApprovalRequestId: string | null;
  /** Pending-approval deadline (Task 2's approvalExpiresAt column) — split
   * from `expiresAt` by scope (see computeExpiresAt): 5min supervised-chat,
   * 60min four_eyes-chat, 24h mcp_api either scope. */
  approvalExpiresAt: Date | null;
  /** userIds that received a fanned-out approval row on creation, in the same
   * order as approvalRequestIds. Empty on an idempotent replay (no new
   * fan-out happened) and on a read via getActionIntent (fan-out is a
   * creation-time concept only). */
  fanOutUserIds: string[];
  /**
   * #12956 W02 (wave map C7, R7): set only by `createActionIntent` with
   * `wispAssessment`, when a same-effect Wisp proposal on the same device
   * still holds the effect. The call stored NOTHING: the rest of this
   * snapshot describes the HOLDER (its id, status and content), `replayed` is
   * true (no row was inserted), and the approval/fan-out lists are empty. The
   * holder's status is the one read under the effect lock. Absent on every
   * other result, including a replay of the caller's own proposal.
   */
  effectGuardedBy?: WispEffectHolder;
};

export interface ActionIntentTransitionPatch {
  decidedAt?: Date | null;
  decidedByUserId?: string | null;
  decidedAssuranceLevel?: AssuranceLevel | null;
  decidedVia?: string | null;
  executionStartedAt?: Date | null;
  executedAt?: Date | null;
  result?: Record<string, unknown> | null;
  errorCode?: string | null;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Expiry defaults (spec §3.4, extended by the tier3-supervised-four-eyes
// split design §4.2): chat matches the existing 5-minute waitForApproval UX
// for supervised intents (#6475: now the DEFAULT — the org's configurable
// interactive approval timeout, 5-60 min, replaces it via
// `chatApprovalWindowMs`); four_eyes chat intents get a longer 60-minute
// window since finding a second approver takes real wall-clock time. mcp_api
// gets a day regardless of scope, since there's no live session blocking on
// it. Constants, not env vars, per the design.
const CHAT_EXPIRY_MS = 5 * 60 * 1000;
const FOUR_EYES_CHAT_EXPIRY_MS = 60 * 60 * 1000;
const MCP_EXPIRY_MS = 24 * 60 * 60 * 1000;
// Headless agent proposals have no human watching a chat pane; give
// reviewers a working day. Deliberate, not inherited from the MCP window
// (which it happens to equal today) — change one without silently changing
// the other.
const AGENT_INTENT_EXPIRY_MS = 24 * 60 * 60 * 1000;

/**
 * Fixed release lease (tier3-supervised-four-eyes design §4.2): how long an
 * `approved` intent has to actually execute before the reaper reclaims it.
 * Stamped into `release_by` by the approve fan-in
 * (`routes/approvals.ts`) in the same CAS that flips the intent to
 * `approved` — independent of how much of the `approval_expires_at` window
 * was left when the approval landed. Without this, an intent approved with
 * only seconds left on its approval deadline would have only seconds to
 * execute instead of a full lease (the "59:59 trap" — see
 * `jobs/intentExpiryReaper.ts`'s header).
 */
export const RELEASE_LEASE_MS = 10 * 60 * 1000;

/**
 * Version of the tier3-supervised-four-eyes classification ruleset
 * (checkGuardrails' resolveApprovalScope) that produced a given intent's
 * approvalScope. Stamped once at creation into action_intents.classification_version
 * (Task 2) so a future ruleset change can be told apart from intents
 * classified under an older version. Bump when the classification logic
 * changes in a materially observable way.
 *
 * v2 (#3552, 2026-08-14): the policy-prerequisite mutators
 * manage_update_rings / manage_software_policies / manage_peripheral_policies
 * create+update moved from Tier 2 (auto-execute) to Tier 3 `supervised`, so
 * they produce approval intents for the first time. Intents for those pairs
 * only exist from v2 onward; their absence before v2 is a tier gap, not a
 * gap in the record.
 */
export const CLASSIFICATION_VERSION = 2;

const MAX_ARG_VALUE_LEN = 80;

/** Canonical lowercase UUID — the only form the Postgres `uuid` binding
 * columns may receive (design §5.2; an uppercase GUID would 22P02 at INSERT). */
const CANONICAL_UUID_LOWER = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** W5 PR C (#5220): approvers of a flow-tool intent also hold automations.write (a Tier ≥ 2 flow start). */
const FLOW_TOOL_APPROVER_PERMISSION = { resource: 'automations', action: 'write' } as const;

// ---------------------------------------------------------------------------
// Summary / digest helpers
// ---------------------------------------------------------------------------

function truncate(value: string, max = MAX_ARG_VALUE_LEN): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

function stringifyArgValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** target = tool name + top-level arg keys with values truncated to 80 chars (resolved decision). */
function buildTargetSummary(toolName: string, input: Record<string, unknown>): string {
  const keys = Object.keys(input);
  if (keys.length === 0) return toolName;
  const parts = keys.map((key) => `${key}=${truncate(stringifyArgValue(input[key]))}`);
  return `${toolName}(${parts.join(', ')})`;
}

function firstSentence(text: string): string {
  const match = text.match(/^[^.!?]*[.!?]/);
  return (match ? match[0] : text).trim();
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** What a builder needs that the call's arguments do not carry. */
export interface ImpactSummaryContext {
  /** The intent comes from an AI agent run, so its release executes as the agent principal. */
  agentRun?: boolean;
  /** The target organization's name, for the actions whose text names it (resolveInventoryActionOrgName). */
  orgName?: string | null;
  /** What a remediation would install now (resolveRemediationPreview). */
  remediation?: RemediatePreview | null;
  /** What a Deny or Keep removing changes for other policies and devices (resolveInventoryDenialFacts). */
  denial?: DenialForApproval;
}

type ImpactSummaryBuilder = (input: Record<string, unknown>, ctx: ImpactSummaryContext) => string | null;

/**
 * The keys of `manage_tickets` `fields`, from the schema the tool validates
 * with: the only keys the impact line names. Field keys are caller input, so
 * a key outside the schema (`butNothingIsEmailed`) is counted, never put into
 * words.
 */
const TICKET_FIELD_KEYS: ReadonlySet<string> = new Set(Object.keys(manageTicketsFieldsSchema.shape));

// Caller-supplied values echoed into the line must not be able to carry a
// sentence of their own ("…". Nothing is emailed. "…"): a name has no quotes
// or sentence punctuation, an email address has the address shape. A value
// of any other shape is left out; the approver still sees it in the arguments.
const ECHOABLE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} '\-&]{0,59}$/u;
const ECHOABLE_EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;

function echoable(value: unknown, shape: RegExp): string | null {
  const text = nonEmptyString(value);
  return text && shape.test(text) ? text : null;
}

/** `categoryId` → `category`, `ticketType` → `ticket type`. Display only. */
function fieldWords(key: string): string {
  return key.replace(/Id$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
}

function joinWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? '';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** "the ticket's priority and 1 other field", or "2 ticket fields" when none can be named. */
function describeFieldList(keys: string[]): string {
  const named = keys.filter((k) => TICKET_FIELD_KEYS.has(k)).slice(0, 6).map(fieldWords);
  const rest = keys.length - named.length;
  const plural = rest === 1 ? '' : 's';
  if (named.length === 0) return `${rest} ticket field${plural}`;
  return `the ticket's ${joinWords(rest > 0 ? [...named, `${rest} other field${plural}`] : named)}`;
}

/**
 * manage_tickets update_fields. A requester edit is what makes the call
 * Tier 3 (isInputAwareTier3 reads the same TICKET_REQUESTER_FIELD_KEYS), so it
 * leads the line; other fields are named after it.
 */
function describeTicketFieldUpdate(fieldsValue: unknown): string | null {
  if (!fieldsValue || typeof fieldsValue !== 'object' || Array.isArray(fieldsValue)) return null;
  const fields = fieldsValue as Record<string, unknown>;
  const keys = Object.keys(fields);
  const requesterKeys: readonly string[] = TICKET_REQUESTER_FIELD_KEYS;
  const others = keys.filter((k) => !requesterKeys.includes(k));
  if (!keys.some((k) => requesterKeys.includes(k))) {
    return others.length > 0 ? `Updates ${describeFieldList(others)}.` : null;
  }
  const hasEmail = Object.hasOwn(fields, 'submitterEmail');
  const hasLogin = Object.hasOwn(fields, 'submittedBy');
  const parts: string[] = [];
  if (hasEmail) {
    const email = echoable(fields.submitterEmail, ECHOABLE_EMAIL);
    parts.push(fields.submitterEmail === null ? 'email cleared' : email ? `email ${email}` : 'email');
  }
  if (Object.hasOwn(fields, 'submitterName')) {
    const name = echoable(fields.submitterName, ECHOABLE_NAME);
    parts.push(name ? `name "${name}"` : 'name');
  }
  if (hasLogin) parts.push(fields.submittedBy === null ? 'portal login unlinked' : 'portal user');
  // updateTicketFields (ticketService.ts): an explicit submitterEmail wins,
  // null included, and the notify worker sends no requester email without
  // one. A portal user backfills the address only when the call leaves it
  // out. submittedBy: null drops the login and the contact link derived from
  // it, and keeps the address. A name-only edit changes no address.
  const sentences: string[] = [];
  if (hasEmail && fields.submitterEmail === null) {
    sentences.push('With no requester email address, no requester email is sent for this ticket.');
  } else if (hasEmail || (hasLogin && fields.submittedBy !== null)) {
    sentences.push('Later public replies and the resolved email go to the updated requester.');
  }
  if (hasLogin && fields.submittedBy === null) {
    sentences.push("If the ticket had a portal login, it no longer shows in that login's customer portal.");
    if (!hasEmail) sentences.push('The requester email address does not change, so requester email still goes to it.');
  }
  const head = [`Changes the ticket's requester (${parts.join(', ')}).`, ...sentences].join(' ');
  return others.length > 0 ? `${head} Also updates ${describeFieldList(others)}.` : head;
}

/**
 * #5106: the approval "High impact" box used to always show the tool's
 * catalog description ("List, start, stop, or restart system services on a
 * device.") — true of every call to the tool, not what THIS call does. These
 * builders produce a call-specific sentence from the actual arguments for the
 * common mutating action tools; every other tool (and any call whose
 * arguments don't give enough to say something specific) keeps the catalog
 * fallback below.
 */
const IMPACT_SUMMARY_BUILDERS: Record<string, ImpactSummaryBuilder> = {
  // The rule in words, so the approver sees which devices the group will hold.
  manage_groups: (input) => {
    const action = input.action;
    return action === 'create' || action === 'update' ? describeGroupSaveImpact(action, input) : null;
  },
  // #12956 W03a (review B-3): a Wisp-lane promotion records a two-person trust
  // decision and arms nothing; the approver reads what it changes today
  // (nothing) and later. The ordinary grant keeps the generic line (it is in
  // the frozen IMPACT_SUMMARY_BASELINE of impactSummaryCoverage.contract).
  manage_ai_agents: (input) => (isWispLanePromotion('manage_ai_agents', input) ? wispPromotionApprovalCopy(input).impact : null),
  // #8959 W7: an approval of a removal is for the listed devices only (the pin); approve / clear keep the
  // generic line (frozen IMPACT_SUMMARY_BASELINE).
  manage_software_inventory: (input, ctx) => {
    // #14640, #14795: shared with the chat approval card (approvalCardDetail.ts).
    if (isTitleInOrgAction(input.action)) return describeTitleInOrgImpact(input.action, input, ctx.orgName);
    // #15430: with the policies, devices and removals it changes.
    if (input.action === 'deny') return describeDenyImpact(input, ctx.orgName, ctx.denial);
    if (input.action !== 'remove') return null;
    return describeSoftwareRemovalImpact(input, ctx.denial);
  },
  // Topology M4 Task 4: the materialized proposal names its pinned origin,
  // context, family and expiry; nothing on the device changes.
  diagnose_connectivity: (input) => {
    const recipe = nonEmptyString(input.recipe_id);
    const origin = nonEmptyString(input.origin_device_id);
    const expires = nonEmptyString(input.proposal_expires_at);
    if (!recipe || !origin || !expires) return null;
    return `Runs one bounded ${recipe.replace(/_/g, ' ')} check from device ${origin.slice(0, 8)}... (context ${nonEmptyString(input.context_key) ?? 'default'}, ${nonEmptyString(input.family) ?? 'ipv4'}); observational only, nothing is changed. Not startable after ${expires}.`;
  },
  manage_services: (input) => {
    const action = nonEmptyString(input.action);
    const serviceName = nonEmptyString(input.serviceName);
    if (!serviceName) return null;
    switch (action) {
      case 'restart':
        return `Restarting "${serviceName}" will briefly interrupt it and anything that depends on it.`;
      case 'stop':
        return `Stopping "${serviceName}" will make it — and anything that depends on it — unavailable until it is started again.`;
      case 'start':
        return `Starting "${serviceName}".`;
      default:
        return null;
    }
  },
  run_script: (input) => {
    const deviceIds = Array.isArray(input.deviceIds) ? input.deviceIds : null;
    if (deviceIds && deviceIds.length > 0) {
      const count = deviceIds.length;
      return `Running a script on ${count} device${count === 1 ? '' : 's'}.`;
    }
    // #12774: the catalog text names scriptId/proposalId/propose_script, so a
    // call without deviceIds says what it targets in words instead.
    if (nonEmptyString(input.groupId)) return 'Running a script on the devices in one device group.';
    return 'Running a script on the selected devices.';
  },
  manage_processes: (input) => {
    if (nonEmptyString(input.action) !== 'kill') return null;
    const processName = nonEmptyString(input.processName);
    const processId = nonEmptyString(input.processId);
    if (processName && processId) return `Terminating process "${processName}" (PID ${processId}).`;
    if (processName) return `Terminating process "${processName}".`;
    if (processId) return `Terminating process PID ${processId}.`;
    return null;
  },
  // Neither tool exists in the aiTools registry yet — kept here so the impact
  // map is complete per #5106's spec the moment either ships, rather than
  // needing a second follow-up PR.
  reboot: () =>
    'Rebooting the device will disconnect any active sessions and interrupt running work until it comes back online.',
  shutdown: () =>
    'Shutting down the device will power it off; it will stay unreachable until someone turns it back on.',
  // #9657: plain-language impact for tools whose catalog description is
  // model-facing prompt text. Display only.
  remediate_vulnerability: (_input, ctx) => describeRemediationImpact(ctx.remediation),
  restore_snapshot: () =>
    'Restores data from a backup snapshot. Files at the restore target can be overwritten.',
  trigger_backup: () => 'Starts a backup job now. It uses device and storage resources while it runs.',
  // The catalog fallback for this tool is its model-facing description
  // ("CVEs: get_vulnerability_report."), which says nothing about the call.
  manage_patches: (input) => {
    const count = (value: unknown, singular: string, pluralForm: string): string | null =>
      Array.isArray(value) && value.length > 0 ? `${value.length} ${value.length === 1 ? singular : pluralForm}` : null;
    const patchCount = count(input.patchIds, 'patch', 'patches');
    const deviceCount = count(input.deviceIds, 'device', 'devices');
    const oneDevice = Array.isArray(input.deviceIds) && input.deviceIds.length === 1;
    const partnerWide = 'for every organization under the partner';
    const scope = nonEmptyString(input.ringId) ? 'in one update ring' : partnerWide;
    switch (nonEmptyString(input.action)) {
      case 'install':
        return patchCount && deviceCount
          ? `Installs ${patchCount} on ${deviceCount}. ${oneDevice ? 'The device' : 'Devices'} may restart to finish installing.`
          : 'Installs the selected patches on the selected devices. Devices may restart to finish installing.';
      case 'scan':
        return `Scans ${deviceCount ?? 'the selected devices'} for missing patches. Nothing is installed.`;
      // The handler queues rollback_patches on every listed device that has
      // the patch installed (#12492); the agent runs it through the install
      // path, which may restart the device.
      case 'rollback':
        return `Uninstalls the patch from ${deviceCount ?? 'the selected devices'}. Devices that do not have it installed are skipped. ${oneDevice ? 'The device' : 'Devices'} may restart to finish uninstalling.`;
      // Approval status is partner-wide unless `ringId` names one update ring:
      // the handler upserts patch_approvals with that ring, or null
      // (aiToolsFleet.ts). bulk_approve always writes null; decline with
      // allRings clears the partner-wide row and every ring's.
      case 'approve':
        return `Approves the patch ${scope}. Nothing installs now; patch runs can install it later.`;
      case 'bulk_approve':
        return `Approves ${patchCount ?? 'the selected patches'} ${partnerWide}. Nothing installs now; patch runs can install them later.`;
      case 'decline':
        return `Declines the patch ${input.allRings === true ? `${partnerWide} and in every update ring` : scope}. Nothing is installed or removed now.`;
      case 'defer':
        return `Defers the patch ${scope}. Nothing installs now, and patch runs leave it out until the date (without one, until somebody decides).`;
      default:
        return null;
    }
  },
  // #12774: the catalog fallback for this tool is its budget-compressed
  // action list. Covers every action that can need approval: the static
  // Tier-3 four (edit_comment, delete_comment, move_org, merge) and both arms
  // of the input-aware three (comment, update_status, update_fields), so the
  // line stays true whichever tier the call resolved to.
  manage_tickets: (input, ctx) => {
    switch (nonEmptyString(input.action)) {
      // editTicketComment / deleteTicketComment emit no ticket event (a
      // ticket.commented event would mail the requester) and audit the
      // previous text. A deleted comment is soft-deleted and drops out of the
      // staff and portal reads.
      case 'edit_comment':
        return 'Replaces the text of an existing comment on the ticket. If the comment is public, the requester sees the new text. No email is sent; the old text is kept in the audit log.';
      case 'delete_comment':
        return 'Deletes a comment from the ticket, so staff and, for a public comment, the requester no longer see it. No email is sent; its text is kept in the audit log.';
      // moveTicketOrg: same partner only; re-stamps the ticket's child rows,
      // carries every ticket merged into it (carryMergedTombstonesInTx),
      // clears device_id and requester_contact_id but keeps submitter_name /
      // submitter_email (which the notify worker mails), deletes every
      // ticket_links row touching it, and revalidateTicketAssignee clears an
      // assignee who is not eligible in the target org.
      case 'move_org':
        return "Moves the ticket, with its time entries, parts, attachments and any tickets merged into it, to another organization of the same partner. Its device and its link to the requester's contact record are cleared, but the requester name and email address stay, so the requester is still emailed about public replies. Its links to other tickets are removed, and it is unassigned if its assignee cannot work in that organization.";
      // mergeTickets (#8972): no undo (D4); the source is closed as a
      // tombstone; notifyRequester defaults to "the requesters differ" (D6).
      // Moved comments keep isPublic, so the survivor's requester reads the
      // merged ticket's public replies, and portalTicketReadAccess
      // (routes/portal/ticketReadAccess.ts) grants the merged ticket's
      // requester the survivor.
      case 'merge': {
        const notify = input.notifyRequester === true
          ? 'The requester of the ticket being merged is emailed.'
          : input.notifyRequester === false
            ? 'No email is sent to its requester.'
            : 'Its requester is emailed if the two tickets have different requesters.';
        return `Merges the ticket into the other ticket and closes it; its comments, time entries and attachments move to that ticket. This cannot be undone. If the two tickets have different requesters, each can then read the other ticket's public replies in the customer portal. ${notify}`;
      }
      // Same expression the handler writes (isPublic === true). An agent run's
      // release goes through addAiTriageNote, which is always internal. The
      // requester email is a notice (the reply text only with the partner's
      // fullMessageReply), and none goes out without a submitterEmail.
      case 'comment':
        return input.isPublic === true && !ctx.agentRun
          ? "Posts a public reply on the ticket. The requester can see it and, if the ticket has a requester email, is emailed the reply or a notice of it, depending on the partner's settings."
          : 'Adds an internal note to the ticket. The requester does not see it.';
      // ticketNotifyWorker emails the requester on a change to resolved; a
      // custom statusName maps to a core status only in the database.
      case 'update_status': {
        const status = nonEmptyString(input.status);
        if (status === 'resolved') return 'Resolves the ticket and emails the requester, including the resolution note if one is given.';
        if (nonEmptyString(input.statusName)) {
          const statusName = echoable(input.statusName, ECHOABLE_NAME);
          return `Sets the ticket to ${statusName ? `the custom status "${statusName}"` : 'a custom status'}. If that status counts as resolved, the requester is emailed.`;
        }
        if (status && /^[a-z_]{1,32}$/.test(status)) return `Changes the ticket status to ${status.replace(/_/g, ' ')}.`;
        return null;
      }
      case 'update_fields':
        return describeTicketFieldUpdate(input.fields);
      default:
        return null;
    }
  },
  manage_invoices: (input) => {
    switch (nonEmptyString(input.action)) {
      case 'issue': return 'Issues the invoice to the customer.';
      case 'void': return 'Voids the invoice. It will no longer be payable.';
      case 'record_payment': return 'Records a payment against the invoice.';
      case 'void_payment': return 'Voids a recorded payment, reopening the invoice balance.';
      default: return null;
    }
  },
  // Full-control W17 (#6788).
  manage_backup_verification: (input) =>
    nonEmptyString(input.action) === 'run' ? 'Queues a backup check on the machine. It uses device and storage resources while it runs.' : null,
  manage_c2c_configs: (input) => {
    switch (nonEmptyString(input.action)) {
      case 'create': return 'Chooses whose mail is copied, where it is stored and on what schedule.';
      case 'update': return 'Changes whose mail is copied, where it is stored or on what schedule.';
      case 'delete': return 'Deletes the config. Refused while backup history depends on it.';
      default: return null;
    }
  },
  manage_quotes: (input) =>
    nonEmptyString(input.action) === 'send' ? 'Sends the quote to the customer.' : null,
  manage_pax8_subscriptions: (input) => describePax8Action('manage_pax8_subscriptions', nonEmptyString(input.action)),
  manage_pax8_orders: (input) => input.action === 'submit' ? describePax8Submit(input) : describePax8Action('manage_pax8_orders', nonEmptyString(input.action)),
  manage_contracts: (input) => {
    switch (nonEmptyString(input.action)) {
      case 'activate': return 'Activates the contract so billing starts.';
      case 'pause': return 'Pauses the contract and its billing.';
      case 'resume': return 'Resumes the contract and its billing.';
      case 'cancel': return 'Cancels the contract.';
      default: return null;
    }
  },
  m365_disable_user: () => 'Blocks the Microsoft 365 user from signing in.',
  m365_reset_password: () => 'Resets the Microsoft 365 user\'s password; they are signed out until they use the new one.',
  m365_revoke_sessions: () => 'Signs the Microsoft 365 user out of all active sessions.',
  m365_remove_license: () => 'Removes a license from the Microsoft 365 user; access to the licensed service may end.',
  m365_assign_license: () => 'Assigns a license to the Microsoft 365 user, which may add cost.',
  m365_remove_from_group: () => 'Removes the user from a Microsoft 365 group, which may remove their access.',
  m365_add_to_group: () => 'Adds the user to a Microsoft 365 group, which may grant them access.',
  m365_retire_intune_device: () => 'Retires the device from Intune management and removes company data from it.',
  m365_create_user: () => 'Creates a new Microsoft 365 user account.',
  m365_set_auto_reply: () => 'Sets the Microsoft 365 mailbox auto-reply.',
  // #5173: execute_command multiplexes on `commandType` (input.payload is the
  // agent-command-specific parameters, `z.record(z.string(), z.unknown())` —
  // deliberately unvalidated, so this is a read-only extraction for display,
  // never a validation gate). A commandType not covered here, or one whose
  // payload lacks the field its sentence needs, returns null and falls back
  // to the catalog description below — same no-regression contract as every
  // other builder in this map.
  execute_command: (input) => {
    const commandType = nonEmptyString(input.commandType);
    if (!commandType) return null;
    const payload = input.payload && typeof input.payload === 'object'
      ? input.payload as Record<string, unknown>
      : {};
    const name = nonEmptyString(payload.name);
    const path = nonEmptyString(payload.path);
    const logName = nonEmptyString(payload.logName);
    switch (commandType) {
      case 'kill_process':
        return 'Terminates the process immediately. Unsaved work in it is lost.';
      case 'start_service':
        return name ? `Starting "${name}".` : null;
      case 'stop_service':
        return name
          ? `Stopping "${name}" will make it — and anything that depends on it — unavailable until it is started again.`
          : null;
      case 'restart_service':
        return name ? `Restarting "${name}" will briefly interrupt it and anything that depends on it.` : null;
      case 'list_services':
        return 'Lists services on the device; does not change anything.';
      case 'list_processes':
        return 'Lists running processes on the device; does not change anything.';
      case 'file_read':
        return path ? `Reads "${path}"; does not modify it.` : "Reads a file's contents; does not modify it.";
      case 'file_list':
        return path
          ? `Lists files in "${path}"; does not change anything.`
          : 'Lists files in a directory; does not change anything.';
      case 'event_logs_list':
        return 'Lists available event logs; does not change anything.';
      case 'event_logs_query':
        return logName
          ? `Reads matching entries from the "${logName}" event log; does not change anything.`
          : 'Reads matching event log entries; does not change anything.';
      default:
        return null;
    }
  },
};

/** An action value safe to echo: caller input, so anything else is left out. */
const ECHOABLE_ACTION = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * #12774: the line shown when no impact text exists for a call. Names the tool
 * and action in words and says nothing it cannot know. Never a catalog
 * description: those are model-facing and, under the description budget,
 * can be a bare action list.
 */
export function genericImpactSummary(toolName: string, action: string | undefined): string {
  const named = action !== undefined && ECHOABLE_ACTION.test(action) ? action : undefined;
  return `Runs "${humanizeToolAction(toolName, named)}". There is no plain-language summary of this action, so check its arguments before approving.`;
}

const IDENTIFIER_TOKEN = /\b[a-z][a-z0-9]*_[a-z0-9_]+\b/;
const SQUASHED_LIST = /[a-z],[a-z]/i;
const SCHEMA_PUNCTUATION = /[{}<>]/;

/**
 * True when `text` reads as a sentence for a person: not an action list
 * (`list,get,create`), not an identifier (`get_device_software`), not a
 * schema fragment (`{deviceId, goal}`). Exported for the coverage contract.
 */
export function isProseImpactText(text: string): boolean {
  const t = text.trim();
  return /\s/.test(t) && !IDENTIFIER_TOKEN.test(t) && !SQUASHED_LIST.test(t) && !SCHEMA_PUNCTUATION.test(t);
}

/** The registry definition declares an enum for the tool's sub-operation key. */
function hasActionEnum(toolName: string): boolean {
  const schema = aiTools.get(toolName)?.definition.input_schema as { properties?: Record<string, { enum?: unknown }> } | undefined;
  return Array.isArray(schema?.properties?.[TOOL_ACTION_INPUT_KEYS[toolName] ?? 'action']?.enum);
}

/**
 * Impact = a call-specific sentence from the actual arguments when the
 * tool+action allow one (see IMPACT_SUMMARY_BUILDERS above). Otherwise a
 * single-action tool shows the first sentence of its description (or the
 * guardrail description) when that sentence is prose; a multi-action tool's
 * description is about the tool, not this action, so it and everything else
 * get genericImpactSummary (#12774).
 */
export function buildImpactSummary(
  toolName: string,
  input: Record<string, unknown>,
  guardrail: GuardrailCheck,
  ctx: ImpactSummaryContext = {},
): string {
  const specific = IMPACT_SUMMARY_BUILDERS[toolName]?.(input, ctx);
  if (specific) return specific;
  const action = resolveActionForTool(toolName, input);
  if (action === undefined && !hasActionEnum(toolName)) {
    const description = aiTools.get(toolName)?.definition.description || guardrail.description;
    const sentence = description ? firstSentence(description) : '';
    if (isProseImpactText(sentence)) return sentence;
  }
  return genericImpactSummary(toolName, action);
}

/**
 * `scopeDeviceId` (P2-2) is appended to the hashed material ONLY when it is
 * non-null, so every key derived before this parameter existed — and every
 * key derived for an unscoped intent today — is byte-identical to what it
 * always was. A scoped intent must NOT collide with the unscoped one that
 * shares its run/tool/arguments, and two intents that differ only in their
 * scope device (the sweep fan-out case: same tool, same args, one per device)
 * must land on DIFFERENT keys or the partial unique index would collapse the
 * whole sweep to one live intent.
 */
export function deriveIdempotencyKey(
  actorId: string,
  actionName: string,
  digest: string,
  scopeDeviceId: string | null = null,
): string {
  const material = scopeDeviceId
    ? `${actorId}:${actionName}:${digest}:${scopeDeviceId}`
    : `${actorId}:${actionName}:${digest}`;
  return createHash('sha256').update(material).digest('hex');
}

/**
 * #5205 W04 (#5209), baseline §5.2. The predicate that decides whether an
 * existing LIVE intent found by an idempotency-key conflict is the SAME task
 * operation being re-proposed — the only condition under which the "reused by
 * another run" rejection relaxes its run-identity clause.
 *
 * Exported so its truth table is unit-testable directly: this predicate is the
 * hinge of the continuation contract, and every false-positive is a
 * cross-run/cross-task attachment.
 *
 * `existing.taskId !== null` is redundant with the equality below (a null can
 * never equal a non-null uuid) and is kept only to state the invariant a
 * reader needs: a task-linked proposal must never attach to a LEGACY task-less
 * intent. Do not "simplify" it away without leaving that sentence behind.
 */
export function isSameTaskOperationReuse(
  existing: { taskId: string | null; operationKey: string | null },
  taskContext: { taskId: string; operationKey: string } | null,
): boolean {
  return (
    taskContext !== null
    && existing.taskId !== null
    && existing.taskId === taskContext.taskId
    && existing.operationKey === taskContext.operationKey
  );
}

/**
 * #5205 W04 (#5209), baseline C6/H1: the ONE place an intent's idempotency key
 * is chosen. A task-linked intent keys on TASK identity so
 * `action_intents_org_idem_uniq` stays the single ON CONFLICT arbiter; every
 * other intent keeps the byte-identical legacy derivation.
 *
 * Exported for direct unit coverage of both branches and their disjointness.
 */
export function deriveIntentIdempotencyKey(args: {
  taskContext: { taskId: string; operationKey: string } | null;
  explicitKey: string | undefined;
  toolName: string;
  argumentDigest: string;
  actorId: string;
  scopeId: string | null;
}): string {
  if (args.taskContext) {
    return deriveIdempotencyKey(
      `task:${args.taskContext.taskId}`,
      args.toolName,
      args.argumentDigest,
      args.taskContext.operationKey,
    );
  }
  return args.explicitKey
    ?? deriveIdempotencyKey(args.actorId, args.toolName, args.argumentDigest, args.scopeId);
}

export function computeExpiresAt(
  source: ActionIntentSource,
  approvalScope: ActionIntentApprovalScope,
  chatApprovalWindowMs?: number,
): Date {
  if (source === 'ai_agent') return new Date(Date.now() + AGENT_INTENT_EXPIRY_MS);
  // Tool catalog W04 (#5219): a parked flow step waits FLOW_APPROVAL_TTL_HOURS
  // (default 24 h) for a human, whatever its approval scope.
  if (source === 'flow') return new Date(Date.now() + flowApprovalTtlHours() * 3_600_000);
  if (source !== 'chat') return new Date(Date.now() + MCP_EXPIRY_MS);
  const ms = approvalScope === 'supervised'
    ? clampChatApprovalWindowMs(chatApprovalWindowMs)
    : FOUR_EYES_CHAT_EXPIRY_MS;
  return new Date(Date.now() + ms);
}

/** #6475 — a supervised chat intent's window: the configured timeout, bounded to 5-60 min. */
function clampChatApprovalWindowMs(windowMs: number | undefined): number {
  if (windowMs === undefined || !Number.isFinite(windowMs)) return CHAT_EXPIRY_MS;
  return Math.min(
    AI_APPROVAL_TIMEOUT_MAX_MINUTES * 60_000,
    Math.max(AI_APPROVAL_TIMEOUT_MIN_MINUTES * 60_000, Math.floor(windowMs)),
  );
}

function toSnapshot(
  intent: ActionIntent,
  approvalRequestIds: string[],
  requesterApprovalRequestId: string | null,
  fanOutUserIds: string[] = [],
): ActionIntentSnapshot {
  return {
    id: intent.id,
    status: intent.status,
    actionName: intent.actionName,
    argumentDigest: intent.argumentDigest,
    source: intent.source,
    expiresAt: intent.expiresAt,
    result: intent.result,
    errorCode: intent.errorCode,
    approvalRequestIds,
    requesterApprovalRequestId,
    approvalExpiresAt: intent.approvalExpiresAt,
    fanOutUserIds,
  };
}

// ---------------------------------------------------------------------------
// createActionIntent
// ---------------------------------------------------------------------------

interface CreationResult {
  intent: ActionIntent;
  approvalRequestIds: string[];
  requesterApprovalRequestId: string | null;
  /** userIds that received a fanned-out approval row, in the same order as approvalRequestIds — used for the post-commit push fan-out. Empty on an idempotent replay. */
  fanOutUserIds: string[];
  isNew: boolean;
  /** Which of effectDigest.ts's three outcomes the pinning attempt produced.
   * Carried out of the transaction so the `unresolved` cases can be audited
   * AFTER commit (the intent id doesn't exist until the insert returns, and
   * an event for a rolled-back intent would be a lie). */
  effectDigestOutcome: EffectDigestOutcome;
  /** #12956 W02: the holder a guarded Wisp proposal points at (isNew is false; nothing was stored). */
  effectGuardedBy?: WispEffectHolder;
}

/**
 * Wave 5 Part B (#3827) — the real decision-state gate. `'unattempted'` iff
 * ALL THREE hold: the sub-flag is on, the intent is agent-originated (a
 * human-authored chat/MCP intent means a human already decided — there is
 * nothing for policy to authorize), and the intent classified `supervised`
 * (four_eyes requires a SECOND human by definition; policy is a mechanism,
 * not a principal, and cannot stand in for that reviewer — locked quorum
 * decision, plan header). Every other case returns `'human_required'`,
 * exactly Part A's stub output — so flag-off is BYTE-IDENTICAL to Part A: no
 * other condition below is even evaluated once the flag check fails.
 *
 * Deliberately NOT checked here (Task 5, #3827 — a later task in this same
 * plan): the run's `mode`. `attemptPolicyDecision` (policyDecide.ts) is the
 * only consumer of the `'unattempted'` state this function produces, and it
 * re-verifies the LIVE effective policy (registry membership, per-agent
 * authorization, guardrails, kill state, caps) before ever authorizing
 * anything — an `'unattempted'` intent from a shadow-mode run degrades to
 * `human_required` there, it does not execute unattended.
 */
/**
 * #4442 W04 — everything CREATION knows about a sweep-minted proposal's act
 * eligibility. Assembled by the CALLER from system state (the effective
 * schedule and the run's own trusted evidence subject);
 * `resolvePolicyDecisionState` only READS it, so the gate stays pure and
 * directly unit-testable. Freshness and the live condition re-probe are
 * decide-time concerns and deliberately not here — see
 * `policyDecide.ts`'s `attemptPolicyDecision`.
 */
export interface SweepActEligibility {
  /** The EFFECTIVE (partner baseline ∧ org override) act-mode value. */
  scheduleActMode: boolean;
  /** The SYSTEM's own subject for the evidence row this proposal cites. */
  subject: { kind: AiSweepKind; key: string; observedAt: string | null };
  /** Whether the intent's arguments name exactly that subject. */
  argumentsMatchSubject: boolean;
}

/**
 * @internal Exported ONLY for `policyDecide.sweepFlagOff.test.ts` and
 * `intentService.sweepAct.test.ts` (#4442 W04). The eight-gate ladder below
 * decides whether a Tier-3 intent may be authorized without a human, so it
 * deserves a direct unit surface rather than being reachable only through
 * `createActionIntent`'s full transaction. Not part of the module's public
 * API — production callers go through `createActionIntent`.
 */
export function __resolvePolicyDecisionStateForTest(
  args: Parameters<typeof resolvePolicyDecisionState>[0],
): ActionIntentPolicyDecisionState {
  return resolvePolicyDecisionState(args);
}

function resolvePolicyDecisionState(args: {
  guardrail: GuardrailCheck;
  approvalScope: ActionIntentApprovalScope;
  agentRun: AgentRunRef;
  toolName: string;
  input: Record<string, unknown>;
  /**
   * The run's OWN policy-snapshot mode (loaded.run.policySnapshot?.effective
   * ?.mode above), NOT re-resolved from the agent's current live policy —
   * this is the creation-time half of the LOCKED quorum decision "policy-
   * decide requires mode === 'act'" (plan header, Task 5, #3827).
   * policyDecide.ts's attemptPolicyDecision re-checks the CURRENT live mode
   * again at attempt time (an operator can flip act -> shadow as a brake
   * between creation and attempt) and keeps its own check even after this
   * one ships, as defense in depth — see its comment. Undefined for a
   * malformed/legacy snapshot; anything but the literal string 'act' fails
   * closed to human_required, same as every other branch here.
   */
  agentMode: string | undefined;
  /**
   * P2-2 (#4189): true when the caller pinned an explicit target device
   * (`CreateActionIntentInput.scope`) — i.e. this is a SWEEP-minted proposal
   * from a device-less run. See the `hasScope` branch below.
   */
  hasScope: boolean;
  /**
   * #4442 W04: `action_intents.trigger_kind` (W01) for the intent being
   * created. The sweep-act allowance below keys on THIS, not on "has a
   * scope" — load-bearing, so a ticket scope, or a scope kind added later,
   * cannot inherit the allowance by having a scope.
   */
  triggerKind?: string | null;
  /** #4442 W04: system-assembled act eligibility; absent = not act-eligible. */
  sweepAct?: SweepActEligibility;
}): ActionIntentPolicyDecisionState {
  void args.toolName;
  void args.input;
  if (!policyDecideEnabled()) return 'human_required';
  // Phase 2 P2-1: a Tier-2 intent (only ever agent-originated + supervised —
  // see the `agentTier2` gate above) is NEVER policy-decidable. Policy-decide
  // exists to stand in for a human on a Tier-3 supervised call the operator
  // has pre-authorized; a Tier-2 call already auto-executes for every OTHER
  // principal and only reaches this function at all because the ai_agent
  // principal is filing it as a supervised intent for a human to see — that
  // human step is the point, not a gap to skip.
  if (args.guardrail.tier < 3) return 'human_required';
  // P2-2 (#4189) — spec §4.2 AMENDMENT: a sweep-minted proposal is a
  // supervised inbox card THIS WAVE, never a policy-decided auto-execution.
  // An explicit `scope` is the only signal creation has that this intent was
  // minted for a device the run itself is not bound to, and it is
  // agent-principal-only (rejected above for every other principal), so it
  // cannot be forged into a decidability change from the outside.
  //
  // Why the scope and not the run's profile: a sweep proposal is fanned out
  // per DEVICE from one device-less run, so the human reviewing it is being
  // shown a target the run never established for itself. Policy-decide's
  // pre-authorization was written against the run-bound target — extending
  // it to a target the operator's per-agent authorization never saw is a
  // wider grant than it was reviewed as. Act-mode auto-execution for sweeps
  // is roadmap #4442 (explicitly OUT of P2-5, quorum 2026-09-01), behind
  // its own review, and is expected to REPLACE this line rather than route
  // around it.
  // #4442 W04 — the narrow replacement for P2-2's blanket `if (args.hasScope)`.
  // A scoped intent is decidable ONLY when every one of these holds; anything
  // unresolved falls through to human_required, like every other branch here.
  // Keying on trigger_kind and NOT on "has a scope" is load-bearing: a ticket
  // scope (P2-4), or a scope kind added later, must not inherit this allowance.
  //
  // `sweepActEnabled()` is checked FIRST inside the branch, before anything
  // else on `args` is even read, so the flag-off regression control's "reads
  // nothing else" assertion holds (policyDecide.sweepFlagOff.test.ts).
  if (args.hasScope) {
    if (!sweepActEnabled()) return 'human_required';
    if (args.triggerKind !== 'sweep_finding') return 'human_required';
    const act = args.sweepAct;
    if (!act) return 'human_required';
    if (!act.scheduleActMode) return 'human_required';
    if (!act.argumentsMatchSubject) return 'human_required';
    // Freshness and the live condition re-probe are DECIDE-time, not here —
    // see attemptPolicyDecision. Creation cannot probe: it runs inside the
    // intent's own transaction and a probe there would hold a pooled
    // connection across a second query for every proposal in the occurrence.
  }

  if (!args.agentRun) return 'human_required';
  if (args.approvalScope !== 'supervised') return 'human_required';
  if (args.agentMode !== 'act') return 'human_required';
  return 'unattempted';
}

interface HumanFanoutArgs {
  /** Same connection/transaction the intent insert ran on (system-scoped). */
  db: Database;
  /** The just-inserted (or freshly re-cancelled) intent row. */
  inserted: ActionIntent;
  toolName: string;
  actionArguments: Record<string, unknown>;
  argumentDigest: string;
  requestingClientLabel: string;
  targetSummary: string;
  /** Human headline for the approval row, push, and bell — never the raw signature. */
  actionLabel: string;
  riskTier: 'medium' | 'high' | 'critical';
  impactSummary: string;
  expiresAt: Date;
  agentRun: AgentRunRef;
  /**
   * Tool catalog W04 (#5219): set for a flow-origin intent — requester-less
   * like an agent intent, so it takes the same pool branch (no requester
   * short-circuit, no sole-operator fallback). `eligibleApprovers` already
   * excludes the delegator and the manual-run triggerer.
   */
  flowRunId: string | null;
  approvalScope: ActionIntentApprovalScope;
  eligibleApprovers: string[];
  agentEligibleApprovers: string[];
  requesterEligible: boolean;
  requesterId: string;
  /**
   * Review finding #1: diagnostics from the org-wide-governance ceiling
   * filter that produced `eligibleApprovers`/`requesterEligible` (null when
   * the intent isn't org-wide-governance-shaped, or no candidate reached the
   * filter). Used ONLY to pick a more truthful cancellation errorCode below
   * — never widens who is actually eligible.
   */
  governanceDiagnostics?: ResolveIntentApproversDiagnostics | null;
}

interface HumanFanoutResult {
  approvalRequestIds: string[];
  requesterApprovalRequestId: string | null;
  fanOutUserIds: string[];
  /** `inserted`, or the cancelled row when no eligible approver was found. */
  finalIntent: ActionIntent;
}

/**
 * Verbatim extraction of createActionIntent's pre-refactor inline fan-out
 * block (approval_requests inserts for every scope branch, plus the
 * no-eligible-approver fail-closed cancellation). Runs on the SAME
 * transaction the intent insert used (`args.db`), so the whole thing still
 * commits or rolls back atomically with the insert — moving this out of the
 * closure changes nothing about atomicity, only where the code lives.
 */
async function runHumanFanout(args: HumanFanoutArgs): Promise<HumanFanoutResult> {
  const {
    db: tx,
    inserted,
    toolName,
    actionArguments,
    argumentDigest,
    requestingClientLabel,
    targetSummary,
    actionLabel,
    riskTier,
    impactSummary,
    expiresAt,
    agentRun,
    flowRunId,
    approvalScope,
    eligibleApprovers,
    agentEligibleApprovers,
    requesterEligible,
    requesterId,
    governanceDiagnostics,
  } = args;

  let approvalRequestIds: string[] = [];
  let requesterApprovalRequestId: string | null = null;
  let fanOutUserIds: string[] = [];

  const approvalRowFor = (userId: string) => ({
    userId,
    requestingClientLabel,
    actionLabel,
    actionToolName: toolName,
    actionArguments,
    riskTier,
    riskSummary: impactSummary,
    status: 'pending' as const,
    expiresAt,
    intentId: inserted.id,
    boundArgumentDigest: argumentDigest,
    isRecursive: false,
  });

  // Shared by the supervised short-circuit and the four_eyes sole-operator
  // branch below: both create exactly one approval_requests row owned by
  // a single user and derive the same trio of locals from it.
  const insertSingleApproverRow = async (
    userId: string,
  ): Promise<{
    approvalRequestIds: string[];
    requesterApprovalRequestId: string | null;
    fanOutUserIds: string[];
  }> => {
    const rows = await tx
      .insert(approvalRequests)
      .values([approvalRowFor(userId)])
      .returning({ id: approvalRequests.id });
    if (rows[0]) {
      return {
        approvalRequestIds: [rows[0].id],
        requesterApprovalRequestId: rows[0].id,
        fanOutUserIds: [userId],
      };
    }
    return { approvalRequestIds: [], requesterApprovalRequestId: null, fanOutUserIds: [] };
  };

  if (agentRun || flowRunId) {
    // Agent (and flow, #5219) intents have NO requester, so neither the supervised
    // requester short-circuit nor the sole-operator fallback below can
    // apply. Supervised fans out to the action-and-target-eligible humans
    // resolved above (spec §3.4: any human with the action's RBAC AND
    // access to the concrete target); four_eyes keeps the org-wide
    // approvals:decide pool unchanged. An empty pool falls through to the
    // no_eligible_approvers cancellation below.
    const pool = approvalScope === 'four_eyes' ? eligibleApprovers : agentEligibleApprovers;
    if (pool.length > 0) {
      const rows = await tx
        .insert(approvalRequests)
        .values(pool.map(approvalRowFor))
        .returning({ id: approvalRequests.id });
      approvalRequestIds = rows.map((r) => r.id);
      fanOutUserIds = pool;
    }
  } else if (approvalScope === 'supervised') {
    // Supervised short-circuit (tier3-supervised-four-eyes split design
    // §4.2): exactly one approval row, always owned by the requester,
    // BEFORE the eligible-approver branch below — supervised does not
    // require approvals:decide at all, so this must work even when
    // eligibleApprovers is empty and requesterEligible is false (the
    // requester holds no approval permission whatsoever). The
    // assurance-level gate is enforced later in the decide handler
    // (Task 5), same as the sole-operator four_eyes branch.
    ({ approvalRequestIds, requesterApprovalRequestId, fanOutUserIds } =
      await insertSingleApproverRow(requesterId));
  } else if (eligibleApprovers.length > 0) {
    const rows = await tx
      .insert(approvalRequests)
      .values(eligibleApprovers.map(approvalRowFor))
      .returning({ id: approvalRequests.id });
    approvalRequestIds = rows.map((r) => r.id);
    fanOutUserIds = eligibleApprovers;
  } else if (requesterEligible && !isSoleOperatorSelfApprovalForbidden(toolName, actionArguments)) {
    // Sole-operator branch: the only eligible approver is the requester.
    // Create one row carrying the digest; the assurance-level >= 3 gate is
    // enforced later, in the decide handler (Task 5), not here.
    // PAM elevation intents and Wisp-lane promotions never take this branch —
    // they fall through to the no_eligible_approvers cancellation below.
    ({ approvalRequestIds, requesterApprovalRequestId, fanOutUserIds } =
      await insertSingleApproverRow(requesterId));
  }

  let finalIntent: ActionIntent = inserted;
  if (approvalRequestIds.length === 0) {
    // No eligible approvers and the requester isn't one either — fail
    // closed: create then immediately cancel, visible in audit (spec §4
    // step 4 / §8).
    //
    // Review finding #1: when the ONLY reason nobody survived is the
    // org-wide-governance site ceiling (every approvals:decide holder
    // resolved fine but was site/exact-device restricted), report that as a
    // distinct errorCode — `no_eligible_approvers` alone can't tell an
    // operator "nobody holds the permission at all" apart from "several
    // people do, but none of them can actually approve this specific
    // org-wide grant".
    const cancelErrorCode =
      governanceDiagnostics && governanceDiagnostics.droppedBySiteCeiling > 0
        ? 'no_eligible_approvers_site_ceiling'
        : 'no_eligible_approvers';
    const [cancelled] = await tx
      .update(actionIntents)
      .set({ status: 'cancelled', errorCode: cancelErrorCode, decidedAt: new Date() })
      .where(eq(actionIntents.id, inserted.id))
      .returning();
    finalIntent = cancelled ?? {
      ...inserted,
      status: 'cancelled',
      errorCode: cancelErrorCode,
    };
    // #5205 W05 (#5210), spec §6.3: this row is freshly inserted in THIS same
    // transaction (createActionIntent's caller), so the CAS above cannot lose
    // a race — `cancelled` truthy is the ordinary case; the ?? fallback above
    // exists only for a defensive read-shape mismatch, not a real loss. A
    // task-linked intent reaches this path too: `reserveOperation` already ran
    // earlier in the SAME transaction (spec §6.5), before this fail-closed
    // cancel — a no-eligible-approvers task operation must not strand the
    // task in `waiting` any more than any other terminal writer.
    if (cancelled) {
      // Nothing was ever dispatched — terminally `cancelled` on the operation
      // too (distinct from `abandoned`), same reasoning as
      // cancelActionIntent's identical branch below.
      if (isTaskLinkedIntent(inserted)) {
        await markOperationCancelled(tx, inserted.id);
      }
      await publishIntentTerminalOutbox(
        tx,
        { id: inserted.id, orgId: inserted.orgId, taskId: inserted.taskId, requestingFlowRunId: inserted.requestingFlowRunId ?? null },
        'intent_cancelled',
      );
    }
  }

  return { approvalRequestIds, requesterApprovalRequestId, fanOutUserIds, finalIntent };
}

interface NotifyFannedOutApproversArgs {
  orgId: string;
  intentId: string;
  approvalRequestIds: string[];
  fanOutUserIds: string[];
  requestingClientLabel: string;
  targetSummary: string;
  actionLabel: string;
  /** Passed to `withDbAccessContext` for the push-token read only — the
   *  in-app notification always runs system-scoped (see the call below).
   *  `userId` on it may be null (agent-originated fan-out has no requester);
   *  the token read is keyed on the loop's OWN `userId` param, not this
   *  context's — see db/index.ts's `DbAccessContext.userId` doc comment. */
  dbContext: DbAccessContext;
}

/**
 * Best-effort in-app + push notification for a just-fanned-out set of
 * approval rows, AFTER whatever transaction created them commits (#1105) —
 * never hold a DB transaction open across the push network round-trip.
 * Extracted (wave 5 Part B, #3827) so `runDeferredHumanFanout` below can
 * deliver the SAME notifications a normal creation-time human fan-out would
 * have, instead of a second, drifting copy of this loop.
 */
async function notifyFannedOutApprovers(args: NotifyFannedOutApproversArgs): Promise<void> {
  const { orgId, intentId, approvalRequestIds, fanOutUserIds, requestingClientLabel, actionLabel, dbContext } = args;
  for (let i = 0; i < approvalRequestIds.length; i++) {
    const approvalId = approvalRequestIds[i];
    const userId = fanOutUserIds[i];
    if (!approvalId || !userId) continue;
    // In-app FIRST, then push. getUserPushTokens reads mobile_devices
    // exclusively, so before wave 2 an approver with no enrolled phone was
    // notified by NOTHING — no row, no email, no event — while the push
    // failure was swallowed to console.error. The in-app row is the channel
    // that always exists, so it must not be downstream of the phone lookup.
    try {
      // runOutsideDbContext first: a bare system wrapper inside an ambient
      // request context is a passthrough (db/index.ts ~440), and this
      // cross-user insert would then 42501 into the catch below.
      await runOutsideDbContext(() => withSystemDbAccessContext(() =>
        createNotification({
          userId,
          orgId,
          type: 'approval',
          priority: 'high',
          title: 'Approval requested',
          message: `${requestingClientLabel}: ${actionLabel}`,
          link: `/approvals#intent-${intentId}`,
          metadata: { approvalId, intentId },
          // Survives outbox/BullMQ redelivery: one approver, one intent, one
          // row in the bell.
          dedupeKey: `intent-approval:${intentId}`,
        })));
    } catch (err) {
      // Sentry, not just console.error. This is the highest-stakes swallow in
      // the wave: it is the ONLY channel a phoneless approver has, and the
      // wave exists because the equivalent push failure was console.error-only
      // and nobody found out for months. Every neighbouring file in this
      // subsystem pairs the log with captureException; this one must too.
      captureException(err instanceof Error ? err : new Error(String(err)));
      console.error(
        `[intentService] in-app approval notification failed ` +
          `(intent=${intentId} approval=${approvalId} user=${userId})`,
        err,
      );
    }

    try {
      const tokens = await withDbAccessContext(dbContext, () => getUserPushTokens(userId));
      await dispatchApprovalPushToTokens(tokens, {
        approvalId,
        actionLabel,
        requestingClientLabel,
      });
    } catch (err) {
      console.error('[intentService] approval push dispatch failed', approvalId, err);
    }
  }
}

/**
 * Fire-and-forget trigger for a freshly-`'unattempted'` intent (wave 5 Part
 * B, #3827). Dynamic `import()` — NOT a static import of `./policyDecide` —
 * is load-bearing, not stylistic: `policyDecide.ts` statically imports
 * `runDeferredHumanFanout` from THIS file (its deterministic-failure degrade
 * path), so a static import here in the other direction would be a genuine
 * circular module dependency between the two. Resolved lazily, inside a
 * function body, after both modules have finished evaluating, this never
 * cycles. Errors — INCLUDING `PolicyDecisionTransientError`, the
 * discriminated signal `attemptPolicyDecision` throws for a transient
 * DB/Redis fault (review fix, #3827) — are deliberately swallowed here
 * (never rejected back to this call's own caller, and never retried from
 * this end): this trigger is fire-and-forget and does not survive a
 * crash/restart, so it cannot be the retry lane. The outbox's
 * `intent_created` recovery branch (intentReleaseWorker.ts) is that lane —
 * it's the one durable caller that rethrows `PolicyDecisionTransientError`
 * so BullMQ redelivers the job; this call site logging-and-dropping the same
 * error is correct, not a gap.
 */
function triggerPolicyDecisionAttempt(intentId: string): void {
  import('./policyDecide')
    .then((mod) => mod.attemptPolicyDecision(intentId))
    .catch((err) => {
      captureException(err instanceof Error ? err : new Error(String(err)));
      console.error(`[intentService] attemptPolicyDecision failed for intent ${intentId}:`, err);
    });
}

/**
 * The guardrail check `createActionIntent` runs, with the proposal context
 * loaded first when the tool call names one.
 *
 * Exported so the seam is directly testable: without the context, a
 * proposal-backed run_script would be refused here as tier 4 `tool_blocked`,
 * and every proposal intent would die at creation.
 *
 * The load is a plain read outside any transaction — this runs BEFORE the
 * creation transaction opens, so it cannot double-hold a pooled connection.
 */
/**
 * Tool catalog W05 (#5220), Decision 12: a flow built-in step has no core
 * classification. Its tier is the built-in's own `tierFor` on the immutable
 * input; at Tier 3 one supervised approver (the Tier-3-only gate below
 * refuses anything lower for a flow principal).
 */
function builtinGuardrailCheck(toolName: string, input: Record<string, unknown>): GuardrailCheck {
  const tier = flowBuiltinTierFor(toolName as Parameters<typeof flowBuiltinTierFor>[0], input);
  const description = `${toolName} — flow built-in step`;
  // W6 (#5221): a fleet script step's scope follows the script (core run_script's classification).
  const approvalScope = toolName === 'run_script_on_targets' ? fleetApprovalScope(input) : 'supervised';
  return tier === 3
    ? { tier: 3, allowed: true, requiresApproval: true, readOnly: false, approvalScope, description }
    : { tier, allowed: true, requiresApproval: false, readOnly: false, description };
}

export async function resolveGuardrailForIntent(
  toolName: string,
  input: Record<string, unknown>,
  orgId: string | null,
  provided?: GuardrailContext,
): Promise<{ check: GuardrailCheck; context: GuardrailContext | undefined }> {
  const context = provided
    ?? (toolName === 'run_script' && typeof input.proposalId === 'string' && orgId
      ? await loadProposalGuardrailContext(input, orgId)
      : undefined);
  return { check: checkGuardrails(toolName, input, context), context };
}

/** A validated `wispAssessment` input plus what `createActionIntent` derives from it up front. */
type WispAssessmentContext = NonNullable<CreateActionIntentInput['wispAssessment']> & {
  /** The calling principal's run; the run load re-reads it by this id. */
  runId: string;
  /** Wave map C1: a Record-only proposal is inserted already terminal. */
  recordOnly: boolean;
};

/** Lowercase canonical UUID of any version, the form Postgres returns. */
const CANONICAL_UUID_ANY_VERSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * #12956 W01 (wave map C1, C4): the pre-DB half of the Wisp proposal contract.
 * Runs FIRST in `createActionIntent`, before any other check, because the
 * trigger it derives replaces the caller's.
 *
 *  - Every principal (chat, MCP, agent, flow): a caller-supplied key with the
 *    reserved `wisp-proposal:` prefix is refused (`idempotency_key_reserved`)
 *    (when `wispAssessment` is absent).
 *    Otherwise an MCP caller could put a proposal's key in the org first and
 *    hold the live index against it.
 *  - Without `wispAssessment`, a caller trigger of kind `wisp_assessment` is
 *    refused: only this input (and `recordRefusedProposal`) stamps that kind.
 *  - With it: the `ai_agent` principal only, its shape, and none of the inputs
 *    it derives or that would give the row a second decision path.
 *
 * The run itself (`profile = 'assessment'`, a grant, and no device) is checked
 * after the run load, inside `createActionIntent`.
 */
function validateWispAssessmentInput(
  auth: AuthContext,
  input: CreateActionIntentInput,
): WispAssessmentContext | null {
  const wisp = input.wispAssessment;
  const invalid = (message: string): never => {
    throw new ActionIntentError(message, 'wisp_input_invalid');
  };
  if (wisp === undefined) {
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.startsWith(WISP_PROPOSAL_IDEMPOTENCY_PREFIX)) {
      throw new ActionIntentError(
        `Idempotency keys starting with "${WISP_PROPOSAL_IDEMPOTENCY_PREFIX}" are reserved for Wisp assessment proposals`,
        'idempotency_key_reserved',
      );
    }
    if (input.trigger?.kind === 'wisp_assessment') {
      invalid('A wisp_assessment trigger is derived from wispAssessment and cannot be supplied');
    }
    return null;
  }
  if (auth.principal.kind !== 'ai_agent') {
    return invalid(`wispAssessment is only valid for the ai_agent principal (got principal '${auth.principal.kind}')`);
  }
  if (wisp === null || typeof wisp !== 'object') return invalid('wispAssessment must be an object');
  if (input.trigger !== undefined) invalid('A trigger cannot be combined with wispAssessment: the proposal derives its own');
  if (input.idempotencyKey !== undefined) {
    invalid('An explicit idempotencyKey cannot be combined with wispAssessment: the proposal identity is the key');
  }
  if (
    input.task !== undefined
    || input.planApproval !== undefined
    || input.autonomy !== undefined
    || input.sweepAct !== undefined
    || input.coordinatorCarrier !== undefined
  ) {
    invalid('wispAssessment cannot be combined with task, plan-approval, autonomy, sweep-act or coordinator-carrier context');
  }
  if (!isBuiltAssessmentAutonomyLevel(wisp.level)) {
    invalid('wispAssessment.level is not a built assessment autonomy level');
  }
  if (typeof wisp.reason !== 'string' || wisp.reason.length === 0 || wisp.reason.length > ASSESSMENT_AUTONOMY_REASON_MAX) {
    invalid(`wispAssessment.reason must be 1..${ASSESSMENT_AUTONOMY_REASON_MAX} characters`);
  }
  if (!Number.isSafeInteger(wisp.ordinal) || wisp.ordinal < 0) {
    invalid('wispAssessment.ordinal must be a non-negative integer');
  }
  if (wisp.concernId !== null && (typeof wisp.concernId !== 'string' || !CANONICAL_UUID_ANY_VERSION.test(wisp.concernId))) {
    invalid('wispAssessment.concernId must be null or a canonical lowercase UUID');
  }
  return {
    level: wisp.level,
    reason: wisp.reason,
    ordinal: wisp.ordinal,
    concernId: wisp.concernId,
    runId: auth.principal.runId,
    recordOnly: wisp.level === 'record_only',
  };
}

export async function createActionIntent(
  auth: AuthContext,
  input: CreateActionIntentInput,
): Promise<ActionIntentSnapshot> {
  // #12956 W03a (plan D7; review B-1): first, before anything reads the
  // arguments or charges a carrier's churn guard. A Wisp-lane promotion is
  // filed only by the promote route, which marks its own intent; the marker
  // is meaningless on anything else. The guard keys on the arguments, so a
  // call is refused whichever carrier brought it.
  if (isWispLanePromotion(input.toolName, input.input) !== (input.wispPromotionRoute === true)) {
    throw new ActionIntentError(WISP_PROMOTION_ROUTE_ONLY_MESSAGE, 'wisp_promotion_route_only');
  }
  // #12956 W01: next after the promotion-route guard, so the reserved key and the Wisp input are refused
  // before anything else reads them, and so the derived trigger below is the
  // one every later check and the insert see.
  const wispAssessment = validateWispAssessmentInput(auth, input);
  // #12956 W02 (wave map C1b, C7): a Wisp proposal whose op key cannot be
  // stored (over 200 characters) has no effect identity, so the effect guard
  // cannot run for it. Refused here, before any other check reads it; the
  // finalizer stores it as `wisp_refused:create_refused`. The op key does not
  // depend on the service-name rule (only the effect object does), so the
  // exact rule is enough to decide this before the device is read.
  if (wispAssessment && !wispEffectIdentity(input.toolName, input.input, 'exact').ok) {
    throw new ActionIntentError(
      'The proposal cannot be keyed for the effect guard: its operation key is longer than 200 characters',
      'wisp_effect_unkeyable',
    );
  }
  // #12956 W02 (wave map C5, C7): a Wisp proposal is scoped to a device only
  // for a tool whose device arguments are its complete target, as the
  // finalizer resolves it (`resolveProposalDeviceTarget`). Any other tool
  // with a device scope is refused here too, so this writer cannot store a
  // Wisp intent for a device tool the release worker does not classify.
  if (
    wispAssessment
    && input.scope !== undefined
    && 'deviceId' in input.scope
    && !DEVICE_COMPLETE_TARGET_TOOLS.has(input.toolName)
  ) {
    throw new ActionIntentError(
      `"${input.toolName}" does not name its complete device target, so it cannot be a device-scoped Wisp proposal`,
      'wisp_target_indirect',
    );
  }
  // A Wisp proposal's trigger is DERIVED, never the caller's (wave map C4). It
  // goes through the same schema parse as a caller trigger, so the stored
  // shape cannot differ. `refId` is the principal's run, which the run load
  // below reads by exactly this id.
  const trigger = wispAssessment
    ? remediationTriggerSchema.parse({
      kind: 'wisp_assessment',
      refId: wispAssessment.runId,
      key: wispAssessmentTriggerKey(wispAssessment.concernId),
    })
    : input.trigger === undefined ? undefined : remediationTriggerSchema.parse(input.trigger);
  // Mutual source/principal consistency (wave 3b): an ai_agent principal may
  // ONLY write source='ai_agent' rows, and nothing else may claim that
  // source. The requester-less attribution facts (requestedByUserId NULL +
  // requestingAgentRunId) key off this pairing, so a mismatch is rejected
  // outright rather than recorded as whatever synthetic user the agent's
  // attribution record carries — or, in the other direction, as a human
  // intent masquerading as an agent proposal.
  // An MCP-filed run_script { proposalId } is decided by the partner's MCP
  // unattended proposal ceiling on the MCP route, or by a person. No other
  // autonomy may approve it at creation: refuse it outright if it carries
  // ticket-autonomy, task or plan-approval context, so a future caller cannot
  // add a path that approves it (the lane is refused below as 'mcp_origin').
  if (
    input.source === 'mcp_api'
    && input.toolName === 'run_script'
    && typeof (input.input as { proposalId?: unknown }).proposalId === 'string'
    && (input.autonomy !== undefined || input.task !== undefined || input.planApproval !== undefined)
  ) {
    throw new ActionIntentError(
      'an MCP proposal run cannot carry autonomy, task or plan-approval context',
      'mcp_proposal_autonomy_not_allowed',
    );
  }
  if (AGENT_COORDINATOR_CARRIER_TOOLS.has(input.toolName) && input.coordinatorCarrier !== true) {
    throw new ActionIntentError(
      `"${input.toolName}" is an approval carrier only the Wisp coordinator may raise`,
      'coordinator_carrier_only',
    );
  }
  // Tool catalog W04 (#5219), plan Task A5: flow-origin intents. The same
  // mutual pairing as the agent rule below, in both directions: a flow
  // principal may ONLY write source 'flow', source 'flow' needs a flow
  // principal AND a `flowRun`, and `flowRun` is meaningless anywhere else.
  // The run attribution facts (requested_by_user_id NULL +
  // requesting_flow_run_id, CHECK action_intents_flow_origin_chk) key off it.
  const flowPrincipal = auth.principal.kind === 'flow' ? auth.principal : null;
  if (
    !!flowPrincipal !== (input.source === 'flow')
    || (input.flowRun !== undefined) !== (input.source === 'flow')
    || (flowPrincipal && input.flowRun && flowPrincipal.runId !== input.flowRun.runId)
  ) {
    throw new ActionIntentError(
      flowPrincipal
        ? `A flow principal must create intents with source 'flow' and its own run (got source '${input.source}')`
        : `source 'flow' / flowRun are reserved for the flow principal of that run (got principal '${auth.principal.kind}', source '${input.source}')`,
      'flow_source_mismatch',
    );
  }
  if (input.approverNote !== undefined && !flowPrincipal) {
    throw new ActionIntentError('approverNote is reserved for the flow principal of a run', 'flow_source_mismatch');
  }
  const flowRunInput = flowPrincipal ? input.flowRun! : null;
  // Tool catalog W05 (#5220), Decision 12: built-in flow step names are not
  // registered tools. They are accepted only from a flow principal's own run
  // with the explicit flag, and the flag only with a built-in name.
  const builtinIntent = isFlowBuiltin(input.toolName);
  if (builtinIntent !== (flowRunInput?.builtin === true)) {
    throw new ActionIntentError(
      builtinIntent
        ? `"${input.toolName}" is a flow built-in step; only its flow run may request approval for it`
        : `flowRun.builtin is set but "${input.toolName}" is not a flow built-in step`,
      'builtin_intent_invalid',
    );
  }
  if (builtinIntent && (input.externalTool || input.scope || input.binding || input.task)) {
    throw new ActionIntentError(`"${input.toolName}" is a flow built-in step and takes no binding, scope or task`, 'builtin_intent_invalid');
  }
  const isAgentIntent = auth.principal.kind === 'ai_agent';
  if (isAgentIntent !== (input.source === 'ai_agent')) {
    throw new ActionIntentError(
      isAgentIntent
        ? `AI agent principals must create intents with source 'ai_agent' (got '${input.source}')`
        : `source 'ai_agent' is reserved for ai_agent principals (got principal '${auth.principal.kind}')`,
      'agent_source_mismatch',
    );
  }
  // #5205 W04 (#5209): task context is agent-principal only, for the same
  // reason `scope` is — and more sharply, because it selects the intent's
  // idempotency key material. A human/MCP caller supplying one could mint an
  // intent that a task it does not own is then obliged to reconcile.
  let taskContext: ActionIntentTaskContext | null = null;
  if (input.task !== undefined) {
    // E4 (#6169): a human principal may carry task context ONLY together with
    // a plan approval, whose checks below are strictly stronger than the
    // run-linkage check an agent intent gets (plan D-E4-2).
    if (auth.principal.kind !== 'ai_agent' && !input.planApproval) {
      throw new ActionIntentError(
        `task context is only valid for the ai_agent principal (got principal '${auth.principal.kind}')`,
        'task_context_not_allowed',
      );
    }
    // An explicit key and a task context are mutually exclusive, and this is a
    // REJECTION, not a precedence rule (Codex quorum D1c, adopted). Letting the
    // explicit key win would silently reinstate the two-arbiter hazard C6
    // exists to prevent; letting the task win silently would hide a real caller
    // contract error. `!= null` catches the empty string too.
    if (input.idempotencyKey != null && input.idempotencyKey !== '') {
      throw new ActionIntentError(
        'An explicit idempotencyKey cannot be combined with task context — the task identity IS the key',
        'task_context_not_allowed',
      );
    }
    const parsed = actionIntentTaskContextSchema.safeParse(input.task);
    if (!parsed.success) {
      throw new ActionIntentError(
        `Malformed task context: ${parsed.error.issues.map((i) => i.path.join('.') + ' ' + i.message).join('; ')}`,
        'task_context_invalid',
      );
    }
    taskContext = parsed.data;
  }

  // P2-2 (#4189): an explicit device scope is the SWEEP path's way of minting
  // a device-bound intent from a device-less run. It is agent-principal only —
  // a human/MCP caller's target already comes from the tool arguments the
  // approval card renders, and letting one pin an arbitrary `scope_device_id`
  // would add a second, unaudited target axis to the human approval story.
  if (input.scope && auth.principal.kind !== 'ai_agent') {
    throw new ActionIntentError(
      `scope is only valid for the ai_agent principal (got principal '${auth.principal.kind}')`,
      'scope_not_allowed',
    );
  }
  // `scope_device_id` / `scope_ticket_id` are Postgres `uuid` columns: an
  // uppercase or malformed GUID would raise 22P02 at INSERT (a 500), not a
  // validation error — same reasoning as the `binding` checks further down.
  if (input.scope && 'deviceId' in input.scope && !CANONICAL_UUID_LOWER.test(input.scope.deviceId)) {
    throw new ActionIntentError('scope.deviceId must be a canonical lowercase UUID', 'invalid_scope');
  }
  if (input.scope && 'ticketId' in input.scope && !CANONICAL_UUID_LOWER.test(input.scope.ticketId)) {
    throw new ActionIntentError('scope.ticketId must be a canonical lowercase UUID', 'invalid_scope');
  }
  // Captured here, at the top level, on purpose: TypeScript discards property
  // narrowing inside the transaction closure below, so reading
  // `auth.principal.kind` at the insert site would widen the type back out.
  // A partner service principal (MCP `brz_sp_` key) never creates intents:
  // it has no interactive approval surface, and its key id is not an api_keys
  // row that a released intent could be re-authorized against. Refuse before
  // anything is written rather than record it as an ordinary API key.
  if (auth.principal.kind === 'api_key' && auth.principal.partnerServicePrincipalId) {
    throw new ActionIntentError(
      'Partner service principals cannot create action intents',
      'principal_not_supported',
    );
  }
  const originPrincipalKind: ActionIntentOriginPrincipalKind = auth.principal.kind;
  // B-W04 (#6158): the credential id for an api_key / oauth_grant principal,
  // and whether this is an MCP-origin intent (see isMcpOriginIntent).
  const credentialOriginId: string | null = auth.principal.kind === 'api_key'
    ? auth.principal.apiKeyId ?? null
    : auth.principal.kind === 'oauth_grant'
      ? auth.principal.grantId ?? null
      : null;
  const isMcpOrigin = isMcpOriginIntent({ source: input.source, originPrincipalKind });
  if (input.correlationId !== undefined && isMcpOrigin && !UUID_RE.test(input.correlationId)) {
    throw new ActionIntentError('correlationId must be a UUID', 'invalid_correlation_id');
  }
  // #9758: an MCP-origin OAuth intent must carry the auth_epoch its filing
  // call was admitted at — release compares it to the live row. Without one
  // the intent could never be released, so refuse before anything is written.
  const isMcpOAuthOrigin = isMcpOrigin && originPrincipalKind === 'oauth_grant';
  if (isMcpOAuthOrigin && !Number.isSafeInteger(input.originAuthEpoch)) {
    throw new ActionIntentError(
      'An OAuth-originated MCP intent requires the verified auth epoch',
      'principal_not_supported',
    );
  }
  const originAuthEpoch = isMcpOAuthOrigin ? (input.originAuthEpoch as number) : null;
  const replayIdentity = {
    source: input.source,
    originPrincipalKind,
    originPrincipalId: credentialOriginId,
    requestedByUserId: auth.user.id as string | null,
  };
  // Same reasoning, for the scope union: every later use site (idempotency
  // key, the insert values, the ticket-autonomy evaluation) needs a plain
  // `string | null` it can read without re-narrowing `input.scope`. The two
  // variants are mutually exclusive (`scope_ticket_chk`), so at most one of
  // these is ever non-null.
  const scopeDeviceId = input.scope && 'deviceId' in input.scope ? input.scope.deviceId : null;
  const scopeTicketId = input.scope && 'ticketId' in input.scope ? input.scope.ticketId : null;

  // Tool catalog W01 PR B (#5216): an EXTERNAL tool binding replaces the core
  // classifier with a fixed Tier-3/supervised verdict — see the field's doc
  // on CreateActionIntentInput. Validated BEFORE any DB access, like `scope`.
  const externalTool = input.externalTool ?? null;
  if (externalTool) {
    if (auth.principal.kind === 'ai_agent') {
      throw new ActionIntentError(
        'AI agent principals cannot create intents for external (tool-source) tools',
        'external_tool_not_allowed_for_agent',
      );
    }
    if (!isTenantToolName(input.toolName)) {
      throw new ActionIntentError(
        `externalTool binding requires a qualified <slug>__<name> tool name (got '${input.toolName}')`,
        'invalid_external_tool',
      );
    }
    // `tool_source_tool_id` is a Postgres uuid column — same 22P02-at-INSERT
    // reasoning as the `binding` checks below. An empty revision would make
    // the pairing CHECK pass while pinning nothing; refuse it.
    if (!CANONICAL_UUID_LOWER.test(externalTool.toolSourceToolId)) {
      throw new ActionIntentError('externalTool.toolSourceToolId must be a canonical lowercase UUID', 'invalid_external_tool');
    }
    if (typeof externalTool.revision !== 'string' || externalTool.revision.length === 0) {
      throw new ActionIntentError('externalTool.revision must be a non-empty string', 'invalid_external_tool');
    }
  }

  // W5 PR C (#5220): the invoked-flow binding — see the field's doc. Checked
  // BEFORE any DB access and before the classifier, so a flow tool name never
  // reaches `checkGuardrails` (it would answer tier 4 "unknown tool").
  const invokedFlow = input.invokedFlow ?? null;
  if (invokedFlow || isFlowToolName(input.toolName)) {
    if (!invokedFlow || !isFlowToolName(input.toolName) || externalTool) {
      throw new ActionIntentError(
        'A flow tool intent needs a flow__<slug> tool name and an invokedFlow binding, and no external tool binding',
        'invalid_invoked_flow',
      );
    }
    if (input.source !== 'chat' || auth.principal?.kind !== 'user_session') {
      throw new ActionIntentError(
        'Flow tool intents are created only from an interactive chat session',
        'invoked_flow_not_allowed',
      );
    }
    if (
      !CANONICAL_UUID_LOWER.test(invokedFlow.flowId)
      || !CANONICAL_UUID_LOWER.test(invokedFlow.publicationId)
      || !Number.isInteger(invokedFlow.publicationSeq) || invokedFlow.publicationSeq < 1
      || typeof invokedFlow.flowName !== 'string' || invokedFlow.flowName.length === 0
    ) {
      throw new ActionIntentError('invokedFlow ids must be canonical lowercase UUIDs and the seq a positive integer', 'invalid_invoked_flow');
    }
  }

  // -------------------------------------------------------------------------
  // Site / exact-device ceiling on ORG-WIDE GOVERNANCE intents.
  //
  // THE choke point for the raise: every path that mints an intent — the chat
  // preToolUse callback (services/aiAgentSdk.ts), the HTTP promote route
  // (routes/aiAgents.ts) and every agent lane (runLoop, sweepFindings,
  // patchPlan, alertVerdicts, ticketTriageFindings, aiTimeEntryProposal) —
  // funnels through this function, so gating here covers all of them at once
  // rather than being re-remembered per caller. (MCP never mints one at all:
  // routes/mcpServer.ts fails every Tier-3 `tools/call` closed with
  // MCP_APPROVAL_REQUIRED before it can reach an intent.)
  //
  // It must be the RAISE that is refused, not just the tool handler, because
  // a Tier-3 intent outlives the handler: the row is minted BEFORE the
  // handler runs, and after approval the release worker dispatches through
  // the HEADLESS `*Action` functions (services/m365ToolsHeadless.ts,
  // services/googleToolsHeadless.ts), which take no AuthContext and so never
  // reach `canMutateOrgWideGovernance` at all. Without this, a site-restricted
  // technician could mint an org-wide identity-tenant mutation and have
  // someone else's approval execute it.
  //
  // Placed ahead of `resolveGuardrailForIntent` deliberately: the refusal
  // precedes every DB read and write, so a refused raise leaves no row, no
  // approval request and no proposal consumption behind.
  //
  // HUMAN lane only. An `ai_agent` principal is governed by
  // `checkAgentGuardrails` (resolved just below), which already denies these
  // tools categorically (`agent_policy_denied`: session-only / secret-bearing /
  // human-only). A device-bound run carries `allowedSiteIds`, so letting this
  // gate run first would mask that denial with the wrong lane's error code.
  if (
    auth.principal?.kind !== 'ai_agent'
    && isOrgWideGovernanceIntent(input.toolName, input.input)
    && !canMutateOrgWideGovernance(auth)
  ) {
    throw new ActionIntentError(SITE_CEILING_WRITE_DENIED_MESSAGE, 'site_ceiling');
  }

  // Topology M4 Task 4 (#6000), amendments M4-D1/M4-D3: a diagnose_connectivity
  // proposal is admitted only from a human's site-pinned topology session, and
  // is MATERIALIZED here — the origin the planner would use (auto-selected or
  // confirmed), its context/family and an immutable proposal expiry become the
  // intent's (immutable) arguments, and the origin is written into the approval
  // text — so what the approver reads is exactly what the effect digest below
  // pins. Every intent path funnels through this function, so agent runs, API
  // keys and scripts are refused here too. Refusals leave no row behind.
  if (input.toolName === DIAGNOSE_CONNECTIVITY_TOOL_NAME && !externalTool) {
    // Loaded on demand: the topology graph is irrelevant to every other intent.
    const { prepareTopologyDiagnosticProposal, TopologyDiagnosticProposalError } = await import('../topology/aiDiagnosticApproval');
    let prepared: Awaited<ReturnType<typeof prepareTopologyDiagnosticProposal>>;
    try {
      prepared = await prepareTopologyDiagnosticProposal(auth, input.input);
    } catch (err) {
      if (err instanceof TopologyDiagnosticProposalError) throw new ActionIntentError(err.message, err.code);
      throw err;
    }
    if (input.orgId && input.orgId !== prepared.orgId) {
      throw new ActionIntentError('The proposal belongs to a different organization', 'topology_site_mismatch');
    }
    input = {
      ...input,
      input: prepared.arguments as unknown as Record<string, unknown>,
      orgId: prepared.orgId,
      reason: prepared.label,
      actionLabel: prepared.label,
    };
  }

  // #8600 (device-group targets W03): `run_script { groupId }` is resolved
  // to concrete device ids HERE, so the approved set is the executed set. It
  // must run before everything below that reads `input.input`: the guardrail
  // check, the agent-policy re-check and scope assertion, the argument digest
  // and idempotency key, the effect digest and the approver resolution. The
  // stored arguments hold `deviceIds` only. The group id, count and a short
  // hash of the ids are display material for the approver (reason, label and
  // target summary), never arguments. Every intent path funnels through this
  // function, so chat, the agent run loop and the promote route all get it.
  // Loaded on demand (like the topology block above): the resolver's schema
  // imports are irrelevant to every other intent.
  let runScriptGroupNote: string | null = null;
  if (!externalTool && input.toolName === 'run_script' && input.input.groupId !== undefined && input.input.groupId !== null) {
    const { normalizeRunScriptGroupTarget, RunScriptGroupTargetError } = await import('./runScriptGroupTarget');
    const groupOrg = resolveWritableToolOrgId(auth, input.orgId);
    if (!groupOrg.orgId) {
      throw new ActionIntentError(groupOrg.error ?? 'Organization context required', 'org_resolution_failed');
    }
    let normalized: Awaited<ReturnType<typeof normalizeRunScriptGroupTarget>>;
    try {
      normalized = await normalizeRunScriptGroupTarget(auth, input.input, groupOrg.orgId);
    } catch (err) {
      if (err instanceof RunScriptGroupTargetError) throw new ActionIntentError(err.message, err.code);
      throw err;
    }
    runScriptGroupNote = `group ${normalized.group.groupId} -> ${normalized.group.count} device(s), ids sha256 ${normalized.group.idsHash}`;
    input = {
      ...input,
      input: normalized.args,
      reason: input.reason ? `${input.reason}. ${normalized.note}` : normalized.note,
      ...(input.actionLabel ? { actionLabel: `${input.actionLabel}. ${normalized.note}` } : {}),
    };
  }

  const { check: classified, context: guardrailContext } = externalTool
    ? {
        check: {
          tier: 3,
          allowed: true,
          requiresApproval: true,
          readOnly: false,
          approvalScope: 'supervised',
          description: `${input.toolName} — external tool from ${externalTool.sourceName}`,
        } satisfies GuardrailCheck,
        context: undefined,
      }
    : invokedFlow
    ? {
        check: {
          tier: 3,
          allowed: true,
          requiresApproval: true,
          readOnly: false,
          approvalScope: 'supervised',
          description: `Run flow "${invokedFlow.flowName}"`,
        } satisfies GuardrailCheck,
        context: undefined,
      }
    : builtinIntent
    // Tool catalog W05 (#5220), Decision 12: a built-in has no core
    // classification. Its tier is its own `tierFor` on the immutable input
    // (Tier 3 only reaches here — the gate below refuses lower), one
    // supervised approver, and it is cross-checked against the step row's
    // pinned tier once the run facts load.
    ? { check: builtinGuardrailCheck(input.toolName, input.input), context: undefined }
    : await resolveGuardrailForIntent(
        input.toolName,
        input.input,
        // `input.orgId` is the caller-supplied address; the authoritative
        // `resolvedOrg` is computed a few lines below, and the guardrail only needs
        // the org to scope a READ that is re-validated by assertProposalRunnable
        // and by consumeProposalForIntent inside the transaction.
        input.orgId ?? auth.orgId ?? null,
        input.guardrailContext,
      );
  // #10027: an MCP filing of a NON-read action that a per-action table rates
  // below Tier 3 on a registry-Tier-3 tool (edr_endpoint_action scan). The MCP
  // gate runs only read-only below-Tier-3 actions directly and files every
  // other one, so this is approved at the tool's registry Tier 3, the tier
  // release revalidation compares against (`getToolTier > riskTier` fails it
  // as tier_escalated). One supervised approver, like P2-1's agent Tier-2
  // lane: the action's own classification is below Tier 3, and four_eyes
  // would make a scan harder to approve than an isolate. A read-only call, a
  // registry tier below 3, or any other source keeps the tier gate below.
  const guardrail: GuardrailCheck = input.mcpRegistryTierApproval === true
    && input.source === 'mcp_api'
    && !externalTool && !invokedFlow && !builtinIntent
    && classified.allowed
    && needsRegistryTier3Approval(input.toolName, classified)
    ? { ...classified, tier: 3, requiresApproval: true, readOnly: false, approvalScope: 'supervised' }
    : classified;
  if (!guardrail.allowed || guardrail.tier >= 4) {
    throw new ActionIntentTierError(
      `Tool "${input.toolName}" is not permitted on the action-intent path: ${guardrail.reason ?? 'blocked'}`,
      'tool_blocked',
      guardrail.tier,
    );
  }
  // Phase 2 P2-1: the ai_agent principal may file Tier-2 intents. They are
  // always `supervised` (one human approver from agentEligibleApprovers —
  // the requester-less branch at the fan-out below), never four_eyes, and
  // never policy-decidable (resolvePolicyDecisionState returns
  // human_required for tier < 3). Chat/MCP principals keep the Tier-3-only
  // contract: their Tier-2 calls auto-execute in-session and never need an
  // approval object.
  const agentTier2 = auth.principal.kind === 'ai_agent' && guardrail.tier === 2;
  if (guardrail.tier <= 2 && !agentTier2) {
    throw new ActionIntentTierError(
      `Tool "${input.toolName}" is tier ${guardrail.tier}; action intents are for Tier-3 approval-required tools only`,
      'tool_not_tier3',
      guardrail.tier,
    );
  }

  const resolvedOrg = resolveWritableToolOrgId(auth, input.orgId);
  if (!resolvedOrg.orgId) {
    throw new ActionIntentError(resolvedOrg.error ?? 'Organization context required', 'org_resolution_failed');
  }
  const orgId = resolvedOrg.orgId;

  // Tool catalog W04 (#5219): load the run, its pinned publication's
  // delegator and the step row from the SERVER, and refuse anything that does
  // not line up — the run must be this principal's, in this org, still
  // running, with the named step row in flight. The caller's delegator /
  // triggerer must agree with the server (a disagreement is a runner bug, and
  // the four-eyes exclusions must never rest on caller input).
  let flowRunFacts: (FlowIntentRunFacts & { step: NonNullable<FlowIntentRunFacts['step']> }) | null = null;
  if (flowPrincipal && flowRunInput) {
    const facts = await loadFlowIntentRun(flowRunInput.runId, flowRunInput.stepRowId);
    if (
      !facts
      || facts.orgId !== orgId
      || facts.flowId !== flowPrincipal.flowId
      || facts.status !== 'running'
      || !facts.step
      || facts.step.id !== flowRunInput.stepRowId
      || facts.step.stepId !== flowRunInput.stepId
      || facts.step.status !== 'running'
      || (facts.delegatorUserId ?? null) !== (flowRunInput.delegatorUserId ?? null)
      || (facts.triggeredByUserId ?? null) !== (flowRunInput.triggeredByUserId ?? null)
      // W05 (#5220): a built-in intent is for exactly this step row's built-in at its pinned tier.
      || (builtinIntent && (
        facts.step.tool !== input.toolName || facts.step.toolSource !== 'builtin' || facts.step.tier !== guardrail.tier
      ))
      // #10288: likewise an external intent is for exactly this step row's
      // tool-source tool, pinned Tier 3 (the binding's fixed verdict).
      || (externalTool && (
        facts.step.tool !== input.toolName || facts.step.toolSource !== 'tenant' || facts.step.tier !== 3
      ))
    ) {
      throw new ActionIntentError(
        'Flow run is missing, belongs to another flow or org, is not running, or does not match the step being parked',
        'flow_run_invalid',
      );
    }
    flowRunFacts = { ...facts, step: facts.step };
  }

  // P2-5 (#4192): `manage_ai_agents.orgId` is an ADDRESS, not a target
  // selector. It exists only so the effect-digest resolver — which receives
  // `(args, database)` and recomputes under a system context with no ambient
  // org — can name the org whose supervised-key list is being pinned
  // (services/actionIntents/effectDigest.ts). Rejected HERE rather than in
  // the promote route because BOTH creation paths funnel through this
  // function: the route and the chat/MCP `tool()` declaration. The executor
  // re-asserts the same equality against this row's own immutable `org_id`
  // before it writes, so neither check is load-bearing alone.
  if (input.toolName === ORG_PINNED_ARG_TOOL && input.input.orgId !== orgId) {
    throw new ActionIntentError(
      `"${ORG_PINNED_ARG_TOOL}" must name the organization the request is authorized for`,
      'org_argument_mismatch',
    );
  }
  const requesterId = auth.user.id;
  // Tier-3 supervised/four_eyes classification (Task 1's checkGuardrails).
  // Pre-existing tools that haven't been classified yet (approvalScope
  // absent) fall back to four_eyes — the stricter, pre-split behavior — never
  // the weaker supervised path. Mirrors the column's own DEFAULT 'four_eyes'
  // (migration 2026-08-14-intent-approval-scope-and-deadlines.sql).
  const approvalScope: ActionIntentApprovalScope = agentTier2 ? 'supervised' : (guardrail.approvalScope ?? 'four_eyes');

  if (input.binding) {
    // Both columns are Postgres `uuid`. An uppercase or malformed GUID would
    // raise 22P02 at INSERT, surfacing as a 500 rather than a validation
    // error, so reject it here.
    if (!CANONICAL_UUID_LOWER.test(input.binding.connectionId)) {
      throw new ActionIntentError('binding.connectionId must be a canonical lowercase UUID', 'invalid_binding');
    }
    if (!CANONICAL_UUID_LOWER.test(input.binding.tenantId)) {
      throw new ActionIntentError('binding.tenantId must be a canonical lowercase UUID', 'invalid_binding');
    }
  }

  // -------------------------------------------------------------------------
  // Agent-originated intents (wave 3b): load + verify the run, then re-verify
  // the guardrail verdict INSIDE the service. The caller's claimed verdict is
  // never trusted (spec §5.3) — a compromised or buggy runner must not be able
  // to smuggle a proposal past the run's own policy snapshot.
  // -------------------------------------------------------------------------
  let agentRun: AgentRunRef = null;
  let agentRow: { id: string; name: string } | null = null;
  // Task 5 (#3827): the run's own policy-snapshot mode, captured alongside
  // `effective` below — resolvePolicyDecisionState's creation-time act-mode
  // gate reads this, never a fresh live-policy lookup (that re-check is
  // policyDecide.ts's job, at attempt time). Stays undefined for every
  // human-originated intent (agentRun stays null, which already forces
  // human_required on its own).
  let agentRunMode: string | undefined;
  // W04 (#5612): the run's immutable start-of-run policy snapshot, handed to
  // the script lane's agent-authority gate (invariant 13).
  let agentRunPolicySnapshot: AiAgentPolicySnapshot | null = null;
  // The run's actual admission-time mode, handed to the
  // script lane's agent-authority gate alongside the snapshot above — see
  // its use in scriptReviewerAutonomy.ts's `checkAgentAuthority`.
  let agentRunModeAtStart: string | null = null;
  // #5106: the scoped device's human-readable name, threaded through to
  // buildActionLabel below so the approval headline reads "on <hostname>"
  // instead of the raw "on device <id>..." stub. Stays null for every
  // non-agent (or unscoped) intent — the scopedDevice read only happens in
  // the ai_agent branch below.
  let scopedDeviceHostname: string | null = null;
  if (auth.principal.kind === 'ai_agent') {
    const principal = auth.principal;
    // scopeDeviceId/scopeTicketId are the top-level consts above — captured
    // there (not re-declared here) so the system read below can close over
    // them via the same variables the later insert/idempotency-key sites use.
    // runOutsideDbContext is load-bearing: a bare system wrapper inside an
    // ambient request context is a passthrough (db/index.ts ~440) and the
    // run/agent/device reads below must not silently run under whatever org
    // context the caller happens to hold.
    const loaded = await runOutsideDbContext(() =>
      withSystemDbAccessContext(async () => {
        const [run] = await db
          .select({
            id: aiAgentRuns.id,
            agentId: aiAgentRuns.agentId,
            orgId: aiAgentRuns.orgId,
            deviceId: aiAgentRuns.deviceId,
            policySnapshot: aiAgentRuns.policySnapshot,
            taskId: aiAgentRuns.taskId,
            taskStepKey: aiAgentRuns.taskStepKey,
            // The run's actual admission-time mode, as
            // forced by runService.ts's ticket/anomaly downgrade — distinct
            // from policySnapshot.effective.mode, which stores the resolved
            // policy's mode regardless of that downgrade. The decidability
            // gate below must key on this, not on the snapshot's mode.
            modeAtStart: aiAgentRuns.modeAtStart,
            // #12956 W01: a Wisp proposal must come from a granted assessment run.
            profile: aiAgentRuns.profile,
            grantId: aiAgentRuns.grantId,
          })
          .from(aiAgentRuns)
          .where(eq(aiAgentRuns.id, principal.runId))
          .limit(1);
        if (!run || run.agentId !== principal.agentId || run.orgId !== orgId) return null;
        const [agent] = await db
          .select({ id: aiAgents.id, name: aiAgents.name })
          .from(aiAgents)
          .where(eq(aiAgents.id, run.agentId))
          .limit(1);
        if (!agent) return null;
        let deviceSiteId: string | null = null;
        if (run.deviceId) {
          const [device] = await db
            .select({ siteId: devices.siteId })
            .from(devices)
            .where(eq(devices.id, run.deviceId))
            .limit(1);
          deviceSiteId = device?.siteId ?? null;
        }
        // P2-2: the explicitly scoped device, loaded under the SAME system
        // read as the run/agent above. `orgId` is projected so the caller can
        // pin it to the intent's org — a scoped device from another tenant
        // must be indistinguishable from a nonexistent one (same rule
        // resolveIntentTargetScope applies to device args).
        let scopedDevice: {
          id: string;
          orgId: string;
          siteId: string | null;
          hostname: string | null;
          displayName: string | null;
        } | null = null;
        if (scopeDeviceId) {
          const [device] = await db
            .select({
              id: devices.id,
              orgId: devices.orgId,
              siteId: devices.siteId,
              hostname: devices.hostname,
              displayName: devices.displayName
            })
            .from(devices)
            .where(eq(devices.id, scopeDeviceId))
            .limit(1);
          scopedDevice = device ?? null;
        }
        // P2-4 (#4191): the explicitly scoped ticket, loaded under the SAME
        // system read — mirrors the device projection above. `orgId` lets
        // the caller pin it to the intent's org, same rule as the device
        // case (a cross-tenant ticket id is indistinguishable from a
        // nonexistent one).
        let scopedTicket: { id: string; orgId: string } | null = null;
        if (scopeTicketId) {
          const [ticket] = await db
            .select({ id: tickets.id, orgId: tickets.orgId })
            .from(tickets)
            .where(eq(tickets.id, scopeTicketId))
            .limit(1);
          scopedTicket = ticket ?? null;
        }
        return { run, agent, deviceSiteId, scopedDevice, scopedTicket };
      }),
    );
    if (!loaded) {
      throw new ActionIntentError(
        'AI agent run is missing, belongs to another agent, or targets another org',
        'agent_run_invalid',
      );
    }
    // #12956 W01 (wave map C4): only a run with profile 'assessment' and a
    // grant may stamp trigger_kind 'wisp_assessment'. Checked against the
    // SERVER row, before any other run-derived check. An assessment run is
    // device-less: the finalizer leaves a proposal with no resolved device
    // unscoped and relies on the guardrails refusing a mutating call with no
    // device, which a device-bound run would bypass.
    if (wispAssessment && (loaded.run.profile !== 'assessment' || !loaded.run.grantId || loaded.run.deviceId)) {
      throw new ActionIntentError(
        'wispAssessment is only valid for a device-less assessment run under a grant',
        'wisp_input_invalid',
      );
    }
    agentRun = loaded.run;
    agentRow = loaded.agent;
    agentRunPolicySnapshot = loaded.run.policySnapshot ?? null;
    agentRunModeAtStart = loaded.run.modeAtStart ?? null;

    // #5205 W04 (#5209), Codex quorum D1b (adopted): the caller ASSERTING a
    // task id proves nothing. `ai_agent_runs.task_id` / `task_step_key` are
    // written by task admission (W03 schema, W06 writer) and are the only
    // trusted evidence that this run is a legitimate participant in that task.
    // Without this check, any agent run in the org could propose an operation
    // against any task and — via the same-task relaxation below — attach to an
    // intent minted under a different run's policy snapshot.
    if (taskContext) {
      if (agentRun.taskId !== taskContext.taskId || agentRun.taskStepKey !== taskContext.taskStepKey) {
        throw new ActionIntentError(
          'Task context does not match the calling run\'s own task linkage',
          'task_context_invalid',
        );
      }
    }
    scopedDeviceHostname = loaded.scopedDevice
      ? (loaded.scopedDevice.displayName ?? loaded.scopedDevice.hostname)
      : null;

    // P2-2 (#4189): an explicit scope must name a device that EXISTS in this
    // intent's org. A missing device and a cross-tenant one hit the same
    // error on purpose — otherwise this is a device-UUID existence oracle for
    // whatever runner produced the id.
    if (scopeDeviceId && (!loaded.scopedDevice || loaded.scopedDevice.orgId !== orgId)) {
      throw new ActionIntentError(
        'scoped device is missing or belongs to another org',
        'scope_device_invalid',
      );
    }
    // P2-4 (#4191): the ticket mirror of the device check above.
    if (scopeTicketId && (!loaded.scopedTicket || loaded.scopedTicket.orgId !== orgId)) {
      throw new ActionIntentError(
        'scoped ticket is missing or belongs to another org',
        'scope_ticket_invalid',
      );
    }
    // ...and the proposed arguments must not reach past that device. Without
    // this a sweep runner could scope an intent to device A (narrowing every
    // release-time guardrail re-run to A's site) while the arguments actually
    // act on device B.
    if (scopeDeviceId) {
      try {
        assertArgsMatchScope(input.toolName, input.input, scopeDeviceId);
      } catch (err) {
        if (err instanceof IntentScopeArgumentMismatchError) {
          throw new ActionIntentError(err.message, 'scope_argument_mismatch');
        }
        throw err;
      }
    }
    // I2 (final review #4191): the ticket mirror of the device args check
    // above — a ticket-scoped intent's arguments must not name a DIFFERENT
    // ticket than the scope. See `assertArgsMatchTicketScope`'s doc comment.
    if (scopeTicketId) {
      try {
        assertArgsMatchTicketScope(input.toolName, input.input, scopeTicketId);
      } catch (err) {
        if (err instanceof IntentScopeArgumentMismatchError) {
          throw new ActionIntentError(err.message, 'scope_argument_mismatch');
        }
        throw err;
      }
    }

    // Re-verify the verdict from the run's own policy snapshot. deviceId and
    // deviceSiteId come from the intent's TARGET — the explicit scope when
    // there is one, otherwise the RUN row — never from tool input (Task 3:
    // isAgentGuardrailPolicy rejects an absent deviceId, so it must be
    // populated explicitly — a malformed snapshot fails validation inside
    // checkAgentGuardrails and denies, which is the fail-closed shape we
    // want, hence the cast instead of a hand-rolled validator here). Feeding
    // the SCOPE here is what lets a device-less sweep run propose a mutation
    // at all: checkAgentGuardrails denies every mutating call whose
    // policy.deviceId is null ("the run is not device-bound").
    const effective = loaded.run.policySnapshot?.effective;
    // The decidability gate must key on the run's actual
    // admission-time mode (`modeAtStart`), not on `effective.mode`. An
    // anomaly- or ticket-triggered run is admitted with `modeAtStart:
    // 'shadow'` even when the resolved policy's own mode is 'act'
    // (runService.ts's forced-shadow downgrade) — `policySnapshot.effective`
    // still records that resolved 'act' mode unchanged, so reading it here
    // silently un-does the downgrade for the policy-decide gate.
    agentRunMode = loaded.run.modeAtStart;
    // Through the SAME resolver every release/decide-time reader uses, rather
    // than an inline `scope ?? run` — creation and release must not be able to
    // drift on what "the intent's target device" means. A freshly-minted
    // intent can never be a tombstone (the scoped device was just verified
    // above), so this collapses to the scope device or the run's.
    const creationTarget = resolveIntentTargetDevice(
      {
        scopeKind: scopeDeviceId ? 'device' : scopeTicketId ? 'ticket' : null,
        scopeDeviceId,
        scopeTicketId,
      },
      loaded.run,
    );
    const verdict = checkAgentGuardrails(input.toolName, input.input, {
      enabled: effective?.enabled,
      mode: effective?.mode,
      toolAllowlist: effective?.toolAllowlist,
      protectedResources: effective?.protectedResources,
      deviceId: effectiveTargetDeviceId(creationTarget),
      // Review fix (round 1): branch on WHICH device is the target, never
      // `scopedDevice?.siteId ?? deviceSiteId`. `devices.site_id` is nullable,
      // so a scoped device with no site would fall through `??` to the RUN
      // device's site — pairing `deviceId = <scope device>` with
      // `deviceSiteId = <a different device's site>`, which is exactly the
      // input `siteScopeDenial` evaluates. All three release-time readers use
      // `device.siteId ?? null` with NO run fallback, so the `??` form made
      // creation and release disagree for a site-less scoped device.
      deviceSiteId: loaded.scopedDevice ? (loaded.scopedDevice.siteId ?? null) : loaded.deviceSiteId,
      // P2-4 (#4191) forward-compat: `AgentGuardrailPolicy` does not declare
      // a `scope` field yet — Task A4 adds it, threading it through the
      // device-less-mutation deny so a ticket-scoped `manage_tickets` call
      // satisfies the target-binding requirement without a device. Carried
      // here (via the existing `as AgentGuardrailPolicy` cast, so it compiles
      // as an inert extra key today) so creation and release agree on what
      // populates it the moment Task A4 lands, rather than needing a second
      // follow-up PR to wire the creation call site too.
      ...(scopeTicketId ? { scope: { ticketId: scopeTicketId } } : {}),
    } as AgentGuardrailPolicy, guardrailContext);
    if (verdict.disposition === 'deny') {
      throw new ActionIntentError(
        `Agent policy denies "${input.toolName}": ${verdict.reason ?? 'denied'}`,
        'agent_policy_denied',
      );
    }
  }

  const canonical = canonicalizeArguments(input.input);
  const argumentDigest = computeArgumentDigest(canonical);

  // -------------------------------------------------------------------------
  // Recipe Library E4 (#6169) — PLAN APPROVAL and the AGENT TOOL-ALLOWLIST
  // CEILING (spec §6.4; risk §11 "Plan approval becomes a four-eyes
  // bypass"). Fail-fast at mint, before anything is written; the release path
  // (revalidateRelease.ts) re-runs the same predicate and ceiling, because a
  // gate checked in one place cannot revoke.
  // -------------------------------------------------------------------------
  let planApprovalDecision: Extract<PlanMembershipResult, { ok: true }> | null = null;
  if (input.planApproval !== undefined) {
    if (!taskContext || isAutomationPrincipal(auth)) {
      throw new ActionIntentError(
        'planApproval requires task context and a human principal (the plan\'s approver)',
        'plan_approval_invalid',
      );
    }
    const membership = await checkPlanEffectMembershipSystem({
      orgId,
      taskId: taskContext.taskId,
      ordinal: input.planApproval.ordinal,
      toolName: input.toolName,
      argumentDigest,
      taskStepKey: taskContext.taskStepKey,
      operationKey: taskContext.operationKey,
      approvalId: input.planApproval.approvalId,
    });
    if (!membership.ok) {
      throw new ActionIntentError(
        `plan approval does not authorize this effect: ${membership.refusal} (${membership.detail})`,
        'plan_approval_invalid',
      );
    }
    // Spec §6.4 / R2 (D-R2-2): the effect's kind must MATCH its approved set's
    // kind, both ways. A credential-minting effect is dispatched only under a
    // set whose every member mints one (the card was about account creation
    // and nothing else, and each effect keeps its own result to seal into); an
    // ordinary effect never rides a credential-only set. `setSecrecy` is read
    // from the approved ROWS by membership, which also refuses a mixed set at
    // mint and at release.
    const wantsSecret = isSecretBearingTool(input.toolName);
    if (wantsSecret !== (membership.setSecrecy === 'all_secret_bearing')) {
      throw new ActionIntentError(
        wantsSecret
          ? `${input.toolName} mints a credential and may only be dispatched under an approval whose every effect does`
          : `${input.toolName} does not mint a credential and may not be dispatched under a credential-only approval`,
        'plan_approval_invalid',
      );
    }
    // The child executes under the APPROVER's live authority (D-E4-2); it may
    // only be minted AS them, so the release-time actor rebuild, RBAC re-check
    // and site ceiling land on the person who signed the plan.
    if (membership.approverUserId !== requesterId) {
      throw new ActionIntentError(
        'a plan-approved effect must be minted as the plan\'s approver',
        'plan_approval_invalid',
      );
    }
    const ceiling = checkToolCeiling(
      await loadTaskAgentToolAllowlists(orgId, taskContext.taskId),
      input.toolName,
      input.input,
    );
    if (!ceiling.ok) {
      throw new ActionIntentError(
        `${input.toolName} is outside the admitting agent's tool allowlist for this task: ${ceiling.detail}`,
        'tool_not_in_agent_allowlist',
      );
    }
    planApprovalDecision = membership;
  }
  const planGranted = planApprovalDecision !== null;
  // Agent default key is RUN-scoped (run id, not the synthetic agent user
  // id): two runs of the same agent proposing identical arguments must
  // yield DISTINCT intents — an intent is immutably attributed to one run,
  // whose policy snapshot the release path evaluates (review major 4).
  // #5205 W04 (#5209), baseline C6/H1: a task-linked intent derives its key
  // from TASK identity, so `action_intents_org_idem_uniq` remains the SINGLE
  // ON CONFLICT arbiter. Adding a second partial unique on
  // (org_id, task_id, operation_key) would raise a bare 23505 that the
  // onConflictDoNothing below cannot absorb — Postgres suppresses conflicts on
  // the NAMED inference target only. The `task:` prefix cannot collide with the
  // legacy keyspace: legacy actor ids are UUIDs (a run id or a user id) and a
  // UUID cannot contain a colon, so no legacy caller can produce this material.
  // An explicit key alongside a task is rejected outright above, which is what
  // closes the remaining forge path.
  // #12956 W01 (wave map C1): a Wisp proposal is keyed by its identity, (run,
  // ordinal), never by its content: every outcome of one proposal (card,
  // Record only, refused) shares this key, and `action_intents_wisp_proposal_uq`
  // is its arbiter below. `agentRun` is always set here (ai_agent principal).
  const idempotencyKey = wispAssessment
    ? wispProposalIdempotencyKey(agentRun?.id ?? wispAssessment.runId, wispAssessment.ordinal)
    : deriveIntentIdempotencyKey({
      taskContext,
      explicitKey: input.idempotencyKey,
      toolName: input.toolName,
      argumentDigest,
      // Agent default key is RUN-scoped (run id, not the synthetic agent user
      // id): two runs of the same agent proposing identical arguments must
      // yield DISTINCT intents — an intent is immutably attributed to one run,
      // whose policy snapshot the release path evaluates (review major 4).
      // Tool catalog W04 (#5219): a flow intent is keyed on its RUN and the
      // step-attempt row (scopeId below), so a retried attempt never converges
      // on the previous attempt's intent and a redelivered park does.
      actorId: agentRun ? agentRun.id : flowRunFacts ? flowRunFacts.runId : requesterId,
      // The two scope variants are mutually exclusive; either one (or neither)
      // folds into the SAME hashed-material parameter that has always carried
      // the device scope — a ticket-scoped fan-out (multiple ticket-triage
      // proposals for the same tool+args, one per ticket) must land on distinct
      // keys for exactly the same reason a device sweep fan-out does.
      scopeId: scopeDeviceId ?? scopeTicketId ?? flowRunFacts?.step.id ?? null,
    });
  // External tools have no IMPACT_SUMMARY_BUILDERS entry and no aiTools
  // definition: the approver reads which source the call goes to and which
  // argument keys it carries (values are on the card's argument JSON).
  const flowInputKeys = (): string => {
    const inputs = input.input.inputs;
    const keys = inputs && typeof inputs === 'object' && !Array.isArray(inputs) ? Object.keys(inputs).sort() : [];
    return keys.length > 0 ? keys.join(', ') : '(none)';
  };
  const targetSummary = externalTool
    ? `${input.toolName} (external tool from ${externalTool.sourceName})`
    : invokedFlow
    ? `Run flow "${invokedFlow.flowName}" (${input.toolName})`
    : runScriptGroupNote
      ? `${buildTargetSummary(input.toolName, input.input)} [${runScriptGroupNote}]`
      : buildTargetSummary(input.toolName, input.input);
  const baseImpactSummary = externalTool
    ? `Calls ${input.toolName} on ${externalTool.sourceName} with arguments: ${
        Object.keys(input.input).length > 0 ? Object.keys(input.input).sort().join(', ') : '(none)'
      }`
    : invokedFlow
    ? `Starts flow "${invokedFlow.flowName}" with inputs: ${flowInputKeys()}. Its own sensitive steps still wait for approval.`
    : buildImpactSummary(input.toolName, input.input, guardrail, {
        agentRun: agentRun !== null,
        orgName: await resolveInventoryActionOrgName(input.toolName, input.input, orgId, auth),
        remediation: await resolveRemediationPreview(input.toolName, input.input, auth),
        denial: await resolveInventoryDenialFacts(input.toolName, input.input, orgId, auth),
      });
  // Who the second person must be. The summary is the risk line on every
  // approval surface, so it says who can approve whichever path filed this.
  let approverAudience: ApproverAudience | null = null;
  if (mayHavePartnerWideEffect(input.toolName, input.input) || isPartnerSideAction(input.toolName, input.input)) {
    const { resolveApproverAudience } = await import('./partnerAxisApprover');
    approverAudience = await resolveApproverAudience({ actionName: input.toolName, arguments: input.input, orgId, approvalScope });
  }
  const impactSummary = [
    baseImpactSummary,
    ...(approverAudience === 'full_partner' ? [PARTNER_LEVEL_APPROVER_NOTE] : []),
    ...(approverAudience === 'partner_staff' ? [PARTNER_STAFF_APPROVER_NOTE] : []),
    ...(input.approverNote ? [input.approverNote] : []),
  ].join(' ');
  // What the approver READS. `targetSummary` stays the audit signature.
  const labelReason = input.actionLabel ?? guardrail.description ?? null;
  // #5106 turned "on device 6eae0f70..." into "on <name>" using the SCOPED
  // agent device — the one device row this function already loads. #5363:
  // every other path (chat, mcp_api, an agent intent with no explicit scope)
  // left the raw stub as the mobile takeover's headline, so resolve the
  // device THESE arguments name. One indexed, org-pinned read, and only when
  // the label really carries this call's stub — no read at all for the many
  // tools whose description never mentions a device. #11674: the name follows
  // the FILING principal's site scope (`auth`: org condition, site allowlist,
  // exact-device ceiling); a device outside it keeps the stub.
  let labelDeviceName = scopedDeviceHostname;
  if (!labelDeviceName && labelReason) {
    const argDeviceId = argumentDeviceId(input.input);
    if (argDeviceId && hasDeviceIdStub(labelReason, argDeviceId)) {
      labelDeviceName = await resolveApprovalDeviceName(argDeviceId, orgId, auth);
    }
  }
  // #11674: the same for a ticket. "ticket #2aad0601..." becomes
  // "ticket T-2026-0001" in the label the /approvals queue and the push show.
  // The number only (never subject, requester or text), pinned to the intent's
  // org and cut to the FILING principal's reach (`auth`: org condition, and
  // site/device scope for a device-bound ticket), because that principal can
  // read this label back from its own approval row. A ticket outside that
  // reach, or a principal with no org condition, keeps the stub. Read only
  // when the label carries the stub of the ticket THIS call acts on
  // (`expectedTicketId` for a comment edit or delete). A flow step's label
  // names no ticket, so it costs no read.
  const labelTicketId = flowRunFacts ? null : argumentTicketId(input.toolName, input.input);
  const labelTicketNumber = labelTicketId && labelReason && hasTicketIdStub(labelReason, labelTicketId)
    ? await resolveApprovalTicketNumber(labelTicketId, orgId, auth)
    : null;
  // A patch install's headline counts its patches ("Install 3 patches on 2
  // devices"); name them, so the approver sees WHAT is installed. Read only
  // when the label leads with the install headline built from THESE
  // arguments. `patches` is global, so the resolver joins through
  // `device_patches` pinned to the intent's org, the call's devices and the
  // FILING principal's reach (`auth`), and sanitizes the cross-tenant title.
  const labelPatchNames = !flowRunFacts && labelReason && hasPatchInstallHeadline(input.toolName, labelReason, input.input)
    ? await resolveApprovalPatchNames(input.input.patchIds, input.input.deviceIds, orgId, auth)
    : null;
  // Tool catalog W04 (#5219), spec §6.5 card copy: a flow step reads
  // "Flow <name>" / "Step <id>: <tool>" — both from the server run.
  const actionLabel = flowRunFacts
    ? `Step ${flowRunFacts.step.stepId}: ${input.toolName}`
    : buildActionLabel({
      toolName: input.toolName,
      input: input.input,
      reason: labelReason,
      deviceHostname: labelDeviceName,
      ticketId: labelTicketId,
      ticketNumber: labelTicketNumber,
      patchNames: labelPatchNames,
    });
  const expiresAt = computeExpiresAt(input.source, approvalScope, input.chatApprovalWindowMs);
  const requestingClientLabel = flowRunFacts
    ? `Flow ${flowRunFacts.flowName}`
    : input.requestingClientLabel
      ?? (agentRow ? agentRow.name : input.source === 'chat' ? 'Breeze AI' : 'MCP API client');
  // Tier → riskTier mapping mirrors aiAgentSdk.ts's mobile-approval bridge.
  // T4 is refused above, so only two labels are reachable here: Tier-3 (every
  // non-agent intent, and any agent intent that isn't Tier-2) maps to 'high',
  // which DEFAULT_ASSURANCE_FLOOR (@breeze/shared) floors at L3 — the normal
  // approval bar. Phase 2 P2-1's `agentTier2` path is the ONE way `guardrail.
  // tier` can be 2 here (the tier gate's `tier <= 2 && !agentTier2` throws
  // tool_not_tier3 for a Tier-2 call from every other principal, above), and
  // it deliberately maps to 'medium' → L2,
  // not a bug carried over from a stale "tier is always 3" assumption.
  // CONTROLLER RULING (P2-1 fix round 1): L2 is the INTENDED floor for these
  // rows — an agent-originated Tier-2 approval is a one-click inbox approval
  // of a reversible, single-target, already-auto-executable-for-every-other-
  // principal operation (manage_alerts:suppress and friends); requiring L3
  // re-auth on every one of them would defeat the point of a lightweight
  // supervised lane. Pinned by intentService.tier2Agent.test.ts.
  const riskTier: 'medium' | 'high' | 'critical' = riskTierLabel(guardrail.tier);

  const dbContext: DbAccessContext = {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    userId: requesterId,
  };

  // -------------------------------------------------------------------------
  // Caller verification W05 (#6354): `m365_reset_password` / `m365_disable_user`
  // require a fresh, unused caller verification for the CANONICAL target
  // before an intent (and its approval fan-out) may exist. The target is
  // resolved once, through one selected Microsoft connection, and pinned
  // immutably on the insert below. `check` never consumes: the grant is spent
  // only at release, after the executing claim.
  //
  // A live replay of the same request returns the existing intent without
  // resolving the UPN again or re-checking (its pin is already fixed); a key
  // owned by a different requester/request is an idempotency conflict.
  // -------------------------------------------------------------------------
  const protectedCallerAction = callerAction(input.toolName);
  let callerTarget: (CallerBackend & { entraOid: string }) | null = null;
  if (protectedCallerAction) {
    const [callerReplay] = await withDbAccessContext(dbContext, () => db.select().from(actionIntents).where(and(
      eq(actionIntents.orgId, orgId),
      eq(actionIntents.idempotencyKey, idempotencyKey),
      inArray(actionIntents.status, LIVE_INTENT_STATUSES),
    )).limit(1));
    if (callerReplay) {
      if (callerReplay.requestedByUserId !== requesterId || callerReplay.requestingAgentRunId
        || callerReplay.actionName !== input.toolName || callerReplay.source !== input.source
        || callerReplay.argumentDigest !== argumentDigest
        || mcpOriginReplayMismatch(callerReplay, replayIdentity)) {
        throw new ActionIntentError('Idempotency key already belongs to a different live request', 'idempotency_conflict');
      }
      return withDbAccessContext(dbContext, async () => {
        const rows = await db.select({ id: approvalRequests.id, userId: approvalRequests.userId })
          .from(approvalRequests).where(eq(approvalRequests.intentId, callerReplay.id));
        return toSnapshot(callerReplay, rows.map((row) => row.id),
          rows.find((row) => row.userId === requesterId)?.id ?? null, []);
      });
    }
    const refuseCaller = async (
      reason: 'technician_mismatch' | 'subject_unmatched' | 'subject_ambiguous' | 'tenant_mismatch',
    ): Promise<never> => {
      // Escape any ambient org-scoped context: partner-level policy rows must be visible.
      const policy = await runOutsideDbContext(() => withSystemDbAccessContext(
        () => getCallerVerificationPolicy(orgId), 'callerVerification.create.policy'));
      throw new CallerVerificationRequiredError({
        orgId, contactId: null, action: protectedCallerAction,
        requiredTier: protectedCallerAction === 'reset_password' ? policy.requiredTierResetPassword : policy.requiredTierDisableUser,
        reason, latest: null,
      });
    };
    // A verified caller authorizes a HUMAN technician's request, never an agent run.
    if (agentRun || isAutomationPrincipal(auth)) await refuseCaller('technician_mismatch');
    try {
      const { resolveM365CallerTarget } = await import('../aiToolsM365');
      callerTarget = await withDbAccessContext(dbContext, () => resolveM365CallerTarget(
        auth, orgId, typeof input.input.userIdentifier === 'string' ? input.input.userIdentifier : '', input.m365SessionId,
      ));
    } catch (error) {
      if (error instanceof CallerVerificationValidationError) {
        if (error.code === 'subject_unmatched' || error.code === 'subject_ambiguous' || error.code === 'tenant_mismatch') {
          await refuseCaller(error.code);
        }
        if (error.code === 'connection_not_ready') {
          throw new ActionIntentError('No usable Microsoft 365 connection for this organization', 'connection_unavailable');
        }
      }
      throw error;
    }
    await requireCallerVerification({
      orgId, action: protectedCallerAction,
      target: { entraTenantId: callerTarget!.tenantId, entraOid: callerTarget!.entraOid },
      backendTenantId: callerTarget!.tenantId,
      technicianUserId: requesterId,
      // Not consumed by `check`; the id only orders same-intent candidates.
      intentId: '00000000-0000-0000-0000-000000000000',
      mode: 'check',
    });
  }

  // Resolve eligible approvers (org + partner axis, filtered by
  // approvals:decide, excluding the requester — spec §4 step 4 / CRITICAL-2)
  // BEFORE opening the creation transaction below. resolveIntentApprovers
  // manages its own system-scoped context internally (it must: partner_users
  // is Shape-3 partner-axis RLS, invisible under the requester's org-scoped
  // context — the exact gap CRITICAL-2 exists to close), so resolving it here
  // avoids holding a pooled connection open across the round-trip (the #1105
  // connection-hold class — see apps/api/src/db/index.ts). On a genuine
  // idempotency conflict below, this resolved set is simply discarded —
  // cheap relative to the round-trip savings on the common (non-conflicting)
  // path.
  // W03 (#5612): a STRICT-bearing proposal can only be approved by someone who
  // can also acknowledge the patterns (scripts:write + MFA, spec §4.5), so the
  // four-eyes candidate set is filtered to scripts:write holders. The context
  // was already loaded once for the guardrail above — no second proposal read.
  // Audit §1.1: an ORG-WIDE GOVERNANCE intent (today
  // manage_ai_agents:authorize_supervised_key) is refused at decide time for
  // any approver carrying a site/exact-device ceiling
  // (`canMutateOrgWideGovernance`, approvals/decideApprovalRequest.ts). Fan out
  // to the same population the decide gate admits, or the queue fills with rows
  // nobody can action and — more seriously — the sole-operator determination
  // disagrees with its own decide-time re-derivation, which passes this SAME
  // flag. The two call sites must always move together.
  const requireOrgWideGovernance = isOrgWideGovernanceIntent(input.toolName, input.input);
  // Review finding #1: capture WHY candidates were dropped from the
  // org-wide-governance ceiling filter (site-restricted vs. genuinely
  // unresolvable vs. a missed org lookup) so the fail-closed cancellation
  // below can report a distinct, more truthful errorCode instead of a bare
  // `no_eligible_approvers` that can't distinguish "nobody holds
  // approvals:decide" from "several do, all site-restricted".
  let governanceDiagnostics: ResolveIntentApproversDiagnostics | null = null;
  const eligibleAll = await resolveIntentApprovers(orgId, {
    alsoRequire:
      input.toolName === 'run_script' && (guardrailContext?.proposal?.strictHits?.length ?? 0) > 0
        ? PERMISSION_GRANTS.SCRIPTS_WRITE
        // W5 PR C: starting a Tier ≥ 2 flow needs automations.write; release
        // re-checks the approver's rule 7 for every step (flowToolRelease.ts).
        : invokedFlow
          ? FLOW_TOOL_APPROVER_PERMISSION
          : undefined,
    requireOrgWideGovernance,
    ...(approverAudience === 'full_partner' ? { requirePartnerAxis: true } : {}),
    ...(approverAudience === 'partner_staff' ? { requirePartnerStaff: partnerStaffOrgIds({ actionName: input.toolName, arguments: input.input, orgId }) } : {}),
    onDiagnostics: (diagnostics) => {
      governanceDiagnostics = diagnostics;
    },
  });
  // Tool catalog W04 (#5219), Decision 6: a four-eyes flow intent never routes
  // to the publication's delegator nor to a manual run's triggerer (its real
  // requester) — server values, see flowRunFacts above. A supervised flow
  // intent's pool (agentEligibleApprovers below) may include the delegator.
  const flowExcluded = flowRunFacts
    ? [flowRunFacts.delegatorUserId, flowRunFacts.triggeredByUserId].filter((id): id is string => !!id)
    : [];
  const eligibleApprovers = eligibleAll.filter((userId) => userId !== requesterId && !flowExcluded.includes(userId));
  const requesterEligible = eligibleAll.includes(requesterId);

  // Agent action-and-target eligibility (Task 3), resolved OUTSIDE the
  // transaction for the same connection-hold reasons as
  // resolveIntentApprovers above — both helpers manage their own
  // system-scoped contexts internally (runOutsideDbContext inside the
  // creation transaction would be actively wrong). Resolved for EVERY agent
  // intent, not just supervised ones, so a proposal citing a nonexistent
  // device is refused before anything is written, regardless of scope.
  let agentEligibleApprovers: string[] = [];
  if (agentRun) {
    let targetScope: IntentTargetScope;
    try {
      // orgId pins the device resolution to the intent's org (review finding
      // 1): a cross-tenant device id must fail exactly like a nonexistent one.
      // P2-2: the device the approvers are resolved against is the intent's
      // TARGET (explicit scope when present), never the run's own device — a
      // sweep run has none, and a scoped intent's approvers must be the humans
      // who can reach the SCOPED device's site.
      targetScope = await resolveIntentTargetScope(
        input.toolName,
        input.input,
        {
          deviceId: effectiveTargetDeviceId(
            resolveIntentTargetDevice(
              {
                scopeKind: scopeDeviceId ? 'device' : scopeTicketId ? 'ticket' : null,
                scopeDeviceId,
                scopeTicketId,
              },
              agentRun,
            ),
          ),
        },
        orgId,
      );
    } catch (err) {
      throw new ActionIntentError(
        err instanceof Error ? err.message : 'Agent intent target could not be resolved',
        'agent_target_invalid',
      );
    }
    agentEligibleApprovers = await resolveAgentIntentApprovers({
      orgId,
      toolName: input.toolName,
      input: input.input,
      targetScope,
    });
  } else if (flowRunFacts) {
    // Tool catalog W04 (#5219): the agent-origin action-and-target pool. A
    // run has no device of its own: the target is whatever the step's
    // arguments name. An external step has no core RBAC mapping, so its pool
    // is the external-tool grant over an org-wide (indirect) target.
    // W05 (#5220): the same rule decides who may approve at decide time
    // (intentApprovers.flowIntentApproverRule) — external and built-in steps
    // carry their own grant over an org-wide target.
    const rule = flowIntentApproverRule({
      actionName: input.toolName,
      toolSourceToolId: externalTool ? externalTool.toolSourceToolId : null,
      arguments: input.input,
    });
    let targetScope: IntentTargetScope;
    try {
      targetScope = rule.indirect
        ? { kind: 'indirect' }
        : await resolveIntentTargetScope(input.toolName, input.input, { deviceId: null }, orgId);
    } catch (err) {
      throw new ActionIntentError(
        err instanceof Error ? err.message : 'Flow step target could not be resolved',
        'flow_target_invalid',
      );
    }
    agentEligibleApprovers = await resolveAgentIntentApprovers({
      orgId,
      toolName: input.toolName,
      input: input.input,
      targetScope,
      ...(rule.indirect && rule.required ? { requiredOverride: rule.required } : {}),
    });
  }

  // ONE system-scoped transaction (durability): insert the intent row (or
  // detect an idempotent replay) AND, in the SAME transaction, fan out the
  // cross-user approval_requests and write the intent_created outbox row. The
  // child→parent FKs (approval_requests.intent_id, intent_outbox.intent_id →
  // action_intents.id) are satisfied within one transaction because a
  // transaction sees its own uncommitted parent row — so the historical
  // TX1(org)/TX2(system) split is gone. That split existed ONLY because the two
  // stages ran on separate pooled connections at different scopes (a genuinely
  // separate TX2 connection could not see TX1's uncommitted intent row, and
  // Postgres's FK check fails fast rather than waiting). Collapsing them means a
  // crash or fault anywhere between the insert and the outbox rolls the WHOLE
  // thing back: there is no longer a window where a committed pending_approval
  // intent is stranded with no approvers and no outbox row (the release worker
  // would never see it and no approver could ever decide it).
  //
  // Scope tradeoff (defense-in-depth): collapsing forces the intent INSERT out
  // of the caller's org-scoped RLS context and into system scope — you cannot
  // re-scope mid-transaction, and the approval_requests fan-out REQUIRES system
  // scope (Shape-6 user-scoped RLS: a row for an approver OTHER than the
  // requester denies with 42501 under the requester's org context; migration
  // 2026-05-16-approval-shape6-system-bypass.sql). This trades one layer of
  // defense-in-depth (org-access RLS re-checking the intent insert) for
  // atomicity. Mitigations: (a) app-layer authz (tier gating +
  // resolveWritableToolOrgId) is already complete above; (b) org_id comes from
  // the authenticated `auth`, never user input; (c) the release/decide paths
  // re-validate org access before anything executes; (d) intent_outbox and the
  // fan-out were already system-only, so the whole operation being
  // system-scoped is internally consistent. Cross-tenant READS remain denied —
  // RLS filters reads by org_id regardless of which scope inserted the row
  // (proven by createIntentAtomicity.integration.test.ts).
  // B-W04 (#6158, D-B27 step 4): the churn charge (Redis) runs outside any
  // DB context and only when a NEW row is about to be inserted — a live
  // replay of the same request is never charged. A race that turns this into
  // a replay inside the transaction over-charges by one (accepted).
  if (isMcpOrigin && input.beforeInsert) {
    const [liveReplay] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
      .select({ id: actionIntents.id })
      .from(actionIntents)
      .where(and(
        eq(actionIntents.orgId, orgId),
        eq(actionIntents.idempotencyKey, idempotencyKey),
        inArray(actionIntents.status, LIVE_INTENT_STATUSES),
      ))
      .limit(1)));
    if (!liveReplay) {
      // Advisory cap pre-check (the locked check in the transaction stays
      // authoritative): a credential already at its live cap must not burn
      // its hourly churn budget on calls that will be refused anyway.
      if (input.maxLiveForOrigin !== undefined) {
        const [live] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
          .select({ n: sql<number>`count(*)::int` })
          .from(actionIntents)
          .where(and(
            eq(actionIntents.source, 'mcp_api'),
            eq(actionIntents.originPrincipalKind, originPrincipalKind),
            eq(actionIntents.originPrincipalId, credentialOriginId ?? ''),
            inArray(actionIntents.status, LIVE_INTENT_STATUSES),
          ))));
        if ((live?.n ?? 0) >= input.maxLiveForOrigin) {
          throw new ActionIntentError(
            'Too many actions from this connection are waiting for approval',
            'too_many_pending_actions',
          );
        }
      }
      await runOutsideDbContext(() => input.beforeInsert!());
    }
  }

  let creation: CreationResult;
  try {
    creation = await withSystemDbAccessContext(async (): Promise<CreationResult> => {
      // #12956 W01 (wave map C1): the proposal's own row, by its identity
      // (org, run, idempotency key) in every status, and the replay built from
      // it: no fan-out, no outbox, no reservation, no claim, no audit (gated on
      // isNew). Used under the effect lock below and after an arbiter conflict
      // on the insert.
      const readOwnWispRow = async (): Promise<ActionIntent | undefined> => {
        if (!wispAssessment) return undefined;
        const [existing] = await db
          .select()
          .from(actionIntents)
          .where(and(
            eq(actionIntents.orgId, orgId),
            eq(actionIntents.requestingAgentRunId, agentRun?.id ?? wispAssessment.runId),
            eq(actionIntents.idempotencyKey, idempotencyKey),
            eq(actionIntents.triggerKind, 'wisp_assessment'),
          ))
          .limit(1);
        return existing;
      };
      const wispReplay = async (
        existing: ActionIntent,
        outcome: EffectDigestOutcome,
        effectGuardedBy?: WispEffectHolder,
      ): Promise<CreationResult> => {
        // A guarded proposal points at someone else's row: it carries none of
        // that row's approval ids.
        const approvalRows = effectGuardedBy
          ? []
          : await db
            .select({ id: approvalRequests.id, userId: approvalRequests.userId })
            .from(approvalRequests)
            .where(eq(approvalRequests.intentId, existing.id));
        return {
          intent: existing,
          approvalRequestIds: approvalRows.map((r) => r.id),
          // Agent intents are requester-less.
          requesterApprovalRequestId: null,
          fanOutUserIds: [],
          isNew: false,
          effectDigestOutcome: outcome,
          ...(effectGuardedBy ? { effectGuardedBy } : {}),
        };
      };

      // #12956 W02 (wave map C7, plan D5, R7): the effect identity and the
      // guard, first in the creation transaction so the lock covers every read
      // and the insert below. Keys come from the call's FULL arguments under
      // the device's service-name rule, and are stamped on the row at insert.
      // The guard itself needs a device (the lock and the holder are per
      // device); a Wisp proposal with no device scope is keyed with the exact
      // rule and is not guarded. A guard query that throws is a fault: the
      // transaction rolls back and nothing is stored.
      let wispKeys: { opKey: string; effectKey: string } | null = null;
      if (wispAssessment) {
        const identity = await resolveWispProposalIdentity({
          orgId,
          deviceId: scopeDeviceId,
          toolName: input.toolName,
          fullArgs: input.input,
        });
        if (!identity.ok) {
          // Unreachable after the up-front check (the op key is rule-free);
          // kept so the insert never runs without keys.
          throw new ActionIntentError(
            'The proposal cannot be keyed for the effect guard: its operation key is longer than 200 characters',
            'wisp_effect_unkeyable',
          );
        }
        // #12956 W02 (wave map C7 Identity): the service a Wisp restart names
        // must be the one the agent acts on. On Linux a name with a systemd
        // unit suffix other than `.service` would reach a different unit (the
        // agent appends `.service`), and an empty name names nothing: refused
        // before anything is stored or sent.
        const serviceName = (input.input as Record<string, unknown>).serviceName;
        if (
          input.toolName === 'manage_services'
          && (input.input as Record<string, unknown>).action !== 'list'
          && typeof serviceName === 'string'
          && !wispServiceDispatchName(serviceName, identity.rule).ok
        ) {
          throw new ActionIntentError(
            'The proposal names a service the device cannot be sent as that service (a non-service unit, or an empty name)',
            'wisp_service_name_unsupported',
          );
        }
        wispKeys = { opKey: identity.opKey, effectKey: identity.effectKey };
        if (scopeDeviceId) {
          const guard = await runWispEffectGuard({
            orgId,
            deviceId: scopeDeviceId,
            effectKey: identity.effectKey,
            rule: identity.rule,
            newIsRecordOnly: wispAssessment.recordOnly,
            readOwn: readOwnWispRow,
          });
          // No effect digest was computed on these paths; the outcome is read
          // only for a new row.
          if (guard.kind === 'own') return wispReplay(guard.own, { kind: 'not_applicable' });
          if (guard.kind === 'guarded') {
            const [holderRow] = await db
              .select()
              .from(actionIntents)
              .where(and(eq(actionIntents.id, guard.holder.intentId), eq(actionIntents.orgId, orgId)))
              .limit(1);
            if (!holderRow) {
              throw new ActionIntentError('The effect holder could not be read back', 'idempotency_race');
            }
            return wispReplay(holderRow, { kind: 'not_applicable' }, guard.holder);
          }
        }
      }

      // Effect-digest pinning (tier3-supervised-four-eyes design §4.1,
      // effectDigest.ts) — SCOPE-INDEPENDENT: pinned whenever a resolver
      // exists, supervised as well as four_eyes. It used to be gated on
      // `approvalScope === 'four_eyes'`, which made effectDigest.ts's own
      // motivating resolver (run_script, a SUPERVISED tool) unreachable dead
      // code while leaving its ~10-minute release lease open to exactly the
      // script-body edit the module exists to catch. See effectDigest.ts's
      // header for the full rationale.
      //
      // Computed INSIDE this transaction, via the ambient `db` (same
      // connection/snapshot the insert below runs on), so the pinned content
      // and the row it's attached to are read/written atomically — no window
      // where a concurrent edit lands between "read the target" and "create
      // the intent".
      //
      // Only `pinned` stores a digest. `not_applicable` (no resolver — the
      // expected case for most tools) and `unresolved` (a resolver existed
      // but the id arg was missing or the target row was absent) both leave
      // effect_digest NULL, which both release paths treat as "nothing to
      // check", not a failure. The `unresolved` cases are audited after
      // commit — they are intents that SHOULD have been pinned and weren't.
      const effectDigestOutcome = await computeEffectDigestOutcome(input.toolName, input.input, db, { intentOrgId: orgId });
      // A tool whose pin is MANDATORY (effectDigest.ts's
      // requiresPinnedEffectDigest) never stores a NULL digest: refuse the
      // proposal instead of inheriting the legacy "nothing to check" fallback.
      if (effectDigestOutcome.kind !== 'pinned' && requiresPinnedEffectDigest(input.toolName, input.input)) {
        throw new EffectDigestUnresolvableError(
          input.toolName,
          effectDigestOutcome.kind === 'unresolved' ? effectDigestOutcome.reason : 'no resolver',
        );
      }
      const effectDigest = effectDigestOutcome.kind === 'pinned' ? effectDigestOutcome.digest : null;

      // Wave 5 Part A (#3827): resolved BEFORE the insert so it can be
      // stamped as part of the INSERT values, not a second UPDATE — see
      // resolvePolicyDecisionState's doc comment above for what it is (a
      // PR-A stub that always returns 'human_required') and what Part B
      // replaces. On the idempotent-replay path below (`!inserted`), this
      // computed value is simply discarded — the existing row keeps
      // whatever state it was ORIGINALLY stamped with, exactly like every
      // other content column on that path.
      // #12956 W01 (wave map C1): a Wisp proposal is never policy-decided in
      // this wave. Every assessment run is admitted forced-shadow
      // (runService.ts), which already makes resolvePolicyDecisionState return
      // human_required; this does not lean on that alone. A Record-only row is
      // human_required as well (load-bearing: the deferred fan-out CAS only
      // matches 'unattempted').
      const decisionState: ActionIntentPolicyDecisionState = wispAssessment ? 'human_required' : resolvePolicyDecisionState({
        guardrail,
        approvalScope,
        agentRun,
        toolName: input.toolName,
        input: input.input,
        agentMode: agentRunMode,
        hasScope: input.scope !== undefined,
        // #4442 W04: the PARSED trigger, i.e. the same value stamped onto
        // `action_intents.trigger_kind` below — never the raw input.
        triggerKind: trigger?.kind ?? null,
        sweepAct: input.sweepAct,
      });

      // P2-4 Task A3 (#4191) — the creation-transaction ticket-autonomy
      // decision. Evaluated here (INSIDE this transaction, via the ambient
      // `db` — the SAME connection/snapshot the insert below runs on) so it
      // can be baked directly into the insert's values rather than a
      // follow-up UPDATE, and so a concurrent policy flip cannot land
      // between "decide" and "insert". Short-circuits to `not_requested`
      // (near-zero cost) for the overwhelming majority of intents that never
      // asked for autonomy at all — see ticketAutonomy.ts's header.
      // #12956 W01 (wave map C1): a Record-only proposal is closed at insert,
      // so no autonomy evaluator runs for it (skipped: ticket autonomy here,
      // the script-reviewer lane below).
      const recordOnly = wispAssessment?.recordOnly === true;
      const autonomyDecision = recordOnly
        ? null
        : await evaluateTicketAutonomy({
          requestedAutonomyKind: input.autonomy?.kind,
          principalKind: auth.principal.kind,
          agentRunId: agentRun?.id ?? null,
          orgId,
          scope: input.scope,
        });
      const autonomyGranted = autonomyDecision?.granted === true;
      // A denial is never thrown — it's a breadcrumb on the row that still
      // proceeds down the ordinary human_required path. Only stamped when
      // autonomy was ACTUALLY requested (never for the ordinary case where
      // `input.autonomy` was never set at all, which would otherwise spam
      // `autonomyDenied: 'not_requested'` onto every unrelated intent).
      const autonomyResult: Record<string, unknown> | null =
        input.autonomy?.kind === 'ticket_autonomy' && autonomyDecision && !autonomyDecision.granted
          ? { autonomyDenied: autonomyDecision.reason }
          : null;

      // AI script authoring W04 (#5612), spec §4.6 — the THIRD autonomy type
      // at this seam, evaluated in the SAME transaction on the SAME ambient
      // `db` as the ticket one above and the insert below, for the same
      // reason: a concurrent policy flip must not land between "decide" and
      // "insert", and the hourly reservation must be held under the advisory
      // lock across both (the lock is taken inside the evaluator and lives
      // until this transaction ends).
      //
      // Short-circuited to nothing for every intent that is not `run_script`
      // with a `proposalId` — the overwhelming majority — so this module
      // costs nothing on the ordinary path.
      //
      // Ticket autonomy wins when it granted: an intent carries exactly one
      // `decided_via`, and re-deciding an already-decided row would make the
      // evidence describe a decision that did not release it.
      const proposalIdArg = input.toolName === 'run_script'
        ? (input.input as { proposalId?: unknown }).proposalId
        : undefined;
      let scriptLaneDecision: ScriptReviewerDecision | null = null;
      if (wispAssessment) {
        // #12956 W01 (wave map C1): skipped for every Wisp proposal. A
        // Record-only row is closed at insert and can be approved by nothing;
        // an Ask card waits for a person, never for the script-reviewer lane,
        // even if a later wave admits assessment runs as `act`.
      } else if (typeof proposalIdArg === 'string' && input.source === 'mcp_api') {
        // MCP proposal runs answer to the partner's MCP ceiling, decided on the
        // MCP route before the call is filed here; a call filed here is one
        // that gate refused, so it waits for a human. Unconditional: the
        // creation-time guard above already refuses an MCP proposal run that
        // carries autonomy or plan context, so neither can grant it either.
        scriptLaneDecision = { granted: false, reason: 'mcp_origin' };
      } else if (!autonomyGranted && !planGranted && typeof proposalIdArg === 'string') {
        const proposal = await loadProposalForRelease(db, proposalIdArg, orgId);
        const review = proposal ? await latestCompletedReview(db, proposal.id) : null;
        scriptLaneDecision = proposal
          ? await evaluateScriptReviewerAutonomy({
            auth,
            intentDraft: {
              orgId,
              approvalScope,
              agentRun: agentRun
                ? {
                  id: agentRun.id,
                  agentId: agentRun.agentId,
                  policySnapshot: agentRunPolicySnapshot,
                  modeAtStart: agentRunModeAtStart,
                }
                : null,
              arguments: input.input,
            },
            proposal,
            review,
          })
          : { granted: false, reason: 'proposal_not_runnable' };
      }
      const scriptLaneGranted = scriptLaneDecision?.granted === true;
      // A refusal is a breadcrumb on a row that still proceeds down the
      // ordinary human path — never an error, exactly like `autonomyDenied`.
      const scriptLaneRefusalResult: Record<string, unknown> | null =
        scriptLaneDecision && !scriptLaneDecision.granted
          ? { scriptLaneRefusal: scriptLaneDecision.reason }
          : null;

      // B-W04 (#6158, D-B27 steps 1-3): per-origin cap, serialised by an
      // advisory lock on the origin credential so N concurrent creations can
      // never overshoot it. A live replay of this exact request is let
      // through first (it converges on the existing row below and is never
      // refused for the cap). The count reads action_intents_live_origin_idx.
      if (isMcpOrigin && input.maxLiveForOrigin !== undefined) {
        const originRef = `${originPrincipalKind}:${credentialOriginId ?? ''}`;
        await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`mcp-intent-cap:${originRef}`}))`);
        const [liveReplay] = await db
          .select({ id: actionIntents.id })
          .from(actionIntents)
          .where(and(
            eq(actionIntents.orgId, orgId),
            eq(actionIntents.idempotencyKey, idempotencyKey),
            inArray(actionIntents.status, LIVE_INTENT_STATUSES),
          ))
          .limit(1);
        if (!liveReplay) {
          const [live] = await db
            .select({ n: sql<number>`count(*)::int` })
            .from(actionIntents)
            .where(and(
              eq(actionIntents.source, 'mcp_api'),
              eq(actionIntents.originPrincipalKind, originPrincipalKind),
              eq(actionIntents.originPrincipalId, credentialOriginId ?? ''),
              inArray(actionIntents.status, LIVE_INTENT_STATUSES),
            ));
          if ((live?.n ?? 0) >= input.maxLiveForOrigin) {
            throw new ActionIntentError(
              'Too many actions from this connection are waiting for approval',
              'too_many_pending_actions',
            );
          }
        }
      }

      const insertQuery = db
        .insert(actionIntents)
        .values({
          triggerKind: trigger?.kind ?? null,
          triggerRefId: trigger?.refId ?? null,
          triggerKey: trigger?.key ?? null,
          orgId,
          partnerId: auth.partnerId ?? null,
          // Caller verification W05: the canonical target pinned at INSERT
          // (immutable afterwards — action_intents_caller_target_immutable).
          targetEntraTenantId: callerTarget?.tenantId ?? null,
          targetEntraOid: callerTarget?.entraOid ?? null,
          targetConnectionRef: callerTarget?.connectionId ?? null,
          // Agent intents are requester-less by design (wave 3b): the run is
          // the attribution record, never the agent's synthetic user id.
          requestedByUserId: agentRun || flowRunFacts ? null : requesterId,
          requestingAgentRunId: agentRun?.id ?? null,
          // Tool catalog W04 (#5219): the run is the single actor root of a
          // flow intent (action_intents_flow_origin_chk / _flow_source_chk).
          requestingFlowRunId: flowRunFacts?.runId ?? null,
          // Record the ORIGIN principal as a fact, at the one moment it is
          // known for certain. Do NOT derive this later from `source` or from
          // which actor column is populated — see the column's doc comment.
          originPrincipalKind,
          originPrincipalId:
            auth.principal.kind === 'api_key'
              ? auth.principal.apiKeyId ?? null
              : auth.principal.kind === 'oauth_grant'
                ? auth.principal.grantId ?? null
                : agentRow
                  ? agentRow.id
                  : flowPrincipal
                    ? flowPrincipal.flowId
                    : null,
          // #9758: set only for an MCP-origin oauth_grant intent; immutable.
          originAuthEpoch,
          // #5022 W01: persist the AI origin at INSERT (these columns are
          // never updated — `action_intents_immutable_trg` blocks it). The
          // release worker rebuilds the AuthContext from scratch, so without
          // this a chat-minted origin would not survive the approval boundary
          // and the approved action would dispatch unattributed. Distinct from
          // originPrincipal* above, which describes the REQUESTER.
          ...serializeAiOrigin(auth.aiOrigin),
          connectionId: input.binding?.connectionId ?? null,
          tenantId: input.binding?.tenantId ?? null,
          // P2-2/P2-4 typed target scope. Immutable except for the non-null
          // -> NULL tombstone the device-delete FK / moveOrg detach (device)
          // and the `manage_tickets:move_org` executor detach (ticket)
          // produce; every reader resolves through `resolveIntentTargetDevice`
          // / `resolveIntentTargetTicket`.
          scopeKind: scopeDeviceId ? ('device' as const) : scopeTicketId ? ('ticket' as const) : null,
          scopeDeviceId,
          scopeTicketId,
          // #5205 W04: all three or none — `action_intents_task_link_chk`.
          // Immutable from here on (2026-10-14-100200 extends the deny-list).
          taskId: taskContext?.taskId ?? null,
          taskStepKey: taskContext?.taskStepKey ?? null,
          operationKey: taskContext?.operationKey ?? null,
          source: input.source,
          requestingClientLabel,
          actionName: input.toolName,
          arguments: input.input,
          argumentDigest,
          targetSummary,
          impactSummary,
          reason: input.reason ?? null,
          riskTier: guardrail.tier,
          // Tool catalog W01 PR B (#5216): both or neither —
          // `action_intents_external_tool_chk`. Immutable from here on.
          toolSourceToolId: externalTool?.toolSourceToolId ?? null,
          // W5 PR C: the invoked-flow binding (same pairing CHECK, immutable).
          invokedFlowId: invokedFlow?.flowId ?? null,
          toolRevision: externalTool?.revision ?? (invokedFlow ? `flowpub:${invokedFlow.publicationId}` : null),
          idempotencyKey,
          correlationId: isMcpOrigin && input.correlationId ? input.correlationId : randomUUID(),
          approvalScope,
          classificationVersion: CLASSIFICATION_VERSION,
          effectDigest,
          policyDecisionState: decisionState,
          // `expiresAt` is the legacy column the pre-split reaper still reads;
          // `approvalExpiresAt` is the new Task-2 column the post-split reaper
          // reads. Dual-write the SAME value to both for rolling-upgrade
          // compat during the deploy window where old and new API instances
          // run side by side. Remove the `expiresAt` write (Plan 3 cleanup,
          // once the reaper and every other legacy reader have migrated to
          // approvalExpiresAt).
          expiresAt,
          approvalExpiresAt: expiresAt,
          // P2-4 Task A3 (#4191): a granted ticket-autonomy decision is
          // baked directly into the insert, exactly like `runAuthorizeTransaction`
          // (policyDecide.ts) stamps a policy-decided row — `decidedByUserId:
          // null` because no human decided this, `releaseBy` the SAME
          // fixed-lease shape every approved intent gets. Every field here
          // stays at its column default (status 'pending_approval', the rest
          // null) when autonomy was not granted.
          ...(autonomyGranted
            ? {
              status: 'approved' as const,
              decidedVia: 'ticket_autonomy',
              decidedAt: new Date(),
              decidedByUserId: null,
              releaseBy: new Date(Date.now() + RELEASE_LEASE_MS),
            }
            : {}),
          // W04 (#5612): the SAME approved-at-creation shape, with the lane's
          // typed evidence. `decidedByUserId: null` because no human decided
          // this; `releaseBy` the same fixed lease every approved intent gets.
          // `script_proposals.decided_by` stays NULL too (the proposal CAS
          // below only claims `intent_id`).
          ...(scriptLaneDecision?.granted
            ? {
              status: 'approved' as const,
              decidedVia: 'script_reviewer',
              decidedAt: new Date(),
              decidedByUserId: null,
              releaseBy: new Date(Date.now() + RELEASE_LEASE_MS),
              scriptReviewerEvidence: scriptLaneDecision.evidence,
            }
            : {}),
          // E4 (#6169): the plan WAS the approval. Approved at creation like
          // the two lanes above, but decided BY a human — the plan's approver
          // — whose decision is carried by the operator_plan intent. The
          // release path admits it only while plan membership still holds
          // (`decided_via` alone authorizes nothing).
          ...(planApprovalDecision
            ? {
              status: 'approved' as const,
              decidedVia: 'plan_approval',
              decidedAt: new Date(),
              decidedByUserId: planApprovalDecision.approverUserId,
              decidedAssuranceLevel: planApprovalDecision.approvedAssuranceLevel as never,
              releaseBy: new Date(Date.now() + RELEASE_LEASE_MS),
            }
            : {}),
          result: autonomyResult ?? scriptLaneRefusalResult,
          // #12956 W01 (wave map C4): the resolved level and its reason, set
          // only on a Wisp proposal (action_intents_assessment_autonomy_origin_chk
          // ties both to trigger_kind 'wisp_assessment').
          assessmentAutonomy: wispAssessment?.level ?? null,
          assessmentAutonomyReason: wispAssessment?.reason ?? null,
          // #12956 W02 (wave map C7): the proposal's identity, from the FULL
          // arguments under the device's name rule (computed above). Immutable
          // (content deny-list); NULL on every non-Wisp row
          // (action_intents_wisp_columns_origin_chk).
          wispOpKey: wispKeys?.opKey ?? null,
          wispEffectKey: wispKeys?.effectKey ?? null,
          // #12956 W01 (wave map C1, "Representation"): a Record-only proposal
          // is inserted already terminal, through the SAME lifecycle values the
          // refused-proposal writer uses (closedProposalLifecycle.ts). Spread
          // last so it overrides the live defaults above (status, expiries,
          // policy state, result); every autonomy grant above is off for it.
          ...(recordOnly
            ? { ...closedProposalLifecycle(new Date()), errorCode: WISP_RECORD_ONLY_ERROR_CODE }
            : {}),
        });
      const [inserted] = await (wispAssessment
        // #12956 W01 (wave map C1, "Identity"): a Wisp proposal's arbiter is
        // action_intents_wisp_proposal_uq, (org_id, requesting_agent_run_id,
        // idempotency_key) WHERE trigger_kind = 'wisp_assessment', which
        // covers EVERY status: a second writer of the same (run, ordinal), in
        // any outcome, gets the first row back below. The `where` must match
        // the index predicate exactly for Postgres to infer it, as literal SQL:
        // a bound value is unknown in the generic plan of a prepared statement
        // (onConflictLiteralArbiter.contract.test.ts).
        //
        // The other unique index, action_intents_org_idem_uniq (live statuses),
        // is NOT an arbiter here, and Postgres absorbs a conflict only on the
        // named arbiter. Only the same proposal can hold this key (the
        // `wisp-proposal:` prefix is refused from every other caller), so a
        // live-index conflict is always a same-proposal conflict. Sequentially
        // it cannot fire: the speculative pre-check on the arbiter sees the
        // committed first row and DO NOTHING wins. Two LIVE (Ask) inserts of
        // the same proposal racing past that pre-check together can still make
        // the loser's live-index check wait on the winner and raise 23505.
        // That surfaces as `idempotency_race` (the catch below), which wave map
        // C1b classes as a fault: the loser stores nothing, the winner's row
        // stands, and the identity still has exactly one row. A Record-only or
        // refused row is terminal, outside the live index, so it can only meet
        // the arbiter. No retry is added for that rare double-finalize race.
        ? insertQuery.onConflictDoNothing({
          target: [actionIntents.orgId, actionIntents.requestingAgentRunId, actionIntents.idempotencyKey],
          where: sql`${actionIntents.triggerKind} = 'wisp_assessment'`,
        })
        // IMPORTANT-4: action_intents_org_idem_uniq is now a PARTIAL unique
        // index (migration 2026-07-18-action-intents.sql) covering only LIVE
        // statuses — a terminal intent must not block a legitimate future
        // identical request. The conflict target's `where` must match the
        // index predicate exactly (LIVE_INTENT_STATUSES, as literal SQL) or
        // Postgres can't infer which index to use and raises "no unique or
        // exclusion constraint matching the ON CONFLICT specification".
        : insertQuery.onConflictDoNothing({
          target: [actionIntents.orgId, actionIntents.idempotencyKey],
          where: sql`${actionIntents.status} IN ('pending_approval', 'approved', 'executing')`,
        })
      ).returning();

      if (!inserted && wispAssessment) {
        // #12956 W01 (wave map C1): the proposal already has a row. The first
        // stored outcome for (run, ordinal) is final, in whatever status it is
        // now, so there is NO identity-mismatch check (a refused first outcome
        // stays refused) and NO side effect: no fan-out, no outbox, no
        // reservation, no claim, and no audit (gated on isNew below).
        // #12956 W02: a device-scoped proposal already read its own row under
        // the effect lock, so this is reached only by a proposal without a
        // device, or a concurrent writer that raced past the arbiter.
        const existing = await readOwnWispRow();
        if (!existing) {
          throw new ActionIntentError(
            'The proposal conflicted on its identity but its row could not be read back',
            'idempotency_race',
          );
        }
        return wispReplay(existing, effectDigestOutcome);
      }

      if (!inserted) {
        // Idempotent replay: converge on the existing LIVE row instead of
        // creating a duplicate (spec §4 step 3 / §13). No new fan-out, no new
        // outbox row — the retry is a no-op beyond returning what already
        // exists. The approver set resolved above is simply unused on this path.
        // Filtered to LIVE_INTENT_STATUSES (not just org_id+idempotency_key)
        // because IMPORTANT-4 means multiple rows can now share the same key —
        // at most one LIVE at a time (which is exactly what the conflict fired
        // against) plus any number of prior terminal ones; an unfiltered select
        // with no ORDER BY could nondeterministically return a stale terminal
        // row instead.
        const [existing] = await db
          .select()
          .from(actionIntents)
          .where(
            and(
              eq(actionIntents.orgId, orgId),
              eq(actionIntents.idempotencyKey, idempotencyKey),
              inArray(actionIntents.status, LIVE_INTENT_STATUSES),
            ),
          )
          .limit(1);
        if (!existing) {
          throw new ActionIntentError(
            'Insert conflicted on (org_id, idempotency_key) but no existing live row was found',
            'idempotency_race',
          );
        }
        // Review major 4: a key collision is only a replay when it is the
        // SAME logical request. Action name, source, run attribution, and the
        // argument digest must all match — otherwise returning the row would
        // hand this caller an intent belonging to someone else (for agents:
        // another run, whose immutably-attributed policy snapshot the release
        // path would then evaluate). The actionName check matters when the
        // caller supplies an EXPLICIT key: two different tools can share a
        // key AND a byte-identical canonical argument shape (e.g. both take
        // only {deviceId}), and treating tool B as a replay of tool A would
        // silently drop proposal B (review finding 2).
        // #5205 W04 (#5209), baseline §5.2: the run-identity clause — and ONLY
        // that clause — is relaxed when this is the same task proposing the
        // same operation. That is the continuation case the whole slice exists
        // for: attempt 2 of a task re-proposes the operation attempt 1 left in
        // flight and must ATTACH to the live intent, never mint a second one.
        //
        // Action name, source and argument digest still all have to match, so a
        // continuation cannot attach to an intent for different arguments —
        // that is what makes the relaxation safe at all.
        //
        // H3: release then evaluates the EARLIER run's policy snapshot, so this
        // relaxation ships only alongside the live-authority recheck at the
        // dispatch claim — `checkAgentReleaseAuthority` evaluates the snapshot
        // AND the current effective policy and denies if either denies
        // (agentReleaseAuthority.ts, the `candidates` loop). Do not relax this
        // further without re-reading that.
        const sameTaskReuse = isSameTaskOperationReuse(existing, taskContext);
        if (
          existing.actionName !== input.toolName ||
          existing.source !== input.source ||
          (!sameTaskReuse
            && (existing.requestingAgentRunId ?? null) !== (agentRun?.id ?? null)) ||
          (existing.requestingFlowRunId ?? null) !== (flowRunFacts?.runId ?? null) ||
          existing.argumentDigest !== argumentDigest ||
          // Tool catalog W01 PR B (#5216): the external binding is part of the
          // request's identity. A tool row deleted and recreated under the
          // same qualified name (new uuid, or a new revision after
          // rediscovery) is a DIFFERENT approval target, so reusing the live
          // intent would hand the caller a binding release revalidation is
          // going to refuse as `external_tool_disabled`/`_drift` — a confusing
          // spurious failure instead of an honest conflict here.
          (existing.toolSourceToolId ?? null) !== (externalTool?.toolSourceToolId ?? null) ||
          (existing.invokedFlowId ?? null) !== (invokedFlow?.flowId ?? null) ||
          (existing.toolRevision ?? null) !== (externalTool?.revision ?? (invokedFlow ? `flowpub:${invokedFlow.publicationId}` : null)) ||
          // B-W04 (#6158, D-B27): same credential, same human.
          mcpOriginReplayMismatch(existing, replayIdentity)
        ) {
          throw new ActionIntentError(
            'Idempotency key already belongs to a different live request (action/source/run/arguments/external-tool mismatch)',
            'idempotency_conflict',
          );
        }
        const approvalRows = await db
          .select({ id: approvalRequests.id, userId: approvalRequests.userId })
          .from(approvalRequests)
          .where(eq(approvalRequests.intentId, existing.id));
        return {
          intent: existing,
          approvalRequestIds: approvalRows.map((r) => r.id),
          requesterApprovalRequestId:
            approvalRows.find((r) => r.userId === requesterId)?.id ?? null,
          fanOutUserIds: [],
          isNew: false,
          effectDigestOutcome,
        };
      }

      // AI script authoring (spec §4.1 / §4.2): a proposal is consumed by
      // EXACTLY ONE intent. The CAS (`WHERE intent_id IS NULL AND status =
      // 'reviewed' AND expires_at > now()`) is the mutual exclusion the
      // `assertProposalRunnable` pre-check only previews; it runs here, inside
      // the creation transaction, so a lost race rolls the intent insert back
      // rather than leaving a second live intent pointing at the same
      // proposal. The replay path above never reaches this: the existing
      // intent already holds the claim.
      // #12956 W01 (wave map C1): skipped for a Record-only proposal. It is
      // closed at insert and nothing can run it, so it claims nothing.
      if (!recordOnly && input.toolName === 'run_script' && typeof input.input.proposalId === 'string') {
        const claimed = await consumeProposalForIntent(db, input.input.proposalId, inserted.id);
        if (!claimed) {
          throw new ActionIntentError(
            `Proposal ${input.input.proposalId} is not runnable: it is not reviewed, has expired, or has already been claimed by another intent`,
            'proposal_not_runnable',
          );
        }
      }

      // New intent: fan out the cross-user approval_requests (deferred behind
      // the policy-decision state — Wave 5 Part A, #3827) and write the
      // intent_created outbox row, all in this same transaction.
      //
      // decisionState is the PR-A stub's fixed output ('human_required'), so
      // this branch is ALWAYS taken today and runHumanFanout is a verbatim
      // extraction of what used to run inline here unconditionally — the
      // full intentService + approvals suites passing unchanged is the
      // inertness proof. Once Part B's real resolvePolicyDecisionState can
      // return 'authorized', this becomes the seam that skips fan-out
      // entirely for a policy-decided intent.
      // #5205 W04 (#5209), spec §6.5: reserve the operation row in the SAME
      // transaction as the intent insert. "Attaching the task only after the
      // intent commits is insufficient" — a crash in that window would leave an
      // approvable intent that no task owns and no reconciler can find.
      //
      // `plan_revision` is pinned from the task's revision AS READ HERE, i.e.
      // by the admission the approval will cover. The dispatch claim later
      // requires the task's CURRENT revision to still equal it, which is how
      // spec §7.1's "revising plan arguments creates a new operation and
      // approval" is enforced against a stale approval.
      //
      // A conflict on the operation's PERMANENT unique throws
      // OperationReplayError, which rolls this whole transaction back — no
      // second intent is minted for an operation whose effect may already have
      // landed (baseline C7/H2: the intent's live-only index cannot guard
      // sequential replay because a completed intent frees its key).
      // #12956 W01 (wave map C1): never for a Record-only proposal (task
      // context is refused alongside wispAssessment, so this is belt and braces).
      if (taskContext && !recordOnly) {
        const [taskRow] = await db
          .select({ revision: aiOperatorTasks.revision })
          .from(aiOperatorTasks)
          .where(and(eq(aiOperatorTasks.id, taskContext.taskId), eq(aiOperatorTasks.orgId, orgId)))
          .limit(1);
        if (!taskRow) {
          throw new ActionIntentError(
            `AI Operator task ${taskContext.taskId} not found in org ${orgId}`,
            'task_context_invalid',
          );
        }
        await reserveOperation(db, {
          orgId,
          taskId: taskContext.taskId,
          taskStepKey: taskContext.taskStepKey,
          operationKey: taskContext.operationKey,
          attemptOrdinal: taskContext.attemptOrdinal,
          intentId: inserted.id,
          originatingRunId: agentRun?.id ?? null,
          argumentDigest,
          planRevision: taskRow.revision,
        });
      }

      let approvalRequestIds: string[] = [];
      let requesterApprovalRequestId: string | null = null;
      let fanOutUserIds: string[] = [];
      let finalIntent: ActionIntent = inserted;

      // P2-4 Task A3 (#4191): a granted ticket-autonomy decision skips the
      // human fan-out entirely, same as the (not-yet-reachable-here)
      // policy-authorized case would — no approval_requests rows, no
      // approver notification.
      // #12956 W01 (wave map C1): a Record-only proposal is closed at insert:
      // no approval_requests row and no notification. Skipped here.
      if (!recordOnly && !autonomyGranted && !scriptLaneGranted && !planGranted && decisionState === 'human_required') {
        ({ approvalRequestIds, requesterApprovalRequestId, fanOutUserIds, finalIntent } =
          await runHumanFanout({
            db,
            inserted,
            toolName: input.toolName,
            actionArguments: input.input,
            argumentDigest,
            requestingClientLabel,
            targetSummary,
            actionLabel,
            riskTier,
            impactSummary,
            expiresAt,
            agentRun,
            flowRunId: flowRunFacts?.runId ?? null,
            approvalScope,
            eligibleApprovers,
            agentEligibleApprovers,
            requesterEligible,
            requesterId,
            governanceDiagnostics,
          }));
      }

      // Outbox insert is unconditional — unchanged regardless of
      // decisionState (PR-B pointer: intentReleaseWorker.ts's intent_created
      // no-op branch is where a policy-authorized intent's outbox row is
      // eventually consumed differently; not touched in this PR).
      // Skipped for a Record-only proposal: a closed proposal has no
      // intent_outbox row at all (wave map C1).
      if (!recordOnly) {
        await db.insert(intentOutbox).values({
          intentId: inserted.id,
          eventType: 'intent_created',
          // Ids only, no argument content (spec §3.2).
          payload: { intentId: inserted.id, orgId },
        });
      }

      // P2-4 Task A3 (#4191): a granted ticket-autonomy decision ALSO
      // enqueues the SAME durable release job the human-approve path
      // enqueues (`decideApprovalRequest.ts`) / policy-decide's own
      // authorize transaction enqueues (`policyDecide.ts`'s
      // `runAuthorizeTransaction`) — reused verbatim so crash-recovery
      // replays it: `intentReleaseWorker.ts`'s `intent_approved` branch
      // releases this intent regardless of `decidedVia`, unmodified by this
      // task. The `intent_created` row above is a SECOND, independent
      // recovery path for the same release (see that worker's
      // `data.eventType === 'intent_created'` branch, widened by this task
      // to release directly for a `decidedVia: 'ticket_autonomy'` row
      // instead of calling `attemptPolicyDecision`) — a backstop in case
      // this row's own publish is ever the one that gets stuck.
      // W04 (#5612): a script-lane grant publishes the same durable release
      // job. The proposal was already claimed for this intent by the CAS
      // above (`consumeProposalForIntent`), which throws — rolling this whole
      // transaction back — on a lost race, so an approved lane intent can
      // never commit without owning its proposal.
      // #12956 W01 (wave map C1): never for a Record-only proposal (no grant
      // above can be on for it; explicit so a future grant cannot reach it).
      if (!recordOnly && (autonomyGranted || scriptLaneGranted || planGranted)) {
        await db.insert(intentOutbox).values({
          intentId: inserted.id,
          eventType: 'intent_approved',
          payload: { intentId: inserted.id, orgId },
        });
      }

      return {
        intent: finalIntent,
        approvalRequestIds,
        requesterApprovalRequestId,
        fanOutUserIds,
        isNew: true,
        effectDigestOutcome,
      };
    });
  } catch (err) {
    // One transaction ⇒ any throw already rolled the intent insert back with
    // the fan-out/outbox; there is no committed row to mark 'failed' (the
    // pre-collapse best-effort transitionIntent(...,'failed') is gone with the
    // split). Preserve a deliberate ActionIntentError (e.g. the idempotency_race
    // edge) verbatim so its distinct code survives; wrap anything else (a real
    // DB/RLS fault in the insert, fan-out, or outbox) as fanout_failed so the
    // caller (chat SDK / MCP) sees a real failure, never a false success.
    if (err instanceof ActionIntentError) throw err;
    // #5205 W04: the sequential-replay guard tripping is a DELIBERATE refusal,
    // not a fault — surface it with its own code so the coordinator can tell
    // "this operation already happened" from "the database broke".
    if (err instanceof OperationReplayError) {
      throw new ActionIntentError(err.message, 'operation_replay');
    }
    // An unpinnable proposal is a deliberate refusal, not a database fault.
    // Wrapping it as `fanout_failed` would tell the operator the outbox broke.
    if (err instanceof EffectDigestUnresolvableError) {
      throw new ActionIntentError(err.message, 'effect_digest_unresolvable');
    }
    // #12956 W01: two inserts of the same Wisp proposal raced past the arbiter
    // and the loser hit the live index (see the insert above). A fault, not a
    // broken outbox: the winner's row stands and the loser stores nothing.
    if (wispAssessment && isPgUniqueViolation(err, 'action_intents_org_idem_uniq')) {
      throw new ActionIntentError('A concurrent writer stored this proposal first', 'idempotency_race');
    }
    console.error('[intentService] action intent creation transaction failed (rolled back):', err);
    throw new ActionIntentError(
      'Failed to create action intent (approval fan-out / outbox)',
      'fanout_failed',
    );
  }

  // A replay returns the existing snapshot without push/audit (both gated on
  // isNew below); the final `return toSnapshot(...)` covers it identically to
  // the new-intent path.

  // Wave 5 Part B (#3827): a freshly `'unattempted'` intent has no fan-out to
  // notify (runHumanFanout above was skipped entirely) — instead, kick off
  // the policy-decide attempt AFTER the creation transaction has committed
  // (never inside it: the attempt does its own DB work under its own
  // transaction). Fire-and-forget by design (see triggerPolicyDecisionAttempt's
  // doc comment) — the caller (chat SDK / MCP / agent run loop) gets back the
  // `pending_approval` snapshot exactly as it always did; the attempt's
  // outcome surfaces later via the intent's own state, not this call's return
  // value.
  // The second, belt-and-braces gate. Before #4442 W04 this was a blanket
  // `!input.scope`, mirroring the creation gate's blanket refusal of every
  // scoped intent. W04 narrows BOTH in the same shape: an unscoped intent is
  // unchanged, and a scoped one is only kicked off when the same act
  // conditions `resolvePolicyDecisionState` applied still hold here. It is
  // deliberately not deleted — it is cheap, and the failure it guards against
  // is a sweep proposal auto-executing.
  const scopedAttemptAllowed = !input.scope || (
    sweepActEnabled()
    && trigger?.kind === 'sweep_finding'
    && input.sweepAct?.scheduleActMode === true
    && input.sweepAct.argumentsMatchSubject === true
  );
  // #12956 W01 (wave map C1): never for a Wisp proposal. Its rows are stamped
  // human_required above, so the state check alone already excludes them; the
  // explicit guard keeps a Record-only row (and every W01 card) out of policy
  // decide even if that stamping changes.
  if (creation.isNew && !wispAssessment && scopedAttemptAllowed && creation.intent.policyDecisionState === 'unattempted') {
    triggerPolicyDecisionAttempt(creation.intent.id);
  }

  // Best-effort push AFTER the creation transaction commits (#1105) — never
  // hold a DB transaction open across the push network round-trip. Token
  // reads happen inside a fresh context per approver; the sends happen after.
  // Supervised HUMAN intents never push: the sole row belongs to the
  // requester themselves, who is already looking at the chat/MCP response
  // that created it. Agent intents notify at EVERY scope (wave 3b): the
  // proposal is headless — nobody is watching a chat pane, so without this
  // widened gate a supervised agent proposal would notify NOBODY (gap 4).
  // An `'unattempted'` intent has empty approvalRequestIds/fanOutUserIds
  // (fan-out was skipped), so this loop naturally no-ops for it without any
  // extra gating — see notifyFannedOutApprovers.
  if (
    creation.isNew &&
    creation.intent.status === 'pending_approval' &&
    (creation.intent.approvalScope === 'four_eyes' || creation.intent.source === 'ai_agent'
      // Tool catalog W04 (#5219): a parked flow step is headless too.
      || creation.intent.source === 'flow'
      // B-W04 (#6158, D-B28): an MCP-origin intent is headless too — nobody
      // is watching a chat pane — so a supervised one notifies its requester.
      || isMcpOriginIntent(creation.intent))
  ) {
    await notifyFannedOutApprovers({
      orgId,
      intentId: creation.intent.id,
      approvalRequestIds: creation.approvalRequestIds,
      fanOutUserIds: creation.fanOutUserIds,
      requestingClientLabel,
      targetSummary,
      actionLabel,
      dbContext,
    });
  }

  // An intent that SHOULD have been pinned but wasn't (a resolver exists for
  // this tool/action, but the id argument was missing or the target row was
  // absent/soft-deleted) is indistinguishable from "no resolver at all" once
  // it hits the column — all three store NULL, and both release paths read
  // NULL as "nothing to check". Emitting the reason here is the only thing
  // that makes those two silent cases countable and alertable; without it, a
  // surface that quietly stopped being pinnable leaves no trace anywhere.
  // Gated on isNew: a replay recomputes the same outcome for a row that
  // already emitted this once.
  // Agent creations are audited as the AGENT (actorType 'ai_agent', no
  // actorId — the synthetic user id must never masquerade as a person),
  // carrying the agent/run ids in details (gap 13).
  // Tool catalog W04 (#5219): a flow creation is system-driven — never
  // attributed to the flow's synthetic user id; the run is in the details.
  const auditActor = agentRun
    ? { actorType: 'ai_agent' as const }
    : flowRunFacts
      ? {}
      : { actorId: requesterId };
  const agentAuditDetails = {
    ...(agentRun && agentRow ? { agentId: agentRow.id, agentRunId: agentRun.id } : {}),
    ...(flowRunFacts
      ? { flowId: flowRunFacts.flowId, flowRunId: flowRunFacts.runId, flowStepId: flowRunFacts.step.stepId }
      : {}),
    ...(trigger ? {
      triggerKind: trigger.kind,
      triggerRefId: trigger.refId ?? null,
      triggerKey: trigger.key ?? null,
    } : {}),
  };

  if (creation.isNew && creation.effectDigestOutcome.kind === 'unresolved') {
    recordActionIntentEvent({
      orgId,
      intentId: creation.intent.id,
      actionName: input.toolName,
      argumentDigest,
      source: input.source,
      outcome: 'effect_digest_unpinned',
      ...auditActor,
      details: {
        reason: creation.effectDigestOutcome.reason,
        approvalScope,
        ...agentAuditDetails,
      },
    });
  }

  if (creation.isNew) {
    const cancelledForNoApprovers = creation.intent.status === 'cancelled';
    recordActionIntentEvent({
      orgId,
      intentId: creation.intent.id,
      actionName: input.toolName,
      argumentDigest,
      source: input.source,
      outcome: cancelledForNoApprovers ? 'cancelled' : 'created',
      ...auditActor,
      details: cancelledForNoApprovers
        ? {
          errorCode: creation.intent.errorCode ?? 'no_eligible_approvers',
          // Review finding #1: carry WHY the fan-out came up empty into the
          // audit trail, not just a bare errorCode — an operator (or a
          // future incident) needs to tell "nobody holds approvals:decide"
          // apart from "several people do, all site-restricted".
          ...(governanceDiagnostics ? { governanceDiagnostics } : {}),
          ...agentAuditDetails,
        }
        : {
          approverCount: creation.approvalRequestIds.length,
          // Gated on four_eyes: supervised intents always have exactly one
          // fan-out row owned by the requester (the short-circuit at line
          // ~530), but that is the *normal* supervised shape, not a
          // four_eyes sole-operator L3 self-approval — `soleOperator: true`
          // must keep meaning the latter, or it pollutes the sole-operator
          // audit signal with every supervised creation.
          soleOperator:
            approvalScope === 'four_eyes' &&
            creation.fanOutUserIds.length === 1 &&
            creation.fanOutUserIds[0] === requesterId,
          ...agentAuditDetails,
        },
    });
  }

  // AI script authoring W04 (#5612), spec §4.6: `ai.script.unattended_run`
  // at approval. After the creation transaction committed (audit writes run
  // outside the caller's transaction, auditService.ts) — fire-and-forget with
  // createAuditLogAsync's in-process retry queue: the intent already
  // committed, and a transient audit fault must not undo an approved run.
  if (creation.isNew && creation.intent.decidedVia === 'script_reviewer') {
    const evidence = creation.intent.scriptReviewerEvidence as ScriptReviewerEvidence | null;
    void createAuditLogAsync({
      trigger,
      orgId,
      actorType: agentRun ? 'ai_agent' : 'system',
      actorId: agentRun?.agentId ?? requesterId ?? 'ai-script-lane',
      action: 'ai.script.unattended_run',
      resourceType: 'action_intent',
      resourceId: creation.intent.id,
      details: {
        proposalId: evidence?.proposalId ?? null,
        reviewId: evidence?.reviewId ?? null,
        touchClasses: evidence?.touchClasses ?? null,
        policySnapshot: evidence?.policySnapshot ?? null,
        checkpointRequired: evidence?.checkpointRequired ?? null,
        origin: agentRun ? 'agent' : 'chat',
      },
      result: 'success',
      initiatedBy: 'ai',
    });
  }

  return {
    ...toSnapshot(creation.intent, creation.approvalRequestIds, creation.requesterApprovalRequestId, creation.fanOutUserIds),
    replayed: !creation.isNew,
    ...(creation.effectGuardedBy ? { effectGuardedBy: creation.effectGuardedBy } : {}),
  };
}

// ---------------------------------------------------------------------------
// runDeferredHumanFanout — the human-fallback degrade path (wave 5 Part B, #3827)
// ---------------------------------------------------------------------------

/** The intent tier → approval-row riskTier mapping, shared by
 *  createActionIntent (a live `GuardrailCheck.tier`) and the snapshot below (a
 *  persisted `action_intents.risk_tier`). Exported so the route-parity
 *  contract (aiToolMfaGate.routeParity.contract.test.ts) pins the tier the
 *  approve-side session-MFA gate actually sees, not a copy of the formula. */
export function riskTierLabel(tier: number): 'medium' | 'high' | 'critical' {
  return tier >= 4 ? 'critical' : tier >= 3 ? 'high' : 'medium';
}

/**
 * The `unattempted → human_required` degrade path (wave 5 Part B, #3827):
 * `attemptPolicyDecision` (policyDecide.ts) calls this for every DETERMINISTIC
 * reason a policy decision cannot authorize an intent (key not registry-
 * decidable, not agent-authorized, guardrail/kill denial, caps exhausted, or
 * the intent expired before an attempt landed). It re-derives the SAME
 * approver pool and produces the SAME approval_requests rows + notifications
 * `runHumanFanout` would have produced at creation time, had the stub (or a
 * flag-off `resolvePolicyDecisionState`) sent this intent straight to
 * `'human_required'` in the first place — the agent's proposal still gets a
 * human decision, just a turn late.
 *
 * CAS-guarded (`policyDecisionState: 'unattempted' -> 'human_required'`,
 * inside the SAME transaction as the fan-out) against double-attempt: the
 * post-commit fire-and-forget trigger and the outbox `intent_created`
 * recovery branch can both reach this for the same intent. Whichever call
 * wins the CAS performs the fan-out; the loser's `db.update(...).returning()`
 * comes back empty and this function returns having written nothing and
 * notified nobody — exactly the "no double-fanout" property the plan's
 * design-authority section requires.
 *
 * No-op (silently) when the intent no longer exists, is not agent-originated,
 * or the CAS is lost — every one of those is "someone/something else already
 * has this intent," never a caller error to surface.
 */
export async function runDeferredHumanFanout(intentId: string): Promise<void> {
  // Pre-transaction reads (system-scoped; released before opening the write
  // transaction below — #1105): the intent + its run, so the eligible-approver
  // resolvers (which manage their own system contexts and must NOT be called
  // from inside a held transaction) can run first, exactly like
  // createActionIntent itself does.
  const loaded = await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const [intent] = await db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1);
      if (!intent || !intent.requestingAgentRunId) return null;
      const [run] = await db
        .select({
          id: aiAgentRuns.id,
          agentId: aiAgentRuns.agentId,
          orgId: aiAgentRuns.orgId,
          deviceId: aiAgentRuns.deviceId,
        })
        .from(aiAgentRuns)
        .where(eq(aiAgentRuns.id, intent.requestingAgentRunId))
        .limit(1);
      if (!run || run.orgId !== intent.orgId) return null;
      // #5106: resolve the intent's target device's hostname (if any) here,
      // under the same system-scoped read as run/agent above, so the two
      // buildActionLabel calls below can turn "on device <id>..." into
      // "on <hostname>" the same way createActionIntent's own call site does.
      const targetDeviceId = effectiveTargetDeviceId(resolveIntentTargetDevice(intent, run));
      let deviceHostname: string | null = null;
      if (targetDeviceId) {
        const [device] = await db
          .select({ hostname: devices.hostname, displayName: devices.displayName })
          .from(devices)
          .where(eq(devices.id, targetDeviceId))
          .limit(1);
        deviceHostname = device ? (device.displayName ?? device.hostname) : null;
      }
      return { intent, run, deviceHostname };
    }),
  );
  if (!loaded) return;
  const { intent, run, deviceHostname } = loaded;

  let targetScope: IntentTargetScope;
  try {
    // P2-2: same resolver as the creation fan-out — a scoped intent's
    // approvers are the humans who can reach the SCOPED device, and the run's
    // own device (null for a sweep) is never consulted. A tombstoned scope
    // collapses to `deviceId: null`, which falls through to the fail-closed
    // 'indirect' rule below exactly like an unresolvable device does.
    targetScope = await resolveIntentTargetScope(
      intent.actionName,
      intent.arguments as Record<string, unknown>,
      { deviceId: effectiveTargetDeviceId(resolveIntentTargetDevice(intent, run)) },
      intent.orgId,
    );
  } catch {
    // A cited device that no longer exists (deleted/moved since the intent
    // was proposed): fail closed to the same 'indirect' rule
    // resolveIntentTargetScope itself uses for an unresolvable target — only
    // site-unrestricted approvers qualify, never "nobody at all can decide."
    targetScope = { kind: 'indirect' };
  }

  const agentEligibleApprovers = await resolveAgentIntentApprovers({
    orgId: intent.orgId,
    toolName: intent.actionName,
    input: intent.arguments as Record<string, unknown>,
    targetScope,
  });

  // `deviceId` here is inert for targeting — AgentRunRef carries it, but the
  // fan-out reads only `agentRun.id` (and its truthiness). The TARGET device
  // was resolved above, through resolveIntentTargetDevice.
  // #5205 W04: the deferred fan-out never re-derives task context (it acts on
  // an already-created intent), so the linkage is carried as null here — the
  // fan-out reads only `agentRun.id`.
  const agentRun: AgentRunRef = {
    id: run.id,
    agentId: run.agentId,
    orgId: run.orgId,
    deviceId: run.deviceId,
    taskId: null,
    taskStepKey: null,
  };

  const fanoutResult = await withSystemDbAccessContext(async (): Promise<HumanFanoutResult | null> => {
    // The CAS: only the caller that actually flips unattempted -> human_required
    // gets to fan out. `.returning()` empty means a concurrent caller already
    // won (or the intent moved on some other way) — this transaction commits
    // having written nothing.
    const [updated] = await db
      .update(actionIntents)
      .set({ policyDecisionState: 'human_required' })
      // #12956 W01 (wave map C1, status-path rows 5-6): the status predicate
      // is load-bearing. With the policy-decide flag off, attemptPolicyDecision
      // degrades BEFORE it reads the status, so without it an intent that
      // went terminal while still 'unattempted' (cancelled, expired) would win
      // this CAS: its approvers would get cards for a dead intent, and with no
      // approver runHumanFanout's no-approver branch would rewrite its status
      // and error_code and publish intent_cancelled. A lost CAS returns null
      // below and writes nothing else.
      .where(and(
        eq(actionIntents.id, intentId),
        eq(actionIntents.policyDecisionState, 'unattempted'),
        eq(actionIntents.status, 'pending_approval'),
      ))
      .returning();
    if (!updated) return null;

    return runHumanFanout({
      db,
      inserted: updated,
      toolName: updated.actionName,
      actionArguments: updated.arguments as Record<string, unknown>,
      argumentDigest: updated.argumentDigest,
      requestingClientLabel: updated.requestingClientLabel ?? 'AI Agent',
      targetSummary: updated.targetSummary,
      // The guardrail description is not persisted on the intent, so the
      // deferred path rebuilds a label from the tool + arguments.
      actionLabel: buildActionLabel({
        toolName: updated.actionName,
        input: updated.arguments as Record<string, unknown>,
        deviceHostname,
      }),
      riskTier: riskTierLabel(updated.riskTier),
      impactSummary: updated.impactSummary,
      // The SAME deadline creation stamped — not a freshly recomputed one; a
      // punted-to-human intent keeps whatever approval window it always had,
      // it does not get a new one for having been attempted first.
      expiresAt: updated.approvalExpiresAt ?? updated.expiresAt,
      agentRun,
      // Policy-decide only ever attempts agent intents; never a flow intent.
      flowRunId: null,
      approvalScope: updated.approvalScope,
      // resolvePolicyDecisionState only ever admits approvalScope ===
      // 'supervised' into 'unattempted' — the four_eyes pool is structurally
      // unreachable here, but threaded through (empty) so runHumanFanout's
      // signature doesn't need a narrower agent-only variant.
      eligibleApprovers: [],
      agentEligibleApprovers,
      requesterEligible: false,
      // Agent-originated intents are requester-less by construction
      // (requestedByUserId is NULL) — runHumanFanout's `agentRun` branch
      // never reads this value, but the field is non-optional on
      // HumanFanoutArgs so a placeholder is threaded through rather than
      // widening that type for one caller.
      requesterId: '',
    });
  });
  if (!fanoutResult) return;

  if (fanoutResult.finalIntent.status === 'cancelled') {
    // Same audit shape as createActionIntent's own no-eligible-approver
    // branch — this IS that branch, reached a turn later.
    recordActionIntentEvent({
      orgId: intent.orgId,
      intentId: intent.id,
      actionName: intent.actionName,
      argumentDigest: intent.argumentDigest,
      source: intent.source,
      outcome: 'cancelled',
      actorType: 'ai_agent',
      details: {
        errorCode: fanoutResult.finalIntent.errorCode ?? 'no_eligible_approvers',
        agentId: run.agentId,
        agentRunId: run.id,
      },
    });
    return;
  }

  await notifyFannedOutApprovers({
    orgId: intent.orgId,
    intentId: intent.id,
    approvalRequestIds: fanoutResult.approvalRequestIds,
    fanOutUserIds: fanoutResult.fanOutUserIds,
    requestingClientLabel: intent.requestingClientLabel ?? 'AI Agent',
    targetSummary: intent.targetSummary,
    actionLabel: buildActionLabel({
      toolName: intent.actionName,
      input: intent.arguments as Record<string, unknown>,
      deviceHostname,
    }),
    dbContext: { scope: 'organization', orgId: intent.orgId, accessibleOrgIds: [intent.orgId], userId: null },
  });
}

// ---------------------------------------------------------------------------
// getActionIntent
// ---------------------------------------------------------------------------

export async function getActionIntent(auth: AuthContext, intentId: string): Promise<ActionIntentSnapshot | null> {
  const dbContext = dbAccessContextFromAuth(auth);
  return withDbAccessContext(dbContext, async () => {
    const [intent] = await db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1);
    if (!intent) return null;
    const approvalRows = await db
      .select({ id: approvalRequests.id, userId: approvalRequests.userId })
      .from(approvalRequests)
      .where(eq(approvalRequests.intentId, intent.id));
    // Caller-derived, matching the sibling derivation in the idempotent-replay
    // path (`r.userId === requesterId`). The field's contract is "the approval
    // row YOU may self-approve", so it must key on the caller — keying on
    // intent.requestedByUserId would hand an approver looking at somebody
    // else's intent a row id that is not theirs to decide.
    const callerId = auth.user.id;
    return toSnapshot(
      intent,
      approvalRows.map((r) => r.id),
      approvalRows.find((r) => r.userId === callerId)?.id ?? null,
    );
  });
}

// ---------------------------------------------------------------------------
// cancelActionIntent
// ---------------------------------------------------------------------------

export interface CancelActionIntentResult {
  /** True only when the intent itself moved to `cancelled`. */
  ok: boolean;
  status: ActionIntentStatus;
  /**
   * #5205 W04 (#5209), spec §7.3. True when the intent is a task-linked one
   * that had already reached `executing`: the cancellation request was RECORDED
   * on the operation row (`cancel_requested_at`) and the effect is still in
   * flight. `ok` stays false because the intent did not move — every existing
   * caller therefore keeps reading this as "not cancelled", which is the honest
   * answer — but a task-aware caller can now say "in flight, will be
   * reconciled" instead of the silent no-op this returned before. Cancellation
   * is not rollback; an already-dispatched device command may still finish, and
   * §7.3 forbids ever displaying "nothing happened" when a change may still
   * land.
   */
  inFlight?: boolean;
}

export async function cancelActionIntent(
  auth: AuthContext,
  intentId: string,
): Promise<CancelActionIntentResult> {
  const dbContext = dbAccessContextFromAuth(auth);
  const intent = await withDbAccessContext(dbContext, async () => {
    const [row] = await db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1);
    return row ?? null;
  });
  if (!intent) {
    throw new ActionIntentNotFoundError(intentId);
  }

  // Requester-or-approver only (spec §6.2). For an agent-originated intent
  // requestedByUserId is NULL, so this deliberately collapses to "any
  // approvals:decide holder in the org" — a human can dismiss an agent
  // proposal without approving it (owner decision 2026-08-23, wave 3b).
  const isRequester = intent.requestedByUserId === auth.user.id;
  let isApprover = false;
  if (!isRequester) {
    const perms = await getUserPermissions(auth.user.id, { orgId: intent.orgId });
    isApprover = !!perms && userCanDecideApprovals(perms);
  }
  if (!isRequester && !isApprover) {
    throw new ActionIntentAuthorizationError(`Not authorized to cancel action intent ${intentId}`);
  }

  // Inlined rather than reusing `transitionIntent` (the shared CAS primitive
  // below): cancel is the only caller that needs an outbox row written
  // atomically with the CAS, and `transitionIntent` is shared by
  // intentReleaseWorker.ts / aiAgentSdk.ts release paths that don't. Same
  // predicate transitionIntent would apply for this call
  // (`from: ['pending_approval', 'approved']`, `to: 'cancelled'`, no deadline
  // fold), just with the outbox write folded into the same
  // withSystemDbAccessContext transaction (#4798) — without this, a
  // requester already told "approved and is now running" was never told a
  // subsequent cancel happened, because intentReleaseWorker.ts's outbox
  // consumer never saw an event for it.
  const taskLinked = isTaskLinkedIntent(intent);
  let ok: boolean;
  let inFlight = false;
  try {
    ok = await withSystemDbAccessContext(async () => {
      // LOCK ORDER — operation BEFORE intent, matching
      // `claimTaskLinkedIntentForDispatch` (services/aiOperator/dispatchClaim.ts,
      // which takes task -> operation -> intent). Without this line the cancel
      // path would take intent -> operation and the two would form an AB-BA
      // cycle on {operation, intent}: a human cancelling while a release worker
      // claims the same still-`approved` intent would deadlock, and Postgres
      // would abort one side with 40P01. Read-only on its own; it exists purely
      // to order the locks.
      if (taskLinked) {
        await db
          .select({ id: aiOperatorOperations.id })
          .from(aiOperatorOperations)
          .where(eq(aiOperatorOperations.intentId, intentId))
          .for('update')
          .limit(1);
      }
      const rows = await db
        .update(actionIntents)
        .set({ status: 'cancelled' })
        .where(and(eq(actionIntents.id, intentId), inArray(actionIntents.status, ['pending_approval', 'approved'])))
        .returning({ id: actionIntents.id });
      if (rows.length === 0) {
        // #5205 W04 (#5209): the CAS above covers `pending_approval` and
        // `approved` only, and that stays true — an `executing` intent must NOT
        // be flipped to `cancelled`, because the effect it dispatched may still
        // land and §7.3 forbids claiming nothing happened. For a TASK-LINKED
        // intent the request is instead recorded on the operation row, in this
        // same transaction, so the coordinator can fence further admissions and
        // reconcile the in-flight command. Re-read the status inside the
        // transaction rather than trusting the pre-CAS snapshot: the intent may
        // have moved from `approved` to `executing` between the two.
        if (!taskLinked) return false;
        const [live] = await db
          .select({ status: actionIntents.status })
          .from(actionIntents)
          .where(eq(actionIntents.id, intentId))
          .limit(1);
        if (live?.status !== 'executing') return false;
        await markOperationCancelRequested(db, intentId);
        inFlight = true;
        return false;
      }
      // Nothing was ever dispatched for a pending/approved intent, so its
      // operation is terminally `cancelled` — distinct from `abandoned`, which
      // is a leaked reservation. The reconciler's "terminal task with an
      // unsettled operation" scan needs to tell the two apart.
      if (taskLinked) {
        await markOperationCancelled(db, intentId);
      }
      // #5205 W05 (#5210): same intentOutbox row this always wrote, plus (when
      // task-linked) the task_outbox leg — `intent.taskId` is read from the
      // pre-transaction snapshot, which is safe since task linkage is
      // immutable.
      await publishIntentTerminalOutbox(
        db,
        { id: intentId, orgId: intent.orgId, taskId: intent.taskId, requestingFlowRunId: intent.requestingFlowRunId ?? null },
        'intent_cancelled',
      );
      return true;
    });
  } catch (err) {
    // Same posture as createActionIntent's transaction catch: the CAS and
    // the outbox insert share one Postgres transaction (both run through the
    // same withSystemDbAccessContext callback), so a thrown insert rolls the
    // status flip back too — there is no committed 'cancelled' row with a
    // missing outbox event to reconcile. Logged and re-thrown as a typed,
    // retryable error rather than a bare exception so a caller (once wired
    // to a route) sees a real failure, never a false success.
    console.error('[intentService] cancel action intent transaction failed (rolled back):', err);
    throw new ActionIntentError(
      `Failed to cancel action intent ${intentId} (CAS / outbox)`,
      'cancel_failed',
    );
  }
  if (ok) {
    return { ok: true, status: 'cancelled' };
  }

  const current = await withDbAccessContext(dbContext, async () => {
    const [row] = await db.select({ status: actionIntents.status }).from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1);
    return row?.status ?? intent.status;
  });
  return { ok: false, status: current, ...(inFlight ? { inFlight: true } : {}) };
}

// ---------------------------------------------------------------------------
// transitionIntent — the CAS primitive (spec §3.4)
// ---------------------------------------------------------------------------

/**
 * Which deadline column governs an intent in a given status. A tier-3 intent
 * lives under TWO successive deadlines and they are not interchangeable:
 *
 *  - `pending_approval` is bounded by `approval_expires_at` — how long a human
 *    has to decide.
 *  - `approved` / `executing` are bounded by `release_by` — the fixed
 *    RELEASE_LEASE_MS lease stamped at approval time. `approval_expires_at`
 *    stops applying the moment an intent is approved (the "59:59 trap" —
 *    jobs/intentExpiryReaper.ts's header).
 *
 * Terminal statuses have no live deadline at all, which is why they are absent
 * here rather than mapped to something arbitrary: asking for an expiry check
 * on a terminal `from` list is a caller bug, and transitionIntent throws.
 */
export type IntentDeadlinePhase = 'approval' | 'release';

const DEADLINE_PHASE_BY_STATUS: Partial<Record<ActionIntentStatus, IntentDeadlinePhase>> = {
  pending_approval: 'approval',
  approved: 'release',
  executing: 'release',
};

/**
 * `UPDATE ... WHERE id = $1 AND status IN (...from)`. Zero rows affected
 * (lost race / already-terminal / wrong starting state) returns `false`,
 * never throws — callers re-read on a lost race. Runs under system scope so
 * it works regardless of the caller's ambient context (decide handler,
 * release worker, reaper); `withDbAccessContext` no-ops into an ALREADY
 * active caller context rather than re-scoping it, which is fine here since
 * `breeze_has_org_access` also authorizes system scope.
 *
 * `opts.requireNotExpired` names WHICH deadline to fold into the CAS. It used
 * to be a plain `boolean` that unconditionally applied the RELEASE deadline
 * regardless of the `from` status — correct only by the accident that both
 * callers pass `from: 'approved'`. A caller passing `from: 'pending_approval'`
 * would have silently checked the wrong column. `true` is still accepted as a
 * deprecated alias for `'release'` so the two call sites in files owned
 * elsewhere (jobs/intentReleaseWorker.ts, services/aiAgentSdk.ts) keep
 * compiling; both should move to `'release'`.
 *
 * Misuse is rejected loudly: the requested phase must be the phase EVERY
 * status in `from` lives under. A mixed-phase list (e.g.
 * `['pending_approval','approved']`) has no single correct deadline column and
 * throws rather than picking one.
 */
export async function transitionIntent(
  intentId: string,
  from: ActionIntentStatus | ActionIntentStatus[],
  to: ActionIntentStatus,
  patch?: ActionIntentTransitionPatch,
  opts?: { requireNotExpired?: IntentDeadlinePhase | boolean },
): Promise<boolean> {
  const fromList = Array.isArray(from) ? from : [from];

  // Resolve + validate BEFORE opening the DB context so a caller bug throws
  // without ever taking a pooled connection.
  let deadlineCondition: ReturnType<typeof sql> | null = null;
  if (opts?.requireNotExpired) {
    const requested: IntentDeadlinePhase =
      opts.requireNotExpired === true ? 'release' : opts.requireNotExpired;
    const fromPhases = new Set(fromList.map((status) => DEADLINE_PHASE_BY_STATUS[status]));
    if (fromPhases.size !== 1 || !fromPhases.has(requested)) {
      throw new ActionIntentError(
        `requireNotExpired: '${requested}' is not the deadline phase governing from-status(es) ` +
          `[${fromList.join(', ')}] — pending_approval is bounded by approval_expires_at, ` +
          `approved/executing by release_by, and terminal statuses by neither`,
        'invalid_deadline_phase',
      );
    }
    // Folds the deadline into the CAS predicate so a claim is atomic with the
    // intent still being live. Without it, an intent approved just before its
    // deadline could be claimed approved -> executing in the window before the
    // 30s expiry reaper terminalizes it, executing an action whose
    // authorization window has already closed. Uses the DB clock (now())
    // rather than a JS timestamp so the comparison is against the same clock
    // that stamped the deadline.
    //
    // Both branches keep their COALESCE fallback to `expires_at` on purpose:
    // that is the rolling-upgrade mechanism for rows written by an older
    // instance that only ever populated `expires_at` (release_by /
    // approval_expires_at are both post-split columns). Do not remove it.
    deadlineCondition =
      requested === 'release'
        ? sql`COALESCE(${actionIntents.releaseBy}, ${actionIntents.expiresAt}) > now()`
        : sql`COALESCE(${actionIntents.approvalExpiresAt}, ${actionIntents.expiresAt}) > now()`;
  }

  const decided = await withSystemDbAccessContext(async () => {
    const conditions = [eq(actionIntents.id, intentId), inArray(actionIntents.status, fromList)];
    if (deadlineCondition) conditions.push(deadlineCondition);
    const rows = await db
      .update(actionIntents)
      .set({ status: to, ...patch })
      .where(and(...conditions))
      .returning({
        id: actionIntents.id,
        orgId: actionIntents.orgId,
        toolName: actionIntents.actionName,
        requestingAgentRunId: actionIntents.requestingAgentRunId,
      });
    const row = rows[0];
    if (!row) return null;
    // Wisp W05: the grant is reachable through the run that minted the intent
    // (action_intents carries no grant column). Only decision transitions
    // publish, so only they pay for the extra read.
    let grantId: string | null = null;
    if (DECISION_STATUSES.has(to) && row.requestingAgentRunId) {
      const [run] = await db
        .select({ grantId: aiAgentRuns.grantId })
        .from(aiAgentRuns)
        .where(eq(aiAgentRuns.id, row.requestingAgentRunId))
        .limit(1);
      grantId = run?.grantId ?? null;
    }
    return { row, grantId };
  });
  if (!decided) return false;

  // Wisp W05: `ai.intent.decided` wakes the triage engine. Published AFTER the
  // system block has returned (never inside an open DB context, #1105) and
  // never awaited: a bus outage must not fail or delay the CAS the caller won.
  if (DECISION_STATUSES.has(to)) {
    const { row, grantId } = decided;
    // publishEvent is `async`, so in production it only ever rejects; the
    // outer catch covers a non-async stand-in (test doubles) that throws.
    try {
      void publishEvent('ai.intent.decided', row.orgId, {
        intentId: row.id,
        orgId: row.orgId,
        toolName: row.toolName,
        decision: to,
        requestingAgentRunId: row.requestingAgentRunId ?? null,
        grantId,
      }, 'action-intents').catch(reportIntentDecidedPublishFailure);
    } catch (err) {
      reportIntentDecidedPublishFailure(err);
    }
  }
  return true;
}

/** A lost `ai.intent.decided` is a lost Wisp wake: report it, never fail the caller. */
function reportIntentDecidedPublishFailure(err: unknown): void {
  console.error('[actionIntents] ai.intent.decided publish failed', err instanceof Error ? err.message : err);
  captureException(err, undefined, { component: 'actionIntents', op: 'publish_intent_decided' });
}

/** Statuses that are decisions (not execution progress) — they emit `ai.intent.decided`. */
const DECISION_STATUSES: ReadonlySet<ActionIntentStatus> = new Set<ActionIntentStatus>([
  'approved', 'rejected', 'expired', 'cancelled',
]);

// ---------------------------------------------------------------------------
// waitForIntentDecision — chat SDK's blocking poll (spec §6.1)
// ---------------------------------------------------------------------------

/**
 * Mirrors `aiAgent.ts`'s `waitForApproval` poll/backoff loop (500ms initial
 * interval, ×1.5 backoff capped at 3s, abort-signal aware, system-scoped
 * reads) but polls `action_intents.status` instead of
 * `ai_tool_executions.status`, and returns the STATUS itself rather than a
 * boolean.
 *
 * Unlike `waitForApproval`, this function never writes anything — a timeout
 * simply returns the last-read status (almost always still
 * `pending_approval`) and leaves the intent row untouched. That is the whole
 * point of the durable design (spec §6.1): the caller (chat SDK) can give up
 * waiting without cancelling the intent, and an approver can still decide it
 * — and the release worker (`jobs/intentReleaseWorker.ts`) will execute it —
 * after this session has moved on or died.
 *
 * Returns as soon as the status leaves `pending_approval` (any of
 * approved/executing/completed/failed/rejected/expired/cancelled), so a
 * caller only needs to special-case `pending_approval` to detect "still
 * waiting" vs. "a decision (or a worker) already moved this."
 *
 * #12098: when the time runs out it reads the row once more before
 * returning. The last poll can be up to 3 s old by then, and a decision made
 * during that last sleep would otherwise come back as `pending_approval`. A
 * settled wait (`signal`) returns without that read: the caller asked it to
 * stop now. `pending_approval` is still not proof the intent is undecided
 * (a decision can land right after this read); a caller that is about to call
 * the intent expired must settle it with `closeOutUndecidedIntent`
 * (./intentExpiry.ts) first.
 */
export async function waitForIntentDecision(
  intentId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ActionIntentStatus> {
  const startTime = Date.now();
  let pollInterval = 500;
  let lastStatus: ActionIntentStatus = 'pending_approval';

  // One poll. `found: false` means the row is gone and the wait should stop
  // with what it last saw; a read error keeps the previous status.
  const poll = async (): Promise<{ found: boolean }> => {
    try {
      const [row] = await withSystemDbAccessContext(() =>
        db
          .select({ status: actionIntents.status })
          .from(actionIntents)
          .where(eq(actionIntents.id, intentId))
          .limit(1),
      );
      if (!row) return { found: false };
      lastStatus = row.status;
    } catch (err) {
      console.error(`[intentService] waitForIntentDecision poll error for intent ${intentId}:`, err);
    }
    return { found: true };
  };

  while (Date.now() - startTime < timeoutMs) {
    if (signal?.aborted) return lastStatus;
    if (!(await poll()).found) return lastStatus;
    if (lastStatus !== 'pending_approval') return lastStatus;

    await new Promise((resolve) => setTimeout(resolve, pollInterval));
    pollInterval = Math.min(pollInterval * 1.5, 3000);
  }

  // #12098: out of time. Read once more, so a decision made during the last
  // sleep is returned rather than reported as still pending.
  if (!signal?.aborted) await poll();
  return lastStatus;
}

// ============================================================================
// waitForIntentTerminalOutcome — the post-handoff read-back (#6022)
// ============================================================================

/**
 * Read an intent's TERMINAL outcome back, for a chat turn that handed the
 * action off to the durable release worker.
 *
 * Strictly an OBSERVER, and that is the whole safety argument: like
 * `waitForIntentDecision` it never writes, never releases, never retries and
 * never terminalizes. Giving up simply returns the last row it read (or `null`
 * if it never managed one), so the worker remains the sole owner of the
 * intent's lifecycle and the `approved -> executing` CAS stays the single
 * mutual-exclusion point.
 *
 * Why it exists: #5107's handoff told the model "approved and running, the
 * outcome is reported separately" and nothing ever reported it. When the
 * worker's execution failed — #6022's autoInstall guardrail refusal — the chat
 * kept saying "Approved · running" and the model narrated a success that never
 * happened. A guardrail refusal terminalizes in milliseconds, so a SHORT wait
 * converts the overwhelmingly common failure case into a truthful tool error
 * while leaving genuinely long-running work to time out honestly.
 *
 * Returns as soon as the status is terminal (see `TERMINAL_INTENT_STATUSES`),
 * with the `result`/`error_code` needed to describe it. `null` means "no
 * readable outcome" — NOT a failure; `describeIntentOutcome` maps it back to
 * "still running" precisely so a failed read can never be narrated as a failed
 * action.
 */
export async function waitForIntentTerminalOutcome(
  intentId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<IntentOutcomeSnapshot | null> {
  const startTime = Date.now();
  let pollInterval = 250;
  let last: IntentOutcomeSnapshot | null = null;

  // Always take one read, even on a zero/negative budget: a sibling wait may
  // have exhausted the shared approval budget, and the guardrail refusal this
  // exists to surface is already committed by then.
  for (;;) {
    if (signal?.aborted) return last;

    try {
      const [row] = await withSystemDbAccessContext(() =>
        db
          .select({
            status: actionIntents.status,
            errorCode: actionIntents.errorCode,
            result: actionIntents.result,
          })
          .from(actionIntents)
          .where(eq(actionIntents.id, intentId))
          .limit(1),
      );

      if (!row) return last;
      last = { status: row.status, errorCode: row.errorCode ?? null, result: row.result ?? null };
      if (isTerminalIntentStatus(last.status)) return last;
    } catch (err) {
      console.error(
        `[intentService] waitForIntentTerminalOutcome poll error for intent ${intentId}:`,
        err,
      );
    }

    const remaining = timeoutMs - (Date.now() - startTime);
    if (remaining <= 0) return last;

    await new Promise((resolve) => setTimeout(resolve, Math.min(pollInterval, remaining)));
    pollInterval = Math.min(pollInterval * 1.5, 1000);
  }
}
