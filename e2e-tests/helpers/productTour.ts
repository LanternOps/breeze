import type { BrowserContext, Page } from '@playwright/test';

/**
 * The product tour opens 1.5 s after the first load in a fresh browser, and its
 * card lies over the page and takes the clicks there. Marks it as seen before
 * the app starts; call it before the first `goto`.
 */
export async function skipProductTour(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(() => {
    try { localStorage.setItem('breeze-onboarding-complete', 'true'); } catch { /* storage unavailable */ }
  });
}
