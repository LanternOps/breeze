/**
 * Stop, end to end inside the API: the real route, the real session manager,
 * the real tool bridge and the real tool handler; only the Agent SDK, the
 * database and the settlement are stand-ins. Proves what the mocked route test
 * cannot: a change that waits for the person is closed and cannot be applied
 * afterwards, the text written so far is kept, and the turn is booked once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const m = vi.hoisted(() => ({
  query: vi.fn(),
  settle: vi.fn(),
  insert: vi.fn(),
  select: vi.fn(),
  CLIENT_USER_ID: 'beefbeef-1111-4222-8333-444455556666',
  ORG_ID: '0c0c0c0c-1111-4222-8333-444455556666',
  SESSION_ID: 'a1a1a1a1-1111-4222-8333-444455556666',
}));

vi.mock('@anthropic-ai/claude-agent-sdk', async (orig) => ({
  ...(await orig<typeof import('@anthropic-ai/claude-agent-sdk')>()),
  query: m.query,
}));
vi.mock('../../middleware/clientAiAuth', () => ({
  clientAiDbAccessContext: (orgId: string) => ({ scope: 'organization', orgId, accessibleOrgIds: [orgId] }),
  clientAiAuthMiddleware: (c: any, next: any) => {
    c.set('clientAiAuth', { clientUserId: m.CLIENT_USER_ID, orgId: m.ORG_ID, email: 'finance.user@example.com', name: null, token: 't' });
    return next();
  },
  requireClientAiEnabledMiddleware: async (c: any, next: any) => {
    const { defaultClientAiPolicy } = await import('../../services/clientAiPolicy');
    c.set('clientAiPolicy', { ...defaultClientAiPolicy(m.ORG_ID), enabled: true });
    return next();
  },
}));
vi.mock('../../db', () => ({
  db: {
    select: m.select,
    insert: m.insert,
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })) })),
  },
  withDbAccessContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../../services/wisp/chatCeiling', () => ({
  lookupWispGrant: vi.fn(async () => null),
  unreachableWispAuth: (auth: unknown) => auth,
  WispSessionUnavailableError: class WispSessionUnavailableError extends Error {},
}));
vi.mock('../../services/effectiveSettings', () => ({
  getEffectiveAiBudget: vi.fn(() => Promise.resolve({ approvalMode: 'per_step' })),
}));
vi.mock('../../services/aiBudgetReservations', () => ({
  markAiBudgetReservationIndeterminate: vi.fn(async () => undefined),
  readSdkUsageSnapshot: vi.fn(async () => null),
}));
vi.mock('../../services/aiModels/platformModels', async (orig) => ({
  ...(await orig<typeof import('../../services/aiModels/platformModels')>()),
  getPlatformModelByModelId: vi.fn(async () => null),
}));
vi.mock('../../services/aiModels/settleInvocation', async (orig) => ({
  ...(await orig<typeof import('../../services/aiModels/settleInvocation')>()),
  settleInvocation: m.settle,
}));
vi.mock('../../services/aiAgent', () => ({ sanitizeErrorForClient: () => 'generic error' }));
vi.mock('../../services/aiAgentSdk', () => ({
  settleBlockedTurnForNewMessage: vi.fn(async () => 'not_blocked_on_approvals'),
  settleApprovalWaits: vi.fn(),
  createSessionPreToolUse: vi.fn(() => vi.fn()),
  createSessionPostToolUse: vi.fn(() => vi.fn()),
}));
vi.mock('../../services/aiAgentSdkTools', () => ({
  createBreezeMcpServer: vi.fn(() => ({ type: 'sdk' })),
  BREEZE_MCP_TOOL_NAMES: [],
}));
vi.mock('../../services/flows/flowTools', () => ({ resolveFlowTools: async () => [] }));
vi.mock('../../services/toolSources/resolver', () => ({ resolveTenantTools: vi.fn(async () => []) }));
vi.mock('../../services/sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('../../services/auditEvents', () => ({ writeAuditEvent: vi.fn(), requestLikeFromSnapshot: () => ({ req: { header: () => undefined } }) }));
vi.mock('../../services/clientAiUsage', () => ({
  recordClientUsage: vi.fn(async () => undefined), checkClientBudget: vi.fn(async () => null), getRemainingClientBudgetUsd: vi.fn(async () => undefined),
}));
vi.mock('../../services/rate-limit', () => ({ rateLimiter: vi.fn(async () => ({ allowed: true, remaining: 9, resetAt: new Date() })) }));
vi.mock('../../services/redis', () => ({ getRedis: vi.fn(() => ({}) as never) }));
vi.mock('../../services/clientAiDlp', () => ({
  applyDlp: vi.fn(async (i: { text?: string }) => ({ action: 'allow', text: i.text, redactions: [] })),
}));

import { clientAiSessionRoutes } from './sessions';
import { streamingSessionManager, type ActiveSession } from '../../services/streamingSessionManager';
import { _pendingCountForTests } from '../../services/clientAiToolBridge';
import { makeClientToolHandler } from '../../services/clientAiTools';
import { makeResolvedModel } from '../../services/aiModels/__fixtures__/resolvedModel';
import { turnBindingFrom } from '../../services/aiModels/turnBinding';
import { baseAuth, baseDbSession, sdkResult } from '../../services/__testutils__/streamingSessionManagerHarness';

const PARTIAL = 'I will now fill the';
const ROW = { id: m.SESSION_ID, orgId: m.ORG_ID, clientUserId: m.CLIENT_USER_ID, type: 'excel_client', status: 'active' };
const inserted: Array<Record<string, unknown>> = [];

const app = new Hono().route('/client-ai/sessions', clientAiSessionRoutes);
const post = (path: string, body?: unknown) => app.request(`/client-ai/sessions/${m.SESSION_ID}${path}`, {
  method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
  ...(body ? { body: JSON.stringify(body) } : {}),
});

beforeEach(() => {
  vi.clearAllMocks();
  inserted.length = 0;
  m.settle.mockImplementation(async () => ({ costCents: 0, invocationIds: [], deferred: false }));
  m.insert.mockImplementation(() => ({ values: vi.fn(async (v: Record<string, unknown>) => { inserted.push(v); }) }));
  m.select.mockImplementation(() => ({ from: () => ({ where: () => ({ limit: async () => [ROW] }) }) }));
});
afterEach(() => streamingSessionManager.remove(m.SESSION_ID));

/**
 * One turn of the scripted assistant: it writes some text, asks for a write,
 * and (as the real CLI does when it is interrupted) ends the turn with a
 * non-success result once `interrupt()` is called.
 */
async function turnWaitingOnAWrite(opts: { callToolAfterStop?: boolean } = {}) {
  let session!: ActiveSession;
  let start!: () => void; const started = new Promise<void>((r) => (start = r));
  let halt!: () => void; const halted = new Promise<void>((r) => (halt = r));
  let close!: () => void; const closed = new Promise<void>((r) => (close = r));
  const tools: Array<Promise<{ isError?: boolean; content: Array<{ text: string }> }>> = [];
  const callWrite = (id: string) => tools.push(
    makeClientToolHandler('excel', 'write_range', () => session)(
      { address: 'A1', values: [['x']] }, { _meta: { 'claudecode/toolUseId': id } },
    ),
  );
  const interrupt = vi.fn(async () => { halt(); });
  m.query.mockImplementation(() => ({
    async *[Symbol.asyncIterator]() {
      await started;
      yield { type: 'stream_event', event: { type: 'message_start' } };
      if (!opts.callToolAfterStop) callWrite('toolu_waiting');
      await halted;
      if (opts.callToolAfterStop) callWrite('toolu_late');
      await Promise.all(tools);
      yield { type: 'assistant', message: { model: 'claude-x', content: [{ type: 'text', text: PARTIAL }], usage: { input_tokens: 11, output_tokens: 7 } } };
      yield { ...sdkResult({ subtype: 'error_during_execution', modelUsage: { 'claude-x': { inputTokens: 11, outputTokens: 7 } } }), errors: ['aborted'] };
      await closed;
    },
    interrupt,
    close: vi.fn(() => close()),
  }));
  const model = makeResolvedModel('platform', { surface: 'office_chat' });
  session = await streamingSessionManager.getOrCreate(
    m.SESSION_ID, baseDbSession, baseAuth, undefined, 'PROMPT', undefined, model,
  );
  session.clientWriteMode = 'readwrite';
  expect(streamingSessionManager.tryTransitionToProcessing(session, 'res-1', { turnBinding: turnBindingFrom(model) })).toBe(true);
  start();
  if (!opts.callToolAfterStop) await vi.waitFor(() => expect(_pendingCountForTests()).toBe(1));
  const ended = () => vi.waitFor(() => expect(session.state).toBe('idle'));
  return { session, tools, interrupt, ended };
}

const events = (s: ActiveSession) => s.eventBus.getReplayEvents() as unknown as Array<Record<string, unknown>>;

describe('POST /:id/stop on the real manager and the real bridge', () => {
  it('ends the turn, closes the waiting change for good, keeps the text and books the turn once', async () => {
    const { session, tools, interrupt, ended } = await turnWaitingOnAWrite();

    const res = await post('/stop');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stopped: true });
    expect(interrupt).toHaveBeenCalledTimes(1);
    await ended();

    // The assistant was told that the change did not happen.
    expect((await tools[0]!).isError).toBe(true);
    expect(_pendingCountForTests()).toBe(0);
    expect(events(session)).toContainEqual(expect.objectContaining({ type: 'tool_completed', status: 'error' }));
    // Apply pressed afterwards: the server no longer takes it.
    const late = await post('/tool-results', { toolUseId: 'toolu_waiting', status: 'success', output: { ok: true } });
    expect(late.status).toBe(404);

    // The end is told as an end, not as a failure.
    expect(events(session).filter((e) => e.type === 'error')).toEqual([]);
    expect(events(session).filter((e) => e.type === 'done')).toEqual([expect.objectContaining({ stopped: true })]);
    // Text kept, turn settled against its own reservation.
    expect(inserted).toContainEqual(expect.objectContaining({ role: 'assistant', content: PARTIAL }));
    expect(m.settle).toHaveBeenCalledTimes(1);
    expect(m.settle.mock.calls[0]![0]).toMatchObject({ reservationId: 'res-1' });

    // Pressed again after the end.
    const again = await post('/stop');
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ stopped: false, reason: 'not_running' });
    expect(session.state).toBe('idle');
  });

  it('a change the assistant asks for after the stop does not keep the turn open', async () => {
    const { session, tools, ended } = await turnWaitingOnAWrite({ callToolAfterStop: true });
    expect(await (await post('/stop')).json()).toEqual({ stopped: true });
    await ended();
    expect((await tools[0]!).isError).toBe(true);
    expect(_pendingCountForTests()).toBe(0);
    streamingSessionManager.remove(m.SESSION_ID);
    await vi.waitFor(() => expect(session.eventBus.subscriberCount).toBe(0));
  });
});
