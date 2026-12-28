/**
 * Time-bounded evaluation of a regular expression written by a tenant.
 *
 * JavaScript's regex engine backtracks, and a single `RegExp#test` call
 * cannot be interrupted from the thread that made it: a short pattern such
 * as `(a|[a])+$` can run for hours on a 25-character string, and reading a
 * clock between calls does not help because the call itself never returns.
 * Server code that runs a tenant's pattern on a thread that also serves
 * other requests must therefore run it somewhere that can be stopped.
 *
 * `testRegexBounded` runs the pattern on a helper thread and waits for it
 * synchronously (Atomics.wait) for at most `timeoutMs`. If the helper has not
 * answered by then it is terminated, which stops the match, and a fresh
 * helper is started for the next call. The caller's thread is never held for
 * longer than the deadline (plus helper start-up on the first call). A
 * helper that cannot start is not waited for again until a retry interval
 * has passed; calls in between answer `unavailable` at once. It is
 * synchronous so it can sit inside zod refinements and other synchronous
 * comparison code without changing their signatures.
 *
 * Runtime support. This file is part of the shared package, which is also
 * bundled for the browser, so it never imports a Node module statically. In
 * Node it reaches `worker_threads` through `process.getBuiltinModule` at call
 * time. In a runtime without threads (a browser tab) it answers
 * `unsupported`, and the caller decides what that means; in Node, a helper
 * that cannot start answers `unavailable`, which callers treat as a refusal.
 */

export type BoundedRegexOutcome =
  /**
   * `matches[i]` is the result of testing `subjects[i]`. `elapsedMs` is the
   * time the helper spent matching, without helper start-up or messaging.
   */
  | { status: 'done'; matches: boolean[]; elapsedMs: number }
  /** The helper did not finish within the deadline and was stopped. */
  | { status: 'timeout' }
  /** The pattern or flags do not compile. */
  | { status: 'invalid' }
  /** This runtime has no threads (for example a browser). */
  | { status: 'unsupported' }
  /** Node runtime, but the helper thread could not be started or answered unexpectedly. */
  | { status: 'unavailable' };

/** Upper bound on waiting for a newly started helper to pick up its first job. */
const HELPER_START_TIMEOUT_MS = 2_000;
/**
 * After a helper fails to start (or to pick up its first job), calls answer
 * `unavailable` at once for this long instead of each waiting again.
 */
const HELPER_RETRY_INTERVAL_MS = 15_000;

const STATE_IDLE = 0;
const STATE_RUNNING = 1;
const STATE_DONE = 2;

// CommonJS source run with `eval: true`. Kept free of any import other than
// worker_threads so it starts quickly and has nothing to resolve.
const HELPER_SOURCE = `
const { workerData } = require('node:worker_threads');
const { port, signal } = workerData;
port.on('message', (job) => {
  Atomics.store(signal, 0, ${STATE_RUNNING});
  Atomics.notify(signal, 0);
  let reply;
  const started = performance.now();
  try {
    const re = new RegExp(job.pattern, job.flags);
    const matches = [];
    for (const subject of job.subjects) {
      re.lastIndex = 0;
      matches.push(re.test(subject));
    }
    reply = { id: job.id, ok: true, matches, elapsedMs: performance.now() - started };
  } catch {
    reply = { id: job.id, ok: false };
  }
  port.postMessage(reply);
  Atomics.store(signal, 0, ${STATE_DONE});
  Atomics.notify(signal, 0);
});
`;

// Minimal structural types for the parts of worker_threads used here, so the
// shared package needs no Node type import (it is also compiled for the web).
interface PortLike {
  postMessage(message: unknown): void;
  close(): void;
  unref?(): void;
}
interface WorkerLike {
  unref(): void;
  terminate(): Promise<number>;
  on(event: 'exit' | 'error', listener: (...args: unknown[]) => void): unknown;
}
interface ThreadsModule {
  Worker: new (
    source: string,
    options: { eval: true; workerData: unknown; transferList: unknown[]; execArgv: string[] },
  ) => WorkerLike;
  MessageChannel: new () => { port1: PortLike; port2: PortLike };
  receiveMessageOnPort(port: PortLike): { message: unknown } | undefined;
}
interface Helper {
  worker: WorkerLike;
  port: PortLike;
  signal: Int32Array;
  nextId: number;
}
type HelperReply = { id: number; ok: true; matches: boolean[]; elapsedMs: number } | { id: number; ok: false };

type ThreadsLookup = { kind: 'threads'; mod: ThreadsModule } | { kind: 'unsupported' } | { kind: 'unavailable' };

let threadsLookup: ThreadsLookup | undefined;
let helper: Helper | null = null;
/** Date.now() before which no new helper is started (see HELPER_RETRY_INTERVAL_MS). */
let retryHelperAfter = 0;

function helperFailedToStart(): void {
  retryHelperAfter = Date.now() + HELPER_RETRY_INTERVAL_MS;
}

function lookupThreads(): ThreadsLookup {
  if (threadsLookup) return threadsLookup;
  const proc = (globalThis as {
    process?: { versions?: { node?: string }; getBuiltinModule?: (id: string) => unknown };
  }).process;
  if (!proc?.versions?.node) {
    threadsLookup = { kind: 'unsupported' };
  } else if (typeof proc.getBuiltinModule !== 'function' || typeof SharedArrayBuffer !== 'function') {
    threadsLookup = { kind: 'unavailable' };
  } else {
    const mod = proc.getBuiltinModule('node:worker_threads') as ThreadsModule | undefined;
    threadsLookup = mod ? { kind: 'threads', mod } : { kind: 'unavailable' };
  }
  return threadsLookup;
}

function startHelper(mod: ThreadsModule): Helper | null {
  try {
    const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const { port1, port2 } = new mod.MessageChannel();
    const worker = new mod.Worker(HELPER_SOURCE, {
      eval: true,
      workerData: { port: port2, signal },
      transferList: [port2],
      // Do not inherit the parent's loader flags (for example `--import
      // tsx`): the helper needs nothing but the regex engine, and a module
      // loader that coordinates with the parent thread could not start
      // while the parent is waiting for the helper.
      execArgv: [],
    });
    // Never keep the process alive just for this helper.
    worker.unref();
    port1.unref?.();
    const started: Helper = { worker, port: port1, signal, nextId: 1 };
    const forget = () => {
      if (helper === started) helper = null;
    };
    worker.on('exit', forget);
    worker.on('error', forget);
    return started;
  } catch {
    helperFailedToStart();
    return null;
  }
}

/**
 * Terminate a helper. `replace` starts the next one now, so its start-up
 * overlaps with the caller's own work instead of being paid inside the next
 * call; it is false when the helper never became ready.
 */
function stopHelper(stopped: Helper, mod: ThreadsModule, replace = true): void {
  if (helper === stopped) helper = null;
  try {
    stopped.port.close();
  } catch {
    // already closed
  }
  stopped.worker.terminate().catch(() => undefined);
  if (replace) helper ??= startHelper(mod);
}

/**
 * Test `pattern` (compiled with `flags`) against each subject, stopping at
 * `timeoutMs` after the helper starts the job. Never throws.
 */
export function testRegexBounded(
  pattern: string,
  flags: string,
  subjects: readonly string[],
  timeoutMs: number,
): BoundedRegexOutcome {
  const lookup = lookupThreads();
  if (lookup.kind !== 'threads') return { status: lookup.kind };
  const mod = lookup.mod;

  if (!helper) {
    // A helper failed to start recently: answer now rather than wait again.
    if (Date.now() < retryHelperAfter) return { status: 'unavailable' };
    helper = startHelper(mod);
  }
  const current = helper;
  if (!current) return { status: 'unavailable' };

  const id = current.nextId++;
  const { signal } = current;
  try {
    Atomics.store(signal, 0, STATE_IDLE);
    current.port.postMessage({ id, pattern, flags, subjects: [...subjects] });
  } catch {
    stopHelper(current, mod);
    return { status: 'unavailable' };
  }

  // Wait for the helper to pick the job up. Only slow on the first call
  // after a (re)start, while the helper thread boots.
  if (Atomics.wait(signal, 0, STATE_IDLE, HELPER_START_TIMEOUT_MS) === 'timed-out'
    && Atomics.load(signal, 0) === STATE_IDLE) {
    stopHelper(current, mod, false);
    helperFailedToStart();
    return { status: 'unavailable' };
  }

  // Wait for DONE. The helper also notifies when it moves to RUNNING, and
  // that notify can arrive after this wait has started, so a wake-up while
  // the flag still reads RUNNING is not completion: wait again for the time
  // left. A wait that times out with the flag still RUNNING stops the helper
  // whatever the clock says, so a faked clock cannot stretch the stop beyond
  // one extra wait.
  const deadline = performance.now() + timeoutMs;
  let remaining = timeoutMs;
  for (;;) {
    const woke = Atomics.wait(signal, 0, STATE_RUNNING, remaining);
    if (Atomics.load(signal, 0) !== STATE_RUNNING) break;
    remaining = deadline - performance.now();
    if (woke === 'timed-out' || remaining <= 0) {
      stopHelper(current, mod);
      return { status: 'timeout' };
    }
  }

  const received = mod.receiveMessageOnPort(current.port);
  const reply = received?.message as HelperReply | undefined;
  if (!reply || reply.id !== id) {
    stopHelper(current, mod);
    return { status: 'unavailable' };
  }
  return reply.ok
    ? { status: 'done', matches: reply.matches, elapsedMs: reply.elapsedMs }
    : { status: 'invalid' };
}
