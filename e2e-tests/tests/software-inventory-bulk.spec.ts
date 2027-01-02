import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearRefreshState } from '../test-helpers';

// Software Inventory: filter "No policy", select every matching title, Approve it
// in bulk, see the counts, reload and find the titles as Allowed (#14656).
//
// Kept as ONE test in one session: the per-worker auth state rotates its refresh
// token, so a second test in this file could land on /login.
//
// Data: the titles list reads `software_inventory`, which the seed
// (seed-fixtures.sql) leaves empty. beforeAll gives the seeded Windows device
// EXTRA_TITLES titles of this spec's own, idempotently: more than the smallest
// page size (10), so "Select all matching" is offered. The run searches for the
// spec's prefix, so it approves only its own titles, and every title it changes
// is put back to "No policy" at the end.

const directory = path.dirname(fileURLToPath(import.meta.url));
const SEEDED_WINDOWS_DEVICE_ID = 'e65460f3-413c-4599-a9a6-90ee71bbc4ff';
const EXTRA_TITLES = 12;
const TITLE_PREFIX = 'E2E Bulk Title';

function pgContainer(): string {
  if (process.env.E2E_PG_CONTAINER) return process.env.E2E_PG_CONTAINER;
  const descriptor = process.env.E2E_STACK_FILE ?? path.resolve(directory, '../..', '.breeze-stack.json');
  if (existsSync(descriptor)) {
    const stack = JSON.parse(readFileSync(descriptor, 'utf8')) as { pgContainer?: string };
    if (stack.pgContainer) return stack.pgContainer;
  }
  return 'breeze-postgres';
}

function psql(sql: string): string {
  return execFileSync(
    'docker',
    ['exec', '-i', pgContainer(), 'psql', '-U', 'breeze', '-d', 'breeze', '-q', '-At', '-F', '|', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
    { input: sql, encoding: 'utf8' },
  ).trim();
}

/** Every row id (`JSON.stringify([name, vendor])`) the list currently draws, from the status cells. */
async function drawnRowIds(page: Page): Promise<string[]> {
  const testIds = await page
    .locator('[data-testid^="software-title-status-"]')
    .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-testid') ?? ''));
  const prefix = 'software-title-status-';
  return [...new Set(testIds.filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length)))];
}

type Status = 'no_policy' | 'allowed' | 'blocked' | 'audit';

const statusFilter = (page: Page, status: Status) => page.getByTestId(`software-titles-status-filter-${status}`);

const isStatusFilterOn = async (page: Page, status: Status) =>
  (await statusFilter(page, status).getAttribute('aria-pressed')) === 'true';

/** The status filters are buttons, one on at a time: turning one on turns the one before it off. */
async function setStatusFilter(page: Page, status: Status, on: boolean) {
  if ((await isStatusFilterOn(page, status)) !== on) await statusFilter(page, status).click();
  await expect(statusFilter(page, status)).toHaveAttribute('aria-pressed', String(on));
}

/**
 * Resolves when the list has loaded the page the spec is about to read: this
 * spec's search, exactly `statuses` as the status filter, and `limit` rows.
 * Register it before the clicks that change the list.
 */
function listLoaded(page: Page, statuses: string[], limit: number) {
  return page.waitForResponse((res) => {
    const url = new URL(res.url());
    return (
      res.request().method() === 'GET' &&
      url.pathname.endsWith('/software-inventory') &&
      url.searchParams.get('search') === TITLE_PREFIX &&
      url.searchParams.getAll('policyStatus').join(',') === statuses.join(',') &&
      url.searchParams.get('limit') === String(limit)
    );
  }, { timeout: 15_000 });
}

/** 100 rows per page so one page holds every title of the run. */
async function showHundredPerPage(page: Page) {
  await page.getByTestId('software-titles-pager-size').selectOption('100');
}

test.describe('Software Inventory bulk approve', () => {
  test.beforeAll(() => {
    psql(`
      INSERT INTO software_inventory (device_id, org_id, name, version, vendor, last_seen)
      SELECT d.id, d.org_id, '${TITLE_PREFIX} ' || lpad(n::text, 2, '0'), '1.0.0', 'E2E Bulk Publisher', now()
      FROM devices d
      CROSS JOIN generate_series(1, ${EXTRA_TITLES}) AS n
      WHERE d.id = '${SEEDED_WINDOWS_DEVICE_ID}'
        AND NOT EXISTS (
          SELECT 1 FROM software_inventory si
          WHERE si.device_id = d.id AND si.name = '${TITLE_PREFIX} ' || lpad(n::text, 2, '0')
        );
    `);
    // Approve records its answer on the Default Allowlist and never creates one. This one is assigned to nothing.
    psql(`
      INSERT INTO software_policies (org_id, name, mode, rules)
      SELECT d.org_id, 'Default Allowlist', 'allowlist', '{"software":[]}'::jsonb
      FROM devices d
      WHERE d.id = '${SEEDED_WINDOWS_DEVICE_ID}'
        AND NOT EXISTS (
          SELECT 1 FROM software_policies p
          WHERE p.org_id = d.org_id AND p.name = 'Default Allowlist' AND p.mode = 'allowlist' AND p.is_active
        );
    `);
  });

  test.beforeEach(clearRefreshState);

  test('filter No policy, select all matching, approve, then the titles are Allowed after a reload', async ({ authedPage: page }) => {
    test.setTimeout(120_000);

    // The seeded organization: the one that owns the seeded Windows device.
    const [orgId, orgName] = psql(
      `SELECT o.id, o.name FROM devices d JOIN organizations o ON o.id = d.org_id WHERE d.id = '${SEEDED_WINDOWS_DEVICE_ID}';`,
    ).split('|');
    expect(orgId, 'the seeded Windows device belongs to an organization').toBeTruthy();

    await test.step('choose one organization (bulk actions are off in the all-organizations view)', async () => {
      await page.goto('/software-inventory');
      const trigger = page.getByTestId('org-switcher-trigger');
      await expect(trigger).toBeVisible({ timeout: 15_000 });
      // With one organization the session may already be scoped to it.
      const alreadyThere = await expect(trigger)
        .toHaveAttribute('data-scope', 'org', { timeout: 5_000 })
        .then(() => expect(page.getByTestId('org-switcher-label')).toHaveText(orgName!, { timeout: 2_000 }))
        .then(() => true, () => false);
      if (!alreadyThere) {
        await trigger.click();
        const search = page.getByTestId('org-switcher-search');
        if (await search.isVisible().catch(() => false)) await search.fill(orgName!);
        // A recently used organization is listed under its own test id.
        await page.getByTestId(`org-option-${orgId}`).or(page.getByTestId(`org-recent-${orgId}`)).first().click();
      }
      await expect(trigger).toHaveAttribute('data-scope', 'org');
      await expect(page.getByTestId('org-switcher-label')).toHaveText(orgName!);
    });

    // Put the list into a known state first: titles an earlier (interrupted) run
    // left Allowed go back to No policy, so a re-run finds them to approve.
    await resetTitlesToNoPolicy(page);

    let before: string[] = [];
    await test.step('filter No policy and capture every No policy title', async () => {
      const loaded = listLoaded(page, ['no_policy'], 100);
      await page.getByTestId('software-titles-search').fill(TITLE_PREFIX);
      await setStatusFilter(page, 'no_policy', true);
      await showHundredPerPage(page);
      await loaded;
      await expect(page.getByTestId('software-titles-table-select-page')).toBeVisible({ timeout: 15_000 });
      await expect.poll(async () => (await drawnRowIds(page)).length).toBeGreaterThan(10);
      before = await drawnRowIds(page);
      expect(before).toHaveLength(EXTRA_TITLES);
      expect(before.every((id) => id.includes(TITLE_PREFIX))).toBe(true);
    });

    await test.step('select the page, then all matching', async () => {
      // Page size 10 is the smallest offered, so more than 10 matches leave
      // "Select all matching" on offer.
      await page.getByTestId('software-titles-pager-size').selectOption('10');
      await expect.poll(async () => (await drawnRowIds(page)).length).toBe(10);
      await page.getByTestId('software-titles-table-select-page').check();
      await page.getByTestId('software-titles-select-all-matching').click();
      await expect(page.getByTestId('software-titles-bulk')).toBeVisible();
      await expect(page.getByTestId('software-titles-bulk-count')).toHaveText(new RegExp(`\\b${before.length}\\b`));
    });

    await test.step('approve, confirm the counts, and read the result toast', async () => {
      // The reset above may have left its own "N changed" toast up; let it go first.
      await expect(page.getByTestId('toast')).toHaveCount(0, { timeout: 20_000 });
      await page.getByTestId('software-titles-bulk-action-approve').click();
      const dialog = page.getByTestId('software-titles-bulk-confirm');
      await expect(dialog).toBeVisible({ timeout: 15_000 });
      await expect(dialog).toContainText(`Titles to change: ${before.length}`);

      const bulkResponse = page.waitForResponse(
        (res) => res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith('/software-inventory/bulk'),
      );
      await page.getByTestId('software-titles-bulk-confirm-submit').click();
      const response = await bulkResponse;
      // A 409 here means the organization has no active Default Allowlist that can hold the answers.
      expect(response.status(), await response.text()).toBe(200);

      await expect(page.getByTestId('toast').filter({ hasText: `${before.length} changed` })).toBeVisible({ timeout: 15_000 });
    });

    await test.step('reload: the approved titles are Allowed', async () => {
      await page.reload();
      // Allowed takes the place of the No policy filter the address kept.
      await expect(statusFilter(page, 'no_policy')).toBeVisible({ timeout: 15_000 });
      const loaded = listLoaded(page, ['allowed'], 100);
      await setStatusFilter(page, 'allowed', true);
      await showHundredPerPage(page);
      await loaded;

      const ourTitle = before.find((id) => id.includes(TITLE_PREFIX))!;
      const badge = page.getByTestId(`software-title-status-${ourTitle}`).first();
      await expect(badge).toBeVisible({ timeout: 15_000 });
      await expect(badge).toHaveText('Allowed');
      for (const id of before) {
        await expect(page.getByTestId(`software-title-status-${id}`).first()).toHaveText('Allowed');
      }
    });

    // Cleanup: every title the run approved goes back to No policy.
    await clearAllowed(page, (id) => before.includes(id));
    await setStatusFilter(page, 'allowed', true);
    await expect.poll(async () => (await drawnRowIds(page)).filter((id) => before.includes(id)).length).toBe(0);
  });
});

/** Puts this spec's own extra titles back to No policy (a previous run may have left them Allowed). */
async function resetTitlesToNoPolicy(page: Page) {
  await clearAllowed(page, (id) => id.includes(TITLE_PREFIX));
}

/**
 * Clears the status of the Allowed titles `pick` accepts: ticked rows, so the bar
 * posts at once with no dialog. Leaves the Allowed filter off.
 */
async function clearAllowed(page: Page, pick: (rowId: string) => boolean) {
  await page.getByTestId('software-titles-status-filter').waitFor({ state: 'visible', timeout: 15_000 });
  const search = page.getByTestId('software-titles-search');
  // Wait for a load only when one of these changes the list; otherwise it is already showing.
  let changes = (await search.inputValue()) !== TITLE_PREFIX || !(await isStatusFilterOn(page, 'allowed'));
  changes ||= (await page.getByTestId('software-titles-pager-size').inputValue()) !== '100';
  const loaded = changes ? listLoaded(page, ['allowed'], 100) : Promise.resolve();
  await search.fill(TITLE_PREFIX);
  await setStatusFilter(page, 'allowed', true);
  await showHundredPerPage(page);
  await loaded;
  const own = (await drawnRowIds(page)).filter(pick);
  if (own.length > 0) {
    for (const id of own) await page.getByTestId(`software-titles-table-select-${id}`).first().check();
    await page.getByTestId('software-titles-bulk-action-clear').click();
    await expect.poll(async () => (await drawnRowIds(page)).filter(pick).length).toBe(0);
  }
  await setStatusFilter(page, 'allowed', false);
}
