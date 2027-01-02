/**
 * Stop requests while a process is still starting (#15349).
 *
 * In the container Node is process 1, and the kernel drops a SIGTERM that
 * process 1 has no handler for. The orderly shutdown needs the finished boot,
 * so its handler comes last. Until then this one answers:
 *
 *   - `exit`: nothing is served yet, so the process ends at once. Postgres first
 *     finishes the statement that is running, and only then notices the lost
 *     connection and rolls the migration back. It keeps the locks until then, so
 *     the next start can wait for the migration lock. A `-- @no-transaction`
 *     file is not rolled back; the next start applies it again. It is what the
 *     kill after the grace period did.
 *   - `finish-boot`: requests or jobs may be running. The orderly shutdown
 *     starts as soon as the boot has finished; a boot that does not finish in
 *     time is ended.
 *
 * Imported first, so that loading the rest of the code is covered too.
 */
export const BOOT_FINISH_WAIT_MS = 30_000;

const SIGNALS = ['SIGTERM', 'SIGINT'] as const;
type StopSignal = (typeof SIGNALS)[number];
/** 128 + the signal number, as for a process that the signal ends. */
const EXIT_CODE: Record<StopSignal, number> = { SIGTERM: 143, SIGINT: 130 };

export function createStartupStopGuard(proc: Pick<NodeJS.Process, 'on' | 'removeListener' | 'exit'> = process) {
  let phase: 'exit' | 'finish-boot' = 'exit';
  let pending: StopSignal | null = null;
  let timer: NodeJS.Timeout | null = null;

  const end = (signal: StopSignal, why: string) => {
    console.log(`[shutdown] Received ${signal} ${why}, exiting`);
    proc.exit(EXIT_CODE[signal]);
  };
  const onStop = (signal: StopSignal) => {
    if (phase === 'exit') return end(signal, 'while starting');
    if (pending) return end(signal, 'a second time while starting');
    pending = signal;
    console.log(`[shutdown] Received ${signal} while starting, shutting down when the start has finished`);
    timer = setTimeout(() => end(signal, `while starting, and the start did not finish within ${BOOT_FINISH_WAIT_MS / 1000}s`), BOOT_FINISH_WAIT_MS);
  };

  return {
    install(): void {
      for (const signal of SIGNALS) proc.on(signal, onStop);
    },
    /** Call right before the process begins to serve requests or run jobs. */
    finishBootBeforeStop(): void {
      phase = 'finish-boot';
    },
    /**
     * Call where the orderly shutdown installs its handlers. Returns the signal
     * that is waiting for it, if any.
     */
    handOver(): StopSignal | null {
      if (timer) clearTimeout(timer);
      for (const signal of SIGNALS) proc.removeListener(signal, onStop);
      return pending;
    },
  };
}

export const startupStopGuard = createStartupStopGuard();

// Test files import the entry points; a test run keeps its own signal handling.
if (!process.env.VITEST) startupStopGuard.install();
