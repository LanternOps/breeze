import { createHash } from 'node:crypto';
import type { LegacySoftwareInventoryReport, SoftwareInventoryObservationV2 } from '@breeze/shared';
import { eq, sql, type SQL } from 'drizzle-orm';
import { deviceSoftwareInventoryState, softwareInventory } from '../db/schema';

/**
 * An unchanged software report is confirmed on `device_software_inventory_state`
 * and does not rewrite `software_inventory`, so `software_inventory.last_seen` is
 * the last full write, not the last report. Readers left join the state row with
 * `inventoryStateJoin()` and select `softwareLastSeen()`.
 */
export const inventoryStateJoin = (): SQL => eq(deviceSoftwareInventoryState.deviceId, softwareInventory.deviceId);

/** When the device last reported this row. `last_seen` is UTC without a time zone. */
export const softwareLastSeen = () => sql<Date | null>`GREATEST(${softwareInventory.lastSeen}, ${deviceSoftwareInventoryState.confirmedAt} AT TIME ZONE 'UTC')`
  .mapWith(softwareInventory.lastSeen);

const sha256 = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * Everything a report would store except its identity and times. Item order does not count, duplicates do.
 * Raw values: a change to `resolveInventoryVersion` or `sanitizeDate` reaches an unchanged device at its next full write.
 */
export function softwareReportContentDigest(
  device: { orgId: string; agentVersion: string | null },
  report: LegacySoftwareInventoryReport | SoftwareInventoryObservationV2,
): string {
  const v2 = 'schemaVersion' in report ? report : null;
  return sha256([
    device.orgId,
    device.agentVersion,
    v2 && [
      v2.schemaVersion, v2.collectorVersion, v2.completeness, v2.truncated, v2.itemCount,
      [...v2.expectedSources].sort(), [...v2.succeededSources].sort(),
      v2.failedSources.map((failed) => JSON.stringify([failed.source, failed.code])).sort(),
    ],
    (v2 ? v2.items : (report as LegacySoftwareInventoryReport).software).map((item) => JSON.stringify(item)).sort(),
  ]);
}

/** The report content together with the rows it produced (`storedRowsFingerprint`). */
export const softwareVisibleDigest = (contentDigest: string, storedRows: string) => sha256([contentDigest, storedRows]);

/** One exact report, so a resend of a confirmed one is recognised. */
export const softwareReportIdentityDigest = (observationId: string, observedAt: Date, contentDigest: string) =>
  sha256([observationId, observedAt.toISOString(), contentDigest]);

/**
 * Every column of every stored row of the device, in any order. A row that
 * another writer adds, edits, restamps or deletes changes it.
 */
export const storedRowsFingerprint = (deviceId: string): SQL => sql`(
  SELECT count(*) || ':' || coalesce(sum(hashtextextended(si::text, 0)), 0)
  FROM software_inventory si WHERE si.device_id = ${deviceId}::uuid
)`;
