/**
 * Exhaustive interleaving model of the agent presence lease protocol (#13656
 * W2a review follow-up). Test support only: imported by
 * services/agentPresenceModel.test.ts (the enumeration) and by
 * __tests__/integration/agentPresenceScripts.integration.test.ts (which proves
 * the script models below equal the real Lua scripts on real Redis).
 *
 * The world: one agent, two sockets (A accepted first, then B), on two API
 * processes or on one, one Redis, one device row. Every Redis script call and
 * every DB statement is one atomic step, and the scheduler may run any enabled
 * step next, so every interleaving of the two socket lifecycles and the
 * environment events is explored. States are deduplicated; the count of
 * distinct states is the size of the space.
 *
 * Two protocols are modelled:
 *   - `fixed`: this PR's design. The epoch is fixed at accept time. A socket
 *     opens in the order lease write, then DB online, then install in the
 *     process's socket map. The write records the tokens it displaces, and a
 *     release reports `displaced` while one of them has not closed. A close
 *     reads lastSeenAt before its release and writes offline by a CAS on it.
 *     Any renew that could not confirm leaves an online repair owed.
 *   - `prefix`: the protocol at bb565217d2 (INCR epoch taken in onOpen, absent
 *     mode for a late epoch, counter guard, offline on cleared/absent). Kept as
 *     the checker's sensitivity control: the invariants must find the reviewed
 *     findings in it.
 *
 * The socket lifecycles mirror routes/agentWs.ts (onOpen, pong, onClose,
 * onError, evictAgentSocket) and services/agentPresence.ts
 * (createAgentPresenceHolder); a change to either must be mirrored here.
 */

// ---------------------------------------------------------------- scripts --

export interface ModelLease {
  instanceId: string;
  connectionToken: string;
  /** Absent on a lease written by a process that predates epochs. */
  epoch?: number;
}

/** `malformed`: a value that is not a lease object (readers treat it as none). */
export type ModelLeaseValue = ModelLease | null | 'malformed';

export interface ModelRedis {
  lease: ModelLeaseValue;
  /** Tokens the current lease displaced that have not released yet (fixed). Sorted. */
  displaced: string[];
  /** The pre-fix epoch counter. */
  counter: number | null;
}

export type ModelWriteResult = 'created' | 'refreshed' | 'superseded';

function without(list: string[], token: string): string[] {
  return list.filter((t) => t !== token);
}

/** Fixed WRITE_LEASE_LUA. Mutates `r`. */
export function modelWrite(r: ModelRedis, lease: Required<ModelLease>): ModelWriteResult {
  const held = r.lease;
  let result: ModelWriteResult = 'created';
  if (held && held !== 'malformed') {
    if (held.connectionToken === lease.connectionToken) {
      result = 'refreshed';
    } else {
      const heldEpoch = held.epoch ?? 0;
      if (heldEpoch > lease.epoch || (heldEpoch === lease.epoch && held.connectionToken > lease.connectionToken)) {
        return 'superseded';
      }
      if (!r.displaced.includes(held.connectionToken)) r.displaced = [...r.displaced, held.connectionToken].sort();
    }
  }
  r.lease = { ...lease };
  r.displaced = without(r.displaced, lease.connectionToken);
  return result;
}

export type ModelReleaseResult = 'cleared' | 'absent' | 'not_owner' | 'displaced';

/** Fixed RELEASE_LEASE_LUA. Mutates `r`. */
export function modelRelease(r: ModelRedis, token: string): ModelReleaseResult {
  r.displaced = without(r.displaced, token);
  const others = r.displaced.length > 0;
  const held = r.lease;
  if (held === null) return others ? 'displaced' : 'absent';
  if (held !== 'malformed' && held.connectionToken === token) {
    r.lease = null;
    return others ? 'displaced' : 'cleared';
  }
  return 'not_owner';
}

/** Pre-fix TAKE_EPOCH_LUA. Mutates `r`. */
export function modelPrefixTake(r: ModelRedis): number {
  let epoch = (r.counter ?? 0) + 1;
  r.counter = epoch;
  const held = r.lease;
  if (held && held !== 'malformed') {
    const heldEpoch = held.epoch ?? 0;
    if (heldEpoch >= epoch) {
      epoch = heldEpoch + 1;
      r.counter = epoch;
    }
  }
  return epoch;
}

/** Pre-fix WRITE_IF_NEWER_LUA. Mutates `r`. */
export function modelPrefixWrite(
  r: ModelRedis, lease: Required<ModelLease>, mode: 'newer' | 'absent',
): 'written' | 'superseded' | 'deferred' {
  const held = r.lease;
  if (held && held !== 'malformed' && held.connectionToken !== lease.connectionToken) {
    if (mode === 'absent') return 'deferred';
    if ((held.epoch ?? 0) >= lease.epoch) return 'superseded';
    if (lease.epoch > (r.counter ?? 0)) return 'superseded';
  }
  r.lease = { ...lease };
  if ((r.counter ?? 0) < lease.epoch) r.counter = lease.epoch;
  return 'written';
}

/** Pre-fix DELETE_IF_TOKEN_MATCHES_LUA. Mutates `r`. */
export function modelPrefixClear(r: ModelRedis, token: string): 'cleared' | 'absent' | 'not_owner' {
  const held = r.lease;
  if (held === null) return 'absent';
  if (held === 'malformed' || held.connectionToken !== token) return 'not_owner';
  r.lease = null;
  return 'cleared';
}

// ------------------------------------------------------------------ world --

export type Protocol = 'fixed' | 'prefix';
export type Topology = 'two-process' | 'one-process';
export type Invariant = 'I1' | 'I2' | 'I3' | 'I4' | 'I5';

type SocketId = 0 | 1;
/**
 * idle → accepted (epoch fixed; prefix: authorizing) → [fixed: waiting (for
 * the agent's lifecycle lock on its process) → registering (first lease
 * write) → onlining (DB online)] → open (installed, live) → dead.
 */
type Phase = 'idle' | 'accepted' | 'waiting' | 'registering' | 'onlining' | 'open' | 'dead';
type Why = 'open' | 'pong' | 'close' | 'error' | 'evict' | 'replace' | 'stale';
type DeathCause = 'superseded' | 'replaced' | 'close' | 'error' | 'evict';

interface HolderOp {
  op: 'renew' | 'release'; why: Why; step: 0 | 1;
  /** A replaced socket's release: the replacing socket holds the lock until it has answered. */
  unlocks?: SocketId;
}
interface DbOp { op: 'online' | 'repair' | 'preread' | 'cas' | 'offline'; l0?: number; kind?: 'close' | 'error' }

interface Socket {
  proc: 1 | 2;
  phase: Phase;
  /** Accept order: 1 for the first socket accepted, 2 for the second; 0 before. */
  ord: number;
  /** ws.close() was called by the server (the close event is still to come). */
  closing: DeathCause | null;
  cause: DeathCause | null;
  // Holder (createAgentPresenceHolder).
  epoch: number | null;
  late: boolean;
  written: boolean;
  renews: number;
  released: boolean;
  supersededLatch: boolean;
  q: HolderOp[];
  db: DbOp[];
  // Lifecycle (agentWs).
  awaitingFirstWrite: boolean;
  needsRepair: boolean;
  l0: number | null;
  pongs: number;
  ended: boolean;
  /** Holds its process's lifecycle lock for this agent (fixed). */
  lockHeld: boolean;
  /** The section it waits to run under the lock. */
  lockFor: 'open' | 'close' | 'evict' | 'repair' | null;
}

interface World {
  redis: ModelRedis;
  dbStatus: 'online' | 'offline';
  /** lastSeenAt as a version: every online or repair write takes a strictly later one. */
  seen: number;
  current: [SocketId | null, SocketId | null, SocketId | null];
  accepted: number;
  envBudget: number;
  /** Any environment event so far (Redis error or lost reply, slow first write, TTL or counter expiry, flush). */
  env: boolean;
  /** A release answered `error`: the offline flip may be left to the offline detector. */
  releaseErr: boolean;
  /** How the most recent removal of a process's current socket happened. */
  lastRemoval: DeathCause | null;
  /** Per process, the sockets holding (first) and waiting for the agent's lifecycle lock (fixed). */
  lockQ: [SocketId[], SocketId[], SocketId[]];
  s: [Socket, Socket];
}

export interface Violation { invariant: Invariant; detail: string; trace: string[] }

export interface ModelOptions {
  protocol: Protocol;
  topology: Topology;
  /** Environment events allowed per run. */
  envBudget?: number;
  /** Pongs each socket may receive before the healthy suffix. */
  pongs?: number;
  /** Stop after this many distinct states (guards a runaway space). */
  maxStates?: number;
}

export interface ModelResult {
  states: number;
  transitions: number;
  quiescent: number;
  violations: Violation[];
  byInvariant: Record<Invariant, number>;
  truncated: boolean;
}

const TOKENS = ['tok-a', 'tok-b'] as const;
const INSTANCE = (proc: 1 | 2) => `instance-${proc}`;
const NAME = ['A', 'B'] as const;

function newSocket(proc: 1 | 2, pongs: number): Socket {
  return {
    proc, phase: 'idle', ord: 0, closing: null, cause: null,
    epoch: null, late: false, written: false, renews: 0, released: false, supersededLatch: false,
    q: [], db: [], awaitingFirstWrite: false, needsRepair: false, l0: null, pongs, ended: false,
    lockHeld: false, lockFor: null,
  };
}

function initialWorld(opts: ModelOptions): World {
  const pongs = opts.pongs ?? 1;
  return {
    redis: { lease: null, displaced: [], counter: null },
    dbStatus: 'offline', seen: 0,
    current: [null, null, null], accepted: 0,
    envBudget: opts.envBudget ?? 1, env: false, releaseErr: false, lastRemoval: null,
    lockQ: [[], [], []],
    s: [newSocket(1, pongs), newSocket(opts.topology === 'two-process' ? 2 : 1, pongs)],
  };
}

const clone = (w: World): World => JSON.parse(JSON.stringify(w)) as World;
const key = (w: World): string => JSON.stringify(w);

/** Installed in its process's socket map and not being closed by the server. */
function live(sock: Socket): boolean {
  return sock.phase === 'open' && sock.closing === null;
}

function isCurrent(w: World, id: SocketId): boolean {
  return w.current[w.s[id].proc] === id;
}

function leaseOwner(w: World): SocketId | null {
  const held = w.redis.lease;
  if (!held || held === 'malformed') return null;
  const i = TOKENS.indexOf(held.connectionToken as typeof TOKENS[number]);
  return i < 0 ? null : (i as SocketId);
}

// ------------------------------------------------------------- the steps --

interface Ctx { opts: ModelOptions; violations: Violation[]; trace: string[] }

function flag(ctx: Ctx, invariant: Invariant, detail: string): void {
  ctx.violations.push({ invariant, detail, trace: [...ctx.trace] });
}

function requestClose(w: World, id: SocketId, cause: DeathCause): void {
  const sock = w.s[id];
  if (sock.phase === 'dead' || sock.phase === 'idle' || sock.closing) return;
  sock.closing = cause;
}

function enqueue(w: World, id: SocketId, op: HolderOp, ctx: Ctx): void {
  const sock = w.s[id];
  // Fixed: release() latches at once, so a renew still queued answers `released`.
  if (op.op === 'release' && ctx.opts.protocol === 'fixed') sock.released = true;
  sock.q.push(op);
}

function noteSuperseded(w: World, id: SocketId, ctx: Ctx): void {
  const sock = w.s[id];
  const owner = leaseOwner(w);
  if (owner === null || w.s[owner].ord < sock.ord) {
    flag(ctx, 'I2', `${NAME[id]} (opened #${sock.ord}) superseded by ${owner === null ? 'no lease' : `${NAME[owner]} (opened #${w.s[owner].ord})`}`);
  }
}

// The fixed lifecycle lock: one process runs one agent's open section (lease
// write, DB online, install) or close section (pre-read, release, CAS) at a
// time, in request order (agentWs withAgentLifecycleLock).
function requestLock(w: World, id: SocketId, section: 'open' | 'close' | 'evict' | 'repair', ctx: Ctx): void {
  const sock = w.s[id];
  sock.lockFor = section;
  w.lockQ[sock.proc].push(id);
  grantLock(w, sock.proc, ctx);
}

function grantLock(w: World, proc: 1 | 2, ctx: Ctx): void {
  const head = w.lockQ[proc][0];
  if (head === undefined) return;
  const sock = w.s[head];
  if (sock.lockHeld) return;
  sock.lockHeld = true;
  if (sock.lockFor === 'open') {
    sock.phase = 'registering';
    sock.awaitingFirstWrite = true;
    enqueue(w, head, { op: 'renew', why: 'open', step: 0 }, ctx);
  } else if (sock.lockFor === 'repair') {
    // Re-checked under the lock: a socket that is no longer live writes nothing.
    if (live(sock) && isCurrent(w, head)) sock.db.push({ op: 'repair' });
    else unlock(w, head, ctx);
  } else if (sock.lockFor === 'evict') {
    enqueue(w, head, { op: 'release', why: 'evict', step: 0, unlocks: head }, ctx);
  } else {
    sock.db.push({ op: 'preread', kind: sock.cause === 'error' ? 'error' : 'close' });
  }
}

function unlock(w: World, id: SocketId, ctx: Ctx): void {
  const sock = w.s[id];
  if (!sock.lockHeld) return;
  sock.lockHeld = false;
  sock.lockFor = null;
  w.lockQ[sock.proc].shift();
  grantLock(w, sock.proc, ctx);
}

/** The fixed onOpen, after the first lease write answered (or the bounded wait ended). */
function afterFirstWrite(w: World, id: SocketId, result: string, ctx: Ctx): void {
  const sock = w.s[id];
  sock.awaitingFirstWrite = false;
  if (sock.phase !== 'registering') { unlock(w, id, ctx); return; } // closed meanwhile
  if (result === 'superseded') {
    // A newer socket holds the lease: close at once, never go online.
    sock.phase = 'open';
    requestClose(w, id, 'superseded');
    unlock(w, id, ctx);
    return;
  }
  if (result !== 'created' && result !== 'refreshed') sock.needsRepair = true;
  sock.phase = 'onlining';
  sock.db.push({ op: 'online' });
}

/** The fixed onOpen, after the DB online write: install in the process's socket map. */
function installFixed(w: World, id: SocketId, ctx: Ctx): void {
  const sock = w.s[id];
  if (sock.phase !== 'onlining') {
    // Closed while going online: the online write may have outlived the
    // close, so run the close path's offline decision now.
    if (sock.phase === 'dead') sock.db.push({ op: 'preread', kind: 'close' });
    else unlock(w, id, ctx);
    return;
  }
  const proc = sock.proc;
  const prevId = w.current[proc];
  sock.phase = 'open';
  if (prevId !== null && prevId !== id) {
    const prev = w.s[prevId];
    if (prev.ord > sock.ord) {
      // A newer socket is installed here already: this older one closes itself.
      requestClose(w, id, 'superseded');
      enqueue(w, id, { op: 'release', why: 'replace', step: 0, unlocks: id }, ctx);
      return;
    }
    requestClose(w, prevId, 'replaced');
    enqueue(w, prevId, { op: 'release', why: 'replace', step: 0, unlocks: id }, ctx);
    w.current[proc] = id;
    return;
  }
  w.current[proc] = id;
  unlock(w, id, ctx);
}

function onRenewResult(w: World, id: SocketId, why: Why, result: string, ctx: Ctx): void {
  const sock = w.s[id];
  if (ctx.opts.protocol === 'prefix') {
    if (result === 'superseded' && isCurrent(w, id)) requestClose(w, id, 'superseded');
    return;
  }
  if (why === 'open' && sock.awaitingFirstWrite) {
    afterFirstWrite(w, id, result, ctx);
    return;
  }
  if (result === 'superseded') {
    if (isCurrent(w, id)) requestClose(w, id, 'superseded');
    return;
  }
  if (result === 'error') {
    sock.needsRepair = true;
    return;
  }
  const written = result === 'created' || result === 'refreshed';
  if (written && (sock.needsRepair || result === 'created') && live(sock) && isCurrent(w, id) && !sock.lockFor) {
    requestLock(w, id, 'repair', ctx);
  }
}

type RedisFault = 'none' | 'error' | 'lost';

function execHolder(w: World, id: SocketId, fault: RedisFault, ctx: Ctx): void {
  const sock = w.s[id];
  const op = sock.q[0]!;
  const fixed = ctx.opts.protocol === 'fixed';
  const done = () => { sock.q.shift(); };
  if (op.op === 'release') {
    sock.released = true;
    let result: string;
    if (fault === 'error') result = 'error';
    else {
      result = fixed ? modelRelease(w.redis, TOKENS[id]) : modelPrefixClear(w.redis, TOKENS[id]);
      if (fault === 'lost') result = 'error';
    }
    done();
    if (result === 'error') w.releaseErr = true;
    if (op.unlocks !== undefined) unlock(w, op.unlocks, ctx);
    if (op.why !== 'close' && op.why !== 'error') return;
    if (result === 'cleared' || result === 'absent') {
      if (fixed) sock.db.push({ op: 'cas', l0: sock.l0 ?? -1, kind: op.why });
      else sock.db.push({ op: 'offline', kind: op.why });
    } else {
      unlock(w, id, ctx);
    }
    return;
  }
  // renew
  if (sock.released) { done(); onRenewResult(w, id, op.why, 'released', ctx); return; }
  if (fixed) {
    if (sock.supersededLatch) { done(); onRenewResult(w, id, op.why, 'superseded', ctx); return; }
    if (fault === 'error') { done(); onRenewResult(w, id, op.why, 'error', ctx); return; }
    const res = modelWrite(w.redis, { instanceId: INSTANCE(sock.proc), connectionToken: TOKENS[id], epoch: sock.epoch! });
    done();
    if (res === 'superseded') { sock.supersededLatch = true; noteSuperseded(w, id, ctx); }
    onRenewResult(w, id, op.why, fault === 'lost' ? 'error' : res, ctx);
    return;
  }
  // prefix holder: renews += 1, take if needed (one Redis call), then write (another).
  if (op.step === 0) {
    sock.renews += 1;
    if (sock.epoch === null) {
      if (fault === 'error') { done(); onRenewResult(w, id, op.why, 'error', ctx); return; }
      const epoch = modelPrefixTake(w.redis);
      if (fault === 'lost') { done(); onRenewResult(w, id, op.why, 'error', ctx); return; }
      sock.epoch = epoch;
      sock.late = sock.renews > 1;
      op.step = 1;
      return;
    }
    op.step = 1;
  }
  if (fault === 'error') { done(); onRenewResult(w, id, op.why, 'error', ctx); return; }
  const mode = sock.late && !sock.written ? 'absent' : 'newer';
  const res = modelPrefixWrite(w.redis, { instanceId: INSTANCE(sock.proc), connectionToken: TOKENS[id], epoch: sock.epoch! }, mode);
  if (res === 'written' && fault !== 'lost') sock.written = true;
  if (res === 'superseded') noteSuperseded(w, id, ctx);
  done();
  onRenewResult(w, id, op.why, fault === 'lost' ? 'error' : res, ctx);
}

function writeOffline(w: World, id: SocketId, ctx: Ctx): void {
  w.dbStatus = 'offline';
  const others = ([0, 1] as SocketId[]).filter((o) => o !== id && live(w.s[o]));
  if (others.length > 0 && !w.env) {
    flag(ctx, 'I3', `${NAME[id]}'s close wrote offline while ${others.map((o) => NAME[o]).join(',')} is live (no Redis fault)`);
  }
}

function execDb(w: World, id: SocketId, ctx: Ctx): void {
  const sock = w.s[id];
  const op = sock.db.shift()!;
  switch (op.op) {
    case 'online':
      w.dbStatus = 'online';
      w.seen += 1;
      if (ctx.opts.protocol === 'fixed') installFixed(w, id, ctx);
      break;
    case 'repair':
      if (w.dbStatus === 'offline') w.dbStatus = 'online';
      w.seen += 1;
      sock.needsRepair = false;
      unlock(w, id, ctx);
      break;
    case 'preread':
      sock.l0 = w.seen;
      enqueue(w, id, { op: 'release', why: op.kind!, step: 0 }, ctx);
      break;
    case 'cas':
      if (w.dbStatus === 'online' && w.seen === op.l0) writeOffline(w, id, ctx);
      unlock(w, id, ctx);
      break;
    case 'offline':
      if (w.dbStatus === 'online') writeOffline(w, id, ctx);
      break;
  }
}

function authorize(w: World, id: SocketId, ctx: Ctx): void {
  const sock = w.s[id];
  if (ctx.opts.protocol === 'fixed') {
    sock.epoch = sock.ord;
    sock.phase = 'waiting';
    requestLock(w, id, 'open', ctx);
    return;
  }
  // prefix onOpen: replace the local socket, install, renew, online write.
  const proc = sock.proc;
  const prevId = w.current[proc];
  sock.phase = 'open';
  if (prevId !== null && prevId !== id) {
    const prev = w.s[prevId];
    if (prev.ord > sock.ord) {
      flag(ctx, 'I2', `${NAME[prevId]} (opened #${prev.ord}) replaced locally by ${NAME[id]} (opened #${sock.ord})`);
    }
    requestClose(w, prevId, 'replaced');
  }
  w.current[proc] = id;
  enqueue(w, id, { op: 'renew', why: 'open', step: 0 }, ctx);
  sock.db.push({ op: 'online' });
}

function closeEvent(w: World, id: SocketId, kind: 'close' | 'error' | null, ctx: Ctx): void {
  const sock = w.s[id];
  const cause: DeathCause = sock.closing ?? (kind as DeathCause);
  const handlerKind: 'close' | 'error' = kind ?? 'close';
  sock.phase = 'dead';
  sock.cause = cause;
  sock.ended = true;
  if (isCurrent(w, id)) {
    w.current[sock.proc] = null;
    w.lastRemoval = cause;
    if (ctx.opts.protocol === 'fixed') requestLock(w, id, 'close', ctx);
    else enqueue(w, id, { op: 'release', why: handlerKind, step: 0 }, ctx);
  } else if (ctx.opts.protocol === 'fixed') {
    // Not this process's current socket: release only (token-fenced).
    enqueue(w, id, { op: 'release', why: 'stale', step: 0 }, ctx);
  }
}

function evict(w: World, id: SocketId, ctx: Ctx): void {
  const sock = w.s[id];
  w.current[sock.proc] = null;
  w.lastRemoval = 'evict';
  sock.ended = true;
  sock.closing = 'evict';
  if (ctx.opts.protocol === 'fixed') requestLock(w, id, 'evict', ctx);
  else enqueue(w, id, { op: 'release', why: 'evict', step: 0 }, ctx);
}

// ---------------------------------------------------------------- choices --

type Choice =
  | { t: 'accept'; id: SocketId }
  | { t: 'authorize'; id: SocketId }
  | { t: 'pong'; id: SocketId }
  | { t: 'close'; id: SocketId; kind: 'close' | 'error' }
  | { t: 'closeEvt'; id: SocketId }
  | { t: 'evict'; id: SocketId }
  | { t: 'redis'; id: SocketId; fault: RedisFault }
  | { t: 'db'; id: SocketId }
  | { t: 'timeout'; id: SocketId }
  | { t: 'env'; what: 'ttl' | 'counter' | 'flush' };

function choices(w: World, opts: ModelOptions, voluntary: boolean): Choice[] {
  const out: Choice[] = [];
  const faults = voluntary && w.envBudget > 0;
  for (const id of [0, 1] as SocketId[]) {
    const sock = w.s[id];
    if (voluntary && sock.phase === 'idle' && (id === 0 || w.s[0].phase !== 'idle')) out.push({ t: 'accept', id });
    if (sock.phase === 'accepted') out.push({ t: 'authorize', id });
    if (sock.closing && sock.phase !== 'dead') out.push({ t: 'closeEvt', id });
    else if (voluntary && !sock.ended) {
      if (sock.phase === 'open') {
        if (sock.pongs > 0 && isCurrent(w, id)) out.push({ t: 'pong', id });
        out.push({ t: 'close', id, kind: 'close' }, { t: 'close', id, kind: 'error' });
        if (opts.topology === 'one-process' && isCurrent(w, id)) out.push({ t: 'evict', id });
      } else if (opts.protocol === 'fixed' && (sock.phase === 'registering' || sock.phase === 'onlining')) {
        out.push({ t: 'close', id, kind: 'close' });
      }
    }
    if (sock.q.length > 0) {
      const head = sock.q[0]!;
      const noRedis = head.op === 'renew' && (sock.released || (opts.protocol === 'fixed' && sock.supersededLatch));
      out.push({ t: 'redis', id, fault: 'none' });
      if (faults && !noRedis) out.push({ t: 'redis', id, fault: 'error' }, { t: 'redis', id, fault: 'lost' });
    }
    if (sock.db.length > 0) out.push({ t: 'db', id });
    if (opts.protocol === 'fixed' && sock.awaitingFirstWrite && faults) out.push({ t: 'timeout', id });
  }
  if (faults) {
    out.push({ t: 'env', what: 'ttl' }, { t: 'env', what: 'flush' });
    if (opts.protocol === 'prefix') out.push({ t: 'env', what: 'counter' });
  }
  return out;
}

function describe(c: Choice): string {
  switch (c.t) {
    case 'env': return `env:${c.what}`;
    case 'redis': return `${NAME[c.id]}:redis${c.fault === 'none' ? '' : `(${c.fault})`}`;
    case 'close': return `${NAME[c.id]}:${c.kind}`;
    default: return `${NAME[c.id]}:${c.t}`;
  }
}

function apply(w0: World, c: Choice, ctx: Ctx): World {
  const w = clone(w0);
  switch (c.t) {
    case 'accept':
      w.accepted += 1;
      w.s[c.id].phase = 'accepted';
      w.s[c.id].ord = w.accepted;
      break;
    case 'authorize': authorize(w, c.id, ctx); break;
    case 'pong':
      w.s[c.id].pongs -= 1;
      enqueue(w, c.id, { op: 'renew', why: 'pong', step: 0 }, ctx);
      break;
    case 'close': closeEvent(w, c.id, c.kind, ctx); break;
    case 'closeEvt': closeEvent(w, c.id, null, ctx); break;
    case 'evict': evict(w, c.id, ctx); break;
    case 'redis':
      if (c.fault !== 'none') { w.envBudget -= 1; w.env = true; }
      execHolder(w, c.id, c.fault, ctx);
      break;
    case 'db': execDb(w, c.id, ctx); break;
    case 'timeout':
      w.envBudget -= 1;
      w.env = true;
      afterFirstWrite(w, c.id, 'timeout', ctx);
      break;
    case 'env':
      w.envBudget -= 1;
      w.env = true;
      if (c.what === 'ttl') w.redis = { ...w.redis, lease: null, displaced: [] };
      else if (c.what === 'counter') w.redis.counter = null;
      else w.redis = { lease: null, displaced: [], counter: null };
      break;
  }
  return w;
}

// ----------------------------------------------------------------- suffix --

/** Run every pending step to completion in a fixed order: Redis healthy, no new events. */
function drain(w0: World, opts: ModelOptions, ctx: Ctx): World {
  let w = w0;
  for (let guard = 0; guard < 400; guard += 1) {
    const next = choices(w, opts, false);
    if (next.length === 0) return w;
    w = apply(w, next[0]!, ctx);
  }
  throw new Error('model drain did not terminate');
}

/** Healthy suffix: drain, then two pong rounds for every live socket. */
function heal(w0: World, opts: ModelOptions, ctx: Ctx): World {
  let w = drain(w0, opts, ctx);
  for (let round = 0; round < 2; round += 1) {
    for (const id of [0, 1] as SocketId[]) {
      if (live(w.s[id]) && isCurrent(w, id)) {
        w = clone(w);
        enqueue(w, id, { op: 'renew', why: 'pong', step: 0 }, ctx);
        w = drain(w, opts, ctx);
      }
    }
  }
  return w;
}

function liveIds(w: World): SocketId[] {
  return ([0, 1] as SocketId[]).filter((id) => live(w.s[id]));
}

function checkQuiescent(w: World, opts: ModelOptions, ctx: Ctx): void {
  const healed = heal(w, opts, ctx);
  const alive = liveIds(healed);
  if (opts.topology === 'two-process') {
    // I1 / I4: two healthy pong rounds converge to one live socket, the one
    // opened last, holding the lease; the other closed `superseded`.
    if (alive.length > 1) {
      flag(ctx, 'I4', `both sockets still live after two healthy pong rounds (lease ${JSON.stringify(healed.redis.lease)})`);
    } else if (alive.length === 1) {
      const winner = alive[0]!;
      if (leaseOwner(healed) !== winner) {
        flag(ctx, 'I1', `live ${NAME[winner]} does not hold the lease after two healthy pong rounds (lease ${JSON.stringify(healed.redis.lease)})`);
      }
      const loser = (1 - winner) as SocketId;
      if (live(w.s[loser]) && w.s[loser].ord > w.s[winner].ord) {
        flag(ctx, 'I1', `the newer ${NAME[loser]} was live and ${NAME[winner]} (older) survived convergence`);
      }
      if (live(w.s[loser]) && healed.s[loser].cause !== 'superseded') {
        flag(ctx, 'I1', `${NAME[loser]} was live and left by ${healed.s[loser].cause ?? 'nothing'}, not a superseded close`);
      }
    }
  }
  // I3 (repaired): once Redis is healthy, a live socket means online.
  if (alive.length > 0 && healed.dbStatus === 'offline') {
    flag(ctx, 'I3', `offline with live ${alive.map((i) => NAME[i]).join(',')} after healthy pongs`);
  }
  // I5: one process behaves as origin/main. The live socket holds the lease
  // and the device is online; with none left after a close, the device is
  // offline (unless a release could not reach Redis: the detector flips it).
  if (opts.topology === 'one-process') {
    if (alive.length === 1 && leaseOwner(healed) !== alive[0]) {
      flag(ctx, 'I5', `live ${NAME[alive[0]!]} does not hold the lease (lease ${JSON.stringify(healed.redis.lease)})`);
    }
    if (alive.length === 0 && healed.s.some((sock) => sock.phase === 'dead')
      && (healed.lastRemoval === 'close' || healed.lastRemoval === 'error')
      && !healed.releaseErr && healed.dbStatus === 'online') {
      flag(ctx, 'I5', `no live socket after a ${healed.lastRemoval}, device left online`);
    }
  }
}

function quiescent(w: World): boolean {
  return w.lockQ.every((q) => q.length === 0) && w.s.every((sock) => sock.q.length === 0 && sock.db.length === 0
    && sock.phase !== 'accepted' && sock.phase !== 'waiting' && sock.phase !== 'registering' && sock.phase !== 'onlining');
}

// ------------------------------------------------------------ exploration --

export function exploreModel(opts: ModelOptions): ModelResult {
  const maxStates = opts.maxStates ?? 3_000_000;
  const seen = new Set<string>();
  const violations: Violation[] = [];
  const seenViolation = new Set<string>();
  const byInvariant: Record<Invariant, number> = { I1: 0, I2: 0, I3: 0, I4: 0, I5: 0 };
  let transitions = 0;
  let quiescentCount = 0;
  let truncated = false;
  const start = initialWorld(opts);
  const stack: { w: World; trace: string[] }[] = [{ w: start, trace: [] }];
  seen.add(key(start));

  const record = (vs: Violation[]) => {
    for (const v of vs) {
      byInvariant[v.invariant] += 1;
      const id = `${v.invariant}|${v.detail}`;
      if (seenViolation.has(id)) continue;
      seenViolation.add(id);
      violations.push(v);
    }
  };

  while (stack.length > 0) {
    const { w, trace } = stack.pop()!;
    if (quiescent(w)) {
      quiescentCount += 1;
      const ctx: Ctx = { opts, violations: [], trace };
      checkQuiescent(w, opts, ctx);
      record(ctx.violations);
    }
    for (const c of choices(w, opts, true)) {
      const nextTrace = [...trace, describe(c)];
      const ctx: Ctx = { opts, violations: [], trace: nextTrace };
      const next = apply(w, c, ctx);
      transitions += 1;
      record(ctx.violations);
      const k = key(next);
      if (seen.has(k)) continue;
      if (seen.size >= maxStates) { truncated = true; continue; }
      seen.add(k);
      stack.push({ w: next, trace: nextTrace });
    }
  }
  return { states: seen.size, transitions, quiescent: quiescentCount, violations, byInvariant, truncated };
}

/** Replay one event sequence; every invariant is checked on the way and after a healthy suffix. */
export function replayModel(opts: ModelOptions, events: string[]): Violation[] {
  let w = initialWorld(opts);
  const violations: Violation[] = [];
  const trace: string[] = [];
  for (const event of events) {
    const options = choices(w, opts, true);
    const c = options.find((o) => describe(o) === event);
    if (!c) throw new Error(`event ${event} is not enabled after [${trace.join(', ')}]; enabled: ${options.map(describe).join(', ')}`);
    trace.push(event);
    w = apply(w, c, { opts, violations, trace: [...trace] });
  }
  const ctx: Ctx = { opts, violations, trace: [...trace] };
  checkQuiescent(drain(w, opts, ctx), opts, ctx);
  return violations;
}
