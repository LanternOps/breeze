import { BasePage } from './BasePage';

/** Printers page (/monitoring/printers): summary cards, Supplies and Usage tabs. */
export class PrintersPage extends BasePage {
  async goto() {
    await this.page.goto('/monitoring/printers');
    await this.page.getByTestId('printers-page').waitFor();
  }

  /** Summary card by key: monitored, low, runsOutSoon, notReporting, notMonitored. */
  card = (key: string) => this.page.getByTestId(`printers-card-${key}`);

  /** Tab by key: supplies or usage. */
  tab = (key: string) => this.page.getByTestId(`printers-tab-${key}`);

  /** The table row for one printer, scoped to the desktop table (the mobile list repeats the testid). */
  desktopRow = (assetId: string) =>
    this.page.getByTestId('responsive-table-desktop').getByTestId(`printer-row-${assetId}`);

  usagePeriod = () => this.page.getByTestId('printers-usage-period');
}
