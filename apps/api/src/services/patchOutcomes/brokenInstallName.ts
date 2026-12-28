import { sql, type SQL } from 'drizzle-orm';

/**
 * The app name a broken-install record keeps from when it opens (#14618 item 3), so the device's
 * banner names the app ("Zoom") and not only its winget id ("Zoom.Zoom").
 *
 * It is read when the record opens and stored on it, because the sources do not last as long as the
 * record: the device's software inventory loses the app at its next report, and its `device_patches`
 * row (with the reported title) is pruned about 7 days after going missing, while a record can stay
 * open for weeks.
 *
 * In order, the first non-blank of:
 *  1. the curated catalog's name for the patch the install named (`patches.curated_catalog_id`);
 *  2. the curated catalog's name for the package id (case-insensitive, as the open-record key);
 *  3. this device's own reported title for that patch;
 *  4. this device's own reported title for the package id (its latest row), for an install whose
 *     patch id names no row the device reported. The agent reports the id provider-prefixed
 *     (`winget:Zoom.Zoom`, agent/internal/patching/manager.go `formatPatchID`) and it is stored as
 *     reported, while the record holds the bare id, so both forms match.
 *
 * The catalog is global, curated by Breeze. The device rows are pinned to the device and to its
 * organization, and run under the caller's row security. It never reads `patches.title`: for a
 * package the catalog does not describe, that is the first device's report, possibly another
 * tenant's. NULL when nothing names the app; the banner then shows the package id.
 *
 * The backfill in `2027-02-28-200000-broken-install-display-name.sql` applies the same rules.
 */
export function brokenInstallDisplayNameSql(input: {
  orgId: string;
  deviceId: string;
  patchId: string | null;
  packageId: string;
}): SQL {
  const { orgId, deviceId, patchId, packageId } = input;
  const named = (value: SQL) => sql`NULLIF(btrim(${value}), '')`;
  return sql`COALESCE(
    (SELECT ${named(sql`tpc.friendly_name`)}
       FROM patches p
       JOIN third_party_package_catalog tpc ON tpc.id = p.curated_catalog_id
      WHERE p.id = ${patchId}::uuid),
    (SELECT ${named(sql`tpc.friendly_name`)}
       FROM third_party_package_catalog tpc
      WHERE tpc.source = 'third_party'
        AND lower(tpc.package_id) = lower(${packageId})
      ORDER BY tpc.package_id
      LIMIT 1),
    (SELECT ${named(sql`dp.reported_title`)}
       FROM device_patches dp
      WHERE dp.device_id = ${deviceId}::uuid
        AND dp.org_id = ${orgId}::uuid
        AND dp.patch_id = ${patchId}::uuid
      LIMIT 1),
    (SELECT ${named(sql`dp.reported_title`)}
       FROM device_patches dp
      WHERE dp.device_id = ${deviceId}::uuid
        AND dp.org_id = ${orgId}::uuid
        AND lower(dp.reported_package_id) IN (lower(${packageId}), 'winget:' || lower(${packageId}))
        AND ${named(sql`dp.reported_title`)} IS NOT NULL
      ORDER BY dp.updated_at DESC NULLS LAST
      LIMIT 1)
  )`;
}
