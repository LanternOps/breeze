import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';

const { whereMock, rereadRows, selectWhereMock, setMock } = vi.hoisted(() => ({
  setMock: vi.fn(),
  whereMock: vi.fn(() => ({ returning: vi.fn(async () => [{ id: 'x' }]) })),
  rereadRows: { value: [] as unknown[] },
  selectWhereMock: vi.fn(),
}));
vi.mock('../db', () => ({
  db: {
    update: vi.fn(() => ({ set: vi.fn((values: unknown) => { setMock(values); return { where: whereMock }; }) })),
    select: vi.fn(() => ({ from: vi.fn(() => ({ innerJoin: vi.fn(() => ({ where: vi.fn((cond: unknown) => {
      selectWhereMock(cond);
      return { limit: vi.fn(async () => rereadRows.value) };
    }) })) })) })),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
}));
vi.mock('../db/schema', () => ({ tunnelSessions: { id: 'ts.id', status: 'ts.status', errorMessage: 'ts.error' }, devices: {} }));
vi.mock('drizzle-orm', async (importActual) => {
  const actual = await importActual<typeof import('drizzle-orm')>();
  return {
    ...actual,
    eq: vi.fn((...a: unknown[]) => ({ op: 'eq', a })),
    inArray: vi.fn((...a: unknown[]) => ({ op: 'inArray', a })),
    and: vi.fn((...a: unknown[]) => ({ op: 'and', a })),
    or: vi.fn((...a: unknown[]) => ({ op: 'or', a })),
    isNull: vi.fn((...a: unknown[]) => ({ op: 'isNull', a })),
  };
});
vi.mock('./agentWs', () => ({ isAgentConnected: vi.fn(() => true) }));
const { sendCommandMock } = vi.hoisted(() => ({ sendCommandMock: vi.fn() }));
vi.mock('../services/agentCommandAwait', () => ({ sendCommandToAgentAwaitResult: sendCommandMock }));
const moved = vi.hoisted(() => ({ end: vi.fn(async () => undefined), note: vi.fn() }));
const { captureMock } = vi.hoisted(() => ({ captureMock: vi.fn() }));
vi.mock('../services/sentry', async (importActual) => ({
  ...(await importActual<typeof import('../services/sentry')>()), captureException: captureMock,
}));
vi.mock('./tunnelHttpSessions', () => ({ endMovedHttpTunnels: moved.end, noteHttpTunnelServed: moved.note }));
vi.mock('../services/agentPresence', () => ({ readAgentPresence: vi.fn(async () => null) }));
vi.mock('../services/remoteAccessPolicy', () => ({ checkRemoteAccess: vi.fn() }));
vi.mock('../services/remoteWsAuthorization', () => ({ authorizeRemoteSessionContinuation: vi.fn() }));
vi.mock('../services/tunnelAllowlist', () => ({ getActiveAllowlistPatterns: vi.fn(async () => []) }));

import {
  CONNECTABLE_TUNNEL_STATUSES,
  activateTunnelSessionOnExchange,
  HOST_COOKIE_AUDIENCE,
  collectForwardableHeaders,
  decodeUpstreamBody,
  deviceTargetOrigin,
  dispatchTunnelHttpRequest,
  runTunnelRequestGates,
  type ReachableTunnel,
  signTunnelCookie,
  verifyTunnelCookie,
  nextTunnelCookie,
  readTunnelCookie,
} from './tunnelHttpCore';

import { TUNNEL_TARGET_CODES } from './tunnelTargetFailure';
import { withSystemDbAccessContext } from '../db';
import { authorizeRemoteSessionContinuation } from '../services/remoteWsAuthorization';
import { PERMISSIONS } from '../services/permissions';
import { checkRemoteAccess } from '../services/remoteAccessPolicy';
import { isAgentConnected } from './agentWs';
import { agentReturnedHere, awaitAgentReturn } from '../services/agentReconnectGrace';
import { registerLocalAgentSockets, type LocalAgentSockets } from '../services/localAgentSockets';

const TUNNEL_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const OTHER_TUNNEL = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const USER_ID = 'uuuuuuuu-uuuu-4uuu-8uuu-uuuuuuuuuuuu';

describe('tunnelHttpCore', () => {
  it('decodes gzip, passes unknown encodings through untouched, and fails a bomb closed', async () => {
    const gz = await decodeUpstreamBody(gzipSync(Buffer.from('<p>hi</p>')), 'gzip');
    expect(gz).toEqual({ ok: true, body: Buffer.from('<p>hi</p>'), decoded: true });

    const raw = Buffer.from('opaque');
    expect(await decodeUpstreamBody(raw, 'gzip, zstd')).toEqual({ ok: true, body: raw, decoded: false });

    const bomb = gzipSync(Buffer.alloc(40 * 1024 * 1024));
    expect(await decodeUpstreamBody(bomb, 'gzip')).toEqual({ ok: false });
  });

  it('brackets IPv6 device hosts and keeps the explicit port', () => {
    expect(deviceTargetOrigin({ scheme: null, targetPort: 443, targetHost: 'fe80::1' })).toBe('https://[fe80::1]:443');
    expect(deviceTargetOrigin({ scheme: 'http', targetPort: 8080, targetHost: '192.168.1.5' })).toBe('http://192.168.1.5:8080');
  });

  it('never forwards Breeze credentials to the device', () => {
    expect(collectForwardableHeaders({ accept: 'text/html', cookie: 'a=b', authorization: 'Bearer x', 'x-api-key': 'k' }))
      .toEqual({ accept: ['text/html'] });
  });

  it('binds cookies to tunnel, audience and context', async () => {
    const pathCookie = await signTunnelCookie(USER_ID, TUNNEL_ID);
    expect(await verifyTunnelCookie(pathCookie, TUNNEL_ID)).toBe(USER_ID);
    expect(await verifyTunnelCookie(pathCookie, OTHER_TUNNEL)).toBeNull();
    // A path-mode cookie can never authenticate host mode, and vice versa.
    expect(await verifyTunnelCookie(pathCookie, TUNNEL_ID, { audience: HOST_COOKIE_AUDIENCE, context: 'frame' })).toBeNull();

    const frame = await signTunnelCookie(USER_ID, TUNNEL_ID, { audience: HOST_COOKIE_AUDIENCE, context: 'frame' });
    expect(await verifyTunnelCookie(frame, TUNNEL_ID, { audience: HOST_COOKIE_AUDIENCE, context: 'frame' })).toBe(USER_ID);
    expect(await verifyTunnelCookie(frame, TUNNEL_ID, { audience: HOST_COOKIE_AUDIENCE, context: 'tab' })).toBeNull();
    expect(await verifyTunnelCookie(frame, TUNNEL_ID)).toBeNull();
  });

  it('activation constrains the UPDATE to the id AND connectable statuses', async () => {
    await expect(activateTunnelSessionOnExchange(TUNNEL_ID, true)).resolves.toBe(true);
    const cond = (whereMock.mock.calls as unknown as unknown[][])[0]![0] as { op: string; a: Array<{ op: string; a: unknown[] }> };
    expect(cond.op).toBe('and');
    expect(cond.a).toContainEqual({ op: 'eq', a: ['ts.id', TUNNEL_ID] });
    expect(cond.a).toContainEqual({ op: 'inArray', a: ['ts.status', [...CONNECTABLE_TUNNEL_STATUSES]] });
    expect(Object.keys(setMock.mock.calls[0]![0] as object).sort()).toEqual(['startedAt', 'status']);
    // For the embedded frame the same write drops a target code (proved on PostgreSQL in the integration suite).
    await activateTunnelSessionOnExchange(TUNNEL_ID, false, { retry: true });
    expect(Object.keys(setMock.mock.calls[1]![0] as object).sort()).toEqual(['errorMessage', 'status']);
  });

  describe('dispatch re-reads the row status (replica-safe Close, amended 2026-10-12b item 4)', () => {
    const session = {
      agentId: 'agent-1', deviceId: 'dev-1', deviceStatus: 'online', deviceSiteId: null, targetHost: '192.168.1.50',
      targetPort: 80, scheme: 'http', skipTlsVerify: false, orgId: 'org-1', type: 'proxy', createdAt: new Date(),
      startedAt: null, lastActivityAt: null,
    } as ReachableTunnel;
    const request = { method: 'GET', path: '/', headers: {}, bodyB64: '' };
    const rowWithStatus = (status: string) => [{ session: { status }, device: {} }];

    it('refuses with 502 Tunnel closed, without contacting the agent, once the row is no longer connectable', async () => {
      sendCommandMock.mockClear();
      for (const rows of [rowWithStatus('disconnected'), rowWithStatus('failed'), []]) {
        rereadRows.value = rows;
        await expect(dispatchTunnelHttpRequest(TUNNEL_ID, session, request))
          .resolves.toEqual({ ok: false, status: 502, message: 'Tunnel closed', reason: 'tunnel_closed' });
      }
      expect(sendCommandMock).not.toHaveBeenCalled();
    });

    it('dispatches while the row is still connectable', async () => {
      sendCommandMock.mockReset();
      sendCommandMock.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ status: 200, headers: {}, bodyB64: '' }) });
      for (const status of CONNECTABLE_TUNNEL_STATUSES) {
        rereadRows.value = rowWithStatus(status);
        await expect(dispatchTunnelHttpRequest(TUNNEL_ID, session, request)).resolves.toMatchObject({ ok: true });
      }
      expect(sendCommandMock).toHaveBeenCalledTimes(CONNECTABLE_TUNNEL_STATUSES.length);
    });

    it('re-reads THIS tunnel’s row by primary key', async () => {
      selectWhereMock.mockClear();
      rereadRows.value = rowWithStatus('active');
      sendCommandMock.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ status: 200, headers: {}, bodyB64: '' }) });
      await dispatchTunnelHttpRequest(TUNNEL_ID, session, request);
      expect(selectWhereMock).toHaveBeenCalledWith({ op: 'eq', a: ['ts.id', TUNNEL_ID] });
    });
  });
});

describe('per-request live authority', () => {
  it('authorizes every proxied request through the shared tunnel continuation and stops on its denial', async () => {
    vi.mocked(authorizeRemoteSessionContinuation).mockResolvedValueOnce({
      ok: false, status: 403, reason: 'partner_trust_denied',
    });
    sendCommandMock.mockClear();
    selectWhereMock.mockClear();

    const result = await runTunnelRequestGates(TUNNEL_ID, USER_ID);

    expect(result).toMatchObject({ ok: false, status: 403, reason: 'live_authority' });
    expect(authorizeRemoteSessionContinuation).toHaveBeenCalledWith(
      { sessionId: TUNNEL_ID, sessionType: 'tunnel', userId: USER_ID },
      [PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE],
    );
    expect(selectWhereMock).not.toHaveBeenCalled();
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it.each([
    [503, 'device_offline', { ok: false, status: 502, message: 'Bridge agent offline', reason: 'agent_offline' }],
    [503, 'prompt_policy_unavailable', { ok: false, status: 503, message: 'Access denied', reason: 'live_authority' }],
  ] as const)('a denial with %i %s', async (status, reason, expected) => {
    vi.mocked(authorizeRemoteSessionContinuation).mockResolvedValueOnce({ ok: false, status, reason });
    expect(await runTunnelRequestGates(TUNNEL_ID, USER_ID)).toEqual(expected);
  });
});

describe('the agent of a proxied page moves (#13656 W3b)', () => {
  const live = (here: boolean) => registerLocalAgentSockets({ hasLiveSocket: () => here } as unknown as LocalAgentSockets);
  const row = (deviceStatus = 'online') => [{
    session: { userId: USER_ID, status: 'active', targetHost: '192.168.1.50', targetPort: 80, orgId: 'org-1', type: 'proxy', createdAt: new Date() },
    device: { id: 'dev-1', agentId: 'agent-1', status: deviceStatus, siteId: null },
  }];
  const gate = () => runTunnelRequestGates(TUNNEL_ID, USER_ID);
  const MOVED = { ok: false, status: 409, reason: 'agent_moved', message: expect.stringContaining('open it again from Breeze') };
  const request = { method: 'GET', path: '/', headers: {}, bodyB64: '' };
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    vi.mocked(authorizeRemoteSessionContinuation).mockResolvedValue({ ok: true } as never);
    vi.mocked(checkRemoteAccess).mockResolvedValue({ allowed: true } as never);
    vi.mocked(isAgentConnected).mockReturnValue(true);
    rereadRows.value = row();
    live(true);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(['online', 'offline'])('a request to the process it left is told so, and ends the row (device %s)', async (status) => {
    live(false);
    rereadRows.value = row(status);
    expect(await gate()).toEqual(MOVED);
    expect(moved.end).toHaveBeenCalledExactlyOnceWith([TUNNEL_ID]);
    expect(moved.note).not.toHaveBeenCalled();
  });

  it('a caller who may not have the tunnel learns nothing and ends nothing', async () => {
    live(false);
    vi.mocked(authorizeRemoteSessionContinuation).mockResolvedValueOnce({ ok: false, status: 403, reason: 'permission_denied' } as never);
    expect(await gate()).toMatchObject({ status: 403 });
    expect(await runTunnelRequestGates(TUNNEL_ID, 'someone-else')).toMatchObject({ status: 404 });
    expect(moved.end).not.toHaveBeenCalled();
  });

  it('a caller the policy now refuses gets the answer of main too, and ends nothing', async () => {
    live(false);
    vi.mocked(checkRemoteAccess).mockResolvedValue({ allowed: false, reason: 'off' } as never);
    expect(await gate()).toEqual({ ok: false, status: 502, message: 'Bridge agent offline', reason: 'agent_offline' });
    expect(moved.end).not.toHaveBeenCalled();
    live(true);
    expect(await gate()).toMatchObject({ status: 403, reason: 'policy' });
    expect(moved.note).not.toHaveBeenCalled();
  });

  it('while the agent may come back here, a request gets main\'s 502 and the tunnel waits, also after the gates', async () => {
    const passed = await gate();
    if (!passed.ok) throw new Error('the gates refused');
    live(false);
    awaitAgentReturn('agent-1', () => false, () => {});
    try {
      expect(await gate()).toEqual({ ok: false, status: 502, message: 'Bridge agent offline', reason: 'agent_offline' });
      sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'agent offline' });
      expect(await dispatchTunnelHttpRequest(TUNNEL_ID, passed.session, request)).toMatchObject({ status: 502, reason: 'agent_offline' });
      expect(moved.end).not.toHaveBeenCalled();
    } finally {
      agentReturnedHere('agent-1');
    }
  });

  it('once the row has ended for the move, its page is told so only when the user could still use it; else the answer of main', async () => {
    const inactive = { ok: false, status: 403, reason: 'session_inactive' } as never;
    const authorize = vi.mocked(authorizeRemoteSessionContinuation);
    authorize.mockResolvedValueOnce(inactive).mockResolvedValueOnce({ ok: true } as never);
    expect(await gate()).toEqual(MOVED);
    expect(authorize.mock.calls.map((call) => call.slice(1))).toEqual([
      [[PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE]],
      [[PERMISSIONS.REMOTE_ACCESS, PERMISSIONS.DEVICES_EXECUTE], 'ended-by-move'],
    ]);
    const main = { ok: false, status: 403, message: 'Access denied', reason: 'live_authority' };
    authorize.mockResolvedValueOnce(inactive).mockResolvedValueOnce({ ok: false, status: 403, reason: 'permission_denied' } as never);
    expect(await gate()).toEqual(main);
    vi.stubEnv('BREEZE_API_SLOTS', '');
    authorize.mockClear().mockResolvedValueOnce(inactive);
    expect(await gate()).toEqual(main);
    expect(authorize, 'no check more than main').toHaveBeenCalledTimes(1);
  });

  it('a served request is remembered, so that its tunnel ends with the agent\'s socket', async () => {
    expect(await gate()).toMatchObject({ ok: true });
    expect(moved.note).toHaveBeenCalledExactlyOnceWith('agent-1', TUNNEL_ID);
  });

  it('a move after the gates, or while the device is asked, is told as a move too', async () => {
    const passed = await gate();
    if (!passed.ok) throw new Error('the gates refused');
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'agent_moved' });
    expect(await dispatchTunnelHttpRequest(TUNNEL_ID, passed.session, request)).toEqual(MOVED);
    live(false);
    sendCommandMock.mockClear();
    expect(await dispatchTunnelHttpRequest(TUNNEL_ID, passed.session, request)).toEqual(MOVED);
    expect(moved.end).toHaveBeenCalledExactlyOnceWith([TUNNEL_ID]);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('with no slots, an agent error of those very words is an agent error, as on main', async () => {
    const passed = await gate();
    if (!passed.ok) throw new Error('the gates refused');
    vi.stubEnv('BREEZE_API_SLOTS', '');
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'agent_moved' });
    expect(await dispatchTunnelHttpRequest(TUNNEL_ID, passed.session, request)).toMatchObject({ status: 502, reason: 'agent_error' });
  });

  it('with no slots, an agent that is not connected is main\'s 502, and the tunnel waits for it', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', '');
    vi.mocked(isAgentConnected).mockReturnValue(false);
    expect(await gate()).toEqual({ ok: false, status: 502, message: 'Bridge agent offline', reason: 'agent_offline' });
    expect(moved.end).not.toHaveBeenCalled();
  });
});

describe('what the device did is kept for the first page only', () => {
  const session = {
    agentId: 'agent-1', deviceId: 'dev-1', deviceStatus: 'online', deviceSiteId: null, targetHost: '192.168.1.50',
    targetPort: 443, scheme: 'https', skipTlsVerify: false, orgId: 'org-1', type: 'proxy', createdAt: new Date(),
    startedAt: null, lastActivityAt: null,
  } as ReachableTunnel;
  const page = { method: 'GET', path: '/', headers: {}, bodyB64: '', firstPage: true };
  const refused = { status: 'failed', error: 'Get "https://192.168.1.50:443/": dial tcp 192.168.1.50:443: connect: connection refused' };
  const answered = { status: 'completed', stdout: JSON.stringify({ status: 500, headers: {}, bodyB64: '' }) };
  const storedReason = (errorMessage: string | null) => {
    rereadRows.value = [{ session: { status: 'active', errorMessage }, device: {} }];
  };
  const dispatch = (request: Parameters<typeof dispatchTunnelHttpRequest>[2] = page) =>
    dispatchTunnelHttpRequest(TUNNEL_ID, session, request);
  const written = () => (whereMock.mock.calls as unknown as Array<[unknown]>)[0]![0];

  beforeEach(() => {
    setMock.mockClear();
    whereMock.mockClear();
    captureMock.mockClear();
    sendCommandMock.mockReset();
    storedReason(null);
    vi.mocked(withSystemDbAccessContext).mockClear();
  });

  it('stores the code and leaves the status, over an empty value or another code, while the row is connectable', async () => {
    sendCommandMock.mockResolvedValueOnce(refused);
    await expect(dispatch()).resolves.toEqual({
      ok: false, status: 502, reason: 'target_refused', message: 'The device refused the connection. Nothing is listening on this port.',
    });
    expect(setMock.mock.calls).toEqual([[{ errorMessage: 'target_refused' }]]);
    expect(written()).toEqual({ op: 'and', a: [
      { op: 'eq', a: ['ts.id', TUNNEL_ID] },
      { op: 'inArray', a: ['ts.status', [...CONNECTABLE_TUNNEL_STATUSES]] },
      { op: 'or', a: [
        { op: 'isNull', a: ['ts.error'] },
        { op: 'inArray', a: ['ts.error', TUNNEL_TARGET_CODES.filter((code) => code !== 'target_refused')] },
      ] },
    ] });
    // The allowlist, the re-read and this write each have a system context.
    expect(withSystemDbAccessContext).toHaveBeenCalledTimes(3);
  });

  it('writes nothing for any request but the first page, or once nobody waits for the page', async () => {
    sendCommandMock.mockResolvedValue(refused);
    await dispatch({ ...page, firstPage: false });
    const gone = new AbortController();
    gone.abort();
    await dispatch({ ...page, signal: gone.signal });
    storedReason('target_refused');
    sendCommandMock.mockResolvedValue(answered);
    await dispatch({ ...page, firstPage: false });
    expect(setMock).not.toHaveBeenCalled();
  });

  it.each([
    ['timeout waiting for agent command result', 504, 'agent_timeout'],
    ['agent offline', 502, 'agent_offline'],
    ['agent command result unavailable', 502, 'agent_error'],
    ['boom', 502, 'agent_error'],
  ])('"%s" is about the agent: %i, and nothing is stored', async (error, status, reason) => {
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error });
    await expect(dispatch()).resolves.toMatchObject({ ok: false, status, reason });
    expect(setMock).not.toHaveBeenCalled();
  });

  it('an answer of any status clears a code, and only a code', async () => {
    // The row had none when it was read: another request may have stored one since.
    storedReason(null);
    sendCommandMock.mockResolvedValue(answered);
    await expect(dispatch()).resolves.toMatchObject({ ok: true });
    expect(setMock.mock.calls).toEqual([[{ errorMessage: null }]]);
    expect(written()).toEqual({ op: 'and', a: [
      { op: 'eq', a: ['ts.id', TUNNEL_ID] },
      { op: 'inArray', a: ['ts.status', [...CONNECTABLE_TUNNEL_STATUSES]] },
      { op: 'inArray', a: ['ts.error', [...TUNNEL_TARGET_CODES]] },
    ] });
  });

  it('a redirect is not the page yet: nothing is cleared; a 304 is an answer', async () => {
    const status = (code: number) => ({ status: 'completed', stdout: JSON.stringify({ status: code, headers: {}, bodyB64: '' }) });
    sendCommandMock.mockResolvedValueOnce(status(302));
    await dispatch();
    expect(setMock).not.toHaveBeenCalled();
    sendCommandMock.mockResolvedValueOnce(status(304));
    await dispatch();
    expect(setMock.mock.calls).toEqual([[{ errorMessage: null }]]);
  });

  it.each([
    'tls_cert_untrusted',
    'Get "https://192.168.1.50:443/": tls: failed to verify certificate: x509: certificate is not standards compliant',
  ])('an untrusted certificate still ends the session, for any request: %s', async (error) => {
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error });
    await expect(dispatch({ ...page, firstPage: false })).resolves.toMatchObject({ status: 502, reason: 'tls_cert_untrusted' });
    expect(setMock.mock.calls).toEqual([[{ status: 'failed', errorMessage: 'tls_cert_untrusted', endedAt: expect.any(Date) }]]);
  });

  it('the person gets the answer also when it could not be stored', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    whereMock.mockImplementationOnce(() => { throw new Error('update tunnel_sessions … 192.168.1.50'); });
    sendCommandMock.mockResolvedValueOnce(refused);
    await expect(dispatch()).resolves.toMatchObject({ reason: 'target_refused' });
    storedReason('target_refused');
    whereMock.mockImplementationOnce(() => { throw new Error('update tunnel_sessions … 192.168.1.50'); });
    sendCommandMock.mockResolvedValueOnce(answered);
    await expect(dispatch()).resolves.toMatchObject({ ok: true });
    expect(captureMock).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(quiet.mock.calls)).not.toContain('192.168.1.50');
    quiet.mockRestore();
  });
});

describe('the first-page claim of the tunnel cookie', () => {
  const now = () => Math.floor(Date.now() / 1000);
  it('is signed and read back; a cookie without it is not for a first page', async () => {
    await expect(readTunnelCookie(await signTunnelCookie('u-1', TUNNEL_ID, { first: true }), TUNNEL_ID))
      .resolves.toEqual({ userId: 'u-1', first: true, issuedAt: expect.any(Number) });
    await expect(readTunnelCookie(await signTunnelCookie('u-1', TUNNEL_ID), TUNNEL_ID)).resolves.toMatchObject({ first: false });
  });

  it.each([
    ['no claim: refreshed without one', { first: false, issuedAt: now() }, false, 200, { first: false }],
    ['the first page is answered: gone', { first: true, issuedAt: now() }, true, 200, { first: false }],
    ['an error page of the device is an answer', { first: true, issuedAt: now() }, true, 500, { first: false }],
    ['a 304 is an answer', { first: true, issuedAt: now() }, true, 304, { first: false }],
    ['the first page redirects: kept', { first: true, issuedAt: now() }, true, 302, { first: true }],
    // Not sent again, so that an answer that comes late cannot bring the claim back.
    ['another request, fresh cookie: left as it is', { first: true, issuedAt: now() }, false, 200, null],
    ['another request, cookie half used up: refreshed, kept', { first: true, issuedAt: now() - 151 }, false, 200, { first: true }],
  ])('%s', (_name, cookie, firstPage, status, expected) => {
    expect(nextTunnelCookie(cookie, { firstPage, status })).toEqual(expected);
  });
});
