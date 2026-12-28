/**
 * Real-Redis coverage for #14494: remote sessions on one API process renew
 * their shared WebSocket leases on the same five-second rhythm as the Redis
 * topology evidence window, so their renewals reach the topology monitor
 * together. Before the fix, a renewal that arrived while another renewal's
 * topology read was in flight was answered `unavailable`, threw "remote
 * websocket lease unavailable", and its session was ended as "Lease lost".
 *
 * One process, one module graph, one lease manager: the shape of a default
 * single-host install. Redis is slowed for real with `CLIENT PAUSE`, so the
 * topology read is still in flight when the other renewals arrive.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/remoteWsLeaseRenewTogether.integration.test.ts
 */
import './setup';
import { getTestRedis } from './setup';

import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getRedis } from '../../services/redis';
import {
  createRemoteWsSharedLeaseManager,
  getRemoteWsRedisKeys,
  type RemoteWsSharedLeaseClaim,
} from '../../services/remoteWsSharedLease';
import { REMOTE_WS_TOPOLOGY_EVIDENCE_MAX_AGE_MS } from '../../services/remoteWsRedisTopology';

const SLOW_REDIS_MS = 300;

/**
 * The topology monitor admits only a Redis that reports AOF on. The shared test
 * Redis boots with `--appendonly no`, so turn it on for this file and restore
 * it afterwards. This configures the real Redis; the monitor is not stubbed.
 */
let originalAppendOnly = 'no';

beforeAll(async () => {
  const redis = getTestRedis();
  const current = (await redis.config('GET', 'appendonly')) as unknown as string[];
  originalAppendOnly = current[1] ?? 'no';
  if (originalAppendOnly !== 'yes') await redis.config('SET', 'appendonly', 'yes');
});

afterAll(async () => {
  const redis = getTestRedis();
  await redis.client('UNPAUSE');
  const current = (await redis.config('GET', 'appendonly')) as unknown as string[];
  if (current[1] !== originalAppendOnly) {
    await redis.config('SET', 'appendonly', originalAppendOnly);
  }
});

/**
 * A lease manager on the API's own Redis client (the one with the command
 * deadline), with a clock the test can move forward so the topology evidence
 * goes stale without sleeping five seconds.
 */
function processManager(redisOverride?: Redis) {
  const redis = redisOverride ?? getRedis();
  if (!redis) throw new Error('redis unavailable');
  const clock = { skewMs: 0 };
  const manager = createRemoteWsSharedLeaseManager({
    redis,
    instanceId: randomUUID(),
    requiredTopology: 'standalone-single-primary',
    monotonicNow: () => performance.now() + clock.skewMs,
  });
  return { manager, clock };
}

async function openSessions(
  manager: ReturnType<typeof processManager>['manager'],
): Promise<RemoteWsSharedLeaseClaim[]> {
  const claims: RemoteWsSharedLeaseClaim[] = [];
  for (const kind of ['terminal', 'desktop', 'terminal'] as const) {
    const acquired = await manager.acquire(kind, randomUUID());
    if (!acquired.ok) throw new Error(`acquire failed: ${acquired.reason}`);
    claims.push(acquired.claim);
  }
  return claims;
}

/** Shorten each owner key so a renewal is visible as a longer TTL. */
async function shortenOwnerKeys(claims: RemoteWsSharedLeaseClaim[]): Promise<void> {
  const redis = getTestRedis();
  for (const claim of claims) {
    const { owner } = getRemoteWsRedisKeys(claim.kind, claim.sessionId);
    expect(await redis.pexpire(owner, 10_000)).toBe(1);
  }
}

describe('remote sessions on one process renewing together (#14494)', () => {
  it('three sessions renewing at once against a slowed Redis all keep their leases', async () => {
    const { manager, clock } = processManager();
    const claims = await openSessions(manager);
    await shortenOwnerKeys(claims);

    // Age the topology evidence so every renewal needs a fresh read, then slow
    // Redis so the first read is still in flight when the others arrive.
    clock.skewMs += REMOTE_WS_TOPOLOGY_EVIDENCE_MAX_AGE_MS + 1;
    const redis = getTestRedis();
    await redis.client('PAUSE', SLOW_REDIS_MS, 'ALL');
    const started = performance.now();

    const outcomes = await Promise.allSettled(claims.map((claim) => manager.renew(claim)));
    const elapsedMs = performance.now() - started;

    // The slowdown landed: the renewals waited out the pause.
    expect(elapsedMs).toBeGreaterThanOrEqual(SLOW_REDIS_MS - 50);
    expect(
      outcomes.map((outcome) => (outcome.status === 'fulfilled'
        ? 'renewed'
        : (outcome.reason as Error).message)),
    ).toEqual(['renewed', 'renewed', 'renewed']);

    for (const claim of claims) {
      const { owner } = getRemoteWsRedisKeys(claim.kind, claim.sessionId);
      expect(await redis.get(owner)).toBe(claim.ownerValue);
      expect(await redis.pttl(owner)).toBeGreaterThan(20_000);
      expect(claim.safeForwardingUntilMonotonicMs).toBeGreaterThan(0);
    }
  });

  it('a shared topology read that refuses still refuses every renewal waiting on it', async () => {
    const { manager, clock } = processManager();
    const claims = await openSessions(manager);
    await shortenOwnerKeys(claims);

    // The earlier evidence was good. Make the topology unsupported, age the
    // evidence, and renew together: the renewal that started the read and the
    // ones that joined it must all be refused, none renewed on the old answer.
    const redis = getTestRedis();
    await redis.config('SET', 'appendonly', 'no');
    try {
      clock.skewMs += REMOTE_WS_TOPOLOGY_EVIDENCE_MAX_AGE_MS + 1;
      await redis.client('PAUSE', SLOW_REDIS_MS, 'ALL');

      const outcomes = await Promise.allSettled(claims.map((claim) => manager.renew(claim)));
      expect(
        outcomes.map((outcome) => (outcome.status === 'fulfilled'
          ? 'renewed'
          : (outcome.reason as Error).message)),
      ).toEqual([
        'remote websocket lease unsupported_topology',
        'remote websocket lease unsupported_topology',
        'remote websocket lease unsupported_topology',
      ]);
      expect(manager.topology.peek()).toEqual({ ok: false, reason: 'unsupported_topology' });

      for (const claim of claims) {
        const { owner } = getRemoteWsRedisKeys(claim.kind, claim.sessionId);
        // Not renewed: the key is still there with the shortened TTL.
        const ttl = await redis.pttl(owner);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(10_000);
        expect(claim.safeForwardingUntilMonotonicMs).toBe(0);
      }
    } finally {
      await redis.config('SET', 'appendonly', 'yes');
    }
  });

  it('a shared topology read that hits the command deadline fails every waiter instead of hanging', async () => {
    // A client of the API's shape with a short deadline, so Redis can be held
    // past it without a long test. The renewals must all end, refused.
    const base = getRedis();
    if (!base) throw new Error('redis unavailable');
    const shortDeadline = base.duplicate({ commandTimeout: 250 });
    try {
      const { manager, clock } = processManager(shortDeadline);
      const claims = await openSessions(manager);
      await shortenOwnerKeys(claims);

      clock.skewMs += REMOTE_WS_TOPOLOGY_EVIDENCE_MAX_AGE_MS + 1;
      const redis = getTestRedis();
      await redis.client('PAUSE', 1_000, 'ALL');
      const started = performance.now();
      const outcomes = await Promise.allSettled(claims.map((claim) => manager.renew(claim)));
      const elapsedMs = performance.now() - started;

      expect(
        outcomes.map((outcome) => (outcome.status === 'fulfilled'
          ? 'renewed'
          : (outcome.reason as Error).message)),
      ).toEqual([
        'remote websocket lease unavailable',
        'remote websocket lease unavailable',
        'remote websocket lease unavailable',
      ]);
      // Every waiter woke with the starter's deadline, not after the pause.
      expect(elapsedMs).toBeLessThan(900);
      expect(manager.topology.peek()).toEqual({ ok: false, reason: 'unavailable' });
      for (const claim of claims) expect(claim.safeForwardingUntilMonotonicMs).toBe(0);
    } finally {
      await getTestRedis().client('UNPAUSE');
      shortDeadline.disconnect();
    }
  });
});
