import { neverAutoPrepare } from '../../db/autoPrepare';
import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { and, eq, inArray, sql, asc, desc, type SQL, type Column } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { requirePermission, requireScope } from '../../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import { db, getCurrentDbAccessContext } from '../../db';
import { PG_UUID_REGEX } from '../../utils/uuid';
import { readOwnPartnerAxisRows } from '../../db/partnerAxisRead';
import { patches, patchApprovals, devices, devicePatches, organizations, sites } from '../../db/schema';
import { escapeLike } from '../../utils/sql';
import {
  listPatchDevicesSchema,
  listPatchesSchema,
  listSourcesSchema,
  PATCH_SELECTION_MAX_ROWS,
  patchIdParamSchema,
  type PatchFilterField,
  type PatchFilterGroup
} from './schemas';
import { getPagination, inferPatchOs, resolvePartnerIdForOrg } from './helpers';
import { listedApprovals } from '../../services/patchManualDecisions';
import { loadPatchInstallFailures } from '../../services/patchInstallFailures';
import { catalogSeveritySource, loadCatalogReportedSeverities } from '../../services/patchSeveritySource';
import {
  listOutstandingDevices,
  loadOutstandingDeviceCounts,
  outstandingDeviceRow,
  resolveOutstandingDeviceScope
} from '../../services/patchOutstandingDevices';
import {
  catalogEffectivePatchCategorySql,
  catalogEffectivePatchSeveritySql,
  GROUPED_CATALOG_EFFECTIVE_PATCH_CATEGORY_SQL,
  GROUPED_CATALOG_EFFECTIVE_PATCH_SEVERITY_SQL,
  SHARED_PATCH_SEVERITY_SQL,
} from '../../services/patchSeverityOverlay';
import {
  catalogEffectiveDescriptionSql,
  catalogEffectiveIdentitySql,
  catalogEffectiveRequiresRebootSql,
  catalogRowVisibleSql,
  groupedCatalogEffectiveValuesSql,
} from '../../services/patchReportedAttributes';

// Whitelist mapping sort keys (validated by listPatchesSchema) to real columns.
// Never pass raw user input into orderBy — only keys present here are honored.
// `severity` is not a column here: it sorts on the request's resolved severity
// expression (see `resolvedSeverity` in the handler), so it is mapped there.
//
// `severity` sorts on a `patch_severity` enum value, and Postgres orders enums
// by declaration order (critical, important, moderate, low, unknown), not
// alphabetically, so ascending is most-severe-first. Keep the
// `::patch_severity` cast on the resolved expression or this silently becomes
// an alphabetical text sort.
//
// This is the order of a caller that sends none of the catalog view's
// parameters. The view (`catalogViewTerms`) sorts by the keys of the patches
// page, `os` and `approvalStatus` among them, with missing values last.
const PATCH_SORT_COLUMNS: Record<string, Column> = {
  title: patches.title,
  source: patches.source,
  releaseDate: patches.releaseDate,
  createdAt: patches.createdAt
};

type CatalogValues = {
  title: SQL<string>;
  description: SQL<string | null>;
  vendor: SQL<string | null>;
  packageId: SQL<string | null>;
  version: SQL<string | null>;
  releaseDate: SQL<string | null>;
  requiresReboot: SQL<boolean>;
  severity: SQL<string>;
  category: SQL<string | null>;
};

// The device OS for a row whose source and osTypes do not decide it
// (inferPatchOs). Scoped by RLS alone, as before the list was scoped by device:
// it reads every device row of the patch that the request's DB context can
// see. `accessibleOrgIds` (the DB context's own list, the one RLS reads
// through `breeze_accessible_org_ids()`) is bound as an explicit predicate as
// well, so the planner drops other tenants' rows with one cheap array test
// before the per-row RLS function runs; it admits exactly the rows RLS admits,
// and RLS still applies. `null` (system scope, or no context) adds nothing.
function inferredOsSql(accessibleOrgIds: readonly string[] | null) {
  const orgPredicate = accessibleOrgIds
    ? sql`AND "device_patches"."org_id" = ANY(${sql.param([...accessibleOrgIds])}::uuid[])`
    : sql``;
  return sql<string | null>`(
          SELECT "devices"."os_type"
          FROM "device_patches"
          INNER JOIN "devices" ON "devices"."id" = "device_patches"."device_id"
          WHERE "device_patches"."patch_id" = "patches"."id" ${orgPredicate}
          ORDER BY "device_patches"."last_checked_at" DESC NULLS LAST
          LIMIT 1
        )`;
}

/** The columns of one list row; both paths below select exactly these. */
function catalogListSelection(values: CatalogValues & { inferredOs: SQL<string | null> }) {
  return {
    id: patches.id,
    title: values.title,
    // The caller's own devices' reports (patchReportedAttributes.ts).
    description: values.description,
    source: patches.source,
    // Catalog identity: the web tells same-title rows apart with it (#9533).
    externalId: patches.externalId,
    vendor: values.vendor,
    packageId: values.packageId,
    version: values.version,
    cveIds: patches.cveIds,
    severity: values.severity,
    // #13576: effective category, scoped like the severity, so the patch
    // drawer sees a macOS major upgrade (apple + `feature`) as manual.
    category: values.category,
    osTypes: patches.osTypes,
    inferredOs: values.inferredOs,
    releaseDate: values.releaseDate,
    requiresReboot: values.requiresReboot,
    downloadSizeMb: patches.downloadSizeMb,
    createdAt: patches.createdAt
  };
}

/**
 * What a list page asks the catalog for (`catalogViewQueryShape`). GET /patches
 * and GET /update-rings/:id/patches read it with the same terms, each over its
 * own values and its own visible rows.
 */
export type CatalogView = {
  search?: string;
  filter?: PatchFilterGroup;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  /** The routes' single-value filters, which narrow the view as well. */
  source?: string;
  severity?: string;
  osPredicate?: SQL;
  /** Only rows a device in the caller's scope still needs. */
  needed?: 'true';
};

export type CatalogDecisions = { approved: string[]; rejected: string[]; deferred: string[] };

/** The values of one catalog row that the view searches, filters and sorts by: those the row shows. */
export type CatalogViewValues = Pick<CatalogValues, 'title' | 'vendor' | 'packageId' | 'description' | 'releaseDate' | 'severity'> & {
  inferredOs: SQL<string | null>;
  /** A device in the caller's scope still needs it: the rule of `outstandingDeviceCount`. */
  needed: SQL;
};

const filterNames = (group: PatchFilterGroup, field: PatchFilterField): boolean =>
  group.conditions.some((entry) => ('conditions' in entry ? filterNames(entry, field) : entry.field === field));

/** Whether the view cannot be read without the decision on every visible patch. */
export const catalogViewReadsDecisions = (view: CatalogView): boolean =>
  view.sortBy === 'approvalStatus' || (view.filter !== undefined && filterNames(view.filter, 'approvalStatus'));

const isOneOf = (ids: string[]): SQL => sql`${patches.id} = ANY(${sql.param(ids)}::uuid[])`;

/** The rule of `inferPatchOs` (helpers.ts), which names the OS a row shows, in SQL. */
function shownOsSql(inferredOs: SQL<string | null>): SQL {
  const known = (value: SQL) => sql`CASE WHEN lower(${value}) IN ('windows', 'macos', 'linux') THEN lower(${value}) END`;
  return sql`COALESCE(${known(sql`(${patches.osTypes})[1]`)}, ${known(sql`(${inferredOs})::text`)},
    CASE ${patches.source}::text WHEN 'microsoft' THEN 'windows' WHEN 'apple' THEN 'macos' WHEN 'linux' THEN 'linux' ELSE 'unknown' END)`;
}

/** The OS of the caller's device that reported the patch last: over the grouped rows, or read for one catalog row. */
const groupedLatestOsSql = () => sql<string | null>`(array_agg(${devices.osType} ORDER BY ${devicePatches.lastCheckedAt} DESC NULLS LAST, ${devicePatches.id} DESC))[1]`;
export function catalogLatestOsSql(deviceScope: SQL[] | null): SQL<string | null> {
  if (!deviceScope) return sql<string | null>`NULL::text`;
  // Nested once more, as in patchReportedAttributes.ts: a single-table select
  // strips the table from the columns of a selected fragment's top level.
  return sql<string | null>`${sql`(
    SELECT ${devices.osType} FROM ${devicePatches}
    INNER JOIN ${devices} ON ${devices.id} = ${devicePatches.deviceId}
    WHERE ${and(eq(devicePatches.patchId, patches.id), ...deviceScope)}
    ORDER BY ${devicePatches.lastCheckedAt} DESC NULLS LAST, ${devicePatches.id} DESC
    LIMIT 1
  )`}`;
}

/**
 * The rows of a ring's view, for a read that joins `patches` to their device
 * rows once and groups by `patches.id`, instead of a subquery for each value
 * and patch. A ring's list takes its values from two sets of devices: the
 * ring's own, and for the identity after them the caller's (`callerScope`).
 * `inRing` and `inScope` say for a joined device row which of them it is in.
 */
export function ringViewSource(ringDeviceIds: readonly string[], callerScope: SQL[] | null) {
  const inRing = sql`(ring_device.id IS NOT NULL)`;
  const inScope = sql`COALESCE(caller_device.in_scope, false)`;
  const latest = (reported: SQL | Column, among: SQL) => sql`(array_agg(${reported} ORDER BY ${devicePatches.lastCheckedAt} DESC NULLS LAST, ${devicePatches.id} DESC)
    FILTER (WHERE ${reported} IS NOT NULL AND ${among}))[1]`;
  // Without a device scope these are the shared values, each the curated one
  // where the curated catalog describes the row (patchReportedAttributes.ts).
  const shared = catalogEffectiveIdentitySql(null);
  const curated = (value: SQL, otherwise: SQL) => sql`CASE WHEN ${patches.curatedCatalogId} IS NOT NULL THEN ${value} ELSE ${otherwise} END`;
  const reported = (column: SQL | Column) => sql`${latest(column, inRing)}, ${latest(column, inScope)}`;
  const anyScope = ringDeviceIds.length > 0 || callerScope !== null;
  return {
    // One parameter and one test of the scope, however many values read them.
    ringDevice: sql`unnest(${sql.param([...ringDeviceIds])}::uuid[]) AS ring_device(id)`,
    onRingDevice: sql`ring_device.id = ${devicePatches.deviceId}`,
    callerDevice: sql`LATERAL (SELECT ${callerScope ? and(...callerScope)! : sql`false`} AS in_scope) AS caller_device`,
    /** The device rows that any value or the visibility needs. */
    deviceRows: sql`(${inRing} OR ${inScope})`,
    /** `catalogRowVisibleSql(callerScope)` over the grouped rows. */
    visible: sql`bool_or(${inScope})`,
    values: {
      title: sql<string>`${curated(shared.title, sql`COALESCE(${reported(devicePatches.reportedTitle)}, ${shared.title})`)}`,
      vendor: sql<string | null>`${anyScope ? curated(shared.vendor, sql`COALESCE(${reported(devicePatches.reportedVendor)}, NULL::text)`) : shared.vendor}`,
      packageId: sql<string | null>`COALESCE(${reported(devicePatches.reportedPackageId)}, ${shared.packageId})`,
      version: sql<string | null>`COALESCE(${reported(devicePatches.availableVersion)}, ${shared.version})`,
      releaseDate: sql<string | null>`COALESCE(${reported(sql`${devicePatches.reportedReleaseDate}::text`)}, ${shared.releaseDate})`,
      description: sql<string | null>`${latest(devicePatches.reportedDescription, inRing)}`,
      severity: sql<string>`COALESCE(${SHARED_PATCH_SEVERITY_SQL}, ${latest(sql`${devicePatches.reportedSeverity}::text`, inRing)}, 'unknown')::patch_severity`,
      inferredOs: sql<string | null>`(array_agg(${devices.osType} ORDER BY ${devicePatches.lastCheckedAt} DESC NULLS LAST, ${devicePatches.id} DESC) FILTER (WHERE ${inScope}))[1]`,
      needed: sql`COALESCE(bool_or(${inScope} AND ${outstandingDeviceRow()}), false)`,
    },
  };
}

/**
 * The view's conditions and order over the values a row shows.
 *
 * `matches` holds the search and every filter except a choice of sources, which
 * `sources` holds apart (null = all): the number beside each source then counts
 * the rows that choosing it shows. "Is not" on a source is no such choice and
 * stays in `matches`. In `orderBy` a missing value stands last in both
 * directions, and the unique `id` breaks ties, so that pages never overlap.
 */
export function catalogViewTerms(view: CatalogView, values: CatalogViewValues, decisions: CatalogDecisions | null) {
  const { approved, rejected, deferred } = decisions ?? { approved: [], rejected: [], deferred: [] };
  const fields: Record<PatchFilterField, SQL> = {
    severity: sql`(${values.severity})::text`,
    os: shownOsSql(values.inferredOs),
    source: sql`${patches.source}::text`,
    approvalStatus: sql`CASE WHEN ${isOneOf(approved)} THEN 'approved' WHEN ${isOneOf(rejected)} THEN 'rejected' WHEN ${isOneOf(deferred)} THEN 'deferred' ELSE 'pending' END`,
  };
  const meets = (group: PatchFilterGroup): SQL => {
    const parts = group.conditions.map((entry) => {
      if ('conditions' in entry) return meets(entry);
      const list = sql`${sql.param(Array.isArray(entry.value) ? entry.value : [entry.value])}::text[]`;
      return entry.operator === 'equals' || entry.operator === 'in'
        ? sql`${fields[entry.field]} = ANY(${list})`
        : sql`${fields[entry.field]} <> ALL(${list})`;
    });
    return sql`(${parts.reduce((all, part) => (group.operator === 'OR' ? sql`${all} OR ${part}` : sql`${all} AND ${part}`))})`;
  };

  const conditions: SQL[] = [];
  let sources: Set<string> | null = view.source ? new Set([view.source]) : null;
  if (view.filter) {
    const { operator, conditions: entries } = view.filter;
    for (const entry of operator === 'AND' || entries.length === 1 ? entries : [view.filter]) {
      if ('conditions' in entry || entry.field !== 'source' || entry.operator === 'notEquals' || entry.operator === 'notIn') {
        conditions.push(meets('conditions' in entry ? entry : { operator: 'AND', conditions: [entry] }));
        continue;
      }
      const chosen: string[] = Array.isArray(entry.value) ? entry.value : [entry.value];
      sources = new Set(chosen.filter((source) => sources === null || sources.has(source)));
    }
  }
  if (view.severity) conditions.push(sql`${fields.severity} = ${view.severity}`);
  if (view.osPredicate) conditions.push(view.osPredicate);
  if (view.needed) conditions.push(values.needed);
  if (view.search) {
    const pattern = `%${escapeLike(view.search)}%`;
    const texts = [values.title, values.vendor, values.packageId, sql`${patches.externalId}`, sql`array_to_string(${patches.cveIds}, ' ')`, values.description];
    conditions.push(sql`(${texts.map((text) => sql`COALESCE(${text} ILIKE ${pattern}, false)`).reduce((any, one) => sql`${any} OR ${one}`)})`);
  }

  const sorts: Record<string, SQL> = {
    title: sql`lower(${values.title})`,
    severity: sql`NULLIF((${values.severity})::patch_severity, 'unknown')`,
    source: fields.source,
    os: sql`NULLIF(${fields.os}, 'unknown')`,
    releaseDate: sql`${values.releaseDate}`,
    approvalStatus: sql`CASE WHEN ${isOneOf(approved)} THEN 2 WHEN ${isOneOf(rejected)} THEN 3 WHEN ${isOneOf(deferred)} THEN 1 ELSE 0 END`,
    createdAt: sql`${patches.createdAt}`,
  };
  const sort = sorts[view.sortBy ?? 'createdAt']!;
  const orderBy = (view.sortDir ?? (view.sortBy ? 'asc' : 'desc')) === 'asc'
    ? [sql`${sort} ASC NULLS LAST`, asc(patches.id)]
    : [sql`${sort} DESC NULLS LAST`, desc(patches.id)];
  const matches = conditions.length === 0
    ? sql<boolean>`true`
    : sql<boolean>`${sql`(${conditions.reduce((all, one) => sql`${all} AND ${one}`)})`}`;
  return { matches, sources, orderBy };
}

/** One page, the counts and the totals, all taken from the same visible rows in list order. */
export function pageOfCatalogView(
  visible: ReadonlyArray<{ id: string; source: string; matches: boolean }>,
  sources: ReadonlySet<string> | null,
  { limit, offset }: { limit: number; offset: number },
) {
  const counts = emptySourceCounts();
  const matching: string[] = [];
  for (const row of visible) {
    if (!row.matches) continue;
    counts[row.source] = (counts[row.source] ?? 0) + 1;
    if (sources === null || sources.has(row.source)) matching.push(row.id);
  }
  return { pageIds: matching.slice(offset, offset + limit), counts, total: matching.length, catalogTotal: visible.length };
}

/** One visible row of the view; the last three only for `rows=selection`. */
export type VisibleCatalogRow = { id: string; source: string; matches: boolean; title?: string; version?: string | null; externalId?: string };
/** What the view reads of every visible row; for a selection also what tells it from another one of the same title. */
export const visibleCatalogColumns = (
  matches: SQL<boolean>,
  values: Pick<CatalogValues, 'title' | 'version'>,
  forSelection: boolean,
): Record<string, SQL | PgColumn> => ({
  id: patches.id,
  source: patches.source,
  matches,
  ...(forSelection ? { title: values.title, version: values.version, externalId: patches.externalId } : {}),
});
type SelectionStatus = { approvalStatus: string; deferUntil: string | null; approvedByRing?: boolean };

/**
 * The answer to `rows=selection`: the matching rows of `visible`, in its order,
 * each with its decision. With more than `PATCH_SELECTION_MAX_ROWS` of them it
 * holds the first ones and says so.
 */
export function catalogSelectionAnswer(
  visible: readonly VisibleCatalogRow[],
  sources: ReadonlySet<string> | null,
  statusOf: (patchId: string) => SelectionStatus,
) {
  const matching = visible.filter((row) => row.matches && (sources === null || sources.has(row.source)));
  return {
    data: matching.slice(0, PATCH_SELECTION_MAX_ROWS).map(({ matches: _matches, ...row }) => ({ ...row, ...statusOf(row.id) })),
    total: matching.length,
    truncated: matching.length > PATCH_SELECTION_MAX_ROWS,
  };
}

/** `rows` in the order of `ids`; an id without a row is left out. */
export function inOrderOf<Row extends { id: string }>(ids: readonly string[], rows: readonly Row[]): Row[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

type CatalogListOptions = {
  deviceScope: SQL[] | null;
  severity?: string;
  osPredicate?: SQL;
  sortBy?: string;
  orderByClause: (sortColumn: Column | SQL) => SQL[];
  limit: number;
  offset: number;
};

/**
 * The org list RLS reads for this request: the DB context's own list
 * (serialized into `breeze.accessible_org_ids`). `null`, adding no predicate,
 * when the context is unrestricted (system), absent, has no list, or holds a
 * value `breeze_accessible_org_ids()` would reject (it then denies every row,
 * which RLS keeps doing on its own; a `::uuid[]` cast would throw instead).
 */
function rlsAccessibleOrgIds(): string[] | null {
  const context = getCurrentDbAccessContext();
  if (!context || context.scope === 'system' || !Array.isArray(context.accessibleOrgIds)) return null;
  const ids = context.accessibleOrgIds;
  return ids.every((id) => PG_UUID_REGEX.test(id)) ? ids : null;
}

const emptySourceCounts = (): Record<string, number> => ({
  microsoft: 0,
  apple: 0,
  linux: 0,
  third_party: 0,
  custom: 0,
});

/** A system-scope caller's ?orgId=: the rows a device of that organization reported. */
const reportedInOrgSql = (orgId: string): SQL => sql`EXISTS (
        SELECT 1 FROM ${devicePatches} dp
        INNER JOIN ${devices} d ON d.id = dp.device_id
        WHERE dp.patch_id = ${patches.id} AND d.org_id = ${orgId}
      )`;

/**
 * One page of the catalog for a system-scope caller: the whole catalog,
 * narrowed only by an explicit ?orgId=. Per-row values read the device scope
 * through correlated subqueries (#9387).
 */
async function loadSystemCatalogPage(opts: CatalogListOptions & { orgId?: string; sourcePredicate?: SQL }) {
  const { deviceScope } = opts;
  // #9387: `patches.severity` is trusted-source-only and stays 'unknown'
  // forever for microsoft/apple/linux rows, so the catalog showed almost the
  // whole Windows volume as Unrated. Resolve it the way the ring list and
  // patchEligibility.ts do — trusted value when known, otherwise the most
  // severe value the caller's own devices reported (never another tenant's:
  // the fallback is pinned to `deviceScope`). The column, the ?severity=
  // filter, and the severity sort all use this one expression, so they
  // cannot disagree.
  const resolvedSeverity = catalogEffectivePatchSeveritySql(deviceScope);
  // Identity the caller's own devices reported (patchReportedAttributes.ts).
  const identity = catalogEffectiveIdentitySql(deviceScope);

  const conditions: SQL[] = [];
  if (opts.sourcePredicate) conditions.push(opts.sourcePredicate);
  if (opts.severity) conditions.push(sql`${resolvedSeverity} = ${opts.severity}`);
  if (opts.osPredicate) conditions.push(opts.osPredicate);
  if (opts.orgId) {
    conditions.push(reportedInOrgSql(opts.orgId));
  }
  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const sortColumn: Column | SQL = opts.sortBy === 'severity'
    ? resolvedSeverity
    : opts.sortBy === 'title'
      ? identity.title
      : (opts.sortBy && PATCH_SORT_COLUMNS[opts.sortBy]) || patches.createdAt;

  const patchList = await db
    .select(catalogListSelection({
      ...identity,
      description: catalogEffectiveDescriptionSql(deviceScope),
      requiresReboot: catalogEffectiveRequiresRebootSql(deviceScope),
      severity: resolvedSeverity,
      category: catalogEffectivePatchCategorySql(deviceScope),
      inferredOs: inferredOsSql(null),
    }))
    .from(patches)
    .where(whereClause)
    .orderBy(...opts.orderByClause(sortColumn))
    .limit(opts.limit)
    .offset(opts.offset);

  const countResult = await db
    .select({ count: sql<number>`count(*)` })
    .from(patches)
    .where(whereClause);

  // Per-source counts (ignores the source filter so the chips reflect
  // the full breakdown of all visible patches).
  const sourceConditions = conditions.filter((c) => c !== opts.sourcePredicate);
  const sourceCounts = await db
    .select({ source: patches.source, count: sql<number>`count(*)::int` })
    .from(patches)
    .where(sourceConditions.length > 0 ? and(...sourceConditions) : undefined)
    .groupBy(patches.source);
  const counts = emptySourceCounts();
  for (const row of sourceCounts) counts[row.source] = Number(row.count);

  return { patchList, counts, total: Number(countResult[0]?.count ?? 0) };
}

/**
 * One page of the catalog for an organization- or partner-scope caller: only
 * the rows a device in `deviceScope` reported (patchReportedAttributes.ts).
 *
 * The caller's visible set is resolved ONCE per request. Statement 1 joins
 * `patches` to the scoped device rows and groups by `patches.id` (a group per
 * visible row, the rule `catalogRowVisibleSql` states), applies the os and
 * severity filters, sorts, and returns only each row's id and source; the
 * source counts, the total and the page come from that one result. Statement 2
 * reads the page's values with the grouped fragments, over the same scope,
 * for those ids only. Every device_patches row these read passes RLS and the
 * device scope, as before.
 */
async function loadScopedCatalogPage(opts: CatalogListOptions & { source?: string }) {
  const counts = emptySourceCounts();
  const { deviceScope } = opts;
  if (!deviceScope) return { patchList: [], counts, total: 0 };

  const grouped = groupedCatalogEffectiveValuesSql();
  const resolvedSeverity = GROUPED_CATALOG_EFFECTIVE_PATCH_SEVERITY_SQL;
  const sortColumn: Column | SQL = opts.sortBy === 'severity'
    ? resolvedSeverity
    : opts.sortBy === 'title'
      ? grouped.title
      : (opts.sortBy && PATCH_SORT_COLUMNS[opts.sortBy]) || patches.createdAt;

  // 1. Every visible row that passes the os and severity filters, in list
  // order. Not narrowed by ?source=, so the per-source chips count them all.
  const visible = await db
    .select({ id: patches.id, source: patches.source })
    .from(patches)
    .innerJoin(devicePatches, eq(devicePatches.patchId, patches.id))
    .innerJoin(devices, eq(devices.id, devicePatches.deviceId))
    .where(and(opts.osPredicate, ...deviceScope))
    .groupBy(patches.id)
    .having(opts.severity ? sql`${resolvedSeverity} = ${opts.severity}` : undefined)
    .orderBy(...opts.orderByClause(sortColumn));

  for (const row of visible) counts[row.source] = (counts[row.source] ?? 0) + 1;
  // The order is total (`id` breaks ties), so filtering the sorted rows keeps
  // the order a source-filtered sort would give.
  const matching = opts.source ? visible.filter((row) => row.source === opts.source) : visible;
  const pageIds = matching.slice(opts.offset, opts.offset + opts.limit).map((row) => row.id);
  if (pageIds.length === 0) return { patchList: [], counts, total: matching.length };

  const patchList = await readScopedCatalogRows(pageIds, deviceScope, inferredOsSql(rlsAccessibleOrgIds()));
  return { patchList, counts, total: matching.length };
}

/** Statement 2 of the scoped paths: the values of the page's rows, over the same device scope, in the page's order. */
async function readScopedCatalogRows(pageIds: string[], deviceScope: SQL[], inferredOs: SQL<string | null>) {
  if (pageIds.length === 0) return [];
  const rows = await db
    .select(catalogListSelection({
      ...groupedCatalogEffectiveValuesSql(),
      severity: GROUPED_CATALOG_EFFECTIVE_PATCH_SEVERITY_SQL,
      category: GROUPED_CATALOG_EFFECTIVE_PATCH_CATEGORY_SQL,
      inferredOs,
    }))
    .from(patches)
    .innerJoin(devicePatches, eq(devicePatches.patchId, patches.id))
    .innerJoin(devices, eq(devices.id, devicePatches.deviceId))
    .where(and(inArray(patches.id, pageIds), inArray(devicePatches.patchId, pageIds), ...deviceScope))
    .groupBy(patches.id);
  return inOrderOf(pageIds, rows);
}

type CatalogViewOptions = {
  system: boolean;
  deviceScope: SQL[] | null;
  orgId?: string;
  view: CatalogView;
  decisions: CatalogDecisions | null;
};

/** The values a system-scope caller's rows show: correlated, as the whole catalog also holds rows no device reported. */
const systemViewValues = (deviceScope: SQL[] | null) => ({
  ...catalogEffectiveIdentitySql(deviceScope),
  description: catalogEffectiveDescriptionSql(deviceScope),
  severity: catalogEffectivePatchSeveritySql(deviceScope),
  inferredOs: catalogLatestOsSql(deviceScope),
  needed: deviceScope
    ? sql`EXISTS (
        SELECT 1 FROM ${devicePatches}
        INNER JOIN ${devices} ON ${devices.id} = ${devicePatches.deviceId}
        WHERE ${and(eq(devicePatches.patchId, patches.id), outstandingDeviceRow(), ...deviceScope)}
      )`
    : sql`false`,
});

/**
 * Every row the caller sees, in list order, each with whether the view's
 * conditions hold for it. Which rows are visible is decided as on the paths
 * above: by the caller's device scope, or for system scope the whole catalog.
 */
async function readVisibleCatalog(
  opts: CatalogViewOptions,
  forSelection: boolean,
): Promise<{ visible: VisibleCatalogRow[]; sources: Set<string> | null }> {
  const { deviceScope } = opts;
  if (opts.system) {
    const values = systemViewValues(deviceScope);
    const terms = catalogViewTerms(opts.view, values, opts.decisions);
    const visible = await db
      .select(visibleCatalogColumns(terms.matches, values, forSelection))
      .from(patches)
      .where(opts.orgId ? reportedInOrgSql(opts.orgId) : undefined)
      .orderBy(...terms.orderBy);
    return { visible: visible as VisibleCatalogRow[], sources: terms.sources };
  }
  if (!deviceScope) return { visible: [], sources: null };
  const values = {
    ...groupedCatalogEffectiveValuesSql(),
    severity: GROUPED_CATALOG_EFFECTIVE_PATCH_SEVERITY_SQL,
    inferredOs: groupedLatestOsSql(),
    needed: sql`bool_or(${outstandingDeviceRow()})`,
  };
  const terms = catalogViewTerms(opts.view, values, opts.decisions);
  const visible = await db
    .select(visibleCatalogColumns(terms.matches, values, forSelection))
    .from(patches)
    .innerJoin(devicePatches, eq(devicePatches.patchId, patches.id))
    .innerJoin(devices, eq(devices.id, devicePatches.deviceId))
    .where(and(...deviceScope))
    .groupBy(patches.id)
    .orderBy(...terms.orderBy);
  return { visible: visible as VisibleCatalogRow[], sources: terms.sources };
}

/** One page of the catalog view: statement 1 finds its rows, statement 2 reads their values. */
async function loadCatalogViewPage(opts: CatalogViewOptions & { limit: number; offset: number }) {
  const { deviceScope } = opts;
  const { visible, sources } = await readVisibleCatalog(opts, false);
  const { pageIds, ...totals } = pageOfCatalogView(visible, sources, opts);
  if (pageIds.length === 0) return { patchList: [], ...totals };
  if (!opts.system && deviceScope) {
    return { patchList: await readScopedCatalogRows(pageIds, deviceScope, groupedLatestOsSql()), ...totals };
  }
  const rows = await db
    .select(catalogListSelection({
      ...systemViewValues(deviceScope),
      requiresReboot: catalogEffectiveRequiresRebootSql(deviceScope),
      category: catalogEffectivePatchCategorySql(deviceScope),
    }))
    .from(patches)
    .where(inArray(patches.id, pageIds));
  return { patchList: inOrderOf(pageIds, rows), ...totals };
}

export const listRoutes = new Hono();

// GET /patches - List available patches
listRoutes.get(
  '/',
  requireScope('organization', 'partner', 'system'),
  // Same RBAC bar as every sibling patch READ (compliance.ts, approvals.ts):
  // this route returns the patch inventory joined per-org, so scope alone is
  // not the gate. DEVICES_READ is granted to every device-viewing role, which
  // is exactly the population that can already see the compliance figures
  // this list backs.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', listPatchesSchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    // Check org access if specified
    if (query.orgId && !auth.canAccessOrg(query.orgId)) {
      return c.json({ error: 'Access denied to this organization' }, 403);
    }

    const { page, limit, offset } = getPagination(query);

    // The caller's device set: accessible orgs (auth.orgCondition), narrowed by
    // ?orgId= and the user's site restriction. Feeds both the resolved
    // severity below and the outstanding-device count (#8728), so the two
    // read the same devices. `null` = the caller can see no devices.
    const deviceScope = resolveOutstandingDeviceScope(auth, {
      orgId: query.orgId,
      allowedSiteIds: (c.get('permissions') as UserPermissions | undefined)?.allowedSiteIds
    });

    // Resolve sort direction. Defaults preserve the prior newest-first
    // behavior when no sort params are supplied. query.sortBy is constrained
    // to the whitelist keys by listPatchesSchema.
    //
    // This order is for callers that send none of the catalog view's
    // parameters; the patches page reads the view (`catalogViewTerms`).
    // `severity` and `title` sort on the resolved expression the list
    // returns, so a row sits on the page its displayed value puts it.
    const sortDirection = query.sortDir ?? (query.sortBy ? 'asc' : 'desc');
    // `id` is a mandatory tiebreaker, NOT a cosmetic nicety: every sortable
    // column here has mass ties. `created_at` is `defaultNow()` and patch
    // ingest runs inside `db.transaction` (routes/agents/patches.ts), and
    // Postgres `now()` is the TRANSACTION timestamp — so all 333 patches from
    // one device's scan report share a byte-identical `created_at`. Sorting on
    // a tied key alone leaves row order undefined between two LIMIT/OFFSET
    // queries (different OFFSETs can even pick different plans), so a client
    // paging through the catalog would get some rows twice and miss others
    // entirely. That silently reproduces #3157 behind a correct-looking count.
    const orderByClause = (sortColumn: Column | SQL) => sortDirection === 'asc'
      ? [asc(sortColumn), asc(patches.id)]
      : [desc(sortColumn), desc(patches.id)];

    // Filters on plain catalog columns. `?severity=` is applied by each path
    // below on its own resolved severity expression.
    const sourcePredicate = query.source ? eq(patches.source, query.source) : undefined;
    const osPredicate = query.os ? sql`${sql.param(query.os)} = ANY(${patches.osTypes})` : undefined;

    // Resolves the approval statuses (optionally ring-scoped). Approvals are
    // partner-scoped, so we need the caller's partner:
    //   - With ?orgId: resolve the org's partner (org access already checked above).
    //   - Without orgId (the "All orgs" partner-wide view): use the caller's own
    //     partner from their token. Gated on partner/system scope — org-scoped
    //     tokens must never read partner-wide approvals (they're 403'd on the write
    //     side too, and patch_approvals is partner-axis RLS).
    // Both paths derive the partner server-side, so the system-context read below
    // never widens tenant visibility. Without the no-orgId branch the all-orgs
    // list silently shows every patch as 'pending' on reload even though the
    // approval row exists (issue #2597).
    // Empty when no approvals apply (see the scope cases below).
    const loadApprovals = async () => {
      const approvalPartnerId = query.orgId
        ? await resolvePartnerIdForOrg(query.orgId)
        : (auth.scope !== 'organization' ? auth.partnerId : null);
      // A partner-scoped token should always carry its own partnerId. If it
      // doesn't, the read below is skipped and every patch renders 'pending' —
      // the exact #2597 symptom via a different cause. Surface that invariant
      // violation instead of failing invisibly. (Org scope with no orgId and
      // system scope with no partnerId both legitimately yield null and are
      // silent — only the partner case is unexpected.)
      if (approvalPartnerId === null && auth.scope === 'partner') {
        console.warn(
          `[Patches] partner-scope token has null partnerId (user=${auth.user?.id ?? 'unknown'}); patch approvals will render as pending`
        );
      }
      if (approvalPartnerId === null) return new Map<string, { status: string; deferUntil: string | null }>();
      const approvalConditions = [eq(patchApprovals.partnerId, approvalPartnerId)];
      if (query.ringId) {
        approvalConditions.push(eq(patchApprovals.ringId, query.ringId));
      }

      // patch_approvals is partner-axis RLS with an own-partner SELECT branch
      // (#7647): readOwnPartnerAxisRows reads it on the request's own connection
      // when the ambient context covers approvalPartnerId, and only takes the
      // second-connection system escape otherwise (#7663). The partner is
      // SERVER-DERIVED (from the access-checked org, or from the caller's own
      // token) and the query stays pinned to it.
      return listedApprovals(await readOwnPartnerAxisRows(approvalPartnerId, () =>
        db
          .select({
            patchId: patchApprovals.patchId,
            status: patchApprovals.status,
            ringId: patchApprovals.ringId,
            updatedAt: patchApprovals.updatedAt,
            deferUntil: patchApprovals.deferUntil
          })
          .from(patchApprovals)
          .where(and(...approvalConditions))
      ));
    };

    // `view`, `search`, `filter`, `needed` and the sort keys the route did not know
    // before ask for the catalog view. Every other request keeps its answer.
    const asksView = query.view !== undefined || Boolean(query.search) || query.filter !== undefined || query.needed !== undefined
      || query.sortBy === 'os' || query.sortBy === 'approvalStatus';
    const view: CatalogView = {
      search: query.search, filter: query.filter, sortBy: query.sortBy, sortDir: query.sortDir,
      source: query.source, severity: query.severity, osPredicate, needed: query.needed,
    };
    // Read before the rows only where the view chooses or orders them by it.
    const decided = asksView && (query.rows !== undefined || catalogViewReadsDecisions(view)) ? await loadApprovals() : null;
    const withStatus = (status: string) => [...(decided ?? [])].filter(([, listed]) => listed.status === status).map(([id]) => id);

    const viewOptions: CatalogViewOptions = {
      system: auth.scope === 'system', deviceScope, orgId: query.orgId, view,
      decisions: decided && { approved: withStatus('approved'), rejected: withStatus('rejected'), deferred: withStatus('deferred') },
    };
    if (query.rows) {
      const { visible, sources } = await neverAutoPrepare(() => readVisibleCatalog(viewOptions, true));
      return c.json(catalogSelectionAnswer(visible, sources, (id) => ({
        approvalStatus: decided?.get(id)?.status ?? 'pending',
        deferUntil: decided?.get(id)?.deferUntil ?? null,
      })));
    }

    // Visibility. `patches` is a global catalog with no `org_id`, and its rows
    // exist because devices reported them, so which rows a tenant's devices
    // carry is that tenant's data. Organization- and partner-scope callers see
    // only rows a device in their device scope has reported (any status);
    // `deviceScope` already carries ?orgId= and the site restriction. System
    // scope can read every tenant's devices and keeps the whole catalog,
    // narrowed only by an explicit ?orgId=.
    //
    // #13913: never automatically prepared. These statements bind the caller's
    // whole org list as one `ANY($n::uuid[])`, so a one-org caller and a large
    // MSP share SQL text, and a generic plan cannot fit both.
    const catalogPage = await neverAutoPrepare(() => {
      if (asksView) {
        return loadCatalogViewPage({ ...viewOptions, limit, offset });
      }
      return auth.scope === 'system'
        ? loadSystemCatalogPage({ deviceScope, orgId: query.orgId, severity: query.severity, sourcePredicate, osPredicate, sortBy: query.sortBy, orderByClause, limit, offset })
        : loadScopedCatalogPage({ deviceScope, severity: query.severity, source: query.source, osPredicate, sortBy: query.sortBy, orderByClause, limit, offset });
    });
    const { patchList, counts, total } = catalogPage;
    const approvals = decided ?? await loadApprovals();

    // Deployment axis (#4223): approval alone cannot say that the last install
    // attempt failed on a device (e.g. the agent's battery preflight), so the
    // list overlays the latest failed attempt and its reason per patch. Read in
    // request context — patch_job_results is device-join RLS.
    const installFailures = await loadPatchInstallFailures(
      patchList.map((patch) => patch.id),
      {
        orgId: query.orgId,
        allowedSiteIds: auth.scope === 'organization' ? auth.allowedSiteIds : undefined,
      }
    );

    // Device axis (#8728): how many devices in the caller's scope still need
    // each patch on this page. One grouped query, one integer per row; the
    // hostnames are on demand from GET /patches/:id/devices, which scopes
    // through the same helper so the two cannot disagree. `deviceScope` is
    // resolved at the top of the handler (it also scopes the severity).
    const outstandingCounts = deviceScope
      ? await loadOutstandingDeviceCounts(patchList.map((patch) => patch.id), deviceScope)
      : new Map<string, number>();

    // #9387 gap 2: whether a row's severity is a device-reported value the
    // agent DERIVED (Windows Update sent no MSRC rating) rather than a vendor
    // rating, so the web can mark it. Same device scope as the count above.
    const reportedSeverities = deviceScope
      ? await loadCatalogReportedSeverities(patchList.map((patch) => patch.id), deviceScope)
      : new Map();

    const data = patchList.map(patch => ({
      ...patch,
      os: inferPatchOs(patch.osTypes, patch.source, patch.inferredOs),
      approvalStatus: approvals.get(patch.id)?.status || 'pending',
      // When a running deferral ends; null without a date, or when not deferred.
      deferUntil: approvals.get(patch.id)?.deferUntil ?? null,
      installFailure: installFailures.get(patch.id) ?? null,
      outstandingDeviceCount: outstandingCounts.get(patch.id) ?? 0,
      severitySource: catalogSeveritySource(patch.severity, reportedSeverities.get(patch.id))
    }));

    return c.json({
      data,
      counts,
      // In the view also how many rows there are before the search and the filter.
      pagination: { page, limit, total, ...('catalogTotal' in catalogPage ? { catalogTotal: catalogPage.catalogTotal } : {}) }
    });
  }
);

// GET /patches/sources - List available patch sources
listRoutes.get(
  '/sources',
  requireScope('organization', 'partner', 'system'),
  zValidator('query', listSourcesSchema),
  async (c) => {
    const sources = [
      { id: 'microsoft', name: 'Microsoft Windows Update', os: 'windows' },
      { id: 'apple', name: 'Apple Software Update', os: 'macos' },
      { id: 'linux', name: 'Linux Package Manager', os: 'linux' },
      { id: 'third_party', name: 'Third Party', os: null },
      { id: 'custom', name: 'Custom', os: null }
    ];

    const query = c.req.valid('query');
    const filtered = query.os
      ? sources.filter(s => s.os === query.os || s.os === null)
      : sources;

    return c.json({ data: filtered });
  }
);

// GET /patches/:id/devices - Devices in the caller's scope that still need the
// patch (#8728): the drill-down behind the list's outstanding device count.
listRoutes.get(
  '/:id/devices',
  requireScope('organization', 'partner', 'system'),
  // Same RBAC bar as the patch list it backs.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('param', patchIdParamSchema),
  zValidator('query', listPatchDevicesSchema),
  async (c) => {
    const auth = c.get('auth');
    const { id } = c.req.valid('param');
    const query = c.req.valid('query');

    if (query.orgId && !auth.canAccessOrg(query.orgId)) {
      return c.json({ error: 'Access denied to this organization' }, 403);
    }

    const { page, limit, offset } = getPagination(query);
    const deviceScope = resolveOutstandingDeviceScope(auth, {
      orgId: query.orgId,
      allowedSiteIds: (c.get('permissions') as UserPermissions | undefined)?.allowedSiteIds
    });
    // A patch none of the caller's devices has reported gets the same 404 as
    // one that does not exist: the catalog is global, but which patches a
    // tenant's devices carry is that tenant's data.
    if (!deviceScope) {
      return c.json({ error: 'Patch not found' }, 404);
    }

    const result = await listOutstandingDevices(id, deviceScope, { limit, offset });
    if (!result.visible) {
      return c.json({ error: 'Patch not found' }, 404);
    }

    // The page's devices by the names a list shows, read once for all of them
    // and inside the same device scope.
    const deviceIds = result.devices.map((device) => device.deviceId);
    const named = deviceIds.length === 0 ? [] : await db
      .select({
        deviceId: devices.id,
        displayName: devices.displayName,
        siteId: devices.siteId,
        siteName: sites.name,
        orgId: devices.orgId,
        orgName: organizations.name
      })
      .from(devicePatches)
      .innerJoin(devices, eq(devices.id, devicePatches.deviceId))
      .leftJoin(sites, eq(sites.id, devices.siteId))
      .leftJoin(organizations, eq(organizations.id, devices.orgId))
      .where(and(eq(devicePatches.patchId, id), inArray(devices.id, deviceIds), ...deviceScope));
    const nameOf = new Map(named.map(({ deviceId, ...names }) => [deviceId, names]));

    return c.json({
      data: result.devices.map((device) => ({ ...device, ...nameOf.get(device.deviceId) })),
      pagination: { page, limit, total: result.total }
    });
  }
);

// GET /patches/:id - Get patch details
listRoutes.get(
  '/:id',
  requireScope('organization', 'partner', 'system'),
  // Same RBAC bar as the patch list above.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('param', patchIdParamSchema),
  async (c) => {
    const { id } = c.req.valid('param');
    const auth = c.get('auth');

    // Same visibility and per-device values as the list: a row no device in
    // the caller's scope reported answers like one that does not exist.
    const deviceScope = resolveOutstandingDeviceScope(auth, {
      allowedSiteIds: (c.get('permissions') as UserPermissions | undefined)?.allowedSiteIds
    });
    const conditions: SQL[] = [eq(patches.id, id)];
    if (auth.scope !== 'system') conditions.push(catalogRowVisibleSql(deviceScope));

    const identity = catalogEffectiveIdentitySql(deviceScope);
    const [row] = await db
      .select({
        patch: patches,
        description: catalogEffectiveDescriptionSql(deviceScope),
        requiresReboot: catalogEffectiveRequiresRebootSql(deviceScope),
        severity: catalogEffectivePatchSeveritySql(deviceScope),
        category: catalogEffectivePatchCategorySql(deviceScope),
        title: identity.title,
        vendor: identity.vendor,
        packageId: identity.packageId,
        version: identity.version,
        releaseDate: identity.releaseDate,
      })
      .from(patches)
      .where(and(...conditions))
      .limit(1);

    if (!row) {
      return c.json({ error: 'Patch not found' }, 404);
    }

    const { patch, ...effective } = row;
    return c.json({ ...patch, ...effective });
  }
);
