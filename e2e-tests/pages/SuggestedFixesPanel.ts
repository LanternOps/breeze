import type { Page } from '@playwright/test';
import { BasePage } from './BasePage';
import { waitForAppReady } from './hydration';

/** The Suggested fixes panel on an alert page (AI Suggested Fixes W2). testid-only. */
export class SuggestedFixesPanel extends BasePage {
  constructor(page: Page) {
    super(page);
  }

  async gotoAlert(alertId: string) {
    await this.page.goto(`/alerts/${alertId}`);
    await waitForAppReady(this.page, 'suggestions-generate');
  }

  group(id: 'proven' | 'ai' | 'similar') { return this.page.getByTestId(`suggestions-group-${id}`); }
  aiWrittenLabel(id: string) { return this.page.getByTestId(`suggestion-ai-written-${id}`); }
  /**
   * Where a request ends on a stack without a live model: refused when no model is set up, failed when the
   * stack carries a placeholder key. `running` is not an end, and `request-error` is a fault of the request.
   */
  noModelResearchState() {
    return this.page.getByTestId('research-state-denied').or(this.page.getByTestId('research-state-failed'));
  }
  async researchDeeper() { await this.page.getByTestId('research-deeper').click(); }
  async draftScript(id: string) { await this.page.getByTestId(`suggestion-draft-${id}`).click(); }

  async saveAsReviewed(id: string, title: string) {
    await this.page.getByTestId(`suggestion-save-reviewed-${id}`).click();
    await this.page.getByTestId(`suggestion-reviewed-title-${id}`).fill(title);
    await this.page.getByTestId(`suggestion-reviewed-save-${id}`).click();
    // The inline form closes on a successful save (`suggestion-done-reviewed-*` is the
    // always-present picker <select>, not a completion marker).
    await this.page.getByTestId(`suggestion-reviewed-save-${id}`).waitFor({ state: 'hidden' });
  }
}
