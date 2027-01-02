import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AUTH_DIR } from '../auth-state';
import { setPlatformAdmin } from './patchAdvisoriesSeed';

/** One file for each run (the workers of a run have one parent), so that a killed run leaves no lock in the way. */
const LOCK = path.join(AUTH_DIR, `platform-admin-${process.ppid}.lock`);

/**
 * Makes the seeded admin a platform admin for one spec file and returns what takes it away again. The flag is
 * one value in the database for all workers, so a second file waits here until the first is done; otherwise
 * the first to end would take the flag away from the other. It always ends as the seed has it: a run that was
 * killed leaves the flag on, and what was found would keep it so.
 *
 * Call it in `beforeAll` after `test.setTimeout(PLATFORM_ADMIN_HOOK_MS)`: a hook has the 30 s of the config
 * otherwise, and `describe.configure({ timeout })` does not reach it.
 */
export async function claimPlatformAdmin(): Promise<() => void> {
  mkdirSync(AUTH_DIR, { recursive: true });
  const until = Date.now() + WAIT_MS;
  for (;;) {
    try {
      writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (Date.now() > until) throw new Error(`another spec still holds the platform admin flag (${LOCK})`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  const release = () => {
    try {
      setPlatformAdmin(false);
    } finally {
      rmSync(LOCK, { force: true });
    }
  };
  try {
    setPlatformAdmin(true);
  } catch (err) {
    rmSync(LOCK, { force: true });
    throw err;
  }
  return release;
}

const WAIT_MS = 120_000;
/** Longer than the wait, so that the wait ends first and says why. */
export const PLATFORM_ADMIN_HOOK_MS = WAIT_MS + 30_000;
