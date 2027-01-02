import { test, expect } from '../fixtures';
import { skipOnboardingTour } from '../helpers/onboardingTour';
import { PLATFORM_ADMIN_HOOK_MS, claimPlatformAdmin } from '../helpers/platformAdmin';
import { clearRefreshState } from '../test-helpers';
import { ThirdPartyCatalogPage } from '../pages/ThirdPartyCatalogPage';

/**
 * The catalog is for platform admins only, and the seeded admin is none: the spec makes it one and puts it back.
 * One worker for the file, so that it claims the flag once.
 */
test.describe.configure({ mode: 'serial', timeout: 120_000 });
test.beforeEach(clearRefreshState);
test.beforeEach(({ authedPage }) => skipOnboardingTour(authedPage));

test.describe('Third-Party Package Catalog', () => {
  let releasePlatformAdmin: (() => void) | undefined;
  // The login of the worker comes first, so that the flag is not held for it.
  test.beforeAll(async ({ workerStorageState: _ }) => {
    test.setTimeout(PLATFORM_ADMIN_HOOK_MS);
    releasePlatformAdmin = await claimPlatformAdmin();
  });
  test.afterAll(() => releasePlatformAdmin?.());

  test('loads with seeded entries visible', async ({ authedPage }) => {
    const catalog = new ThirdPartyCatalogPage(authedPage);
    await catalog.goto();

    await expect(catalog.rowsLocator().first()).toBeVisible();
    await expect(catalog.total()).toContainText(/[1-9]/);
    // The list comes in pages, so an entry is looked up by its name.
    for (const packageId of ['Mozilla.Firefox', 'Google.Chrome']) {
      await catalog.search().fill(packageId);
      await expect(catalog.table().getByText(packageId, { exact: true })).toBeVisible();
    }
  });

  test('search filters the table by name or vendor', async ({ authedPage }) => {
    const catalog = new ThirdPartyCatalogPage(authedPage);
    await catalog.goto();

    await catalog.search().fill('firefox');

    // The ESR edition matches too, so the package id is looked up whole.
    await expect(catalog.table().getByText('Mozilla.Firefox', { exact: true })).toBeVisible();
    await expect(catalog.table().getByText('Google.Chrome', { exact: true })).toBeHidden();
  });

  test('opens the editor when "Add package" is clicked', async ({ authedPage }) => {
    const catalog = new ThirdPartyCatalogPage(authedPage);
    await catalog.goto();

    await catalog.addButton().click();
    await expect(catalog.editor()).toBeVisible();
    // A new entry: its package id is empty and can be typed.
    await expect(catalog.editorPackageId()).toHaveValue('');
    await expect(catalog.editorPackageId()).toBeEditable();
  });
});
