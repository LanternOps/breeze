/**
 * Real-PostgreSQL tenancy contract for the per-volume disk history tables
 * (disk space over time W01, #13090): `device_volumes` (the catalog) and
 * `device_volume_usage_daily` (one row per volume per UTC day).
 *
 * Both are RLS shape 1 (direct org_id) with a composite (device_id, org_id) FK
 * to devices that restamps on a device org move and deletes with the device.
 * Every row here is seeded by the test.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { isPgForeignKeyViolation } from '@breeze/shared/pgErrors';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const TABLES = ['device_volumes', 'device_volume_usage_daily'] as const;

const admin = <T extends Record<string, unknown>>(query: SQL) =>
  getTestDb().execute(query) as unknown as Promise<T[]>;

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});

const asOrg = <T extends Record<string, unknown>>(orgId: string, query: SQL) =>
  withDbAccessContext(orgContext(orgId), () => db.execute(query)) as unknown as Promise<T[]>;

const asSystem = <T extends Record<string, unknown>>(query: SQL) =>
  withSystemDbAccessContext(() => db.execute(query)) as unknown as Promise<T[]>;

/** Run `work` and return the error it raised, or fail if it succeeded. */
async function refusal(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (err) {
    return err;
  }
  throw new Error('expected the statement to be refused, but it succeeded');
}

function sqlstate(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let i = 0; cur && typeof cur === 'object' && i < 5; i++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

async function seedFixture() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const siteA = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const deviceA = (await createDevice({ orgId: orgA.id, siteId: siteA.id })).id;
  const deviceB = (await createDevice({ orgId: orgB.id, siteId: siteB.id })).id;
  return { orgA: orgA.id, orgB: orgB.id, siteA: siteA.id, siteB: siteB.id, deviceA, deviceB };
}

function insertVolume(row: { orgId: string; deviceId: string; volumeKey?: string }): SQL {
  const key = row.volumeKey ?? `c:/${randomUUID().slice(0, 8)}`;
  return sql`
    INSERT INTO device_volumes (org_id, device_id, volume_key, mount_point, first_recorded_on, last_recorded_on)
    VALUES (${row.orgId}::uuid, ${row.deviceId}::uuid, ${key}, ${key}, DATE '2026-12-01', DATE '2026-12-02')
    RETURNING id
  `;
}

function insertDay(row: { orgId: string; deviceId: string; volumeId: string; day?: string }): SQL {
  return sql`
    INSERT INTO device_volume_usage_daily
      (org_id, device_id, volume_id, sample_day, observed_at, total_bytes, used_bytes, free_bytes)
    VALUES (${row.orgId}::uuid, ${row.deviceId}::uuid, ${row.volumeId}::uuid, ${row.day ?? '2026-12-01'}::date,
            now(), 500000000000, 200000000000, 300000000000)
  `;
}

/** A catalog row plus one history row for `deviceId`, seeded in its own org's context. */
async function seedVolumeWithHistory(orgId: string, deviceId: string): Promise<string> {
  const [volume] = await asOrg<{ id: string }>(orgId, insertVolume({ orgId, deviceId }));
  await asOrg(orgId, insertDay({ orgId, deviceId, volumeId: volume!.id }));
  return volume!.id;
}

async function orgsForDevice(deviceId: string): Promise<Array<{ t: string; org_id: string }>> {
  const rows = await admin<{ t: string; org_id: string }>(sql`
    SELECT 'device_volumes' AS t, org_id::text FROM device_volumes WHERE device_id = ${deviceId}::uuid
    UNION ALL
    SELECT 'device_volume_usage_daily' AS t, org_id::text FROM device_volume_usage_daily WHERE device_id = ${deviceId}::uuid
  `);
  // Sorted here, not in SQL: the database collation orders '_' differently.
  return rows.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}

describe('device volume history tenancy contract', () => {
  runDb('runs as a non-bypass app role (so the RLS assertions below are not vacuous)', async () => {
    const [role] = await asSystem<{ who: string; rolsuper: boolean; rolbypassrls: boolean }>(sql`
      SELECT current_user AS who, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
    `);
    expect(role).toMatchObject({ who: 'breeze_app', rolsuper: false, rolbypassrls: false });
  });

  runDb('both tables have RLS enabled and forced', async () => {
    const rows = await admin<{ relname: string; rls_on: boolean; rls_forced: boolean; commands: string[] }>(sql`
      SELECT c.relname, c.relrowsecurity AS rls_on, c.relforcerowsecurity AS rls_forced,
             ARRAY_AGG(DISTINCT p.cmd ORDER BY p.cmd) AS commands
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
      WHERE n.nspname = 'public' AND c.relname IN ('device_volumes', 'device_volume_usage_daily')
      GROUP BY c.relname, c.relrowsecurity, c.relforcerowsecurity
      ORDER BY c.relname
    `);
    expect(rows).toEqual([...TABLES].sort().map((relname) => ({
      relname,
      rls_on: true,
      rls_forced: true,
      commands: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    })));
  });

  runDb('device-org FKs cascade and are deferrable, initially immediate', async () => {
    const rows = await admin<{ conname: string; condeferrable: boolean; condeferred: boolean; confupdtype: string; confdeltype: string }>(sql`
      SELECT conname, condeferrable, condeferred, confupdtype, confdeltype
      FROM pg_constraint
      WHERE conname IN ('device_volumes_device_org_fk', 'device_volume_usage_daily_device_org_fk')
      ORDER BY conname
    `);
    expect(rows).toEqual([
      { conname: 'device_volume_usage_daily_device_org_fk', condeferrable: true, condeferred: false, confupdtype: 'c', confdeltype: 'c' },
      { conname: 'device_volumes_device_org_fk', condeferrable: true, condeferred: false, confupdtype: 'c', confdeltype: 'c' },
    ]);
  });

  runDb("an org cannot read, update or delete another org's rows", async () => {
    const { orgA, orgB, deviceB } = await seedFixture();
    const volumeB = await seedVolumeWithHistory(orgB, deviceB);

    // Positive control: org B sees its own rows.
    expect(await asOrg(orgB, sql`SELECT id FROM device_volumes WHERE id = ${volumeB}::uuid`)).toHaveLength(1);
    expect(await asOrg(orgB, sql`SELECT volume_id FROM device_volume_usage_daily WHERE volume_id = ${volumeB}::uuid`)).toHaveLength(1);

    expect(await asOrg(orgA, sql`SELECT id FROM device_volumes WHERE id = ${volumeB}::uuid`)).toHaveLength(0);
    expect(await asOrg(orgA, sql`SELECT volume_id FROM device_volume_usage_daily WHERE volume_id = ${volumeB}::uuid`)).toHaveLength(0);

    expect(await asOrg(orgA, sql`
      UPDATE device_volumes SET mount_point = 'forged' WHERE id = ${volumeB}::uuid RETURNING id
    `)).toHaveLength(0);
    expect(await asOrg(orgA, sql`
      UPDATE device_volume_usage_daily SET free_bytes = 1 WHERE volume_id = ${volumeB}::uuid RETURNING volume_id
    `)).toHaveLength(0);

    expect(await asOrg(orgA, sql`
      DELETE FROM device_volume_usage_daily WHERE volume_id = ${volumeB}::uuid RETURNING volume_id
    `)).toHaveLength(0);
    expect(await asOrg(orgA, sql`DELETE FROM device_volumes WHERE id = ${volumeB}::uuid RETURNING id`)).toHaveLength(0);

    expect(await admin(sql`SELECT mount_point = 'forged' AS forged FROM device_volumes WHERE id = ${volumeB}::uuid`))
      .toEqual([{ forged: false }]);
    expect(await admin(sql`SELECT free_bytes::text FROM device_volume_usage_daily WHERE volume_id = ${volumeB}::uuid`))
      .toEqual([{ free_bytes: '300000000000' }]);
  });

  runDb('an org cannot insert a row stamped with another org', async () => {
    const { orgA, orgB, deviceB } = await seedFixture();
    const forgedVolume = await refusal(() => asOrg(orgA, insertVolume({ orgId: orgB, deviceId: deviceB })));
    expect(sqlstate(forgedVolume)).toBe('42501');

    const volumeB = await seedVolumeWithHistory(orgB, deviceB);
    const forgedDay = await refusal(() => asOrg(orgA, insertDay({ orgId: orgB, deviceId: deviceB, volumeId: volumeB, day: '2026-12-02' })));
    expect(sqlstate(forgedDay)).toBe('42501');
  });

  runDb('an org cannot move its own row to another org', async () => {
    const { orgA, orgB, deviceA, deviceB } = await seedFixture();
    const volumeA = await seedVolumeWithHistory(orgA, deviceA);

    // (deviceB, orgB) satisfies the composite device FK, so only RLS stops
    // these: the UPDATE policy's WITH CHECK, and the SELECT policy, which
    // Postgres also applies to the new row because the WHERE reads columns.
    const movedVolume = await refusal(() => asOrg(orgA, sql`
      UPDATE device_volumes SET org_id = ${orgB}::uuid, device_id = ${deviceB}::uuid WHERE id = ${volumeA}::uuid
    `));
    expect(sqlstate(movedVolume)).toBe('42501');
    const movedDay = await refusal(() => asOrg(orgA, sql`
      UPDATE device_volume_usage_daily SET org_id = ${orgB}::uuid, device_id = ${deviceB}::uuid WHERE volume_id = ${volumeA}::uuid
    `));
    expect(sqlstate(movedDay)).toBe('42501');

    expect(await orgsForDevice(deviceA)).toEqual([
      { t: 'device_volume_usage_daily', org_id: orgA },
      { t: 'device_volumes', org_id: orgA },
    ]);
  });

  runDb('a row whose org does not match its device is rejected', async () => {
    const { orgA, orgB, deviceA } = await seedFixture();
    const mismatch = await refusal(() => asSystem(insertVolume({ orgId: orgB, deviceId: deviceA })));
    expect(isPgForeignKeyViolation(mismatch, 'device_volumes_device_org_fk')).toBe(true);

    const [volumeA] = await asSystem<{ id: string }>(insertVolume({ orgId: orgA, deviceId: deviceA }));
    const dayMismatch = await refusal(() => asSystem(insertDay({ orgId: orgB, deviceId: deviceA, volumeId: volumeA!.id })));
    expect(isPgForeignKeyViolation(dayMismatch, 'device_volume_usage_daily_device_org_fk')).toBe(true);
  });

  runDb('moving a device restamps catalog and history', async () => {
    const { orgA, orgB, siteB, deviceA } = await seedFixture();
    await seedVolumeWithHistory(orgA, deviceA);

    await asSystem(sql`UPDATE devices SET org_id = ${orgB}::uuid, site_id = ${siteB}::uuid WHERE id = ${deviceA}::uuid`);

    expect(await orgsForDevice(deviceA)).toEqual([
      { t: 'device_volume_usage_daily', org_id: orgB },
      { t: 'device_volumes', org_id: orgB },
    ]);
  });

  runDb('the move commits with constraints deferred', async () => {
    const { orgA, orgB, siteB, deviceA } = await seedFixture();
    await seedVolumeWithHistory(orgA, deviceA);

    await withSystemDbAccessContext(async () => {
      await db.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
      await db.execute(sql`UPDATE devices SET org_id = ${orgB}::uuid, site_id = ${siteB}::uuid WHERE id = ${deviceA}::uuid`);
    });

    expect(await orgsForDevice(deviceA)).toEqual([
      { t: 'device_volume_usage_daily', org_id: orgB },
      { t: 'device_volumes', org_id: orgB },
    ]);
  });

  runDb('deleting a volume deletes its history', async () => {
    const { orgA, deviceA } = await seedFixture();
    const volumeA = await seedVolumeWithHistory(orgA, deviceA);
    const other = await seedVolumeWithHistory(orgA, deviceA);

    await asOrg(orgA, sql`DELETE FROM device_volumes WHERE id = ${volumeA}::uuid`);

    expect(await admin(sql`SELECT 1 FROM device_volume_usage_daily WHERE volume_id = ${volumeA}::uuid`)).toHaveLength(0);
    // The sibling volume's history is untouched.
    expect(await admin(sql`SELECT 1 FROM device_volume_usage_daily WHERE volume_id = ${other}::uuid`)).toHaveLength(1);
  });

  runDb('deleting a device deletes its volumes and history', async () => {
    const { orgA, orgB, deviceA, deviceB } = await seedFixture();
    await seedVolumeWithHistory(orgA, deviceA);
    await seedVolumeWithHistory(orgB, deviceB);

    await admin(sql`DELETE FROM devices WHERE id = ${deviceA}::uuid`);

    expect(await orgsForDevice(deviceA)).toEqual([]);
    expect(await orgsForDevice(deviceB)).toHaveLength(2);
  });

  runDb('a second row for the same volume and day is rejected', async () => {
    const { orgA, deviceA } = await seedFixture();
    const volumeA = await seedVolumeWithHistory(orgA, deviceA);

    const dup = await refusal(() => asOrg(orgA, insertDay({ orgId: orgA, deviceId: deviceA, volumeId: volumeA })));
    expect(sqlstate(dup)).toBe('23505');

    const inserted = await asOrg(orgA, sql`
      INSERT INTO device_volume_usage_daily
        (org_id, device_id, volume_id, sample_day, observed_at, total_bytes, used_bytes, free_bytes)
      VALUES (${orgA}::uuid, ${deviceA}::uuid, ${volumeA}::uuid, DATE '2026-12-01', now(), 1, 1, 1)
      ON CONFLICT (volume_id, sample_day) DO NOTHING
      RETURNING volume_id
    `);
    expect(inserted).toHaveLength(0);
    expect(await admin(sql`SELECT free_bytes::text FROM device_volume_usage_daily WHERE volume_id = ${volumeA}::uuid`))
      .toEqual([{ free_bytes: '300000000000' }]);
  });

  runDb('a device cannot have two volumes with one key', async () => {
    const { orgA, deviceA, orgB, deviceB } = await seedFixture();
    await asOrg(orgA, insertVolume({ orgId: orgA, deviceId: deviceA, volumeKey: 'c:/' }));

    const dup = await refusal(() => asOrg(orgA, insertVolume({ orgId: orgA, deviceId: deviceA, volumeKey: 'c:/' })));
    expect(sqlstate(dup)).toBe('23505');

    // The key is unique per device, not globally.
    await expect(asOrg(orgB, insertVolume({ orgId: orgB, deviceId: deviceB, volumeKey: 'c:/' }))).resolves.toHaveLength(1);
  });
});
