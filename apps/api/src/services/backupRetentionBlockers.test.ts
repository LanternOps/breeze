import { beforeEach, describe, expect, it, vi } from 'vitest';

const { policyHeldMock, keptMock } = vi.hoisted(() => ({
  policyHeldMock: vi.fn(),
  keptMock: vi.fn(),
}));

vi.mock('../db', () => ({
  withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('./erasureBackupLegalHold', () => ({
  findPolicyBackupLegalHeldDeviceIds: (...args: unknown[]) => policyHeldMock(...args),
}));
vi.mock('../jobs/backupRetention', () => ({
  snapshotsKeptPastExpiry: (...args: unknown[]) => keptMock(...args),
}));

import { resolveRetentionBlockers } from './backupRetentionBlockers';

const ORG_ID = '11111111-1111-4111-8111-111111111111';

describe('resolveRetentionBlockers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    policyHeldMock.mockResolvedValue(new Set(['device-held']));
    keptMock.mockResolvedValue(new Set(['snap-kept']));
  });

  it('resolves the policy holds and the kept restore points by default', async () => {
    const blockers = await resolveRetentionBlockers(ORG_ID, ['device-held', 'device-held', 'device-1']);
    expect(blockers).toEqual({
      policyHeldDeviceIds: new Set(['device-held']),
      keptRestorePointIds: new Set(['snap-kept']),
    });
    expect(policyHeldMock).toHaveBeenCalledWith(ORG_ID, ['device-held', 'device-1']);
    expect(keptMock).toHaveBeenCalledWith(ORG_ID, ['device-held', 'device-1'], undefined);
  });

  it('skips the kept restore point read when the caller does not need it', async () => {
    const blockers = await resolveRetentionBlockers(ORG_ID, ['device-held'], { keptRestorePoints: false });
    expect(blockers).toEqual({
      policyHeldDeviceIds: new Set(['device-held']),
      keptRestorePointIds: new Set(),
    });
    expect(policyHeldMock).toHaveBeenCalledTimes(1);
    expect(keptMock).not.toHaveBeenCalled();
  });

  it('answers null when a read fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    policyHeldMock.mockRejectedValueOnce(new Error('boom'));
    await expect(resolveRetentionBlockers(ORG_ID, ['device-1'], { keptRestorePoints: false })).resolves.toBeNull();
    consoleError.mockRestore();
  });
});
