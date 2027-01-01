import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

const {
  CLIENT_USER_ID, ORG_ID, SESSION_ID,
  policyState,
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
  dbSelectMock: vi.fn(),
  dbInsertMock: vi.fn(),
  dbUpdateMock: vi.fn(),
  managerMock: {
    getOrCreate: vi.fn(),
    get: vi.fn(),
    remove: vi.fn(),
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
      email: 'finance.user@contoso.com', name: 'Finance User', token: 'tok',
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
  withDbAccessContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../../services/effectiveSettings', () => ({
  getEffectiveAiBudget: vi.fn().mockResolvedValue({ maxTurnsPerSession: 50 }),
}));
// W03 Task 9: create resolves the office_chat offering through the registry.
vi.mock('../../services/aiModels/candidateLoader', () => ({
  readOrgPartnerId: vi.fn(() => Promise.resolve('partner-1')),
}));
vi.mock('../../services/aiModels/sessionModel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/aiModels/sessionModel')>()),
  chooseSessionModel: vi.fn(() => Promise.resolve({
    offeringId: 'off-1', offeringPartnerId: 'partner-1', options: null,
    model: 'claude-sonnet-4-6', billingSource: 'platform',
  })),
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
  // The stored outcomes of the tool rows (toolStatus.ts) are read through a join.
  const innerJoin = vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) }));
  return { from: vi.fn(() => ({ where, innerJoin })) };
}

function buildApp() {
  const app = new Hono();
  app.route('/client-ai/sessions', clientAiSessionRoutes);
  return app;
}

const AUTHED = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

beforeEach(() => {
  vi.clearAllMocks();
  managerMock.tryTransitionToProcessing.mockReturnValue(true);
  checkClientBudgetMock.mockResolvedValue(null);
  checkBillingCreditsMock.mockResolvedValue(null);
  rateLimiterMock.mockResolvedValue({ allowed: true, remaining: 9, resetAt: new Date() });
  policyState.policy = { ...defaultClientAiPolicy(ORG_ID), enabled: true };
  dbSelectMock.mockImplementation(() => selectChain([SESSION_ROW]));
  dbInsertMock.mockImplementation(() => ({
    values: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ id: SESSION_ID }])) })),
  }));
  dbUpdateMock.mockImplementation(() => ({
    set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
  }));
});

describe('POST /client-ai/sessions (create)', () => {
  it('rejects unauthenticated requests', async () => {
    const res = await buildApp().request('/client-ai/sessions', { method: 'POST' });
    expect(res.status).toBe(401);
  });

  it('creates an excel_client session with the client principal, bumps sessionCount, audits', async () => {
    const valuesSpy = vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ id: SESSION_ID }])) }));
    dbInsertMock.mockImplementation(() => ({ values: valuesSpy }));

    const res = await buildApp().request('/client-ai/sessions', { method: 'POST', headers: AUTHED });
    expect(res.status).toBe(201);
    // The pane needs the effective write governance to render the Auto/Ask toggle.
    expect(await res.json()).toEqual({
      sessionId: SESSION_ID,
      writeMode: 'readwrite',
      writeApproval: 'ask',
    });

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_ID,
      userId: null,
      clientUserId: CLIENT_USER_ID,
      type: 'excel_client',
      model: 'claude-sonnet-4-6',
      systemPrompt: expect.stringContaining('spreadsheet assistant'),
    }));
    expect(recordClientUsageMock).toHaveBeenCalledWith(ORG_ID, CLIENT_USER_ID, { sessionCount: 1 });
    expect(writeAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'ai.client_session.create',
        actorType: 'user',
        actorId: CLIENT_USER_ID,
        orgId: ORG_ID,
        details: expect.objectContaining({ principalType: 'portal_user' }),
      }),
    );
  });

  // W03 Task 9: allowedModels was backfilled into the office_chat assignment
  // (W02) and no longer routes; the stored model is the resolved offering's.
  it('ignores the policy allowedModels[0]: the model is the resolved offering\'s', async () => {
    policyState.policy = {
      ...defaultClientAiPolicy(ORG_ID), enabled: true,
      allowedModels: ['claude-haiku-4-5-20251001'],
    };
    const valuesSpy = vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ id: SESSION_ID }])) }));
    dbInsertMock.mockImplementation(() => ({ values: valuesSpy }));
    await buildApp().request('/client-ai/sessions', { method: 'POST', headers: AUTHED });
    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({
      model: 'claude-sonnet-4-6', offeringId: 'off-1', offeringPartnerId: 'partner-1', billingSource: 'platform',
    }));
  });

  // #6473 — a client session must also inherit the configured
  // maxTurnsPerSession, not silently fall back to the ai_sessions schema
  // column default of 50.
  it('sets maxTurns from the effective org/partner budget, not the schema default', async () => {
    const { getEffectiveAiBudget } = await import('../../services/effectiveSettings');
    vi.mocked(getEffectiveAiBudget).mockResolvedValueOnce({ maxTurnsPerSession: 100 } as never);
    const valuesSpy = vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ id: SESSION_ID }])) }));
    dbInsertMock.mockImplementation(() => ({ values: valuesSpy }));
    await buildApp().request('/client-ai/sessions', { method: 'POST', headers: AUTHED });
    expect(getEffectiveAiBudget).toHaveBeenCalledWith(ORG_ID);
    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({ maxTurns: 100 }));
  });

  it('appends the read-only addendum to the stored system prompt under writeMode readonly', async () => {
    policyState.policy = { ...defaultClientAiPolicy(ORG_ID), enabled: true, writeMode: 'readonly' };
    const valuesSpy = vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ id: SESSION_ID }])) }));
    dbInsertMock.mockImplementation(() => ({ values: valuesSpy }));
    await buildApp().request('/client-ai/sessions', { method: 'POST', headers: AUTHED });
    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({
      systemPrompt: expect.stringContaining('READ-ONLY'),
    }));
  });

  it('exposes the effective writeApproval=allow_auto when the org policy opts in', async () => {
    policyState.policy = {
      ...defaultClientAiPolicy(ORG_ID),
      enabled: true,
      writeApproval: 'allow_auto',
    };
    const res = await buildApp().request('/client-ai/sessions', { method: 'POST', headers: AUTHED });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      sessionId: SESSION_ID,
      writeMode: 'readwrite',
      writeApproval: 'allow_auto',
    });
  });

  it('402s when the org budget is exhausted', async () => {
    checkClientBudgetMock.mockResolvedValue('Daily AI budget for your organization has been reached ($5.00).');
    const res = await buildApp().request('/client-ai/sessions', { method: 'POST', headers: AUTHED });
    expect(res.status).toBe(402);
  });

  it('402s when partner AI credits are exhausted', async () => {
    checkBillingCreditsMock.mockResolvedValue('You are out of AI credits. Purchase more credits to continue.');
    const res = await buildApp().request('/client-ai/sessions', { method: 'POST', headers: AUTHED });
    expect(res.status).toBe(402);
  });

  it('429s when rate limited', async () => {
    rateLimiterMock.mockResolvedValue({ allowed: false, remaining: 0, resetAt: new Date() });
    const res = await buildApp().request('/client-ai/sessions', { method: 'POST', headers: AUTHED });
    expect(res.status).toBe(429);
  });
});

describe('GET /client-ai/sessions/:id', () => {
  it('404s when the session belongs to another client user (access check)', async () => {
    dbSelectMock.mockImplementation(() => selectChain([]));
    const res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}`, { headers: AUTHED });
    expect(res.status).toBe(404);
  });

  it('returns the session plus its (already-redacted) message history', async () => {
    const MESSAGES = [
      { id: 'm1', role: 'user', content: 'card [REDACTED:creditCard]', contentBlocks: null, toolName: null, toolInput: null, toolOutput: null, toolUseId: null, createdAt: new Date() },
    ];
    let call = 0;
    dbSelectMock.mockImplementation(() => {
      call++;
      return selectChain(call === 1 ? [SESSION_ROW] : MESSAGES);
    });

    const res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}`, { headers: AUTHED });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.session).toMatchObject({ id: SESSION_ID, status: 'active', title: 'Budget review' });
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].content).toContain('[REDACTED:creditCard]');
  });

  it("reports the org's current write policy so a resumed pane can honour it", async () => {
    policyState.policy = { ...defaultClientAiPolicy(ORG_ID), enabled: true, writeApproval: 'ask' };
    let res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}`, { headers: AUTHED });
    expect(res.status).toBe(200);
    expect((await res.json()).writeApproval).toBe('ask');

    policyState.policy = { ...defaultClientAiPolicy(ORG_ID), enabled: true, writeApproval: 'allow_auto' };
    res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}`, { headers: AUTHED });
    expect((await res.json()).writeApproval).toBe('allow_auto');
  });
});

describe('GET /client-ai/sessions/:id — is an answer being made', () => {
  /** The signal every API copy shares: this session holds an unsettled reservation. */
  function storedTurn(unsettled: boolean) {
    let call = 0;
    dbSelectMock.mockImplementation(() => selectChain(
      [[SESSION_ROW], [{ noTurn: !unsettled }], []][Math.min(call++, 2)]!,
    ));
  }
  const running = async () =>
    (await (await buildApp().request(`/client-ai/sessions/${SESSION_ID}`, { headers: AUTHED })).json()).running;

  it('true when this copy holds the turn, without asking the database', async () => {
    managerMock.get.mockReturnValue({ state: 'processing' });
    dbSelectMock.mockImplementation(() => selectChain([SESSION_ROW]));
    expect(await running()).toBe(true);
    // session, messages, outcomes
    expect(dbSelectMock).toHaveBeenCalledTimes(3);
  });

  it.each([[undefined], [{ state: 'idle' }], [{ state: 'initializing' }]])(
    'false when no turn is held here (%o) and none is unsettled anywhere', async (live) => {
      managerMock.get.mockReturnValue(live);
      storedTurn(false);
      expect(await running()).toBe(false);
    });

  it.each([[undefined], [{ state: 'idle' }]])(
    'null, never false, when a turn may run elsewhere (%o)', async (live) => {
      managerMock.get.mockReturnValue(live);
      storedTurn(true);
      expect(await running()).toBeNull();
    });

  it('null when the session row can no longer be read', async () => {
    managerMock.get.mockReturnValue(undefined);
    let call = 0;
    dbSelectMock.mockImplementation(() => selectChain(call++ === 0 ? [SESSION_ROW] : []));
    expect(await running()).toBeNull();
  });
});

describe('POST /client-ai/sessions/:id/close', () => {
  it('closes the session, fails pending tool requests, evicts the active session, audits', async () => {
    const res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}/close`, {
      method: 'POST', headers: AUTHED,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });

    expect(failPendingMock).toHaveBeenCalledWith(SESSION_ID, 'session_closed');
    expect(managerMock.remove).toHaveBeenCalledWith(SESSION_ID);
    expect(dbUpdateMock).toHaveBeenCalled();
    expect(writeAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'ai.client_session.close', resourceId: SESSION_ID }),
    );
  });

  it('404s for an inaccessible session', async () => {
    dbSelectMock.mockImplementation(() => selectChain([]));
    const res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}/close`, {
      method: 'POST', headers: AUTHED,
    });
    expect(res.status).toBe(404);
  });
});

describe('POST /client-ai/sessions/:id/flag (end-user flag)', () => {
  it('flags the session with the portal-user principal, stores the reason, audits', async () => {
    const setSpy = vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) }));
    dbUpdateMock.mockImplementation(() => ({ set: setSpy }));

    const res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}/flag`, {
      method: 'POST',
      headers: AUTHED,
      body: JSON.stringify({ reason: 'wrong total' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });

    // flaggedBy must be NULL (the flagger is a portal user, not a Breeze user;
    // flagged_by FKs users.id). The reason is persisted; flaggedAt is set.
    expect(setSpy).toHaveBeenCalledWith(
      expect.objectContaining({ flagReason: 'wrong total', flaggedBy: null }),
    );
    expect(writeAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'ai.client_session.flag',
        resourceId: SESSION_ID,
        actorType: 'user',
        actorId: CLIENT_USER_ID,
      }),
    );
  });

  it('accepts a missing/empty body (reason is optional)', async () => {
    const res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}/flag`, {
      method: 'POST', headers: AUTHED,
    });
    expect(res.status).toBe(200);
  });

  it('rejects an over-long reason (400)', async () => {
    const res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}/flag`, {
      method: 'POST',
      headers: AUTHED,
      body: JSON.stringify({ reason: 'x'.repeat(1001) }),
    });
    expect(res.status).toBe(400);
  });

  it('404s for an inaccessible session', async () => {
    dbSelectMock.mockImplementation(() => selectChain([]));
    const res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}/flag`, {
      method: 'POST', headers: AUTHED,
    });
    expect(res.status).toBe(404);
  });
});

describe('on an API process that is not the AI slot (#13656 W4d)', () => {
  beforeEach(() => {
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-2');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('refuses the add-in session routes after authentication, with the typed retryable answer', async () => {
    for (const [method, path] of [['GET', `/client-ai/sessions/${SESSION_ID}/events`], ['POST', `/client-ai/sessions/${SESSION_ID}/messages`], ['POST', '/client-ai/sessions']]) {
      const res = await buildApp().request(path!, { method, headers: AUTHED, ...(method === 'POST' ? { body: '{}' } : {}) });
      expect({ path, status: res.status, code: ((await res.json()) as { code?: string }).code, retryAfter: res.headers.get('retry-after') })
        .toEqual({ path, status: 503, code: 'AI_PROCESS_ELSEWHERE', retryAfter: '5' });
    }
    expect(dbSelectMock).not.toHaveBeenCalled();
    expect(managerMock.tryTransitionToProcessing).not.toHaveBeenCalled();
  });

  it('answers an unauthenticated caller as main does', async () => {
    const res = await buildApp().request('/client-ai/sessions', { method: 'POST' });
    expect(res.status).toBe(401);
  });

  it('the AI slot serves them', async () => {
    vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-1');
    const res = await buildApp().request(`/client-ai/sessions/${SESSION_ID}`, { headers: AUTHED });
    expect(res.status).not.toBe(503);
  });
});
