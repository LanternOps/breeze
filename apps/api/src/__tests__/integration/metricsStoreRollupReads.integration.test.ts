/**
 * metricsStore rollup readers and their raw fallbacks (#14216 W2a-2) on real
 * Postgres: each read applies the scope it is given and both time bounds.
 *
 * Every read runs under a PARTNER context that reaches both orgs, so row
 * security would let the other org's rows through: only the read's own org,
 * site and device filters keep them out. Values identify their device (10, 20
 * for org A's devices in sites A1 and A2, 90 for org B), so a leak or a
 * dropped restriction changes every average.
 *
 * Fixtures are written over the admin connection with timestamp literals, so
 * nothing depends on the session time zone.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  analysisRollups,
  dailyDiskRollups,
  dailyRollupAverage,
  dailyRollupAverages,
  deviceChartRawBuckets,
  deviceChartRollups,
  fleetRollupsByDevice,
  interfaceHistory,
  portalDailyNetworkVolume,
  portalRollupSeries,
  rawDailyAverage,
  rawDailyCpuRam,
  rawSeries,
  rcaRollupEvidence,
  recentRawSamples,
  rollupSeries,
  scopeOrgIds,
  type TenantScope,
} from '../../services/metricsStore';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

/** The read window: two whole UTC days. */
const FROM = '2026-11-10 00:00:00';
const TO = '2026-11-12 00:00:00';
const RANGE = { from: new Date('2026-11-10T00:00:00Z'), to: new Date('2026-11-12T00:00:00Z') };
/** Bucket starts written for every width: one before, two inside, one at the exclusive end. */
const BUCKETS = ['2026-11-09 00:00:00', FROM, '2026-11-11 00:00:00', TO];
const IN_BUCKETS = ['2026-11-10T00:00:00.000Z', '2026-11-11T00:00:00.000Z'];
const WIDTHS = [300, 3600, 86400];
const SERIES: Array<[string, string]> = [
  ['cpu', 'cpu_percent'], ['ram', 'ram_percent'], ['ram', 'ram_used_mb'], ['disk', 'disk_percent'],
  ['disk', 'disk_used_gb'], ['disk', 'disk_read_bps'], ['disk', 'disk_write_bps'],
  ['network', 'bandwidth_in_bps'], ['network', 'bandwidth_out_bps'], ['process', 'process_count'],
];

const admin = (query: ReturnType<typeof sql>) => getTestDb().execute(query);

type Fixture = {
  partnerId: string; orgA: string; orgB: string; siteA1: string; siteA2: string;
  devA1: string; devA2: string; devB: string;
};

/** Every series at every width and bucket start; p95 only on five-minute rows (a CHECK). */
async function insertRollups(orgId: string, deviceId: string, value: number): Promise<void> {
  const series = sql.join(SERIES.map(([type, name]) => sql`(${type}, ${name})`), sql`, `);
  const widths = sql.join(WIDTHS.map((width) => sql`(${width}::int)`), sql`, `);
  const buckets = sql.join(BUCKETS.map((bucket) => sql`(${bucket}::timestamp)`), sql`, `);
  await admin(sql`
    INSERT INTO metric_rollups
      (org_id, source_table, device_id, metric_type, metric_name, bucket_start, bucket_seconds,
       avg_value, min_value, max_value, p95_value, sample_count)
    SELECT ${orgId}::uuid, 'device_metrics', ${deviceId}::uuid, s.type, s.name, b.at, w.width,
           ${value}, ${value}, ${value}, CASE WHEN w.width = 300 THEN ${value}::double precision END, 12
    FROM (VALUES ${series}) AS s(type, name)
    CROSS JOIN (VALUES ${widths}) AS w(width)
    CROSS JOIN (VALUES ${buckets}) AS b(at)
  `);
}

async function insertRaw(orgId: string, deviceId: string, value: number): Promise<void> {
  for (const at of BUCKETS) {
    await admin(sql`
      INSERT INTO device_metrics
        (device_id, org_id, timestamp, cpu_percent, ram_percent, ram_used_mb, disk_percent, disk_used_gb,
         network_in_bytes, network_out_bytes, bandwidth_in_bps, bandwidth_out_bps, process_count, interface_stats)
      VALUES (${deviceId}::uuid, ${orgId}::uuid, ${at}::timestamp, ${value}, ${value}, ${value}, ${value}, ${value},
              ${value}, ${value}, ${value}, ${value}, ${value},
              ${JSON.stringify([{ name: `eth-${value}`, speed: value, inBytesPerSec: value, outBytesPerSec: value }])}::jsonb)
    `);
  }
}

async function seed(): Promise<Fixture> {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const siteA1 = await createSite({ orgId: orgA.id });
  const siteA2 = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const devA1 = await createDevice({ orgId: orgA.id, siteId: siteA1.id, hostname: 'a1' });
  const devA2 = await createDevice({ orgId: orgA.id, siteId: siteA2.id, hostname: 'a2' });
  const devB = await createDevice({ orgId: orgB.id, siteId: siteB.id, hostname: 'b' });
  for (const [org, dev, value] of [[orgA.id, devA1.id, 10], [orgA.id, devA2.id, 20], [orgB.id, devB.id, 90]] as const) {
    await insertRollups(org, dev, value);
    await insertRaw(org, dev, value);
  }
  return {
    partnerId: partner.id, orgA: orgA.id, orgB: orgB.id, siteA1: siteA1.id, siteA2: siteA2.id,
    devA1: devA1.id, devA2: devA2.id, devB: devB.id,
  };
}

/** A partner reaching both orgs: row security admits org B, so only the read's filter keeps it out. */
const asPartner = <T>(f: Fixture, fn: () => Promise<T>): Promise<T> => {
  const context: DbAccessContext = {
    scope: 'partner', orgId: null, accessibleOrgIds: [f.orgA, f.orgB], accessiblePartnerIds: [f.partnerId], userId: null,
  };
  return withDbAccessContext(context, fn);
};

const iso = (value: unknown) => new Date(value instanceof Date ? value : `${String(value).replace(' ', 'T')}Z`).toISOString();
const numbers = (rows: Array<Record<string, unknown>>, key: string) => rows.map((row) => Number(row[key]));

describe('metricsStore rollup readers: scope and bounds (#14216)', () => {
  runDb('deviceChartRollups: one device of one org, in-range buckets only', async () => {
    const f = await seed();
    const rows = await asPartner(f, () =>
      deviceChartRollups({ orgIds: [f.orgA], deviceIds: [f.devA1] }, RANGE, 3600));
    expect(rows.map((row) => iso(row.bucket))).toEqual(IN_BUCKETS);
    expect(numbers(rows, 'avgCpuPercent')).toEqual([10, 10]);
  });

  runDb('rollupSeries: a device of another org named in the list is still filtered out by org', async () => {
    const f = await seed();
    const rows = await asPartner(f, () => rollupSeries(
      { orgIds: [f.orgA], deviceIds: [f.devA1, f.devB] }, RANGE,
      { bucketSeconds: 86400, metricName: 'cpu_percent', aggregation: 'max' },
    ));
    expect(rows.map((row) => iso(row.bucket))).toEqual(IN_BUCKETS);
    expect(numbers(rows, 'value')).toEqual([10, 10]);
  });

  runDb('dailyRollupAverage: org-wide, then narrowed by site through the device', async () => {
    const f = await seed();
    const orgWide = await asPartner(f, () => dailyRollupAverage({ orgIds: [f.orgA] }, RANGE, 'cpu_percent'));
    expect(orgWide.map((row) => iso(row.timestamp))).toEqual(IN_BUCKETS);
    expect(numbers(orgWide, 'value')).toEqual([15, 15]);
    const site = await asPartner(f, () =>
      dailyRollupAverage({ orgIds: [f.orgA], siteIds: [f.siteA2] }, RANGE, 'cpu_percent'));
    expect(numbers(site, 'value')).toEqual([20, 20]);
    const none = await asPartner(f, () =>
      dailyRollupAverage({ orgIds: [f.orgA], deviceIds: [] }, RANGE, 'cpu_percent'));
    expect(none).toEqual([]);
  });

  runDb('dailyRollupAverages: per series, one org', async () => {
    const f = await seed();
    const rows = await asPartner(f, () =>
      dailyRollupAverages({ orgIds: [f.orgA], deviceIds: [f.devA2, f.devB] }, RANGE, ['cpu_percent', 'ram_percent']));
    expect(rows).toHaveLength(4);
    expect(new Set(numbers(rows, 'value'))).toEqual(new Set([20]));
    expect(new Set(rows.map((row) => iso(row.bucket)))).toEqual(new Set(IN_BUCKETS));
  });

  runDb('analysisRollups: newest first, bounded, one device', async () => {
    const f = await seed();
    const rows = await asPartner(f, () =>
      analysisRollups({ orgIds: [f.orgA], deviceIds: [f.devA1, f.devB] }, RANGE, { bucketSeconds: 3600, limit: 10 }));
    expect(rows.map((row) => iso(row.timestamp))).toEqual([...IN_BUCKETS].reverse());
    expect(numbers(rows, 'cpuPercent')).toEqual([10, 10]);
  });

  runDb('fleetRollupsByDevice: site restriction on the joined device; summary over the scope only', async () => {
    const f = await seed();
    const org = await asPartner(f, () => fleetRollupsByDevice(
      { orgIds: [f.orgA] }, RANGE, { metricName: 'cpu_percent', bucketSeconds: 300, topN: 10 }));
    expect(org.topRows.map((row) => row.deviceId).sort()).toEqual([f.devA1, f.devA2].sort());
    expect(Number(org.fleetRow?.deviceCount)).toBe(2);
    const site = await asPartner(f, () => fleetRollupsByDevice(
      { orgIds: [f.orgA], siteIds: [f.siteA1] }, RANGE, { metricName: 'cpu_percent', bucketSeconds: 300, topN: 10 }));
    expect(site.topRows.map((row) => row.deviceId)).toEqual([f.devA1]);
    expect(Number(site.topRows[0]!.totalSamples)).toBe(24); // two in-range buckets of 12
    expect(Number(site.fleetRow?.deviceCount)).toBe(1);
    // Site and device restrictions together: only devices that pass both.
    const both = await asPartner(f, () => fleetRollupsByDevice(
      { orgIds: [f.orgA], siteIds: [f.siteA1], deviceIds: [f.devA2, f.devB] }, RANGE,
      { metricName: 'cpu_percent', bucketSeconds: 300, topN: 10 }));
    expect(both.topRows).toEqual([]);
    expect(Number(both.fleetRow?.deviceCount)).toBe(0);
  });

  runDb('rcaRollupEvidence: five-minute rows of the named devices in one org, newest first', async () => {
    const f = await seed();
    const rows = await asPartner(f, () =>
      rcaRollupEvidence({ orgIds: [f.orgA], deviceIds: [f.devA1, f.devB] }, RANGE, 15));
    expect(new Set(rows.map((row) => row.deviceId))).toEqual(new Set([f.devA1]));
    expect(new Set(rows.map((row) => row.bucketSeconds))).toEqual(new Set([300]));
    expect(rows.map((row) => iso(row.bucketStart))).toEqual([
      IN_BUCKETS[1], IN_BUCKETS[1], IN_BUCKETS[1], IN_BUCKETS[0], IN_BUCKETS[0], IN_BUCKETS[0],
    ]);
  });

  runDb('dailyDiskRollups: whole days, one device', async () => {
    const f = await seed();
    const rows = await asPartner(f, () => dailyDiskRollups({ orgIds: [f.orgA], deviceIds: [f.devA2, f.devB] }, RANGE));
    expect(rows).toEqual([
      { day: '2026-11-10', usedGb: 20, percent: 20 },
      { day: '2026-11-11', usedGb: 20, percent: 20 },
    ]);
  });

  runDb('portalRollupSeries: one org, optional device', async () => {
    const f = await seed();
    const org = await asPartner(f, () => portalRollupSeries({ orgIds: [f.orgA] }, RANGE,
      { bucketSeconds: 3600, metricNames: ['cpu_percent'] }));
    expect(org.map((row) => iso(row.bucket_start))).toEqual(IN_BUCKETS);
    expect(numbers(org, 'avg_value')).toEqual([15, 15]);
    expect(numbers(org, 'max_value')).toEqual([20, 20]);
    const device = await asPartner(f, () => portalRollupSeries({ orgIds: [f.orgA], deviceIds: [f.devA1] }, RANGE,
      { bucketSeconds: 3600, metricNames: ['cpu_percent'] }));
    expect(numbers(device, 'max_value')).toEqual([10, 10]);
    const foreign = await asPartner(f, () => portalRollupSeries({ orgIds: [f.orgA], deviceIds: [f.devB] }, RANGE,
      { bucketSeconds: 3600, metricNames: ['cpu_percent'] }));
    expect(foreign).toEqual([]);
  });
});

describe('metricsStore raw fallbacks: scope and bounds (#14216)', () => {
  runDb('deviceChartRawBuckets: one device of one org, in-range samples only', async () => {
    const f = await seed();
    const rows = await asPartner(f, () =>
      deviceChartRawBuckets({ orgIds: [f.orgA], deviceIds: [f.devA1] }, RANGE, 3600));
    expect(rows.map((row) => iso(row.bucket))).toEqual(IN_BUCKETS);
    expect(numbers(rows, 'avgCpuPercent')).toEqual([10, 10]);
    const wrongOrg = await asPartner(f, () =>
      deviceChartRawBuckets({ orgIds: [f.orgB], deviceIds: [f.devA1] }, RANGE, 3600));
    expect(wrongOrg).toEqual([]);
  });

  runDb('rawSeries: org through the joined device', async () => {
    const f = await seed();
    const rows = await asPartner(f, () => rawSeries(
      { orgIds: [f.orgA], deviceIds: [f.devA1, f.devA2, f.devB] }, RANGE,
      { field: 'cpuPercent', aggregation: 'max', interval: 'day' },
    ));
    expect(rows.map((row) => iso(row.bucket))).toEqual(IN_BUCKETS);
    expect(numbers(rows, 'value')).toEqual([20, 20]);
  });

  runDb('rawDailyAverage and rawDailyCpuRam: one org, and a site through the joined device', async () => {
    const f = await seed();
    const avg = await asPartner(f, () => rawDailyAverage({ orgIds: [f.orgA] }, RANGE, 'diskPercent'));
    expect(avg.map((row) => iso(row.timestamp))).toEqual(IN_BUCKETS);
    expect(numbers(avg, 'value')).toEqual([15, 15]);
    const trends = await asPartner(f, () => rawDailyCpuRam({ orgIds: [f.orgA], siteIds: [f.siteA1] }, RANGE));
    expect(trends.map((row) => iso(row.bucket))).toEqual(IN_BUCKETS);
    expect(numbers(trends, 'cpu')).toEqual([10, 10]);
    expect(numbers(trends, 'memory')).toEqual([10, 10]);
  });

  runDb('recentRawSamples: newest first within the window, one device', async () => {
    const f = await seed();
    const rows = await asPartner(f, () => recentRawSamples({ orgIds: [f.orgA], deviceIds: [f.devA2] }, RANGE, 10));
    expect(rows.map((row) => iso(row.timestamp))).toEqual([...IN_BUCKETS].reverse());
    expect(rows.every((row) => row.deviceId === f.devA2)).toBe(true);
  });

  runDb('portalDailyNetworkVolume: one org per day', async () => {
    const f = await seed();
    const rows = await asPartner(f, () => portalDailyNetworkVolume({ orgIds: [f.orgA] }, RANGE));
    expect(rows.map((row) => iso(row.day))).toEqual(IN_BUCKETS);
    expect(numbers(rows, 'network_in_bytes')).toEqual([30, 30]);
  });

  runDb('interfaceHistory: one device of one org', async () => {
    const f = await seed();
    const rows = await asPartner(f, () => interfaceHistory({ orgIds: [f.orgA] }, RANGE, f.devA1, 3600));
    expect(rows.map((row) => [iso(row.bucket_start), row.name])).toEqual([
      [IN_BUCKETS[0], 'eth-10'], [IN_BUCKETS[1], 'eth-10'],
    ]);
    const wrongOrg = await asPartner(f, () => interfaceHistory({ orgIds: [f.orgB] }, RANGE, f.devA1, 3600));
    expect(wrongOrg).toEqual([]);
  });
});

describe('scopeOrgIds on real Postgres (#14216)', () => {
  runDb('system scope resolves to every org; a partner keeps its own list', async () => {
    const f = await seed();
    const all = await withSystemDbAccessContext(() => scopeOrgIds({ accessibleOrgIds: null }));
    expect(all).toEqual(expect.arrayContaining([f.orgA, f.orgB]));
    const scope: TenantScope = { orgIds: await asPartner(f, () => scopeOrgIds({ accessibleOrgIds: [f.orgA] })) };
    expect(scope.orgIds).toEqual([f.orgA]);
  });
});
