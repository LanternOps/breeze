/**
 * The saved filter conversion's reads of `saved_filters` (#13184 W2a, C7;
 * paged in #13435). The job reads per-organization counts first, then each
 * organization's unconverted rows a page at a time, so a run reads at most
 * the rows it examines (plus one page), never every unconverted row.
 *
 * The job runs in system scope, where RLS narrows nothing: every read here is
 * filtered by organization in the query itself.
 */
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { organizationUsers, organizations, savedFilters, users } from '../db/schema';
import type { SavedFilterRow } from './savedFilterConversion';

/** One organization with unconverted rows, and the counts the report states for it. */
export interface UnconvertedOrgSummary {
  orgId: string;
  partnerId: string;
  orgStatus: string;
  orgDeletedAt: Date | null;
  /** Its unconverted rows. */
  rows: number;
  /** Of those, rows created by a partner user (ruling 11). */
  partnerUserRows: number;
  /** Of those, rows created by a user restricted to some sites in this organization (ruling 10). */
  siteRestrictedRows: number;
}

/** Keyset bounds of a page, in id order: ids after `after` and up to `upTo` (each null for no bound). */
export interface UnconvertedPageBounds {
  after: string | null;
  upTo: string | null;
}

// Built per call, not at import: a module that only imports this one never touches the schema.
const createdByPartnerUser = () => sql`(${users.id} IS NOT NULL AND ${users.orgId} IS NULL)`;
const createdBySiteRestrictedUser = () => sql`EXISTS (
  SELECT 1 FROM ${organizationUsers}
   WHERE ${organizationUsers.userId} = ${savedFilters.createdBy}
     AND ${organizationUsers.orgId} = ${savedFilters.orgId}
     AND cardinality(${organizationUsers.siteIds}) > 0)`;

/** Organizations with unconverted rows, in id order, with their counts; and the count of converted rows. */
export async function readUnconvertedSummary(orgIds: string[] | undefined): Promise<{ orgs: UnconvertedOrgSummary[]; alreadyConverted: number }> {
  const orgFilter = orgIds ? inArray(savedFilters.orgId, orgIds) : undefined;
  return withSystemDbAccessContext(async () => {
    const orgs = await db.select({
      orgId: savedFilters.orgId,
      partnerId: organizations.partnerId,
      orgStatus: sql<string>`${organizations.status}::text`,
      orgDeletedAt: organizations.deletedAt,
      rows: sql<number>`count(*)::int`,
      partnerUserRows: sql<number>`(count(*) FILTER (WHERE ${createdByPartnerUser()}))::int`,
      siteRestrictedRows: sql<number>`(count(*) FILTER (WHERE ${createdBySiteRestrictedUser()}))::int`,
    })
      .from(savedFilters)
      .innerJoin(organizations, eq(organizations.id, savedFilters.orgId))
      .leftJoin(users, eq(users.id, savedFilters.createdBy))
      .where(and(isNull(savedFilters.convertedAt), orgFilter))
      .groupBy(savedFilters.orgId, organizations.partnerId, organizations.status, organizations.deletedAt)
      .orderBy(asc(savedFilters.orgId));
    const [converted] = await db.select({ count: sql<number>`count(*)::int` }).from(savedFilters)
      .where(and(isNotNull(savedFilters.convertedAt), orgFilter));
    return {
      orgs: orgs.map((org) => ({ ...org, rows: Number(org.rows), partnerUserRows: Number(org.partnerUserRows), siteRestrictedRows: Number(org.siteRestrictedRows) })),
      alreadyConverted: Number(converted?.count ?? 0),
    };
  }, 'savedFilterConversion.summary');
}

/** Up to `limit` unconverted rows of one organization within `bounds`, in id order. */
export async function readUnconvertedPage(orgId: string, bounds: UnconvertedPageBounds, limit: number): Promise<SavedFilterRow[]> {
  return withSystemDbAccessContext(() => db.select({
    id: savedFilters.id,
    orgId: savedFilters.orgId,
    name: savedFilters.name,
    description: savedFilters.description,
    conditions: savedFilters.conditions,
    createdBy: savedFilters.createdBy,
    createdAt: savedFilters.createdAt,
    updatedAt: savedFilters.updatedAt,
    updatedAtRaw: sql<string>`${savedFilters.updatedAt}::text`,
  })
    .from(savedFilters)
    .where(and(
      isNull(savedFilters.convertedAt),
      eq(savedFilters.orgId, orgId),
      bounds.after ? gt(savedFilters.id, bounds.after) : undefined,
      bounds.upTo ? lte(savedFilters.id, bounds.upTo) : undefined,
    ))
    .orderBy(asc(savedFilters.id))
    .limit(limit), 'savedFilterConversion.page');
}

/** Up to `limit` rules of unconverted rows created by partner users, after `after`, in id order (the report's partner-wide count). */
export async function readPartnerUserRulePage(
  orgIds: string[] | undefined,
  after: string | null,
  limit: number,
): Promise<Array<{ id: string; conditions: unknown }>> {
  return withSystemDbAccessContext(() => db.select({ id: savedFilters.id, conditions: savedFilters.conditions })
    .from(savedFilters)
    .innerJoin(users, eq(users.id, savedFilters.createdBy))
    .where(and(
      isNull(savedFilters.convertedAt),
      isNull(users.orgId),
      orgIds ? inArray(savedFilters.orgId, orgIds) : undefined,
      after ? gt(savedFilters.id, after) : undefined,
    ))
    .orderBy(asc(savedFilters.id))
    .limit(limit), 'savedFilterConversion.partnerRules');
}
