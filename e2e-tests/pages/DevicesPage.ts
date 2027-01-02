import type { Page } from '@playwright/test';
import { BasePage } from './BasePage';
import { waitForAppReady } from './hydration';

/** Page Object for the Devices list: its rows, filters and bulk bar, and hand-entered (manual) assets. */
export class DevicesPage extends BasePage {
  url = '/devices';

  heading = () => this.page.getByTestId('devices-heading');
  addAssetMenuTrigger = () => this.page.getByTestId('devices-page-add-menu-trigger');
  addManualAssetMenuItem = () => this.page.getByTestId('devices-page-add-menu-add-manual-asset');
  manualSegment = () => this.page.getByTestId('device-class-segment-manual');

  manualAssetModal = () => this.page.getByTestId('manual-asset-modal');
  nameInput = () => this.page.getByTestId('manual-asset-name');
  orgSelect = () => this.page.getByTestId('manual-asset-org');
  siteSelect = () => this.page.getByTestId('manual-asset-site');
  submitButton = () => this.page.getByTestId('manual-asset-submit');

  agentSegment = () => this.page.getByTestId('device-class-segment-agent');
  moveSiteCurrent = () => this.page.getByTestId('change-site-bulk-current');
  moveSiteSelect = () => this.page.getByTestId('change-site-bulk-select');
  moveSiteSubmit = () => this.page.getByTestId('change-site-submit');

  // The list (testId `devices-list-v2`; shared core in components/shared/list).
  listTable = () => this.page.getByTestId('devices-list-v2-table');
  listRows = () => this.page.locator('[data-testid^="devices-list-v2-table-row-"]');
  listSearch = () => this.page.getByTestId('device-filter-search');
  listOfflineChip = () => this.page.getByTestId('quick-add-offline');
  listSort = (column: string) => this.page.getByTestId(`devices-list-v2-table-sort-${column}`);
  listPagerNext = () => this.page.getByTestId('devices-list-v2-pager-next');
  listPagerSize = () => this.page.getByTestId('devices-list-v2-pager-size');
  listPagerRange = () => this.page.getByTestId('devices-list-v2-pager-range');
  listSelectPage = () => this.page.getByTestId('devices-list-v2-table-select-page');
  listSelectAllMatching = () => this.page.getByTestId('devices-list-v2-select-all-matching');
  listBulkBar = () => this.page.getByTestId('devices-list-v2-bulk');
  listBulkCount = () => this.page.getByTestId('devices-list-v2-bulk-count');
  listBulkMore = () => this.page.getByTestId('devices-list-v2-bulk-more');
  listBulkAction = (id: string) => this.page.getByTestId(`devices-list-v2-bulk-action-${id}`);

  /**
   * A bulk action's control, opening the "More" menu first when the bar keeps it there (the bar
   * shows the first three actions inline). The menu is portalled to <body>, so the locator is page-wide.
   */
  async listBulkActionControl(id: string) {
    const action = this.listBulkAction(id);
    if (!(await action.isVisible())) await this.listBulkMore().click();
    await action.waitFor();
    return action;
  }

  /** Why a bulk action is disabled: its `title` when inline, the description under its label in the menu. */
  async listBulkActionReason(id: string): Promise<string> {
    const action = await this.listBulkActionControl(id);
    return (await action.getAttribute('title')) ?? (await action.textContent()) ?? '';
  }

  /** One row of an agent device, by device id, and its tick box. */
  listRow = (id: string) => this.page.getByTestId(`devices-list-v2-table-row-agent:${id}`);
  listRowSelect = (id: string) => this.page.getByTestId(`devices-list-v2-table-select-agent:${id}`);

  // A hand-entered asset has the row id `manual:<asset id>`. The phone cards have the same buttons
  // under the same ids, so they are looked up in the row of the table.
  manualRow = (id: string) => this.page.getByTestId(`devices-list-v2-table-row-manual:${id}`);
  /** The name of the asset opens its edit dialog. */
  manualOpen = (id: string) => this.manualRow(id).getByTestId(`device-${id}-open-manual`);
  manualMenu = (id: string) => this.manualRow(id).getByTestId(`devices-list-v2-menu-manual:${id}`);
  manualDeleteAction = (id: string) => this.page.getByTestId(`devices-list-v2-action-delete-manual-manual:${id}`);

  /** Total parsed from the pager range ("{from}–{to} of {total}"); throws when the pager shows no range. */
  async listTotal(): Promise<number> {
    const text = (await this.listPagerRange().textContent()) ?? '';
    const m = /of\s+(\d[\d,.\s]*\d|\d)\s*$/.exec(text.trim());
    if (!m) throw new Error(`devices-list-v2-pager-range text not parseable: "${text}"`);
    return parseInt(m[1]!.replace(/[^\d]/g, ''), 10);
  }

  async goto() {
    await this.page.goto(this.url);
    await waitForAppReady(this.page, 'devices-heading');
  }

  /** Opens the add-manual-asset modal via the split Add menu. */
  async openAddManualAssetModal() {
    await this.addAssetMenuTrigger().click();
    await this.addManualAssetMenuItem().click();
    await this.manualAssetModal().waitFor();
  }

  /**
   * Fills Org (when the page isn't already scoped to one org) and Site (when
   * the org has more than one, so the spec's default-to-only-site path
   * doesn't already fill it) with the first available option — this spec
   * only cares that SOME valid org/site is chosen, not which one.
   */
  async fillOrgAndSiteIfNeeded() {
    const orgSelect = this.orgSelect();
    if ((await orgSelect.evaluate((el) => el.tagName)) === 'SELECT') {
      const options = await orgSelect.locator('option').all();
      if (options.length > 1) {
        const value = await options[1]!.getAttribute('value');
        if (value) await orgSelect.selectOption(value);
      }
    }
    const siteSelect = this.siteSelect();
    const currentSite = await siteSelect.inputValue();
    if (!currentSite) {
      const options = await siteSelect.locator('option').all();
      if (options.length > 1) {
        const value = await options[1]!.getAttribute('value');
        if (value) await siteSelect.selectOption(value);
      }
    }
  }

  /**
   * Submits the create form and returns the created manual asset's id,
   * captured from the `POST /devices/manual` response rather than scraped
   * from the DOM — the list has no name-based selector under the
   * data-testid-only convention.
   */
  async submitCreate(): Promise<string> {
    const [response] = await Promise.all([
      this.page.waitForResponse((r) => r.url().includes('/devices/manual') && r.request().method() === 'POST'),
      this.submitButton().click(),
    ]);
    const body = await response.json();
    return body.id as string;
  }

  async submitUpdate(id: string): Promise<void> {
    await Promise.all([
      this.page.waitForResponse((r) => r.url().includes(`/devices/manual/${id}`) && r.request().method() === 'PATCH'),
      this.submitButton().click(),
    ]);
  }

  /** Delete is in the menu of the row and asks first, by the name of the asset. Returns the status of the answer. */
  async deleteManualAsset(id: string): Promise<number> {
    await this.manualMenu(id).click();
    await this.manualDeleteAction(id).click();
    const [response] = await Promise.all([
      this.page.waitForResponse((r) => r.url().includes(`/devices/manual/${id}`) && r.request().method() === 'DELETE'),
      this.page.getByTestId('confirm-device-action').click(),
    ]);
    return response.status();
  }
}

export function devicesPage(page: Page): DevicesPage {
  return new DevicesPage(page);
}
