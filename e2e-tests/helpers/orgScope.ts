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
