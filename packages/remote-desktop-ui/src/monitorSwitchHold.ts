import type { PresentedFrame } from './host';

/**
 * Decides when the picture shows the monitor the operator switched to.
 *
 * The agent does not send its last frame of the old monitor,
 * `monitor_switched` and its first frame of the new one in that order. The
 * capture loop runs beside the switch, so a frame that was being captured, or
 * that the encoder still held, can leave after the message, and the first new
 * frame can leave before it. Video and messages also travel separately. So a
 * frame counts as new only when
 *
 * - it has the announced size, and no frame of that size can still come from a
 *   monitor the agent left; or
 * - it arrived SWITCH_SETTLE_MS after the message, when no old one should be
 *   left. A frame that still has an old size although another one was announced
 *   waits as long as one without a time of arrival.
 *
 * When the agent stayed on its monitor (the switch failed, or was to the same
 * one), the picture is already the right one and the answer ends the wait: on a
 * still screen no frame would follow.
 */
export const SWITCH_SETTLE_MS = 250;
/**
 * The same for a browser that does not say when a frame arrived. Counted from
 * when it was shown, so it also covers the time a frame waits to be shown.
 */
export const SWITCH_SETTLE_SHOWN_MS = 1_000;
/** The agent answers one request after the other: after this long without the next answer none comes. */
const SWITCH_SILENCE_MS = 10_000;
/** A frame that seems to have waited longer than this to be shown has its time of arrival from another clock. */
const MAX_SHOW_DELAY_MS = 10_000;

interface Size { width: number; height: number }

/** A size a frame of one monitor may have; null when it is not known. */
type MaybeSize = Size | null;

interface Request {
  index: number;
  /** The sizes of the frames that came before it, so none of them is of this monitor. */
  seen: MaybeSize[];
}

interface Answer { index: number; size: MaybeSize; at: number }

function announcedSize({ width, height }: Record<string, unknown>): MaybeSize {
  return typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0 ? { width, height } : null;
}

/** The encoder rounds both sides down to an even number; the announced size is not rounded. */
function sameSize(a: Size, b: Size): boolean {
  return a.width >> 1 === b.width >> 1 && a.height >> 1 === b.height >> 1;
}

function sizeOf({ width, height }: Size): Size {
  return { width, height };
}

/** When a frame came. A time later than it was shown, or far too early, is on another clock. */
function arrival({ receivedAt, presentedAt }: PresentedFrame): { at: number; exact: boolean } {
  const exact = receivedAt !== undefined && receivedAt <= presentedAt && presentedAt - receivedAt <= MAX_SHOW_DELAY_MS;
  return { at: exact ? receivedAt : presentedAt, exact };
}

/** One per connection. A session starts on monitor 0. */
export class MonitorSwitchHold {
  /** The monitor the agent said it is on, and the sizes it gave for it. */
  private monitor = 0;
  private sizes: MaybeSize[] = [];
  /** The sizes of the frames since the agent went there, without those of the monitors it left. */
  private seen: MaybeSize[] = [null];
  private lastFrame: PresentedFrame | null = null;
  /** Requests the agent has not answered. It answers them in order. */
  private requests: Request[] = [];
  /** Whether the operator chose again after a stall: the agent may have dropped some of them. */
  private mayBeDropped = false;
  /** When the agent last answered since the last request; null: not yet. */
  private answeredAt: number | null = null;

  private waiting = false;
  /** The sizes of the monitors the agent left during the wait. */
  private old: { size: MaybeSize; leftAt: number }[] = [];
  /** The last answer. null: none yet. */
  private answer: Answer | null = null;
  /** Whether the agent changed the monitor during the wait. If not, the picture is the right one. */
  private moved = false;

  isWaiting(): boolean {
    return this.waiting;
  }

  /** The operator asks for a monitor. `stalled`: the wait so far took too long. */
  onRequest(index: number, stalled: boolean, now: number): void {
    this.waiting = true;
    if (stalled) {
      // An answer and then a long silence: what is still open was dropped.
      if (this.answeredAt !== null && now - this.answeredAt >= SWITCH_SILENCE_MS) this.requests = [];
      this.mayBeDropped = this.requests.length > 0;
    }
    this.requests.push({ index, seen: [...this.seen] });
    this.answeredAt = null;
  }

  /** Whether the message says that the agent moved to another monitor by itself, or later than it seemed. */
  movesUnasked({ reason, index }: Record<string, unknown>): boolean {
    return !this.waiting && reason === undefined && typeof index === 'number' && index !== this.monitor;
  }

  /** Every `monitor_switched` of the agent. */
  onSwitched(msg: Record<string, unknown>, now: number): void {
    const size = announcedSize(msg);
    if (msg.reason !== undefined) {
      if (size) this.onSizeChanged(size);
      return;
    }
    if (this.movesUnasked(msg)) this.waiting = true;
    const request = this.requests.shift();
    this.answeredAt = now;
    if (!this.waiting) {
      this.sizes = [size];
      return;
    }
    const index = typeof msg.index === 'number' ? msg.index : 0;
    if (index !== this.monitor) {
      const left = [...this.sizes, ...(request?.seen ?? this.seen)];
      // The request between was dropped, or its answer was: how large that monitor is was never said.
      if (request && request.index !== index && this.requests.length > 0) left.push(null);
      this.old.push(...left.map((leftSize) => ({ size: leftSize, leftAt: now })));
      this.monitor = index;
      this.sizes = [];
      this.seen = [];
      this.moved = true;
      this.answer = null;
    }
    this.sizes.push(size);
    this.answer = { index, size, at: this.answer?.at ?? now };
    if (!this.isLastAnswer(this.answer)) return;
    // The first new frame may have come before the message, and be the only one for a while.
    if (!this.moved || (this.lastFrame && this.hasNewSize(this.lastFrame, this.answer))) this.finish();
  }

  /** Every frame that is shown. */
  onFrame(frame: PresentedFrame): void {
    this.lastFrame = frame;
    if (!this.waiting) {
      this.seen = [sizeOf(frame)];
      return;
    }
    const isSeen = this.seen.some((size) => size && sameSize(size, frame));
    if (!isSeen && !this.mayBeOld(frame)) this.seen.push(sizeOf(frame));
    const { answer } = this;
    if (!answer || !this.isLastAnswer(answer)) return;
    if (this.hasNewSize(frame, answer) || this.isSettled(frame, answer)) this.finish();
  }

  /** The monitor the agent is on changed its size or place: no answer to a request. */
  private onSizeChanged(size: Size): void {
    if (!this.waiting) this.sizes = [];
    this.sizes.push(size);
    if (this.answer) this.answer.size = size;
  }

  /**
   * Whether the agent stays on the monitor of this answer. Requests that may
   * have been dropped are not waited for when they can only lead there too.
   */
  private isLastAnswer({ index }: Answer): boolean {
    return this.requests.length === 0 || (this.mayBeDropped && this.requests.every((r) => r.index === index));
  }

  /** Whether a frame of this size may still come from a monitor the agent left. */
  private mayBeOld(frame: PresentedFrame): boolean {
    const { at } = arrival(frame);
    return this.old.some(({ size, leftAt }) => (!size || sameSize(size, frame)) && at < leftAt + SWITCH_SETTLE_SHOWN_MS);
  }

  private hasNewSize(frame: PresentedFrame, { size }: Answer): boolean {
    return size !== null && sameSize(frame, size) && !this.mayBeOld(frame);
  }

  private isSettled(frame: PresentedFrame, { size, at: answeredAt }: Answer): boolean {
    const { at, exact } = arrival(frame);
    const looksOld = size !== null && !sameSize(frame, size) && this.old.some((o) => o.size && sameSize(o.size, frame));
    return at >= answeredAt + (exact && !looksOld ? SWITCH_SETTLE_MS : SWITCH_SETTLE_SHOWN_MS);
  }

  /** The picture is that of the monitor the agent is on. Frames are shown in order, so no older one follows. */
  private finish(): void {
    this.waiting = false;
    this.old = [];
    this.answer = null;
    this.moved = false;
    this.seen = [this.lastFrame && sizeOf(this.lastFrame)];
  }
}
