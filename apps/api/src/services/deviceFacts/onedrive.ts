/**
 * The OneDrive facts: what a device last reported about its OneDrive, read the
 * same way by the `onedrive` projection, every device list's filter and the
 * rules of device groups (`index.ts`).
 *
 * Source: `onedrive_device_state` (`ods`), keyed by `device_id`, so a device
 * has at most one row. Every read is pinned to the listed device and to its
 * organization: a row stamped with another organization (the device moved since
 * its last report) never counts, as if nothing were reported.
 *
 * A fact on a plain column is an `EXISTS` test on the device's own row. The
 * folder and library counts test one read of that row (`onedriveFacts.read`),
 * made once per device however many conditions test it.
 *
 * Three answers stay three:
 * - no state reported: found by `onedrive.reported equals false` and
 *   `onedrive.lastReportedAt isNull`, and by nothing else, "is not" and "is
 *   unknown" included;
 * - a state without the value, because the heartbeat stored that field as
 *   unknown (over its bound): found by "is unknown", and by "is not" on
 *   `kfmProtected`; "is not 3" on a count leaves it out;
 * - the value itself, 0 and false included.
 *
 * The folder map and the lists are never read here. Their counts are columns of
 * the state row that Postgres computes when the row is written
 * (`ONEDRIVE_STATE_COUNT_SQL`, `db/schema/onedriveStateBounds.ts`).
 *
 * This file imports nothing of the filter engine, which imports the facts.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { DEVICE_FACTS, type DeviceListOneDriveProjection } from '@breeze/shared';
import { devices, onedriveDeviceState } from '../../db/schema';
import { countValue, FilterValueError } from '../filterSqlBase';
import { namesRealDay } from './calendarDate';
import type { DeviceFactCompiler, DeviceFactFamilyApi } from './types';

/** The alias of the projection's lateral join in the page statement. */
export const ONEDRIVE_PROJECTION_ALIAS = 'list_proj_onedrive';
/** The alias of the read that the folder and library filters share. */
const ONEDRIVE_FILTER_ALIAS = 'list_filter_onedrive';

// ---------------------------------------------------------------------------
// One state row's values (`ods`)
// ---------------------------------------------------------------------------

/** The state row of a device, pinned to its organization. Built per call: route tests mock the schema module partially. */
export const stateOf = (deviceId: SQL, orgId: SQL): SQL =>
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
export const onRow: Source = (column) => COLUMNS[column]();
const inRead = (alias: string): Source => (column) => sql.raw(`${alias}.${column}`);

export type OnedriveValueName = Exclude<keyof DeviceListOneDriveProjection, 'reported'>;

/** Each value of a state row. A count is NULL when its field was stored as unknown; every other value but the version is non-null on a row. */
export const ONEDRIVE_VALUES: Readonly<Record<OnedriveValueName, (from: Source) => SQL>> = {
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

/**
 * How a device's values are read: the projection's join and `select`. A writer
 * of the state row reads them on both sides of its write (`changes.ts`), so what
 * it announces is what the list shows.
 */
export const onedriveValuesRead = {
  name: 'onedrive',
  argsSchema: z.object({}).strict().default({}),
  lateral: (): SQL => stateRead(ONEDRIVE_PROJECTION_ALIAS),
  // Built on use: the filter engine loads this file, also in tests that mock drizzle's `sql`.
  get select() {
    return {
      reported: sql.raw(`coalesce(${ONEDRIVE_PROJECTION_ALIAS}.reported, false)`),
      signedIn: ONEDRIVE_VALUES.signedIn(page),
      filesOnDemandOn: ONEDRIVE_VALUES.filesOnDemandOn(page),
      oneDriveVersion: ONEDRIVE_VALUES.oneDriveVersion(page),
      kfmFolders: ONEDRIVE_VALUES.kfmFolders(page),
      kfmRedirected: ONEDRIVE_VALUES.kfmRedirected(page),
      kfmProtected: ONEDRIVE_VALUES.kfmProtected(page),
      mountedCount: ONEDRIVE_VALUES.mountedCount(page),
      entitledCount: ONEDRIVE_VALUES.entitledCount(page),
      driftCount: ONEDRIVE_VALUES.driftCount(page),
      lastReportedAt: sql`to_char(${ONEDRIVE_VALUES.lastReportedAt(page)}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    };
  },
};

const filterRow = inRead(ONEDRIVE_FILTER_ALIAS);
let filterRead: SQL | undefined;

// ---------------------------------------------------------------------------
// The facts
// ---------------------------------------------------------------------------

/** The listed device has a state row for which `test` holds. */
const exists = (test?: SQL): SQL =>
  sql`EXISTS (SELECT 1 FROM ${onedriveDeviceState} ods WHERE ${listedDeviceState()}${test ? sql` AND ${test}` : sql``})`;

function booleanValue(field: string, operator: string, value: unknown): boolean {
  if (operator !== 'equals' && operator !== 'notEquals') throw new FilterValueError(`${field} does not take the ${operator} operator`);
  if (typeof value !== 'boolean') throw new FilterValueError(`${field} takes true or false`);
  return operator === 'equals' ? value : !value;
}

const reportedField: DeviceFactCompiler = {
  compile: (operator, value) => (booleanValue('onedrive.reported', operator, value) ? exists() : sql`NOT ${exists()}`),
};

/** A boolean of the row: `equals v` and `notEquals !v` match rows whose value is v. */
function booleanField(name: 'signedIn' | 'filesOnDemandOn'): DeviceFactCompiler {
  return {
    compile: (operator, value) => {
      const wanted = booleanValue(`onedrive.${name}`, operator, value);
      return exists(wanted ? ONEDRIVE_VALUES[name](onRow) : sql`NOT ${ONEDRIVE_VALUES[name](onRow)}`);
    },
  };
}

/** A condition on the shared read. A device with no state reads NULL in all of it. */
const onFilterRow = (condition: SQL): SQL => sql`(${condition}) IS TRUE`;
/** The same for a condition that a missing value satisfies: only a device that reported a state matches it. */
const onReportedRow = (condition: SQL): SQL => onFilterRow(sql`${sql.raw(`${ONEDRIVE_FILTER_ALIAS}.reported`)} AND ${condition}`);

/** "Is unknown" (a state was reported, without this value) and "is known"; undefined for every other operator. */
function knownCondition(name: OnedriveValueName, operator: string): SQL | undefined {
  if (operator === 'isNull') return onReportedRow(sql`${ONEDRIVE_VALUES[name](filterRow)} IS NULL`);
  if (operator === 'isNotNull') return onFilterRow(sql`${ONEDRIVE_VALUES[name](filterRow)} IS NOT NULL`);
  return undefined;
}

/** "Is" needs the value; "is not" also holds for a state that was reported without it. */
const kfmProtectedField: DeviceFactCompiler = {
  sharedRead: true,
  compile: (operator, value) => {
    const known = knownCondition('kfmProtected', operator);
    if (known) return known;
    const isProtected = ONEDRIVE_VALUES.kfmProtected(filterRow);
    const wanted = booleanValue('onedrive.kfmProtected', operator, value);
    if (operator === 'notEquals') return onReportedRow(wanted ? sql`${isProtected} IS NOT FALSE` : sql`${isProtected} IS NOT TRUE`);
    return onFilterRow(wanted ? isProtected : sql`NOT ${isProtected}`);
  },
};

function countField(name: 'kfmFolders' | 'kfmRedirected' | 'mountedCount' | 'entitledCount' | 'driftCount'): DeviceFactCompiler {
  return {
    sharedRead: true,
    compile: (operator, value) => {
      const known = knownCondition(name, operator);
      if (known) return known;
      const { symbol, n } = countValue(`onedrive.${name}`, operator, value);
      // A count is never negative: "< 0" holds for no device. ">= 0" holds for every device with a count.
      if (symbol === '<' && n === 0) return sql`FALSE`;
      return onFilterRow(sql`${ONEDRIVE_VALUES[name](filterRow)} ${sql.raw(symbol)} ${n}`);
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
  if (!(year >= 1 && year <= 9_999) || !namesRealDay(value as string, time)) {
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

const lastReportedAtField: DeviceFactCompiler = {
  // Stamped by the server, but only when the agent sends a state: whether there
  // is a time at all (isNull, isNotNull) and how recent it is are the device's choice.
  compile: (operator, value) => {
    const at = ONEDRIVE_VALUES.lastReportedAt(onRow);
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

export const onedriveFacts: DeviceFactFamilyApi = {
  compilers: {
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
  // One object, built on first use: whoever joins it, by this family or by the projection, joins the same one.
  read: () => (filterRead ??= stateRead(ONEDRIVE_FILTER_ALIAS)),
};

/** The names of the facts in `onedriveValuesRead`, as a writer of the state reads them. */
export const ONEDRIVE_FACT_NAMES: readonly string[] = DEVICE_FACTS.onedrive.fields.map(({ key }) => key.slice('onedrive.'.length));

/**
 * What a report announces of the facts it changed. Every report changes its
 * own time, so that one is announced only with a first report: a group's rule
 * on it compares it with now, which the time sweep works out.
 */
export function announcedOnedriveFacts(changed: readonly string[]): string[] {
  return changed.includes('onedrive.reported') ? [...changed] : changed.filter((key) => key !== 'onedrive.lastReportedAt');
}
