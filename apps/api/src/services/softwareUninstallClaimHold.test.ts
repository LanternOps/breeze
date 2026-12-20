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
}));

import { checkDeviceMaintenanceWindow, type MaintenanceWindowStatus } from './featureConfigResolver';
import { softwareUninstallClaimHold } from './softwareUninstallClaimHold';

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
