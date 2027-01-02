import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '../fixtures';
import { skipOnboardingTour } from '../helpers/onboardingTour';
import { PrintersPage } from '../pages/PrintersPage';

/**
 * Printer supplies page (#13085 W03). Not part of CI. Seeds through psql in the
 * Postgres container, the way monitor-clears-when.spec.ts does: one printer asset,
 * its SNMP device, the printer row, two supplies (one at 8 %) and today's readings.
 */
const directory = path.dirname(fileURLToPath(import.meta.url));
const SEED_DEVICE = 'e65460f3-413c-4599-a9a6-90ee71bbc4ff';

function pgContainer(): string {
  if (process.env.E2E_PG_CONTAINER) return process.env.E2E_PG_CONTAINER;
  const file = process.env.E2E_STACK_FILE ?? path.resolve(directory, '../..', '.breeze-stack.json');
  if (existsSync(file)) {
    const data = JSON.parse(readFileSync(file, 'utf8')) as { pgContainer?: string };
    if (data.pgContainer) return data.pgContainer;
  }
  return 'breeze-postgres';
}

function write(statement: string): void {
  execFileSync('docker', ['exec', '-i', pgContainer(), 'psql', '-U', 'breeze', '-d', 'breeze', '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
    encoding: 'utf8',
    input: `BEGIN; SELECT set_config('breeze.scope','system',true);\n${statement}\nCOMMIT;`,
  });
}

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

test.beforeEach(({ authedPage }) => skipOnboardingTour(authedPage));

test.describe('Printers page', () => {
  const assetId = randomUUID();
  const snmpId = randomUUID();
  const name = `E2E Printer ${assetId.slice(0, 8)}`;

  test.beforeAll(() => {
    // Borrow the seed device's org and site so the printer sits in the signed-in org.
    write(`
      INSERT INTO discovered_assets (id, org_id, site_id, label, ip_address, asset_type, approval_status, is_online)
      SELECT ${literal(assetId)}::uuid, org_id, site_id, ${literal(name)}, '10.254.0.77', 'printer', 'pending', true
      FROM devices WHERE id = ${literal(SEED_DEVICE)}::uuid;

      INSERT INTO snmp_devices (id, org_id, asset_id, name, ip_address, snmp_version, is_active, last_status, last_polled, last_poll_attempted_at)
      SELECT ${literal(snmpId)}::uuid, org_id, ${literal(assetId)}::uuid, ${literal(name)}, '10.254.0.77', 'v2c', true, 'online', now(), now() + interval '1 day'
      FROM discovered_assets WHERE id = ${literal(assetId)}::uuid;

      INSERT INTO network_printers (snmp_device_id, org_id, serial_number, life_count, first_reading_at, observed_at)
      SELECT id, org_id, 'E2E-SERIAL-1', 12000, now() - interval '30 days', now()
      FROM snmp_devices WHERE id = ${literal(snmpId)}::uuid;

      INSERT INTO network_printer_supplies (snmp_device_id, org_id, supply_instance, supply_type, description, colorant, level, max_capacity, first_seen_at, observed_at)
      SELECT id, org_id, v.instance, 3, v.description, v.colorant, v.level, 100, now() - interval '30 days', now()
      FROM snmp_devices, (VALUES ('1.1', 'Black Toner', 'black', 8), ('1.2', 'Cyan Toner', 'cyan', 70)) AS v(instance, description, colorant, level)
      WHERE id = ${literal(snmpId)}::uuid;

      INSERT INTO network_printer_daily_readings (snmp_device_id, org_id, reading_date, life_count, serial_number)
      SELECT id, org_id, current_date, 12000, 'E2E-SERIAL-1'
      FROM snmp_devices WHERE id = ${literal(snmpId)}::uuid;

      INSERT INTO network_printer_supply_daily_readings (snmp_device_id, org_id, supply_instance, reading_date, level, max_capacity)
      SELECT id, org_id, v.instance, current_date, v.level, 100
      FROM snmp_devices, (VALUES ('1.1', 8), ('1.2', 70)) AS v(instance, level)
      WHERE id = ${literal(snmpId)}::uuid;
    `);
  });

  test.afterAll(() => {
    // The printer tables cascade from snmp_devices.
    write(`
      DELETE FROM snmp_devices WHERE id = ${literal(snmpId)}::uuid;
      DELETE FROM discovered_assets WHERE id = ${literal(assetId)}::uuid;
    `);
  });

  test('the printers page lists a seeded printer and filters by the low card', async ({ authedPage }) => {
    const printers = new PrintersPage(authedPage);
    await printers.goto();
    await printers.selectAllOrganizations();
    await expect(printers.card('monitored')).toBeVisible();
    await printers.search().fill(name);
    await expect(printers.desktopRow(assetId)).toBeVisible();
    await printers.card('low').click();
    await expect(printers.desktopRow(assetId)).toBeVisible();
    // The order is kept for the user, so an earlier run may have left this one: start from another column.
    await printers.sortBy('pages').click();
    await expect(authedPage).toHaveURL(/sort=pages\./);
    await printers.sortBy('runsOut').click();
    await expect(authedPage).toHaveURL(/sort=runsOut\.asc/);
    await expect(printers.desktopRow(assetId)).toBeVisible();
    await printers.tab('usage').click();
    await expect(printers.usagePeriod()).toBeVisible();
  });
});
