/**
 * The `managementPosture` projection of `POST /devices/query` (feature #13852
 * W6b, plan item 5): one product of one posture category on each listed
 * device, for the Fleet posture report's drill-down
 * (`GET /devices/management-posture/devices`, `services/managementPostureReport.ts`).
 *
 * Args `{ category, product?, status? }`, strict. `product` is compared exactly
 * and `status` absent matches any status, as the drill-down compares them.
 * `product` absent matches any product of the category: the report's lists of
 * devices never scanned or with an old scan ask about the scan, not a product.
 *
 * - `projections.managementPosture = { detected, status, version, scannedAt }`.
 *   The detection shown is the drill-down's: among the category's entries
 *   named `product` (with `status`, when given), active before installed
 *   before any other status; among equals, the first the scan lists.
 * - Sort keys `managementPosture.status` (that order), `.version` (natural
 *   order) and `.scannedAt`; blanks last in both directions.
 * - Filter fields `managementPosture.detected` (equals, notEquals; true or
 *   false) and `managementPosture.scannedAt` (before, after, withinLast,
 *   notWithinLast, isNull, isNotNull).
 *
 * Every value is read from the outer `devices` row's own `management_posture`
 * column: no other table, so nothing beyond the row the list's scope already
 * chose. Every value comes from the device's agent (its scan, including
 * `collectedAt`), so both filter fields are device-reported.
 *
 * The lateral holds only expressions on the outer row (no FROM), which
 * Postgres flattens into the scan of `devices`: a sort on these keys is one
 * pass over the matching devices with no per-row subquery or join. A filter
 * reads a device's scan from storage once and takes both values from it
 * (`filterRead`), however many conditions test them.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type {
  DeviceListManagementPostureCategory,
  DeviceListManagementPostureProjection,
  DeviceListManagementPostureProjectionArgs,
} from '@breeze/shared';
import { devices } from '../../../db/schema';
import { FilterValueError } from '../../filterEngine';
import { MANAGEMENT_POSTURE_CATEGORIES, type ManagementPostureCategory } from '../../../routes/agents/schemas';
import { natural } from '../sort';
import type { DeviceListProjection, DeviceListProjectionFilterField } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const MANAGEMENT_POSTURE_PROJECTION_ALIAS = 'list_proj_management_posture';
/** The alias of the read the filter conditions share. */
const MANAGEMENT_POSTURE_FILTER_ALIAS = 'list_filter_management_posture';

// The shared category type and the agent ingest schema's list name the same keys.
type SameKeys<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sharedCategoriesMatchIngest: SameKeys<DeviceListManagementPostureCategory, ManagementPostureCategory> = true;
void sharedCategoriesMatchIngest;

/** The drill-down's own bounds (`routes/devices/posture.ts`, devicesQuerySchema). */
const argsSchema = z
  .object({
    category: z.enum(MANAGEMENT_POSTURE_CATEGORIES),
    product: z.string().min(1).max(255).optional(),
    status: z.enum(['active', 'installed', 'unknown']).optional(),
  })
  .strict();

const parsed = (args: unknown): DeviceListManagementPostureProjectionArgs =>
  args as DeviceListManagementPostureProjectionArgs;

/**
 * The status order of the detection shown and of the status sort. The
 * drill-down's `CASE` ranks these three the same way; it ranks any other
 * status with `unknown`, where the sort here puts it after.
 */
export const MANAGEMENT_POSTURE_STATUS_RANK: Readonly<Record<string, number>> = Object.freeze({
  active: 0,
  installed: 1,
  unknown: 2,
});
/** Any other status sorts after these. */
const OTHER_STATUS_RANK = 3;

/** The outer device's scan. */
const listedPosture = sql`${devices.managementPosture}`;

/** The category's entries in `posture`; none when never scanned or the category is absent. */
function categoryEntries(category: string, posture: SQL): SQL {
  // ::text: a bare parameter is ambiguous between the (jsonb, text) and (jsonb, int) `->`.
  return sql`coalesce(${posture}->'categories'->${category}::text, '[]'::jsonb)`;
}

/**
 * The detection shown, as one jsonb entry or NULL: a scalar expression on the
 * outer row. With a status, the first entry of that product and status; else
 * the first active entry, then the first installed one, then the first of the
 * product at all (which can only be another status by then).
 */
export function postureEntrySql(args: DeviceListManagementPostureProjectionArgs, posture: SQL = listedPosture): SQL {
  const entries = categoryEntries(args.category, posture);
  // Strict: no unwrapping, so a nested array or an array-valued name never
  // matches; silent: a category that is not an array, or an entry without a
  // name or status, matches nothing instead of raising an error.
  const first = (path: string, vars: SQL): SQL =>
    sql`jsonb_path_query_first(${entries}, ${`strict ${path}`}::jsonpath, ${vars}, true)`;
  if (args.product === undefined) {
    if (args.status !== undefined) {
      return first('$[*] ? (@.status == $s)', sql`jsonb_build_object('s', ${args.status}::text)`);
    }
    const none = sql`'{}'::jsonb`;
    return sql`coalesce(
    ${first('$[*] ? (@.status == "active")', none)},
    ${first('$[*] ? (@.status == "installed")', none)},
    ${first('$[*]', none)})`;
  }
  if (args.status !== undefined) {
    return first('$[*] ? (@.name == $p && @.status == $s)', sql`jsonb_build_object('p', ${args.product}::text, 's', ${args.status}::text)`);
  }
  const vars = sql`jsonb_build_object('p', ${args.product}::text)`;
  return sql`coalesce(
    ${first('$[*] ? (@.name == $p && @.status == "active")', vars)},
    ${first('$[*] ? (@.name == $p && @.status == "installed")', vars)},
    ${first('$[*] ? (@.name == $p)', vars)})`;
}

/**
 * `collectedAt` as ingest writes it: an ISO 8601 date-time with a zone. The
 * pattern also keeps out the inputs Postgres accepts that are no instant of a
 * scan (`infinity`, `now`, `epoch`, BC dates).
 */
const ISO_DATE_TIME = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\\.[0-9]+)?)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)$';

/**
 * When the device's scan was collected, or NULL when never scanned or not such
 * a date-time (never an error). The Fleet posture report counts its devices
 * never scanned and with an old scan on this value too, so a count and the list
 * it opens hold the same devices.
 */
export function scannedAtSql(posture: SQL = listedPosture): SQL {
  const text = sql`(${posture}->>'collectedAt')`;
  return sql`(CASE WHEN ${text} ~ ${ISO_DATE_TIME}::text AND pg_input_is_valid(${text}, 'timestamptz') THEN ${text}::timestamptz END)`;
}

function statusRankSql(entry: SQL): SQL {
  const arms = Object.entries(MANAGEMENT_POSTURE_STATUS_RANK).map(([status, rank]) => sql`WHEN ${status} THEN ${rank}::int`);
  return sql`(CASE WHEN ${entry} IS NULL THEN NULL::int
    ELSE (CASE ${entry}->>'status' ${sql.join(arms, sql` `)} ELSE ${OTHER_STATUS_RANK}::int END) END)`;
}

const alias = sql.raw(MANAGEMENT_POSTURE_PROJECTION_ALIAS);

function lateral(args: DeviceListManagementPostureProjectionArgs): SQL {
  return sql`LEFT JOIN LATERAL (
    SELECT ${postureEntrySql(args)} AS entry, ${scannedAtSql()} AS scanned_at
  ) ${alias} ON true`;
}

// ---------------------------------------------------------------------------
// Filter fields
// ---------------------------------------------------------------------------

/**
 * The listed device's two values, as the lateral computes them. The inner
 * SELECT names the stored scan once: `||` with an empty object yields it in
 * memory, where every other expression reads it. (It turns a scan that is not
 * an object into an array, which has no keys either.) `OFFSET 0` keeps both
 * levels: the planner neither repeats an expression that several conditions
 * test nor computes one that none does.
 */
function filterRead(args: DeviceListManagementPostureProjectionArgs): SQL {
  const posture = sql.raw('stored.posture');
  return sql`LEFT JOIN LATERAL (
    SELECT ${postureEntrySql(args, posture)} AS entry, ${scannedAtSql(posture)} AS scanned_at
      FROM (SELECT ${listedPosture} || '{}'::jsonb AS posture OFFSET 0) stored
    OFFSET 0
  ) ${sql.raw(MANAGEMENT_POSTURE_FILTER_ALIAS)} ON true`;
}

const filterColumn = (name: 'entry' | 'scanned_at'): SQL => sql.raw(`${MANAGEMENT_POSTURE_FILTER_ALIAS}.${name}`);

function compileDetected(operator: string, value: unknown): SQL {
  if (operator !== 'equals' && operator !== 'notEquals') {
    throw new FilterValueError(`managementPosture.detected does not take the ${operator} operator`);
  }
  if (typeof value !== 'boolean') throw new FilterValueError('managementPosture.detected takes true or false');
  const detected = (operator === 'equals') === value;
  return detected ? sql`(${filterColumn('entry')} IS NOT NULL)` : sql`(${filterColumn('entry')} IS NULL)`;
}

const INTERVAL_UNITS: Readonly<Record<string, { interval: string; max: number }>> = Object.freeze({
  minutes: { interval: '1 minute', max: 100_000 },
  hours: { interval: '1 hour', max: 100_000 },
  days: { interval: '1 day', max: 36_500 },
  weeks: { interval: '1 week', max: 5_200 },
  months: { interval: '1 month', max: 1_200 },
});

const SCANNED_AT = 'managementPosture.scannedAt';

/** A date (UTC midnight) or a date-time with its zone; never a local time of the API server. */
const ISO_VALUE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/;

function instant(operator: string, value: unknown): SQL {
  const time = typeof value === 'string' && ISO_VALUE.test(value) ? Date.parse(value) : Number.NaN;
  const year = Number.isFinite(time) ? new Date(time).getUTCFullYear() : Number.NaN;
  if (!(year >= 1 && year <= 9_999)) {
    throw new FilterValueError(`${SCANNED_AT} ${operator} takes a date, or a date and time with its zone, between the years 1 and 9999, for example 2026-12-01`);
  }
  return sql`${new Date(time).toISOString()}::timestamptz`;
}

function cutoff(operator: string, value: unknown): SQL {
  const { amount, unit } = (value && typeof value === 'object' ? value : {}) as { amount?: unknown; unit?: unknown };
  const spec = typeof unit === 'string' && Object.hasOwn(INTERVAL_UNITS, unit) ? INTERVAL_UNITS[unit] : undefined;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || !spec) {
    throw new FilterValueError(`${SCANNED_AT} ${operator} takes an amount and a unit (minutes, hours, days, weeks or months)`);
  }
  if (amount > spec.max) throw new FilterValueError(`${SCANNED_AT} ${operator} takes at most ${spec.max} ${unit}`);
  return sql`(now() - ${amount}::double precision * INTERVAL ${sql.raw(`'${spec.interval}'`)})`;
}

/** A device never scanned (no valid `collectedAt`) matches only `isNull`. */
function compileScannedAt(operator: string, value: unknown): SQL {
  const at = filterColumn('scanned_at');
  switch (operator) {
    case 'before': return sql`(${at} < ${instant(operator, value)})`;
    case 'after': return sql`(${at} > ${instant(operator, value)})`;
    case 'withinLast': return sql`(${at} >= ${cutoff(operator, value)})`;
    case 'notWithinLast': return sql`(${at} < ${cutoff(operator, value)})`;
    case 'isNull': return sql`(${at} IS NULL)`;
    case 'isNotNull': return sql`(${at} IS NOT NULL)`;
    default: throw new FilterValueError(`${SCANNED_AT} does not take the ${operator} operator`);
  }
}

const filterFields: Record<string, DeviceListProjectionFilterField> = {
  'managementPosture.detected': {
    deviceReported: true,
    sharedRead: true,
    compile: compileDetected,
  },
  'managementPosture.scannedAt': {
    deviceReported: true,
    sharedRead: true,
    compile: compileScannedAt,
  },
};

const EMPTY: Readonly<DeviceListManagementPostureProjection> = Object.freeze({
  detected: false,
  status: null,
  version: null,
  scannedAt: null,
});

const entry = sql`${alias}.entry`;

export const managementPostureProjection: DeviceListProjection = {
  name: 'managementPosture',
  argsSchema,
  lateral: (args) => lateral(parsed(args)),
  select: {
    detected: sql`(${entry} IS NOT NULL)`,
    status: sql`(${entry}->>'status')`,
    version: sql`(${entry}->>'version')`,
    scannedAt: sql`to_char(${alias}.scanned_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  },
  empty: EMPTY,
  sortKeys: {
    'managementPosture.status': statusRankSql(entry),
    'managementPosture.version': natural(sql`nullif(btrim(${entry}->>'version'), '')`),
    'managementPosture.scannedAt': sql`${alias}.scanned_at`,
  },
  sortKeyTypes: {
    'managementPosture.status': 'int',
    'managementPosture.version': 'text',
    'managementPosture.scannedAt': 'timestamptz',
  },
  filterRead: (args) => filterRead(parsed(args)),
  filterFields,
};
