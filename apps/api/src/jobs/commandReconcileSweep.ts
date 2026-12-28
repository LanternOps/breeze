/**
 * Once a minute, in every process that serves agent sockets: ask agents about
 * commands that went quiet while their socket stayed up (#14621). The work is
 * routes/agentWsReconcile.ts; it is loaded only while COMMAND_RECONCILE is on.
 */
import { breezeRole } from '../config/env';
import { commandReconcileStage } from '../services/commandReconcileRollout';
import { captureException } from '../services/sentry';

export const COMMAND_RECONCILE_SWEEP_INTERVAL_MS = 60_000;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** Idempotent. Does nothing on the worker role, which holds no sockets. */
export function startCommandReconcileSweep(): void {
  if (timer || breezeRole() === 'worker') return;
  timer = setInterval(() => void runCommandReconcileSweep(), COMMAND_RECONCILE_SWEEP_INTERVAL_MS);
  timer.unref?.();
}

export function stopCommandReconcileSweep(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** One pass. Never rejects; a tick that finds one still running is skipped. */
export async function runCommandReconcileSweep(): Promise<void> {
  if (running || commandReconcileStage() === 'off') return;
  running = true;
  try {
    const { sweepReconcileConnections } = await import('../routes/agentWsReconcile');
    await sweepReconcileConnections();
  } catch (err) {
    console.error('[commandReconcileSweep] pass failed; the next one runs on time:', err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  } finally {
    running = false;
  }
}
