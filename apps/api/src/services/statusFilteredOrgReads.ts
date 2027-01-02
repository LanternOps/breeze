/**
 * Explicit reads of organizations whose status sits OUTSIDE the board's
 * default visible set (active/trial) — the `status` filter of
 * `GET /orgs/organizations` (#16016).
 *
 * The same reason `archivedOrgReads.ts` exists: `computeAccessibleOrgIds`
 * allowlists `active|trial`, so a suspended (or churned/offboarding) org is
 * outside `auth.accessibleOrgIds` AND outside the request's own RLS context.
 * Folding a recomputed id list into the paginated query therefore still
 * returns nothing — the request context's row security filters the suspended
 * row out again. These helpers read the rows under a system context instead,
 * the way the archived block of the same handler reads archived ones.
 *
 * The boundary is `resolvePartnerOrgReach` (the caller's own membership,
 * re-read under system context): `all` reaches every org of the caller's
 * partner, `selected` only the ids in its selection, and `none`/an unresolved
 * membership fails closed to nothing — never "every org of the partner".
 */
import { and, eq, ilike, inArray, isNull, ne, sql, type SQL } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { devices, organizations, partners } from '../db/schema';
import { escapeLike } from '../utils/sql';
import { buildOrganizationListQuery } from '../routes/orgs.listQuery';
import { notHiddenOrgType } from './unassignedPool/visibility';
import { resolvePartnerOrgReach, type PartnerOrgSelectionAuth } from './partnerOrgSelection';

type OrgRow = typeof organizations.$inferSelect;
type OrgStatusValue = OrgRow['status'];

export interface StatusFilteredOrgScope {
  kind: 'partner' | 'partnerSelection';
  partnerId: string;
  /** The 'selected' member's raw org_ids; empty is an explicit impossible predicate. */
  orgIds?: string[];
}

/**
 * The caller's reach, turned into the row predicate of the status read.
 * `none` never reaches here — the handler answers empty before calling.
 */
function statusScopeCondition(scope: StatusFilteredOrgScope): SQL | undefined {
  if (scope.kind === 'partner') return eq(organizations.partnerId, scope.partnerId);
  // An empty selection is an explicit impossible predicate, never `undefined`:
  // a `where(undefined)` left behind by a future edit would select every
  // partner's orgs (the same rule `partnerCondition` in archivedOrgReads pins).
  if (!scope.orgIds || scope.orgIds.length === 0) return sql`false`;
  return and(eq(organizations.partnerId, scope.partnerId), inArray(organizations.id, scope.orgIds));
}

function searchCondition(search: string | undefined): SQL | undefined {
  const trimmed = search?.trim();
  return trimmed ? ilike(organizations.name, `%${escapeLike(trimmed)}%`) : undefined;
}

/**
 * The partner's preferred organization order, soft-fail: a broken settings
 * read must not blank the list, so the order falls back to createdAt like the
 * live query does when it cannot load the settings.
 */
async function loadPartnerOrder(partnerId: string): Promise<string[] | undefined> {
  try {
    const [row] = await db
      .select({ settings: partners.settings })
      .from(partners)
      .where(and(eq(partners.id, partnerId), isNull(partners.deletedAt)))
      .limit(1);
    return (row?.settings as { organizationOrder?: string[] } | undefined)?.organizationOrder;
  } catch (err) {
    console.error('[statusFilteredOrgReads] Failed to load partner settings for org ordering', {
      partnerId,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * The status-filtered page for a partner-scope caller, read under a system
 * context: count, the ordered page, and the page's device counts (removed
 * devices excluded, the same rule as the live list — one payload must not
 * count devices two ways). Pagination and ordering are the live query's own
 * (`buildOrganizationListQuery`), so the board walks pages identically.
 */
export async function listStatusFilteredOrgs(input: {
  scope: StatusFilteredOrgScope;
  statuses: readonly OrgStatusValue[];
  search?: string | undefined;
  limit: number;
  offset: number;
}): Promise<{ orgs: Array<OrgRow & { deviceCount: number }>; total: number }> {
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const conditions = and(
        statusScopeCondition(input.scope),
        inArray(organizations.status, [...input.statuses]),
        isNull(organizations.deletedAt),
        notHiddenOrgType(),
        searchCondition(input.search),
      );
      const [countRow] = await db
        .select({ count: sql<number>`count(*)` })
        .from(organizations)
        .where(conditions);
      const total = Number(countRow?.count ?? 0);
      if (total === 0) return { orgs: [], total: 0 };

      const preferredOrder = await loadPartnerOrder(input.scope.partnerId);
      const rows = await buildOrganizationListQuery({
        conditions,
        limit: input.limit,
        offset: input.offset,
        preferredOrder,
      });
      const pageOrgIds = rows.map((org) => org.id);
      const deviceCounts = pageOrgIds.length
        ? await db
            .select({ orgId: devices.orgId, count: sql<number>`count(*)` })
            .from(devices)
            .where(and(inArray(devices.orgId, pageOrgIds), ne(devices.status, 'decommissioned')))
            .groupBy(devices.orgId)
        : [];
      const deviceCountByOrgId = new Map(deviceCounts.map((row) => [row.orgId, Number(row.count)]));
      return {
        orgs: rows.map((row) => ({ ...row, deviceCount: deviceCountByOrgId.get(row.id) ?? 0 })),
        total,
      };
    }),
  );
}

/**
 * The status read's scope for one caller, or null when the caller reaches
 * nothing under the status filter ('none' access, or an unresolved
 * membership). Mirrors `resolveArchivedOrgScope`'s partner half: partner
 * ownership is pinned to the caller's VERIFIED partner id, never client input.
 */
export async function resolveStatusFilteredOrgScope(
  auth: Pick<PartnerOrgSelectionAuth, 'scope' | 'partnerId' | 'partnerOrgAccess' | 'user'>,
): Promise<StatusFilteredOrgScope | null> {
  if (auth.scope !== 'partner' || !auth.partnerId) return null;
  const reach = await resolvePartnerOrgReach(auth);
  if (reach.kind === 'allOfPartner') return { kind: 'partner', partnerId: auth.partnerId };
  if (reach.kind === 'selection') return { kind: 'partnerSelection', partnerId: auth.partnerId, orgIds: reach.orgIds };
  return null;
}