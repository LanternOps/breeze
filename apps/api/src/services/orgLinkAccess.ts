import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { organizations } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { UNASSIGNED_POOL_ORG_TYPE } from './unassignedPool/orgType';

export type OrgLinkCaller = Pick<AuthContext, 'scope' | 'partnerId' | 'accessibleOrgIds' | 'partnerOrgAccess'>;

/**
 * Of `orgIds`, the organizations the caller's own access leaves out: orgs
 * outside a partner member's selected organizations, an organization that has
 * blocked the caller's OAuth client, or any org other than an org-scope
 * caller's own.
 *
 * A caller with all-organization partner access is NOT cut off from its
 * partner's inactive organizations (suspended, churned, soft-deleted, the
 * unassigned holding org): those are missing from `accessibleOrgIds` only
 * because of the org's lifecycle, and such a caller keeps managing links to
 * them exactly as before. For that caller an org is cut off only when it would
 * be in the all-org list (same filter as computeAccessibleOrgIds) yet is not.
 *
 * Used for partner-wide link rows whose absence means "every organization"
 * (ticket form allowlists), where row-level security cannot tell the two
 * cases apart. Returns an empty set for system scope.
 */
export async function orgIdsOutsideCallerAccess(caller: OrgLinkCaller, orgIds: readonly string[]): Promise<Set<string>> {
  if (caller.accessibleOrgIds === null) return new Set();
  const accessible = new Set(caller.accessibleOrgIds);
  const candidates = Array.from(new Set(orgIds)).filter((id) => !accessible.has(id));
  if (candidates.length === 0) return new Set();
  if (caller.scope !== 'partner' || caller.partnerOrgAccess !== 'all' || !caller.partnerId) {
    return new Set(candidates);
  }
  const partnerId = caller.partnerId;
  const activeRows = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ id: organizations.id })
        .from(organizations)
        .where(
          and(
            inArray(organizations.id, candidates),
            eq(organizations.partnerId, partnerId),
            inArray(organizations.status, ['active', 'trial']),
            ne(organizations.type, UNASSIGNED_POOL_ORG_TYPE),
            isNull(organizations.deletedAt),
          ),
        ),
    ),
  );
  return new Set(activeRows.map((r) => r.id));
}
