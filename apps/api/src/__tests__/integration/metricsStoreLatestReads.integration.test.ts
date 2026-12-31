/**
 * The scope and the time bounds of each `metricsStore` sample reader, on real
 * Postgres (#14219). Every read runs in SYSTEM scope, where row-level security
 * hides nothing: what keeps another organization's, site's or device's rows out
 * here is the statement itself.
 */
import './setup';

import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import { deviceMetrics, deviceProcessSamples, devices } from '../../db/schema';
import {
  hasProcessSample,
  latest,
  latestSampleSelect,
  processSampleTimes,
  processSnapshot,
  recentSamples,
  sampleAverages,
  sampleSummaryByDevice,
} from '../../services/metricsStore';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const HOUR = 60 * 60_000;
const T0 = new Date(Date.now() - 12 * HOUR);
const at = (hours: number) => new Date(T0.getTime() + hours * HOUR);

let orgA: string; let orgB: string; let siteA1: string; let siteA2: string;
/** Two devices of org A, one per site, and one of org B. */
let a1: string; let a2: string; let b1: string;

const system = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const seedSample = (deviceId: string, orgId: string, timestamp: Date, cpu: number) =>
  getTestDb().insert(deviceMetrics).values({
    deviceId, orgId, timestamp, cpuPercent: cpu, ramPercent: cpu + 1, diskPercent: cpu + 2, ramUsedMb: 1, diskUsedGb: 1,
  });
const seedProcess = (deviceId: string, orgId: string, timestamp: Date, name: string) =>
  getTestDb().insert(deviceProcessSamples).values({
    deviceId, orgId, timestamp, topProcesses: [{ name, pid: 1, cpu: 1, ramMb: 1 }],
  });

beforeEach(async () => {
  const partner = await createPartner();
  orgA = (await createOrganization({ partnerId: partner.id })).id;
  orgB = (await createOrganization({ partnerId: partner.id })).id;
  siteA1 = (await createSite({ orgId: orgA })).id;
  siteA2 = (await createSite({ orgId: orgA })).id;
  const siteB = (await createSite({ orgId: orgB })).id;
  a1 = (await createDevice({ orgId: orgA, siteId: siteA1, hostname: 'a1' })).id;
  a2 = (await createDevice({ orgId: orgA, siteId: siteA2, hostname: 'a2' })).id;
  b1 = (await createDevice({ orgId: orgB, siteId: siteB, hostname: 'b1' })).id;
  for (const hour of [0, 1, 2]) {
    await seedSample(a1, orgA, at(hour), 10 + hour);
    await seedSample(a2, orgA, at(hour), 20 + hour);
    await seedSample(b1, orgB, at(hour), 90 + hour);
    await seedProcess(a1, orgA, at(hour), `p${hour}`);
  }
});

describe('latest', () => {
  const read = (scope: Parameters<typeof latest>[0], from = at(0), to = at(3)) =>
    system(async () => (await latest(scope, [a1, a2, b1], ['cpuPercent', 'diskPercent'], { from, to }))
      .map(({ timestamp: _timestamp, ...row }) => row)
      .sort((x, y) => x.cpuPercent - y.cpuPercent));

  it('returns one row per device: the newest, with the metrics asked for', async () => {
    expect(await read({ orgIds: [orgA, orgB] })).toEqual([
      { deviceId: a1, cpuPercent: 12, diskPercent: 14 },
      { deviceId: a2, cpuPercent: 22, diskPercent: 24 },
      { deviceId: b1, cpuPercent: 92, diskPercent: 94 },
    ]);
  });

  it('leaves out other organizations, sites and devices than the scope names', async () => {
    const ids = async (scope: Parameters<typeof latest>[0]) => (await read(scope)).map((row) => row.deviceId);
    expect(await ids({ orgIds: [orgA] })).toEqual([a1, a2]);
    expect(await ids({ orgIds: [orgA], siteIds: [siteA2] })).toEqual([a2]);
    expect(await ids({ orgIds: [orgA], deviceIds: [a1, b1] })).toEqual([a1]);
    expect(await ids({ orgIds: [orgA], siteIds: [] })).toEqual([]);
    expect(await ids({ orgIds: [] })).toEqual([]);
  });

  it('the window includes its start and excludes its end', async () => {
    const cpu = async (from: Date, to: Date) => (await read({ orgIds: [orgA], deviceIds: [a1] }, from, to)).map((r) => r.cpuPercent);
    expect(await cpu(at(0), at(2))).toEqual([11]);
    expect(await cpu(at(2), at(3))).toEqual([12]);
    expect(await cpu(at(2.5), at(3))).toEqual([]);
  });
});

it('latestSampleSelect reads the newest sample of the enclosing row\'s device', async () => {
  const rows = await system(() => db.execute<{ hostname: string; cpu: number | null }>(sql`
    SELECT ${devices.hostname} AS hostname, (${latestSampleSelect(devices.id, ['cpuPercent'])}) AS cpu
      FROM ${devices} ORDER BY ${devices.hostname}`));
  expect([...rows].map((row) => [row.hostname, row.cpu])).toEqual([['a1', 12], ['a2', 22], ['b1', 92]]);
});

describe('recentSamples', () => {
  const cpu = (device: Parameters<typeof recentSamples>[0], from: Date, to: Date, limit?: number) =>
    system(async () => (await recentSamples(device, { from, to }, { limit })).map((row) => row.cpuPercent));

  it('returns one device newest first, inside the window, up to the limit', async () => {
    expect(await cpu({ deviceId: a1, orgId: orgA }, at(0), at(3))).toEqual([12, 11, 10]);
    expect(await cpu({ deviceId: a1, orgId: orgA }, at(0), at(3), 2)).toEqual([12, 11]);
    expect(await cpu({ deviceId: a1, orgId: orgA }, at(0), at(2))).toEqual([11, 10]);
    expect(await cpu({ deviceId: a1, orgId: orgA }, at(1), at(3))).toEqual([12, 11]);
  });

  it('a device of another organization has no rows; with no organization the id alone decides', async () => {
    expect(await cpu({ deviceId: b1, orgId: orgA }, at(0), at(3))).toEqual([]);
    expect(await cpu({ deviceId: b1, orgId: null }, at(2), at(3))).toEqual([92]);
  });

  it('selects only the columns named', async () => {
    const rows = await system(() =>
      recentSamples({ deviceId: a1, orgId: orgA }, { from: at(2), to: at(3) }, { columns: ['timestamp', 'ramPercent'] }));
    expect(rows).toEqual([{ timestamp: at(2), ramPercent: 13 }]);
  });
});

describe('sampleAverages and sampleSummaryByDevice', () => {
  const averages = (scope: Parameters<typeof sampleAverages>[0], from = at(0), to = at(3)) =>
    system(async () => (await sampleAverages(scope, { from, to })).avgCpu);
  const summary = (scope: Parameters<typeof sampleAverages>[0], from = at(0), to = at(3)) =>
    system(async () => (await sampleSummaryByDevice(scope, { from, to })).map((r) => [r.hostname, r.avgCpu, r.maxCpu]));

  it('apply the organization, site and device restrictions before aggregating', async () => {
    expect(await averages({ orgIds: [orgA] })).toBe(16);
    expect(await averages({ orgIds: [orgA], siteIds: [siteA1] })).toBe(11);
    expect(await averages({ orgIds: [orgA], deviceIds: [a2, b1] })).toBe(21);
    expect(await averages({ orgIds: [orgA], siteIds: [] })).toBeNull();

    expect(await summary({ orgIds: [orgA] })).toEqual([['a1', 11, 12], ['a2', 21, 22]]);
    expect(await summary({ orgIds: [orgA], siteIds: [siteA1] })).toEqual([['a1', 11, 12]]);
    expect(await summary({ orgIds: [orgA], deviceIds: [a2, b1] })).toEqual([['a2', 21, 22]]);
  });

  it('the window includes its start and excludes its end', async () => {
    expect(await averages({ orgIds: [orgA], deviceIds: [a1] }, at(0), at(2))).toBe(10.5);
    expect(await summary({ orgIds: [orgA], deviceIds: [a1] }, at(1), at(2))).toEqual([['a1', 11, 11]]);
  });

  it('each column carries its own metric, and the devices come by hostname', async () => {
    const first = (await createDevice({ orgId: orgA, siteId: siteA1, hostname: 'a0' })).id;
    await seedSample(first, orgA, at(1), 40);
    const range = { from: at(0), to: at(3) };

    const rows = await system(() => sampleSummaryByDevice({ orgIds: [orgA] }, range));
    expect(rows.map((row) => row.hostname)).toEqual(['a0', 'a1', 'a2']);
    expect(rows[1]).toEqual({
      deviceId: a1, hostname: 'a1', avgCpu: 11, maxCpu: 12, avgRam: 12, maxRam: 13, avgDisk: 13, maxDisk: 14,
    });
    expect(await system(() => sampleAverages({ orgIds: [orgA], deviceIds: [a1] }, range)))
      .toEqual({ avgCpu: 11, avgRam: 12, avgDisk: 13 });
  });
});

describe('process samples', () => {
  const device = () => ({ deviceId: a1, orgId: orgA });

  it('processSnapshot takes the newest at or before the instant, of that organization only', async () => {
    const name = (d: Parameters<typeof processSnapshot>[0], when: Date) =>
      system(async () => (await processSnapshot(d, when))?.topProcesses[0]?.name);
    expect(await name(device(), at(1))).toBe('p1');
    expect(await name(device(), at(1.5))).toBe('p1');
    expect(await name(device(), at(-1))).toBeUndefined();
    expect(await name({ deviceId: a1, orgId: orgB }, at(3))).toBeUndefined();
  });

  it('hasProcessSample and processSampleTimes read that device and organization, inside the window', async () => {
    expect(await system(() => hasProcessSample(device()))).toBe(true);
    expect(await system(() => hasProcessSample({ deviceId: a2, orgId: orgA }))).toBe(false);
    expect(await system(() => hasProcessSample({ deviceId: a1, orgId: orgB }))).toBe(false);
    await seedProcess(b1, orgB, at(5 * 24), 'far-ahead');
    expect(await system(() => hasProcessSample({ deviceId: b1, orgId: orgB }))).toBe(false);

    const range = { from: at(0), to: at(2) };
    expect(await system(() => processSampleTimes(device(), range))).toEqual([at(0), at(1)]);
    expect(await system(() => processSampleTimes({ deviceId: a1, orgId: orgB }, range))).toEqual([]);
  });
});
