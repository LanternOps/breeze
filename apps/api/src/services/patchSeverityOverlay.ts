/**
 * Effective per-device patch severity/category: the shared, trusted
 * classification on `patches` when known, else this device's own
 * `device_patches.reported_severity`/`.reported_category` (see
 * routes/agents/patches.ts and the doc block on the `device_patches` schema).
 *
 * `patches` is a global, un-tenanted row. Only the curated third-party
 * catalog classifies a row there; no server-side source classifies
 * `microsoft`/`apple`/`linux`/`custom` rows, so on those sources the shared
 * severity/category is never read (`DEVICE_CLASSIFIED_PATCH_SOURCES`): a
 * value there was left by a device report from before devices kept their own
 * classification, and each device's own report decides instead. The readers
 * here ignore those values whether or not a later cleanup clears them.
 *
 * Every consumer here MUST select/filter against a query that already joins
 * `device_patches` scoped to the caller's own device_id/org_id — these
 * fragments read `devicePatches.reportedSeverity`/`.reportedCategory` off
 * whatever row is in scope, so the tenant boundary is entirely the caller's
 * join/where, exactly like every other per-device column on that table.
 */
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { devicePatches, devices, patches } from '../db/schema';

/**
 * Sources whose classification comes only from each device's own report: the
 * shared `patches.severity`/`.category` is never read for them. The SQL
 * literal list below lists the same sources (patchSeverityOverlay.test.ts
 * checks they agree).
 */
export const DEVICE_CLASSIFIED_PATCH_SOURCES = ['microsoft', 'apple', 'linux', 'custom'] as const;

/**
 * The trusted shared severity of a catalog row as text; NULL when it has
 * none ('unknown', or a source classified by each device). Takes the columns
 * as fragments so raw-SQL readers with table aliases
 * (services/aiAgents/patchEvidence.ts, the portal read model) apply the same
 * rule.
 */
export function sharedPatchSeveritySql(source: SQL, severity: SQL): SQL<string | null> {
  return sql<string | null>`(CASE WHEN ${source}::text IN ('microsoft', 'apple', 'linux', 'custom') THEN NULL ELSE NULLIF(${severity}::text, 'unknown') END)`;
}

/** The trusted shared category of a catalog row; NULL when it has none. See `sharedPatchSeveritySql`. */
export function sharedPatchCategorySql(source: SQL, category: SQL): SQL<string | null> {
  return sql<string | null>`(CASE WHEN ${source}::text IN ('microsoft', 'apple', 'linux', 'custom') THEN NULL ELSE ${category} END)`;
}

/** Effective severity (`patch_severity`): the trusted shared value, else one device's report, else 'unknown'. */
export function effectivePatchSeverityFor(source: SQL, severity: SQL, reportedSeverity: SQL): SQL<string | null> {
  return sql<string | null>`COALESCE(${sharedPatchSeveritySql(source, severity)}, ${reportedSeverity}::text, 'unknown')::patch_severity`;
}

/** Effective category: the trusted shared value, else one device's report. */
export function effectivePatchCategoryFor(source: SQL, category: SQL, reportedCategory: SQL): SQL<string | null> {
  return sql<string | null>`COALESCE(${sharedPatchCategorySql(source, category)}, ${reportedCategory})`;
}

/** Trusted shared severity of the `patches` row in scope (text; NULL when none). */
export const SHARED_PATCH_SEVERITY_SQL: SQL<string | null> = sharedPatchSeveritySql(
  sql`${patches.source}`,
  sql`${patches.severity}`,
);

/** Trusted shared category of the `patches` row in scope (NULL when none). */
export const SHARED_PATCH_CATEGORY_SQL: SQL<string | null> = sharedPatchCategorySql(
  sql`${patches.source}`,
  sql`${patches.category}`,
);

/** SQL fragment: effective severity for the device_patches row in scope. */
export const EFFECTIVE_PATCH_SEVERITY_SQL: SQL<string | null> = effectivePatchSeverityFor(
  sql`${patches.source}`,
  sql`${patches.severity}`,
  sql`${devicePatches.reportedSeverity}`,
);

/** SQL fragment: effective category for the device_patches row in scope. */
export const EFFECTIVE_PATCH_CATEGORY_SQL: SQL<string | null> = effectivePatchCategoryFor(
  sql`${patches.source}`,
  sql`${patches.category}`,
  sql`${devicePatches.reportedCategory}`,
);

/**
 * Aggregate form of `EFFECTIVE_PATCH_SEVERITY_SQL`, for a query that
 * collapses several `device_patches` rows into one row per patch (e.g. a
 * distinct/grouped catalog listing scoped to one org or one update ring's
 * device set) and therefore cannot show a single row's value directly.
 *
 * Picks the most severe effective value seen across the grouped rows (worst
 * case wins) so the listing never under-reports risk. Must be used inside a
 * query whose GROUP BY / device scope is already pinned to one org (or one
 * ring's resolved device set within one partner) — this fragment has no
 * scoping of its own, same rule as the per-row fragments above.
 */
export const AGGREGATED_EFFECTIVE_PATCH_SEVERITY_SQL: SQL<string> = sql<string>`
  (CASE MIN(
    CASE ${EFFECTIVE_PATCH_SEVERITY_SQL}
      WHEN 'critical' THEN 0
      WHEN 'important' THEN 1
      WHEN 'moderate' THEN 2
      WHEN 'low' THEN 3
      ELSE 4
    END
  )
    WHEN 0 THEN 'critical'
    WHEN 1 THEN 'important'
    WHEN 2 THEN 'moderate'
    WHEN 3 THEN 'low'
    ELSE 'unknown'
  END)::patch_severity
`;

/**
 * Catalog-row form, for a query that lists `patches` rows directly (one row
 * per catalog entry, no `device_patches` join in scope) — GET /patches
 * (#9387). The trusted shared classification when known, otherwise the most
 * severe value reported by any device that `deviceScope` admits, otherwise
 * `'unknown'`.
 *
 * Unlike the fragments above, this one carries its own scoping: the fallback
 * is a correlated subquery over `device_patches` joined to `devices`, pinned
 * to `deviceScope` — the caller's device-row predicates (in practice
 * `resolveOutstandingDeviceScope`, i.e. `auth.orgCondition(devices.orgId)`
 * plus `?orgId=` and site narrowing). `patches` is global, so without that
 * predicate the fallback would fold every tenant's device reports into the
 * value one tenant sees. `null` scope (the caller can see no devices) means
 * no device report is admitted and only the trusted value is shown.
 *
 * Reuses `AGGREGATED_EFFECTIVE_PATCH_SEVERITY_SQL` for the worst-case pick so
 * there is one severity rank, not two; inside the subquery `patches.severity`
 * and `patches.source` resolve to the outer catalog row.
 */
export function catalogEffectivePatchSeveritySql(deviceScope: SQL[] | null): SQL<string> {
  if (!deviceScope) {
    return sql<string>`${sql`COALESCE(${SHARED_PATCH_SEVERITY_SQL}, 'unknown')::patch_severity`}`;
  }
  const resolved = sql<string>`COALESCE(${SHARED_PATCH_SEVERITY_SQL}, (
    SELECT ${AGGREGATED_EFFECTIVE_PATCH_SEVERITY_SQL}::text
    FROM ${devicePatches}
    INNER JOIN ${devices} ON ${devices.id} = ${devicePatches.deviceId}
    WHERE ${and(
      eq(devicePatches.patchId, patches.id),
      sql`${devicePatches.reportedSeverity} IS NOT NULL`,
      ...deviceScope,
    )}
  ), 'unknown')::patch_severity`;
  // Nest once more on purpose. In a single-table select (`db.select().from(patches)`)
  // Drizzle's buildSelection strips the table qualifier from the columns that
  // sit directly in a selected SQL fragment's top-level chunks, which would
  // render `"id" = "device_id"` inside the subquery and fail as ambiguous
  // (device_patches and devices both have `id`). Columns in nested fragments
  // keep their `"table"."column"` form.
  return sql<string>`${resolved}`;
}

/**
 * The category the caller's device rows report for one catalog row, as one
 * aggregate over those rows: any `feature` report wins, otherwise the most
 * recently checked report (ties broken by `device_patches.id`). Rows that
 * report no category are ignored (`bool_or` skips their NULL; the FILTER keeps
 * them out of the pick). Shared by the correlated and the grouped catalog-row
 * forms below, so they cannot disagree.
 */
const REPORTED_CATEGORY_PICK_SQL = sql<string | null>`CASE
      WHEN bool_or(lower(${devicePatches.reportedCategory}) ~ '^[[:space:]]*feature[[:space:]]*$') THEN 'feature'
      ELSE (array_agg(${devicePatches.reportedCategory} ORDER BY ${devicePatches.lastCheckedAt} DESC NULLS LAST, ${devicePatches.id} DESC)
            FILTER (WHERE ${devicePatches.reportedCategory} IS NOT NULL))[1]
    END`;

/**
 * Catalog-row form of the effective category, for GET /patches (#13576): the
 * shared `patches.category` when set (as `EFFECTIVE_PATCH_CATEGORY_SQL` and
 * the approval evaluator read it), otherwise a category reported by a device
 * that `deviceScope` admits, otherwise NULL. Scoped exactly like
 * `catalogEffectivePatchSeveritySql` above, for the same reason: `patches` is
 * global, so an unscoped fallback would show one tenant another's reports.
 *
 * When the caller's devices disagree, any `feature` report wins (compared
 * case-insensitively, ignoring surrounding whitespace, like
 * `isNonWindowsFeatureUpdate`): a non-Microsoft `feature` patch is never
 * auto-approved (#13529), and the patch drawer must not project auto-approval
 * while one device would hold it. Otherwise the most recently checked report
 * is shown (ties broken by `device_patches.id`). The ring patches list takes
 * the most recent report too, but has no `feature`-wins rule.
 */
export function catalogEffectivePatchCategorySql(deviceScope: SQL[] | null): SQL<string | null> {
  // The trusted shared category (SHARED_PATCH_CATEGORY_SQL) when set; otherwise
  // the scoped device reports, with the feature-wins rule from #13576.
  if (!deviceScope) return sql<string | null>`${SHARED_PATCH_CATEGORY_SQL}`;
  const resolved = sql<string | null>`COALESCE(${SHARED_PATCH_CATEGORY_SQL}, (
    SELECT ${REPORTED_CATEGORY_PICK_SQL}
    FROM ${devicePatches}
    INNER JOIN ${devices} ON ${devices.id} = ${devicePatches.deviceId}
    WHERE ${and(
      eq(devicePatches.patchId, patches.id),
      sql`${devicePatches.reportedCategory} IS NOT NULL`,
      ...deviceScope,
    )}
  ))`;
  // Nested once more for the same Drizzle qualifier-stripping reason as the
  // severity variant above.
  return sql<string | null>`${resolved}`;
}

/**
 * Grouped forms of `catalogEffectivePatchSeveritySql` and
 * `catalogEffectivePatchCategorySql`, for a query that joins `patches` to the
 * device rows in the caller's device scope and groups by `patches.id`
 * (GET /patches, `groupedCatalogEffectiveValuesSql` in
 * patchReportedAttributes.ts). The aggregates read the group's rows, which are
 * exactly the rows the correlated subquery reads for that scope, so the value
 * is the same; the scoping is the grouped query's join and WHERE, and these
 * fragments have none of their own.
 *
 * The severity aggregate also sees the group's rows that report no severity;
 * each ranks as 'unknown' (the shared value, when there is one, already wins
 * the outer COALESCE), which is also what the correlated form yields when no
 * row reports one, so the worst-case pick is unchanged.
 */
export const GROUPED_CATALOG_EFFECTIVE_PATCH_SEVERITY_SQL: SQL<string> = sql<string>`${sql`COALESCE(${SHARED_PATCH_SEVERITY_SQL}, (${AGGREGATED_EFFECTIVE_PATCH_SEVERITY_SQL})::text, 'unknown')::patch_severity`}`;
export const GROUPED_CATALOG_EFFECTIVE_PATCH_CATEGORY_SQL: SQL<string | null> = sql<string | null>`${sql`COALESCE(${SHARED_PATCH_CATEGORY_SQL}, ${REPORTED_CATEGORY_PICK_SQL})`}`;

/** Aggregate form of `EFFECTIVE_PATCH_CATEGORY_SQL` — see the severity variant above. */
export const AGGREGATED_EFFECTIVE_PATCH_CATEGORY_SQL: SQL<string | null> = sql<string | null>`
  MAX(${EFFECTIVE_PATCH_CATEGORY_SQL})
`;

