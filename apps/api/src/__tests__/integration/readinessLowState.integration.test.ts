/**
 * Real-Redis coverage for #13656 W4e: the low-readiness hysteresis shared by
 * several API processes. Two module graphs stand for two processes (the
 * pattern of clusterWaiters.integration.test.ts): A is imported statically,
 * B after vi.resetModules, each with its own Redis client.
 *
 * Under NODE_ENV=test the shared-state backend is memory, so the suite runs
 * with NODE_ENV=staging while it needs Redis and restores it afterwards.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/readinessLowState.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as stateA from '../../routes/backup/readinessLowState';
import * as calculatorA from '../../routes/backup/readinessCalculator';
import * as dbA from '../../db';
import * as redisA from '../../services/redis';
import { devices, sites } from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

const T = { low: 70, recovery: 75 };
type State = typeof stateA;

let B: State;
/** A graph whose configured Redis does not answer. */
let down: State;
const redisClients: Array<typeof import('../../services/redis')> = [redisA];
const savedEnv = { NODE_ENV: process.env.NODE_ENV, REDIS_URL: process.env.REDIS_URL };

// The shared per-test cleanup runs first and wants NODE_ENV=test, so staging is
// set only for the body of each test.
beforeEach(() => { process.env.NODE_ENV = 'staging'; });
afterEach(() => { process.env.NODE_ENV = 'test'; });

beforeAll(async () => {
  process.env.REDIS_URL ||= 'redis://:breeze_test@localhost:6380';
  vi.resetModules();
  B = await import('../../routes/backup/readinessLowState');
  redisClients.push(await import('../../services/redis'));
  expect(B).not.toBe(stateA);

  // Port 1 refuses. The client is created while the address points there.
  vi.resetModules();
  vi.stubEnv('REDIS_URL', 'redis://:unused@127.0.0.1:1');
  vi.stubEnv('REDIS_COMMAND_TIMEOUT_MS', '500');
  down = await import('../../routes/backup/readinessLowState');
  const downRedis = await import('../../services/redis');
  downRedis.getRedis();
  redisClients.push(downRedis);
  vi.unstubAllEnvs();
});
afterAll(async () => {
  redisClients.at(-1)!.getRedis()?.disconnect();
  for (const client of redisClients) await client.closeRedis();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

const ids = () => ({ org: randomUUID(), dev: randomUUID() });
const keyOf = (s: State, org: string, dev: string) => s.readinessLowStateKey(org, dev);

async function seedDevice() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: `low-state-${randomUUID()}`, hostname: `low-state-${randomUUID()}`,
    osType: 'linux', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0-test',
    status: 'online', lastSeenAt: new Date(), enrolledAt: new Date(),
  }).returning();
  return { partner, org, site, device: device! };
}

describe('low-readiness state shared through Redis (two processes)', () => {
  it('A sees low, B handles the recovery, A sees low again: emits both times', async () => {
    const { org, dev } = ids();
    expect(await stateA.evaluateLowReadinessInRedis(org, dev, 90, 10, T)).toBe(true);
    expect(await stateA.evaluateLowReadinessInRedis(org, dev, 10, 12, T)).toBe(false);
    // B has never seen this device; the recovery clears the shared state.
    expect(await B.evaluateLowReadinessInRedis(org, dev, 12, 90, T)).toBe(false);
    expect(await getTestRedis().get(keyOf(stateA, org, dev))).toBe('0');
    expect(await stateA.evaluateLowReadinessInRedis(org, dev, 90, 5, T)).toBe(true);
  });

  it('a concurrent drop seen by A and B emits exactly once', async () => {
    for (let round = 0; round < 20; round += 1) {
      const { org, dev } = ids();
      const results = await Promise.all([
        stateA.evaluateLowReadinessInRedis(org, dev, 90, 10, T),
        B.evaluateLowReadinessInRedis(org, dev, 90, 10, T),
        stateA.evaluateLowReadinessInRedis(org, dev, 90, 11, T),
        B.evaluateLowReadinessInRedis(org, dev, 90, 12, T),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
    }
  });

  it('every write sets the TTL and the next one refreshes it', async () => {
    const { org, dev } = ids();
    const redis = getTestRedis();
    const key = keyOf(stateA, org, dev);
    await stateA.evaluateLowReadinessInRedis(org, dev, 90, 10, T);
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(stateA.READINESS_LOW_STATE_TTL_SECONDS);
    await redis.expire(key, 30);
    await B.evaluateLowReadinessInRedis(org, dev, 10, 12, T); // still low: keep, refresh
    expect(await redis.ttl(key)).toBeGreaterThan(stateA.READINESS_LOW_STATE_TTL_SECONDS - 60);
    await redis.expire(key, 30);
    await B.evaluateLowReadinessInRedis(org, dev, 12, 95, T); // recovery: clear, refresh
    expect(await redis.ttl(key)).toBeGreaterThan(stateA.READINESS_LOW_STATE_TTL_SECONDS - 60);
  });

  it('a score between low and recovery keeps the state in either direction', async () => {
    const { org, dev } = ids();
    expect(await stateA.evaluateLowReadinessInRedis(org, dev, 90, 10, T)).toBe(true);
    expect(await B.evaluateLowReadinessInRedis(org, dev, 10, 72, T)).toBe(false);
    expect(await getTestRedis().get(keyOf(stateA, org, dev))).toBe('1');
    // Still low in state: a new drop does not emit again.
    expect(await stateA.evaluateLowReadinessInRedis(org, dev, 72, 10, T)).toBe(false);
    // Recovery, then a score in the gap, then a drop: the gap is "not low".
    expect(await B.evaluateLowReadinessInRedis(org, dev, 10, 90, T)).toBe(false);
    expect(await stateA.evaluateLowReadinessInRedis(org, dev, 90, 72, T)).toBe(false);
    expect(await getTestRedis().get(keyOf(stateA, org, dev))).toBe('0');
    expect(await B.evaluateLowReadinessInRedis(org, dev, 72, 10, T)).toBe(true);
  });

  it('without stored state it falls back to the previous score', async () => {
    const { org, dev } = ids();
    expect(await stateA.evaluateLowReadinessInRedis(org, dev, 40, 10, T)).toBe(false);
    const other = ids();
    expect(await B.evaluateLowReadinessInRedis(other.org, other.dev, null, 10, T)).toBe(true);
  });

  it('while Redis does not answer, decides from the previous score and writes nothing', async () => {
    const { org, dev } = ids();
    expect(await down.evaluateLowReadinessInRedis(org, dev, 90, 10, T)).toBe(true);
    expect(await down.evaluateLowReadinessInRedis(org, dev, 10, 12, T)).toBe(false);
    expect(await getTestRedis().get(keyOf(stateA, org, dev))).toBeNull();
    // The memory state of that process is still empty: 40 counts as low only from the previous score.
    expect(down.evaluateLowReadinessInMemory(org, dev, 40, 10, T)).toBe(false);
  }, 15_000);

  it('a rolled-back transaction announces nothing and leaves no state', async () => {
    const { org, device } = await seedDevice();
    await expect(dbA.withSystemDbAccessContext(async () => {
      await calculatorA.recomputeRecoveryReadinessForDevice(org.id, device.id);
      throw new Error('rolled back');
    })).rejects.toThrow('rolled back');
    await new Promise((done) => { setTimeout(done, 300); });
    expect(await getTestRedis().get(keyOf(stateA, org.id, device.id))).toBeNull();
  });

  it('with a held DB context the state is not touched until the transaction has committed', async () => {
    const { partner, org, site, device } = await seedDevice();
    const key = keyOf(stateA, org.id, device.id);
    const redis = getTestRedis();
    const seenInside: Array<string | null> = [];
    await dbA.withDbAccessContext({
      scope: 'organization', orgId: org.id, accessibleOrgIds: [org.id], accessiblePartnerIds: [], currentPartnerId: partner.id,
    }, async () => {
      // No verification history scores 0, which is low.
      await calculatorA.recomputeRecoveryReadinessForDevice(org.id, device.id);
      await new Promise((done) => { setTimeout(done, 100); });
      seenInside.push(await redis.get(key));
      await dbA.db.update(sites).set({ name: `kept-${randomUUID()}` }).where(eq(sites.id, site.id));
    });
    expect(seenInside).toEqual([null]);
    await vi.waitFor(async () => expect(await redis.get(key)).toBe('1'), { timeout: 5000 });
  });
});
