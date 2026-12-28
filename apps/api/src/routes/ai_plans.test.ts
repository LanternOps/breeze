import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// routes/ai.ts reaches the model registry (ticket-draft) -> candidateLoader,
// which this file's partial schema mock does not cover. Not under test here.
vi.mock('../services/aiModels/sessionModel', () => ({
  resolveSessionTurn: vi.fn(),
}));
import { Hono } from 'hono';

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
  runAfterDbContextCommit: vi.fn((_label: string, fn: () => unknown) => { fn(); }),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('../db/schema', () => ({
  aiSessions: {
    id: 'aiSessions.id',
    orgId: 'aiSessions.orgId',
    flaggedAt: 'aiSessions.flaggedAt',
    flaggedBy: 'aiSessions.flaggedBy',
    flagReason: 'aiSessions.flagReason',
  },
  aiMessages: {
    id: 'aiMessages.id',
    sessionId: 'aiMessages.sessionId',
  },
  aiToolExecutions: {
    id: 'aiToolExecutions.id',
    sessionId: 'aiToolExecutions.sessionId',
    status: 'aiToolExecutions.status',
    toolName: 'aiToolExecutions.toolName',
    createdAt: 'aiToolExecutions.createdAt',
    durationMs: 'aiToolExecutions.durationMs',
    toolInput: 'aiToolExecutions.toolInput',
    approvedBy: 'aiToolExecutions.approvedBy',
    approvedAt: 'aiToolExecutions.approvedAt',
    errorMessage: 'aiToolExecutions.errorMessage',
    completedAt: 'aiToolExecutions.completedAt',
  },
  auditLogs: {
    id: 'auditLogs.id',
    orgId: 'auditLogs.orgId',
    action: 'auditLogs.action',
    timestamp: 'auditLogs.timestamp',
    actorType: 'auditLogs.actorType',
    actorEmail: 'auditLogs.actorEmail',
    resourceType: 'auditLogs.resourceType',
    resourceId: 'auditLogs.resourceId',
    result: 'auditLogs.result',
    errorMessage: 'auditLogs.errorMessage',
    details: 'auditLogs.details',
  },
  aiActionPlans: {
    id: 'aiActionPlans.id',
    status: 'aiActionPlans.status',
    approvedBy: 'aiActionPlans.approvedBy',
    approvedAt: 'aiActionPlans.approvedAt',
  },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: 'org-111',
      accessibleOrgIds: ['org-111'],
      orgCondition: () => undefined,
      canAccessOrg: (id: string) => id === 'org-111',
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../services/aiAgent', () => ({
  createSession: vi.fn(),
  getSession: vi.fn(),
  listSessions: vi.fn(),
  closeSession: vi.fn(),
  getSessionMessages: vi.fn(),
  searchSessions: vi.fn(),
  rejectChatToolExecution: vi.fn(),
}));

vi.mock('../services/aiCostTracker', () => ({
  getSessionHistory: vi.fn(),
  getUsageSummary: vi.fn(),
  updateBudget: vi.fn(),
}));

vi.mock('../services/streamingSessionManager', () => ({
  streamingSessionManager: {
    getOrCreate: vi.fn(),
    get: vi.fn(),
    remove: vi.fn(),
    tryTransitionToProcessing: vi.fn(),
    interrupt: vi.fn(),
    startTurnTimeout: vi.fn(),
  },
}));

vi.mock('../services/aiAgentSdk', () => ({
  runPreFlightChecks: vi.fn(),
  settleBlockedTurnForNewMessage: vi.fn(() => Promise.resolve('not_blocked_on_approvals')),
  abortActivePlan: vi.fn(),
}));

vi.mock('../services/approvals/chatToolApproval', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/approvals/chatToolApproval')>()),
  decideChatToolExecution: vi.fn(),
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

import { aiRoutes } from './ai';
import { db } from '../db';
import {
  createSession,
  getSession,
  listSessions,
  closeSession,
  getSessionMessages,
  searchSessions,
  rejectChatToolExecution,
} from '../services/aiAgent';
import { decideChatToolExecution } from '../services/approvals/chatToolApproval';
import { writeRouteAudit } from '../services/auditEvents';
import { getUsageSummary, updateBudget, getSessionHistory } from '../services/aiCostTracker';
import { streamingSessionManager } from '../services/streamingSessionManager';
import { runPreFlightChecks, abortActivePlan } from '../services/aiAgentSdk';

const ORG_ID = 'org-111';
const SESSION_ID = '11111111-1111-1111-1111-111111111111';


describe('AI routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/ai', aiRoutes);
  });

  // ============================================
  // POST /sessions/:id/pause
  // ============================================
  describe('POST /ai/sessions/:id/pause', () => {
    // #11990 W01: the route saves the pause, and this file's db mock has no update.
    beforeEach(() => {
      vi.mocked(db.update).mockReturnValue({ set: () => ({ where: () => ({ returning: async () => [{ id: SESSION_ID }] }) }) } as any);
    });
    afterEach(() => { vi.mocked(db.update).mockReset(); });

    it('pauses a session', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      const mockSession = {
        isPaused: false,
        activePlanId: null,
        approvalMode: 'auto_approve',
        eventBus: { publish: vi.fn() },
      };
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(mockSession as any);

      const res = await app.request(`/ai/sessions/${SESSION_ID}/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ paused: true }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.paused).toBe(true);
      expect(body.effectiveMode).toBe('per_step');
    });

    it('aborts the active plan when pausing (#7085: settles a pending plan approval)', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      vi.mocked(abortActivePlan).mockResolvedValueOnce(true);
      const mockSession = {
        isPaused: false,
        activePlanId: 'plan-1',
        approvalMode: 'action_plan',
        eventBus: { publish: vi.fn() },
      };
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(mockSession as any);

      const res = await app.request(`/ai/sessions/${SESSION_ID}/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ paused: true }),
      });

      expect(res.status).toBe(200);
      expect(abortActivePlan).toHaveBeenCalledWith(mockSession);
    });

    it('unpauses a session', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      const mockSession = {
        isPaused: true,
        activePlanId: null,
        approvalMode: 'auto_approve',
        eventBus: { publish: vi.fn() },
      };
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(mockSession as any);

      const res = await app.request(`/ai/sessions/${SESSION_ID}/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ paused: false }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.paused).toBe(false);
      expect(body.effectiveMode).toBe('auto_approve');
    });

    it('saves the pause when no session is in memory: the next build reads it (#11990)', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(undefined as any);

      const res = await app.request(`/ai/sessions/${SESSION_ID}/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ paused: true }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, paused: true });
    });
  });

  // ============================================
  // POST /sessions/:id/approve-plan
  // ============================================
  describe('POST /ai/sessions/:id/approve-plan', () => {
    const PLAN_APPROVAL = {
      planId: 'plan-1',
      executionId: 'exec-plan-1',
      approvalRequestId: 'req-plan-1',
      riskTier: 'medium',
    };

    function planSession(overrides: Record<string, unknown> = {}) {
      return {
        activePlanId: 'plan-1',
        planApprovalResolver: vi.fn(),
        planApproval: { ...PLAN_APPROVAL },
        eventBus: { publish: vi.fn() },
        ...overrides,
      } as Record<string, any>;
    }

    function send(approved: boolean) {
      return app.request(`/ai/sessions/${SESSION_ID}/approve-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ approved }),
      });
    }

    beforeEach(() => {
      vi.mocked(getSession).mockResolvedValue({ id: SESSION_ID, orgId: ORG_ID } as any);
    });

    it('approves a plan through the decide core on its approval request, then wakes the wait', async () => {
      const session = planSession();
      const resolver = session.planApprovalResolver;
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);
      vi.mocked(decideChatToolExecution).mockResolvedValueOnce({ outcome: 'decided' });

      const res = await send(true);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, approved: true });
      expect(decideChatToolExecution).toHaveBeenCalledWith(expect.objectContaining({
        executionId: 'exec-plan-1',
        approved: true,
        sessionId: SESSION_ID,
      }));
      // The route never records the approval on the plan row itself: the
      // wait does, once the decide core has approved the request.
      expect(db.update).not.toHaveBeenCalled();
      expect(resolver).toHaveBeenCalledWith(true);
    });

    it('answers a policy refusal with the decide core status and code, and leaves the plan pending', async () => {
      const session = planSession();
      const resolver = session.planApprovalResolver;
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);
      vi.mocked(decideChatToolExecution).mockResolvedValueOnce({
        outcome: 'refused',
        httpStatus: 403,
        body: { error: 'step_up_required', requiredLevel: 2, approvalRequestId: 'req-plan-1' },
      });

      const res = await send(true);

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'step_up_required', requiredLevel: 2, approvalRequestId: 'req-plan-1' });
      expect(resolver).not.toHaveBeenCalled();
      expect(session.planApprovalResolver).toBe(resolver);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('refuses an approve when the plan has no approval request to evaluate the policy on', async () => {
      const session = planSession({ planApproval: null });
      const resolver = session.planApprovalResolver;
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);

      const res = await send(true);

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('approval_request_missing');
      expect(decideChatToolExecution).not.toHaveBeenCalled();
      expect(resolver).not.toHaveBeenCalled();
    });

    it('refuses an approve when the held approval request belongs to another plan', async () => {
      const session = planSession({ planApproval: { ...PLAN_APPROVAL, planId: 'plan-0' } });
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);

      const res = await send(true);

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('approval_request_missing');
      expect(decideChatToolExecution).not.toHaveBeenCalled();
    });

    it('returns 409 when the plan approval request is no longer decidable', async () => {
      const session = planSession();
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);
      vi.mocked(decideChatToolExecution).mockResolvedValueOnce({ outcome: 'not_decidable' });

      const res = await send(true);

      expect(res.status).toBe(409);
      expect(session.planApprovalResolver).not.toHaveBeenCalled();
    });

    it('rejects a plan: records it, denies the approval request, and ends the wait', async () => {
      const session = planSession();
      const resolver = session.planApprovalResolver;
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'plan-1' }]),
          }),
        }),
      } as any);
      vi.mocked(rejectChatToolExecution).mockResolvedValueOnce(true);

      const res = await send(false);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, approved: false });
      expect(decideChatToolExecution).not.toHaveBeenCalled();
      expect(rejectChatToolExecution).toHaveBeenCalledWith('exec-plan-1', expect.anything(), SESSION_ID);
      expect(resolver).toHaveBeenCalledWith(false);
    });

    it('returns 500 and leaves the approval pending when the reject write fails (#7077)', async () => {
      const session = planSession();
      const resolver = session.planApprovalResolver;
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockRejectedValue(new Error('connection reset')),
          }),
        }),
      } as any);

      const res = await send(false);

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.success).not.toBe(true);
      expect(body.error).toMatch(/could not be saved/i);
      expect(resolver).not.toHaveBeenCalled();
      expect(session.planApprovalResolver).toBe(resolver);
    });

    it('reports success when the wait already saw the approval before the route woke it', async () => {
      const session = planSession();
      const resolver = session.planApprovalResolver;
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);
      vi.mocked(decideChatToolExecution).mockImplementationOnce(async () => {
        // The wait's poll read the approval the core committed and finished.
        session.planApprovalResolver = null;
        return { outcome: 'decided' };
      });

      const res = await send(true);

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, approved: true });
      expect(resolver).not.toHaveBeenCalled();
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'ai.plan_approval.update',
        details: expect.objectContaining({ approved: true, approvalRequestId: 'req-plan-1' }),
      }));
    });

    it('returns 409 on reject when the wait ended while the reject was being saved (#7077)', async () => {
      const session = planSession();
      const resolver = session.planApprovalResolver;
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockImplementation(async () => {
              session.planApprovalResolver = null; // the wait timed out mid-write
              return [{ id: 'plan-1' }];
            }),
          }),
        }),
      } as any);

      const res = await send(false);

      expect(res.status).toBe(409);
      expect(resolver).not.toHaveBeenCalled();
    });

    it('returns 500 and leaves the plan waiting when denying its approval request fails (#7077)', async () => {
      const session = planSession();
      const resolver = session.planApprovalResolver;
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'plan-1' }]) }),
        }),
      } as any);
      vi.mocked(rejectChatToolExecution).mockRejectedValueOnce(new Error('connection reset'));

      const res = await send(false);

      expect(res.status).toBe(500);
      expect(resolver).not.toHaveBeenCalled();
      expect(session.planApprovalResolver).toBe(resolver);
    });

    it('returns 409 when the plan is aborted while the decision is in flight (#7077)', async () => {
      const session = planSession();
      const resolver = session.planApprovalResolver;
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);
      vi.mocked(decideChatToolExecution).mockImplementationOnce(async () => {
        // abortActivePlan clears activePlanId but leaves the resolver
        session.activePlanId = null;
        return { outcome: 'decided' };
      });

      const res = await send(true);

      expect(res.status).toBe(409);
      expect(resolver).not.toHaveBeenCalled();
    });

    it('serializes concurrent decisions: a second request during the first gets 409 and decides nothing (#7077)', async () => {
      const session = planSession();
      const resolver = session.planApprovalResolver;
      vi.mocked(streamingSessionManager.get).mockReturnValue(session as any);
      let releaseDecision!: () => void;
      vi.mocked(decideChatToolExecution).mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseDecision = () => resolve({ outcome: 'decided' });
        }),
      );

      const first = send(true);
      await vi.waitFor(() => expect(decideChatToolExecution).toHaveBeenCalledTimes(1));
      const second = await send(false);
      releaseDecision();
      const firstRes = await first;

      expect(second.status).toBe(409);
      expect(firstRes.status).toBe(200);
      expect(decideChatToolExecution).toHaveBeenCalledTimes(1);
      expect(db.update).not.toHaveBeenCalled();
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(resolver).toHaveBeenCalledWith(true);
    });

    it('returns 409 on reject when the plan row is no longer pending (aborted before the write landed) (#7077)', async () => {
      const session = planSession();
      const resolver = session.planApprovalResolver;
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(session as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
      } as any);

      const res = await send(false);

      expect(res.status).toBe(409);
      expect(resolver).not.toHaveBeenCalled();
      expect(rejectChatToolExecution).not.toHaveBeenCalled();
    });

    it('returns 400 when no pending plan approval', async () => {
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce({
        activePlanId: null,
        planApprovalResolver: null,
      } as any);

      const res = await send(true);

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('No pending plan approval');
    });
  });

  // ============================================
  // POST /sessions/:id/abort-plan
  // ============================================
  describe('POST /ai/sessions/:id/abort-plan', () => {
    it('aborts an active plan', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      const mockSession = { activePlanId: 'plan-1' };
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(mockSession as any);
      vi.mocked(abortActivePlan).mockResolvedValueOnce(true);

      const res = await app.request(`/ai/sessions/${SESSION_ID}/abort-plan`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
    });

    it('returns 400 when no active plan', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      const mockSession = { activePlanId: null };
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(mockSession as any);

      const res = await app.request(`/ai/sessions/${SESSION_ID}/abort-plan`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('No active plan');
    });

    it('returns 404 when session not in memory', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      vi.mocked(streamingSessionManager.get).mockReturnValueOnce(undefined as any);

      const res = await app.request(`/ai/sessions/${SESSION_ID}/abort-plan`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(404);
    });
  });

});
