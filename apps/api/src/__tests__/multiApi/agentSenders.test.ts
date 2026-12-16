/**
 * #13656 W2b on two real API processes: a command sender on one process
 * reaches an agent whose socket another process owns, and a relay that times
 * out answers the caller's ordinary "not connected" error, never a 500.
 *
 * The sender is the monitor test route (POST /monitors/:id/test), one of the
 * three that called the socket map of their own process directly before. The
 * other two go through the same routing helper; what each answers for every
 * send result is in its own unit suite.
 *
 * The monitor and the agent's LAN address are inserted directly: monitors are
 * no longer authored through this API. The address makes the executor choice
 * deterministic (a device with an interface on the target's /24 is preferred).
 */
import { randomInt, randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Admin, API_1, API_2, API_2_CONTAINER, docker, eventually, isReady, openRedis, ownerOf, SimAgent } from './stack';

const POSTGRES_CONTAINER = 'breeze-multi-api-postgres';

interface TestAnswer { data: { status: string; error?: string } }

function sql(statement: string): void {
  docker('exec', POSTGRES_CONTAINER, 'psql', '-U', 'breeze', '-d', 'breeze', '-v', 'ON_ERROR_STOP=1', '-c', statement);
}

describe('a command sender across two real API processes (#13656 W2b)', () => {
  let redis: Redis;
  let admin: Admin;
  let agent: SimAgent;
  const monitorId = randomUUID();
  const subnet = `10.${randomInt(1, 255)}.${randomInt(0, 255)}`;

  const testMonitor = (base: string) =>
    admin.call<TestAnswer>(base, 'POST', `/monitors/${monitorId}/test`, undefined, [200]);
  const probes = () => agent.received.filter((frame) => frame.id.startsWith(`mon-${monitorId}-`));

  beforeAll(async () => {
    redis = openRedis();
    for (const base of [API_1, API_2]) {
      await eventually(`${base}/ready`, 60_000, async () => (await isReady(base)) || undefined);
    }
    admin = await Admin.login(API_1);
    agent = await SimAgent.enroll(API_2, await admin.enrollmentKey(API_1));
    await agent.connect(API_2);
    const onApi1 = await SimAgent.enroll(API_1, await admin.enrollmentKey(API_1));
    await onApi1.connect(API_1);
    const [owner, other] = await Promise.all([
      eventually('the api-2 lease', 5_000, () => ownerOf(redis, agent.agentId)),
      eventually('the api-1 lease', 5_000, () => ownerOf(redis, onApi1.agentId)),
    ]);
    onApi1.close();
    expect(owner).not.toBe(other);

    sql(`INSERT INTO device_network (device_id, org_id, interface_name, ip_address, is_primary)
         SELECT id, org_id, 'eth0', '${subnet}.9', true FROM devices WHERE id = '${agent.deviceId}'`);
    // Inactive: the worker's own scheduled check of an active monitor would
    // reach the same agent with the same command id prefix.
    sql(`INSERT INTO network_monitors (id, org_id, name, monitor_type, target, is_active)
         SELECT '${monitorId}', org_id, 'multi-api sender', 'icmp_ping', '${subnet}.5', false FROM devices WHERE id = '${agent.deviceId}'`);
  });

  afterAll(async () => {
    agent?.close();
    await redis?.quit();
  });

  it('a monitor test through api-1 reaches the agent api-2 owns, once', async () => {
    // api-1 answers for agents on another process only once it has seen that
    // process in the registry for the 40 s grace (services/instanceRegistry.ts).
    const queued = await eventually('a queued monitor test', 90_000, async () => {
      const { data } = await testMonitor(API_1);
      if (data.status === 'queued') return data;
      expect(data).toMatchObject({ status: 'failed', error: 'No online agent available' });
      return undefined;
    });
    expect(queued.error).toBeUndefined();
    await eventually('the probe at the agent', 5_000, async () => probes().length > 0 || undefined);
    expect(probes()).toHaveLength(1);
    expect(agent.connected).toBe(true);
  }, 120_000);

  it('a relay the owner never answers is "No online agent available" (200), and the command is never delivered late', async () => {
    const before = probes().length;
    docker('pause', API_2_CONTAINER);
    try {
      const started = Date.now();
      const { data } = await testMonitor(API_1);
      expect(data).toMatchObject({ status: 'failed', error: 'No online agent available' });
      // The relay waited for its transport deadline; the route did not fail.
      expect(Date.now() - started).toBeGreaterThan(5_000);
    } finally {
      docker('unpause', API_2_CONTAINER);
    }
    // api-2 resumes and takes the job, past its delivery deadline: expired.
    await new Promise((resolve) => { setTimeout(resolve, 3_000); });
    expect(probes()).toHaveLength(before);
  }, 60_000);
});
