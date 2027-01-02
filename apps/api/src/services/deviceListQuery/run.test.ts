import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, type SQL } from 'drizzle-orm';
import { PgDialect, type PgColumn } from 'drizzle-orm/pg-core';
import type { DeviceListQueryInput } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

const helper = vi.hoisted(() => ({
  calls: [] as Array<{ timeoutMs: number | undefined }>,
  events: [] as string[],
  /** Every statement each read's transaction received, in order (`jit-off`, then its read). */
  statements: [] as string[],
  behaviour: [] as Array<'ok' | 'timeout' | 'dataException' | 'fault'>,
  groupRows: [] as Array<{ id: string; orgId: string | null; partnerId: string | null; siteId: string | null }>,
  /** Rows the union page statement returns (classes other than agent alone). */
  unionRows: [] as Array<{ cls: string; row: Record<string, unknown> }>,
  /** Rows the agent page statement returns. */
  agentRows: [] as Array<Record<string, unknown>>,
  ringRows: [] as Array<{ partnerId: string; kind: string }>,
  /** The rendered SQL of every page statement, and of every count statement, in order. */
  pageSql: [] as string[],
  countSql: [] as string[],
  reachabilityIds: [] as string[][],
}));

vi.mock('../assetReachabilityLoader', () => ({
  loadReachability: vi.fn(async (ids: string[], _now: Date, reader: { execute: (q: unknown) => Promise<unknown> }) => {
    helper.reachabilityIds.push(ids);
    await reader.execute('reachability');
    return new Map();
  }),
}));

vi.mock('../filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../filterEngine')>();
  return {
    ...actual,
    withFilterStatementTimeout: vi.fn(async (run: (tx: unknown) => Promise<unknown>, options: { timeoutMs?: number } = {}) => {
      const index = helper.calls.length;
      helper.calls.push({ timeoutMs: options.timeoutMs });
      if (helper.behaviour[index] === 'timeout') throw new actual.FilterQueryTimeoutError();
      if (helper.behaviour[index] === 'dataException') throw Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' });
      if (helper.behaviour[index] === 'fault') throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
      return run(fakeTx(index));
    }),
  };
});

function fakeTx(index: number) {
  const settle = async <T>(label: string, value: T): Promise<T> => {
    helper.statements.push(`${index}:${label}`);
    helper.events.push(`start:${index}:${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    helper.events.push(`end:${index}:${label}`);
    return value;
  };
  return {
    execute: async (query: unknown) => {
      if (query === LIST_READ_JIT_OFF) {
        helper.statements.push(`${index}:jit-off`);
        return [];
      }
      if (query === 'reachability') return settle('reachability', []);
      const text = new PgDialect().sqlToQuery(query as SQL).sql;
      if (text.includes('agent_count')) {
        helper.countSql.push(text);
        return settle('count', [{ agent_count: 7, network_count: 2, manual_count: 1 }]);
      }
      helper.pageSql.push(text);
      return settle('page', text.includes('to_jsonb(list_row)') ? helper.unionRows : helper.agentRows);
    },
    select: (shape: Record<string, unknown>) => ({
      from: () => ({
        where: () => ('kind' in shape ? settle('ring', helper.ringRows) : settle('groups', helper.groupRows)),
      }),
    }),
  };
}

import { iso, runDeviceListQuery, DEVICE_LIST_REQUEST_DEADLINE_MS, LIST_READ_JIT_OFF } from './run';
import { DeviceListQueryError } from './errors';
import type { DeviceListAuth } from './scope';

function partnerAuth(orgCount: number): DeviceListAuth {
  const orgIds = Array.from({ length: orgCount }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  return {
    scope: 'partner',
    orgId: null,
    partnerId: '11111111-1111-4111-8111-111111111111',
    partnerOrgAccess: 'all',
    accessibleOrgIds: orgIds,
    canAccessOrg: (id: string) => orgIds.includes(id),
    orgCondition: (column: PgColumn): SQL | undefined => (orgIds.length === 1 ? eq(column, orgIds[0]!) : inArray(column, orgIds)),
  } as DeviceListAuth;
}

const baseQuery: DeviceListQueryInput = { scope: {}, class: 'agent', page: 1, pageSize: 50 } as DeviceListQueryInput;

/** A clock that returns the given readings in turn, then keeps the last. */
function clockOf(...readings: number[]) {
  let i = 0;
  return () => readings[Math.min(i++, readings.length - 1)]!;
}

beforeEach(() => {
  helper.calls.length = 0;
  helper.events.length = 0;
  helper.statements.length = 0;
  helper.behaviour.length = 0;
  helper.groupRows.length = 0;
  helper.unionRows.length = 0;
  helper.agentRows.length = 0;
  helper.ringRows.length = 0;
  helper.pageSql.length = 0;
  helper.countSql.length = 0;
  helper.reachabilityIds.length = 0;
});

describe('runDeviceListQuery', () => {
  it('issues the same data reads and the same total round trips for one org and for 300 orgs', async () => {
    await runDeviceListQuery(partnerAuth(1), undefined, baseQuery);
    const oneOrg = { reads: helper.calls.length, events: helper.events.length };
    helper.calls.length = 0;
    helper.events.length = 0;
    await runDeviceListQuery(partnerAuth(300), undefined, baseQuery);
    expect(helper.calls.length).toBe(2);
    expect({ reads: helper.calls.length, events: helper.events.length }).toEqual(oneOrg);
  });

  it('answers 503 without calling the timeout helper when the deadline is spent', async () => {
    const error = await runDeviceListQuery(partnerAuth(1), undefined, baseQuery, {
      clock: clockOf(0, DEVICE_LIST_REQUEST_DEADLINE_MS),
    }).catch((e) => e);
    expect(error).toBeInstanceOf(DeviceListQueryError);
    expect(error).toMatchObject({ status: 503, errorCode: 'LIST_QUERY_TIMEOUT' });
    expect(helper.calls).toHaveLength(0);
  });

  it('skips the count when includeTotal is false', async () => {
    const page = await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, includeTotal: false });
    expect(helper.calls).toHaveLength(1);
    expect(helper.events.some((e) => e.endsWith(':count'))).toBe(false);
    expect(page.pagination.total).toBeNull();
  });

  it('returns the exact total from the count read, with every class counted', async () => {
    const page = await runDeviceListQuery(partnerAuth(1), undefined, baseQuery);
    expect(page.pagination).toEqual({ page: 1, pageSize: 50, total: 7 });
    expect(page.classCounts).toEqual({ agent: 7, network: 2, manual: 1 });
    expect(page.appliedSort).toBeNull();
  });

  it("the total of class 'all' is the sum of the class counts; of one class, that class's count", async () => {
    expect((await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'all' })).pagination.total).toBe(10);
    expect((await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'network' })).pagination.total).toBe(2);
    expect((await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'manual' })).classCounts).toEqual({ agent: 7, network: 2, manual: 1 });
  });

  it('a single class queries only its branch in the page statement', async () => {
    await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'network' });
    await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'manual' });
    await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'all' });
    const [network, manual, all] = helper.pageSql;
    expect(network).toMatch(/FROM "discovered_assets"/i);
    expect(network).not.toMatch(/FROM "(devices|manual_assets)"/i);
    expect(manual).toMatch(/FROM "manual_assets"/i);
    expect(manual).not.toMatch(/FROM "(devices|discovered_assets)"/i);
    for (const table of ['devices', 'discovered_assets', 'manual_assets']) expect(all).toMatch(new RegExp(`FROM "${table}"`, 'i'));
  });

  it("reads the page's network rows' reachability in its own bounded read, between the page and the count", async () => {
    const netId = '44444444-4444-4444-8444-444444444444';
    helper.unionRows.push(
      { cls: 'network', row: { id: netId, org_id: 'o', hostname: 'printer', is_online: true, source: 'scan', last_seen_at: null } },
      { cls: 'manual', row: { id: '55555555-5555-4555-8555-555555555555', org_id: 'o', name: 'spare' } },
    );
    const page = await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'all' });
    expect(helper.reachabilityIds).toEqual([[netId]]);
    expect(helper.statements).toEqual(['0:jit-off', '0:page', '1:jit-off', '1:reachability', '2:jit-off', '2:count']);
    expect(page.data.map((row) => [row.rowId, row.status])).toEqual([[`network:${netId}`, 'online'], ['manual:55555555-5555-4555-8555-555555555555', 'unknown']]);
  });

  it('a page with no network row reads no reachability', async () => {
    helper.unionRows.push({ cls: 'manual', row: { id: '55555555-5555-4555-8555-555555555555', org_id: 'o', name: 'spare' } });
    await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'all' });
    expect(helper.reachabilityIds).toEqual([]);
    expect(helper.calls).toHaveLength(2);
  });

  it('runs the count after the page, never concurrently', async () => {
    await runDeviceListQuery(partnerAuth(3), undefined, baseQuery);
    expect(helper.events).toEqual(['start:0:page', 'end:0:page', 'start:1:count', 'end:1:count']);
  });

  it('turns JIT off on each read\'s own transaction before its statement', async () => {
    const groupId = '22222222-2222-4222-8222-222222222222';
    const auth = partnerAuth(1);
    helper.groupRows.push({ id: groupId, orgId: auth.accessibleOrgIds![0]!, partnerId: null, siteId: null });
    await runDeviceListQuery(auth, undefined, { ...baseQuery, scope: { groupIds: [groupId] } } as DeviceListQueryInput);
    expect(helper.statements).toEqual(['0:jit-off', '0:groups', '1:jit-off', '1:page', '2:jit-off', '2:count']);
  });

  it('maps FilterQueryTimeoutError to LIST_QUERY_TIMEOUT', async () => {
    helper.behaviour.push('ok', 'timeout');
    const error = await runDeviceListQuery(partnerAuth(1), undefined, baseQuery).catch((e) => e);
    expect(error).toMatchObject({ status: 503, errorCode: 'LIST_QUERY_TIMEOUT' });
  });

  describe('names the read that went over the budget', () => {
    const groupId = '22222222-2222-4222-8222-222222222222';
    const netId = '44444444-4444-4444-8444-444444444444';
    const auth = partnerAuth(1);
    const withGroup = { ...baseQuery, scope: { groupIds: [groupId] } } as DeviceListQueryInput;
    const all = { ...baseQuery, class: 'all' } as DeviceListQueryInput;
    it.each([
      ['references', withGroup, 0],
      ['page', baseQuery, 0],
      ['page', all, 0],
      ['reachability', all, 1],
      ['counts', baseQuery, 1],
    ] as Array<[string, DeviceListQueryInput, number]>)('%s, cancelled or never started', async (read, query, before) => {
      helper.unionRows.push({ cls: 'network', row: { id: netId, org_id: 'o', hostname: 'printer', is_online: true, source: 'scan', last_seen_at: null } });
      helper.behaviour.push(...Array.from({ length: before }, () => 'ok' as const), 'timeout');
      // The route logs `cancelled` from the cause.
      expect(await runDeviceListQuery(auth, undefined, query).catch((e) => e)).toMatchObject({ errorCode: 'LIST_QUERY_TIMEOUT', read, cause: expect.any(Error) });

      // The deadline is spent once `before` reads have run.
      helper.behaviour.length = 0;
      helper.calls.length = 0;
      const clock = () => (helper.calls.length < before ? 0 : started ? DEVICE_LIST_REQUEST_DEADLINE_MS : 0);
      let started = false;
      const late = runDeviceListQuery(auth, undefined, query, { clock: () => { const now = clock(); started = true; return now; } });
      const neverStarted = await late.catch((e) => e);
      expect(neverStarted).toMatchObject({ errorCode: 'LIST_QUERY_TIMEOUT', read });
      expect(neverStarted.cause).toBeUndefined();
      expect(helper.calls).toHaveLength(before);
    });
  });

  it('gives the second statement only the remaining deadline', async () => {
    await runDeviceListQuery(partnerAuth(1), undefined, baseQuery, { clock: clockOf(0, 0, 1200, 1200) });
    expect(helper.calls.map((c) => c.timeoutMs)).toEqual([500, 300]);
  });

  it('reads the named groups once, then the page and the count, when every group is readable', async () => {
    const groupId = '22222222-2222-4222-8222-222222222222';
    const auth = partnerAuth(1);
    helper.groupRows.push({ id: groupId, orgId: auth.accessibleOrgIds![0]!, partnerId: null, siteId: null });
    await runDeviceListQuery(auth, undefined, {
      ...baseQuery,
      scope: { groupIds: [groupId] },
      filter: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'notIn', value: [groupId.toUpperCase()] }] },
    } as DeviceListQueryInput);
    expect(helper.events.filter((e) => e.startsWith('start'))).toEqual(['start:0:groups', 'start:1:page', 'start:2:count']);
  });

  it('a page read with a data exception (a filter value Postgres refuses) is INVALID_LIST_QUERY', async () => {
    helper.behaviour.push('dataException');
    const error = await runDeviceListQuery(partnerAuth(1), undefined, baseQuery).catch((e) => e);
    expect(error).toMatchObject({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['filter'] } });
  });

  it('any other database error is rethrown unchanged', async () => {
    helper.behaviour.push('fault');
    const error = await runDeviceListQuery(partnerAuth(1), undefined, baseQuery).catch((e) => e);
    expect(error).not.toBeInstanceOf(DeviceListQueryError);
    expect(error).toMatchObject({ code: '42P01' });
  });

  it('a named group that does not exist is 404 before any page read', async () => {
    const groupId = '22222222-2222-4222-8222-222222222222';
    // The group read finds no row: the same 404 as an unreadable group.
    const error = await runDeviceListQuery(partnerAuth(1), undefined, {
      ...baseQuery,
      scope: { groupIds: [groupId] },
      filter: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'notIn', value: [groupId] }] },
    } as DeviceListQueryInput).catch((e) => e);
    expect(error).toMatchObject({ status: 404, errorCode: 'DEVICE_GROUP_NOT_FOUND' });
    expect(helper.calls).toHaveLength(1);
  });

  it("refuses a sort key outside the common projection for class 'all', and a custom field sort for assets, before any read", async () => {
    for (const query of [
      { ...baseQuery, class: 'all', sort: { key: 'cpu', dir: 'asc' } },
      { ...baseQuery, class: 'network', sort: { key: 'assetTag', dir: 'asc' } },
      { ...baseQuery, class: 'manual', sort: { key: 'custom.cost', dir: 'asc' } },
    ] as DeviceListQueryInput[]) {
      const error = await runDeviceListQuery(partnerAuth(1), undefined, query).catch((e) => e);
      expect(error, JSON.stringify(query.sort)).toMatchObject({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['sort', 'key'] } });
    }
    expect(helper.calls).toHaveLength(0);
  });

  it('refuses an organization outside the caller\'s access for an asset class before any read', async () => {
    const error = await runDeviceListQuery(partnerAuth(1), undefined, {
      ...baseQuery,
      class: 'manual',
      scope: { orgIds: ['33333333-3333-4333-8333-333333333333'] },
    }).catch((e) => e);
    expect(error).toMatchObject({ status: 403, errorCode: 'ACCESS_DENIED' });
    expect(helper.calls).toHaveLength(0);
  });

  it('refuses an unknown projection before any read', async () => {
    const error = await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, include: [{ name: 'nope' }] }).catch((e) => e);
    expect(error).toMatchObject({ status: 400, details: { path: ['include', 0, 'name'] } });
    expect(helper.calls).toHaveLength(0);
  });

  it('refuses software projection args that do not parse, before any read', async () => {
    for (const args of [undefined, {}, { name: '' }, { name: 'App', vendor: 7 }, { name: 'App', extra: true }]) {
      const error = await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, include: [{ name: 'software', args }] }).catch((e) => e);
      expect(error, JSON.stringify(args)).toMatchObject({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['include', 0, 'args'] } });
    }
    expect(helper.calls).toHaveLength(0);
  });

  it('refuses the same projection twice', async () => {
    const include = [{ name: 'software', args: { name: 'A' } }, { name: 'software', args: { name: 'B' } }];
    const error = await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, include }).catch((e) => e);
    expect(error).toMatchObject({ status: 400, details: { path: ['include', 1, 'name'] } });
    expect(helper.calls).toHaveLength(0);
  });

  it('refuses a projection sort key or filter field when its projection is not included', async () => {
    const sorted = await runDeviceListQuery(partnerAuth(1), undefined, {
      ...baseQuery, sort: { key: 'software.app.version', dir: 'desc' },
    }).catch((e) => e);
    expect(sorted).toMatchObject({ status: 400, details: { path: ['sort', 'key'] } });
    const filtered = await runDeviceListQuery(partnerAuth(1), undefined, {
      ...baseQuery, filter: { operator: 'AND', conditions: [{ field: 'software.app.version', operator: 'atLeast', value: '1.0' }] },
    }).catch((e) => e);
    expect(filtered).toMatchObject({ status: 400, details: { path: ['filter', 'conditions', 0, 'field'] } });
    expect(helper.calls).toHaveLength(0);
  });

  it('the software projection adds no read: its join rides the page statement, and the count stays without it', async () => {
    await runDeviceListQuery(partnerAuth(1), undefined, {
      ...baseQuery,
      include: [{ name: 'software', args: { name: 'App' } }],
      sort: { key: 'software.app.version', dir: 'desc' },
      filter: { operator: 'AND', conditions: [{ field: 'software.app.version', operator: 'atLeast', value: '2.0' }] },
    });
    expect(helper.statements).toEqual(['0:jit-off', '0:page', '1:jit-off', '1:count']);
    const page = helper.pageSql.join('\n');
    expect(page).toContain('list_proj_software');
    expect(page).toContain('"proj_software"');
    // The count takes the filter's self-contained EXISTS, never the projection's join.
    expect(helper.countSql).toHaveLength(1);
    expect(helper.countSql[0]).toContain('"software_inventory" si');
    expect(helper.countSql[0]).not.toContain('list_proj_software');
  });

  it('an agent row carries each included projection under projections.<name>', async () => {
    const id = '66666666-6666-4666-8666-666666666666';
    helper.agentRows.push({ id, org_id: 'o', hostname: 'pc', status: 'online',
      proj_software: { installed: true, versions: ['2.0'], lastSeen: '2026-12-01T00:00:00.000Z' } });
    const page = await runDeviceListQuery(partnerAuth(1), undefined, {
      ...baseQuery, include: [{ name: 'software', args: { name: 'App' } }],
    });
    expect(page.data[0]!.projections).toEqual({ software: { installed: true, versions: ['2.0'], lastSeen: '2026-12-01T00:00:00.000Z' } });
  });

  describe('a projection with the asset classes', () => {
    const include = [{ name: 'software', args: { name: 'App' } }];
    const netId = '44444444-4444-4444-8444-444444444444';
    const manId = '55555555-5555-4555-8555-555555555555';
    const agentId = '66666666-6666-4666-8666-666666666666';

    it("class 'all': agent rows read the projection, network and manual rows carry its empty value", async () => {
      helper.unionRows.push(
        { cls: 'agent', row: { id: agentId, org_id: 'o', hostname: 'pc', status: 'online',
          proj_software: { installed: true, versions: ['2.0'], lastSeen: null } } },
        { cls: 'network', row: { id: netId, org_id: 'o', hostname: 'printer', is_online: true, source: 'scan', last_seen_at: null } },
        { cls: 'manual', row: { id: manId, org_id: 'o', name: 'spare' } },
      );
      const page = await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'all', include });
      expect(page.data.map((row) => [row.rowId, row.projections])).toEqual([
        [`agent:${agentId}`, { software: { installed: true, versions: ['2.0'], lastSeen: null } }],
        [`network:${netId}`, { software: { installed: false, versions: [], lastSeen: null } }],
        [`manual:${manId}`, { software: { installed: false, versions: [], lastSeen: null } }],
      ]);
      // Each asset row gets its own copy, never one shared object.
      expect(page.data[1]!.projections!.software).not.toBe(page.data[2]!.projections!.software);
    });

    it("class 'all': the projection's lateral and column sit in the agent row's read only; the count has neither", async () => {
      await runDeviceListQuery(partnerAuth(1), undefined, {
        ...baseQuery, class: 'all', include,
        filter: { operator: 'AND', conditions: [{ field: 'software.app.installed', operator: 'equals', value: true }] },
      });
      const page = helper.pageSql[0]!;
      expect(page.match(/LEFT JOIN LATERAL \(\s*SELECT count\(\*\) > 0 AS installed/g)).toHaveLength(1);
      expect(page.match(/AS "proj_software"/g)).toHaveLength(1);
      const agentRead = page.slice(page.indexOf('to_jsonb(list_row)'));
      expect(agentRead.indexOf('"proj_software"')).toBeLessThan(agentRead.indexOf('"discovered_assets"'));
      expect(helper.countSql).toHaveLength(1);
      expect(helper.countSql[0]).toContain('"software_inventory" si');
      expect(helper.countSql[0]).not.toContain('list_proj_software');
    });

    it('a network or manual class alone reads no projection join at all', async () => {
      for (const cls of ['network', 'manual'] as const) {
        helper.pageSql.length = 0;
        await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: cls, include, sort: { key: 'software.app.version', dir: 'asc' } });
        expect(helper.pageSql[0], cls).not.toContain('list_proj_software');
        expect(helper.pageSql[0], cls).not.toContain('software_inventory');
      }
    });

    it("class 'all' sorts by a projection key: the agent branch orders through the lateral, the other branches are typed blanks", async () => {
      await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'all', include, sort: { key: 'software.app.version', dir: 'desc' } });
      const page = helper.pageSql[0]!;
      const ordering = page.slice(0, page.indexOf(') list_rows'));
      expect(ordering).toContain('list_proj_software.version_key');
      expect(ordering.match(/NULL::numeric\[\]/g)).toHaveLength(2);
      expect(ordering).toContain('DESC NULLS LAST');
    });

    it('a patch sort orders by list_keys over the matching devices, and the lateral is read for the page only', async () => {
      for (const cls of ['agent', 'all'] as const) {
        helper.pageSql.length = 0;
        await runDeviceListQuery(partnerAuth(1), undefined, {
          ...baseQuery, class: cls, include: [{ name: 'patch', args: {} }], sort: { key: 'patch.attention', dir: 'desc' },
        });
        const page = helper.pageSql[0]!;
        const ordering = page.slice(0, page.lastIndexOf('LIMIT', page.indexOf('list_proj_patch')));
        expect(page, cls).toMatch(/^\s*WITH list_candidates AS MATERIALIZED \(\s*SELECT "devices"\."id" AS id/);
        expect(ordering, cls).toContain('FROM list_keys');
        expect(ordering, cls).not.toContain('list_proj_patch');
        expect(page.match(/LEFT JOIN LATERAL \(\s*SELECT c\.\*/g), cls).toHaveLength(1);
        if (cls === 'all') expect(ordering.match(/NULL::bigint/g)).toHaveLength(2);
      }
    });

    it('a projection filter field fails its leaf for network and manual rows, as any field a class lacks', async () => {
      await runDeviceListQuery(partnerAuth(1), undefined, {
        ...baseQuery, class: 'network', include,
        filter: { operator: 'OR', conditions: [
          { field: 'software.app.installed', operator: 'equals', value: false },
          { field: 'hostname', operator: 'contains', value: 'printer' },
        ] },
      });
      expect(helper.pageSql[0]).toMatch(/\(FALSE OR coalesce\(/);
      expect(helper.pageSql[0]).not.toContain('software_inventory');
    });

    it('a projection sort key without its projection is 400 for every class', async () => {
      for (const cls of ['all', 'network', 'manual'] as const) {
        const error = await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: cls, sort: { key: 'software.app.version', dir: 'asc' } }).catch((e) => e);
        expect(error, cls).toMatchObject({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['sort', 'key'] } });
        expect(error.message, cls).toMatch(/needs its projection/);
      }
      expect(helper.calls).toHaveLength(0);
    });
  });

  describe('the patch projection\'s ring', () => {
    const ringId = '44444444-4444-4444-8444-444444444444';
    const withRing = { ...baseQuery, include: [{ name: 'patch', args: { ringId } }] } as DeviceListQueryInput;
    const partnerId = '11111111-1111-4111-8111-111111111111';

    it('is checked in one reference read before the page and the count', async () => {
      helper.ringRows.push({ partnerId, kind: 'ring' });
      await runDeviceListQuery(partnerAuth(1), undefined, withRing);
      expect(helper.statements).toEqual(['0:jit-off', '0:ring', '1:jit-off', '1:page', '2:jit-off', '2:count']);
    });

    it('shares the reference read with the named groups', async () => {
      const groupId = '22222222-2222-4222-8222-222222222222';
      const auth = partnerAuth(1);
      helper.groupRows.push({ id: groupId, orgId: auth.accessibleOrgIds![0]!, partnerId: null, siteId: null });
      helper.ringRows.push({ partnerId, kind: 'ring' });
      await runDeviceListQuery(auth, undefined, { ...withRing, scope: { groupIds: [groupId] } } as DeviceListQueryInput);
      expect(helper.statements).toEqual(['0:jit-off', '0:groups', '0:ring', '1:jit-off', '1:page', '2:jit-off', '2:count']);
    });

    it('adds no read when the projection names no ring', async () => {
      await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, include: [{ name: 'patch', args: {} }] });
      expect(helper.statements).toEqual(['0:jit-off', '0:page', '1:jit-off', '1:count']);
    });

    it('is 404 PATCH_RING_NOT_FOUND, before any page read, when it is unknown, another partner\'s, or not a ring', async () => {
      for (const row of [null, { partnerId: '55555555-5555-4555-8555-555555555555', kind: 'ring' }, { partnerId, kind: 'legacy' }]) {
        helper.calls.length = 0;
        helper.ringRows.length = 0;
        if (row) helper.ringRows.push(row);
        const error = await runDeviceListQuery(partnerAuth(1), undefined, withRing).catch((e) => e);
        expect(error, JSON.stringify(row)).toBeInstanceOf(DeviceListQueryError);
        expect(error, JSON.stringify(row)).toMatchObject({ status: 404, errorCode: 'PATCH_RING_NOT_FOUND' });
        expect(helper.calls).toHaveLength(1);
      }
    });

    it('is checked for a count-only request too', async () => {
      const error = await runDeviceListQuery(partnerAuth(1), undefined, withRing, { countOnly: true }).catch((e) => e);
      expect(error).toMatchObject({ status: 404, errorCode: 'PATCH_RING_NOT_FOUND' });
      expect(helper.statements).toEqual(['0:jit-off', '0:ring']);
      helper.statements.length = 0;
      helper.calls.length = 0;
      helper.ringRows.push({ partnerId, kind: 'ring' });
      await runDeviceListQuery(partnerAuth(1), undefined, withRing, { countOnly: true });
      expect(helper.statements).toEqual(['0:jit-off', '0:ring', '1:jit-off', '1:count']);
    });

    it('a system caller may name any partner\'s ring', async () => {
      helper.ringRows.push({ partnerId: '55555555-5555-4555-8555-555555555555', kind: 'ring' });
      const auth = { ...partnerAuth(1), scope: 'system', partnerId: null } as DeviceListAuth;
      const page = await runDeviceListQuery(auth, undefined, withRing);
      expect(page.pagination.total).toBe(7);
    });

    it('answers 503 without calling the timeout helper when the deadline is spent before the reference read', async () => {
      const error = await runDeviceListQuery(partnerAuth(1), undefined, withRing, {
        clock: clockOf(0, DEVICE_LIST_REQUEST_DEADLINE_MS),
      }).catch((e) => e);
      expect(error).toMatchObject({ status: 503, errorCode: 'LIST_QUERY_TIMEOUT' });
      expect(helper.calls).toHaveLength(0);
    });

    it('refuses args that do not parse, before any read', async () => {
      for (const args of [{ ringId: 'not-a-uuid' }, { other: true }, { ringId: 7 }, { ringId, extra: 1 }] as unknown[]) {
        const error = await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, include: [{ name: 'patch', args }] }).catch((e) => e);
        expect(error, JSON.stringify(args)).toMatchObject({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['include', 0, 'args'] } });
      }
      expect(helper.calls).toHaveLength(0);
    });
  });

  describe('the guest VMs of a VM host (#14585)', () => {
    const site = '77777777-7777-4777-8777-777777777777';
    const other = '88888888-8888-4888-8888-888888888888';
    /** The count's own subselect, cut out of the page statement. */
    const guestCount = (page: string) => /\(SELECT count\(\*\)::int FROM "devices" AS "vm_guest"[\s\S]*?\) END AS vm_guest_total/.exec(page)?.[0] ?? '';

    it('are counted for host rows only, in the statement that reads the page', async () => {
      for (const cls of ['agent', 'all'] as const) {
        helper.pageSql.length = 0;
        helper.countSql.length = 0;
        helper.statements.length = 0;
        helper.calls.length = 0;
        await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: cls });
        expect(helper.statements, cls).toEqual(['0:jit-off', '0:page', '1:jit-off', '1:count']);
        const page = helper.pageSql[0]!;
        expect(page.match(/AS vm_guest_total/g), cls).toHaveLength(1);
        expect(page, cls).toMatch(/CASE WHEN "devices"\."link_group_role" = 'host' THEN \(SELECT count/);
        // Read for the rows of the page, never while the page is ordered and cut.
        expect(page.slice(0, page.indexOf('LIMIT')), cls).not.toContain('vm_guest');
        expect(helper.countSql[0], cls).not.toContain('vm_guest');
      }
    });

    it('follow the list\'s own exclusions, organizations and sites', async () => {
      for (const cls of ['agent', 'all'] as const) {
        helper.pageSql.length = 0;
        await runDeviceListQuery(partnerAuth(1), { allowedSiteIds: [site] }, { ...baseQuery, class: cls });
        const count = guestCount(helper.pageSql[0]!);
        for (const part of [
          /"vm_guest"\."link_group_id" = "devices"\."link_group_id"/, /"vm_guest"\."link_group_role" = 'guest'/,
          /"vm_guest"\."is_ephemeral" = \$\d+/, /parked_org\.id = "vm_guest"\."org_id"/, /"vm_guest"\."status" <> \$\d+/,
          /"vm_guest"\."org_id" = \$\d+/, /"vm_guest"\."site_id" in \(\$\d+\)/,
        ]) expect(count, cls).toMatch(part);
      }
    });

    it('ignore the request\'s filter, search, sites and groups, and count decommissioned ones only when the list does', async () => {
      await runDeviceListQuery(partnerAuth(1), undefined, {
        ...baseQuery,
        search: 'web',
        scope: { siteIds: [other] },
        filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }] },
        includeDecommissioned: true,
      } as DeviceListQueryInput);
      const count = guestCount(helper.pageSql[0]!);
      expect(count).toContain('"vm_guest"."org_id"');
      for (const absent of ['site_id', 'os_type', 'hostname', '"vm_guest"."status"']) expect(count).not.toContain(absent);
    });

    it('reach the row as a number for a host and null for any other agent row', async () => {
      const row = { org_id: 'o', hostname: 'pc', status: 'online' };
      helper.agentRows.push({ ...row, id: 'a', vm_guest_total: 0 }, { ...row, id: 'b', vm_guest_total: 5 }, { ...row, id: 'c', vm_guest_total: null });
      const page = await runDeviceListQuery(partnerAuth(1), undefined, baseQuery);
      expect(page.data.map((r) => r.vmGuestTotal)).toEqual([0, 5, null]);
    });

    it('are left out of network and manual rows', async () => {
      helper.unionRows.push(
        { cls: 'network', row: { id: 'n', org_id: 'o', hostname: 'printer', is_online: true, source: 'scan', last_seen_at: null } },
        { cls: 'manual', row: { id: 'm', org_id: 'o', name: 'spare' } },
      );
      const page = await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'all' });
      expect(page.data).toHaveLength(2);
      for (const r of page.data) expect(r).not.toHaveProperty('vmGuestTotal');
    });
  });

  it('refuses an organization outside the caller\'s access with 403 before any read', async () => {
    const error = await runDeviceListQuery(partnerAuth(1), undefined, {
      ...baseQuery,
      scope: { orgIds: ['33333333-3333-4333-8333-333333333333'] },
    }).catch((e) => e);
    expect(error).toMatchObject({ status: 403, errorCode: 'ACCESS_DENIED' });
    expect(helper.calls).toHaveLength(0);
  });
});

describe('iso', () => {
  it('reads a timestamp without a zone as UTC, whatever the server time zone', () => {
    expect(iso('2026-12-01 10:00:00.123')).toBe('2026-12-01T10:00:00.123Z');
    expect(iso('2026-12-01T10:00:00+02:00')).toBe('2026-12-01T08:00:00.000Z');
    expect(iso(new Date('2026-12-01T10:00:00Z'))).toBe('2026-12-01T10:00:00.000Z');
    expect(iso(null)).toBeNull();
  });
});
