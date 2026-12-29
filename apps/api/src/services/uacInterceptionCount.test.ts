import { beforeEach, describe, expect, it, vi } from 'vitest';

const { load, prime, candidates } = vi.hoisted(() => ({ load: vi.fn(), prime: vi.fn(), candidates: vi.fn() }));
vi.mock('../db', () => ({ db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) } }));
vi.mock('./devicePolicySetBatch', () => ({ POLICY_SET_BATCH_SIZE: 500, loadDevicePolicySets: load }));
vi.mock('./executionGatedAssignments', () => ({ primeExecutionGroups: prime, executionCandidatesWithLink: candidates }));

import { countUacInterception } from './uacInterceptionCount';

// The rule itself is compared with the agent's resolver in uacInterceptionCount.integration.test.ts.
describe('countUacInterception', () => {
  beforeEach(() => vi.clearAllMocks());

  it('judges the device groups once for each batch, not once for each device', async () => {
    load.mockImplementation(async (ids: string[]) => new Map(ids.map((deviceId) => [deviceId, { deviceId }])));
    candidates.mockResolvedValue([]);
    const devices = Array.from({ length: 1_200 }, (_, i) => ({ id: `d${i}`, osType: 'windows' }));
    expect(await countUacInterception('org', devices)).toEqual({ windowsDevices: 1_200, enabledDevices: 0 });
    expect(prime.mock.calls.map(([sets]) => sets.length)).toEqual([500, 500, 200]);
    expect(candidates).toHaveBeenCalledTimes(1_200);
    // Before the first device of its batch is asked: a set that is not judged yet reads on its own.
    expect(prime.mock.invocationCallOrder[0]!).toBeLessThan(candidates.mock.invocationCallOrder[0]!);
    expect(prime.mock.invocationCallOrder[2]!).toBeLessThan(candidates.mock.invocationCallOrder[1_000]!);
  });
});
