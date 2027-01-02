import { defineConfig } from '@playwright/test';
// "A page says what is true after one of its reads was refused": the built web application behind a small
// server of each worker (refusingServer.ts), which answers for the API. No database, API or Redis.
// CI names it with `-c` and the spec by its path, which is how the queue selection knows that build-web runs it.
// A machine whose browser is not the one this Playwright downloads names it in E2E_CHROMIUM_PATH.
const executablePath = process.env.E2E_CHROMIUM_PATH;
/** REFUSED_READS=night: every page and all four ways, instead of the pages and the two ways of a pull request. */
const atNight = process.env.REFUSED_READS === 'night';

export default defineConfig({
  testDir: '.',
  testMatch: /refused-reads\.spec\.ts$/,
  outputDir: '../test-results/refused-reads',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  // A page that is silent after a refused read is silent every time. A retry would only hide a guard that guesses.
  retries: 0,
  workers: 4,
  // One test opens its page once for each read.
  timeout: atNight ? 15 * 60_000 : 3 * 60_000,
  // Before the workflow ends the step, so that the report is written.
  globalTimeout: atNight ? 42 * 60_000 : 0,
  reporter: [...(process.env.CI ? [['github'] as const] : []), ['list'], ['html', { open: 'never', outputFolder: '../playwright-report/refused-reads' }]],
  use: {
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
    timezoneId: 'UTC',
    contextOptions: { reducedMotion: 'reduce' },
    trace: 'off',
  },
  // Never reuse: a server left over from an earlier run silently serves a stale bundle.
  webServer: {
    command: 'node ../../apps/web/dist/server/entry.mjs',
    url: 'http://127.0.0.1:14398/login',
    env: { HOST: '127.0.0.1', PORT: '14398' },
    reuseExistingServer: false,
  },
  projects: [{
    name: 'chromium',
    // Nothing leaves this machine. Said to the browser and not to Playwright's `route`, which would switch the browser's cache off.
    use: { browserName: 'chromium', launchOptions: { executablePath, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] } },
  }],
});
