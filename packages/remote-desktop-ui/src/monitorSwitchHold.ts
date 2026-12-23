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
 * - it has the announced size, and every monitor before had another; or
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
/** A frame that seems to have waited longer than this to be shown has its time of arrival from another clock. */
const MAX_SHOW_DELAY_MS = 10_000;

interface Size { width: number; height: number }

/** A monitor the operator asks for, with its size when that is known. */
export interface SwitchTarget { index: number; width?: number; height?: number }

interface Wait {
  /** Requests the agent has not answered yet. It answers them in order. */
  asked: SwitchTarget[];
  /** Requests that had no answer when the operator chose again. One may still come, or none. */
  givenUp: SwitchTarget[];
  /** The last monitor asked for; null when the agent moved unasked. */
  target: SwitchTarget | null;
  /** Whether the last answer can only be the one to the last request. */
  sure: boolean;
  /** The monitor whose picture was on the screen when the wait began. */
  from: number;
  /** The size of the last frame before the wait; null when there was none. */
  shown: Size | null;
  /** Every size a frame of an earlier monitor may have. null: one of them is not known. */
  oldSizes: (Size | null)[];
  /** The announced sizes of the monitor of the answer. They are old once the agent moves on. */
  answerSizes: (Size | null)[];
  /** The sizes of the frames since the wait began, and of those before the last request for another monitor. */
  seen: Size[];
  seenBeforeTarget: Size[];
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

  /** The operator asks for a monitor. `giveUpEarlier`: the requests so far may get no answer any more. */
  onRequest(target: SwitchTarget, giveUpEarlier: boolean): void {
    const wait = this.wait ??= this.begin();
    if (wait.target?.index !== target.index) wait.seenBeforeTarget = [...wait.seen];
    if (giveUpEarlier) {
      // The agent may go there without an answer that says how large it is.
      const elsewhere = wait.asked.filter(({ index }) => index !== target.index);
      wait.oldSizes.push(...elsewhere.map((t) => announcedSize({ ...t })));
      wait.givenUp.push(...wait.asked);
      wait.asked = [];
    }
    wait.asked.push(target);
    wait.target = target;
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
    const unasked = wait.asked.length === 0 && wait.givenUp.length === 0;
    this.countAnswer(wait, index);
    if (index !== (wait.answer?.index ?? wait.from)) {
      if (wait.moves > 0) wait.oldSizes.push(...wait.answerSizes, ...(unasked ? wait.seen : wait.seenBeforeTarget));
      wait.moves += 1;
      wait.answerSizes = [size];
      wait.answer = { index, size, at: now };
    } else {
      wait.answerSizes.push(size);
      wait.answer = { index, size, at: wait.answer?.at ?? now };
    }
    if (wait.asked.length > 0 || !wait.sure) return;
    // The first new frame may have come before the message, and be the only one for a while.
    if (wait.moves === 0 || (this.lastFrame && this.hasNewSize(this.lastFrame, wait))) this.finish(wait);
  }

  /** Every frame that is shown. */
  onFrame(frame: PresentedFrame): void {
    const size = { width: frame.width, height: frame.height };
    this.lastFrame = size;
    const { wait } = this;
    if (!wait) return;
    if (!wait.seen.some((s) => sameSize(s, size))) wait.seen.push(size);
    if (!wait.answer || wait.asked.length > 0) return;
    if (this.hasNewSize(frame, wait) || this.isSettled(frame, wait)) this.finish(wait);
  }

  private begin(): Wait {
    return {
      asked: [], givenUp: [], target: null, sure: true,
      from: this.monitor, shown: this.lastFrame,
      oldSizes: [this.lastFrame, this.announced].filter((size) => size !== null),
      answerSizes: [], seen: [], seenBeforeTarget: [], moves: 0, answer: null,
    };
  }

  /**
   * The answer to a request that was given up can come late, and looks like one
   * to the last request. It is that only when it names the last target and no
   * request that is still open can lead anywhere else.
   */
  private countAnswer(wait: Wait, index: number): void {
    if (wait.givenUp.length === 0) {
      wait.asked.shift();
      wait.sure = true;
      return;
    }
    wait.givenUp.shift();
    // The agent may have dropped the others: do not wait for more answers.
    wait.asked = [];
    wait.sure = index === wait.target?.index && wait.givenUp.every((t) => t.index === index);
  }

  /** The monitor the agent is on changed its size or place: no answer to a request. */
  private onSizeChanged(size: Size | null): void {
    if (!size) return;
    const { wait } = this;
    if (!wait) this.announced = size;
    else (wait.moves === 0 ? wait.oldSizes : wait.answerSizes).push(size);
    if (wait?.answer) wait.answer.size = size;
  }

  private hasNewSize(frame: Size, { sure, shown, oldSizes, moves, answer }: Wait): boolean {
    return sure && moves > 0 && shown !== null && !!answer?.size
      && sameSize(frame, answer.size) && !oldSizes.some((old) => old === null || sameSize(old, frame));
  }

  private isSettled(frame: PresentedFrame, { sure, oldSizes, answer }: Wait): boolean {
    if (!answer) return false;
    const { receivedAt, presentedAt } = frame;
    const looksOld = !!answer.size && !sameSize(frame, answer.size)
      && oldSizes.some((old) => old !== null && sameSize(old, frame));
    // Later than it was shown, or far too early: such a time is on another clock.
    const isTime = receivedAt !== undefined && receivedAt <= presentedAt && presentedAt - receivedAt <= MAX_SHOW_DELAY_MS;
    return isTime && sure && !looksOld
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
