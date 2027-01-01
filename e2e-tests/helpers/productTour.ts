import type { BrowserContext, Page } from '@playwright/test';

/**
 * The product tour opens 1.5 s after the first load in a fresh browser and
 * covers the page, so a click that comes later lands on the tour. Marks it as
 * seen before the app starts; call it before the first `goto`.
 */
export async function skipProductTour(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(() => {
    try { localStorage.setItem('breeze-onboarding-complete', 'true'); } catch { /* storage unavailable */ }
  });
}
