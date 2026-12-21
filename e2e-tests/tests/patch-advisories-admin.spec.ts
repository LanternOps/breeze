import type { BrowserContext, Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import { clearRefreshState } from '../test-helpers';
import { persistStorageState } from '../auth-state';
import { advisoryRow, seedPatchAdvisories, setPlatformAdmin, type PatchAdvisoriesFixture } from '../helpers/patchAdvisoriesSeed';

/**
 * Platform review of patch advisories (#14136): one seeded candidate is activated and one seeded
 * active advisory is withdrawn with a reason, in the browser, against the real API (MFA is off in
 * the dev stack, so the step-up passes; the refusal is covered by the component tests).
 * One browser context for the file: refresh-token rotation, same as partner-sending-domains.
 */
test.describe.configure({ mode: 'serial', timeout: 120_000 });
test.beforeEach(clearRefreshState);

test.describe('Patch advisories (platform admin)', () => {
  let ctx: BrowserContext;
  let page: Page;
  let fx: PatchAdvisoriesFixture;
  let wasPlatformAdmin = false;

  test.beforeAll(async ({ browser, workerStorageState }) => {
    wasPlatformAdmin = setPlatformAdmin(true);
    fx = seedPatchAdvisories();
    ctx = await browser.newContext({ storageState: workerStorageState });
    page = await ctx.newPage();
  });
  test.afterAll(async ({ workerStorageState }) => {
    if (ctx) await persistStorageState(ctx, workerStorageState);
    await ctx?.close();
    setPlatformAdmin(wasPlatformAdmin);
  });

  test('lists the candidate and the active advisory, with the not-enforced note', async () => {
    await page.goto('/admin/patch-advisories');
    await expect(page.getByTestId('patch-advisories-note')).toContainText('not enforced until activated');
    await expect(page.getByTestId(`patch-advisory-state-${fx.candidate.id}`)).toHaveText('Candidate');
    await expect(page.getByTestId(`patch-advisory-state-${fx.active.id}`)).toHaveText('Active');
    await expect(page.getByTestId(`patch-advisory-activate-${fx.active.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`patch-advisory-withdraw-${fx.candidate.id}`)).toHaveCount(0);
  });

  test('activates the candidate after confirming', async () => {
    await page.goto('/admin/patch-advisories');
    await page.getByTestId(`patch-advisory-activate-${fx.candidate.id}`).click();
    await page.getByTestId('patch-advisory-activate-confirm').click();
    await expect(page.getByTestId(`patch-advisory-state-${fx.candidate.id}`)).toHaveText('Active');
    expect(advisoryRow(fx.candidate.id)).toBe('active:');
  });

  test('withdraws the active advisory only with a reason', async () => {
    await page.goto('/admin/patch-advisories');
    await page.getByTestId(`patch-advisory-withdraw-${fx.active.id}`).click();
    await expect(page.getByTestId('patch-advisory-withdraw-submit')).toBeDisabled();
    await page.getByTestId('patch-advisory-withdraw-reason').fill('fixed upstream');
    await page.getByTestId('patch-advisory-withdraw-submit').click();
    await expect(page.getByTestId(`patch-advisory-state-${fx.active.id}`)).toContainText('Withdrawn');
    expect(advisoryRow(fx.active.id)).toBe('withdrawn:fixed upstream');
  });
});
