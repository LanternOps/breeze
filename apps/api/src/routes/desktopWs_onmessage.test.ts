import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// -------------------------------------------------------------------
// Mocks — must be declared before any import that triggers the modules
// -------------------------------------------------------------------

// Existing route cases exercise the non-isolated ICE plan.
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

// The ping tick's authority re-check: the user keeps their access throughout.
vi.mock('../services/remoteWsAuthorization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/remoteWsAuthorization')>()),
  revalidateRemoteWsAuthorityBounded: vi.fn(async () => ({ ok: true })),
}));

vi.mock('./liveAgentSocket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./liveAgentSocket')>()),
  holdsLiveAgentSocket: vi.fn(() => true),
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
import { consumeWsTicket, consumeDesktopConnectCode, getViewerAccessTokenExpirySeconds } from '../services/remoteSessionAuth';
import { createAccessToken } from '../services/jwt';
import { sendCommandToAgent, isAgentConnected } from './agentWs';
import { holdsLiveAgentSocket } from './liveAgentSocket';
import {
  DESKTOP_INPUT_BUCKET_CAPACITY,
  DESKTOP_INPUT_MAX_EXTRA_RELEASES,
  DESKTOP_INPUT_MAX_WAITING,
  DesktopInputQueue,
} from './desktopInputQueue';
import {
  handleDesktopFrame,
  registerDesktopFrameCallback,
  unregisterDesktopFrameCallback,
  createDesktopWsRoutes,
  isDesktopSessionOwnedByAgent,
  getActiveDesktopSessionCount,
  __activeDesktopSessionsForTest,
  __resetDesktopWsForTest,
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
let leaseGeneration = 0;
const testSharedLeases = {
  acquire: vi.fn(async (kind: 'desktop', sessionId: string) => ({
    ok: true as const,
    claim: {
      kind,
      sessionId,
      connectionId: '33333333-3333-4333-8333-333333333333',
      generation: ++leaseGeneration,
      instanceId: '44444444-4444-4444-8444-444444444444',
      leaseToken: '55555555-5555-4555-8555-555555555555',
      ownerValue: `owner-${leaseGeneration}`,
      safeForwardingUntilMonotonicMs: Number.MAX_SAFE_INTEGER,
    },
  })),
  renew: vi.fn(async (claim: any) => claim),
  beginClose: vi.fn(async () => ({ ok: true as const, ownership: 'still_owner' as const })),
  release: vi.fn(async () => true),
  writeDesktopFinalizationIntent: vi.fn(async () => 'written' as const),
  releaseDesktopFinalizationIntent: vi.fn(async () => true),
};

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
function captureWsHandlers(sessionId: string, ticket?: string) {
  let capturedFactory: any;

  const upgradeWebSocket = vi.fn((factory: any) => {
    capturedFactory = factory;
    return (_c: any, _next: any) => {};
  });

  createDesktopWsRoutes(upgradeWebSocket, { sharedLeases: testSharedLeases as any });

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
function setupSuccessfulValidation() {
  const userId = nextUserId();

  const ticketRecord = {
    ok: true as const,
    sessionId: SESSION_ID,
    sessionType: 'desktop' as const,
    userId,
    expiresAt: Date.now() + 60_000
  };

  vi.mocked(consumeWsTicket).mockResolvedValue(ticketRecord);

  const user = { id: userId, status: 'active' };
  const session = {
    id: SESSION_ID,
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

  return { userId };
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
  // WebSocket handler — onMessage
  // ==========================================

  describe('onMessage', () => {
    let handlers: any;
    let ws: ReturnType<typeof wsMock>;

    beforeEach(async () => {
      setupSuccessfulValidation();

      handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      ws = wsMock();

      await handlers.onOpen({}, ws);

      acceptPublishedStart();
      ws.send.mockClear();
      vi.mocked(sendCommandToAgent).mockClear();
    });

    it('sends SESSION_NOT_FOUND for messages on non-existent session', async () => {
      const freshHandlers = captureWsHandlers('nonexistent-session', undefined);
      const freshWs = wsMock();

      await freshHandlers.onMessage(
        { data: JSON.stringify({ type: 'ping' }) },
        freshWs
      );

      expect(freshWs.send).toHaveBeenCalledWith(
        expect.stringContaining('"SESSION_NOT_FOUND"')
      );
    });

    it('relays input events to the agent', async () => {
      const event = {
        type: 'mousemove',
        x: 100,
        y: 200
      };

      await handlers.onMessage(
        { data: JSON.stringify({ type: 'input', event }) },
        ws
      );

      expect(sendCommandToAgent).toHaveBeenCalledWith(
        AGENT_ID,
        expect.objectContaining({
          type: 'desktop_input',
          payload: expect.objectContaining({
            sessionId: SESSION_ID,
            event
          })
        })
      );
    });

    it('does not let a foreign socket relay input for the owned session', async () => {
      const foreignWs = wsMock();

      await handlers.onMessage(
        {
          data: JSON.stringify({
            type: 'input',
            event: { type: 'mousemove', x: 100, y: 200 },
          }),
        },
        foreignWs,
      );

      expect(sendCommandToAgent).not.toHaveBeenCalled();
      expect(foreignWs.send).not.toHaveBeenCalled();
    });

    it('relays keyboard input events', async () => {
      const event = {
        type: 'keydown',
        key: 'a',
        code: 'KeyA',
        modifiers: { ctrl: false, alt: false, shift: false, meta: false }
      };

      await handlers.onMessage(
        { data: JSON.stringify({ type: 'input', event }) },
        ws
      );

      expect(sendCommandToAgent).toHaveBeenCalledWith(
        AGENT_ID,
        expect.objectContaining({
          type: 'desktop_input',
          payload: expect.objectContaining({
            event: expect.objectContaining({ key: 'a', code: 'KeyA' })
          })
        })
      );
    });

    it('relays mouse click events', async () => {
      const event = {
        type: 'mousedown',
        x: 50,
        y: 75,
        button: 0
      };

      await handlers.onMessage(
        { data: JSON.stringify({ type: 'input', event }) },
        ws
      );

      expect(sendCommandToAgent).toHaveBeenCalledWith(
        AGENT_ID,
        expect.objectContaining({
          type: 'desktop_input'
        })
      );
    });

    it('relays wheel events', async () => {
      const event = {
        type: 'wheel',
        x: 500,
        y: 300,
        deltaY: -120
      };

      await handlers.onMessage(
        { data: JSON.stringify({ type: 'input', event }) },
        ws
      );

      expect(sendCommandToAgent).toHaveBeenCalledWith(
        AGENT_ID,
        expect.objectContaining({
          type: 'desktop_input',
          payload: expect.objectContaining({
            event: expect.objectContaining({ type: 'wheel', deltaY: -120 })
          })
        })
      );
    });

    it('sends AGENT_DISCONNECTED when agent drops during input', async () => {
      vi.mocked(sendCommandToAgent).mockReturnValue(false);

      await handlers.onMessage(
        { data: JSON.stringify({ type: 'input', event: { type: 'mousemove', x: 1, y: 1 } }) },
        ws
      );

      expect(ws.send).toHaveBeenCalledWith(
        expect.stringContaining('"AGENT_DISCONNECTED"')
      );
    });

    it('relays config messages to the agent', async () => {
      await handlers.onMessage(
        { data: JSON.stringify({ type: 'config', quality: 80, maxFps: 30 }) },
        ws
      );

      expect(sendCommandToAgent).toHaveBeenCalledWith(
        AGENT_ID,
        expect.objectContaining({
          type: 'desktop_config',
          payload: expect.objectContaining({
            sessionId: SESSION_ID,
            quality: 80,
            maxFps: 30
          })
        })
      );
    });

    it('relays config with scaleFactor', async () => {
      await handlers.onMessage(
        { data: JSON.stringify({ type: 'config', scaleFactor: 0.5 }) },
        ws
      );

      expect(sendCommandToAgent).toHaveBeenCalledWith(
        AGENT_ID,
        expect.objectContaining({
          type: 'desktop_config',
          payload: expect.objectContaining({
            scaleFactor: 0.5
          })
        })
      );
    });

    it('sends AGENT_DISCONNECTED when agent drops during config', async () => {
      vi.mocked(sendCommandToAgent).mockReturnValue(false);

      await handlers.onMessage(
        { data: JSON.stringify({ type: 'config', quality: 50 }) },
        ws
      );

      expect(ws.send).toHaveBeenCalledWith(
        expect.stringContaining('"AGENT_DISCONNECTED"')
      );
    });

    it('responds to client-initiated ping with pong', async () => {
      await handlers.onMessage(
        { data: JSON.stringify({ type: 'ping' }) },
        ws
      );

      expect(ws.send).toHaveBeenCalledWith(
        expect.stringContaining('"pong"')
      );
    });

    it('handles pong messages by updating lastPongAt', async () => {
      await handlers.onMessage(
        { data: JSON.stringify({ type: 'pong' }) },
        ws
      );

      // Should not send any response — just update internal state
      expect(ws.send).not.toHaveBeenCalled();
    });

    it('silently drops invalid messages (bad schema)', async () => {
      await handlers.onMessage(
        { data: JSON.stringify({ type: 'bogus_type' }) },
        ws
      );

      expect(ws.send).not.toHaveBeenCalled();
    });

    it('sends MESSAGE_ERROR for malformed JSON', async () => {
      await handlers.onMessage(
        { data: '{not json' },
        ws
      );

      expect(ws.send).toHaveBeenCalledWith(
        expect.stringContaining('"MESSAGE_ERROR"')
      );
    });

    it('handles binary message data via toString()', async () => {
      const buffer = Buffer.from(JSON.stringify({ type: 'ping' }));

      await handlers.onMessage(
        { data: buffer },
        ws
      );

      expect(ws.send).toHaveBeenCalledWith(
        expect.stringContaining('"pong"')
      );
    });

    it('validates input event fields via Zod (rejects oversized key)', async () => {
      const event = {
        type: 'keydown',
        key: 'a'.repeat(100) // exceeds max(50)
      };

      await handlers.onMessage(
        { data: JSON.stringify({ type: 'input', event }) },
        ws
      );

      // Invalid message is silently dropped
      expect(sendCommandToAgent).not.toHaveBeenCalled();
    });
  });

  // #15000: every input event reaches the agent once and in order.
  describe('input delivery', () => {
    let handlers: any;
    let ws: ReturnType<typeof wsMock>;

    beforeEach(async () => {
      vi.useFakeTimers();
      setupSuccessfulValidation();
      handlers = captureWsHandlers(SESSION_ID, 'valid-ticket');
      ws = wsMock();
      await handlers.onOpen({}, ws);
      acceptPublishedStart();
      ws.send.mockClear();
      vi.mocked(sendCommandToAgent).mockClear();
    });

    afterEach(() => {
      __resetDesktopWsForTest();
      vi.useRealTimers();
    });

    const input = (event: Record<string, unknown>) =>
      handlers.onMessage({ data: JSON.stringify({ type: 'input', event }) }, ws);
    const press = (n: number) => input({ type: 'key_press', key: `k${n}` });
    const delivered = () => vi.mocked(sendCommandToAgent).mock.calls
      .map(([, cmd]) => cmd as unknown as { id: string; type: string; payload: { event: { type: string; key?: string } } })
      .filter((cmd) => cmd.type === 'desktop_input');
    const viewerFrames = () => ws.send.mock.calls
      .map(([frame]: any[]) => frame)
      .filter((frame: unknown): frame is string => typeof frame === 'string')
      .map((frame: string) => JSON.parse(frame) as { type: string; code?: string });

    it('gives two events of the same millisecond different command ids', async () => {
      await press(1);
      await press(2);
      expect(delivered().map((cmd) => cmd.payload.event.key)).toEqual(['k1', 'k2']);
      expect(new Set(delivered().map((cmd) => cmd.id)).size).toBe(2);
      for (const { id } of delivered()) expect(id).toMatch(/^desk-input-[a-zA-Z0-9_-]+$/);
    });

    it('gives two config changes of the same millisecond different command ids', async () => {
      await handlers.onMessage({ data: JSON.stringify({ type: 'config', quality: 50 }) }, ws);
      await handlers.onMessage({ data: JSON.stringify({ type: 'config', quality: 60 }) }, ws);
      const ids = vi.mocked(sendCommandToAgent).mock.calls.map(([, cmd]) => (cmd as { id: string }).id);
      expect(new Set(ids).size).toBe(2);
    });

    it('delivers 500 events sent at once, complete and in order', async () => {
      for (let i = 0; i < 500; i++) await press(i);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(delivered().map((cmd) => cmd.payload.event.key)).toEqual(
        Array.from({ length: 500 }, (_, i) => `k${i}`),
      );
      expect(new Set(delivered().map((cmd) => cmd.id)).size).toBe(500);
    });

    it('at the limit refuses presses, still delivers a key-up, and tells the viewer once without ending the session', async () => {
      const limit = DESKTOP_INPUT_BUCKET_CAPACITY + DESKTOP_INPUT_MAX_WAITING;
      for (let i = 0; i < limit + 10; i++) await press(i);
      await input({ type: 'key_up', key: 'shift' });
      expect(viewerFrames()).toEqual([
        expect.objectContaining({ type: 'notice', code: 'INPUT_OVERFLOW' }),
      ]);
      await vi.advanceTimersByTimeAsync(20_000);
      // The pings of the open session go on; answer them so it stays open.
      await handlers.onMessage({ data: JSON.stringify({ type: 'pong' }) }, ws);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(delivered()).toHaveLength(limit + 1);
      expect(delivered().at(-1)?.payload.event).toMatchObject({ type: 'key_up', key: 'shift' });
      expect(ws.close).not.toHaveBeenCalled();
    });

    it('tells the viewer that a late click was skipped, without ending the session (#15126)', async () => {
      for (let i = 0; i < 500; i++) await press(i);
      await input({ type: 'mouse_down', button: 'left', x: 1, y: 1 });
      await input({ type: 'mouse_up', button: 'left', x: 1, y: 1 });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(viewerFrames()).toEqual([expect.objectContaining({ type: 'notice', code: 'INPUT_CLICK_LATE' })]);
      expect(delivered().at(-1)?.payload.event).toMatchObject({ type: 'mouse_up' });
      expect(ws.close).not.toHaveBeenCalled();
    });

    it('delivers nothing after the session ended', async () => {
      for (let i = 0; i < 200; i++) await press(i);
      const before = delivered().length;
      expect(before).toBeLessThan(200);
      await handlers.onClose({}, ws);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(delivered()).toHaveLength(before);
    });

    // As the real manager: the claim itself has no deadline until Redis answers.
    const pendingRenewal = (started: (finish: () => void) => void) => (claim: any) => {
      const deadline = claim.safeForwardingUntilMonotonicMs;
      claim.safeForwardingUntilMonotonicMs = 0;
      return new Promise<any>((resolve) => {
        started(() => {
          claim.safeForwardingUntilMonotonicMs = deadline;
          resolve(claim);
        });
      });
    };

    it('delivers input at once while the ownership lease is being renewed', async () => {
      let finish!: () => void;
      testSharedLeases.renew.mockImplementationOnce(pendingRenewal((done) => { finish = done; }));
      await vi.advanceTimersByTimeAsync(5_000);
      await input({ type: 'key_down', key: 'a' });
      await input({ type: 'key_up', key: 'a' });
      expect(delivered().map((cmd) => cmd.payload.event.type)).toEqual(['key_down', 'key_up']);
      finish();
      await vi.advanceTimersByTimeAsync(100);
      expect(delivered()).toHaveLength(2);
    });

    it('keeps input that arrives after the lease deadline until the renewal answers', async () => {
      let finish!: () => void;
      testSharedLeases.renew.mockImplementationOnce(pendingRenewal((done) => { finish = done; }));
      await vi.advanceTimersByTimeAsync(5_000);
      __activeDesktopSessionsForTest().get(SESSION_ID)!.safeForwardingUntilMonotonicMs = 0;
      await input({ type: 'key_down', key: 'a' });
      await input({ type: 'key_up', key: 'a' });
      expect(delivered()).toHaveLength(0);
      finish();
      await vi.advanceTimersByTimeAsync(100);
      expect(delivered().map((cmd) => cmd.payload.event.type)).toEqual(['key_down', 'key_up']);
    });

    it('with slots, a click made during a long reconnect of the agent never lands', async () => {
      vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
      try {
        vi.mocked(holdsLiveAgentSocket).mockReturnValue(false);
        await input({ type: 'mouse_down', button: 'left', x: 1, y: 1 });
        await input({ type: 'mouse_up', button: 'left', x: 1, y: 1 });
        await vi.advanceTimersByTimeAsync(4_000);
        expect(viewerFrames()).toEqual([expect.objectContaining({ type: 'notice', code: 'INPUT_OVERFLOW' })]);
        vi.mocked(holdsLiveAgentSocket).mockReturnValue(true);
        await vi.advanceTimersByTimeAsync(100);
        expect(delivered().map((cmd) => cmd.payload.event.type)).toEqual(['mouse_up']);
      } finally {
        vi.mocked(holdsLiveAgentSocket).mockReturnValue(true);
        vi.unstubAllEnvs();
      }
    });

    // Each condition is put back after a moment: input that met a closed gate
    // must be gone for good, not only late.
    describe('the relay gate', () => {
      const live = () => __activeDesktopSessionsForTest().get(SESSION_ID)!;
      const set = (field: string, value: unknown) => () => {
        const session = live() as unknown as Record<string, unknown>;
        const before = session[field];
        session[field] = value;
        return () => { session[field] = before; };
      };
      const conditions: [string, () => () => void][] = [
        ['the authorization was withdrawn', set('continuationAuthorized', false)],
        ['the relay is closing', set('state', 'closing')],
        ['another socket took the relay over', set('userWs', wsMock())],
        ['the connection id changed', set('connectionId', 'other')],
        ['the generation changed', set('generation', -1)],
        ['the instance changed', set('instanceId', 'other')],
        ['the lease token changed', set('leaseToken', 'other')],
      ];

      it.each(conditions)('takes no input when %s', async (_name, close) => {
        const reopen = close();
        await press(1);
        reopen();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(delivered()).toEqual([]);
      });

      it.each([
        ...conditions,
        // Not possible for input that is offered: it is offered to the registered relay.
        ['another relay is registered', () => {
          const sessions = __activeDesktopSessionsForTest();
          const before = live();
          sessions.set(SESSION_ID, { ...before });
          return () => { sessions.set(SESSION_ID, before); };
        }],
      ] as typeof conditions)('drops the input that waits when %s', async (_name, close) => {
        for (let i = 0; i < 200; i++) await press(i);
        const before = delivered().length;
        const reopen = close();
        await vi.advanceTimersByTimeAsync(100);
        reopen();
        await vi.advanceTimersByTimeAsync(4_000);
        expect(delivered()).toHaveLength(before);
      });
    });

    it('drops the waiting input with the session itself, not only at the next step', async () => {
      const clear = vi.spyOn(DesktopInputQueue.prototype, 'clear');
      for (let i = 0; i < 200; i++) await press(i);
      clear.mockClear();
      const closing = handlers.onClose({}, ws);
      expect(clear).toHaveBeenCalled();
      await closing;
      clear.mockRestore();
    });

    it('ends the relay when more different releases wait than a keyboard has', async () => {
      const limit = DESKTOP_INPUT_BUCKET_CAPACITY + DESKTOP_INPUT_MAX_WAITING;
      for (let i = 0; i <= limit; i++) await press(i);
      for (let i = 0; i <= DESKTOP_INPUT_MAX_EXTRA_RELEASES; i++) await input({ type: 'key_up', key: `r${i}` });
      expect(viewerFrames().filter((frame) => frame.code === 'INPUT_FLOOD')).toHaveLength(1);
      const before = delivered().length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(delivered()).toHaveLength(before);
      expect(ws.close).toHaveBeenCalled();
    });

    it('with slots, keeps input while the agent reconnects', async () => {
      vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
      try {
        vi.mocked(holdsLiveAgentSocket).mockReturnValue(false);
        await input({ type: 'key_down', key: 'a' });
        await input({ type: 'key_up', key: 'a' });
        await vi.advanceTimersByTimeAsync(500);
        expect(delivered()).toHaveLength(0);
        // Everything but input goes on as usual meanwhile.
        await handlers.onMessage({ data: JSON.stringify({ type: 'ping' }) }, ws);
        expect(viewerFrames()).toEqual([expect.objectContaining({ type: 'pong' })]);
        ws.send.mockClear();
        vi.mocked(holdsLiveAgentSocket).mockReturnValue(true);
        await vi.advanceTimersByTimeAsync(100);
        expect(delivered().map((cmd) => cmd.payload.event.type)).toEqual(['key_down', 'key_up']);
        expect(viewerFrames()).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('reports a disconnected agent once, not once for every waiting event', async () => {
      for (let i = 0; i < 200; i++) await press(i);
      vi.mocked(sendCommandToAgent).mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(viewerFrames().filter((frame) => frame.code === 'AGENT_DISCONNECTED')).toHaveLength(1);
    });
  });
});
