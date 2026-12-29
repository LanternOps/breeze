import type { AiApprovalScope, AiToolStatus } from './ai';
import type { AiAgentRunFleetDesignDto } from './fleetDesign';
import type { AiAgentRunPatchDto } from './aiPatchPlan';
import type { AiRunArtifactDto } from './aiArtifacts';
import type {
  ActExecutionVerdict,
  ActVerificationVerdict,
  AgentRunVerdict,
  AiAgentKind,
  AiAgentMode,
  AiAgentRunProfile,
  AiAgentRunStatus,
  AiAgentTriggerKind,
  AiAlertVerdictClassification,
  AiAlertVerdictPattern,
} from './aiAgents';
import type { AiSweepKind, AiSweepSeverity } from './aiAgentSchedules';
import type { AiAgentRunNarrativeDto } from './orgNarrativeReport';
import type { AnalysisFinding, AnalysisProposedAction } from './aiAgents';
import type { TicketReplyClass, TicketTriageProposalBase } from './ticketTriage';
import type { WispProvenanceDto } from './wispProvenance';

/**
 * Execution plane W04 — the run-detail projection of `AnalysisOutcome`
 * (`types/aiAgents.ts`). Structurally identical today and deliberately its
 * own name: the outcome type is the MODEL's contract (validated by
 * `analysisOutcomeSchema`), this one is the CLIENT's, and the two are free to
 * diverge — W05 adds the resolved artifact list and the workspace step
 * transcript to the client side without touching what the model may submit.
 */
export interface AnalysisOutcomeDto {
  summary: string;
  findings: AnalysisFinding[];
  artifactHandles: string[];
  proposedActions: AnalysisProposedAction[];
}

/**
 * Wave 6 PR 1 (#3828) — the execution-trace DTOs: what `GET /ai/agents/runs`
 * (org-wide keyset list) and `GET /ai/agents/runs/:runId` (stitched detail)
 * actually put on the wire.
 *
 * These are NOT the raw `ai_agent_runs` row, the raw `AgentRunOutcome`
 * (services/aiAgents/runLoop.ts), or the raw `ai_tool_executions` /
 * `action_intents` rows. Every one of those carries a raw-tool-input field
 * somewhere (`OutcomeProposedAction.args`, `ai_tool_executions.toolInput` /
 * `toolOutput`, `action_intents.arguments`) — model-directed tool calls can
 * carry credentials, file contents, or anything else the model chose to pass
 * as an argument, and none of that is safe to hand a browser tab.
 *
 * `AiAgentRunTraceEntryDto` is the load-bearing type: its three variants
 * between them have NO field named `args`, `input`, `output`, `arguments`,
 * `toolInput`, or `toolOutput` — display-only fields (tool/action, verdicts,
 * a short human-readable `verifyDetail`, sanitized `actOpKey`/`actTargetName`,
 * denial `reason`) are all that exist on the type. A field that would leak
 * a raw payload cannot be added to this union without every call site (and
 * `runTrace.test.ts`'s tripwire) visibly failing to compile/type-check — the
 * leak is impossible by construction, not just avoided by convention.
 *
 * `AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS` is the single source both here and in the
 * route-level serialization test use to assert no forbidden key ever reaches
 * `JSON.stringify(response)` — see Global Constraints in the wave-6.1 plan.
 */
export const AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS = ['args', 'toolInput', 'toolOutput', 'arguments'] as const;

/**
 * All DTOs in this file are versioned (Partner-API schema precedent,
 * routes/partnerApi/schemas.ts) — this never mutates in place once a
 * version has shipped.
 *
 * The bump rule is precise, not "any shape change": an ADDITIVE field that
 * is always present on the DTO and nullable (a caller that has never seen
 * the key still gets a value it can type-check against, `null`) does NOT
 * bump the version — every consumer already has to tolerate unknown keys on
 * a versioned wire type (that is the whole point of versioning being
 * available at all), and requiring a version bump for every such addition
 * would make the version number churn on every backward-compatible change,
 * defeating its purpose as a signal. `AiAgentRunDetailDto.alertVerdict`
 * (phase 2 P2-1) is exactly this case — added at version 1, still version 1.
 *
 * The version bumps ONLY when a field is removed, renamed, or changes type
 * or semantics — i.e. when an existing consumer parsing the OLD shape would
 * misinterpret or reject the NEW one.
 */
export const AI_AGENT_RUN_DTO_SCHEMA_VERSION = 1 as const;

/**
 * Hard ceiling on `AiAgentRunListItemDto.summaryExcerpt`, INCLUDING the
 * single-character ellipsis the API appends when it had to truncate. Shared
 * rather than duplicated so a consumer sizing a column (or asserting the cap)
 * reads the same number the API enforces — see `summaryExcerpt` in
 * `apps/api/src/services/aiAgents/runFindings.ts`.
 */
export const AI_AGENT_RUN_SUMMARY_EXCERPT_MAX_CHARS = 160;

/**
 * Wisp analysis sessions W06 — hard ceiling on `AiAgentRunDetailDto.analysisGoal`
 * and `AiAgentRunChainStepDto.goal`, INCLUDING the trailing ellipsis the API
 * appends when it had to cut (same rule as the summary excerpt above). The
 * goal is the model's restatement of the technician's ask; the cap keeps a
 * long one from swamping the run card and the chain list.
 */
export const AI_AGENT_RUN_GOAL_MAX_CHARS = 300;

/**
 * Wisp analysis sessions W06 — most runs `AiAgentRunDetailDto.chain` lists.
 * The default chain bound is 12 runs (`analysisMaxChainRuns`, max 40), so 50
 * covers every chain a policy can produce while bounding the read.
 */
export const AI_AGENT_RUN_CHAIN_MAX_STEPS = 50;

/**
 * Wisp analysis sessions W06 — the device scope an `analysis` run was frozen
 * to at admission. `deviceCount` is the count AS OF LAUNCH (a site or org
 * scope is expanded once and never re-read). `siteName` is read live and is
 * null when the site row is gone or invisible.
 */
export interface AiAgentRunAnalysisScopeDto {
  kind: 'devices' | 'site' | 'org';
  siteId: string | null;
  siteName: string | null;
  deviceCount: number;
}

/**
 * Wisp analysis sessions W06 — one run of an analysis chain (a root run plus
 * every run continued from it, directly or transitively). Two continuations
 * of the same prior run are both listed and share a `step`.
 */
export interface AiAgentRunChainStepDto {
  id: string;
  /** `chain_depth + 1` — the root is step 1. */
  step: number;
  continuedFromRunId: string | null;
  /** Capped at `AI_AGENT_RUN_GOAL_MAX_CHARS`; null when none was recorded. */
  goal: string | null;
  status: AiAgentRunStatus;
  /** Model spend plus sandbox compute, in cents. */
  costCents: number;
  queuedAt: string;
}

/** The record a run started from: display fields only. */
export interface AiAgentRunTriggerRecordDto {
  kind: 'alert' | 'ticket';
  id: string;
  /** The ticket's number (`internal_number`); null for an alert. */
  number: string | null;
  title: string;
}

/**
 * One row of `GET /ai/agents/runs` — org-wide, keyset-paginated. Deliberately
 * carries NO outcome payload (no trace, no ledger, no intents) — that is the
 * whole point of a list endpoint versus the detail one; a caller that needs
 * the trace fetches `GET /ai/agents/runs/:runId`.
 */
export interface AiAgentRunListItemDto {
  schemaVersion: 1;
  id: string;
  agentId: string;
  /**
   * Left-joined from `ai_agents.name` — null when the agent row is invisible
   * under the caller's RLS context. `ai_agents` is a dual-ownership table
   * (#2135): an org-scoped caller's `breeze_has_partner_access` is always
   * false (their token carries no accessible partner ids), so a partner-wide
   * agent's row never joins for them even though the run itself (plain
   * org-scoped) does. Never assume the caller already has the agent list
   * loaded even when this is non-null.
   */
  agentName: string | null;
  orgId: string;
  /**
   * Left-joined from `organizations.name` — the web list's fleet
   * (All-organizations) view shows an Organization column so cross-org rows
   * stay legible, mirroring `routes/alerts/alerts.ts`'s `orgName` join. Runs
   * are plain org-scoped (`ai_agent_runs.org_id` is NOT NULL, unlike the
   * dual-ownership `ai_agents` row), so this is null only in the
   * practically-unreachable case of a deleted/renamed organizations row, not
   * for the partner-wide-agent RLS gap `agentName` above documents.
   */
  orgName: string | null;
  deviceId: string | null;
  status: AiAgentRunStatus;
  triggerKind: AiAgentTriggerKind;
  /** The alert or ticket behind `triggerKind`; null or absent when there is none or the caller may not read it. */
  triggerRecord?: AiAgentRunTriggerRecordDto | null;
  /**
   * Phase 2 wave P2-2 (scheduled sweeps), Task A7 — which run profile
   * produced this row (`full` | `verdict` | `sweep`). The web runs list
   * badges sweep/verdict rows off this rather than inferring one from
   * `triggerKind`, which cannot distinguish a scheduled SWEEP from any other
   * schedule-triggered run. Additive and always present, so it does NOT bump
   * `AI_AGENT_RUN_DTO_SCHEMA_VERSION` (see the bump rule above).
   */
  profile: AiAgentRunProfile;
  /** Absent until `finishRun` computes it (services/aiAgents/runLoop.ts); null for any run that hasn't reached a terminal rollup yet. */
  runVerdict: AgentRunVerdict | null;
  /**
   * How many things this run left for a human to look at: its sweep findings
   * plus the tool calls it PROPOSED but could not run. A `denied` action is
   * deliberately NOT counted — for a read-only profile that is the guardrail
   * working as intended, logged for every mutating tool the model merely
   * attempted, and counting it would inflate the badge with denials nobody
   * needs to act on.
   *
   * Exists because `runVerdict` alone understates a run: a sweep that found
   * six problems and was allowed to execute none of them still rolls up as
   * `no_action`. The run DETAIL page already overrides the verdict badge off
   * this number; without it on the list item the runs list and the agents
   * list could not, and rendered "No action" over six unread findings.
   *
   * Derived by ONE helper shared with the detail route
   * (`countFindingsToReview` / `findingsToReviewSql`,
   * apps/api/src/services/aiAgents/runFindings.ts) so the list and the detail
   * page can never badge the same run with different numbers. Always a
   * number (0, never null) — a run with nothing to review is a real answer,
   * not a missing one.
   *
   * Additive and always present, so it does NOT bump
   * `AI_AGENT_RUN_DTO_SCHEMA_VERSION`: no field was removed, renamed, or
   * changed type/semantics (see the bump rule above).
   */
  findingsToReview: number;
  /**
   * First sentence of the run's `summary`, markdown emphasis stripped and
   * capped at `AI_AGENT_RUN_SUMMARY_EXCERPT_MAX_CHARS` (an ellipsis is
   * appended, within the cap, only when the cap actually truncated).
   *
   * `null` when the run has no summary yet (still running, or it failed
   * before writing one) or when the summary is whitespace-only. The FULL
   * summary is deliberately still detail-only — this is a one-line list
   * affordance, not the narrative.
   */
  summaryExcerpt: string | null;
  queuedAt: string;
  /** Null while the run waits in the queue, and for a run that ended without ever starting. */
  startedAt: string | null;
  finishedAt: string | null;
  costCents: number;
}

/**
 * The safe projection of one `OutcomeExecutedAction` (runLoop.ts). `result`
 * and `durationMs` exist for every entry; the `execution`/`verification`/
 * `verifyDetail`/`actOpKey`/`actTargetName` fields are act-mode-only and
 * absent for an ordinary auto-executed Tier-1/2 call, exactly mirroring the
 * source type's own optionality.
 */
export interface AiAgentRunTraceExecutedEntryDto {
  kind: 'executed';
  tool: string;
  action?: string;
  result: 'ok' | 'failed';
  durationMs: number;
  execution?: ActExecutionVerdict;
  verification?: ActVerificationVerdict;
  /** Short, human-readable — never a raw tool input/output blob. */
  verifyDetail?: string;
  actOpKey?: string;
  actTargetName?: string;
}

/**
 * The safe projection of one `OutcomeProposedAction` (runLoop.ts). Note what
 * is missing on purpose: `args` (the raw tool input the model proposed) is
 * NEVER carried onto this DTO.
 */
export interface AiAgentRunTraceProposedEntryDto {
  kind: 'proposed';
  tool: string;
  action?: string;
  intentId?: string;
  intentError?: string;
  downgradeReason?: string;
}

/** The safe projection of one `outcome.deniedActions` entry (runLoop.ts). */
export interface AiAgentRunTraceDeniedEntryDto {
  kind: 'denied';
  tool: string;
  reason: string;
}

/**
 * The trace-entry union. See the file header — the absence of any
 * args/input/output-shaped field on every variant is the safety property.
 */
export type AiAgentRunTraceEntryDto =
  | AiAgentRunTraceExecutedEntryDto
  | AiAgentRunTraceProposedEntryDto
  | AiAgentRunTraceDeniedEntryDto;

/**
 * The safe projection of one `ai_tool_executions` row. Deliberately omits
 * `toolInput`/`toolOutput`/`approvedBy`/`commandId`/`delegantToolCallId` —
 * only display-safe fields survive onto the wire.
 */
export interface AiAgentRunLedgerEntryDto {
  toolName: string;
  status: AiToolStatus;
  durationMs: number | null;
  createdAt: string;
  completedAt: string | null;
  errorMessage: string | null;
}

/**
 * The safe projection of one linked `action_intents` row. Deliberately omits
 * `arguments` (raw tool input the intent would execute) and every other
 * content/target-summary column of the intent — this is a status-and-provenance
 * summary for the trace view to link onward to `/approvals`, not the intent
 * detail itself. The caller's own approval row adds its label and impact text,
 * which the caller already reads in the Approvals inbox.
 */
export interface AiAgentRunIntentSummaryDto {
  id: string;
  status: string;
  actionName: string;
  approvalScope: AiApprovalScope;
  decidedVia: string | null;
  /**
   * W2 #11085 — the approval card's label from the CALLER's own pending,
   * unexpired approval row for this intent; null when the caller has none
   * (not an approver, already decided, or the intent is not pending).
   */
  actionLabel: string | null;
  /** W2 #11085 — that row's id, the handle the approve/deny client takes; null alongside actionLabel. */
  approvalRequestId: string | null;
  /**
   * That row's impact text, the same text the Approvals inbox shows for it,
   * so the run card shows what a step does before it can be approved; null
   * alongside actionLabel.
   */
  riskSummary: string | null;
}

/**
 * `GET /ai/agents/runs/:runId` — the stitched detail: the run row's
 * display-safe fields, the SAFE outcome projection (`trace`), the execution
 * ledger, and a summary of any linked action intents. Built by
 * `buildRunTrace` (services/aiAgents/runTrace.ts).
 */
/**
 * `GET /ai/agents/exposure-budget` — the org+kind unattended-exposure
 * readout (Wave 6 PR 1, #3828), reusing `computeExposureBudget`
 * (services/actionIntents/exposureBudget.ts) — the SAME two read queries
 * `policyDecide.ts`'s authorize transaction uses to gate a policy decision,
 * called here read-only for display rather than enforcement.
 *
 * `recordedOnly` is always `true`: every figure on this DTO reflects rows
 * already written to `ai_unattended_exposure`, not a live/projected count —
 * unlike the enforcement path (which projects the CURRENT device being
 * decided into `distinctDevices`), this readout has no in-flight decision to
 * project, so `distinctDevices` is exactly what is currently recorded in the
 * trailing `windowHours` window.
 *
 * `accountingMode` is `'full'` when `policyDecideEnabled()` is on (every
 * `act`-mode unattended authorization the policy-decide lane grants is
 * recorded here) and `'partial'` while the flag is dark — the act lane can
 * still record `source: 'act'` exposure rows independent of this flag, so
 * the count is never zero-meaning, just an undercount of what policy-decide
 * WOULD have added, relative to what an operator might expect once they
 * flip the flag on.
 */
export interface ExposureBudgetDto {
  schemaVersion: 1;
  orgId: string;
  agentId: string;
  /** Distinct devices with a recorded exposure row in the trailing window. */
  distinctDevices: number;
  contractDeviceCount: number;
  maxFleetPercentPerDay: number;
  /** floor(contractDeviceCount * maxFleetPercentPerDay / 100) — the same
   *  formula `runAuthorizeTransaction` enforces against. */
  allowance: number;
  policyDecisionsToday: number;
  maxPolicyDecisionsPerDay: number;
  windowHours: 24;
  recordedOnly: true;
  accountingMode: 'partial' | 'full';
}

/**
 * Phase 2 wave P2-4 (#4191) — replaces the wave 6 PR 3 shape (`summary` +
 * `proposedReply`/`proposedStatus`/`proposedPriority` + `notes`), which had
 * ZERO writers: no path ever turned a `proposedStatus`/`proposedPriority`
 * into a write, and `submit_ticket_proposal` never accepted them as
 * structured fields. No DTO version bump — this simply mirrors what
 * `submit_ticket_proposal` actually produces now (`TicketTriageProposal`,
 * `types/ticketTriage.ts`, imported rather than re-declared since it is
 * already a shared, wire-safe type — not an API-only internal one), plus the
 * outcome of turning it into writes: which Tier-2 `manage_tickets` intents
 * `finishRun` created (`intentIds`) and which `ticket_drafts` rows it wrote
 * (`draftsWritten`). Still text/identifier-only — no `args`/`input`/`output`
 * blob, nothing a raw tool payload could carry.
 *
 * Issue #4467 — `draftReply`/`draftResolutionNote` (inherited below from
 * `TicketTriageProposalBase`) are no longer always the proposal's own frozen
 * text: once a `ticket_drafts` row exists for that kind (i.e. once
 * `draftsWritten` names it), the API sources the text live from that SAME
 * row instead, so a later edit on the ticket's "AI draft" surface can't
 * leave this DTO showing stale content next to a `draftsWritten` entry that
 * still points at the (now different) row. Pre-write — before a draft
 * intent has released — there is no live row yet, so the proposal's own
 * text is the only preview available and is used as-is. See
 * `pickDraftText` in `services/aiAgents/runTrace.ts` for the derivation.
 */
export interface AiAgentRunTicketProposalDto extends TicketTriageProposalBase {
  /** As stored: 1 for a proposal written before W01 (#4176), 2 after. This is
   *  the read side, so it never narrows to the submit-side `version: 2`. */
  version: 1 | 2;
  /** Name of `fields.categoryId`; absent when the caller may not read ticket categories or it is gone. */
  categoryName?: string;
  /** v2 only, and only when the proposal carried a `draftReply`. */
  draftReplyClass?: TicketReplyClass;
  /** v2 only. Display only; nothing acts on it until W04. */
  deviceWork?: { warranted: boolean; goal?: string };
  /** Tier-2 `manage_tickets` intent ids `finishRun` created from this
   *  proposal's `fields`/`device`/`comment` writes (act + autonomousWrites,
   *  or an inbox card — either way an intent id, never the raw args). */
  intentIds?: string[];
  /** `ticket_drafts` rows `finishRun` wrote — id + kind only. The row's own
   *  `content` never appears on THESE entries (it would duplicate
   *  `draftReply`/`draftResolutionNote` above, which is exactly the
   *  duplication issue #4467 removed) — see this interface's own docstring
   *  for how the two are now kept from disagreeing. */
  draftsWritten?: Array<{ kind: 'reply' | 'resolution_note'; draftId: string }>;
  /** Follow-up to #4191/#4301 (issue #4462) — why a slot this proposal named
   *  did NOT become a write, e.g. a field proposed below
   *  `TICKET_TRIAGE_CONFIDENCE_FLOOR` or a device already linked. Previously
   *  computed by `persistTicketTriage`
   *  (services/aiAgents/ticketTriageFindings.ts) and only `console.info`'d —
   *  never reached this DTO. `undefined` (not `[]`) when nothing was skipped,
   *  matching `intentIds`/`draftsWritten`'s undefined-when-empty convention. */
  skipped?: TicketTriageSkip[];
}

/**
 * Phase 2 wave P2-4 (#4191) follow-up (#4462) — the five deterministic
 * proposal->intent slots `persistTicketTriage` considers, and why one did not
 * become a write. Shared between the API's internal
 * `AgentRunOutcome.ticketTriageSkipped` (services/aiAgents/ticketTriageFindings.ts
 * / runLoop.ts) and this DTO so the two can never drift apart — same pattern
 * as `AlertVerdictSuggestionReason` above.
 */
export type TicketTriageSlot = 'fields' | 'link' | 'note' | 'draft-reply' | 'draft-resolution';

/**
 * Display strings only — never a raw `Error.message` (same posture as
 * `SweepProposalReason`/`AlertVerdictSuggestionReason`).
 *
 * `no_fields_proposed` / `below_confidence_floor` / `human_set` are the three
 * (mutually exclusive) reasons the `fields` slot can end up empty: nothing
 * was proposed at all, something was proposed but none of it met
 * `TICKET_TRIAGE_CONFIDENCE_FLOOR`, or everything proposed was already
 * human-provenanced. A run mixing a floor-drop with a human-set drop is
 * reported as `below_confidence_floor` — the coarser of the two, since either
 * alone would already have emptied the slot.
 */
export type TicketTriageSkipReason =
  | 'no_fields_proposed'
  | 'below_confidence_floor'
  | 'human_set'
  | 'no_device_proposed'
  | 'device_already_linked'
  | 'no_draft_reply'
  | 'no_draft_resolution'
  | 'resolution_note_exists'
  | 'max_actions_per_run'
  | 'intent_error'
  | 'ticket_not_found';

export interface TicketTriageSkip {
  item: TicketTriageSlot;
  reason: TicketTriageSkipReason;
}

/**
 * Phase 2 wave P2-1 (alert verdicts), review round 1 (IMPORTANT 2) — the
 * disposition of `suggestedAction`'s Tier-2 `manage_alerts` intent attempt.
 * `'intent_created'` means a genuinely PENDING approval was created (see
 * `createActionIntent`'s `pending_approval`-only linking contract in
 * `alertVerdicts.ts`); every other outcome (refused before an attempt,
 * cancelled for lack of an approver, a thrown error) is `'not_created'`,
 * discriminated by `reason`. Shared between the API's internal
 * `AgentRunOutcome.alertVerdictIntent` (services/aiAgents/alertVerdicts.ts)
 * and this DTO so the two can never drift apart.
 */
export type AlertVerdictSuggestionDisposition = 'intent_created' | 'not_created';
/**
 * `'not_allowlisted'` (review round 2, IMPORTANT 1) — the agent's own
 * effective `toolAllowlist` (the run's stored `policySnapshot.effective`,
 * not the tool's registry tier) admits neither `manage_alerts` nor
 * `manage_alerts:<action>`. Checked at CREATION time in `alertVerdicts.ts`
 * so a human is never asked to approve something the RELEASE-time
 * `checkAgentGuardrails` re-check (`agentReleaseAuthority.ts`) would
 * terminally deny anyway. `'target_mismatch'` also covers the sibling
 * device-binding gate there: a suggestion whose target alert's device does
 * not equal the run's own `deviceId` (including a device-less run) is
 * refused with this same reason.
 *
 * `'superseded_concurrently'` (carry-in C, live-verdict partial unique) — a
 * concurrent `persistAlertVerdict` call for the SAME target (alert or
 * correlation group) committed first. This run's own verdict row was never
 * written; the run's suggestion is skipped rather than attempted against a
 * verdict that lost the race. See `alertVerdicts.ts`'s write-ordering
 * docstring for the full mechanism (deferred self-FK + 23505 handling).
 */
/**
 * `'intent_invalid_provenance'` — `createActionIntent`'s
 * `remediationTriggerSchema.parse(...)` rejected the `trigger` this file
 * built (a `ZodError`). That is a code defect in the caller, never a
 * business-outcome denial, so it is reported to Sentry and kept distinct
 * from `'intent_error'` (a genuinely-thrown business error, e.g.
 * `org_resolution_failed`).
 */
export type AlertVerdictSuggestionReason =
  | 'low_confidence' | 'target_mismatch' | 'alert_not_found' | 'no_eligible_approvers' | 'intent_error'
  | 'not_allowlisted' | 'superseded_concurrently'
  // #5290 — the target is a recurrence-escalation alert. The verdict is still
  // recorded (advisory analysis is wanted), but the suggested mutation is
  // refused: a requires-human alert is closed by a person, never by the machine.
  | 'requires_human'
  | 'intent_invalid_provenance';

/**
 * Phase 2 wave P2-1 (alert verdicts) — the safe projection of one
 * `ai_alert_verdicts` row for `GET /ai/agents/runs/:runId`'s detail DTO.
 * Display fields only, mirroring the rest of this file's leak-impossible
 * convention: no raw tool `args`, just the classification, confidence,
 * rationale, and a flattened summary of `pattern`/`suggestedAction`.
 */
export interface AiAgentRunAlertVerdictDto {
  classification: AiAlertVerdictClassification;
  confidence: number;
  rationale: string;
  patternKind: AiAlertVerdictPattern['kind'] | null;
  evidenceAlertIds: string[];
  suggestedAction: {
    tool: 'manage_alerts';
    action: 'suppress' | 'resolve';
    /** Review round 1, IMPORTANT 2: was a suggested mutation actually
     *  turned into a live, pending-approval intent? */
    disposition: AlertVerdictSuggestionDisposition;
    /** Display string only — never the raw `Error.message` from
     *  `createActionIntent`. `null` when `disposition === 'intent_created'`. */
    reason: AlertVerdictSuggestionReason | null;
  } | null;
}

/**
 * Why a sweep-finding proposal did not become a pending intent — either a
 * refusal from one of gates 1-3 or `max_actions_per_run` from gate 4, or
 * `no_eligible_approvers`/`intent_error` from gate 5's `createActionIntent`
 * attempt (see `services/aiAgents/sweepFindings.ts`'s gate-order docstring).
 * Display strings only — never a raw `Error.message` (same posture as
 * `AlertVerdictSuggestionReason`/`TicketTriageSkipReason`). Shared between
 * the API's internal `SweepProposalRecord.reason` (sweepFindings.ts) and this
 * DTO so the two can never drift apart.
 */
export type SweepProposalReason =
  | 'device_not_in_evidence'
  // #4442 W04 — the ANTI-SUBSTITUTION refusal. The device was in the evidence
  // set, but the SUBJECT the proposal names (a service name, a mount point, a
  // set of vulnerability ids) matches no row the system actually loaded.
  // Distinct from `device_not_in_evidence` because it is a different claim:
  // evidence about service A does not authorize acting on service B.
  | 'subject_not_in_evidence'
  | 'device_not_in_org'
  | 'not_allowlisted'
  | 'no_eligible_approvers'
  | 'intent_error'
  | 'max_actions_per_run'
  // `createActionIntent`'s `remediationTriggerSchema.parse(...)` rejected the
  // `trigger` this file built (a `ZodError`) — a code defect, not a
  // business-outcome denial. Reported to Sentry; see
  // `AlertVerdictSuggestionReason`'s matching member for the full rationale.
  | 'intent_invalid_provenance';

/**
 * Phase 2 wave P2-2 (scheduled sweeps) — the safe projection of one
 * `SweepFinding` for `GET /ai/agents/runs/:runId`'s detail DTO. Same
 * leak-impossible convention as the rest of this file: `evidence` is the
 * already-bounded scalar map the finding schema enforces (see
 * `sweepFindingsOutcomeSchema`), never a raw tool payload, and `proposal`
 * carries only the display-safe outcome of attempting the finding's
 * `SweepProposedAction`, never the raw args.
 */
export interface AiAgentRunSweepFindingDto {
  kind: AiSweepKind;
  severity: AiSweepSeverity;
  deviceId: string | null;
  deviceHostname: string | null;
  /** The device's display name, null when it has none or the device is not readable; show it, else the hostname. */
  deviceDisplayName: string | null;
  title: string;
  detail: string;
  evidence: Record<string, string | number | boolean | null>;
  proposal: {
    tool: string;
    action: string | null;
    disposition: 'intent_created' | 'refused' | 'cap_reached' | 'error';
    reason: SweepProposalReason | null;
    intentId: string | null;
    /**
     * #4442 W05 — what actually HAPPENED to the minted intent, read live off
     * `action_intents` rather than inferred from the run's pending-only
     * `intent_ids`. `null` when no intent was minted, or when the intent is
     * no longer readable. `auto_executing` is the act-mode case: approved by
     * POLICY, not by a human.
     */
    outcome: AiAgentRunSweepProposalOutcome | null;
    /**
     * #4442 W05 — was this proposal inside the occurrence's readiness cohort,
     * i.e. minted act-eligible? `null` for a DISARMED occurrence and for every
     * run from before act mode, which is what keeps those rendering exactly as
     * they did. `false` means an ordinary supervised card — never a drop.
     */
    cohort: boolean | null;
    /**
     * #4442 W05 — which cap ended the cohort walk (`fleet_cap`, `day_cap` or
     * `occurrence_cap`), so the UI can say WHY the rest are waiting. `null`
     * when nothing bound, and for a disarmed occurrence.
     */
    stoppedBy: string | null;
  } | null;
}

/**
 * #4442 W05 — the live outcome of a sweep-minted intent. `auto_executing`
 * exists because act mode makes the interesting outcomes non-pending: an
 * intent approved by POLICY (`decided_via = 'policy'`) is running unattended,
 * which reads very differently from one a human approved.
 */
export const AI_AGENT_RUN_SWEEP_PROPOSAL_OUTCOMES = [
  'pending', 'auto_executing', 'executed', 'failed', 'declined', 'expired',
] as const;
export type AiAgentRunSweepProposalOutcome =
  (typeof AI_AGENT_RUN_SWEEP_PROPOSAL_OUTCOMES)[number];

/**
 * #4442 W05 — the per-occurrence act roll-up shown above the findings table.
 * `devicesActed` counts DISTINCT devices whose proposal was minted
 * act-eligible, not intents; `devicesProposed` counts distinct devices any
 * surviving proposal named. Deliberately NOT a promise of atomic execution: a
 * cohort member can still lose the authorize race or fail decide-time
 * revalidation and degrade to a human approval on its own.
 */
export interface AiAgentRunSweepActSummaryDto {
  devicesActed: number;
  devicesProposed: number;
  stoppedBy: string | null;
}

/**
 * Phase 2 wave P2-2 (scheduled sweeps) — the safe projection of a
 * `sweep`-profile run's outcome for `GET /ai/agents/runs/:runId`'s detail
 * DTO. `scheduleId`/`occurrenceKey` are null for a manually-triggered sweep
 * run (not every sweep run originates from a schedule).
 */
export interface AiAgentRunSweepDto {
  scheduleId: string | null;
  occurrenceKey: string | null;
  /**
   * #4442 W05 — the act roll-up, or `null` for a DISARMED occurrence and for
   * every pre-act-mode run (no cohort was ever computed, so there is nothing
   * truthful to say).
   */
  actSummary: AiAgentRunSweepActSummaryDto | null;
  kinds: AiSweepKind[];
  summary: string;
  findings: AiAgentRunSweepFindingDto[];
  evidenceTruncated: boolean;
}

/**
 * Execution plane W03 (spec §5.8) — one live progress beat published by
 * `emitRunProgress` and read back by `readRunProgress` (`services/aiAgents/
 * runProgress.ts`) off the capped Redis ring, never the DB.
 */
export interface AiAgentRunProgressEntryDto {
  step: string;
  label: string;
  ordinal: number;
  at: string;
}

/**
 * One `workspace_run` step, off `ai_run_workspaces.steps` (execution-plane spec
 * §5.8). This is the audit trail a technician needs to trust a finding: the
 * handles name the `step_script` and `step_stdout` artifacts, so the run page
 * can show EXACTLY what code ran and what it printed. A handle is null when the
 * artifact has since expired (30-day TTL) — render "expired", never a dead link.
 */
export interface AiAgentRunWorkspaceStepDto {
  ordinal: number;
  language: 'bash' | 'python' | 'node';
  scriptArtifactHandle: string | null;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdoutArtifactHandle: string | null;
}

/**
 * The sandbox this run used, projected off `ai_run_workspaces` (spec §6.2).
 * `provider_ref` is deliberately NOT projected — it is a vendor handle the
 * reaper needs and nothing outside the API has any use for.
 */
export interface AiAgentRunWorkspaceDto {
  backend: string;
  region: 'eu' | 'us';
  status: string;
  bootstrapHash: string | null;
  /** Exact selected image reference; null for legacy/unknown runtimes. */
  runtimeImage: string | null;
  createdAt: string;
  readyAt: string | null;
  destroyedAt: string | null;
  cpuMs: number | null;
  wallMs: number | null;
  memAllocatedMb: number | null;
  stagedBytes: number;
  artifactBytes: number;
  stepCount: number;
  steps: AiAgentRunWorkspaceStepDto[];
}

export interface AiAgentRunDetailDto {
  schemaVersion: 1;
  id: string;
  agentId: string;
  /** Left-joined from `ai_agents` — null under the same RLS-visibility gap
   *  documented on `AiAgentRunListItemDto.agentName` above. */
  agentName: string | null;
  agentKind: AiAgentKind | null;
  orgId: string;
  deviceId: string | null;
  deviceHostname: string | null;
  alertId: string | null;
  /** Wave 6 PR 4 (#3828) — the triggering `metric_anomaly_incidents` row for
   *  a `triggerKind: 'anomaly'` run; null for every other trigger kind. */
  anomalyIncidentId: string | null;
  /** W07 "Wisp for <user>" provenance; null for a run not admitted under a grant. */
  /** W2 #11085 — the run's profile (the run card offers Continue for device_troubleshooting). */
  profile: AiAgentRunProfile;
  wisp: WispProvenanceDto | null;
  triggerKind: AiAgentTriggerKind;
  /** See `AiAgentRunListItemDto.triggerRecord`. */
  triggerRecord?: AiAgentRunTriggerRecordDto | null;
  modeAtStart: Exclude<AiAgentMode, 'off'>;
  status: AiAgentRunStatus;
  /** `ai_agent_runs.summary` — narrative text, never a tool payload. */
  summary: string | null;
  runVerdict: AgentRunVerdict | null;
  /**
   * The same count `AiAgentRunListItemDto.findingsToReview` carries, from the
   * SAME helper (`countFindingsToReview`,
   * apps/api/src/services/aiAgents/runFindings.ts) — see that field's
   * docstring for the rule and why `denied` entries are excluded.
   *
   * Carried on the detail DTO too so the two surfaces cannot drift: the run
   * detail page derives this number itself today (`sweep.findings.length` +
   * `trace` entries of kind `proposed`), which is fine only for as long as
   * the client rule and the server rule stay identical. This field is the
   * server's own answer, and the client is expected to move onto it.
   *
   * Additive and always present — does NOT bump
   * `AI_AGENT_RUN_DTO_SCHEMA_VERSION`.
   */
  findingsToReview: number;
  turnCount: number;
  costCents: number;
  errorCode: string | null;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  budgetExceeded: boolean;
  wallClockExceeded: boolean;
  maxTurnsExceeded: boolean;
  trace: AiAgentRunTraceEntryDto[];
  ledger: AiAgentRunLedgerEntryDto[];
  intents: AiAgentRunIntentSummaryDto[];
  /**
   * Non-null only for a ticket-triggered run whose outcome carries a
   * `ticketProposal` (runLoop.ts) — null for every other run, and for a
   * ticket run from before this field existed (a v-prior outcome jsonb row
   * simply lacks the key). See `AiAgentRunTicketProposalDto`'s docstring.
   */
  ticketProposal: AiAgentRunTicketProposalDto | null;
  /**
   * Phase 2 wave P2-1 (alert verdicts) — the verdict this run produced, for a
   * `verdict`-profile run that reached a `submit_alert_verdict` outcome. Null
   * for every `full`-profile run and for a `verdict`-profile run that has not
   * (yet, or ever) produced one. Populated by Task 8's projection; every
   * caller before that lands sees `null` unconditionally.
   */
  alertVerdict: AiAgentRunAlertVerdictDto | null;
  /**
   * Phase 2 wave P2-2 (scheduled sweeps) — the findings this run produced,
   * for a `sweep`-profile run that reached a sweep outcome. Null for every
   * `full`/`verdict`-profile run and for a `sweep`-profile run that has not
   * produced one. Additive nullable field — does NOT bump
   * `AI_AGENT_RUN_DTO_SCHEMA_VERSION` (same rule as `alertVerdict` above: a
   * caller that has never seen this key still gets `null`, not `undefined`).
   */
  sweep: AiAgentRunSweepDto | null;
  /**
   * Phase 2 wave P2-3 (weekly org narrative) — the narrative this run
   * produced, for a `narrative`-profile run that reached a
   * `submit_narrative` outcome. Null for every `full`/`verdict`/`sweep`
   * run and for a narrative run that has not produced one. Additive nullable
   * field — does NOT bump `AI_AGENT_RUN_DTO_SCHEMA_VERSION` (same rule as
   * `alertVerdict`/`sweep` above).
   */
  narrative: AiAgentRunNarrativeDto | null;
  /**
   * Phase 2 wave P2-3 — the `report_runs` row this run materialised its
   * narrative into, when it did. Duplicated from `narrative.reportRunId` on
   * purpose: the runs UI links straight to the generated report without
   * having to reach through a nullable sub-object, and a run whose narrative
   * projection was dropped (a legacy outcome row) can still carry the link.
   * Additive nullable field — does NOT bump the DTO schema version.
   */
  reportRunId: string | null;
  /** Live progress beats (spec §5.8). Always an array — `[]` for a finished
   *  run whose one-hour window has expired, and for every run from before this
   *  field existed. Additive: does NOT bump AI_AGENT_RUN_DTO_SCHEMA_VERSION. */
  progress: AiAgentRunProgressEntryDto[];
  /**
   * Fleet Designer (W01) — the report this run produced, for a
   * `design`-profile run that reached a `submit_fleet_design` outcome. Null
   * for every non-design run and for a design run that has not produced one.
   * Additive nullable field — does NOT bump `AI_AGENT_RUN_DTO_SCHEMA_VERSION`
   * (same rule as `alertVerdict`/`sweep`/`narrative` above).
   */
  fleetDesign: AiAgentRunFleetDesignDto | null;
  /**
   * AI patch agent (W01) — the patch plan this run produced, for a
   * `patch`-profile run that reached a `submit_patch_plan` outcome. Null for
   * every non-patch run and for a patch run that has not produced one.
   * Additive nullable field — does NOT bump `AI_AGENT_RUN_DTO_SCHEMA_VERSION`
   * (same rule as `alertVerdict`/`sweep`/`narrative`/`fleetDesign` above).
   */
  patch: AiAgentRunPatchDto | null;
  /**
   * Execution plane W04 — the outcome an `analysis`-profile run submitted via
   * `submit_analysis`. Null for every other profile and for an analysis run
   * that has not produced one. Additive nullable field — does NOT bump
   * `AI_AGENT_RUN_DTO_SCHEMA_VERSION` (same rule as the siblings above).
   *
   * `proposedActions` inside it are PROPOSALS a technician turns into intents
   * through the normal approval flow; nothing in the run executed them, and
   * nothing downstream of this DTO may treat them as approved.
   */
  analysis: AnalysisOutcomeDto | null;
  /**
   * Execution plane W04 — sandbox compute billed to this run, in cents. 0 for
   * every run that never created a sandbox (including every non-analysis
   * profile), which is why it is a plain number rather than nullable: "no
   * sandbox" and "a sandbox that cost nothing" are the same answer to the
   * only question the UI asks.
   */
  computeCents: number;
  /**
   * Execution plane W04 — true when the provider could not report usage and
   * the run settled at its RESERVATION rather than at measured usage (spec
   * §9). The run page renders a worst-case 25¢ differently from a measured
   * 12¢; without this flag the two are indistinguishable and a support
   * question about a bill has no answer. Always present, `false` for every
   * run that measured.
   */
  computeUsageEstimated: boolean;
  /**
   * #4248 W03 (AI Scorecard, OD-7 B) — how the narrative's EMAIL delivery
   * went, for a `narrative`-profile run that materialised an artifact. Null
   * for every other run. COUNTS ONLY: a skipped count is a small authority
   * oracle, acceptable to someone who already holds `ai_agents:read` on the
   * run; the recipients themselves are never named. Non-null whenever the run
   * produced an artifact — including with `total: 0`, so a failed recipient
   * lookup (`recipientsUnresolved`) is still visible.
   * Additive nullable field — does NOT bump `AI_AGENT_RUN_DTO_SCHEMA_VERSION`.
   */
  narrativeDelivery: AiAgentRunNarrativeDeliveryDto | null;
  /**
   * Execution plane W05 (spec §5.8) — artifacts this run produced or captured,
   * newest first. Empty for every run that produced none. The previews are RAW
   * customer bytes: text-escape before rendering, never
   * `dangerouslySetInnerHTML` (spec §8).
   * Additive and ALWAYS PRESENT — does NOT bump
   * `AI_AGENT_RUN_DTO_SCHEMA_VERSION`.
   */
  artifacts: AiRunArtifactDto[];
  /**
   * Execution plane W05 (spec §5.8, §6.2) — the sandbox and its step
   * transcript, or null when the run never created one.
   * Additive nullable field — does NOT bump `AI_AGENT_RUN_DTO_SCHEMA_VERSION`.
   */
  workspace: AiAgentRunWorkspaceDto | null;
  /**
   * Wisp analysis sessions W06 — the run this one continued from
   * (`ai_agent_runs.continued_from_run_id`). Null for a run that continues
   * nothing, and once that prior run is deleted.
   * Additive nullable field — does NOT bump `AI_AGENT_RUN_DTO_SCHEMA_VERSION`.
   */
  continuedFromRunId: string | null;
  /**
   * Wisp analysis sessions W06 — the first run of this run's chain. Null on a
   * run that continues nothing, INCLUDING a root that was continued later
   * (its chain is still listed in `chain`).
   * Additive nullable field — does NOT bump `AI_AGENT_RUN_DTO_SCHEMA_VERSION`.
   */
  chainRootRunId: string | null;
  /**
   * Wisp analysis sessions W06 — 0 for a root or unchained run. A plain number
   * for the same reason as `computeCents`: "no chain" and "depth 0" are the
   * same answer. Additive — does NOT bump `AI_AGENT_RUN_DTO_SCHEMA_VERSION`.
   */
  chainDepth: number;
  /**
   * Wisp analysis sessions W06 — the analysis goal (`trigger_ref.goal`), capped
   * at `AI_AGENT_RUN_GOAL_MAX_CHARS`. Model-written text: render as a text
   * node only. Null for every non-analysis run.
   * Additive nullable field — does NOT bump `AI_AGENT_RUN_DTO_SCHEMA_VERSION`.
   */
  analysisGoal: string | null;
  /**
   * Wisp analysis sessions W06 — the frozen device scope. Null for every
   * non-analysis run and for an analysis run with no frozen device list.
   * Additive nullable field — does NOT bump `AI_AGENT_RUN_DTO_SCHEMA_VERSION`.
   */
  analysisScope: AiAgentRunAnalysisScopeDto | null;
  /**
   * Wisp analysis sessions W06 — every run of this run's chain, ordered by
   * depth, then queued time, then id; at most `AI_AGENT_RUN_CHAIN_MAX_STEPS`.
   * Null unless the chain has at least two runs.
   * Additive nullable field — does NOT bump `AI_AGENT_RUN_DTO_SCHEMA_VERSION`.
   */
  chain: AiAgentRunChainStepDto[] | null;
}

/** See `AiAgentRunDetailDto.narrativeDelivery`. */
export interface AiAgentRunNarrativeDeliveryDto {
  total: number;
  sent: number;
  /**
   * Permanently not delivered. Deliberately NOT called "skipped (insufficient
   * authority)": the same terminal state is reached by an authority refusal,
   * by a recipient with no usable address, AND by a hard provider refusal, so
   * naming one cause would send a technician to investigate permissions when
   * the real problem is a missing address or a mail-provider error.
   */
  refused: number;
  /** Not delivered YET — still queued or mid-send; the reconciler retries. */
  pending: number;
  /** Provider outcome ambiguous — never auto-replayed; a human decision. */
  unknown: number;
  /**
   * The recipient lookup itself failed, so the narrative was stored with ZERO
   * delivery rows and nobody was emailed. Without this, the run detail cannot
   * tell that apart from an org that deliberately has no recipients — and the
   * weekly report reaches nobody in silence.
   */
  recipientsUnresolved: boolean;
}

/**
 * Phase 2 wave P2-1 (alert verdicts), Task 14 — the safe projection of one
 * LIVE `ai_alert_verdicts` row carried on `GET /alerts` (list), `GET
 * /alerts/:id` (detail), and a correlation group's `GET
 * /correlations/:groupId` detail. Deliberately NOT `AiAgentRunAlertVerdictDto`
 * (the run-detail projection above): that DTO is built from the in-flight
 * `AlertVerdictOutcome` + this file's own `intentInfo` bookkeeping, neither of
 * which is available where the alerts API attaches this — only the persisted
 * `ai_alert_verdicts` row is. In particular `suggestedAction.disposition`
 * (was a Tier-2 intent actually created?) is NOT reproduced here: answering
 * that cheaply would require re-reading the verdict's owning run row, which
 * this call site never loads. `suggestedIntentId` alone (present only when an
 * intent WAS created and linked back) is what the alerts UI has to work with.
 *
 * `confidence` is `Number(...)` of the `numeric(3,2)` column — never the raw
 * Postgres string. `feedback`/`suggestedIntentId` mirror the row verbatim
 * (both already nullable, already display-safe — no raw tool payload lives on
 * this table at all, unlike `ai_agent_runs.outcome`).
 */
export interface AlertAiVerdictSummaryDto {
  id: string;
  classification: AiAlertVerdictClassification;
  confidence: number;
  rationale: string;
  patternKind: AiAlertVerdictPattern['kind'] | null;
  feedback: 'up' | 'down' | null;
  /**
   * User id that recorded `feedback` (the CAS-guarded write in
   * `recordVerdictFeedback`), or null before anyone has voted. Mirrored
   * verbatim from the row — always a raw id, never a display name. #4445.
   */
  feedbackBy: string | null;
  /**
   * Display name for `feedbackBy`, resolved the same way
   * `acknowledgedByName`/`resolvedByName` are (`routes/alerts/actorNames.ts`,
   * #3966) so the verdict badge can show WHO already voted instead of a raw
   * uuid, and so a same-org tech gets a clear "taken by X" instead of a bare
   * 409. Optional (not just nullable): only the alerts list/detail routes
   * resolve it today — `projectAlertAiVerdictSummary` itself never sets this
   * key, since it has no join to `users` available. Other callers (e.g. the
   * correlation group detail route) omit the key entirely; that surface
   * doesn't render the badge yet (#4187 P2-1 follow-up "group-detail
   * badge"), so there is nothing to enrich. #4445.
   */
  feedbackByName?: string | null;
  suggestedIntentId: string | null;
  createdAt: string;
}
