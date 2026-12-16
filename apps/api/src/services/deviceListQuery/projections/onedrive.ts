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
 * what it reports and whether it sends a state at all. Without a state row
 * every field but `reported` is null. The signed-in accounts are never read.
 *
 * Read permission: the list route requires `devices:read` in organization,
 * partner or system scope, as `GET /onedrive/state` (the OneDrive page's
 * endpoint) does, so the projection adds no read the caller could not make
 * there.
 *
 * Sort keys are read without the projection's lateral: one join of the
 * matching devices (`list_candidates`) to their state rows, and the lateral
 * runs for the page's rows only. A filter on a plain column is an `EXISTS` test
 * on the listed device's own row. The filters on the folder map and the lists
 * test one read of that row (`filterRead`), which a filter makes once per device
 * however many of its conditions test it. All of them are built from the same
 * value expressions as the lateral, so a filter, a sort and a column cannot
 * disagree. A blank value matches no comparison, as a catalog field's NULL; a
 * device with no state matches `onedrive.reported equals false` and
 * `onedrive.lastReportedAt isNull`.
 *
 * The folder map's and the lists' sizes are the device's choice. Whether one is
 * read at all is decided from its stored size (`KFM_MAP_BYTES`, `LIST_BYTES`):
 * over it, the value is blank on a device that did report, the same in the
 * column, every sort and every filter. Under it, one expression reads it once:
 * at most `KFM_ENTRIES_READ` folders of the map, and the length of a list, which
 * is never walked.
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

/**
 * The most folders read of a device's Known Folder Move map, in the map's stored
 * order. The agent reports three (Desktop, Documents, Pictures).
 */
export const KFM_ENTRIES_READ = 64;
/**
 * The largest folder map and list read, as stored. Any access to a jsonb value
 * reads and decompresses all of it, so the size is tested first.
 *
 * - Three folders take about 80 bytes, 64 of ordinary length under 2 KB.
 * - A policy maps at most 100 libraries. 100 drift entries with ordinary names
 *   and full library ids (a tenant, three ids and a URL) take about 13 KB; a
 *   mounted or entitled library takes less.
 *
 * The stored size also bounds the decompressed one: Postgres's default
 * compression stores no value in less than about 1/90 of its size.
 */
export const KFM_MAP_BYTES = 4096;
export const LIST_BYTES = 32768;

/**
 * `value`, which reads the jsonb `column`, where the column is stored in at most
 * `bytes`; NULL over that, without reading it. `pg_column_size` takes the size
 * from the row, and CASE does not evaluate `value` unless the test holds.
 * `value` names the column once, so it is read once.
 */
const withinSize = (column: string, bytes: number, value: (column: SQL) => SQL): SQL => {
  const name = sql.raw(`ods.${column}`);
  return sql`(CASE WHEN pg_column_size(${name}) <= ${sql.raw(String(bytes))} THEN ${value(name)} END)`;
};

/** A jsonb list's length; 0 for anything that is not a list (the agent's report always sends lists), NULL over the size limit. */
const listLength = (column: string): SQL => withinSize(column, LIST_BYTES, (list) =>
  // Strict and silent: no size, instead of an error or 1, for what is not a list.
  sql`coalesce(jsonb_path_query_first(${list}, 'strict $.size()', '{}', true)::int, 0)`);

/**
 * [folders, redirected folders] of the folder map (`kfm_folder_states`: folder →
 * state), over its first `KFM_ENTRIES_READ` entries; [0, 0] when it is not an
 * object (the agent's report always sends one), NULL over the size limit.
 */
const folderCounts = (): SQL => withinSize('kfm_folder_states', KFM_MAP_BYTES, (map) =>
  sql`(SELECT ARRAY[count(*), count(*) FILTER (WHERE e.state = '"redirected"'::jsonb)]::int[]
      FROM (SELECT * FROM jsonb_path_query(${map}, 'strict $.*', '{}', true) LIMIT ${sql.raw(String(KFM_ENTRIES_READ))}) e(state))`);

/** What a read of one state row (`ods`) selects. */
const COLUMNS = {
  signed_in: () => sql`ods.signed_in`,
  files_on_demand_on: () => sql`ods.files_on_demand_on`,
  onedrive_version: () => sql`ods.onedrive_version`,
  kfm: folderCounts,
  mounted_count: () => listLength('mounted_libraries'),
  entitled_count: () => listLength('entitled_libraries'),
  drift_count: () => listLength('drift_entries'),
  last_reported_at: () => sql`ods.last_reported_at`,
} satisfies Record<string, () => SQL>;
type Column = keyof typeof COLUMNS;

/** Where a value finds a column: on the state row itself, or in a read under an alias. */
type Source = (column: Column) => SQL;
const onRow: Source = (column) => COLUMNS[column]();
const inRead = (alias: string): Source => (column) => sql.raw(`${alias}.${column}`);

type ValueName = Exclude<keyof DeviceListOneDriveProjection, 'reported'>;

/** Each value of a state row. One read from the folder map or a list is NULL over its size limit; every other is non-null on a row. */
const VALUES: Readonly<Record<ValueName, (from: Source) => SQL>> = {
  signedIn: (from) => from('signed_in'),
  filesOnDemandOn: (from) => from('files_on_demand_on'),
  oneDriveVersion: (from) => from('onedrive_version'),
  kfmFolders: (from) => sql`(${from('kfm')})[1]`,
  kfmRedirected: (from) => sql`(${from('kfm')})[2]`,
  // At least one folder, and every one redirected (false, not NULL, for none).
  kfmProtected: (from) => sql`((${from('kfm')})[1] > 0 AND (${from('kfm')})[1] = (${from('kfm')})[2])`,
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
 * read: the planner neither repeats a column's expression where the statement
 * uses it twice nor computes one it does not use.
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
function booleanField(name: 'signedIn' | 'filesOnDemandOn'): DeviceListProjectionFilterField {
  return {
    deviceReported: true,
    compile: (operator, value) => {
      const wanted = booleanValue(`onedrive.${name}`, operator, value);
      return exists(wanted ? VALUES[name](onRow) : sql`NOT ${VALUES[name](onRow)}`);
    },
  };
}

/** A condition on the shared read; a device with no state, or with the value over its size limit, reads NULL there and never matches. */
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
  candidateSortKeys: Object.fromEntries(Object.entries(SORT_VALUES).map(([key, { value }]) => [key, () => sortValue(value)])),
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
