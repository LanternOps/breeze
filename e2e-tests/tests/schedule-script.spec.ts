import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test as base, expect } from '../fixtures';
import { skipOnboardingTour } from '../helpers/onboardingTour';
import { clearRefreshState } from '../test-helpers';
import { TEMPLATE_AGENT_ID, pinTemplateOrg, sql, sqlValue, waitForDevicesList } from '../helpers/devicesListPreview';
import { DevicesPage } from '../pages/DevicesPage';
import { FlowEditorPage } from '../pages/FlowEditorPage';

// Schedule… in the run dialogs (feature #15666; scenario S8 in docs/agents/ui-coherence.md): it opens the
// flow editor with the script and its devices or group filled in, and sends nothing to a device.
// Requires a stack with Flows enabled (FLOWS_ENABLED).
//
// Each test has its own script, two offline devices and a group that holds both, and takes them and every
// flow of that script away again, also when it fails.

const EVERY_SUNDAY = '0 3 * * 0';
const PARAMETER = 'folder';

interface Seeded {
  /** In the name of the script, the devices and the group. */
  name: string;
  scriptId: string;
  /** In the order of their host names. */
  deviceIds: [string, string];
  groupId: string;
}

/** The part of a stored flow document that these tests read. */
interface FlowDocument {
  triggers: Array<{ kind: string; cron?: string }>;
  steps: Array<{ tool: string; input: Record<string, unknown> }>;
}

function seed(parameters: unknown[]): Seeded {
  const id = randomUUID().slice(0, 8);
  const data: Seeded = {
    name: `e2e-schedule-${id}`,
    scriptId: randomUUID(),
    deviceIds: [randomUUID(), randomUUID()],
    groupId: randomUUID(),
  };
  const { name, scriptId, deviceIds, groupId } = data;
  // The script is the oldest one, so a spec that takes the first script of the editor's list never takes this one.
  sql(`
    INSERT INTO devices (id, org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version, status)
    SELECT v.id, t.org_id, t.site_id, v.hostname, v.hostname, 'linux', 'test', 'amd64', '0.117.0', 'offline'
    FROM devices t CROSS JOIN (VALUES ('${deviceIds[0]}'::uuid, '${name}-1'), ('${deviceIds[1]}'::uuid, '${name}-2')) AS v(id, hostname)
    WHERE t.agent_id = '${TEMPLATE_AGENT_ID}';
    INSERT INTO device_groups (id, org_id, name, type)
    SELECT '${groupId}', org_id, '${name}', 'static' FROM devices WHERE id = '${deviceIds[0]}';
    INSERT INTO device_group_memberships (device_id, group_id, org_id)
    SELECT id, '${groupId}', org_id FROM devices WHERE id IN ('${deviceIds.join("', '")}');
    INSERT INTO scripts (id, org_id, partner_id, name, category, os_types, language, content, parameters, created_at, updated_at)
    SELECT '${scriptId}', o.id, o.partner_id, '${name}', 'E2E', ARRAY['linux'], 'bash', 'echo scheduled',
      '${JSON.stringify(parameters)}'::jsonb, '2020-01-01', '2020-01-01'
    FROM organizations o JOIN devices d ON d.org_id = o.id WHERE d.id = '${deviceIds[0]}';
  `);
  return data;
}

function cleanup({ scriptId, deviceIds, groupId }: Seeded): void {
  const devices = `('${deviceIds.join("', '")}')`;
  // The enabled flow first and by itself: it is gone also when a later statement fails.
  sql(`DELETE FROM flows WHERE definition::text LIKE '%${scriptId}%';`);
  // Besides the seeded rows: what a run would leave (a test that found one fails, and must still clean up), and
  // what the background jobs can write for any device: dynamic group memberships and posture snapshots.
  sql(`
    DELETE FROM device_commands WHERE device_id IN ${devices};
    DELETE FROM script_executions WHERE script_id = '${scriptId}' OR device_id IN ${devices};
    DELETE FROM script_execution_batches WHERE script_id = '${scriptId}';
    DELETE FROM scripts WHERE id = '${scriptId}';
    DELETE FROM group_membership_log WHERE device_id IN ${devices};
    DELETE FROM device_group_memberships WHERE device_id IN ${devices};
    DELETE FROM device_groups WHERE id = '${groupId}';
    DELETE FROM security_posture_snapshots WHERE device_id IN ${devices};
    DELETE FROM devices WHERE id IN ${devices};
  `);
}

const test = base.extend<{ parameters: unknown[]; seeded: Seeded; runs: string[] }>({
  parameters: [[], { option: true }],
  // A fixture and not a hook: it ends also after a test that failed or ran out of time.
  seeded: async ({ parameters, authedPage }, use) => {
    const data = seed(parameters);
    await use(data);
    // A save that is still on its way would store its flow after the cleanup.
    await authedPage.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
    cleanup(data);
  },
  /** Every request that would run a script now. */
  runs: async ({ authedPage }, use) => {
    const sent: string[] = [];
    authedPage.on('request', (req) => {
      if (req.method() === 'POST' && /\/scripts\/[^/]+\/execute(?:$|\?)/.test(req.url())) sent.push(req.url());
    });
    await use(sent);
  },
});

/** The definition of the flow as it is stored. */
function storedFlow(id: string): FlowDocument {
  return JSON.parse(sqlValue(`SELECT definition FROM flows WHERE id = '${id}';`)) as FlowDocument;
}

/** Nothing ran: no request of the page, and nothing that the server stored for the script. */
function expectNothingRan(runs: string[], { scriptId }: Seeded): void {
  expect(runs, 'requests to run the script now').toEqual([]);
  expect(sqlValue(`SELECT (SELECT count(*) FROM script_executions WHERE script_id = '${scriptId}')
    + (SELECT count(*) FROM device_commands WHERE payload::text LIKE '%${scriptId}%');`), 'stored runs of the script').toBe('0');
}

const scriptStep = (flow: FlowDocument) => flow.steps.find((step) => step.tool === 'run_script_on_targets')?.input;

/**
 * Lets the page finish its start-up work before the next full load: leaving it in the middle of its
 * /auth/refresh can drop the rotated cookie, and the next page is then the login page (#9476).
 */
async function settle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle', { timeout: 30_000 });
}

/** Ticks both devices of the test in the Devices list, whatever their status. */
async function tickDevices(page: Page, { name, deviceIds }: Seeded): Promise<DevicesPage> {
  const devices = new DevicesPage(page);
  await waitForDevicesList(page);
  await devices.listSearch().fill(name);
  await expect(devices.listRows()).toHaveCount(deviceIds.length);
  for (const id of deviceIds) await tickBox(page, id).check();
  await expect(devices.listBulkCount()).toContainText('2');
  return devices;
}

const tickBox = (page: Page, deviceId: string) => page.getByTestId(`devices-list-v2-table-select-agent:${deviceId}`);
const pickerRow = (page: Page, scriptId: string) => page.getByTestId(`script-picker-row-${scriptId}`);

/** Presses Schedule… beside the script in the run dialog and waits for the filled-in editor. */
async function scheduleFromPicker(page: Page, scriptId: string): Promise<FlowEditorPage> {
  await pickerRow(page, scriptId).waitFor();
  await settle(page);
  await page.getByTestId(`script-picker-schedule-${scriptId}`).click();
  return filledInEditor(page);
}

async function filledInEditor(page: Page): Promise<FlowEditorPage> {
  await page.waitForURL(/\/flows\/new#from=@[0-9a-f]{32}$/);
  const editor = new FlowEditorPage(page);
  await expect(editor.prefillNotice()).toBeVisible({ timeout: 20_000 });
  return editor;
}

/** Save and enable, with the approval in advance left as it is. Returns the id of the flow, whose page is then open. */
async function saveAndEnable(page: Page, editor: FlowEditorPage): Promise<string> {
  await editor.saveAndEnable();
  await expect(editor.enableDialog()).toBeVisible();
  // A flow from a run dialog asks for each run, unless the person ticks this.
  await expect(editor.preApprove('a0_run_script')).not.toBeChecked();
  await editor.enableConfirm().click();
  await expect(editor.detail()).toBeVisible({ timeout: 20_000 });
  await expect(editor.status()).toContainText(/enabled/i);
  const id = editor.currentFlowIdFromUrl();
  expect(id, 'the id of the flow in the address').toBeTruthy();
  return id!;
}

test.beforeEach(({ authedPage }) => skipOnboardingTour(authedPage));

test.describe('Schedule… in the run dialogs', () => {
  // Several full page loads in each test: more than the 30 s of the config allow for on a busy stack.
  test.describe.configure({ timeout: 90_000 });
  test.beforeEach(clearRefreshState);
  test.beforeEach(async ({ authedPage: page }) => {
    await pinTemplateOrg(page);
  });

  test('schedule a script weekly from the Devices list', async ({ authedPage: page, seeded, runs }) => {
    const devices = await tickDevices(page, seeded);
    await (await devices.listBulkActionControl('run-script')).click();

    const editor = await scheduleFromPicker(page, seeded.scriptId);
    await expect(editor.name()).toHaveValue(new RegExp(seeded.name));
    await expect(editor.actionField(0, 'script')).toHaveText(seeded.name);
    await editor.setCron(EVERY_SUNDAY);
    const flow = storedFlow(await saveAndEnable(page, editor));

    expect(flow.triggers).toEqual([expect.objectContaining({ kind: 'schedule', cron: EVERY_SUNDAY })]);
    expect(scriptStep(flow)).toMatchObject({
      scriptId: seeded.scriptId,
      target: { type: 'devices', deviceIds: expect.arrayContaining(seeded.deviceIds) },
    });
    expect((scriptStep(flow)?.target as { deviceIds: string[] }).deviceIds).toHaveLength(seeded.deviceIds.length);
    expectNothingRan(runs, seeded);
  });

  test('reload and Back keep the choice', async ({ authedPage: page, seeded, runs }) => {
    const questions: string[] = [];
    page.on('dialog', (dialog) => {
      questions.push(dialog.type());
      void dialog.accept();
    });
    const devices = await tickDevices(page, seeded);
    await (await devices.listBulkActionControl('run-script')).click();
    const editor = await scheduleFromPicker(page, seeded.scriptId);
    const flowName = await editor.name().inputValue();
    await editor.setCron(EVERY_SUNDAY);

    // Reload: the choice and the edit are there, and the page asked before it left the edit.
    await settle(page);
    await page.reload();
    await expect(editor.prefillNotice()).toBeVisible({ timeout: 20_000 });
    await expect(editor.cron()).toHaveValue(EVERY_SUNDAY);
    await expect(editor.name()).toHaveValue(flowName);
    await expect(editor.actionField(0, 'script')).toHaveText(seeded.name);
    expect(questions).toEqual(['beforeunload']);

    // Back: the same devices are ticked, and the run dialog is not open.
    await settle(page);
    await page.goBack();
    await expect(devices.listBulkCount()).toContainText('2', { timeout: 20_000 });
    for (const id of seeded.deviceIds) await expect(tickBox(page, id)).toBeChecked();
    await expect(devices.listSearch()).toHaveValue(seeded.name);
    await expect(pickerRow(page, seeded.scriptId)).toHaveCount(0);

    // Forward: the editor as it was left.
    await settle(page);
    await page.goForward();
    await expect(editor.prefillNotice()).toBeVisible({ timeout: 20_000 });
    await expect(editor.cron()).toHaveValue(EVERY_SUNDAY);

    // And with the same devices: what it saves now holds both.
    await editor.save();
    await page.waitForURL(/\/flows\/[0-9a-f-]{36}\/edit/);
    const target = scriptStep(storedFlow(editor.currentFlowIdFromUrl()!))?.target as { type: string; deviceIds: string[] };
    expect(target.type).toBe('devices');
    expect([...target.deviceIds].sort()).toEqual([...seeded.deviceIds].sort());
    expectNothingRan(runs, seeded);
  });

  test('a schedule from Device groups holds the group, not its devices', async ({ authedPage: page, seeded, runs }) => {
    await page.goto('/devices/groups');
    // The box has no test id of its own; it is the only one of the group's card.
    await page.getByTestId(`device-group-${seeded.groupId}`).locator('input[type="checkbox"]').check();
    await page.getByTestId('groups-run-script').click();

    const editor = await scheduleFromPicker(page, seeded.scriptId);
    await expect(page.getByTestId(`group-checkbox-${seeded.groupId}`)).toBeChecked();
    await editor.setCron(EVERY_SUNDAY);
    const flow = storedFlow(await saveAndEnable(page, editor));

    expect(scriptStep(flow)).toMatchObject({
      scriptId: seeded.scriptId,
      target: { type: 'groups', groupIds: [seeded.groupId] },
    });
    for (const id of seeded.deviceIds) expect(JSON.stringify(flow)).not.toContain(id);
    expectNothingRan(runs, seeded);
  });

  test.describe('a script with a parameter', () => {
    test.use({ parameters: [[{ name: PARAMETER, type: 'string', required: true }], { scope: 'test' }] });

    test('a schedule from the Scripts page holds the value of the parameter', async ({ authedPage: page, seeded, runs }) => {
      const value = '/var/tmp/e2e';
      await page.goto('/scripts');
      await page.getByTestId('script-search').fill(seeded.name);
      await page.getByTestId('script-table').getByTestId(`script-inline-run-${seeded.scriptId}`).click();

      // The group and not a device: the dialog lists only online devices at first.
      await page.getByTestId('run-target-mode-groups').click();
      await page.getByTestId(`group-checkbox-${seeded.groupId}`).check();
      // The fields of the parameters have no test id of their own; this script has one.
      await page.getByTestId('script-parameters').locator('input').fill(value);
      await settle(page);
      await page.getByTestId('script-run-schedule').click();

      const editor = await filledInEditor(page);
      await expect(editor.actionField(0, 'parameters').locator('input').first()).toHaveValue(value);
      await editor.setCron(EVERY_SUNDAY);
      const flow = storedFlow(await saveAndEnable(page, editor));

      expect(scriptStep(flow)).toMatchObject({
        scriptId: seeded.scriptId,
        parameters: { [PARAMETER]: value },
        target: { type: 'groups', groupIds: [seeded.groupId] },
      });
      expectNothingRan(runs, seeded);
    });
  });
});
