import type { Page } from '@playwright/test';
import { waitForAppReady } from './hydration';

/**
 * The organizations account board (`/organizations`, account-board W02).
 * Selectors are `data-testid` only per `e2e-tests/README.md`. Desktop table
 * only: the phone cards carry the same cell ids, so what is in a row is found through the row.
 */
export class OrganizationsBoardPage {
  constructor(private page: Page) {}

  url = '/organizations';

  root = () => this.page.getByTestId('org-board-page');
  heading = () => this.page.getByTestId('org-board-heading');
  search = () => this.page.getByTestId('org-board-search');
  row = (orgId: string) => this.page.getByTestId(`org-board-table-row-${orgId}`);
  chip = (orgId: string, key: string) => this.row(orgId).getByTestId(`org-board-chip-${key}`);
  filter = (key: 'setupIncomplete' | 'accountMissing' | 'openTickets' | 'trial' | 'archived') => this.page.getByTestId(`org-board-filter-${key}`);
  /** The checkbox of one column in the column chooser. */
  columnOption = (key: string) => this.page.getByTestId(`org-board-columns-option-${key}`).getByRole('checkbox');
  columnsTrigger = () => this.page.getByTestId('org-board-columns-trigger');
  band = (key: 'all' | 'setupIncomplete' | 'accountMissing' | 'openTickets') => this.page.getByTestId(`org-board-band-${key}`);
  bandCount = (key: 'all' | 'setupIncomplete' | 'accountMissing' | 'openTickets') => this.page.getByTestId(`org-board-band-${key}-count`);
  more = (orgId: string) => this.row(orgId).getByTestId(`org-board-menu-${orgId}`);
  menuOpenRecord = (orgId: string) => this.page.getByTestId(`org-board-action-openRecord-${orgId}`);
  columnHeader = (key: string) => this.page.getByTestId(`org-board-table-sort-${key}`);
  columnIntegrations = () => this.columnHeader('integrations');
  badge = (orgId: string, system: string) => this.row(orgId).getByTestId(`org-board-badge-${orgId}-${system}`);
  nothingLinked = (orgId: string) => this.row(orgId).getByTestId(`org-board-nothing-linked-${orgId}`);
  bandUnlinked = () => this.page.getByTestId('org-board-band-unlinked');
  bandUnlinkedCount = () => this.page.getByTestId('org-board-band-unlinked-count');
  filterUnlinked = () => this.page.getByTestId('org-board-filter-unlinked');
  repairLine = (system: string) => this.page.getByTestId(`org-board-repair-${system}`);

  async goto() {
    await this.page.goto(this.url);
    await waitForAppReady(this.page, 'org-board-page');
  }
}
