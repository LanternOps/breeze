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
 * - An automatic uninstall that a maintenance window holds reads `waiting`, and
 *   `automaticUntil` is when that window ends (#14841). The claim path's own
 *   rule decides it per device, so the held devices are read first
 *   (`resolveArgs`) inside the request's deadline: at most
 *   HELD_DISPLAY_MAX_DEVICES devices and HELD_BUDGET_MS. A device past those
 *   limits, and every device when the read fails, reads `queued`.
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
import { and, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  SOFTWARE_REMOVAL_AUTOMATIC_STATES,
  SOFTWARE_REMOVAL_DEVICE_STATES,
  type DeviceListQueryInput,
  type DeviceListSoftwareRemovalProjectionArgs,
} from '@breeze/shared';
import { db, withDbTransaction } from '../../../db';
import { devices, softwareInventory, softwareRemovalRuns, softwareRemovalRunTargets } from '../../../db/schema';
import { FilterValueError } from '../../filterEngine';
import {
  automaticUninstallState, heldUntil, HELD_DISPLAY_MAX_DEVICES, isOpenAutomaticUninstall, openAutomaticName, openAutomaticUninstalls,
  readHeldDevices, type HeldDevices,
} from '../../softwareRemoval/automatic';
import type { TypeHoldRow } from '../../commandClaimEligibility';
import { deviceListScopeConditions, type DeviceListAuth, type DeviceListPermissions } from '../scope';
import type { DeviceListProjection } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const SOFTWARE_REMOVAL_PROJECTION_ALIAS = 'list_proj_software_removal';

const argsSchema = z
  .object({
    name: z.string().max(500).refine((name) => name.trim().length > 0, { message: 'name is required' }),
    vendor: z.string().max(200).optional(),
  })
  .strict();

/** The parsed args, with the held devices once `resolveArgs` has read them. */
type RemovalArgs = DeviceListSoftwareRemovalProjectionArgs & { held?: HeldDevices };

const parsed = (args: unknown): RemovalArgs => args as RemovalArgs;

/** How long the list's request may spend asking which queued automatic uninstalls a window holds. */
const HELD_BUDGET_MS = 300;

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

const automaticState = (args: RemovalArgs): SQL =>
  automaticUninstallState(sql`${devices.id}`, sql`${devices.orgId}`, args.name, args.held);

const alias = sql.raw(SOFTWARE_REMOVAL_PROJECTION_ALIAS);

function lateral(args: RemovalArgs): SQL {
  const columns = sql`${deviceState(args)} AS status, t.run_id, t.result_summary,
           to_char(t.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS completed_at`;
  return sql`LEFT JOIN LATERAL (
    SELECT state.*, CASE WHEN state.automatic = 'waiting' THEN ${heldUntil(sql`${devices.id}`, args.held ?? {})} END AS automatic_until
      FROM (
        SELECT target.*, ${automaticState(args)} AS automatic
          FROM (SELECT 1) one LEFT JOIN (${latestTarget(args, columns)}) target ON true
      ) state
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

/** The devices in the request's scope whose queued automatic uninstall of the title a maintenance window holds now. */
async function readHeld(
  name: string, auth: DeviceListAuth, permissions: DeviceListPermissions, scope: DeviceListQueryInput['scope'],
): Promise<HeldDevices> {
  const result = await db.execute(sql`
    SELECT c.id, c.device_id AS "deviceId", c.type, c.payload, c.created_by AS "createdBy"
      FROM ${openAutomaticUninstalls()} JOIN ${devices} ON ${devices.id} = c.device_id
     WHERE c.status = 'pending' AND ${isOpenAutomaticUninstall(sql`${devices.orgId}`)}
       AND ${openAutomaticName} = lower(btrim(${name}::text))
       AND ${and(...deviceListScopeConditions(auth, permissions, { scope }))}
     ORDER BY c.device_id
     LIMIT ${HELD_DISPLAY_MAX_DEVICES * 4}`);
  return readHeldDevices(result as unknown as TypeHoldRow[], HELD_BUDGET_MS);
}

export const softwareRemovalProjection: DeviceListProjection = {
  name: 'softwareRemoval',
  argsSchema,
  async resolveArgs(args, auth, permissions, scope): Promise<RemovalArgs> {
    const { name, vendor } = parsed(args);
    const base: RemovalArgs = { name, ...(vendor === undefined ? {} : { vendor }) };
    try {
      // A savepoint, so a failed read (a cancelled statement included) leaves the list's own reads working.
      return { ...base, held: await withDbTransaction(() => readHeld(name, auth, permissions, scope)) };
    } catch (err) {
      console.error('[softwareRemoval projection] the held automatic uninstalls could not be read; they show as queued', err);
      return base;
    }
  },
  lateral: (args) => lateral(parsed(args)),
  select: {
    status: sql`${alias}.status`,
    runId: sql`${alias}.run_id`,
    reason: sql`${alias}.result_summary`,
    completedAt: sql`${alias}.completed_at`,
    automatic: sql`${alias}.automatic`,
    automaticUntil: sql`${alias}.automatic_until`,
  },
  empty: Object.freeze({ status: null, runId: null, reason: null, completedAt: null, automatic: null, automaticUntil: null }),
  // The Removal column draws both states, so its CSV cell carries both (#14840):
  // "queued", "automatic uninstall queued", "found_again, automatic uninstall queued".
  exportCell: Object.freeze({
    status: ({ status, automatic }: Readonly<Record<string, unknown>>) =>
      [status, automatic && `automatic uninstall ${automatic === 'waiting' ? 'waiting for a maintenance window' : automatic}`].filter(Boolean).join(', ') || null,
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
