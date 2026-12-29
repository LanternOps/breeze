import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Software Inventory: remove an application from the devices in its drawer
// (#14646, feature #14640). Four tests run in order on one set of data:
//   1. select the page of 12 devices, Remove, type the count, confirm;
//   2. stop the run (the uninstall commands stay `pending`: no agent runs in
//      the test stack);
//   3. filter the drawer to Failed, retry those devices, find a new run;
//   4. from the titles list (#14651): the row's Remove from devices opens the
//      dialog for the title, and the row's status line counts the retry's
//      queued devices and opens the drawer on them.
//
// Data: 12 agent devices copied from the seeded Windows device (two of them
// offline), each reporting one title of this spec's own. beforeAll removes any
// leftovers of an interrupted run and seeds again; afterAll removes it all.
// The spec's title is unique, so its runs, targets and commands are its own.
//
// Serial: the tests depend on each other's runs, and share one worker's auth
// state (the fixture writes the rotated refresh token back after each test).

const directory = path.dirname(fileURLToPath(import.meta.url));
const SEEDED_WINDOWS_DEVICE_ID = 'e65460f3-413c-4599-a9a6-90ee71bbc4ff';
const TITLE = 'E2E Removal Title';
const VENDOR = 'E2E Vendor';
const DEVICE_COUNT = 12;
const OFFLINE_COUNT = 2;
const HOSTNAME_PREFIX = 'e2e-removal-';
const LIST = 'software-app-devices-list';

/** Deterministic ids of the spec's devices: e2e00000-0000-4000-8000-0000000000NN. */
const deviceUuid = (n: number) => `e2e00000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DEVICE_IDS = Array.from({ length: DEVICE_COUNT }, (_, i) => deviceUuid(i + 1));
const idList = DEVICE_IDS.map((id) => `'${id}'`).join(', ');
const sqlLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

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

/** Runs `sql` in one transaction under system scope (forced RLS would otherwise match zero rows). */
function psqlSystem(sql: string): string {
  return psql(`BEGIN;\nSELECT set_config('breeze.scope', 'system', true);\n${sql}\nCOMMIT;`)
    // `set_config` prints its value (`system`) as the first row of the output.
    .replace(/^system\n?/, '')
    .trim();
}

/** The spec's runs, targets, queued commands, inventory rows and devices, in FK order. */
function removeSpecData() {
  psqlSystem(`
    DELETE FROM software_removal_run_targets
      WHERE run_id IN (SELECT id FROM software_removal_runs WHERE software_name = ${sqlLiteral(TITLE)});
    DELETE FROM software_removal_runs WHERE software_name = ${sqlLiteral(TITLE)};
    DELETE FROM device_commands WHERE type = 'software_uninstall' AND device_id IN (${idList});
    DELETE FROM software_inventory WHERE device_id IN (${idList});
    DELETE FROM devices WHERE id IN (${idList});
  `);
}

function seedSpecData() {
  psqlSystem(`
    DO $seed$
    DECLARE n int;
    BEGIN
      FOR n IN 1..${DEVICE_COUNT} LOOP
        IF NOT EXISTS (SELECT 1 FROM devices WHERE id = ('e2e00000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid) THEN
          DROP TABLE IF EXISTS e2e_removal_row;
          CREATE TEMP TABLE e2e_removal_row ON COMMIT DROP AS SELECT * FROM devices WHERE id = '${SEEDED_WINDOWS_DEVICE_ID}';
          UPDATE e2e_removal_row SET
            id = ('e2e00000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
            agent_id = 'e2e-removal-agent-' || lpad(n::text, 2, '0'),
            hostname = '${HOSTNAME_PREFIX}' || lpad(n::text, 2, '0'),
            display_name = NULL,
            status = (CASE WHEN n > ${DEVICE_COUNT - OFFLINE_COUNT} THEN 'offline' ELSE 'online' END)::device_status,
            agent_token_hash = NULL, previous_token_hash = NULL,
            watchdog_token_hash = NULL, previous_watchdog_token_hash = NULL,
            helper_token_hash = NULL, previous_helper_token_hash = NULL,
            pending_token_hash = NULL, pending_watchdog_token_hash = NULL, pending_helper_token_hash = NULL,
            mtls_cert_serial_number = NULL;
          INSERT INTO devices SELECT * FROM e2e_removal_row;
          DROP TABLE e2e_removal_row;
        END IF;
      END LOOP;
    END
    $seed$;
    INSERT INTO software_inventory (device_id, org_id, name, version, vendor, last_seen)
    SELECT d.id, d.org_id, ${sqlLiteral(TITLE)}, '1.0.0', ${sqlLiteral(VENDOR)}, now()
    FROM devices d
    WHERE d.id IN (${idList})
      AND NOT EXISTS (SELECT 1 FROM software_inventory si WHERE si.device_id = d.id AND si.name = ${sqlLiteral(TITLE)});
  `);
}

/** The base64url JSON the list keeps in `devices.filters`. */
function encodeFilter(group: object): string {
  return Buffer.from(JSON.stringify(group), 'utf8').toString('base64url');
}

/** The inventory page with the drawer open on the spec's title (and the list filtered by `filter`, if given). */
function drawerHash(filter?: object): string {
  const parts = ['inventory', `app=${encodeURIComponent(TITLE)}`, `vendor=${encodeURIComponent(VENDOR)}`];
  if (filter) parts.push(`devices.filters=${encodeFilter(filter)}`);
  return `#${parts.join('&')}`;
}

/** Scopes the session to the seeded organization (bulk actions are off in the all-organizations view). */
async function chooseOrganization(page: Page, orgId: string, orgName: string) {
  await page.goto('/software-inventory');
  const trigger = page.getByTestId('org-switcher-trigger');
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  // With one organization the session may already be scoped to it.
  const alreadyThere = await expect(trigger)
    .toHaveAttribute('data-scope', 'org', { timeout: 5_000 })
    .then(() => expect(page.getByTestId('org-switcher-label')).toHaveText(orgName, { timeout: 2_000 }))
    .then(() => true, () => false);
  if (!alreadyThere) {
    await trigger.click();
    const search = page.getByTestId('org-switcher-search');
    if (await search.isVisible().catch(() => false)) await search.fill(orgName);
    await page.getByTestId(`org-option-${orgId}`).or(page.getByTestId(`org-recent-${orgId}`)).first().click();
  }
  await expect(trigger).toHaveAttribute('data-scope', 'org');
  await expect(page.getByTestId('org-switcher-label')).toHaveText(orgName);
}

/** Opens the drawer of the spec's title through its hash, on a fresh load, and waits for its list. */
async function openDrawer(page: Page, orgId: string, orgName: string, filter?: object) {
  await chooseOrganization(page, orgId, orgName);
  await page.goto(`/software-inventory${drawerHash(filter)}`);
  // The hash alone is a same-document navigation from /software-inventory: load it fresh.
  await page.reload();
  await expect(page.getByTestId('software-app-devices-drawer')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId(`${LIST}-table-select-page`)).toBeVisible({ timeout: 20_000 });
}

const rowCheckboxes = (page: Page) => page.locator(`[data-testid^="${LIST}-table-select-agent:"]`);

/** How many Removal cells show something other than the "-" of a device with no removal. */
async function removalCellsWithState(page: Page): Promise<number> {
  // The list draws the table and the phone cards; count the table's cells only.
  const texts = await page.getByTestId(`${LIST}-table`).getByTestId('software-removal-state').allTextContents();
  return texts.filter((text) => text.trim() !== '' && text.trim() !== '-').length;
}

/** The newest removal run of the spec's title: its id and the targets' statuses (`status:count`, sorted). */
function latestRun(): { id: string; targets: number; byStatus: string } {
  const row = psqlSystem(`
    SELECT r.id,
           (SELECT count(*) FROM software_removal_run_targets t WHERE t.run_id = r.id),
           coalesce((SELECT string_agg(s || ':' || c, ',' ORDER BY s)
                     FROM (SELECT status AS s, count(*) AS c FROM software_removal_run_targets t WHERE t.run_id = r.id GROUP BY status) g), '')
    FROM software_removal_runs r
    WHERE r.software_name = ${sqlLiteral(TITLE)}
    ORDER BY r.created_at DESC
    LIMIT 1;
  `);
  const [id = '', targets = '0', byStatus = ''] = row.split('|');
  return { id, targets: Number(targets), byStatus };
}

test.describe('Software Inventory: remove an application from its devices', () => {
  test.describe.configure({ mode: 'serial' });

  let orgId = '';
  let orgName = '';

  test.beforeAll(() => {
    removeSpecData();
    seedSpecData();
    [orgId = '', orgName = ''] = psqlSystem(
      `SELECT o.id, o.name FROM devices d JOIN organizations o ON o.id = d.org_id WHERE d.id = '${SEEDED_WINDOWS_DEVICE_ID}';`,
    ).split('|');
    expect(orgId, 'the seeded Windows device belongs to an organization').toBeTruthy();
  });

  test.afterAll(() => {
    removeSpecData();
  });

  test('remove from the drawer with 12 devices asks for the typed count', async ({ authedPage: page }) => {
    test.setTimeout(120_000);
    await openDrawer(page, orgId, orgName);
    await expect(rowCheckboxes(page)).toHaveCount(DEVICE_COUNT, { timeout: 20_000 });
    // Nothing was removed yet: every Removal cell is "-".
    expect(await removalCellsWithState(page)).toBe(0);

    await page.getByTestId(`${LIST}-table-select-page`).check();
    await page.getByTestId(`${LIST}-bulk-action-software-remove`).click();

    const dialog = page.getByTestId('software-removal-dialog');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('software-removal-preview')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`software-removal-org-${orgId}`)).toContainText(String(DEVICE_COUNT));
    await expect(page.getByTestId('software-removal-confirm')).toContainText(String(DEVICE_COUNT));
    // Ten sample devices are named; the offline ones are called out.
    await expect(page.getByTestId('software-removal-sample')).toHaveCount(10);
    await expect(page.getByTestId('software-removal-offline')).toBeVisible();

    const confirm = page.getByTestId('software-removal-confirm');
    const count = page.getByTestId('software-removal-count');
    await expect(count).toBeVisible();
    await expect(confirm).toHaveAttribute('aria-disabled', 'true');

    await count.fill(String(DEVICE_COUNT - 1));
    await expect(confirm).toHaveAttribute('aria-disabled', 'true');

    await count.fill(String(DEVICE_COUNT));
    await expect(confirm).not.toHaveAttribute('aria-disabled', 'true');

    const removeResponse = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith('/software-inventory/remove'),
    );
    await confirm.click();
    const response = await removeResponse;
    expect(response.status(), await response.text()).toBe(200);

    await expect(dialog).toBeHidden({ timeout: 15_000 });
    // Queued (or waiting, for the offline devices): every device has a Removal state.
    await expect.poll(() => removalCellsWithState(page), { timeout: 20_000 }).toBe(DEVICE_COUNT);

    const run = latestRun();
    expect(run.targets).toBe(DEVICE_COUNT);
    expect(run.byStatus).toBe(`queued:${DEVICE_COUNT}`);
  });

  test('stop a run', async ({ authedPage: page }) => {
    test.setTimeout(120_000);
    const before = latestRun();
    expect(before.byStatus, 'test 1 left a run with every target queued').toBe(`queued:${DEVICE_COUNT}`);

    await openDrawer(page, orgId, orgName);
    await expect.poll(() => removalCellsWithState(page), { timeout: 20_000 }).toBe(DEVICE_COUNT);

    const stop = page.getByTestId('software-removal-stop');
    await expect(stop).toBeVisible({ timeout: 20_000 });
    await stop.click();

    const stopResponse = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith('/software-inventory/removals/stop'),
    );
    await page.getByTestId('software-removal-stop-confirm').click();
    const response = await stopResponse;
    expect(response.status(), await response.text()).toBe(200);

    // Nothing is left to stop, so the button goes.
    await expect(stop).toBeHidden({ timeout: 20_000 });
    await expect.poll(() => latestRun().byStatus, { timeout: 20_000 }).toBe(`cancelled:${DEVICE_COUNT}`);
    expect(latestRun().id).toBe(before.id);
  });

  test('filter the drawer to failed and retry', async ({ authedPage: page }) => {
    test.setTimeout(120_000);
    const stopped = latestRun();
    expect(stopped.byStatus, 'test 2 cancelled the run').toBe(`cancelled:${DEVICE_COUNT}`);

    // Three devices of the latest run "could not be removed", and nothing is
    // pending for them any more (a pending uninstall makes the server skip the
    // device as already queued).
    const failed = psqlSystem(`
      WITH picked AS (
        SELECT target_device_uuid FROM software_removal_run_targets
        WHERE run_id = '${stopped.id}' ORDER BY target_device_uuid LIMIT 3
      ), marked AS (
        UPDATE software_removal_run_targets t
        SET status = 'failed', result_summary = 'E2E: forced failure', completed_at = now()
        FROM picked WHERE t.run_id = '${stopped.id}' AND t.target_device_uuid = picked.target_device_uuid
        RETURNING t.target_device_uuid
      )
      SELECT target_device_uuid FROM marked ORDER BY 1;
    `).split('\n').filter(Boolean);
    expect(failed).toHaveLength(3);
    psqlSystem(`DELETE FROM device_commands WHERE type = 'software_uninstall' AND device_id IN (${idList});`);

    await openDrawer(page, orgId, orgName, {
      operator: 'AND',
      conditions: [{ field: 'softwareRemoval.status', operator: 'equals', value: 'failed' }],
    });
    await expect(rowCheckboxes(page)).toHaveCount(3, { timeout: 20_000 });
    for (const id of failed) {
      await expect(page.getByTestId(`${LIST}-table-select-agent:${id}`)).toBeVisible();
    }

    await page.getByTestId(`${LIST}-table-select-page`).check();
    await page.getByTestId(`${LIST}-bulk-action-software-remove`).click();

    const dialog = page.getByTestId('software-removal-dialog');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('software-removal-preview')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`software-removal-org-${orgId}`)).toContainText('3');
    await expect(page.getByTestId('software-removal-sample')).toHaveCount(3);
    // Under ten devices a click is enough.
    await expect(page.getByTestId('software-removal-count')).toHaveCount(0);
    const confirm = page.getByTestId('software-removal-confirm');
    await expect(confirm).not.toHaveAttribute('aria-disabled', 'true');

    const removeResponse = page.waitForResponse(
      (res) => res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith('/software-inventory/remove'),
    );
    await confirm.click();
    const response = await removeResponse;
    expect(response.status(), await response.text()).toBe(200);
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    // A new run of just those three devices.
    await expect.poll(() => latestRun().id, { timeout: 20_000 }).not.toBe(stopped.id);
    const retry = latestRun();
    expect(retry.targets).toBe(3);
    expect(retry.byStatus).toBe('queued:3');
    const retried = psqlSystem(
      `SELECT target_device_uuid FROM software_removal_run_targets WHERE run_id = '${retry.id}' ORDER BY 1;`,
    ).split('\n').filter(Boolean);
    expect(retried).toEqual(failed);
  });

  test('remove from a row', async ({ authedPage: page }) => {
    test.setTimeout(120_000);
    const retry = latestRun();
    expect(retry.byStatus, 'test 3 left a run of three queued devices').toBe('queued:3');

    await chooseOrganization(page, orgId, orgName);
    await page.goto('/software-inventory#inventory');
    await page.reload();
    await page.getByTestId('software-titles-search').fill(TITLE);
    const table = page.getByTestId('software-titles-table');
    const rowId = JSON.stringify([TITLE, VENDOR]);
    await expect(table.getByTestId(`software-title-name-${rowId}`)).toBeVisible({ timeout: 20_000 });

    // The status line: one summary for the page, the retry's three queued devices.
    const line = table.getByTestId(`software-title-removal-${rowId}`);
    await expect(line.getByTestId('software-title-removal-count-queued')).toContainText('3', { timeout: 20_000 });
    await expect(line.getByTestId('software-title-removal-stop')).toBeVisible();

    // The row menu opens the removal dialog for this title.
    await table.getByTestId(`software-titles-menu-${rowId}`).click();
    await page.getByTestId(`software-titles-action-software-remove-${rowId}`).click();
    const dialog = page.getByTestId('software-removal-dialog');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('software-removal-preview')).toBeVisible({ timeout: 15_000 });
    // The three queued devices are skipped as already being removed; the other nine are offered.
    await expect(page.getByTestId('software-removal-skip-already_queued')).toContainText('3');
    await expect(page.getByTestId(`software-removal-org-${orgId}`)).toContainText(String(DEVICE_COUNT - 3));
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    // A count opens the drawer filtered to that state.
    await line.getByTestId('software-title-removal-count-queued').click();
    await expect(page.getByTestId('software-app-devices-drawer')).toBeVisible({ timeout: 20_000 });
    await expect(rowCheckboxes(page)).toHaveCount(3, { timeout: 20_000 });
  });
});

