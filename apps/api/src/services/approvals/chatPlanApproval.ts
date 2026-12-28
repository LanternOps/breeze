/**
 * The approval request behind a Breeze AI action plan.
 *
 * Rule: approving an action plan applies the organization's approval policy,
 * evaluated once per plan against the plan's highest-risk step.
 *
 * When the agent proposes a plan, it gets one `approval_requests` row, rated
 * at the plan's highest-risk step and linked to a pending `ai_tool_executions`
 * row for the plan's approval. Approving the plan, from the chat card
 * (`POST /ai/sessions/:id/approve-plan`, through `decideChatToolExecution`) or
 * on the Approvals page, decides that request through the decide core: the
 * core evaluates the approval-security policy, records the achieved
 * assurance, and mirrors the decision onto the execution row. The plan starts
 * only when that execution row reads `approved` (`waitForPlanApproval`).
 * There is no second place that evaluates the policy.
 *
 * Which steps count: only the steps the plan's approval itself authorizes.
 * A step whose effective tier is 3 or above, or that carries a secret, never
 * runs on a plan approval: it takes its own approval when it is reached,
 * decided at its own risk. While the plan runs, a step whose risk at run time
 * is above the risk the plan was approved at takes its own approval too
 * (`planStepWithinApprovedRisk`).
 */
import { eq } from 'drizzle-orm';
import type { RiskTier } from '@breeze/shared';
import { db, withDbAccessContext } from '../../db';
import { aiToolExecutions, approvalRequests } from '../../db/schema';
import { chatGuardrailContext } from '../aiChatGuardrailContext';
import { checkGuardrails } from '../aiGuardrails';
import { redactSensitiveToolInput } from '../aiToolOutput';
import { isSecretBearingTool } from '../actionIntents/secretBearingTools';
import { loadProposalGuardrailContext, loadProposalGuardrailContextInReach } from '../scriptProposals/guardrailContext';
import { captureException } from '../sentry';
import type { ActiveSession } from '../streamingSessionManager';

/** The tool name the plan's approval request and its execution row carry. */
export const PLAN_APPROVAL_TOOL_NAME = 'propose_action_plan';

/** How long a plan waits for its approval (the plan card counts down the same). */
export const PLAN_APPROVAL_TIMEOUT_MS = 600_000;

/** The approval request a proposed plan is decided on, held on the session. */
export interface PlanApprovalState {
  planId: string;
  /** The pending execution row the decide core mirrors the decision onto. */
  executionId: string;
  approvalRequestId: string;
  /** The risk the plan's approval is evaluated at: its highest-risk step. */
  riskTier: RiskTier;
  /**
   * Set once the request is approved and the plan has started. A pending
   * approval (for example a newer plan proposed while one runs) lets no
   * step run.
   */
  approved?: boolean;
}

const RISK_ORDER: Record<RiskTier, number> = { low: 0, medium: 1, high: 2, critical: 3 };

/**
 * A step's risk, as the per-step chat flow rates an approval request for a
 * call at this tier (Tier 2 is medium, 3 high, 4 critical). Tier 1 runs
 * without an approval per step, so it is low.
 */
export function stepRiskTier(tier: number): RiskTier {
  if (tier >= 4) return 'critical';
  if (tier >= 3) return 'high';
  if (tier >= 2) return 'medium';
  return 'low';
}

/**
 * How one step of a proposed plan was classified: by the same guardrail check
 * the step will meet when it runs, or `undetermined` when that check could
 * not be made.
 */
export type PlanStepClassification =
  | { allowed: boolean; tier: number; secretBearing: boolean }
  | 'undetermined';

/**
 * The risk a plan's approval is evaluated at: the highest risk among the
 * steps the plan's approval authorizes.
 *
 * - A step that would run on the plan approval (allowed, effective tier 1 or
 *   2, no secret) counts at its own risk.
 * - A step at tier 3 or above, or that carries a secret, is decided by its
 *   own approval when it is reached, so it does not count here.
 * - A step the guardrails block never runs, so it does not count either.
 * - A step whose risk cannot be determined counts as critical, the strictest
 *   tier the policy distinguishes.
 *
 * A plan with no counted step is evaluated at low.
 */
export function planApprovalRiskTier(steps: readonly PlanStepClassification[]): RiskTier {
  let highest: RiskTier = 'low';
  for (const step of steps) {
    let risk: RiskTier | null;
    if (step === 'undetermined' || !Number.isFinite(step.tier)) risk = 'critical';
    else if (!step.allowed || step.tier >= 3 || step.secretBearing) risk = null;
    else risk = stepRiskTier(step.tier);
    if (risk && RISK_ORDER[risk] > RISK_ORDER[highest]) highest = risk;
  }
  return highest;
}

/**
 * Classify each step with the guardrail check it meets when it runs in this
 * chat session (the same context the session's tool gate builds). A check
 * that throws leaves that step `undetermined`.
 */
export async function classifyPlanSteps(
  session: Pick<ActiveSession, 'auth' | 'toolAuth' | 'orgId'>,
  steps: ReadonlyArray<{ toolName: string; input: Record<string, unknown> }>,
): Promise<PlanStepClassification[]> {
  const out: PlanStepClassification[] = [];
  for (const step of steps) {
    try {
      const base = step.toolName === 'run_script'
        ? (await loadProposalGuardrailContextInReach(step.input, (orgId) => session.toolAuth.canAccessOrg(orgId))).context
        : await loadProposalGuardrailContext(step.input, session.orgId);
      const check = checkGuardrails(step.toolName, step.input, chatGuardrailContext(session, base));
      out.push({ allowed: check.allowed, tier: check.tier, secretBearing: isSecretBearingTool(step.toolName) });
    } catch (err) {
      console.error('[AI] Could not classify a plan step; counting it at the strictest risk:', step.toolName, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
      out.push('undetermined');
    }
  }
  return out;
}

/**
 * Whether a plan step at this run-time tier may run on the plan's approval:
 * only when the session holds the granted approval of this plan and the
 * step's risk is no higher than the risk that approval was evaluated at.
 * Anything else takes its own approval.
 */
export function planStepWithinApprovedRisk(
  session: Pick<ActiveSession, 'activePlanId'> & { planApproval?: PlanApprovalState | null },
  runtimeTier: number,
): boolean {
  const approval = session.planApproval;
  if (!approval || approval.approved !== true || approval.planId !== session.activePlanId) return false;
  return RISK_ORDER[stepRiskTier(runtimeTier)] <= RISK_ORDER[approval.riskTier];
}

/** The approval card's action label for a plan. */
export function planApprovalActionLabel(title: string, stepCount: number): string {
  const steps = stepCount === 1 ? '1 step' : `${stepCount} steps`;
  const label = `Run the action plan "${title}" (${steps})`;
  return label.length > 500 ? `${label.slice(0, 497)}...` : label;
}

function planApprovalRiskSummary(steps: ReadonlyArray<{ toolName: string; reasoning?: string }>): string {
  const lines = steps.map((s, i) => `${i + 1}. ${s.toolName}${s.reasoning ? `: ${s.reasoning}` : ''}`);
  const text = `Breeze AI proposed ${steps.length === 1 ? 'one step' : `${steps.length} steps`}:\n${lines.join('\n')}`;
  return text.length > 2000 ? `${text.slice(0, 1997)}...` : text;
}

/**
 * Write the pending execution row and the approval request a proposed plan is
 * decided on. Returns null when either write fails: the plan is then not
 * offered for approval, since an approve could not be checked against the
 * policy.
 */
export async function openPlanApproval(input: {
  session: Pick<ActiveSession, 'breezeSessionId' | 'orgId' | 'auth'> & { wispGrant?: unknown };
  planId: string;
  title: string;
  steps: ReadonlyArray<{ toolName: string; input: Record<string, unknown>; reasoning?: string }>;
  riskTier: RiskTier;
  expiresAt: Date;
}): Promise<PlanApprovalState | null> {
  const { session, planId, title, steps, riskTier, expiresAt } = input;
  const orgCtx = { scope: 'organization' as const, orgId: session.orgId, accessibleOrgIds: [session.orgId] };
  const redactedSteps = steps.map((s) => ({ toolName: s.toolName, input: redactSensitiveToolInput(s.input) }));

  let executionId: string | undefined;
  try {
    const [row] = await withDbAccessContext(orgCtx, () =>
      db
        .insert(aiToolExecutions)
        .values({
          sessionId: session.breezeSessionId,
          toolName: PLAN_APPROVAL_TOOL_NAME,
          toolInput: { planId, title, stepCount: steps.length },
          status: 'pending',
        })
        .returning({ id: aiToolExecutions.id }),
    );
    executionId = row?.id;
  } catch (err) {
    console.error('[AI] Failed to write the plan approval record:', planId, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }
  if (!executionId) return null;

  let approvalRequestId: string | undefined;
  try {
    const [row] = await withDbAccessContext({ ...orgCtx, userId: session.auth.user.id }, () =>
      db
        .insert(approvalRequests)
        .values({
          userId: session.auth.user.id,
          executionId,
          requestingClientLabel: session.wispGrant ? 'Wisp' : 'Breeze AI',
          requestingMachineLabel: null,
          actionLabel: planApprovalActionLabel(title, steps.length),
          actionToolName: PLAN_APPROVAL_TOOL_NAME,
          actionArguments: { planId, title, steps: redactedSteps },
          riskTier,
          riskSummary: planApprovalRiskSummary(steps),
          status: 'pending',
          isRecursive: false,
          expiresAt,
        })
        .returning({ id: approvalRequests.id }),
    );
    approvalRequestId = row?.id;
  } catch (err) {
    console.error('[AI] Failed to write the plan approval request:', planId, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  }

  if (!approvalRequestId) {
    // Close the execution row so nothing can approve a plan that has no request.
    try {
      await withDbAccessContext(orgCtx, () =>
        db
          .update(aiToolExecutions)
          .set({ status: 'rejected', errorMessage: 'The plan could not be offered for approval.' })
          .where(eq(aiToolExecutions.id, executionId!)),
      );
    } catch (err) {
      console.error('[AI] Failed to close the plan approval record:', executionId, err);
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
    return null;
  }

  return { planId, executionId, approvalRequestId, riskTier };
}
