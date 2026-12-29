import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// Hoisted so individual tests can flip between the in-memory fallback
// (getRedis -> null) and the Redis-backed path that production actually runs.
const mocks = vi.hoisted(() => ({
  getRedis: vi.fn<() => unknown>(() => null),
  rateLimiter: vi.fn(),
}));

vi.mock('../services/redis', () => ({
  getRedis: mocks.getRedis,
}));

vi.mock('../services/rate-limit', () => ({
  rateLimiter: mocks.rateLimiter,
}));

// Only the IP SOURCE is stubbed. rateLimitIpKey (the IPv6 /64 bucket folding
// the middleware applies to the key) is the real implementation, so these
// tests exercise the actual key derivation.
vi.mock('../services/clientIp', async () => {
  const actual = await vi.importActual<typeof import('../services/clientIp')>('../services/clientIp');
  return {
    ...actual,
    getTrustedClientIp: vi.fn(() => 'global-rate-limit-test'),
  };
});

const TEST_IP = 'global-rate-limit-test';

import {
  __resetInMemoryCountersForTests,
  __resetSkipPrefixesForTests,
  globalRateLimit,
  ISOLATED_BUCKETS,
  TUNNEL_HOST_BUCKET,
  registerGlobalRateLimitSkipPrefix,
} from './globalRateLimit';

beforeEach(() => {
  __resetSkipPrefixesForTests();
  __resetInMemoryCountersForTests();
  // Default to the in-memory fallback; the Redis-path tests opt in.
  mocks.getRedis.mockReturnValue(null);
  mocks.rateLimiter.mockReset();
});

describe('globalRateLimit', () => {
  it('skips registered extension agent prefixes', async () => {
    registerGlobalRateLimitSkipPrefix('/api/v1/demo/agent/');
    const app = new Hono();
    app.use('*', globalRateLimit({ limit: 1, windowSeconds: 60 }));
    app.post('/api/v1/demo/agent/batch', (c) => c.json({ ok: true }));

    await app.request('/api/v1/demo/agent/batch', { method: 'POST' });
    const res = await app.request('/api/v1/demo/agent/batch', { method: 'POST' });

    expect(res.status).toBe(200);
  });

  it('resets registered prefixes while preserving built-in prefixes', async () => {
    registerGlobalRateLimitSkipPrefix('/api/v1/demo/agent/');
    __resetSkipPrefixesForTests();

    const app = new Hono();
    app.use('*', globalRateLimit({ limit: 1, windowSeconds: 60 }));
    app.post('/api/v1/demo/agent/batch', (c) => c.json({ ok: true }));
    app.post('/api/v1/agents/batch', (c) => c.json({ ok: true }));

    await app.request('/api/v1/demo/agent/batch', { method: 'POST' });
    const limited = await app.request('/api/v1/demo/agent/batch', { method: 'POST' });
    const builtIn = await app.request('/api/v1/agents/batch', { method: 'POST' });

    expect(limited.status).toBe(429);
    expect(builtIn.status).toBe(200);
  });
});

// Issue #3041: the remote-desktop viewer polls /viewer/session while waiting
// for the agent's WebRTC answer. Those polls used to share the per-IP bucket
// with everything else, so a session that died mid-poll could 429 the
// operator's own dashboard and auth calls and bounce them to the login screen.
describe('globalRateLimit — isolated desktop-ws bucket', () => {
  const VIEWER_PATH = '/api/v1/desktop-ws/00000000-0000-0000-0000-000000000000/viewer/session';

  function buildApp(options?: Parameters<typeof globalRateLimit>[0]) {
    const app = new Hono();
    app.use('*', globalRateLimit(options));
    app.get(VIEWER_PATH, (c) => c.json({ ok: true }));
    app.get('/api/v1/devices', (c) => c.json({ ok: true }));
    app.post('/api/v1/auth/refresh', (c) => c.json({ ok: true }));
    return app;
  }

  it('ships with /api/v1/desktop-ws/ isolated by default', () => {
    expect(ISOLATED_BUCKETS.some((b) => b.prefix === '/api/v1/desktop-ws/')).toBe(true);
  });

  it('does not let viewer polls drain the shared bucket', async () => {
    // Shared budget of 2, but 20 viewer polls — far past what the shared
    // bucket would tolerate if they were metered together.
    const app = buildApp({ limit: 2, windowSeconds: 60 });

    for (let i = 0; i < 20; i++) {
      const poll = await app.request(VIEWER_PATH);
      expect(poll.status).toBe(200);
    }

    // The dashboard and the token refresh must still have their full budget.
    expect((await app.request('/api/v1/devices')).status).toBe(200);
    expect((await app.request('/api/v1/auth/refresh', { method: 'POST' })).status).toBe(200);
  });

  it('still caps viewer traffic — isolation is not exemption', async () => {
    const app = buildApp({
      limit: 100,
      windowSeconds: 60,
      isolatedBuckets: [{ prefix: '/api/v1/desktop-ws/', name: 'desktopws-test', limit: 2 }],
    });

    expect((await app.request(VIEWER_PATH)).status).toBe(200);
    expect((await app.request(VIEWER_PATH)).status).toBe(200);

    const throttled = await app.request(VIEWER_PATH);
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get('Retry-After')).toBe('60');
    expect(throttled.headers.get('X-RateLimit-Limit')).toBe('2');
  });

  // Production always has Redis, so the in-memory assertions above exercise the
  // fallback rather than the real path. Pin the key/limit actually handed to the
  // Redis limiter too.
  it('hands the isolated key and limit to the Redis limiter', async () => {
    const fakeRedis = { marker: 'redis' };
    mocks.getRedis.mockReturnValue(fakeRedis);
    mocks.rateLimiter.mockResolvedValue({
      allowed: true,
      remaining: 599,
      resetAt: new Date(Date.now() + 60_000),
    });
    const app = buildApp({ limit: 300, windowSeconds: 60 });

    await app.request(VIEWER_PATH);
    expect(mocks.rateLimiter).toHaveBeenCalledWith(
      fakeRedis,
      `global:desktopws:${TEST_IP}`,
      600,
      60,
    );

    mocks.rateLimiter.mockClear();
    await app.request('/api/v1/devices');
    expect(mocks.rateLimiter).toHaveBeenCalledWith(
      fakeRedis,
      `global:${TEST_IP}`,
      300,
      60,
    );
  });

  // Prod 2026-11-04: one operator opening ~7 device detail pages in 80 s
  // (each fans out ~15 reads plus the shell's partners/me, ws-ticket, feature
  // flags) sent 328 dashboard requests in a minute and tripped the old 300
  // cap. 600 keeps the runaway-client ceiling at ~10 req/s while leaving room
  // for an ordinary browsing burst.
  it('defaults the shared bucket to 600 requests per minute', async () => {
    const fakeRedis = { marker: 'redis' };
    mocks.getRedis.mockReturnValue(fakeRedis);
    mocks.rateLimiter.mockResolvedValue({
      allowed: true,
      remaining: 599,
      resetAt: new Date(Date.now() + 60_000),
    });
    const app = new Hono();
    app.use('*', globalRateLimit());
    app.get('/api/v1/devices', (c) => c.json({ ok: true }));

    await app.request('/api/v1/devices');
    expect(mocks.rateLimiter).toHaveBeenCalledWith(fakeRedis, `global:${TEST_IP}`, 600, 60);
  });

  it('exhausting the shared bucket does not throttle viewer traffic', async () => {
    const app = buildApp({ limit: 1, windowSeconds: 60 });

    expect((await app.request('/api/v1/devices')).status).toBe(200);
    expect((await app.request('/api/v1/devices')).status).toBe(429);

    // An in-flight remote session must survive an unrelated dashboard burst.
    expect((await app.request(VIEWER_PATH)).status).toBe(200);
  });
});

// D13: the bare-metal-recovery helper fetches ONE object per file through
// /backup/bmr/recover/download, so a 10k-file server would blow through the
// shared 600/min budget in about a minute. Only the download route is
// isolated — /recover/authenticate and /recover/complete deliberately keep
// the shared budget (they're low-volume, human-in-the-loop calls, and each
// already carries its own tighter per-route limiter).
describe('globalRateLimit — isolated bmr recovery download bucket', () => {
  const DOWNLOAD_PATH = '/api/v1/backup/bmr/recover/download?path=snapshots/snap-1/manifest.json';
  const AUTH_PATH = '/api/v1/backup/bmr/recover/authenticate';
  const COMPLETE_PATH = '/api/v1/backup/bmr/recover/complete';

  function buildApp(options?: Parameters<typeof globalRateLimit>[0]) {
    const app = new Hono();
    app.use('*', globalRateLimit(options));
    app.get('/api/v1/backup/bmr/recover/download', (c) => c.json({ ok: true }));
    app.post('/api/v1/backup/bmr/recover/authenticate', (c) => c.json({ ok: true }));
    app.post('/api/v1/backup/bmr/recover/complete', (c) => c.json({ ok: true }));
    app.get('/api/v1/devices', (c) => c.json({ ok: true }));
    return app;
  }

  it('does not let download polling drain the shared bucket', async () => {
    // Shared budget of 2, but 20 download requests — far past what the shared
    // bucket would tolerate if they were metered together. Uses the default
    // ISOLATED_BUCKETS (not overridden), so this exercises the real 12,000
    // bmrrecover limit, not a test-shrunk one.
    const app = buildApp({ limit: 2, windowSeconds: 60 });

    for (let i = 0; i < 20; i++) {
      const res = await app.request(DOWNLOAD_PATH);
      expect(res.status).toBe(200);
    }

    // The dashboard must still have its full shared budget — proves download
    // traffic spent its own bucket, not the shared one.
    expect((await app.request('/api/v1/devices')).status).toBe(200);
  });

  it('meters authenticate/complete against the SHARED bucket, not the isolated one', async () => {
    const app = buildApp({ limit: 1, windowSeconds: 60 });

    // Exhausts the shared budget of 1.
    expect((await app.request(AUTH_PATH, { method: 'POST' })).status).toBe(200);

    // complete is a DIFFERENT path under the same shared bucket — it must be
    // throttled too, proving neither authenticate nor complete has its own
    // isolated bucket the way download does.
    const throttled = await app.request(COMPLETE_PATH, { method: 'POST' });
    expect(throttled.status).toBe(429);
  });
});

describe('ISOLATED_BUCKETS pins', () => {
  it('meters public agreement signing links in their own small per-IP bucket (#9075 W2b)', async () => {
    const { ISOLATED_BUCKETS } = await import('./globalRateLimit');
    expect(ISOLATED_BUCKETS).toContainEqual({ prefix: '/api/v1/agreements/public/', name: 'agreementpublic', limit: 60 });
    // Only the public sub-path; nothing staff-facing shares it.
    expect(ISOLATED_BUCKETS.some((b) => '/api/v1/contracts/agreement-requests/x'.startsWith(b.prefix))).toBe(false);
  });

  it('meters EDR vendor push deliveries in their own per-IP bucket (W03 PR-B)', async () => {
    const { ISOLATED_BUCKETS } = await import('./globalRateLimit');
    expect(ISOLATED_BUCKETS).toContainEqual({ prefix: '/api/v1/webhooks/edr/', name: 'edrwebhook', limit: 1200 });
    // The org webhook CRUD router keeps the shared budget.
    expect(ISOLATED_BUCKETS.some((b) => '/api/v1/webhooks/abc'.startsWith(b.prefix))).toBe(false);
  });

  it('meters flow webhook deliveries in their own per-IP bucket (W05)', async () => {
    const { ISOLATED_BUCKETS } = await import('./globalRateLimit');
    expect(ISOLATED_BUCKETS).toContainEqual({ prefix: '/api/v1/webhooks/flows/', name: 'flowwebhook', limit: 1200 });
    expect(ISOLATED_BUCKETS.some((b) => '/api/v1/flows/abc'.startsWith(b.prefix))).toBe(false);
  });

  it('meters portal SCIM provisioning in its own per-IP bucket (W9 #11386, D9)', async () => {
    const { ISOLATED_BUCKETS } = await import('./globalRateLimit');
    expect(ISOLATED_BUCKETS).toContainEqual({ prefix: '/api/v1/scim/', name: 'scim', limit: 6000 });
    expect(ISOLATED_BUCKETS.some((b) => '/api/v1/scim/portal/v2/Users'.startsWith(b.prefix) && b.name === 'scim')).toBe(true);
  });

  it('meters bare-metal recovery object downloads separately from the shared 600/min budget (D13)', async () => {
    const { ISOLATED_BUCKETS } = await import('./globalRateLimit');
    const bucket = ISOLATED_BUCKETS.find((b) => b.prefix === '/api/v1/backup/bmr/recover/download');
    // authenticate/complete must NOT inherit the wide budget.
    expect(ISOLATED_BUCKETS.some((b) => '/api/v1/backup/bmr/recover/authenticate'.startsWith(b.prefix))).toBe(false);
    // A 10k-file recovery fetches one object per file from a single IP; the
    // per-token limiter inside the route already bounds abuse.
    expect(bucket).toBeDefined();
    expect(bucket!.limit).toBeGreaterThanOrEqual(10_000);
  });
  it('meters tunnel-host traffic in its own bucket, never the shared dashboard bucket', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      if (c.req.header('x-test-tunnel') === '1') c.set('tunnelSurface', true);
      return next();
    });
    app.use('*', globalRateLimit({ limit: 2, windowSeconds: 60 }));
    app.get('*', (c) => c.text('ok'));

    for (let i = 0; i < 5; i += 1) {
      expect((await app.request('/any/device/path.js', { headers: { 'x-test-tunnel': '1' } })).status).toBe(200);
    }
    expect((await app.request('/api/v1/dashboard')).status).toBe(200);
    expect((await app.request('/api/v1/dashboard')).status).toBe(200);
    expect((await app.request('/api/v1/dashboard')).status).toBe(429);
  });
  // #14533: a proxy with several API upstreams checks this path on every
  // upstream every few seconds, from its own address. Metered, a full bucket
  // would take every upstream out of the rotation at once.
  it.each(['/health', '/ready', '/health/serving'])('never meters the probe %s on an app host', async (path) => {
    const app = new Hono();
    app.use('*', globalRateLimit({ limit: 1, windowSeconds: 60 }));
    app.get('*', (c) => c.text('ok'));
    for (let i = 0; i < 5; i += 1) expect((await app.request(path)).status).toBe(200);
  });
  it.each(['/health', '/api/v1/agents/x'])('never path-skips tunnel-surface requests (%s) but still skips them on app hosts', async (path) => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      if (c.req.header('x-test-tunnel') === '1') c.set('tunnelSurface', true);
      return next();
    });
    app.use('*', globalRateLimit({ limit: 2, windowSeconds: 60 }));
    app.get('*', (c) => c.text('ok'));
    let last = 0;
    for (let i = 0; i < TUNNEL_HOST_BUCKET.limit; i += 1) {
      last = (await app.request(path, { headers: { 'x-test-tunnel': '1' } })).status;
      expect(last).toBe(200);
    }
    expect((await app.request(path, { headers: { 'x-test-tunnel': '1' } })).status).toBe(429);
    // App host: the same path stays unmetered.
    for (let i = 0; i < 5; i += 1) expect((await app.request(path)).status).toBe(200);
  });
});


describe('globalRateLimit — public trust pages (spec trust-center §8, §10)', () => {
  afterEach(() => { __resetSkipPrefixesForTests(); });

  it('the SSR card prefix is not counted once registered (as index.ts does)', async () => {
    registerGlobalRateLimitSkipPrefix('/api/v1/trust/card/');
    const app = new Hono();
    app.use('*', globalRateLimit({ limit: 1, windowSeconds: 60 }));
    app.get('/api/v1/trust/card/:p/:o', (c) => c.json({ ok: true }));
    app.get('/api/v1/devices', (c) => c.json({ ok: true }));

    for (let i = 0; i < 3; i++) expect((await app.request('/api/v1/trust/card/nw/acme')).status).toBe(200);
    // The shared budget is untouched by the card requests above.
    expect((await app.request('/api/v1/devices')).status).toBe(200);
  });

  it('meters /api/v1/trust/public/ in its own trustpublic bucket at 120/min', async () => {
    const bucket = ISOLATED_BUCKETS.find((b) => b.prefix === '/api/v1/trust/public/');
    expect(bucket).toEqual({ prefix: '/api/v1/trust/public/', name: 'trustpublic', limit: 120 });

    const fakeRedis = { marker: 'redis' };
    mocks.getRedis.mockReturnValue(fakeRedis);
    mocks.rateLimiter.mockResolvedValue({ allowed: true, remaining: 119, resetAt: new Date(Date.now() + 60_000) });
    const app = new Hono();
    app.use('*', globalRateLimit({ limit: 300, windowSeconds: 60 }));
    app.get('/api/v1/trust/public/:p/:o', (c) => c.json({ ok: true }));
    await app.request('/api/v1/trust/public/nw/acme');
    expect(mocks.rateLimiter).toHaveBeenCalledWith(fakeRedis, `global:trustpublic:${TEST_IP}`, 120, 60);
  });

  it('meters /api/v1/trust/attestation/ in its own trustattest bucket at 60/min', async () => {
    const bucket = ISOLATED_BUCKETS.find((b) => b.prefix === '/api/v1/trust/attestation/');
    expect(bucket).toEqual({ prefix: '/api/v1/trust/attestation/', name: 'trustattest', limit: 60 });

    const fakeRedis = { marker: 'redis' };
    mocks.getRedis.mockReturnValue(fakeRedis);
    mocks.rateLimiter.mockResolvedValue({ allowed: true, remaining: 59, resetAt: new Date(Date.now() + 60_000) });
    const app = new Hono();
    app.use('*', globalRateLimit({ limit: 300, windowSeconds: 60 }));
    app.get('/api/v1/trust/attestation/:p/:o', (c) => c.json({ ok: true }));
    await app.request('/api/v1/trust/attestation/nw/acme');
    expect(mocks.rateLimiter).toHaveBeenCalledWith(fakeRedis, `global:trustattest:${TEST_IP}`, 60, 60);
  });
});
