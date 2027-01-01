import type { BrowserContext, Page } from '@playwright/test';

/**
 * Start every page load in "All organizations": what the header's switcher
 * leaves in its persisted store (key `breeze-org`). Without it a fresh browser
 * starts in the first organization, and a page that follows the switcher shows
 * only that one. Call it before the first `goto`.
 */
export async function startInAllOrganizations(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(() => {
    try {
      let stored: { state?: Record<string, unknown>; version?: number } = {};
      try { stored = JSON.parse(localStorage.getItem('breeze-org') ?? '{}'); } catch { /* fresh */ }
      localStorage.setItem('breeze-org', JSON.stringify({ state: { ...stored.state, currentOrgId: null, allOrgs: true }, version: stored.version ?? 0 }));
    } catch { /* storage unavailable */ }
  });
}

/**
 * Forget which organization was in view. The `authedPage` fixture hands the
 * page's storage on to the next test of the worker, so a test that switches
 * calls this at its end: the next one then starts where a fresh browser does.
 * It leaves the app first, which would write the choice back on its next change.
 */
export async function forgetOrganizationInView(page: Page): Promise<void> {
  await page.goto('/favicon.svg');
  await page.evaluate(() => localStorage.removeItem('breeze-org'));
}
