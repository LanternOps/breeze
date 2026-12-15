/**
 * The `onedrive` projection of `POST /devices/query` (feature #13852 W6b): each
 * listed device's reported OneDrive state, for the OneDrive page's device list.
 *
 * Source: `onedrive_device_state` (`ods`), keyed by `device_id`, so a device
 * has at most one row. Every read is pinned to the listed device and to its
 * organization (`ods.org_id = devices.org_id`): a row stamped with another
 * organization (the device moved since its last report) never counts, as if
 * nothing were reported. No args.
 *
 * `projections.onedrive` (`DeviceListOneDriveProjection` in `@breeze/shared`):
 * `reported` (a state row exists), then what the page's columns show:
 * `signedIn`, `filesOnDemandOn`, `oneDriveVersion`, the Known Folder Move
 * folders reported (`kfmFolders`), redirected (`kfmRedirected`) and whether
 * every one is (`kfmProtected`, also false when none is reported), and the
 * counts of mounted libraries, entitled libraries and drift entries, plus
 * `lastReportedAt`. Every filter field is device-reported: the agent chooses
 * what it reports and whether it sends a state at all. Without a state row every field but `reported` is null.
 * The signed-in accounts and the raw lists are never read.
 *
 * Read permission: the list route requires `devices:read` in organization,
 * partner or system scope, as `GET /onedrive/state` (the OneDrive page's
 * endpoint) does, so the projection adds no read the caller could not make
 * there.
 *
 * Sort keys are read without the projection's lateral: one join of the
 * matching devices (`list_candidates`) to their state rows, and the lateral
 * runs for the page's rows only. Filter fields are `EXISTS` tests on the
 * listed device's own row, built from the same value expressions as the
 * lateral, so a filter, a sort and a column cannot disagree. A blank value (no
 * state reported) matches no comparison, as a catalog field's NULL; it matches
 * `onedrive.reported equals false` and `onedrive.lastReportedAt isNull`.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { DeviceListOneDriveProjection } from '@breeze/shared';
import { devices, onedriveDeviceState } from '../../../db/schema';
import { FilterValueError } from '../../filterEngine';
import { LIST_CANDIDATES } from '../candidates';
import type { DeviceListProjection, DeviceListProjectionFilterField } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const ONEDRIVE_PROJECTION_ALIAS = 'list_proj_onedrive';

const argsSchema = z.object({}).strict().default({});

// ---------------------------------------------------------------------------
// One state row's values (`ods`)
// ---------------------------------------------------------------------------

/** The state row of a device, pinned to its organization. Built per call: route tests mock the schema module partially. */
const stateOf = (deviceId: SQL, orgId: SQL): SQL =>
  sql`ods.device_id = ${deviceId} AND ods.org_id IS NOT DISTINCT FROM ${orgId}`;
const listedDeviceState = (): SQL => stateOf(sql`${devices.id}`, sql`${devices.orgId}`);

/** A jsonb list's length; 0 for anything that is not a list (the agent's report always sends lists). */
const listLength = (column: string): SQL =>
  sql`(CASE WHEN jsonb_typeof(ods.${sql.raw(column)}) = 'array' THEN jsonb_array_length(ods.${sql.raw(column)}) ELSE 0 END)`;

/**
 * The Known Folder Move folder map (`kfm_folder_states`: folder → state), as
 * rows `e(key, value)`; none when it is not an object (the agent's report
 * always sends one).
 */
const kfmEntries = (): SQL =>
  sql`jsonb_each(CASE WHEN jsonb_typeof(ods.kfm_folder_states) = 'object' THEN ods.kfm_folder_states ELSE '{}'::jsonb END) e`;
const isRedirected = sql`e.value = '"redirected"'::jsonb`;

type ValueName = Exclude<keyof DeviceListOneDriveProjection, 'reported'>;

/** Each value of a state row; every one is non-null on a row. */
const VALUES: Readonly<Record<ValueName, () => SQL>> = {
  signedIn: () => sql`ods.signed_in`,
  filesOnDemandOn: () => sql`ods.files_on_demand_on`,
  oneDriveVersion: () => sql`ods.onedrive_version`,
  kfmFolders: () => sql`(SELECT count(*)::int FROM ${kfmEntries()})`,
  kfmRedirected: () => sql`(SELECT count(*)::int FROM ${kfmEntries()} WHERE ${isRedirected})`,
  // At least one folder, and every one redirected (false, never NULL, for none).
  kfmProtected: () => sql`(SELECT count(*) > 0 AND coalesce(bool_and(${isRedirected}), false) FROM ${kfmEntries()})`,
  mountedCount: () => listLength('mounted_libraries'),
  entitledCount: () => listLength('entitled_libraries'),
  driftCount: () => listLength('drift_entries'),
  lastReportedAt: () => sql`ods.last_reported_at`,
};

/** Its select-list name in the lateral. */
const columnOf = (name: ValueName): string => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

// ---------------------------------------------------------------------------
// The lateral
// ---------------------------------------------------------------------------

const alias = sql.raw(ONEDRIVE_PROJECTION_ALIAS);

const KFM_VALUES: ReadonlySet<ValueName> = new Set(['kfmFolders', 'kfmRedirected', 'kfmProtected']);

function lateral(): SQL {
  const values = (Object.keys(VALUES) as ValueName[])
    .filter((name) => !KFM_VALUES.has(name))
    .map((name) => sql`${VALUES[name]()} AS ${sql.raw(columnOf(name))}`);
  // The folder values of VALUES, from one expansion of the map per device.
  // The key is device_id: at most one row, and the left join keeps a device with none.
  return sql`LEFT JOIN LATERAL (
    SELECT true AS reported, ${sql.join(values, sql`, `)},
           k.folders AS kfm_folders, k.redirected AS kfm_redirected, (k.folders > 0 AND k.folders = k.redirected) AS kfm_protected
      FROM ${onedriveDeviceState} ods
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS folders, (count(*) FILTER (WHERE ${isRedirected}))::int AS redirected FROM ${kfmEntries()}
      ) k
     WHERE ${listedDeviceState()}
  ) ${alias} ON true`;
}

const column = (name: string): SQL => sql`${alias}.${sql.raw(name)}`;

// ---------------------------------------------------------------------------
// Sort values
// ---------------------------------------------------------------------------

/** The sort keys and the value each orders by. */
const SORT_VALUES: Readonly<Record<string, { value: ValueName; type: string }>> = {
  'onedrive.signedIn': { value: 'signedIn', type: 'boolean' },
  'onedrive.filesOnDemandOn': { value: 'filesOnDemandOn', type: 'boolean' },
  'onedrive.kfmRedirected': { value: 'kfmRedirected', type: 'integer' },
  'onedrive.mountedCount': { value: 'mountedCount', type: 'integer' },
  'onedrive.entitledCount': { value: 'entitledCount', type: 'integer' },
  'onedrive.driftCount': { value: 'driftCount', type: 'integer' },
  'onedrive.lastReportedAt': { value: 'lastReportedAt', type: 'timestamp' },
};

/**
 * One row per candidate: its id and the value, NULL for a device with no state
 * row (a count of a missing row's lists would otherwise read as 0).
 */
const sortValue = (name: ValueName): SQL =>
  sql`SELECT c.id, (CASE WHEN ods.device_id IS NULL THEN NULL ELSE ${VALUES[name]()} END) AS sort_value
    FROM ${sql.raw(LIST_CANDIDATES)} c LEFT JOIN ${onedriveDeviceState} ods ON ${stateOf(sql`c.id`, sql`c.org_id`)}`;

/** The SQL type of each sort key's value (a typed NULL for network and manual rows in a class union). */
export const ONEDRIVE_SORT_KEY_TYPES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.entries(SORT_VALUES).map(([key, { type }]) => [key, type])),
);

// ---------------------------------------------------------------------------
// Filter fields
// ---------------------------------------------------------------------------

/** The listed device has a state row for which `test` holds. */
const exists = (test?: SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM ${onedriveDeviceState} ods WHERE ${listedDeviceState()}${test ? sql` AND ${test}` : sql``})`;

function booleanValue(field: string, operator: string, value: unknown): boolean {
  if (operator !== 'equals' && operator !== 'notEquals') throw new FilterValueError(`${field} does not take the ${operator} operator`);
  if (typeof value !== 'boolean') throw new FilterValueError(`${field} takes true or false`);
  return operator === 'equals' ? value : !value;
}

const reportedField: DeviceListProjectionFilterField = {
  // The agent's heartbeat chooses whether it sends a OneDrive state.
  deviceReported: true,
  compile: (operator, value) => (booleanValue('onedrive.reported', operator, value) ? exists() : sql`NOT ${exists()}`),
};

/** A boolean of the row: `equals v` and `notEquals !v` match rows whose value is v. */
function booleanField(name: 'signedIn' | 'filesOnDemandOn' | 'kfmProtected'): DeviceListProjectionFilterField {
  return {
    deviceReported: true,
    compile: (operator, value) => {
      const wanted = booleanValue(`onedrive.${name}`, operator, value);
      return exists(wanted ? VALUES[name]() : sql`NOT ${VALUES[name]()}`);
    },
  };
}

const COUNT_OPERATORS: Record<string, string> = {
  equals: '=',
  notEquals: '<>',
  greaterThan: '>',
  greaterThanOrEquals: '>=',
  lessThan: '<',
  lessThanOrEquals: '<=',
};
const INT_MAX = 2 ** 31 - 1;

function countField(name: 'kfmFolders' | 'kfmRedirected' | 'mountedCount' | 'entitledCount' | 'driftCount'): DeviceListProjectionFilterField {
  const field = `onedrive.${name}`;
  return {
    deviceReported: true,
    compile: (operator, value) => {
      const symbol = COUNT_OPERATORS[operator];
      if (!symbol) throw new FilterValueError(`${field} does not take the ${operator} operator`);
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > INT_MAX) {
        throw new FilterValueError(`${field} ${operator} takes a whole number of 0 or more`);
      }
      // A count is never negative: "< 0" holds for no device. ">= 0" still needs a reported state.
      if (symbol === '<' && value === 0) return sql`FALSE`;
      if (symbol === '>=' && value === 0) return exists();
      return exists(sql`${VALUES[name]()} ${sql.raw(symbol)} ${value}`);
    },
  };
}

/** Each unit's interval and its largest amount (about 100 years, so the cutoff stays a valid timestamp). */
const INTERVAL_UNITS: Record<string, { interval: string; max: number }> = {
  minutes: { interval: '1 minute', max: 100_000 },
  hours: { interval: '1 hour', max: 100_000 },
  days: { interval: '1 day', max: 36_500 },
  weeks: { interval: '1 week', max: 5_200 },
  months: { interval: '1 month', max: 1_200 },
};

/** `last_reported_at` is UTC without a zone; so is every bound here. */
function instant(operator: string, value: unknown): SQL {
  const time = typeof value === 'string' && value.length <= 64 ? Date.parse(value) : Number.NaN;
  const year = Number.isFinite(time) ? new Date(time).getUTCFullYear() : Number.NaN;
  if (!(year >= 1 && year <= 9_999)) {
    throw new FilterValueError(`onedrive.lastReportedAt ${operator} takes a date between the years 1 and 9999, for example 2026-12-01`);
  }
  return sql`(${new Date(time).toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
}

function cutoff(operator: string, value: unknown): SQL {
  const { amount, unit } = (value && typeof value === 'object' ? value : {}) as { amount?: unknown; unit?: unknown };
  const spec = typeof unit === 'string' && Object.hasOwn(INTERVAL_UNITS, unit) ? INTERVAL_UNITS[unit] : undefined;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || !spec) {
    throw new FilterValueError(`onedrive.lastReportedAt ${operator} takes an amount and a unit (minutes, hours, days, weeks or months)`);
  }
  if (amount > spec.max) throw new FilterValueError(`onedrive.lastReportedAt ${operator} takes at most ${spec.max} ${unit}`);
  return sql`((now() AT TIME ZONE 'UTC') - ${amount}::double precision * INTERVAL ${sql.raw(`'${spec.interval}'`)})`;
}

const lastReportedAtField: DeviceListProjectionFilterField = {
  // Stamped by the server, but only when the agent sends a state: whether there
  // is a time at all (isNull, isNotNull) and how recent it is are the device's choice.
  deviceReported: true,
  compile: (operator, value) => {
    const at = VALUES.lastReportedAt();
    switch (operator) {
      case 'before': return exists(sql`${at} < ${instant(operator, value)}`);
      case 'after': return exists(sql`${at} > ${instant(operator, value)}`);
      case 'withinLast': return exists(sql`${at} >= ${cutoff(operator, value)}`);
      case 'notWithinLast': return exists(sql`${at} < ${cutoff(operator, value)}`);
      // The column is NOT NULL: blank means no state reported.
      case 'isNull': return sql`NOT ${exists()}`;
      case 'isNotNull': return exists();
      default: throw new FilterValueError(`onedrive.lastReportedAt does not take the ${operator} operator`);
    }
  },
};

// ---------------------------------------------------------------------------
// The projection
// ---------------------------------------------------------------------------

/** `projections.onedrive` of a row with no reported state (also every network and manual row). */
export const ONEDRIVE_PROJECTION_EMPTY: Readonly<DeviceListOneDriveProjection> = Object.freeze({
  reported: false,
  signedIn: null,
  filesOnDemandOn: null,
  oneDriveVersion: null,
  kfmFolders: null,
  kfmRedirected: null,
  kfmProtected: null,
  mountedCount: null,
  entitledCount: null,
  driftCount: null,
  lastReportedAt: null,
});

export const onedriveProjection: DeviceListProjection & {
  empty: Readonly<DeviceListOneDriveProjection>;
  sortKeyTypes: Readonly<Record<string, string>>;
} = {
  name: 'onedrive',
  argsSchema,
  lateral: () => lateral(),
  select: {
    reported: sql`coalesce(${column('reported')}, false)`,
    signedIn: column('signed_in'),
    filesOnDemandOn: column('files_on_demand_on'),
    oneDriveVersion: column('one_drive_version'),
    kfmFolders: column('kfm_folders'),
    kfmRedirected: column('kfm_redirected'),
    kfmProtected: column('kfm_protected'),
    mountedCount: column('mounted_count'),
    entitledCount: column('entitled_count'),
    driftCount: column('drift_count'),
    lastReportedAt: sql`to_char(${column('last_reported_at')}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  },
  empty: ONEDRIVE_PROJECTION_EMPTY,
  candidateSortKeys: Object.fromEntries(Object.entries(SORT_VALUES).map(([key, { value }]) => [key, () => sortValue(value)])),
  sortKeyTypes: ONEDRIVE_SORT_KEY_TYPES,
  filterFields: {
    'onedrive.reported': reportedField,
    'onedrive.signedIn': booleanField('signedIn'),
    'onedrive.filesOnDemandOn': booleanField('filesOnDemandOn'),
    'onedrive.kfmProtected': booleanField('kfmProtected'),
    'onedrive.kfmFolders': countField('kfmFolders'),
    'onedrive.kfmRedirected': countField('kfmRedirected'),
    'onedrive.mountedCount': countField('mountedCount'),
    'onedrive.entitledCount': countField('entitledCount'),
    'onedrive.driftCount': countField('driftCount'),
    'onedrive.lastReportedAt': lastReportedAtField,
  },
};
