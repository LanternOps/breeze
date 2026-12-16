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
 * runs for the page's rows only. A filter on a plain column is an `EXISTS` test
 * on the listed device's own row. The filters on the folder map and the lists
 * test one read of that row (`filterRead`), which a filter makes once per device
 * however many of its conditions test it. All of them are built from the same
 * value expressions as the lateral, so a filter, a sort and a column cannot
 * disagree. A blank value (no state reported) matches no comparison, as a
 * catalog field's NULL; it matches `onedrive.reported equals false` and
 * `onedrive.lastReportedAt isNull`.
 *
 * The folder map's size is the device's choice, so every read of it is bounded
 * (`KFM_ENTRIES_READ`, `KFM_MAP_BYTES`). The lists are only measured, never
 * walked: a list's length is stored with it.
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

/** A jsonb list's length; 0 for anything that is not a list (the agent's report always sends lists). */
const listLength = (column: string): SQL =>
  sql`(CASE WHEN jsonb_typeof(ods.${sql.raw(column)}) = 'array' THEN jsonb_array_length(ods.${sql.raw(column)}) ELSE 0 END)`;

/**
 * The most folders read of a device's Known Folder Move map, in the map's stored
 * order. The agent reports three (`KFM_FOLDERS`).
 */
export const KFM_ENTRIES_READ = 64;
/**
 * The largest map expanded, as stored (`pg_column_size`, which does not read the
 * value). `jsonb_each` builds every entry before a LIMIT can cut it, so the
 * limit alone would not bound the work. Of a larger map only `KFM_FOLDERS` are
 * read, each by its key. 64 folders with names and states of ordinary length
 * take under 2 KB.
 */
const KFM_MAP_BYTES = 4096;
/** The folders Breeze manages, which are the ones its agent reports. */
const KFM_FOLDERS = ['Desktop', 'Documents', 'Pictures'] as const;

/**
 * The folder map (`kfm_folder_states`: folder → state) as rows `e(key, value)`,
 * bounded as above; none when it is not an object (the agent's report always
 * sends one).
 */
const kfmEntries = (): SQL => {
  const map = sql.raw('ods.kfm_folder_states');
  const managed = sql.raw(KFM_FOLDERS.map((folder) => `'${folder}', ods.kfm_folder_states -> '${folder}'`).join(', '));
  return sql`(SELECT * FROM jsonb_each(CASE WHEN pg_column_size(${map}) > ${sql.raw(String(KFM_MAP_BYTES))} THEN jsonb_strip_nulls(jsonb_build_object(${managed}))
      WHEN jsonb_typeof(${map}) = 'object' THEN ${map} ELSE '{}'::jsonb END) LIMIT ${sql.raw(String(KFM_ENTRIES_READ))}) e`;
};

/** What a read of one state row (`ods`) selects. `kfm` is [folders, redirected folders], from one expansion of the map. */
const COLUMNS = {
  signed_in: () => sql`ods.signed_in`,
  files_on_demand_on: () => sql`ods.files_on_demand_on`,
  onedrive_version: () => sql`ods.onedrive_version`,
  kfm: () => sql`(SELECT ARRAY[count(*), count(*) FILTER (WHERE e.value = '"redirected"'::jsonb)]::int[] FROM ${kfmEntries()})`,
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

/** Each value of a state row; every one is non-null on a row. */
const VALUES: Readonly<Record<ValueName, (from: Source) => SQL>> = {
  signedIn: (from) => from('signed_in'),
  filesOnDemandOn: (from) => from('files_on_demand_on'),
  oneDriveVersion: (from) => from('onedrive_version'),
  kfmFolders: (from) => sql`(${from('kfm')})[1]`,
  kfmRedirected: (from) => sql`(${from('kfm')})[2]`,
  // At least one folder, and every one redirected (false, never NULL, for none).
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

/**
 * One row per candidate: its id and the value, NULL for a device with no state
 * row (a count of a missing row's lists would otherwise read as 0).
 */
const sortValue = (name: ValueName): SQL =>
  sql`SELECT c.id, (CASE WHEN ods.device_id IS NULL THEN NULL ELSE ${VALUES[name](onRow)} END) AS sort_value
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

/** A condition on the shared read; a device with no state reads NULL there and never matches. */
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
      // A count is never negative: "< 0" holds for no device. ">= 0" still needs a reported state.
      if (symbol === '<' && value === 0) return sql`FALSE`;
      if (symbol === '>=' && value === 0) return sql.raw(`${ONEDRIVE_FILTER_ALIAS}.reported IS TRUE`);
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
