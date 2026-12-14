/**
 * Device-reported patch attributes that live on the device's own row, and
 * which shared catalog rows a caller may see.
 *
 * `patches` is one global row per `(source, external_id)`, read by every
 * tenant. Whether an update needs a restart and what its description says are
 * reported by devices, and devices disagree, so each device's report is kept on
 * its own `device_patches` row (`reported_requires_reboot`,
 * `reported_description`, written by routes/agents/patches.ts). No curated
 * catalog supplies either value and agent reports no longer write them. The
 * shared reboot flag is only a fallback for a device row that has not reported
 * one since the per-device columns were added; the shared description is never
 * read.
 *
 * The same holds for what a device reports about an update's identity: its
 * title, vendor, package id and release date (`reported_title`,
 * `reported_vendor`, `reported_package_id`, `reported_release_date`) and its
 * version (`available_version`). On a row the curated catalog describes
 * (`patches.curated_catalog_id`, set from the row's key, never from a device
 * value) the title and vendor are read from that catalog entry. No curated source supplies a package id, version or release date,
 * so for those the shared column is only the fallback for a row no device has
 * re-reported since the per-device columns were added; the shared release
 * date is read only where the source's agent sends one (Windows Update).
 *
 * The same scoping rule as patchSeverityOverlay.ts applies:
 * - the per-row fragments read whatever `device_patches` row the caller's
 *   query already pins to its own device/org;
 * - the catalog-row fragments carry their own correlated subquery, pinned to
 *   the caller's device scope (`resolveOutstandingDeviceScope`), so one tenant
 *   never reads another tenant's reports.
 */
import { and, eq, sql, type Column, type SQL } from 'drizzle-orm';
import { devicePatches, devices, patches } from '../db/schema';

/** Effective reboot flag for the `device_patches` row in scope. */
export const EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL: SQL<boolean> = sql<boolean>`
  COALESCE(${devicePatches.reportedRequiresReboot}, ${patches.requiresReboot})
`;

/**
 * Effective description for the `device_patches` row in scope: this device's
 * own report only. The shared `patches.description` is never read: no curated
 * source supplies one and agent reports no longer write it, so any value there
 * is what some earlier report from any tenant left behind.
 */
export const EFFECTIVE_PATCH_DESCRIPTION_SQL: SQL<string | null> = sql<string | null>`
  ${devicePatches.reportedDescription}
`;

const CURATED_ROW = sql`${patches.curatedCatalogId} IS NOT NULL`;

/**
 * Title and vendor of the curated catalog entry the row points at. Read from
 * the entry itself rather than the shared `patches.title`/`.vendor`: rows
 * marked curated by the backfill (migration 2027-02-14-140000) keep whatever
 * title and vendor an earlier device report wrote until a later scan rewrites
 * them. `third_party_package_catalog` is a global table with no RLS. The
 * shared column is only the fallback for an entry that no longer exists, which
 * the foreign key (ON DELETE SET NULL) already rules out.
 */
const CURATED_TITLE_SQL = sql<string>`COALESCE((SELECT tpc.friendly_name FROM third_party_package_catalog tpc WHERE tpc.id = ${patches.curatedCatalogId}), ${patches.title})`;
const CURATED_VENDOR_SQL = sql<string | null>`COALESCE((SELECT tpc.vendor FROM third_party_package_catalog tpc WHERE tpc.id = ${patches.curatedCatalogId}), ${patches.vendor})`;

/** Effective title for the `device_patches` row in scope: curated, else this device's. */
export const EFFECTIVE_PATCH_TITLE_SQL: SQL<string> = sql<string>`
  CASE WHEN ${CURATED_ROW} THEN ${CURATED_TITLE_SQL}
       ELSE COALESCE(${devicePatches.reportedTitle}, ${patches.title}) END
`;

/**
 * Whether the effective title of the `device_patches` row in scope is the
 * curated catalog's or this device's own report, rather than the shared title
 * the first device to report the update wrote. The feature-update gate reads
 * it (patchEligibility.ts).
 */
export const PATCH_TITLE_REPORTED_SQL: SQL<boolean> = sql<boolean>`
  (${CURATED_ROW} OR ${devicePatches.reportedTitle} IS NOT NULL)
`;

/**
 * Effective vendor for the `device_patches` row in scope: curated, else this
 * device's, else none. On a row no curated entry describes, agent reports
 * never write the shared `patches.vendor` (routes/agents/patches.ts), so any
 * value there was copied from some tenant's device by an earlier release; it
 * is never read for one. Vendor is display and search only.
 */
export const EFFECTIVE_PATCH_VENDOR_SQL: SQL<string | null> = sql<string | null>`
  CASE WHEN ${CURATED_ROW} THEN ${CURATED_VENDOR_SQL}
       ELSE ${devicePatches.reportedVendor} END
`;

/**
 * Effective package id for the `device_patches` row in scope, for display and
 * app-rule matching. Not for an install command: that sends only
 * `devicePatches.reportedPackageId` (routes/devices/patches.ts).
 */
export const EFFECTIVE_PATCH_PACKAGE_ID_SQL: SQL<string | null> = sql<string | null>`
  COALESCE(${devicePatches.reportedPackageId}, ${patches.packageId})
`;

/**
 * The shared release date, only on a row whose source's agent sends one.
 * Only the Windows Update scan carries a release date
 * (agent/internal/patching/windows.go); winget, Homebrew, Chocolatey, Apple
 * software update and Linux package managers send none, so on any other row
 * the shared value can only be what some earlier report put there, and the
 * deferral window anchors on the device's own first report instead
 * (patchApprovalEvaluator.ts `deferralHold`). No curated source supplies a
 * release date.
 */
const SHARED_RELEASE_DATE_SQL = sql`CASE WHEN ${patches.source} = 'microsoft' THEN ${patches.releaseDate} END`;

/** Effective release date (`YYYY-MM-DD`) for the `device_patches` row in scope. */
export const EFFECTIVE_PATCH_RELEASE_DATE_SQL: SQL<string | null> = sql<string | null>`
  COALESCE(${devicePatches.reportedReleaseDate}, ${SHARED_RELEASE_DATE_SQL})::text
`;

/** Effective version for the `device_patches` row in scope. */
export const EFFECTIVE_PATCH_VERSION_SQL: SQL<string | null> = sql<string | null>`
  COALESCE(${devicePatches.availableVersion}, ${patches.version})
`;

/**
 * Aggregate form of `EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL`, for a query grouped
 * to one row per patch over device rows already pinned to the caller's own
 * orgs: true when any of those devices needs a restart for it.
 */
export const AGGREGATED_EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL: SQL<boolean> = sql<boolean>`
  COALESCE(BOOL_OR(${EFFECTIVE_PATCH_REQUIRES_REBOOT_SQL}), false)
`;

function scopedDeviceRows(deviceScope: SQL[], extra: SQL): SQL {
  return sql`FROM ${devicePatches}
    INNER JOIN ${devices} ON ${devices.id} = ${devicePatches.deviceId}
    WHERE ${and(eq(devicePatches.patchId, patches.id), extra, ...deviceScope)}`;
}

/**
 * Catalog-row reboot flag for a query that lists `patches` directly: true when
 * any device in `deviceScope` reported that the update needs a restart, false
 * when the devices that reported one all said no, otherwise the shared value.
 * `null` scope (the caller sees no devices) reads only the shared value.
 */
export function catalogEffectiveRequiresRebootSql(deviceScope: SQL[] | null): SQL<boolean> {
  if (!deviceScope) return sql<boolean>`${patches.requiresReboot}`;
  const resolved = sql<boolean>`COALESCE((
    SELECT BOOL_OR(${devicePatches.reportedRequiresReboot})
    ${scopedDeviceRows(deviceScope, sql`${devicePatches.reportedRequiresReboot} IS NOT NULL`)}
  ), ${patches.requiresReboot})`;
  // Nested on purpose, as in catalogEffectivePatchSeveritySql: a single-table
  // select strips table qualifiers from top-level chunks.
  return sql<boolean>`${resolved}`;
}

/**
 * Catalog-row description: the most recently checked report from a device in
 * `deviceScope`, otherwise none. Never the shared value
 * (see `EFFECTIVE_PATCH_DESCRIPTION_SQL`).
 */
export function catalogEffectiveDescriptionSql(deviceScope: SQL[] | null): SQL<string | null> {
  if (!deviceScope) return sql<string | null>`NULL::text`;
  const resolved = sql<string | null>`(
    SELECT ${devicePatches.reportedDescription}
    ${scopedDeviceRows(deviceScope, sql`${devicePatches.reportedDescription} IS NOT NULL`)}
    ORDER BY ${devicePatches.lastCheckedAt} DESC NULLS LAST, ${devicePatches.id} DESC
    LIMIT 1
  )`;
  return sql<string | null>`${resolved}`;
}

/**
 * Catalog-row value of one per-device column: the most recently checked
 * report from a device in the first of `deviceScopes` that has one, otherwise
 * the shared value. A `null` scope is skipped. With `curated`, a row the
 * curated catalog describes takes that value instead.
 */
function catalogLatestReportedSql<T>(
  reported: SQL | Column,
  shared: SQL,
  deviceScopes: readonly (SQL[] | null)[],
  curated: SQL | null = null,
  /** In place of `shared` when a device scope is read and none of its devices reported a value. */
  scopedFallback: SQL = shared,
): SQL<T> {
  const scopes = deviceScopes.filter((scope): scope is SQL[] => scope !== null);
  if (scopes.length === 0) {
    return curated
      ? sql<T>`${sql`CASE WHEN ${CURATED_ROW} THEN ${curated} ELSE ${shared} END`}`
      : sql<T>`${shared}`;
  }
  const latest = scopes.map((scope) => sql`(
    SELECT ${reported}
    ${scopedDeviceRows(scope, sql`${reported} IS NOT NULL`)}
    ORDER BY ${devicePatches.lastCheckedAt} DESC NULLS LAST, ${devicePatches.id} DESC
    LIMIT 1
  )`);
  const reportedOrShared = [...latest, scopedFallback].reduce((list, part) => sql`${list}, ${part}`);
  const resolved = curated
    ? sql<T>`CASE WHEN ${CURATED_ROW} THEN ${curated} ELSE COALESCE(${reportedOrShared}) END`
    : sql<T>`COALESCE(${reportedOrShared})`;
  return sql<T>`${resolved}`;
}

/**
 * Catalog-row title, vendor, package id, version and release date for a
 * caller's device scope. A `fallbackScope` is read only where no device in
 * `deviceScope` reported the value, before the shared value: the update-ring
 * list reads the ring's own devices first, then the caller's own devices, so a
 * row no ring device reported still shows a value a caller device chose.
 */
export function catalogEffectiveIdentitySql(deviceScope: SQL[] | null, fallbackScope: SQL[] | null = null) {
  const scopes = [deviceScope, fallbackScope];
  return {
    title: catalogLatestReportedSql<string>(devicePatches.reportedTitle, sql`${patches.title}`, scopes, CURATED_TITLE_SQL),
    // A device scope never falls back to the shared vendor (see EFFECTIVE_PATCH_VENDOR_SQL).
    vendor: catalogLatestReportedSql<string | null>(
      devicePatches.reportedVendor, sql`${patches.vendor}`, scopes, CURATED_VENDOR_SQL, sql`NULL::text`,
    ),
    packageId: catalogLatestReportedSql<string | null>(devicePatches.reportedPackageId, sql`${patches.packageId}`, scopes),
    version: catalogLatestReportedSql<string | null>(devicePatches.availableVersion, sql`${patches.version}`, scopes),
    releaseDate: catalogLatestReportedSql<string | null>(
      sql`${devicePatches.reportedReleaseDate}::text`,
      sql`(${SHARED_RELEASE_DATE_SQL})::text`,
      scopes,
    ),
  };
}

/**
 * The most recently checked non-null value of `reported` among the grouped
 * device rows: the same row the correlated form picks with
 * `WHERE reported IS NOT NULL ORDER BY last_checked_at DESC NULLS LAST, id DESC
 * LIMIT 1` (`device_patches.id` is unique, so the order is total).
 */
function latestReportedInGroupSql(reported: SQL | Column): SQL {
  return sql`(array_agg(${reported} ORDER BY ${devicePatches.lastCheckedAt} DESC NULLS LAST, ${devicePatches.id} DESC)
    FILTER (WHERE ${reported} IS NOT NULL))[1]`;
}

/**
 * Grouped forms of the catalog-row values above, for a query that joins
 * `patches` to the device rows in ONE caller device scope (`patches` ⋈
 * `device_patches` ⋈ `devices`, WHERE the scope) and groups by `patches.id`:
 * GET /patches. A group holds exactly the rows the correlated subqueries read
 * for that scope, so each value equals the one
 * `catalogEffectiveIdentitySql(deviceScope)`,
 * `catalogEffectiveDescriptionSql(deviceScope)` and
 * `catalogEffectiveRequiresRebootSql(deviceScope)` give, read in one pass over
 * the caller's rows instead of one subquery per value and catalog row. These
 * fragments carry no scoping of their own: the grouped query's join and WHERE
 * are the tenant boundary. (No `fallbackScope`; the update-ring list keeps the
 * correlated form.)
 */
export function groupedCatalogEffectiveValuesSql() {
  // Each nested once, as in the correlated forms, so a column never sits in a
  // selected fragment's top-level chunks.
  return {
    title: sql<string>`${sql`CASE WHEN ${CURATED_ROW} THEN ${CURATED_TITLE_SQL}
      ELSE COALESCE(${latestReportedInGroupSql(devicePatches.reportedTitle)}, ${patches.title}) END`}`,
    // Never the shared vendor (see EFFECTIVE_PATCH_VENDOR_SQL).
    vendor: sql<string | null>`${sql`CASE WHEN ${CURATED_ROW} THEN ${CURATED_VENDOR_SQL}
      ELSE COALESCE(${latestReportedInGroupSql(devicePatches.reportedVendor)}, NULL::text) END`}`,
    packageId: sql<string | null>`${sql`COALESCE(${latestReportedInGroupSql(devicePatches.reportedPackageId)}, ${patches.packageId})`}`,
    version: sql<string | null>`${sql`COALESCE(${latestReportedInGroupSql(devicePatches.availableVersion)}, ${patches.version})`}`,
    releaseDate: sql<string | null>`${sql`COALESCE(${latestReportedInGroupSql(sql`${devicePatches.reportedReleaseDate}::text`)}, (${SHARED_RELEASE_DATE_SQL})::text)`}`,
    description: sql<string | null>`${latestReportedInGroupSql(devicePatches.reportedDescription)}`,
    // BOOL_OR skips NULL, so rows that reported no flag do not count, as in
    // the correlated form's `IS NOT NULL` filter.
    requiresReboot: sql<boolean>`${sql`COALESCE(BOOL_OR(${devicePatches.reportedRequiresReboot}), ${patches.requiresReboot})`}`,
  };
}

/**
 * A catalog row is listed to a caller only when a device in the caller's
 * device scope reported it, in any status. Rows exist in the catalog because
 * devices reported them, and which updates a tenant's devices carry is that
 * tenant's data. `null` scope matches nothing.
 *
 * GET /patches applies the same rule as an inner join instead: `patches`
 * joined to the device rows in the scope, grouped by `patches.id`, has a group
 * for exactly the rows this EXISTS admits (see `groupedCatalogEffectiveValuesSql`).
 *
 * System scope does not use this (see routes/patches/list.ts): it can already
 * read every tenant's devices, so it keeps the whole catalog, as
 * routes/patches/appOptions.ts does.
 */
export function catalogRowVisibleSql(deviceScope: SQL[] | null): SQL {
  if (!deviceScope) return sql`false`;
  return sql`${sql`EXISTS (SELECT 1 ${scopedDeviceRows(deviceScope, sql`true`)})`}`;
}
