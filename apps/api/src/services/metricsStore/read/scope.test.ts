import { PgDialect } from 'drizzle-orm/pg-core';
import { and } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { orgRows } = vi.hoisted(() => ({ orgRows: [] as Array<{ id: string }> }));

vi.mock('../../../db', () => ({
  db: {
    select: vi.fn(() => ({ from: vi.fn(async () => orgRows) })),
  },
}));

import { db } from '../../../db';
import { deviceMetrics } from '../../../db/schema';
import {
  inclusiveEnd,
  intersectDeviceIds,
  openEndedTo,
  scopeConditions,
  scopeOrgIds,
} from './scope';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const DEV_1 = '33333333-3333-4333-8333-333333333333';
const SITE_1 = '44444444-4444-4444-8444-444444444444';

const dialect = new PgDialect();
const render = (conditions: ReturnType<typeof scopeConditions>) => dialect.sqlToQuery(and(...conditions)!);
const columns = { orgId: deviceMetrics.orgId, deviceId: deviceMetrics.deviceId };

beforeEach(() => {
  orgRows.length = 0;
  vi.mocked(db.select).mockClear();
});

describe('scopeOrgIds', () => {
  it('returns the caller\'s org list without a query', async () => {
    await expect(scopeOrgIds({ accessibleOrgIds: [ORG_A, ORG_B] })).resolves.toEqual([ORG_A, ORG_B]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('resolves system scope (null) to every org the context reads', async () => {
    orgRows.push({ id: ORG_A }, { id: ORG_B });
    await expect(scopeOrgIds({ accessibleOrgIds: null, orgId: ORG_A })).resolves.toEqual([ORG_A, ORG_B]);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('falls back to the caller\'s own org when it carries no list', async () => {
    await expect(scopeOrgIds({ orgId: ORG_A })).resolves.toEqual([ORG_A]);
  });

  it('a selected org only narrows: inside the reach it is the one org, outside it is none', async () => {
    await expect(scopeOrgIds({ accessibleOrgIds: [ORG_A, ORG_B] }, ORG_B)).resolves.toEqual([ORG_B]);
    await expect(scopeOrgIds({ accessibleOrgIds: [ORG_A] }, ORG_B)).resolves.toEqual([]);
    await expect(scopeOrgIds({ accessibleOrgIds: null }, ORG_B)).resolves.toEqual([ORG_B]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('an empty reach stays empty', async () => {
    await expect(scopeOrgIds({ accessibleOrgIds: [] })).resolves.toEqual([]);
  });
});

describe('scopeConditions', () => {
  it('one org is an equality, several an IN list', () => {
    expect(render(scopeConditions({ orgIds: [ORG_A] }, columns))).toMatchObject({
      sql: '"device_metrics"."org_id" = $1',
      params: [ORG_A],
    });
    expect(render(scopeConditions({ orgIds: [ORG_A, ORG_B] }, columns))).toMatchObject({
      sql: '"device_metrics"."org_id" in ($1, $2)',
      params: [ORG_A, ORG_B],
    });
  });

  it('applies the device restriction beside the org', () => {
    expect(render(scopeConditions({ orgIds: [ORG_A], deviceIds: [DEV_1] }, columns))).toMatchObject({
      sql: '("device_metrics"."org_id" = $1 and "device_metrics"."device_id" in ($2))',
      params: [ORG_A, DEV_1],
    });
  });

  it('an empty device restriction matches nothing, never everything', () => {
    expect(render(scopeConditions({ orgIds: [ORG_A], deviceIds: [] }, columns)).sql).toBe(
      '("device_metrics"."org_id" = $1 and false)',
    );
  });

  it('a site restriction without a site column goes through the device\'s site', () => {
    const { sql, params } = render(scopeConditions({ orgIds: [ORG_A], siteIds: [SITE_1] }, columns));
    expect(sql).toBe(
      '("device_metrics"."org_id" = $1 and "device_metrics"."device_id" IN '
        + '(SELECT "devices"."id" FROM "devices" WHERE "devices"."site_id" in ($2)))',
    );
    expect(params).toEqual([ORG_A, SITE_1]);
  });

  it('refuses a scope with no org', () => {
    expect(() => scopeConditions({ orgIds: [] }, columns)).toThrow(/at least one org/);
  });
});

describe('device restrictions and bounds', () => {
  it('intersects the restrictions present and ignores absent ones', () => {
    expect(intersectDeviceIds(undefined, null)).toBeUndefined();
    expect(intersectDeviceIds([DEV_1, ORG_A], undefined, [DEV_1])).toEqual([DEV_1]);
    expect(intersectDeviceIds([DEV_1], [ORG_A])).toEqual([]);
  });

  it('open end is one day ahead; inclusive end is one millisecond later', () => {
    const now = new Date('2026-12-15T00:00:00.000Z');
    expect(openEndedTo(now).toISOString()).toBe('2026-12-16T00:00:00.000Z');
    expect(inclusiveEnd(now).toISOString()).toBe('2026-12-15T00:00:00.001Z');
  });
});
