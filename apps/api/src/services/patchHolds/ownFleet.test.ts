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
vi.mock('../patchCompliance/marks', () => ({ schedulePatchComplianceMarks: vi.fn() }));

import { captureException } from '../sentry';
import { createNotification } from '../userNotifications';
import { resolvePartnerUsersWithPermission } from '../usersWithPermission';
import { schedulePatchComplianceMarks } from '../patchCompliance/marks';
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

const counts = (damaged: number, failed: number, attempted: number, damagedOrgs = damaged ? ['org-1'] : [], failedOrgs = failed ? ['org-1'] : []) =>
  ({ damaged, failed, attempted, damagedOrgs, failedOrgs });

describe('decideOwnFleetHold (#14133)', () => {
  const failure = outcome({ outcome: 'unchanged', failureClass: 'installer_failed' });

  it('one damaged device holds for 7 days, two or more for 30', () => {
    expect(decideOwnFleetHold(outcome(), 'org-1', counts(1, 0, 1), NOW)).toEqual({
      reasonCode: 'removes_app', expiresAt: new Date(NOW.getTime() + OWN_FLEET_HOLD.oneDeviceDays * DAY), damagedDevices: 1, failedDevices: 0, limitedToOrgId: 'org-1', movedDevice: false,
    });
    expect(decideOwnFleetHold(outcome(), 'org-1', counts(2, 0, 2), NOW)?.expiresAt)
      .toEqual(new Date(NOW.getTime() + OWN_FLEET_HOLD.manyDevicesDays * DAY));
  });

  it('failures hold at 5 devices and half the attempts, not below either', () => {
    expect(decideOwnFleetHold(failure, 'org-1', counts(0, 4, 4), NOW)).toBeNull();
    expect(decideOwnFleetHold(failure, 'org-1', counts(0, 5, 12), NOW)).toBeNull();
    expect(decideOwnFleetHold(failure, 'org-1', counts(0, 5, 10), NOW)).toMatchObject({
      reasonCode: 'fails_to_install', expiresAt: new Date(NOW.getTime() + OWN_FLEET_HOLD.failureHoldDays * DAY), failedDevices: 5,
    });
  });

  it('applies to one org while its devices are the only evidence, however many, and to all from the second org on', () => {
    expect(decideOwnFleetHold(outcome(), 'org-1', counts(9, 0, 9), NOW)?.limitedToOrgId).toBe('org-1');
    expect(decideOwnFleetHold(outcome(), 'org-1', counts(2, 0, 2, ['org-1', 'org-2']), NOW)?.limitedToOrgId).toBeNull();
    // One device that moved is not two reports: it speaks for the org it is in.
    expect(decideOwnFleetHold(outcome(), 'org-2', counts(1, 0, 1, ['org-1', 'org-2']), NOW)).toMatchObject({ limitedToOrgId: 'org-2', movedDevice: true });
    // Each rule looks at its own evidence.
    expect(decideOwnFleetHold(failure, 'org-1', counts(1, 6, 6, ['org-2'], ['org-1']), NOW)?.limitedToOrgId).toBe('org-1');
    expect(decideOwnFleetHold(failure, 'org-1', counts(0, 6, 6, [], ['org-1', 'org-2']), NOW)?.limitedToOrgId).toBeNull();
  });

  it('removes_app wins when both apply', () => {
    const both = outcome({ failureClass: 'installer_failed' });
    expect(decideOwnFleetHold(both, 'org-1', counts(1, 6, 6), NOW)?.reasonCode).toBe('removes_app');
  });

  it('the trigger names the rule: a failure never re-raises removes_app from old damage', () => {
    expect(decideOwnFleetHold(failure, 'org-1', counts(3, 1, 4), NOW)).toBeNull();
  });
});

describe('holdFromOwnFleetOutcomes (#14133)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.partnerId = 'partner-1';
  });

  it('a failing evaluation is reported and never rejects', async () => {
    dbMock.execute.mockRejectedValue(new Error('db down'));
    await expect(holdFromOwnFleetOutcomes({ orgId: 'org-1', deviceId: 'device-1', outcomes: [outcome()] })).resolves.toEqual([]);
    expect(captureException).toHaveBeenCalled();
  });

  it('nothing that does not trigger reaches the database', async () => {
    await holdFromOwnFleetOutcomes({ orgId: 'org-1', deviceId: 'device-1', outcomes: [outcome({ outcome: 'updated' }), outcome({ actedVersion: '../../etc' })] });
    expect(dbMock.execute).not.toHaveBeenCalled();
  });

  it('past the daily limit of a rule, the reports of that rule alone are not evaluated', async () => {
    const over = OWN_FLEET_HOLD.maxVersionsPerDevicePerDay + 1;
    const failure = outcome({ key: { provider: 'winget', packageId: 'Foo.Bar' }, outcome: 'unchanged', failureClass: 'download_failed' });
    const evaluate = (missing: number, failed: number) => {
      dbMock.execute.mockReset().mockResolvedValueOnce([{ missing: String(missing), failed: String(failed) }]).mockResolvedValue([]);
      return holdFromOwnFleetOutcomes({ orgId: 'org-1', deviceId: 'device-1', outcomes: [outcome(), failure] });
    };
    expect(await evaluate(over, over)).toEqual([]);
    expect(await evaluate(1, over)).toHaveLength(1);
    expect(await evaluate(over, 1)).toHaveLength(1);
    expect(await evaluate(over - 1, over - 1)).toHaveLength(2);
  });

  it('an org with no partner evaluates nothing', async () => {
    dbMock.partnerId = null;
    dbMock.execute.mockResolvedValueOnce([{ missing: '1', failed: '0' }]);
    expect(await holdFromOwnFleetOutcomes({ orgId: 'org-1', deviceId: 'device-1', outcomes: [outcome()] })).toEqual([]);
    expect(dbMock.execute).toHaveBeenCalledTimes(1);
  });
});

describe('applyOwnFleetHold notifications (#14133)', () => {
  const inserted = {
    id: 'hold-1', source: 'winget', package_id: 'Zoom.Zoom', version: '6.4.1', reason_code: 'removes_app',
    expires_at: '2027-03-08T00:00:00.000Z', damaged_devices: 1, failed_devices: 0, limited_to_org_id: null as string | null,
  };
  const input = { partnerId: 'partner-1', orgId: 'org-1', key: { provider: 'winget' as const, packageId: 'Zoom.Zoom' }, version: '6.4.1', trigger: outcome(), now: NOW };

  beforeEach(() => {
    vi.clearAllMocks();
    dbMock.execute.mockReset();
    // advisory lock, evidence counts, existing row, insert
    dbMock.execute
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ damaged: 1, failed: 0, attempted: 1, damaged_orgs: ['org-1'], failed_orgs: null }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([inserted]);
  });

  it('a failure to resolve recipients is reported and the hold stands', async () => {
    vi.mocked(resolvePartnerUsersWithPermission).mockRejectedValueOnce(new Error('db down'));
    await expect(applyOwnFleetHold(input)).resolves.toBe('held');
    expect(publishVersionHoldEvent).toHaveBeenCalledWith('held', expect.objectContaining({ packageId: 'Zoom.Zoom', origin: 'auto' }));
    expect(schedulePatchComplianceMarks).toHaveBeenCalledWith({ kind: 'version-hold', partnerId: 'partner-1', key: input.key });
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
