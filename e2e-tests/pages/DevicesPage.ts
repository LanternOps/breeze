import type { Page } from '@playwright/test';
import { BasePage } from './BasePage';
import { waitForAppReady } from './hydration';

/**
 * Page Object for the unified Devices list (#1322 network arm, #4622 manual
 * assets). Covers only the manual-asset add/edit/delete flow this wave's E2E
 * spec drives — the agent and network arms have no POM here yet.
 */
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

  editButton = (id: string) => this.page.getByTestId(`device-${id}-edit-manual`);
  deleteButton = (id: string) => this.page.getByTestId(`device-${id}-delete-manual`);
  confirmDeviceAction = () => this.page.getByTestId('confirm-device-action');

  agentSegment = () => this.page.getByTestId('device-class-segment-agent');
  statusChip = () => this.page.getByTestId('filter-chip-status');
  countLine = () => this.page.getByTestId('device-list-count');
  noMatches = () => this.page.getByTestId('device-list-no-matches');
  rowCell = (id: string) => this.page.locator(`[data-testid^="device-${id}-"]`).first();
  rowSelect = (id: string) => this.page.getByTestId(`device-${id}-select`);
  bulkActionsTrigger = () => this.page.getByTestId('bulk-actions-trigger');
  bulkActionsMenu = () => this.page.getByTestId('bulk-actions-menu');
  bulkMoveSite = () => this.page.getByTestId('devices-bulk-move-site');
  bulkMoveSiteDisabledReason = () => this.page.getByTestId('devices-bulk-move-site-disabled-reason');
  moveSiteCurrent = () => this.page.getByTestId('change-site-bulk-current');
  moveSiteSelect = () => this.page.getByTestId('change-site-bulk-select');
  moveSiteSubmit = () => this.page.getByTestId('change-site-submit');

  // The new list (the default since #13852 W3a4; testId `devices-list-v2`; shared core in components/shared/list).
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

  /** `{shown, total}` parsed from "{shown} of {total} device(s)". */
  async countParts(): Promise<{ shown: number; total: number }> {
    const text = (await this.countLine().textContent()) ?? '';
    const m = /(\d[\d,]*) of (\d[\d,]*) devices?/.exec(text);
    if (!m) throw new Error(`device-list-count text not parseable: "${text}"`);
    return { shown: parseInt(m[1]!.replace(/,/g, ''), 10), total: parseInt(m[2]!.replace(/,/g, ''), 10) };
  }

  /** One row of the new list, by device id. */
  listRow = (id: string) => this.page.getByTestId(`devices-list-v2-table-row-agent:${id}`);

  /** Total parsed from the pager range ("{from}–{to} of {total}"); throws when the pager shows no range. */
  async listTotal(): Promise<number> {
    const text = (await this.listPagerRange().textContent()) ?? '';
    const m = /of\s+(\d[\d,.\s]*\d|\d)\s*$/.exec(text.trim());
    if (!m) throw new Error(`devices-list-v2-pager-range text not parseable: "${text}"`);
    return parseInt(m[1]!.replace(/[^\d]/g, ''), 10);
  }

  // The old list stays reachable for one release at `#list=classic` (#13852 W3a4); W3b removes it.
  async gotoClassicAgents() {
    await this.page.goto('/devices#list=classic&deviceClass=agent');
    await waitForAppReady(this.page, 'devices-heading');
  }

  async gotoClassic() {
    await this.page.goto('/devices#list=classic');
    await waitForAppReady(this.page, 'devices-heading');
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

  async deleteAsset(id: string): Promise<void> {
    await this.deleteButton(id).click();
    await this.confirmDeviceAction().waitFor();
    await Promise.all([
      this.page.waitForResponse((r) => r.url().includes(`/devices/manual/${id}`) && r.request().method() === 'DELETE'),
      this.confirmDeviceAction().click(),
    ]);
  }
}

export function devicesPage(page: Page): DevicesPage {
  return new DevicesPage(page);
}
