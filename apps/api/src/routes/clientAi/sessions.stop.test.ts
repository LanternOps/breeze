/**
 * POST /client-ai/sessions/:id/stop: the person ends the answer that is being
 * made. The manager is a stand-in here; sessions.stop-roundtrip.test.ts drives
 * the real one.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const {
  CLIENT_USER_ID, ORG_ID, SESSION_ID,
  policyState, dbDepth,
  dbSelectMock, dbInsertMock, dbUpdateMock,
  managerMock,
  writeAuditEventMock,
  recordClientUsageMock, checkClientBudgetMock, getRemainingBudgetMock,
  checkBillingCreditsMock, rateLimiterMock,
  resolveToolResultMock, failPendingMock,
  applyDlpMock,
} = vi.hoisted(() => ({
  CLIENT_USER_ID: 'beefbeef-1111-4222-8333-444455556666',
  ORG_ID: '0c0c0c0c-1111-4222-8333-444455556666',
  SESSION_ID: 'a1a1a1a1-1111-4222-8333-444455556666',
  policyState: { policy: {} as Record<string, unknown> },
  dbDepth: { current: 0, contexts: [] as unknown[] },
  dbSelectMock: vi.fn(),
  dbInsertMock: vi.fn(),
  dbUpdateMock: vi.fn(),
  managerMock: {
    getOrCreate: vi.fn(),
    get: vi.fn(),
    remove: vi.fn(),
    interrupt: vi.fn(),
    tryTransitionToProcessing: vi.fn(() => true),
    startTurnTimeout: vi.fn(),
  },
  writeAuditEventMock: vi.fn(),
  recordClientUsageMock: vi.fn(() => Promise.resolve()),
  checkClientBudgetMock: vi.fn((): Promise<string | null> => Promise.resolve(null)),
  getRemainingBudgetMock: vi.fn(() => Promise.resolve(undefined)),
  checkBillingCreditsMock: vi.fn((): Promise<string | null> => Promise.resolve(null)),
  rateLimiterMock: vi.fn(() => Promise.resolve({ allowed: true, remaining: 9, resetAt: new Date() })),
  resolveToolResultMock: vi.fn(() => true),
  failPendingMock: vi.fn(() => 0),
  applyDlpMock: vi.fn(),
}));

vi.mock('../../services/aiAgentSdk', () => ({
  settleBlockedTurnForNewMessage: vi.fn(() => Promise.resolve('not_blocked_on_approvals')),
}));

vi.mock('../../middleware/clientAiAuth', () => ({
  clientAiDbAccessContext: (orgId: string) => ({
    scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
  }),
  clientAiAuthMiddleware: (c: any, next: any) => {
    if (!c.req.header('authorization')) return c.json({ error: 'Unauthorized' }, 401);
    c.set('clientAiAuth', {
      clientUserId: CLIENT_USER_ID, orgId: ORG_ID,
      email: 'finance.user@example.com', name: 'Finance User', token: 'tok',
    });
    return next();
  },
  requireClientAiEnabledMiddleware: (c: any, next: any) => {
    c.set('clientAiPolicy', policyState.policy);
    return next();
  },
}));

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  db: { select: dbSelectMock, insert: dbInsertMock, update: dbUpdateMock },
  withDbAccessContext: vi.fn(async (ctx: unknown, fn: () => unknown) => {
    dbDepth.contexts.push(ctx);
    dbDepth.current++;
    try { return await fn(); } finally { dbDepth.current--; }
  }),
}));
const { resolveSessionTurnMock } = vi.hoisted(() => ({ resolveSessionTurnMock: vi.fn() }));
// W03 Task 7: office_chat turns (and the /events reattach) resolve through the registry.
vi.mock('../../services/aiModels/sessionModel', () => ({
  resolveSessionTurn: (...args: unknown[]) => resolveSessionTurnMock(...args),
}));
vi.mock('../../services/streamingSessionManager', () => ({ streamingSessionManager: managerMock }));
vi.mock('../../services/auditEvents', () => ({ writeAuditEvent: writeAuditEventMock }));
vi.mock('../../services/clientAiUsage', () => ({
  recordClientUsage: recordClientUsageMock,
  checkClientBudget: checkClientBudgetMock,
  getRemainingClientBudgetUsd: getRemainingBudgetMock,
}));
vi.mock('../../services/aiCostTracker', () => ({ checkBillingCredits: checkBillingCreditsMock }));
vi.mock('../../services/rate-limit', () => ({ rateLimiter: rateLimiterMock }));
vi.mock('../../services/redis', () => ({ getRedis: vi.fn(() => ({}) as never) }));
vi.mock('../../services/clientAiToolBridge', () => ({
  resolveClientToolResult: resolveToolResultMock,
  failPendingForSession: failPendingMock,
}));
vi.mock('../../services/clientAiDlp', () => ({ applyDlp: applyDlpMock }));

import { clientAiSessionRoutes } from './sessions';
import { SessionEventBus } from '../../services/sessionEventBus';
import type { ActiveSession } from '../../services/streamingSessionManager';
import { beginClientTurn } from './sessionTurn';
import { STOPPED_RESULT } from './stoppedChange';
import { makeResolvedModel } from '../../services/aiModels/__fixtures__/resolvedModel';
import { defaultClientAiPolicy } from '../../services/clientAiPolicy';

const SESSION_ROW = {
  id: SESSION_ID, orgId: ORG_ID, clientUserId: CLIENT_USER_ID, type: 'excel_client',
  status: 'active', title: 'Budget review', model: 'claude-sonnet-4-5-20250929',
  systemPrompt: 'P', sdkSessionId: null, maxTurns: 50, turnCount: 0,
  totalInputTokens: 10, totalOutputTokens: 20, totalCostCents: 1.5,
  createdAt: new Date(), lastActivityAt: new Date(),
};

function selectChain(rows: unknown[]) {
  const limit = vi.fn(() => Promise.resolve(rows));
  const orderBy = vi.fn(() => ({ limit }));
  const where = vi.fn(() => ({ limit, orderBy }));
  return { from: vi.fn(() => ({ where })) };
}

function buildApp() {
  const app = new Hono();
  app.route('/client-ai/sessions', clientAiSessionRoutes);
  return app;
}

const AUTHED = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

beforeEach(() => {
  vi.clearAllMocks();
  resolveSessionTurnMock.mockResolvedValue(makeResolvedModel('anthropic_byok', { surface: 'office_chat' }));
  managerMock.tryTransitionToProcessing.mockReturnValue(true);
  checkClientBudgetMock.mockResolvedValue(null);
  checkBillingCreditsMock.mockResolvedValue(null);
  rateLimiterMock.mockResolvedValue({ allowed: true, remaining: 9, resetAt: new Date() });
  resolveToolResultMock.mockReturnValue(true);
  policyState.policy = { ...defaultClientAiPolicy(ORG_ID), enabled: true };
  dbSelectMock.mockImplementation(() => selectChain([SESSION_ROW]));
  dbInsertMock.mockImplementation(() => ({
    values: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ id: SESSION_ID }])) })),
  }));
  dbUpdateMock.mockImplementation(() => ({
    set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
  }));
});

type Live = { state: string; orgId: string; breezeSessionId: string; eventBus: SessionEventBus; userInterrupted?: boolean;
  budgetReservationId?: string; query: { interrupt: ReturnType<typeof vi.fn> } };
function makeLive(state = 'processing'): Live {
  return { state, orgId: ORG_ID, breezeSessionId: SESSION_ID, eventBus: new SessionEventBus(),
    budgetReservationId: 'res-1', query: { interrupt: vi.fn(async () => undefined) } };
}
const asActive = (live: Live) => live as unknown as ActiveSession;
const stop = (id = SESSION_ID) =>
  buildApp().request(`/client-ai/sessions/${id}/stop`, { method: 'POST', headers: AUTHED });
const stopTurn = (body: unknown) =>
  buildApp().request(`/client-ai/sessions/${SESSION_ID}/stop`, { method: 'POST', headers: AUTHED, body: JSON.stringify(body) });
const tick = () => new Promise((r) => setTimeout(r, 5));

describe('POST /client-ai/sessions/:id/stop', () => {
  beforeEach(() => {
    managerMock.get.mockReturnValue(undefined);
    managerMock.interrupt.mockReset();
    managerMock.interrupt.mockImplementation(async () => {
      const live = managerMock.get() as Live | undefined;
      if (live) live.userInterrupted = true;
      return { interrupted: true };
    });
    failPendingMock.mockReturnValue(0);
  });

  it('needs a sign-in, and 404s for a session of another person without touching the turn', async () => {
    const anon = await buildApp().request(`/client-ai/sessions/${SESSION_ID}/stop`, { method: 'POST' });
    expect(anon.status).toBe(401);

    managerMock.get.mockReturnValue(makeLive());
    dbSelectMock.mockImplementation(() => selectChain([]));
    const res = await stop();
    expect(res.status).toBe(404);
    expect(managerMock.interrupt).not.toHaveBeenCalled();
    expect(failPendingMock).not.toHaveBeenCalled();
  });

  it('closes the waiting change BEFORE it interrupts, then answers stopped and audits', async () => {
    managerMock.get.mockReturnValue(makeLive());
    failPendingMock.mockReturnValue(1);
    const res = await stop();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stopped: true });
    expect(failPendingMock).toHaveBeenCalledWith(SESSION_ID, STOPPED_RESULT);
    expect(managerMock.interrupt).toHaveBeenCalledWith(SESSION_ID);
    expect(failPendingMock.mock.invocationCallOrder[0]!)
      .toBeLessThan(managerMock.interrupt.mock.invocationCallOrder[0]!);
    // The chat itself goes on: the live session is not torn down.
    expect(managerMock.remove).not.toHaveBeenCalled();
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ai.client_session.stop', resourceId: SESSION_ID, actorId: CLIENT_USER_ID, result: 'success',
      details: expect.objectContaining({ principalType: 'portal_user', closedToolRequests: 1 }),
    }));
  });

  it('a late Stop that names an earlier turn leaves the one that runs alone', async () => {
    managerMock.get.mockReturnValue(makeLive());
    const late = await stopTurn({ turnId: 'res-0' });
    expect(late.status).toBe(200);
    expect(await late.json()).toEqual({ stopped: false, reason: 'not_running' });
    expect(managerMock.interrupt).not.toHaveBeenCalled();
    expect(failPendingMock).not.toHaveBeenCalled();
    expect(rateLimiterMock).not.toHaveBeenCalled();

    expect(await (await stopTurn({ turnId: 'res-1' })).json()).toEqual({ stopped: true });
  });

  it('a pane that does not know the turn sends an empty object; anything else than a text is refused', async () => {
    managerMock.get.mockReturnValue(makeLive());
    expect((await stopTurn({ turnId: 7 })).status).toBe(400);
    expect(managerMock.interrupt).not.toHaveBeenCalled();
    expect(await (await stopTurn({})).json()).toEqual({ stopped: true });
  });

  it('reads the session in one short context of its own and does the rest outside of it', async () => {
    const depth: Record<string, number> = {};
    dbDepth.contexts.length = 0;
    managerMock.get.mockReturnValue(makeLive());
    dbSelectMock.mockImplementation(() => { depth.read = dbDepth.current; return selectChain([SESSION_ROW]); });
    rateLimiterMock.mockImplementation(async () => {
      depth.limit = dbDepth.current;
      return { allowed: true, remaining: 9, resetAt: new Date() };
    });
    managerMock.interrupt.mockImplementation(async () => { depth.wait = dbDepth.current; return { interrupted: true }; });
    writeAuditEventMock.mockImplementationOnce(() => { depth.audit = dbDepth.current; });
    expect((await stop()).status).toBe(200);
    expect(depth).toEqual({ read: 1, limit: 0, wait: 0, audit: 0 });
    expect(dbDepth.contexts).toEqual([expect.objectContaining({ scope: 'organization', orgId: ORG_ID, accessibleOrgIds: [ORG_ID] })]);
  });

  it.each([
    ['no live session', undefined],
    ['a live session between turns', 'idle'],
  ])('%s: not_running, no error, nothing interrupted', async (_n, state) => {
    managerMock.get.mockReturnValue(state ? makeLive(state) : undefined);
    const res = await stop();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stopped: false, reason: 'not_running' });
    expect(managerMock.interrupt).not.toHaveBeenCalled();
  });

  it('a closed session is not_running, not an error', async () => {
    dbSelectMock.mockImplementation(() => selectChain([{ ...SESSION_ROW, status: 'closed' }]));
    const res = await stop();
    expect(await res.json()).toEqual({ stopped: false, reason: 'not_running' });
  });

  it('a second press while the first is under way shares it: one interrupt, one answer', async () => {
    managerMock.get.mockReturnValue(makeLive());
    let finish!: (r: { interrupted: boolean }) => void;
    managerMock.interrupt.mockImplementation(() => new Promise((r) => (finish = r)));
    const both = [stop(), stop()];
    await tick();
    expect(managerMock.interrupt).toHaveBeenCalledTimes(1);
    finish({ interrupted: true });
    for (const res of await Promise.all(both)) expect(await res.json()).toEqual({ stopped: true });
  });

  it('a second press never claims a stop that the first one failed to make', async () => {
    managerMock.get.mockReturnValue(makeLive());
    let finish!: (r: { interrupted: boolean }) => void;
    managerMock.interrupt.mockImplementation(() => new Promise((r) => (finish = r)));
    const both = [stop(), stop()];
    await tick();
    finish({ interrupted: false });
    expect((await Promise.all(both)).map((res) => res.status)).toEqual([500, 500]);
  });

  it('pressed again because the answer still runs, it interrupts again', async () => {
    managerMock.get.mockReturnValue(makeLive());
    await stop();
    expect(await (await stop()).json()).toEqual({ stopped: true });
    expect(managerMock.interrupt).toHaveBeenCalledTimes(2);
  });

  it('an answer that only starts after the stop is interrupted as it starts', async () => {
    const live = makeLive();
    managerMock.get.mockReturnValue(live);
    await stop();
    live.eventBus.publish({ type: 'message_start', messageId: 'm1' });
    await tick();
    expect(live.query.interrupt).toHaveBeenCalledTimes(1);
  });

  it('a turn that has told its end but is still being cleaned up is not_running', async () => {
    const live = makeLive();
    managerMock.get.mockReturnValue(live);
    await stop();
    live.eventBus.publish({ type: 'done', stopped: true });
    await tick();
    managerMock.interrupt.mockClear();
    expect(await (await stop()).json()).toEqual({ stopped: false, reason: 'not_running' });
    expect(managerMock.interrupt).not.toHaveBeenCalled();
  });

  it('never stops the NEXT turn when the pressed-for one ended during the limit check', async () => {
    const live = makeLive();
    managerMock.get.mockReturnValue(live);
    rateLimiterMock.mockImplementation(async () => {
      live.budgetReservationId = 'res-2';
      return { allowed: true, remaining: 9, resetAt: new Date() };
    });
    expect(await (await stop()).json()).toEqual({ stopped: false, reason: 'not_running' });
    expect(managerMock.interrupt).not.toHaveBeenCalled();
    expect(failPendingMock).not.toHaveBeenCalled();
  });

  it('does not wait forever for an assistant that does not answer the interrupt', async () => {
    vi.useFakeTimers();
    try {
      managerMock.get.mockReturnValue(makeLive());
      managerMock.interrupt.mockImplementation(() => new Promise(() => {}));
      const pending = stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await pending).status).toBe(500);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a second press is never answered with a limit', async () => {
    managerMock.get.mockReturnValue(makeLive());
    await stop();
    rateLimiterMock.mockResolvedValue({ allowed: false, remaining: 0, resetAt: new Date() });
    expect((await stop()).status).toBe(200);
  });

  it('is limited per person in a bucket of its own, so a stop never uses up messages', async () => {
    policyState.policy = { ...policyState.policy, perUserMessagesPerMinute: 7 };
    managerMock.get.mockReturnValue(makeLive());
    await stop();
    expect(rateLimiterMock).toHaveBeenCalledTimes(1);
    expect(rateLimiterMock).toHaveBeenCalledWith(expect.anything(), `clientai:stop:user:${CLIENT_USER_ID}`, 7, 60);

    managerMock.get.mockReturnValue(makeLive());
    managerMock.interrupt.mockClear();
    rateLimiterMock.mockResolvedValue({ allowed: false, remaining: 0, resetAt: new Date('2026-01-01T00:00:00Z') });
    const res = await stop();
    expect(res.status).toBe(429);
    expect((await res.json()).error).toContain('2026-01-01T00:00:00.000Z');
    expect(managerMock.interrupt).not.toHaveBeenCalled();
  });

  it('a turn that ended while the stop was under way is not_running', async () => {
    const live = makeLive();
    managerMock.get.mockReturnValue(live);
    managerMock.interrupt.mockImplementation(async () => {
      live.state = 'idle';
      return { interrupted: false, reason: 'x' };
    });
    expect(await (await stop()).json()).toEqual({ stopped: false, reason: 'not_running' });
  });

  it('a stop that failed while the answer runs on says so (never not_running)', async () => {
    managerMock.get.mockReturnValue(makeLive());
    managerMock.interrupt.mockImplementation(async () => ({ interrupted: false, reason: 'x' }));
    const res = await stop();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'stop_failed' });
    expect(writeAuditEventMock).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ result: 'success' }));
  });

  it('a stop that failed leaves its entry too: the change that waited was closed all the same', async () => {
    managerMock.get.mockReturnValue(makeLive());
    managerMock.interrupt.mockImplementation(async () => ({ interrupted: false, reason: 'x' }));
    failPendingMock.mockReturnValueOnce(1);
    expect((await stop()).status).toBe(500);
    expect(writeAuditEventMock).toHaveBeenCalledTimes(1);
    expect(writeAuditEventMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'ai.client_session.stop',
      resourceId: SESSION_ID,
      result: 'failure',
      details: expect.objectContaining({ outcome: 'failed', closedToolRequests: 1 }),
    }));
  });

  it('a change asked for AFTER the stop, before the turn has ended, is closed as well', async () => {
    const live = makeLive();
    managerMock.get.mockReturnValue(live);
    await stop();
    failPendingMock.mockClear();
    live.eventBus.publish({ type: 'tool_request', toolUseId: 'late', toolName: 'write_range', input: {}, mutating: true });
    await tick();
    expect(failPendingMock).toHaveBeenCalledWith(SESSION_ID, STOPPED_RESULT);

    // Still closed after the turn has told its end: the call may be slower than that.
    live.userInterrupted = false;
    live.eventBus.publish({ type: 'done', stopped: true });
    failPendingMock.mockClear();
    live.eventBus.publish({ type: 'tool_request', toolUseId: 'later', toolName: 'write_range', input: {}, mutating: true });
    await tick();
    expect(failPendingMock).toHaveBeenCalledWith(SESSION_ID, STOPPED_RESULT);

    // The next message starts a turn of its own: its changes are left alone.
    beginClientTurn(asActive(live));
    await tick();
    expect(live.eventBus.subscriberCount).toBe(0);
    failPendingMock.mockClear();
    live.eventBus.publish({ type: 'tool_request', toolUseId: 'next', toolName: 'write_range', input: {}, mutating: true });
    await tick();
    expect(failPendingMock).not.toHaveBeenCalled();
  });

  it('a failed stop leaves later changes alone', async () => {
    const live = makeLive();
    managerMock.get.mockReturnValue(live);
    managerMock.interrupt.mockImplementation(async () => ({ interrupted: false, reason: 'x' }));
    await stop();
    await tick();
    expect(live.eventBus.subscriberCount).toBe(0);
  });
});

describe('GET /:id/events after a stop', () => {
  beforeEach(() => {
    managerMock.interrupt.mockReset();
    managerMock.interrupt.mockResolvedValue({ interrupted: true });
  });

  it('does not hand the pane a change that was asked for after the stop', async () => {
    const live = makeLive();
    managerMock.get.mockReturnValue(live);
    const res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}/events`, { headers: AUTHED });
    await tick();
    live.eventBus.publish({ type: 'tool_request', toolUseId: 'before', toolName: 'write_range', input: {}, mutating: true });
    await tick();
    await stop();
    // The manager forgets the stop as soon as it reads the turn's result.
    live.userInterrupted = false;
    live.eventBus.publish({ type: 'tool_request', toolUseId: 'after', toolName: 'write_range', input: {}, mutating: true });
    live.eventBus.publish({ type: 'tool_completed', toolUseId: 'after', toolName: 'write_range', status: 'error', redactions: [] });
    await tick();
    live.eventBus.closeAll();
    const text = await res.text();
    expect(text).toContain('"toolUseId":"before"');
    expect(text.match(/event: tool_request/g)).toHaveLength(1);
    // Its end is still told, so a pane that saw the request can close the card.
    expect(text).toMatch(/event: tool_completed\ndata: \{"toolUseId":"after"/);
  });
});
