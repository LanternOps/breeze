import { afterEach, describe, expect, it, vi } from 'vitest';
import { Worker as RealWorker } from 'node:worker_threads';

/**
 * The helper notifies the shared flag twice per job: once when it moves to
 * RUNNING and once when it moves to DONE. The wait for completion must not
 * treat a wake-up while the flag still reads RUNNING as completion.
 *
 * These tests replace the helper with a scripted thread that shares the flag:
 * the job is picked up the moment it is posted (RUNNING), then the script
 * sends wake-ups while the flag stays RUNNING, and the reply becomes readable
 * only once the flag reads DONE.
 */

const STATE_RUNNING = 1;
const STATE_DONE = 2;

// Runs in its own thread. `doneAfterMs < 0` never finishes.
const SCRIPT = `
const { workerData } = require('node:worker_threads');
const { signal, wakeEveryMs, doneAfterMs } = workerData;
const pause = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => Atomics.wait(pause, 0, 0, ms);
while (Atomics.load(signal, 0) !== ${STATE_RUNNING}) sleep(1);
const started = Date.now();
for (;;) {
  sleep(wakeEveryMs);
  if (doneAfterMs >= 0 && Date.now() - started >= doneAfterMs) {
    Atomics.store(signal, 0, ${STATE_DONE});
    Atomics.notify(signal, 0);
    break;
  }
  Atomics.notify(signal, 0);
}
`;

function scriptedThreads(script: { wakeEveryMs: number; doneAfterMs: number }) {
  const threads: RealWorker[] = [];
  let signal: Int32Array | undefined;
  let lastJobId = 0;
  class Worker {
    private thread: RealWorker;
    constructor(_source: string, options: { workerData: { signal: Int32Array } }) {
      signal = options.workerData.signal;
      this.thread = new RealWorker(SCRIPT, {
        eval: true,
        execArgv: [],
        workerData: { signal, ...script },
      });
      threads.push(this.thread);
    }
    unref() {}
    terminate() {
      return this.thread.terminate();
    }
    on() {
      return this;
    }
  }
  class MessageChannel {
    port1 = {
      postMessage(job: { id: number }) {
        lastJobId = job.id;
        // The helper picks the job up at once.
        Atomics.store(signal!, 0, STATE_RUNNING);
      },
      close() {},
      unref() {},
    };
    port2 = { postMessage() {}, close() {}, unref() {} };
  }
  const receiveMessageOnPort = () =>
    signal && Atomics.load(signal, 0) === STATE_DONE
      ? { message: { id: lastJobId, ok: true, matches: [true], elapsedMs: 1 } }
      : undefined;
  return { mod: { Worker, MessageChannel, receiveMessageOnPort }, threads };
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

describe('testRegexBounded completion wait', () => {
  let threads: RealWorker[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(threads.map((thread) => thread.terminate()));
    threads = [];
  });

  it('keeps waiting through a wake-up while the job is still running, and returns the result', async () => {
    const fake = scriptedThreads({ wakeEveryMs: 40, doneAfterMs: 120 });
    threads = fake.threads;
    const { testRegexBounded } = await loadWithThreads(fake.mod);

    expect(testRegexBounded('a', '', ['a'], 5_000)).toEqual({ status: 'done', matches: [true], elapsedMs: 1 });
  }, 20_000);

  it('still stops at the deadline when wake-ups keep arriving and the job never finishes', async () => {
    const fake = scriptedThreads({ wakeEveryMs: 20, doneAfterMs: -1 });
    threads = fake.threads;
    const { testRegexBounded } = await loadWithThreads(fake.mod);

    const started = performance.now();
    expect(testRegexBounded('a', '', ['a'], 300)).toEqual({ status: 'timeout' });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(2_000);
  }, 20_000);
});
