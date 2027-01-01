import { runAfterDbContextCommit } from '../db';
import { captureException } from '../services/sentry';

/**
 * Offers each entry of a sweep to its queue. An entry that fails does not keep
 * the ones behind it from being offered, and does not fail the sweep: the next
 * pass finds the entry again. Reported once per pass, because all of them fail
 * when Redis is away. Returns how many were offered. Call it with no DB context.
 */
export async function offerEach<T>(label: string, entries: readonly T[], offer: (entry: T) => Promise<unknown>): Promise<number> {
  const failed: unknown[] = [];
  for (const entry of entries) {
    try {
      await offer(entry);
    } catch (error) {
      failed.push(error);
    }
  }
  if (failed.length > 0) {
    console.error(`[${label}] ${failed.length} of ${entries.length} could not be offered to the queue; the next pass tries again. First error:`, failed[0]);
    captureException(failed[0] instanceof Error ? failed[0] : new Error(String(failed[0])));
  }
  return entries.length - failed.length;
}

const running = new Map<string, Promise<unknown>>();

/**
 * {@link offerEach} for a sweep that runs in the stale command reaper: after its
 * transaction has committed, and not awaited. The reaper also runs without
 * Redis, where a queue call may only return once Redis is back; that must hold
 * neither a transaction nor the rest of the cycle. While a pass still waits,
 * the next one is left out.
 */
export function offerAfterCommit<T>(label: string, entries: readonly T[], offer: (entry: T) => Promise<unknown>): void {
  if (entries.length === 0) return;
  runAfterDbContextCommit(label, () => {
    if (running.has(label)) return;
    running.set(label, offerEach(label, entries, offer).finally(() => running.delete(label)));
  });
}

/** Test-only: resolves when the passes that were started have ended. */
export async function offersSettledForTests(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.all(running.values());
}
