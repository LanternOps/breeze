/**
 * Disconnect and reconnect of Pax8, through the router, with a scripted
 * database: which statements run, with which values. The behaviour on real
 * PostgreSQL is in __tests__/integration/pax8Disconnect.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const PARTNER = '11111111-1111-4111-8111-111111111111';
const INTEGRATION_ID = '44444444-4444-4444-8444-444444444444';
const ORG = '22222222-2222-4222-8222-222222222222';

const h = vi.hoisted(() => ({
  gate: { permission: false, mfa: false },
  auth: { scope: 'partner', partnerId: '11111111-1111-4111-8111-111111111111' as string | null, partnerOrgAccess: 'all' },
  reads: [] as unknown[][],
  returned: [] as unknown[][],
  failWrite: null as unknown,
  sets: [] as Record<string, unknown>[],
  inserts: [] as Record<string, unknown>[],
  locks: [] as string[],
  gates: [] as string[],
  context: { open: false, calls: [] as string[] },
}));

vi.mock('../db', () => {
  const chain = (result: () => unknown[]): any => {
    const proxy: any = new Proxy({}, {
      get: (_target, key) => {
        if (key === 'then') {
          return (resolve: any, reject: any) => Promise.resolve().then(result).then(resolve, reject);
        }
        return (arg: any) => {
          if (key === 'set') h.sets.push(arg);
          if (key === 'values') h.inserts.push(arg);
          if (key === 'for') h.locks.push(arg);
          return proxy;
        };
      },
    });
    return proxy;
  };
  const write = () => chain(() => {
    if (h.failWrite) throw h.failWrite;
    return h.returned.shift() ?? [];
  });
  return {
    db: {
      select: vi.fn(() => chain(() => h.reads.shift() ?? [])),
      update: vi.fn(write),
      insert: vi.fn(write),
      delete: vi.fn(write),
    },
    withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});
vi.mock('../middleware/auth', () => ({
  withAuthDbAccessContext: vi.fn(async (_auth: unknown, fn: () => unknown) => {
    h.context.open = true;
    try { return await fn(); } finally { h.context.open = false; h.context.calls.push('committed'); }
  }),
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', { ...h.auth, orgId: null, canAccessOrg: () => true, accessibleOrgIds: [], orgCondition: () => undefined, user: { id: 'user-1' } });
    return next();
  }),
  requireScope: vi.fn((...scopes: string[]) => async (c: any, next: any) =>
    scopes.includes(h.auth.scope) ? next() : c.json({ error: 'scope' }, 403)),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    h.gates.push(`${resource}:${action}`);
    return h.gate.permission ? c.json({ error: 'Forbidden' }, 403) : next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    h.gates.push('mfa');
    return h.gate.mfa ? c.json({ error: 'MFA required' }, 403) : next();
  }),
}));
vi.mock('../services/secretCrypto', () => ({ encryptSecret: vi.fn((value: string) => `enc:${value}`) }));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../jobs/pax8SyncWorker', () => ({ enqueuePax8Sync: vi.fn(async () => {
    h.context.calls.push(h.context.open ? 'queued inside' : 'queued');
    return 'job-1';
  }) }));
vi.mock('../services/pax8SyncService', () => ({
  createPax8ClientForIntegration: vi.fn(),
  linkPax8SubscriptionToContractLine: vi.fn(),
  mapPax8Company: vi.fn(),
  Pax8MapRefusedError: class Pax8MapRefusedError extends Error {},
  unlinkPax8Subscription: vi.fn(),
}));

import { db } from '../db';
import { writeRouteAudit } from '../services/auditEvents';
import { captureException } from '../services/sentry';
import { enqueuePax8Sync } from '../jobs/pax8SyncWorker';
import { createPax8ClientForIntegration } from '../services/pax8SyncService';
import { pax8Routes } from './pax8';

const app = new Hono().route('/pax8', pax8Routes);
const post = (path: string, body?: unknown) => app.request(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const DISCONNECT = '/pax8/integration/disconnect';
const connected = {
  id: INTEGRATION_ID, partnerId: PARTNER, name: 'Production Pax8', isActive: true,
  clientIdEncrypted: 'enc:stored-client', clientSecretEncrypted: 'enc:stored-secret', webhookSecretEncrypted: 'enc:stored-hook',
  apiBaseUrl: 'https://api.custom.example/v1', tokenUrl: 'https://token.custom.example/token',
};
const disconnected = { ...connected, isActive: false, clientIdEncrypted: '', clientSecretEncrypted: '', webhookSecretEncrypted: null };

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(h.gate, { permission: false, mfa: false });
  Object.assign(h.auth, { scope: 'partner', partnerId: PARTNER, partnerOrgAccess: 'all' });
  h.reads = []; h.returned = []; h.sets = []; h.inserts = []; h.locks = []; h.gates = [];
  h.failWrite = null;
  h.context.open = false; h.context.calls = [];
});

describe('POST /pax8/integration/disconnect', () => {
  it('erases every stored credential, switches the connection off and deletes nothing', async () => {
    h.reads = [[connected], []];
    h.returned = [[connected]];

    const res = await post(DISCONNECT);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true, changed: true });
    expect(h.sets).toEqual([{
      isActive: false,
      clientIdEncrypted: '',
      clientSecretEncrypted: '',
      accessTokenEncrypted: null,
      accessTokenExpiresAt: null,
      webhookSecretEncrypted: null,
      updatedAt: expect.any(Date),
    }]);
    expect(h.locks).toEqual(['update']);
    expect(db.update).toHaveBeenCalledOnce();
    expect(db.delete).not.toHaveBeenCalled();
    expect(createPax8ClientForIntegration).not.toHaveBeenCalled();
  });

  it('writes one audit entry, without a credential', async () => {
    h.reads = [[connected], []];
    h.returned = [[connected]];

    await post(DISCONNECT);

    expect(writeRouteAudit).toHaveBeenCalledOnce();
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), {
      orgId: null,
      action: 'pax8.integration.disconnect',
      resourceType: 'pax8_integration',
      resourceId: INTEGRATION_ID,
      resourceName: 'Production Pax8',
      details: { partnerId: PARTNER },
    });
    expect(JSON.stringify(vi.mocked(writeRouteAudit).mock.calls[0]![1])).not.toContain('enc:');
  });

  it('changes nothing and writes no audit entry the second time', async () => {
    h.reads = [[]];

    const res = await post(DISCONNECT);

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true, changed: false });
    expect(db.update).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('is refused while Pax8 has not answered an order, and says what to wait for', async () => {
    h.reads = [[connected], [{ orderId: 'order-1', orgId: ORG, orgName: 'Example Customer', total: 1 }]];

    const res = await post(DISCONNECT);

    expect(res.status).toBe(409);
    const body = await res.json() as any;
    expect(body).toMatchObject({ code: 'PAX8_ORDER_OPEN', openOrders: 1, orderId: 'order-1', orgId: ORG, organizationName: 'Example Customer' });
    expect(body.error).toMatch(/order for Example Customer .*still open.*Wait.*Reconcile/);
    expect(db.update).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('names how many orders are open when there is more than one', async () => {
    h.reads = [[connected], [{ orderId: 'order-1', orgId: ORG, orgName: 'Example Customer', total: 3 }]];
    const body = await (await post(DISCONNECT)).json() as any;
    expect(body.openOrders).toBe(3);
    expect(body.error).toMatch(/^3 orders .*Example Customer/);
  });

  it.each([
    ['the permission', () => { h.gate.permission = true; }],
    ['MFA', () => { h.gate.mfa = true; }],
    ['access to every organization', () => { h.auth.partnerOrgAccess = 'selected'; }],
    ['partner scope', () => { h.auth.scope = 'organization'; }],
  ])('is refused without %s, before any statement', async (_name, deny) => {
    deny();
    expect((await post(DISCONNECT)).status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('asks for the same permission and MFA as the route that stores the connection', async () => {
    await post('/pax8/integration', { name: 'Pax8' });
    const stored = [...h.gates];
    h.gates = [];
    await post(DISCONNECT);
    expect(h.gates).toEqual(stored);
    expect(h.gates).toContain('mfa');
  });

  it('refuses another partner, and system scope must name one', async () => {
    expect((await post(`${DISCONNECT}?partnerId=${INTEGRATION_ID}`)).status).toBe(403);
    h.auth.scope = 'system'; h.auth.partnerId = null;
    expect((await post(DISCONNECT)).status).toBe(400);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('the disconnected state', () => {
  it('GET /integration says what was kept, and no credential', async () => {
    h.reads = [[], [{ id: INTEGRATION_ID, name: 'Production Pax8', mappedOrganizations: 4, linkedSubscriptions: 7 }]];
    const res = await app.request('/pax8/integration');
    await expect(res.json()).resolves.toEqual({
      data: null,
      disconnected: { name: 'Production Pax8', mappedOrganizations: 4, linkedSubscriptions: 7 },
    });
  });

  it('GET /integration has no such note when Pax8 was never connected', async () => {
    const res = await app.request('/pax8/integration');
    await expect(res.json()).resolves.toEqual({ data: null });
  });

  it.each([
    ['/pax8/integration/test', 'POST', {}],
    ['/pax8/sync', 'POST', {}],
    ['/pax8/companies/map', 'POST', { integrationId: INTEGRATION_ID, pax8CompanyId: 'c', orgId: null }],
    ['/pax8/companies/map-bulk', 'POST', { integrationId: INTEGRATION_ID, items: [{ pax8CompanyId: 'c', orgId: ORG, expectedOrgId: null }] }],
    ['/pax8/subscriptions/link', 'POST', { integrationId: INTEGRATION_ID, subscriptionSnapshotId: ORG, contractLineId: ORG }],
    ['/pax8/subscriptions/link', 'DELETE', { integrationId: INTEGRATION_ID, subscriptionSnapshotId: ORG }],
  ])('%s (%s) answers that Pax8 is not connected, and raises no alert', async (path, method, body) => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({
      error: 'Pax8 is not connected. Connect it under Integrations first.',
      code: 'PAX8_NOT_CONNECTED',
    });
    expect(enqueuePax8Sync).not.toHaveBeenCalled();
    expect(createPax8ClientForIntegration).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });
});

describe('POST /pax8/integration after a disconnect', () => {
  const credentials = { name: 'Pax8', clientId: 'new-client', clientSecret: 'new-secret' };

  it('switches the same connection on again, so that the mapping stays on it', async () => {
    h.reads = [[], [disconnected]];
    h.returned = [[{ ...disconnected, isActive: true, name: 'Pax8' }]];

    const res = await post('/pax8/integration', credentials);

    expect(res.status).toBe(201);
    await expect(res.json()).resolves.toMatchObject({ id: INTEGRATION_ID, isActive: true, syncJobId: 'job-1', hasWebhookSecret: false });
    expect(db.insert).not.toHaveBeenCalled();
    expect(h.sets).toEqual([expect.objectContaining({
      isActive: true,
      clientIdEncrypted: 'enc:new-client',
      clientSecretEncrypted: 'enc:new-secret',
      webhookSecretEncrypted: null,
      accessTokenEncrypted: null,
      accessTokenExpiresAt: null,
      apiBaseUrl: disconnected.apiBaseUrl,
      tokenUrl: disconnected.tokenUrl,
      lastSyncStatus: null,
      lastSyncError: null,
    })]);
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'pax8.integration.reconnect' }));
  });

  it('queues the first sync only after the connection is stored, so the worker finds it connected', async () => {
    h.reads = [[], [disconnected]];
    h.returned = [[{ ...disconnected, isActive: true }]];
    await post('/pax8/integration', credentials);
    expect(h.context.calls).toEqual(['committed', 'queued']);
  });

  it('never revives a credential that an inactive connection still holds', async () => {
    h.reads = [[], [{ ...connected, isActive: false }]];
    const res = await post('/pax8/integration', { name: 'Pax8', clientId: 'only-the-id' });
    expect(res.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('does not take over the webhook secret of the inactive connection', async () => {
    h.reads = [[], [{ ...connected, isActive: false }]];
    h.returned = [[{ ...connected }]];
    await post('/pax8/integration', credentials);
    expect(h.sets[0]).toMatchObject({ webhookSecretEncrypted: null });
  });

  it('creates a connection when there was none', async () => {
    h.reads = [[], []];
    h.returned = [[{ ...connected, name: 'Pax8' }]];
    expect((await post('/pax8/integration', credentials)).status).toBe(201);
    expect(h.inserts).toHaveLength(1);
    expect(db.update).not.toHaveBeenCalled();
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'pax8.integration.create' }));
  });

  it('answers 409 when somebody else connected Pax8 at the same moment', async () => {
    h.failWrite = Object.assign(new Error('duplicate key'), { code: '23505', constraint_name: 'pax8_integrations_partner_active_idx' });
    h.reads = [[], []];
    const res = await post('/pax8/integration', credentials);
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('just connected') });
    expect(writeRouteAudit).not.toHaveBeenCalled();
    expect(enqueuePax8Sync).not.toHaveBeenCalled();
  });

  it('locks the connection while it is edited, so that a save cannot undo a disconnect', async () => {
    h.reads = [[connected]];
    h.returned = [[{ ...connected, name: 'Renamed' }]];
    expect((await post('/pax8/integration', { name: 'Renamed' })).status).toBe(200);
    expect(h.locks).toEqual(['update']);
  });

  it('refuses to store an inactive connection and names the route that disconnects', async () => {
    h.reads = [[connected]];
    const res = await post('/pax8/integration', { name: 'Pax8', isActive: false });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('/pax8/integration/disconnect') });
    expect(db.update).not.toHaveBeenCalled();
  });
});
