import { defineConfig } from '@playwright/test';
// "No page is wider than a phone": the built web application with made-up answers of the API.
// No database, API or Redis. Same shape as playwright.topology-worker.config.ts.
// A machine whose browser is not the one this Playwright downloads names it in E2E_CHROMIUM_PATH.
const executablePath = process.env.E2E_CHROMIUM_PATH;

export default defineConfig({
  testDir: './narrow-windows',
  testMatch: /narrow-windows\.spec\.ts$/,
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  // A page that is too wide is too wide every time. A retry would only hide a page that is not ready.
  retries: 0,
  workers: 4,
  timeout: 45_000,
  expect: { timeout: 20_000 },
  reporter: [...(process.env.CI ? [['github'] as const] : []), ['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://127.0.0.1:14399',
    locale: 'en-US',
    timezoneId: 'UTC',
    // The entrance animations move and fade what is measured.
    contextOptions: { reducedMotion: 'reduce' },
    screenshot: 'only-on-failure',
    trace: 'off',
  },
  // Never reuse: a server left over from an earlier run silently serves a stale bundle.
  webServer: {
    command: 'node ../apps/web/dist/server/entry.mjs',
    url: 'http://127.0.0.1:14399/login',
    env: { HOST: '127.0.0.1', PORT: '14399' },
    reuseExistingServer: false,
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium', launchOptions: { executablePath } } }],
});
