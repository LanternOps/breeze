import { eq } from 'drizzle-orm';
import { db } from '../db';
import { users } from '../db/schema/users';
import { canAccessOrg, canAccessSite, getUserPermissions, hasPermission, type Permission } from './permissions';

/**
 * The email of the staff member who created a billing document (quote,
 * agreement request), but only while that person could still open it today.
 * Returns null otherwise, and the caller falls back to the partner billing
 * inbox.
 *
 * "Could still open it" is the same check the staff routes apply, not a new
 * rule: the account is `active`; `getUserPermissions` resolves a membership
 * for the document's partner (or, where the document's routes admit
 * organization users, its organization); that membership's scope is one the
 * routes admit; `canAccessOrg` covers the document's organization; a
 * site-restricted membership covers its site; and the role grants the
 * routes' read permission.
 *
 * Read fresh (`bypassCache`): this runs once per customer outcome, and the
 * answer is about who should receive customer business detail now.
 *
 * The caller owns the DB context (a system context: the creator's membership
 * rows are on the partner axis).
 */
export async function resolveCreatorNotifyEmail(input: {
  userId: string | null | undefined;
  partnerId: string;
  orgId: string;
  /** Pass for a document that carries a site; `null` is an org-level document. */
  siteId?: string | null;
  /** The read permission the document's staff routes require. */
  permission: Permission;
  /** The scopes the document's staff routes admit. */
  scopes: ReadonlyArray<'partner' | 'organization'>;
}): Promise<string | null> {
  if (!input.userId) return null;
  const [creator] = await db.select({ email: users.email, status: users.status })
    .from(users).where(eq(users.id, input.userId)).limit(1);
  const email = creator?.email?.trim();
  if (!email || creator?.status !== 'active') return null;

  const perms = await getUserPermissions(
    input.userId,
    input.scopes.includes('organization')
      ? { partnerId: input.partnerId, orgId: input.orgId }
      : { partnerId: input.partnerId },
    { bypassCache: true },
  );
  if (!perms) return null;
  if (perms.scope === 'system' || !input.scopes.includes(perms.scope)) return null;
  if (perms.scope === 'partner' && perms.partnerId !== input.partnerId) return null;
  if (!canAccessOrg(perms, input.orgId)) return null;
  if (input.siteId !== undefined && perms.allowedSiteIds !== undefined) {
    // Mirrors the route site guard: a restricted member never sees an org-level document.
    if (!input.siteId || !canAccessSite(perms, input.siteId)) return null;
  }
  if (!hasPermission(perms, input.permission.resource, input.permission.action)) return null;
  return email;
}
