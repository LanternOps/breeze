/**
 * The `brokenInstall` projection of `POST /devices/query` (#14618 item 2): the
 * apps a winget update left missing on each listed device, for the Patches
 * page's Missing apps list, so the list says which app is missing and not only
 * which device.
 *
 * - `projections.brokenInstall = { count, packages, packageId, fromVersion,
 *   failedVersion }` (`DeviceListBrokenInstallProjection` in `@breeze/shared`):
 *   the number of open records, every open package id (sorted, joined with
 *   ", ", what the CSV writes), and the newest open record's package and
 *   versions, what the page shows for one missing app.
 * - No args, no filter fields (the catalog's `hasBrokenInstall` field already
 *   selects devices with an open record), no sort keys, no extra read.
 *
 * It reads only the listed device's own `device_broken_installs` rows, pinned
 * to the device and to its organization (`org_id = devices.org_id`, as the
 * other projections that read a child table do), under the request's row
 * security. The lateral is one aggregate with no GROUP BY, so it yields exactly
 * one row per listed device, also for a device with no record (count 0, the
 * rest null).
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { deviceBrokenInstalls, devices } from '../../../db/schema';
import type { DeviceListProjection } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const BROKEN_INSTALL_PROJECTION_ALIAS = 'list_proj_broken_install';

const alias = sql.raw(BROKEN_INSTALL_PROJECTION_ALIAS);

/** The newest open record's value of `column` (ties broken by id, so the pick is stable). */
const newest = (column: 'package_id' | 'from_version' | 'failed_version') =>
  sql.raw(`(array_agg(bi.${column} ORDER BY bi.opened_at DESC, bi.id DESC))[1]`);

export const brokenInstallProjection: DeviceListProjection = {
  name: 'brokenInstall',
  argsSchema: z.object({}).strict().default({}),
  lateral: () => sql`LEFT JOIN LATERAL (
    SELECT count(*)::int AS open_count,
           string_agg(bi.package_id, ', ' ORDER BY lower(bi.package_id)) AS packages,
           ${newest('package_id')} AS package_id,
           ${newest('from_version')} AS from_version,
           ${newest('failed_version')} AS failed_version
      FROM ${deviceBrokenInstalls} bi
     WHERE bi.device_id = ${devices.id}
       AND bi.org_id = ${devices.orgId}
       AND bi.status = 'open'
  ) ${alias} ON true`,
  select: {
    count: sql`${alias}.open_count`,
    packages: sql`${alias}.packages`,
    packageId: sql`${alias}.package_id`,
    fromVersion: sql`${alias}.from_version`,
    failedVersion: sql`${alias}.failed_version`,
  },
  empty: Object.freeze({ count: 0, packages: null, packageId: null, fromVersion: null, failedVersion: null }),
};
