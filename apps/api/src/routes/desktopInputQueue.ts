/**
 * The input ceiling of one WebSocket-fallback desktop session (#15000).
 *
 * Up to DESKTOP_INPUT_PER_SEC events a second go straight to the agent. Above
 * that rate an event waits instead of being dropped: a lost character corrupts
 * a paste, a lost key-up leaves a key held on the device.
 *
 * - Events leave in the order they came. A new move takes the place of the one
 *   that already waits, unless a button or wheel event came in between: the
 *   pointer is where it was when that click happened. Keys in between do not
 *   matter, so moving the mouse during a paste does not fill the line.
 * - The line is bounded. At the bound new presses are refused, and stay refused
 *   until everything waiting has gone out: taking single presses in between
 *   would type fragments. Releases are still taken; one that already waits is
 *   merged with its repeat, so they cannot grow without end either.
 * - Nothing outlives the session: `clear()` drops the events and the timer, and
 *   a link that is `gone` does the same at the next step.
 */

/** Events a second, sustained. */
export const DESKTOP_INPUT_PER_SEC = 60;
/** Events that may go out at once after a quiet second. */
export const DESKTOP_INPUT_BUCKET_CAPACITY = 60;
/** Waiting events at which new presses are refused. */
export const DESKTOP_INPUT_MAX_WAITING = 2_000;
/** Different releases taken beyond that. No keyboard has so many keys. */
export const DESKTOP_INPUT_MAX_EXTRA_RELEASES = 256;
/** How often a paused link is looked at again. */
const PAUSED_RECHECK_MS = 20;

/**
 * - `ready`: events may be forwarded now.
 * - `paused`: not at this moment, but the session goes on (its ownership lease
 *   is being renewed, or the agent is reconnecting). Events wait.
 * - `gone`: the session is over. Events are dropped.
 */
export type DesktopInputLink = 'ready' | 'paused' | 'gone';

export type DesktopInputOffer =
  | 'taken'
  /** Not taken: too much is waiting. */
  | 'refused'
  /** More different releases wait than a person can cause; end the session. */
  | 'flood';

interface DesktopInputQueueDeps<E> {
  link: () => DesktopInputLink;
  /** False when the agent cannot be reached; what still waits is then dropped. */
  send: (event: E) => boolean;
  /** Presses are refused from now on. Once per overflow. */
  onRefusing: () => void;
  /** `send` threw while no caller was there to catch it. */
  onError: (error: unknown) => void;
}

interface DesktopInputLike {
  type: string;
  key?: string;
  code?: string;
  button?: string | number;
}

function isMove(event: DesktopInputLike): boolean {
  return event.type === 'mouse_move' || event.type === 'mousemove';
}

function isKey(event: DesktopInputLike): boolean {
  return event.type.startsWith('key');
}

/** What a release lets go of, or null for any other event. */
function releaseTarget(event: DesktopInputLike): string | null {
  switch (event.type) {
    case 'key_up':
    case 'keyup':
      return JSON.stringify(['key', event.key, event.code]);
    case 'mouse_up':
    case 'mouseup':
      return JSON.stringify(['button', event.button]);
    default:
      return null;
  }
}

export class DesktopInputQueue<E extends DesktopInputLike> {
  private waiting: { event: E }[] = [];
  /** The waiting move that a newer one may still replace. */
  private openMove: { event: E } | undefined;
  private tokens = DESKTOP_INPUT_BUCKET_CAPACITY;
  private lastRefillMs = Date.now();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private refusing = false;
  /** Releases taken since presses are refused that still wait. */
  private extraReleases = new Set<string>();

  constructor(private readonly deps: DesktopInputQueueDeps<E>) {}

  /** Throws what `send` throws. */
  offer(event: E): DesktopInputOffer {
    if (!this.refusing && this.openMove && isMove(event)) {
      this.openMove.event = event;
      return 'taken'; // it waits, so the timer is set
    }
    if (!this.refusing && this.waiting.length >= DESKTOP_INPUT_MAX_WAITING) {
      this.refusing = true;
      this.deps.onRefusing();
    }

    if (this.refusing) {
      const target = releaseTarget(event);
      if (target === null) return 'refused';
      // No press is taken in between, so the waiting one does the same.
      if (this.extraReleases.has(target)) return 'taken';
      if (this.extraReleases.size >= DESKTOP_INPUT_MAX_EXTRA_RELEASES) return 'flood';
      this.extraReleases.add(target);
    }

    const item = { event };
    this.waiting.push(item);
    if (isMove(event)) this.openMove = item;
    else if (!isKey(event)) this.openMove = undefined;

    this.drain();
    return 'taken';
  }

  /** Drop everything that waits, and the timer. */
  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.waiting = [];
    this.openMove = undefined;
    this.refusing = false;
    this.extraReleases.clear();
  }

  private drain(): void {
    this.refill();
    while (this.waiting.length > 0) {
      const link = this.deps.link();
      if (link === 'gone') return this.clear();
      if (link === 'paused') return this.schedule(PAUSED_RECHECK_MS);
      if (this.tokens < 1) {
        return this.schedule(Math.ceil(((1 - this.tokens) / DESKTOP_INPUT_PER_SEC) * 1000));
      }
      const item = this.waiting.shift()!;
      if (item === this.openMove) this.openMove = undefined;
      const { event } = item;
      const target = this.refusing ? releaseTarget(event) : null;
      if (target !== null) this.extraReleases.delete(target);
      this.tokens -= 1;
      let sent = false;
      try {
        sent = this.deps.send(event);
      } finally {
        if (!sent) this.clear();
      }
      if (!sent) return;
    }
    this.clear();
  }

  private refill(): void {
    const now = Date.now();
    const elapsedMs = Math.max(0, now - this.lastRefillMs);
    this.lastRefillMs = now;
    this.tokens = Math.min(
      DESKTOP_INPUT_BUCKET_CAPACITY,
      this.tokens + (elapsedMs / 1000) * DESKTOP_INPUT_PER_SEC,
    );
  }

  private schedule(delayMs: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      try {
        this.drain();
      } catch (error) {
        this.deps.onError(error);
      }
    }, delayMs);
  }
}
