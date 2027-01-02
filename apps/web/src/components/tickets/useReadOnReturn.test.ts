import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useReadOnReturn } from './useReadOnReturn';

const comeBack = () => act(async () => {
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('focus'));
});
const START = new Date('2027-01-02T09:00:00Z').getTime();
const clock = (seconds: number) => vi.setSystemTime(START + seconds * 1000);

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); clock(0); });
afterEach(() => { vi.useRealTimers(); });

describe('useReadOnReturn', () => {
  it('reads nothing within 30 seconds of the last read, and once at the first return after that', async () => {
    const read = vi.fn(async () => {});
    renderHook(() => useReadOnReturn(read));
    clock(29); // what the part read as it opened is this young
    await comeBack();
    expect(read).toHaveBeenCalledTimes(0);
    clock(30);
    await comeBack();
    expect(read).toHaveBeenCalledTimes(1);
    clock(59);
    await comeBack();
    expect(read).toHaveBeenCalledTimes(1);
    clock(60);
    await comeBack();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a read that failed holds the next return back no longer', async () => {
    const read = vi.fn<() => Promise<unknown>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    renderHook(() => useReadOnReturn(read));
    clock(40);
    await comeBack();
    await comeBack();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a part that says when it was read last is held to that, and read at once when it was not', async () => {
    const readAt = { current: 0 };
    const read = vi.fn(async () => {});
    renderHook(() => useReadOnReturn(read, readAt));
    await comeBack();
    expect(read).toHaveBeenCalledTimes(1);
    clock(100);
    readAt.current = Date.now(); // the person saved something: the part read itself
    clock(120);
    await comeBack();
    expect(read).toHaveBeenCalledTimes(1);
    clock(130);
    await comeBack();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a clock that was set back holds nothing back', async () => {
    const read = vi.fn(async () => {});
    renderHook(() => useReadOnReturn(read));
    clock(-3600);
    await comeBack();
    expect(read).toHaveBeenCalledTimes(1);
  });
});
