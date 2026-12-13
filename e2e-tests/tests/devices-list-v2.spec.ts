import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import { clearRefreshState } from '../test-helpers';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Devices list v2 (#13852 W2c): with the per-partner preview `device_list_v2` switched on, /devices
// mounts the shared ObjectList (testId `devices-list-v2`) instead of the old DeviceList. Filter, sort,
// page and search live in window.location.hash (C8: filters, q, sort, page, size; unprefixed on
// /devices) and survive a reload. data-testid selectors only.
//
// The preview is switched on by a direct row in partner_feature_previews (the admin API needs a
// platform-admin session with MFA, which the seeded user does not have). The API caches a partner's
// grants for 60 s, so the first page load polls until the new list appears.

const dirname = path.dirname(fileURLToPath(import.meta.url));
const FEATURE_KEY = 'device_list_v2';
const SEED_PREFIX = 'e2e-listv2-';
const SEED_COUNT = 25;
const TEMPLATE_AGENT_ID = 'e2e-macos-agent'; // seed-fixtures.sql device whose org/site the seeded rows copy
const LIST = 'devices-list-v2';

function pgContainer(): string {
  if (process.env.E2E_PG_CONTAINER) return process.env.E2E_PG_CONTAINER;
  const file = process.env.E2E_STACK_FILE ?? path.resolve(dirname, '../..', '.breeze-stack.json');
  if (existsSync(file)) {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data.pgContainer) return data.pgContainer;
  }
  return 'breeze-postgres';
}

function sql(statement: string): void {
  execFileSync('docker', ['exec', '-i', pgContainer(), 'psql', '-U', 'breeze', '-d', 'breeze',
    '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
    encoding: 'utf8',
    input: `BEGIN; SELECT set_config('breeze.scope','system',true);\n${statement}\nCOMMIT;`,
  });
}

const PARTNER_OF_TEMPLATE = `
  SELECT o.partner_id FROM devices d JOIN organizations o ON o.id = d.org_id
  WHERE d.agent_id = '${TEMPLATE_AGENT_ID}' LIMIT 1`;

function seed(): void {
  sql(`
    INSERT INTO partner_feature_previews (partner_id, feature_key, reason)
    SELECT (${PARTNER_OF_TEMPLATE}), '${FEATURE_KEY}', 'e2e: devices list v2 spec'
    ON CONFLICT (partner_id, feature_key) DO NOTHING;
    INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    SELECT gen_random_uuid(), t.org_id, t.site_id, '${SEED_PREFIX}' || lpad(n::text, 2, '0'),
      '${SEED_PREFIX}' || lpad(n::text, 2, '0'), 'linux', 'test', 'amd64', '0.117.0', 'offline'
    FROM devices t CROSS JOIN generate_series(1, ${SEED_COUNT}) AS n
    WHERE t.agent_id = '${TEMPLATE_AGENT_ID}'
      AND NOT EXISTS (SELECT 1 FROM devices x WHERE x.agent_id = '${SEED_PREFIX}' || lpad(n::text, 2, '0'));
  `);
}

function cleanup(): void {
  sql(`
    DELETE FROM devices WHERE agent_id LIKE '${SEED_PREFIX}%';
    DELETE FROM partner_feature_previews
      WHERE feature_key = '${FEATURE_KEY}' AND partner_id = (${PARTNER_OF_TEMPLATE});
  `);
}

/** Rows carry `devices-list-v2-table-row-<deviceId>`; the id is data, so match the stable prefix. */
function firstRow(page: Page) {
  return page.locator(`[data-testid^="${LIST}-table-row-"]`).first();
}

function hashParams(page: Page): URLSearchParams {
  const hash = new URL(page.url()).hash.replace(/^#/, '');
  return new URLSearchParams(hash);
}

async function openDevices(page: Page, hash = ''): Promise<void> {
  await page.goto(`/devices${hash}`);
  await expect(page.getByTestId(`${LIST}-table`)).toBeVisible({ timeout: 15_000 });
}

test.describe.configure({ mode: 'serial' });

test.describe('Devices list v2 (preview device_list_v2)', () => {
  test.beforeAll(() => {
    seed();
  });
  test.afterAll(() => {
    cleanup();
  });
  test.beforeEach(clearRefreshState);

  test('filter, sort, page and search are in the hash and survive a reload', async ({ authedPage: page }) => {
    // The API caches partner grants for 60 s; reload until the new list mounts.
    test.setTimeout(150_000);
    await expect
      .poll(
        async () => {
          await page.goto('/devices');
          await page.getByTestId('devices-heading').waitFor();
          return page.getByTestId(`${LIST}-table`).isVisible({ timeout: 5_000 }).catch(() => false);
        },
        { timeout: 90_000, intervals: [2_000, 5_000, 10_000] },
      )
      .toBe(true);

    // The old list is not mounted with the preview on.
    await expect(page.getByTestId('device-list-table-card')).toHaveCount(0);

    // Search: narrows to the seeded rows.
    await page.getByTestId('device-filter-search').fill(SEED_PREFIX);
    await expect.poll(() => hashParams(page).get('q')).toBe(SEED_PREFIX);
    await expect(firstRow(page)).toContainText(SEED_PREFIX);

    // Filter: the Offline quick chip (every seeded row is offline).
    await page.getByTestId('quick-add-offline').click();
    await expect(page.getByTestId('quick-add-offline')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => hashParams(page).get('filters')).toBeTruthy();

    // Size 10, so 25 rows span three pages.
    await page.getByTestId(`${LIST}-pager-size`).selectOption('10');
    await expect.poll(() => hashParams(page).get('size')).toBe('10');
    await expect(page.getByTestId(`${LIST}-pager-range`)).toBeVisible();

    // Sort by hostname ascending, then descending (first click asc, second desc).
    const sortHostname = page.getByTestId(`${LIST}-table-sort-hostname`);
    await sortHostname.click();
    await expect.poll(() => hashParams(page).get('sort')).toBe('hostname.asc');
    await expect(firstRow(page)).toContainText(`${SEED_PREFIX}01`);
    await sortHostname.click();
    await expect.poll(() => hashParams(page).get('sort')).toBe('hostname.desc');
    await expect(firstRow(page)).toContainText(`${SEED_PREFIX}${SEED_COUNT}`);

    // Page 2: ten rows further down the descending order (25 → 15).
    await page.getByTestId(`${LIST}-pager-next`).click();
    await expect.poll(() => hashParams(page).get('page')).toBe('2');
    await expect(firstRow(page)).toContainText(`${SEED_PREFIX}${SEED_COUNT - 10}`);

    // Reload: the hash drives the same view.
    await page.reload();
    await expect(page.getByTestId(`${LIST}-table`)).toBeVisible({ timeout: 15_000 });
    const after = hashParams(page);
    expect(after.get('q')).toBe(SEED_PREFIX);
    expect(after.get('filters')).toBeTruthy();
    expect(after.get('sort')).toBe('hostname.desc');
    expect(after.get('page')).toBe('2');
    expect(after.get('size')).toBe('10');
    await expect(page.getByTestId('device-filter-search')).toHaveValue(SEED_PREFIX);
    await expect(page.getByTestId('quick-add-offline')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId(`${LIST}-pager-size`)).toHaveValue('10');
    await expect(firstRow(page)).toContainText(`${SEED_PREFIX}${SEED_COUNT - 10}`);
    await expect(page.getByTestId('device-list-table-card')).toHaveCount(0);
  });
});
