/** #14574: the check and the write run as one script on a real Redis. */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  devicePolicyCacheInvalidatedKey,
  devicePolicyCacheKey,
  invalidateDevicePolicyCaches,
  readDevicePolicyCache,
  writeDeferredDevicePolicyCache,
} from '../../services/devicePolicyCache';
import { getRedis } from '../../services/redis';

describe('deferred device policy cache write', () => {
  it('is kept with its lifetime, and refused after an invalidation', async () => {
    const device = randomUUID();
    const org = randomUUID();
    const read = () => readDevicePolicyCache('helper', device, org, (v) => v);
    const write = () => writeDeferredDevicePolicyCache('helper', device, org, { enabled: false }, 90);

    await write();
    expect(await read()).toEqual({ enabled: false });
    const ttl = await getRedis()!.ttl(devicePolicyCacheKey('helper', device));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(90);

    await invalidateDevicePolicyCaches(device);
    await write();
    expect(await read()).toBeNull();
    // The mark ends by itself; from then on the device is cached again.
    expect(await getRedis()!.ttl(devicePolicyCacheInvalidatedKey(device))).toBeGreaterThan(0);
    await getRedis()!.del(devicePolicyCacheInvalidatedKey(device));
    await write();
    expect(await read()).toEqual({ enabled: false });
  });
});
