import { test, expect } from '../fixtures';
import { skipOnboardingTour } from '../helpers/onboardingTour';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #14132 (W2b): the broken-install banner on a device's Patches tab, and Patches -> Missing apps.
// Needs the broken-install routes of #14129 W2a (`/devices/:id/broken-installs`).

const directory = path.dirname(fileURLToPath(import.meta.url));
const DEVICE_ID = 'e2e14132-0000-4000-8000-000000000001';
const RECORD_ID = 'e2e14132-0000-4000-8000-000000000003';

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

test.describe('Broken install (app missing after update)', () => {
  test.beforeAll(() => {
    execFileSync('docker', ['exec', '-i', pgContainer(), 'psql', '-U', 'breeze', '-d', 'breeze', '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
      input: readFileSync(path.resolve(directory, '../seed-broken-install.sql'), 'utf8'), encoding: 'utf8',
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

  test('the banner shows on the device Patches tab with its versions', async ({ authedPage }) => {
    await authedPage.goto(`/devices/${DEVICE_ID}#patches`);
    const banner = authedPage.getByTestId(`broken-install-banner-${RECORD_ID}`);
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('6.4.1.1234');
    await expect(banner).toContainText('6.3.9.1100');
    await expect(authedPage.getByTestId(`broken-install-reinstall-${RECORD_ID}`)).toBeVisible();
  });

  test('the device appears under Patches -> Missing apps', async ({ authedPage }) => {
    await authedPage.goto('/patches#missing-apps');
    const list = authedPage.getByTestId('missing-apps-list');
    await expect(list).toBeVisible();
    await expect(list).toContainText('e2e-broken-install.local');
  });

  test('Re-check queues and shows a success toast', async ({ authedPage }) => {
    await authedPage.goto(`/devices/${DEVICE_ID}#patches`);
    await authedPage.getByTestId(`broken-install-recheck-${RECORD_ID}`).click();
    await expect(authedPage.getByTestId('toast').first()).toContainText('Re-check queued');
    await expect(authedPage.getByTestId(`broken-install-banner-${RECORD_ID}`)).toBeVisible();
  });

  test('Dismiss asks first, then removes the banner', async ({ authedPage }) => {
    await authedPage.goto(`/devices/${DEVICE_ID}#patches`);
    await authedPage.getByTestId(`broken-install-dismiss-${RECORD_ID}`).click();
    await authedPage.getByTestId('broken-install-dismiss-confirm').click();
    await expect(authedPage.getByTestId(`broken-install-banner-${RECORD_ID}`)).toHaveCount(0);
  });
});
