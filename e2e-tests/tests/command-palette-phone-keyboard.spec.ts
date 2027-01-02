/**
 * The search palette with a keyboard at 390 px: the list is higher than its
 * box there, so the arrow keys must bring the marked row into view, and long
 * rows must not push the palette sideways. jsdom has no layout, so this needs a
 * real browser. The answer of `GET /search` is a fixture.
 */
import { test, expect } from '../fixtures';
import { waitForHydration } from '../pages/hydration';

const DEVICES = Array.from({ length: 12 }, (_, i) => ({
  id: `00000000-0000-4000-8000-0000000000${String(i + 10)}`,
  type: 'devices',
  title: `phone-row-${i + 1}`,
  description: 'online',
  orgId: '00000000-0000-4000-8000-000000000001',
  orgName: 'An organization with a rather long name',
  match: { field: 'serialNumber', value: `ZZQQ-${'0123456789'.repeat(6)}` },
}));

test('the arrow keys keep the marked row in view at 390 px, and Enter opens it', async ({ authedPage: page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.route('**/search?*', (route) => route.fulfill({ json: { results: DEVICES } }));
  await page.goto('/');
  // The palette lives in the header: a shortcut pressed before React drives the header is lost.
  await waitForHydration(page, 'org-switcher-trigger');
  const search = page.getByRole('searchbox');
  // The palette listens a moment after that, in an effect: a shortcut pressed in between is lost, so press it again.
  await expect(async () => {
    if (!(await search.isVisible())) await page.keyboard.press('ControlOrMeta+k');
    await expect(search).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
  await search.fill('zzqq');
  const last = page.getByRole('button', { name: /phone-row-12/ });
  await expect(last).toBeAttached();
  await expect(last).not.toBeInViewport();

  for (let i = 1; i < DEVICES.length; i += 1) await page.keyboard.press('ArrowDown');
  await expect(last).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('button', { name: /phone-row-1\b/ })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('ArrowUp');
  await expect(last).toBeInViewport({ ratio: 1 });

  const dialog = page.getByRole('dialog');
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/devices/${DEVICES.at(-1)!.id}`));
});
