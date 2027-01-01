import { randomUUID } from 'node:crypto';
import { test, expect } from '../fixtures';
import { sql } from '../helpers/devicesListPreview';
import { skipProductTour } from '../helpers/productTour';
import { AuthPage } from '../pages/AuthPage';
import { waitForLoginFormReady } from '../pages/hydration';
import { addVirtualAuthenticator } from '../webauthn';

/**
 * Payment settings are saved only with a second factor (#8358), and the seeded
 * admin has none: a factor there would stop the sign-in of every other spec.
 * So this one has a partner and an admin of its own. The admin adds a passkey
 * on the profile page, which the browser's virtual authenticator answers.
 */
function seedPartnerAdmin(): { email: string } {
  const partner = randomUUID();
  const user = randomUUID();
  const email = `e2e-reminders-${partner.slice(0, 8)}@example.com`;
  sql(`
    INSERT INTO partners (id, name, slug, type, plan)
    VALUES ('${partner}', 'E2E Reminders', 'e2e-reminders-${partner.slice(0, 8)}', 'msp', 'enterprise');
    INSERT INTO organizations (id, partner_id, name, slug, status, currency_code)
    VALUES (gen_random_uuid(), '${partner}', 'E2E Reminders Client', 'e2e-reminders-client', 'active', 'USD');
    INSERT INTO users (id, partner_id, email, name, password_hash, status, email_verified_at, setup_completed_at)
    SELECT '${user}', '${partner}', '${email}', 'E2E Reminders Admin', password_hash, 'active', now(), now()
      FROM users WHERE email = '${process.env.E2E_ADMIN_EMAIL}';
    INSERT INTO partner_users (partner_id, user_id, role_id, org_access)
    SELECT '${partner}', '${user}', id, 'all'
      FROM roles WHERE name = 'Partner Admin' AND is_system AND partner_id IS NULL AND org_id IS NULL;
  `);
  return { email };
}

test('reminder settings save with a second factor and reload on the Payments tab', async ({ cleanPage: page }) => {
  test.setTimeout(120_000);
  const password = process.env.E2E_ADMIN_PASSWORD!;
  const { email } = seedPartnerAdmin();
  await skipProductTour(page);
  await addVirtualAuthenticator(page);
  const auth = new AuthPage(page);
  // Not auth.goto(): it waits for a mark on the form that the page does not set.
  await page.goto(`${auth.url}?next=${encodeURIComponent('/settings/profile')}`);
  await waitForLoginFormReady(page);
  await auth.signIn(email, password, /\/settings\/profile/);

  await page.getByTestId('passkey-add').click();
  await page.locator('#passkey-password').fill(password);
  await page.getByTestId('passkey-add-confirm').click();
  await expect(page.getByTestId('passkey-delete')).toBeVisible();

  await page.goto('/settings/billing#payments');
  const before = page.getByTestId('autopay-reminders-before');
  const enabled = page.getByTestId('autopay-reminders-enabled');
  const save = page.getByTestId('autopay-settings-save');
  await expect(page.getByTestId('autopay-reminders-section')).toBeVisible();
  await expect(before).toHaveValue('');
  await expect(enabled).toHaveValue('');

  const answers: number[] = [];
  page.on('response', (response) => {
    if (response.request().method() === 'PUT' && new URL(response.url()).pathname.endsWith('/partner/billing/payment-settings')) {
      answers.push(response.status());
    }
  });
  await enabled.selectOption('false');
  await before.fill('5');
  await save.click();
  // Nothing is stored before the second factor: the page asks for it, and sends the same values again.
  await expect(page.getByTestId('billing-stepup')).toBeVisible();
  expect(answers).toEqual([403]);
  await page.getByTestId('billing-stepup-confirm').click();
  await expect(page.getByTestId('billing-stepup')).toHaveCount(0);
  await expect.poll(() => answers).toEqual([403, 200]);

  await page.reload();
  await expect(before).toHaveValue('5');
  await expect(enabled).toHaveValue('false');
});
