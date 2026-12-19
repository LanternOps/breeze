/**
 * The agent command relay consumer recovers on its own when slots are set
 * (#14533 round 3), and the proxy's probe never waits for it: a Redis outage
 * every process shares at boot must not take every process out of the
 * rotation, and a process whose shard was taken must claim it again once it
 * is free, never while another consumer holds it.
 *
 * Both processes run with REQUIRE_REDIS_ON_STARTUP=false
 * (docker/docker-compose.multi-api.test.yml), so they boot while Redis is
 * down. A process that booted so has no other queue consumers and its `/ready`
 * stays not ready until it restarts (unchanged by #14533), so this file
 * restarts both processes again at the end.
 */
import type Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API_1, API_2, API_2_CONTAINER, docker, eventually, isReady, metric, openRedis, PROXY, servedRequests, sleep, stackSettled,
} from './stack';

const API_1_CONTAINER = 'breeze-multi-api-1';
const REDIS_CONTAINER = 'breeze-multi-api-redis';
const RELAY_RUNNING = 'breeze_agent_command_relay_consumer_running';
/** The proxy's check interval plus its timeout (docker/Caddyfile.multi-api.test), with a margin. */
const PROXY_CHECK_MS = 6_000;
/** Counted requests: `HEAD /health` (see proxyUpstreams.test.ts). */
const served = (base: string) => servedRequests(base, '/health', true, 'HEAD');

async function status(url: string, init?: RequestInit): Promise<number> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
    await res.arrayBuffer();
    return res.status;
  } catch {
    return 0;
  }
}

const serving = (base: string) => status(`${base}/health/serving`);
const running = (container: string) => docker('inspect', '-f', '{{.State.Running}}', container) === 'true';
const startedAt = (container: string) => docker('inspect', '-f', '{{.State.StartedAt}}', container);

function tally(statuses: number[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of statuses) out[s] = (out[s] ?? 0) + 1;
  return out;
}

/** Both processes restarted with Redis up, ready, and the stack settled. */
async function restoreStack(): Promise<void> {
  if (!running(REDIS_CONTAINER)) docker('start', REDIS_CONTAINER);
  docker('restart', API_1_CONTAINER, API_2_CONTAINER);
  await eventually('both processes ready again', 240_000, async () =>
    ((await isReady(API_1).catch(() => false)) && (await isReady(API_2).catch(() => false))) || undefined);
  await stackSettled();
}

describe('the relay consumer recovers on its own with slots (#14533)', () => {
  let redis: Redis;

  beforeAll(async () => {
    await stackSettled();
    redis = openRedis();
  }, 240_000);

  afterAll(async () => {
    await redis?.quit().catch(() => {});
    await restoreStack();
  }, 400_000);

  it('every process boots while Redis is down: none is ejected, and each consumer starts once Redis is back, without a restart', async () => {
    docker('stop', REDIS_CONTAINER);
    try {
      docker('restart', API_1_CONTAINER, API_2_CONTAINER);
      await eventually('both processes to finish booting without Redis', 240_000, async () =>
        ((await serving(API_1)) === 200 && (await serving(API_2)) === 200) || undefined);
      expect([await metric(API_1, RELAY_RUNNING), await metric(API_2, RELAY_RUNNING)], 'no relay consumer while Redis is down').toEqual([0, 0]);

      // Neither process is taken out: the proxy answers and uses both.
      await sleep(PROXY_CHECK_MS);
      const before = [await served(API_1), await served(API_2)];
      const viaProxy: number[] = [];
      for (let i = 0; i < 10; i += 1) viaProxy.push(await status(`${PROXY}/health`, { method: 'HEAD' }));
      const deltas = [(await served(API_1)) - before[0]!, (await served(API_2)) - before[1]!];
      console.log(`[multi-api] both booted without Redis: proxy ${JSON.stringify(tally(viaProxy))}, served api-1/api-2 ${deltas.join('/')}`);
      expect(tally(viaProxy)).toEqual({ 200: 10 });
      expect(deltas[0], 'requests api-1 served').toBeGreaterThanOrEqual(3);
      expect(deltas[1], 'requests api-2 served').toBeGreaterThanOrEqual(3);

      // Redis back: each consumer starts in the process that is already running.
      const booted = [startedAt(API_1_CONTAINER), startedAt(API_2_CONTAINER)];
      docker('start', REDIS_CONTAINER);
      const probes: number[] = [];
      await eventually('both relay consumers to run', 120_000, async () => {
        probes.push(await serving(API_1), await serving(API_2));
        return ((await metric(API_1, RELAY_RUNNING)) === 1 && (await metric(API_2, RELAY_RUNNING)) === 1) || undefined;
      });
      console.log(`[multi-api] Redis back: probe answers while the consumers started ${JSON.stringify(tally(probes))}`);
      expect(tally(probes), 'served throughout').toEqual({ 200: probes.length });
      expect([startedAt(API_1_CONTAINER), startedAt(API_2_CONTAINER)], 'no restart').toEqual(booted);
    } finally {
      if (!running(REDIS_CONTAINER)) docker('start', REDIS_CONTAINER);
      await restoreStack();
    }
  }, 600_000);

  it('a shard taken by another consumer is claimed again once it is free, never before', async () => {
    // api-2's owner key, which is also its live-instance registry record.
    const keys = await redis.keys('agent-relay-shard:*');
    const records = await Promise.all(keys.map(async (key) => ({ key, record: JSON.parse((await redis.get(key)) ?? '{}') as { token?: string; slot?: string } })));
    const own = records.find((r) => r.record.slot === 'api-2');
    expect(own, `api-2's owner key among ${JSON.stringify(records.map((r) => r.record.slot))}`).toBeDefined();
    const { key, record } = own!;
    const foreign = JSON.stringify({ ...record, token: `foreign-${Date.now()}` });

    // Another consumer holds the key: api-2's next refresh finds it lost and stops consuming.
    await redis.set(key, foreign, 'PX', 60_000);
    const probes: number[] = [];
    await eventually('api-2 to stop consuming its lost shard', 30_000, async () => {
      probes.push(await serving(API_2));
      return (await metric(API_2, RELAY_RUNNING)) === 0 || undefined;
    });

    // While that consumer keeps its key alive, api-2 never takes it.
    const holdUntil = Date.now() + 40_000;
    while (Date.now() < holdUntil) {
      await redis.pexpire(key, 60_000);
      probes.push(await serving(API_2));
      expect(await redis.get(key), 'the live owner keeps its key').toBe(foreign);
      expect(await metric(API_2, RELAY_RUNNING)).toBe(0);
      await sleep(2_000);
    }

    // The other consumer is gone: api-2 claims the shard again with a new token and consumes.
    await redis.del(key);
    await eventually('api-2 to consume its shard again', 60_000, async () => {
      probes.push(await serving(API_2));
      return (await metric(API_2, RELAY_RUNNING)) === 1 || undefined;
    });
    const reclaimed = JSON.parse((await redis.get(key)) ?? '{}') as { token?: string; slot?: string };
    expect(reclaimed.slot).toBe('api-2');
    expect(reclaimed.token).toBeDefined();
    expect(reclaimed.token).not.toBe(record.token);
    console.log(`[multi-api] lost shard: probe answers throughout ${JSON.stringify(tally(probes))}`);
    expect(tally(probes), 'api-2 served throughout').toEqual({ 200: probes.length });
    expect(docker('logs', '--since', '5m', API_2_CONTAINER)).toContain('relay consumer is running again');
  }, 300_000);
});
