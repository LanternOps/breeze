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

import * as redisA from '../../services/redis';
import * as relayA from '../../services/agentCommandRelay';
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
  return { id: identity.INSTANCE_ID, redis, presence, relay, ws, worker, followUp };
}

const RUN = randomUUID().slice(0, 8);
let B: Owner;

/** The agent's socket on B; the ids of the command frames it received, in order. */
function socketOnB(agentId: string): string[] {
  const ids: string[] = [];
  B.ws.registerConnection(agentId, {
    readyState: 1,
    send: (data: string) => {
      const frame = JSON.parse(data) as { id?: string };
      if (frame.id) ids.push(frame.id);
    },
  }, { partnerId: 'partner-follow-up-order', trustState: 'trusted' });
  return ids;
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
});
