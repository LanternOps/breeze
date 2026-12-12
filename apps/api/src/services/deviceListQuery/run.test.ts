import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { DeviceListQueryInput } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

const helper = vi.hoisted(() => ({
  calls: [] as Array<{ timeoutMs: number | undefined }>,
  events: [] as string[],
  behaviour: [] as Array<'ok' | 'timeout'>,
}));

vi.mock('../filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../filterEngine')>();
  return {
    ...actual,
    withFilterStatementTimeout: vi.fn(async (run: (tx: unknown) => Promise<unknown>, options: { timeoutMs?: number } = {}) => {
      const index = helper.calls.length;
      helper.calls.push({ timeoutMs: options.timeoutMs });
      if (helper.behaviour[index] === 'timeout') throw new actual.FilterQueryTimeoutError();
      return run(fakeTx(index));
    }),
  };
});

function fakeTx(index: number) {
  const settle = async <T>(label: string, value: T): Promise<T> => {
    helper.events.push(`start:${index}:${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    helper.events.push(`end:${index}:${label}`);
    return value;
  };
  return {
    execute: () => settle('page', []),
    select: () => ({
      from: () => ({
        where: () => settle('count', [{ total: 7 }]),
      }),
    }),
  };
}

import { runDeviceListQuery, DEVICE_LIST_REQUEST_DEADLINE_MS } from './run';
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
  helper.behaviour.length = 0;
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

  it('maps FilterQueryTimeoutError to LIST_QUERY_TIMEOUT', async () => {
    helper.behaviour.push('ok', 'timeout');
    const error = await runDeviceListQuery(partnerAuth(1), undefined, baseQuery).catch((e) => e);
    expect(error).toMatchObject({ status: 503, errorCode: 'LIST_QUERY_TIMEOUT' });
  });

  it('gives the second statement only the remaining deadline', async () => {
    await runDeviceListQuery(partnerAuth(1), undefined, baseQuery, { clock: clockOf(0, 0, 1200, 1200) });
    expect(helper.calls.map((c) => c.timeoutMs)).toEqual([500, 300]);
  });

  it('reads the named groups first, in one read, before the page', async () => {
    const groupId = '22222222-2222-4222-8222-222222222222';
    // The fake group read returns no rows, so the group is unreadable: 404 before any page read.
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
