/**
 * Real-Redis integration coverage for the wave-3.5b (#4084) socket-affinity
 * command relay: fenced presence leases (`agentPresence.ts`), the sealed
 * relay envelope + at-most-once send claim + ack channel
 * (`agentCommandRelay.ts`), the api-role consumer (`agentCommandRelayWorker.ts`),
 * and the `dispatchCommandToAgent` facade's local-vs-relay branching.
 *
 * The mocked unit suites (`agentPresence.test.ts`, `agentCommandRelay.test.ts`,
 * `agentCommandRelayWorker.test.ts`) stub `./redis` and `../routes/agentWs`
 * wholesale, so they can assert shape and control flow but cannot prove:
 *   1. The Lua fencing scripts (refresh/delete-if-token-matches) actually
 *      behave correctly against a real Redis (not a hand-rolled mock of
 *      `redis.eval`), including real PTTL/PEXPIRE semantics.
 *   2. A real BullMQ Worker draining this instance's real relay shard
 *      (`agent-command-relay-<INSTANCE_ID>`, #4134; the cross-instance
 *      routing is in agentCommandRelayShards.integration.test.ts) can
 *      deliver a byte-identical `{id,type,payload}` frame to a real
 *      "socket" — the actual cross-process proof this wave exists to give
 *      (a same-process `forceRelay: true` dispatch + real consumer stands in
 *      for the true two-process split, which arrives with 3.5d's compose
 *      topology — see the plan's Self-Review Notes).
 *   3. The AAD-bound (v3) envelope really carries no plaintext into the
 *      Redis-persisted job payload, and really fails closed on a stale
 *      binding.
 *   4. The claim CAS is genuinely at-most-once against real Redis EVAL, and
 *      owner-mismatch/expiry fail the way the design demands — not just
 *      what a mocked `getRedis()` was told to return.
 *
 * No Postgres fixtures are used (presence/relay state is pure Redis), but
 * this suite still needs the full rig up because the shared `setup.ts`
 * unconditionally requires both Postgres and Redis to be reachable before
 * any file in this config runs (see `mfaStepUpGrant.integration.test.ts`'s
 * header for the identical note). `setup.ts`'s global `beforeEach` also
 * `flushdb()`s Redis before every test in this file, so each test starts
 * from an empty keyspace — this suite still closes every Worker it creates
 * per test (open BullMQ/ioredis handles don't die on a flushdb) and
 * namespaces every agentId with a per-run UUID so a shard sharing this
 * Redis with another run can't collide (#3066).
 *
 * Run:
 *   pnpm test-stack up --force   # or: docker compose -f docker-compose.test.yml up -d
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/agentCommandRelay.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import type { Worker } from 'bullmq';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { closeRedis, getRedis } from '../../services/redis';
import { INSTANCE_ID } from '../../services/instanceIdentity';
import {
  AGENT_PRESENCE_TTL_MS,
  releaseAgentPresence,
  readAgentPresence,
  writeAgentPresenceFenced,
  setAgentPresence,
} from '../../services/agentPresence';
import {
  awaitRelayAck,
  dispatchCommandToAgent,
  getAgentCommandRelayQueue,
  markRelaySendComplete,
  openRelayCommand,
  pollRelayAck,
  sealRelayCommand,
  shutdownAgentCommandRelayQueue,
  type RelayEnvelopeBinding,
  type RelayJobData,
  type RelayQueueJobData,
} from '../../services/agentCommandRelay';
import {
  evictAgentSockets,
  RELAY_EVICT_JOB_NAME,
  type RelayEvictJobData,
} from '../../services/agentCommandRelayEvict';
import { acquireRelayShard } from '../../services/agentCommandRelayShard';
import { createAgentCommandRelayWorker } from '../../jobs/agentCommandRelayWorker';
import { __installAgentSocketForTest, registerConnection } from '../../routes/agentWs';
import type { AgentCommand } from '../../routes/agentWs';

// Namespaced per invocation so a shard sharing this Redis with another
// concurrent run can never collide on the same agentId (#3066 cleanup
// discipline — see the header above and the plan's Task 9 note).
const RUN = randomUUID().slice(0, 8);
function agentId(label: string): string {
  return `agent-int-${RUN}-${label}`;
}

/** `connectionToken`: the socket's own, which its presence lease names (as in production). Random when absent. */
function installFakeSocket(id: string, connectionToken?: string): string[] {
  const frames: string[] = [];
  if (connectionToken === undefined) {
    __installAgentSocketForTest(id, { readyState: 1, send: (data: string) => frames.push(data) });
  } else {
    registerConnection(id, { readyState: 1, send: (data: string) => frames.push(data) },
      { partnerId: 'test-partner', trustState: 'trusted', connectionToken });
  }
  return frames;
}

const activeWorkers: Worker<RelayQueueJobData>[] = [];
async function startConsumer(): Promise<Worker<RelayQueueJobData>> {
  // Producers enqueue only on a shard with an owner key (#4134); the bare
  // Worker below skips initialize, so take the key the way it would.
  // setup.ts flushes Redis before every test, so this is per test.
  expect(await acquireRelayShard(INSTANCE_ID, `int-${RUN}`)).toBe('acquired');
  const worker = createAgentCommandRelayWorker();
  activeWorkers.push(worker);
  return worker;
}

function makeCommand(overrides: Partial<AgentCommand> = {}): AgentCommand {
  return { id: randomUUID(), type: 'network_ping', payload: { probe: true }, ...overrides };
}

afterEach(async () => {
  await Promise.all(activeWorkers.splice(0).map((w) => w.close()));
  await getAgentCommandRelayQueue(INSTANCE_ID).obliterate({ force: true }).catch(() => {});
});

afterAll(async () => {
  await shutdownAgentCommandRelayQueue();
  // Quit the shared BullMQ/ioredis singleton so vitest can exit.
  await closeRedis();
});

describe('agent command relay — real Redis (wave 3.5b, #4084)', () => {
  it('presence lifecycle: set/read roundtrip, token-fenced refresh/clear, PTTL bounds', async () => {
    const id = agentId('presence-1');

    await setAgentPresence(id, { instanceId: 'inst-a', connectionToken: 'tok-a' });
    expect(await readAgentPresence(id)).toEqual({ instanceId: 'inst-a', connectionToken: 'tok-a' });

    const holder = { connectionToken: 'tok-a', acceptedAt: performance.now(), epoch: null as number | null };
    expect((await writeAgentPresenceFenced(id, 'inst-a', holder)).result).toBe('created');
    const older = { connectionToken: 'tok-older', acceptedAt: 0, epoch: holder.epoch! - 1 };

    // An older connection never clears (fencing).
    expect(await releaseAgentPresence(id, older)).toBe('superseded');
    expect(await readAgentPresence(id)).not.toBeNull();

    // Shrink the TTL first so a refresh has something to measure — otherwise
    // the write's own PX 90000 would satisfy the same bounds regardless of
    // whether the refresh actually ran.
    const key = 'agent-presence:' + id;
    const redis = getRedis();
    expect(redis).not.toBeNull();
    await redis!.pexpire(key, 3_000);

    // An older connection must NOT extend the shrunk TTL either.
    expect((await writeAgentPresenceFenced(id, 'inst-b', older)).result).toBe('superseded');
    expect(await redis!.pttl(key)).toBeLessThanOrEqual(3_000);

    // The holder refreshes — and actually extends the lease back out.
    expect((await writeAgentPresenceFenced(id, 'inst-a', holder)).result).toBe('refreshed');
    const pttl = await redis!.pttl(key);
    expect(pttl).toBeGreaterThan(AGENT_PRESENCE_TTL_MS - 5_000);
    expect(pttl).toBeLessThanOrEqual(AGENT_PRESENCE_TTL_MS);

    // The holder clears.
    expect(await releaseAgentPresence(id, holder)).toBe('released');
    expect(await readAgentPresence(id)).toBeNull();
  });

  it('forced-relay E2E: exactly one frame reaches the agent, byte-identical to the command', async () => {
    const id = agentId('e2e-1');
    const frames = installFakeSocket(id, 't-int');
    await setAgentPresence(id, { instanceId: INSTANCE_ID, connectionToken: 't-int' });
    await startConsumer();

    const command = makeCommand();
    const outcome = await dispatchCommandToAgent(id, command, { forceRelay: true });

    expect(outcome).toEqual({ status: 'sent', via: 'relay' });
    expect(frames).toHaveLength(1);
    expect(JSON.parse(frames[0]!)).toEqual(command);
  }, 10_000);

  it('no plaintext in the queue: the raw job never contains the secret, but openRelayCommand recovers it', async () => {
    const id = agentId('plaintext-1');
    const command = makeCommand({ payload: { credential: 'sup3r-s3cret' } });
    const relayId = randomUUID();
    const binding: RelayEnvelopeBinding = {
      agentId: id, commandId: command.id, targetInstanceId: INSTANCE_ID, expiresAt: Date.now() + 5_000,
    };
    const sealedCommand = sealRelayCommand(command, binding);
    const data: RelayJobData = {
      relayId, agentId: id, commandId: command.id, targetInstanceId: binding.targetInstanceId,
      connectionToken: 'tok-plain', expiresAt: binding.expiresAt, sealedCommand,
    };
    // No consumer running — this asserts the job's AT-REST shape.
    await getAgentCommandRelayQueue(INSTANCE_ID).add('relay-send', data, { jobId: `relay-${relayId}` });

    const job = await getAgentCommandRelayQueue(INSTANCE_ID).getJob(`relay-${relayId}`);
    expect(job).toBeTruthy();
    expect(JSON.stringify(job!.data)).not.toContain('sup3r-s3cret');

    const opened = openRelayCommand((job!.data as RelayJobData).sealedCommand, binding);
    expect(opened).toEqual(command);
  });

  it('stale presence (no socket installed) → offline, no frame', async () => {
    const id = agentId('stale-1');
    // Presence exists (an admission hint) but no socket was ever installed —
    // the consumer's own activeConnections map is authoritative.
    await setAgentPresence(id, { instanceId: INSTANCE_ID, connectionToken: 't-stale' });
    await startConsumer();

    const outcome = await dispatchCommandToAgent(id, makeCommand(), { forceRelay: true });
    expect(outcome).toEqual({ status: 'offline' });
  }, 10_000);

  it('owner fencing: presence re-set to a new token between enqueue and consumer start → owner_mismatch, no frame', async () => {
    const id = agentId('fence-1');
    const frames = installFakeSocket(id);
    const command = makeCommand();
    const relayId = randomUUID();
    const expiresAt = Date.now() + 5_000;

    // The lease used to build the enqueued job's binding/connectionToken.
    await setAgentPresence(id, { instanceId: INSTANCE_ID, connectionToken: 'orig-token' });
    const binding: RelayEnvelopeBinding = { agentId: id, commandId: command.id, targetInstanceId: INSTANCE_ID, expiresAt };
    const sealedCommand = sealRelayCommand(command, binding);
    const data: RelayJobData = {
      relayId, agentId: id, commandId: command.id, targetInstanceId: INSTANCE_ID,
      connectionToken: 'orig-token', expiresAt, sealedCommand,
    };
    await getAgentCommandRelayQueue(INSTANCE_ID).add('relay-send', data, { jobId: `relay-${relayId}` });

    // A newer connection takes over the lease AFTER the job was built.
    await setAgentPresence(id, { instanceId: INSTANCE_ID, connectionToken: 'other-token' });

    await startConsumer();
    const outcome = await awaitRelayAck(relayId, 5_000);

    expect(outcome).toEqual({ status: 'owner_mismatch' });
    expect(frames).toHaveLength(0);
  }, 10_000);

  it('expired job: consumer acks expired without sending', async () => {
    const id = agentId('expired-1');
    const frames = installFakeSocket(id);
    const command = makeCommand();
    const relayId = randomUUID();
    const binding: RelayEnvelopeBinding = {
      agentId: id, commandId: command.id, targetInstanceId: INSTANCE_ID, expiresAt: Date.now() - 1_000,
    };
    const sealedCommand = sealRelayCommand(command, binding);
    const data: RelayJobData = {
      relayId, agentId: id, commandId: command.id, targetInstanceId: INSTANCE_ID,
      connectionToken: 't-expired', expiresAt: binding.expiresAt, sealedCommand,
    };
    await getAgentCommandRelayQueue(INSTANCE_ID).add('relay-send', data, { jobId: `relay-${relayId}` });

    await startConsumer();
    const outcome = await awaitRelayAck(relayId, 5_000);

    expect(outcome).toEqual({ status: 'expired' });
    expect(frames).toHaveLength(0);
  }, 10_000);

  it('at-most-once: a pre-marked send claim short-circuits — ack sent, ZERO new frames', async () => {
    const id = agentId('once-1');
    const frames = installFakeSocket(id);
    await setAgentPresence(id, { instanceId: INSTANCE_ID, connectionToken: 't-once' });
    const command = makeCommand();
    await markRelaySendComplete(id, command.id);
    await startConsumer();

    const outcome = await dispatchCommandToAgent(id, command, { forceRelay: true });

    expect(outcome).toEqual({ status: 'sent', via: 'relay' });
    expect(frames).toHaveLength(0);
  }, 10_000);

  it('local-first: a locally-connected agent without forceRelay never touches the queue', async () => {
    const id = agentId('local-1');
    const frames = installFakeSocket(id);
    await setAgentPresence(id, { instanceId: INSTANCE_ID, connectionToken: 't-local' });

    const outcome = await dispatchCommandToAgent(id, makeCommand());

    expect(outcome).toEqual({ status: 'sent', via: 'local' });
    expect(frames).toHaveLength(1);
    expect(await getAgentCommandRelayQueue(INSTANCE_ID).count()).toBe(0);
  });

  it('no presence → no enqueue: forced relay on a fresh agentId is offline, queue stays empty', async () => {
    const id = agentId('nopresence-1');

    const outcome = await dispatchCommandToAgent(id, makeCommand(), { forceRelay: true });

    expect(outcome).toEqual({ status: 'offline' });
    expect(await getAgentCommandRelayQueue(INSTANCE_ID).count()).toBe(0);
  });

  // #4142 W2: relay-evict over the real shard queue and BullMQ consumer.
  describe('relay-evict', () => {
    function installClosableSocket(id: string, connectionToken: string): Array<[number, string]> {
      const closes: Array<[number, string]> = [];
      const ws = { readyState: 1, send: () => {}, close: (code: number, reason: string) => { closes.push([code, reason]); } };
      registerConnection(id, ws, { partnerId: 'test-partner', trustState: 'trusted', connectionToken });
      return closes;
    }

    it('the consumer closes only the connection whose token the job carries, and acks per entry', async () => {
      const fenced = agentId('evict-fenced');
      const replaced = agentId('evict-replaced');
      const fencedCloses = installClosableSocket(fenced, 'tok-current');
      const replacedCloses = installClosableSocket(replaced, 'tok-newer');
      const relayId = randomUUID();
      const data: RelayEvictJobData = {
        relayId, targetInstanceId: INSTANCE_ID, expiresAt: Date.now() + 5_000, awaitAck: true,
        entries: [
          { agentId: fenced, connectionToken: 'tok-current', code: 4041, reason: 'quick support session ended' },
          // The producer read a lease that a reconnect has since replaced.
          { agentId: replaced, connectionToken: 'tok-stale', code: 4041, reason: 'quick support session ended' },
        ],
      };
      await getAgentCommandRelayQueue(INSTANCE_ID).add(RELAY_EVICT_JOB_NAME, data, { jobId: `relay-${relayId}` });

      await startConsumer();
      const ack = await pollRelayAck(relayId, 5_000);

      expect(ack).toEqual({
        kind: 'evict',
        outcomes: {
          [fenced]: { status: 'closed', via: 'relay' },
          [replaced]: { status: 'owner_mismatch' },
        },
      });
      expect(fencedCloses).toEqual([[4041, 'quick support session ended']]);
      expect(replacedCloses).toEqual([]);
    }, 10_000);

    it('producer to consumer: a lease naming this instance with no socket here is not_connected', async () => {
      const id = agentId('evict-stale-lease');
      await setAgentPresence(id, { instanceId: INSTANCE_ID, connectionToken: 'tok-gone' });
      await startConsumer();

      const outcomes = await evictAgentSockets([{ agentId: id, code: 4001, reason: 'Tenant suspended' }]);

      expect(outcomes.get(id)).toEqual({ status: 'not_connected' });
    }, 10_000);

    it('a locally held socket is closed locally and nothing is enqueued', async () => {
      const id = agentId('evict-local');
      const closes = installClosableSocket(id, 'tok-local');
      await setAgentPresence(id, { instanceId: INSTANCE_ID, connectionToken: 'tok-local' });

      const outcomes = await evictAgentSockets([{ agentId: id, code: 4001, reason: 'Tenant suspended' }]);

      expect(outcomes.get(id)).toEqual({ status: 'closed', via: 'local' });
      expect(closes).toEqual([[4001, 'Tenant suspended']]);
      expect(await getAgentCommandRelayQueue(INSTANCE_ID).count()).toBe(0);
    });
  });
});
