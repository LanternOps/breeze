/**
 * Real-PostgreSQL tenancy contract for third-party patch outcomes (#14129, plan W2a Task 2):
 * `patch_install_outcomes` (append-only history, one row per device × package × attempt) and
 * `device_broken_installs` (current state, at most one open record per device and package).
 *
 * Both are RLS shape 1 (direct org_id). On a device org move the outcome history stays with the
 * source org (it is excluded from breeze_device_child_orgid_tables(), like fix_outcomes) and the
 * device's broken-install records are deleted: their (opened_outcome_id, org_id) key names a
 * source-org outcome, so a restamp is unrepresentable. Every row here is seeded by the test.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { isPgForeignKeyViolation } from '@breeze/shared/pgErrors';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { executeOrgMerge } from '../../services/orgMerge';
import { deleteDeviceCascade, type DeviceDeletionTx } from '../../services/deviceDeletion';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const TABLES = ['device_broken_installs', 'patch_install_outcomes'] as const;

const admin = <T extends Record<string, unknown>>(query: SQL) =>
  getTestDb().execute(query) as unknown as Promise<T[]>;

const orgContext = (orgId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null,
});

const asOrg = <T extends Record<string, unknown>>(orgId: string, query: SQL) =>
  withDbAccessContext(orgContext(orgId), () => db.execute(query)) as unknown as Promise<T[]>;

const partnerContext = (partnerId: string, orgIds: string[]): DbAccessContext => ({
  scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [partnerId], userId: null,
});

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

function constraintName(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let i = 0; cur && typeof cur === 'object' && i < 5; i++) {
    const name = (cur as { constraint_name?: unknown; constraint?: unknown }).constraint_name
      ?? (cur as { constraint?: unknown }).constraint;
    if (typeof name === 'string') return name;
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
  return { partnerId: partner.id, orgA: orgA.id, orgB: orgB.id, siteA: siteA.id, siteB: siteB.id, deviceA, deviceB };
}

type OutcomeInput = {
  orgId: string;
  deviceId: string;
  packageId?: string;
  kind?: string;
  outcome?: string;
  source?: string;
  reportedBy?: string;
};

function insertOutcome(row: OutcomeInput): SQL {
  const command = row.reportedBy ?? randomUUID();
  return sql`
    INSERT INTO patch_install_outcomes
      (org_id, device_id, kind, command_id, reported_by_command_id, source, package_id,
       from_version, expected_version, acted_version, to_version, outcome, bound)
    VALUES (${row.orgId}::uuid, ${row.deviceId}::uuid, ${row.kind ?? 'install'}, ${command}::uuid, ${command}::uuid,
            ${row.source ?? 'winget'}, ${row.packageId ?? 'Zoom.Zoom'},
            '6.3.9.1100', '6.4.1.1234', '6.4.1.1234', NULL, ${row.outcome ?? 'missing'}, true)
    RETURNING id
  `;
}

function insertBroken(row: { orgId: string; deviceId: string; outcomeId: string; packageId?: string; status?: string }): SQL {
  const status = row.status ?? 'open';
  return sql`
    INSERT INTO device_broken_installs
      (org_id, device_id, source, package_id, status, from_version, failed_version, opened_outcome_id,
       restore_result, closed_at)
    VALUES (${row.orgId}::uuid, ${row.deviceId}::uuid, 'winget', ${row.packageId ?? 'Zoom.Zoom'}, ${status},
            '6.3.9.1100', '6.4.1.1234', ${row.outcomeId}::uuid, 'failed',
            ${status === 'open' ? null : new Date().toISOString()}::timestamptz)
    RETURNING id
  `;
}

/** A missing install and its open broken-install record, seeded in the org's own context. */
async function seedBroken(orgId: string, deviceId: string, packageId = 'Zoom.Zoom') {
  const [outcome] = await asOrg<{ id: string }>(orgId, insertOutcome({ orgId, deviceId, packageId }));
  const [record] = await asOrg<{ id: string }>(orgId, insertBroken({ orgId, deviceId, outcomeId: outcome!.id, packageId }));
  return { outcomeId: outcome!.id, recordId: record!.id };
}

async function orgsForDevice(deviceId: string): Promise<Array<{ t: string; org_id: string }>> {
  const rows = await admin<{ t: string; org_id: string }>(sql`
    SELECT 'device_broken_installs' AS t, org_id::text FROM device_broken_installs WHERE device_id = ${deviceId}::uuid
    UNION ALL
    SELECT 'patch_install_outcomes' AS t, org_id::text FROM patch_install_outcomes WHERE device_id = ${deviceId}::uuid
  `);
  return rows.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}

describe('patch outcome tables tenancy contract', () => {
  afterEach(() => vi.unstubAllEnvs());

  runDb('runs as a non-bypass app role (so the RLS assertions below are not vacuous)', async () => {
    const [role] = await asSystem<{ who: string; rolsuper: boolean; rolbypassrls: boolean }>(sql`
      SELECT current_user AS who, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
    `);
    expect(role).toMatchObject({ who: 'breeze_app', rolsuper: false, rolbypassrls: false });
  });

  runDb('both tables have RLS enabled and forced, with a policy per command', async () => {
    const rows = await admin<{ relname: string; rls_on: boolean; rls_forced: boolean; commands: string[] }>(sql`
      SELECT c.relname, c.relrowsecurity AS rls_on, c.relforcerowsecurity AS rls_forced,
             ARRAY_AGG(DISTINCT p.cmd ORDER BY p.cmd) AS commands
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
      WHERE n.nspname = 'public' AND c.relname IN ('device_broken_installs', 'patch_install_outcomes')
      GROUP BY c.relname, c.relrowsecurity, c.relforcerowsecurity
      ORDER BY c.relname
    `);
    expect(rows).toEqual([...TABLES].map((relname) => ({
      relname, rls_on: true, rls_forced: true, commands: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    })));
  });

  runDb('every composite key that carries org_id is deferrable', async () => {
    const rows = await admin<{ conname: string; condeferrable: boolean; condeferred: boolean; confdeltype: string }>(sql`
      SELECT conname, condeferrable, condeferred, confdeltype
      FROM pg_constraint
      WHERE conname IN ('device_broken_installs_device_org_fk', 'device_broken_installs_outcome_org_fk')
      ORDER BY conname
    `);
    expect(rows).toEqual([
      // Device delete removes the records; the BEFORE UPDATE device-move trigger deletes them before the restamp.
      { conname: 'device_broken_installs_device_org_fk', condeferrable: true, condeferred: false, confdeltype: 'c' },
      // An opening outcome cannot be deleted while a record still names it.
      { conname: 'device_broken_installs_outcome_org_fk', condeferrable: true, condeferred: false, confdeltype: 'a' },
    ]);
  });

  runDb("an org cannot read, update or delete another org's rows", async () => {
    const { orgA, orgB, deviceB } = await seedFixture();
    const { outcomeId, recordId } = await seedBroken(orgB, deviceB);

    // Positive control: org B sees its own rows.
    expect(await asOrg(orgB, sql`SELECT id FROM patch_install_outcomes WHERE id = ${outcomeId}::uuid`)).toHaveLength(1);
    expect(await asOrg(orgB, sql`SELECT id FROM device_broken_installs WHERE id = ${recordId}::uuid`)).toHaveLength(1);

    expect(await asOrg(orgA, sql`SELECT id FROM patch_install_outcomes WHERE id = ${outcomeId}::uuid`)).toHaveLength(0);
    expect(await asOrg(orgA, sql`SELECT id FROM device_broken_installs WHERE id = ${recordId}::uuid`)).toHaveLength(0);

    expect(await asOrg(orgA, sql`
      UPDATE patch_install_outcomes SET outcome = 'updated' WHERE id = ${outcomeId}::uuid RETURNING id
    `)).toHaveLength(0);
    expect(await asOrg(orgA, sql`
      UPDATE device_broken_installs SET status = 'dismissed', closed_at = now() WHERE id = ${recordId}::uuid RETURNING id
    `)).toHaveLength(0);

    expect(await asOrg(orgA, sql`DELETE FROM device_broken_installs WHERE id = ${recordId}::uuid RETURNING id`)).toHaveLength(0);
    expect(await asOrg(orgA, sql`DELETE FROM patch_install_outcomes WHERE id = ${outcomeId}::uuid RETURNING id`)).toHaveLength(0);

    expect(await admin(sql`SELECT outcome FROM patch_install_outcomes WHERE id = ${outcomeId}::uuid`)).toEqual([{ outcome: 'missing' }]);
    expect(await admin(sql`SELECT status FROM device_broken_installs WHERE id = ${recordId}::uuid`)).toEqual([{ status: 'open' }]);
  });

  runDb('an org cannot insert a row stamped with another org', async () => {
    const { orgA, orgB, deviceB } = await seedFixture();
    const forgedOutcome = await refusal(() => asOrg(orgA, insertOutcome({ orgId: orgB, deviceId: deviceB })));
    expect(sqlstate(forgedOutcome)).toBe('42501');

    const [outcome] = await asOrg<{ id: string }>(orgB, insertOutcome({ orgId: orgB, deviceId: deviceB }));
    const forgedRecord = await refusal(() => asOrg(orgA, insertBroken({ orgId: orgB, deviceId: deviceB, outcomeId: outcome!.id })));
    expect(sqlstate(forgedRecord)).toBe('42501');
  });

  runDb('an org cannot move its own row to another org', async () => {
    const { orgA, orgB, deviceA, deviceB } = await seedFixture();
    const { outcomeId, recordId } = await seedBroken(orgA, deviceA);

    const movedOutcome = await refusal(() => asOrg(orgA, sql`
      UPDATE patch_install_outcomes SET org_id = ${orgB}::uuid, device_id = ${deviceB}::uuid WHERE id = ${outcomeId}::uuid
    `));
    expect(sqlstate(movedOutcome)).toBe('42501');
    const movedRecord = await refusal(() => asOrg(orgA, sql`
      UPDATE device_broken_installs SET org_id = ${orgB}::uuid, device_id = ${deviceB}::uuid WHERE id = ${recordId}::uuid
    `));
    expect(sqlstate(movedRecord)).toBe('42501');

    expect(await orgsForDevice(deviceA)).toEqual([
      { t: 'device_broken_installs', org_id: orgA },
      { t: 'patch_install_outcomes', org_id: orgA },
    ]);
  });

  runDb("a broken-install record cannot name another org's device", async () => {
    const { orgA, deviceA, deviceB } = await seedFixture();
    const [outcome] = await asOrg<{ id: string }>(orgA, insertOutcome({ orgId: orgA, deviceId: deviceA }));

    // Org A stamps the row with its own org, so RLS passes; only the device key can refuse it.
    const crossOrg = await refusal(() => asOrg(orgA, insertBroken({ orgId: orgA, deviceId: deviceB, outcomeId: outcome!.id })));
    expect(isPgForeignKeyViolation(crossOrg, 'device_broken_installs_device_org_fk')).toBe(true);
  });

  runDb("a broken-install record cannot name another org's outcome", async () => {
    const { orgA, orgB, deviceA, deviceB } = await seedFixture();
    const [outcomeB] = await asOrg<{ id: string }>(orgB, insertOutcome({ orgId: orgB, deviceId: deviceB }));

    const crossOrg = await refusal(() => asOrg(orgA, insertBroken({ orgId: orgA, deviceId: deviceA, outcomeId: outcomeB!.id })));
    expect(isPgForeignKeyViolation(crossOrg, 'device_broken_installs_outcome_org_fk')).toBe(true);
  });

  runDb('a second open record for one device and package is rejected; a closed one is not', async () => {
    const { orgA, orgB, deviceA, deviceB } = await seedFixture();
    const { outcomeId } = await seedBroken(orgA, deviceA);

    const dup = await refusal(() => asOrg(orgA, insertBroken({ orgId: orgA, deviceId: deviceA, outcomeId })));
    expect(sqlstate(dup)).toBe('23505');
    expect(constraintName(dup)).toBe('device_broken_installs_open_uq');

    // The package id is case-insensitive: another casing is the same package.
    const dupCase = await refusal(() => asOrg(orgA, insertBroken({ orgId: orgA, deviceId: deviceA, outcomeId, packageId: 'zoom.ZOOM' })));
    expect(sqlstate(dupCase)).toBe('23505');
    expect(constraintName(dupCase)).toBe('device_broken_installs_open_uq');

    // History of closed records sits beside the open one.
    await expect(asOrg(orgA, insertBroken({ orgId: orgA, deviceId: deviceA, outcomeId, status: 'restored' })))
      .resolves.toHaveLength(1);
    // Another package on the same device, and the same package on another device, are separate records.
    await expect(asOrg(orgA, insertBroken({ orgId: orgA, deviceId: deviceA, outcomeId, packageId: '7zip.7zip' })))
      .resolves.toHaveLength(1);
    await seedBroken(orgB, deviceB);
  });

  runDb('a record is open exactly when it has no closed_at', async () => {
    const { orgA, deviceA } = await seedFixture();
    const { recordId } = await seedBroken(orgA, deviceA);

    const closedWithoutTime = await refusal(() => asOrg(orgA, sql`
      UPDATE device_broken_installs SET status = 'recovered' WHERE id = ${recordId}::uuid
    `));
    expect(sqlstate(closedWithoutTime)).toBe('23514');

    await asOrg(orgA, sql`UPDATE device_broken_installs SET status = 'recovered', closed_at = now() WHERE id = ${recordId}::uuid`);
    expect(await admin(sql`SELECT status FROM device_broken_installs WHERE id = ${recordId}::uuid`)).toEqual([{ status: 'recovered' }]);
  });

  runDb('one result cannot report the same package and kind twice', async () => {
    const { orgA, deviceA } = await seedFixture();
    const command = randomUUID();
    await asOrg(orgA, insertOutcome({ orgId: orgA, deviceId: deviceA, reportedBy: command }));

    const dup = await refusal(() => asOrg(orgA, insertOutcome({ orgId: orgA, deviceId: deviceA, reportedBy: command })));
    expect(sqlstate(dup)).toBe('23505');
    expect(constraintName(dup)).toBe('patch_install_outcomes_report_uq');

    // The same command may report the restore of that package, and another package.
    await expect(asOrg(orgA, insertOutcome({ orgId: orgA, deviceId: deviceA, reportedBy: command, kind: 'restore' })))
      .resolves.toHaveLength(1);
    await expect(asOrg(orgA, insertOutcome({ orgId: orgA, deviceId: deviceA, reportedBy: command, packageId: '7zip.7zip' })))
      .resolves.toHaveLength(1);
  });

  runDb('vocabulary and device-text checks refuse values outside the contract', async () => {
    const { orgA, deviceA } = await seedFixture();
    const bad: Array<[string, OutcomeInput]> = [
      ['unknown outcome', { orgId: orgA, deviceId: deviceA, outcome: 'broken' }],
      ['unknown kind', { orgId: orgA, deviceId: deviceA, kind: 'uninstall' }],
      ['patches.source instead of the provider', { orgId: orgA, deviceId: deviceA, source: 'third_party' }],
      ['a package id with a space', { orgId: orgA, deviceId: deviceA, packageId: 'Zoom Zoom' }],
      ['a 129-character package id', { orgId: orgA, deviceId: deviceA, packageId: `a${'b'.repeat(128)}` }],
    ];
    for (const [label, row] of bad) {
      const err = await refusal(() => asOrg(orgA, insertOutcome(row)));
      expect(sqlstate(err), label).toBe('23514');
    }

    const longVersion = await refusal(() => asOrg(orgA, sql`
      INSERT INTO patch_install_outcomes
        (org_id, device_id, kind, command_id, reported_by_command_id, source, package_id, to_version, outcome, bound)
      VALUES (${orgA}::uuid, ${deviceA}::uuid, 'install', gen_random_uuid(), gen_random_uuid(), 'winget', 'Zoom.Zoom',
              ${'1'.repeat(4096)}, 'updated', true)
    `));
    expect(sqlstate(longVersion)).toBe('23514');

    const badCode = await refusal(() => asOrg(orgA, sql`
      INSERT INTO patch_install_outcomes
        (org_id, device_id, kind, command_id, reported_by_command_id, source, package_id, outcome, bound, winget_code)
      VALUES (${orgA}::uuid, ${deviceA}::uuid, 'install', gen_random_uuid(), gen_random_uuid(), 'winget', 'Zoom.Zoom',
              'updated', true, 'installer said: no')
    `));
    expect(sqlstate(badCode)).toBe('23514');

    const badFailureClass = await refusal(() => asOrg(orgA, sql`
      INSERT INTO patch_install_outcomes
        (org_id, device_id, kind, command_id, reported_by_command_id, source, package_id, outcome, bound, failure_class)
      VALUES (${orgA}::uuid, ${deviceA}::uuid, 'install', gen_random_uuid(), gen_random_uuid(), 'winget', 'Zoom.Zoom',
              'other', true, 'cosmic_rays')
    `));
    expect(sqlstate(badFailureClass)).toBe('23514');
  });

  runDb('a device move leaves outcome history with the source org and deletes broken-install records', async () => {
    const { orgA, orgB, siteA, siteB, deviceA } = await seedFixture();
    const control = (await createDevice({ orgId: orgA, siteId: siteA })).id;
    const { outcomeId } = await seedBroken(orgA, deviceA);
    const closed = await seedBroken(orgA, deviceA, '7zip.7zip');
    await asOrg(orgA, sql`UPDATE device_broken_installs SET status = 'dismissed', closed_at = now() WHERE id = ${closed.recordId}::uuid`);
    await seedBroken(orgA, control);

    await asSystem(sql`UPDATE devices SET org_id = ${orgB}::uuid, site_id = ${siteB}::uuid WHERE id = ${deviceA}::uuid`);

    // Open and closed records both go; the outcomes stay behind in the source org.
    expect(await orgsForDevice(deviceA)).toEqual([
      { t: 'patch_install_outcomes', org_id: orgA },
      { t: 'patch_install_outcomes', org_id: orgA },
    ]);
    // A device of the same org that did not move keeps its record.
    expect(await orgsForDevice(control)).toEqual([
      { t: 'device_broken_installs', org_id: orgA },
      { t: 'patch_install_outcomes', org_id: orgA },
    ]);
    // The source org still reads its history; the target org does not inherit it.
    expect(await asOrg(orgA, sql`SELECT id FROM patch_install_outcomes WHERE id = ${outcomeId}::uuid`)).toHaveLength(1);
    expect(await asOrg(orgB, sql`SELECT id FROM patch_install_outcomes WHERE device_id = ${deviceA}::uuid`)).toHaveLength(0);
  });

  runDb('an update that does not change the org leaves the records alone', async () => {
    const { orgA, siteA, deviceA } = await seedFixture();
    await seedBroken(orgA, deviceA);
    const otherSite = await createSite({ orgId: orgA });

    await asSystem(sql`UPDATE devices SET site_id = ${otherSite.id}::uuid WHERE id = ${deviceA}::uuid`);
    await asSystem(sql`UPDATE devices SET org_id = ${orgA}::uuid, site_id = ${siteA}::uuid WHERE id = ${deviceA}::uuid`);

    expect(await orgsForDevice(deviceA)).toEqual([
      { t: 'device_broken_installs', org_id: orgA },
      { t: 'patch_install_outcomes', org_id: orgA },
    ]);
  });

  runDb("the move trigger gives the caller's tenant scope back", async () => {
    const { partnerId, orgA, orgB, siteB, deviceA } = await seedFixture();
    await seedBroken(orgA, deviceA);

    const scopes = await withDbAccessContext(partnerContext(partnerId, [orgA, orgB]), async () => {
      const read = async () => ((await db.execute(sql`SELECT current_setting('breeze.scope', true) AS s`)) as unknown as Array<{ s: string }>)[0]!.s;
      const before = await read();
      await db.execute(sql`UPDATE devices SET org_id = ${orgB}::uuid, site_id = ${siteB}::uuid WHERE id = ${deviceA}::uuid`);
      return { before, after: await read() };
    });

    expect(scopes.before).toBe('partner');
    expect(scopes.after).toBe('partner');
    expect(await orgsForDevice(deviceA)).toEqual([{ t: 'patch_install_outcomes', org_id: orgA }]);
  });

  runDb('the app-level device move deletes the records and keeps the history in the source org', async () => {
    const { partnerId, orgA, orgB, siteB, deviceA } = await seedFixture();
    await seedBroken(orgA, deviceA);
    const actor = await createUser({ partnerId });

    await withDbAccessContext(partnerContext(partnerId, [orgA, orgB]), () =>
      db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
        deviceId: deviceA,
        sourceOrgId: orgA,
        targetOrgId: orgB,
        targetSiteId: siteB,
        targetOrgName: 'target',
        deviceLinkGroupId: null,
        acceptCurrencyMismatch: false,
        actor: { userId: actor.id, allowedSiteIds: undefined },
        stepUp: null,
        via: 'generic_move',
      })));

    expect(await admin(sql`SELECT org_id::text FROM devices WHERE id = ${deviceA}::uuid`)).toEqual([{ org_id: orgB }]);
    expect(await orgsForDevice(deviceA)).toEqual([{ t: 'patch_install_outcomes', org_id: orgA }]);
  });

  runDb('device deletion reclaims the records before their outcomes', async () => {
    const { orgA, siteA, deviceA } = await seedFixture();
    const control = (await createDevice({ orgId: orgA, siteId: siteA })).id;
    await seedBroken(orgA, deviceA);
    await seedBroken(orgA, control);

    await withSystemDbAccessContext(() => db.transaction(async (tx) => {
      await deleteDeviceCascade(tx as unknown as DeviceDeletionTx, deviceA);
    }));

    expect(await orgsForDevice(deviceA)).toEqual([]);
    expect(await orgsForDevice(control)).toHaveLength(2);
  });

  runDb('the device move commits with constraints deferred', async () => {
    const { orgA, orgB, siteB, deviceA } = await seedFixture();
    await seedBroken(orgA, deviceA);

    await withSystemDbAccessContext(async () => {
      await db.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
      await db.execute(sql`UPDATE devices SET org_id = ${orgB}::uuid, site_id = ${siteB}::uuid WHERE id = ${deviceA}::uuid`);
    });

    expect(await orgsForDevice(deviceA)).toEqual([{ t: 'patch_install_outcomes', org_id: orgA }]);
  });

  runDb('the device-child restamp loop skips outcome history and the move trigger is installed', async () => {
    const discovered = await admin<{ t: string }>(sql`SELECT public.breeze_device_child_orgid_tables() AS t`);
    const names = discovered.map((r) => r.t);
    expect(names).not.toContain('patch_install_outcomes');

    const triggers = await admin<{ tgname: string; timing: string }>(sql`
      SELECT tgname, CASE WHEN (tgtype & 2) = 2 THEN 'BEFORE' ELSE 'AFTER' END AS timing
      FROM pg_trigger
      WHERE tgrelid = 'public.devices'::regclass AND NOT tgisinternal
        AND tgname = 'breeze_patch_broken_installs_device_moved'
    `);
    expect(triggers).toEqual([{ tgname: 'breeze_patch_broken_installs_device_moved', timing: 'BEFORE' }]);
  });

  runDb('deleting a device deletes its broken-install records', async () => {
    const { orgA, siteA, deviceA } = await seedFixture();
    const control = (await createDevice({ orgId: orgA, siteId: siteA })).id;
    await seedBroken(orgA, deviceA);
    await seedBroken(orgA, control);

    await admin(sql`DELETE FROM devices WHERE id = ${deviceA}::uuid`);

    expect(await admin(sql`SELECT 1 FROM device_broken_installs WHERE device_id = ${deviceA}::uuid`)).toHaveLength(0);
    expect(await admin(sql`SELECT 1 FROM device_broken_installs WHERE device_id = ${control}::uuid`)).toHaveLength(1);
    // The outcomes carry no device key (history must outlive a move), so a raw device delete
    // leaves them; deleteDeviceCascade removes them through CORE_DEVICE_CASCADE_DELETE_TABLES.
    expect(await admin(sql`SELECT 1 FROM patch_install_outcomes WHERE device_id = ${deviceA}::uuid`)).toHaveLength(1);
  });

  runDb("an org merge moves both orgs' outcomes and records under the survivor", async () => {
    const partner = await createPartner();
    const loser = await createOrganization({ partnerId: partner.id });
    const survivor = await createOrganization({ partnerId: partner.id });
    const loserDevice = (await createDevice({ orgId: loser.id, siteId: (await createSite({ orgId: loser.id })).id })).id;
    const survivorDevice = (await createDevice({ orgId: survivor.id, siteId: (await createSite({ orgId: survivor.id })).id })).id;
    const actor = await createUser({ partnerId: partner.id, orgId: survivor.id });

    const loserRows = await seedBroken(loser.id, loserDevice);
    const survivorRows = await seedBroken(survivor.id, survivorDevice);

    vi.stubEnv('ORG_MERGE_FENCE_DRAIN_MS', '0');
    await executeOrgMerge({
      loserOrgId: loser.id,
      survivorOrgId: survivor.id,
      partnerId: partner.id,
      performedBy: actor!.id,
      performedByEmail: actor!.email,
    });

    expect(await orgsForDevice(loserDevice)).toEqual([
      { t: 'device_broken_installs', org_id: survivor.id },
      { t: 'patch_install_outcomes', org_id: survivor.id },
    ]);
    expect(await orgsForDevice(survivorDevice)).toEqual([
      { t: 'device_broken_installs', org_id: survivor.id },
      { t: 'patch_install_outcomes', org_id: survivor.id },
    ]);
    // The merge keeps each record's link to its opening outcome.
    expect(await admin(sql`
      SELECT opened_outcome_id::text AS o FROM device_broken_installs
      WHERE id IN (${loserRows.recordId}::uuid, ${survivorRows.recordId}::uuid) ORDER BY o
    `)).toEqual([loserRows.outcomeId, survivorRows.outcomeId].sort().map((o) => ({ o })));
  });
});
