import { afterEach, describe, expect, it, vi } from 'vitest';
import { backupSeedProtocolColumnWrite } from './backupHelperProtocols';
import { CommandDeliveryDeferredError } from './commandDeliveryRefusal';
import { checkSeedDelivery, laterBackupPartsEnabledForOrg, progressiveSeedingEnabledForOrg } from './backupProgressiveSeedingFlag';

const { read, updateJob, updateSeries } = vi.hoisted(() => ({
  read: vi.fn(), updateJob: vi.fn(), updateSeries: vi.fn(),
}));

vi.mock('../db', () => ({
  withSystemDbAccessContextIsolated: (fn: () => Promise<unknown>) => fn(),
  db: {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ limit: read }) }) }) }),
    update: () => ({
      set: (value: Record<string, unknown>) => ({
        where: () => 'status' in value || 'seedOrdinal' in value ? { returning: () => updateJob(value) } : updateSeries(value),
      }),
    }),
  },
}));

const orgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const deviceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const jobId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const seriesId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('progressive seed rollout', () => {
  it.each([undefined, '', 'off', 'true', 'unknown', 'canary'])('defaults closed for %p without an allowlist', (flag) => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_ORG_IDS', undefined);
    expect(progressiveSeedingEnabledForOrg(orgId)).toBe(false);
  });

  it('matches only listed organization UUIDs in canary mode', () => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', ' Canary ');
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_ORG_IDS', 'bad, ' + orgId.toUpperCase());
    expect(progressiveSeedingEnabledForOrg(orgId)).toBe(true);
    expect(progressiveSeedingEnabledForOrg(deviceId)).toBe(false);
    expect(progressiveSeedingEnabledForOrg('bad')).toBe(false);
  });

  it.each([null, undefined])('defers an unknown capability (reported %p) without cancelling or holding', async reported => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
    read.mockResolvedValue([{ orgId, capability: reported === null ? 1 : null }]);
    updateJob.mockResolvedValue([{ seriesId }]);
    await expect(checkSeedDelivery(jobId, deviceId, reported)).rejects.toBeInstanceOf(CommandDeliveryDeferredError);
    expect(updateJob).not.toHaveBeenCalled();
    expect(updateSeries).not.toHaveBeenCalled();
  });

  it('accepts a version one beat over a stored downgrade', async () => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
    read.mockResolvedValue([{ orgId, capability: 0 }]);
    expect(await checkSeedDelivery(jobId, deviceId, 1)).toBeNull();
    expect(updateJob).not.toHaveBeenCalled();
  });

  it.each([undefined, 0, 3])('cancels on a downgrade beat %p even if the stored report is 1', async (reported) => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
    read.mockResolvedValue([{ orgId, capability: 1 }]);
    updateJob.mockResolvedValue([{ seriesId }]);
    const beat = backupSeedProtocolColumnWrite(reported);
    expect(await checkSeedDelivery(jobId, deviceId, beat)).toBe('helper_downgraded');
    expect(updateJob).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled', errorLog: 'helper_downgraded' }));
    expect(updateSeries).toHaveBeenCalledWith(expect.objectContaining({ hold: 'helper_downgraded' }));
  });

  it('rechecks the rollout and pauses a previously stamped series', async () => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'off');
    read.mockResolvedValue([{ orgId, capability: 1 }]);
    updateJob.mockResolvedValue([{ seriesId }]);
    expect(await checkSeedDelivery(jobId, deviceId)).toBe('seeding_disabled');
    expect(updateSeries).toHaveBeenCalledWith(expect.objectContaining({ hold: 'paused', holdReason: 'seeding_disabled' }));
  });

  it('refuses a missing or foreign job without touching any state', async () => {
    read.mockResolvedValue([]);
    expect(await checkSeedDelivery(jobId, deviceId, 1)).toBe('seed_job_unavailable');
    expect(updateJob).not.toHaveBeenCalled();
  });

  it('uses the stored capability on a direct push and respects a concurrent terminal transition', async () => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
    read.mockResolvedValueOnce([{ orgId, capability: 1 }]).mockResolvedValueOnce([{ orgId, capability: 0 }]);
    expect(await checkSeedDelivery(jobId, deviceId)).toBeNull();
    expect(updateJob).not.toHaveBeenCalled();
    updateJob.mockResolvedValue([]);
    expect(await checkSeedDelivery(jobId, deviceId)).toBe('helper_downgraded');
    expect(updateSeries).not.toHaveBeenCalled();
  });
});

describe('later backups in parts', () => {
  const allowed = (seeding: string | undefined, later: string | undefined, ids = '') => {
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', seeding);
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', later);
    vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_ORG_IDS', ids);
    return [laterBackupPartsEnabledForOrg(orgId), laterBackupPartsEnabledForOrg(deviceId)];
  };

  it.each([undefined, '', 'off', 'true', '1', 'unknown'])('is off for %p', later => {
    expect(allowed('on', later, orgId)).toEqual([false, false]);
  });

  it('lets canary use the organization list that exists', () => {
    expect(allowed('on', ' Canary ', `bad, ${orgId.toUpperCase()}`)).toEqual([true, false]);
    expect(allowed('on', 'canary')).toEqual([false, false]);
    expect(allowed('canary', 'canary', orgId)).toEqual([true, false]);
  });

  it('never enables an organization that seeding itself leaves out', () => {
    expect(allowed('on', 'on')).toEqual([true, true]);
    expect(allowed('canary', 'on', orgId)).toEqual([true, false]);
    for (const seeding of [undefined, 'off', 'unknown']) {
      expect(allowed(seeding, 'on', orgId)).toEqual([false, false]);
      expect(allowed(seeding, 'canary', orgId)).toEqual([false, false]);
    }
  });
});

const both = () => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', 'on');
};

it('allows both kinds of seeding at capability two', async () => {
  both();
  for (const autoSlice of [false, true]) {
    read.mockResolvedValue([{orgId, capability: 2, autoSlice}]);
    expect(await checkSeedDelivery(jobId, deviceId)).toBeNull();
  }
  expect(updateJob).not.toHaveBeenCalled();
});

it.each([1, 0, undefined])('clears only the auto stamp on a downgrade (%p)', async reported => {
  both();
  read.mockResolvedValue([{orgId, capability: reported === undefined ? 1 : 2, autoSlice: true}]);
  updateJob.mockResolvedValue([{seriesId: null}]);
  expect(await checkSeedDelivery(jobId, deviceId, reported)).toBe('ordinary');
  expect(updateJob).toHaveBeenCalledWith({seedSeriesId: null, seedOrdinal: null, seedBaseEpoch: null,
    seedSliceKind: null, seedResult: null, updatedAt: expect.any(Date)});
});

it('retries delivery as an ordinary incremental if the refresher deferred after clearing the stamp', async () => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  read.mockResolvedValue([{orgId, capability: 2, autoSlice: false, seedOrdinal: null, baseSnapshotId: 'parent'}]);
  expect(await checkSeedDelivery(jobId, deviceId, 2, 'parent')).toBe('ordinary');
  expect(await checkSeedDelivery(jobId, deviceId, 2, 'other')).toBe('seed_job_unavailable');
  expect(updateJob).not.toHaveBeenCalled();
});

it('keeps a retry series on hold and runs the downgraded job as an incremental', async () => {
  both();
  read.mockResolvedValue([{orgId, capability: 2, autoSlice: true, seedOrdinal: 1, seriesId}]);
  updateJob.mockResolvedValue([{seriesId}]);
  expect(await checkSeedDelivery(jobId, deviceId, 1)).toBe('ordinary');
  expect(updateSeries).toHaveBeenCalledWith(expect.objectContaining({hold: 'helper_downgraded'}));
});

it('waits for a report on an explicit null before delivering an automatic slice', async () => {
  both();
  read.mockResolvedValue([{ orgId, capability: 2, autoSlice: true, seriesId }]);
  await expect(checkSeedDelivery(jobId, deviceId, backupSeedProtocolColumnWrite(null)))
    .rejects.toBeInstanceOf(CommandDeliveryDeferredError);
  expect(updateJob).not.toHaveBeenCalled();
  expect(updateSeries).not.toHaveBeenCalled();
});

it.each([
  {later: undefined, ids: ''}, {later: 'off', ids: orgId}, {later: 'canary', ids: deviceId},
])('falls back to the pinned incremental when the organization loses the setting before delivery %o', async ({later, ids}) => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', later);
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_ORG_IDS', ids);
  read.mockResolvedValue([{orgId, capability: 2, autoSlice: true, seedOrdinal: 1, seriesId, baseSnapshotId: 'parent'}]);
  updateJob.mockResolvedValue([{seriesId: null}]);
  expect(await checkSeedDelivery(jobId, deviceId, 2, 'parent')).toBe('ordinary');
  expect(updateJob).toHaveBeenCalledWith(expect.objectContaining({seedOrdinal: null, seedSeriesId: null}));
  expect(updateSeries).toHaveBeenCalledWith(expect.objectContaining({hold: 'paused', holdReason: 'seeding_disabled'}));
});

it('does not start another part of a later backup once the setting is off, but still a slice of a first backup', async () => {
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', 'off');
  updateJob.mockResolvedValue([{seriesId}]);
  const part = {orgId, capability: 2, autoSlice: false, seedOrdinal: 2, seriesId};
  read.mockResolvedValue([{...part, laterSeries: false}]);
  expect(await checkSeedDelivery(jobId, deviceId)).toBeNull();
  read.mockResolvedValue([{...part, laterSeries: true}]);
  expect(await checkSeedDelivery(jobId, deviceId)).toBe('seeding_disabled');
  expect(updateJob).toHaveBeenCalledWith(expect.objectContaining({status: 'cancelled', errorLog: 'seeding_disabled'}));
  expect(updateSeries).toHaveBeenCalledWith(expect.objectContaining({hold: 'paused', holdReason: 'seeding_disabled'}));
  updateJob.mockClear();
  vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING_LATER', 'on');
  expect(await checkSeedDelivery(jobId, deviceId)).toBeNull();
  expect(updateJob).not.toHaveBeenCalled();
});
