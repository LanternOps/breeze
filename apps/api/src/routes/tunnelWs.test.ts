import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// DB mock supporting both the simple user-status select and the
// tunnelSessions⋈devices join used by `revalidateTunnelSession`. Tests drive
// the returned rows via the setters below.
let userRow: { id: string; status: string; partnerId?: string | null } | undefined = {
  id: 'user-1',
  status: 'active',
  partnerId: null,
};
let joinRow:
  | {
      session: {
        createdAt: Date;
        userId: string;
        status: string;
        deviceId: string;
        orgId?: string;
        type?: 'vnc' | 'proxy';
      };
      device: {
        id: string;
        orgId?: string;
        siteId?: string | null;
        status: string;
        agentId?: string;
        hostname?: string;
        osType?: string;
      };
    }
  | undefined = {
  session: {
    createdAt: new Date(),
    userId: 'user-1',
    status: 'active',
    deviceId: 'dev-1',
    orgId: 'org-1',
    type: 'vnc',
  },
  device: {
    id: 'dev-1',
    orgId: 'org-1',
    siteId: null,
    status: 'online',
    agentId: 'agent-1',
    hostname: 'device-1',
    osType: 'linux',
  },
};
let throwOnJoin = false;
let plainSelectOverride: (() => Promise<unknown[]>) | null = null;
let partnerRow: { id: string; status: string; deletedAt: Date | null } | undefined = {
  id: 'partner-1',
  status: 'active',
  deletedAt: null,
};

function setUserRow(row: typeof userRow) {
  userRow = row;
}
function setJoinRow(row: typeof joinRow) {
  joinRow = row;
}
function setThrowOnJoin(v: boolean) {
  throwOnJoin = v;
}
function setPlainSelectOverride(value: typeof plainSelectOverride) {
  plainSelectOverride = value;
}
function setPartnerRow(row: typeof partnerRow) {
  partnerRow = row;
}

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn((table: string) => ({
        // Plain user-status query: .from().where().limit()
        where: vi.fn(() => ({
          limit: vi.fn(async () => (
            table === 'users'
              ? (
                  plainSelectOverride
                    ? plainSelectOverride()
                    : (userRow ? [userRow] : [])
                )
              : table === 'tunnelSessions' && plainSelectOverride
                ? plainSelectOverride()
              : table === 'organizationUsers'
                ? [{ roleId: 'role-1', siteIds: null }]
              // #9600: the live-authority grant read walks the member role's
              // lineage (services/roleInheritance). role-1 has no parent, so
              // its grants are its own rolePermissions rows below.
              : table === 'roles'
                ? [{ id: 'role-1', name: 'Technician', scope: 'organization', partnerId: null, orgId: 'org-1', isSystem: false, parentRoleId: null }]
              : table === 'organizations'
                ? [{ id: 'org-1', partnerId: 'partner-1', status: 'active', deletedAt: null }]
              : table === 'partners'
                ? (partnerRow ? [partnerRow] : [])
                : []
          )),
        })),
        // Join query: .from().innerJoin().where().limit()
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => (
            table === 'rolePermissions'
              ? Promise.resolve([
                  { roleId: 'role-1', resource: 'remote', action: 'access' },
                  { roleId: 'role-1', resource: 'devices', action: 'execute' },
                ])
              : {
                  limit: vi.fn(async () => {
                    if (throwOnJoin) throw new Error('db down');
                    return joinRow ? [joinRow] : [];
                  }),
                }
          )),
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(async () => [{ id: 'tunnel-1' }]),
        })),
      })),
    })),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  runOutsideDbContext: vi.fn(async (fn: () => unknown) => fn()),
}));

vi.mock('../db/schema', () => ({
  tunnelSessions: 'tunnelSessions',
  devices: 'devices',
  users: 'users',
  organizationUsers: 'organizationUsers',
  partnerUsers: 'partnerUsers',
  rolePermissions: 'rolePermissions',
  permissions: 'permissions',
  roles: 'roles',
  organizations: 'organizations',
  partners: 'partners',
}));

vi.mock('../services/remoteSessionAuth', () => ({
  consumeWsTicket: vi.fn(),
}));

vi.mock('./agentWs', () => ({
  sendCommandToAgent: vi.fn(),
  isAgentConnected: vi.fn(),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('../services/agentCommandRelay', () => ({
  dispatchCommandToAgent: vi.fn(async () => ({ status: 'sent', via: 'local' })),
}));

vi.mock('../services/remoteAccessPolicy', () => ({
  checkRemoteAccess: vi.fn(async () => ({ allowed: true })),
}));

// The live-authority check refuses VNC tunnels on consent-mode devices. Default
// to "the device's prompt policy allows VNC" so the other scenarios stand alone.
const { checkVncConsentGate } = vi.hoisted(() => ({
  checkVncConsentGate: vi.fn(async (): Promise<any> => ({ ok: true })),
}));
vi.mock('./remote/vncConsentGate', () => ({ checkVncConsentGate }));

vi.mock('../services/viewerTokenRevocation', () => ({
  revokeViewerSession: vi.fn(async () => undefined),
  lookupViewerSessionRevocation: vi.fn(async () => 'clear'),
}));

vi.mock('../services/redis', () => ({
  getRedis: vi.fn(() => 'redis-client'),
}));

// resolveRemoteWsLiveAuthority (services/remoteWsAuthorization.ts), which
// every function under test here goes through, now also consults the
// blanket credential-revocation marker. Default it to "not revoked" so
// these tests keep exercising their own scenarios (policy, offline device,
// etc.) rather than tripping this unrelated check.
vi.mock('../services/tokenRevocation', () => ({
  isUserTokenRevoked: vi.fn(async () => false),
  lookupTimestampRevocation: vi.fn(async () => 'clear'),
}));

vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({
    allowed: true,
    remaining: 9,
    resetAt: new Date(),
  })),
}));

import { db } from '../db';
vi.mock('../services/agentStopDelivery', () => ({ deliverAgentStopUntilTaken: vi.fn(), markRemoteSessionStarted: vi.fn(async () => true) }));
import { sendCommandToAgent } from './agentWs';
import { isAgentConnected } from './agentWs';
import { dispatchCommandToAgent } from '../services/agentCommandRelay';
import { rateLimiter } from '../services/rate-limit';
import { endRemoteSessionsOnAgentMove } from './agentMoveTeardown';
import { deliverAgentStopUntilTaken, markRemoteSessionStarted } from '../services/agentStopDelivery';
import { __resetAgentReconnectGraceForTest, awaitAgentReturn } from '../services/agentReconnectGrace';
import { captureException } from '../services/sentry';
import { registerLocalAgentSockets, type LocalAgentSockets } from '../services/localAgentSockets';
import { getRedis } from '../services/redis';
import { checkRemoteAccess } from '../services/remoteAccessPolicy';
import { lookupViewerSessionRevocation, revokeViewerSession } from '../services/viewerTokenRevocation';
import { REMOTE_LIVE_CHECK_GRACE_MS } from '../services/remoteLiveCheck';
import { expiringTestLeases } from '../__tests__/helpers/expiringTestLeases';
import { consumeWsTicket } from '../services/remoteSessionAuth';
import {
  __setTunnelConnectionForTest,
  createTunnelWsRoutes,
  endTunnelsOnAgentMove,
  holdsTunnels,
  enforceTunnelRevocation,
  handleTunnelDataFromAgent,
  isUserTunnelWsRateLimited,
  registerTunnelOwnership,
  revalidateTunnelSession,
  validateTunnelTextRelayFrame,
  isTunnelOwnedByAgent,
} from './tunnelWs';
import {
  MAX_EARLY_FRAME_BYTES_PER_TUNNEL,
  TUNNEL_ATTACH_DEADLINE_MS,
  TUNNEL_EARLY_DATA_LIMIT_REASON,
  __resetTunnelRelayStateForTest,
  getTunnelRelayStats,
  sweepTunnelRelayState,
} from './tunnelRelayState';

const liveConn = { userId: 'user-1', deviceId: 'dev-1', tunnelType: 'vnc' as const };

// Minimal fake WSContext: only `close` is exercised by enforceTunnelRevocation.
function makeFakeWs() {
  return { close: vi.fn(), send: vi.fn() } as const;
}

// A registered active connection, as `onOpen` would have stored. The revocation
// gate only acts when a connection is present in the module map, so tests seed
// one via the test-only helper.
function registerLiveConnection(
  tunnelId: string,
  ws: { close: ReturnType<typeof vi.fn> },
  sharedLeases?: Record<string, unknown>,
  startedAt = new Date(),
) {
  __setTunnelConnectionForTest(tunnelId, {
    userWs: ws as never,
    agentId: 'agent-1',
    userId: 'user-1',
    deviceId: 'dev-1',
    orgId: 'org-1',
    tunnelType: 'vnc',
    startedAt,
    lastPongAt: Date.now(),
    ...(sharedLeases ? { sharedLeases: sharedLeases as never } : {}),
  });
}

function testSharedLeases(safeForwardingUntilMonotonicMs: number) {
  const claim = {
    kind: 'tunnel' as const,
    sessionId: 'tunnel-1',
    connectionId: '33333333-3333-4333-8333-333333333333',
    generation: 1,
    instanceId: '44444444-4444-4444-8444-444444444444',
    leaseToken: '55555555-5555-4555-8555-555555555555',
    ownerValue: 'test-tunnel-owner',
    safeForwardingUntilMonotonicMs,
  };
  return {
    acquire: vi.fn(async () => ({ ok: true as const, claim })),
    renew: vi.fn(async () => claim),
    beginClose: vi.fn(async () => ({
      ok: true as const,
      ownership: 'still_owner' as const,
    })),
    release: vi.fn(async () => true),
  };
}

async function captureTunnelHandlers(sharedLeases: ReturnType<typeof testSharedLeases>) {
  let handlers: ReturnType<Parameters<Parameters<typeof createTunnelWsRoutes>[0]>[0]> | undefined;
  const upgradeWebSocket = vi.fn((createEvents: () => typeof handlers) =>
    () => {
      handlers = createEvents();
      return new Response(null, { status: 200 });
    });
  const routes = createTunnelWsRoutes(upgradeWebSocket as never, {
    sharedLeases: sharedLeases as never,
  });
  await routes.request('/tunnel-1/ws?ticket=valid-ticket');
  if (!handlers) throw new Error('tunnel handlers were not captured');
  return handlers;
}

beforeEach(() => {
  vi.clearAllMocks();
  checkVncConsentGate.mockResolvedValue({ ok: true });
  setUserRow({ id: 'user-1', status: 'active', partnerId: null });
  setJoinRow({
    session: {
      createdAt: new Date(),
      userId: 'user-1',
      status: 'active',
      deviceId: 'dev-1',
      orgId: 'org-1',
      type: 'vnc',
    },
    device: {
      id: 'dev-1',
      orgId: 'org-1',
      siteId: null,
      status: 'online',
      agentId: 'agent-1',
      hostname: 'device-1',
      osType: 'linux',
    },
  });
  setThrowOnJoin(false);
  setPlainSelectOverride(null);
  setPartnerRow({ id: 'partner-1', status: 'active', deletedAt: null });
  vi.mocked(checkRemoteAccess).mockResolvedValue({ allowed: true });
  vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('clear');
  vi.mocked(isAgentConnected).mockReturnValue(true);
  vi.mocked(sendCommandToAgent).mockReturnValue(true);
  vi.mocked(consumeWsTicket).mockResolvedValue({
    ok: true,
    sessionId: 'tunnel-1',
    sessionType: 'tunnel',
    userId: 'user-1',
    expiresAt: Date.now() + 60_000,
    version: 2,
    ticketJti: 'ticket-jti',
    mfaSatisfied: true,
  });
});

describe('isUserTunnelWsRateLimited', () => {
  it('uses the shared Redis-backed limiter for tunnel websocket upgrades', async () => {
    await expect(isUserTunnelWsRateLimited('user-1')).resolves.toBe(false);

    expect(getRedis).toHaveBeenCalled();
    expect(rateLimiter).toHaveBeenCalledWith('redis-client', 'tunnelws:conn:user-1', 10, 60);
  });

  it('fails closed when the shared limiter denies the tunnel websocket upgrade', async () => {
    vi.mocked(rateLimiter).mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetAt: new Date(),
    });

    await expect(isUserTunnelWsRateLimited('user-1')).resolves.toBe(true);
  });
});

describe('validateTunnelTextRelayFrame', () => {
  it('accepts base64 data within the binary frame cap', () => {
    const encoded = Buffer.from('hello').toString('base64');
    const result = validateTunnelTextRelayFrame(JSON.stringify({ type: 'data', data: encoded }));

    expect(result).toEqual({ ok: true, data: encoded });
  });

  it('rejects malformed base64 text relay data', () => {
    const result = validateTunnelTextRelayFrame(JSON.stringify({ type: 'data', data: 'not base64!' }));

    expect(result.ok).toBe(false);
  });

  it('rejects decoded data larger than the binary frame cap', () => {
    const encoded = Buffer.from(new Uint8Array(1_000_001)).toString('base64');
    const result = validateTunnelTextRelayFrame(JSON.stringify({ type: 'data', data: encoded }));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/decoded|encoded/i);
    }
  });
});

describe('exact tunnel relay ownership', () => {
  afterEach(() => {
    __setTunnelConnectionForTest('tunnel-1', undefined);
    vi.useRealTimers();
  });

  it('does not flush an early agent frame after the forwarding deadline has expired', async () => {
    vi.useFakeTimers();
    const earlyFrame = new Uint8Array([1, 2, 3]);
    registerTunnelOwnership('tunnel-1', 'agent-1', 'dev-1');
    handleTunnelDataFromAgent('tunnel-1', earlyFrame);
    const handlers = await captureTunnelHandlers(testSharedLeases(0));
    const ws = makeFakeWs();

    await handlers.onOpen({}, ws as never);

    expect(ws.send).not.toHaveBeenCalledWith(earlyFrame);
    await handlers.onClose({}, ws as never);
  });

  async function openTunnelWithExpiringLease() {
    vi.useFakeTimers();
    __resetTunnelRelayStateForTest();
    registerTunnelOwnership('tunnel-1', 'agent-1', 'dev-1');
    let plainSelectCount = 0;
    setPlainSelectOverride(async () => {
      plainSelectCount += 1;
      if (plainSelectCount === 1) return [{ id: 'user-1', status: 'active' }];
      return [{ id: 'tunnel-1', status: 'connecting' }];
    });
    const lease = expiringTestLeases(testSharedLeases(0) as never);
    const handlers = await captureTunnelHandlers(lease.leases as never);
    const ws = makeFakeWs();
    await handlers.onOpen({}, ws as never);
    setPlainSelectOverride(null);
    ws.close.mockClear();
    return { lease, ws };
  }

  it('a tick inside a slow ownership renewal is skipped; the next ones still see removed rights', async () => {
    const { lease, ws } = await openTunnelWithExpiringLease();
    await vi.advanceTimersByTimeAsync(9_000);
    lease.hold(); // last renewal at 5 s: forwarding ends at 25 s
    await vi.advanceTimersByTimeAsync(21_500);
    handleTunnelDataFromAgent('tunnel-1', new Uint8Array([1]));
    expect(ws.send).not.toHaveBeenCalledWith(new Uint8Array([1]));
    expect(ws.close).not.toHaveBeenCalled();
    lease.release();
    await vi.advanceTimersByTimeAsync(1_000);

    setPartnerRow({ id: 'partner-1', status: 'suspended', deletedAt: null });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Access revoked');
  });

  it('a tunnel whose ownership renewal never answers ends at the second tick without a deadline', async () => {
    const { lease } = await openTunnelWithExpiringLease();
    lease.hold();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(revokeViewerSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(revokeViewerSession).toHaveBeenCalledWith('tunnel-1');
  });

  it('with slots, an activated tunnel records that its generation took it over (#14399 item 2)', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    registerLocalAgentSockets({ hasLiveSocket: () => true } as unknown as LocalAgentSockets);
    try {
      __resetTunnelRelayStateForTest();
      registerTunnelOwnership('tunnel-1', 'agent-1', 'dev-1');
      let plainSelectCount = 0;
      setPlainSelectOverride(async () => {
        plainSelectCount += 1;
        if (plainSelectCount === 1) return [{ id: 'user-1', status: 'active' }];
        return [{ id: 'tunnel-1', status: 'connecting' }];
      });
      const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
      const ws = makeFakeWs();
      await handlers.onOpen({}, ws as never);
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'connected', tunnelId: 'tunnel-1' }));
      expect(markRemoteSessionStarted).toHaveBeenCalledExactlyOnceWith('tunnel', 'tunnel-1', expect.any(Number));
      await handlers.onClose({}, ws as never);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('flushes early frames on attach, keeps an attached tunnel past the attach deadline, and releases it on browser close', async () => {
    __resetTunnelRelayStateForTest();
    const earlyFrame = new Uint8Array([9, 8, 7]);
    registerTunnelOwnership('tunnel-1', 'agent-1', 'dev-1');
    handleTunnelDataFromAgent('tunnel-1', earlyFrame);
    expect(getTunnelRelayStats('dev-1').bufferedBytes).toBe(3 + 256);
    let plainSelectCount = 0;
    setPlainSelectOverride(async () => {
      plainSelectCount += 1;
      if (plainSelectCount === 1) return [{ id: 'user-1', status: 'active' }];
      return [{ id: 'tunnel-1', status: 'connecting' }];
    });
    const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
    const ws = makeFakeWs();

    await handlers.onOpen({}, ws as never);

    expect(ws.send).toHaveBeenCalledWith(earlyFrame);
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'connected', tunnelId: 'tunnel-1' }));
    expect(getTunnelRelayStats('dev-1')).toEqual({ tunnels: 1, bufferedBytes: 0, deviceBufferedBytes: 0 });

    vi.mocked(sendCommandToAgent).mockClear();
    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);
    expect(isTunnelOwnedByAgent('tunnel-1', 'agent-1')).toBe(true);
    expect(sendCommandToAgent).not.toHaveBeenCalled();

    await handlers.onClose({}, ws as never);
    expect(getTunnelRelayStats('dev-1').tunnels).toBe(0);
  });

  it('a browser that attached before the agent reported the tunnel open is not ended at the attach deadline', async () => {
    __resetTunnelRelayStateForTest();
    let plainSelectCount = 0;
    setPlainSelectOverride(async () => {
      plainSelectCount += 1;
      if (plainSelectCount === 1) return [{ id: 'user-1', status: 'active' }];
      return [{ id: 'tunnel-1', status: 'connecting' }];
    });
    const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
    const ws = makeFakeWs();
    await handlers.onOpen({}, ws as never);

    registerTunnelOwnership('tunnel-1', 'agent-1', 'dev-1');
    vi.mocked(db.update).mockClear();
    await sweepTunnelRelayState(Date.now() + TUNNEL_ATTACH_DEADLINE_MS + 1);

    expect(getTunnelRelayStats('dev-1').tunnels).toBe(1);
    expect(db.update).not.toHaveBeenCalled();
    expect(dispatchCommandToAgent).not.toHaveBeenCalled();

    await handlers.onClose({}, ws as never);
    expect(getTunnelRelayStats('dev-1').tunnels).toBe(0);
  });

  it('closes a browser that attaches to a tunnel whose early frames passed a limit, instead of relaying a stream with a gap', async () => {
    __resetTunnelRelayStateForTest();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // The sweep's end of the tunnel is still in flight when the browser attaches.
    vi.mocked(db.update).mockImplementationOnce((() => ({
      set: () => ({ where: () => ({ returning: () => new Promise(() => undefined) }) }),
    })) as never);
    registerTunnelOwnership('tunnel-1', 'agent-1', 'dev-1');
    handleTunnelDataFromAgent('tunnel-1', new Uint8Array(100));
    handleTunnelDataFromAgent('tunnel-1', new Uint8Array(MAX_EARLY_FRAME_BYTES_PER_TUNNEL));
    let plainSelectCount = 0;
    setPlainSelectOverride(async () => {
      plainSelectCount += 1;
      if (plainSelectCount === 1) return [{ id: 'user-1', status: 'active' }];
      return [{ id: 'tunnel-1', status: 'connecting' }];
    });
    const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
    const ws = makeFakeWs();

    await handlers.onOpen({}, ws as never);

    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'error', message: TUNNEL_EARLY_DATA_LIMIT_REASON }));
    expect(ws.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'connected', tunnelId: 'tunnel-1' }));
    expect(ws.send).not.toHaveBeenCalledWith(expect.any(Uint8Array));
    expect(ws.close).toHaveBeenCalledWith(4005, expect.any(String));
    expect(getTunnelRelayStats('dev-1').tunnels).toBe(0);
    warn.mockRestore();
  });

  it('rejects a VNC relay at connect time on a device that requires consent', async () => {
    vi.mocked(consumeWsTicket).mockResolvedValueOnce({
      ok: true, sessionId: 'tunnel-1', sessionType: 'tunnel', userId: 'user-1', version: 2, mfaSatisfied: true, ticketJti: 'jti-1',
    } as never);
    checkVncConsentGate.mockResolvedValue({
      ok: false,
      status: 409,
      body: { error: 'VNC can\'t ask for consent', code: 'CONSENT_REQUIRED_TRANSPORT_UNAVAILABLE' },
    });
    const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
    const ws = makeFakeWs();

    await handlers.onOpen({}, ws as never);

    expect(checkVncConsentGate).toHaveBeenCalledWith('dev-1');
    expect(ws.close).toHaveBeenCalledWith(4001, expect.stringMatching(/consent/i));
    expect(ws.send).not.toHaveBeenCalledWith(
      JSON.stringify({ type: 'connected', tunnelId: 'tunnel-1' }),
    );
  });

  it('does not reactivate or notify connected after lease loss during a DB read', async () => {
    vi.useFakeTimers();
    let plainSelectCount = 0;
    let resolveCurrent!: (rows: unknown[]) => void;
    const current = new Promise<unknown[]>((resolve) => {
      resolveCurrent = resolve;
    });
    setPlainSelectOverride(async () => {
      plainSelectCount += 1;
      if (plainSelectCount === 1) return [{ id: 'user-1', status: 'active' }];
      return current;
    });
    const sharedLeases = testSharedLeases(Number.MAX_SAFE_INTEGER);
    sharedLeases.renew = vi.fn(async () => {
      throw new Error('lease lost');
    });
    const handlers = await captureTunnelHandlers(sharedLeases);
    const ws = makeFakeWs();

    const opening = handlers.onOpen({}, ws as never);
    for (let i = 0; i < 10 && plainSelectCount < 2; i += 1) {
      await Promise.resolve();
    }
    await vi.advanceTimersByTimeAsync(5_000);
    resolveCurrent([{ status: 'connecting' }]);
    await opening;

    expect(sharedLeases.renew).toHaveBeenCalledTimes(1);
    expect(ws.send).not.toHaveBeenCalledWith(
      JSON.stringify({ type: 'connected', tunnelId: 'tunnel-1' }),
    );
  });
});

// ---------------------------------------------------------------------------
// Mid-session revalidation (revocation gap): an active tunnel must be torn
// down when the user/device/session/policy access that authorised it is
// revoked. The ping loop calls this on each interval; it must FAIL CLOSED.
// ---------------------------------------------------------------------------

describe('revalidateTunnelSession', () => {
  it('keeps a still-valid tunnel (active user, online device, owned session, policy allowed)', async () => {
    await expect(revalidateTunnelSession('tunnel-1', liveConn)).resolves.toEqual({ ok: true });
  });

  it('revokes when the user is no longer active', async () => {
    setUserRow({ id: 'user-1', status: 'suspended' });
    const result = await revalidateTunnelSession('tunnel-1', liveConn);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/user/i);
  });

  it('revokes when the user row is gone (deleted)', async () => {
    setUserRow(undefined);
    const result = await revalidateTunnelSession('tunnel-1', liveConn);
    expect(result.ok).toBe(false);
  });

  it('revokes when the tunnel session no longer belongs to the user', async () => {
    setJoinRow({
      session: { userId: 'someone-else', status: 'active', deviceId: 'dev-1', createdAt: new Date() },
      device: { id: 'dev-1', status: 'online' },
    });
    const result = await revalidateTunnelSession('tunnel-1', liveConn);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/owned/i);
  });

  it('revokes when the session has been ended/disconnected elsewhere', async () => {
    setJoinRow({
      session: { userId: 'user-1', status: 'disconnected', deviceId: 'dev-1', createdAt: new Date() },
      device: { id: 'dev-1', status: 'online' },
    });
    const result = await revalidateTunnelSession('tunnel-1', liveConn);
    expect(result.ok).toBe(false);
  });

  it('revokes when the device has gone offline/quarantined', async () => {
    setJoinRow({
      session: { userId: 'user-1', status: 'active', deviceId: 'dev-1', createdAt: new Date() },
      device: { id: 'dev-1', status: 'offline' },
    });
    const result = await revalidateTunnelSession('tunnel-1', liveConn);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/device/i);
  });

  it('leaves an offline device to the reconnect grace while its agent may be back here, with slots only (#14399 item 1)', async () => {
    const offline = () => setJoinRow({
      session: { userId: 'user-1', status: 'active', deviceId: 'dev-1', createdAt: new Date() },
      device: { id: 'dev-1', status: 'offline', agentId: 'agent-1' },
    });
    registerLocalAgentSockets({ hasLiveSocket: (agentId: string) => agentId === 'agent-1' } as unknown as LocalAgentSockets);
    try {
      vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
      offline();
      // A live socket alone, with no wait before it, is no reason: the device row decides.
      await expect(revalidateTunnelSession('tunnel-1', liveConn)).resolves.toMatchObject({ ok: false, reason: 'device_offline' });
      // The agent's socket here ended: its sessions wait for it.
      awaitAgentReturn('agent-1', () => false, () => {});
      offline();
      await expect(revalidateTunnelSession('tunnel-1', liveConn)).resolves.toEqual({ ok: true });
      vi.stubEnv('BREEZE_API_SLOTS', '');
      offline();
      await expect(revalidateTunnelSession('tunnel-1', liveConn)).resolves.toMatchObject({ ok: false, reason: 'device_offline' });
    } finally {
      __resetAgentReconnectGraceForTest();
      vi.unstubAllEnvs();
    }
  });

  it('revokes when the remote-access policy is disabled mid-session', async () => {
    vi.mocked(checkRemoteAccess).mockResolvedValue({ allowed: false, reason: 'Disabled by policy' });
    const result = await revalidateTunnelSession('tunnel-1', liveConn);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/policy/i);

    // Uses the capability matching the tunnel type.
    expect(checkRemoteAccess).toHaveBeenCalledWith('dev-1', 'vncRelay');
  });

  it('checks the proxy capability for proxy tunnels', async () => {
    setJoinRow({
      session: { userId: 'user-1', status: 'active', deviceId: 'dev-1', orgId: 'org-1', type: 'proxy', createdAt: new Date() },
      device: { id: 'dev-1', orgId: 'org-1', status: 'online', agentId: 'agent-1' },
    });
    vi.mocked(checkRemoteAccess).mockResolvedValue({ allowed: false, reason: 'Disabled by policy' });
    await revalidateTunnelSession('tunnel-1', { ...liveConn, tunnelType: 'proxy' });
    expect(checkRemoteAccess).toHaveBeenCalledWith('dev-1', 'proxy');
  });
});

// ---------------------------------------------------------------------------
// Mid-session revocation TEARDOWN: enforceTunnelRevocation is what the ping
// loop actually calls each interval to close a live socket. It must close with
// 4003 and run the lifecycle teardown (notify agent + revoke viewer session)
// for ALL THREE triggers, and FAIL CLOSED if the check throws. A still-valid
// tunnel must be left open.
// ---------------------------------------------------------------------------

describe('enforceTunnelRevocation', () => {
  afterEach(() => {
    // Drop any seeded connection so cross-test state never leaks.
    __setTunnelConnectionForTest('tunnel-1', undefined);
    vi.useRealTimers();
  });

  it('returns false and leaves the socket open when access is still valid', async () => {
    const ws = makeFakeWs();
    registerLiveConnection('tunnel-1', ws);

    const closed = await enforceTunnelRevocation('tunnel-1', ws as never);

    expect(closed).toBe(false);
    expect(ws.close).not.toHaveBeenCalled();
    // No teardown: agent is not notified and the viewer session is not revoked.
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(revokeViewerSession).not.toHaveBeenCalled();
  });

  it('returns false without closing when no connection is registered', async () => {
    const ws = makeFakeWs();
    // No registerLiveConnection — the map has no entry for this tunnel.

    const closed = await enforceTunnelRevocation('tunnel-1', ws as never);

    expect(closed).toBe(false);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('closes 4003 and tears down on the cross-instance Redis revoke flag', async () => {
    // The currently-dead branch: the teardown flag is set. This must close
    // even though the DB revalidation would otherwise pass.
    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('revoked');
    const ws = makeFakeWs();
    registerLiveConnection('tunnel-1', ws);

    const closed = await enforceTunnelRevocation('tunnel-1', ws as never);

    expect(closed).toBe(true);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Tunnel revoked');
    // Lifecycle teardown fired: agent notified of close + viewer session revoked.
    expect(sendCommandToAgent).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({ type: 'tunnel_close', payload: { tunnelId: 'tunnel-1' } }),
    );
    expect(revokeViewerSession).toHaveBeenCalledWith('tunnel-1');
  });

  it('closes an open VNC relay 4003 once the device\'s prompt policy switches to consent', async () => {
    const ws = makeFakeWs();
    registerLiveConnection('tunnel-1', ws);
    expect(await enforceTunnelRevocation('tunnel-1', ws as never)).toBe(false);

    checkVncConsentGate.mockResolvedValue({
      ok: false,
      status: 409,
      body: { error: 'consent', code: 'CONSENT_REQUIRED_TRANSPORT_UNAVAILABLE' },
    });
    const closed = await enforceTunnelRevocation('tunnel-1', ws as never);

    expect(closed).toBe(true);
    expect(checkVncConsentGate).toHaveBeenCalledWith('dev-1');
    expect(ws.close).toHaveBeenCalledWith(4003, 'Access revoked');
    expect(sendCommandToAgent).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({ type: 'tunnel_close', payload: { tunnelId: 'tunnel-1' } }),
    );
  });

  it('still closes the exact socket when viewer revocation persistence fails', async () => {
    vi.useFakeTimers();
    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('revoked');
    vi.mocked(revokeViewerSession).mockRejectedValueOnce(
      new Error('redis unavailable'),
    );
    const ws = makeFakeWs();
    registerLiveConnection('tunnel-1', ws);

    await expect(
      enforceTunnelRevocation('tunnel-1', ws as never),
    ).resolves.toBe(true);

    expect(ws.close).toHaveBeenCalledWith(4003, 'Tunnel revoked');
    expect(sendCommandToAgent).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => {
      expect(revokeViewerSession).toHaveBeenCalledTimes(2);
    });
    expect(sendCommandToAgent).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({
        type: 'tunnel_close',
        payload: { tunnelId: 'tunnel-1' },
      }),
    );
  });

  it('safety-detaches and retries when exact close ownership is unavailable', async () => {
    vi.useFakeTimers();
    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('revoked');
    const sharedLeases = {
      beginClose: vi.fn(async () => ({
        ok: false as const,
        reason: 'unavailable' as const,
      })),
      release: vi.fn(async () => true),
    };
    const ws = makeFakeWs();
    registerLiveConnection('tunnel-1', ws, sharedLeases);

    await expect(
      enforceTunnelRevocation('tunnel-1', ws as never),
    ).resolves.toBe(true);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Tunnel revoked');
    expect(revokeViewerSession).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(sharedLeases.beginClose).toHaveBeenCalledTimes(2);
  });

  it('does not let a foreign socket revoke or tear down the owned tunnel', async () => {
    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('revoked');
    const ownerWs = makeFakeWs();
    const foreignWs = makeFakeWs();
    registerLiveConnection('tunnel-1', ownerWs);

    const closed = await enforceTunnelRevocation('tunnel-1', foreignWs as never);

    expect(closed).toBe(false);
    expect(ownerWs.close).not.toHaveBeenCalled();
    expect(foreignWs.close).not.toHaveBeenCalled();
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(revokeViewerSession).not.toHaveBeenCalled();
  });

  it('closes 4003 and tears down when the DB predicate revokes (device offline)', async () => {
    // Redis flag clear, but revalidateTunnelSession returns not-ok.
    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('clear');
    setJoinRow({
      session: { userId: 'user-1', status: 'active', deviceId: 'dev-1', createdAt: new Date() },
      device: { id: 'dev-1', status: 'offline' },
    });
    const ws = makeFakeWs();
    registerLiveConnection('tunnel-1', ws);

    const closed = await enforceTunnelRevocation('tunnel-1', ws as never);

    expect(closed).toBe(true);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Access revoked');
    expect(sendCommandToAgent).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({ type: 'tunnel_close', payload: { tunnelId: 'tunnel-1' } }),
    );
    expect(revokeViewerSession).toHaveBeenCalledWith('tunnel-1');
  });

  it('closes 4003 and tears down when the DB predicate revokes (user inactive)', async () => {
    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('clear');
    setUserRow({ id: 'user-1', status: 'suspended' });
    const ws = makeFakeWs();
    registerLiveConnection('tunnel-1', ws);

    const closed = await enforceTunnelRevocation('tunnel-1', ws as never);

    expect(closed).toBe(true);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Access revoked');
    expect(revokeViewerSession).toHaveBeenCalledWith('tunnel-1');
  });

  it('closes the exact socket and leaves no relay after the owning partner is suspended', async () => {
    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('clear');
    setPartnerRow({ id: 'partner-1', status: 'suspended', deletedAt: null });
    const ws = makeFakeWs();
    registerLiveConnection('tunnel-1', ws);

    const closed = await enforceTunnelRevocation('tunnel-1', ws as never);

    expect(closed).toBe(true);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Access revoked');
    expect(sendCommandToAgent).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({ type: 'tunnel_close', payload: { tunnelId: 'tunnel-1' } }),
    );
    expect(revokeViewerSession).toHaveBeenCalledWith('tunnel-1');

    handleTunnelDataFromAgent('tunnel-1', new Uint8Array([1, 2, 3]));
    expect(ws.send).not.toHaveBeenCalled();
  });

  it('keeps a tunnel through a database outage shorter than the grace, counted from the last answer', async () => {
    vi.useFakeTimers();
    try {
      const ws = makeFakeWs();
      registerLiveConnection('tunnel-1', ws);
      vi.advanceTimersByTime(4 * 60_000);
      await expect(enforceTunnelRevocation('tunnel-1', ws as never)).resolves.toBe(false);

      setThrowOnJoin(true);
      vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('unavailable');
      vi.advanceTimersByTime(REMOTE_LIVE_CHECK_GRACE_MS - 1);
      await expect(enforceTunnelRevocation('tunnel-1', ws as never)).resolves.toBe(false);
      expect(ws.close).not.toHaveBeenCalled();

      // Back again, and the access is gone meanwhile: the first answer decides.
      setThrowOnJoin(false);
      setPartnerRow({ id: 'partner-1', status: 'suspended', deletedAt: null });
      await expect(enforceTunnelRevocation('tunnel-1', ws as never)).resolves.toBe(true);
      expect(ws.close).toHaveBeenCalledWith(4003, 'Access revoked');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a database that never answers cannot hide the end of the grace', async () => {
    vi.useFakeTimers();
    try {
      setPlainSelectOverride(() => new Promise(() => undefined) as never);
      const ws = makeFakeWs();
      registerLiveConnection('tunnel-1', ws);
      const early = enforceTunnelRevocation('tunnel-1', ws as never);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(early).resolves.toBe(false);

      vi.setSystemTime(Date.now() + REMOTE_LIVE_CHECK_GRACE_MS);
      const late = enforceTunnelRevocation('tunnel-1', ws as never);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(late).resolves.toBe(true);
      expect(ws.close).toHaveBeenCalledWith(4003, 'Access could not be verified');
    } finally {
      setPlainSelectOverride(null);
      vi.useRealTimers();
    }
  });

  it('FAILS CLOSED: closes 4003 when no lookup got an answer for the whole grace', async () => {
    vi.mocked(lookupViewerSessionRevocation).mockResolvedValue('clear');
    setThrowOnJoin(true);
    const ws = makeFakeWs();
    registerLiveConnection('tunnel-1', ws, undefined, new Date(Date.now() - REMOTE_LIVE_CHECK_GRACE_MS));

    const closed = await enforceTunnelRevocation('tunnel-1', ws as never);

    expect(closed).toBe(true);
    expect(ws.close).toHaveBeenCalledWith(4003, 'Access could not be verified');
    // Even on the fail-closed path the lifecycle teardown runs.
    expect(sendCommandToAgent).toHaveBeenCalledWith(
      'agent-1',
      expect.objectContaining({ type: 'tunnel_close', payload: { tunnelId: 'tunnel-1' } }),
    );
    expect(revokeViewerSession).toHaveBeenCalledWith('tunnel-1');
  });
});

describe('the agent of a tunnel moves (#13656 W3b)', () => {
  const live = (here: boolean) => registerLocalAgentSockets({ hasLiveSocket: () => here } as unknown as LocalAgentSockets);
  const stop = { id: 'tun-close-tunnel-1-1', type: 'tunnel_close', payload: { tunnelId: 'tunnel-1' } };
  beforeEach(() => {
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    live(true);
    __setTunnelConnectionForTest('tunnel-1', undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('tells the viewer at once, then ends the row and closes the tunnel on the agent wherever it is', async () => {
    const ws = makeFakeWs();
    const leases = testSharedLeases(Number.MAX_SAFE_INTEGER);
    registerLiveConnection('tunnel-1', ws, leases);
    endTunnelsOnAgentMove('another-agent');
    expect(ws.close).not.toHaveBeenCalled();
    endTunnelsOnAgentMove('agent-1');
    expect(JSON.parse(ws.send.mock.calls[0]![0])).toMatchObject({ type: 'error', code: 'AGENT_MOVED' });
    expect(ws.close).toHaveBeenCalledExactlyOnceWith(4043, 'agent_moved');
    endTunnelsOnAgentMove('agent-1');
    await vi.waitFor(() => expect(leases.release).toHaveBeenCalledTimes(1));
    expect(revokeViewerSession).toHaveBeenCalledExactlyOnceWith('tunnel-1');
    // Its repeats end once a newer generation holds the tunnel id (#14399 item 2).
    expect(deliverAgentStopUntilTaken).toHaveBeenCalledExactlyOnceWith('agent-1', stop, { kind: 'tunnel', sessionId: 'tunnel-1', generation: 1 });
    expect(sendCommandToAgent).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['binary', new Uint8Array([1, 2, 3])],
    ['text', JSON.stringify({ type: 'data', data: 'AQID' })],
  ])('a %s frame that meets the dead socket first gets the typed end too; a refused one, or with no slots, the answer of main', async (_kind, data) => {
    const relay = async () => {
      __setTunnelConnectionForTest('tunnel-1', undefined);
      const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
      const ws = makeFakeWs();
      await handlers.onOpen({}, ws as never);
      vi.mocked(sendCommandToAgent).mockReturnValueOnce(false);
      return { ws, handlers };
    };
    const moved = await relay();
    live(false);
    await moved.handlers.onMessage({ data } as never, moved.ws as never);
    expect(moved.ws.close.mock.calls).toEqual([[4043, 'agent_moved']]);

    live(true);
    const refused = await relay();
    await refused.handlers.onMessage({ data } as never, refused.ws as never);
    expect(refused.ws.close.mock.calls).toEqual([[4002, 'Agent offline']]);

    vi.stubEnv('BREEZE_API_SLOTS', '');
    const main = await relay();
    live(false);
    await main.handlers.onMessage({ data } as never, main.ws as never);
    expect(main.ws.close.mock.calls).toEqual([[4002, 'Agent offline']]);
  });

  it('data that cannot be sent ends its own tunnel only: the others wait for the agent', async () => {
    const quiet = makeFakeWs();
    registerLiveConnection('tunnel-2', quiet, testSharedLeases(Number.MAX_SAFE_INTEGER));
    const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
    const ws = makeFakeWs();
    await handlers.onOpen({}, ws as never);
    live(false);
    vi.mocked(sendCommandToAgent).mockReturnValueOnce(false);
    await handlers.onMessage({ data: new Uint8Array([1]) } as never, ws as never);
    expect(ws.close.mock.calls).toEqual([[4043, 'agent_moved']]);
    expect(quiet.close).not.toHaveBeenCalled();
    expect(holdsTunnels('agent-1')).toBe(true);
    expect(holdsTunnels('another-agent')).toBe(false);
    __setTunnelConnectionForTest('tunnel-2', undefined);
  });

  it.each(['onClose', 'onError'] as const)('a cleanup that fails never rejects out of %s: nobody awaits it', async (event) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const leases = testSharedLeases(Number.MAX_SAFE_INTEGER);
    const handlers = await captureTunnelHandlers(leases);
    const ws = makeFakeWs();
    await handlers.onOpen({}, ws as never);
    vi.mocked(leases.beginClose).mockRejectedValueOnce(new Error('store down'));
    endTunnelsOnAgentMove('agent-1');
    vi.mocked(captureException).mockClear();
    await expect(handlers[event]({} as never, ws as never)).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith('[TunnelWs] cleanup retained for retry', expect.objectContaining({ trigger: event === 'onClose' ? 'viewer_close' : 'socket_error' }));
    // It still reaches error tracking, as the unhandled rejection it was did (#14399 item 8).
    expect(captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'store down' }));
    error.mockRestore();
  });

  it('one failed cleanup that the move and both handlers share reaches error tracking once (#14399 item 4)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const leases = testSharedLeases(Number.MAX_SAFE_INTEGER);
    const handlers = await captureTunnelHandlers(leases);
    const ws = makeFakeWs();
    await handlers.onOpen({}, ws as never);
    vi.mocked(leases.beginClose).mockRejectedValueOnce(new Error('store down'));
    vi.mocked(captureException).mockClear();
    endTunnelsOnAgentMove('agent-1');
    await Promise.all([handlers.onClose({} as never, ws as never), handlers.onError({} as never, ws as never)]);
    expect(vi.mocked(captureException).mock.calls.filter(([err]) => (err as Error)?.message === 'store down')).toHaveLength(1);
    error.mockRestore();
  });

  it('a viewer is refused when the agent\'s socket here is not live', async () => {
    live(false);
    const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
    const ws = makeFakeWs();
    await handlers.onOpen({}, ws as never);
    expect(ws.close).toHaveBeenCalledExactlyOnceWith(4002, 'Agent offline');
  });

  it('with no slots the tunnel goes on through a reconnect of its agent, as on main', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', '');
    const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
    const ws = makeFakeWs();
    await handlers.onOpen({}, ws as never);
    ws.send.mockClear();
    endRemoteSessionsOnAgentMove('agent-1');
    expect(ws.close).not.toHaveBeenCalled();
    expect(ws.send).not.toHaveBeenCalled();
    await handlers.onMessage({ data: new Uint8Array([1]) } as never, ws as never);
    expect(sendCommandToAgent).toHaveBeenCalledExactlyOnceWith('agent-1', expect.objectContaining({ type: 'tunnel_data' }));
  });

  // #15024: the session history shows why the VNC part ended.
  it.each([['onClose', 'viewer_closed'], ['onError', 'connection_lost']] as const)('%s records %s as the reason of the end', async (event, endReason) => {
    const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
    const ws = makeFakeWs();
    await handlers.onOpen({}, ws as never);
    vi.mocked(db.update).mockClear();
    await handlers[event]({} as never, ws as never);
    const sets = vi.mocked(db.update).mock.results.flatMap((r) => (r.value as { set: { mock: { calls: unknown[][] } } }).set.mock.calls);
    expect(sets).toContainEqual([expect.objectContaining({ status: 'disconnected', endReason })]);
  });

  // #15021: the agent runs a command id once, so an id shared by two pieces of
  // one millisecond cut the second one out of the byte stream.
  it('gives every piece of tunnel data a command id of its own, binary and text', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
      const ws = makeFakeWs();
      await handlers.onOpen({}, ws as never);
      vi.mocked(sendCommandToAgent).mockClear();
      await handlers.onMessage({ data: new Uint8Array([1]) } as never, ws as never);
      await handlers.onMessage({ data: new Uint8Array([2]) } as never, ws as never);
      await handlers.onMessage({ data: JSON.stringify({ type: 'data', data: 'Aw==' }) } as never, ws as never);
      const sent = vi.mocked(sendCommandToAgent).mock.calls.map(([, cmd]) => cmd as unknown as { id: string; payload: { data: string } });
      expect(sent.map((cmd) => cmd.payload.data)).toEqual(['AQ==', 'Ag==', 'Aw==']);
      expect(new Set(sent.map((cmd) => cmd.id)).size).toBe(3);
      for (const { id } of sent) expect(id).toMatch(/^tun-data-/);
    } finally {
      now.mockRestore();
    }
  });

  it('with no slots a viewer that leaves closes its tunnel by the one direct send of main', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', '');
    const handlers = await captureTunnelHandlers(testSharedLeases(Number.MAX_SAFE_INTEGER));
    const ws = makeFakeWs();
    await handlers.onOpen({}, ws as never);
    await handlers.onClose({}, ws as never);
    expect(sendCommandToAgent).toHaveBeenCalledExactlyOnceWith('agent-1', stop);
    expect(deliverAgentStopUntilTaken).not.toHaveBeenCalled();
  });
});
