/**
 * Two API processes over one real Redis (#13656 W2a): the lease converges to
 * the newer of two overlapping sockets, and the live-instance registry.
 * The socket lifecycle itself, with its database statements, is
 * agentPresenceLifecycle.integration.test.ts.
 *
 * Instance A is the module graph this file imports statically; a fresh module
 * graph (vi.resetModules) stands in for instance B, with its own INSTANCE_ID
 * and its own Redis client against the same Redis (the pattern of
 * agentCommandRelayShards).
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/agentPresenceFencing.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import * as redisA from '../../services/redis';
import * as presenceA from '../../services/agentPresence';
import * as registryA from '../../services/instanceRegistry';
import * as shardA from '../../services/agentCommandRelayShard';
import { INSTANCE_ID } from '../../services/instanceIdentity';

interface Instance {
  id: string;
  redis: typeof import('../../services/redis');
  presence: typeof import('../../services/agentPresence');
  registry: typeof import('../../services/instanceRegistry');
  shard: typeof import('../../services/agentCommandRelayShard');
}

const A: Instance = { id: INSTANCE_ID, redis: redisA, presence: presenceA, registry: registryA, shard: shardA };

/** A second API process as far as presence and the registry can tell. Imports run one at a time (#11483). */
async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const identity = await import('../../services/instanceIdentity');
  const redis = await import('../../services/redis');
  const presence = await import('../../services/agentPresence');
  const registry = await import('../../services/instanceRegistry');
  const shard = await import('../../services/agentCommandRelayShard');
  return { id: identity.INSTANCE_ID, redis, presence, registry, shard };
}

// Namespaced per run so a shard sharing this Redis cannot collide (#3066).
const RUN = randomUUID().slice(0, 8);
const agentId = (label: string) => `agent-fence-${RUN}-${label}`;

/** A socket accepted now on `instance`. */
async function accept(instance: Instance, agent: string) {
  const socket = instance.presence.acceptAgentSocket();
  await instance.presence.fixAgentPresenceEpoch(socket);
  return { token: socket.connectionToken, renew: () => instance.presence.writeAgentPresenceFenced(agent, instance.id, socket) };
}

async function leaseToken(agent: string): Promise<string | undefined> {
  return (await presenceA.readAgentPresence(agent))?.connectionToken;
}

/** Fail the next `count` EVALs of `instance`'s Redis client, then pass through. */
function failNextEvals(instance: Instance, count = 1, skip = 0) {
  const client = instance.redis.getRedis()!;
  const original = client.eval.bind(client);
  let seen = 0;
  return vi.spyOn(client, 'eval').mockImplementation(((...args: Parameters<typeof client.eval>) => {
    seen += 1;
    if (seen > skip && seen <= skip + count) return Promise.reject(new Error('injected Redis error'));
    return original(...args);
  }) as typeof client.eval);
}

let B: Instance;

beforeAll(async () => {
  B = await loadInstance();
  expect(B.id).not.toBe(A.id);
  expect(B.redis.getRedis()).not.toBe(redisA.getRedis());
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const instance of [B, A]) {
    instance.registry.stopInstanceRegistry();
    await instance.redis.closeRedis();
  }
});

describe('live-instance registry (W2a task 2)', () => {
  async function register(instance: Instance): Promise<string> {
    const record = instance.registry.encodeInstanceRecord(randomUUID());
    await expect(instance.shard.acquireRelayShard(instance.id, record)).resolves.toBe('acquired');
    return record;
  }

  it('a registered instance is listed with slot, role, version and startedAt', async () => {
    await register(A);
    await register(B);

    const live = await A.registry.listLiveInstances();
    const byId = new Map(live.map((i) => [i.instanceId, i]));
    expect([...byId.keys()].sort()).toEqual([A.id, B.id].sort());
    for (const id of [A.id, B.id]) {
      const entry = byId.get(id)!;
      expect(entry.slot).toBeNull();
      expect(entry.role).toBe('all');
      expect(typeof entry.version).toBe('string');
      expect(Number.isNaN(Date.parse(entry.startedAt!))).toBe(false);
    }
    await expect(A.registry.readInstanceLiveness(B.id)).resolves.toBe(true);
  });

  it('an instance whose key expired is not live', async () => {
    await register(A);
    await register(B);
    await redisA.getRedis()!.pexpire(A.registry.instanceOwnerKey(B.id), 1);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect((await A.registry.listLiveInstances()).map((i) => i.instanceId)).toEqual([A.id]);
    await expect(A.registry.readInstanceLiveness(B.id)).resolves.toBe(false);
  });

  it('a second live all-role process raises breeze_api_unsupported_topology and logs once', async () => {
    // The gauge follows the verdict (instanceRegistry.test.ts pins that).
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const t0 = Date.now();
    const past = t0 + A.registry.UNSUPPORTED_TOPOLOGY_GRACE_MS;
    await register(A);
    await expect(A.registry.checkInstanceTopology(t0)).resolves.toBe('supported');

    await register(B);
    // Inside the grace a second record may be a crashed predecessor's key.
    await expect(A.registry.checkInstanceTopology(t0)).resolves.toBe('overlap');
    await expect(A.registry.checkInstanceTopology(past)).resolves.toBe('unsupported');
    await expect(A.registry.checkInstanceTopology(past + 10_000)).resolves.toBe('unsupported');
    // B sees the same registry.
    await expect(B.registry.checkInstanceTopology(t0)).resolves.toBe('overlap');
    await expect(B.registry.checkInstanceTopology(past)).resolves.toBe('unsupported');
    const topologyLogs = errors.mock.calls.filter((args) => String(args[0]).includes('unsupported topology'));
    // Once per process: A logged once, B once.
    expect(topologyLogs).toHaveLength(2);

    // Back to one all-role process: the verdict clears.
    await redisA.getRedis()!.del(A.registry.instanceOwnerKey(B.id));
    await expect(A.registry.checkInstanceTopology(past + 20_000)).resolves.toBe('supported');
  });

  it('an api-role process beside one all-role process is a supported topology', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await register(A);
    const previous = process.env.BREEZE_ROLE;
    process.env.BREEZE_ROLE = 'api';
    try {
      await register(B);
    } finally {
      if (previous === undefined) delete process.env.BREEZE_ROLE;
      else process.env.BREEZE_ROLE = previous;
    }
    const live = await A.registry.listLiveInstances();
    expect(live.find((i) => i.instanceId === B.id)?.role).toBe('api');
    await expect(A.registry.checkInstanceTopology()).resolves.toBe('supported');
    expect(errors.mock.calls.filter((args) => String(args[0]).includes('unsupported topology'))).toHaveLength(0);
  });
});

describe('two-instance convergence (W2a task 3)', () => {
  // Deterministic PRNG so a failure names its seed and replays.
  function mulberry32(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Finding 8: the injected error lands where it matters. `errorAt` counts the
  // renews in call order from the newer socket's open: 0 is the newer
  // socket's FIRST write (round zero), 1..5 the next renews of either socket.
  // Every position is run with three orderings.
  const ROUNDS = 30;
  const cases = [0, 1, 2, 3, 4, 5].flatMap((errorAt) => [1, 2, 3].map((seed) => ({ errorAt, seed })));
  for (const { errorAt, seed } of cases) {
    it(`two overlapping sockets on two instances converge to the newer within one round of the error and never flap (error at renew ${errorAt}, seed ${seed})`, async () => {
      const rand = mulberry32(seed);
      const agent = agentId(`converge-${errorAt}-${seed}`);
      const older = await accept(A, agent);
      expect((await older.renew()).result).toBe('created');
      const newer = await accept(B, agent);

      let call = 0;
      let errorRound: number | null = null;
      let newerWroteAt: number | null = null;
      let olderClosed = false;
      const leaseHistory: string[] = [];
      for (let round = 0; round < ROUNDS; round += 1) {
        // Round zero starts with the newer socket's open.
        const order = round === 0 || rand() < 0.5 ? (['newer', 'older'] as const) : (['older', 'newer'] as const);
        for (const side of order) {
          if (side === 'older' && olderClosed) continue;
          const target = side === 'older' ? older : newer;
          const inject = call === errorAt;
          call += 1;
          const spy = inject ? failNextEvals(side === 'older' ? A : B, 1) : null;
          const { result } = await target.renew();
          spy?.mockRestore();
          if (inject) {
            expect(result).toBe('error');
            errorRound = round;
            continue;
          }
          if (side === 'newer') {
            expect(['created', 'refreshed']).toContain(result);
            newerWroteAt ??= round;
          } else if (newerWroteAt !== null) {
            // Once the newer socket has written, the older one is superseded at
            // its next renew, and its socket closes (the lifecycle's 4042).
            expect(result).toBe('superseded');
            olderClosed = true;
          } else {
            expect(['created', 'refreshed']).toContain(result);
          }
          leaseHistory.push(String(await leaseToken(agent)));
        }
      }

      expect(errorRound).not.toBeNull();
      expect(newerWroteAt).not.toBeNull();
      // Within one round of the error (or at round zero when the error hit the older socket).
      expect(newerWroteAt!).toBeLessThanOrEqual(errorRound === 0 ? 1 : Math.max(errorRound!, 0) + 1);
      expect(olderClosed).toBe(true);
      // Never flaps: once the newer token appears, the older one never returns.
      const firstNewer = leaseHistory.indexOf(newer.token);
      expect(firstNewer).toBeGreaterThanOrEqual(0);
      expect(leaseHistory.slice(firstNewer).every((t) => t === newer.token)).toBe(true);
      expect(await leaseToken(agent)).toBe(newer.token);
    }, 30_000);
  }
});
