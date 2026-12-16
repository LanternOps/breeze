/**
 * The `oemUpdate` projection of `POST /devices/query` (feature #13852 W6b): each
 * listed device's vendor updates (Dell, Surface, HP, Lenovo), for the Patches
 * page's Vendor updates list.
 *
 * `projections.oemUpdate` (`DeviceListOemUpdateProjection` in `@breeze/shared`)
 * holds what `GET /oem-updates/fleet` returns for a device: the display state,
 * the lane, the last outcome, the last run and success, a reboot owed, the
 * "schedule not handed back" flag, and whether the policy side is still to be
 * computed. The state, the lane and the trust rule for the policy side are the
 * endpoint's own SQL (`services/oemUpdates/fleetStateSql.ts`), so the two cannot
 * disagree.
 *
 * Args: none from the request. Parsing them reads the clock and the vendor
 * update gates once, so the lateral, every filter leaf and the sort value of
 * one request evaluate the state at the same instant, as the endpoint does.
 *
 * What it reads, all correlated on a `devices` row the list already chose
 * (scope, site allowlist, exclusions, filter, search):
 * - `device_oem_update_status`, unique per device, and
 * - `device_oem_policy_side`, keyed by device, joined only when it can be
 *   trusted at the evaluation time under this process's gates (with the
 *   vendor updates flag off, never),
 * each pinned to the device and its organization (`org_id = devices.org_id`),
 * under the caller's row security. Both are LEFT JOINed: a device with neither
 * row reads as not managed. Nothing is written: a device whose policy side is
 * not computed yet reads as not managed with `pendingRefresh: true`, where the
 * endpoint would compute it first.
 *
 * A sort value is one pass: a join of the matching devices (`list_candidates`)
 * to the two rows. A filter reads the two rows once per device it tests
 * (`filterRead`), however many conditions test their values. The lateral runs
 * for the page's rows only.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  OEM_DISPLAY_STATES,
  OEM_LANES,
  type DeviceListOemUpdateProjection,
} from '@breeze/shared';
import { deviceOemPolicySide, deviceOemUpdateStatus, devices } from '../../../db/schema';
import { FilterValueError } from '../../filterEngine';
import {
  oemFleetEvaluation,
  oemFleetLaneSql,
  oemFleetPendingSql,
  oemFleetStateSql,
  oemPolicySideJoinCondition,
  type OemFleetEvaluation,
} from '../../oemUpdates/fleetStateSql';
import { OEM_RELEASE_GAVE_UP } from '../../oemUpdates/releaseReasons';
import { LIST_CANDIDATES } from '../candidates';
import type { DeviceListProjection, DeviceListProjectionFilterField } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const OEM_UPDATE_PROJECTION_ALIAS = 'list_proj_oem_update';
/** The alias of the read the filter conditions share. */
const OEM_UPDATE_FILTER_ALIAS = 'list_filter_oem_update';

/** The parsed args: the request's evaluation time and gates, read once per request. */
interface OemUpdateArgs {
  evaluation: OemFleetEvaluation;
}

const argsSchema = z.object({}).strict().default({}).transform((): OemUpdateArgs => ({ evaluation: oemFleetEvaluation() }));

const parsed = (args: unknown): OemUpdateArgs => args as OemUpdateArgs;

// ---------------------------------------------------------------------------
// The rows: a device's status and trusted policy side
// ---------------------------------------------------------------------------

interface OemDevice {
  id: SQL;
  orgId: SQL;
}

/** The status row of `device`, pinned to its organization. */
const statusJoin = (device: OemDevice): SQL =>
  sql`LEFT JOIN ${deviceOemUpdateStatus} ON ${deviceOemUpdateStatus.deviceId} = ${device.id} AND ${deviceOemUpdateStatus.orgId} = ${device.orgId}`;

/** The policy side of `device`, only when trusted at the evaluation time, pinned to its organization. */
const policySideJoin = (evaluation: OemFleetEvaluation, device: OemDevice): SQL =>
  sql`LEFT JOIN ${deviceOemPolicySide} ON ${oemPolicySideJoinCondition(evaluation, device.id)} AND ${deviceOemPolicySide.orgId} = ${device.orgId}`;

const bothJoins = (evaluation: OemFleetEvaluation, device: OemDevice): SQL =>
  sql`${statusJoin(device)} ${policySideJoin(evaluation, device)}`;

const flag = (on: boolean): SQL => sql.raw(on ? 'true' : 'false');

// ---------------------------------------------------------------------------
// The lateral
// ---------------------------------------------------------------------------

const alias = sql.raw(OEM_UPDATE_PROJECTION_ALIAS);
const listedDevice = (): OemDevice => ({ id: sql`${devices.id}`, orgId: sql`${devices.orgId}` });

function lateral({ evaluation }: OemUpdateArgs): SQL {
  return sql`LEFT JOIN LATERAL (
    SELECT ${oemFleetStateSql(evaluation)} AS state,
           ${oemFleetLaneSql()} AS lane,
           ${deviceOemUpdateStatus.lastOutcome} AS last_outcome,
           ${deviceOemUpdateStatus.lastAttemptAt} AS last_attempt_at,
           ${deviceOemUpdateStatus.lastSuccessAt} AS last_success_at,
           ${deviceOemUpdateStatus.rebootPendingSince} AS reboot_pending_since,
           COALESCE(${deviceOemUpdateStatus.reason} = ${OEM_RELEASE_GAVE_UP}, false) AS schedule_not_handed_back,
           (${flag(evaluation.flagOn)} AND ${oemFleetPendingSql()}) AS pending_refresh
      FROM (SELECT 1) list_oem_one
      ${bothJoins(evaluation, listedDevice())}
  ) ${alias} ON true`;
}

const column = (name: string): SQL => sql`${alias}.${sql.raw(name)}`;
/** A `timestamptz` as ISO 8601 in UTC, whatever the session's zone. */
const isoText = (name: string): SQL => sql`to_char(${column(name)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// ---------------------------------------------------------------------------
// Sort values (one join over the matching devices)
// ---------------------------------------------------------------------------

const candidate: OemDevice = { id: sql.raw('c.id'), orgId: sql.raw('c.org_id') };
const candidates = sql.raw(`${LIST_CANDIDATES} c`);

/** A state's position in the order the fleet tab lists them (1 = up to date). */
const stateRank = (evaluation: OemFleetEvaluation): SQL =>
  sql`array_position(ARRAY[${sql.join(OEM_DISPLAY_STATES.map((state) => sql`${state}`), sql`, `)}]::text[], ${oemFleetStateSql(evaluation)})`;

const SORT_VALUES: Readonly<Record<string, (args: OemUpdateArgs) => SQL>> = Object.freeze({
  'oemUpdate.state': ({ evaluation }) =>
    sql`SELECT c.id, ${stateRank(evaluation)} AS sort_value FROM ${candidates} ${bothJoins(evaluation, candidate)}`,
  'oemUpdate.lane': ({ evaluation }) =>
    sql`SELECT c.id, ${oemFleetLaneSql()}::text AS sort_value FROM ${candidates} ${bothJoins(evaluation, candidate)}`,
  'oemUpdate.lastAttemptAt': () =>
    sql`SELECT c.id, ${deviceOemUpdateStatus.lastAttemptAt} AS sort_value FROM ${candidates} ${statusJoin(candidate)}`,
  'oemUpdate.lastSuccessAt': () =>
    sql`SELECT c.id, ${deviceOemUpdateStatus.lastSuccessAt} AS sort_value FROM ${candidates} ${statusJoin(candidate)}`,
});

// ---------------------------------------------------------------------------
// Filter fields
// ---------------------------------------------------------------------------

/**
 * The listed device's values the filter fields test, from the same two rows as
 * the lateral: one row per device, also for a device with neither. `OFFSET 0`
 * keeps it one read: the planner neither repeats an expression that several
 * conditions test nor computes one that none does, so conditions on the dates
 * alone leave the policy side unread.
 */
function filterRead({ evaluation }: OemUpdateArgs): SQL {
  return sql`LEFT JOIN LATERAL (
    SELECT ${oemFleetStateSql(evaluation)} AS state,
           ${oemFleetLaneSql()} AS lane,
           ${deviceOemUpdateStatus.lastAttemptAt} AS last_attempt_at,
           ${deviceOemUpdateStatus.lastSuccessAt} AS last_success_at
      FROM (SELECT 1) list_oem_one
      ${bothJoins(evaluation, listedDevice())}
    OFFSET 0
  ) ${sql.raw(OEM_UPDATE_FILTER_ALIAS)} ON true`;
}

const filterColumn = (name: 'state' | 'lane' | 'last_attempt_at' | 'last_success_at'): SQL => sql.raw(`${OEM_UPDATE_FILTER_ALIAS}.${name}`);

function choices(field: string, operator: string, value: unknown, allowed: readonly string[]): string[] {
  const values = Array.isArray(value) ? value : [];
  if (values.length === 0 || values.length > allowed.length || !values.every((v) => typeof v === 'string' && allowed.includes(v))) {
    throw new FilterValueError(`${field} ${operator} takes a list of: ${allowed.join(', ')}`);
  }
  return values as string[];
}

function choice(field: string, operator: string, value: unknown, allowed: readonly string[]): string {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new FilterValueError(`${field} ${operator} takes one of: ${allowed.join(', ')}`);
  }
  return value;
}

/** A comparison with a blank is no match, never NULL. */
const isTrue = (condition: SQL): SQL => sql`((${condition}) IS TRUE)`;

const list = (values: readonly string[]): SQL => sql.join(values.map((v) => sql`${v}`), sql`, `);

/** A field whose value is one of `allowed` (null only where `nullable`), compared as the catalog does: `notEquals` and `notIn` leave out a blank. */
function enumField(
  field: string,
  allowed: readonly string[],
  actual: SQL,
  nullable: boolean,
): DeviceListProjectionFilterField {
  return {
    deviceReported: true,
    sharedRead: true,
    compile: (operator, input) => {
      switch (operator) {
        case 'equals': return isTrue(sql`${actual} = ${choice(field, operator, input, allowed)}`);
        case 'notEquals': return isTrue(sql`${actual} <> ${choice(field, operator, input, allowed)}`);
        case 'in': return isTrue(sql`${actual} IN (${list(choices(field, operator, input, allowed))})`);
        case 'notIn': return isTrue(sql`${actual} NOT IN (${list(choices(field, operator, input, allowed))})`);
        case 'isNull':
        case 'isNotNull':
          if (!nullable) throw new FilterValueError(`${field} does not take the ${operator} operator`);
          return operator === 'isNull' ? sql`(${actual} IS NULL)` : sql`(${actual} IS NOT NULL)`;
        default: throw new FilterValueError(`${field} does not take the ${operator} operator`);
      }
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

function instant(field: string, operator: string, value: unknown): SQL {
  const time = typeof value === 'string' && value.length <= 64 ? Date.parse(value) : Number.NaN;
  const year = Number.isFinite(time) ? new Date(time).getUTCFullYear() : Number.NaN;
  if (!(year >= 1 && year <= 9_999)) {
    throw new FilterValueError(`${field} ${operator} takes a date between the years 1 and 9999, for example 2026-12-01`);
  }
  return sql`${new Date(time).toISOString()}::timestamptz`;
}

/** `value` before the request's evaluation time, the same instant the state is evaluated at. */
function cutoff(field: string, operator: string, value: unknown, now: Date): SQL {
  const { amount, unit } = (value && typeof value === 'object' ? value : {}) as { amount?: unknown; unit?: unknown };
  const spec = typeof unit === 'string' && Object.hasOwn(INTERVAL_UNITS, unit) ? INTERVAL_UNITS[unit] : undefined;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || !spec) {
    throw new FilterValueError(`${field} ${operator} takes an amount and a unit (minutes, hours, days, weeks or months)`);
  }
  if (amount > spec.max) throw new FilterValueError(`${field} ${operator} takes at most ${spec.max} ${unit}`);
  return sql`(${now.toISOString()}::timestamptz - ${amount}::double precision * INTERVAL ${sql.raw(`'${spec.interval}'`)})`;
}

/** A `timestamptz` of the status row; a device without one is blank. */
function timeField(field: string, value: SQL, deviceReported: boolean): DeviceListProjectionFilterField {
  return {
    deviceReported,
    sharedRead: true,
    compile: (operator, input, args) => {
      const { now } = parsed(args).evaluation;
      switch (operator) {
        case 'before': return isTrue(sql`${value} < ${instant(field, operator, input)}`);
        case 'after': return isTrue(sql`${value} > ${instant(field, operator, input)}`);
        case 'withinLast': return isTrue(sql`${value} >= ${cutoff(field, operator, input, now)}`);
        case 'notWithinLast': return isTrue(sql`${value} < ${cutoff(field, operator, input, now)}`);
        case 'isNull': return sql`(${value} IS NULL)`;
        case 'isNotNull': return sql`(${value} IS NOT NULL)`;
        default: throw new FilterValueError(`${field} does not take the ${operator} operator`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The projection
// ---------------------------------------------------------------------------

/**
 * `projections.oemUpdate` of a row with no vendor update data: what the
 * lateral yields for an agent device with neither row and the flag off, and
 * what every network and manual row carries (feature #13852 W3a1).
 */
export const OEM_UPDATE_PROJECTION_EMPTY: Readonly<DeviceListOemUpdateProjection> = Object.freeze({
  state: 'not_managed',
  lane: null,
  lastOutcome: null,
  lastAttemptAt: null,
  lastSuccessAt: null,
  rebootPendingSince: null,
  scheduleNotHandedBack: false,
  pendingRefresh: false,
});

export const oemUpdateProjection: DeviceListProjection & {
  empty: Readonly<DeviceListOemUpdateProjection>;
  sortKeyTypes: Readonly<Record<string, string>>;
} = {
  name: 'oemUpdate',
  argsSchema,
  lateral: (args) => lateral(parsed(args)),
  select: {
    state: column('state'),
    lane: column('lane'),
    lastOutcome: column('last_outcome'),
    lastAttemptAt: isoText('last_attempt_at'),
    lastSuccessAt: isoText('last_success_at'),
    rebootPendingSince: isoText('reboot_pending_since'),
    scheduleNotHandedBack: column('schedule_not_handed_back'),
    pendingRefresh: column('pending_refresh'),
  },
  empty: OEM_UPDATE_PROJECTION_EMPTY,
  candidateSortKeys: Object.fromEntries(
    Object.entries(SORT_VALUES).map(([key, values]) => [key, (args: unknown) => values(parsed(args))]),
  ),
  sortKeyTypes: Object.freeze({
    'oemUpdate.state': 'integer',
    'oemUpdate.lane': 'text',
    'oemUpdate.lastAttemptAt': 'timestamptz',
    'oemUpdate.lastSuccessAt': 'timestamptz',
  }),
  filterRead: (args) => filterRead(parsed(args)),
  filterFields: {
    // The state and the lane come from what the agent reports (run outcomes, the hardware's vendor).
    'oemUpdate.state': enumField('oemUpdate.state', OEM_DISPLAY_STATES, filterColumn('state'), false),
    'oemUpdate.lane': enumField('oemUpdate.lane', OEM_LANES, filterColumn('lane'), true),
    // Stamped by the server when it sends a run.
    'oemUpdate.lastAttemptAt': timeField('oemUpdate.lastAttemptAt', filterColumn('last_attempt_at'), false),
    // Set when a run's result reports success.
    'oemUpdate.lastSuccessAt': timeField('oemUpdate.lastSuccessAt', filterColumn('last_success_at'), true),
  },
};
