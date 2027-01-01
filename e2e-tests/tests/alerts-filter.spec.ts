import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import { clearRefreshState } from '../test-helpers';
import { AlertsPage } from '../pages/AlertsPage';
import { TEMPLATE_AGENT_ID, hashParams, pinTemplateOrg, sql } from '../helpers/devicesListPreview';
import { skipProductTour } from '../helpers/skipProductTour';

// Alerts on the shared filter bar (#14888): filter by a device group, reload, same rows. The filter lives in
// window.location.hash (`filters`). data-testid selectors only.
//
// The seed is a static group with the template device in it, one alert of that device and one of another.

const GROUP_ID = 'e2e14888-0000-4000-8000-000000000001';
const IN_GROUP = 'e2e14888-0000-4000-8000-000000000002';
const OUTSIDE = 'e2e14888-0000-4000-8000-000000000003';
const OTHER_AGENT_ID = 'e2e-windows-agent';

function cleanup(): void {
  sql(`
    DELETE FROM alerts WHERE id IN ('${IN_GROUP}', '${OUTSIDE}');
    DELETE FROM device_group_memberships WHERE group_id = '${GROUP_ID}';
    DELETE FROM device_groups WHERE id = '${GROUP_ID}';
  `);
}

function seed(): void {
  cleanup();
  const alert = (id: string, agentId: string, title: string) => `
    INSERT INTO alerts (id, org_id, device_id, severity, status, title, message, triggered_at)
    SELECT '${id}', org_id, id, 'high', 'active', '${title}', 'Synthetic alert for the filter spec.', NOW()
    FROM devices WHERE agent_id = '${agentId}';`;
  sql(`
    INSERT INTO device_groups (id, org_id, name, type)
    SELECT '${GROUP_ID}', org_id, 'E2E alerts filter group', 'static' FROM devices WHERE agent_id = '${TEMPLATE_AGENT_ID}';
    INSERT INTO device_group_memberships (device_id, group_id, org_id)
    SELECT id, '${GROUP_ID}', org_id FROM devices WHERE agent_id = '${TEMPLATE_AGENT_ID}';
    ${alert(IN_GROUP, TEMPLATE_AGENT_ID, 'E2E filter: device in the group')}
    ${alert(OUTSIDE, OTHER_AGENT_ID, 'E2E filter: device outside the group')}
  `);
}

const total = async (page: Page): Promise<number> => Number(await new AlertsPage(page).count().getAttribute('data-total'));

test.describe.configure({ mode: 'serial' });

test.describe('Alerts filter bar', () => {
  test.beforeAll(() => {
    seed();
  });
  test.afterAll(() => {
    cleanup();
  });
  test.beforeEach(clearRefreshState);
  test.beforeEach(async ({ authedPage: page }) => {
    await skipProductTour(page);
    await pinTemplateOrg(page);
  });

  test('a device group narrows the list, and a reload keeps the same rows', async ({ authedPage: page }) => {
    const alerts = new AlertsPage(page);
    await page.goto('/alerts');
    await expect(alerts.row(IN_GROUP)).toBeVisible({ timeout: 15_000 });
    await expect(alerts.row(OUTSIDE)).toBeVisible();

    await alerts.groupsButton().click();
    await alerts.applyGroup(GROUP_ID).click();
    await expect(alerts.filterChip('device.groupId')).toBeVisible();
    await expect(alerts.row(OUTSIDE)).toHaveCount(0);
    await expect(alerts.row(IN_GROUP)).toBeVisible();
    await expect(alerts.count()).toBeAttached();
    const filtered = await total(page);
    const link = hashParams(page).get('filters');
    expect(link).toBeTruthy();

    await page.reload();
    await expect(alerts.row(IN_GROUP)).toBeVisible({ timeout: 15_000 });
    await expect(alerts.row(OUTSIDE)).toHaveCount(0);
    await expect(alerts.filterChip('device.groupId')).toBeVisible();
    expect(await total(page)).toBe(filtered);
    expect(hashParams(page).get('filters')).toBe(link);
  });
});
