import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { PgInsertValue } from 'drizzle-orm/pg-core';
import type { Database } from '../../db';
import { sqlUuidArray } from '../../db/sqlValues';
import { devicePatches } from '../../db/schema';
import { compareBuilds } from '../../services/versionCompare';
import { chunkRows } from '../../utils/chunkRows';

/**
 * Writes a patch report's rows to `device_patches`, many rows per statement.
 * A row's own new values are read back from `excluded`; the stored row is
 * `"device_patches"."col"`, as it was before the statement.
 */

type DevicePatchExecutor = Pick<Database, 'insert' | 'select'>;
type DevicePatchInsert = PgInsertValue<typeof devicePatches> & { patchId: string };

export type PendingDeviceRow = {
  row: DevicePatchInsert;
  /** The report named an update type this API does not know: clears the stored type and owner. */
  clearsUpdateType: boolean;
};

export type InstalledDeviceRow = {
  row: DevicePatchInsert & { installedVersion: string | null };
  /** The catalog row's version: the target when the device row has none of its own. */
  catalogVersion: string | null;
};

/**
 * Statements for `items`, in order. One statement cannot write a row twice, so
 * the second entry for a patch goes to a second pass that runs after the first,
 * the third to a third: each entry sees what the one before it stored.
 */
function statementBatches<T extends { row: DevicePatchInsert }>(items: readonly T[]): T[][] {
  const seen = new Map<string, number>();
  const passes: T[][] = [];
  for (const item of items) {
    const pass = seen.get(item.row.patchId) ?? 0;
    seen.set(item.row.patchId, pass + 1);
    (passes[pass] ??= []).push(item);
  }
  return passes.flatMap((pass) => chunkRows(pass));
}

/** Refresh when this scan reported a value; keep the stored one when it didn't. */
function updateIfReported(reported: SQL, column: unknown): SQL {
  return sql`COALESCE(${reported}, ${column})`;
}

function patchIdIn(ids: readonly string[]): SQL {
  return sql`excluded.patch_id = ANY(${sqlUuidArray(ids)})`;
}

export async function upsertPendingDeviceRows(executor: DevicePatchExecutor, items: readonly PendingDeviceRow[]): Promise<void> {
  for (const batch of statementBatches(items)) {
    // A pair from one report. A scan that says nothing keeps them. One that
    // says something replaces them both, so a value this API does not know
    // clears a stale `driver` rather than leaving the patch with a lane.
    const cleared = batch.filter((item) => item.clearsUpdateType).map(({ row }) => row.patchId);
    const updateTypeReported = sql`excluded.reported_update_type IS NOT NULL OR ${patchIdIn(cleared)}`;
    await executor
      .insert(devicePatches)
      .values(batch.map(({ row }) => row))
      .onConflictDoUpdate({
        target: [devicePatches.deviceId, devicePatches.patchId],
        set: {
          status: 'pending',
          availableVersion: updateIfReported(sql`excluded.available_version`, devicePatches.availableVersion),
          // A scope-less report must not erase a scope an earlier scan
          // established: the same device keeps reporting machine-scope rows
          // from providers with no scope concept, and blanking the column
          // would re-expose user-scope rows to the sweep.
          scope: updateIfReported(sql`excluded.scope`, devicePatches.scope),
          // Refresh on every scan that reports a value; keep the stored one
          // when this scan didn't carry it. Unlike the shared `patches` row,
          // this is per-device/per-org so it can be freely refreshed, raised
          // or lowered by this device's own later scans.
          reportedSeverity: updateIfReported(sql`excluded.reported_severity`, devicePatches.reportedSeverity),
          // The provenance moves with the severity as a pair: when this scan
          // reported a severity, its provenance (possibly NULL, from an agent
          // that sends none) replaces the stored one, so a real rating never
          // sits beside a stale 'derived' flag; when it reported none, both
          // keep their stored values.
          reportedSeveritySource: sql`CASE WHEN excluded.reported_severity IS NULL THEN ${devicePatches.reportedSeveritySource} ELSE excluded.reported_severity_source END`,
          reportedCategory: updateIfReported(sql`excluded.reported_category`, devicePatches.reportedCategory),
          reportedUpdateType: sql`CASE WHEN ${updateTypeReported} THEN excluded.reported_update_type ELSE ${devicePatches.reportedUpdateType} END`,
          reportedUpdateOwner: sql`CASE WHEN ${updateTypeReported} THEN excluded.reported_update_owner ELSE ${devicePatches.reportedUpdateOwner} END`,
          reportedRequiresReboot: updateIfReported(sql`excluded.reported_requires_reboot`, devicePatches.reportedRequiresReboot),
          reportedDescription: updateIfReported(sql`excluded.reported_description`, devicePatches.reportedDescription),
          reportedTitle: sql`excluded.reported_title`,
          reportedVendor: updateIfReported(sql`excluded.reported_vendor`, devicePatches.reportedVendor),
          reportedPackageId: updateIfReported(sql`excluded.reported_package_id`, devicePatches.reportedPackageId),
          reportedReleaseDate: updateIfReported(sql`excluded.reported_release_date`, devicePatches.reportedReleaseDate),
          // Only an install clears it, so the sweep that marks this row
          // 'missing' before each scan does not restart the clock (#15191).
          pendingSince: sql`COALESCE(${devicePatches.pendingSince}, now())`,
          lastCheckedAt: new Date(),
          updatedAt: new Date(),
        },
      });
  }
}

export async function upsertInstalledDeviceRows(
  executor: DevicePatchExecutor,
  deviceId: string,
  items: readonly InstalledDeviceRow[],
): Promise<void> {
  for (const batch of statementBatches(items)) {
    // Installed inventory must not downgrade an actionable 'pending' row on the
    // normal paired-submit flow. Package managers report a pending upgrade and
    // the installed package under the SAME (source, externalId) — `winget list`
    // covers every package the paired `winget upgrade` scan reports — so an
    // unconditional flip would clobber every pending third-party row in the
    // same scan cycle. installedVersion still updates: it's the
    // currently-installed version either way. A row whose upgrade completed
    // self-heals within one scan cycle: the pending sweep flips it to
    // 'missing', then the paired installed submit lands in the ELSE branch
    // below as 'installed'.
    //
    // That sweep, though, only runs for sources whose pending Scan() actually
    // ran this cycle (#2217) — a source whose pending scan chronically errors
    // (e.g. winget upgrade flaking) never gets swept, so a row can stay
    // 'pending' forever even after the upgrade genuinely lands, with the
    // installed inventory (winget list) succeeding the whole time (#2736).
    // Bound that: if the reported installed version already meets or exceeds
    // the patch's known target version, flip out of 'pending' regardless of
    // sweep coverage — the installed inventory itself proves the upgrade
    // completed, so there is nothing left to preserve.
    //
    // The target must be THIS device's own observed available version
    // (`device_patches.available_version`), not the global `patches.version` —
    // `patches` is deduped on (source, externalId) with no tenant column, so
    // an unrelated device (any org) that reported this same package first
    // freezes `patches.version` via fillIfNull, and it can be arbitrarily
    // stale relative to what THIS device is actually waiting on. Comparing
    // against it directly would let a stale low `patches.version` prematurely
    // flip a genuinely-still-pending row (reintroducing the #2725 downgrade
    // bug), or a stale high one strand the row forever (failing to fix
    // #2736). `patches.version` is only the fallback for a device_patches row
    // that has no version of its own — same COALESCE precedence patchApprovalEvaluator
    // already uses for pin targets.
    //
    // Locked until the write below: a report of this device that commits in
    // between would leave the whole batch judged against old versions. Locked
    // in catalog key order, the order every report writes its rows in, so this
    // adds no deadlock with another report's write.
    const patchIds = batch.map(({ row }) => row.patchId);
    const storedRows = await executor
      .select({
        patchId: devicePatches.patchId,
        availableVersion: devicePatches.availableVersion,
        installedVersion: devicePatches.installedVersion,
      })
      .from(devicePatches)
      .where(and(eq(devicePatches.deviceId, deviceId), inArray(devicePatches.patchId, patchIds)))
      .orderBy(sql`array_position(${sqlUuidArray(patchIds)}, ${devicePatches.patchId})`)
      .for('update');
    const stored = new Map(storedRows.map((row) => [row.patchId, row]));
    const meetsTargetIds: string[] = [];
    const updatedIds: string[] = [];
    for (const { row: { patchId, installedVersion: version }, catalogVersion } of batch) {
      if (version === null) continue;
      const row = stored.get(patchId);
      // Nothing to lock yet, so the insert stores 'installed'. If it finds a
      // row after all, an overlapping report just stored it: a pending one stays.
      if (!row) continue;
      const targetVersion = row.availableVersion ?? catalogVersion;
      if (targetVersion !== null && compareBuilds(version, targetVersion) >= 0) meetsTargetIds.push(patchId);
      // An app keeps one row across versions. When it was updated and a newer
      // version is already out, the row never leaves 'pending', but what is
      // outstanding now is another update: its clock starts again (#15191).
      if (row.installedVersion !== null && compareBuilds(version, row.installedVersion) > 0) updatedIds.push(patchId);
    }
    const staysPending = sql`${devicePatches.status} = 'pending' AND NOT (${patchIdIn(meetsTargetIds)})`;

    await executor
      .insert(devicePatches)
      .values(batch.map(({ row }) => row))
      .onConflictDoUpdate({
        target: [devicePatches.deviceId, devicePatches.patchId],
        set: {
          status: sql`CASE WHEN ${staysPending} THEN ${devicePatches.status} ELSE 'installed' END`,
          // A report that omits installedAt keeps the date already stored (#9723):
          // providers send it only when the OS has one, and a provider can miss it
          // on one scan (a failed history or registry read), so writing NULL would
          // wipe a known date. The date is kept only while the installed version is
          // unchanged: a stored date belongs to the version installed then, so a
          // new version without a date reads unknown rather than wrong. Outside a
          // preserved pending row, a reported date replaces the stored one, so a
          // reinstall moves it.
          installedAt: sql`CASE
            WHEN excluded.installed_at IS NOT NULL AND NOT (${staysPending}) THEN excluded.installed_at
            WHEN ${devicePatches.installedVersion} IS NOT DISTINCT FROM excluded.installed_version THEN ${devicePatches.installedAt}
            ELSE NULL
          END`,
          installedVersion: sql`excluded.installed_version`,
          pendingSince: sql`CASE
            WHEN NOT (${staysPending}) THEN NULL
            WHEN ${patchIdIn(updatedIds)} THEN now()
            ELSE ${devicePatches.pendingSince}
          END`,
          reportedCategory: updateIfReported(sql`excluded.reported_category`, devicePatches.reportedCategory),
          // A pending row keeps the identity its pending scan reported; an
          // installed one takes this report's.
          reportedTitle: sql`CASE WHEN ${devicePatches.status} = 'pending' THEN ${devicePatches.reportedTitle} ELSE excluded.reported_title END`,
          reportedVendor: updateIfReported(sql`excluded.reported_vendor`, devicePatches.reportedVendor),
          reportedPackageId: updateIfReported(sql`excluded.reported_package_id`, devicePatches.reportedPackageId),
          lastCheckedAt: new Date(),
          updatedAt: new Date(),
        },
      });
  }
}
