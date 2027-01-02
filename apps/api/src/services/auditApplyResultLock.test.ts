import { beforeEach, describe, expect, it, vi } from 'vitest';

const { selectMock, forMock } = vi.hoisted(() => ({ selectMock: vi.fn(), forMock: vi.fn(async () => []) }));
vi.mock('../db', () => ({ db: { select: selectMock } }));

import { lockDeviceForAuditApplyResult } from './auditApplyResultLock';

// What the lock prevents is tested on Postgres, with a real move, in commandResultFollowUps.integration.test.ts.
describe('lockDeviceForAuditApplyResult (#14401)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReturnValue({ from: () => ({ where: () => ({ for: forMock }) }) });
  });

  it('takes the key lock the insert of the collection takes, for an applied baseline', async () => {
    await lockDeviceForAuditApplyResult({ type: 'apply_audit_policy_baseline', deviceId: 'd' }, 'completed');
    expect(forMock.mock.calls).toEqual([['key share']]);
  });

  it.each([
    ['apply_audit_policy_baseline', 'failed'],
    ['collect_audit_policy', 'completed'],
    ['script', 'completed'],
  ])('asks the database nothing for a %s result that is %s', async (type, status) => {
    await lockDeviceForAuditApplyResult({ type, deviceId: 'd' }, status);
    expect(selectMock).not.toHaveBeenCalled();
  });
});
