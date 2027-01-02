import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ERROR_CODES, NETWORK_ASSET_TYPES, networkAssetListQuerySchema } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

const state = vi.hoisted(() => ({
  /** Every statement, rendered, in order; `reachability` stands for the loader's reads. */
  statements: [] as Array<{ sql: string; params: unknown[] }>,
  reachabilityIds: [] as string[][],
  reachability: new Map<string, unknown>(),
  answers: [] as Array<Array<Record<string, unknown>>>,
  timeoutAt: null as number | null,
  reads: 0,
}));

vi.mock('../assetReachabilityLoader', () => ({
  loadReachability: vi.fn(async (ids: string[]) => {
    state.reachabilityIds.push(ids);
    return state.reachability;
  }),
}));

vi.mock('../filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../filterEngine')>();
  return {
    ...actual,
    withFilterStatementTimeout: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
      if (state.timeoutAt === state.reads++) throw new actual.FilterQueryTimeoutError();
      return work({
        execute: async (query: SQL) => {
          const rendered = new PgDialect().sqlToQuery(query);
          if (rendered.sql.includes("set_config('jit'")) return [];
          state.statements.push(rendered);
          return state.answers.shift() ?? [];
        },
      });
    }),
  };
});

import { discoveredAssetTypeEnum } from '../../db/schema';
import type { NetworkAssetScope } from '../networkAssetScope';
import { runNetworkAssetList } from './run';

const ORG = '11111111-1111-4111-8111-111111111111';
const FIRST = 'aaaaaaaa-0000-4000-8000-000000000002';
const SECOND = 'aaaaaaaa-0000-4000-8000-000000000001';
const scope = (over: Partial<NetworkAssetScope> = {}): NetworkAssetScope => ({
  orgCondition: (column) => eq(column, ORG), orgId: null, siteId: null, allowedSiteIds: undefined, ...over,
});
const query = (over: Record<string, string> = {}) => networkAssetListQuerySchema.parse(over);
const row = (id: string) => ({
  id, name: id, org_id: ORG, org_name: 'A', site_id: ORG, site_name: 'HQ', ip_address: null, manufacturer: null,
  model: '1.3.6.1.4.1.9', label: null, hostname: null, mac_address: null, asset_type: 'switch', approval_status: 'pending',
  linked_device_id: null, linked_device_name: null, profile_id: null, profile_name: null, tags: null, open_ports: null,
  first_seen_at: '2026-12-01 10:00:00', last_seen_at: null, monitoring: 'none', collection: 'not_configured',
  has_snmp: false, snmp_version: null, snmp_interval: null, snmp_last_polled: null, snmp_active: null,
  checks_total: 0, checks_active: 0,
});

describe('runNetworkAssetList', () => {
  beforeEach(() => {
    Object.assign(state, { statements: [], reachabilityIds: [], reachability: new Map(), answers: [], timeoutAt: null, reads: 0 });
  });

  it('finds the page first and asks for the fields and the reachability of its ids only', async () => {
    state.answers = [[{ id: FIRST }, { id: SECOND }], [row(SECOND), row(FIRST)], [{ total: '7' }]];
    const answer = await runNetworkAssetList({ scope: scope(), query: query({ page: '2', limit: '25' }) });

    expect(answer).toMatchObject({ page: 2, limit: 25, total: 7 });
    expect(answer.data.map((r) => r.id)).toEqual([FIRST, SECOND]);
    const [page, fields] = state.statements;
    expect(page!.params.slice(-2)).toEqual([25, 25]);
    expect(page!.sql).not.toMatch(/snmp_devices|network_monitors|"organizations"|"devices"|discovery_profiles/);
    expect(fields!.params).toEqual(expect.arrayContaining([FIRST, SECOND]));
    expect(state.reachabilityIds).toEqual([[FIRST, SECOND]]);
  });

  it('puts the scope condition into the page, the fields and the total', async () => {
    state.answers = [[{ id: FIRST }], [row(FIRST)], [{ total: 1 }]];
    await runNetworkAssetList({ scope: scope({ allowedSiteIds: [SECOND] }), query: query({ monitored: 'true' }) });
    expect(state.statements).toHaveLength(3);
    for (const { sql } of state.statements) {
      expect(sql).toMatch(/"discovered_assets"\."org_id" = \$/);
      expect(sql).toMatch(/"discovered_assets"\."site_id" (=|in) /);
    }
  });

  it('never shows an SNMP object id as a model', async () => {
    state.answers = [[{ id: FIRST }], [row(FIRST)], [{ total: 1 }]];
    const answer = await runNetworkAssetList({ scope: scope(), query: query() });
    expect(answer.data[0]!.model).toBeNull();
  });

  it('gives the reachability of the contract, not what the loader knows beyond it', async () => {
    const shown = { state: 'responding', source: 'scan', observedAt: '2026-12-02T08:00:00.000Z', lastKnown: null };
    state.reachability.set(FIRST, { ...shown, detail: { scan: { state: 'seen', observedAt: null, source: 'scan' } } });
    state.answers = [[{ id: FIRST }], [row(FIRST)], [{ total: 1 }]];
    const answer = await runNetworkAssetList({ scope: scope(), query: query() });
    expect(answer.data[0]!.facts!.reachability).toEqual(shown);
  });

  it('leaves out an asset that is gone when its fields are read', async () => {
    state.answers = [[{ id: FIRST }, { id: SECOND }], [row(SECOND)], [{ total: 1 }]];
    const answer = await runNetworkAssetList({ scope: scope(), query: query() });
    expect(answer.data.map((r) => r.id)).toEqual([SECOND]);
  });

  it('reads neither fields nor reachability for an empty page', async () => {
    state.answers = [[], [{ total: 3 }]];
    expect(await runNetworkAssetList({ scope: scope(), query: query({ page: '9' }) })).toEqual({ data: [], page: 9, limit: 50, total: 3 });
    expect(state.reachabilityIds).toEqual([]);
    expect(state.statements).toHaveLength(2);
  });

  it('makes no count statement with includeTotal=false', async () => {
    state.answers = [[{ id: FIRST }], [row(FIRST)]];
    expect((await runNetworkAssetList({ scope: scope(), query: query({ includeTotal: 'false' }) })).total).toBeNull();
    expect(state.statements.some(({ sql }) => /count\(/i.test(sql) && !sql.includes('ORDER BY'))).toBe(false);
    expect(state.statements).toHaveLength(2);
  });

  it.each([
    ['organization', '"organizations"'], ['site', '"sites"'], ['linkedDevice', '"devices"'], ['profile', '"discovery_profiles"'],
    ['collection', '"snmp_devices"'], ['checks', '"network_monitors"'],
  ])('counts without what only the order by %s reads', async (sortBy, table) => {
    state.answers = [[], [{ total: 3 }]];
    await runNetworkAssetList({ scope: scope(), query: query({ sortBy }) });
    const [page, count] = state.statements;
    expect(page!.sql).toContain(table);
    expect(count!.sql).toContain('count(*) AS total FROM "discovered_assets"');
    expect(count!.sql).not.toContain('JOIN');
  });

  it('counts with what monitored reads', async () => {
    state.answers = [[], [{ total: 3 }]];
    await runNetworkAssetList({ scope: scope(), query: query({ sortBy: 'organization', monitored: 'true' }) });
    const count = state.statements[1]!.sql;
    expect(count).toContain('"snmp_devices"');
    expect(count).toContain('"network_monitors"');
    expect(count).not.toContain('"organizations"');
  });

  it('reads nothing for a caller without a site', async () => {
    expect(await runNetworkAssetList({ scope: scope({ allowedSiteIds: [] }), query: query() }))
      .toEqual({ data: [], page: 1, limit: 50, total: 0 });
    expect(state.reads).toBe(0);
  });

  it.each([
    ['sort', { sortBy: 'supplies' }, '"supplies"'],
    ['sort named like a property of every object', { sortBy: 'constructor' }, '"constructor"'],
    ['filter', { filter: JSON.stringify({ operator: 'AND', conditions: [{ field: 'colour', operator: 'equals', value: 'x' }] }) }, '"colour"'],
  ])('refuses an unknown %s before any read, also for a caller without a site', async (_name, over, named) => {
    for (const allowedSiteIds of [undefined, []]) {
      await expect(runNetworkAssetList({ scope: scope({ allowedSiteIds }), query: query(over) })).rejects.toMatchObject({
        status: 400, errorCode: ERROR_CODES.INVALID_LIST_QUERY, message: expect.stringContaining(named),
      });
    }
    expect(state.reads).toBe(0);
  });

  it.each([0, 1, 2, 3])('answers no part of a page when read %i runs too long', async (timeoutAt) => {
    state.timeoutAt = timeoutAt;
    state.answers = [[{ id: FIRST }], [row(FIRST)], [{ total: 1 }]];
    await expect(runNetworkAssetList({ scope: scope(), query: query() })).rejects.toMatchObject({
      status: 503, errorCode: ERROR_CODES.LIST_QUERY_TIMEOUT,
    });
  });

  it('NETWORK_ASSET_TYPES has the values of the database enum in its order', () => {
    expect([...NETWORK_ASSET_TYPES]).toEqual([...discoveredAssetTypeEnum.enumValues]);
  });
});
