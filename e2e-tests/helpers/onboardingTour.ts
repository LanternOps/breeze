import type { Page } from '@playwright/test';

/**
 * Marks the product tour as done before the page loads. In a fresh browser the tour opens 1.5 seconds after
 * the page and lies over it (`OnboardingTour.tsx`), so a slow step would meet it.
 */
export async function skipOnboardingTour(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem('breeze-onboarding-complete', 'true'));
}
