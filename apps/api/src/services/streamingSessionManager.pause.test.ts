/**
 * #11990 W01: Pause survives a rebuild. The web chat removes and rebuilds its
 * in-memory session on every message, and a restart starts from nothing, so
 * getOrCreate takes the pause from `ai_sessions.paused_at` (the real
 * services/aiSessionPause.ts runs here; only the row read is stubbed).
 *
 * Mock harness from streamingSessionManager.approvalMode.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { queryMock, getEffectiveAiBudgetMock, loadApprovalWaitBudgetMsMock, readRow } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  getEffectiveAiBudgetMock: vi.fn(),
  loadApprovalWaitBudgetMsMock: vi.fn(),
  readRow: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
vi.mock('./wisp/chatCeiling', () => ({
  lookupWispGrant: vi.fn(async () => null),
  unreachableWispAuth: (auth: unknown) => auth,
  WispSessionUnavailableError: class WispSessionUnavailableError extends Error {},
}));
vi.mock('../db', () => ({
  db: {
    select: vi.fn((columns?: Record<string, unknown>) => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(() => (columns && 'pausedAt' in columns ? readRow() : Promise.resolve([]))) })),
      })),
    })),
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })) })),
    insert: vi.fn(() => ({ values: vi.fn(() => Promise.resolve()) })),
  },
  withDbAccessContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn()),
  withSystemDbAccessContextIsolated: vi.fn(async (fn: () => unknown) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('./effectiveSettings', () => ({
  getEffectiveAiBudget: (...args: unknown[]) => getEffectiveAiBudgetMock(...args),
}));

vi.mock('./aiApprovalTimeout', () => ({
  DEFAULT_APPROVAL_WAIT_BUDGET_MS: 300_000,
  loadApprovalWaitBudgetMs: (...args: unknown[]) => loadApprovalWaitBudgetMsMock(...args),
}));

vi.mock('./aiCostTracker', () => ({
  sumInputTokens: () => 0,
}));
vi.mock('./aiBudgetReservations', () => ({
  markAiBudgetReservationIndeterminate: vi.fn(async () => ({ kind: 'indeterminate' })),
  readSdkUsageSnapshot: vi.fn(async () => null),
}));
vi.mock('./aiModels/platformModels', async (orig) => ({
  ...(await orig<typeof import('./aiModels/platformModels')>()),
  getPlatformModelByModelId: vi.fn(async () => null),
}));
vi.mock('./aiModels/settleInvocation', async (orig) => ({
  ...(await orig<typeof import('./aiModels/settleInvocation')>()),
  settleInvocation: vi.fn(async () => ({ costCents: 0, invocationIds: [], deferred: false })),
}));
vi.mock('./aiAgent', () => ({ sanitizeErrorForClient: (e: unknown) => String(e) }));
vi.mock('./sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('./aiAgentSdkTools', () => ({
  createBreezeMcpServer: vi.fn(() => ({ type: 'sdk' })),
  BREEZE_MCP_TOOL_NAMES: ['mcp__breeze__query_devices'],
}));
vi.mock('./aiAgentSdk', () => ({
  createSessionPreToolUse: vi.fn(() => vi.fn()),
  createSessionPostToolUse: vi.fn(() => vi.fn()),
  settleApprovalWaits: vi.fn(),
}));
vi.mock('./aiToolOutput', () => ({
  redactAiToolOutputText: (s: string) => s,
  redactSensitiveToolInput: (s: unknown) => s,
}));
vi.mock('./clientIp', () => ({ getTrustedClientIpOrUndefined: () => undefined }));
// Keeps the lazy real ./flows/flowTools graph (~5 s cold) out of whichever test reaches it first (#11011).
vi.mock('./flows/flowTools', () => ({ resolveFlowTools: async () => [] }));

import { StreamingSessionManager } from './streamingSessionManager';
import { setLivePause } from './aiSessionPause';
import { makeResolvedModel } from './aiModels/__fixtures__/resolvedModel';
import { buildOrgAccessClosures } from '../middleware/auth';
import type { AuthContext } from '../middleware/auth';

const ORG_ID = 'aaaaaaaa-1111-4222-8333-444455556666';
const USER_ID = 'eeeeeeee-1111-4222-8333-444455556666';

const DB_SESSION = {
  orgId: ORG_ID,
  sdkSessionId: null,
  maxTurns: 50,
  turnCount: 0,
  systemPrompt: null,
  deviceId: null,
};

const PLATFORM_CONFIG = makeResolvedModel('platform');

function makeAuth(): AuthContext {
  return {
    scope: 'organization',
    orgId: ORG_ID,
    partnerId: null,
    accessibleOrgIds: [ORG_ID],
    ...buildOrgAccessClosures([ORG_ID]),
    user: { id: USER_ID, email: 'tech@msp.example' },
  } as unknown as AuthContext;
}

function budget(approvalMode: string) {
  return {
    enabled: true,
    monthlyBudgetCents: null,
    dailyBudgetCents: null,
    maxTurnsPerSession: 50,
    messagesPerMinutePerUser: 20,
    messagesPerHourPerOrg: 200,
    approvalMode,
    alertThresholdPercents: [],
  };
}

function create(manager: StreamingSessionManager, id: string) {
  return manager.getOrCreate(id, DB_SESSION, makeAuth(), undefined, 'PROMPT', undefined, PLATFORM_CONFIG);
}

const PAUSED = [{ pausedAt: new Date('2026-12-21T10:00:00Z') }];
const RUNNING = [{ pausedAt: null }];
const ID = 'sess-pause';

describe('getOrCreate: the stored pause (#11990 W01)', () => {
  let manager: StreamingSessionManager;

  beforeEach(() => {
    vi.clearAllMocks();
    queryMock.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        await new Promise(() => undefined);
      },
      interrupt: vi.fn(),
      close: vi.fn(),
    }));
    getEffectiveAiBudgetMock.mockResolvedValue(budget('auto_approve'));
    loadApprovalWaitBudgetMsMock.mockResolvedValue(300_000);
    readRow.mockReset();
    readRow.mockResolvedValue(RUNNING);
    manager = new StreamingSessionManager();
  });

  afterEach(() => {
    manager.shutdown();
  });

  describe('a session that is built', () => {
    it('is not paused when the chat is not paused', async () => {
      const session = await create(manager, ID);
      expect(session.isPaused).toBe(false);
      expect(session.approvalMode).toBe('auto_approve');
    });

    it('is paused after the chat rebuilt it for the next message', async () => {
      const first = await create(manager, ID);
      setLivePause([first], true);
      readRow.mockResolvedValue(PAUSED);
      manager.remove(ID); // routes/ai.ts does this on every message

      const second = await create(manager, ID);

      expect(second).not.toBe(first);
      expect(second.isPaused).toBe(true);
      expect(second.pauseStateUnknown ?? false).toBe(false);
    });

    it('is paused in another process (a new manager that never saw the pause)', async () => {
      readRow.mockResolvedValue(PAUSED);
      const other = new StreamingSessionManager();
      try {
        expect((await create(other, ID)).isPaused).toBe(true);
      } finally {
        other.shutdown();
      }
    });

    it('is treated as paused when the stored state cannot be read', async () => {
      readRow.mockRejectedValue(new Error('db down'));
      const session = await create(manager, ID);
      expect(session.isPaused).toBe(true);
      expect(session.pauseStateUnknown).toBe(true);
    });

    it('is paused when the pause was saved while it was being built', async () => {
      // The read sees the row from before the save; the route finds no live
      // session to mark, because this one is not registered yet.
      readRow.mockImplementationOnce(async () => {
        expect(manager.get(ID)).toBeUndefined();
        setLivePause([], true);
        return RUNNING;
      });
      readRow.mockResolvedValue(PAUSED);
      expect((await create(manager, ID)).isPaused).toBe(true);
    });

    it('is paused until the state is known: no tool call can run card-free before that', async () => {
      let answer!: (rows: unknown) => void;
      readRow.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      const { createSessionPreToolUse } = await import('./aiAgentSdk');
      const building = create(manager, ID);
      await vi.waitFor(() => expect(readRow).toHaveBeenCalled());
      const beingBuilt = vi.mocked(createSessionPreToolUse).mock.lastCall![0] as unknown as { isPaused: boolean };
      expect(beingBuilt.isPaused).toBe(true);
      answer(RUNNING);
      expect((await building).isPaused).toBe(false);
    });
  });

  describe('a session that is reused for the next turn', () => {
    it('takes a pause it did not know about', async () => {
      const first = await create(manager, ID);
      readRow.mockResolvedValue(PAUSED);
      const second = await create(manager, ID);
      expect(second).toBe(first);
      expect(second.isPaused).toBe(true);
    });

    it('is treated as paused when the state cannot be read, and recovers when it can', async () => {
      const session = await create(manager, ID);
      readRow.mockRejectedValue(new Error('db down'));
      await create(manager, ID);
      expect(session).toMatchObject({ isPaused: true, pauseStateUnknown: true });

      readRow.mockResolvedValue(RUNNING);
      await create(manager, ID);
      expect(session).toMatchObject({ isPaused: false, pauseStateUnknown: false });
    });

    it('keeps a pause whose save has not committed yet', async () => {
      const session = await create(manager, ID);
      session.isPaused = true; // the pause route marks the live session first
      await create(manager, ID);
      expect(session.isPaused).toBe(true);
    });

    it('does not change the gate under a turn that is already running', async () => {
      const session = await create(manager, ID);
      session.state = 'processing';
      readRow.mockRejectedValue(new Error('db down'));
      await create(manager, ID);
      expect(session.isPaused).toBe(false);
    });

    it('does not lift a pause under a turn that started while the state was read', async () => {
      const session = await create(manager, ID);
      readRow.mockRejectedValueOnce(new Error('db down'));
      await create(manager, ID);
      expect(session).toMatchObject({ isPaused: true, pauseStateUnknown: true });

      readRow.mockImplementationOnce(async () => {
        session.state = 'processing'; // another request won the turn
        return RUNNING;
      });
      await create(manager, ID);
      expect(session.isPaused).toBe(true);
    });
  });
});
