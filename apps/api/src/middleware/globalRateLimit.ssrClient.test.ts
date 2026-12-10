import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// The portal renders pages on its server and calls the API over the internal
// network. These tests use the REAL client-address logic (services/clientIp,
// services/requestTransport) and the in-memory bucket fallback, so they show
// which bucket a portal server-side call actually spends.
vi.mock('../services/redis', () => ({ getRedis: vi.fn(() => null) }));
vi.mock('../services/rate-limit', () => ({ rateLimiter: vi.fn() }));
// Name resolution for PORTAL_SSR_RELAY_HOSTS: the Docker service name resolves
// to the portal container's current address.
const dnsMocks = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup: dnsMocks.lookup, default: { lookup: dnsMocks.lookup } }));
// The API's own network interfaces: a resolved portal address is accepted only
// inside one of these subnets.
const osMocks = vi.hoisted(() => ({ interfaces: {} as Record<string, unknown[]> }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const networkInterfaces = () => osMocks.interfaces;
  return { ...actual, networkInterfaces, default: { ...actual, networkInterfaces } };
});

import { __resetInMemoryCountersForTests, globalRateLimit } from './globalRateLimit';
import { __resetPortalRelayCacheForTests } from '../services/requestTransport';

const CADDY = '172.30.0.11';
const PORTAL = '172.30.0.12';
// The bridge network's gateway: what a published port behind address-rewriting
// NAT looks like to the API.
const GATEWAY = '172.30.0.1';
// Another container on the same network (worker, web, billing ...).
const OTHER_SERVICE = '172.30.0.30';

const ENV_KEYS = [
  'NODE_ENV',
  'TRUST_PROXY_HEADERS',
  'TRUSTED_PROXY_CIDRS',
  'INTERNAL_SERVICE_CIDRS',
  'INTERNAL_API_HOSTS',
  'TRUST_CF_CONNECTING_IP',
  'E2E_MODE',
  'PORTAL_SSR_RELAY_HOSTS',
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function app() {
  const a = new Hono();
  a.use('*', globalRateLimit({ limit: 2, windowSeconds: 60 }));
  a.get('/api/v1/portal/dashboard', (c) => c.json({ ok: true }));
  return a;
}

function call(
  a: Hono,
  socketPeer: string,
  headers: Record<string, string>,
) {
  return a.request(
    'http://api:3001/api/v1/portal/dashboard',
    { headers: { host: 'api:3001', ...headers } },
    { incoming: { socket: { remoteAddress: socketPeer } } } as never,
  );
}

/** A portal server-side call relaying the request it received. */
function portalCall(a: Hono, relayedPeer: string, relayedForwardedFor?: string) {
  const headers: Record<string, string> = { 'x-breeze-ssr-peer': relayedPeer };
  if (relayedForwardedFor !== undefined) headers['x-breeze-ssr-x-forwarded-for'] = relayedForwardedFor;
  return call(a, PORTAL, headers);
}

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.NODE_ENV = 'production';
  process.env.TRUST_PROXY_HEADERS = 'true';
  process.env.TRUSTED_PROXY_CIDRS = `${CADDY}/32`;
  process.env.INTERNAL_SERVICE_CIDRS = '172.30.0.0/24';
  process.env.PORTAL_SSR_RELAY_HOSTS = 'portal';
  dnsMocks.lookup.mockReset();
  dnsMocks.lookup.mockImplementation(async (host: string) => {
    if (host === 'portal') return [{ address: PORTAL, family: 4 }];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  });
  osMocks.interfaces = {
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true, cidr: '127.0.0.1/8' }],
    eth0: [{ address: '172.30.0.5', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '172.30.0.5/24' }],
  };
  __resetPortalRelayCacheForTests();
  __resetInMemoryCountersForTests();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('global rate limit for portal server-side calls', () => {
  it('charges each end client its own bucket, so one busy client does not refuse another', async () => {
    const a = app();
    expect((await portalCall(a, CADDY, '203.0.113.7')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.7')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.7')).status).toBe(429);

    expect((await portalCall(a, CADDY, '203.0.113.8')).status).toBe(200);
  });

  it('shares the bucket a direct call from the same client spends through the proxy', async () => {
    const a = app();
    expect((await call(a, CADDY, { 'x-forwarded-for': '203.0.113.9' })).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.9')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.9')).status).toBe(429);
  });

  it('ignores a relayed forwarded address when the portal was not reached through a trusted proxy', async () => {
    const a = app();
    // A caller reaching the portal directly can write any X-Forwarded-For; the
    // bucket is the address the portal's socket saw.
    expect((await portalCall(a, '198.51.100.9', '203.0.113.21')).status).toBe(200);
    expect((await portalCall(a, '198.51.100.9', '203.0.113.22')).status).toBe(200);
    expect((await portalCall(a, '198.51.100.9', '203.0.113.23')).status).toBe(429);
  });

  it('ignores relayed headers that arrive through the proxy rather than from an internal service', async () => {
    const a = app();
    for (const claimed of ['203.0.113.31', '203.0.113.32']) {
      const res = await call(a, CADDY, {
        'x-forwarded-for': '203.0.113.30',
        'x-breeze-ssr-peer': CADDY,
        'x-breeze-ssr-x-forwarded-for': claimed,
      });
      expect(res.status).toBe(200);
    }
    const third = await call(a, CADDY, {
      'x-forwarded-for': '203.0.113.30',
      'x-breeze-ssr-peer': CADDY,
      'x-breeze-ssr-x-forwarded-for': '203.0.113.33',
    });
    expect(third.status).toBe(429);
  });

  it('ignores relayed headers on an internal call that also carries a client-address header', async () => {
    const a = app();
    for (const claimed of ['203.0.113.41', '203.0.113.42']) {
      const res = await call(a, PORTAL, {
        'x-forwarded-for': '203.0.113.40',
        'x-breeze-ssr-peer': CADDY,
        'x-breeze-ssr-x-forwarded-for': claimed,
      });
      expect(res.status).toBe(200);
    }
    const third = await call(a, PORTAL, {
      'x-forwarded-for': '203.0.113.40',
      'x-breeze-ssr-peer': CADDY,
      'x-breeze-ssr-x-forwarded-for': '203.0.113.43',
    });
    expect(third.status).toBe(429);
  });

  it('keeps the one shared bucket when the portal relay address is not configured', async () => {
    delete process.env.PORTAL_SSR_RELAY_HOSTS;
    const a = app();
    expect((await portalCall(a, CADDY, '203.0.113.51')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.52')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.53')).status).toBe(429);
  });

  it('keeps the one shared bucket when the portal relay setting is empty', async () => {
    process.env.PORTAL_SSR_RELAY_HOSTS = '';
    const a = app();
    expect((await portalCall(a, CADDY, '203.0.113.54')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.55')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.56')).status).toBe(429);
  });

  it('ignores relayed headers from the network gateway', async () => {
    const a = app();
    for (const claimed of ['203.0.113.91', '203.0.113.92']) {
      expect((await call(a, GATEWAY, { 'x-breeze-ssr-peer': claimed })).status).toBe(200);
    }
    expect((await call(a, GATEWAY, { 'x-breeze-ssr-peer': '203.0.113.93' })).status).toBe(429);
  });

  it('ignores relayed headers from another internal address that is not the portal', async () => {
    const a = app();
    for (const claimed of ['203.0.113.94', '203.0.113.95']) {
      const res = await call(a, OTHER_SERVICE, { 'x-breeze-ssr-peer': CADDY, 'x-breeze-ssr-x-forwarded-for': claimed });
      expect(res.status).toBe(200);
    }
    const third = await call(a, OTHER_SERVICE, { 'x-breeze-ssr-peer': CADDY, 'x-breeze-ssr-x-forwarded-for': '203.0.113.96' });
    expect(third.status).toBe(429);
  });

  it('honours the portal address even when it reaches the API as an IPv4-mapped IPv6 peer', async () => {
    const a = app();
    const mapped = (claimed: string) =>
      call(a, `::ffff:${PORTAL}`, { 'x-breeze-ssr-peer': CADDY, 'x-breeze-ssr-x-forwarded-for': claimed });
    expect((await mapped('203.0.113.97')).status).toBe(200);
    expect((await mapped('203.0.113.97')).status).toBe(200);
    expect((await mapped('203.0.113.97')).status).toBe(429);
    expect((await mapped('203.0.113.98')).status).toBe(200);
  });

  it('ignores ranges in the portal relay setting', async () => {
    process.env.PORTAL_SSR_RELAY_HOSTS = '172.30.0.0/24';
    const a = app();
    expect((await portalCall(a, CADDY, '203.0.113.101')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.102')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.103')).status).toBe(429);
  });

  it('accepts an exact address in the portal relay setting without a name lookup', async () => {
    process.env.PORTAL_SSR_RELAY_HOSTS = PORTAL;
    const a = app();
    expect((await portalCall(a, CADDY, '203.0.113.111')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.112')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.113')).status).toBe(200);
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it('keeps the one shared bucket when the portal name does not resolve', async () => {
    process.env.PORTAL_SSR_RELAY_HOSTS = 'no-such-portal';
    const a = app();
    expect((await portalCall(a, CADDY, '203.0.113.114')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.115')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.116')).status).toBe(429);
  });

  it('bounds name lookups when other peers send relay headers', async () => {
    const a = app();
    for (let i = 0; i < 20; i++) {
      await call(a, OTHER_SERVICE, { 'x-breeze-ssr-peer': `203.0.113.${120 + i}` });
    }
    expect(dnsMocks.lookup.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('follows the portal to a new address once its cached address is stale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
      const a = app();
      expect((await portalCall(a, CADDY, '203.0.113.141')).status).toBe(200);
      // The portal container is recreated with another address.
      const moved = '172.30.0.40';
      dnsMocks.lookup.mockImplementation(async () => [{ address: moved, family: 4 }]);
      vi.setSystemTime(new Date('2026-12-05T00:05:00Z'));
      const fromMoved = (claimed: string) =>
        call(a, moved, { 'x-breeze-ssr-peer': CADDY, 'x-breeze-ssr-x-forwarded-for': claimed });
      expect((await fromMoved('203.0.113.142')).status).toBe(200);
      expect((await fromMoved('203.0.113.143')).status).toBe(200);
      expect((await fromMoved('203.0.113.144')).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('honours the portal address without depending on the internal-service range', async () => {
    delete process.env.INTERNAL_SERVICE_CIDRS;
    const a = app();
    expect((await portalCall(a, CADDY, '203.0.113.104')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.105')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.106')).status).toBe(200);
  });

  it('never honours relayed headers from a trusted proxy, even if it is also named as the portal', async () => {
    process.env.PORTAL_SSR_RELAY_HOSTS = CADDY;
    const a = app();
    for (const claimed of ['203.0.113.107', '203.0.113.108']) {
      expect((await call(a, CADDY, { 'x-breeze-ssr-peer': claimed })).status).toBe(200);
    }
    expect((await call(a, CADDY, { 'x-breeze-ssr-peer': '203.0.113.109' })).status).toBe(429);
  });

  it('uses only the relayed peer when forwarded headers are not trusted at all', async () => {
    process.env.TRUST_PROXY_HEADERS = 'false';
    const a = app();
    expect((await portalCall(a, CADDY, '203.0.113.61')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.62')).status).toBe(200);
    expect((await portalCall(a, CADDY, '203.0.113.63')).status).toBe(429);
  });

  it('falls back to the relayed peer when a trusted proxy sent no forwarded address', async () => {
    const a = app();
    expect((await portalCall(a, CADDY)).status).toBe(200);
    expect((await portalCall(a, CADDY)).status).toBe(200);
    expect((await portalCall(a, CADDY)).status).toBe(429);
    expect((await portalCall(a, CADDY, '203.0.113.71')).status).toBe(200);
  });

  it('ignores a relayed peer that is not an IP address', async () => {
    const a = app();
    expect((await portalCall(a, 'not-an-ip', '203.0.113.81')).status).toBe(200);
    expect((await portalCall(a, 'also-not', '203.0.113.82')).status).toBe(200);
    expect((await portalCall(a, 'nope', '203.0.113.83')).status).toBe(429);
  });
});

describe('portal name lookups', () => {
  const failingLookup = async (host: string) => {
    throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${host}`), { code: 'EAI_AGAIN' });
  };
  const hangingLookup = () => new Promise<never>(() => {});

  /** Three portal calls for three different visitors: all 200 only if each has its own bucket. */
  async function threeVisitors(a: Hono, peer: string, base: number): Promise<number[]> {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await call(a, peer, { 'x-breeze-ssr-peer': CADDY, 'x-breeze-ssr-x-forwarded-for': `203.0.113.${base + i}` });
      statuses.push(res.status);
    }
    return statuses;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps honouring the portal at its last good address when a later lookup fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
    const a = app();
    expect(await threeVisitors(a, PORTAL, 10)).toEqual([200, 200, 200]);
    dnsMocks.lookup.mockImplementation(failingLookup);
    vi.setSystemTime(new Date('2026-12-05T00:02:00Z'));
    expect(await threeVisitors(a, PORTAL, 20)).toEqual([200, 200, 200]);
    vi.setSystemTime(new Date('2026-12-05T00:04:30Z'));
    expect(await threeVisitors(a, PORTAL, 30)).toEqual([200, 200, 200]);
  });

  it('drops the last good address as soon as a lookup says the name no longer exists', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
    const a = app();
    expect(await threeVisitors(a, PORTAL, 35)).toEqual([200, 200, 200]);
    dnsMocks.lookup.mockImplementation(async (host: string) => {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    });
    vi.setSystemTime(new Date('2026-12-05T00:01:30Z'));
    // This call starts the refresh; the answer it brings back removes the portal.
    await call(a, PORTAL, { 'x-breeze-ssr-peer': CADDY, 'x-breeze-ssr-x-forwarded-for': '203.0.113.38' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    __resetInMemoryCountersForTests();
    expect(await threeVisitors(a, PORTAL, 36)).toEqual([200, 200, 429]);
  });

  it('stops honouring the last good address after lookups have failed for too long', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
    const a = app();
    expect(await threeVisitors(a, PORTAL, 40)).toEqual([200, 200, 200]);
    dnsMocks.lookup.mockImplementation(failingLookup);
    vi.setSystemTime(new Date('2026-12-05T00:06:00Z'));
    expect(await threeVisitors(a, PORTAL, 50)).toEqual([200, 200, 429]);
  });

  it('answers a portal call within the lookup time bound when the first lookup hangs', async () => {
    dnsMocks.lookup.mockImplementation(hangingLookup);
    const a = app();
    const started = performance.now();
    // No good answer yet: the call waits at most the bound, then is charged
    // to the shared bucket.
    expect(await threeVisitors(a, PORTAL, 60)).toEqual([200, 200, 429]);
    expect(performance.now() - started).toBeLessThan(2500);
    // One lookup is kept running at a time, however many calls wait on it.
    expect(dnsMocks.lookup.mock.calls.length).toBe(1);
  });

  it('does not wait on a refresh when a good answer is cached', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
    const a = app();
    expect(await threeVisitors(a, PORTAL, 70)).toEqual([200, 200, 200]);
    dnsMocks.lookup.mockImplementation(hangingLookup);
    vi.setSystemTime(new Date('2026-12-05T00:02:00Z'));
    const started = performance.now();
    expect(await threeVisitors(a, PORTAL, 80)).toEqual([200, 200, 200]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('never looks up the portal name for a request without relay headers, even while lookups hang', async () => {
    dnsMocks.lookup.mockImplementation(hangingLookup);
    const a = app();
    const started = performance.now();
    expect((await call(a, CADDY, { 'x-forwarded-for': '203.0.113.90' })).status).toBe(200);
    expect((await call(a, OTHER_SERVICE, {})).status).toBe(200);
    expect(performance.now() - started).toBeLessThan(500);
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it('ignores a portal name that resolves outside the API\'s own subnets', async () => {
    const lanHost = '192.168.1.50';
    dnsMocks.lookup.mockImplementation(async () => [{ address: lanHost, family: 4 }]);
    const a = app();
    expect(await threeVisitors(a, lanHost, 100)).toEqual([200, 200, 429]);
  });

  it('keeps the newer portal address when a lookup given up on finishes after its replacement', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
    let finishFirst: (answers: Array<{ address: string; family: number }>) => void = () => {};
    dnsMocks.lookup.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
    const a = app();
    // The first lookup hangs; this call is charged to the shared bucket.
    await call(a, PORTAL, { 'x-breeze-ssr-peer': CADDY, 'x-breeze-ssr-x-forwarded-for': '203.0.113.140' });
    const moved = '172.30.0.42';
    dnsMocks.lookup.mockImplementation(async () => [{ address: moved, family: 4 }]);
    // Past the point where the hanging lookup is given up on: a new one runs
    // and finds the portal at its new address.
    vi.setSystemTime(new Date('2026-12-05T00:00:31Z'));
    await call(a, moved, { 'x-breeze-ssr-peer': CADDY, 'x-breeze-ssr-x-forwarded-for': '203.0.113.141' });
    // The abandoned lookup now finishes with the old address.
    finishFirst([{ address: PORTAL, family: 4 }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    __resetInMemoryCountersForTests();
    expect(await threeVisitors(a, moved, 150)).toEqual([200, 200, 200]);
    expect(await threeVisitors(a, PORTAL, 160)).toEqual([200, 200, 429]);
  });

  it('honours a recreated portal at its new address on its first call once the last lookup is 10 s old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
    const a = app();
    expect(await threeVisitors(a, PORTAL, 110)).toEqual([200, 200, 200]);
    const moved = '172.30.0.41';
    dnsMocks.lookup.mockImplementation(async () => [{ address: moved, family: 4 }]);
    vi.setSystemTime(new Date('2026-12-05T00:00:15Z'));
    expect(await threeVisitors(a, moved, 120)).toEqual([200, 200, 200]);
    // The old address is no longer the portal once the new answer is in.
    expect(await threeVisitors(a, PORTAL, 130)).toEqual([200, 200, 429]);
  });
});
