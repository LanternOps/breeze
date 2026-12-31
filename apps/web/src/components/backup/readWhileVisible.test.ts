import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readWhileVisible } from './readWhileVisible';

const hide = (hidden: boolean) => {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  document.dispatchEvent(new Event('visibilitychange'));
};
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('readWhileVisible', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(document, 'hidden');
  });

  it('reads at each pace, then gives up and reads no more', async () => {
    const read = vi.fn(async () => null);
    const onGiveUp = vi.fn();
    readWhileVisible({ read, pace: [{ reads: 2, everyMs: 10 }, { reads: 1, everyMs: 100 }], onGiveUp });
    await pass(20);
    expect(read).toHaveBeenCalledTimes(2);
    await pass(99);
    expect(read).toHaveBeenCalledTimes(2);
    expect(onGiveUp).not.toHaveBeenCalled();
    await pass(1);
    expect(read).toHaveBeenCalledTimes(3);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    await pass(10_000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('stops without giving up once the read says that it ended, or when it is stopped', async () => {
    const said = vi.fn();
    const ended = vi.fn(async () => said);
    const running = vi.fn(async () => null);
    const onGiveUp = vi.fn();
    readWhileVisible({ read: ended, pace: [{ reads: 5, everyMs: 10 }], onGiveUp });
    const stop = readWhileVisible({ read: running, pace: [{ reads: 5, everyMs: 10 }], onGiveUp });
    await pass(10);
    stop();
    await pass(1000);
    expect(ended).toHaveBeenCalledTimes(1);
    expect(said).toHaveBeenCalledTimes(1);
    expect(running).toHaveBeenCalledTimes(1);
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it('says nothing of an end that arrives after it was stopped', async () => {
    let end!: (said: () => void) => void;
    const said = vi.fn();
    const stop = readWhileVisible({ read: () => new Promise((resolve) => { end = resolve; }), pace: [{ reads: 5, everyMs: 10 }], onGiveUp: vi.fn() });
    await pass(10);
    stop();
    end(said);
    await pass(100);
    expect(said).not.toHaveBeenCalled();
  });

  it('goes on after a read that never ends, and still gives up', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const read = vi.fn(() => new Promise<null>(() => {}));
    const onGiveUp = vi.fn();
    readWhileVisible({ read, pace: [{ reads: 2, everyMs: 10 }], onGiveUp });
    await pass(200_000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('starts no read before the last one was answered, and goes on after one that failed', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let fail!: (reason: Error) => void;
    const read = vi.fn(() => new Promise<null>((_resolve, reject) => { fail = reject; }));
    const stop = readWhileVisible({ read, pace: [{ reads: 5, everyMs: 10 }], onGiveUp: vi.fn() });
    await pass(500);
    hide(true);
    hide(false);
    await pass(500);
    expect(read).toHaveBeenCalledTimes(1);
    fail(new Error('down'));
    await pass(10);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
    error.mockRestore();
  });

  it('reads nothing while the tab is hidden, and does not count that time', async () => {
    const read = vi.fn(async () => null);
    const onGiveUp = vi.fn();
    const stop = readWhileVisible({ read, pace: [{ reads: 3, everyMs: 10 }], onGiveUp });
    await pass(10);
    hide(true);
    await pass(60_000);
    expect(read).toHaveBeenCalledTimes(1);
    hide(false);
    await pass(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(onGiveUp).not.toHaveBeenCalled();
    // Coming back again and again does not hurry it.
    hide(true);
    hide(false);
    await pass(9);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });
});
