/**
 * The last `users.permissions_epoch` this process read, per user.
 *
 * Triggers advance that column in the same transaction as any change to a
 * membership, a role or a role's grants, so it is the durable version of what
 * the permission cache holds. `authMiddleware` reads the user row on every
 * request and reports the value here; the permission cache compares it with the
 * version an entry was loaded at. That costs no query and does not depend on a
 * message from the process that made the change.
 *
 * No imports: the middleware and the cache both use it.
 */

/** How long a cached right may be used without a fresh look at the epoch. */
export const PERMISSIONS_EPOCH_RECHECK_MS = 30_000;

export interface SeenPermissionsEpoch {
  epoch: number;
  at: number;
}

const MAX_USERS = 20_000;
const seen = new Map<string, SeenPermissionsEpoch>();

/** Report a value just read from Postgres. Anything but a number is ignored. */
export function notePermissionsEpoch(userId: string, epoch: unknown, now = Date.now()): void {
  if (typeof epoch !== 'number' || !Number.isFinite(epoch)) return;
  const previous = seen.get(userId);
  // Two requests can report out of order; the epoch only grows. A lower value
  // counts once the higher one is old (the database went back to an earlier state).
  if (previous && epoch < previous.epoch && now - previous.at <= PERMISSIONS_EPOCH_RECHECK_MS) return;
  if (!previous && seen.size >= MAX_USERS) {
    for (const [id, entry] of seen) {
      if (now - entry.at > PERMISSIONS_EPOCH_RECHECK_MS) seen.delete(id);
    }
  }
  seen.set(userId, { epoch, at: now });
}

export function seenPermissionsEpoch(userId: string): SeenPermissionsEpoch | undefined {
  return seen.get(userId);
}

export function forgetPermissionsEpoch(userId?: string): void {
  if (userId === undefined) seen.clear();
  else seen.delete(userId);
}
