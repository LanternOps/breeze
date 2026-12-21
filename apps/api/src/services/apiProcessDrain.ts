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
 *      over the drain window and never exceed the configured safe rate: half of what the
 *      other processes' upgrade token buckets admit together at level 0, so
 *      their redials are not refused by those buckets (services/admission).
 *      This is the ceiling; the live rate is in "Paced on the takers" below.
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
 * Paced on the takers (#14773). The safe rate above assumes the processes
 * that take the agents admit at their level-0 rate; under load they admit far
 * less. So a drain or a shed also holds its closes while any taker reports an
 * admission level above 0, while a taker's level is unknown, while none
 * serves, and while the registry cannot be read; it resumes only after the
 * takers have read clear for a full redial window, and it closes at the rate
 * of the takers that are live, never above the configured one. The held time
 * is bounded; at the bound the operation stops, nothing is forced, and a
 * drain returns the process to serving (as cancel does): staying withdrawn
 * would keep its agents' requests on the overloaded takers. The rule is
 * services/apiProcessDrainPacing.ts. Before the claim, a drain is also refused
 * while a survivor already reports a level above 0 or has no level record
 * (`survivors_overloaded`, `survivor_load_unknown`): the withdrawal moves this
 * process's plain HTTP to them at once, before any hold can act. `ignoreLoad`
 * overrides that refusal, and a taker with no level record (an older build,
 * or a record that lapsed) is then paced at the configured rate instead of
 * held on; a level known to be above 0 still holds. `force` (a deliberate
 * full stop) overrides the refusals and the holds, and paces at the
 * configured rate as before. Only a process in admission `enforce` mode
 * publishes a level above 0: in `observe` and `off` it refuses nothing, so
 * it publishes 0 (admissionRuntime.ts refusingLevel).
 *
 * Shutdown. With slots, SIGTERM freezes the drain (no cancel, no new drain or
 * shed, and the bound no longer returns the process to serving), lets a
 * running drain go on, paced, for up to the shutdown wait, then closes every
 * socket that is left at once, with a redial window sized for what the
 * weakest taker admits at its current level; with no view of the takers, or
 * none serving, the window of the configured slots, as before #14773), before the database closes under its handlers
 * (index.ts shutdownRuntime).
 *
 * Each process drains only its own sockets. Redis use: the pre-flight read of
 * the survivors (skipped by `force` and `ignoreLoad`), the claim script (reads
 * and writes), one write per cancel or stop, one read of the takers per tick,
 * only while a drain or shed runs with takers configured, and the level
 * publishes from the admission listener. The closes themselves use no Redis,
 * no database and no lock. One timer, only
 * while a drain, a shed or a shutdown runs.
 */
import {
  DEFAULT_MAX_HOLD_MS,
  MAX_MAX_HOLD_MS,
  MIN_MAX_HOLD_MS,
  TakerPacer,
  holdReasonOf,
  shutdownHintRate,
  summarizePeers,
  takerRate,
  type HoldReason,
  type PeerLoad,
  type PacerVerdict,
  type Taker,
  type TakerSummary,
} from './apiProcessDrainPacing';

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

/** What the pacing reads (services/instanceRegistry.ts readPeerLoads, and this process's admission level). */
export interface TakerSource {
  read(): Promise<PeerLoad[]>;
  /** This process's admission level, for a shed (it takes a share itself); `null` when unknown. */
  ownLevel(): number | null;
}

export interface ApiProcessDrainDeps {
  sockets(): DrainableSocket[];
  servingRegistry: ServingRegistry;
  /**
   * The takers' state. Always given in production (routes/apiProcessDrain.ts);
   * without it the closes are paced at the configured rate only, as before
   * #14773 (unit tests of the close mechanics).
   */
  takers?: TakerSource;
  /** The other configured API processes. */
  survivors: number;
  /** One process's agent upgrade rate at admission level 0 (BREEZE_ADMISSION_WS_RATE_PER_SEC). */
  wsRatePerSec: number;
  /** Remote-session stops this process still delivers (services/agentStopDelivery.ts). */
  pendingTeardown(): number;
  random?: () => number;
  onClosed?(mode: DrainMode, outcome: DrainCloseOutcome): void;
  onStateChange?(state: DrainState): void;
  /** The closes are now held for `reason`, or (null) no longer held. */
  onHold?(mode: 'drain' | 'shed', reason: HoldReason | null): void;
  /** Seconds held since the last report. */
  onHeld?(mode: 'drain' | 'shed', seconds: number): void;
  /** A drain or shed stopped at its hold bound. */
  onHoldLimit?(mode: 'drain' | 'shed'): void;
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
  /** The pacing on the takers while a drain or shed runs with it; null otherwise (force, idle, a finished drain). */
  hold: {
    held: boolean;
    reason: HoldReason | null;
    heldMs: number;
    maxHoldMs: number;
    /** The takers as last read; null when no current read. */
    takers: Taker[] | null;
  } | null;
  /** The last drain or shed that stopped at its hold bound; cleared when the next one starts. */
  lastStop: DrainStop | null;
  /**
   * The last shed, kept after it ends. `remaining` above 0 once it has ended
   * means sockets it was to close went away by themselves first.
   */
  shed: { requested: number; closed: number; remaining: number } | null;
}

export interface DrainStop {
  reason: 'hold_limit';
  /** `continuous`: one unbroken hold reached its limit; `cumulative`: all holds together reached maxHoldMs. */
  limit: 'continuous' | 'cumulative';
  /** Why the closes were held when it stopped. */
  holdReason: HoldReason;
  mode: 'drain' | 'shed';
  /** When the stopped operation started (it names the operation). */
  startedAt: string;
  at: string;
  closed: number;
  /** Sockets it still had to close; nothing closed them. */
  remaining: number;
  heldMs: number;
}

export type DrainRefusalCode =
  | 'no_other_process' | 'last_serving_process' | 'serving_state_unknown' | 'draining' | 'shutting_down'
  | 'survivors_overloaded' | 'survivor_load_unknown';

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

export function clampMaxHoldMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_HOLD_MS;
  return Math.min(MAX_MAX_HOLD_MS, Math.max(MIN_MAX_HOLD_MS, Math.floor(value)));
}

/** How long the shutdown waits for a fresh read of the takers before it sizes the redial hint without one. */
export const SHUTDOWN_TAKERS_READ_TIMEOUT_MS = 2_000;

const describeTakers = (takers: Taker[] | null | undefined): string =>
  takers && takers.length > 0 ? takers.map((t) => `${t.slot} level ${t.level ?? 'unknown'}`).join(', ') : 'none';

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
  /** The pacing of the running drain or shed; null without one, or when it is not paced on the takers. */
  private pacer: TakerPacer | null = null;
  private maxHoldMs = DEFAULT_MAX_HOLD_MS;
  private holdReason: HoldReason | null = null;
  private lastVerdict: PacerVerdict | null = null;
  private lastStop: DrainStop | null = null;
  /** Raised by every start, stop and cancel; a takers read of an older operation is dropped. */
  private op = 0;
  /** The operation whose takers read is in flight. */
  private readInFlight: number | null = null;
  private readFailing = false;
  /** The drain has reached `drained` once: late sockets close at the configured rate, never held. */
  private reachedDrained = false;
  /** SIGTERM: no cancel, no new drain or shed; the bound no longer returns the process to serving. */
  private frozen = false;
  /** A drain stopped at its bound during the shutdown wait: nothing more closes until the shutdown close. */
  private closingStopped = false;
  private shutdownSummary: TakerSummary | null = null;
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
  startDrain(opts: { windowMs: number; force?: boolean; ignoreLoad?: boolean; maxHoldMs?: number }): Promise<{ started: boolean; status: DrainStatus; servingPeers?: string[] | null }> {
    return this.serial(async () => {
      const force = opts.force === true;
      this.refuseDrainLocally();
      if (this.isDraining()) return { started: false, status: this.status() };
      const preflight = force || opts.ignoreLoad === true ? null : await this.preflight();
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
      this.beginDrain(opts.windowMs, { paced: !force, ignoreUnknownLoad: opts.ignoreLoad === true, maxHoldMs: opts.maxHoldMs, preflight });
      return { started: true, status: this.status(), servingPeers };
    });
  }

  /**
   * Before the claim: refuse while a survivor already sheds or its level is
   * unknown. The read it made is the drain's first reading of its takers.
   * With no serving survivor it refuses nothing: the claim says that.
   */
  private async preflight(): Promise<{ at: number; summary: TakerSummary } | null> {
    if (!this.deps.takers) return null;
    let peers: PeerLoad[];
    const sentAt = Date.now();
    try {
      peers = await this.deps.takers.read();
    } catch (err) {
      console.warn('[apiDrain] the other processes\' load could not be read:', err instanceof Error ? err.message : err);
      throw new DrainRefusedError('serving_state_unknown', 'the live-instance registry cannot say how loaded the other API processes are; nothing changed (force drains anyway)');
    }
    const summary = summarizePeers(peers);
    const reason = summary.takers.length > 0 ? holdReasonOf(summary) : null;
    if (reason === 'taker_load_unknown') {
      throw new DrainRefusedError('survivor_load_unknown', `an API process that would take the agents publishes no admission level (${describeTakers(summary.takers)}); nothing changed (--ignore-load drains anyway)`);
    }
    if (reason === 'takers_overloaded') {
      throw new DrainRefusedError('survivors_overloaded', `the API processes that would take the agents already shed load (${describeTakers(summary.takers)}); nothing changed. Wait for them to settle, add capacity, or --ignore-load`);
    }
    return { at: sentAt, summary };
  }

  private refuseDrainLocally(): void {
    if (this.state === 'shutdown' || this.frozen) throw new DrainRefusedError('shutting_down', 'the process is shutting down');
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
      if (from === 'shutdown' || this.frozen) throw new DrainRefusedError('shutting_down', 'the process is shutting down');
      if (from === 'idle') return { cancelled: false, from, status: this.status() };
      this.stop();
      this.shedKeys = null;
      this.endPacing();
      this.returnToServing('cancel');
      return { cancelled: true, from, status: this.status() };
    });
  }

  /** `/health/serving` answers 200 again at once; the registry hears it now if Redis answers. */
  private returnToServing(what: string): void {
    this.generation += 1;
    this.setState('idle');
    void this.deps.servingRegistry.publish().catch((err: unknown) => {
      console.warn(`[apiDrain] publishing the ${what} to the live-instance registry failed; the next refresh publishes it:`, err instanceof Error ? err.message : err);
    });
  }

  private beginDrain(windowMs: number, opts: { paced: boolean; ignoreUnknownLoad: boolean; maxHoldMs?: number; preflight: { at: number; summary: TakerSummary } | null }): void {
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
    this.reachedDrained = false;
    this.beginPacing(opts.paced, opts.maxHoldMs, this.closingStartsAt, opts.ignoreUnknownLoad);
    if (opts.preflight) this.pacer?.noteRead(opts.preflight.at, opts.preflight.summary);
    this.setState('withdrawing');
    this.ensureTimer(DRAIN_TICK_MS);
    this.readTakers();
  }

  /** A new operation: a fresh pacer (or none), and no report of an earlier stop. */
  private beginPacing(paced: boolean, maxHoldMs: number | undefined, from: number, ignoreUnknownLoad = false): void {
    this.op += 1;
    this.lastStop = null;
    this.closingStopped = false;
    this.readFailing = false;
    this.maxHoldMs = clampMaxHoldMs(maxHoldMs);
    this.pacer = paced && this.deps.takers ? new TakerPacer({ maxHoldMs: this.maxHoldMs, ignoreUnknownLoad }, from) : null;
    this.lastVerdict = null;
    this.noteHoldReason(null, null, true);
  }

  /** The operation ends: no more pacing, and a read still in flight is dropped. */
  private endPacing(): void {
    this.op += 1;
    this.pacer = null;
    this.lastVerdict = null;
    this.noteHoldReason(null, null, true);
  }

  private modeNow(): 'drain' | 'shed' {
    return this.state === 'shedding' ? 'shed' : 'drain';
  }

  /** `quiet`: the operation started or ended; no hold to log, only the metric to clear. */
  private noteHoldReason(reason: HoldReason | null, takers?: Taker[] | null, quiet = false): void {
    if (reason === this.holdReason) return;
    const mode = this.modeNow();
    if (!quiet && reason === null) console.log(`[apiDrain] ${mode}: the takers read clear; closes resume`);
    else if (!quiet) console.warn(`[apiDrain] ${mode}: holding closes (${reason}; takers: ${describeTakers(takers)})`);
    this.holdReason = reason;
    this.deps.onHold?.(mode, reason);
  }

  /** Read the takers once, unless a read of this operation is in flight. A failure holds (the pacer sees no read). */
  private readTakers(): void {
    const takers = this.deps.takers;
    if (!this.pacer || !takers || this.readInFlight === this.op) return;
    const op = this.op;
    const shedding = this.state === 'shedding';
    this.readInFlight = op;
    // A read counts from when it was sent: a slow answer is no fresher than
    // the moment Redis may have looked, so it ages out of the view sooner.
    const sentAt = Date.now();
    const failed = (err: unknown) => {
      if (op !== this.op || !this.pacer) return;
      if (!this.readFailing) console.warn('[apiDrain] reading the other processes\' load failed; closes hold until it can be read:', err instanceof Error ? err.message : err);
      this.readFailing = true;
      this.pacer.noteRead(sentAt, null);
    };
    takers.read().then(
      (peers) => {
        if (op !== this.op || !this.pacer) return;
        // Summarising (and, for a shed, reading this process's own level)
        // can throw too: that is a failed read, so the closes hold.
        let summary: TakerSummary;
        try {
          const all = shedding
            ? [...peers, { instanceId: '(this process)', slot: '(this process)', status: 'ok', level: takers.ownLevel() }]
            : peers;
          summary = summarizePeers(all);
        } catch (err) {
          failed(err);
          return;
        }
        if (this.readFailing) console.warn('[apiDrain] the other processes\' load can be read again');
        this.readFailing = false;
        this.pacer.noteRead(sentAt, summary);
      },
      failed,
    ).catch((err: unknown) => {
      console.error('[apiDrain] handling the other processes\' load failed:', err instanceof Error ? err.message : err);
    }).finally(() => {
      if (this.readInFlight === op) this.readInFlight = null;
    });
  }

  startShed(opts: { count: number; windowMs: number; maxHoldMs?: number }): { started: boolean; status: DrainStatus } {
    if (this.state === 'shutdown' || this.frozen) throw new DrainRefusedError('shutting_down', 'the process is shutting down');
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
    this.beginPacing(true, opts.maxHoldMs, now);
    this.ensureTimer(DRAIN_TICK_MS);
    this.readTakers();
    return { started: true, status: this.status() };
  }

  /**
   * SIGTERM with slots: close every socket left at once, with a window the
   * other processes can absorb at the safe rate, then keep closing any socket
   * that still opens until {@link stop}. Returns how many it closed now.
   */
  closeAllForShutdown(): number {
    this.frozen = true;
    this.shedKeys = null;
    this.endPacing();
    this.setState('shutdown');
    const sockets = this.deps.sockets();
    // With serving takers read (refreshTakersForShutdown), what the weakest of
    // them admits now. With no view, no serving taker, or no takers dependency,
    // the configured slots' rate, as before #14773: the longest window is only
    // for takers known to be loaded.
    const hintRate = this.deps.takers ? shutdownHintRate(this.shutdownSummary, this.deps.wsRatePerSec) : null;
    const rate = hintRate === null ? this.drainRate() : Math.min(this.drainRate(), hintRate);
    const spreadMs = rate > 0 ? Math.ceil((sockets.length / rate) * 1000) : DRAIN_MAX_RECONNECT_WITHIN_MS;
    const within = Math.min(DRAIN_MAX_RECONNECT_WITHIN_MS, Math.max(DRAIN_RECONNECT_WITHIN_MS, spreadMs));
    if (sockets.length > 0 && spreadMs > DRAIN_MAX_RECONNECT_WITHIN_MS) {
      console.warn(
        `[apiDrain] shutdown: ${sockets.length} agent socket(s) left, more than the other processes admit in ${DRAIN_MAX_RECONNECT_WITHIN_MS / 1000} s `
        + `(takers: ${describeTakers(this.shutdownSummary?.takers)}); closing them with the longest redial window. The agents they refuse back off and retry`,
      );
    }
    for (const socket of sockets) this.close(socket, within, 'shutdown');
    this.ensureTimer(SHUTDOWN_SWEEP_MS, true);
    return sockets.length;
  }

  /** SIGTERM, first thing: no cancel, no new drain or shed; a drain that reaches its bound now stays withdrawn. */
  freezeForShutdown(): void {
    this.frozen = true;
  }

  /**
   * SIGTERM, before the shutdown close: read the takers once, bounded by
   * {@link SHUTDOWN_TAKERS_READ_TIMEOUT_MS}. A failed or late read leaves no
   * view, and the close then gives the configured slots' redial window.
   */
  async refreshTakersForShutdown(timeoutMs = SHUTDOWN_TAKERS_READ_TIMEOUT_MS): Promise<void> {
    this.shutdownSummary = null;
    const takers = this.deps.takers;
    if (!takers) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      const peers = await Promise.race([
        takers.read(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (peers) this.shutdownSummary = summarizePeers(peers);
      else console.warn(`[apiDrain] shutdown: the other processes' load was not read within ${timeoutMs} ms; the redial window is the configured slots'`);
    } catch (err) {
      console.warn('[apiDrain] shutdown: the other processes\' load could not be read; the redial window is the configured slots\':', err instanceof Error ? err.message : err);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Resolves once no socket is left, at `deadlineAt` (epoch ms), or once the
   * drain no longer closes (cancelled, or stopped at its hold bound), whichever is first.
   */
  async waitUntilEmpty(deadlineAt: number): Promise<void> {
    while (this.deps.sockets().length > 0 && Date.now() < deadlineAt && this.isDraining() && !this.closingStopped) {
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
    const rate = this.currentRate(this.state === 'shedding');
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
      hold: this.pacer && this.lastVerdict
        ? {
          held: this.lastVerdict.hold,
          reason: this.lastVerdict.reason,
          heldMs: this.lastVerdict.heldMs,
          maxHoldMs: this.maxHoldMs,
          takers: this.lastVerdict.summary?.takers ?? null,
        }
        : this.pacer
          ? { held: true, reason: 'resume_dwell', heldMs: 0, maxHoldMs: this.maxHoldMs, takers: null }
          : null,
      lastStop: this.lastStop,
      shed: this.shed ? { ...this.shed, remaining: this.shed.requested - this.shed.closed } : null,
    };
  }

  /** The close rate now: the configured one, or, while paced on a current read of the takers, theirs. */
  private currentRate(shedding: boolean): number {
    const configured = shedding ? this.safeRate(this.deps.survivors + 1) : this.drainRate();
    const summary = this.pacer?.currentSummary(Date.now());
    return summary ? takerRate(summary, this.deps.wsRatePerSec, configured) : configured;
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
    // One read of the takers a tick; its answer is used from the next tick on.
    this.readTakers();
    if (now < this.closingStartsAt) return;
    if (this.state === 'withdrawing') this.setState('draining');
    // Stopped at the bound during the shutdown wait: the shutdown close takes the rest.
    if (this.closingStopped) return;

    const shedding = this.state === 'shedding';
    const keys = this.shedKeys;
    const candidates = keys ? this.deps.sockets().filter((s) => keys.has(s.key)) : this.deps.sockets();
    const shedLeft = this.shed ? this.shed.requested - this.shed.closed : 0;
    const excess = shedding ? Math.min(shedLeft, candidates.length) : candidates.length;
    if (excess === 0) {
      if (shedding) this.finishShed();
      else {
        this.setState('drained');
        // A finished drain is never held, so it never stops at a bound by
        // itself: a late socket closes at the configured rate.
        if (!this.reachedDrained) this.endPacing();
        this.reachedDrained = true;
      }
      return;
    }
    if (this.state === 'drained') this.setState('draining');

    if (this.pacer) {
      const verdict = this.pacer.step(now);
      this.lastVerdict = verdict;
      this.noteHoldReason(verdict.reason, verdict.summary?.takers);
      if (verdict.hold) {
        // Nothing closes and nothing accrues; the window moves with the hold.
        const held = Math.max(0, now - this.lastTickAt);
        this.deadline += held;
        this.lastTickAt = now;
        if (held > 0) this.deps.onHeld?.(shedding ? 'shed' : 'drain', held / 1000);
        if (verdict.limit) this.stopAtHoldLimit(verdict, shedding, excess);
        return;
      }
    }
    const rate = this.currentRate(shedding);
    // Fractional rates carry over between ticks; at most one second is banked.
    this.allowance = Math.min(Math.max(1, rate), this.allowance + ((now - this.lastTickAt) / 1000) * rate);
    this.lastTickAt = now;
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
    this.endPacing();
    this.setState('idle');
    this.stop();
  }

  /**
   * The held time reached its bound: stop, and say so. Nothing more closes and
   * nothing is forced. A drain returns the process to serving, as cancel does
   * (withdrawn, all of its agents' requests stay on the takers that cannot
   * take more), except during the shutdown wait, where it stays withdrawn and
   * the shutdown close takes the rest. Runs inside a tick: no request runs
   * between the decision and the change.
   */
  private stopAtHoldLimit(verdict: PacerVerdict, shedding: boolean, remaining: number): void {
    const mode = shedding ? 'shed' : 'drain';
    this.lastStop = {
      reason: 'hold_limit',
      limit: verdict.limit!,
      holdReason: verdict.reason ?? 'registry_unreadable',
      mode,
      startedAt: new Date(this.startedAt ?? Date.now()).toISOString(),
      at: new Date().toISOString(),
      closed: shedding && this.shed ? this.shed.closed : this.closed,
      remaining,
      heldMs: verdict.heldMs,
    };
    console.error(
      `[apiDrain] ${mode} stopped: closes were held ${Math.round(verdict.heldMs / 1000)} s (${verdict.limit} limit; ${verdict.reason}; `
      + `takers: ${describeTakers(verdict.summary?.takers)}); ${remaining} socket(s) not closed. `
      + (shedding ? 'The shed ended short.' : this.frozen ? 'The shutdown closes the rest.' : 'This process serves again.'),
    );
    this.deps.onHoldLimit?.(mode);
    if (shedding) {
      this.finishShed();
      return;
    }
    if (this.frozen) {
      this.endPacing();
      this.closingStopped = true;
      return;
    }
    this.stop();
    this.endPacing();
    this.returnToServing('stop at the hold bound');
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
 * finishes, paced and held as usual, for up to `waitMs` (less when it stops at
 * its hold bound), then every socket left is closed at once with a redial
 * window sized for the takers' current state (one read, bounded at
 * {@link SHUTDOWN_TAKERS_READ_TIMEOUT_MS}).
 * Returns how many that closed, or null with no API slots configured (no
 * drain installed), where shutdown is main's.
 */
export async function closeAgentSocketsForShutdown(waitMs: number): Promise<number | null> {
  const drain = runtime;
  if (!drain) return null;
  drain.freezeForShutdown();
  const deadlineAt = Date.now() + waitMs;
  if (drain.isDraining()) {
    console.log('[shutdown] waiting for the operator drain to finish');
    await drain.waitUntilEmpty(deadlineAt);
  }
  await drain.refreshTakersForShutdown();
  return drain.closeAllForShutdown();
}

/** TEST ONLY. */
export function __resetApiProcessDrainForTests(): void {
  runtime?.stop();
  runtime = null;
}
