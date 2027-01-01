/**
 * Real-Redis, real-Postgres coverage for #13656 W2c: agent disconnects and
 * evictions reach every live API process, not only the one the presence lease
 * names, and a successful local close does not end the fan-out.
 *
 * Three logical API processes run in this one Node process. A is the module
 * graph this file imports statically; B and C are fresh module graphs
 * (vi.resetModules), each with its own INSTANCE_ID, its own agent socket map,
 * its own Redis clients and its own disconnect subscriber, against the same
 * Redis. The pattern is the two-graph one of
 * agentCommandRelayShards.integration.test.ts, extended to three.
 *
 * Each graph's routes/agentWs.ts registers its socket map with that graph's
 * services/localAgentSockets.ts, so routing and the subscriber of a graph
 * reach that graph's map. The eviction path still closes locally through the
 * relay's lazy import, which resolves to the NEWEST graph's socket map (see
 * wispOneShotDelivery.integration.test.ts), so evictions are issued from C.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/agentRoutingFanout.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { connect as connectTcp, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi, type Mock } from 'vitest';

import * as redisA from '../../services/redis';
import * as presenceA from '../../services/agentPresence';
import * as relayA from '../../services/agentCommandRelay';
import * as evictA from '../../services/agentCommandRelayEvict';
import * as routingA from '../../services/agentRouting';
import * as wsA from '../../routes/agentWs';
import * as dbA from '../../db';
import * as localA from '../../services/localAgentSockets';
import * as subscriberA from '../../services/agentDisconnectSubscriber';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { createOrganization, createPartner, createSite, createDevice, deviceAgentId } from './db-utils';
import { getTestDb } from './setup';
import { eq, sql } from 'drizzle-orm';
import { organizations as orgsTable } from '../../db/schema';

interface Instance {
  id: string;
  redis: typeof import('../../services/redis');
  presence: typeof import('../../services/agentPresence');
  relay: typeof import('../../services/agentCommandRelay');
  evict: typeof import('../../services/agentCommandRelayEvict');
  routing: typeof import('../../services/agentRouting');
  ws: typeof import('../../routes/agentWs');
  db: typeof import('../../db');
  local: typeof import('../../services/localAgentSockets');
  subscriber: typeof import('../../services/agentDisconnectSubscriber');
}

const A: Instance = {
  id: INSTANCE_ID, redis: redisA, presence: presenceA, relay: relayA, evict: evictA, routing: routingA, ws: wsA, db: dbA, local: localA,
  subscriber: subscriberA,
};

/** One import at a time, never in a Promise.all (#11483; see the shards suite). */
async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const identity = await import('../../services/instanceIdentity');
  const redis = await import('../../services/redis');
  const presence = await import('../../services/agentPresence');
  const relay = await import('../../services/agentCommandRelay');
  const evict = await import('../../services/agentCommandRelayEvict');
  const routing = await import('../../services/agentRouting');
  const ws = await import('../../routes/agentWs');
  const db = await import('../../db');
  const local = await import('../../services/localAgentSockets');
  const subscriber = await import('../../services/agentDisconnectSubscriber');
  return { id: identity.INSTANCE_ID, redis, presence, relay, evict, routing, ws, db, local, subscriber };
}

type FakeSocket = {
  readyState: number;
  send: Mock<(data: string) => void>;
  close: Mock<(code?: number, reason?: string) => void>;
};

function installSocket(instance: Instance, agentId: string): FakeSocket {
  const socket: FakeSocket = {
    readyState: 1, send: vi.fn<(data: string) => void>(), close: vi.fn<(code?: number, reason?: string) => void>(),
  };
  instance.ws.__installAgentSocketForTest(agentId, socket);
  return socket;
}

let B: Instance;
let C: Instance;

async function subscribed(instance: Instance): Promise<void> {
  await vi.waitFor(() => expect(instance.subscriber.isAgentDisconnectSubscriberUp()).toBe(true), { timeout: 15_000 });
}

beforeAll(async () => {
  A.subscriber.startAgentDisconnectSubscriber();
  B = await loadInstance();
  B.subscriber.startAgentDisconnectSubscriber();
  C = await loadInstance();
  C.subscriber.startAgentDisconnectSubscriber();
  for (const instance of [A, B, C]) await subscribed(instance);
  expect(new Set([A.id, B.id, C.id]).size).toBe(3);
});

async function closeInstance(instance: Instance): Promise<void> {
  instance.subscriber.stopAgentDisconnectSubscriber();
  await instance.relay.shutdownAgentCommandRelayQueue();
  await instance.redis.closeRedis();
}
afterAll(async () => {
  for (const instance of [C, B, A]) await closeInstance(instance);
});

async function seedOrgWithAgents(count: number): Promise<{ orgId: string; agentIds: string[] }> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const agentIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const device = await createDevice({ orgId: org.id, siteId: site.id });
    agentIds.push(await deviceAgentId(device.id));
  }
  return { orgId: org.id, agentIds };
}

describe('agent routing fan-out across three API processes (#13656 W2c)', () => {
  it('a disconnectWhere for an org closes that org\'s sockets on all three module graphs', async () => {
    const tenant = await seedOrgWithAgents(3);
    const other = await seedOrgWithAgents(1);
    const [agent1, agent2, agent3] = tenant.agentIds as [string, string, string];
    const onA = installSocket(A, agent1);
    const onB = installSocket(B, agent2);
    const onC = installSocket(C, agent3);
    // A superseded socket of agent3 that A never noticed: no lease names A for it.
    const staleOnA = installSocket(A, agent3);
    const otherOrgOnB = installSocket(B, other.agentIds[0]!);

    const result = await C.db.withSystemDbAccessContext(() =>
      C.routing.disconnectWhere([tenant.orgId], 4001, 'Tenant suspended'));

    expect(result).toEqual({ status: 'scheduled', agentCount: 3 });
    // C closed its own socket during the call; A and B close theirs from the fan-out after commit.
    expect(onC.close).toHaveBeenCalledWith(4001, 'Tenant suspended');
    await vi.waitFor(() => {
      expect(onA.close).toHaveBeenCalledWith(4001, 'Tenant suspended');
      expect(onB.close).toHaveBeenCalledWith(4001, 'Tenant suspended');
      expect(staleOnA.close).toHaveBeenCalledWith(4001, 'Tenant suspended');
    });
    expect(otherOrgOnB.close).not.toHaveBeenCalled();
    // C ignores its own message: one close for its socket, not two.
    expect(onC.close).toHaveBeenCalledTimes(1);
  });

  it('a disconnect issued inside a transaction that rolls back reaches no other process', async () => {
    const agent = `agent-fanout-${randomUUID()}`;
    const onB = installSocket(B, agent);

    await expect(C.db.withSystemDbAccessContext(async () => {
      C.routing.disconnect(agent, 4040, 'device moved to a different organization, reconnecting');
      throw new Error('roll back');
    })).rejects.toThrow('roll back');

    // A positive control on the same channel, sent after: once it lands, the
    // rolled-back one would have landed too.
    const control = `agent-fanout-${randomUUID()}`;
    const controlOnB = installSocket(B, control);
    C.routing.disconnect(control, 4040, 'control');
    await vi.waitFor(() => expect(controlOnB.close).toHaveBeenCalledWith(4040, 'control'));
    expect(onB.close).not.toHaveBeenCalled();
  });

  it('an eviction closed locally still reaches the lease owner and a third process holding a stale socket', async () => {
    const agent = `agent-fanout-${randomUUID()}`;
    const staleOnC = installSocket(C, agent);
    const ownerOnB = installSocket(B, agent);
    const staleOnA = installSocket(A, agent);
    await C.presence.setAgentPresence(agent, { instanceId: B.id, connectionToken: 'tok-b' });

    const outcomes = await C.evict.evictAgentSockets([{ agentId: agent, code: 4041, reason: 'quick support session ended' }]);

    expect(outcomes.get(agent)).toEqual({ status: 'closed', via: 'local' });
    expect(staleOnC.close).toHaveBeenCalledWith(4041, 'quick support session ended');
    await vi.waitFor(() => {
      expect(ownerOnB.close).toHaveBeenCalledWith(4041, 'quick support session ended');
      expect(staleOnA.close).toHaveBeenCalledWith(4041, 'quick support session ended');
    });
  });

  it('a disconnectWhere whose read fails inside a held context leaves that transaction usable', async () => {
    const tenant = await seedOrgWithAgents(1);
    const outcome = await C.db.withSystemDbAccessContext(async () => {
      // Not a uuid: the device read fails in Postgres.
      const result = await C.routing.disconnectWhere(['not-a-uuid'], 4001, 'Tenant suspended');
      const [row] = await C.db.db.select({ id: orgsTable.id }).from(orgsTable).where(eq(orgsTable.id, tenant.orgId));
      return { result, stillUsable: row?.id === tenant.orgId };
    });
    expect(outcome).toEqual({ result: { status: 'read_failed' }, stillUsable: true });
  });

  it('after Redis drops the subscriber connections, each process subscribes once and gets each message once', async () => {
    const admin = A.redis.getRedis()!;
    const agent = `agent-fanout-${randomUUID()}`;
    const onB = installSocket(B, agent);

    for (let round = 0; round < 3; round += 1) {
      // A, B and C's disconnect subscribers at least.
      expect(Number(await admin.client('KILL', 'TYPE', 'pubsub'))).toBeGreaterThanOrEqual(3);
      await vi.waitFor(() => {
        for (const instance of [A, B, C]) expect(instance.subscriber.isAgentDisconnectSubscriberUp()).toBe(false);
      }, { timeout: 5_000, interval: 1 });
      for (const instance of [A, B, C]) await subscribed(instance);
    }

    // One subscriber per process: none left over from a dropped connection.
    expect(await admin.pubsub('NUMSUB', A.evict.AGENT_DISCONNECT_CHANNEL)).toEqual([A.evict.AGENT_DISCONNECT_CHANNEL, 3]);
    C.routing.disconnect(agent, 4040, 'after reconnect');
    // Sent after it on the same channel: once the control has landed, a second
    // delivery of the first message would have landed too.
    await vi.waitFor(() => expect(onB.close).toHaveBeenCalled());
    const control = `agent-fanout-${randomUUID()}`;
    const controlOnB = installSocket(B, control);
    C.routing.disconnect(control, 4040, 'control');
    await vi.waitFor(() => expect(controlOnB.close).toHaveBeenCalled());
    expect(onB.close.mock.calls).toEqual([[4040, 'after reconnect']]);
  }, 60_000);
});

/** The epoch Redis gives a socket accepted on `instance` now. */
async function acceptEpoch(instance: Instance): Promise<number> {
  const socket = instance.presence.acceptAgentSocket();
  await instance.presence.fixAgentPresenceEpoch(socket);
  expect(socket.epoch).not.toBeNull();
  return socket.epoch!;
}

describe('a disconnect closes the sockets accepted before it, and only those (#13656 W2c)', () => {
  it.each([
    ['the Redis clock runs on', 0],
    // Epochs were handed out an hour ahead, then the clock stepped back to now.
    ['the Redis clock stepped back an hour after the old socket connected', 3_600],
  ])('%s: the old socket closes, a replacement accepted after it stays', async (_label, steppedBackSeconds) => {
    const redis = A.redis.getRedis()!;
    if (steppedBackSeconds > 0) {
      const [seconds] = await redis.time();
      await redis.set(presenceA.AGENT_PRESENCE_EPOCH_KEY, String((Number(seconds) + steppedBackSeconds) * 1_000_000), 'EX', 600);
    }
    const received: string[] = [];
    const capture = redis.duplicate({ commandTimeout: undefined });
    capture.on('message', (_channel: string, raw: string) => received.push(raw));
    await capture.subscribe(A.evict.AGENT_DISCONNECT_CHANNEL);
    try {
      const agent = `agent-fanout-${randomUUID()}`;
      const old = fakeWs();
      B.ws.registerConnection(agent, old, { partnerId: 'p', trustState: 'trusted', presenceEpoch: await acceptEpoch(B) });

      C.routing.disconnect(agent, 4041, 'Device decommissioned');
      await vi.waitFor(() => expect(old.close).toHaveBeenCalledWith(4041, 'Device decommissioned'));

      // The agent is back on B before a second, delayed copy of that message.
      const replacement = fakeWs();
      B.ws.registerConnection(agent, replacement, { partnerId: 'p', trustState: 'trusted', presenceEpoch: await acceptEpoch(B) });
      await vi.waitFor(() => expect(received.filter((raw) => raw.includes(agent))).toHaveLength(1));
      const raw = received.find((r) => r.includes(agent))!;
      expect(B.evict.handleAgentDisconnectBroadcast(raw, B.local.localAgentSockets())).toBe(0);
      expect(replacement.close).not.toHaveBeenCalled();
    } finally {
      await capture.quit();
      await redis.del(presenceA.AGENT_PRESENCE_EPOCH_KEY);
    }
  });

  it('when Redis gives no fence but still publishes, the disconnect closes the socket by agent id', async () => {
    const redis = A.redis.getRedis()!;
    const agent = `agent-fanout-${randomUUID()}`;
    const onB = fakeWs();
    B.ws.registerConnection(agent, onB, { partnerId: 'p', trustState: 'trusted', presenceEpoch: await acceptEpoch(B) });
    // A list where the counter belongs: the accept-order script fails, PUBLISH does not.
    await redis.del(presenceA.AGENT_PRESENCE_EPOCH_KEY);
    await redis.lpush(presenceA.AGENT_PRESENCE_EPOCH_KEY, 'not a counter');
    try {
      C.routing.disconnect(agent, 4041, 'Device decommissioned');
      await vi.waitFor(() => expect(onB.close).toHaveBeenCalledWith(4041, 'Device decommissioned'));
    } finally {
      await redis.del(presenceA.AGENT_PRESENCE_EPOCH_KEY);
    }
  });
});

function fakeWs() {
  const ws = { readyState: 1, send: vi.fn<(data: string) => void>(), close: vi.fn<(code?: number, reason?: string) => void>() };
  // As the ws library does: CLOSING inside close().
  ws.close.mockImplementation(() => { ws.readyState = 2; });
  return ws;
}

describe('the periodic re-check against real Postgres, with no broadcast (#13656 W2c)', () => {
  const hash = (n: number) => n.toString(16).padStart(64, '0');
  const ping = { id: 'cmd-recheck', type: 'network_ping', payload: { target: '192.0.2.1' } };
  let seq = 0;

  /** `count` devices of one org, each with an open socket on B. */
  async function connectDevices(count: number) {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const out: Array<{ id: string; agentId: string; ws: ReturnType<typeof fakeWs>; reconnect: () => ReturnType<typeof fakeWs> }> = [];
    for (let i = 0; i < count; i += 1) {
      const device = await createDevice({ orgId: org.id, siteId: site.id });
      const credentialTokenHash = hash(seq += 1);
      await getTestDb().execute(sql`UPDATE devices SET status = 'online', agent_token_hash = ${credentialTokenHash} WHERE id = ${device.id}::uuid`);
      const agentId = await deviceAgentId(device.id);
      const reconnect = () => {
        const ws = fakeWs();
        B.ws.registerConnection(agentId, ws, {
          partnerId: partner.id, trustState: 'trusted', credentialTokenHash,
          identity: { deviceId: device.id, orgId: org.id, siteId: site.id, partnerId: partner.id },
        });
        return ws;
      };
      out.push({ id: device.id, agentId, ws: reconnect(), reconnect });
    }
    return out;
  }
  /** One full batch of sockets with no device row, registered before whatever is connected next. */
  function fillFirstBatch() {
    return Array.from({ length: B.ws.AGENT_SOCKET_REVALIDATE_BATCH }, () => {
      const ws = fakeWs();
      B.ws.registerConnection(`agent-filler-${randomUUID()}`, ws, { partnerId: 'p', trustState: 'trusted', credentialTokenHash: hash(0) });
      return ws;
    });
  }
  const decommission = (id: string) => getTestDb().execute(sql`UPDATE devices SET status = 'decommissioned' WHERE id = ${id}::uuid`);
  const recheck = () => B.local.localAgentSockets()!.revalidateLocalAgentSockets();

  /** Holds a lock every read of `devices` waits for, until the returned function is called. */
  async function lockDevices(): Promise<() => Promise<void>> {
    let release!: () => void;
    const released = new Promise<void>((done) => { release = done; });
    let locked!: () => void;
    const taken = new Promise<void>((done) => { locked = done; });
    const holder = getTestDb().transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE devices IN ACCESS EXCLUSIVE MODE`);
      locked();
      await released;
    });
    await taken;
    return async () => { release(); await holder; };
  }
  async function waitingReads(): Promise<number> {
    const rows = await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND state = 'active' AND query LIKE '%agent_token_suspended_at%'`);
    return (Array.from(rows as Iterable<{ n: number }>)[0])!.n;
  }

  it('closes a decommissioned device\'s socket in a later batch; nothing can be sent to it, and its neighbour still receives', async () => {
    fillFirstBatch();
    const [revoked, kept] = await connectDevices(2);
    await decommission(revoked!.id);

    expect((await recheck()).batches).toEqual({ checked: 2, timeout: 0, failed: 0 });

    expect(revoked!.ws.close.mock.calls).toEqual([[4001, 'Device no longer authorized']]);
    expect(B.ws.sendCommandToAgent(revoked!.agentId, ping)).toBe(false);
    expect(revoked!.ws.send).not.toHaveBeenCalled();
    expect(kept!.ws.close).not.toHaveBeenCalled();
    expect(B.ws.sendCommandToAgent(kept!.agentId, ping)).toBe(true);
    expect(kept!.ws.send).toHaveBeenCalledTimes(1);
  });

  it('leaves alone a socket that replaced the checked one while its query ran', async () => {
    // Nothing left to close from the tests above.
    await recheck();
    const [device] = await connectDevices(1);
    await decommission(device!.id);
    const unlock = await lockDevices();
    const pass = recheck();
    await vi.waitFor(async () => expect(await waitingReads()).toBe(1), { interval: 10 });
    const replacement = device!.reconnect();
    await unlock();

    expect(await pass).toMatchObject({ closed: 0, batches: { timeout: 0, failed: 0 } });
    expect(replacement.close).not.toHaveBeenCalled();
    expect(device!.ws.close).not.toHaveBeenCalled();
    // The next pass reads the replacement on its own.
    await recheck();
    expect(replacement.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
  });

  it('batches Postgres cannot answer in time give their connections back, close nothing, and the next batch runs', async () => {
    // Nothing left open by the tests above: exactly the batches that run side by side, and one more.
    await recheck();
    const sideBySide = B.ws.AGENT_SOCKET_REVALIDATE_CONCURRENCY;
    const first = Array.from({ length: sideBySide }, fillFirstBatch).flat();
    const [kept, revoked] = await connectDevices(2);
    expect(kept).toBeDefined();
    await decommission(revoked!.id);

    const unlock = await lockDevices();
    const pass = recheck();
    // The last batch waits on the same lock; the queries of the first ones are gone from Postgres.
    await new Promise((done) => { setTimeout(done, B.ws.AGENT_CREDENTIAL_RECHECK_TIMEOUT_MS + 500); });
    const waiting = await waitingReads();
    await unlock();
    const outcome = await pass;

    expect(waiting).toBe(1);
    expect(outcome).toEqual({ closed: 1, batches: { checked: 1, timeout: sideBySide, failed: 0 } });
    expect(first.filter((ws) => ws.close.mock.calls.length > 0)).toEqual([]);
    expect(revoked!.ws.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
  }, 30_000);
});

// Last: they stop A's subscriber and load a newer graph, after which an
// eviction's local close would resolve that graph's socket map.
describe('a process without a subscription (#13656 W2c)', () => {
  it('closes nothing while its subscriber is stopped (the subscriber is the delivery path)', async () => {
    const agent = `agent-fanout-${randomUUID()}`;
    const onA = installSocket(A, agent);
    const onB = installSocket(B, agent);
    A.subscriber.stopAgentDisconnectSubscriber();

    C.routing.disconnect(agent, 4041, 'Device decommissioned');

    await vi.waitFor(() => expect(onB.close).toHaveBeenCalledWith(4041, 'Device decommissioned'));
    expect(onA.close).not.toHaveBeenCalled();
  });

  it('started while Redis refuses connections, it subscribes once Redis is there', async () => {
    const target = new URL(process.env.REDIS_URL!);
    const open = new Set<Socket>();
    const proxy: Server = createServer((client) => {
      const upstream = connectTcp(Number(target.port), target.hostname);
      for (const socket of [client, upstream]) {
        open.add(socket);
        socket.on('error', () => {});
        socket.on('close', () => { open.delete(socket); client.destroy(); upstream.destroy(); });
      }
      client.pipe(upstream);
      upstream.pipe(client);
    });
    const listen = (port: number) => new Promise<void>((done) => { proxy.listen(port, '127.0.0.1', done); });
    const stopListening = () => new Promise<void>((done) => { proxy.close(() => done()); });
    // A port nothing listens on yet.
    await listen(0);
    const { port } = proxy.address() as AddressInfo;
    await stopListening();

    const previousUrl = process.env.REDIS_URL;
    const viaProxy = new URL(target);
    viaProxy.hostname = '127.0.0.1';
    viaProxy.port = String(port);
    process.env.REDIS_URL = viaProxy.toString();
    const D = await loadInstance();
    try {
      // The shared client has found Redis down, as after a boot without it: there is no client at all.
      await expect(D.redis.getRedis()!.ping()).rejects.toThrow();
      expect(D.redis.getRedis()).toBeNull();
      D.subscriber.startAgentDisconnectSubscriber();
      await new Promise((done) => { setTimeout(done, 1_500); });
      expect(D.subscriber.isAgentDisconnectSubscriberUp()).toBe(false);

      await listen(port);
      await vi.waitFor(() => expect(D.subscriber.isAgentDisconnectSubscriberUp()).toBe(true), { timeout: 40_000 });
      const agent = `agent-fanout-${randomUUID()}`;
      const onD = installSocket(D, agent);
      C.routing.disconnect(agent, 4041, 'Device decommissioned');
      await vi.waitFor(() => expect(onD.close).toHaveBeenCalledWith(4041, 'Device decommissioned'));
    } finally {
      process.env.REDIS_URL = previousUrl;
      await closeInstance(D);
      for (const socket of open) socket.destroy();
      await stopListening();
    }
  }, 90_000);
});
