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

import * as service from '../../routes/backup/verificationService';
import * as stateA from '../../routes/backup/readinessLowState';
import * as calculatorA from '../../routes/backup/readinessCalculator';
import * as eventBusA from '../../services/eventBus';
import * as dbA from '../../db';
import * as redisA from '../../services/redis';
import { devices, recoveryReadiness, sites } from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

const T = { low: 70, recovery: 75 };
type State = typeof stateA;

let B: State;
/** B's copy of the module the API imports, with its own store and event bus. */
let entry: {
  service: typeof service;
  store: typeof import('../../routes/backup/store');
  eventBus: typeof eventBusA;
  db: typeof dbA;
};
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
  // Before anything in this graph has loaded readinessCalculator: the two import
  // each other, and the order the API has is the service first.
  const entryService = await import('../../routes/backup/verificationService');
  entry = {
    service: entryService,
    store: await import('../../routes/backup/store'),
    eventBus: await import('../../services/eventBus'),
    db: await import('../../db'),
  };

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
  await entry.db.closeDb();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

const ids = () => ({ org: randomUUID(), dev: randomUUID() });

/**
 * One evaluation on a process. Without times it is of the same moment as the
 * previous score, as concurrent evaluations of one drop are.
 */
const T0 = Date.parse('2026-12-01T00:00:00Z');
const evaluate = (
  s: State, org: string, dev: string, previous: number | null, next: number,
  at: { previousAtMs: number | null; nextAtMs: number } = { previousAtMs: T0, nextAtMs: T0 + 1000 },
) => s.evaluateLowReadinessInRedis(org, dev, previous, next, T, at);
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
    expect(await evaluate(stateA, org, dev, 90, 10)).toBe(true);
    expect(await evaluate(stateA, org, dev, 10, 12)).toBe(false);
    // B has never seen this device; the recovery clears the shared state.
    expect(await evaluate(B, org, dev, 12, 90)).toBe(false);
    expect(await getTestRedis().get(keyOf(stateA, org, dev))).toBe('0');
    expect(await evaluate(stateA, org, dev, 90, 5)).toBe(true);
  });

  it('a concurrent drop seen by A and B emits exactly once', async () => {
    for (let round = 0; round < 20; round += 1) {
      const { org, dev } = ids();
      const results = await Promise.all([
        evaluate(stateA, org, dev, 90, 10),
        evaluate(B, org, dev, 90, 10),
        evaluate(stateA, org, dev, 90, 11),
        evaluate(B, org, dev, 90, 12),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
    }
  });

  it('every write sets the TTL and the next one refreshes it', async () => {
    const { org, dev } = ids();
    const redis = getTestRedis();
    const key = keyOf(stateA, org, dev);
    await evaluate(stateA, org, dev, 90, 10);
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(stateA.READINESS_LOW_STATE_TTL_SECONDS);
    await redis.expire(key, 30);
    await evaluate(B, org, dev, 10, 12); // still low: keep, refresh
    expect(await redis.ttl(key)).toBeGreaterThan(stateA.READINESS_LOW_STATE_TTL_SECONDS - 60);
    await redis.expire(key, 30);
    await evaluate(B, org, dev, 12, 95); // recovery: clear, refresh
    expect(await redis.ttl(key)).toBeGreaterThan(stateA.READINESS_LOW_STATE_TTL_SECONDS - 60);
  });

  it('a score between low and recovery keeps the state in either direction', async () => {
    const { org, dev } = ids();
    expect(await evaluate(stateA, org, dev, 90, 10)).toBe(true);
    expect(await evaluate(B, org, dev, 10, 72)).toBe(false);
    expect(await getTestRedis().get(keyOf(stateA, org, dev))).toMatch(/^1/);
    // Still low in state: a new drop does not emit again.
    expect(await evaluate(stateA, org, dev, 72, 10)).toBe(false);
    // Recovery, then a score in the gap, then a drop: the gap is "not low".
    expect(await evaluate(B, org, dev, 10, 90)).toBe(false);
    expect(await evaluate(stateA, org, dev, 90, 72)).toBe(false);
    expect(await getTestRedis().get(keyOf(stateA, org, dev))).toBe('0');
    expect(await evaluate(B, org, dev, 72, 10)).toBe(true);
  });

  it('without stored state it falls back to the previous score', async () => {
    const { org, dev } = ids();
    expect(await evaluate(stateA, org, dev, 40, 10)).toBe(false);
    const other = ids();
    expect(await evaluate(B, other.org, other.dev, null, 10)).toBe(true);
  });

  it('while Redis does not answer, decides from the previous score and writes nothing', async () => {
    const { org, dev } = ids();
    expect(await evaluate(down, org, dev, 90, 10)).toBe(true);
    expect(await evaluate(down, org, dev, 10, 12)).toBe(false);
    expect(await getTestRedis().get(keyOf(stateA, org, dev))).toBeNull();
    // The memory state of that process is still empty: 40 counts as low only from the previous score.
    expect(down.evaluateLowReadinessInMemory(org, dev, 40, 10, T)).toBe(false);
  }, 15_000);

  describe('a low state stored before a recovery that Redis did not record', () => {
    const at = (previous: number, next: number) => ({ previousAtMs: T0 + previous, nextAtMs: T0 + next });

    it('does not suppress the next drop, which is announced once', async () => {
      const { org, dev } = ids();
      expect(await evaluate(stateA, org, dev, 90, 10, at(0, 1000))).toBe(true);
      // Computed and persisted while this process had no Redis.
      expect(await evaluate(down, org, dev, 10, 80, at(1000, 2000))).toBe(false);
      expect(await getTestRedis().get(keyOf(stateA, org, dev))).toMatch(/^1/);
      const drop = await Promise.all([
        evaluate(stateA, org, dev, 80, 10, at(2000, 3000)),
        evaluate(B, org, dev, 80, 12, at(2000, 3001)),
      ]);
      expect(drop.filter(Boolean)).toHaveLength(1);
      expect(await evaluate(B, org, dev, 12, 10, at(3001, 4000))).toBe(false);
    }, 15_000);

    it('is cleared by the next score between low and recovery', async () => {
      const { org, dev } = ids();
      expect(await evaluate(stateA, org, dev, 90, 10, at(0, 1000))).toBe(true);
      expect(await evaluate(B, org, dev, 75, 72, at(2000, 3000))).toBe(false);
      expect(await getTestRedis().get(keyOf(stateA, org, dev))).toBe('0');
    });

    it('stands when the newer score did not reach recovery, or when the recovery is older', async () => {
      const { org, dev } = ids();
      expect(await evaluate(stateA, org, dev, 90, 10, at(0, 1000))).toBe(true);
      expect(await evaluate(stateA, org, dev, 74, 10, at(2000, 3000))).toBe(false);
      // The state was renewed at 3000: a recovery from before that is already over.
      expect(await evaluate(B, org, dev, 90, 10, at(2500, 4000))).toBe(false);
      expect(await evaluate(B, org, dev, 90, 10, { previousAtMs: null, nextAtMs: T0 + 5000 })).toBe(false);
    });

    it('is compared with the score and time persisted for the device', async () => {
      const publish = vi.spyOn(eventBusA, 'publishEvent').mockResolvedValue('event-id');
      try {
        const { org, device } = await seedDevice();
        const recompute = () => service.recomputeRecoveryReadinessForDevice(org.id, device.id);
        // No verification history scores 0, which is low.
        await recompute();
        expect(publish).toHaveBeenCalledTimes(1);
        await recompute();
        expect(publish).toHaveBeenCalledTimes(1);
        await getTestDb().update(recoveryReadiness)
          .set({ readinessScore: 80, calculatedAt: new Date() })
          .where(eq(recoveryReadiness.deviceId, device.id));
        await recompute();
        expect(publish).toHaveBeenCalledTimes(2);
        await recompute();
        expect(publish).toHaveBeenCalledTimes(2);
      } finally {
        publish.mockRestore();
      }
    });
  });

  it('loaded through verificationService: a drop, a recovery and a second drop alert twice', async () => {
    const publish = vi.spyOn(entry.eventBus, 'publishEvent').mockResolvedValue('event-id');
    try {
      // Ids that are not UUIDs keep the verifications in memory; Redis is real.
      const [orgId, deviceId] = [`entry-org-${randomUUID()}`, `entry-dev-${randomUUID()}`];
      const alerts: number[] = [];
      const states: Array<string | undefined> = [];
      for (const score of [66, 80, 66, 66]) {
        for (let i = entry.store.backupVerifications.length - 1; i >= 0; i -= 1) {
          if (entry.store.backupVerifications[i]!.deviceId === deviceId) entry.store.backupVerifications.splice(i, 1);
        }
        const day = new Date(Date.now() - (score === 66 ? 40 * 24 * 3600 * 1000 : 0)).toISOString();
        entry.store.addBackupVerification({
          orgId, deviceId, backupJobId: 'job', snapshotId: 'snap', status: 'passed',
          verificationType: score === 66 ? 'test_restore' : 'integrity',
          restoreTimeSeconds: score === 66 ? 240 : undefined,
          startedAt: day, completedAt: day, filesVerified: 1, filesFailed: 0, details: {},
        }, orgId);
        publish.mockClear();
        expect((await entry.service.recomputeRecoveryReadinessForDevice(orgId, deviceId)).readinessScore).toBe(score);
        alerts.push(publish.mock.calls.length);
        states.push((await getTestRedis().get(keyOf(B, orgId, deviceId)))?.[0]);
      }
      expect(alerts).toEqual([1, 0, 1, 0]);
      // Decided by the Redis step, not by the fallback for a step that failed.
      expect(states).toEqual(['1', '0', '1', '1']);
    } finally {
      publish.mockRestore();
    }
  });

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
    await vi.waitFor(async () => expect(await redis.get(key)).toMatch(/^1/), { timeout: 5000 });
  });
});
