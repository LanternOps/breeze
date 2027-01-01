import { test, expect } from '../fixtures';
import { ConfigPolicyPage } from '../pages/ConfigPolicyPage';
import { skipProductTour } from '../helpers/skipProductTour';

// #12622: with an unsaved feature edit on a policy, a sidebar link click asks
// once. Cancel keeps the user on the policy with the edit; Leave goes. Neither
// answer is followed by the browser's own "Leave site?" (beforeunload) prompt.
// The same holds for the browser's Back and Forward and for the command
// palette. jsdom cannot show it: the order in which a real browser calls the
// popstate listeners decides who asks first, the page or Astro's router.
test.describe.configure({ mode: 'serial' });
test.beforeEach(({ authedPage }) => skipProductTour(authedPage));

test.describe('config policy unsaved-changes guard (#12622)', () => {
  let policyId = '';
  const policyName = `E2E unsaved guard ${Date.now()}`;

  test('a dirty feature: Cancel stays on the policy, Leave goes, each asked once', async ({ authedPage: page }) => {
    test.setTimeout(120_000);
    const policies = new ConfigPolicyPage(page);

    // A saved policy to edit (the steps config-policy-create.spec.ts uses).
    await page.goto(policies.newUrl);
    await expect(policies.createHeader()).toBeVisible({ timeout: 30_000 });
    await expect(policies.managedBySelect()).toHaveValue('__msp__');
    await policies.createName().fill(policyName);
    await policies.railItem('warranty').click();
    await policies.featureSave().click();
    await expect(page).toHaveURL(/\/configuration-policies\/[0-9a-f-]{36}#warranty/, { timeout: 30_000 });
    policyId = /\/configuration-policies\/([0-9a-f-]{36})/.exec(page.url())![1];

    // Open it fresh and leave an unsaved edit in the feature.
    await page.goto(`${policies.detailUrl(policyId)}#warranty`);
    const toggle = page.getByTestId('warranty-tab-alerts-toggle');
    await expect(toggle).toBeVisible({ timeout: 30_000 });
    const edited = (await toggle.getAttribute('aria-checked')) === 'true' ? 'false' : 'true';
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', edited);

    const dialogs: string[] = [];
    let leave = false;
    page.on('dialog', (dialog) => {
      dialogs.push(dialog.type());
      void (leave && dialog.type() === 'confirm' ? dialog.accept() : dialog.dismiss());
    });
    const sitesLink = page.getByTestId('nav-section-fleet-management').getByTestId('nav-sites');

    // Cancel: one confirm, then nothing. Before the fix the beforeunload prompt
    // followed a moment later, so wait that moment before checking.
    await sitesLink.click();
    await expect.poll(() => dialogs).toEqual(['confirm']);
    await page.waitForTimeout(1_000);
    expect(dialogs).toEqual(['confirm']);
    await expect(page).toHaveURL(new RegExp(`/configuration-policies/${policyId}(#|$)`));
    await expect(toggle).toHaveAttribute('aria-checked', edited);

    // Leave: one more confirm, and the sidebar page opens with no beforeunload prompt.
    leave = true;
    await sitesLink.click();
    await page.waitForURL((url) => url.pathname === '/sites', { timeout: 30_000 });
    expect(dialogs).toEqual(['confirm', 'confirm']);
  });

  test('browser Back and Forward and the palette: each attempt asked once, Stay keeps the edit and the place', async ({ authedPage: page }) => {
    test.setTimeout(120_000);
    test.skip(!policyId, 'nothing was created');
    const policies = new ConfigPolicyPage(page);
    const onPolicy = new RegExp(`/configuration-policies/${policyId}(#|$)`);
    const toggle = page.getByTestId('warranty-tab-alerts-toggle');

    const dialogs: string[] = [];
    let leave = false;
    page.on('dialog', (dialog) => {
      dialogs.push(dialog.type());
      void (leave && dialog.type() === 'confirm' ? dialog.accept() : dialog.dismiss());
    });
    const step = (delta: number) => page.evaluate((by) => { setTimeout(() => history.go(by)); }, delta);
    // A second question used to follow a moment later, so wait that moment before checking.
    const askedOnce = async (attempt: () => Promise<unknown>) => {
      dialogs.length = 0;
      await attempt();
      await expect.poll(() => dialogs).toEqual(['confirm']);
      await page.waitForTimeout(1_500);
      expect(dialogs).toEqual(['confirm']);
    };

    // List, policy, Sites; then Back to the policy, with an entry on either side.
    await page.goto(`${policies.listUrl}#org=all&q=${encodeURIComponent(policyName)}`);
    await policies.editButton(policyId).click();
    await policies.railItem('warranty').click();
    await expect(toggle).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('nav-section-fleet-management').getByTestId('nav-sites').click();
    await page.waitForURL((url) => url.pathname === '/sites', { timeout: 30_000 });
    await step(-1);
    await expect(toggle).toBeVisible({ timeout: 30_000 });
    const edited = (await toggle.getAttribute('aria-checked')) === 'true' ? 'false' : 'true';
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', edited);

    const stays = async (attempt: () => Promise<unknown>) => {
      await askedOnce(attempt);
      await expect(page).toHaveURL(onPolicy);
      await expect(toggle).toHaveAttribute('aria-checked', edited);
    };
    await stays(() => step(1));
    await stays(() => step(1));
    // Past the tab the page opened with, to the list.
    await stays(() => step(-2));
    await stays(() => step(-2));
    await stays(async () => {
      await page.keyboard.press('ControlOrMeta+k');
      await page.getByTestId('palette-section-quick-actions').getByTestId('palette-item-title').first().click();
    });

    leave = true;
    await askedOnce(() => step(1));
    await expect(page).toHaveURL((url) => url.pathname === '/sites');
    await expect(toggle).toHaveCount(0);
  });

  test('clean up', async ({ authedPage: page }) => {
    const policies = new ConfigPolicyPage(page);
    test.skip(!policyId, 'nothing was created');
    await page.goto(`${policies.listUrl}#org=all&q=${encodeURIComponent(policyName)}`);
    await policies.deleteButton(policyId).click();
    await policies.deleteConfirm().click();
    await expect(policies.row(policyId)).toHaveCount(0, { timeout: 15_000 });
  });
});
