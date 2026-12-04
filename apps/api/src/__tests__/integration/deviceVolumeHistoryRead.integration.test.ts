/**
 * The per-volume history response (disk space over time W03, #13090, spec
 * §6.5, §7.1, §8) on real PostgreSQL under forced RLS, read in the caller's
 * org context exactly as `GET /devices/:id/disks/history` reads it.
 *
 * Fixtures are written over the admin connection with `'<day>'::date` /
 * `'<day>'::timestamp` literals (and generate_series over `timestamp`), so
 * nothing depends on the session time zone. Every history row carries its
 * volume's own device and org.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { DeviceVolumeHistory, DeviceVolumeHistoryResponse } from '@breeze/shared';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { loadDeviceVolumeHistory, resolveHistoryWindow, type HistoryWindow } from '../../services/deviceVolumeHistoryRead';
import { daysBetween } from '../../services/volumeForecast';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const GiB = 2 ** 30;
const NOW = new Date('2026-12-03T12:00:00Z');
const TODAY = '2026-12-03';

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});

const admin = (query: ReturnType<typeof sql>) => getTestDb().execute(query);

async function insertVolume(v: {
  orgId: string; deviceId: string; key: string; backing?: string | null; isOs: boolean | null; first: string; last: string;
}): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_volumes
      (org_id, device_id, volume_key, mount_point, fs_type, backing_device, is_os_volume, first_recorded_on, last_recorded_on)
    VALUES (${v.orgId}::uuid, ${v.deviceId}::uuid, ${v.key}, ${v.key}, 'NTFS', ${v.backing ?? null}, ${v.isOs},
            ${v.first}::date, ${v.last}::date)
    RETURNING id::text
  `);
  return row!.id;
}

/**
 * One history row per day in [from, to], `total` GiB, in use `start + slope·k` GiB where k counts days
 * from `origin`.
 */
async function insertDays(r: {
  orgId: string; deviceId: string; volumeId: string; from: string; to: string;
  totalGiB: number; origin: string; start: number; slope: number;
}): Promise<void> {
  await admin(sql`
    INSERT INTO device_volume_usage_daily
      (org_id, device_id, volume_id, sample_day, observed_at, total_bytes, used_bytes, free_bytes)
    SELECT ${r.orgId}::uuid, ${r.deviceId}::uuid, ${r.volumeId}::uuid, d::date,
           (d + interval '1 hour') AT TIME ZONE 'UTC',
           round(${r.totalGiB}::numeric * ${GiB})::bigint,
           round((${r.start}::numeric + ${r.slope}::numeric * (d::date - ${r.origin}::date)) * ${GiB})::bigint,
           round((${r.totalGiB}::numeric - ${r.start}::numeric - ${r.slope}::numeric * (d::date - ${r.origin}::date)) * ${GiB})::bigint
    FROM generate_series(${r.from}::timestamp, ${r.to}::timestamp, interval '1 day') AS d
  `);
}

/** Daily disk rollups giving in use `120 + 0.5·k` GiB of 238 (k from 2026-09-01). */
async function insertSystemRollups(orgId: string, deviceId: string, from: string, to: string): Promise<void> {
  await admin(sql`
    INSERT INTO metric_rollups
      (org_id, source_table, device_id, metric_type, metric_name, bucket_start, bucket_seconds, avg_value, sample_count)
    SELECT ${orgId}::uuid, 'device_metrics', ${deviceId}::uuid, 'disk', m.name, d, 86400,
           CASE m.name
             WHEN 'disk_used_gb' THEN 120 + 0.5 * (d::date - DATE '2026-09-01')
             ELSE (120 + 0.5 * (d::date - DATE '2026-09-01')) / 238.0 * 100
           END,
           96
    FROM generate_series(${from}::timestamp, ${to}::timestamp, interval '1 day') AS d
    CROSS JOIN (VALUES ('disk_used_gb'), ('disk_percent')) AS m(name)
  `);
}

async function seedWindows() {
  const partner = await createPartner();
  const orgA = (await createOrganization({ partnerId: partner.id })).id;
  const orgB = (await createOrganization({ partnerId: partner.id })).id;
  const siteA = (await createSite({ orgId: orgA })).id;
  const deviceId = (await createDevice({ orgId: orgA, siteId: siteA })).id; // os_type windows

  // C:\ the system drive: recorded 2026-11-20 .. today; rollups 2026-09-01 .. 2026-11-25 overlap six recorded days.
  const c = await insertVolume({ orgId: orgA, deviceId, key: 'C:\\', isOs: true, first: '2026-11-20', last: TODAY });
  await insertDays({ orgId: orgA, deviceId, volumeId: c, from: '2026-11-20', to: TODAY, totalGiB: 238, origin: '2026-09-01', start: 120, slope: 0.5 });
  await insertSystemRollups(orgA, deviceId, '2026-09-01', '2026-11-25');
  // Today's free on C:\: in use 120 + 0.5·93 = 166.5 GiB.
  await admin(sql`
    INSERT INTO device_disks (device_id, org_id, mount_point, fs_type, total_gb, used_gb, free_gb, used_percent, is_os_volume)
    VALUES (${deviceId}::uuid, ${orgA}::uuid, 'C:\\', 'NTFS', 238, 166.5, 71.5, 69.96, true)
  `);

  // D:\ recorded 2026-11-25 .. 2026-12-02, no device_disks row (unplugged since).
  const d = await insertVolume({ orgId: orgA, deviceId, key: 'D:\\', isOs: false, first: '2026-11-25', last: '2026-12-02' });
  await insertDays({ orgId: orgA, deviceId, volumeId: d, from: '2026-11-25', to: '2026-12-02', totalGiB: 500, origin: '2026-11-25', start: 100, slope: 1 });

  // E:\ seen once, long ago.
  const e = await insertVolume({ orgId: orgA, deviceId, key: 'E:\\', isOs: null, first: '2026-08-01', last: '2026-08-01' });
  await insertDays({ orgId: orgA, deviceId, volumeId: e, from: '2026-08-01', to: '2026-08-01', totalGiB: 64, origin: '2026-08-01', start: 10, slope: 0 });

  return { orgA, orgB, siteA, deviceId, c, d, e };
}

const read = (orgId: string, deviceId: string, window: HistoryWindow, osType: unknown = 'windows') =>
  withDbAccessContext(orgContext(orgId), () => loadDeviceVolumeHistory({ id: deviceId, orgId, osType }, window, NOW));

const win = (q: Parameters<typeof resolveHistoryWindow>[0] = {}) => resolveHistoryWindow(q, TODAY);
const byKey = (res: DeviceVolumeHistoryResponse, key: string): DeviceVolumeHistory => {
  const v = res.data.find((x) => x.volumeKey === key);
  if (!v) throw new Error(`no volume ${key}`);
  return v;
};

const isFiniteNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/**
 * What the web Storage card's parser (#13111) requires of the serialised
 * response, plus the ordering and finiteness rules it relies on.
 */
function assertCardContract(res: DeviceVolumeHistoryResponse): void {
  const json = JSON.parse(JSON.stringify(res)) as Record<string, unknown>;
  // Nothing was lost in serialisation (NaN and Infinity become null, a bigint would throw).
  expect(json).toEqual(res);
  expect(typeof json.startDate).toBe('string');
  expect(typeof json.endDate).toBe('string');
  const data = json.data as Array<Record<string, unknown>>;
  expect(Array.isArray(data)).toBe(true);
  expect(data.length).toBeGreaterThan(0); // otherwise every check below is vacuous
  expect(data[0]!.isSystemVolume).toBe(true); // every fixture device here has a system volume
  const ids = new Set(data.map((v) => v.volumeId));
  for (const [i, v] of data.entries()) {
    for (const k of ['volumeId', 'volumeKey', 'mountPoint', 'firstRecordedOn', 'lastRecordedOn']) expect(typeof v[k]).toBe('string');
    if (v.isSystemVolume === true) expect(i).toBe(0);
    const current = v.current as Record<string, unknown> | null;
    if (current !== null) {
      expect(isFiniteNumber(current.totalBytes)).toBe(true);
      expect(isFiniteNumber(current.usedBytes)).toBe(true);
      expect(isFiniteNumber(current.freeBytes)).toBe(true);
    }
    const series = v.series as Array<Record<string, unknown>>;
    for (const [j, p] of series.entries()) {
      expect(typeof p.day).toBe('string');
      expect(isFiniteNumber(p.freeBytes)).toBe(true);
      for (const k of ['totalBytes', 'usedBytes']) expect(p[k] === null || isFiniteNumber(p[k])).toBe(true);
      if (p.estimated === true) {
        expect(p.totalBytes).toBeNull();
        expect(p.usedBytes).toBeNull();
      }
      if (j > 0) expect((series[j - 1]!.day as string) < (p.day as string)).toBe(true); // ascending, no day twice
    }
    const forecast = v.forecast as Record<string, unknown> | null;
    if (forecast !== null) {
      expect(typeof forecast.state).toBe('string');
      for (const [k, val] of Object.entries(forecast)) {
        if (typeof val === 'number') expect(Number.isFinite(val), k).toBe(true);
      }
      if (forecast.state === 'growing') {
        expect(typeof forecast.projectedFullOn).toBe('string');
        expect(isFiniteNumber(forecast.paceBytesPerDay)).toBe(true);
      }
      if (forecast.state === 'insufficient_history') expect(isFiniteNumber(forecast.daysUntilTrend)).toBe(true);
    }
    if (v.sharesCapacityWith !== null) expect(ids.has(v.sharesCapacityWith)).toBe(true);
  }
}

describe('loadDeviceVolumeHistory (GET /devices/:id/disks/history)', () => {
  runDb('orders the system volume first and marks it', async () => {
    const s = await seedWindows();
    const res = await read(s.orgA, s.deviceId, win());
    expect(res.data.map((v) => v.volumeKey)).toEqual(['C:\\', 'D:\\', 'E:\\']);
    expect(res.data.map((v) => v.isSystemVolume)).toEqual([true, false, false]);
    expect(res.data.map((v) => v.volumeId)).toEqual([s.c, s.d, s.e]);
    expect(res).toMatchObject({ startDate: '2026-09-05', endDate: TODAY });
    assertCardContract(res);
  });

  runDb('series: estimated days before first_recorded_on, recorded days after, no day twice', async () => {
    const s = await seedWindows();
    const c = byKey(await read(s.orgA, s.deviceId, win({ range: '90d' })), 'C:\\');
    expect(c.series[0]!.day).toBe('2026-09-05');
    expect(c.series[c.series.length - 1]!.day).toBe(TODAY);
    expect(c.series).toHaveLength(90);
    const estimated = c.series.filter((p) => p.estimated);
    expect(estimated).toHaveLength(76);                                  // 2026-09-05 .. 2026-11-19
    expect(estimated[estimated.length - 1]!.day).toBe('2026-11-19');
    for (const p of estimated) expect(p).toMatchObject({ totalBytes: null, usedBytes: null });
    // Days the rollups and the recorded history both cover appear once, as recorded.
    for (const day of ['2026-11-20', '2026-11-25']) {
      const hits = c.series.filter((p) => p.day === day);
      expect(hits).toHaveLength(1);
      expect(hits[0]!.estimated).toBe(false);
    }
    // A legacy day's estimate is today's figure scale: 238 − (120 + 0.5·4) GiB free on 2026-09-05.
    expect(c.series[0]!.freeBytes / GiB).toBeCloseTo(116, 3);
    // A recorded day carries all three figures, as numbers.
    expect(c.series.find((p) => p.day === TODAY)).toEqual({
      day: TODAY, totalBytes: 238 * GiB, usedBytes: 166.5 * GiB, freeBytes: 71.5 * GiB, estimated: false,
    });
    expect(c.current).toEqual({ totalBytes: 238 * GiB, usedBytes: 166.5 * GiB, freeBytes: 71.5 * GiB });
    expect(c.firstRecordedOn).toBe('2026-11-20');
    expect(c.lastRecordedOn).toBe(TODAY);
  });

  runDb('the system-drive forecast uses legacy days while recorded days are too few, and excludes today', async () => {
    const s = await seedWindows();
    const c = byKey(await read(s.orgA, s.deviceId, win()), 'C:\\');
    // 77 legacy days from 2026-09-04 + 13 recorded days (2026-11-20 .. 2026-12-02); today is not counted.
    expect(c.forecast).toMatchObject({ state: 'growing', usesEstimatedHistory: true, basisDays: 90 });
    expect(c.forecast!.paceBytesPerDay! / GiB).toBeCloseTo(0.5, 3);
    // 71.5 GiB free at 0.5 GiB a day: 143 days (±1: the legacy estimates carry float rounding).
    expect(Math.abs(daysBetween('2027-04-25', c.forecast!.projectedFullOn!))).toBeLessThanOrEqual(1);
    expect(c.sharesCapacityWith).toBeNull();
  });

  runDb('an off-trend reading today shows in the series but does not move the forecast', async () => {
    const s = await seedWindows();
    const before = byKey(await read(s.orgA, s.deviceId, win()), 'C:\\').forecast;
    // 20 GiB more in use today than the line.
    await admin(sql`
      UPDATE device_volume_usage_daily
      SET used_bytes = used_bytes + ${20 * GiB}, free_bytes = free_bytes - ${20 * GiB}
      WHERE volume_id = ${s.c}::uuid AND sample_day = ${TODAY}::date
    `);
    const c = byKey(await read(s.orgA, s.deviceId, win()), 'C:\\');
    expect(c.series.find((p) => p.day === TODAY)).toMatchObject({ usedBytes: 186.5 * GiB, freeBytes: 51.5 * GiB });
    expect(c.forecast).toEqual(before);
  });

  runDb('legacy days estimating more free space than today\'s capacity stay on the chart but leave the forecast', async () => {
    const s = await seedWindows();
    // The system drive is now a 60 GiB disk; every legacy estimate (78 to 116 GiB free) exceeds it.
    await admin(sql`
      UPDATE device_disks SET total_gb = 60, used_gb = 50, free_gb = 10
      WHERE device_id = ${s.deviceId}::uuid AND mount_point = 'C:\\'
    `);
    const res = await read(s.orgA, s.deviceId, win());
    const c = byKey(res, 'C:\\');
    expect(c.current).toEqual({ totalBytes: 60 * GiB, usedBytes: 50 * GiB, freeBytes: 10 * GiB });
    // 13 completed recorded days alone: 8 weekly differences, legacy not used.
    expect(c.forecast).toMatchObject({ state: 'insufficient_history', usesEstimatedHistory: false, basisDays: 13, daysUntilTrend: 6 });
    const estimated = c.series.filter((p) => p.estimated);
    expect(estimated).toHaveLength(76);
    expect(estimated.every((p) => p.freeBytes > 0)).toBe(true);
    assertCardContract(res);
  });

  runDb('the forecast does not depend on the chart window', async () => {
    const s = await seedWindows();
    const ninety = byKey(await read(s.orgA, s.deviceId, win()), 'C:\\').forecast;
    const past = await read(s.orgA, s.deviceId, win({ startDate: '2026-10-01', endDate: '2026-10-31' }));
    expect(byKey(past, 'C:\\').forecast).toEqual(ninety);
    expect(byKey(past, 'C:\\').series).toHaveLength(31);
    expect(byKey(past, 'C:\\').series.every((p) => p.estimated)).toBe(true);
    expect(byKey(past, 'D:\\').series).toEqual([]);
    expect(past).toMatchObject({ startDate: '2026-10-01', endDate: '2026-10-31' });
    const month = await read(s.orgA, s.deviceId, win({ range: '30d' }));
    expect(byKey(month, 'C:\\').forecast).toEqual(ninety);
    expect(byKey(month, 'C:\\').series[0]!.day).toBe('2026-11-04');
    assertCardContract(past);
    assertCardContract(month);
  });

  runDb('a volume with no device_disks row keeps its history and forecast', async () => {
    const s = await seedWindows();
    const d = byKey(await read(s.orgA, s.deviceId, win()), 'D:\\');
    expect(d.current).toBeNull();
    expect(d.series).toHaveLength(8);
    expect(d.series.every((p) => !p.estimated && p.totalBytes === 500 * GiB)).toBe(true);
    // 8 consecutive days give 3 weekly differences (2026-11-30, 12-01, 12-02): 11 more needed.
    expect(d.forecast).toMatchObject({ state: 'insufficient_history', daysUntilTrend: 11, basisDays: 8, usesEstimatedHistory: false });
  });

  runDb('a volume last seen over 90 days ago is stale, not gathering history', async () => {
    const s = await seedWindows();
    const e = byKey(await read(s.orgA, s.deviceId, win()), 'E:\\');
    expect(e.series).toEqual([]);
    expect(e.current).toBeNull();
    expect(e.forecast?.state).toBe('stale');
  });

  runDb('range all starts at the earliest day present', async () => {
    const s = await seedWindows();
    const res = await read(s.orgA, s.deviceId, win({ range: 'all' }));
    expect(res).toMatchObject({ startDate: '2026-08-01', endDate: TODAY });
    expect(byKey(res, 'E:\\').series.map((p) => p.day)).toEqual(['2026-08-01']);
    // The legacy series reaches back to the first rollup.
    expect(byKey(res, 'C:\\').series[0]).toMatchObject({ day: '2026-09-01', estimated: true });
    assertCardContract(res);
  });

  runDb('a device with no recorded history returns no volumes and the requested window', async () => {
    const s = await seedWindows();
    const bare = (await createDevice({ orgId: s.orgA, siteId: s.siteA })).id;
    expect(await read(s.orgA, bare, win())).toEqual({ data: [], startDate: '2026-09-05', endDate: TODAY });
    expect(await read(s.orgA, bare, win({ range: 'all' }))).toEqual({ data: [], startDate: TODAY, endDate: TODAY });
  });

  runDb('APFS: one forecast per container on a Mac', async () => {
    const s = await seedWindows();
    const mac = (await createDevice({ orgId: s.orgA, siteId: s.siteA })).id;
    await admin(sql`UPDATE devices SET os_type = 'macos' WHERE id = ${mac}::uuid`);
    const data = await insertVolume({ orgId: s.orgA, deviceId: mac, key: '/System/Volumes/Data', backing: '/dev/disk3s5', isOs: null, first: '2026-11-01', last: TODAY });
    const root = await insertVolume({ orgId: s.orgA, deviceId: mac, key: '/', backing: '/dev/disk3s1s1', isOs: null, first: '2026-11-01', last: TODAY });
    for (const volumeId of [data, root]) {
      await insertDays({ orgId: s.orgA, deviceId: mac, volumeId, from: '2026-11-01', to: TODAY, totalGiB: 460, origin: '2026-11-01', start: 200, slope: 1 });
    }
    const res = await read(s.orgA, mac, win(), 'macos');
    expect(res.data.map((v) => v.volumeKey)).toEqual(['/System/Volumes/Data', '/']);
    const [dataVol, rootVol] = res.data;
    expect(dataVol).toMatchObject({ volumeId: data, isSystemVolume: true, sharesCapacityWith: null });
    expect(dataVol!.forecast?.state).toBe('growing');
    expect(rootVol).toMatchObject({ volumeId: root, isSystemVolume: false, forecast: null, sharesCapacityWith: data });
    expect(rootVol!.series.length).toBeGreaterThan(0);
    assertCardContract(res);
  });

  runDb('runs under the caller\'s org context: another org sees no volumes', async () => {
    const s = await seedWindows();
    expect(await read(s.orgB, s.deviceId, win())).toEqual({ data: [], startDate: '2026-09-05', endDate: TODAY });
    // Even when the caller names the device's real org, the org B context reads nothing.
    const asB = await withDbAccessContext(orgContext(s.orgB), () =>
      loadDeviceVolumeHistory({ id: s.deviceId, orgId: s.orgA, osType: 'windows' }, win(), NOW));
    expect(asB.data).toEqual([]);
  });
});
