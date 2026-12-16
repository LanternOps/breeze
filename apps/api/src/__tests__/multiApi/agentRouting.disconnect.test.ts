/**
 * #13656 W2c on two real API processes: a disconnect issued through one
 * process closes the agent socket another process owns.
 *
 * Before W2c the decommission route closed only the socket of the process that
 * served the request. An agent connected to the other process kept its command
 * channel until a credential re-check closed it (up to 30 s, and with 4001,
 * not the decommission's 4041). agentRouting.disconnect now publishes a fan-out
 * after the request commits, and every process closes its own socket for the
 * agent.
 *
 * Commands dispatched from the non-owner (sent exactly once) are covered by
 * twoProcesses.smoke.test.ts: agentRouting.dispatch is the relay facade's
 * dispatchCommandToAgent, which that test drives through the command route.
 */
import type Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Admin, API_1, API_2, eventually, isReady, openRedis, ownerOf, PROXY, SimAgent } from './stack';

/** Well under the 30 s credential re-check, so a pass is the fan-out, not the re-check. */
const FANOUT_WINDOW_MS = 5_000;

/**
 * The close code of the agent's socket. stack.ts keeps the socket private;
 * this suite only listens on it.
 */
function closeCode(agent: SimAgent): Promise<number> {
  const socket = (agent as unknown as { socket: WebSocket | null }).socket;
  if (!socket) throw new Error('the agent is not connected');
  return new Promise((resolve) => socket.addEventListener('close', (event) => resolve(event.code)));
}

describe('agent routing across two real API processes (#13656 W2c)', () => {
  let redis: Redis;
  let admin: Admin;
  let key: string;
  const agents: SimAgent[] = [];

  beforeAll(async () => {
    redis = openRedis();
    for (const base of [API_1, API_2, PROXY]) {
      await eventually(`${base}/ready`, 60_000, async () => (await isReady(base)) || undefined);
    }
    admin = await Admin.login(API_1);
    key = await admin.enrollmentKey(API_1);
  });

  afterAll(async () => {
    for (const agent of agents) agent.close();
    await redis?.quit();
  });

  it('a decommission through api-1 closes the agent socket that api-2 owns, with the decommission code', async () => {
    const onApi1 = await SimAgent.enroll(API_1, key);
    agents.push(onApi1);
    await onApi1.connect(API_1);
    const instance1 = await eventually('the api-1 lease', 5_000, () => ownerOf(redis, onApi1.agentId));

    const agent = await SimAgent.enroll(API_2, key);
    agents.push(agent);
    await agent.connect(API_2);
    const owner = await eventually('the api-2 lease', 5_000, () => ownerOf(redis, agent.agentId));
    expect(owner).not.toBe(instance1);
    const closed = closeCode(agent);

    // Admin.call is typed for GET and POST; DELETE goes through the same request.
    const call = admin.call.bind(admin) as unknown as (
      base: string, method: string, route: string, body?: unknown, ok?: readonly number[],
    ) => Promise<unknown>;
    await call(API_1, 'DELETE', `/devices/${agent.deviceId}`);

    const code = await Promise.race([
      closed,
      new Promise<'timeout'>((resolve) => { setTimeout(() => resolve('timeout'), FANOUT_WINDOW_MS); }),
    ]);
    expect(code).toBe(4041);
    // The agent on api-1 is not in the decommissioned device and stays connected.
    expect(onApi1.connected).toBe(true);
  });
});
