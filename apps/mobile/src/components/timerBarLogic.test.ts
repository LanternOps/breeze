import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

import {
  createBacklogRetry,
  isStopWaiting,
  sendRetryDelayMs,
  isQueueWedged,
  isRunningTimerLong,
  isTimerBarVisible,
  LONG_RUNNING_TIMER_WARNING_SECONDS,
  shouldShowWaitingToSync,
  WAITING_TO_SYNC_GRACE_MS,
  WEDGED_ATTEMPTS,
} from './timerBarLogic';

describe('isTimerBarVisible', () => {
  it('is hidden when there is nothing running and nothing queued', () => {
    // #5368: the replay-result toast used to be a CHILD of the bar, so the rule
    // carried a third `hasToast` input to keep the bar alive long enough to
    // show "N offline time entries could not be saved" after a drain that
    // dropped writes (remaining 0, nothing running). The toast now goes to the
    // app-wide host, which outlives the bar, so the bar's own visibility is
    // back to describing the bar. The dropped-writes case is still reported:
    // TimerBar folds the standing needs-attention count into `pendingCount`.
    expect(isTimerBarVisible({ hasRunningTimer: false, pendingCount: 0 })).toBe(false);
  });

  it('is visible for a running timer and for an unsent backlog', () => {
    expect(isTimerBarVisible({ hasRunningTimer: true, pendingCount: 0 })).toBe(true);
    expect(isTimerBarVisible({ hasRunningTimer: false, pendingCount: 2 })).toBe(true);
  });
});

describe('shouldShowWaitingToSync', () => {
  it('does not show the label the instant something is queued', () => {
    // A drain that completes within the grace window (the common case: Stop
    // enqueues one write, replay drains it in well under a second) must never
    // flash "Time entries waiting to sync" — it reads like an error for work
    // that is about to sync fine.
    expect(shouldShowWaitingToSync({ pendingCount: 1, elapsedMs: 0 })).toBe(false);
    expect(
      shouldShowWaitingToSync({ pendingCount: 1, elapsedMs: WAITING_TO_SYNC_GRACE_MS - 1 })
    ).toBe(false);
  });

  it('shows the label once the grace period elapses with something still queued', () => {
    expect(
      shouldShowWaitingToSync({ pendingCount: 1, elapsedMs: WAITING_TO_SYNC_GRACE_MS })
    ).toBe(true);
    expect(shouldShowWaitingToSync({ pendingCount: 2, elapsedMs: 10_000 })).toBe(true);
  });

  it('never shows the label when nothing is pending, however long it has been', () => {
    expect(shouldShowWaitingToSync({ pendingCount: 0, elapsedMs: 100_000 })).toBe(false);
  });
});

describe('isQueueWedged', () => {
  it('is false for a first failed attempt — that is just being offline', () => {
    expect(isQueueWedged({ remaining: 3, headAttempts: 1 })).toBe(false);
  });

  it('is true once the head write has failed repeatedly and is blocking the rest', () => {
    // The state issue #4251 makes ordinary: a default Partner Technician lacks
    // time_entries:write, so every replay 403s. The queue correctly RETAINS
    // those writes, which means nothing behind them can ever move — and before
    // this predicate had a consumer, that happened in total silence.
    expect(isQueueWedged({ remaining: 3, headAttempts: WEDGED_ATTEMPTS })).toBe(true);
    expect(isQueueWedged({ remaining: 1, headAttempts: 50 })).toBe(true);
  });

  it('blames the role only when the server refused, not when the network is bad', () => {
    const stuck = { remaining: 1, headAttempts: 50 };
    expect(isQueueWedged({ ...stuck, lastStatus: null })).toBe(false);
    expect(isQueueWedged({ ...stuck, lastStatus: 503 })).toBe(false);
    expect(isQueueWedged({ ...stuck, lastStatus: 403 })).toBe(true);
    expect(isQueueWedged({ ...stuck, lastStatus: 401 })).toBe(true);
  });

  it('is false once the queue has drained, however many attempts it took', () => {
    expect(isQueueWedged({ remaining: 0, headAttempts: 99 })).toBe(false);
  });
});

describe('isRunningTimerLong', () => {
  it('is false for a fresh start', () => {
    expect(isRunningTimerLong(0)).toBe(false);
  });

  it('is false one second before the 4h threshold', () => {
    expect(isRunningTimerLong(LONG_RUNNING_TIMER_WARNING_SECONDS - 1)).toBe(false);
  });

  it('is true exactly at the 4h threshold', () => {
    expect(isRunningTimerLong(LONG_RUNNING_TIMER_WARNING_SECONDS)).toBe(true);
  });

  it('stays true well past the threshold — issue #5115 saw a 12h31m entry', () => {
    expect(isRunningTimerLong(12 * 3600 + 31 * 60)).toBe(true);
  });
});

describe('when to replay', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  /** Feeds the reports in order and returns how many sends they caused at once. */
  const sends = async (...reports: [pending: number, connected: boolean][]) => {
    const send = vi.fn(async () => true);
    const retry = createBacklogRetry(send);
    for (const [pending, connected] of reports) {
      send.mockClear();
      retry.sync({ pending, connected });
      await vi.advanceTimersByTimeAsync(0);
    }
    return send.mock.calls.length;
  };

  it('drains a backlog left by a previous launch when the app starts online', async () => {
    expect(await sends([2, true])).toBe(1);
  });
  it('does not drain an empty queue on cold start', async () => {
    expect(await sends([0, true])).toBe(0);
  });
  it('does not drain on cold start while offline', async () => {
    expect(await sends([2, false])).toBe(0);
  });
  it('drains on a false -> true reconnection regardless of the known depth', async () => {
    // The depth cached in the store can be stale (a storage read failed), a
    // timer may run that this phone never heard of, and a start may still be
    // unconfirmed. A reconnect is the one moment worth asking.
    expect(await sends([0, true], [0, false], [0, true])).toBe(1);
    expect(await sends([0, false], [0, true])).toBe(1);
  });
  it('does not re-drain on a true -> true report', async () => {
    expect(await sends([0, false], [0, true], [0, true])).toBe(0);
  });
  it('does not drain on losing the connection', async () => {
    expect(await sends([3, true], [3, false])).toBe(0);
  });

  it('asks again with pauses when the reconnect got no answer, and then stops', async () => {
    const send = vi.fn(async () => false);
    const retry = createBacklogRetry(send);
    retry.sync({ pending: 0, connected: false });
    retry.sync({ pending: 0, connected: true });
    await vi.advanceTimersByTimeAsync(0);
    send.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(sendRetryDelayMs(1));
    expect(send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('createBacklogRetry', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const online = { pending: 1, connected: true };
  const setup = (send = vi.fn(async () => true)) => ({ send, retry: createBacklogRetry(send) });

  it('sends a stop that was stored while the phone counts as connected', async () => {
    const { send, retry } = setup();
    retry.sync({ pending: 0, connected: true });
    retry.sync(online);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('tries again with growing pauses while it is still waiting', async () => {
    const { send, retry } = setup();
    retry.sync(online);
    await vi.advanceTimersByTimeAsync(0);
    let calls = 1;
    for (const attempt of [1, 2, 3, 4]) {
      await vi.advanceTimersByTimeAsync(sendRetryDelayMs(attempt) - 1);
      expect(send).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(++calls);
    }
    expect(sendRetryDelayMs(2)).toBeGreaterThan(sendRetryDelayMs(1));
    expect(sendRetryDelayMs(500)).toBe(sendRetryDelayMs(6));
  });

  it('stops once nothing is waiting', async () => {
    const { send, retry } = setup();
    retry.sync(online);
    await vi.advanceTimersByTimeAsync(0);
    retry.sync({ pending: 0, connected: true });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('waits without a connection and sends at once when it is back', async () => {
    const { send, retry } = setup();
    retry.sync({ pending: 1, connected: false });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(send).not.toHaveBeenCalled();
    retry.sync(online);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends a second stop at once, without the pause of the first', async () => {
    const { send, retry } = setup();
    retry.sync(online);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(sendRetryDelayMs(1));
    retry.sync({ pending: 2, connected: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('runs one send at a time, and sends what was stored during it next', async () => {
    let finish!: () => void;
    const send = vi.fn(() => new Promise<boolean>((r) => { finish = () => r(true); }));
    const retry = createBacklogRetry(send);
    retry.sync(online);
    await vi.advanceTimersByTimeAsync(0);
    void retry.sendNow();
    void retry.sendNow();
    retry.sync({ pending: 2, connected: true });
    expect(send).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('"Send now" does not wait, and works when the phone wrongly says offline', async () => {
    const { send, retry } = setup();
    retry.sync({ pending: 1, connected: false });
    await retry.sendNow();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends at once when the app comes back, and survives a send that throws', async () => {
    const { send, retry } = setup(vi.fn().mockRejectedValue(new Error('down')));
    retry.sync(online);
    await vi.advanceTimersByTimeAsync(0);
    retry.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does nothing after the bar is gone', async () => {
    const { send, retry } = setup();
    retry.sync(online);
    retry.dispose();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('isStopWaiting', () => {
  const server = { id: 'e1', localId: null, ticketId: 'k1', startedAt: '2026-08-30T09:00:00.000Z', description: null };
  const write = (over: object) => ({ id: 'w', queuedAt: '', attempts: 1, ...over }) as never;

  it('recognises a timer that the person has stopped and the server still runs', () => {
    expect(isStopWaiting([write({ kind: 'closeEntry', payload: { id: 'e1' } })], server)).toBe(true);
    expect(isStopWaiting([write({ kind: 'closeEntry', payload: { id: 'other' } })], server)).toBe(false);
    expect(isStopWaiting([], server)).toBe(false);
  });

  it('recognises it also when the start never got an answer', () => {
    const create = (unconfirmedStart?: true) => write({
      kind: 'create',
      payload: { ticketId: 'k1', startedAt: '2026-08-30T09:00:05.000Z', endedAt: '2026-08-30T10:00:00.000Z', unconfirmedStart },
    });
    expect(isStopWaiting([create(true)], server)).toBe(true);
    expect(isStopWaiting([create()], server)).toBe(false);
  });
});
