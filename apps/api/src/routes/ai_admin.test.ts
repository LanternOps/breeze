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
  topologyAuditSessionCondition: vi.fn(() => undefined),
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
    execute: vi.fn(),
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
    intentId: 'aiToolExecutions.intentId',
  },
  actionIntents: {
    id: 'actionIntents.id',
    result: 'actionIntents.result',
    executedAt: 'actionIntents.executedAt',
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
  scriptProposals: {
    id: 'scriptProposals.id',
    orgId: 'scriptProposals.orgId',
    createdAt: 'scriptProposals.createdAt',
  },
  scriptExecutions: {
    id: 'scriptExecutions.id',
    orgId: 'scriptExecutions.orgId',
    approvalMethod: 'scriptExecutions.approvalMethod',
    createdAt: 'scriptExecutions.createdAt',
  },
  aiScriptLaneState: {
    orgId: 'aiScriptLaneState.orgId',
    state: 'aiScriptLaneState.state',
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
}));

vi.mock('../services/aiCostTracker', () => ({
  getSessionHistory: vi.fn(),
  getUsageSummary: vi.fn(),
  getAggregateUsageSummary: vi.fn(),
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

vi.mock('../config/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/env')>();
  return { ...actual, aiScriptAuthoringEnabled: vi.fn(() => true) };
});

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('../services/effectiveSettings', () => ({
  assertNotLocked: vi.fn(),
}));

vi.mock('../services/aiToolRateLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/aiToolRateLimits')>()),
  resolveToolRateLimitMultiplier: vi.fn(),
}));

// #12421 W04: the tool-discovery report's row reads and registry view. Mocked
// so the route's own logic (gate, org check, window, response shape) is what
// is measured here; the reads are proven on real Postgres in
// aiToolDiscoveryAdminReport.integration.test.ts.
vi.mock('../services/aiToolDiscoveryInputs', () => ({
  readDiscoveryRows: vi.fn(),
  loadDiscoveryRegistry: vi.fn(),
}));

vi.mock('../services/aiBudgetAlerts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/aiBudgetAlerts')>();
  return { ...actual, evaluateAiBudgetThresholds: vi.fn().mockResolvedValue([]) };
});

import { aiRoutes } from './ai';
import { TOOL_DISCOVERY_READ_TIMEOUT_MS } from './aiToolDiscovery';
import { db } from '../db';
import { aiScriptAuthoringEnabled } from '../config/env';
import {
  createSession,
  getSession,
  listSessions,
  closeSession,
  getSessionMessages,
  searchSessions,
} from '../services/aiAgent';
import { getUsageSummary, getAggregateUsageSummary, updateBudget, getSessionHistory } from '../services/aiCostTracker';
import { evaluateAiBudgetThresholds } from '../services/aiBudgetAlerts';
import { assertNotLocked } from '../services/effectiveSettings';
import { resolveToolRateLimitMultiplier } from '../services/aiToolRateLimits';
import { streamingSessionManager } from '../services/streamingSessionManager';
import { runPreFlightChecks, abortActivePlan } from '../services/aiAgentSdk';
import { readDiscoveryRows, loadDiscoveryRegistry } from '../services/aiToolDiscoveryInputs';
import { withDbTransaction, withSystemDbAccessContext } from '../db';

const ORG_ID = 'org-111';
const SESSION_ID = '11111111-1111-1111-1111-111111111111';


/** The routes hand on the real content condition for an organization login, not "everything". */
const isOrgLoginContentCondition = {
  asymmetricMatch: (value: unknown) => {
    const text = JSON.stringify((value as { queryChunks?: unknown })?.queryChunks ?? null);
    return text.includes('session_user') && text.includes('topology_site_id');
  },
  toString: () => 'OrgLoginContentCondition',
};

describe('AI routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/ai', aiRoutes);
  });

  // ============================================
  // GET /usage
  // ============================================
  describe('GET /ai/usage', () => {
    it('returns usage summary for org-scoped user', async () => {
      vi.mocked(getUsageSummary).mockResolvedValueOnce({
        daily: { inputTokens: 100, outputTokens: 200, totalCostCents: 50, messageCount: 5 },
        monthly: { inputTokens: 1000, outputTokens: 2000, totalCostCents: 500, messageCount: 50 },
        budget: null,
        billedTo: 'partner_key',
      } as any);

      const res = await app.request('/ai/usage', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.daily.inputTokens).toBe(100);
      expect(body.monthly.messageCount).toBe(50);
      expect(body.billedTo).toBe('partner_key');
    });

    // ============================================
    // #4388 W04: the partner-wide credit pool
    // ============================================
    //
    // `credits` is the MSP's balance, shared across every one of its customer
    // orgs, so an organization-scoped token must never receive it. The mock
    // below stands in for a WARM cache: getUsageSummary hands back a balance
    // whenever the caller asked for one, so a `credits: null` in the response
    // is the ROUTE withholding it, not an empty cache.
    const CACHED_CREDITS = {
      remaining: 1240, includedBalance: 0, purchasedBalance: 1240, fetchedAt: '2026-09-01T00:00:00.000Z',
    };

    function mockWarmCreditCache() {
      vi.mocked(getUsageSummary).mockImplementation(
        (async (_orgId: string, options?: { includeCredits?: boolean }) => ({
          daily: { inputTokens: 0, outputTokens: 0, totalCostCents: 0, messageCount: 0 },
          monthly: { inputTokens: 0, outputTokens: 0, totalCostCents: 0, messageCount: 0 },
          budget: null,
          billedTo: 'platform',
          catalogEndpointName: null,
          credits: options?.includeCredits ? CACHED_CREDITS : null,
          alerts: { fired: [] },
        })) as unknown as typeof getUsageSummary,
      );
    }

    async function authAs(scope: 'organization' | 'partner' | 'system') {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
          scope,
          partnerId: scope === 'organization' ? null : 'partner-1',
          orgId: ORG_ID,
          accessibleOrgIds: [ORG_ID],
          orgCondition: () => undefined,
          canAccessOrg: () => true,
        });
        return next();
      });
    }

    it('withholds the partner-wide credit pool from an organization-scoped token', async () => {
      mockWarmCreditCache();
      await authAs('organization');

      const res = await app.request('/ai/usage', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).credits).toBeNull();
      expect(getUsageSummary).toHaveBeenCalledWith(ORG_ID, { includeCredits: false });
    });

    it('returns the credit balance to a partner-scoped token', async () => {
      mockWarmCreditCache();
      await authAs('partner');

      const res = await app.request('/ai/usage', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).credits).toEqual(CACHED_CREDITS);
      expect(getUsageSummary).toHaveBeenCalledWith(ORG_ID, { includeCredits: true });
    });

    it('returns the credit balance to a system-scoped token', async () => {
      mockWarmCreditCache();
      await authAs('system');

      const res = await app.request('/ai/usage', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).credits).toEqual(CACHED_CREDITS);
      expect(getUsageSummary).toHaveBeenCalledWith(ORG_ID, { includeCredits: true });
    });

    it('returns 403 when accessing other org', async () => {
      const res = await app.request('/ai/usage?orgId=other-org', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(403);
    });

    // #4388: the no-orgId branch (system/partner users with no specific org)
    // never calls getUsageSummary, so it has its own literal response shape.
    // alerts.fired must still be present (empty) so callers can read
    // `usage.alerts.fired` unconditionally across every /ai/usage response.
    it('returns alerts.fired as an empty array when there is no orgId to resolve', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'admin-1', email: 'admin@example.com' },
          scope: 'system',
          orgId: null,
          accessibleOrgIds: null,
          canAccessOrg: () => true,
        });
        return next();
      });

      // #9667: no-org requests now aggregate across accessible orgs.
      vi.mocked(getAggregateUsageSummary).mockResolvedValueOnce({
        daily: { inputTokens: 0, outputTokens: 0, totalCostCents: 0, messageCount: 0 },
        monthly: { inputTokens: 0, outputTokens: 0, totalCostCents: 0, messageCount: 0 },
        budget: null,
        billedTo: 'platform',
        credits: null,
        alerts: { fired: [] },
      } as never);

      const res = await app.request('/ai/usage', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.budget).toBeNull();
      expect(body.alerts).toEqual({ fired: [] });
      expect(getAggregateUsageSummary).toHaveBeenCalledWith(null);
      expect(getUsageSummary).not.toHaveBeenCalled();
    });
  });

  // ============================================
  // PUT /budget
  // ============================================
  describe('PUT /ai/budget', () => {
    it('updates budget settings', async () => {
      vi.mocked(updateBudget).mockResolvedValueOnce(undefined);

      const res = await app.request('/ai/budget', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          enabled: true,
          monthlyBudgetCents: 10000,
          approvalMode: 'per_step',
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(updateBudget).toHaveBeenCalledWith(
        ORG_ID,
        expect.objectContaining({ enabled: true, monthlyBudgetCents: 10000 })
      );
      expect(evaluateAiBudgetThresholds).toHaveBeenCalledWith(ORG_ID);
    });

    it('rejects invalid approval mode', async () => {
      const res = await app.request('/ai/budget', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ approvalMode: 'invalid_mode' }),
      });

      expect(res.status).toBe(400);
    });

    it('returns 403 when accessing other org budget', async () => {
      const res = await app.request('/ai/budget?orgId=other-org', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ enabled: true }),
      });

      expect(res.status).toBe(403);
    });

    it('rejects an alert threshold outside 1..99', async () => {
      const res = await app.request('/ai/budget', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ alertThresholdPercents: [50, 100] }),
      });

      expect(res.status).toBe(400);
    });

    it('stores normalised alert thresholds', async () => {
      vi.mocked(updateBudget).mockResolvedValueOnce(undefined);

      const res = await app.request('/ai/budget', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ alertThresholdPercents: [95, 50, 50] }),
      });

      expect(res.status).toBe(200);
      expect(updateBudget).toHaveBeenCalledWith(
        ORG_ID,
        expect.objectContaining({ alertThresholdPercents: [50, 95] })
      );
    });

    // #6476 — the multiplier can only raise limits; the API rejects anything
    // outside the 1–10 integer range rather than clamping it.
    it.each([0, -1, 11, 2.5])('rejects toolRateLimitMultiplier %s', async (m) => {
      const res = await app.request('/ai/budget', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ toolRateLimitMultiplier: m }),
      });

      expect(res.status).toBe(400);
      expect(updateBudget).not.toHaveBeenCalled();
    });

    it('accepts null for every field, to put it back to its default', async () => {
      vi.mocked(updateBudget).mockResolvedValueOnce(undefined);
      const cleared = {
        enabled: null, monthlyBudgetCents: null, dailyBudgetCents: null, maxTurnsPerSession: null,
        messagesPerMinutePerUser: null, messagesPerHourPerOrg: null, approvalMode: null,
        alertThresholdPercents: null, toolRateLimitMultiplier: null,
      };

      const res = await app.request('/ai/budget', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(cleared),
      });

      expect(res.status).toBe(200);
      expect(updateBudget).toHaveBeenCalledWith(ORG_ID, cleared);
    });

    it('stores a valid toolRateLimitMultiplier and checks the partner lock for it', async () => {
      vi.mocked(updateBudget).mockResolvedValueOnce(undefined);

      const res = await app.request('/ai/budget', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ toolRateLimitMultiplier: 3 }),
      });

      expect(res.status).toBe(200);
      expect(assertNotLocked).toHaveBeenCalledWith(ORG_ID, 'aiBudgets', { toolRateLimitMultiplier: 3 });
      expect(updateBudget).toHaveBeenCalledWith(ORG_ID, { toolRateLimitMultiplier: 3 });
    });

    it('checks the partner lock against the normalised thresholds, not the raw submitted order (finding #2a)', async () => {
      // assertNotLocked (services/effectiveSettings.ts) compares with
      // isDeepStrictEqual, which is array-order-sensitive. Passing the raw body
      // means a partner-locked [50, 80, 95] would 403 a legitimate no-op resubmit
      // sent as [95, 50, 80] purely on array order.
      vi.mocked(updateBudget).mockResolvedValueOnce(undefined);

      const res = await app.request('/ai/budget', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ alertThresholdPercents: [95, 50, 80] }),
      });

      expect(res.status).toBe(200);
      expect(assertNotLocked).toHaveBeenCalledWith(
        ORG_ID,
        'aiBudgets',
        expect.objectContaining({ alertThresholdPercents: [50, 80, 95] })
      );
    });
  });

  // ============================================
  // GET /admin/sessions
  // ============================================
  describe('GET /ai/admin/sessions', () => {
    it('returns session history', async () => {
      vi.mocked(getSessionHistory).mockResolvedValueOnce([
        { id: SESSION_ID, title: 'Test Session' },
      ] as any);

      const res = await app.request(`/ai/admin/sessions?orgId=${ORG_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
    });

    it('returns empty data when no orgId for system user', async () => {
      // Override auth to system scope without orgId
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'admin-1', email: 'admin@example.com' },
          scope: 'system',
          orgId: null,
          accessibleOrgIds: null,
          canAccessOrg: () => true,
        });
        return next();
      });

      const res = await app.request('/ai/admin/sessions', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
    });

    it('passes flagged filter', async () => {
      vi.mocked(getSessionHistory).mockResolvedValueOnce([]);

      await app.request(`/ai/admin/sessions?orgId=${ORG_ID}&flagged=true`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(getSessionHistory).toHaveBeenCalledWith(
        ORG_ID,
        expect.objectContaining({ flagged: true }),
        { kind: 'all' },
        isOrgLoginContentCondition,
        expect.any(String),
      );
    });
  });

  // ============================================
  // GET /admin/security-events
  // ============================================
  describe('GET /ai/admin/security-events', () => {
    it('returns security events', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([
                {
                  id: 'event-1',
                  timestamp: new Date(),
                  action: 'ai.security.injection_detected',
                  actorType: 'user',
                  actorEmail: 'test@example.com',
                  resourceType: 'ai_session',
                  resourceId: SESSION_ID,
                  result: 'blocked',
                  errorMessage: null,
                  details: {},
                },
              ]),
            }),
          }),
        }),
      } as any);

      const res = await app.request(`/ai/admin/security-events?orgId=${ORG_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].action).toContain('ai.security');
    });

    it('redacts secrets persisted in audit details before serialising (#6577)', async () => {
      // Historical rows (pre write-side sanitiser) and direct createAuditLog
      // writers can hold raw tool input in details.
      const planted = 'ghp_PLANTEDsecretTOKENvalue6577abcdef';
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([
                {
                  id: 'event-2',
                  timestamp: new Date(),
                  action: 'ai.tool.manage_backup_configs',
                  actorType: 'user',
                  actorEmail: 'test@example.com',
                  resourceType: 'ai_session',
                  resourceId: SESSION_ID,
                  result: 'success',
                  errorMessage: null,
                  details: {
                    toolInput: {
                      providerConfig: { accessKey: planted, secretKey: planted },
                      apiToken: planted,
                      note: `Authorization: Bearer ${planted}`,
                    },
                    durationMs: 12,
                  },
                },
              ]),
            }),
          }),
        }),
      } as any);

      const res = await app.request(`/ai/admin/security-events?orgId=${ORG_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(planted);
      const body = JSON.parse(text);
      expect(body.data[0].details.toolInput.providerConfig.secretKey).toBe('[REDACTED]');
      expect(body.data[0].details.toolInput.apiToken).toBe('[REDACTED]');
      // Non-secret fields survive.
      expect(body.data[0].details.durationMs).toBe(12);
    });

    it('returns 403 for unauthorized org access', async () => {
      const res = await app.request('/ai/admin/security-events?orgId=other-org', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(403);
    });
  });

  // ============================================
  // GET /admin/tool-executions
  // ============================================
  describe('GET /ai/admin/tool-executions', () => {
    it('returns empty analytics when no orgId', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'admin-1', email: 'admin@example.com' },
          scope: 'system',
          orgId: null,
          accessibleOrgIds: null,
          canAccessOrg: () => true,
        });
        return next();
      });

      const res = await app.request('/ai/admin/tool-executions', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.summary.total).toBe(0);
      expect(body.timeSeries).toEqual([]);
      expect(body.executions).toEqual([]);
    });

    it('action-requests asks for an organization when none is chosen, and reads nothing', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', { user: { id: 'admin-1', email: 'admin@example.com' }, scope: 'partner', orgId: null, accessibleOrgIds: [], canAccessOrg: () => true });
        return next();
      });
      const before = vi.mocked(db.select).mock.calls.length;
      const res = await app.request('/ai/admin/action-requests', { headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: [], truncated: false, completeSince: null, organizationRequired: true });
      expect(vi.mocked(db.select).mock.calls.length).toBe(before);
    });

    it('returns 400 for invalid since date', async () => {
      const res = await app.request(`/ai/admin/tool-executions?orgId=${ORG_ID}&since=not-a-date`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain("Invalid 'since' date");
    });

    it('returns 403 for unauthorized org access', async () => {
      const res = await app.request('/ai/admin/tool-executions?orgId=other-org', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(403);
    });

    it('selects intentId and tempPasswordState for the executions list', async () => {
      // Generic chainable query-builder mock: every chain method (including
      // leftJoin, added for the actionIntents join) returns the same
      // thenable object, so it resolves to `result` regardless of which
      // method is last in the real query's chain.
      const makeChainMock = (result: unknown[]) => {
        const chain: any = {};
        chain.from = vi.fn(() => chain);
        chain.innerJoin = vi.fn(() => chain);
        chain.leftJoin = vi.fn(() => chain);
        chain.where = vi.fn(() => chain);
        chain.groupBy = vi.fn(() => chain);
        chain.orderBy = vi.fn(() => chain);
        chain.limit = vi.fn(() => chain);
        chain.then = (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject);
        return chain;
      };

      vi.mocked(db.select)
        .mockReturnValueOnce(makeChainMock([
          { toolName: 'reset_password', status: 'completed', date: '2026-10-29', count: 1, durationMsSum: '10', durationMsCount: 1 },
        ]))
        .mockReturnValueOnce(
          makeChainMock([
            {
              id: 'exec-1',
              sessionId: SESSION_ID,
              toolName: 'reset_password',
              status: 'completed',
              toolInput: { providerConfig: { secretKey: 'synthetic-secret' } },
              approvedBy: null,
              approvedAt: null,
              durationMs: 100,
              errorMessage: null,
              createdAt: new Date(),
              completedAt: new Date(),
              intentId: 'intent-1',
              tempPasswordState: 'available',
              contentVisible: true,
            },
            { id: 'exec-2', sessionId: SESSION_ID, toolName: 'manage_tickets', status: 'failed', toolInput: { subject: 'marker' }, errorMessage: 'marker', contentVisible: false },
            { id: 'exec-3', sessionId: SESSION_ID, toolName: 'manage_tickets', status: 'failed', toolInput: {}, errorMessage: null, contentVisible: false, requestEnd: { status: 'failed', errorCode: 'tool_returned_error', error: 'marker' } },
            { id: 'exec-4', sessionId: SESSION_ID, toolName: 'manage_tickets', status: 'failed', toolInput: {}, errorMessage: null, contentVisible: true, requestEnd: { status: 'failed', errorCode: 'tool_returned_error', error: 'shown reason' } },
          ])
        );

      const res = await app.request(`/ai/admin/tool-executions?orgId=${ORG_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.executions[0].intentId).toBe('intent-1');
      expect(body.executions[0].tempPasswordState).toBe('available');
      expect(body.executions[0].toolInput.providerConfig.secretKey).toBe('[REDACTED]');
      expect(body.executions[0]).toMatchObject({ contentWithheld: false });
      expect(body.executions[0]).not.toHaveProperty('contentVisible');
      // Text the caller may not read is left out; what ran and how it ended stays.
      expect(body.executions[1]).toMatchObject({ toolName: 'manage_tickets', status: 'failed', toolInput: null, errorMessage: null, contentWithheld: true });
      expect(JSON.stringify(body)).not.toContain('marker');
      // The same for the text of the request behind the call.
      expect(body.executions[2]).toMatchObject({ errorMessage: null, contentWithheld: true });
      expect(body.executions[3]).toMatchObject({ contentWithheld: false });
      expect(body.executions[3].errorMessage).toContain('shown reason');
      expect(body.executions[2]).not.toHaveProperty('requestEnd');

      const selectCalls = vi.mocked(db.select).mock.calls;
      const execFields = selectCalls[selectCalls.length - 1]![0] as Record<string, unknown>;
      expect(execFields).toHaveProperty('intentId');
      expect(execFields).toHaveProperty('tempPasswordState');
    });
  });

  describe('GET /ai/admin/tool-executions refusal series (#10411)', () => {
    const makeChainMock = (result: unknown[]) => {
      const chain: any = {};
      for (const m of ['from', 'innerJoin', 'leftJoin', 'where', 'groupBy', 'orderBy', 'limit']) chain[m] = vi.fn(() => chain);
      chain.then = (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject);
      return chain;
    };

    it('reports platform refusals as their own daily series, apart from approval rejections', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(makeChainMock([
          { toolName: 'run_script', status: 'rejected', date: '2026-10-29', count: '1', durationMsSum: null, durationMsCount: '0' },
          { toolName: 'run_script', status: 'refused', date: '2026-10-29', count: '3', durationMsSum: null, durationMsCount: '0' },
        ]))
        .mockReturnValueOnce(makeChainMock([]));

      const res = await app.request(`/ai/admin/tool-executions?orgId=${ORG_ID}`, { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.summary.byStatus).toEqual({ rejected: 1, refused: 3 });
      expect(body.timeSeries).toEqual([{ date: '2026-10-29', completed: 0, failed: 0, rejected: 1, refused: 3 }]);
    });
  });

  describe('M4-D2 pinned-site filter on the admin analytics reads', () => {
    const makeChainMock = (result: unknown[]) => {
      const chain: any = {};
      for (const m of ['from', 'innerJoin', 'leftJoin', 'where', 'groupBy', 'orderBy', 'limit']) chain[m] = vi.fn(() => chain);
      chain.then = (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject);
      return chain;
    };

    it('tool-executions applies the caller\'s site condition to every query, before aggregation and LIMIT', async () => {
      const { resolveTopologySessionVisibility, topologySessionCondition } = await import('../services/topology/aiSessionAccess');
      const visibility = { kind: 'sites' as const, siteIds: ['site-b'] };
      vi.mocked(resolveTopologySessionVisibility).mockResolvedValueOnce(visibility);
      const SITE_FILTER = { sentinel: 'site-filter' };
      vi.mocked(topologySessionCondition).mockReturnValueOnce(SITE_FILTER as never);
      const chains = [makeChainMock([]), makeChainMock([])];
      const before = vi.mocked(db.select).mock.calls.length;
      for (const chain of chains) vi.mocked(db.select).mockReturnValueOnce(chain);

      const res = await app.request(`/ai/admin/tool-executions?orgId=${ORG_ID}`, { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      // One read for every figure, one for the list.
      expect(vi.mocked(db.select).mock.calls.length - before).toBe(2);
      expect(topologySessionCondition).toHaveBeenCalledWith(visibility);
      for (const chain of chains) {
        expect(JSON.stringify(chain.where.mock.calls[0])).toContain('site-filter');
      }
    });

    it('security-events applies the fail-closed audit-row condition for the caller visibility, before LIMIT', async () => {
      const { resolveTopologySessionVisibility, topologyAuditSessionCondition } = await import('../services/topology/aiSessionAccess');
      const visibility = { kind: 'none' as const };
      vi.mocked(resolveTopologySessionVisibility).mockResolvedValueOnce(visibility);
      const AUDIT_FILTER = { sentinel: 'audit-session-filter' };
      vi.mocked(topologyAuditSessionCondition).mockReturnValueOnce(AUDIT_FILTER as never);
      const chain = makeChainMock([]);
      vi.mocked(db.select).mockReturnValueOnce(chain);

      const res = await app.request(`/ai/admin/security-events?orgId=${ORG_ID}`, { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect(topologyAuditSessionCondition).toHaveBeenCalledWith(visibility);
      expect(JSON.stringify(chain.where.mock.calls[0])).toContain('audit-session-filter');
    });
  });

  describe('GET /ai/admin/script-proposals-metrics', () => {
    const makeChainMock = (result: unknown[]) => {
      const chain: any = {};
      chain.from = vi.fn(() => chain);
      chain.where = vi.fn(() => chain);
      chain.groupBy = vi.fn(() => chain);
      chain.orderBy = vi.fn(() => chain);
      chain.limit = vi.fn(() => chain);
      chain.then = (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject);
      return chain;
    };

    it('requires access to the requested org', async () => {
      const res = await app.request('/ai/admin/script-proposals-metrics?orgId=other-org-id', {
        headers: { Authorization: 'Bearer test-token' },
      });
      expect(res.status).toBe(403);
    });

    it('404s with feature_disabled when the wave flag is off', async () => {
      vi.mocked(aiScriptAuthoringEnabled).mockReturnValueOnce(false);
      const res = await app.request(`/ai/admin/script-proposals-metrics?orgId=${ORG_ID}`, {
        headers: { Authorization: 'Bearer test-token' },
      });
      expect(res.status).toBe(404);
      expect((await res.json()).error).toBe('feature_disabled');
      // No DB access at all — the gate is the first statement in the handler.
      expect(db.select).not.toHaveBeenCalled();
    });

    it('returns the full shape (including unattendedRuns/laneState) even with no orgId', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'admin-1', email: 'admin@example.com' },
          scope: 'system', orgId: null, accessibleOrgIds: null, canAccessOrg: () => true,
        });
        return next();
      });
      const res = await app.request('/ai/admin/script-proposals-metrics', {
        headers: { Authorization: 'Bearer test-token' },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      // Same keys as the populated branch — ScriptProposalsPanel keys card
      // visibility on `!== undefined`, so a partial shape here would silently
      // drop the unattended-run/lane-state cards for a partner/system caller.
      expect(body.scriptProposals).toEqual({
        perDay: [], unattendedRuns: 0, laneState: null,
        reviewerDisagreements: { humanRejectedAfterApprove: 0, humanApprovedAfterReject: 0 },
      });
    });

    it('returns 400 for an invalid since date', async () => {
      const res = await app.request(`/ai/admin/script-proposals-metrics?orgId=${ORG_ID}&since=not-a-date`, {
        headers: { Authorization: 'Bearer test-token' },
      });
      expect(res.status).toBe(400);
    });

    it('returns per-day proposal counts and reviewer-disagreement counts for the org', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(
          makeChainMock([
            { date: '2026-09-10', count: 3 },
            { date: '2026-09-11', count: 1 },
          ]) as never,
        )
        // unattendedRuns count
        .mockReturnValueOnce(makeChainMock([{ count: 0 }]) as never)
        // laneState row
        .mockReturnValueOnce(makeChainMock([]) as never);
      vi.mocked(db.execute).mockResolvedValueOnce({
        rows: [{ humanRejectedAfterApprove: '2', humanApprovedAfterReject: '1' }],
      } as never);

      const res = await app.request(`/ai/admin/script-proposals-metrics?orgId=${ORG_ID}`, {
        headers: { Authorization: 'Bearer test-token' },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.scriptProposals.perDay).toEqual([
        { date: '2026-09-10', count: 3 },
        { date: '2026-09-11', count: 1 },
      ]);
      expect(body.scriptProposals.reviewerDisagreements).toEqual({
        humanRejectedAfterApprove: 2,
        humanApprovedAfterReject: 1,
      });
    });

    it('defaults reviewer disagreements to 0 when db.execute returns no row', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(makeChainMock([]) as never)
        .mockReturnValueOnce(makeChainMock([{ count: 0 }]) as never)
        .mockReturnValueOnce(makeChainMock([]) as never);
      vi.mocked(db.execute).mockResolvedValueOnce({ rows: [] } as never);

      const res = await app.request(`/ai/admin/script-proposals-metrics?orgId=${ORG_ID}`, {
        headers: { Authorization: 'Bearer test-token' },
      });
      const body = await res.json();
      expect(body.scriptProposals.reviewerDisagreements).toEqual({
        humanRejectedAfterApprove: 0,
        humanApprovedAfterReject: 0,
      });
    });

    it('includes unattendedRuns and laneState once the W04 lane tables exist', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(makeChainMock([]) as never)
        // unattendedRuns count
        .mockReturnValueOnce(makeChainMock([{ count: 4 }]) as never)
        // laneState row
        .mockReturnValueOnce(makeChainMock([{ state: 'open' }]) as never);
      vi.mocked(db.execute).mockResolvedValueOnce({
        rows: [{ humanRejectedAfterApprove: '0', humanApprovedAfterReject: '0' }],
      } as never);

      const res = await app.request(`/ai/admin/script-proposals-metrics?orgId=${ORG_ID}`, {
        headers: { Authorization: 'Bearer test-token' },
      });
      const body = await res.json();
      expect(body.scriptProposals.unattendedRuns).toBe(4);
      expect(body.scriptProposals.laneState).toBe('open');
    });

    it('reports laneState null when the org has no lane-state row', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(makeChainMock([]) as never)
        .mockReturnValueOnce(makeChainMock([{ count: 0 }]) as never)
        .mockReturnValueOnce(makeChainMock([]) as never);
      vi.mocked(db.execute).mockResolvedValueOnce({
        rows: [{ humanRejectedAfterApprove: '0', humanApprovedAfterReject: '0' }],
      } as never);

      const res = await app.request(`/ai/admin/script-proposals-metrics?orgId=${ORG_ID}`, {
        headers: { Authorization: 'Bearer test-token' },
      });
      const body = await res.json();
      expect(body.scriptProposals.laneState).toBeNull();
    });
  });

});

describe('GET /ai/tool-rate-limits (#6476)', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/ai', aiRoutes);
  });

  it('serves the effective limits for the org, scaled by its multiplier', async () => {
    vi.mocked(resolveToolRateLimitMultiplier).mockResolvedValueOnce(3);

    const res = await app.request('/ai/tool-rate-limits', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(resolveToolRateLimitMultiplier).toHaveBeenCalledWith({ orgId: ORG_ID, partnerId: null });
    expect(body.multiplier).toBe(3);
    const runScript = body.limits.find((l: { toolName: string }) => l.toolName === 'run_script');
    expect(runScript).toMatchObject({ baseLimit: 5, limit: 15, windowSeconds: 300 });
  });

  it('serves the shipped limits at multiplier 1', async () => {
    vi.mocked(resolveToolRateLimitMultiplier).mockResolvedValueOnce(1);

    const res = await app.request('/ai/tool-rate-limits', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    const body = await res.json();
    for (const row of body.limits) expect(row.limit).toBe(row.baseLimit);
  });

  it('403s for an org the caller cannot access', async () => {
    const res = await app.request('/ai/tool-rate-limits?orgId=other-org', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    expect(resolveToolRateLimitMultiplier).not.toHaveBeenCalled();
  });
});

// ============================================
// GET /admin/tool-discovery (#12421 W04)
// ============================================
describe('GET /ai/admin/tool-discovery', () => {
  const ORG_A = '00000000-0000-4000-8000-00000000000a';
  const ORG_B = '00000000-0000-4000-8000-00000000000b';
  const SESSION_A = '00000000-0000-4000-8000-000000000001';
  const MESSAGE_A = '00000000-0000-4000-8000-000000000002';
  const ADMIN_REPORT_KEYS = [
    'searchesPerTurn', 'emptySearchRate', 'turns', 'searches', 'topEmptyQueries', 'neverDiscovered',
    'discoveredNotCalled', 'perTool', 'searchHintCandidates', 'e1', 'e2',
  ];
  let app: Hono;

  async function authAsOrg(orgId: string, canAccess: string[] = [orgId]) {
    const { authMiddleware } = await import('../middleware/auth');
    vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
        scope: 'organization',
        partnerId: null,
        orgId,
        accessibleOrgIds: canAccess,
        orgCondition: () => undefined,
        canAccessOrg: (id: string) => canAccess.includes(id),
      });
      return next();
    });
  }

  function fixtureRows() {
    const at = new Date(Date.now() - 60_000);
    const base = {
      sessionId: SESSION_A, turnMessageId: MESSAGE_A, toolUseId: null, roundTripId: null, surface: 'chat',
      surfaceFingerprint: 'fp-1', query: null, maxResults: null, selectMode: null, resultToolNames: [] as string[],
      calledToolNames: [] as string[], totalDeferred: null, empty: null, searches: null, searchOnlyRoundTrips: null,
      workRoundTrips: null, firstCallAfterSearches: null, aborted: null, createdAt: at,
    };
    const search = { ...base, id: 's-1', kind: 'search' as const, query: 'restart the print spooler', empty: true, maxResults: 5, selectMode: false };
    const turn = { ...base, id: 't-1', kind: 'turn' as const, searches: 1, searchOnlyRoundTrips: 1, workRoundTrips: 1, firstCallAfterSearches: 1, aborted: false };
    return {
      searchEvents: [search, turn],
      turnRows: [turn],
      executions: [{
        id: 'e-1', sessionId: SESSION_A, toolName: 'query_devices', status: 'completed', errorMessage: null,
        discovery: 'always_loaded', toolUseId: 'toolu_1', toolInput: { status: 'online' }, createdAt: at,
      }],
      droppedResults: [],
      userTurns: [{ sessionId: SESSION_A, messageId: MESSAGE_A, createdAt: new Date(at.getTime() - 1000) }],
      sessions: [{ id: SESSION_A, orgId: ORG_A }],
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/ai', aiRoutes);
    vi.mocked(readDiscoveryRows).mockResolvedValue(fixtureRows() as never);
    // The prior statement_timeout the bounded read restores (pg_settings, ms).
    vi.mocked(db.execute).mockResolvedValue([{ prior_ms: 0 }] as never);
    vi.mocked(loadDiscoveryRegistry).mockResolvedValue({
      registry: {
        allToolNames: ['query_devices', 'manage_services', 'never_seen'],
        searchHints: new Map([['manage_services', 'windows services restart']]),
        alwaysLoad: new Set(['query_devices']),
      },
      isEscalatedCall: () => false,
      actionInputKey: () => 'action',
    });
  });

  const get = (path: string) => app.request(path, { headers: { Authorization: 'Bearer token' } });

  it('200: the body has exactly the report keys the plan lists, never the raw candidates', async () => {
    await authAsOrg(ORG_A);
    const res = await get(`/ai/admin/tool-discovery?orgId=${ORG_A}`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual([...ADMIN_REPORT_KEYS].sort());
    expect(body).not.toHaveProperty('candidates');
    expect(body.turns).toBe(1);
    expect(body.searches).toBe(1);
    expect(body.emptySearchRate).toBe(1);
    // Per-org mode: the caller holds ai_sessions:read_all for this org, so the
    // empty queries are returned (spec §3.5).
    expect(body.topEmptyQueries).toEqual([{ query: 'restart the print spooler', count: 1 }]);
    expect(body.perTool.map((t: { tool: string }) => t.tool)).toEqual(['query_devices']);
    expect(body.neverDiscovered).toEqual(['manage_services', 'never_seen']);
  });

  it('reads the rows for the requested org and window, with the caller site condition, under the request context', async () => {
    const { resolveTopologySessionVisibility, topologySessionCondition } = await import('../services/topology/aiSessionAccess');
    const visibility = { kind: 'sites' as const, siteIds: ['site-b'] };
    vi.mocked(resolveTopologySessionVisibility).mockResolvedValueOnce(visibility);
    const SITE_FILTER = { sentinel: 'site-filter' };
    vi.mocked(topologySessionCondition).mockReturnValueOnce(SITE_FILTER as never);
    await authAsOrg(ORG_A);
    const since = '2026-11-01T00:00:00.000Z';
    const until = '2026-11-08T00:00:00.000Z';

    const res = await get(`/ai/admin/tool-discovery?orgId=${ORG_A}&since=${since}&until=${until}`);

    expect(res.status).toBe(200);
    expect(topologySessionCondition).toHaveBeenCalledWith(visibility);
    expect(readDiscoveryRows).toHaveBeenCalledTimes(1);
    expect(readDiscoveryRows).toHaveBeenCalledWith({
      sessions: { orgId: ORG_A, condition: SITE_FILTER, contentVisible: isOrgLoginContentCondition },
      since: new Date(since),
      until: new Date(until),
    });
    // The W01 CLI loader reads in system scope; the route must not: RLS
    // applies as the caller.
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });

  it('defaults to the caller org and the last 7 days', async () => {
    await authAsOrg(ORG_A);
    const before = Date.now();
    const res = await get('/ai/admin/tool-discovery');

    expect(res.status).toBe(200);
    const arg = vi.mocked(readDiscoveryRows).mock.calls[0]![0];
    expect(arg.sessions).toEqual({ orgId: ORG_A, condition: undefined, contentVisible: isOrgLoginContentCondition });
    const span = arg.until.getTime() - arg.since.getTime();
    expect(span).toBe(7 * 24 * 3600 * 1000);
    expect(arg.until.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('403 for an org the caller cannot access, before any read', async () => {
    await authAsOrg(ORG_A);
    const res = await get(`/ai/admin/tool-discovery?orgId=${ORG_B}`);

    expect(res.status).toBe(403);
    expect(readDiscoveryRows).not.toHaveBeenCalled();
  });

  it.each([
    ['since=notadate', "Invalid 'since'"],
    ['until=notadate', "Invalid 'until'"],
    ['since=2026-11-08T00:00:00Z&until=2026-11-01T00:00:00Z', "'since' must not be after 'until'"],
    // The longest dashboard range is 30 days; a wider window is refused, so an
    // unbounded scan cannot be asked for from a query parameter.
    ['since=2026-01-01T00:00:00Z&until=2026-11-01T00:00:00Z', 'at most 31 days'],
    ['since=2026-10-01T00:00:00Z&until=2026-11-01T00:00:01Z', 'at most 31 days'],
    // A year JS accepts but Postgres cannot store must be a 400, not a 500 from the read.
    ['since=-010000-01-01T00:00:00Z&until=-010000-01-02T00:00:00Z', "Invalid 'until'"],
    ['orgId=not-a-uuid', "Invalid 'orgId'"],
    [`fingerprint=${'x'.repeat(65)}`, "Invalid 'fingerprint'"],
  ])('400 for %s, before any read', async (query, message) => {
    await authAsOrg(ORG_A);
    const res = await get(`/ai/admin/tool-discovery?${query}`);

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain(message);
    expect(readDiscoveryRows).not.toHaveBeenCalled();
  });

  it('caps the word list and the E2 shapes so the body stays bounded', async () => {
    const rows = fixtureRows();
    const at = rows.searchEvents[0]!.createdAt;
    // 40 distinct empty queries, each with a distinct hint-candidate word.
    const words = Array.from({ length: 40 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}x`);
    rows.searchEvents.push(...words.map((w, i) => ({ ...rows.searchEvents[0]!, id: `s-extra-${i}`, query: w, createdAt: at })) as typeof rows.searchEvents);
    // 30 fleet-shaped questions (>= 10 calls each), each with its own query_devices filter field: 30 distinct E2 shapes.
    const base = at.getTime() - 10 * 60_000;
    for (let q = 0; q < 30; q++) {
      const messageId = `00000000-0000-4000-8000-0000000001${String(q).padStart(2, '0')}`;
      rows.userTurns.push({ sessionId: SESSION_A, messageId, createdAt: new Date(base + q * 10_000) });
      for (let c = 0; c < 10; c++) {
        rows.executions.push({
          ...rows.executions[0]!, id: `e-${q}-${c}`, toolName: 'query_devices', toolUseId: `toolu_${q}_${c}`,
          toolInput: { [`field${q}`]: 'x' } as never, createdAt: new Date(base + q * 10_000 + c + 1),
        });
      }
    }
    vi.mocked(readDiscoveryRows).mockResolvedValueOnce(rows as never);
    await authAsOrg(ORG_A);

    const body = await (await get('/ai/admin/tool-discovery')).json();
    expect(body.searchHintCandidates).toHaveLength(25);
    expect(body.e2.fleetShapedQuestions).toBe(30);
    expect(body.e2.shapes).toHaveLength(20);
  });

  it('accepts a window of exactly 31 days', async () => {
    await authAsOrg(ORG_A);
    const res = await get('/ai/admin/tool-discovery?since=2026-10-01T00:00:00Z&until=2026-11-01T00:00:00Z');
    expect(res.status).toBe(200);
  });

  it('forwards a fingerprint filter to the aggregation', async () => {
    await authAsOrg(ORG_A);
    const res = await get('/ai/admin/tool-discovery?fingerprint=other-fp');

    expect(res.status).toBe(200);
    const body = await res.json();
    // The fixture's only turn carries fp-1, so filtering on another fingerprint empties the aggregates.
    expect(body.turns).toBe(0);
    expect(body.perTool).toEqual([]);
  });

  it('runs the reads in a savepoint under a SET LOCAL time limit, then puts the prior limit back', async () => {
    await authAsOrg(ORG_A);
    const res = await get('/ai/admin/tool-discovery');

    expect(res.status).toBe(200);
    expect(withDbTransaction).toHaveBeenCalledTimes(1);
    const statements = vi.mocked(db.execute).mock.calls.map(([q]) => JSON.stringify(q));
    expect(statements.some((q) => q.includes(`SET LOCAL statement_timeout = ${TOOL_DISCOVERY_READ_TIMEOUT_MS}`))).toBe(true);
    expect(statements.some((q) => q.includes('SET LOCAL statement_timeout = 0'))).toBe(true);
    expect(statements.some((q) => /SET statement_timeout/.test(q))).toBe(false);
  });

  it('503 report_timeout when a read is cancelled (57014), with nothing else in the body', async () => {
    vi.mocked(readDiscoveryRows).mockRejectedValueOnce(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
    await authAsOrg(ORG_A);
    const res = await get('/ai/admin/tool-discovery');

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'The tool-discovery report took too long to build', code: 'report_timeout' });
  });

  it('any other read failure is not reported as a timeout (control)', async () => {
    vi.mocked(readDiscoveryRows).mockRejectedValueOnce(Object.assign(new Error('relation does not exist'), { code: '42P01' }));
    await authAsOrg(ORG_A);
    const res = await get('/ai/admin/tool-discovery');

    expect(res.status).toBe(500);
  });

  it('a partner/system caller with no org gets 400 org_required, not an empty report, and no read', async () => {
    const { authMiddleware } = await import('../middleware/auth');
    vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'admin-1', email: 'admin@example.com' },
        scope: 'system', orgId: null, accessibleOrgIds: null, canAccessOrg: () => true,
      });
      return next();
    });

    const res = await get('/ai/admin/tool-discovery');

    // An all-zero report here would read as "no AI activity" for an org nobody chose.
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('org_required');
    expect(body).not.toHaveProperty('turns');
    expect(readDiscoveryRows).not.toHaveBeenCalled();
    expect(loadDiscoveryRegistry).not.toHaveBeenCalled();
  });
});
