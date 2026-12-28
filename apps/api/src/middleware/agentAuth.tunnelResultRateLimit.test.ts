import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

// Route-level proof (#11464) that the agent's HTTP acknowledgement of a Network
// Proxy `http_request` command is metered apart from the agent's general
// buckets: the REAL agentAuthMiddleware, the REAL rateLimiter and the REAL
// proxy-result limiter, over an in-memory sorted-set Redis. Only the database
// and tenant lookups are faked.
//
// Agents released before #11464 POST every proxied request's result to
// /commands/<http-req-…>/result, a no-op on the server. Charged to the general
// per-(agent, source-IP) and per-agent buckets, one device web UI page load
// spent them and the agent's own heartbeats were refused.

vi.mock('../db', () => ({
  db: { select: vi.fn(), update: vi.fn() },
  withDbAccessContext: vi.fn(async (_context: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  devices: {
    id: 'id', agentId: 'agentId', orgId: 'orgId', siteId: 'siteId',
    agentTokenHash: 'agentTokenHash', previousTokenHash: 'previousTokenHash',
    previousTokenExpiresAt: 'previousTokenExpiresAt', watchdogTokenHash: 'watchdogTokenHash',
    previousWatchdogTokenHash: 'previousWatchdogTokenHash',
    previousWatchdogTokenExpiresAt: 'previousWatchdogTokenExpiresAt', status: 'status',
    agentTokenSuspendedAt: 'agentTokenSuspendedAt', hostname: 'hostname', lastSeenIp: 'lastSeenIp',
  },
  organizations: { id: 'organizations.id', partnerId: 'organizations.partnerId' },
  deviceMtlsCertificates: {
    deviceId: 'deviceMtlsCertificates.deviceId', state: 'deviceMtlsCertificates.state',
    serialNumber: 'deviceMtlsCertificates.serialNumber', createdAt: 'deviceMtlsCertificates.createdAt',
  },
}));

const redisHolder = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../services', async () => {
  const actual = await vi.importActual<typeof import('../services/rate-limit')>('../services/rate-limit');
  return {
    getRedis: vi.fn(() => redisHolder.current),
    rateLimiter: actual.rateLimiter,
    refundRateLimitEntries: actual.refundRateLimitEntries,
  };
});

// The per-source budget charged before the device lookup; its keying and
// sizing are covered by services/credentialLookupSourceLimit.test.ts.
vi.mock('../services/credentialLookupSourceLimit', () => ({
  AGENT_LANE_SOURCE_LIMIT: { limit: 30000, windowSeconds: 60 },
  chargeCredentialLookupSource: vi.fn(async () => ({ refusal: null, refund: async () => undefined })),
}));

vi.mock('../services/auditService', () => ({ createAuditLogAsync: vi.fn(async () => undefined) }));

vi.mock('../services/clientIp', async (importOriginal) => ({
  rateLimitIpKey: (await importOriginal<typeof import('../services/clientIp')>()).rateLimitIpKey,
  getTrustedClientIp: vi.fn(() => '203.0.113.5'),
  trustsForwardedHeadersFrom: vi.fn(() => false),
}));

vi.mock('../services/tenantStatus', () => ({ getAgentTenantState: vi.fn(async () => 'active') }));
vi.mock('../services/deviceUninstallDrain', () => ({ isDeviceUninstallDraining: vi.fn(async () => false) }));

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((left, right) => ({ left, right })),
  and: vi.fn((...args) => ({ and: args })),
  isNull: vi.fn((col) => ({ isNull: col })),
  desc: vi.fn((col) => ({ desc: col })),
  ne: vi.fn((left, right) => ({ ne: [left, right] })),
  count: vi.fn(() => ({ count: true })),
}));

vi.mock('../services/agentOrgRateLimit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/agentOrgRateLimit')>();
  return { ...actual, resolveOrgRateLimit: vi.fn(async () => actual.DEFAULT_AGENT_ORG_RATE_LIMIT) };
});

// The certificate binding gate's decision, per test: a refused request gives
// back what it was charged to the device's and org's buckets.
const binding = vi.hoisted(() => ({ allowed: true }));
vi.mock('../services/agentCertificateBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/agentCertificateBinding')>()),
  enforceAgentCertificateBinding: vi.fn(async () => (binding.allowed
    ? { allowed: true, mode: 'enforce' }
    : { allowed: false, mode: 'enforce', reason: 'serial_mismatch' })),
}));

import { createHash, randomUUID } from 'crypto';
import { Hono } from 'hono';
import { db, withDbAccessContext } from '../db';
import { SortedSetRedisFake } from '../__tests__/helpers/sortedSetRedisFake';
import { agentAuthMiddleware } from './agentAuth';
import { AGENT_TUNNEL_RESULT_DEVICE_RATE_LIMIT } from '../services/agentTunnelResultRateLimit';
import { tunnelHttpCommandPrefix } from '../services/tunnelHttpCommandId';

const TOKEN = 'brz_tunnel_result_rate_token';
const AGENT = 'agent-1';
const TUNNEL = '0b6f0c7e-3d2a-4f5b-9e1c-8a7d6c5b4a39';

/**
 * The device auth select ends `.limit(1).prepare(name).execute()` (#13884).
 * The joined chain's `.limit()` returns no promise, so a lookup that skipped
 * `.prepare` fails here instead of passing.
 */
function preparedLookup(rows: unknown[]) {
  return { prepare: vi.fn(() => ({ execute: vi.fn().mockResolvedValue(rows) })) };
}

function mockDeviceLookup() {
  const terminal = { where: vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue(preparedLookup([{
    id: 'device-1', agentId: AGENT, orgId: 'org-1', siteId: 'site-1', partnerId: 'partner-1',
    agentTokenHash: createHash('sha256').update(TOKEN).digest('hex'),
    previousTokenHash: null, previousTokenExpiresAt: null, watchdogTokenHash: null,
    previousWatchdogTokenHash: null, previousWatchdogTokenExpiresAt: null,
    status: 'active', hostname: 'box-1', lastSeenIp: '203.0.113.5',
  }])) }) };
  vi.mocked(db.select).mockReturnValue({
    from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue(terminal) }),
  } as never);
}

function buildApp() {
  const app = new Hono();
  app.use('/api/v1/agents/:id/*', agentAuthMiddleware);
  app.post('/api/v1/agents/:id/heartbeat', (c) => c.json({ ok: true }));
  app.post('/api/v1/agents/:id/commands/:commandId/result', (c) => c.json({ success: true }));
  app.post('/api/v1/agents/:id/commands/:commandId/result/extra', (c) => c.json({ success: true }));
  return app;
}

const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
// The id the dispatcher mints (routes/tunnelHttpCore.ts dispatchTunnelHttpRequest).
const proxyCommandId = () => `${tunnelHttpCommandPrefix(TUNNEL)}${randomUUID()}`;

async function result(app: Hono, commandId: string, suffix = '') {
  return app.request(`/api/v1/agents/${AGENT}/commands/${commandId}/result${suffix}`, {
    method: 'POST', headers: auth, body: JSON.stringify({ status: 'completed' }),
  });
}

async function heartbeat(app: Hono) {
  return app.request(`/api/v1/agents/${AGENT}/heartbeat`, { method: 'POST', headers: auth });
}

describe('agentAuthMiddleware — Network Proxy result acknowledgements (#11464)', () => {
  let fake: SortedSetRedisFake;

  beforeEach(() => {
    fake = new SortedSetRedisFake();
    redisHolder.current = fake;
    mockDeviceLookup();
  });

  it('a page load worth of proxy result POSTs never makes the agent heartbeat 429 and never touches the general buckets', async () => {
    const app = buildApp();
    for (let i = 0; i < 300; i += 1) {
      expect((await result(app, proxyCommandId())).status).toBe(200);
      if (i % 50 === 0) expect((await heartbeat(app)).status).toBe(200);
    }
    expect((await heartbeat(app)).status).toBe(200);
    const general = fake.keys().filter((k) => k.startsWith('agent_rate') || k.startsWith('agent_org_rate'));
    // The heartbeats did reach the general buckets (so the loop below is not vacuous)…
    expect(general.length).toBeGreaterThan(0);
    // …and only those 8 heartbeats were charged there.
    for (const key of general) expect(await fake.zcard(key)).toBeLessThanOrEqual(8);
    // The 300 acknowledgements went to their own window.
    expect(await fake.zcard('agent_tunnel_result_rate:device:device-1')).toBe(300);
  });

  it('stays bounded: past its own per-device ceiling it is refused with a real Retry-After, and heartbeats are unaffected', async () => {
    const app = buildApp();
    const statuses = new Map<number, number>();
    let retryAfter: string | null = null;
    for (let i = 0; i < AGENT_TUNNEL_RESULT_DEVICE_RATE_LIMIT + 25; i += 1) {
      const res = await result(app, proxyCommandId());
      statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
      if (res.status === 429) retryAfter = res.headers.get('Retry-After');
    }
    expect(statuses.get(200)).toBe(AGENT_TUNNEL_RESULT_DEVICE_RATE_LIMIT);
    expect(statuses.get(429)).toBe(25);
    expect(Number(retryAfter)).toBeGreaterThan(1);
    expect((await heartbeat(app)).status).toBe(200);
  }, 60_000); // ~2,400 sequential requests through the real middleware

  it('fails closed for a full window when Redis is unavailable', async () => {
    redisHolder.current = null;
    const res = await result(buildApp(), proxyCommandId());
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
  });

  it('answers a proxy result outside the request-long DB transaction (the route touches no database for it)', async () => {
    const app = buildApp();
    vi.mocked(withDbAccessContext).mockClear();
    expect((await result(app, proxyCommandId())).status).toBe(200);
    expect(withDbAccessContext).not.toHaveBeenCalled();
    expect((await result(app, randomUUID())).status).toBe(200);
    expect(withDbAccessContext).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a persisted (UUID) command result', () => randomUUID(), ''],
    ['a non-proxy WebSocket command result', () => `mon-${randomUUID()}`, ''],
    ['a proxy-looking id on a path that is not the core result route', proxyCommandId, '/extra'],
  ])('%s stays on the general per-(agent, source-IP) bucket', async (_label, id, suffix) => {
    const app = buildApp();
    let refused = 0;
    for (let i = 0; i < 40; i += 1) {
      if ((await result(app, id(), suffix)).status === 429) refused += 1;
    }
    expect(refused).toBe(10);
  });
});

describe('agentAuthMiddleware — proxy result buckets and the certificate binding gate', () => {
  let fake: SortedSetRedisFake;

  beforeEach(() => {
    fake = new SortedSetRedisFake();
    redisHolder.current = fake;
    binding.allowed = true;
    mockDeviceLookup();
  });

  afterEach(() => {
    binding.allowed = true;
  });

  const resultKeys = ['agent_tunnel_result_rate:device:device-1', 'agent_tunnel_result_rate:org:org-1'];

  it('a request the binding gate refuses gives back its device and org slots', async () => {
    const app = buildApp();
    binding.allowed = false;
    for (let i = 0; i < 40; i += 1) expect((await result(app, proxyCommandId())).status).toBe(401);
    for (const key of resultKeys) expect(await fake.zcard(key)).toBe(0);
    binding.allowed = true;
    expect((await result(app, proxyCommandId())).status).toBe(200);
  });

  it('an admitted request stays charged to both', async () => {
    const app = buildApp();
    for (let i = 0; i < 3; i += 1) expect((await result(app, proxyCommandId())).status).toBe(200);
    for (const key of resultKeys) expect(await fake.zcard(key)).toBe(3);
  });
});
