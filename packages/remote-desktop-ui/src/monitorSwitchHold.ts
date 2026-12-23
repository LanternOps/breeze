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
 * - it has the announced size, and the old monitor's frames had another; or
 * - it arrived SWITCH_SETTLE_MS after the message, when no old one should be
 *   left. A frame that still has the old size although another one was announced
 *   waits as long as one without a time of arrival.
 */
export const SWITCH_SETTLE_MS = 250;
/**
 * The same for a browser that does not say when a frame arrived. Counted from
 * when it was shown, so it also covers the time a frame waits to be shown.
 */
export const SWITCH_SETTLE_SHOWN_MS = 1_000;

interface Size { width: number; height: number }

interface Wait {
  /** Requests the agent has not answered yet. It answers them in order. */
  unanswered: number;
  /** The monitor whose picture was on the screen when the wait began. */
  from: number;
  /** The size of the last frame before the wait; null when there was none. */
  shown: Size | null;
  /** Every size a frame of the old monitor may have. */
  oldSizes: Size[];
  /** How often the agent changed the monitor since. 0: every switch so far failed, or was to the same one. */
  moves: number;
  answer: { index: number; size: Size | null; at: number } | null;
}

function announcedSize({ width, height }: Record<string, unknown>): Size | null {
  return typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0 ? { width, height } : null;
}

/** The encoder rounds both sides down to an even number; the announced size is not rounded. */
function sameSize(a: Size, b: Size): boolean {
  return a.width >> 1 === b.width >> 1 && a.height >> 1 === b.height >> 1;
}

/** One per connection. A session starts on monitor 0. */
export class MonitorSwitchHold {
  private monitor = 0;
  private announced: Size | null = null;
  private lastFrame: Size | null = null;
  private wait: Wait | null = null;

  isWaiting(): boolean {
    return this.wait !== null;
  }

  /** The operator asks for a monitor. `giveUpEarlier`: the requests so far get no answer any more. */
  onRequest(giveUpEarlier: boolean): void {
    const wait = this.wait ??= this.begin();
    wait.unanswered = giveUpEarlier ? 1 : wait.unanswered + 1;
  }

  /** Whether the message says that the agent moved to another monitor by itself, or later than it seemed. */
  movesUnasked({ reason, index }: Record<string, unknown>): boolean {
    return !this.wait && reason === undefined && typeof index === 'number' && index !== this.monitor;
  }

  /** Every `monitor_switched` of the agent. */
  onSwitched(msg: Record<string, unknown>, now: number): void {
    const size = announcedSize(msg);
    if (msg.reason !== undefined) {
      this.onSizeChanged(size);
      return;
    }
    if (this.movesUnasked(msg)) this.wait = this.begin();
    const { wait } = this;
    if (!wait) {
      this.announced = size;
      return;
    }
    const index = typeof msg.index === 'number' ? msg.index : 0;
    if (wait.unanswered > 0) wait.unanswered -= 1;
    if (index !== (wait.answer?.index ?? wait.from)) {
      wait.moves += 1;
      wait.answer = { index, size, at: now };
    } else {
      wait.answer = { index, size, at: wait.answer?.at ?? now };
    }
    // The first new frame may have come before the message, and be the only one for a while.
    if (this.lastFrame && this.hasNewSize(this.lastFrame, wait)) this.finish(wait);
  }

  /** Every frame that is shown. */
  onFrame(frame: PresentedFrame): void {
    this.lastFrame = { width: frame.width, height: frame.height };
    const { wait } = this;
    if (!wait?.answer || wait.unanswered > 0) return;
    if (wait.moves === 0 || this.hasNewSize(frame, wait) || this.isSettled(frame, wait)) this.finish(wait);
  }

  private begin(): Wait {
    const oldSizes = [this.lastFrame, this.announced].filter((size) => size !== null);
    return { unanswered: 0, from: this.monitor, shown: this.lastFrame, oldSizes, moves: 0, answer: null };
  }

  /** The monitor the agent is on changed its size or place: no answer to a request. */
  private onSizeChanged(size: Size | null): void {
    if (!size) return;
    const { wait } = this;
    if (!wait) this.announced = size;
    else if (wait.moves === 0) wait.oldSizes.push(size);
    if (wait?.answer) wait.answer.size = size;
  }

  private hasNewSize(frame: Size, { unanswered, shown, oldSizes, moves, answer }: Wait): boolean {
    // After two moves a frame of the first of them could have that size as well.
    return unanswered === 0 && moves === 1 && shown !== null && !!answer?.size
      && sameSize(frame, answer.size) && !oldSizes.some((old) => sameSize(old, frame));
  }

  private isSettled(frame: PresentedFrame, { oldSizes, answer }: Wait): boolean {
    if (!answer) return false;
    const { receivedAt, presentedAt } = frame;
    const looksOld = !!answer.size && !sameSize(frame, answer.size) && oldSizes.some((old) => sameSize(old, frame));
    // A frame cannot arrive after it was shown: such a time is on another clock.
    return receivedAt !== undefined && receivedAt <= presentedAt && !looksOld
      ? receivedAt >= answer.at + SWITCH_SETTLE_MS
      : presentedAt >= answer.at + SWITCH_SETTLE_SHOWN_MS;
  }

  private finish({ answer }: Wait): void {
    if (answer) {
      this.monitor = answer.index;
      this.announced = answer.size;
    }
    this.wait = null;
  }
}
