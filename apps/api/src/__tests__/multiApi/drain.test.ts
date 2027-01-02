/**
 * The operator drain of one API process (#13656 W5c, #14262) on two real
 * processes: services/apiProcessDrain.ts and routes/apiProcessDrain.ts.
 *
 * The drain is started the way deploy tooling starts it, inside the container
 * it empties: `docker exec <api> node dist/scripts/api-drain.cjs ...`, which
 * calls the process on loopback with the container's own token.
 *
 * Agents here do not redial on their own: after a close the case connects the
 * agent again through the proxy, as the agent does once its wait is over. How
 * long agents wait is the agent's and the simulator's (agent/tools/agentsim).
 */
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import type Redis from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  Admin, API_1, API_2, API_2_CONTAINER, docker, eventually, labelledMetric, openRedis, ownerOf, PROXY, SimAgent, sleep, sql, stackSettled,
} from './stack';

const API_1_CONTAINER = 'breeze-multi-api-1';
const PROXY_CONVERGENCE_MS = 6_000;

interface DrainAnswer {
  slot: string;
  instanceId: string;
  started?: boolean;
  status: { state: string; draining: boolean; sockets: number; closed: number; hinted: number; done: boolean };
}

/** The deploy tool's call, inside `container`. Throws on a non-zero exit. */
function drainCli(container: string, ...args: string[]): DrainAnswer {
  const out = docker('exec', container, 'node', 'dist/scripts/api-drain.cjs', ...args);
  return JSON.parse(out.split('\n').filter(Boolean)[0]!) as DrainAnswer;
}

/** The same call, for one that may be refused: its exit code and first line. */
function drainCliResult(container: string, ...args: string[]): { code: number; first: Record<string, unknown>; out: string } {
  const run = spawnSync('docker', ['exec', container, 'node', 'dist/scripts/api-drain.cjs', ...args], { encoding: 'utf8', timeout: 60_000 });
  const out = `${run.stdout}`.trim();
  return { code: run.status ?? -1, first: JSON.parse(out.split('\n').filter(Boolean)[0] ?? '{}') as Record<string, unknown>, out };
}

const execFileAsync = promisify(execFile);
/** Two calls sent at once. */
async function drainCliAsync(container: string, ...args: string[]): Promise<{ code: number; first: Record<string, unknown> }> {
  try {
    const { stdout } = await execFileAsync('docker', ['exec', container, 'node', 'dist/scripts/api-drain.cjs', ...args], { encoding: 'utf8', timeout: 60_000 });
    return { code: 0, first: JSON.parse(stdout.trim().split('\n')[0]!) as Record<string, unknown> };
  } catch (err) {
    const e = err as { code?: number; stdout?: string };
    return { code: typeof e.code === 'number' ? e.code : -1, first: JSON.parse(`${e.stdout ?? ''}`.trim().split('\n')[0] || '{}') as Record<string, unknown> };
  }
}

/** What the live-instance registry holds for `instanceId`: `<generation>:<serving status>`. */
async function publishedServing(redis: Redis, instanceId: string): Promise<string | null> {
  const raw = await redis.hget('api-instance-serving', instanceId);
  return raw ? raw.slice(raw.indexOf(':') + 1) : null;
}

/** A request inside `container` on its loopback, with any credential, through Node's fetch. */
function loopbackStatus(container: string, authorization: string): number {
  const script = `fetch('http://127.0.0.1:3001/ops/api-process/drain',{headers:{authorization:process.argv[1]}}).then(r=>console.log(r.status))`;
  return Number(docker('exec', container, 'node', '-e', script, authorization));
}

async function servingStatus(base: string): Promise<{ code: number; status: string }> {
  const res = await fetch(`${base}/health/serving`, { signal: AbortSignal.timeout(5_000) });
  return { code: res.status, status: ((await res.json()) as { status: string }).status };
}

const running = () => docker('inspect', '-f', '{{.State.Running}}', API_2_CONTAINER) === 'true';

async function restartApi2(): Promise<void> {
  if (running()) docker('stop', API_2_CONTAINER);
  docker('start', API_2_CONTAINER);
  await stackSettled();
}

const deviceStatuses = (agents: SimAgent[]) =>
  sql(`select status from devices where id in (${agents.map((a) => `'${a.deviceId}'`).join(',')})`).split('\n').filter(Boolean);

/** Every agent a case connected, closed after each case even when it failed. */
const opened: SimAgent[] = [];

describe('operator drain of one API process (#14262)', () => {
  let admin: Admin;
  let key: string;
  let redis: Redis;
  let api1Instance: string;
  let api2Instance: string;

  beforeAll(async () => {
    await stackSettled();
    admin = await Admin.login(PROXY);
    key = await admin.enrollmentKey(PROXY);
    redis = openRedis();
    api1Instance = drainCli(API_1_CONTAINER, 'status').instanceId;
    api2Instance = drainCli(API_2_CONTAINER, 'status').instanceId;
  });

  afterEach(() => {
    for (const agent of opened.splice(0)) agent.close();
  });

  afterAll(async () => {
    redis?.disconnect();
    // Every later file expects both processes serving and not draining.
    await restartApi2();
  });

  it('answers only a loopback caller inside the container that presents the deployment token', async () => {
    // From outside the container, directly and through the proxy: not there
    // (the proxy does not route /ops to the API at all).
    for (const [base, refused] of [[API_2, [404]], [PROXY, [404, 502]]] as const) {
      const res = await fetch(`${base}/ops/api-process/drain`, {
        method: 'POST',
        headers: { authorization: 'Bearer multi-api-test-drain-token-Qw7Er4Ty1Ui8Op5As2Df', 'content-type': 'application/json' },
        body: '{}',
      });
      expect(refused, base).toContain(res.status);
    }
    // On loopback: a wrong token, and a signed-in administrator's session, are refused.
    expect(loopbackStatus(API_2_CONTAINER, 'Bearer not-the-drain-token-0123456789abcdefgh')).toBe(401);
    expect(loopbackStatus(API_2_CONTAINER, admin.headers().authorization!)).toBe(401);
    expect(loopbackStatus(API_2_CONTAINER, 'Bearer multi-api-test-drain-token-Qw7Er4Ty1Ui8Op5As2Df')).toBe(200);
    expect((await servingStatus(API_2)).status).toBe('ok');
  });

  it('withdraws the process first, then closes its agents in paced batches with the drain frame; they move to the other process and stay online', async () => {
    const onApi2 = await Promise.all(Array.from({ length: 4 }, () => SimAgent.enroll(PROXY, key).then((a) => { opened.push(a); return a; })));
    for (const agent of onApi2) await agent.connect(API_2);
    const onApi1 = await SimAgent.enroll(PROXY, key);
    opened.push(onApi1);
    await onApi1.connect(API_1);
    await eventually('the leases name api-2', 15_000, async () =>
      (await Promise.all(onApi2.map((a) => ownerOf(redis, a.agentId)))).every((o) => o === api2Instance) || undefined);
    await eventually('the devices online', 15_000, async () => deviceStatuses(onApi2).every((s) => s === 'online') || undefined);

    const startedAt = Date.now();
    const answer = drainCli(API_2_CONTAINER, 'drain', '--window-ms', '3000');
    expect(answer).toMatchObject({ slot: 'api-2', started: true, status: { state: 'withdrawing', draining: true } });

    // Withdrawn at once; the other process serves as before.
    expect(await servingStatus(API_2)).toEqual({ code: 503, status: 'draining' });
    expect((await servingStatus(API_1)).code).toBe(200);

    await eventually('every agent on api-2 closed', 30_000, async () => onApi2.every((a) => a.closed) || undefined);
    for (const agent of onApi2) {
      expect(agent.closed!.code).toBe(1001);
      expect(agent.closed!.at - startedAt).toBeGreaterThanOrEqual(PROXY_CONVERGENCE_MS - 500);
      expect(agent.drains).toHaveLength(1);
      expect(agent.drains[0]).toMatchObject({ reconnectWithinMs: 10_000, reason: 'api-drain' });
      expect(agent.drains[0]!.at).toBeLessThanOrEqual(agent.closed!.at);
    }
    // Paced: 4 sockets over a 3 s window are not closed in one instant.
    const closes = onApi2.map((a) => a.closed!.at).sort((a, b) => a - b);
    expect(closes[closes.length - 1]! - closes[0]!).toBeGreaterThanOrEqual(1_000);
    // A drained close leaves the offline flip to the offline detector: no device went offline.
    expect(deviceStatuses(onApi2)).toEqual(onApi2.map(() => 'online'));
    // The agent on the other process was not touched.
    expect(onApi1.closed).toBeNull();

    // They come back through the proxy, which no longer sends anything to api-2.
    for (const agent of onApi2) await agent.connect(PROXY);
    await eventually('the leases name api-1', 15_000, async () =>
      (await Promise.all(onApi2.map((a) => ownerOf(redis, a.agentId)))).every((o) => o === api1Instance) || undefined);
    expect(deviceStatuses(onApi2)).toEqual(onApi2.map(() => 'online'));

    // The state moves to `drained` on the tick after the last socket left the map.
    const status = await eventually('the drain done', 10_000, async () => {
      const current = drainCli(API_2_CONTAINER, 'status').status;
      return current.done ? current : undefined;
    });
    expect(status).toMatchObject({ state: 'drained', draining: true, sockets: 0, closed: 4, hinted: 4, done: true });
    expect(await labelledMetric(API_2, 'breeze_api_drain_sockets_closed_total', 'mode="drain",outcome="hinted"')).toBe(4);
    await eventually('the audit row', 15_000, async () =>
      Number(sql(`select count(*) from audit_logs where action = 'api_process.drain' and result = 'success' and details->>'slot' = 'api-2'`)) >= 1 || undefined);

    // A second request reports the drain already running.
    expect(drainCli(API_2_CONTAINER, 'drain')).toMatchObject({ started: false });
    for (const agent of [...onApi2, onApi1]) agent.close();
  });

  it('never refuses an agent that still reaches the draining process: it is admitted, then drained', async () => {
    const late = await SimAgent.enroll(PROXY, key);
    opened.push(late);
    await late.connect(API_2); // directly: the proxy no longer routes here
    await eventually('the late agent drained', 15_000, async () => late.closed ?? undefined);
    expect(late.closed!.code).toBe(1001);
    expect(late.drains).toHaveLength(1);
  });

  it('a stop while drained exits promptly, and the process comes back serving and empty', async () => {
    const before = Date.now();
    docker('stop', API_2_CONTAINER);
    expect(Date.now() - before).toBeLessThan(60_000);
    docker('start', API_2_CONTAINER);
    await stackSettled();
    expect(await servingStatus(API_2)).toEqual({ code: 200, status: 'ok' });
    expect(drainCli(API_2_CONTAINER, 'status').status).toMatchObject({ state: 'idle', sockets: 0 });
    api2Instance = drainCli(API_2_CONTAINER, 'status').instanceId;
  });

  it('a stop during a drain lets the paced drain finish before the process exits', async () => {
    const agents = await Promise.all(Array.from({ length: 3 }, () => SimAgent.enroll(PROXY, key).then((a) => { opened.push(a); return a; })));
    for (const agent of agents) await agent.connect(API_2);
    await eventually('the leases name api-2', 15_000, async () =>
      (await Promise.all(agents.map((a) => ownerOf(redis, a.agentId)))).every((o) => o === api2Instance) || undefined);
    const startedAt = Date.now();
    drainCli(API_2_CONTAINER, 'drain', '--window-ms', '20000');
    await sleep(2_000);
    docker('kill', '--signal', 'TERM', API_2_CONTAINER);
    await eventually('every agent closed', 60_000, async () => agents.every((a) => a.closed) || undefined);
    // Paced over the window, not closed at once by the stop: the first after the
    // withdrawal, the last near the end of the 20 s window.
    const closes = agents.map((a) => a.closed!.at - startedAt).sort((a, b) => a - b);
    expect(closes[0]!).toBeGreaterThanOrEqual(PROXY_CONVERGENCE_MS - 500);
    expect(closes[2]! - closes[0]!).toBeGreaterThanOrEqual(5_000);
    for (const agent of agents) expect(agent.drains[0]).toMatchObject({ reconnectWithinMs: 10_000 });
    await eventually('api-2 to exit', 60_000, async () => (!running() ? true : undefined));
    for (const agent of agents) await agent.connect(PROXY);
    for (const agent of agents) agent.close();
    docker('start', API_2_CONTAINER);
    await stackSettled();
    api2Instance = drainCli(API_2_CONTAINER, 'status').instanceId;
  }, 180_000);

  it('a stop without a drain closes every agent socket with the drain frame before the process exits', async () => {
    const agents = await Promise.all(Array.from({ length: 3 }, () => SimAgent.enroll(PROXY, key).then((a) => { opened.push(a); return a; })));
    for (const agent of agents) await agent.connect(API_2);
    await eventually('the leases name api-2', 15_000, async () =>
      (await Promise.all(agents.map((a) => ownerOf(redis, a.agentId)))).every((o) => o === api2Instance) || undefined);
    docker('kill', '--signal', 'TERM', API_2_CONTAINER);
    await eventually('every agent closed', 30_000, async () => agents.every((a) => a.closed) || undefined);
    for (const agent of agents) {
      expect(agent.closed!.code).toBe(1001);
      expect(agent.drains).toHaveLength(1);
      // 3 sockets are well within what one other process admits: the minimum window.
      expect(agent.drains[0]!.reconnectWithinMs).toBe(10_000);
    }
    await eventually('api-2 to exit', 60_000, async () => (!running() ? true : undefined));
    for (const agent of agents) await agent.connect(PROXY);
    await eventually('the leases name api-1', 15_000, async () =>
      (await Promise.all(agents.map((a) => ownerOf(redis, a.agentId)))).every((o) => o === api1Instance) || undefined);
    for (const agent of agents) agent.close();
    docker('start', API_2_CONTAINER);
    await stackSettled();
    api2Instance = drainCli(API_2_CONTAINER, 'status').instanceId;
  });

  it('rebalances onto a process that came back empty: a shed closes the asked count once, keeps serving, and the proxy spreads them', async () => {
    const agents = await Promise.all(Array.from({ length: 6 }, () => SimAgent.enroll(PROXY, key).then((a) => { opened.push(a); return a; })));
    for (const agent of agents) await agent.connect(API_1);
    expect(drainCli(API_2_CONTAINER, 'status').status.sockets).toBe(0);
    // Everything api-1 holds: these six, and nothing else if earlier cases closed theirs.
    const held = drainCli(API_1_CONTAINER, 'status').status.sockets;
    expect(held).toBeGreaterThanOrEqual(6);

    const shed = drainCli(API_1_CONTAINER, 'shed', String(held), '--window-ms', '2000');
    expect(shed).toMatchObject({ started: true, status: { state: 'shedding', draining: false } });
    expect((await servingStatus(API_1)).status).toBe('ok');
    await eventually('the shed to close all six', 20_000, async () => agents.every((a) => a.closed) || undefined);
    for (const agent of agents) {
      expect(agent.closed!.code).toBe(1001);
      expect(agent.drains).toHaveLength(1);
    }
    expect((await servingStatus(API_1)).status).toBe('ok');
    for (const agent of agents) await agent.connect(PROXY);
    const owners = await eventually('every lease written', 15_000, async () => {
      const all = await Promise.all(agents.map((a) => ownerOf(redis, a.agentId)));
      return all.every(Boolean) ? all : undefined;
    });
    // Round robin over two processes: the empty one gets its share.
    expect(owners.filter((o) => o === api2Instance).length).toBeGreaterThanOrEqual(2);
    expect(owners.filter((o) => o === api1Instance).length).toBeGreaterThanOrEqual(2);
    // Once each: a returner is not shed again, and the shed reports exactly its count.
    for (const agent of agents) expect(agent.connected).toBe(true);
    expect(drainCli(API_1_CONTAINER, 'status').status).toMatchObject({ state: 'idle', closed: held, shed: { requested: held, closed: held, remaining: 0 } });
    for (const agent of agents) agent.close();
  });

  it('cancel: a drain that has not finished closes nothing more and the process serves again; cancel twice changes nothing', async () => {
    const cancelRows = () => Number(sql(`select count(*) from audit_logs where action = 'api_process.drain_cancel' and result = 'success' and details->>'slot' = 'api-2'`));
    const rowsBefore = cancelRows();
    const agents = await Promise.all(Array.from({ length: 3 }, () => SimAgent.enroll(PROXY, key).then((a) => { opened.push(a); return a; })));
    for (const agent of agents) await agent.connect(API_2);
    await eventually('the leases name api-2', 15_000, async () =>
      (await Promise.all(agents.map((a) => ownerOf(redis, a.agentId)))).every((o) => o === api2Instance) || undefined);

    // Within its withdrawal, with a window that would have closed all three by now.
    expect(drainCli(API_2_CONTAINER, 'drain', '--window-ms', '3000')).toMatchObject({ started: true });
    expect(await servingStatus(API_2)).toEqual({ code: 503, status: 'draining' });
    await eventually('the registry to hear the drain', 10_000, async () => (await publishedServing(redis, api2Instance)) === 'draining' || undefined);
    const cancelled = drainCli(API_2_CONTAINER, 'cancel') as unknown as { cancelled: boolean; from: string; status: { state: string; draining: boolean } };
    expect(cancelled).toMatchObject({ cancelled: true, from: 'withdrawing', status: { state: 'idle', draining: false } });
    expect(await servingStatus(API_2)).toEqual({ code: 200, status: 'ok' });
    await sleep(PROXY_CONVERGENCE_MS + 6_000);
    for (const agent of agents) expect(agent.closed).toBeNull();
    expect(drainCli(API_2_CONTAINER, 'status').status).toMatchObject({ state: 'idle', draining: false, closed: 0 });
    await eventually('the registry to hear the cancel', 15_000, async () => (await publishedServing(redis, api2Instance)) === 'ok' || undefined);

    expect(drainCli(API_2_CONTAINER, 'cancel')).toMatchObject({ cancelled: false, from: 'idle' });
    // Both cancels are audited, the one that changed nothing included.
    await eventually('the cancel audit rows', 15_000, async () => cancelRows() >= rowsBefore + 2 || undefined);
    for (const agent of agents) agent.close();
  });

  it('cancel of a finished drain returns the process to serving', async () => {
    expect(drainCli(API_2_CONTAINER, 'drain', '--window-ms', '0')).toMatchObject({ started: true });
    await eventually('the drain done', 20_000, async () => drainCli(API_2_CONTAINER, 'status').status.done || undefined);
    expect(await servingStatus(API_2)).toEqual({ code: 503, status: 'draining' });
    expect(drainCli(API_2_CONTAINER, 'cancel')).toMatchObject({ cancelled: true, from: 'drained' });
    expect(await servingStatus(API_2)).toEqual({ code: 200, status: 'ok' });
    // The proxy takes it back: a new agent can land on it again.
    await eventually('the proxy to route to api-2 again', 30_000, async () => {
      const agent = await SimAgent.enroll(PROXY, key);
      opened.push(agent);
      await agent.connect(PROXY);
      const owner = await eventually('the lease', 10_000, async () => ownerOf(redis, agent.agentId));
      agent.close();
      return owner === api2Instance || undefined;
    });
  });

  it('paces on the survivor: refused while it sheds, then closes hold while it reports a level above 0 and resume once it reads clear (#14773)', async () => {
    // The survivor publishes its own admission level, with an expiry.
    const loadKey = `api-instance-load:${api1Instance}`;
    await eventually('api-1 to publish its level', 15_000, async () => {
      const raw = await redis.get(loadKey);
      return raw && typeof (JSON.parse(raw) as { level?: unknown }).level === 'number' ? raw : undefined;
    });
    const ttl = await redis.pttl(loadKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(15_000);

    const agents = await Promise.all(Array.from({ length: 4 }, () => SimAgent.enroll(PROXY, key).then((a) => { opened.push(a); return a; })));
    for (const agent of agents) await agent.connect(API_2);
    await eventually('the leases name api-2', 15_000, async () =>
      (await Promise.all(agents.map((a) => ownerOf(redis, a.agentId)))).every((o) => o === api2Instance) || undefined);

    // From here api-1's record says level 2: re-written well inside its own
    // 10 s refresh, so a drain reading once a second never sees two clear
    // reads in a row, let alone a redial window of them.
    const overloaded = JSON.stringify({ v: 1, level: 2 });
    await redis.set(loadKey, overloaded, 'PX', 15_000);
    const forge = setInterval(() => { void redis.set(loadKey, overloaded, 'PX', 15_000).catch(() => undefined); }, 100);
    let heldUntil = 0;
    try {
      // Refused before anything changes: the withdrawal would move api-2's HTTP to a process that sheds.
      const refused = drainCliResult(API_2_CONTAINER, 'drain', '--window-ms', '0');
      expect(refused.code).toBe(1);
      expect(refused.first).toMatchObject({ error: 'survivors_overloaded' });
      expect(refused.out).toMatch(/--ignore-load/);
      expect(await servingStatus(API_2)).toEqual({ code: 200, status: 'ok' });

      expect(drainCli(API_2_CONTAINER, 'drain', '--window-ms', '0', '--ignore-load')).toMatchObject({ started: true });
      // Well past the withdrawal and a redial window: nothing closed, and it says why.
      await sleep(PROXY_CONVERGENCE_MS + 12_000);
      for (const agent of agents) expect(agent.closed).toBeNull();
      const status = drainCli(API_2_CONTAINER, 'status').status as DrainAnswer['status'] & { hold: { held: boolean; reason: string; takers: Array<{ slot: string; level: number | null }> } };
      expect(status).toMatchObject({ state: 'draining', closed: 0, hold: { held: true, reason: 'takers_overloaded', takers: [{ slot: 'api-1', level: 2 }] } });
      expect(await labelledMetric(API_2, 'breeze_api_drain_hold', 'reason="takers_overloaded"')).toBe(1);
    } finally {
      clearInterval(forge);
      // api-1 reads clear again (its own refresh then keeps the record).
      await redis.set(loadKey, JSON.stringify({ v: 1, level: 0 }), 'PX', 15_000);
      heldUntil = Date.now();
    }
    try {
      await eventually('every agent on api-2 closed', 45_000, async () => agents.every((a) => a.closed) || undefined);
      for (const agent of agents) {
        expect(agent.closed!.code).toBe(1001);
        // Not before the takers had read clear for a redial window.
        expect(agent.closed!.at - heldUntil).toBeGreaterThanOrEqual(10_000 - 1_500);
      }
      expect(await labelledMetric(API_2, 'breeze_api_drain_held_seconds_total', 'mode="drain"')).toBeGreaterThanOrEqual(10);
      for (const agent of agents) await agent.connect(PROXY);
      await eventually('the leases name api-1', 15_000, async () =>
        (await Promise.all(agents.map((a) => ownerOf(redis, a.agentId)))).every((o) => o === api1Instance) || undefined);
    } finally {
      drainCliResult(API_2_CONTAINER, 'cancel');
    }
    expect(await servingStatus(API_2)).toEqual({ code: 200, status: 'ok' });
    for (const agent of agents) agent.close();
  }, 120_000);

  it('refuses to drain the last serving process (409, nothing changes), and force drains it, audited as forced', async () => {
    const drainRows = (result: string, extra: string) => Number(sql(
      `select count(*) from audit_logs where action = 'api_process.drain' and result = '${result}' and details->>'slot' = 'api-2' and ${extra}`,
    ));
    const refusedBefore = drainRows('failure', `details->>'reason' = 'last_serving_process'`);
    const forcedBefore = drainRows('success', `details->>'force' = 'true'`);
    try {
      expect(drainCli(API_1_CONTAINER, 'drain', '--window-ms', '0')).toMatchObject({ slot: 'api-1', started: true });
      await eventually('the registry to hear api-1 draining', 10_000, async () => (await publishedServing(redis, api1Instance)) === 'draining' || undefined);

      const refused = drainCliResult(API_2_CONTAINER, 'drain', '--window-ms', '0');
      expect(refused.code).toBe(1);
      expect(refused.first).toMatchObject({ error: 'last_serving_process' });
      expect(refused.out).toMatch(/--force/);
      expect(await servingStatus(API_2)).toEqual({ code: 200, status: 'ok' });
      expect(drainCli(API_2_CONTAINER, 'status').status).toMatchObject({ state: 'idle', draining: false });
      expect(await publishedServing(redis, api2Instance)).toBe('ok');
      await eventually('the refusal audit row', 15_000, async () =>
        drainRows('failure', `details->>'reason' = 'last_serving_process'`) > refusedBefore || undefined);

      const forced = drainCliResult(API_2_CONTAINER, 'drain', '--window-ms', '0', '--force');
      expect(forced.code).toBe(0);
      expect(forced.first).toMatchObject({ started: true, force: true, servingPeers: [] });
      expect(await servingStatus(API_2)).toEqual({ code: 503, status: 'draining' });
      await eventually('the forced audit row', 15_000, async () =>
        drainRows('success', `details->>'force' = 'true'`) > forcedBefore || undefined);
    } finally {
      drainCliResult(API_2_CONTAINER, 'cancel');
      drainCliResult(API_1_CONTAINER, 'cancel');
    }
    expect(await servingStatus(API_1)).toEqual({ code: 200, status: 'ok' });
    expect(await servingStatus(API_2)).toEqual({ code: 200, status: 'ok' });
    await eventually('the registry to hear both cancels', 15_000, async () =>
      ((await publishedServing(redis, api1Instance)) === 'ok' && (await publishedServing(redis, api2Instance)) === 'ok') || undefined);
  });

  it('two drains sent at once: one process drains, the other is refused as the last serving one', async () => {
    try {
      const [one, two] = await Promise.all([
        drainCliAsync(API_1_CONTAINER, 'drain', '--window-ms', '0'),
        drainCliAsync(API_2_CONTAINER, 'drain', '--window-ms', '0'),
      ]);
      const outcomes = [one, two].map((r) => (r.code === 0 ? 'started' : String(r.first.error)));
      expect(outcomes.sort()).toEqual(['last_serving_process', 'started']);
    } finally {
      drainCliResult(API_1_CONTAINER, 'cancel');
      drainCliResult(API_2_CONTAINER, 'cancel');
    }
    expect((await servingStatus(API_1)).code).toBe(200);
    expect((await servingStatus(API_2)).code).toBe(200);
    await eventually('the registry to hear both cancels', 15_000, async () =>
      ((await publishedServing(redis, api1Instance)) === 'ok' && (await publishedServing(redis, api2Instance)) === 'ok') || undefined);
  });
});
