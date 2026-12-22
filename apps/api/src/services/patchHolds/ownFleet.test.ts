import { beforeEach, describe, expect, it, vi } from 'vitest';

const dbMock = vi.hoisted(() => ({
  partnerId: 'partner-1' as string | null,
  execute: vi.fn(),
}));
vi.mock('../../db', () => ({
  db: {
    execute: dbMock.execute,
    select: () => ({ from: () => ({ where: () => ({ limit: async () => (dbMock.partnerId ? [{ partnerId: dbMock.partnerId }] : []) }) }) }),
  },
}));
vi.mock('../patchAlerts', () => ({ runWithSystemDbAccess: (fn: () => Promise<unknown>) => fn() }));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));
vi.mock('../userNotifications', () => ({ createNotification: vi.fn() }));
vi.mock('../usersWithPermission', () => ({ resolvePartnerUsersWithPermission: vi.fn().mockResolvedValue([]) }));
vi.mock('./events', () => ({ publishVersionHoldEvent: vi.fn() }));

import { captureException } from '../sentry';
import { createNotification } from '../userNotifications';
import { resolvePartnerUsersWithPermission } from '../usersWithPermission';
import type { StoredOutcome } from '../patchOutcomes/ingest';
import { publishVersionHoldEvent } from './events';
import { OWN_FLEET_HOLD, applyOwnFleetHold, decideOwnFleetHold, holdFromOwnFleetOutcomes, isOwnFleetTrigger } from './ownFleet';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2027-03-01T00:00:00.000Z');

function outcome(fields: Partial<StoredOutcome> = {}): StoredOutcome {
  return {
    id: 'o-1', kind: 'install', key: { provider: 'winget', packageId: 'Zoom.Zoom' }, outcome: 'missing', bound: true,
    fromVersion: '6.3.9', expectedVersion: '6.4.1', actedVersion: '6.4.1', toVersion: null, failureClass: null,
    commandId: 'cmd-1', patchJobId: null, patchId: null, interrupted: false, rebootPending: false, restore: null,
    reportedStatus: 'installed', ...fields,
  };
}

describe('isOwnFleetTrigger (#14133)', () => {
  it('only bound install rows with an acted version that are missing or failed by the version', () => {
    expect(isOwnFleetTrigger(outcome())).toBe(true);
    expect(isOwnFleetTrigger(outcome({ outcome: 'unchanged', failureClass: 'hash_mismatch' }))).toBe(true);
    expect(isOwnFleetTrigger(outcome({ outcome: 'unchanged', failureClass: 'disk_full' }))).toBe(false);
    expect(isOwnFleetTrigger(outcome({ outcome: 'unverified' }))).toBe(false);
    expect(isOwnFleetTrigger(outcome({ outcome: 'updated' }))).toBe(false);
    expect(isOwnFleetTrigger(outcome({ bound: false }))).toBe(false);
    expect(isOwnFleetTrigger(outcome({ actedVersion: null }))).toBe(false);
    for (const kind of ['verify', 'repair', 'restore'] as const) expect(isOwnFleetTrigger(outcome({ kind }))).toBe(false);
  });
});

describe('decideOwnFleetHold (#14133)', () => {
  const failure = outcome({ outcome: 'unchanged', failureClass: 'installer_failed' });

  it('one damaged device holds for 7 days, two or more for 30', () => {
    expect(decideOwnFleetHold(outcome(), { damaged: 1, failed: 0, attempted: 1 }, NOW)).toEqual({
      reasonCode: 'removes_app', expiresAt: new Date(NOW.getTime() + OWN_FLEET_HOLD.oneDeviceDays * DAY), damagedDevices: 1, failedDevices: 0,
    });
    expect(decideOwnFleetHold(outcome(), { damaged: 2, failed: 0, attempted: 2 }, NOW)?.expiresAt)
      .toEqual(new Date(NOW.getTime() + OWN_FLEET_HOLD.manyDevicesDays * DAY));
  });

  it('failures hold at 5 devices and half the attempts, not below either', () => {
    expect(decideOwnFleetHold(failure, { damaged: 0, failed: 4, attempted: 4 }, NOW)).toBeNull();
    expect(decideOwnFleetHold(failure, { damaged: 0, failed: 5, attempted: 12 }, NOW)).toBeNull();
    expect(decideOwnFleetHold(failure, { damaged: 0, failed: 5, attempted: 10 }, NOW)).toMatchObject({
      reasonCode: 'fails_to_install', expiresAt: new Date(NOW.getTime() + OWN_FLEET_HOLD.failureHoldDays * DAY), failedDevices: 5,
    });
  });

  it('removes_app wins when both apply', () => {
    const both = outcome({ failureClass: 'installer_failed' });
    expect(decideOwnFleetHold(both, { damaged: 1, failed: 6, attempted: 6 }, NOW)?.reasonCode).toBe('removes_app');
  });

  it('the trigger names the rule: a failure never re-raises removes_app from old damage', () => {
    expect(decideOwnFleetHold(failure, { damaged: 3, failed: 1, attempted: 4 }, NOW)).toBeNull();
  });
});

describe('holdFromOwnFleetOutcomes (#14133)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.partnerId = 'partner-1';
  });

  it('a failing evaluation is reported and never rejects', async () => {
    dbMock.execute.mockRejectedValue(new Error('db down'));
    await expect(holdFromOwnFleetOutcomes({ orgId: 'org-1', outcomes: [outcome()] })).resolves.toEqual([]);
    expect(captureException).toHaveBeenCalled();
  });

  it('nothing that does not trigger reaches the database', async () => {
    await holdFromOwnFleetOutcomes({ orgId: 'org-1', outcomes: [outcome({ outcome: 'updated' }), outcome({ actedVersion: '../../etc' })] });
    expect(dbMock.execute).not.toHaveBeenCalled();
  });

  it('an org with no partner evaluates nothing', async () => {
    dbMock.partnerId = null;
    expect(await holdFromOwnFleetOutcomes({ orgId: 'org-1', outcomes: [outcome()] })).toEqual([]);
    expect(dbMock.execute).not.toHaveBeenCalled();
  });
});

describe('applyOwnFleetHold notifications (#14133)', () => {
  const inserted = {
    id: 'hold-1', source: 'winget', package_id: 'Zoom.Zoom', version: '6.4.1', reason_code: 'removes_app',
    expires_at: '2027-03-08T00:00:00.000Z', damaged_devices: 1, failed_devices: 0,
  };
  const input = { partnerId: 'partner-1', key: { provider: 'winget' as const, packageId: 'Zoom.Zoom' }, version: '6.4.1', trigger: outcome(), now: NOW };

  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.execute.mockReset();
    // advisory lock, evidence counts, existing row, insert
    dbMock.execute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ damaged: 1, failed: 0, attempted: 1 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([inserted]);
  });

  it('a failure to resolve recipients is reported and the hold stands', async () => {
    vi.mocked(resolvePartnerUsersWithPermission).mockRejectedValueOnce(new Error('db down'));
    await expect(applyOwnFleetHold(input)).resolves.toBe('held');
    expect(publishVersionHoldEvent).toHaveBeenCalledWith('held', expect.objectContaining({ packageId: 'Zoom.Zoom', origin: 'auto' }));
    expect(captureException).toHaveBeenCalledWith(expect.any(Error), undefined, expect.objectContaining({ errorId: 'patch-own-fleet-hold-notify' }));
  });

  it('one recipient failing does not cost the others their notice', async () => {
    vi.mocked(resolvePartnerUsersWithPermission).mockResolvedValueOnce(['u1', 'u2']);
    vi.mocked(createNotification).mockRejectedValueOnce(new Error('bad row')).mockResolvedValueOnce('n-2');
    await expect(applyOwnFleetHold(input)).resolves.toBe('held');
    expect(createNotification).toHaveBeenCalledTimes(2);
    expect(createNotification).toHaveBeenLastCalledWith(expect.objectContaining({
      userId: 'u2', orgId: null, priority: 'high', dedupeKey: 'patch.version_held:partner-1:winget:zoom.zoom:6.4.1:2027-03-08T00:00:00.000Z',
    }));
    expect(captureException).toHaveBeenCalledTimes(1);
  });
});
