/**
 * Runs one item at a time and keeps only the newest item that arrives while
 * one is running.
 *
 * Used per agent socket for `heartbeat` frames. The socket library calls the
 * message handler without awaiting it, so frames from one socket overlap; each
 * heartbeat write opens an org transaction that updates the same `devices`
 * row, so without this a burst of frames would hold one pooled connection per
 * frame, each waiting on the row lock the previous one holds.
 *
 * A heartbeat states the device's current condition, so the newest frame
 * supersedes any older frame still waiting: at most one runs and at most one
 * waits, whatever the frame rate.
 */
export interface LatestFrameRunner<T> {
  /**
   * Runs `item` now, or, while another item is running, keeps it as the next
   * item (replacing any item already waiting) and resolves at once. The call
   * that started the run resolves after the waiting item has run too. An
   * error from `run` is rethrown to that call after the queue has drained.
   */
  submit(item: T): Promise<void>;
  /**
   * Drops the waiting item and makes later submits do nothing. An item
   * already running finishes. Called when the socket closes, so a frame
   * queued behind the running one cannot write after the close.
   */
  close(): void;
  /** Items replaced by a newer one before they ran. */
  readonly superseded: number;
}

export function createLatestFrameRunner<T>(run: (item: T) => Promise<void>): LatestFrameRunner<T> {
  let running = false;
  let waiting: { item: T } | null = null;
  let superseded = 0;
  let closed = false;

  return {
    get superseded() {
      return superseded;
    },
    close() {
      closed = true;
      waiting = null;
    },
    async submit(item: T): Promise<void> {
      if (closed) return;
      if (running) {
        if (waiting) superseded += 1;
        waiting = { item };
        return;
      }
      running = true;
      let firstError: unknown = null;
      try {
        let next: { item: T } | null = { item };
        while (next) {
          const current = next.item;
          try {
            await run(current);
          } catch (err) {
            if (firstError === null) firstError = err;
          }
          next = waiting;
          waiting = null;
        }
      } finally {
        running = false;
      }
      if (firstError !== null) throw firstError;
    },
  };
}
