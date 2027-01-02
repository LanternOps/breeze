/** How long a message with a button stays, and how long a request waits for its Undo. */
export const UNDO_MS = 20_000;

/**
 * The one clock of a message that offers Undo and of the request that waits
 * for it. The sender starts it, gives it to `showToast`, and sends when it is
 * over; the message holds it while the focus or the mouse is on it. Because
 * there is no second timer, no Undo is on the page that would come too late.
 */
export interface UndoClock {
  /** The time stands still until what this returns is called. Several holds count. */
  hold(): () => void;
  /** The time is over now: the message was closed, or the page goes away. */
  finish(): void;
  /** Stops for good, and nothing is sent. False = too late, the time was over. */
  cancel(): boolean;
  /** Runs `listener` once, at the end; at once when that has been. */
  onEnd(listener: (undone: boolean) => void): void;
}

export function startUndoClock(ms: number): UndoClock {
  let left = ms;
  let startedAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let holds = 0;
  let ended: { undone: boolean } | null = null;
  const listeners: Array<(undone: boolean) => void> = [];

  const end = (undone: boolean): boolean => {
    if (ended) return false;
    ended = { undone };
    clearTimeout(timer);
    for (const listener of listeners) {
      try {
        listener(undone);
      } catch (err) {
        // The others still hear it: a message that stayed would offer an Undo that is too late.
        console.error('[undo] A listener failed:', err);
      }
    }
    return true;
  };
  const run = () => {
    startedAt = Date.now();
    timer = setTimeout(() => end(false), left);
  };
  run();

  return {
    hold() {
      if (ended) return () => {};
      holds += 1;
      if (holds === 1) {
        clearTimeout(timer);
        left = Math.max(0, left - (Date.now() - startedAt));
      }
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        holds -= 1;
        if (holds === 0 && !ended) run();
      };
    },
    finish: () => { end(false); },
    cancel: () => end(true),
    onEnd(listener) {
      if (ended) listener(ended.undone);
      else listeners.push(listener);
    },
  };
}
