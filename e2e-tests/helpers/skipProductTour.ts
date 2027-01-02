import type { BrowserContext, Page } from '@playwright/test';

/**
 * Marks the product tour as done before the app starts. Without it the tour
 * opens 1.5 s after the first signed-in page of a fresh browser, and its card
 * lies over whatever the test clicks next. Call it before the first `goto`.
 */
export async function skipProductTour(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(() => {
    try { localStorage.setItem('breeze-onboarding-complete', 'true'); } catch { /* storage blocked */ }
  });
}
