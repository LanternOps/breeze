import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testState = vi.hoisted(() => ({
  scopes: ['ai:read'] as string[],
  redis: null as any,
  usesRedis: false,
  live: true,
  store: new Map<string, string>(),
  authenticated: 0,
}));

const mocks = vi.hoisted(() => ({
  executeTool: vi.fn(),
  getToolDefinitions: vi.fn(),
  getToolTier: vi.fn(),
  ledgerBegin: vi.fn(),
  ledgerComplete: vi.fn(),
  writeAuditEvent: vi.fn(),
}));

vi.mock('../services/mcpToolExecutionLedger', () => ({
  beginMcpToolExecutionLedger: (...args: any[]) => mocks.ledgerBegin(...args),
  completeMcpToolExecutionLedger: (...args: any[]) => mocks.ledgerComplete(...args),
}));

vi.mock('../services/auditEvents', () => ({
  writeAuditEvent: (...args: any[]) => mocks.writeAuditEvent(...args),
  requestLikeFromSnapshot: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { select: vi.fn(() => { throw new Error('Unexpected db.select call'); }) },
  withDbAccessContext: vi.fn((_ctx: any, fn: any) => fn()),
  withSystemDbAccessContext: vi.fn((fn: any) => fn()),
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
}));

// mcpServer.ts imports these table objects at module scope even though this
// suite never touches the DB — give Drizzle real (if unused) table shapes.
vi.mock('../db/schema', async () => {
  const { pgTable, text, timestamp } = await import('drizzle-orm/pg-core');
  return {
    devices: pgTable('test_devices', { id: text('id'), orgId: text('org_id'), siteId: text('site_id') }),
    alerts: pgTable('test_alerts', { id: text('id'), orgId: text('org_id') }),
    scripts: pgTable('test_scripts', { id: text('id'), orgId: text('org_id') }),
    automations: pgTable('test_automations', { id: text('id'), orgId: text('org_id') }),
    organizations: pgTable('test_organizations', { id: text('id'), partnerId: text('partner_id'), createdAt: timestamp('created_at') }),
    partners: pgTable('test_partners', { id: text('id'), billingEmail: text('billing_email') }),
  };
});

vi.mock('../middleware/apiKeyAuth', () => ({
  apiKeyAuthMiddleware: async (c: any, next: any) => {
    testState.authenticated += 1;
    c.set('apiKey', {
      id: 'key-1',
      orgId: 'org-1',
      partnerId: 'partner-1',
      name: 'test',
      keyPrefix: 'brz_test',
      mcpDomains: null,
      scopes: testState.scopes,
      rateLimit: 1000,
      createdBy: 'user-1',
    });
    c.set('apiKeyOrgId', 'org-1');
    await next();
  },
  requireApiKeyScope: () => async (_c: any, next: any) => next(),
}));

vi.mock('../services/aiTools', () => ({
  getToolDefinitions: (...args: any[]) => mocks.getToolDefinitions(...args),
  executeTool: (...args: any[]) => mocks.executeTool(...args),
  getToolTier: (...args: any[]) => mocks.getToolTier(...args),
}));

vi.mock('../services/redis', () => ({ getRedis: () => testState.redis }));
vi.mock('../services/sharedStateBackend', () => ({ sharedStateUsesRedis: () => testState.usesRedis }));
vi.mock('../services/instanceRegistry', () => ({
  readInstanceLiveness: vi.fn(async () => testState.live),
}));
vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({ allowed: true, resetAt: new Date(Date.now() + 60000) })),
}));
vi.mock('../middleware/bearerTokenAuth', () => ({
  bearerTokenAuthMiddleware: async () => {
    throw new Error('should not be called without a Bearer header');
  },
  resolvePartnerAccessibleOrgIds: async () => [],
}));

vi.mock('../services/tenantStatus', () => ({
  getActiveOrgTenant: vi.fn(async () => null),
  assertActiveTenantContext: vi.fn(),
  TenantInactiveError: class TenantInactiveError extends Error {},
}));

vi.mock('../services/recoveryBootstrap', () => ({
  resolveServerUrl: (requestUrl?: string) => requestUrl ? new URL(requestUrl).origin : 'http://localhost:3001',
}));

vi.mock('./mcpExecutionOrg', () => ({
  resolveMcpExecutionOrgId: () => 'org-1',
  resolveMcpExecutionContext: async () => ({ orgId: 'org-1' }),
  McpExecutionOrgError: class McpExecutionOrgError extends Error {},
}));

// Keep the REAL checkGuardrails (it re-derives the base tier from the mocked
// getToolTier above) but stub the RBAC + rate-limit checks so the mocked
// API-key auth context (no real RBAC grants) doesn't get denied for reasons
// orthogonal to alias resolution.
vi.mock('../services/aiGuardrails', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/aiGuardrails')>();
  return {
    ...actual,
    checkToolPermission: vi.fn(async () => null),
    checkToolRateLimit: vi.fn(async () => null),
    checkPermissionRequirement: vi.fn(async () => null),
  };
});

// Stub getUserPermissions so buildAuthFromApiKey's scope re-validation
// (SR2-15) doesn't hit the permissions DB. The baseline must satisfy
// validateApiKeyScopeDelegation for the 'ai:read' scope this suite uses
// (devices/alerts/scripts/automations read) — see the identical comment in
// mcpServer.effectiveTier.test.ts for why a fixed FULL baseline is safe here:
// the fine-grained RBAC it returns is stubbed out downstream (checkToolPermission
// is mocked to null) and unused by these alias-dispatch assertions.
vi.mock('../services/permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/permissions')>();
  return {
    ...actual,
    getUserPermissions: vi.fn(async () => ({
      permissions: [
        { resource: 'devices', action: 'read' },
        { resource: 'devices', action: 'write' },
        { resource: 'devices', action: 'execute' },
        { resource: 'alerts', action: 'read' },
        { resource: 'alerts', action: 'write' },
        { resource: 'scripts', action: 'read' },
        { resource: 'scripts', action: 'write' },
        { resource: 'scripts', action: 'execute' },
        { resource: 'automations', action: 'read' },
        { resource: 'automations', action: 'write' },
      ],
      partnerId: null,
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'organization' as const,
      allowedSiteIds: undefined,
    })),
  };
});

import { mcpServerRoutes } from './mcpServer';
import { INSTANCE_ID } from '../services/instanceIdentity';

const OTHER_INSTANCE = 'other-instance';
const FOREIGN_SESSION = '11111111-2222-4333-8444-555555555555';
const OWNER_KEY = 'mcp:sse-owner:';

function fakeRedis() {
  return {
    set: vi.fn(async (key: string, value: string) => { testState.store.set(key, value); return 'OK'; }),
    get: vi.fn(async (key: string) => testState.store.get(key) ?? null),
    del: vi.fn(async (key: string) => (testState.store.delete(key) ? 1 : 0)),
  };
}

function seedOwner(sessionId: string, principalKey: string, instanceId = OTHER_INSTANCE) {
  testState.store.set(`${OWNER_KEY}${sessionId}`, JSON.stringify({ instanceId, principalKey }));
}

beforeEach(() => {
  vi.clearAllMocks();
  testState.scopes = ['ai:read'];
  testState.redis = null;
  testState.usesRedis = false;
  testState.live = true;
  testState.store = new Map();
  testState.authenticated = 0;
  mocks.executeTool.mockReset().mockResolvedValue(JSON.stringify({ ok: true }));
  mocks.getToolDefinitions.mockReset().mockReturnValue([]);
  mocks.getToolTier.mockReset().mockImplementation((name: string) => (name === 'get_invite_funnel' ? 1 : undefined));
  mocks.ledgerBegin.mockReset().mockResolvedValue({ id: 'ledger-1' });
  mocks.ledgerComplete.mockReset().mockResolvedValue(undefined);
  mocks.writeAuditEvent.mockReset();
});

function post(sessionId: string, id: number | null = 7) {
  return mcpServerRoutes.request(`/message?sessionId=${sessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-API-Key': 'brz_test' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      ...(id === null ? {} : { id }),
      method: 'tools/call',
      params: { name: 'get_invite_funnel', arguments: { orgId: 'org-1' } },
    }),
  });
}

async function openStream() {
  const res = await mcpServerRoutes.request('/sse', { method: 'GET', headers: { 'X-API-Key': 'brz_test' } });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const first = await reader.read();
  const text = new TextDecoder().decode(first.value);
  const sessionId = /sessionId=([0-9a-f-]{36})/.exec(text)![1]!;
  return { reader, sessionId };
}

describe('legacy HTTP+SSE POST /message across API processes (#13656 W4e)', () => {
  it('refuses with 409 before any dispatch when another live process holds the stream', async () => {
    testState.redis = fakeRedis();
    testState.usesRedis = true;
    seedOwner(FOREIGN_SESSION, 'key-1');

    const res = await post(FOREIGN_SESSION);

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.jsonrpc).toBe('2.0');
    expect(body.id).toBe(7);
    expect(body.error.code).toBe(-32000);
    expect(body.error.message).toContain('connected to another API process');
    expect(mocks.executeTool).not.toHaveBeenCalled();
    expect(mocks.ledgerBegin).not.toHaveBeenCalled();
    expect(mocks.writeAuditEvent).not.toHaveBeenCalled();
  });

  it('answers a missing id as null', async () => {
    testState.redis = fakeRedis();
    testState.usesRedis = true;
    seedOwner(FOREIGN_SESSION, 'key-1');
    const body = await (await post(FOREIGN_SESSION, null)).json();
    expect(body.id).toBeNull();
  });

  it('answers inline as before when the recorded process is no longer live', async () => {
    testState.redis = fakeRedis();
    testState.usesRedis = true;
    testState.live = false;
    seedOwner(FOREIGN_SESSION, 'key-1');

    const res = await post(FOREIGN_SESSION);

    expect(res.status).toBe(200);
    expect((await res.json()).result).toBeDefined();
    expect(mocks.executeTool).toHaveBeenCalled();
  });

  it('answers inline for a record naming this process whose stream is gone', async () => {
    testState.redis = fakeRedis();
    testState.usesRedis = true;
    seedOwner(FOREIGN_SESSION, 'key-1', INSTANCE_ID);

    const res = await post(FOREIGN_SESSION);

    expect(res.status).toBe(200);
    expect(mocks.executeTool).toHaveBeenCalled();
  });

  it('treats a session recorded for another principal like an unknown one', async () => {
    testState.redis = fakeRedis();
    testState.usesRedis = true;
    seedOwner(FOREIGN_SESSION, 'someone-else');

    const res = await post(FOREIGN_SESSION);

    expect(res.status).toBe(200);
    expect(mocks.executeTool).toHaveBeenCalled();
  });

  // Authentication opens the request's database transaction.
  it('asks Redis before authentication, and writes the endpoint event only after the record', async () => {
    testState.redis = fakeRedis();
    testState.usesRedis = true;
    const authenticatedAtLookup: number[] = [];
    testState.redis.get.mockImplementation(async () => { authenticatedAtLookup.push(testState.authenticated); return null; });
    expect((await post(FOREIGN_SESSION)).status).toBe(200);
    expect(authenticatedAtLookup).toEqual([0]);

    let recorded = () => {};
    testState.redis.set.mockImplementation(() => new Promise((resolve) => { recorded = () => resolve('OK'); }));
    const res = await mcpServerRoutes.request('/sse', { method: 'GET', headers: { 'X-API-Key': 'brz_test' } });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = reader.read();
    await expect(Promise.race([first, new Promise((resolve) => setTimeout(() => resolve('waiting'), 50))])).resolves.toBe('waiting');
    recorded();
    expect(new TextDecoder().decode((await first).value)).toContain('event: endpoint');
    await reader.cancel();
  });

  it('opens the stream when the owner cannot be recorded', async () => {
    testState.redis = fakeRedis();
    testState.redis.set.mockRejectedValue(new Error('Command timed out'));
    testState.usesRedis = true;
    const { reader, sessionId } = await openStream();
    expect((await post(sessionId)).status).toBe(202);
    await reader.cancel();
  });

  it('answers inline when Redis is not configured, without touching Redis', async () => {
    testState.redis = fakeRedis();
    testState.usesRedis = false;
    seedOwner(FOREIGN_SESSION, 'key-1');

    const res = await post(FOREIGN_SESSION);

    expect(res.status).toBe(200);
    expect(testState.redis.get).not.toHaveBeenCalled();
  });

  it('answers inline when the owner lookup fails', async () => {
    testState.redis = fakeRedis();
    testState.redis.get.mockRejectedValue(new Error('Command timed out'));
    testState.usesRedis = true;

    const res = await post(FOREIGN_SESSION);

    expect(res.status).toBe(200);
  });

  it('does not look up an id that is not a UUID', async () => {
    testState.redis = fakeRedis();
    testState.usesRedis = true;

    const res = await post('not-a-uuid');

    expect(res.status).toBe(200);
    expect(testState.redis.get).not.toHaveBeenCalled();
  });

  it('delivers on the stream with 202 for a session this process holds, and records then forgets the owner', async () => {
    testState.redis = fakeRedis();
    testState.usesRedis = true;
    const { reader, sessionId } = await openStream();

    // The record exists before the endpoint event reached the client.
    expect(testState.store.has(`${OWNER_KEY}${sessionId}`)).toBe(true);
    const res = await post(sessionId);
    expect(res.status).toBe(202);
    expect(testState.redis.get).not.toHaveBeenCalled();

    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(testState.store.has(`${OWNER_KEY}${sessionId}`)).toBe(false);
  });

  describe('while the stream stays open (#14376)', () => {
    // Only the 30 s keep-alive is faked; the stream's 100 ms delivery loop keeps real timers.
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); });
    afterEach(() => { vi.useRealTimers(); });

    it('renews the owner record on every keep-alive, so it outlives its TTL', async () => {
      testState.redis = fakeRedis();
      testState.usesRedis = true;
      const { reader, sessionId } = await openStream();
      const key = `${OWNER_KEY}${sessionId}`;
      void (async () => { while (!(await reader.read().catch(() => ({ done: true }))).done); })();

      for (let tick = 0; tick < 3; tick++) {
        testState.store.delete(key); // the TTL ran out between keep-alives
        await vi.advanceTimersByTimeAsync(30_000);
        await vi.waitFor(() => expect(testState.store.has(key)).toBe(true));
      }
      expect(JSON.parse(testState.store.get(key)!)).toEqual({ instanceId: INSTANCE_ID, principalKey: 'key-1' });
      // Another process still refuses this session by name.
      expect(testState.redis.set).toHaveBeenLastCalledWith(key, expect.any(String), 'PX', 90_000);
      await reader.cancel();
    });

    it('leaves no record when the stream closes while a renewal is in flight', async () => {
      testState.redis = fakeRedis();
      testState.usesRedis = true;
      const { reader, sessionId } = await openStream();
      const key = `${OWNER_KEY}${sessionId}`;
      void (async () => { while (!(await reader.read().catch(() => ({ done: true }))).done); })();

      let renewed = () => {};
      testState.redis.set.mockImplementationOnce((k: string, v: string) => new Promise((resolve) => {
        renewed = () => { testState.store.set(k, v); resolve('OK'); };
      }));
      await vi.advanceTimersByTimeAsync(30_000);
      await reader.cancel();
      await vi.waitFor(() => expect(testState.store.has(key)).toBe(false));
      renewed();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(testState.store.has(key)).toBe(false);
    });

    it('writes nothing to Redis on a keep-alive when Redis is not configured', async () => {
      testState.redis = fakeRedis();
      const { reader } = await openStream();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(testState.redis.set).not.toHaveBeenCalled();
      expect(testState.redis.del).not.toHaveBeenCalled();
      await reader.cancel();
    });
  });

  it('keeps today\'s 202 for an own session when Redis is not configured', async () => {
    const { reader, sessionId } = await openStream();
    const res = await post(sessionId);
    expect(res.status).toBe(202);
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
});
