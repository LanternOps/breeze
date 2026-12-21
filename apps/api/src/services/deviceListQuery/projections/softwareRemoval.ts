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
 * - `projections.softwareRemoval = { status, runId, reason, completedAt }`:
 *   the newest run (`created_at DESC, id DESC`) that has a target for the
 *   device, `reason` being the target's redacted `result_summary`. A device
 *   with no run target for the title reads all null (`empty`).
 * - No sort key.
 * - Filter field `softwareRemoval.status` (equals, notEquals, in, notIn,
 *   isNull, isNotNull), server-recorded, so not device-reported. It compiles
 *   to a scalar subquery on `devices` reading the same latest target, so it
 *   also runs in the count statement. `notEquals` and `notIn` follow the
 *   catalog's SQL null semantics, as the `oemUpdate` projection does: a
 *   device with no target (NULL status) matches neither; use `isNull` for it.
 *
 * Read scope: runs under the caller's request RLS context like every other
 * projection. No system context is used; `software_removal_runs` and
 * `software_removal_run_targets` are read through their org-access policies,
 * and a run's target is pinned to the run's organization (`r.org_id = t.org_id`).
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  SOFTWARE_REMOVAL_TARGET_STATUSES,
  type DeviceListSoftwareRemovalProjectionArgs,
} from '@breeze/shared';
import { devices, softwareRemovalRuns, softwareRemovalRunTargets } from '../../../db/schema';
import { FilterValueError } from '../../filterEngine';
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

const alias = sql.raw(SOFTWARE_REMOVAL_PROJECTION_ALIAS);

function lateral(args: DeviceListSoftwareRemovalProjectionArgs): SQL {
  const columns = sql`t.status, t.run_id, t.result_summary,
           to_char(t.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS completed_at`;
  return sql`LEFT JOIN LATERAL (${latestTarget(args, columns)}) ${alias} ON true`;
}

const isStatus = (value: unknown): value is string =>
  typeof value === 'string' && (SOFTWARE_REMOVAL_TARGET_STATUSES as readonly string[]).includes(value);

function status(operator: string, value: unknown): string {
  if (!isStatus(value)) {
    throw new FilterValueError(`softwareRemoval.status ${operator} takes one of ${SOFTWARE_REMOVAL_TARGET_STATUSES.join(', ')}`);
  }
  return value;
}

function statuses(operator: string, value: unknown): SQL {
  if (!Array.isArray(value) || value.length === 0) {
    throw new FilterValueError(`softwareRemoval.status ${operator} takes a list of statuses`);
  }
  return sql.join(value.map((entry) => sql`${status(operator, entry)}`), sql`, `);
}

function compileStatus(operator: string, value: unknown, args: DeviceListSoftwareRemovalProjectionArgs): SQL {
  const latest = sql`(${latestTarget(args, sql`t.status`)})`;
  switch (operator) {
    case 'equals': return sql`(${latest} = ${status(operator, value)})`;
    case 'notEquals': return sql`(${latest} <> ${status(operator, value)})`;
    case 'in': return sql`(${latest} IN (${statuses(operator, value)}))`;
    case 'notIn': return sql`(${latest} NOT IN (${statuses(operator, value)}))`;
    case 'isNull': return sql`(${latest} IS NULL)`;
    case 'isNotNull': return sql`(${latest} IS NOT NULL)`;
    default:
      throw new FilterValueError(`softwareRemoval.status does not take the ${operator} operator`);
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
  },
  empty: Object.freeze({ status: null, runId: null, reason: null, completedAt: null }),
  filterFields: {
    'softwareRemoval.status': {
      deviceReported: false,
      compile: (operator, value, args) => compileStatus(operator, value, parsed(args)),
    },
  },
};
