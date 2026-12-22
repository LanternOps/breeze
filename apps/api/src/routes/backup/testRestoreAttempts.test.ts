import { beforeEach, describe, expect, it, vi } from 'vitest';

const redis = { set: vi.fn(), mget: vi.fn() };
const getRedisMock = vi.fn<() => typeof redis | null>(() => redis);
vi.mock('../../services/redis', () => ({ getRedis: () => getRedisMock() }));

import { loadFailedTestRestoreAttempts, recordFailedTestRestoreAttempt } from './testRestoreAttempts';

describe('testRestoreAttempts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getRedisMock.mockReturnValue(redis);
  });

  it('records an attempt with a TTL of one due interval', async () => {
    await recordFailedTestRestoreAttempt('dev-1', 1234);
    expect(redis.set).toHaveBeenCalledWith('backup:test-restore:failed-attempt:dev-1', '1234', 'EX', 21 * 24 * 60 * 60);
  });

  it('loads attempts in batches and ignores missing or junk values', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `dev-${i}`);
    redis.mget
      .mockResolvedValueOnce(ids.slice(0, 500).map((_, i) => (i === 0 ? '1000' : i === 1 ? 'junk' : null)))
      .mockResolvedValueOnce(['2000']);
    const map = await loadFailedTestRestoreAttempts(ids);
    expect(redis.mget).toHaveBeenCalledTimes(2);
    expect([...map.entries()]).toEqual([['dev-0', 1000], ['dev-500', 2000]]);
  });

  it('degrades to no attempts when Redis is unavailable or errors, and never throws', async () => {
    getRedisMock.mockReturnValueOnce(null);
    await expect(loadFailedTestRestoreAttempts(['a'])).resolves.toEqual(new Map());
    redis.mget.mockRejectedValueOnce(new Error('down'));
    await expect(loadFailedTestRestoreAttempts(['a'])).resolves.toEqual(new Map());
    redis.set.mockRejectedValueOnce(new Error('down'));
    await expect(recordFailedTestRestoreAttempt('a', 1)).resolves.toBeUndefined();
  });
});
