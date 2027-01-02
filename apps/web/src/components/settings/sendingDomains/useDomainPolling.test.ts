import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SendingDomainDto } from '@breeze/shared';
import { useDomainPolling } from './useDomainPolling';

const at = (status: SendingDomainDto['status']) => [{ id: 'd-1', status, lastTestStatus: null } as SendingDomainDto];
const look = (visibilityState: string) => Object.defineProperty(document, 'visibilityState', { value: visibilityState, configurable: true });

describe('useDomainPolling', () => {
  const read = vi.fn();
  const poll = (domains: SendingDomainDto[] | null, failures = 0) =>
    renderHook((props) => useDomainPolling({ ...props, read }), { initialProps: { domains, failures } });
  /** True when the next read starts after this many milliseconds and not before. */
  const readsAfter = (ms: number) => {
    const before = read.mock.calls.length;
    vi.advanceTimersByTime(ms - 1);
    const early = read.mock.calls.length;
    vi.advanceTimersByTime(1);
    return early === before && read.mock.calls.length === before + 1;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    read.mockReset();
  });
  afterEach(() => {
    look('visible');
    vi.useRealTimers();
  });

  it('goes on after failed reads, with longer pauses, and at its usual pace once one succeeds', () => {
    const domains = at('provisioning');
    const { rerender } = poll(domains);
    expect(readsAfter(2_000)).toBe(true);
    for (const [failures, pause] of [[1, 15_000], [2, 30_000], [3, 60_000], [4, 60_000], [20, 60_000]] as const) {
      rerender({ domains, failures });
      expect(readsAfter(pause), `after ${failures} failed reads`).toBe(true);
    }
    rerender({ domains: at('provisioning'), failures: 0 });
    expect(readsAfter(2_000)).toBe(true);
  });

  it('reads a settled list again when its last read failed, and then stops', () => {
    const { rerender } = poll(at('verified'), 1);
    expect(readsAfter(15_000)).toBe(true);
    rerender({ domains: at('verified'), failures: 0 });
    vi.advanceTimersByTime(600_000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1])('stops when the page is closed (%i failed reads)', (failures) => {
    const { unmount } = poll(at('pending'), failures);
    unmount();
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(600_000);
    expect(read).not.toHaveBeenCalled();
  });

  it('does not start before there is a list', () => {
    poll(null, 1);
    vi.advanceTimersByTime(600_000);
    expect(read).not.toHaveBeenCalled();
  });

  it('pauses in a hidden browser tab and goes on when it is seen again', () => {
    poll(at('pending'), 1);
    look('hidden');
    vi.advanceTimersByTime(600_000);
    expect(read).not.toHaveBeenCalled();
    look('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(readsAfter(15_000)).toBe(true);
  });
});
