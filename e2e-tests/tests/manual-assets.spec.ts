import { test, expect } from '../fixtures';
import { clearRefreshState } from '../test-helpers';
import { skipOnboardingTour } from '../helpers/onboardingTour';
import { ManualAssetsPage } from '../pages/ManualAssetsPage';

// Manual asset entry (#4622 W04): a hand-entered, non-networked inventory row
// (spare laptop, desk phone, non-networked printer) — the third class of the
// unified Devices list alongside agent devices and discovered network assets.
// data-testid selectors only, per e2e-tests/README.md.
test.beforeEach(clearRefreshState);
test.beforeEach(({ authedPage }) => skipOnboardingTour(authedPage));

test.describe('Manual assets', () => {
  test('add a manual asset, see it under the Manual segment, edit it, delete it', async ({ authedPage }) => {
    const devices = new ManualAssetsPage(authedPage);
    const name = `E2E Manual Asset ${Date.now()}`;
    const updatedName = `${name} (edited)`;

    await devices.goto();

    await devices.openAddManualAssetModal();
    await devices.fillOrgAndSiteIfNeeded();
    await devices.nameInput().fill(name);
    const id = await devices.submitCreate();
    await expect(devices.manualAssetModal()).toBeHidden();

    // Manual segment now shows the new row.
    await devices.manualSegment().click();
    // By its name: the list comes in pages.
    await devices.listSearch().fill(name);
    await expect(devices.row(id)).toContainText(name);

    // Edit: change the name, save, confirm the PATCH round-trips.
    await devices.open(id).click();
    await devices.manualAssetModal().waitFor();
    await devices.nameInput().fill(updatedName);
    await devices.submitUpdate(id);
    await expect(devices.manualAssetModal()).toBeHidden();
    await expect(devices.row(id)).toContainText(updatedName);

    // Delete: confirm-gated, then the row is gone.
    expect(await devices.deleteRow(id)).toBeLessThan(300);
    await expect(devices.row(id)).toHaveCount(0);
  });
});
