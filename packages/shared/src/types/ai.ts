import type { TopologyAiExplanation } from './topologyAi';
import type { AiToolHandoffStatus } from '../utils/aiToolHandoff';
import type { OfferingOptions } from '../validators/aiModelOptions';
import type { AiTurnModel } from './aiModelChoices';

// ============================================
// AI Approval Modes
// ============================================

export type AiApprovalMode = 'per_step' | 'action_plan' | 'auto_approve' | 'hybrid_plan';

/**
 * Tier-3 approval scope — the SINGLE declaration of this union for the whole
 * repo (spec docs/superpowers/specs/ai-mcp/2026-08-05-tier3-supervised-four-eyes-split-design.md).
 *
 * `supervised` — the requester approves their own AI action with a plain click,
 * gated on their existing RBAC. `four_eyes` — a second `approvals:decide`
 * holder must decide, with a shorter deadline and a pinned argument digest.
 *
 * Everything that needs the union imports it from here rather than re-typing
 * the literals: `apps/api/src/db/schema/actionIntents.ts` (column + enum),
 * `apps/api/src/services/aiGuardrails.ts` (resolveApprovalScope +
 * GuardrailCheck), and the `approval_required` SSE event below. Because
 * TypeScript is structural, four independent `'supervised' | 'four_eyes'`
 * literals would let a third member be added to one of them and compile clean
 * everywhere else — the dual-map drift class this repo has been bitten by
 * before. The SQL `CHECK (approval_scope IN (...))` in
 * `apps/api/migrations/2026-08-14-intent-approval-scope-and-deadlines.sql` is
 * pinned to AI_APPROVAL_SCOPES by a test in
 * `apps/api/src/db/schema/actionIntents.test.ts`.
 *
 * Deliberately NOT exposed as a Zod schema: approvalScope is never
 * client-supplied — it is derived server-side by checkGuardrails at intent
 * creation. A validator here would wrongly imply callers may pass it.
 */
export const AI_APPROVAL_SCOPES = ['supervised', 'four_eyes'] as const;
export type AiApprovalScope = (typeof AI_APPROVAL_SCOPES)[number];

export interface ActionPlanStep {
  toolName: string;
  input: Record<string, unknown>;
  reasoning: string;
  status: 'pending' | 'executing' | 'completed' | 'failed' | 'skipped';
}

export interface ActionPlan {
  id: string;
  sessionId: string;
  status: 'pending' | 'approved' | 'rejected' | 'executing' | 'completed' | 'aborted';
  steps: ActionPlanStep[];
  currentStepIndex: number;
}

// ============================================
// AI Session & Message Types
// ============================================

export type AiSessionStatus = 'active' | 'closed' | 'expired';
export type AiMessageRole = 'user' | 'assistant' | 'system' | 'tool_use' | 'tool_result';
/**
 * `rejected`: the approval lifecycle ended without an approval (denied, expired,
 * wait ended). `refused`: the platform refused the call before it ran —
 * guardrail, RBAC, rate limit, input validation, ceiling (#10411).
 */
export type AiToolStatus = 'pending' | 'approved' | 'executing' | 'completed' | 'failed' | 'rejected' | 'refused';

export interface AiSession {
  id: string;
  orgId: string;
  userId: string;
  status: AiSessionStatus;
  title: string | null;
  model: string;
  contextSnapshot: AiPageContext | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostCents: number;
  turnCount: number;
  maxTurns: number;
  lastActivityAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface AiMessage {
  id: string;
  sessionId: string;
  role: AiMessageRole;
  content: string | null;
  contentBlocks: AiContentBlock[] | null;
  toolName: string | null;
  toolInput: Record<string, unknown> | null;
  toolOutput: Record<string, unknown> | null;
  toolUseId: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: Date;
}

export interface AiToolExecution {
  id: string;
  sessionId: string;
  messageId: string | null;
  toolName: string;
  toolInput: Record<string, unknown>;
  toolOutput: Record<string, unknown> | null;
  status: AiToolStatus;
  approvedBy: string | null;
  approvedAt: Date | null;
  commandId: string | null;
  durationMs: number | null;
  errorMessage: string | null;
  createdAt: Date;
  completedAt: Date | null;
}

// ============================================
// Content Block Types (mirrors Anthropic API)
// ============================================

export type AiContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };

// ============================================
// Page Context (injected from frontend)
// ============================================

export const AI_RECORD_KINDS = ['ticket', 'quote', 'invoice', 'contract', 'organization', 'site'] as const;
export type AiRecordKind = (typeof AI_RECORD_KINDS)[number];

/** IDs only. The server reads everything else. */
export interface AiRecordPageContext {
  type: 'record';
  kind: AiRecordKind;
  id: string;
  /** Client hint only; never authorization authority. */
  orgId?: string;
  /** Display label for the web badge only. */
  label?: string;
}

export type AiPageContext =
  // `orgId` is the org the device belongs to, supplied so the web client can
  // tell that an open chat session belongs to a different tenant than the page
  // it is now sitting on (#5684). It is a client-side hint only: the API never
  // authorizes on it — the session org is derived from the device row (#5593).
  // `displayName` is the web badge's label only (#11673): aiPageContextSchema
  // does not carry it, so the API strips it on parse and no prompt sees it.
  | { type: 'device'; id: string; hostname: string; displayName?: string; orgId?: string; os?: string; status?: string; ip?: string }
  | { type: 'alert'; id: string; title: string; severity?: string; deviceHostname?: string }
  | { type: 'dashboard'; orgName?: string; deviceCount?: number; alertCount?: number }
  | { type: 'custom'; label: string; data: Record<string, unknown> }
  // Topology M4 (#6000): IDs only. The server pins the session to `siteId`
  // after authorizing it; the client value is never authority afterwards.
  | AiTopologyPageContext
  | AiRecordPageContext;

export interface AiTopologyPageContext {
  type: 'topology';
  siteId: string;
  subject: { kind: 'node' | 'relationship'; id: string };
  view: 'overview' | 'physical' | 'logical';
  graphRevision: string;
}

export interface AiTicketDraft {
  subject: string;
  problemSummary: string;
  resolutionSummary: string;
  suggestedStatus: 'open' | 'resolved';
  suggestedTimeMinutes: number;
  elapsedMinutes: number;
  orgId: string;
  orgName: string | null;
  deviceId: string | null;
  deviceHostname: string | null;
}

// ============================================
// SSE Event Types
// ============================================

/**
 * Resolved run context for a script-launch approval (#4888).
 *
 * `effectiveRunAs` is what the run will actually execute as — the assistant's
 * override when it supplied one, otherwise the script's saved default. Null
 * only when the assistant chose nothing and the script row could not be read,
 * in which case the card falls back to "the script's saved run context".
 */
/**
 * W03 (#5612): the trimmed proposal block that rides the `approval_required`
 * SSE frame so a client with no API access to `GET /ai/script-proposals/:id`
 * (the helper) can still render a truthful card. Capped server-side
 * (content ≤ 16 KiB, findings ≤ 20).
 */
export interface AiApprovalScriptProposalSummary {
  proposalId: string;
  goal: string;
  summary: string;
  riskTier: string;
  findings: string[];
  content: string;
  strictHits: string[];
}

export interface AiScriptRunContext {
  effectiveRunAs: 'system' | 'user' | 'elevated' | null;
  scriptDefaultRunAs: 'system' | 'user' | 'elevated' | null;
  chosenByAssistant: boolean;
  targetSessionId: number | null;
}

/**
 * One artifact a finished `analysis` run produced, as the chat run card shows
 * it (execution-plane spec §5.5). Deliberately NOT `AiRunArtifactDto`: the card
 * renders a chip, not a preview, and the previews on the full DTO are raw
 * customer bytes that have no business riding an SSE frame for every artifact
 * of every run. The run page fetches the full DTOs when a technician opens it.
 *
 * `handle` is the artifact id; the download path is derived client-side as
 * `/api/v1/ai/artifacts/<handle>` (W01's `AiRunArtifactDto.downloadPath`).
 */
export interface AiRunResultArtifactRef {
  handle: string;
  name: string;
  bytes: number;
  contentType: string;
}

/** Fixed, server-built phases of a topology investigation turn (M4 #6000); never model text. */
export type AiTopologyProgressPhase = 'gathering_evidence' | 'analyzing' | 'validating' | 'awaiting_approval';

/**
 * #9431: how an approval card's wait ended, as far as the session knows.
 * `not_approved` is a denial; `expired` (#12079) means the request ran out of
 * time before anyone decided it; `ended` means the wait stopped without a
 * decision here (settled by a new message or interrupt, or a durable intent
 * that can still be decided in Approvals). Only `approved` means the action
 * may run: a client must treat every other value, including one it does not
 * know, as not approved.
 */
export type AiApprovalOutcome = 'approved' | 'not_approved' | 'expired' | 'ended';

/**
 * #10416: who an `approval_required` card is waiting on. `'you'` means the
 * requester can decide it (a Tier-2 card, or an intent that fanned an approval
 * row out to them); `'other_approvers'` means someone else must decide: any
 * intent where the requester holds no approval row (e.g. four-eyes in a
 * multi-approver org), or a helper card decided by PAM policy or an admin.
 */
export type AiApprovalWaitingOn = 'you' | 'other_approvers';

/**
 * #11990 W01: why an approval card needs a person. Decided by code in the chat
 * gate (`apps/api/src/services/approvalAskReason.ts`), never by a model, and
 * sent as a code so each client words it in the reader's language. A client
 * shows nothing for a code it does not know. When each one applies is
 * documented, in order, on `approvalAskReason`.
 */
export const AI_APPROVAL_ASK_REASON_CODES = [
  'standing_instruction',
  'chat_paused',
  'pause_unknown',
  'outside_plan',
  'many_devices',
  'all_customers',
  'runs_as_admin',
  'remote_control',
  'customer_sees',
  'changes_access',
  'affects_billing',
  'reads_private',
  'lowers_protection',
  'cannot_undo',
  'changes_policy',
  'runs_on_its_own',
  'changes_alerting',
  'needs_approver',
] as const;
export type AiApprovalAskReasonCode = (typeof AI_APPROVAL_ASK_REASON_CODES)[number];
export type AiApprovalAskReason =
  /** `count` is always 2 or more. */
  | { code: 'many_devices'; count: number }
  | { code: Exclude<AiApprovalAskReasonCode, 'many_devices'> };

/**
 * #9428: machine codes the server puts on an `error` stream event. A client
 * decides from the code, never the message text, whether "Try again" can help.
 * Only `timeout`, `provider_error` and `stream_error` are retryable server
 * codes; the rest need a new session, a different model, an administrator or
 * waiting (rate limit). Kept in step with the web classifier (lib/aiErrors.ts).
 */
export type AiStreamErrorCode =
  | 'timeout'
  | 'provider_error'
  | 'stream_error'
  | 'rate_limited'
  | 'provider_auth'
  | 'provider_quota'
  | 'context_window_exceeded'
  | 'budget_exceeded'
  | 'turn_limit_reached'
  | 'config_changed'
  | 'session_expired'
  | 'session_evicted'
  | 'topology_limit'
  | 'topology_failed';

export interface AssistRequestProposalEvent {
  type: 'request_proposal';
  proposalId: string;
  subject: string;
  summary: string;
  wantsPerson: boolean;
}

export type HelperAiStreamEvent = AiStreamEvent | AssistRequestProposalEvent;

export type AiStreamEvent =
  | { type: 'message_start'; messageId: string }
  /**
   * §9.1a (#7598): the turn's final answer was a model refusal. The same text
   * also streams as ordinary content so every client renders it; this event
   * carries the structure W05's picker uses to offer a switch.
   */
  | { type: 'model_refusal'; category: string | null; alternatives: Array<{ offeringId: string; displayName: string }>; docsUrl: string }
  /**
   * W05 (#7603): the model is reasoning. Clients show "Thinking…" between
   * `started` and `stopped` and never a silent pause. Progress NOTES
   * (`thinkingDisplay: 'updates'`) are not carried by Agent SDK 0.3.286
   * (W01 spike D1); the pin test in agentSdkVersionPin.contract.test.ts
   * forces that check to be re-run on an SDK bump.
   */
  | { type: 'thinking_state'; state: 'started' | 'stopped' }
  /**
   * W05: what actually ran this turn — the served model and the applied
   * options — published once per turn, just before `done`.
   */
  /** What answered the turn; null when it failed before any model did. */
  | { type: 'turn_model'; turnModel: AiTurnModel | null }
  /**
   * Topology M4 (#6000): a topology investigation turn never publishes
   * `content_delta`, tool events or raw assistant text. Clients see only these
   * fixed phases and ONE server-validated, cited `topology_explanation`.
   */
  | { type: 'topology_progress'; phase: AiTopologyProgressPhase }
  | { type: 'topology_explanation'; explanation: TopologyAiExplanation }
  /**
   * Topology M4 (#6000): the ONLY trace of an approved `diagnose_connectivity`
   * release a topology turn publishes — the accepted run's id and state. The
   * client re-reads the run through the ordinary site-authorized run route.
   */
  | { type: 'topology_diagnostic_run'; runId: string; state: string }
  | { type: 'content_delta'; delta: string }
  | { type: 'tool_use_start'; toolName: string; toolUseId: string; input: Record<string, unknown> }
  /**
   * Sweep E6 (#6932-adjacent): `tool_use_start` fires at the SDK's
   * `content_block_start`, before the tool's `input` has streamed in — it is
   * ALWAYS `{}` at that point, not a partial preview. That left every live
   * tool row unable to tell a read (`list`/`get`) from a write, so a
   * read-only `manage_alerts` lookup rendered "Updated alerts" instead of
   * "Checked alerts" — the same label history replay (which loads the real,
   * persisted input) gets right. Published once the SDK's `assistant`
   * message for this turn completes and the tool's real arguments are known,
   * already redacted the same way the persisted row is (SR5-16), so no
   * denylisted secret reaches the browser here that wasn't already going to
   * reach it on reload.
   */
  | { type: 'tool_use_input'; toolUseId: string; input: Record<string, unknown> }
  /**
   * `handoff` is set ONLY by the server's own pre-tool-use gate (#5107) — it
   * is never derived from the tool's returned JSON. `output.status` carries
   * the same value for the model and for replayed history rows, but a tool
   * controls its own output, so a client must prefer this field: trusting the
   * output shape alone would let any tool (including a third-party extension)
   * paint its own failure as an approved, in-flight action.
   */
  | {
      type: 'tool_result';
      toolUseId: string;
      output: unknown;
      isError: boolean;
      handoff?: AiToolHandoffStatus;
    }
  /**
   * The run context an approver is being asked to authorise for a script
   * launch (#4888). Present only for `run_script` /
   * `execute_script_on_device`; null/absent for every other tool.
   *
   * Exists as a STRUCTURED twin of the sentence the server also appends to
   * `description`, so the web approval card can render a localized,
   * always-visible run-context row instead of parsing English prose or
   * leaving the value buried in the collapsed parameter JSON. Letting an
   * assistant choose SYSTEM for a user-context script is a privilege
   * decision, and the human deciding it has to be told.
   *
   * #10416: `pushedToPhone` (Tier-2 only; absent means unknown, not "no push")
   * is true when a push provider accepted at least one push for the
   * requester's phone; `waitingOn` says who must decide.
   * The thinking indicator shows the wait from these while the card is open.
   */
  | { type: 'approval_required'; pushedToPhone?: boolean; waitingOn?: AiApprovalWaitingOn; executionId: string; approvalRequestId?: string; selfApprovalRequestId?: string; approvalScope?: AiApprovalScope; intentExpiresAt?: string; approvalWindowMs?: number; approvalExpiresAt?: string; toolName: string; input: Record<string, unknown>; description: string; requiresAdminApproval?: boolean; deviceContext?: { hostname: string; displayName?: string; status: string; lastSeenAt?: string; activeSessions?: Array<{ username: string; activityState?: string; idleMinutes?: number; sessionType: string }> }; intentBacked?: boolean; scriptRunContext?: AiScriptRunContext | null; scriptProposal?: AiApprovalScriptProposalSummary; standingInstructionConflict?: AiStandingInstructionConflict; ticketContext?: AiApprovalTicketContext; deviceList?: AiApprovalDeviceList; askReason?: AiApprovalAskReason }
  /**
   * W03 (#5612): a proposal outcome delivered into the author's chat session —
   * request-changes findings + note, or a verification result. The durable
   * copy is the `ai_messages` row; this is the best-effort live nudge.
   */
  | { type: 'script_proposal_update'; proposalId: string; outcome: 'changes_requested' | 'verified' | 'verification_failed' | 'verification_unknown'; message: string }
  /**
   * W04 (#5612): an intent that was ALREADY approved at creation by the
   * reviewer-gated unattended lane (`decided_via = 'script_reviewer'`). There
   * is no approval row for anyone to act on, so the session must not show an
   * approval card; this informational event replaces it.
   */
  | { type: 'unattended_release'; executionId: string; intentId: string; toolName: string; description: string; deviceContext?: { hostname: string; displayName?: string; status: string; lastSeenAt?: string }; scriptRunContext?: AiScriptRunContext | null; scriptProposal?: AiApprovalScriptProposalSummary }
  /**
   * #9431: the wait behind an `approval_required` card ended — decided here,
   * in another window, in Approvals or on mobile, timed out or settled.
   * Published to every listener on the session so no surface keeps showing
   * Approve / Deny for a request that is no longer waiting.
   */
  | { type: 'approval_resolved'; executionId: string; outcome: AiApprovalOutcome }
  | { type: 'plan_approval_required'; planId: string; steps: ActionPlanStep[] }
  | { type: 'plan_step_start'; planId: string; stepIndex: number; toolName: string }
  | { type: 'plan_step_complete'; planId: string; stepIndex: number; toolName: string; isError: boolean }
  | { type: 'plan_complete'; planId: string; status: 'completed' | 'aborted' }
  | { type: 'plan_screenshot'; planId: string; stepIndex: number; imageBase64: string }
  /** `paused` is absent from a server that predates the stored pause (#11990). */
  | { type: 'approval_mode_changed'; mode: AiApprovalMode; paused?: boolean }
  | { type: 'title_updated'; title: string }
  | { type: 'message_end'; inputTokens: number; outputTokens: number }
  | { type: 'warning'; message: string; context?: string }
  /**
   * `code` names a failure the client can act on (see AiStreamErrorCode);
   * `turn_limit_reached` = the session's turn budget is spent (start a new
   * session). Absent on older servers: a client treats a missing or unknown
   * code as not retryable. `detail` is an optional secondary line (#9428:
   * the model gateway's reason behind a timeout).
   */
  | { type: 'error'; message: string; code?: AiStreamErrorCode; detail?: string }
  // ── Generic client-declared session tools (e.g. Helper chat) — published by
  //    services/clientSessionTools.ts when the model calls a client-declared tool.
  | { type: 'client_tool_request'; toolUseId: string; toolName: string; input: Record<string, unknown> }
  // ── AI for Office (client sessions) — published by the client tool bridge/handlers ──
  | {
      type: 'tool_request';
      toolUseId: string;
      toolName: string;
      input: Record<string, unknown>;
      mutating: boolean;
      /** The organization's write approval as last read for this session; the pane turns Auto-apply off on anything but 'allow_auto'. */
      writeApproval?: 'ask' | 'allow_auto';
    }
  | {
      type: 'tool_completed';
      toolUseId: string;
      toolName: string;
      status: 'success' | 'error' | 'rejected' | 'timeout';
      redactions?: Array<{ rule: string; count: number; location: string }>;
      blockReason?: string;
    }
  // ── Execution plane (spec §5.5) — a workspace `analysis` run associated
  //    with this chat session. Chat-initiated launch is currently disabled
  //    (#6086); this event shape is retained for when delegated authorization
  //    lands. Published by services/workspace/chatRunBridge.ts, NOT by the SDK message loop: these
  //    arrive out of band from the worker role, so a client may see them at any
  //    point in a turn, or (when no turn is open) not at all — the run card
  //    polls GET /ai/agents/runs/:runId as its always-correct source and treats
  //    these as a live upgrade.
  | { type: 'run_progress'; runId: string; step: string; label: string; ordinal: number }
  | {
      type: 'run_result';
      runId: string;
      /**
       * `awaiting_approval` (#11084): a device-troubleshooting run settled with
       * steps a person must approve. Not terminal for the card's status copy,
       * but the run will not move again on its own, so polling may stop.
       */
      status: 'completed' | 'failed' | 'awaiting_approval';
      /** `ai_agent_runs.summary` — narrative text, never a tool payload. */
      summary: string | null;
      artifacts: AiRunResultArtifactRef[];
      /** Set with `awaiting_approval` only: how many of the run's intents are still pending. */
      pendingIntentCount?: number;
    }
  // `usage` is set by the streaming manager's result case so client surfaces
  // can render turn cost (turn_complete). Technician UI ignores it.
  | {
    type: 'done';
    usage?: { inputTokens: number; outputTokens: number; costCents: number };
    /**
     * #11676: the technician pressed Stop and this turn ended because of it.
     * Not a failure: no `error` precedes it, and the partial reply so far is
     * kept and marked stopped.
     */
    stopped?: true;
    /**
     * #10428 (Wisp only): the turn's message held a standing instruction, and
     * its capture runs after `done`. The chip polls
     * `GET /wisp/memory/captures/status/:captureId` until it is terminal.
     */
    wispInstructionCapture?: { captureId: string };
  }
  /**
   * #9427: the first data frame of `GET /ai/sessions/:id/stream` (attach). A
   * snapshot of the session's CURRENT turn on this API instance — never sent
   * on `/messages`. Live events after it carry a per-turn `seq` greater than
   * `lastSeq`. See {@link AiAttachState}.
   */
  | ({ type: 'attach_state' } & AiAttachState);

/** The cards a turn can be blocked on, verbatim as they were published. */
/**
 * #10428 (W06): a Wisp card whose call matches a remembered standing
 * instruction that does not refuse it (unconfirmed, conditional, or a
 * `possible` match). The card shows a red banner; the description carries
 * the same text so every channel shows it.
 */
export type AiStandingInstructionConflict = { text: string };

/**
 * #11674: the ticket a `manage_tickets` approval acts on, resolved server-side
 * (org-pinned) so the chat card can name it by number and say who a public
 * reply emails. The requester fields mirror `tickets.submitter_*`, which is
 * where the notify worker sends customer-visible replies.
 */
export type AiApprovalTicketContext = {
  ticketNumber: string;
  subject: string;
  requesterName?: string;
  requesterEmail?: string;
};

/**
 * #14795: the devices an approval of an assistant software removal
 * (`manage_software_inventory` action `remove`) is pinned to, resolved from the
 * pinned `deviceIds` when it is read, under the reader's own access (the
 * device's current org and site). `devices` holds only devices the reader may
 * see; `notViewable` counts the pinned devices they may not, and `notFound`
 * the ones no longer in the organization (deleted or moved out). `total` is the
 * number of pinned devices. Sent on the Action approvals row
 * (`targetDeviceList`) and on the chat card (`deviceList`).
 */
export type AiApprovalDeviceList = {
  orgName: string | null;
  devices: Array<{ id: string; displayName: string | null; hostname: string }>;
  total: number;
  notViewable: number;
  notFound: number;
};

export type AiPendingCardEvent = Extract<AiStreamEvent, { type: 'approval_required' | 'plan_approval_required' }>;

/**
 * #9427: what an attaching client needs to render the current turn of a
 * session that another surface (or a previous page load) started.
 *
 * One attach covers ONE turn: every `POST /messages` replaces the in-memory
 * session and closes its event bus, so a `running` attach that ends without
 * `done` usually means "a new turn started — attach again". `idle` and
 * `unavailable` attaches end right after this frame.
 */
export interface AiAttachState {
  /**
   * `running` — a turn is in progress on this instance; live events follow.
   * `idle` — the session is in memory and its last turn has ended (or `done`
   * was already published); the stream ends.
   * `unavailable` — no turn to show here: the session is not in memory on
   * this instance (finished long ago, another instance, a restart), is
   * closing, or is a replacement not yet claimed for its turn; the stream
   * ends. A client re-attaching after a closed stream or a
   * `turn_in_progress` 409 retries on this.
   */
  turn: 'idle' | 'running' | 'unavailable';
  /** One per in-memory session, i.e. one per turn. Null when unavailable. */
  turnId: string | null;
  /** Highest `seq` the snapshot covers; 0 when none. */
  lastSeq: number;
  /**
   * `ai_messages.id` of this turn's user row. Null when the turn has not
   * persisted it yet (no output of the turn is persisted either).
   */
  turnUserMessageId: string | null;
  /**
   * Every event of a `running` turn so far, in order, with `plan_screenshot`
   * images emptied; `[]` when `partial`, and always `[]` for `idle`/`unavailable`.
   */
  replay: AiStreamEvent[];
  /** The turn outgrew the replay buffer; `replay` is empty, live events still follow. */
  partial: boolean;
  /** Cards still awaiting a decision, verbatim with their original deadlines. */
  pendingCards: AiPendingCardEvent[];
  /** The executing (or just finished) action plan, as of `lastSeq`. */
  activePlan: {
    planId: string;
    steps: ActionPlanStep[];
    currentStepIndex: number;
    status: 'executing' | 'completed' | 'aborted';
  } | null;
  /** The turn's last `turn_model`, if one was published. */
  turnModel: AiTurnModel | null;
}

const ATTACH_TURN_STATES: ReadonlySet<unknown> = new Set(['idle', 'running', 'unavailable']);

/** Structural guard for an `attach_state` frame read off the wire. */
export function isAttachStateEvent(e: unknown): e is { type: 'attach_state' } & AiAttachState {
  if (!e || typeof e !== 'object') return false;
  const v = e as Record<string, unknown>;
  return v.type === 'attach_state'
    && ATTACH_TURN_STATES.has(v.turn)
    && typeof v.lastSeq === 'number'
    && typeof v.partial === 'boolean'
    && Array.isArray(v.replay)
    && Array.isArray(v.pendingCards)
    && (v.turnId === null || typeof v.turnId === 'string')
    && (v.turnUserMessageId === null || typeof v.turnUserMessageId === 'string');
}

// ============================================
// API Request/Response Types
// ============================================

export interface CreateAiSessionRequest {
  pageContext?: AiPageContext;
  /** Registry offering to run the session on (#7598 W03). */
  offeringId?: string;
  /** Per-call options the user chose; absent keys follow the assignment. */
  options?: Partial<OfferingOptions>;
  /** @deprecated W03: a model id is mapped to the partner's offering for it; W05 removes it. */
  model?: string;
  title?: string;
}

export interface SendAiMessageRequest {
  content: string;
  pageContext?: AiPageContext;
}

export interface ApproveToolRequest {
  approved: boolean;
}

export interface AiUsageResponse {
  daily: {
    inputTokens: number;
    outputTokens: number;
    totalCostCents: number;
    messageCount: number;
  };
  monthly: {
    inputTokens: number;
    outputTokens: number;
    totalCostCents: number;
    messageCount: number;
  };
  budget: {
    enabled: boolean;
    monthlyBudgetCents: number | null;
    dailyBudgetCents: number | null;
    monthlyUsedCents: number;
    dailyUsedCents: number;
    approvalMode: AiApprovalMode;
  } | null;
}

// ============================================
// Tool Tier System
// ============================================

export type AiToolTier = 1 | 2 | 3 | 4;

export interface AiToolDefinition {
  name: string;
  description: string;
  tier: AiToolTier;
  inputSchema: Record<string, unknown>;
}

// ============================================
// Script Builder Types
// ============================================

// Re-export canonical types from index (avoid duplication)
import type { ScriptLanguage, OSType, ScriptRunAs } from './index';
export type { ScriptLanguage, OSType } from './index';
/** @deprecated Use `ScriptRunAs` from `@breeze/shared` directly */
export type RunAs = ScriptRunAs;

export interface ScriptBuilderContext {
  scriptId?: string;
  /** Device the user pinned in the editor for test runs. */
  targetDeviceId?: string;
  /** Most recent test-run execution started from the editor. */
  lastTestExecutionId?: string;
  editorSnapshot?: {
    name?: string;
    content?: string;
    description?: string;
    language?: ScriptLanguage;
    osTypes?: OSType[];
    category?: string;
    parameters?: Array<{
      name: string;
      type: 'string' | 'number' | 'boolean' | 'select';
      defaultValue?: string;
      required?: boolean;
      options?: string;
    }>;
    runAs?: ScriptRunAs;
    timeoutSeconds?: number;
  };
}
