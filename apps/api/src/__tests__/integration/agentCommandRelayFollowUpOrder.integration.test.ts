/**
 * #14423 item 2, real Redis and two API processes: a command relayed to the
 * process that owns the agent's socket waits there for the follow-up
 * deliveries that process owes the agent because of a command result
 * (services/commandResultFollowUp.ts), as a send that starts on the owner
 * already does. A command result that arrives over the agent's socket is
 * handled on the owner, so its follow-ups take their turn there: a push that
 * starts on another process no longer overtakes them.
 *
 * Instance A is the module graph this file imports statically; a fresh module
 * graph (vi.resetModules) stands in for instance B, the owner, with its own
 * INSTANCE_ID, socket map, follow-up turns and relay consumer, against the same
 * Redis (the pattern of agentCommandRelayRetry.integration.test.ts). Producers
 * here pass `forceRelay`: a dynamic import resolves in the newest module graph.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/agentCommandRelayFollowUpOrder.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { eq } from 'drizzle-orm';
import * as dbA from '../../db';
import * as commandDispatchA from '../../services/commandDispatch';
import { deviceCommands, devices } from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';
import { insertDevice } from './unassignedPoolFixtures';
import * as redisA from '../../services/redis';
import * as relayA from '../../services/agentCommandRelay';
import * as presenceA from '../../services/agentPresence';
import * as registryA from '../../services/instanceRegistry';
import * as wsA from '../../routes/agentWs';
import * as workerA from '../../jobs/agentCommandRelayWorker';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import type { AgentCommand } from '../../routes/agentWs';

interface Owner {
  id: string;
  redis: typeof import('../../services/redis');
  presence: typeof import('../../services/agentPresence');
  relay: typeof import('../../services/agentCommandRelay');
  ws: typeof import('../../routes/agentWs');
  worker: typeof import('../../jobs/agentCommandRelayWorker');
  followUp: typeof import('../../services/commandResultFollowUp');
  db: typeof import('../../db');
  dispatch: typeof import('../../services/dispatchDeviceCommand');
}

/** The owner, B. Imports run one at a time (#11483). */
async function loadOwner(): Promise<Owner> {
  vi.resetModules();
  const identity = await import('../../services/instanceIdentity');
  const redis = await import('../../services/redis');
  const presence = await import('../../services/agentPresence');
  const relay = await import('../../services/agentCommandRelay');
  const ws = await import('../../routes/agentWs');
  const worker = await import('../../jobs/agentCommandRelayWorker');
  const followUp = await import('../../services/commandResultFollowUp');
  const db = await import('../../db');
  const dispatch = await import('../../services/dispatchDeviceCommand');
  return { id: identity.INSTANCE_ID, redis, presence, relay, ws, worker, followUp, db, dispatch };
}

const RUN = randomUUID().slice(0, 8);
let B: Owner;

/**
 * The agent's socket on B, with the connection token its presence lease names (the socket's own, as in
 * production); the ids of the command frames it received, in order.
 */
function socketOnB(agentId: string, connectionToken = 'tok-b'): string[] {
  return socketOn(B.ws, agentId, connectionToken);
}

function socketOn(ws: typeof import('../../routes/agentWs'), agentId: string, connectionToken: string): string[] {
  const ids: string[] = [];
  ws.registerConnection(agentId, {
    readyState: 1,
    send: (data: string) => {
      const frame = JSON.parse(data) as { id?: string };
      if (frame.id) ids.push(frame.id);
    },
  }, { partnerId: 'partner-follow-up-order', trustState: 'trusted', connectionToken });
  return ids;
}

/** The registry's own checks over the grace that ends now: every other live process is then a proven peer. */
async function watchRegistry(registry: typeof import('../../services/instanceRegistry')): Promise<void> {
  const { UNSUPPORTED_TOPOLOGY_GRACE_MS, INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS, checkInstanceTopology } = registry;
  const now = Date.now();
  for (let ago = UNSUPPORTED_TOPOLOGY_GRACE_MS; ago >= 0; ago -= INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS) {
    await checkInstanceTopology(now - ago);
  }
}

const command = (label: string): AgentCommand => ({ id: `${label}-${randomUUID()}`, type: 'network_ping', payload: { probe: true } });

/**
 * A follow-up delivery B owes the agent, under way until `release` is called:
 * then it pushes `frame` (B's own send, inside its turn) and ends.
 */
function followUpOnB(agentId: string, frame: AgentCommand) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const afterCommit = B.followUp.followUpAfterCommit({
    label: 'test.followUp',
    agentId,
    deliver: async () => {
      await released;
      const outcome = await B.relay.dispatchCommandToAgent(agentId, frame);
      return { ok: true, delivery: outcome.status === 'sent' ? 'delivered' : 'queued_live' } as never;
    },
  });
  // Outside any DB context the turn starts at once.
  const ended = afterCommit!.run();
  return { release, ended };
}

beforeAll(async () => {
  B = await loadOwner();
  expect(B.id).not.toBe(INSTANCE_ID);
});

afterEach(async () => {
  await B.worker.shutdownAgentCommandRelayWorker();
  await workerA.shutdownAgentCommandRelayWorker();
});

afterAll(async () => {
  await B.relay.shutdownAgentCommandRelayQueue();
  await relayA.shutdownAgentCommandRelayQueue();
  await B.redis.closeRedis();
  await redisA.closeRedis();
});

describe('a relayed send waits on the owner for its follow-up deliveries (#14423)', () => {
  it('a push from another process while a follow-up to the agent is under way on the owner reaches the agent after it', async () => {
    const agentId = `agent-order-${RUN}-after`;
    await B.worker.initializeAgentCommandRelayWorker();
    const received = socketOnB(agentId);
    await B.presence.setAgentPresence(agentId, { instanceId: B.id, connectionToken: 'tok-b' });

    const followUp = command('follow-up');
    const owed = followUpOnB(agentId, followUp);
    const later = command('later');
    const relayed = relayA.dispatchCommandToAgent(agentId, later, { forceRelay: true });

    try {
      // Long enough for B's consumer to take the job and, before this change, write it.
      await new Promise((resolve) => { setTimeout(resolve, 750); });
      expect(received).toEqual([]);
    } finally {
      owed.release();
    }
    await owed.ended;
    await expect(relayed).resolves.toEqual({ status: 'sent', via: 'relay' });
    expect(received).toEqual([followUp.id, later.id]);
    B.ws.disconnectAgent(agentId);
  }, 20_000);

  it('with no follow-up under way the relayed push is written at once', async () => {
    const agentId = `agent-order-${RUN}-none`;
    await B.worker.initializeAgentCommandRelayWorker();
    const received = socketOnB(agentId);
    await B.presence.setAgentPresence(agentId, { instanceId: B.id, connectionToken: 'tok-b' });
    const now = command('now');

    await expect(relayA.dispatchCommandToAgent(agentId, now, { forceRelay: true })).resolves.toEqual({ status: 'sent', via: 'relay' });
    expect(received).toEqual([now.id]);
    B.ws.disconnectAgent(agentId);
  }, 20_000);

  // The wait is bounded by the relayed command's own delivery deadline: past it
  // the producer has answered its caller, so nothing is written and the claim
  // goes back (the caller releases its row for the heartbeat).
  it('a follow-up still under way at the relayed command\'s delivery deadline: expired, never written', async () => {
    const agentId = `agent-order-${RUN}-expired`;
    await B.worker.initializeAgentCommandRelayWorker();
    const received = socketOnB(agentId);
    await B.presence.setAgentPresence(agentId, { instanceId: B.id, connectionToken: 'tok-b' });

    const followUp = command('slow-follow-up');
    const owed = followUpOnB(agentId, followUp);
    const late = command('late');

    try {
      await expect(relayA.dispatchCommandToAgent(agentId, late, { forceRelay: true })).resolves.toEqual({ status: 'expired' });
      expect(await B.redis.getRedis()!.get(`agent-relay-claim:${agentId}:${late.id}`)).toBeNull();
    } finally {
      owed.release();
    }
    await owed.ended;
    await new Promise((resolve) => { setTimeout(resolve, 250); });
    expect(received.filter((id) => id === late.id)).toEqual([]);
    B.ws.disconnectAgent(agentId);
  }, 20_000);

  // The relay consumer serves every agent with a fixed number of slots (25). A send waiting for one agent's
  // follow-up must not hold one, or 25 of them stall every other agent's sends (#14423).
  it('thirty relayed sends waiting behind one agent\'s follow-up do not delay a send to another agent', async () => {
    const busy = `agent-order-${RUN}-busy`;
    const other = `agent-order-${RUN}-other`;
    await B.worker.initializeAgentCommandRelayWorker();
    const busyReceived = socketOnB(busy);
    const otherReceived = socketOnB(other);
    await B.presence.setAgentPresence(busy, { instanceId: B.id, connectionToken: 'tok-b' });
    await B.presence.setAgentPresence(other, { instanceId: B.id, connectionToken: 'tok-b' });

    const followUp = command('follow-up');
    const owed = followUpOnB(busy, followUp);
    const waiting = Array.from({ length: 30 }, (_, i) => command(`waiting-${i}`));
    const outcomes = Promise.all(waiting.map((frame) => relayA.dispatchCommandToAgent(busy, frame, { forceRelay: true })));

    try {
      // Every waiting job has reached B's consumer.
      await new Promise((resolve) => { setTimeout(resolve, 750); });
      const otherFrame = command('other');
      const started = Date.now();
      await expect(relayA.dispatchCommandToAgent(other, otherFrame, { forceRelay: true }))
        .resolves.toEqual({ status: 'sent', via: 'relay' });
      expect(Date.now() - started).toBeLessThan(1_500);
      expect(otherReceived).toEqual([otherFrame.id]);
      expect(busyReceived).toEqual([]);
    } finally {
      owed.release();
    }
    await owed.ended;
    expect((await outcomes).every(({ status }) => status === 'sent')).toBe(true);
    expect(busyReceived[0]).toBe(followUp.id);
    expect([...busyReceived].sort()).toEqual([followUp.id, ...waiting.map(({ id }) => id)].sort());
    B.ws.disconnectAgent(busy);
    B.ws.disconnectAgent(other);
  }, 30_000);

  // The lease is checked after the wait, not only before it: an agent that reconnected to another process meanwhile
  // is reached there, and the socket it left on B (closing, not yet gone) gets nothing.
  it('an agent that reconnects to another process during the wait is reached there, through the relay\'s retry', async () => {
    const agentId = `agent-order-${RUN}-moved`;
    await B.worker.initializeAgentCommandRelayWorker();
    await workerA.initializeAgentCommandRelayWorker();
    // Only a producer that has proven another API process retries.
    await watchRegistry(registryA);
    expect(registryA.provenPeerInstances()).toContain(B.id);
    const leftOnB = socketOnB(agentId);
    await B.presence.setAgentPresence(agentId, { instanceId: B.id, connectionToken: 'tok-b' });

    const owed = followUpOnB(agentId, command('follow-up'));
    const moving = command('moving');
    const relayed = relayA.dispatchCommandToAgent(agentId, moving, { forceRelay: true });
    let onA: string[] = [];
    try {
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      onA = socketOn(wsA, agentId, 'tok-a');
      await presenceA.setAgentPresence(agentId, { instanceId: INSTANCE_ID, connectionToken: 'tok-a' });
    } finally {
      owed.release();
    }
    await owed.ended;
    await expect(relayed).resolves.toEqual({ status: 'sent', via: 'relay' });
    expect(onA).toEqual([moving.id]);
    expect(leftOnB.filter((id) => id === moving.id)).toEqual([]);
    wsA.disconnectAgent(agentId);
    B.ws.disconnectAgent(agentId);
  }, 30_000);

  // The socket generation is compared with no await before the write: the job names the connection its lease named,
  // and a newer socket of the agent here (its lease not yet rewritten) is not that one. Answered as "not the owner
  // here", with the claim given back, so the producer re-reads the lease.
  it('a job for a socket the agent has since replaced on the owner is not written to the new one', async () => {
    const agentId = `agent-order-${RUN}-replaced`;
    const replacement = socketOnB(agentId, 'tok-b2');
    await B.presence.setAgentPresence(agentId, { instanceId: B.id, connectionToken: 'tok-b1' });
    const frame = command('replaced');
    const expiresAt = Date.now() + relayA.RELAY_DELIVERY_DEADLINE_MS;
    const data = {
      relayId: randomUUID(), agentId, commandId: frame.id, targetInstanceId: B.id, connectionToken: 'tok-b1', expiresAt,
      sealedCommand: relayA.sealRelayCommand(frame, { agentId, commandId: frame.id, targetInstanceId: B.id, expiresAt }),
    };

    await B.worker.processAgentCommandRelayJob({ name: relayA.RELAY_SEND_JOB_NAME, data, timestamp: Date.now() } as never);

    expect(replacement).toEqual([]);
    await expect(relayA.pollRelayAck(data.relayId, 1_000)).resolves.toEqual({ status: 'owner_mismatch' });
    expect(await B.redis.getRedis()!.get(`agent-relay-claim:${agentId}:${frame.id}`)).toBeNull();
    B.ws.disconnectAgent(agentId);
  }, 20_000);
});

// #15086. The owner writes in the order of arrival. What another process has claimed and relayed arrives later than
// what the owner itself sends meanwhile, so the claim of the newer one has to see that the older one is on its way.
/** B's consumer waits for `go` where it claims this command's one write. */
function holdRelayClaim(commandId: string): { reached: Promise<void>; go: () => void } {
  const client = B.redis.getRedis()!;
  const evalScript = client.eval.bind(client) as (...args: unknown[]) => Promise<unknown>;
  let go!: () => void;
  let reach!: () => void;
  const gate = new Promise<void>((resolve) => { go = resolve; });
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const spy = vi.spyOn(client, 'eval').mockImplementation((async (...args: unknown[]) => {
    if (args.some((arg) => typeof arg === 'string' && arg.startsWith('agent-relay-claim:') && arg.endsWith(commandId))) {
      spy.mockRestore();
      reach();
      await gate;
    }
    return evalScript(...args);
  }) as never);
  return { reached, go };
}

describe('two restart schedules, the older one relayed and the newer one sent on the owner', () => {
  it('the newer one is not written while the older one is still in the relay', async () => {
    const partner = await createPartner({});
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const { id: deviceId } = await insertDevice(org.id, site.id);
    const [device] = await getTestDb().update(devices).set({ status: 'online' }).where(eq(devices.id, deviceId)).returning();
    const agentId = device!.agentId!;
    await B.worker.initializeAgentCommandRelayWorker();
    const received = socketOnB(agentId);
    await B.presence.setAgentPresence(agentId, { instanceId: B.id, connectionToken: 'tok-b' });

    const [older] = await getTestDb().insert(deviceCommands).values({ deviceId, type: 'schedule_reboot', payload: { delayMinutes: 15 } }).returning();
    const claimed = await dbA.withSystemDbAccessContext(() => commandDispatchA.claimPendingCommandForDelivery(older!.id));
    expect(claimed.status).toBe('claimed');
    const consumer = holdRelayClaim(older!.id);
    const relayed = relayA.dispatchCommandToAgent(agentId, { id: older!.id, type: 'schedule_reboot', payload: {} }, { forceRelay: true });
    await consumer.reached; // B has the job and has not written it yet

    const newer = await B.db.withSystemDbAccessContext(() => B.dispatch.dispatchDeviceCommand({
      deviceId, type: 'schedule_reboot', payload: { delayMinutes: 60 }, deferDelivery: true,
    }));
    if (!newer.ok) throw new Error(newer.error);
    const delivered = await newer.deliver!();
    consumer.go();
    await expect(relayed).resolves.toEqual({ status: 'sent', via: 'relay' });

    expect(received).toEqual([older!.id]);
    expect(delivered).toMatchObject({ ok: true, delivery: 'queued_live' });
    B.ws.disconnectAgent(agentId);
  }, 20_000);
});
