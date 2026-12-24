/**
 * What the `patch` projection counts, as row predicates over one device's
 * `device_patches` (`dp`), its catalog row (`patches p`) and its container
 * workloads (`dw`) (feature #13852 W6a). The projection's lateral, its filter
 * fields (`patch.ts`) and its sort values (`patchSort.ts`) are all built from
 * these, so a column, a filter and a sort cannot disagree.
 *
 * Each takes the device it is about ({@link PatchDevice}), and every read is
 * pinned to that device and to its organization.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { DeviceListPatchProjectionArgs } from '@breeze/shared';
import {
  devicePatches,
  devices,
  deviceWorkloads,
  organizations,
  OUTSTANDING_DEVICE_PATCH_STATUSES,
  patchApprovals,
  patches,
} from '../../../db/schema';
import { failedInstallAttemptPatchesSql, latestInstallAttemptFailedSql } from '../../patchInstallAttemptSql';
import { approvalNotDeferredSql } from '../../patchManualDecisions';
import { effectivePatchSeverityFor } from '../../patchSeverityOverlay';

/** The device a predicate is about: its id, its organization and that organization's partner. */
export interface PatchDevice {
  id: SQL;
  orgId: SQL;
  partnerId: SQL;
}

/** The listed device of the outer statement. Built per call: route tests mock the schema module partially. */
export const listedDevice = (): PatchDevice => ({
  id: sql`${devices.id}`,
  orgId: sql`${devices.orgId}`,
  partnerId: sql`(SELECT o.partner_id FROM ${organizations} o WHERE o.id = ${devices.orgId})`,
});

/** `devices.last_patch_scan_at` as `device_patches` stores its times: UTC, without a zone. */
export const fullScanAt = (column: SQL = sql`${devices.lastPatchScanAt}`): SQL => sql`(${column} AT TIME ZONE 'UTC')`;

/**
 * A row's organization is the device's. Written as `IS NOT DISTINCT FROM` (the
 * same test: both columns are NOT NULL) so it stays a filter on the rows the
 * `device_id` index finds: as `=`, the planner may also read the
 * `(org_id, status)` index.
 */
const orgPin = (column: SQL, device: PatchDevice): SQL => sql`${column} IS NOT DISTINCT FROM ${device.orgId}`;

/** The approval row `pa` stands: nobody deferred the patch since (partner-wide, or for the ring asked about). */
const standing = (args: DeviceListPatchProjectionArgs): SQL => approvalNotDeferredSql(
  { partnerId: sql`pa.partner_id`, patchId: sql`pa.patch_id`, updatedAt: sql`pa.updated_at` },
  args.ringId ? sql`${args.ringId}::uuid` : null,
);

/** The device's own rows (and, with a ring, only patches that ring approves exactly). */
export function rowScope(args: DeviceListPatchProjectionArgs, device: PatchDevice): SQL {
  const ring = args.ringId
    ? sql` AND EXISTS (SELECT 1 FROM ${patchApprovals} pa
         WHERE pa.partner_id = ${device.partnerId} AND pa.patch_id = dp.patch_id
           AND pa.status = 'approved' AND pa.ring_id = ${args.ringId}::uuid AND ${standing(args)})`
    : sql``;
  return sql`dp.device_id = ${device.id} AND ${orgPin(sql`dp.org_id`, device)}${ring}`;
}

export const outstanding = (): SQL =>
  sql`dp.status IN (${sql.raw(OUTSTANDING_DEVICE_PATCH_STATUSES.map((status) => `'${status}'`).join(', '))})`;

/** The latest install attempt at this row's (device, patch) failed. */
export const attemptFailed = (device: PatchDevice): SQL =>
  latestInstallAttemptFailedSql(sql`dp.device_id`, sql`dp.patch_id`, device.orgId);

/**
 * Approved for install by the device's partner: any approved approval of the
 * patch, or with a ring, one for that ring or a partner-wide one (the
 * compliance page's rule). A patch deferred since is not approved until its date.
 */
export function approved(args: DeviceListPatchProjectionArgs, device: PatchDevice, patchId: SQL = sql`dp.patch_id`): SQL {
  const ring = args.ringId ? sql` AND (pa.ring_id = ${args.ringId}::uuid OR pa.ring_id IS NULL)` : sql``;
  return sql`EXISTS (SELECT 1 FROM ${patchApprovals} pa
    WHERE pa.partner_id = ${device.partnerId} AND pa.patch_id = ${patchId} AND pa.status = 'approved'${ring} AND ${standing(args)})`;
}

export const severity = (): SQL => effectivePatchSeverityFor(sql`p.source`, sql`p.severity`, sql`dp.reported_severity`);
export const osSource = (): SQL => sql`p.source IN ('microsoft', 'apple', 'linux')`;
export const thirdPartySource = (): SQL => sql`p.source IN ('third_party', 'custom')`;

/** A count of outstanding rows that a row and its catalog entry decide: its row predicate, and whether that reads the catalog. */
export type RowBucket = 'pending' | 'critical' | 'important' | 'os' | 'thirdParty';
export function rowBucket(name: RowBucket): { rows: SQL; catalog: boolean } {
  switch (name) {
    case 'pending': return { rows: outstanding(), catalog: false };
    case 'critical': return { rows: sql`${outstanding()} AND ${severity()} = 'critical'`, catalog: true };
    case 'important': return { rows: sql`${outstanding()} AND ${severity()} = 'important'`, catalog: true };
    case 'os': return { rows: sql`${outstanding()} AND ${osSource()}`, catalog: true };
    case 'thirdParty': return { rows: sql`${outstanding()} AND ${thirdPartySource()}`, catalog: true };
  }
}

/** `FROM ... WHERE`: the device's rows; with `catalog`, each with its `patches` row (exactly one). */
export const patchRows = (args: DeviceListPatchProjectionArgs, device: PatchDevice, catalog: boolean): SQL =>
  sql`FROM ${devicePatches} dp${catalog ? sql` JOIN ${patches} p ON p.id = dp.patch_id` : sql``} WHERE ${rowScope(args, device)}`;

/**
 * A subquery of the patches (`patch_id`) outstanding on the device, in scope,
 * whose latest install attempt failed: {@link attemptFailed} for all of the
 * device's rows at once, read from its attempts. A row an attempt names is
 * found by its unique (device, patch) index; rows no attempt names are not read.
 * `only` keeps the patches it accepts, tested before an attempt's job is read.
 */
export const failedPatches = (args: DeviceListPatchProjectionArgs, device: PatchDevice, only: SQL = sql`true`): SQL =>
  failedInstallAttemptPatchesSql(device.id, device.orgId, (patchId) =>
    sql`(SELECT ${only} FROM ${devicePatches} dp WHERE ${rowScope(args, device)} AND dp.patch_id = ${patchId} AND ${outstanding()} LIMIT 1)`);

/** The device's container images with a replica behind upstream (`containerImageComplianceTerms`' stale rule). */
export const staleImage = (device: PatchDevice): SQL => sql`dw.device_id = ${device.id} AND ${orgPin(sql`dw.org_id`, device)}
    AND dw.kind = 'container' AND dw.image_repository IS NOT NULL AND dw.image_tag IS NOT NULL
    AND dw.upstream_status = 'behind'`;
export const staleImageRows = (device: PatchDevice): SQL => sql`FROM ${deviceWorkloads} dw
  WHERE ${staleImage(device)}`;
