import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const holdRegistry = vi.hoisted(() => ({ calls: [] as Array<[string, unknown]> }));

vi.mock('./commandClaimEligibility', () => ({
  registerTypeHold: (type: string, hold: unknown) => {
    holdRegistry.calls.push([type, hold]);
  },
}));

vi.mock('./featureConfigResolver', () => ({
  checkDeviceMaintenanceWindow: vi.fn(),
  anyAutomationSuppressingWindowOpen: vi.fn(),
}));

// The batch answers with the one-device mock, device by device.
vi.mock('./maintenanceWindowBatch', () => ({
  checkDeviceMaintenanceWindows: vi.fn(async (ids: string[], now: Date) => {
    const { checkDeviceMaintenanceWindow: one } = await import('./featureConfigResolver');
    return new Map(await Promise.all(ids.map(async (id) => [id, await one(id, now)] as const)));
  }),
}));

import { anyAutomationSuppressingWindowOpen, checkDeviceMaintenanceWindow, type MaintenanceWindowStatus } from './featureConfigResolver';
import { checkDeviceMaintenanceWindows } from './maintenanceWindowBatch';
import { heldAutomaticUninstalls, softwareUninstallClaimHold } from './softwareUninstallClaimHold';

const DEVICE = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const POLICY = '33333333-3333-4333-8333-333333333333';
const RUN = '44444444-4444-4444-8444-444444444444';

const policyPayload = {
  name: 'Example App',
  version: '1.0',
  policyId: POLICY,
  complianceStatusId: '55555555-5555-4555-8555-555555555555',
  source: 'software_policy',
};

const row = (over: Partial<Parameters<typeof softwareUninstallClaimHold>[0]> = {}) => ({
  id: 'cmd-1',
  deviceId: DEVICE,
  type: 'software_uninstall',
  payload: policyPayload as unknown,
  createdBy: null as string | null,
  ...over,
});

const maintenance = (over: Partial<MaintenanceWindowStatus>): MaintenanceWindowStatus => ({
  active: true,
  suppressAlerts: false,
  suppressPatching: false,
  suppressAutomations: false,
  suppressScripts: false,
  rebootIfPending: false,
  windowEndsAt: null,
  ...over,
});

beforeEach(() => {
  vi.mocked(checkDeviceMaintenanceWindow).mockReset();
  vi.mocked(checkDeviceMaintenanceWindows).mockClear();
  vi.mocked(anyAutomationSuppressingWindowOpen).mockReset().mockResolvedValue(true);
});

describe('softwareUninstallClaimHold (#8959 W2, OD-4)', () => {
  it('registers itself as the software_uninstall claim-time hold at module load', () => {
    expect(holdRegistry.calls).toContainEqual(['software_uninstall', softwareUninstallClaimHold]);
  });

  it('is loaded at boot through a static import in commandResultHandlers', () => {
    // index.ts -> routes/agentWs -> services/commandResultHandlers is the boot
    // path every claim-serving process takes (as for patchJobFinalizer). A
    // dynamic import there would register the hold only after some result
    // arrived, and uninstalls would be delivered into windows until then.
    const source = readFileSync(join(__dirname, 'commandResultHandlers.ts'), 'utf8');
    expect(source).toMatch(/^import '\.\/softwareUninstallClaimHold';$/m);
  });

  it('holds an automatic policy uninstall in a suppressAutomations window', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue(maintenance({ suppressAutomations: true }));
    await expect(softwareUninstallClaimHold(row())).resolves.toBe(true);
    expect(checkDeviceMaintenanceWindow).toHaveBeenCalledWith(DEVICE);
  });

  it('does not hold outside a window', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue(
      maintenance({ active: false, suppressAutomations: true }),
    );
    await expect(softwareUninstallClaimHold(row())).resolves.toBe(false);
  });

  it('does not hold when the window only suppresses patching', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue(maintenance({ suppressPatching: true }));
    await expect(softwareUninstallClaimHold(row())).resolves.toBe(false);
  });

  it('does not hold a command with createdBy (a verified manual remediation)', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue(maintenance({ suppressAutomations: true }));
    await expect(softwareUninstallClaimHold(row({ createdBy: USER }))).resolves.toBe(false);
    expect(checkDeviceMaintenanceWindow).not.toHaveBeenCalled();
  });

  it('does not hold source software_inventory, with or without policyId', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue(maintenance({ suppressAutomations: true }));
    const run = { name: 'Example App', version: '1.0', source: 'software_inventory', removalRunId: RUN };
    await expect(softwareUninstallClaimHold(row({ payload: run, createdBy: USER }))).resolves.toBe(false);
    await expect(softwareUninstallClaimHold(row({ payload: run }))).resolves.toBe(false);
    await expect(
      softwareUninstallClaimHold(row({ payload: { ...run, policyId: POLICY }, createdBy: USER })),
    ).resolves.toBe(false);
    await expect(
      softwareUninstallClaimHold(row({ payload: { ...run, policyId: POLICY } })),
    ).resolves.toBe(false);
    expect(checkDeviceMaintenanceWindow).not.toHaveBeenCalled();
  });

  it('does not hold source device_software_tab', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue(maintenance({ suppressAutomations: true }));
    const tab = { name: 'Example App', source: 'device_software_tab' };
    await expect(softwareUninstallClaimHold(row({ payload: tab, createdBy: USER }))).resolves.toBe(false);
    await expect(softwareUninstallClaimHold(row({ payload: tab }))).resolves.toBe(false);
    expect(checkDeviceMaintenanceWindow).not.toHaveBeenCalled();
  });

  it('does not hold a row whose payload is missing or not an object', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue(maintenance({ suppressAutomations: true }));
    await expect(softwareUninstallClaimHold(row({ payload: null }))).resolves.toBe(false);
    await expect(softwareUninstallClaimHold(row({ payload: ['software_policy'] }))).resolves.toBe(false);
    expect(checkDeviceMaintenanceWindow).not.toHaveBeenCalled();
  });
});

describe('heldAutomaticUninstalls (#14841)', () => {
  const OTHER = '66666666-6666-4666-8666-666666666666';
  const endsAt = new Date('2026-12-22T14:00:00Z');

  it('answers with the claim-time hold for each command, and when its window ends', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockImplementation(async (deviceId) => (deviceId === DEVICE
      ? maintenance({ suppressAutomations: true, windowEndsAt: endsAt })
      : maintenance({ suppressPatching: true, windowEndsAt: endsAt })));
    const rows = [row(), row({ id: 'cmd-2' }), row({ id: 'cmd-3', deviceId: OTHER }), row({ id: 'cmd-4', createdBy: USER })];
    const held = await heldAutomaticUninstalls(rows);
    expect([...held]).toEqual([['cmd-1', { endsAt }], ['cmd-2', { endsAt }]]);
    // The same answer as the claim path, row by row.
    for (const r of rows) expect(await softwareUninstallClaimHold(r)).toBe(held.has(r.id));
  });

  it('reads all devices in one batch, each once, at one point in time', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue(maintenance({ suppressAutomations: true }));
    await heldAutomaticUninstalls([row(), row({ id: 'cmd-2' }), row({ id: 'cmd-3', deviceId: OTHER })]);
    expect(vi.mocked(checkDeviceMaintenanceWindows).mock.calls).toEqual([[[DEVICE, OTHER], expect.any(Date)]]);
  });

  it('with no such window open anywhere, asks of no device', async () => {
    vi.mocked(anyAutomationSuppressingWindowOpen).mockResolvedValue(false);
    expect((await heldAutomaticUninstalls([row()])).size).toBe(0);
    expect(checkDeviceMaintenanceWindow).not.toHaveBeenCalled();
  });

  it('a display leaves out the devices past its limit: they are not called held', async () => {
    vi.mocked(checkDeviceMaintenanceWindow).mockResolvedValue(maintenance({ suppressAutomations: true }));
    const rows = [row(), row({ id: 'cmd-2', deviceId: OTHER })];
    expect([...(await heldAutomaticUninstalls(rows, { maxDevices: 1 })).keys()]).toEqual(['cmd-1']);
    expect([...(await heldAutomaticUninstalls(rows)).keys()]).toEqual(['cmd-1', 'cmd-2']);
  });
});
