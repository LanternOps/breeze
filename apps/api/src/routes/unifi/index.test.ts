import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// The holding-org refusal reads the org; the positional db mocks below do not model it.
vi.mock('../../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));

const PARTNER_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID = '22222222-2222-2222-2222-222222222222';
const SITE_ID = '33333333-3333-3333-3333-333333333333';
const CONN_ID = '44444444-4444-4444-4444-444444444444';
const DEVICE_ID = '66666666-6666-6666-6666-666666666666';

const { authState } = vi.hoisted(() => {
  const authState = {
    partnerId: '11111111-1111-1111-1111-111111111111' as string | null,
    scope: 'partner' as 'partner' | 'organization' | 'system',
    partnerOrgAccess: 'all' as 'all' | 'selected' | 'none' | null,
  };
  return { authState };
});

// The real module drags in the whole sync stack (and its schema imports); the route only needs the pure predicate,
// which telemetryReadModel.test.ts exercises against the real implementation.
vi.mock('../../services/unifi/unifiSyncService', () => ({
  isUnifiDeviceOnline: (s: string | null | undefined) => ['connected', 'online'].includes((s ?? '').trim().toLowerCase()),
}));

vi.mock('../../middleware/auth', () => ({
  withAuthDbAccessContext: vi.fn(async (_auth, fn) => fn()),
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: authState.scope,
      partnerId: authState.partnerId,
      partnerOrgAccess: authState.partnerOrgAccess,
      orgId: null,
      canAccessOrg: vi.fn(() => true),
      user: { id: '55555555-5555-5555-5555-555555555555', email: 'admin@example.com' },
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../../services/permissions', () => ({
  PERMISSIONS: {
    BILLING_MANAGE: { resource: 'billing', action: 'manage' },
  },
}));

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock('../../db/schema', () => ({
  unifiSiteMappings: {
    integrationId: 'unifi_site_mappings.integration_id',
    orgId: 'unifi_site_mappings.org_id',
    siteId: 'unifi_site_mappings.site_id',
    unifiHostId: 'unifi_site_mappings.unifi_host_id',
    unifiSiteId: 'unifi_site_mappings.unifi_site_id',
    unifiHostName: 'unifi_site_mappings.unifi_host_name',
    unifiSiteName: 'unifi_site_mappings.unifi_site_name',
    wanMetricsAt: 'unifi_site_mappings.wan_metrics_at',
    updatedAt: 'unifi_site_mappings.updated_at',
  },
  unifiSyncRuns: {
    integrationId: 'unifi_sync_runs.integration_id',
    startedAt: 'unifi_sync_runs.started_at',
  },
  unifiCollectors: {
    id: 'unifi_collectors.id',
    integrationId: 'unifi_collectors.integration_id',
    orgId: 'unifi_collectors.org_id',
    siteId: 'unifi_collectors.site_id',
    unifiHostId: 'unifi_collectors.unifi_host_id',
    collectorDeviceId: 'unifi_collectors.collector_device_id',
  },
  unifiDeviceTelemetry: {
    siteId: 'unifi_device_telemetry.site_id',
    orgId: 'unifi_device_telemetry.org_id',
  },
  unifiClients: {
    siteId: 'unifi_clients.site_id',
    orgId: 'unifi_clients.org_id',
  },
  sites: {
    id: 'sites.id',
    orgId: 'sites.org_id',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.org_id',
  },
}));

vi.mock('../../services/unifi/unifiConnectionService', () => ({
  getConnection: vi.fn(),
  upsertConnection: vi.fn(),
  deleteConnection: vi.fn(),
  markStatus: vi.fn(),
  UnifiMultiKeyError: class UnifiMultiKeyError extends Error {
    readonly code = 'UNIFI_MULTI_KEY' as const;
  },
}));

vi.mock('../../services/unifi/unifiKeyService', () => ({
  getSyncKeys: vi.fn(),
  listKeys: vi.fn(async () => []),
  countEnabledKeys: vi.fn(async () => 1),
}));

vi.mock('../../services/unifi/unifiCollectorService', () => ({
  listCollectors: vi.fn(),
  upsertCollector: vi.fn(),
  upsertSelfHostedController: vi.fn(),
  deleteCollector: vi.fn(),
}));

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

vi.mock('../../services/unifi/unifiClient', async (importActual) => {
  // Keep the real UnifiApiError so the route's `err instanceof UnifiApiError`
  // auth-vs-infra branch works under the mock.
  const actual = await importActual<typeof import('../../services/unifi/unifiClient')>();
  return {
    ...actual,
    createUnifiClient: vi.fn(() => ({
      listHosts: vi.fn(async () => []),
      listSitesForSync: vi.fn(async () => ({ sites: [], hostsWithDroppedRows: new Set<string>(), rowsWithoutHostId: 0 })),
      listSites: vi.fn(async () => []),
    })),
  };
});

vi.mock('../../jobs/unifiWorker', () => ({
  enqueueUnifiSync: vi.fn(async () => undefined),
}));

vi.mock('../../services/mappableOrgs', () => ({
  loadMappableOrgs: vi.fn(async () => []),
}));

vi.mock('../../services/topology/unifiAuthority', () => ({
  snapshotUnifiMappings: vi.fn(async () => [{ id: 'before-mapping' }]),
  revokeUnifiMappingDrift: vi.fn(async () => 0),
  snapshotUnifiCollectors: vi.fn(async () => [{ id: 'before-collector' }]),
  revokeUnifiCollectorDrift: vi.fn(async () => 0),
}));

import { unifiRoutes } from './index';
import * as svc from '../../services/unifi/unifiConnectionService';
import * as keySvc from '../../services/unifi/unifiKeyService';
import * as collectorSvc from '../../services/unifi/unifiCollectorService';
import { db, runOutsideDbContext } from '../../db';
import * as topologyAuthority from '../../services/topology/unifiAuthority';
import { managedOrgRefusal } from '../../services/unassignedPool/protectedOrg';
import { writeRouteAudit } from '../../services/auditEvents';

function cloudConn() {
  return {
    id: CONN_ID,
    partnerId: PARTNER_ID,
    connectionType: 'cloud' as const,
    baseUrl: 'https://api.ui.com',
    accountLabel: null,
    isActive: true,
    status: 'connected' as const,
    lastSyncAt: null,
    lastSyncStatus: null,
    lastSyncError: null,
  };
}

function oneKey(apiKey: string) {
  return { baseUrl: 'https://api.ui.com', keys: [{ id: 'key-1', label: 'Global', apiKey, keyLast4: null, lastSeenHostIds: null }] };
}

describe('unifi routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset db mock queues so a previous test's mockReturnValueOnce doesn't leak
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    // Default chainable for the /hosts suggestions query (db.select().from().where()).
    // Tests that need a different shape override with mockReturnValueOnce.
    vi.mocked(db.select).mockReturnValue({
      from: () => ({ where: () => Promise.resolve([]) }),
    } as unknown as ReturnType<typeof db.select>);
    // Reset service mock implementations so mockResolvedValue from a previous
    // test doesn't persist (clearAllMocks only clears call history, not impls)
    vi.mocked(svc.getConnection).mockReset();
    vi.mocked(keySvc.getSyncKeys).mockReset();
    vi.mocked(keySvc.listKeys).mockReset();
    vi.mocked(keySvc.listKeys).mockResolvedValue([]);
    vi.mocked(svc.upsertConnection).mockReset();
    vi.mocked(svc.deleteConnection).mockReset();
    vi.mocked(collectorSvc.listCollectors).mockReset();
    vi.mocked(collectorSvc.upsertCollector).mockReset();
    vi.mocked(collectorSvc.deleteCollector).mockReset();
    vi.mocked(collectorSvc.upsertSelfHostedController).mockReset();
    authState.scope = 'partner';
    authState.partnerId = PARTNER_ID;
    authState.partnerOrgAccess = 'all';
  });

  it.each([
    ['GET', '/'],
    ['POST', '/connect'],
    ['POST', '/connect-self-hosted'],
    ['POST', '/test'],
    ['POST', '/disconnect'],
    ['GET', '/hosts'],
    ['PUT', '/mappings'],
    ['GET', '/mappings'],
    ['GET', '/collectors'],
    ['PUT', '/collectors'],
    ['PUT', '/controllers'],
    ['DELETE', '/collectors/host-1'],
    ['GET', '/telemetry'],
    ['POST', '/sync'],
    ['GET', '/sync-runs'],
    ['GET', '/controller-sites'],
    // #11808 W3: the key routes are mounted behind the same guard.
    ['GET', '/keys'],
    ['POST', '/keys'],
    ['PATCH', '/keys/77777777-7777-4777-8777-777777777777'],
    ['DELETE', '/keys/77777777-7777-4777-8777-777777777777'],
    ['POST', '/keys/77777777-7777-4777-8777-777777777777/test'],
  ])('rejects selected-org partner access before shared integration work: %s %s', async (method, path) => {
    authState.partnerOrgAccess = 'selected';

    const res = await unifiRoutes.request(path, { method });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
    expect(svc.getConnection).not.toHaveBeenCalled();
  });

  it('runs UniFi connection validation outside the request DB context', async () => {
    vi.mocked(svc.upsertConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });

    const res = await unifiRoutes.request('/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'secret' }),
    });

    expect(res.status).toBe(200);
    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
  });

  it('POST /connect returns 409 UNIFI_MULTI_KEY when the connection has several keys', async () => {
    vi.mocked(svc.upsertConnection).mockRejectedValue(new svc.UnifiMultiKeyError());
    const res = await unifiRoutes.request('/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'valid-key', baseUrl: 'https://other.example' }),
    });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({
      success: false,
      code: 'UNIFI_MULTI_KEY',
      message: 'This connection has several API keys. Manage them from the key list.',
    });
  });

  it('GET / includes keys without any secret field', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
    const summary = {
      id: 'key-1', label: 'Global', keyLast4: 'ab12', isEnabled: true, status: 'connected' as const,
      lastSyncAt: null, lastSyncStatus: null, lastSyncError: null, lastOkAt: null, hostsSeen: 3, sitesSeen: 4,
      createdAt: new Date('2027-01-01T00:00:00.000Z'),
    };
    vi.mocked(keySvc.listKeys).mockResolvedValue([summary]);
    const res = await unifiRoutes.request('/', { method: 'GET' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(keySvc.listKeys).toHaveBeenCalledWith(db, CONN_ID, PARTNER_ID);
    expect(body.keys).toEqual([{ ...summary, createdAt: '2027-01-01T00:00:00.000Z' }]);
    expect(JSON.stringify(body)).not.toMatch(/apiKey|encrypted/i);
  });

  it('GET / returns keys: [] for a self-hosted connection without reading keys', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({ ...cloudConn(), connectionType: 'self_hosted' });
    const res = await unifiRoutes.request('/', { method: 'GET' });
    await expect(res.json()).resolves.toMatchObject({ connected: true, keys: [] });
    expect(keySvc.listKeys).not.toHaveBeenCalled();
  });

  it.each([['POST', '/test'], ['GET', '/hosts']])('%s %s reads the key through getSyncKeys', async (method, path) => {
    vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
    vi.mocked(keySvc.getSyncKeys).mockResolvedValue(oneKey('key-from-row'));
    const { createUnifiClient } = await import('../../services/unifi/unifiClient');
    const res = await unifiRoutes.request(path, { method });
    expect(res.status).toBe(200);
    expect(keySvc.getSyncKeys).toHaveBeenCalledWith(db, CONN_ID, PARTNER_ID);
    expect(createUnifiClient).toHaveBeenCalledWith({ baseUrl: 'https://api.ui.com', apiKey: 'key-from-row' });
  });

  describe('fan-out across keys (#11808 W2)', () => {
    const twoKeys = () => ({
      baseUrl: 'https://api.ui.com',
      keys: [
        { id: 'key-a', label: 'Independent', apiKey: 'secret-a', keyLast4: null, lastSeenHostIds: null },
        { id: 'key-b', label: 'Fabric', apiKey: 'secret-b', keyLast4: null, lastSeenHostIds: null },
      ],
    });
    const hostsClient = (hosts: string[], sites: Array<[string, string]>, fail?: Error) => ({
      listHosts: vi.fn(async () => { if (fail) throw fail; return hosts.map((id) => ({ id, name: id, type: 'console', model: null })); }),
      listSites: vi.fn(async () => { if (fail) throw fail; return sites.map(([hostId, id]) => ({ id, hostId, name: id })); }),
      listSitesForSync: vi.fn(),
      listDevicesByHost: vi.fn(),
      listIspMetricsBySite: vi.fn(),
    });
    async function clients(...list: Array<ReturnType<typeof hostsClient>>) {
      const { createUnifiClient } = await import('../../services/unifi/unifiClient');
      for (const c of list) vi.mocked(createUnifiClient).mockReturnValueOnce(c as any);
      return createUnifiClient;
    }

    it('GET /hosts merges two keys and tags each host and site with keyIds', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
      vi.mocked(keySvc.getSyncKeys).mockResolvedValue(twoKeys());
      await clients(hostsClient(['h1'], [['h1', 's1']]), hostsClient(['h1', 'h2'], [['h1', 's1'], ['h2', 's2']]));
      const res = await unifiRoutes.request('/hosts', { method: 'GET' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.complete).toBe(true);
      expect(body.keys).toEqual([{ id: 'key-a', label: 'Independent', ok: true }, { id: 'key-b', label: 'Fabric', ok: true }]);
      expect(body.hosts).toEqual([
        { id: 'h1', name: 'h1', model: null, type: 'console', keyIds: ['key-a', 'key-b'], sites: [{ id: 's1', name: 's1', keyIds: ['key-a', 'key-b'] }] },
        { id: 'h2', name: 'h2', model: null, type: 'console', keyIds: ['key-b'], sites: [{ id: 's2', name: 's2', keyIds: ['key-b'] }] },
      ]);
      expect(JSON.stringify(body)).not.toContain('secret-');
    });

    it('GET /hosts returns complete:false and the failed key when one key fails', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
      vi.mocked(keySvc.getSyncKeys).mockResolvedValue(twoKeys());
      const { UnifiApiError } = await import('../../services/unifi/unifiClient');
      await clients(hostsClient(['h1'], [['h1', 's1']]), hostsClient([], [], new UnifiApiError('Unauthorized', 401)));
      const res = await unifiRoutes.request('/hosts', { method: 'GET' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.complete).toBe(false);
      expect(body.keys[1]).toEqual({ id: 'key-b', label: 'Fabric', ok: false, error: 'Unauthorized' });
      expect(body.hosts.map((h: { id: string }) => h.id)).toEqual(['h1']);
    });

    it('GET /hosts returns 502 when every key fails', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
      vi.mocked(keySvc.getSyncKeys).mockResolvedValue(twoKeys());
      await clients(hostsClient([], [], new Error('first down')), hostsClient([], [], new Error('second down')));
      const res = await unifiRoutes.request('/hosts', { method: 'GET' });
      expect(res.status).toBe(502);
      await expect(res.json()).resolves.toEqual({
        success: false,
        message: 'first down',
        reason: 'unavailable',
        keys: [
          { id: 'key-a', label: 'Independent', authFailure: false },
          { id: 'key-b', label: 'Fabric', authFailure: false },
        ],
      });
    });

    it('GET /hosts 502 names each key and flags auth failures when every key is rejected', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
      vi.mocked(keySvc.getSyncKeys).mockResolvedValue(twoKeys());
      const { UnifiApiError } = await import('../../services/unifi/unifiClient');
      await clients(
        hostsClient([], [], new UnifiApiError('Unauthorized', 401)),
        hostsClient([], [], new UnifiApiError('Forbidden', 403)),
      );
      const res = await unifiRoutes.request('/hosts', { method: 'GET' });
      expect(res.status).toBe(502);
      const body = await res.json();
      expect(body).toEqual({
        success: false,
        message: 'Unauthorized',
        reason: 'auth_failed',
        keys: [
          { id: 'key-a', label: 'Independent', authFailure: true },
          { id: 'key-b', label: 'Fabric', authFailure: true },
        ],
      });
      expect(JSON.stringify(body)).not.toContain('secret-');
    });

    it('GET /hosts 502 reports unavailable when the failures are not all auth failures', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
      vi.mocked(keySvc.getSyncKeys).mockResolvedValue(twoKeys());
      const { UnifiApiError } = await import('../../services/unifi/unifiClient');
      await clients(
        hostsClient([], [], new UnifiApiError('Unauthorized', 401)),
        hostsClient([], [], new UnifiApiError('Bad gateway', 502)),
      );
      const res = await unifiRoutes.request('/hosts', { method: 'GET' });
      expect(res.status).toBe(502);
      await expect(res.json()).resolves.toEqual({
        success: false,
        message: 'Unauthorized',
        reason: 'unavailable',
        keys: [
          { id: 'key-a', label: 'Independent', authFailure: true },
          { id: 'key-b', label: 'Fabric', authFailure: false },
        ],
      });
    });

    it('GET /hosts reads keys inside the request context and calls UniFi outside it', async () => {
      const { withAuthDbAccessContext } = await import('../../middleware/auth');
      let inRequestContext = false;
      vi.mocked(withAuthDbAccessContext).mockImplementationOnce(async (_auth: unknown, fn: () => Promise<unknown>) => {
        inRequestContext = true;
        try { return await fn(); } finally { inRequestContext = false; }
      });
      const seen: Record<string, boolean> = {};
      vi.mocked(svc.getConnection).mockImplementation(async () => { seen.connection = inRequestContext; return cloudConn(); });
      vi.mocked(keySvc.getSyncKeys).mockImplementation(async () => { seen.keys = inRequestContext; return twoKeys(); });
      const a = hostsClient(['h1'], [['h1', 's1']]);
      a.listHosts.mockImplementation(async () => { seen.unifi = inRequestContext; return []; });
      await clients(a, hostsClient([], []));
      const res = await unifiRoutes.request('/hosts', { method: 'GET' });
      expect(res.status).toBe(200);
      expect(seen).toEqual({ connection: true, keys: true, unifi: false });
      expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
    });

    it('POST /test reports per-key results', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
      vi.mocked(keySvc.getSyncKeys).mockResolvedValue(twoKeys());
      const { UnifiApiError } = await import('../../services/unifi/unifiClient');
      const created = await clients(hostsClient(['h1', 'h2'], []), hostsClient([], [], new UnifiApiError('Unauthorized', 401)));
      const res = await unifiRoutes.request('/test', { method: 'POST' });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({
        success: false,
        hostsFound: 2,
        message: '1 of 2 API keys failed: "Fabric"',
        keys: [
          { id: 'key-a', label: 'Independent', success: true, hostsFound: 2 },
          { id: 'key-b', label: 'Fabric', success: false, message: 'Unauthorized' },
        ],
      });
      expect(created).toHaveBeenCalledTimes(2);
    });

    it('POST /test counts distinct hosts across healthy keys', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
      vi.mocked(keySvc.getSyncKeys).mockResolvedValue(twoKeys());
      await clients(hostsClient(['h1', 'h2'], []), hostsClient(['h2', 'h3'], []));
      const res = await unifiRoutes.request('/test', { method: 'POST' });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ success: true, hostsFound: 3 });
    });

    it('POST /test returns 502 with each key when every key fails', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
      vi.mocked(keySvc.getSyncKeys).mockResolvedValue(twoKeys());
      await clients(hostsClient([], [], new Error('first down')), hostsClient([], [], new Error('second down')));
      const res = await unifiRoutes.request('/test', { method: 'POST' });
      expect(res.status).toBe(502);
      await expect(res.json()).resolves.toMatchObject({ success: false, message: 'first down', keys: [{ success: false }, { success: false }] });
    });
  });

  it.each([['POST', '/test'], ['GET', '/hosts']])('%s %s answers 400 when the connection has no usable key', async (method, path) => {
    vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
    vi.mocked(keySvc.getSyncKeys).mockResolvedValue({
      baseUrl: 'https://api.ui.com',
      keys: [{ id: 'key-1', label: 'Global', apiKey: null, decryptError: 'The stored API key could not be decrypted', lastSeenHostIds: null }],
    });
    const res = await unifiRoutes.request(path, { method });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ success: false });
    vi.mocked(keySvc.getSyncKeys).mockResolvedValue({ baseUrl: 'https://api.ui.com', keys: [] });
    const none = await unifiRoutes.request(path, { method });
    expect(none.status).toBe(400);
    await expect(none.json()).resolves.toMatchObject({ success: false, message: 'No API key found' });
  });

  it('POST /sync refuses a self-hosted connection instead of queueing a job that does nothing', async () => {
    const { enqueueUnifiSync } = await import('../../jobs/unifiWorker');
    vi.mocked(svc.getConnection).mockResolvedValue({ ...cloudConn(), connectionType: 'self_hosted' });
    const res = await unifiRoutes.request('/sync', { method: 'POST' });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ success: false, code: 'UNIFI_NOT_CLOUD' });
    expect(enqueueUnifiSync).not.toHaveBeenCalled();

    vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
    const ok = await unifiRoutes.request('/sync', { method: 'POST' });
    expect(ok.status).toBe(200);
    expect(enqueueUnifiSync).toHaveBeenCalledTimes(1);
  });

  it('GET / returns {connected:false} when no connection', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue(null);
    const res = await unifiRoutes.request('/', { method: 'GET' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ connected: false });
  });

  it('GET / returns {connected:true,...} when connection exists', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: 'My UniFi',
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    const res = await unifiRoutes.request('/', { method: 'GET' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ connected: true, status: 'connected' });
  });

  it('POST /disconnect calls deleteConnection and returns success', async () => {
    vi.mocked(svc.deleteConnection).mockResolvedValue(true);
    const res = await unifiRoutes.request('/disconnect', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(svc.deleteConnection).toHaveBeenCalledWith(db, PARTNER_ID);
    await expect(res.json()).resolves.toMatchObject({ success: true });
  });

  it('POST /disconnect revokes UniFi topology of every collector the integration held', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({ id: CONN_ID } as any);
    vi.mocked(svc.deleteConnection).mockResolvedValue(true);
    const res = await unifiRoutes.request('/disconnect', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(topologyAuthority.snapshotUnifiCollectors).toHaveBeenCalledWith(CONN_ID);
    expect(topologyAuthority.revokeUnifiCollectorDrift).toHaveBeenCalledWith(CONN_ID, [{ id: 'before-collector' }]);
    expect(vi.mocked(topologyAuthority.snapshotUnifiCollectors).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(svc.deleteConnection).mock.invocationCallOrder[0]!);
    expect(vi.mocked(topologyAuthority.revokeUnifiCollectorDrift).mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(svc.deleteConnection).mock.invocationCallOrder[0]!);
  });

  it('POST /disconnect is idempotent: success:true even when nothing was active', async () => {
    // Already-disconnected is the desired end state — must not surface as a failure
    // (runAction would toast it). The route reports success regardless of row count.
    vi.mocked(svc.deleteConnection).mockResolvedValue(false);
    const res = await unifiRoutes.request('/disconnect', { method: 'POST' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ success: true });
  });

  it('POST /connect returns 400 when apiKey is missing', async () => {
    const res = await unifiRoutes.request('/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl: 'https://api.ui.com' }),
    });
    expect(res.status).toBe(400);
  });

  it('POST /connect returns 400 on an auth failure (bad key → UnifiApiError 401)', async () => {
    const { createUnifiClient, UnifiApiError } = await import('../../services/unifi/unifiClient');
    vi.mocked(createUnifiClient).mockReturnValueOnce({
      listHosts: vi.fn(async () => { throw new UnifiApiError('Invalid API key', 401); }),
      listSitesForSync: vi.fn(async () => ({ sites: [], hostsWithDroppedRows: new Set<string>(), rowsWithoutHostId: 0 })),
      listSites: vi.fn(async () => []),
      listDevicesByHost: vi.fn(async () => new Map()),
      listIspMetricsBySite: vi.fn(async () => new Map()),
    });
    const res = await unifiRoutes.request('/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'bad-key' }),
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ success: false });
  });

  it('POST /connect returns 502 on a non-auth failure (UniFi outage, not a bad key)', async () => {
    const { createUnifiClient } = await import('../../services/unifi/unifiClient');
    vi.mocked(createUnifiClient).mockReturnValueOnce({
      listHosts: vi.fn(async () => { throw new Error('connection refused'); }),
      listSitesForSync: vi.fn(async () => ({ sites: [], hostsWithDroppedRows: new Set<string>(), rowsWithoutHostId: 0 })),
      listSites: vi.fn(async () => []),
      listDevicesByHost: vi.fn(async () => new Map()),
      listIspMetricsBySite: vi.fn(async () => new Map()),
    });
    const res = await unifiRoutes.request('/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'good-key' }),
    });
    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({ success: false });
  });

  it('POST /connect stores connection when API key validates', async () => {
    vi.mocked(svc.upsertConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    const res = await unifiRoutes.request('/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'valid-key' }),
    });
    expect(res.status).toBe(200);
    expect(svc.upsertConnection).toHaveBeenCalled();
    await expect(res.json()).resolves.toMatchObject({ connected: true, status: 'connected' });
  });

  it('PUT /mappings returns 400 when not connected', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue(null);
    const res = await unifiRoutes.request('/mappings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mappings: [] }),
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ success: false, message: 'Not connected' });
  });

  it("PUT /mappings refuses a site of another partner's org, even when org reach allows it", async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID, partnerId: PARTNER_ID, connectionType: 'cloud', baseUrl: 'https://api.ui.com', accountLabel: null,
      isActive: true, status: 'connected', lastSyncAt: null, lastSyncStatus: null, lastSyncError: null,
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID, partnerId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }]) })) })),
    } as any);

    const res = await unifiRoutes.request('/mappings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }] }),
    });
    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('PUT /mappings refuses a site of a holding org before writing anything', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID, partnerId: PARTNER_ID, connectionType: 'cloud', baseUrl: 'https://api.ui.com', accountLabel: null,
      isActive: true, status: 'connected', lastSyncAt: null, lastSyncStatus: null, lastSyncError: null,
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]) })) })),
    } as any);
    vi.mocked(managedOrgRefusal).mockResolvedValueOnce({ error: 'The unassigned-device holding area is managed by Breeze and cannot be changed here', code: 'ORG_PROTECTED' as const });

    const res = await unifiRoutes.request('/mappings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }] }),
    });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ success: false, code: 'ORG_PROTECTED' });
    expect(managedOrgRefusal).toHaveBeenCalledWith(ORG_ID);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('PUT /mappings derives orgId from Breeze site and upserts', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    // Mock the site lookup (select({id, orgId}).from(sites).where(...).limit(1))
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]),
        })),
      })),
    } as any);
    // Mock the insert — capture valuesMock to assert orgId was passed through
    const valuesMock = vi.fn(() => ({
      onConflictDoUpdate: vi.fn(async () => undefined),
    }));
    vi.mocked(db.insert).mockReturnValueOnce({
      values: valuesMock,
    } as any);
    // Replace-all step: existing-mappings read returns exactly the submitted row, so
    // the complement is empty and nothing is deleted.
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(async () => [{ id: 'existing-1', unifiHostId: 'host-1', unifiSiteId: 'site-1' }]),
      })),
    } as any);

    const res = await unifiRoutes.request('/mappings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mappings: [{
          unifiHostId: 'host-1',
          unifiSiteId: 'site-1',
          siteId: SITE_ID,
          unifiHostName: 'My Host',
          unifiSiteName: 'My Site',
        }],
      }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ success: true });
    expect(db.insert).toHaveBeenCalled();
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_ID }));
    // Nothing stale → no delete.
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('PUT /mappings replaces all — deletes saved mappings absent from the payload', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    // Site lookup for the single submitted mapping.
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]) })),
      })),
    } as any);
    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(async () => undefined) })),
    } as any);
    // Existing rows: the submitted one (keep) + a stale "undefined" row on the SAME
    // enumerated host (must delete).
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(async () => [
          { id: 'keep-1', orgId: ORG_ID, siteId: SITE_ID, unifiHostId: 'host-1', unifiSiteId: 'site-1' },
          { id: 'stale-1', orgId: ORG_ID, siteId: SITE_ID, unifiHostId: 'host-1', unifiSiteId: 'undefined' },
        ]),
      })),
    } as any);
    const deleteWhere = vi.fn(async () => undefined);
    vi.mocked(db.delete).mockReturnValueOnce({ where: deleteWhere } as any);

    const res = await unifiRoutes.request('/mappings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }],
        hostIds: ['host-1'],
      }),
    });
    expect(res.status).toBe(200);
    expect(db.delete).toHaveBeenCalledTimes(1);
    expect(deleteWhere).toHaveBeenCalledTimes(1);
    // Remap/delete revokes the UniFi topology sources the old rows authorized.
    expect(topologyAuthority.snapshotUnifiMappings).toHaveBeenCalledWith(CONN_ID);
    expect(topologyAuthority.revokeUnifiMappingDrift).toHaveBeenCalledWith(CONN_ID, [{ id: 'before-mapping' }]);
    expect(vi.mocked(topologyAuthority.revokeUnifiMappingDrift).mock.invocationCallOrder[0]).toBeGreaterThan(deleteWhere.mock.invocationCallOrder[0]!);
  });

  it('PUT /mappings does NOT delete mappings for hosts absent from hostIds (transient-host guard)', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]) })),
      })),
    } as any);
    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(async () => undefined) })),
    } as any);
    // host-2 has a saved mapping but was NOT enumerated this save (offline/absent) —
    // it must survive even though it's absent from the submitted set.
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(async () => [
          { id: 'keep-1', orgId: ORG_ID, siteId: SITE_ID, unifiHostId: 'host-1', unifiSiteId: 'site-1' },
          { id: 'survivor', orgId: ORG_ID, siteId: SITE_ID, unifiHostId: 'host-2', unifiSiteId: 'site-2' },
        ]),
      })),
    } as any);
    vi.mocked(db.delete).mockReturnValueOnce({ where: vi.fn(async () => undefined) } as any);

    const res = await unifiRoutes.request('/mappings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }],
        hostIds: ['host-1'], // host-2 deliberately not enumerated
      }),
    });
    expect(res.status).toBe(200);
    // host-1's set is unchanged and host-2 is out of scope → nothing to delete.
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('PUT /mappings with no hostIds is upsert-only — never deletes (safe fallback)', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]) })),
      })),
    } as any);
    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(async () => undefined) })),
    } as any);

    const res = await unifiRoutes.request('/mappings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }],
        // no hostIds
      }),
    });
    expect(res.status).toBe(200);
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('PUT /mappings rejects a literal "undefined" unifiSiteId (the parse-bug guard)', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    const res = await unifiRoutes.request('/mappings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'undefined', siteId: SITE_ID }],
      }),
    });
    expect(res.status).toBe(400);
    // Must never reach the DB write with a poisoned site id.
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('PUT /mappings also rejects a literal "null" and a poisoned unifiHostId', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    for (const bad of [
      { unifiHostId: 'host-1', unifiSiteId: 'null', siteId: SITE_ID },
      { unifiHostId: 'undefined', unifiSiteId: 'site-1', siteId: SITE_ID },
    ]) {
      const res = await unifiRoutes.request('/mappings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mappings: [bad] }),
      });
      expect(res.status).toBe(400);
    }
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('POST /sync returns 400 when not connected', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue(null);
    const res = await unifiRoutes.request('/sync', { method: 'POST' });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ success: false, message: 'Not connected' });
  });

  it('GET /sync-runs returns empty array when not connected', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue(null);
    const res = await unifiRoutes.request('/sync-runs', { method: 'GET' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ runs: [] });
  });

  it('GET / rejects organization-scope callers', async () => {
    authState.scope = 'organization';
    const res = await unifiRoutes.request('/', { method: 'GET' });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('partner scope') });
  });

  it('GET / requires partnerId for system-scope callers', async () => {
    authState.scope = 'system';
    authState.partnerId = null;
    const res = await unifiRoutes.request('/', { method: 'GET' });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('partnerId is required') });
  });

  // POST /test
  it('POST /test returns 400 when not connected', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue(null);
    const res = await unifiRoutes.request('/test', { method: 'POST' });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ success: false, message: 'Not connected' });
  });

  it('POST /test returns 502 when live client.listHosts() throws', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    vi.mocked(keySvc.getSyncKeys).mockResolvedValue(oneKey('some-key'));
    const { createUnifiClient } = await import('../../services/unifi/unifiClient');
    vi.mocked(createUnifiClient).mockReturnValueOnce({
      listHosts: vi.fn(async () => { throw new Error('connection refused'); }),
      listSitesForSync: vi.fn(async () => ({ sites: [], hostsWithDroppedRows: new Set<string>(), rowsWithoutHostId: 0 })),
      listSites: vi.fn(async () => []),
      listDevicesByHost: vi.fn(async () => new Map()),
      listIspMetricsBySite: vi.fn(async () => new Map()),
    });
    const res = await unifiRoutes.request('/test', { method: 'POST' });
    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({ success: false });
    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
  });

  // GET /hosts
  it('GET /hosts returns 400 when not connected', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue(null);
    const res = await unifiRoutes.request('/hosts', { method: 'GET' });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ success: false, message: 'Not connected' });
  });

  it('GET /hosts returns host list with nested sites', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    vi.mocked(keySvc.getSyncKeys).mockResolvedValue(oneKey('some-key'));
    const { createUnifiClient } = await import('../../services/unifi/unifiClient');
    vi.mocked(createUnifiClient).mockReturnValueOnce({
      listHosts: vi.fn(async () => [{ id: 'host-1', name: 'My Host', type: 'console', model: 'UDM Pro' }]),
      listSitesForSync: vi.fn(async () => ({ sites: [], hostsWithDroppedRows: new Set<string>(), rowsWithoutHostId: 0 })),
      listSites: vi.fn(async () => [{ id: 'usite-1', name: 'My Site', hostId: 'host-1' }]),
      listDevicesByHost: vi.fn(async () => new Map()),
      listIspMetricsBySite: vi.fn(async () => new Map()),
    });
    const res = await unifiRoutes.request('/hosts', { method: 'GET' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      hosts: [{ id: 'host-1', name: 'My Host', model: 'UDM Pro', sites: [{ id: 'usite-1', name: 'My Site' }] }],
    });
    expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
  });

  it('GET /hosts keeps network-server hosts and drops only hosts without sites', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    vi.mocked(keySvc.getSyncKeys).mockResolvedValue(oneKey('some-key'));
    const { createUnifiClient } = await import('../../services/unifi/unifiClient');
    vi.mocked(createUnifiClient).mockReturnValueOnce({
      listHosts: vi.fn(async () => [
        { id: 'console-1', name: 'Mappable UDM', type: 'console', model: 'UDM Pro' },
        { id: 'server-1', name: 'Cloud Key', type: 'network-server', model: null }, // self-hosted Network Application → keep
        { id: 'console-2', name: 'No-site UDM', type: 'console', model: 'UDM SE' },  // no sites → drop
      ]),
      listSitesForSync: vi.fn(async () => ({ sites: [], hostsWithDroppedRows: new Set<string>(), rowsWithoutHostId: 0 })),
      listSites: vi.fn(async () => [
        { id: 'usite-1', name: 'HQ', hostId: 'console-1' },
        { id: 'usite-2', name: 'Orphan', hostId: 'server-1' },
      ]),
      listDevicesByHost: vi.fn(async () => new Map()),
      listIspMetricsBySite: vi.fn(async () => new Map()),
    });
    const res = await unifiRoutes.request('/hosts', { method: 'GET' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hosts.map((h: { id: string }) => h.id)).toEqual(['console-1', 'server-1']);
    expect(body.hosts[1]).toMatchObject({ type: 'network-server', sites: [{ id: 'usite-2', name: 'Orphan' }] });
    expect(body.omitted).toEqual({ hostsWithoutSites: 1, sitesWithoutHostId: 0 });
  });

  it('GET /hosts lists sites whose host is not in /v1/hosts under "Unknown console"', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    vi.mocked(keySvc.getSyncKeys).mockResolvedValue(oneKey('some-key'));
    const { createUnifiClient } = await import('../../services/unifi/unifiClient');
    vi.mocked(createUnifiClient).mockReturnValueOnce({
      listHosts: vi.fn(async () => [{ id: 'console-1', name: 'Mappable UDM', type: 'console', model: 'UDM Pro' }]),
      listSitesForSync: vi.fn(async () => ({ sites: [], hostsWithDroppedRows: new Set<string>(), rowsWithoutHostId: 0 })),
      listSites: vi.fn(async () => [
        { id: 'usite-1', name: 'HQ', hostId: 'console-1' },
        { id: 'usite-9', name: 'Lost', hostId: 'ghost-host' },
        { id: 'usite-8', name: 'Lost 2', hostId: 'ghost-host' },
        { id: 'usite-0', name: 'No host', hostId: '' },
      ]),
      listDevicesByHost: vi.fn(async () => new Map()),
      listIspMetricsBySite: vi.fn(async () => new Map()),
    });
    const res = await unifiRoutes.request('/hosts', { method: 'GET' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hosts).toEqual([
      { id: 'console-1', name: 'Mappable UDM', model: 'UDM Pro', type: 'console', keyIds: ['key-1'], sites: [{ id: 'usite-1', name: 'HQ', keyIds: ['key-1'] }] },
      { id: 'ghost-host', name: 'Unknown console', model: null, type: null, unknownConsole: true, keyIds: ['key-1'],
        sites: [{ id: 'usite-9', name: 'Lost', keyIds: ['key-1'] }, { id: 'usite-8', name: 'Lost 2', keyIds: ['key-1'] }] },
    ]);
    expect(body.omitted).toEqual({ hostsWithoutSites: 0, sitesWithoutHostId: 1 });
  });

  // PUT /mappings — cross-org security
  it('PUT /mappings returns 403 when canAccessOrg returns false for site org', async () => {
    const { authMiddleware } = await import('../../middleware/auth');
    vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
      c.set('auth', {
        scope: 'partner' as const,
        partnerId: PARTNER_ID,
        partnerOrgAccess: 'all' as const,
        orgId: null,
        canAccessOrg: vi.fn(() => false),
        user: { id: '55555555-5555-5555-5555-555555555555', email: 'admin@example.com' },
      });
      return next();
    });
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]),
        })),
      })),
    } as any);

    const res = await unifiRoutes.request('/mappings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }],
      }),
    });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ success: false });
    expect(db.insert).not.toHaveBeenCalled();
  });

  // GET /mappings
  it('GET /mappings returns empty array when not connected', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue(null);
    const res = await unifiRoutes.request('/mappings', { method: 'GET' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ mappings: [] });
  });

  it('GET /mappings returns saved mappings when connected', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    const mockMappings = [{
      id: 'map-1', orgId: ORG_ID, siteId: SITE_ID,
      unifiHostId: 'host-1', unifiSiteId: 'usite-1',
      unifiHostName: 'My Host', unifiSiteName: 'My Site',
      wanMetricsAt: null, updatedAt: '2026-06-28T00:00:00.000Z',
    }];
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(async () => mockMappings),
      })),
    } as any);
    const res = await unifiRoutes.request('/mappings', { method: 'GET' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ mappings: mockMappings });
  });

  it('GET /collectors returns [] when not connected', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue(null);
    const res = await unifiRoutes.request('/collectors', { method: 'GET' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ collectors: [] });
  });

  it('PUT /collectors derives org from site, enforces canAccessOrg, and upserts', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    // site lookup -> { id, orgId }
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID }]),
        })),
      })),
    } as any);
    // device lookup -> { id, orgId } belongs to same org
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => [{ id: DEVICE_ID, orgId: ORG_ID }]),
        })),
      })),
    } as any);
    vi.mocked(collectorSvc.upsertCollector).mockResolvedValue({ id: 'c1' } as any);
    const res = await unifiRoutes.request('/collectors', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        unifiHostId: 'h1',
        siteId: SITE_ID,
        collectorDeviceId: DEVICE_ID,
        controllerUrl: 'https://10.0.0.1',
        apiKey: 'K',
      }),
    });
    expect(res.status).toBe(200);
    expect(collectorSvc.upsertCollector).toHaveBeenCalled();
    // A collector reassignment revokes its old topology sources.
    expect(topologyAuthority.revokeUnifiCollectorDrift).toHaveBeenCalledWith(CONN_ID, [{ id: 'before-collector' }]);
    expect(vi.mocked(topologyAuthority.revokeUnifiCollectorDrift).mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(collectorSvc.upsertCollector).mock.invocationCallOrder[0]!);
  });

  it('DELETE /collectors/:hostId revokes the deleted collector\'s topology sources', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({ id: CONN_ID } as any);
    vi.mocked(collectorSvc.deleteCollector).mockResolvedValue(true);
    const res = await unifiRoutes.request('/collectors/host-1', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(topologyAuthority.revokeUnifiCollectorDrift).toHaveBeenCalledWith(CONN_ID, [{ id: 'before-collector' }]);
    expect(vi.mocked(topologyAuthority.revokeUnifiCollectorDrift).mock.invocationCallOrder[0]).toBeGreaterThan(vi.mocked(collectorSvc.deleteCollector).mock.invocationCallOrder[0]!);
  });

  it('PUT /collectors returns 403 when canAccessOrg is false', async () => {
    const { authMiddleware } = await import('../../middleware/auth');
    vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
      c.set('auth', {
        scope: 'partner',
        partnerId: PARTNER_ID,
        partnerOrgAccess: 'all',
        orgId: null,
        canAccessOrg: vi.fn(() => false),
        user: { id: 'u1' },
      });
      return next();
    });
    vi.mocked(svc.getConnection).mockResolvedValue({ id: CONN_ID } as any);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID }]),
        })),
      })),
    } as any);
    const res = await unifiRoutes.request('/collectors', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        unifiHostId: 'h1',
        siteId: SITE_ID,
        collectorDeviceId: DEVICE_ID,
        controllerUrl: 'https://10.0.0.1',
        apiKey: 'K',
      }),
    });
    expect(res.status).toBe(403);
    expect(collectorSvc.upsertCollector).not.toHaveBeenCalled();
  });

  // GET /telemetry — cross-org guard + happy path
  it('GET /telemetry returns 403 when the site org is not accessible', async () => {
    const { authMiddleware } = await import('../../middleware/auth');
    vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
      c.set('auth', { scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'all', orgId: null, canAccessOrg: vi.fn(() => false), user: { id: 'u1' } });
      return next();
    });
    // site lookup resolves, but canAccessOrg=false must block before any telemetry read
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID }]) })) })),
    } as any);
    const res = await unifiRoutes.request(`/telemetry?siteId=${SITE_ID}`, { method: 'GET' });
    expect(res.status).toBe(403);
    // No telemetry query should have run (only the single site lookup select)
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
  });

  it('GET /telemetry returns 403 for a site-restricted caller outside their allowlist', async () => {
    const { authMiddleware } = await import('../../middleware/auth');
    // Org is accessible, but the caller's site allowlist excludes this site.
    vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
      c.set('auth', { scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'all', orgId: null, canAccessOrg: vi.fn(() => true), canAccessSite: vi.fn(() => false), user: { id: 'u1' } });
      return next();
    });
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID }]) })) })),
    } as any);
    const res = await unifiRoutes.request(`/telemetry?siteId=${SITE_ID}`, { method: 'GET' });
    expect(res.status).toBe(403);
    // Blocked before any telemetry read (only the site lookup ran).
    expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
  });

  it('GET /telemetry returns devices + clients for an accessible site', async () => {
    // site lookup → telemetry devices → telemetry clients
    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID }]) })) })) } as any)
      .mockReturnValueOnce({ from: vi.fn(() => ({ where: vi.fn(async () => [{ id: 'dt1', siteId: SITE_ID }]) })) } as any)
      .mockReturnValueOnce({ from: vi.fn(() => ({ where: vi.fn(async () => [{ id: 'cl1', siteId: SITE_ID }]) })) } as any);
    const res = await unifiRoutes.request(`/telemetry?siteId=${SITE_ID}`, { method: 'GET' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ devices: [{ id: 'dt1' }], clients: [{ id: 'cl1' }] });
  });

  it('GET /telemetry scopes both reads by the site org as well as the site id', async () => {
    const devWhere = vi.fn(async () => [] as any[]);
    const cliWhere = vi.fn(async () => [] as any[]);
    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID }]) })) })) } as any)
      .mockReturnValueOnce({ from: vi.fn(() => ({ where: devWhere })) } as any)
      .mockReturnValueOnce({ from: vi.fn(() => ({ where: cliWhere })) } as any);
    const res = await unifiRoutes.request(`/telemetry?siteId=${SITE_ID}`, { method: 'GET' });
    expect(res.status).toBe(200);
    const dump = (fn: typeof devWhere) => JSON.stringify((fn.mock.calls[0] as unknown[])[0]);
    expect(dump(devWhere)).toContain('unifi_device_telemetry.org_id');
    expect(dump(devWhere)).toContain(ORG_ID);
    expect(dump(cliWhere)).toContain('unifi_clients.org_id');
    expect(dump(cliWhere)).toContain(ORG_ID);
  });

  it('GET /telemetry keeps the raw columns and adds the Wi-Fi read model fields', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({ from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID }]) })) })) } as any)
      .mockReturnValueOnce({ from: vi.fn(() => ({ where: vi.fn(async () => [{
        id: 'dt1', siteId: SITE_ID, raw: { a: 1 }, poePorts: [], txBytes: 7, rxBytes: 8, isStale: false,
        controllerState: 'ONLINE', cpuPct: 0, numClients: 0, uplinkRxRateBps: 0, wifiRadioStatistics: [{ frequencyGHz: 5, txRetriesPct: 0 }],
        wifiRadioOverview: 'bad', wifiStatisticsObservedAt: new Date('2026-10-15T12:00:00Z'),
      }]) })) } as any)
      .mockReturnValueOnce({ from: vi.fn(() => ({ where: vi.fn(async () => []) })) } as any);
    const res = await unifiRoutes.request(`/telemetry?siteId=${SITE_ID}`, { method: 'GET' });
    const body = await res.json() as { devices: Record<string, unknown>[] };
    expect(body.devices[0]).toMatchObject({
      raw: { a: 1 }, txBytes: 7, rxBytes: 8, isStale: false, numClients: 0,
      online: true, controllerState: 'ONLINE', cpuPct: 0, wirelessClientCount: 0, uplinkRxRateBps: 0, uplinkTxRateBps: null,
      radioOverview: null, radioStatistics: [{ frequencyGHz: 5, txRetriesPct: 0 }], wifiStatisticsObservedAt: '2026-10-15T12:00:00.000Z',
    });
  });

  it('GET /telemetry returns 400 when siteId is missing', async () => {
    const res = await unifiRoutes.request('/telemetry', { method: 'GET' });
    expect(res.status).toBe(400);
  });

  // GET /sync-runs — happy path
  it('GET /sync-runs returns runs when connected', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({
      id: CONN_ID,
      partnerId: PARTNER_ID,
      connectionType: 'cloud',
      baseUrl: 'https://api.ui.com',
      accountLabel: null,
      isActive: true,
      status: 'connected',
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncError: null,
    });
    const mockRuns = [{ id: 'run-1', integrationId: CONN_ID, startedAt: '2026-06-28T00:00:00.000Z' }];
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          orderBy: vi.fn(() => ({
            limit: vi.fn(async () => mockRuns),
          })),
        })),
      })),
    } as any);
    const res = await unifiRoutes.request('/sync-runs', { method: 'GET' });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ runs: mockRuns });
  });

  describe('mapping and controller audit', () => {
    const CLOUD_CONN = {
      id: CONN_ID, partnerId: PARTNER_ID, connectionType: 'cloud', baseUrl: 'https://api.ui.com', accountLabel: null,
      isActive: true, status: 'connected', lastSyncAt: null, lastSyncStatus: null, lastSyncError: null,
    } as const;
    const OTHER_ORG = '77777777-7777-4777-8777-777777777777';
    const OTHER_SITE = '88888888-8888-4888-8888-888888888888';
    const snap = (o: { unifiHostId: string; unifiSiteId: string; orgId?: string; siteId?: string }) => ({
      id: `m-${o.unifiHostId}-${o.unifiSiteId}`, integrationId: CONN_ID, orgId: o.orgId ?? ORG_ID, siteId: o.siteId ?? SITE_ID,
      unifiHostId: o.unifiHostId, unifiSiteId: o.unifiSiteId,
    });
    const collectorRow = (o: Partial<{ id: string; orgId: string; unifiHostId: string | null; controllerUrl: string }> = {}) => ({
      id: o.id ?? 'c1', integrationId: CONN_ID, orgId: o.orgId ?? ORG_ID, siteId: SITE_ID, unifiHostId: o.unifiHostId ?? null,
      collectorDeviceId: DEVICE_ID, controllerUrl: o.controllerUrl ?? 'https://controller.example:8443', isEnabled: true, topologyGeneration: 0,
    });
    const rowLookup = (row: Record<string, unknown>) => ({
      from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => [row]) })) })),
    }) as any;
    const upsertInsert = () => ({ values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(async () => undefined) })) }) as any;
    const putMappings = (body: unknown) => unifiRoutes.request('/mappings', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    it('PUT /mappings writes unifi.site.map per changed row', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(CLOUD_CONN as any);
      vi.mocked(db.select).mockReturnValueOnce(rowLookup({ id: SITE_ID, orgId: ORG_ID, partnerId: PARTNER_ID }));
      vi.mocked(db.insert).mockReturnValueOnce(upsertInsert());
      vi.mocked(topologyAuthority.snapshotUnifiMappings)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([snap({ unifiHostId: 'host-1', unifiSiteId: 'site-1' })]);

      const res = await putMappings({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }] });

      expect(res.status).toBe(200);
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        orgId: ORG_ID,
        action: 'unifi.site.map',
        resourceType: 'unifi_site_mapping',
        resourceName: 'host-1/site-1',
        details: expect.objectContaining({
          integrationId: CONN_ID, siteId: SITE_ID, previousOrgId: null,
          source: 'manual', sourceVerified: true, matchTier: null, matchKey: null,
        }),
      }));
    });

    it('replace-all delete writes unifi.site.unmap with the previous org', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(CLOUD_CONN as any);
      vi.mocked(db.select).mockReturnValueOnce(rowLookup({ id: SITE_ID, orgId: ORG_ID, partnerId: PARTNER_ID }));
      vi.mocked(db.insert).mockReturnValueOnce(upsertInsert());
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn(() => ({
          where: vi.fn(async () => [
            { id: 'm-host-1-site-1', orgId: ORG_ID, siteId: SITE_ID, unifiHostId: 'host-1', unifiSiteId: 'site-1' },
            { id: 'm-host-1-site-2', orgId: OTHER_ORG, siteId: OTHER_SITE, unifiHostId: 'host-1', unifiSiteId: 'site-2' },
          ]),
        })),
      } as any);
      vi.mocked(db.delete).mockReturnValueOnce({ where: vi.fn(async () => undefined) } as any);
      const kept = snap({ unifiHostId: 'host-1', unifiSiteId: 'site-1' });
      vi.mocked(topologyAuthority.snapshotUnifiMappings)
        .mockResolvedValueOnce([kept, snap({ unifiHostId: 'host-1', unifiSiteId: 'site-2', orgId: OTHER_ORG, siteId: OTHER_SITE })])
        .mockResolvedValueOnce([kept]);

      const res = await putMappings({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }], hostIds: ['host-1'] });

      expect(res.status).toBe(200);
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        orgId: OTHER_ORG,
        action: 'unifi.site.unmap',
        resourceName: 'host-1/site-2',
        details: expect.objectContaining({ siteId: null, previousOrgId: OTHER_ORG, previousSiteId: OTHER_SITE }),
      }));
    });

    it('an unchanged resubmit writes no audit', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(CLOUD_CONN as any);
      vi.mocked(db.select).mockReturnValueOnce(rowLookup({ id: SITE_ID, orgId: ORG_ID, partnerId: PARTNER_ID }));
      vi.mocked(db.insert).mockReturnValueOnce(upsertInsert());
      const row = snap({ unifiHostId: 'host-1', unifiSiteId: 'site-1' });
      vi.mocked(topologyAuthority.snapshotUnifiMappings).mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...row }]);

      const res = await putMappings({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }] });

      expect(res.status).toBe(200);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('a refused PUT /mappings writes no audit', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(CLOUD_CONN as any);
      vi.mocked(db.select).mockReturnValueOnce(rowLookup({ id: SITE_ID, orgId: ORG_ID, partnerId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }));

      const res = await putMappings({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }] });

      expect(res.status).toBe(403);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('PUT /controllers audits register with the host only', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue({ ...CLOUD_CONN, connectionType: 'self_hosted' } as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(rowLookup({ id: SITE_ID, orgId: ORG_ID }))
        .mockReturnValueOnce(rowLookup({ id: DEVICE_ID, orgId: ORG_ID }));
      vi.mocked(collectorSvc.upsertSelfHostedController).mockResolvedValue({ id: 'c1' } as any);
      vi.mocked(topologyAuthority.snapshotUnifiCollectors)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([collectorRow({ controllerUrl: 'https://controller.example:8443/network' })]);

      const res = await unifiRoutes.request('/controllers', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ siteId: SITE_ID, collectorDeviceId: DEVICE_ID, controllerUrl: 'https://controller.example:8443/network', apiKey: 'SECRET-LOCAL-KEY' }),
      });

      expect(res.status).toBe(200);
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        orgId: ORG_ID,
        action: 'unifi.controller.register',
        resourceType: 'unifi_collector',
        details: expect.objectContaining({
          integrationId: CONN_ID, collectorId: 'c1', transport: 'agent', controllerHost: 'controller.example:8443',
          siteId: SITE_ID, collectorDeviceId: DEVICE_ID,
        }),
      }));
      const auditJson = JSON.stringify(vi.mocked(writeRouteAudit).mock.calls);
      expect(auditJson).not.toContain('/network');
      expect(auditJson).not.toContain('SECRET-LOCAL-KEY');
    });

    it.each([
      ['PUT', '/collectors', { unifiHostId: 'h1' }, 'cloud'],
      ['PUT', '/controllers', {}, 'self_hosted'],
    ])('a refused %s %s (collector agent in another org) writes no audit', async (method, path, extra, connectionType) => {
      vi.mocked(svc.getConnection).mockResolvedValue({ ...CLOUD_CONN, connectionType } as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(rowLookup({ id: SITE_ID, orgId: ORG_ID }))
        .mockReturnValueOnce(rowLookup({ id: DEVICE_ID, orgId: OTHER_ORG }));

      const res = await unifiRoutes.request(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...extra, siteId: SITE_ID, collectorDeviceId: DEVICE_ID, controllerUrl: 'https://controller.example:8443', apiKey: 'K' }),
      });

      expect(res.status).toBe(400);
      expect(collectorSvc.upsertCollector).not.toHaveBeenCalled();
      expect(collectorSvc.upsertSelfHostedController).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('a PUT /mappings refused for a holding org writes no audit', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(CLOUD_CONN as any);
      vi.mocked(db.select).mockReturnValueOnce(rowLookup({ id: SITE_ID, orgId: ORG_ID, partnerId: PARTNER_ID }));
      vi.mocked(managedOrgRefusal).mockResolvedValueOnce({ error: 'The unassigned-device holding area is managed by Breeze and cannot be changed here', code: 'ORG_PROTECTED' as const });

      const res = await putMappings({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }] });

      expect(res.status).toBe(409);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('no audit details contain the api key', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(CLOUD_CONN as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(rowLookup({ id: SITE_ID, orgId: ORG_ID }))
        .mockReturnValueOnce(rowLookup({ id: DEVICE_ID, orgId: ORG_ID }));
      vi.mocked(collectorSvc.upsertCollector).mockResolvedValue({ id: 'c1' } as any);
      const row = collectorRow({ unifiHostId: 'h1' });
      // Same columns before and after: only the stored API key changed.
      vi.mocked(topologyAuthority.snapshotUnifiCollectors).mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...row }]);

      const res = await unifiRoutes.request('/collectors', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ unifiHostId: 'h1', siteId: SITE_ID, collectorDeviceId: DEVICE_ID, controllerUrl: 'https://controller.example:8443', apiKey: 'SECRET-LOCAL-KEY' }),
      });

      expect(res.status).toBe(200);
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'unifi.controller.register', resourceId: 'c1' }));
      expect(JSON.stringify(vi.mocked(writeRouteAudit).mock.calls)).not.toContain('SECRET-LOCAL-KEY');
    });

    it('DELETE /collectors/:hostId audits remove once; a second delete audits nothing', async () => {
      vi.mocked(svc.getConnection).mockResolvedValue(CLOUD_CONN as any);
      vi.mocked(collectorSvc.deleteCollector).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const row = collectorRow({ unifiHostId: 'host-1' });
      vi.mocked(topologyAuthority.snapshotUnifiCollectors)
        .mockResolvedValueOnce([row]).mockResolvedValueOnce([])
        .mockResolvedValueOnce([]).mockResolvedValueOnce([]);

      const first = await unifiRoutes.request('/collectors/host-1', { method: 'DELETE' });
      expect(first.status).toBe(200);
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ orgId: ORG_ID, action: 'unifi.controller.remove', resourceId: 'c1' }));

      const second = await unifiRoutes.request('/collectors/host-1', { method: 'DELETE' });
      expect(second.status).toBe(200);
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
    });
  });
});

describe('PUT /unifi/mappings explicit deletes (#11808 D9)', () => {
  const MAP_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const MAP_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const put = (body: unknown) => unifiRoutes.request('/mappings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const removalLookup = (rows: unknown[]) => {
    const where = vi.fn(async () => rows);
    vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn(() => ({ where })) } as any);
    return where;
  };
  const siteLookup = () => vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(async () => [{ id: SITE_ID, orgId: ORG_ID, partnerId: PARTNER_ID }]) })) })),
  } as any);
  const rowA = { id: MAP_A, orgId: ORG_ID, siteId: SITE_ID, unifiHostId: 'host-1', unifiSiteId: 'site-a' };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    vi.mocked(db.delete).mockReset();
    vi.mocked(svc.getConnection).mockReset();
    vi.mocked(svc.getConnection).mockResolvedValue(cloudConn());
    vi.mocked(keySvc.countEnabledKeys).mockReset();
    vi.mocked(keySvc.countEnabledKeys).mockResolvedValue(1);
    authState.scope = 'partner';
    authState.partnerId = PARTNER_ID;
    authState.partnerOrgAccess = 'all';
  });

  it('PUT /mappings deletes only the listed removeMappingIds', async () => {
    removalLookup([rowA]);
    const deleteWhere = vi.fn(async () => undefined);
    vi.mocked(db.delete).mockReturnValueOnce({ where: deleteWhere } as any);
    const res = await put({ mappings: [], removeMappingIds: [MAP_A] });
    expect(res.status).toBe(200);
    expect(db.delete).toHaveBeenCalledTimes(1);
    const rendered = new PgDialect().sqlToQuery((deleteWhere.mock.calls[0] as unknown[])[0] as any);
    expect(rendered.params).toContain(MAP_A);
    expect(rendered.params).not.toContain(MAP_B);
    // Explicit removal reads only the listed ids; no host-scoped replace-all read.
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(topologyAuthority.revokeUnifiMappingDrift).toHaveBeenCalledWith(CONN_ID, [{ id: 'before-mapping' }]);
    expect(vi.mocked(topologyAuthority.revokeUnifiMappingDrift).mock.invocationCallOrder[0]).toBeGreaterThan(deleteWhere.mock.invocationCallOrder[0]!);
  });

  it('PUT /mappings refuses a removeMappingId of another connection', async () => {
    // The lookup is scoped to this connection: MAP_B (another connection's) is not found.
    removalLookup([rowA]);
    const res = await put({ mappings: [], removeMappingIds: [MAP_A, MAP_B] });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ success: false, code: 'UNIFI_UNKNOWN_MAPPING' });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('PUT /mappings refuses a removeMappingId outside the caller\'s org reach', async () => {
    const { authMiddleware } = await import('../../middleware/auth');
    vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
      c.set('auth', {
        scope: 'partner' as const, partnerId: PARTNER_ID, partnerOrgAccess: 'all' as const, orgId: null,
        canAccessOrg: vi.fn((orgId: string) => orgId !== 'other-org'),
        user: { id: '55555555-5555-5555-5555-555555555555', email: 'admin@example.com' },
      });
      return next();
    });
    removalLookup([{ ...rowA, orgId: 'other-org' }]);
    const res = await put({ mappings: [], removeMappingIds: [MAP_A] });
    expect(res.status).toBe(403);
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('PUT /mappings refuses removing a mapping the same request upserts', async () => {
    siteLookup();
    removalLookup([{ ...rowA, unifiSiteId: 'site-1' }]);
    const res = await put({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }], removeMappingIds: [MAP_A] });
    expect(res.status).toBe(400);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('hostIds with two enabled keys returns 409 UNIFI_EXPLICIT_DELETES_REQUIRED and writes nothing', async () => {
    vi.mocked(keySvc.countEnabledKeys).mockResolvedValue(2);
    const res = await put({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }], hostIds: ['host-1'] });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({
      success: false,
      code: 'UNIFI_EXPLICIT_DELETES_REQUIRED',
      message: 'This connection has several API keys. Send removeMappingIds to remove mappings.',
    });
    expect(keySvc.countEnabledKeys).toHaveBeenCalledWith(db, CONN_ID, PARTNER_ID);
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
    expect(topologyAuthority.snapshotUnifiMappings).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('a self-hosted connection keeps the hostIds replace-all (keys are cloud-only)', async () => {
    vi.mocked(svc.getConnection).mockResolvedValue({ ...cloudConn(), connectionType: 'self_hosted' });
    vi.mocked(keySvc.countEnabledKeys).mockResolvedValue(2);
    siteLookup();
    vi.mocked(db.insert).mockReturnValueOnce({ values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(async () => undefined) })) } as any);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({ where: vi.fn(async () => [{ id: 'keep-1', orgId: ORG_ID, siteId: SITE_ID, unifiHostId: 'host-1', unifiSiteId: 'site-1' }]) })),
    } as any);
    const res = await put({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }], hostIds: ['host-1'] });
    expect(res.status).toBe(200);
    expect(keySvc.countEnabledKeys).not.toHaveBeenCalled();
  });

  it('an empty hostIds with two enabled keys is still refused', async () => {
    vi.mocked(keySvc.countEnabledKeys).mockResolvedValue(2);
    const res = await put({ mappings: [], hostIds: [] });
    expect(res.status).toBe(409);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('two enabled keys without hostIds still saves (upsert plus explicit deletes)', async () => {
    vi.mocked(keySvc.countEnabledKeys).mockResolvedValue(2);
    siteLookup();
    removalLookup([rowA]);
    vi.mocked(db.insert).mockReturnValueOnce({ values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(async () => undefined) })) } as any);
    vi.mocked(db.delete).mockReturnValueOnce({ where: vi.fn(async () => undefined) } as any);
    const res = await put({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }], removeMappingIds: [MAP_A] });
    expect(res.status).toBe(200);
    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(db.delete).toHaveBeenCalledTimes(1);
  });

  it('a single-key connection keeps the hostIds replace-all', async () => {
    siteLookup();
    vi.mocked(db.insert).mockReturnValueOnce({ values: vi.fn(() => ({ onConflictDoUpdate: vi.fn(async () => undefined) })) } as any);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn(() => ({ where: vi.fn(async () => [{ id: 'keep-1', orgId: ORG_ID, siteId: SITE_ID, unifiHostId: 'host-1', unifiSiteId: 'site-1' }]) })),
    } as any);
    const res = await put({ mappings: [{ unifiHostId: 'host-1', unifiSiteId: 'site-1', siteId: SITE_ID }], hostIds: ['host-1'] });
    expect(res.status).toBe(200);
  });

  it('rejects more than 500 removeMappingIds', async () => {
    const res = await put({ mappings: [], removeMappingIds: Array.from({ length: 501 }, () => MAP_A) });
    expect(res.status).toBe(400);
    expect(db.select).not.toHaveBeenCalled();
  });
});
