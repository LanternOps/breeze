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
  /** The rendered SQL of every page statement, in order. */
  pageSql: [] as string[],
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
      if (text.includes('agent_count')) return settle('count', [{ agent_count: 7, network_count: 2, manual_count: 1 }]);
      helper.pageSql.push(text);
      return settle('page', text.includes('to_jsonb(list_row)') ? helper.unionRows : []);
    },
    select: (shape: Record<string, unknown>) => ({
      from: () => ({
        where: () => ('total' in shape ? settle('count', [{ total: 7 }]) : settle('groups', helper.groupRows)),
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
  helper.pageSql.length = 0;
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
    const error = await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, include: [{ name: 'software' }] }).catch((e) => e);
    expect(error).toMatchObject({ status: 400, details: { path: ['include', 0, 'name'] } });
    expect(helper.calls).toHaveLength(0);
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
