import type { BrowserContext, Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import { clearRefreshState } from '../test-helpers';
import { persistStorageState } from '../auth-state';
import { skipOnboardingTour } from '../helpers/onboardingTour';
import { PLATFORM_ADMIN_HOOK_MS, claimPlatformAdmin } from '../helpers/platformAdmin';
import { advisoryRow, seedPatchAdvisories, type PatchAdvisoriesFixture } from '../helpers/patchAdvisoriesSeed';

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
  let releasePlatformAdmin: (() => void) | undefined;

  // The phone cards hold the same cells as the table, so a cell is looked up in its row.
  const row = (id: string) => page.getByTestId(`patch-advisories-table-row-${id}`);
  const state = (id: string) => row(id).getByTestId(`patch-advisory-state-${id}`);

  test.beforeAll(async ({ browser, workerStorageState }) => {
    test.setTimeout(PLATFORM_ADMIN_HOOK_MS);
    releasePlatformAdmin = await claimPlatformAdmin();
    fx = seedPatchAdvisories();
    ctx = await browser.newContext({ storageState: workerStorageState });
    page = await ctx.newPage();
    await skipOnboardingTour(page);
  });
  test.afterAll(async ({ workerStorageState }) => {
    try {
      if (ctx) await persistStorageState(ctx, workerStorageState);
      await ctx?.close();
    } finally {
      releasePlatformAdmin?.();
    }
  });

  test('lists the candidate and the active advisory, with the not-enforced note', async () => {
    await page.goto('/admin/patch-advisories');
    await expect(page.getByTestId('patch-advisories-note')).toContainText('not enforced until activated');
    await expect(state(fx.candidate.id)).toHaveText('Candidate');
    await expect(state(fx.active.id)).toHaveText('Active');
    await expect(row(fx.active.id).getByTestId(`patch-advisories-inline-activate-${fx.active.id}`)).toHaveCount(0);
    // A candidate has its one button and no menu, so no Withdraw.
    await expect(row(fx.candidate.id).getByTestId(`patch-advisories-menu-${fx.candidate.id}`)).toHaveCount(0);
  });

  test('activates the candidate after confirming', async () => {
    await page.goto('/admin/patch-advisories');
    await row(fx.candidate.id).getByTestId(`patch-advisories-inline-activate-${fx.candidate.id}`).click();
    await page.getByTestId('patch-advisory-activate-confirm').click();
    await expect(state(fx.candidate.id)).toHaveText('Active');
    expect(advisoryRow(fx.candidate.id)).toBe('active:');
  });

  test('withdraws the active advisory only with a reason', async () => {
    await page.goto('/admin/patch-advisories');
    await row(fx.active.id).getByTestId(`patch-advisories-menu-${fx.active.id}`).click();
    await page.getByTestId(`patch-advisories-action-withdraw-${fx.active.id}`).click();
    await expect(page.getByTestId('patch-advisory-withdraw-submit')).toBeDisabled();
    await page.getByTestId('patch-advisory-withdraw-reason').fill('fixed upstream');
    await page.getByTestId('patch-advisory-withdraw-submit').click();
    await expect(state(fx.active.id)).toContainText('Withdrawn');
    expect(advisoryRow(fx.active.id)).toBe('withdrawn:fixed upstream');
  });
});
