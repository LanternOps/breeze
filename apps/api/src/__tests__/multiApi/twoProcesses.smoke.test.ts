/**
 * Smoke suite of the two-process API stack (#13656 W5a0, Task 2). It asserts
 * only what is true on main today. What two processes still get wrong is added
 * by the wave that fixes it (Task 3 of the plan): W2a lease convergence, W2b
 * pre-send retry after a move, W2d a waiter for a result that arrives on the
 * other process, W3b a forced move. W3a2 (a viewer on the non-owner entry) is in
 * slotRoutes.test.ts.
 *
 * Runs in order: the last test kills `api-2`.
 */
import type Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Admin, API_1, API_2, API_2_CONTAINER, docker, eventually, isReady, metric, openRedis, ownerOf, PROXY, SimAgent, sleep,
  stackSettled,
} from './stack';

const WS_CONNECTIONS = 'breeze_agent_ws_connections';
/**
 * From the kill until the survivor owns every agent: the proxy notices (2 s
 * check interval, 2 s timeout) while the test keeps redialling, and admission
 * lets the sockets in. Measured at 1.3 s in CI. Well under the 90 s presence
 * TTL, so a pass means the agents reconnected, not that a lease expired.
 */
const MOVE_WINDOW_MS = 30_000;

describe('two real API processes', () => {
  let redis: Redis;
  let admin: Admin;
  let key: string;
  let instance1: string;
  let instance2: string;
  const agents: SimAgent[] = [];
  let api2Killed = false;

  async function connectedAgent(via: string): Promise<{ agent: SimAgent; owner: string }> {
    // Only the socket goes through the proxy. The proxy picks round robin
    // (#14533): an enrolment through it before every socket would put every
    // socket on the same process.
    const agent = await SimAgent.enroll(via === PROXY ? API_1 : via, key);
    agents.push(agent);
    await agent.connect(via);
    const owner = await eventually('the presence lease', 5_000, () => ownerOf(redis, agent.agentId));
    return { agent, owner };
  }

  beforeAll(async () => {
    redis = openRedis();
    await stackSettled();
    admin = await Admin.login(API_1);
    key = await admin.enrollmentKey(API_2);
  });

  afterAll(async () => {
    for (const agent of agents) agent.close();
    await redis?.quit();
    // A failure between the kill and the restart must not fail the next local run.
    if (api2Killed) docker('start', API_2_CONTAINER);
  });

  it('runs two distinct live processes, each owning the sockets opened on it', async () => {
    const before = [await metric(API_1, WS_CONNECTIONS), await metric(API_2, WS_CONNECTIONS)];
    const first = await connectedAgent(API_1);
    const second = await connectedAgent(API_2);
    instance1 = first.owner;
    instance2 = second.owner;
    expect(instance1).not.toBe(instance2);
    // Each consumes its own relay queue. Only meaningful while both are known to
    // be up: a killed process's key outlives it by up to 30 s.
    expect(await redis.exists(`agent-relay-shard:${instance1}`, `agent-relay-shard:${instance2}`)).toBe(2);
    expect([await metric(API_1, WS_CONNECTIONS), await metric(API_2, WS_CONNECTIONS)])
      .toEqual([before[0]! + 1, before[1]! + 1]);
  });

  it('spreads proxied agent sockets over both processes', async () => {
    const owners = [];
    for (let i = 0; i < 4; i += 1) owners.push((await connectedAgent(PROXY)).owner);
    expect(new Set(owners)).toEqual(new Set([instance1, instance2]));
  });

  it('serves an agent enrolled through api-1 on api-2 over HTTP', async () => {
    const agent = await SimAgent.enroll(API_1, key);
    await agent.heartbeat(API_2);
    await agent.heartbeat(API_1);
    // And the console sees the device on the process that did not enroll it.
    const device = await admin.call<{ id: string }>(API_2, 'GET', `/devices/${agent.deviceId}`);
    expect(device.id).toBe(agent.deviceId);
  });

  it.each([
    { socketOn: 'api-1', owner: API_1, other: API_2 },
    { socketOn: 'api-2', owner: API_2, other: API_1 },
  ])('sends a command exactly once when the socket is on $socketOn and the other process dispatches', async ({ owner, other }) => {
    const { agent } = await connectedAgent(owner);
    const command = await admin.dispatch(other, agent.deviceId);
    expect(command.delivery).toBe('delivered');
    // Only the relay takes this claim; a local send never does.
    expect(await redis.get(`agent-relay-claim:${agent.agentId}:${command.id}`)).toBe('sent');
    await eventually('the command frame', 5_000, async () => agent.received.length > 0 || undefined);

    // Every other way the command could arrive again: a late relay (its job
    // lives 5 s), or a heartbeat claim on either process.
    await sleep(6_000);
    await agent.heartbeat(owner);
    await agent.heartbeat(other);
    expect(agent.received).toEqual([{ id: command.id, type: 'refresh_inventory' }]);

    agent.complete(command.id);
    await eventually('the result on the dispatching process', 10_000, async () =>
      (await admin.command(other, agent.deviceId, command.id))?.status === 'completed' || undefined);
  });

  it('moves the agents of a killed process to the survivor', async () => {
    const proxied: SimAgent[] = [];
    let onVictim = 0;
    for (let i = 0; i < 4; i += 1) {
      const { agent, owner } = await connectedAgent(PROXY);
      proxied.push(agent);
      if (owner === instance2) onVictim += 1;
    }
    expect(onVictim, 'no agent to move: every socket is on the survivor').toBeGreaterThan(0);

    docker('kill', API_2_CONTAINER);
    api2Killed = true;
    const killedAt = Date.now();
    await Promise.all(proxied.map((agent) => eventually(`${agent.agentId.slice(0, 8)} to move`, MOVE_WINDOW_MS, async () => {
      if (!agent.connected) await agent.connect(PROXY);
      return (await ownerOf(redis, agent.agentId)) === instance1 || undefined;
    })));
    console.log(`[multi-api] ${onVictim} of ${proxied.length} agents moved in ${Date.now() - killedAt} ms`);

    // The agents can be back before the proxy's next health check has taken
    // api-2 out; until then it still picks api-2 for some requests, and those
    // fail with 502 (it retries nothing, #14533).
    await eventually('the proxy to stop picking api-2', MOVE_WINDOW_MS, async () => {
      for (let i = 0; i < 6; i += 1) {
        if ((await fetch(`${PROXY}/health`)).status !== 200) return undefined;
      }
      return true;
    });

    // The survivor serves them fully through the proxy, with one process gone.
    for (const agent of proxied) {
      await agent.heartbeat(PROXY);
      const command = await admin.dispatch(PROXY, agent.deviceId);
      expect(command.delivery).toBe('delivered');
      await eventually('the command after the move', 5_000, async () => agent.received.some((c) => c.id === command.id) || undefined);
    }

    // Back as a new instance, and back in the proxy's rotation.
    docker('start', API_2_CONTAINER);
    api2Killed = false;
    await eventually('api-2 to be ready again', 120_000, async () => (await isReady(API_2)) || undefined);
    const { owner } = await connectedAgent(API_2);
    expect([instance1, instance2]).not.toContain(owner);
    const owners = new Set<string>();
    await eventually('the proxy to use api-2 again', 30_000, async () => {
      owners.add((await connectedAgent(PROXY)).owner);
      return owners.has(owner) || undefined;
    });
  }, 240_000);
});
