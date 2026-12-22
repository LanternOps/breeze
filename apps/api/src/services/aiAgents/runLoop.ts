/**
 * The headless agent run loop (AI agents wave 3c, Task 4).
 *
 * This is the only place a Breeze AI agent actually thinks. It drives the
 * Claude Agent SDK's `query()` directly — deliberately NOT through
 * `streamingSessionManager`, which is the SSE/browser session state machine
 * (input controllers, partial-message streaming, resume) and serves nothing a
 * headless run needs. What genuinely IS shared is shared: the same in-process
 * MCP tool server (`createBreezeMcpServer`), the same guardrail machinery, the
 * same child-env builder.
 *
 * ## Where authority comes from
 *
 * Tool authority on this path is STRUCTURAL and comes from exactly one call:
 * `checkAgentGuardrails(toolName, input, policy)`, where `policy` is derived
 * from the run's IMMUTABLE `policy_snapshot` — not from the agent's current
 * row, and never from tool input. `checkToolPermission` is never called: an
 * agent has no user role to authorize against, and the RBAC helpers fail OPEN
 * for a token-less principal. Nothing the model reads — operator instructions,
 * a file on a device, an alert body — can reach that call: prose is not a
 * parameter of it. See `runnerPrompt.ts` for the prompt-side half.
 *
 * ## Why this module is not in `jobs/aiAgentRunner.ts`
 *
 * Deliberate deviation from the plan's file list. `jobs/aiAgentRunner.ts` owns
 * BullMQ durability; putting the loop there would (a) push that file past 600
 * lines mixing two concerns, and (b) force every service-level test of the
 * hooks — the red-team contract suite most of all — to drag BullMQ and Redis
 * into its module graph just to reach a pure function. `executeAgentRun` is
 * still re-exported from `jobs/aiAgentRunner.ts`, so the queue processor's
 * contract is unchanged.
 *
 * ## DB context
 *
 * The BullMQ processor holds NO ambient DB context on purpose (a run can last
 * the full 600s wall-clock ceiling; holding a pooled connection
 * idle-in-transaction for that long is the #1105 pool-exhaustion shape). Every
 * DB touch here self-contexts, and the SDK loop itself runs under
 * `runOutsideDbContext` so the SDK's tool handlers never inherit one.
 */
import { and, eq } from 'drizzle-orm';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { unknownToolArgsHooks } from '../aiSdkToolArgGuard';
import { SDK_PERMISSION_MODE } from '../llm/sdkChildEnvGuards';
import type {
  AgentRunVerdict,
  AiAgentKind,
  AiAgentLimits,
  AiAgentPolicy,
  AiAgentRunProfile,
  AiSweepKind,
  FleetDesignOutcomeRefs,
} from '@breeze/shared';
import { AI_SWEEP_KINDS } from '@breeze/shared';
import type { AiAgentRunStatus } from '@breeze/shared';
import { agentRunModelRole } from './agentModelRole';
import { envFlag } from '../../config/env';
import {
  db,
  getCurrentDbAccessContext,
  runOutsideDbContext,
  withSystemDbAccessContext,
} from '../../db';
// Direct module imports, not the schema barrel — see the same note in runService.
import { aiAgents, aiAgentRuns } from '../../db/schema/aiAgents';
import { alertCorrelationGroups, alerts } from '../../db/schema/alerts';
import { devices } from '../../db/schema/devices';
import { organizations } from '../../db/schema/orgs';
import { createActionIntent } from '../actionIntents/intentService';
import { captureException } from '../sentry';
import { loadTaskFence, type TaskFence } from '../aiOperator/taskService';
import { buildTaskOperationKey } from '../aiOperator/operationKey';
import { TOOL_TIERS, chatToolDomain, createBreezeMcpServer, listChatSurfaceToolNames } from '../aiAgentSdkTools';
import { MAX_TOOL_TIMEOUT_MS } from '../toolTimeouts';
import { DEFAULT_TOOL_PROFILE_FACTS } from '../aiModels/toolProfileFacts';
import { applyRunToolProfile } from './runToolProfile';
import type { PostToolUseCallback, PreToolUseCallback } from '../aiAgentSdkTools';
import { reportMissingSdkToolUseId } from '../aiToolUseCorrelation';
import { checkBudgetDetailed, type AiBillingSource } from '../aiCostTracker';
import {
  markAiBudgetReservationIndeterminate,
  releaseUnusedAiBudgetReservation,
  reserveAiBudget,
} from '../aiBudgetReservations';
import {
  checkAgentGuardrails,
  isNeverAgentTool,
  checkGuardrails,
  isReadOnlyResolution,
  requiredPermissionsForTool,
  TOOL_ACTION_INPUT_KEYS,
  type AgentGuardrailPolicy,
} from '../aiGuardrails';
import { preApprovalToolInputRefusal } from '../aiToolSchemas';
// W5 PR C (#5220): the leaf name rule; the agent flow gate is loaded on first use.
import { isFlowToolName } from '../flows/toolNames';
import {
  assertToolCallWithinCeiling,
  CeilingViolationError,
  GrantInactiveError,
  resolveGrantCeiling,
  type GrantCeiling,
} from '../wisp/grantAuthority';

import { ceilingCoversUnattendedRead, classifyWispUnattendedRead } from '../wisp/unattendedReads';
import {
  STANDING_CHECK_UNAVAILABLE_MESSAGE,
  evaluateStandingInstructions,
  standingConflictDescription,
} from '../wisp/standingInstructionGate';

/** Wisp W02 — how long one run frame reuses a resolved delegation ceiling. */
const GRANT_CEILING_MEMO_MS = 15_000;
import { loadProposalGuardrailContext } from '../scriptProposals';
import { publishEvent } from '../eventBus';
import { prepareSdkChild, sdkModelOptions, type SdkChildDispatch } from '../aiModels/connectionFactory';
import {
  newSdkTurnObservation,
  observeSdkMessage,
  sdkTurnUsage,
  type BilledUsage,
  type SdkResultLike,
  type SdkUsageSnapshot,
  type TurnOutcome,
} from '../aiModels/invocationUsage';
import { promptProvenanceFor, renderSystemPrompt } from '../aiModels/promptProfiles';
import { refusalHeadline } from '../aiModels/refusals';
import { reportIfPlatformKeyMissing } from '../aiModels/oneShotUnavailable';
import { resolveModel, type FailoverOrigin, type ResolvedModel } from '../aiModels/resolveModel';
import {
  FAILOVER_CAUSES,
  hopIdempotencyKey,
  MAX_FAILOVER_HOP,
  nextTerminalProviderCause,
  shouldFailOverNow,
  type FailoverCause,
  type ProviderFailureCause,
} from '../aiModels/failover';
import { failoverOriginOf } from '../aiModels/failoverDispatch';
import { noteProviderFailure } from '../aiModels/offeringHealth';
import { priceUsage, settleInvocation, sumCostCents } from '../aiModels/settleInvocation';
import { safeErrorMessage } from '../aiModels/safeDbError';
import { turnBindingFrom, type TurnBinding } from '../aiModels/turnBinding';
import {
  agentRunReservationBaseKey,
  hopReservationSessionId,
  markStaleHopReservations,
  nextAgentHop,
  probeAgentHop,
  recordServedHop,
  startHopFor,
  type NextAgentHop,
} from './agentRunFailover';
import { admissionFailoverOf } from './admissionFailover';
import { AgentRunBlockedError, blockedOutcome, notifyModelBlocked } from './modelBlocked';
import type { ToolExecutionContext } from '../toolExecutionContext';
import { EXPORT_DEFAULT_MAX_BYTES } from '../aiToolsExport';
import type { AuthContext } from '../../middleware/auth';
import { AgentRunOwnershipError, buildAgentAuthContext } from './agentAuthContext';
import { resolveActOperation, type ActTarget } from './actManifest';
import {
  revalidateActExecution,
  type ActAssetPin,
  type ActReservationState,
} from './actRevalidation';
import { actTargetSummary, recordActVerifyFailureAlert, verifyActExecution } from './actVerify';
import { executeBuiltInPlaybookForRun } from './playbookActExecutor';
import { resolveEffectiveAgentSystem, type ResolvedAgent } from './effectivePolicy';
import { agentRunMatchesResourceScope, hasAgentResourceScope } from './runResourceScope';
import { loadTicketContext, type TicketRunContext } from './ticketContext';
import { loadAnomalyContext, type AnomalyRunContext } from './anomalyContext';
import { getCachedAiKillStateSnapshot, readAiKillState } from '../aiKillState';
import {
  closeAgentRunSession,
  completeToolExecution,
  createAgentRunSession,
  reconcileHungExecutions,
  recordRunAssistantTurn,
  recordRunTaskPrompt,
  startToolExecution,
} from './executionLedger';
import { deliverRunFinishedNotifications } from './runFinishedNotify';
import { transitionRunStatus } from './runService';
import {
  createRunStopSignal,
  readRunStatusForStop,
  recordStoppedRunSpend,
  RUN_STOP_POLL_MS,
  type RunStopSignal,
} from './runStop';
// jobs/, not services/ — the durable retry lane for a notify failure (Task 6,
// #3826). BullMQ-touching but harmless to import here: `enqueueAgentNotifyRetry`
// itself lazily constructs its Queue only when actually called (services/redis.ts
// never connects at import time), and this module does NOT import runLoop.ts
// back — see runFinishedNotify.ts's header for why that direction would cycle.
import { enqueueAgentNotifyRetry } from '../../jobs/agentNotifyRetryWorker';
// Same "harmless to import here" reasoning as `enqueueAgentNotifyRetry` above
// (jobs/, not services/): the fix-watch Queue is constructed lazily and this
// module does not import runLoop.ts back — see fixWatchWorker.ts's header.
import { scheduleFixWatch } from '../../jobs/fixWatchWorker';
import { actEvidenceSourceId, insertOpEvidence, type OpEvidenceInsert } from './opEvidence';
import {
  buildAgentRunSystemPrompt,
  analysisPromptContext,
  buildAgentRunTaskPrompt,
  type AgentRunAnomalyPromptContext,
  type AgentRunDesignPromptContext,
  type AgentRunNarrativePromptContext,
  type AgentRunPromptContext,
  type AgentRunSweepPromptContext,
  type AgentRunTicketPromptContext,
} from './runnerPrompt';
import {
  buildOutcomeSdkTools,
  isOutcomeTool,
  OUTCOME_MCP_TOOL_NAMES,
  outcomeToolsForRun,
  validateOutcomeToolInput,
  type PatchPlanToolRefs,
} from './outcomeTools';
import { isVerdictProfile, verdictLimits, verdictToolAllowlist } from './verdictProfile';
import { isSweepProfile, sweepLimits, sweepToolAllowlist } from './sweepProfile';
import { isNarrativeProfile, narrativeLimits, narrativeToolAllowlist } from './narrativeProfile';
import { isTriageProfile, triageLimits, triageToolAllowlist } from './triageProfile';
import { isDesignProfile, designLimits, designToolAllowlist } from './designProfile';
import { AI_AGENT_LIMIT_DEFAULTS } from '@breeze/shared';
import { isPatchProfile, patchLimits, patchToolAllowlist } from './patchProfile';
import { isResearchProfile, researchDepthOf, researchLimits, researchToolAllowlist } from './researchProfile';
import { loadResearchContext, ResearchContextUnavailableError } from './researchContext';
import { loadProvenFixesForRun, profileConsultsFixMemory } from '../fixMemory/runMemory';
import type { ResearchToolRefs } from './researchSubmission';
import { analysisContinuationFromTriggerRef, analysisLimits, analysisToolAllowlist, isAnalysisProfile } from './analysisProfile';
import { loadHandleManifest } from './analysisContinuation';
import { assessmentLimits, assessmentToolAllowlist, isAssessmentProfile } from './assessmentProfile';
import {
  isTroubleshootProfile, TROUBLESHOOT_MAX_ACTIONS_PER_RUN, troubleshootLimits, troubleshootToolAllowlist,
  troubleshootPromptContextFromTriggerRef, type TroubleshootPromptContext,
} from './troubleshootProfile';
import {
  isInTicketWorkFloor, isTicketWorkProfile, TICKET_WORK_MAX_ACTIONS_PER_RUN, TICKET_WORK_READ_TOOLS, ticketWorkLimits,
  ticketWorkPromptContextFromTriggerRef, ticketWorkToolAllowlist,
} from './ticketWorkProfile';
import { emitRunProgress, progressLabelFor } from './runProgress';
import { loadAssessmentContext } from '../wisp/assessment';
import { watchPromptLines } from '../wisp/watches';
import type { AgentRunAssessmentPromptContext } from './assessmentPrompt';
import { isToolAllowlisted } from './toolAllowlist';
import { aiTools } from '../aiToolNames';
import { toolActionEnum } from '../aiToolActions';
import { getSandboxBackend, type SandboxUsage } from '../workspace/sandboxBackend';
import { WorkspaceService } from '../workspace/workspaceService';
import { WORKSPACE_MEMORY_GB } from '../workspace/workspacePaths';
import { registerWorkspace, unregisterWorkspace } from '../workspace/workspaceRegistry';
import { calculateComputeCents, settleComputeCents } from '../aiCostTracker';
import type { AiAgentRunStagedInputs, AiRunExportGrants } from '../../db/schema/aiAgents';
import { PatchEvidenceUnavailableError, loadPatchEvidence, patchEvidenceRefs } from './patchEvidence';
import {
  finalizeAssessment,
  finalizeFleetDesign,
  finalizePatchPlan,
  finalizeResearch,
  finalizeNarrative,
  finalizeSweep,
  finalizeTicketTriage, finalizeTicketWork,
  finalizeVerdict,
} from './runFinalizers';
import type {
  AgentRow,
  AgentRunOutcome,
  LoopResult,
  OutcomeExecutedAction,
  OutcomeProposedAction,
  RunContext,
  RunRow,
} from './runLoopTypes';

/**
 * Re-exported (issue #4451) so every existing importer of the run outcome
 * shape keeps its current `./runLoop` path after the types moved into
 * `runLoopTypes.ts`.
 */
export type {
  AgentRunOutcome,
  OutcomeExecutedAction,
  OutcomeProposedAction,
  TicketProposalOutcome,
} from './runLoopTypes';
import { loadSweepEvidence } from './sweepEvidence';
import { loadNarrativeContext } from './narrativeContext';
import { designBaselineNumbers, loadDesignEvidence } from './designEvidence';
import { capAtBoundary } from '../../utils/capAtBoundary';

/** `ai_agent_runs.summary` is `text`, but a reviewer reads the first screen. */
export const RUN_SUMMARY_MAX_CHARS = 2000;

/** Cut at a paragraph/sentence/word boundary with a visible "…" marker (#11977). */
export function capRunSummary(summary: string): string {
  return capAtBoundary(summary, RUN_SUMMARY_MAX_CHARS);
}

/**
 * What the model gets back when a mutation is intercepted. Worded as SUCCESS on
 * purpose: a model that reads "denied" here retries with different arguments or
 * hunts for another tool that does the same thing, which is exactly the
 * behaviour shadow mode exists to avoid.
 */
export const PROPOSAL_RECORDED_TEXT =
  'Recorded as a proposal (shadow mode) — this is the expected outcome, not an error. '
  + 'A human will review it. Do not retry this call and do not look for another way to '
  + 'perform it.';

/** Error carrying the short code that lands in `ai_agent_runs.error_code` (varchar(64)). */
export class AgentRunError extends Error {
  readonly errorCode: string;

  constructor(errorCode: string, message: string) {
    super(message);
    this.name = 'AgentRunError';
    this.errorCode = errorCode;
  }
}

/**
 * Same skip-if-already-system shape as `runService.inSystemDbContext`: a bare
 * system wrapper is a no-op inside an ambient request context (so exit first),
 * and re-entering from an already-system context would take a SECOND pooled
 * connection while the first is still held.
 */
function inSystemDbContext<T>(fn: () => Promise<T>): Promise<T> {
  if (getCurrentDbAccessContext()?.scope === 'system') return fn();
  return runOutsideDbContext(() => withSystemDbAccessContext(fn));
}

/** `ai_agent_runs.served_failover_cause` is text: read it defensively. */
function asFailoverCause(value: string | null | undefined): FailoverCause | null {
  return value && (FAILOVER_CAUSES as readonly string[]).includes(value) ? (value as FailoverCause) : null;
}

function isProviderFailureCause(cause: FailoverCause | null): cause is ProviderFailureCause {
  return cause !== null && cause !== 'ineligible' && cause !== 'cooldown';
}

/**
 * AI model registry W09 (#7607): the binding of an agent-run hop. Hop 0 is
 * W03's binding unchanged. Hop n > 0 carries the RUN's provenance (its hop
 * index and cause, as recorded on the run row), so the binding a re-driven
 * run rebuilds matches the one its hop reserved, and the ledger row keeps
 * `failover_hop` / `failover_cause` (Codex review 5).
 */
function agentHopBinding(
  resolved: ResolvedModel,
  hop: number,
  cause: FailoverCause | null,
  admissionFailover: TurnBinding['failover'] | null = null,
): TurnBinding {
  const binding = turnBindingFrom(resolved);
  // #7787: hop 0 of a run ADMISSION put on a fallback (primary cooling or
  // ineligible) records admission's provenance, as chat does — unless this
  // re-resolution itself moved, whose provenance then describes the serve.
  if (hop === 0) return binding.failover || !admissionFailover ? binding : { ...binding, failover: admissionFailover };
  const recordedCause = cause ?? binding.failover?.cause ?? null;
  if (!recordedCause) return binding;
  return { ...binding, failover: { fromOfferingId: binding.failover?.fromOfferingId ?? null, hop, cause: recordedCause } };
}

/** Observability must never turn a finished run into a failed one. */
async function safePublish(
  type: Parameters<typeof publishEvent>[0],
  orgId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await publishEvent(type, orgId, payload, 'ai-agent-runner');
  } catch (error) {
    console.error('[aiAgentRunLoop] failed to publish run event', { type, orgId, error });
  }
}

async function loadRunContext(runId: string): Promise<RunContext | null> {
  const ctx = await inSystemDbContext(async (): Promise<RunContext | null> => {
    const [run] = await db
      .select({
        id: aiAgentRuns.id,
        agentId: aiAgentRuns.agentId,
        orgId: aiAgentRuns.orgId,
        deviceId: aiAgentRuns.deviceId,
        alertId: aiAgentRuns.alertId,
        ticketId: aiAgentRuns.ticketId,
        anomalyIncidentId: aiAgentRuns.anomalyIncidentId,
        status: aiAgentRuns.status,
        modeAtStart: aiAgentRuns.modeAtStart,
        triggerKind: aiAgentRuns.triggerKind,
        policySnapshot: aiAgentRuns.policySnapshot,
        profile: aiAgentRuns.profile,
        correlationGroupId: aiAgentRuns.correlationGroupId,
        scheduleId: aiAgentRuns.scheduleId,
        triggerRef: aiAgentRuns.triggerRef,
        // #5205 W06 — the run's AI Operator task linkage. Loaded here rather
        // than looked up on demand: the pre-tool hook consults `taskId` on
        // EVERY tool call (the task fence), so a per-call lookup would be a
        // second round trip on the model's critical path.
        taskId: aiAgentRuns.taskId,
        taskStepKey: aiAgentRuns.taskStepKey,
        taskAttemptOrdinal: aiAgentRuns.taskAttemptOrdinal,
        // Wisp W02 — the pinned delegation grant; the pre-tool hook checks the
        // ceiling on every call when set.
        grantId: aiAgentRuns.grantId,
        grantRevisionId: aiAgentRuns.grantRevisionId,
        // Execution plane W04 — the frozen inputs and the compute reservation.
        stagedInputs: aiAgentRuns.stagedInputs,
        computeReservedCents: aiAgentRuns.computeReservedCents,
        // AI model registry W03 — admission's model decision (finding 6).
        fundingSource: aiAgentRuns.fundingSource,
        admittedOfferingId: aiAgentRuns.admittedOfferingId,
        // AI model registry W09 — the failover hop a re-driven run resumes on.
        servedOfferingId: aiAgentRuns.servedOfferingId,
        servedFundingSource: aiAgentRuns.servedFundingSource,
        servedFailoverHop: aiAgentRuns.servedFailoverHop,
        servedFailoverCause: aiAgentRuns.servedFailoverCause,
        // #7787 — the failover source admission (or a hop) recorded.
        servedFailoverFromOfferingId: aiAgentRuns.servedFailoverFromOfferingId,
        // W03: a continuation run (lineage stamped by admission).
        continuedFromRunId: aiAgentRuns.continuedFromRunId,
      })
      .from(aiAgentRuns)
      .where(eq(aiAgentRuns.id, runId))
      .limit(1);
    if (!run) return null;

    const [agent] = await db
      .select({
        id: aiAgents.id,
        orgId: aiAgents.orgId,
        partnerId: aiAgents.partnerId,
        name: aiAgents.name,
        kind: aiAgents.kind,
        recipients: aiAgents.recipients,
      })
      .from(aiAgents)
      .where(eq(aiAgents.id, run.agentId))
      .limit(1);
    if (!agent) return null;

    const [org] = await db
      .select({ id: organizations.id, partnerId: organizations.partnerId, name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, run.orgId))
      .limit(1);
    if (!org?.partnerId) return null;

    // The device's CURRENT site, always read here and never taken from tool
    // input: it is what bounds the agent's blast radius (spec §3.2), and a run
    // admitted before a device moved sites must follow the device.
    //
    // The `org_id` predicate is NOT redundant with the run row: this select
    // runs in a SYSTEM context (full RLS bypass), so the tenant boundary has to
    // be written out by hand. A device can leave this org between admission and
    // delivery — moveOrg re-stamps the device (and `alerts`, which is in
    // CORE_DEVICE_ORG_DENORMALIZED_TABLES) into the NEW org while the run
    // deliberately stays home — and an unpinned read would then feed another
    // tenant's hostname/OS/site into this org's prompt and run summary. Missing
    // (moved or deleted) reads as "no device", which the prompt handles.
    let device: RunContext['device'] = null;
    if (run.deviceId) {
      const [row] = await db
        .select({
          id: devices.id,
          siteId: devices.siteId,
          hostname: devices.hostname,
          osType: devices.osType,
        })
        .from(devices)
        .where(and(eq(devices.id, run.deviceId), eq(devices.orgId, run.orgId)))
        .limit(1);
      device = row ?? null;
      if (!row) {
        console.warn('[aiAgentRunLoop] run device is not (or no longer) in the run org', {
          runId, orgId: run.orgId, deviceId: run.deviceId,
        });
      }
    }

    let alert: RunContext['alert'] = null;
    if (run.alertId) {
      const [row] = await db
        .select({ title: alerts.title, severity: alerts.severity, message: alerts.message })
        .from(alerts)
        .where(and(eq(alerts.id, run.alertId), eq(alerts.orgId, run.orgId)))
        .limit(1);
      alert = row ?? null;
      if (!row) {
        console.warn('[aiAgentRunLoop] run alert is not (or no longer) in the run org', {
          runId, orgId: run.orgId, alertId: run.alertId,
        });
      }
    }

    // Same "moved/deleted reads as absent" posture as device/alert above —
    // this read is ALSO org-pinned inside `loadTicketContext` itself (it
    // runs under this same system context), for the identical reason: a
    // ticket can move org between admission and delivery.
    let ticket: RunContext['ticket'] = null;
    if (run.ticketId) {
      try {
        ticket = await loadTicketContext(run.ticketId, run.orgId);
      } catch (error) {
        console.error('[aiAgentRunLoop] failed to load ticket context', {
          runId, orgId: run.orgId, ticketId: run.ticketId, error,
        });
      }
      if (!ticket) {
        console.warn('[aiAgentRunLoop] run ticket is not (or no longer) in the run org', {
          runId, orgId: run.orgId, ticketId: run.ticketId,
        });
      }
    }

    // Same "moved/deleted reads as absent" posture as device/alert/ticket
    // above — this read is ALSO org-pinned inside `loadAnomalyContext` itself
    // (it runs under this same system context), for the identical reason: an
    // incident can move org between admission and delivery.
    let anomaly: RunContext['anomaly'] = null;
    if (run.anomalyIncidentId) {
      try {
        anomaly = await loadAnomalyContext(run.anomalyIncidentId, run.orgId);
      } catch (error) {
        console.error('[aiAgentRunLoop] failed to load anomaly context', {
          runId, orgId: run.orgId, anomalyIncidentId: run.anomalyIncidentId, error,
        });
      }
      if (!anomaly) {
        console.warn('[aiAgentRunLoop] run anomaly incident is not (or no longer) in the run org', {
          runId, orgId: run.orgId, anomalyIncidentId: run.anomalyIncidentId,
        });
      }
    }

    // Phase 2 wave P2-1 (alert verdicts). Same "missing reads as null, never
    // as a hard failure" shape as the device/alert reads above — a group can
    // be deleted or its org can drift between admission and delivery.
    let correlationGroup: RunContext['correlationGroup'] = null;
    if (run.correlationGroupId) {
      const [row] = await db
        .select({
          id: alertCorrelationGroups.id,
          memberCount: alertCorrelationGroups.memberCount,
          noiseReductionPercent: alertCorrelationGroups.noiseReductionPercent,
          rootAlertId: alertCorrelationGroups.rootAlertId,
          metadata: alertCorrelationGroups.metadata,
        })
        .from(alertCorrelationGroups)
        .where(and(
          eq(alertCorrelationGroups.id, run.correlationGroupId),
          eq(alertCorrelationGroups.orgId, run.orgId),
        ))
        .limit(1);
      if (row) {
        const metadata = row.metadata as Record<string, unknown> | null;
        const correlationTypes = Array.isArray(metadata?.correlationTypes)
          ? (metadata.correlationTypes as unknown[]).filter((s): s is string => typeof s === 'string')
          : [];
        correlationGroup = {
          id: row.id,
          memberCount: row.memberCount,
          noiseReductionPercent: row.noiseReductionPercent,
          rootAlertId: row.rootAlertId,
          correlationTypes,
        };
      } else {
        console.warn('[aiAgentRunLoop] run correlation group is not (or no longer) in the run org', {
          runId, orgId: run.orgId, correlationGroupId: run.correlationGroupId,
        });
      }
    }

    // AI Suggested Fixes W3. Verdict and full runs only, and only when the
    // ORG-PINNED alert or group read above resolved: the signature loader
    // reads by id, so an alert or group that left this org must not be
    // signatured for this run. Runs inside this same system context and opens
    // none of its own; lookupFixes filters by run org + partner and re-checks
    // script ownership itself (W1 Task 16). Never throws: null when memory is
    // off, empty or unavailable.
    let provenFixes: RunContext['provenFixes'] = null;
    const memoryAlertId = alert ? run.alertId : null;
    const memoryGroupId = correlationGroup ? run.correlationGroupId : null;
    if (profileConsultsFixMemory(run.profile) && (memoryAlertId || memoryGroupId)) {
      provenFixes = await loadProvenFixesForRun({
        orgId: run.orgId,
        partnerId: org.partnerId,
        alertId: memoryAlertId,
        correlationGroupId: memoryGroupId,
      });
    }

    // Phase 2 wave P2-2 (scheduled sweeps). Runs INSIDE this same system
    // context (`loadSweepEvidence`'s own header states it manages none of its
    // own) — the `org_id = run.orgId` predicate every one of its statements
    // carries is therefore the only thing keeping one tenant's sweep out of
    // another's rows, exactly like the hand-written org pins above.
    //
    // Read defensively: `trigger_ref` is an untyped jsonb column, and a run
    // could reach here hand-enqueued, half-migrated, or written by an older
    // sweeper. Unknown kinds are DROPPED rather than passed through (a kind
    // with no loader would throw inside `loadSweepEvidence`); missing kinds
    // yield empty evidence, which the prompt renders as "these checks found
    // nothing" — never a failed run.
    let sweep: RunContext['sweep'] = null;
    if (isSweepProfile(run as RunRow)) {
      const ref = (run.triggerRef ?? {}) as { occurrenceKey?: unknown; sweepKinds?: unknown };
      const rawKinds = Array.isArray(ref.sweepKinds) ? ref.sweepKinds : [];
      const kinds = rawKinds.filter(
        (kind): kind is AiSweepKind => (AI_SWEEP_KINDS as readonly unknown[]).includes(kind),
      );
      if (kinds.length !== rawKinds.length) {
        console.warn('[aiAgentRunLoop] dropped unknown sweep kinds from trigger_ref', {
          runId, orgId: run.orgId, requested: rawKinds.length, kept: kinds.length,
        });
      }
      sweep = {
        scheduleId: run.scheduleId ?? '',
        occurrenceKey: typeof ref.occurrenceKey === 'string' ? ref.occurrenceKey : '',
        kinds,
        evidence: await loadSweepEvidence(run.orgId, kinds),
      };
    }

    // Phase 2 wave P2-3 (weekly org narrative). Runs INSIDE this same system
    // context, exactly like the sweep evidence above and for the same reason:
    // `loadNarrativeContext` manages no context of its own, so the `org_id`
    // predicate every one of its statements carries is the only thing keeping
    // one tenant's week out of another's report.
    //
    // Awaited directly, with no try/catch: `loadNarrativeContext` isolates
    // every one of its loaders internally (`Promise.allSettled`-style
    // `settled()` + a `reportLoaderFailure` warning), so a broken table
    // surfaces as an `unavailable` entry the prompt renders as "(not
    // measured)" — it does not throw. `trigger_ref` is read DEFENSIVELY for
    // the same reason the sweep block reads it that way: it is an untyped
    // jsonb column and a run could reach here hand-enqueued or written by an
    // older scheduler.
    let narrative: RunContext['narrative'] = null;
    if (isNarrativeProfile(run as RunRow)) {
      const ref = (run.triggerRef ?? {}) as { occurrenceKey?: unknown };
      narrative = {
        scheduleId: run.scheduleId ?? '',
        occurrenceKey: typeof ref.occurrenceKey === 'string' ? ref.occurrenceKey : '',
        context: await loadNarrativeContext(run.orgId),
      };
    }

    // Fleet Designer W01 (#5651). Runs INSIDE this same system context, exactly
    // like the sweep/narrative loads above — `loadDesignEvidence` manages no
    // context of its own, so the `org_id` predicate every one of its
    // statements carries is the only thing keeping one tenant's fleet out of
    // another's design. `trigger_ref` is read DEFENSIVELY for the same reason
    // the sweep/narrative blocks read it that way.
    //
    // Unlike sweep/narrative, a design run CAN fail here: the spec's own rule
    // is "a run only fails when the device section itself cannot be
    // assembled" — every other section degrades to an `unavailable` entry the
    // prompt renders as "(not measured)", but a design with NO devices at all
    // has nothing to design for.
    let design: RunContext['design'] = null;
    if (isDesignProfile(run as RunRow)) {
      const ref = (run.triggerRef ?? {}) as { occurrenceKey?: unknown; siteId?: unknown };
      const siteId = typeof ref.siteId === 'string' ? ref.siteId : null;
      const evidence = await loadDesignEvidence(run.orgId, { siteId });
      if (evidence.devices.length === 0 && evidence.unavailable.includes('devices')) {
        throw new AgentRunError('design_evidence_unavailable', `device evidence was unavailable for org ${run.orgId}`);
      }
      design = {
        scheduleId: run.scheduleId ?? null,
        occurrenceKey: typeof ref.occurrenceKey === 'string' ? ref.occurrenceKey : null,
        siteId,
        evidence,
      };
    }

    // AI patch agent W01 (#5747). Runs INSIDE this same system context, like
    // the sweep/narrative/design loads above — `loadPatchEvidence` manages no
    // context of its own, so the `org_id` predicate every one of its
    // statements carries is the only tenant boundary. A patch run fails here
    // only when the compliance rollup itself is unavailable (nothing to plan
    // for); every other section degrades to "(not measured)".
    let patch: RunContext['patch'] = null;
    if (isPatchProfile(run as RunRow)) {
      const ref = (run.triggerRef ?? {}) as { occurrenceKey?: unknown; focusDeviceId?: unknown };
      let evidence;
      try {
        evidence = await loadPatchEvidence(run.orgId, org.partnerId ?? null);
      } catch (error) {
        if (error instanceof PatchEvidenceUnavailableError) {
          throw new AgentRunError('patch_evidence_unavailable', `patch compliance rollup was unavailable for org ${run.orgId}`);
        }
        throw error;
      }
      patch = {
        scheduleId: run.scheduleId ?? null,
        occurrenceKey: typeof ref.occurrenceKey === 'string' ? ref.occurrenceKey : null,
        evidence,
        // W04 (#5750): a reactive run's focus hint, read defensively like the rest.
        focusDeviceId: typeof ref.focusDeviceId === 'string' ? ref.focusDeviceId : null,
      };
    }

    // AI Suggested Fixes W2. Runs INSIDE this same system context like the
    // other evidence loaders; its catalog queries carry W1's explicit
    // visibility condition. A device that left the org or has no supported OS
    // fails the run with a typed code rather than researching the wrong box.
    let research: RunContext['research'] = null;
    if (isResearchProfile(run as RunRow)) {
      // A device-less run must fail typed, not hand '' to a uuid column (22P02).
      if (!run.deviceId) throw new AgentRunError('research_device_unavailable', 'remediation_research run has no device');
      try {
        research = await loadResearchContext({
          orgId: run.orgId,
          partnerId: org.partnerId,
          deviceId: run.deviceId,
          triggerRef: (run.triggerRef ?? {}) as Record<string, unknown>,
        });
      } catch (error) {
        if (error instanceof ResearchContextUnavailableError) throw new AgentRunError(error.code, error.message);
        throw error;
      }
    }

    // Wisp analysis sessions W03. Runs INSIDE this same system context;
    // `loadHandleManifest` opens none of its own and pins every read to the
    // run's org. The handles are the admission-frozen ones, read defensively
    // (staged_inputs is jsonb): a malformed value reads as no handles.
    let analysisManifest: RunContext['analysisManifest'] = null;
    if (run.profile === 'analysis') {
      const frozen = (run.stagedInputs as { handles?: unknown } | null)?.handles;
      const handles = Array.isArray(frozen)
        ? frozen.filter((h): h is string => typeof h === 'string')
        : [];
      analysisManifest = await loadHandleManifest({ orgId: run.orgId, handles });
      // A continuation (lineage stamped by admission) whose stored seed fails
      // re-validation runs without it; say so rather than let it pass as a
      // fresh run.
      if (run.continuedFromRunId && !analysisContinuationFromTriggerRef(run.triggerRef)) {
        console.warn('[runLoop] analysis continuation seed unreadable; running without it', {
          runId: run.id, continuedFromRunId: run.continuedFromRunId,
        });
      }
    }

    return {
      run: run as RunRow,
      agent: agent as AgentRow,
      orgPartnerId: org.partnerId,
      orgName: org.name ?? null,
      analysisManifest,
      device,
      alert,
      ticket,
      anomaly,
      correlationGroup,
      sweep,
      narrative,
      design,
      patch,
      research,
      provenFixes,
      // Wisp W05b — loaded below, AFTER this system context is released.
      assessment: null,
      sessionId: null,
      workspace: null,
    };
  });

  // Wisp W05b — an assessment run's grant-scoped context. Loaded OUTSIDE the
  // system block above (its loader opens its own contexts — ceiling, thread,
  // concerns, digest — and must not nest inside this one's connection). A
  // null result means the grant is no longer active: `executeAgentRun` then
  // skips the run with `grant_inactive` before any model call.
  if (ctx && isAssessmentProfile(ctx.run)) {
    ctx.assessment = await loadAssessmentContext({
      id: ctx.run.id,
      orgId: ctx.run.orgId,
      grantId: ctx.run.grantId ?? null,
      grantRevisionId: ctx.run.grantRevisionId ?? null,
      triggerRef: ctx.run.triggerRef ?? {},
    });
  }
  return ctx;
}

function readToolAction(toolName: string, input: Record<string, unknown>): string | undefined {
  const key = TOOL_ACTION_INPUT_KEYS[toolName] ?? 'action';
  const value = input[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * What the pre hook decided for one ALLOWED call, consumed by that call's post
 * hook: its `ai_tool_executions` row (`null` when the ledger write failed or
 * was skipped) and its act-mode asset pin (`null` for an ordinary allow).
 */
export interface AllowedCallState {
  executionId: string | null;
  actPin: ActAssetPin | null;
}

/**
 * Pre → post correlation for one run's ALLOWED tool calls (#8163).
 *
 * The SDK runs MCP tool calls concurrently, so two calls of the same tool in
 * one turn can finish in either order — and a denied call's result echo can
 * arrive while an allowed same-name sibling is still running. Each call's
 * state is therefore keyed by the model's tool_use id, which the SDK hands
 * both hooks for the same call (`PreToolUseCallback`'s `toolUseId`, bound into
 * postToolUse by `postToolUseForCall`). A post hook whose id is not in
 * `byToolUseId` is not an allowed call (a denial or proposal echo) and is
 * ignored.
 *
 * Only a call the SDK sent WITHOUT an id falls back to the per-name FIFOs —
 * which pair by start order and so can mis-pair same-name calls that finish
 * out of order. That fallback is warned and reported once per run.
 */
export interface AgentRunCallPairing {
  /** Allowed calls that carried the SDK tool_use id, by that id. */
  byToolUseId: Map<string, AllowedCallState>;
  /** Fallback only (no SDK id): per-tool count of allowed calls. */
  allowedPending: Map<string, number>;
  /** Fallback only (no SDK id): per-tool FIFO of ledger ids, in lockstep with `actPinPending`. */
  executionIdPending: Map<string, Array<string | null>>;
  /**
   * Fallback only (no SDK id): per-tool FIFO of act-mode asset pins, pushed in
   * LOCKSTEP with `executionIdPending` (a `null` entry for every ordinary
   * allowed call) — the SAME tool name can be BOTH in one run (e.g.
   * `disk_cleanup` preview is a plain read-only allow, `disk_cleanup` execute
   * is act-eligible), so this cannot be a separate independently-sized queue.
   */
  actPinPending: Map<string, Array<ActAssetPin | null>>;
}

/** #12951 — an allowed tool call whose post hook has not recorded it yet. */
export function hasCallsInFlight(pairing: AgentRunCallPairing): boolean {
  if (pairing.byToolUseId.size > 0) return true;
  for (const pending of pairing.allowedPending.values()) if (pending > 0) return true;
  return false;
}

export function createAgentRunCallPairing(): AgentRunCallPairing {
  return {
    byToolUseId: new Map(),
    allowedPending: new Map(),
    executionIdPending: new Map(),
    actPinPending: new Map(),
  };
}

function recordAllowedCall(
  pairing: AgentRunCallPairing,
  toolName: string,
  toolUseId: string | undefined,
  state: AllowedCallState,
): void {
  if (toolUseId) {
    pairing.byToolUseId.set(toolUseId, state);
    return;
  }
  reportMissingSdkToolUseId(pairing, toolName, 'agent_run');
  pairing.allowedPending.set(toolName, (pairing.allowedPending.get(toolName) ?? 0) + 1);
  const pending = pairing.executionIdPending.get(toolName) ?? [];
  pending.push(state.executionId);
  pairing.executionIdPending.set(toolName, pending);
  const pinQueue = pairing.actPinPending.get(toolName) ?? [];
  pinQueue.push(state.actPin);
  pairing.actPinPending.set(toolName, pinQueue);
}

/** Returns the allowed call this result belongs to, or undefined for a denial/proposal echo. */
function takeAllowedCall(
  pairing: AgentRunCallPairing,
  toolName: string,
  toolUseId: string | undefined,
): AllowedCallState | undefined {
  if (toolUseId) {
    const state = pairing.byToolUseId.get(toolUseId);
    if (state) {
      pairing.byToolUseId.delete(toolUseId);
      return state;
    }
    // Not an id-keyed allowed call. Only a pre hook that got NO id for this
    // call can have queued it by name; with ids flowing to both hooks the
    // fallback queues stay empty and this is a denial/proposal echo.
  } else {
    reportMissingSdkToolUseId(pairing, toolName, 'agent_run');
  }
  const remaining = pairing.allowedPending.get(toolName) ?? 0;
  if (remaining <= 0) return undefined;
  pairing.allowedPending.set(toolName, remaining - 1);
  return {
    executionId: pairing.executionIdPending.get(toolName)?.shift() ?? null,
    actPin: pairing.actPinPending.get(toolName)?.shift() ?? null,
  };
}

/**
 * The pre-tool-use hook: 3b's tri-state guardrail is the ONLY authority.
 *
 * Exported so the red-team contract suite can drive it directly and assert that
 * no RBAC helper is ever reached from an agent run.
 */
const GRANT_INACTIVE_DENIAL = 'delegation grant is no longer active';

/** #12951 — the tool result the model sees after a person stopped the run. */
const RUN_STOPPED_DENIAL = 'This run was stopped by a person. Do not call any more tools; stop now.';
const RUN_STOP_UNVERIFIED_DENIAL = 'Could not confirm this run is still allowed to continue. Do not retry this call.';

/** How often a running loop re-reads its status (`RUN_STOP_POLL_MS`); overridable ONLY for tests. */
let runStopPollMs = RUN_STOP_POLL_MS;
export function __setRunStopPollMsForTests(ms: number | null): void {
  runStopPollMs = ms ?? RUN_STOP_POLL_MS;
}

/**
 * How long a stop may wait on a tool call already running before the hop is
 * aborted anyway: the longest a tool may run plus its post-hook. Overridable
 * ONLY for tests.
 */
// The 30 s covers the post-hook's own 10 s bound (`POST_TOOL_USE_TIMEOUT_MS`) with margin.
const STOP_DEFERRAL_BOUND_MS = MAX_TOOL_TIMEOUT_MS + 30_000;
let stopDeferralBoundMs = STOP_DEFERRAL_BOUND_MS;
export function __setStopDeferralBoundMsForTests(ms: number | null): void {
  stopDeferralBoundMs = ms ?? STOP_DEFERRAL_BOUND_MS;
}

/**
 * #11084 Review Focus 2 — a device_troubleshooting run whose grant was paused
 * or revoked mid-run was stopped, not finished: `failed` with `grant_inactive`,
 * so its card and W2's post never read as a completed investigation. Any
 * intents it already raised cannot execute (release re-checks the grant).
 */
export function troubleshootStoppedByGrant(outcome: Pick<AgentRunOutcome, 'deniedActions'>): boolean {
  return outcome.deniedActions.some((denied) => denied.reason === GRANT_INACTIVE_DENIAL);
}

export function createAgentRunPreToolUse(args: {
  // #5205 W06 adds the three task-linkage columns: `taskId` selects
  // `submit_task_step` (via `outcomeToolsForRun`) and switches the tool fence
  // below on; `taskStepKey`/`taskAttemptOrdinal` are the operation identity a
  // Tier-3 proposal reserves under.
  run: Pick<RunRow, 'id' | 'orgId' | 'agentId' | 'profile' | 'taskId' | 'taskStepKey' | 'taskAttemptOrdinal'> & Partial<Pick<RunRow, 'triggerKind' | 'alertId' | 'scheduleId' | 'ticketId' | 'grantId' | 'grantRevisionId'>>;
  agentName: string;
  agentAuth: AuthContext;
  agentKind: AiAgentKind;
  /** `true` in scope; `false` a clean mismatch; `null` unverifiable. Anything
   *  but `true` denies the call — see `isRunResourceScopeCurrent`. */
  revalidateResourceScope?: (toolName: string) => Promise<boolean | null>;
  guardrailPolicy: AgentGuardrailPolicy;
  outcome: AgentRunOutcome;
  intentIds: string[];
  /** The run's execution-ledger session, or `null` if session creation itself failed. */
  sessionId: string | null;
  /**
   * Where each ALLOWED call's state (ledger id, act pin) waits for its post
   * hook — the SAME object the post hook receives. See `AgentRunCallPairing`.
   */
  pairing: AgentRunCallPairing;
  /** In-run `maxActionsPerRun` reservation counter, shared across every
   *  act-mode call in this run (Task 3). */
  actReservation: ActReservationState;
  /**
   * Absolute epoch ms the run's wall-clock ceiling expires at (Global
   * Constraints: playbook executor wall-clock is bounded by the run's
   * REMAINING budget, not a fresh timer per playbook) — same value the SDK
   * loop's own `wallClockTimer` aborts on (see `driveSdkLoop`), threaded
   * through so `playbookActExecutor.ts` can enforce it independently of the
   * SDK's `abortController` (which this synchronous hook does not observe).
   */
  deadlineMs: number;
  /**
   * Fleet Designer W01 (#5651) — the SAME refs `postToolUse` receives,
   * needed here too: `validateOutcomeToolInput('submit_fleet_design', ...)`
   * throws unconditionally when its third argument is omitted (see its own
   * switch case), so without this the pre-hook's own validate-only check
   * below denied EVERY `submit_fleet_design` call before the SDK's real tool
   * handler (which already has `design` via `buildOutcomeSdkTools`) ever
   * ran — a design run could never actually submit. `undefined` on every
   * non-design run, where the switch never reaches that case.
   */
  design?: FleetDesignOutcomeRefs;
  /** Device ids frozen at admission for this run (W03/R4) — see
   *  `ToolExecutionContext.runTargets`. */
  runTargets: readonly string[];
  /** Bytes this run may still stage into artifacts (W03/R4) — see
   *  `ToolExecutionContext.stagedBytesRemaining`. */
  stagedBytesRemaining: number;
  /**
   * AI patch agent W01 — the SAME refs the SDK tool handler and the post-hook
   * receive, for the same reason as `design` above: the pre-hook's
   * validate-only check must not deny every `submit_patch_plan`. `undefined`
   * on every non-patch run.
   */
  patch?: PatchPlanToolRefs;
  /** AI Suggested Fixes W2 — the SAME refs the SDK handler and post-hook receive. */
  research?: ResearchToolRefs;
  /** Wisp analysis sessions W02 — the export grants frozen at admission
   *  (`staged_inputs.exportGrants`); undefined for a pre-W02 or non-analysis
   *  run. See `ToolExecutionContext.exportGrants`. */
  exportGrants?: AiRunExportGrants;
  /**
   * #12951 — the run's stop signal (`runStop.ts`). Checked FIRST on every
   * tool call, with a fresh read of the run's status, so no tool starts after
   * a person's stop has committed. Optional only so the hook stays drivable on
   * its own in the contract suites; `driveSdkLoop` always passes it.
   */
  stopSignal?: Pick<RunStopSignal, 'check'>;
}): PreToolUseCallback {
  const {
    run, agentName, agentAuth, agentKind, guardrailPolicy, outcome, intentIds,
    sessionId, pairing, actReservation, deadlineMs, design, patch, research,
    runTargets, stagedBytesRemaining, exportGrants, stopSignal,
  } = args;

  /** Per-invocation run CONSTRAINTS handed to every ALLOWED tool call (W03).
   *  Built once: identical for every call in the run. No run id or session id
   *  here — a tool reads those from the auth principal (R4). */
  const runFrame: ToolExecutionContext = {
    runTargets,
    stagedBytesRemaining,
    ...(exportGrants !== undefined ? { exportGrants } : {}),
  };

  /**
   * #5205 W06 — the task fence read taken at the top of THIS tool call, kept
   * so `recordProposal` can build the operation key from the SAME
   * `plan_revision` the fence observed. Reading it twice would open a window
   * where the key names a revision the fence never saw, which is precisely
   * the mismatch `evaluateTaskClaimPredicate` would later refuse to dispatch.
   * Null on a non-task run.
   */
  let taskFence: TaskFence | null = null;

  /** #11084 — approval cards a device_troubleshooting or ticket_work run holds; see `recordProposal`. */
  let cardApprovalSlots = 0;

  /**
   * Wisp W02 — the live delegation ceiling of the run's PINNED grant revision,
   * memoised for GRANT_CEILING_MEMO_MS inside this run frame so a burst of
   * tool calls costs one evaluation. Only a successful resolve is memoised: an
   * inactive grant is re-read on every call. Tightening therefore reaches a
   * live run within the memo window; release re-checks independently.
   */
  let grantCeilingMemo: { ceiling: GrantCeiling; at: number } | null = null;
  async function resolvePinnedCeiling(opts: { fresh?: boolean } = {}): Promise<
    { ok: true; ceiling: GrantCeiling } | { ok: false; reason: string; error: string }
  > {
    if (!run.grantId || !run.grantRevisionId) {
      const reason = 'delegation ceiling could not be verified';
      return { ok: false, reason, error: `${reason}. Stop and do not retry.` };
    }
    if (!opts.fresh && grantCeilingMemo && Date.now() - grantCeilingMemo.at < GRANT_CEILING_MEMO_MS) {
      return { ok: true, ceiling: grantCeilingMemo.ceiling };
    }
    try {
      const ceiling = await resolveGrantCeiling(run.grantId, run.grantRevisionId);
      grantCeilingMemo = { ceiling, at: Date.now() };
      return { ok: true, ceiling };
    } catch (error) {
      grantCeilingMemo = null;
      // Same deny shape as the task fence: there is no run-level stop flag, so
      // the model is told to stop and release makes any further effect impossible.
      const reason = error instanceof GrantInactiveError
        ? GRANT_INACTIVE_DENIAL
        : 'delegation ceiling could not be verified';
      if (!(error instanceof GrantInactiveError) || error.kind === 'corrupt') {
        console.error('[aiAgentRunLoop] delegation ceiling read failed; denying', { runId: run.id, grantId: run.grantId, error });
        captureException(error, undefined, { grantId: run.grantId ?? '', runId: run.id, stage: 'run_loop' });
      }
      return { ok: false, reason, error: `${reason}. Stop and do not retry.` };
    }
  }

  /**
   * Every ceiling term for this tool call; the first violation's reason, or
   * null. A tool with no resolvable human permission (no TOOL_PERMISSIONS
   * mapping, unknown action) cannot be shown to sit inside the grantor's
   * authority, so it FAILS CLOSED as a permission violation. Outcome tools
   * never reach here (their branch returns earlier).
   */
  function delegationCeilingDenial(ceiling: GrantCeiling, toolName: string, input: Record<string, unknown>): string | null {
    try {
      assertToolCallWithinCeiling(
        ceiling,
        { toolName, orgId: run.orgId, siteId: guardrailPolicy.deviceSiteId ?? null },
        requiredPermissionsForTool(toolName, input),
      );
      return null;
    } catch (error) {
      if (error instanceof CeilingViolationError) return `outside the delegation ceiling (${error.code})`;
      throw error;
    }
  }

  /** Shared by the ordinary 'propose' disposition AND an act-mode downgrade
   *  (drift/cap-exhaustion) — both record the SAME shape and, for a tier-3
   *  call, submit the SAME action-intent approval. */
  async function recordProposal(
    check: { tier: number },
    toolName: string,
    input: Record<string, unknown>,
    downgradeReason?: string,
    /** #10428 W06: a standing instruction this call conflicts with (warn, not refuse). */
    standingConflictText?: string | null,
  ): Promise<{ allowed: false; error: string }> {
    // #14490: the call's input is checked against the tool's full schema
    // before any approval card slot, intent or notification exists, as chat
    // does (#9854). Release validates the same input with the same check, so a
    // call refused here could only ever fail after a technician approved it
    // (a category-only disk_cleanup execute with no paths). Nothing is filed;
    // the model reads the refusal and can correct the call. Release keeps its
    // own check as the backstop.
    const inputRefusal = preApprovalToolInputRefusal(toolName, input);
    if (inputRefusal) {
      outcome.deniedActions.push({ tool: toolName, reason: inputRefusal });
      return { allowed: false, error: inputRefusal };
    }

    const action = readToolAction(toolName, input);
    const entry: OutcomeProposedAction = {
      tool: toolName,
      ...(action ? { action } : {}),
      args: input,
      ...(downgradeReason ? { downgradeReason } : {}),
    };

    // Tier gate, not a shortcut: createActionIntent admits an ai_agent
    // principal's Tier-2 call as a supervised intent (P2-1) but throws
    // ActionIntentTierError('tool_not_tier3') for tier <= 1. On every profile
    // except device_troubleshooting a Tier-2 proposal is recorded and stops
    // there (no approval object); a troubleshooting run mints one (below).
    let intentError: string | undefined;
    // #11084 — a device-troubleshooting run is forced shadow, so EVERY change
    // it wants is an approval request: Tier 2 too (intentService admits an
    // ai_agent principal's Tier-2 intent as supervised, never
    // policy-decidable). Capped per run so device output cannot flood the
    // approvals queue; the refusal tells the model to stop and summarize.
    //
    // AI-run helpdesk loop W04 (#4176) — a ticket_work run is forced shadow
    // too and mints the same device-scoped cards (the input's deviceId is the
    // pinned device; no ticket scope), capped at TICKET_WORK_MAX_ACTIONS_PER_RUN.
    const cardMinting = isTroubleshootProfile(run) || isTicketWorkProfile(run);
    const cardCap = isTicketWorkProfile(run) ? TICKET_WORK_MAX_ACTIONS_PER_RUN : TROUBLESHOOT_MAX_ACTIONS_PER_RUN;
    if (cardMinting && (check.tier === 2 || check.tier === 3)) {
      if (cardApprovalSlots >= cardCap) {
        const reason = `This run already raised ${cardCap} approval requests, the most per run`;
        outcome.deniedActions.push({ tool: toolName, reason });
        return { allowed: false, error: `${reason}. Do not propose more; finish with your summary.` };
      }
      // Reserved BEFORE the await: the SDK runs tool calls in parallel, so a
      // count taken after the mint would let one turn overshoot the cap. Given
      // back below when no pending intent came of it.
      cardApprovalSlots += 1;
    }
    let leftPending = false;
    if (check.tier === 3 || (cardMinting && check.tier === 2)) {
      try {
        const intent = await createActionIntent(agentAuth, {
          toolName,
          input,
          source: 'ai_agent',
          orgId: run.orgId,
          reason: standingConflictText
            ? standingConflictDescription(standingConflictText, `Proposed by ${agentName} for run ${run.id}`)
            : `Proposed by ${agentName} for run ${run.id}`,
          // #5205 W06, spec §6.2: "Every mutating tool call on a task-linked
          // run must enter the operation reservation path, even if the model
          // calls an existing tool directly." This IS that path — passing the
          // task context makes `createActionIntent` (W04) reserve the
          // `ai_operator_operations` row in the SAME transaction as the intent
          // insert and derive the intent's `idempotency_key` from task
          // identity, so a continuation run re-proposing the same restart
          // converges onto the existing intent (the C6 single-arbiter rule)
          // instead of minting a second one.
          //
          // Note the branch is on `run.taskId`, not on the tool: EVERY tier-3
          // proposal from a task-linked run is a task operation. There is no
          // "direct effect" escape hatch on this path.
          ...(run.taskId && run.taskStepKey && run.taskAttemptOrdinal !== null && taskFence
            ? {
              task: {
                taskId: run.taskId,
                taskStepKey: run.taskStepKey,
                operationKey: buildTaskOperationKey({
                  taskStepKey: run.taskStepKey,
                  planRevision: taskFence.revision,
                  toolName,
                  // The tool's own device argument, resolved server-side by
                  // `createActionIntent`'s scope resolution — used here only
                  // to make the key target-specific.
                  targetId: typeof (input as { deviceId?: unknown }).deviceId === 'string'
                    ? (input as { deviceId: string }).deviceId
                    : null,
                  ordinal: 0,
                }),
                attemptOrdinal: run.taskAttemptOrdinal,
              },
            }
            : {}),
        });
        entry.intentId = intent.id;
        // createActionIntent does NOT throw when nobody can approve: it
        // commits the intent and immediately cancels it with
        // `no_eligible_approvers`, returning that snapshot. Counting such an
        // id towards `awaiting_approval` would end the run in a state that
        // can never resolve, and point the recipients' notification at an
        // /approvals queue the intent will never appear in. Only a genuinely
        // pending intent is something a human still owns.
        if (intent.status === 'pending_approval') {
          intentIds.push(intent.id);
          leftPending = true;
        } else {
          intentError = intent.errorCode ?? `intent ${intent.status}`;
          entry.intentError = intentError;
          console.warn('[aiAgentRunLoop] proposal intent was not left pending approval', {
            runId: run.id, toolName, intentId: intent.id, status: intent.status,
            errorCode: intent.errorCode,
          });
        }
      } catch (error) {
        // no_eligible_approvers, agent_policy_denied, … The PROPOSAL is still
        // recorded — a reviewer needs to see what the agent wanted to do even
        // when no approval will ever arrive — and the model is told why.
        intentError = error instanceof Error ? error.message : String(error);
        entry.intentError = intentError;
        console.warn('[aiAgentRunLoop] proposal could not be submitted for approval', {
          runId: run.id, toolName, error,
        });
      }
    }

    if (cardMinting && (check.tier === 2 || check.tier === 3) && !leftPending) cardApprovalSlots -= 1;
    outcome.proposedActions.push(entry);
    if (cardMinting && leftPending) {
      await emitRunProgress(
        { orgId: run.orgId, runId: run.id },
        'approval',
        `Waiting for approval: ${progressLabelFor(toolName, action ?? null)}`,
      );
    }
    return {
      allowed: false,
      error: intentError
        ? `Proposal recorded but not submitted for approval: ${intentError}. Do not retry.`
        : PROPOSAL_RECORDED_TEXT,
    };
  }

  /** Shared by the ordinary 'allow' tail AND an act-mode 'ok' revalidation —
   *  both write the SAME ledger row and call pairing; only `actPin` (and
   *  therefore the returned `context`) differs. */
  async function recordAllowedExecution(
    toolName: string,
    input: Record<string, unknown>,
    actPin: ActAssetPin | null,
    toolUseId: string | undefined,
  ): Promise<{ allowed: true; context?: ToolExecutionContext }> {
    // Ledger write is best-effort: the tool call is already decided ALLOWED
    // above, and a failure here must never turn that into a denial. A failed
    // (or skipped, when the session itself never got created) write records a
    // `null` sentinel for THIS call, so its post hook completes no row rather
    // than a sibling's.
    let executionId: string | null = null;
    if (sessionId) {
      try {
        executionId = await startToolExecution({ sessionId, toolName, toolInput: input });
      } catch (error) {
        console.error('[aiAgentRunLoop] execution-ledger write failed — tool call still executes', {
          runId: run.id, toolName, error,
        });
        executionId = null;
      }
    }
    recordAllowedCall(pairing, toolName, toolUseId, { executionId, actPin });

    return actPin?.toolExecutionContext
      ? { allowed: true, context: { ...runFrame, ...actPin.toolExecutionContext } }
      : { allowed: true, context: runFrame };
  }

  /** #10973: the ledger row for an unattended read, or null when there is none to rely on. */
  async function startUnattendedReadExecution(toolName: string, input: Record<string, unknown>): Promise<string | null> {
    if (!sessionId) return null;
    try {
      return await startToolExecution({ sessionId, toolName, toolInput: input });
    } catch (error) {
      console.error('[aiAgentRunLoop] unattended read has no ledger row — asking instead', { runId: run.id, toolName, error });
      return null;
    }
  }

  return async (toolName, input, _mcpToolName, toolUseId) => {
    // #12951 — a person's stop, ahead of everything: once the run row has left
    // `running`, no tool call starts. A failed status read refuses this one
    // call (fail closed, like the task fence below) without stopping the run;
    // the next message or the poll reads again. Not a policy denial, so it is
    // not recorded in `deniedActions`.
    if (stopSignal) {
      const stop = await stopSignal.check({ fresh: true });
      if (stop === 'stopped') return { allowed: false, error: RUN_STOPPED_DENIAL };
      if (stop === 'unknown') return { allowed: false, error: RUN_STOP_UNVERIFIED_DENIAL };
    }
    // No `.catch` — `isRunResourceScopeCurrent` already fails closed on a throw.
    if (args.revalidateResourceScope && (await args.revalidateResourceScope(toolName)) !== true) {
      const reason = 'This run\'s device is no longer within the agent\'s resource scope, '
        + 'or that scope could not be verified. Stop and do not retry.';
      outcome.deniedActions.push({ tool: toolName, reason });
      return { allowed: false, error: reason };
    }
    // #5205 W06, spec §7.3 — THE TASK FENCE. There is no run-level cancel in
    // this codebase (baseline C17: `cancelled`/`expired` are valid
    // `ai_agent_runs` statuses with zero production writers and no route), so
    // a task that is paused, stopping, expired or terminal cannot stop its
    // in-flight reasoning run by cancelling it. It fences it at the next tool
    // call and lets it finish, which is exactly this check.
    //
    // Ahead of the outcome-tool branch on purpose: `submit_task_step` is the
    // one call whose result would otherwise be persisted into a checkpoint the
    // task must no longer accept. A fenced task's run may still READ nothing
    // and end; it may not propose, execute, or record.
    if (run.taskId) {
      const fence: TaskFence | null = await loadTaskFence(run.orgId, run.taskId).catch((error: unknown) => {
        // A failed fence read is NOT permission. Refusing on a transient DB
        // error costs one denied tool call in a run that is about to end
        // anyway; allowing on it would let a cancelled task keep acting.
        console.error('[aiAgentRunLoop] task fence read failed; denying', {
          runId: run.id, taskId: run.taskId, error,
        });
        return null;
      });
      if (!fence || fence.fenced) {
        const reason = fence
          ? `AI Operator task ${run.taskId} is fenced (state '${fence.state}')`
          : `AI Operator task ${run.taskId} could not be read`;
        outcome.deniedActions.push({ tool: toolName, reason });
        return { allowed: false, error: `${reason}. Stop and do not retry.` };
      }
      taskFence = fence;
    }

    // W5 PR C (#5220, Decision 9): a FLOW tool (`flow__<slug>`) has no
    // `TOOL_TIERS` entry, so it is gated here, before the delegation ceiling
    // and the generic guardrail: only an allowlisted Tier-1 flow, only from a
    // run with no device, site or delegation ceiling, never a proposal
    // (services/flows/agentFlowTools.ts). The handler starts the run on the
    // descriptor resolved here (the call's gate context).
    if (isFlowToolName(toolName)) {
      const { gateAgentFlowToolCall } = await import('../flows/agentFlowTools');
      const gate = await gateAgentFlowToolCall({ run, agentAuth, toolName, input, guardrailPolicy });
      if (!gate.ok) {
        outcome.deniedActions.push({ tool: toolName, reason: gate.reason });
        return { allowed: false, error: gate.reason };
      }
      const allowed = await recordAllowedExecution(toolName, input, null, toolUseId);
      return { ...allowed, context: { ...allowed.context, flowToolGate: { descriptor: gate.descriptor, call: gate.call } } };
    }

    // Wisp W02 (Wisp design §4.3) — a run admitted under a delegation grant.
    // The grant must still be usable on EVERY call, outcome tools included:
    // nothing is recorded under a paused, revoked or expired grant. The
    // per-term ceiling check runs below, just ahead of the guardrail, so it
    // covers Tier-1 reads (which bypass agent allowlists).
    let grantCeiling: GrantCeiling | null = null;
    if (run.grantId) {
      const pinned = await resolvePinnedCeiling();
      if (!pinned.ok) {
        outcome.deniedActions.push({ tool: toolName, reason: pinned.reason });
        return { allowed: false, error: pinned.error };
      }
      grantCeiling = pinned.ceiling;
    }

    // Outcome tools (Phase 2 wave P2-1, spec §9): checked FIRST, before
    // `checkAgentGuardrails` below, because that guardrail has no allowlist
    // entry for an outcome tool — it isn't in `aiTools`/`TOOL_TIERS` at all —
    // and would deny it as an unknown tool. `submit_alert_verdict` is only
    // ever exposed to the SDK on a verdict-profile run (see the `allowedTools`
    // computation in `driveSdkLoop`), so a full-profile run reaching here is
    // either a stale prompt/tool cache or a hostile attempt to call it
    // anyway — denied and recorded either way.
    if (isOutcomeTool(toolName)) {
      // Review fix (wave P2-1 fix round 1): this branch sits AHEAD of
      // `checkAgentGuardrails`, which is where the env-flag + DB kill switch
      // are normally enforced — an outcome tool bypassed both entirely.
      // Same two checks, same deny reasons, so a kill-switched run cannot
      // record a verdict either.
      if (!envFlag('BREEZE_AI_AGENTS_ENABLED', false)) {
        const reason = 'Autonomous AI agents are disabled';
        outcome.deniedActions.push({ tool: toolName, reason });
        return { allowed: false, error: reason };
      }
      const killState = getCachedAiKillStateSnapshot();
      if (killState.killed) {
        const reason = `Autonomous AI agents are kill-switched (epoch ${killState.epoch})`;
        outcome.deniedActions.push({ tool: toolName, reason });
        return { allowed: false, error: reason };
      }
      // Generalized in wave P2-2 (task 6) from "verdict runs only" to "the
      // tool this run's profile owns": `outcomeToolsForProfile` is the SAME
      // function that decides SDK exposure and post-hook capture below, so a
      // sweep run can never record a verdict (or vice versa) even if a stale
      // tool cache offers the wrong name. The deny reason names the profile
      // because that is the mismatch a reviewer needs to see.
      // #5205 W06: `outcomeToolsForRun`, not `outcomeToolsForProfile` — a
      // task-linked run is a `full`-profile run (whose profile set is empty)
      // that additionally owns `submit_task_step`. Same single-source-of-truth
      // property, widened by one input.
      if (!outcomeToolsForRun(run).includes(toolName)) {
        outcome.deniedActions.push({
          tool: toolName,
          reason: run.taskId
            ? `outcome tool ${toolName} is not available to this task-linked run`
            : `outcome tool ${toolName} is not available to ${run.profile}-profile runs`,
        });
        return { allowed: false, error: 'not available on this run' };
      }
      // AI Suggested Fixes W2 — first submission wins. A second call would
      // otherwise replace an already-validated outcome with whatever the model
      // sends next; tell it so it stops instead of retrying.
      if (toolName === 'submit_suggestions' && outcome.research !== undefined) {
        const reason = 'submit_suggestions was already submitted for this run; the first submission is final';
        outcome.deniedActions.push({ tool: toolName, reason });
        return { allowed: false, error: reason };
      }
      let validated: ReturnType<typeof validateOutcomeToolInput>;
      try {
        validated = validateOutcomeToolInput(toolName, input, toolName === 'submit_patch_plan' ? patch : toolName === 'submit_suggestions' ? research : design);
      } catch (e) {
        return { allowed: false, error: `invalid ${toolName} input: ${(e as Error).message}` };
      }
      // #14490: an assessment's proposed call becomes an approval after the
      // run (`finalizeAssessment`), where the model can no longer correct it.
      // Check it against its tool's full input schema now, as `recordProposal`
      // does for a direct call, so a call release would refuse is never filed.
      // A tool with no core schema is left to the finalizer, as before.
      if (toolName === 'propose_action') {
        const proposal = validated as { toolName: string; input: Record<string, unknown> };
        const inputRefusal = preApprovalToolInputRefusal(proposal.toolName, proposal.input);
        if (inputRefusal) {
          outcome.deniedActions.push({ tool: toolName, reason: `${proposal.toolName}: ${inputRefusal}` });
          return { allowed: false, error: `invalid ${toolName} input: ${inputRefusal}` };
        }
      }
      return { allowed: true, context: runFrame };
    }

    // AI Suggested Fixes W2 — a research run may call ONLY its floor. The
    // guardrail alone would let a read-classified tool outside the floor
    // (e.g. `propose_script`, tier 1) through, and research must never draft
    // or propose anything: the hand-off to the script builder is a human step.
    // Exposure (`onlyTools`) already hides these; this is the authority backstop.
    if (isResearchProfile(run) && !researchToolAllowlist([]).includes(toolName)) {
      const reason = `${toolName} is not available to remediation_research runs`;
      outcome.deniedActions.push({ tool: toolName, reason });
      return { allowed: false, error: reason };
    }
    // Wisp delegation W1 (#11084) — same authority backstop for the
    // troubleshooting floor: a read-classified tool outside it (which the
    // guardrail alone would allow) is refused, so the run's reach is exactly
    // its reads plus the proposable set. Exposure already hides the rest.
    if (isTroubleshootProfile(run) && !troubleshootToolAllowlist([]).includes(toolName)) {
      const reason = `${toolName} is not available to device_troubleshooting runs`;
      outcome.deniedActions.push({ tool: toolName, reason });
      return { allowed: false, error: reason };
    }
    // #11084 Review Focus 1 — the device pin, BEFORE anything is read or
    // proposed: device output may tell the model to act on another device.
    // The agent principal's `allowedDeviceIds` already refuses an execution,
    // but a mutation would otherwise reach recordProposal and become an
    // approval request for the other device. Refuse it here instead.
    if (isTroubleshootProfile(run) && namesAnotherDevice(toolName, input, guardrailPolicy.deviceId ?? null)) {
      const reason = 'a device_troubleshooting run is pinned to its device; a call naming any other device is refused';
      outcome.deniedActions.push({ tool: toolName, reason });
      return { allowed: false, error: `${reason}. Stay on the target device.` };
    }
    // AI-run helpdesk loop W04 (#4176) — the same two backstops for a ticket
    // work run, on its own floor (the nine reads plus the proposable tools its
    // helpdesk agent allows): no ticket write, reply or draft tool is in it,
    // whatever the ticket or the device says. Then the device pin.
    if (isTicketWorkProfile(run) && !isInTicketWorkFloor(toolName, guardrailPolicy.toolAllowlist ?? [])) {
      const reason = `${toolName} is not available to ticket_work runs`;
      outcome.deniedActions.push({ tool: toolName, reason });
      return { allowed: false, error: reason };
    }
    // A read that can span devices (an optional device filter left out) must
    // name the run's device: the run sees only the device its ticket is linked to.
    if (isTicketWorkProfile(run) && omitsDeviceScope(toolName, input)) {
      const reason = `${toolName} must name the target device in a ticket_work run`;
      outcome.deniedActions.push({ tool: toolName, reason });
      return { allowed: false, error: `${reason}. Pass the target device's id.` };
    }
    if (isTicketWorkProfile(run) && namesAnotherDevice(toolName, input, guardrailPolicy.deviceId ?? null)) {
      const reason = 'a ticket_work run is pinned to its device; a call naming any other device is refused';
      outcome.deniedActions.push({ tool: toolName, reason });
      return { allowed: false, error: `${reason}. Stay on the target device.` };
    }

    // #10428 W06: the grantor's standing instructions, under the same ceiling.
    // A confirmed exact deny refuses; any other match is carried onto the
    // proposal's card. A check that cannot run refuses (fails closed).
    let standingConflictText: string | null = null;
    if (grantCeiling) {
      const ceilingDenial = delegationCeilingDenial(grantCeiling, toolName, input);
      if (ceilingDenial) {
        outcome.deniedActions.push({ tool: toolName, reason: ceilingDenial });
        return { allowed: false, error: ceilingDenial };
      }
      let standingDenial: string | null = null;
      try {
        const standing = await evaluateStandingInstructions({ ceiling: grantCeiling, toolName, input, auth: agentAuth });
        if (standing.action === 'refuse') standingDenial = standing.error;
        if (standing.action === 'warn') standingConflictText = standing.text;
      } catch (error) {
        console.error('[aiAgentRunLoop] standing-instruction check failed; denying', { runId: run.id, toolName, error });
        captureException(error instanceof Error ? error : new Error(String(error)));
        standingDenial = STANDING_CHECK_UNAVAILABLE_MESSAGE;
      }
      if (standingDenial) {
        outcome.deniedActions.push({ tool: toolName, reason: standingDenial });
        return { allowed: false, error: standingDenial };
      }
    }

    const guardrailContext = await loadProposalGuardrailContext(input, run.orgId);
    const check = checkAgentGuardrails(toolName, input, guardrailPolicy, guardrailContext);

    if (check.disposition === 'deny') {
      const reason = check.reason ?? 'Denied by agent guardrails';
      outcome.deniedActions.push({ tool: toolName, reason });
      return { allowed: false, error: reason };
    }

    // Review fix (wave P2-1 fix round 1, PLAN CHANGE; reordered review round
    // 2, Minor 2): a verdict run is read-only, full stop — a 'propose' or an
    // 'act' the ordinary guardrail would otherwise record or execute is
    // denied outright instead. This sits BELOW the `check.disposition ===
    // 'deny'` branch above (not merged into it) so a REAL guardrail deny —
    // kill switch, site scope, protected resource, disabled/off, an unknown
    // action — keeps ITS OWN specific reason instead of being overwritten
    // with the generic "verdict runs are read-only"; only 'propose'/'act'
    // ever reach this branch now, since 'deny' and 'allow' have already
    // returned above. Defense in depth on top of `guardrailPolicy.toolAllowlist`
    // already being built from the verdict floor in `driveSdkLoop` (which
    // makes an unlisted mutation deny for the allowlist reason before this
    // is even reached) — this catches anything that reasoning missed, e.g.
    // a read-only-looking tool with a mutating action this list didn't
    // anticipate.
    // Wave P2-2 (task 6): generalized from verdict-only to every READ-ONLY
    // profile. A sweep run is read-only by the same construction (its floor
    // is read-only tools, and `sweepLimits` pins `maxActionsPerRun: 0`), so
    // a 'propose'/'act' disposition on one is the same class of miss this
    // branch was added to catch. The rendered message is unchanged for a
    // verdict run (`run.profile` IS 'verdict' there).
    //
    // Wave P2-3 (task 6): the narrative profile joins them, and is the
    // STRONGEST case of the three — its tool floor is EMPTY
    // (`narrativeProfile.ts`) and `narrativeLimits` pins `maxActionsPerRun:
    // 0`, so a mutating call reaching here at all already means something
    // upstream is wrong. Denying it outright rather than recording a proposal
    // matters because a narrative run has no proposal surface at all: nothing
    // reads `outcome.proposedActions` for this profile, so a recorded
    // proposal would be a mutation request nobody would ever see.
    //
    // Wave P2-4 (task A6): triage joins them, on the SAME footing as
    // narrative — its tool floor (`TRIAGE_TOOL_ALLOWLIST`) is empty too, so
    // no mutating tool is ever exposed to a triage run in the first place;
    // this is defense in depth against anything upstream reaching here
    // anyway. A triage run's real output channel is `submit_ticket_proposal`
    // (an outcome tool, handled above this branch, never reaching here) —
    // nothing reads `outcome.proposedActions` for this profile either.
    //
    // Fleet Designer W01 (#5651): design joins them too. Its tool floor
    // (`DESIGN_TOOL_ALLOWLIST`) is NOT empty — unlike narrative/triage it has
    // a handful of read-only drill-down tools — but `designLimits` still
    // pins `maxActionsPerRun: 0`, and every one of those tools is read-only
    // by construction, so a 'propose'/'act' disposition reaching here is the
    // same class of upstream miss this branch exists to catch. Its real
    // output channel is `submit_fleet_design`, handled above this branch.
    if (
      (isVerdictProfile(run) || isSweepProfile(run) || isNarrativeProfile(run) || isTriageProfile(run)
        || isDesignProfile(run) || isPatchProfile(run) || isResearchProfile(run)
        // Wisp W05b: an assessment's only effect channel is its outcome tools.
        || isAssessmentProfile(run))
      && check.disposition !== 'allow'
    ) {
      const reason = `${run.profile} runs are read-only`;
      outcome.deniedActions.push({ tool: toolName, reason });
      return { allowed: false, error: reason };
    }

    if (check.disposition === 'propose') {
      // #10973 (plan Decision 9): the grant-level unattended-reads switch reaches
      // a troubleshooting run here, and only as propose → allow; every structural
      // refusal above has already returned. Nothing re-checks this read at
      // release, so as in act mode the ceiling is re-resolved FRESH: a switch
      // turned off inside the memo window applies to this very call. The memo
      // only spares that read when the switch is already off.
      const unattendedRead = isTroubleshootProfile(run) && grantCeiling?.unattendedReads === true
        ? classifyWispUnattendedRead(toolName, input, { eventLogs: grantCeiling.unattendedEventLogs === true })
        : null;
      if (unattendedRead) {
        const fresh = await resolvePinnedCeiling({ fresh: true });
        if (!fresh.ok) {
          outcome.deniedActions.push({ tool: toolName, reason: fresh.reason });
          return { allowed: false, error: fresh.error };
        }
        const denial = delegationCeilingDenial(fresh.ceiling, toolName, input);
        if (denial) {
          outcome.deniedActions.push({ tool: toolName, reason: denial });
          return { allowed: false, error: denial };
        }
        if (ceilingCoversUnattendedRead(fresh.ceiling, unattendedRead)) {
          // Unlike an ordinary allowed call, this one needs its ledger row: with
          // no card, the row is the only record that it ran. Under the forced
          // shadow mode, any such row in this profile is one of these reads.
          // No row: ask instead, as the chat gate refuses on a failed audit write.
          const executionId = await startUnattendedReadExecution(toolName, input);
          if (executionId) {
            recordAllowedCall(pairing, toolName, toolUseId, { executionId, actPin: null });
            return { allowed: true, context: { ...runFrame, pinnedWispUnattendedRead: unattendedRead } };
          }
        }
      }
      return recordProposal(check, toolName, input, undefined, standingConflictText);
    }

    if (check.disposition === 'act') {
      // Wisp W02: an act-mode effect runs straight from this hook and never
      // reaches release, so it re-resolves the ceiling FRESH (no memo): a
      // grant revoked a second ago must not execute an effect.
      if (run.grantId) {
        const fresh = await resolvePinnedCeiling({ fresh: true });
        const denial = fresh.ok ? delegationCeilingDenial(fresh.ceiling, toolName, input) : fresh.reason;
        if (denial) {
          outcome.deniedActions.push({ tool: toolName, reason: denial });
          return { allowed: false, error: fresh.ok ? denial : fresh.error };
        }
      }
      // #10428 W06: an effect that matches a standing instruction never runs
      // unattended; a human decides it, with the conflict on the card.
      if (standingConflictText) {
        return recordProposal(check, toolName, input, 'matches a standing instruction', standingConflictText);
      }
      // Same pure resolver `checkAgentGuardrails` already called to reach
      // 'act' — deterministic on the same (toolName, input), so this can
      // only be non-null. The null branch below is defense in depth, never
      // exercised by real dispatch: never let an 'act' disposition reach the
      // execution tail without a manifest match backing it.
      const op = resolveActOperation(toolName, input);
      if (!op) {
        const reason = `Act-mode dispatch could not re-resolve a manifest match for "${toolName}"`;
        console.error('[aiAgentRunLoop] act disposition without a manifest match — denying', {
          runId: run.id, toolName,
        });
        outcome.deniedActions.push({ tool: toolName, reason });
        return { allowed: false, error: reason };
      }

      // Device-less mutations are denied far upstream inside
      // `checkAgentGuardrails` itself (before the act branch is even
      // reached), so `guardrailPolicy.deviceId` is guaranteed non-null here
      // — this check is defense in depth, not the primary gate.
      if (!guardrailPolicy.deviceId) {
        const reason = 'Act-mode execution requires a device-bound run';
        outcome.deniedActions.push({ tool: toolName, reason });
        return { allowed: false, error: reason };
      }

      const revalidated = await revalidateActExecution({
        run: {
          id: run.id,
          orgId: run.orgId,
          agentId: run.agentId,
          agentKind,
          deviceId: guardrailPolicy.deviceId,
          deviceSiteId: guardrailPolicy.deviceSiteId ?? null,
        },
        op,
        toolName,
        input,
        reserved: actReservation,
      });

      if ('deny' in revalidated) {
        outcome.deniedActions.push({ tool: toolName, reason: revalidated.deny });
        return { allowed: false, error: revalidated.deny };
      }

      if ('downgrade' in revalidated) {
        // Drift (act → shadow) or a cap-exhausted reservation — falls into
        // the EXACT same recording path as an ordinary unmatched-mutation
        // proposal under act mode (aiGuardrails.ts's own act branch). Also
        // covers a CUSTOM (non-built-in) `execute_playbook` call: `pinPlaybook`
        // (actRevalidation.ts) downgrades those to a proposal before this
        // function is ever reached, so the executor below only ever sees a
        // playbookId already proven built-in. `revalidated.reason` (#3826
        // cheap nonblocking fix) is set only for a missing/malformed-identity
        // normalizeTarget downgrade — threaded through so the proposal a
        // human reviews carries WHY it wasn't auto-executed.
        return recordProposal(check, toolName, input, revalidated.reason, standingConflictText);
      }

      if (op.key === 'execute_playbook') {
        // Task 5 (#3826): the ONLY op where the manifest owns execution. The
        // ordinary `execute_playbook` tool is a STUB that hands the model the
        // step list to run turn-by-turn — never a rule-equivalent shape for
        // unattended act mode. The deterministic executor replaces it
        // entirely: it does NOT dispatch through `recordAllowedExecution`
        // (the SDK tool never runs), so `pairing` never sees an entry for
        // this call and the post hook ignores its result echo as a
        // non-allowed call (`takeAllowedCall`). The outcome is recorded
        // here, directly, in the SAME shape the post-hook would have used.
        const target = revalidated.pin.target as Extract<ActTarget, { kind: 'playbook' }>;
        const playbookDigest = revalidated.pin.playbookDigest;
        if (!playbookDigest) {
          // Defense in depth: `pinPlaybook` always sets this on an `ok`
          // pin — never reachable via real dispatch.
          const reason = 'Act-mode playbook execution has no pinned digest to execute against';
          console.error('[aiAgentRunLoop] execute_playbook pin missing playbookDigest', { runId: run.id });
          outcome.deniedActions.push({ tool: toolName, reason });
          return { allowed: false, error: reason };
        }

        const dispatchStartedAt = Date.now();
        const result = await executeBuiltInPlaybookForRun({
          run: {
            id: run.id,
            orgId: run.orgId,
            agentId: run.agentId,
            agentKind,
            deviceId: guardrailPolicy.deviceId,
            deviceSiteId: guardrailPolicy.deviceSiteId ?? null,
          },
          agentAuth,
          playbookId: target.playbookId,
          expectedDigest: playbookDigest,
          variables: (input.variables as Record<string, unknown> | undefined) ?? {},
          reserved: actReservation,
          deadlineMs,
        });
        const durationMs = Date.now() - dispatchStartedAt;

        outcome.executedActions.push({
          ...executedActionTrigger(run),
          tool: toolName,
          executionId: '(inline)',
          result: result.execution === 'succeeded' ? 'ok' : 'failed',
          durationMs,
          execution: result.execution,
          verification: result.verification,
          ...(result.verifyDetail ? { verifyDetail: result.verifyDetail } : {}),
          actOpKey: op.key,
          actTargetName: actTargetSummary(target),
        });
        outcome.toolExecutionCount += 1;

        if (result.verification === 'failed') {
          await recordActVerifyFailureAlert({
            run: { id: run.id, orgId: run.orgId, deviceId: guardrailPolicy.deviceId, agentId: run.agentId },
            op: { key: op.key },
            target,
            detail: result.verifyDetail,
          });
        }

        // Worded as success, matching PROPOSAL_RECORDED_TEXT's convention —
        // the playbook already ran; a model reading "denied" here would retry.
        return { allowed: false, error: result.summary };
      }

      // ok: the ONLY remaining path that actually dispatches — through the
      // normal tool implementation, exactly like a plain 'allow'.
      return recordAllowedExecution(toolName, input, revalidated.pin, toolUseId);
    }

    // #11084 — the run card's step feed: one beat per allowed call, labelled
    // from the fixed map only (never tool input or output). emitRunProgress
    // never throws.
    if (isTroubleshootProfile(run) || isTicketWorkProfile(run)) {
      await emitRunProgress({ orgId: run.orgId, runId: run.id }, 'tool', progressLabelFor(toolName, readToolAction(toolName, input) ?? null));
    }
    return recordAllowedExecution(toolName, input, null, toolUseId);
  };
}

/**
 * #11084 — true when the call names any device other than the run's own, via
 * the tool's declared `deviceArgs` or the conventional `deviceId`/`deviceIds`
 * keys. A malformed id (non-string) counts as another device: fail closed.
 */
function namesAnotherDevice(toolName: string, input: Record<string, unknown>, runDeviceId: string | null): boolean {
  const keys = new Set<string>(['deviceId', 'deviceIds', ...(aiTools.get(toolName)?.deviceArgs ?? [])]);
  for (const key of keys) {
    const raw = input[key];
    if (raw == null) continue;
    for (const id of Array.isArray(raw) ? raw : [raw]) {
      if (typeof id !== 'string' || id !== runDeviceId) return true;
    }
  }
  return false;
}

/**
 * #4176 W04 — true when the tool accepts a device argument (`deviceId`,
 * `deviceIds` or its declared `deviceArgs`) and the call passes none: such a
 * call reads across devices rather than the run's one device. A tool with no
 * device argument (a script-library list) is not affected.
 */
function omitsDeviceScope(toolName: string, input: Record<string, unknown>): boolean {
  const tool = aiTools.get(toolName);
  if (!tool) return false;
  const props = (tool.definition.input_schema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  const keys = ['deviceId', 'deviceIds', ...(tool.deviceArgs ?? [])].filter((k) => k in props || (tool.deviceArgs ?? []).includes(k));
  if (keys.length === 0) return false;
  return keys.every((k) => {
    const v = input[k];
    return v == null || (Array.isArray(v) && v.length === 0);
  });
}

/** Wisp W05b — the run's assessment call lists, created on the first captured call. */
function assessmentOutcome(outcome: AgentRunOutcome): NonNullable<AgentRunOutcome['assessment']> {
  outcome.assessment ??= {
    concernsRaised: [], concernsUpdated: [], nudges: [], proposedActions: [], specialistRequests: [],
  };
  return outcome.assessment;
}

/**
 * The post-tool-use hook. `makeHandler` fires postToolUse for REFUSED calls too
 * (with `isError: true`), so the call state the pre hook recorded in `pairing`
 * is what separates a real execution from the echo of a denial or a proposal —
 * without it every denial would be recorded as a failed execution. Each result
 * is paired with its own call's state by the SDK tool_use id (#8163).
 */
export function createAgentRunPostToolUse(args: {
  outcome: AgentRunOutcome;
  /** The SAME object the pre hook records into. See `AgentRunCallPairing`. */
  pairing: AgentRunCallPairing;
  run: {
    id: string; orgId: string; agentId: string; deviceId: string | null; profile: AiAgentRunProfile;
    /** #5205 W06 — selects `submit_task_step` for capture (`outcomeToolsForRun`). */
    taskId?: string | null;
    triggerKind?: RunRow['triggerKind'];
    alertId?: string | null;
    scheduleId?: string | null;
    ticketId?: string | null;
  };
  /** For `verifyActExecution`'s `executeCommand` calls — attribution only. */
  agentUserId: string;
  /**
   * Fleet Designer W01 (#5651) — the refs `submit_fleet_design`'s validation
   * needs (the evidence's device-id set and the server-computed baseline).
   * Set only for a `design`-profile run; computed ONCE by `driveSdkLoop` and
   * reused for the SDK tool build below, so the referential pass and the
   * tool's own schema can never see two different device-id sets for the
   * same run.
   */
  design?: FleetDesignOutcomeRefs;
  /** AI patch agent W01 — see the pre-hook's `patch` param. */
  patch?: PatchPlanToolRefs;
  /** AI Suggested Fixes W2 — see the pre-hook's `research` param. */
  research?: ResearchToolRefs;
}): PostToolUseCallback {
  const { outcome, pairing, run, agentUserId, design, patch, research } = args;

  return async (toolName, input, output, isError, durationMs, _sealed, _handoff, toolUseId) => {
    // Outcome tools (Phase 2 wave P2-1): never went through
    // `recordAllowedExecution` in the pre-hook, so they never touch
    // `pairing`/the execution ledger/the act pipeline — capture the
    // validated verdict and stop, before any of the ordinary accounting below.
    if (isOutcomeTool(toolName)) {
      // Stored BY TOOL NAME (wave P2-2, task 6), gated on the same
      // `outcomeToolsForProfile` the pre-hook denies against — so a name the
      // pre-hook refused can never still land in the outcome via this path.
      if (!isError && outcomeToolsForRun(run).includes(toolName)) {
        switch (toolName) {
          case 'submit_alert_verdict':
            outcome.alertVerdict = validateOutcomeToolInput(toolName, input);
            break;
          case 'submit_sweep_findings':
            outcome.sweepFindings = validateOutcomeToolInput(toolName, input);
            break;
          // Wave P2-3: what lands here is the SERVER-BUILT `NarrativeOutcome`
          // (titles attached, sections re-ordered, markdown derived), not the
          // model's submission — see `validateOutcomeToolInput`'s narrative
          // overload.
          case 'submit_narrative':
            outcome.narrative = validateOutcomeToolInput(toolName, input);
            break;
          // Phase 2 wave P2-4 (ticket triage, #4191), task A6 — what lands
          // here IS the model's raw (validated) submission, unlike
          // `submit_narrative`: `TicketProposalOutcome` is a type alias onto
          // the shared `TicketTriageProposal` with no server-owned rebuild
          // step (see `TicketProposalOutcome`'s docstring). Turning this into
          // `manage_tickets` intents/`ticket_drafts` rows happens downstream
          // in `finishRun` (task A8), never here.
          case 'submit_ticket_proposal':
            outcome.ticketProposal = validateOutcomeToolInput(toolName, input);
            break;
          // #5205 W06 — the proposal is STORED, not acted on. The coordinator
          // reads it off the persisted run row and `validateNextStep` decides
          // whether the named step is reachable. Capturing it here is what
          // makes the checkpoint durable: the run row is committed by
          // `finishRun` before the task's wake ever fires.
          case 'submit_task_step':
            outcome.taskStep = validateOutcomeToolInput(toolName, input);
            break;
          // Fleet Designer W01 (#5651) — what lands here is the SERVER-BUILT
          // `FleetDesignOutcome` (every itemRef attached, baseline numbers
          // computed, markdown derived), not the model's submission — see
          // `validateOutcomeToolInput`'s design overload. `design` is always
          // set whenever this case can be reached: the pre-hook denies
          // `submit_fleet_design` for any non-design run (`outcomeToolsForRun`
          // gate), and a design run always has `ctx.design` populated by the
          // context loader before the SDK tool is even built.
          case 'submit_fleet_design':
            if (!design) throw new Error('[aiAgentRunLoop] submit_fleet_design captured with no design refs');
            outcome.fleetDesign = validateOutcomeToolInput(toolName, input, design);
            break;
          // AI patch agent W01 — the SERVER-BUILT plan (in-tool referential
          // gate passed). `finalizePatchPlan` re-validates and records a
          // disposition per item; nothing here executes or mints an intent.
          case 'submit_patch_plan':
            if (!patch) throw new Error('[aiAgentRunLoop] submit_patch_plan captured with no patch refs');
            outcome.patchPlan = validateOutcomeToolInput(toolName, input, patch);
            break;
          // Execution plane W04 — the validated submission, stored verbatim.
          // `proposedActions` stay PROPOSALS: nothing downstream of this line
          // mints an intent from them (the run is device-less with
          // maxActionsPerRun pinned to 0).
          case 'submit_analysis':
            outcome.analysis = validateOutcomeToolInput(toolName, input);
            break;
          case 'submit_suggestions':
            // AI Suggested Fixes W2 — the SERVER-BUILT outcome: accepted items plus
            // recorded rejections (kept for the run trace, never persisted).
            // finalizeResearch persists; nothing here executes.
            if (!research) throw new Error('[aiAgentRunLoop] submit_suggestions captured with no research refs');
            outcome.research = validateOutcomeToolInput(toolName, input, research);
            break;
          // Wisp W05b — the assessment tools may be called many times per
          // run, so each call APPENDS (never replaces). `finalizeAssessment`
          // applies them after the run; nothing here touches the DB.
          case 'record_concern':
            assessmentOutcome(outcome).concernsRaised.push(validateOutcomeToolInput(toolName, input));
            break;
          case 'update_concern':
            assessmentOutcome(outcome).concernsUpdated.push(validateOutcomeToolInput(toolName, input));
            break;
          case 'nudge':
            assessmentOutcome(outcome).nudges.push(validateOutcomeToolInput(toolName, input));
            break;
          case 'propose_action':
            assessmentOutcome(outcome).proposedActions.push(validateOutcomeToolInput(toolName, input));
            break;
          // Recorded even though the tool refuses (W07 audits these).
          case 'request_specialist':
            assessmentOutcome(outcome).specialistRequests.push(validateOutcomeToolInput(toolName, input));
            break;
          // AI-run helpdesk loop W04 (#4176) — the validated findings, stored
          // as submitted; `finalizeTicketWork` applies the evidence check and
          // the note writer renders them. A second call replaces the first.
          case 'submit_ticket_findings':
            outcome.ticketWorkFindings = validateOutcomeToolInput(toolName, input);
            break;
          default: {
            const exhaustive: never = toolName;
            throw new Error(`[aiAgentRunLoop] unhandled outcome tool: ${String(exhaustive)}`);
          }
        }
      }
      return;
    }

    const call = takeAllowedCall(pairing, toolName, toolUseId);
    if (!call) {
      // Denial, proposal and inline-playbook echoes all arrive as isError
      // (`preToolUseDenialResult`), so they end here quietly. A SUCCESS with
      // an id the pre hook never recorded means a real execution lost its
      // ledger row and act pin — never let that look like a denial echo.
      if (toolUseId && !isError) {
        console.warn('[aiAgentRunLoop] tool result has no pre-call state for its tool_use id — not recorded as an execution', {
          runId: run.id, toolName, toolUseId,
        });
      }
      return;
    }
    const { executionId, actPin } = call;

    if (executionId) {
      try {
        // A failed call's result rides along so the row keeps WHY it failed
        // (#10411); the ledger reads only its `error` string, never stores it.
        await completeToolExecution({ executionId, isError, durationMs, ...(isError ? { output } : {}) });
      } catch (error) {
        console.error('[aiAgentRunLoop] failed to complete execution-ledger row (non-fatal)', {
          toolName, executionId, error,
        });
      }
    }

    const action = readToolAction(toolName, input);
    const entry: OutcomeExecutedAction = {
      ...executedActionTrigger(run),
      tool: toolName,
      ...(action ? { action } : {}),
      executionId: executionId ?? '(inline)',
      result: isError ? 'failed' : 'ok',
      durationMs,
    };

    // Recorded BEFORE the verification await below, not after: this whole
    // hook runs under `safePostToolUse`'s POST_TOOL_USE_TIMEOUT_MS cap
    // (aiAgentSdkTools.ts), which is independent of — and can be shorter
    // than — `verifyActExecution`'s own per-read budget. If the outer cap
    // fires while a verify read is still in flight, the entry must already
    // be in `outcome.executedActions` (the action really did execute) rather
    // than lost entirely. The object is mutated in place as verification
    // resolves, never pushed twice.
    outcome.executedActions.push(entry);
    outcome.toolExecutionCount += 1;
    // AI-run helpdesk loop W04 (#4176) — the reads a ticket_work run actually
    // ran, for the findings' evidence check (`applyFindingsEvidence`). Only a
    // successful call counts, once per name.
    if (isTicketWorkProfile(run) && !isError && (TICKET_WORK_READ_TOOLS as readonly string[]).includes(toolName)) {
      const reads = (outcome.ticketWorkReadTools ??= []);
      if (!reads.includes(toolName)) reads.push(toolName);
    }

    if (actPin && run.deviceId) {
      try {
        const verified = await verifyActExecution({
          pin: actPin,
          toolOutput: output,
          isError,
          run: { id: run.id, orgId: run.orgId, agentId: run.agentId, deviceId: run.deviceId },
          agentUserId,
        });
        entry.execution = verified.execution;
        entry.verification = verified.verification;
        if (verified.verifyDetail) entry.verifyDetail = verified.verifyDetail;
        entry.actOpKey = actPin.op.key;
        entry.actTargetName = actTargetSummary(actPin.target);

        if (verified.verification === 'failed') {
          await recordActVerifyFailureAlert({
            run: { id: run.id, orgId: run.orgId, deviceId: run.deviceId, agentId: run.agentId },
            op: { key: actPin.op.key },
            target: actPin.target,
            detail: verified.verifyDetail,
          });
        }
      } catch (error) {
        // verifyActExecution already catches its own read-back failures —
        // this is a genuinely unexpected bug in the verify path itself.
        // Never let it turn a completed tool call into a crashed run.
        console.error('[aiAgentRunLoop] act verification failed unexpectedly (non-fatal)', {
          runId: run.id, toolName, error,
        });
        entry.execution = 'unknown';
        entry.verification = 'inconclusive';
        entry.actOpKey = actPin.op.key;
        entry.actTargetName = actTargetSummary(actPin.target);
      }
    }
  };
}

/**
 * Run-level verdict rollup, computed once at finish over every executed
 * action's (execution, verification) pair — see `AgentRunOutcome.runVerdict`.
 * Pure; exported for direct unit coverage.
 */
export function computeRunVerdict(
  outcome: Pick<AgentRunOutcome, 'executedActions' | 'proposedActions'>,
): AgentRunVerdict {
  const acted = outcome.executedActions.filter((a) => a.verification !== undefined);
  if (acted.length === 0) return 'no_action';
  // The rollup is over the (execution, verification) PAIR, not verification
  // alone: a dispatch that itself failed/timed out/is unknown is not "clean"
  // even when its read-back reports 'passed' (rare, but not proof), and a
  // read-back that never ran ('skipped' — e.g. dispatch failed before the
  // script could produce an exit code) must not roll up as a quiet success
  // just because it isn't literally 'failed'/'inconclusive'.
  const allClean = acted.every((a) => a.verification === 'passed' && a.execution === 'succeeded');
  if (!allClean) return 'needs_attention';
  return outcome.proposedActions.length > 0 ? 'partial' : 'remediated';
}

/**
 * How a terminal SDK result maps onto this run's outcome.
 *
 * `SDKResultMessage` is `SDKResultSuccess | SDKResultError`, and only the
 * success branch carries a `result` string. Branching on `subtype === 'success'`
 * alone — and doing nothing else — recorded an Anthropic 500 mid-run as a
 * `completed` run with a NULL error code and an empty summary: the async
 * iterator ends normally after an error result, so nothing threw, and the
 * recipients were told "Agent run finished" about an alert nobody triaged.
 *
 * Two of the error subtypes are CEILINGS, not crashes, and reuse the flags the
 * local guards already set (a run that produced proposals before hitting one
 * still finishes normally, with the flag in `outcome`). Note that
 * `error_max_budget_usd` is the PRIMARY budget stop: the SDK halts at
 * `maxBudgetUsd`, so the local `costCents > maxBudgetCentsPerRun` guard —
 * strict `>`, evaluated only after a result lands — is the backstop, not the
 * other way round.
 *
 * Anything else, including a subtype added by a future SDK release, is a hard
 * failure: unknown means "we do not know that this run did its job".
 */
type ResultDisposition =
  | { kind: 'success' }
  | { kind: 'ceiling'; flag: 'budgetExceeded' | 'maxTurnsExceeded' }
  | { kind: 'failure'; errorCode: string };

const RESULT_DISPOSITIONS: Record<string, ResultDisposition> = {
  success: { kind: 'success' },
  error_max_budget_usd: { kind: 'ceiling', flag: 'budgetExceeded' },
  error_max_turns: { kind: 'ceiling', flag: 'maxTurnsExceeded' },
  error_during_execution: { kind: 'failure', errorCode: 'sdk_error' },
  error_max_structured_output_retries: { kind: 'failure', errorCode: 'sdk_output_error' },
};

export function dispositionForResultSubtype(subtype: string): ResultDisposition {
  return RESULT_DISPOSITIONS[subtype] ?? { kind: 'failure', errorCode: 'sdk_error' };
}

/**
 * Phase 2 wave P2-4 (#4191), Task A8 — whether a run that created one or
 * more intents still has a human decision pending. `true` iff at least one
 * id in `intentIds` is NOT also in `decidedIntentIds`.
 *
 * Before this task, `executeAgentRun` used `intentIds.length > 0` directly:
 * correct because every existing finalizer (`finalizeVerdict`/
 * `finalizeSweep`) and every in-loop proposal path (`recordProposal`) only
 * ever links a `pending_approval` intent id — a cancelled/errored one is
 * never pushed (see `alertVerdicts.ts`'s header on why linking a cancelled
 * id would be wrong). `finalizeTicketTriage` breaks that invariant on
 * purpose: a creation-time `ticket_autonomy` grant produces a genuinely
 * live intent whose status is ALREADY `approved` — nobody is waiting on it,
 * so counting it toward `awaiting_approval` would leave the run in a status
 * that reads as "needs a human" when it does not.
 *
 * `decidedIntentIds` defaults to empty, so for every other profile this is
 * exactly `intentIds.length > 0` — unchanged behavior.
 *
 * Exported for direct unit coverage (same precedent as `computeRunVerdict`)
 * rather than only reachable through the full SDK-loop harness.
 */
export function classifyIntentAwaitingApproval(
  intentIds: string[],
  decidedIntentIds: string[] | undefined,
): boolean {
  if (intentIds.length === 0) return false;
  const decided = new Set(decidedIntentIds ?? []);
  return intentIds.some((id) => !decided.has(id));
}

/**
 * A transcript write is best-effort (#11971): it never changes the run, but it
 * is reported, so a systematic failure does not pass as runs with empty
 * transcripts. DB errors are scrubbed before any log or report (S2).
 */
function transcriptWriteFailed(run: { id: string; orgId: string }, what: string): (error: unknown) => void {
  return (error) => {
    const message = safeErrorMessage(error);
    console.error(`[aiAgentRunLoop] failed to record the run's ${what} on its session`, { runId: run.id, error: message });
    captureException(new Error(`agent run transcript write failed (${what}): ${message}`), undefined, {
      org_id: run.orgId, ai_agent_run_id: run.id,
    });
  };
}

function extractAssistantText(message: unknown): string {
  const content = (message as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block): block is { type: 'text'; text: string } =>
      typeof block === 'object' && block !== null
      && (block as { type?: unknown }).type === 'text'
      && typeof (block as { text?: unknown }).text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

function ticketPromptContext(ticket: TicketRunContext): AgentRunTicketPromptContext {
  return {
    subject: ticket.subject,
    description: ticket.description,
    status: ticket.status,
    priority: ticket.priority,
    category: ticket.category,
    tags: ticket.tags,
    dueDate: ticket.dueDate,
    comments: ticket.comments,
    // P2-4 (#4191) Task 7 — both already sanitized/whitelist-filtered by
    // `ticketContext.ts`'s `assembleTicketContext`; passed through as-is.
    linkedDevice: ticket.linkedDevice,
    // P2-4 (#4191) Task 7 review follow-up — the "unavailable ≠ zero" flags;
    // passed through as-is (present/`true` only when set, matching
    // `TicketRunContext`'s own optional-`true` contract).
    linkedDeviceUnavailable: ticket.linkedDeviceUnavailable,
    similarResolvedTickets: ticket.similarResolvedTickets,
    similarResolvedTicketsUnavailable: ticket.similarResolvedTicketsUnavailable,
    truncated: ticket.truncated,
  };
}

function anomalyPromptContext(anomaly: AnomalyRunContext): AgentRunAnomalyPromptContext {
  return {
    anomalyType: anomaly.anomalyType,
    bucketSeconds: anomaly.bucketSeconds,
    windowStart: anomaly.windowStart,
    firstSeenAt: anomaly.firstSeenAt,
    lastSeenAt: anomaly.lastSeenAt,
    peakScore: anomaly.peakScore,
    rowCount: anomaly.rowCount,
    metricNames: anomaly.metricNames,
    siblings: anomaly.siblings,
    truncated: anomaly.truncated,
  };
}

function sweepPromptContext(sweep: NonNullable<RunContext['sweep']>): AgentRunSweepPromptContext {
  return {
    scheduleId: sweep.scheduleId,
    occurrenceKey: sweep.occurrenceKey,
    kinds: sweep.kinds,
    evidence: sweep.evidence,
  };
}

/**
 * Named-field projection, like `sweepPromptContext` above: the prompt context
 * gets exactly what the task turn may render, so a field added to
 * `RunContext.narrative` cannot reach the model until someone puts it here
 * too. `context` is passed by reference (it is already bounded and sanitized
 * by `narrativeContext.ts`) and the renderer reads scalars off it — it is
 * never serialized. See `buildNarrativeTaskPrompt`.
 */
function narrativePromptContext(
  narrative: NonNullable<RunContext['narrative']>,
): AgentRunNarrativePromptContext {
  return {
    scheduleId: narrative.scheduleId,
    occurrenceKey: narrative.occurrenceKey,
    context: narrative.context,
  };
}

/**
 * Named-field projection, like `narrativePromptContext` above — a field added
 * to `RunContext.design` cannot reach the model until someone puts it here
 * too. `evidence` is passed by reference (already bounded and sanitized by
 * `designEvidence.ts`) and the renderer reads scalars off it — it is never
 * serialized. See `buildFleetDesignTaskPrompt`.
 */
function designPromptContext(
  design: NonNullable<RunContext['design']>,
): AgentRunDesignPromptContext {
  return {
    trigger: design.scheduleId ? 'schedule' : 'manual',
    occurrenceKey: design.occurrenceKey,
    evidence: design.evidence,
  };
}

/**
 * Fleet Designer W01 (#5651) — the refs `submit_fleet_design`'s validation
 * needs, computed ONCE per run from `ctx.design` so the post-hook capture and
 * the SDK tool build below always agree on the same device-id set and
 * baseline numbers. `undefined` for every non-design run.
 */
function designOutcomeRefs(ctx: RunContext): FleetDesignOutcomeRefs | undefined {
  if (!ctx.design) return undefined;
  return {
    deviceIds: ctx.design.evidence.deviceIds,
    baseline: designBaselineNumbers(ctx.design.evidence),
    generatedAt: new Date().toISOString(),
  };
}

/**
 * AI patch agent W01 — the refs `submit_patch_plan` validates against,
 * computed ONCE per run from the assembled evidence (never a second query) so
 * the pre-hook, the SDK handler and the post-hook capture agree.
 */
function patchOutcomeRefs(ctx: RunContext): PatchPlanToolRefs | undefined {
  if (!ctx.patch) return undefined;
  return {
    refs: patchEvidenceRefs(ctx.patch.evidence),
    evidenceTruncated: ctx.patch.evidence.truncated,
    generatedAt: new Date().toISOString(),
  };
}

/** AI Suggested Fixes W2 — computed once by loadResearchContext; shared by pre-hook, SDK tool and post-hook. */
function researchOutcomeRefs(ctx: RunContext): ResearchToolRefs | undefined {
  return ctx.research?.refs;
}

/**
 * Wisp W05b — the `AuthContext.wispGrant` of a run admitted under a grant
 * (both ids pinned, `ai_agent_runs_grant_link_chk`), else undefined.
 * `sessionId` is null: `ai_agent_runs.session_id` is the run's own
 * execution-ledger session, not a conversation, so there is no chat session
 * for W03's `remember` to stamp as `source_session_id` (w00 A27).
 */
export function agentRunWispGrant(
  run: Pick<RunRow, 'grantId' | 'grantRevisionId'>,
): NonNullable<AuthContext['wispGrant']> | undefined {
  if (!run.grantId || !run.grantRevisionId) return undefined;
  return { grantId: run.grantId, grantRevisionId: run.grantRevisionId, sessionId: null };
}

/**
 * Wisp W05b — named-field projection of `RunContext.assessment`, like
 * `narrativePromptContext`. The watch is rendered HERE (`watchPromptLines`),
 * so the prompt module never imports the DB-bound watches service.
 */
function assessmentPromptContext(
  a: NonNullable<RunContext['assessment']>,
  org: AgentRunAssessmentPromptContext['org'],
): AgentRunAssessmentPromptContext {
  return {
    org,
    reason: a.reason,
    threadSummary: a.threadSummary,
    openConcerns: a.openConcerns,
    changedSince: a.changedSince,
    digest: a.digest,
    watchLines: a.watch ? watchPromptLines(a.watch) : null,
    readiness: a.readiness,
    nudgeFeedback: a.nudgeFeedback,
    firstLook: a.firstLook,
  };
}

function promptContext(ctx: RunContext, effective: AiAgentPolicy): AgentRunPromptContext {
  return {
    analysis: ctx.run.profile === 'analysis'
      ? analysisPromptContext(ctx.run.triggerRef, ctx.run.stagedInputs, ctx.analysisManifest ?? [])
      : null,
    agent: { name: ctx.agent.name, kind: ctx.agent.kind },
    run: { id: ctx.run.id, mode: ctx.run.modeAtStart, triggerKind: ctx.run.triggerKind },
    device: ctx.device
      ? { id: ctx.device.id, hostname: ctx.device.hostname, osType: ctx.device.osType }
      : null,
    alert: ctx.alert,
    ticket: ctx.ticket ? ticketPromptContext(ctx.ticket) : null,
    anomaly: ctx.anomaly ? anomalyPromptContext(ctx.anomaly) : null,
    instructions: effective.instructions,
    profile: ctx.run.profile,
    correlationGroup: ctx.correlationGroup,
    sweep: ctx.sweep ? sweepPromptContext(ctx.sweep) : null,
    narrative: ctx.narrative ? narrativePromptContext(ctx.narrative) : null,
    design: ctx.design ? designPromptContext(ctx.design) : null,
    patch: ctx.patch
      ? {
          // W04 (#5750): an alert-routed run is 'alert'; the schedule/manual split is unchanged.
          trigger: ctx.run.alertId ? 'alert' : ctx.patch.scheduleId ? 'schedule' : 'manual',
          occurrenceKey: ctx.patch.occurrenceKey,
          evidence: ctx.patch.evidence,
          focusDeviceId: ctx.patch.focusDeviceId ?? null,
        }
      : null,
    research: ctx.research ?? null,
    provenFixes: ctx.provenFixes ?? null,
    assessment: ctx.assessment
      ? assessmentPromptContext(ctx.assessment, { id: ctx.run.orgId, name: ctx.orgName ?? null })
      : null,
    troubleshoot: ctx.run.profile === 'device_troubleshooting' ? troubleshootPromptContext(ctx.run.triggerRef) : null,
    ticketWork: ctx.run.profile === 'ticket_work' ? ticketWorkPromptContextFromTriggerRef(ctx.run.triggerRef) : null,
  };
}

/** #11084: the launcher writes `goal` into triggerRef (specialistLaunchers.ts); anything else reads as no goal. */
function troubleshootPromptContext(triggerRef: unknown): TroubleshootPromptContext | null {
  // W2 (#11085): goal + the optional continuation seed, validated in one place.
  return troubleshootPromptContextFromTriggerRef(triggerRef);
}

/**
 * #6909 Task A — a `full`-profile run's SDK-EXPOSURE floor. Before this, a
 * `full` run's `profileAllowlist` was `null` ("nothing to narrow"), so
 * `exposedNames`/`onlyTools` below fell through to `BREEZE_MCP_TOOL_NAMES` /
 * `undefined` and the SDK registered and exposed the ENTIRE tool catalog
 * regardless of the agent's own `toolAllowlist`. In production (US, our own tenant,
 * 51 alert-triage runs 09-22->09-24) the model then spent a full turn calling
 * a tool it was never going to be allowed to use, only to have
 * `checkAgentGuardrails` deny it at dispatch — `set_device_context` alone 21
 * times over 3 days, several repeated on the very next turn.
 *
 * A tool is exposed when EITHER: (a) at least one of its operations is
 * read-only (`isReadOnlyResolution`, applied to `checkGuardrails`'s
 * resolution for that operation — the SAME formula `agentToolCatalog.ts`'s
 * picker uses and `checkAgentGuardrails` itself applies) — the model may
 * always freely inspect state, same floor every other profile grants; or (b)
 * the operation is admitted by the agent's OWN `effective.toolAllowlist`
 * under `isToolAllowlisted` (again, the exact rule `checkAgentGuardrails`
 * applies). A tool with NO admitted operation at all — neither read-only nor
 * allowlisted — is not exposed. A mixed tool (some read-only ops, some
 * allowlist-gated mutating ops — e.g. `manage_patches`'s `list`/`compliance`
 * reads alongside `install`) stays exposed for its read-only surface even
 * when none of its mutating actions are allowlisted; the existing "Tool
 * contract" system-prompt section already tells the model a denial is a
 * policy refusal, not a transient failure, and not to retry it — so no
 * per-tool prompt addition is needed to cover that case.
 *
 * Deliberately NOT built on `agentToolCatalog.ts`'s `buildAgentToolCatalog()`
 * (which would be the more obvious reuse): that module's `listAgentReachableTools`
 * reads `TOOL_TIERS` from `aiAgentSdkTools.ts` — the ~3,400-line MCP-server
 * module every run-loop test mocks wholesale (it drags in the SDK tool
 * handlers, DB-touching imports, and the worker's socket-local route graph;
 * see `aiToolNames.ts`'s header). This function instead walks the lighter
 * `aiTools` registry (`aiToolNames.ts`) directly with `checkGuardrails`/
 * `isReadOnlyResolution` (`aiGuardrails.ts`) and `toolActionEnum`
 * (`aiToolActions.ts`) — the same three modules `agentToolCatalog.ts` itself
 * derives its per-operation tier/readOnly answers from, just without going
 * through the `TOOL_TIERS`-keyed reachability filter. The human-only/blocked/
 * secret-bearing/agent-denied-read exclusions come from the guardrail's own
 * `isNeverAgentTool` predicate (#7447 — never a hand copy, which had drifted
 * and offered 7 `AGENT_DENIED_READ_TOOLS` the guardrail always refuses); the session-only (M365/Google)
 * exclusion is NOT needed — `aiToolNames.ts`'s own header states those tools
 * are session-aware and are never added to the `aiTools` map in the first
 * place, so iterating `aiTools.keys()` already excludes them structurally.
 *
 * EXPOSURE ONLY, same discipline as every other profile's
 * `*ToolAllowlist` — this must NEVER be used to build
 * `guardrailPolicy.toolAllowlist` for a full run. That stays
 * `effective.toolAllowlist` (via `profileAllowlist ?? effective.toolAllowlist`
 * below, where `profileAllowlist` stays `null` for `full`), because
 * `isToolAllowlisted` only ever ADMITS a bare-tool entry to mean "every
 * action" — folding this function's bare-tool-name output back into the
 * authority list would silently widen what a `full` run may actually CALL
 * (e.g. an allowlist entry of `manage_alerts:resolve` alone would authorize
 * `acknowledge`/`suppress` too, since this function's output only ever
 * carries bare tool names). `checkAgentGuardrails` remains the sole
 * authority; this can only ever narrow what the SDK shows the model, never
 * widen what it may call.
 */
export function fullRunToolExposure(agentAllowlist: readonly string[]): string[] {
  const names = new Set<string>();
  for (const name of aiTools.keys()) {
    // #7447 — the guardrail's own by-name predicate (blocked / secret-bearing /
    // human-only / agent-denied-read), not a hand copy of part of it.
    if (isNeverAgentTool(name)) continue;
    const actions = toolActionEnum(name);
    const operations: Array<string | null> = actions ?? [null];
    const admitted = operations.some((action) => {
      const key = TOOL_ACTION_INPUT_KEYS[name] ?? 'action';
      const input: Record<string, unknown> = action === null ? {} : { [key]: action };
      const check = checkGuardrails(name, input);
      // Blocked/unknown — never expose. Reachability filtering above already
      // excludes BLOCKED_TOOLS; an unknown tool cannot occur since `name`
      // comes from the same `aiTools` map `checkGuardrails`/`getToolTier`
      // itself reads.
      if (check.tier === 4) return false;
      return isReadOnlyResolution(name, check) || isToolAllowlisted(agentAllowlist, name, action);
    });
    if (admitted) names.add(name);
  }
  return [...names];
}

/**
 * #7427 — `fullRunToolExposure` intersected with the names the SDK server
 * actually declares under the current env (`listChatSurfaceToolNames`), i.e.
 * exactly what a full run may pass as `onlyTools` without
 * `createBreezeMcpServer` rejecting it. See `resolveRunToolExposure`.
 * Exported for the unmocked contract test
 * (`runLoop.fullExposure.contract.test.ts`).
 */
export function declaredFullRunToolExposure(agentAllowlist: readonly string[]): string[] {
  const declared = new Set(listChatSurfaceToolNames());
  return fullRunToolExposure(agentAllowlist).filter((name) => declared.has(name));
}

/** `triggerRef` is read only by `remediation_research` (its depth); optional so every other call site stays valid. */
type RunProfileRef = { profile: AiAgentRunProfile; triggerRef?: Record<string, unknown> | null };

/**
 * The run's effective limits: each narrow profile pins its own turn, budget
 * (and, for `analysis`, wall-clock) ceilings; `full` keeps the policy's. See
 * `driveSdkLoop` for why each arm exists. Exported so the tool-selection
 * harness judges tool search against the run's REAL turn cap.
 */
export function resolveRunProfileLimits(run: RunProfileRef, limits: AiAgentLimits): AiAgentLimits {
  if (isVerdictProfile(run)) return verdictLimits(limits);
  if (isSweepProfile(run)) return sweepLimits(limits);
  if (isNarrativeProfile(run)) return narrativeLimits(limits);
  if (isTriageProfile(run)) return triageLimits(limits);
  if (isDesignProfile(run)) return designLimits(limits);
  if (isPatchProfile(run)) return patchLimits(limits);
  if (isResearchProfile(run)) return researchLimits(limits, researchDepthOf(run.triggerRef));
  if (isAnalysisProfile(run)) return analysisLimits(limits);
  if (isAssessmentProfile(run)) return assessmentLimits(limits);
  if (isTroubleshootProfile(run)) return troubleshootLimits(limits);
  if (isTicketWorkProfile(run)) return ticketWorkLimits(limits);
  return limits;
}

/**
 * A narrow profile's pinned tool floor — used for BOTH authority
 * (`guardrailPolicy.toolAllowlist`) and exposure. `null` for `full`: nothing
 * to narrow, authority stays the agent's own allowlist.
 */
export function resolveRunProfileToolAllowlist(run: RunProfileRef, agentAllowlist: string[]): string[] | null {
  if (isVerdictProfile(run)) return verdictToolAllowlist(agentAllowlist);
  if (isSweepProfile(run)) return sweepToolAllowlist(agentAllowlist);
  if (isNarrativeProfile(run)) return narrativeToolAllowlist(agentAllowlist);
  if (isTriageProfile(run)) return triageToolAllowlist(agentAllowlist);
  if (isDesignProfile(run)) return designToolAllowlist(agentAllowlist);
  if (isPatchProfile(run)) return patchToolAllowlist(agentAllowlist);
  if (isResearchProfile(run)) return researchToolAllowlist(agentAllowlist);
  if (isAnalysisProfile(run)) return analysisToolAllowlist(agentAllowlist);
  // #11978: a check-in assessment also reads the subject its trigger waits on.
  if (isAssessmentProfile(run)) return assessmentToolAllowlist(agentAllowlist, run.triggerRef);
  if (isTroubleshootProfile(run)) return troubleshootToolAllowlist(agentAllowlist);
  if (isTicketWorkProfile(run)) return ticketWorkToolAllowlist(agentAllowlist);
  return null;
}

/**
 * What the SDK is told about this run's tools: `exposedNames` feeds
 * `query({ allowedTools })` and `onlyTools` feeds `createBreezeMcpServer`'s
 * registration filter. EXPOSURE ONLY — `checkAgentGuardrails` stays the sole
 * authority. Exported so the tool-selection harness registers what a run
 * registers (`llm/toolCapture/surfaces.ts`).
 */
export function resolveRunToolExposure(
  run: RunProfileRef,
  agentAllowlist: string[],
): { exposedNames: string[]; onlyTools: Set<string> | undefined } {
  // A full-profile run (profileAllowlist undefined) used to expose EVERY
  // name in TOOL_TIERS (via BREEZE_MCP_TOOL_NAMES), including names
  // `checkAgentGuardrails` denies unconditionally regardless of policy
  // (AGENT_HUMAN_ONLY_TOOLS, AGENT_DENIED_READ_TOOLS, BLOCKED_TOOLS,
  // secret-bearing — see `isNeverAgentTool`). Those names still reached the
  // model as full tool schemas and only failed once actually called (W01
  // quorum amendment WQ3, #6755). Filtering here, once, keeps a
  // profile-allowlisted run untouched (it was already narrower than this)
  // and makes a full-profile run's exposure agree with what the guardrail
  // would allow anyway.
  const fullProfileReachableToolNames = Object.keys(TOOL_TIERS).filter((name) => !isNeverAgentTool(name));

  // `exposedNames` governs SDK-level tool EXPOSURE for a verdict run, not a
  // second guardrail — `checkAgentGuardrails` (via `driveSdkLoop`'s `guardrailPolicy`)
  // is still the sole authority for anything the model does manage to call;
  // see `verdictToolAllowlist`'s own docstring. Reuses
  // `resolveRunProfileToolAllowlist` — the SAME list that narrows
  // `guardrailPolicy.toolAllowlist` in `driveSdkLoop`, so exposure and authority can
  // never drift apart.
  //
  // #6909 Task A — `exposureList` adds a SEPARATE, exposure-only source for
  // `full`: `fullRunToolExposure`'s bare-tool-name floor (see its own
  // docstring for why this must never reach `guardrailPolicy.toolAllowlist`
  // above, which stays built from `effective.toolAllowlist` unchanged).
  // `profileAllowlist` itself is untouched — still `null` for `full` — so
  // authority for a full run is exactly what it was before this task.
  //
  // #7427 — the floor walks the `aiTools` registry, which can carry tools the
  // SDK server has no `tool()` declaration for (historically the #3300
  // KNOWN_MISSING_TOOL_TIERS set, emptied in full-control W04 #6758; a
  // flag-gated or human-only registry tool still qualifies). Handed to
  // `createBreezeMcpServer` as `onlyTools`, those names throw outside
  // production and log an error on every full run in production. Intersect
  // with the names the server actually declares under the current env, ONCE,
  // here, so `exposedNames`/`allowedTools` and `onlyTools` below both see the
  // same list. Profile allowlists are NOT filtered: they are hardcoded, so an
  // undeclared name there is a bug `createBreezeMcpServer` should keep
  // surfacing (#4447). Exposure only — authority is unchanged.
  const fullExposure = run.profile === 'full' ? declaredFullRunToolExposure(agentAllowlist) : null;
  const exposureList = resolveRunProfileToolAllowlist(run, agentAllowlist) ?? fullExposure;
  const exposedNames = exposureList
    ? exposureList.map((name) => (
      isOutcomeTool(name) ? OUTCOME_MCP_TOOL_NAMES[name] : `mcp__breeze__${name.split(':')[0]}`
    ))
    : fullProfileReachableToolNames.map((name) => `mcp__breeze__${name}`);

  // F2 fix (P2-1 second live check): `allowedTools` above only gates
  // PERMISSION to call a tool — the MCP server still sends every REGISTERED
  // tool's full schema to the model on every turn regardless of
  // `allowedTools`. `onlyTools` (createBreezeMcpServer's 6th param) narrows
  // what gets registered in the first place. Reuses `exposureList` again
  // — same source of truth as `exposedNames`/`guardrailPolicy.toolAllowlist`
  // (or, for `full`, `declaredFullRunToolExposure`) above — collapsed to bare tool
  // names (`manage_alerts:list` and `manage_alerts:get` both collapse to
  // `manage_alerts`) with the outcome tool excluded: an outcome tool is
  // never in the registry `tools` array to begin with (see outcomeTools.ts)
  // — it rides on `extraTools` below instead, which `createBreezeMcpServer`
  // always includes regardless of `onlyTools`.
  const onlyTools = exposureList
    ? new Set(exposureList.map((name) => name.split(':')[0]!).filter((name) => !isOutcomeTool(name)))
    : undefined;

  return { exposedNames, onlyTools };
}

async function driveSdkLoop(
  ctx: RunContext,
  effective: AiAgentPolicy,
  readCurrentPolicy: CurrentPolicyReader,
): Promise<LoopResult> {
  const { run } = ctx;
  const limits = effective.limits;
  // Phase 2 wave P2-1 (alert verdicts). Computed FIRST — before
  // `guardrailPolicy` and the execution-ledger session below — so both can
  // read off it. `verdictLimits`'s output is used ONLY for the SDK `query()`
  // options further down (`maxTurns`/`maxBudgetUsd`) and the local budget
  // backstop — never re-validated through `aiAgentLimitsSchema` (its
  // `maxActionsPerRun: 0` is below that schema's `min(1)`) and never written
  // back into `run.policySnapshot`. `profileAllowlist` is `null` for a
  // `full`-profile run (nothing to narrow); for a verdict run it is
  // `verdictToolAllowlist`'s pinned floor, reused below for BOTH
  // `guardrailPolicy.toolAllowlist` (review fix, wave P2-1 fix round 1 —
  // supersedes the original "intersects the agent's allowlist" design: a
  // bare `manage_alerts` entry in the agent's OWN allowlist must never let
  // `acknowledge`/`resolve`/`suppress` reach `checkAgentGuardrails`'s
  // allowlist gate on a verdict run) and the SDK's `allowedTools` exposure —
  // one computation, one source of truth for what a verdict run can reach.
  //
  // Wave P2-2 (task 6) generalized this from verdict-only to a single
  // profile branch covering `full | verdict | sweep`: `profileAllowlist` is
  // `null` for `full` (nothing to narrow) and otherwise the profile's pinned
  // floor, reused below for BOTH `guardrailPolicy.toolAllowlist` and the
  // SDK's `allowedTools`/`onlyTools` exposure — one computation, one source
  // of truth for what this run can reach, whichever profile it is.
  //
  // Wave P2-3 (task 6) added the fourth arm. A narrative run's
  // `profileAllowlist` is the outcome tool ALONE (its drill-down floor is
  // empty), so the same one computation makes `guardrailPolicy.toolAllowlist`,
  // `allowedTools` and `onlyTools` all agree that this run can reach nothing
  // but its own submission channel.
  //
  // Wave P2-4 (task A6) added the fifth arm. A triage run's
  // `profileAllowlist` is ALSO the outcome tool alone (`TRIAGE_TOOL_ALLOWLIST`
  // is empty, same design as narrative) — but `triageLimits`, unlike its
  // three siblings, does NOT zero `maxActionsPerRun`: see `triageProfile.ts`'s
  // `triageLimits` docstring for why that field is a deliberate passthrough
  // here (task A8's post-run minting cap).
  // Fleet Designer W01 (#5651) added the sixth arm. A design run's
  // `profileAllowlist` is NOT the outcome tool alone — `DESIGN_TOOL_ALLOWLIST`
  // gives it a small read-only drill-down floor, same shape as
  // verdict/sweep's — but `designLimits`, like narrative/triage/verdict/sweep,
  // still zeroes `maxActionsPerRun`: a design run is read-only by
  // construction (Global Constraints), never just by convention.
  // AI patch agent W01 (#5747) — the seventh arm: a small read-only
  // drill-down floor plus `submit_patch_plan`; `patchLimits` zeroes
  // `maxActionsPerRun`.
  // Execution plane W04 (#5715) — the eighth arm. An analysis run is the
  // first profile whose floor carries NON-read-only tools (the four
  // `workspace_*`, Tier 1 but allowlist-gated), so
  // `guardrailPolicy.toolAllowlist` below is load-bearing in a way it is not
  // for the read-only floors. Same single computation feeds authority,
  // `allowedTools` and `onlyTools`.
  // The per-profile arms (limits, pinned floor, exposure) live in
  // `resolveRunProfileLimits` / `resolveRunProfileToolAllowlist` /
  // `resolveRunToolExposure` below, so the tool-selection harness
  // (`llm/toolCapture/surfaces.ts`) measures exactly what a run registers.
  const analysis = isAnalysisProfile(run);
  const runLimits = resolveRunProfileLimits(run, limits);
  const profileAllowlist = resolveRunProfileToolAllowlist(run, effective.toolAllowlist);
  // Computed here (not by the SDK-loop timer below) so the pre-hook's
  // act-mode playbook executor (Task 5, #3826) can enforce the SAME
  // wall-clock ceiling independently of the SDK's `abortController` — a
  // synchronous tool-use hook does not observe that abort while it's still
  // awaiting inside `executeBuiltInPlaybookForRun`.
  // `runLimits`, not `limits`: the analysis profile pins its own wall clock
  // (`analysisWallClockSeconds`), and the sandbox's provider-side deadline is
  // derived from what is left of THIS value. No other profile overrides the
  // field, so this is a no-op for all of them.
  const wallClockMs = Math.max(1, Math.round(runLimits.wallClockSeconds * 1000));
  const deadlineMs = Date.now() + wallClockMs;

  // AI model registry W03 (Task 12, review finding 6): dispatch the offering
  // ADMISSION resolved and checked credits for — re-resolved here because the
  // permitted set, the offering or its connection can change while the run
  // is queued. The bounded fallback can only keep its connection and funding.
  // A run admitted before W03 carries no admitted offering and resolves the
  // policy's bound offering (or the `ai_agents` assignment default).
  //
  // W09 (#7607): a re-driven run resumes on the hop it last recorded
  // (agentRunFailover.ts): that hop's offering, reservation key and provenance.
  const start = startHopFor(run);
  const requestedOfferingId = start.requestedOfferingId ?? effective.offeringId ?? null;
  const modelRole = agentRunModelRole(run);
  // The run's failover origin: its ADMITTED offering and funding. Every hop's
  // F1 (cross-funding) is judged against it, never against the hop that failed.
  // Agents never set `sameConnectionOnly`, so the connection is not needed.
  const runOrigin: FailoverOrigin | null = run.admittedOfferingId && run.fundingSource
    ? { offeringId: run.admittedOfferingId, funding: run.fundingSource, connectionId: null }
    : null;
  const resumedCause = start.hop > 0 ? asFailoverCause(run.servedFailoverCause) : null;
  // Codex review 5: the run row named this hop before the previous hop was
  // settled. A still-active earlier reservation is an unknown outcome: mark it
  // indeterminate, never re-reserve or debit it.
  if (start.hop > 0) await markStaleHopReservations({ runId: run.id, orgId: run.orgId, uptoHop: start.hop });
  const agentModel = await resolveModel({
    partnerId: ctx.orgPartnerId,
    orgId: run.orgId,
    surface: 'ai_agents',
    role: modelRole,
    ...(requestedOfferingId ? { requested: { offeringId: requestedOfferingId, origin: 'policy' as const } } : {}),
    // A resumed hop is still judged against the run's origin, and keeps its cause.
    ...(start.hop > 0 && runOrigin ? { failoverOrigin: runOrigin } : {}),
    ...(isProviderFailureCause(resumedCause) ? { failoverCause: resumedCause } : {}),
  });
  if (!agentModel.ok) {
    // A keyless deployment raises the hourly platform-key alert (as the one-shot surfaces do).
    reportIfPlatformKeyMissing(agentModel);
    throw new AgentRunBlockedError(
      'model_unavailable',
      blockedOutcome('model_unavailable', { message: agentModel.message, offeringId: requestedOfferingId }),
      agentModel.message,
      // The partner's one-time registry cutover is not done (transient): the
      // admin's model is not gone, so there is nothing to tell them.
      { notify: agentModel.reason !== 'registry_unavailable' },
    );
  }
  // Funding guard (W03, widened by W09 F1/F3). Never dispatch on a funding
  // source nobody admitted (credits, caps). A queued run's token funding may
  // move only through a CONFIGURED cross-funding failover the resolver walked
  // to, and only once the new funding is admitted; that hop is recorded on
  // the run BEFORE its reservation exists. Anything else is W03's blocked run.
  // A same-funding move (W03's bounded fallback, or a same-funding walk) stays
  // on this hop's key, with the resolver's provenance on its binding.
  const runFunding = run.servedFundingSource ?? run.fundingSource ?? null;
  let hopIndex = start.hop;
  let hopCause: FailoverCause | null = resumedCause;
  if (runFunding && agentModel.funding !== runFunding) {
    const crossing = agentModel.failover && agentModel.offering.id && hopIndex + 1 <= MAX_FAILOVER_HOP
      ? { offeringId: agentModel.offering.id, cause: agentModel.failover.cause }
      : null;
    const denial = crossing ? await checkBudgetDetailed(run.orgId, agentModel.funding) : null;
    if (!crossing || denial) {
      const message = denial?.message
        ?? 'The agent\'s AI model changed funding source after the run was admitted. Run it again.';
      throw new AgentRunBlockedError(
        'model_unavailable',
        blockedOutcome('model_unavailable', { message, offeringId: agentModel.offering.id }),
        message,
      );
    }
    hopIndex += 1;
    hopCause = crossing.cause;
    await recordServedHop(run.id, { offeringId: crossing.offeringId, funding: agentModel.funding, hop: hopIndex, cause: crossing.cause });
    // The hop this run was on (if it ever reserved) is now an earlier hop.
    await markStaleHopReservations({ runId: run.id, orgId: run.orgId, uptoHop: hopIndex });
  }
  let hopModel: ResolvedModel = agentModel;
  // Codex review 5: a hop > 0 carries the RUN's provenance (hop index and
  // cause from the run row), so a re-driven hop rebuilds the binding it
  // reserved and its ledger row keeps its failover provenance.
  let binding = agentHopBinding(hopModel, hopIndex, hopCause, admissionFailoverOf(run));
  // Provenance only (resolved_model, the execution-ledger session): the wire
  // id the SDK is sent comes from sdkModelOptions below.
  const model = agentModel.logicalModel;

  // #5870 — the only log line between admission and termination. Without it
  // a run that is legitimately still thinking (a design run may now run up
  // to 1800s) is indistinguishable from one that is hung; `turn_count` and
  // `cost_cents` are only written at finalization. No secrets or prompt
  // content: runId/profile/model/maxTurns/wallClockMs are all metadata
  // already stored on the run row or its policy snapshot.
  console.log('[aiAgentRunLoop] run loop starting', {
    runId: run.id,
    profile: run.profile,
    model,
    maxTurns: runLimits.maxTurnsPerRun,
    wallClockMs,
  });

  // #5205 W06, spec §6.2: "Record the prompt template version and the resolved
  // model on every task-linked run." Admission snapshots no model string (the
  // agent policy model string was retired in W08 #7606): at most the bound
  // offering id, and nothing when the agent follows the `ai_agents`
  // assignment default resolved above. This is the first and only moment the
  // model actually used is known, so it is stamped here rather than guessed
  // at admission.
  //
  // Best-effort and non-fatal: a failed metadata write must never turn a
  // healthy run into a failed one. `resolved_model` is not in
  // `ai_agent_runs_immutable_guard()`'s deny-list, so this UPDATE is
  // permitted where a `policy_snapshot` rewrite would raise.
  if (run.taskId) {
    try {
      await inSystemDbContext(() => db
        .update(aiAgentRuns)
        .set({ resolvedModel: model })
        .where(eq(aiAgentRuns.id, run.id)));
    } catch (error) {
      console.error('[aiAgentRunLoop] failed to stamp resolved model (non-fatal)', {
        runId: run.id, taskId: run.taskId, error,
      });
    }
  }

  // THE run's policy, not the agent's current one: `mode_at_start` and the
  // release-time revalidation in 3b both reason about this snapshot, and an
  // operator narrowing the allowlist mid-run must not change what a proposal
  // already recorded means. The current-policy stop-gate ran before this.
  const guardrailPolicy: AgentGuardrailPolicy = {
    enabled: effective.enabled,
    mode: run.modeAtStart,
    toolAllowlist: profileAllowlist ?? effective.toolAllowlist,
    protectedResources: effective.protectedResources,
    deviceId: run.deviceId,
    deviceSiteId: ctx.device?.siteId ?? null,
  };

  // Execution plane W04 — the admission-frozen inputs. Read DEFENSIVELY:
  // `staged_inputs` is jsonb and is NULL for every non-analysis profile.
  const stagedInputs = (run.stagedInputs ?? null) as AiAgentRunStagedInputs | null;

  // Throws AgentRunOwnershipError if the agent does not own this org.
  const agentAuth = buildAgentAuthContext(
    {
      id: ctx.agent.id,
      orgId: ctx.agent.orgId,
      partnerId: ctx.agent.partnerId,
      name: ctx.agent.name,
      kind: ctx.agent.kind,
    },
    {
      id: run.id,
      orgId: run.orgId,
      deviceId: run.deviceId,
      deviceSiteId: ctx.device?.siteId ?? null,
      // W04: a device-LESS analysis run is pinned to its frozen device SET.
      // Without this it would have NO allowedDeviceIds at all — i.e. every
      // device in the org, which is what analysisMaxInputDevicesPerRun exists
      // to prevent.
      ...(analysis && stagedInputs ? { allowedDeviceIds: stagedInputs.deviceIds } : {}),
    },
    { id: run.orgId, partnerId: ctx.orgPartnerId },
  );
  // Wisp W05b (w00 A2/A23/A27) — a grant-bearing run tells grant-aware tools
  // (W03's `recall`/`remember`) which grant it runs under. Plain runs get none.
  const wispGrant = agentRunWispGrant(run);
  if (wispGrant) agentAuth.wispGrant = wispGrant;

  // Execution plane W04 — the workspace is constructed eagerly and the
  // SANDBOX lazily: `new WorkspaceService(...)` costs nothing, and `ensure()`
  // (which creates the microVM) only runs if the model actually calls a
  // workspace tool. A run that concludes from datasets alone never starts a
  // sandbox and settles at 0 cents.
  if (analysis && stagedInputs) {
    const workspace = new WorkspaceService({
      orgId: run.orgId,
      runId: run.id,
      sessionId: null,
      region: stagedInputs.region,
      deadlineAt: new Date(deadlineMs),
      allowedInputHandles: stagedInputs.handles,
      limits: {
        analysisMaxComputeSeconds:
          runLimits.analysisMaxComputeSeconds ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxComputeSeconds,
        analysisMaxComputeCentsPerRun:
          runLimits.analysisMaxComputeCentsPerRun ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxComputeCentsPerRun,
        analysisMaxStagedBytesPerRun:
          runLimits.analysisMaxStagedBytesPerRun ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxStagedBytesPerRun,
        analysisMaxArtifactBytesPerRun:
          runLimits.analysisMaxArtifactBytesPerRun ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxArtifactBytesPerRun,
        analysisMaxStepTimeoutSeconds:
          runLimits.analysisMaxStepTimeoutSeconds ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxStepTimeoutSeconds,
        analysisMaxStepsPerRun:
          runLimits.analysisMaxStepsPerRun ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxStepsPerRun,
      },
    }, getSandboxBackend());
    registerWorkspace(run.id, workspace);
    ctx.workspace = workspace;
  }

  // Execution-ledger session: created here — AFTER the ownership check above
  // can no longer throw, so an ownership_mismatch failure never leaks an
  // orphaned `active` session row nothing will ever close (that failure path
  // returns straight to `executeAgentRun`'s catch block, not `finishRun`).
  // Stored on `ctx` so `finishRun` can reconcile and close it once the loop
  // below is done. Best-effort: a failure here must not fail the run — it
  // just means every tool call below skips its ledger row (see the pre-hook's
  // `sessionId` guard) and falls back to the `'(inline)'` executionId, same as
  // before wave 4a.
  try {
    ctx.sessionId = await createAgentRunSession({
      runId: run.id,
      agentId: ctx.agent.id,
      orgId: run.orgId,
      deviceId: run.deviceId,
      model,
      maxTurns: Math.max(1, runLimits.maxTurnsPerRun),
    });
  } catch (error) {
    console.error('[aiAgentRunLoop] failed to create the execution-ledger session', {
      runId: run.id, error,
    });
  }

  const outcome: AgentRunOutcome = {
    proposedActions: [],
    executedActions: [],
    deniedActions: [],
    toolExecutionCount: 0,
  };
  const intentIds: string[] = [];
  // ONE object shared by both hooks — see AgentRunCallPairing.
  const pairing = createAgentRunCallPairing();
  // Shared across every act-mode call in THIS run — see actRevalidation.ts.
  const actReservation: ActReservationState = { count: 0 };

  // Fleet Designer W01 (#5651) — computed ONCE here (not inside either hook)
  // and reused for BOTH the pre-hook's validate-only check and the post-hook
  // capture below, so the referential pass and the tool's own schema can
  // never see two different device-id sets or two different `generatedAt`
  // timestamps for the same run.
  const designRefs = designOutcomeRefs(ctx);
  const patchRefs = patchOutcomeRefs(ctx);
  const researchRefs = researchOutcomeRefs(ctx);
  // #12951 — the run's own status row is the stop signal (runStop.ts). Read
  // on every SDK message, in the pre-tool hook, at the top of every hop, and
  // on a short poll while the model thinks or a tool runs. The first read that
  // sees the row leave `running` aborts the CURRENT hop's controller (assigned
  // below, once it exists).
  let abortCurrentHop: () => void = () => {};
  const stopSignal = createRunStopSignal(run.id, () => abortCurrentHop());
  const preToolUse = createAgentRunPreToolUse({
    stopSignal,
    run, agentName: ctx.agent.name, agentAuth, agentKind: ctx.agent.kind, guardrailPolicy, outcome,
    intentIds, sessionId: ctx.sessionId, pairing,
    actReservation, deadlineMs, design: designRefs, patch: patchRefs, research: researchRefs,
    revalidateResourceScope: (toolName) => isRunResourceScopeCurrent(ctx, readCurrentPolicy, toolName),
    // W03 seeds the run frame from the single-device runs that exist today.
    // W04's `analysis` profile replaces both values with the admission-frozen
    // target set and the profile's `analysisMaxStagedBytesPerRun`. An empty
    // array is "no frame" (see ToolExecutionContext.runTargets) — a full-profile
    // run with no device keeps today's behaviour exactly.
    runTargets: analysis && stagedInputs ? stagedInputs.deviceIds : (run.deviceId ? [run.deviceId] : []),
    stagedBytesRemaining: analysis
      ? (runLimits.analysisMaxStagedBytesPerRun ?? AI_AGENT_LIMIT_DEFAULTS.analysisMaxStagedBytesPerRun)
      : EXPORT_DEFAULT_MAX_BYTES,
    // W02: the export authority frozen at admission. Absent on a pre-W02 run,
    // which the handler reads as the legacy set, never as "everything". An
    // analysis run with no staged_inputs at all (admission always writes
    // them, so this is a corrupt row) gets NO export grants, not the legacy set.
    exportGrants: analysis
      ? (stagedInputs ? stagedInputs.exportGrants : { datasets: [], sensitiveGates: [] })
      : undefined,
  });
  const recordToolResult = createAgentRunPostToolUse({
    outcome, pairing,
    run: {
      id: run.id, orgId: run.orgId, agentId: run.agentId, deviceId: run.deviceId,
      profile: run.profile, taskId: run.taskId,
      triggerKind: run.triggerKind, alertId: run.alertId, scheduleId: run.scheduleId, ticketId: run.ticketId,
    },
    agentUserId: agentAuth.user.id,
    design: designRefs,
    patch: patchRefs,
    research: researchRefs,
  });
  // #12951 — a stop seen while a tool is running lets that call finish and be
  // recorded (abandoning it would lose a device action that really ran), and
  // aborts the hop as the LAST in-flight call is recorded: this hook runs
  // in-process before the result is handed back to the model, so the model
  // never receives it and no further request is sent.
  const postToolUse: typeof recordToolResult = async (...args) => {
    try {
      return await recordToolResult(...args);
    } finally {
      if (stopSignal.stopped && !hasCallsInFlight(pairing)) abortCurrentHop();
    }
  };

  // Exposure (`allowedTools`) and registration (`onlyTools`) — see
  // `resolveRunToolExposure` for the full-profile floor, the F2 `onlyTools`
  // fix and the outcome-tool exclusion.
  const { exposedNames: registryExposedNames, onlyTools } = resolveRunToolExposure(run, effective.toolAllowlist);

  // W5 PR C (#5220, Decision 9): the run's allowlisted Tier-1 flow tools, for
  // a run with no device, site or delegation ceiling only. Exposure only —
  // every call is gated again in the pre-tool hook. A resolution failure
  // degrades to no flow tools; it never fails the run.
  let flowDescriptors: Awaited<ReturnType<typeof import('../flows/agentFlowTools').resolveAgentFlowTools>> = [];
  let flowSdkTools: ReturnType<typeof import('../flows/sdkFlowTools').buildFlowSdkTools> = [];
  if (guardrailPolicy.toolAllowlist.some(isFlowToolName)) {
    try {
      const { agentFlowToolRunStarter, resolveAgentFlowTools } = await import('../flows/agentFlowTools');
      const { buildFlowSdkTools } = await import('../flows/sdkFlowTools');
      flowDescriptors = await resolveAgentFlowTools(run, agentAuth, guardrailPolicy);
      flowSdkTools = buildFlowSdkTools(flowDescriptors, agentFlowToolRunStarter(run));
    } catch (error) {
      console.error('[aiAgentRunLoop] flow tools could not be resolved; the run gets none', { runId: run.id, error });
      captureException(error, undefined, { flow_site: 'agent.flow_tool_exposure', org_id: run.orgId }, { fingerprint: ['flow', 'agent.flow_tool_exposure'] });
      flowDescriptors = [];
      flowSdkTools = [];
    }
  }
  // #11393: the model's tool profile narrows the run profile's exposure
  // (never authority). The identity exposure returns both lists unchanged; a
  // profile missing a tool this run needs blocks here, before any provider call.
  const toolProfile = applyRunToolProfile({
    run,
    facts: agentModel.toolProfileFacts ?? DEFAULT_TOOL_PROFILE_FACTS,
    exposedNames: [...registryExposedNames, ...flowDescriptors.map((d) => `mcp__breeze__${d.name}`)],
    onlyTools,
    flowToolNames: flowDescriptors.map((d) => d.name),
    offeringId: agentModel.offering.id,
    domainOf: (name) => chatToolDomain(name),
  });
  const exposedNames = toolProfile.exposedNames;
  const registeredOnlyTools = toolProfile.onlyTools;
  // #11395: ledger provenance for every hop's settlement.
  const runToolExposure = { profile: toolProfile.exposure.profile, fingerprint: toolProfile.exposure.fingerprint };

  // No getActiveSession: a headless run has no ActiveSession, and the
  // session-aware tools (M365/Google) correctly refuse without one. The
  // profile's outcome tool (`submit_alert_verdict` for verdict,
  // `submit_sweep_findings` for sweep) is passed as `extraTools`; `full`
  // gets an EMPTY array from `outcomeToolsForProfile`, so it never even
  // registers one on the MCP server, let alone exposes it via
  // `allowedTools`.
  const mcpServer = createBreezeMcpServer(() => agentAuth, preToolUse, postToolUse, undefined,
    [
      ...buildOutcomeSdkTools(
        outcomeToolsForRun(run),
        // `assessment` is consumed only by record_concern (#10387), which only
        // an assessment run is given.
        { design: designRefs, patch: patchRefs, research: researchRefs, assessment: { orgId: run.orgId } },
      ),
      ...flowSdkTools.filter((t) => toolProfile.exposure.names === null || toolProfile.keepsFlowTool(t.name)),
    ],
    registeredOnlyTools || toolProfile.exposure.names !== null
      ? {
          ...(registeredOnlyTools ? { onlyTools: registeredOnlyTools } : {}),
          // #11395: a constrained profile advertises compact descriptions (no session to read it from).
          ...(toolProfile.exposure.names !== null ? { toolExposure: toolProfile.exposure } : {}),
        }
      : undefined);

  const prompt = promptContext(ctx, effective);
  // S8: the ONE surface with a genuinely stable request identity — the agent
  // run's own id. Re-driving a run therefore rejoins its existing reservation
  // instead of taking a second hold on the org's cap.
  //
  // W09 (#7607): one reservation per hop, under hopIdempotencyKey(base, hop).
  // Hop 0 keeps W03's key, so a run with nothing configured to fail over to
  // behaves exactly as W03 (one hop, one reservation, the CLI's own retries).
  const baseReservationKey = agentRunReservationBaseKey(run.id);
  const tried: string[] = [...new Set([run.admittedOfferingId, run.servedOfferingId, hopModel.offering.id]
    .filter((id): id is string => typeof id === 'string'))];
  const failoverOrigin = runOrigin ?? failoverOriginOf(agentModel);

  // The timer aborts whichever hop's controller is current (Codex review 7);
  // a hop transition re-checks the deadline before anything is reserved.
  let currentAbort = new AbortController();
  let stopDeferralTimer: ReturnType<typeof setTimeout> | undefined;
  abortCurrentHop = () => {
    // Deferred while a tool call is in flight: `postToolUse` aborts once the
    // last one is recorded (see there). Bounded: a call whose result is never
    // recorded must not hold the stop open, so past the longest a tool may run
    // (plus its post-hook) the hop is aborted regardless. The next SDK message
    // also ends the hop (the message loop's own check), whichever is first.
    if (hasCallsInFlight(pairing)) {
      stopDeferralTimer ??= setTimeout(() => currentAbort.abort(), stopDeferralBoundMs);
      stopDeferralTimer.unref?.();
      return;
    }
    currentAbort.abort();
  };
  let wallClockExceeded = false;
  let budgetExceeded = false;
  const wallClockTimer = setTimeout(() => {
    wallClockExceeded = true;
    currentAbort.abort();
  }, wallClockMs);
  // The run's own status row is the durable record; never hold the event loop.
  wallClockTimer.unref?.();

  let summary = '';
  let failure: LoopResult['failure'];
  let maxTurnsExceeded = false;
  let costCents = 0;
  let turnCount = 0;
  let receivedResult = false;
  // W03 billing (W05 spike rules): every result is billed by the registry from
  // its per-model `modelUsage`. A hop is ONE fresh, non-persisted query, so
  // its modelUsage starts at zero and the snapshot the deltas are taken
  // against lives only for this hop: every result bills the per-key delta
  // (#10413: the first one from zero, so a second key such as the CLI's
  // background call is billed at its own rate). Never `total_cost_usd`.
  let observation = newSdkTurnObservation();
  let usageSnapshot: SdkUsageSnapshot | null = null;
  let billed: BilledUsage[] = [];
  let lastResult: SdkResultLike | null = null;
  let turnOutcome: TurnOutcome | null = null;
  let usageConfirmed = true;
  // The CURRENT hop's reservation ('' once a failed-over last hop is settled).
  let reservationId = '';
  // #11971: the session the CURRENT hop's reservation is bound to; its
  // settlement must name the same one (null = a sessionless claim).
  let reservationSessionId: string | null = null;
  // W11: one prompt per run; the canary is sticky per run id. Recomputed per
  // hop (a backup model may have another prompt profile) and recorded on that
  // hop's settlement.
  let promptProvenance = promptProvenanceFor({ surface: 'ai_agents', profile: hopModel.promptProfile, subjectId: run.id });
  // What earlier (failed-over) hops already settled; the run's cost is this plus the last hop.
  let priorHopsCostCents = 0;
  let hopTurnsAtStart = 0;

  stopSignal.startPolling(runStopPollMs);
  try {
    for (;;) {
      // #12951 — never reserve or dispatch a hop for a run a person stopped
      // (before the first hop, or while a failed hop was being settled).
      if ((await stopSignal.check()) === 'stopped') break;
      // Per-hop state. `turnCount` accumulates across hops; everything billed is this hop's.
      // A fresh array per hop: a settled hop's usage is never mutated afterwards.
      billed = [];
      observation = newSdkTurnObservation();
      // Typed resets: these are assigned inside the SDK callback below, which
      // control-flow narrowing cannot see.
      usageSnapshot = null as SdkUsageSnapshot | null;
      lastResult = null as SdkResultLike | null;
      turnOutcome = null as TurnOutcome | null;
      receivedResult = false as boolean;
      usageConfirmed = true as boolean;
      failure = undefined as LoopResult['failure'];
      summary = '';
      currentAbort = new AbortController();
      const abortController = currentAbort;
      // #12951 — a poll that saw the stop between the check above and this
      // line aborted the previous hop's controller, not this one.
      if (stopSignal.stopped) abortController.abort();
      const toolsAtHopStart = outcome.toolExecutionCount;
      hopTurnsAtStart = turnCount;
      // What this hop could still fail over to: never an offering this run already tried.
      const failoverRemaining = hopIndex < MAX_FAILOVER_HOP
        ? hopModel.failoverRemaining.filter((id) => !tried.includes(id))
        : [];
      let failoverCause = null as ProviderFailureCause | null;
      // PR #7775 review (D8): the classified provider status this hop ENDED on —
      // the CLI's own final api-error message, or a result's classified
      // `api_error_status`. A later retry clears it (that error was not final);
      // the exception/catch path never sets it. Only this may fail a hop over
      // after the fact: a hop ending on a timeout, reset or exception has an
      // unknown outcome and takes W03's no-result path (held indeterminate).
      let terminalProviderCause = null as ProviderFailureCause | null;
      let failedOnResult = false as boolean;
      // PR #7775 review: the CLI's retries are aborted only for a backup that can
      // serve. Probed (no side effects) at most once per hop.
      let hopProbe: Promise<boolean> | null = null;
      const hopIndexNow = hopIndex;
      const backupAvailable = (cause: ProviderFailureCause): Promise<boolean> => {
        hopProbe ??= probeAgentHop({
          orgId: run.orgId, partnerId: ctx.orgPartnerId, role: modelRole, requestedOfferingId,
          tried: [...tried], cause, hop: hopIndexNow + 1, origin: failoverOrigin,
        }).then((probe) => probe.ok, (error: unknown) => {
          const message = safeErrorMessage(error);
          console.error('[aiAgentRunLoop] backup model probe failed; keeping the CLI\'s own retries', { runId: run.id, error: message });
          captureException(new Error(`agent run backup model probe failed: ${message}`), undefined, {
            org_id: run.orgId, ai_agent_run_id: run.id,
          });
          return false;
        });
        return hopProbe;
      };
      const hopModelNow = hopModel;
      promptProvenance = promptProvenanceFor({ surface: 'ai_agents', profile: hopModelNow.promptProfile, subjectId: run.id });
      const hopPromptProvenance = promptProvenance;
      const hopBinding = binding;

      // #11971: the hop is reserved and settled on the run's session, so the
      // session carries the run's tokens, cost and turns — the same numbers
      // the run row records. A hop already claimed (a re-drive) keeps the
      // binding it was claimed with: a reservation's session is fixed at claim.
      // A failed read fails the hop like a failed reserve would: guessing the
      // binding instead turns a read blip into a misleading claim conflict.
      const hopKey = hopIdempotencyKey(baseReservationKey, hopIndex);
      const claimedSessionId = await hopReservationSessionId({ orgId: run.orgId, idempotencyKey: hopKey });
      const hopSessionId = claimedSessionId !== undefined ? claimedSessionId : (ctx.sessionId ?? null);

      const reservation = await reserveAiBudget({
        orgId: run.orgId,
        idempotencyKey: hopKey,
        sessionId: hopSessionId,
        billingSource: hopModelNow.funding,
        // JD L-2: bound the hold to this run's own ceiling instead of the whole
        // remaining cap, so one agent run does not serialize technician chat,
        // ticket drafts and every other AI surface in a capped org — and so an
        // indeterminate outcome only holds this ceiling for the extended TTL
        // below, not the org's entire remaining budget.
        maxHoldCents: runLimits.maxBudgetCentsPerRun,
        // W03: the turn's rate snapshot + options, written in the reservation
        // transaction. A re-driven run re-binds its unsettled reservation.
        binding: hopBinding,
      });
      if (reservation.kind === 'denied') {
        throw new AgentRunError('org_budget_exceeded', reservation.message);
      }
      reservationId = reservation.reservationId;
      reservationSessionId = hopSessionId;
      const hopReservationId = reservationId;
      // This hop's SDK child env and grants, for THIS hop's model (a failover
      // may cross to or from a gateway connection), from the one seam shared
      // with chat (connectionFactory.prepareSdkChild): a catalog connection
      // gets an audited CONNECT grant to exactly one destination; a gateway
      // connection a gateway grant plus a deny-all proxy grant; platform /
      // direct Anthropic nothing. Nothing is dispatched yet, so a failure here
      // releases the reservation it never used (prepareSdkChild holds nothing
      // when it throws). Each hop has its own grant key, so a late revoke of
      // one hop can never revoke the next hop's grants.
      let child: SdkChildDispatch;
      try {
        child = await prepareSdkChild(hopModelNow, {
          key: hopIndex === 0 ? `agent-run:${run.id}` : `agent-run:${run.id}:${hopIndex}`,
          orgId: run.orgId,
          aiSessionId: ctx.sessionId ?? null,
          // #11395: the run's tool profile compacts advertised schemas on a gateway hop.
          ...(toolProfile.exposure.compactSchemas ? { compactSchemas: true } : {}),
        });
      } catch (error) {
        await releaseUnusedAiBudgetReservation({ orgId: run.orgId, reservationId: hopReservationId })
          .catch((releaseError: unknown) => console.error('[aiAgentRunLoop] failed to release an unused AI reservation', {
            runId: run.id, error: safeErrorMessage(releaseError),
          }));
        throw new AgentRunError('llm_unavailable', `AI egress for the agent's model connection is unavailable: ${safeErrorMessage(error)}`);
      }
      // The per-run ceiling spans every hop: a later hop gets what is left of it.
      const runBudgetLeftCents = Math.max(0, runLimits.maxBudgetCentsPerRun - priorHopsCostCents);
      const maxBudgetCents = reservation.kind === 'reserved'
        ? Math.min(runBudgetLeftCents, reservation.reservedCostCents)
        : runBudgetLeftCents;

      const taskPrompt = buildAgentRunTaskPrompt(prompt);
      const transcriptSessionId = ctx.sessionId ?? null;
      try {
        await runOutsideDbContext(async () => {
          // #11971: what the run was told, on its session (each hop is sent it afresh; the ledger stores it once).
          if (transcriptSessionId) await recordRunTaskPrompt(transcriptSessionId, taskPrompt).catch(transcriptWriteFailed(run, 'task prompt'));
          const sdkQuery = query({
            prompt: taskPrompt,
            options: {
              // model (the resolver's wire id — a catalog endpoint's own id),
              // fallbackModel (the refusal fallback) and thinking/effort.
              ...sdkModelOptions(hopModelNow),
              systemPrompt: renderSystemPrompt(buildAgentRunSystemPrompt(prompt), hopPromptProvenance),
              maxTurns: Math.max(1, runLimits.maxTurnsPerRun),
              // Belt to the mid-stream braces below: the SDK stops itself, and the
              // loop stops the SDK if a result lands over budget anyway.
              maxBudgetUsd: maxBudgetCents / 100,
              tools: [],
              allowedTools: [...new Set(exposedNames)],
              mcpServers: { breeze: mcpServer },
              // #11861: refuse an argument the tool does not define (the SDK would strip it).
              hooks: unknownToolArgsHooks({ breeze: mcpServer }),
              abortController,
              env: child.env,
              // Gateway connections only: an empty temp working directory, so
              // the environment context sent upstream names no host path.
              ...(child.cwd !== undefined ? { cwd: child.cwd } : {}),
              // Gateway connections only, after maxBudgetUsd: the registry price
              // of the bound models, so the SDK's budget cap is not a guess (or
              // no SDK cap at all when a price cannot be expressed to the CLI).
              ...(child.queryOptions ?? {}),
              // The SDK keeps no transcript of its own: the loop writes the
              // run's turns to its session (#11971), and `summary`/`outcome`
              // carry the verdict (wave 6).
              persistSession: false,
              settingSources: [],
              // #11817: never the SDK's provider-dependent default; after the
              // queryOptions spread so nothing spread in can override it.
              permissionMode: SDK_PERMISSION_MODE,
            },
          });

          try {
            for await (const message of sdkQuery) {
              // #12951 — every model message re-reads the run's status. A
              // result is billed first (below): it is the last message of
              // the query, and its usage is real spend.
              if (message.type !== 'result' && (await stopSignal.check()) === 'stopped') break;
              observeSdkMessage(observation, message);
              terminalProviderCause = nextTerminalProviderCause(terminalProviderCause, message);
              // W09: a NON-result message may fail over once the CLI's own
              // retries are spent and nothing was produced (no output, no tool
              // executed in this hop) — and only when a backup can actually
              // serve (else W03: the CLI keeps retrying). A result is never
              // short-circuited: the handling below bills its usage first
              // (Codex review 1), and the post-hop check decides.
              if (message.type !== 'result' && failoverRemaining.length > 0
                && outcome.toolExecutionCount === toolsAtHopStart) {
                const cause = shouldFailOverNow(observation, failoverRemaining);
                if (cause && await backupAvailable(cause)) {
                  failoverCause = cause;
                  abortController.abort();
                  break;
                }
              }
              if (message.type === 'assistant') {
                const text = extractAssistantText(message);
                if (text) summary = text;
                if (transcriptSessionId) await recordRunAssistantTurn(transcriptSessionId, message).catch(transcriptWriteFailed(run, 'assistant message'));
                continue;
              }
              if (message.type !== 'result') continue;
              receivedResult = true;

              turnCount += message.num_turns;
              lastResult = message as unknown as SdkResultLike;
              const turn = sdkTurnUsage({
                binding: hopBinding, observation, result: lastResult, previousSnapshot: usageSnapshot,
                // `persistSession: false` and no `resume`: this query's counters start at zero.
                queryStartedAtZero: true,
              });
              usageSnapshot = turn.nextSnapshot ?? usageSnapshot;
              billed.push(...turn.usage);
              turnOutcome = turn.outcome;
              if (!turn.usageConfirmed) usageConfirmed = false;
              // The mid-stream budget guard below runs on the REGISTRY price.
              const hopCostCents = sumCostCents(priceUsage(hopBinding, billed));
              costCents = priorHopsCostCents + hopCostCents;

              if (message.subtype === 'success' && typeof message.result === 'string' && message.result.trim()) {
                summary = message.result.trim();
              }

              // Exhaustive on purpose — see RESULT_DISPOSITIONS. `is_error` on a
              // 'success' subtype is treated as a failure too: the SDK's own
              // is_error flag is the broader signal of the two.
              const disposition = dispositionForResultSubtype(message.subtype);
              if (disposition.kind === 'ceiling') {
                if (disposition.flag === 'budgetExceeded') budgetExceeded = true;
                else maxTurnsExceeded = true;
                abortController.abort();
                break;
              }
              if (disposition.kind === 'failure' || message.is_error === true) {
                const errors = (message as unknown as { errors?: unknown }).errors;
                const detail = Array.isArray(errors) && errors.length > 0
                  ? errors.map((e) => String(e)).join('; ')
                  : `SDK returned ${message.subtype}`;
                failure = {
                  errorCode: disposition.kind === 'failure' ? disposition.errorCode : 'sdk_error',
                  message: detail,
                };
                failedOnResult = true;
                console.error('[aiAgentRunLoop] SDK returned a terminal error result', {
                  runId: run.id, subtype: message.subtype, detail,
                });
                abortController.abort();
                break;
              }

              if (hopCostCents > maxBudgetCents) {
                budgetExceeded = true;
                abortController.abort();
                break;
              }
            }
          } finally {
            // Order matters: abort (if any) has already happened, and killing the
            // subprocess before aborting crashes the process.
            try {
              sdkQuery.close();
            } catch (error) {
              console.warn('[aiAgentRunLoop] SDK query close failed (non-fatal)', { runId: run.id, error });
            }
          }
        });
      } catch (error) {
        // An abort we asked for is a controlled stop, not a crash — including the
        // abort issued for an SDK error result, whose `failure` is already set and
        // must not be overwritten by the AbortError it provokes, and a failover abort.
        if (wallClockExceeded || budgetExceeded || maxTurnsExceeded || failure || failoverCause || stopSignal.stopped) {
          console.warn('[aiAgentRunLoop] SDK loop aborted', {
            runId: run.id, wallClockExceeded, budgetExceeded, maxTurnsExceeded,
            errorCode: failure?.errorCode ?? null, failoverCause, stopped: stopSignal.stopped,
          });
        } else {
          console.error('[aiAgentRunLoop] SDK loop failed', { runId: run.id, error });
          failure = {
            errorCode: 'sdk_error',
            message: error instanceof Error ? error.message : String(error),
          };
        }
      } finally {
        // The SDK child is gone (query closed above): this hop's grants go too —
        // on every exit (result, ceiling abort, wall clock, SDK error, a
        // failover to the next hop, a query() throw).
        try { child.revoke(); } catch (error) {
          console.warn('[aiAgentRunLoop] egress grant revoke failed (non-fatal)', { runId: run.id, error });
        }
      }

      // A terminal SDK failure is failover-eligible too when the CLI gave up
      // before shouldFailOverNow's threshold (a 401 result, say) — but only
      // when the hop ENDED on a classified provider status (PR #7775 review,
      // D8): failed on a result (never the exception/catch path), no output,
      // no tool executed in this hop, and a backup that can serve.
      if (!failoverCause && failure && failedOnResult && terminalProviderCause && failoverRemaining.length > 0
        && !observation.sawOutput && outcome.toolExecutionCount === toolsAtHopStart
        && !wallClockExceeded && !budgetExceeded && !maxTurnsExceeded
        && await backupAvailable(terminalProviderCause)) {
        failoverCause = terminalProviderCause;
      }
      if (!failoverCause || wallClockExceeded || budgetExceeded || maxTurnsExceeded || stopSignal.stopped) break;

      // Cool the failed offering, then (Codex review 5) resolve, admit and
      // RECORD the next hop BEFORE settling this one: a crash in between
      // leaves this hop's reservation active under a run row that already
      // names the next hop, which a re-drive marks indeterminate.
      try {
        await noteProviderFailure(hopModelNow, failoverCause);
      } catch (error) {
        console.warn('[aiAgentRunLoop] offering cooldown failed (non-fatal)', { runId: run.id, error: safeErrorMessage(error) });
      }
      // PR #7775 review: the deadline (Codex review 7) and the run's remaining
      // budget are checked BEFORE the next hop is recorded, so the run row
      // never names a hop that was not dispatched. This hop's spend is its
      // registry price (what its settlement below charges).
      let next: NextAgentHop | null = null;
      if (wallClockExceeded || Date.now() >= deadlineMs) {
        wallClockExceeded = true;
      } else if (priorHopsCostCents + sumCostCents(priceUsage(hopBinding, billed)) >= runLimits.maxBudgetCentsPerRun) {
        budgetExceeded = true;
      } else {
        try {
          next = await nextAgentHop({
            runId: run.id, orgId: run.orgId, partnerId: ctx.orgPartnerId, role: modelRole,
            requestedOfferingId, tried: [...tried], cause: failoverCause, hop: hopIndex + 1, origin: failoverOrigin,
          });
        } catch (error) {
          // A DB / resolver error, distinguishable from "no backup configured".
          const message = safeErrorMessage(error);
          console.error('[aiAgentRunLoop] backup model lookup failed', { runId: run.id, error: message });
          captureException(new Error(`agent run backup model lookup failed: ${message}`), undefined, {
            org_id: run.orgId, ai_agent_run_id: run.id,
          });
          next = { ok: false, reason: 'no_next_hop', message: 'The backup AI model lookup failed.' };
        }
      }

      // F4: settle THIS hop on its own binding and reservation, with its own
      // billed usage (zero unless the provider reported some).
      const hopTurns = turnCount - hopTurnsAtStart;
      try {
        const settledHop = await settleInvocation({
          binding: hopBinding,
          orgId: run.orgId,
          userId: null,
          sessionId: hopSessionId,
          agentRunId: run.id,
          sourceRef: null,
          usage: billed,
          turnCount: hopTurns,
          outcome: turnOutcome ?? {
            stopReason: 'error', refused: false, refusalCategory: null, fallbackUsed: false,
            servedModel: hopBinding.wireModel, providerModel: null, sdkReportedCostUsd: null, fastDowngraded: false,
          },
          reservationId: hopReservationId,
          messageCount: hopTurns,
          toolExecutionCount: 0,
          prompt: hopPromptProvenance,
          toolExposure: runToolExposure,
        });
        priorHopsCostCents += settledHop.costCents;
        // Review S1: deferred but NOT persisted — keep the reservation held.
        if (settledHop.unrecorded) await markAiBudgetReservationIndeterminate({ orgId: run.orgId, reservationId: hopReservationId });
      } catch (error) {
        // Settlement errors are DB errors: scrubbed before any log or report (S2).
        // Retain the hold FIRST, so nothing below can skip it.
        const hopIds = { org_id: run.orgId, ai_agent_run_id: run.id, ai_reservation_id: hopReservationId };
        await markAiBudgetReservationIndeterminate({ orgId: run.orgId, reservationId: hopReservationId })
          .catch((markError: unknown) => {
            const markMessage = safeErrorMessage(markError);
            console.error('[aiAgentRunLoop] failed to retain indeterminate AI reservation', { runId: run.id, error: markMessage });
            captureException(new Error(`agent run hop reservation not retained as indeterminate: ${markMessage}`), undefined, hopIds);
          });
        const message = safeErrorMessage(error);
        console.error('[aiAgentRunLoop] failed to settle a failed-over hop', { runId: run.id, error: message });
        captureException(new Error(`agent run hop settlement failed: ${message}`), undefined, hopIds);
        try {
          priorHopsCostCents += sumCostCents(priceUsage(hopBinding, billed));
        } catch (priceError) {
          console.error('[aiAgentRunLoop] failed to price a failed-over hop', { runId: run.id, error: safeErrorMessage(priceError) });
        }
      }
      // This hop is settled: nothing of it is left for the post-loop settlement.
      costCents = priorHopsCostCents;
      reservationId = '';
      receivedResult = false;
      turnOutcome = null;

      // The deadline or the run budget stopped the transition before any next hop was recorded.
      if (!next) break;
      if (!next.ok) {
        failure = {
          errorCode: next.reason === 'admission_denied' ? 'org_budget_exceeded' : 'llm_unavailable',
          message: failure ? `${next.message} (${failure.message})` : next.message,
        };
        break;
      }
      // Belt (Codex review 7): never dispatch a hop after the run's deadline —
      // the timer may have fired during the lookup/settlement above, aborting
      // a spent controller; the recorded hop is then never reserved.
      if (wallClockExceeded || Date.now() >= deadlineMs) {
        wallClockExceeded = true;
        break;
      }
      if (priorHopsCostCents >= runLimits.maxBudgetCentsPerRun) {
        budgetExceeded = true;
        break;
      }
      console.warn('[aiAgentRunLoop] failing over to the next AI model', {
        runId: run.id, fromOfferingId: hopModelNow.offering.id, toOfferingId: next.resolved.offering.id,
        fromFunding: hopModelNow.funding, toFunding: next.resolved.funding, cause: failoverCause, hop: hopIndex + 1,
      });
      hopIndex += 1;
      hopCause = failoverCause;
      tried.push(next.resolved.offering.id!);
      hopModel = next.resolved;
      binding = agentHopBinding(hopModel, hopIndex, hopCause);
    }
  } finally {
    clearTimeout(wallClockTimer);
    if (stopDeferralTimer) clearTimeout(stopDeferralTimer);
    stopSignal.dispose();
  }

  if (wallClockExceeded) outcome.wallClockExceeded = true;
  if (budgetExceeded) outcome.budgetExceeded = true;
  if (maxTurnsExceeded) outcome.maxTurnsExceeded = true;

  // Org-level AI spend accounting, so neither budget gate is blind to agent
  // traffic. `recordUsage(null, …)` used to stand here and was wrong twice
  // over: it re-priced from plain input/output counters (dropping the cache
  // tokens that are most of an agent prompt, and discarding the SDK's
  // authoritative cost this run row stores), and it deducts NO platform AI
  // credits — so a platform-billed run was effectively free and `checkBudget`
  // kept admitting runs after the credits were gone. Best-effort: an accounting
  // failure never redefines the run's outcome.
  //
  // W09: this settles the LAST hop on its own binding and reservation. A run
  // whose last hop failed over (and was settled in the loop) has nothing left.
  if (reservationId) {
    try {
      if (receivedResult && turnOutcome) {
        if (!usageConfirmed) {
          console.warn('[aiAgentRunLoop] ai_usage_unconfirmed: the run\'s SDK usage is billed short', {
            runId: run.id, orgId: run.orgId,
          });
        }
        // THE billing path (single cost function): ledger rows + derived
        // rollups + the platform debit, once, under the reservation.
        const settled = await settleInvocation({
          binding,
          orgId: run.orgId,
          userId: null,
          sessionId: reservationSessionId,
          agentRunId: run.id,
          sourceRef: null,
          usage: billed,
          turnCount: turnCount - hopTurnsAtStart,
          outcome: turnOutcome,
          reservationId,
          messageCount: Math.max(1, turnCount - hopTurnsAtStart),
          toolExecutionCount: outcome.toolExecutionCount,
          prompt: promptProvenance,
          toolExposure: runToolExposure,
        });
        // The run row carries the billed number (which also prices any model
        // the CLI switched to on its own at its platform rate), plus what the
        // run's failed-over hops already settled.
        costCents = priorHopsCostCents + settled.costCents;
        // Review S1: deferred but NOT persisted — recorded nowhere (already
        // reported by settleInvocation). Keep the reservation held.
        if (settled.unrecorded) await markAiBudgetReservationIndeterminate({ orgId: run.orgId, reservationId });
      } else {
        if (stopSignal.stopped) {
          // #12951: the stop aborted the request before its usage arrived.
          console.warn('[aiAgentRunLoop] ai_usage_unconfirmed: a stopped run\'s last request has no usage; its reservation is held, not billed', {
            runId: run.id, orgId: run.orgId, reservationId,
          });
        }
        await markAiBudgetReservationIndeterminate({ orgId: run.orgId, reservationId });
      }
    } catch (error) {
      // Settlement errors are DB errors: scrubbed before any log or report (S2).
      const message = safeErrorMessage(error);
      console.error('[aiAgentRunLoop] failed to record org AI usage', { runId: run.id, error: message });
      captureException(new Error(`agent run settlement failed: ${message}`), undefined, {
        org_id: run.orgId, ai_agent_run_id: run.id, ai_reservation_id: reservationId,
      });
      await markAiBudgetReservationIndeterminate({ orgId: run.orgId, reservationId })
        .catch((markError) => {
          const markMessage = safeErrorMessage(markError);
          console.error('[aiAgentRunLoop] failed to retain indeterminate AI reservation', { runId: run.id, error: markMessage });
          captureException(new Error(`agent run reservation not retained as indeterminate: ${markMessage}`), undefined, {
            org_id: run.orgId, ai_agent_run_id: run.id, ai_reservation_id: reservationId,
          });
        });
    }
  }

  // §9.1a: the FINAL answer was a refusal (no fallback, or the fallback
  // refused too). Not an agent fault — the run ends `blocked` with the
  // category in its outcome, after its spend was settled above.
  const finalOutcome = turnOutcome as TurnOutcome | null;
  if (finalOutcome?.refused && !failure && !stopSignal.stopped) {
    const message = refusalHeadline(finalOutcome.refusalCategory);
    throw new AgentRunBlockedError(
      'model_refused',
      blockedOutcome('model_refused', {
        message,
        refusalCategory: finalOutcome.refusalCategory,
        offeringId: binding.offeringId,
        requestedModel: binding.wireModel,
      }),
      message,
      { spent: { costCents: Math.round(costCents), turnCount } },
    );
  }

  return {
    summary: capRunSummary(summary),
    costCents: Math.round(costCents),
    turnCount,
    outcome,
    intentIds,
    agentAuth,
    ...(failure ? { failure } : {}),
    ...(stopSignal.stopped ? { stopped: true } : {}),
  };
}

/**
 * AI model registry W03 (spec §9.1, §9.1a): the run's model was unavailable at
 * dispatch, or the model refused. `running → blocked` (circuit-neutral), with
 * what the run spent when the model was called, then the once-per-agent-per-day
 * notice. Automations waiting on the run are told it ended through
 * `ai.agent.run.failed` (the remediation did not happen), with the reason.
 * Never throws: like every terminalization in this file, a failure here is
 * logged and reported, and the stalled-run reaper is the backstop.
 */
async function terminalizeBlockedRun(ctx: RunContext, err: AgentRunBlockedError): Promise<void> {
  const { run, agent } = ctx;
  console.warn('[aiAgentRunLoop] agent run blocked by its AI model', {
    runId: run.id, orgId: run.orgId, errorCode: err.errorCode,
  });
  let moved = false;
  try {
    moved = await transitionRunStatus(run.id, 'running', 'blocked', {
      errorCode: err.errorCode,
      outcome: err.outcome,
      finishedAt: new Date(),
      ...(err.spent ? { costCents: err.spent.costCents, turnCount: err.spent.turnCount } : {}),
    });
  } catch (terminalError) {
    console.error('[aiAgentRunLoop] could not terminalize a blocked run', {
      runId: run.id, orgId: run.orgId, errorCode: err.errorCode, terminalError,
    });
    captureException(terminalError instanceof Error ? terminalError : new Error(String(terminalError)));
  }
  if (!moved) {
    // #12951 — a person stopped the run after the loop's last check: the row
    // is `cancelled`, and what the run spent belongs on it.
    if ((await readRunStatusForStopLogged(run.id, 'blocked')) === 'cancelled') {
      await settleStoppedRunCompute(ctx, err.outcome as unknown as AgentRunOutcome);
      try {
        if (err.spent) await recordStoppedRunSpend(run.id, { costCents: err.spent.costCents, turnCount: err.spent.turnCount });
      } catch (error) {
        console.error('[aiAgentRunLoop] could not record a stopped run\'s spend', { runId: run.id, error });
        captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
          op: 'aiAgents.recordStoppedRun', runId: run.id,
        });
      }
    }
    return;
  }
  await safePublish('ai.agent.run.failed', run.orgId, {
    runId: run.id, agentId: run.agentId, errorCode: err.errorCode, status: 'blocked',
  });
  if (!err.notify) return;
  await notifyModelBlocked({
    orgId: run.orgId,
    agentId: run.agentId,
    agentName: agent.name,
    agent: { orgId: agent.orgId, partnerId: agent.partnerId, recipients: agent.recipients },
    reason: err.errorCode,
    message: err.message,
  }).catch((notifyError: unknown) => {
    console.error('[aiAgentRunLoop] model-blocked notify failed (non-fatal)', { runId: run.id, error: notifyError });
  });
}

/**
 * Execute one agent run. The BullMQ processor's only job.
 *
 * Never throws for an expected failure — the run row's terminal status IS the
 * report, and there are no retries (a crashed run may already have invoked
 * tools; replaying it would re-invoke them with no human in the loop).
 */
export async function executeAgentRun(runId: string): Promise<void> {
  const ctx = await loadRunContext(runId);
  if (!ctx) {
    // Missing run/agent/org row. Nothing to transition, nothing to report to.
    console.error('[aiAgentRunLoop] agent run context could not be loaded', { runId });
    return;
  }
  const { run, agent } = ctx;

  // 1. Compare-and-set out of `queued`. `enqueueAgentRunJob` removes a terminal
  //    leftover job and re-adds under the same id, so a re-triggered run id can
  //    be delivered twice; losing this CAS means another executor owns the run.
  const started = await transitionRunStatus(runId, 'queued', 'running', { startedAt: new Date() });
  if (!started) {
    console.info('[aiAgentRunLoop] run was not queued — duplicate delivery ignored', { runId });
    return;
  }
  await safePublish('ai.agent.run.started', run.orgId, {
    runId, agentId: run.agentId, deviceId: run.deviceId,
  });

  // 2. Stop-gate. The queue can deliver minutes after admission, and the kill
  //    switch or the operator's policy may have changed since. This decides
  //    only WHETHER to start — the loop itself runs on the run's immutable
  //    snapshot except for the agent's RESOURCE SCOPE, which is rechecked here
  //    and again before every tool call against a TTL-cached resolution of the
  //    current policy. That recheck is narrow-only: it can deny a run whose
  //    device fell outside the scope, never widen one (see driveSdkLoop).
  const { stopped, current } = await isStoppedBeforeStart(run.orgId, agent.kind, run.agentId);
  // ONE resolution of the current policy for the whole gate, then reused (under
  // a short TTL) by every per-tool-call resource-scope recheck below — the gate
  // used to resolve it twice back to back, and the pre-tool hook once per call.
  const readCurrentPolicy = createCurrentPolicyReader(ctx, current);
  const scopeCurrent = stopped ? true : await isRunResourceScopeCurrent(ctx, readCurrentPolicy);
  if (stopped || scopeCurrent !== true) {
    // A clean scope mismatch is the same policy event admission reports
    // (`trigger_filter_mismatch`); an UNVERIFIABLE scope is an infrastructure
    // failure and must not masquerade as one (#6096 D3).
    const reason = stopped
      ? 'policy_revoked_before_start'
      : scopeCurrent === false ? 'trigger_filter_mismatch' : 'resource_scope_unverifiable';
    if (scopeCurrent === false) {
      console.warn('[aiAgentRunLoop] the run\'s device is outside the agent\'s resource scope', {
        runId, orgId: run.orgId, agentId: run.agentId, deviceId: run.deviceId,
      });
    } else if (scopeCurrent === null) {
      console.error('[aiAgentRunLoop] could not verify the run\'s resource scope before start', {
        runId, orgId: run.orgId, agentId: run.agentId, deviceId: run.deviceId,
      });
    }
    await transitionRunStatus(runId, 'running', 'skipped', {
      errorCode: reason,
      finishedAt: new Date(),
    });
    await safePublish('ai.agent.run.skipped', run.orgId, { runId, agentId: run.agentId, reason });
    return;
  }

  // Wisp W05b — an assessment whose grant is no longer active (paused,
  // revoked, expired, grantor lost standing) never reaches the model:
  // `loadAssessmentContext` returned null. Same `skipped` terminal as the
  // stop-gate above; no spend, and the watermark (last COMPLETED assessment)
  // does not move.
  if (isAssessmentProfile(run) && !ctx.assessment) {
    await transitionRunStatus(runId, 'running', 'skipped', {
      errorCode: 'grant_inactive',
      summary: 'grant_inactive',
      finishedAt: new Date(),
    });
    await safePublish('ai.agent.run.skipped', run.orgId, { runId, agentId: run.agentId, reason: 'grant_inactive' });
    return;
  }

  // #12954 — a sweep whose every check matched nothing has nothing for the
  // model to analyse. Same `skipped` terminal; no spend. A loader failure
  // throws instead, so this is never a failed read.
  if (ctx.sweep && Object.values(ctx.sweep.evidence.kinds).every((kind) => !kind || kind.total === 0)) {
    await transitionRunStatus(runId, 'running', 'skipped', {
      errorCode: 'no_evidence',
      summary: 'no_evidence',
      finishedAt: new Date(),
    });
    await safePublish('ai.agent.run.skipped', run.orgId, { runId, agentId: run.agentId, reason: 'no_evidence' });
    return;
  }

  const effective = run.policySnapshot.effective;

  // Tracks what to log the ledger session as closing under (see
  // `cleanupExecutionLedger`) — defaults to 'failed' so a throw anywhere below,
  // including one before this is ever reassigned, closes it correctly.
  let ledgerOutcome: 'completed' | 'failed' = 'failed';
  // Execution plane W04 — the outcome the workspace finalizer stamps its
  // compute numbers onto. `driveSdkLoop` mutates the SAME object it returns,
  // so assigning it here (rather than reading `result.outcome`, which does not
  // exist on the throw path) gives the `finally` something to write to
  // whichever way the run ends.
  // The loop's REAL outcome, once it exists. The `finally` below needs
  // something to stamp compute onto on the throw path, where `result` never
  // existed — but on every other path it must be the same object `finishRun`
  // serialized, or `computeUsageEstimated` would land on a throwaway and the
  // run-detail DTO would never see it.
  let loopOutcome: AgentRunOutcome | null = null;
  const orphanWorkspaceOutcome: AgentRunOutcome = {
    proposedActions: [], executedActions: [], deniedActions: [], toolExecutionCount: 0,
  };

  try {
    const result = await driveSdkLoop(ctx, effective, readCurrentPolicy);
    const { outcome, intentIds } = result;
    loopOutcome = outcome;
    // Computed once here so every terminal path below (failure, ceiling, or
    // normal finish) carries the same rollup — `finishRun` serializes
    // `result.outcome` verbatim into the DB row.
    outcome.runVerdict = computeRunVerdict(outcome);

    // #12951 — stopped while the loop ran, or between the loop's last message
    // and here: tear the workspace down and record what the run spent on the
    // cancelled row, and run no finalizer. A failed read here (retried once,
    // then reported) is not a stop: `finishRun` below re-checks if its own
    // compare-and-set loses. A stop that commits WHILE the finalizers run is
    // honoured only by `finishRun`: whatever they already created stays.
    if (result.stopped || (await readRunStatusForStopLogged(runId, 'finalizers')) === 'cancelled') {
      await finalizeWorkspaceForRun(ctx, outcome);
      await recordStoppedRun(ctx, result);
      return;
    }

    // Execution plane W04 — teardown + settlement BEFORE `finishRun`, so the
    // compute numbers are on the outcome the run row serializes (and the
    // sandbox is gone before the run is announced as finished). The `finally`
    // below calls this again for the throw path; the second call is a no-op
    // because `ctx.workspace` is nulled here.
    await finalizeWorkspaceForRun(ctx, outcome);

    // Phase 2 wave P2-1 (alert verdicts), Task 8 — review round 1
    // (IMPORTANT 3): verdict persistence + suggestion→intent linking runs
    // HERE, before the awaiting_approval/completed decision further down,
    // so a newly created pending intent is counted by
    // `intentIds.length > 0` — a verdict run whose suggestion produced a
    // pending approval must itself finish `awaiting_approval`, like any
    // other run with a pending intent. `verdictErrorCode` is applied ONLY
    // at the normal-finish `finishRun` call below (not to the `failure`/
    // `ceiling` branches, which already carry a real, more specific code —
    // see `finalizeVerdict`'s own docstring for why).
    const verdictErrorCode = await finalizeVerdict(ctx, result);
    // Task A7 (wave P2-2) — the sweep sibling, same placement and for the
    // same reason: proposal→intent conversion must happen BEFORE the
    // awaiting_approval/completed decision below so a freshly created pending
    // intent is counted by `intentIds.length > 0`. A run is either a verdict
    // run or a sweep run, never both, so at most one of these two codes is
    // ever non-null.
    const sweepErrorCode = await finalizeSweep(ctx, result);
    // Task A7 (wave P2-3) — third in the same row and for the same reason: it
    // persists the narrative as a system-authored report artifact and links
    // `ai_agent_runs.report_run_id` BEFORE the awaiting_approval/completed
    // decision below, and — the ordering that actually matters here — before
    // `finishRun` emits the notification that POINTS AT that artifact. A run
    // is exactly one of verdict / sweep / narrative, so at most one of the
    // three error codes below is ever non-null.
    const narrativeErrorCode = await finalizeNarrative(ctx, result);
    // Task A8 (wave P2-4) — fourth in the same row, same reason: a triage
    // run's proposal->intent conversion must happen BEFORE the
    // awaiting_approval/completed decision below so a freshly created
    // pending (or creation-time `ticket_autonomy`-approved) intent is
    // counted correctly. A run is exactly one of verdict / sweep /
    // narrative / triage, so at most one of the four error codes below is
    // ever non-null.
    const ticketTriageErrorCode = await finalizeTicketTriage(ctx, result);
    // Fleet Designer W01 (#5651) — fifth in the same row and for the same
    // reason: it persists the design as a system-authored report artifact and
    // links `ai_agent_runs.report_run_id` BEFORE the awaiting_approval/
    // completed decision below. A run is exactly one of verdict / sweep /
    // narrative / triage / design, so at most one of the five error codes
    // below is ever non-null.
    const fleetDesignErrorCode = await finalizeFleetDesign(ctx, result);
    // AI patch agent W01 (#5747) — sixth in the same row. It only re-validates
    // the plan and records dispositions (no rows, no intents), so ordering
    // against the awaiting_approval decision is moot, but it must run before
    // `finishRun` serializes the outcome. At most one of the six codes below
    // is ever non-null.
    const patchPlanErrorCode = await finalizePatchPlan(ctx, result);
    // AI Suggested Fixes W2 — seventh: persist the accepted research items.
    const researchErrorCode = await finalizeResearch(ctx, result);
    // Wisp W05b — eighth: apply the assessment's concerns, nudges and
    // proposals. Before the awaiting_approval decision for the same reason as
    // triage: a proposal it turns into a pending intent must be counted.
    const assessmentErrorCode = await finalizeAssessment(ctx, result);
    // AI-run helpdesk loop W04 (#4176) — ninth: the findings' evidence check
    // (no DB; the note is the finish hook's).
    const ticketWorkErrorCode = await finalizeTicketWork(ctx, result);
    // Wisp W07 — hand the recorded `request_specialist` calls to the
    // coordinator, before `finishRun` serializes the outcome it writes
    // `specialistResults` into. Lazy so non-assessment runs never load the
    // coordinator graph; a dispatch failure never fails the assessment run.
    if (ctx.run.profile === 'assessment') {
      try {
        const { dispatchSpecialistRequests } = await import('../wisp/specialistDispatch');
        await dispatchSpecialistRequests(ctx, result);
      } catch (error) {
        console.error('[aiAgentRunLoop] specialist dispatch failed (non-fatal)', { runId: ctx.run.id, error });
        captureException(error, undefined, { service: 'aiAgents', operation: 'dispatchSpecialistRequests', runId: ctx.run.id });
      }
    }

    // The loop threw after spending: record what it cost and what it managed to
    // do, then fail. `finishRun` writes cost/turns/outcome on every terminal
    // status, which the bare `failed` transition in the catch below cannot.
    if (result.failure) {
      await finishRun(ctx, 'failed', result.failure.errorCode, result);
      return;
    }

    // A run that hit a ceiling before producing anything a human can act on is
    // a FAILURE, not a quiet success: the reviewer needs to know the agent was
    // cut off, not that it found nothing. A run that was cut off after doing
    // useful work finishes normally, with the flag in `outcome`. A verdict
    // run's "useful work" IS `outcome.alertVerdict` (review fix, wave P2-1 fix
    // round 1) — without this, a verdict run that called `submit_alert_verdict`
    // and then hit `error_max_turns` with no further prose would finish
    // `failed('max_turns_exceeded')` despite having done its ONE job, wrongly
    // counting against the agent's circuit breaker (`recordRunTerminal`).
    //
    // `outcome.budgetExceeded` itself is relative to THIS run's effective
    // budget (`runLimits.maxBudgetCentsPerRun` above) — for a verdict-profile
    // run that's `verdictBudgetCentsPerRun` (5 cents by default, see
    // `verdictProfile.ts`'s `verdictLimits`), not the agent's top-level
    // `maxBudgetCentsPerRun` (50 cents by default). Don't read a verdict run's
    // `budgetExceeded: true` as "spent close to 50 cents" — it means the run
    // crossed its own, much smaller, profile ceiling.
    const producedSomething =
      outcome.executedActions.length > 0
      || outcome.proposedActions.length > 0
      || outcome.alertVerdict !== undefined
      // Same rule for a sweep run's ONE job (wave P2-2, task 6): a run that
      // called `submit_sweep_findings` and only then hit `error_max_turns`
      // has produced exactly what it was admitted to produce, and must not
      // be counted a ceiling failure against the agent's circuit breaker.
      || outcome.sweepFindings !== undefined
      // Same rule again for a narrative run's ONE job (wave P2-3, task 6),
      // and it bites harder here than for either sibling: `narrativeMaxTurns`
      // is 3 by default, so a run that submits on its last turn and then has
      // no turn left to write a closing sentence is the COMMON case, not an
      // edge one. Without this it would finish `failed('max_turns_exceeded')`
      // holding a complete, publishable narrative.
      || outcome.narrative !== undefined
      // Same rule again for a triage run's ONE job (wave P2-4, task A6): a
      // run that called `submit_ticket_proposal` and only then hit
      // `error_max_turns` has produced exactly what it was admitted to
      // produce (a proposal task A8 still has to turn into anything), and
      // must not be counted a ceiling failure against the circuit breaker.
      || outcome.ticketProposal !== undefined
      // Fleet Designer W01 (#5651) — same rule again for a design run's ONE
      // job: a run that called `submit_fleet_design` and only then hit
      // `error_max_turns` has produced exactly what it was admitted to
      // produce, and must not be counted a ceiling failure against the
      // agent's circuit breaker (which, per Global Constraints, treats a
      // design run's success as circuit-neutral anyway — see `agentCircuit.ts`).
      || outcome.fleetDesign !== undefined
      // AI patch agent W01 — same rule for a patch run's ONE job.
      || outcome.patchPlan !== undefined
      // Execution plane W04 — same rule for an analysis run's ONE job: a run
      // that called `submit_analysis` and only then hit `error_max_turns` has
      // produced exactly what it was admitted to produce.
      || outcome.analysis !== undefined
      // AI Suggested Fixes W2 — same rule for a research run's ONE job.
      || outcome.research !== undefined
      // Wisp W05b — an assessment that recorded any outcome-tool call.
      || outcome.assessment !== undefined
      || result.summary.trim().length > 0;

    const ceiling = outcome.wallClockExceeded
      ? 'wall_clock_exceeded'
      : outcome.budgetExceeded
        ? 'budget_exceeded'
        : outcome.maxTurnsExceeded
          ? 'max_turns_exceeded'
          : null;
    if (!producedSomething && ceiling) {
      await finishRun(ctx, 'failed', ceiling, result);
      return;
    }

    // Awaiting approval is a REAL terminal-ish state for the run: the agent is
    // done thinking and a human now owns the decision. Release of an approved
    // intent is 3b's machinery, not a continuation of this run.
    //
    // Task A8 (wave P2-4): a plain `intentIds.length > 0` check is no longer
    // sufficient — a triage run's `ticket_autonomy` grant can create intents
    // that are ALREADY decided (`approved`, no human fan-out ever ran) at
    // the moment they're minted. `classifyIntentAwaitingApproval` excludes
    // those (`result.decidedIntentIds`) from the count; every other
    // profile's finalizer only ever links a `pending_approval` id, so
    // `decidedIntentIds` stays empty and this is behaviorally IDENTICAL to
    // the old check for verdict/sweep/narrative/full runs.
    ledgerOutcome = 'completed';
    if (isTroubleshootProfile(run) && troubleshootStoppedByGrant(result.outcome)) {
      await finishRun(ctx, 'failed', 'grant_inactive', result);
      return;
    }
    await finishRun(
      ctx,
      classifyIntentAwaitingApproval(intentIds, result.decidedIntentIds) ? 'awaiting_approval' : 'completed',
      verdictErrorCode ?? sweepErrorCode ?? narrativeErrorCode ?? ticketTriageErrorCode ?? fleetDesignErrorCode
        ?? patchPlanErrorCode ?? researchErrorCode ?? assessmentErrorCode ?? ticketWorkErrorCode,
      result,
    );
  } catch (error) {
    // #9451 — settle the sandbox's MEASURED compute before any terminal
    // transition below: that transition releases an outstanding reservation
    // by settling it at the worst case, and a run attempt settles only once,
    // so finalizing after it would bill the reservation instead of what the
    // sandbox used. Idempotent: the `finally` call is then a no-op, because
    // this nulls `ctx.workspace`.
    await finalizeWorkspaceForRun(ctx, loopOutcome ?? orphanWorkspaceOutcome);
    if (error instanceof AgentRunBlockedError) {
      await terminalizeBlockedRun(ctx, error);
      return;
    }
    const errorCode = error instanceof AgentRunError
      ? error.errorCode
      : error instanceof AgentRunOwnershipError
        ? 'ownership_mismatch'
        : 'run_failed';
    console.error('[aiAgentRunLoop] agent run failed', { runId, errorCode, error });
    // This is the LAST-RESORT terminalization: the runner queue is
    // `attempts: 1` (replaying a crashed run could re-invoke tools that
    // already had real-world effects), so if this throws, the row stays
    // `running` forever and any AI Operator task waiting on it re-arms its
    // poll until its own deadline fires — with nothing anywhere explaining
    // why. `transitionRunStatus` gained a task-outbox insert inside its
    // transaction in #5205 W06 and can now throw where it previously could
    // only return false, so the fallback needs a fallback.
    let moved = false;
    try {
      moved = await transitionRunStatus(runId, 'running', 'failed', {
        errorCode,
        finishedAt: new Date(),
      });
    } catch (terminalError) {
      console.error('[aiAgentRunLoop] could not terminalize a failed run', {
        runId, orgId: run.orgId, errorCode, terminalError,
      });
      captureException(
        terminalError instanceof Error ? terminalError : new Error(String(terminalError)),
      );
    }
    if (moved) {
      await safePublish('ai.agent.run.failed', run.orgId, {
        runId, agentId: run.agentId, errorCode,
      });
    } else {
      // Lost to another writer: a person's stop (#12951) or the reaper. The
      // workspace is settled in `finally`; a reservation with no workspace is
      // settled by the stalled-run reaper. Said, so it is not silent.
      const status = await readRunStatusForStopLogged(runId, 'failed');
      console.warn('[aiAgentRunLoop] a failed run had already left running; not marked failed', {
        runId, orgId: run.orgId, errorCode, status,
      });
    }
  } finally {
    // Fires on every path that got far enough to create a session — the
    // normal finish, the `!moved` early return inside `finishRun`, AND a throw
    // between session creation and `finishRun` (see `cleanupExecutionLedger`'s
    // docstring). A crashed process (SIGKILL) is the one path this cannot
    // cover; `reapStalledAgentRuns` (`runService.ts`) covers that one instead.
    // Execution plane W04 (spec §7 step 6, §5.6). Runs on EVERY path out of
    // a run that built a workspace — normal finish, ceiling, SDK throw, the
    // `!moved` early return inside `finishRun`. A SIGKILLed process is the one
    // path this cannot cover; `jobs/workspaceReaper.ts` (W02) destroys by
    // `provider_ref` for that one.
    await finalizeWorkspaceForRun(ctx, loopOutcome ?? orphanWorkspaceOutcome);
    await cleanupExecutionLedger(ctx, ledgerOutcome);
  }
}


/**
 * Execution plane W04 — destroy the run's sandbox, settle its compute against
 * EVERY billing source, and stamp the run row. Best-effort throughout: a
 * billing failure must never turn a completed analysis into a failed one —
 * but it is never silent either, because an unsettled reservation holds the
 * org's daily compute budget down until midnight.
 *
 * Order is load-bearing: finalize (destroy + usage) → settle → stamp the run
 * row → unregister. Settling before the destroy would bill a sandbox that is
 * still running; unregistering first would let a late tool call create a
 * SECOND sandbox for a run that is over.
 */
async function finalizeWorkspaceForRun(
  ctx: RunContext,
  // The run's in-flight `AgentRunOutcome`. Passed explicitly rather than read
  // off `ctx`: `RunContext` is the loaded, read-only description of the run,
  // and the outcome is the mutable thing the loop is building — the same
  // separation every other finalizer in this file keeps.
  outcome: AgentRunOutcome,
): Promise<void> {
  const workspace = ctx.workspace;
  if (!workspace) return;
  const reservedCents = ctx.run.computeReservedCents ?? 0;
  let cents = 0;
  let usage: SandboxUsage | null = null;
  let estimated = false;
  try {
    usage = await workspace.finalize();
    estimated = workspace.usageEstimated;
    if (!usage) {
      // The ONLY zero case: no sandbox was ever created (the model concluded
      // from datasets alone). `finalize()` returns non-null for every run
      // whose sandbox existed, INCLUDING one that `workspace_cancel` or the
      // compute cap destroyed early — those are the two ordinary endings of
      // an analysis run, and billing them at $0 would be the defect.
      cents = 0;
    } else if (estimated) {
      // Spec §9: usage unavailable ⇒ settle at the RESERVATION, the worst
      // case. Never $0, and never a guess that undercharges.
      cents = reservedCents;
    } else {
      cents = calculateComputeCents(getSandboxBackend().name, usage, WORKSPACE_MEMORY_GB);
    }
  } catch (error) {
    console.error('[aiAgentRunLoop] workspace finalize failed', { runId: ctx.run.id, error });
    captureException(error instanceof Error ? error : new Error(String(error)));
    cents = reservedCents;
    estimated = true;
  } finally {
    // Carried on the outcome so the run-detail DTO can tell a measured charge
    // from a worst-case one. Set before `unregisterWorkspace` so the outcome
    // is complete whichever path `finishRun` took.
    outcome.computeCents = cents;
    outcome.computeUsageEstimated = estimated;
    unregisterWorkspace(ctx.run.id);
    ctx.workspace = null;
  }

  try {
    // EVERY billing source (spec §5.6): a BYOK partner pays Anthropic for
    // tokens, but the microVM is ours. `settleComputeCents` performs the
    // credit deduction itself, and only for `platform`. The source is the
    // one ADMISSION resolved and checked credits for (W03, quorum #4) — read
    // off the run row, so it exists on the throw path too. NULL = a run
    // admitted before W03: the previous fail-safe.
    const billingSource: AiBillingSource = ctx.run.fundingSource ?? 'platform';
    await settleComputeCents(ctx.run.orgId, ctx.run.id, cents, billingSource);
    // Stamp the measured provider numbers beside the cents the settle wrote.
    await inSystemDbContext(() => db
      .update(aiAgentRuns)
      .set({ computeCpuMs: usage?.cpuMs ?? 0, computeWallMs: usage?.wallMs ?? 0 })
      .where(eq(aiAgentRuns.id, ctx.run.id)));
  } catch (error) {
    console.error('[aiAgentRunLoop] compute settlement failed; reservation may be held', {
      runId: ctx.run.id, cents, error,
    });
    captureException(error instanceof Error ? error : new Error(String(error)));
  }
}

const TERMINAL_EVENT = {
  completed: 'ai.agent.run.completed',
  awaiting_approval: 'ai.agent.run.awaiting_approval',
  failed: 'ai.agent.run.failed',
} as const;

/**
 * Act-execution op evidence (Task 6, P2-5, #4192) — one `executed`/`failed`
 * row per executed action carrying an `actOpKey`, keyed by the action's
 * INDEX in `executedActions` (`actEvidenceSourceId`, Deviation #4:
 * `executionId` falls back to the literal `'(inline)'` when the execution-
 * ledger write itself failed, so it is not unique within a run — the index
 * is). The ONLY caller is `finishRun`, after its terminal CAS already won,
 * so this runs at most once per winning executor. Unconditional on `status`/
 * `watches` on purpose: an action can genuinely execute before a run later
 * fails for an unrelated reason, and that execution still earns evidence.
 *
 * `watchId === null` means no watch will EVER verify this run — either
 * `scheduleFixWatch` was never even attempted (`watches` false, or `status`
 * not `'completed'`: exactly the runs the extensive comments above document
 * as executing nothing, so this is a no-op for them in practice) or it WAS
 * attempted and came back null (an ineligible run, or a genuinely failed
 * `createFixWatchRow` — see `scheduleFixWatch`'s own header for why null
 * means exactly that and nothing else after Task 5). Either way, every
 * `executed` action whose own verification did NOT fail is credited an
 * immediate `verified` row on the SAME source id, since no later watch
 * verdict will ever supply one. A non-null `watchId` means a watch row
 * exists and `checkFixWatchPhase2` (fixWatch.ts) will supply
 * `verified`/`recurred` later — this function credits nothing extra in
 * that case.
 *
 * Best-effort and non-fatal, like every other post-CAS side effect in this
 * function (`deliverRunFinishedNotifications` above): a ledger write
 * failure must never retroactively change how this run's terminal outcome
 * is reported.
 */
async function recordActExecutionEvidence(
  run: RunRow,
  executedActions: OutcomeExecutedAction[],
  watchId: string | null,
): Promise<void> {
  const rows: OpEvidenceInsert[] = [];
  const occurredAt = new Date();
  const pushRow = (opKey: string, sourceId: string, metric: 'executed' | 'failed' | 'verified') => {
    rows.push({
      orgId: run.orgId,
      agentId: run.agentId,
      namespace: 'act_op',
      opKey,
      ruleId: null,
      sourceKind: 'act_execution',
      sourceId,
      metric,
      runId: run.id,
      occurredAt,
    });
  };

  for (const [index, action] of executedActions.entries()) {
    if (!action.actOpKey) continue;

    // Plan line 84 (C4 amendment) defines `executed` and `failed` as TWO
    // INDEPENDENT rules, not an if/else — the UNIQUE constraint is
    // `(source_kind, source_id, metric)`, so the same sourceId can legally
    // carry both metrics. `executed` = "attempted AND the executor reported
    // success" (`execution === 'succeeded'`), full stop. `failed` = an
    // ATTEMPTED failure: the dispatch itself failed, OR it dispatched but
    // never resolved cleanly (`timeout`/`unknown` — `isFixWatchEligible`,
    // fixWatch.ts, already documents these as "not clean"), OR it dispatched
    // successfully but its own verification failed (the disk-cleanup shape:
    // the command ran, but the check that grades it failed). A dispatch that
    // succeeded AND whose verification failed therefore earns BOTH rows —
    // the executor did its job; the outcome was still bad.
    const isExecuted = action.execution === 'succeeded';
    const isFailedAttempt =
      action.execution === 'failed' ||
      action.execution === 'timeout' ||
      action.execution === 'unknown' ||
      action.verification === 'failed';
    if (!isExecuted && !isFailedAttempt) continue;

    const sourceId = actEvidenceSourceId(run.id, index);
    if (isExecuted) pushRow(action.actOpKey, sourceId, 'executed');
    if (isFailedAttempt) pushRow(action.actOpKey, sourceId, 'failed');

    // No watch will ever verify this run, so a successfully-dispatched
    // action is credited immediately — UNLESS its own inline verification
    // already failed, in which case it must never be credited `verified`
    // even though the dispatch itself succeeded (it also just earned a
    // `failed` row above).
    if (isExecuted && watchId === null && action.verification !== 'failed') {
      pushRow(action.actOpKey, sourceId, 'verified');
    }
  }
  if (rows.length === 0) return;

  try {
    await inSystemDbContext(() => insertOpEvidence(rows));
  } catch (error) {
    console.error('[aiAgentRunLoop] failed to write act-execution op evidence (non-fatal)', {
      runId: run.id, error,
    });
  }
}

/**
 * #12951 — the loop's last word on a run a person stopped. The stop already
 * wrote `cancelled`, the reason and `finished_at`; this adds what the run spent
 * and did (`recordStoppedRunSpend` is guarded on `cancelled`), so the cost
 * counts toward the agent's daily budget and its profile's share. Actions that
 * really executed before the stop still earn their act evidence; the stop
 * itself is not evidence and not a circuit failure (`cancelled` is neutral).
 * No notification, fix-watch, finalizer or completion event. Never throws.
 */
async function recordStoppedRun(ctx: RunContext, result: LoopResult): Promise<void> {
  await settleStoppedRunCompute(ctx, result.outcome);
  let recorded = false;
  try {
    recorded = await recordStoppedRunSpend(ctx.run.id, {
      summary: result.summary || null,
      outcome: result.outcome as unknown as Record<string, unknown>,
      intentIds: result.intentIds,
      turnCount: result.turnCount,
      costCents: result.costCents,
    });
  } catch (error) {
    console.error('[aiAgentRunLoop] could not record a stopped run\'s spend', { runId: ctx.run.id, error });
    captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
      op: 'aiAgents.recordStoppedRun', runId: ctx.run.id,
    });
  }
  if (recorded) {
    console.info('[aiAgentRunLoop] run stopped before it finished', {
      runId: ctx.run.id, orgId: ctx.run.orgId, costCents: result.costCents, turnCount: result.turnCount,
    });
    await recordActExecutionEvidence(ctx.run, result.outcome.executedActions, null);
    return;
  }
  // Not a person's stop after all (the reaper failed the row, or another
  // executor owns it), or the write failed above: this run's spend is not on
  // its row. Said loudly, with the status that won.
  const status = await readRunStatusForStopLogged(ctx.run.id, 'record_stopped');
  console.warn('[aiAgentRunLoop] a stopped run\'s spend was not recorded on its row', {
    runId: ctx.run.id, orgId: ctx.run.orgId, status, costCents: result.costCents, turnCount: result.turnCount,
  });
}

/**
 * #12951 — the run row's status where a stop decides what happens next. One
 * retry; a read that still fails is reported (not swallowed) and answers
 * null, which every caller treats as "not stopped".
 */
async function readRunStatusForStopLogged(runId: string, where: string): Promise<AiAgentRunStatus | null> {
  try {
    return await readRunStatusForStop(runId);
  } catch {
    try {
      return await readRunStatusForStop(runId);
    } catch (error) {
      console.error('[aiAgentRunLoop] could not read the run\'s status for a stop check', { runId, where, error });
      captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
        op: 'aiAgents.runStopStatusRead', runId, where,
      });
      return null;
    }
  }
}

/**
 * #12951 — a person's stop of a running run leaves its compute reservation to
 * this loop (`leaveComputeReservation` in runStop.ts). `finalizeWorkspaceForRun`
 * settles it at the measured sandbox usage whenever the run had a workspace
 * (and stamps `outcome.computeCents`); a reservation with no workspace behind
 * it is released here exactly as the terminal transition would have released
 * it. `settleComputeCents` settles a run at most once.
 */
async function settleStoppedRunCompute(ctx: RunContext, outcome: AgentRunOutcome): Promise<void> {
  const reservedCents = ctx.run.computeReservedCents ?? 0;
  if (reservedCents <= 0 || outcome.computeCents !== undefined) return;
  try {
    await settleComputeCents(ctx.run.orgId, ctx.run.id, reservedCents, ctx.run.fundingSource ?? 'platform');
  } catch (error) {
    console.error('[aiAgentRunLoop] could not release a stopped run\'s compute reservation', { runId: ctx.run.id, error });
    captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
      op: 'aiAgents.settleStoppedRunCompute', runId: ctx.run.id,
    });
  }
}

/** W07: `trigger_ref.wisp.reason.kind === 'check_in'` (a run check-in's assessment). */
function isCheckInRunRef(triggerRef: unknown): boolean {
  const wisp = (triggerRef as { wisp?: { reason?: { kind?: unknown } } } | null | undefined)?.wisp;
  return wisp?.reason?.kind === 'check_in';
}

async function finishRun(
  ctx: RunContext,
  status: keyof typeof TERMINAL_EVENT,
  errorCode: string | null,
  result: LoopResult,
): Promise<void> {
  const moved = await transitionRunStatus(ctx.run.id, 'running', status, {
    summary: result.summary || null,
    outcome: result.outcome as unknown as Record<string, unknown>,
    intentIds: result.intentIds,
    turnCount: result.turnCount,
    costCents: result.costCents,
    ...(errorCode ? { errorCode } : {}),
    finishedAt: new Date(),
  });
  if (!moved) {
    // A person stopped the run (#12951) after the loop's last check, or a
    // second executor / the stalled-run reaper got there first. A stopped
    // run still records what it spent; otherwise do not keep writing to it.
    const now = await readRunStatusForStopLogged(ctx.run.id, 'finish_lost');
    if (now === 'cancelled') {
      await recordStoppedRun(ctx, result);
      return;
    }
    console.warn('[aiAgentRunLoop] run left `running` before it could be finished', {
      runId: ctx.run.id, status, now,
    });
    return;
  }

  await safePublish(TERMINAL_EVENT[status], ctx.run.orgId, {
    runId: ctx.run.id,
    agentId: ctx.run.agentId,
    deviceId: ctx.run.deviceId,
    intentIds: result.intentIds,
    costCents: result.costCents,
    ...(errorCode ? { errorCode } : {}),
  });

  // Wisp delegation W2 (#11085): a device_troubleshooting run reports back
  // into the Wisp thread it was handed off from — after the final status is
  // committed (the post reads it), and never allowed to change it. A failure
  // is reported here; the grant reconciler re-sweeps any run left without its
  // post, and the post's dedupe key keeps that to exactly one. Lazy: the
  // notify graph stays off every other profile's import path.
  if (isTroubleshootProfile(ctx.run)) {
    try {
      const { postSpecialistResult } = await import('../wisp/specialistResult');
      await runOutsideDbContext(() => postSpecialistResult(ctx.run.id));
    } catch (error) {
      console.error('[aiAgentRunLoop] specialist post-back failed — the grant reconciler re-sweeps it', {
        runId: ctx.run.id, error,
      });
      captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
        op: 'wisp.specialistResult.finishRun', runId: ctx.run.id,
      });
    }
  }

  // AI-run helpdesk loop W04 (#4176): a ticket_work run writes its private
  // findings note on the ticket — after the final status is committed, for
  // every status finishRun writes (a run that ended without findings gets a
  // fixed note saying so), and never allowed to change it. Admission is
  // re-checked first; a refusal writes a fixed withheld note instead. Lazy,
  // like the posts above. Limit: a run the stall reaper fails, or one a person
  // stops, does not pass through here and gets no findings note.
  // Then the result note, for cards that all settled while the run was still
  // going (their own final-step events found it in progress).
  if (isTicketWorkProfile(ctx.run)) {
    try {
      const { logTicketWorkNoteSkip, postTicketWorkFindingsNote, postTicketWorkResultNoteForRun } = await import('./ticketWorkNotes');
      const runId = ctx.run.id;
      logTicketWorkNoteSkip('findings', { runId }, await runOutsideDbContext(() => postTicketWorkFindingsNote(runId)));
      logTicketWorkNoteSkip('result', { runId }, await runOutsideDbContext(() => postTicketWorkResultNoteForRun(runId)));
    } catch (error) {
      console.error('[aiAgentRunLoop] ticket_work note failed', { runId: ctx.run.id, error });
      captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
        op: 'aiAgents.ticketWorkNotes.finish', runId: ctx.run.id,
      });
    }
  }

  // #11965: a step decided and run while this run was still going has no
  // later event to settle the run on, so check once now that it is parked.
  // A no-op while any step is open; never allowed to change the park, and a
  // failure is left to the grant reconciler's sweep.
  if (status === 'awaiting_approval' && isTroubleshootProfile(ctx.run)) {
    try {
      const { settleApprovalParkedRun } = await import('./runApprovalSettlement');
      await runOutsideDbContext(() => settleApprovalParkedRun(ctx.run.id));
    } catch (error) {
      console.error('[aiAgentRunLoop] settling a just-parked run failed — the grant reconciler re-sweeps it', {
        runId: ctx.run.id, error,
      });
      captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
        op: 'aiAgents.approvalSettlement.finishRun', runId: ctx.run.id,
      });
    }
  }

  // W07 (#11496): a run check-in's assessment posts its result to the
  // thread — after the final status is committed (the post reads it), and
  // never allowed to change it. The tick's reconcile re-sweeps a missed post;
  // the check-in's dedupe key keeps that to one. Lazy, like the posts above,
  // and gated on the reason so no other assessment pays a lookup.
  if (ctx.run.profile === 'assessment' && isCheckInRunRef(ctx.run.triggerRef)) {
    try {
      const { postCheckInRunResult } = await import('../wisp/checkInRuns');
      await runOutsideDbContext(() => postCheckInRunResult(ctx.run.id));
    } catch (error) {
      console.error('[aiAgentRunLoop] check-in result post failed — the wake tick re-sweeps it', {
        runId: ctx.run.id, error,
      });
      captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
        op: 'wisp.checkInRuns.finishRun', runId: ctx.run.id,
      });
    }
  }

  // #10402: this assessment may be the one that settles its grant's onboarding
  // batch — after the final status is committed (the post counts it), and never
  // allowed to change it. The grant reconciler re-sweeps a missed post; the
  // dedupe key keeps that to exactly one. Lazy, like the specialist post above.
  if (ctx.run.profile === 'assessment' && ctx.run.grantId) {
    try {
      const { postFirstLookIfDone } = await import('../wisp/firstLook');
      const grantId = ctx.run.grantId;
      await runOutsideDbContext(() => postFirstLookIfDone(grantId));
    } catch (error) {
      console.error('[aiAgentRunLoop] first-look post failed — the grant reconciler re-sweeps it', {
        runId: ctx.run.id, error,
      });
      captureException(error instanceof Error ? error : new Error(String(error)), undefined, {
        op: 'wisp.firstLook.finishRun', runId: ctx.run.id,
      });
    }
  }

  // Ledger cleanup happens in `executeAgentRun`'s `finally`, not here — this
  // function is skipped entirely on the `!moved` branch above (another
  // executor or `reapStalledAgentRuns` already owns this run), which is
  // exactly the case the ledger cleanup exists for. See the note there.

  // `deliverRunFinishedNotifications` re-reads the run row it just committed
  // above (Task 6, #3826) rather than taking `status`/`result` in-process —
  // see runFinishedNotify.ts's header for why the retry worker needs the
  // SAME by-id entry point. A failure here must never redefine the run's
  // terminal status, so it's caught here and durably retried instead of
  // left to just fail silently as the old inline version did.
  //
  // Review fix (wave P2-1 fix round 1): a verdict run is skipped entirely —
  // its "finished" surface is the alert badge/classification, not a run
  // notification a technician has to act on, and `scheduleFixWatch` just
  // below is act-lane only (a verdict run never executes anything to watch
  // for regression). Both are best-effort/failure-tolerant machinery built
  // for `full`-profile runs; there is nothing here for a verdict run to skip
  // INTO a gap — this is a deliberate no-op, not a missing feature.
  //
  // Wave P2-2 (task 6) SPLIT the two: a SWEEP run does notify. Nobody is
  // watching a 06:00 cron occurrence, and unlike a verdict it leaves no
  // badge on an alert row a technician was already looking at — the
  // run-finished notification IS the surface for it. It still schedules no
  // fix-watch: a sweep executes nothing, so there is no fix whose
  // regression could be watched for.
  //
  // Wave P2-3 (task 6): a NARRATIVE run lands on the same side of both splits
  // as a sweep, for the same two reasons — nobody is watching a Monday 07:00
  // occurrence and it leaves no badge on a row someone was already looking
  // at (so it notifies), and it executes nothing (so there is no fix to
  // watch). Task A7 re-points the notification's title/link at the stored
  // report artifact; the DECISION to notify at all is this line.
  //
  // Wave P2-4 (task A6): `notifies` is left as-is here — a triage run is not
  // excluded (only `verdict` is), so it already falls on the "does notify"
  // side; what that notification actually SAYS for a triage run is task A9's
  // job in `runFinishedNotify.ts`, not this line. `watches` DOES gain the
  // triage exclusion: a triage run's tool floor is empty
  // (`TRIAGE_TOOL_ALLOWLIST`), so — exactly like sweep and narrative — it
  // executes nothing, and there is no fix whose regression `scheduleFixWatch`
  // could watch for.
  // AI Suggested Fixes W2: a research run has no recipients (its agent is
  // system-provisioned) and its result is the suggestion rows, so it neither
  // notifies nor watches.
  // Wisp W05b: an assessment runs on every wake-up and talks to its person
  // only through nudges (spec §7.4 discipline) — never a run-finished notice.
  // #11084: the built-in troubleshoot agent has no recipients; the run card (and
  // W2's thread post) is how a device_troubleshooting run reports.
  // AI-run helpdesk loop W04 (#4176): a ticket_work run reports through its
  // ticket notes and its cards, the same as troubleshoot.
  const notifies = !isVerdictProfile(ctx.run) && !isResearchProfile(ctx.run) && !isAssessmentProfile(ctx.run)
    && !isTroubleshootProfile(ctx.run) && !isTicketWorkProfile(ctx.run);
  // Fleet Designer W01 (#5651): `watches` gains the design exclusion, same
  // reasoning as sweep/narrative/triage — a design run executes nothing (its
  // tool floor is read-only and `designLimits` pins `maxActionsPerRun: 0`),
  // so there is no fix whose regression `scheduleFixWatch` could watch for.
  // `notifies` is unaffected: a design run is not excluded (only `verdict`
  // is), so it already falls on the "does notify" side.
  const watches = !isVerdictProfile(ctx.run) && !isSweepProfile(ctx.run) && !isNarrativeProfile(ctx.run)
    && !isTriageProfile(ctx.run) && !isDesignProfile(ctx.run)
    // AI patch agent W01: a patch run executes nothing, so there is no fix
    // whose regression a fix-watch could watch for.
    && !isPatchProfile(ctx.run)
    && !isResearchProfile(ctx.run)
    // Wisp W05b: an assessment executes nothing either.
    && !isAssessmentProfile(ctx.run);

  if (notifies) {
    try {
      await deliverRunFinishedNotifications(ctx.run.id);
    } catch (error) {
      console.error('[aiAgentRunLoop] failed to notify run recipients — enqueuing durable retry', {
        runId: ctx.run.id, error,
      });
      await enqueueAgentNotifyRetry(ctx.run.id);
    }
  }

  // Fix-held watch scheduling (wave 6 PR 2, Task 3, #3828) — best-effort and
  // deliberately never affects this run's own status: `scheduleFixWatch`
  // swallows every failure internally (see its header). Only a clean
  // `completed` finish is eligible at all (`awaiting_approval`/`failed` never
  // are — `isFixWatchEligible` would reject them anyway via `modeAtStart`/
  // `verification`, but gating on `status` here avoids the query entirely on
  // the common non-completed paths).
  let watchId: string | null = null;
  if (watches && status === 'completed') {
    watchId = await scheduleFixWatch(
      { id: ctx.run.id, orgId: ctx.run.orgId, agentId: ctx.run.agentId, alertId: ctx.run.alertId, modeAtStart: ctx.run.modeAtStart },
      result.outcome,
    );
  }

  // Act-execution op evidence (Task 6, P2-5, #4192) — see
  // `recordActExecutionEvidence`'s own header for why this is unconditional
  // on `watches`/`status` rather than nested inside the block above.
  await recordActExecutionEvidence(ctx.run, result.outcome.executedActions, watchId);
}

/**
 * Best-effort execution-ledger cleanup, called from `executeAgentRun`'s
 * `finally` so it fires on EVERY path out of a run that got as far as
 * creating a session — not just the happy in-process finish. Covers:
 *  - `finishRun`'s `!moved` branch (another executor, or `reapStalledAgentRuns`,
 *    already transitioned this run out of `running`);
 *  - a throw between session creation and `finishRun` (e.g. `createBreezeMcpServer`
 *    or `transitionRunStatus` itself throwing), caught by `executeAgentRun`'s
 *    own catch block;
 *  - the normal path, where `finishRun` already committed the terminal status.
 *
 * `outcome` only distinguishes 'completed'/'failed' for `closeAgentRunSession`'s
 * log line — the same two-way collapse `finishRun` used to do inline
 * (`awaiting_approval` reads as 'completed': the agent is done thinking either
 * way, a human owning the follow-up is not the session continuing).
 */
async function cleanupExecutionLedger(
  ctx: RunContext,
  outcome: 'completed' | 'failed',
): Promise<void> {
  if (!ctx.sessionId) return;
  const sessionId = ctx.sessionId;
  try {
    const hungCount = await reconcileHungExecutions(sessionId);
    if (hungCount > 0) {
      console.warn('[aiAgentRunLoop] reconciled tool executions left in-flight at run finish', {
        runId: ctx.run.id, sessionId, hungCount,
      });
    }
  } catch (error) {
    console.error('[aiAgentRunLoop] failed to reconcile hung executions (non-fatal)', {
      runId: ctx.run.id, sessionId, error,
    });
  }
  try {
    await closeAgentRunSession(sessionId, outcome);
  } catch (error) {
    console.error('[aiAgentRunLoop] failed to close the execution-ledger session (non-fatal)', {
      runId: ctx.run.id, sessionId, error,
    });
  }
}

/**
 * How long a run may reuse one resolution of its agent's CURRENT policy.
 *
 * The contract this bound buys: staleness can only ever DELAY a narrowing, by
 * at most this long, and never let a widening take effect — the run is matched
 * against its own immutable snapshot as well as the current policy. That is
 * what makes it safe not to pay `resolveEffectiveAgentSystem` (four queries
 * and a system transaction) on every tool call.
 */
const RESOURCE_SCOPE_RECHECK_TTL_MS = 5_000;

/** Overridable ONLY so the TTL boundary is testable without global fake timers. */
let resourceScopeRecheckClock: () => number = () => Date.now();
export function __setResourceScopeRecheckClockForTests(clock: (() => number) | null): void {
  resourceScopeRecheckClock = clock ?? (() => Date.now());
}

/** TEST ONLY — real-Postgres suites drive the context load directly (fixMemoryTxSafety). */
export const __loadRunContextForTests = (runId: string) => loadRunContext(runId);

type CurrentPolicyReader = () => Promise<ResolvedAgent | null>;

/**
 * A per-run, TTL-bounded reader for the agent's current effective policy.
 * Seeded with the resolution `isStoppedBeforeStart` already paid for, so the
 * start gate resolves once rather than twice.
 *
 * Errors are NOT cached: a failed resolution reports `null`, every caller
 * fails closed on it, and the next call retries.
 */
function createCurrentPolicyReader(ctx: RunContext, seed: ResolvedAgent | null): CurrentPolicyReader {
  let cached: ResolvedAgent | null = seed;
  let cachedAt = resourceScopeRecheckClock();
  return async () => {
    const now = resourceScopeRecheckClock();
    if (cached && now - cachedAt < RESOURCE_SCOPE_RECHECK_TTL_MS) return cached;
    cached = await resolveEffectiveAgentSystem(ctx.run.orgId, ctx.agent.kind)
      .catch((error: unknown) => {
        console.error('[aiAgentRunLoop] could not re-resolve the effective policy for scope recheck', {
          runId: ctx.run.id, orgId: ctx.run.orgId, error,
        });
        return null;
      });
    cachedAt = now;
    return cached;
  };
}

/**
 * Recheck the run's RESOURCE SCOPE — admission scope AND live scope — because a
 * policy edit may NARROW a run's scope mid-run, never widen it (the snapshot
 * half is what makes a widening edit unreachable).
 *
 * Deliberately NOT a second kill switch. `enabled`, `mode` and agent identity
 * belong to `isStoppedBeforeStart`, which decides only WHETHER to start;
 * rechecking them here would break the invariant that the loop runs on the
 * run's immutable snapshot, hard-denying the next tool call of a remediation
 * already in flight because someone flipped the agent to shadow. A `null`
 * current policy means the scope could not be VERIFIED, not that the agent is
 * disabled — fail closed either way.
 *
 * Three-valued on purpose (#6096 D3): `true` in scope, `false` a CLEAN scope
 * mismatch (the run's device is outside the scope), `null` the scope could not
 * be VERIFIED (a failed policy resolution or a throw). Both non-true results
 * fail closed; the start gate reports them under different error codes so a
 * misconfigured filter is never mistaken for a broken database.
 *
 * Scope does NOT fence which tools may be called — it bounds which DEVICE they
 * may touch, and the run's exact-device allowlist (`agentAuthContext`) carries
 * that boundary into every device-keyed tool. `toolName` is for logging only.
 */
async function isRunResourceScopeCurrent(
  ctx: RunContext,
  readCurrentPolicy: CurrentPolicyReader,
  toolName?: string,
): Promise<boolean | null> {
  const snapshotTriggers = ctx.run.policySnapshot.effective.triggers;
  try {
    const current = await readCurrentPolicy();
    if (!current) return null;
    const scoped = hasAgentResourceScope(snapshotTriggers)
      || hasAgentResourceScope(current.effective.triggers);
    // An unscoped run pays nothing beyond the (cached) read above: no device
    // lookups.
    if (!scoped) return true;
    return await agentRunMatchesResourceScope(
      snapshotTriggers, ctx.run.orgId, ctx.run.deviceId, ctx.device?.siteId ?? null,
    ) && await agentRunMatchesResourceScope(
      current.effective.triggers, ctx.run.orgId, ctx.run.deviceId, ctx.device?.siteId ?? null,
    );
  } catch (error) {
    console.error('[aiAgentRunLoop] resource scope recheck failed', {
      runId: ctx.run.id, toolName, error,
    });
    return null;
  }
}

/**
 * Kill switch + current effective policy. Returns `{ stopped, current }`:
 * `stopped: true` means "do not start", and `current` is the resolution the
 * caller reuses for the resource-scope gate (`null` when it could not be
 * resolved, which is always also `stopped`).
 *
 * `agentId` is not decoration. `resolveEffectiveAgentSystem` re-resolves by
 * (org, kind) and always reports the CURRENT partner baseline, so without this
 * comparison the gate could clear a run using a DIFFERENT agent's live policy:
 * disable agent A (the intended "stop it now"), create replacement B of the
 * same kind, and A's queued run sails through the gate and executes minutes
 * later under A's snapshot and A's wider allowlist. Identity has to match for
 * "still enabled" to mean anything.
 *
 * An org OVERRIDE does not trip this: the resolver reports the baseline id
 * either way, so org-level policy edits still reach the enabled/mode check. Resource
 * restrictions are separately revalidated before execution and every tool call.
 */
async function isStoppedBeforeStart(
  orgId: string,
  kind: AiAgentKind,
  agentId: string,
): Promise<{ stopped: boolean; current: ResolvedAgent | null }> {
  if (!envFlag('BREEZE_AI_AGENTS_ENABLED', false)) return { stopped: true, current: null };

  // Wave 5A Task 2 (#3827): refresh the DB kill-state cache here, at
  // admission, so the run's whole tool-dispatch loop — which reads the
  // cached snapshot synchronously through `checkAgentGuardrails` — starts
  // from state at most 5s stale (`aiKillState.ts`'s own staleness-bound
  // note). Gate admission on it directly too, matching this function's own
  // "kill switch" doc comment and the env-flag check immediately above:
  // belt-and-suspenders with the guardrail's per-dispatch check, not a
  // replacement for it.
  const killState = await readAiKillState();
  if (killState.killed) {
    console.warn('[aiAgentRunLoop] AI kill switch is engaged — refusing to start', {
      orgId, kind, agentId, epoch: killState.epoch,
    });
    return { stopped: true, current: null };
  }

  try {
    // Returned to the caller so the resource-scope recheck can reuse it rather
    // than resolving the same policy a second time in the same gate.
    const current = await resolveEffectiveAgentSystem(orgId, kind);
    if (!current) return { stopped: true, current: null };
    if (current.agentId !== agentId) {
      console.warn('[aiAgentRunLoop] the run\'s agent is no longer the effective agent', {
        orgId, kind, runAgentId: agentId, currentAgentId: current.agentId,
      });
      return { stopped: true, current };
    }
    return {
      stopped: !current.effective.enabled || current.effective.mode === 'off',
      current,
    };
  } catch (error) {
    console.error('[aiAgentRunLoop] could not re-resolve the effective policy', { orgId, kind, error });
    return { stopped: true, current: null };
  }
}


/** Derive cause from the run, never from model tool arguments. */
function executedActionTrigger(run: {
  triggerKind?: OutcomeExecutedAction['triggerKind'];
  alertId?: string | null;
  scheduleId?: string | null;
  ticketId?: string | null;
}): Pick<OutcomeExecutedAction, 'triggerKind' | 'triggerRefId'> {
  const refId = run.triggerKind === 'alert' ? run.alertId
    : run.triggerKind === 'schedule' ? run.scheduleId
    : run.triggerKind === 'ticket' ? run.ticketId : null;
  return { triggerKind: run.triggerKind, ...(refId ? { triggerRefId: refId } : {}) };
}
