import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  store: new Map<string, string>(),
  redis: null as null | { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn>; del: ReturnType<typeof vi.fn>; eval: ReturnType<typeof vi.fn> },
}));

vi.mock('../db', () => ({ db: {} }));
vi.mock('./redis', () => ({ getRedis: () => m.redis }));

import {
  allDevicePolicyCacheKeys,
  DEVICE_POLICY_CACHE_FEATURES,
  DevicePolicyCacheOrgMismatchError,
  devicePolicyCacheInvalidatedKey,
  devicePolicyCacheKey,
  devicePolicyCacheOrg,
  invalidateDevicePolicyCaches,
  readDevicePolicyCache,
  writeDeferredDevicePolicyCache,
  writeDevicePolicyCache,
} from './devicePolicyCache';
import type { DeviceHierarchy } from './deviceHierarchy';

const DEVICE = 'dev-1';
/** The cache layer is under test here, not a feature's shape. */
const asIs = (settings: unknown) => settings;

function hierarchy(orgId: string): DeviceHierarchy {
  return { deviceId: DEVICE, orgId, siteId: 's', deviceRole: 'workstation', osType: 'windows', org: null, site: null, groupIds: [] };
}

beforeEach(() => {
  m.store.clear();
  m.redis = {
    get: vi.fn(async (k: string) => m.store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => { m.store.set(k, v); return 'OK'; }),
    del: vi.fn(async (...keys: string[]) => keys.filter((k) => m.store.delete(k)).length),
    // What the script does; the real one runs in devicePolicyCacheDeferredWrite.integration.test.ts.
    eval: vi.fn(async (_script: string, _keys: number, key: string, mark: string, value: string) => {
      if (m.store.has(mark)) return 0;
      m.store.set(key, value);
      return 1;
    }),
  };
});

describe('devicePolicyCacheOrg', () => {
  it('prefers the hierarchy org, falls back to the caller org, and is null when neither is known', () => {
    expect(devicePolicyCacheOrg(DEVICE, { hierarchy: hierarchy('org-h') })).toBe('org-h');
    expect(devicePolicyCacheOrg(DEVICE, { hierarchy: hierarchy('org-h'), orgId: 'org-h' })).toBe('org-h');
    expect(devicePolicyCacheOrg(DEVICE, { orgId: 'org-c' })).toBe('org-c');
    expect(devicePolicyCacheOrg(DEVICE, undefined)).toBeNull();
  });

  it('throws when the caller org contradicts the hierarchy org', () => {
    expect(() => devicePolicyCacheOrg(DEVICE, { hierarchy: hierarchy('org-a'), orgId: 'org-b' }))
      .toThrow(DevicePolicyCacheOrgMismatchError);
  });
});

describe('read/write', () => {
  it('serves an entry only to the org it was written for', async () => {
    await writeDevicePolicyCache('pam', DEVICE, 'org-a', { uacInterceptionEnabled: true }, 120);
    expect(m.redis!.set).toHaveBeenCalledWith('pam:settings:v2:device:dev-1', JSON.stringify({ orgId: 'org-a', settings: { uacInterceptionEnabled: true } }), 'EX', 120);
    expect(await readDevicePolicyCache('pam', DEVICE, 'org-a', asIs)).toEqual({ uacInterceptionEnabled: true });
    expect(await readDevicePolicyCache('pam', DEVICE, 'org-b', asIs)).toBeNull();
  });

  it('never reads the pre-#8257 unbound key, and treats a bare value under the new key as a miss', async () => {
    m.store.set('pam:settings:device:dev-1', JSON.stringify({ uacInterceptionEnabled: true }));
    expect(await readDevicePolicyCache('pam', DEVICE, 'org-a', asIs)).toBeNull();
    m.store.set('pam:settings:v2:device:dev-1', JSON.stringify({ uacInterceptionEnabled: true }));
    expect(await readDevicePolicyCache('pam', DEVICE, 'org-a', asIs)).toBeNull();
  });

  it('writes a key an API replica on the previous release never reads (rolling deploy)', async () => {
    await writeDevicePolicyCache('helper', DEVICE, 'org-a', { enabled: true }, 120);
    expect(m.store.has('helper:settings:device:dev-1')).toBe(false);
    expect(m.store.has('helper:settings:v2:device:dev-1')).toBe(true);
  });

  it('neither reads nor writes without an org', async () => {
    await writeDevicePolicyCache('pam', DEVICE, null, { uacInterceptionEnabled: true }, 120);
    expect(m.redis!.set).not.toHaveBeenCalled();
    expect(await readDevicePolicyCache('pam', DEVICE, null, asIs)).toBeNull();
    expect(m.redis!.get).not.toHaveBeenCalled();
  });

  it('a Redis error or a failed parse is a miss, never a throw', async () => {
    m.redis!.get.mockRejectedValueOnce(new Error('redis down'));
    expect(await readDevicePolicyCache('pam', DEVICE, 'org-a', asIs)).toBeNull();
    m.redis!.set.mockRejectedValueOnce(new Error('redis down'));
    await expect(writeDevicePolicyCache('pam', DEVICE, 'org-a', {}, 120)).resolves.toBeUndefined();

    await writeDevicePolicyCache('hwmon', DEVICE, 'org-a', { bogus: true }, 120);
    const parse = () => { throw new Error('invalid'); };
    expect(await readDevicePolicyCache('hwmon', DEVICE, 'org-a', parse)).toBeNull();
  });

  it('no Redis configured: a miss', async () => {
    m.redis = null;
    expect(await readDevicePolicyCache('pam', DEVICE, 'org-a', asIs)).toBeNull();
  });
});

describe('invalidateDevicePolicyCaches', () => {
  it('deletes every device-keyed policy cache entry for the device, and only that device', async () => {
    for (const key of [...allDevicePolicyCacheKeys(DEVICE), ...allDevicePolicyCacheKeys('dev-2')]) m.store.set(key, '{}');
    await invalidateDevicePolicyCaches(DEVICE);
    expect([...m.store.keys()].sort()).toEqual([...allDevicePolicyCacheKeys('dev-2'), devicePolicyCacheInvalidatedKey(DEVICE)].sort());
    // Org-bound, legacy unbound (an older replica), and self-bound keys.
    expect(allDevicePolicyCacheKeys('x').sort()).toEqual([
      'helper:settings:v2:device:x', 'eventlog:settings:v2:device:x', 'hwmon:settings:v2:device:x',
      'monitoring:settings:v2:device:x', 'pam:settings:v2:device:x',
      // #10190: born org-bound, so it has no legacy unbound key.
      'prompt-identity:settings:v2:device:x',
      'helper:settings:device:x', 'eventlog:settings:device:x', 'hwmon:settings:device:x',
      'monitoring:settings:device:x', 'pam:settings:device:x',
      'timesync:settings:device:x', 'workloads:settings:device:x',
    ].sort());
    expect(DEVICE_POLICY_CACHE_FEATURES.map((f) => devicePolicyCacheKey(f, 'x'))).toContain('pam:settings:v2:device:x');
  });

  it('swallows a Redis error (best-effort; the org binding still holds)', async () => {
    m.redis!.del.mockRejectedValueOnce(new Error('redis down'));
    await expect(invalidateDevicePolicyCaches(DEVICE)).resolves.toBeUndefined();
  });

  it('still deletes the entries when the mark cannot be written', async () => {
    m.store.set(devicePolicyCacheKey('helper', DEVICE), '{}');
    m.redis!.set.mockRejectedValueOnce(new Error('redis down'));
    await invalidateDevicePolicyCaches(DEVICE);
    expect(m.store.has(devicePolicyCacheKey('helper', DEVICE))).toBe(false);
  });
});

describe('writeDeferredDevicePolicyCache (#14574)', () => {
  const write = (org: string | null = 'org-a') => writeDeferredDevicePolicyCache('helper', DEVICE, org, { enabled: false }, 120);
  const read = () => readDevicePolicyCache('helper', DEVICE, 'org-a', asIs);

  it('does not bring back a value after an invalidation', async () => {
    await invalidateDevicePolicyCaches(DEVICE);
    await write();
    expect(await read()).toBeNull();
  });

  it('writes without an invalidation, and after one of another device', async () => {
    await invalidateDevicePolicyCaches('dev-2');
    await write();
    expect(await read()).toEqual({ enabled: false });
  });

  it('writes nothing without an org, and swallows a Redis error', async () => {
    await write(null);
    m.redis!.eval.mockRejectedValueOnce(new Error('redis down'));
    await expect(write()).resolves.toBeUndefined();
    expect(m.store.size).toBe(0);
  });
});
