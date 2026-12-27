import { beforeEach, describe, expect, it, vi } from 'vitest';

// routes/ai.ts reaches the model registry (ticket-draft) -> candidateLoader,
// which this file's partial schema mock does not cover. Not under test here.
vi.mock('../services/aiModels/sessionModel', () => ({
  resolveSessionTurn: vi.fn(),
}));
import { Hono } from 'hono';

// Topology M4-D2: the admin/session reads resolve the caller's pinned-site visibility.
vi.mock('../services/topology/aiSessionAccess', () => ({
  resolveTopologySessionVisibility: vi.fn(async () => ({ kind: 'all' })),
  topologySessionAccessCondition: vi.fn(async () => undefined),
  topologySessionCondition: vi.fn(() => undefined),
}));
vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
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
      orgId: '11111111-1111-1111-1111-111111111111',
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      orgCondition: () => undefined,
      canAccessOrg: () => true,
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

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

import { aiRoutes } from './ai';
import { db } from '../db';
import { getSession } from '../services/aiAgent';
import { getSessionHistory } from '../services/aiCostTracker';
import { writeRouteAudit } from '../services/auditEvents';

const SESSION_ID = '11111111-1111-1111-1111-111111111111';

/** The routes hand on the real content condition for an organization login, not "everything". */
const isOrgLoginContentCondition = {
  asymmetricMatch: (value: unknown) => {
    const text = JSON.stringify((value as { queryChunks?: unknown })?.queryChunks ?? null);
    return text.includes('session_user') && text.includes('topology_site_id');
  },
  toString: () => 'OrgLoginContentCondition',
};

describe('AI flagging routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/ai', aiRoutes);
  });

  // ============================================
  // POST /sessions/:id/flag
  // ============================================

  it('POST /flag — flags a session with a reason', async () => {
    vi.mocked(getSession).mockResolvedValueOnce({
      id: SESSION_ID,
      orgId: '11111111-1111-1111-1111-111111111111',
    } as any);

    const mockWhere = vi.fn().mockResolvedValue(undefined);
    const mockSet = vi.fn().mockReturnValue({ where: mockWhere });
    vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);

    const res = await app.request(`/ai/sessions/${SESSION_ID}/flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'Inappropriate response' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    // Flagging is a moderation action → org-scoped lookup (SR5-09 opt-out).
    expect(getSession).toHaveBeenCalledWith(
      SESSION_ID,
      expect.any(Object),
      expect.objectContaining({ allowAnyOwnerInOrg: true }),
    );
    expect(mockSet).toHaveBeenCalledWith(
      expect.objectContaining({
        flaggedBy: 'user-1',
        flagReason: 'Inappropriate response',
      })
    );
    expect(mockSet.mock.calls.length).toBeGreaterThan(0);
    expect(mockSet.mock.calls[0]![0].flaggedAt).toBeInstanceOf(Date);
    expect(writeRouteAudit).toHaveBeenCalled();
  });

  it('POST /flag — flags a session without a reason', async () => {
    vi.mocked(getSession).mockResolvedValueOnce({
      id: SESSION_ID,
      orgId: '11111111-1111-1111-1111-111111111111',
    } as any);

    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    } as any);

    const res = await app.request(`/ai/sessions/${SESSION_ID}/flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
  });

  it('POST /flag — returns 404 for nonexistent session', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(null);

    const res = await app.request(`/ai/sessions/${SESSION_ID}/flag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'test' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe('Session not found');
  });

  // ============================================
  // DELETE /sessions/:id/flag
  // ============================================

  it('DELETE /flag — clears the flag with null values', async () => {
    vi.mocked(getSession).mockResolvedValueOnce({
      id: SESSION_ID,
      orgId: '11111111-1111-1111-1111-111111111111',
    } as any);

    const mockWhere = vi.fn().mockResolvedValue(undefined);
    const mockSet = vi.fn().mockReturnValue({ where: mockWhere });
    vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);

    const res = await app.request(`/ai/sessions/${SESSION_ID}/flag`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    expect(mockSet).toHaveBeenCalledWith({
      flaggedAt: null,
      flaggedBy: null,
      flagReason: null,
    });
    expect(writeRouteAudit).toHaveBeenCalled();
  });

  it('DELETE /flag — returns 404 for nonexistent session', async () => {
    vi.mocked(getSession).mockResolvedValueOnce(null);

    const res = await app.request(`/ai/sessions/${SESSION_ID}/flag`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe('Session not found');
  });
});

// ============================================
// GET /admin/sessions?flagged=true
// ============================================

describe('GET /ai/admin/sessions?flagged filter', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/ai', aiRoutes);
  });

  it('passes flagged filter to getSessionHistory', async () => {
    vi.mocked(getSessionHistory).mockResolvedValueOnce([]);

    const res = await app.request('/ai/admin/sessions?flagged=true&orgId=11111111-1111-1111-1111-111111111111', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(getSessionHistory).toHaveBeenCalledWith(
      '11111111-1111-1111-1111-111111111111',
      expect.objectContaining({ flagged: true }),
      { kind: 'all' },
      isOrgLoginContentCondition,
      expect.any(String),
    );
  });

  it('does not pass flagged filter when param absent', async () => {
    vi.mocked(getSessionHistory).mockResolvedValueOnce([]);

    const res = await app.request('/ai/admin/sessions?orgId=11111111-1111-1111-1111-111111111111', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(getSessionHistory).toHaveBeenCalledWith(
      '11111111-1111-1111-1111-111111111111',
      expect.objectContaining({ flagged: undefined }),
      { kind: 'all' },
      isOrgLoginContentCondition,
      expect.any(String),
    );
  });
});
