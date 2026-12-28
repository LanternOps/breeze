import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// routes/ai.ts reaches the model registry (ticket-draft) -> candidateLoader,
// which this file's partial schema mock does not cover. Not under test here.
vi.mock('../services/aiModels/sessionModel', () => ({
  resolveSessionTurn: vi.fn(),
}));
// W05 (#7603): the messages route runs the model-transition gate before it
// reserves. Not under test here: a session with no previous chat turn.
vi.mock('../services/aiModels/modelTransition', async (orig) => ({
  ...(await orig<typeof import('../services/aiModels/modelTransition')>()),
  readPreviousTurn: vi.fn(async () => null),
  planModelTransition: vi.fn(async () => ({ kind: 'fresh' })),
  readSessionOfferingId: vi.fn(async () => undefined),
}));
import { Hono } from 'hono';

// #3127: depth of the (mocked) short per-phase DB contexts the message-send
// handler opens now that it no longer runs inside a request transaction.
const dbCtx = vi.hoisted(() => ({ depth: 0 }));

// Topology M4 turn harness (#6000 on #3127): the lazily-imported route half.
const topo = vi.hoisted(() => ({
  prepare: vi.fn(),
  abort: vi.fn(async () => undefined),
  cachedEventsDepth: [] as number[],
}));

vi.mock('./aiTopologyTurn', () => ({
  prepareTopologyTurn: topo.prepare,
  cachedTopologyEvents: vi.fn((explanation: unknown) => {
    topo.cachedEventsDepth.push(dbCtx.depth);
    return [
      { type: 'topology_progress', phase: 'validating' },
      { type: 'topology_explanation', explanation },
      { type: 'done' },
    ];
  }),
  topologyMcpServerFactory: vi.fn(),
}));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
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
  withAuthDbAccessContext: vi.fn(async (_auth: unknown, fn: () => Promise<unknown>) => {
    dbCtx.depth += 1;
    try {
      return await fn();
    } finally {
      dbCtx.depth -= 1;
    }
  }),
}));

vi.mock('../services/aiAgent', () => ({
  createSession: vi.fn(),
  getSession: vi.fn(),
  listSessions: vi.fn(),
  closeSession: vi.fn(),
  getSessionMessages: vi.fn(),
  isIntentBackedExecution: vi.fn(),
  getDecidedExecutionOutcome: vi.fn(),
  searchSessions: vi.fn(),
}));

vi.mock('../services/approvals/chatToolApproval', () => ({
  decideChatToolExecution: vi.fn(),
}));

vi.mock('../services/aiCostTracker', () => ({
  getSessionHistory: vi.fn(),
  getUsageSummary: vi.fn(),
  updateBudget: vi.fn(),
}));

vi.mock('../services/aiBudgetReservations', () => ({
  reserveAiBudget: vi.fn(async () => ({
    kind: 'unlimited',
    reservationId: '66666666-6666-4666-8666-666666666666',
    dailyPeriodKey: '2026-09-06',
    monthlyPeriodKey: '2026-09-01',
    status: 'active',
  })),
  releaseUnusedAiBudgetReservation: vi.fn(async () => ({
    kind: 'released', reservationId: '66666666-6666-4666-8666-666666666666',
  })),
  markAiBudgetReservationIndeterminate: vi.fn(async () => ({
    kind: 'indeterminate', reservationId: '66666666-6666-4666-8666-666666666666',
  })),
  AiBudgetSessionBusyError: class AiBudgetSessionBusyError extends Error {},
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

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

import { aiRoutes } from './ai';
import { makeResolvedModel } from '../services/aiModels/__fixtures__/resolvedModel';
import { db } from '../db';
import {
  createSession,
  getSession,
  listSessions,
  closeSession,
  getSessionMessages,
  isIntentBackedExecution,
  getDecidedExecutionOutcome,
  searchSessions,
} from '../services/aiAgent';
import { decideChatToolExecution } from '../services/approvals/chatToolApproval';
import { getUsageSummary, updateBudget, getSessionHistory } from '../services/aiCostTracker';
import { streamingSessionManager } from '../services/streamingSessionManager';
import { runPreFlightChecks, abortActivePlan, settleBlockedTurnForNewMessage } from '../services/aiAgentSdk';
import { reserveAiBudget, releaseUnusedAiBudgetReservation } from '../services/aiBudgetReservations';
import { authMiddleware, withAuthDbAccessContext } from '../middleware/auth';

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
  // PATCH /sessions/:id
  // ============================================
  describe('PATCH /ai/sessions/:id', () => {
    it('updates session title', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      } as any);

      const res = await app.request(`/ai/sessions/${SESSION_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ title: 'Renamed Chat' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.title).toBe('Renamed Chat');
    });

    it('returns 404 when session not found', async () => {
      vi.mocked(getSession).mockResolvedValueOnce(null);

      const res = await app.request(`/ai/sessions/${SESSION_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ title: 'New Title' }),
      });

      expect(res.status).toBe(404);
    });

    it('rejects empty title', async () => {
      const res = await app.request(`/ai/sessions/${SESSION_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ title: '' }),
      });

      expect(res.status).toBe(400);
    });
  });

  // ============================================
  // POST /sessions/:id/interrupt
  // ============================================
  describe('POST /ai/sessions/:id/interrupt', () => {
    it('interrupts an active session', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      vi.mocked(streamingSessionManager.interrupt).mockResolvedValueOnce({
        interrupted: true,
      });

      const res = await app.request(`/ai/sessions/${SESSION_ID}/interrupt`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.interrupted).toBe(true);
    });

    it('returns 409 when session is not processing', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      vi.mocked(streamingSessionManager.interrupt).mockResolvedValueOnce({
        interrupted: false,
        reason: 'Session is not processing',
      });

      const res = await app.request(`/ai/sessions/${SESSION_ID}/interrupt`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.interrupted).toBe(false);
    });

    it('returns 404 when session not found', async () => {
      vi.mocked(getSession).mockResolvedValueOnce(null);

      const res = await app.request(`/ai/sessions/${SESSION_ID}/interrupt`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(404);
    });
  });

  // ============================================
  // POST /sessions/:id/messages — concurrent-message guard settle path (#3089)
  // ============================================
  describe('POST /ai/sessions/:id/messages — approval-blocked turn settling', () => {
    function mockPreflightOk(sessionOverrides: Record<string, unknown> = {}) {
      // Preflight resolves the turn's model (W03 Task 7); since W06 every
      // turn carries one (no env OpenAI-compatible chat runtime).
      vi.mocked(runPreFlightChecks).mockImplementation(async () => {
        return {
          ok: true,
          session: {
            id: SESSION_ID,
            orgId: ORG_ID,
            sdkSessionId: null,
            model: 'claude-sonnet-4-5-20250929',
            maxTurns: 50,
            turnCount: 0,
            systemPrompt: 'sp',
            title: 'existing title',
            ...sessionOverrides,
          },
          sanitizedContent: 'hello there',
          systemPrompt: 'sp',
          maxBudgetUsd: undefined,
          model: makeResolvedModel(),
        } as any;
      });
    }

    function makeActiveSession() {
      return {
        breezeSessionId: SESSION_ID,
        orgId: ORG_ID,
        state: 'processing',
        inputController: { pushMessage: vi.fn() },
        eventBus: {
          subscribe: vi.fn(() => (async function* () {
            yield { type: 'done' };
          })()),
          unsubscribe: vi.fn(),
          publish: vi.fn(),
        },
      } as any;
    }

    function postMessage() {
      return app.request(`/ai/sessions/${SESSION_ID}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ content: 'hello there' }),
      });
    }

    it('409s untouched when the session is busy for a non-approval reason', async () => {
      mockPreflightOk();
      const activeSession = makeActiveSession();
      vi.mocked(streamingSessionManager.get).mockReturnValue(activeSession);
      vi.mocked(settleBlockedTurnForNewMessage).mockResolvedValue('not_blocked_on_approvals');

      const res = await postMessage();

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toBe('A message is already being processed for this session');
      // The message was never queued into the turn.
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    it('proceeds with the message when the blocked turn settles and concludes', async () => {
      mockPreflightOk();
      const activeSession = makeActiveSession();
      vi.mocked(streamingSessionManager.get)
        .mockReturnValueOnce(activeSession)
        .mockReturnValueOnce(undefined);
      vi.mocked(streamingSessionManager.getOrCreate).mockResolvedValue(activeSession);
      vi.mocked(streamingSessionManager.tryTransitionToProcessing).mockReturnValue(true);
      vi.mocked(settleBlockedTurnForNewMessage).mockResolvedValue('concluded');
      vi.mocked(db.insert).mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'user-row-1' }]) }) } as any);

      const res = await postMessage();

      expect(res.status).toBe(200);
      await res.text(); // drain the SSE stream (generator yields done and ends)
      expect(settleBlockedTurnForNewMessage).toHaveBeenCalledWith(activeSession);
      expect(activeSession.inputController.pushMessage).toHaveBeenCalledWith('hello there');
      expect(streamingSessionManager.startTurnTimeout).toHaveBeenCalledWith(activeSession);
    });

    describe('device-page write default org (#6675)', () => {
      const DEVICE_PAGE = { type: 'device', id: '33333333-3333-4333-8333-333333333333', hostname: 'WS-01' };

      async function sendAndCaptureDbSession() {
        const activeSession = makeActiveSession();
        vi.mocked(streamingSessionManager.get).mockReturnValue(undefined);
        vi.mocked(streamingSessionManager.getOrCreate).mockResolvedValue(activeSession);
        vi.mocked(streamingSessionManager.tryTransitionToProcessing).mockReturnValue(true);
        vi.mocked(db.insert).mockReturnValue({ values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'user-row-1' }]) }) } as any);

        const res = await postMessage();
        expect(res.status).toBe(200);
        await res.text();
        return vi.mocked(streamingSessionManager.getOrCreate).mock.calls[0]![1];
      }

      it('passes the session org as the write default for a page-anchored session', async () => {
        mockPreflightOk({ deviceId: null, contextSnapshot: { ...DEVICE_PAGE, orgAnchor: 'page_context' } });
        expect(await sendAndCaptureDbSession()).toMatchObject({ orgId: ORG_ID, writeDefaultOrgId: ORG_ID });
      });

      it('passes no write default when the session org was not anchored by the page', async () => {
        mockPreflightOk({ deviceId: null, contextSnapshot: DEVICE_PAGE });
        expect((await sendAndCaptureDbSession()).writeDefaultOrgId).toBeUndefined();
      });
    });

    // #3127: the route owns its DB context (selfManagedDbContextRoutes), so the
    // settle wait must run with NO context held — before, the auth middleware's
    // request transaction pinned a pooled connection idle across the wait.
    function trackPreflightDepth(depths: Record<string, number>) {
      mockPreflightOk();
      const preflightImpl = vi.mocked(runPreFlightChecks).getMockImplementation()!;
      vi.mocked(runPreFlightChecks).mockImplementation(async (...args) => {
        // #10415: called with no context held, handed a runner that opens one
        // per DB phase (the Redis rate limit runs between phases).
        depths.preflight = dbCtx.depth;
        await args[6]!(async () => { depths.preflightPhase = dbCtx.depth; });
        return preflightImpl(...args);
      });
    }

    it('#3127: waits and reserves with no DB context held; reads and writes each run in a short one', async () => {
      const depths: Record<string, number> = {};
      trackPreflightDepth(depths);
      const activeSession = makeActiveSession();
      vi.mocked(streamingSessionManager.get)
        .mockReturnValueOnce(activeSession)
        .mockReturnValueOnce(undefined);
      vi.mocked(settleBlockedTurnForNewMessage).mockImplementation(async () => {
        depths.settle = dbCtx.depth;
        return 'concluded';
      });
      const reserveImpl = vi.mocked(reserveAiBudget).getMockImplementation()!;
      vi.mocked(reserveAiBudget).mockImplementationOnce(async (...args) => {
        depths.reserve = dbCtx.depth;
        return reserveImpl(...args);
      });
      vi.mocked(streamingSessionManager.getOrCreate).mockImplementation(async () => {
        depths.getOrCreate = dbCtx.depth;
        return activeSession;
      });
      vi.mocked(streamingSessionManager.tryTransitionToProcessing).mockReturnValue(true);
      vi.mocked(db.insert).mockImplementation(() => {
        depths.insert = dbCtx.depth;
        return { values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'user-row-1' }]) }) } as any;
      });

      const res = await postMessage();

      expect(res.status).toBe(200);
      await res.text();
      expect(depths).toEqual({ preflight: 0, preflightPhase: 1, settle: 0, reserve: 0, getOrCreate: 1, insert: 1 });
      expect(dbCtx.depth).toBe(0);
    });

    it('#3127: a refused dispatch releases its reservation after the dispatch context closes', async () => {
      trackPreflightDepth({});
      vi.mocked(streamingSessionManager.get).mockReturnValue(undefined);
      vi.mocked(streamingSessionManager.getOrCreate).mockResolvedValue(makeActiveSession());
      vi.mocked(streamingSessionManager.tryTransitionToProcessing).mockReturnValue(false);
      let releaseDepth = -1;
      vi.mocked(releaseUnusedAiBudgetReservation).mockImplementationOnce(async (input) => {
        releaseDepth = dbCtx.depth;
        return { kind: 'released', reservationId: input.reservationId } as any;
      });

      const res = await postMessage();

      expect(res.status).toBe(409);
      expect(releaseUnusedAiBudgetReservation).toHaveBeenCalledTimes(1);
      expect(releaseDepth).toBe(0);
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });

    // Topology M4 (#6000) on the self-managed route (#3127): the topology
    // steps each get their own short caller context, and nothing — prepare's
    // lease, the settle wait, the reservation, the model stream — runs with a
    // request transaction held across it.
    describe('#3127: topology investigation turns', () => {
      const SITE_ID = '33333333-3333-4333-8333-333333333333';

      function mockTopologyPreflight(depths: Record<string, number>) {
        mockPreflightOk();
        const preflightImpl = vi.mocked(runPreFlightChecks).getMockImplementation()!;
        vi.mocked(runPreFlightChecks).mockImplementation(async (...args) => {
          depths.preflight = dbCtx.depth;
          await args[6]!(async () => { depths.preflightPhase = dbCtx.depth; });
          const result = await preflightImpl(...args) as any;
          return {
            ...result,
            session: {
              ...result.session,
              type: 'topology',
              topologySiteId: SITE_ID,
              contextSnapshot: { type: 'topology', siteId: SITE_ID },
            },
          };
        });
      }

      function mockLivePrepare(depths: Record<string, number>) {
        topo.prepare.mockImplementation(async (_auth: unknown, _session: unknown, _q: unknown, _rev: unknown, inDb: any) => {
          depths.prepareCall = dbCtx.depth;
          return inDb(async () => {
            depths.prepare = dbCtx.depth;
            return {
              ok: true,
              prepared: {
                kind: 'live',
                runtime: { abort: topo.abort },
                prompt: 'TOPOLOGY PROMPT',
                systemPrompt: 'TOPOLOGY SYSTEM',
                allowedMcpTools: ['mcp__breeze__get_topology'],
              },
            };
          });
        });
      }

      beforeEach(() => {
        topo.cachedEventsDepth.length = 0;
      });

      it('prepares in its own short context, then settles/reserves with none held and streams the model turn with NO context held', async () => {
        const depths: Record<string, number> = {};
        mockTopologyPreflight(depths);
        mockLivePrepare(depths);
        const activeSession = makeActiveSession();
        activeSession.eventBus.subscribe = vi.fn(() => (async function* () {
          depths.stream = dbCtx.depth;
          yield { type: 'topology_progress', phase: 'gathering_evidence' };
          depths.streamEnd = dbCtx.depth;
          yield { type: 'done' };
        })());
        activeSession.inputController.pushMessage = vi.fn(() => { depths.push = dbCtx.depth; });
        vi.mocked(streamingSessionManager.get)
          .mockReturnValueOnce(activeSession)
          .mockReturnValueOnce(undefined);
        vi.mocked(settleBlockedTurnForNewMessage).mockImplementation(async () => {
          depths.settle = dbCtx.depth;
          return 'concluded';
        });
        const reserveImpl = vi.mocked(reserveAiBudget).getMockImplementation()!;
        vi.mocked(reserveAiBudget).mockImplementationOnce(async (...args) => {
          depths.reserve = dbCtx.depth;
          return reserveImpl(...args);
        });
        vi.mocked(streamingSessionManager.getOrCreate).mockImplementation(async () => {
          depths.getOrCreate = dbCtx.depth;
          return activeSession;
        });
        vi.mocked(streamingSessionManager.tryTransitionToProcessing).mockReturnValue(true);
        vi.mocked(db.insert).mockImplementation(() => {
          depths.insert = dbCtx.depth;
          return { values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'user-row-1' }]) }) } as any;
        });

        const res = await postMessage();

        expect(res.status).toBe(200);
        await res.text();
        expect(depths).toEqual({
          preflight: 0, preflightPhase: 1, prepareCall: 0, prepare: 1, settle: 0, reserve: 0,
          getOrCreate: 1, insert: 1, push: 1, stream: 0, streamEnd: 0,
        });
        expect(dbCtx.depth).toBe(0);
        // The turn is the topology turn: server-built prompt, topology-only tools, the runtime bound.
        expect(activeSession.inputController.pushMessage).toHaveBeenCalledWith('TOPOLOGY PROMPT');
        const args = vi.mocked(streamingSessionManager.getOrCreate).mock.calls[0]!;
        expect(args[4]).toBe('TOPOLOGY SYSTEM');
        expect(args[7]).toEqual(['mcp__breeze__get_topology']);
        expect(args[9]).toMatchObject({ injectApprovalModeInstructions: false });
        // PR #7147 F1: the runtime is bound only by the transition that wins
        // the slot — never by getOrCreate, whose reuse branch can hand back a
        // session another request's turn is already processing.
        expect(args[9]).not.toHaveProperty('topologyInvestigation');
        const transition = vi.mocked(streamingSessionManager.tryTransitionToProcessing).mock.calls[0]!;
        expect(transition[0]).toBe(activeSession);
        expect(transition[2]).toMatchObject({ topologyInvestigation: { abort: topo.abort } });
        expect(topo.abort).not.toHaveBeenCalled();
      });

      it('a cached answer is persisted in its OWN short context and replayed with none held — no reservation, no model call', async () => {
        const depths: Record<string, number> = {};
        mockTopologyPreflight(depths);
        const explanation = { findings: [], missingData: [], nextChecks: [] };
        topo.prepare.mockImplementation(async (_a: unknown, _s: unknown, _q: unknown, _r: unknown, inDb: any) =>
          inDb(async () => {
            depths.prepare = dbCtx.depth;
            return { ok: true, prepared: { kind: 'cached', explanation } };
          }));
        const values = vi.fn().mockResolvedValue(undefined);
        vi.mocked(db.insert).mockImplementation(() => {
          depths.insert = dbCtx.depth;
          return { values } as any;
        });

        const res = await postMessage();

        expect(res.status).toBe(200);
        const body = await res.text();
        expect(body).toContain('topology_explanation');
        expect(depths).toEqual({ preflight: 0, preflightPhase: 1, prepare: 1, insert: 1 });
        // A preflight phase, prepare and the insert each opened their own context.
        expect(vi.mocked(withAuthDbAccessContext)).toHaveBeenCalledTimes(3);
        expect(values.mock.calls[0]![0]).toHaveLength(2);
        expect(topo.cachedEventsDepth).toEqual([0]);
        expect(reserveAiBudget).not.toHaveBeenCalled();
        expect(streamingSessionManager.getOrCreate).not.toHaveBeenCalled();
      });

      it('a topology refusal from prepare is returned as-is with nothing reserved', async () => {
        mockTopologyPreflight({});
        topo.prepare.mockImplementation(async (_a: unknown, _s: unknown, _q: unknown, _r: unknown, inDb: any) =>
          inDb(async () => ({ ok: false, status: 429, body: { error: 'limit', code: 'topology_ai_concurrency' } })));

        const res = await postMessage();

        expect(res.status).toBe(429);
        expect(await res.json()).toEqual({ error: 'limit', code: 'topology_ai_concurrency' });
        expect(reserveAiBudget).not.toHaveBeenCalled();
        expect(dbCtx.depth).toBe(0);
      });

      it('a refused or failed dispatch aborts the runtime (lease) and releases the reservation after the dispatch context closes', async () => {
        for (const mode of ['refused', 'failed'] as const) {
          vi.clearAllMocks();
          const depths: Record<string, number> = {};
          mockTopologyPreflight(depths);
          mockLivePrepare(depths);
          vi.mocked(streamingSessionManager.get).mockReturnValue(undefined);
          if (mode === 'refused') {
            vi.mocked(streamingSessionManager.getOrCreate).mockResolvedValue(makeActiveSession());
            vi.mocked(streamingSessionManager.tryTransitionToProcessing).mockReturnValue(false);
          } else {
            vi.mocked(streamingSessionManager.getOrCreate).mockRejectedValue(new Error('sdk exploded'));
          }
          topo.abort.mockImplementation(async () => { depths.abort = dbCtx.depth; });
          vi.mocked(releaseUnusedAiBudgetReservation).mockImplementationOnce(async (input) => {
            depths.release = dbCtx.depth;
            return { kind: 'released', reservationId: input.reservationId } as any;
          });

          const res = await postMessage();

          expect(res.status).toBe(mode === 'refused' ? 409 : 500);
          expect(topo.abort).toHaveBeenCalledTimes(1);
          expect(depths).toMatchObject({ abort: 0, release: 0 });
          expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
        }
      });
    });

    it('409s with a wrapping-up message when the settled turn does not conclude in time', async () => {
      mockPreflightOk();
      vi.mocked(streamingSessionManager.get).mockReturnValue(makeActiveSession());
      vi.mocked(settleBlockedTurnForNewMessage).mockResolvedValue('still_processing');

      const res = await postMessage();

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toMatch(/wrapping up the previous turn/);
      // Short-circuit: no second transition attempt once settling failed.
      expect(vi.mocked(streamingSessionManager.tryTransitionToProcessing)).not.toHaveBeenCalled();
      expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
    });
  });

  // ============================================
  // POST /sessions/:id/approve/:executionId
  // ============================================
  describe('POST /ai/sessions/:id/approve/:executionId', () => {
    const EXEC_ID = '22222222-2222-2222-2222-222222222222';

    it('approves a tool execution', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      vi.mocked(decideChatToolExecution).mockResolvedValueOnce({ outcome: 'decided' });

      const res = await app.request(`/ai/sessions/${SESSION_ID}/approve/${EXEC_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ approved: true }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.approved).toBe(true);
      expect(decideChatToolExecution).toHaveBeenCalledWith({ executionId: EXEC_ID, approved: true, auth: expect.any(Object), sessionId: SESSION_ID });
    });

    it('rejects a tool execution', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      vi.mocked(decideChatToolExecution).mockResolvedValueOnce({ outcome: 'decided' });

      const res = await app.request(`/ai/sessions/${SESSION_ID}/approve/${EXEC_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ approved: false }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.approved).toBe(false);
      expect(decideChatToolExecution).toHaveBeenCalledWith({ executionId: EXEC_ID, approved: false, auth: expect.any(Object), sessionId: SESSION_ID });
    });

    it('returns 404 when session not found', async () => {
      vi.mocked(getSession).mockResolvedValueOnce(null);

      const res = await app.request(`/ai/sessions/${SESSION_ID}/approve/${EXEC_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ approved: true }),
      });

      expect(res.status).toBe(404);
    });

    // An approve refused by the approval-security policy returns the decide
    // core's own status and body (what POST /approvals/:id/approve answers),
    // with the approval request id the card links to. No success, no audit.
    it('returns the decide core refusal unchanged when the approval policy refuses the approve', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      vi.mocked(decideChatToolExecution).mockResolvedValueOnce({
        outcome: 'refused',
        httpStatus: 403,
        body: { error: 'step_up_required', requiredLevel: 2, approvalRequestId: 'req-1' },
      });

      const res = await app.request(`/ai/sessions/${SESSION_ID}/approve/${EXEC_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ approved: true }),
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'step_up_required', requiredLevel: 2, approvalRequestId: 'req-1' });
      expect(isIntentBackedExecution).not.toHaveBeenCalled();
    });

    it('returns 404 when execution not found', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      vi.mocked(decideChatToolExecution).mockResolvedValueOnce({ outcome: 'not_decidable' });
      vi.mocked(isIntentBackedExecution).mockResolvedValueOnce(false);

      const res = await app.request(`/ai/sessions/${SESSION_ID}/approve/${EXEC_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ approved: true }),
      });

      expect(res.status).toBe(404);
    });

    // CRITICAL-3 (whole-branch review): the web chat "Approve" button must
    // never report success for a Tier-3 intent-backed execution — the chat
    // decision refuses to flip it (four-eyes model), and the route must turn that
    // refusal into an honest "pending" response, not silently claim success
    // nor collapse it into the generic "not found" 404.
    it('never reports success for an intent-backed execution — returns an honest pending response', async () => {
      vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
      vi.mocked(decideChatToolExecution).mockResolvedValueOnce({ outcome: 'not_decidable' });
      vi.mocked(isIntentBackedExecution).mockResolvedValueOnce(true);

      const res = await app.request(`/ai/sessions/${SESSION_ID}/approve/${EXEC_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ approved: true }),
      });

      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.pending).toBe(true);
      expect(body.via).toBe('intent');
      // Never the plain "success: true" shape the non-intent branch returns.
      expect(body.approved).toBeUndefined();
    });

    // #9431: a stale card (decided in another window, in Approvals, on mobile,
    // or timed out) gets a clear "already decided" answer — never a second
    // decision and never the generic "not found".
    it.each(['approved', 'not_approved', 'expired'] as const)(
      'returns 409 approval_already_decided with outcome %s for an execution of this session that is no longer pending',
      async (outcome) => {
        vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
        vi.mocked(decideChatToolExecution).mockResolvedValueOnce({ outcome: 'not_decidable' });
        vi.mocked(isIntentBackedExecution).mockResolvedValueOnce(false);
        vi.mocked(getDecidedExecutionOutcome).mockResolvedValueOnce(outcome);

        const res = await app.request(`/ai/sessions/${SESSION_ID}/approve/${EXEC_ID}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ approved: true }),
        });

        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body).toMatchObject({ code: 'approval_already_decided', outcome });
        expect(body.success).toBeUndefined();
        expect(getDecidedExecutionOutcome).toHaveBeenCalledWith(EXEC_ID, SESSION_ID);
      },
    );
  });

});

describe('AI session routes on an API process that is not the AI slot (#13656 W4d)', () => {
  let app: Hono;
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-2');
    app = new Hono();
    app.route('/ai', aiRoutes);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ['POST', '/ai/sessions'], ['GET', '/ai/sessions'], ['POST', `/ai/sessions/${SESSION_ID}/messages`],
    ['POST', `/ai/sessions/${SESSION_ID}/interrupt`], ['POST', `/ai/sessions/${SESSION_ID}/pause`],
    ['POST', `/ai/sessions/${SESSION_ID}/approve-plan`], ['POST', `/ai/sessions/${SESSION_ID}/abort-plan`],
    ['GET', `/ai/sessions/${SESSION_ID}/stream`],
    ['POST', `/ai/sessions/${SESSION_ID}/approve/22222222-2222-4222-8222-222222222222`],
    ['POST', `/ai/sessions/${SESSION_ID}/continue`], ['GET', '/ai/sessions/search'],
    ['DELETE', `/ai/sessions/${SESSION_ID}`], ['PATCH', `/ai/sessions/${SESSION_ID}`],
  ])('%s %s is refused after authentication, before the route', async (method, path) => {
    const res = await app.request(path, { method, headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' }, ...(method === 'POST' || method === 'PATCH' ? { body: '{}' } : {}) });
    expect({ status: res.status, code: ((await res.json()) as { code?: string }).code, retryAfter: res.headers.get('retry-after') })
      .toEqual({ status: 503, code: 'AI_PROCESS_ELSEWHERE', retryAfter: '5' });
    expect(authMiddleware).toHaveBeenCalled();
    expect(getSession).not.toHaveBeenCalled();
    expect(streamingSessionManager.interrupt).not.toHaveBeenCalled();
  });

  it('an unauthenticated caller gets the authentication answer of main', async () => {
    vi.mocked(authMiddleware).mockImplementationOnce((c: any) => c.json({ error: 'Unauthorized' }, 401));
    const res = await app.request(`/ai/sessions/${SESSION_ID}/interrupt`, { method: 'POST' });
    expect(res.status).toBe(401);
  });

  it('the AI slot serves them', async () => {
    vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-1');
    vi.mocked(getSession).mockResolvedValueOnce({ id: SESSION_ID, orgId: ORG_ID } as any);
    vi.mocked(streamingSessionManager.interrupt).mockResolvedValueOnce({ interrupted: true });
    const res = await app.request(`/ai/sessions/${SESSION_ID}/interrupt`, { method: 'POST', headers: { Authorization: 'Bearer token' } });
    expect(res.status).toBe(200);
  });
});
