/**
 * Approving a tool execution from chat applies the same approval-security
 * policy as approving it on the Approvals page.
 *
 * The Tier 2 per-step chat flow writes an `ai_tool_executions` row and a
 * linked `approval_requests` row. Both the chat approve routes
 * (`POST /ai/sessions/:id/approve/:executionId`, and the script-builder twin)
 * and `POST /approvals/:id/approve` decide that same pending action, so they
 * must give the same answer under the same partner policy: an enforcing
 * policy that refuses an under-assured approve on one refuses it, with the
 * same status and error code, on the other. A deny is never gated.
 *
 * Real Postgres, real routes, real JWTs: the policy read, the decision CAS and
 * the execution mirror all run as they do in production.
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  aiSessions,
  aiToolExecutions,
  approvalRequests,
  authenticatorPolicies,
} from '../../db/schema';
import { aiRoutes } from '../../routes/ai';
import { approvalRoutes } from '../../routes/approvals';
import { scriptAiRoutes } from '../../routes/scriptAi';
import { createAccessToken } from '../../services/jwt';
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
  token: string;
}

let f: Fixture;

beforeEach(async () => {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({
    partnerId: partner.id,
    orgId: org.id,
    email: `chat-approve-${randomUUID()}@policy.test`,
  });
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
  f = { partnerId: partner.id, orgId: org.id, userId: user.id, token };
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

async function seedSession(type: 'general' | 'script_builder'): Promise<string> {
  const [row] = await getTestDb()
    .insert(aiSessions)
    .values({ orgId: f.orgId, userId: f.userId, type, model: 'policy-model' })
    .returning({ id: aiSessions.id });
  return row!.id;
}

/** A pending Tier 2 execution and, unless told otherwise, its linked approval row (as the SDK writes them). */
async function seedPending(sessionId: string, opts: { withRequest?: boolean } = {}) {
  const [exec] = await getTestDb()
    .insert(aiToolExecutions)
    .values({ sessionId, toolName: 'execute_command', toolInput: { deviceId: 'd' }, status: 'pending' })
    .returning({ id: aiToolExecutions.id });
  let requestId: string | null = null;
  if (opts.withRequest !== false) {
    const [req] = await getTestDb()
      .insert(approvalRequests)
      .values({
        userId: f.userId,
        executionId: exec!.id,
        requestingClientLabel: 'Breeze AI',
        actionLabel: 'Run a command',
        actionToolName: 'execute_command',
        riskTier: 'medium',
        riskSummary: 'test',
        status: 'pending',
        isRecursive: false,
        expiresAt: new Date(Date.now() + 300_000),
      } as never)
      .returning({ id: approvalRequests.id });
    requestId = req!.id;
  }
  return { executionId: exec!.id, requestId };
}

async function readState(executionId: string, requestId: string | null) {
  const [exec] = await getTestDb()
    .select({ status: aiToolExecutions.status })
    .from(aiToolExecutions)
    .where(eq(aiToolExecutions.id, executionId));
  const req = requestId
    ? (await getTestDb()
        .select({ status: approvalRequests.status, decidedVia: approvalRequests.decidedVia })
        .from(approvalRequests)
        .where(eq(approvalRequests.id, requestId)))[0]
    : null;
  return { execution: exec!.status, request: req?.status ?? null, decidedVia: req?.decidedVia ?? null };
}

function app(): Hono {
  return new Hono()
    .route('/approvals', approvalRoutes)
    .route('/ai/script-builder', scriptAiRoutes)
    .route('/ai', aiRoutes);
}

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app().request(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${f.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

const CHAT_ENTRIES = [
  { name: 'chat', sessionType: 'general' as const, prefix: '/ai' },
  { name: 'script-builder chat', sessionType: 'script_builder' as const, prefix: '/ai/script-builder' },
];

describe.each(CHAT_ENTRIES)('$name approve meets the approval-security policy', ({ sessionType, prefix }) => {
  it('is refused with the same status and code as /approvals when the partner enforces the policy', async () => {
    await enforceApprovalPolicy();
    const sessionId = await seedSession(sessionType);
    const { executionId, requestId } = await seedPending(sessionId);

    const viaApprovals = await post(`/approvals/${requestId}/approve`, {});
    expect(viaApprovals.status, JSON.stringify(viaApprovals.body)).toBe(403);
    expect(viaApprovals.body.error).toBe('step_up_required');

    const viaChat = await post(`${prefix}/sessions/${sessionId}/approve/${executionId}`, { approved: true });
    expect(viaChat.status, JSON.stringify(viaChat.body)).toBe(viaApprovals.status);
    expect(viaChat.body.error).toBe(viaApprovals.body.error);
    expect(viaChat.body.requiredLevel).toBe(viaApprovals.body.requiredLevel);
    // The client links to the request on the Approvals page.
    expect(viaChat.body.approvalRequestId).toBe(requestId);

    // Nothing was decided: the card stays pending on both ledgers.
    expect(await readState(executionId, requestId)).toEqual({ execution: 'pending', request: 'pending', decidedVia: null });
  });

  it('still denies under an enforcing policy', async () => {
    await enforceApprovalPolicy();
    const sessionId = await seedSession(sessionType);
    const { executionId, requestId } = await seedPending(sessionId);

    const res = await post(`${prefix}/sessions/${sessionId}/approve/${executionId}`, { approved: false });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ success: true, approved: false });
    const state = await readState(executionId, requestId);
    expect(state.execution).toBe('rejected');
    expect(state.request).toBe('denied');
  });

  it('approves under the default policy, recording the decision on both ledgers', async () => {
    const sessionId = await seedSession(sessionType);
    const { executionId, requestId } = await seedPending(sessionId);

    const res = await post(`${prefix}/sessions/${sessionId}/approve/${executionId}`, { approved: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ success: true, approved: true });
    expect(await readState(executionId, requestId)).toEqual({
      execution: 'approved',
      request: 'approved',
      decidedVia: 'session_tap',
    });
  });

  it('refuses an approve when the execution has no approval request to evaluate the policy on', async () => {
    const sessionId = await seedSession(sessionType);
    const { executionId } = await seedPending(sessionId, { withRequest: false });

    const res = await post(`${prefix}/sessions/${sessionId}/approve/${executionId}`, { approved: true });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('approval_request_missing');
    expect((await readState(executionId, null)).execution).toBe('pending');
  });
});
