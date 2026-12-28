import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGENT_MOVED,
  AGENT_MOVED_CLOSE_CODE,
  RESTART_WAITS_MS,
  isFinalRefusal,
  runRestartSchedule,
  statusError,
} from './agentMoved';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const flush = () => vi.advanceTimersByTimeAsync(0);

describe('agentMoved constants', () => {
  it('match the server contract and keep the schedule at 60 seconds over 7 attempts', () => {
    expect(AGENT_MOVED_CLOSE_CODE).toBe(4043);
    expect(AGENT_MOVED).toBe('agent_moved');
    expect([...RESTART_WAITS_MS]).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000]);
    expect(RESTART_WAITS_MS.reduce((a, b) => a + b, 0)).toBe(60_000);
  });
});

describe('isFinalRefusal', () => {
  it.each([401, 403, 404])('treats HTTP %i as final', (status) => {
    expect(isFinalRefusal(statusError('x', status))).toBe(true);
  });
  it.each([400, 409, 429, 500, 503])('does not treat HTTP %i as final', (status) => {
    expect(isFinalRefusal(statusError('x', status))).toBe(false);
  });
  it('does not treat an error with no status as final', () => {
    expect(isFinalRefusal(new Error('boom'))).toBe(false);
    expect(isFinalRefusal(undefined)).toBe(false);
  });
});

describe('runRestartSchedule', () => {
  it('waits the first wait before the first attempt, not sooner', async () => {
    const attempt = vi.fn().mockResolvedValue(undefined);
    runRestartSchedule({ attempt, onGiveUp: vi.fn() });
    await vi.advanceTimersByTimeAsync(999);
    expect(attempt).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(attempt).toHaveBeenCalledWith(0);
  });

  it('stops on success and reports the index that succeeded', async () => {
    const attempt = vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValue(undefined);
    const onSuccess = vi.fn();
    const onGiveUp = vi.fn();
    runRestartSchedule({ attempt, onSuccess, onGiveUp });
    await vi.advanceTimersByTimeAsync(1000 + 2000);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(onSuccess).toHaveBeenCalledWith(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(onGiveUp).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs 7 attempts on the schedule, then gives up with the last error', async () => {
    let n = 0;
    const attempt = vi.fn(async () => {
      throw new Error(`fail ${++n}`);
    });
    const onGiveUp = vi.fn();
    runRestartSchedule({ attempt, onGiveUp });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(attempt).toHaveBeenCalledTimes(6);
    expect(onGiveUp).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(7);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect((onGiveUp.mock.calls[0]![0] as Error).message).toBe('fail 7');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([401, 403, 404])('stops at once on a final refusal (HTTP %i)', async (status) => {
    const attempt = vi.fn().mockRejectedValue(statusError('no', status));
    const onGiveUp = vi.fn();
    runRestartSchedule({ attempt, onGiveUp });
    await vi.advanceTimersByTimeAsync(1000);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps going after a non-final failure such as HTTP 409 or 500', async () => {
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(statusError('x', 409))
      .mockRejectedValueOnce(statusError('x', 500))
      .mockResolvedValue(undefined);
    const onSuccess = vi.fn();
    runRestartSchedule({ attempt, onSuccess, onGiveUp: vi.fn() });
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
    expect(onSuccess).toHaveBeenCalledWith(2);
  });

  it('never overlaps attempts: a slow attempt holds the next one back', async () => {
    let release!: () => void;
    let running = 0;
    let maxRunning = 0;
    const attempt = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          release = () => {
            running -= 1;
            reject(new Error('slow'));
          };
          void resolve;
        }),
    );
    runRestartSchedule({ attempt, onGiveUp: vi.fn() });
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(attempt).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(2000);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(maxRunning).toBe(1);
  });

  it('can start part-way through the schedule', async () => {
    const attempt = vi.fn().mockRejectedValue(new Error('no'));
    const onGiveUp = vi.fn();
    runRestartSchedule({ attempt, onGiveUp, startAt: 5 });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(attempt).toHaveBeenNthCalledWith(1, 5);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
  });

  it('gives up without any attempt when the schedule is already used up', async () => {
    const attempt = vi.fn();
    const onGiveUp = vi.fn();
    runRestartSchedule({ attempt, onGiveUp, startAt: RESTART_WAITS_MS.length });
    await flush();
    expect(attempt).not.toHaveBeenCalled();
    expect(onGiveUp).toHaveBeenCalledTimes(1);
  });

  it('cancel while waiting clears the timer and runs nothing', async () => {
    const attempt = vi.fn();
    const onGiveUp = vi.fn();
    const onSuccess = vi.fn();
    const run = runRestartSchedule({ attempt, onGiveUp, onSuccess });
    expect(vi.getTimerCount()).toBe(1);
    run.cancel();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempt).not.toHaveBeenCalled();
    expect(onGiveUp).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('cancel during an attempt: its late success or failure calls nothing and no timer is left', async () => {
    let finish!: (ok: boolean) => void;
    const attempt = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          finish = (ok) => (ok ? resolve() : reject(new Error('late')));
        }),
    );
    const onGiveUp = vi.fn();
    const onSuccess = vi.fn();
    const run = runRestartSchedule({ attempt, onGiveUp, onSuccess });
    await vi.advanceTimersByTimeAsync(1000);
    run.cancel();
    finish(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onGiveUp).not.toHaveBeenCalled();
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    const run2 = runRestartSchedule({ attempt, onGiveUp, onSuccess });
    await vi.advanceTimersByTimeAsync(1000);
    run2.cancel();
    finish(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(onGiveUp).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancel is safe to call twice and after the run ended', async () => {
    const run = runRestartSchedule({ attempt: vi.fn().mockResolvedValue(undefined), onGiveUp: vi.fn() });
    await vi.advanceTimersByTimeAsync(1000);
    run.cancel();
    run.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });
});
