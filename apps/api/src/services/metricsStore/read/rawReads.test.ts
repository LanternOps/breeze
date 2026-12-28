/** The tenant scope and the time bounds of every raw read, pinned in the SQL it sends. */
import { PgDialect } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql, type SQL } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { execute, select } = vi.hoisted(() => ({ execute: vi.fn(), select: vi.fn() }));
vi.mock('../../../db', () => ({ db: { execute, select } }));

import type { TenantScope } from '../types';
import { interfaceHistory } from './interfaceHistory';
import { processSnapshotNearest } from './processSnapshotNearest';
import { exportSamplesPage } from './rawExport';
import { telemetryFreshness } from './telemetryFreshness';

const RANGE = { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-02T00:00:00Z') };
const ORG = '00000000-0000-4000-8000-00000000000a';
const ORG_2 = '00000000-0000-4000-8000-00000000000b';
const SITE = '00000000-0000-4000-8000-0000000000c1';
const DEVICE = '00000000-0000-4000-8000-0000000000d1';

type Query = { sql: string; params: unknown[] };
const render = (query: SQL): Query => {
  const { sql: text, params } = new PgDialect().sqlToQuery(query);
  return { sql: text.replace(/\s+/g, ' ').trim(), params };
};

const interfaceHistoryQuery = async (scope: TenantScope): Promise<Query> => {
  await interfaceHistory(scope, RANGE, DEVICE, 300);
  return render(execute.mock.calls[0]![0] as SQL);
};

/** Each read with the query it sends, so the scope cases below cover all of them. */
const reads: Record<string, (scope: TenantScope) => Promise<Query>> = {
  telemetryFreshness: async (scope) => {
    await telemetryFreshness(scope, RANGE, { deviceId: DEVICE, source: 'device_metrics', column: 'cpu_percent', bucketSeconds: 1800 });
    return render(execute.mock.calls[0]![0] as SQL);
  },
  exportSamplesPage: async (scope) => {
    const builder = drizzle.mock();
    select.mockImplementation((fields: never) => builder.select(fields));
    return exportSamplesPage(scope, RANGE, { after: null, limit: 10 }).toSQL();
  },
};

describe('raw reads: tenant scope and time bounds', () => {
  beforeEach(() => { execute.mockReset(); execute.mockResolvedValue([]); select.mockReset(); });

  describe.each(Object.entries(reads))('%s', (name, run) => {
    it('filters by the org and by both time bounds', async () => {
      const query = await run({ orgIds: [ORG] });
      expect(query.sql).toMatch(/org_id"? = \$\d/);
      expect(query.params).toContain(ORG);
      // The export starts after its floor; every other read includes it.
      expect(query.sql).toMatch(name === 'exportSamplesPage' ? /"timestamp" > \$\d/ : /"?timestamp"? >= \$\d/);
      expect(query.sql).toMatch(/"?timestamp"? < \$\d/);
      // In placeholder order, so swapped bounds fail.
      const bounds = query.params.filter((p) => typeof p === 'string' && p.startsWith('2026-12-0'));
      expect(bounds).toEqual([RANGE.from.toISOString(), RANGE.to.toISOString()]);
    });

    it('binds every org when there are several', async () => {
      const query = await run({ orgIds: [ORG, ORG_2] });
      expect(query.sql).toMatch(/org_id"? = ANY\(\$\d+::uuid\[\]\)/);
      expect(query.params).toContainEqual([ORG, ORG_2]);
    });

    it('applies the site and the device restriction when the caller has one', async () => {
      const query = await run({ orgIds: [ORG], siteIds: [SITE], deviceIds: [DEVICE] });
      expect(query.sql).toMatch(/site_id = ANY\(\$\d+::uuid\[\]\)/);
      expect(query.sql).toMatch(/device_id"? = ANY\(\$\d+::uuid\[\]\)/);
      expect(query.params).toContainEqual([SITE]);
      expect(query.params).toContainEqual([DEVICE]);
    });

    it('an empty restriction matches nothing, it is not "no restriction"', async () => {
      const query = await run({ orgIds: [ORG], siteIds: [], deviceIds: [] });
      expect(query.sql).toMatch(/site_id = ANY/);
      expect(query.sql).toMatch(/device_id"? = ANY/);
    });
  });

  it('a scope without an org is refused before any query', async () => {
    const empty = { orgIds: [] };
    await expect(interfaceHistory(empty, RANGE, DEVICE, 300)).rejects.toThrow(/no org/);
    expect(() => exportSamplesPage(empty, RANGE, { after: null, limit: 1 })).toThrow(/no org/);
    await expect(
      telemetryFreshness(empty, RANGE, { deviceId: DEVICE, source: 'device_metrics', column: 'cpu_percent', bucketSeconds: 1800 }),
    ).rejects.toThrow(/no org/);
    expect(execute).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  it('telemetryFreshness reads the one device asked for', async () => {
    const query = await reads.telemetryFreshness!({ orgIds: [ORG] });
    expect(query.sql).toMatch(/device_id = \$\d/);
    expect(query.params).toContain(DEVICE);
  });
});

// interfaceHistory uses the rollup readers' scope helper (./scope), so its SQL shape differs.
describe('interfaceHistory: tenant scope and time bounds', () => {
  beforeEach(() => { execute.mockReset(); execute.mockResolvedValue([]); });

  it('filters by the org, the one device and both naive time bounds', async () => {
    const query = await interfaceHistoryQuery({ orgIds: [ORG] });
    expect(query.sql).toMatch(/dm\.org_id = \$\d+ AND dm\.device_id = \$\d+ AND d\.org_id = \$\d+/);
    expect(query.sql).toMatch(/dm\.timestamp >= \$\d+::timestamp AND dm\.timestamp < \$\d+::timestamp /);
    expect(query.sql).not.toContain('timestamptz');
    expect(query.params).toEqual([ORG, DEVICE, ORG, RANGE.from.toISOString(), RANGE.to.toISOString()]);
  });

  it('binds every org when there are several', async () => {
    const query = await interfaceHistoryQuery({ orgIds: [ORG, ORG_2] });
    expect(query.sql).toMatch(/dm\.org_id IN \(\$\d+, \$\d+\)/);
    expect(query.sql).toMatch(/d\.org_id IN \(\$\d+, \$\d+\)/);
    expect(query.params.filter((p) => p === ORG_2)).toHaveLength(2);
  });

  it('applies the site restriction in SQL', async () => {
    const query = await interfaceHistoryQuery({ orgIds: [ORG], siteIds: [SITE], deviceIds: [DEVICE] });
    expect(query.sql).toMatch(/d\.site_id = \$\d/);
    expect(query.params).toContain(SITE);
  });

  it('an empty site restriction matches nothing', async () => {
    expect((await interfaceHistoryQuery({ orgIds: [ORG], siteIds: [] })).sql).toContain('AND false');
  });

  it.each([[[]], [[ORG_2]]])('a device restriction without this device (%j) reads nothing', async (deviceIds) => {
    await expect(interfaceHistory({ orgIds: [ORG], deviceIds }, RANGE, DEVICE, 300)).resolves.toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

it.each([0, -300, 0.5, Number.NaN])('interfaceHistory refuses a bucket of %s seconds before any query', async (bucketSeconds) => {
  execute.mockReset();
  await expect(interfaceHistory({ orgIds: [ORG] }, RANGE, DEVICE, bucketSeconds)).rejects.toThrow(/positive integer/);
  expect(execute).not.toHaveBeenCalled();
});

describe('telemetryFreshness', () => {
  beforeEach(() => { execute.mockReset(); execute.mockResolvedValue([{ buckets: 7 }]); });
  const probe = { deviceId: DEVICE, bucketSeconds: 1800 };

  it('returns the number of buckets that hold a sample', async () => {
    await expect(
      telemetryFreshness({ orgIds: [ORG] }, RANGE, { ...probe, source: 'device_metrics', column: 'cpu_percent' }),
    ).resolves.toBe(7);
  });

  it.each([
    ['device_metrics', 'org_id'],
    ['device_metrics', 'top_processes'],
    ['device_process_samples', 'cpu_percent'],
    ['device_metrics', 'cpu_percent" IS NULL; --'],
  ] as const)('refuses %s.%s before any query', async (source, column) => {
    await expect(telemetryFreshness({ orgIds: [ORG] }, RANGE, { ...probe, source, column })).rejects.toThrow(
      /not an allowed telemetry column/,
    );
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('processSnapshotNearest', () => {
  it('reads the outer row\'s device, between 5 minutes before and 10 minutes after the anchor', () => {
    const { sql: text, params } = render(
      processSnapshotNearest({ deviceId: sql.raw('e.device_id'), anchor: sql.raw('e.peak_at'), dimension: sql.raw('t.dimension') }),
    );
    expect(text).toContain(
      'FROM device_process_samples s WHERE s.device_id = e.device_id'
        + ` AND s."timestamp" >= (e.peak_at AT TIME ZONE 'UTC') - interval '5 minutes'`
        + ` AND s."timestamp" <= (e.peak_at AT TIME ZONE 'UTC') + interval '10 minutes'`
        + ` ORDER BY abs(extract(epoch FROM (s."timestamp" - ((e.peak_at AT TIME ZONE 'UTC') + interval '150 seconds')))) LIMIT 1`,
    );
    expect(text).not.toContain('org_id');
    expect(params).toEqual([]);
  });
});
