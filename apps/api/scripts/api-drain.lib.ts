/**
 * The deploy tool's side of the operator drain (#14262): runs INSIDE the API
 * container it drains, through `docker compose exec`, and talks to that
 * process on loopback (routes/apiProcessDrain.ts). The token is read from the
 * container's own environment and never put on a command line.
 *
 *   node dist/scripts/api-drain.cjs status
 *   node dist/scripts/api-drain.cjs drain [--window-ms N] [--force] [--ignore-load] [--max-hold-ms N] [--wait]
 *   node dist/scripts/api-drain.cjs cancel
 *   node dist/scripts/api-drain.cjs shed <count> [--window-ms N] [--max-hold-ms N] [--wait]
 *
 * `drain` is refused (409, exit 1, nothing changes) while no other live API
 * process serves; `--force` drains anyway, for a deliberate full stop. It is
 * also refused while a process that would take the agents already sheds load
 * or publishes no admission level; `--ignore-load` drains anyway (#14773).
 * A drain or shed holds its closes while those processes shed load, for at
 * most `--max-hold-ms` in all (default 5 minutes), and a drain for at most one
 * minute before its first close (#14833); at the bound it stops, and
 * a stopped drain serves again (outside a shutdown); with --wait, exit 1 with
 * the reason.
 * `cancel` undoes a drain, finished or not, or a shed: the process serves again.
 * A drained process stays withdrawn until it is restarted or cancelled, except
 * that a drain stopped at its hold bound serves again by itself.
 *
 * Exit codes: 0 done (or accepted, without --wait); 1 refused or failed;
 * 2 --wait gave up, one minute after the end the process expected.
 */

export type ApiDrainArgs =
  | { command: 'status'; wait: boolean }
  | { command: 'cancel'; wait: boolean }
  | { command: 'drain'; windowMs?: number; force?: true; ignoreLoad?: true; maxHoldMs?: number; wait: boolean }
  | { command: 'shed'; count: number; windowMs?: number; maxHoldMs?: number; wait: boolean };

export interface ApiDrainDeps {
  env: Record<string, string | undefined>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  log: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const USAGE = 'usage: api-drain status | drain [--window-ms N] [--force] [--ignore-load] [--max-hold-ms N] [--wait] | cancel | shed <count> [--window-ms N] [--max-hold-ms N] [--wait]';
const UNDRAIN_HINT = 'the process stays withdrawn from the proxy (a drain stopped at its hold bound serves again by itself): restart it or run `api-drain cancel` to undrain';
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
  let ignoreLoad = false;
  let windowMs: number | undefined;
  let maxHoldMs: number | undefined;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === '--wait') wait = true;
    else if (arg === '--force') force = true;
    else if (arg === '--ignore-load') ignoreLoad = true;
    else if (arg === '--window-ms') windowMs = nonNegativeInt(rest[++i], '--window-ms (the drain window)');
    else if (arg === '--max-hold-ms') maxHoldMs = nonNegativeInt(rest[++i], '--max-hold-ms (the bound on held time)');
    else positional.push(arg);
  }
  if ((force || ignoreLoad) && command !== 'drain') throw new Error(USAGE);
  if (maxHoldMs !== undefined && command !== 'drain' && command !== 'shed') throw new Error(USAGE);
  if ((command === 'status' || command === 'cancel') && positional.length === 0) return { command, wait: false };
  const hold = maxHoldMs === undefined ? {} : { maxHoldMs };
  if (command === 'drain' && positional.length === 0) {
    return {
      command, ...(windowMs === undefined ? {} : { windowMs }), ...(force ? { force: true as const } : {}),
      ...(ignoreLoad ? { ignoreLoad: true as const } : {}), ...hold, wait,
    };
  }
  if (command === 'shed' && positional.length <= 1) {
    const count = nonNegativeInt(positional[0], 'shed <count>');
    return { command, count, ...(windowMs === undefined ? {} : { windowMs }), ...hold, wait };
  }
  throw new Error(USAGE);
}

interface StatusBody {
  status?: {
    state?: string; done?: boolean; sockets?: number; pendingTeardown?: number; expectedDoneBy?: string | null;
    startedAt?: string | null;
    shed?: { requested: number; closed: number; remaining: number } | null;
    hold?: { held: boolean; reason: string | null; heldMs: number } | null;
    lastStop?: { reason: string; limit: string; holdReason: string; mode: string; startedAt: string; closed: number; remaining: number; heldMs: number } | null;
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
        ...(args.ignoreLoad ? { ignoreLoad: true } : {}),
        ...(args.maxHoldMs === undefined ? {} : { maxHoldMs: args.maxHoldMs }),
      });
      break;
    case 'shed':
      first = await call('POST', '/shed', {
        count: args.count,
        ...(args.windowMs === undefined ? {} : { windowMs: args.windowMs }),
        ...(args.maxHoldMs === undefined ? {} : { maxHoldMs: args.maxHoldMs }),
      });
      break;
  }
  deps.log(JSON.stringify(first.json));
  if (first.status < 200 || first.status >= 300) {
    const code = (first.json as { error?: string } | null)?.error;
    if (args.command === 'drain' && (code === 'last_serving_process' || code === 'serving_state_unknown')) {
      deps.log('nothing was drained: no other API process is known to serve. Check every other slot\'s /health/serving; for a deliberate full stop, drain with --force');
    }
    if (args.command === 'drain' && (code === 'survivors_overloaded' || code === 'survivor_load_unknown')) {
      deps.log('nothing was drained: the processes that would take the agents already shed load, or publish no admission level. Wait for them to settle (breeze_admission_level 0) or add capacity; --ignore-load drains anyway: the drain then holds its closes while one of them sheds, and a process that publishes no admission level is paced at the configured rate');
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

  // The operation waited on, named by when it started: a stop report of an
  // earlier one is not this one's.
  const startedAt = body.status.startedAt ?? null;
  const stopOfThis = (b: StatusBody) => {
    const stop = b.status!.lastStop;
    return stop && startedAt !== null && stop.startedAt === startedAt ? stop : null;
  };
  const describeStop = (stop: NonNullable<ReturnType<typeof stopOfThis>>) =>
    `the ${stop.mode} stopped: its closes were held ${Math.round(stop.heldMs / 1000)} s (${stop.limit} limit, ${stop.holdReason}); `
    + `${stop.closed} closed, ${stop.remaining} not closed`;
  // A shed has ended once it is no longer running; it succeeded only if it
  // closed every socket it was asked to (some may have gone by themselves).
  const ended = (b: StatusBody) => (args.command === 'shed' ? b.status!.state !== 'shedding' : b.status!.done === true);
  const outcome = (b: StatusBody): number => {
    if (args.command !== 'shed') return 0;
    if (b.status!.state === 'idle' && (b.status!.shed?.remaining ?? 0) === 0) return 0;
    const stop = stopOfThis(b);
    if (stop) deps.log(`${describeStop(stop)}. The other processes could not take more agents.`);
    deps.log(`shed did not finish as asked: ${JSON.stringify(b.status)}`);
    return 1;
  };
  // The wait is bounded: the drain's first estimate, plus the time its closes
  // were held (the server bounds that, --max-hold-ms), plus a minute.
  const expected = Date.parse(body.status?.expectedDoneBy ?? '');
  const firstGiveUpAt = (Number.isFinite(expected) ? Math.max(expected, now()) : now()) + WAIT_SLACK_MS;
  // The most held time seen: the report ends with the pacing (a drain that has
  // closed everything, waiting on its remote-session stops, reports none).
  let heldMs = 0;
  const giveUpAt = (b: StatusBody) => {
    heldMs = Math.max(heldMs, b.status!.hold?.heldMs ?? 0);
    return firstGiveUpAt + heldMs;
  };
  while (!ended(body)) {
    if (body.status!.state === 'shutdown') {
      deps.log('the process is shutting down');
      return 1;
    }
    if (args.command === 'drain' && body.status!.state === 'idle') {
      const stop = stopOfThis(body);
      if (stop) {
        deps.log(`${describeStop(stop)}. The other processes stayed overloaded or could not be read; this process serves again and nothing more closes. Add capacity, or roll without a drain, before you replace it`);
      } else {
        deps.log('the drain is no longer running: it was cancelled, or it stopped without a report for this drain');
      }
      return 1;
    }
    if (now() >= giveUpAt(body)) {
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
