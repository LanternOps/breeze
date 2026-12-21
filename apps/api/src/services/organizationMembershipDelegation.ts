import { and, eq, inArray } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { db } from '../db';
import { organizationUsers, sites } from '../db/schema';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface ResolveDelegatedSiteIdsInput {
  inviterUserId: string;
  orgId: string;
  requestedSiteIds?: string[];
  /**
   * A full-partner member inviting into one of the partner's orgs (#12683
   * spec D4). They hold no membership in the org and have no site axis, so
   * there is no inviter row to lock or bound the sites by: omitted
   * `requestedSiteIds` means unrestricted (NULL), given ones are checked
   * against the org, and an empty list is refused (it would create a member
   * who reaches no site; an unrestricted member is written by omitting it).
   * The caller has already checked the full-partner gate and holds its own
   * partner membership lock.
   */
  inviter?: { kind: 'partner'; userId: string; partnerId: string };
}

/**
 * Resolve an invited organization member's site ceiling while holding the
 * inviter membership row lock. `NULL` is the persisted unrestricted sentinel;
 * a restricted inviter can never delegate it.
 */
export async function resolveDelegatedSiteIds(
  tx: Transaction,
  input: ResolveDelegatedSiteIdsInput,
): Promise<string[] | null> {
  if (input.inviter?.kind === 'partner') {
    if (input.requestedSiteIds === undefined) return null;
    const requested = [...new Set(input.requestedSiteIds)];
    if (requested.length === 0) {
      throw new HTTPException(400, { message: 'siteIds must not be empty; omit it for access to every site' });
    }
    return lockOrgSites(tx, input.orgId, requested);
  }

  const [inviterMembership] = await tx
    .select({ siteIds: organizationUsers.siteIds })
    .from(organizationUsers)
    .where(and(
      eq(organizationUsers.userId, input.inviterUserId),
      eq(organizationUsers.orgId, input.orgId),
    ))
    .limit(1)
    .for('update');

  if (!inviterMembership) {
    throw new HTTPException(403, { message: 'Current organization membership required' });
  }

  const inviterSiteIds = inviterMembership.siteIds;
  const requested = input.requestedSiteIds === undefined
    ? (inviterSiteIds === null ? null : [...new Set(inviterSiteIds)])
    : [...new Set(input.requestedSiteIds)];

  if (requested === null) return null;

  if (inviterSiteIds !== null) {
    const allowed = new Set(inviterSiteIds);
    if (requested.some((siteId) => !allowed.has(siteId))) {
      throw new HTTPException(403, { message: 'Cannot grant site access beyond the inviter scope' });
    }
  }

  if (requested.length === 0) return [];

  return lockOrgSites(tx, input.orgId, requested);
}

/**
 * Hold key-share locks through membership insertion so validation and the
 * delegated array refer to the same live organization/site relationship.
 */
async function lockOrgSites(tx: Transaction, orgId: string, requested: string[]): Promise<string[]> {
  const validSites = await tx
    .select({ id: sites.id })
    .from(sites)
    .where(and(eq(sites.orgId, orgId), inArray(sites.id, requested)))
    .for('key share');
  if (validSites.length !== requested.length) {
    throw new HTTPException(400, { message: 'Every delegated site must belong to the organization' });
  }

  return requested;
}
