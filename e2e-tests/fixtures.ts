import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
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
   * `beforeAll` for specs that hold one context for the whole file — see
   * `openWorkerContext`.
   */
  workerStorageState: string;
  /**
   * Opens a context signed in as this worker, with the product tour marked as
   * seen. Each page load spends the saved cookie and gets a new one, so give it
   * back with `persistStorageState(ctx, workerStorageState)` and close the
   * context right after. A session that the test before it lost is replaced by
   * a new sign-in.
   */
  openWorkerContext: () => Promise<BrowserContext>;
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

  openWorkerContext: [
    async ({ browser, workerStorageState }, use, workerInfo) => {
      const baseURL = baseUrlOf(workerInfo);
      await use(async () => {
        let ctx = await browser.newContext({ baseURL, storageState: workerStorageState });
        if (!(await renewSession(ctx, baseURL))) {
          await ctx.close();
          clearLoginRateLimit();
          await loginAndSaveState(browser, baseURL, workerStorageState);
          ctx = await browser.newContext({ baseURL, storageState: workerStorageState });
        }
        await skipProductTour(ctx);
        trackRefreshes(ctx);
        return ctx;
      });
    },
    { scope: 'worker' },
  ],

  // Fresh BrowserContext seeded from this worker's storageState. The cookies
  // are written back on teardown so the next test on the worker continues
  // from the latest refresh rotation rather than replaying a stale one. It has
  // time of its own, since a new sign-in can take longer than a test may.
  authedPage: [
    async ({ openWorkerContext, workerStorageState }, use) => {
      const ctx = await openWorkerContext();
      const page = await ctx.newPage();
      await use(page);
      await persistStorageState(ctx, workerStorageState);
      await ctx.close();
    },
    { timeout: 120_000 },
  ],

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
