/**
 * Real-Redis coverage for #13656 W2a: agent presence leases ordered by a
 * per-agent epoch, fenced close side effects, and the live-instance registry.
 *
 * Two logical API instances run in this one process. Instance A is the module
 * graph this file imports statically; a fresh module graph (vi.resetModules)
 * stands in for instance B, with its own INSTANCE_ID and its own Redis client
 * against the same Redis (the pattern of agentCommandRelayShards).
 *
 * The socket lifecycle in routes/agentWs.ts drives one presence holder per
 * socket: `renew()` at open and on every pong and heartbeat, `release()` from
 * the close and error handlers, which write the device offline only when
 * `release()` answers `cleared` (agentWs.test.ts pins that gate). These tests
 * drive the holders directly, so each assertion is about what Redis holds.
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

function holder(instance: Instance, agent: string, token = `tok-${randomUUID().slice(0, 8)}`) {
  return { token, h: instance.presence.createAgentPresenceHolder(agent, instance.id, token) };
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
  it('a refresh from a lower epoch returns superseded and writes nothing', async () => {
    const agent = agentId('lower');
    const newer = { instanceId: B.id, connectionToken: 'tok-newer', epoch: 7 };
    await expect(B.presence.writeAgentPresenceFenced(agent, newer)).resolves.toBe('written');

    await expect(A.presence.writeAgentPresenceFenced(agent, { instanceId: A.id, connectionToken: 'tok-older', epoch: 6 }))
      .resolves.toBe('superseded');
    // Equal epoch with another token is not newer either.
    await expect(A.presence.writeAgentPresenceFenced(agent, { instanceId: A.id, connectionToken: 'tok-other', epoch: 7 }))
      .resolves.toBe('superseded');
    expect(await leaseValue(agent)).toEqual(newer);
  });

  it('re-acquire succeeds when the key is absent or holds a lower epoch', async () => {
    const agent = agentId('reacquire');
    const first = { instanceId: A.id, connectionToken: 'tok-1', epoch: (await A.presence.takeAgentPresenceEpoch(agent))! };
    await expect(A.presence.writeAgentPresenceFenced(agent, first)).resolves.toBe('written');
    expect(await leaseValue(agent)).toEqual(first);

    const second = { instanceId: B.id, connectionToken: 'tok-2', epoch: (await B.presence.takeAgentPresenceEpoch(agent))! };
    expect(second.epoch).toBeGreaterThan(first.epoch);
    await expect(B.presence.writeAgentPresenceFenced(agent, second)).resolves.toBe('written');
    expect(await leaseValue(agent)).toEqual(second);

    // The owner's own refresh extends the TTL.
    await redisA.getRedis()!.pexpire(presenceKey(agent), 1_000);
    await expect(B.presence.writeAgentPresenceFenced(agent, second)).resolves.toBe('written');
    expect(await redisA.getRedis()!.pttl(presenceKey(agent))).toBeGreaterThan(1_000);

    // The lease expired (owner gone): an absent key is taken.
    await redisA.getRedis()!.del(presenceKey(agent));
    const { h } = holder(A, agent);
    await expect(h.renew()).resolves.toBe('written');
  });

  it('a socket whose initial write failed still wins over an older socket at its first pong', async () => {
    const agent = agentId('initial-fail');
    const older = holder(A, agent);
    await expect(older.h.renew()).resolves.toBe('written');

    const newer = holder(B, agent);
    // The epoch is taken; the lease write after it fails.
    const spy = failNextEvals(B, 1, 1);
    await expect(newer.h.renew()).resolves.toBe('error');
    spy.mockRestore();
    expect(newer.h.epoch).not.toBeNull();
    // The older socket keeps its lease meanwhile.
    await expect(older.h.renew()).resolves.toBe('written');
    expect((await leaseValue(agent))?.connectionToken).toBe(older.token);

    // The newer socket's first pong.
    await expect(newer.h.renew()).resolves.toBe('written');
    expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
    await expect(older.h.renew()).resolves.toBe('superseded');
    expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
  });

  it('a socket whose epoch could not be taken at open takes one at its next pong', async () => {
    const agent = agentId('epoch-fail');
    const socket = holder(A, agent);
    const spy = failNextEvals(A, 1);
    await expect(socket.h.renew()).resolves.toBe('error');
    spy.mockRestore();
    expect(socket.h.epoch).toBeNull();
    await expect(socket.h.renew()).resolves.toBe('written');
    expect(socket.h.epoch).toBeGreaterThan(0);
  });

  it('a registry miss never lets a lower epoch take the lease', async () => {
    const agent = agentId('registry-miss');
    const older = holder(A, agent);
    const newer = holder(B, agent);
    await expect(older.h.renew()).resolves.toBe('written');
    await expect(newer.h.renew()).resolves.toBe('written');
    // B is not in the registry at all (no owner key): it may be alive behind a
    // Redis blip, so its absence proves nothing.
    expect(await A.registry.readInstanceLiveness(B.id)).toBe(false);

    await expect(older.h.renew()).resolves.toBe('superseded');
    expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
  });

  it('a lease without epoch (written by an old process) is treated as epoch 0', async () => {
    const agent = agentId('legacy');
    await A.presence.setAgentPresence(agent, { instanceId: 'old-process', connectionToken: 'tok-legacy' });
    await expect(A.presence.writeAgentPresenceFenced(agent, { instanceId: A.id, connectionToken: 'tok-zero', epoch: 0 }))
      .resolves.toBe('superseded');

    const socket = holder(A, agent);
    await expect(socket.h.renew()).resolves.toBe('written');
    expect(await leaseValue(agent)).toEqual({ instanceId: A.id, connectionToken: socket.token, epoch: socket.h.epoch });
    // Old readers still find the fields they read.
    expect(await A.presence.readAgentPresence(agent)).toMatchObject({ instanceId: A.id, connectionToken: socket.token });
  });

  it('the epoch counter carries a TTL that every lease write refreshes, and a lost counter still yields a newer epoch', async () => {
    const agent = agentId('counter');
    const redis = redisA.getRedis()!;
    const epochKey = A.presence.agentPresenceEpochKey(agent);
    const first = holder(A, agent);
    await expect(first.h.renew()).resolves.toBe('written');
    expect(await redis.pttl(epochKey)).toBeGreaterThan(A.presence.AGENT_PRESENCE_EPOCH_TTL_MS - 60_000);

    await redis.pexpire(epochKey, 5_000);
    await expect(first.h.renew()).resolves.toBe('written');
    expect(await redis.pttl(epochKey)).toBeGreaterThan(A.presence.AGENT_PRESENCE_EPOCH_TTL_MS - 60_000);

    // The counter is gone while the lease is held: the next socket must still
    // come out newer than the holder, or it would close itself as superseded.
    await redis.del(epochKey);
    const next = holder(B, agent);
    await expect(next.h.renew()).resolves.toBe('written');
    expect(next.h.epoch).toBeGreaterThan(first.h.epoch!);
  });

  it('a counter lost together with the lease (a flush) never lets the older socket displace the newer', async () => {
    const agent = agentId('flush');
    // Earlier sockets for this agent have raised the counter.
    await redisA.getRedis()!.set(A.presence.agentPresenceEpochKey(agent), 5);
    const older = holder(A, agent);
    await expect(older.h.renew()).resolves.toBe('written');
    await redisA.getRedis()!.del(presenceKey(agent), A.presence.agentPresenceEpochKey(agent));

    const newer = holder(B, agent);
    await expect(newer.h.renew()).resolves.toBe('written');
    // The restarted counter hands the newer socket a LOWER epoch than the older one's.
    expect(newer.h.epoch).toBeLessThan(older.h.epoch!);
    // The older socket's cached epoch is above the restarted counter: order unknown, so it yields.
    await expect(older.h.renew()).resolves.toBe('superseded');
    expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
    await expect(newer.h.renew()).resolves.toBe('written');
  });

  it('a lone socket that survived a flush takes its lease back and restores the counter', async () => {
    const agent = agentId('flush-alone');
    const socket = holder(A, agent);
    await expect(socket.h.renew()).resolves.toBe('written');
    await redisA.getRedis()!.del(presenceKey(agent), A.presence.agentPresenceEpochKey(agent));

    await expect(socket.h.renew()).resolves.toBe('written');
    const next = holder(B, agent);
    await expect(next.h.renew()).resolves.toBe('written');
    expect(next.h.epoch).toBeGreaterThan(socket.h.epoch!);
  });

  it('an epoch taken after open never displaces a lease another socket holds, and takes an empty key', async () => {
    const agent = agentId('late-epoch');
    // `late` opened first, but its epoch could not be taken at open.
    const late = holder(A, agent);
    const spy = failNextEvals(A, 1);
    await expect(late.h.renew()).resolves.toBe('error');
    spy.mockRestore();
    // A socket that opened after it holds the lease.
    const later = holder(B, agent);
    await expect(later.h.renew()).resolves.toBe('written');

    // Its late epoch is higher, but its order is unknown: it does not displace, and does not close.
    await expect(late.h.renew()).resolves.toBe('deferred');
    expect(late.h.epoch).toBeGreaterThan(later.h.epoch!);
    expect((await leaseValue(agent))?.connectionToken).toBe(later.token);
    await expect(later.h.renew()).resolves.toBe('written');

    // Once the key is empty (the other socket closed), it takes it.
    await expect(later.h.release()).resolves.toBe('cleared');
    await expect(late.h.renew()).resolves.toBe('written');
    expect((await leaseValue(agent))?.connectionToken).toBe(late.token);
  });

  it('clearAgentPresenceUnfenced no longer exists', async () => {
    const mod = await import('../../services/agentPresence');
    expect('clearAgentPresenceUnfenced' in mod).toBe(false);
    expect('refreshAgentPresence' in mod).toBe(false);
  });
});

describe('fenced close side effects (W2a task 1b)', () => {
  it("a superseded socket's close on A does not write offline while the lease names B", async () => {
    const agent = agentId('close-superseded');
    const onA = holder(A, agent);
    const onB = holder(B, agent);
    await expect(onA.h.renew()).resolves.toBe('written');
    await expect(onB.h.renew()).resolves.toBe('written');

    // `cleared` is the only answer on which the close handler writes offline.
    await expect(onA.h.release()).resolves.toBe('not_owner');
    expect((await leaseValue(agent))?.connectionToken).toBe(onB.token);
    // A released socket never takes the lease back.
    await expect(onA.h.renew()).resolves.toBe('released');
    expect((await leaseValue(agent))?.connectionToken).toBe(onB.token);
  });

  it("the last socket's close still writes offline", async () => {
    const agent = agentId('close-last');
    const onA = holder(A, agent);
    const onB = holder(B, agent);
    await expect(onA.h.renew()).resolves.toBe('written');
    await expect(onB.h.renew()).resolves.toBe('written');
    await expect(onA.h.release()).resolves.toBe('not_owner');

    await expect(onB.h.release()).resolves.toBe('cleared');
    expect(await leaseValue(agent)).toBeNull();
  });

  it('a close after this socket\'s lease expired still writes offline (absent: the single-process half-open case)', async () => {
    const agent = agentId('close-expired');
    const socket = holder(A, agent);
    await expect(socket.h.renew()).resolves.toBe('written');
    // The lease (90 s) lapsed before the close ran (pong timeout plus the close handshake timeout).
    await redisA.getRedis()!.del(presenceKey(agent));
    await expect(socket.h.release()).resolves.toBe('absent');
  });

  it('an older socket that still holds the lease while the newer socket\'s first write failed clears it (the newer one re-takes it at its next pong)', async () => {
    const agent = agentId('close-before-newer-write');
    const older = holder(A, agent);
    await expect(older.h.renew()).resolves.toBe('written');
    const newer = holder(B, agent);
    const spy = failNextEvals(B, 1, 1);
    await expect(newer.h.renew()).resolves.toBe('error');
    spy.mockRestore();

    // Redis still names the older socket, so its close is a normal last close.
    await expect(older.h.release()).resolves.toBe('cleared');
    await expect(newer.h.renew()).resolves.toBe('written');
    expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
  });

  it('a close during a Redis outage leaves the offline flip to the offline detector', async () => {
    const agent = agentId('close-outage');
    const onA = holder(A, agent);
    await expect(onA.h.renew()).resolves.toBe('written');

    const spy = failNextEvals(A, 1);
    await expect(onA.h.release()).resolves.toBe('error');
    spy.mockRestore();
    // No Redis client at all is the same answer.
    vi.spyOn(A.redis, 'getRedis').mockReturnValueOnce(null);
    await expect(A.presence.clearAgentPresence(agent, onA.token)).resolves.toBe('error');
  });

  it('a release waits for a renew still in flight, so a closed socket never leaves its lease behind', async () => {
    const agent = agentId('close-in-flight');
    const socket = holder(A, agent);
    const renewing = socket.h.renew();
    const released = socket.h.release();
    await expect(renewing).resolves.toBe('written');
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

  for (const seed of [1, 2, 3, 4, 5]) {
    it(`two overlapping sockets on two instances: the lease converges to the newer within one ping interval and never flaps (seed ${seed})`, async () => {
      const rand = mulberry32(seed);
      const agent = agentId(`converge-${seed}`);
      const older = holder(A, agent);
      await expect(older.h.renew()).resolves.toBe('written');
      const newer = holder(B, agent);

      const ROUNDS = 100;
      const errorRound = Math.floor(rand() * ROUNDS);
      const errorOnNewer = rand() < 0.5;
      // Round 0 is the newer socket's open.
      let newerWroteAt: number | null = null;
      const leaseHistory: string[] = [];

      for (let round = 0; round < ROUNDS; round += 1) {
        const order = rand() < 0.5 ? (['older', 'newer'] as const) : (['newer', 'older'] as const);
        for (const side of order) {
          const target = side === 'older' ? older : newer;
          const inject = round === errorRound && (side === 'newer') === errorOnNewer;
          const spy = inject ? failNextEvals(side === 'older' ? A : B, 1) : null;
          const result = await target.h.renew();
          spy?.mockRestore();
          if (inject) {
            expect(result).toBe('error');
            continue;
          }
          if (side === 'newer') {
            expect(result).toBe('written');
            newerWroteAt ??= round;
          } else if (newerWroteAt !== null) {
            // Once the newer socket has written, every older renew is superseded:
            // within one ping interval, and never back.
            expect(result).toBe('superseded');
          } else {
            expect(result).toBe('written');
          }
          const lease = await leaseValue(agent);
          leaseHistory.push(String(lease?.connectionToken));
        }
      }

      expect(newerWroteAt).not.toBeNull();
      expect(newerWroteAt!).toBeLessThanOrEqual(1);
      // Never flaps: once the newer token appears, the older one never returns.
      const firstNewer = leaseHistory.indexOf(newer.token);
      expect(firstNewer).toBeGreaterThanOrEqual(0);
      expect(leaseHistory.slice(firstNewer).every((t) => t === newer.token)).toBe(true);
      expect((await leaseValue(agent))?.connectionToken).toBe(newer.token);
    }, 30_000);
  }
});
