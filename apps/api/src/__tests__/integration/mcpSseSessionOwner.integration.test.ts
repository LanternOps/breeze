/**
 * Real-Redis coverage for #13656 W4e: which API process holds a deprecated
 * HTTP+SSE stream.
 *
 * A and B are two module graphs (vi.resetModules), each with its own
 * INSTANCE_ID, against the same Redis; the pattern of
 * clusterWaiters.integration.test.ts. NODE_ENV is 'test' under this suite,
 * where shared state stays in memory, and where the suite setup refuses to
 * reset the database under any other value, so it is set to 'staging' only
 * around each call into the modules under test.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/mcpSseSessionOwner.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as ownerA from '../../services/mcpSseSessionOwner';
import * as shardA from '../../services/agentCommandRelayShard';
import * as registryA from '../../services/instanceRegistry';
import * as redisA from '../../services/redis';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { getTestRedis } from './setup';

interface Instance {
  id: string;
  owner: typeof import('../../services/mcpSseSessionOwner');
  shard: typeof import('../../services/agentCommandRelayShard');
  registry: typeof import('../../services/instanceRegistry');
  redis: typeof import('../../services/redis');
}

const A: Instance = { id: INSTANCE_ID, owner: ownerA, shard: shardA, registry: registryA, redis: redisA };
let B: Instance;

/** One import at a time, never in a Promise.all (#11483). */
async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const identity = await import('../../services/instanceIdentity');
  const redis = await import('../../services/redis');
  const shard = await import('../../services/agentCommandRelayShard');
  const registry = await import('../../services/instanceRegistry');
  const owner = await import('../../services/mcpSseSessionOwner');
  return { id: identity.INSTANCE_ID, owner, shard, registry, redis };
}

/** Live in the instance registry, as the relay shard claim does at boot. */
async function register(instance: Instance): Promise<void> {
  const token = instance.registry.encodeInstanceRecord(randomUUID());
  expect(await instance.shard.acquireRelayShard(instance.id, token)).toBe('acquired');
}

const previousRedisUrl = process.env.REDIS_URL;

/** Runs `fn` with NODE_ENV=staging, so shared state uses Redis; the suite setup sees 'test' either side. */
async function staging<T>(fn: () => T | Promise<T>): Promise<T> {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'staging';
  try {
    return await fn();
  } finally {
    process.env.NODE_ENV = previous;
  }
}

beforeAll(async () => {
  process.env.REDIS_URL ??= 'redis://:breeze_test@localhost:6380';
  B = await loadInstance();
  expect(A.id).not.toBe(B.id);
}, 60_000);

// The suite setup empties Redis between tests; both processes are live again for each.
beforeEach(async () => {
  await staging(async () => {
    await register(A);
    await register(B);
  });
});

afterAll(async () => {
  if (previousRedisUrl === undefined) delete process.env.REDIS_URL;
  else process.env.REDIS_URL = previousRedisUrl;
  for (const instance of [B, A]) await instance.redis.closeRedis();
});

const record = (i: Instance, sessionId: string, principalKey: string) => staging(() => i.owner.recordSseSessionOwner(sessionId, principalKey));
const holder = (i: Instance, sessionId: string) => staging(() => i.owner.findSseSessionHeldElsewhere(sessionId));
const forget = (i: Instance, sessionId: string) => staging(() => i.owner.forgetSseSessionOwner(sessionId));
const ownerKey = (sessionId: string) => `mcp:sse-owner:${sessionId}`;

describe('a session opened on one process', () => {
  it('is held elsewhere, by its principal, on the other process, and not on the holder', async () => {
    const sessionId = randomUUID();
    await record(A, sessionId, 'key-1');

    expect(await holder(B, sessionId)).toBe('key-1');
    expect(await holder(A, sessionId)).toBeNull();
  });

  it('is no longer held elsewhere after the holder forgets it', async () => {
    const sessionId = randomUUID();
    await record(A, sessionId, 'key-1');
    await forget(A, sessionId);

    await vi.waitFor(async () => expect(await getTestRedis().exists(ownerKey(sessionId))).toBe(0));
    expect(await holder(B, sessionId)).toBeNull();
  });

  it('is not held elsewhere when the recorded process is no longer live', async () => {
    const sessionId = randomUUID();
    await record(A, sessionId, 'key-1');
    expect(await holder(B, sessionId)).toBe('key-1');

    // The owner key of A expires or is released: A is gone.
    const key = A.registry.instanceOwnerKey(A.id);
    const saved = await getTestRedis().get(key);
    await getTestRedis().del(key);
    try {
      expect(await holder(B, sessionId)).toBeNull();
    } finally {
      if (saved !== null) await getTestRedis().set(key, saved, 'PX', 30_000);
    }
    expect(await holder(B, sessionId)).toBe('key-1');
  });

  it('is not held elsewhere once the record has expired', async () => {
    const sessionId = randomUUID();
    await record(A, sessionId, 'key-1');
    // Three keep-alive intervals: the open stream renews it on every keep-alive (#14376).
    const ttl = await getTestRedis().pttl(ownerKey(sessionId));
    expect(ttl).toBeGreaterThan(80 * 1000);
    expect(ttl).toBeLessThanOrEqual(90 * 1000);

    await getTestRedis().pexpire(ownerKey(sessionId), 1);
    await vi.waitFor(async () => expect(await getTestRedis().exists(ownerKey(sessionId))).toBe(0));
    expect(await holder(B, sessionId)).toBeNull();
  });

  it('a renewal restores a record that has lapsed and extends a live one', async () => {
    const sessionId = randomUUID();
    await record(A, sessionId, 'key-1');
    await getTestRedis().pexpire(ownerKey(sessionId), 1);
    await vi.waitFor(async () => expect(await getTestRedis().exists(ownerKey(sessionId))).toBe(0));
    expect(await holder(B, sessionId)).toBeNull();

    await record(A, sessionId, 'key-1');
    expect(await holder(B, sessionId)).toBe('key-1');
    expect(await getTestRedis().pttl(ownerKey(sessionId))).toBeGreaterThan(80 * 1000);
  });

  it('while Redis does not answer, recording does not throw and nothing is reported as held', async () => {
    vi.stubEnv('REDIS_URL', 'redis://:unused@127.0.0.1:1');
    vi.stubEnv('REDIS_COMMAND_TIMEOUT_MS', '500');
    const down = await loadInstance();
    const client = down.redis.getRedis();
    vi.unstubAllEnvs();
    const sessionId = randomUUID();
    try {
      await expect(record(down, sessionId, 'key-1')).resolves.toBeUndefined();
      expect(await holder(down, sessionId)).toBeNull();
    } finally {
      client?.disconnect();
      await down.redis.closeRedis();
    }
  }, 20_000);

  it('never reaches Redis for an id that is not a UUID', async () => {
    const spy = vi.spyOn(B.redis.getRedis()!, 'sendCommand');
    try {
      expect(await holder(B, '../other:key')).toBeNull();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
