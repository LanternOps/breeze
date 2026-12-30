/**
 * What a sign-out means for the person's direct (WebRTC) desktops.
 *
 * Such a desktop runs between viewer and agent, and only the revocation lease
 * (remoteRevocationLease.ts) can end it. The lease does not compare auth_epoch,
 * because the console signs an idle technician out by itself while they may be
 * working in the desktop. So a sign-out the person asked for leaves its own
 * record, users.signed_out_auth_epoch: every desktop opened from that sign-in or
 * an older one ends.
 *
 * The record names a sign-in, not a time. A desktop opened after signing in
 * again carries a newer auth_epoch and is never reached, whatever arrives late
 * or twice.
 */
import { and, eq, gt, isNull, lt, or } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { users } from '../db/schema/users';
import type { Tx } from './authLifecycle';
import { terminateSignedOutDesktops } from './remoteSessionTeardown';
import { captureException } from './sentry';

/**
 * Record that the person ended the sign-in `authEpoch` themselves. Returns
 * whether this call recorded something new.
 *
 * Only a sign-in that is over can be recorded: with the current one, desktops
 * opened from it later would end as well. In the transaction of the sign-out,
 * call it after the epoch was advanced. The value never goes down.
 */
export async function recordDeliberateSignOut(
  tx: Pick<Tx, 'update'>,
  userId: string,
  authEpoch: number,
): Promise<boolean> {
  const recorded = await tx
    .update(users)
    .set({ signedOutAuthEpoch: authEpoch })
    .where(and(
      eq(users.id, userId),
      gt(users.authEpoch, authEpoch),
      or(isNull(users.signedOutAuthEpoch), lt(users.signedOutAuthEpoch, authEpoch)),
    ))
    .returning({ id: users.id });
  return recorded.length > 0;
}

/**
 * The person pressed "Sign out", but their sign-in was already over: another tab
 * or the inactivity sign-out was first. There is nothing left to sign out of,
 * the desktops still have to end. False when nothing new was recorded, which
 * includes a sign-in that is in fact still current.
 */
export async function recordLateDeliberateSignOut(userId: string, authEpoch: number): Promise<boolean> {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(() => recordDeliberateSignOut(db as unknown as Tx, userId, authEpoch)));
}

/**
 * End the recorded desktops now. The sign-out does not wait for it: stopping a
 * stream waits for the device's answer, and a desktop this misses ends at its
 * next lease renewal.
 */
export function endSignedOutDesktops(userId: string): void {
  void (async () => terminateSignedOutDesktops(userId))().catch((err: unknown) => {
    console.error(`[auth] Ending the desktops of user ${userId} after a sign-out failed:`, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
  });
}
