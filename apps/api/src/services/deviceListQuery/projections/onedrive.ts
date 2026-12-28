/**
 * The `onedrive` projection of `POST /devices/query` (feature #13852 W6b): each
 * listed device's reported OneDrive state, for the OneDrive page's device list.
 *
 * Source: `onedrive_device_state` (`ods`), keyed by `device_id`, so a device
 * has at most one row. Every read is pinned to the listed device and to its
 * organization (`ods.org_id IS NOT DISTINCT FROM devices.org_id`): a row stamped with another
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
 * what it reports and whether it sends a state at all. Without a state row
 * every field but `reported` is null. The signed-in accounts are never read.
 *
 * Read permission: the list route requires `devices:read` in organization,
 * partner or system scope, as `GET /onedrive/state` (the OneDrive page's
 * endpoint) does, so the projection adds no read the caller could not make
 * there.
 *
 * `onedrive.kfmShare` orders by the share of the reported folders that are
 * redirected, which is no value of its own: the page has both counts.
 *
 * Sort keys are read without the projection's lateral: one join of the
 * matching devices (`list_candidates`) to their state rows, and the lateral
 * runs for the page's rows only. A filter on a plain column is an `EXISTS` test
 * on the listed device's own row. The filters on the folder and library counts
 * test one read of that row (`filterRead`), which a filter makes once per device
 * however many of its conditions test it. All of them are built from the same
 * value expressions as the lateral, so a filter, a sort and a column cannot
 * disagree. A blank value matches no comparison, as a catalog field's NULL; a
 * device with no state matches `onedrive.reported equals false` and
 * `onedrive.lastReportedAt isNull`.
 *
 * The folder map and the lists are never read here. Their counts are columns of
 * the state row that Postgres computes when the row is written
 * (`ONEDRIVE_STATE_COUNT_SQL`, `db/schema/onedriveStateBounds.ts`), so a value,
 * a sort and a filter read the same few integers of every device however much
 * JSON it stored. A count is the exact entry count; it is NULL when the
 * heartbeat stored that field as unknown (over its bound): the value is then
 * blank on a device that did report, the same in the column, every sort and
 * every filter.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { DeviceListOneDriveProjection } from '@breeze/shared';
import { devices, onedriveDeviceState } from '../../../db/schema';
import { FilterValueError } from '../../filterEngine';
import { LIST_CANDIDATES } from '../candidates';
import { nameExpr } from '../sort';
import type { DeviceListProjection, DeviceListProjectionFilterField } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const ONEDRIVE_PROJECTION_ALIAS = 'list_proj_onedrive';
/** The alias of the read its folder and list filters share. */
const ONEDRIVE_FILTER_ALIAS = 'list_filter_onedrive';

const argsSchema = z.object({}).strict().default({});

// ---------------------------------------------------------------------------
// One state row's values (`ods`)
// ---------------------------------------------------------------------------

/** The state row of a device, pinned to its organization. Built per call: route tests mock the schema module partially. */
const stateOf = (deviceId: SQL, orgId: SQL): SQL =>
  sql`ods.device_id = ${deviceId} AND ods.org_id IS NOT DISTINCT FROM ${orgId}`;
const listedDeviceState = (): SQL => stateOf(sql`${devices.id}`, sql`${devices.orgId}`);

/** What a read of one state row (`ods`) selects. */
const COLUMNS = {
  signed_in: () => sql`ods.signed_in`,
  files_on_demand_on: () => sql`ods.files_on_demand_on`,
  onedrive_version: () => sql`ods.onedrive_version`,
  kfm_folder_count: () => sql`ods.kfm_folder_count`,
  kfm_redirected_count: () => sql`ods.kfm_redirected_count`,
  mounted_count: () => sql`ods.mounted_library_count`,
  entitled_count: () => sql`ods.entitled_library_count`,
  drift_count: () => sql`ods.drift_entry_count`,
  last_reported_at: () => sql`ods.last_reported_at`,
} satisfies Record<string, () => SQL>;
type Column = keyof typeof COLUMNS;

/** Where a value finds a column: on the state row itself, or in a read under an alias. */
type Source = (column: Column) => SQL;
const onRow: Source = (column) => COLUMNS[column]();
const inRead = (alias: string): Source => (column) => sql.raw(`${alias}.${column}`);

type ValueName = Exclude<keyof DeviceListOneDriveProjection, 'reported'>;

/** Each value of a state row. A count is NULL when its field was stored as unknown; every other value but the version is non-null on a row. */
const VALUES: Readonly<Record<ValueName, (from: Source) => SQL>> = {
  signedIn: (from) => from('signed_in'),
  filesOnDemandOn: (from) => from('files_on_demand_on'),
  oneDriveVersion: (from) => from('onedrive_version'),
  kfmFolders: (from) => from('kfm_folder_count'),
  kfmRedirected: (from) => from('kfm_redirected_count'),
  // At least one folder, and every one redirected (false, not NULL, for none).
  kfmProtected: (from) => sql`(${from('kfm_folder_count')} > 0 AND ${from('kfm_folder_count')} = ${from('kfm_redirected_count')})`,
  mountedCount: (from) => from('mounted_count'),
  entitledCount: (from) => from('entitled_count'),
  driftCount: (from) => from('drift_count'),
  lastReportedAt: (from) => from('last_reported_at'),
};

// ---------------------------------------------------------------------------
// One read per device: the page's lateral, and the read the filters share
// ---------------------------------------------------------------------------

/**
 * The listed device's state row under `alias`. The key is device_id: at most
 * one row, and the left join keeps a device with none. `OFFSET 0` keeps it one
 * read per device: the planner does not pull the subquery up and repeat the row
 * lookup where the statement tests several of its columns.
 */
function stateRead(alias: string): SQL {
  const columns = (Object.keys(COLUMNS) as Column[]).map((name) => sql`${COLUMNS[name]()} AS ${sql.raw(name)}`);
  return sql`LEFT JOIN LATERAL (
    SELECT true AS reported, ${sql.join(columns, sql`, `)}
      FROM ${onedriveDeviceState} ods
     WHERE ${listedDeviceState()}
    OFFSET 0
  ) ${sql.raw(alias)} ON true`;
}

const page = inRead(ONEDRIVE_PROJECTION_ALIAS);
const filterRow = inRead(ONEDRIVE_FILTER_ALIAS);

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

/** One row per candidate: its id and the value, NULL for a device with no state row. */
const sortValue = (name: ValueName): SQL =>
  sql`SELECT c.id, ${VALUES[name](onRow)} AS sort_value
    FROM ${sql.raw(LIST_CANDIDATES)} c LEFT JOIN ${onedriveDeviceState} ods ON ${stateOf(sql`c.id`, sql`c.org_id`)}`;

const KFM_SHARE_KEY = 'onedrive.kfmShare';

/**
 * The place of each candidate by the share of its folders that are redirected,
 * equal shares by the name shown, then by id. The list orders by one value and
 * then by id, so the place carries the name. NULL, last in both directions,
 * without a share: no state row, no folder, or a count stored as unknown.
 */
const kfmSharePlace = (): SQL =>
  sql`SELECT k.id, CASE WHEN k.share IS NOT NULL THEN row_number() OVER (ORDER BY k.share ASC NULLS LAST, k.name ASC NULLS LAST, k.id ASC) END AS sort_value
    FROM (SELECT c.id, ${VALUES.kfmRedirected(onRow)}::double precision / nullif(${VALUES.kfmFolders(onRow)}, 0) AS share, ${nameExpr()} AS name
      FROM ${sql.raw(LIST_CANDIDATES)} c
      LEFT JOIN ${onedriveDeviceState} ods ON ${stateOf(sql`c.id`, sql`c.org_id`)}
      LEFT JOIN ${devices} ON ${devices.id} = c.id) k`;

/** The SQL type of each sort key's value (a typed NULL for network and manual rows in a class union). */
export const ONEDRIVE_SORT_KEY_TYPES: Readonly<Record<string, string>> = Object.freeze(
  { ...Object.fromEntries(Object.entries(SORT_VALUES).map(([key, { type }]) => [key, type])), [KFM_SHARE_KEY]: 'bigint' },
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
function booleanField(name: 'signedIn' | 'filesOnDemandOn'): DeviceListProjectionFilterField {
  return {
    deviceReported: true,
    compile: (operator, value) => {
      const wanted = booleanValue(`onedrive.${name}`, operator, value);
      return exists(wanted ? VALUES[name](onRow) : sql`NOT ${VALUES[name](onRow)}`);
    },
  };
}

/** A condition on the shared read; a device with no state, or with the field stored as unknown, reads NULL there and never matches. */
const onFilterRow = (condition: SQL): SQL => sql`(${condition}) IS TRUE`;

const kfmProtectedField: DeviceListProjectionFilterField = {
  deviceReported: true,
  sharedRead: true,
  compile: (operator, value) => {
    const isProtected = VALUES.kfmProtected(filterRow);
    return onFilterRow(booleanValue('onedrive.kfmProtected', operator, value) ? isProtected : sql`NOT ${isProtected}`);
  },
};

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
    sharedRead: true,
    compile: (operator, value) => {
      const symbol = COUNT_OPERATORS[operator];
      if (!symbol) throw new FilterValueError(`${field} does not take the ${operator} operator`);
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > INT_MAX) {
        throw new FilterValueError(`${field} ${operator} takes a whole number of 0 or more`);
      }
      // A count is never negative: "< 0" holds for no device. ">= 0" holds for every device with a count.
      if (symbol === '<' && value === 0) return sql`FALSE`;
      return onFilterRow(sql`${VALUES[name](filterRow)} ${sql.raw(symbol)} ${value}`);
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
    const at = VALUES.lastReportedAt(onRow);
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
  lateral: () => stateRead(ONEDRIVE_PROJECTION_ALIAS),
  select: {
    reported: sql.raw(`coalesce(${ONEDRIVE_PROJECTION_ALIAS}.reported, false)`),
    signedIn: VALUES.signedIn(page),
    filesOnDemandOn: VALUES.filesOnDemandOn(page),
    oneDriveVersion: VALUES.oneDriveVersion(page),
    kfmFolders: VALUES.kfmFolders(page),
    kfmRedirected: VALUES.kfmRedirected(page),
    kfmProtected: VALUES.kfmProtected(page),
    mountedCount: VALUES.mountedCount(page),
    entitledCount: VALUES.entitledCount(page),
    driftCount: VALUES.driftCount(page),
    lastReportedAt: sql`to_char(${VALUES.lastReportedAt(page)}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  },
  empty: ONEDRIVE_PROJECTION_EMPTY,
  candidateSortKeys: {
    ...Object.fromEntries(Object.entries(SORT_VALUES).map(([key, { value }]) => [key, () => sortValue(value)])),
    [KFM_SHARE_KEY]: kfmSharePlace,
  },
  sortKeyTypes: ONEDRIVE_SORT_KEY_TYPES,
  filterRead: () => stateRead(ONEDRIVE_FILTER_ALIAS),
  filterFields: {
    'onedrive.reported': reportedField,
    'onedrive.signedIn': booleanField('signedIn'),
    'onedrive.filesOnDemandOn': booleanField('filesOnDemandOn'),
    'onedrive.kfmProtected': kfmProtectedField,
    'onedrive.kfmFolders': countField('kfmFolders'),
    'onedrive.kfmRedirected': countField('kfmRedirected'),
    'onedrive.mountedCount': countField('mountedCount'),
    'onedrive.entitledCount': countField('entitledCount'),
    'onedrive.driftCount': countField('driftCount'),
    'onedrive.lastReportedAt': lastReportedAtField,
  },
};
