/**
 * The full-partner gate for the partner-side management of one
 * organization's members (#12683 spec D1).
 *
 * `routes/users.ts` has the same rule as a router-wide `use('*')`, with a
 * skip when `auth.accessibleOrgIds` is not an array and an allowlist of
 * self-service routes. This middleware has neither: every route it guards
 * acts on other people's accounts, and the rule is the stricter one
 * `resolveUserDirectoryScope` already applies to the identity AI tools.
 *
 * `lockFullPartnerCaller` is the same rule re-read inside a write
 * transaction, so a concurrent downgrade or role change of the caller cannot
 * race the write.
 */
import type { Context, MiddlewareHandler, Next } from 'hono';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { partnerUsers } from '../db/schema';
import { FULL_PARTNER_ACCESS_REQUIRED, hasFullPartnerMembership } from '../services/userDirectory';

export function requireFullPartnerMembership(): MiddlewareHandler {
  return async (c: Context, next: Next) => {
    const auth = c.get('auth');
    if (!auth || auth.scope !== 'partner' || !auth.partnerId) {
      return c.json({ error: 'Partner context required' }, 403);
    }
    if (!(await hasFullPartnerMembership(auth))) {
      return c.json({ error: FULL_PARTNER_ACCESS_REQUIRED }, 403);
    }
    return next();
  };
}

/** The caller the gate and the permission checks saw. */
export interface FullPartnerCaller {
  userId: string;
  partnerId: string;
  /**
   * The role `requirePermission` resolved (`permissions.roleId`), which the
   * ceiling and rank checks used. It can come from the permission cache.
   */
  roleId: string;
}

/** The caller's membership no longer matches the one the checks used. */
export class FullPartnerCallerChangedError extends Error {
  constructor() {
    super('Your access changed while this request ran; retry');
  }
}

type Tx = Pick<typeof db, 'select'>;

/**
 * Lock the caller's own `partner_users` row `FOR SHARE` inside the write
 * transaction and require it to still be a full-access membership on the role
 * the checks used. `FOR SHARE` is enough: the transaction never writes this
 * row, and a concurrent change to it now waits for the write to commit.
 * Runs first in each write transaction: the caller's membership, then the
 * target's membership, then the target's `users` row.
 */
export async function lockFullPartnerCaller(tx: Tx, caller: FullPartnerCaller): Promise<void> {
  const [row] = await tx
    .select({ orgAccess: partnerUsers.orgAccess, roleId: partnerUsers.roleId })
    .from(partnerUsers)
    .where(and(eq(partnerUsers.userId, caller.userId), eq(partnerUsers.partnerId, caller.partnerId)))
    .limit(1)
    .for('share');
  if (!row || row.orgAccess !== 'all' || row.roleId !== caller.roleId) {
    throw new FullPartnerCallerChangedError();
  }
}
