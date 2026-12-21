/**
 * Server-paced drain of one API process (#13656 W5c, #14262).
 *
 * Exists only with API slots configured (BREEZE_API_SLOTS): with one process
 * nothing creates it, and shutdown is main's.
 *
 * Drain. A deploy empties one process before it is replaced:
 *   1. `/health/serving` answers 503 `draining` at once, so the proxy takes the
 *      process out of rotation after two failed checks at 2 s
 *      (docker/render-caddy-api-slots.sh). Nothing closes for
 *      {@link PROXY_CONVERGENCE_MS}, so a closed agent does not redial into it.
 *   2. Then, each second, a batch of agent sockets gets the drain frame
 *      `{"type":"drain","reconnectWithinMs":10000}` and is closed with 1001.
 *      The agent spreads its redial over that window from the close
 *      (agent/internal/websocket/drain.go); an agent that predates the frame
 *      skips it and is closed in the same batch. Batches spread the sockets
 *      over the drain window and never exceed the safe rate: half of what the
 *      other processes' upgrade token buckets admit together, so their
 *      redials are not refused by those buckets (services/admission).
 *   3. Agents that hold a remote session on this process go last. Their
 *      sessions then follow the move rules (routes/agentMoveTeardown.ts).
 *   4. The process keeps serving everything it holds, never refuses an
 *      upgrade, and drains any socket that still arrives, until it stops.
 *
 * Shed. A rebalance onto a process that came back empty: the process stays in
 * rotation and closes `count` of the sockets it held when asked, once each,
 * paced the same way. The proxy's round robin spreads them over every process.
 *
 * Cancel. A drain, finished or not, or a shed, stops: nothing more closes
 * and `/health/serving` answers 200 again. A drained process simply holds few
 * agents until a shed elsewhere sends it some. Restarting it does the same.
 *
 * The last serving process. A drain is refused (`last_serving_process`) while
 * no other live API process serves, read from the live-instance registry,
 * where each process publishes its serving status on the registry refresh
 * (services/instanceRegistry.ts). The read and this process's own `draining`
 * are one Redis script, so two processes drained at the same moment cannot
 * both pass. A registry that cannot be read refuses the drain
 * (`serving_state_unknown`). `force` overrides both, for a deliberate full stop.
 *
 * Shutdown. With slots, SIGTERM closes every socket that is left at once, with
 * a window the other processes can absorb, before the database closes under
 * its handlers (index.ts shutdownRuntime).
 *
 * Each process drains only its own sockets. Redis is read once per drain
 * request (the claim above) and written once per cancel; the paced closes use
 * no Redis, no database and no lock. One timer, only while a drain, a shed or
 * a shutdown runs.
 */

/** The hint of a paced batch: each batch is at most a second of the safe rate. */
export const DRAIN_RECONNECT_WITHIN_MS = 10_000;
/** The largest hint the agent honours (drain.go maxDrainWithin). */
export const DRAIN_MAX_RECONNECT_WITHIN_MS = 600_000;
/**
 * Withdrawal before the first close: two failed proxy checks at 2 s plus a
 * check already in flight (the proxy's pool in docker/render-caddy-api-slots.sh).
 */
export const PROXY_CONVERGENCE_MS = 6_000;
export const DEFAULT_DRAIN_WINDOW_MS = 300_000;
export const MIN_DRAIN_WINDOW_MS = 0;
export const MAX_DRAIN_WINDOW_MS = 1_800_000;
/** Share of the other processes' upgrade rate a drain may use; the rest is for their own reconnects. */
export const SURVIVOR_ACCEPT_SHARE = 0.5;
export const DRAIN_TICK_MS = 1_000;
/** How often, after the shutdown close, a socket that still opened is closed. */
export const SHUTDOWN_SWEEP_MS = 250;
export const DRAIN_CLOSE_CODE = 1001;
export const DRAIN_CLOSE_REASON = 'api-drain';

/** One agent socket on this process, as routes/agentWs.ts gives it. */
export interface DrainableSocket {
  /** This socket generation (its connection token). */
  key: string;
  agentId: string;
  /** The agent has a remote session on this process: closed last. */
  holdsSessions: boolean;
  /**
   * Mark the socket drained (its close leaves the offline flip to the offline
   * detector), send the drain frame, close with 1001. `hinted` only when the
   * socket was OPEN and the write did not throw. `closed` false when the close
   * threw: the socket is then left as it was (not marked) and tried again.
   */
  drain(reconnectWithinMs: number): { hinted: boolean; closed: boolean };
}

/**
 * This process's entry in the live-instance registry (services/instanceRegistry.ts).
 * Every status it publishes carries {@link ApiProcessDrain.servingGeneration};
 * the registry never lets a lower generation overwrite a higher one.
 */
export interface ServingRegistry {
  /**
   * In one Redis script: the slots of the other live processes that serve,
   * and, when there is one or `force` is set, this process published as
   * draining at `generation`. Rejects when Redis cannot answer.
   */
  claimDrain(opts: { generation: number; force: boolean }): Promise<{ servingPeers: string[] }>;
  /** Publish this process's current status now. Rejects when Redis cannot answer. */
  publish(): Promise<unknown>;
}

export interface ApiProcessDrainDeps {
  sockets(): DrainableSocket[];
  servingRegistry: ServingRegistry;
  /** The other configured API processes. */
  survivors: number;
  /** One process's agent upgrade rate at admission level 0 (BREEZE_ADMISSION_WS_RATE_PER_SEC). */
  wsRatePerSec: number;
  /** Remote-session stops this process still delivers (services/agentStopDelivery.ts). */
  pendingTeardown(): number;
  random?: () => number;
  onClosed?(mode: DrainMode, outcome: DrainCloseOutcome): void;
  onStateChange?(state: DrainState): void;
}

export type DrainMode = 'drain' | 'shed' | 'shutdown';
/** `hinted`: frame written, then closed. `unhinted`: closed without a frame. `failed`: the close threw. */
export type DrainCloseOutcome = 'hinted' | 'unhinted' | 'failed';
export type DrainState = 'idle' | 'withdrawing' | 'draining' | 'drained' | 'shedding' | 'shutdown';

export interface DrainStatus {
  state: DrainState;
  /** `/health/serving` is withdrawn. */
  draining: boolean;
  /** Agent sockets this process holds now. */
  sockets: number;
  closed: number;
  hinted: number;
  /** Closes that threw; those sockets stay and are tried again. */
  closeFailures: number;
  /** Ticks that threw (logged); the next tick runs as usual. */
  tickFailures: number;
  pendingTeardown: number;
  /** Drain: past the proxy withdrawal, no socket left and no remote-session stop pending. */
  done: boolean;
  windowMs: number | null;
  startedAt: string | null;
  /** When the paced closes are expected to end (window, or longer if the safe rate binds). */
  expectedDoneBy: string | null;
  safeRatePerSec: number;
  /**
   * The last shed, kept after it ends. `remaining` above 0 once it has ended
   * means sockets it was to close went away by themselves first.
   */
  shed: { requested: number; closed: number; remaining: number } | null;
}

export type DrainRefusalCode = 'no_other_process' | 'last_serving_process' | 'serving_state_unknown' | 'draining' | 'shutting_down';

export class DrainRefusedError extends Error {
  constructor(readonly code: DrainRefusalCode, message: string) {
    super(message);
    this.name = 'DrainRefusedError';
  }
}

function shuffle<T>(items: T[], random: () => number): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}

export function clampDrainWindowMs(value: number): number {
  return Math.min(MAX_DRAIN_WINDOW_MS, Math.max(MIN_DRAIN_WINDOW_MS, Math.floor(value)));
}

export class ApiProcessDrain {
  private state: DrainState = 'idle';
  private timer: NodeJS.Timeout | null = null;
  private startedAt: number | null = null;
  private closingStartsAt = 0;
  private deadline = 0;
  private windowMs: number | null = null;
  private allowance = 0;
  /** Closes owed by the even spread over the window, fractional; see tick(). */
  private due = 0;
  private lastTickAt = 0;
  private closed = 0;
  private hinted = 0;
  private closeFailures = 0;
  private tickFailures = 0;
  private shedKeys: Set<string> | null = null;
  private shed: { requested: number; closed: number } | null = null;
  /** Raised by every drain claim and every cancel; see {@link servingGeneration}. */
  private generation = 0;
  /** Drain and cancel requests run one at a time, in the order they came. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly random: () => number;

  constructor(private readonly deps: ApiProcessDrainDeps) {
    this.random = deps.random ?? Math.random;
  }

  /**
   * Orders this process's serving statuses in the registry: raised before a
   * drain claim and by a cancel, so a refresh read before either can never
   * overwrite what they published.
   */
  servingGeneration(): number {
    return this.generation;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Whether `/health/serving` is withdrawn. */
  isDraining(): boolean {
    return this.state === 'withdrawing' || this.state === 'draining' || this.state === 'drained';
  }

  /** Sockets per second this process may close, given who takes them. */
  private safeRate(takers: number): number {
    return SURVIVOR_ACCEPT_SHARE * takers * this.deps.wsRatePerSec;
  }

  private drainRate(): number {
    return this.safeRate(this.deps.survivors);
  }

  /**
   * `servingPeers`: the other processes that serve, as the claim read them;
   * `null` when a forced drain went ahead without an answer from the registry.
   */
  startDrain(opts: { windowMs: number; force?: boolean }): Promise<{ started: boolean; status: DrainStatus; servingPeers?: string[] | null }> {
    return this.serial(async () => {
      const force = opts.force === true;
      this.refuseDrainLocally();
      if (this.isDraining()) return { started: false, status: this.status() };
      // The claim writes `draining` at a generation above every status
      // published so far. This process keeps publishing the old one until the
      // claim answers, so a refresh read meanwhile lands below it and cannot
      // undo it. Then it moves to the claim's generation whatever happened: a
      // claim whose answer was lost may still have written, and the next
      // publish (serving, if refused) must win over that.
      const generation = this.generation + 1;
      let servingPeers: string[] | null;
      try {
        ({ servingPeers } = await this.deps.servingRegistry.claimDrain({ generation, force }));
      } catch (err) {
        console.warn('[apiDrain] the live-instance registry could not be read:', err instanceof Error ? err.message : err);
        if (!force) {
          throw new DrainRefusedError('serving_state_unknown', 'the live-instance registry cannot say whether another API process serves; nothing changed (force drains anyway)');
        }
        servingPeers = null;
      } finally {
        this.generation = generation;
      }
      if (servingPeers !== null && servingPeers.length === 0 && !force) {
        throw new DrainRefusedError('last_serving_process', 'no other live API process serves: this one is the last; nothing changed (force drains anyway)');
      }
      // A shutdown may have begun while the registry answered.
      this.refuseDrainLocally();
      this.beginDrain(opts.windowMs);
      return { started: true, status: this.status(), servingPeers };
    });
  }

  private refuseDrainLocally(): void {
    if (this.state === 'shutdown') throw new DrainRefusedError('shutting_down', 'the process is shutting down');
    if (this.deps.survivors < 1 || this.drainRate() <= 0) {
      throw new DrainRefusedError('no_other_process', 'no other API process is configured to take the agents');
    }
  }

  /**
   * Stop a drain (finished or not) or a shed: nothing more closes, and
   * `/health/serving` answers 200 again at once. `cancelled` is false when
   * nothing ran. The registry hears it now if Redis answers, else on the next
   * refresh; serving does not wait for it.
   */
  cancel(): Promise<{ cancelled: boolean; from: DrainState; status: DrainStatus }> {
    return this.serial(async () => {
      const from = this.state;
      if (from === 'shutdown') throw new DrainRefusedError('shutting_down', 'the process is shutting down');
      if (from === 'idle') return { cancelled: false, from, status: this.status() };
      this.stop();
      this.shedKeys = null;
      this.generation += 1;
      this.setState('idle');
      void this.deps.servingRegistry.publish().catch((err: unknown) => {
        console.warn('[apiDrain] publishing the cancel to the live-instance registry failed; the next refresh publishes it:', err instanceof Error ? err.message : err);
      });
      return { cancelled: true, from, status: this.status() };
    });
  }

  private beginDrain(windowMs: number): void {
    const now = Date.now();
    this.shedKeys = null;
    this.shed = null;
    this.windowMs = clampDrainWindowMs(windowMs);
    this.startedAt = now;
    this.closingStartsAt = now + PROXY_CONVERGENCE_MS;
    this.deadline = this.closingStartsAt + this.windowMs;
    // The first batch goes at once; later ones as the rate refills.
    this.allowance = 1;
    this.lastTickAt = this.closingStartsAt;
    this.resetCounts();
    this.setState('withdrawing');
    this.ensureTimer(DRAIN_TICK_MS);
  }

  startShed(opts: { count: number; windowMs: number }): { started: boolean; status: DrainStatus } {
    if (this.state === 'shutdown') throw new DrainRefusedError('shutting_down', 'the process is shutting down');
    if (this.isDraining()) throw new DrainRefusedError('draining', 'the process is draining');
    if (this.state === 'shedding') return { started: false, status: this.status() };
    const sockets = this.deps.sockets();
    const count = Math.max(0, Math.min(Math.floor(opts.count), sockets.length));
    // Nothing to shed changes nothing, the last shed's report included.
    if (count === 0) return { started: false, status: this.status() };
    const now = Date.now();
    this.shedKeys = new Set(sockets.map((s) => s.key));
    this.shed = { requested: count, closed: 0 };
    this.windowMs = clampDrainWindowMs(opts.windowMs);
    this.startedAt = now;
    this.closingStartsAt = now;
    this.deadline = now + this.windowMs;
    // The first batch goes at once; later ones as the rate refills.
    this.allowance = 1;
    this.lastTickAt = now;
    this.resetCounts();
    this.setState('shedding');
    this.ensureTimer(DRAIN_TICK_MS);
    return { started: true, status: this.status() };
  }

  /**
   * SIGTERM with slots: close every socket left at once, with a window the
   * other processes can absorb at the safe rate, then keep closing any socket
   * that still opens until {@link stop}. Returns how many it closed now.
   */
  closeAllForShutdown(): number {
    this.shedKeys = null;
    this.setState('shutdown');
    const sockets = this.deps.sockets();
    const rate = this.drainRate();
    const spreadMs = rate > 0 ? Math.ceil((sockets.length / rate) * 1000) : DRAIN_MAX_RECONNECT_WITHIN_MS;
    const within = Math.min(DRAIN_MAX_RECONNECT_WITHIN_MS, Math.max(DRAIN_RECONNECT_WITHIN_MS, spreadMs));
    for (const socket of sockets) this.close(socket, within, 'shutdown');
    this.ensureTimer(SHUTDOWN_SWEEP_MS, true);
    return sockets.length;
  }

  /** Resolves once no socket is left, or at `deadlineAt` (epoch ms), whichever is first. */
  async waitUntilEmpty(deadlineAt: number): Promise<void> {
    while (this.deps.sockets().length > 0 && Date.now() < deadlineAt) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.min(DRAIN_TICK_MS, Math.max(0, deadlineAt - Date.now())));
        t.unref?.();
      });
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private resetCounts(): void {
    this.due = 0;
    this.closed = 0;
    this.hinted = 0;
    this.closeFailures = 0;
    this.tickFailures = 0;
  }

  status(): DrainStatus {
    const sockets = this.deps.sockets().length;
    const pendingTeardown = this.deps.pendingTeardown();
    const rate = this.state === 'shedding' ? this.safeRate(this.deps.survivors + 1) : this.drainRate();
    let expectedDoneBy: string | null = null;
    if (this.startedAt !== null && (this.state === 'withdrawing' || this.state === 'draining' || this.state === 'shedding')) {
      const left = this.state === 'shedding' && this.shed ? this.shed.requested - this.shed.closed : sockets;
      const from = Math.max(Date.now(), this.closingStartsAt);
      const atRate = rate > 0 ? from + (left / rate) * 1000 : from;
      expectedDoneBy = new Date(Math.max(this.deadline, atRate)).toISOString();
    }
    return {
      state: this.state,
      draining: this.isDraining(),
      sockets,
      closed: this.closed,
      hinted: this.hinted,
      closeFailures: this.closeFailures,
      tickFailures: this.tickFailures,
      pendingTeardown,
      done: this.state === 'drained' && sockets === 0 && pendingTeardown === 0,
      windowMs: this.windowMs,
      startedAt: this.startedAt === null ? null : new Date(this.startedAt).toISOString(),
      expectedDoneBy,
      safeRatePerSec: rate,
      shed: this.shed ? { ...this.shed, remaining: this.shed.requested - this.shed.closed } : null,
    };
  }

  private setState(next: DrainState): void {
    if (this.state === next) return;
    this.state = next;
    this.deps.onStateChange?.(next);
  }

  private ensureTimer(intervalMs: number, replace = false): void {
    if (this.timer && !replace) return;
    this.stop();
    this.timer = setInterval(() => this.safeTick(), intervalMs);
    this.timer.unref?.();
  }

  /** True when the socket was closed. A failed close is counted and logged, and the socket stays a candidate. */
  private close(socket: DrainableSocket, within: number, mode: DrainMode): boolean {
    let result: { hinted: boolean; closed: boolean };
    try {
      result = socket.drain(within);
    } catch (err) {
      result = { hinted: false, closed: false };
      console.error(`[apiDrain] draining the socket of agent ${socket.agentId.slice(0, 12)} threw:`, err);
    }
    if (!result.closed) {
      this.closeFailures += 1;
      console.error(`[apiDrain] the socket of agent ${socket.agentId.slice(0, 12)} did not close (${mode}); it is tried again`);
      this.deps.onClosed?.(mode, 'failed');
      return false;
    }
    this.closed += 1;
    if (result.hinted) this.hinted += 1;
    this.deps.onClosed?.(mode, result.hinted ? 'hinted' : 'unhinted');
    return true;
  }

  /** A tick that throws is logged and counted; the timer keeps going, so the next tick retries. */
  private safeTick(): void {
    try {
      this.tick();
    } catch (err) {
      this.tickFailures += 1;
      console.error('[apiDrain] drain tick failed:', err);
    }
  }

  /** Pick up to `k` sockets: in random order, agents with remote sessions last. */
  private pick(candidates: DrainableSocket[], k: number): DrainableSocket[] {
    const plain = shuffle(candidates.filter((s) => !s.holdsSessions), this.random);
    const withSessions = shuffle(candidates.filter((s) => s.holdsSessions), this.random);
    return [...plain, ...withSessions].slice(0, k);
  }

  private tick(): void {
    const now = Date.now();
    if (this.state === 'shutdown') {
      for (const socket of this.deps.sockets()) this.close(socket, DRAIN_RECONNECT_WITHIN_MS, 'shutdown');
      return;
    }
    if (this.state === 'idle') {
      this.stop();
      return;
    }
    if (now < this.closingStartsAt) return;
    if (this.state === 'withdrawing') this.setState('draining');

    const shedding = this.state === 'shedding';
    const rate = shedding ? this.safeRate(this.deps.survivors + 1) : this.drainRate();
    // Fractional rates carry over between ticks; at most one second is banked.
    this.allowance = Math.min(Math.max(1, rate), this.allowance + ((now - this.lastTickAt) / 1000) * rate);
    this.lastTickAt = now;

    const keys = this.shedKeys;
    const candidates = keys ? this.deps.sockets().filter((s) => keys.has(s.key)) : this.deps.sockets();
    const shedLeft = this.shed ? this.shed.requested - this.shed.closed : 0;
    const excess = shedding ? Math.min(shedLeft, candidates.length) : candidates.length;
    if (excess === 0) {
      if (shedding) this.finishShed();
      else this.setState('drained');
      return;
    }
    if (this.state === 'drained') this.setState('draining');
    // An even share of what is left for this tick and every later one before
    // the deadline, carried over in fractions so a few sockets spread over the
    // whole window; capped by the safe rate.
    const ticksLeft = Math.max(1, Math.ceil((this.deadline - now) / DRAIN_TICK_MS) + 1);
    this.due = Math.min(excess, this.due + excess / ticksLeft);
    const k = Math.min(excess, Math.floor(this.due + 1e-9), Math.floor(this.allowance));
    if (k <= 0) return;
    this.allowance -= k;
    this.due -= k;
    for (const socket of this.pick(candidates, k)) {
      if (!this.close(socket, DRAIN_RECONNECT_WITHIN_MS, shedding ? 'shed' : 'drain')) continue;
      // Once each: a shed socket that comes back is a new generation, not in the snapshot.
      keys?.delete(socket.key);
      if (this.shed && shedding) this.shed.closed += 1;
    }
    if (shedding && this.shed && this.shed.closed >= this.shed.requested) this.finishShed();
    else if (!shedding && this.deps.sockets().length === 0) this.setState('drained');
  }

  private finishShed(): void {
    this.shedKeys = null;
    this.setState('idle');
    this.stop();
  }
}

// ---------------------------------------------------------------------------
// Process singleton: created by index.ts only with API slots configured.
// ---------------------------------------------------------------------------

let runtime: ApiProcessDrain | null = null;

export function installApiProcessDrain(deps: ApiProcessDrainDeps): ApiProcessDrain {
  runtime?.stop();
  runtime = new ApiProcessDrain(deps);
  return runtime;
}

/** This process's drain, or null with no API slots configured. */
export function getApiProcessDrain(): ApiProcessDrain | null {
  return runtime;
}

/**
 * SIGTERM (index.ts shutdownRuntime), first thing: a drain that is running
 * finishes, for up to `waitMs`, then every socket left is closed at once.
 * Returns how many that closed, or null with no API slots configured (no
 * drain installed), where shutdown is main's.
 */
export async function closeAgentSocketsForShutdown(waitMs: number): Promise<number | null> {
  const drain = runtime;
  if (!drain) return null;
  if (drain.isDraining()) {
    console.log('[shutdown] waiting for the operator drain to finish');
    await drain.waitUntilEmpty(Date.now() + waitMs);
  }
  return drain.closeAllForShutdown();
}

/** TEST ONLY. */
export function __resetApiProcessDrainForTests(): void {
  runtime?.stop();
  runtime = null;
}
