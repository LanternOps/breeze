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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { isPgForeignKeyViolation } from '@breeze/shared/pgErrors';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { executeOrgMerge } from '../../services/orgMerge';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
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

interface DayRow extends Record<string, unknown> {
  volume_id: string;
  sample_day: string;
  total_bytes: string;
  used_bytes: string;
  free_bytes: string;
}

/** Every history row of `deviceId`, in a stable order. */
function historyOf(deviceId: string): SQL {
  return sql`
    SELECT volume_id::text, sample_day::text, total_bytes::text, used_bytes::text, free_bytes::text
    FROM device_volume_usage_daily WHERE device_id = ${deviceId}::uuid
    ORDER BY volume_id, sample_day
  `;
}

/** `volumes` catalog rows on `deviceId`, each with one history row per day, all with distinct byte values. */
async function seedHistory(orgId: string, deviceId: string, volumes: number, days: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (let v = 0; v < volumes; v++) {
    const [volume] = await asOrg<{ id: string }>(orgId, insertVolume({ orgId, deviceId }));
    ids.push(volume!.id);
    for (const [d, day] of days.entries()) {
      const free = 1_000_000 * (v + 1) + d;
      await asOrg(orgId, sql`
        INSERT INTO device_volume_usage_daily
          (org_id, device_id, volume_id, sample_day, observed_at, total_bytes, used_bytes, free_bytes)
        VALUES (${orgId}::uuid, ${deviceId}::uuid, ${volume!.id}::uuid, ${day}::date, now(),
                ${free * 3}, ${free * 2}, ${free})
      `);
    }
  }
  return ids;
}

/** The plan Postgres picks for `query` with sequential scans priced out. */
async function planOf(query: SQL): Promise<string> {
  const rows = await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    return tx.execute(sql`EXPLAIN ${query}`);
  }) as unknown as Array<{ 'QUERY PLAN': string }>;
  return rows.map((r) => r['QUERY PLAN']).join('\n');
}

describe('device volume history tenancy contract', () => {
  afterEach(() => vi.unstubAllEnvs());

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

    const othersBefore = (await admin<DayRow>(historyOf(deviceA))).filter((r) => r.volume_id === other);
    expect(othersBefore).toHaveLength(1);

    await asOrg(orgA, sql`DELETE FROM device_volumes WHERE id = ${volumeA}::uuid`);

    expect(await admin(sql`SELECT 1 FROM device_volume_usage_daily WHERE volume_id = ${volumeA}::uuid`)).toHaveLength(0);
    // Nothing else goes: the sibling volume, its history and the device stay.
    expect(await admin<DayRow>(historyOf(deviceA))).toEqual(othersBefore);
    expect(await admin(sql`SELECT id::text FROM device_volumes WHERE device_id = ${deviceA}::uuid`)).toEqual([{ id: other }]);
    expect(await admin(sql`SELECT 1 FROM devices WHERE id = ${deviceA}::uuid`)).toHaveLength(1);
  });

  runDb('deleting a device deletes its volumes and history', async () => {
    const { orgA, orgB, siteA, deviceA, deviceB } = await seedFixture();
    const control = (await createDevice({ orgId: orgA, siteId: siteA })).id;
    await seedHistory(orgA, deviceA, 2, ['2026-11-01', '2026-11-02']);
    await seedHistory(orgA, control, 1, ['2026-11-01']);
    await seedVolumeWithHistory(orgB, deviceB);
    const controlBefore = await admin<DayRow>(historyOf(control));
    expect(await orgsForDevice(deviceA)).toHaveLength(6);

    await admin(sql`DELETE FROM devices WHERE id = ${deviceA}::uuid`);

    expect(await orgsForDevice(deviceA)).toEqual([]);
    // Control devices, in the same org and in another, keep every row.
    expect(await admin<DayRow>(historyOf(control))).toEqual(controlBefore);
    expect(await admin(sql`SELECT 1 FROM device_volumes WHERE device_id = ${control}::uuid`)).toHaveLength(1);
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

  runDb("a history row cannot name another device's volume, across orgs or inside one", async () => {
    const { orgA, orgB, siteA, deviceA, deviceB } = await seedFixture();
    const volumeB = await seedVolumeWithHistory(orgB, deviceB);

    // Org A stamps the row with its own org and device, so RLS and the device key
    // both pass; only the (volume_id, device_id) key can refuse it.
    const crossOrg = await refusal(() => asOrg(orgA, insertDay({ orgId: orgA, deviceId: deviceA, volumeId: volumeB, day: '2026-12-05' })));
    expect(isPgForeignKeyViolation(crossOrg, 'device_volume_usage_daily_volume_device_fk')).toBe(true);

    // The refused row did not take org B's (volume, day) slot.
    const own = await asOrg(orgB, sql`
      INSERT INTO device_volume_usage_daily
        (org_id, device_id, volume_id, sample_day, observed_at, total_bytes, used_bytes, free_bytes)
      VALUES (${orgB}::uuid, ${deviceB}::uuid, ${volumeB}::uuid, DATE '2026-12-05', now(), 3, 2, 1)
      ON CONFLICT (volume_id, sample_day) DO NOTHING
      RETURNING volume_id
    `);
    expect(own).toHaveLength(1);

    // Two devices of one org: still refused.
    const sibling = (await createDevice({ orgId: orgA, siteId: siteA })).id;
    const volumeSibling = await seedVolumeWithHistory(orgA, sibling);
    const sameOrg = await refusal(() => asOrg(orgA, insertDay({ orgId: orgA, deviceId: deviceA, volumeId: volumeSibling, day: '2026-12-05' })));
    expect(isPgForeignKeyViolation(sameOrg, 'device_volume_usage_daily_volume_device_fk')).toBe(true);
  });

  runDb('a volume with history cannot be handed to another device', async () => {
    const { orgA, siteA, deviceA } = await seedFixture();
    const sibling = (await createDevice({ orgId: orgA, siteId: siteA })).id;
    const volumeA = await seedVolumeWithHistory(orgA, deviceA);

    // RLS and the catalog's device key both allow this; only the history row's
    // (volume_id, device_id) key notices its volume would leave its device.
    const moved = await refusal(() => asOrg(orgA, sql`
      UPDATE device_volumes SET device_id = ${sibling}::uuid WHERE id = ${volumeA}::uuid
    `));
    expect(isPgForeignKeyViolation(moved, 'device_volume_usage_daily_volume_device_fk')).toBe(true);
    expect(await admin(sql`SELECT device_id::text FROM device_volumes WHERE id = ${volumeA}::uuid`))
      .toEqual([{ device_id: deviceA }]);
  });

  runDb('the volume key is deferrable, initially immediate, no action on update and cascade on delete', async () => {
    const rows = await admin(sql`
      SELECT pg_get_constraintdef(oid) AS def, condeferrable, condeferred, confupdtype, confdeltype
      FROM pg_constraint WHERE conname = 'device_volume_usage_daily_volume_device_fk'
    `);
    expect(rows).toEqual([{
      def: 'FOREIGN KEY (volume_id, device_id) REFERENCES device_volumes(id, device_id) ON DELETE CASCADE DEFERRABLE',
      condeferrable: true,
      condeferred: false,
      confupdtype: 'a',
      confdeltype: 'c',
    }]);
  });

  runDb('a device move with constraints immediate carries every volume, day and value', async () => {
    const { orgA, orgB, siteB, deviceA } = await seedFixture();
    const volumes = await seedHistory(orgA, deviceA, 3, ['2026-11-01', '2026-11-02', '2026-11-03']);
    const before = await admin<DayRow>(historyOf(deviceA));
    expect(before).toHaveLength(9);

    await asSystem(sql`UPDATE devices SET org_id = ${orgB}::uuid, site_id = ${siteB}::uuid WHERE id = ${deviceA}::uuid`);

    expect(await asOrg<DayRow>(orgB, historyOf(deviceA))).toEqual(before);
    expect((await asOrg<{ id: string }>(orgB, sql`
      SELECT id::text FROM device_volumes WHERE device_id = ${deviceA}::uuid ORDER BY id
    `)).map((r) => r.id)).toEqual([...volumes].sort());
    expect(await asOrg(orgA, historyOf(deviceA))).toEqual([]);
    expect(await asOrg(orgA, sql`SELECT id FROM device_volumes WHERE device_id = ${deviceA}::uuid`)).toEqual([]);
  });

  runDb("an org merge keeps both orgs' catalogs and samples under the survivor", async () => {
    const partner = await createPartner();
    const loser = await createOrganization({ partnerId: partner.id });
    const survivor = await createOrganization({ partnerId: partner.id });
    const loserDevice = (await createDevice({ orgId: loser.id, siteId: (await createSite({ orgId: loser.id })).id })).id;
    const survivorDevice = (await createDevice({ orgId: survivor.id, siteId: (await createSite({ orgId: survivor.id })).id })).id;
    const actor = await createUser({ partnerId: partner.id, orgId: survivor.id });

    // Same mount key and the same sample day on both sides.
    const [loserVolume] = await asOrg<{ id: string }>(loser.id, insertVolume({ orgId: loser.id, deviceId: loserDevice, volumeKey: 'c:/' }));
    const [survivorVolume] = await asOrg<{ id: string }>(survivor.id, insertVolume({ orgId: survivor.id, deviceId: survivorDevice, volumeKey: 'c:/' }));
    await asOrg(loser.id, insertDay({ orgId: loser.id, deviceId: loserDevice, volumeId: loserVolume!.id }));
    await asOrg(survivor.id, insertDay({ orgId: survivor.id, deviceId: survivorDevice, volumeId: survivorVolume!.id }));
    const loserBefore = await admin<DayRow>(historyOf(loserDevice));
    const survivorBefore = await admin<DayRow>(historyOf(survivorDevice));
    expect(loserBefore).toHaveLength(1);
    expect(survivorBefore).toHaveLength(1);

    vi.stubEnv('ORG_MERGE_FENCE_DRAIN_MS', '0');
    await executeOrgMerge({
      loserOrgId: loser.id,
      survivorOrgId: survivor.id,
      partnerId: partner.id,
      performedBy: actor!.id,
      performedByEmail: actor!.email,
    });

    expect(await admin(sql`
      SELECT id::text, org_id::text, volume_key FROM device_volumes
      WHERE device_id IN (${loserDevice}::uuid, ${survivorDevice}::uuid) ORDER BY id
    `)).toEqual([
      { id: loserVolume!.id, org_id: survivor.id, volume_key: 'c:/' },
      { id: survivorVolume!.id, org_id: survivor.id, volume_key: 'c:/' },
    ].sort((a, b) => (a.id < b.id ? -1 : 1)));
    expect(await asOrg<DayRow>(survivor.id, historyOf(loserDevice))).toEqual(loserBefore);
    expect(await asOrg<DayRow>(survivor.id, historyOf(survivorDevice))).toEqual(survivorBefore);
    expect(await admin(sql`SELECT DISTINCT org_id::text FROM device_volume_usage_daily
      WHERE device_id IN (${loserDevice}::uuid, ${survivorDevice}::uuid)`)).toEqual([{ org_id: survivor.id }]);
  });

  runDb("the device key's cascade and org-wide deletes use the history table's indexes", async () => {
    const device = sql.raw(`'${randomUUID()}'::uuid`);
    const org = sql.raw(`'${randomUUID()}'::uuid`);
    // The device key's cascade lookup. On an empty test table both new indexes
    // cost the same, so the planner may pick either; with real data device_id is
    // the selective one. What must hold is that it never scans the table.
    const cascade = await planOf(sql`DELETE FROM ONLY device_volume_usage_daily WHERE device_id = ${device} AND org_id = ${org}`);
    expect(cascade).toMatch(/device_volume_usage_daily_(device|org)_idx/);
    expect(cascade).not.toContain('Seq Scan');
    // Each index serves the lookup that only it can serve.
    expect(await planOf(sql`DELETE FROM ONLY device_volume_usage_daily WHERE device_id = ${device}`))
      .toContain('device_volume_usage_daily_device_idx');
    expect(await planOf(sql`DELETE FROM ONLY device_volume_usage_daily WHERE org_id = ${org}`))
      .toContain('device_volume_usage_daily_org_idx');
  });
});
