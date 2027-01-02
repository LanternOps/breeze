import { expect } from '@playwright/test';
import { BasePage } from './BasePage';
import { waitForHydration } from './hydration';

/** Printers page (/monitoring/printers): summary cards, Supplies and Usage tabs. */
export class PrintersPage extends BasePage {
  async goto() {
    await this.page.goto('/monitoring/printers');
    await this.page.getByTestId('printers-page').waitFor();
  }

  /** Switch the app to the all-organizations fleet view via the header org switcher. */
  async selectAllOrganizations() {
    const trigger = this.page.getByTestId('org-switcher-trigger');
    await waitForHydration(this.page, 'org-switcher-trigger');
    await expect(trigger).toBeEnabled();
    await trigger.click();
    await this.page.getByTestId('org-option-all').click();
    await expect(trigger).toHaveAttribute('data-scope', 'all');
  }

  search = () => this.page.getByTestId('printers-search');

  /** Summary card by key: monitored, low, runsOutSoon, notReporting, notMonitored. */
  card = (key: string) => this.page.getByTestId(`printers-card-${key}`);

  /** Tab by key: supplies or usage. */
  tab = (key: string) => this.page.getByTestId(`printers-tab-${key}`);

  /** The table row for one printer in the shared list (a card on a phone has an id of its own). */
  desktopRow = (assetId: string) => this.page.getByTestId(`network-assets-table-row-${assetId}`);

  /** The header button that sorts the supplies by a column: name, supplies, runsOut and so on. */
  sortBy = (column: string) => this.page.getByTestId(`network-assets-table-sort-${column}`);

  usagePeriod = () => this.page.getByTestId('printers-usage-period');
}
