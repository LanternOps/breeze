/**
 * The proxy's upstream block with two API processes (#14533, found by lab gate
 * L2 #14259): what takes a process out of the rotation, what happens to a
 * request sent to a process that has just died, how requests and agent
 * sockets are spread when the processes hold uneven numbers of sockets, which
 * requests count as WebSocket upgrades, and when a starting process begins to
 * answer the proxy's probe.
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
  Admin, API_1, API_2, API_2_CONTAINER, docker, eventually, isReady, metric, openRedis, ownerOf, PROXY, servedRequests, SimAgent,
  sleep, stackSettled,
} from './stack';

const POSTGRES_CONTAINER = 'breeze-multi-api-postgres';
const CADDY_CONTAINER = 'breeze-multi-api-caddy';
/** The proxy's check interval plus its timeout (docker/render-caddy-api-slots.sh), with a margin. */
const PROXY_CHECK_MS = 6_000;
/**
 * The requests counted in this file: `HEAD /health`. Exempt from the
 * per-address rate limit; not the proxy's own probe (`GET /health/serving`);
 * and not the compose health check of the API services, which sends
 * `GET /health` every 30 s (the first case below holds that).
 */
const COUNTED = '/health';
const COUNTED_METHOD = 'HEAD';
const served = (base: string) => servedRequests(base, COUNTED, true, COUNTED_METHOD);
/** 1 while a process consumes its relay shard (jobs/agentCommandRelayWorker.ts, #14533). */
const RELAY_RUNNING_METRIC = 'breeze_agent_command_relay_consumer_running';
/** One counted request; its status. */
const counted = (base: string) => status(`${base}${COUNTED}`, { method: COUNTED_METHOD });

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
    for (let i = 0; i < 6; i += 1) await counted(PROXY);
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

    it('counts only this file\'s requests: the compose health check is not one of them', async () => {
      const get = (base: string) => servedRequests(base, COUNTED, true, 'GET');
      const before = { head: [await served(API_1), await served(API_2)], get: [await get(API_1), await get(API_2)] };
      // Longer than the compose health check interval (30 s).
      await sleep(32_000);
      const after = { head: [await served(API_1), await served(API_2)], get: [await get(API_1), await get(API_2)] };
      console.log(`[multi-api] 32 s idle: GET /health ${JSON.stringify(before.get)} -> ${JSON.stringify(after.get)}, HEAD ${JSON.stringify(before.head)} -> ${JSON.stringify(after.head)}`);
      expect(after.get[0]! - before.get[0]!, 'the compose health check reached api-1').toBeGreaterThan(0);
      expect(after.get[1]! - before.get[1]!, 'the compose health check reached api-2').toBeGreaterThan(0);
      expect(after.head).toEqual(before.head);
    }, 120_000);

    it('runs every health-checked handler with two failures to eject and two passes to return', () => {
      // The configuration Caddy loaded, after render-caddy-api-slots.sh.
      const config = JSON.parse(docker('exec', CADDY_CONTAINER, 'wget', '-qO-', 'http://127.0.0.1:2019/config/')) as unknown;
      const proxies: Array<{ upstreams?: unknown[]; health_checks?: { active?: Record<string, unknown> } }> = [];
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) { node.forEach(walk); return; }
        if (!node || typeof node !== 'object') return;
        if ((node as { handler?: unknown }).handler === 'reverse_proxy') proxies.push(node as never);
        Object.values(node).forEach(walk);
      };
      walk(config);
      const pooled = proxies.filter((p) => (p.upstreams?.length ?? 0) > 1);
      // streaming, oauth, oauth well-known, API upgrades, API, tunnel site.
      expect(pooled).toHaveLength(6);
      for (const proxy of pooled) {
        expect(proxy.health_checks?.active).toMatchObject({ uri: '/health/serving', fails: 2, passes: 2 });
      }
      // Slot and AI routes: one fixed process, no rotation, no health check.
      const apiSlotProxies = proxies.filter((p) => JSON.stringify(p.upstreams ?? []).match(/"api-[12]:3001"/) && p.upstreams!.length === 1);
      expect(apiSlotProxies.length).toBeGreaterThan(0);
      for (const proxy of apiSlotProxies) expect(proxy.health_checks).toBeUndefined();
    });

    it('a starting process answers the probe `starting` until its boot is complete, seen while it boots', async () => {
      docker('stop', API_2_CONTAINER);
      // The window is short (tens of ms here: the server listens, then boot
      // starts the workers, the relay consumer last), so keep probes in flight
      // from before the listener is up: those that connect while boot still
      // runs are answered at its first await, inside the window.
      //
      // Each poller reads the relay gauge right after its first 200. The relay
      // consumer starts inside initializeWorkers(), before boot completes, so a
      // 200 answered before boot completed would usually be followed by a 0.
      // Read live, during the window, not from the logs afterwards.
      const answers: Array<{ serving: number; body: string }> = [];
      const relayAfterFirstOk: number[] = [];
      let done = false;
      const poller = async () => {
        while (!done) {
          try {
            const res = await fetch(`${API_2}/health/serving`, { signal: AbortSignal.timeout(5_000) });
            const body = ((await res.json().catch(() => ({}))) as { status?: string }).status ?? '';
            answers.push({ serving: res.status, body });
            if (res.status === 200) {
              relayAfterFirstOk.push(await metric(API_2, RELAY_RUNNING_METRIC));
              done = true;
            }
          } catch {
            await sleep(2); // not listening yet
          }
        }
      };
      const pollers = Array.from({ length: 8 }, () => poller());
      docker('start', API_2_CONTAINER);
      const timeout = setTimeout(() => { done = true; }, 180_000);
      try {
        await Promise.all(pollers);
        clearTimeout(timeout);
        const notServing: Record<string, number> = {};
        for (const a of answers) if (a.serving !== 200) notServing[`${a.serving} ${a.body}`] = (notServing[`${a.serving} ${a.body}`] ?? 0) + 1;
        console.log(`[multi-api] api-2 starting: probe answers other than ok ${JSON.stringify(notServing)}, relay gauge after each first 200 ${JSON.stringify(relayAfterFirstOk)}`);
        expect(answers.some((a) => a.serving === 200 && a.body === 'ok'), 'the probe serves in the end').toBe(true);
        // The server listened before boot was complete, and the probe said so.
        expect(answers.filter((a) => a.serving === 503 && a.body === 'starting').length, '503 `starting` answers').toBeGreaterThan(0);
        expect(answers.filter((a) => a.serving !== 200).every((a) => a.serving === 503 && a.body === 'starting')).toBe(true);
        // No 200 before boot had started the relay consumer.
        expect(relayAfterFirstOk.length).toBeGreaterThan(0);
        expect(relayAfterFirstOk.every((v) => v === 1), 'relay gauge read after a 200').toBe(true);
      } finally {
        done = true;
        clearTimeout(timeout);
        await Promise.allSettled(pollers);
        await restoreApi2();
      }
    }, 300_000);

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

    it('sends no request to a process that has died: refused connections go to the other one, then its check fails', async () => {
      docker('kill', API_2_CONTAINER);
      const killedAt = Date.now();
      try {
        // Until its check fails, the proxy still picks the dead process. Its
        // connection is refused, so the request never reached it and is sent
        // to api-1 (#14260: dial-only retries with keep-alive off). Without the
        // retry, 76-110 of about 430 requests here were 502 in the first 6 s.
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
        expect(tally(first)).toEqual({ 200: first.length });
        expect(tally(after)).toEqual({ 200: after.length });
      } finally {
        await restoreApi2();
      }
    }, 300_000);

    it('a refused connection reaches no client under concurrent requests either', async () => {
      // One request at a time, the case above cannot fail: a retry is the next
      // round-robin pick, so it is always the other process. With requests in
      // parallel, other picks land between a request's attempts, and each
      // retry can be the dead process again; with 2 retries, 555 of 4432
      // requests here were 502, every one a failed dial (#14740). Load starts
      // once the process is gone, so no request was in flight on it.
      docker('kill', API_2_CONTAINER);
      try {
        await eventually('api-2 to have exited', 30_000, async () => !api2Running() || undefined);
        const killedAt = Date.now();
        const statuses: number[] = [];
        await Promise.all(Array.from({ length: 32 }, async () => {
          while (Date.now() - killedAt < PROXY_CHECK_MS) statuses.push(await counted(PROXY));
        }));
        console.log(`[multi-api] proxy ${COUNTED} after a kill, 32 at a time: first ${PROXY_CHECK_MS} ms ${JSON.stringify(tally(statuses))}`);
        // Enough requests that some were picked for the dead process.
        expect(statuses.length).toBeGreaterThan(200);
        expect(tally(statuses)).toEqual({ 200: statuses.length });
      } finally {
        await restoreApi2();
      }
    }, 300_000);

    it('never sends a request again once it may have reached a process', async () => {
      // A frozen process still accepts connections, so a request sent to it is
      // written and then never answered: it may have run. The proxy retries
      // only failed connections (`lb_retries` with a never-matching
      // `lb_retry_match`), and only because upstream keep-alive is off: with
      // it on, this GET was answered 200 by api-1, since Go's transport
      // re-sent it on a new connection to the dead process, that dial failed,
      // and Caddy retried the dial failure elsewhere (#14545, #14260).
      // GET, the method Go's transport replays; `GET /health/live` because
      // nothing else sends it (the compose health check sends `GET /health`).
      const servedGets = (base: string) => servedRequests(base, '/health/live', true, 'GET');
      const before = await servedGets(API_1);
      docker('pause', API_2_CONTAINER);
      try {
        let answered = 0;
        const answers = Promise.all([0, 1].map(() =>
          status(`${PROXY}/health/live`, { method: 'GET' }).then((s) => { answered += 1; return s; })));
        // Shorter than the proxy's 2 s check timeout, so api-2 is still picked.
        await sleep(500);
        expect(answered, 'round robin put one of the two on the frozen api-2').toBe(1);
        docker('kill', API_2_CONTAINER);
        const statuses = (await answers).sort();
        const onApi1 = (await servedGets(API_1)) - before;
        console.log(`[multi-api] two GETs, one to a frozen process then killed: ${JSON.stringify(statuses)}, served by api-1 ${onApi1}`);
        expect(statuses).toEqual([200, 502]);
        expect(onApi1, 'the request the frozen process held is not replayed on api-1').toBe(1);
      } finally {
        await restoreApi2();
      }
    }, 300_000);

    it('keeps both processes in the rotation while the database they share does not answer', async () => {
      const before = [await served(API_1), await served(API_2)];
      docker('pause', POSTGRES_CONTAINER);
      try {
        // Readiness fails on both (its database probe times out), liveness does not.
        await eventually('/ready to fail on both processes', 30_000, async () =>
          (!(await isReady(API_1)) && !(await isReady(API_2))) || undefined);
        expect([await status(`${API_1}/health`), await status(`${API_2}/health`)]).toEqual([200, 200]);

        await sleep(PROXY_CHECK_MS);
        const statuses: number[] = [];
        for (let i = 0; i < 10; i += 1) {
          statuses.push(await counted(PROXY));
          await sleep(300);
        }
        console.log(`[multi-api] proxy ${COUNTED_METHOD} ${COUNTED} with the database frozen: ${JSON.stringify(tally(statuses))}`);
        // On a readiness health check the proxy marks both processes down and
        // answers 503 `no upstreams available` itself.
        expect(tally(statuses)).toEqual({ 200: 10 });
      } finally {
        docker('unpause', POSTGRES_CONTAINER);
      }
      // Both processes stayed in the rotation, not one survivor.
      const deltas = [(await served(API_1)) - before[0]!, (await served(API_2)) - before[1]!];
      console.log(`[multi-api] with the database frozen, served api-1/api-2: ${deltas.join('/')}`);
      expect(deltas[0], 'requests api-1 served').toBeGreaterThanOrEqual(3);
      expect(deltas[1], 'requests api-2 served').toBeGreaterThanOrEqual(3);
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
      // The spare sockets are gone: closed here, and their presence on api-2 released.
      expect(spare.map((a) => a.connected), 'the spare sockets are closed').toEqual(spare.map(() => false));
      for (const agent of spare) {
        await eventually('a spare socket\'s presence to be released', 15_000, async () =>
          (await ownerOf(redis, agent.agentId)) === undefined || undefined);
      }
      await sleep(1_000);
      // The six are still connected, on api-1, before anything is measured.
      const stillHeld = async () => {
        expect(held.map((a) => a.connected), 'the six extra sockets are open').toEqual(Array(6).fill(true));
        for (const agent of held) expect(await ownerOf(redis, agent.agentId), 'held on api-1').toBe(instance1);
      };
      await stillHeld();

      // Plain HTTP, one request at a time.
      const before = [await served(API_1), await served(API_2)];
      for (let i = 0; i < 40; i += 1) expect(await counted(PROXY)).toBe(200);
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
      // And still were when the measuring ended.
      await stillHeld();
      for (const agent of held) agent.close();

      // A policy that counts held sockets sends nearly every request to api-2.
      expect(http[0], 'plain requests on api-1').toBeGreaterThanOrEqual(15);
      expect(http[1], 'plain requests on api-2').toBeGreaterThanOrEqual(15);
      // And every new socket to api-2 until the counts are even.
      expect(upgrades[0], 'new sockets on api-1').toBeGreaterThanOrEqual(3);
      expect(upgrades[1], 'new sockets on api-2').toBeGreaterThanOrEqual(3);
    }, 240_000);

    it('spreads new agent sockets when every agent enrols through the proxy just before its socket', async () => {
      // An agent's first contact: enrolment (plain HTTP), then its socket
      // (WebSocket upgrade), both through the proxy. With one rotation for
      // both, the two alternate and every socket lands on the same process.
      const upgrades = [0, 0];
      for (let i = 0; i < 8; i += 1) {
        const agent = await SimAgent.enroll(PROXY, key);
        agents.push(agent);
        upgrades[(await viaProxy(agent)) === instance1 ? 0 : 1]! += 1;
      }
      console.log(`[multi-api] enrol then connect through the proxy, 8 agents: sockets api-1/api-2 ${upgrades.join('/')}`);
      expect(upgrades[0], 'new sockets on api-1').toBeGreaterThanOrEqual(3);
      expect(upgrades[1], 'new sockets on api-2').toBeGreaterThanOrEqual(3);
    }, 240_000);
  });

  describe('item 3: what counts as a WebSocket upgrade', () => {
    /** One request on a new raw connection, so no header is added or dropped on the way to the proxy. */
    async function raw(base: string, request: string): Promise<number> {
      const conn = await KeptConnection.open(base);
      try {
        conn.write(request);
        return await conn.status();
      } finally {
        conn.close();
      }
    }

    beforeAll(async () => {
      await stackSettled();
    });

    it('`Upgrade: websocket` without `Connection: Upgrade` takes the plain rotation', async () => {
      // Alternate a plain request (`HEAD /health`) with an Upgrade-only one
      // (`HEAD /health/live`). In one rotation the two alternate, so each kind
      // lands on one process only; if the Upgrade-only request had a rotation
      // of its own it would alternate by itself and split 4/4.
      const upgradeOnly = (base: string) => servedRequests(base, '/health/live', true, 'HEAD');
      const before = {
        plain: [await served(API_1), await served(API_2)],
        upgradeOnly: [await upgradeOnly(API_1), await upgradeOnly(API_2)],
      };
      for (let i = 0; i < 8; i += 1) {
        expect(await counted(PROXY)).toBe(200);
        expect(await raw(PROXY, 'HEAD /health/live HTTP/1.1\r\nHost: api\r\nUpgrade: websocket\r\n\r\n')).toBe(200);
      }
      const plain = [(await served(API_1)) - before.plain[0]!, (await served(API_2)) - before.plain[1]!];
      const upgrade = [(await upgradeOnly(API_1)) - before.upgradeOnly[0]!, (await upgradeOnly(API_2)) - before.upgradeOnly[1]!];
      console.log(`[multi-api] alternating plain / Upgrade-only requests: plain api-1/api-2 ${plain.join('/')}, Upgrade-only ${upgrade.join('/')}`);
      expect(plain[0]! + plain[1]!).toBe(8);
      expect(upgrade[0]! + upgrade[1]!).toBe(8);
      expect([...upgrade].sort(), 'Upgrade-only requests all on one process').toEqual([0, 8]);
      expect(plain[0] === 0 ? upgrade[1] : upgrade[0], 'and not the process the plain requests went to').toBe(0);
    }, 120_000);
  });
});
