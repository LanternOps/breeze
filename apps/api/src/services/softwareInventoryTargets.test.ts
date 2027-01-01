import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { SOFTWARE_TITLE_BULK_MAX } from '@breeze/shared';

vi.mock('../db', () => ({
  db: { execute: vi.fn(), select: vi.fn() },
}));

import { db } from '../db';
import { resolveSoftwareTitleTargets } from './softwareInventoryTargets';

const ORG = '11111111-1111-1111-1111-111111111111';
const OTHER_ORG = '33333333-3333-3333-3333-333333333333';

function authFor(orgIds: string[]) {
  return {
    scope: 'partner',
    partnerId: 'p-1',
    orgId: null,
    accessibleOrgIds: orgIds,
    canAccessOrg: (id: string) => orgIds.includes(id),
    orgCondition: () => undefined,
  } as any;
}

const dialect = new PgDialect();
function lastStatement(): { sql: string; params: unknown[] } {
  const calls = vi.mocked(db.execute).mock.calls;
  const query = calls[calls.length - 1]![0] as unknown as SQL;
  return dialect.sqlToQuery(query);
}

/** The statement's rows: one 'count' row per skip reason (null = eligible), then up to cap + 1 'key' rows. */
function answer(counts: Array<[string | null, number]>, keys: Array<{ name: string; vendor: string | null }>) {
  vi.mocked(db.execute).mockResolvedValueOnce([
    ...counts.map(([skip, n]) => ({ kind: 'count', skip, n, name: null, vendor: null })),
    ...keys.map((k) => ({ kind: 'key', skip: null, n: null, name: k.name, vendor: k.vendor })),
  ] as any);
}

function titles(n: number) {
  return Array.from({ length: n }, (_, i) => ({ name: `Title ${String(i).padStart(4, '0')}`, vendor: null }));
}

describe('resolveSoftwareTitleTargets', () => {
  const defaultLists = (rows: unknown[]) => {
    const chain: any = Object.assign(Promise.resolve(rows), { from: () => chain, where: () => chain, orderBy: () => chain });
    vi.mocked(db.select).mockReturnValue(chain);
  };
  beforeEach(() => {
    vi.resetAllMocks();
    defaultLists([]);
  });

  it('returns eligible keys for 40 matching titles', async () => {
    answer([[null, 40]], titles(40));
    const result = await resolveSoftwareTitleTargets({
      auth: authFor([ORG]), perms: undefined, query: { orgId: ORG }, excluded: [], action: 'approve',
    });
    expect(result).toMatchObject({
      eligibleCount: 40, overCap: false, maxTargets: SOFTWARE_TITLE_BULK_MAX, blockReason: null, skipped: {},
    });
    expect('eligibleIds' in result && result.eligibleIds).toHaveLength(40);
  });

  it('1,200 eligible → overCap, no keys, eligibleCount 1200', async () => {
    answer([[null, 1200]], titles(SOFTWARE_TITLE_BULK_MAX + 1));
    const result = await resolveSoftwareTitleTargets({
      auth: authFor([ORG]), perms: undefined, query: { orgId: ORG }, excluded: [], action: 'deny',
    });
    expect(result).toMatchObject({ eligibleIds: [], eligibleCount: 1200, overCap: true });
  });

  it('exactly 1,000 eligible is not over the cap and returns 1,000 keys', async () => {
    answer([[null, SOFTWARE_TITLE_BULK_MAX]], titles(SOFTWARE_TITLE_BULK_MAX));
    const result = await resolveSoftwareTitleTargets({
      auth: authFor([ORG]), perms: undefined, query: { orgId: ORG }, excluded: [], action: 'approve',
    });
    expect(result).toMatchObject({ eligibleCount: 1000, overCap: false });
    expect('eligibleIds' in result && result.eligibleIds).toHaveLength(1000);
  });

  it('1,001 eligible is over the cap and returns no keys', async () => {
    answer([[null, SOFTWARE_TITLE_BULK_MAX + 1]], titles(SOFTWARE_TITLE_BULK_MAX + 1));
    const result = await resolveSoftwareTitleTargets({
      auth: authFor([ORG]), perms: undefined, query: { orgId: ORG }, excluded: [], action: 'clear',
    });
    expect(result).toMatchObject({ eligibleIds: [], eligibleCount: 1001, overCap: true });
  });

  it('reads at most 1001 titles', async () => {
    answer([[null, 3]], titles(3));
    await resolveSoftwareTitleTargets({
      auth: authFor([ORG]), perms: undefined, query: { orgId: ORG }, excluded: [], action: 'approve',
    });
    const { sql, params } = lastStatement();
    expect(sql).toMatch(/LIMIT \$\d+\)?\s*$/);
    expect(params[params.length - 1]).toBe(SOFTWARE_TITLE_BULK_MAX + 1);
  });

  it('excluded keys are counted under excluded', async () => {
    answer([[null, 2], ['excluded', 3]], titles(2));
    const result = await resolveSoftwareTitleTargets({
      auth: authFor([ORG]), perms: undefined, query: { orgId: ORG },
      excluded: [{ name: 'A', vendor: null }, { name: 'B', vendor: 'V' }, { name: 'C', vendor: null }],
      action: 'approve',
    });
    expect(result).toMatchObject({ eligibleCount: 2, skipped: { excluded: 3 } });
    // The unticked keys travel as one jsonb parameter.
    expect(lastStatement().params).toContain(JSON.stringify([
      { n: 'A', v: '' }, { n: 'B', v: 'V' }, { n: 'C', v: '' },
    ]));
  });

  it('titles already permitted are counted under alreadyApplied for approve', async () => {
    answer([[null, 1], ['alreadyApplied', 4]], titles(1));
    const result = await resolveSoftwareTitleTargets({
      auth: authFor([ORG]), perms: undefined, query: { orgId: ORG }, excluded: [], action: 'approve',
    });
    expect(result).toMatchObject({ eligibleCount: 1, skipped: { alreadyApplied: 4 } });
    // On every active default list, and denied on none.
    const { sql, params } = lastStatement();
    expect(sql).toContain("d.stored = 'approved'");
    expect(sql).toContain("d.stored = 'denied'");
    expect(params).toEqual(expect.arrayContaining(['Default Allowlist', 'Default Blocklist']));
  });

  it('query.orgId the caller cannot reach is 403', async () => {
    const result = await resolveSoftwareTitleTargets({
      auth: authFor([ORG]), perms: undefined, query: { orgId: OTHER_ORG }, excluded: [], action: 'clear',
    });
    expect(result).toEqual({ error: 'Access to this organization denied', status: 403 });
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('an empty site allowlist answers no titles without a read', async () => {
    const result = await resolveSoftwareTitleTargets({
      auth: authFor([ORG]), perms: { allowedSiteIds: [] }, query: { orgId: ORG }, excluded: [], action: 'clear',
    });
    expect(result).toMatchObject({ eligibleIds: [], eligibleCount: 0, overCap: false });
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('reads the default lists of the requested organization only', async () => {
    answer([[null, 0]], []);
    await resolveSoftwareTitleTargets({
      auth: authFor([ORG]), perms: undefined, query: { orgId: ORG }, excluded: [], action: 'deny',
    });
    expect(lastStatement().params).toContain(ORG);
  });

  it('a Deny that creates the Default Blocklist changes every title; on stored lists it does not change one they hold', async () => {
    const counted = async (rows: unknown[]) => {
      defaultLists(rows);
      answer([[null, 0]], []);
      await resolveSoftwareTitleTargets({ auth: authFor([ORG]), perms: undefined, query: { orgId: ORG }, excluded: [], action: 'deny' });
      return lastStatement().sql.includes("d.stored = 'denied'");
    };
    expect(await counted([])).toBe(false);
    expect(await counted([{ id: 'b', name: 'Default Blocklist', mode: 'blocklist', isActive: true, rules: { software: [] } }])).toBe(true);
  });
});
