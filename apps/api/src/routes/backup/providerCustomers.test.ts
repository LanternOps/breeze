import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { authState, gates, dbState, remapState } = vi.hoisted(() => ({
  authState: {
    scope: 'partner' as 'organization' | 'partner' | 'system',
    partnerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as string | null,
    partnerOrgAccess: 'all' as 'all' | 'selected' | 'none' | null,
    orgId: null as string | null,
    accessibleOrgIds: [] as string[],
  },
  gates: { permission: false, mfa: false },
  dbState: {
    connections: [] as unknown[],
    customers: [] as unknown[],
    // Defense-in-depth: this mock's `.where()` ignores the condition and
    // returns the fixture regardless, so deleting a tenant-scoping
    // `eq(...partnerId...)` from the route would keep the whole mocked suite
    // green. RLS is the real backstop; this captures the built condition so a
    // test can assert the partner column is actually referenced.
    capturedSelectWheres: [] as unknown[],
  },
  remapState: { result: null as unknown, error: null as null | { code: string; message: string } },
}));

/** True if the drizzle condition's SQL tree references a leaf equal to `marker` (a mocked schema column is a plain string, e.g. 'partner_id'). */
function referencesColumn(node: unknown, marker: string): boolean {
  if (node === marker) return true;
  if (node && typeof node === 'object' && Array.isArray((node as { queryChunks?: unknown[] }).queryChunks)) {
    return (node as { queryChunks: unknown[] }).queryChunks.some((c) => referencesColumn(c, marker));
  }
  return false;
}

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn((cond: unknown) => {
          dbState.capturedSelectWheres.push(cond);
          return {
            limit: vi.fn(async () => dbState.connections),
            orderBy: vi.fn(async () => dbState.customers),
          };
        }),
        leftJoin: vi.fn(() => ({
          where: vi.fn(() => ({ orderBy: vi.fn(async () => dbState.customers) })),
        })),
      })),
    })),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../../db/schema', () => ({
  backupProviderConnections: { id: 'id', partnerId: 'partner_id', name: 'name', lastSyncAt: 'last_sync_at' },
  backupProviderCustomers: {
    id: 'id', connectionId: 'connection_id', partnerId: 'partner_id', orgId: 'org_id',
    vendorCustomerId: 'vendor_customer_id', vendorCustomerName: 'vendor_customer_name',
    vendorLevel: 'vendor_level', vendorExternalCode: 'vendor_external_code',
    mappingSource: 'mapping_source', deviceCount: 'device_count', lastSeenAt: 'last_seen_at', updatedAt: 'updated_at',
  },
  organizations: { id: 'id', name: 'name', partnerId: 'partner_id' },
}));

vi.mock('../../middleware/auth', () => ({
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (c: any, next: any) =>
    gates.permission ? c.json({ error: 'Forbidden' }, 403) : next()),
  requireMfa: vi.fn(() => async (c: any, next: any) =>
    gates.mfa ? c.json({ error: 'MFA required' }, 403) : next()),
  withAuthDbAccessContext: vi.fn(async (_a: unknown, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../services/permissions', () => ({
  PERMISSIONS: {
    BACKUP_READ: { resource: 'backup', action: 'read' },
    BACKUP_WRITE: { resource: 'backup', action: 'write' },
    ORGS_WRITE: { resource: 'organizations', action: 'write' },
  },
}));

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

// Both the class declaration and `remapMock` must be reachable from inside
// the (hoisted) `vi.mock` factory below without a TDZ violation, so they are
// built inside `vi.hoisted` — a plain top-level `class`/`const` here would
// throw "Cannot access '...' before initialization" the moment the hoisted
// factory runs, since `vi.mock` calls are hoisted above ALL other statements
// in the file, not just other `vi.mock` calls.
const { FakeRemapError, remapMock } = vi.hoisted(() => {
  class FakeRemapError extends Error {
    code: string;
    constructor(code: string, message: string) { super(message); this.code = code; this.name = 'RemapCustomerError'; }
  }
  const remapMock = vi.fn(async (): Promise<unknown> => { throw new Error('remapState not wired yet'); });
  return { FakeRemapError, remapMock };
});
remapMock.mockImplementation(async () => {
  if (remapState.error) throw new FakeRemapError(remapState.error.code, remapState.error.message);
  return remapState.result;
});
const { FakeAcceptError, acceptMock, acceptState } = vi.hoisted(() => {
  const statusOf: Record<string, number> = { NOT_FOUND: 404, ALREADY_MAPPED: 409, NOT_SUGGESTED: 409, DUPLICATE_CUSTOMER: 400 };
  class FakeAcceptError extends Error {
    code: string;
    status: number;
    customerIds: string[];
    constructor(code: string, message: string, customerIds: string[]) {
      super(message);
      this.code = code;
      this.status = statusOf[code]!;
      this.customerIds = customerIds;
      this.name = 'AcceptSuggestionError';
    }
  }
  const acceptState = {
    result: null as unknown,
    error: null as null | { code: string; message: string; customerIds: string[] },
  };
  const acceptMock = vi.fn(async (): Promise<unknown> => {
    if (acceptState.error) {
      throw new FakeAcceptError(acceptState.error.code, acceptState.error.message, acceptState.error.customerIds);
    }
    return acceptState.result;
  });
  return { FakeAcceptError, acceptMock, acceptState };
});
vi.mock('../../services/backupProviders/mapping', () => ({
  remapCustomer: remapMock,
  RemapCustomerError: FakeRemapError,
  acceptCustomerSuggestions: acceptMock,
  AcceptSuggestionError: FakeAcceptError,
}));

// Mappable orgs per partner: the route must only ever ask for the caller's own.
const { orgsByPartner, loadMappableOrgsMock } = vi.hoisted(() => {
  const orgsByPartner: Record<string, Array<{ id: string; name: string }>> = {};
  const loadMappableOrgsMock = vi.fn(async (_executor: unknown, partnerId: string) => orgsByPartner[partnerId] ?? []);
  return { orgsByPartner, loadMappableOrgsMock };
});
vi.mock('../../services/mappableOrgs', () => ({ loadMappableOrgs: loadMappableOrgsMock }));

import { backupProviderCustomerRoutes } from './providerCustomers';
import { writeRouteAudit } from '../../services/auditEvents';

const CONNECTION_ID = '33333333-3333-4333-8333-333333333333';
const CUSTOMER_ID = '44444444-4444-4444-8444-444444444444';
const CUSTOMER_2 = '55555555-5555-4555-8555-555555555555';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ORG_2 = '22222222-2222-4222-8222-222222222222';
const OTHER_PARTNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_PARTNER_ORG = '66666666-6666-4666-8666-666666666666';

const unmappedCustomer = (id: string, vendorCustomerName: string, o: Record<string, unknown> = {}) => ({
  id, vendorCustomerId: id.slice(0, 4), vendorCustomerName, vendorLevel: 'EndCustomer', vendorExternalCode: null,
  orgId: null, orgName: null, mappingSource: null, deviceCount: 3, lastSeenAt: null, ...o,
});

const postAccept = (app: Hono, items: unknown) =>
  app.request(`/backup/providers/connections/${CONNECTION_ID}/customers/accept-suggestions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items }),
  });

describe('backup provider customer routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    gates.permission = false;
    gates.mfa = false;
    authState.scope = 'partner';
    authState.partnerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    authState.partnerOrgAccess = 'all';
    dbState.connections = [{ id: CONNECTION_ID, partnerId: authState.partnerId, name: 'Fabrikam MSP Cove' }];
    dbState.customers = [];
    dbState.capturedSelectWheres = [];
    authState.accessibleOrgIds = [ORG_ID, ORG_2];
    for (const key of Object.keys(orgsByPartner)) delete orgsByPartner[key];
    orgsByPartner[authState.partnerId!] = [{ id: ORG_ID, name: 'Acme Inc' }, { id: ORG_2, name: 'Globex' }];
    orgsByPartner[OTHER_PARTNER] = [{ id: OTHER_PARTNER_ORG, name: 'Initech' }];
    acceptState.error = null;
    acceptState.result = {
      accepted: [{ customerId: CUSTOMER_ID, orgId: ORG_ID, matchTier: 'normalized', matchKey: 'acme' }],
      syncJobId: 'job-2',
    };
    remapState.error = null;
    remapState.result = {
      customerId: CUSTOMER_ID, connectionId: CONNECTION_ID, orgId: ORG_ID,
      mappingSource: 'manual', deletedDevices: 4, deletedHistory: 9, resolvedAlerts: 1, syncJobId: 'job-1',
    };
    app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth', {
        principal: { kind: 'user_session' },
        scope: authState.scope,
        partnerId: authState.partnerId,
        partnerOrgAccess: authState.partnerOrgAccess,
        orgId: authState.orgId,
        accessibleOrgIds: authState.accessibleOrgIds,
        canAccessOrg: (id: string) => authState.accessibleOrgIds.includes(id),
        orgCondition: () => undefined,
        user: { id: '99999999-9999-4999-8999-999999999999', email: 't@example.com', name: 'Test Tech', isPlatformAdmin: false },
        token: null,
      });
      await next();
    });
    app.route('/backup/providers', backupProviderCustomerRoutes);
  });

  describe('GET /connections/:id/customers', () => {
    it('returns rows plus an unmapped summary', async () => {
      dbState.customers = [
        { id: CUSTOMER_ID, vendorCustomerId: '2001', vendorCustomerName: 'Acme Corp', vendorLevel: 'EndCustomer', vendorExternalCode: null, orgId: ORG_ID, orgName: 'Acme', mappingSource: 'auto_name', deviceCount: 12, lastSeenAt: null },
        { id: '55555555-5555-4555-8555-555555555555', vendorCustomerId: '2002', vendorCustomerName: 'Beta', vendorLevel: 'EndCustomer', vendorExternalCode: null, orgId: null, orgName: null, mappingSource: null, deviceCount: 7, lastSeenAt: null },
      ];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/customers`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      // The unmapped summary is what stops a partner-wide view implying complete
      // vendor coverage (spec, Non-goals).
      expect(body.summary).toEqual({ customers: 2, unmappedCustomers: 1, unmappedDeviceCount: 7, suggestedCustomers: 0 });
    });

    describe('countState (#12934)', () => {
      const SYNC = new Date('2026-12-01T10:00:00.000Z');
      const SEEN = new Date('2026-12-01T09:59:58.000Z');
      const OLD = new Date('2026-12-01T08:59:58.000Z');
      const row = (id: string, o: Record<string, unknown> = {}) => ({
        id, vendorCustomerId: id, vendorCustomerName: id, vendorLevel: null, vendorExternalCode: null,
        orgId: ORG_ID, orgName: 'Acme', mappingSource: 'manual', deviceCount: 3,
        lastSeenAt: SEEN, updatedAt: SEEN, ...o,
      });
      const states = async () => {
        const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/customers`);
        const body = await res.json();
        return Object.fromEntries(body.data.map((r: any) => [r.id, r.countState]));
      };

      it('reports ready for a refreshed customer, including a real zero', async () => {
        dbState.connections = [{ id: CONNECTION_ID, lastSyncAt: SYNC }];
        dbState.customers = [row('a'), row('zero', { deviceCount: 0 })];
        expect(await states()).toEqual({ a: 'ready', zero: 'ready' });
      });

      it('reports pending_sync for a customer remapped after the last sync', async () => {
        dbState.connections = [{ id: CONNECTION_ID, lastSyncAt: SYNC }];
        dbState.customers = [row('a'), row('remapped', { deviceCount: 0, updatedAt: new Date('2026-12-01T10:05:00.000Z') })];
        expect(await states()).toEqual({ a: 'ready', remapped: 'pending_sync' });
      });

      it('reports last_sync_failed for a customer the last sync did not refresh', async () => {
        dbState.connections = [{ id: CONNECTION_ID, lastSyncAt: SYNC }];
        dbState.customers = [row('a'), row('failed', { lastSeenAt: OLD, updatedAt: OLD })];
        expect(await states()).toEqual({ a: 'ready', failed: 'last_sync_failed' });
      });

      it('flags failed customers even when every customer was skipped', async () => {
        dbState.connections = [{ id: CONNECTION_ID, lastSyncAt: SYNC }];
        dbState.customers = [row('x', { lastSeenAt: OLD, updatedAt: OLD }), row('y', { lastSeenAt: OLD, updatedAt: OLD })];
        expect(await states()).toEqual({ x: 'last_sync_failed', y: 'last_sync_failed' });
      });

      it('pending_sync wins over last_sync_failed for a remapped, previously skipped customer', async () => {
        dbState.connections = [{ id: CONNECTION_ID, lastSyncAt: SYNC }];
        dbState.customers = [row('r', { lastSeenAt: OLD, updatedAt: new Date('2026-12-01T10:05:00.000Z') })];
        expect(await states()).toEqual({ r: 'pending_sync' });
      });

      it('treats updated_at equal to last_sync_at as ready and one ms later as pending', async () => {
        dbState.connections = [{ id: CONNECTION_ID, lastSyncAt: SYNC }];
        dbState.customers = [
          row('eq', { updatedAt: SYNC }),
          row('after', { updatedAt: new Date(SYNC.getTime() + 1) }),
        ];
        expect(await states()).toEqual({ eq: 'ready', after: 'pending_sync' });
      });

      it('does not return the internal updatedAt column', async () => {
        dbState.connections = [{ id: CONNECTION_ID, lastSyncAt: SYNC }];
        dbState.customers = [row('a')];
        const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/customers`);
        expect((await res.json()).data[0]).not.toHaveProperty('updatedAt');
      });

      it('reports pending_sync when the connection has never completed a sync', async () => {
        dbState.connections = [{ id: CONNECTION_ID, lastSyncAt: null }];
        dbState.customers = [row('a')];
        expect(await states()).toEqual({ a: 'pending_sync' });
      });

      it('reports pending_sync for a customer never synced', async () => {
        dbState.connections = [{ id: CONNECTION_ID, lastSyncAt: null }];
        dbState.customers = [row('new', { lastSeenAt: null })];
        expect(await states()).toEqual({ new: 'pending_sync' });
      });
    });

    it('404s for a connection outside the caller partner', async () => {
      dbState.connections = [];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/customers`);
      expect(res.status).toBe(404);
    });

    it('refuses an org-scoped caller', async () => {
      authState.scope = 'organization';
      authState.orgId = ORG_ID;
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/customers`);
      expect(res.status).toBe(403);
    });

    it('scopes the connection-ownership pre-check to the caller partner (defense-in-depth)', async () => {
      await app.request(`/backup/providers/connections/${CONNECTION_ID}/customers`);
      expect(dbState.capturedSelectWheres).toHaveLength(1);
      expect(referencesColumn(dbState.capturedSelectWheres[0], 'partner_id')).toBe(true);
    });

    it('suggests an org by name for an undecided customer and counts it', async () => {
      dbState.customers = [unmappedCustomer(CUSTOMER_ID, 'ACME, Inc.')];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/customers`);
      const body = await res.json();
      expect(body.data[0].suggestion).toEqual({
        status: 'match', orgId: ORG_ID, orgName: 'Acme Inc', tier: 'normalized', matchKey: 'acme',
      });
      expect(body.summary.suggestedCustomers).toBe(1);
      // Only the caller's own partner is ever searched for a match.
      expect(loadMappableOrgsMock).toHaveBeenCalledTimes(1);
      expect(loadMappableOrgsMock.mock.calls[0]![1]).toBe(authState.partnerId);
    });

    it('never suggests another partner’s org, even on an exact name', async () => {
      dbState.customers = [unmappedCustomer(CUSTOMER_ID, 'Initech')];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/customers`);
      const body = await res.json();
      expect(body.data[0].suggestion).toBeNull();
      expect(JSON.stringify(body)).not.toContain(OTHER_PARTNER_ORG);
    });

    it('offers no auto-selected org when two orgs match the name', async () => {
      orgsByPartner[authState.partnerId!] = [{ id: ORG_ID, name: 'Acme LLC' }, { id: ORG_2, name: 'Acme Corp' }];
      dbState.customers = [unmappedCustomer(CUSTOMER_ID, 'Acme')];
      const body = await (await app.request(`/backup/providers/connections/${CONNECTION_ID}/customers`)).json();
      expect(body.data[0].suggestion.status).toBe('ambiguous');
      expect(body.data[0].suggestion).not.toHaveProperty('orgId');
      expect(body.summary.suggestedCustomers).toBe(0);
    });

    it('drops a suggestion that names an org the caller cannot reach', async () => {
      authState.accessibleOrgIds = [ORG_2];
      dbState.customers = [unmappedCustomer(CUSTOMER_ID, 'Acme')];
      const body = await (await app.request(`/backup/providers/connections/${CONNECTION_ID}/customers`)).json();
      expect(body.data[0].suggestion).toBeNull();
    });

    it('gives a partner user restricted to some orgs no suggestions at all', async () => {
      authState.partnerOrgAccess = 'selected';
      dbState.customers = [unmappedCustomer(CUSTOMER_ID, 'Acme')];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/customers`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].suggestion).toBeNull();
      expect(loadMappableOrgsMock).not.toHaveBeenCalled();
    });
  });

  describe('POST /connections/:id/customers/accept-suggestions', () => {
    it('accepts through acceptCustomerSuggestions under the caller partner and audits each mapping', async () => {
      const res = await postAccept(app, [{ customerId: CUSTOMER_ID, orgId: ORG_ID }]);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { mapped: 1, syncJobId: 'job-2' } });
      expect(acceptMock).toHaveBeenCalledWith({
        connectionId: CONNECTION_ID,
        partnerId: authState.partnerId,
        items: [{ customerId: CUSTOMER_ID, orgId: ORG_ID }],
      });
      expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        orgId: ORG_ID,
        action: 'backup_provider.customer.map',
        resourceId: CUSTOMER_ID,
        details: expect.objectContaining({ source: 'suggestion', matchTier: 'normalized', matchKey: 'acme' }),
      }));
    });

    it('refuses an org outside the caller’s reach before anything is read for writing', async () => {
      const res = await postAccept(app, [{ customerId: CUSTOMER_ID, orgId: OTHER_PARTNER_ORG }]);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ customerIds: [CUSTOMER_ID] });
      expect(acceptMock).not.toHaveBeenCalled();
    });

    it('answers an already-mapped customer with 409 ALREADY_MAPPED', async () => {
      acceptState.error = { code: 'ALREADY_MAPPED', message: 'already mapped', customerIds: [CUSTOMER_ID] };
      const res = await postAccept(app, [{ customerId: CUSTOMER_ID, orgId: ORG_ID }]);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'ALREADY_MAPPED', customerIds: [CUSTOMER_ID] });
      expect(vi.mocked(writeRouteAudit)).not.toHaveBeenCalled();
    });

    it('answers a no-longer-suggested org with 409 NOT_SUGGESTED and a missing customer with 404', async () => {
      acceptState.error = { code: 'NOT_SUGGESTED', message: 'changed', customerIds: [CUSTOMER_ID] };
      expect((await postAccept(app, [{ customerId: CUSTOMER_ID, orgId: ORG_ID }])).status).toBe(409);
      acceptState.error = { code: 'NOT_FOUND', message: 'gone', customerIds: [CUSTOMER_ID] };
      expect((await postAccept(app, [{ customerId: CUSTOMER_ID, orgId: ORG_ID }])).status).toBe(404);
    });

    it('404s for a connection outside the caller partner', async () => {
      dbState.connections = [];
      const res = await postAccept(app, [{ customerId: CUSTOMER_ID, orgId: ORG_ID }]);
      expect(res.status).toBe(404);
      expect(acceptMock).not.toHaveBeenCalled();
    });

    it('rejects an empty batch and a customer listed twice', async () => {
      expect((await postAccept(app, [])).status).toBe(400);
      expect((await postAccept(app, [
        { customerId: CUSTOMER_ID, orgId: ORG_ID },
        { customerId: CUSTOMER_ID, orgId: ORG_2 },
      ])).status).toBe(400);
      expect(acceptMock).not.toHaveBeenCalled();
    });

    it('is gated on the write permission, MFA and full partner org access', async () => {
      gates.permission = true;
      expect((await postAccept(app, [{ customerId: CUSTOMER_ID, orgId: ORG_ID }])).status).toBe(403);
      gates.permission = false;
      gates.mfa = true;
      expect((await postAccept(app, [{ customerId: CUSTOMER_ID, orgId: ORG_ID }])).status).toBe(403);
      gates.mfa = false;
      authState.partnerOrgAccess = 'selected';
      expect((await postAccept(app, [{ customerId: CUSTOMER_ID, orgId: ORG_ID }])).status).toBe(403);
      expect(acceptMock).not.toHaveBeenCalled();
    });
  });

  describe('PUT /customers/:id/mapping', () => {
    it('maps a customer through remapCustomer and reports what was removed', async () => {
      const res = await app.request(`/backup/providers/customers/${CUSTOMER_ID}/mapping`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orgId: ORG_ID }),
      });
      expect(res.status).toBe(200);
      expect(remapMock).toHaveBeenCalledWith(CUSTOMER_ID, ORG_ID, expect.objectContaining({ partnerId: authState.partnerId }));
      expect(await res.json()).toMatchObject({
        data: { mappingSource: 'manual', deletedDevices: 4, syncJobId: 'job-1' },
      });
    });

    it('accepts an explicit null to un-map', async () => {
      remapState.result = { ...(remapState.result as object), orgId: null, mappingSource: 'manual_unmapped' };
      const res = await app.request(`/backup/providers/customers/${CUSTOMER_ID}/mapping`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orgId: null }),
      });
      expect(res.status).toBe(200);
      expect(remapMock).toHaveBeenCalledWith(CUSTOMER_ID, null, expect.anything());
    });

    it('rejects a missing orgId key rather than silently un-mapping', async () => {
      // `{}` and `{orgId: null}` must not mean the same thing: one is a
      // malformed request, the other a deliberate un-map.
      const res = await app.request(`/backup/providers/customers/${CUSTOMER_ID}/mapping`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
      expect(remapMock).not.toHaveBeenCalled();
    });

    it('maps ORG_NOT_IN_PARTNER to 422 and NOT_FOUND to 404', async () => {
      remapState.error = { code: 'ORG_NOT_IN_PARTNER', message: 'nope' };
      let res = await app.request(`/backup/providers/customers/${CUSTOMER_ID}/mapping`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orgId: ORG_ID }),
      });
      expect(res.status).toBe(422);

      remapState.error = { code: 'NOT_FOUND', message: 'gone' };
      res = await app.request(`/backup/providers/customers/${CUSTOMER_ID}/mapping`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ orgId: ORG_ID }),
      });
      expect(res.status).toBe(404);
    });

    it('is gated on the write permission, MFA and full partner org access', async () => {
      gates.permission = true;
      let res = await app.request(`/backup/providers/customers/${CUSTOMER_ID}/mapping`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orgId: null }),
      });
      expect(res.status).toBe(403);

      gates.permission = false;
      gates.mfa = true;
      res = await app.request(`/backup/providers/customers/${CUSTOMER_ID}/mapping`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orgId: null }),
      });
      expect(res.status).toBe(403);

      gates.mfa = false;
      authState.partnerOrgAccess = 'selected';
      res = await app.request(`/backup/providers/customers/${CUSTOMER_ID}/mapping`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ orgId: null }),
      });
      expect(res.status).toBe(403);
      expect(remapMock).not.toHaveBeenCalled();
    });
  });
});
