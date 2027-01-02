import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// -------------------------------------------------------------------
// Mocks — declared before any import that triggers terminalWs's deps.
// -------------------------------------------------------------------

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), update: vi.fn(), insert: vi.fn() },
}));

vi.mock('../db/schema', () => ({
  remoteSessions: { id: 'remoteSessions.id', deviceId: 'remoteSessions.deviceId', status: 'remoteSessions.status' },
  devices: { id: 'devices.id' },
  users: { id: 'users.id', status: 'users.status' },
}));

vi.mock('../services/remoteSessionAuth', () => ({ consumeWsTicket: vi.fn() }));

vi.mock('./agentWs', () => ({
  sendCommandToAgent: vi.fn(() => true),
  isAgentConnected: vi.fn(() => true),
}));

vi.mock('../services/remoteAccessPolicy', () => ({
  checkRemoteAccess: vi.fn().mockResolvedValue({ allowed: true }),
}));

vi.mock('../services/redis', () => ({ getRedis: vi.fn(() => ({})) }));

vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({ allowed: true, remaining: 9, resetAt: new Date(Date.now() + 60_000) })),
}));

vi.mock('./remote/helpers', () => ({
  logSessionAudit: vi.fn(async () => undefined),
  getIceServers: vi.fn(() => []),
}));

// The new mid-session revocation check on the terminal ping loop.
vi.mock('../services/viewerTokenRevocation', () => ({
  lookupViewerSessionRevocation: vi.fn().mockResolvedValue('clear'),
}));

vi.mock('../services/remoteWsAuthorization', () => ({
  authorizeConsumedRemoteWsTicket: vi.fn(),
  revalidateRemoteWsAuthorityBounded: vi.fn(async () => ({ ok: true, context: {} })),
}));

const commitDesktopTerminalIntent = vi.hoisted(() => vi.fn(async (_intent: unknown) => ({ ok: true })));
vi.mock('../services/remoteDesktopTerminalIntent', () => ({ commitDesktopTerminalIntent }));
vi.mock('../services/agentStopDelivery', () => ({ deliverAgentStopUntilTaken: vi.fn(), markRemoteSessionStarted: vi.fn(async () => true) }));

import { db } from '../db';
import { consumeWsTicket } from '../services/remoteSessionAuth';
import { sendCommandToAgent, isAgentConnected } from './agentWs';
import { lookupViewerSessionRevocation } from '../services/viewerTokenRevocation';
import { REMOTE_LIVE_CHECK_GRACE_MS } from '../services/remoteLiveCheck';
import { expiringTestLeases } from '../__tests__/helpers/expiringTestLeases';
import { revalidateRemoteWsAuthorityBounded } from '../services/remoteWsAuthorization';
import {
  getActiveTerminalSession,
  createTerminalWsRoutes,
  __createTerminalSharedLeasesForTest,
  __resetTerminalWsForTest,
  closeTerminalSession,
  endTerminalsOnAgentMove,
  holdsTerminals,
} from './terminalWs';
import { endRemoteSessionsOnAgentMove } from './agentMoveTeardown';
import { deliverAgentStopUntilTaken, markRemoteSessionStarted } from '../services/agentStopDelivery';
import { registerLocalAgentSockets, type LocalAgentSockets } from '../services/localAgentSockets';
import { logSessionAudit } from './remote/helpers';

const DEVICE_ID = 'device-xyz';
const AGENT_ID = 'agent-xyz';

let userIdCounter = 0;
let sessionCounter = 0;
const nextUserId = () => `user-term-${++userIdCounter}`;
const nextSessionId = () => `session-term-${++sessionCounter}`;
// Mirrors terminalWs.ts's server-side ping cadence.
const PING_INTERVAL_MS = 30_000;

function wsMock() {
  return { send: vi.fn(), close: vi.fn() };
}

function mockSelectChain(result: unknown) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(result) }),
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(result) }),
      }),
    }),
  } as any;
}

function mockUpdateNoReturn() {
  return { set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) } as any;
}

function captureWsHandlers(sessionId: string, testSharedLeases = __createTerminalSharedLeasesForTest()) {
  let capturedFactory: any;
  const upgradeWebSocket = vi.fn((factory: any) => {
    capturedFactory = factory;
    return (_c: any, _next: any) => {};
  });
  // Every capture gets its own lease manager, but generations are globally
  // monotonic — a replaced generation can never reuse a prior identity.
  createTerminalWsRoutes(upgradeWebSocket, { sharedLeases: testSharedLeases });
  const fakeContext = {
    req: {
      param: vi.fn((key: string) => (key === 'id' ? sessionId : undefined)),
      query: vi.fn((key: string) => (key === 'ticket' ? 'ticket-xyz' : undefined)),
      header: vi.fn(() => undefined),
    },
  };
  return capturedFactory(fakeContext);
}

/** Drive a successful onOpen so the session lands in the live in-memory map. */
async function openLiveSession(sessionId: string, leases?: ReturnType<typeof __createTerminalSharedLeasesForTest>) {
  const userId = nextUserId();
  vi.mocked(consumeWsTicket).mockResolvedValue({
    ok: true as const,
    sessionId,
    sessionType: 'terminal' as const,
    userId,
    expiresAt: Date.now() + 60_000,
  });
  const user = { id: userId, status: 'active' };
  const session = { id: sessionId, type: 'terminal', userId, status: 'pending', deviceId: DEVICE_ID };
  const device = { id: DEVICE_ID, agentId: AGENT_ID, hostname: 'h', osType: 'linux', status: 'online', orgId: 'org-1' };

  vi.mocked(db.select)
    .mockReturnValueOnce(mockSelectChain([user]))
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ session, device }]) }),
        }),
      }),
    } as any);
  vi.mocked(isAgentConnected).mockReturnValue(true);
  vi.mocked(sendCommandToAgent).mockReturnValue(true);
  vi.mocked(db.update).mockReturnValue(mockUpdateNoReturn() as any);

  const ws = wsMock();
  const handlers = captureWsHandlers(sessionId, leases);
  await handlers.onOpen({}, ws);
  return { ws, userId, handlers };
}

describe('closeTerminalSession', () => {
  beforeEach(() => {
    // Ownership is now exact: a leftover session from a prior test would
    // legitimately refuse replacement, so start each test from a clean map.
    __resetTerminalWsForTest();
    vi.clearAllMocks();
  });

  it('returns false and does nothing for an unknown session', async () => {
    await expect(closeTerminalSession('does-not-exist')).resolves.toBe(false);
    expect(sendCommandToAgent).not.toHaveBeenCalled();
  });

  it('closes a live socket: sends terminal_stop, closes ws with 4003, drops the map entry, returns true', async () => {
    const sessionId = nextSessionId();
    const { ws } = await openLiveSession(sessionId);
    expect(getActiveTerminalSession(sessionId)).toBeDefined();
    vi.mocked(sendCommandToAgent).mockClear();

    const result = await closeTerminalSession(sessionId);

    expect(result).toBe(true);
    expect(sendCommandToAgent).toHaveBeenCalledWith(AGENT_ID, {
      id: `term-stop-${sessionId}`,
      type: 'terminal_stop',
      payload: { sessionId },
    });
    expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
    // Map entry gone → a subsequent onClose finds nothing and no-ops.
    expect(getActiveTerminalSession(sessionId)).toBeUndefined();
  });
});

describe('terminal ping loop — mid-session revocation', () => {
  beforeEach(() => {
    // Ownership is now exact: a leftover session from a prior test would
    // legitimately refuse replacement, so start each test from a clean map.
    __resetTerminalWsForTest();
    vi.clearAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('closes the live socket within one ping interval when the viewer session is revoked', async () => {
    const sessionId = nextSessionId();
    const { ws } = await openLiveSession(sessionId);
    expect(getActiveTerminalSession(sessionId)).toBeDefined();

    // Now the session gets revoked mid-stream.
    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('revoked');
    vi.mocked(sendCommandToAgent).mockClear();

    // Advance past one ping interval (30s) and flush the revocation promise.
    await vi.advanceTimersByTimeAsync(30_000);

    expect(lookupViewerSessionRevocation).toHaveBeenCalledWith(sessionId);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
    expect(getActiveTerminalSession(sessionId)).toBeUndefined();
  });

  it('fails closed: closes the socket when the revocation check itself rejects', async () => {
    const sessionId = nextSessionId();
    const { ws } = await openLiveSession(sessionId);

    vi.mocked(lookupViewerSessionRevocation).mockRejectedValue(new Error('redis blip'));

    await vi.advanceTimersByTimeAsync(30_000);

    expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
    expect(getActiveTerminalSession(sessionId)).toBeUndefined();
  });

  it('keeps the socket open when the session is not revoked', async () => {
    const sessionId = nextSessionId();
    const { ws } = await openLiveSession(sessionId);

    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('clear');

    await vi.advanceTimersByTimeAsync(30_000);

    expect(ws.close).not.toHaveBeenCalled();
    expect(getActiveTerminalSession(sessionId)).toBeDefined();
    // Clean up the live session so its interval doesn't leak into other tests.
    await closeTerminalSession(sessionId);
  });

  it('closes without a ping when live authority is denied', async () => {
    const sessionId = nextSessionId();
    const { ws } = await openLiveSession(sessionId);
    vi.mocked(revalidateRemoteWsAuthorityBounded).mockResolvedValueOnce({
      ok: false, status: 403, reason: 'permission_denied',
    });
    ws.send.mockClear();

    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);

    expect(revalidateRemoteWsAuthorityBounded).toHaveBeenCalledWith(expect.objectContaining({
      sessionId, sessionType: 'terminal', userId: expect.any(String),
    }));
    expect(ws.send).not.toHaveBeenCalledWith(expect.stringContaining('"ping"'));
    expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
  });

  it('goes on through an outage shorter than the grace, and ends when no check got an answer for all of it', async () => {
    const sessionId = nextSessionId();
    const { ws, handlers } = await openLiveSession(sessionId);
    const noAnswer = { ok: false, status: 503, reason: 'authorization_unavailable' } as const;
    const tick = async () => {
      // A viewer that is alive answers the pings meanwhile.
      await handlers.onMessage({ data: JSON.stringify({ type: 'pong' }) }, ws);
      await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
    };
    try {
      await tick(); // one good answer
      vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('unavailable');
      vi.mocked(revalidateRemoteWsAuthorityBounded).mockResolvedValue(noAnswer);

      const ticksInGrace = REMOTE_LIVE_CHECK_GRACE_MS / PING_INTERVAL_MS;
      for (let i = 1; i < ticksInGrace; i += 1) await tick();
      expect(ws.close).not.toHaveBeenCalled();
      expect(getActiveTerminalSession(sessionId)).toBeDefined();

      await tick();
      // Not reported as a withdrawal: nobody said no.
      expect(ws.close).toHaveBeenCalledWith(4003, 'Access could not be verified');
      expect(getActiveTerminalSession(sessionId)).toBeUndefined();
    } finally {
      vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('clear');
      vi.mocked(revalidateRemoteWsAuthorityBounded).mockResolvedValue({ ok: true });
    }
  });

  it('does not overlap a slow live-authority check', async () => {
    const sessionId = nextSessionId();
    await openLiveSession(sessionId);
    vi.mocked(revalidateRemoteWsAuthorityBounded).mockImplementationOnce(
      async () => new Promise(() => undefined),
    );

    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS * 2);

    expect(revalidateRemoteWsAuthorityBounded).toHaveBeenCalledTimes(1);
    await closeTerminalSession(sessionId);
  });

  it('makes an in-flight denial from an old generation inert after reopen', async () => {
    const sessionId = nextSessionId();
    // Select the PING timer by its interval, not by creation order — the
    // session also installs a lease-renewal timer, and picking index 0 would
    // silently assert against the wrong closure.
    const intervalCallbacks: Array<{ callback: () => void; delay?: number }> = [];
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, delay?: number) => {
      intervalCallbacks.push({ callback, delay });
      return realSetInterval(callback, delay);
    }) as typeof setInterval);

    let resolveAuthority!: (result: any) => void;
    vi.mocked(revalidateRemoteWsAuthorityBounded).mockImplementationOnce(
      async () => new Promise((resolve) => { resolveAuthority = resolve; }),
    );
    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('clear');
    const { ws: staleWs, handlers: staleHandlers } = await openLiveSession(sessionId);
    const staleTimer = intervalCallbacks.find(entry => entry.delay === PING_INTERVAL_MS)?.callback;
    expect(staleTimer).toBeDefined();
    staleTimer!();
    await Promise.resolve();
    expect(revalidateRemoteWsAuthorityBounded).toHaveBeenCalledTimes(1);
    await staleHandlers.onClose({}, staleWs);

    const { ws: replacementWs } = await openLiveSession(sessionId);
    const replacement = getActiveTerminalSession(sessionId);
    expect(replacement).toBeDefined();

    vi.mocked(sendCommandToAgent).mockClear();
    staleWs.send.mockClear();
    resolveAuthority({ ok: false, status: 403, reason: 'permission_denied' });
    await Promise.resolve();
    await Promise.resolve();

    expect(staleWs.send).not.toHaveBeenCalledWith(expect.stringContaining('"ping"'));
    expect(replacementWs.close).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(getActiveTerminalSession(sessionId)).toBe(replacement);

    await closeTerminalSession(sessionId);
  });
});

describe('the agent of a terminal moves (#13656 W3b)', () => {
  beforeEach(() => {
    __resetTerminalWsForTest();
    vi.clearAllMocks();
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    registerLocalAgentSockets({ hasLiveSocket: () => true } as unknown as LocalAgentSockets);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  const stopOf = (sessionId: string) => ({ id: `term-stop-${sessionId}`, type: 'terminal_stop', payload: { sessionId } });
  /** With slots: the stop names the generation that issued it, and its repeats are fenced on it (#14399 item 2). */
  const fencedStopOf = (sessionId: string) => {
    const { generation } = getActiveTerminalSession(sessionId)!;
    return [AGENT_ID, { ...stopOf(sessionId), id: `term-stop-${sessionId}-${generation}` }, { kind: 'terminal', sessionId, generation }];
  };

  it('records that its generation starts a shell under the id before it sends the start (#14399 item 2)', async () => {
    const sessionId = nextSessionId();
    await openLiveSession(sessionId);
    const { generation } = getActiveTerminalSession(sessionId)!;
    expect(markRemoteSessionStarted).toHaveBeenCalledExactlyOnceWith('terminal', sessionId, generation);
    const start = vi.mocked(sendCommandToAgent).mock.calls.findIndex(([, command]: any) => command.type === 'terminal_start');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(vi.mocked(markRemoteSessionStarted).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(sendCommandToAgent).mock.invocationCallOrder[start]!);
  });

  it('a start that cannot be recorded is not sent: an older stop could end its shell (#14399 item 2)', async () => {
    vi.mocked(markRemoteSessionStarted).mockResolvedValueOnce(false);
    const sessionId = nextSessionId();
    const { ws } = await openLiveSession(sessionId);
    expect(vi.mocked(sendCommandToAgent).mock.calls.filter(([, command]: any) => command.type === 'terminal_start')).toEqual([]);
    expect(ws.close).toHaveBeenCalledWith(1011, 'Terminal session setup failed');
    expect(getActiveTerminalSession(sessionId)).toBeUndefined();
  });

  it('tells the viewer at once, ends the row as a lost connection, and stops the shell wherever the agent is', async () => {
    const sessionId = nextSessionId();
    const { ws, handlers } = await openLiveSession(sessionId);
    const fenced = fencedStopOf(sessionId);
    vi.mocked(sendCommandToAgent).mockClear();
    ws.send.mockClear();

    endTerminalsOnAgentMove('another-agent');
    expect(ws.close).not.toHaveBeenCalled();
    endTerminalsOnAgentMove(AGENT_ID);
    expect(JSON.parse(ws.send.mock.calls[0]![0])).toMatchObject({ type: 'error', code: 'AGENT_MOVED', retryable: true });
    expect(ws.close).toHaveBeenCalledExactlyOnceWith(4043, 'agent_moved');

    // The viewer's own close event, and a second end, change nothing.
    endTerminalsOnAgentMove(AGENT_ID);
    await handlers.onClose({}, ws);
    expect(getActiveTerminalSession(sessionId)).toBeUndefined();
    expect(commitDesktopTerminalIntent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId, write: expect.objectContaining({ status: 'disconnected', endReason: 'connection_lost' }),
    }));
    expect(vi.mocked(deliverAgentStopUntilTaken).mock.calls).toEqual([fenced]);
    expect(sendCommandToAgent, 'never only to the socket that ended').not.toHaveBeenCalled();
    expect(logSessionAudit).toHaveBeenCalledWith('terminal.session.summary', expect.any(String), 'org-1', expect.objectContaining({ sessionId }));
    expect(ws.close).toHaveBeenCalledTimes(1);
  });

  it('when the store cannot prove whose session it is, the stop is main\'s one direct send: it does not follow the agent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sessionId = nextSessionId();
    const { ws, handlers } = await openLiveSession(sessionId);
    getActiveTerminalSession(sessionId)!.sharedLeases.beginClose = async () => { throw new Error('store down'); };
    vi.mocked(sendCommandToAgent).mockClear();
    await handlers.onClose({}, ws);
    expect(sendCommandToAgent).toHaveBeenCalledExactlyOnceWith(AGENT_ID, stopOf(sessionId));
    expect(deliverAgentStopUntilTaken).not.toHaveBeenCalled();
  });

  it('a start that fails because the agent has just left ends that terminal only: the others wait for the agent', async () => {
    const running = nextSessionId();
    const first = await openLiveSession(running);
    let here = true;
    registerLocalAgentSockets({ hasLiveSocket: () => here } as unknown as LocalAgentSockets);
    const opening = openLiveSession(nextSessionId());
    vi.mocked(sendCommandToAgent).mockImplementationOnce(() => { here = false; return false; });
    expect((await opening).ws.close.mock.calls).toEqual([[4043, 'agent_moved']]);
    expect(first.ws.close).not.toHaveBeenCalled();
    expect(holdsTerminals(AGENT_ID)).toBe(true);
    await closeTerminalSession(running);
    expect(holdsTerminals(AGENT_ID)).toBe(false);
  });

  it('a viewer that leaves has its shell stopped the same way; with no slots by the one direct send of main', async () => {
    const moved = nextSessionId();
    const first = await openLiveSession(moved);
    const fenced = fencedStopOf(moved);
    vi.mocked(sendCommandToAgent).mockClear();
    await first.handlers.onClose({}, first.ws);
    expect(vi.mocked(deliverAgentStopUntilTaken).mock.calls).toEqual([fenced]);
    expect(sendCommandToAgent).not.toHaveBeenCalled();

    vi.stubEnv('BREEZE_API_SLOTS', '');
    vi.mocked(deliverAgentStopUntilTaken).mockClear();
    const plain = nextSessionId();
    const second = await openLiveSession(plain);
    vi.mocked(sendCommandToAgent).mockClear();
    await second.handlers.onClose({}, second.ws);
    expect(sendCommandToAgent).toHaveBeenCalledExactlyOnceWith(AGENT_ID, stopOf(plain));
    expect(deliverAgentStopUntilTaken).not.toHaveBeenCalled();
  });

  it('with no slots the terminal goes on through a reconnect of its agent, as on main', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', '');
    const sessionId = nextSessionId();
    const { ws, handlers } = await openLiveSession(sessionId);
    ws.send.mockClear();
    vi.mocked(db.update).mockClear();
    vi.mocked(sendCommandToAgent).mockClear();
    endRemoteSessionsOnAgentMove(AGENT_ID);
    await Promise.resolve();
    expect(getActiveTerminalSession(sessionId)?.state).toBe('active');
    for (const call of [ws.send, ws.close, db.update, sendCommandToAgent, deliverAgentStopUntilTaken]) expect(call).not.toHaveBeenCalled();
    await handlers.onMessage({ data: JSON.stringify({ type: 'data', data: 'ls' }) }, ws);
    expect(sendCommandToAgent).toHaveBeenCalledExactlyOnceWith(AGENT_ID, expect.objectContaining({ type: 'terminal_data' }));
    await closeTerminalSession(sessionId);
  });

  it('a row the move has ended is not made active again by a setup still running; with no slots the statement is main\'s', async () => {
    const statuses = async () => {
      let where = '';
      const open = openLiveSession(nextSessionId());
      vi.mocked(db.update).mockReturnValue({ set: () => ({ where: async (condition: unknown) => { where = JSON.stringify((condition as { queryChunks: unknown }).queryChunks); } }) } as any);
      await open;
      return where.includes('pending');
    };
    expect(await statuses()).toBe(true);
    vi.stubEnv('BREEZE_API_SLOTS', '');
    expect(await statuses()).toBe(false);
  });

  it('a move between the check and the start gets the typed end; a refused start, or with no slots, the answer of main', async () => {
    const startFails = async (gone: boolean) => {
      let here = true;
      registerLocalAgentSockets({ hasLiveSocket: () => here } as unknown as LocalAgentSockets);
      const opening = openLiveSession(nextSessionId());
      vi.mocked(sendCommandToAgent).mockImplementationOnce(() => { here = !gone; return false; });
      return (await opening).ws.close.mock.calls;
    };
    expect(await startFails(true)).toEqual([[4043, 'agent_moved']]);
    expect(await startFails(false)).toEqual([[4002, 'Agent send failed']]);
    vi.stubEnv('BREEZE_API_SLOTS', '');
    expect(await startFails(true)).toEqual([[4002, 'Agent send failed']]);
  });

  it('a viewer is refused when the agent\'s socket here is not live', async () => {
    registerLocalAgentSockets({ hasLiveSocket: () => false } as unknown as LocalAgentSockets);
    const sessionId = nextSessionId();
    const { ws } = await openLiveSession(sessionId);
    expect(ws.close).toHaveBeenCalledWith(4002, 'Agent offline');
    expect(getActiveTerminalSession(sessionId)).toBeUndefined();
    expect(db.update).not.toHaveBeenCalled();
  });
});

describe('terminal ping loop — the regular check goes on for as long as the session', () => {
  const denied = { ok: false, status: 403, reason: 'permission_denied' } as const;
  const pings = (ws: { send: ReturnType<typeof vi.fn> }) => ws.send.mock.calls.filter(([m]) => String(m).includes('"ping"')).length;
  let lease: ReturnType<typeof expiringTestLeases>;

  beforeEach(() => {
    __resetTerminalWsForTest();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('clear');
    vi.mocked(revalidateRemoteWsAuthorityBounded).mockReset().mockResolvedValue({ ok: true });
    lease = expiringTestLeases(__createTerminalSharedLeasesForTest());
  });
  afterEach(() => { __resetTerminalWsForTest(); vi.useRealTimers(); });

  async function open() {
    const sessionId = nextSessionId();
    const { ws, handlers } = await openLiveSession(sessionId, lease.leases);
    // A client that is alive answers every ping.
    ws.send.mockImplementation((message: string) => {
      if (String(message).includes('"ping"')) void handlers.onMessage({ data: JSON.stringify({ type: 'pong' }) }, ws);
    });
    vi.mocked(sendCommandToAgent).mockClear();
    return { sessionId, ws, handlers };
  }

  it('a tick inside a slow renewal is skipped; the next ones still see removed rights', async () => {
    const { sessionId, ws, handlers } = await open();
    await vi.advanceTimersByTimeAsync(9_000);
    lease.hold(); // last renewal at 5 s: forwarding ends at 25 s
    await vi.advanceTimersByTimeAsync(21_500); // the tick at 30 s finds no deadline

    expect(ws.close).not.toHaveBeenCalled();
    await handlers.onMessage({ data: JSON.stringify({ type: 'data', data: 'x' }) }, ws);
    expect(sendCommandToAgent, 'nothing is forwarded without a proven owner').not.toHaveBeenCalled();

    lease.release();
    await vi.advanceTimersByTimeAsync(1_000);
    await handlers.onMessage({ data: JSON.stringify({ type: 'data', data: 'x' }) }, ws);
    expect(sendCommandToAgent).toHaveBeenCalledTimes(1);

    vi.mocked(revalidateRemoteWsAuthorityBounded).mockResolvedValue(denied);
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
    expect(getActiveTerminalSession(sessionId)).toBeUndefined();
  });

  it('a skipped tick is no pong timeout for a client that answered every ping', async () => {
    const { sessionId, ws } = await open();
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS + 6_000); // one ping, answered
    expect(pings(ws)).toBe(1);
    lease.hold(); // last renewal at 35 s: forwarding ends at 55 s
    await vi.advanceTimersByTimeAsync(25_000); // tick at 60 s: skipped
    expect(pings(ws)).toBe(1);
    lease.release();
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS * 3);
    expect(ws.close).not.toHaveBeenCalled();
    expect(pings(ws)).toBeGreaterThanOrEqual(3);
    expect(getActiveTerminalSession(sessionId)).toBeDefined();
  });

  it('a check that outlasts the deadline does not block the later ones', async () => {
    const { ws } = await open();
    let answer!: (result: { ok: true }) => void;
    vi.mocked(revalidateRemoteWsAuthorityBounded).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS + 1_000); // tick at 30 s waits for its answer
    lease.hold(); // last renewal at 30 s: forwarding ends at 50 s
    await vi.advanceTimersByTimeAsync(20_000);
    answer({ ok: true });
    await vi.advanceTimersByTimeAsync(1_000);
    lease.release();
    await vi.advanceTimersByTimeAsync(1_000);

    vi.mocked(revalidateRemoteWsAuthorityBounded).mockResolvedValue(denied);
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
  });

  it('a refusal that arrives while no deadline holds still ends the session', async () => {
    const { ws } = await open();
    let answer!: (result: typeof denied) => void;
    vi.mocked(revalidateRemoteWsAuthorityBounded).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS + 1_000);
    lease.hold();
    await vi.advanceTimersByTimeAsync(20_000);
    answer(denied);
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
  });

  it('a socket that lost its ownership forwards nothing and is closed', async () => {
    const { sessionId, ws, handlers } = await open();
    lease.lose();
    await vi.advanceTimersByTimeAsync(5_000);
    await handlers.onMessage({ data: JSON.stringify({ type: 'data', data: 'x' }) }, ws);
    expect(vi.mocked(sendCommandToAgent).mock.calls.filter(([, c]) => (c as { type: string }).type === 'terminal_data')).toEqual([]);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Lease lost');
    expect(getActiveTerminalSession(sessionId)).toBeUndefined();
  });

  it('a ping that cannot be sent ends the session, not only its check', async () => {
    const { sessionId, ws } = await open();
    ws.send.mockImplementation(() => { throw new Error('socket is not open'); });
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
    expect(ws.close).toHaveBeenCalledWith(1011, 'Connection lost');
    expect(getActiveTerminalSession(sessionId)).toBeUndefined();
  });

  it('so is one whose renewal never answers: at the second tick without a deadline', async () => {
    const { sessionId, ws } = await open();
    lease.hold();
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
    expect(ws.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Lease lost');
    expect(getActiveTerminalSession(sessionId)).toBeUndefined();
  });
});
