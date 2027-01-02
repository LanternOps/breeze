import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import { clearRefreshState } from '../test-helpers';
import { AuthPage } from '../pages/AuthPage';
import { waitForLoginFormReady } from '../pages/hydration';
import { skipProductTour } from '../helpers/skipProductTour';

test.describe.configure({ mode: 'serial' });
test.beforeEach(clearRefreshState);
test.beforeEach(({ cleanPage }) => skipProductTour(cleanPage));

/**
 * Opens /auth and waits until React drives the sign-in form. Not
 * AuthPage.goto(): it waits for form[data-hydrated="true"], which no page sets.
 */
async function openAuth(page: Page, auth: AuthPage, next?: string): Promise<void> {
  await page.goto(next ? `${auth.url}?next=${encodeURIComponent(next)}` : auth.url);
  await waitForLoginFormReady(page);
}

test.describe('/auth tabs page', () => {
  test('renders both tabs', async ({ cleanPage }) => {
    const auth = new AuthPage(cleanPage);
    await openAuth(cleanPage, auth);
    await expect(auth.page_()).toBeVisible();
    await expect(auth.tabSignin()).toBeVisible();
    await expect(auth.tabSignup()).toBeVisible();
    await expect(auth.tabSignin()).toHaveAttribute('aria-selected', 'true');
  });

  test('clicking Create account switches tab and updates the hash', async ({ cleanPage }) => {
    const auth = new AuthPage(cleanPage);
    await openAuth(cleanPage, auth);
    await auth.clickSignupTab();
    await expect(auth.tabSignup()).toHaveAttribute('aria-selected', 'true');
    expect(cleanPage.url()).toMatch(/#signup$/);
  });

  test('signing in via /auth?next=/devices lands on /devices (setup-complete admin)', async ({ cleanPage }) => {
    // Precondition: E2E_ADMIN_EMAIL has setup_completed_at set. If a regression
    // re-routes to /setup unconditionally, this test fails — that's the point.
    const auth = new AuthPage(cleanPage);
    await openAuth(cleanPage, auth, '/devices');
    await auth.signIn(
      process.env.E2E_ADMIN_EMAIL!,
      process.env.E2E_ADMIN_PASSWORD!,
      /\/devices(\?|$|#)/,
    );
  });
});

test.describe('OAuth no-session redirect', () => {
  test('unauthenticated /oauth/consent redirects to /auth with the original URL preserved verbatim in next=', async ({ cleanPage }) => {
    // Needs MCP_OAUTH_ENABLED=true: with OAuth off the API answers 404 and the
    // page says the authorization request has expired.
    // Use a fake uid — the API will 401 on the interaction lookup (no auth
    // cookies on cleanPage), and ConsentForm's 401 handler navigates to
    // /auth?next=... regardless of whether the uid is real.
    await cleanPage.goto('/oauth/consent?uid=fake-uid');
    await cleanPage.waitForURL(/\/auth\?next=/, { timeout: 30_000 });

    const url = new URL(cleanPage.url());
    expect(url.pathname).toBe('/auth');
    expect(url.searchParams.get('next')).toBe('/oauth/consent?uid=fake-uid');
  });
});
