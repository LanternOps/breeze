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
  ringRows: [] as Array<{ partnerId: string; kind: string }>,
  /** The rendered SQL of each page statement, and of each count statement's WHERE. */
  pageSql: [] as string[],
  countSql: [] as string[],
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
      helper.pageSql.push(new PgDialect().sqlToQuery(query as SQL).sql);
      return settle('page', []);
    },
    select: (shape: Record<string, unknown>) => ({
      from: () => ({
        where: (condition?: SQL) => {
          if ('kind' in shape) return settle('ring', helper.ringRows);
          if (!('total' in shape)) return settle('groups', helper.groupRows);
          helper.countSql.push(condition ? new PgDialect().sqlToQuery(condition).sql : '');
          return settle('count', [{ total: 7 }]);
        },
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
  helper.ringRows.length = 0;
  helper.pageSql.length = 0;
  helper.countSql.length = 0;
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

  it('returns the exact total from the count read', async () => {
    const page = await runDeviceListQuery(partnerAuth(1), undefined, baseQuery);
    expect(page.pagination).toEqual({ page: 1, pageSize: 50, total: 7 });
    expect(page.appliedSort).toBeNull();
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

  it('refuses a class other than agent before any read', async () => {
    const error = await runDeviceListQuery(partnerAuth(1), undefined, { ...baseQuery, class: 'network' }).catch((e) => e);
    expect(error).toMatchObject({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['class'] } });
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
