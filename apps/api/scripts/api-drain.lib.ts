/**
 * The deploy tool's side of the operator drain (#14262): runs INSIDE the API
 * container it drains, through `docker compose exec`, and talks to that
 * process on loopback (routes/apiProcessDrain.ts). The token is read from the
 * container's own environment and never put on a command line.
 *
 *   node dist/scripts/api-drain.cjs status
 *   node dist/scripts/api-drain.cjs drain [--window-ms N] [--force] [--wait]
 *   node dist/scripts/api-drain.cjs cancel
 *   node dist/scripts/api-drain.cjs shed <count> [--window-ms N] [--wait]
 *
 * `drain` is refused (409, exit 1, nothing changes) while no other live API
 * process serves; `--force` drains anyway, for a deliberate full stop.
 * `cancel` undoes a drain, finished or not, or a shed: the process serves again.
 * A drained process stays withdrawn until it is restarted or cancelled.
 *
 * Exit codes: 0 done (or accepted, without --wait); 1 refused or failed;
 * 2 --wait gave up, one minute after the end the process expected.
 */

export type ApiDrainArgs =
  | { command: 'status'; wait: boolean }
  | { command: 'cancel'; wait: boolean }
  | { command: 'drain'; windowMs?: number; force?: true; wait: boolean }
  | { command: 'shed'; count: number; windowMs?: number; wait: boolean };

export interface ApiDrainDeps {
  env: Record<string, string | undefined>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  log: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const USAGE = 'usage: api-drain status | drain [--window-ms N] [--force] [--wait] | cancel | shed <count> [--window-ms N] [--wait]';
const UNDRAIN_HINT = 'the process stays withdrawn from the proxy: restart it or run `api-drain cancel` to undrain';
const POLL_MS = 2_000;
const WAIT_SLACK_MS = 60_000;

function nonNegativeInt(raw: string | undefined, what: string): number {
  if (raw === undefined || !/^\d+$/.test(raw)) throw new Error(`${what} must be a non-negative integer; ${USAGE}`);
  return Number(raw);
}

export function parseApiDrainArgs(argv: string[]): ApiDrainArgs {
  const [command, ...rest] = argv;
  let wait = false;
  let force = false;
  let windowMs: number | undefined;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === '--wait') wait = true;
    else if (arg === '--force') force = true;
    else if (arg === '--window-ms') windowMs = nonNegativeInt(rest[++i], '--window-ms (the drain window)');
    else positional.push(arg);
  }
  if (force && command !== 'drain') throw new Error(USAGE);
  if ((command === 'status' || command === 'cancel') && positional.length === 0) return { command, wait: false };
  if (command === 'drain' && positional.length === 0) {
    return { command, ...(windowMs === undefined ? {} : { windowMs }), ...(force ? { force: true as const } : {}), wait };
  }
  if (command === 'shed' && positional.length <= 1) {
    const count = nonNegativeInt(positional[0], 'shed <count>');
    return windowMs === undefined ? { command, count, wait } : { command, count, windowMs, wait };
  }
  throw new Error(USAGE);
}

interface StatusBody {
  status?: {
    state?: string; done?: boolean; sockets?: number; pendingTeardown?: number; expectedDoneBy?: string | null;
    shed?: { requested: number; closed: number; remaining: number } | null;
  };
}

export async function runApiDrain(args: ApiDrainArgs, deps: ApiDrainDeps): Promise<number> {
  const token = deps.env.BREEZE_API_DRAIN_TOKEN?.trim();
  if (!token) {
    deps.log('BREEZE_API_DRAIN_TOKEN is not set in this container; the drain routes are off');
    return 1;
  }
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const base = `http://127.0.0.1:${deps.env.API_PORT || '3001'}/ops/api-process`;
  const call = async (method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: unknown }> => {
    const res = await deps.fetch(`${base}${path}`, {
      method,
      redirect: 'manual',
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json: unknown = text;
    try { json = JSON.parse(text); } catch { /* keep the text */ }
    return { status: res.status, json };
  };

  let first: { status: number; json: unknown };
  switch (args.command) {
    case 'status': first = await call('GET', '/drain'); break;
    case 'cancel': first = await call('POST', '/cancel', {}); break;
    case 'drain':
      first = await call('POST', '/drain', {
        ...(args.windowMs === undefined ? {} : { windowMs: args.windowMs }),
        ...(args.force ? { force: true } : {}),
      });
      break;
    case 'shed':
      first = await call('POST', '/shed', args.windowMs === undefined ? { count: args.count } : { count: args.count, windowMs: args.windowMs });
      break;
  }
  deps.log(JSON.stringify(first.json));
  if (first.status < 200 || first.status >= 300) {
    const code = (first.json as { error?: string } | null)?.error;
    if (args.command === 'drain' && (code === 'last_serving_process' || code === 'serving_state_unknown')) {
      deps.log('nothing was drained: no other API process is known to serve. Check every other slot\'s /health/serving; for a deliberate full stop, drain with --force');
    }
    return 1;
  }
  let body = first.json as StatusBody;
  if (!body?.status) {
    deps.log('the answer carries no status');
    return 1;
  }
  if (!args.wait || args.command === 'cancel') return 0;
  // A drain that fails from here on leaves the process withdrawn.
  const failed = (code: number): number => {
    if (args.command === 'drain') deps.log(UNDRAIN_HINT);
    return code;
  };

  // A shed has ended once it is no longer running; it succeeded only if it
  // closed every socket it was asked to (some may have gone by themselves).
  const ended = (b: StatusBody) => (args.command === 'shed' ? b.status!.state !== 'shedding' : b.status!.done === true);
  const outcome = (b: StatusBody): number => {
    if (args.command !== 'shed') return 0;
    if (b.status!.state === 'idle' && (b.status!.shed?.remaining ?? 0) === 0) return 0;
    deps.log(`shed did not finish as asked: ${JSON.stringify(b.status)}`);
    return 1;
  };
  const expected = Date.parse(body.status?.expectedDoneBy ?? '');
  const giveUpAt = (Number.isFinite(expected) ? Math.max(expected, now()) : now()) + WAIT_SLACK_MS;
  while (!ended(body)) {
    if (body.status!.state === 'shutdown') {
      deps.log('the process is shutting down');
      return 1;
    }
    if (args.command === 'drain' && body.status!.state === 'idle') {
      deps.log('the drain was cancelled');
      return 1;
    }
    if (now() >= giveUpAt) {
      deps.log(`gave up waiting: ${JSON.stringify(body.status)}`);
      return failed(2);
    }
    await sleep(POLL_MS);
    const next = await call('GET', '/drain');
    if (next.status !== 200 || !(next.json as StatusBody)?.status) {
      deps.log(`status: HTTP ${next.status}`);
      return failed(1);
    }
    body = next.json as StatusBody;
    deps.log(JSON.stringify(body.status));
  }
  return outcome(body);
}
