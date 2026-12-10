import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/redis', () => ({ getRedis: vi.fn(() => null) }));

import { NewCatalogRowAllowance, newCatalogRowsPerDeviceDay, newCatalogRowsPerRequest } from './patchCatalogAllowance';

type FakeRedis = { eval: ReturnType<typeof vi.fn> };

function redisWithDailyLimit(): FakeRedis {
  let used = 0;
  return {
    eval: vi.fn(async (_script: string, _keys: number, _key: string, want: number, limit: number) => {
      const grant = Math.max(0, Math.min(Number(want), Number(limit) - used));
      used += grant;
      return grant;
    }),
  };
}

describe('NewCatalogRowAllowance', () => {
  afterEach(() => {
    delete process.env.PATCH_CATALOG_NEW_ROWS_PER_REQUEST;
    delete process.env.PATCH_CATALOG_NEW_ROWS_PER_DEVICE_DAY;
  });

  it('by default lets one request store a full day\'s new rows, so a first scan lands in one scan', async () => {
    expect(newCatalogRowsPerDeviceDay()).toBe(5000);
    expect(newCatalogRowsPerRequest()).toBe(newCatalogRowsPerDeviceDay());
    const allowance = new NewCatalogRowAllowance('device-first-scan', null);
    const keys = Array.from({ length: 2500 }, (_, i) => `key-${i}`);
    expect((await allowance.admit(keys)).size).toBe(2500);
    expect(allowance.deferred).toBe(0);
  });

  it('admits keys in the order given, up to the per-request ceiling, and counts the rest as deferred', async () => {
    process.env.PATCH_CATALOG_NEW_ROWS_PER_REQUEST = '2';
    const allowance = new NewCatalogRowAllowance('device-1', null);
    const admitted = await allowance.admit(['a', 'b', 'a', 'c']);
    expect([...admitted]).toEqual(['a', 'b']);
    expect(allowance.deferred).toBe(1);
    // The per-request ceiling covers later batches of the same request.
    expect([...(await allowance.admit(['d']))]).toEqual([]);
    expect(allowance.deferred).toBe(2);
  });

  it('takes the per-day window from Redis across requests', async () => {
    process.env.PATCH_CATALOG_NEW_ROWS_PER_REQUEST = '5';
    process.env.PATCH_CATALOG_NEW_ROWS_PER_DEVICE_DAY = '7';
    const redis = redisWithDailyLimit();
    const first = new NewCatalogRowAllowance('device-1', redis as never);
    expect((await first.admit(['a', 'b', 'c', 'd', 'e', 'f'])).size).toBe(5);
    const second = new NewCatalogRowAllowance('device-1', redis as never);
    expect((await second.admit(['f', 'g', 'h'])).size).toBe(2);
    expect(second.deferred).toBe(1);
    expect(redis.eval.mock.calls[0]![2]).toBe('patch_catalog_new_rows:device-1');
  });

  it('applies only the per-request ceiling when Redis fails', async () => {
    process.env.PATCH_CATALOG_NEW_ROWS_PER_REQUEST = '3';
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const redis = { eval: vi.fn().mockRejectedValue(new Error('down')) };
    const allowance = new NewCatalogRowAllowance('device-1', redis as never);
    expect((await allowance.admit(['a', 'b', 'c', 'd'])).size).toBe(3);
    expect(allowance.deferred).toBe(1);
    errorSpy.mockRestore();
  });

  it('asks Redis for nothing when the batch has no new keys', async () => {
    const redis = redisWithDailyLimit();
    const allowance = new NewCatalogRowAllowance('device-1', redis as never);
    expect((await allowance.admit([])).size).toBe(0);
    expect(redis.eval).not.toHaveBeenCalled();
  });
});
