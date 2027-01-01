import { randomUUID } from 'node:crypto';
import { test, expect } from '../fixtures';
import { skipOnboardingTour } from '../helpers/onboardingTour';
import { clearRefreshState } from '../test-helpers';
import { TEMPLATE_AGENT_ID, hashParams, pinTemplateOrg, sql } from '../helpers/devicesListPreview';
import { DevicesPage } from '../pages/DevicesPage';
import { DeviceGroupsCardPage } from '../pages/DeviceGroupsCardPage';

// The device record's Device groups card (#14588): a device whose reviewed group proposes it says so
// on the Details tab, and the group's name opens the group's review list at that state.

const deviceId = randomUUID();
const groupId = randomUUID();
const hostname = `e2e-record-groups-${deviceId.slice(0, 8)}`;

function seed(): void {
  sql(`
    INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    SELECT '${deviceId}', org_id, site_id, '${hostname}', '${hostname}', 'linux', 'test', 'amd64', '0.117.0', 'offline'
    FROM devices WHERE agent_id = '${TEMPLATE_AGENT_ID}';
    INSERT INTO device_groups (id, org_id, name, type, filter_conditions, filter_fields_used, evaluated_revision, evaluated_at)
    SELECT '${groupId}', org_id, '${hostname}', 'dynamic',
      '{"operator":"AND","conditions":[{"field":"hostname","operator":"equals","value":"${hostname}"}]}'::jsonb,
      '{hostname}', 1, now()
    FROM devices WHERE id = '${deviceId}';
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    SELECT id, '${groupId}', org_id, 'dynamic_rule' FROM devices WHERE id = '${deviceId}';
  `);
}

function cleanup(): void {
  sql(`
    DELETE FROM device_group_memberships WHERE group_id = '${groupId}';
    DELETE FROM device_groups WHERE id = '${groupId}';
    DELETE FROM devices WHERE id = '${deviceId}';
  `);
}

test.beforeEach(({ authedPage }) => skipOnboardingTour(authedPage));

test.describe('Device groups on the device record', () => {
  test.beforeAll(seed);
  test.afterAll(cleanup);
  test.beforeEach(clearRefreshState);
  test.beforeEach(async ({ authedPage: page }) => {
    await pinTemplateOrg(page);
  });

  test('a proposal links to the device in the group\'s review list', async ({ authedPage: page }) => {
    const card = new DeviceGroupsCardPage(page);
    await card.goto(deviceId);
    await expect(card.row(groupId)).toBeVisible({ timeout: 15_000 });
    await expect(card.state(groupId)).toBeVisible();

    await card.link(groupId).click();
    await expect.poll(() => hashParams(page).get('admission')).toBe('proposed');
    await expect(page.getByTestId('admission-filter-proposed')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await expect(new DevicesPage(page).listRow(deviceId)).toBeVisible();
  });
});
