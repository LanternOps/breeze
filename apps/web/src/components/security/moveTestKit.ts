/** `location.replace` for the tests of pages that move an old address on: jsdom has no second page to open. */
import { vi } from 'vitest';

/**
 * Puts a `location.replace` in place that does what the browser's does to the
 * address and the history, and tells what it was asked for. The rest of
 * `location` is the real one. Call `restore` after the test.
 */
export function watchMoves() {
  const original = window.location;
  const replace = vi.fn((url: string) => { window.history.replaceState(window.history.state, '', url); });
  const location = new Proxy({} as Location, {
    get: (_target, key) => {
      if (key === 'replace') return replace;
      const value = Reflect.get(original, key) as unknown;
      return typeof value === 'function' ? value.bind(original) : value;
    },
    set: (_target, key, value) => Reflect.set(original, key, value),
  });
  Object.defineProperty(window, 'location', { configurable: true, value: location });
  return {
    replace,
    restore: () => Object.defineProperty(window, 'location', { configurable: true, value: original }),
  };
}
