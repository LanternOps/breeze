/**
 * #14512 — `GET /monitoring/assets?siteId=`: the refusals and the WHERE clauses.
 * The real schema is used, so each clause is asserted as rendered SQL; the rows
 * themselves are proven in networkMonitoringSiteFilter.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { getTableName, sql, type SQL } from 'drizzle-orm';
import { PgDialect, type PgTable } from 'drizzle-orm/pg-core';

const state = vi.hoisted(() => ({
  reads: [] as Array<{ table: string; where: unknown }>,
  rows: {} as Record<string, unknown[]>,
  auth: {} as Record<string, unknown>,
  permissions: undefined as { allowedSiteIds?: string[] } | undefined,
}));

vi.mock('../db', () => ({
  db: { select: vi.fn(() => chain()) },
  withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../middleware/auth', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', state.auth);
    if (state.permissions) c.set('permissions', state.permissions);
    return next();
  },
  requireScope: () => async (_c: any, next: any) => next(),
  requirePermission: () => async (_c: any, next: any) => next(),
  requireMfa: () => async (_c: any, next: any) => next(),
  withAuthDbAccessContext: async (_auth: unknown, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('../services/assetReachabilityLoader', () => ({ loadReachability: vi.fn(async () => new Map()) }));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/redis', () => ({ isRedisAvailable: vi.fn(() => true) }));
vi.mock('../jobs/snmpWorker', () => ({ enqueueSnmpPoll: vi.fn() }));
vi.mock('../services/monitoringActiveWatches', () => ({
  watchKey: vi.fn(), loadActiveWatchKeys: vi.fn(), filterToActiveWatches: vi.fn(),
}));

import { monitoringRoutes } from './monitoring';

/** A read answers with the rows set for its table and records its WHERE. */
function chain() {
  let table = '';
  let where: SQL | undefined;
  const self: Record<string, unknown> = {
    from: (t: PgTable) => { table = getTableName(t); return self; },
    where: (w: SQL) => { where = w; return self; },
    orderBy: () => self,
    groupBy: () => self,
    limit: () => self,
    then: (ok: (rows: unknown[]) => unknown, fail: (e: unknown) => unknown) => {
      state.reads.push({ table, where });
      return Promise.resolve(state.rows[table] ?? []).then(ok, fail);
    },
    getSQL: () => sql`select from ${sql.identifier(table)} where ${where}`,
  };
  return self;
}

const dialect = new PgDialect();
const render = (where: unknown) => dialect.sqlToQuery(where as SQL);
const readsOf = (table: string) => state.reads.filter((r) => r.table === table).map((r) => render(r.where));

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const SITE = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER_SITE = 'bbbbbbbb-0000-4000-8000-000000000002';
const ASSET = 'cccccccc-0000-4000-8000-000000000003';

const asset = {
  id: ASSET, orgId: ORG, siteId: SITE, hostname: 'sw', label: null, ipAddress: '10.0.0.1', assetType: 'switch',
  approvalStatus: 'approved', isOnline: true, lastSeenAt: null, createdAt: new Date(0), updatedAt: new Date(0),
};

const app = new Hono().route('/monitoring', monitoringRoutes);
const get = (query: string) => app.request(`/monitoring/assets${query}`);

beforeEach(() => {
  state.reads = [];
  state.rows = {
    sites: [{ id: SITE, orgId: ORG }],
    discovered_assets: [asset],
    network_monitors: [{ assetId: ASSET, totalCount: 2, activeCount: 1 }],
  };
  state.auth = {
    scope: 'organization', orgId: ORG, partnerId: null, accessibleOrgIds: [ORG],
    canAccessOrg: (id: string) => id === ORG,
  };
  state.permissions = undefined;
});

describe('GET /monitoring/assets?siteId= (#14512)', () => {
  it.each([[[OTHER_SITE]], [[]]])('403 before any read when the site allowlist is %j', async (allowed) => {
    state.permissions = { allowedSiteIds: allowed };
    const res = await get(`?siteId=${SITE}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access to this site denied' });
    expect(state.reads).toEqual([]);
  });

  it('403 before any read when only the auth context carries the allowlist', async () => {
    state.auth.canAccessSite = () => false;
    expect((await get(`?siteId=${SITE}`)).status).toBe(403);
    expect(state.reads).toEqual([]);
  });

  it.each([
    ['does not exist', []],
    ['is in an organization the caller cannot access', [{ id: SITE, orgId: OTHER_ORG }]],
  ])('404 and no list read when the site %s', async (_name, rows) => {
    state.rows.sites = rows;
    const res = await get(`?siteId=${SITE}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Site not found' });
    expect(state.reads.map((r) => r.table)).toEqual(['sites']);
  });

  it('404 when orgId names an accessible organization that does not own the site', async () => {
    state.auth = { ...state.auth, scope: 'partner', orgId: null, accessibleOrgIds: [ORG, OTHER_ORG], canAccessOrg: () => true };
    expect((await get(`?orgId=${OTHER_ORG}&siteId=${SITE}`)).status).toBe(404);
  });

  it('403 when orgId names an organization the caller cannot access', async () => {
    expect((await get(`?orgId=${OTHER_ORG}&siteId=${SITE}`)).status).toBe(403);
    expect(state.reads).toEqual([]);
  });

  it('400 for a siteId that is not a uuid', async () => {
    expect((await get('?siteId=nope')).status).toBe(400);
    expect(state.reads).toEqual([]);
  });

  it.each(['partner', 'system'])('a %s caller without orgId reads under the organization of the site', async (scope) => {
    state.auth = { ...state.auth, scope, orgId: null, accessibleOrgIds: [ORG, OTHER_ORG], canAccessOrg: () => true };
    expect((await get(`?siteId=${SITE}`)).status).toBe(200);
    expect(readsOf('snmp_devices')[0]!.params).toEqual([ORG, ASSET]);
  });

  it.each(['', '&includeUnconfigured=true'])('narrows the assets, the SNMP rows and the check counts to the site (%s)', async (extra) => {
    const res = await get(`?siteId=${SITE}${extra}`);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject([{ id: ASSET, siteId: SITE, network: { totalCount: 2, activeCount: 1 } }]);
    // Which assets are at the site now, then the list itself.
    for (const read of readsOf('discovered_assets')) {
      expect(read.sql).toContain('"discovered_assets"."site_id" in');
      expect(read.params).toContain(SITE);
    }
    expect(readsOf('discovered_assets')).toHaveLength(2);
    expect(readsOf('snmp_devices')[0]).toMatchObject({ sql: expect.stringContaining('"snmp_devices"."asset_id" in'), params: [ORG, ASSET] });
    expect(readsOf('network_monitors')[0]).toMatchObject({ sql: expect.stringContaining('"network_monitors"."asset_id" in'), params: [ORG, ASSET] });
  });

  it('a caller limited to two sites who names one gets that one only', async () => {
    state.permissions = { allowedSiteIds: [SITE, OTHER_SITE] };
    expect((await get(`?siteId=${SITE}`)).status).toBe(200);
    for (const read of readsOf('discovered_assets')) expect(read.params).not.toContain(OTHER_SITE);
  });

  it('without siteId: no site read and no site condition', async () => {
    expect((await get('?includeUnconfigured=true')).status).toBe(200);
    expect(state.reads.map((r) => r.table)).toEqual(['snmp_devices', 'network_monitors', 'discovered_assets']);
    expect(readsOf('discovered_assets')[0]!.sql).not.toContain('site_id');
    expect(readsOf('network_monitors')[0]!.params).toEqual([ORG]);
  });
});
