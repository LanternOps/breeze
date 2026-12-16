/**
 * Real-Redis coverage for #13656 W2a: agent presence leases ordered by an
 * epoch fixed when the socket is accepted, fenced close side effects (the
 * displaced list), and the live-instance registry.
 *
 * Two logical API instances run in this one process. Instance A is the module
 * graph this file imports statically; a fresh module graph (vi.resetModules)
 * stands in for instance B, with its own INSTANCE_ID and its own Redis client
 * against the same Redis (the pattern of agentCommandRelayShards).
 *
 * The socket lifecycle in routes/agentWs.ts drives one presence holder per
 * socket: `renew()` at open and on every pong and heartbeat, `release()` from
 * the close and error handlers, which write the device offline only when
 * `release()` answers `cleared` or `absent` (agentWs.test.ts pins that gate).
 * These tests drive the holders directly, so each assertion is about what
 * Redis holds. A holder is created when its socket is accepted (that fixes
 * its epoch), so creation order is accept order; accepts are spaced 2 ms
 * apart, as an agent's redials are (the epoch has millisecond resolution
 * across processes).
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
const presenceKey = (id: string) => `agent-presence:${id}`;

/** A socket accepted now on `instance`. */
async function holder(instance: Instance, agent: string, token = `tok-${randomUUID().slice(0, 8)}`) {
  await new Promise((resolve) => setTimeout(resolve, 2));
  const epoch = instance.presence.nextAgentPresenceEpoch();
  return { token, h: instance.presence.createAgentPresenceHolder(agent, instance.id, token, epoch) };
}

const WRITTEN = ['created', 'refreshed'];

async function displaced(agent: string): Promise<string[]> {
  return (await redisA.getRedis()!.smembers(A.presence.agentPresenceDisplacedKey(agent))).sort();
}

/** Delay the next EVAL of `instance`'s Redis client by `ms`, so a call is in flight. */
function delayNextEval(instance: Instance, ms: number) {
  const client = instance.redis.getRedis()!;
  const original = client.eval.bind(client);
  let used = false;
  return vi.spyOn(client, 'eval').mockImplementation(((...args: Parameters<typeof client.eval>) => {
    if (used) return original(...args);
    used = true;
    return new Promise((resolve) => setTimeout(resolve, ms)).then(() => original(...args));
  }) as typeof client.eval);
}

async function leaseValue(agent: string): Promise<Record<string, unknown> | null> {
  const raw = await redisA.getRedis()!.get(presenceKey(agent));
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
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

describe('epoch-fenced lease writes (W2a task 1)', () => {
  it('a refresh from a lower epoch returns superseded and writes nothing; equal epochs fall back to the token order', async () => {
    const agent = agentId('lower');
    const newer = { instanceId: B.id, connectionToken: 'tok-m', epoch: 7 };
    await expect(B.presence.writeAgentPresenceFenced(agent, newer)).resolves.toBe('created');

    await expect(A.presence.writeAgentPresenceFenced(agent, { instanceId: A.id, connectionToken: 'tok-older', epoch: 6 }))
      .resolves.toBe('superseded');
    // Equal epoch: the larger token ranks higher, deterministically on both sides.
    await expect(A.presence.writeAgentPresenceFenced(agent, { instanceId: A.id, connectionToken: 'tok-a', epoch: 7 }))
      .resolves.toBe('superseded');
    expect(await leaseValue(agent)).toEqual(newer);
    const tied = { instanceId: A.id, connectionToken: 'tok-z', epoch: 7 };
    await expect(A.presence.writeAgentPresenceFenced(agent, tied)).resolves.toBe('created');
    expect(await leaseValue(agent)).toEqual(tied);
  });

  it('re-acquire succeeds when the key is absent or holds a lower epoch; the owner refreshes', async () => {
    const agent = agentId('reacquire');
    const first = await holder(A, agent);
    await expect(first.h.renew()).resolves.toBe('created');
    const second = await holder(B, agent);
    expect(second.h.epoch).toBeGreaterThan(first.h.epoch);
    await expect(second.h.renew()).resolves.toBe('created');
    expect(await leaseValue(agent)).toEqual({ instanceId: B.id, connectionToken: second.token, epoch: second.h.epoch });

    // The owner's own refresh extends the TTL.
    await redisA.getRedis()!.pexpire(presenceKey(agent), 1_000);
    await expect(second.h.renew()).resolves.toBe('refreshed');
    expect(await redisA.getRedis()!.pttl(presenceKey(agent))).toBeGreaterThan(1_000);

    // The lease expired (owner gone): an absent key is taken.
    await redisA.getRedis()!.del(presenceKey(agent));
    await expect(second.h.renew()).resolves.toBe('created');
  });

  it('the lease keeps the microsecond epoch exactly (the script never re-encodes the value)', async () => {
    const agent = agentId('precision');
    const lease = { instanceId: A.id, connectionToken: 'tok-p', epoch: 1_765_843_200_000_123 };
    await expect(A.presence.writeAgentPresenceFenced(agent, lease)).resolves.toBe('created');
    expect(await leaseValue(agent)).toEqual(lease);
    await expect(A.presence.writeAgentPresenceFenced(agent, { ...lease, connectionToken: 'tok-q', epoch: lease.epoch - 1 }))
      .resolves.toBe('superseded');
  });

  it('a socket whose first write failed still wins over an older socket at its next pong', async () => {
    const agent = agentId('initial-fail');
    const older = await holder(A, agent);
    await expect(older.h.renew()).resolves.toBe('created');

    const newer = await holder(B, agent);
    const spy = failNextEvals(B, 1);
    await expect(newer.h.renew()).resolves.toBe('error');
    spy.mockRestore();
    // The older socket keeps its lease meanwhile.
    await expect(older.h.renew()).resolves.toBe('refreshed');
    expect((await leaseValue(agent))?.connectionToken).toBe(older.token);

    await expect(newer.h.renew()).resolves.toBe('created');
    expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
    await expect(older.h.renew()).resolves.toBe('superseded');
    expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
  });

  it('a registry miss never lets a lower epoch take the lease', async () => {
    const agent = agentId('registry-miss');
    const older = await holder(A, agent);
    const newer = await holder(B, agent);
    await expect(older.h.renew()).resolves.toBe('created');
    await expect(newer.h.renew()).resolves.toBe('created');
    // B is not in the registry at all (no owner key): it may be alive behind a
    // Redis blip, so its absence proves nothing.
    expect(await A.registry.readInstanceLiveness(B.id)).toBe(false);

    await expect(older.h.renew()).resolves.toBe('superseded');
    expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
  });

  it('a lease without epoch (written by an old process) is treated as epoch 0 and listed when displaced', async () => {
    const agent = agentId('legacy');
    await A.presence.setAgentPresence(agent, { instanceId: 'old-process', connectionToken: 'tok-legacy' });

    const socket = await holder(A, agent);
    await expect(socket.h.renew()).resolves.toBe('created');
    expect(await leaseValue(agent)).toEqual({ instanceId: A.id, connectionToken: socket.token, epoch: socket.h.epoch });
    expect(await displaced(agent)).toEqual(['tok-legacy']);
    // Old readers still find the fields they read.
    expect(await A.presence.readAgentPresence(agent)).toMatchObject({ instanceId: A.id, connectionToken: socket.token });
  });

  it('finding 2 / finding 8: no key loss can reorder: after a flush the older socket\'s pong lands first and still loses', async () => {
    const agent = agentId('flush');
    const older = await holder(A, agent);
    const newer = await holder(B, agent);
    await expect(older.h.renew()).resolves.toBe('created');
    await expect(newer.h.renew()).resolves.toBe('created');
    await redisA.getRedis()!.del(presenceKey(agent), A.presence.agentPresenceDisplacedKey(agent));

    await expect(older.h.renew()).resolves.toBe('created'); // the empty key is taken
    await expect(newer.h.renew()).resolves.toBe('created'); // and taken back by rank
    await expect(older.h.renew()).resolves.toBe('superseded');
    expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
    await expect(newer.h.renew()).resolves.toBe('refreshed');
  });

  it('a write over another connection\'s lease lists its token; that connection\'s own release or write takes it off', async () => {
    const agent = agentId('displaced-list');
    const older = await holder(A, agent);
    const newer = await holder(B, agent);
    await expect(older.h.renew()).resolves.toBe('created');
    await expect(newer.h.renew()).resolves.toBe('created');
    expect(await displaced(agent)).toEqual([older.token]);
    // Both keys carry the lease TTL.
    expect(await redisA.getRedis()!.pttl(A.presence.agentPresenceDisplacedKey(agent))).toBeGreaterThan(80_000);

    await expect(older.h.release()).resolves.toBe('not_owner');
    expect(await displaced(agent)).toEqual([]);
  });

  it('clearAgentPresenceUnfenced, refreshAgentPresence and the epoch counter no longer exist', async () => {
    const mod = await import('../../services/agentPresence');
    expect('clearAgentPresenceUnfenced' in mod).toBe(false);
    expect('refreshAgentPresence' in mod).toBe(false);
    expect('takeAgentPresenceEpoch' in mod).toBe(false);
    expect('agentPresenceEpochKey' in mod).toBe(false);
  });
});

describe('fenced close side effects (W2a task 1b)', () => {
  it("a superseded socket's close on A does not write offline while the lease names B", async () => {
    const agent = agentId('close-superseded');
    const onA = await holder(A, agent);
    const onB = await holder(B, agent);
    await expect(onA.h.renew()).resolves.toBe('created');
    await expect(onB.h.renew()).resolves.toBe('created');

    await expect(onA.h.release()).resolves.toBe('not_owner');
    expect((await leaseValue(agent))?.connectionToken).toBe(onB.token);
    // A released socket never takes the lease back.
    await expect(onA.h.renew()).resolves.toBe('released');
    expect((await leaseValue(agent))?.connectionToken).toBe(onB.token);
  });

  it("the last socket's close still writes offline", async () => {
    const agent = agentId('close-last');
    const onA = await holder(A, agent);
    const onB = await holder(B, agent);
    await expect(onA.h.renew()).resolves.toBe('created');
    await expect(onB.h.renew()).resolves.toBe('created');
    await expect(onA.h.release()).resolves.toBe('not_owner');

    await expect(onB.h.release()).resolves.toBe('cleared');
    expect(await leaseValue(agent)).toBeNull();
  });

  it('finding 3: the newer socket closes while the older one it displaced is still open: displaced (no offline); the older socket\'s close then answers absent', async () => {
    const agent = agentId('close-newer-first');
    const older = await holder(A, agent);
    const newer = await holder(B, agent);
    await expect(older.h.renew()).resolves.toBe('created');
    await expect(newer.h.renew()).resolves.toBe('created');

    // The older socket may still be live (its next pong would find it
    // superseded): the newer socket's close must not write offline.
    await expect(newer.h.release()).resolves.toBe('displaced');
    expect(await leaseValue(agent)).toBeNull();
    // If the older socket is live, its pong takes the empty key back ...
    // ... and if it is a half-open leftover, its own close writes offline.
    await expect(older.h.release()).resolves.toBe('absent');
    expect(await displaced(agent)).toEqual([]);
  });

  it('a close after this socket\'s lease expired still writes offline (absent: the single-process half-open case)', async () => {
    const agent = agentId('close-expired');
    const socket = await holder(A, agent);
    await expect(socket.h.renew()).resolves.toBe('created');
    await redisA.getRedis()!.del(presenceKey(agent));
    await expect(socket.h.release()).resolves.toBe('absent');
  });

  it('an older socket that still holds the lease while the newer socket\'s first write failed clears it (the newer one re-takes it at its next pong)', async () => {
    const agent = agentId('close-before-newer-write');
    const older = await holder(A, agent);
    await expect(older.h.renew()).resolves.toBe('created');
    const newer = await holder(B, agent);
    const spy = failNextEvals(B, 1);
    await expect(newer.h.renew()).resolves.toBe('error');
    spy.mockRestore();

    // Redis still names the older socket, so its close is a normal last close
    // (the newer socket owes an online repair, which its next write pays).
    await expect(older.h.release()).resolves.toBe('cleared');
    await expect(newer.h.renew()).resolves.toBe('created');
    expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
  });

  it('a close during a Redis outage leaves the offline flip to the offline detector', async () => {
    const agent = agentId('close-outage');
    const onA = await holder(A, agent);
    await expect(onA.h.renew()).resolves.toBe('created');

    const spy = failNextEvals(A, 1);
    await expect(onA.h.release()).resolves.toBe('error');
    spy.mockRestore();
    vi.spyOn(A.redis, 'getRedis').mockReturnValueOnce(null);
    await expect(A.presence.clearAgentPresence(agent, onA.token)).resolves.toBe('error');
  });

  it('a release waits for a renew still in flight, so a closed socket never leaves its lease behind', async () => {
    const agent = agentId('close-in-flight');
    const socket = await holder(A, agent);
    const spy = delayNextEval(A, 50);
    const renewing = socket.h.renew();
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    const released = socket.h.release();
    await expect(renewing).resolves.toBe('created');
    await expect(released).resolves.toBe('cleared');
    expect(await leaseValue(agent)).toBeNull();
  });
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
      const older = await holder(A, agent);
      await expect(older.h.renew()).resolves.toBe('created');
      const newer = await holder(B, agent);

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
          const result = await target.h.renew();
          spy?.mockRestore();
          if (inject) {
            expect(result).toBe('error');
            errorRound = round;
            continue;
          }
          if (side === 'newer') {
            expect(WRITTEN).toContain(result);
            newerWroteAt ??= round;
          } else if (newerWroteAt !== null) {
            // Once the newer socket has written, the older one is superseded at
            // its next renew, and its socket closes (the lifecycle's 4042).
            expect(result).toBe('superseded');
            olderClosed = true;
          } else {
            expect(WRITTEN).toContain(result);
          }
          leaseHistory.push(String((await leaseValue(agent))?.connectionToken));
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
      expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
    }, 30_000);
  }
});
