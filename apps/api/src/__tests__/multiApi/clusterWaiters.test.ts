/**
 * #13656 W2d on two real API processes.
 *
 * A command-result await stays on the process that owns the agent socket: the
 * result (agent stdout) never crosses Redis in this wave. So the live session
 * list asked of the process that does NOT hold the socket answers what it
 * answers for an agent with no socket at all, `502 agent offline`, at once and
 * never a 500; asked of the owner it works as on one process. Routing the
 * request to the owner is W3a2 (#14257).
 *
 * Waiter signals across processes (tunnel Close, asset probe) are covered with
 * three module graphs on a real Redis in
 * src/__tests__/integration/clusterWaiters.integration.test.ts. Here: both
 * processes hold the waiter subscription from boot.
 */
import type Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Admin, API_1, API_2, eventually, isReady, metric, openRedis, ownerOf, PROXY, SimAgent, sleep } from './stack';

describe('waiters across two real API processes (#13656 W2d)', () => {
  let redis: Redis;
  let admin: Admin;
  let agent: SimAgent;

  beforeAll(async () => {
    redis = openRedis();
    for (const base of [API_1, API_2, PROXY]) {
      await eventually(`${base}/ready`, 60_000, async () => (await isReady(base)) || undefined);
    }
    admin = await Admin.login(API_1);
    agent = await SimAgent.enroll(API_2, await admin.enrollmentKey(API_2));
    await agent.connect(API_2);
    await eventually('the presence lease', 5_000, () => ownerOf(redis, agent.agentId));
  });

  afterAll(async () => {
    agent?.close();
    await redis?.quit();
  });

  it('both processes hold the waiter subscription', async () => {
    for (const base of [API_1, API_2]) {
      await eventually(`${base} waiter subscriber`, 30_000, async () =>
        (await metric(base, 'breeze_cluster_waiter_subscriber_up')) === 1 || undefined);
    }
  });

  it('the live session list on the non-owner answers 502 "agent offline" at once, and sends the agent nothing', async () => {
    const started = Date.now();
    const body = await admin.call<{ error?: string }>(API_1, 'GET', `/devices/${agent.deviceId}/sessions/live`, undefined, [502]);
    expect(body).toEqual({ error: 'agent offline' });
    expect(Date.now() - started).toBeLessThan(5_000);
    await sleep(500);
    expect(agent.received.filter((frame) => frame.type === 'list_sessions')).toEqual([]);
  });

  it('the live session list on the owner reaches the agent and answers its result', async () => {
    const answer = admin.call<{ data?: { deviceId: string; sessions: unknown[] } }>(
      API_2, 'GET', `/devices/${agent.deviceId}/sessions/live`,
    );
    const frame = await eventually('the list_sessions command', 5_000, async () =>
      agent.received.find((received) => received.type === 'list_sessions'));
    agent.complete(frame.id);
    await expect(answer).resolves.toEqual({ data: { deviceId: agent.deviceId, sessions: [] } });
  });
});
