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
import { afterAll, beforeAll, describe, expect, it, vi, type Mock } from 'vitest';

import * as redisA from '../../services/redis';
import * as presenceA from '../../services/agentPresence';
import * as relayA from '../../services/agentCommandRelay';
import * as evictA from '../../services/agentCommandRelayEvict';
import * as routingA from '../../services/agentRouting';
import * as wsA from '../../routes/agentWs';
import * as dbA from '../../db';
import * as localA from '../../services/localAgentSockets';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { encodeInstanceRecord, instanceOwnerKey, INSTANCE_INDEX_KEY } from '../../services/instanceRegistry';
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
}

const A: Instance = {
  id: INSTANCE_ID, redis: redisA, presence: presenceA, relay: relayA, evict: evictA, routing: routingA, ws: wsA, db: dbA, local: localA,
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
  return { id: identity.INSTANCE_ID, redis, presence, relay, evict, routing, ws, db, local };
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

beforeAll(async () => {
  expect(await A.evict.startAgentDisconnectSubscriber()).toBe('subscribed');
  B = await loadInstance();
  expect(await B.evict.startAgentDisconnectSubscriber()).toBe('subscribed');
  C = await loadInstance();
  expect(await C.evict.startAgentDisconnectSubscriber()).toBe('subscribed');
  expect(new Set([A.id, B.id, C.id]).size).toBe(3);
});

afterAll(async () => {
  for (const instance of [C, B, A]) {
    await instance.evict.stopAgentDisconnectSubscriber();
    await instance.relay.shutdownAgentCommandRelayQueue();
    await instance.redis.closeRedis();
  }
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

  it('after Redis drops the subscriber connection, it resubscribes and receives again (finding 2)', async () => {
    const admin = A.redis.getRedis()!;
    const downEvents: string[] = [];
    const watch = () => { if (!B.evict.isAgentDisconnectSubscriberUp()) downEvents.push('deaf'); };
    const killed = Number(await admin.client('KILL', 'TYPE', 'pubsub'));
    // A, B and C's disconnect subscribers at least.
    expect(killed).toBeGreaterThanOrEqual(3);
    // B notices the drop (deaf), then resubscribes on its own.
    await vi.waitFor(() => {
      watch();
      expect(downEvents.length).toBeGreaterThan(0);
    }, { timeout: 10_000, interval: 1 });
    await vi.waitFor(() => {
      expect(B.evict.isAgentDisconnectSubscriberUp()).toBe(true);
    }, { timeout: 10_000 });

    const agent = `agent-fanout-${randomUUID()}`;
    const onB = installSocket(B, agent);
    await vi.waitFor(async () => {
      C.routing.disconnect(agent, 4040, 'after reconnect');
      expect(onB.close).toHaveBeenCalledWith(4040, 'after reconnect');
    }, { timeout: 10_000, interval: 250 });
  });

  it('a late message does not close a socket that connected after it was sent (finding 4)', async () => {
    const agent = `agent-fanout-${randomUUID()}`;
    const redis = A.redis.getRedis()!;
    const nowMicros = async () => {
      const [seconds, micros] = await redis.time();
      return Number(seconds) * 1_000_000 + Number(micros);
    };
    // The socket the disconnect was meant for: accepted before it.
    const oldEpoch = await nowMicros();
    const old = { readyState: 1, send: vi.fn(), close: vi.fn() };
    B.ws.registerConnection(agent, old, { partnerId: 'p', trustState: 'trusted', presenceEpoch: oldEpoch });

    // Capture the real message instead of letting B receive it now: the delay.
    const capture = redis.duplicate();
    const captured = new Promise<string>((resolve) => {
      capture.on('message', (_channel: string, raw: string) => resolve(raw));
    });
    await capture.subscribe(A.evict.AGENT_DISCONNECT_CHANNEL);
    await B.evict.stopAgentDisconnectSubscriber();
    C.routing.disconnect(agent, 4040, 'device moved to a different organization, reconnecting');
    const raw = await captured;
    await capture.quit();

    // The agent reconnects to B under its new organization, after the publish.
    const replacement = { readyState: 1, send: vi.fn(), close: vi.fn() };
    B.ws.registerConnection(agent, replacement, { partnerId: 'p', trustState: 'trusted', presenceEpoch: await nowMicros() });

    expect(B.evict.handleAgentDisconnectBroadcast(raw, B.local.localAgentSockets())).toBe(0);
    expect(replacement.close).not.toHaveBeenCalled();

    // Control: the same message against the socket it was meant for closes it.
    B.ws.registerConnection(agent, old, { partnerId: 'p', trustState: 'trusted', presenceEpoch: oldEpoch });
    expect(B.evict.handleAgentDisconnectBroadcast(raw, B.local.localAgentSockets())).toBe(1);
    expect(old.close).toHaveBeenCalledWith(4040, 'device moved to a different organization, reconnecting');

    expect(await B.evict.startAgentDisconnectSubscriber()).toBe('subscribed');
  });

  it('a missed message: the re-check closes the socket with no inbound frame (finding 3)', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const revoked = await createDevice({ orgId: org.id, siteId: site.id });
    const kept = await createDevice({ orgId: org.id, siteId: site.id });
    const hash = (n: string) => n.repeat(64);
    await getTestDb().execute(sql`UPDATE devices SET status = 'online', agent_token_hash = ${hash('d')} WHERE id = ${revoked.id}::uuid`);
    await getTestDb().execute(sql`UPDATE devices SET status = 'online', agent_token_hash = ${hash('e')} WHERE id = ${kept.id}::uuid`);
    const identity = (deviceId: string) => ({ deviceId, orgId: org.id, siteId: site.id, partnerId: partner.id });
    const revokedAgent = await deviceAgentId(revoked.id);
    const keptAgent = await deviceAgentId(kept.id);
    const onBRevoked = { readyState: 1, send: vi.fn(), close: vi.fn() };
    const onBKept = { readyState: 1, send: vi.fn(), close: vi.fn() };
    B.ws.registerConnection(revokedAgent, onBRevoked, {
      partnerId: partner.id, trustState: 'trusted', credentialTokenHash: hash('d'), identity: identity(revoked.id),
    });
    B.ws.registerConnection(keptAgent, onBKept, {
      partnerId: partner.id, trustState: 'trusted', credentialTokenHash: hash('e'), identity: identity(kept.id),
    });

    // Decommissioned on another process whose broadcast B never received.
    await getTestDb().execute(sql`UPDATE devices SET status = 'decommissioned' WHERE id = ${revoked.id}::uuid`);
    // Another socket owner is live, so B cannot prove it missed nothing.
    const peer = `peer-${randomUUID()}`;
    const redis = A.redis.getRedis()!;
    await redis.set(instanceOwnerKey(peer), encodeInstanceRecord('tok'), 'PX', 60_000);
    await redis.sadd(INSTANCE_INDEX_KEY, peer);
    try {
      await B.evict.revalidateAgentSockets('interval');
    } finally {
      await redis.del(instanceOwnerKey(peer));
      await redis.srem(INSTANCE_INDEX_KEY, peer);
    }

    expect(onBRevoked.close).toHaveBeenCalledWith(4001, 'Device no longer authorized');
    expect(onBKept.close).not.toHaveBeenCalled();
    expect(onBRevoked.send).not.toHaveBeenCalled();
  });

  // Last: it stops A's subscriber, and a restart now would resolve C's socket map.
  it('a process whose subscriber is stopped closes nothing (the subscriber is the delivery path)', async () => {
    const agent = `agent-fanout-${randomUUID()}`;
    const onA = installSocket(A, agent);
    const onB = installSocket(B, agent);
    await A.evict.stopAgentDisconnectSubscriber();

    C.routing.disconnect(agent, 4041, 'Device decommissioned');

    await vi.waitFor(() => expect(onB.close).toHaveBeenCalledWith(4041, 'Device decommissioned'));
    expect(onA.close).not.toHaveBeenCalled();
  });
});
