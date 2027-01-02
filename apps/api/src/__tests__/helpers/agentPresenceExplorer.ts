/**
 * Exhaustive interleaving explorer for the agent presence lifecycle (#13656
 * W2a). It drives the REAL services/agentSocketPresence.ts; only what that
 * module talks to is simulated:
 *
 *  - Redis, as the scripts in services/agentPresence.ts (simWriteLease and
 *    simReleaseLease; agentPresenceLifecycle.integration.test.ts compares them
 *    with the real Lua on real Redis). Each process has one first-in first-out
 *    connection, and sending, executing and answering a command are separate
 *    steps. Faults: a command is answered too late (the caller gets an error,
 *    the command stays queued and runs), is discarded, or is executed a second
 *    time after a reconnect; all keys are lost; the epoch call at accept fails;
 *    an open gives up waiting for the answer to its lease write, or a close for
 *    the answer to its confirming release.
 *  - Postgres, as one device row. An online write has four steps (its
 *    transaction opens, the UPDATE is sent, it commits, its answer arrives). Faults: a statement
 *    fails, or commits and is reported as failed.
 *  - The process's socket map and the install, close, error and evict handlers
 *    of routes/agentWs.ts, reduced to the lines that touch presence. These are
 *    a copy: agentWs.test.ts and the integration file test the real ones.
 *
 * NOT simulated: WS and HTTP heartbeat status writes, admission deferral, the
 * offline detector, API processes of an older release, a Redis clock that steps back.
 *
 * Search: depth-first over every enabled step, each path replayed from scratch.
 * Two paths are merged when the simulated world and, per socket, the sequence
 * of everything the lifecycle was told are equal: the lifecycle keeps no other
 * state, so its continuations are equal too.
 */
import { createHash } from 'node:crypto';
import type { AgentPresenceIdentity, AgentPresenceReleaseResult, AgentPresenceWrite } from '../../services/agentPresence';
import { createAgentSocketPresence, type AgentSocketPresence, type AgentSocketPresenceEffects } from '../../services/agentSocketPresence';

export interface SimLease { token: string; epoch: number | null; since: number | null }
export interface SimRedis { lease: SimLease | null; counter: number }

/** services/agentPresence.ts WRITE_LEASE_LUA. `derived` is what TIME minus age gives. */
export function simWriteLease(
  redis: SimRedis, token: string, epoch: number | null, derived: number, since: number,
): { code: 0 | 1 | 2; epoch: number; since: number } {
  const { lease } = redis;
  if (lease?.token === token && lease.epoch !== null && lease.since !== null) {
    return { code: 1, epoch: lease.epoch, since: lease.since };
  }
  let mine = epoch;
  if (mine === null) {
    mine = derived;
    redis.counter = Math.max(redis.counter, mine);
  }
  if (lease && lease.token !== token && lease.epoch !== null
    && (lease.epoch > mine || (lease.epoch === mine && lease.token > token))) {
    redis.counter = Math.max(redis.counter, lease.epoch);
    return { code: 0, epoch: mine, since: 0 };
  }
  redis.lease = { token, epoch: mine, since };
  return { code: 2, epoch: mine, since };
}

/** services/agentPresence.ts RELEASE_LEASE_LUA. */
export function simReleaseLease(redis: SimRedis, token: string, epoch: number | null): 0 | 1 {
  const { lease } = redis;
  if (lease && lease.token !== token
    && (lease.epoch === null || epoch === null || lease.epoch > epoch || (lease.epoch === epoch && lease.token > token))) return 0;
  redis.lease = null;
  return 1;
}

export interface ExploreOptions {
  /** The API process of each socket; socket k is the k-th accepted. */
  processes: number[];
  /** Pongs each socket may answer inside the search (two fault-free rounds always follow). */
  pongs: number;
  /** Faults per path. */
  faults: number;
  /** Start with socket 0 accepted, installed and at rest: the reconnect case, at a fraction of the states. */
  established?: boolean;
  evict?: boolean;
  /** Also let sockets end in onError, not only in onClose. */
  errors?: boolean;
  /** Break one rule of the lifecycle's surroundings, to show the checker sees it. */
  sabotage?: 'local-clocks' | 'no-row-version' | 'no-lease-wait' | 'release-ignores-order' | 'no-creation-id' | 'no-wait-for-replaced-writes';
  maxStates?: number;
}

export interface ExploreResult {
  states: number;
  steps: number;
  complete: boolean;
  /** Rule broken -> shortest path found. */
  violations: Map<string, string[]>;
  /** Paths whose end state needs the offline detector (only after a fault). */
  leftToDetector: number;
}

interface RedisCommand {
  socket: number;
  kind: 'write' | 'release';
  epoch: number | null;
  acceptsAtSend: number;
  executed: boolean;
  answer: unknown;
  settled: boolean;
  resolve(value: unknown): void;
}
interface DbStatement {
  socket: number;
  kind: 'online' | 'read' | 'cas';
  stage: 'open' | 'sent' | 'committed';
  write?: 'open' | 'repair';
  observed?: string;
  beforeSend?: () => void;
  resolve(value: never): void;
  reject(err: Error): void;
}

interface SimSocket {
  identity: AgentPresenceIdentity;
  presence: AgentSocketPresence;
  process: number;
  phase: 'accepted' | 'open' | 'closed';
  /** The server closed it; the close event has not run yet. */
  closing: boolean;
  superseded: boolean;
  evicted: boolean;
  pongs: number;
  /** Everything the lifecycle was told, in order. */
  heard: string[];
  /** Its close section has ended: it does nothing more. */
  finished: boolean;
  /** Ends the open's wait for the first lease answer. */
  stopWaiting: (() => void) | null;
  /** Ends the close's wait for the answer to its confirming release. */
  stopReleaseWait: (() => void) | null;
}

const token = (k: number) => `tok-${k}`;
const acceptTime = (k: number) => (k + 1) * 10;

class World {
  redis: SimRedis = { lease: null, counter: 0 };
  /** `by`: the socket whose online write is the row's latest. */
  row: { status: string; version: number; by: number | null } = { status: 'offline', version: 0, by: null };
  sockets: SimSocket[] = [];
  installed: Array<number | null>;
  queues: RedisCommand[][];
  db: DbStatement[] = [];
  faults = 0;
  /** A derived epoch was delivered across a later accept: the documented double fault. */
  derivedLate = false;
  /** An online UPDATE outlived a later socket's whole life on another process: the documented slow write. */
  slowWrite = false;
  /**
   * A close wrote offline after its confirming release got no answer in time: the
   * documented Redis-blind close. Without an answer the close writes offline
   * as it did before presence leases, so a newer socket's earlier online write
   * can be overwritten; its lease is unchanged, so no repair is owed, and the
   * agent's next heartbeat (not simulated) writes it online.
   */
  blindClose = false;
  sinceSeq = 0;
  broken: string[] = [];

  constructor(readonly options: ExploreOptions) {
    const processes = Math.max(...options.processes) + 1;
    this.installed = Array.from({ length: processes }, () => null);
    this.queues = Array.from({ length: processes }, () => []);
  }

  private send<T>(k: number, kind: RedisCommand['kind']): Promise<T> {
    const s = this.sockets[k]!;
    return new Promise<T>((resolve) => {
      this.queues[s.process]!.push({
        socket: k, kind, epoch: s.identity.epoch, acceptsAtSend: this.sockets.length,
        executed: false, answer: undefined, settled: false, resolve: resolve as (v: unknown) => void,
      });
    });
  }

  private statement<T>(partial: Pick<DbStatement, 'socket' | 'kind' | 'stage'> & Partial<DbStatement>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.db.push({ ...partial, resolve: resolve as (v: never) => void, reject });
    });
  }

  accept(epochFails: boolean): void {
    const k = this.sockets.length;
    const { options } = this;
    let epoch: number | null = null;
    if (options.sabotage === 'local-clocks') {
      // Process 0's clock is far ahead of process 1's.
      epoch = acceptTime(k) + (options.processes[k] === 0 ? 1_000 : 0);
    } else if (!epochFails) {
      epoch = Math.max(this.redis.counter + 1, acceptTime(k));
      this.redis.counter = epoch;
    }
    const identity: AgentPresenceIdentity = { connectionToken: token(k), acceptedAt: acceptTime(k), epoch };
    const s: SimSocket = {
      identity, process: options.processes[k]!, phase: 'accepted', closing: false, superseded: false,
      evicted: false, pongs: 0, heard: [], finished: false, stopWaiting: null, stopReleaseWait: null, presence: undefined as never,
    };
    const hear = (what: string) => { s.heard.push(what); };
    const effects: AgentSocketPresenceEffects = {
      isLive: () => this.isLive(k),
      closeSuperseded: () => {
        s.superseded = true;
        s.closing = true;
      },
      writeOnline: (write, beforeSend) =>
        this.statement<boolean>({ socket: k, kind: 'online', stage: 'open', write, beforeSend })
          .then((ok) => { hear(`online:${ok}`); return ok; }),
      admitOfflineWrite: () => () => { s.finished = true; },
      readStatus: () => this.statement<{ status: string; version: string }>({ socket: k, kind: 'read', stage: 'sent' })
        .then((r) => { hear(`read:${r.status}:${r.version}`); return r; }, (e: Error) => { hear('read:failed'); throw e; }),
      transitionOffline: (observed) => this.statement({ socket: k, kind: 'cas', stage: 'sent', observed })
        .then(() => hear('cas'), (e: Error) => { hear('cas:failed'); throw e; }),
      reportCloseFailure: () => {},
      leaseWait: () => (options.sabotage === 'no-lease-wait' ? Promise.resolve() : new Promise<void>((resolve) => {
        s.stopWaiting = () => { s.stopWaiting = null; hear('waited'); resolve(); };
      })),
      writeLease: () => this.send<AgentPresenceWrite>(k, 'write').then((a) => { s.stopWaiting = null; hear(`w:${a.result}:${'since' in a ? `#${a.since}` : ''}`); return a; }),
      releaseLease: () => {
        const confirming = s.heard.some((h) => h.startsWith('read:'));
        return this.send<AgentPresenceReleaseResult>(k, 'release').then((a) => {
          if (confirming) s.stopReleaseWait = null;
          hear(`r:${a}`);
          return a;
        });
      },
      releaseWait: () => new Promise<void>((resolve) => {
        s.stopReleaseWait = () => { s.stopReleaseWait = null; hear('gave up'); resolve(); };
      }),
    };
    s.presence = createAgentSocketPresence('agent', `process-${s.process}`, identity, effects);
    this.sockets.push(s);
  }

  isLive(k: number): boolean {
    const s = this.sockets[k]!;
    return s.phase === 'open' && !s.superseded && this.installed[s.process] === k;
  }

  /** The install block of onOpen. */
  open(k: number): void {
    const s = this.sockets[k]!;
    const prev = this.installed[s.process] ?? null;
    if (prev !== null && this.sockets[prev]!.identity.acceptedAt > s.identity.acceptedAt) {
      s.superseded = true;
      s.closing = true;
      s.phase = 'open';
      return;
    }
    if (prev !== null) this.sockets[prev]!.closing = true;
    s.phase = 'open';
    this.installed[s.process] = k;
    if (prev !== null) this.sockets[prev]!.heard.push('replaced');
    // Which socket it replaced is something the lifecycle is told, too.
    s.heard.push(`open over ${prev}`);
    void s.presence.open(prev === null || this.options.sabotage === 'no-wait-for-replaced-writes' ? undefined : this.sockets[prev]!.presence);
  }

  /** onClose (`close`) or onError followed by onClose (`error`). */
  close(k: number, kind: 'close' | 'error'): void {
    const s = this.sockets[k]!;
    const current = this.installed[s.process];
    s.phase = 'closed';
    s.closing = false;
    if (current === k) this.installed[s.process] = null;
    s.heard.push(kind);
    if (current === k) void s.presence.close(kind);
  }

  evict(k: number): void {
    const s = this.sockets[k]!;
    this.installed[s.process] = null;
    s.evicted = true;
    s.heard.push('evict');
    s.presence.release();
  }

  private execute(c: RedisCommand): void {
    const s = this.sockets[c.socket]!;
    if (c.kind === 'write') {
      const crossed = this.sockets.length - c.acceptsAtSend;
      if (c.epoch === null && crossed > 0 && this.redis.lease?.token !== s.identity.connectionToken) this.derivedLate = true;
      const derived = s.identity.acceptedAt + crossed * 10 + (crossed > 0 ? 1 : 0);
      const written = simWriteLease(this.redis, s.identity.connectionToken, c.epoch, derived, ++this.sinceSeq);
      c.answer = written;
      if (written.code === 0 && !this.derivedLate
        && this.sockets.findIndex((o) => o.identity.connectionToken === this.redis.lease!.token) < c.socket) {
        this.broken.push('a socket was superseded by one accepted before it');
      }
    } else {
      c.answer = this.options.sabotage === 'release-ignores-order'
        ? ((this.redis.lease = null), 1)
        : simReleaseLease(this.redis, s.identity.connectionToken, c.epoch);
    }
    c.executed = true;
  }

  private answer(c: RedisCommand): void {
    if (c.settled) return;
    c.settled = true;
    if (c.kind === 'release') return c.resolve(c.answer === 1 ? 'released' : 'superseded');
    const a = c.answer as { code: number; epoch: number; since: number };
    this.sockets[c.socket]!.identity.epoch = a.epoch;
    if (a.code === 0) return c.resolve({ result: 'superseded' });
    // Without the creation id, a socket knows only what this answer says.
    const since = this.options.sabotage === 'no-creation-id' ? 1 : a.since;
    c.resolve({ result: a.code === 2 ? 'created' : 'refreshed', since });
  }

  private fail(c: RedisCommand): void {
    if (c.settled) return;
    c.settled = true;
    c.resolve(c.kind === 'release' ? 'error' : { result: 'error' });
  }

  private commit(d: DbStatement): unknown {
    if (d.kind === 'read') return { status: this.row.status, version: String(this.row.version) };
    if (d.kind === 'cas') {
      if (this.row.status !== 'online' || (this.options.sabotage !== 'no-row-version' && String(this.row.version) !== d.observed)) return undefined;
      // Even if a repair follows, the transition has already raised its alerts.
      const { by } = this.row;
      if (this.faults === 0 && by !== null && by > d.socket && by === this.sockets.length - 1 && this.isLive(by)) {
        this.broken.push('a close wrote offline over the newest live socket, without any fault');
      }
      const heard = this.sockets[d.socket]!.heard;
      const read = heard.findIndex((h) => h.startsWith('read:'));
      if (read >= 0 && heard.slice(read).some((h) => h === 'r:error' || h === 'gave up')) this.blindClose = true;
      this.row = { status: 'offline', version: this.row.version + 1, by: null };
      return undefined;
    }
    const from = this.sockets[d.socket]!.process;
    if (this.sockets.some((o, k) => k > d.socket && o.process !== from && o.heard.some((h) => h.startsWith('read:')))) this.slowWrite = true;
    this.row = { status: 'online', version: this.row.version + 1, by: d.socket };
    return true;
  }

  /** Every step enabled now. Faults start with `!`. */
  steps(): string[] {
    const out: string[] = [];
    const { options } = this;
    const mayFault = this.faults < options.faults;
    if (this.sockets.length < options.processes.length) {
      out.push('accept');
      if (mayFault && options.sabotage !== 'local-clocks') out.push('!accept');
    }
    this.sockets.forEach((s, k) => {
      if (s.phase === 'accepted') out.push(`open ${k}`);
      if (s.phase !== 'closed') out.push(`close ${k}`);
      if (s.phase !== 'closed' && options.errors) out.push(`error ${k}`);
      if (this.isLive(k)) {
        if (s.pongs < options.pongs && !s.closing) out.push(`pong ${k}`);
        if (options.evict && !s.closing) out.push(`evict ${k}`);
      }
      if (mayFault && s.stopWaiting) out.push(`!waited ${k}`);
      if (mayFault && s.stopReleaseWait) out.push(`!gaveup ${k}`);
    });
    this.queues.forEach((q, p) => {
      if (q.some((c) => !c.executed)) out.push(`execute ${p}`);
      if (q[0]?.executed) out.push(`answer ${p}`);
      if (mayFault && q.length > 0) {
        if (q.some((c) => !c.settled)) out.push(`!timeout ${p}`);
        q.forEach((_, i) => out.push(`!discard ${p} ${i}`));
        if (q.some((c) => c.executed)) out.push(`!reconnect ${p}`);
      }
    });
    this.db.forEach((d, i) => {
      out.push(`db ${i}`);
      if (!mayFault) return;
      if (d.stage !== 'committed') out.push(`!dbfail ${i}`);
      if (d.stage === 'committed') out.push(`!dblost ${i}`);
    });
    if (mayFault && (this.redis.lease || this.redis.counter)) out.push('!flush');
    return out;
  }

  apply(step: string): void {
    const [op, a, b] = step.split(' ');
    const x = Number(a);
    if (op!.startsWith('!')) this.faults += 1;
    switch (op) {
      case 'accept': return this.accept(false);
      case '!accept': return this.accept(true);
      case 'open': return this.open(x);
      case 'close': case 'error': return this.close(x, op);
      case 'evict': return this.evict(x);
      case 'pong': this.sockets[x]!.pongs += 1; this.sockets[x]!.heard.push('pong'); void this.sockets[x]!.presence.renew(); return;
      case 'execute': return this.execute(this.queues[x]!.find((c) => !c.executed)!);
      case 'answer': return this.answer(this.queues[x]!.shift()!);
      case '!timeout': return this.fail(this.queues[x]!.find((c) => !c.settled)!);
      case '!discard': return this.fail(this.queues[x]!.splice(Number(b), 1)[0]!);
      case '!reconnect': this.queues[x]!.forEach((c) => { c.executed = false; }); return;
      case '!waited': return this.sockets[x]!.stopWaiting!();
      case '!gaveup': return this.sockets[x]!.stopReleaseWait!();
      case '!flush': this.redis = { lease: null, counter: 0 }; return;
      case 'db': {
        const d = this.db[x]!;
        if (d.stage === 'open') {
          this.sockets[d.socket]!.heard.push(`send#${this.sockets[d.socket]!.phase}`);
          d.beforeSend!();
          d.stage = 'sent';
          return;
        }
        if (d.kind === 'online' && d.stage === 'sent') {
          this.commit(d);
          d.stage = 'committed';
          return;
        }
        this.db.splice(x, 1);
        return d.resolve((d.stage === 'committed' ? true : this.commit(d)) as never);
      }
      case '!dbfail': {
        const d = this.db.splice(x, 1)[0]!;
        return d.kind === 'online' ? d.resolve(false as never) : d.reject(new Error('injected'));
      }
      case '!dblost': {
        return this.db.splice(x, 1)[0]!.resolve(false as never);
      }
      default: throw new Error(`unknown step ${step}`);
    }
  }

  private idle(k: number): boolean {
    return this.sockets[k]!.finished
      && !this.db.some((d) => d.socket === k) && !this.queues.some((q) => q.some((c) => c.socket === k));
  }

  /** Canonical text of the world; creation ids are renamed in order of appearance. */
  key(): string {
    const names = new Map<string, number>();
    const raw = JSON.stringify([
      this.redis.lease && { ...this.redis.lease, since: `#${this.redis.lease.since}` }, this.redis.counter, this.row, this.installed, this.faults, this.derivedLate, this.slowWrite, this.blindClose,
      this.sockets.map((s, k) => [s.phase, s.closing, s.superseded, s.evicted, s.pongs, s.identity.epoch, s.stopWaiting !== null, s.stopReleaseWait !== null, this.idle(k) ? 'finished' : s.heard]),
      this.queues.map((q) => q.map((c) => [c.socket, c.kind, c.epoch, c.epoch === null ? c.acceptsAtSend : 0, c.executed, c.settled,
        c.executed && c.kind === 'write' ? { ...(c.answer as object), since: `#${(c.answer as { since: number }).since}` } : c.answer ?? null])),
      this.db.map((d) => [d.socket, d.kind, d.stage, d.write, d.observed]),
    ]);
    return raw.replace(/#(\d+)/g, (_, n: string) => {
      if (!names.has(n)) names.set(n, names.size);
      return `#${names.get(n)}`;
    });
  }

  /** Rules that hold after every step. */
  checkAlways(): void {
    // The map in this process routes to the socket the lease names (finding 2).
    const { lease } = this.redis;
    if (!lease) return;
    const k = this.sockets.findIndex((s) => s.identity.connectionToken === lease.token);
    const s = this.sockets[k];
    if (s && s.phase === 'accepted') this.broken.push('the lease names a socket that is not installed');
    if (s && s.phase === 'open' && !s.closing && !s.evicted && this.installed[s.process] !== k) this.broken.push('the lease names a socket that is not installed');
  }

  pending(): boolean {
    return this.db.length > 0 || this.queues.some((q) => q.length > 0) || this.sockets.some((s) => s.closing);
  }
}

/** Let everything the lifecycle awaits run: all promises here settle within a few microtasks. */
async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 14; i += 1) await null;
}

async function replay(options: ExploreOptions, path: readonly string[]): Promise<World> {
  const world = new World(options);
  for (const step of path) {
    world.apply(step);
    await settleMicrotasks();
  }
  return world;
}

/** Run everything that is already under way to its end, without faults. */
async function drain(world: World): Promise<void> {
  for (let guard = 0; world.pending(); guard += 1) {
    if (guard > 500) throw new Error('the lifecycle does not come to rest');
    const next = world.steps().find((s) => /^(execute|answer|db) /.test(s)
      || (/^close /.test(s) && world.sockets[Number(s.split(' ')[1])]!.closing));
    world.apply(next!);
    await settleMicrotasks();
  }
}

/** The rules at rest, checked on a copy of the world that gets no more faults. */
async function checkAtRest(world: World): Promise<{ broken: string[]; detector: boolean }> {
  const broken: string[] = [];
  const open = () => world.sockets.map((_, k) => k).filter((k) => world.isLive(k));
  const started = open();
  const last = world.sockets.length - 1;
  const faulted = world.faults > 0;
  if (!faulted && world.isLive(last) && world.row.status !== 'online') broken.push('the newest socket is live and the device is offline, without any fault');
  for (let round = 0; round < 2; round += 1) {
    // Older first: the order in which the older socket can do the most harm.
    for (const k of open()) void world.sockets[k]!.presence.renew();
    await settleMicrotasks();
    await drain(world);
  }
  const live = open();
  if (started.length > 0 && live.length !== 1) broken.push('not exactly one socket is left after two pong rounds');
  if (live.length === 1) {
    if (world.redis.lease?.token !== token(live[0]!)) broken.push('the lease does not name the live socket after two pong rounds');
    if (!world.derivedLate && live[0] !== Math.max(...started)) broken.push('an older socket outlived a newer one');
    if (world.row.status !== 'online' && !world.blindClose) broken.push('a live socket and an offline device after two pong rounds');
  }
  for (const k of live) world.apply(`close ${k}`);
  await settleMicrotasks();
  await drain(world);
  broken.push(...world.broken);
  const detector = world.row.status === 'online' && !world.sockets.some((s) => s.evicted);
  if (detector && !faulted && !world.slowWrite) broken.push('every socket is closed and the device is still online, without any fault');
  return { broken, detector };
}

const ESTABLISHED = ['accept', 'open 0', 'execute 0', 'answer 0', 'db 0', 'db 0', 'db 0'];

export async function explore(options: ExploreOptions): Promise<ExploreResult> {
  const seen = new Set<string>();
  const violations = new Map<string, string[]>();
  const stack: string[][] = [options.established ? ESTABLISHED : []];
  let steps = 0;
  let leftToDetector = 0;
  const max = options.maxStates ?? Infinity;
  const record = (rules: string[], path: string[]) => {
    for (const rule of rules) {
      const best = violations.get(rule);
      if (!best || path.length < best.length) violations.set(rule, path);
    }
  };
  while (stack.length > 0 && seen.size < max) {
    const path = stack.pop()!;
    const world = await replay(options, path);
    steps += 1;
    // Before merging: two paths to one state need not have broken the same rules.
    world.checkAlways();
    record(world.broken, path);
    world.broken = [];
    const key = createHash('sha1').update(world.key()).digest('base64');
    if (seen.has(key)) continue;
    seen.add(key);
    const next = world.steps();
    if (!world.pending() && world.sockets.length === options.processes.length && world.sockets.every((s) => s.phase !== 'accepted')) {
      const rest = await checkAtRest(world);
      record(rest.broken, path);
      if (rest.detector) leftToDetector += 1;
    }
    for (const step of next) stack.push([...path, step]);
  }
  return { states: seen.size, steps, complete: stack.length === 0, violations, leftToDetector };
}

/** Random walks, for bounds the exhaustive search cannot finish. Same rules. */
export async function walk(options: ExploreOptions, walks: number, seed: number): Promise<ExploreResult> {
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const violations = new Map<string, string[]>();
  let steps = 0;
  let leftToDetector = 0;
  for (let w = 0; w < walks; w += 1) {
    const world = new World(options);
    const path: string[] = [];
    for (let i = 0; i < 80; i += 1) {
      const enabled = world.steps();
      // Faults are many alternatives of one event: pick one of them one time in six.
      const faults = enabled.filter((s) => s.startsWith('!'));
      const plain = enabled.filter((s) => !s.startsWith('!'));
      const pool = faults.length > 0 && (plain.length === 0 || random() < 1 / 6) ? faults : plain;
      if (pool.length === 0) break;
      const step = pool[Math.floor(random() * pool.length)]!;
      path.push(step);
      world.apply(step);
      await settleMicrotasks();
      world.checkAlways();
      steps += 1;
    }
    while (world.sockets.length < options.processes.length) world.accept(false);
    for (const [k, s] of world.sockets.entries()) if (s.phase === 'accepted') world.open(k);
    await settleMicrotasks();
    await drain(world);
    const rest = await checkAtRest(world);
    if (rest.detector) leftToDetector += 1;
    for (const rule of rest.broken) {
      const best = violations.get(rule);
      if (!best || path.length < best.length) violations.set(rule, path);
    }
  }
  return { states: walks, steps, complete: false, violations, leftToDetector };
}
