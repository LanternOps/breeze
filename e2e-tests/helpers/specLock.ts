import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AUTH_DIR } from '../auth-state';

/** A holder keeps it for its whole file, which takes minutes when its tests need their time. */
const WAIT_MS = 600_000;
/** Time for a hook that claims a lock: longer than the wait, so that the wait ends first and says why. */
export const SPEC_LOCK_HOOK_MS = WAIT_MS + 30_000;

/**
 * Holds something that all workers share and only one spec file may use at a time (`name`), and returns what
 * gives it back. A second file waits here until the first is done. One lock file for each run (the workers of
 * a run have one parent), so that a killed run leaves no lock in the way.
 *
 * Call it in `beforeAll` after `test.setTimeout(SPEC_LOCK_HOOK_MS)`: a hook has the 30 s of the config
 * otherwise, and `describe.configure({ timeout })` does not reach it.
 */
export async function claimSpecLock(name: string): Promise<() => void> {
  const lock = path.join(AUTH_DIR, `${name}-${process.ppid}.lock`);
  mkdirSync(AUTH_DIR, { recursive: true });
  const until = Date.now() + WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' });
      return () => rmSync(lock, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (Date.now() > until) throw new Error(`another spec still holds "${name}" (${lock})`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}
