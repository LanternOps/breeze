import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({
  db: { insert: vi.fn(), update: vi.fn(), select: vi.fn() },
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => unknown) => fn()),
}));
vi.mock('../scriptProposals/guardrailContext', () => ({
  loadProposalGuardrailContext: vi.fn(async () => undefined),
  loadProposalGuardrailContextInReach: vi.fn(async () => ({ context: undefined, proposalOrgId: null })),
}));
vi.mock('../aiGuardrails', () => ({ checkGuardrails: vi.fn() }));
vi.mock('../actionIntents/secretBearingTools', () => ({
  isSecretBearingTool: vi.fn((name: string) => name === 'reset_password'),
}));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));

import { checkGuardrails } from '../aiGuardrails';
import {
  classifyPlanSteps,
  planApprovalActionLabel,
  planApprovalRiskTier,
  planStepWithinApprovedRisk,
  stepRiskTier,
  type PlanApprovalState,
} from './chatPlanApproval';

const tier = (t: number, extra: Partial<{ allowed: boolean; secretBearing: boolean }> = {}) => ({
  allowed: true,
  secretBearing: false,
  tier: t,
  ...extra,
});

describe('stepRiskTier: the risk the per-step flow rates a call at', () => {
  it.each([
    [1, 'low'],
    [2, 'medium'],
    [3, 'high'],
    [4, 'critical'],
  ] as const)('tier %i is %s', (t, risk) => {
    expect(stepRiskTier(t)).toBe(risk);
  });
});

describe('planApprovalRiskTier: the plan is evaluated at its highest-risk step', () => {
  it('is medium for a plan with a Tier 2 step among Tier 1 steps', () => {
    expect(planApprovalRiskTier([tier(1), tier(2), tier(1)])).toBe('medium');
  });

  it('is low for a plan of Tier 1 steps, and for an empty plan', () => {
    expect(planApprovalRiskTier([tier(1), tier(1)])).toBe('low');
    expect(planApprovalRiskTier([])).toBe('low');
  });

  it('does not count a Tier 3 step: it takes its own approval when reached', () => {
    expect(planApprovalRiskTier([tier(2), tier(3)])).toBe('medium');
    expect(planApprovalRiskTier([tier(3)])).toBe('low');
  });

  it('does not count a secret-bearing step or a blocked step: neither runs on the plan approval', () => {
    expect(planApprovalRiskTier([tier(1), tier(2, { secretBearing: true })])).toBe('low');
    expect(planApprovalRiskTier([tier(1), tier(4, { allowed: false })])).toBe('low');
  });

  it('counts a step whose risk cannot be determined as critical', () => {
    expect(planApprovalRiskTier([tier(2), 'undetermined'])).toBe('critical');
    expect(planApprovalRiskTier([tier(1), { allowed: true, tier: Number.NaN, secretBearing: false }])).toBe('critical');
  });
});

describe('classifyPlanSteps', () => {
  const session = {
    auth: { principal: { kind: 'user_session' } },
    toolAuth: { canAccessOrg: () => true },
    orgId: 'org-1',
  } as never;

  it('classifies each step with the chat guardrail check it meets when it runs', async () => {
    vi.mocked(checkGuardrails)
      .mockReturnValueOnce({ allowed: true, tier: 2 } as never)
      .mockReturnValueOnce({ allowed: true, tier: 3 } as never);

    const out = await classifyPlanSteps(session, [
      { toolName: 'manage_alerts', input: { action: 'acknowledge' } },
      { toolName: 'reset_password', input: {} },
    ]);

    expect(out).toEqual([
      { allowed: true, tier: 2, secretBearing: false },
      { allowed: true, tier: 3, secretBearing: true },
    ]);
    // The interactive chat context, as the session's tool gate builds it.
    expect(vi.mocked(checkGuardrails).mock.calls[0]![2]).toMatchObject({ chatSession: true });
  });

  it('leaves a step undetermined when its check throws', async () => {
    vi.mocked(checkGuardrails).mockImplementationOnce(() => {
      throw new Error('classifier failed');
    });

    expect(await classifyPlanSteps(session, [{ toolName: 'manage_alerts', input: {} }])).toEqual(['undetermined']);
  });
});

describe('planStepWithinApprovedRisk', () => {
  const approval = (riskTier: PlanApprovalState['riskTier'], planId = 'plan-1'): PlanApprovalState => ({
    planId,
    executionId: 'exec-1',
    approvalRequestId: 'req-1',
    riskTier,
    approved: true,
  });

  it('refuses while the plan approval is still pending (e.g. a newer plan proposed while one runs)', () => {
    expect(planStepWithinApprovedRisk(
      { activePlanId: 'plan-1', planApproval: { ...approval('critical'), approved: undefined } },
      1,
    )).toBe(false);
  });

  it('lets a step run on the plan approval at or below the approved risk', () => {
    expect(planStepWithinApprovedRisk({ activePlanId: 'plan-1', planApproval: approval('medium') }, 2)).toBe(true);
    expect(planStepWithinApprovedRisk({ activePlanId: 'plan-1', planApproval: approval('medium') }, 1)).toBe(true);
  });

  it('refuses a step riskier than the approved risk', () => {
    expect(planStepWithinApprovedRisk({ activePlanId: 'plan-1', planApproval: approval('low') }, 2)).toBe(false);
  });

  it('refuses when the session holds no approval for the active plan', () => {
    expect(planStepWithinApprovedRisk({ activePlanId: 'plan-1', planApproval: null }, 1)).toBe(false);
    expect(planStepWithinApprovedRisk({ activePlanId: 'plan-1' }, 1)).toBe(false);
    expect(planStepWithinApprovedRisk({ activePlanId: 'plan-2', planApproval: approval('critical') }, 1)).toBe(false);
  });
});

describe('planApprovalActionLabel', () => {
  it('names the plan and its step count', () => {
    expect(planApprovalActionLabel('Tidy up', 1)).toBe('Run the action plan "Tidy up" (1 step)');
    expect(planApprovalActionLabel('Tidy up', 3)).toBe('Run the action plan "Tidy up" (3 steps)');
  });
});
