/**
 * Real-Redis and Postgres coverage for #15336: a relay whose caller gave up.
 *
 * A caller that hears nothing from the agent's owner withdraws the relay's
 * permit. Either the owner took it before, and the caller keeps its claim as
 * before, or nobody ever writes the command, and the caller releases it. The
 * two never happen together, whatever the owner does later
 * (services/agentCommandRelayPermit.ts).
 *
 * Instance A is the module graph this file imports statically; a fresh module
 * graph stands in for instance B (the pattern of
 * agentCommandRelayRetry.integration.test.ts). A owns the agents, B sends.
 * "A process that is dead" is one that claimed its shard and runs no consumer.
 *
 * A consumer that comes back late would also be stopped by its own clock
 * (`expiresAt`). The cases here set that clock back, so what stops it is the
 * permit alone.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/agentCommandRelayWithdraw.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import type { Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import * as redisA from '../../services/redis';
import * as presenceA from '../../services/agentPresence';
import * as relayA from '../../services/agentCommandRelay';
import * as wsA from '../../routes/agentWs';
import * as workerA from '../../jobs/agentCommandRelayWorker';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { encodeInstanceRecord, instanceOwnerKey } from '../../services/instanceRegistry';
import type { AgentCommand } from '../../routes/agentWs';
import type { RelayJobData, RelayQueueJobData } from '../../services/agentCommandRelay';
import { withSystemDbAccessContext } from '../../db';
import { executeCommand } from '../../services/commandQueue';
import { heartbeat, push, rowOf, seedDevice, type Seeded } from './commandReconcileFixtures';

interface Instance {
  id: string;
  redis: typeof import('../../services/redis');
  presence: typeof import('../../services/agentPresence');
  relay: typeof import('../../services/agentCommandRelay');
  ws: typeof import('../../routes/agentWs');
  worker: typeof import('../../jobs/agentCommandRelayWorker');
}

const A: Instance = { id: INSTANCE_ID, redis: redisA, presence: presenceA, relay: relayA, ws: wsA, worker: workerA };
let B: Instance;

/** A second API process as far as the relay can tell. Imports run one at a time (#11483). */
async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const identity = await import('../../services/instanceIdentity');
  const redis = await import('../../services/redis');
  const presence = await import('../../services/agentPresence');
  const relay = await import('../../services/agentCommandRelay');
  const ws = await import('../../routes/agentWs');
  const worker = await import('../../jobs/agentCommandRelayWorker');
  return { id: identity.INSTANCE_ID, redis, presence, relay, ws, worker };
}

const RUN = randomUUID().slice(0, 8);
const TOKEN = 'tok-a';
const redis = () => redisA.getRedis()!;
const makeCommand = (): AgentCommand => ({ id: randomUUID(), type: 'network_ping', payload: { probe: true } });

/** An agent whose socket is on `instance`, with the lease that says so. */
async function agentOn(instance: Instance, label: string, id = `agent-withdraw-${RUN}-${label}`, token = TOKEN) {
  const frames: string[] = [];
  instance.ws.registerConnection(id, { readyState: 1, send: (data: string) => { frames.push(data); } },
    { partnerId: 'partner-withdraw', trustState: 'trusted', connectionToken: token });
  await instance.presence.setAgentPresence(id, { instanceId: instance.id, connectionToken: token });
  return { id, frames, sent: () => frames.map((frame) => (JSON.parse(frame) as AgentCommand).id) };
}

/** The relay jobs waiting in A's shard. */
async function jobsOfA(): Promise<Array<Job<RelayQueueJobData>>> {
  return relayA.getAgentCommandRelayQueue(A.id).getJobs(['prioritized', 'waiting', 'delayed']);
}

async function onlyJobOfA(): Promise<Job<RelayQueueJobData> & { data: RelayJobData }> {
  await vi.waitFor(async () => expect(await jobsOfA()).toHaveLength(1), { timeout: 3_000, interval: 10 });
  return (await jobsOfA())[0] as Job<RelayQueueJobData> & { data: RelayJobData };
}

/** A's consumer runs the job on a clock that still reads one second before its deadline. */
async function runWithLateClock(job: { data: RelayJobData; name: string }): Promise<void> {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(job.data.expiresAt - 1_000);
  try {
    await A.worker.processAgentCommandRelayJob(job as never);
  } finally {
    clock.mockRestore();
  }
}

/** The acks A writes from now on are lost. */
function loseAcksOfA(): { mockRestore: () => void } {
  const client = redis();
  const original = client.set.bind(client);
  return vi.spyOn(client, 'set').mockImplementation(((...args: unknown[]) =>
    String(args[0]).startsWith('agent-relay-ack')
      ? Promise.reject(new Error('injected: the ack is lost'))
      : (original as (...a: unknown[]) => unknown)(...args)) as never);
}

beforeAll(async () => {
  B = await loadInstance();
  expect(B.id).not.toBe(A.id);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const instance of [A, B]) await instance.worker.shutdownAgentCommandRelayWorker();
});

afterAll(async () => {
  for (const instance of [B, A]) {
    await instance.relay.shutdownAgentCommandRelayQueue();
    await instance.redis.closeRedis();
  }
});

describe('a relay whose owner never answers (#15336)', () => {
  it('the owner died before it took the job: nothing was sent, and nothing is sent when it comes back', async () => {
    await A.worker.claimAgentCommandRelayShard();
    const agent = await agentOn(A, 'dead');
    const command = makeCommand();
    const startedAt = Date.now();

    await expect(B.relay.dispatchCommandToAgent(agent.id, command, { forceRelay: true })).resolves.toEqual({ status: 'expired' });
    expect(Date.now() - startedAt).toBeLessThan(relayA.RELAY_TRANSPORT_DEADLINE_MS + 500);

    await runWithLateClock(await onlyJobOfA());
    expect(agent.sent()).toEqual([]);
  }, 20_000);

  it('nor when the owner comes back after everything the relay left in Redis has expired', async () => {
    await A.worker.claimAgentCommandRelayShard();
    const agent = await agentOn(A, 'expired-keys');
    const command = makeCommand();
    await expect(B.relay.dispatchCommandToAgent(agent.id, command, { forceRelay: true })).resolves.toEqual({ status: 'expired' });
    const job = await onlyJobOfA();

    expect(await redis().keys('agent-relay-permit:*')).toEqual([`agent-relay-permit:${job.data.relayId}`]);
    await redis().del(`agent-relay-permit:${job.data.relayId}`);
    // The send claim is not there either.
    expect(await redis().exists(`agent-relay-claim:${agent.id}:${command.id}`)).toBe(0);

    await runWithLateClock(job);
    expect(agent.sent()).toEqual([]);
  }, 20_000);

  it('the owner is slow: it takes the job after the caller gave up, and writes nothing', async () => {
    await A.worker.claimAgentCommandRelayShard();
    const agent = await agentOn(A, 'slow');
    const command = makeCommand();
    // The owner is held at its lease read, its last step before the claim.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const client = redis();
    const get = client.get.bind(client);
    vi.spyOn(client, 'get').mockImplementation((async (...args: unknown[]) => {
      if (String(args[0]) === `agent-presence:${agent.id}`) await held;
      return (get as (...a: unknown[]) => unknown)(...args);
    }) as never);
    const pending = B.relay.dispatchCommandToAgent(agent.id, command, { forceRelay: true });
    const job = await onlyJobOfA();
    const consumer = A.worker.processAgentCommandRelayJob(job);

    await expect(pending).resolves.toEqual({ status: 'expired' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(job.data.expiresAt - 1_000);
    release();
    await consumer;
    clock.mockRestore();
    expect(agent.sent()).toEqual([]);
  }, 20_000);

  it('the owner wrote the command and its answer is lost: the caller keeps its claim', async () => {
    await A.worker.claimAgentCommandRelayShard();
    const agent = await agentOn(A, 'ack-lost');
    const command = makeCommand();
    const pending = B.relay.dispatchCommandToAgent(agent.id, command, { forceRelay: true });
    const job = await onlyJobOfA();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const lost = loseAcksOfA();
    await A.worker.processAgentCommandRelayJob(job);
    lost.mockRestore();

    await expect(pending).resolves.toEqual({ status: 'indeterminate' });
    expect(agent.sent()).toEqual([command.id]);
  }, 20_000);

  it('a job that runs a second time writes nothing, also when its send claim has expired', async () => {
    await A.worker.claimAgentCommandRelayShard();
    const agent = await agentOn(A, 'stalled');
    const command = makeCommand();
    const pending = B.relay.dispatchCommandToAgent(agent.id, command, { forceRelay: true });
    const job = await onlyJobOfA();
    await A.worker.processAgentCommandRelayJob(job);
    await expect(pending).resolves.toEqual({ status: 'sent', via: 'relay' });

    await redis().del(`agent-relay-claim:${agent.id}:${command.id}`);
    await runWithLateClock(job);
    expect(agent.sent()).toEqual([command.id]);
  }, 20_000);

  it('the same command relayed again after a withdrawal goes out once, on the connection that is there now', async () => {
    await A.worker.claimAgentCommandRelayShard();
    const before = await agentOn(A, 'again');
    const command = makeCommand();
    await expect(B.relay.dispatchCommandToAgent(before.id, command, { forceRelay: true })).resolves.toEqual({ status: 'expired' });
    const late = await onlyJobOfA();

    // The agent has reconnected on B, and the command is pushed again.
    const now = await agentOn(B, 'again', before.id, 'tok-b');
    await B.worker.initializeAgentCommandRelayWorker();
    await expect(B.relay.dispatchCommandToAgent(before.id, command, { forceRelay: true })).resolves.toEqual({ status: 'sent', via: 'relay' });

    // The lease names A again, so nothing but the permit stops A's old job.
    await A.presence.setAgentPresence(before.id, { instanceId: A.id, connectionToken: TOKEN });
    await redis().del(`agent-relay-claim:${before.id}:${command.id}`);
    await runWithLateClock(late);
    expect(now.sent()).toEqual([command.id]);
    expect(before.sent()).toEqual([]);
    B.ws.disconnectAgent(before.id);
  }, 30_000);

  it.each([
    ['its owner is dead', false],
    ['BullMQ runs its job once more', true],
  ])('Redis restarted since the permit was opened and %s: the caller keeps its claim, and nothing is written', async (_label, runs) => {
    await A.worker.claimAgentCommandRelayShard();
    const agent = await agentOn(A, `restarted-${String(runs)}`);
    const command = makeCommand();
    // The caller and the job name the run of the server before this one. What it
    // kept says `open`, as after a crash that lost the last writes: an earlier
    // run of the job may have taken the permit and sent the command.
    const client = B.redis.getRedis()!;
    const original = client.eval.bind(client);
    vi.spyOn(client, 'eval').mockImplementation((async (...args: unknown[]) => {
      const answer = await (original as (...a: unknown[]) => unknown)(...args);
      return args[3] === instanceOwnerKey(A.id) ? 'f'.repeat(40) : answer;
    }) as never);
    const pending = B.relay.dispatchCommandToAgent(agent.id, command, { forceRelay: true });
    const job = await onlyJobOfA();
    expect(job.data.permitRunId).toBe('f'.repeat(40));
    if (runs) await A.worker.processAgentCommandRelayJob(job);

    await expect(pending).resolves.toEqual({ status: 'indeterminate' });
    expect(await redis().get(`agent-relay-permit:${job.data.relayId}`)).toBe('open');
    expect(agent.sent()).toEqual([]);
  }, 20_000);

  it('a relay that was answered "not here" and sent on to an owner that never answers: neither of the two can write it', async () => {
    // A runs, but the agent has left it; B is where it is now, and does not consume.
    await A.worker.claimAgentCommandRelayShard();
    await B.worker.claimAgentCommandRelayShard();
    const registry = await import('../../services/instanceRegistry');
    const { UNSUPPORTED_TOPOLOGY_GRACE_MS, INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS } = registry;
    const now = Date.now();
    for (let ago = UNSUPPORTED_TOPOLOGY_GRACE_MS; ago >= 0; ago -= INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS) await registry.checkInstanceTopology(now - ago);
    expect(registry.provenPeerInstances()).toEqual([A.id]);
    const onB = await agentOn(B, 'sent-on', undefined, 'tok-b');
    await A.presence.setAgentPresence(onB.id, { instanceId: A.id, connectionToken: TOKEN });
    const command = makeCommand();
    const pending = B.relay.dispatchCommandToAgent(onB.id, command, { forceRelay: true });
    const first = await onlyJobOfA();
    await A.presence.setAgentPresence(onB.id, { instanceId: B.id, connectionToken: 'tok-b' });
    await A.worker.processAgentCommandRelayJob(first);

    await expect(pending).resolves.toEqual({ status: 'expired' });
    const [second] = (await B.relay.getAgentCommandRelayQueue(B.id).getJobs(['prioritized'])) as Array<Job<RelayQueueJobData> & { data: RelayJobData }>;
    expect(second!.data.relayId).not.toBe(first.data.relayId);
    expect(await redis().get(`agent-relay-permit:${second!.data.relayId}`)).toBe('withdrawn');

    const clock = vi.spyOn(Date, 'now').mockReturnValue(second!.data.expiresAt - 1_000);
    await B.worker.processAgentCommandRelayJob(second as never);
    // The first is over; a second run of it finds the agent elsewhere, as before.
    await A.worker.processAgentCommandRelayJob(first);
    clock.mockRestore();
    expect(onB.sent()).toEqual([]);
    B.ws.disconnectAgent(onB.id);
  }, 20_000);

  it('an owner of the previous release does not know permits: the caller keeps its claim, and the owner still delivers', async () => {
    const agent = await agentOn(A, 'previous-release');
    // Its registry record is a bare token, or lacks the entry.
    const { relayPermit: _new, ...record } = JSON.parse(encodeInstanceRecord('token')) as Record<string, unknown>;
    await redis().set(instanceOwnerKey(A.id), JSON.stringify(record), 'PX', 30_000);
    const command = makeCommand();
    const pending = B.relay.dispatchCommandToAgent(agent.id, command, { forceRelay: true });
    const job = await onlyJobOfA();

    await expect(pending).resolves.toEqual({ status: 'indeterminate' });
    // The job carries nothing that owner would have to know.
    expect(Object.keys(job.data).sort()).toEqual([
      'agentId', 'commandId', 'connectionToken', 'expiresAt', 'relayId', 'sealedCommand', 'targetInstanceId',
    ]);
    await runWithLateClock(job);
    expect(agent.sent()).toEqual([command.id]);
  }, 20_000);
});

describe('the row of a relay that was withdrawn (#15336)', () => {
  const permitStates = async () => {
    const keys = await redis().keys('agent-relay-permit:*');
    return Promise.all(keys.map((permit) => redis().get(permit)));
  };

  /** The device's agent has its lease on a process that has just died: its registry record is still there. */
  async function onDeadOwner(): Promise<Seeded> {
    const device = await seedDevice();
    const dead = randomUUID();
    const record = { ...JSON.parse(encodeInstanceRecord('token')) as Record<string, unknown>, instanceId: dead };
    await redis().set(instanceOwnerKey(dead), JSON.stringify(record), 'PX', 30_000);
    await A.presence.setAgentPresence(device.agentId, { instanceId: dead, connectionToken: TOKEN });
    return device;
  }

  it.each(['refresh_inventory', 'reboot', 'update', 'script'])('%s goes back to pending, and the next heartbeat takes it once', async (type) => {
    const device = await onDeadOwner();
    const id = await push(device, type);
    // It was relayed and withdrawn, not refused before.
    expect(await permitStates()).toEqual(['withdrawn']);
    expect(await rowOf(id)).toMatchObject({ status: 'pending', executedAt: null });

    expect((await heartbeat(device, null)).map((row) => row.id)).toEqual([id]);
    expect((await heartbeat(device, null)).map((row) => row.id)).toEqual([]);
    expect((await rowOf(id)).status).toBe('sent');
  }, 30_000);

  it('an install notes that it was sent once, keeps the note when it is handed over, and no other type has one', async () => {
    const device = await onDeadOwner();
    const install = await push(device, 'software_install');
    expect(await permitStates()).toEqual(['withdrawn']);
    expect(await rowOf(install)).toMatchObject({ status: 'pending', executedAt: null, result: { sentOnce: true } });
    expect((await heartbeat(device, null)).map((row) => row.id)).toEqual([install]);
    expect(await rowOf(install)).toMatchObject({ status: 'sent', result: { sentOnce: true } });

    const inventory = await push(device, 'refresh_inventory');
    expect(await rowOf(inventory)).toMatchObject({ status: 'pending', result: null });
  }, 30_000);

  it('a command whose caller waits for the answer: once it was told that there is none, nothing runs later', async () => {
    const device = await onDeadOwner();
    const result = await withSystemDbAccessContext(() => executeCommand(device.deviceId, 'file_delete', { path: '/tmp/x' }, { timeoutMs: 1_000 }));
    expect(await permitStates()).toEqual(['withdrawn']);
    expect(result.status).not.toBe('completed');
    // The caller may well have asked again since. An older write must not follow the newer one.
    expect((await rowOf(result.commandId!)).status).toBe('failed');
    expect((await heartbeat(device, null)).map((row) => row.id)).toEqual([]);
  }, 30_000);

  it('a later restart schedule waits behind the one that is being withdrawn, and the heartbeat hands both over in order', async () => {
    const device = await onDeadOwner();
    const pushed = push(device, 'schedule_reboot', { delayMinutes: 60 });
    await vi.waitFor(async () => expect((await redis().keys('agent-relay-permit:*')).length).toBe(1), { timeout: 3_000, interval: 10 });
    // Queued while the older one is on its way: held, not pushed.
    const newer = await push(device, 'schedule_reboot', { delayMinutes: 90 });
    expect((await rowOf(newer)).status).toBe('pending');
    expect((await heartbeat(device, null)).map((row) => row.id)).toEqual([]);

    const older = await pushed;
    expect((await heartbeat(device, null)).map((row) => row.id)).toEqual([older, newer]);
  }, 30_000);
});
