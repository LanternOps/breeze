/**
 * Real-Redis coverage for #13656 W2b: the relay's split outcomes and its
 * pre-send retry, across two API processes.
 *
 * Instance A is the module graph this file imports statically; a fresh module
 * graph (vi.resetModules) stands in for instance B, with its own INSTANCE_ID,
 * socket map, Redis clients and relay consumer, against the same Redis (the
 * pattern of agentCommandRelayShards.integration.test.ts).
 *
 *   - An agent that moved from A to B while a relay to A sat in A's shard is
 *     reached on B: A answers before taking the send claim, the producer
 *     re-reads the lease, re-seals for B and relays again. Sent once.
 *   - A relay job that runs twice (a BullMQ stalled-job redelivery) writes
 *     once: the send claim, in Redis, decides.
 *   - A socket write that throws keeps the claim: the same command relayed
 *     again, even to a fresh socket of the agent, is never written.
 *
 * A dynamic import resolves in the newest module graph, so a producer here
 * passes `forceRelay` (as the shards suite does): its local fast path would
 * otherwise see B's socket map.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/agentCommandRelayRetry.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import * as redisA from '../../services/redis';
import * as presenceA from '../../services/agentPresence';
import * as relayA from '../../services/agentCommandRelay';
import * as wsA from '../../routes/agentWs';
import * as workerA from '../../jobs/agentCommandRelayWorker';
import * as registryA from '../../services/instanceRegistry';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import type { AgentCommand } from '../../routes/agentWs';
import type { RelayJobData } from '../../services/agentCommandRelay';

interface Instance {
  id: string;
  redis: typeof import('../../services/redis');
  presence: typeof import('../../services/agentPresence');
  relay: typeof import('../../services/agentCommandRelay');
  ws: typeof import('../../routes/agentWs');
  worker: typeof import('../../jobs/agentCommandRelayWorker');
  registry: typeof import('../../services/instanceRegistry');
}

const A: Instance = { id: INSTANCE_ID, redis: redisA, presence: presenceA, relay: relayA, ws: wsA, worker: workerA, registry: registryA };

/** A second API process as far as the relay can tell. Imports run one at a time (#11483). */
async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const identity = await import('../../services/instanceIdentity');
  const redis = await import('../../services/redis');
  const presence = await import('../../services/agentPresence');
  const relay = await import('../../services/agentCommandRelay');
  const ws = await import('../../routes/agentWs');
  const worker = await import('../../jobs/agentCommandRelayWorker');
  const registry = await import('../../services/instanceRegistry');
  return { id: identity.INSTANCE_ID, redis, presence, relay, ws, worker, registry };
}

const RUN = randomUUID().slice(0, 8);
const agentId = (label: string) => `agent-retry-${RUN}-${label}`;

interface FakeSocket {
  frames: string[];
  sends: number;
}

/** `connectionToken`: the socket's own, which its presence lease names (as in production). */
function installSocket(instance: Instance, id: string, connectionToken: string, opts: { throws?: boolean } = {}): FakeSocket {
  const socket: FakeSocket = { frames: [], sends: 0 };
  instance.ws.registerConnection(id, {
    readyState: 1,
    send: (data: string) => {
      socket.sends += 1;
      if (opts.throws) throw new Error('socket write failed');
      socket.frames.push(data);
    },
  }, { partnerId: 'partner-retry', trustState: 'trusted', connectionToken });
  return socket;
}

function makeCommand(): AgentCommand {
  return { id: randomUUID(), type: 'network_ping', payload: { probe: true } };
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The registry's own checks over the grace that ends now: every other live process is then a proven peer. */
async function watchRegistry(instance: Instance): Promise<void> {
  const { UNSUPPORTED_TOPOLOGY_GRACE_MS, INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS, checkInstanceTopology } = instance.registry;
  const now = Date.now();
  for (let ago = UNSUPPORTED_TOPOLOGY_GRACE_MS; ago >= 0; ago -= INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS) {
    await checkInstanceTopology(now - ago);
  }
}

/** A `relay-send` job for `target`, sealed as a producer would seal it. */
function sealedJob(target: Instance, id: string, command: AgentCommand, connectionToken: string): RelayJobData {
  const expiresAt = Date.now() + relayA.RELAY_DELIVERY_DEADLINE_MS;
  return {
    relayId: randomUUID(),
    agentId: id,
    commandId: command.id,
    targetInstanceId: target.id,
    connectionToken,
    expiresAt,
    sealedCommand: relayA.sealRelayCommand(command, { agentId: id, commandId: command.id, targetInstanceId: target.id, expiresAt }),
  };
}

/** Every relay ack written since the last flush (setup.ts flushes Redis before each test): one per relay job answered. */
async function relayAcks(): Promise<string[]> {
  return redisA.getRedis()!.keys('agent-relay-ack:v1:*');
}

async function ackOf(relayId: string): Promise<unknown> {
  return relayA.pollRelayAck(relayId, 1_000);
}

async function claimOf(id: string, commandId: string): Promise<string | null> {
  return redisA.getRedis()!.get(`agent-relay-claim:${id}:${commandId}`);
}

let B: Instance;

beforeAll(async () => {
  B = await loadInstance();
  expect(B.id).not.toBe(A.id);
});

afterEach(async () => {
  for (const instance of [A, B]) await instance.worker.shutdownAgentCommandRelayWorker();
});

afterAll(async () => {
  for (const instance of [B, A]) {
    await instance.relay.shutdownAgentCommandRelayQueue();
    await instance.redis.closeRedis();
  }
});

describe('relay pre-send retry and split outcomes — two API instances, real Redis (#13656 W2b)', () => {
  it.each([
    ['the agent left A (no socket there): offline before the claim', false],
    ['A still holds a superseded socket: owner_mismatch', true],
  ])('an agent that moved from A to B while the relay sat in A\'s shard is reached on B, once (%s)', async (_label, staleSocketOnA) => {
    const id = agentId(staleSocketOnA ? 'moved-stale' : 'moved');
    // A's shard is claimed (producers enqueue on it) but not consumed yet.
    await A.worker.claimAgentCommandRelayShard();
    await B.worker.initializeAgentCommandRelayWorker();
    // Only a producer that has proven another API process retries.
    await watchRegistry(B);
    expect(B.registry.provenPeerInstances()).toEqual([A.id]);
    const onA = staleSocketOnA ? installSocket(A, id, 'tok-a') : null;
    await A.presence.setAgentPresence(id, { instanceId: A.id, connectionToken: 'tok-a' });

    // Produced from B with forceRelay, so the first relay goes to A's shard
    // whatever B holds.
    const command = makeCommand();
    const pending = B.relay.dispatchCommandToAgent(id, command, { forceRelay: true });
    const shardA = relayA.agentCommandRelayQueueName(A.id);
    await waitFor(async () => (await redisA.getRedis()!.keys(`bull:${shardA}:relay-*`)).length > 0);

    // The agent reconnects on B before A's consumer runs.
    const onB = installSocket(B, id, 'tok-b');
    await B.presence.setAgentPresence(id, { instanceId: B.id, connectionToken: 'tok-b' });
    await A.worker.initializeAgentCommandRelayWorker();

    await expect(pending).resolves.toEqual({ status: 'sent', via: 'relay' });
    expect(onB.frames.map((f) => (JSON.parse(f) as AgentCommand).id)).toEqual([command.id]);
    expect(onA?.sends ?? 0).toBe(0);
    expect(await claimOf(id, command.id)).toBe('sent');
    A.ws.disconnectAgent(id);
    B.ws.disconnectAgent(id);
  }, 20_000);

  it('a relay job that runs twice (a stalled-job redelivery) writes once', async () => {
    const id = agentId('stalled');
    const socket = installSocket(B, id, 'tok-b');
    await B.presence.setAgentPresence(id, { instanceId: B.id, connectionToken: 'tok-b' });
    const command = makeCommand();
    const data = sealedJob(B, id, command, 'tok-b');
    const job = { name: relayA.RELAY_SEND_JOB_NAME, data, timestamp: Date.now() } as never;

    await B.worker.processAgentCommandRelayJob(job);
    await B.worker.processAgentCommandRelayJob(job);

    expect(socket.frames).toHaveLength(1);
    await expect(ackOf(data.relayId)).resolves.toEqual({ status: 'sent', via: 'relay' });
    expect(await claimOf(id, command.id)).toBe('sent');
    B.ws.disconnectAgent(id);
  }, 20_000);

  it('a socket write that throws acks send_failed and keeps the claim: the command is never written again, on any socket', async () => {
    const id = agentId('throws');
    const broken = installSocket(B, id, 'tok-b1', { throws: true });
    await B.presence.setAgentPresence(id, { instanceId: B.id, connectionToken: 'tok-b1' });
    const command = makeCommand();
    const data = sealedJob(B, id, command, 'tok-b1');

    await B.worker.processAgentCommandRelayJob({ name: relayA.RELAY_SEND_JOB_NAME, data, timestamp: Date.now() } as never);

    expect(broken.sends).toBe(1);
    await expect(ackOf(data.relayId)).resolves.toEqual({ status: 'send_failed' });
    expect(await claimOf(id, command.id)).toBe('claimed');

    // The agent reconnects (a fresh socket on B) and the same command is
    // relayed again, through a real producer and consumer: the kept claim
    // answers it, nothing is written, and the producer reports it uncertain.
    await B.worker.initializeAgentCommandRelayWorker();
    const fresh = installSocket(B, id, 'tok-b2');
    await B.presence.setAgentPresence(id, { instanceId: B.id, connectionToken: 'tok-b2' });
    await expect(A.relay.dispatchCommandToAgent(id, command, { forceRelay: true })).resolves.toEqual({ status: 'indeterminate' });
    expect(fresh.sends).toBe(0);
    B.ws.disconnectAgent(id);
  }, 20_000);

  it('the producer answers its caller indeterminate for send_failed and relays nothing more', async () => {
    const id = agentId('send-failed-producer');
    await B.worker.initializeAgentCommandRelayWorker();
    const broken = installSocket(B, id, 'tok-b', { throws: true });
    await B.presence.setAgentPresence(id, { instanceId: B.id, connectionToken: 'tok-b' });
    const command = makeCommand();

    await expect(A.relay.dispatchCommandToAgent(id, command, { forceRelay: true })).resolves.toEqual({ status: 'indeterminate' });
    expect(broken.sends).toBe(1);
    expect(await claimOf(id, command.id)).toBe('claimed');
    // One relay job, answered send_failed: never relayed again.
    const acks = await relayAcks();
    expect(acks).toHaveLength(1);
    await expect(ackOf(acks[0]!.replace('agent-relay-ack:v1:', ''))).resolves.toEqual({ status: 'send_failed' });
    B.ws.disconnectAgent(id);
  }, 20_000);
});
