/**
 * Printer supplies W01a (#13018, spec §5.3): schema and tenancy of the four network printer tables. Fixture writes go
 * through the admin connection; the tenant-scoped statements go through the breeze_app pool under an org context, so
 * every denial below is real RLS or a real composite-FK refusal.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { db, withDbAccessContext } from '../../db';
import { isPgForeignKeyViolation, pgErrorCode } from '../../utils/pgErrors';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';
import { orgContext } from './topology-fixtures';

const TABLES = ['network_printers', 'network_printer_supplies',
  'network_printer_daily_readings', 'network_printer_supply_daily_readings'] as const;

const admin = <T = Record<string, unknown>>(query: SQL) => getTestDb().execute(query) as unknown as Promise<T[]>;
const scoped = <T>(orgId: string, action: () => Promise<T>) => withDbAccessContext(orgContext(orgId), action);
const asOrg = <T = Record<string, unknown>>(orgId: string, query: SQL) =>
  scoped(orgId, () => db.execute(query)) as unknown as Promise<T[]>;

async function failure(work: Promise<unknown>): Promise<unknown> {
  try { await work; } catch (err) { return err; }
  throw new Error('expected the statement to be refused, but it succeeded');
}
async function rejectsCode(work: Promise<unknown>, code: string) {
  expect(pgErrorCode(await failure(work))).toBe(code);
}

/** One tenant: an org with a site, a discovered printer asset and its SNMP enrollment. */
async function tenant(partnerId: string) {
  const org = await createOrganization({ partnerId });
  const site = await createSite({ orgId: org.id });
  const [asset] = await admin<{ id: string }>(sql`INSERT INTO discovered_assets (org_id, site_id, ip_address, asset_type)
    VALUES (${org.id}::uuid, ${site.id}::uuid, '192.168.1.40', 'printer') RETURNING id`);
  const [enrollment] = await admin<{ id: string }>(sql`INSERT INTO snmp_devices (org_id, asset_id, name, ip_address, snmp_version)
    VALUES (${org.id}::uuid, ${asset!.id}::uuid, 'HP M479', '192.168.1.40', 'v2c') RETURNING id`);
  return { orgId: org.id, siteId: site.id, assetId: asset!.id, snmpDeviceId: enrollment!.id };
}

async function twoOrgs() {
  const partner = await createPartner();
  return { a: await tenant(partner.id), b: await tenant(partner.id) };
}

const printerRow = (snmpDeviceId: string, orgId: string) => sql`INSERT INTO network_printers
  (snmp_device_id, org_id, serial_number, life_count, first_reading_at, observed_at)
  VALUES (${snmpDeviceId}::uuid, ${orgId}::uuid, 'VNB3K12345', 184220, now(), now())`;

/** A minimal valid row for each table, so every check below runs against all four. */
const rowFor = (table: (typeof TABLES)[number], snmpDeviceId: string, orgId: string): SQL => {
  const sd = sql`${snmpDeviceId}::uuid`;
  const org = sql`${orgId}::uuid`;
  switch (table) {
    case 'network_printers': return printerRow(snmpDeviceId, orgId);
    case 'network_printer_supplies': return sql`INSERT INTO network_printer_supplies
      (snmp_device_id, org_id, supply_instance, first_seen_at, observed_at) VALUES (${sd}, ${org}, '1.1', now(), now())`;
    case 'network_printer_daily_readings': return sql`INSERT INTO network_printer_daily_readings
      (snmp_device_id, org_id, reading_date) VALUES (${sd}, ${org}, '2026-12-01')`;
    case 'network_printer_supply_daily_readings': return sql`INSERT INTO network_printer_supply_daily_readings
      (snmp_device_id, org_id, supply_instance, reading_date) VALUES (${sd}, ${org}, '1.1', '2026-12-01')`;
  }
};

describe('network printers: RLS and composite tenancy FKs', () => {
  it('every table has RLS enabled and forced with the four org-isolation policies', async () => {
    for (const table of TABLES) {
      const [rel] = await admin<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = ${`public.${table}`}::regclass`);
      expect(rel, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const policies = await admin<{ cmd: string }>(
        sql`SELECT cmd FROM pg_policies WHERE schemaname = 'public' AND tablename = ${table}`);
      expect(policies.map((p) => p.cmd).sort(), table).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
    }
  });

  it('refuses a cross-tenant insert and a cross-tenant org_id rewrite', async () => {
    const role = await db.execute(sql`SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(role[0]).toMatchObject({ current_user: 'breeze_app', rolsuper: false, rolbypassrls: false });
    const { a, b } = await twoOrgs();
    await rejectsCode(asOrg(b.orgId, printerRow(a.snmpDeviceId, a.orgId)), '42501');
    expect(await admin(sql`SELECT 1 FROM network_printers WHERE snmp_device_id = ${a.snmpDeviceId}::uuid`)).toHaveLength(0);

    await asOrg(a.orgId, printerRow(a.snmpDeviceId, a.orgId));
    const own = sql`snmp_device_id = ${a.snmpDeviceId}::uuid`;
    expect(await asOrg(a.orgId, sql`SELECT snmp_device_id FROM network_printers WHERE ${own}`)).toHaveLength(1);
    expect(await asOrg(b.orgId, sql`SELECT snmp_device_id FROM network_printers WHERE ${own}`)).toHaveLength(0);
    await rejectsCode(asOrg(a.orgId, sql`UPDATE network_printers SET org_id = ${b.orgId}::uuid WHERE ${own}`), '42501');
    expect(await admin(sql`SELECT org_id FROM network_printers WHERE ${own}`)).toEqual([{ org_id: a.orgId }]);
  });

  it('isolates every table by org: insert, read and delete across tenants', async () => {
    const { a, b } = await twoOrgs();
    for (const table of TABLES) {
      const t = sql.identifier(table);
      const own = sql`snmp_device_id = ${a.snmpDeviceId}::uuid`;
      await rejectsCode(asOrg(b.orgId, rowFor(table, a.snmpDeviceId, a.orgId)), '42501');
      expect(await admin(sql`SELECT 1 FROM ${t} WHERE ${own}`), table).toHaveLength(0);

      await asOrg(a.orgId, rowFor(table, a.snmpDeviceId, a.orgId));
      expect(await asOrg(a.orgId, sql`SELECT 1 FROM ${t} WHERE ${own}`), table).toHaveLength(1);
      expect(await asOrg(b.orgId, sql`SELECT 1 FROM ${t} WHERE ${own}`), table).toHaveLength(0);
      expect(await asOrg(b.orgId, sql`DELETE FROM ${t} WHERE ${own} RETURNING 1`), table).toHaveLength(0);
      expect(await admin(sql`SELECT 1 FROM ${t} WHERE ${own}`), table).toHaveLength(1);
    }
  });

  it('refuses a row in a different org from its enrollment, on every table', async () => {
    const { a, b } = await twoOrgs();
    for (const table of TABLES) {
      const err = await failure(admin(rowFor(table, a.snmpDeviceId, b.orgId)));
      expect(pgErrorCode(err), table).toBe('23503');
      expect(isPgForeignKeyViolation(err, `${table}_snmp_device_org_fk`), String((err as Error)?.message)).toBe(true);
    }
  });

  it('every composite FK is (snmp_device_id, org_id) -> snmp_devices (id, org_id), deferrable, initially immediate, ON DELETE CASCADE', async () => {
    const rows = await admin<{ conname: string; def: string; condeferrable: boolean; condeferred: boolean; confdeltype: string; confupdtype: string }>(sql`
      SELECT conname, pg_get_constraintdef(oid) AS def, condeferrable, condeferred, confdeltype::text, confupdtype::text
        FROM pg_constraint WHERE contype = 'f' AND conname LIKE 'network_printer%_snmp_device_org_fk'`);
    expect(rows.map((r) => r.conname).sort()).toEqual(TABLES.map((t) => `${t}_snmp_device_org_fk`).sort());
    for (const row of rows) {
      expect(row.def, row.conname).toMatch(/^FOREIGN KEY \(snmp_device_id, org_id\) REFERENCES (public\.)?snmp_devices\(id, org_id\)/);
      expect(row).toMatchObject({ condeferrable: true, condeferred: false, confdeltype: 'c', confupdtype: 'a' });
    }
  });

  it('deleting the enrollment removes its printer rows', async () => {
    const { a, b } = await twoOrgs();
    for (const t of [a, b]) {
      await admin(printerRow(t.snmpDeviceId, t.orgId));
      await admin(sql`INSERT INTO network_printer_supplies (snmp_device_id, org_id, supply_instance, supply_type, description,
        colorant, level, max_capacity, first_seen_at, observed_at)
        VALUES (${t.snmpDeviceId}::uuid, ${t.orgId}::uuid, '1.1', 3, 'Black Cartridge', 'black', -3, 100, now(), now())`);
      await admin(sql`INSERT INTO network_printer_daily_readings (snmp_device_id, org_id, reading_date, life_count, serial_number)
        VALUES (${t.snmpDeviceId}::uuid, ${t.orgId}::uuid, '2026-12-01', 184220, 'VNB3K12345')`);
      await admin(sql`INSERT INTO network_printer_supply_daily_readings (snmp_device_id, org_id, supply_instance, reading_date, level, max_capacity)
        VALUES (${t.snmpDeviceId}::uuid, ${t.orgId}::uuid, '1.1', '2026-12-01', 40, 100)`);
    }
    await admin(sql`DELETE FROM snmp_devices WHERE id = ${a.snmpDeviceId}::uuid`);
    for (const table of TABLES) {
      const t = sql.identifier(table);
      expect(await admin(sql`SELECT 1 FROM ${t} WHERE snmp_device_id = ${a.snmpDeviceId}::uuid`), table).toHaveLength(0);
      // Control: the other enrollment's rows are untouched, so the cascade is per enrollment.
      expect(await admin(sql`SELECT 1 FROM ${t} WHERE snmp_device_id = ${b.snmpDeviceId}::uuid`), table).toHaveLength(1);
    }
  });

  it('breeze_app holds SELECT, INSERT, UPDATE and DELETE on every table', async () => {
    for (const table of TABLES) {
      const [row] = await admin<{ ok: boolean }>(sql`
        SELECT bool_and(has_table_privilege('breeze_app', ${`public.${table}`}, p)) AS ok
          FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p`);
      expect(row?.ok, table).toBe(true);
    }
  });
});
