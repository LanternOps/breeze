/**
 * Printer supplies W01a (#13018, spec §9 and §14): the four network printer tables through an org merge and an org
 * delete, on real Postgres with the real executeOrgMerge and cascadeDeleteOrg.
 *
 * The merge case is the risky one. Both orgs hold a printer at the same IP, so the discovered_assets executor folds
 * the loser's asset into the survivor's and re-homes the loser's snmp_devices row onto it. The printer rows are keyed
 * on (snmp_device_id, org_id) -> snmp_devices(id, org_id), a DEFERRABLE composite FK: the enrollment's org_id and its
 * printer rows' org_id are re-pointed in separate statements, so a non-deferrable FK would abort the merge (23503).
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { executeOrgMerge } from '../../services/orgMerge';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { createOrganization, createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const TABLES = ['network_printers', 'network_printer_supplies',
  'network_printer_daily_readings', 'network_printer_supply_daily_readings'] as const;
const PRINTER_IP = '192.0.2.50';

const admin = <T = Record<string, unknown>>(query: SQL) => getTestDb().execute(query) as unknown as Promise<T[]>;
const one = async (query: SQL) => (await admin<{ id: string }>(query))[0]!.id;

let priorDrain: string | undefined;
beforeEach(() => { priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS; process.env.ORG_MERGE_FENCE_DRAIN_MS = '0'; });
afterEach(() => { if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS; else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain; });

interface Pair { env: TestEnvironment; loser: string; loserSite: string; survivor: string; survivorSite: string }

async function pair(): Promise<Pair> {
  const env = await setupTestEnvironment();
  const survivor = await createOrganization({ partnerId: env.partner.id });
  const survivorSite = await createSite({ orgId: survivor.id });
  return { env, loser: env.organization.id, loserSite: env.site.id, survivor: survivor.id, survivorSite: survivorSite.id };
}

/** A printer asset at PRINTER_IP, its SNMP enrollment, and one row in each of the four printer tables. */
async function enrolledPrinter(orgId: string, siteId: string, serial: string): Promise<string> {
  const asset = await one(sql`INSERT INTO discovered_assets (org_id, site_id, ip_address, asset_type)
    VALUES (${orgId}::uuid, ${siteId}::uuid, ${PRINTER_IP}, 'printer') RETURNING id`);
  const enrollment = await one(sql`INSERT INTO snmp_devices (org_id, asset_id, name, ip_address, snmp_version)
    VALUES (${orgId}::uuid, ${asset}::uuid, 'HP M479', ${PRINTER_IP}, 'v2c') RETURNING id`);
  await admin(sql`INSERT INTO network_printers (snmp_device_id, org_id, serial_number, life_count, first_reading_at, observed_at)
    VALUES (${enrollment}::uuid, ${orgId}::uuid, ${serial}, 184220, now(), now())`);
  await admin(sql`INSERT INTO network_printer_supplies (snmp_device_id, org_id, supply_instance, supply_type, description,
    colorant, level, max_capacity, first_seen_at, observed_at)
    VALUES (${enrollment}::uuid, ${orgId}::uuid, '1.1', 3, 'Black Cartridge', 'black', 40, 100, now(), now())`);
  await admin(sql`INSERT INTO network_printer_daily_readings (snmp_device_id, org_id, reading_date, life_count, serial_number)
    VALUES (${enrollment}::uuid, ${orgId}::uuid, '2026-12-01', 184220, ${serial})`);
  await admin(sql`INSERT INTO network_printer_supply_daily_readings (snmp_device_id, org_id, supply_instance, reading_date, level, max_capacity)
    VALUES (${enrollment}::uuid, ${orgId}::uuid, '1.1', '2026-12-01', 40, 100)`);
  return enrollment;
}

describe('network printers through org merge and org delete (#13018 W01a)', () => {
  it('merging two orgs that hold the same printer IP keeps both enrollments and their printer rows', async () => {
    const p = await pair();
    const loserEnrollment = await enrolledPrinter(p.loser, p.loserSite, 'VNB3K00001');
    const survivorEnrollment = await enrolledPrinter(p.survivor, p.survivorSite, 'VNB3K00002');
    const survivorOrgId = p.survivor;

    await executeOrgMerge({ loserOrgId: p.loser, survivorOrgId: p.survivor, partnerId: p.env.partner.id,
      performedBy: p.env.user.id, performedByEmail: p.env.user.email });

    const enrollments = await admin<{ id: string; org_id: string }>(
      sql`SELECT id, org_id FROM snmp_devices WHERE id IN (${loserEnrollment}::uuid, ${survivorEnrollment}::uuid)`);
    expect(enrollments).toHaveLength(2);
    expect(new Set(enrollments.map((e) => e.org_id))).toEqual(new Set([survivorOrgId]));
    // The same-IP fold really ran: one printer asset remains, and both enrollments now hang off it.
    const assets = await admin<{ asset_id: string }>(
      sql`SELECT DISTINCT asset_id FROM snmp_devices WHERE id IN (${loserEnrollment}::uuid, ${survivorEnrollment}::uuid)`);
    expect(assets).toHaveLength(1);
    expect(await admin(sql`SELECT id FROM discovered_assets WHERE org_id = ${survivorOrgId}::uuid
      AND ip_address = ${PRINTER_IP}`)).toEqual([{ id: assets[0]!.asset_id }]);
    for (const table of TABLES) {
      const rows = await admin<{ snmp_device_id: string; org_id: string }>(
        sql`SELECT snmp_device_id, org_id FROM ${sql.identifier(table)}
             WHERE snmp_device_id IN (${loserEnrollment}::uuid, ${survivorEnrollment}::uuid)`);
      expect(rows, table).toHaveLength(2);
      expect(rows.every((r) => r.org_id === survivorOrgId), table).toBe(true);
    }
    // Nothing is left behind under the merged-away org.
    for (const table of TABLES) {
      expect(await admin(sql`SELECT 1 FROM ${sql.identifier(table)} WHERE org_id = ${p.loser}::uuid`), table).toHaveLength(0);
    }
  });

  it('deleting an org removes its printer rows', async () => {
    const p = await pair();
    const doomed = await enrolledPrinter(p.loser, p.loserSite, 'VNB3K00003');
    const kept = await enrolledPrinter(p.survivor, p.survivorSite, 'VNB3K00004');

    const stats = await cascadeDeleteOrg(p.loser, p.env.user.id);

    expect(stats.tablesDeleted.organizations).toBe(1);
    for (const table of TABLES) {
      const t = sql.identifier(table);
      expect(await admin(sql`SELECT 1 FROM ${t} WHERE org_id = ${p.loser}::uuid`), table).toHaveLength(0);
      expect(await admin(sql`SELECT 1 FROM ${t} WHERE snmp_device_id = ${doomed}::uuid`), table).toHaveLength(0);
      // Control: the other org's printer rows are untouched.
      expect(await admin(sql`SELECT 1 FROM ${t} WHERE snmp_device_id = ${kept}::uuid`), table).toHaveLength(1);
    }
  });
});
