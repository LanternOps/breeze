/**
 * The `software` projection of `POST /devices/query` (feature #13852 W4a, spec
 * §3.6): one application on each listed device, for the Software Inventory
 * drawer's device list.
 *
 * Args `{ name, vendor? }`, compared case-insensitively, as the inventory
 * groups applications (`services/softwareInventoryReads.ts`): an absent vendor
 * matches any vendor, and an empty string matches only installations that
 * report no vendor.
 *
 * - `projections.software = { installed, versions, lastSeen }`: one row per
 *   device however many installations match; `versions` holds each distinct
 *   reported version, highest first.
 * - Sort key `software.app.version`: the device's highest version by its
 *   numeric parts; devices without one sort last in both directions.
 * - Filter fields, each matched on one installation row (name, vendor and
 *   version together, never across two installations):
 *   `software.app.version` (equals, in, below, atLeast) and
 *   `software.app.installed` (equals, notEquals; true or false). Distinct from
 *   the catalog's `software.version`, which takes a name in its value and has
 *   no vendor.
 *
 * Every value here is reported by the device's agent, so both filter fields are
 * device-reported.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { DeviceListSoftwareProjectionArgs } from '@breeze/shared';
import { devices, deviceSoftwareInventoryState, softwareInventory } from '../../../db/schema';
import { FilterValueError, softwareVersionKeySql } from '../../filterEngine';
import { normalizeSoftwareVersion } from '../../softwareVersionCompare';
import type { DeviceListProjection } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const SOFTWARE_PROJECTION_ALIAS = 'list_proj_software';

const argsSchema = z
  .object({
    name: z.string().max(500).refine((name) => name.trim().length > 0, { message: 'name is required' }),
    vendor: z.string().max(200).optional(),
  })
  .strict();

const VERSION_MAX = 100;

/** The installation rows (`si`) of this application on the outer device. */
function installationMatch(args: DeviceListSoftwareProjectionArgs): SQL {
  const vendor = args.vendor === undefined
    ? sql``
    : sql` AND lower(coalesce(si.vendor, '')) = lower(${args.vendor})`;
  return sql`si.device_id = ${devices.id} AND lower(si.name) = lower(${args.name})${vendor}`;
}

const existsInstallation = (args: DeviceListSoftwareProjectionArgs, extra: SQL = sql``): SQL =>
  sql`EXISTS (SELECT 1 FROM ${softwareInventory} si WHERE ${installationMatch(args)}${extra})`;

function versionText(value: unknown, operator: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > VERSION_MAX) {
    throw new FilterValueError(`software.app.version ${operator} takes a version of 1 to ${VERSION_MAX} characters`);
  }
  return value;
}

/**
 * One version equal to the installation's: by numeric parts when the value has
 * them (`10.0` equals `10.0.0`, as the catalog's `software.version` compares;
 * like it, only the numeric prefix counts, so `10.0-beta` equals `10`), else
 * as trimmed, case-insensitive text (`beta`).
 */
function versionEquals(value: string): SQL {
  if (normalizeSoftwareVersion(value) === null) {
    return sql`lower(btrim(si.version)) = lower(btrim(${value}::text))`;
  }
  return sql`${softwareVersionKeySql(sql`si.version`)} = ${softwareVersionKeySql(sql`${value}::text`)}`;
}

function compileVersion(operator: string, value: unknown, args: DeviceListSoftwareProjectionArgs): SQL {
  switch (operator) {
    case 'equals':
      return existsInstallation(args, sql` AND ${versionEquals(versionText(value, operator))}`);
    case 'in': {
      if (!Array.isArray(value) || value.length === 0) {
        throw new FilterValueError('software.app.version in takes a list of versions');
      }
      const terms = value.map((entry) => versionEquals(versionText(entry, operator)));
      return existsInstallation(args, sql` AND (${sql.join(terms, sql` OR `)})`);
    }
    case 'below':
    case 'atLeast': {
      const version = versionText(value, operator);
      // A value with no numeric prefix keys to NULL and would match nothing.
      if (normalizeSoftwareVersion(version) === null) {
        throw new FilterValueError('software.app.version must start with a number, for example 10.0.5');
      }
      const actual = softwareVersionKeySql(sql`si.version`);
      const expected = softwareVersionKeySql(sql`${version}::text`);
      const comparison = operator === 'below' ? sql`${actual} < ${expected}` : sql`${actual} >= ${expected}`;
      return existsInstallation(args, sql` AND ${comparison}`);
    }
    default:
      throw new FilterValueError(`software.app.version does not take the ${operator} operator`);
  }
}

function compileInstalled(operator: string, value: unknown, args: DeviceListSoftwareProjectionArgs): SQL {
  if (operator !== 'equals' && operator !== 'notEquals') {
    throw new FilterValueError(`software.app.installed does not take the ${operator} operator`);
  }
  if (typeof value !== 'boolean') throw new FilterValueError('software.app.installed takes true or false');
  const installed = (operator === 'equals') === value;
  const exists = existsInstallation(args);
  return installed ? exists : sql`NOT ${exists}`;
}

const alias = sql.raw(SOFTWARE_PROJECTION_ALIAS);

function lateral(args: DeviceListSoftwareProjectionArgs): SQL {
  const versionKey = softwareVersionKeySql(sql`v.version`);
  // Inner: one row per distinct version of the matching installations.
  // Outer: one row per device, also when nothing matches (installed false).
  return sql`LEFT JOIN LATERAL (
    SELECT count(*) > 0 AS installed,
           max(${versionKey}) AS version_key,
           to_char(max(v.last_seen), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_seen,
           coalesce(jsonb_agg(v.version ORDER BY ${versionKey} DESC NULLS LAST, v.version DESC)
                      FILTER (WHERE v.version IS NOT NULL), '[]'::jsonb) AS versions
      FROM (
        SELECT nullif(btrim(si.version), '') AS version, max(GREATEST(si.last_seen, state.confirmed_at AT TIME ZONE 'UTC')) AS last_seen
          FROM ${softwareInventory} si
          LEFT JOIN ${deviceSoftwareInventoryState} state ON state.device_id = si.device_id
         WHERE ${installationMatch(args)}
         GROUP BY 1
      ) v
  ) ${alias} ON true`;
}

const parsed = (args: unknown): DeviceListSoftwareProjectionArgs => args as DeviceListSoftwareProjectionArgs;

export const softwareProjection: DeviceListProjection = {
  name: 'software',
  argsSchema,
  lateral: (args) => lateral(parsed(args)),
  select: {
    installed: sql`${alias}.installed`,
    versions: sql`${alias}.versions`,
    lastSeen: sql`${alias}.last_seen`,
  },
  empty: Object.freeze({ installed: false, versions: [], lastSeen: null }),
  sortKeys: {
    'software.app.version': sql`${alias}.version_key`,
  },
  sortKeyTypes: {
    // `softwareVersionKeySql`: the numeric parts as numeric[].
    'software.app.version': 'numeric[]',
  },
  filterFields: {
    'software.app.version': {
      deviceReported: true,
      compile: (operator, value, args) => compileVersion(operator, value, parsed(args)),
    },
    'software.app.installed': {
      deviceReported: true,
      compile: (operator, value, args) => compileInstalled(operator, value, parsed(args)),
    },
  },
};
