import { test, expect } from '../fixtures';
import { skipOnboardingTour } from '../helpers/onboardingTour';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #14134 (W3b): Patches -> Held versions (list, Release) and the two update-ring outcome switches.
// Needs the holds routes of #14129 W3a (`/patches/held-versions`) and the ring columns.

const directory = path.dirname(fileURLToPath(import.meta.url));
const RING_ID = 'e2e14134-0000-4000-8000-000000000001';

function pgContainer(): string {
  if (process.env.E2E_PG_CONTAINER) return process.env.E2E_PG_CONTAINER;
  const descriptor = process.env.E2E_STACK_FILE ?? path.resolve(directory, '../..', '.breeze-stack.json');
  if (existsSync(descriptor)) {
    const stack = JSON.parse(readFileSync(descriptor, 'utf8')) as { pgContainer?: string };
    if (stack.pgContainer) return stack.pgContainer;
  }
  return 'breeze-postgres';
}

test.describe.configure({ mode: 'serial' });

test.beforeEach(({ authedPage }) => skipOnboardingTour(authedPage));

test.describe('Held versions and ring outcome switches', () => {
  test.beforeAll(() => {
    execFileSync('docker', ['exec', '-i', pgContainer(), 'psql', '-U', 'breeze', '-d', 'breeze', '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
      input: readFileSync(path.resolve(directory, '../seed-held-versions.sql'), 'utf8'), encoding: 'utf8',
    });
  });

  test.beforeEach(async ({ authedPage }) => {
    // Avoid inheriting a different organization selected by an earlier spec.
    await authedPage.addInitScript(() => {
      const current = JSON.parse(localStorage.getItem('breeze-org') || '{}');
      localStorage.setItem('breeze-org', JSON.stringify({ ...current, state: {
        ...current.state, currentOrgId: null, allOrgs: true,
      } }));
    });
  });

  test('the list shows the seeded hold, and Release removes it', async ({ authedPage }) => {
    await authedPage.goto('/patches#held-versions');
    const tab = authedPage.getByTestId('held-versions-tab');
    await expect(tab).toBeVisible();
    const row = tab.locator('[data-testid^="held-versions-table-row-"]', { hasText: 'E2E.HeldApp' });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('9.9.9');
    await expect(row).toContainText('E2E seeded hold');

    await row.locator('[data-testid^="held-versions-inline-release-"]').first().click();
    await authedPage.getByTestId('held-version-release-confirm').click();
    await expect(tab.locator('[data-testid^="held-versions-table-row-"]', { hasText: 'E2E.HeldApp' })).toHaveCount(0);
  });

  test('the ring editor saves both switches off and shows them off after a reload', async ({ authedPage }) => {
    await authedPage.goto('/patches#rings');
    await authedPage.getByTestId(`update-rings-table-row-${RING_ID}`).getByTestId(`update-rings-inline-edit-${RING_ID}`).click();
    const hold = authedPage.getByTestId('ring-hold-failing-versions');
    const restore = authedPage.getByTestId('ring-restore-previous-on-missing');
    await expect(hold).toHaveAttribute('aria-checked', 'true');
    await expect(restore).toHaveAttribute('aria-checked', 'true');

    await hold.click();
    await restore.click();
    await authedPage.getByTestId('ring-form-submit').click();
    await expect(authedPage.getByTestId('ring-form-submit')).toHaveCount(0);

    await authedPage.reload();
    await authedPage.getByTestId(`update-rings-table-row-${RING_ID}`).getByTestId(`update-rings-inline-edit-${RING_ID}`).click();
    await expect(authedPage.getByTestId('ring-hold-failing-versions')).toHaveAttribute('aria-checked', 'false');
    await expect(authedPage.getByTestId('ring-restore-previous-on-missing')).toHaveAttribute('aria-checked', 'false');
  });
});
