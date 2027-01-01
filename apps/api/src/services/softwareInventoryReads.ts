/**
 * Software inventory reads shared by routes/softwareInventory.ts and the AI
 * software tools: the "All Orgs" read scope, the title filter (with the
 * policy-status CTE that both the badge and the `policyStatus` filter read)
 * and the list / title-key / name-search / per-title device queries. Each
 * returns plain data, or `{ error, status }` for a refused `?orgId=` or
 * `?siteId=`.
 */
import { and, eq, inArray, sql, desc, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db } from '../db';
import { deviceSoftwareInventoryState, devices, sites, softwareInventory, softwarePolicies } from '../db/schema';
import { inventoryStateJoin, softwareLastSeen } from './softwareInventoryFreshness';
import type { SoftwarePolicyStatusFilter } from '@breeze/shared';
import type { AuthContext } from '../middleware/auth';
import { canAccessSite, type UserPermissions } from './permissions';
import { escapeLike } from '../utils/sql';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';

// Bound the distinct-name search like the filter engine does: the picker fires
// one query per keystroke against a table that grows to millions of rows, so a
// transaction-local statement_timeout keeps a pathological match from pinning a
// worker. db.transaction inside the request's RLS context becomes a SAVEPOINT
// that inherits the tenant GUCs, so org-scoping (RLS) is preserved.
const NAME_SEARCH_TIMEOUT_MS = 1000;

// Read endpoints support "All Orgs": when no orgId is requested, scope to every
// org the caller can reach via auth.orgCondition() (returns undefined for system
// scope — no filter, RLS governs). A requested orgId must be accessible. Unlike
// resolveOrgId (used by the policy writes, which need a single target org), this
// never demands a single org, so partner/system callers can aggregate.
export type OrgReadScope =
  | { applyTo: (column: PgColumn) => SQL | undefined }
  | { error: string; status: 403 };

export function resolveOrgReadScope(auth: AuthContext, requestedOrgId?: string): OrgReadScope {
  if (requestedOrgId) {
    if (!auth.canAccessOrg(requestedOrgId)) {
      return { error: 'Access to this organization denied', status: 403 };
    }
    return { applyTo: (column) => eq(column, requestedOrgId) };
  }
  return { applyTo: (column) => auth.orgCondition(column) };
}

export type PolicyStatus = 'allowed' | 'blocked' | 'audit' | 'no_policy';

// ============================================
// Reads
// ============================================

export type InventoryReadError = { error: string; status: 403 | 404 };

/**
 * The optional one-site filter (`?siteId=`) shared by the list and the
 * drill-down. Site isolation is app-layer (RLS does not enforce it), so:
 *  - a site outside the caller's `allowedSiteIds` (an empty list included) is
 *    refused with 403 before any read;
 *  - the site is read under the request's DB context, so RLS decides whether
 *    it is visible; no row, an organization the caller cannot reach, or a site
 *    outside the requested `?orgId=` answers 404;
 *  - the returned predicates pin both the device's site and organization and
 *    the inventory row's organization to the site's, so a site id can never
 *    widen the read beyond that site's organization.
 * No `siteId` → no predicates; the caller's allowlist narrowing still applies.
 */
async function resolveInventorySiteFilter(
  auth: AuthContext,
  perms: Pick<UserPermissions, 'allowedSiteIds'> | undefined,
  siteId: string | undefined,
  requestedOrgId: string | undefined,
): Promise<{ conditions: SQL[] } | InventoryReadError> {
  if (!siteId) return { conditions: [] };
  if (perms && !canAccessSite(perms, siteId)) {
    return { error: 'Access to this site denied', status: 403 };
  }
  const [site] = await db
    .select({ id: sites.id, orgId: sites.orgId })
    .from(sites)
    .where(eq(sites.id, siteId))
    .limit(1);
  if (!site || !auth.canAccessOrg(site.orgId) || (requestedOrgId && requestedOrgId !== site.orgId)) {
    return { error: 'Site not found', status: 404 };
  }
  return {
    conditions: [
      eq(devices.siteId, site.id),
      eq(devices.orgId, site.orgId),
      eq(softwareInventory.orgId, site.orgId),
    ],
  };
}

export type InventoryTitleFilterParams = {
  auth: AuthContext;
  perms: Pick<UserPermissions, 'allowedSiteIds'> | undefined;
  /** The explicitly requested org (`?orgId=`); omitted = every reachable org. */
  orgId?: string;
  /** Only software on this site's devices (`?siteId=`); omitted = no site filter. */
  siteId?: string;
  search?: string;
  vendor?: string;
  /**
   * Keep titles whose badge is one of these. Omitted, empty or all four =
   * no status filter. Duplicates are ignored.
   */
  policyStatus?: readonly SoftwarePolicyStatusFilter[];
};

/**
 * The SQL pieces of one inventory title filter. The list page, its count and
 * `selectInventoryTitleKeys` all build their statement from these, so they
 * select the same titles and read the same policy status.
 */
export type InventoryTitleFilter = {
  kind: 'filter';
  /**
   * Two CTE definitions for a WITH list: `policy_rule` (one row per rule of
   * every policy the caller's badge reads) and `policy_title_status` (one row
   * per title key: `name_key`, `vendor_key`, `policy_status`,
   * `allowed_required`).
   */
  policyStatusCtes: SQL;
  /** WHERE over `software_inventory INNER JOIN devices` (never empty). */
  inventoryWhere: SQL;
  /** WHERE over `titles t LEFT JOIN policy_title_status ps` (`TRUE` when unfiltered). */
  statusPredicate: SQL;
};

/** No title can match (an empty site allowlist): answer empty without a read. */
export type InventoryTitleFilterEmpty = { kind: 'empty' };

const ALL_POLICY_STATUSES: readonly SoftwarePolicyStatusFilter[] = ['no_policy', 'allowed', 'blocked', 'audit'];

/**
 * The policy status of every title key, in SQL. It reads exactly the policies
 * the badge always read: active ones under the caller's org filter, plus, for a
 * partner caller, the partner-wide (org_id NULL) policies of its partner
 * (#2126); RLS governs the rest and hides partner rows from org tokens.
 *
 * The key is `LOWER(name)` + `LOWER(COALESCE(vendor, ''))`, so a rule without
 * a vendor matches only titles whose vendor is null or empty, as before.
 * Several rules on one key collapse to one row: blocked wins over allowed,
 * allowed over audit. In an "All Orgs" aggregate this still folds every
 * reachable org onto one row (a display approximation, never a cross-tenant
 * read). `allowed_required` is true when the title reads allowed and at least
 * one allowlist rule for the key lacks `permittedOnly: true` (#7947).
 *
 * The jsonb is guarded: a policy whose `rules->'software'` is not an array
 * contributes nothing (jsonb_array_elements would raise on it), and so does
 * an element that is not an object with a string name.
 */
function policyStatusCtes(auth: AuthContext, orgFilter: SQL | undefined): SQL {
  const policyConditions: SQL[] = [eq(softwarePolicies.isActive, true)];
  if (orgFilter) {
    policyConditions.push(
      auth.scope === 'partner' && auth.partnerId
        ? (sql`(${orgFilter} OR (${softwarePolicies.orgId} IS NULL AND ${softwarePolicies.partnerId} = ${auth.partnerId}))` as SQL)
        : orgFilter
    );
  }
  const software = sql`${softwarePolicies.rules}->'software'`;
  return sql`policy_rule AS (
      SELECT
        LOWER(rule->>'name') AS name_key,
        LOWER(COALESCE(rule->>'vendor', '')) AS vendor_key,
        ${softwarePolicies.mode}::text AS mode,
        COALESCE(rule->'permittedOnly' = 'true'::jsonb, false) AS permitted_only
      FROM ${softwarePolicies}
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(${software}) = 'array' THEN ${software} ELSE '[]'::jsonb END
      ) AS rule
      WHERE ${and(...policyConditions)}
        AND jsonb_typeof(rule) = 'object'
        AND jsonb_typeof(rule->'name') = 'string'
    ),
    policy_title_status AS (
      SELECT
        r.name_key,
        r.vendor_key,
        CASE WHEN bool_or(r.mode = 'blocklist') THEN 'blocked'
             WHEN bool_or(r.mode = 'allowlist') THEN 'allowed'
             ELSE 'audit' END AS policy_status,
        CASE WHEN bool_or(r.mode = 'blocklist') THEN false
             ELSE bool_or(r.mode = 'allowlist' AND NOT r.permitted_only) END AS allowed_required
      FROM policy_rule r
      GROUP BY r.name_key, r.vendor_key
    )`;
}

/** `ps.*` predicate for the requested statuses; `no_policy` = no status row. */
function policyStatusPredicate(requested: readonly SoftwarePolicyStatusFilter[] | undefined): SQL {
  const wanted = new Set(requested ?? []);
  if (wanted.size === 0 || ALL_POLICY_STATUSES.every((status) => wanted.has(status))) return sql`TRUE`;
  const parts: SQL[] = [];
  if (wanted.has('no_policy')) parts.push(sql`ps.name_key IS NULL`);
  const listed = ALL_POLICY_STATUSES.filter((status) => status !== 'no_policy' && wanted.has(status));
  if (listed.length > 0) {
    parts.push(sql`ps.policy_status IN (${sql.join(listed.map((status) => sql`${status}`), sql`, `)})`);
  }
  return sql`(${sql.join(parts, sql` OR `)})`;
}

/**
 * The one predicate builder behind the inventory list, its count and the
 * title-key reader. Refusals come back as `{ error, status }` (403 for an
 * unreachable `orgId` or a site outside the allowlist, 404 for an unknown
 * site), an empty site allowlist as `{ kind: 'empty' }`.
 */
export async function buildInventoryTitleFilter(
  params: InventoryTitleFilterParams,
): Promise<InventoryTitleFilter | InventoryTitleFilterEmpty | InventoryReadError> {
  const { auth, perms, search, vendor } = params;

  const orgScope = resolveOrgReadScope(auth, params.orgId);
  if ('error' in orgScope) {
    return { error: orgScope.error, status: orgScope.status } satisfies InventoryReadError;
  }
  const siteFilter = await resolveInventorySiteFilter(auth, perms, params.siteId, params.orgId);
  if ('error' in siteFilter) return siteFilter;

  // Ephemeral Quick Support devices live in the hidden Quick Support org that
  // deliberately stays inside accessibleOrgIds so RLS lets a tech reach their own
  // session — nothing drops them for us. Every statement built from this filter
  // INNER JOINs `devices` under this same WHERE, so the predicate covers them all.
  const conditions: SQL[] = [eq(devices.isEphemeral, false), notParkedDeviceCondition()];
  const deviceOrgFilter = orgScope.applyTo(devices.orgId);
  if (deviceOrgFilter) conditions.push(deviceOrgFilter);
  if (perms?.allowedSiteIds) {
    if (perms.allowedSiteIds.length === 0) return { kind: 'empty' };
    conditions.push(inArray(devices.siteId, perms.allowedSiteIds));
  }
  conditions.push(...siteFilter.conditions);

  if (search) {
    const escaped = search.replace(/[%_\\]/g, '\\$&');
    conditions.push(sql`LOWER(${softwareInventory.name}) LIKE LOWER(${'%' + escaped + '%'})`);
  }
  if (vendor) {
    const escaped = vendor.replace(/[%_\\]/g, '\\$&');
    conditions.push(sql`LOWER(COALESCE(${softwareInventory.vendor}, '')) LIKE LOWER(${'%' + escaped + '%'})`);
  }

  return {
    kind: 'filter',
    policyStatusCtes: policyStatusCtes(auth, orgScope.applyTo(softwarePolicies.orgId)),
    inventoryWhere: and(...conditions) ?? sql`TRUE`,
    statusPredicate: policyStatusPredicate(params.policyStatus),
  };
}

/**
 * `WITH policy_rule, policy_title_status, titles`: `titles` holds one row per
 * title key (`name_key`, `vendor_key`, the GROUP BY expressions) plus the
 * given aggregate columns. Callers select `FROM titles t` and LEFT JOIN
 * `policy_title_status ps` with `titleStatusJoin`.
 */
export function withTitles(filter: InventoryTitleFilter, aggregates: SQL): SQL {
  return sql`WITH ${filter.policyStatusCtes},
    titles AS (
      SELECT
        LOWER(${softwareInventory.name}) AS name_key,
        LOWER(COALESCE(${softwareInventory.vendor}, '')) AS vendor_key,
        ${aggregates}
      FROM ${softwareInventory}
      INNER JOIN ${devices} ON ${softwareInventory.deviceId} = ${devices.id}
      LEFT JOIN ${deviceSoftwareInventoryState} ON ${inventoryStateJoin()}
      WHERE ${filter.inventoryWhere}
      GROUP BY name_key, vendor_key
    )`;
}

export const titleStatusJoin = sql`LEFT JOIN policy_title_status ps ON ps.name_key = t.name_key AND ps.vendor_key = t.vendor_key`;

export type InventoryTitleKeyRow = {
  name: string;
  vendor: string | null;
  policyStatus: PolicyStatus;
  allowedRequired: boolean;
};

/**
 * The title keys a filter matches, for "act on every matching title": at most
 * `limit` rows in the stable order `LOWER(name) ASC, LOWER(COALESCE(vendor, ''))
 * ASC`, each with the same policy status and `allowedRequired` the list shows.
 * Read `cap + 1` to tell "exactly cap" from "more than cap". `name` and
 * `vendor` are the spellings the list row shows (MIN over the key's rows).
 */
export async function selectInventoryTitleKeys(
  filter: InventoryTitleFilter,
  limit: number,
): Promise<InventoryTitleKeyRow[]> {
  const rows = await db.execute(sql`
    ${withTitles(filter, sql`MIN(${softwareInventory.name}) AS name, MIN(${softwareInventory.vendor}) AS vendor`)}
    SELECT t.name, t.vendor, ps.policy_status AS policy_status, COALESCE(ps.allowed_required, false) AS allowed_required
    FROM titles t
    ${titleStatusJoin}
    WHERE ${filter.statusPredicate}
    ORDER BY t.name_key ASC, t.vendor_key ASC
    LIMIT ${limit}
  `);
  return (rows as unknown as Array<{
    name: string;
    vendor: string | null;
    policy_status: Exclude<PolicyStatus, 'no_policy'> | null;
    allowed_required: boolean;
  }>).map((row) => ({
    name: row.name,
    vendor: row.vendor,
    policyStatus: row.policy_status ?? 'no_policy',
    allowedRequired: row.allowed_required === true,
  }));
}

/** GET / — software titles aggregated across the caller's devices. */
export async function listInventory(params: InventoryTitleFilterParams & {
  limit: number;
  offset: number;
  sortBy: 'name' | 'vendor' | 'deviceCount' | 'lastSeen';
  sortOrder: 'asc' | 'desc';
}) {
  const { limit, offset, sortBy, sortOrder } = params;

  const filter = await buildInventoryTitleFilter(params);
  if ('error' in filter) return filter;
  if (filter.kind === 'empty') return { data: [], pagination: { total: 0, limit, offset } };

  // Titles left after the status filter.
  const countResult = await db.execute(sql`
    ${withTitles(filter, sql`1 AS one`)}
    SELECT COUNT(*) AS total FROM titles t
    ${titleStatusJoin}
    WHERE ${filter.statusPredicate}
  `);
  const total = Number((countResult[0] as { total: string } | undefined)?.total ?? 0);

  const sortColumn =
    sortBy === 'name' ? sql`t.name` :
    sortBy === 'vendor' ? sql`t.vendor` :
    sortBy === 'lastSeen' ? sql`t.last_seen` :
    sql`t.device_count`;
  const orderDir = sortOrder === 'asc' ? sql`ASC` : sql`DESC`;

  // The key columns break ties in the sort's direction, so equal device
  // counts (or names) never repeat or drop a title across pages.
  const rows = await db.execute(sql`
    ${withTitles(filter, sql`
      MIN(${softwareInventory.name}) AS name,
      MIN(${softwareInventory.vendor}) AS vendor,
      COUNT(DISTINCT ${softwareInventory.deviceId}) AS device_count,
      COUNT(DISTINCT ${softwareInventory.deviceId}) FILTER (WHERE ${softwareInventory.scope} = 'user') AS per_user_device_count,
      BOOL_OR(${softwareInventory.scope} IS NOT DISTINCT FROM 'store') AS store_app,
      MIN(${softwareLastSeen()}) AS first_seen,
      MAX(${softwareLastSeen()}) AS last_seen,
      jsonb_agg(DISTINCT jsonb_build_object('version', ${softwareInventory.version}, 'device_id', ${softwareInventory.deviceId}))
        FILTER (WHERE ${softwareInventory.version} IS NOT NULL) AS version_data`)}
    SELECT
      t.name, t.vendor, t.device_count, t.per_user_device_count, t.store_app, t.first_seen, t.last_seen, t.version_data,
      ps.policy_status AS policy_status,
      COALESCE(ps.allowed_required, false) AS allowed_required
    FROM titles t
    ${titleStatusJoin}
    WHERE ${filter.statusPredicate}
    ORDER BY ${sortColumn} ${orderDir}, t.name_key ${orderDir}, t.vendor_key ${orderDir}
    LIMIT ${limit} OFFSET ${offset}
  `);

  const data = (rows as unknown as Array<{
    name: string;
    vendor: string | null;
    device_count: string;
    per_user_device_count: string;
    store_app: boolean;
    first_seen: string | null;
    last_seen: string | null;
    version_data: Array<{ version: string; device_id: string }> | null;
    policy_status: Exclude<PolicyStatus, 'no_policy'> | null;
    allowed_required: boolean;
  }>).map((row) => {
    // Collapse version_data into {version, count} pairs
    const versionCounts: Record<string, number> = {};
    if (row.version_data) {
      for (const entry of row.version_data) {
        const v = entry.version || 'Unknown';
        versionCounts[v] = (versionCounts[v] ?? 0) + 1;
      }
    }
    const versions = Object.entries(versionCounts)
      .map(([version, count]) => ({ version, count }))
      .sort((a, b) => b.count - a.count);

    return {
      name: row.name,
      vendor: row.vendor,
      deviceCount: Number(row.device_count),
      // Devices with a copy that one user installed: no policy or removal reaches it (#15396).
      perUserDeviceCount: Number(row.per_user_device_count ?? 0),
      // Listed under its package name, which no other program has; policies ignore it (#15369).
      storeApp: row.store_app === true,
      versions,
      firstSeen: row.first_seen,
      lastSeen: row.last_seen,
      policyStatus: (row.policy_status ?? 'no_policy') as PolicyStatus,
      allowedRequired: row.allowed_required === true,
    };
  });

  return { data, pagination: { total, limit, offset } };
}

/** GET /names — distinct software-name search (filter picker). */
export async function searchInventoryNames(params: {
  auth: AuthContext;
  perms: Pick<UserPermissions, 'allowedSiteIds'> | undefined;
  orgId?: string;
  q: string;
  limit: number;
}) {
  const { auth, perms, q, limit } = params;
  const pattern = `%${escapeLike(q)}%`;

  if (perms?.allowedSiteIds?.length === 0) {
    return { data: [] as string[] };
  }

  // Same org-axis resolution as the sibling read routes (`GET /` and the
  // observations route): honour an explicit `?orgId=` after an access check
  // instead of silently ignoring it and aggregating every reachable org.
  const orgScope = resolveOrgReadScope(auth, params.orgId);
  if ('error' in orgScope) return { error: orgScope.error, status: orgScope.status } satisfies InventoryReadError;

  const conditions: SQL[] = [
    eq(devices.isEphemeral, false), notParkedDeviceCondition(),
    sql`${softwareInventory.name} ILIKE ${pattern}`,
  ];
  const orgCondition = orgScope.applyTo(devices.orgId);
  if (orgCondition) conditions.push(orgCondition);
  if (perms?.allowedSiteIds) {
    conditions.push(inArray(devices.siteId, perms.allowedSiteIds));
  }
  const whereClause = and(...conditions);

  // Keep the authorization predicate inside the DISTINCT statement and before
  // ORDER/LIMIT. RLS protects the org axis on software_inventory, while the
  // current-device join enforces the app-layer site axis and excludes ephemeral
  // or stale/mismatched inventory rows from the picker.
  const rows = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('statement_timeout', ${`${NAME_SEARCH_TIMEOUT_MS}ms`}, true)`
    );
    return tx.execute(sql`
      SELECT DISTINCT ${softwareInventory.name} AS name
      FROM ${softwareInventory}
      INNER JOIN ${devices}
        ON ${softwareInventory.deviceId} = ${devices.id}
        AND ${softwareInventory.orgId} = ${devices.orgId}
      WHERE ${whereClause}
      ORDER BY ${softwareInventory.name}
      LIMIT ${limit}
    `);
  });

  const names = (rows as unknown as Array<{ name: string }>).map((row) => row.name);
  return { data: names };
}

/** GET /:name/devices — devices that carry one software title. */
export async function listInventoryDevices(params: {
  auth: AuthContext;
  perms: Pick<UserPermissions, 'allowedSiteIds'> | undefined;
  orgId?: string;
  /** Only this site's devices (`?siteId=`); omitted = no site filter. */
  siteId?: string;
  softwareName: string;
  vendor?: string;
  limit: number;
  offset: number;
}) {
  const { auth, perms, softwareName, vendor, limit, offset } = params;

  const orgScope = resolveOrgReadScope(auth, params.orgId);
  if ('error' in orgScope) {
    return { error: orgScope.error, status: orgScope.status } satisfies InventoryReadError;
  }
  const siteFilter = await resolveInventorySiteFilter(auth, perms, params.siteId, params.orgId);
  if ('error' in siteFilter) return siteFilter;

  const conditions: SQL[] = [
    sql`LOWER(${softwareInventory.name}) = LOWER(${softwareName})`,
    ...siteFilter.conditions,
  ];
  const deviceOrgFilter = orgScope.applyTo(devices.orgId);
  if (deviceOrgFilter) conditions.push(deviceOrgFilter);
  if (perms?.allowedSiteIds) {
    if (perms.allowedSiteIds.length === 0) {
      return {
        data: [],
        pagination: { total: 0, limit, offset },
      };
    }
    conditions.push(inArray(devices.siteId, perms.allowedSiteIds));
  }

  if (vendor) {
    conditions.push(sql`LOWER(COALESCE(${softwareInventory.vendor}, '')) = LOWER(${vendor})`);
  }

  const whereClause = and(...conditions);

  const countResult = await db
    .select({ count: sql<number>`count(*)` })
    .from(softwareInventory)
    .innerJoin(devices, eq(softwareInventory.deviceId, devices.id))
    .where(whereClause);
  const total = Number(countResult[0]?.count ?? 0);

  const rows = await db
    .select({
      deviceId: devices.id,
      hostname: devices.hostname,
      osType: devices.osType,
      osVersion: devices.osVersion,
      version: softwareInventory.version,
      lastSeen: softwareLastSeen(),
    })
    .from(softwareInventory)
    .innerJoin(devices, eq(softwareInventory.deviceId, devices.id))
    .leftJoin(deviceSoftwareInventoryState, inventoryStateJoin())
    .where(whereClause)
    .orderBy(desc(softwareLastSeen()), desc(softwareInventory.id))
    .limit(limit)
    .offset(offset);

  return {
    data: rows,
    pagination: { total, limit, offset },
  };
}
