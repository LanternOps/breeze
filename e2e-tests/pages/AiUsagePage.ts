import { BasePage } from './BasePage';
import { waitForAppReady } from './hydration';

/**
 * `/settings/ai-usage` — what an organization's AI used, and the budget in
 * force for it. The page shows the budget but does not edit it (#6004): the
 * editor is on the organization's settings, AI tab (`openOrgBudget`).
 *
 * #4388 W03: fired alert rungs of the current period render in
 * `ai-budget-fired-rungs`, only when `usage.alerts.fired` is non-empty
 * and a budget is in force for the period.
 */
export class AiUsagePage extends BasePage {
  url = '/settings/ai-usage';

  firedRungs = () => this.page.getByTestId('ai-budget-fired-rungs');
  effectiveMonthlyBudget = () => this.page.getByTestId('ai-effective-budget-value-monthlyBudgetCents');
  effectiveThresholds = () => this.page.getByTestId('ai-effective-budget-value-alertThresholdPercents');

  // The editor: /settings/organizations/<id>#ai (`OrgAiBudgetSettings.tsx`).
  orgThresholdsInput = () => this.page.getByTestId('org-ai-budget-thresholds-input');
  orgMonthlyBudget = () => this.page.getByTestId('org-ai-budget-monthly');
  orgBudgetSave = () => this.page.getByTestId('org-ai-budget-save');

  breakdown = () => this.page.getByTestId('ai-usage-breakdown');
  viewQuality = () => this.page.getByTestId('ai-usage-view-quality');
  viewSpend = () => this.page.getByTestId('ai-usage-view-spend');
  qualityPanel = () => this.page.getByTestId('ai-quality-breakdown');
  qualityGroup = (g: 'model' | 'surface' | 'prompt_profile') => this.page.getByTestId(`ai-quality-groupby-${g}`);

  async goto() {
    await this.page.goto(this.url);
    await waitForAppReady(this.page, 'ai-usage-breakdown');
  }

  async openOrgBudget(orgId: string) {
    await this.page.goto(`/settings/organizations/${orgId}#ai`);
    await this.orgBudgetReady();
  }

  /** A bare `waitFor()` on the input can pass before React has attached its handlers. */
  async orgBudgetReady() {
    await waitForAppReady(this.page, 'org-ai-budget-thresholds-input');
  }

  /** Deep link to a Quality grouping; waits for the usage card's island to hydrate. */
  async gotoQuality(group: 'model' | 'surface' | 'prompt_profile' = 'model') {
    await this.page.goto(`${this.url}#quality-by-${group}`);
    await waitForAppReady(this.page, 'ai-usage-breakdown');
  }
}
