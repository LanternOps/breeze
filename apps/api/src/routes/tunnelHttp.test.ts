import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';

// --- UUID constants ---
const TUNNEL_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER_ID = 'uuuuuuuu-uuuu-4uuu-8uuu-uuuuuuuuuuuu';
const AGENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

// --- DB join row (tunnelSessions ⋈ devices), driven by the setter below ---
let joinRow:
  | {
      session: {
        userId: string;
        status: string;
        orgId: string;
        type: string;
        targetHost: string;
        targetPort: number;
        scheme: string | null;
        skipTlsVerify: boolean;
        createdAt: Date;
        startedAt: Date | null;
        lastActivityAt: Date | null;
      };
      device: { id: string; siteId: string | null; status: string; agentId: string | null };
    }
  | undefined;

function setJoinRow(row: typeof joinRow) {
  joinRow = row;
}

function defaultJoinRow(
  over: Partial<{
    port: number;
    deviceStatus: string;
    ownerId: string;
    status: string;
    scheme: string | null;
    skipTlsVerify: boolean;
    createdAt: Date;
    startedAt: Date | null;
    lastActivityAt: Date | null;
  }> = {},
) {
  return {
    session: {
      userId: over.ownerId ?? USER_ID,
      status: over.status ?? 'active',
      orgId: ORG_ID,
      type: 'proxy',
      targetHost: '192.168.1.50',
      targetPort: over.port ?? 80,
      scheme: 'scheme' in over ? (over.scheme ?? null) : null,
      skipTlsVerify: over.skipTlsVerify ?? false,
      createdAt: over.createdAt ?? new Date(),
      startedAt: 'startedAt' in over ? (over.startedAt ?? null) : null,
      lastActivityAt: 'lastActivityAt' in over ? (over.lastActivityAt ?? null) : null,
    },
    device: { id: DEVICE_ID, siteId: SITE_ID, status: over.deviceStatus ?? 'online', agentId: AGENT_ID },
  };
}

// Captures the values passed to db.update(...).set(values) for assertion —
// last call (back-compat) and the full call list (for count/throttle tests).
let capturedSessionUpdate: Record<string, unknown> | null = null;
let capturedSessionUpdates: Record<string, unknown>[] = [];
let activationRows: Array<{ id: string }> = [{ id: TUNNEL_ID }];

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        innerJoin: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => (joinRow ? [joinRow] : [])),
          })),
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn((values: Record<string, unknown>) => {
        capturedSessionUpdate = values;
        capturedSessionUpdates.push(values);
        return {
          where: vi.fn(() => Object.assign(Promise.resolve(undefined), {
            returning: vi.fn(async () => activationRows),
          })),
        };
      }),
    })),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
}));

vi.mock('../db/schema', () => ({
  tunnelSessions: { id: 'tunnelSessions.id', deviceId: 'tunnelSessions.deviceId', status: 'tunnelSessions.status' },
  devices: { id: 'devices.id' },
}));

const { consumeWsTicketMock } = vi.hoisted(() => ({ consumeWsTicketMock: vi.fn() }));
vi.mock('../services/remoteSessionAuth', () => ({
  consumeWsTicket: consumeWsTicketMock,
}));

const { isAgentConnectedMock } = vi.hoisted(() => ({ isAgentConnectedMock: vi.fn(() => true) }));
const { agentSendMock } = vi.hoisted(() => ({ agentSendMock: vi.fn(() => true) }));
vi.mock('./agentWs', () => ({
  isAgentConnected: isAgentConnectedMock,
  sendCommandToAgent: agentSendMock,
}));

const { sendCommandMock } = vi.hoisted(() => ({ sendCommandMock: vi.fn() }));
vi.mock('../services/agentCommandAwait', async (importActual) => ({
  ...(await importActual<typeof import('../services/agentCommandAwait')>()),
  sendCommandToAgentAwaitResult: sendCommandMock,
}));

const { pathMetricMock, pathOversizeMetricMock } = vi.hoisted(() => ({ pathMetricMock: vi.fn(), pathOversizeMetricMock: vi.fn() }));
vi.mock('../services/tunnelHttpMetrics', () => ({
  recordTunnelHttpOutcome: pathMetricMock,
  recordTunnelRewriteOversize: pathOversizeMetricMock,
}));

const { checkRemoteAccessMock } = vi.hoisted(() => ({
  checkRemoteAccessMock: vi.fn(async () => ({ allowed: true })),
}));
vi.mock('../services/remoteAccessPolicy', () => ({
  checkRemoteAccess: checkRemoteAccessMock,
}));

const { authorizeContinuationMock } = vi.hoisted(() => ({
  authorizeContinuationMock: vi.fn(),
}));
vi.mock('../services/remoteWsAuthorization', () => ({
  authorizeRemoteSessionContinuation: authorizeContinuationMock,
}));

vi.mock('../services/clientIp', () => ({
  getTrustedClientIp: vi.fn(() => '203.0.113.7'),
  // requestTransport.ts (imported for the cross-site Origin check) reads this
  // transitively; the whole-module mock above previously exported only
  // getTrustedClientIp, so this was undefined and requestTransport's own call
  // threw before the check could produce its intended 403 (surfaced as a 500
  // in the cross-site tests below).
  trustsForwardedHeadersFrom: vi.fn(() => false),
}));

// getActiveAllowlistPatterns is replicated in-file in the route, which queries
// the (mocked) db; it resolves to [] given the join-only db mock above.
// Viewer presence (set by the owner's ProxyTunnelPage poll of GET /tunnels/:id)
// gates cookie-less path-token auth. Present by default; tests flip it off.
const { redisExistsMock } = vi.hoisted(() => ({ redisExistsMock: vi.fn(async () => 1) }));
vi.mock('../services/redis', () => ({
  getRedis: vi.fn(() => ({ exists: redisExistsMock })),
}));

vi.mock('../services/tunnelAllowlist', () => ({
  getActiveAllowlistPatterns: vi.fn(async () => ['192.168.1.0/24']),
}));

import {
  tunnelHttpRoutes,
  HTTP_TUNNEL_COOKIE_TTL_SECONDS,
  HTTP_TUNNEL_MAX_SESSION_HOURS,
  computeTunnelPathToken,
} from './tunnelHttp';
import { signTunnelCookie } from './tunnelHttpCore';
import { registerLocalAgentSockets, type LocalAgentSockets } from '../services/localAgentSockets';
import { getActiveAllowlistPatterns } from '../services/tunnelAllowlist';

function makeApp() {
  const app = new Hono();
  app.route('/api/v1/tunnel-http', tunnelHttpRoutes);
  return app;
}

const BASE = `/api/v1/tunnel-http/${TUNNEL_ID}`;
// Every `mintCookie()` call in this file consumes a ticket resolving to the
// same USER_ID, so the per-(tunnel,user) path token (see tunnelHttp.ts) is
// constant for the whole file — computed once here rather than re-derived
// from each redirect Location.
const TOKEN_BASE = `${BASE}/${computeTunnelPathToken(TUNNEL_ID, USER_ID)}`;

function okAgentResult(over: Partial<{ status: number; headers: Record<string, string[]>; bodyB64: string }> = {}) {
  return {
    status: 'completed',
    stdout: JSON.stringify({
      status: over.status ?? 200,
      headers: over.headers ?? { 'content-type': ['text/plain'] },
      bodyB64: over.bodyB64 ?? Buffer.from('hello').toString('base64'),
      truncated: false,
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedSessionUpdate = null;
  capturedSessionUpdates = [];
  activationRows = [{ id: TUNNEL_ID }];
  setJoinRow(defaultJoinRow());
  isAgentConnectedMock.mockReturnValue(true);
  checkRemoteAccessMock.mockResolvedValue({ allowed: true });
  authorizeContinuationMock.mockResolvedValue({
    ok: true,
    context: {
      sessionId: TUNNEL_ID,
      sessionType: 'tunnel',
      userId: USER_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      agentId: AGENT_ID,
      tunnelType: 'proxy',
    },
  });
  sendCommandMock.mockResolvedValue(okAgentResult());
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Helper: run the ticket flow and return the signed auth cookie value.
async function mintCookie(app: Hono, headers: Record<string, string> = {}): Promise<string> {
  consumeWsTicketMock.mockResolvedValueOnce({
    ok: true,
    sessionId: TUNNEL_ID,
    sessionType: 'tunnel-http',
    userId: USER_ID,
    expiresAt: Date.now() + 60_000,
  });
  const res = await app.request(`${BASE}/?__bzt=goodticket`, { headers });
  expect(res.status).toBe(302);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const m = setCookie.match(/(bz_tunnel_[^=]+=[^;]+)/);
  if (!m || !m[1]) throw new Error(`no auth cookie in: ${setCookie}`);
  return m[1];
}

it('fails closed before cookie mint or agent dispatch when live tunnel authority was revoked', async () => {
  const app = makeApp();
  authorizeContinuationMock.mockResolvedValueOnce({
    ok: false,
    status: 403,
    reason: 'permission_denied',
  });
  consumeWsTicketMock.mockResolvedValueOnce({
    ok: true,
    sessionId: TUNNEL_ID,
    sessionType: 'tunnel-http',
    userId: USER_ID,
    expiresAt: Date.now() + 60_000,
  });

  const response = await app.request(`${BASE}/?__bzt=goodticket`);

  expect(response.status).toBe(403);
  expect(response.headers.get('set-cookie')).toBeNull();
  expect(sendCommandMock).not.toHaveBeenCalled();
  expect(capturedSessionUpdates).toEqual([]);
});

describe('tunnelHttp auth: ticket + cookie', () => {
  it('returns 401 with no ticket and no cookie', async () => {
    const app = makeApp();
    const res = await app.request(`${BASE}/`);
    expect(res.status).toBe(401);
  });

  it('keeps a browser on the slot it came through: redirect, cookie and links carry the prefix the proxy removed (#13656 W3a2)', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-2');
    registerLocalAgentSockets({ hasLiveSocket: () => true } as unknown as LocalAgentSockets);
    try {
      const app = makeApp();
      const headers = { 'x-breeze-api-slot': 'api-2' };
      consumeWsTicketMock.mockResolvedValueOnce({ ok: true, sessionId: TUNNEL_ID, sessionType: 'tunnel-http', userId: USER_ID, expiresAt: Date.now() + 60_000 });
      const entered = await app.request(`${BASE}/?__bzt=goodticket`, { headers });
      expect(entered.headers.get('location')).toBe(`/i/api-2${TOKEN_BASE}/`);
      const cookie = entered.headers.get('set-cookie')!;
      expect(cookie).toContain(`Path=/i/api-2${TOKEN_BASE}/`);

      sendCommandMock.mockResolvedValueOnce(okAgentResult({
        headers: { 'content-type': ['text/html'], location: ['/next'], 'set-cookie': ['sid=1; Path=/'] },
        bodyB64: Buffer.from('<a href="/status">s</a>').toString('base64'),
      }));
      const page = await app.request(`${TOKEN_BASE}/a/b?q=1`, { headers: { ...headers, cookie: cookie.split(';')[0]! } });
      expect(page.status).toBe(200);
      expect(sendCommandMock.mock.calls.at(-1)![1].payload.path, 'the device sees its own path').toBe('/a/b?q=1');
      expect(await page.text()).toContain(`/i/api-2${TOKEN_BASE}/status`);
      expect(page.headers.get('location')).toBe(`/i/api-2${TOKEN_BASE}/next`);
      for (const set of page.headers.getSetCookie()) expect(set).toContain(`Path=/i/api-2${TOKEN_BASE}/`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('returns 401 for an invalid/expired ticket', async () => {
    consumeWsTicketMock.mockResolvedValueOnce({ ok: false, reason: 'not_found' });
    const app = makeApp();
    const res = await app.request(`${BASE}/?__bzt=bad`);
    expect(res.status).toBe(401);
  });

  it('returns 503, never 401, when the owner of the ticket cannot prove itself yet; a wrong owner stays 401', async () => {
    const app = makeApp();
    for (const [reason, status] of [
      ['owner_unavailable', 503], ['owner_mismatch', 401], ['generation_mismatch', 401], ['not_sole_instance', 401],
    ] as const) {
      consumeWsTicketMock.mockResolvedValueOnce({ ok: false, reason });
      expect((await app.request(`${BASE}/?__bzt=t`)).status, reason).toBe(status);
    }
  });

  it('returns 401 when ticket sessionType is not tunnel-http', async () => {
    consumeWsTicketMock.mockResolvedValueOnce({
      ok: true,
      sessionId: TUNNEL_ID,
      sessionType: 'tunnel',
      userId: USER_ID,
      expiresAt: Date.now() + 60_000,
    });
    const app = makeApp();
    const res = await app.request(`${BASE}/?__bzt=goodticket`);
    expect(res.status).toBe(401);
  });

  it('returns 401 when ticket sessionId does not match :tunnelId', async () => {
    consumeWsTicketMock.mockResolvedValueOnce({
      ok: true,
      sessionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      sessionType: 'tunnel-http',
      userId: USER_ID,
      expiresAt: Date.now() + 60_000,
    });
    const app = makeApp();
    const res = await app.request(`${BASE}/?__bzt=goodticket`);
    expect(res.status).toBe(401);
  });

  it('valid ticket -> 302 setting HttpOnly cookie, Location strips __bzt', async () => {
    consumeWsTicketMock.mockResolvedValueOnce({
      ok: true,
      sessionId: TUNNEL_ID,
      sessionType: 'tunnel-http',
      userId: USER_ID,
      expiresAt: Date.now() + 60_000,
    });
    const app = makeApp();
    const res = await app.request(`${BASE}/status?__bzt=goodticket&foo=bar`);
    expect(res.status).toBe(302);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`bz_tunnel_${TUNNEL_ID}=`);
    expect(setCookie.toLowerCase()).toContain('httponly');
    expect(setCookie.toLowerCase()).toContain('samesite=none');
    expect(setCookie.toLowerCase()).toContain('secure');
    // Cookie is scoped to the token-bearing path, not the bare tunnel root —
    // see the path-token doc comment in tunnelHttp.ts.
    expect(setCookie).toContain(`Path=${TOKEN_BASE}/`);
    const loc = res.headers.get('location') ?? '';
    expect(loc).not.toContain('__bzt');
    expect(loc).toContain('foo=bar');
    expect(loc).toContain('/status');
    // The redirect target carries the path token so every subsequent
    // request the browser makes (including this one) is automatically
    // covered.
    expect(loc.startsWith(`${TOKEN_BASE}/status`)).toBe(true);
  });

  it('redirect target and cookie path both carry the per-session path token, not the bare tunnel root', async () => {
    consumeWsTicketMock.mockResolvedValueOnce({
      ok: true,
      sessionId: TUNNEL_ID,
      sessionType: 'tunnel-http',
      userId: USER_ID,
      expiresAt: Date.now() + 60_000,
    });
    const app = makeApp();
    const res = await app.request(`${BASE}/?__bzt=goodticket`);
    expect(res.status).toBe(302);
    const loc = res.headers.get('location') ?? '';
    // A request to the bare tunnel root (no path token) is not treated as
    // authenticated by the cookie alone — see the "Origin:null" path-token
    // tests below.
    expect(loc).not.toBe(`${BASE}/`);
    expect(loc.startsWith(TOKEN_BASE)).toBe(true);
  });
});

describe('tunnelHttp dispatch (cookie-authed)', () => {
  it('dispatches http_request with target from session, scheme http on port 80', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/admin/page?x=1`, {
      method: 'GET',
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
    const [agentId, command] = sendCommandMock.mock.calls[0]!;
    expect(agentId).toBe(AGENT_ID);
    expect(command.type).toBe('http_request');
    expect(command.payload.targetHost).toBe('192.168.1.50');
    expect(command.payload.targetPort).toBe(80);
    expect(command.payload.scheme).toBe('http');
    expect(command.payload.method).toBe('GET');
    expect(command.payload.path).toBe('/admin/page?x=1');
    expect(command.payload.tunnelId).toBe(TUNNEL_ID);
    expect(Array.isArray(command.payload.allowlistRules)).toBe(true);
    expect(getActiveAllowlistPatterns).toHaveBeenCalledWith(ORG_ID, SITE_ID);
    // hop-by-hop + our own auth cookie must not be forwarded
    expect(JSON.stringify(command.payload.headers).toLowerCase()).not.toContain('bz_tunnel');
    expect(await res.text()).toBe('hello');
  });

  it('refuses a device parked in a holding org with 403 and sends nothing to the agent', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    checkRemoteAccessMock.mockResolvedValueOnce({
      allowed: false,
      code: 'DEVICE_PENDING_ASSIGNMENT',
      reason: 'This device is waiting to be assigned to an organization; remote access is unavailable until then',
    } as never);
    const res = await app.request(`${TOKEN_BASE}/admin/page`, { method: 'GET', headers: { cookie } });
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/waiting to be assigned/);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('derives https scheme for port 443', async () => {
    setJoinRow(defaultJoinRow({ port: 443 }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    setJoinRow(defaultJoinRow({ port: 443 }));
    await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    const [, command] = sendCommandMock.mock.calls.at(-1)!;
    expect(command.payload.scheme).toBe('https');
    expect(command.payload.targetPort).toBe(443);
  });

  it('returns 404 when session is not owned by the cookie user', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    setJoinRow(defaultJoinRow({ ownerId: 'someone-else' }));
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(404);
  });

  it('returns 502 when agent is not connected', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    isAgentConnectedMock.mockReturnValue(false);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(502);
  });

  it('returns 502 when device is offline', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    setJoinRow(defaultJoinRow({ deviceStatus: 'offline' }));
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(502);
  });

  it('returns 504 when the agent command times out', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'timeout waiting for agent command result' });
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(504);
  });

  it('returns 502 when the agent reports a generic failure', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'agent offline' });
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(502);
  });
});

describe('tunnelHttp response rewriting', () => {
  it('replaces the device CSP with a restrictive sandbox CSP and drops content-length', async () => {
    sendCommandMock.mockResolvedValue(
      okAgentResult({
        headers: {
          'content-type': ['text/plain'],
          'content-security-policy': ["default-src 'self'"],
          'content-length': ['5'],
          'x-frame-options': ['SAMEORIGIN'],
        },
      }),
    );
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    // The device's own CSP must not survive; we impose our own sandbox policy.
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).not.toContain("default-src 'self'");
    expect(csp).toContain('sandbox');
    expect(csp).toContain("frame-ancestors 'self'");
    expect(res.headers.get('x-frame-options')).toBeNull();
  });

  it('does not forward the user app cookies/authorization to the device, only device-prefixed cookies', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    // Browser sends: the proxy auth cookie, a leaked app cookie, and a device cookie.
    const res = await app.request(`${TOKEN_BASE}/`, {
      headers: {
        cookie: `${cookie}; breeze_refresh=SECRET; bzdev_session=devsid`,
        authorization: 'Bearer USER-API-TOKEN',
      },
    });
    expect(res.status).toBe(200);
    const [, command] = sendCommandMock.mock.calls.at(-1)!;
    const fwd = JSON.stringify(command.payload.headers);
    // App credentials must NOT reach the device.
    expect(fwd).not.toContain('breeze_refresh');
    expect(fwd).not.toContain('SECRET');
    expect(fwd.toLowerCase()).not.toContain('authorization');
    expect(fwd).not.toContain('USER-API-TOKEN');
    expect(fwd).not.toContain('bz_tunnel');
    // The device's own cookie round-trips, de-prefixed.
    expect(command.payload.headers.cookie?.[0]).toBe('session=devsid');
  });

  it('injects <base> tag into text/html responses', async () => {
    sendCommandMock.mockResolvedValue(
      okAgentResult({
        headers: { 'content-type': ['text/html'] },
        bodyB64: Buffer.from('<html><head><title>P</title><script src="/app.js"></script></head><body>x</body></html>').toString('base64'),
      }),
    );
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    const body = await res.text();
    expect(body).toContain(`<base href="${TOKEN_BASE}/">`);
    expect(body).toContain(`src="${TOKEN_BASE}/app.js"`);
    expect(body.match(/<script data-breeze-tunnel-rewrite>/g)).toHaveLength(1);
  });

  it('rewrites an absolute Location header to the proxy base', async () => {
    sendCommandMock.mockResolvedValue(
      okAgentResult({
        status: 302,
        headers: { location: ['http://192.168.1.50/foo'] },
        bodyB64: '',
      }),
    );
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie }, redirect: 'manual' });
    expect(res.headers.get('location')).toBe(`${TOKEN_BASE}/foo`);
  });

  it('rewrites a relative Location header to the proxy base', async () => {
    sendCommandMock.mockResolvedValue(
      okAgentResult({
        status: 302,
        headers: { location: ['/login'] },
        bodyB64: '',
      }),
    );
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie }, redirect: 'manual' });
    expect(res.headers.get('location')).toBe(`${TOKEN_BASE}/login`);
  });

  describe('a relative Location stays inside the proxy base', () => {
    async function locationFor(loc: string): Promise<string> {
      sendCommandMock.mockResolvedValueOnce(okAgentResult({ status: 302, headers: { location: [loc] }, bodyB64: '' }));
      const app = makeApp();
      const cookie = await mintCookie(app);
      const res = await app.request(`${TOKEN_BASE}/cgi/a/page`, { headers: { cookie }, redirect: 'manual' });
      expect(res.status).toBe(302);
      return res.headers.get('location') ?? '';
    }

    // Where a browser on the app's origin goes when it follows the value.
    const followed = (loc: string) => new URL(loc, 'https://app.example.test').pathname;

    it.each([
      '../../../../x',
      '/../../../../x',
      '../../../../../../api/v1/users',
      '%2e%2e/%2e%2e/%2e%2e/%2e%2e/x',
      '.%2E/.%2e/%2E./..%2f../x',
      '..\\..\\..\\..\\x',
    ])('keeps %s under the proxy base', async (loc) => {
      expect(followed(await locationFor(loc)).startsWith(`${TOKEN_BASE}/`)).toBe(true);
    });

    it.each([
      ['next.html', `${TOKEN_BASE}/next.html`],
      ['/login?r=1#top', `${TOKEN_BASE}/login?r=1#top`],
      ['?page=2', `${TOKEN_BASE}/?page=2`],
      ['http://192.168.1.50/admin/', `${TOKEN_BASE}/admin/`],
    ])('maps an ordinary redirect to %s into the proxy base', async (loc, expected) => {
      expect(await locationFor(loc)).toBe(expected);
    });

    it('keeps a dot segment that stays inside the device site working', async () => {
      expect(followed(await locationFor('cgi/../status.html'))).toBe(`${TOKEN_BASE}/status.html`);
    });
  });

  describe('a device Location with any scheme stays inside the proxy base', () => {
    // The URL the browser requested; it resolves the returned Location
    // against this.
    const REQUEST_URL = `http://localhost${TOKEN_BASE}/cgi/a/page`;

    async function locationFor(loc: string): Promise<string | null> {
      sendCommandMock.mockResolvedValueOnce(okAgentResult({ status: 302, headers: { location: [loc] }, bodyB64: '' }));
      const app = makeApp();
      const cookie = await mintCookie(app);
      const res = await app.request(REQUEST_URL, { headers: { cookie }, redirect: 'manual' });
      expect(res.status).toBe(302);
      return res.headers.get('location');
    }

    // What a browser loads when it follows the returned header.
    function resolved(header: string | null): URL {
      if (header === null) throw new Error('no Location header');
      return new URL(header, REQUEST_URL);
    }

    function expectInsideBase(header: string | null): void {
      const u = resolved(header);
      expect(u.origin).toBe(new URL(REQUEST_URL).origin);
      expect(u.pathname.startsWith(`${TOKEN_BASE}/`), u.href).toBe(true);
    }

    const DEEP = '../'.repeat(6);

    it.each([
      // A scheme other than http or https, with a relative path after it.
      `javascript:${DEEP}api/v1/users`,
      `foo:${DEEP}x`,
      'c:..\\..\\..\\..\\..\\x',
      'x:%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/x',
      'file:../../../../x',
      'blob:../../../../x',
      'data:../../../../x',
      'ws://192.168.1.50/../../x',
      'wss:../../../../x',
      // Mixed-case schemes.
      `JaVaScRiPt:${DEEP}api/v1/users`,
      `FOO:${DEEP}x`,
      `HTTP://other.example/${DEEP}x`,
      `hTtPs:${DEEP}x`,
      // A tab or line break in or after the scheme (a browser removes them).
      `javascript:\t${DEEP}x`,
      `java\tscript:${DEEP}x`,
      `foo:\r\n${DEEP}x`,
      `jav\nascript:${DEEP}x`,
      `foo\r:${DEEP}x`,
      // Leading spaces and control characters (a browser removes them).
      `   javascript:${DEEP}x`,
      `\u0000\u0001\u001f javascript:${DEEP}x`,
      `\u0001foo:${DEEP}x`,
      ` \t${DEEP}x`,
      `\u0000/${DEEP}x`,
      // Another host, written several ways.
      '//other.example/x',
      `//other.example/${DEEP}x`,
      '/\\other.example/x',
      '\\\\other.example\\x',
      '\\/other.example/x',
      'https://other.example/x?y=1#z',
      'http://other.example:8080/x',
      'http:../../../../x',
      'https:../../../../x',
      'http:\\\\other.example\\x',
    ])('keeps %j under the proxy base', async (loc) => {
      expectInsideBase(await locationFor(loc));
    });

    it.each([
      ['a long climb', `${'../'.repeat(20000)}x`],
      ['a long climb after a scheme', `javascript:${'../'.repeat(20000)}x`],
      ['a long encoded climb after a scheme', `x:${'%2e%2e/'.repeat(5000)}x`],
      ['a long path', `/${'a'.repeat(100000)}`],
    ])('keeps %s under the proxy base', async (_label, loc) => {
      expectInsideBase(await locationFor(loc));
    });

    it.each([
      'javascript:alert(1)',
      `javascript:${DEEP}api/v1/users`,
      'foo:bar',
      'data:text/html,<b>hi</b>',
      'mailto:admin@device.example',
      'about:blank',
      'file:///etc/passwd',
      'ws://192.168.1.50/live',
      `JaVaScRiPt:${DEEP}x`,
      `java\tscript:${DEEP}x`,
      `\u0001foo:${DEEP}x`,
    ])('sends %j, a scheme other than http or https, to the proxy base itself', async (loc) => {
      expect(await locationFor(loc)).toBe(`${TOKEN_BASE}/`);
    });

    it.each([
      ['../next.html', `${TOKEN_BASE}/next.html`],
      ['/status/', `${TOKEN_BASE}/status/`],
      ['http://192.168.1.50/admin/', `${TOKEN_BASE}/admin/`],
      ['https://192.168.1.50/admin/?tab=2#net', `${TOKEN_BASE}/admin/?tab=2#net`],
      ['?q=1', `${TOKEN_BASE}/?q=1`],
      ['#top', `${TOKEN_BASE}/#top`],
    ])('still maps the ordinary redirect %j into the proxy base', async (loc, expected) => {
      const header = await locationFor(loc);
      expect(header).toBe(expected);
      expectInsideBase(header);
    });

    it('sends no Location for an empty device value', async () => {
      expect(await locationFor('')).toBeNull();
    });
  });

  it('namespaces + path-scopes the device Set-Cookie so it round-trips without colliding with app cookies', async () => {
    sendCommandMock.mockResolvedValue(
      okAgentResult({
        headers: { 'content-type': ['text/plain'], 'set-cookie': ['sid=abc; Path=/; HttpOnly'] },
      }),
    );
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    const sc = res.headers.get('set-cookie') ?? '';
    expect(sc).toContain('bzdev_sid=abc');
    expect(sc).toContain(`Path=/api/v1/tunnel-http/${TUNNEL_ID}/`);
  });
});

describe('tunnelHttp TLS + skipTlsVerify (#1916)', () => {
  it('maps a tls_cert_untrusted agent result to session-failed + 502', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'tls_cert_untrusted' });
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('Untrusted');
    expect(capturedSessionUpdate).toMatchObject({
      status: 'failed',
      errorMessage: 'tls_cert_untrusted',
    });
    // endedAt must be a Date (not null/undefined)
    expect(capturedSessionUpdate?.endedAt).toBeInstanceOf(Date);
  });

  it('forwards session.scheme and skipTlsVerify in the http_request payload', async () => {
    setJoinRow(defaultJoinRow({ scheme: 'https', skipTlsVerify: true }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    setJoinRow(defaultJoinRow({ scheme: 'https', skipTlsVerify: true }));
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const [, command] = sendCommandMock.mock.calls.at(-1)!;
    expect(command.payload.scheme).toBe('https');
    expect(command.payload.skipTlsVerify).toBe(true);
  });

  it('falls back to port-based scheme when session.scheme is null', async () => {
    setJoinRow(defaultJoinRow({ port: 443, scheme: null }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    setJoinRow(defaultJoinRow({ port: 443, scheme: null }));
    await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    const [, command] = sendCommandMock.mock.calls.at(-1)!;
    expect(command.payload.scheme).toBe('https');
  });
});

describe('tunnelHttp session lifetime (#3199 Task 2)', () => {
  it('includes a refreshed cookie with fresh Max-Age on a successful authenticated proxied response', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie, 'sec-fetch-dest': 'iframe' } });
    expect(res.status).toBe(200);
    const setCookieHeader = res.headers.get('set-cookie') ?? '';
    expect(setCookieHeader).toContain(`bz_tunnel_${TUNNEL_ID}=`);
    expect(setCookieHeader).toContain(`Max-Age=${HTTP_TUNNEL_COOKIE_TTL_SECONDS}`);
    expect(setCookieHeader.toLowerCase()).toContain('httponly');
    expect(setCookieHeader.toLowerCase()).toContain('samesite=none');
    expect(setCookieHeader.toLowerCase()).toContain('secure');
    expect(setCookieHeader).toContain(`Path=/api/v1/tunnel-http/${TUNNEL_ID}/`);
  });

  it('401s when the cookie has expired (regression)', async () => {
    vi.useFakeTimers();
    try {
      const app = makeApp();
      const cookie = await mintCookie(app);
      vi.setSystemTime(Date.now() + (HTTP_TUNNEL_COOKIE_TTL_SECONDS + 5) * 1000);
      const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
      expect(res.status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks a past-cap tunnel row terminal and returns 410 before contacting the agent', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    capturedSessionUpdates = []; // drop the mint's own status:'active' write
    const pastCapCreatedAt = new Date(Date.now() - (HTTP_TUNNEL_MAX_SESSION_HOURS * 60 * 60 * 1000 + 60_000));
    setJoinRow(defaultJoinRow({ createdAt: pastCapCreatedAt }));

    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });

    expect(res.status).toBe(410);
    expect(sendCommandMock).not.toHaveBeenCalled();
    expect(capturedSessionUpdate).toMatchObject({
      status: 'disconnected',
      errorMessage: 'session_expired',
    });
    expect(capturedSessionUpdate?.endedAt).toBeInstanceOf(Date);
  });

  it('sets status active with startedAt at ticket exchange, and does not reset startedAt on re-mint', async () => {
    const app = makeApp();

    consumeWsTicketMock.mockResolvedValueOnce({
      ok: true,
      sessionId: TUNNEL_ID,
      sessionType: 'tunnel-http',
      userId: USER_ID,
      expiresAt: Date.now() + 60_000,
    });
    const res1 = await app.request(`${BASE}/?__bzt=goodticket1`);
    expect(res1.status).toBe(302);
    expect(capturedSessionUpdate).toMatchObject({ status: 'active' });
    expect(capturedSessionUpdate?.startedAt).toBeInstanceOf(Date);
    const firstStartedAt = capturedSessionUpdate!.startedAt as Date;

    // Simulate the DB now reflecting the persisted startedAt (idle-resume re-mint).
    setJoinRow(defaultJoinRow({ startedAt: firstStartedAt }));
    consumeWsTicketMock.mockResolvedValueOnce({
      ok: true,
      sessionId: TUNNEL_ID,
      sessionType: 'tunnel-http',
      userId: USER_ID,
      expiresAt: Date.now() + 60_000,
    });
    const res2 = await app.request(`${BASE}/?__bzt=goodticket2`);
    expect(res2.status).toBe(302);
    expect(capturedSessionUpdate).toMatchObject({ status: 'active' });
    expect(capturedSessionUpdate).not.toHaveProperty('startedAt');
  });

  it('throttles the lastActivityAt bump — two requests within 30s write once', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    capturedSessionUpdates = []; // drop the mint's own status:'active' write
    setJoinRow(defaultJoinRow({ lastActivityAt: null }));

    const res1 = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res1.status).toBe(200);
    const bumpsAfterFirst = capturedSessionUpdates.filter((u) => 'lastActivityAt' in u);
    expect(bumpsAfterFirst).toHaveLength(1);
    const bumpedAt = bumpsAfterFirst[0]!.lastActivityAt as Date;

    // Simulate the DB now reflecting the just-persisted lastActivityAt (<30s old).
    setJoinRow(defaultJoinRow({ lastActivityAt: bumpedAt }));
    const res2 = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res2.status).toBe(200);
    const bumpsAfterSecond = capturedSessionUpdates.filter((u) => 'lastActivityAt' in u);
    expect(bumpsAfterSecond).toHaveLength(1); // still just the one from before
  });

  it('does not bump lastActivityAt or refresh the cookie when a gate rejects the request', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    capturedSessionUpdates = []; // drop the mint's own status:'active' write
    setJoinRow(defaultJoinRow({ deviceStatus: 'offline', lastActivityAt: null }));

    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });

    expect(res.status).toBe(502);
    expect(capturedSessionUpdates).toHaveLength(0);
    expect(res.headers.get('set-cookie')).toBeFalsy();
  });
});

it('rewrites CSS responses using the session target and proxy base', async () => {
  sendCommandMock.mockResolvedValue(okAgentResult({
    headers: { 'content-type': ['text/css; charset=utf-8'] },
    bodyB64: Buffer.from('@import "/theme.css"; a{background:url(http://192.168.1.50/image.png)}').toString('base64'),
  }));
  const app = makeApp();
  const cookie = await mintCookie(app);
  const res = await app.request(`${TOKEN_BASE}/style.css`, { headers: { cookie } });
  expect(await res.text()).toBe(`@import "${TOKEN_BASE}/theme.css"; a{background:url(${TOKEN_BASE}/image.png)}`);
});


it('does not forward browser compression negotiation to the agent', async () => {
  const app = makeApp();
  const cookie = await mintCookie(app);
  await app.request(`${TOKEN_BASE}/`, { headers: { cookie, 'accept-encoding': 'gzip, deflate, br' } });
  const [, command] = sendCommandMock.mock.calls.at(-1)!;
  expect(command.payload.headers).not.toHaveProperty('accept-encoding');
});

const upstreamEncodings = [
  ['gzip', gzipSync],
  ['deflate', deflateSync],
  ['br', brotliCompressSync],
  ['GZip, br', (body: Buffer) => brotliCompressSync(gzipSync(body))],
  ['identity', (body: Buffer) => body],
] as const;

it.each(upstreamEncodings)('decodes %s HTML before rewriting and fixes response headers', async (encoding, compress) => {
  const compressed = compress(Buffer.from('<html><head><title>Prínter</title></head><body><img src="/logo.png"></body></html>'));
  sendCommandMock.mockResolvedValue(okAgentResult({
    headers: { 'Content-Type': ['text/html'], 'Content-Encoding': [encoding], 'Content-Length': [String(compressed.length)] },
    bodyB64: compressed.toString('base64'),
  }));
  const app = makeApp();
  const cookie = await mintCookie(app);
  const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
  const body = await res.text();
  expect(res.status).toBe(200);
  expect(body).toContain('<title>Prínter</title>');
  expect(body).toContain(`src="${TOKEN_BASE}/logo.png"`);
  expect(body.match(/<script data-breeze-tunnel-rewrite>/g)).toHaveLength(1);
  expect(res.headers.get('content-encoding')).toBeNull();
  expect(res.headers.get('content-length')).toBe(String(Buffer.byteLength(body)));
});

it('decodes compressed CSS before rewriting', async () => {
  const compressed = gzipSync(Buffer.from('a{background:url(/logo.png)}'));
  sendCommandMock.mockResolvedValue(okAgentResult({
    headers: { 'content-type': ['text/css'], 'content-encoding': ['gzip'] },
    bodyB64: compressed.toString('base64'),
  }));
  const app = makeApp();
  const cookie = await mintCookie(app);
  const res = await app.request(`${TOKEN_BASE}/style.css`, { headers: { cookie } });
  const body = await res.text();
  expect(body).toBe(`a{background:url(${TOKEN_BASE}/logo.png)}`);
  expect(res.headers.get('content-encoding')).toBeNull();
  expect(res.headers.get('content-length')).toBe(String(Buffer.byteLength(body)));
});

it.each(['unknown', 'unknown, gzip'])('passes %s encoding through byte-identically without injecting a shim', async (encoding) => {
  const original = Buffer.concat([Buffer.from([0xff, 0x00, 0x80]), Buffer.from('<head></head><img src="/logo.png">')]);
  const body = encoding.includes('gzip') ? gzipSync(original) : original;
  sendCommandMock.mockResolvedValue(okAgentResult({
    headers: { 'content-type': ['text/html'], 'content-encoding': [encoding] },
    bodyB64: body.toString('base64'),
  }));
  const app = makeApp();
  const cookie = await mintCookie(app);
  const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
  const received = Buffer.from(await res.arrayBuffer());
  expect(res.status).toBe(200);
  expect(received).toEqual(body);
  expect(received.toString()).not.toContain('data-breeze-tunnel-rewrite');
  expect(res.headers.get('content-encoding')).toBe(encoding);
});

describe('tunnelHttp rewrite size bound', () => {
  const page = '<html><head></head><body><img src="/logo.png"></body></html>';
  const oversized = Buffer.from(page + ' '.repeat(70 * 1024));

  beforeEach(() => {
    vi.stubEnv('TUNNEL_REWRITE_MAX_BYTES', String(64 * 1024));
    pathOversizeMetricMock.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('passes an oversized HTML body through with its original bytes and encoding, and says why', async () => {
    const compressed = gzipSync(oversized);
    sendCommandMock.mockResolvedValue(okAgentResult({
      headers: { 'content-type': ['text/html'], 'content-encoding': ['gzip'], 'x-breeze-tunnel-rewrite': ['device'] },
      bodyB64: compressed.toString('base64'),
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(compressed);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('x-breeze-tunnel-rewrite')).toBe('skipped; reason=size');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(pathOversizeMetricMock).toHaveBeenCalledWith('path', 'passthrough');
    expect(warn.mock.calls.some((args) => String(args[0]).includes('[tunnel-http] body not rewritten'))).toBe(true);
    warn.mockRestore();
  });

  it('refuses an oversized CSS body with 502 when configured to', async () => {
    vi.stubEnv('TUNNEL_REWRITE_OVERSIZE', 'refuse');
    sendCommandMock.mockResolvedValue(okAgentResult({
      headers: { 'content-type': ['text/css'] },
      bodyB64: Buffer.from('a{background:url(/x.png)}' + ' '.repeat(70 * 1024)).toString('base64'),
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/style.css`, { headers: { cookie } });
    expect(res.status).toBe(502);
    expect(await res.text()).toMatch(/too large for the network proxy to rewrite/);
    expect(res.headers.get('x-breeze-tunnel-rewrite')).toBe('refused; reason=size');
    expect(pathOversizeMetricMock).toHaveBeenCalledWith('path', 'refuse');
    expect(pathMetricMock).toHaveBeenCalledWith('path', 'dispatch_failed');
    warn.mockRestore();
  });

  it('still rewrites a body under the bound and drops a device-sent status header', async () => {
    sendCommandMock.mockResolvedValue(okAgentResult({
      headers: { 'content-type': ['text/html'], 'x-breeze-tunnel-rewrite': ['device'] },
      bodyB64: Buffer.from(page).toString('base64'),
    }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(await res.text()).toContain(`src="${TOKEN_BASE}/logo.png"`);
    expect(res.headers.get('x-breeze-tunnel-rewrite')).toBeNull();
    expect(pathOversizeMetricMock).not.toHaveBeenCalled();
  });
});

// -------------------------------------------------------------------------
// Response size bound on decompression (compression-bomb guard).
// -------------------------------------------------------------------------
describe('tunnelHttp decompression bound', () => {
  it('returns 502 instead of decoding past the output-size ceiling', async () => {
    // A few KB of gzip-of-zeros expands to tens of MB — cheap to produce,
    // and the point of the bound is exactly that decoding it must fail fast
    // rather than actually allocate the decoded size.
    const bomb = gzipSync(Buffer.alloc(40 * 1024 * 1024)); // decodes to 40 MiB
    sendCommandMock.mockResolvedValue(okAgentResult({
      headers: { 'content-type': ['text/html'], 'content-encoding': ['gzip'] },
      bodyB64: bomb.toString('base64'),
    }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(502);
  });

  it('still rejects genuinely malformed upstream encoding with 502', async () => {
    sendCommandMock.mockResolvedValue(okAgentResult({
      headers: { 'content-type': ['text/html'], 'content-encoding': ['gzip'] },
      bodyB64: Buffer.from('not actually gzip').toString('base64'),
    }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(502);
  });
});

// -------------------------------------------------------------------------
// Cross-site request admission on state-changing methods, and the per-
// request path token that closes the residual Origin:null gap a pure
// Origin check leaves open (a same-shaped sandboxed iframe/`srcdoc` form
// POST also presents Origin:null, indistinguishable from this route's own
// legitimate sandboxed subresource traffic by Origin alone).
// -------------------------------------------------------------------------
describe('tunnelHttp cross-site request admission', () => {
  it('refuses a cross-site POST carrying a real foreign Origin', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/submit`, {
      method: 'POST',
      headers: { cookie, origin: 'https://other-origin.example' },
      body: 'x=1',
    });
    expect(res.status).toBe(403);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('refuses a cross-site PUT carrying a real foreign Origin', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/submit`, {
      method: 'PUT',
      headers: { cookie, origin: 'https://other-origin.example' },
      body: 'x=1',
    });
    expect(res.status).toBe(403);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('allows a same-site POST with no Origin header (the common legitimate case)', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/submit`, {
      method: 'POST',
      headers: { cookie },
      body: 'x=1',
    });
    expect(res.status).toBe(200);
  });

  it('allows a POST with Origin:null (the sandboxed document\'s own opaque-origin traffic) IF it also carries the correct path token', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/submit`, {
      method: 'POST',
      headers: { cookie, origin: 'null' },
      body: 'x=1',
    });
    expect(res.status).toBe(200);
  });

  it('allows a cross-site GET (read-only, exempt by method)', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, {
      headers: { cookie, origin: 'https://other-origin.example' },
    });
    expect(res.status).toBe(200);
  });

  it('refuses an Origin:null POST to a tunnel id with the correct cookie but a wrong/absent path token', async () => {
    // A sandboxed-iframe/srcdoc form POST looks the same as legitimate
    // traffic to the Origin check: same method, same Origin:null, same cookie
    // behavior (SameSite=None sends it cross-site too). The per-(tunnel,user)
    // path token is only delivered to the browser that completed the ticket
    // exchange, via the redirect Location and every rewritten in-document
    // URL. A request without the right token (128 bits) is refused here.
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${BASE}/wrong-token-segment/submit`, {
      method: 'POST',
      headers: { cookie, origin: 'null' },
      body: 'x=1',
    });
    expect(res.status).toBe(404);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('refuses cookie-authenticated traffic at the bare tunnel root (no path token segment at all)', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(404);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });
});

describe('tunnelHttp error responses carry protective headers', () => {
  // The global app-wide CSP/X-Frame-Options middleware is exempted for the
  // whole tunnel-http path prefix (see index.ts), because this route's own
  // sandboxed CSP must win on the successful proxied-content response. That
  // exemption must not leave the route's *error* responses (401/403/404/etc)
  // with no framing protection at all — every response this route returns
  // needs to carry at least a restrictive frame-ancestors, not only the 200
  // path where PROXY_RESPONSE_CSP is set explicitly.
  it('sets a restrictive content-security-policy on a 401 (no ticket, no cookie)', async () => {
    const app = makeApp();
    const res = await app.request(`${BASE}/`);
    expect(res.status).toBe(401);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'self'");
  });

  it('sets a restrictive content-security-policy on a 403 (cross-site denial)', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, {
      method: 'POST',
      headers: { cookie, origin: 'https://other-origin.example' },
    });
    expect(res.status).toBe(403);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'self'");
  });

  it('sets a restrictive content-security-policy on a 404 (bare tunnel root, no path token)', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(404);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'self'");
  });
});

describe('tunnelHttp path-token auth (no cookie — opaque-origin subresources)', () => {
  // Firefox does not attach the SameSite=None tunnel cookie to subresource
  // requests issued from the sandboxed (opaque-origin) proxied document, so a
  // device page's own CSS/JS arrives cookie-less. The per-(tunnel,user) path
  // token alone must authenticate it, bounded by the same idle window the
  // sliding cookie enforces.
  const recent = () => new Date(Date.now() - 10_000);

  it('serves a cookie-less request carrying the owner\'s path token on a recently active session', async () => {
    setJoinRow(defaultJoinRow({ lastActivityAt: recent() }));
    const app = makeApp();
    const res = await app.request(`${TOKEN_BASE}/static/js/login.js`);
    expect(res.status).toBe(200);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
    expect(sendCommandMock.mock.calls[0]![1].payload.path).toBe('/static/js/login.js');
  });

  it('falls back to startedAt when the session has no lastActivityAt yet', async () => {
    setJoinRow(defaultJoinRow({ startedAt: recent(), lastActivityAt: null }));
    const app = makeApp();
    const res = await app.request(`${TOKEN_BASE}/`);
    expect(res.status).toBe(200);
  });

  it('accepts a cookie-less Origin:null POST with the path token (sandboxed form submit)', async () => {
    setJoinRow(defaultJoinRow({ lastActivityAt: recent() }));
    const app = makeApp();
    const res = await app.request(`${TOKEN_BASE}/login`, {
      method: 'POST',
      headers: { origin: 'null' },
      body: 'x=1',
    });
    expect(res.status).toBe(200);
  });

  it('401s a cookie-less request once the session has been idle past the cookie TTL', async () => {
    setJoinRow(defaultJoinRow({
      startedAt: new Date(Date.now() - 3_600_000),
      lastActivityAt: new Date(Date.now() - (HTTP_TUNNEL_COOKIE_TTL_SECONDS + 5) * 1000),
    }));
    const app = makeApp();
    const res = await app.request(`${TOKEN_BASE}/`);
    expect(res.status).toBe(401);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('401s a cookie-less request on a session that was never started', async () => {
    setJoinRow(defaultJoinRow({ startedAt: null, lastActivityAt: null }));
    const app = makeApp();
    const res = await app.request(`${TOKEN_BASE}/`);
    expect(res.status).toBe(401);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('401s a cookie-less request with a wrong path token', async () => {
    setJoinRow(defaultJoinRow({ lastActivityAt: recent() }));
    const app = makeApp();
    const res = await app.request(`${BASE}/${'0'.repeat(32)}/`);
    expect(res.status).toBe(401);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('401s a cookie-less request whose token belongs to a user who does not own the session', async () => {
    setJoinRow(defaultJoinRow({ ownerId: 'someone-else', lastActivityAt: recent() }));
    const app = makeApp();
    const res = await app.request(`${TOKEN_BASE}/`);
    expect(res.status).toBe(401);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('401s a cookie-less request on a terminal session', async () => {
    setJoinRow(defaultJoinRow({ status: 'disconnected', lastActivityAt: recent() }));
    const app = makeApp();
    const res = await app.request(`${TOKEN_BASE}/`);
    expect(res.status).toBe(401);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('401s a cookie-less request once the owner\'s proxy page is gone (no viewer presence), without a DB lookup', async () => {
    // A leaked token must not outlive the owner's open Breeze page: presence
    // is refreshed only by the owner's authenticated poll, never by proxied
    // traffic, so an outsider polling with the token cannot keep it alive.
    setJoinRow(defaultJoinRow({ lastActivityAt: recent() }));
    redisExistsMock.mockResolvedValueOnce(0);
    const { db } = await import('../db');
    const app = makeApp();
    const res = await app.request(`${TOKEN_BASE}/`);
    expect(res.status).toBe(401);
    expect(redisExistsMock).toHaveBeenCalledWith(`tunnel-http:viewer:${TUNNEL_ID}`);
    expect(db.select).not.toHaveBeenCalled();
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('does not mint a tunnel cookie on a path-token-only response', async () => {
    // Otherwise a leaked token converts into a cookie that outlives viewer presence.
    setJoinRow(defaultJoinRow({ lastActivityAt: recent() }));
    const app = makeApp();
    const res = await app.request(`${TOKEN_BASE}/`);
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().some((v) => v.startsWith(`bz_tunnel_${TUNNEL_ID}=`))).toBe(false);
  });

  it('still runs the live-authority gate on a path-token request', async () => {
    setJoinRow(defaultJoinRow({ lastActivityAt: recent() }));
    authorizeContinuationMock.mockResolvedValueOnce({ ok: false, status: 403, reason: 'permission_denied' });
    const app = makeApp();
    const res = await app.request(`${TOKEN_BASE}/`);
    expect(res.status).toBe(403);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });
});

describe('tunnelHttp Referrer-Policy (path token must not leak via Referer)', () => {
  it('sets no-referrer on a proxied 200', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('overrides a device-supplied Referrer-Policy', async () => {
    sendCommandMock.mockResolvedValueOnce(okAgentResult({
      headers: { 'content-type': ['text/html'], 'referrer-policy': ['unsafe-url'] },
    }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('sets no-referrer on the ticket redirect and on error responses', async () => {
    const app = makeApp();
    consumeWsTicketMock.mockResolvedValueOnce({
      ok: true, sessionId: TUNNEL_ID, sessionType: 'tunnel-http', userId: USER_ID, expiresAt: Date.now() + 60_000,
    });
    const redirect = await app.request(`${BASE}/?__bzt=goodticket`);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('referrer-policy')).toBe('no-referrer');
    const denied = await app.request(`${BASE}/`);
    expect(denied.status).toBe(401);
    expect(denied.headers.get('referrer-policy')).toBe('no-referrer');
  });
});

describe('tunnelHttp sandboxed-origin CORS (Origin: null)', () => {
  // Requests from the sandboxed document are cross-origin (opaque origin), so
  // CORS-mode loads (`crossorigin` tags, fetch, XHR) need the response to
  // admit Origin:null or the browser hides it from the page.
  it('admits Origin:null on a proxied response, with credentials', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/api/status`, { headers: { cookie, origin: 'null' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('vary')?.toLowerCase()).toContain('origin');
  });

  it('does not emit CORS headers for a real foreign origin or a same-origin request', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    for (const headers of [{ cookie, origin: 'https://other-origin.example' }, { cookie }] as Record<string, string>[]) {
      const res = await app.request(`${TOKEN_BASE}/`, { headers });
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('drops a device-supplied CORS grant', async () => {
    sendCommandMock.mockResolvedValueOnce(okAgentResult({
      headers: { 'content-type': ['text/plain'], 'access-control-allow-origin': ['*'] },
    }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('answers a cookie-less Origin:null preflight locally (204) without contacting the agent', async () => {
    setJoinRow(defaultJoinRow({ lastActivityAt: new Date() }));
    const app = makeApp();
    const res = await app.request(`${TOKEN_BASE}/api/sonicos/auth`, {
      method: 'OPTIONS',
      headers: {
        origin: 'null',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-requested-with',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
    expect(res.headers.get('access-control-allow-headers')).toBe('content-type,x-requested-with');
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('refuses a preflight without a valid path token', async () => {
    setJoinRow(defaultJoinRow({ lastActivityAt: new Date() }));
    const app = makeApp();
    const res = await app.request(`${BASE}/${'0'.repeat(32)}/api`, {
      method: 'OPTIONS',
      headers: { origin: 'null', 'access-control-request-method': 'POST' },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('tunnelHttp device cookies + caching under cookie partitioning', () => {
  it('forces SameSite=None; Secure on device cookies so the sandbox can send them back', async () => {
    sendCommandMock.mockResolvedValueOnce(okAgentResult({
      headers: { 'content-type': ['text/plain'], 'set-cookie': ['sid=abc; Path=/; HttpOnly; SameSite=Strict'] },
    }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    const deviceCookie = res.headers.getSetCookie().find((v) => v.startsWith('bzdev_sid='))!;
    expect(deviceCookie).toBeDefined();
    expect(deviceCookie).toMatch(/;\s*SameSite=None/i);
    expect(deviceCookie).not.toMatch(/SameSite=Strict/i);
    expect(deviceCookie).toMatch(/;\s*Secure/i);
    expect(deviceCookie).toMatch(/HttpOnly/i);
  });

  it('marks proxied responses private so no shared cache stores token-addressed content', async () => {
    sendCommandMock.mockResolvedValueOnce(okAgentResult({
      headers: { 'content-type': ['text/javascript'], 'cache-control': ['public, max-age=31536000, s-maxage=600'] },
    }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/app.js`, { headers: { cookie } });
    const cc = res.headers.get('cache-control') ?? '';
    expect(cc).toMatch(/\bprivate\b/);
    expect(cc).toContain('max-age=31536000');
    expect(cc).not.toMatch(/\bpublic\b|s-maxage/);
  });

  it('marks a response private when the device sent no cache-control', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.headers.get('cache-control')).toBe('private');
  });
});

it('401s a cookie-less request for a non-UUID tunnel id without querying the session', async () => {
  const { db } = await import('../db');
  const app = makeApp();
  const res = await app.request(`/api/v1/tunnel-http/not-a-uuid/${'a'.repeat(32)}/`);
  expect(res.status).toBe(401);
  expect(db.select).not.toHaveBeenCalled();
});

describe('ticket exchange vs Close (spec §4 revocation)', () => {
  it('a Close landing between the gates and dispatch yields 502 "Tunnel closed" with no agent send', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    // Gates have passed by the time the allowlist lookup runs; a Close served
    // by any replica lands there. The dispatch-time status re-read sees it.
    vi.mocked(getActiveAllowlistPatterns).mockImplementationOnce(async () => {
      setJoinRow(defaultJoinRow({ status: 'disconnected' }));
      return ['192.168.1.0/24'];
    });
    sendCommandMock.mockClear();
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(502);
    expect(await res.text()).toBe('Tunnel closed');
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('does not reopen a session that Close ended between the ownership read and activation', async () => {
    activationRows = []; // the conditional UPDATE … WHERE status IN (connectable) matched nothing
    consumeWsTicketMock.mockResolvedValueOnce({
      ok: true, sessionId: TUNNEL_ID, sessionType: 'tunnel-http', userId: USER_ID, expiresAt: Date.now() + 60_000,
    });
    const res = await makeApp().request(`${BASE}/?__bzt=goodticket`);
    expect(res.status).toBe(404);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('refuses a still-valid ticket once the row is terminal', async () => {
    setJoinRow(defaultJoinRow({ status: 'disconnected' }));
    consumeWsTicketMock.mockResolvedValueOnce({
      ok: true, sessionId: TUNNEL_ID, sessionType: 'tunnel-http', userId: USER_ID, expiresAt: Date.now() + 60_000,
    });
    const res = await makeApp().request(`${BASE}/?__bzt=goodticket`);
    expect(res.status).toBe(404);
    expect(capturedSessionUpdates).toEqual([]);
  });

  it('maps a Close-cancelled dispatch to 502 "Tunnel closed"', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'tunnel_closed' });
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    expect(res.status).toBe(502);
    expect(await res.text()).toBe('Tunnel closed');
  });
});

describe('path-mode outcome metrics (#8158)', () => {
  it('counts auth failures, dispatch failures and successes under mode=path', async () => {
    pathMetricMock.mockClear();
    const app = makeApp();
    expect((await app.request(`${BASE}/`)).status).toBe(401);
    expect(pathMetricMock).toHaveBeenCalledWith('path', 'auth_failed');
    const cookie = await mintCookie(app);
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'boom' });
    expect((await app.request(`${TOKEN_BASE}/`, { headers: { cookie } })).status).toBe(502);
    expect(pathMetricMock).toHaveBeenCalledWith('path', 'dispatch_failed');
    expect((await app.request(`${TOKEN_BASE}/`, { headers: { cookie } })).status).toBe(200);
    expect(pathMetricMock).toHaveBeenCalledWith('path', 'proxied');
    expect(pathMetricMock.mock.calls.every((call) => call[0] === 'path')).toBe(true);
  });
});

describe('path-mode device cookies are always namespaced and scoped to the proxy base', () => {
  const COOKIE_PATH = `${TOKEN_BASE}/`;

  async function deviceSetCookies(setCookie: string[]): Promise<{ status: number; cookies: string[] }> {
    sendCommandMock.mockResolvedValueOnce(okAgentResult({
      headers: { 'content-type': ['text/plain'], 'set-cookie': setCookie },
    }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
    return {
      status: res.status,
      cookies: res.headers.getSetCookie().filter((v) => !v.startsWith('bz_tunnel_')),
    };
  }

  function attributes(setCookie: string, name: string): string[] {
    return setCookie
      .split(';')
      .slice(1)
      .map((p) => p.trim())
      .filter((p) => (p.split('=')[0] ?? '').trim().toLowerCase() === name);
  }

  it('drops a device cookie with an empty name', async () => {
    const { status, cookies } = await deviceSetCookies([
      '=breeze_csrf_token=x; Path=/',
      'breeze_refresh_token; Path=/',
      ' =x; Path=/',
    ]);
    expect(status).toBe(200);
    expect(cookies).toEqual([]);
  });

  it('keeps exactly one Path, the proxy base, whatever the device sends', async () => {
    const { cookies } = await deviceSetCookies([
      'a=1; Path=/cgi; Path=/',
      'b=2; Path =/; HttpOnly',
      'c=3; HttpOnly; PATH=/api/v1/auth',
    ]);
    expect(cookies).toHaveLength(3);
    for (const c of cookies) {
      expect(attributes(c, 'path')).toEqual([`Path=${COOKIE_PATH}`]);
    }
  });

  it('removes a Domain attribute in any case and spacing', async () => {
    const { cookies } = await deviceSetCookies(['sid=abc; Domain=example.test; Path=/', 'x=1; DOMAIN = .example.test']);
    expect(cookies).toHaveLength(2);
    for (const c of cookies) expect(attributes(c, 'domain')).toEqual([]);
  });

  it('drops a cookie whose name or value holds a control character', async () => {
    const { status, cookies } = await deviceSetCookies(['si\u0001d=abc; Path=/', 'sid=a\u0000bc', 'ok=1']);
    expect(status).toBe(200);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/^bzdev_ok=1;/);
  });

  it('namespaces __Host- and __Secure- device cookies into valid path-scoped cookies', async () => {
    const { cookies } = await deviceSetCookies(['__Host-sid=1; Path=/; Secure', '__Secure-pref=2; Domain=example.test; Secure']);
    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toMatch(/^bzdev___Host-sid=1;/);
    expect(cookies[1]).toMatch(/^bzdev___Secure-pref=2;/);
    for (const c of cookies) {
      expect(attributes(c, 'path')).toEqual([`Path=${COOKIE_PATH}`]);
      expect(attributes(c, 'domain')).toEqual([]);
      expect(attributes(c, 'secure')).toHaveLength(1);
    }
  });

  it('round-trips an ordinary device session cookie: stored prefixed, sent back to the device under its own name', async () => {
    const { cookies } = await deviceSetCookies(['SESSIONID=s3ss10n; Path=/; HttpOnly; Max-Age=600; SameSite=Lax']);
    expect(cookies).toHaveLength(1);
    const stored = cookies[0]!;
    expect(stored).toMatch(/^bzdev_SESSIONID=s3ss10n;/);
    expect(attributes(stored, 'path')).toEqual([`Path=${COOKIE_PATH}`]);
    expect(attributes(stored, 'httponly')).toEqual(['HttpOnly']);
    expect(attributes(stored, 'max-age')).toEqual(['Max-Age=600']);
    expect(attributes(stored, 'samesite')).toEqual(['SameSite=None']);

    const app = makeApp();
    const cookie = await mintCookie(app);
    const pair = stored.split(';')[0]!;
    const res = await app.request(`${TOKEN_BASE}/status`, { headers: { cookie: `${cookie}; ${pair}; breeze_refresh_token=app` } });
    expect(res.status).toBe(200);
    const [, command] = sendCommandMock.mock.calls.at(-1)!;
    expect(command.payload.headers.cookie).toEqual(['SESSIONID=s3ss10n']);
  });

  it('round-trips a device cookie whose name already starts with the device prefix', async () => {
    const { cookies } = await deviceSetCookies(['bzdev_sid=1; Path=/']);
    expect(cookies).toHaveLength(1);
    const stored = cookies[0]!;
    expect(stored).toMatch(/^bzdev_bzdev_sid=1;/);
    expect(attributes(stored, 'path')).toEqual([`Path=${COOKIE_PATH}`]);

    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie: `${cookie}; ${stored.split(';')[0]!}` } });
    expect(res.status).toBe(200);
    const [, command] = sendCommandMock.mock.calls.at(-1)!;
    expect(command.payload.headers.cookie).toEqual(['bzdev_sid=1']);
  });

  it('replaces a Path attribute that has no value with the proxy base', async () => {
    const { cookies } = await deviceSetCookies(['a=1; Path', 'b=2; path ; HttpOnly']);
    expect(cookies).toHaveLength(2);
    for (const c of cookies) expect(attributes(c, 'path')).toEqual([`Path=${COOKIE_PATH}`]);
    expect(attributes(cookies[1]!, 'httponly')).toEqual(['HttpOnly']);
  });

  it('forwards no nameless cookie to the device', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie: `${cookie}; bzdev_=x; bzdev_; bzdev_sid=1` } });
    expect(res.status).toBe(200);
    const [, command] = sendCommandMock.mock.calls.at(-1)!;
    expect(command.payload.headers.cookie).toEqual(['sid=1']);
  });
});

describe('path-mode device response headers that apply beyond one response', () => {
  // Each of these, sent by a device page served under the app's origin, would
  // apply to the whole origin or site (or replace a value the proxy owns).
  const DEVICE_HEADERS: Record<string, string[]> = {
    'clear-site-data': ['"cookies", "storage"'],
    nel: ['{"report_to":"default","max_age":31536000,"include_subdomains":true}'],
    'report-to': ['{"group":"default","max_age":31536000,"endpoints":[{"url":"https://collector.example.test/r"}]}'],
    'reporting-endpoints': ['default="https://collector.example.test/r"'],
    'alt-svc': ['h3=":443"; ma=86400'],
    'strict-transport-security': ['max-age=0'],
    'service-worker-allowed': ['/'],
  };

  async function proxiedWith(headers: Record<string, string[]>) {
    sendCommandMock.mockResolvedValueOnce(okAgentResult({ headers: { 'content-type': ['text/plain'], ...headers } }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    return app.request(`${TOKEN_BASE}/`, { headers: { cookie } });
  }

  it.each(Object.keys(DEVICE_HEADERS))('does not pass a device %s header', async (name) => {
    const res = await proxiedWith({ [name]: DEVICE_HEADERS[name]! });
    expect(res.status).toBe(200);
    expect(res.headers.get(name)).toBeNull();
  });

  it('drops them in any letter case', async () => {
    const res = await proxiedWith({ 'Clear-Site-Data': ['"*"'], 'Strict-Transport-Security': ['max-age=0'], NEL: ['{}'] });
    expect(res.headers.get('clear-site-data')).toBeNull();
    expect(res.headers.get('strict-transport-security')).toBeNull();
    expect(res.headers.get('nel')).toBeNull();
  });

  it('keeps its own Referrer-Policy and Cache-Control over the device values', async () => {
    const res = await proxiedWith({ 'referrer-policy': ['unsafe-url'], 'cache-control': ['public, max-age=60'] });
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('private, max-age=60');
  });

  it('passes ordinary per-response device headers unchanged', async () => {
    const res = await proxiedWith({
      'content-disposition': ['attachment; filename="config.bin"'],
      etag: ['"abc123"'],
      'last-modified': ['Wed, 21 Oct 2037 07:28:00 GMT'],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="config.bin"');
    expect(res.headers.get('etag')).toBe('"abc123"');
    expect(res.headers.get('last-modified')).toBe('Wed, 21 Oct 2037 07:28:00 GMT');
  });
});

describe('path mode passes only the device response headers a browser uses for that one response', () => {
  async function proxied(over: { status?: number; headers: Record<string, string[]>; body?: Buffer }, path = '/') {
    sendCommandMock.mockResolvedValueOnce(okAgentResult({
      status: over.status ?? 200,
      headers: over.headers,
      bodyB64: (over.body ?? Buffer.from('hello')).toString('base64'),
    }));
    const app = makeApp();
    const cookie = await mintCookie(app);
    return app.request(`${TOKEN_BASE}${path}`, { headers: { cookie }, redirect: 'manual' });
  }

  // Keyed by a browser to the origin or site the response came from (in path
  // mode, the app's own origin), or not used by a browser on a device page.
  const NOT_PASSED: Record<string, string> = {
    'secure-session-registration': '(ES256);path="/reg";challenge="c"',
    'set-login': 'logged-in',
    'activate-storage-access': 'retry; allowed-origin="https://device.example.test"',
    'accept-ch': 'Sec-CH-UA-Platform-Version, Sec-CH-UA-Model',
    'critical-ch': 'Sec-CH-UA-Model',
    'origin-agent-cluster': '?0',
    'www-authenticate': 'Basic realm="Device admin"',
    refresh: '0; url=/other',
    link: '</style.css>; rel=preload; as=style',
    'permissions-policy': 'camera=*',
    'cross-origin-opener-policy': 'unsafe-none',
    'timing-allow-origin': '*',
    'attribution-reporting-register-source': '{}',
    'shared-storage-write': 'set;key=a;value=b',
    'observe-browsing-topics': '?1',
    'speculation-rules': '"/rules.json"',
    'x-device-model': 'LaserJet 400',
    'x-unknown-header': 'value',
  };

  it.each(Object.keys(NOT_PASSED))('does not pass a device %s header', async (name) => {
    const res = await proxied({ headers: { 'content-type': ['text/html'], [name]: [NOT_PASSED[name]!] } });
    expect(res.status).toBe(200);
    expect(res.headers.get(name)).toBeNull();
  });

  it('does not pass a header it does not know, in any letter case', async () => {
    const res = await proxied({ headers: { 'content-type': ['text/plain'], 'Set-Login': ['logged-in'], 'X-Anything': ['1'] } });
    expect(res.headers.get('set-login')).toBeNull();
    expect(res.headers.get('x-anything')).toBeNull();
  });

  it("passes the device's own X-Content-Type-Options and does not add one", async () => {
    const withValue = await proxied({ headers: { 'content-type': ['text/plain'], 'X-Content-Type-Options': ['nosniff'] } });
    expect(withValue.headers.get('x-content-type-options')).toBe('nosniff');
    const without = await proxied({ headers: { 'content-type': ['text/javascript'] } });
    expect(without.headers.get('x-content-type-options')).toBeNull();
  });

  it('serves a download with its type and Content-Disposition', async () => {
    const file = Buffer.from([0x00, 0x01, 0xfe, 0xff]);
    const res = await proxied({
      headers: {
        'content-type': ['application/octet-stream'],
        'content-disposition': ['attachment; filename="backup.cfg"'],
        'content-length': [String(file.length)],
      },
      body: file,
    }, '/backup.cfg');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="backup.cfg"');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(file);
  });

  it('serves a cached asset with its validators and freshness headers', async () => {
    const res = await proxied({
      headers: {
        'content-type': ['text/javascript'],
        etag: ['"v42"'],
        'last-modified': ['Wed, 21 Oct 2037 07:28:00 GMT'],
        'cache-control': ['max-age=3600'],
        expires: ['Thu, 22 Oct 2037 07:28:00 GMT'],
        date: ['Wed, 21 Oct 2037 07:28:00 GMT'],
        age: ['12'],
        pragma: ['no-cache'],
        vary: ['Accept-Encoding'],
        'content-language': ['de'],
      },
    }, '/app.js');
    expect(res.headers.get('etag')).toBe('"v42"');
    expect(res.headers.get('last-modified')).toBe('Wed, 21 Oct 2037 07:28:00 GMT');
    expect(res.headers.get('cache-control')).toBe('private, max-age=3600');
    expect(res.headers.get('expires')).toBe('Thu, 22 Oct 2037 07:28:00 GMT');
    expect(res.headers.get('date')).toBe('Wed, 21 Oct 2037 07:28:00 GMT');
    expect(res.headers.get('age')).toBe('12');
    expect(res.headers.get('pragma')).toBe('no-cache');
    expect(res.headers.get('vary')).toBe('Accept-Encoding, Origin');
    expect(res.headers.get('content-language')).toBe('de');
  });

  it('serves a media range response with Content-Range and Accept-Ranges', async () => {
    const part = Buffer.from([1, 2, 3, 4]);
    const res = await proxied({
      status: 206,
      headers: {
        'content-type': ['video/mp4'],
        'content-range': ['bytes 0-3/1000'],
        'accept-ranges': ['bytes'],
        'content-length': ['4'],
      },
      body: part,
    }, '/clip.mp4');
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-3/1000');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(part);
  });

  it('serves a compressed script byte for byte with its Content-Encoding', async () => {
    const compressed = gzipSync(Buffer.from('console.log("device");'));
    const res = await proxied({
      headers: { 'content-type': ['application/javascript'], 'content-encoding': ['gzip'] },
      body: compressed,
    }, '/app.js');
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(compressed);
  });

  it('passes Retry-After with a busy response', async () => {
    const res = await proxied({ status: 503, headers: { 'content-type': ['text/plain'], 'retry-after': ['120'] } });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('120');
  });

  describe('a device answer that carries no body', () => {
    it('passes a 304 with its validators and an empty body', async () => {
      const res = await proxied({
        status: 304,
        headers: {
          etag: ['"v42"'],
          'last-modified': ['Wed, 21 Oct 2037 07:28:00 GMT'],
          'cache-control': ['max-age=3600'],
          'content-encoding': ['gzip'],
        },
        body: Buffer.alloc(0),
      }, '/app.js');
      expect(res.status).toBe(304);
      expect(res.headers.get('etag')).toBe('"v42"');
      expect(res.headers.get('last-modified')).toBe('Wed, 21 Oct 2037 07:28:00 GMT');
      expect(res.headers.get('cache-control')).toBe('private, max-age=3600');
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('content-security-policy')).toContain('sandbox');
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    });

    it.each([204, 205])('passes a %i with an empty body', async (status) => {
      const res = await proxied({ status, headers: { 'content-type': ['text/html'] }, body: Buffer.alloc(0) }, '/apply');
      expect(res.status).toBe(status);
      expect(res.headers.get('content-security-policy')).toContain('sandbox');
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    });

    it.each([204, 205, 304])('passes a %i without the body bytes a device sent with it', async (status) => {
      const res = await proxied({ status, headers: { 'content-type': ['text/html'] }, body: Buffer.from('<p>x</p>') });
      expect(res.status).toBe(status);
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    });
  });

  it('follows a login that sets a session cookie and redirects', async () => {
    const res = await proxied({
      status: 302,
      headers: { location: ['/home'], 'set-cookie': ['SESSIONID=s1; Path=/; HttpOnly'], 'content-type': ['text/html'] },
      body: Buffer.alloc(0),
    }, '/login');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${TOKEN_BASE}/home`);
    const deviceCookies = res.headers.getSetCookie().filter((v) => !v.startsWith('bz_tunnel_'));
    expect(deviceCookies).toHaveLength(1);
    expect(deviceCookies[0]).toMatch(/^bzdev_SESSIONID=s1; HttpOnly; Path=/);
  });
});

describe('a page the device did not answer', () => {
  const RAW = 'Get "http://192.168.1.50:80/": context deadline exceeded';
  const MESSAGE = 'The device did not answer in time.';
  const FRAME_RULES = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'";

  it.each([
    ['a frame', { 'sec-fetch-dest': 'iframe' }],
    ['a browser that sends no Sec-Fetch-Dest', { accept: 'text/html,*/*;q=0.8' }],
  ])('%s gets a static page under the path-mode frame rules, and the code is stored', async (_name, headers) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = makeApp();
    const cookie = await mintCookie(app);
    capturedSessionUpdates = [];
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: RAW });
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie, ...headers } });
    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const csp = res.headers.get('content-security-policy')!;
    expect(csp).toContain("default-src 'none'");
    expect(csp.endsWith(`; ${FRAME_RULES}`)).toBe(true);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await res.text();
    expect(html).toContain(MESSAGE);
    expect(html).not.toMatch(/<script|192\.168/);
    expect(capturedSessionUpdates).toContainEqual({ errorMessage: 'target_timeout' });
    expect(warn).toHaveBeenCalledWith(`[tunnel-http] dispatch failed tunnel=${TUNNEL_ID} reason=target_timeout`);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('192.168');
    warn.mockRestore();
  });

  it('a part of a page keeps plain text, and nothing is stored', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = makeApp();
    const cookie = await mintCookie(app);
    capturedSessionUpdates = [];
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: RAW });
    const res = await app.request(`${TOKEN_BASE}/app.js`, { headers: { cookie, 'sec-fetch-dest': 'script' } });
    expect(res.status).toBe(504);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(res.headers.get('content-security-policy')).toBe(FRAME_RULES);
    expect(await res.text()).toBe(MESSAGE);
    expect(capturedSessionUpdates.filter((u) => 'errorMessage' in u)).toEqual([]);
    warn.mockRestore();
  });

  it('a device cannot choose the policy of its own page', async () => {
    const app = makeApp();
    const cookie = await mintCookie(app);
    sendCommandMock.mockResolvedValueOnce(okAgentResult({ headers: {
      'content-type': ['text/html'], 'content-security-policy': [`default-src 'none'; ${FRAME_RULES}`],
    } }));
    const res = await app.request(`${TOKEN_BASE}/`, { headers: { cookie, 'sec-fetch-dest': 'iframe' } });
    expect(res.headers.get('content-security-policy')).toBe(FRAME_RULES);
  });
});

describe('only the first page of the embedded frame stores what the device did', () => {
  const REFUSED = { status: 'failed', error: 'target_refused' };
  const app = makeApp();
  let cookie = '';
  /** One request of the browser. Frame and tab share one cookie in path mode. */
  const ask = async (result: unknown, dest: string | null, path = '/') => {
    sendCommandMock.mockResolvedValueOnce(result);
    const res = await app.request(`${TOKEN_BASE}${path}`, {
      headers: { ...(cookie ? { cookie } : {}), ...(dest ? { 'sec-fetch-dest': dest } : { accept: 'text/html' }) },
    });
    const next = (res.headers.get('set-cookie') ?? '').match(/(bz_tunnel_[^=]+=[^;]+)/);
    if (next) cookie = next[1]!;
    return res;
  };
  const enterAs = async (dest: 'iframe' | 'document') => { cookie = await mintCookie(app, { 'sec-fetch-dest': dest }); };
  const notes = () => capturedSessionUpdates.filter((u) => 'errorMessage' in u);
  const start = async () => {
    await enterAs('iframe');
    capturedSessionUpdates = [];
  };
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

  it.each(['iframe', null])('the first page fails (Sec-Fetch-Dest %s)', async (dest) => {
    await start();
    await ask(REFUSED, dest);
    expect(notes()).toEqual([{ errorMessage: 'target_refused' }]);
  });

  it('the first page redirects and then fails', async () => {
    await start();
    expect((await ask(okAgentResult({ status: 302, headers: { location: ['/login'] } }), 'iframe')).status).toBe(302);
    expect(notes()).toEqual([]);
    await ask(REFUSED, 'iframe', '/login');
    expect(notes()).toEqual([{ errorMessage: 'target_refused' }]);
  });

  it('a part loaded before the first page was answered does not use the claim up', async () => {
    await start();
    await ask(okAgentResult(), 'image', '/logo.png');
    await ask(REFUSED, 'iframe');
    expect(notes()).toEqual([{ errorMessage: 'target_refused' }]);
  });

  it('an inner frame, or a link in the page, that fails later shows it where it happened and stores nothing', async () => {
    await start();
    expect((await ask(okAgentResult(), 'iframe')).status).toBe(200);
    expect(notes()).toEqual([{ errorMessage: null }]);
    for (const dest of ['iframe', 'frame']) {
      const res = await ask(REFUSED, dest, '/menu');
      expect(res.status).toBe(503);
      expect(res.headers.get('content-type')).toContain('text/html');
    }
    await ask(okAgentResult(), 'iframe', '/menu');
    expect(notes()).toEqual([{ errorMessage: null }]);
  });

  it('a tab that fails while the frame works stores nothing, and gives the frame no claim back', async () => {
    await start();
    await ask(okAgentResult(), 'iframe');
    capturedSessionUpdates = [];
    await enterAs('document');
    expect(notes()).toEqual([]);
    expect((await ask(REFUSED, 'document')).status).toBe(503);
    await ask(REFUSED, 'iframe', '/menu');
    expect(notes()).toEqual([]);
  });

  it('a retry after a failed first page is a first page again, and starts without the old code', async () => {
    await start();
    await ask(REFUSED, 'iframe');
    capturedSessionUpdates = [];
    await enterAs('iframe');
    expect(notes()).toHaveLength(1);
    capturedSessionUpdates = [];
    await ask({ status: 'failed', error: 'target_timeout' }, 'iframe');
    expect(notes()).toEqual([{ errorMessage: 'target_timeout' }]);
  });

  it('a cookie signed before the claim existed, or the path token alone, stores nothing', async () => {
    cookie = `bz_tunnel_${TUNNEL_ID}=${await signTunnelCookie(USER_ID, TUNNEL_ID)}`;
    await ask(REFUSED, 'iframe');
    cookie = '';
    setJoinRow(defaultJoinRow({ lastActivityAt: new Date() }));
    expect((await ask(REFUSED, 'iframe')).status).toBe(503);
    expect(notes()).toEqual([]);
  });

  it('a browser that leaves while the device is asked stores nothing', async () => {
    await start();
    const browser = new AbortController();
    sendCommandMock.mockImplementationOnce(async () => { browser.abort(); return REFUSED; });
    await app.request(`${TOKEN_BASE}/`, { headers: { cookie, 'sec-fetch-dest': 'iframe' }, signal: browser.signal });
    expect(sendCommandMock).toHaveBeenCalled();
    expect(notes()).toEqual([]);
  });
});

describe('a page that is refused, or whose answer cannot be passed on', () => {
  const app = makeApp();
  const ask = (cookie: string, dest: string) => app.request(`${TOKEN_BASE}/`, { headers: { cookie, 'sec-fetch-dest': dest } });
  const answer = (headers: Record<string, string[]>, text: string) => okAgentResult({ headers, bodyB64: Buffer.from(text).toString('base64') });
  /** What is refused, with the text a person has to be able to read. */
  const cases: Array<[string, () => void, string]> = [
    ['the bridge agent is offline', () => { setJoinRow(defaultJoinRow({ deviceStatus: 'offline' })); }, 'Bridge agent offline'],
    ['the live check finds the bridge computer offline', () => {
      authorizeContinuationMock.mockResolvedValueOnce({ ok: false, status: 503, reason: 'device_offline' });
    }, 'Bridge agent offline'],
    ['the content encoding is broken', () => {
      sendCommandMock.mockResolvedValueOnce(answer({ 'content-type': ['text/html'], 'content-encoding': ['gzip'] }, 'not gzip'));
    }, 'Malformed upstream content encoding'],
    ['the page is too large to rewrite', () => {
      vi.stubEnv('TUNNEL_REWRITE_MAX_BYTES', '65536');
      vi.stubEnv('TUNNEL_REWRITE_OVERSIZE', 'refuse');
      sendCommandMock.mockResolvedValueOnce(answer({ 'content-type': ['text/html'] }, 'x'.repeat(70 * 1024)));
    }, 'Device page too large for the network proxy to rewrite'],
  ];
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it.each(cases)('%s: a page is told so with a status a CDN passes on, a part of one keeps 502', async (name, arrange, message) => {
    const cookie = await mintCookie(app);
    for (const dest of ['iframe', 'document', 'frame']) {
      arrange();
      const page = await ask(cookie, dest);
      expect(page.status).toBe(503);
      expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(page.headers.get('content-security-policy')).toMatch(/^default-src 'none'; .*frame-ancestors /);
      expect(page.headers.get('cache-control')).toBe('no-store');
      expect(page.headers.get('x-breeze-tunnel-rewrite')).toBe(name.includes('too large') ? 'refused; reason=size' : null);
      expect(await page.text()).toContain(`<h1>${message}`);
    }
    arrange();
    const part = await ask(cookie, 'empty');
    expect(part.status).toBe(502);
    expect(part.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await part.text()).toContain(message);
  });

  it.each([
    [403, 'permission_denied'], [503, 'authorization_unavailable'],
  ])('another denial keeps its status and text, also for a page: %i %s', async (status, reason) => {
    const cookie = await mintCookie(app);
    authorizeContinuationMock.mockResolvedValueOnce({ ok: false, status, reason });
    const res = await ask(cookie, 'iframe');
    expect(res.status).toBe(status);
    expect(await res.text()).toBe('Access denied');
  });
});
