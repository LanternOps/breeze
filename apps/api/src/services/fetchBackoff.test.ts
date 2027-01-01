import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FetchBackoff } from './fetchBackoff';

describe('FetchBackoff', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Seconds until a fetch is allowed again. */
  const pauseOf = (backoff: FetchBackoff): number => {
    for (let s = 0; ; s++) {
      try {
        backoff.assertMayFetch();
        return s;
      } catch {
        vi.advanceTimersByTime(1000);
      }
    }
  };

  it('allows a fetch before any failure', () => {
    expect(() => new FetchBackoff().assertMayFetch()).not.toThrow();
  });

  it('repeats the stored error, for twice as long each time, up to two minutes', () => {
    const backoff = new FetchBackoff();
    const boom = new Error('boom');
    const pauses = Array.from({ length: 5 }, () => {
      backoff.failed(boom);
      expect(() => backoff.assertMayFetch()).toThrow(boom);
      return pauseOf(backoff);
    });
    expect(pauses).toEqual([15, 30, 60, 120, 120]);
  });

  it('a success ends the pause and starts the next one at 15 s', () => {
    const backoff = new FetchBackoff();
    backoff.failed(new Error('one'));
    backoff.failed(new Error('two'));
    backoff.succeeded();
    expect(pauseOf(backoff)).toBe(0);
    backoff.failed(new Error('three'));
    expect(pauseOf(backoff)).toBe(15);
  });
});
