import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * What the open database transaction remembers about itself, so that work
 * recorded elsewhere during it (an audit entry on its own connection) can be
 * told how the transaction ended (#14783).
 *
 * A leaf on purpose: `db/index.ts` drives it and `services/auditCorrections.ts`
 * reads it, and suites that mock `../db` simply have no frame.
 */

/** COMMIT was refused or never sent, or nobody can tell whether it took effect. */
export type NotSaved = 'not_saved' | 'unknown';

export interface TransactionScope {
  state: 'open' | 'settled';
  /** True from the last step before COMMIT. */
  commitReached: boolean;
  /** Entries remembered so far; for the warning about an abandoned transaction. */
  remembered: number;
  /**
   * Called once when the underlying transaction has ended. Returns the work to
   * start now, or undefined when there is none. Also called after a commit,
   * because a savepoint may have rolled back.
   */
  onEnd?: (how: 'committed' | NotSaved) => (() => Promise<void>) | undefined;
}

/** The transaction itself (no `parent`), or a savepoint in it. */
export interface Frame {
  readonly scope: TransactionScope;
  readonly parent?: Frame;
  rolledBack: boolean;
  /** A savepoint only: true once it was released. What it did is then part of the frame around it. */
  released?: boolean;
  /** Called once when the savepoint has ended, after the flag for it is set. */
  onEnd?: () => void;
}

const frameStorage = new AsyncLocalStorage<Frame>();

export function createTransactionScope(): TransactionScope {
  return { state: 'open', commitReached: false, remembered: 0 };
}

/** The frame around this call, or undefined: no transaction, or it has already ended. */
export function currentFrame(): Frame | undefined {
  const frame = frameStorage.getStore();
  return frame?.scope.state === 'open' ? frame : undefined;
}

export function runInScope<T>(scope: TransactionScope, fn: () => Promise<T>): Promise<T> {
  return frameStorage.run({ scope, rolledBack: false }, fn);
}

/**
 * Runs `open` in a child frame and marks that frame when `open()` rejects.
 * `open` must start the savepoint itself: postgres.js also rolls a savepoint
 * back AFTER its callback returned, when the callback caught a failed statement.
 * With no frame around it, it only runs `open`.
 *
 * One chained `then`, not `async` and not a second handler beside the caller's:
 * the first adds a line to every stack trace of the work (V8 keeps ten), the
 * second makes V8 stop before the caller.
 */
export function runInSavepointFrame<T>(open: () => Promise<T>): Promise<T> {
  const parent = currentFrame();
  if (!parent) return open();
  const frame: Frame = { scope: parent.scope, parent, rolledBack: false };
  return frameStorage.run(frame, open).then((value) => {
    frame.released = true;
    reportEnd(frame);
    return value;
  }, (err: unknown) => {
    frame.rolledBack = true;
    reportEnd(frame);
    throw err;
  });
}

/** Bookkeeping must never change how a savepoint ends for its caller. */
function reportEnd(frame: Frame): void {
  try {
    frame.onEnd?.();
  } catch (err) {
    console.error('[db] the end of a savepoint could not be recorded:', err);
  }
}

export function exitScope<T>(fn: () => T): T {
  return frameStorage.exit(fn);
}

/** How many frames from this one up to the transaction have rolled back. */
export function countRolledBackFrames(frame: Frame): number {
  let count = 0;
  for (let at: Frame | undefined = frame; at; at = at.parent) if (at.rolledBack) count += 1;
  return count;
}

/** True when this savepoint, or one around it, has rolled back. */
export function isFrameRolledBack(frame: Frame): boolean {
  return countRolledBackFrames(frame) > 0;
}

/**
 * What a rejected transaction means for its changes. Before COMMIT was sent
 * they are gone. After that, only an error the SERVER reported proves it, and
 * not one that says the connection or the backend went away. The error name is
 * checked because `EPIPE` also has the shape of a SQLSTATE. In doubt: `unknown`,
 * also for an error that cannot be read. Never throws.
 */
export function classifyNotCommitted(commitReached: boolean, err: unknown): NotSaved {
  if (!commitReached) return 'not_saved';
  try {
    const { name, code } = (err ?? {}) as { name?: unknown; code?: unknown };
    // postgres.js 4: the server answered COMMIT with a rollback.
    if (code === 'TRANSACTION_ROLLED_BACK') return 'not_saved';
    if (name !== 'PostgresError' || typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) return 'unknown';
    return /^(08|57P)/.test(code) || code === '40003' ? 'unknown' : 'not_saved';
  } catch {
    return 'unknown';
  }
}
