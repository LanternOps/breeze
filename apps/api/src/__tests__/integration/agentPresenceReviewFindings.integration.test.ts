/**
 * #13656 W2a review follow-up: findings 1, 2, 4 and 5 reproduced against real
 * Redis with the real presence holders, each named after its interleaving.
 *
 * A holder is created when its socket's upgrade request is ACCEPTED
 * (routes/agentWs.ts takes the epoch there), so creation order below is accept
 * order; the order of renew calls is the order the sockets' Redis calls land.
 * Two logical API instances: this module graph and a fresh one
 * (vi.resetModules), sharing one Redis, as in agentPresenceFencing.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/agentPresenceReviewFindings.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import * as redisA from '../../services/redis';
import * as presenceA from '../../services/agentPresence';
import { INSTANCE_ID } from '../../services/instanceIdentity';

interface Instance {
  id: string;
  redis: typeof import('../../services/redis');
  presence: typeof import('../../services/agentPresence');
}

const A: Instance = { id: INSTANCE_ID, redis: redisA, presence: presenceA };

async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const identity = await import('../../services/instanceIdentity');
  const redis = await import('../../services/redis');
  const presence = await import('../../services/agentPresence');
  return { id: identity.INSTANCE_ID, redis, presence };
}

const RUN = randomUUID().slice(0, 8);
const agentId = (label: string) => `agent-review-${RUN}-${label}`;

type AnyHolder = { renew(): Promise<string>; release(): Promise<string>; connectionToken: string };

/**
 * A socket accepted now: its epoch is fixed at creation. Accepts are spaced
 * 2 ms apart: the epoch has millisecond resolution across processes, and an
 * agent's redials are hundreds of milliseconds apart (equal epochs fall back
 * to the token order).
 */
async function accept(instance: Instance, agent: string): Promise<AnyHolder> {
  await new Promise((resolve) => setTimeout(resolve, 2));
  const token = `tok-${randomUUID().slice(0, 8)}`;
  const presence = instance.presence as unknown as {
    nextAgentPresenceEpoch?: () => number;
    createAgentPresenceHolder: (...args: unknown[]) => AnyHolder;
  };
  const epoch = presence.nextAgentPresenceEpoch?.();
  return presence.createAgentPresenceHolder(agent, instance.id, token, epoch);
}

async function leaseToken(agent: string): Promise<string | null> {
  return (await A.presence.readAgentPresence(agent))?.connectionToken ?? null;
}

/** Make the next `count` eval calls on `instance`'s Redis client fail. */
function failNextEvals(instance: Instance, count: number): void {
  const client = instance.redis.getRedis()!;
  const spy = vi.spyOn(client, 'eval');
  for (let i = 0; i < count; i += 1) spy.mockRejectedValueOnce(new Error('injected Redis error'));
}

const WRITTEN = ['written', 'created', 'refreshed'];

describe('W2a review findings against real Redis', () => {
  let B: Instance;

  beforeAll(async () => {
    expect(A.redis.getRedis()).toBeTruthy();
    B = await loadInstance();
    expect(B.id).not.toBe(A.id);
  });

  afterAll(async () => {
    await B.redis.closeRedis?.();
  });

  it('finding 1: B opens after A, B\'s first Redis call fails, A keeps renewing: B still takes the lease and A is superseded', async () => {
    const agent = agentId('f1');
    const a = await accept(A, agent);
    expect(WRITTEN).toContain(await a.renew());
    const b = await accept(B, agent);
    failNextEvals(B, 1);
    expect(await b.renew()).toBe('error');

    const answers: string[] = [];
    for (let round = 0; round < 3; round += 1) {
      answers.push(`A:${await a.renew()}`, `B:${await b.renew()}`);
    }

    expect(await leaseToken(agent)).toBe(b.connectionToken);
    expect(answers).toContain('A:superseded');
    expect(answers.filter((x) => x.startsWith('B:')).every((x) => WRITTEN.includes(x.slice(2)))).toBe(true);
  });

  it('finding 2: A then B, B owns the lease, Redis is flushed, A\'s pong lands first: B is not closed and wins', async () => {
    const agent = agentId('f2');
    const a = await accept(A, agent);
    const b = await accept(B, agent);
    expect(WRITTEN).toContain(await a.renew());
    expect(WRITTEN).toContain(await b.renew());
    const client = A.redis.getRedis()!;
    const keys = await client.keys(`agent-presence*${agent}`);
    if (keys.length > 0) await client.del(...keys); // a flush, for this agent's keys

    await a.renew(); // the older socket's pong lands first
    const bAnswer = await b.renew();
    const aAnswer = await a.renew();

    expect(WRITTEN).toContain(bAnswer);
    expect(aAnswer).toBe('superseded');
    expect(await leaseToken(agent)).toBe(b.connectionToken);
  });

  it('finding 4: A accepted first stalls in authorization, B accepted later installs first: A never out-ranks B', async () => {
    const agent = agentId('f4');
    const a = await accept(A, agent); // accepted first, then stalls
    const b = await accept(B, agent); // accepted later, opens first
    expect(WRITTEN).toContain(await b.renew());

    const aFirst = await a.renew(); // A finally finishes authorization
    const bNext = await b.renew();

    expect(aFirst).toBe('superseded');
    expect(WRITTEN).toContain(bNext);
    expect(await leaseToken(agent)).toBe(b.connectionToken);
  });

  it('finding 5: one process, B replaces A, B\'s first Redis call fails: B\'s next renew takes the lease from dead A, and B\'s close may write offline', async () => {
    const agent = agentId('f5');
    const a = await accept(A, agent);
    expect(WRITTEN).toContain(await a.renew());
    const b = await accept(A, agent); // same process: the local replacement
    failNextEvals(A, 1);
    expect(await b.renew()).toBe('error');

    const bPong = await b.renew();
    expect(WRITTEN).toContain(bPong);
    expect(await leaseToken(agent)).toBe(b.connectionToken);
    // A was replaced and closed on this process; its release runs.
    await a.release();
    // B's close: the release must allow the offline write (cleared/absent).
    expect(['cleared', 'absent']).toContain(await b.release());
  });

  it('finding 5 (latch): B released, then A\'s queued renew and its release: the renew answers released and A\'s dead lease is never written', async () => {
    const agent = agentId('f5-latch');
    const a = await accept(A, agent);
    expect(WRITTEN).toContain(await a.renew());
    const b = await accept(A, agent);
    expect(WRITTEN).toContain(await b.renew());
    await b.release();
    // A pong had queued a renew on A when A was released (its replacement or
    // its close): the renew still queued must not write.
    const queued = a.renew();
    const released = a.release();
    const writes: string[] = [];
    writes.push(await queued);
    await released;

    expect(writes).toEqual(['released']);
    expect(await leaseToken(agent)).toBeNull();
  });
});
