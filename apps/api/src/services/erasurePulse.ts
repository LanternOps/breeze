import type { db } from '../db';
import { confirmErasureClaim, ErasureClaimLostError, holdErasureClaim } from './orgJobRequests';

/** Well under ERASURE_SILENCE_SECONDS, so that a few lost writes do not end an erasure. */
const PULSE_MS = 60_000;
/** An erasure has some 200 steps, most of them short: they do not each cost a committed write. */
const WRITE_AGAIN_AFTER_MS = 10_000;
/**
 * One step may keep the request alive for this long. A statement that hangs for
 * longer is no sign of life: the request then lapses, and merges are free again,
 * as soon as its transaction has ended.
 */
const LONGEST_STEP_MS = 6 * 60 * 60_000;

export interface ErasurePulse {
  /** Before each step that deletes. Throws ErasureClaimLostError when the request was closed meanwhile. */
  beforeStep: () => Promise<void>;
  /** First in the transaction `tx` of a step that deletes: the same proof, good until `tx` ends. */
  holdClaim: (tx: Pick<typeof db, 'execute'>) => Promise<void>;
  stop: () => void;
}

/**
 * The sign of life of a running erasure, written by the process that deletes:
 * between its steps, and every minute while a step runs. Before each step it is
 * also proven that the request is still open and still held by this job, and once
 * more in the transaction that deletes, so that a run whose request was closed
 * deletes nothing more, however long it was paused in between.
 */
export function startErasurePulse(requestId: string, jobId: string): ErasurePulse {
  let stepBegan = Date.now();
  let written = 0;
  const timer = setInterval(() => {
    if (Date.now() - stepBegan > LONGEST_STEP_MS) return;
    // A closed request stops the run at its next step, not here.
    confirmErasureClaim(requestId, jobId).catch((err: unknown) => {
      if (!(err instanceof ErasureClaimLostError)) {
        console.error(`[erasurePulse] the sign of life of request ${requestId} could not be written:`, err);
      }
    });
  }, PULSE_MS);
  timer.unref();
  return {
    beforeStep: async () => {
      const recent = Date.now() - written < WRITE_AGAIN_AFTER_MS;
      await confirmErasureClaim(requestId, jobId, recent);
      stepBegan = Date.now();
      if (!recent) written = stepBegan;
    },
    holdClaim: (tx) => holdErasureClaim(requestId, jobId, tx),
    stop: () => clearInterval(timer),
  };
}
