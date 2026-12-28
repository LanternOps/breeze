/**
 * The sort values of the `patch` projection (feature #13852 W6a3): for each
 * key, one `SELECT id, sort_value` over the matching devices
 * (`list_candidates`, `../candidates.ts`), equal to the projection's own value
 * of that name on every device.
 *
 * A key reads only what it orders by: an outstanding count reads outstanding
 * rows, and only the failure-dependent keys read install attempts. The rows are
 * joined to the candidates and grouped by candidate in one step: the grouped
 * rows are the result, never joined back to the candidates.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { DeviceListPatchProjectionArgs } from '@breeze/shared';
import { devicePatches, deviceWorkloads, organizations, patches } from '../../../db/schema';
import { LIST_CANDIDATES } from '../candidates';
import {
  approved,
  failedPatches,
  fullScanAt,
  outstanding,
  rowBucket,
  rowScope,
  severity,
  staleImage,
  staleImageRows,
  type PatchDevice,
  type RowBucket,
} from './patchRows';

/** `patch.attention` packing: critical, then pending, then non-compliant first, all descending. A device that was not scanned ties with a compliant one. */
const ATTENTION_CRITICAL_MAX = 999_999;
const ATTENTION_PENDING_MAX = 999_999_999;

/**
 * critical desc, pending desc, non-compliant first, as one bigint. Each count
 * is clamped to its bound (999,999 critical, 999,999,999 pending), so counts
 * above a bound compare equal on that part and the next part decides.
 */
export const attentionValue = (critical: SQL, pending: SQL, compliant: SQL): SQL =>
  sql`(least(${critical}, ${sql.raw(String(ATTENTION_CRITICAL_MAX))})::bigint * ${sql.raw(String(2 * (ATTENTION_PENDING_MAX + 1)))}
             + least(${pending}, ${sql.raw(String(ATTENTION_PENDING_MAX))})::bigint * 2
             + (CASE WHEN ${compliant} THEN 0 ELSE 1 END))`;

const candidates = sql.raw(`${LIST_CANDIDATES} c`);
/** A candidate, with its partner read once per device (`o`). */
const candidate: PatchDevice = { id: sql`c.id`, orgId: sql`c.org_id`, partnerId: sql`o.partner_id` };
/** The same device once its rows are grouped (`k`). */
const grouped: PatchDevice = { id: sql`k.id`, orgId: sql`k.org_id`, partnerId: sql`k.partner_id` };

/**
 * One row per candidate: its id and `columns` aggregated over its patch rows
 * that satisfy `rows`. A candidate with none keeps one row with every `dp`
 * column NULL, so a count counts `dp.id`. `identity` adds its organization and
 * partner, for a value that reads more about the device once grouped; without
 * it the rows carry the id only, which is what they are grouped by.
 */
function perCandidate(
  args: DeviceListPatchProjectionArgs,
  rows: SQL,
  columns: SQL,
  { catalog = false, identity = false }: { catalog?: boolean; identity?: boolean } = {},
): SQL {
  const source = catalog
    ? sql`(${devicePatches} dp JOIN ${patches} p ON p.id = dp.patch_id)`
    : sql`${devicePatches} dp`;
  // A ring is scoped by the device's partner too.
  const partner = identity || args.ringId ? sql` LEFT JOIN ${organizations} o ON o.id = c.org_id` : sql``;
  const key = identity ? sql`c.id, c.org_id, o.partner_id` : sql`c.id`;
  return sql`SELECT ${key}, ${columns}
      FROM ${candidates}${partner}
      LEFT JOIN ${source} ON ${rowScope(args, candidate)} AND ${rows}
     GROUP BY ${key}`;
}

function countOf(name: RowBucket): (args: DeviceListPatchProjectionArgs) => SQL {
  return (args) => {
    const { rows, catalog } = rowBucket(name);
    return sql`SELECT k.id, k.n AS sort_value FROM (${perCandidate(args, rows, sql`count(dp.id)::int AS n`, { catalog })}) k`;
  };
}

/** Outstanding rows satisfying `rows`, less the failed ones among them (a failed patch counts only as failed). */
const countNotFailed = (args: DeviceListPatchProjectionArgs, rows: (device: PatchDevice) => SQL): SQL =>
  sql`SELECT k.id, (k.n - (SELECT count(*) FROM ${failedPatches(args, grouped, rows(grouped))} failed))::int AS sort_value
      FROM (${perCandidate(args, sql`${outstanding()} AND ${rows(candidate)}`, sql`count(dp.id) AS n`, { identity: true })}) k`;

const every = sql`TRUE`;
const lastInstalled = sql`max(dp.installed_at) FILTER (WHERE dp.status = 'installed')`;
// The candidate's own value is the same on each of its rows.
const lastScanned = sql`greatest(max(dp.last_checked_at), max(${fullScanAt(sql`c.last_patch_scan_at`)}))`;
const latest = (args: DeviceListPatchProjectionArgs, value: SQL, rows: SQL = every): SQL =>
  sql`SELECT k.id, k.at AS sort_value FROM (${perCandidate(args, rows, sql`${value} AS at`)}) k`;

/** Each sort key's value statement, for the parsed args. */
export const PATCH_SORT_VALUES: Readonly<Record<string, (args: DeviceListPatchProjectionArgs) => SQL>> = Object.freeze({
  'patch.attention': (args) => {
    const noStaleImage = args.ringId ? sql`` : sql` AND NOT EXISTS (SELECT 1 ${staleImageRows(grouped)})`;
    return sql`SELECT k.id, ${attentionValue(sql`k.critical`, sql`k.pending`, sql`k.pending = 0${noStaleImage}`)} AS sort_value
      FROM (${perCandidate(args, outstanding(), sql`count(dp.id)::int AS pending,
        (count(dp.id) FILTER (WHERE ${severity()} = 'critical'))::int AS critical`, { catalog: true, identity: true })}) k`;
  },
  'patch.pending': countOf('pending'),
  'patch.critical': countOf('critical'),
  'patch.os': countOf('os'),
  'patch.thirdParty': countOf('thirdParty'),
  'patch.failed': (args) => sql`SELECT c.id, (SELECT count(*)::int FROM ${failedPatches(args, candidate)} failed) AS sort_value
      FROM ${candidates} LEFT JOIN ${organizations} o ON o.id = c.org_id`,
  'patch.approved': (args) => countNotFailed(args, (device) => approved(args, device)),
  'patch.awaitingApproval': (args) => countNotFailed(args, (device) => sql`NOT ${approved(args, device)}`),
  // With a ring the value is 0 on every device.
  'patch.staleImages': (args) => (args.ringId
    ? sql`SELECT c.id, 0 AS sort_value FROM ${candidates}`
    : sql`SELECT c.id, (count(DISTINCT (dw.image_repository, dw.image_tag)) FILTER (WHERE dw.id IS NOT NULL))::int AS sort_value
      FROM ${candidates} LEFT JOIN ${deviceWorkloads} dw ON ${staleImage(candidate)}
     GROUP BY c.id`),
  'patch.lastInstalledAt': (args) => latest(args, lastInstalled, sql`dp.status = 'installed'`),
  'patch.lastScannedAt': (args) => latest(args, lastScanned),
  'patch.lastActivity': (args) => latest(args, sql`greatest(${lastInstalled}, ${lastScanned})`),
});
