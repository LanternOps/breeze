import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureException } from '../services/sentry';

const {
  persistDesktopFinalizationIntentMock,
  finalizeDesktopSessionOnceMock,
  enqueueDesktopSessionFinalizationMock,
  ensureDesktopStreamStoppedMock,
} = vi.hoisted(() => ({
  persistDesktopFinalizationIntentMock: vi.fn(async ({ finalization }: any) => ({
    input: finalization,
    canonicalPayload: JSON.stringify(finalization),
    payloadSha256: 'a'.repeat(64),
  })),
  finalizeDesktopSessionOnceMock: vi.fn(async () => 'finalized' as const),
  enqueueDesktopSessionFinalizationMock: vi.fn(async ({ sessionId, finalizationId }: any) => ({
    acknowledged: true as const,
    jobId: `desktop-finalize-${sessionId}-${finalizationId}`,
  })),
  ensureDesktopStreamStoppedMock: vi.fn(async ({ finalizationId }: any) => ({
    state: 'pending',
    commandId: finalizationId,
    reason: 'delivery_unacknowledged',
  })),
}));

// Existing route cases exercise the non-isolated ICE plan.
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('./remote/desktopRelayPolicy', async () => {
  const { getIceServers } = await import('./remote/helpers');
  return {
    resolveDesktopIcePlan: async (_deviceId: string, scope: import('./remote/helpers').TurnCredentialScope) => ({
      ok: true,
      relayOnly: false,
      iceServers: getIceServers(scope),
    }),
  };
});

vi.mock('../services/desktopSessionFinalization', () => ({
  persistDesktopFinalizationIntent: persistDesktopFinalizationIntentMock,
  finalizeDesktopSessionOnce: finalizeDesktopSessionOnceMock,
}));

vi.mock('../jobs/desktopSessionFinalizationWorker', () => ({
  enqueueDesktopSessionFinalization: enqueueDesktopSessionFinalizationMock,
}));

vi.mock('../services/desktopSessionStop', () => ({
  ensureDesktopStreamStopped: ensureDesktopStreamStoppedMock,
}));

// -------------------------------------------------------------------
// Mocks — must be declared before any import that triggers the modules
// -------------------------------------------------------------------

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn()
  },
  // remoteDesktopStartIntent.ts (real impl, not mocked in this file) throws
  // unless this reports an open db access context.
  hasDbAccessContext: vi.fn(() => true)
}));

vi.mock('../db/schema', () => ({
  remoteSessions: {
    id: 'remoteSessions.id',
    deviceId: 'remoteSessions.deviceId',
    status: 'remoteSessions.status',
    desktopStartGeneration: 'remoteSessions.desktopStartGeneration',
    terminalGeneration: 'remoteSessions.terminalGeneration',
    terminationPhase: 'remoteSessions.terminationPhase',
  },
  devices: { id: 'devices.id' },
  users: { id: 'users.id', status: 'users.status' },
  patchPolicies: {},
  alertRules: {},
  backupConfigs: {},
  securityPolicies: {},
  automationPolicies: {},
  maintenanceWindows: {},
  softwarePolicies: {},
  sensitiveDataPolicies: {},
  peripheralPolicies: {}
}));

vi.mock('../services/remoteSessionAuth', () => ({
  consumeWsTicket: vi.fn(),
  consumeDesktopConnectCode: vi.fn(),
  getViewerAccessTokenExpirySeconds: vi.fn(() => 900)
}));

vi.mock('../services/jwt', () => ({
  createAccessToken: vi.fn(async () => 'mock-access-token-xyz')
}));

vi.mock('../services/viewerTokenRevocation', () => ({
  isViewerJtiRevoked: vi.fn(async () => false),
  isViewerSessionRevoked: vi.fn(async () => false),
  lookupViewerSessionRevocation: vi.fn(async () => 'clear'),
  revokeViewerSession: vi.fn(async () => undefined),
}));

vi.mock('../services/remoteWsAuthorization', () => ({
  authorizeConsumedRemoteWsTicket: vi.fn(),
  revalidateRemoteWsAuthorityBounded: vi.fn(async () => ({ ok: true, context: {} })),
}));

vi.mock('./agentWs', () => ({
  sendCommandToAgent: vi.fn(() => true),
  isAgentConnected: vi.fn(() => true)
}));

vi.mock('../services/remoteAccessPolicy', () => ({
  checkRemoteAccess: vi.fn().mockResolvedValue({ allowed: true }),
  resolveDesktopSessionPolicy: vi.fn().mockResolvedValue({ blankWallpaper: true }),
  resolveRemoteAccessForDevice: vi.fn().mockResolvedValue({
    settings: { webrtcDesktop: true, vncRelay: true, remoteTools: true, enableProxy: true, defaultAllowedPorts: [], autoEnableProxy: false, maxConcurrentTunnels: 5, idleTimeoutMinutes: 5, maxSessionDurationHours: 8 },
    policyName: null,
    policyId: null,
  }),
}));

vi.mock('../services/redis', () => ({
  getRedis: vi.fn(() => ({})),
}));

vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({
    allowed: true,
    remaining: 9,
    resetAt: new Date(Date.now() + 60_000),
  })),
}));

vi.mock('./remote/helpers', () => ({
  createDesktopStartCommandId: vi.fn((id: string) => `desk-start-${id}-${crypto.randomUUID()}`),
  logSessionAudit: vi.fn(async () => undefined),
  getIceServers: vi.fn(() => []),
  buildRemoteSessionPromptPayload: vi.fn(async () => undefined),
}));

vi.mock('../services/clientIp', () => ({
  getTrustedClientIp: vi.fn(() => '127.0.0.1'),
}));

vi.mock('../services/remoteRevocationLease', () => ({
  AGENT_UPGRADE_REQUIRED_CODE: 'agent_upgrade_required',
  AGENT_UPGRADE_REQUIRED_MESSAGE: 'agent update required',
  prepareRevocationLeaseForStart: vi.fn(async () => ({
    ok: true,
    lease: {
      token: 'lease-token',
      expiresAt: 1_000_060_000,
      hardDeadline: 1_000_600_000,
      renewEverySec: 25,
      graceSec: 90,
    },
  })),
  renewRevocationLease: vi.fn(async () => ({
    status: 'renewed',
    expiresAt: 1_000_060_000,
    hardDeadline: 1_000_600_000,
    renewEverySec: 25,
    graceSec: 90,
  })),
}));

// -------------------------------------------------------------------
// Imports (after mocks)
// -------------------------------------------------------------------
import { db } from '../db';
import { endRemoteSessionsOnAgentMove } from './agentMoveTeardown';
import { registerLocalAgentSockets, type LocalAgentSockets } from '../services/localAgentSockets';
import { lookupViewerSessionRevocation } from '../services/viewerTokenRevocation';
import { REMOTE_LIVE_CHECK_GRACE_MS } from '../services/remoteLiveCheck';
import { expiringTestLeases } from '../__tests__/helpers/expiringTestLeases';
import { renewRevocationLease } from '../services/remoteRevocationLease';
import { revalidateRemoteWsAuthorityBounded } from '../services/remoteWsAuthorization';
import { consumeWsTicket, consumeDesktopConnectCode, getViewerAccessTokenExpirySeconds } from '../services/remoteSessionAuth';
import { createAccessToken } from '../services/jwt';
import { sendCommandToAgent, isAgentConnected } from './agentWs';
import {
  handleDesktopFrame,
  registerDesktopFrameCallback,
  unregisterDesktopFrameCallback,
  createDesktopWsRoutes,
  isDesktopSessionOwnedByAgent,
  getActiveDesktopSessionCount,
  __createDesktopSharedLeasesForTest,
  __resetDesktopWsForTest,
  closeDesktopSessionLifecycle,
  endDesktopRelaysOnAgentMove,
  holdsDesktopRelays,
  settleDesktopStreamStart,
} from './desktopWs';

/**
 * Play the agent accepting the relay's published desktop_stream_start (the
 * relay forwards nothing and sends no "connected" before that). Throws when the
 * open published no start: call it only where one is expected.
 */
function acceptPublishedStart(): void {
  const calls = vi.mocked(sendCommandToAgent).mock.calls.filter(
    ([, cmd]) => (cmd as { type?: string }).type === 'desktop_stream_start',
  );
  const last = calls.at(-1);
  if (!last) throw new Error("acceptPublishedStart: the open published no desktop_stream_start");
  const [agentId, cmd] = last as unknown as [string, { id: string; payload: { sessionId: string } }];
  settleDesktopStreamStart(cmd.payload.sessionId, agentId, cmd.id, { outcome: 'accepted' });
}

// -------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------

const SESSION_ID = 'session-desktop-001';
const DEVICE_ID = 'device-xyz';
const AGENT_ID = 'agent-xyz';
// Mirror PING_INTERVAL_MS in desktopWs.ts (30s).
const PING_INTERVAL_MS = 30_000;

// Use a unique user ID per successful onOpen to avoid the in-memory
// rate limiter (10 connections per user per 60s) blocking later tests.
let userIdCounter = 0;
function nextUserId(): string {
  return `user-desk-${++userIdCounter}`;
}

function wsMock() {
  return {
    send: vi.fn(),
    close: vi.fn()
  };
}

function mockSelectChain(result: unknown) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(result)
      }),
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(result)
        })
      })
    })
  } as any;
}

function mockUpdateNoReturn() {
  return {
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{ id: SESSION_ID, generation: 1n }]),
      }),
    })
  } as any;
}

// select().from().where().limit().for('update') — the row-locked read
// commitDesktopStreamStartIntent issues (real impl in
// remoteDesktopStartIntent.ts, not mocked in this file).
function mockSelectLimitForChain(result: unknown) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockReturnValue({
          for: vi.fn().mockResolvedValue(result)
        })
      })
    })
  } as any;
}

/**
 * Capture the WS handler factory returned by createDesktopWsRoutes.
 */
function captureWsHandlers(sessionId: string, ticket?: string, sharedLeases = __createDesktopSharedLeasesForTest()) {
  let capturedFactory: any;

  const upgradeWebSocket = vi.fn((factory: any) => {
    capturedFactory = factory;
    return (_c: any, _next: any) => {};
  });

  createDesktopWsRoutes(upgradeWebSocket, {
    sharedLeases,
  });

  const fakeContext = {
    req: {
      param: vi.fn((key: string) => (key === 'id' ? sessionId : undefined)),
      query: vi.fn((key: string) => (key === 'ticket' ? ticket : undefined)),
      header: vi.fn(() => undefined)
    }
  };

  return capturedFactory(fakeContext);
}

/**
 * Set up database + auth mocks so that onOpen succeeds.
 * Uses a unique user ID each time to avoid the in-memory rate limiter.
 */
function setupSuccessfulValidation(sessionId = SESSION_ID) {
  const userId = nextUserId();

  const ticketRecord = {
    ok: true as const,
    sessionId,
    sessionType: 'desktop' as const,
    userId,
    expiresAt: Date.now() + 60_000
  };

  vi.mocked(consumeWsTicket).mockResolvedValue(ticketRecord);

  const user = { id: userId, status: 'active' };
  const session = {
    id: sessionId,
    type: 'desktop',
    userId,
    status: 'pending',
    deviceId: DEVICE_ID
  };
  const device = {
    id: DEVICE_ID,
    agentId: AGENT_ID,
    hostname: 'test-host',
    osType: 'windows',
    status: 'online',
    orgId: 'org-test-1'
  };

  vi.mocked(db.select)
    .mockReturnValueOnce(mockSelectChain([user]))
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ session, device }])
          })
        })
      })
    } as any)
    // commitDesktopStreamStartIntent: row-locked read
    .mockReturnValueOnce(mockSelectLimitForChain([{
      status: session.status,
      terminationPhase: 'none',
      generation: 0n
    }]))
    // assertDesktopStartIntentCurrent: pre-send re-read
    .mockReturnValueOnce(mockSelectChain([{ terminationPhase: 'none', generation: 1n }]));

  vi.mocked(isAgentConnected).mockReturnValue(true);
  vi.mocked(sendCommandToAgent).mockReturnValue(true);
  vi.mocked(db.update).mockReturnValue(mockUpdateNoReturn() as any);

  const mockTeardownFlag = vi.mocked(lookupViewerSessionRevocation);
  mockTeardownFlag.mockResolvedValue('clear');

  return { userId, mockTeardownFlag };
}

/**
 * Build the Hono app with the desktop WS routes mounted (for HTTP endpoint tests)
 */
function buildApp() {
  const upgradeWebSocket = vi.fn((_factory: any) => {
    return (_c: any, _next: any) => {};
  });
  return createDesktopWsRoutes(upgradeWebSocket);
}

// -------------------------------------------------------------------
// Tests
// -------------------------------------------------------------------


describe('desktopWs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetDesktopWsForTest();
  });

  // ==========================================
  // WebSocket handler — onClose
  // ==========================================

  describe('onClose', () => {
    it('publishes one cleanup promise and removes the local owner only after finalization', async () => {
      setupSuccessfulValidation();
      let finishFinalization!: (result: 'finalized') => void;
      finalizeDesktopSessionOnceMock.mockImplementationOnce(
        () => new Promise((resolve) => {
          finishFinalization = resolve;
        }),
      );

      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();

      const options = {
        expectedWs: ws as never,
        connection: {
          connectionId: '33333333-3333-4333-8333-333333333333',
          generation: 1,
          instanceId: '44444444-4444-4444-8444-444444444444',
          leaseToken: '55555555-5555-4555-8555-555555555555',
        },
        reason: 'client_close' as const,
        terminalStatus: 'disconnected' as const,
        notifyAgent: true,
      };
      const first = closeDesktopSessionLifecycle(SESSION_ID, options);
      const duplicate = closeDesktopSessionLifecycle(SESSION_ID, options);

      expect(duplicate).toBe(first);
      await vi.waitFor(() => {
        expect(finalizeDesktopSessionOnceMock).toHaveBeenCalledTimes(1);
      });
      expect(getActiveDesktopSessionCount()).toBe(1);

      finishFinalization('finalized');
      await first;

      expect(persistDesktopFinalizationIntentMock).toHaveBeenCalledTimes(1);
      expect(finalizeDesktopSessionOnceMock).toHaveBeenCalledTimes(1);
      expect(getActiveDesktopSessionCount()).toBe(0);
    });

    it('persists write-ahead intent before detaching the exact viewer socket', async () => {
      setupSuccessfulValidation();
      let acknowledgeIntent!: () => void;
      let finishFinalization!: (result: 'finalized') => void;
      persistDesktopFinalizationIntentMock.mockImplementationOnce(
        ({ finalization }: any) => new Promise((resolve) => {
          acknowledgeIntent = () => resolve({
            input: finalization,
            canonicalPayload: JSON.stringify(finalization),
            payloadSha256: 'a'.repeat(64),
          });
        }),
      );
      finalizeDesktopSessionOnceMock.mockImplementationOnce(
        () => new Promise((resolve) => {
          finishFinalization = resolve;
        }),
      );

      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.close.mockClear();

      const cleanup = closeDesktopSessionLifecycle(SESSION_ID, {
        expectedWs: ws as never,
        connection: {
          connectionId: '33333333-3333-4333-8333-333333333333',
          generation: 1,
          instanceId: '44444444-4444-4444-8444-444444444444',
          leaseToken: '55555555-5555-4555-8555-555555555555',
        },
        reason: 'revoked',
        terminalStatus: 'failed',
        notifyAgent: true,
      });

      await Promise.resolve();
      expect(persistDesktopFinalizationIntentMock).toHaveBeenCalledTimes(1);
      expect(ws.close).not.toHaveBeenCalled();
      expect(finalizeDesktopSessionOnceMock).not.toHaveBeenCalled();

      acknowledgeIntent();
      await vi.waitFor(() => {
        expect(finalizeDesktopSessionOnceMock).toHaveBeenCalledTimes(1);
      });
      expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');

      finishFinalization('finalized');
      await cleanup;
    });

    it('retries the frozen cleanup identity while a write-ahead failure remains closing', async () => {
      vi.useFakeTimers();
      setupSuccessfulValidation();
      persistDesktopFinalizationIntentMock.mockRejectedValueOnce(
        new Error('redis intent unavailable'),
      );
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();

      await expect(closeDesktopSessionLifecycle(SESSION_ID, {
        expectedWs: ws as never,
        connection: {
          connectionId: '33333333-3333-4333-8333-333333333333',
          generation: 1,
          instanceId: '44444444-4444-4444-8444-444444444444',
          leaseToken: '55555555-5555-4555-8555-555555555555',
        },
        reason: 'socket_error',
        terminalStatus: 'failed',
        notifyAgent: true,
      })).rejects.toThrow('redis intent unavailable');

      expect(getActiveDesktopSessionCount()).toBe(1);
      expect(persistDesktopFinalizationIntentMock).toHaveBeenCalledTimes(1);
      expect(finalizeDesktopSessionOnceMock).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => {
        expect(persistDesktopFinalizationIntentMock).toHaveBeenCalledTimes(2);
      });
      expect(finalizeDesktopSessionOnceMock).toHaveBeenCalledTimes(1);
      expect(getActiveDesktopSessionCount()).toBe(0);
    });

    it('cleans up session and sends stop command to agent', async () => {
      setupSuccessfulValidation();

      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();

      await handlers.onOpen({}, ws);

      acceptPublishedStart();
      expect(isDesktopSessionOwnedByAgent(SESSION_ID, AGENT_ID)).toBe(true);

      vi.mocked(db.update).mockClear();
      vi.mocked(db.update).mockReturnValue(mockUpdateNoReturn() as any);
      vi.mocked(sendCommandToAgent).mockClear();

      await handlers.onClose({}, ws);

      // Session should be removed
      expect(isDesktopSessionOwnedByAgent(SESSION_ID, AGENT_ID)).toBe(false);

      expect(persistDesktopFinalizationIntentMock).toHaveBeenCalledTimes(1);
      expect(finalizeDesktopSessionOnceMock).toHaveBeenCalledTimes(1);
    });

    it('handles close for non-existent session gracefully', async () => {
      const handlers = captureWsHandlers('never-opened-desk', undefined);
      const ws = wsMock();

      await handlers.onClose({}, ws);

      expect(sendCommandToAgent).not.toHaveBeenCalled();
    });
  });

  // ==========================================
  // WebSocket handler — onError
  // ==========================================

  describe('onError', () => {
    it('cleans up session on error', async () => {
      setupSuccessfulValidation();

      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();

      await handlers.onOpen({}, ws);

      acceptPublishedStart();

      vi.mocked(db.update).mockClear();
      vi.mocked(db.update).mockReturnValue(mockUpdateNoReturn() as any);
      vi.mocked(sendCommandToAgent).mockClear();

      await handlers.onError(new Error('connection reset'), ws);

      expect(isDesktopSessionOwnedByAgent(SESSION_ID, AGENT_ID)).toBe(false);

      expect(persistDesktopFinalizationIntentMock).toHaveBeenCalledTimes(1);
      expect(finalizeDesktopSessionOnceMock).toHaveBeenCalledTimes(1);
    });

    it('handles error for non-existent session gracefully', async () => {
      const handlers = captureWsHandlers('never-opened-desk', undefined);
      const ws = wsMock();

      await handlers.onError(new Error('ws error'), ws);
      // Should not throw
    });

    it('catches database errors during error cleanup', async () => {
      setupSuccessfulValidation();

      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();

      await handlers.onOpen({}, ws);

      acceptPublishedStart();

      finalizeDesktopSessionOnceMock.mockRejectedValueOnce(new Error('DB down'));

      // Should not throw even when DB fails
      await handlers.onError(new Error('ws error'), ws);

      // A durable queue acknowledgement permits exact ownership release while
      // the persisted intent remains the admission barrier.
      expect(isDesktopSessionOwnedByAgent(SESSION_ID, AGENT_ID)).toBe(false);
      expect(enqueueDesktopSessionFinalizationMock).toHaveBeenCalledTimes(1);
    });
  });

  // ==========================================
  // Route creation
  // ==========================================

  describe('createDesktopWsRoutes', () => {
    it('calls upgradeWebSocket with a factory function', () => {
      const upgradeWebSocket = vi.fn(() => (_c: any, _next: any) => {});
      const app = createDesktopWsRoutes(upgradeWebSocket);

      expect(upgradeWebSocket).toHaveBeenCalledTimes(1);
      expect(typeof (upgradeWebSocket.mock.calls[0] as unknown[])[0]).toBe('function');
      expect(app).toBeDefined();
    });

    it('registers /health and WS routes', async () => {
      const app = buildApp();
      const res = await app.request('/health', { method: 'GET' });
      expect(res.status).toBe(200);
    });
  });

  // ==========================================
  // #4: mid-session revocation via the ping loop
  // ==========================================

  describe('mid-session revocation (ping loop)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('closes the socket (4003) and removes the session within one ping interval once revoked', async () => {
      // Install fake timers BEFORE onOpen so the ping setInterval is captured.
      vi.useFakeTimers();

      // Open a real, fully-validated session.
      const { mockTeardownFlag } = setupSuccessfulValidation();
      // Stay un-revoked through onOpen so setup completes.
      mockTeardownFlag.mockResolvedValue('clear');

      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      expect(getActiveDesktopSessionCount()).toBe(1);

      // Now flip to revoked and let the ping interval fire.
      mockTeardownFlag.mockResolvedValue('revoked');

      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      // Flush the microtask queue for the .then() chain.
      await Promise.resolve();
      await Promise.resolve();

      expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
      expect(getActiveDesktopSessionCount()).toBe(0);
    });

    it('closes the socket when the LEASE recheck revokes, even with no explicit revoke flag', async () => {
      vi.useFakeTimers();

      const { mockTeardownFlag } = setupSuccessfulValidation();
      // The explicit revoke flag stays FALSE for the whole test: this proves the
      // lease recheck is an independent cutoff, not a duplicate of it.
      mockTeardownFlag.mockResolvedValue('clear');

      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      expect(getActiveDesktopSessionCount()).toBe(1);

      vi.mocked(renewRevocationLease).mockResolvedValue({
        status: 'revoked',
        reason: 'membership_removed',
      } as never);

      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(getActiveDesktopSessionCount()).toBe(0);
    });

    // The lease recheck used to run in its OWN promise chain, outside the
    // liveAuthorizationInFlight guard's lifetime, and its revoke branch never
    // cleared `continuationAuthorized`. Two consequences, both asserted here:
    // the guard's `.finally()` still pinged a socket it had just decided to
    // revoke, and if the close failed the NEXT tick opened a fresh
    // authorization round on a socket that should already be dead.
    it('a LEASE revocation latches the authorization guard: no ping that tick, no second round after', async () => {
      vi.useFakeTimers();

      const { mockTeardownFlag } = setupSuccessfulValidation();
      mockTeardownFlag.mockResolvedValue('clear');

      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.send.mockClear();
      vi.mocked(renewRevocationLease).mockClear();

      vi.mocked(renewRevocationLease).mockResolvedValue({
        status: 'revoked',
        reason: 'membership_removed',
      } as never);

      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // The tick that decided to revoke must not also ping the socket.
      expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('"ping"'));
      expect(vi.mocked(renewRevocationLease)).toHaveBeenCalledTimes(1);

      // A later tick must not start a second authorization round.
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS * 2);
      await Promise.resolve();
      await Promise.resolve();

      expect(vi.mocked(renewRevocationLease)).toHaveBeenCalledTimes(1);
      expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('"ping"'));
    });

    it('does NOT close the socket when the lease recheck is merely unavailable (DB/Redis blip)', async () => {
      vi.useFakeTimers();

      const { mockTeardownFlag } = setupSuccessfulValidation();
      mockTeardownFlag.mockResolvedValue('clear');

      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.close.mockClear();

      vi.mocked(renewRevocationLease).mockResolvedValue({ status: 'unavailable' } as never);

      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      // An infrastructure hiccup must not disconnect the fleet — the agent's own
      // grace window covers a control plane that is really gone.
      expect(ws.close).not.toHaveBeenCalled();
      expect(getActiveDesktopSessionCount()).toBe(1);
    });

    it('negative control: stays open and pings while not revoked', async () => {
      vi.useFakeTimers();

      const { mockTeardownFlag } = setupSuccessfulValidation();
      mockTeardownFlag.mockResolvedValue('clear');

      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      expect(getActiveDesktopSessionCount()).toBe(1);

      ws.send.mockClear();
      ws.close.mockClear();

      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      await Promise.resolve();
      await Promise.resolve();

      // Not revoked: socket stays open and a server ping is sent this tick.
      expect(ws.close).not.toHaveBeenCalled();
      expect(getActiveDesktopSessionCount()).toBe(1);
      const pingSent = ws.send.mock.calls.some((args: unknown[]) => {
        try {
          return JSON.parse(args[0] as string)?.type === 'ping';
        } catch {
          return false;
        }
      });
      expect(pingSent).toBe(true);

      // Clean up so the count doesn't leak into other tests.
      vi.useRealTimers();
      await handlers.onClose({}, ws);
      expect(getActiveDesktopSessionCount()).toBe(0);
    });

    it('closes before the next ping when live membership/policy authority is denied', async () => {
      vi.useFakeTimers();
      const { mockTeardownFlag } = setupSuccessfulValidation();
      mockTeardownFlag.mockResolvedValue('clear');
      vi.mocked(revalidateRemoteWsAuthorityBounded).mockResolvedValueOnce({
        ok: false, status: 403, reason: 'site_denied',
      });
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.send.mockClear();

      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);

      expect(revalidateRemoteWsAuthorityBounded).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: SESSION_ID, sessionType: 'desktop', userId: expect.any(String),
      }));
      expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('"ping"'));
      expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
    });

    it('goes on through an outage shorter than the grace, and ends when no check got an answer for all of it', async () => {
      vi.useFakeTimers();
      const { mockTeardownFlag } = setupSuccessfulValidation();
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.close.mockClear();
      const tick = async () => {
        await handlers.onMessage({ data: JSON.stringify({ type: 'pong' }) }, ws);
        await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      };
      try {
        await tick(); // one good answer
        mockTeardownFlag.mockResolvedValue('unavailable');
        vi.mocked(renewRevocationLease).mockResolvedValue({ status: 'unavailable' });
        vi.mocked(revalidateRemoteWsAuthorityBounded).mockResolvedValue({
          ok: false, status: 503, reason: 'authorization_unavailable',
        });

        const ticksInGrace = REMOTE_LIVE_CHECK_GRACE_MS / PING_INTERVAL_MS;
        for (let i = 1; i < ticksInGrace; i += 1) await tick();
        expect(ws.close).not.toHaveBeenCalled();
        expect(getActiveDesktopSessionCount()).toBe(1);

        await tick();
        // Recorded as a lost connection, not as a withdrawal: nobody said no.
        expect(ws.close).toHaveBeenCalledWith(1011, 'Desktop session closing');
        expect(finalizeDesktopSessionOnceMock).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'socket_error' }));
      } finally {
        vi.mocked(renewRevocationLease).mockResolvedValue({ status: 'renewed' } as never);
        vi.mocked(revalidateRemoteWsAuthorityBounded).mockResolvedValue({ ok: true } as never);
      }
    });

    it('a tick inside a slow ownership renewal is skipped; the next ones still see removed rights', async () => {
      vi.useFakeTimers();
      setupSuccessfulValidation();
      const lease = expiringTestLeases(__createDesktopSharedLeasesForTest());
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket', lease.leases);
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.send.mockImplementation((message: unknown) => {
        if (String(message).includes('"ping"')) void handlers.onMessage({ data: JSON.stringify({ type: 'pong' }) }, ws);
      });
      ws.close.mockClear();
      await vi.advanceTimersByTimeAsync(9_000);
      lease.hold(); // last renewal at 5 s: forwarding ends at 25 s
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS - 9_000 + 500);
      expect(ws.close).not.toHaveBeenCalled();
      lease.release();
      await vi.advanceTimersByTimeAsync(500);

      // Healthy again: the skipped tick is not held against the client either.
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      expect(ws.close).not.toHaveBeenCalled();
      vi.mocked(revalidateRemoteWsAuthorityBounded).mockResolvedValueOnce({ ok: false, status: 403, reason: 'site_denied' });
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
    });

    it('a check that outlasts the ownership deadline does not block the later ones', async () => {
      vi.useFakeTimers();
      setupSuccessfulValidation();
      const lease = expiringTestLeases(__createDesktopSharedLeasesForTest());
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket', lease.leases);
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.close.mockClear();
      let answer!: (result: { ok: true }) => void;
      vi.mocked(revalidateRemoteWsAuthorityBounded).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }) as never);
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS + 1_000);
      lease.hold();
      await vi.advanceTimersByTimeAsync(20_000);
      answer({ ok: true });
      await vi.advanceTimersByTimeAsync(1_000);
      lease.release();
      vi.mocked(revalidateRemoteWsAuthorityBounded).mockResolvedValueOnce({ ok: false, status: 403, reason: 'site_denied' });
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
    });

    it('a ping that cannot be sent ends the session, not only its check', async () => {
      vi.useFakeTimers();
      setupSuccessfulValidation();
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.close.mockClear();
      ws.send.mockImplementation(() => { throw new Error('socket is not open'); });
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      expect(ws.close).toHaveBeenCalledWith(1011, 'Desktop session closing');
    });

    it('a session whose ownership renewal never answers ends at the second tick without a deadline', async () => {
      vi.useFakeTimers();
      setupSuccessfulValidation();
      const lease = expiringTestLeases(__createDesktopSharedLeasesForTest());
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket', lease.leases);
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.close.mockClear();
      lease.hold();
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      expect(ws.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      expect(ws.close).toHaveBeenCalledWith(1011, 'Desktop session closing');
    });

    it('a lease recheck that never answers does not hold back the other checks', async () => {
      vi.useFakeTimers();
      const { mockTeardownFlag } = setupSuccessfulValidation();
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.close.mockClear();
      vi.mocked(renewRevocationLease).mockImplementation(() => new Promise(() => undefined));
      try {
        await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
        expect(ws.close).not.toHaveBeenCalled();
        mockTeardownFlag.mockResolvedValue('revoked');
        await handlers.onMessage({ data: JSON.stringify({ type: 'pong' }) }, ws);
        await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS + 5_000);
        expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
      } finally {
        vi.mocked(renewRevocationLease).mockResolvedValue({ status: 'renewed' } as never);
      }
    });

    it('I3: fails CLOSED (4003) when the revocation check rejects', async () => {
      vi.useFakeTimers();

      const { mockTeardownFlag } = setupSuccessfulValidation();
      mockTeardownFlag.mockResolvedValue('clear');

      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      expect(getActiveDesktopSessionCount()).toBe(1);

      // A thrown rejection (distinct from the Redis-down fail-closed `true`
      // path) must still tear down the socket via the new `.catch`.
      mockTeardownFlag.mockRejectedValue(new Error('redis rejected'));

      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(ws.close).toHaveBeenCalledWith(4003, 'Session revocation check failed');
      expect(getActiveDesktopSessionCount()).toBe(0);
    });

    it('safely detaches and attempts the stable stop when write-ahead persistence fails', async () => {
      vi.useFakeTimers();
      const { mockTeardownFlag } = setupSuccessfulValidation();
      mockTeardownFlag.mockResolvedValue('clear');
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.close.mockClear();

      persistDesktopFinalizationIntentMock.mockRejectedValueOnce(
        new Error('redis intent unavailable'),
      );
      mockTeardownFlag.mockResolvedValue('revoked');

      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
      await Promise.resolve();
      await Promise.resolve();

      expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
      expect(ensureDesktopStreamStoppedMock).toHaveBeenCalledTimes(1);
      expect(finalizeDesktopSessionOnceMock).not.toHaveBeenCalled();
      expect(getActiveDesktopSessionCount()).toBe(1);
    });
  });

});

describe('the agent of a WebSocket-fallback desktop moves (#13656 W3b)', () => {
  const live = (here: boolean) => registerLocalAgentSockets({ hasLiveSocket: () => here } as unknown as LocalAgentSockets);
  const finalized = () => finalizeDesktopSessionOnceMock.mock.calls.map(([input]: any[]) => ({ reason: input.reason, status: input.terminalStatus }));
  const errors = (ws: ReturnType<typeof wsMock>) => ws.send.mock.calls.map(([data]) => JSON.parse(data)).filter((m) => m.type === 'error').map((m) => m.code);
  async function open() {
    setupSuccessfulValidation();
    const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
    const ws = wsMock();
    await handlers.onOpen({}, ws);
    return { handlers, ws };
  }
  const input = { data: JSON.stringify({ type: 'input', event: { type: 'mousemove', x: 1, y: 1 } }) };
  beforeEach(() => {
    vi.clearAllMocks();
    __resetDesktopWsForTest();
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    live(true);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('tells the viewer at once, forwards no more frames, and finalizes as a lost connection', async () => {
    const { handlers, ws } = await open();
    acceptPublishedStart();
    endDesktopRelaysOnAgentMove('another-agent');
    expect(ws.close).not.toHaveBeenCalled();
    endDesktopRelaysOnAgentMove(AGENT_ID);
    expect(errors(ws)).toEqual(['AGENT_MOVED']);
    expect(ws.close.mock.calls).toEqual([[4043, 'agent_moved']]);
    const sent = ws.send.mock.calls.length;
    handleDesktopFrame(SESSION_ID, new Uint8Array([1]));
    expect(ws.send).toHaveBeenCalledTimes(sent);
    endDesktopRelaysOnAgentMove(AGENT_ID);
    await handlers.onClose({}, ws);
    await vi.waitFor(() => expect(getActiveDesktopSessionCount()).toBe(0));
    expect(finalized()).toEqual([{ reason: 'socket_error', status: 'disconnected' }]);
    expect(ws.close.mock.calls[0], 'the typed close is the first').toEqual([4043, 'agent_moved']);
  });

  it('with no slots the relay goes on through a reconnect of its agent, as on main', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', '');
    const { ws } = await open();
    acceptPublishedStart();
    ws.send.mockClear();
    endRemoteSessionsOnAgentMove(AGENT_ID);
    expect(ws.close).not.toHaveBeenCalled();
    expect(finalized()).toEqual([]);
    handleDesktopFrame(SESSION_ID, new Uint8Array([1]));
    expect(ws.send).toHaveBeenCalledTimes(1);
  });

  it('a move between the check and the start gets the typed end; with no slots the answer of main', async () => {
    const startFails = async () => {
      __resetDesktopWsForTest();
      let here = true;
      registerLocalAgentSockets({ hasLiveSocket: () => here } as unknown as LocalAgentSockets);
      setupSuccessfulValidation();
      const handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      const ws = wsMock();
      vi.mocked(sendCommandToAgent).mockImplementationOnce(() => { here = false; return false; });
      await handlers.onOpen({}, ws);
      return errors(ws);
    };
    expect(await startFails()).toEqual(['AGENT_MOVED']);
    vi.stubEnv('BREEZE_API_SLOTS', '');
    expect(await startFails()).toEqual(['AGENT_SEND_FAILED']);
  });

  it.each([['input', input], ['config', { data: JSON.stringify({ type: 'config', quality: 50 }) }]])('%s while the agent may come back gets no error frame, which would end the session in the viewer (input waits, config is dropped); with no slots the answer of main', async (kind, message) => {
    const waiting = await open();
    acceptPublishedStart();
    live(false);
    // Waiting input is not even tried (#15000).
    if (kind === 'config') vi.mocked(sendCommandToAgent).mockReturnValueOnce(false);
    await waiting.handlers.onMessage(message, waiting.ws);
    expect(errors(waiting.ws)).toEqual([]);
    expect(waiting.ws.close).not.toHaveBeenCalled();
    live(true);
    vi.mocked(sendCommandToAgent).mockReturnValueOnce(false);
    await waiting.handlers.onMessage(message, waiting.ws);
    await vi.waitFor(() => {
      expect(errors(waiting.ws), 'refused by a socket that is here').toEqual(['AGENT_DISCONNECTED']);
    });

    __resetDesktopWsForTest();
    vi.stubEnv('BREEZE_API_SLOTS', '');
    const main = await open();
    acceptPublishedStart();
    vi.mocked(isAgentConnected).mockReturnValue(false);
    vi.mocked(sendCommandToAgent).mockReturnValueOnce(false);
    await main.handlers.onMessage(message, main.ws);
    vi.mocked(isAgentConnected).mockReturnValue(true);
    expect(errors(main.ws)).toEqual(['AGENT_DISCONNECTED']);
    expect(main.ws.close).not.toHaveBeenCalled();
  });

  it.each(['onClose', 'onError'] as const)('a cleanup that fails never rejects out of %s: nobody awaits it', async (event) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, ws } = await open();
    acceptPublishedStart();
    persistDesktopFinalizationIntentMock.mockRejectedValueOnce(new Error('store down'));
    endDesktopRelaysOnAgentMove(AGENT_ID);
    await expect(handlers[event]({}, ws)).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('cleanup retained'), expect.objectContaining({ trigger: event === 'onClose' ? 'client_close' : 'socket_error' }));
    // It still reaches error tracking, as the unhandled rejection it was did (#14399 item 8).
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'store down' }));
    error.mockRestore();
  });

  it('one failed cleanup that the move and both handlers share reaches error tracking once (#14399 item 4)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { handlers, ws } = await open();
    acceptPublishedStart();
    persistDesktopFinalizationIntentMock.mockRejectedValueOnce(new Error('store down'));
    vi.mocked(captureException).mockClear();
    endDesktopRelaysOnAgentMove(AGENT_ID);
    await Promise.all([handlers.onClose({}, ws), handlers.onError({}, ws)]);
    expect(vi.mocked(captureException).mock.calls.filter(([err]) => (err as Error)?.message === 'store down')).toHaveLength(1);
    error.mockRestore();
  });

  it('a start that fails because the agent has just left ends that relay only: the others wait for the agent', async () => {
    const running = await open();
    acceptPublishedStart();
    let here = true;
    registerLocalAgentSockets({ hasLiveSocket: () => here } as unknown as LocalAgentSockets);
    setupSuccessfulValidation('session-other');
    const handlers = captureWsHandlers('session-other', 'valid-ticket');
    const ws = wsMock();
    vi.mocked(sendCommandToAgent).mockImplementationOnce(() => { here = false; return false; });
    await handlers.onOpen({}, ws);
    expect(errors(ws)).toEqual(['AGENT_MOVED']);
    expect(running.ws.close).not.toHaveBeenCalled();
  });

  it('a relay is found by its agent', async () => {
    expect(holdsDesktopRelays(AGENT_ID)).toBe(false);
    await open();
    expect(holdsDesktopRelays(AGENT_ID)).toBe(true);
    expect(holdsDesktopRelays('another-agent')).toBe(false);
  });

  it('a viewer is refused when the agent\'s socket here is not live', async () => {
    live(false);
    const { ws } = await open();
    expect(ws.close.mock.calls).toEqual([[4002, 'Agent offline']]);
    expect(getActiveDesktopSessionCount()).toBe(0);
  });
});
