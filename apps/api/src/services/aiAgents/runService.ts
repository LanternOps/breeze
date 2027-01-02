import { randomUUID } from 'node:crypto';
import { withHonestRunVerdict } from './runVerdict';
import { and, count, eq, gte, inArray, isNotNull, isNull, lt, or, sql, sum } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { AI_AGENT_LIMIT_DEFAULTS, dailyBudgetShareBucket, isAtDailyBudgetShare } from '@breeze/shared';
import type {
  AgentRunVerdict,
  AiAgentEscalationRole,
  AiAgentKind,
  AiAgentLimits,
  AiAgentPolicySnapshot,
  AiAgentRecipients,
  AiAgentRunProfile,
  AiAgentRunStatus,
  AiAgentTriggerKind,
  AiAgentTriggers,
} from '@breeze/shared';
import { envFlag, isHosted, wispActingAvailable } from '../../config/env';
import { agentRunModelRole } from './agentModelRole';
import { ASSESSMENT_MAX_CONCURRENT_RUNS, ASSESSMENT_MAX_RUNS_PER_HOUR } from './assessmentProfile';
import { TROUBLESHOOT_MAX_CONCURRENT_RUNS, TROUBLESHOOT_MAX_RUNS_PER_HOUR } from './troubleshootProfile';
import { TICKET_WORK_MAX_CONCURRENT_RUNS, TICKET_WORK_MAX_RUNS_PER_HOUR } from './ticketWorkProfile';
import { MAX_TICKET_WORK_RUNS_PER_TICKET, ticketWorkRunCountQuery } from './ticketWorkRunCounts';
import { dailyBudgetShareScope, startOfUtcDay } from './dailyBudgetShare';
import { PG_UUID_REGEX } from '../../utils/uuid';
import {
  db,
  getCurrentDbAccessContext,
  runOutsideDbContext,
  withDbTransaction,
  withSystemDbAccessContext,
} from '../../db';
// Direct module imports, NOT the ../../db/schema barrel: this module is the
// admission gate every trigger path calls, and pulling the barrel would force
// every partial-mock unit test of those paths to stub the whole schema surface.
import {
  aiAgents, aiAgentRuns, type AiAgentRunRow, type AiAgentRunStagedInputs,
  type AiRunExportGrants, type AnalysisScopeKind,
} from '../../db/schema/aiAgents';
import { resolveAnalysisFrame } from './analysisFrame';
import { ANALYSIS_SETTLED_STATUSES, chainCommittedCents, chainRootOf } from './analysisContinuation';
import { aiBudgets } from '../../db/schema/ai';
import { devices } from '../../db/schema/devices';
import { executionGroupsAmong } from '../executionGroupMembers';
import { organizations } from '../../db/schema/orgs';
import { tickets } from '../../db/schema/portal';
import {
  checkBudget, checkComputeCredits, reserveComputeCents, settleComputeCents, type AiBillingSource,
} from '../aiCostTracker';
import { WORKSPACE_TOOL_NAMES } from '../workspace/workspaceToolNames';
import { deploymentRegion } from '../workspace/workspacePaths';
import { isWorkspaceBreakerOpen } from '../workspace/workspaceBreaker';
import { isToolAllowlisted } from './toolAllowlist';
import { isDeviceInMaintenanceWindow } from '../deploymentEngine';
import { checkDeviceMaintenanceWindow } from '../featureConfigResolver';
import { publishEvent } from '../eventBus';
import { captureException } from '../sentry';
import type { ResolvedModel } from '../aiModels/resolveModel';
import { admissionServedColumns } from './admissionFailover';
import { notifyModelBlocked } from './modelBlocked';
import { isCircuitOpen, isTerminalRunStatus, recordRunTerminal } from './agentCircuit';
import {
  RUN_TERMINAL_OUTBOX_TRANSITION_SEQ,
  enqueueTaskOutbox,
} from '../aiOperator/taskOutbox';
import { assertDepthOneRequester, lineageFor } from './grantDepthGuard';
import { AgentRunOwnershipError, assertRunOwnership } from './agentAuthContext';
import { resolveEffectiveAgentSystem } from './effectivePolicy';
import {
  assertWithinCeiling,
  ceilingSiteIdsForOrg,
  CeilingViolationError,
  GrantInactiveError,
  resolveGrantCeiling,
  WISP_CHAT_CALLABLE_AGENT_DENIED_ACTIONS,
  type GrantCeiling,
} from '../wisp/grantAuthority';
import { resolveAssessmentAutonomy, termsFromCeiling } from '../wisp/assessmentAutonomy';
import { agentRunMatchesResourceScope } from './runResourceScope';
import { recordAgentRunSkip } from './skipVisibility';
import { closeAgentRunSession, reconcileHungExecutions } from './executionLedger';

/**
 * Which `AiAgentLimits` field is enforced where. Every field must appear in
 * this list — an unenforced cap is an unbounded agent (self-review item 3).
 *
 *  - maxConcurrentRuns     — HERE (admission rule 6)
 *  - maxRunsPerHour        — HERE (admission rule 6)
 *  - maxBudgetCentsPerDay  — HERE (admission rule 7), per agent per org;
 *                            rule 7a also holds verdicts, alert-started full
 *                            triage and Wisp assessments to
 *                            AI_AGENT_DAILY_BUDGET_SHARE_PERCENT of it each
 *                            (#12950, dailyBudgetShare.ts)
 *  - cooldownSeconds       — HERE (admission rule 5), policy root not `limits`
 *  - maxTurnsPerRun        — run loop (`aiAgentRunner`, Task 4)
 *  - maxBudgetCentsPerRun  — run loop (SDK `maxBudgetUsd`)
 *  - wallClockSeconds      — run loop (abort controller)
 *  - maxDevicesPerRun      — NOT ENFORCED, and nothing reads it: runs are
 *                            single-device (`CreateAgentRunInput.deviceId` is
 *                            one id, not a list). It stays in the policy type,
 *                            default and validator so stored snapshots and API
 *                            payloads remain valid; the web no longer shows it
 *                            (#12955). The caps that really bound device reach
 *                            are `maxUnattendedDevicesPerSweep` (per sweep
 *                            occurrence), `maxFleetPercentPerDay` and, for
 *                            analysis runs, `analysisMaxInputDevicesPerRun` /
 *                            `analysisMaxFrameDevices` (both in this file's
 *                            analysis admission, step 4d). Enforce it when
 *                            fleet-wide action runs land (#4173).
 *  - maxFleetPercentPerDay — policyDecide.ts (`attemptPolicyDecision`, via
 *                            `computeExposureBudget`: distinct devices with an
 *                            unattended decision in the trailing 24 h, against
 *                            `floor(fleet * pct / 100)`), and the sweep cohort
 *                            walk in sweepActCohort.ts.
 *  - maxActionsPerRun      — actRevalidation.ts (step 5: reserves a slot per
 *                            dispatched action against the LIVE cap, before
 *                            dispatch).
 *  - maxPolicyDecisionsPerDay — policyDecide.ts (`attemptPolicyDecision`,
 *                            `day_cap_exceeded`, via `computeExposureBudget`),
 *                            and the sweep cohort walk in sweepActCohort.ts
 *                            (`day_cap`).
 *  - maxConsecutiveFailures — agentCircuit.ts via transitionRunStatus (wave 6
 *                            PR 2, #3828): the field ships in this task so
 *                            partners can pre-configure it and every
 *                            snapshot from now on carries it; the circuit
 *                            breaker itself (recordRunTerminal, the
 *                            terminalization chokepoint) is a later task in
 *                            this same PR.
 *  - maxVerdictRunsPerHour — HERE (admission rule 6b), verdict-profile runs
 *                            only — counted separately from maxRunsPerHour, so
 *                            verdict volume cannot use up full-profile runs'
 *                            hourly RATE. Spend is separate: every profile
 *                            draws on the one maxBudgetCentsPerDay pot (rule
 *                            7), and verdicts are held to their share of it by
 *                            rule 7a (#12950), not by this cap.
 *  - maxConcurrentVerdictRuns — HERE (admission rule 6b), verdict-profile runs
 *                            only — counted separately from maxConcurrentRuns.
 *  - verdictBudgetCentsPerRun — run loop (verdictLimits(), verdictProfile.ts):
 *                            substitutes for maxBudgetCentsPerRun on a
 *                            verdict-profile run; not enforced here.
 *  - maxSweepRunsPerHour   — HERE (admission rule 6b, via profileCaps()),
 *                            sweep-profile runs only — counted separately
 *                            from maxRunsPerHour/maxVerdictRunsPerHour so
 *                            scheduled-sweep volume can never starve either.
 *  - maxConcurrentSweepRuns — HERE (admission rule 6b, via profileCaps()),
 *                            sweep-profile runs only — counted separately
 *                            from maxConcurrentRuns/maxConcurrentVerdictRuns.
 *  - sweepBudgetCentsPerRun — run loop (sweepLimits(), sweepProfile.ts):
 *                            substitutes for maxBudgetCentsPerRun on a
 *                            sweep-profile run; not enforced here.
 *  - sweepMaxTurns         — run loop (sweepLimits(), sweepProfile.ts):
 *                            substitutes for maxTurnsPerRun on a sweep-profile
 *                            run; not enforced here.
 *  - maxConcurrentNarrativeRuns — HERE (admission rule 6b, via profileCaps()),
 *                            narrative-profile runs only — counted separately
 *                            from maxConcurrentRuns/maxConcurrentVerdictRuns/
 *                            maxConcurrentSweepRuns (phase 2 P2-3).
 *  - maxNarrativeRunsPerHour — HERE (admission rule 6b, via profileCaps()),
 *                            narrative-profile runs only — counted separately
 *                            from every other per-hour cap, so the weekly
 *                            narrative can never starve sweeps or verdicts
 *                            (or be starved by them).
 *  - narrativeBudgetCentsPerRun — run loop (narrativeLimits(),
 *                            narrativeProfile.ts): substitutes for
 *                            maxBudgetCentsPerRun on a narrative-profile run;
 *                            not enforced here.
 *  - narrativeMaxTurns     — run loop (narrativeLimits(),
 *                            narrativeProfile.ts): substitutes for
 *                            maxTurnsPerRun on a narrative-profile run; not
 *                            enforced here.
 *  - maxConcurrentTriageRuns — HERE (admission rule 6b, via profileCaps()),
 *                            triage-profile runs only — counted separately
 *                            from every other per-run-shape concurrency cap
 *                            above (phase 2 P2-4).
 *  - maxTriageRunsPerHour  — HERE (admission rule 6b, via profileCaps()),
 *                            triage-profile runs only — counted separately
 *                            from every other per-hour cap, so ticket triage
 *                            can never starve, or be starved by, sweeps,
 *                            verdicts or narratives.
 *  - triageBudgetCentsPerRun — run loop (triageLimits(), triageProfile.ts):
 *                            substitutes for maxBudgetCentsPerRun on a
 *                            triage-profile run; not enforced here.
 *  - triageMaxTurns        — run loop (triageLimits(), triageProfile.ts):
 *                            substitutes for maxTurnsPerRun on a
 *                            triage-profile run; not enforced here.
 *  - maxConcurrentDesignRuns — HERE (admission rule 6b, via profileCaps()),
 *                            design-profile runs only — counted separately
 *                            from every other per-run-shape concurrency cap
 *                            above (Fleet Designer W01).
 *  - maxDesignRunsPerDay   — HERE (admission rule 6b, via profileCaps()),
 *                            design-profile runs only, over a 24-HOUR window
 *                            rather than the hourly window every other
 *                            profile uses (`caps.windowMs`) — a design run is
 *                            a scheduled-at-most-monthly, expensive-relative-
 *                            to-a-sweep report, so an hourly rate cap would
 *                            be meaningless; a daily one bounds manual-trigger
 *                            abuse without needing its own bespoke plumbing.
 *  - designBudgetCentsPerRun — run loop (designLimits(), designProfile.ts):
 *                            substitutes for maxBudgetCentsPerRun on a
 *                            design-profile run; not enforced here.
 *  - designMaxTurns        — run loop (designLimits(), designProfile.ts):
 *                            substitutes for maxTurnsPerRun on a
 *                            design-profile run; not enforced here.
 *  - maxConcurrentPatchRuns — HERE (admission rule 6b, via profileCaps()),
 *                            patch-profile runs only — counted separately
 *                            from every other per-run-shape concurrency cap
 *                            above (AI patch agent W01).
 *  - maxPatchRunsPerDay    — HERE (admission rule 6b, via profileCaps()),
 *                            patch-profile runs only, over the same 24-HOUR
 *                            window as design: a patch run is once a day per
 *                            org plus the occasional manual "Run now".
 *  - patchBudgetCentsPerRun — run loop (patchLimits(), patchProfile.ts):
 *                            substitutes for maxBudgetCentsPerRun on a
 *                            patch-profile run; not enforced here.
 *  - patchMaxTurns         — run loop (patchLimits(), patchProfile.ts):
 *                            substitutes for maxTurnsPerRun on a
 *                            patch-profile run; not enforced here.
 *  - maxUnattendedDevicesPerSweep — persistSweepFindings' readiness-cohort
 *                            walk (sweepActCohort.ts, #4442 W05): bounds how
 *                            many DISTINCT devices one sweep occurrence may
 *                            mint act-eligible. Merged with min.
 *  - sweepPromoteThreshold — graduationService.evaluateEligibility (#4442
 *                            W05): an extra bar, on top of promoteThreshold,
 *                            over verified evidence from SWEEP-minted
 *                            intents only. Merged with max.
 *  - taskDeadlineHours     — AI Operator admission (taskService.ts
 *                            admitServiceRecoveryTask via taskDeadline.ts,
 *                            recipe library E2 #6167): caps the recipe's
 *                            deadline and any requested one. Merged with min.
 *  - taskMaxReasoningRuns  — AI Operator dispatch (taskCoordinator.ts
 *                            admitReasoningRun via taskLimits.ts, #6590):
 *                            the narrower of this and the recipe's
 *                            bounds.maxReasoningRuns. Merged with min.
 *  - taskMaxMutationAttemptsPerTarget — AI Operator dispatch (taskCoordinator
 *                            advanceVerify via taskLimits.ts, #6590): the
 *                            narrower of this and bounds.maxMutationAttempts
 *                            gates every retry after a mutation. Merged with min.
 *  - taskMaxBudgetCents    — AI Operator dispatch (admitReasoningRun via
 *                            taskLimits.ts, #6590): sum of cost_cents over
 *                            the task's runs; a new run is refused once it
 *                            reaches the ceiling. A run in flight is not cut
 *                            short — per-run and per-day caps above still
 *                            bound each run. Merged with min.
 *  - taskMaxActiveTargets  — AI Operator admission (taskService.ts via
 *                            taskLimits.ts, #6590): the targets a task is
 *                            admitted with (exactly one today). Merged with min.
 *  - taskMaxPendingPerOrg  — AI Operator admission (taskService.ts via
 *                            taskLimits.ts, #6590): non-terminal tasks in the
 *                            org, counted under a per-org advisory lock;
 *                            refusal is the route's 429. Merged with min.
 *  - maxConcurrentResearchRuns — HERE (admission rule 6b, via profileCaps()),
 *                            research-profile runs only — counted separately
 *                            from every other per-run-shape concurrency cap
 *                            above (AI Suggested Fixes W2).
 *  - maxResearchRunsPerHour — HERE (admission rule 6b, via profileCaps()),
 *                            research-profile runs only — counted separately
 *                            from every other per-hour cap.
 *  - maxAutoResearchRunsPerHour — HERE (admission rule 6c): caps AUTO research
 *                            (trigger_kind 'alert') per org under the
 *                            (agent, org) advisory lock; 0 disables auto research.
 *  - researchQuickMaxTurns / researchDeepMaxTurns — run loop (researchLimits(),
 *                            researchProfile.ts): substitute for maxTurnsPerRun
 *                            on a research-profile run, keyed by depth; not
 *                            enforced here.
 *  - researchQuickBudgetCentsPerRun / researchDeepBudgetCentsPerRun — run loop
 *                            (researchLimits(), researchProfile.ts): substitute
 *                            for maxBudgetCentsPerRun on a research-profile
 *                            run, keyed by depth; not enforced here.
 *  - analysisMaxChainDepth — HERE (admission step 4d, analysis only, under the
 *                            analysis-compute lock): longest continuation
 *                            chain, in links from the root. Merged with min.
 *  - analysisMaxChainRuns  — HERE (admission step 4d, analysis only, under the
 *                            analysis-compute lock): runs per chain, root
 *                            included. Merged with min.
 *  - analysisMaxChainBudgetCents — HERE (admission step 4d, analysis only,
 *                            under the analysis-compute lock): total spend of
 *                            one chain, in cents. Merged with min.
 */

export interface CreateAgentRunInput {
  orgId: string;
  /**
   * Prompt template version stamped on `ai_agent_runs.prompt_version` for runs
   * that are not task continuations (e.g. triage). `task.promptVersion` wins.
   */
  promptVersion?: string;
  kind: AiAgentKind;
  triggerKind: AiAgentTriggerKind;
  deviceId: string | null;
  alertId?: string | null;
  triggerEventId?: string | null;
  triggerRef?: Record<string, unknown>;
  /** Present for alert triggers; evaluated against policy.triggers. */
  alertContext?: {
    severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
    ruleId: string | null;
    siteId: string | null;
    deviceTags: string[];
    /**
     * AI patch agent W04 (#5750) — the alert's TEMPLATE category, resolved
     * by the caller (`classifyAlertAsPatchWork`), evaluated against
     * `triggers.alertCategories`. `null`/absent = could not be resolved,
     * which fails a non-empty filter (same as `ruleId: null` vs
     * `alertRuleIds`).
     */
    category?: string | null;
    /**
     * AI patch agent W04 (#5750) — for a DEVICE-LESS reactive patch run
     * (`deviceId: null`, rule 8a), the alert's device, so `deviceGroupIds`
     * judges the device the alert is about instead of failing on "no
     * device". Never used for pinning, ownership or maintenance checks —
     * those stay keyed on `deviceId`.
     */
    focusDeviceId?: string | null;
    /**
     * #6749 — the alert's `context.source` (e.g. `'warranty_evaluator'`),
     * resolved by the caller from `alerts.context ->> 'source'`. Used ONLY
     * for the unconditional lifecycle-source exclusion below — never a
     * caller-configurable filter, unlike every other field here. `null`/
     * absent means "not a lifecycle-sourced alert" and never trips the
     * exclusion (fail-open by design: an unresolved source must not block
     * an otherwise-matching fault alert from triage).
     */
    source?: string | null;
  };
  /**
   * The triggering ticket for `triggerKind: 'ticket'` runs (wave 6 PR 3,
   * #3828). Ticket runs carry no device — `deviceId` is always null for
   * them — so this is the run's only trigger-target identity.
   */
  ticketId?: string | null;
  /**
   * Wave 6 PR 3 review follow-up (#3828) — the triggering ticket's category/
   * priority, evaluated against `policy.triggers.ticketCategories`/
   * `ticketPriorities` (`evaluateTicketTriggerFilters` below), same shape as
   * `alertContext` above: the CALLER (`ticketHelpdeskSubscriber.ts`) loads
   * the ticket row and passes its narrowing-relevant fields in, rather than
   * this module re-reading the ticket itself.
   */
  ticketContext?: {
    category: string | null;
    categoryId: string | null;
    priority: 'low' | 'normal' | 'high' | 'urgent';
  };
  /**
   * The triggering canonical incident for `triggerKind: 'anomaly'` runs
   * (wave 6 PR 4, #3828 Task 3). Unlike ticket runs, anomaly runs ARE
   * device-bound — `deviceId` above is the incident's device, so the run
   * still passes device pinning / site-scope / maintenance-window checks.
   */
  anomalyIncidentId?: string | null;
  /**
   * Evaluated against `policy.triggers.anomalyTypes`/`metricNames`/
   * `minAnomalyScore` (`evaluateAnomalyTriggerFilters` below) plus the same
   * device-bound narrowing filters `evaluateAgentTriggerFilters` applies to
   * an alert trigger (siteIds/deviceGroupIds/deviceTags) — same shape as
   * `alertContext`/`ticketContext` above: the CALLER
   * (`metricAnomalySubscriber.ts`) loads the incident + device row and
   * passes the narrowing-relevant fields in, rather than this module
   * re-reading them itself.
   */
  anomalyContext?: {
    anomalyType: string;
    metricNames: string[];
    peakScore: number;
    siteId: string | null;
    deviceTags: string[];
  };
  /** e.g. `alert:${alertId}`, `manual:${randomUUID()}`. Unique per org. */
  dedupeKey: string;
  /**
   * AI Suggested Fixes W3 — supplied ONLY by the automation `ai_triage` lane.
   * Asked after every opt-out gate (kill switch, enabled, mode, resource
   * scope, circuit, trigger filters, model availability, maintenance), and
   * only when the run would
   * start in shadow: true means fix memory would attach a proven fix for this
   * alert, so a shadow full run is skipped (`proven_fix_available`) and the
   * caller attaches the fix instead. Never consulted in act mode. Runs inside
   * admission's system context; it must open no context of its own and must
   * not write. A throw is treated as false (the run is admitted as before).
   */
  provenFixProbe?: () => Promise<boolean>;
  /**
   * AI Operator task linkage (#5205 W06, spec §6.2). TRUSTED INTERNAL INPUT —
   * `taskCoordinator.ts` is the only producer, and no HTTP surface may build
   * it: the three columns it stamps are the admission identity that
   * `ai_agent_runs_task_admission_uq` enforces one run per, so a caller that
   * could choose them could mint a second reasoning attempt against someone
   * else's task.
   *
   * Spec §6.2: "All continuation runs go through createAndEnqueueAgentRun.
   * Extend its trusted internal input with task context rather than injecting
   * it through arbitrary triggerRef JSON." This field IS that extension —
   * deliberately a typed sibling of `dedupeKey`, not a blob inside
   * `triggerRef`, so it cannot be set by anything that merely forwards a
   * caller's trigger payload.
   *
   * `agentId` is the agent PINNED at admission. Spec §6.2: "The pinned agent
   * ID must match the resolved effective agent; a replacement same-kind agent
   * cannot inherit the task." A mismatch is an `ownership_mismatch` skip, not
   * a silent re-point.
   */
  task?: {
    taskId: string;
    taskStepKey: string;
    attemptOrdinal: number;
    agentId: string;
    /** Prompt template version, recorded per spec §6.2's accepted-drift rule. */
    promptVersion: string;
  };
  /**
   * Phase 2 wave P2-1 (alert verdicts). `'full'` (the default when omitted)
   * is the pre-existing run shape; `'verdict'` is a lighter-weight run scoped
   * to producing one `ai_alert_verdicts` row instead of a full triage/patch/
   * helpdesk turn. Admission counts a verdict run against its OWN
   * concurrency/rate caps (`maxConcurrentVerdictRuns`/`maxVerdictRunsPerHour`)
   * and skips the cooldown step entirely — see step 5/6b below.
   */
  profile?: AiAgentRunProfile;
  /**
   * Set only for a verdict run evaluating a correlation group rather than a
   * single alert. `null`/omitted for every other run.
   */
  correlationGroupId?: string | null;
  /**
   * Phase 2 wave P2-2 (scheduled sweeps). Set for a `profile: 'sweep'` run
   * triggered by `ai_agent_schedules`; `null`/omitted for every other run.
   * Written straight to `ai_agent_runs.schedule_id` (step 9 insert below) —
   * this module does not validate it against the schedule's own org/agent,
   * that is the caller's (scheduleService.ts / the sweep dispatcher's)
   * responsibility, same posture as `alertId`/`ticketId`/`anomalyIncidentId`.
   */
  scheduleId?: string | null;
  /**
   * Execution plane W04 — the frozen inputs of a `profile: 'analysis'` run
   * (spec §7 step 1). `deviceIds` is the device SET dataset queries may span
   * (bounded by `analysisMaxInputDevicesPerRun`); `inputHandles` are artifact
   * handles a technician already gathered in chat under normal approval.
   * Both are written verbatim to `ai_agent_runs.staged_inputs` and are the
   * ONLY things `workspace_stage` will accept (spec §8 "Data minimisation").
   * Required for an `analysis` run; ignored for every other profile.
   *
   * Wisp analysis sessions W02: `scope` says what the frozen set is expanded
   * from. `devices` freezes `deviceIds` (bounded by
   * `analysisMaxInputDevicesPerRun`); `site` / `org` expand `siteId` / the
   * whole org HERE, under the live grant ceiling's site allowlist, bounded by
   * `analysisMaxFrameDevices` (step 4d). `scope` is required so every producer
   * chooses one.
   *
   * `exportGrants` is TRUSTED INTERNAL INPUT, like `grant` and `task`: the Wisp
   * analysis launcher computes it from the coordinator's live ceiling and it is
   * frozen verbatim into `staged_inputs.exportGrants`. Nothing may build it
   * from a request body.
   */
  analysis?: {
    scope: AnalysisScopeKind;
    siteId: string | null;
    deviceIds: string[];
    inputHandles: string[];
    exportGrants?: AiRunExportGrants;
    /**
     * Wisp analysis sessions W03 — TRUSTED INTERNAL INPUT, like `grant` and
     * `exportGrants`: this run continues `fromRunId`, whose chain root and
     * this run's depth the launcher derived. Step 4d re-reads the prior under
     * the admission locks, refuses a lineage that disagrees with it, enforces
     * the three chain bounds, and writes the lineage columns.
     */
    continuation?: { fromRunId: string; chainRootRunId: string; chainDepth: number };
  };
  /**
   * Wisp W02 (Wisp design §4.3, §4.5) — TRUSTED INTERNAL INPUT, like `task`:
   * the delegation grant and the revision this run is admitted under. Never
   * forwarded from a caller's payload. Admission step 1d resolves the live
   * ceiling (pinned revision ∩ the grantor's live authority) and skips
   * `grant_inactive` / `grant_org_out_of_ceiling`; the inserted run's
   * allowlist is intersected with the ceiling and the pair is stamped on the
   * row, so the run loop and release re-check the SAME pin.
   *
   * `requestedByRunId` is the depth guard's input (w00 A11): when set, it must
   * name Wisp's own assessment run (depth 0, profile `assessment`) under the
   * same grant and org; the inserted row is then a depth-1 specialist child
   * carrying the lineage. W07's `requestSpecialist.requestedByRunId` forwards it.
   */
  grant?: { grantId: string; grantRevisionId: string; requestedByRunId?: string | null };
}

// Wisp W02/W07 (w00 A11): the depth-one guard lives in a leaf module shared
// with Operator task admission; re-exported here, where W02 published it.
export { GrantDepthExceededError } from './grantDepthGuard';

export type AgentRunSkipReason =
  | 'kill_switch_off' | 'no_effective_agent' | 'agent_disabled' | 'mode_off'
  | 'circuit_open'
  | 'trigger_filter_mismatch' | 'maintenance_window' | 'cooldown'
  | 'max_concurrent_runs' | 'max_runs_per_hour' | 'org_budget_exceeded'
  | 'agent_daily_budget_exceeded' | 'duplicate' | 'ownership_mismatch'
  | 'device_not_in_org'
  // #12950 — an alert verdict, alert-started full triage run or Wisp
  // assessment refused because that shape has spent its share of the agent's
  // daily budget in this org (admission rule 7a). A spend event like
  // `agent_daily_budget_exceeded`, so it is published too.
  | 'agent_profile_daily_budget_exceeded'
  // AI Suggested Fixes W2 — research-profile volume guards.
  | 'max_concurrent_research_runs' | 'research_rate' | 'research_auto_cap'
  // Phase 2 wave P2-1 (alert verdicts) — the verdict-profile equivalents of
  // max_concurrent_runs/max_runs_per_hour, counted against
  // maxConcurrentVerdictRuns/maxVerdictRunsPerHour instead (admission rule
  // 6b). Deliberately NOT added to PUBLISHED_SKIP_REASONS below: these are
  // volume guards on a high-frequency, cheap run shape, not a policy event
  // worth a bus publish.
  | 'max_concurrent_verdict_runs' | 'verdict_rate'
  // Phase 2 wave P2-2 (scheduled sweeps) — the sweep-profile equivalents,
  // counted against maxConcurrentSweepRuns/maxSweepRunsPerHour instead
  // (admission rule 6b, via profileCaps()). Same posture as the verdict pair
  // above: deliberately NOT added to PUBLISHED_SKIP_REASONS — volume guards,
  // not policy events.
  | 'max_concurrent_sweep_runs' | 'sweep_rate'
  // Phase 2 wave P2-3 (weekly org narrative) — the narrative-profile
  // equivalents, counted against
  // maxConcurrentNarrativeRuns/maxNarrativeRunsPerHour instead (admission
  // rule 6b, via profileCaps()). Same posture as the verdict and sweep pairs
  // above: deliberately NOT added to PUBLISHED_SKIP_REASONS — volume guards
  // on a scheduled, low-frequency run shape, not policy events.
  | 'max_concurrent_narrative_runs' | 'narrative_rate'
  // Phase 2 wave P2-4 (ticket triage) — the triage-profile equivalents,
  // counted against maxConcurrentTriageRuns/maxTriageRunsPerHour instead
  // (admission rule 6b, via profileCaps()). Same posture as the verdict,
  // sweep and narrative pairs above: deliberately NOT added to
  // PUBLISHED_SKIP_REASONS — volume guards, not policy events.
  | 'max_concurrent_triage_runs' | 'triage_rate'
  // Fleet Designer (W01) — the design-profile equivalents, counted against
  // maxConcurrentDesignRuns/maxDesignRunsPerDay instead (admission rule 6b,
  // via profileCaps()). Same posture as the verdict/sweep/narrative/triage
  // pairs above: deliberately NOT added to PUBLISHED_SKIP_REASONS — a volume
  // guard on a scheduled-at-most-monthly, manually-triggerable run shape,
  // not a policy event worth a bus publish.
  | 'max_concurrent_design_runs' | 'design_rate'
  // AI patch agent (W01) — the patch-profile equivalents, counted against
  // maxConcurrentPatchRuns/maxPatchRunsPerDay (admission rule 6b, via
  // profileCaps()). Same posture as every pair above: deliberately NOT added
  // to PUBLISHED_SKIP_REASONS — volume guards on a scheduled shape.
  | 'max_concurrent_patch_runs' | 'patch_rate'
  // Wisp W05 — the assessment-profile equivalents, counted against the
  // ASSESSMENT_MAX_CONCURRENT_RUNS/ASSESSMENT_MAX_RUNS_PER_HOUR constants
  // (assessmentProfile.ts; admission rule 6b, via profileCaps()). Same
  // posture as every pair above: deliberately NOT added to
  // PUBLISHED_SKIP_REASONS — the wake coordinator's alert-storm coalescing
  // leans on them, so they are volume guards, not policy events.
  | 'max_concurrent_assessment_runs' | 'assessment_rate'
  // Wisp delegation W1 (#11084) — the device_troubleshooting volume guards
  // (TROUBLESHOOT_MAX_CONCURRENT_RUNS / TROUBLESHOOT_MAX_RUNS_PER_HOUR,
  // troubleshootProfile.ts). Not published, same posture as the pair above.
  | 'max_concurrent_troubleshoot_runs' | 'troubleshoot_rate'
  // #11084 — a device_troubleshooting admission without a grant; a caller
  // bug surfaced as a skip (same posture as assessment_requires_grant).
  | 'troubleshoot_requires_grant'
  // AI-run helpdesk loop W04 (#4176) — the ticket_work volume guards
  // (TICKET_WORK_MAX_CONCURRENT_RUNS / TICKET_WORK_MAX_RUNS_PER_HOUR,
  // ticketWorkProfile.ts), a pairing that lacks its ticket or device (a caller
  // bug), and the binding per-ticket checks taken under the per-ticket lock
  // (rule 4b3): one active run per ticket, at most
  // MAX_TICKET_WORK_RUNS_PER_TICKET runs per ticket, and the ticket still
  // linked to the device the run was admitted for. None is published: the
  // launcher turns each into a line on the ticket or a route refusal.
  | 'max_concurrent_ticket_work_runs' | 'ticket_work_rate' | 'ticket_work_requires_ticket_device'
  | 'ticket_work_run_active' | 'ticket_work_ceiling' | 'ticket_work_device_changed'
  // Wisp W05 — an assessment admitted without a grant (rule 2a). A caller
  // bug, surfaced as a skip rather than a throw so the wake coordinator never
  // wedges on it; not published (nothing an admin can act on).
  | 'assessment_requires_grant'
  // Execution plane W04 (spec §8). The first four are POLICY events, not
  // volume guards, so unlike every other profile's pair they ARE published:
  // a technician who launched an analysis and got nothing needs to see why.
  | 'analysis_not_available' | 'external_processing_disabled' | 'workspace_capability_missing'
  | 'analysis_region_unavailable'
  // Volume guards, counted against analysisMaxConcurrentRuns/
  // analysisMaxRunsPerHour — same posture as the profile pairs above,
  // deliberately NOT published.
  | 'max_concurrent_analysis_runs' | 'analysis_rate'
  // Spend guards for the COMPUTE leg (spec §5.6). Published: an org that has
  // burned its daily compute budget must be able to see that it did.
  | 'compute_budget_exceeded' | 'compute_credits_exhausted'
  // The frozen device SET is larger than `analysisMaxInputDevicesPerRun`.
  // Its OWN reason, not the pre-existing `device_not_in_org`: that one means
  // "you named a device that is not yours", which is a tenancy signal a
  // technician must never see for the entirely benign act of selecting too
  // many of their own devices. Published.
  | 'too_many_input_devices'
  // Wisp analysis sessions W02 — the site/org frame resolved at step 4d is
  // over `analysisMaxFrameDevices`, names a site outside the org or the grant's
  // site allowlist, or holds no eligible device. Published, like
  // `too_many_input_devices`: each is a policy outcome a technician acts on.
  | 'frame_too_large' | 'site_not_in_scope' | 'frame_empty'
  // Wisp analysis sessions W03 — a continuation's lineage disagrees with its
  // prior run (missing, another org/grant/profile, or a different root or
  // depth than the launcher derived): NOT published, it is a race or a caller
  // bug, not a policy event. The chain bounds (depth / run count, reserved
  // spend) ARE published: each names a limit a technician acts on.
  | 'analysis_continuation_not_found' | 'analysis_chain_too_long' | 'analysis_chain_budget_exceeded'
  // The sandbox backend's circuit breaker is open (R5, spec §9). Published:
  // a technician whose analysis will not start deserves to know the provider
  // is down rather than that they did something wrong.
  | 'workspace_unavailable'
  // AI model registry W03 (spec §9.1): the agent's model (its bound offering,
  // or the `ai_agents` assignment default) is not usable for this org right
  // now — disabled, outside the permitted set, unpriced, its connection down,
  // or the partner's registry cutover not done yet. Published: an admin has to
  // pick another model (recipients are also notified once per agent per day).
  | 'model_unavailable'
  // AI Suggested Fixes W3 (Q1 = C): a SHADOW full triage run skipped because
  // fix memory already has an attachable proven fix for the alert; the
  // automation lane attaches it instead. Not published: an expected,
  // memory-served outcome, not a policy event.
  | 'proven_fix_available'
  // Wisp W02 (admission step 1d): the pinned delegation grant is not usable
  // (paused / revoked / expired / grantor lost standing), or the run's org is
  // outside its live ceiling. Policy events — published.
  | 'grant_inactive' | 'grant_org_out_of_ceiling';

export type CreateAgentRunResult =
  | { created: true; run: AiAgentRunRow }
  | { created: false; skipped: AgentRunSkipReason };

export type CreateAgentRunOptions = {
  /**
   * #7187 — insert the ledger row but do NOT announce or enqueue it; return an
   * `enqueue()` continuation instead (the #3445 `deliver()` shape).
   *
   * For a caller that runs the gate inside a SYSTEM transaction that stays open
   * after the gate returns (the automation runtime's per-device claim
   * transaction). `inSystemDbContext` joins that transaction, so the row is
   * still uncommitted when step 10 would run: the runner's CAS out of `queued`
   * then matches nothing and the run is stranded until the stall reaper, and a
   * rollback leaves a job for a row that never existed. Such a caller passes
   * this flag and calls `enqueue()` after its transaction commits.
   */
  deferEnqueue?: boolean;
  /**
   * Called with the funding admission resolved for this run (step 3d), once
   * the agent's model is known. Lets a caller attach budget/credit denial
   * detail computed against the SAME funding admission used, instead of
   * re-resolving it (and risking disagreeing on a pinned offering).
   */
  onFundingResolved?: (funding: AiBillingSource) => void;
};

/**
 * The gate's result for a caller that passed `deferEnqueue`. `enqueue` is
 * present only on a created run; it performs step 10 (announce, enqueue, and
 * mark the row `enqueue_failed` if either fails) and resolves to the result an
 * immediate admission would have returned. It must run after the caller's
 * transaction has committed and with no ambient DB context.
 */
export type DeferredCreateAgentRunResult =
  | { created: true; run: AiAgentRunRow; enqueue?: () => Promise<CreateAgentRunResult> }
  | { created: false; skipped: AgentRunSkipReason };

/**
 * Enqueue seam. `jobs/aiAgentRunner` owns the BullMQ queue AND imports
 * `transitionRunStatus` from this module, so a static import here would close a
 * cycle between a service and a job module. Registering the enqueuer instead
 * keeps the cycle open, and keeps BullMQ/Redis out of the unit-test module
 * graph of the most heavily tested function in this wave.
 *
 * `jobs/aiAgentEnqueuer.ts` exports `registerAiAgentEnqueuer()`, which calls
 * `registerAgentRunEnqueuer(enqueueAgentRunJob)`; every entrypoint (`index.ts`,
 * `worker.ts`) MUST call `registerAiAgentEnqueuer()` explicitly during boot, in
 * every role (wave 3.5d-b, #4086 — this used to be a module-scope side effect
 * of importing `jobs/aiAgentRunner`, which the lazy worker registry no longer
 * guarantees gets imported in an `api`-role process). With no enqueuer
 * registered a run is inserted and then immediately marked `failed` with
 * `errorCode: 'enqueue_failed'` — loud, never a silently stuck `queued`.
 */
export type AgentRunEnqueuer = (runId: string) => Promise<{ enqueued: boolean; jobId?: string }>;

let agentRunEnqueuer: AgentRunEnqueuer | null = null;

export function registerAgentRunEnqueuer(enqueuer: AgentRunEnqueuer | null): void {
  agentRunEnqueuer = enqueuer;
}

/**
 * Same skip-if-already-system shape as `resolveEffectiveAgentSystem`: a bare
 * system wrapper is a no-op inside an ambient request context (so exit first),
 * and re-entering from an already-system worker context would take a SECOND
 * pooled connection while the first is still held, for no visibility gain.
 */
function inSystemDbContext<T>(fn: () => Promise<T>): Promise<T> {
  if (getCurrentDbAccessContext()?.scope === 'system') return fn();
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

/**
 * Org-pinned device-group lookup shared by every trigger-filter evaluator
 * below (`evaluateAgentTriggerFilters` today; the anomaly path, Task 3, reuses
 * it too): whether the device, in `orgId`, executes in one of `groupIds`
 * (`executionGroupsAmong`, the shared member reader). The org pin is explicit:
 * this runs inside a SYSTEM db context (see call sites), which bypasses RLS,
 * so the org scoping that RLS would otherwise provide has to be asserted in
 * the WHERE clause itself rather than assumed from context.
 *
 * Skipped entirely (no query) when `groupIds` is empty — the common case,
 * and consistent with every other narrowing filter's
 * undefined/empty-means-unrestricted convention costing nothing extra.
 */
async function deviceMatchesAnyGroup(
  deviceId: string,
  orgId: string,
  groupIds: readonly string[],
): Promise<boolean> {
  if (groupIds.length === 0) return true;
  return inSystemDbContext(async () => {
    // The org pin: a partner-wide group can hold devices of every organization
    // of its partner, so the device must be in this org.
    const [device] = await db.select({ id: devices.id }).from(devices)
      .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId))).limit(1);
    if (!device) return false;
    // A run acts on the device: a group matches only where the device executes
    // in it (stored member of an ordinary group, admitted to a reviewed one),
    // never through a refused group.
    return (await executionGroupsAmong(deviceId, groupIds)).length > 0;
  });
}

/**
 * Spec §5.3 trigger filters.
 *
 * Asymmetry is deliberate and load-bearing. `alertSeverities` is REQUIRED and
 * has NO spelling that means unrestricted: it is an explicit opt-in list, and
 * an empty one matches NOTHING (an agent with no severities selected must not
 * fire on everything). Every other filter here is optional and narrowing:
 * ABSENT means "all", and PRESENT — including `[]` — means "only these".
 *
 * `deviceGroupIds` (wave 6 PR 4, #3828 Task 1 — previously "deliberately NOT
 * evaluated", see git history for the old docstring): resolves group
 * membership via an org-pinned `device_group_memberships` lookup
 * (`deviceMatchesAnyGroup` above), so this function is now ASYNC. Blast-
 * radius decision recorded here rather than threading `deviceGroupIds`
 * through every caller-supplied context: at the time of this change there
 * was exactly one production call site (`createAndEnqueueAgentRun` below)
 * and one context-building caller (`automationRuntime.ts`, which does not
 * need to change at all) — awaiting here is strictly smaller than adding a
 * membership query to every current AND future caller that builds an
 * `alertContext`, and centralizes the lookup for Task 3's anomaly path to
 * reuse via `deviceMatchesAnyGroup` rather than re-implementing it.
 *
 * A non-empty `deviceGroupIds` passes iff `deviceId` is a member of ANY
 * listed group; `deviceId === null` (no device to check) fails the filter
 * whenever the list is non-empty, same treatment as `ctx.siteId === null`
 * above it.
 */
/**
 * #6749 — alert sources that are lifecycle/administrative (date-driven, not
 * fault-driven) and must NEVER admit a triage run, regardless of how the
 * agent's other filters are configured. Warranty alerts are graded
 * `info`/`low`/`medium` since #10371, but any agent whose `alertSeverities`
 * includes one of those levels would still admit them (an expired warranty is
 * worth seeing, never worth investigating), so severity alone can't exclude
 * them — every such fleet's warranty alerts would otherwise burn a full
 * triage run each.
 * Unconditional exclusion (not an opt-in `alertSources` filter) because
 * there is nothing for a triage agent to ever usefully do with one of these:
 * no tenant should have to remember to opt out per agent.
 */
const LIFECYCLE_ALERT_SOURCES: ReadonlySet<string> = new Set(['warranty_evaluator']);

/**
 * #11328 — alerts an AI agent raises about its OWN work: an unattended action
 * that failed verification (`actVerify.ts`) and a fix that did not hold
 * (`fixWatch.ts`). They publish `alert.triggered` so channels, routing and
 * escalation page a human, but they must never admit an agent run: a triage
 * agent in act mode would act on its own failure, fail again and raise a new
 * alert for the new run, a loop bounded only by cooldown, rate and budget
 * caps. Same reasoning as the automation-output guard in automationWorker.ts.
 * Unconditional, like the lifecycle set above.
 */
const AGENT_OUTPUT_ALERT_SOURCES: ReadonlySet<string> = new Set(['ai_agent_act_verify', 'ai_agent_fix_watch']);

export async function evaluateAgentTriggerFilters(
  triggers: AiAgentTriggers,
  ctx: NonNullable<CreateAgentRunInput['alertContext']>,
  deviceId: string | null,
  orgId: string,
): Promise<boolean> {
  if (ctx.source != null && (LIFECYCLE_ALERT_SOURCES.has(ctx.source) || AGENT_OUTPUT_ALERT_SOURCES.has(ctx.source))) return false;

  const severities = triggers.alertSeverities ?? [];
  if (!severities.includes(ctx.severity)) return false;

  const ruleIds = triggers.alertRuleIds ?? [];
  if (triggers.alertRuleIds !== undefined && (ctx.ruleId === null || !ruleIds.includes(ctx.ruleId))) return false;

  // AI patch agent W04 (#5750) — template category, beside alertRuleIds and
  // with its exact null semantics: an unresolved category fails a non-empty
  // filter rather than passing it.
  const categories = triggers.alertCategories ?? [];
  if (triggers.alertCategories !== undefined && (ctx.category == null || !categories.includes(ctx.category))) return false;

  const siteIds = triggers.siteIds ?? [];
  if (triggers.siteIds !== undefined && (ctx.siteId === null || !siteIds.includes(ctx.siteId))) return false;

  const deviceTags = triggers.deviceTags ?? [];
  if (triggers.deviceTags !== undefined && !deviceTags.some((tag) => ctx.deviceTags.includes(tag))) return false;

  const groupIds = triggers.deviceGroupIds ?? [];
  if (triggers.deviceGroupIds !== undefined) {
    if (groupIds.length === 0) return false;
    // W04: a device-less reactive patch run judges its FOCUS device.
    const groupDeviceId = deviceId ?? ctx.focusDeviceId ?? null;
    if (groupDeviceId === null) return false;
    if (!(await deviceMatchesAnyGroup(groupDeviceId, orgId, groupIds))) return false;
  }

  return true;
}

/**
 * Wave 6 PR 3 review follow-up (#3828) — ticket-trigger narrowing filters.
 * `ticketCategories`/`ticketPriorities` were validated and merged by
 * `effectivePolicy` since the original PR but never evaluated anywhere,
 * so a helpdesk agent fired on EVERY ticket created in the org regardless
 * of its configured filters. This mirrors `evaluateAgentTriggerFilters`
 * above: same narrowing (absent = unrestricted, empty = deny) convention as
 * `siteIds`/`deviceTags`, NOT `alertSeverities`' opt-in-list asymmetry —
 * `AiAgentTriggers.ticketCategories`/`ticketPriorities` are both declared
 * `undefined`-means-unrestricted in the validator (`.min(1)`-or-undefined).
 *
 * `ticketCategories` id-vs-name semantics: the validator does NOT constrain
 * entries to guid format (`z.array(z.string().trim().min(1).max(100))`),
 * unlike `alertRuleIds`/`siteIds`/`deviceGroupIds` (all `.string().guid()`)
 * — a deliberate signal that this field holds the ticket's free-text
 * `category` NAME (`tickets.category`, varchar(100)), not its `categoryId`
 * FK. Matching is per-value rather than picking one column ahead of time: a
 * configured value that parses as a UUID (`PG_UUID_REGEX` — same "would this
 * cast cleanly" pattern the FK-typed columns use elsewhere) is matched
 * against `ctx.categoryId`; every other value is matched against
 * `ctx.category` by exact string equality. This lets an operator configure
 * the filter with either category names or ids (the categories admin UI
 * exposes both) without the filter silently going inert for one or the
 * other.
 */
export function evaluateTicketTriggerFilters(
  triggers: AiAgentTriggers,
  ctx: NonNullable<CreateAgentRunInput['ticketContext']>,
): boolean {
  const categories = triggers.ticketCategories ?? [];
  if (triggers.ticketCategories !== undefined) {
    const matchesCategory = categories.some((value) => (
      PG_UUID_REGEX.test(value)
        ? ctx.categoryId !== null && value.toLowerCase() === ctx.categoryId.toLowerCase()
        : ctx.category !== null && value === ctx.category
    ));
    if (!matchesCategory) return false;
  }

  const priorities = triggers.ticketPriorities ?? [];
  if (triggers.ticketPriorities !== undefined && !priorities.includes(ctx.priority)) return false;

  return true;
}

/**
 * Wave 6 PR 4 (#3828 Task 3) — anomaly-trigger narrowing filters.
 *
 * `anomalyTypes`/`metricNames`/`minAnomalyScore` follow the same
 * narrowing (absent = unrestricted, empty = deny) convention as every OTHER filter
 * here — NOT `alertSeverities`' opt-in-list asymmetry — matching the
 * validator's `.min(1)`-or-undefined declaration for these fields
 * (`packages/shared/src/validators/aiAgents.ts`). `minAnomalyScore` is a
 * floor: the incident's `peakScore` must be `>=` it.
 *
 * The device-bound filters (`siteIds`/`deviceTags`/`deviceGroupIds`) are
 * evaluated with the EXACT same semantics `evaluateAgentTriggerFilters`
 * uses for an alert trigger — anomaly runs are device-bound too (unlike
 * ticket runs), so `deviceGroupIds` reuses `deviceMatchesAnyGroup` directly
 * rather than re-implementing the membership lookup.
 */
export async function evaluateAnomalyTriggerFilters(
  triggers: AiAgentTriggers,
  ctx: NonNullable<CreateAgentRunInput['anomalyContext']>,
  deviceId: string | null,
  orgId: string,
): Promise<boolean> {
  const anomalyTypes = triggers.anomalyTypes ?? [];
  if (triggers.anomalyTypes !== undefined && !anomalyTypes.includes(ctx.anomalyType)) return false;

  const metricNames = triggers.metricNames ?? [];
  if (triggers.metricNames !== undefined && !metricNames.some((name) => ctx.metricNames.includes(name))) return false;

  if (triggers.minAnomalyScore !== undefined && ctx.peakScore < triggers.minAnomalyScore) return false;

  const siteIds = triggers.siteIds ?? [];
  if (triggers.siteIds !== undefined && (ctx.siteId === null || !siteIds.includes(ctx.siteId))) return false;

  const deviceTags = triggers.deviceTags ?? [];
  if (triggers.deviceTags !== undefined && !deviceTags.some((tag) => ctx.deviceTags.includes(tag))) return false;

  const groupIds = triggers.deviceGroupIds ?? [];
  if (triggers.deviceGroupIds !== undefined) {
    if (groupIds.length === 0) return false;
    if (deviceId === null) return false;
    if (!(await deviceMatchesAnyGroup(deviceId, orgId, groupIds))) return false;
  }

  return true;
}

/**
 * Skips that are worth an event on the bus vs. skips that are merely logged.
 *
 * Everything before the agent is resolved-and-enabled fires on EVERY trigger in
 * EVERY org the moment the kill switch is off or the agent is unconfigured —
 * publishing there would put one Redis broadcast on the hot alert path for a
 * non-event. Once a live agent has genuinely declined a trigger, the skip IS
 * the news, so it goes on the bus.
 *
 * `max_concurrent_verdict_runs`/`verdict_rate` (phase 2 P2-1),
 * `max_concurrent_sweep_runs`/`sweep_rate` (phase 2 P2-2) and
 * `max_concurrent_narrative_runs`/`narrative_rate` (phase 2 P2-3) and
 * `max_concurrent_triage_runs`/`triage_rate` (phase 2 P2-4) are
 * deliberately absent: they are volume guards on a scheduled or
 * high-frequency, cheap run shape, not a policy event — see
 * `AgentRunSkipReason`'s docstring.
 */
const PUBLISHED_SKIP_REASONS: ReadonlySet<AgentRunSkipReason> = new Set([
  'circuit_open',
  'trigger_filter_mismatch', 'maintenance_window', 'cooldown',
  'max_concurrent_runs', 'max_runs_per_hour', 'org_budget_exceeded',
  'agent_daily_budget_exceeded', 'duplicate', 'ownership_mismatch',
  'device_not_in_org',
  // #12950 — the per-shape share of the daily budget, a spend event like the total.
  'agent_profile_daily_budget_exceeded',
  // Execution plane W04 — policy and spend events, not volume guards.
  'analysis_not_available', 'external_processing_disabled', 'workspace_capability_missing',
  'analysis_region_unavailable', 'compute_budget_exceeded', 'compute_credits_exhausted',
  'too_many_input_devices', 'workspace_unavailable',
  // Wisp analysis sessions W02 — analysis frame refusals.
  'frame_too_large', 'site_not_in_scope', 'frame_empty',
  // Wisp analysis sessions W03 — the chain bounds.
  'analysis_chain_too_long', 'analysis_chain_budget_exceeded',
  // AI model registry W03 — a policy event an admin must act on.
  'model_unavailable',
  // Wisp W02 — delegation-ceiling refusals.
  'grant_inactive', 'grant_org_out_of_ceiling',
]);

/**
 * Wisp W02: the run's allowlist under a delegation ceiling — entries whose
 * tool is never delegable are dropped, and with a ceiling allowlist only its
 * tools survive. Entry shape (`tool` or `tool:action`) is preserved. Never
 * wider than `allowlist`.
 */
export function intersectAllowlistWithCeiling(
  allowlist: readonly string[],
  ceiling: Pick<GrantCeiling, 'toolAllowlist' | 'deniedTools'>,
): string[] {
  return allowlist.filter((entry) => {
    const colon = entry.indexOf(':');
    const tool = colon === -1 ? entry : entry.slice(0, colon);
    // #11433: an action-floored tool is callable only by a human's Wisp turn, never by a run (the run loop's
    // ceiling check passes no action), so it stays out of the allowlist as when it was a whole-tool deny.
    if (ceiling.deniedTools.has(tool) || WISP_CHAT_CALLABLE_AGENT_DENIED_ACTIONS.has(tool)) return false;
    return ceiling.toolAllowlist === null || ceiling.toolAllowlist.has(tool);
  });
}

/**
 * The fallback daily sandbox-compute ceiling for an org with no `ai_budgets`
 * row. MUST equal the `DEFAULT 500` on `ai_budgets.max_compute_cents_per_day`
 * (W02's migration): the column default covers every org that HAS a row, this
 * covers every org that does not, and a drift between them would make the
 * ceiling depend on whether anyone had ever opened AI settings.
 */
const DEFAULT_MAX_COMPUTE_CENTS_PER_DAY = 500;

/**
 * Advisory-lock namespace for agent-run admission. `pg_advisory_xact_lock` is
 * a GLOBAL keyspace shared by every lock taker in the database, so the first
 * (int4, int4) argument namespaces this feature's locks away from anyone
 * else's. Arbitrary but must never change: a different value would stop
 * serialising against in-flight admissions during a rolling deploy.
 */
const AGENT_RUN_ADMISSION_LOCK_NAMESPACE = 3824;

/**
 * How long a run may sit in `queued`/`running` before a later admission
 * declares it dead.
 *
 * 1800s is the maximum `wallClockSeconds` the validator accepts, so this
 * threshold is safe for EVERY policy rather than only the default one; the
 * extra 900s covers the BullMQ lock (720s), teardown, and clock skew. Too
 * generous only delays recovery — too aggressive would fail a run that is
 * still thinking, which is unrecoverable.
 */
export const STALLED_RUN_AFTER_SECONDS = 1800 + 900;
/** A stalled run queued longer ago than this is closed without billing its compute reservation. */
const NO_CHARGE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * The freshness predicate shared by the candidate SELECT below and the CAS
 * that actually fails a candidate. Hoisted so the two can never drift apart
 * — the whole point is that both read the SAME cutoff condition.
 *
 * `started_at` is NULL for a run whose job never reached a worker at all
 * (Redis lost it after the enqueue returned), and that row wedges the
 * concurrency count identically — fall back to `queued_at`. Two typed column
 * comparisons rather than one `coalesce(...) < $n` fragment: a bare Date
 * interpolated into a raw `sql` template is handed to postgres.js unencoded
 * and throws ERR_INVALID_ARG_TYPE, because only a column reference carries
 * the timestamp mapper.
 */
function staleClause(cutoff: Date): SQL {
  return or(
    and(isNotNull(aiAgentRuns.startedAt), lt(aiAgentRuns.startedAt, cutoff)),
    and(isNull(aiAgentRuns.startedAt), lt(aiAgentRuns.queuedAt, cutoff)),
  ) as SQL;
}

/**
 * Fail runs the worker can no longer be executing, scoped to one (agent, org).
 *
 * Why this exists: BullMQ's stalled checker re-delivers a job whose worker was
 * SIGKILLed (deploy, OOM, `docker stop` past the grace period), and the
 * redelivered job's `transitionRunStatus(runId, 'queued', 'running')` CAS FAILS
 * against a row already sitting in `running` — `executeAgentRun` logs
 * "duplicate delivery ignored" and returns, BullMQ marks the job complete, and
 * the row stays `running` forever. With `maxConcurrentRuns` defaulting to 1 and
 * the concurrency count covering `('queued','running')`, ONE such crash
 * permanently refuses every future run for that (agent, org) with
 * `max_concurrent_runs` — the manual trigger included, which 409s. Recovery
 * used to require hand-written SQL.
 *
 * Two callers. Admission reaps before it counts: it already holds the
 * (agent, org) advisory lock and a system context, and it runs exactly when
 * someone is trying to get past the jam. The five-minute tick
 * (jobs/aiAgentRunRecovery.ts) reaps for whoever does not start another run of
 * the agent but waits for this one, such as an Operator task. The transition
 * is a CAS, so a run that IS still alive and finishes normally between the two
 * statements is not clobbered.
 *
 * A reaped run predates the execution ledger (wave 4a): the SIGKILLed worker
 * that owned it died before `runLoop.ts`'s own cleanup could ever run, so
 * without repairing the ledger here too, a reaped run's `ai_sessions` row (if
 * it has one) is stuck 'active' and its `ai_tool_executions` rows stuck
 * 'executing' forever — nothing else in the codebase reaps them. Best-effort,
 * same as every other ledger write: never allowed to fail the reap itself.
 */
export async function reapStalledAgentRuns(scope: {
  agentId: string;
  orgId: string;
}, options: {
  /** Look at these runs only; whoever names them has checked that no job will finish them. */
  onlyRunIds?: readonly string[];
} = {}): Promise<string[]> {
  const cutoff = new Date(Date.now() - STALLED_RUN_AFTER_SECONDS * 1000);
  const noChargeBefore = new Date(Date.now() - NO_CHARGE_AFTER_MS);
  const stale = staleClause(cutoff);
  // Candidate selection only — the actual terminal write for each candidate
  // routes through `transitionRunStatus` below (wave 6 PR 2, #3828: the
  // terminalization chokepoint), not a raw bulk UPDATE. The patch is
  // byte-identical to the old inline write (`status: 'failed', errorCode:
  // 'stalled', finishedAt`); the write PATH changed AND the atomicity is
  // restored below by passing `stale` back in as the CAS's guard clause —
  // see that call for why the id+status CAS alone is not enough here.
  //
  // #12951 — the same read also finds a person's stop whose worker is gone. A
  // stop of a RUNNING run leaves its compute reservation for the live loop to
  // settle at the measured sandbox usage (`transitionRunStatus`'s
  // `leaveComputeReservation`); a loop that died first never does, and this
  // reaper never fails a `cancelled` row. Such a row still holding its
  // reservation past the same cutoff is settled at the reservation (spec §9:
  // "usage unavailable ⇒ settle at the reservation, never $0").
  const rows = await inSystemDbContext(() => db
    .select({
      id: aiAgentRuns.id,
      sessionId: aiAgentRuns.sessionId,
      status: aiAgentRuns.status,
      queuedAt: aiAgentRuns.queuedAt,
      computeReservedCents: aiAgentRuns.computeReservedCents,
      fundingSource: aiAgentRuns.fundingSource,
    })
    .from(aiAgentRuns)
    .where(and(
      eq(aiAgentRuns.agentId, scope.agentId),
      eq(aiAgentRuns.orgId, scope.orgId),
      options.onlyRunIds ? inArray(aiAgentRuns.id, [...options.onlyRunIds]) : undefined,
      or(
        and(inArray(aiAgentRuns.status, ['queued', 'running']), stale),
        and(
          eq(aiAgentRuns.status, 'cancelled'),
          isNotNull(aiAgentRuns.startedAt),
          isNull(aiAgentRuns.computeSettledAt),
          sql`${aiAgentRuns.computeReservedCents} > 0`,
          lt(aiAgentRuns.finishedAt, cutoff),
        ),
      ),
    )));
  const candidates = rows.filter((row) => row.status !== 'cancelled');
  for (const row of rows) {
    if (row.status !== 'cancelled') continue;
    try {
      await settleComputeCents(scope.orgId, row.id, row.computeReservedCents ?? 0, row.fundingSource ?? 'platform');
      console.warn('[aiAgentRunService] settled a stopped run\'s compute at its reservation (its loop never settled it)', {
        runId: row.id, orgId: scope.orgId, reservedCents: row.computeReservedCents,
      });
    } catch (error) {
      console.error('[aiAgentRunService] could not settle a stopped run\'s compute reservation; continuing', {
        runId: row.id, orgId: scope.orgId, error,
      });
      captureException(error instanceof Error ? error : new Error(String(error)));
    }
  }
  if (candidates.length === 0) return [];

  const reapedIds: string[] = [];
  for (const row of candidates) {
    // CAS through `transitionRunStatus`, guarded by the SAME `stale` clause
    // the candidate SELECT used — not just id+status. id+status alone is
    // TOCTOU: this loop is sequential (N round trips for N candidates, not
    // one atomic statement) and workers never take this reaper's advisory
    // lock, so a worker can legitimately claim a candidate (queued->running,
    // startedAt=now) between the SELECT above and this call. 'running' is
    // still a valid `from` status, so an id+status-only CAS would happily
    // fail that now-live run as 'stalled' out from under the worker. Passing
    // `stale` back in as the guard re-checks the cutoff atomically with the
    // write, so a row that stopped being stale between the two statements
    // loses the CAS and is silently skipped instead — exactly what the old
    // single bulk UPDATE's WHERE clause would also have excluded. Sequential
    // (not parallel) deliberately: there are at most a handful of stalled
    // rows for one (agent, org) pair.
    //
    // PER-ROW try/catch (#5205 W06): `transitionRunStatus` gained a
    // task-outbox insert inside its own transaction, so it can now THROW
    // where it previously could only return false. This loop runs inside
    // `createAndEnqueueAgentRun`'s advisory-lock-guarded admission
    // transaction, so an escaping exception would abort the admission of a
    // brand-new run for this (agent, org) — including the very retry a stuck
    // task is attempting. One un-reapable row must not become an
    // agent-wide outage. Same posture, and the same reason, as
    // `taskReconciler.ts`'s per-task catch.
    let moved = false;
    // A long-dead run's reservation is released, not billed, whichever caller
    // finds it first: settled at 0 below, and left alone by the transition.
    const release = row.queuedAt < noChargeBefore && (row.computeReservedCents ?? 0) > 0;
    try {
      moved = await transitionRunStatus(row.id, ['queued', 'running'], 'failed', {
        errorCode: 'stalled',
        finishedAt: new Date(),
      }, stale, release ? { leaveComputeReservation: true } : {});
    } catch (error) {
      console.error('[aiAgentRunService] failed to reap a stalled run; continuing', {
        runId: row.id, agentId: scope.agentId, orgId: scope.orgId, error,
      });
    }
    if (moved && release) {
      try {
        await settleComputeCents(scope.orgId, row.id, 0, row.fundingSource ?? 'platform');
      } catch (error) {
        console.error('[aiAgentRunService] could not release the compute reservation of a reaped run; the org keeps it', {
          runId: row.id, orgId: scope.orgId, reservedCents: row.computeReservedCents, error,
        });
        captureException(error instanceof Error ? error : new Error(String(error)));
      }
    }
    if (moved) reapedIds.push(row.id);
  }
  if (reapedIds.length === 0) return [];

  console.warn('[aiAgentRunService] reaped stalled agent runs', {
    agentId: scope.agentId, orgId: scope.orgId, runIds: reapedIds,
  });
  const reapedIdSet = new Set(reapedIds);
  for (const row of candidates) {
    if (!reapedIdSet.has(row.id) || !row.sessionId) continue;
    const sessionId = row.sessionId;
    try {
      await reconcileHungExecutions(sessionId);
    } catch (error) {
      console.error(
        '[aiAgentRunService] failed to reconcile hung executions for a reaped run (non-fatal)',
        { agentId: scope.agentId, orgId: scope.orgId, runId: row.id, sessionId, error },
      );
    }
    try {
      await closeAgentRunSession(sessionId, 'failed');
    } catch (error) {
      console.error(
        '[aiAgentRunService] failed to close the execution-ledger session for a reaped run (non-fatal)',
        { agentId: scope.agentId, orgId: scope.orgId, runId: row.id, sessionId, error },
      );
    }
  }
  return reapedIds;
}

/**
 * Per-profile concurrency/rate caps for admission rule 6b — one exhaustive
 * `switch` replacing what used to be two separate `profile === 'verdict' ?
 * ... : ...` ternaries (phase 2 wave P2-1; P2-2 added a third arm, P2-3 a
 * fourth). Every profile gets its OWN (agent, org) counters and its own pair
 * of skip reasons, so no profile's volume can starve another's admission.
 * The `default: never` assertion is deliberate: a FUTURE profile added to
 * `AI_AGENT_RUN_PROFILES` without a matching arm here must fail to compile
 * rather than silently falling through to inherit `full`'s caps (which a
 * ternary chain would have done for any un-matched value).
 *
 * `windowMs` (Fleet Designer W01): every pre-existing arm's rate window was
 * an implicit, hard-coded hour; it is now explicit per arm so `design` can
 * use a 24-hour window instead without a second code path at the call site
 * (rule 6b reads `caps.windowMs`/`caps.maxPerWindow` uniformly).
 */
function profileCaps(
  profile: AiAgentRunProfile,
  limits: AiAgentLimits,
): {
  maxConcurrent: number;
  maxPerWindow: number;
  windowMs: number;
  concurrentSkip: AgentRunSkipReason;
  rateSkip: AgentRunSkipReason;
} {
  switch (profile) {
    case 'full':
      return {
        maxConcurrent: limits.maxConcurrentRuns,
        maxPerWindow: limits.maxRunsPerHour,
        windowMs: 3_600_000,
        concurrentSkip: 'max_concurrent_runs',
        rateSkip: 'max_runs_per_hour',
      };
    case 'verdict':
      return {
        maxConcurrent: limits.maxConcurrentVerdictRuns ?? AI_AGENT_LIMIT_DEFAULTS.maxConcurrentVerdictRuns,
        maxPerWindow: limits.maxVerdictRunsPerHour ?? AI_AGENT_LIMIT_DEFAULTS.maxVerdictRunsPerHour,
        windowMs: 3_600_000,
        concurrentSkip: 'max_concurrent_verdict_runs',
        rateSkip: 'verdict_rate',
      };
    case 'sweep':
      return {
        maxConcurrent: limits.maxConcurrentSweepRuns ?? AI_AGENT_LIMIT_DEFAULTS.maxConcurrentSweepRuns,
        maxPerWindow: limits.maxSweepRunsPerHour ?? AI_AGENT_LIMIT_DEFAULTS.maxSweepRunsPerHour,
        windowMs: 3_600_000,
        concurrentSkip: 'max_concurrent_sweep_runs',
        rateSkip: 'sweep_rate',
      };
    case 'narrative':
      return {
        maxConcurrent:
          limits.maxConcurrentNarrativeRuns ?? AI_AGENT_LIMIT_DEFAULTS.maxConcurrentNarrativeRuns,
        maxPerWindow: limits.maxNarrativeRunsPerHour ?? AI_AGENT_LIMIT_DEFAULTS.maxNarrativeRunsPerHour,
        windowMs: 3_600_000,
        concurrentSkip: 'max_concurrent_narrative_runs',
        rateSkip: 'narrative_rate',
      };
    // Phase 2 wave P2-4 (ticket triage), task A6 — same real cap-resolution
    // shape as the verdict/sweep/narrative arms above, counted against
    // maxConcurrentTriageRuns/maxTriageRunsPerHour so triage volume can
    // never starve, or be starved by, any other profile's admission. Task A9
    // is what wires the ticket-created subscriber to actually admit
    // `triage` runs; until then this arm is exercised only by direct/manual
    // callers, not left unenforced.
    case 'triage':
      return {
        maxConcurrent: limits.maxConcurrentTriageRuns ?? AI_AGENT_LIMIT_DEFAULTS.maxConcurrentTriageRuns,
        maxPerWindow: limits.maxTriageRunsPerHour ?? AI_AGENT_LIMIT_DEFAULTS.maxTriageRunsPerHour,
        windowMs: 3_600_000,
        concurrentSkip: 'max_concurrent_triage_runs',
        rateSkip: 'triage_rate',
      };
    // Fleet Designer (W01) — a design run is a scheduled-at-most-monthly (or
    // manually-triggered) report, not a high-frequency background loop, so
    // its rate cap is a 24-HOUR window rather than the hourly window every
    // other profile above uses. `maxConcurrentDesignRuns` still guards
    // ordinary same-instant overlap the same way as every other profile.
    case 'design':
      return {
        maxConcurrent: limits.maxConcurrentDesignRuns ?? AI_AGENT_LIMIT_DEFAULTS.maxConcurrentDesignRuns,
        maxPerWindow: limits.maxDesignRunsPerDay ?? AI_AGENT_LIMIT_DEFAULTS.maxDesignRunsPerDay,
        windowMs: 86_400_000,
        concurrentSkip: 'max_concurrent_design_runs',
        rateSkip: 'design_rate',
      };
    // AI patch agent (W01) — a patch run is scheduled once a day per org
    // (plus the occasional manual "Run now"), so it shares design's 24-HOUR
    // rate window rather than the hourly one.
    case 'patch':
      return {
        maxConcurrent: limits.maxConcurrentPatchRuns ?? AI_AGENT_LIMIT_DEFAULTS.maxConcurrentPatchRuns,
        maxPerWindow: limits.maxPatchRunsPerDay ?? AI_AGENT_LIMIT_DEFAULTS.maxPatchRunsPerDay,
        windowMs: 86_400_000,
        concurrentSkip: 'max_concurrent_patch_runs',
        rateSkip: 'patch_rate',
      };
    // Execution plane W04 (spec §5.4) — the most expensive run shape there
    // is (sandbox compute on top of tokens), so it gets its own counters for
    // exactly the reason every sibling does: one analysis burst must never
    // starve triage/verdict/sweep admission, and vice versa.
    case 'analysis':
      return {
        maxConcurrent: limits.analysisMaxConcurrentRuns ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxConcurrentRuns,
        maxPerWindow: limits.analysisMaxRunsPerHour ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxRunsPerHour,
        windowMs: 3_600_000,
        concurrentSkip: 'max_concurrent_analysis_runs',
        rateSkip: 'analysis_rate',
      };
    // AI Suggested Fixes W2 — per-(agent, org) research caps. The partner
    // baseline research agent is the run's agentId for every org, so this is
    // per org. Auto research has its own tighter hourly cap (rule 6c below).
    case 'remediation_research':
      return {
        maxConcurrent: limits.maxConcurrentResearchRuns ?? AI_AGENT_LIMIT_DEFAULTS.maxConcurrentResearchRuns,
        maxPerWindow: limits.maxResearchRunsPerHour ?? AI_AGENT_LIMIT_DEFAULTS.maxResearchRunsPerHour,
        windowMs: 3_600_000,
        concurrentSkip: 'max_concurrent_research_runs',
        rateSkip: 'research_rate',
      };
    // Wisp W05 — per-(agent, org) assessment caps. Module CONSTANTS, not
    // policy limits (assessmentProfile.ts; W05 planner call 4): no policy
    // page configures this profile. The hourly cap is what bounds an alert
    // storm after the wake coordinator's debounce.
    case 'assessment':
      return {
        maxConcurrent: ASSESSMENT_MAX_CONCURRENT_RUNS,
        maxPerWindow: ASSESSMENT_MAX_RUNS_PER_HOUR,
        windowMs: 3_600_000,
        concurrentSkip: 'max_concurrent_assessment_runs',
        rateSkip: 'assessment_rate',
      };
    // Wisp delegation W1 (#11084) — per-(agent, org) caps for Wisp hand-offs.
    // The partner troubleshoot agent is every org's agentId, so this is per org.
    case 'device_troubleshooting':
      return {
        maxConcurrent: TROUBLESHOOT_MAX_CONCURRENT_RUNS,
        maxPerWindow: TROUBLESHOOT_MAX_RUNS_PER_HOUR,
        windowMs: 3_600_000,
        concurrentSkip: 'max_concurrent_troubleshoot_runs',
        rateSkip: 'troubleshoot_rate',
      };
    // AI-run helpdesk loop W04 (#4176) — per-(agent, org) caps for ticket
    // diagnosis runs, module constants like troubleshoot. The per-TICKET
    // limits (one active, three in all) are rule 4b3's, under their own lock.
    case 'ticket_work':
      return {
        maxConcurrent: TICKET_WORK_MAX_CONCURRENT_RUNS,
        maxPerWindow: TICKET_WORK_MAX_RUNS_PER_HOUR,
        windowMs: 3_600_000,
        concurrentSkip: 'max_concurrent_ticket_work_runs',
        rateSkip: 'ticket_work_rate',
      };
    default: {
      const exhaustive: never = profile;
      throw new Error(`[profileCaps] Unknown run profile: ${String(exhaustive)}`);
    }
  }
}

/**
 * The single admission gate for agent runs (spec §7): resolve the effective
 * policy, apply trigger filters and every per-agent cap, establish the
 * cross-table ownership invariant, insert the ledger row, enqueue.
 *
 * It NEVER runs the agent inline. The only side effects are one insert, one
 * event and one BullMQ enqueue. With `options.deferEnqueue` the event and the
 * enqueue move into the returned `enqueue()` continuation (#7187).
 */
type AdmissionModel =
  | { ok: true; resolved: ResolvedModel }
  | { ok: false; message: string; notify: boolean };

/**
 * Step 3d of admission (AI model registry W03). The policy's bound offering is
 * requested with origin `policy`, so resolveModel re-checks it against the
 * org's current `ai_agents` permitted set (quorum #11) and only ever takes the
 * bounded same-connection, same-funding fallback.
 *
 * `registry_unavailable` is the partner's one-time cutover not having run (or
 * having failed transiently): skipped, but never reported to an admin as "your
 * model is gone".
 */
async function resolveAgentModelForAdmission(
  orgId: string,
  offeringId: string | null,
  role: AiAgentEscalationRole,
): Promise<AdmissionModel> {
  // Loaded lazily: the resolver's module graph (candidate loader, the schema
  // barrel, the registry cutover) is only needed on the admission path, and
  // runService is imported — via transitionRunStatus — by many modules that
  // never admit a run.
  const [{ readOrgPartnerId }, { resolveModel }, { reportIfPlatformKeyMissing }] = await Promise.all([
    import('../aiModels/candidateLoader'),
    import('../aiModels/resolveModel'),
    import('../aiModels/oneShotUnavailable'),
  ]);
  const partnerId = await readOrgPartnerId(orgId);
  if (!partnerId) {
    // ownership_mismatch territory (step 8 would refuse it too); nothing to resolve against.
    return { ok: false, message: 'No AI model is available for AI agents.', notify: false };
  }
  const result = await resolveModel({
    partnerId, orgId, surface: 'ai_agents', role,
    ...(offeringId ? { requested: { offeringId, origin: 'policy' as const } } : {}),
  });
  if (result.ok) return { ok: true, resolved: result };
  // A keyless deployment raises the hourly platform-key alert (as the one-shot surfaces do).
  reportIfPlatformKeyMissing(result);
  return { ok: false, message: result.message, notify: result.reason !== 'registry_unavailable' };
}

/** The circuit-open notifier's recipients rule: the agent ROW's owner + the effective recipients. */
async function notifyAdmissionModelBlocked(
  orgId: string,
  agentId: string,
  recipients: AiAgentRecipients,
  message: string,
): Promise<void> {
  const [agentRow] = await inSystemDbContext(() => db
    .select({ name: aiAgents.name, orgId: aiAgents.orgId, partnerId: aiAgents.partnerId })
    .from(aiAgents)
    .where(eq(aiAgents.id, agentId))
    .limit(1));
  if (!agentRow) return;
  await notifyModelBlocked({
    orgId, agentId, agentName: agentRow.name,
    agent: { orgId: agentRow.orgId, partnerId: agentRow.partnerId, recipients },
    reason: 'model_unavailable', message,
  });
}

export async function createAndEnqueueAgentRun(
  input: CreateAgentRunInput,
  options: CreateAgentRunOptions = {},
): Promise<DeferredCreateAgentRunResult> {
  const { orgId, kind, triggerKind, deviceId, dedupeKey } = input;

  // Branch-review fix (wave 6 PR 3, #3828): `ticketId` must only ever
  // accompany `triggerKind: 'ticket'`. `runLoop.loadRunContext` loads
  // hostile ticket content into the prompt whenever `run.ticketId` is set
  // (runLoop.ts's ticket-context block), gated on ticketId ALONE — not on
  // triggerKind. If a caller ever set `ticketId` on a non-'ticket' trigger
  // (e.g. 'alert'), the forced-shadow override below would need to key on
  // the same condition as that context load, or an 'act'-mode agent could
  // receive hostile ticket content in a non-shadow run. No legitimate
  // caller sends this combination, so it is rejected outright rather than
  // silently admitted — a caller bug, not a skip, same posture as the
  // "org missing" 404 case below.
  if (input.ticketId && triggerKind !== 'ticket') {
    throw new Error(
      `createAndEnqueueAgentRun: ticketId is only valid with triggerKind 'ticket' (got '${triggerKind}')`,
    );
  }

  // Wave 6 PR 4 (#3828 Task 3) — same posture as the ticketId guard above,
  // for the same reason: `runLoop.loadRunContext`'s anomaly-context branch
  // (Task 4) is gated on `run.anomalyIncidentId` alone, and the forced-shadow
  // override two lines below is keyed on the same condition. A caller that
  // set `anomalyIncidentId` on a non-'anomaly' triggerKind would therefore
  // decouple "hostile anomaly evidence reaches the prompt" from "the run is
  // forced shadow" — a caller bug, rejected outright rather than silently
  // admitted.
  if (input.anomalyIncidentId && triggerKind !== 'anomaly') {
    throw new Error(
      `createAndEnqueueAgentRun: anomalyIncidentId is only valid with triggerKind 'anomaly' (got '${triggerKind}')`,
    );
  }

  let snapshot: AiAgentPolicySnapshot | null = null;
  const skip = (reason: AgentRunSkipReason): CreateAgentRunResult => {
    // A dropped trigger must never be invisible (spec §7's silent-drop
    // finding). #5381: this used to be a bare `console.info`, which is below
    // the level a container's logs are actually read at and left no trace the
    // UI could read. `recordAgentRunSkip` logs at warn (throttled per
    // org+reason) AND counts the skip for the settings page's banner.
    recordAgentRunSkip({
      reason, orgId, kind, triggerKind, deviceId,
      alertId: input.alertId ?? null,
      agentId: snapshot?.agentId ?? null,
      dedupeKey,
    });
    if (snapshot && PUBLISHED_SKIP_REASONS.has(reason)) {
      void publishEvent(
        'ai.agent.run.skipped',
        orgId,
        {
          reason, agentId: snapshot.agentId, deviceId, triggerKind, dedupeKey,
          alertId: input.alertId ?? null,
        },
        'ai-agent-runner',
      ).catch((error: unknown) => {
        // Observability must never turn a skip into a throw.
        console.error('[aiAgentRunService] failed to publish skip event', { orgId, reason, error });
      });
    }
    return { created: false, skipped: reason };
  };

  // 1. Kill switch. Checked before anything reads the DB — with the flag off,
  //    every guardrail check would deny anyway (spec §10).
  if (!envFlag('BREEZE_AI_AGENTS_ENABLED', false)) return skip('kill_switch_off');

  // 1b. Execution plane W04 (spec §8 "Hosted only"). Checked BEFORE the
  //     policy read: a self-hosted install has no vendor sandbox account and
  //     must never resolve an agent or publish a skip that implies it could.
  //     `isHosted()` and the sub-flag are both required — the flag alone on a
  //     self-hosted box would admit a run whose first `workspace_*` call
  //     fails with `workspace_unavailable` after spending tokens.
  const analysisProfileRequested = (input.profile ?? 'full') === 'analysis';
  if (analysisProfileRequested && !(isHosted() && envFlag('BREEZE_AI_WORKSPACE_ENABLED', false))) {
    return skip('analysis_not_available');
  }
  // 1c. R5 / spec §9 — the sandbox backend's circuit breaker. Checked at
  //     ADMISSION as well as in `ensure()` so a provider outage stops
  //     admitting runs instead of admitting them to burn tokens and then
  //     fail at their first workspace call. Fails OPEN-for-admission on a
  //     Redis outage (`isWorkspaceBreakerOpen` returns false when it cannot
  //     read): the breaker is an availability optimisation, and losing Redis
  //     must not take analysis down on its own — `ensure()` still refuses if
  //     the provider really is broken.
  if (analysisProfileRequested && await isWorkspaceBreakerOpen()) {
    return skip('workspace_unavailable');
  }

  // 1d. Wisp W02 — the delegation ceiling (Wisp design §4.3, §4.5). Before the
  //     policy read: a run under a grant that cannot be used must not resolve
  //     an agent at all. The depth guard first (w00 A11): a grant-bearing
  //     request may come only from Wisp's own run under the same grant and org.
  let grantCeiling: GrantCeiling | null = null;
  if (input.grant) {
    const { grantId, grantRevisionId, requestedByRunId } = input.grant;
    if (requestedByRunId) {
      const [requester] = await inSystemDbContext(() => db
        .select({
          grantId: aiAgentRuns.grantId,
          orgId: aiAgentRuns.orgId,
          depth: aiAgentRuns.depth,
          profile: aiAgentRuns.profile,
        })
        .from(aiAgentRuns)
        .where(eq(aiAgentRuns.id, requestedByRunId))
        .limit(1));
      // W07: the true depth-one predicate (lineage columns), shared with
      // Operator task admission.
      assertDepthOneRequester(requester, grantId, orgId, 'createAndEnqueueAgentRun');
    }
    try {
      grantCeiling = await resolveGrantCeiling(grantId, grantRevisionId);
    } catch (err) {
      if (err instanceof GrantInactiveError) return skip('grant_inactive');
      throw err;
    }
    try {
      // The single comparator, not a hand-rolled set lookup.
      assertWithinCeiling(grantCeiling, { orgId });
    } catch (err) {
      if (err instanceof CeilingViolationError) return skip('grant_org_out_of_ceiling');
      throw err;
    }
  }

  // Wisp W07 (w00 A11): a grant-bearing run requested by Wisp's assessment
  // (the guard above proved it) is a specialist child — depth 1, pointing at
  // its requester and the revision it was requested under. A grant-bearing
  // run with no requester (the assessment itself) and every grant-less run
  // are depth 0 with no lineage.
  const lineage = lineageFor(grantCeiling ? input.grant : null);

  // 2. Effective policy. Throws 404 when the org itself is missing — that is a
  //    caller bug, not a skip, and is deliberately allowed to propagate.
  const resolvedPolicy = await resolveEffectiveAgentSystem(orgId, kind);
  if (!resolvedPolicy) return skip('no_effective_agent');
  // Wisp W02: under a grant the run is admitted — and recorded — with its
  // allowlist intersected with the ceiling, computed ONCE here so every later
  // gate (the workspace capability check below) and the stored policySnapshot
  // agree. Narrower ⇒ release denies more ⇒ fail closed.
  const resolved: AiAgentPolicySnapshot = grantCeiling
    ? {
        ...resolvedPolicy,
        effective: {
          ...resolvedPolicy.effective,
          toolAllowlist: intersectAllowlistWithCeiling(resolvedPolicy.effective.toolAllowlist, grantCeiling),
        },
        // Wisp autonomy ladder (#12956, wave map C2 "Admission"): an
        // assessment records the level it was admitted at, resolved once from
        // this ceiling. The finalizer resolves each proposal against it, so a
        // level raised mid-run never applies to that run. No other profile
        // carries the key. Rule 2a below skips a grant-less assessment, so
        // every admitted assessment reaches this branch. This does not lift
        // the forced shadow below.
        ...((input.profile ?? 'full') === 'assessment'
          ? {
              wispAssessmentAutonomy: resolveAssessmentAutonomy(
                // W03b (#12956, D13): availability keyed on the run's org,
                // which assertWithinCeiling above proved the grant reaches.
                termsFromCeiling(grantCeiling, { admitted: null, opKey: null, actingAvailable: wispActingAvailable(orgId) }),
              ),
            }
          : {}),
      }
    : resolvedPolicy;
  snapshot = resolved;

  // 2a. Fleet Designer (W01) — the kind/profile pairing, BOTH directions, and
  //     deliberately before every volume gate below so no cooldown or rate
  //     skip can mask a mismatch. Rule 8a states the forward half (a design
  //     run must be a device-less designer). This is the half that carries the
  //     safety: `profile` defaults to 'full' when a caller omits it
  //     (`input.profile ?? 'full'` above), and the generic manual-trigger
  //     route POST /ai/agents/:id/runs omits it — so without this check a
  //     designer agent admitted through that route would run on the FULL
  //     profile, where `isDesignProfile` is false and none of the read-only
  //     machinery applies: no `designLimits` (maxActionsPerRun 0), no
  //     `designToolAllowlist` floor (the agent's own toolAllowlist is used
  //     instead), no read-only tool denial. A designer runs on the design
  //     profile or it does not run.
  if (kind === 'designer' && (input.profile ?? 'full') !== 'design') return skip('ownership_mismatch');
  // AI Suggested Fixes W2 — same shape as the designer arm: a research agent
  // runs its read-only, zero-action profile or it does not run.
  if (kind === 'research' && (input.profile ?? 'full') !== 'remediation_research') return skip('ownership_mismatch');
  // Wisp W05 — an assessment is the org's triage agent working under a Wisp
  // grant, or it does not run: another kind is an ownership mismatch, and a
  // grant-less assessment would run with no ceiling, no budget accounting and
  // no grantor (`assessment_requires_grant`, a caller bug surfaced as a skip).
  if ((input.profile ?? 'full') === 'assessment' && (kind !== 'triage' || !input.grant)) {
    return skip(kind !== 'triage' ? 'ownership_mismatch' : 'assessment_requires_grant');
  }
  // Wisp delegation W1 (#11084) — both directions, like the designer/research
  // arms: the troubleshoot agent runs its device-pinned, forced-shadow profile
  // or it does not run (the manual route's `full` default would otherwise run
  // it with its stored mutating allowlist and none of the profile's floor),
  // and that profile is the troubleshoot agent's on exactly one device under a
  // Wisp grant. A grant-less run would have no ceiling and no origin thread.
  if (kind === 'troubleshoot' && (input.profile ?? 'full') !== 'device_troubleshooting') return skip('ownership_mismatch');
  if ((input.profile ?? 'full') === 'device_troubleshooting' && (kind !== 'troubleshoot' || !deviceId || !input.grant)) {
    return skip(kind !== 'troubleshoot' || !deviceId ? 'ownership_mismatch' : 'troubleshoot_requires_grant');
  }
  // AI-run helpdesk loop W04 (#4176, W00 C7) — ticket_work is the helpdesk
  // agent's, on one ticket AND one device, from a ticket trigger, or it does
  // not run. Another kind is an ownership mismatch; a helpdesk admission
  // missing its ticket or device is a caller bug surfaced as a skip.
  // ticketWorkLauncher.ts is the only caller.
  if ((input.profile ?? 'full') === 'ticket_work') {
    if (kind !== 'helpdesk') return skip('ownership_mismatch');
    if (!input.ticketId || !deviceId || triggerKind !== 'ticket') return skip('ticket_work_requires_ticket_device');
  }
  const effective = resolved.effective;
  if (!effective.enabled) return skip('agent_disabled');
  if (effective.mode === 'off') return skip('mode_off');
  if (!(await agentRunMatchesResourceScope(effective.triggers, orgId, deviceId))) {
    return skip('trigger_filter_mismatch');
  }
  // Wave 6 PR 3 (#3828) — design authority: a ticket-triggered run is ALWAYS
  // shadow, regardless of the agent's configured effective mode. This is a
  // downgrade only ('off' already skipped above at mode_off — a ticket
  // trigger can never turn a disabled agent on). Placed here (after the
  // mode_off and resource-scope gates above, before the circuit breaker /
  // trigger filter / maintenance-window / admission-counter gates below) so
  // every earlier and later admission rule sees the SAME modeAtStart a real
  // 'act'-mode agent would have produced for any other trigger kind — forcing shadow changes
  // only what the run records and how the guardrail tool gate treats it
  // (aiGuardrails.ts's shadow branch + the device-less-mutation deny, since
  // ticket runs are also always device-less), never admission precedence.
  //
  // Keyed on the SAME condition as `runLoop.loadRunContext`'s ticket-context
  // load (`run.ticketId`, not `triggerKind`) — the guard above already makes
  // `input.ticketId` imply `triggerKind === 'ticket'`, but the OR keeps this
  // check structurally tied to the thing it protects (hostile ticket content
  // reaching an act-mode run) rather than to a value that would silently
  // stop matching if the guard above were ever loosened.
  //
  // Wave 6 PR 4 (#3828 Task 3) — anomaly runs are ALSO always forced shadow
  // (design authority: an unproven detector must never drive act mode).
  // Unlike ticket runs, anomaly runs ARE device-bound, so this downgrade is
  // narrower in effect: it changes only `modeAtStart` (and therefore the
  // guardrail tool gate's shadow branch) — device pinning, site scope, and
  // maintenance-window checks below still apply normally, exactly as they
  // would for any other device-bound trigger.
  //
  // P2-4 Task A6 (#4191) — the forced-shadow LIFT (spec §4.4 amendment).
  // A ticket-triggered run is admitted as `act` ONLY when BOTH gates are
  // open at once: the agent's effective mode is already `act` AND its
  // effective `triggers.ticketAutonomousWrites` is `true` — the SAME
  // org-row-only opt-in `effectivePolicy.ts`'s merge resolves onto
  // `effective` above (never the partner baseline alone; see
  // `AiAgentTriggers.ticketAutonomousWrites`'s docstring). Deliberately
  // narrower than "not forced shadow": the lift is keyed on the ticket
  // condition specifically, so it can never reach the anomaly force below —
  // an unproven detector has no lift at all, full stop.
  //
  // Wisp W05b (#9917) — assessment runs are ALSO always forced shadow, with
  // no lift. An assessment reads tenant-authored text (tickets, alerts, the
  // thread) and w00 allows it Tier 1 plus auto-approved Tier 2 only: an
  // `act` start would make intentService's `resolvePolicyDecisionState`
  // treat a supervised Tier-3 `propose_action` intent as policy-decidable,
  // i.e. executable with no human. Shadow keeps every assessment proposal
  // pending a human decision; like the anomaly force it changes only
  // `modeAtStart`, never admission precedence.
  //
  // Wisp delegation W1 (#11084) — device_troubleshooting runs are ALSO always
  // forced shadow, with no lift, for the same reason: the run reads device
  // output and every change it wants must stay a pending human decision.
  //
  // AI-run helpdesk loop W04 (#4176, spec §8 contract 3) — ticket_work runs
  // are forced shadow too, and are EXCLUDED from the ticketAutonomousWrites
  // lift: an act-mode helpdesk agent with autonomous ticket writes on still
  // starts a diagnosis in shadow, so every card it raises is a human decision
  // (intentService's policy decide reads modeAtStart).
  const ticketWorkProfileRequested = (input.profile ?? 'full') === 'ticket_work';
  const ticketAutonomy = !ticketWorkProfileRequested && (triggerKind === 'ticket' || input.ticketId)
    && effective.mode === 'act' && effective.triggers.ticketAutonomousWrites === true;
  const modeAtStart = ((triggerKind === 'ticket' || input.ticketId) && !ticketAutonomy)
    || triggerKind === 'anomaly' || input.anomalyIncidentId
    || (input.profile ?? 'full') === 'assessment'
    || (input.profile ?? 'full') === 'device_troubleshooting'
    || ticketWorkProfileRequested ? 'shadow' : effective.mode;

  // 2b. Circuit breaker (wave 6 PR 2, #3828). Placed as early as possible
  // after the kill switch — this is the first point `resolved.agentId` is
  // known. Admission-only: an already-admitted, in-flight run is never
  // touched (`agentCircuit.ts`'s header) — this only refuses NEW admissions
  // for an (org, agent) pair a human has not yet reset with MFA.
  if (await isCircuitOpen(orgId, resolved.agentId)) return skip('circuit_open');

  // 2c. Anomaly opt-in gate (wave-6-4 follow-up, #3828) — conservative pilot
  // default: an org must never start receiving anomaly-triggered shadow runs
  // "for free" just because `ml.anomalies.enabled` is on and it happens to
  // have an enabled `triage` agent. Gated on `triggerKind` alone — NOT on
  // `input.anomalyContext` being supplied, unlike the narrowing filters in
  // step 3c below — so there is no path (context supplied or not) that
  // reaches admission for an anomaly trigger without this agent's effective
  // triggers explicitly carrying `anomalyEnabled: true`. See
  // `AiAgentTriggers.anomalyEnabled`'s docstring (packages/shared) for the
  // merge semantics: only the org's OWN trigger override can set this — a
  // partner-wide baseline can never silently opt an org in by itself.
  if (triggerKind === 'anomaly' && effective.triggers.anomalyEnabled !== true) {
    return skip('trigger_filter_mismatch');
  }

  // 3. Trigger filters. Only an event-shaped trigger carries a context; a human
  //    pressing "run now" has already made the selection the filters encode.
  if (input.alertContext
    && !(await evaluateAgentTriggerFilters(effective.triggers, input.alertContext, deviceId, orgId))) {
    return skip('trigger_filter_mismatch');
  }
  // 3b. Ticket trigger filters (wave 6 PR 3 review follow-up, #3828) — same
  // "only an event-shaped trigger carries a context" gating as alertContext
  // above. `ticketContext` is populated by `ticketHelpdeskSubscriber.ts`.
  if (input.ticketContext && !evaluateTicketTriggerFilters(effective.triggers, input.ticketContext)) {
    return skip('trigger_filter_mismatch');
  }
  // 3c. Anomaly trigger filters (wave 6 PR 4, #3828 Task 3) — same
  // "only an event-shaped trigger carries a context" gating as alertContext/
  // ticketContext above. `anomalyContext` is populated by
  // `metricAnomalySubscriber.ts`.
  if (input.anomalyContext
    && !(await evaluateAnomalyTriggerFilters(effective.triggers, input.anomalyContext, deviceId, orgId))) {
    return skip('trigger_filter_mismatch');
  }

  // 3d. The agent's model (AI model registry W03, spec §9: decided BEFORE
  //     admission; quorum #4: its funding drives every budget gate below and
  //     is persisted on the run so compute settlement never re-derives it;
  //     review finding 6: the run loop re-resolves exactly this offering).
  //     Resolved HERE, outside the admission transaction below: the resolver
  //     reads on its own pooled connection (and may run the partner's one-time
  //     registry cutover), which must never happen while this admission holds
  //     a connection idle in transaction behind its advisory lock.
  const modelRole = agentRunModelRole({ profile: input.profile ?? 'full', modeAtStart });
  const agentModel = await resolveAgentModelForAdmission(orgId, effective.offeringId ?? null, modelRole);
  if (!agentModel.ok) {
    if (agentModel.notify) {
      await notifyAdmissionModelBlocked(orgId, resolved.agentId, effective.recipients, agentModel.message)
        .catch((error: unknown) => {
          console.error('[aiAgentRunService] model-blocked notify failed (non-fatal)', {
            orgId, agentId: resolved.agentId, error,
          });
        });
    }
    return skip('model_unavailable');
  }
  const billingSource = agentModel.resolved.funding;
  options.onFundingResolved?.(billingSource);
  const admittedOfferingId = agentModel.resolved.offering.id;
  // #7787: admission that resolved straight to a fallback (primary cooling or
  // ineligible) records that failover on the run, as chat does on its ledger.
  // Provenance only: the run's reservation key stays hop 0's.
  const admissionServed = admissionServedColumns(agentModel.resolved);

  // 4. Maintenance windows. Reads partner-wide (org_id NULL) windows, so it has
  //    to run inside the system context below — an org-scoped RLS context sees
  //    none of them (#1105).
  //
  // Everything from here to the insert runs in ONE system context, i.e. one
  // pooled Postgres connection. The announce/enqueue in step 10 deliberately
  // does NOT: a BullMQ enqueue is a Redis roundtrip, and holding a Postgres
  // connection `idle in transaction` across Redis is what exhausted the pool on
  // 2026-05-21 (see the same note on eventBus.publish).
  const admission: CreateAgentRunResult = await inSystemDbContext(async () => {
    // Ticket-triggered runs were deviceId: null in v1 (wave 6 PR 3, #3828), so
    // this skipped for them with no ticket-specific branch.
    //
    // A `ticket_work` run (#4176 W04) is the first ticket run with a device;
    // the window applies to it like any device run when the agent's policy
    // respects maintenance windows (the launcher reports the skip).
    //
    // The siteIds trigger filter does not apply to ticket runs: it is
    // evaluated only when an alertContext is supplied, and ticket admissions
    // never carry one.
    if (effective.triggers.respectMaintenanceWindows && deviceId) {
      // A standalone window or the window of the device's winning configuration
      // policy, whatever it suppresses. A failed read throws and ends the
      // admission: no catch here, or an unreadable window would let the run in.
      if (
        await isDeviceInMaintenanceWindow(deviceId)
        || (await checkDeviceMaintenanceWindow(deviceId)).active
      ) return skip('maintenance_window');
    }

    // 4a. AI Suggested Fixes W3 (plan Decisions, Q1 = C:
    //     docs/superpowers/plans/ai-mcp/2026-09-26-ai-suggested-fixes-w3-consumers.md): a SHADOW
    //     full triage run is skipped when fix memory would attach a proven fix
    //     for this alert. After every opt-out gate above, so an org that opted
    //     out (or an alert the filters exclude) keeps its own skip; keyed on
    //     modeAtStart, the EFFECTIVE mode (override-aware); act mode never
    //     asks. The probe is read-only and runs on this same connection, so it
    //     sits before the admission lock — a short-circuit inserts nothing.
    if (modeAtStart === 'shadow' && input.provenFixProbe) {
      // Savepoint, catch outside: a failed read would otherwise abort THIS
      // admission transaction (the lock and insert below would hit 25P02).
      const probe = input.provenFixProbe;
      const proven = await withDbTransaction(() => probe()).catch((error: unknown) => {
        console.error('[aiAgentRunService] proven-fix probe failed; admitting the full run', { orgId, error });
        captureException(error, undefined, { orgId, stage: 'proven_fix_probe' });
        return false;
      });
      if (proven) return skip('proven_fix_available');
    }

    // 4b. Serialize the whole check-then-insert for this (agent, org).
    //
    // Every gate below is a plain SELECT taken before a non-atomic insert, and
    // the manual route mints `manual:${randomUUID()}` per call, so the
    // (org_id, dedupe_key) unique index cannot collapse concurrent requests
    // either. Without this lock, N simultaneous POSTs each read zero committed
    // runs and each insert: 100 concurrent triggers admitted 100 runs against
    // `maxConcurrentRuns: 1`, `maxRunsPerHour: 20` and a 900s cooldown, at up
    // to `maxBudgetCentsPerRun` each. The overshoot was bounded by REQUEST
    // concurrency, not by worker concurrency as the old comment here claimed.
    //
    // `pg_advisory_xact_lock` (not the session variant) releases on commit or
    // rollback of the transaction `inSystemDbContext` already opened, so no
    // path can leak it; the lock is keyed on the same (agent, org) pair every
    // counter below is scoped to, so two different orgs never queue behind each
    // other. `hashtext` is stable within a major version, and a hash collision
    // between two unrelated pairs would only serialise them — never admit.
    await db.execute(sql`select pg_advisory_xact_lock(
      ${AGENT_RUN_ADMISSION_LOCK_NAMESPACE}::int4,
      hashtext(${`${resolved.agentId}:${orgId}`})
    )`);

    // 4b2. Execution plane W04 (#5715) — a SECOND lock, keyed on the ORG
    //      alone, for analysis admissions only.
    //
    //      The lock above is keyed on (agent, org) because every counter below
    //      is. The compute ceiling at step 7b is NOT: it is an org-wide daily
    //      pot (`ai_budgets.max_compute_cents_per_day`) summed across every
    //      agent's runs. An org may hold several agents (one per kind), so two
    //      admissions for different agents in the same org take DIFFERENT
    //      (agent, org) locks, both read `settled + reserved` before either
    //      commits its reservation, and both admit — the exact over-admission
    //      shape the reservation exists to prevent, just on the agent axis
    //      rather than the request axis.
    //
    //      Taken only for `analysis` (the one profile with a reservation), so
    //      no other profile's admission queues behind an unrelated org-mate,
    //      and always AFTER the (agent, org) lock so every taker orders the
    //      two the same way and no pair can deadlock.
    if (analysisProfileRequested) {
      await db.execute(sql`select pg_advisory_xact_lock(
        ${AGENT_RUN_ADMISSION_LOCK_NAMESPACE}::int4,
        hashtext(${`analysis-compute:${orgId}`})
      )`);
    }

    // 4b3. AI-run helpdesk loop W04 (#4176, W00 C6) — the BINDING per-ticket
    //      checks for ticket_work. W03's resolveTicketWorkAdmission counts
    //      the same rows outside any transaction, so it is advisory: two
    //      launches (a triage finalize and a Diagnose press, or two presses)
    //      both pass it. The (agent, org) lock above already serialises them
    //      for one agent, but this lock is keyed on the TICKET, so the rule
    //      holds whatever agent row an org resolves to. Always taken after the
    //      (agent, org) lock, the same order discipline as 4b2.
    //
    //      Active = queued | running only: an awaiting_approval run proposes
    //      nothing more and only device_troubleshooting runs are settled out
    //      of it (runApprovalSettlement.ts), so counting it would block the
    //      ticket for good (W00 C6). The ceiling counts every status. The ticket must
    //      still be in the org and still linked to the device the launcher
    //      admitted (a relink between the launcher's read and this insert
    //      would otherwise pin the run to a device the ticket no longer names).
    if (ticketWorkProfileRequested && input.ticketId && deviceId) {
      await db.execute(sql`select pg_advisory_xact_lock(
        ${AGENT_RUN_ADMISSION_LOCK_NAMESPACE}::int4,
        hashtext(${`ticket-work:${input.ticketId}`})
      )`);
      const [ticketRow] = await db
        .select({ deviceId: tickets.deviceId })
        .from(tickets)
        .where(and(eq(tickets.id, input.ticketId), eq(tickets.orgId, orgId), isNull(tickets.deletedAt)))
        .limit(1);
      if (!ticketRow || ticketRow.deviceId !== deviceId) return skip('ticket_work_device_changed');
      const [counts] = await ticketWorkRunCountQuery(orgId, input.ticketId);
      if (Number(counts?.active ?? 0) > 0) return skip('ticket_work_run_active');
      if (Number(counts?.total ?? 0) >= MAX_TICKET_WORK_RUNS_PER_TICKET) return skip('ticket_work_ceiling');
    }

    const now = Date.now();

    // Scoping note for 5/6/7: every count is pinned to (agentId, orgId), not
    // agentId alone. A partner-wide agent legitimately runs against many orgs,
    // and org A's traffic must not consume org B's caps or cooldown.
    const agentOrgScope = and(eq(aiAgentRuns.agentId, resolved.agentId), eq(aiAgentRuns.orgId, orgId));

    // Phase 2 wave P2-1 (alert verdicts). `profileScope` narrows the
    // concurrency/rate counts below (step 6b) to this run's OWN profile, so a
    // burst of cheap verdict-profile runs can never use up — or be held back
    // by — the full triage/patch/helpdesk run caps. (Daily SPEND is one pot
    // per (agent, org); step 7a gives the high-volume shapes a share of it.)
    // Ordered agentOrgScope, profileScope, status/queuedAt to match
    // ai_agent_runs_agent_profile_queued_idx (agent_id, org_id, profile,
    // queued_at DESC), the index Task 1 added for exactly these counts.
    const profile: AiAgentRunProfile = input.profile ?? 'full';
    const profileScope = eq(aiAgentRuns.profile, profile);

    // 4d. Execution plane W04 — every analysis-only gate, in one place and
    //     BEFORE any counter, so a refused analysis never consumes a slot.
    let analysisReservationCents = 0;
    let stagedInputs: AiAgentRunStagedInputs | null = null;
    // Wisp analysis sessions W03: the analysis-chain lineage columns. Zeros for
    // every run that continues nothing (`ai_agent_runs_chain_chk`).
    let chainLineage: { continuedFromRunId: string | null; chainRootRunId: string | null; chainDepth: number } = {
      continuedFromRunId: null, chainRootRunId: null, chainDepth: 0,
    };
    // Wisp analysis sessions W02 review fix: the trigger_ref written on the
    // row. A `site` frame records its (verified) site below.
    let triggerRef: Record<string, unknown> = input.triggerRef ?? {};
    if (profile === 'analysis') {
      const analysis = input.analysis;
      if (!analysis) return skip('analysis_not_available');

      // (a) Per-org external-processing switch (spec §8). Read HERE, never
      //     in `buildAgentToolCatalog` — that function is memoized
      //     process-wide, so a per-org value baked into it would be whatever
      //     the first org to warm the cache had.
      const [orgSwitch] = await db
        .select({ enabled: organizations.aiExternalProcessing })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);
      if (orgSwitch?.enabled !== true) return skip('external_processing_disabled');

      // (b) Capability: ALL FOUR refs must be in the effective allowlist.
      //     Three of four is not a partial capability — a run that can stage
      //     and execute but not collect would burn compute and produce
      //     nothing retrievable.
      const allowlist = effective.toolAllowlist;
      if (!WORKSPACE_TOOL_NAMES.every((name) => isToolAllowlisted(allowlist, name))) {
        return skip('workspace_capability_missing');
      }

      // (c) Residency (spec §8). The worker that will execute this run is
      //     this process's region; asserting it at ADMISSION means a
      //     misconfigured region is a skip, not a half-spent run that fails
      //     at its first workspace call.
      let region: 'eu' | 'us';
      try {
        region = deploymentRegion();
      } catch {
        return skip('analysis_region_unavailable');
      }

      // (d) Freeze the input set. The device set is frozen here and nowhere
      //     else — `buildAgentAuthContext` pins `allowedDeviceIds` to exactly
      //     this list at loop start, so a device added to the org afterwards
      //     is not reachable by an already-admitted run.
      //
      //     Wisp analysis sessions W02: a `site` / `org` frame is EXPANDED
      //     here, under the live ceiling's site allowlist for this org (step
      //     1d resolved that ceiling from the same pinned grant and revision),
      //     and bounded by `analysisMaxFrameDevices`; an explicit `devices`
      //     list stays bounded by `analysisMaxInputDevicesPerRun`. An empty
      //     frame is refused (`frame_empty`) and never frozen as `[]`. The
      //     export grants arrive from the launcher, evaluated against the same
      //     live ceiling, and are frozen verbatim.
      //
      //     Fail closed, in order:
      //     1. a site/org frame needs a grant: without one there is no human
      //        authority to bound it (`workspace_launch_analysis` stays
      //        denied, #6086);
      //     2. a grant-bearing analysis must arrive WITH its export grants,
      //        never fall back to the legacy set;
      //     3. export grants without a grant are refused: nothing would
      //        bound them, and freezing them would give the run authority no
      //        human ceiling was checked for.
      if (analysis.scope !== 'devices' && !grantCeiling) return skip('analysis_not_available');
      if (grantCeiling && !analysis.exportGrants) return skip('analysis_not_available');
      if (!grantCeiling && analysis.exportGrants) return skip('analysis_not_available');
      const frame = await resolveAnalysisFrame({
        orgId,
        scope: analysis.scope,
        deviceIds: analysis.deviceIds,
        siteId: analysis.siteId,
        allowedSiteIds: grantCeiling ? ceilingSiteIdsForOrg(grantCeiling, orgId) : null,
        maxInputDevices: effective.limits.analysisMaxInputDevicesPerRun
          ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxInputDevicesPerRun,
        maxFrameDevices: effective.limits.analysisMaxFrameDevices
          ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxFrameDevices,
      });
      if (!frame.ok) return skip(frame.refusal);
      // A site frame's site belongs to the org and the grant reaches it (the
      // frame refuses otherwise), and every frozen device is in it, so it is
      // the run's visibility site: site-restricted users see its artifacts
      // through `trigger_ref.siteId`. The caller can only verify a site for an
      // explicit device list (`verifiedAnalysisSiteId`); for a site frame the
      // devices are known only here, after expansion.
      //
      // W03: a continuation records NO visibility site. Its seed and inherited
      // files come from earlier runs of the chain, which may have covered more
      // than this site, so its outputs stay with unrestricted users (fails
      // closed; `artifactSiteScopeCondition` already hides a run that staged
      // files, but a continuation whose inherited files were all dropped
      // still carries the prior's seed).
      if (analysis.continuation) {
        triggerRef = { ...triggerRef, siteId: null };
      } else {
        // A run that continues nothing never stores a continuation seed.
        const { continuation: _stray, ...rest } = triggerRef;
        triggerRef = frame.scope.kind === 'site' && frame.scope.siteId
          ? { ...rest, siteId: frame.scope.siteId }
          : rest;
      }

      // (e) Wisp analysis sessions W03 — a continuation. Re-validated HERE,
      //     under the (agent, org) and analysis-compute locks and before any
      //     counter, so two concurrent continuations of one chain serialise
      //     on the chain sum and a refusal consumes no slot. The launcher
      //     validated and derived the lineage outside the lock; this re-reads
      //     the prior and refuses a lineage that disagrees with it.
      const continuation = analysis.continuation;
      if (continuation) {
        const [prior] = await db
          .select({
            id: aiAgentRuns.id,
            profile: aiAgentRuns.profile,
            grantId: aiAgentRuns.grantId,
            status: aiAgentRuns.status,
            chainRootRunId: aiAgentRuns.chainRootRunId,
            chainDepth: aiAgentRuns.chainDepth,
          })
          .from(aiAgentRuns)
          .where(and(eq(aiAgentRuns.id, continuation.fromRunId), eq(aiAgentRuns.orgId, orgId)))
          .limit(1);
        // The same LIVE grant on both runs, never "both grant-less": a run with
        // no grant can never be continued (W00 C6). The prior must still be a
        // settled analysis run, as the launcher checked.
        const settled = (ANALYSIS_SETTLED_STATUSES as readonly string[]).includes(prior?.status ?? '');
        if (!prior || prior.profile !== 'analysis' || !grantCeiling || !prior.grantId
          || prior.grantId !== input.grant!.grantId || !settled) {
          return skip('analysis_continuation_not_found');
        }
        // The stored seed must describe THIS lineage: `trigger_ref.continuation`
        // is what the run loop renders, so a seed naming another run (or no
        // seed at all) would put one run's context on another's chain.
        const refContinuation = (triggerRef as { continuation?: { fromRunId?: unknown } }).continuation;
        if (!refContinuation || refContinuation.fromRunId !== continuation.fromRunId) {
          return skip('analysis_continuation_not_found');
        }
        // A prior whose root was deleted can no longer have its chain counted;
        // treating it as a new root would silently reset every bound.
        const root = chainRootOf(prior);
        if (root === null) return skip('analysis_chain_too_long');
        if (root !== continuation.chainRootRunId || prior.chainDepth + 1 !== continuation.chainDepth) {
          return skip('analysis_continuation_not_found');
        }
        const limits = effective.limits;
        if (continuation.chainDepth > (limits.analysisMaxChainDepth ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxChainDepth)) {
          return skip('analysis_chain_too_long');
        }
        const { committedCents, runCount } = await chainCommittedCents(db, { orgId, chainRootRunId: root });
        if (runCount >= (limits.analysisMaxChainRuns ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxChainRuns)) {
          return skip('analysis_chain_too_long');
        }
        const thisRunAllowance = (limits.analysisMaxBudgetCentsPerRun ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxBudgetCentsPerRun)
          + (limits.analysisMaxComputeCentsPerRun ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxComputeCentsPerRun);
        if (committedCents + thisRunAllowance
          > (limits.analysisMaxChainBudgetCents ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxChainBudgetCents)) {
          return skip('analysis_chain_budget_exceeded');
        }
        chainLineage = { continuedFromRunId: prior.id, chainRootRunId: root, chainDepth: continuation.chainDepth };
      }

      stagedInputs = {
        handles: [...new Set(analysis.inputHandles)],
        deviceIds: frame.deviceIds,
        region,
        scope: frame.scope,
        ...(analysis.exportGrants ? { exportGrants: analysis.exportGrants } : {}),
      };
      analysisReservationCents = effective.limits.analysisMaxComputeCentsPerRun
        ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxComputeCentsPerRun;
    }

    // 4c. Release runs a worker can no longer be executing before counting
    //     them, or one SIGKILLed replica wedges this (agent, org) forever.
    await reapStalledAgentRuns({ agentId: resolved.agentId, orgId });

    // 5. Cooldown for this exact target. EVERY non-full profile skips this
    //    entirely (the guard is `profile === 'full'`, not a list, so a new
    //    profile is opted out by default rather than silently inheriting a
    //    window sized for full runs): verdict runs dedupe on `dedupeKey`
    //    (`alert-verdict:<id>` / `group-verdict:<id>`), and sweep/narrative
    //    runs are schedule-driven and already rate-capped by their own
    //    per-profile counters at 6b. A cheap or scheduled run must never
    //    wait out a full-profile agent's cooldown window (or vice versa).
    if (profile === 'full' && effective.cooldownSeconds > 0) {
      const deviceScope: SQL | undefined = deviceId
        ? eq(aiAgentRuns.deviceId, deviceId)
        : isNull(aiAgentRuns.deviceId);
      const [recent] = await db
        .select({ id: aiAgentRuns.id })
        .from(aiAgentRuns)
        .where(and(
          agentOrgScope,
          deviceScope,
          gte(aiAgentRuns.queuedAt, new Date(now - effective.cooldownSeconds * 1000)),
        ))
        .limit(1);
      if (recent) return skip('cooldown');
    }

    // 6b. Concurrency and rate — counted PER PROFILE (phase 2 P2-1, P2-2,
    //    P2-3), against that profile's own cap (see `profileCaps` above:
    //    verdict's maxConcurrentVerdictRuns/maxVerdictRunsPerHour, sweep's
    //    maxConcurrentSweepRuns/maxSweepRunsPerHour, narrative's
    //    maxConcurrentNarrativeRuns/maxNarrativeRunsPerHour, full's unchanged
    //    maxConcurrentRuns/maxRunsPerHour). Plain counts are sufficient
    //    BECAUSE step 4b serialises every concurrent admission for this
    //    (agent, org) — they were not before, and the caps were bypassable by
    //    an unbounded factor. The v5/v6 limits fields (`?? AI_AGENT_LIMIT_
    //    DEFAULTS...`, inside profileCaps) may be absent on an older policy
    //    snapshot — same tolerant-read pattern the file uses elsewhere for a
    //    limits field added in a later schema version.
    const caps = profileCaps(profile, effective.limits);
    const [concurrent] = await db
      .select({ value: count() })
      .from(aiAgentRuns)
      .where(and(agentOrgScope, profileScope, inArray(aiAgentRuns.status, ['queued', 'running'])));
    if ((concurrent?.value ?? 0) >= caps.maxConcurrent) {
      return skip(caps.concurrentSkip);
    }

    const [inWindow] = await db
      .select({ value: count() })
      .from(aiAgentRuns)
      .where(and(agentOrgScope, profileScope, gte(aiAgentRuns.queuedAt, new Date(now - caps.windowMs))));
    if ((inWindow?.value ?? 0) >= caps.maxPerWindow) {
      return skip(caps.rateSkip);
    }

    // 6c. AI Suggested Fixes W2 — AUTO research has its own, tighter hourly
    //     cap (spec "rate-capped per org per hour"). Counted here, under the
    //     (agent, org) advisory lock taken at 4b, so two concurrent automatic
    //     requests for different alerts cannot both read cap-1 and both admit.
    //     Every research admission for this org resolves the same effective
    //     agent, so agentOrgScope is the per-org scope. Manual runs are never
    //     counted. A cap of 0 disables auto research.
    if (profile === 'remediation_research' && triggerKind === 'alert') {
      const autoCap = effective.limits.maxAutoResearchRunsPerHour ?? AI_AGENT_LIMIT_DEFAULTS.maxAutoResearchRunsPerHour;
      const [autoRecent] = await db
        .select({ value: count() })
        .from(aiAgentRuns)
        .where(and(agentOrgScope, profileScope, eq(aiAgentRuns.triggerKind, 'alert'), gte(aiAgentRuns.queuedAt, new Date(now - 3_600_000))));
      if ((autoRecent?.value ?? 0) >= autoCap) return skip('research_auto_cap');
    }

    // 7. Budgets: the org's AI budget first, then the agent's own daily cap
    //    (spec §4.3 — "per org, on top of ai_budgets"). `billingSource` is the
    //    funding of the offering resolved in step 3d.
    if (await checkBudget(orgId, billingSource)) return skip('org_budget_exceeded');

    const dayStart = startOfUtcDay();
    const [spend] = await db
      .select({ totalCostCents: sum(aiAgentRuns.costCents) })
      .from(aiAgentRuns)
      .where(and(agentOrgScope, gte(aiAgentRuns.queuedAt, dayStart)));
    // `sum` is numeric: postgres.js hands it back as a string, and NULL on an
    // empty set.
    const spentCents = Number(spend?.totalCostCents ?? 0) || 0;
    if (spentCents >= effective.limits.maxBudgetCentsPerDay) {
      return skip('agent_daily_budget_exceeded');
    }

    // 7a. #12950 — the daily-budget SHARE. Alert verdicts, alert-started full
    //     triage and Wisp assessments can each fill the pot above by
    //     themselves at their shipped rate caps, and then every other run of
    //     this agent in this org (sweeps, full triage, assessments) is
    //     refused until UTC midnight. Each of the three may spend at most
    //     AI_AGENT_DAILY_BUDGET_SHARE_PERCENT of the EFFECTIVE daily cap;
    //     every other run is held by the total alone. Same window, scope and
    //     sum as the total, narrowed to this run's share (dailyBudgetShare.ts
    //     builds the SQL from the shared scope table). Runs after the total,
    //     so at 100% every run still gets `agent_daily_budget_exceeded`.
    const shareBucket = dailyBudgetShareBucket(profile, triggerKind);
    if (shareBucket !== null) {
      const [shareSpend] = await db
        .select({ totalCostCents: sum(aiAgentRuns.costCents) })
        .from(aiAgentRuns)
        .where(and(agentOrgScope, dailyBudgetShareScope(shareBucket), gte(aiAgentRuns.queuedAt, dayStart)));
      const shareSpentCents = Number(shareSpend?.totalCostCents ?? 0) || 0;
      if (isAtDailyBudgetShare(shareSpentCents, effective.limits.maxBudgetCentsPerDay)) {
        return skip('agent_profile_daily_budget_exceeded');
      }
    }

    // 7b. Execution plane W04 (spec §5.6) — the COMPUTE budget, which is a
    //     separate currency from tokens and has to be checked separately.
    //     The day's usage is spend PLUS outstanding reservations: counting
    //     only settled `compute_cents` would admit N concurrent runs that
    //     each individually fit under the ceiling and together blow through
    //     it, which is the same over-admission shape step 4b's advisory lock
    //     exists to prevent for run counts.
    if (analysisReservationCents > 0) {
      const [computeSpend] = await db
        .select({
          settled: sum(aiAgentRuns.computeCents),
          reserved: sum(aiAgentRuns.computeReservedCents),
        })
        .from(aiAgentRuns)
        .where(and(eq(aiAgentRuns.orgId, orgId), gte(aiAgentRuns.queuedAt, dayStart)));
      const usedCents = (Number(computeSpend?.settled ?? 0) || 0)
        + (Number(computeSpend?.reserved ?? 0) || 0);
      // The ceiling is per-org DB CONFIGURATION (`ai_budgets`, W02's column),
      // not a policy-snapshot limit: a daily org ceiling frozen onto each run
      // would defeat itself, since the point is that the day's runs share one
      // pot. An org with no `ai_budgets` row at all falls back to the same
      // 500¢ the column defaults to — the two defaults must stay equal, which
      // is what the "no budgets row" case in the admission suite pins.
      const [computeBudget] = await db
        .select({ maxComputeCentsPerDay: aiBudgets.maxComputeCentsPerDay })
        .from(aiBudgets)
        .where(eq(aiBudgets.orgId, orgId))
        .limit(1);
      const dailyCap = computeBudget?.maxComputeCentsPerDay ?? DEFAULT_MAX_COMPUTE_CENTS_PER_DAY;
      if (usedCents + analysisReservationCents > dailyCap) return skip('compute_budget_exceeded');

      // Credits, for platform-billed runs only (a BYOK partner still PAYS
      // for compute — see `checkComputeCredits` — just not from credits).
      if (await checkComputeCredits(orgId, billingSource, analysisReservationCents)) {
        return skip('compute_credits_exhausted');
      }
    }

    // 8. Ownership (spec §4.2). THIS is the single place the cross-table
    //    invariant `run.org_id ∈ owner(agent)` is established, and it is why
    //    the owner columns are re-read here rather than trusted from the
    //    snapshot: a composite FK cannot express it, because a partner-wide
    //    agent legitimately runs against many orgs (3a handoff decision 2).
    const [org] = await db
      .select({ id: organizations.id, partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    const [agentRow] = await db
      .select({
        id: aiAgents.id,
        orgId: aiAgents.orgId,
        partnerId: aiAgents.partnerId,
        name: aiAgents.name,
        kind: aiAgents.kind,
      })
      .from(aiAgents)
      .where(eq(aiAgents.id, resolved.agentId))
      .limit(1);
    if (!org?.partnerId || !agentRow) return skip('ownership_mismatch');
    try {
      assertRunOwnership(
        agentRow,
        { id: '(pre-insert)', orgId, deviceId },
        { id: orgId, partnerId: org.partnerId },
      );
    } catch (error) {
      if (error instanceof AgentRunOwnershipError) return skip('ownership_mismatch');
      throw error;
    }

    // 8a. Fleet Designer (W01): a `design`-profile run must be driven by a
    //     `designer` agent against no device — anything else is a caller
    //     bug (a triage/patch/helpdesk agent has no `submit_fleet_design`
    //     floor to run against, and a design run is device-less by
    //     construction, Global Constraints). Same `ownership_mismatch` skip
    //     as the cross-table invariant above: this is the same class of
    //     violation, just on `kind`/`deviceId` instead of `orgId`.
    if (profile === 'design' && (agentRow.kind !== 'designer' || deviceId !== null)) {
      return skip('ownership_mismatch');
    }
    // 8a (patch). AI patch agent (W01): a `patch`-profile run must be driven
    //     by a `patch` agent against no device. Only THIS direction — the
    //     reverse pin (rule 2a's designer arm) would delete the device lane a
    //     patch agent already has on the `full` profile (POST
    //     /ai/agents/:id/runs), which this program does not remove.
    if (profile === 'patch' && (agentRow.kind !== 'patch' || deviceId !== null)) {
      return skip('ownership_mismatch');
    }
    // 8a (research). The remediation_research profile is driven only by a
    //     research agent, and always against exactly one device (its catalog
    //     and OS filter are per-device; spec "submit_suggestions").
    if (profile === 'remediation_research' && (agentRow.kind !== 'research' || deviceId === null)) {
      return skip('ownership_mismatch');
    }
    // 8a (troubleshoot, #11084). Re-asserted against the ROW, not the input
    //     kind: device_troubleshooting is driven only by a troubleshoot agent,
    //     against exactly one device.
    if (profile === 'device_troubleshooting' && (agentRow.kind !== 'troubleshoot' || deviceId === null)) {
      return skip('ownership_mismatch');
    }
    // 8a (ticket_work, #4176 W04). Same, against the ROW: driven only by a
    //     helpdesk agent, against exactly one device.
    if (profile === 'ticket_work' && (agentRow.kind !== 'helpdesk' || deviceId === null)) {
      return skip('ownership_mismatch');
    }

    // 8b. device ∈ org. `assertRunOwnership` covers agent<->org only; the
    //     (orgId, deviceId) pair arrives from the caller and was inserted
    //     verbatim. The manual route resolves the org FROM the device, but an
    //     authorized cross-org move can commit between that read and this
    //     insert — moveOrg's device-detach pass only NULLs `device_id` on runs
    //     that already exist, so a later insert would keep a now-foreign
    //     device on an org-A run. Re-read it here, inside the same transaction
    //     that inserts (and behind the advisory lock), so the pair is checked
    //     against committed state rather than the caller's snapshot.
    if (deviceId) {
      const [deviceRow] = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId)))
        .limit(1);
      if (!deviceRow) return skip('device_not_in_org');
    }

    // 9. Insert the ledger row. `DO NOTHING` targeted at
    //    ai_agent_runs_org_dedupe_key_uq, NOT a try/catch around a plain
    //    insert: a 23505 CAUGHT inside the SAME transaction that raised it is
    //    a documented trap in this repo (quoteOrderService.ts,
    //    partnerStripe.ts) — postgres.js latches the failed statement on the
    //    transaction and rethrows it after the callback returns, so the skip
    //    this function carefully computed never reaches the caller and every
    //    duplicate trigger surfaces as a 500 instead. `DO NOTHING` never
    //    raises: an empty `returning()` IS the duplicate.
    // #5205 W06, spec §6.2 — the pinned agent must still be the effective
    // one. `resolveEffectiveAgent` returns the CURRENT live row for this
    // (owner, kind); if the org replaced its triage agent between the task's
    // admission and this continuation, that replacement has its own policy,
    // its own act assets and its own graduation history. Letting it inherit
    // the task would silently execute the remaining steps under authority the
    // task was never reviewed against. Refuse instead, and let the task hand
    // off — `ownership_mismatch` is the existing skip reason for exactly this
    // "the run does not belong to the agent it claims" shape.
    if (input.task && input.task.agentId !== resolved.agentId) {
      return skip('ownership_mismatch');
    }

    const [inserted] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: resolved.agentId,
        orgId,
        deviceId,
        alertId: input.alertId ?? null,
        ticketId: input.ticketId ?? null,
        anomalyIncidentId: input.anomalyIncidentId ?? null,
        profile,
        correlationGroupId: input.correlationGroupId ?? null,
        // Phase 2 wave P2-2 (scheduled sweeps).
        scheduleId: input.scheduleId ?? null,
        triggerKind,
        triggerEventId: input.triggerEventId ?? null,
        triggerRef,
        dedupeKey,
        modeAtStart,
        policySnapshot: resolved,
        status: 'queued',
        correlationId: randomUUID(),
        // All three or none — `ai_agent_runs_task_link_chk` enforces it.
        taskId: input.task?.taskId ?? null,
        taskStepKey: input.task?.taskStepKey ?? null,
        taskAttemptOrdinal: input.task?.attemptOrdinal ?? null,
        promptVersion: input.task?.promptVersion ?? input.promptVersion ?? null,
        // Wisp W02: both or none (`ai_agent_runs_grant_link_chk`).
        grantId: grantCeiling ? input.grant!.grantId : null,
        grantRevisionId: grantCeiling ? input.grant!.grantRevisionId : null,
        // Wisp W07: specialist lineage (`ai_agent_runs_depth_chk`).
        ...lineage,
        // Wisp analysis sessions W03: analysis-chain lineage (`ai_agent_runs_chain_chk`).
        ...chainLineage,
        // Stamped by runLoop.ts with the model the run actually used, once
        // resolveModel has bound the offering (spec §6.2). Admission knows only
        // the offering, not a model string (W08: the policy model string is gone).
        resolvedModel: null,
        // Execution plane W04 — the frozen input allowlist. NULL for every
        // other profile (`stagedInputs` is only ever set in step 4d).
        stagedInputs,
        // AI model registry W03 (step 3d): what admission checked credits for.
        fundingSource: billingSource,
        admittedOfferingId,
        ...admissionServed,
      })
      .onConflictDoNothing({ target: [aiAgentRuns.orgId, aiAgentRuns.dedupeKey] })
      .returning();
    if (inserted) {
      // Execution plane W04 (spec §5.6) — the reservation is stamped on the
      // row the moment it exists, INSIDE the advisory lock and the same
      // transaction as every counter above, so step 7b's "settled + reserved"
      // sum sees it immediately. Settlement (runLoop's `finally`) replaces
      // it; the enqueue-failure path below settles it at zero.
      if (analysisReservationCents > 0) {
        await reserveComputeCents(orgId, inserted.id, analysisReservationCents, billingSource);
      }
      return { created: true, run: inserted };
    }

    // The key is taken. Usually that IS the same trigger fired twice — but it
    // is also how a run whose enqueue never landed blocks its own retry: step
    // 10 below marks such a row `failed`/`enqueue_failed`, and it then holds
    // (org_id, dedupe_key) forever, so every redelivery of that alert answers
    // `duplicate` and the alert is never triaged. Reclaim it as a compare-and-
    // set on that terminal state, inside the same transaction and advisory lock
    // as every counter above: a row a worker could still be holding (`queued` /
    // `running`) or one that genuinely ran is left alone and still reports
    // `duplicate`. Re-stamping queuedAt is deliberate — the retry is a new
    // attempt for cooldown and rate purposes, and reusing the row keeps the
    // hourly count honest rather than adding a second row for one alert.
    // Scope note: step 5's cooldown probe counts a failed row as a recent
    // attempt (it filters on queuedAt, not status), so with a cooldown
    // configured the retry reaches this reclaim only once that window has
    // passed. That block is transient and intended; the PERMANENT one — the
    // dedupe key held forever — is what this removes.
    // #5205 W06, spec §6.2: "Do not apply the legacy generic reset path to a
    // task-linked row." The reclaim below re-stamps agent, policy snapshot,
    // trigger and `queuedAt` onto an EXISTING row. For a task-linked run that
    // is not a retry, it is an identity rewrite: the row carries the task's
    // admission identity `(task_id, task_step_key, task_attempt_ordinal)`, and
    // reclaiming it under a freshly-resolved policy snapshot would let the
    // remaining steps of an already-reviewed task run under authority nobody
    // reviewed — the same hazard the pinned-agent check above refuses.
    //
    // Spec §6.2 does permit a narrow reclaim ("a proven never-started
    // admission with no effects, retaining the same task/attempt/agent/policy
    // identity"). Proving "no effects" requires reading the operation rows,
    // which admission deliberately does not do. So the thin slice takes the
    // conservative half: refuse, report `duplicate`, and let the coordinator
    // reconcile or admit an explicit NEXT attempt (which gets its own
    // `attempt_ordinal`, its own dedupe key and its own row). That is strictly
    // safe — it can waste an attempt, never mis-attribute one.
    if (input.task) {
      return skip('duplicate');
    }

    const [reclaimed] = await db
      .update(aiAgentRuns)
      .set({
        agentId: resolved.agentId,
        deviceId,
        alertId: input.alertId ?? null,
        ticketId: input.ticketId ?? null,
        anomalyIncidentId: input.anomalyIncidentId ?? null,
        profile,
        correlationGroupId: input.correlationGroupId ?? null,
        triggerKind,
        triggerEventId: input.triggerEventId ?? null,
        triggerRef,
        modeAtStart,
        policySnapshot: resolved,
        status: 'queued',
        errorCode: null,
        startedAt: null,
        finishedAt: null,
        queuedAt: new Date(),
        correlationId: randomUUID(),
        // #9451 — a new attempt: reopen its compute settlement. The new
        // `queuedAt` above is the attempt identity in its debit key
        // (`ai-compute:<run id>:<attempt>`), so it can never collide with the
        // previous attempt's.
        computeCents: null,
        computeSettledAt: null,
        // Execution plane W04 — a reclaimed row must never carry a PREVIOUS
        // attempt's frozen inputs: this attempt froze its own set (or, for a
        // non-analysis profile, none at all).
        stagedInputs,
        // AI model registry W03: this attempt's own admission decision.
        fundingSource: billingSource,
        admittedOfferingId,
        ...admissionServed,
        // Wisp W02: this attempt's own grant pin. A reclaim must never leave a
        // previous attempt's pin (or none) on a row admitted under a ceiling —
        // the run loop and release enforce whatever the row carries.
        grantId: grantCeiling ? input.grant!.grantId : null,
        grantRevisionId: grantCeiling ? input.grant!.grantRevisionId : null,
        ...lineage,
        // W03: this attempt's own chain lineage (zeros when it continues nothing).
        ...chainLineage,
      })
      .where(and(
        eq(aiAgentRuns.orgId, orgId),
        eq(aiAgentRuns.dedupeKey, dedupeKey),
        eq(aiAgentRuns.status, 'failed'),
        eq(aiAgentRuns.errorCode, 'enqueue_failed'),
        // #3828 branch-review blocker 3: wave 6 PR 4 is the first time two
        // trigger kinds can share (org_id, dedupe_key) — the anomaly path's
        // cross-dedupe deliberately collides onto `alert:<linkedAlertId>`.
        // Without this predicate, an enqueue_failed row from a DIFFERENT
        // trigger kind still matches the CAS above, and the SET list
        // (triggerKind/triggerRef/modeAtStart/policySnapshot — all columns
        // ai_agent_runs_immutable_guard() DISTINCT-FROM checks) then raises
        // 23000 the moment triggerKind actually changes. Scoping to the same
        // triggerKind makes a cross-kind collision match nothing here, so it
        // falls through to skip('duplicate') below instead of attempting (and
        // failing) the mutation.
        eq(aiAgentRuns.triggerKind, triggerKind),
      ))
      .returning();
    if (reclaimed) {
      console.info('[aiAgentRunService] reclaimed an enqueue_failed run', {
        runId: reclaimed.id, orgId, dedupeKey,
      });
      return { created: true, run: reclaimed };
    }

    // The same trigger fired twice for this org.
    return skip('duplicate');
  });

  if (!admission.created) return admission;
  const run = admission.run;

  // #7187 — the caller's transaction still holds the row uncommitted; step 10
  // is its to run once that transaction commits.
  if (options.deferEnqueue) {
    return { created: true, run, enqueue: () => announceAndEnqueueAgentRun(input, run) };
  }
  return announceAndEnqueueAgentRun(input, run);
}

/**
 * Step 10 of the admission gate: announce, then enqueue — outside the DB
 * context (see step 4). A failure in either leaves a row no worker will ever
 * pick up, so it is failed here rather than left to sit in `queued` forever.
 * Never throws.
 */
async function announceAndEnqueueAgentRun(
  input: CreateAgentRunInput,
  run: AiAgentRunRow,
): Promise<CreateAgentRunResult> {
  const { orgId, triggerKind, deviceId } = input;
  try {
    await publishEvent(
      'ai.agent.run.queued',
      orgId,
      { runId: run.id, agentId: run.agentId, deviceId, alertId: input.alertId ?? null, triggerKind },
      'ai-agent-runner',
    );
    if (!agentRunEnqueuer) {
      throw new Error('no agent run enqueuer registered (jobs/aiAgentRunner not loaded)');
    }
    const enqueued = await agentRunEnqueuer(run.id);
    if (!enqueued.enqueued) throw new Error('agent run enqueue refused');
    return { created: true, run };
  } catch (error) {
    console.error('[aiAgentRunService] run enqueue failed', { runId: run.id, orgId, error });
    const failed = await failRunAfterEnqueueFailure(run.id);
    // Execution plane W04 — a run that will never execute must not hold its
    // compute reservation against the org's daily ceiling until midnight.
    // Settling at 0 is the release: it is the SAME path the normal finish
    // takes, so there is only one way a reservation ever ends.
    if ((input.profile ?? 'full') === 'analysis') {
      try {
        // NULL = admitted before W03: the previous fail-safe.
        await settleComputeCents(orgId, run.id, 0, run.fundingSource ?? 'platform');
      } catch (settleError) {
        console.error('[aiAgentRunService] failed to release a compute reservation', {
          runId: run.id, error: settleError,
        });
        captureException(settleError instanceof Error ? settleError : new Error(String(settleError)));
      }
    }
    return { created: true, run: failed ?? { ...run, status: 'failed', errorCode: 'enqueue_failed' } };
  }
}

async function failRunAfterEnqueueFailure(runId: string): Promise<AiAgentRunRow | null> {
  try {
    // Routed through `transitionRunStatus` (wave 6 PR 2, #3828: the
    // terminalization chokepoint) rather than a raw update. The patch is
    // byte-identical to the old inline write; the caller here still needs the
    // FULL row (its own caller reports `run.status`/`run.errorCode` back to
    // the HTTP client), which `transitionRunStatus`'s boolean return does not
    // carry — a follow-up read is cheap and this path is already an error case.
    const moved = await transitionRunStatus(runId, 'queued', 'failed', {
      errorCode: 'enqueue_failed',
      finishedAt: new Date(),
    });
    if (!moved) return null;
    return await inSystemDbContext(async () => {
      const [row] = await db.select().from(aiAgentRuns).where(eq(aiAgentRuns.id, runId)).limit(1);
      return row ?? null;
    });
  } catch (error) {
    console.error('[aiAgentRunService] could not mark run failed after enqueue failure', {
      runId, error,
    });
    return null;
  }
}

export type AgentRunStatusPatch = Partial<Pick<typeof aiAgentRuns.$inferInsert,
  'summary' | 'outcome' | 'intentIds' | 'turnCount' | 'costCents' | 'errorCode'
  | 'startedAt' | 'finishedAt'>>;

/**
 * Compare-and-set status transition. Returns false when the row was not in one
 * of the `from` statuses — the caller lost a race (a stalled BullMQ job being
 * retried, a cancel landing mid-run) and must not keep writing to the run.
 *
 * `guard`, when passed, is ANDed into the same WHERE as an extra CAS
 * condition beyond id+status — e.g. `reapStalledAgentRuns` passes back its
 * own staleness cutoff so a row that stopped being stale between its
 * candidate SELECT and this call loses the CAS instead of being wrongly
 * failed. Optional because most callers (runLoop.ts, the cancel route) have
 * no extra predicate — id+status is the whole story for them.
 *
 * #11965: a move between two terminal statuses (only
 * `awaiting_approval → completed`, when a parked run's last step is final:
 * runApprovalSettlement.ts) is not a new terminal outcome. The run already
 * woke its task and counted in the circuit when it parked, so neither fires
 * again; the compute release below stays, a no-op for a parked run.
 *
 * #12951: `options.leaveComputeReservation` skips the compute release, for a
 * person stopping a RUNNING run from outside its loop. That loop is still
 * alive and settles the MEASURED sandbox usage when it notices the stop
 * (`recordStoppedRun` in runLoop.ts); releasing here first would bill the
 * whole reservation and turn the loop's measured settle into a no-op. A stop
 * whose worker is gone is settled at the reservation by the stalled-run
 * reaper (`reapStalledAgentRuns`).
 */
export async function transitionRunStatus(
  runId: string,
  from: AiAgentRunStatus | AiAgentRunStatus[],
  to: AiAgentRunStatus,
  patch: AgentRunStatusPatch = {},
  guard?: SQL,
  options: { leaveComputeReservation?: boolean } = {},
): Promise<boolean> {
  const fromStatuses = Array.isArray(from) ? from : [from];
  const newTerminal = isTerminalRunStatus(to) && !fromStatuses.every(isTerminalRunStatus);
  const moved = await inSystemDbContext(async () => {
    const rows = await db
      .update(aiAgentRuns)
      // #13285: a run that did not finish its review never keeps `no_action`.
      .set({
        ...patch,
        ...(patch.outcome ? { outcome: withHonestRunVerdict(to, patch.outcome as Record<string, unknown>) } : {}),
        status: to,
      })
      .where(and(eq(aiAgentRuns.id, runId), inArray(aiAgentRuns.status, fromStatuses), guard))
      .returning({
        id: aiAgentRuns.id,
        orgId: aiAgentRuns.orgId,
        agentId: aiAgentRuns.agentId,
        errorCode: aiAgentRuns.errorCode,
        outcome: aiAgentRuns.outcome,
        profile: aiAgentRuns.profile,
        taskId: aiAgentRuns.taskId,
        // Execution plane W04 — an outstanding compute reservation, released
        // below on any terminal transition. Returned from the CAS itself so
        // the release reads the value the transition actually observed.
        computeReservedCents: aiAgentRuns.computeReservedCents,
        // AI model registry W03 — the funding admission checked; the release
        // below settles on it rather than re-deriving one per org.
        fundingSource: aiAgentRuns.fundingSource,
        // #9451 — NULL = the run never left `queued`, so no sandbox ever ran:
        // the release below settles it at 0, not at the reservation.
        startedAt: aiAgentRuns.startedAt,
      });
    const row = rows[0] ?? null;

    // #5205 W06, spec §6.3: "Add a task outbox record atomically with each
    // task-affecting authoritative transition." A task-linked run reaching a
    // terminal status IS such a transition — it is how the coordinator learns
    // the reasoning attempt produced a proposal, hit `awaiting_approval`, or
    // failed.
    //
    // INSIDE this `inSystemDbContext` block on purpose, unlike the circuit
    // bookkeeping below. `inSystemDbContext` opens the transaction the
    // `set_config(..., true)` GUC is local to, so this insert commits WITH the
    // status write or not at all. That atomicity is the entire value of an
    // outbox: a row written after the commit could be lost by a crash in
    // between, leaving a task waiting on a run that already finished, which is
    // precisely the "run completion events publish after the DB write" gap
    // spec §2 records against the existing `finishRun`.
    //
    // Placed HERE rather than in `runLoop.ts`'s `finishRun` because this
    // function is the single terminalization chokepoint the terminalization
    // contract test pins — so the reaper (`reapStalledAgentRuns`) and
    // `failRunAfterEnqueueFailure` get the wake too, for free. A task whose
    // run was reaped as stalled must still wake; putting this in `finishRun`
    // would have covered only the happy path.
    if (row && row.taskId && newTerminal) {
      await enqueueTaskOutbox(db, {
        orgId: row.orgId,
        taskId: row.taskId,
        sourceKind: 'run',
        sourceId: row.id,
        transitionSeq: RUN_TERMINAL_OUTBOX_TRANSITION_SEQ[to] ?? 0,
      });
    }
    return row;
  });
  if (!moved) return false;

  // Circuit-breaker bookkeeping (wave 6 PR 2, #3828). This is the ONE place a
  // run's status becomes terminal (`reapStalledAgentRuns` and
  // `failRunAfterEnqueueFailure` route through here too, see above), so this
  // is the ONE call site for `recordRunTerminal` — see the terminalization
  // contract test (`runService.terminalization.contract.test.ts`), which
  // asserts nothing else in the codebase writes a terminal status onto
  // `ai_agent_runs` directly.
  //
  // Deliberately OUTSIDE the `inSystemDbContext` block above, and wrapped in
  // its own try/catch: a circuit-accounting statement failure must never be
  // able to poison (and therefore roll back at COMMIT time) the run's own
  // terminal-status write — see `agentCircuit.ts`'s `recordRunTerminal`
  // docstring for the exact Postgres trap this avoids (the same one
  // `createAndEnqueueAgentRun`'s dedupe-key reclaim comment documents for a
  // caught 23505). In every call site that reaches an ambient context with no
  // system scope already active (runLoop.ts's every call; this function's own
  // `failRunAfterEnqueueFailure`), the update above has genuinely already
  // committed on its own connection by the time this runs. The one exception
  // — `reapStalledAgentRuns` called from inside admission's own already-open
  // system context — nests into that SAME uncommitted transaction instead,
  // but is safe by construction: its only errorCode ('stalled') always
  // classifies `neutral` (agentCircuit.ts), so `recordRunTerminal` returns
  // before issuing any SQL at all in that path.
  // Execution plane W04 (#5715) — release an outstanding compute reservation
  // on EVERY terminal transition, in the same chokepoint the circuit
  // bookkeeping uses and for the same reason: the two hand-picked release
  // sites (the run loop's `finalizeWorkspaceForRun`, admission's
  // enqueue-failure path) only cover runs that got that far. A worker killed
  // mid-run, or a run stopped at the pre-start policy gate, reaches a terminal
  // status through `reapStalledAgentRuns` / `transitionRunStatus` alone — and
  // left its reservation standing, which (a) counts against the org's daily
  // compute ceiling until UTC midnight, refusing that org's later analyses
  // with `compute_budget_exceeded`, and (b) never bills the compute the
  // provider really did run.
  //
  // Settled at the RESERVATION, not at zero: spec §9's "usage unavailable ⇒
  // settle at the reservation, never $0" — a run we lost track of is exactly
  // the case where the measured number is gone. A normally finished run has
  // already settled (which NULLs the column), so this is a no-op for it, and
  // `settleComputeCents` settles each run attempt at most once (#9451: the
  // first settle claims it; a later one changes nothing and bills nothing).
  //
  // #9451 — a run that never STARTED (enqueue failure, cancelled while
  // queued) ran no sandbox, so it is settled at 0: billing it the worst case
  // would charge an org for compute that never existed.
  const outstandingReservation = moved.computeReservedCents ?? 0;
  if (isTerminalRunStatus(to) && outstandingReservation > 0 && !options.leaveComputeReservation) {
    try {
      await settleComputeCents(
        // NULL = admitted before W03: the previous fail-safe.
        moved.orgId, moved.id, moved.startedAt ? outstandingReservation : 0, moved.fundingSource ?? 'platform',
      );
    } catch (error) {
      console.error('[aiAgentRunService] compute reservation release failed; the org keeps a held reservation', {
        runId, orgId: moved.orgId, reservedCents: outstandingReservation, error,
      });
      captureException(error instanceof Error ? error : new Error(String(error)));
    }
  }

  if (newTerminal) {
    try {
      const runVerdict: AgentRunVerdict | null =
        moved.outcome.runVerdict === 'needs_attention' ? 'needs_attention' : null;
      await recordRunTerminal(
        { id: moved.id, orgId: moved.orgId, agentId: moved.agentId, profile: moved.profile },
        to,
        moved.errorCode,
        runVerdict,
      );
    } catch (error) {
      console.error('[aiAgentRunService] circuit bookkeeping failed (non-fatal)', {
        runId, orgId: moved.orgId, agentId: moved.agentId, to, error,
      });
    }
  }
  return true;
}
