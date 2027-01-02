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
 * - Input does not land late. A button press, click or wheel event that waited
 *   longer than DESKTOP_INPUT_MAX_AGE_MS is skipped, and the viewer is told when
 *   that was a click. When the link has been
 *   paused that long, everything but the releases is dropped and presses are
 *   refused until it is ready again. Keys behind other input are never skipped,
 *   so that the paste of an older viewer, which does not pace it, arrives whole.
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
/**
 * How old input may get. A click that lands late hits whatever is under the
 * pointer by then, which is worse than a click that is lost.
 */
export const DESKTOP_INPUT_MAX_AGE_MS = 2_000;
/** How often a paused link is looked at again. */
const PAUSED_RECHECK_MS = 20;

/**
 * - `ready`: events may be forwarded now.
 * - `paused`: not at this moment, but the session goes on (its ownership lease
 *   ran out and the renewal has not answered yet, or the agent is
 *   reconnecting). Events wait.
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
  /** Presses are refused from now on, and why. Once until they are taken again. */
  onRefusing: (reason: DesktopInputRefusal) => void;
  /** Clicks were skipped because they had waited too long; once per run of them. */
  onLateClick: () => void;
  /** `send` threw while no caller was there to catch it. */
  onError: (error: unknown) => void;
  /** A clock that never jumps; tests only. */
  now?: () => number;
}

/** Too much is waiting, or the link has been paused for too long. */
export type DesktopInputRefusal = 'full' | 'paused';

interface WaitingInput<E> {
  event: E;
  /** When it came. */
  at: number;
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

/** Events that act on what is under the pointer. Late, that is something else. */
function isPointerPress(event: DesktopInputLike): boolean {
  switch (event.type) {
    case 'mouse_down':
    case 'mousedown':
    case 'click':
    case 'dblclick':
    case 'wheel':
    case 'mouse_scroll':
      return true;
    default:
      return false;
  }
}

/** A press the person expects an effect of. One lost wheel step is not worth a word. */
function isClick(event: DesktopInputLike): boolean {
  return isPointerPress(event) && event.type !== 'wheel' && event.type !== 'mouse_scroll';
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
  private waiting: WaitingInput<E>[] = [];
  /** The waiting move that a newer one may still replace. */
  private openMove: WaitingInput<E> | undefined;
  private tokens = DESKTOP_INPUT_BUCKET_CAPACITY;
  private readonly now: () => number;
  private lastRefillMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private refusing = false;
  /** Releases taken since presses are refused that still wait. */
  private extraReleases = new Set<string>();
  /** Since when the link is seen paused. While it is set, the timer runs. */
  private pausedSince: number | undefined;
  /** The pause has been too long: what waited is dropped, presses are refused. */
  private pauseExpired = false;
  /** The viewer knows that clicks are skipped; until a press is sent again. */
  private toldLateClick = false;

  constructor(private readonly deps: DesktopInputQueueDeps<E>) {
    this.now = deps.now ?? (() => performance.now());
    this.lastRefillMs = this.now();
  }

  /** Throws what `send` throws. */
  offer(event: E): DesktopInputOffer {
    // The link may be ready again since the timer last looked.
    if (this.pauseExpired) this.drain();
    if (!this.refusing && this.openMove && isMove(event)) {
      this.openMove.event = event;
      this.openMove.at = this.now();
      return 'taken'; // it waits, so the timer is set
    }
    if (!this.refusing && this.waiting.length >= DESKTOP_INPUT_MAX_WAITING) {
      this.refusing = true;
      this.deps.onRefusing('full');
    }

    if (this.refusing) {
      const target = releaseTarget(event);
      if (target === null) return 'refused';
      // No press is taken in between, so the waiting one does the same.
      if (this.extraReleases.has(target)) return 'taken';
      if (this.extraReleases.size >= DESKTOP_INPUT_MAX_EXTRA_RELEASES) return 'flood';
      this.extraReleases.add(target);
    }

    const item = { event, at: this.now() };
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
    this.pausedSince = undefined;
    this.pauseExpired = false;
    this.toldLateClick = false;
  }

  /** The link is paused: drop what waits once that has lasted too long. */
  private notePause(): void {
    this.pausedSince ??= this.now();
    if (this.pauseExpired || this.now() - this.pausedSince < DESKTOP_INPUT_MAX_AGE_MS) return;
    this.pauseExpired = true;
    this.openMove = undefined;
    this.extraReleases.clear();
    this.waiting = this.waiting.filter(({ event }) => {
      const target = releaseTarget(event);
      if (target === null || this.extraReleases.has(target)) return false;
      this.extraReleases.add(target);
      return true;
    });
    if (this.refusing) return; // the viewer knows
    this.refusing = true;
    this.deps.onRefusing('paused');
  }

  private notePauseOver(): void {
    this.pausedSince = undefined;
    if (!this.pauseExpired) return;
    this.pauseExpired = false;
    this.refusing = false;
    this.extraReleases.clear();
  }

  private drain(): void {
    this.refill();
    while (this.waiting.length > 0 || this.pausedSince !== undefined) {
      const link = this.deps.link();
      if (link === 'gone') return this.clear();
      if (link === 'paused') {
        this.notePause();
        return this.schedule(PAUSED_RECHECK_MS);
      }
      this.notePauseOver();
      const next = this.waiting[0];
      if (!next) break;
      if (isPointerPress(next.event) && this.now() - next.at > DESKTOP_INPUT_MAX_AGE_MS) {
        this.waiting.shift();
        if (isClick(next.event) && !this.toldLateClick) {
          this.toldLateClick = true;
          this.deps.onLateClick();
        }
        continue;
      }
      if (this.tokens < 1) {
        return this.schedule(Math.ceil(((1 - this.tokens) / DESKTOP_INPUT_PER_SEC) * 1000));
      }
      this.waiting.shift();
      if (isClick(next.event)) this.toldLateClick = false;
      if (next === this.openMove) this.openMove = undefined;
      const { event } = next;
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
    const now = this.now();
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
