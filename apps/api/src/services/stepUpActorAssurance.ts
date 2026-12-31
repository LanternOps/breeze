import { eq } from 'drizzle-orm';
import type { db } from '../db';
import { users } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import type { StepUpGrantBinding } from './mfaStepUpGrant';

/**
 * Hold the actor's auth state stable until the step-up-gated transaction
 * commits. Factor resets update this row, so a reset that wins the lock
 * invalidates admission; one that follows the lock cannot complete before
 * the write. Shared by every route that consumes a step-up grant inside its
 * write transaction (device maintenance, device move-org); take it as the
 * transaction's FIRST row lock so the lock order is `users` → everything else.
 *
 * Exception, deliberate: the holding-area writers (`assignParkedDevice` and
 * the reattach request, `deviceReattach/requestIntent.ts`) take the partner's
 * holding-area advisory lock and the device rows first and this lock after,
 * so every intent and assignment serializes on the holding area before any
 * user row. That order cannot deadlock with a factor reset, which locks the
 * `users` row alone and never a device row. Do not "fix" those two to lock
 * `users` first.
 *
 * True only when ALL hold: actor active; live epochs equal the grant binding;
 * token epochs equal the live row. Any other answer — including a missing
 * row — is a denial.
 */
export async function lockActorAssurance(
  tx: Pick<typeof db, 'select'>,
  auth: AuthContext,
  binding: StepUpGrantBinding,
): Promise<boolean> {
  const [actor] = await tx.select({
    authEpoch: users.authEpoch,
    mfaEpoch: users.mfaEpoch,
    status: users.status,
  }).from(users).where(eq(users.id, auth.user.id)).limit(1).for('share');
  return actorAssuranceHolds(actor, auth, binding);
}

/**
 * The predicate `lockActorAssurance` applies to the actor row it locked, for a
 * writer that has to take the actor's `users` row in a different lock order
 * (the member move, #12683 spec D6 step 2, locks both people's rows together).
 * The caller must hold a lock on `actor` for the result to stay true.
 */
export function actorAssuranceHolds(
  actor: { authEpoch: number; mfaEpoch: number; status: string } | undefined,
  auth: Pick<AuthContext, 'token'>,
  binding: Pick<StepUpGrantBinding, 'authEpoch' | 'mfaEpoch'>,
): boolean {
  return actor?.status === 'active'
    && actor.authEpoch === binding.authEpoch
    && actor.mfaEpoch === binding.mfaEpoch
    && auth.token?.aep === actor.authEpoch
    && auth.token?.mep === actor.mfaEpoch;
}
