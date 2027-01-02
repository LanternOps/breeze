import { BasePage } from './BasePage';
import { waitForAppReady } from './hydration';

export class ThirdPartyCatalogPage extends BasePage {
  url = '/admin/third-party-catalog';

  search = () => this.page.getByTestId('catalog-search');
  total = () => this.page.getByTestId('catalog-total');
  refresh = () => this.page.getByTestId('catalog-refresh');
  addButton = () => this.page.getByTestId('catalog-add-button');
  testedFilter = () => this.page.getByTestId('catalog-filter-tested');
  editor = () => this.page.getByTestId('catalog-editor-modal');
  editorPackageId = () => this.page.getByTestId('catalog-editor-packageId');
  /** The entries of the page on screen. The phone cards hold the same texts. */
  table = () => this.page.getByTestId('catalog-table');
  noMatch = () => this.page.getByTestId('catalog-state-no-match');
  empty = () => this.page.getByTestId('catalog-empty');

  async goto() {
    await this.page.goto(this.url);
    // What is typed before React has the field is lost.
    await waitForAppReady(this.page, 'catalog-search');
  }

  rowsLocator() {
    return this.page.locator('[data-testid^="catalog-table-row-"]').locator('visible=true');
  }
}
