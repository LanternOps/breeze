/**
 * The nightly stored volume forecast (disk space over time W03a, #13090, C4)
 * on real PostgreSQL under forced RLS: `computeOrgVolumeForecasts` run with no
 * context held, exactly as the worker runs it.
 *
 * Fixtures are written over the admin connection with `'<day>'::date` /
 * `'<day>'::timestamp` literals and generate_series over `timestamp`, so
 * nothing depends on the session time zone. `TODAY` is fixed and passed to the
 * job and to the device page's read alike.
 */
import './setup';

import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { withDbAccessContext, withSystemDbAccessContext, db, type DbAccessContext } from '../../db';
import { loadDeviceVolumeHistory, resolveHistoryWindow } from '../../services/deviceVolumeHistoryRead';
import { addDays, daysBetween } from '../../services/volumeForecast';
import {
  __resetVolumeForecastHooksForTests,
  computeOrgVolumeForecasts,
  FORECAST_DEVICE_CHUNK,
  onVolumeForecastsComputed,
} from '../../services/volumeForecastRun';
import { clearStatementFaults, failStatementsOn, failWritesOn } from './caughtQueryFaults';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const GiB = 2 ** 30;
const TODAY = '2026-12-03';
const NOW = new Date('2026-12-03T12:00:00Z');
const ago = (n: number) => addDays(TODAY, -n);

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});

const admin = (query: ReturnType<typeof sql>) => getTestDb().execute(query);

afterEach(async () => {
  try {
    await clearStatementFaults();
  } finally {
    __resetVolumeForecastHooksForTests();
  }
});

async function org(type?: 'unassigned_pool') {
  const partner = await createPartner();
  const orgId = (await createOrganization({ partnerId: partner.id, ...(type ? { type } : {}) })).id;
  const siteId = (await createSite({ orgId })).id;
  return { orgId, siteId };
}

async function device(o: { orgId: string; siteId: string }, osType: 'windows' | 'macos' = 'windows'): Promise<string> {
  const id = (await createDevice(o)).id;
  if (osType !== 'windows') await admin(sql`UPDATE devices SET os_type = ${osType}::os_type WHERE id = ${id}::uuid`);
  return id;
}

/**
 * A catalog row and one history row per day from `fromAgo` to `toAgo` (inclusive, `fromAgo >= toAgo`):
 * capacity `totalGiB`, in use `startGiB + slopeGiB·k` where k counts days since `fromAgo`.
 */
async function volume(v: {
  orgId: string; deviceId: string; key: string; isOs?: boolean | null; backing?: string | null;
  fromAgo: number; toAgo: number; totalGiB?: number; startGiB?: number; slopeGiB?: number;
}): Promise<string> {
  const from = ago(v.fromAgo);
  const to = ago(v.toAgo);
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_volumes
      (org_id, device_id, volume_key, mount_point, fs_type, backing_device, is_os_volume, first_recorded_on, last_recorded_on)
    VALUES (${v.orgId}::uuid, ${v.deviceId}::uuid, ${v.key}, ${v.key}, 'NTFS', ${v.backing ?? null}, ${v.isOs ?? null},
            ${from}::date, ${to}::date)
    RETURNING id::text
  `);
  const id = row!.id;
  const total = v.totalGiB ?? 256;
  const start = v.startGiB ?? 100;
  const slope = v.slopeGiB ?? 1;
  await admin(sql`
    INSERT INTO device_volume_usage_daily
      (org_id, device_id, volume_id, sample_day, observed_at, total_bytes, used_bytes, free_bytes)
    SELECT ${v.orgId}::uuid, ${v.deviceId}::uuid, ${id}::uuid, d::date,
           (d + interval '1 hour') AT TIME ZONE 'UTC',
           round(${total}::numeric * ${GiB})::bigint,
           round((${start}::numeric + ${slope}::numeric * (d::date - ${from}::date)) * ${GiB})::bigint,
           round((${total}::numeric - ${start}::numeric - ${slope}::numeric * (d::date - ${from}::date)) * ${GiB})::bigint
    FROM generate_series(${from}::timestamp, ${to}::timestamp, interval '1 day') AS d
  `);
  return id;
}

/** Daily system-drive rollups from `fromAgo` to `toAgo`: in use `startGiB + slopeGiB·k` of `totalGiB`. */
async function legacyDays(r: {
  orgId: string; deviceId: string; fromAgo: number; toAgo: number; totalGiB: number; startGiB: number; slopeGiB: number;
}): Promise<void> {
  const from = ago(r.fromAgo);
  await admin(sql`
    INSERT INTO metric_rollups
      (org_id, source_table, device_id, metric_type, metric_name, bucket_start, bucket_seconds, avg_value, sample_count)
    SELECT ${r.orgId}::uuid, 'device_metrics', ${r.deviceId}::uuid, 'disk', m.name, d, 86400,
           CASE m.name
             WHEN 'disk_used_gb' THEN ${r.startGiB}::numeric + ${r.slopeGiB}::numeric * (d::date - ${from}::date)
             ELSE (${r.startGiB}::numeric + ${r.slopeGiB}::numeric * (d::date - ${from}::date)) / ${r.totalGiB}::numeric * 100
           END,
           96
    FROM generate_series(${from}::timestamp, ${ago(r.toAgo)}::timestamp, interval '1 day') AS d
    CROSS JOIN (VALUES ('disk_used_gb'), ('disk_percent')) AS m(name)
  `);
}

async function diskRow(orgId: string, deviceId: string, mount: string, totalGb: number, freeGb: number): Promise<void> {
  await admin(sql`
    INSERT INTO device_disks (device_id, org_id, mount_point, fs_type, total_gb, used_gb, free_gb, used_percent, is_os_volume)
    VALUES (${deviceId}::uuid, ${orgId}::uuid, ${mount}, 'NTFS', ${totalGb}, ${totalGb - freeGb}, ${freeGb},
            ${((totalGb - freeGb) / totalGb) * 100}, false)
  `);
}

/** A stored forecast from an earlier night. */
async function seedForecast(volumeId: string): Promise<void> {
  await admin(sql`
    UPDATE device_volumes SET forecast_state = 'growing', pace_bytes_per_day = 12345.5,
      projected_full_on = '2027-06-01'::date, earliest_full_on = '2027-05-01'::date, forecast_basis_days = 40,
      forecast_uses_estimated = false, forecast_computed_for = ${ago(1)}::date,
      forecast_total_bytes = 1000, forecast_free_bytes = 400
    WHERE id = ${volumeId}::uuid
  `);
}

interface ForecastRow {
  forecastState: string | null;
  paceBytesPerDay: number | null;
  projectedFullOn: string | null;
  earliestFullOn: string | null;
  forecastBasisDays: number | null;
  forecastUsesEstimated: boolean | null;
  forecastComputedFor: string | null;
  forecastTotalBytes: number | null;
  forecastFreeBytes: number | null;
  xmin: string;
  updatedAt: string;
}

async function forecastRow(volumeId: string): Promise<ForecastRow> {
  const [r] = await getTestDb().execute<Record<string, unknown>>(sql`
    SELECT forecast_state, pace_bytes_per_day, projected_full_on::text, earliest_full_on::text, forecast_basis_days,
           forecast_uses_estimated, forecast_computed_for::text, forecast_total_bytes::text, forecast_free_bytes::text,
           xmin::text, updated_at::text
    FROM device_volumes WHERE id = ${volumeId}::uuid
  `);
  if (!r) throw new Error(`no volume ${volumeId}`);
  const num = (x: unknown) => (x === null ? null : Number(x));
  return {
    forecastState: r.forecast_state as string | null,
    paceBytesPerDay: num(r.pace_bytes_per_day),
    projectedFullOn: r.projected_full_on as string | null,
    earliestFullOn: r.earliest_full_on as string | null,
    forecastBasisDays: num(r.forecast_basis_days),
    forecastUsesEstimated: r.forecast_uses_estimated as boolean | null,
    forecastComputedFor: r.forecast_computed_for as string | null,
    forecastTotalBytes: num(r.forecast_total_bytes),
    forecastFreeBytes: num(r.forecast_free_bytes),
    xmin: r.xmin as string,
    updatedAt: r.updated_at as string,
  };
}

const NINE_NULL = {
  forecastState: null, paceBytesPerDay: null, projectedFullOn: null, earliestFullOn: null, forecastBasisDays: null,
  forecastUsesEstimated: null, forecastComputedFor: null, forecastTotalBytes: null, forecastFreeBytes: null,
};

/**
 * The device page's forecast (`GET /devices/:id/disks/history` with its default window, read in the
 * org's context) against the stored columns, for every volume. Returns how many stored forecasts matched.
 */
async function expectParity(orgId: string, deviceId: string, osType: 'windows' | 'macos'): Promise<number> {
  const page = await withDbAccessContext(orgContext(orgId), () =>
    loadDeviceVolumeHistory({ id: deviceId, orgId, osType }, resolveHistoryWindow({}, TODAY), NOW));
  let matched = 0;
  for (const v of page.data) {
    const row = await forecastRow(v.volumeId);
    if (row.forecastState === null) continue;
    expect(v.forecast, v.volumeKey).not.toBeNull();
    expect({
      state: row.forecastState,
      paceBytesPerDay: row.paceBytesPerDay,
      projectedFullOn: row.projectedFullOn,
      earliestFullOn: row.earliestFullOn,
      basisDays: row.forecastBasisDays,
      usesEstimatedHistory: row.forecastUsesEstimated,
    }, v.volumeKey).toEqual({
      state: v.forecast!.state,
      paceBytesPerDay: v.forecast!.paceBytesPerDay,
      projectedFullOn: v.forecast!.projectedFullOn,
      earliestFullOn: v.forecast!.earliestFullOn,
      basisDays: v.forecast!.basisDays,
      usesEstimatedHistory: v.forecast!.usesEstimatedHistory,
    });
    if (v.current) {
      expect(row.forecastTotalBytes, v.volumeKey).toBe(v.current.totalBytes);
      expect(row.forecastFreeBytes, v.volumeKey).toBe(v.current.freeBytes);
    }
    matched++;
  }
  return matched;
}

describe('computeOrgVolumeForecasts', () => {
  runDb('stores a growing forecast for a volume recorded every day', async () => {
    const a = await org();
    const dev = await device(a);
    // C: 31 days, 256 GiB, in use 156 GiB at ago 30 rising 1 GiB a day (186 GiB today).
    const c = await volume({ ...a, deviceId: dev, key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0, startGiB: 156 });
    // device_disks says 69.5 GiB free: the current value comes from here, not from today's history row (70).
    await diskRow(a.orgId, dev, 'C:\\', 256, 69.5);
    // A second device whose D: has no device_disks row: current = its latest row, today's included.
    const dev2 = await device(a);
    const d = await volume({ ...a, deviceId: dev2, key: 'D:\\', fromAgo: 20, toAgo: 0, totalGiB: 100, startGiB: 50, slopeGiB: 0.5 });
    const before = await forecastRow(c);

    const result = await computeOrgVolumeForecasts(a.orgId, TODAY);

    const row = await forecastRow(c);
    expect(row.forecastState).toBe('growing');
    expect(Math.abs(row.paceBytesPerDay! / GiB - 1)).toBeLessThan(0.01);
    expect(Math.abs(daysBetween(TODAY, row.projectedFullOn!) - 69.5)).toBeLessThanOrEqual(1);
    expect(row.forecastComputedFor).toBe(TODAY);
    expect(row.forecastUsesEstimated).toBe(false);
    expect(row.forecastTotalBytes).toBe(256 * GiB);
    expect(row.forecastFreeBytes).toBe(69.5 * GiB);
    expect(row.updatedAt).toBe(before.updatedAt);

    const dRow = await forecastRow(d);
    expect(dRow.forecastState).not.toBeNull();
    expect(dRow.forecastTotalBytes).toBe(100 * GiB);
    expect(dRow.forecastFreeBytes).toBe(40 * GiB); // 100 − (50 + 0.5·20), today's row

    expect(result).toEqual({ computed: 2, cleared: 0 });
  });

  runDb('clears a volume that no longer qualifies, and does not write one that never had a forecast', async () => {
    const a = await org();
    const dev = await device(a);
    const e = await volume({ ...a, deviceId: dev, key: 'E:\\', fromAgo: 13, toAgo: 1 });          // 13 days
    await seedForecast(e);
    const f = await volume({ ...a, deviceId: dev, key: 'F:\\', fromAgo: 30, toAgo: 17 });         // 14 days, oldest on the window's edge
    const g = await volume({ ...a, deviceId: dev, key: 'G:\\', fromAgo: 13, toAgo: 1 });          // 13 days, never had one
    const h = await volume({ ...a, deviceId: dev, key: 'H:\\', fromAgo: 31, toAgo: 18 });         // 14 rows, one before the window
    const i = await volume({ ...a, deviceId: dev, key: 'I:\\', fromAgo: 13, toAgo: 0 });          // 14 rows, one of them today
    const gBefore = await forecastRow(g);

    const result = await computeOrgVolumeForecasts(a.orgId, TODAY);

    expect(await forecastRow(e)).toMatchObject(NINE_NULL);
    expect((await forecastRow(f)).forecastState).not.toBeNull();
    expect((await forecastRow(g)).xmin).toBe(gBefore.xmin);
    expect((await forecastRow(h)).forecastState).toBeNull();
    expect((await forecastRow(i)).forecastState).toBeNull();
    expect(result).toEqual({ computed: 1, cleared: 1 });
  });

  runDb('stores one forecast per APFS container', async () => {
    const a = await org();
    const mac = await device(a, 'macos');
    const root = await volume({ ...a, deviceId: mac, key: '/', backing: 'disk3s1', fromAgo: 29, toAgo: 0 });
    await seedForecast(root);
    const data = await volume({ ...a, deviceId: mac, key: '/System/Volumes/Data', backing: 'disk3s5', fromAgo: 29, toAgo: 0 });

    await computeOrgVolumeForecasts(a.orgId, TODAY);

    expect((await forecastRow(data)).forecastState).toBe('growing');
    expect(await forecastRow(root)).toMatchObject(NINE_NULL);
    expect(await expectParity(a.orgId, mac, 'macos')).toBe(1);
  });

  runDb('uses legacy system-drive days only while recorded days cannot stand alone, as the device page does', async () => {
    const a = await org();
    // N consecutive completed days give N − 5 weekly differences; legacy joins below MIN_WEEKLY_DIFFS (14).
    const cases = [
      { completed: 16, estimated: true },
      { completed: 18, estimated: true },   // 13 differences
      { completed: 19, estimated: false },  // 14 differences
      { completed: 30, estimated: false },
    ];
    const seeded: Array<{ dev: string; c: string; estimated: boolean }> = [];
    for (const k of cases) {
      const dev = await device(a);
      // Recorded from ago `completed` to today, in use 150 + 1·k GiB of 256; legacy for 60 days before that.
      const c = await volume({ ...a, deviceId: dev, key: 'C:\\', isOs: true, fromAgo: k.completed, toAgo: 0, startGiB: 150 });
      await legacyDays({ ...a, deviceId: dev, fromAgo: k.completed + 60, toAgo: k.completed + 1, totalGiB: 256, startGiB: 90, slopeGiB: 1 });
      seeded.push({ dev, c, estimated: k.estimated });
    }
    // A non-system volume never takes legacy days.
    const dOnly = await volume({ ...a, deviceId: seeded[0]!.dev, key: 'D:\\', fromAgo: 16, toAgo: 0 });

    await computeOrgVolumeForecasts(a.orgId, TODAY);

    for (const [n, s] of seeded.entries()) {
      const row = await forecastRow(s.c);
      expect(row.forecastUsesEstimated, `${s.estimated}`).toBe(s.estimated);
      expect(row.forecastState).not.toBe('insufficient_history');
      expect(await expectParity(a.orgId, s.dev, 'windows')).toBe(n === 0 ? 2 : 1); // the first device also has D:
    }
    expect((await forecastRow(dOnly)).forecastUsesEstimated).toBe(false);
  });

  runDb('the stored forecast matches the device page\'s forecast', async () => {
    const a = await org();
    const dev = await device(a);
    await volume({ ...a, deviceId: dev, key: 'C:\\', isOs: true, fromAgo: 60, toAgo: 0, startGiB: 120, slopeGiB: 0.7 });
    await diskRow(a.orgId, dev, 'C:\\', 256, 90.25);
    // A sawtooth-ish second volume, and one unplugged a week ago (stale).
    await volume({ ...a, deviceId: dev, key: 'D:\\', fromAgo: 45, toAgo: 0, totalGiB: 2000, startGiB: 900, slopeGiB: -0.3 });
    await volume({ ...a, deviceId: dev, key: 'E:\\', fromAgo: 40, toAgo: 9, totalGiB: 64, startGiB: 10, slopeGiB: 0.1 });
    // Two disk rows normalising to one volume: the device page keeps the first by (mount_point, id).
    await diskRow(a.orgId, dev, 'd:/', 2000, 1000);
    await diskRow(a.orgId, dev, 'D:\\', 2000, 1100);
    // Stored states with null pace and dates must round-trip too: a flat volume and a young one.
    await volume({ ...a, deviceId: dev, key: 'F:\\', fromAgo: 40, toAgo: 0, totalGiB: 500, startGiB: 200, slopeGiB: 0 });
    await volume({ ...a, deviceId: dev, key: 'G:\\', fromAgo: 14, toAgo: 1, totalGiB: 500, startGiB: 200, slopeGiB: 2 });

    await computeOrgVolumeForecasts(a.orgId, TODAY);

    expect(await expectParity(a.orgId, dev, 'windows')).toBe(5);
    const states = await getTestDb().execute<{ mount_point: string; forecast_state: string }>(sql`
      SELECT mount_point, forecast_state FROM device_volumes WHERE device_id = ${dev}::uuid ORDER BY mount_point`);
    // C: growing, D: shrinking (stable), E: unplugged (stale, null pace), F: flat, G: young (null pace and dates).
    expect(states.map((r) => r.forecast_state)).toEqual(['growing', 'stable', 'stale', 'stable', 'insufficient_history']);
  });

  runDb('another org\'s volumes are untouched', async () => {
    const a = await org();
    const b = await org();
    await volume({ ...a, deviceId: await device(a), key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0 });
    const bVol = await volume({ ...b, deviceId: await device(b), key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0 });
    await seedForecast(bVol);
    const before = await forecastRow(bVol);

    await computeOrgVolumeForecasts(a.orgId, TODAY);

    expect(await forecastRow(bVol)).toEqual(before);
  });

  runDb('a failed write on one volume leaves its siblings computed', async () => {
    const a = await org();
    const dev = await device(a);
    const c = await volume({ ...a, deviceId: dev, key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0 });
    await seedForecast(c);
    const d = await volume({ ...a, deviceId: dev, key: 'D:\\', fromAgo: 30, toAgo: 0 });
    // An ineligible volume in the same chunk: its clear was rolled back with the chunk write.
    const e = await volume({ ...a, deviceId: dev, key: 'E:\\', fromAgo: 13, toAgo: 1 });
    await seedForecast(e);
    const before = await forecastRow(c);
    await failWritesOn('device_volumes', { ops: 'UPDATE', when: `NEW.id = '${c}'::uuid` });

    const result = await computeOrgVolumeForecasts(a.orgId, TODAY);

    expect((await forecastRow(d)).forecastComputedFor).toBe(TODAY);
    expect(await forecastRow(e)).toMatchObject(NINE_NULL);
    expect(await forecastRow(c)).toEqual(before);
    expect(result).toEqual({ computed: 1, cleared: 1 });
  });

  runDb('a failed clear on one volume leaves its siblings computed and cleared', async () => {
    const a = await org();
    const dev = await device(a);
    const c = await volume({ ...a, deviceId: dev, key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0 });
    const e = await volume({ ...a, deviceId: dev, key: 'E:\\', fromAgo: 13, toAgo: 1 });
    await seedForecast(e);
    const f = await volume({ ...a, deviceId: dev, key: 'F:\\', fromAgo: 13, toAgo: 1 });
    await seedForecast(f);
    const eBefore = await forecastRow(e);
    await failWritesOn('device_volumes', { ops: 'UPDATE', when: `NEW.id = '${e}'::uuid` });

    const result = await computeOrgVolumeForecasts(a.orgId, TODAY);

    expect((await forecastRow(c)).forecastComputedFor).toBe(TODAY);
    expect(await forecastRow(f)).toMatchObject(NINE_NULL);
    expect(await forecastRow(e)).toEqual(eBefore);
    expect(result).toEqual({ computed: 1, cleared: 1 });
  });

  runDb('a database that is unavailable during the writes fails the org and skips the hook', async () => {
    const a = await org();
    const dev = await device(a);
    const c = await volume({ ...a, deviceId: dev, key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0 });
    await volume({ ...a, deviceId: dev, key: 'D:\\', fromAgo: 30, toAgo: 0 });
    const before = await forecastRow(c);
    const hook: string[] = [];
    onVolumeForecastsComputed(async (orgId) => { hook.push(orgId); });
    // Every forecast write fails the way a lost connection does (SQLSTATE class 08).
    await admin(sql.raw(`
      CREATE OR REPLACE FUNCTION volume_forecast_test_unavailable() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN RAISE EXCEPTION 'connection lost' USING ERRCODE = '08006'; END $f$`));
    await admin(sql.raw(`CREATE TRIGGER volume_forecast_test_unavailable BEFORE UPDATE ON device_volumes
      FOR EACH ROW EXECUTE FUNCTION volume_forecast_test_unavailable()`));
    try {
      await expect(computeOrgVolumeForecasts(a.orgId, TODAY)).rejects.toThrow();
    } finally {
      await admin(sql.raw('DROP TRIGGER IF EXISTS volume_forecast_test_unavailable ON device_volumes'));
      await admin(sql.raw('DROP FUNCTION IF EXISTS volume_forecast_test_unavailable()'));
    }
    expect(hook).toEqual([]);
    expect(await forecastRow(c)).toEqual(before);
  });

  runDb('a failed legacy load leaves that volume as it was and writes the rest', async () => {
    const a = await org();
    const dev = await device(a);
    // C: needs legacy (16 completed days); D: does not.
    const c = await volume({ ...a, deviceId: dev, key: 'C:\\', isOs: true, fromAgo: 16, toAgo: 0 });
    await seedForecast(c);
    const d = await volume({ ...a, deviceId: dev, key: 'D:\\', fromAgo: 30, toAgo: 0 });
    // A second device in the chunk with a long-recorded system drive (no legacy load).
    const dev2 = await device(a);
    const c2 = await volume({ ...a, deviceId: dev2, key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0 });
    const before = await forecastRow(c);
    await failStatementsOn('metric_rollups');

    const result = await computeOrgVolumeForecasts(a.orgId, TODAY);

    expect(await forecastRow(c)).toEqual(before);
    expect((await forecastRow(d)).forecastComputedFor).toBe(TODAY);
    expect((await forecastRow(c2)).forecastComputedFor).toBe(TODAY);
    expect(result).toEqual({ computed: 2, cleared: 0 });
  });

  runDb('a second run on the same day changes nothing', async () => {
    const a = await org();
    const dev = await device(a);
    const c = await volume({ ...a, deviceId: dev, key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0 });
    const e = await volume({ ...a, deviceId: dev, key: 'E:\\', fromAgo: 10, toAgo: 1 });
    await seedForecast(e);

    const first = await computeOrgVolumeForecasts(a.orgId, TODAY);
    const cAfterFirst = await forecastRow(c);
    const eAfterFirst = await forecastRow(e);
    const second = await computeOrgVolumeForecasts(a.orgId, TODAY);

    const { xmin: _x1, ...cFirst } = cAfterFirst;
    const { xmin: _x2, ...cSecond } = await forecastRow(c);
    expect(cSecond).toEqual(cFirst);
    expect(await forecastRow(e)).toEqual(eAfterFirst); // not written again, xmin included
    expect(first).toEqual({ computed: 1, cleared: 1 });
    expect(second).toEqual({ computed: 1, cleared: 0 });
  });

  runDb('parked and Quick Support devices keep no forecast', async () => {
    const a = await org();
    const qs = await device(a);
    await admin(sql`UPDATE devices SET is_ephemeral = true WHERE id = ${qs}::uuid`);
    const qsVol = await volume({ ...a, deviceId: qs, key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0 });
    await seedForecast(qsVol);

    // A holding org's device, admitted the only way one can be (enrollment).
    const parked = await org('unassigned_pool');
    const parkedDevice = await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('breeze.parked_device_admission', 'enrollment', true)`);
      const [row] = await tx.execute<{ id: string }>(sql`
        INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
        VALUES (${parked.orgId}::uuid, ${parked.siteId}::uuid, ${`agent-${parked.orgId}`}, 'parked-host', 'windows', '11', 'amd64', '2.0.0')
        RETURNING id::text
      `);
      return row!.id;
    });
    const parkedVol = await volume({ ...parked, deviceId: parkedDevice, key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0 });
    await seedForecast(parkedVol);

    expect(await computeOrgVolumeForecasts(a.orgId, TODAY)).toEqual({ computed: 0, cleared: 1 });
    expect(await computeOrgVolumeForecasts(parked.orgId, TODAY)).toEqual({ computed: 0, cleared: 1 });
    expect(await forecastRow(qsVol)).toMatchObject(NINE_NULL);
    expect(await forecastRow(parkedVol)).toMatchObject(NINE_NULL);
  });

  runDb(`pages through more than ${FORECAST_DEVICE_CHUNK} devices`, async () => {
    const a = await org();
    const ids: string[] = [];
    for (let n = 0; n < FORECAST_DEVICE_CHUNK + 1; n++) {
      ids.push(await volume({ ...a, deviceId: await device(a), key: 'C:\\', isOs: true, fromAgo: 14, toAgo: 1 }));
    }

    const result = await computeOrgVolumeForecasts(a.orgId, TODAY);

    expect(result).toEqual({ computed: FORECAST_DEVICE_CHUNK + 1, cleared: 0 });
    for (const id of ids) expect((await forecastRow(id)).forecastComputedFor).toBe(TODAY);
  });

  runDb('runs the hook once per org after the writes are visible, and survives a throwing handler', async () => {
    const a = await org();
    const c = await volume({ ...a, deviceId: await device(a), key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0 });
    const calls: Array<{ handler: string; orgId: string; today: string; seen?: string | null; held?: boolean }> = [];
    onVolumeForecastsComputed(async (orgId, today) => {
      calls.push({ handler: 'h1', orgId, today });
      throw new Error('handler failure');
    });
    onVolumeForecastsComputed(async (orgId, today) => {
      const held = (await import('../../db')).hasDbAccessContext();
      const [r] = await withSystemDbAccessContext(() => db.execute<{ day: string | null }>(
        sql`SELECT forecast_computed_for::text AS day FROM device_volumes WHERE id = ${c}::uuid`));
      calls.push({ handler: 'h2', orgId, today, seen: r?.day ?? null, held });
    });

    await expect(computeOrgVolumeForecasts(a.orgId, TODAY)).resolves.toEqual({ computed: 1, cleared: 0 });
    expect(calls).toEqual([
      { handler: 'h1', orgId: a.orgId, today: TODAY },
      { handler: 'h2', orgId: a.orgId, today: TODAY, seen: TODAY, held: false },
    ]);
  });

  runDb('runs the hook for an org with nothing to compute, and not for an org whose run failed', async () => {
    const a = await org();
    const empty = await org();
    await volume({ ...a, deviceId: await device(a), key: 'C:\\', isOs: true, fromAgo: 30, toAgo: 0 });
    const seen: string[] = [];
    onVolumeForecastsComputed(async (orgId) => { seen.push(orgId); });

    await computeOrgVolumeForecasts(empty.orgId, TODAY);
    expect(seen).toEqual([empty.orgId]);

    await failStatementsOn('device_volume_usage_daily');
    await expect(computeOrgVolumeForecasts(a.orgId, TODAY)).rejects.toThrow();
    expect(seen).toEqual([empty.orgId]);
  });

  runDb('refuses to run inside a held context', async () => {
    const a = await org();
    await expect(withSystemDbAccessContext(() => computeOrgVolumeForecasts(a.orgId, TODAY)))
      .rejects.toThrow(/no DB context/);
  });
});
