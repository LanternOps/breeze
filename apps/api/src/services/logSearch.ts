import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  lt,
  lte,
  or,
  sql,
  type SQL
} from 'drizzle-orm';

import { db, hasDbAccessContext, withDbTransactionIfHeld } from '../db';
import { lockTimeoutWasChanged, tightenStatementTimeout } from '../db/lockTimeout';
import { isStatementTimeoutError } from '../db/requestStatementTimeout';
import {
  alerts,
  devices,
  deviceEventLogs,
  logCorrelationRules,
  logCorrelations,
  logSearchQueries,
  sites,
  logCorrelationRules as logCorrelationRulesTable,
  type LogCorrelationAffectedDevice,
  type LogCorrelationSampleLog,
  type SavedLogSearchFilters
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { escapeLike } from '../utils/sql';
import { createSourcedAlert } from './alertService';
import { captureException } from './sentry';
import {
  resolveVisibleCategories,
  SENSITIVE_EVENT_LOG_CATEGORY,
} from './eventLogSensitivity';

export type EventLogLevel = 'info' | 'warning' | 'error' | 'critical';
export type EventLogCategory = 'security' | 'hardware' | 'application' | 'system';

export interface LogSearchInput {
  /** One organization of the caller; the route checks the access. Unset = all of them. */
  orgId?: string;
  query?: string;
  timeRange?: {
    start?: string;
    end?: string;
  };
  level?: EventLogLevel[];
  category?: EventLogCategory[];
  source?: string;
  deviceIds?: string[];
  siteIds?: string[];
  /**
   * Site-axis app-layer authz narrowing: when non-null, results are constrained
   * to this device-id set (intersected with any caller-supplied deviceIds). An
   * empty array means the caller has zero in-scope devices. `null`/undefined =
   * unrestricted caller, no narrowing. RLS does NOT enforce the site axis.
   */
  allowedDeviceIds?: string[] | null;
  /** Current site ceiling used by the statement-local device authorization predicate. */
  allowedSiteIds?: string[] | null;
  /**
   * Whether the caller holds `devices:execute` and may read `category:
   * 'security'` rows. Resolved by the caller (route/tool) once per request;
   * defaults to false (no sensitive rows) when omitted.
   */
  canReadSensitiveCategory?: boolean;
  limit?: number;
  offset?: number;
  cursor?: string;
  countMode?: 'exact' | 'estimated' | 'none';
  sortBy?: 'timestamp' | 'level' | 'device';
  sortOrder?: 'asc' | 'desc';
}

export interface LogAggregationInput {
  /** See LogSearchInput.orgId. */
  orgId?: string;
  start?: string;
  end?: string;
  bucket?: 'hour' | 'day';
  groupBy?: 'level' | 'category' | 'source' | 'device';
  level?: EventLogLevel[];
  category?: EventLogCategory[];
  source?: string;
  deviceIds?: string[];
  siteIds?: string[];
  /** Site-axis app-layer authz narrowing (see LogSearchInput.allowedDeviceIds). */
  allowedDeviceIds?: string[] | null;
  allowedSiteIds?: string[] | null;
  /** See LogSearchInput.canReadSensitiveCategory. */
  canReadSensitiveCategory?: boolean;
  limit?: number;
}

export interface LogTrendsInput {
  /** See LogSearchInput.orgId. */
  orgId?: string;
  start?: string;
  end?: string;
  minLevel?: EventLogLevel;
  source?: string;
  deviceIds?: string[];
  siteIds?: string[];
  /** Site-axis app-layer authz narrowing (see LogSearchInput.allowedDeviceIds). */
  allowedDeviceIds?: string[] | null;
  allowedSiteIds?: string[] | null;
  /** See LogSearchInput.canReadSensitiveCategory. */
  canReadSensitiveCategory?: boolean;
  limit?: number;
}

export interface PatternDetectionInput {
  orgId: string;
  pattern: string;
  isRegex?: boolean;
  timeWindowSeconds?: number;
  minDevices?: number;
  minOccurrences?: number;
  sampleLimit?: number;
  /**
   * Site-axis app-layer authz narrowing: when non-null, the correlation scan is
   * constrained to this device-id set. An empty array means the caller has zero
   * in-scope devices (no correlation possible). `null`/undefined = unrestricted.
   * RLS does NOT enforce the site axis.
   */
  allowedDeviceIds?: string[] | null;
  allowedSiteIds?: string[] | null;
}

export interface PatternDetectionResult {
  orgId: string;
  pattern: string;
  firstSeen: Date;
  lastSeen: Date;
  occurrences: number;
  affectedDevices: LogCorrelationAffectedDevice[];
  sampleLogs: LogCorrelationSampleLog[];
  timeWindowSeconds: number;
  minDevices: number;
  minOccurrences: number;
}

export interface PersistedCorrelationResult {
  correlationId: string;
  alertId: string | null;
}

type CorrelationRuleRecord = typeof logCorrelationRulesTable.$inferSelect;

/**
 * Statement-local device authorization predicate for the *site* axis.
 *
 * Returns null for an unrestricted caller (`null`/`undefined` ceiling). The
 * subquery would be tautological for them — `device_event_logs.device_id` is a
 * NOT NULL FK into `devices` and `org_id` is the moveOrg-maintained denormalized
 * copy — but it is not free: `devices` carries a non-LEAKPROOF
 * `breeze_has_org_access` RLS policy, so Postgres cannot fold the probe into an
 * index condition and pays it per candidate row of the largest table in the
 * fleet, unbounded on aggregation/trends/pattern detection. Emit it only when it
 * can actually exclude something.
 */
function currentDeviceAuthorizationCondition(
  allowedSiteIds: string[] | null | undefined,
): SQL | null {
  if (allowedSiteIds === null || allowedSiteIds === undefined) return null;
  const siteCondition = allowedSiteIds.length > 0
    ? sql`and authorized_log_device.site_id in (${sql.join(allowedSiteIds.map((id) => sql`${id}`), sql`, `)})`
    : sql`and false`;
  return sql`exists (
    select 1 from ${devices} as authorized_log_device
    where authorized_log_device.id = ${deviceEventLogs.deviceId}
      and authorized_log_device.org_id = ${deviceEventLogs.orgId}
      ${siteCondition}
  )`;
}

const DEFAULT_TIME_RANGE_MS = 24 * 60 * 60 * 1000;
const ESTIMATED_COUNT_SAMPLE_RANGE_MS = 60 * 60 * 1000;
const MAX_TEXT_PATTERN_LENGTH = 1000;
const MAX_REGEX_PATTERN_LENGTH = 300;
const MAX_REGEX_META_CHARS = 60;
const MAX_REGEX_ALTERNATIONS = 25;

function parseTimeRange(input?: { start?: string; end?: string }): { start: Date; end: Date } {
  const end = input?.end ? new Date(input.end) : new Date();
  const start = input?.start ? new Date(input.start) : new Date(end.getTime() - DEFAULT_TIME_RANGE_MS);

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new Error('Invalid time range. start/end must be valid ISO timestamps.');
  }
  if (start > end) {
    throw new Error('Invalid time range. start must be before end.');
  }

  return { start, end };
}

export interface LogSearchCursor {
  timestamp: Date;
  id: string;
}

export function encodeSearchCursor(cursor: LogSearchCursor): string {
  return Buffer.from(JSON.stringify({
    timestamp: cursor.timestamp.toISOString(),
    id: cursor.id,
  })).toString('base64url');
}

export function decodeSearchCursor(raw: string): LogSearchCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid cursor format.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid cursor format.');
  }

  const timestampRaw = (parsed as Record<string, unknown>).timestamp;
  const id = (parsed as Record<string, unknown>).id;
  const timestamp = typeof timestampRaw === 'string' ? new Date(timestampRaw) : new Date(NaN);
  const uuidLike = typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id);

  if (Number.isNaN(timestamp.getTime()) || !uuidLike) {
    throw new Error('Invalid cursor payload.');
  }

  return { timestamp, id };
}

/**
 * Keyset (`WHERE (ts, id) < (cursor.ts, cursor.id)`) predicate for cursor
 * pagination, in whichever direction the caller sorted.
 *
 * Built from Drizzle's typed comparison helpers on purpose (#3329). The
 * previous hand-written `sql` template interpolated the cursor's `Date`
 * directly, and a bare value inside a `sql` template is wrapped in a `Param`
 * with the *noop* encoder — so the `Date` object reached postgres.js
 * unserialized and its Bind step threw
 * `ERR_INVALID_ARG_TYPE: The "string" argument must be ... Received an
 * instance of Date`. Because every request runs inside `withDbAccessContext`
 * (a postgres.js `begin()` transaction, which re-throws any query error at
 * commit even after the caller handled it), that surfaced as an HTTP 500 for
 * the whole MCP/REST call rather than a tool-level error — i.e. the advertised
 * `nextCursor` could never be used. `lt`/`gt`/`eq` route the value through the
 * column's own encoder, which is what serializes the `Date` for the driver.
 *
 * Cursor timestamps are millisecond-precision, which is lossless here:
 * `device_event_logs.timestamp` is agent-supplied and normalized through
 * `new Date(...)` on ingest (`routes/agents/helpers.ts` `sanitizeTimestamp`),
 * so the column never holds sub-millisecond values.
 */
export function buildLogSearchKeysetCondition(
  cursor: LogSearchCursor,
  sortOrder: 'asc' | 'desc',
): SQL {
  const condition = sortOrder === 'asc'
    ? or(
        gt(deviceEventLogs.timestamp, cursor.timestamp),
        and(eq(deviceEventLogs.timestamp, cursor.timestamp), gt(deviceEventLogs.id, cursor.id)),
      )
    : or(
        lt(deviceEventLogs.timestamp, cursor.timestamp),
        and(eq(deviceEventLogs.timestamp, cursor.timestamp), lt(deviceEventLogs.id, cursor.id)),
      );

  // `or()` is only `undefined` when given no defined operands; both are always
  // defined above. Assert rather than silently dropping the page boundary,
  // which would re-serve page 1 forever.
  if (!condition) {
    throw new Error('Failed to build log search keyset condition.');
  }
  return condition;
}

/**
 * The time range a saved search covers when it runs at `now`. A search saved as
 * "the last N hours", or with a start and no end, moves on with the clock.
 */
export function resolveSavedTimeRange(
  savedFilters: Pick<SavedLogSearchFilters, 'timeRange' | 'lastHours'>,
  now: Date,
): LogSearchInput['timeRange'] {
  if (savedFilters.lastHours !== undefined) {
    return {
      start: new Date(now.getTime() - savedFilters.lastHours * 60 * 60 * 1000).toISOString(),
      end: now.toISOString(),
    };
  }
  if (savedFilters.timeRange?.start && !savedFilters.timeRange.end) {
    return { start: savedFilters.timeRange.start, end: now.toISOString() };
  }
  return savedFilters.timeRange ?? {
    start: new Date(now.getTime() - DEFAULT_TIME_RANGE_MS).toISOString(),
    end: now.toISOString(),
  };
}

export function mergeSavedLogSearchFilters(
  savedFilters: SavedLogSearchFilters,
  requestFilters: LogSearchInput,
  now: Date = new Date(),
): LogSearchInput {
  return {
    query: requestFilters.query ?? savedFilters.query ?? savedFilters.search,
    timeRange: requestFilters.timeRange ?? resolveSavedTimeRange(savedFilters, now),
    level: requestFilters.level ?? savedFilters.level,
    category: requestFilters.category ?? savedFilters.category,
    source: requestFilters.source ?? savedFilters.source,
    deviceIds: requestFilters.deviceIds ?? savedFilters.deviceIds,
    siteIds: requestFilters.siteIds ?? savedFilters.siteIds,
    limit: requestFilters.limit ?? savedFilters.limit,
    offset: requestFilters.offset ?? savedFilters.offset,
    cursor: requestFilters.cursor,
    countMode: requestFilters.countMode ?? savedFilters.countMode,
    sortBy: requestFilters.sortBy ?? savedFilters.sortBy,
    sortOrder: requestFilters.sortOrder ?? savedFilters.sortOrder,
  };
}

/** Exported for unit tests only — see logSearch.test.ts. */
export function buildSearchConditions(
  auth: AuthContext,
  filters: LogSearchInput,
  timeRange: { start: Date; end: Date },
  queryMode: 'tsvector' | 'like'
): SQL[] {
  const conditions: SQL[] = [];

  const orgCondition = auth.orgCondition(deviceEventLogs.orgId);
  if (orgCondition) {
    conditions.push(orgCondition);
  }

  if (filters.orgId) conditions.push(eq(deviceEventLogs.orgId, filters.orgId));

  conditions.push(gte(deviceEventLogs.timestamp, timeRange.start));
  conditions.push(lte(deviceEventLogs.timestamp, timeRange.end));

  if (filters.query && filters.query.trim().length > 0) {
    const query = filters.query.trim();
    if (queryMode === 'tsvector') {
      conditions.push(sql`search_vector @@ websearch_to_tsquery('english', ${query})`);
    } else {
      const pattern = `%${escapeLike(query)}%`;
      conditions.push(sql`(
        ${deviceEventLogs.source} ILIKE ${pattern}
        OR ${deviceEventLogs.message} ILIKE ${pattern}
        OR COALESCE(${deviceEventLogs.eventId}, '') ILIKE ${pattern}
      )`);
    }
  }

  if (filters.level && filters.level.length > 0) {
    conditions.push(inArray(deviceEventLogs.level, filters.level));
  }

  const visibleCategories = resolveVisibleCategories(filters.category, filters.canReadSensitiveCategory === true);
  if (visibleCategories && visibleCategories.length > 0) {
    conditions.push(inArray(deviceEventLogs.category, visibleCategories));
  } else if (!visibleCategories && filters.canReadSensitiveCategory !== true) {
    conditions.push(sql`${deviceEventLogs.category}::text != ${SENSITIVE_EVENT_LOG_CATEGORY}`);
  }

  if (filters.source && filters.source.trim().length > 0) {
    conditions.push(ilike(deviceEventLogs.source, `%${escapeLike(filters.source.trim())}%`));
  }

  if (filters.deviceIds !== undefined) {
    conditions.push(filters.deviceIds.length > 0
      ? inArray(deviceEventLogs.deviceId, filters.deviceIds)
      : sql`false`);
  }

  if (filters.siteIds !== undefined) {
    conditions.push(filters.siteIds.length > 0 ? inArray(devices.siteId, filters.siteIds) : sql`false`);
  }

  // Site-axis app-layer authz narrowing (most-restrictive wins; intersects with
  // any caller-supplied deviceIds above). A restricted caller with zero in-scope
  // devices yields an impossible condition so the query returns no rows.
  if (filters.allowedDeviceIds != null) {
    conditions.push(
      filters.allowedDeviceIds.length > 0
        ? inArray(deviceEventLogs.deviceId, filters.allowedDeviceIds)
        : sql`false`,
    );
  }
  const currentDeviceAuthz = currentDeviceAuthorizationCondition(filters.allowedSiteIds);
  if (currentDeviceAuthz) conditions.push(currentDeviceAuthz);

  return conditions;
}

function resolveSearchOrder(filters: LogSearchInput): Array<SQL> {
  const sortBy = filters.sortBy ?? 'timestamp';
  const sortOrder = filters.sortOrder ?? 'desc';
  const ascDirection = sortOrder === 'asc';

  switch (sortBy) {
    case 'level':
      return [
        ascDirection ? asc(deviceEventLogs.level) : desc(deviceEventLogs.level),
        ascDirection ? asc(deviceEventLogs.timestamp) : desc(deviceEventLogs.timestamp),
        ascDirection ? asc(deviceEventLogs.id) : desc(deviceEventLogs.id),
      ];
    case 'device':
      return [
        ascDirection ? asc(devices.hostname) : desc(devices.hostname),
        ascDirection ? asc(deviceEventLogs.timestamp) : desc(deviceEventLogs.timestamp),
        ascDirection ? asc(deviceEventLogs.id) : desc(deviceEventLogs.id),
      ];
    case 'timestamp':
    default:
      return [
        ascDirection ? asc(deviceEventLogs.timestamp) : desc(deviceEventLogs.timestamp),
        ascDirection ? asc(deviceEventLogs.id) : desc(deviceEventLogs.id),
      ];
  }
}

function isMissingSearchVectorError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  return msg.includes('search_vector') && msg.includes('does not exist');
}

async function runFleetSearch(
  auth: AuthContext,
  filters: LogSearchInput,
  queryMode: 'tsvector' | 'like'
): Promise<{
  results: Array<{
    log: typeof deviceEventLogs.$inferSelect;
    device: {
      id: string;
      hostname: string;
      displayName: string | null;
      siteId: string;
    } | null;
    site: {
      id: string;
      name: string;
    } | null;
  }>;
  total: number | null;
  totalMode: 'exact' | 'estimated' | 'none';
  limit: number;
  offset: number;
  hasMore: boolean;
  nextCursor: string | null;
}> {
  const timeRange = parseTimeRange(filters.timeRange);
  const limit = Math.min(Math.max(1, Number(filters.limit) || 100), 1000);
  const offset = Math.max(0, Number(filters.offset) || 0);
  const countMode = filters.countMode ?? 'exact';
  const sortBy = filters.sortBy ?? 'timestamp';
  const sortOrder = filters.sortOrder ?? 'desc';
  const usingCursor = Boolean(filters.cursor);

  if (usingCursor && sortBy !== 'timestamp') {
    throw new Error('Cursor pagination is only supported when sortBy=timestamp.');
  }

  const baseConditions = buildSearchConditions(auth, filters, timeRange, queryMode);
  const pageConditions = [...baseConditions];

  if (filters.cursor) {
    pageConditions.push(
      buildLogSearchKeysetCondition(decodeSearchCursor(filters.cursor), sortOrder),
    );
  }

  const whereCondition = and(...pageConditions);
  const baseWhereCondition = and(...baseConditions);
  const orderBy = resolveSearchOrder(filters);
  const rowsQuery = db
    .select({
      log: deviceEventLogs,
      device: {
        id: devices.id,
        hostname: devices.hostname,
        displayName: devices.displayName,
        siteId: devices.siteId,
      },
      site: {
        id: sites.id,
        name: sites.name,
      }
    })
    .from(deviceEventLogs)
    .leftJoin(devices, eq(deviceEventLogs.deviceId, devices.id))
    .leftJoin(sites, eq(devices.siteId, sites.id))
    .where(whereCondition)
    .orderBy(...orderBy)
    .limit(limit + 1);

  const rows = usingCursor
    ? await rowsQuery
    : await rowsQuery.offset(offset);

  const hasMore = rows.length > limit;
  const results = hasMore ? rows.slice(0, limit) : rows;

  let nextCursor: string | null = null;
  if (hasMore && sortBy === 'timestamp' && results.length > 0) {
    const tail = results[results.length - 1]!;
    nextCursor = encodeSearchCursor({
      timestamp: tail.log.timestamp,
      id: tail.log.id,
    });
  }

  const countBaseQuery = () => db
    .select({ count: sql<number>`count(*)` })
    .from(deviceEventLogs)
    .leftJoin(devices, eq(deviceEventLogs.deviceId, devices.id))
    .where(baseWhereCondition);

  const estimateCount = async (): Promise<number> => {
    const totalRangeMs = Math.max(1, timeRange.end.getTime() - timeRange.start.getTime());
    const sampleRangeMs = Math.min(totalRangeMs, ESTIMATED_COUNT_SAMPLE_RANGE_MS);
    const sampleTimeRange = {
      start: new Date(timeRange.end.getTime() - sampleRangeMs),
      end: timeRange.end,
    };
    const sampleConditions = buildSearchConditions(auth, filters, sampleTimeRange, queryMode);
    const sampleWhereCondition = and(...sampleConditions);
    const sampleRows = await db
      .select({ count: sql<number>`count(*)` })
      .from(deviceEventLogs)
      .leftJoin(devices, eq(deviceEventLogs.deviceId, devices.id))
      .where(sampleWhereCondition);

    const sampleCount = Number(sampleRows[0]?.count ?? 0);
    if (sampleRangeMs >= totalRangeMs) {
      return sampleCount;
    }

    const scaledEstimate = Math.round(sampleCount * (totalRangeMs / sampleRangeMs));
    return Math.max(sampleCount, scaledEstimate);
  };

  let total: number | null = null;
  let totalMode: 'exact' | 'estimated' | 'none' = countMode;
  if (countMode === 'exact') {
    const totalRows = await countBaseQuery();
    total = Number(totalRows[0]?.count ?? 0);
  } else if (countMode === 'estimated') {
    total = await estimateCount();
    // A range no longer than the sample was counted in full.
    if (timeRange.end.getTime() - timeRange.start.getTime() <= ESTIMATED_COUNT_SAMPLE_RANGE_MS) totalMode = 'exact';
  }

  if (total !== null && !usingCursor) {
    total = Math.max(total, offset + results.length);
    if (!hasMore) {
      total = offset + results.length;
      totalMode = 'exact';
    }
  }

  return {
    results,
    total,
    totalMode,
    limit,
    offset: usingCursor ? 0 : offset,
    hasMore,
    nextCursor,
  };
}

export async function searchFleetLogs(auth: AuthContext, filters: LogSearchInput) {
  try {
    return await runFleetSearch(auth, filters, 'tsvector');
  } catch (error) {
    if (filters.query && isMissingSearchVectorError(error)) {
      console.warn('[logSearch] tsvector search unavailable, falling back to LIKE search:', error instanceof Error ? error.message : error);
      return runFleetSearch(auth, filters, 'like');
    }
    throw error;
  }
}

export async function updateSavedSearchRunStats(id: string): Promise<void> {
  await db
    .update(logSearchQueries)
    .set({
      runCount: sql`${logSearchQueries.runCount} + 1`,
      lastRunAt: new Date(),
    })
    .where(eq(logSearchQueries.id, id));
}

export async function getLogAggregation(auth: AuthContext, input: LogAggregationInput) {
  const { start, end } = parseTimeRange({ start: input.start, end: input.end });
  const bucket = input.bucket ?? 'hour';
  const groupBy = input.groupBy ?? 'level';
  const limit = Math.min(Math.max(1, Number(input.limit) || 1000), 5000);

  const conditions: SQL[] = [];
  const orgCondition = auth.orgCondition(deviceEventLogs.orgId);
  if (orgCondition) {
    conditions.push(orgCondition);
  }

  if (input.orgId) conditions.push(eq(deviceEventLogs.orgId, input.orgId));

  conditions.push(gte(deviceEventLogs.timestamp, start));
  conditions.push(lte(deviceEventLogs.timestamp, end));

  if (input.level && input.level.length > 0) {
    conditions.push(inArray(deviceEventLogs.level, input.level));
  }
  const visibleAggCategories = resolveVisibleCategories(input.category, input.canReadSensitiveCategory === true);
  if (visibleAggCategories && visibleAggCategories.length > 0) {
    conditions.push(inArray(deviceEventLogs.category, visibleAggCategories));
  } else if (!visibleAggCategories && input.canReadSensitiveCategory !== true) {
    conditions.push(sql`${deviceEventLogs.category}::text != ${SENSITIVE_EVENT_LOG_CATEGORY}`);
  }
  if (input.source && input.source.trim().length > 0) {
    conditions.push(ilike(deviceEventLogs.source, `%${escapeLike(input.source.trim())}%`));
  }
  if (input.deviceIds && input.deviceIds.length > 0) {
    conditions.push(inArray(deviceEventLogs.deviceId, input.deviceIds));
  }
  if (input.siteIds && input.siteIds.length > 0) {
    conditions.push(inArray(devices.siteId, input.siteIds));
  }
  // Site-axis app-layer authz narrowing (most-restrictive wins). RLS does NOT
  // enforce the site axis. Empty set ⇒ no rows.
  if (input.allowedDeviceIds != null) {
    conditions.push(
      input.allowedDeviceIds.length > 0
        ? inArray(deviceEventLogs.deviceId, input.allowedDeviceIds)
        : sql`false`,
    );
  }
  const currentDeviceAuthz = currentDeviceAuthorizationCondition(input.allowedSiteIds);
  if (currentDeviceAuthz) conditions.push(currentDeviceAuthz);

  const bucketExpr = bucket === 'day'
    ? sql`date_trunc('day', ${deviceEventLogs.timestamp})`
    : sql`date_trunc('hour', ${deviceEventLogs.timestamp})`;

  const groupingExpression = (() => {
    switch (groupBy) {
      case 'category':
        return sql`${deviceEventLogs.category}::text`;
      case 'source':
        return sql`${deviceEventLogs.source}`;
      case 'device':
        return sql`COALESCE(${devices.hostname}, ${deviceEventLogs.deviceId}::text)`;
      case 'level':
      default:
        return sql`${deviceEventLogs.level}::text`;
    }
  })();

  const whereCondition = and(...conditions);

  const [timeSeries, totals] = await Promise.all([
    db
      .select({
        bucket: sql<string>`${bucketExpr}::text`,
        group: sql<string>`${groupingExpression}`,
        count: sql<number>`count(*)`,
      })
      .from(deviceEventLogs)
      .leftJoin(devices, eq(deviceEventLogs.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(bucketExpr, groupingExpression)
      .orderBy(asc(bucketExpr), desc(sql`count(*)`))
      .limit(limit),
    db
      .select({
        group: sql<string>`${groupingExpression}`,
        count: sql<number>`count(*)`,
      })
      .from(deviceEventLogs)
      .leftJoin(devices, eq(deviceEventLogs.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(groupingExpression)
      .orderBy(desc(sql`count(*)`))
      .limit(50)
  ]);

  return {
    bucket,
    groupBy,
    start: start.toISOString(),
    end: end.toISOString(),
    series: timeSeries.map((row) => ({
      bucket: typeof row.bucket === 'string' ? row.bucket : new Date(row.bucket).toISOString(),
      group: row.group,
      count: Number(row.count ?? 0),
    })),
    totals: totals.map((row) => ({
      group: row.group,
      count: Number(row.count ?? 0),
    })),
  };
}

function levelsAtOrAbove(minLevel?: EventLogLevel): EventLogLevel[] {
  const levelOrder: EventLogLevel[] = ['info', 'warning', 'error', 'critical'];
  if (!minLevel) return levelOrder;
  const idx = levelOrder.indexOf(minLevel);
  if (idx === -1) return levelOrder;
  return levelOrder.slice(idx);
}

export async function getLogTrends(auth: AuthContext, input: LogTrendsInput) {
  const { start, end } = parseTimeRange({ start: input.start, end: input.end });
  const limit = Math.min(Math.max(1, Number(input.limit) || 20), 100);

  const conditions: SQL[] = [];
  const orgCondition = auth.orgCondition(deviceEventLogs.orgId);
  if (orgCondition) {
    conditions.push(orgCondition);
  }

  if (input.orgId) conditions.push(eq(deviceEventLogs.orgId, input.orgId));

  conditions.push(gte(deviceEventLogs.timestamp, start));
  conditions.push(lte(deviceEventLogs.timestamp, end));

  if (input.minLevel) {
    conditions.push(inArray(deviceEventLogs.level, levelsAtOrAbove(input.minLevel)));
  }

  if (input.canReadSensitiveCategory !== true) {
    conditions.push(sql`${deviceEventLogs.category}::text != ${SENSITIVE_EVENT_LOG_CATEGORY}`);
  }

  if (input.source && input.source.trim().length > 0) {
    conditions.push(ilike(deviceEventLogs.source, `%${escapeLike(input.source.trim())}%`));
  }

  if (input.deviceIds && input.deviceIds.length > 0) {
    conditions.push(inArray(deviceEventLogs.deviceId, input.deviceIds));
  }

  if (input.siteIds && input.siteIds.length > 0) {
    conditions.push(inArray(devices.siteId, input.siteIds));
  }

  // Site-axis app-layer authz narrowing (most-restrictive wins). RLS does NOT
  // enforce the site axis. Empty set ⇒ no rows.
  if (input.allowedDeviceIds != null) {
    conditions.push(
      input.allowedDeviceIds.length > 0
        ? inArray(deviceEventLogs.deviceId, input.allowedDeviceIds)
        : sql`false`,
    );
  }
  const currentDeviceAuthz = currentDeviceAuthorizationCondition(input.allowedSiteIds);
  if (currentDeviceAuthz) conditions.push(currentDeviceAuthz);

  const whereCondition = and(...conditions);

  const [levelDistribution, topSources, topDevices, errorTimeline] = await Promise.all([
    db
      .select({
        level: deviceEventLogs.level,
        count: sql<number>`count(*)`,
      })
      .from(deviceEventLogs)
      .leftJoin(devices, eq(deviceEventLogs.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(deviceEventLogs.level)
      .orderBy(desc(sql`count(*)`)),
    db
      .select({
        source: deviceEventLogs.source,
        count: sql<number>`count(*)`,
        errorCount: sql<number>`count(*) filter (where ${deviceEventLogs.level} = 'error')`,
        criticalCount: sql<number>`count(*) filter (where ${deviceEventLogs.level} = 'critical')`,
      })
      .from(deviceEventLogs)
      .leftJoin(devices, eq(deviceEventLogs.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(deviceEventLogs.source)
      .orderBy(desc(sql`count(*)`), asc(deviceEventLogs.source))
      // One extra row tells the caller whether the top-N list was cut.
      .limit(limit + 1),
    db
      .select({
        deviceId: deviceEventLogs.deviceId,
        hostname: devices.hostname,
        count: sql<number>`count(*)`,
        errorCount: sql<number>`count(*) filter (where ${deviceEventLogs.level} = 'error')`,
        criticalCount: sql<number>`count(*) filter (where ${deviceEventLogs.level} = 'critical')`,
      })
      .from(deviceEventLogs)
      .leftJoin(devices, eq(deviceEventLogs.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(deviceEventLogs.deviceId, devices.hostname)
      .orderBy(desc(sql`count(*)`), asc(deviceEventLogs.deviceId))
      .limit(limit + 1),
    db
      .select({
        bucket: sql<string>`date_trunc('hour', ${deviceEventLogs.timestamp})::text`,
        count: sql<number>`count(*)`,
      })
      .from(deviceEventLogs)
      .leftJoin(devices, eq(deviceEventLogs.deviceId, devices.id))
      .where(and(whereCondition, inArray(deviceEventLogs.level, ['error', 'critical'])))
      .groupBy(sql`date_trunc('hour', ${deviceEventLogs.timestamp})`)
      .orderBy(asc(sql`date_trunc('hour', ${deviceEventLogs.timestamp})`))
  ]);

  const timelineCounts = errorTimeline.map((point) => Number(point.count ?? 0));
  const average = timelineCounts.length > 0
    ? timelineCounts.reduce((sum, value) => sum + value, 0) / timelineCounts.length
    : 0;
  const variance = timelineCounts.length > 0
    ? timelineCounts.reduce((sum, value) => sum + Math.pow(value - average, 2), 0) / timelineCounts.length
    : 0;
  const standardDeviation = Math.sqrt(variance);
  const spikeThreshold = Math.max(3, Math.ceil(average + (standardDeviation * 2)));

  const toBucketIso = (b: string | Date) => typeof b === 'string' ? b : new Date(b).toISOString();

  const spikes = errorTimeline
    .filter((point) => Number(point.count ?? 0) >= spikeThreshold)
    .map((point) => ({
      timestamp: toBucketIso(point.bucket),
      count: Number(point.count ?? 0),
    }));

  return {
    start: start.toISOString(),
    end: end.toISOString(),
    minLevel: input.minLevel ?? 'info',
    levelDistribution: levelDistribution.map((row) => ({
      level: row.level,
      count: Number(row.count ?? 0),
    })),
    topSources: topSources.slice(0, limit).map((row) => ({
      source: row.source,
      count: Number(row.count ?? 0),
      errorCount: Number(row.errorCount ?? 0),
      criticalCount: Number(row.criticalCount ?? 0),
    })),
    topDevices: topDevices.slice(0, limit).map((row) => ({
      deviceId: row.deviceId,
      hostname: row.hostname,
      count: Number(row.count ?? 0),
      errorCount: Number(row.errorCount ?? 0),
      criticalCount: Number(row.criticalCount ?? 0),
    })),
    topSourcesHasMore: topSources.length > limit,
    topDevicesHasMore: topDevices.length > limit,
    errorTimeline: errorTimeline.map((point) => ({
      timestamp: toBucketIso(point.bucket),
      count: Number(point.count ?? 0),
    })),
    spikes,
    spikeThreshold,
  };
}

function resolveSingleOrgId(auth: AuthContext, requestedOrgId?: string): string | null {
  if (requestedOrgId) {
    return auth.canAccessOrg(requestedOrgId) ? requestedOrgId : null;
  }

  if (auth.orgId) {
    return auth.orgId;
  }

  if (auth.accessibleOrgIds && auth.accessibleOrgIds.length === 1) {
    return auth.accessibleOrgIds[0] ?? null;
  }

  return null;
}

export function sanitizeCorrelationPattern(pattern: string, isRegex: boolean): string {
  const trimmed = pattern.trim();
  if (!trimmed) {
    throw new Error('Pattern cannot be empty.');
  }

  const maxLength = isRegex ? MAX_REGEX_PATTERN_LENGTH : MAX_TEXT_PATTERN_LENGTH;
  if (trimmed.length > maxLength) {
    throw new Error(`Pattern is too long. Max ${maxLength} characters.`);
  }

  if (isRegex) {
    const regexMetaCount = (trimmed.match(/[\\[\]().*+?^$|{}]/g) ?? []).length;
    const alternationCount = (trimmed.match(/\|/g) ?? []).length;
    if (regexMetaCount > MAX_REGEX_META_CHARS || alternationCount > MAX_REGEX_ALTERNATIONS) {
      throw new Error('Regex pattern is too complex. Reduce meta characters and alternations.');
    }

    if (/\(\?=|\(\?!|\(\?<=|\(\?<!/.test(trimmed)) {
      throw new Error('Lookaround assertions are not supported in correlation regex patterns.');
    }

    if (/\\[1-9]/.test(trimmed)) {
      throw new Error('Backreference syntax is not supported in correlation regex patterns.');
    }

    try {
      // Validate syntax before sending to PostgreSQL regex engine.
      // eslint-disable-next-line no-new
      new RegExp(trimmed, 'i');
    } catch {
      throw new Error('Invalid regex pattern syntax.');
    }
  }

  return trimmed;
}

function buildMessagePatternCondition(pattern: string, isRegex: boolean): { condition: SQL; regex: boolean } {
  if (isRegex) {
    return {
      condition: sql`${deviceEventLogs.message} ~* ${pattern}`,
      regex: true,
    };
  }

  return {
    condition: ilike(deviceEventLogs.message, `%${escapeLike(pattern)}%`),
    regex: false,
  };
}

async function runPatternDetection(
  orgId: string,
  pattern: string,
  isRegex: boolean,
  since: Date,
  sampleLimit: number,
  forceLike = false,
  allowedDeviceIds?: string[] | null,
  allowedSiteIds?: string[] | null,
): Promise<{
  summary: { firstSeen: Date | null; lastSeen: Date | null; occurrences: number };
  affectedDevices: LogCorrelationAffectedDevice[];
  sampleLogs: LogCorrelationSampleLog[];
}> {
  const detected = buildMessagePatternCondition(pattern, isRegex);
  const condition = forceLike
    ? ilike(deviceEventLogs.message, `%${escapeLike(pattern)}%`)
    : detected.condition;

  // Site-axis app-layer authz narrowing (RLS does NOT enforce the site axis).
  // A restricted caller with zero in-scope devices ⇒ impossible condition.
  const siteScopeCondition =
    allowedDeviceIds == null
      ? undefined
      : allowedDeviceIds.length > 0
        ? inArray(deviceEventLogs.deviceId, allowedDeviceIds)
        : sql`false`;

  const currentDeviceAuthz = currentDeviceAuthorizationCondition(allowedSiteIds);

  const whereCondition = and(
    eq(deviceEventLogs.orgId, orgId),
    gte(deviceEventLogs.timestamp, since),
    condition,
    ...(siteScopeCondition ? [siteScopeCondition] : []),
    ...(currentDeviceAuthz ? [currentDeviceAuthz] : []),
  );

  const [summaryRows, affectedDeviceRows, sampleRows] = await Promise.all([
    db
      .select({
        firstSeen: sql<Date>`min(${deviceEventLogs.timestamp})`,
        lastSeen: sql<Date>`max(${deviceEventLogs.timestamp})`,
        occurrences: sql<number>`count(*)`,
      })
      .from(deviceEventLogs)
      .where(whereCondition),
    db
      .select({
        deviceId: deviceEventLogs.deviceId,
        hostname: devices.hostname,
        count: sql<number>`count(*)`,
      })
      .from(deviceEventLogs)
      .leftJoin(devices, eq(deviceEventLogs.deviceId, devices.id))
      .where(whereCondition)
      .groupBy(deviceEventLogs.deviceId, devices.hostname)
      .orderBy(desc(sql`count(*)`)),
    db
      .select({
        id: deviceEventLogs.id,
        deviceId: deviceEventLogs.deviceId,
        timestamp: deviceEventLogs.timestamp,
        level: deviceEventLogs.level,
        source: deviceEventLogs.source,
        message: deviceEventLogs.message,
      })
      .from(deviceEventLogs)
      .where(whereCondition)
      .orderBy(desc(deviceEventLogs.timestamp))
      .limit(sampleLimit)
  ]);

  // postgres.js returns values selected through raw aggregate expressions as
  // strings even when the TypeScript annotation says Date. Normalize at the
  // service boundary before these timestamps flow into Drizzle date columns.
  const firstSeen = normalizeCorrelationTimestamp(summaryRows[0]?.firstSeen, 'firstSeen');
  const lastSeen = normalizeCorrelationTimestamp(summaryRows[0]?.lastSeen, 'lastSeen');

  return {
    summary: {
      firstSeen,
      lastSeen,
      occurrences: Number(summaryRows[0]?.occurrences ?? 0),
    },
    affectedDevices: affectedDeviceRows.map((row) => ({
      deviceId: row.deviceId,
      hostname: row.hostname,
      count: Number(row.count ?? 0),
    })),
    sampleLogs: sampleRows.map((row) => ({
      id: row.id,
      deviceId: row.deviceId,
      timestamp: normalizeCorrelationTimestamp(row.timestamp, 'sample log')!.toISOString(),
      level: row.level,
      source: row.source,
      message: row.message,
    }))
  };
}

/**
 * Statement timeout for each pattern-detection query. The regex is vetted in
 * JavaScript (`sanitizeCorrelationPattern`) but executed by PostgreSQL's `~*`,
 * and background callers (the correlation worker, concurrency 1) run with no
 * statement timeout of their own; requests already carry a looser default,
 * which this never widens.
 *
 * The limit applies to each statement, not to the detection as a whole: one
 * detection runs three statements (summary, affected devices, sample lines)
 * one after another on the transaction's connection, so it can take up to
 * three times this (90 s) before one of them is cancelled.
 */
export const CORRELATION_PATTERN_STATEMENT_TIMEOUT_MS = 30_000;

/** A pattern-detection query was cancelled by its statement timeout. */
export class CorrelationPatternTimeoutError extends Error {
  constructor() {
    super(`Pattern detection exceeded its time limit of ${CORRELATION_PATTERN_STATEMENT_TIMEOUT_MS / 1000}s per query. Narrow the pattern or the time window.`);
    this.name = 'CorrelationPatternTimeoutError';
  }
}

/**
 * `runPatternDetection` in a savepoint under a transaction-local statement
 * timeout. The savepoint keeps a failed query (timeout, or a regex PostgreSQL
 * refuses) from aborting the caller's transaction, so the caller can catch it
 * and carry on; the timeout is restored on success because `SET LOCAL` would
 * otherwise outlive the savepoint and bind the rest of the caller's
 * transaction (a rolled-back savepoint undoes it by itself). With no context
 * held there is no transaction to scope the setting to, and the queries run
 * as before.
 */
async function runBoundedPatternDetection(
  ...args: Parameters<typeof runPatternDetection>
): ReturnType<typeof runPatternDetection> {
  try {
    return await withDbTransactionIfHeld(async () => {
      if (!hasDbAccessContext()) return runPatternDetection(...args);
      const priorMs = await tightenStatementTimeout(db, CORRELATION_PATTERN_STATEMENT_TIMEOUT_MS);
      const detected = await runPatternDetection(...args);
      if (lockTimeoutWasChanged(priorMs, CORRELATION_PATTERN_STATEMENT_TIMEOUT_MS)) {
        await db.execute(sql`select set_config('statement_timeout', ${`${priorMs}ms`}, true)`);
      }
      return detected;
    });
  } catch (error) {
    if (isStatementTimeoutError(error)) throw new CorrelationPatternTimeoutError();
    throw error;
  }
}

export function normalizeCorrelationTimestamp(value: unknown, field: string): Date | null {
  if (value == null) return null;

  const timestamp = value instanceof Date
    ? new Date(value.getTime())
    : typeof value === 'string'
      ? new Date(value)
      : null;

  if (!timestamp || !Number.isFinite(timestamp.getTime())) {
    throw new Error(`Invalid correlation ${field} timestamp`);
  }

  return timestamp;
}

export async function detectPatternCorrelation(input: PatternDetectionInput): Promise<PatternDetectionResult | null> {
  const isRegex = Boolean(input.isRegex);
  const pattern = sanitizeCorrelationPattern(input.pattern, isRegex);

  const minOccurrences = Math.max(1, Number(input.minOccurrences) || 3);
  const minDevices = Math.max(1, Number(input.minDevices) || 2);
  const timeWindowSeconds = Math.min(Math.max(30, Number(input.timeWindowSeconds) || 300), 86_400);
  const sampleLimit = Math.min(Math.max(1, Number(input.sampleLimit) || 20), 100);
  const since = new Date(Date.now() - (timeWindowSeconds * 1000));

  const allowedDeviceIds = input.allowedDeviceIds;

  // Short-circuit: a site-restricted caller with zero in-scope devices can have
  // no correlation. Avoid scanning event logs entirely.
  if (allowedDeviceIds != null && allowedDeviceIds.length === 0) {
    return null;
  }

  let detected;
  try {
    detected = await runBoundedPatternDetection(
      input.orgId, pattern, isRegex, since, sampleLimit, false, allowedDeviceIds, input.allowedSiteIds,
    );
  } catch (error) {
    // PostgreSQL regex engine errors should gracefully fall back to plain ILIKE.
    if (!isRegex || !(error instanceof Error) || !error.message.toLowerCase().includes('regular expression')) {
      throw error;
    }
    console.warn('[logSearch] Regex pattern detection failed, falling back to ILIKE:', error.message);
    detected = await runBoundedPatternDetection(
      input.orgId, pattern, false, since, sampleLimit, true, allowedDeviceIds, input.allowedSiteIds,
    );
  }

  if (detected.summary.occurrences === 0) {
    return null;
  }

  if (
    detected.summary.occurrences < minOccurrences
    || detected.affectedDevices.length < minDevices
  ) {
    return null;
  }

  return {
    orgId: input.orgId,
    pattern,
    firstSeen: detected.summary.firstSeen ?? since,
    lastSeen: detected.summary.lastSeen ?? new Date(),
    occurrences: detected.summary.occurrences,
    affectedDevices: detected.affectedDevices,
    sampleLogs: detected.sampleLogs,
    timeWindowSeconds,
    minDevices,
    minOccurrences,
  };
}

function mapCorrelationSeverityToAlertSeverity(
  severity: CorrelationRuleRecord['severity']
): typeof alerts.severity.enumValues[number] {
  switch (severity) {
    case 'critical':
      return 'critical';
    case 'error':
      return 'high';
    case 'warning':
      return 'medium';
    case 'info':
    default:
      return 'info';
  }
}

export async function persistCorrelationForRule(
  rule: CorrelationRuleRecord,
  detection: PatternDetectionResult,
): Promise<PersistedCorrelationResult> {
  const now = new Date();

  const [existing] = await db
    .select({
      id: logCorrelations.id,
      alertId: logCorrelations.alertId,
      firstSeen: logCorrelations.firstSeen,
    })
    .from(logCorrelations)
    .where(and(
      eq(logCorrelations.ruleId, rule.id),
      eq(logCorrelations.status, 'active')
    ))
    .orderBy(desc(logCorrelations.lastSeen))
    .limit(1);

  let correlationId: string;
  let alertId: string | null = existing?.alertId ?? null;

  if (existing) {
    correlationId = existing.id;
    await db
      .update(logCorrelations)
      .set({
        firstSeen: existing.firstSeen < detection.firstSeen ? existing.firstSeen : detection.firstSeen,
        lastSeen: detection.lastSeen,
        occurrences: detection.occurrences,
        affectedDevices: detection.affectedDevices,
        sampleLogs: detection.sampleLogs,
      })
      .where(eq(logCorrelations.id, existing.id));
  } else {
    const [inserted] = await db
      .insert(logCorrelations)
      .values({
        orgId: rule.orgId,
        ruleId: rule.id,
        pattern: detection.pattern,
        firstSeen: detection.firstSeen,
        lastSeen: detection.lastSeen,
        occurrences: detection.occurrences,
        affectedDevices: detection.affectedDevices,
        sampleLogs: detection.sampleLogs,
        status: 'active',
      })
      .returning({
        id: logCorrelations.id,
        alertId: logCorrelations.alertId,
      });
    if (!inserted) {
      throw new Error('Failed to create correlation record');
    }

    correlationId = inserted.id;
    alertId = inserted.alertId;
  }

  // The active correlation's `alertId` is this producer's dedupe: once linked,
  // later runs of the same correlation never raise (or publish) again.
  if (rule.alertOnMatch && !alertId) {
    const primaryDevice = detection.affectedDevices[0];
    if (primaryDevice?.deviceId) {
      // #11328 — through the shared create path so `alert.triggered` publishes
      // (after COMMIT). The raw insert this replaced never reached
      // notification channels, routing rules or escalation.
      const createdAlertId = await createSourcedAlert({
        deviceId: primaryDevice.deviceId,
        orgId: rule.orgId,
        severity: mapCorrelationSeverityToAlertSeverity(rule.severity),
        title: `Log correlation detected: ${rule.name}`,
        message: `Pattern "${detection.pattern}" found on ${detection.affectedDevices.length} devices (${detection.occurrences} occurrences).`,
        context: {
          source: 'log_correlation',
          correlationRuleId: rule.id,
          correlationId,
          pattern: detection.pattern,
          occurrences: detection.occurrences,
          affectedDeviceCount: detection.affectedDevices.length,
        },
        publisher: 'log-correlation',
        eventPayload: { correlationRuleId: rule.id, correlationId },
      });

      if (createdAlertId) {
        alertId = createdAlertId;
        await db
          .update(logCorrelations)
          .set({ alertId: createdAlertId })
          .where(eq(logCorrelations.id, correlationId));
      }
    }
  }

  await db
    .update(logCorrelationRules)
    .set({
      lastMatchedAt: now,
    })
    .where(eq(logCorrelationRules.id, rule.id));

  return { correlationId, alertId };
}

/**
 * Back-off for a correlation rule whose pattern hits the detection time limit
 * (`CorrelationPatternTimeoutError`). After the n-th timeout in a row a rule
 * sweep leaves the rule alone for 10 min × 2^(n−1), capped at 6 h: 10, 20, 40,
 * 80, 160, 320 min, then every 6 h. The scheduled sweep runs every 5 min, so
 * a rule is retried at the first sweep after its wait.
 */
const RULE_TIMEOUT_BACKOFF_BASE_MS = 10 * 60_000;
const RULE_TIMEOUT_BACKOFF_MAX_MS = 6 * 60 * 60_000;
/** The first consecutive timeout whose back-off is the cap (7). */
const RULE_TIMEOUT_FIRST_AT_MAX = 1 + Math.ceil(Math.log2(RULE_TIMEOUT_BACKOFF_MAX_MS / RULE_TIMEOUT_BACKOFF_BASE_MS));
/** At the cap, report every 4th timeout: 4 × 6 h, about once a day. */
const RULE_TIMEOUT_REPORT_EVERY_AT_MAX = 4;

export function correlationRuleTimeoutBackoffMs(consecutiveTimeouts: number): number {
  if (consecutiveTimeouts <= 0) return 0;
  return Math.min(RULE_TIMEOUT_BACKOFF_BASE_MS * 2 ** (consecutiveTimeouts - 1), RULE_TIMEOUT_BACKOFF_MAX_MS);
}

/**
 * Whether the n-th timeout in a row is sent to error reporting: the first of
 * a streak, then every 4th attempt once the back-off is at its cap (the 7th,
 * 11th, 15th, ...), so a rule that always times out is reported about once a
 * day rather than on every run.
 */
export function shouldReportCorrelationRuleTimeout(consecutiveTimeouts: number): boolean {
  if (consecutiveTimeouts === 1) return true;
  return consecutiveTimeouts >= RULE_TIMEOUT_FIRST_AT_MAX
    && (consecutiveTimeouts - RULE_TIMEOUT_FIRST_AT_MAX) % RULE_TIMEOUT_REPORT_EVERY_AT_MAX === 0;
}

type CorrelationRuleRow = typeof logCorrelationRules.$inferSelect;

function correlationRuleInBackoff(rule: CorrelationRuleRow, now: Date): boolean {
  if (!rule.consecutiveTimeouts || !rule.lastTimeoutAt) return false;
  return now.getTime() < new Date(rule.lastTimeoutAt).getTime() + correlationRuleTimeoutBackoffMs(rule.consecutiveTimeouts);
}

async function recordCorrelationRuleTimeout(rule: CorrelationRuleRow, error: CorrelationPatternTimeoutError): Promise<void> {
  const [updated] = await db
    .update(logCorrelationRules)
    .set({
      consecutiveTimeouts: sql`${logCorrelationRules.consecutiveTimeouts} + 1`,
      lastTimeoutAt: new Date(),
    })
    .where(eq(logCorrelationRules.id, rule.id))
    .returning({ consecutiveTimeouts: logCorrelationRules.consecutiveTimeouts });
  const consecutiveTimeouts = updated?.consecutiveTimeouts ?? (rule.consecutiveTimeouts ?? 0) + 1;
  console.warn(
    `[logSearch] Correlation rule ${rule.id} hit the time limit (${consecutiveTimeouts} in a row); `
    + `next try in ${Math.round(correlationRuleTimeoutBackoffMs(consecutiveTimeouts) / 60_000)} min: ${error.message}`,
  );
  if (shouldReportCorrelationRuleTimeout(consecutiveTimeouts)) {
    captureException(error, undefined, {
      correlationRuleId: rule.id,
      orgId: rule.orgId,
      consecutiveTimeouts: String(consecutiveTimeouts),
    }, { fingerprint: ['log-correlation-rule-timeout'] });
  }
}

export async function runCorrelationRules(options?: {
  orgId?: string;
  ruleIds?: string[];
}): Promise<Array<PatternDetectionResult & { ruleId: string; ruleName: string; correlationId: string; alertId: string | null }>> {
  const conditions: SQL[] = [eq(logCorrelationRules.isActive, true)];

  if (options?.orgId) {
    conditions.push(eq(logCorrelationRules.orgId, options.orgId));
  }

  if (options?.ruleIds && options.ruleIds.length > 0) {
    conditions.push(inArray(logCorrelationRules.id, options.ruleIds));
  }

  const rules = await db
    .select()
    .from(logCorrelationRules)
    .where(and(...conditions));

  const detections: Array<PatternDetectionResult & { ruleId: string; ruleName: string; correlationId: string; alertId: string | null }> = [];
  // A sweep over rules honours each rule's time-limit back-off; a caller that
  // names rules explicitly runs them regardless.
  const sweeping = !(options?.ruleIds && options.ruleIds.length > 0);
  const now = new Date();

  for (const rule of rules) {
    if (sweeping && correlationRuleInBackoff(rule, now)) {
      continue;
    }

    let result: PatternDetectionResult | null;
    try {
      result = await detectPatternCorrelation({
        orgId: rule.orgId,
        pattern: rule.pattern,
        isRegex: rule.isRegex,
        minDevices: rule.minDevices,
        minOccurrences: rule.minOccurrences,
        timeWindowSeconds: rule.timeWindow,
      });
    } catch (error) {
      // A slow pattern costs only its own rule this run; the cancelled query
      // rolled back to its savepoint, so the transaction is still usable.
      if (!(error instanceof CorrelationPatternTimeoutError)) throw error;
      await recordCorrelationRuleTimeout(rule, error);
      continue;
    }

    if (rule.consecutiveTimeouts > 0) {
      await db
        .update(logCorrelationRules)
        .set({ consecutiveTimeouts: 0, lastTimeoutAt: null })
        .where(eq(logCorrelationRules.id, rule.id));
    }

    if (!result) {
      continue;
    }

    const persisted = await persistCorrelationForRule(rule, result);

    detections.push({
      ...result,
      ruleId: rule.id,
      ruleName: rule.name,
      correlationId: persisted.correlationId,
      alertId: persisted.alertId,
    });
  }

  return detections;
}

export async function listSavedLogSearchQueries(auth: AuthContext) {
  const conditions: SQL[] = [];
  const orgCondition = auth.orgCondition(logSearchQueries.orgId);
  if (orgCondition) {
    conditions.push(orgCondition);
  }

  conditions.push(sql`(${logSearchQueries.createdBy} = ${auth.user.id} OR ${logSearchQueries.isShared} = true)`);

  return db
    .select()
    .from(logSearchQueries)
    .where(and(...conditions))
    .orderBy(desc(logSearchQueries.createdAt));
}

export async function createSavedLogSearchQuery(
  auth: AuthContext,
  input: {
    name: string;
    description?: string;
    isShared?: boolean;
    filters: SavedLogSearchFilters;
    orgId?: string;
  }
) {
  const orgId = resolveSingleOrgId(auth, input.orgId);
  if (!orgId) {
    throw new Error('A valid orgId is required for this action.');
  }

  const [created] = await db
    .insert(logSearchQueries)
    .values({
      orgId,
      name: input.name,
      description: input.description ?? null,
      filters: input.filters,
      createdBy: auth.user.id,
      isShared: Boolean(input.isShared),
    })
    .returning();

  return created;
}

export async function getSavedLogSearchQuery(auth: AuthContext, id: string) {
  const query = await getSavedLogSearchQueryById(auth, id);
  if (!query) {
    return null;
  }

  if (query.createdBy === auth.user.id || query.isShared) {
    return query;
  }

  return null;
}

export async function getSavedLogSearchQueryById(auth: AuthContext, id: string) {
  const conditions: SQL[] = [eq(logSearchQueries.id, id)];

  const orgCondition = auth.orgCondition(logSearchQueries.orgId);
  if (orgCondition) {
    conditions.push(orgCondition);
  }

  const [query] = await db
    .select()
    .from(logSearchQueries)
    .where(and(...conditions))
    .limit(1);

  return query ?? null;
}

export async function deleteSavedLogSearchQuery(auth: AuthContext, id: string) {
  const query = await getSavedLogSearchQueryById(auth, id);
  if (!query) {
    return false;
  }

  const canDelete = auth.scope === 'system' || query.createdBy === auth.user.id;
  if (!canDelete) {
    return false;
  }

  await db
    .delete(logSearchQueries)
    .where(eq(logSearchQueries.id, id));

  return true;
}

export { resolveSingleOrgId };
