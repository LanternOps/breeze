import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { authState, gates, adapterState, dbState } = vi.hoisted(() => ({
  authState: {
    scope: 'partner' as 'organization' | 'partner' | 'system',
    orgId: null as string | null,
    partnerId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as string | null,
    partnerOrgAccess: 'all' as 'all' | 'selected' | 'none' | null,
    accessibleOrgIds: [] as string[],
  },
  gates: { permission: false, mfa: false },
  adapterState: {
    test: { ok: true, rootId: '1000', rootName: 'Fabrikam MSP', customerCount: 3 } as Record<string, unknown>,
    /** Runs during the vendor round-trip — simulates a concurrent writer. */
    onTest: null as null | (() => void),
    customers: [] as Array<{ vendorCustomerId: string }>,
  },
  dbState: {
    connections: [] as Array<Record<string, unknown>>,
    customers: [] as Array<Record<string, unknown>>,
    inserted: [] as Array<Record<string, unknown>>,
    updated: [] as Array<Record<string, unknown>>,
    deleted: 0,
    executed: [] as string[],
    /** Count of `SELECT ... FOR UPDATE` row locks taken. */
    locks: 0,
    /** When set, the `FOR UPDATE` re-read throws (lock timeout, lost connection). */
    lockError: null as Error | null,
    // Defense-in-depth: the hand-rolled mock below ignores the drizzle
    // condition it's given (ANY where clause returns every seeded row), so
    // deleting a tenant-scoping `eq(...partnerId...)` from a route query
    // would keep this whole suite green. RLS is the real backstop; these
    // capture the built condition so a route-level test can assert the
    // partner column is actually referenced.
    capturedSelectWheres: [] as unknown[],
    capturedUpdateWheres: [] as unknown[],
    capturedDeleteWheres: [] as unknown[],
  },
}));

/** True if the drizzle condition's SQL tree references a leaf equal to `marker` (a mocked schema column is a plain string, e.g. 'partner_id'). */
function referencesColumn(node: unknown, marker: string): boolean {
  if (node === marker) return true;
  if (node && typeof node === 'object' && Array.isArray((node as { queryChunks?: unknown[] }).queryChunks)) {
    return (node as { queryChunks: unknown[] }).queryChunks.some((c) => referencesColumn(c, marker));
  }
  return false;
}

// The real `db.select(COLUMNS)` (drizzle) projects to exactly the requested
// columns, computing `hasCredentials` in SQL from `credentialsEncrypted`. This
// mock has no SQL engine, so it reproduces that projection in JS: a plain
// string column marker (e.g. 'partner_id', from the mocked schema) is copied
// straight from the row under its OWN key (which is always the camelCase
// select key, matching the row fixtures below); anything else (the `sql`
// tagged-template `hasCredentials` expression) is drizzle's `SQL` class, not a
// string, and is treated as the "does a ciphertext exist" computed column.
/**
 * A `db.select(...).from(...).where(...)` chain over the seeded rows that also
 * supports `.limit()` and `.for('update')` in either order, counting the
 * row locks so a test can assert the locked re-read happened.
 */
function selectChain(columns: Record<string, unknown> | undefined) {
  return {
    from: vi.fn((table: { vendorCustomerId?: string }) => ({
      where: vi.fn((..._a: unknown[]) => {
        dbState.capturedSelectWheres.push(_a[0]);
        const rows = () => (table.vendorCustomerId ? dbState.customers : dbState.connections).map((row) => projectRow(columns, row));
        const build = (): unknown => Object.assign(Promise.resolve(rows()), {
          limit: vi.fn(() => build()),
          orderBy: vi.fn(async () => rows()),
          for: vi.fn((_strength: string) => {
            if (dbState.lockError) return Object.assign(Promise.reject(dbState.lockError), { limit: vi.fn() });
            dbState.locks += 1;
            return build();
          }),
        });
        return build();
      }),
      orderBy: vi.fn(async () => dbState.connections.map((row) => projectRow(columns, row))),
    })),
  };
}

function projectRow(columns: Record<string, unknown> | undefined, row: Record<string, unknown>) {
  if (!columns) return row;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(columns)) {
    out[key] = typeof columns[key] === 'string'
      ? row[key]
      : !!row.credentialsEncrypted && row.credentialsEncrypted !== '';
  }
  return out;
}

vi.mock('../../db', () => ({
  db: {
    select: vi.fn((columns?: Record<string, unknown>) => selectChain(columns)),
    insert: vi.fn(() => ({
      values: vi.fn((v: Record<string, unknown>) => {
        // Mirror the real `backup_provider_connections_partner_provider_name_uniq`
        // unique index: a live Postgres would raise 23505 here.
        const dupe = dbState.connections.some((row) =>
          row.partnerId === v.partnerId && row.provider === v.provider && row.name === v.name);
        if (dupe) {
          const err = new Error('duplicate key value violates unique constraint');
          (err as unknown as { cause: unknown }).cause = { code: '23505' };
          return { returning: vi.fn(async () => { throw err; }) };
        }
        dbState.inserted.push(v);
        // Simulate the row now existing in the table, so a subsequent
        // `loadConnection()` re-select (POST/PATCH) can find it — the real
        // Postgres round-trip this mock stands in for would too.
        dbState.connections.push({ ...v });
        return { returning: vi.fn(async () => [{ ...v }]) };
      }),
    })),
    update: vi.fn(() => ({
      set: vi.fn((v: Record<string, unknown>) => {
        dbState.updated.push(v);
        return {
          where: vi.fn((cond: unknown) => {
            dbState.capturedUpdateWheres.push(cond);
            return { returning: vi.fn(async () => [{ id: CONNECTION_ID, ...v }]) };
          }),
        };
      }),
    })),
    delete: vi.fn(() => ({
      where: vi.fn(async (cond: unknown) => { dbState.capturedDeleteWheres.push(cond); dbState.deleted += 1; return []; }),
    })),
    transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb({
      select: vi.fn((columns?: Record<string, unknown>) => selectChain(columns)),
      update: vi.fn(() => ({
        set: vi.fn((v: Record<string, unknown>) => {
          // Same duplicate-name simulation for the PATCH rename path, which
          // updates through the nested (savepointed) transaction.
          const renamedTo = typeof v.name === 'string' ? v.name : undefined;
          const dupe = renamedTo !== undefined && dbState.connections.some((row) =>
            row.id !== CONNECTION_ID && row.partnerId === PARTNER_ID
            && row.provider === 'cove' && row.name === renamedTo);
          if (dupe) {
            const err = new Error('duplicate key value violates unique constraint');
            (err as unknown as { cause: unknown }).cause = { code: '23505' };
            return {
              where: vi.fn((cond: unknown) => {
                dbState.capturedUpdateWheres.push(cond);
                return { returning: vi.fn(async () => { throw err; }) };
              }),
            };
          }
          dbState.updated.push(v);
          return {
            where: vi.fn((cond: unknown) => {
              dbState.capturedUpdateWheres.push(cond);
              return { returning: vi.fn(async () => [{ id: CONNECTION_ID, ...v }]) };
            }),
          };
        }),
      })),
      // drizzle's `sql` tagged template produces an `SQL` instance whose
      // `queryChunks` alternate `StringChunk { value: [...] }` and bound
      // params; plain `String(q)` renders `[object Object]` (toString is not
      // overridden), so pull the literal text out to make the assertion on
      // the query's shape meaningful.
      execute: vi.fn(async (q: unknown) => {
        const chunks = (q as { queryChunks?: unknown[] })?.queryChunks ?? [];
        const text = chunks.map((chunk) => {
          const value = (chunk as { value?: unknown[] })?.value;
          return Array.isArray(value) ? value.join('') : String(chunk);
        }).join(' ');
        dbState.executed.push(text);
        return [];
      }),
      delete: vi.fn(() => ({ where: vi.fn(async () => { dbState.deleted += 1; return []; }) })),
    })),
  },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../../db/schema', () => ({
  backupProviderConnections: {
    id: 'id', partnerId: 'partner_id', provider: 'provider', name: 'name', baseUrl: 'base_url',
    credentialsEncrypted: 'credentials_encrypted', vendorRootId: 'vendor_root_id',
    vendorRootName: 'vendor_root_name', isActive: 'is_active', status: 'status',
    syncIntervalMinutes: 'sync_interval_minutes', showProviderNameInPortal: 'show_provider_name_in_portal',
    lastSyncAt: 'last_sync_at', lastSyncStatus: 'last_sync_status', lastSyncError: 'last_sync_error',
    lastSyncCustomers: 'last_sync_customers', lastSyncUnmappedCustomers: 'last_sync_unmapped_customers',
    lastSyncDevices: 'last_sync_devices', lastSyncUnmappedDevices: 'last_sync_unmapped_devices',
    lastSyncLinkedDevices: 'last_sync_linked_devices', lastSyncAmbiguousDevices: 'last_sync_ambiguous_devices',
    createdBy: 'created_by', createdAt: 'created_at', updatedAt: 'updated_at',
  },
  backupProviderCustomers: { vendorCustomerId: 'vendor_customer_id', id: 'id', connectionId: 'connection_id', partnerId: 'partner_id', orgId: 'org_id' },
  backupProviderDevices: { id: 'id', connectionId: 'connection_id', orgId: 'org_id', portalShowProviderName: 'portal_show_provider_name' },
  organizations: { id: 'id', name: 'name', partnerId: 'partner_id' },
  devices: { id: 'id', orgId: 'org_id', hostname: 'hostname', displayName: 'display_name', siteId: 'site_id', status: 'status' },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: authState.scope,
      orgId: authState.orgId,
      partnerId: authState.partnerId,
      partnerOrgAccess: authState.partnerOrgAccess,
      accessibleOrgIds: authState.accessibleOrgIds,
      canAccessOrg: (orgId: string) => authState.accessibleOrgIds.includes(orgId),
      orgCondition: vi.fn(() => undefined),
      user: { id: '99999999-9999-4999-8999-999999999999', email: 'tech@example.com' },
      token: { mfa: true },
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (c: any, next: any) => {
    if (gates.permission) return c.json({ error: 'Forbidden' }, 403);
    c.set('permissions', undefined);
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) =>
    gates.mfa ? c.json({ error: 'MFA required' }, 403) : next()),
  withAuthDbAccessContext: vi.fn(async (_auth: unknown, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../services/permissions', () => ({
  PERMISSIONS: {
    BACKUP_READ: { resource: 'backup', action: 'read' },
    BACKUP_WRITE: { resource: 'backup', action: 'write' },
    ORGS_WRITE: { resource: 'organizations', action: 'write' },
  },
  canAccessSite: () => true,
}));

vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

vi.mock('../../services/backupProviders/registry', () => ({
  BACKUP_PROVIDER_KEYS: ['cove', 'dropsuite', 'axcient'],
  getBackupProvider: vi.fn((key: string) => {
    if (key !== 'cove' && key !== 'dropsuite' && key !== 'axcient') throw new Error(`Unknown backup provider "${key}" (registered: cove)`);
    return {
      key,
      label: key === 'cove' ? 'Cove Data Protection'
        : key === 'axcient' ? 'Axcient x360Recover'
        : 'NinjaOne SaaS Backup (Dropsuite)',
      defaultBaseUrl: key === 'cove' ? 'https://api.backup.management/jsonapi'
        : key === 'axcient' ? 'https://axapi.axcient.com/x360recover'
        : undefined,
      defaultSyncIntervalMinutes: key === 'dropsuite' ? 60 : 30,
      rootContinuity: key === 'dropsuite' ? 'customer_overlap' : undefined,
      validateBaseUrl: key === 'dropsuite'
        ? (url: string) => new URL(url).hostname === 'backup.dropsuite.com' ? null : 'Host is not allowed'
        : undefined,
      credentialsSchema: {
        safeParse: (v: unknown) => {
          const ok = !!v && typeof v === 'object' && (key === 'dropsuite'
            ? typeof (v as any).resellerToken === 'string' && typeof (v as any).authToken === 'string'
            : key === 'axcient'
              ? typeof (v as any).apiKey === 'string'
              : typeof (v as any).partnerName === 'string'
                && typeof (v as any).username === 'string'
                && typeof (v as any).password === 'string');
          return ok ? { success: true, data: v } : { success: false, error: { message: 'bad creds' } };
        },
      },
      testConnection: vi.fn(async () => {
        adapterState.onTest?.();
        return adapterState.test;
      }),
      listCustomers: vi.fn(async () => adapterState.customers),
      listDevices: vi.fn(async () => ({ devices: [], failedCustomerIds: [] })),
    };
  }),
}));

const encryptMock = vi.fn((id: string, _creds?: unknown) => `enc:${id}`);
vi.mock('../../services/backupProviders/credentials', () => ({
  encryptProviderCredentials: (id: string, creds: unknown) => encryptMock(id, creds as never),
  decryptProviderCredentials: vi.fn(() => ({ partnerName: 'p', username: 'u', password: 'x' })),
}));

const resolveAlertsMock = vi.fn(async () => 3);
vi.mock('../../services/backupProviders/alertsResolve', () => ({
  // Deferred reference (not a direct binding): vi.mock factories are hoisted
  // above this file's top-level `const` declarations, so a direct
  // `resolveProviderAlertsForConnection: resolveAlertsMock` would throw
  // "Cannot access 'resolveAlertsMock' before initialization" the moment the
  // hoisted factory runs. The lambda defers the read to call time.
  resolveProviderAlertsForConnection: (...args: Parameters<typeof resolveAlertsMock>) => resolveAlertsMock(...args),
  BACKUP_PROVIDER_ALERT_SOURCE: 'backup_provider',
}));

const enqueueMock = vi.fn(async () => 'job-1');
vi.mock('../../jobs/backupProviderSync', () => ({
  enqueueBackupProviderSync: (...args: Parameters<typeof enqueueMock>) => enqueueMock(...args),
}));

vi.mock('../../services/backupProviders/mapping', () => ({
  remapCustomer: vi.fn(async () => ({
    customerId: 'c1', connectionId: 'conn-1', orgId: null, mappingSource: 'manual_unmapped',
    deletedDevices: 0, deletedHistory: 0, resolvedAlerts: 0, syncJobId: 'job-1',
  })),
  RemapCustomerError: class RemapCustomerError extends Error { code = 'NOT_FOUND'; },
}));

import { authMiddleware } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import { backupProviderRoutes } from './providers';
import { AXCIENT_DEFAULT_BASE_URL } from '../../services/backupProviders/axcient/adapter';

const CONNECTION_ID = '33333333-3333-4333-8333-333333333333';
const PARTNER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CREDS = { partnerName: 'Fabrikam MSP', username: 'api@fabrikam.example', password: 'sup3r-s3cret' };

function connectionRow(over: Record<string, unknown> = {}) {
  return {
    id: CONNECTION_ID, partnerId: PARTNER_ID, provider: 'cove', name: 'Fabrikam MSP Cove',
    baseUrl: 'https://api.backup.management/jsonapi', credentialsEncrypted: 'enc:x',
    vendorRootId: '1000', vendorRootName: 'Fabrikam MSP', isActive: true, status: 'connected',
    syncIntervalMinutes: 30, showProviderNameInPortal: false, lastSyncAt: null,
    lastSyncStatus: null, lastSyncError: null, createdAt: new Date(), updatedAt: new Date(),
    ...over,
  };
}

describe('backup provider connection routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    gates.permission = false;
    gates.mfa = false;
    authState.scope = 'partner';
    authState.orgId = null;
    authState.partnerId = PARTNER_ID;
    authState.partnerOrgAccess = 'all';
    authState.accessibleOrgIds = [];
    adapterState.test = { ok: true, rootId: '1000', rootName: 'Fabrikam MSP', customerCount: 3 };
    adapterState.onTest = null;
    adapterState.customers = [];
    dbState.customers = [];
    dbState.connections = [];
    dbState.inserted = [];
    dbState.updated = [];
    dbState.deleted = 0;
    dbState.executed = [];
    dbState.locks = 0;
    dbState.lockError = null;
    dbState.capturedSelectWheres = [];
    dbState.capturedUpdateWheres = [];
    dbState.capturedDeleteWheres = [];
    enqueueMock.mockResolvedValue('job-1');
    resolveAlertsMock.mockResolvedValue(3);
    app = new Hono();
    // providers.ts relies on `authMiddleware` already being applied by the
    // outer `backup/index.ts` (it is not self-contained the way huntress.ts
    // is), so this standalone unit test has to wire it in itself.
    app.use('*', authMiddleware);
    app.route('/backup', backupProviderRoutes);
  });

  describe('GET /backup/providers/connections', () => {
    it('lists the partner connections and NEVER returns the ciphertext', async () => {
      dbState.connections = [connectionRow()];
      const res = await app.request('/backup/providers/connections');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({ id: CONNECTION_ID, provider: 'cove', hasCredentials: true });
      expect(JSON.stringify(body)).not.toContain('credentialsEncrypted');
      expect(JSON.stringify(body)).not.toContain('enc:');
    });

    it('refuses an org-scoped caller', async () => {
      authState.scope = 'organization';
      authState.orgId = '11111111-1111-4111-8111-111111111111';
      const res = await app.request('/backup/providers/connections');
      expect(res.status).toBe(403);
    });

    it('shows no internal text that an earlier sync stored', async () => {
      dbState.connections = [connectionRow({
        lastSyncStatus: 'error',
        lastSyncError: `[backup-provider-reauth] connection ${CONNECTION_ID} has no vendor root id — re-test the connection`,
      })];
      const res = await app.request('/backup/providers/connections');
      const { lastSyncError } = (await res.json()).data[0];
      expect(lastSyncError).toMatch(/Test the connection, then sync again/);
      expect(lastSyncError).not.toContain(CONNECTION_ID);
    });

    it('still allows a partner caller with restricted org access to READ the list', async () => {
      // Deviation from the plan's literal test (which asserted 403 here): the
      // plan's own `resolveProviderPartnerId` doc comment and
      // `requireProviderPartnerAdmin` doc comment both say a `selected`-access
      // partner user MAY see the connection card and must only be blocked from
      // WRITES (rotate credential / re-map). `resolveProviderPartnerId` (the
      // read gate, transcribed verbatim from the plan) never inspects
      // `partnerOrgAccess`, so a 403 here would contradict the plan's own
      // design decision, not this route's actual gate.
      authState.partnerOrgAccess = 'selected';
      const res = await app.request('/backup/providers/connections');
      expect(res.status).toBe(200);
    });
  });

  describe('POST /backup/providers/connections', () => {
    const body = { provider: 'cove', name: 'Fabrikam MSP Cove', credentials: CREDS };

    it('tests the connection, stores the ciphertext under the PRE-GENERATED row id, and enqueues a sync', async () => {
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      const created = dbState.inserted[0]!;
      // Row-bound AAD: the id must exist BEFORE the encryption, not be defaulted
      // by the database afterwards.
      expect(typeof created.id).toBe('string');
      expect(encryptMock).toHaveBeenCalledWith(created.id, CREDS);
      expect(created.credentialsEncrypted).toBe(`enc:${created.id}`);
      expect(created.vendorRootId).toBe('1000');
      expect(created.status).toBe('connected');
      expect(enqueueMock).toHaveBeenCalledWith(created.id);
      const payload = await res.json();
      expect(payload.data.hasCredentials).toBe(true);
      expect(JSON.stringify(payload)).not.toContain(CREDS.password);
    });

    it('keeps the Cove base URL and 30-minute sync defaults', async () => {
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      expect(dbState.inserted[0]).toMatchObject({
        baseUrl: 'https://api.backup.management/jsonapi', syncIntervalMinutes: 30,
      });
    });

    const dropsuiteBody = {
      provider: 'dropsuite', name: 'Example SaaS Backup', baseUrl: 'https://backup.dropsuite.com/api/',
      credentials: { resellerToken: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', authToken: 'synthetic-admin' },
    };

    it('uses the Dropsuite supplied base URL and 60-minute sync default', async () => {
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(dropsuiteBody),
      });
      expect(res.status).toBe(201);
      expect(dbState.inserted[0]).toMatchObject({
        provider: 'dropsuite', baseUrl: dropsuiteBody.baseUrl, syncIntervalMinutes: 60,
      });
    });

    it('creates an Axcient connection with the default base URL when none is posted', async () => {
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'axcient', name: 'Example Axcient', credentials: { apiKey: 'test-axcient-key-0000' } }),
      });
      expect(res.status).toBe(201);
      expect(dbState.inserted[0]).toMatchObject({
        provider: 'axcient', baseUrl: AXCIENT_DEFAULT_BASE_URL, syncIntervalMinutes: 30,
      });
      expect(JSON.stringify(await res.json())).not.toContain('test-axcient-key-0000');
    });

    it('preserves an explicit Dropsuite sync interval', async () => {
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...dropsuiteBody, syncIntervalMinutes: 120 }),
      });
      expect(res.status).toBe(201);
      expect(dbState.inserted[0]?.syncIntervalMinutes).toBe(120);
    });

    it.each([
      ['missing base URL', undefined],
      ['non-allowlisted host', 'https://untrusted.example/api/'],
    ])('rejects Dropsuite %s before calling the vendor or persisting credentials', async (_name, baseUrl) => {
      adapterState.onTest = vi.fn();
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...dropsuiteBody, baseUrl }),
      });
      expect(res.status).toBe(400);
      expect(adapterState.onTest).not.toHaveBeenCalled();
      expect(dbState.inserted).toHaveLength(0);
      expect(encryptMock).not.toHaveBeenCalled();
    });

    it('refuses with 422 and does NOT store anything when the vendor test fails', async () => {
      adapterState.test = { ok: false, error: 'Cove login was rejected', reauth: true };
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ success: false, reauth: true });
      expect(dbState.inserted).toHaveLength(0);
      expect(enqueueMock).not.toHaveBeenCalled();
    });

    it('rejects an unknown provider with 400 before any vendor call', async () => {
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, provider: 'veeam' }),
      });
      expect(res.status).toBe(400);
      expect(dbState.inserted).toHaveLength(0);
    });

    it('rejects a credential blob the adapter schema refuses', async () => {
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, credentials: { username: 'u' } }),
      });
      expect(res.status).toBe(400);
    });

    it('rejects a non-HTTPS baseUrl override', async () => {
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, baseUrl: 'http://api.backup.management/jsonapi' }),
      });
      expect(res.status).toBe(400);
    });

    it('is gated on the write permission and on MFA', async () => {
      gates.permission = true;
      let res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);

      gates.permission = false;
      gates.mfa = true;
      res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
    });

    it('refuses a partner caller with restricted org access', async () => {
      authState.partnerOrgAccess = 'selected';
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(dbState.inserted).toHaveLength(0);
    });

    it('maps a racing 23505 on the (partner, provider, name) unique index to 409', async () => {
      // Already has a live Cove login round-trip behind it by the time the
      // insert runs — the point of this test is that the duplicate name is
      // reported cleanly, not as an unhandled 500.
      dbState.connections = [connectionRow({ name: 'Fabrikam MSP Cove' })];
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: 'A connection named "Fabrikam MSP Cove" already exists for this provider.',
      });
      // Only the pre-existing seeded row — nothing new was stored.
      expect(dbState.inserted).toHaveLength(0);
      expect(enqueueMock).not.toHaveBeenCalled();
    });

    it('still creates the connection when the initial sync cannot be queued', async () => {
      enqueueMock.mockRejectedValue(new Error('redis down'));
      const res = await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(res.status).toBe(201);
      expect((await res.json()).syncWarning).toBeTruthy();
    });
  });

  describe('PATCH /backup/providers/connections/:id', () => {
    beforeEach(() => { dbState.connections = [connectionRow()]; });

    it('renames without touching the credential or calling the vendor', async () => {
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(res.status).toBe(200);
      expect(dbState.updated[0]).toMatchObject({ name: 'Renamed' });
      expect(dbState.updated[0]!.credentialsEncrypted).toBeUndefined();
      expect(encryptMock).not.toHaveBeenCalled();
    });

    it('re-tests and re-seals new credentials under the EXISTING row id, resetting status', async () => {
      dbState.connections = [connectionRow({ status: 'reauth_required', lastSyncError: 'dead' })];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credentials: CREDS }),
      });
      expect(res.status).toBe(200);
      expect(encryptMock).toHaveBeenCalledWith(CONNECTION_ID, CREDS);
      expect(dbState.updated[0]).toMatchObject({
        credentialsEncrypted: `enc:${CONNECTION_ID}`,
        status: 'connected',
        lastSyncError: null,
      });
    });

    it('refuses with 422 when the new credentials fail the vendor test, leaving the old ones in place', async () => {
      adapterState.test = { ok: false, error: 'rejected', reauth: true };
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credentials: CREDS }),
      });
      expect(res.status).toBe(422);
      expect(dbState.updated).toHaveLength(0);
    });

    // #8656 (same class as #8352): a credential that resolves to a different
    // vendor root would make the next sync delete every customer mapping of
    // the old root. Refuse it; the operator creates a new connection.
    const OTHER_ROOT = { ok: true, rootId: '2000', rootName: 'Other Console', customerCount: 1 };
    const patchCreds = () => app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credentials: CREDS }),
    });

    describe('Dropsuite customer continuity', () => {
      const newCredentials = { resellerToken: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', authToken: 'rotated-admin' };
      const rotate = () => app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credentials: newCredentials }),
      });
      beforeEach(() => {
        dbState.connections = [connectionRow({ provider: 'dropsuite', vendorRootId: 'old-token-hash' })];
        adapterState.test = { ok: true, rootId: 'dropsuite', rootName: 'Dropsuite reseller', customerCount: 1 };
      });

      it('rotates Dropsuite credentials when a stored customer overlaps despite a changed root ID', async () => {
        dbState.customers = [{ vendorCustomerId: 'customer-1' }, { vendorCustomerId: 'customer-2' }];
        adapterState.customers = [{ vendorCustomerId: 'customer-2' }, { vendorCustomerId: 'customer-3' }];
        expect((await rotate()).status).toBe(200);
        expect(dbState.updated[0]).toMatchObject({ vendorRootId: 'dropsuite', status: 'connected' });
        expect(dbState.locks).toBeGreaterThan(0);
        expect(dbState.capturedSelectWheres.some(condition => referencesColumn(condition, 'connection_id') && referencesColumn(condition, 'partner_id'))).toBe(true);
      });

      it('rejects a different Dropsuite account with 409 even when the constant root IDs match', async () => {
        dbState.connections[0]!.vendorRootId = 'dropsuite';
        dbState.customers = [{ vendorCustomerId: 'customer-1' }];
        adapterState.customers = [{ vendorCustomerId: 'customer-other' }];
        const response = await rotate();
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: 'VENDOR_ROOT_MISMATCH' });
        expect(dbState.updated).toHaveLength(0);
        expect(encryptMock).not.toHaveBeenCalled();
      });

      it('rotates Dropsuite credentials for an empty connection', async () => {
        expect((await rotate()).status).toBe(200);
        expect(dbState.updated[0]).toMatchObject({ vendorRootId: 'dropsuite' });
      });

      it('tests existing Dropsuite credentials using customer continuity for a legacy root hash', async () => {
        dbState.customers = [{ vendorCustomerId: 'customer-1' }];
        adapterState.customers = [{ vendorCustomerId: 'customer-1' }];
        const response = await app.request(`/backup/providers/connections/${CONNECTION_ID}/test`, { method: 'POST' });
        expect(response.status).toBe(200);
      });
    });

    it('credentials resolving to a DIFFERENT vendorRootId -> 409 VENDOR_ROOT_MISMATCH, nothing written, audited', async () => {
      adapterState.test = OTHER_ROOT;
      const res = await patchCreds();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'VENDOR_ROOT_MISMATCH', storedVendorRootId: '1000', newVendorRootId: '2000',
      });
      expect(dbState.updated).toHaveLength(0);
      expect(encryptMock).not.toHaveBeenCalled();
      expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'backup_provider.connection.update.rejected',
        resourceId: CONNECTION_ID,
        result: 'denied',
        details: expect.objectContaining({
          reason: 'vendor_root_mismatch', storedVendorRootId: '1000', newVendorRootId: '2000',
        }),
      }));
      expect(JSON.stringify(vi.mocked(writeRouteAudit).mock.calls)).not.toContain(CREDS.password);
    });

    it('credentials resolving to the SAME vendorRootId still rotate, re-checking the root under a row lock', async () => {
      const res = await patchCreds();
      expect(res.status).toBe(200);
      expect(dbState.updated).toHaveLength(1);
      expect(dbState.locks).toBeGreaterThan(0);
    });

    it('a stored connection with no vendorRootId yet may adopt the first resolved root', async () => {
      dbState.connections = [connectionRow({ vendorRootId: null })];
      expect((await patchCreds()).status).toBe(200);
      expect(dbState.updated[0]).toMatchObject({ vendorRootId: '1000' });
    });

    it('a concurrent PATCH that set a different root during the vendor call -> 409 under the row lock, nothing written', async () => {
      // Both PATCHes read a root-less row; the other one commits root 2000
      // while this one is waiting on the vendor. The pre-check passes (null),
      // so only the locked re-read inside the write transaction can catch it.
      dbState.connections = [connectionRow({ vendorRootId: null })];
      adapterState.onTest = () => { dbState.connections = [connectionRow({ vendorRootId: '2000' })]; };
      const res = await patchCreds();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'VENDOR_ROOT_MISMATCH', storedVendorRootId: '2000', newVendorRootId: '1000',
      });
      expect(dbState.updated).toHaveLength(0);
      expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'backup_provider.connection.update.rejected',
        result: 'denied',
        details: expect.objectContaining({
          reason: 'vendor_root_mismatch', storedVendorRootId: '2000', newVendorRootId: '1000',
        }),
      }));
    });

    it('a mismatched credential in a multi-field PATCH applies none of the other fields', async () => {
      adapterState.test = OTHER_ROOT;
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed', isActive: false, credentials: CREDS }),
      });
      expect(res.status).toBe(409);
      expect(dbState.updated).toHaveLength(0);
      expect(resolveAlertsMock).not.toHaveBeenCalled();
    });

    it('does not take the row lock for a PATCH that leaves the credential alone', async () => {
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(res.status).toBe(200);
      expect(dbState.locks).toBe(0);
    });

    it('rewrites the denormalized portal flag on the device rows IN THE SAME transaction', async () => {
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ showProviderNameInPortal: true }),
      });
      expect(res.status).toBe(200);
      // The portal reads the label off backup_provider_devices (it cannot read
      // the partner-axis connection table at all), so a flag left un-mirrored
      // silently keeps showing the generic label — or the vendor name after the
      // MSP turned it off.
      const mirrored = dbState.executed.join(' ');
      expect(mirrored).toContain('backup_provider_devices');
      expect(mirrored).toContain('portal_show_provider_name');
    });

    it('does not rewrite the device rows when the flag is not part of the patch', async () => {
      await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(dbState.executed).toHaveLength(0);
    });

    it('404s for a connection outside the caller partner', async () => {
      dbState.connections = [];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(res.status).toBe(404);
    });

    it('maps a racing 23505 on rename onto an existing name to 409', async () => {
      dbState.connections = [
        connectionRow(),
        connectionRow({ id: '44444444-4444-4444-8444-444444444444', name: 'Taken Name' }),
      ];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Taken Name' }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: 'A connection named "Taken Name" already exists for this provider.',
      });
    });

    it('rejects an empty patch rather than writing an empty UPDATE', async () => {
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
      });
      expect(res.status).toBe(400);
    });

    it("resolves the connection's open provider alerts when it is deactivated", async () => {
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ isActive: false }),
      });
      expect(res.status).toBe(200);
      expect(resolveAlertsMock).toHaveBeenCalledWith(CONNECTION_ID);
    });

    it('does NOT resolve provider alerts on an unrelated PATCH', async () => {
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(res.status).toBe(200);
      expect(resolveAlertsMock).not.toHaveBeenCalled();
    });

    it('does NOT resolve provider alerts when re-activating', async () => {
      dbState.connections = [connectionRow({ isActive: false })];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ isActive: true }),
      });
      expect(res.status).toBe(200);
      expect(resolveAlertsMock).not.toHaveBeenCalled();
    });
  });

  describe('POST /backup/providers/connections/:id/test', () => {
    beforeEach(() => { dbState.connections = [connectionRow()]; });

    it('returns the PSA testResult shape on success', async () => {
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/test`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        success: true, rootName: 'Fabrikam MSP', customerCount: 3,
      });
    });

    it('answers HTTP 200 with success:false on a vendor failure, and persists reauth_required', async () => {
      adapterState.test = { ok: false, error: 'Cove login was rejected', reauth: true };
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/test`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: false, error: expect.stringContaining('rejected') });
      expect(dbState.updated[0]).toMatchObject({ status: 'reauth_required' });
    });

    it('does NOT flip the connection to reauth_required on a transient failure', async () => {
      adapterState.test = { ok: false, error: 'HTTP 503', reauth: false };
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/test`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect(dbState.updated[0]?.status).not.toBe('reauth_required');
    });

    // D9: the test route must never write `lastSyncError`/`lastSyncStatus` —
    // those columns describe the most recent SYNC, not a one-off credential
    // test. Writing the test's error there is what made the connection card
    // show a stale "Active" badge with a "Last sync failed" line carrying the
    // TEST error while `last_sync_status` was still `success`.
    it('does not write lastSyncError on a reauth-triggering test failure', async () => {
      adapterState.test = { ok: false, error: 'Cove login was rejected', reauth: true };
      await app.request(`/backup/providers/connections/${CONNECTION_ID}/test`, { method: 'POST' });
      expect(dbState.updated[0]).not.toHaveProperty('lastSyncError');
      expect(dbState.updated[0]).not.toHaveProperty('lastSyncStatus');
    });

    it('does not write lastSyncError on a transient test failure', async () => {
      adapterState.test = { ok: false, error: 'HTTP 503', reauth: false };
      await app.request(`/backup/providers/connections/${CONNECTION_ID}/test`, { method: 'POST' });
      expect(dbState.updated.some((v) => 'lastSyncError' in v)).toBe(false);
    });

    it('does not write lastSyncError on a successful test', async () => {
      await app.request(`/backup/providers/connections/${CONNECTION_ID}/test`, { method: 'POST' });
      expect(dbState.updated[0]).not.toHaveProperty('lastSyncError');
    });

    it('a test that resolves a DIFFERENT vendorRootId -> 409 and does not overwrite the stored root', async () => {
      adapterState.test = { ok: true, rootId: '2000', rootName: 'Other Console', customerCount: 1 };
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/test`, { method: 'POST' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'VENDOR_ROOT_MISMATCH', storedVendorRootId: '1000', newVendorRootId: '2000',
      });
      expect(dbState.updated).toHaveLength(0);
      expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'backup_provider.connection.test.rejected',
        result: 'denied',
        details: expect.objectContaining({
          reason: 'vendor_root_mismatch', storedVendorRootId: '1000', newVendorRootId: '2000',
        }),
      }));
    });

    it('a concurrent root change during the vendor call -> 409 under the row lock, nothing written', async () => {
      dbState.connections = [connectionRow({ vendorRootId: null })];
      adapterState.onTest = () => { dbState.connections = [connectionRow({ vendorRootId: '2000' })]; };
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/test`, { method: 'POST' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'VENDOR_ROOT_MISMATCH', storedVendorRootId: '2000' });
      expect(dbState.updated).toHaveLength(0);
      const audits = vi.mocked(writeRouteAudit).mock.calls.map((call) => call[1]);
      expect(audits).toEqual([expect.objectContaining({
        action: 'backup_provider.connection.test.rejected',
        result: 'denied',
        details: expect.objectContaining({
          reason: 'vendor_root_mismatch', storedVendorRootId: '2000', newVendorRootId: '1000',
        }),
      })]);
    });

    it('a failed locked re-read keeps the best-effort contract: test result returned, nothing written', async () => {
      dbState.lockError = new Error('lock timeout');
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/test`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect(dbState.updated).toHaveLength(0);
    });

    it('a stored connection with no vendorRootId yet adopts the root on a successful test', async () => {
      dbState.connections = [connectionRow({ vendorRootId: null })];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/test`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect(dbState.updated[0]).toMatchObject({ status: 'connected', vendorRootId: '1000' });
      expect(dbState.locks).toBeGreaterThan(0);
    });
  });

  describe('POST /backup/providers/connections/:id/sync', () => {
    beforeEach(() => { dbState.connections = [connectionRow()]; });

    it('enqueues outside the ambient DB context and echoes the job id', async () => {
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/sync`, { method: 'POST' });
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ syncJobId: 'job-1' });
      expect(enqueueMock).toHaveBeenCalledWith(CONNECTION_ID);
      const { runOutsideDbContext } = await import('../../db');
      expect(runOutsideDbContext).toHaveBeenCalled();
    });

    it('refuses to sync an inactive connection', async () => {
      dbState.connections = [connectionRow({ isActive: false })];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/sync`, { method: 'POST' });
      expect(res.status).toBe(409);
      expect(enqueueMock).not.toHaveBeenCalled();
    });

    it('DOES allow a reauth_required connection to be retried after a credential PATCH', async () => {
      // "Sync now" is the only way a reauth_required connection is retried, and
      // the credential PATCH is what resets its status — so the route must not
      // refuse on status alone.
      dbState.connections = [connectionRow({ status: 'reauth_required' })];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}/sync`, { method: 'POST' });
      expect(res.status).toBe(202);
    });
  });

  describe('DELETE /backup/providers/connections/:id', () => {
    beforeEach(() => { dbState.connections = [connectionRow()]; });

    it('resolves the open provider alerts BEFORE deleting', async () => {
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(resolveAlertsMock).toHaveBeenCalledWith(CONNECTION_ID);
      expect(resolveAlertsMock.mock.invocationCallOrder[0]!).toBeLessThan(
        vi.mocked((await import('../../db')).db.delete).mock.invocationCallOrder[0]!,
      );
      expect(dbState.deleted).toBe(1);
    });

    it('404s for a connection outside the caller partner and deletes nothing', async () => {
      dbState.connections = [];
      const res = await app.request(`/backup/providers/connections/${CONNECTION_ID}`, { method: 'DELETE' });
      expect(res.status).toBe(404);
      expect(dbState.deleted).toBe(0);
      expect(resolveAlertsMock).not.toHaveBeenCalled();
    });
  });

  // Defense-in-depth, not the live backstop (RLS is): this mock's `.where()`
  // ignores the condition it's given and returns every seeded row regardless,
  // so a query that dropped its `eq(...partnerId...)` clause would still pass
  // every other test in this file. These assert the built condition actually
  // references the partner column.
  describe('tenant scoping (defense-in-depth on the mocked condition)', () => {
    beforeEach(() => { dbState.connections = [connectionRow()]; });

    it('GET /connections scopes the list select to the caller partner', async () => {
      await app.request('/backup/providers/connections');
      expect(dbState.capturedSelectWheres).toHaveLength(1);
      expect(referencesColumn(dbState.capturedSelectWheres[0], 'partner_id')).toBe(true);
    });

    it('POST /connections scopes the post-insert loadConnection select to the caller partner', async () => {
      dbState.connections = [];
      await app.request('/backup/providers/connections', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'cove', name: 'Fabrikam MSP Cove', credentials: CREDS }),
      });
      expect(dbState.capturedSelectWheres.length).toBeGreaterThan(0);
      expect(dbState.capturedSelectWheres.some((c) => referencesColumn(c, 'partner_id'))).toBe(true);
    });

    it('PATCH /connections/:id scopes both the pre-check select and the update to the caller partner', async () => {
      await app.request(`/backup/providers/connections/${CONNECTION_ID}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(dbState.capturedSelectWheres.some((c) => referencesColumn(c, 'partner_id'))).toBe(true);
      expect(dbState.capturedUpdateWheres.some((c) => referencesColumn(c, 'partner_id'))).toBe(true);
    });

    it('DELETE /connections/:id scopes both the pre-check select and the delete to the caller partner', async () => {
      await app.request(`/backup/providers/connections/${CONNECTION_ID}`, { method: 'DELETE' });
      expect(dbState.capturedSelectWheres.some((c) => referencesColumn(c, 'partner_id'))).toBe(true);
      expect(dbState.capturedDeleteWheres.some((c) => referencesColumn(c, 'partner_id'))).toBe(true);
    });
  });
});
