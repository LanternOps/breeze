/**
 * The Hardware Lifecycle report's Storage section (disk space over time W08 /
 * plan W05, #13090) on real PostgreSQL: which stored forecasts the report's
 * one read lists and counts, under the org, the report's own site selection
 * and a site-restricted reader.
 *
 * The generator runs under an organization access context on the
 * unprivileged connection, as a staff request or a scheduled run does, so RLS
 * applies. Fixtures are written over the admin connection with `'<day>'::date`
 * literals. Every forecast is computed "today" and due within a few days, so
 * the run's own clock puts each in the within-90-days list.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import type { HardwareLifecycleStorageSection } from '@breeze/shared';
import { withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { generateHardwareLifecycleReport } from '../../services/hardwareLifecycleReport';
import { loadStoredVolumeForecasts } from '../../services/hardwareLifecycleStorage';
import type { OrgReportExecutionAuthority } from '../../services/siteScope';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const GiB = 2 ** 30;

const admin = (query: SQL) => getTestDb().execute(query);

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});

function authority(orgId: string, siteIds?: string[]): OrgReportExecutionAuthority {
  return {
    principalKind: 'user',
    scope: siteIds
      ? { version: 1, kind: 'restricted', orgId, siteIds }
      : { version: 1, kind: 'unrestricted', orgId },
    principalUserId: randomUUID(),
    capturedAt: new Date(),
    fingerprint: (siteIds ? 'a' : 'f').repeat(64),
  } as OrgReportExecutionAuthority;
}

const utcToday = () => new Date().toISOString().slice(0, 10);

/** A `device_volumes` row with a stored forecast: growing and due in five days, or the state given. */
async function insertVolume(orgId: string, deviceId: string, mount: string, state: string | null = 'growing'): Promise<string> {
  const today = utcToday();
  const growing = state === 'growing';
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_volumes
      (org_id, device_id, volume_key, mount_point, fs_type, is_os_volume, first_recorded_on, last_recorded_on,
       forecast_state, pace_bytes_per_day, projected_full_on, earliest_full_on, forecast_basis_days,
       forecast_uses_estimated, forecast_computed_for, forecast_total_bytes, forecast_free_bytes)
    VALUES (${orgId}::uuid, ${deviceId}::uuid, ${mount}, ${mount}, 'NTFS', false, '2026-08-01'::date, ${today}::date,
            ${state}, ${growing ? GiB : null}::double precision,
            ${growing ? sql`(${today}::date + 5)` : null}::date, NULL,
            ${state === null ? null : 80}::integer, ${state === null ? null : false}::boolean,
            ${state === null ? null : today}::date,
            ${state === null ? null : 500 * GiB}::bigint, ${state === null ? null : 5 * GiB}::bigint)
    RETURNING id::text
  `);
  return row!.id;
}

async function seed() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id, name: 'Org A' });
  const orgB = await createOrganization({ partnerId: partner.id, name: 'Org B' });
  const s1 = (await createSite({ orgId: orgA.id, name: 'Site 1' })).id;
  const s2 = (await createSite({ orgId: orgA.id, name: 'Site 2' })).id;
  const sb = (await createSite({ orgId: orgB.id, name: 'Site B' })).id;

  const d1 = (await createDevice({ orgId: orgA.id, siteId: s1, hostname: 'D1' })).id;
  const d2 = (await createDevice({ orgId: orgA.id, siteId: s2, hostname: 'D2' })).id;
  const d3 = (await createDevice({ orgId: orgA.id, siteId: s1, hostname: 'D3' })).id;
  await admin(sql`UPDATE devices SET status = 'decommissioned', decommissioned_at = now() WHERE id = ${d3}::uuid`);
  const d4 = (await createDevice({ orgId: orgA.id, siteId: s1, hostname: 'D4' })).id;
  await admin(sql`UPDATE devices SET is_virtual = true WHERE id = ${d4}::uuid`);
  const d5 = (await createDevice({ orgId: orgA.id, siteId: s1, hostname: 'D5' })).id;
  await admin(sql`UPDATE devices SET is_ephemeral = true WHERE id = ${d5}::uuid`);
  const db1 = (await createDevice({ orgId: orgB.id, siteId: sb, hostname: 'DB1' })).id;

  const v = {
    d1: await insertVolume(orgA.id, d1, 'C:'),
    d1NoForecast: await insertVolume(orgA.id, d1, 'E:', null),
    d1Gathering: await insertVolume(orgA.id, d1, 'F:', 'insufficient_history'),
    d2: await insertVolume(orgA.id, d2, 'C:'),
    d2Gathering: await insertVolume(orgA.id, d2, 'F:', 'insufficient_history'),
    d3: await insertVolume(orgA.id, d3, 'C:'),
    d4: await insertVolume(orgA.id, d4, 'C:'),
    d5: await insertVolume(orgA.id, d5, 'C:'),
    db1: await insertVolume(orgB.id, db1, 'C:'),
    db1Gathering: await insertVolume(orgB.id, db1, 'F:', 'insufficient_history'),
  };
  return { orgA: orgA.id, orgB: orgB.id, s1, s2, d1, d2, d4, v };
}

async function storageOf(orgId: string, config: Record<string, unknown>, auth: OrgReportExecutionAuthority) {
  const result = await withDbAccessContext(orgContext(orgId), () => generateHardwareLifecycleReport(orgId, config, auth));
  const storage = (result.summary as { storage?: HardwareLifecycleStorageSection }).storage;
  expect(storage).toBeDefined();
  return storage!;
}

const ids = (s: HardwareLifecycleStorageSection) =>
  [...s.within90, ...s.within180, ...s.fastestGrowers].map((r) => r.volumeId).sort();

describe('Hardware Lifecycle report: Storage section scope', () => {
  runDb('unrestricted: the whole org, VMs in; decommissioned, Quick Support, other orgs and unforecast drives out', async () => {
    const f = await seed();
    const s = await storageOf(f.orgA, {}, authority(f.orgA));
    expect(ids(s)).toEqual([f.v.d1, f.v.d2, f.v.d4].sort());
    expect(s.totals).toEqual({ within90: 3, within180: 0, fastestGrowers: 0 });
    expect(s.gatheringCount).toBe(2);
    expect(s.forecastsComputedFor).toBe(utcToday());
    const d4 = s.within90.find((r) => r.volumeId === f.v.d4)!;
    expect(d4).toMatchObject({ deviceId: f.d4, deviceName: 'D4', site: 'Site 1', mountPoint: 'C:', totalBytes: 500 * GiB, inUseBytes: 495 * GiB });
    // The stored block is JSON: finite numbers and YYYY-MM-DD days only.
    const json = JSON.parse(JSON.stringify(s)) as HardwareLifecycleStorageSection;
    expect(json).toEqual(s);
    for (const r of json.within90) {
      for (const k of ['totalBytes', 'inUseBytes', 'paceBytesPerDay', 'needBytes1y', 'needBytes3y'] as const) {
        expect(typeof r[k]).toBe('number');
        expect(Number.isFinite(r[k])).toBe(true);
      }
      expect(r.projectedFullOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  runDb('a reader restricted to Site 1 sees only Site 1 in every list, total and count', async () => {
    const f = await seed();
    const s = await storageOf(f.orgA, {}, authority(f.orgA, [f.s1]));
    expect(ids(s)).toEqual([f.v.d1, f.v.d4].sort());
    expect(s.totals.within90).toBe(2);
    expect(s.gatheringCount).toBe(1);
  });

  runDb('a report limited to Site 2 lists only Site 2', async () => {
    const f = await seed();
    const s = await storageOf(f.orgA, { sites: [f.s2] }, authority(f.orgA));
    expect(ids(s)).toEqual([f.v.d2]);
    expect(s.totals.within90).toBe(1);
    expect(s.gatheringCount).toBe(1);
  });

  runDb("org B's context cannot read org A's stored forecasts, even when asked for org A", async () => {
    const f = await seed();
    const rows = await withDbAccessContext(orgContext(f.orgB), () =>
      loadStoredVolumeForecasts({ orgId: f.orgA, configSiteIds: [], restrictedSiteIds: null }));
    expect(rows).toEqual([]);
  });

  runDb('the org predicate alone keeps other orgs out (system context, no RLS help)', async () => {
    const f = await seed();
    const rows = await withSystemDbAccessContext(() =>
      loadStoredVolumeForecasts({ orgId: f.orgA, configSiteIds: [], restrictedSiteIds: null }));
    const volumeIds = rows.map((r) => r.volumeId);
    expect(volumeIds).not.toContain(f.v.db1);
    expect(volumeIds).not.toContain(f.v.db1Gathering);
    expect(volumeIds).not.toContain(f.v.d1NoForecast);
    expect(volumeIds.sort()).toEqual([f.v.d1, f.v.d1Gathering, f.v.d2, f.v.d2Gathering, f.v.d4].sort());
    for (const r of rows) {
      expect(r.forecastTotalBytes === null || typeof r.forecastTotalBytes === 'number').toBe(true);
      expect(r.forecastComputedFor).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});
