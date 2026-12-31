import { beforeEach, expect, it, vi } from 'vitest';
const { redis, getRedis } = vi.hoisted(() => {
  const redis = { scan: vi.fn(), pttl: vi.fn(), set: vi.fn(), del: vi.fn() };
  return { redis, getRedis: vi.fn(() => redis as typeof redis | null) };
});
vi.mock('./redis', () => ({ getRedis, isRedisAvailable: () => true }));
import { rekeyConfigPolicyCooldowns, rekeyCooldownsBackToConfigPolicy, rekeyRuleCooldowns } from './alertCooldown';
beforeEach(() => { vi.resetAllMocks(); getRedis.mockReturnValue(redis); });
it('moves positive config-policy TTLs and removes expired keys across SCAN pages', async () => {
  redis.scan.mockResolvedValueOnce(['1', ['breeze:alerts:cooldown:cpar:source:a']]).mockResolvedValueOnce(['0', ['breeze:alerts:cooldown:cpar:source:b']]);
  redis.pttl.mockImplementation(async (key: string) => ({ 'breeze:alerts:cooldown:cpar:source:a': 1000, 'breeze:alerts:cooldown:cpar:source:b': 0 })[key] ?? -2);
  expect(await rekeyConfigPolicyCooldowns('source', 'compiled')).toBe(2);
  expect(redis.scan).toHaveBeenNthCalledWith(1, '0', 'MATCH', 'breeze:alerts:cooldown:cpar:source:*', 'COUNT', 200);
  expect(redis.scan).toHaveBeenNthCalledWith(2, '1', 'MATCH', 'breeze:alerts:cooldown:cpar:source:*', 'COUNT', 200);
  expect(redis.set).toHaveBeenCalledExactlyOnceWith('breeze:alerts:cooldown:compiled:a', expect.any(String), 'PX', 1000);
  expect(redis.del).toHaveBeenCalledTimes(2);
});
it('reverses only compiled-rule keys preserving the remaining TTL', async () => {
  redis.scan.mockResolvedValue(['0', ['breeze:alerts:cooldown:compiled:a']]);
  redis.pttl.mockImplementation(async (key: string) => (key === 'breeze:alerts:cooldown:compiled:a' ? 321 : -2));
  expect(await rekeyCooldownsBackToConfigPolicy('compiled', 'source')).toBe(1);
  expect(redis.scan).toHaveBeenCalledWith('0', 'MATCH', 'breeze:alerts:cooldown:compiled:*', 'COUNT', 200);
  expect(redis.set).toHaveBeenCalledWith('breeze:alerts:cooldown:cpar:source:a', expect.any(String), 'PX', 321);
  expect(redis.del).toHaveBeenCalledWith('breeze:alerts:cooldown:compiled:a');
});
it.each([
  ['the target has none', 1000, -2, [expect.any(String), 'PX', 1000]],
  ['the target runs shorter', 1000, 500, [expect.any(String), 'PX', 1000]],
  ['the target runs longer', 1000, 5000, null],
  ['the target never expires', 1000, -1, null],
  ['the source never expires', -1, 5000, [expect.any(String)]],
] as const)('keeps the longer cooldown of one app on a device: %s', async (_name, source, target, written) => {
  const [from, to] = ['breeze:alerts:cooldown:gone:device:winget:Some.App', 'breeze:alerts:cooldown:kept:device:winget:Some.App'];
  redis.scan.mockResolvedValue(['0', [from]]);
  redis.pttl.mockImplementation(async (key: string) => (key === from ? source : key === to ? target : -2));
  expect(await rekeyRuleCooldowns('gone', 'kept')).toBe(1);
  if (written) expect(redis.set).toHaveBeenCalledExactlyOnceWith(to, ...written);
  else expect(redis.set).not.toHaveBeenCalled();
  expect(redis.del).toHaveBeenCalledExactlyOnceWith(from);
});
it('returns zero when Redis is unavailable', async () => {
  getRedis.mockReturnValue(null);
  expect(await rekeyConfigPolicyCooldowns('source', 'compiled')).toBe(0);
  expect(await rekeyCooldownsBackToConfigPolicy('compiled', 'source')).toBe(0);
});
