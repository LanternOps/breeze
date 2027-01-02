/**
 * #15336 on two real API processes: a command for an agent whose process does
 * not answer the relay. The process that dispatches withdraws the relay: the
 * command goes back to the queue and the agent's next heartbeat takes it. Once,
 * whatever became of the owner:
 *   - it is only slow, and answers within the delivery deadline;
 *   - it is frozen past the deadline, and finds the job when it runs again;
 *   - it was killed, and the agent has moved to the other process.
 *
 * Runs in order: the last test kills `api-2`, and starts it again.
 */
import type Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  Admin, API_1, API_2, API_2_CONTAINER, type CommandRow, docker, eventually, isReady, openRedis, ownerOf, PROXY, SimAgent, sleep,
  stackSettled,
} from './stack';

/** The dispatching process waits at most 7 s for the relay; the route adds little. */
const ANSWERED_WITHIN_MS = 12_000;

describe('a command whose agent\'s process does not answer the relay (#15336)', () => {
  let redis: Redis;
  let admin: Admin;
  let key: string;
  const agents: SimAgent[] = [];
  let api2: 'running' | 'paused' | 'killed' = 'running';

  async function agentOnApi2(): Promise<SimAgent> {
    const agent = await SimAgent.enroll(API_2, key);
    agents.push(agent);
    await agent.connect(API_2);
    await eventually('the presence lease', 5_000, () => ownerOf(redis, agent.agentId));
    return agent;
  }

  const queue = (agent: SimAgent, type: string) =>
    admin.call<CommandRow & { delivery: string }>(API_1, 'POST', `/devices/${agent.deviceId}/commands`, { type }, [201]);
  const statusOf = async (agent: SimAgent, id: string) => (await admin.command(API_1, agent.deviceId, id))?.status;
  const receivedIds = (agent: SimAgent) => agent.received.map(({ id }) => id);

  function resumeApi2(): void {
    if (api2 === 'paused') docker('unpause', API_2_CONTAINER);
    if (api2 === 'killed') docker('start', API_2_CONTAINER);
    api2 = 'running';
  }

  beforeAll(async () => {
    redis = openRedis();
    await stackSettled();
    admin = await Admin.login(API_1);
    key = await admin.enrollmentKey(API_1);
  });

  // A process that was frozen refuses new agent sockets for about 35 s.
  beforeEach(() => stackSettled());
  // A case that failed half way must not fail the next one, or the next file.
  afterEach(() => resumeApi2());

  // The next file may count on the proxy using both processes: it takes api-2
  // back only some seconds after api-2 is ready.
  afterAll(async () => {
    try {
      await stackSettled();
      const api2Instance = await ownerOf(redis, (await agentOnApi2()).agentId);
      await eventually('the proxy to use api-2 again', 60_000, async () => {
        const agent = await SimAgent.enroll(PROXY, key);
        agents.push(agent);
        await agent.connect(PROXY);
        const owner = await eventually('the lease', 5_000, () => ownerOf(redis, agent.agentId));
        return owner === api2Instance || undefined;
      });
    } finally {
      for (const agent of agents) agent.close();
      await redis?.quit();
    }
  });

  it('a slow owner that answers in time delivers it, once', async () => {
    const agent = await agentOnApi2();
    docker('pause', API_2_CONTAINER);
    api2 = 'paused';
    const queued = queue(agent, 'refresh_inventory');
    await sleep(1_000);
    resumeApi2();

    const { id, delivery } = await queued;
    expect(delivery).toBe('delivered');
    await sleep(6_000);
    await agent.heartbeat(API_1);
    await agent.heartbeat(API_2);
    expect(receivedIds(agent)).toEqual([id]);
  });

  it('a frozen owner finds the job when it runs again, and does not send what the heartbeat has taken', async () => {
    const agent = await agentOnApi2();
    docker('pause', API_2_CONTAINER);
    api2 = 'paused';
    const startedAt = Date.now();
    const { id, delivery } = await queue(agent, 'refresh_inventory');
    expect(delivery).toBe('queued_live');
    expect(Date.now() - startedAt).toBeLessThan(ANSWERED_WITHIN_MS);
    expect(await statusOf(agent, id)).toBe('pending');

    await agent.heartbeat(API_1);
    expect(receivedIds(agent)).toEqual([id]);

    resumeApi2();
    await eventually('api-2 to take its waiting job', 10_000, async () =>
      (await redis.zcard(`bull:agent-command-relay-${await ownerOf(redis, agent.agentId)}:prioritized`)) === 0 || undefined);
    await sleep(3_000);
    // Its socket is still there: nothing but the relay's own checks kept the command from going out.
    expect(agent.connected).toBe(true);
    await agent.heartbeat(API_1);
    expect(receivedIds(agent)).toEqual([id]);
  });

  it('a killed owner: queued before the agent is back, each command arrives once after it is', async () => {
    const types = ['refresh_inventory', 'reboot'];
    const moved = await Promise.all(types.map(() => agentOnApi2()));
    docker('kill', API_2_CONTAINER);
    api2 = 'killed';

    // The agents are not back yet: their leases and api-2's registry record still name it.
    const queued = await Promise.all(moved.map((agent, i) => queue(agent, types[i]!)));
    expect(queued.map(({ delivery }) => delivery)).toEqual(types.map(() => 'queued_live'));
    for (const [i, agent] of moved.entries()) expect(await statusOf(agent, queued[i]!.id)).toBe('pending');

    for (const [i, agent] of moved.entries()) {
      await agent.connect(API_1);
      await agent.heartbeat(API_1);
      await agent.heartbeat(API_1);
      expect(agent.received).toEqual([{ id: queued[i]!.id, type: types[i] }]);
      agent.complete(queued[i]!.id);
      await eventually('the result', 10_000, async () => (await statusOf(agent, queued[i]!.id)) === 'completed' || undefined);
    }

    resumeApi2();
    await eventually('api-2 to be ready again', 120_000, async () => (await isReady(API_2)) || undefined);
    for (const [i, agent] of moved.entries()) expect(receivedIds(agent)).toEqual([queued[i]!.id]);
  }, 240_000);
});
