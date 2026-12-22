/**
 * #14512 — `GET /monitors?siteId=`: the refusals and the WHERE clause, rendered
 * from the real schema. The rows themselves are proven in
 * networkMonitoringSiteFilter.integration.test.ts.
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

vi.mock('../db', () => ({ db: { select: vi.fn((fields?: Record<string, unknown>) => chain(fields)) } }));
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
vi.mock('../services/redis', () => ({ isRedisAvailable: vi.fn(() => true) }));
vi.mock('../services/agentRouting', () => ({
  isOnline: vi.fn(async () => true), otherSocketOwnersKnown: vi.fn(() => false), sendIfConnected: vi.fn(async () => 'delivered'),
}));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../jobs/monitorWorker', () => ({ enqueueMonitorCheck: vi.fn() }));

import { monitorRoutes } from './monitors';

/** A read answers with the rows set for its table (`count` for a count) and records its WHERE. */
function chain(fields?: Record<string, unknown>) {
  let table = '';
  let where: SQL | undefined;
  const self: Record<string, unknown> = {
    from: (t: PgTable) => { table = getTableName(t); return self; },
    where: (w: SQL) => { where = w; return self; },
    orderBy: () => self,
    limit: () => self,
    then: (ok: (rows: unknown[]) => unknown, fail: (e: unknown) => unknown) => {
      state.reads.push({ table, where });
      return Promise.resolve(state.rows[fields && 'count' in fields ? 'count' : table] ?? []).then(ok, fail);
    },
    getSQL: () => sql`select from ${sql.identifier(table)} where ${where}`,
  };
  return self;
}

const dialect = new PgDialect();
const readsOf = (table: string) => state.reads.filter((r) => r.table === table).map((r) => dialect.sqlToQuery(r.where as SQL));

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const PARTNER = '99999999-9999-4999-8999-999999999999';
const SITE = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER_SITE = 'bbbbbbbb-0000-4000-8000-000000000002';
const ASSET = 'cccccccc-0000-4000-8000-000000000003';

const app = new Hono().route('/monitors', monitorRoutes);
const get = (query: string) => app.request(`/monitors${query}`);

beforeEach(() => {
  state.reads = [];
  state.rows = { sites: [{ id: SITE, orgId: ORG }], network_monitors: [], count: [{ count: 0 }] };
  state.auth = {
    scope: 'organization', orgId: ORG, partnerId: null, accessibleOrgIds: [ORG],
    canAccessOrg: (id: string) => id === ORG,
  };
  state.permissions = undefined;
});

describe('GET /monitors?siteId= (#14512)', () => {
  it.each([[[OTHER_SITE]], [[]]])('403 before any read when the site allowlist is %j, also beside an assetId', async (allowed) => {
    state.permissions = { allowedSiteIds: allowed };
    for (const query of [`?siteId=${SITE}`, `?siteId=${SITE}&assetId=${ASSET}`]) {
      const res = await get(query);
      expect(res.status, query).toBe(403);
      expect(await res.json()).toEqual({ error: 'Access to this site denied' });
    }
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

  it('404 when the request names another organization, by orgId or by the asset', async () => {
    state.auth = { ...state.auth, scope: 'partner', orgId: null, partnerId: PARTNER, accessibleOrgIds: [ORG, OTHER_ORG], canAccessOrg: () => true };
    expect((await get(`?orgId=${OTHER_ORG}&siteId=${SITE}`)).status).toBe(404);
    state.rows.discovered_assets = [{ orgId: OTHER_ORG, siteId: OTHER_SITE }];
    expect((await get(`?assetId=${ASSET}&siteId=${SITE}`)).status).toBe(404);
    expect(readsOf('network_monitors')).toEqual([]);
  });

  it('400 for a siteId that is not a uuid', async () => {
    expect((await get('?siteId=nope')).status).toBe(400);
    expect(state.reads).toEqual([]);
  });

  it('a partner caller without orgId reads under the organization of the site, by both site rules, in the list and the count', async () => {
    state.auth = { ...state.auth, scope: 'partner', orgId: null, partnerId: PARTNER, accessibleOrgIds: [ORG, OTHER_ORG], canAccessOrg: () => true };
    state.rows.count = [{ count: 3 }];
    const res = await get(`?siteId=${SITE}`);
    expect(res.status).toBe(200);
    expect((await res.json()).total).toBe(3);

    const reads = readsOf('network_monitors');
    expect(reads).toHaveLength(2);
    expect(reads[1]).toEqual(reads[0]);
    const { sql: text, params } = reads[0]!;
    // Own site column first; the asset's site only when the check has none; organization pinned outside both.
    expect(text).toMatch(/"network_monitors"\."org_id" = \$\d+ and \("network_monitors"\."site_id" = \$\d+ or \("network_monitors"\."site_id" is null and "network_monitors"\."asset_id" in \(select from "discovered_assets" where \("discovered_assets"\."org_id" = \$\d+ and "discovered_assets"\."site_id" = \$\d+\)\)\)\)/);
    expect(params.slice(-4)).toEqual([ORG, SITE, ORG, SITE]);
  });

  it('without siteId: no site read, no site condition, partner-wide checks kept', async () => {
    state.auth = { ...state.auth, scope: 'partner', orgId: null, partnerId: PARTNER, accessibleOrgIds: [ORG] };
    expect((await get('')).status).toBe(200);
    expect(state.reads.map((r) => r.table)).toEqual(['network_monitors', 'network_monitors']);
    const { sql: text, params } = readsOf('network_monitors')[0]!;
    expect(text).not.toContain('site_id');
    expect(params).toEqual([ORG, PARTNER]);
  });
});
