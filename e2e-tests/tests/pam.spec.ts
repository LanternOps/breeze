import { test, expect } from '../fixtures';
import { clearRefreshState } from '../test-helpers';
import { AuthPage } from '../pages/AuthPage';
import { waitForLoginFormReady } from '../pages/hydration';
import { PamPage } from '../pages/PamPage';
import { skipProductTour } from '../helpers/skipProductTour';

test.describe.configure({ mode: 'serial' });
test.beforeEach(clearRefreshState);
test.beforeEach(({ cleanPage }) => skipProductTour(cleanPage));

test.describe('pam admin', () => {
  test('tabs, rule create and delete', async ({ cleanPage }) => {
    test.setTimeout(120_000);

    const auth = new AuthPage(cleanPage);
    await cleanPage.goto(`${auth.url}?next=${encodeURIComponent('/pam')}`);
    await waitForLoginFormReady(cleanPage);
    await auth.signIn(process.env.E2E_ADMIN_EMAIL!, process.env.E2E_ADMIN_PASSWORD!, /\/pam(\?|$|#)/);

    const pam = new PamPage(cleanPage);
    await pam.heading().waitFor();

    // Overview is the default tab.
    await pam.statActive().waitFor();

    // Requests tab via hash routing.
    await pam.tabRequests().click();
    await expect(cleanPage).toHaveURL(/#requests$/);
    await pam.filterStatus().waitFor();

    // Audit tab renders its export control.
    await pam.tabAudit().click();
    await pam.auditExportButton().waitFor();

    // Rules tab: create a rule end-to-end against the real API.
    await pam.tabRules().click();
    await pam.addRuleButton().waitFor();

    const before = await pam.ruleRows().count();
    await pam.addRuleButton().click();
    await pam.ruleName().waitFor();
    const ruleName = `E2E signer rule ${Date.now()}`;
    await pam.ruleName().fill(ruleName);
    await pam.ruleSigner().fill('E2E Test Signer');
    await pam.rulePriority().fill('9000');
    await pam.ruleSubmit().click();

    await expect(pam.ruleRows()).toHaveCount(before + 1, { timeout: 15_000 });

    // Resolve the new row's id via the pam-rule-name-<id> testid cells
    // (data-testid-only rule: no text/hasText locators).
    const ruleId = await pam.ruleIdByName(ruleName);
    expect(ruleId).not.toBeNull();
    await expect(pam.ruleRow(ruleId!)).toBeVisible();

    // Delete it again to leave the environment clean (delete is confirm-gated).
    await pam.ruleDeleteButton(ruleId!).click();
    await pam.ruleDeleteConfirmButton().waitFor();
    await pam.ruleDeleteConfirmButton().click();
    await expect(pam.ruleRows()).toHaveCount(before, { timeout: 15_000 });
  });
});
