/**
 * Disk space over time W01b (#13090, #13092): recording one history row per
 * fixed local volume per UTC day, against real PostgreSQL as `breeze_app`.
 * A mocked Drizzle cannot show what ON CONFLICT does or what two overlapping
 * writers do, so everything here runs on the database.
 */
import './setup';

import { normalizeScanPath } from '@breeze/shared';
import { sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/sentry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/sentry')>();
  return { ...actual, captureException: vi.fn() };
});

import { withDbAccessContext, type DbAccessContext } from '../../db';
import { inventoryRoutes } from '../../routes/agents/inventory';
import { captureException } from '../../services/sentry';
import { recordDeviceVolumeUsage, MAX_CATALOG_VOLUMES_PER_DEVICE } from '../../services/deviceVolumeHistory';
import type { DiskReport } from '../../services/inventoryChildSync';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import { createDevice, createOrganization, createPartner, createSite, deviceAgentId } from './db-utils';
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

/**
 * Hold `table` in SHARE ROW EXCLUSIVE (reads pass, writes queue) until two
 * writers are queued on it, then release. Fails if they never both arrive.
 */
async function whenBothWaitOn<T>(table: string, start: () => Promise<T>): Promise<T> {
  let started: Promise<T> | undefined;
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql.raw(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`));
    started = start();
    started.catch(() => {}); // surfaced by the caller's await below
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [row] = await admin<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
        WHERE c.relname = ${table} AND NOT l.granted`);
      if (row!.n >= 2) break;
      if (Date.now() > deadline) throw new Error(`only ${row!.n} of 2 writers queued on ${table}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  return started!;
}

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
    // Both writers read the catalog, then queue on their catalog insert until
    // both are waiting, so they provably race every write that follows.
    const results = await whenBothWaitOn('device_volumes', () =>
      Promise.all([record(f, report, now), record(f, report, now)]));
    expect(results.map((r) => r.recorded).sort()).toEqual([0, 2]);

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

  runDb('a part-full catalog admits the OS volume first', async () => {
    const f = await fixture();
    await seedCatalog(f, MAX_CATALOG_VOLUMES_PER_DEVICE - 1, DAY);
    await expect(record(f, [disk('Z:\\'), disk('Y:\\', { isOsVolume: true })], at(DAY, '12:00')))
      .resolves.toEqual({ recorded: 1, catalogFull: true });
    const catalog = await catalogOf(f.device.id);
    expect(catalog).toHaveLength(MAX_CATALOG_VOLUMES_PER_DEVICE);
    expect(catalog.map((row) => row.mount_point)).toContain('Y:\\');
    expect(catalog.map((row) => row.mount_point)).not.toContain('Z:\\');
  });

  runDb('a full catalog warns once per device per UTC day, not on every report', async () => {
    const f = await fixture();
    await seedCatalog(f, MAX_CATALOG_VOLUMES_PER_DEVICE, DAY);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fullWarnings = () => warn.mock.calls.filter((call) => String(call[0]).includes('catalog full')
        && String(call[0]).includes(f.device.id)).length;
      await record(f, [disk('Z:\\')], at(DAY, '12:00'));
      await record(f, [disk('Z:\\')], at(DAY, '12:15'));
      expect(fullWarnings()).toBe(1);
      await record(f, [disk('Z:\\')], at(addDays(DAY, 1), '00:15'));
      expect(fullWarnings()).toBe(2);
    } finally {
      warn.mockRestore();
    }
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

/** The real disk route under the same request-long org context agentAuthMiddleware opens for it. */
async function putDisks(f: Fixture, disks: DiskReport[]): Promise<Response> {
  const agentId = await deviceAgentId(f.device.id);
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('agent', {
      deviceId: f.device.id, agentId, orgId: f.orgId, siteId: f.siteId, partnerId: f.partnerId,
      role: 'agent', isPreAssignment: false,
    } as never);
    await withDbAccessContext(
      { scope: 'organization', orgId: f.orgId, accessibleOrgIds: [f.orgId], accessiblePartnerIds: [], currentPartnerId: f.partnerId },
      async () => { await next(); },
    );
  });
  app.route('/agents', inventoryRoutes);
  return app.request(`/agents/${agentId}/disks`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ disks }),
  });
}

interface DiskRow extends Record<string, unknown> { id: string; mount_point: string; free_gb: number; updated_at: string }
const diskRowsOf = (deviceId: string) => admin<DiskRow>(sql`
  SELECT id::text, mount_point, free_gb, updated_at::text FROM device_disks
  WHERE device_id = ${deviceId}::uuid ORDER BY mount_point`);

const report = (freeGb: number): DiskReport[] => [
  { mountPoint: 'C:\\', device: 'disk0', fsType: 'NTFS', totalGb: 100, usedGb: 100 - freeGb, freeGb, usedPercent: 100 - freeGb, isOsVolume: true },
  { mountPoint: 'D:\\', device: 'disk1', fsType: 'NTFS', totalGb: 500, usedGb: 100, freeGb: 400, usedPercent: 20 },
];

describe('PUT /agents/:id/disks inventory behaviour (baseline, real PostgreSQL)', () => {
  runDb('stores the reported disks and answers with the count', async () => {
    const f = await fixture();
    const res = await putDisks(f, report(60));
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ success: true, count: 2 });
    expect((await diskRowsOf(f.device.id)).map((row) => [row.mount_point, row.free_gb])).toEqual([['C:\\', 60], ['D:\\', 400]]);
  });

  runDb('a later report updates in place and deletes a mount it no longer carries', async () => {
    const f = await fixture();
    await putDisks(f, report(60));
    const [c] = await diskRowsOf(f.device.id);
    const res = await putDisks(f, [report(55)[0]!]);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ success: true, count: 1 });
    const rows = await diskRowsOf(f.device.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: c!.id, mount_point: 'C:\\', free_gb: 55 });
  });

  runDb('a report of network mounts only is stored as before', async () => {
    const f = await fixture();
    const res = await putDisks(f, [{ mountPoint: '\\\\nas\\share', fsType: 'SMB', totalGb: 1000, usedGb: 10, freeGb: 990, usedPercent: 1 }]);
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await diskRowsOf(f.device.id)).map((row) => row.mount_point)).toEqual(['\\\\nas\\share']);
  });
});

describe('PUT /agents/:id/disks records volume history (real PostgreSQL)', () => {
  let errorSpy: { mock: { calls: unknown[][] }; mockRestore: () => void };
  beforeEach(() => {
    vi.mocked(captureException).mockClear();
    errorSpy = vi.spyOn(console, 'error');
  });
  afterEach(async () => {
    errorSpy.mockRestore();
    await clearStatementFaults();
  });

  /** The UTC days a request could have been received on (it may straddle midnight). */
  async function duringRequest<T>(fn: () => Promise<T>): Promise<{ result: T; days: string[] }> {
    const before = new Date().toISOString().slice(0, 10);
    const result = await fn();
    const after = new Date().toISOString().slice(0, 10);
    return { result, days: [...new Set([before, after])] };
  }

  runDb('records one history row per volume', async () => {
    const f = await fixture();
    const { result: res, days } = await duringRequest(() => putDisks(f, report(60)));
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ success: true, count: 2 });
    expect(await diskRowsOf(f.device.id)).toHaveLength(2);
    const catalog = await catalogOf(f.device.id);
    expect(catalog.map((row) => [row.mount_point, row.is_os_volume])).toEqual([['C:\\', true], ['D:\\', null]]);
    const history = await historyOf(f.device.id);
    expect(history).toHaveLength(2);
    expect(history.every((row) => days.includes(row.sample_day))).toBe(true);
    expect(history.find((row) => row.volume_id === catalog[0]!.id)!.free_bytes).toBe(String(60 * GIB));
  });

  runDb('a second report the same day adds no history but still updates the inventory', async () => {
    const f = await fixture();
    await putDisks(f, report(60));
    const disksBefore = await diskRowsOf(f.device.id);
    const catalogBefore = await catalogOf(f.device.id);
    const historyBefore = await historyOf(f.device.id);
    expect(historyBefore).toHaveLength(2);
    // A later report is a later instant for updated_at.
    await new Promise((resolve) => setTimeout(resolve, 5));

    const res = await putDisks(f, report(50));
    expect(res.status, await res.clone().text()).toBe(200);
    const disksAfter = await diskRowsOf(f.device.id);
    expect(disksAfter[0]!.free_gb).toBe(50);
    expect(disksAfter[0]!.updated_at).not.toBe(disksBefore[0]!.updated_at);
    // Racing midnight UTC between the two requests would legitimately add a day.
    if (new Date().toISOString().slice(0, 10) === historyBefore[0]!.sample_day) {
      expect(await historyOf(f.device.id)).toEqual(historyBefore);
      expect(await catalogOf(f.device.id)).toEqual(catalogBefore);
    }
  });

  runDb('a report with only network mounts records nothing and still succeeds', async () => {
    const f = await fixture();
    const res = await putDisks(f, [{ mountPoint: '\\\\nas\\share', fsType: 'SMB', totalGb: 1000, usedGb: 10, freeGb: 990, usedPercent: 1 }]);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await diskRowsOf(f.device.id)).toHaveLength(1);
    expect(await catalogOf(f.device.id)).toEqual([]);
    expect(await historyOf(f.device.id)).toEqual([]);
  });

  runDb('a failing history write does not fail the report', async () => {
    const f = await fixture();
    await putDisks(f, [report(60)[0]!]);
    expect(await historyOf(f.device.id)).toHaveLength(1);
    // Start the day over so the next report has history to write.
    await admin(sql`DELETE FROM device_volumes WHERE device_id = ${f.device.id}::uuid`);
    await failWritesOn('device_volume_usage_daily');

    const res = await putDisks(f, report(45));
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ success: true, count: 2 });
    // The inventory write committed: C: updated, D: inserted.
    expect((await diskRowsOf(f.device.id)).map((row) => [row.mount_point, row.free_gb])).toEqual([['C:\\', 45], ['D:\\', 400]]);
    // The recording rolled back with its savepoint, catalog insert included.
    expect(await catalogOf(f.device.id)).toEqual([]);
    expect(await historyOf(f.device.id)).toEqual([]);
    const logged: string[] = errorSpy.mock.calls.map((call) => call.map(String).join(' '));
    expect(logged.some((line) => line.includes('[DeviceVolumeHistory]'))).toBe(true);
    // The logged message is the safe one, never the query and its parameters.
    expect(logged.some((line) => line.includes('[DeviceVolumeHistory]') && /insert into/i.test(line))).toBe(false);
    expect(captureException).toHaveBeenCalledTimes(1);
    // Only allowlisted tags reach Sentry; a fixed fingerprint groups the site.
    expect(captureException).toHaveBeenCalledWith(
      expect.anything(), undefined, { org_id: f.orgId },
      { fingerprint: ['device-volume-history', 'record-failed'] },
    );
  });

  runDb('the request after a failed history write works normally', async () => {
    const f = await fixture();
    await failWritesOn('device_volume_usage_daily');
    const failed = await putDisks(f, report(60));
    expect(failed.status, await failed.clone().text()).toBe(200);
    expect(await historyOf(f.device.id)).toEqual([]);
    await clearStatementFaults();

    const res = await putDisks(f, report(58));
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await diskRowsOf(f.device.id)).map((row) => row.free_gb)).toEqual([58, 400]);
    expect(await catalogOf(f.device.id)).toHaveLength(2);
    expect(await historyOf(f.device.id)).toHaveLength(2);
  });
});

describe('device volume usage retention (real PostgreSQL)', () => {
  // Far in the past, so the sweep cannot reach rows other cases wrote.
  const NOW = new Date('2020-06-01T01:53:00.000Z');
  const CUTOFF = addDays('2020-06-01', -365);

  async function seedVolume(f: Fixture, mount: string, lastDay: string, days: string[]): Promise<string> {
    const [row] = await admin<{ id: string }>(sql`
      INSERT INTO device_volumes (org_id, device_id, volume_key, mount_point, first_recorded_on, last_recorded_on)
      VALUES (${f.orgId}::uuid, ${f.device.id}::uuid, ${normalizeScanPath('windows', mount)}, ${mount},
              ${days[0] ?? lastDay}::date, ${lastDay}::date)
      RETURNING id::text`);
    for (const day of days) {
      await admin(sql`
        INSERT INTO device_volume_usage_daily (org_id, device_id, volume_id, sample_day, observed_at, total_bytes, used_bytes, free_bytes)
        VALUES (${f.orgId}::uuid, ${f.device.id}::uuid, ${row!.id}::uuid, ${day}::date, now(), 3, 2, 1)`);
    }
    return row!.id;
  }

  runDb('prunes expired history, then catalog rows left with nothing, in every org', async () => {
    const f = await fixture();
    const other = await fixture();
    // Kept: its newest day is on the cutoff; only the older day goes.
    const kept = await seedVolume(f, 'C:\\', CUTOFF, [addDays(CUTOFF, -1), CUTOFF]);
    // Gone with its history: everything before the cutoff.
    await seedVolume(f, 'D:\\', addDays(CUTOFF, -2), [addDays(CUTOFF, -3), addDays(CUTOFF, -2)]);
    // Kept: recorded since the cutoff, even with no history row.
    const recent = await seedVolume(f, 'E:\\', addDays(CUTOFF, 1), []);
    // Another org's expired volume goes too: retention runs in system scope.
    await seedVolume(other, 'C:\\', addDays(CUTOFF, -10), [addDays(CUTOFF, -10)]);

    const { pruneDeviceVolumeUsage } = await import('../../jobs/deviceVolumeUsageRetention');
    const result = await pruneDeviceVolumeUsage(365, NOW, { batchSize: 1, maxBatches: 50 });
    expect(result.cutoffDay).toBe(CUTOFF);
    expect(result.history).toMatchObject({ deleted: 4, hasMore: false });
    expect(result.catalog).toMatchObject({ deleted: 2, hasMore: false });

    expect((await catalogOf(f.device.id)).map((row) => row.id).sort()).toEqual([kept, recent].sort());
    expect(await historyOf(f.device.id)).toEqual([expect.objectContaining({ volume_id: kept, sample_day: CUTOFF })]);
    expect(await catalogOf(other.device.id)).toEqual([]);
    expect(await historyOf(other.device.id)).toEqual([]);
  });
});
