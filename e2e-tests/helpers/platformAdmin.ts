import { setPlatformAdmin } from './patchAdvisoriesSeed';
import { SPEC_LOCK_HOOK_MS, claimSpecLock } from './specLock';

/** See `claimSpecLock` for the time the hook needs. */
export const PLATFORM_ADMIN_HOOK_MS = SPEC_LOCK_HOOK_MS;

/**
 * Makes the seeded admin a platform admin for one spec file and returns what takes it away again. The flag is
 * one value in the database for all workers, so a second file waits until the first is done; otherwise the
 * first to end would take the flag away from the other. It always ends as the seed has it: a run that was
 * killed leaves the flag on, and what was found would keep it so.
 */
export async function claimPlatformAdmin(): Promise<() => void> {
  const unlock = await claimSpecLock('platform-admin');
  const release = () => {
    try {
      setPlatformAdmin(false);
    } finally {
      unlock();
    }
  };
  try {
    setPlatformAdmin(true);
  } catch (err) {
    unlock();
    throw err;
  }
  return release;
}
