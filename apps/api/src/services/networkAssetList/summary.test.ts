import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ERROR_CODES } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

const state = vi.hoisted(() => ({
  statements: [] as Array<{ sql: string; params: unknown[] }>,
  answers: [] as Array<Array<Record<string, unknown>>>,
  timeoutAt: null as number | null,
  reads: 0,
  running: 0,
}));

vi.mock('../filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../filterEngine')>();
  return {
    ...actual,
    withFilterStatementTimeout: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
      if (state.timeoutAt === state.reads++) throw new actual.FilterQueryTimeoutError();
      expect(++state.running, 'one read at a time').toBe(1);
      try {
        return await work({
          execute: async (query: SQL) => {
            const rendered = new PgDialect().sqlToQuery(query);
            if (rendered.sql.includes("set_config('jit'")) return [];
            state.statements.push(rendered);
            return state.answers.shift() ?? [];
          },
        });
      } finally {
        state.running--;
      }
    }),
  };
});

import type { NetworkAssetScope } from '../networkAssetScope';
import { runNetworkAssetSummary } from './summary';

const ORG = '11111111-1111-4111-8111-111111111111';
const SITE = 'aaaaaaaa-0000-4000-8000-000000000001';
const PROFILE = 'cccccccc-0000-4000-8000-000000000001';
const scope = (over: Partial<NetworkAssetScope> = {}): NetworkAssetScope => ({
  orgCondition: (column) => eq(column, ORG), orgId: null, siteId: null, allowedSiteIds: undefined, ...over,
});
const EMPTY = {
  total: 0, approval: { pending: 0, approved: 0, dismissed: 0 }, pendingByType: [],
  monitoring: { configured: 0, active: 0, paused: 0, attention: 0 }, sites: [], profiles: [], networks: [],
};
const kind = (approval: string, type: string, monitoring: string, collection: string, count: string) =>
  ({ approval, type, monitoring, collection, count });

describe('runNetworkAssetSummary', () => {
  beforeEach(() => {
    Object.assign(state, { statements: [], answers: [], timeoutAt: null, reads: 0, running: 0 });
  });

  it('adds the kinds of assets up to the numbers', async () => {
    state.answers = [[
      kind('pending', 'unknown', 'none', 'not_configured', '4'),
      kind('pending', 'printer', 'active', 'failing', '2'),
      kind('pending', 'printer', 'paused', 'paused', '1'),
      kind('approved', 'printer', 'active', 'collecting', '8'),
      kind('approved', 'switch', 'active', 'partial', '16'),
      kind('dismissed', 'nas', 'active', 'no_agent', '32'),
      kind('dismissed', 'nas', 'active', 'no_template', '64'),
      kind('dismissed', 'nas', 'active', 'never_polled', '128'),
    ]];
    expect(await runNetworkAssetSummary({ scope: scope(), profileId: null })).toEqual({
      ...EMPTY,
      total: 255,
      approval: { pending: 7, approved: 24, dismissed: 224 },
      // In the order of the types, and only those that wait.
      pendingByType: [{ type: 'printer', count: 3 }, { type: 'unknown', count: 4 }],
      monitoring: { configured: 251, active: 250, paused: 1, attention: 114 },
    });
  });

  it('makes four statements, one after another, each with the scope condition', async () => {
    await runNetworkAssetSummary({ scope: scope({ siteId: SITE, allowedSiteIds: [SITE] }), profileId: PROFILE });
    expect(state.statements).toHaveLength(4);
    for (const { sql } of state.statements) {
      expect(sql).toMatch(/"discovered_assets"\."org_id" = \$/);
      expect(sql).toMatch(/"discovered_assets"\."site_id" (=|in) /);
    }
    // The profile narrows the networks only.
    expect(state.statements.map(({ params }) => params.includes(PROFILE))).toEqual([false, false, false, true]);
  });

  it('reads nothing for a caller without a site', async () => {
    expect(await runNetworkAssetSummary({ scope: scope({ allowedSiteIds: [] }), profileId: null })).toEqual(EMPTY);
    expect(state.reads).toBe(0);
  });

  it.each([0, 1, 2, 3])('answers no part of the numbers when read %i runs too long', async (timeoutAt) => {
    state.timeoutAt = timeoutAt;
    state.answers = [[kind('pending', 'nas', 'none', 'not_configured', '1')]];
    await expect(runNetworkAssetSummary({ scope: scope(), profileId: null })).rejects.toMatchObject({
      status: 503, errorCode: ERROR_CODES.LIST_QUERY_TIMEOUT,
    });
    expect(state.reads).toBe(timeoutAt + 1);
  });
});
