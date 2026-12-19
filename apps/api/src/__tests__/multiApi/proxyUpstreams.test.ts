/**
 * The proxy's upstream block with two API processes (#14533, found by lab gate
 * L2 #14259): what takes a process out of the rotation, what happens to a
 * request sent to a process that has just died, and how requests and agent
 * sockets are spread when the processes hold uneven numbers of sockets.
 *
 * Two processes only: a reconnect storm after a kill (one survivor here) is
 * not shown; the uneven-socket case shows where new sockets go instead.
 *
 * Runs in order. Three cases stop `api-2` and start it again themselves; the
 * database case runs last in item 1, because on a readiness health check the
 * proxy can also drop `api-1` for some seconds while the database recovers.
 */
import { connect, type Socket } from 'node:net';
import type Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  Admin, API_1, API_2, API_2_CONTAINER, docker, eventually, isReady, openRedis, ownerOf, PROXY, servedRequests, SimAgent,
  sleep, stackSettled,
} from './stack';

const POSTGRES_CONTAINER = 'breeze-multi-api-postgres';
/** The proxy's check interval plus its timeout (docker/Caddyfile.multi-api.test), with a margin. */
const PROXY_CHECK_MS = 6_000;
/**
 * The route of the requests counted in this file: exempt from the per-address
 * rate limit, and not the proxy's own probe, which is never in the count.
 */
const COUNTED = '/health';
const served = (base: string) => servedRequests(base, COUNTED, true);

async function status(url: string, init?: RequestInit): Promise<number> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    await res.arrayBuffer();
    return res.status;
  } catch {
    return 0;
  }
}

function tally(statuses: number[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of statuses) out[s] = (out[s] ?? 0) + 1;
  return out;
}

function paused(container: string): boolean {
  return docker('inspect', '-f', '{{.State.Paused}}', container) === 'true';
}

function api2Running(): boolean {
  return docker('inspect', '-f', '{{.State.Running}}', API_2_CONTAINER) === 'true';
}

/**
 * `api-2` back, ready, admitting agent sockets, and back in the proxy's
 * rotation, from whatever state a case left it in: frozen, shutting down,
 * stopped or already up.
 */
async function restoreApi2(): Promise<void> {
  if (paused(API_2_CONTAINER)) docker('unpause', API_2_CONTAINER);
  // A process that is shutting down exits by itself; start it once it has.
  await eventually('api-2 to be up or stopped', 60_000, async () =>
    (!api2Running() || (await isReady(API_2).catch(() => false))) || undefined);
  if (!api2Running()) docker('start', API_2_CONTAINER);
  await eventually('api-2 to be ready again', 180_000, async () => (await isReady(API_2)) || undefined);
  await stackSettled();
  await eventually('the proxy to send requests to api-2 again', 60_000, async () => {
    const before = await served(API_2);
    for (let i = 0; i < 6; i += 1) await status(`${PROXY}${COUNTED}`);
    return (await served(API_2)) > before || undefined;
  });
}

/**
 * HTTP/1.1 on one raw connection, one request at a time: what a proxy does
 * with a connection it keeps open to an upstream.
 */
class KeptConnection {
  private buffer = '';
  private constructor(private readonly socket: Socket) {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => { this.buffer += chunk; });
  }

  static open(base: string): Promise<KeptConnection> {
    const { hostname, port } = new URL(base);
    return new Promise((resolve, reject) => {
      const socket = connect(Number(port), hostname, () => resolve(new KeptConnection(socket)));
      socket.once('error', reject);
    });
  }

  write(text: string): void { this.socket.write(text); }

  /** The status of the next complete response (the bodies here are small and sent at once). */
  async status(): Promise<number> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const m = /^HTTP\/1\.1 (\d{3})[^\r]*\r\n([\s\S]*?)\r\n\r\n/.exec(this.buffer);
      if (m) {
        const length = /content-length: *(\d+)/i.exec(m[2]!);
        const end = m[0].length + Number(length?.[1] ?? 0);
        if (this.buffer.length >= end) {
          this.buffer = this.buffer.slice(end);
          return Number(m[1]);
        }
      }
      if (Date.now() > deadline) throw new Error(`no complete response on the kept connection: ${JSON.stringify(this.buffer.slice(0, 200))}`);
      await sleep(20);
    }
  }

  async get(path: string): Promise<number> {
    this.write(`GET ${path} HTTP/1.1\r\nHost: api\r\nConnection: keep-alive\r\n\r\n`);
    return this.status();
  }

  close(): void { this.socket.destroy(); }
}

describe('the proxy in front of two API processes (#14533)', () => {
  afterEach(() => {
    // A failure part-way must not leave the database frozen for the next
    // file. Logged, not thrown: a throw here would hide the case's own failure.
    try {
      if (paused(POSTGRES_CONTAINER)) docker('unpause', POSTGRES_CONTAINER);
    } catch (err) {
      console.error('[multi-api] could not unpause the database after a case:', err);
    }
  });

  afterAll(async () => {
    // Nor api-2 down or frozen.
    if (paused(API_2_CONTAINER) || !api2Running()) await restoreApi2();
  }, 300_000);

  describe('item 1: what takes a process out of the rotation', () => {
    beforeAll(async () => {
      await stackSettled();
    });

    it('a process that has begun shutting down says so on a connection the proxy already holds; liveness does not', async () => {
      const kept = await KeptConnection.open(API_2);
      try {
        expect(await kept.get('/health')).toBe(200);
        // A request in flight when the process starts shutting down: its
        // connection is not idle, so it is not closed with the idle ones and
        // the process keeps serving on it through its drain. That is Node's
        // `server.close()` (index.ts shutdownRuntime); if a later Node closed
        // such a connection after its response, `kept.get` below would throw
        // rather than pass.
        const body = '{"enrollmentKey":"x"}';
        kept.write(`POST /api/v1/agents/enroll HTTP/1.1\r\nHost: api\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: keep-alive\r\n\r\n${body.slice(0, 5)}`);
        await sleep(300);
        docker('kill', '--signal', 'TERM', API_2_CONTAINER);
        await sleep(500);
        kept.write(body.slice(5));
        // Any answer: what matters is that the connection is still open.
        await kept.status();

        const live = await kept.get('/health');
        const serving = await kept.get('/health/serving');
        console.log(`[multi-api] after SIGTERM, on a kept connection: /health ${live}, /health/serving ${serving}`);
        expect(live, 'liveness keeps answering while the process drains').toBe(200);
        expect(serving, 'the proxy probe answers 503 once shutdown has begun').toBe(503);
      } finally {
        kept.close();
        await restoreApi2();
      }
    }, 300_000);

    it('stops picking a process that has died once its health check has failed', async () => {
      docker('kill', API_2_CONTAINER);
      const killedAt = Date.now();
      try {
        // Until the next check, requests picked for the dead process fail:
        // the proxy retries nothing (see the next case for why).
        const first: number[] = [];
        while (Date.now() - killedAt < PROXY_CHECK_MS) {
          first.push(await status(`${PROXY}${COUNTED}`));
          await sleep(10);
        }
        const after: number[] = [];
        while (Date.now() - killedAt < PROXY_CHECK_MS + 3_000) {
          after.push(await status(`${PROXY}${COUNTED}`));
          await sleep(10);
        }
        console.log(`[multi-api] proxy ${COUNTED} after a kill: first ${PROXY_CHECK_MS} ms ${JSON.stringify(tally(first))}, next 3 s ${JSON.stringify(tally(after))}`);
        expect(tally(after)).toEqual({ 200: after.length });
      } finally {
        await restoreApi2();
      }
    }, 300_000);

    it('never sends a request again once it may have reached a process', async () => {
      // A frozen process still accepts connections, so a request sent to it is
      // written and then never answered: it may have run. With
      // `lb_retries` (even with a never-matching `lb_retry_match`) this GET is
      // answered 200 by api-1: Go's transport re-sends it on a new connection
      // to the dead process, that dial fails, and Caddy retries the dial
      // failure elsewhere.
      const before = await served(API_1);
      docker('pause', API_2_CONTAINER);
      try {
        let answered = 0;
        const answers = Promise.all([0, 1].map(() => status(`${PROXY}${COUNTED}`).then((s) => { answered += 1; return s; })));
        // Shorter than the proxy's 2 s check timeout, so api-2 is still picked.
        await sleep(500);
        expect(answered, 'round robin put one of the two on the frozen api-2').toBe(1);
        docker('kill', API_2_CONTAINER);
        const statuses = (await answers).sort();
        const onApi1 = (await served(API_1)) - before;
        console.log(`[multi-api] two GETs, one to a frozen process then killed: ${JSON.stringify(statuses)}, served by api-1 ${onApi1}`);
        expect(statuses).toEqual([200, 502]);
        expect(onApi1, 'the request the frozen process held is not replayed on api-1').toBe(1);
      } finally {
        await restoreApi2();
      }
    }, 300_000);

    it('keeps both processes in the rotation while the database they share does not answer', async () => {
      docker('pause', POSTGRES_CONTAINER);
      try {
        // Readiness fails on both (its database probe times out), liveness does not.
        await eventually('/ready to fail on both processes', 30_000, async () =>
          (!(await isReady(API_1)) && !(await isReady(API_2))) || undefined);
        expect([await status(`${API_1}/health`), await status(`${API_2}/health`)]).toEqual([200, 200]);

        await sleep(PROXY_CHECK_MS);
        const statuses: number[] = [];
        for (let i = 0; i < 10; i += 1) {
          statuses.push(await status(`${PROXY}/health`));
          await sleep(300);
        }
        console.log(`[multi-api] proxy /health with the database frozen: ${JSON.stringify(tally(statuses))}`);
        // On a readiness health check the proxy marks both processes down and
        // answers 503 `no upstreams available` itself.
        expect(tally(statuses)).toEqual({ 200: 10 });
      } finally {
        docker('unpause', POSTGRES_CONTAINER);
      }
      await stackSettled();
    }, 120_000);
  });

  describe('item 2: balancing with uneven socket counts', () => {
    let redis: Redis;
    let key: string;
    let instance1: string;
    const agents: SimAgent[] = [];

    async function owner(agent: SimAgent): Promise<string> {
      return eventually('the presence lease', 5_000, () => ownerOf(redis, agent.agentId));
    }

    /** One agent socket through the proxy; the per-process admission bucket allows 10 a second. */
    async function viaProxy(agent: SimAgent): Promise<string> {
      await agent.connect(PROXY);
      await sleep(250);
      return owner(agent);
    }

    beforeAll(async () => {
      redis = openRedis();
      await stackSettled();
      const admin = await Admin.login(API_1);
      key = await admin.enrollmentKey(API_1);
      const probe = await SimAgent.enroll(API_1, key);
      agents.push(probe);
      await probe.connect(API_1);
      instance1 = await owner(probe);
      probe.close();
    }, 180_000);

    afterAll(async () => {
      for (const agent of agents) agent.close();
      await redis?.quit();
    });

    it('spreads plain requests and new agent sockets evenly while api-1 holds more proxied sockets', async () => {
      // Six more proxied sockets on api-1 than on api-2: open sockets through
      // the proxy until api-1 holds six, then close the ones on api-2.
      const held: SimAgent[] = [];
      const spare: SimAgent[] = [];
      while (held.length < 6) {
        const agent = await SimAgent.enroll(API_1, key);
        agents.push(agent);
        ((await viaProxy(agent)) === instance1 ? held : spare).push(agent);
        expect(held.length + spare.length, 'the proxy put no socket on api-1').toBeLessThan(30);
      }
      for (const agent of spare) agent.close();
      await sleep(1_000);

      // Plain HTTP, one request at a time.
      const before = [await served(API_1), await served(API_2)];
      for (let i = 0; i < 40; i += 1) expect(await status(`${PROXY}${COUNTED}`)).toBe(200);
      const http = [
        (await served(API_1)) - before[0]!,
        (await served(API_2)) - before[1]!,
      ];

      // New agent sockets, one at a time, from agents that never had one (no
      // earlier presence lease to read by mistake).
      const upgrades = [0, 0];
      for (let i = 0; i < 8; i += 1) {
        const agent = await SimAgent.enroll(API_1, key);
        agents.push(agent);
        upgrades[(await viaProxy(agent)) === instance1 ? 0 : 1]! += 1;
      }
      console.log(`[multi-api] api-1 holding 6 more proxied sockets: plain requests api-1/api-2 ${http.join('/')}, new sockets ${upgrades.join('/')}`);
      for (const agent of held) agent.close();

      // A policy that counts held sockets sends nearly every request to api-2.
      expect(http[0], 'plain requests on api-1').toBeGreaterThanOrEqual(15);
      expect(http[1], 'plain requests on api-2').toBeGreaterThanOrEqual(15);
      // And every new socket to api-2 until the counts are even.
      expect(upgrades[0], 'new sockets on api-1').toBeGreaterThanOrEqual(3);
      expect(upgrades[1], 'new sockets on api-2').toBeGreaterThanOrEqual(3);
    }, 240_000);
  });
});
