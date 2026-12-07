/**
 * `GET /groups/unconverted-saved-filters` (#13184 W2a, contract C10; removed
 * with `saved_filters` in W6b).
 *
 * The caller's saved filters that the conversion job has not converted and
 * will not, as it stands: rows the job's classification refuses (recomputed
 * on read, nothing evaluated), rows whose classification throws
 * (`classification_failed`), and rows whose last conversion attempt failed
 * (`evaluation_failed` or `classification_failed`, from the job's retry state).
 * Org scoping is `GET /filters`'s: the caller's organizations, read through
 * its own context. An optional `orgId` (the organization the web client
 * pins) is honoured as `POST /filters/preview` honours it: a partner or
 * system caller is narrowed to it, and refused 403 `Forbidden` for an
 * organization it cannot access; an organization caller keeps its own
 * organization whatever the parameter says.
 *
 * Bounded: at most `UNCONVERTED_LIST_MAX_ROWS` unconverted rows are examined
 * per request, in (organization, id) order; `truncated` says more exist.
 * `retryStateAvailable` is false when the job's retry state (Redis) could not
 * be read, so rows whose last attempt failed may be missing from `data`.
 */
import type { Context } from 'hono';
import { z } from 'zod';
import { and, asc, inArray, isNull, sql } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import { organizations, savedFilters } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import {
  classificationFailure,
  classifySavedFilter,
  readConversionFailureState,
  redisConversionStateStore,
  type SavedFilterClassification,
  type SavedFilterSkipReason,
} from '../jobs/savedFilterConversion';
import { deviceGroupIdsTaken } from '../services/deviceGroupOwnership';
import { readOrgRuleGroups, type OrgRuleGroup } from '../services/groupFilterRefs';

/** At most this many unconverted rows are examined per request. */
export const UNCONVERTED_LIST_MAX_ROWS = 500;

export const unconvertedSavedFiltersQuerySchema = z.object({
  orgId: z.string().guid().optional(),
});

export interface UnconvertedSavedFilter {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  conditions: unknown;
  reason: SavedFilterSkipReason;
  details: string[];
}

export interface UnconvertedSavedFiltersPage {
  data: UnconvertedSavedFilter[];
  /** More unconverted rows exist than this request examined. */
  truncated: boolean;
  /** False when the job's retry state could not be read (no Redis, or a read failed). */
  retryStateAvailable: boolean;
}

type ListAuth = Pick<AuthContext, 'scope' | 'orgId' | 'accessibleOrgIds' | 'canAccessOrg'>;

function callerOrgIds(auth: ListAuth): string[] | null {
  if (auth.scope === 'organization') return auth.orgId ? [auth.orgId] : [];
  if (auth.scope === 'partner') return auth.accessibleOrgIds ?? [];
  return null;
}

/**
 * The organizations to list, or `forbidden` for a pinned organization the
 * caller cannot access (the pinned-org check of `POST /filters/preview`). An
 * organization caller always gets its own organization.
 */
export function unconvertedListOrgIds(auth: ListAuth, orgId: string | undefined): { orgIds: string[] | null } | { forbidden: true } {
  if (!orgId || auth.scope === 'organization') return { orgIds: callerOrgIds(auth) };
  if (auth.scope === 'partner' && !auth.canAccessOrg(orgId)) return { forbidden: true };
  return { orgIds: [orgId] };
}

/** `orgIds`: from `unconvertedListOrgIds`; null lists every organization (system scope). */
export async function listUnconvertedSavedFilters(orgIds: string[] | null): Promise<UnconvertedSavedFiltersPage> {
  const store = redisConversionStateStore();
  let retryStateAvailable = store !== null;
  if (orgIds && orgIds.length === 0) return { data: [], truncated: false, retryStateAvailable };
  const found = await db.select({
    id: savedFilters.id,
    orgId: savedFilters.orgId,
    name: savedFilters.name,
    description: savedFilters.description,
    conditions: savedFilters.conditions,
    updatedAtRaw: sql<string>`${savedFilters.updatedAt}::text`,
  })
    .from(savedFilters)
    .where(and(isNull(savedFilters.convertedAt), orgIds ? inArray(savedFilters.orgId, orgIds) : undefined))
    .orderBy(asc(savedFilters.orgId), asc(savedFilters.id))
    .limit(UNCONVERTED_LIST_MAX_ROWS + 1);
  const truncated = found.length > UNCONVERTED_LIST_MAX_ROWS;
  const rows = truncated ? found.slice(0, UNCONVERTED_LIST_MAX_ROWS) : found;
  if (rows.length === 0) return { data: [], truncated, retryStateAvailable };

  const orgs = await db.select({ id: organizations.id, partnerId: organizations.partnerId }).from(organizations)
    .where(inArray(organizations.id, [...new Set(rows.map((row) => row.orgId))]));
  const partnerOf = new Map(orgs.map((org) => [org.id, org.partnerId]));
  // One read for every row: is the id already a device group, of any owner.
  const takenIds = await deviceGroupIdsTaken(rows.map((row) => row.id));
  const rulesByOrg = new Map<string, readonly OrgRuleGroup[]>();

  const listed: UnconvertedSavedFilter[] = [];
  for (const row of rows) {
    const { updatedAtRaw, ...item } = row;
    let orgRules = rulesByOrg.get(row.orgId);
    if (!orgRules) {
      orgRules = await readOrgRuleGroups(row.orgId);
      rulesByOrg.set(row.orgId, orgRules);
    }
    // A savepoint per row, the catch outside it: one row whose classification
    // throws is listed as such and does not fail the request.
    let classification: SavedFilterClassification;
    try {
      classification = await withDbTransaction(() => classifySavedFilter(row, partnerOf.get(row.orgId) ?? null, {
        orgRules, idTaken: takenIds.has(row.id),
      }));
    } catch (error) {
      classification = classificationFailure(error);
    }
    if (!classification.ok) {
      listed.push({ ...item, reason: classification.reason, details: classification.details });
      continue;
    }
    const { failure, available } = await readConversionFailureState(store, row.id, updatedAtRaw);
    if (!available) retryStateAvailable = false;
    if (failure) listed.push({ ...item, reason: failure.reason ?? 'evaluation_failed', details: failure.details });
  }
  return { data: listed, truncated, retryStateAvailable };
}

/** Mounted behind `zValidator('query', unconvertedSavedFiltersQuerySchema)` in `groups.ts`. */
export async function unconvertedSavedFiltersHandler(c: Context) {
  const auth = c.get('auth') as AuthContext;
  const scope = unconvertedListOrgIds(auth, c.req.query('orgId') || undefined);
  if ('forbidden' in scope) return c.json({ error: 'Forbidden' }, 403);
  return c.json(await listUnconvertedSavedFilters(scope.orgIds));
}
