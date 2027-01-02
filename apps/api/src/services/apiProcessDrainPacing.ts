/**
 * Feedback pacing of the operator drain and shed (#14773): close agent sockets
 * only while the processes that take them (the "takers") can absorb them.
 * Pure: no timers, no I/O. services/apiProcessDrain.ts feeds it the live-
 * instance registry reads (services/instanceRegistry.ts readPeerLoads) and
 * asks it, once per tick, whether to hold.
 *
 * Why. The drain's safe rate assumes every survivor accepts upgrades at its
 * level-0 rate. A survivor at admission level 1 / 2 / 3 admits a half / a
 * fifth / a twentieth of that, and refuses the rest (the agents back off for
 * up to two minutes). In the perf lab at two processes the survivor sat at
 * level 1-3 for the whole drain, accepted ~2/s while the drain closed
 * 3.3-5/s, and the fleet piled up behind its refusals (#14773).
 *
 * The rule.
 *   - Hold while any taker reports level >= 1, while a taker has no load
 *     record (expired: it missed its refresh; not under `--ignore-load`,
 *     which paces such a taker at the configured rate), while no taker serves, and
 *     while the last read failed or is older than {@link TAKER_VIEW_MAX_AGE_MS}.
 *     Every doubt holds: the drain slows or stops, it never speeds up.
 *   - Resume only when reads have shown every taker at level 0 continuously
 *     for {@link RESUME_DWELL_MS}, measured between reads, never by the clock
 *     alone. A drain starts held, so its first close also waits for the dwell.
 *   - Held time is bounded: {@link CONTINUOUS_HOLD_LIMIT_MS} in one stretch,
 *     `maxHoldMs` in all. The caller stops the operation at the limit.
 *
 * Not a rate scale. A taker above level 0 is refusing work; scaling the close
 * rate by its bucket scale would still add redials to a process that sheds.
 */
import { ADMISSION_WS_LEVEL_SCALE } from './admission/admissionConfig';
import { WS_RETRY_AFTER_BOUNDS } from './admission/agentRouteClasses';

/** The redial window a drained agent is given (apiProcessDrain DRAIN_RECONNECT_WITHIN_MS). */
const REDIAL_WINDOW_MS = 10_000; // must equal DRAIN_RECONNECT_WITHIN_MS in apiProcessDrain.ts

/**
 * Clear reads needed before closes go (again): the agents' redial window, so
 * the redials of every earlier close have landed before more are added.
 */
export const RESUME_DWELL_MS = REDIAL_WINDOW_MS;
/** A read older than this says nothing about the takers now: hold. Reads run once a tick (1 s). */
export const TAKER_VIEW_MAX_AGE_MS = 5_000;
/**
 * One unbroken hold longer than this stops the operation: every agent refused
 * when it began has had its longest Retry-After (WS_RETRY_AFTER_BOUNDS) and
 * the takers are still not clear.
 */
export const CONTINUOUS_HOLD_LIMIT_MS = WS_RETRY_AFTER_BOUNDS[1] * 1_000;
/**
 * A drain held this long without once being free to close stops (#14833): its
 * withdrawal already moved this process's plain HTTP to the takers, and they
 * have not been clear for one dwell since. Waiting for the longer bounds only
 * keeps that load on them. A shed withdraws nothing, so it has no such limit.
 */
export const FIRST_CLOSE_LIMIT_MS = 60_000;
/** Default bound on the held time of one drain or shed, all holds together. */
export const DEFAULT_MAX_HOLD_MS = 300_000;
export const MAX_MAX_HOLD_MS = 1_800_000;
/**
 * The smallest bound a drain or shed may be given: two dwells. Every drain
 * holds for its first dwell, so a lower bound would stop it before any close.
 */
export const MIN_MAX_HOLD_MS = 2 * RESUME_DWELL_MS;
/** Share of the takers' upgrade rate a drain may use; the rest is for their own reconnects. */
export const TAKER_ACCEPT_SHARE = 0.5;

/** One other live API process, as the registry holds it. */
export interface PeerLoad {
  instanceId: string;
  /** Its slot; `null` for a process without one (then its instance id stands in). */
  slot: string | null;
  /** Its published `/health/serving` status; `null` when it publishes none. */
  status: string | null;
  /** Its published admission level; `null` when it has no current record. */
  level: number | null;
}

export interface Taker {
  slot: string;
  /** `null`: no current load record. */
  level: number | null;
}

export interface TakerSummary {
  /** The serving processes, one per slot (the worst record of a slot wins). */
  takers: Taker[];
  /**
   * Other slots that are withdrawn (`draining`, or `shutting-down`): their
   * drains and shutdown closes send agents to the same takers.
   */
  withdrawn: number;
}

export type HoldReason = 'takers_overloaded' | 'taker_load_unknown' | 'no_taker' | 'registry_unreadable' | 'resume_dwell';
export const HOLD_REASONS: readonly HoldReason[] = ['takers_overloaded', 'taker_load_unknown', 'no_taker', 'registry_unreadable', 'resume_dwell'];

const worse = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : Math.max(a, b));

/**
 * The takers among `peers`: those that serve (`ok`), one per slot. A restarted
 * process briefly has two records in its slot (its predecessor's key lives
 * up to 30 s): one taker, at the worse of the two levels.
 */
export function summarizePeers(peers: PeerLoad[]): TakerSummary {
  const serving = new Map<string, number | null>();
  const withdrawn = new Set<string>();
  for (const peer of peers) {
    const slot = peer.slot ?? peer.instanceId;
    if (peer.status === 'ok') serving.set(slot, serving.has(slot) ? worse(serving.get(slot)!, peer.level) : peer.level);
    else if (peer.status === 'draining' || peer.status === 'shutting-down') withdrawn.add(slot);
  }
  for (const slot of serving.keys()) withdrawn.delete(slot);
  return {
    takers: [...serving].map(([slot, level]) => ({ slot, level })).sort((a, b) => a.slot.localeCompare(b.slot)),
    withdrawn: withdrawn.size,
  };
}

/**
 * Why `summary` says hold, or null when every taker is at level 0.
 * `ignoreUnknownLoad` (the operator's `--ignore-load`): a taker with no level
 * record (an older build, or a record that lapsed) does not hold; a level
 * known to be above 0, and no taker at all, still do.
 */
export function holdReasonOf(summary: TakerSummary, opts: { ignoreUnknownLoad?: boolean } = {}): Exclude<HoldReason, 'registry_unreadable' | 'resume_dwell'> | null {
  if (summary.takers.length === 0) return 'no_taker';
  if (!opts.ignoreUnknownLoad && summary.takers.some((t) => t.level === null)) return 'taker_load_unknown';
  if (summary.takers.some((t) => (t.level ?? 0) >= 1)) return 'takers_overloaded';
  return null;
}

/**
 * Sockets per second the closes may run at, given clear takers: half of what
 * the live takers admit at level 0, shared by every process withdrawn at once,
 * never above `configuredRate` (the rate the configured slots give).
 */
export function takerRate(summary: TakerSummary, wsRatePerSec: number, configuredRate: number): number {
  const rate = (TAKER_ACCEPT_SHARE * summary.takers.length * wsRatePerSec) / (1 + summary.withdrawn);
  return Math.min(configuredRate, rate);
}

/**
 * The rate a shutdown sizes its redial hint for: what round robin can deliver
 * to the weakest taker at its current level (an unknown level counts as 3),
 * times the takers, times {@link TAKER_ACCEPT_SHARE} (half), divided by 1 plus
 * the processes withdrawn. `null` with no view or no serving taker: nothing is
 * known about the takers, and the caller keeps the hint of the configured
 * slots (as before #14773). The long window is only for takers known to be
 * loaded: a registry blip at stop, a host reboot or every slot restarting
 * together must not send even a handful of agents away for ten minutes.
 */
export function shutdownHintRate(summary: TakerSummary | null, wsRatePerSec: number): number | null {
  if (!summary || summary.takers.length === 0) return null;
  const scale = Math.min(...summary.takers.map((t) => ADMISSION_WS_LEVEL_SCALE[t.level === null ? 3 : Math.min(3, Math.max(0, t.level)) as 0 | 1 | 2 | 3]));
  return (TAKER_ACCEPT_SHARE * summary.takers.length * wsRatePerSec * scale) / (1 + summary.withdrawn);
}

/**
 * `first_close`: a drain was held for {@link FIRST_CLOSE_LIMIT_MS} and never free to close;
 * `continuous`: one unbroken hold reached its limit; `cumulative`: all holds
 * together reached maxHoldMs.
 */
export type HoldLimit = 'first_close' | 'continuous' | 'cumulative';

export interface PacerVerdict {
  hold: boolean;
  reason: HoldReason | null;
  /** Held time of this operation so far, all holds together. */
  heldMs: number;
  /** Set when a limit is reached: the caller stops the operation. */
  limit: HoldLimit | null;
  /** The takers as last read; null before a read or after a failed one. */
  summary: TakerSummary | null;
}

/** The pacing state of one drain or shed. Times are epoch ms, passed in. */
export class TakerPacer {
  private lastRead: { at: number; summary: TakerSummary | null } | null = null;
  /** Time of the first read of the current run of clear reads. */
  private clearSince: number | null = null;
  private heldMs = 0;
  private holdSince: number | null = null;
  /** A step did not hold: the takers were clear long enough for a close. */
  private wasFree = false;
  private lastStepAt: number;
  private readonly maxHoldMs: number;
  private readonly ignoreUnknownLoad: boolean;

  /** `ignoreUnknownLoad`: see {@link holdReasonOf}. */
  constructor(opts: { maxHoldMs: number; ignoreUnknownLoad?: boolean }, startedAt: number) {
    this.maxHoldMs = Math.max(0, opts.maxHoldMs);
    this.ignoreUnknownLoad = opts.ignoreUnknownLoad === true;
    this.lastStepAt = startedAt;
  }

  /** A registry read that completed at `at`: its summary, or null when it failed. */
  noteRead(at: number, summary: TakerSummary | null): void {
    if (this.lastRead && at < this.lastRead.at) return;
    this.lastRead = { at, summary };
    if (summary && holdReasonOf(summary, { ignoreUnknownLoad: this.ignoreUnknownLoad }) === null) this.clearSince ??= at;
    else this.clearSince = null;
  }

  /** The takers as last read, while that read is current. */
  currentSummary(now: number): TakerSummary | null {
    if (!this.lastRead || now - this.lastRead.at > TAKER_VIEW_MAX_AGE_MS) return null;
    return this.lastRead.summary;
  }

  private reason(now: number): HoldReason | null {
    const summary = this.currentSummary(now);
    if (!summary) return 'registry_unreadable';
    const reason = holdReasonOf(summary, { ignoreUnknownLoad: this.ignoreUnknownLoad });
    if (reason) return reason;
    if (this.clearSince === null || this.lastRead!.at - this.clearSince < RESUME_DWELL_MS) return 'resume_dwell';
    return null;
  }

  /**
   * Once a tick: whether to hold now, with the held time counted up to `now`.
   * `withdrawn`: a drain, whose process no longer serves (a shed's does).
   */
  step(now: number, withdrawn = false): PacerVerdict {
    const reason = this.reason(now);
    const elapsed = Math.max(0, now - this.lastStepAt);
    this.lastStepAt = now;
    let limit: PacerVerdict['limit'] = null;
    if (reason) {
      // The interval since the last step counts as held when this step holds:
      // the caller closed nothing in it either way.
      if (this.holdSince === null) this.holdSince = now - elapsed;
      this.heldMs += elapsed;
      if (this.heldMs >= this.maxHoldMs) limit = 'cumulative';
      else if (now - this.holdSince >= Math.min(CONTINUOUS_HOLD_LIMIT_MS, this.maxHoldMs)) limit = 'continuous';
      else if (withdrawn && !this.wasFree && this.heldMs >= FIRST_CLOSE_LIMIT_MS) limit = 'first_close';
    } else {
      this.holdSince = null;
      this.wasFree = true;
    }
    return { hold: reason !== null, reason, heldMs: this.heldMs, limit, summary: this.currentSummary(now) };
  }

  get held(): number {
    return this.heldMs;
  }
}
