/**
 * Execution plane W04 (cross-wave reconciliation R1) — the single entry point
 * W05's chat tool calls to launch an `analysis` run.
 *
 * It is a THIN wrapper, on purpose. `createAndEnqueueAgentRun` remains the
 * one admission function in the system — every gate, counter, advisory lock
 * and reservation lives there and is shared with the other six profiles. All
 * this adds is (a) a pre-check that every staged handle actually resolves in
 * the caller's org, and (b) a TOTAL translation from `AgentRunSkipReason`
 * onto a small refusal union W05 renders.
 *
 * WHY THE TRANSLATION EXISTS. `AgentRunSkipReason` is a shared union that
 * grows whenever any profile does — it already carries verdict, sweep,
 * narrative, triage, design and patch pairs W05 has no copy for. Exposing it
 * to a chat surface would make every future wave a W05 change. The map below
 * is declared `satisfies Record<AgentRunSkipReason, AnalysisAdmissionRefusal>`,
 * so adding a reason without deciding what a technician should be told is a
 * COMPILE ERROR here, not a blank toast in production.
 */
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { resolveArtifact } from '../artifacts/artifactService';
import { isChainStageableArtifact } from './analysisContinuation';
import type { ChainHandleDrop } from './analysisProfile';
import { verifiedAnalysisSiteId } from './analysisRunSite';
import type { AiAgentRunStagedInputs, AiRunExportGrants, AnalysisScopeKind } from '../../db/schema/aiAgents';
import {
  createAndEnqueueAgentRun,
  GrantDepthExceededError,
  type AgentRunSkipReason,
  type CreateAgentRunInput,
} from './runService';

/**
 * What a technician can be told. Deliberately smaller than the skip union and
 * deliberately not a superset of it: several distinct internal reasons
 * collapse onto one message because the technician's next action is the same.
 *
 * `device_not_in_org` is carried SEPARATELY from `too_many_input_devices`
 * even though both are about the device selection — the first means "that is
 * not your device" and the second "you picked too many of yours", and a
 * surface that showed one for the other would either leak a tenancy signal or
 * send the technician looking for a permissions problem that is not there.
 * W05 MUST render `device_not_in_org`; it is not in the original R1 list.
 */
export type AnalysisAdmissionRefusal =
  | 'analysis_not_available'
  | 'external_processing_disabled'
  | 'workspace_capability_missing'
  | 'analysis_region_unavailable'
  | 'compute_budget_exceeded'
  | 'org_budget_exceeded'
  | 'max_concurrent_analysis_runs'
  | 'analysis_rate'
  | 'too_many_input_devices'
  | 'device_not_in_org'
  // Wisp analysis sessions W02 — the site/org frame admission resolved is too
  // large, names a site the org or the grant does not reach, or is empty. Each
  // has its own technician sentence (`wisp/specialistRefusalMessages.ts`).
  | 'frame_too_large'
  | 'site_not_in_scope'
  | 'frame_empty'
  // Wisp analysis sessions W03 — a continuation whose prior no longer matches
  // the lineage the launcher derived, and the two chain bounds. Each has its
  // own technician sentence; the launcher reports the first as
  // `continuation_refused`, the chain bounds as `admission_skipped`.
  | 'analysis_continuation_not_found'
  | 'analysis_chain_too_long'
  | 'analysis_chain_budget_exceeded'
  | 'artifact_forbidden'
  | 'enqueue_failed'
  // AI model registry W03: the agents' AI model is unusable here right now.
  | 'model_unavailable'
  // Wisp W07: the delegation grant refused the admission (inactive, the org
  // outside its ceiling, or the depth-one guard). Only the Wisp coordinator
  // passes a grant, so a chat technician never sees it.
  | 'grant_refused';

export interface AdmitAnalysisRunInput {
  orgId: string;
  requestedByUserId: string;
  /**
   * The CHAT session the technician launched from, or null. Also written as
   * `trigger_ref.originSessionId`: next-turn delivery matches that key exactly
   * (`wisp/specialistResultsTurn.ts`), and `read_artifact`'s analysis-output
   * arm requires it to be set (a chat-launched run, not one the coordinator
   * admitted on the run/approval paths, which have no live chat).
   */
  sessionId: string | null;
  goal: string;
  /** Wisp analysis sessions W02: what the run covers. Admission expands `site` / `org`. */
  scope: AnalysisScopeKind;
  deviceIds: string[];
  siteId: string | null;
  stagedHandles: string[];
  dedupeKey: string;
  /**
   * Wisp W07 — TRUSTED INTERNAL INPUT: the coordinator's analysis launcher
   * forwards the grant pin (and the requesting assessment run) unchanged.
   * Never set from a request body.
   */
  grant?: CreateAgentRunInput['grant'];
  /**
   * Wisp analysis sessions W02 — TRUSTED INTERNAL INPUT, same posture as
   * `grant`: the datasets and sensitive gates the coordinator's analysis
   * launcher evaluated against the live grant ceiling. Frozen verbatim at
   * admission. Never set from a request body.
   */
  exportGrants?: AiRunExportGrants;
  /**
   * Wisp analysis sessions W03 — TRUSTED INTERNAL INPUT, same posture as
   * `grant`: the launcher validated `fromRunId` under the live grant, derived
   * the chain root and this run's depth, rendered the fenced seed, and lists
   * the inherited handles it did not carry forward. Written as
   * `trigger_ref.continuation = { fromRunId, seed, dropped }`; the lineage is
   * re-validated and bounded by admission. Never set from a request body.
   */
  continuation?: {
    fromRunId: string;
    chainRootRunId: string;
    chainDepth: number;
    seed: string;
    dropped: ChainHandleDrop[];
  };
}

export type AdmitAnalysisRunResult =
  | {
    created: true;
    runId: string;
    status: string;
    /**
     * Wisp analysis sessions W06 — what admission froze: the resolved device
     * scope (absent only on a run admitted without one) and the chain depth.
     * The launcher tells the chat model both in its launch message.
     */
    scope?: NonNullable<AiAgentRunStagedInputs['scope']> | null;
    chainDepth?: number;
  }
  | { created: false; refusal: AnalysisAdmissionRefusal; detail?: string };

/**
 * TOTAL over `AgentRunSkipReason`. Exported so its own suite can assert the
 * runtime object matches the type-level `satisfies`.
 *
 * The collapses, and why each is the right thing to say:
 *   - every "there is no agent / it is off / the trigger did not match" reason
 *     becomes `analysis_not_available`: from the technician's side the feature
 *     is simply not available here, and naming the internal state would be
 *     both meaningless and a configuration disclosure.
 *   - `workspace_unavailable` (breaker open) also becomes
 *     `analysis_not_available` — W05's union has no provider-outage member, and
 *     the `detail` below carries the "try again shortly" nuance.
 *   - `cooldown` / `max_runs_per_hour` / `duplicate` become `analysis_rate`:
 *     all three mean "wait, then retry", which is the only action available.
 *   - both token-budget reasons become `org_budget_exceeded`; the COMPUTE ones
 *     stay separate as `compute_budget_exceeded`, because the thing to raise
 *     is a different setting.
 */
export const SKIP_REASON_REFUSALS = {
  kill_switch_off: 'analysis_not_available',
  no_effective_agent: 'analysis_not_available',
  agent_disabled: 'analysis_not_available',
  mode_off: 'analysis_not_available',
  circuit_open: 'analysis_not_available',
  trigger_filter_mismatch: 'analysis_not_available',
  maintenance_window: 'analysis_not_available',
  ownership_mismatch: 'analysis_not_available',
  cooldown: 'analysis_rate',
  duplicate: 'analysis_rate',
  max_runs_per_hour: 'analysis_rate',
  max_concurrent_runs: 'max_concurrent_analysis_runs',
  org_budget_exceeded: 'org_budget_exceeded',
  agent_daily_budget_exceeded: 'org_budget_exceeded',
  // #12950 — analysis is not a capped share, so this is unreachable here;
  // a spend refusal all the same.
  agent_profile_daily_budget_exceeded: 'org_budget_exceeded',
  device_not_in_org: 'device_not_in_org',
  // Other profiles' volume guards. Unreachable from this path (the run is
  // admitted as `profile: 'analysis'`), but the map is total by construction.
  max_concurrent_verdict_runs: 'max_concurrent_analysis_runs',
  verdict_rate: 'analysis_rate',
  max_concurrent_sweep_runs: 'max_concurrent_analysis_runs',
  sweep_rate: 'analysis_rate',
  max_concurrent_narrative_runs: 'max_concurrent_analysis_runs',
  narrative_rate: 'analysis_rate',
  max_concurrent_triage_runs: 'max_concurrent_analysis_runs',
  triage_rate: 'analysis_rate',
  max_concurrent_design_runs: 'max_concurrent_analysis_runs',
  design_rate: 'analysis_rate',
  max_concurrent_patch_runs: 'max_concurrent_analysis_runs',
  patch_rate: 'analysis_rate',
  max_concurrent_research_runs: 'max_concurrent_analysis_runs',
  research_rate: 'analysis_rate',
  research_auto_cap: 'analysis_rate',
  // This wave's own.
  analysis_not_available: 'analysis_not_available',
  external_processing_disabled: 'external_processing_disabled',
  workspace_capability_missing: 'workspace_capability_missing',
  analysis_region_unavailable: 'analysis_region_unavailable',
  max_concurrent_analysis_runs: 'max_concurrent_analysis_runs',
  analysis_rate: 'analysis_rate',
  compute_budget_exceeded: 'compute_budget_exceeded',
  compute_credits_exhausted: 'compute_budget_exceeded',
  too_many_input_devices: 'too_many_input_devices',
  // Wisp analysis sessions W02 — each frame refusal is its own message.
  frame_too_large: 'frame_too_large',
  site_not_in_scope: 'site_not_in_scope',
  frame_empty: 'frame_empty',
  // Wisp analysis sessions W03 — each its own message.
  analysis_continuation_not_found: 'analysis_continuation_not_found',
  analysis_chain_too_long: 'analysis_chain_too_long',
  analysis_chain_budget_exceeded: 'analysis_chain_budget_exceeded',
  workspace_unavailable: 'analysis_not_available',
  // AI model registry W03 — its own refusal: the setting to change is the AI
  // agents' model, not a budget or the analysis feature.
  model_unavailable: 'model_unavailable',
  // AI Suggested Fixes W3 — only the automation ai_triage lane supplies the
  // probe that yields this, so it is unreachable from an analysis admission.
  proven_fix_available: 'analysis_not_available',
  // Wisp W02/W07 — only a grant-bearing admission (the Wisp coordinator's
  // analysis launcher) can yield these.
  grant_inactive: 'grant_refused',
  grant_org_out_of_ceiling: 'grant_refused',
  // Wisp W05b — the assessment profile's volume guards and its grant
  // precondition; unreachable (an analysis admission is never an assessment).
  max_concurrent_assessment_runs: 'max_concurrent_analysis_runs',
  assessment_rate: 'analysis_rate',
  assessment_requires_grant: 'analysis_not_available',
  // Wisp delegation W1 (#11084) — device_troubleshooting volume guards; unreachable here.
  max_concurrent_troubleshoot_runs: 'max_concurrent_analysis_runs',
  troubleshoot_rate: 'analysis_rate',
  troubleshoot_requires_grant: 'analysis_not_available',
  // AI-run helpdesk loop W04 (#4176) — ticket_work guards; unreachable here.
  max_concurrent_ticket_work_runs: 'max_concurrent_analysis_runs',
  ticket_work_rate: 'analysis_rate',
  ticket_work_requires_ticket_device: 'analysis_not_available',
  ticket_work_run_active: 'analysis_not_available',
  ticket_work_ceiling: 'analysis_not_available',
  ticket_work_device_changed: 'analysis_not_available',
} satisfies Record<AgentRunSkipReason, AnalysisAdmissionRefusal>;

/** Extra sentence for the reasons whose refusal alone would mislead. */
const SKIP_REASON_DETAILS: Partial<Record<AgentRunSkipReason, string>> = {
  compute_credits_exhausted: 'This organization has no AI credits left for sandbox compute.',
  workspace_unavailable: 'Compute workspaces are temporarily unavailable. Try again shortly.',
  duplicate: 'An identical analysis is already queued for this organization.',
  model_unavailable: 'The AI model configured for AI agents is not available. An administrator must choose another.',
};

export async function admitAnalysisRun(input: AdmitAnalysisRunInput): Promise<AdmitAnalysisRunResult> {
  // Handle pre-check. `resolveArtifact` returning null means "not found OR
  // another org's" and the two are NEVER distinguished (W01's contract), so
  // one refusal covers both without leaking which. Done here rather than in
  // `runService` because it is the only thing about this input that
  // `createAndEnqueueAgentRun` has no reason to know: the frozen handles are
  // W05's, and a bad one must not consume an admission slot.
  // This check is by organization only. A caller that takes handles from a
  // person must first resolve each one with `findArtifactForAuth`, which also
  // applies that person's site restriction.
  //
  // Wisp analysis sessions W03: the reads run in ONE system DB context. The
  // launcher calls this outside any request transaction, and a contextless
  // read under forced RLS sees no rows, so every handle would otherwise come
  // back `artifact_forbidden`. The resolve itself is pinned to the org. A
  // handle must also still be stageable (an output or a dataset export, not
  // expired): a step's stdout or a non-export capture is never an input, and
  // an expired file would only fail later at `workspace_stage`.
  const now = new Date();
  const handlesOk = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    for (const handle of input.stagedHandles) {
      const record = await resolveArtifact(handle, { orgId: input.orgId });
      if (!record || !isChainStageableArtifact(record, now)) return false;
    }
    return true;
  }));
  if (!handlesOk) return { created: false, refusal: 'artifact_forbidden' };

  // The recorded site decides which site-restricted users see this run's
  // artifacts, so it is kept only when it holds every input device. A `site`
  // frame lists no devices here; admission records the frame's site on
  // `trigger_ref.siteId` after it expands the frame (runService step 4d).
  // A continuation records none: its seed and inherited files come from
  // earlier runs that may have covered more than one site (admission enforces
  // the same).
  const continuation = input.continuation;
  const siteId = continuation
    ? null
    : await verifiedAnalysisSiteId(input.orgId, input.siteId, input.deviceIds);

  let result: Awaited<ReturnType<typeof createAndEnqueueAgentRun>>;
  try {
    result = await createAndEnqueueAgentRun({
      orgId: input.orgId,
      kind: 'triage',
      triggerKind: 'manual',
      deviceId: null,
      dedupeKey: input.dedupeKey,
      profile: 'analysis',
      // The chat session, the goal and the site live in `trigger_ref`, not in
      // dedicated columns: `ai_agent_runs.session_id` is the AGENT session the
      // run loop opens, a different thing from the chat session that launched
      // this, and conflating them would make the run page link to the wrong
      // conversation.
      triggerRef: {
        source: 'chat_analysis',
        goal: input.goal,
        chatSessionId: input.sessionId,
        originSessionId: input.sessionId,
        siteId,
        requestedByUserId: input.requestedByUserId,
        // W03 (C5): the prior run, the fenced seed and what was not carried forward.
        ...(continuation
          ? { continuation: { fromRunId: continuation.fromRunId, seed: continuation.seed, dropped: continuation.dropped } }
          : {}),
      },
      analysis: {
        scope: input.scope,
        // The frame's site is the REQUESTED one; admission checks it against
        // the org and the grant, and for a `site` frame records it as
        // `trigger_ref.siteId` once the frame resolves. For a `devices` frame
        // `trigger_ref.siteId` above stays the site verified to hold every
        // listed device.
        siteId: input.siteId,
        deviceIds: input.deviceIds,
        inputHandles: input.stagedHandles,
        ...(input.exportGrants ? { exportGrants: input.exportGrants } : {}),
        ...(continuation
          ? {
              continuation: {
                fromRunId: continuation.fromRunId,
                chainRootRunId: continuation.chainRootRunId,
                chainDepth: continuation.chainDepth,
              },
            }
          : {}),
      },
      ...(input.grant ? { grant: input.grant } : {}),
    });
  } catch (err) {
    // The depth-one guard throws (w00 A11): the coordinator checks depth
    // first, so this is a caller bug — refused, never admitted, and never a
    // 500 on the caller's surface.
    if (err instanceof GrantDepthExceededError) return { created: false, refusal: 'grant_refused' };
    throw err;
  }

  if (!result.created) {
    const refusal = SKIP_REASON_REFUSALS[result.skipped];
    const detail = SKIP_REASON_DETAILS[result.skipped];
    return { created: false, refusal, ...(detail ? { detail } : {}) };
  }

  // `createAndEnqueueAgentRun` returns `created: true` even when the enqueue
  // failed — it hands back the row it just marked `failed`, so the HTTP
  // caller can report the status. For a chat surface that is a refusal: no
  // worker will ever pick the run up.
  if (result.run.status === 'failed' && result.run.errorCode === 'enqueue_failed') {
    return { created: false, refusal: 'enqueue_failed' };
  }
  return {
    created: true,
    runId: result.run.id,
    status: result.run.status,
    scope: result.run.stagedInputs?.scope ?? null,
    chainDepth: result.run.chainDepth ?? 0,
  };
}
