import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { settleBlockedTurnForNewMessage } from '../../services/aiAgentSdk';

// #3127: depth of the (mocked) short per-phase DB contexts the message-send
// handler opens now that clientAiAuth no longer wraps it in a request transaction.
const dbCtx = vi.hoisted(() => ({ depth: 0, savepointDepth: 0 }));
const captureExceptionMock = vi.hoisted(() => vi.fn());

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
  reserveAiBudgetMock, releaseUnusedAiBudgetReservationMock, FakeAiBudgetLockTimeoutError,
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
  reserveAiBudgetMock: vi.fn(),
  releaseUnusedAiBudgetReservationMock: vi.fn(
    (_input: { orgId: string; reservationId: string }) => Promise.resolve({ kind: 'released' }),
  ),
  FakeAiBudgetLockTimeoutError: class FakeAiBudgetLockTimeoutError extends Error {},
}));

vi.mock('../../services/aiBudgetReservations', () => ({
  reserveAiBudget: (...args: unknown[]) => reserveAiBudgetMock(...args),
  releaseUnusedAiBudgetReservation: (input: { orgId: string; reservationId: string }) =>
    releaseUnusedAiBudgetReservationMock(input),
  isAiBudgetLockTimeout: (err: unknown) => err instanceof FakeAiBudgetLockTimeoutError,
  AiBudgetLockTimeoutError: FakeAiBudgetLockTimeoutError,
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
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => unknown) => {
    dbCtx.depth += 1;
    try {
      return await fn();
    } finally {
      dbCtx.depth -= 1;
    }
  }),
  // #7074: the auto-title UPDATE runs in a savepoint so its failure cannot
  // roll back the user-message insert in the same phase transaction.
  withDbTransaction: vi.fn(async (fn: () => unknown) => {
    dbCtx.savepointDepth += 1;
    try {
      return await fn();
    } finally {
      dbCtx.savepointDepth -= 1;
    }
  }),
}));
vi.mock('../../services/sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/sentry')>()),
  captureException: captureExceptionMock,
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
const { resolveSessionTurnMock } = vi.hoisted(() => ({ resolveSessionTurnMock: vi.fn() }));
// W03 Task 7: an office_chat turn resolves through the registry (session create stays legacy until Task 9).
vi.mock('../../services/aiModels/sessionModel', () => ({
  resolveSessionTurn: (...args: unknown[]) => resolveSessionTurnMock(...args),
}));
import { clientAiSessionRoutes } from './sessions';
import { STOPPED_RESULT } from './stoppedChange';
import { makeResolvedModel } from '../../services/aiModels/__fixtures__/resolvedModel';
import { turnBindingFrom } from '../../services/aiModels/turnBinding';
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
  managerMock.tryTransitionToProcessing.mockReturnValue(true);
  checkClientBudgetMock.mockResolvedValue(null);
  checkBillingCreditsMock.mockResolvedValue(null);
  rateLimiterMock.mockResolvedValue({ allowed: true, remaining: 9, resetAt: new Date() });
  resolveSessionTurnMock.mockResolvedValue(makeResolvedModel('anthropic_byok', { surface: 'office_chat' }));
  policyState.policy = { ...defaultClientAiPolicy(ORG_ID), enabled: true };
  reserveAiBudgetMock.mockResolvedValue({
    kind: 'reserved',
    reservationId: 'res-default',
    reservedCostCents: 250,
  });
  dbSelectMock.mockImplementation(() => selectChain([SESSION_ROW]));
  dbInsertMock.mockImplementation(() => ({
    values: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([{ id: SESSION_ID }])) })),
  }));
  dbUpdateMock.mockImplementation(() => ({
    set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
  }));
});

function passthroughDlp() {
  applyDlpMock.mockImplementation(async (input: { text?: string; cells?: unknown[][] }) => ({
    action: 'allow',
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.cells !== undefined ? { cells: input.cells.map((r: unknown[]) => [...r]) } : {}),
    redactions: [],
  }));
}

function makeActiveSession() {
  return {
    state: 'idle',
    orgId: ORG_ID,
    breezeSessionId: SESSION_ID,
    inputController: { pushMessage: vi.fn() },
    eventBus: { publish: vi.fn() },
    toolUseIdQueue: [],
  } as Record<string, unknown>;
}

function postMessage(body: Record<string, unknown>) {
  return buildApp().request(`/client-ai/sessions/${SESSION_ID}/messages`, {
    method: 'POST',
    headers: AUTHED,
    body: JSON.stringify(body),
  });
}

describe('POST /client-ai/sessions/:id/messages', () => {
  let activeSession: ReturnType<typeof makeActiveSession>;

  beforeEach(() => {
    passthroughDlp();
    activeSession = makeActiveSession();
    managerMock.getOrCreate.mockResolvedValue(activeSession);
    managerMock.get.mockReturnValue(undefined);
  });

  describe('after a stop that closed a change', () => {
    // Newest first, as the route reads them.
    const closed = { role: 'tool_result', toolName: 'write_range', toolOutput: { error: STOPPED_RESULT } };
    const row = (role: string, over = {}) => ({ role, toolName: null, toolOutput: null, ...over });
    const sentAfter = async (rows: unknown[]) => {
      let reads = 0;
      dbSelectMock.mockImplementation(() => (reads++ === 0 ? selectChain([SESSION_ROW]) : selectChain(rows)));
      const stored: Array<Record<string, unknown>> = [];
      dbInsertMock.mockImplementation(() => ({ values: vi.fn(async (v: Record<string, unknown>) => { stored.push(v); }) }));
      expect((await postMessage({ content: 'go on' })).status).toBe(202);
      const push = (activeSession.inputController as { pushMessage: ReturnType<typeof vi.fn> }).pushMessage;
      return { sent: push.mock.calls[0]![0] as string, stored };
    };

    it('the next question tells the assistant that the change may be in the document; the history keeps the words of the person', async () => {
      const { sent, stored } = await sentAfter([row('assistant'), closed, row('tool_use', { toolName: 'write_range' }), row('user')]);
      expect(sent).toMatch(/^go on\n\n/);
      expect(sent).toContain('write_range');
      expect(sent).toContain('may already be in the document');
      expect(stored).toContainEqual(expect.objectContaining({ role: 'user', content: 'go on' }));
    });

    it('also when a question in between never reached the assistant', async () => {
      expect((await sentAfter([row('user'), closed, row('user')])).sent).toContain('may already be in the document');
    });

    const done = { role: 'tool_result', toolName: 'write_range', toolOutput: { written: true } };
    const call = row('assistant', { contentBlocks: [{ type: 'tool_use' }], content: null });

    it('a change that was stored as done, but the answer went no further: the assistant may not know', async () => {
      const { sent } = await sentAfter([done, call, row('user')]);
      expect(sent).toContain('write_range');
      expect(sent).toContain('may already be in the document');
      // Two changes asked for at once: the request of the second is not a word about the first.
      expect((await sentAfter([call, done, call, row('user')])).sent).toContain('write_range');
    });

    it.each([
      ['the assistant spoke after the change', [row('assistant', { content: 'Done.' }), done, call, row('user')]],
      ['a read was the last thing', [{ ...done, toolName: 'read_range' }, call, row('user')]],
      ['it was told with an earlier question', [row('assistant'), row('user'), closed, row('user')]],
      ['only a read was open', [{ ...closed, toolName: 'read_range' }, row('user')]],
      ['the change failed by itself', [{ ...closed, toolOutput: { error: 'sheet is protected' } }, row('user')]],
      ['the chat is new', []],
    ])('nothing is added when %s', async (_why, rows) => {
      expect((await sentAfter(rows)).sent).toBe('go on');
    });
  });

  it('404s for an inaccessible session', async () => {
    dbSelectMock.mockImplementation(() => selectChain([]));
    expect((await postMessage({ content: 'hi' })).status).toBe(404);
  });

  it('410s when the session is closed', async () => {
    dbSelectMock.mockImplementation(() => selectChain([{ ...SESSION_ROW, status: 'closed' }]));
    expect((await postMessage({ content: 'hi' })).status).toBe(410);
  });

  it('an ineligible stored model is a recoverable 409 before touching the SDK manager, and takes no reservation', async () => {
    resolveSessionTurnMock.mockResolvedValue({
      ok: false, reason: 'model_unavailable', recoverable: true, offeringId: 'off-1',
      message: 'Model Opus 5.5 is no longer available — choose another.',
    });

    const res = await postMessage({ content: 'hi' });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Model Opus 5.5 is no longer available — choose another.', code: 'model_unavailable', recoverable: true,
    });
    expect(managerMock.getOrCreate).not.toHaveBeenCalled();
    expect(reserveAiBudgetMock).not.toHaveBeenCalled();
    expect(checkBillingCreditsMock).not.toHaveBeenCalled();
  });

  it('a failed turn resolution is a generic retryable 503 (captured), never a 500', async () => {
    resolveSessionTurnMock.mockRejectedValueOnce(new Error('loader failure'));
    const res = await postMessage({ content: 'hi' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'AI configuration could not be loaded. Try again.' });
    expect(captureExceptionMock).toHaveBeenCalled();
    expect(reserveAiBudgetMock).not.toHaveBeenCalled();
  });

  it('dispatches and reserves exactly the model resolved for the office_chat surface (finding 13)', async () => {
    const model = makeResolvedModel('anthropic_byok', { surface: 'office_chat' });
    resolveSessionTurnMock.mockResolvedValue(model);
    dbInsertMock.mockImplementation(() => ({ values: vi.fn(() => Promise.resolve()) }));

    const res = await postMessage({ content: 'hi' });
    expect(res.status).toBe(202);

    expect(resolveSessionTurnMock).toHaveBeenCalledWith({ sessionId: SESSION_ID, surface: 'office_chat', userId: null });
    expect(checkBillingCreditsMock).toHaveBeenCalledWith(ORG_ID, 'partner_key');
    const call = managerMock.getOrCreate.mock.calls[0]!;
    expect(call[6]).toBe(model);
    expect(call[1]).not.toHaveProperty('model');
    expect(call[9]).toEqual(expect.objectContaining({ ledgerUserId: null }));
    expect(reserveAiBudgetMock).toHaveBeenCalledWith(expect.objectContaining({
      billingSource: 'partner_key', binding: turnBindingFrom(model),
    }));
    expect(managerMock.tryTransitionToProcessing).toHaveBeenCalledWith(
      activeSession, 'res-default', expect.objectContaining({ turnBinding: turnBindingFrom(model) }),
    );
  });

  it('tells the pane the organization\'s current write approval at the start of each turn, and keeps it on the live session for tool requests', async () => {
    dbInsertMock.mockImplementation(() => ({ values: vi.fn(() => Promise.resolve()) }));
    policyState.policy = { ...policyState.policy, writeApproval: 'allow_auto' };
    const first = await postMessage({ content: 'first' });
    expect(await first.json()).toEqual({ accepted: true, writeApproval: 'allow_auto', turnId: 'res-default' });
    expect((activeSession as { clientWriteApproval?: string }).clientWriteApproval).toBe('allow_auto');

    // The organization switches to Ask while the conversation is open.
    policyState.policy = { ...policyState.policy, writeApproval: 'ask' };
    activeSession.state = 'idle';
    const second = await postMessage({ content: 'second' });
    expect(await second.json()).toEqual({ accepted: true, writeApproval: 'ask', turnId: 'res-default' });
    expect((activeSession as { clientWriteApproval?: string }).clientWriteApproval).toBe('ask');
  });

  it('402s on budget exhaustion, 429s on rate limit (preflight per message)', async () => {
    checkClientBudgetMock.mockResolvedValueOnce('Daily AI budget for your organization has been reached ($5.00).');
    expect((await postMessage({ content: 'hi' })).status).toBe(402);

    rateLimiterMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetAt: new Date() });
    expect((await postMessage({ content: 'hi' })).status).toBe(429);
  });

  it('accepts a message: persists the user row, pushes to the SDK, starts the turn timeout, audits, 202', async () => {
    const valuesSpy = vi.fn(() => Promise.resolve());
    dbInsertMock.mockImplementation(() => ({ values: valuesSpy }));

    const res = await postMessage({ content: 'sum column B please' });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: true, writeApproval: 'ask', turnId: 'res-default' });

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: SESSION_ID, role: 'user', content: 'sum column B please',
    }));
    expect(activeSession.inputController).toMatchObject({});
    expect((activeSession.inputController as { pushMessage: ReturnType<typeof vi.fn> }).pushMessage)
      .toHaveBeenCalledWith('sum column B please');
    expect(managerMock.startTurnTimeout).toHaveBeenCalledWith(activeSession);
    expect(managerMock.getOrCreate).toHaveBeenCalledWith(
      SESSION_ID,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      2.5, // #5557: derived from the reservation's reservedCostCents (250 / 100)
      expect.objectContaining({ funding: 'partner_key', configVersion: 2, connection: expect.objectContaining({ id: 'conn-1' }) }),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ injectApprovalModeInstructions: false }),
    );
    expect(writeAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'ai.client_session.message',
        actorId: CLIENT_USER_ID,
        details: expect.objectContaining({ principalType: 'portal_user', workbookContextKind: 'none' }),
      }),
    );
  });

  it('REDACT-BEFORE-LOG CONTRACT (Plan 3 Task 6): persists applyDlp().text + redactions, never the raw input', async () => {
    const RAW = 'card 4111111111111111 please check';
    applyDlpMock.mockResolvedValueOnce({
      action: 'allow',
      text: 'card [REDACTED:creditCard] please check',
      redactions: [{ rule: 'creditCard', count: 1, location: 'text' }],
    });
    const valuesSpy = vi.fn(() => Promise.resolve());
    dbInsertMock.mockImplementation(() => ({ values: valuesSpy }));

    const res = await postMessage({ content: RAW });
    expect(res.status).toBe(202);

    // applyDlp received the raw text with the policy's dlpConfig + orgId
    expect(applyDlpMock).toHaveBeenCalledWith({ text: RAW, dlpConfig: policyState.policy.dlpConfig, orgId: ORG_ID });

    // Persisted form: result.text + result.redactions (in content_blocks), never the raw value
    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({
      content: 'card [REDACTED:creditCard] please check',
      contentBlocks: expect.arrayContaining([
        { type: 'dlp_redactions', redactions: [{ rule: 'creditCard', count: 1, location: 'text' }] },
      ]),
    }));
    expect(JSON.stringify(valuesSpy.mock.calls)).not.toContain('4111111111111111');

    // The model sees the redacted form too
    const pushed = (activeSession.inputController as { pushMessage: ReturnType<typeof vi.fn> }).pushMessage.mock.calls[0]![0] as string;
    expect(pushed).toContain('[REDACTED:creditCard]');
    expect(pushed).not.toContain('4111111111111111');
  });

  it('DLP block → 400 with the reason, session_error published, audit denied, nothing persisted or pushed', async () => {
    applyDlpMock.mockResolvedValueOnce({
      action: 'block',
      blockReason: 'dlp_blocked:iban',
      redactions: [{ rule: 'iban', count: 1, location: 'text' }],
    });
    managerMock.get.mockReturnValue(activeSession);

    const res = await postMessage({ content: 'acct DE89370400440532013000' });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('dlp_blocked');
    expect(body.reason).toBe('dlp_blocked:iban');

    expect((activeSession.eventBus as { publish: ReturnType<typeof vi.fn> }).publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', message: expect.stringContaining('dlp_blocked:iban') }),
    );
    expect(dbInsertMock).not.toHaveBeenCalled();
    expect(writeAuditEventMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'ai.client_session.message', result: 'denied' }),
    );
  });

  it('workbookContext cells go through applyDlp and the redacted matrix is persisted + sent', async () => {
    const cells = [['Card'], ['4111111111111111']];
    applyDlpMock
      .mockResolvedValueOnce({ action: 'allow', text: 'summarize this', redactions: [] }) // text pass
      .mockResolvedValueOnce({
        action: 'allow',
        cells: [['Card'], ['[REDACTED:creditCard]']],
        redactions: [{ rule: 'creditCard', count: 1, location: 'cell[1][0]' }],
      }); // cells pass
    const valuesSpy = vi.fn(() => Promise.resolve());
    dbInsertMock.mockImplementation(() => ({ values: valuesSpy }));

    const res = await postMessage({
      content: 'summarize this',
      workbookContext: { kind: 'selection', address: 'A1:A2', cells },
    });
    expect(res.status).toBe(202);

    expect(applyDlpMock).toHaveBeenNthCalledWith(2, { cells, dlpConfig: policyState.policy.dlpConfig, orgId: ORG_ID });

    expect(valuesSpy).toHaveBeenCalledWith(expect.objectContaining({
      contentBlocks: expect.arrayContaining([
        expect.objectContaining({ type: 'workbook_context', kind: 'selection', address: 'A1:A2', cells: [['Card'], ['[REDACTED:creditCard]']] }),
        expect.objectContaining({ type: 'dlp_redactions' }),
      ]),
    }));

    const pushed = (activeSession.inputController as { pushMessage: ReturnType<typeof vi.fn> }).pushMessage.mock.calls[0]![0] as string;
    expect(pushed).toContain('[Workbook context — Current selection (A1:A2)]');
    expect(pushed).toContain('[REDACTED:creditCard]');
    expect(pushed).not.toContain('4111111111111111');
  });

  it('workbookContext.text (Word/PPT grid-less host) is interpolated into the model prompt — not the literal placeholder', async () => {
    const res = await postMessage({
      content: 'summarize the deck',
      workbookContext: { kind: 'sheet', text: 'Slide 1: Q3 roadmap\nSlide 2: budget' },
    });
    expect(res.status).toBe(202);

    const pushed = (activeSession.inputController as { pushMessage: ReturnType<typeof vi.fn> }).pushMessage.mock.calls[0]![0] as string;
    expect(pushed).toContain('[Workbook context');
    expect(pushed).toContain('Slide 1: Q3 roadmap');
    expect(pushed).not.toContain('(no cell data provided)');
  });

  it('workbookContext.text goes through applyDlp and the redacted text is interpolated + persisted', async () => {
    applyDlpMock
      .mockResolvedValueOnce({ action: 'allow', text: 'review this', redactions: [] }) // prompt pass
      .mockResolvedValueOnce({
        action: 'allow',
        text: 'card [REDACTED:creditCard] in slide notes',
        redactions: [{ rule: 'creditCard', count: 1, location: 'text' }],
      }); // wb.text pass
    const valuesSpy = vi.fn(() => Promise.resolve());
    dbInsertMock.mockImplementation(() => ({ values: valuesSpy }));

    const res = await postMessage({
      content: 'review this',
      workbookContext: { kind: 'sheet', text: 'card 4111111111111111 in slide notes' },
    });
    expect(res.status).toBe(202);

    // wb.text leaves Breeze too — scanned at the same chokepoint as cells
    expect(applyDlpMock).toHaveBeenNthCalledWith(2, {
      text: 'card 4111111111111111 in slide notes',
      dlpConfig: policyState.policy.dlpConfig,
      orgId: ORG_ID,
    });

    // The model sees the redacted text, never the raw card number
    const pushed = (activeSession.inputController as { pushMessage: ReturnType<typeof vi.fn> }).pushMessage.mock.calls[0]![0] as string;
    expect(pushed).toContain('[REDACTED:creditCard]');
    expect(pushed).not.toContain('4111111111111111');
    expect(JSON.stringify(valuesSpy.mock.calls)).not.toContain('4111111111111111');
  });

  it('wb.text DLP block → 400, nothing pushed (governance gap for mail closed)', async () => {
    applyDlpMock
      .mockResolvedValueOnce({ action: 'allow', text: 'review this', redactions: [] }) // prompt pass
      .mockResolvedValueOnce({
        action: 'block',
        blockReason: 'dlp_blocked:iban',
        redactions: [{ rule: 'iban', count: 1, location: 'text' }],
      }); // wb.text blocked

    const res = await postMessage({
      content: 'review this',
      workbookContext: { kind: 'sheet', text: 'acct DE89370400440532013000' },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).reason).toBe('dlp_blocked:iban');
    expect(dbInsertMock).not.toHaveBeenCalled();
  });

  it('409s when a message is already processing', async () => {
    managerMock.tryTransitionToProcessing.mockReturnValue(false);
    expect((await postMessage({ content: 'hi' })).status).toBe(409);
  });

  it('auto-titles the session from the first (redacted) message', async () => {
    dbSelectMock.mockImplementation(() => selectChain([{ ...SESSION_ROW, title: null }]));
    const setSpy = vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) }));
    dbUpdateMock.mockImplementation(() => ({ set: setSpy }));

    await postMessage({ content: 'sum column B please' });
    expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ title: 'sum column B please' }));
  });

  it('#7074: runs the auto-title UPDATE inside a savepoint within the dispatch context', async () => {
    dbSelectMock.mockImplementation(() => selectChain([{ ...SESSION_ROW, title: null }]));
    const seen: Array<{ depth: number; savepointDepth: number }> = [];
    dbUpdateMock.mockImplementation(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => {
          seen.push({ depth: dbCtx.depth, savepointDepth: dbCtx.savepointDepth });
          return Promise.resolve();
        }),
      })),
    }));

    await postMessage({ content: 'sum column B please' });
    expect(seen).toEqual([{ depth: 1, savepointDepth: 1 }]);
  });

  it('#7074: a failed auto-title still dispatches the turn and reports the error', async () => {
    dbSelectMock.mockImplementation(() => selectChain([{ ...SESSION_ROW, title: null }]));
    const titleError = new Error('deadlock detected');
    dbUpdateMock.mockImplementation(() => ({
      set: vi.fn(() => ({ where: vi.fn(() => Promise.reject(titleError)) })),
    }));
    captureExceptionMock.mockClear();

    const res = await postMessage({ content: 'sum column B please' });
    expect(res.status).toBe(202);
    expect(captureExceptionMock).toHaveBeenCalledWith(titleError, expect.anything());
  });
});

describe('#5557 — atomic budget reservation on POST /client-ai/sessions/:id/messages', () => {
  let activeSession: ReturnType<typeof makeActiveSession>;

  beforeEach(() => {
    passthroughDlp();
    activeSession = makeActiveSession();
    managerMock.getOrCreate.mockResolvedValue(activeSession);
    managerMock.get.mockReturnValue(undefined);
  });

  it('reserves budget BEFORE dispatch — namespace/budget fields, and before getOrCreate is invoked', async () => {
    reserveAiBudgetMock.mockResolvedValueOnce({
      kind: 'reserved',
      reservationId: 'res-order-1',
      reservedCostCents: 500,
    });

    const res = await postMessage({ content: 'hi' });
    expect(res.status).toBe(202);

    expect(reserveAiBudgetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG_ID,
        sessionId: SESSION_ID,
        namespace: 'client',
        clientBudget: {
          dailyBudgetCents: policyState.policy.dailyBudgetCents,
          monthlyBudgetCents: policyState.policy.monthlyBudgetCents,
        },
      }),
    );

    const reserveOrder = reserveAiBudgetMock.mock.invocationCallOrder[0]!;
    const getOrCreateOrder = managerMock.getOrCreate.mock.invocationCallOrder[0]!;
    expect(reserveOrder).toBeLessThan(getOrCreateOrder);
  });

  it('derives the SDK ceiling from the reservation and attaches it with the turn-slot claim', async () => {
    reserveAiBudgetMock.mockResolvedValueOnce({
      kind: 'reserved',
      reservationId: 'res-thread-1',
      reservedCostCents: 375,
    });

    const res = await postMessage({ content: 'hi' });
    expect(res.status).toBe(202);

    expect(managerMock.getOrCreate).toHaveBeenCalledWith(
      SESSION_ID,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      3.75,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ injectApprovalModeInstructions: false }),
    );
    // #5557: the reservation is attached ATOMICALLY with the turn-slot claim,
    // not in getOrCreate — getOrCreate awaits before returning, so attaching
    // there let a losing caller release the winner's live reservation.
    expect(managerMock.tryTransitionToProcessing).toHaveBeenCalledWith(
      expect.anything(),
      'res-thread-1',
      expect.objectContaining({ turnBinding: expect.any(Object) }),
    );
  });

  it('a denied reservation returns 402 with the denial message and never calls getOrCreate', async () => {
    reserveAiBudgetMock.mockResolvedValueOnce({
      kind: 'denied',
      reason: 'daily_cap',
      message: 'Daily AI budget for your organization has been reached ($5.00).',
    });

    const res = await postMessage({ content: 'hi' });
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({
      error: 'Daily AI budget for your organization has been reached ($5.00).',
    });
    expect(managerMock.getOrCreate).not.toHaveBeenCalled();
  });

  it('an AiBudgetLockTimeoutError from reserveAiBudget returns 503', async () => {
    reserveAiBudgetMock.mockRejectedValueOnce(new FakeAiBudgetLockTimeoutError('lock timeout'));

    const res = await postMessage({ content: 'hi' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'ai_budget_lock_timeout' });
    expect(managerMock.getOrCreate).not.toHaveBeenCalled();
  });

  it('#3127: settles an approval-blocked turn with no DB context held, between two short ones', async () => {
    const depths: { select: number[]; reserve: number[]; getOrCreate: number[]; settle: number[]; insert: number[] } = {
      select: [], reserve: [], getOrCreate: [], settle: [], insert: [],
    };
    dbSelectMock.mockImplementation(() => {
      depths.select.push(dbCtx.depth);
      return selectChain([SESSION_ROW]);
    });
    reserveAiBudgetMock.mockImplementationOnce(async () => {
      depths.reserve.push(dbCtx.depth);
      return { kind: 'reserved', reservationId: 'res-settled', reservedCostCents: 100 };
    });
    managerMock.getOrCreate.mockImplementation(async () => {
      depths.getOrCreate.push(dbCtx.depth);
      return activeSession;
    });
    // Busy on the first claim; free once the blocked turn has been settled.
    managerMock.tryTransitionToProcessing.mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.mocked(settleBlockedTurnForNewMessage).mockImplementationOnce(async () => {
      depths.settle.push(dbCtx.depth);
      return 'concluded';
    });
    dbInsertMock.mockImplementation(() => {
      depths.insert.push(dbCtx.depth);
      return { values: vi.fn(() => Promise.resolve()) };
    });

    const res = await postMessage({ content: 'hi' });

    expect(res.status).toBe(202);
    expect(settleBlockedTurnForNewMessage).toHaveBeenCalledWith(activeSession);
    expect(depths.select.length).toBeGreaterThan(0);
    expect(depths.select.every((d) => d === 1)).toBe(true);
    expect(depths).toMatchObject({ reserve: [0], getOrCreate: [1], settle: [0], insert: [1] });
    expect(releaseUnusedAiBudgetReservationMock).not.toHaveBeenCalled();
    expect(dbCtx.depth).toBe(0);
  });

  it('#3127: a settle that does not conclude releases the reservation with no DB context held', async () => {
    managerMock.tryTransitionToProcessing.mockReturnValue(false);
    vi.mocked(settleBlockedTurnForNewMessage).mockResolvedValueOnce('still_processing');
    let releaseDepth = -1;
    releaseUnusedAiBudgetReservationMock.mockImplementationOnce(async () => {
      releaseDepth = dbCtx.depth;
      return { kind: 'released' };
    });

    const res = await postMessage({ content: 'hi' });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/wrapping up the previous turn/);
    expect(releaseDepth).toBe(0);
  });

  it('#3127: a session that fails to materialise releases its reservation with no DB context held', async () => {
    let getOrCreateDepth = -1;
    managerMock.getOrCreate.mockImplementation(async () => {
      getOrCreateDepth = dbCtx.depth;
      throw new Error('sdk bootstrap failed');
    });
    let releaseDepth = -1;
    releaseUnusedAiBudgetReservationMock.mockImplementationOnce(async () => {
      releaseDepth = dbCtx.depth;
      return { kind: 'released' };
    });

    const res = await postMessage({ content: 'hi' });

    expect(res.status).toBe(500);
    expect(getOrCreateDepth).toBe(1);
    expect(releaseUnusedAiBudgetReservationMock).toHaveBeenCalledTimes(1);
    expect(releaseDepth).toBe(0);
    expect(dbInsertMock).not.toHaveBeenCalled();
  });

  it('409 concurrency path releases the reservation taken for the losing turn', async () => {
    reserveAiBudgetMock.mockResolvedValueOnce({
      kind: 'reserved',
      reservationId: 'res-concurrency-loser',
      reservedCostCents: 100,
    });
    managerMock.tryTransitionToProcessing.mockReturnValue(false);
    // settleBlockedTurnForNewMessage mock (module-level) resolves
    // 'not_blocked_on_approvals' by default — not 'concluded' — so the guard
    // never re-tries tryTransitionToProcessing and the route must release.

    const res = await postMessage({ content: 'hi' });
    expect(res.status).toBe(409);

    expect(releaseUnusedAiBudgetReservationMock).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG_ID, reservationId: 'res-concurrency-loser' }),
    );
  });

  it('a DLP-blocked prompt takes NO reservation — capacity is not burned before dispatch is possible', async () => {
    applyDlpMock.mockResolvedValueOnce({
      action: 'block',
      blockReason: 'dlp_blocked:iban',
      redactions: [{ rule: 'iban', count: 1, location: 'text' }],
    });

    const res = await postMessage({ content: 'acct DE89370400440532013000' });
    expect(res.status).toBe(400);

    expect(reserveAiBudgetMock).not.toHaveBeenCalled();
    expect(releaseUnusedAiBudgetReservationMock).not.toHaveBeenCalled();
    expect(managerMock.getOrCreate).not.toHaveBeenCalled();
  });

  it('a failed user-message insert releases the reservation it already claimed and 500s', async () => {
    reserveAiBudgetMock.mockResolvedValueOnce({
      kind: 'reserved',
      reservationId: 'res-insert-failure',
      reservedCostCents: 250,
    });
    dbInsertMock.mockImplementation(() => ({
      values: vi.fn(() => Promise.reject(new Error('insert failed'))),
    }));

    const res = await postMessage({ content: 'hi' });
    expect(res.status).toBe(500);

    // The turn never dispatched (insert failed before pushMessage), so this
    // is a proven pre-dispatch failure — releasing the reservation here is
    // correct, unlike releasing after a turn has actually been handed to the SDK.
    expect(releaseUnusedAiBudgetReservationMock).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG_ID, reservationId: 'res-insert-failure' }),
    );
    expect(activeSession.budgetReservationId).toBeUndefined();
  });

  it('Stop pressed before the message was handed on: keeps the message, never hands it to the model, ends the turn and frees the reservation', async () => {
    reserveAiBudgetMock.mockResolvedValueOnce({ kind: 'reserved', reservationId: 'res-stopped', reservedCostCents: 100 });
    const values = vi.fn(async () => {
      // The stop route answers while the message is being saved.
      activeSession.userInterrupted = true;
    });
    dbInsertMock.mockImplementation(() => ({ values }));

    const res = await postMessage({ content: 'hi' });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ accepted: true });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ role: 'user', content: 'hi' }));
    const input = activeSession.inputController as unknown as { pushMessage: ReturnType<typeof vi.fn> };
    expect(input.pushMessage).not.toHaveBeenCalled();
    expect(managerMock.startTurnTimeout).not.toHaveBeenCalled();
    expect(activeSession.state).toBe('idle');
    expect(activeSession.userInterrupted).toBe(false);
    expect(activeSession.budgetReservationId).toBeUndefined();
    expect((activeSession.eventBus as unknown as { publish: ReturnType<typeof vi.fn> }).publish)
      .toHaveBeenCalledWith({ type: 'done', stopped: true });
    expect(releaseUnusedAiBudgetReservationMock).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG_ID, reservationId: 'res-stopped' }),
    );
  });

  it('a new message ends the watch a stop left behind, so its own changes reach the pane', async () => {
    const { stopClientTurn, isClientTurnStopped } = await import('./sessionTurn');
    const { SessionEventBus } = await import('../../services/sessionEventBus');
    const active = activeSession as unknown as import('../../services/streamingSessionManager').ActiveSession;
    Object.assign(activeSession, { eventBus: new SessionEventBus() });
    Object.assign(managerMock, { interrupt: vi.fn(async () => ({ interrupted: true })) });
    await stopClientTurn(active);
    expect(isClientTurnStopped(active)).toBe(true);
    expect((await postMessage({ content: 'hi' })).status).toBe(202);
    expect(isClientTurnStopped(active)).toBe(false);
  });
});
