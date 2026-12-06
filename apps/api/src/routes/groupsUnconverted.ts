/**
 * `GET /groups/unconverted-saved-filters` (#13184 W2a, contract C10; removed
 * with `saved_filters` in W6b).
 *
 * The caller's saved filters that the conversion job has not converted and
 * will not, as it stands: rows the job's classification refuses (recomputed
 * on read, nothing evaluated), and rows whose last conversion failed
 * evaluation (`evaluation_failed`, from the job's retry state). Org scoping is
 * `GET /filters`'s: the caller's organizations, read through its own context.
 */
import type { Context } from 'hono';
import { and, asc, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db';
import { organizations, savedFilters } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import {
  classifySavedFilter,
  readConversionFailure,
  redisConversionStateStore,
  type SavedFilterSkipReason,
} from '../jobs/savedFilterConversion';

export interface UnconvertedSavedFilter {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  conditions: unknown;
  reason: SavedFilterSkipReason;
  details: string[];
}

function callerOrgIds(auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds'>): string[] | null {
  if (auth.scope === 'organization') return auth.orgId ? [auth.orgId] : [];
  if (auth.scope === 'partner') return auth.accessibleOrgIds ?? [];
  return null;
}

export async function listUnconvertedSavedFilters(auth: Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds'>): Promise<UnconvertedSavedFilter[]> {
  const orgIds = callerOrgIds(auth);
  if (orgIds && orgIds.length === 0) return [];
  const rows = await db.select({
    id: savedFilters.id,
    orgId: savedFilters.orgId,
    name: savedFilters.name,
    description: savedFilters.description,
    conditions: savedFilters.conditions,
    updatedAtRaw: sql<string>`${savedFilters.updatedAt}::text`,
  })
    .from(savedFilters)
    .where(and(isNull(savedFilters.convertedAt), orgIds ? inArray(savedFilters.orgId, orgIds) : undefined))
    .orderBy(asc(savedFilters.orgId), asc(savedFilters.id));
  if (rows.length === 0) return [];

  const orgs = await db.select({ id: organizations.id, partnerId: organizations.partnerId }).from(organizations)
    .where(inArray(organizations.id, [...new Set(rows.map((row) => row.orgId))]));
  const partnerOf = new Map(orgs.map((org) => [org.id, org.partnerId]));
  const store = redisConversionStateStore();

  const listed: UnconvertedSavedFilter[] = [];
  for (const row of rows) {
    const { updatedAtRaw, ...item } = row;
    const classification = await classifySavedFilter(row, partnerOf.get(row.orgId) ?? null);
    if (!classification.ok) {
      listed.push({ ...item, reason: classification.reason, details: classification.details });
      continue;
    }
    const failure = await readConversionFailure(store, row.id, updatedAtRaw);
    if (failure) listed.push({ ...item, reason: 'evaluation_failed', details: failure.details });
  }
  return listed;
}

export async function unconvertedSavedFiltersHandler(c: Context) {
  const auth = c.get('auth') as AuthContext;
  return c.json({ data: await listUnconvertedSavedFilters(auth) });
}
