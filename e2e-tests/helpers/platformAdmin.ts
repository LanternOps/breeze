import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AUTH_DIR } from '../auth-state';
import { setPlatformAdmin } from './patchAdvisoriesSeed';

const LOCK = path.join(AUTH_DIR, 'platform-admin.lock');

/** True when the worker that wrote the lock is gone (a killed run leaves its file behind). */
function isStale(): boolean {
  try {
    process.kill(Number(readFileSync(LOCK, 'utf8')), 0);
    return false;
  } catch (err) {
    // ENOENT: released meanwhile, the next try takes it. EPERM: the process is there.
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Makes the seeded admin a platform admin for one spec file and returns what puts it back. The flag is one
 * value in the database for all workers, so a second file waits here until the first has given it back;
 * otherwise the first to end would take the flag away from the other. Call it in `beforeAll`, and give that
 * hook more time than the other file needs.
 */
export async function claimPlatformAdmin(waitMs = 90_000): Promise<() => void> {
  mkdirSync(AUTH_DIR, { recursive: true });
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (isStale()) rmSync(LOCK, { force: true });
      else if (Date.now() > until) throw new Error(`another spec still holds the platform admin flag (${LOCK})`);
      else await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  let before: boolean;
  try {
    before = setPlatformAdmin(true);
  } catch (err) {
    rmSync(LOCK, { force: true });
    throw err;
  }
  return () => {
    try {
      setPlatformAdmin(before);
    } finally {
      rmSync(LOCK, { force: true });
    }
  };
}
