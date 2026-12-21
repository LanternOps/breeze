/**
 * The shipped multi-API topology (#13656 W5a, #14260) against two real
 * processes: the stack runs deploy/docker-compose.multi-api.yml, and its proxy
 * runs the shipped docker/Caddyfile.prod as render-caddy-api-slots.sh renders
 * it for the slots (no test-only proxy file).
 *
 * Runs in order. The last case stops `api-1`, the AI slot's process, and
 * starts it again itself.
 */
import { request } from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { API_1, docker, eventually, isReady, PROXY, sleep, stackSettled } from './stack';

const CADDY_CONTAINER = 'breeze-multi-api-caddy';
const API_1_CONTAINER = 'breeze-multi-api-1';
/** The proxy's check interval plus its timeout (render-caddy-api-slots.sh), with a margin. */
const PROXY_CHECK_MS = 6_000;
const SLOTS = ['api-1', 'api-2'];

async function status(url: string, init?: RequestInit): Promise<number> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    await res.arrayBuffer();
    return res.status;
  } catch {
    return 0;
  }
}

/** The status of one GET with a Host header of our own (fetch does not let a caller set Host). */
function statusWithHost(url: string, host: string): Promise<number> {
  return new Promise((resolve) => {
    const req = request(url, { headers: { host }, timeout: 10_000 }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', () => resolve(0));
    req.on('timeout', () => req.destroy());
    req.end();
  });
}

function tally(statuses: number[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of statuses) out[s] = (out[s] ?? 0) + 1;
  return out;
}

function api1Running(): boolean {
  return docker('inspect', '-f', '{{.State.Running}}', API_1_CONTAINER) === 'true';
}

interface ProxyHandler {
  handler: string;
  upstreams?: Array<{ dial?: string }>;
  stream_close_delay?: number;
  load_balancing?: { retries?: number; try_duration?: number; try_interval?: number; retry_match?: unknown[]; selection_policy?: { policy?: string } };
  transport?: { protocol?: string; keep_alive?: { enabled?: boolean } };
  health_checks?: { active?: Record<string, unknown>; passive?: unknown };
}

/** Every reverse_proxy handler of the configuration the proxy loaded. */
function loadedProxies(): ProxyHandler[] {
  const config = JSON.parse(docker('exec', CADDY_CONTAINER, 'wget', '-qO-', 'http://127.0.0.1:2019/config/')) as unknown;
  const out: ProxyHandler[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    if ((node as { handler?: unknown }).handler === 'reverse_proxy') out.push(node as ProxyHandler);
    Object.values(node).forEach(walk);
  };
  walk(config);
  return out;
}

describe('the shipped multi-API topology (#14260)', () => {
  afterAll(async () => {
    if (!api1Running()) docker('start', API_1_CONTAINER);
    await eventually('api-1 to be ready again', 180_000, async () => (await isReady(API_1)) || undefined);
    await stackSettled();
  }, 300_000);

  it('the proxy runs the shipped file: every pooled route over the slots, the settled check, dial-only retries, the reload delay', () => {
    const proxies = loadedProxies();
    const pooled = proxies.filter((p) => (p.upstreams?.length ?? 0) > 1);
    // streaming, OAuth, OAuth well-known, API upgrades, API, tunnel site.
    expect(pooled).toHaveLength(6);
    for (const proxy of pooled) {
      expect(proxy.upstreams!.map((u) => u.dial)).toEqual(SLOTS.map((s) => `${s}:3001`));
      expect(proxy.load_balancing?.selection_policy?.policy).toBe('round_robin');
      // Enough retries that a fresh round-robin pick finds a live process
      // with requests in parallel: 10 ms apart, for at most 5 s (#14740).
      // Caddy's JSON durations are nanoseconds.
      expect(proxy.load_balancing?.retries).toBe(24);
      expect(proxy.load_balancing?.try_interval).toBe(10 * 1e6);
      expect(proxy.load_balancing?.try_duration).toBe(5 * 1e9);
      // Retries only where the connection failed: the match never matches a
      // request that reached a process, and no connection is reused.
      expect(proxy.load_balancing?.retry_match).toEqual([{ expression: 'false' }]);
      expect(proxy.transport?.keep_alive?.enabled).toBe(false);
      expect(proxy.health_checks?.active).toMatchObject({ uri: '/health/serving', fails: 2, passes: 2 });
      expect(proxy.health_checks?.passive).toBeUndefined();
      expect(proxy.stream_close_delay).toBe(5 * 60 * 1e9);
    }
    // No route is left on the one-process upstream.
    expect(proxies.filter((p) => p.upstreams?.some((u) => u.dial === 'api:3001'))).toEqual([]);
  });

  it('the proxy runs the shipped file: its tunnel-domain guard answers, which no test-only proxy file had', async () => {
    // Two labels under the tunnel suffix miss the one-label tunnel site and
    // reach the app site, whose first route refuses them.
    expect(await statusWithHost(`${PROXY}/health`, 'a.b.multi-api-tunnel.test')).toBe(421);
    expect(await status(`${PROXY}/health`)).toBe(200);
  });

  it('while the AI process is down, the proxy answers AI requests 502 and everything else from the other process', async () => {
    // The AI slot is the first slot (BREEZE_AI_SLOT unset). Unauthenticated: a
    // live process answers 401, so anything else is the proxy's own answer.
    expect(await status(`${PROXY}/api/v1/ai/sessions`)).toBe(401);
    docker('stop', API_1_CONTAINER);
    try {
      await sleep(PROXY_CHECK_MS);
      const ai: number[] = [];
      const other: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        ai.push(await status(`${PROXY}/api/v1/ai/sessions`));
        ai.push(await status(`${PROXY}/api/v1/ai/sessions/00000000-0000-4000-8000-000000000000/stream`));
        other.push(await status(`${PROXY}/health`, { method: 'HEAD' }));
        other.push(await status(`${PROXY}/api/v1/ai/models`));
      }
      console.log(`[multi-api] api-1 (the AI process) stopped: AI requests ${JSON.stringify(tally(ai))}, other requests ${JSON.stringify(tally(other))}`);
      // The pinned route has one upstream and no health check: the proxy cannot
      // reach it and answers 502 itself. The typed 503 AI_PROCESS_ELSEWHERE
      // comes only from a running process that is not the AI process.
      expect(tally(ai)).toEqual({ 502: 20 });
      // HEAD /health 200; the model list is not pinned: 401 from api-2.
      expect(tally(other)).toEqual({ 200: 10, 401: 10 });
    } finally {
      docker('start', API_1_CONTAINER);
      await eventually('api-1 to be ready again', 180_000, async () => (await isReady(API_1)) || undefined);
      await stackSettled();
    }
    await eventually('AI requests to reach api-1 again', 30_000, async () =>
      (await status(`${PROXY}/api/v1/ai/sessions`)) === 401 || undefined);
  }, 300_000);
});
