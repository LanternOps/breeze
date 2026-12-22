import { afterEach, expect, it, vi } from 'vitest';
import { __setBackupS3ClientFactoryForTests } from '../services/backupSnapshotStorage';
import { deleteSelectedCandidates, recordGcFailedKeys } from './backupRetention';

const redis = vi.hoisted(() => ({ sadd: vi.fn(), expire: vi.fn() }));
vi.mock('../services/redis', () => ({ isRedisAvailable: () => true, getRedis: () => redis }));

afterEach(() => {
  __setBackupS3ClientFactoryForTests(null);
  vi.clearAllMocks();
});

it('records only individual rejections when another request failed on the same destination', async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error('request failed'))
    .mockResolvedValueOnce({ Errors: [{ Key: 'team/snapshots/old/files/1000', Code: 'locked' }] });
  __setBackupS3ClientFactoryForTests(() => ({ send }));
  const result = await deleteSelectedCandidates({
    provider: 's3', providerConfig: { bucket: 'test', region: 'test' },
    root: { layout: 'prefixed_flat', prefix: 'team' },
  }, Array.from({ length: 1001 }, (_, i) => ({ key: 'snapshots/old/files/' + i, lastModified: null })));
  expect(result.attempted).toBe(1001);
  expect(result.failedKeys).toHaveLength(1001);
  await recordGcFailedKeys('test', result.failedKeys);
  expect(redis.sadd.mock.calls[0]?.slice(1)).toEqual(['snapshots/old/files/1000']);
});

it('leaves the skip set alone when no request could be made', async () => {
  const result = await deleteSelectedCandidates({
    provider: 's3', providerConfig: {}, root: { layout: 'legacy_flat', prefix: null },
  }, [{ key: 'snapshots/old/files/a', lastModified: null }]);
  expect(result.failedKeys).toHaveLength(1);
  await recordGcFailedKeys('test', result.failedKeys);
  expect(redis.sadd).not.toHaveBeenCalled();
});
