import { test, expect } from '../fixtures';
import { AiUsagePage } from '../pages/AiUsagePage';
import { skipProductTour } from '../helpers/skipProductTour';

/**
 * #4388 W03 — org AI budget threshold alerts, browser slice.
 *
 * What a browser can prove that the API/integration suites (Wave 2) cannot:
 *   1. a fired rung of the organization's current monthly period renders in
 *      `ai-budget-fired-rungs` on `/settings/ai-usage`, once a monthly budget
 *      is in force (#6948). The rung is seeded by
 *      `e2e-tests/seed-fixtures.sql` / `apps/api/src/db/seedE2eFixtures.ts`
 *      (one 80% monthly `ai_budget_alert_events` row, current UTC `YYYY-MM`);
 *   2. the thresholds saved on the organization's AI settings survive a
 *      reload there, and the usage page then shows them as in force. The
 *      editor moved off the usage page in #6004.
 *
 * Restoring them afterwards is not required — this is the only spec that
 * touches this org's `ai_budgets` thresholds and monthly budget.
 */
test.describe('AI budget alert thresholds', () => {
  test('a fired rung renders, and thresholds saved for the organization are in force', async ({ authedPage }) => {
    test.setTimeout(90_000);
    await skipProductTour(authedPage);
    const aiUsage = new AiUsagePage(authedPage);
    await aiUsage.goto();

    // The store picks the organization after the page has hydrated.
    let orgId: string | undefined;
    await expect
      .poll(async () => {
        orgId = await authedPage.evaluate(
          () => JSON.parse(localStorage.getItem('breeze-org') ?? '{}').state?.currentOrgId as string | undefined,
        );
        return orgId;
      }, { message: 'the organization the usage page shows' })
      .toBeTruthy();

    // Two values the last run did not leave behind, so an input that was never saved cannot pass.
    await aiUsage.openOrgBudget(orgId!);
    const before = await aiUsage.orgThresholdsInput().inputValue();
    const next = before === '60, 90' ? '55, 85' : '60, 90';
    await aiUsage.orgThresholdsInput().fill(next);
    await aiUsage.orgMonthlyBudget().fill('100');

    const [putResponse] = await Promise.all([
      authedPage.waitForResponse(
        (r) => r.request().method() === 'PUT' && /\/ai\/budget$/.test(new URL(r.url()).pathname),
      ),
      aiUsage.orgBudgetSave().click(),
    ]);
    expect(putResponse.ok()).toBe(true);

    await authedPage.reload();
    await aiUsage.orgBudgetReady();
    await expect(aiUsage.orgThresholdsInput()).toHaveValue(next);

    await aiUsage.goto();
    // A fired rung is hidden while no budget is in force for its period (#6948),
    // so it can only be looked for after the monthly budget was saved above.
    await expect(aiUsage.firedRungs()).toBeVisible();
    await expect(aiUsage.firedRungs()).toContainText('80%');
    for (const pct of next.split(', ')) await expect(aiUsage.effectiveThresholds()).toContainText(pct);
  });
});
