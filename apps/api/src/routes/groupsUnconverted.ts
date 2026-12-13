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
 * per request, in (organization, id) order; `truncated` says more exist, and
 * `nextCursor` (an opaque keyset position: the last examined organization and
 * id) continues from there. A cursor is only a position: it is applied inside
 * the same organization scoping, so it never reaches another organization.
 * `retryStateAvailable` is false when the job's retry state (Redis) could not
 * be read, so rows whose last attempt failed may be missing from `data`.
 * A classification that fails for a transient reason fails the request rather
 * than answer a partial list that looks complete.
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
  isTransientClassificationError,
  readConversionFailureState,
  redisConversionStateStore,
  type SavedFilterClassification,
  type SavedFilterSkipReason,
} from '../jobs/savedFilterConversion';
import { deviceGroupIdsTakenByAnyOwner } from '../services/deviceGroupOwnership';
import { PG_UUID_REGEX } from '../utils/uuid';
import { orgRuleIndex, readOrgRuleGroups, type OrgRuleIndex } from '../services/groupFilterRefs';
import { storedRuleForResponse } from '../services/deviceGroupFilterShape';

/** At most this many unconverted rows are examined per request. */
export const UNCONVERTED_LIST_MAX_ROWS = 500;

export const unconvertedSavedFiltersQuerySchema = z.object({
  orgId: z.string().guid().optional(),
  /** `nextCursor` of the previous page; a malformed value is a 400 (handler). */
  cursor: z.string().min(1).max(200).optional(),
});

/** A keyset position in the list's (organization, id) order. */
export interface UnconvertedCursor {
  orgId: string;
  id: string;
}

const CURSOR_VERSION = 'v1';

export function encodeUnconvertedCursor(position: UnconvertedCursor): string {
  return Buffer.from(`${CURSOR_VERSION}.${position.orgId}.${position.id}`).toString('base64url');
}

/** The position a cursor made by `encodeUnconvertedCursor` names, or null for anything else. */
export function decodeUnconvertedCursor(cursor: string): UnconvertedCursor | null {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  const parts = Buffer.from(cursor, 'base64url').toString('utf8').split('.');
  if (parts.length !== 3 || parts[0] !== CURSOR_VERSION) return null;
  const [, orgId, id] = parts as [string, string, string];
  if (!PG_UUID_REGEX.test(orgId) || !PG_UUID_REGEX.test(id)) return null;
  const position = { orgId: orgId.toLowerCase(), id: id.toLowerCase() };
  // Only the canonical spelling of a position is a cursor.
  return encodeUnconvertedCursor(position) === cursor ? position : null;
}

export interface UnconvertedSavedFilter {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  /** The stored rule; null when it nests deeper than `MAX_STORED_RULE_DEPTH` (listed `invalid_filter`). */
  conditions: unknown;
  reason: SavedFilterSkipReason;
  details: string[];
}

export interface UnconvertedSavedFiltersPage {
  data: UnconvertedSavedFilter[];
  /** More unconverted rows exist than this request examined. */
  truncated: boolean;
  /** Where the next page starts when `truncated`; null otherwise. */
  nextCursor: string | null;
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

/**
 * `orgIds`: from `unconvertedListOrgIds`; null lists every organization
 * (system scope). `cursor`: start after this position. `maxRows`: the
 * examined bound (`UNCONVERTED_LIST_MAX_ROWS`).
 */
export async function listUnconvertedSavedFilters(
  orgIds: string[] | null,
  options: { cursor?: UnconvertedCursor; maxRows?: number } = {},
): Promise<UnconvertedSavedFiltersPage> {
  const maxRows = options.maxRows ?? UNCONVERTED_LIST_MAX_ROWS;
  const store = redisConversionStateStore();
  let retryStateAvailable = store !== null;
  if (orgIds && orgIds.length === 0) return { data: [], truncated: false, nextCursor: null, retryStateAvailable };
  const after = options.cursor
    ? sql`(${savedFilters.orgId}, ${savedFilters.id}) > (${options.cursor.orgId}::uuid, ${options.cursor.id}::uuid)`
    : undefined;
  const found = await db.select({
    id: savedFilters.id,
    orgId: savedFilters.orgId,
    name: savedFilters.name,
    description: savedFilters.description,
    conditions: savedFilters.conditions,
    updatedAtRaw: sql<string>`${savedFilters.updatedAt}::text`,
  })
    .from(savedFilters)
    .where(and(isNull(savedFilters.convertedAt), orgIds ? inArray(savedFilters.orgId, orgIds) : undefined, after))
    .orderBy(asc(savedFilters.orgId), asc(savedFilters.id))
    .limit(maxRows + 1);
  const truncated = found.length > maxRows;
  const rows = truncated ? found.slice(0, maxRows) : found;
  const last = rows.at(-1);
  const nextCursor = truncated && last ? encodeUnconvertedCursor({ orgId: last.orgId, id: last.id }) : null;
  if (rows.length === 0) return { data: [], truncated, nextCursor, retryStateAvailable };

  const orgs = await db.select({ id: organizations.id, partnerId: organizations.partnerId }).from(organizations)
    .where(inArray(organizations.id, [...new Set(rows.map((row) => row.orgId))]));
  const partnerOf = new Map(orgs.map((org) => [org.id, org.partnerId]));
  // One read for every row: is the id already a device group, of any owner.
  const takenIds = await deviceGroupIdsTakenByAnyOwner(rows.map((row) => row.id));
  // One rule-group read and one reference graph per organization, shared by its rows.
  const indexByOrg = new Map<string, OrgRuleIndex>();

  const listed: UnconvertedSavedFilter[] = [];
  for (const row of rows) {
    const { updatedAtRaw, ...stored } = row;
    // A rule too deep to serialize is listed with its rule as null (`invalid_filter`).
    const item = { ...stored, conditions: storedRuleForResponse(stored.conditions) };
    let orgIndex = indexByOrg.get(row.orgId);
    if (!orgIndex) {
      orgIndex = orgRuleIndex(await readOrgRuleGroups(row.orgId));
      indexByOrg.set(row.orgId, orgIndex);
    }
    // A savepoint per row, the catch outside it: one row whose classification
    // throws deterministically is listed as such and does not fail the
    // request. A transient failure (lock, timeout, lost connection) fails it.
    let classification: SavedFilterClassification;
    try {
      classification = await withDbTransaction(() => classifySavedFilter(row, partnerOf.get(row.orgId) ?? null, {
        orgIndex, idTaken: takenIds.has(row.id),
      }));
    } catch (error) {
      if (isTransientClassificationError(error)) throw error;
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
  return { data: listed, truncated, nextCursor, retryStateAvailable };
}

/** Mounted behind `zValidator('query', unconvertedSavedFiltersQuerySchema)` in `groups.ts`. */
export async function unconvertedSavedFiltersHandler(c: Context) {
  const auth = c.get('auth') as AuthContext;
  const rawCursor = c.req.query('cursor');
  const cursor = rawCursor ? decodeUnconvertedCursor(rawCursor) : undefined;
  if (cursor === null) return c.json({ error: 'Invalid cursor' }, 400);
  const scope = unconvertedListOrgIds(auth, c.req.query('orgId') || undefined);
  if ('forbidden' in scope) return c.json({ error: 'Forbidden' }, 403);
  return c.json(await listUnconvertedSavedFilters(scope.orgIds, { cursor }));
}
