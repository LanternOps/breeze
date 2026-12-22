/**
 * The `softwareRemoval` projection of `POST /devices/query` (feature #14640
 * W3b): the latest removal-run target state of one software title on each
 * listed device, for the Software Inventory drawer's device list.
 *
 * Args `{ name, vendor? }`, compared case-insensitively against the run's
 * `software_name` and `vendor`: an absent vendor matches a run of any vendor;
 * a present one (an empty string included) compares
 * `lower(coalesce(r.vendor, '')) = lower(vendor)`, as the `software` projection.
 *
 * - `projections.softwareRemoval = { status, runId, reason, completedAt, automatic }`:
 *   the newest run (`created_at DESC, id DESC`) that has a target for the
 *   device, `reason` being the target's redacted `result_summary`. A device
 *   with no run target for the title reads null for these.
 * - A removed target whose device reports the title now (name, and vendor when
 *   one was asked for, as the `software` projection matches) reads
 *   `found_again`, never `removed` (#14796). Derived here from the current
 *   inventory; nothing is stored.
 * - `automatic` is the title's automatic uninstall on the device
 *   (`softwareRemoval/automatic.ts`), beside the run's state. It is matched by
 *   name only, because the command names no vendor.
 * - No sort key.
 * - Filter field `softwareRemoval.status` (equals, notEquals, in, notIn,
 *   isNull, isNotNull). Telling `found_again` from `removed` reads what the
 *   device reports, so the field is device-reported. It compiles
 *   to a scalar subquery on `devices` reading the same latest target, so it
 *   also runs in the count statement. `notEquals` and `notIn` follow the
 *   catalog's SQL null semantics, as the `oemUpdate` projection does: a
 *   device with no target (NULL status) matches neither; use `isNull` for it.
 * - Filter field `softwareRemoval.automatic`: the same operators and the same
 *   null semantics on `automatic`, which is server-recorded.
 *
 * Read scope: runs under the caller's request RLS context like every other
 * projection. No system context is used; `software_removal_runs` and
 * `software_removal_run_targets` are read through their org-access policies,
 * and a run's target is pinned to the run's organization (`r.org_id = t.org_id`).
 * `device_commands` has no RLS and is only read for the outer `devices` row.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  SOFTWARE_REMOVAL_AUTOMATIC_STATES,
  SOFTWARE_REMOVAL_DEVICE_STATES,
  type DeviceListSoftwareRemovalProjectionArgs,
} from '@breeze/shared';
import { devices, softwareInventory, softwareRemovalRuns, softwareRemovalRunTargets } from '../../../db/schema';
import { FilterValueError } from '../../filterEngine';
import { automaticUninstallState } from '../../softwareRemoval/automatic';
import type { DeviceListProjection } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const SOFTWARE_REMOVAL_PROJECTION_ALIAS = 'list_proj_software_removal';

const argsSchema = z
  .object({
    name: z.string().max(500).refine((name) => name.trim().length > 0, { message: 'name is required' }),
    vendor: z.string().max(200).optional(),
  })
  .strict();

const parsed = (args: unknown): DeviceListSoftwareRemovalProjectionArgs => args as DeviceListSoftwareRemovalProjectionArgs;

/** Rows of the title's runs (`r`) joined to this device's targets (`t`), newest run first. */
function latestTarget(args: DeviceListSoftwareRemovalProjectionArgs, columns: SQL): SQL {
  const vendor = args.vendor === undefined
    ? sql``
    : sql` AND lower(coalesce(r.vendor, '')) = lower(${args.vendor})`;
  return sql`SELECT ${columns}
      FROM ${softwareRemovalRunTargets} t
      JOIN ${softwareRemovalRuns} r ON r.id = t.run_id AND r.org_id = t.org_id
     WHERE t.target_device_uuid = ${devices.id} AND lower(r.software_name) = lower(${args.name})${vendor}
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT 1`;
}

/** The target's status, or `found_again` when it is removed and the device reports the title now. */
function deviceState(args: DeviceListSoftwareRemovalProjectionArgs): SQL {
  const vendor = args.vendor === undefined
    ? sql``
    : sql` AND lower(coalesce(si.vendor, '')) = lower(${args.vendor})`;
  return sql`CASE WHEN t.status = 'removed' AND EXISTS (
             SELECT 1 FROM ${softwareInventory} si
              WHERE si.device_id = ${devices.id} AND lower(si.name) = lower(${args.name})${vendor}
           ) THEN 'found_again' ELSE t.status END`;
}

const automaticState = (args: DeviceListSoftwareRemovalProjectionArgs): SQL =>
  automaticUninstallState(sql`${devices.id}`, sql`${devices.orgId}`, args.name);

const alias = sql.raw(SOFTWARE_REMOVAL_PROJECTION_ALIAS);

function lateral(args: DeviceListSoftwareRemovalProjectionArgs): SQL {
  const columns = sql`${deviceState(args)} AS status, t.run_id, t.result_summary,
           to_char(t.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS completed_at`;
  return sql`LEFT JOIN LATERAL (
    SELECT target.*, ${automaticState(args)} AS automatic
      FROM (SELECT 1) one LEFT JOIN (${latestTarget(args, columns)}) target ON true
  ) ${alias} ON true`;
}

function member(field: string, allowed: readonly string[], operator: string, value: unknown): string {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new FilterValueError(`${field} ${operator} takes one of ${allowed.join(', ')}`);
  }
  return value;
}

/** One condition on `actual`, a scalar of the outer device that is one of `allowed` or NULL. */
function compileState(field: string, allowed: readonly string[], actual: SQL, operator: string, value: unknown): SQL {
  const list = (): SQL => {
    if (!Array.isArray(value) || value.length === 0) throw new FilterValueError(`${field} ${operator} takes a list of statuses`);
    return sql.join(value.map((entry) => sql`${member(field, allowed, operator, entry)}`), sql`, `);
  };
  switch (operator) {
    case 'equals': return sql`(${actual} = ${member(field, allowed, operator, value)})`;
    case 'notEquals': return sql`(${actual} <> ${member(field, allowed, operator, value)})`;
    case 'in': return sql`(${actual} IN (${list()}))`;
    case 'notIn': return sql`(${actual} NOT IN (${list()}))`;
    case 'isNull': return sql`(${actual} IS NULL)`;
    case 'isNotNull': return sql`(${actual} IS NOT NULL)`;
    default:
      throw new FilterValueError(`${field} does not take the ${operator} operator`);
  }
}

export const softwareRemovalProjection: DeviceListProjection = {
  name: 'softwareRemoval',
  argsSchema,
  lateral: (args) => lateral(parsed(args)),
  select: {
    status: sql`${alias}.status`,
    runId: sql`${alias}.run_id`,
    reason: sql`${alias}.result_summary`,
    completedAt: sql`${alias}.completed_at`,
    automatic: sql`${alias}.automatic`,
  },
  empty: Object.freeze({ status: null, runId: null, reason: null, completedAt: null, automatic: null }),
  // The Removal column draws both states, so its CSV cell carries both (#14840):
  // "queued", "automatic uninstall queued", "found_again, automatic uninstall queued".
  exportCell: Object.freeze({
    status: ({ status, automatic }: Readonly<Record<string, unknown>>) =>
      [status, automatic && `automatic uninstall ${automatic}`].filter(Boolean).join(', ') || null,
  }),
  filterFields: {
    'softwareRemoval.status': {
      deviceReported: true,
      compile: (operator, value, args) => compileState(
        'softwareRemoval.status', SOFTWARE_REMOVAL_DEVICE_STATES,
        sql`(${latestTarget(parsed(args), deviceState(parsed(args)))})`, operator, value,
      ),
    },
    'softwareRemoval.automatic': {
      deviceReported: false,
      compile: (operator, value, args) => compileState(
        'softwareRemoval.automatic', SOFTWARE_REMOVAL_AUTOMATIC_STATES, automaticState(parsed(args)), operator, value,
      ),
    },
  },
};
