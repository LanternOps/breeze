/**
 * Client side of the two-process test stack (#13656 W5a0): where its processes
 * are, an admin session, and a simulated agent that can be pointed at one
 * process or at the proxy. Later waves add their two-process cases beside
 * twoProcesses.smoke.test.ts and reuse this file.
 *
 * The agent mirrors what agent/tools/agentsim does on the wire (sim/enroll.go,
 * sim/ws.go). It is not the Go simulator because these cases must choose the
 * process for every single request; load runs still use the simulator.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import Redis from 'ioredis';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

/** The stack's own values; an exported variable wins, as it does for Compose. */
const fileEnv = parseEnv(readFileSync(path.join(REPO_ROOT, 'docker/multi-api.test.env'), 'utf8'));
function setting(name: string, fallback?: string): string {
  const value = process.env[name] || fileEnv[name] || fallback;
  if (!value) throw new Error(`${name} is not set and docker/multi-api.test.env has no value for it`);
  return value;
}

const HOST = setting('MULTI_API_HOST', '127.0.0.1');
export const PROXY = `http://${HOST}:${setting('MULTI_API_PROXY_PORT', '13080')}`;
export const API_1 = `http://${HOST}:${setting('MULTI_API_1_PORT', '13001')}`;
export const API_2 = `http://${HOST}:${setting('MULTI_API_2_PORT', '13002')}`;
export const API_2_CONTAINER = 'breeze-multi-api-2';

export function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 60_000 }).trim();
}

/** One statement as the database owner, for state no route here can set or read; returns the rows it prints. */
export function sql(statement: string): string {
  return docker('exec', 'breeze-multi-api-postgres', 'psql', '-U', 'breeze', '-d', 'breeze', '-v', 'ON_ERROR_STOP=1', '-At', '-c', statement);
}

export function openRedis(): Redis {
  return new Redis({
    host: HOST,
    port: Number(setting('MULTI_API_REDIS_PORT', '16379')),
    password: setting('REDIS_PASSWORD'),
    maxRetriesPerRequest: 2,
  });
}

export const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * Poll until `probe` returns a value other than undefined. On timeout the error
 * carries the last failure, so a red run says what was still wrong.
 */
export async function eventually<T>(
  what: string, timeoutMs: number, probe: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = 'the probe never threw; its condition was simply not met';
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (err) {
      last = err instanceof Error ? err.message : err;
    }
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}: ${String(last)}`);
    await sleep(250);
  }
}

async function json<T>(res: Response, what: string, ok: readonly number[] = [200]): Promise<T> {
  const text = await res.text();
  if (!ok.includes(res.status)) throw new Error(`${what}: HTTP ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text) as T;
}

export async function isReady(base: string): Promise<boolean> {
  const res = await fetch(`${base}/ready`, { signal: AbortSignal.timeout(5_000) });
  return res.status === 200 && ((await res.json()) as { ready?: boolean }).ready === true;
}

/** One un-labelled sample from a process's own metrics. */
export async function metric(base: string, name: string): Promise<number> {
  const res = await fetch(`${base}/metrics/scrape`, {
    headers: { authorization: `Bearer ${setting('METRICS_SCRAPE_TOKEN')}` },
  });
  const body = await res.text();
  if (res.status !== 200) throw new Error(`scrape ${base}: HTTP ${res.status}`);
  const line = body.split('\n').find((l) => l.startsWith(`${name} `));
  if (!line) throw new Error(`scrape ${base}: no ${name}`);
  return Number(line.slice(name.length + 1));
}

/** One labelled sample from a process's own metrics, e.g. `result="overflow"`. */
export async function labelledMetric(base: string, name: string, labels: string): Promise<number> {
  const res = await fetch(`${base}/metrics/scrape`, {
    headers: { authorization: `Bearer ${setting('METRICS_SCRAPE_TOKEN')}` },
  });
  const body = await res.text();
  if (res.status !== 200) throw new Error(`scrape ${base}: HTTP ${res.status}`);
  const line = body.split('\n').find((l) => l.startsWith(`${name}{${labels}} `));
  if (!line) throw new Error(`scrape ${base}: no ${name}{${labels}}`);
  return Number(line.slice(line.lastIndexOf(' ') + 1));
}

/**
 * Requests a process answered, from its own `http_requests_total`, summed over
 * the route templates that start with `prefix` (or equal it, with `exact`),
 * and only those sent with `method` when given: which process served a request.
 */
export async function servedRequests(base: string, prefix: string, exact = false, method?: string): Promise<number> {
  const res = await fetch(`${base}/metrics/scrape`, {
    headers: { authorization: `Bearer ${setting('METRICS_SCRAPE_TOKEN')}` },
  });
  if (res.status !== 200) throw new Error(`scrape ${base}: HTTP ${res.status}`);
  let sum = 0;
  for (const line of (await res.text()).split('\n')) {
    const m = /^http_requests_total\{([^}]*)\} (\S+)$/.exec(line);
    if (!m) continue;
    const route = /(?:^|,)route="([^"]*)"/.exec(m[1]!)?.[1];
    if (route === undefined || !(exact ? route === prefix : route.startsWith(prefix))) continue;
    if (method !== undefined && /(?:^|,)method="([^"]*)"/.exec(m[1]!)?.[1] !== method) continue;
    sum += Number(m[2]);
  }
  return sum;
}

/** A process that was frozen or overloaded steps its admission level down in about 35 s. */
const SETTLE_TIMEOUT_MS = 120_000;

/**
 * Every file calls this first: the files share one stack and may run in any
 * order, and an earlier one may have paused, killed or restarted api-2.
 *
 * `/ready` alone is not enough. A process that was paused sees the pause as a
 * blocked event loop, goes to admission level 3 and from then on refuses most
 * agent sockets (503 before the upgrade) while `/ready` answers 200 again. So
 * this waits for level 0 too: both processes serve and admit agent sockets.
 *
 * It waits and repairs nothing: a file that stops a process starts it again
 * itself, so a process that crashed fails the next file here.
 */
export async function stackSettled(): Promise<void> {
  for (const base of [API_1, API_2]) {
    await eventually(`${base} to be ready and admit agent sockets`, SETTLE_TIMEOUT_MS, async () => {
      if (!(await isReady(base))) throw new Error('/ready does not answer ready');
      const level = await metric(base, 'breeze_admission_level');
      if (level !== 0) throw new Error(`admission level ${level}`);
      return true;
    });
  }
  await eventually(`${PROXY}/ready`, SETTLE_TIMEOUT_MS, async () => (await isReady(PROXY)) || undefined);
}

/** The instance whose process owns the agent's socket, from the presence lease. */
export async function ownerOf(redis: Redis, agentId: string): Promise<string | undefined> {
  const raw = await redis.get(`agent-presence:${agentId}`);
  return raw ? (JSON.parse(raw) as { instanceId: string }).instanceId : undefined;
}

export interface CommandRow { id: string; type: string; status: string }

/**
 * Empties the per-user request budget and the per-address ceiling of signed-in
 * requests (middleware/rateLimitBudget.ts, globalRateLimit.ts): each file runs
 * as the one bootstrap admin from one address, and a case that makes hundreds
 * of requests would refuse the next minute of the suite. No suite here tests
 * those limits.
 */
export async function resetRequestBudgets(): Promise<void> {
  const redis = openRedis();
  try {
    const budgets = [...await redis.keys('rl:session:*'), ...await redis.keys('global:session:*')];
    if (budgets.length > 0) await redis.del(budgets);
  } finally {
    redis.disconnect();
  }
}

export class Admin {
  private constructor(private readonly token: string) {}

  static async login(base: string): Promise<Admin> {
    // Every file signs in, and together they pass the per-account login limit.
    // No suite here tests that limit.
    const redis = openRedis();
    try {
      const attempts = await redis.keys('login:*');
      if (attempts.length > 0) await redis.del(attempts);
    } finally {
      redis.disconnect();
    }
    // Nor the request budgets: a file that spends the admin's minute must not refuse the next one's requests.
    await resetRequestBudgets();
    // The stack boots as a production install, so its first partner requires
    // MFA, and the bootstrap admin holds no factor. Enrollment is not what
    // these suites test; `partners` is under forced RLS (system scope first).
    sql(`SELECT set_config('breeze.scope', 'system', true);
      UPDATE partners SET settings = jsonb_set(settings, '{security,requireMfa}', 'false'::jsonb)
       WHERE slug = 'default-partner' AND settings #>> '{security,requireMfa}' = 'true'`);
    const body = JSON.stringify({
      email: setting('BREEZE_BOOTSTRAP_ADMIN_EMAIL'), password: setting('BREEZE_BOOTSTRAP_ADMIN_PASSWORD'),
    });
    // A login without the browser-binding cookie is refused; a browser
    // bootstraps one first (routes/auth/binding.ts).
    const binding = await fetch(`${base}/api/v1/auth/browser-binding/bootstrap`, { method: 'POST' });
    if (binding.status !== 204) throw new Error(`auth binding bootstrap: HTTP ${binding.status}`);
    const cookie = binding.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const res = await fetch(`${base}/api/v1/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie }, body,
    });
    const { tokens } = await json<{ tokens?: { accessToken?: string } }>(res, 'admin login');
    if (!tokens?.accessToken) throw new Error('admin login returned no access token');
    return new Admin(tokens.accessToken);
  }

  /** The admin's credentials, for a request this class does not make (a stream read by the caller). */
  headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}` };
  }

  /** One request, whatever its answer. `base` may end in a slot prefix. */
  request(base: string, method: 'GET' | 'POST' | 'DELETE', route: string, body?: unknown): Promise<Response> {
    return fetch(`${base}/api/v1${route}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  async call<T>(base: string, method: 'GET' | 'POST' | 'DELETE', route: string, body?: unknown, ok?: readonly number[]): Promise<T> {
    return json<T>(await this.request(base, method, route, body), `${method} ${route}`, ok);
  }

  /** An enrollment key on the first site of the seeded organization. */
  async enrollmentKey(base: string): Promise<string> {
    const { data: sites } = await this.call<{ data: Array<{ id: string; orgId: string }> }>(base, 'GET', '/orgs/sites');
    const site = sites[0];
    if (!site) throw new Error('the seeded database has no site');
    const created = await this.call<{ key?: string }>(base, 'POST', '/enrollment-keys', {
      orgId: site.orgId, siteId: site.id, name: 'multi-api', maxUsage: 1000,
    }, [200, 201]);
    if (!created.key) throw new Error('enrollment-key create returned no key');
    return created.key;
  }

  /** Queue a command through one process. `delivery` says how it was handed over. */
  dispatch(base: string, deviceId: string): Promise<CommandRow & { delivery: string }> {
    return this.call(base, 'POST', `/devices/${deviceId}/commands`, { type: 'refresh_inventory' }, [201]);
  }

  async command(base: string, deviceId: string, commandId: string): Promise<CommandRow | undefined> {
    const { data } = await this.call<{ data: CommandRow[] }>(base, 'GET', `/devices/${deviceId}/commands`);
    return data.find((row) => row.id === commandId);
  }
}

export interface CommandFrame { id: string; type: string }

export class SimAgent {
  /** Every command that reached this agent, over the socket or a heartbeat. */
  readonly received: CommandFrame[] = [];
  /** Every late ICE candidate relayed to this agent: a frame with no id, so not a command. */
  readonly candidates: string[] = [];
  /** Answers a command at once with this stdout; `undefined` leaves it unanswered. */
  respond: (command: CommandFrame) => string | undefined = () => undefined;
  /** Refuses a command with this error. A `terminal_stop` or `tunnel_close` that is not refused is done, as by the Go agent. */
  refuse: (command: CommandFrame) => string | undefined = () => undefined;
  /** Takes a command (it is done) without answering it yet, as an agent whose answer is slow. */
  silent: (command: CommandFrame) => boolean = () => false;
  /** Every drain frame a draining process sent this agent (#14262), with when it arrived. */
  readonly drains: Array<{ reconnectWithinMs: unknown; reason: unknown; at: number }> = [];
  /** How the last socket ended, once it has. */
  closed: { code: number; reason: string; at: number } | null = null;
  private socket: WebSocket | null = null;

  private constructor(
    readonly agentId: string, readonly deviceId: string, private readonly token: string,
  ) {}

  static async enroll(base: string, enrollmentKey: string): Promise<SimAgent> {
    const hostname = `multi-api-${randomUUID().slice(0, 8)}`;
    const res = await fetch(`${base}/api/v1/agents/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enrollmentKey, enrollmentSecret: setting('AGENT_ENROLLMENT_SECRET'), hostname,
        osType: 'linux', osVersion: 'multi-api test', architecture: 'amd64', agentVersion: '0.0.0',
        hardwareInfo: { serialNumber: hostname, manufacturer: 'Breeze', model: 'multi-api', systemUuid: randomUUID() },
      }),
    });
    const out = await json<{ agentId: string; deviceId: string; authToken: string }>(res, `enroll ${hostname}`, [200, 201]);
    return new SimAgent(out.agentId, out.deviceId, out.authToken);
  }

  get connected(): boolean { return this.socket?.readyState === WebSocket.OPEN; }

  /** Open the agent socket and wait for the server's welcome frame. */
  async connect(base: string): Promise<void> {
    const url = `${base.replace(/^http/, 'ws')}/api/v1/agent-ws/${this.agentId}/ws`;
    // Node's WebSocket takes request headers here; the DOM type only knows protocols.
    const init = { headers: { authorization: `Bearer ${this.token}` } } as unknown as string[];
    const socket = new WebSocket(url, init);
    this.closed = null;
    socket.addEventListener('close', ({ code, reason }) => {
      if (this.socket === socket) this.closed = { code, reason, at: Date.now() };
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(new Error(`no welcome frame from ${url}`)); }, 15_000);
      const fail = (why: string) => { clearTimeout(timer); reject(new Error(`agent socket ${url}: ${why}`)); };
      socket.addEventListener('error', () => fail('failed before the welcome frame'));
      socket.addEventListener('close', (event) => fail(`closed with ${event.code} before the welcome frame`));
      socket.addEventListener('message', (event) => {
        const frame = JSON.parse(String(event.data)) as {
          type?: string; id?: string; candidate?: { candidate?: string }; reconnectWithinMs?: unknown; reason?: unknown;
        };
        if (frame.type === 'drain') { this.drains.push({ reconnectWithinMs: frame.reconnectWithinMs, reason: frame.reason, at: Date.now() }); return; }
        if (frame.type === 'connected') { this.socket = socket; clearTimeout(timer); resolve(); return; }
        if (frame.type === 'ping') { socket.send(JSON.stringify({ type: 'pong', timestamp: Date.now() })); return; }
        if (frame.type === 'desktop_ice_candidate') { this.candidates.push(frame.candidate?.candidate ?? ''); return; }
        if (!frame.id) return;
        const command = { id: frame.id, type: frame.type ?? '' };
        this.received.push(command);
        if (this.silent(command)) return;
        const error = this.refuse(command);
        if (error !== undefined || command.type === 'terminal_stop' || command.type === 'tunnel_close') {
          socket.send(JSON.stringify({ type: 'command_result', commandId: command.id, ...(error === undefined ? { status: 'completed' } : { status: 'failed', error }) }));
          return;
        }
        const stdout = this.respond(command);
        if (stdout !== undefined) {
          socket.send(JSON.stringify({ type: 'command_result', commandId: command.id, status: 'completed', exitCode: 0, stdout }));
        }
      });
    });
    this.socket = socket;
  }

  async heartbeat(base: string): Promise<void> {
    const res = await fetch(`${base}/api/v1/agents/${this.agentId}/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        metrics: { cpuPercent: 5, ramPercent: 40, ramUsedMb: 4096, diskPercent: 30, diskUsedGb: 100 },
        status: 'ok', agentVersion: '0.0.0',
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await json<{ commands?: CommandFrame[] }>(res, `heartbeat via ${base}`);
    this.received.push(...(body.commands ?? []).map(({ id, type }) => ({ id, type })));
  }

  /** A command's result over HTTP, to any process: how an agent reports one while its socket is down. */
  async postResult(base: string, commandId: string, result: object): Promise<unknown> {
    const res = await fetch(`${base}/api/v1/agents/${this.agentId}/commands/${commandId}/result`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(result),
      signal: AbortSignal.timeout(10_000),
    });
    return json(res, `result of ${commandId} via ${base}`);
  }

  complete(commandId: string, stdout = ''): void {
    this.socket!.send(JSON.stringify({ type: 'command_result', commandId, status: 'completed', exitCode: 0, stdout }));
  }

  /** One frame as the agent sends it. */
  send(frame: object): void { this.socket!.send(JSON.stringify(frame)); }

  close(): void { this.socket?.close(); }
}
