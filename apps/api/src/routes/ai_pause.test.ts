/**
 * #11990 W01: POST /ai/sessions/:id/pause stores the pause. What the route did
 * before (the 404, the plan abort, the effective mode) is pinned in
 * ai_plans.test.ts, whose mock harness this file reuses; the reading side is
 * pinned in services/streamingSessionManager.pause.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const h = vi.hoisted(() => ({
  afterCommit: [] as Array<() => unknown>,
  set: vi.fn(),
  saved: vi.fn(),
}));

vi.mock('../services/aiModels/sessionModel', () => ({ resolveSessionTurn: vi.fn() }));
vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
  // Held back, so a test decides when (and whether) the request commits.
  runAfterDbContextCommit: vi.fn((_label: string, fn: () => unknown) => { h.afterCommit.push(fn); }),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(() => ({ set: (v: unknown) => { h.set(v); return { where: () => ({ returning: () => h.saved() }) }; } })),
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
import { getSession } from '../services/aiAgent';
import { abortActivePlan } from '../services/aiAgentSdk';
import { writeRouteAudit } from '../services/auditEvents';
import { streamingSessionManager } from '../services/streamingSessionManager';

const SESSION_ID = '11111111-1111-1111-1111-111111111111';
const live = (over: Record<string, unknown> = {}) => ({
  isPaused: false, pauseStateUnknown: false, activePlanId: null, approvalMode: 'auto_approve', eventBus: { publish: vi.fn() }, ...over,
});

describe('POST /ai/sessions/:id/pause: the stored pause', () => {
  let app: Hono;
  const post = (paused: boolean) => app.request(`/ai/sessions/${SESSION_ID}/pause`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
    body: JSON.stringify({ paused }),
  });
  const commit = () => { for (const task of h.afterCommit.splice(0)) task(); };

  beforeEach(() => {
    vi.clearAllMocks();
    h.afterCommit.length = 0;
    h.saved.mockReset().mockResolvedValue([{ id: SESSION_ID }]);
    vi.mocked(streamingSessionManager.get).mockReset();
    vi.mocked(getSession).mockReset().mockResolvedValue({ id: SESSION_ID, orgId: 'org-111' } as any);
    app = new Hono();
    app.onError((_err, c) => c.json({ error: 'failed' }, 500));
    app.route('/ai', aiRoutes);
  });

  it('pausing marks the live session at once and saves the pause', async () => {
    const session = live();
    vi.mocked(streamingSessionManager.get).mockReturnValue(session as any);

    expect((await post(true)).status).toBe(200);

    expect(session.isPaused).toBe(true); // before the commit
    expect(h.set).toHaveBeenCalledExactlyOnceWith({ pausedAt: expect.any(Date) });
    commit();
    expect(session.isPaused).toBe(true);
    expect(session.eventBus.publish).toHaveBeenCalledExactlyOnceWith({ type: 'approval_mode_changed', mode: 'per_step', paused: true });
  });

  it('pausing also reaches a session rebuilt while the request ran', async () => {
    const before = live();
    const rebuilt = live();
    vi.mocked(streamingSessionManager.get).mockReturnValueOnce(before as any).mockReturnValue(rebuilt as any);
    await post(true);
    expect(rebuilt.isPaused).toBe(false);
    commit();
    expect(rebuilt.isPaused).toBe(true);
    expect(rebuilt.eventBus.publish).toHaveBeenCalledWith({ type: 'approval_mode_changed', mode: 'per_step', paused: true });
  });

  it.each([['the write throws', () => h.saved.mockRejectedValue(new Error('db down'))], ['no row is written', () => h.saved.mockResolvedValue([])]])(
    'a pause that is not saved is not reported as done, and the live session stays paused: %s', async (_name, arrange) => {
      const session = live();
      arrange();
      vi.mocked(streamingSessionManager.get).mockReturnValue(session as any);
      expect((await post(true)).status).toBe(500);
      expect(session.isPaused).toBe(true);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    },
  );

  it('resuming keeps the pause until the resume is committed', async () => {
    const session = live({ isPaused: true });
    vi.mocked(streamingSessionManager.get).mockReturnValue(session as any);

    const res = await post(false);

    expect(res.status).toBe(200);
    expect(h.set).toHaveBeenCalledExactlyOnceWith({ pausedAt: null });
    expect(session.isPaused).toBe(true);
    expect(session.eventBus.publish).not.toHaveBeenCalled();
    commit();
    expect(session.isPaused).toBe(false);
    expect(session.eventBus.publish).toHaveBeenCalledExactlyOnceWith({ type: 'approval_mode_changed', mode: 'auto_approve', paused: false });
  });

  it('a resume that is not saved leaves the chat paused', async () => {
    const session = live({ isPaused: true });
    h.saved.mockRejectedValue(new Error('db down'));
    vi.mocked(streamingSessionManager.get).mockReturnValue(session as any);
    expect((await post(false)).status).toBe(500);
    commit();
    expect(session.isPaused).toBe(true);
  });

  it('a chat that is not in memory can be resumed: after a restart its pause is only in the store', async () => {
    const res = await post(false);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, paused: false });
    expect(h.set).toHaveBeenCalledExactlyOnceWith({ pausedAt: null });
    commit();
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'ai.session.pause', details: { paused: false } }));
  });

  it('a pause that arrives while the chat is being rebuilt is saved, and reaches the rebuilt session', async () => {
    const rebuilt = live();
    vi.mocked(streamingSessionManager.get).mockReturnValueOnce(undefined).mockReturnValue(rebuilt as any);
    const res = await post(true);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, paused: true, effectiveMode: 'per_step' });
    expect(h.set).toHaveBeenCalledExactlyOnceWith({ pausedAt: expect.any(Date) });
    commit();
    expect(rebuilt.isPaused).toBe(true);
  });

  it('a chat with no session in memory at all can still be paused', async () => {
    expect((await post(true)).status).toBe(200);
    expect(h.set).toHaveBeenCalledExactlyOnceWith({ pausedAt: expect.any(Date) });
    expect(() => commit()).not.toThrow();
  });

  it('a chat the caller cannot see is not written to', async () => {
    vi.mocked(getSession).mockResolvedValue(null as any);
    expect((await post(false)).status).toBe(404);
    expect(h.set).not.toHaveBeenCalled();
  });

  it('pausing stops a running plan before the save, so a failed save leaves no plan running', async () => {
    const session = live({ activePlanId: 'plan-1' });
    h.saved.mockRejectedValue(new Error('db down'));
    vi.mocked(streamingSessionManager.get).mockReturnValue(session as any);
    await post(true);
    expect(abortActivePlan).toHaveBeenCalledWith(session);
  });
});
