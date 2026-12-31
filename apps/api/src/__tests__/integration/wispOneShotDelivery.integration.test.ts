/**
 * B20: one-shot delivery of an unattended Wisp action, on real Redis, a real
 * BullMQ relay shard and real Postgres (#12956 W03b, D6).
 *
 * Two API instances in one process, the way agentCommandRelayShards
 * .integration.test.ts builds them: A (this module graph) is the producer, B (a
 * fresh module graph with its own INSTANCE_ID and socket map) owns the agent's
 * socket and consumes its own shard. The binding (agent, B, connection token,
 * absolute deadline) is taken "at claim time" by each test and travels
 * unchanged to B's guarded write.
 *
 *   - Refused before anything leaves A → not_sent: no connection, parked,
 *     untrusted (local binding), no live shard, seal failure (relay binding).
 *   - Once `relay-send-once` is enqueued, every answer is could_not_confirm:
 *     a write reported by B, a refusal by B, an `offline` ack.
 *   - A stalled job processed twice after a write: one write.
 *   - The connection replaced after the claim: B refuses, never re-binds.
 *   - `cancelUnwrittenCommand`: `sent → cancelled` on the caller's context.
 *
 * setup.ts flushes Redis and truncates Postgres before every test.
 *
 * Run (per-worktree test stack up):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/wispOneShotDelivery.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { Queue, Worker } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import * as redisA from '../../services/redis';
import * as relayA from '../../services/agentCommandRelay';
import * as shardA from '../../services/agentCommandRelayShard';
import * as wsA from '../../routes/agentWs';
import * as workerA from '../../jobs/agentCommandRelayWorker';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import { RELAY_SEND_ONCE_JOB_NAME, type OneShotBinding, type RelayOnceJobData } from '../../services/agentCommandOneShot';
import { cancelUnwrittenCommand } from '../../services/commandQueue';
import { setAgentPresence } from '../../services/agentPresence';
import { withSystemDbAccessContext } from '../../db';
import { deviceCommands } from '../../db/schema';
import type { AgentCommand } from '../../routes/agentWs';
import { getTestDb } from './setup';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';

interface Instance {
  id: string;
  redis: typeof import('../../services/redis');
  relay: typeof import('../../services/agentCommandRelay');
  shard: typeof import('../../services/agentCommandRelayShard');
  ws: typeof import('../../routes/agentWs');
  worker: typeof import('../../jobs/agentCommandRelayWorker');
}

const A: Instance = { id: INSTANCE_ID, redis: redisA, relay: relayA, shard: shardA, ws: wsA, worker: workerA };

/** A second API process as far as the relay can tell (imports one at a time, #11483). */
async function loadInstance(): Promise<Instance> {
  vi.resetModules();
  const identity = await import('../../services/instanceIdentity');
  const redis = await import('../../services/redis');
  const relay = await import('../../services/agentCommandRelay');
  const shard = await import('../../services/agentCommandRelayShard');
  const ws = await import('../../routes/agentWs');
  const worker = await import('../../jobs/agentCommandRelayWorker');
  return { id: identity.INSTANCE_ID, redis, relay, shard, ws, worker };
}

const RUN = randomUUID().slice(0, 8);
const agentId = (label: string) => `agent-once-${RUN}-${label}-${randomUUID().slice(0, 4)}`;
const TOKEN = 'tok-bound-at-claim';

function makeCommand(): AgentCommand {
  return { id: randomUUID(), type: 'manage_services', payload: { action: 'restart', name: 'Spooler' } };
}

/**
 * A socket on `instance`, with the presence lease its real `onOpen` would set
 * (`lease: false` leaves presence untouched).
 */
async function installSocket(
  instance: Instance,
  id: string,
  opts: { connectionToken?: string; parked?: boolean; trustState?: 'trusted' | 'probation' | 'restricted'; lease?: boolean } = {},
): Promise<string[]> {
  const frames: string[] = [];
  const connectionToken = opts.connectionToken ?? TOKEN;
  instance.ws.registerConnection(id, { readyState: 1, send: (data: string) => frames.push(data) }, {
    partnerId: 'partner-int',
    trustState: opts.trustState ?? 'trusted',
    parked: opts.parked,
    connectionToken,
  });
  if (opts.lease !== false) await setAgentPresence(id, { instanceId: instance.id, connectionToken });
  return frames;
}

function bindingTo(instance: Instance, id: string, overrides: Partial<OneShotBinding> = {}): OneShotBinding {
  return { agentId: id, instanceId: instance.id, connectionToken: TOKEN, deadlineAt: Date.now() + 15_000, ...overrides };
}

/** PostgreSQL's clock now, in epoch milliseconds. */
async function databaseNowMs(): Promise<number> {
  const rows = Array.from((await getTestDb().execute(sql`
    SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS ms`)) as unknown as Iterable<{ ms: string }>);
  return Number(rows[0]!.ms);
}

/**
 * Moves this process's wall clock (`Date.now`) by `offsetMs` against
 * PostgreSQL's, for every module graph in the process. Monotonic time
 * (`performance.now`) and timers are left alone.
 */
function skewAppClock(offsetMs: number): void {
  const realNow = Date.now.bind(Date);
  clockSpies.push(vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs));
}
const clockSpies: Array<{ mockRestore(): void }> = [];

/** A `relay-send-once` job for B, as A's producer would build it. */
function onceJobFor(id: string, command: AgentCommand, deadlineAt: number): { name: string; data: RelayOnceJobData } {
  const sealedCommand = relayA.sealRelayCommand(command, {
    agentId: id, commandId: command.id, targetInstanceId: B.id, expiresAt: deadlineAt,
  });
  return {
    name: RELAY_SEND_ONCE_JOB_NAME,
    data: {
      relayId: `relay-${randomUUID()}`, agentId: id, commandId: command.id,
      targetInstanceId: B.id, connectionToken: TOKEN, deadlineAt, sealedCommand,
    },
  };
}

async function queueKeys(instanceId: string): Promise<string[]> {
  const redis = redisA.getRedis()!;
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', `bull:${relayA.agentCommandRelayQueueName(instanceId)}:*`, 'COUNT', 500);
    keys.push(...batch);
    cursor = next;
  } while (cursor !== '0');
  return keys;
}

async function claimState(id: string, commandId: string): Promise<string | null> {
  return redisA.getRedis()!.get(`agent-relay-claim:${id}:${commandId}`);
}

async function ackOf(relayId: string): Promise<unknown> {
  const raw = await redisA.getRedis()!.get(`agent-relay-ack:v1:${relayId}`);
  return raw === null ? undefined : relayA.openRelayAck(relayId, raw);
}

let B: Instance;
const extraWorkers: Worker[] = [];
const extraQueues: Queue[] = [];

beforeAll(async () => {
  B = await loadInstance();
  expect(B.id).not.toBe(A.id);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  clockSpies.splice(0).forEach((spy) => spy.mockRestore());
  await Promise.all(extraWorkers.splice(0).map((w) => w.close()));
  await Promise.all(extraQueues.splice(0).map((q) => q.close()));
  for (const instance of [A, B]) await instance.worker.shutdownAgentCommandRelayWorker();
});

afterAll(async () => {
  for (const instance of [B, A]) {
    await instance.relay.shutdownAgentCommandRelayQueue();
    await instance.redis.closeRedis();
  }
});

describe('B20: refused before the hand-off leaves the claiming process → not sent', () => {
  // Local bindings run on B: B's producer and B's socket map share one module
  // graph (A's lazy socket import resolves to the newest graph, B's).
  it('local binding, no connection → not_sent no_connection', async () => {
    const id = agentId('no-conn');
    // The lease still names B, but B's socket is gone.
    await setAgentPresence(id, { instanceId: B.id, connectionToken: TOKEN });
    await expect(B.relay.dispatchClaimedCommandOnce(bindingTo(B, id), makeCommand()))
      .resolves.toEqual({ kind: 'not_sent', reason: 'no_connection' });
  });

  it('local binding, parked connection → not_sent parked, nothing written', async () => {
    const id = agentId('parked');
    const frames = await installSocket(B, id, { parked: true });
    await expect(B.relay.dispatchClaimedCommandOnce(bindingTo(B, id), makeCommand()))
      .resolves.toEqual({ kind: 'not_sent', reason: 'parked' });
    expect(frames).toEqual([]);
  });

  it('local binding, untrusted connection under enforce → not_sent untrusted, nothing written', async () => {
    vi.stubEnv('IS_HOSTED', 'true');
    vi.stubEnv('PARTNER_TRUST_MODE', 'enforce');
    const id = agentId('untrusted');
    const frames = await installSocket(B, id, { trustState: 'probation' });
    await expect(B.relay.dispatchClaimedCommandOnce(bindingTo(B, id), makeCommand()))
      .resolves.toEqual({ kind: 'not_sent', reason: 'untrusted' });
    expect(frames).toEqual([]);
  });

  // The one-shot send writes only to a trusted socket, in every trust mode:
  // shadow mode admits a probation or restricted socket for ordinary commands,
  // never for this one.
  it.each(['probation', 'restricted'] as const)(
    'local binding, %s connection under shadow → not_sent untrusted, nothing written',
    async (trustState) => {
      vi.stubEnv('IS_HOSTED', 'true');
      vi.stubEnv('PARTNER_TRUST_MODE', 'shadow');
      const id = agentId(`shadow-${trustState}`);
      const frames = await installSocket(B, id, { trustState });
      await expect(B.relay.dispatchClaimedCommandOnce(bindingTo(B, id), makeCommand()))
        .resolves.toEqual({ kind: 'not_sent', reason: 'untrusted' });
      expect(frames).toEqual([]);
    },
  );

  it('local binding, trusted connection under shadow → written (a healthy agent stays sendable)', async () => {
    vi.stubEnv('IS_HOSTED', 'true');
    vi.stubEnv('PARTNER_TRUST_MODE', 'shadow');
    const id = agentId('shadow-trusted');
    const frames = await installSocket(B, id);
    const command = makeCommand();
    await expect(B.relay.dispatchClaimedCommandOnce(bindingTo(B, id), command))
      .resolves.toEqual({ kind: 'written', via: 'local' });
    expect(frames).toEqual([JSON.stringify(command)]);
  });

  it('local binding, bound and trusted → written/local (the control for the refusals above)', async () => {
    const id = agentId('local-ok');
    const frames = await installSocket(B, id);
    const command = makeCommand();
    await expect(B.relay.dispatchClaimedCommandOnce(bindingTo(B, id), command))
      .resolves.toEqual({ kind: 'written', via: 'local' });
    expect(frames).toEqual([JSON.stringify(command)]);
  });

  it('relay binding, the bound instance\'s shard has no consumer → not_sent, nothing enqueued', async () => {
    const id = agentId('dead-shard');
    const frames = await installSocket(B, id);
    await expect(A.relay.dispatchClaimedCommandOnce(bindingTo(B, id), makeCommand()))
      .resolves.toEqual({ kind: 'not_sent', reason: 'shard_not_live' });
    expect(await queueKeys(B.id)).toEqual([]);
    expect(frames).toEqual([]);
  });

  it('relay binding, the envelope cannot be sealed → not_sent, nothing enqueued', async () => {
    await B.worker.initializeAgentCommandRelayWorker();
    const id = agentId('seal');
    const frames = await installSocket(B, id);
    vi.stubEnv('APP_ENCRYPTION_KEY_ID', '');
    vi.stubEnv('SECRET_ENCRYPTION_KEY_ID', '');
    await expect(A.relay.dispatchClaimedCommandOnce(bindingTo(B, id), makeCommand()))
      .resolves.toEqual({ kind: 'not_sent', reason: 'seal_failed' });
    const queue = new Queue(relayA.agentCommandRelayQueueName(B.id), { connection: redisA.getBullMQConnection() });
    extraQueues.push(queue);
    expect(await queue.getJobs(['waiting', 'prioritized', 'active', 'completed', 'failed'])).toEqual([]);
    expect(frames).toEqual([]);
  });
});

describe('B20: once relay-send-once is enqueued, every answer is could_not_confirm', () => {
  it('B writes to the bound connection → could_not_confirm with relayReportedWrite; one frame', async () => {
    await B.worker.initializeAgentCommandRelayWorker();
    const id = agentId('written');
    const frames = await installSocket(B, id);
    const command = makeCommand();
    await expect(A.relay.dispatchClaimedCommandOnce(bindingTo(B, id), command))
      .resolves.toEqual({ kind: 'could_not_confirm', reason: 'relay_reported_write', relayReportedWrite: true });
    expect(frames).toEqual([JSON.stringify(command)]);
    expect(await claimState(id, command.id)).toBe('sent');
  }, 20_000);

  it('a stalled job processed twice after a write → one write; the producer\'s answer stays could_not_confirm', async () => {
    await B.worker.initializeAgentCommandRelayWorker();
    const id = agentId('stalled');
    const frames = await installSocket(B, id);
    const command = makeCommand();
    const first = await A.relay.dispatchClaimedCommandOnce(bindingTo(B, id), command);
    expect(first).toEqual({ kind: 'could_not_confirm', reason: 'relay_reported_write', relayReportedWrite: true });
    expect(frames).toHaveLength(1);

    // BullMQ hands the same job (same id, same data) out again, as after a stall.
    const queue = new Queue<RelayOnceJobData>(relayA.agentCommandRelayQueueName(B.id), { connection: redisA.getBullMQConnection() });
    extraQueues.push(queue);
    const job = await queue.getJob(`relay-once-${command.id}`);
    expect(job?.name).toBe(RELAY_SEND_ONCE_JOB_NAME);
    expect(job?.data).toMatchObject({ agentId: id, commandId: command.id, targetInstanceId: B.id, connectionToken: TOKEN });
    await B.worker.processAgentCommandRelayJob(job as never);

    expect(frames).toHaveLength(1);
    // The first answer stands (#15350); the producer reads this one as could_not_confirm, see above.
    expect(await ackOf(job!.data.relayId)).toEqual({ status: 'sent', via: 'relay' });
    expect(await claimState(id, command.id)).toBe('sent');

    // The same command dispatched again: the deterministic job id makes the
    // enqueue a no-op, no consumer answers, and it is still not "not sent".
    await expect(A.relay.dispatchClaimedCommandOnce(bindingTo(B, id, { deadlineAt: Date.now() + 1_000 }), command))
      .resolves.toEqual({ kind: 'could_not_confirm', reason: 'relay_no_ack', relayReportedWrite: false });
    expect(frames).toHaveLength(1);
  }, 20_000);

  it('a relay `offline` ack after the enqueue → could_not_confirm, never not_sent', async () => {
    // A consumer on B's shard that answers `offline` for every job.
    expect(await shardA.acquireRelayShard(B.id, `int-${RUN}`)).toBe('acquired');
    const offline = new Worker<RelayOnceJobData>(relayA.agentCommandRelayQueueName(B.id), async (job) => {
      await relayA.writeRelayAck(job.data.relayId, { status: 'offline' });
    }, { connection: redisA.getBullMQConnection() });
    extraWorkers.push(offline);
    const id = agentId('offline-ack');
    await expect(A.relay.dispatchClaimedCommandOnce(bindingTo(B, id), makeCommand()))
      .resolves.toEqual({ kind: 'could_not_confirm', reason: 'relay_ack_offline', relayReportedWrite: false });
  }, 20_000);

  it('B has no connection for the agent → B refuses after its claim; the producer answers could_not_confirm', async () => {
    await B.worker.initializeAgentCommandRelayWorker();
    const id = agentId('b-no-conn');
    const command = makeCommand();
    await expect(A.relay.dispatchClaimedCommandOnce(bindingTo(B, id), command))
      .resolves.toEqual({ kind: 'could_not_confirm', reason: 'relay_ack_not_sent', relayReportedWrite: false });
    // The claim is never released: a redelivery could not write either.
    expect(await claimState(id, command.id)).toBe('claimed');
  }, 20_000);

  it('the connection was replaced after the claim (new lease token) → B refuses the binding and never re-binds', async () => {
    await B.worker.initializeAgentCommandRelayWorker();
    const id = agentId('rebound');
    const command = makeCommand();
    const bound = bindingTo(B, id); // the claim read TOKEN
    // The agent reconnects to B before the job runs: a new connection and lease.
    const frames = await installSocket(B, id, { connectionToken: 'tok-after-reconnect' });
    await A.relay.dispatchClaimedCommandOnce(bound, command).then((outcome) => {
      expect(outcome).toEqual({ kind: 'could_not_confirm', reason: 'relay_ack_not_sent', relayReportedWrite: false });
    });
    expect(frames).toEqual([]);
    expect(await claimState(id, command.id)).toBe('claimed');
  }, 20_000);

  it('B holds a probation socket under shadow → B writes nothing; the producer answers could_not_confirm', async () => {
    vi.stubEnv('IS_HOSTED', 'true');
    vi.stubEnv('PARTNER_TRUST_MODE', 'shadow');
    await B.worker.initializeAgentCommandRelayWorker();
    const id = agentId('relay-shadow');
    const frames = await installSocket(B, id, { trustState: 'probation' });
    const command = makeCommand();
    await expect(A.relay.dispatchClaimedCommandOnce(bindingTo(B, id), command))
      .resolves.toEqual({ kind: 'could_not_confirm', reason: 'relay_ack_not_sent', relayReportedWrite: false });
    expect(frames).toEqual([]);
  }, 20_000);
});

describe('B20: the one-shot send writes only to a socket that still holds the presence lease', () => {
  const ELSEWHERE = 'instance-c';

  it('relay: the agent reconnected on another instance while its old socket on B stays open → B writes nothing', async () => {
    await B.worker.initializeAgentCommandRelayWorker();
    const id = agentId('moved-relay');
    const frames = await installSocket(B, id); // the claim bound B and TOKEN
    const command = makeCommand();
    // The reconnect on C replaces the lease; nothing closes B's socket.
    await setAgentPresence(id, { instanceId: ELSEWHERE, connectionToken: 'tok-on-c' });
    expect(B.ws.isAgentConnected(id)).toBe(true);

    await expect(A.relay.dispatchClaimedCommandOnce(bindingTo(B, id), command))
      .resolves.toEqual({ kind: 'could_not_confirm', reason: 'relay_ack_not_sent', relayReportedWrite: false });
    expect(frames).toEqual([]);
    // The claim is kept: a redelivery of the job cannot write either.
    expect(await claimState(id, command.id)).toBe('claimed');
  }, 20_000);

  it('relay: B\'s consumer acks the refusal as not_sent lease_changed', async () => {
    const id = agentId('moved-ack');
    const frames = await installSocket(B, id);
    await setAgentPresence(id, { instanceId: ELSEWHERE, connectionToken: 'tok-on-c' });
    const job = onceJobFor(id, makeCommand(), (await databaseNowMs()) + 10_000);
    await B.worker.processAgentCommandRelayJob(job as never);
    expect(await ackOf(job.data.relayId)).toEqual({ status: 'not_sent', reason: 'lease_changed' });
    expect(frames).toEqual([]);
  });

  it('relay: no lease at all → B writes nothing', async () => {
    const id = agentId('no-lease-ack');
    const frames = await installSocket(B, id, { lease: false });
    const job = onceJobFor(id, makeCommand(), (await databaseNowMs()) + 10_000);
    await B.worker.processAgentCommandRelayJob(job as never);
    expect(await ackOf(job.data.relayId)).toEqual({ status: 'not_sent', reason: 'lease_changed' });
    expect(frames).toEqual([]);
  });

  it('local: the lease moved to another instance after the claim → not_sent lease_changed, nothing written', async () => {
    const id = agentId('moved-local');
    const frames = await installSocket(B, id);
    await setAgentPresence(id, { instanceId: ELSEWHERE, connectionToken: 'tok-on-c' });
    await expect(B.relay.dispatchClaimedCommandOnce(bindingTo(B, id), makeCommand()))
      .resolves.toEqual({ kind: 'not_sent', reason: 'lease_changed' });
    expect(frames).toEqual([]);
  });

  it('local: the lease names B but another connection token → not_sent lease_changed, nothing written', async () => {
    const id = agentId('retoken-local');
    const frames = await installSocket(B, id);
    await setAgentPresence(id, { instanceId: B.id, connectionToken: 'tok-newer' });
    await expect(B.relay.dispatchClaimedCommandOnce(bindingTo(B, id), makeCommand()))
      .resolves.toEqual({ kind: 'not_sent', reason: 'lease_changed' });
    expect(frames).toEqual([]);
  });
});

describe('B20/B29: the writer bounds the deadline by database time, whatever its own clock says', () => {
  const SKEW_MS = 20_000;

  it('local: app clock behind the database, deadline passed by database time → not_sent deadline_passed, nothing written', async () => {
    const id = agentId('slow-clock-local');
    const frames = await installSocket(B, id);
    const deadlineAt = (await databaseNowMs()) - 2_000;
    skewAppClock(-SKEW_MS); // the app clock still sees 18 s left
    await expect(B.relay.dispatchClaimedCommandOnce(bindingTo(B, id, { deadlineAt }), makeCommand()))
      .resolves.toEqual({ kind: 'not_sent', reason: 'deadline_passed' });
    expect(frames).toEqual([]);
  });

  it('local: app clock ahead of the database, deadline still ahead by database time → written', async () => {
    const id = agentId('fast-clock-local');
    const frames = await installSocket(B, id);
    const command = makeCommand();
    const deadlineAt = (await databaseNowMs()) + 10_000;
    skewAppClock(SKEW_MS); // the app clock sees the deadline 10 s ago
    await expect(B.relay.dispatchClaimedCommandOnce(bindingTo(B, id, { deadlineAt }), command))
      .resolves.toEqual({ kind: 'written', via: 'local' });
    expect(frames).toEqual([JSON.stringify(command)]);
  });

  it('relay consumer: app clock behind the database, deadline passed by database time → no write', async () => {
    const id = agentId('slow-clock-relay');
    const frames = await installSocket(B, id);
    const job = onceJobFor(id, makeCommand(), (await databaseNowMs()) - 2_000);
    skewAppClock(-SKEW_MS);
    await B.worker.processAgentCommandRelayJob(job as never);
    expect(await ackOf(job.data.relayId)).toEqual({ status: 'expired' });
    expect(frames).toEqual([]);
  });

  it('relay consumer: app clock ahead of the database, deadline still ahead by database time → one write', async () => {
    const id = agentId('fast-clock-relay');
    const frames = await installSocket(B, id);
    const command = makeCommand();
    const job = onceJobFor(id, command, (await databaseNowMs()) + 10_000);
    skewAppClock(SKEW_MS);
    await B.worker.processAgentCommandRelayJob(job as never);
    expect(await ackOf(job.data.relayId)).toEqual({ status: 'sent', via: 'relay' });
    expect(frames).toEqual([JSON.stringify(command)]);
  });

  it('relay end to end: app clock ahead of the database, deadline still ahead by database time → B writes once', async () => {
    await B.worker.initializeAgentCommandRelayWorker();
    const id = agentId('fast-clock-e2e');
    const frames = await installSocket(B, id);
    const command = makeCommand();
    const deadlineAt = (await databaseNowMs()) + 10_000;
    skewAppClock(SKEW_MS);
    await expect(A.relay.dispatchClaimedCommandOnce(bindingTo(B, id, { deadlineAt }), command))
      .resolves.toEqual({ kind: 'could_not_confirm', reason: 'relay_reported_write', relayReportedWrite: true });
    expect(frames).toEqual([JSON.stringify(command)]);
  }, 20_000);
});

describe('cancelUnwrittenCommand on Postgres', () => {
  async function sentCommand(status = 'sent'): Promise<string> {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    const device = await createDevice({ orgId: org.id, siteId: site.id });
    const [row] = await getTestDb()
      .insert(deviceCommands)
      .values({ deviceId: device.id, type: 'manage_services', payload: { action: 'restart', name: 'Spooler' }, status })
      .returning({ id: deviceCommands.id });
    return row!.id;
  }
  async function rowOf(id: string) {
    const [row] = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id));
    return row!;
  }

  it('sent → cancelled with the server marker, on the caller\'s system context; a second call finds it no longer sent', async () => {
    const id = await sentCommand();
    await expect(withSystemDbAccessContext(() => cancelUnwrittenCommand(id, { reason: 'wisp_not_delivered' })))
      .resolves.toBe('cancelled');
    const row = await rowOf(id);
    expect(row.status).toBe('cancelled');
    expect(row.completedAt).toBeInstanceOf(Date);
    expect(row.result).toEqual({
      status: 'cancelled', cancelledBy: 'server', notWritten: true, reason: 'wisp_not_delivered',
      error: 'Command cancelled before delivery (wisp_not_delivered)',
    });
    await expect(withSystemDbAccessContext(() => cancelUnwrittenCommand(id))).resolves.toBe('not_sent_state');
  });

  it('a row whose agent result already arrived is left alone → not_sent_state', async () => {
    const id = await sentCommand('completed');
    await expect(withSystemDbAccessContext(() => cancelUnwrittenCommand(id))).resolves.toBe('not_sent_state');
    expect((await rowOf(id)).status).toBe('completed');
  });

  it('rolls back with the caller\'s transaction', async () => {
    const id = await sentCommand();
    await expect(withSystemDbAccessContext(async () => {
      await cancelUnwrittenCommand(id);
      throw new Error('the caller\'s transaction fails after the cancel');
    })).rejects.toThrow(/caller's transaction fails/);
    expect((await rowOf(id)).status).toBe('sent');
  });

  it('outside a DB context → throws, nothing written', async () => {
    const id = await sentCommand();
    await expect(cancelUnwrittenCommand(id)).rejects.toThrow(/must run inside withDbAccessContext/);
    expect((await rowOf(id)).status).toBe('sent');
  });
});
