import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TUNNEL_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const OTHER_TUNNEL = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const AGENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HOST = `${TUNNEL_ID}.us.breezetunnel.test`;
const ORIGIN = `https://${HOST}`;
const ANCESTOR = 'https://us.breeze-app.test';

let joinRow: any;
let activationRows: Array<{ id: string }> = [{ id: TUNNEL_ID }];
let capturedUpdates: Record<string, unknown>[] = [];

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({ from: vi.fn(() => ({ innerJoin: vi.fn(() => ({ where: vi.fn(() => ({
      limit: vi.fn(async () => (joinRow ? [joinRow] : [])),
    })) })) })) })),
    update: vi.fn(() => ({ set: vi.fn((v: Record<string, unknown>) => {
      capturedUpdates.push(v);
      return { where: vi.fn(() => Object.assign(Promise.resolve(undefined), { returning: vi.fn(async () => activationRows) })) };
    }) })),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
}));
vi.mock('../db/schema', () => ({
  tunnelSessions: { id: 'tunnelSessions.id', deviceId: 'tunnelSessions.deviceId', status: 'tunnelSessions.status' },
  devices: { id: 'devices.id' },
}));
const { consumeWsTicketMock } = vi.hoisted(() => ({ consumeWsTicketMock: vi.fn() }));
vi.mock('../services/remoteSessionAuth', () => ({ consumeWsTicket: consumeWsTicketMock }));
vi.mock('./agentWs', () => ({ isAgentConnected: vi.fn(() => true) }));
const { sendCommandMock } = vi.hoisted(() => ({ sendCommandMock: vi.fn() }));
vi.mock('../services/agentCommandAwait', () => ({ sendCommandToAgentAwaitResult: sendCommandMock }));
vi.mock('../services/remoteAccessPolicy', () => ({ checkRemoteAccess: vi.fn(async () => ({ allowed: true })) }));
const { authorizeContinuationMock } = vi.hoisted(() => ({ authorizeContinuationMock: vi.fn() }));
vi.mock('../services/remoteWsAuthorization', () => ({ authorizeRemoteSessionContinuation: authorizeContinuationMock }));
vi.mock('../services/clientIp', () => ({ getTrustedClientIp: vi.fn(() => '203.0.113.7'), trustsForwardedHeadersFrom: vi.fn(() => false) }));
vi.mock('../services/tunnelAllowlist', () => ({ getActiveAllowlistPatterns: vi.fn(async () => ['192.168.1.0/24']) }));
const { optInMock } = vi.hoisted(() => ({ optInMock: vi.fn(async () => true) }));
vi.mock('../services/tunnelOriginOptIn', () => ({ isTunnelOriginEnabledForOrg: optInMock }));
const { rateMock, slotMock, releaseMock } = vi.hoisted(() => {
  const releaseMock = vi.fn();
  return {
    releaseMock,
    rateMock: vi.fn(async (): Promise<unknown> => ({ ok: true })),
    slotMock: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true, release: releaseMock })),
  };
});
vi.mock('../services/tunnelHttpBudget', () => ({ checkTunnelHttpRate: rateMock, acquireTunnelHttpSlot: slotMock }));
const { metricMock, oversizeMetricMock } = vi.hoisted(() => ({ metricMock: vi.fn(), oversizeMetricMock: vi.fn() }));
vi.mock('../services/tunnelHttpMetrics', () => ({
  recordTunnelHttpOutcome: metricMock,
  recordTunnelRewriteOversize: oversizeMetricMock,
}));

import { TUNNEL_COOKIE_BLOCKED_MESSAGE_TYPE, tunnelHostRoutes } from './tunnelHost';
import { __resetTunnelOriginConfigForTests } from '../config/tunnelOrigin';
import { HOST_COOKIE_AUDIENCE, signTunnelCookie } from './tunnelHttpCore';

function row(status = 'active') {
  return {
    session: { userId: USER_ID, status, orgId: ORG_ID, type: 'proxy', targetHost: '192.168.1.50', targetPort: 80,
      scheme: 'http', skipTlsVerify: false, createdAt: new Date(), startedAt: null, lastActivityAt: null },
    device: { id: DEVICE_ID, siteId: null, status: 'online', agentId: AGENT_ID },
  };
}
function agentOk(over: Partial<{ status: number; headers: Record<string, string[]>; body: string }> = {}) {
  return { status: 'completed', stdout: JSON.stringify({
    status: over.status ?? 200, headers: over.headers ?? { 'content-type': ['text/plain'] },
    bodyB64: Buffer.from(over.body ?? 'device-ok').toString('base64'),
  }) };
}
const req = (path: string, init: RequestInit & { host?: string } = {}) => {
  const headers = new Headers(init.headers);
  headers.set('host', init.host ?? HOST);
  return tunnelHostRoutes.request(`http://${init.host ?? HOST}${path}`, { ...init, headers });
};
const sameOrigin = (cookie: string, extra: Record<string, string> = {}) => ({ headers: { cookie, 'sec-fetch-site': 'same-origin', ...extra } });
function ticketOk(sessionId = TUNNEL_ID, sessionType = 'tunnel-http') {
  consumeWsTicketMock.mockResolvedValueOnce({ ok: true, sessionId, sessionType, userId: USER_ID, expiresAt: Date.now() + 60_000 });
}
async function enter(context: 'frame' | 'tab' = 'frame'): Promise<string> {
  ticketOk();
  const res = await req(`/__bz/enter?t=TKT${context === 'tab' ? '&mode=tab' : ''}`, { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': context === 'tab' ? 'document' : 'iframe' } });
  expect(res.status).toBe(200);
  const cookie = res.headers.get('set-cookie') ?? '';
  const m = cookie.match(/(__Host-bzt(?:-top)?=[^;]+)/);
  if (!m) throw new Error(`no proxy cookie in ${cookie}`);
  return m[1]!;
}
function expectBaseHeaders(res: Response, ancestor: string | null = ANCESTOR) {
  expect(res.headers.get('content-security-policy')).toBe(ancestor ? `frame-ancestors ${ancestor} 'self'` : "frame-ancestors 'none'");
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.TUNNEL_ORIGIN_TEMPLATE = 'https://{id}.us.breezetunnel.test';
  process.env.TUNNEL_FRAME_ANCESTOR = ANCESTOR;
  __resetTunnelOriginConfigForTests();
  joinRow = row();
  activationRows = [{ id: TUNNEL_ID }];
  capturedUpdates = [];
  authorizeContinuationMock.mockResolvedValue({ ok: true, context: {} });
  sendCommandMock.mockResolvedValue(agentOk());
  optInMock.mockResolvedValue(true);
  rateMock.mockResolvedValue({ ok: true });
  slotMock.mockResolvedValue({ ok: true, release: releaseMock });
});
afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.TUNNEL_ORIGIN_TEMPLATE;
  delete process.env.TUNNEL_FRAME_ANCESTOR;
  __resetTunnelOriginConfigForTests();
});

describe('/__bz/enter', () => {
  it('returns a bootstrap page (never a redirect) that sets a partitioned __Host-bzt cookie', async () => {
    ticketOk();
    const res = await req('/__bz/enter?t=TKT', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^__Host-bzt=/);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=None/);
    expect(cookie).toMatch(/Partitioned/);
    expect(cookie).toMatch(/Max-Age=300/);
    expect(cookie).not.toMatch(/Domain=/i);
    const csp = res.headers.get('content-security-policy')!;
    expect(csp).toContain(`frame-ancestors ${ANCESTOR} 'self'`);
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
    expect(csp).toContain("default-src 'none'");
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await res.text();
    const nonce = csp.match(/'nonce-([^']+)'/)![1]!;
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain("fetch('/__bz/ping'");
    expect(html).toContain(TUNNEL_COOKIE_BLOCKED_MESSAGE_TYPE);
    expect(TUNNEL_COOKIE_BLOCKED_MESSAGE_TYPE).toBe('breeze-tunnel-cookie-blocked');
    // amended 2026-10-12b, item 1: the page probes web storage, not just the cookie
    expect(html).toContain('localStorage.setItem(');
    expect(html).toContain("blocked('storage')");
    expect(html).toContain("blocked('cookie')");
    expect(html).toContain("location.replace('/')");
    expect(html).toContain(JSON.stringify(ANCESTOR));
    expect(html).not.toContain('TKT');
    expect(capturedUpdates).toContainEqual(expect.objectContaining({ status: 'active' }));
    expect(metricMock).not.toHaveBeenCalledWith('host', 'auth_failed');
  });

  it('sets an unpartitioned SameSite=Lax __Host-bzt-top for mode=tab', async () => {
    ticketOk();
    const res = await req('/__bz/enter?t=TKT&mode=tab', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'document' } });
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^__Host-bzt-top=/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).not.toMatch(/Partitioned/);
  });

  it('refuses a ticket minted for another tunnel, a non-http ticket, a missing ticket and a bad mode', async () => {
    ticketOk(OTHER_TUNNEL);
    expect((await req('/__bz/enter?t=TKT')).status).toBe(401);
    ticketOk(TUNNEL_ID, 'tunnel');
    expect((await req('/__bz/enter?t=TKT')).status).toBe(401);
    consumeWsTicketMock.mockResolvedValueOnce({ ok: false, reason: 'expired' });
    expect((await req('/__bz/enter?t=TKT')).status).toBe(401);
    expect((await req('/__bz/enter')).status).toBe(401);
    expect((await req('/__bz/enter?t=TKT&mode=popup')).status).toBe(401);
    // A bad mode is refused before the one-time ticket is spent.
    expect(consumeWsTicketMock).toHaveBeenCalledTimes(3);
    expect(metricMock).toHaveBeenCalledWith('host', 'auth_failed');
  });

  it('answers 503, never 401, when the owner of the ticket cannot prove itself yet; a wrong owner stays 401', async () => {
    consumeWsTicketMock.mockResolvedValueOnce({ ok: false, reason: 'owner_unavailable' });
    expect((await req('/__bz/enter?t=TKT')).status).toBe(503);
    expect(metricMock).toHaveBeenCalledWith('host', 'owner_unavailable');
    expect(metricMock).not.toHaveBeenCalledWith('host', 'auth_failed');
    for (const reason of ['owner_mismatch', 'generation_mismatch', 'not_sole_instance']) {
      consumeWsTicketMock.mockResolvedValueOnce({ ok: false, reason });
      expect((await req('/__bz/enter?t=TKT')).status, reason).toBe(401);
    }
  });

  it('does not reopen a closed session (exchange after or racing Close)', async () => {
    joinRow = row('disconnected');
    ticketOk();
    const closed = await req('/__bz/enter?t=TKT');
    expect(closed.status).toBe(404);
    expect(closed.headers.get('set-cookie')).toBeNull();

    joinRow = row('active');
    activationRows = [];
    ticketOk();
    const raced = await req('/__bz/enter?t=TKT');
    expect(raced.status).toBe(404);
    expect(raced.headers.get('set-cookie')).toBeNull();
  });

  it('fails closed on revoked live authority before minting a cookie', async () => {
    authorizeContinuationMock.mockResolvedValueOnce({ ok: false, status: 403, reason: 'permission_denied' });
    ticketOk();
    const res = await req('/__bz/enter?t=TKT');
    expect(res.status).toBe(403);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(capturedUpdates).toEqual([]);
  });

  it('re-checks the partner opt-in after consuming the ticket and mints nothing when it is off (amendment 3)', async () => {
    optInMock.mockResolvedValueOnce(false);
    ticketOk();
    const res = await req('/__bz/enter?t=TKT', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' } });
    expect(res.status).toBe(404);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(consumeWsTicketMock).toHaveBeenCalledTimes(1);
    // Keyed by the verified session row's org, never by request input.
    expect(optInMock).toHaveBeenCalledWith(ORG_ID);
    // Refused before the conditional activation: the row is not flipped to active.
    expect(capturedUpdates).toEqual([]);
    expectBaseHeaders(res);
  });

  it('fails closed when the opt-in lookup throws: 500, no cookie, no activation', async () => {
    optInMock.mockRejectedValueOnce(new Error('db down'));
    ticketOk();
    const res = await req('/__bz/enter?t=TKT', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' } });
    expect(res.status).toBe(500);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(capturedUpdates).toEqual([]);
    expectBaseHeaders(res);
  });

  it('binds the cookie context to the navigation: iframe ⇒ frame cookie, document ⇒ tab cookie', async () => {
    expect((await req('/__bz/enter?t=TKT&mode=tab', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' } })).status).toBe(403);
    expect((await req('/__bz/enter?t=TKT', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'document' } })).status).toBe(403);
    expect(consumeWsTicketMock).not.toHaveBeenCalled();
    expect(metricMock).toHaveBeenCalledWith('host', 'admission_refused');
  });

  it('refuses a subresource or non-GET request to /__bz/enter before spending the ticket', async () => {
    expect((await req('/__bz/enter?t=TKT', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'image' } })).status).toBe(403);
    expect((await req('/__bz/enter?t=TKT', { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect(consumeWsTicketMock).not.toHaveBeenCalled();
  });
});

describe('a tunnel host with a slot (#13656 W3a2)', () => {
  const SLOT_HOST = HOST.replace(TUNNEL_ID, `${TUNNEL_ID}--api-2`);
  beforeEach(() => {
    vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
    vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-2');
  });
  const ping = (headers: Record<string, string>) => req('/__bz/ping', { host: SLOT_HOST, headers });

  it('is this tunnel, at its own origin: the plain host is foreign to it', async () => {
    const cookie = await enter();
    expect((await ping({ cookie, origin: `https://${SLOT_HOST}` })).status).toBe(204);
    expect((await ping({ cookie, origin: `https://${HOST}` })).status).toBe(403);
  });

  it('is refused when the proxy sent it to another slot, with the ticket unspent', async () => {
    const enterThere = { host: SLOT_HOST, headers: { 'x-breeze-api-slot': 'api-1' } };
    expect((await req('/__bz/enter?t=TKT', enterThere)).status).toBe(409);
    expect(consumeWsTicketMock).not.toHaveBeenCalled();
  });

  it('is not a tunnel host when no slot is configured', async () => {
    vi.stubEnv('BREEZE_API_SLOTS', '');
    expect((await ping({})).status).toBe(404);
  });
});

describe('/__bz/ping and reserved paths', () => {
  it('204s with a valid cookie, 401s without', async () => {
    const cookie = await enter();
    expect((await req('/__bz/ping', sameOrigin(cookie))).status).toBe(204);
    const denied = await req('/__bz/ping', { headers: { 'sec-fetch-site': 'same-origin' } });
    expect(denied.status).toBe(401);
    expectBaseHeaders(denied);
  });

  const RESERVED_VARIANTS = [
    '/__bz/other', '/__bz', '/__bz/', '/__BZ/ping', '/%5F%5Fbz/enter?t=x', '/%5f%5fBZ/x', '/__bz%2Fenter?t=x',
    '/a/..%2F__bz/x', '/%2e%2e/__bz/x', '/./__bz/x', '//__bz/x', '///__bz/enter?t=x', '/%5C__bz/x', '/%255F%255Fbz/x',
  ];

  it('never forwards /__bz/* (plain, cased, percent-encoded, dot-segment, slash variants) to the device', async () => {
    const cookie = await enter();
    for (const p of RESERVED_VARIANTS) {
      const res = await req(p, sameOrigin(cookie));
      expect(res.status, p).toBe(404);
    }
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('404s reserved paths without a cookie too (never a 401 that hints at auth)', async () => {
    for (const p of RESERVED_VARIANTS) {
      expect((await req(p, { headers: { 'sec-fetch-site': 'same-origin' } })).status, p).toBe(404);
    }
  });

  it('forwards device paths with stray or non-ASCII percent sequences unchanged', async () => {
    const cookie = await enter();
    for (const p of ['/100%', '/a%zz', '/%E0%A4%A', '/caf%C3%A9']) {
      sendCommandMock.mockResolvedValueOnce(agentOk());
      const res = await req(p, sameOrigin(cookie));
      expect(res.status, p).toBe(200);
    }
    expect(sendCommandMock.mock.calls.map((c) => c[1].payload.path)).toEqual(['/100%', '/a%zz', '/%E0%A4%A', '/caf%C3%A9']);
  });
});

describe('proxied requests', () => {
  it('runs every gate, forwards the unmodified device path, and refreshes the cookie', async () => {
    const cookie = await enter();
    const res = await req('/cgi-bin/status.cgi?x=1', sameOrigin(cookie, { 'sec-fetch-dest': 'iframe', authorization: 'Bearer app', referer: `${ANCESTOR}/devices` }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('device-ok');
    const payload = sendCommandMock.mock.calls[0]![1].payload;
    expect(payload.path).toBe('/cgi-bin/status.cgi?x=1');
    expect(payload.headers.cookie).toBeUndefined();
    expect(payload.headers.authorization).toBeUndefined();
    expect(payload.headers.referer).toBeUndefined();
    expect(sendCommandMock.mock.calls[0]![0]).toBe(AGENT_ID);
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-bzt=.*Partitioned/);
    expectBaseHeaders(res);
    expect(authorizeContinuationMock).toHaveBeenCalledWith(expect.objectContaining({ sessionId: TUNNEL_ID, userId: USER_ID }), expect.any(Array));
  });

  it('forwards device cookies and a same-tunnel Origin rewritten to the device origin', async () => {
    const cookie = await enter();
    await req('/save', { method: 'POST', body: 'a=1', headers: { cookie: `${cookie}; SID=dev; __Host-bzt-top=x`, 'sec-fetch-site': 'same-origin', origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' } });
    const payload = sendCommandMock.mock.calls[0]![1].payload;
    expect(payload.method).toBe('POST');
    expect(payload.headers.cookie).toEqual(['SID=dev']);
    expect(payload.headers.origin).toEqual(['http://192.168.1.50']);
    expect(Buffer.from(payload.bodyB64, 'base64').toString()).toBe('a=1');
  });

  // #11458: `Referrer-Policy: no-referrer` makes a browser send `Origin: null`
  // on a same-origin form POST (a device login form).
  it('admits a same-origin form POST whose Origin is null and forwards no Origin for it', async () => {
    const cookie = await enter();
    const res = await req('/login', { method: 'POST', body: 'pw=x', headers: { cookie, 'sec-fetch-site': 'same-origin', origin: 'null', 'content-type': 'application/x-www-form-urlencoded' } });
    expect(res.status).toBe(200);
    const payload = sendCommandMock.mock.calls[0]![1].payload;
    expect(payload.method).toBe('POST');
    expect(payload.path).toBe('/login');
    expect(payload.headers.origin).toBeUndefined();
  });

  it('still refuses Origin: null from a cross-tunnel or Sec-Fetch-less request, before dispatch', async () => {
    const cookie = await enter();
    const variants: Array<Record<string, string>> = [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'none' }, {}];
    for (const extra of variants) {
      const res = await req('/login', { method: 'POST', body: 'pw=x', headers: { cookie, origin: 'null', ...extra } });
      expect(res.status, JSON.stringify(extra)).toBe(403);
    }
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('forwards a same-tunnel Referer rewritten to the device origin, but never one naming the enter page', async () => {
    const cookie = await enter();
    await req('/login', { method: 'POST', body: 'pw=x', headers: { cookie, 'sec-fetch-site': 'same-origin', origin: ORIGIN, referer: `${ORIGIN}/index.htm?lang=it` } });
    expect(sendCommandMock.mock.calls[0]![1].payload.headers.referer).toEqual(['http://192.168.1.50/index.htm?lang=it']);
    await req('/', sameOrigin(cookie, { referer: `${ORIGIN}/__bz/enter?t=TKT` }));
    expect(sendCommandMock.mock.calls[1]![1].payload.headers.referer).toBeUndefined();
  });

  it('authenticates a tab with __Host-bzt-top and refreshes that cookie, with Lax device cookies', async () => {
    const cookie = await enter('tab');
    sendCommandMock.mockResolvedValueOnce(agentOk({ headers: { 'content-type': ['text/plain'], 'set-cookie': ['SID=1; Path=/'] } }));
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(200);
    const all = res.headers.getSetCookie();
    expect(all).toContain('SID=1; Path=/; Secure; SameSite=Lax');
    expect(all.some((c) => c.startsWith('__Host-bzt-top=') && /SameSite=Lax/.test(c) && !/Partitioned/.test(c))).toBe(true);
  });

  it('binds the cookie to its context: a frame token under the tab name (or vice versa) is refused', async () => {
    const frameToken = await signTunnelCookie(USER_ID, TUNNEL_ID, { audience: HOST_COOKIE_AUDIENCE, context: 'frame' });
    expect((await req('/', sameOrigin(`__Host-bzt-top=${frameToken}`))).status).toBe(401);
    const tabToken = await signTunnelCookie(USER_ID, TUNNEL_ID, { audience: HOST_COOKIE_AUDIENCE, context: 'tab' });
    expect((await req('/', sameOrigin(`__Host-bzt=${tabToken}`))).status).toBe(401);
    const pathModeToken = await signTunnelCookie(USER_ID, TUNNEL_ID);
    expect((await req('/', sameOrigin(`__Host-bzt=${pathModeToken}`))).status).toBe(401);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('rejects a cookie minted for tunnel A on tunnel B’s host', async () => {
    const cookie = await enter();
    const res = await req('/', { host: `${OTHER_TUNNEL}.us.breezetunnel.test`, ...sameOrigin(cookie) });
    expect(res.status).toBe(401);
  });

  it('refuses a cross-tunnel request before auth or dispatch (GET included)', async () => {
    const cookie = await enter();
    const res = await req('/reboot', { headers: { cookie, 'sec-fetch-site': 'same-site' } });
    expect(res.status).toBe(403);
    expectBaseHeaders(res);
    const sibling = await req('/reboot', { method: 'POST', headers: { cookie, origin: `https://${OTHER_TUNNEL}.us.breezetunnel.test` } });
    expect(sibling.status).toBe(403);
    const noOrigin = await req('/reboot', { method: 'POST', headers: { cookie } });
    expect(noOrigin.status).toBe(403);
    expect(sendCommandMock).not.toHaveBeenCalled();
    expect(metricMock).toHaveBeenCalledWith('host', 'admission_refused');
  });

  it('runs admission before auth: no cookie still gets 404 (SW) / 403 (cross-site, foreign Origin), never 401', async () => {
    expect((await req('/sw.js', { headers: { 'sec-fetch-site': 'cross-site', 'service-worker': 'script' } })).status).toBe(404);
    expect((await req('/sw.js', { headers: { 'sec-fetch-dest': 'serviceworker' } })).status).toBe(404);
    expect((await req('/x', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await req('/x', { method: 'POST', headers: { origin: 'https://us.breeze-app.test' } })).status).toBe(403);
    expect((await req('/x', { method: 'POST' })).status).toBe(403);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('404s a service-worker script fetch', async () => {
    const cookie = await enter();
    expect((await req('/sw.js', sameOrigin(cookie, { 'service-worker': 'script' }))).status).toBe(404);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('applies the 12h cap, device-offline and policy gates exactly like path mode', async () => {
    const cookie = await enter();
    joinRow = { ...row(), session: { ...row().session, createdAt: new Date(Date.now() - 13 * 3600_000) } };
    expect((await req('/', sameOrigin(cookie))).status).toBe(410);
    joinRow = { ...row(), device: { ...row().device, status: 'offline' } };
    expect((await req('/', sameOrigin(cookie))).status).toBe(502);
    joinRow = row('disconnected');
    expect((await req('/', sameOrigin(cookie))).status).toBe(404);
    joinRow = { ...row(), session: { ...row().session, userId: '22222222-2222-4222-8222-222222222222' } };
    expect((await req('/', sameOrigin(cookie))).status).toBe(404);
    const { checkRemoteAccess } = await import('../services/remoteAccessPolicy');
    joinRow = row();
    vi.mocked(checkRemoteAccess).mockResolvedValueOnce({ allowed: false, reason: 'Proxy disabled' } as never);
    expect((await req('/', sameOrigin(cookie))).status).toBe(403);
    authorizeContinuationMock.mockResolvedValueOnce({ ok: false, status: 403, reason: 'permission_denied' });
    expect((await req('/', sameOrigin(cookie))).status).toBe(403);
    expect(sendCommandMock).not.toHaveBeenCalled();
    expect(metricMock).toHaveBeenCalledWith('host', 'gate_denied');
  });

  it('refuses at dispatch when the row was closed after the gates (replica-safe Close)', async () => {
    const cookie = await enter();
    const { getActiveAllowlistPatterns } = await import('../services/tunnelAllowlist');
    vi.mocked(getActiveAllowlistPatterns).mockImplementationOnce(async () => {
      joinRow = row('disconnected');
      return ['192.168.1.0/24'];
    });
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(502);
    expect(await res.text()).toBe('Tunnel closed');
    expect(sendCommandMock).not.toHaveBeenCalled();
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it('drops a device Set-Cookie for the reserved names and rewrites device cookies', async () => {
    const cookie = await enter();
    sendCommandMock.mockResolvedValueOnce(agentOk({ headers: { 'content-type': ['text/plain'], 'set-cookie': ['__Host-bzt=evil; Path=/', '__HOST-BZT-TOP=evil', 'SID=1; Domain=192.168.1.50; Path=/', '__Host-dev=1; Path=/'] } }));
    const res = await req('/', sameOrigin(cookie));
    const all = res.headers.getSetCookie();
    expect(all.some((c) => /evil/.test(c))).toBe(false);
    expect(all).toContain('SID=1; Path=/; Secure; SameSite=None; Partitioned');
    expect(all).toContain('__Host-dev=1; Path=/; Secure; SameSite=None; Partitioned');
  });

  it('strips device CORS/CSP/XFO/cache/SW headers and maps a device-origin Location', async () => {
    const cookie = await enter();
    sendCommandMock.mockResolvedValueOnce(agentOk({ status: 302, headers: {
      location: ['http://192.168.1.50/login'], 'access-control-allow-origin': ['*'], 'content-security-policy': ['sandbox'],
      'x-frame-options': ['DENY'], 'cache-control': ['public'], 'service-worker-allowed': ['/'], 'x-request-id': ['device'],
    }, body: '' }));
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login');
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('x-frame-options')).toBeNull();
    expect(res.headers.get('service-worker-allowed')).toBeNull();
    expectBaseHeaders(res);
  });

  it('rewrites only absolute device URLs in HTML and never injects <base>', async () => {
    const cookie = await enter();
    sendCommandMock.mockResolvedValueOnce(agentOk({
      headers: { 'content-type': ['text/html'] },
      body: '<html><head></head><body><a href="http://192.168.1.50/a">x</a><a href="b">y</a></body></html>',
    }));
    const html = await (await req('/', sameOrigin(cookie))).text();
    expect(html).toContain('href="/a"');
    expect(html).toContain('href="b"');
    expect(html).not.toContain('<base');
  });

  it('passes an oversized HTML body through unrewritten with a status header', async () => {
    vi.stubEnv('TUNNEL_REWRITE_MAX_BYTES', String(64 * 1024));
    const cookie = await enter();
    const page = '<html><head></head><body><a href="http://192.168.1.50/a">x</a></body></html>' + ' '.repeat(70 * 1024);
    sendCommandMock.mockResolvedValueOnce(agentOk({
      headers: { 'content-type': ['text/html'], 'x-breeze-tunnel-rewrite': ['device'] }, body: page,
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(page);
    expect(res.headers.get('x-breeze-tunnel-rewrite')).toBe('skipped; reason=size');
    expect(oversizeMetricMock).toHaveBeenCalledWith('host', 'passthrough');
    expect(metricMock).toHaveBeenCalledWith('host', 'proxied');
    expectBaseHeaders(res);
    warn.mockRestore();
  });

  it('refuses an oversized HTML body with 502 when configured to', async () => {
    vi.stubEnv('TUNNEL_REWRITE_MAX_BYTES', String(64 * 1024));
    vi.stubEnv('TUNNEL_REWRITE_OVERSIZE', 'refuse');
    const cookie = await enter();
    sendCommandMock.mockResolvedValueOnce(agentOk({
      headers: { 'content-type': ['text/html'] }, body: '<html></html>' + ' '.repeat(70 * 1024),
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(502);
    expect(await res.text()).toMatch(/too large for the network proxy to rewrite/);
    expect(res.headers.get('x-breeze-tunnel-rewrite')).toBe('refused; reason=size');
    expect(oversizeMetricMock).toHaveBeenCalledWith('host', 'refuse');
    expect(metricMock).toHaveBeenCalledWith('host', 'dispatch_failed');
    warn.mockRestore();
  });

  it('drops a device-sent rewrite status header when the body is rewritten', async () => {
    const cookie = await enter();
    sendCommandMock.mockResolvedValueOnce(agentOk({
      headers: { 'content-type': ['text/html'], 'x-breeze-tunnel-rewrite': ['device'] }, body: '<html></html>',
    }));
    const res = await req('/', sameOrigin(cookie));
    expect(res.headers.get('x-breeze-tunnel-rewrite')).toBeNull();
  });

  it('passes a bodiless device status (204/304) through without a body', async () => {
    const cookie = await enter();
    sendCommandMock.mockResolvedValueOnce(agentOk({ status: 204, body: '' }));
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    sendCommandMock.mockResolvedValueOnce(agentOk({ status: 304, body: 'ignored' }));
    expect((await req('/', sameOrigin(cookie))).status).toBe(304);
  });

  it('502s an upstream status a Response cannot carry instead of throwing', async () => {
    const cookie = await enter();
    for (const status of [0, 99, 600, 101]) {
      sendCommandMock.mockResolvedValueOnce(agentOk({ status }));
      const res = await req('/', sameOrigin(cookie));
      expect(res.status, String(status)).toBe(502);
      expectBaseHeaders(res);
    }
  });

  it('an unexpected throw becomes a 500 with the host-mode headers and releases the slot', async () => {
    const cookie = await enter();
    sendCommandMock.mockRejectedValueOnce(new Error('boom'));
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('boom');
    expectBaseHeaders(res);
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(metricMock).toHaveBeenCalledWith('host', 'internal_error');
  });

  it('404s everything when host mode is off, with frame-ancestors none', async () => {
    delete process.env.TUNNEL_ORIGIN_TEMPLATE;
    __resetTunnelOriginConfigForTests();
    ticketOk();
    const res = await req('/__bz/enter?t=TKT');
    expect(res.status).toBe(404);
    expectBaseHeaders(res, null);
    expect(consumeWsTicketMock).not.toHaveBeenCalled();
  });

  it('404s a host that is not <uuid>.<suffix> on the configured port', async () => {
    for (const host of [`a.b.us.breezetunnel.test`, 'us.breezetunnel.test', `${TUNNEL_ID}.us.breezetunnel.test:8443`]) {
      expect((await req('/', { host, headers: { 'sec-fetch-site': 'same-origin' } })).status, host).toBe(404);
    }
  });
});

describe('budgets and metrics', () => {
  it('503s (not 429) when the rate budget store is unavailable, before dispatch', async () => {
    const cookie = await enter();
    rateMock.mockResolvedValueOnce({ ok: false, scope: 'unavailable', retryAfterSeconds: 5 });
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(sendCommandMock).not.toHaveBeenCalled();
    expect(metricMock).toHaveBeenCalledWith('host', 'budget_unavailable');
    expect(metricMock).not.toHaveBeenCalledWith('host', 'rate_limited');
  });

  it('429s with Retry-After when a rate budget is exhausted, before dispatch', async () => {
    const cookie = await enter();
    rateMock.mockResolvedValueOnce({ ok: false, scope: 'tunnel', retryAfterSeconds: 17 });
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('17');
    expectBaseHeaders(res);
    expect(sendCommandMock).not.toHaveBeenCalled();
    expect(slotMock).not.toHaveBeenCalled();
    expect(metricMock).toHaveBeenCalledWith('host', 'rate_limited');
    expect(rateMock).toHaveBeenCalledWith({ userId: USER_ID, tunnelId: TUNNEL_ID, agentId: AGENT_ID });
  });

  it('429s when the concurrency budget is full and releases the slot after dispatch', async () => {
    const cookie = await enter();
    slotMock.mockResolvedValueOnce({ ok: false, scope: 'agent', reason: 'busy' });
    const full = await req('/', sameOrigin(cookie));
    expect(full.status).toBe(429);
    expect(full.headers.get('retry-after')).toBe('1');
    expect(sendCommandMock).not.toHaveBeenCalled();
    await req('/', sameOrigin(cookie));
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it('waits for a tunnel slot on the request signal, so a client that leaves gives up its place', async () => {
    const cookie = await enter();
    await req('/', sameOrigin(cookie));
    expect(slotMock).toHaveBeenCalledWith(
      { userId: USER_ID, tunnelId: TUNNEL_ID, agentId: AGENT_ID },
      { signal: expect.any(AbortSignal) },
    );
  });

  it.each([
    ['timeout', 'queue_timeout'],
    ['queue_full', 'queue_full'],
  ] as const)('429s with Retry-After when the tunnel queue gives up (%s), counted apart from rate limiting', async (reason, outcome) => {
    const cookie = await enter();
    metricMock.mockClear();
    slotMock.mockResolvedValueOnce({ ok: false, scope: 'tunnel', reason });
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(429);
    expect(await res.text()).toBe('Too many concurrent requests');
    expect(res.headers.get('retry-after')).toBe('1');
    expect(sendCommandMock).not.toHaveBeenCalled();
    expect(metricMock).toHaveBeenCalledWith('host', outcome);
    expect(metricMock).not.toHaveBeenCalledWith('host', 'rate_limited');
  });

  it('a request whose client left while queued is not dispatched and not counted as rate limited', async () => {
    const cookie = await enter();
    metricMock.mockClear();
    slotMock.mockResolvedValueOnce({ ok: false, scope: 'tunnel', reason: 'aborted' });
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(499);
    expect(sendCommandMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
    expect(metricMock).toHaveBeenCalledWith('host', 'client_aborted');
    expect(metricMock).not.toHaveBeenCalledWith('host', 'rate_limited');
  });

  it('a slot granted just as the client left is released at once and nothing is dispatched', async () => {
    const cookie = await enter();
    metricMock.mockClear();
    const controller = new AbortController();
    slotMock.mockImplementationOnce(async () => {
      controller.abort(); // the client goes away while the request waited
      return { ok: true, release: releaseMock };
    });
    const res = await req('/', { ...sameOrigin(cookie), signal: controller.signal });
    expect(res.status).toBe(499);
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(sendCommandMock).not.toHaveBeenCalled();
    expect(metricMock).toHaveBeenCalledWith('host', 'client_aborted');
  });

  it('releases the slot when dispatch fails', async () => {
    const cookie = await enter();
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'timeout waiting for agent command result' });
    const res = await req('/', sameOrigin(cookie));
    expect(res.status).toBe(504);
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(metricMock).toHaveBeenCalledWith('host', 'dispatch_failed');
  });

  it('counts admission refusals, auth failures and successes by mode', async () => {
    await req('/', { headers: { 'sec-fetch-site': 'cross-site' } });
    await req('/', { headers: { 'sec-fetch-site': 'same-origin' } });
    const cookie = await enter();
    await req('/', sameOrigin(cookie));
    expect(metricMock).toHaveBeenCalledWith('host', 'admission_refused');
    expect(metricMock).toHaveBeenCalledWith('host', 'auth_failed');
    expect(metricMock).toHaveBeenCalledWith('host', 'proxied');
    expect(metricMock.mock.calls.every((c) => c[0] === 'host')).toBe(true);
  });
});

describe('a page the device did not answer', () => {
  const RAW = 'Get "http://192.168.1.50:80/": dial tcp 192.168.1.50:80: connect: connection refused';
  const MESSAGE = 'The device refused the connection. Nothing is listening on this port.';

  it.each(['iframe', 'document'])('a %s gets a static page under the host-mode frame rules', async (dest) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cookie = await enter(dest === 'document' ? 'tab' : 'frame');
    capturedUpdates = [];
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: RAW });
    const res = await req('/', sameOrigin(cookie, { 'sec-fetch-dest': dest }));
    expect(res.status).toBe(503);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const csp = res.headers.get('content-security-policy')!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`frame-ancestors ${ANCESTOR} 'self'`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await res.text();
    expect(html).toContain(MESSAGE);
    expect(html).not.toMatch(/<script|192\.168/);
    expect(warn).toHaveBeenCalledWith(`[tunnel-host] dispatch failed tunnel=${TUNNEL_ID} reason=target_refused`);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('192.168');
    warn.mockRestore();
  });

  it('a part of a page keeps plain text, and nothing is stored', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cookie = await enter();
    capturedUpdates = [];
    sendCommandMock.mockResolvedValueOnce({ status: 'failed', error: RAW });
    const res = await req('/logo.png', sameOrigin(cookie, { 'sec-fetch-dest': 'image' }));
    expect(res.status).toBe(502);
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    expectBaseHeaders(res);
    expect(await res.text()).toBe(MESSAGE);
    expect(capturedUpdates.filter((u) => 'errorMessage' in u)).toEqual([]);
    warn.mockRestore();
  });
});

describe('only the first page of the embedded frame stores what the device did', () => {
  const REFUSED = { status: 'failed', error: 'target_refused' };
  let cookie = '';
  /** One request of the browser, which takes over the cookie of the answer. */
  const ask = async (result: unknown, dest: string | null, path = '/') => {
    sendCommandMock.mockResolvedValueOnce(result);
    const res = await req(path, sameOrigin(cookie, dest ? { 'sec-fetch-dest': dest } : { accept: 'text/html' }));
    const next = (res.headers.get('set-cookie') ?? '').match(/(__Host-bzt(?:-top)?=[^;]+)/);
    if (next) cookie = next[1]!;
    return res;
  };
  const notes = () => capturedUpdates.filter((u) => 'errorMessage' in u);
  const start = async (context: 'frame' | 'tab' = 'frame') => {
    cookie = await enter(context);
    capturedUpdates = [];
  };
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['iframe', null])('the first page fails (Sec-Fetch-Dest %s)', async (dest) => {
    await start();
    await ask(REFUSED, dest);
    expect(notes()).toEqual([{ errorMessage: 'target_refused' }]);
  });

  it('the first page redirects and then fails', async () => {
    await start();
    expect((await ask(agentOk({ status: 302, headers: { location: ['/login'] } }), 'iframe')).status).toBe(302);
    expect(notes()).toEqual([]);
    await ask(REFUSED, 'iframe', '/login');
    expect(notes()).toEqual([{ errorMessage: 'target_refused' }]);
  });

  it('a part loaded before the first page was answered does not use the claim up', async () => {
    await start();
    await ask(agentOk(), 'image', '/logo.png');
    await ask(REFUSED, 'iframe');
    expect(notes()).toEqual([{ errorMessage: 'target_refused' }]);
  });

  it('an inner frame, or a link in the page, that fails later shows it where it happened and stores nothing', async () => {
    await start();
    expect((await ask(agentOk(), 'iframe')).status).toBe(200);
    expect(notes()).toEqual([{ errorMessage: null }]);
    for (const dest of ['iframe', 'frame']) {
      const res = await ask(REFUSED, dest, '/menu');
      expect(res.status).toBe(503);
      expect(res.headers.get('content-type')).toContain('text/html');
    }
    await ask(agentOk(), 'iframe', '/menu');
    expect(notes()).toEqual([{ errorMessage: null }]);
  });

  it('a frame of a frameset is never the first page', async () => {
    await start();
    await ask(REFUSED, 'frame');
    await ask(REFUSED, 'document');
    expect(notes()).toEqual([]);
  });

  it('a tab stores nothing, whatever it sends, and its ticket leaves the row\'s reason', async () => {
    cookie = await enter('tab');
    expect(notes()).toEqual([]);
    for (const dest of ['document', 'iframe', null]) await ask(REFUSED, dest);
    await ask(agentOk(), 'document');
    expect(notes()).toEqual([]);
  });

  it('a retry after a failed first page is a first page again, and starts without the old code', async () => {
    await start();
    await ask(REFUSED, 'iframe');
    capturedUpdates = [];
    cookie = await enter();
    expect(notes()).toHaveLength(1);
    capturedUpdates = [];
    await ask({ status: 'failed', error: 'target_timeout' }, 'iframe');
    expect(notes()).toEqual([{ errorMessage: 'target_timeout' }]);
  });

  it('a cookie signed before the claim existed stores nothing', async () => {
    cookie = `__Host-bzt=${await signTunnelCookie(USER_ID, TUNNEL_ID, { audience: HOST_COOKIE_AUDIENCE, context: 'frame' })}`;
    await ask(REFUSED, 'iframe');
    expect(notes()).toEqual([]);
  });

  it('a browser that leaves while the device is asked stores nothing', async () => {
    await start();
    const browser = new AbortController();
    sendCommandMock.mockImplementationOnce(async () => { browser.abort(); return REFUSED; });
    await req('/', { ...sameOrigin(cookie, { 'sec-fetch-dest': 'iframe' }), signal: browser.signal });
    expect(sendCommandMock).toHaveBeenCalled();
    expect(notes()).toEqual([]);
  });
});

describe('a page that is refused, or whose answer cannot be passed on', () => {
  const answer = (headers: Record<string, string[]>, text: string) => agentOk({ headers, body: text });
  /** What is refused, with the text a person has to be able to read. */
  const cases: Array<[string, () => void, string]> = [
    ['the bridge agent is offline', () => { joinRow = { ...row(), device: { ...row().device, status: 'offline' } }; }, 'Bridge agent offline'],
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
    ['the answer has no usable status', () => { sendCommandMock.mockResolvedValueOnce(agentOk({ status: 101 })); }, 'Malformed upstream response'],
  ];
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it.each(cases)('%s: a page is told so with a status a CDN passes on, a part of one keeps 502', async (name, arrange, message) => {
    const cookie = await enter();
    for (const dest of ['iframe', 'document', 'frame']) {
      arrange();
      const page = await req('/', sameOrigin(cookie, { 'sec-fetch-dest': dest }));
      expect(page.status).toBe(503);
      expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(page.headers.get('content-security-policy')).toMatch(/^default-src 'none'; .*frame-ancestors /);
      expect(page.headers.get('cache-control')).toBe('no-store');
      expect(page.headers.get('x-breeze-tunnel-rewrite')).toBe(name.includes('too large') ? 'refused; reason=size' : null);
      expect(await page.text()).toContain(`<h1>${message}`);
    }
    arrange();
    const part = await req('/', sameOrigin(cookie, { 'sec-fetch-dest': 'empty' }));
    expect(part.status).toBe(502);
    expect(part.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await part.text()).toContain(message);
  });

  it.each([
    [403, 'permission_denied'], [503, 'authorization_unavailable'],
  ])('another denial keeps its status and text, also for a page: %i %s', async (status, reason) => {
    const cookie = await enter();
    authorizeContinuationMock.mockResolvedValueOnce({ ok: false, status, reason });
    const res = await req('/', sameOrigin(cookie, { 'sec-fetch-dest': 'iframe' }));
    expect(res.status).toBe(status);
    expect(await res.text()).toBe('Access denied');
  });
});
