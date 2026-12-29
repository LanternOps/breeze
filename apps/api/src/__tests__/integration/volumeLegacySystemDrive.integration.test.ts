/**
 * The system drive before recording began (disk space over time W03, #13090,
 * spec §6.5): estimated free space per day from the daily `metric_rollups`
 * series, on real PostgreSQL under forced RLS.
 *
 * Days are inserted as `'<day>'::timestamp` literals so nothing depends on the
 * session time zone.
 */
import './setup';

import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { loadLegacySystemDrivePoints } from '../../services/volumeForecastInputs';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const GiB = 2 ** 30;

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});

async function rollup(row: {
  orgId: string; deviceId: string; day: string; metric: 'disk_used_gb' | 'disk_percent';
  value: number | null; bucketSeconds?: number; sampleCount?: number; time?: string;
}): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO metric_rollups
      (org_id, source_table, device_id, metric_type, metric_name, bucket_start, bucket_seconds, avg_value, sample_count)
    VALUES (${row.orgId}::uuid, 'device_metrics', ${row.deviceId}::uuid, 'disk', ${row.metric},
            ${`${row.day} ${row.time ?? '00:00:00'}`}::timestamp, ${row.bucketSeconds ?? 86400},
            ${row.value}, ${row.sampleCount ?? 96})
  `);
}

async function day(orgId: string, deviceId: string, d: string, used: number | null, pct: number | null): Promise<void> {
  await rollup({ orgId, deviceId, day: d, metric: 'disk_used_gb', value: used });
  await rollup({ orgId, deviceId, day: d, metric: 'disk_percent', value: pct });
}

async function seed() {
  const partner = await createPartner();
  const orgA = (await createOrganization({ partnerId: partner.id })).id;
  const orgB = (await createOrganization({ partnerId: partner.id })).id;
  const siteA = (await createSite({ orgId: orgA })).id;
  const deviceA = (await createDevice({ orgId: orgA, siteId: siteA })).id;
  const otherDevice = (await createDevice({ orgId: orgA, siteId: siteA })).id;

  await day(orgA, deviceA, '2026-10-31', 100, 90);                 // before startDay: excluded
  await day(orgA, deviceA, '2026-11-01', 100, 50);                 // 100 GiB free
  await day(orgA, deviceA, '2026-11-02', 100, 80);                 // 25 GiB free
  await day(orgA, deviceA, '2026-11-03', 100, 0.5);                // percent under 1: skipped
  // Only disk_used_gb: skipped.
  await rollup({ orgId: orgA, deviceId: deviceA, day: '2026-11-04', metric: 'disk_used_gb', value: 100 });
  // A disk_percent row with no samples does not count.
  await rollup({ orgId: orgA, deviceId: deviceA, day: '2026-11-05', metric: 'disk_used_gb', value: 100 });
  await rollup({ orgId: orgA, deviceId: deviceA, day: '2026-11-05', metric: 'disk_percent', value: 50, sampleCount: 0 });
  await day(orgA, deviceA, '2026-11-06', 100, null);               // avg_value null: skipped
  await day(orgA, deviceA, '2026-11-07', 100, 50);                 // endDayExclusive: excluded
  // An hourly bucket on a day that is returned must not leak into it.
  await rollup({ orgId: orgA, deviceId: deviceA, day: '2026-11-01', time: '05:00:00', metric: 'disk_used_gb', value: 1, bucketSeconds: 3600 });
  await rollup({ orgId: orgA, deviceId: deviceA, day: '2026-11-01', time: '05:00:00', metric: 'disk_percent', value: 99, bucketSeconds: 3600 });
  // Another device of the same org.
  await day(orgA, otherDevice, '2026-11-01', 10, 10);
  await day(orgA, otherDevice, '2026-11-02', 10, 10);
  return { orgA, orgB, deviceA };
}

describe('loadLegacySystemDrivePoints (spec §6.5)', () => {
  runDb('returns estimated free space per day in [startDay, endDayExclusive), skipping unusable days', async () => {
    const { orgA, deviceA } = await seed();
    const out = await withDbAccessContext(orgContext(orgA), () =>
      loadLegacySystemDrivePoints(orgA, deviceA, '2026-11-01', '2026-11-07'));
    expect(out).toEqual([
      { day: '2026-11-01', freeBytes: 100 * GiB },
      { day: '2026-11-02', freeBytes: 25 * GiB },
    ]);
    for (const p of out) {
      expect(typeof p.day).toBe('string');
      expect(typeof p.freeBytes).toBe('number');
    }
  });

  runDb('an empty range returns nothing', async () => {
    const { orgA, deviceA } = await seed();
    const out = await withDbAccessContext(orgContext(orgA), () =>
      loadLegacySystemDrivePoints(orgA, deviceA, '2026-11-01', '2026-11-01'));
    expect(out).toEqual([]);
  });

  runDb('another org\'s context sees no legacy points', async () => {
    const { orgA, orgB, deviceA } = await seed();
    const asB = await withDbAccessContext(orgContext(orgB), () =>
      loadLegacySystemDrivePoints(orgA, deviceA, '2026-10-01', '2026-12-01'));
    expect(asB).toEqual([]);
    const asBOwnOrg = await withDbAccessContext(orgContext(orgB), () =>
      loadLegacySystemDrivePoints(orgB, deviceA, '2026-10-01', '2026-12-01'));
    expect(asBOwnOrg).toEqual([]);
  });
});
