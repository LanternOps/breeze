import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { psaRoutes } from './psa';
import { writeRouteAudit } from '../services/auditEvents';
import { captureException } from '../services/sentry';
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
import { PsaConfigError } from '../services/psa/credentials';

vi.mock('../services', () => ({}));

// Service boundary: the routes construct adapters via createPSAProvider; the
// adapters themselves are covered by their own unit tests.
const { resumeTicketingMock } = vi.hoisted(() => ({ resumeTicketingMock: vi.fn(async (_id: string, _audit?: () => void) => {}) }));
vi.mock('../services/psaAlertTicketing/pause', () => ({ resumeTicketingConnection: resumeTicketingMock }));

const { rateLimiterMock } = vi.hoisted(() => ({ rateLimiterMock: vi.fn() }));
vi.mock('../services/rate-limit', () => ({ rateLimiter: rateLimiterMock }));
vi.mock('../services/redis', () => ({ getRedis: () => ({}) }));

const { createPSAProviderMock } = vi.hoisted(() => ({
  createPSAProviderMock: vi.fn(),
}));

vi.mock('../services/psa', () => ({
  createPSAProvider: createPSAProviderMock,
}));

const { permissionGate, orgsWriteGate, mfaGate, selectMock, insertMock, updateMock, deleteMock } = vi.hoisted(() => {
  function chainMock(resolvedValue: unknown = []) {
    const chain: Record<string, any> = {};
    for (const method of ['from', 'where', 'limit', 'returning', 'values', 'set', 'innerJoin', 'leftJoin', 'orderBy', 'offset', 'for', 'groupBy']) {
      chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
    }
    return Object.assign(Promise.resolve(resolvedValue), chain);
  }
  return {
    permissionGate: { deny: false },
    // Whether the caller holds organizations:write. The detail GET gates its
    // credential-prefill block on this while still being reachable with only
    // organizations:read.
    orgsWriteGate: { granted: true },
    mfaGate: { deny: false },
    selectMock: vi.fn(() => chainMock([])),
    insertMock: vi.fn(() => chainMock([])),
    updateMock: vi.fn(() => chainMock([])),
    deleteMock: vi.fn(() => chainMock([])),
  };
});

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: (...args: unknown[]) => selectMock(...(args as [])),
    insert: (...args: unknown[]) => insertMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
    delete: (...args: unknown[]) => deleteMock(...(args as [])),
  }
}));

vi.mock('../db/schema', () => ({
  psaConnections: {
    id: 'psa_connections.id',
    orgId: 'psa_connections.org_id',
    partnerId: 'psa_connections.partner_id',
    provider: 'psa_connections.provider',
    name: 'psa_connections.name',
    credentials: 'psa_connections.credentials',
    settings: 'psa_connections.settings',
    syncSettings: 'psa_connections.sync_settings',
    alertTicketing: 'psa_connections.alert_ticketing',
    createdAt: 'psa_connections.created_at',
    updatedAt: 'psa_connections.updated_at',
    lastSyncAt: 'psa_connections.last_sync_at',
    lastSyncStatus: 'psa_connections.last_sync_status',
    createdBy: 'psa_connections.created_by',
  },
  psaTicketMappings: {
    id: 'psa_ticket_mappings.id',
    connectionId: 'psa_ticket_mappings.connection_id',
    externalTicketId: 'psa_ticket_mappings.external_ticket_id',
    externalTicketUrl: 'psa_ticket_mappings.external_ticket_url',
    status: 'psa_ticket_mappings.status',
    alertId: 'psa_ticket_mappings.alert_id',
    deviceId: 'psa_ticket_mappings.device_id',
    lastSyncAt: 'psa_ticket_mappings.last_sync_at',
    updatedAt: 'psa_ticket_mappings.updated_at',
    createdAt: 'psa_ticket_mappings.created_at',
    createState: 'psa_ticket_mappings.create_state',
    closeState: 'psa_ticket_mappings.close_state',
    noteState: 'psa_ticket_mappings.note_state',
    externalTicketNumber: 'psa_ticket_mappings.external_ticket_number',
    lastError: 'psa_ticket_mappings.last_error',
    lastErrorClass: 'psa_ticket_mappings.last_error_class',
    source: 'psa_ticket_mappings.source',
    attempts: 'psa_ticket_mappings.attempts',
    nextAttemptAt: 'psa_ticket_mappings.next_attempt_at',
    createSnapshot: 'psa_ticket_mappings.create_snapshot',
  },
  devices: {
    id: 'devices.id',
    siteId: 'devices.site_id',
  },
  organizations: {
    id: 'id',
    partnerId: 'partnerId'
  }
}));

vi.mock('../services/secretCrypto', () => ({
  encryptSecret: vi.fn((value: string) => `enc:${value}`),
  decryptSecret: vi.fn((value: string) => value.replace(/^enc:/, '')),
  decryptForColumn: vi.fn((_t: string, _c: string, value: string) => value.replace(/^enc:/, '')),
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../services/permissions', () => ({
  PERMISSIONS: {
    ORGS_READ: { resource: 'organizations', action: 'read' },
    ORGS_WRITE: { resource: 'organizations', action: 'write' },
    // The company-import routes (#3246) create SITES as well as orgs.
    SITES_WRITE: { resource: 'sites', action: 'write' },
  },
  hasPermission: vi.fn((_perms: unknown, _resource: string, action: string) =>
    action === 'write' ? orgsWriteGate.granted : true),
}));

vi.mock('../middleware/auth', () => ({
  // The self-managed-DB-context wrapper the test route runs its reads/writes
  // in. Identity here — the real one is covered by the auth middleware tests.
  withAuthDbAccessContext: vi.fn((_auth: unknown, fn: () => Promise<unknown>) => fn()),
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: 'organization',
      partnerId: null,
      partnerOrgAccess: null,
      orgId: 'org-123',
      user: { id: 'user-123', email: 'test@example.com' },
      canAccessOrg: (orgId: string) => orgId === 'org-123',
      accessibleOrgIds: ['org-123'],
      // Real AuthContext closure: an org-scope caller is restricted to
      // its own org. A marker object suffices — `.where()` is mocked.
      orgCondition: (col: unknown) => ({ orgEq: col, value: 'org-123' })
    });
    return next();
  }),
  requireScope: vi.fn((...scopes: string[]) => async (c: any, next: any) => {
    const auth = c.get('auth');
    if (!auth || !scopes.includes(auth.scope)) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    return next();
  }),
  requirePermission: vi.fn(() => async (c: any, next: any) => {
    if (permissionGate.deny) return c.json({ error: 'Permission denied' }, 403);
    const restrict = c.req.header('x-restrict-site');
    // Mirrors the real middleware, which always caches the resolved permission
    // set on the context — handlers re-read it for in-handler checks.
    c.set('permissions', {
      permissions: [{ resource: 'organizations', action: 'read' }],
      partnerId: null,
      orgId: 'org-123',
      roleId: 'role-1',
      scope: 'organization',
      ...(restrict ? { allowedSiteIds: restrict === '__empty__' ? [] : [restrict] } : {}),
    });
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (mfaGate.deny) return c.json({ error: 'MFA required' }, 403);
    return next();
  })
}));

import { db } from '../db';
import { authMiddleware } from '../middleware/auth';
import { runPreContextChecks } from '../middleware/preContextChecks';

beforeEach(() => {
  rateLimiterMock.mockReset().mockResolvedValue({ allowed: true, remaining: 1, resetAt: new Date() });
});

describe('psa route security gates', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    permissionGate.deny = false;
    orgsWriteGate.granted = true;
    mfaGate.deny = false;
    app = new Hono();
    app.route('/psa', psaRoutes);
  });

  it('requires MFA before creating PSA credentials', async () => {
    mfaGate.deny = true;

    const res = await app.request('/psa/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'jira',
        name: 'Primary PSA',
        credentials: { apiKey: 'secret' },
        settings: {},
      }),
    });

    expect(res.status).toBe(403);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('rejects credentials that are incomplete for the provider at SAVE time', async () => {
    const res = await app.request('/psa/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'connectwise',
        name: 'Half-configured CW',
        // companyId / publicKey / privateKey are what the adapter actually
        // reads; without validation this blob persisted and only failed on the
        // first Test press.
        credentials: { baseUrl: 'https://api-na.myconnectwise.net', companyId: 'acme' },
        settings: {},
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('missing required credential field');
    expect(body.error).toContain('publicKey');
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('allows PSA credential creation after permission and MFA gates pass', async () => {
    const now = new Date('2026-05-02T00:00:00.000Z');
    insertMock.mockReturnValueOnce({
      values: vi.fn(() => ({
        returning: vi.fn(async () => [{
          id: 'conn-1',
          orgId: 'org-123',
          provider: 'jira',
          name: 'Primary PSA',
          credentials: 'enc:{"apiKey":"secret"}',
          settings: {},
          syncSettings: {},
          createdAt: now,
          updatedAt: now,
          lastSyncAt: null,
        }])
      }))
    } as any);

    const res = await app.request('/psa/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'jira',
        name: 'Primary PSA',
        credentials: {
          baseUrl: 'https://acme.atlassian.net',
          email: 'admin@acme.com',
          apiToken: 'secret',
        },
        settings: {},
      }),
    });

    expect(res.status).toBe(201);
    expect(insertMock).toHaveBeenCalled();
  });

  it('rejects unsafe PSA credential base URLs before storing credentials', async () => {
    const res = await app.request('/psa/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'jira',
        name: 'Metadata PSA',
        credentials: {
          baseUrl: 'https://169.254.169.254/latest/meta-data',
          apiKey: 'secret',
        },
        settings: {},
      }),
    });

    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.error).toContain('credentials.baseUrl rejected');
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('requires MFA before testing or deleting existing PSA credentials', async () => {
    mfaGate.deny = true;

    const testRes = await app.request('/psa/connections/conn-1/test', { method: 'POST' });
    const deleteRes = await app.request('/psa/connections/conn-1', { method: 'DELETE' });

    expect(testRes.status).toBe(403);
    expect(deleteRes.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
  });
});

describe('psa routes', () => {
  let app: Hono;

  const NOW = new Date('2026-05-02T00:00:00.000Z');

  const connectionRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'conn-1',
    orgId: 'org-123',
    provider: 'jira',
    name: 'Primary PSA',
    credentials: `enc:${JSON.stringify({
      baseUrl: 'https://acme.atlassian.net',
      username: 'admin@acme.com',
      apiToken: 'tok-123',
      password: 'pw-456'
    })}`,
    settings: { defaultQueue: 'OPS' },
    syncSettings: {},
    createdAt: NOW,
    updatedAt: NOW,
    lastSyncAt: null,
    ...overrides
  });

  const makeChain = (rows: unknown[]) => {
    const chain: Record<string, any> = {};
    for (const method of ['from', 'where', 'limit', 'returning', 'values', 'set', 'innerJoin', 'leftJoin', 'orderBy', 'offset', 'for', 'groupBy']) {
      chain[method] = vi.fn(() => Object.assign(Promise.resolve(rows), chain));
    }
    return Object.assign(Promise.resolve(rows), chain);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    permissionGate.deny = false;
    orgsWriteGate.granted = true;
    mfaGate.deny = false;
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        partnerId: null,
        partnerOrgAccess: null,
        orgId: 'org-123',
        user: { id: 'user-123', email: 'test@example.com' },
        canAccessOrg: (orgId: string) => orgId === 'org-123',
        accessibleOrgIds: ['org-123'],
        // Real AuthContext closure: an org-scope caller is restricted to
        // its own org. A marker object suffices — `.where()` is mocked.
        orgCondition: (col: unknown) => ({ orgEq: col, value: 'org-123' })
      });
      return next();
    });
    app = new Hono();
    app.route('/psa', psaRoutes);
  });

  it('creates a PSA connection and never echoes credentials', async () => {
    insertMock.mockReturnValueOnce({
      values: vi.fn(() => ({
        returning: vi.fn(async () => [connectionRow()])
      }))
    } as any);

    const res = await app.request('/psa/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'jira',
        name: 'Primary PSA',
        credentials: { baseUrl: 'https://acme.atlassian.net', username: 'admin@acme.com', apiToken: 'tok-123' },
        settings: { defaultQueue: 'OPS' }
      })
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBe('conn-1');
    expect(body.orgId).toBe('org-123');
    expect(body.status).toBe('active');
    expect(body.credentials).toBeUndefined();
    expect(body.credentialFields).toBeUndefined();
    // Public shape: the boolean stays, the per-field map does not.
    expect(body.hasCredentials).toBe(true);
    expect(body.lastSyncedAt).toBeNull();
  });

  it('rejects providers outside the shared implemented list', async () => {
    const res = await app.request('/psa/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'halo', // DB enum value with no adapter — the route zod is the gate
        name: 'Dead provider',
        credentials: { baseUrl: 'https://halo.example.com' }
      })
    });

    expect(res.status).toBe(400);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('lists PSA connections without credential material', async () => {
    selectMock
      .mockReturnValueOnce(makeChain([connectionRow()]) as never)
      .mockReturnValueOnce(makeChain([{ count: 1 }]) as never);

    const res = await app.request('/psa/connections', { method: 'GET' });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe('conn-1');
    expect(body.data[0].status).toBe('active');
    expect(body.data[0].credentials).toBeUndefined();
    expect(body.data[0].credentialFields).toBeUndefined();
    expect(body.data[0].hasCredentials).toBe(true);
    expect(body.data[0].lastSyncedAt).toBeNull();
    expect(body.pagination.total).toBe(1);
  });

  it('returns non-secret prefill fields and per-field secret flags on detail GET', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);

    const res = await app.request('/psa/connections/conn-1', { method: 'GET' });

    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.credentials).toEqual({
      baseUrl: 'https://acme.atlassian.net',
      username: 'admin@acme.com'
    });
    expect(data.credentials.apiToken).toBeUndefined();
    expect(data.credentials.password).toBeUndefined();
    expect(data.credentialFields).toEqual({
      password: true,
      apiToken: true,
      clientSecret: false,
      privateKey: false,
      secret: false,
      integrationCode: false,
      apiKey: false,
      personalAccessToken: false
    });
    expect(data.hasCredentials).toBe(true);
    expect(data.settings).toEqual({ defaultQueue: 'OPS' });
  });

  it('withholds the credential prefill block from a read-only caller', async () => {
    // organizations:read is enough to reach this route; it is NOT enough to see
    // decrypted credential material or which auth mode is configured.
    orgsWriteGate.granted = false;
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);

    const res = await app.request('/psa/connections/conn-1', { method: 'GET' });

    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.credentials).toBeUndefined();
    expect(data.credentialFields).toBeUndefined();
    // The non-credential shape is unchanged for read-only callers.
    expect(data.id).toBe('conn-1');
    expect(data.hasCredentials).toBe(true);
    expect(data.settings).toEqual({ defaultQueue: 'OPS' });
  });

  describe('a connection on a Breeze-managed org (the partner\'s Quick Support org)', () => {
    const managed = () => {
      selectMock
        .mockReturnValueOnce(makeChain([connectionRow()]) as never) // the connection
        .mockReturnValueOnce(makeChain([{ type: 'quick_support' }]) as never); // its org's type
    };

    it('can still be paused (switched off)', async () => {
      managed();
      updateMock.mockReturnValueOnce(makeChain([]) as never);
      const res = await app.request('/psa/connections/conn-1/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'paused' }),
      });
      expect(res.status).toBe(200);
      expect(updateMock).toHaveBeenCalledTimes(1);
      // A pause reads no org type; drain the queued one so it cannot leak.
      selectMock();
    });

    it('cannot be switched back on', async () => {
      managed();
      const res = await app.request('/psa/connections/conn-1/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active' }),
      });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('ORG_PROTECTED');
      expect(updateMock).not.toHaveBeenCalled();
    });
  });

  describe('POST /connections/:id/test limits', () => {
    const CONNECTION = '3F2504E0-4f89-11d3-9a0c-0305e82c3301';
    const test = (id = CONNECTION) => app.request(`/psa/connections/${id}/test`, { method: 'POST' });

    it('allows 20 tests an hour per user and connection', async () => {
      await test();
      expect(rateLimiterMock).toHaveBeenCalledExactlyOnceWith(
        expect.anything(), 'rl:psa-connection-test:user-123:3f2504e04f8911d39a0c0305e82c3301', 20, 3600
      );
    });

    it('counts every spelling of one id as the same connection', async () => {
      await test(CONNECTION.toLowerCase());
      await test(CONNECTION.replaceAll('-', ''));
      await test(`%7B${CONNECTION}%7D`);
      await test(CONNECTION.replace('3F', '%33F'));
      expect(new Set(rateLimiterMock.mock.calls.map((call) => call[1])).size).toBe(1);
    });

    it('answers 429 before it reads the connection or calls the PSA', async () => {
      rateLimiterMock.mockResolvedValue({ allowed: false, remaining: 0, resetAt: new Date() });
      const res = await test();
      expect(res.status).toBe(429);
      expect(selectMock).not.toHaveBeenCalled();
      expect(createPSAProviderMock).not.toHaveBeenCalled();
    });

    it('knows the connection when authMiddleware runs the check, before the route is reached', async () => {
      const setAuth = vi.mocked(authMiddleware).getMockImplementation()!;
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) =>
        setAuth(c, async () => {
          c.res = (await runPreContextChecks(c)) ?? undefined;
          if (!c.finalized) await next();
        }));
      await test();
      expect(rateLimiterMock).toHaveBeenCalledExactlyOnceWith(
        expect.anything(), expect.stringContaining(':3f2504e04f8911d39a0c0305e82c3301'), 20, 3600
      );
    });

    it('refuses a connection of a Breeze-managed org, as the sibling routes do', async () => {
      selectMock
        .mockReturnValueOnce(makeChain([connectionRow()]) as never)
        .mockReturnValueOnce(makeChain([{ type: 'quick_support' }]) as never);
      const res = await test();
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('ORG_PROTECTED');
      expect(createPSAProviderMock).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
    });
  });

  describe('base URL parts', () => {
    const REFUSED = [
      ['a query', 'https://acme.example.com/jira?next=1'],
      ['an empty query', 'https://acme.example.com/jira?'],
      ['a fragment', 'https://acme.example.com/jira#top'],
      ['an empty fragment', 'https://acme.example.com/jira#'],
      ['a user name', 'https://user@acme.example.com/jira'],
      ['a user name and password', 'https://user:pass@acme.example.com/jira'],
    ] as const;
    const stored = (baseUrl: string) => connectionRow({
      credentials: `enc:${JSON.stringify({ baseUrl, username: 'admin@acme.com', apiToken: 'tok-123' })}`,
    });
    const send = (method: string, path: string, body: unknown) => app.request(`/psa/connections${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const create = (baseUrl: string) => send('POST', '', {
      provider: 'jira', name: 'PSA', credentials: { baseUrl, username: 'admin@acme.com', apiToken: 'tok-123' },
    });

    it.each(REFUSED)('refuses %s on create', async (_label, baseUrl) => {
      const res = await create(baseUrl);
      expect(res.status).toBe(400);
      const { error } = await res.json();
      expect(error).toContain('credentials.baseUrl rejected');
      expect(error).not.toContain('user:pass');
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('accepts a path on create', async () => {
      insertMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);
      expect((await create('https://acme.example.com/jira')).status).toBe(201);
    });

    it.each(REFUSED)('refuses %s when an update writes credentials', async (_label, baseUrl) => {
      selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);
      const res = await send('PATCH', '/conn-1', {
        credentials: { baseUrl, username: 'admin@acme.com', apiToken: 'tok-123' },
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain('credentials.baseUrl rejected');
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('leaves a stored address alone when an update does not write credentials', async () => {
      selectMock.mockReturnValueOnce(makeChain([stored(REFUSED[0][1])]) as never);
      updateMock.mockReturnValueOnce(makeChain([connectionRow({ name: 'Renamed' })]) as never);
      expect((await send('PATCH', '/conn-1', { name: 'Renamed' })).status).toBe(200);
    });

    it.each(REFUSED)('refuses to test a stored address with %s', async (_label, baseUrl) => {
      selectMock.mockReturnValueOnce(makeChain([stored(baseUrl)]) as never);
      const res = await app.request('/psa/connections/conn-1/test', { method: 'POST' });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain('credentials.baseUrl rejected');
      expect(createPSAProviderMock).not.toHaveBeenCalled();
    });
  });

  describe('POST /connections/:id/status body', () => {
    const setStatus = (body: string) => app.request('/psa/connections/conn-1/status', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });

    it.each(['active', 'paused', 'error'])('accepts %s', async (status) => {
      selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);
      const res = await setStatus(JSON.stringify({ status, message: 'x'.repeat(10_000) }));
      expect(res.status).toBe(200);
      // Nothing but the status is taken from the body.
      expect(await res.json()).toEqual({ success: true, status });
      expect(JSON.stringify(vi.mocked(writeRouteAudit).mock.calls)).not.toContain('xxx');
    });

    it.each([
      '{"status":"verified"}', '{"status":""}', `{"status":"${'a'.repeat(5000)}"}`, '{"status":{"a":1}}', '{"status":null}', '{}', '[]', 'null', 'no json',
    ])('refuses %.40s', async (body) => {
      const res = await setStatus(body);
      expect(res.status).toBe(400);
      expect(selectMock).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
    });
  });

  describe('settings in answers', () => {
    const SETTINGS = {
      defaultQueue: 'OPS', defaultBoard: 'Service Board', defaultStatus: 2, autoSync: true, status: 'paused',
      projectKey: 'BRZ', note: 'internal', webhookSecret: 'hook-secret',
    };
    const VISIBLE = { defaultQueue: 'OPS', defaultBoard: 'Service Board', defaultStatus: 2, autoSync: true };
    const row = () => connectionRow({ settings: SETTINGS });

    it('returns only the known keys from the list and the detail', async () => {
      selectMock
        .mockReturnValueOnce(makeChain([row()]) as never)
        .mockReturnValueOnce(makeChain([{ count: 1 }]) as never)
        .mockReturnValueOnce(makeChain([row()]) as never);
      const list = await (await app.request('/psa/connections')).json();
      expect(list.data[0].settings).toEqual(VISIBLE);
      expect(list.data[0].status).toBe('paused');
      const detail = await (await app.request('/psa/connections/conn-1')).json();
      expect(detail.data.settings).toEqual(VISIBLE);
    });

    it('drops a known key that holds an object', async () => {
      selectMock.mockReturnValueOnce(makeChain([connectionRow({ settings: { defaultQueue: { note: 'internal' } } })]) as never);
      const detail = await (await app.request('/psa/connections/conn-1')).json();
      expect(detail.data.settings).toEqual({});
    });

    it('keeps the other keys stored through an update', async () => {
      selectMock.mockReturnValueOnce(makeChain([row()]) as never);
      const set = vi.fn((_values: Record<string, unknown>) => makeChain([row()]));
      updateMock.mockReturnValueOnce({ set } as never);
      const res = await app.request('/psa/connections/conn-1', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaultQueue: 'NEW' } }),
      });
      expect((await res.json()).settings).toEqual(VISIBLE);
      expect(set.mock.calls[0]![0].settings).toEqual({ ...SETTINGS, defaultQueue: 'NEW' });
    });
  });

  describe('settings.status in a request', () => {
    // Only POST /connections/:id/status sets it, with its own checks and audit row.
    it('is not stored by a create', async () => {
      const values = vi.fn((_row: Record<string, unknown>) => ({ returning: vi.fn(async () => [connectionRow()]) }));
      insertMock.mockReturnValueOnce({ values } as never);
      const res = await app.request('/psa/connections', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'jira', name: 'PSA', settings: { defaultQueue: 'OPS', status: 'error' },
          credentials: { baseUrl: 'https://acme.example.com', username: 'a@example.com', apiToken: 't' },
        }),
      });
      expect(res.status).toBe(201);
      expect(values.mock.calls[0]![0].settings).toEqual({ defaultQueue: 'OPS' });
    });

    it.each(['active', 'anything', null])('%j does not change the stored status in an update', async (status) => {
      selectMock.mockReturnValueOnce(makeChain([connectionRow({ settings: { defaultQueue: 'OPS', status: 'paused' } })]) as never);
      const set = vi.fn((_values: Record<string, unknown>) => makeChain([connectionRow()]));
      updateMock.mockReturnValueOnce({ set } as never);
      const res = await app.request('/psa/connections/conn-1', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaultQueue: 'NEW', status } }),
      });
      expect(res.status).toBe(200);
      expect(set.mock.calls[0]![0].settings).toEqual({ defaultQueue: 'NEW', status: 'paused' });
    });
  });

  it.each([[['site-1']], [[]]])('withholds the credential prefill block from a caller limited to sites %j', async (allowedSiteIds) => {
    // Update, delete and test refuse this caller (requireOrgWideIntegrationAccess).
    const setAuth = vi.mocked(authMiddleware).getMockImplementation()!;
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) =>
      setAuth(c, () => { c.set('auth', { ...c.get('auth'), allowedSiteIds }); return next(); }));
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);

    const res = await app.request('/psa/connections/conn-1');

    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).not.toHaveProperty('credentials');
    expect(data).not.toHaveProperty('credentialFields');
    expect(data.hasCredentials).toBe(true);
  });

  it('derives paused status from settings.status', async () => {
    selectMock.mockReturnValueOnce(
      makeChain([connectionRow({ settings: { status: 'paused' } })]) as never
    );

    const res = await app.request('/psa/connections/conn-1', { method: 'GET' });

    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.status).toBe('paused');
  });

  it('updates name without touching credentials', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);
    const setSpy = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({
        returning: vi.fn(async () => [connectionRow({ name: 'Renamed PSA' })])
      }))
    }));
    updateMock.mockReturnValueOnce({ set: setSpy } as any);

    const res = await app.request('/psa/connections/conn-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed PSA' })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.name).toBe('Renamed PSA');
    expect(setSpy).toHaveBeenCalledWith(expect.not.objectContaining({ credentials: expect.anything() }));
  });

  it('merges PATCHed credentials over the stored blob (untouched secrets survive)', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);
    const setSpy = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({
        returning: vi.fn(async () => [connectionRow()])
      }))
    }));
    updateMock.mockReturnValueOnce({ set: setSpy } as any);

    const res = await app.request('/psa/connections/conn-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        credentials: { apiToken: 'tok-NEW', password: null }
      })
    });

    expect(res.status).toBe(200);
    const setArg = setSpy.mock.calls[0]![0] as { credentials: string };
    const persisted = JSON.parse(setArg.credentials.replace(/^enc:/, ''));
    // apiToken overwritten, password deleted via explicit null, the rest kept.
    expect(persisted).toEqual({
      baseUrl: 'https://acme.atlassian.net',
      username: 'admin@acme.com',
      apiToken: 'tok-NEW'
    });
  });

  it('does not carry stored PSA credentials to a changed origin', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);

    const res = await app.request('/psa/connections/conn-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credentials: { baseUrl: 'https://attacker.example' } })
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringMatching(/credentials.*re-entered|missing required credential/i)
    });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('allows a changed PSA origin with a complete replacement credential set', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);
    const setSpy = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({ returning: vi.fn(async () => [connectionRow()]) }))
    }));
    updateMock.mockReturnValueOnce({ set: setSpy } as any);

    const res = await app.request('/psa/connections/conn-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        credentials: {
          baseUrl: 'https://replacement.atlassian.net',
          username: 'replacement@example.com',
          apiToken: 'replacement-token',
        },
      })
    });

    expect(res.status).toBe(200);
    const setArg = setSpy.mock.calls[0]![0] as { credentials: string };
    const persisted = JSON.parse(setArg.credentials.replace(/^enc:/, ''));
    expect(persisted).toEqual({
      baseUrl: 'https://replacement.atlassian.net',
      username: 'replacement@example.com',
      apiToken: 'replacement-token',
    });
  });

  it('drops optional stored PSA authorization when replacing an origin', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow({
      provider: 'connectwise',
      credentials: `enc:${JSON.stringify({
        baseUrl: 'https://old.connectwise.example',
        companyId: 'old-company',
        publicKey: 'old-public',
        privateKey: 'old-private',
        clientId: 'optional-stored-client-id',
      })}`,
    })]) as never);
    const setSpy = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({ returning: vi.fn(async () => [connectionRow({ provider: 'connectwise' })]) }))
    }));
    updateMock.mockReturnValueOnce({ set: setSpy } as any);

    const res = await app.request('/psa/connections/conn-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        credentials: {
          baseUrl: 'https://new.connectwise.example',
          companyId: 'new-company',
          publicKey: 'new-public',
          privateKey: 'new-private',
        },
      })
    });

    expect(res.status).toBe(200);
    const setArg = setSpy.mock.calls[0]![0] as { credentials: string };
    const persisted = JSON.parse(setArg.credentials.replace(/^enc:/, ''));
    expect(persisted).toEqual({
      baseUrl: 'https://new.connectwise.example',
      companyId: 'new-company',
      publicKey: 'new-public',
      privateKey: 'new-private',
    });
  });

  it('merges PATCHed settings so an edit cannot silently un-pause a connection', async () => {
    // settings.status is written by POST /connections/:id/status and is NOT a
    // field the edit form round-trips, so a wholesale replace reactivated a
    // paused connection on a rename.
    selectMock.mockReturnValueOnce(
      makeChain([connectionRow({ settings: { defaultQueue: 'OPS', status: 'paused' } })]) as never
    );
    const setSpy = vi.fn((values: Record<string, unknown>) => ({
      where: vi.fn(() => ({
        returning: vi.fn(async () => [connectionRow({ name: 'Renamed PSA', settings: values.settings })])
      }))
    }));
    updateMock.mockReturnValueOnce({ set: setSpy } as any);

    const res = await app.request('/psa/connections/conn-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      // Exactly what the web form sends: every settings key it knows about,
      // none of which is `status`.
      body: JSON.stringify({ name: 'Renamed PSA', settings: { defaultQueue: 'OPS', syncEnabled: true } })
    });

    expect(res.status).toBe(200);
    const setArg = setSpy.mock.calls[0]![0] as { settings: Record<string, unknown> };
    expect(setArg.settings.status).toBe('paused');
    expect(setArg.settings.syncEnabled).toBe(true);

    const body = await res.json();
    expect(body.status).toBe('paused');
  });

  it('clears stale alternative-auth material when rotating a Jira PAT to a password', async () => {
    // Auth-group-aware merge: supplying a key from the password group drops the
    // PAT group. A plain merge left the PAT in place and the adapter keeps
    // preferring it, so the rotation silently did nothing.
    selectMock.mockReturnValueOnce(makeChain([connectionRow({
      credentials: `enc:${JSON.stringify({
        baseUrl: 'https://jira.acme.internal',
        type: 'server',
        username: 'svc-breeze',
        personalAccessToken: 'pat-OLD'
      })}`
    })]) as never);
    const setSpy = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({ returning: vi.fn(async () => [connectionRow()]) }))
    }));
    updateMock.mockReturnValueOnce({ set: setSpy } as any);

    const res = await app.request('/psa/connections/conn-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credentials: { password: 'pw-NEW' } })
    });

    expect(res.status).toBe(200);
    const setArg = setSpy.mock.calls[0]![0] as { credentials: string };
    const persisted = JSON.parse(setArg.credentials.replace(/^enc:/, ''));
    expect(persisted.personalAccessToken).toBeUndefined();
    expect(persisted.password).toBe('pw-NEW');
    // Shared, non-auth-group keys survive the rotation.
    expect(persisted.username).toBe('svc-breeze');
    expect(persisted.baseUrl).toBe('https://jira.acme.internal');
  });

  it('does not revalidate credentials on a rename-only PATCH of a legacy-shaped connection', async () => {
    // Legacy blobs predate per-provider validation. Renaming one must not
    // resurface that as a 400 — validation runs only when credentials are set.
    selectMock.mockReturnValueOnce(makeChain([connectionRow({
      provider: 'connectwise',
      credentials: `enc:${JSON.stringify({ baseUrl: 'https://api-na.myconnectwise.net', apiKey: 'legacy' })}`
    })]) as never);
    const setSpy = vi.fn((_values: Record<string, unknown>) => ({
      where: vi.fn(() => ({
        returning: vi.fn(async () => [connectionRow({ provider: 'connectwise', name: 'Renamed CW' })])
      }))
    }));
    updateMock.mockReturnValueOnce({ set: setSpy } as any);

    const res = await app.request('/psa/connections/conn-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed CW' })
    });

    expect(res.status).toBe(200);
    expect(setSpy).toHaveBeenCalled();
  });

  it('rejects a credential PATCH whose merged blob is incomplete for the provider', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow({
      provider: 'connectwise',
      credentials: `enc:${JSON.stringify({ baseUrl: 'https://api-na.myconnectwise.net', apiKey: 'legacy' })}`
    })]) as never);

    const res = await app.request('/psa/connections/conn-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credentials: { companyId: 'acme' } })
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('missing required credential field');
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('rejects empty updates', async () => {
    const res = await app.request('/psa/connections/conn-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });

    expect(res.status).toBe(400);
  });

  it('deletes a PSA connection and its ticket mappings', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);

    const res = await app.request('/psa/connections/conn-1', { method: 'DELETE' });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(deleteMock).toHaveBeenCalledTimes(2);
  });

  it('refuses (409) to delete a connection while alert-ticket mappings are mid-operation (#10499 W2-A)', async () => {
    const lockChain = makeChain([{ id: 'conn-1' }]);
    selectMock
      .mockReturnValueOnce(makeChain([connectionRow()]) as never)
      .mockReturnValueOnce(lockChain as never)
      .mockReturnValueOnce(makeChain([{ count: 2 }]) as never);

    const res = await app.request('/psa/connections/conn-1', { method: 'DELETE' });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ code: 'psa_connection_has_open_alert_tickets', openMappings: 2 });
    // The connection row is locked first, so a concurrent W2-B admission
    // (whose FK check takes KEY SHARE on it) cannot slip a mapping in.
    expect(lockChain.for).toHaveBeenCalledWith('update');
    expect(deleteMock).not.toHaveBeenCalled();
  });

  it('deletes terminal mappings with the connection when none are mid-operation', async () => {
    selectMock
      .mockReturnValueOnce(makeChain([connectionRow()]) as never)
      .mockReturnValueOnce(makeChain([{ id: 'conn-1' }]) as never)
      .mockReturnValueOnce(makeChain([{ count: 0 }]) as never);

    const res = await app.request('/psa/connections/conn-1', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(deleteMock).toHaveBeenCalledTimes(2);
  });

  it('runs a real connection test and persists verified on success', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);
    const setSpy = vi.fn((_values: Record<string, unknown>) => ({ where: vi.fn(async () => []) }));
    updateMock.mockReturnValueOnce({ set: setSpy } as any);
    const testConnection = vi.fn(async () => ({ success: true, message: 'Connected as Admin' }));
    createPSAProviderMock.mockReturnValueOnce({ testConnection });

    const res = await app.request('/psa/connections/conn-1/test', { method: 'POST' });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true, message: 'Connected as Admin' });

    expect(createPSAProviderMock).toHaveBeenCalledWith(
      'jira',
      expect.objectContaining({ baseUrl: 'https://acme.atlassian.net', apiToken: 'tok-123' }),
      { defaultQueue: 'OPS' }
    );
    expect(testConnection).toHaveBeenCalledTimes(1);
    expect(resumeTicketingMock).not.toHaveBeenCalled();
    expect(writeRouteAudit).toHaveBeenCalledTimes(1);
    const setArg = setSpy.mock.calls[0]![0] as { syncSettings: Record<string, unknown> };
    expect(setArg.syncSettings.status).toBe('verified');
    expect(typeof setArg.syncSettings.lastTestedAt).toBe('string');
  });

  it('does not resume alert ticketing for an org-owned connection even if config is present', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow({ alertTicketing: { enabled: true } })]) as never);
    createPSAProviderMock.mockReturnValueOnce({ testConnection: vi.fn(async () => ({ success: true })) });
    const res = await app.request('/psa/connections/conn-1/test', { method: 'POST' });
    expect(await res.json()).toEqual({ success: true, message: 'Credentials verified' });
    expect(resumeTicketingMock).not.toHaveBeenCalled();
    expect(writeRouteAudit).toHaveBeenCalledTimes(1);
  });

  it('returns success:false and persists failed when the provider rejects the credentials', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);
    const setSpy = vi.fn((_values: Record<string, unknown>) => ({ where: vi.fn(async () => []) }));
    updateMock.mockReturnValueOnce({ set: setSpy } as any);
    createPSAProviderMock.mockReturnValueOnce({
      testConnection: vi.fn(async () => ({ success: false, message: 'Jira API error (401): bad token' }))
    });

    const res = await app.request('/psa/connections/conn-1/test', { method: 'POST' });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(resumeTicketingMock).not.toHaveBeenCalled();
    expect(body.error).toBe('Jira API error (401): bad token');

    const setArg = setSpy.mock.calls[0]![0] as { syncSettings: Record<string, unknown> };
    expect(setArg.syncSettings.status).toBe('failed');
  });

  it('names a refused connection by kind only when testConnection throws a transport error', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);
    updateMock.mockReturnValueOnce({ set: vi.fn(() => ({ where: vi.fn(async () => []) })) } as any);
    createPSAProviderMock.mockReturnValueOnce({
      testConnection: vi.fn(async () => {
        throw Object.assign(new Error('connect ECONNREFUSED 203.0.113.9:443'), { code: 'ECONNREFUSED' });
      })
    });

    const res = await app.request('/psa/connections/conn-1/test', { method: 'POST' });

    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain('the connection was refused');
    expect(body.error).not.toContain('203.0.113.9');
  });

  it('maps PsaConfigError to a 400 instead of a deep TypeError', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);
    createPSAProviderMock.mockImplementationOnce(() => {
      throw new PsaConfigError('jira connection is missing required credential field(s): baseUrl');
    });

    const res = await app.request('/psa/connections/conn-1/test', { method: 'POST' });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('missing required credential field');
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('returns 404 when testing a nonexistent connection', async () => {
    selectMock.mockReturnValueOnce(makeChain([]) as never);

    const res = await app.request('/psa/connections/missing/test', { method: 'POST' });

    expect(res.status).toBe(404);
    expect(createPSAProviderMock).not.toHaveBeenCalled();
  });

  it('answers sync with an honest 501 and performs no DB work', async () => {
    const res = await app.request('/psa/connections/conn-1/sync', { method: 'POST' });

    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body.error).toBe('PSA ticket sync is not implemented yet');
    expect(selectMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('lists PSA tickets for a connection', async () => {
    selectMock.mockReturnValueOnce(makeChain([connectionRow()]) as never);

    const res = await app.request('/psa/connections/conn-1/tickets?page=1&limit=10', {
      method: 'GET'
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.pagination).toBeDefined();
  });

  it('narrows PSA ticket lists through mapped device sites for site-restricted callers', async () => {
    const rowsChain = makeChain([]);
    const countChain = makeChain([{ count: 0 }]);
    selectMock
      .mockReturnValueOnce(rowsChain as never)
      .mockReturnValueOnce(countChain as never);

    const res = await app.request('/psa/tickets?page=1&limit=10', {
      method: 'GET',
      headers: { 'x-restrict-site': 'site-allowed' },
    });

    expect(res.status).toBe(200);
    expect(rowsChain.leftJoin).toHaveBeenCalled();
    expect(countChain.leftJoin).toHaveBeenCalled();
  });

  it('lists ledger fields and counts all states within the same tenant and connection', async () => {
    const connection = '11111111-1111-4111-8111-111111111111';
    const ledger = { createState: 'needs_attention', closeState: 'none', noteState: 'none', lastError: 'create_outcome_unresolved',
      lastErrorClass: 'unknown_outcome', externalTicketNumber: null, source: 'manual', attempts: 2, nextAttemptAt: null,
      alertId: 'alert-1', createAnywayUsed: true };
    const rows = makeChain([{ id: 'mapping-1', connectionId: connection, externalTicketId: null, ...ledger }]);
    const count = makeChain([{ count: 1 }]);
    const counts = makeChain([{ state: 'needs_attention', count: 1 }, { state: 'created', count: 10 }]);
    selectMock.mockReturnValueOnce(rows as never).mockReturnValueOnce(count as never).mockReturnValueOnce(counts as never);
    const response = await app.request(`/psa/tickets?connectionId=${connection}&createState=failed,needs_attention&includeCounts=true`, {
      headers: { 'x-restrict-site': 'site-allowed' },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data[0]).toMatchObject(ledger);
    expect(body.counts).toEqual({ needs_attention: 1, created: 10 });
    expect(body.pagination).toMatchObject({ total: 1, totalPages: 1 });
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect();
    for (const chain of [rows, count, counts]) {
      expect(chain.leftJoin).toHaveBeenCalled();
      const query = dialect.sqlToQuery(chain.where.mock.calls[0][0]);
      expect(query.params).toContain(connection);
      expect(query.params).toContain('site-allowed');
      expect(query.params).toContain('org-123');
    }
    expect(dialect.sqlToQuery(rows.where.mock.calls[0][0]).params).toContain('needs_attention');
    expect(dialect.sqlToQuery(counts.where.mock.calls[0][0]).params).not.toContain('needs_attention');
    expect((selectMock.mock.calls[0] as unknown[])[0]).toMatchObject({ createState: expect.anything(), createAnywayUsed: expect.anything() });
  });
  it.each(['connectionId=invalid', 'createState=unknown', 'createState=', 'includeCounts=maybe'])('rejects invalid ticket filters %s', async query => {
    expect((await app.request(`/psa/tickets?${query}`)).status).toBe(400);
    expect(selectMock).not.toHaveBeenCalled();
  });

  // ---- Dual ownership: org XOR partner (epic #2135) ----

  describe('dual ownership (org XOR partner)', () => {
    /** Install a partner-scope auth context. `orgAccess` drives the partner-wide gate. */
    function asPartner(opts: {
      partnerId?: string;
      orgAccess?: 'all' | 'selected' | 'none' | null;
      orgs?: string[];
    } = {}) {
      const partnerId = opts.partnerId ?? 'partner-1';
      const orgs = opts.orgs ?? ['org-123'];
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'partner',
          partnerId,
          partnerOrgAccess: opts.orgAccess ?? 'all',
          orgId: null,
          user: { id: 'user-123', email: 'test@example.com' },
          canAccessOrg: (orgId: string) => orgs.includes(orgId),
          accessibleOrgIds: orgs,
          orgCondition: (col: unknown) => ({ orgIn: col, value: orgs })
        });
        return next();
      });
    }

    const partnerOwnedRow = (overrides: Record<string, unknown> = {}) =>
      connectionRow({ orgId: null, partnerId: 'partner-1', ...overrides });

    it('resumes configured partner ticketing after a successful connection test', async () => {
      asPartner();
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow({ alertTicketing: { enabled: true } })]) as never);
      createPSAProviderMock.mockReturnValueOnce({ testConnection: vi.fn(async () => ({ success: true })) });
      const res = await app.request('/psa/connections/conn-1/test', { method: 'POST' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, message: 'Credentials verified' });
      expect(resumeTicketingMock).toHaveBeenCalledWith('conn-1', expect.any(Function));
      const auditResume = vi.mocked(resumeTicketingMock).mock.calls[0]![1] as unknown as () => void;
      auditResume();
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'psa.alert_ticketing.resume', details: expect.objectContaining({ reason: 'successful_connection_test' }),
      }));
    });

    it('does not resume or warn for a partner connection without alert ticketing', async () => {
      asPartner();
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow({ alertTicketing: null })]) as never);
      createPSAProviderMock.mockReturnValueOnce({ testConnection: vi.fn(async () => ({ success: true })) });
      const res = await app.request('/psa/connections/conn-1/test', { method: 'POST' });
      expect(await res.json()).toEqual({ success: true, message: 'Credentials verified' });
      expect(resumeTicketingMock).not.toHaveBeenCalled();
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
    });

    it('returns verified success with a warning when ticketing resume fails', async () => {
      asPartner();
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow({ alertTicketing: { enabled: true } })]) as never);
      createPSAProviderMock.mockReturnValueOnce({ testConnection: vi.fn(async () => ({ success: true })) });
      const error = new Error('resume failed');
      resumeTicketingMock.mockRejectedValueOnce(error);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await app.request('/psa/connections/conn-1/test', { method: 'POST' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true, warning: expect.any(String) });
      expect(log).toHaveBeenCalledWith('[psa] Failed to resume alert ticketing', expect.objectContaining({ connectionId: 'conn-1' }));
      expect(captureException).toHaveBeenCalledWith(error, undefined, { psa_connection_id: 'conn-1' });
      log.mockRestore();
    });

    it('creates a partner-wide connection with org_id NULL and the token partner', async () => {
      asPartner({ orgAccess: 'all' });
      const values = vi.fn((_row: Record<string, unknown>) => ({ returning: vi.fn(async () => [partnerOwnedRow()]) }));
      insertMock.mockReturnValueOnce({ values } as any);

      const res = await app.request('/psa/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerScope: 'partner',
          provider: 'jira',
          name: 'MSP Jira',
          credentials: { baseUrl: 'https://acme.atlassian.net', username: 'a@acme.com', apiToken: 't' }
        })
      });

      expect(res.status).toBe(201);
      // The XOR: org_id NULL, partner_id from the CALLER'S TOKEN (never the body).
      const inserted = values.mock.calls[0]![0] as Record<string, unknown>;
      expect(inserted.orgId).toBeNull();
      expect(inserted.partnerId).toBe('partner-1');

      const body = await res.json();
      expect(body.ownerScope).toBe('partner');
      expect(body.orgId).toBeNull();
    });

    it('ignores a body-supplied orgId when ownerScope is partner', async () => {
      asPartner({ orgAccess: 'all' });
      const values = vi.fn((_row: Record<string, unknown>) => ({ returning: vi.fn(async () => [partnerOwnedRow()]) }));
      insertMock.mockReturnValueOnce({ values } as any);

      const res = await app.request('/psa/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerScope: 'partner',
          orgId: '11111111-1111-4111-8111-111111111111',
          provider: 'jira',
          name: 'MSP Jira',
          credentials: { baseUrl: 'https://acme.atlassian.net', username: 'a@acme.com', apiToken: 't' }
        })
      });

      expect(res.status).toBe(201);
      expect((values.mock.calls[0]![0] as Record<string, unknown>).orgId).toBeNull();
    });

    it('denies partner-wide create without full partner org access', async () => {
      asPartner({ orgAccess: 'selected' });

      const res = await app.request('/psa/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerScope: 'partner',
          provider: 'jira',
          name: 'MSP Jira',
          credentials: { baseUrl: 'https://acme.atlassian.net', username: 'a@acme.com', apiToken: 't' }
        })
      });

      expect(res.status).toBe(403);
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('denies partner-wide create from an org-scope caller', async () => {
      // Default beforeEach auth is org scope with partnerId null.
      const res = await app.request('/psa/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ownerScope: 'partner',
          provider: 'jira',
          name: 'MSP Jira',
          credentials: { baseUrl: 'https://acme.atlassian.net', username: 'a@acme.com', apiToken: 't' }
        })
      });

      expect(res.status).toBe(403);
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('defaults to an org-owned connection when ownerScope is omitted', async () => {
      const values = vi.fn((_row: Record<string, unknown>) => ({ returning: vi.fn(async () => [connectionRow({ partnerId: null })]) }));
      insertMock.mockReturnValueOnce({ values } as any);

      const res = await app.request('/psa/connections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'jira',
          name: 'Customer Jira',
          credentials: { baseUrl: 'https://acme.atlassian.net', username: 'a@acme.com', apiToken: 't' }
        })
      });

      expect(res.status).toBe(201);
      const inserted = values.mock.calls[0]![0] as Record<string, unknown>;
      expect(inserted.orgId).toBe('org-123');
      expect(inserted.partnerId).toBeNull();
      expect((await res.json()).ownerScope).toBe('organization');
    });

    it('lets the owning partner read a partner-wide connection', async () => {
      asPartner({ orgAccess: 'all' });
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow()]) as never);

      const res = await app.request('/psa/connections/conn-1', { method: 'GET' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.ownerScope).toBe('partner');
      expect(body.data.orgId).toBeNull();
    });

    it('denies a DIFFERENT partner access to a partner-wide connection', async () => {
      asPartner({ partnerId: 'partner-2', orgAccess: 'all' });
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow()]) as never);

      const res = await app.request('/psa/connections/conn-1', { method: 'GET' });

      expect(res.status).toBe(403);
    });

    it('denies an org-scope caller access to a partner-wide connection', async () => {
      // Org tokens carry a partnerId but never pass breeze_has_partner_access,
      // so the app layer must refuse rather than 200-with-no-rows.
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow()]) as never);

      const res = await app.request('/psa/connections/conn-1', { method: 'GET' });

      expect(res.status).toBe(403);
    });

    it('denies PATCH of a partner-wide connection without full partner org access', async () => {
      asPartner({ orgAccess: 'selected' });
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow()]) as never);

      const res = await app.request('/psa/connections/conn-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' })
      });

      expect(res.status).toBe(403);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('denies DELETE of a partner-wide connection without full partner org access', async () => {
      asPartner({ orgAccess: 'selected' });
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow()]) as never);

      const res = await app.request('/psa/connections/conn-1', { method: 'DELETE' });

      expect(res.status).toBe(403);
      expect(deleteMock).not.toHaveBeenCalled();
    });

    it('denies status changes on a partner-wide connection without full partner org access', async () => {
      asPartner({ orgAccess: 'selected' });
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow()]) as never);

      const res = await app.request('/psa/connections/conn-1/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'paused' })
      });

      expect(res.status).toBe(403);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('allows a full partner admin to PATCH a partner-wide connection', async () => {
      asPartner({ orgAccess: 'all' });
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow()]) as never);
      updateMock.mockReturnValueOnce(makeChain([partnerOwnedRow({ name: 'Renamed' })]) as never);

      const res = await app.request('/psa/connections/conn-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' })
      });

      expect(res.status).toBe(200);
      expect((await res.json()).ownerScope).toBe('partner');
    });

    it('rejects ownerScope on PATCH (ownership is immutable)', async () => {
      asPartner({ orgAccess: 'all' });

      const res = await app.request('/psa/connections/conn-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerScope: 'organization' })
      });

      // Unknown key only => no recognised updates.
      expect(res.status).toBe(400);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('withholds the credential prefill from a partner user who cannot manage partner-wide rows', async () => {
      // orgs:write alone is NOT enough (review finding 5). This caller is
      // refused every mutation on the row, so handing them the edit-form
      // prefill would leak the exact material #3291 gated to someone who
      // cannot use it.
      asPartner({ orgAccess: 'selected' });
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow()]) as never);

      const res = await app.request('/psa/connections/conn-1', { method: 'GET' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.credentials).toBeUndefined();
      expect(body.data.credentialFields).toBeUndefined();
      // The non-gated public boolean stays.
      expect(body.data.hasCredentials).toBe(true);
    });

    it('still gives the credential prefill to a full partner admin', async () => {
      asPartner({ orgAccess: 'all' });
      selectMock.mockReturnValueOnce(makeChain([partnerOwnedRow()]) as never);

      const res = await app.request('/psa/connections/conn-1', { method: 'GET' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.credentials).toBeDefined();
      expect(body.data.credentialFields).toBeDefined();
    });

    it('scopes GET /tickets by the mapping org anchors, NOT by joining psa_connections', async () => {
      // The innerJoin had to go: psa_connections RLS hides partner-wide rows
      // from org tokens, so joining dropped every ticket about an org's own
      // device whenever the MSP's PSA was partner-wide (review finding 8).
      const rowsChain = makeChain([]);
      const countChain = makeChain([{ count: 0 }]);
      selectMock
        .mockReturnValueOnce(rowsChain as never)
        .mockReturnValueOnce(countChain as never);

      const res = await app.request('/psa/tickets?page=1&limit=10', { method: 'GET' });

      expect(res.status).toBe(200);
      expect(rowsChain.innerJoin).not.toHaveBeenCalled();
      expect(countChain.innerJoin).not.toHaveBeenCalled();
      // A scoping predicate is still applied on both queries.
      expect(rowsChain.where).toHaveBeenCalled();
      expect(countChain.where).toHaveBeenCalled();
      expect(rowsChain.where.mock.calls[0]![0]).toBeDefined();
    });

    it('applies an org filter to GET /connections/:id/tickets, not just connection access', async () => {
      // Review finding 1: this route previously applied NO org filter once
      // ensureConnectionAccess passed, so a restricted partner user read every
      // org's external ticket ids through a partner-wide connection.
      asPartner({ orgAccess: 'selected', orgs: ['org-123'] });
      const rowsChain = makeChain([]);
      const countChain = makeChain([{ count: 0 }]);
      selectMock
        .mockReturnValueOnce(makeChain([partnerOwnedRow()]) as never)
        .mockReturnValueOnce(rowsChain as never)
        .mockReturnValueOnce(countChain as never);

      const res = await app.request('/psa/connections/conn-1/tickets?page=1&limit=10', {
        method: 'GET'
      });

      expect(res.status).toBe(200);
      // connectionId eq + the org-anchor condition => more than one predicate.
      const whereArg = rowsChain.where.mock.calls[0]![0] as { queryChunks?: unknown[] };
      expect(whereArg).toBeDefined();
      expect(countChain.where).toHaveBeenCalled();
    });

    it('GET /connections/:id anchors the lookup on the access axis, not id alone', async () => {
      // Review finding (#4998): with the partner-wide SELECT branch in RLS, an
      // org caller can now fetch a partner-wide row by id and relies solely on
      // ensureConnectionAccess to reject it. The lookup must carry the same
      // axis filter the list route uses so a future caller that forgets the
      // gate gets "not found" rather than the row.
      const orgCondition = vi.fn((col: unknown) => ({ orgEq: col, value: 'org-123' }));
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          partnerId: null,
          partnerOrgAccess: null,
          orgId: 'org-123',
          user: { id: 'user-123', email: 'test@example.com' },
          canAccessOrg: (orgId: string) => orgId === 'org-123',
          accessibleOrgIds: ['org-123'],
          orgCondition
        });
        return next();
      });
      const chain = makeChain([connectionRow({ partnerId: null })]);
      selectMock.mockReturnValueOnce(chain as never);

      const res = await app.request('/psa/connections/conn-1', { method: 'GET' });

      expect(res.status).toBe(200);
      expect(orgCondition).toHaveBeenCalledWith('psa_connections.org_id');
    });

    it('serializes ownerScope organization for an org-owned row', async () => {
      selectMock.mockReturnValueOnce(makeChain([connectionRow({ partnerId: null })]) as never);

      const res = await app.request('/psa/connections/conn-1', { method: 'GET' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.ownerScope).toBe('organization');
      expect(body.data.orgId).toBe('org-123');
    });
  });

  it('denies partner access when the organization is not linked', async () => {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'partner',
        partnerId: 'partner-123',
        orgId: null,
        user: { id: 'user-123', email: 'test@example.com' },
        canAccessOrg: () => false,
        accessibleOrgIds: [],
        orgCondition: (col: unknown) => ({ orgIn: col, value: [] })
      });
      return next();
    });
    selectMock.mockReturnValueOnce(makeChain([connectionRow({ orgId: 'org-denied' })]) as never);

    const res = await app.request('/psa/connections/conn-1', { method: 'GET' });

    expect(res.status).toBe(403);
  });
});
