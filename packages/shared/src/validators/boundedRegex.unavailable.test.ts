import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * When the helper thread cannot become ready, the first check waits for it
 * (bounded), and later checks must not each wait again: they answer
 * `unavailable` at once until a retry interval has passed.
 */

type FakeOptions = { picksUp: boolean };

function fakeThreads({ picksUp }: FakeOptions) {
  const constructed: unknown[] = [];
  class Worker {
    constructor(_source: string, options: { workerData: { signal: Int32Array } }) {
      constructed.push(options);
      if (picksUp) throw new Error('unexpected');
    }
    unref() {}
    terminate() {
      return Promise.resolve(0);
    }
    on() {
      return this;
    }
  }
  const port = () => ({ postMessage() {}, close() {}, unref() {} });
  class MessageChannel {
    port1 = port();
    port2 = port();
  }
  return { mod: { Worker, MessageChannel, receiveMessageOnPort: () => undefined }, constructed };
}

async function loadWithThreads(mod: unknown) {
  vi.resetModules();
  const proc = process as unknown as { getBuiltinModule: (id: string) => unknown };
  const real = proc.getBuiltinModule.bind(process);
  vi.spyOn(proc, 'getBuiltinModule').mockImplementation((id: string) =>
    id === 'node:worker_threads' ? mod : real(id),
  );
  return import('./boundedRegex');
}

describe('testRegexBounded when the helper cannot become ready', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('answers later calls at once, and retries after the interval', async () => {
    const { mod, constructed } = fakeThreads({ picksUp: false });
    const { testRegexBounded } = await loadWithThreads(mod);

    // First call: waits for start-up (bounded), then gives up.
    expect(testRegexBounded('a', '', ['a'], 50)).toEqual({ status: 'unavailable' });
    const startsAfterFirst = constructed.length;

    // Following calls: no new helper, no wait.
    const started = performance.now();
    for (let i = 0; i < 5; i += 1) {
      expect(testRegexBounded('a', '', ['a'], 50)).toEqual({ status: 'unavailable' });
    }
    expect(performance.now() - started).toBeLessThan(100);
    expect(constructed.length).toBe(startsAfterFirst);

    // After the retry interval, one new attempt is made.
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    expect(testRegexBounded('a', '', ['a'], 50)).toEqual({ status: 'unavailable' });
    expect(constructed.length).toBe(startsAfterFirst + 1);
  }, 20_000);

  it('answers at once while a helper that failed to construct is in its retry interval', async () => {
    const constructed: number[] = [];
    const mod = {
      Worker: class {
        constructor() {
          constructed.push(1);
          throw new Error('no threads');
        }
      },
      MessageChannel: class {
        port1 = { postMessage() {}, close() {} };
        port2 = { postMessage() {}, close() {} };
      },
      receiveMessageOnPort: () => undefined,
    };
    const { testRegexBounded } = await loadWithThreads(mod);
    for (let i = 0; i < 5; i += 1) {
      expect(testRegexBounded('a', '', ['a'], 50)).toEqual({ status: 'unavailable' });
    }
    expect(constructed.length).toBe(1);
  });
});
