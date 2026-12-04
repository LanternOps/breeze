/**
 * Disk space over time W01b (#13090, #13092): recording one history row per
 * fixed local volume per UTC day, against real PostgreSQL as `breeze_app`.
 * A mocked Drizzle cannot show what ON CONFLICT does or what two overlapping
 * writers do, so everything here runs on the database.
 */
import './setup';

import { normalizeScanPath } from '@breeze/shared';
import { sql, type SQL } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { recordDeviceVolumeUsage, MAX_CATALOG_VOLUMES_PER_DEVICE } from '../../services/deviceVolumeHistory';
import type { DiskReport } from '../../services/inventoryChildSync';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const admin = <T extends Record<string, unknown>>(query: SQL) =>
  getTestDb().execute(query) as unknown as Promise<T[]>;

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});

const GIB = 2 ** 30;
const DAY = '2026-12-03';
const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00.000Z`);
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function disk(mountPoint: string, extra: Partial<DiskReport> = {}): DiskReport {
  return { mountPoint, fsType: 'NTFS', totalGb: 100, usedGb: 40, freeGb: 60, usedPercent: 40, ...extra };
}

async function fixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const deviceId = (await createDevice({ orgId: org.id, siteId: site.id })).id;
  return { orgId: org.id, siteId: site.id, partnerId: partner.id, device: { id: deviceId, orgId: org.id, osType: 'windows' } };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function record(f: Fixture, disks: DiskReport[], now: Date) {
  return withDbAccessContext(orgContext(f.orgId), () => recordDeviceVolumeUsage(f.device, disks, now));
}

interface CatalogRow extends Record<string, unknown> {
  id: string; org_id: string; device_id: string; volume_key: string; mount_point: string;
  fs_type: string | null; backing_device: string | null; is_os_volume: boolean | null;
  first_recorded_on: string; last_recorded_on: string; updated_at: string; xmin: string;
}
const catalogOf = (deviceId: string) => admin<CatalogRow>(sql`
  SELECT id::text, org_id::text, device_id::text, volume_key, mount_point, fs_type, backing_device, is_os_volume,
         first_recorded_on::text, last_recorded_on::text, updated_at::text, xmin::text
  FROM device_volumes WHERE device_id = ${deviceId}::uuid ORDER BY volume_key`);

interface HistoryRow extends Record<string, unknown> {
  volume_id: string; org_id: string; device_id: string; sample_day: string; observed_at: string;
  total_bytes: string; used_bytes: string; free_bytes: string;
}
const historyOf = (deviceId: string) => admin<HistoryRow>(sql`
  SELECT volume_id::text, org_id::text, device_id::text, sample_day::text,
         to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS observed_at,
         total_bytes::text, used_bytes::text, free_bytes::text
  FROM device_volume_usage_daily WHERE device_id = ${deviceId}::uuid ORDER BY volume_id, sample_day`);

/** Seed `count` catalog rows last recorded on `lastDay` (the first `staleCount` on `staleDay`). */
async function seedCatalog(f: Fixture, count: number, lastDay: string, stale?: { count: number; day: string }) {
  for (let i = 0; i < count; i++) {
    const day = stale && i < stale.count ? stale.day : lastDay;
    const mount = `C:\\seed\\${String(i).padStart(2, '0')}`;
    await admin(sql`
      INSERT INTO device_volumes (org_id, device_id, volume_key, mount_point, first_recorded_on, last_recorded_on)
      VALUES (${f.orgId}::uuid, ${f.device.id}::uuid, ${normalizeScanPath('windows', mount)}, ${mount}, ${day}::date, ${day}::date)`);
  }
}

describe('recordDeviceVolumeUsage (real PostgreSQL)', () => {
  runDb('the first report of a day creates the catalog row and one history row', async () => {
    const f = await fixture();
    const now = at(DAY, '10:00');
    await expect(record(f, [disk('C:\\', { totalGb: 238.47, usedGb: 187.2, freeGb: 51.27, device: '\\\\?\\Volume{a}' })], now))
      .resolves.toEqual({ recorded: 1, catalogFull: false });

    const catalog = await catalogOf(f.device.id);
    expect(catalog).toHaveLength(1);
    expect(catalog[0]).toMatchObject({
      org_id: f.orgId, device_id: f.device.id, mount_point: 'C:\\', fs_type: 'NTFS',
      first_recorded_on: DAY, last_recorded_on: DAY,
    });
    const history = await historyOf(f.device.id);
    expect(history).toEqual([{
      volume_id: catalog[0]!.id, org_id: f.orgId, device_id: f.device.id, sample_day: DAY,
      observed_at: '2026-12-03T10:00:00Z',
      total_bytes: String(Math.round(238.47 * GIB)),
      used_bytes: String(Math.round(187.2 * GIB)),
      free_bytes: String(Math.round(51.27 * GIB)),
    }]);
  });

  runDb('a later report the same day writes nothing', async () => {
    const f = await fixture();
    await record(f, [disk('C:\\')], at(DAY, '10:00'));
    const catalogBefore = await catalogOf(f.device.id);
    const historyBefore = await historyOf(f.device.id);

    await expect(record(f, [disk('C:\\', { usedGb: 70, freeGb: 30 })], at(DAY, '10:15')))
      .resolves.toEqual({ recorded: 0, catalogFull: false });

    expect(await historyOf(f.device.id)).toEqual(historyBefore);
    // xmin moves on any UPDATE, even one that rewrites the same values.
    expect(await catalogOf(f.device.id)).toEqual(catalogBefore);
  });

  runDb('the next UTC day adds a second row', async () => {
    const f = await fixture();
    await record(f, [disk('C:\\')], at(DAY, '23:55'));
    await expect(record(f, [disk('C:\\', { usedGb: 41, freeGb: 59 })], at(addDays(DAY, 1), '00:05')))
      .resolves.toEqual({ recorded: 1, catalogFull: false });

    const history = await historyOf(f.device.id);
    expect(history.map((row) => row.sample_day)).toEqual([DAY, addDays(DAY, 1)]);
    expect(history[1]!.free_bytes).toBe(String(59 * GIB));
    expect(await catalogOf(f.device.id)).toEqual([
      expect.objectContaining({ first_recorded_on: DAY, last_recorded_on: addDays(DAY, 1) }),
    ]);
  });

  runDb('a volume that disappears and returns keeps its id', async () => {
    const f = await fixture();
    await record(f, [disk('C:\\'), disk('D:\\')], at(DAY, '09:00'));
    const [, d1] = await catalogOf(f.device.id);
    await record(f, [disk('C:\\')], at(addDays(DAY, 1), '09:00'));
    await record(f, [disk('C:\\'), disk('D:\\')], at(addDays(DAY, 2), '09:00'));

    const catalog = await catalogOf(f.device.id);
    expect(catalog).toHaveLength(2);
    expect(catalog[1]!.id).toBe(d1!.id);
    const dHistory = (await historyOf(f.device.id)).filter((row) => row.volume_id === d1!.id);
    expect(dHistory.map((row) => row.sample_day)).toEqual([DAY, addDays(DAY, 2)]);
  });

  runDb('a volume first seen mid-day is recorded that day', async () => {
    const f = await fixture();
    await record(f, [disk('C:\\')], at(DAY, '09:00'));
    await expect(record(f, [disk('C:\\'), disk('E:\\')], at(DAY, '09:15')))
      .resolves.toEqual({ recorded: 1, catalogFull: false });

    const catalog = await catalogOf(f.device.id);
    expect(catalog.map((row) => row.mount_point)).toEqual(['C:\\', 'E:\\']);
    const history = await historyOf(f.device.id);
    expect(history.filter((row) => row.volume_id === catalog[0]!.id)).toHaveLength(1);
    expect(history.filter((row) => row.volume_id === catalog[1]!.id)).toEqual([
      expect.objectContaining({ sample_day: DAY, observed_at: '2026-12-03T09:15:00Z' }),
    ]);
  });

  runDb('reported attributes follow the volume', async () => {
    const f = await fixture();
    await record(f, [disk('C:\\', { fsType: 'NTFS', device: 'disk0' })], at(DAY, '09:00'));
    // Same day: attributes do not move (the day already has its row).
    await record(f, [disk('C:\\', { fsType: 'ReFS', device: 'disk1' })], at(DAY, '12:00'));
    expect(await catalogOf(f.device.id)).toEqual([expect.objectContaining({ fs_type: 'NTFS', backing_device: 'disk0' })]);

    await record(f, [disk('c:/', { fsType: 'ReFS', device: 'disk1', isOsVolume: true })], at(addDays(DAY, 1), '09:00'));
    expect(await catalogOf(f.device.id)).toEqual([expect.objectContaining({
      mount_point: 'c:/', fs_type: 'ReFS', backing_device: 'disk1', is_os_volume: true,
    })]);
  });

  runDb('a clock that goes backwards writes nothing', async () => {
    const f = await fixture();
    await record(f, [disk('C:\\')], at(DAY, '09:00'));
    const catalogBefore = await catalogOf(f.device.id);
    await expect(record(f, [disk('C:\\')], at(addDays(DAY, -1), '09:00')))
      .resolves.toEqual({ recorded: 0, catalogFull: false });
    expect(await historyOf(f.device.id)).toHaveLength(1);
    expect(await catalogOf(f.device.id)).toEqual(catalogBefore);
  });

  runDb('the same report twice in parallel leaves one row and does not throw', async () => {
    const f = await fixture();
    // Day 1 makes C: an existing catalog row; day 2 races both the history
    // insert (C:) and the catalog insert (a new D:).
    await record(f, [disk('C:\\')], at(DAY, '09:00'));
    const report = [disk('C:\\'), disk('D:\\')];
    const now = at(addDays(DAY, 1), '09:00');
    const results = await Promise.all([record(f, report, now), record(f, report, now)]);
    expect(results.reduce((sum, r) => sum + r.recorded, 0)).toBe(2);

    const catalog = await catalogOf(f.device.id);
    expect(catalog).toHaveLength(2);
    const history = await historyOf(f.device.id);
    expect(history.filter((row) => row.sample_day === addDays(DAY, 1))).toHaveLength(2);
    expect(catalog.every((row) => row.last_recorded_on === addDays(DAY, 1))).toBe(true);
  });

  runDb('the catalog stops at 64 volumes', async () => {
    const f = await fixture();
    await seedCatalog(f, MAX_CATALOG_VOLUMES_PER_DEVICE, DAY);
    const before = await catalogOf(f.device.id);

    await expect(record(f, [disk('C:\\seed\\00'), disk('Z:\\')], at(DAY, '12:00')))
      .resolves.toEqual({ recorded: 0, catalogFull: true });

    expect(await catalogOf(f.device.id)).toEqual(before);
    expect(await historyOf(f.device.id)).toEqual([]);
  });

  runDb('a full catalog makes room by dropping a volume unseen for more than 30 days', async () => {
    const f = await fixture();
    const staleDay = addDays(DAY, -31);
    await seedCatalog(f, MAX_CATALOG_VOLUMES_PER_DEVICE, DAY, { count: 1, day: staleDay });
    const stale = (await catalogOf(f.device.id)).find((row) => row.last_recorded_on === staleDay)!;
    for (const day of [addDays(staleDay, -1), staleDay]) {
      await admin(sql`
        INSERT INTO device_volume_usage_daily (org_id, device_id, volume_id, sample_day, observed_at, total_bytes, used_bytes, free_bytes)
        VALUES (${f.orgId}::uuid, ${f.device.id}::uuid, ${stale.id}::uuid, ${day}::date, now(), 3, 2, 1)`);
    }

    await expect(record(f, [disk('Z:\\')], at(DAY, '12:00')))
      .resolves.toEqual({ recorded: 1, catalogFull: false });

    const catalog = await catalogOf(f.device.id);
    expect(catalog).toHaveLength(MAX_CATALOG_VOLUMES_PER_DEVICE);
    expect(catalog.find((row) => row.id === stale.id)).toBeUndefined();
    const history = await historyOf(f.device.id);
    expect(history.filter((row) => row.volume_id === stale.id)).toEqual([]);
    const z = catalog.find((row) => row.mount_point === 'Z:\\')!;
    expect(history).toEqual([expect.objectContaining({ volume_id: z.id, sample_day: DAY })]);
  });

  runDb('a volume unseen for 30 days or less is never dropped', async () => {
    const f = await fixture();
    await seedCatalog(f, MAX_CATALOG_VOLUMES_PER_DEVICE, DAY, { count: 1, day: addDays(DAY, -30) });
    const before = await catalogOf(f.device.id);

    await expect(record(f, [disk('Z:\\')], at(DAY, '12:00')))
      .resolves.toEqual({ recorded: 0, catalogFull: true });
    expect(await catalogOf(f.device.id)).toEqual(before);
  });

  runDb('a stale volume that is in the report is recorded, not dropped', async () => {
    const f = await fixture();
    const staleDay = addDays(DAY, -40);
    await seedCatalog(f, MAX_CATALOG_VOLUMES_PER_DEVICE, DAY, { count: 1, day: staleDay });
    const stale = (await catalogOf(f.device.id)).find((row) => row.last_recorded_on === staleDay)!;

    await expect(record(f, [disk(stale.mount_point), disk('Z:\\')], at(DAY, '12:00')))
      .resolves.toEqual({ recorded: 1, catalogFull: true });
    const catalog = await catalogOf(f.device.id);
    expect(catalog.find((row) => row.id === stale.id)).toMatchObject({ last_recorded_on: DAY });
    expect(catalog.find((row) => row.mount_point === 'Z:\\')).toBeUndefined();
  });

  runDb('rows carry the device\'s org, and another org cannot see them', async () => {
    const f = await fixture();
    const other = await fixture();
    await record(f, [disk('C:\\'), disk('D:\\')], at(DAY, '09:00'));

    const catalog = await catalogOf(f.device.id);
    const history = await historyOf(f.device.id);
    expect(catalog).toHaveLength(2);
    expect(history).toHaveLength(2);
    expect([...catalog, ...history].every((row) => row.org_id === f.orgId && row.device_id === f.device.id)).toBe(true);

    const seen = await withDbAccessContext(orgContext(other.orgId), async () => {
      const { db } = await import('../../db');
      return db.execute(sql`
        SELECT (SELECT count(*) FROM device_volumes WHERE device_id = ${f.device.id}::uuid)::int AS catalog,
               (SELECT count(*) FROM device_volume_usage_daily WHERE device_id = ${f.device.id}::uuid)::int AS history`);
    }) as unknown as Array<{ catalog: number; history: number }>;
    expect(seen).toEqual([{ catalog: 0, history: 0 }]);
  });

  runDb('a report with nothing recordable touches neither table', async () => {
    const f = await fixture();
    await expect(record(f, [], at(DAY, '09:00'))).resolves.toEqual({ recorded: 0, catalogFull: false });
    await expect(record(f, [disk('\\\\nas\\share'), disk('X:\\', { totalGb: Number.NaN })], at(DAY, '09:00')))
      .resolves.toEqual({ recorded: 0, catalogFull: false });
    expect(await catalogOf(f.device.id)).toEqual([]);
    expect(await historyOf(f.device.id)).toEqual([]);
  });
});
