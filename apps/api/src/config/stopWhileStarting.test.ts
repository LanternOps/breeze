import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOOT_FINISH_WAIT_MS, createStartupStopGuard } from './stopWhileStarting';

function guarded() {
  const proc = Object.assign(new EventEmitter(), { exit: vi.fn() });
  const guard = createStartupStopGuard(proc as unknown as NodeJS.Process);
  guard.install();
  return { proc, guard };
}
const listeners = (proc: EventEmitter) => proc.listenerCount('SIGTERM') + proc.listenerCount('SIGINT');

describe('stop requests while a process is starting (#15349)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([['SIGTERM', 143], ['SIGINT', 130]] as const)('%s before it serves ends the process at once', (signal, code) => {
    const { proc } = guarded();
    proc.emit(signal, signal);
    expect(proc.exit).toHaveBeenCalledExactlyOnceWith(code);
  });

  it('once it may serve, the stop waits for the orderly shutdown', () => {
    const { proc, guard } = guarded();
    guard.finishBootBeforeStop();
    proc.emit('SIGTERM', 'SIGTERM');
    expect(proc.exit).not.toHaveBeenCalled();
    expect(guard.handOver()).toBe('SIGTERM');
    expect(listeners(proc)).toBe(0);
    vi.advanceTimersByTime(BOOT_FINISH_WAIT_MS * 2);
    expect(proc.exit).not.toHaveBeenCalled();
  });

  it('a start that does not finish is ended after the wait, or by a second signal', () => {
    const slow = guarded();
    slow.guard.finishBootBeforeStop();
    slow.proc.emit('SIGTERM', 'SIGTERM');
    vi.advanceTimersByTime(BOOT_FINISH_WAIT_MS - 1);
    expect(slow.proc.exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(slow.proc.exit).toHaveBeenCalledExactlyOnceWith(143);

    const twice = guarded();
    twice.guard.finishBootBeforeStop();
    twice.proc.emit('SIGTERM', 'SIGTERM');
    twice.proc.emit('SIGTERM', 'SIGTERM');
    expect(twice.proc.exit).toHaveBeenCalledExactlyOnceWith(143);
  });

  it('without a stop it hands over nothing and leaves no handler', () => {
    const { proc, guard } = guarded();
    guard.finishBootBeforeStop();
    expect(guard.handOver()).toBeNull();
    expect(listeners(proc)).toBe(0);
  });

  it.each([
    ['index.ts', '\n  server = serve({'],
    ['worker.ts', "\n  await startRegisteredWorkers('worker'"],
  ])('%s imports it first, switches before it serves and hands over last', (file, serves) => {
    const source = readFileSync(join(__dirname, '..', file), 'utf8');
    expect(source.match(/^import .*$/m)![0]).toBe("import { startupStopGuard } from './config/stopWhileStarting';");
    const at = [source.indexOf('startupStopGuard.finishBootBeforeStop();'), source.indexOf(serves)];
    expect(at[0]).toBeGreaterThan(0);
    expect(at[0]).toBeLessThan(at[1]!);
    expect(source.slice(at[0]!, at[1]!)).not.toContain('await');
    const own = source.indexOf("process.once('SIGTERM', () => onSignal('SIGTERM'));");
    expect(source.indexOf('startupStopGuard.handOver()')).toBeGreaterThan(own);
  });
});
