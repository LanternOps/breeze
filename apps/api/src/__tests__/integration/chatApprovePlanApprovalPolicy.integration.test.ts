/**
 * Approving an action plan from chat applies the organization's approval
 * policy, the same policy the Approvals page applies to a single action.
 *
 * A proposed plan carries one approval request, rated at the plan's
 * highest-risk step. `POST /ai/sessions/:id/approve-plan` decides that
 * request through the decide core, so under an enforcing partner policy an
 * under-assured approve is refused with the same status and error code as
 * `POST /approvals/:id/approve`, and the plan does not start. The request can
 * be completed on the Approvals page, which releases the plan. A reject is
 * never gated.
 *
 * Real Postgres, real routes, real JWTs, and the real `propose_action_plan`
 * tool handler.
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  aiActionPlans,
  aiSessions,
  aiToolExecutions,
  approvalRequests,
  authenticatorPolicies,
} from '../../db/schema';
import { aiRoutes } from '../../routes/ai';
import { approvalRoutes } from '../../routes/approvals';
import { createAccessToken } from '../../services/jwt';
import { createBreezeMcpServer } from '../../services/aiAgentSdkTools';
import { streamingSessionManager, type ActiveSession } from '../../services/streamingSessionManager';
import type { AuthContext } from '../../middleware/auth';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';

interface Fixture {
  partnerId: string;
  orgId: string;
  userId: string;
  email: string;
  token: string;
}

let f: Fixture;
const registered: string[] = [];

beforeEach(async () => {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const email = `chat-plan-${randomUUID()}@policy.test`;
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email });
  const role = await createRole({ scope: 'organization', orgId: org.id, partnerId: partner.id });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, org.id, role.id);
  const token = await createAccessToken({
    sub: user.id,
    email: user.email,
    roleId: role.id,
    orgId: org.id,
    partnerId: partner.id,
    scope: 'organization',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
  f = { partnerId: partner.id, orgId: org.id, userId: user.id, email, token };
});

afterEach(() => {
  const sessions = (streamingSessionManager as unknown as { sessions: Map<string, ActiveSession> }).sessions;
  for (const id of registered.splice(0)) {
    const s = sessions.get(id);
    // Settle a plan wait still open so its handler does not outlive the test.
    s?.planApprovalResolver?.(false);
    sessions.delete(id);
  }
});

/** The partner requires a registered approver device at every tier, now. */
async function enforceApprovalPolicy(): Promise<void> {
  await getTestDb().insert(authenticatorPolicies).values({
    partnerId: f.partnerId,
    requireEnrollment: true,
    enforceFrom: new Date(Date.now() - 86_400_000),
    floorOverrides: {},
  });
}

async function dropApprovalPolicy(): Promise<void> {
  await getTestDb().delete(authenticatorPolicies).where(eq(authenticatorPolicies.partnerId, f.partnerId));
}

function sessionAuth(): AuthContext {
  return {
    user: { id: f.userId, email: f.email, name: 'Plan Tester' },
    scope: 'organization',
    partnerId: f.partnerId,
    orgId: f.orgId,
    accessibleOrgIds: [f.orgId],
    canAccessOrg: (id: string) => id === f.orgId,
    orgCondition: () => undefined,
    principal: { kind: 'user_session' },
    mfa: true,
  } as unknown as AuthContext;
}

/** A chat session in plan approval mode, live in this process as the agent would hold it. */
async function startPlanSession(): Promise<{ sessionId: string; session: ActiveSession }> {
  const [row] = await getTestDb()
    .insert(aiSessions)
    .values({ orgId: f.orgId, userId: f.userId, type: 'general', model: 'policy-model' })
    .returning({ id: aiSessions.id });
  const sessionId = row!.id;
  const auth = sessionAuth();
  const session = {
    breezeSessionId: sessionId,
    orgId: f.orgId,
    auth,
    toolAuth: auth,
    approvalMode: 'action_plan',
    isPaused: false,
    activePlanId: null,
    approvedPlanSteps: new Map(),
    currentPlanStepIndex: 0,
    planApprovalResolver: null,
    pendingCards: new Map(),
    eventBus: { publish: vi.fn() },
  } as unknown as ActiveSession;
  (streamingSessionManager as unknown as { sessions: Map<string, ActiveSession> }).sessions.set(sessionId, session);
  registered.push(sessionId);
  return { sessionId, session };
}

type ToolResult = { content: Array<{ type: string; text: string }> };

/** Call the real `propose_action_plan` handler; it waits for the plan's approval. */
function proposePlan(session: ActiveSession, steps: Array<{ toolName: string; input: Record<string, unknown> }>): Promise<ToolResult> {
  const server = createBreezeMcpServer(() => session.toolAuth, undefined, undefined, () => session);
  const tool = (server.instance as unknown as {
    _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<ToolResult> }>;
  })._registeredTools.propose_action_plan!;
  return tool.handler(
    { title: 'Tidy up alerts', steps: steps.map((s) => ({ ...s, reasoning: 'requested' })) },
    {},
  );
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Resolves with the handler's result, or 'still waiting' if it has not returned within `ms`. */
async function settledWithin(p: Promise<ToolResult>, ms: number): Promise<Record<string, unknown> | 'still waiting'> {
  const timer = new Promise<'still waiting'>((r) => setTimeout(() => r('still waiting'), ms));
  const out = await Promise.race([p, timer]);
  return out === 'still waiting' ? out : JSON.parse(out.content[0]!.text) as Record<string, unknown>;
}

/** A Tier 2 step: per step it would carry a medium-risk approval request. */
const TIER2_STEP = () => ({ toolName: 'manage_alerts', input: { action: 'acknowledge', alertId: randomUUID() } });

async function planRequests(sessionId: string) {
  return getTestDb()
    .select({
      id: approvalRequests.id,
      status: approvalRequests.status,
      riskTier: approvalRequests.riskTier,
      decidedVia: approvalRequests.decidedVia,
      executionId: approvalRequests.executionId,
    })
    .from(approvalRequests)
    .innerJoin(aiToolExecutions, eq(aiToolExecutions.id, approvalRequests.executionId))
    .where(and(eq(aiToolExecutions.sessionId, sessionId), eq(approvalRequests.userId, f.userId)));
}

async function planStatus(sessionId: string): Promise<string | undefined> {
  const [row] = await getTestDb()
    .select({ status: aiActionPlans.status })
    .from(aiActionPlans)
    .where(eq(aiActionPlans.sessionId, sessionId));
  return row?.status;
}

/** A pending medium-risk approval request for a single action, as the per-step chat flow writes it. */
async function seedSingleActionRequest(sessionId: string): Promise<string> {
  const [exec] = await getTestDb()
    .insert(aiToolExecutions)
    .values({ sessionId, toolName: 'manage_alerts', toolInput: {}, status: 'pending' })
    .returning({ id: aiToolExecutions.id });
  const [req] = await getTestDb()
    .insert(approvalRequests)
    .values({
      userId: f.userId,
      executionId: exec!.id,
      requestingClientLabel: 'Breeze AI',
      actionLabel: 'Acknowledge an alert',
      actionToolName: 'manage_alerts',
      riskTier: 'medium',
      riskSummary: 'test',
      status: 'pending',
      isRecursive: false,
      expiresAt: new Date(Date.now() + 300_000),
    } as never)
    .returning({ id: approvalRequests.id });
  return req!.id;
}

function app(): Hono {
  return new Hono().route('/approvals', approvalRoutes).route('/ai', aiRoutes);
}

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app().request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${f.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

describe('approving an action plan from chat meets the approval-security policy', () => {
  it('is refused with the same status and code as /approvals when the partner enforces the policy, and the plan does not start', async () => {
    await enforceApprovalPolicy();
    const { sessionId, session } = await startPlanSession();

    // The policy refuses a single medium-risk action on the Approvals page.
    const singleId = await seedSingleActionRequest(sessionId);
    const viaApprovals = await post(`/approvals/${singleId}/approve`, {});
    expect(viaApprovals.status, JSON.stringify(viaApprovals.body)).toBe(403);
    expect(viaApprovals.body.error).toBe('step_up_required');

    const handler = proposePlan(session, [TIER2_STEP()]);
    await waitUntil(() => session.planApprovalResolver !== null, 'the plan approval card');

    const viaPlan = await post(`/ai/sessions/${sessionId}/approve-plan`, { approved: true });
    expect(viaPlan.status, JSON.stringify(viaPlan.body)).toBe(viaApprovals.status);
    expect(viaPlan.body.error).toBe(viaApprovals.body.error);
    expect(viaPlan.body.requiredLevel).toBe(viaApprovals.body.requiredLevel);

    // The plan's own request, rated at its highest-risk step, is what the client links to.
    const requests = (await planRequests(sessionId)).filter((r) => r.id !== singleId);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ status: 'pending', riskTier: 'medium' });
    expect(viaPlan.body.approvalRequestId).toBe(requests[0]!.id);

    // Nothing was approved and nothing will run.
    expect(await settledWithin(handler, 300)).toBe('still waiting');
    expect(session.approvedPlanSteps.size).toBe(0);
    expect(await planStatus(sessionId)).toBe('pending');
  });

  it('starts the plan once the request is completed on the Approvals page', async () => {
    await enforceApprovalPolicy();
    const { sessionId, session } = await startPlanSession();
    const step = TIER2_STEP();
    const handler = proposePlan(session, [step]);
    await waitUntil(() => session.planApprovalResolver !== null, 'the plan approval card');

    const refused = await post(`/ai/sessions/${sessionId}/approve-plan`, { approved: true });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    const requestId = refused.body.approvalRequestId as string;

    // The person meets the policy on the Approvals page. (The approver-device
    // ceremony itself is covered by the approvals suites; here the partner's
    // policy is lifted so a plain approve there is enough.)
    await dropApprovalPolicy();
    const completed = await post(`/approvals/${requestId}/approve`, {});
    expect(completed.status, JSON.stringify(completed.body)).toBe(200);

    const result = await settledWithin(handler, 8_000);
    expect(result).toMatchObject({ result: 'approved', stepCount: 1 });
    expect(session.approvedPlanSteps.get(0)).toEqual({ toolName: step.toolName, input: step.input });
    expect(await planStatus(sessionId)).toBe('executing');
  });

  it('approves and starts the plan under the default policy, recording the decision on the request', async () => {
    const { sessionId, session } = await startPlanSession();
    const handler = proposePlan(session, [TIER2_STEP()]);
    await waitUntil(() => session.planApprovalResolver !== null, 'the plan approval card');

    const res = await post(`/ai/sessions/${sessionId}/approve-plan`, { approved: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ success: true, approved: true });

    expect(await settledWithin(handler, 8_000)).toMatchObject({ result: 'approved' });
    const [request] = await planRequests(sessionId);
    expect(request).toMatchObject({ status: 'approved', riskTier: 'medium', decidedVia: 'session_tap' });
    expect(await planStatus(sessionId)).toBe('executing');
  });

  it('rates the plan at its highest-risk step that runs on the plan approval; a Tier 3 step is not counted', async () => {
    const { sessionId, session } = await startPlanSession();
    // run_script is Tier 3: it takes its own approval when the plan reaches it.
    const handler = proposePlan(session, [TIER2_STEP(), { toolName: 'run_script', input: { scriptId: randomUUID(), deviceIds: [randomUUID()] } }]);
    await waitUntil(() => session.planApprovalResolver !== null, 'the plan approval card');

    const [request] = await planRequests(sessionId);
    expect(request).toMatchObject({ status: 'pending', riskTier: 'medium' });
    expect(session.planApproval).toMatchObject({ riskTier: 'medium', approvalRequestId: request!.id });

    session.planApprovalResolver?.(false);
    expect(await settledWithin(handler, 8_000)).toMatchObject({ result: 'rejected' });
  });

  it('never starts a plan on the in-memory signal alone: only an approved request starts it', async () => {
    const { sessionId, session } = await startPlanSession();
    const handler = proposePlan(session, [TIER2_STEP()]);
    await waitUntil(() => session.planApprovalResolver !== null, 'the plan approval card');

    session.planApprovalResolver?.(true);
    expect(await settledWithin(handler, 1_500)).toBe('still waiting');
    expect(session.approvedPlanSteps.size).toBe(0);
    const [request] = await planRequests(sessionId);
    expect(request?.status).toBe('pending');
  });

  it('closes the request when the plan is aborted while it waits, so the Approvals page cannot approve it', async () => {
    const { sessionId, session } = await startPlanSession();
    const handler = proposePlan(session, [TIER2_STEP()]);
    await waitUntil(() => session.planApprovalResolver !== null, 'the plan approval card');
    const [request] = await planRequests(sessionId);

    const aborted = await post(`/ai/sessions/${sessionId}/abort-plan`, {});
    expect(aborted.status, JSON.stringify(aborted.body)).toBe(200);
    expect(await settledWithin(handler, 8_000)).toMatchObject({ result: 'rejected' });

    await waitUntil(async () => (await planRequests(sessionId))[0]?.status !== 'pending', 'the request close-out');
    const late = await post(`/approvals/${request!.id}/approve`, {});
    expect(late.status, JSON.stringify(late.body)).toBe(409);
    expect(session.approvedPlanSteps.size).toBe(0);
    expect(await planStatus(sessionId)).toBe('aborted');
  });

  it('still rejects under an enforcing policy, closing the request', async () => {
    await enforceApprovalPolicy();
    const { sessionId, session } = await startPlanSession();
    const handler = proposePlan(session, [TIER2_STEP()]);
    await waitUntil(() => session.planApprovalResolver !== null, 'the plan approval card');

    const res = await post(`/ai/sessions/${sessionId}/approve-plan`, { approved: false });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ success: true, approved: false });

    expect(await settledWithin(handler, 8_000)).toMatchObject({ result: 'rejected' });
    expect(session.approvedPlanSteps.size).toBe(0);
    const [request] = await planRequests(sessionId);
    expect(request?.status).toBe('denied');
    expect(await planStatus(sessionId)).toBe('rejected');
  });
});
