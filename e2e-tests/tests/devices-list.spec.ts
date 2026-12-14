import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import { clearRefreshState } from '../test-helpers';
import { DevicesPage } from '../pages/DevicesPage';
import {
  DEVICE_LIST_PREVIEW_KEY,
  PARTNER_OF_TEMPLATE,
  TEMPLATE_AGENT_ID,
  hashParams,
  pinTemplateOrg,
  removePreviewIfUnused,
  sql,
  waitForPreviewList,
} from '../helpers/devicesListPreview';

// Devices list (#13852 W2c / #13860), preview `device_list_v2` on: filter, sort, page, "select all
// matching" and its 500-device cap on "Run script", and a reload that keeps the view. State lives in
// window.location.hash (q, filters, sort, page, size). data-testid selectors only.
//
// The seed is 520 offline agent devices in one org (more than the 500 a script run takes) written
// straight to Postgres, plus the preview row (see helpers/devicesListPreview.ts). Every row carries
// the hostname prefix below, which the specs search for so the shared seed's other devices stay out.

const SEED_PREFIX = 'e2e-list-';
const SEED_COUNT = 520;
const CAP = 500;
const pad = (n: number) => String(n).padStart(4, '0');

function seed(): void {
  sql(`
    INSERT INTO partner_feature_previews (partner_id, feature_key, reason)
    SELECT (${PARTNER_OF_TEMPLATE}), '${DEVICE_LIST_PREVIEW_KEY}', 'e2e: devices list spec'
    ON CONFLICT (partner_id, feature_key) DO NOTHING;
    INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    SELECT gen_random_uuid(), t.org_id, t.site_id, '${SEED_PREFIX}' || lpad(n::text, 4, '0'),
      '${SEED_PREFIX}' || lpad(n::text, 4, '0'), 'linux', 'test', 'amd64', '0.117.0', 'offline'
    FROM devices t CROSS JOIN generate_series(1, ${SEED_COUNT}) AS n
    WHERE t.agent_id = '${TEMPLATE_AGENT_ID}'
      AND NOT EXISTS (SELECT 1 FROM devices x WHERE x.agent_id = '${SEED_PREFIX}' || lpad(n::text, 4, '0'));
  `);
}

function cleanup(): void {
  sql(`DELETE FROM devices WHERE agent_id LIKE '${SEED_PREFIX}%';`);
  removePreviewIfUnused();
}

/** Opens /devices with `hash` and waits for the new list's table. */
async function openList(page: Page, hash = ''): Promise<DevicesPage> {
  const devices = new DevicesPage(page);
  await page.goto(`/devices${hash}`);
  await expect(devices.listTable()).toBeVisible({ timeout: 15_000 });
  return devices;
}

const SEEDED = `#q=${SEED_PREFIX}&size=10`;

test.describe.configure({ mode: 'serial' });

test.describe('Devices list (preview device_list_v2)', () => {
  test.beforeAll(() => {
    seed();
  });
  test.afterAll(() => {
    cleanup();
  });
  test.beforeEach(clearRefreshState);
  // The seeded rows live in the template device's organization; look at that one.
  test.beforeEach(async ({ authedPage: page }) => {
    await pinTemplateOrg(page);
  });

  test('the preview list mounts and search narrows it to the seeded rows', async ({ authedPage: page }) => {
    // The API caches a partner's grants for 60 s; reload until the new list mounts.
    test.setTimeout(150_000);
    await waitForPreviewList(page);
    const devices = new DevicesPage(page);
    await expect(page.getByTestId('device-list-table-card')).toHaveCount(0);

    await devices.listSearch().fill(`${SEED_PREFIX}${pad(42)}`);
    await expect.poll(() => hashParams(page).get('q')).toBe(`${SEED_PREFIX}${pad(42)}`);
    await expect(devices.listRows()).toHaveCount(1);
    await expect(devices.listRows().first()).toContainText(`${SEED_PREFIX}${pad(42)}`);
  });

  test('filter: the Offline chip is pressed and written to the hash', async ({ authedPage: page }) => {
    const devices = await openList(page, SEEDED);
    await devices.listOfflineChip().click();
    await expect(devices.listOfflineChip()).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => hashParams(page).get('filters')).toBeTruthy();
    // Every seeded row is offline, so the first page is still the seeded rows.
    await expect(devices.listRows().first()).toContainText(SEED_PREFIX);
    await expect(devices.listRows()).toHaveCount(10);
  });

  test('sort: hostname ascending, then descending', async ({ authedPage: page }) => {
    const devices = await openList(page, SEEDED);
    await devices.listSort('hostname').click();
    await expect.poll(() => hashParams(page).get('sort')).toBe('hostname.asc');
    await expect(devices.listRows().first()).toContainText(`${SEED_PREFIX}${pad(1)}`);
    await devices.listSort('hostname').click();
    await expect.poll(() => hashParams(page).get('sort')).toBe('hostname.desc');
    await expect(devices.listRows().first()).toContainText(`${SEED_PREFIX}${pad(SEED_COUNT)}`);
  });

  test('page: next moves ten rows down the order and the pager reports the page', async ({ authedPage: page }) => {
    const devices = await openList(page, `${SEEDED}&sort=hostname.desc`);
    await expect(devices.listRows().first()).toContainText(`${SEED_PREFIX}${pad(SEED_COUNT)}`);
    await devices.listPagerNext().click();
    await expect.poll(() => hashParams(page).get('page')).toBe('2');
    await expect(devices.listRows().first()).toContainText(`${SEED_PREFIX}${pad(SEED_COUNT - 10)}`);
    await expect(devices.listPagerRange()).toBeVisible();
  });

  test('select all matching: ticking the page offers it, choosing it shows the bulk bar with the total', async ({ authedPage: page }) => {
    const devices = await openList(page, SEEDED);
    await expect(devices.listBulkBar()).toHaveCount(0);
    await devices.listSelectPage().check();
    await expect(devices.listBulkBar()).toBeVisible();
    await expect(devices.listBulkCount()).toContainText('10');

    await devices.listSelectAllMatching().click();
    await expect(devices.listBulkBar()).toBeVisible();
    await expect(devices.listBulkCount()).toContainText(String(SEED_COUNT));
    // The offer is spent once the whole set is chosen.
    await expect(devices.listSelectAllMatching()).toHaveCount(0);
  });

  test('run script on more than 500 matching devices is disabled and its reason names the cap', async ({ authedPage: page }) => {
    const devices = await openList(page, SEEDED);
    await devices.listSelectPage().check();
    await devices.listSelectAllMatching().click();
    await expect(devices.listBulkCount()).toContainText(String(SEED_COUNT));

    // The server counts what the action would take; until it answers the reason says it is counting.
    await expect.poll(() => devices.listBulkActionReason('run-script'), { timeout: 20_000 }).toContain(String(CAP));
    const runScript = await devices.listBulkActionControl('run-script');
    // Asserted, not clicked: Playwright waits for an aria-disabled control to become enabled
    // before it clicks, so a click would only time out (#14049).
    await expect(runScript).toHaveAttribute('aria-disabled', 'true');
    await expect(devices.listBulkBar()).toBeVisible();
    await expect(devices.listBulkCount()).toContainText(String(SEED_COUNT));
  });

  test('reload keeps filter, sort, page and search', async ({ authedPage: page }) => {
    const devices = await openList(page, `#q=${SEED_PREFIX}`);
    await devices.listOfflineChip().click();
    await expect.poll(() => hashParams(page).get('filters')).toBeTruthy();
    await devices.listPagerSize().selectOption('10');
    await expect.poll(() => hashParams(page).get('size')).toBe('10');
    await devices.listSort('hostname').click();
    await devices.listSort('hostname').click();
    await expect.poll(() => hashParams(page).get('sort')).toBe('hostname.desc');
    await devices.listPagerNext().click();
    await expect.poll(() => hashParams(page).get('page')).toBe('2');
    await expect(devices.listRows().first()).toContainText(`${SEED_PREFIX}${pad(SEED_COUNT - 10)}`);

    await page.reload();
    await expect(devices.listTable()).toBeVisible({ timeout: 15_000 });
    const after = hashParams(page);
    expect(after.get('q')).toBe(SEED_PREFIX);
    expect(after.get('filters')).toBeTruthy();
    expect(after.get('sort')).toBe('hostname.desc');
    expect(after.get('page')).toBe('2');
    expect(after.get('size')).toBe('10');
    await expect(devices.listSearch()).toHaveValue(SEED_PREFIX);
    await expect(devices.listOfflineChip()).toHaveAttribute('aria-pressed', 'true');
    await expect(devices.listPagerSize()).toHaveValue('10');
    await expect(devices.listRows().first()).toContainText(`${SEED_PREFIX}${pad(SEED_COUNT - 10)}`);
  });
});
