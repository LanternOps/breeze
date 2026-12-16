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
 * One limit of the harness shapes every case: a lazy import of routes/agentWs.ts
 * resolves to the NEWEST module graph's socket map, whichever graph runs it
 * (see wispOneShotDelivery.integration.test.ts). So the disconnect is always
 * issued from C, the newest graph, whose local close then reaches its own map;
 * and each graph's subscriber is started right after that graph is loaded,
 * since the subscriber resolves its socket map once, at start. A and B are
 * then reached only through the real pub/sub fan-out.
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
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { createOrganization, createPartner, createSite, createDevice, deviceAgentId } from './db-utils';
import { eq } from 'drizzle-orm';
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
}

const A: Instance = {
  id: INSTANCE_ID, redis: redisA, presence: presenceA, relay: relayA, evict: evictA, routing: routingA, ws: wsA, db: dbA,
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
  return { id: identity.INSTANCE_ID, redis, presence, relay, evict, routing, ws, db };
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
      await C.routing.disconnect(agent, 4040, 'device moved to a different organization, reconnecting');
      throw new Error('roll back');
    })).rejects.toThrow('roll back');

    // A positive control on the same channel, sent after: once it lands, the
    // rolled-back one would have landed too.
    const control = `agent-fanout-${randomUUID()}`;
    const controlOnB = installSocket(B, control);
    await C.routing.disconnect(control, 4040, 'control');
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

  // Last: it stops A's subscriber, and a restart now would resolve C's socket map.
  it('a process whose subscriber is stopped closes nothing (the subscriber is the delivery path)', async () => {
    const agent = `agent-fanout-${randomUUID()}`;
    const onA = installSocket(A, agent);
    const onB = installSocket(B, agent);
    await A.evict.stopAgentDisconnectSubscriber();

    await C.routing.disconnect(agent, 4041, 'Device decommissioned');

    await vi.waitFor(() => expect(onB.close).toHaveBeenCalledWith(4041, 'Device decommissioned'));
    expect(onA.close).not.toHaveBeenCalled();
  });
});
