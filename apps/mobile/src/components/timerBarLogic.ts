import type { RunningTimer } from '../services/timeEntries';
import type { QueuedWrite } from '../services/timeEntryQueue';
import { planReconciliation } from '../services/timerReconcile';

/**
 * The rules that decide when the timer bar is on screen and when it
 * replays the offline backlog.
 *
 * Pure module (no React, no React Native) because the app has no component
 * test runtime: each rule had a defect that only a test could pin, and the
 * defects were silent.
 */

/**
 * The bar used to also stay mounted while its own toast was on screen: the
 * replay-result toast was a CHILD of the bar, so a drain that emptied the queue
 * by DROPPING writes (`remaining: 0`, no timer running) unmounted the bar in
 * the very render that would have said "N offline time entries could not be
 * saved" — discarded billable work vanishing with no signal anywhere in the UI.
 *
 * Since #5368 that toast goes to the app-wide host instead, which outlives the
 * bar by construction, so the rule is back to the two conditions that describe
 * the BAR: a running timer, or a queue with something in it. The
 * needs-attention count is folded into `pendingCount` by the caller, which is
 * what keeps the dropped-writes case reported after the toast has gone.
 */
export function isTimerBarVisible(input: {
  hasRunningTimer: boolean;
  pendingCount: number;
}): boolean {
  return input.hasRunningTimer || input.pendingCount > 0;
}

/**
 * Grace period before the bar reports a queued write as "waiting to sync".
 *
 * The ordinary case — Stop enqueues one write, replay drains it — completes
 * in well under a second. Reporting the queue depth the instant it goes
 * positive made "Time entries waiting to sync" flash after every stop, which
 * reads like an error for work that is about to sync fine.
 */
export const WAITING_TO_SYNC_GRACE_MS = 3000;

/**
 * Whether the bar should show "Time entries waiting to sync" for a queue that
 * has had `elapsedMs` to drain. False for an empty queue regardless of how
 * long it has been empty, and false for a non-empty queue still inside the
 * grace period — only a queue that is BOTH non-empty AND past the grace
 * period has earned the label.
 */
export function shouldShowWaitingToSync(input: { pendingCount: number; elapsedMs: number }): boolean {
  return input.pendingCount > 0 && input.elapsedMs >= WAITING_TO_SYNC_GRACE_MS;
}

/**
 * Attempts on the head write beyond which the queue is wedged, not merely
 * behind a bad connection. Low deliberately: the retained statuses (401, 403,
 * 408, 429) are exactly the ones that do not clear themselves, and three failed
 * reconnects is already a technician who will otherwise see a badge that never
 * goes down and never learn why.
 */
export const WEDGED_ATTEMPTS = 3;

/**
 * Whether the queue is stuck rather than waiting.
 *
 * `headAttempts` was added in round one precisely as this signal and had no
 * consumer, so a queue wedged on a retained 403 replayed silently forever. That
 * is not an exotic state: issue #4251 means a default Partner Technician
 * genuinely lacks `time_entries:write`, so a permanent 403 is the EXPECTED
 * outcome for many users. Surfacing it is the whole point — the writes are
 * still there, and dropping them to unwedge the queue would destroy real work.
 */
export function isQueueWedged(input: {
  remaining: number;
  headAttempts: number;
  /**
   * What the server said to the last send; null when it said nothing. The
   * message blames the role, and since the queue is tried again by itself a bad
   * network uses up the attempts within a minute.
   */
  lastStatus?: number | null;
}): boolean {
  if (input.lastStatus !== undefined && input.lastStatus !== 401 && input.lastStatus !== 403) {
    return false;
  }
  return input.remaining > 0 && input.headAttempts >= WEDGED_ATTEMPTS;
}

const SEND_RETRY_DELAYS_MS = [0, 5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

/** The pause before a send: none for the first, then longer each time, up to five minutes. */
export function sendRetryDelayMs(attempt: number): number {
  return SEND_RETRY_DELAYS_MS[Math.min(attempt, SEND_RETRY_DELAYS_MS.length - 1)];
}

export interface BacklogRetry {
  /** Tell it how much is waiting and whether the phone counts as connected. */
  sync(next: { pending: number; connected: boolean }): void;
  /** The app is in front again; timers do not run behind the lock. */
  resume(): void;
  /** The server did not say what is running: ask again after a pause, also with nothing waiting. */
  askAgain(): void;
  /** The person's own tap. Ignores the pauses, and `connected`, which can be wrong. */
  sendNow(): Promise<void>;
  dispose(): void;
}

/**
 * Sends what waits on the phone until nothing does.
 *
 * Going from offline to online used to be the only trigger. A stop that was
 * stored while the phone counted as connected therefore had none, and the
 * timer kept running on the server.
 *
 * That change still counts by itself, with an empty queue too: a timer may run
 * that this phone could not ask about, or a start may still be unconfirmed.
 *
 * `send` resolves to false when the server has to be asked again.
 */
export function createBacklogRetry(send: () => Promise<boolean>): BacklogRetry {
  let pending = 0;
  /** A send is due whatever the queue holds. */
  let owed = false;
  let reported = false;
  let connected = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  /** Something changed during a send, so the next one must not wait. */
  let startOver = false;
  let disposed = false;

  const disarm = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const arm = () => {
    disarm();
    if (disposed || running !== null || !connected || (pending === 0 && !owed)) return;
    timer = setTimeout(() => void run(), sendRetryDelayMs(attempt));
  };
  const reset = () => {
    attempt = 0;
    startOver = true;
  };
  function run(): Promise<void> {
    if (running !== null) return running;
    disarm();
    startOver = false;
    owed = false;
    running = send()
      .catch(() => false)
      .then((done) => {
        running = null;
        if (!done) owed = true;
        attempt = startOver ? 0 : attempt + 1;
        arm();
      });
    return running;
  }

  return {
    sync(next) {
      const back = next.connected && !connected;
      // The first report is the start of the app, which asks the server itself.
      if (back && reported) owed = true;
      reported = true;
      const fresh = next.pending > pending || back;
      const changed = fresh || next.pending !== pending || next.connected !== connected;
      pending = next.pending;
      connected = next.connected;
      if (fresh || (pending === 0 && !owed)) reset();
      if (changed) arm();
    },
    resume() {
      reset();
      arm();
    },
    askAgain() {
      // A send on its way asks by itself.
      if (running !== null) return;
      owed = true;
      if (timer !== null) return;
      attempt = Math.max(attempt, 1);
      arm();
    },
    sendNow: run,
    dispose() {
      disposed = true;
      disarm();
    },
  };
}

/** Whether the server itself refused, which asking again does not change. */
export function isRefusal(status: number | null): boolean {
  return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * The person has stopped this timer and only the server does not know yet.
 * Adopting it again would put it back in the bar as running, and a second stop
 * would record a later end.
 */
export function isStopWaiting(queue: readonly QueuedWrite[], server: RunningTimer): boolean {
  return (
    queue.some((write) => write.kind === 'closeEntry' && write.payload.id === server.id) ||
    planReconciliation({ localTimer: null, queue, server }).substitute !== null
  );
}

/**
 * Elapsed seconds past which a running timer is flagged as runaway.
 *
 * Issue #5115: a timesheet showed a 12h31m entry from a timer nobody
 * stopped. 4h is deliberately conservative — long enough that an ordinary
 * uninterrupted work session never trips it, short enough to catch a
 * forgotten timer well before it becomes a full-day billing error. This
 * warns; it never auto-stops, since only the technician knows when the
 * work actually ended.
 */
export const LONG_RUNNING_TIMER_WARNING_SECONDS = 4 * 60 * 60;

/** Whether a running timer has been going long enough to warn about. */
export function isRunningTimerLong(elapsedSeconds: number): boolean {
  return elapsedSeconds >= LONG_RUNNING_TIMER_WARNING_SECONDS;
}
