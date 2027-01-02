import { test as base, expect, type Page } from '@playwright/test';
import { loginAndSaveState, persistStorageState, renewSession, trackRefreshes, workerStoragePath } from './auth-state';
import { clearLoginRateLimit } from './test-helpers';
import { skipProductTour } from './helpers/skipProductTour';

type Fixtures = {
  authedPage: Page;
  cleanPage: Page;
};

type WorkerFixtures = {
  /**
   * Path of this worker's storageState file. Logged in once per worker, so
   * every worker owns its own refresh-token family (see auth-state.ts for why
   * one shared family cannot survive parallel workers). Available in
   * `beforeAll` for specs that hold one context for the whole file — pair it
   * with `persistStorageState` in `afterAll`.
   */
  workerStorageState: string;
};

const baseUrlOf = ({ project }: { project: { use: { baseURL?: string } } }): string =>
  project.use.baseURL ?? process.env.E2E_BASE_URL ?? 'http://localhost:4321';

export const test = base.extend<Fixtures, WorkerFixtures>({
  workerStorageState: [
    async ({ browser }, use, workerInfo) => {
      const statePath = workerStoragePath(workerInfo.parallelIndex);
      const baseURL = baseUrlOf(workerInfo);
      clearLoginRateLimit();
      await loginAndSaveState(browser, baseURL, statePath);
      await use(statePath);
    },
    { scope: 'worker' },
  ],

  // Fresh BrowserContext seeded from this worker's storageState. The cookies
  // are written back on teardown so the next test on the worker continues
  // from the latest refresh rotation rather than replaying a stale one. A
  // session that the test before it lost is replaced by a new sign-in.
  authedPage: async ({ browser, workerStorageState }, use, testInfo) => {
    const baseURL = baseUrlOf(testInfo);
    let ctx = await browser.newContext({ storageState: workerStorageState });
    if (!(await renewSession(ctx, baseURL))) {
      await ctx.close();
      clearLoginRateLimit();
      await loginAndSaveState(browser, baseURL, workerStorageState);
      ctx = await browser.newContext({ storageState: workerStorageState });
    }
    await skipProductTour(ctx);
    const refreshes = trackRefreshes(ctx);
    const page = await ctx.newPage();
    await use(page);
    await persistStorageState(ctx, workerStorageState, refreshes);
    await ctx.close();
  },

  // Fresh BrowserContext, no cookies; its storage holds only the mark that the
  // product tour was seen. Use for tests that exercise real login/logout/redirect flows.
  cleanPage: async ({ browser }, use) => {
    const ctx = await browser.newContext();
    await skipProductTour(ctx);
    const page = await ctx.newPage();
    await use(page);
    await ctx.close();
  },
});

export { expect };
