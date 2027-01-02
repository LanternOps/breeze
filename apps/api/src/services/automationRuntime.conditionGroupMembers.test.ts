/**
 * A legacy `group` condition selects devices by their stored groups, read
 * through the shared member reader (`executionGroupMembers.ts`) in one call
 * for the organization's devices. The named group's own judgement is
 * `automationRuntimeConditionGroups.test.ts`; here it passes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectMock, storedGroupIdsForDevicesMock } = vi.hoisted(() => ({
  selectMock: vi.fn(),
  storedGroupIdsForDevicesMock: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { select: selectMock, transaction: vi.fn() },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
  withDbTransaction: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('./eventBus', () => ({ publishEvent: vi.fn() }));

vi.mock('./executionGroupMembers', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  storedGroupIdsForDevice: vi.fn(),
  storedGroupIdsForDevices: storedGroupIdsForDevicesMock,
}));

vi.mock('./automationRuntimeConditionGroups', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  checkLegacyConditionGroups: vi.fn(async () => ({ warnings: [], problems: [] })),
}));

import { resolveAutomationTargetsDetailed } from './automationRuntime';

const ORG = 'org-1';
const G = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const D1 = 'device-1';
const D2 = 'device-2';
const D3 = 'device-3';

function automation(operator: string) {
  return {
    orgId: ORG,
    partnerId: null,
    trigger: { type: 'manual' },
    conditions: [{ type: 'group', operator, value: G }],
  } as any;
}

const orgDevices = [D1, D2, D3].map((id) => ({ id, siteId: 'site-1', osType: 'windows', tags: [] }));

beforeEach(() => {
  vi.clearAllMocks();
  selectMock.mockReset();
  selectMock.mockReturnValue({ from: () => ({ where: async () => orgDevices }) });
  // D1 in G, D2 in another group only, D3 in no group (absent entry or empty array).
  storedGroupIdsForDevicesMock.mockResolvedValue(
    new Map<string, string[]>([[D1, [G, OTHER]], [D2, [OTHER]]]),
  );
});

describe('legacy group condition membership', () => {
  it('`is` keeps exactly the devices whose stored groups contain the group', async () => {
    const result = await resolveAutomationTargetsDetailed(automation('is'));

    expect(result.problems).toEqual([]);
    expect(result.deviceIds).toEqual([D1]);
    expect(storedGroupIdsForDevicesMock).toHaveBeenCalledTimes(1);
    expect(storedGroupIdsForDevicesMock).toHaveBeenCalledWith([D1, D2, D3]);
  });

  it('`is_not` keeps the complement, including a device in no group', async () => {
    const result = await resolveAutomationTargetsDetailed(automation('is_not'));

    expect(result.deviceIds).toEqual([D2, D3]);
    expect(storedGroupIdsForDevicesMock).toHaveBeenCalledTimes(1);
    expect(storedGroupIdsForDevicesMock).toHaveBeenCalledWith([D1, D2, D3]);
  });
});
