/**
 * The `fleetFinding` projection of `POST /devices/query` (feature #13852 W6b):
 * each listed device's membership in one fleet finding, for the finding
 * drawer's member list.
 *
 * Args `{ findingId }` (a uuid). `projections.fleetFinding` is
 * `{ member, sourceKind, firstSeenAt, lastSeenAt }`
 * (`DeviceListFleetFindingProjection` in `@breeze/shared`).
 *
 * Membership is the rule `getFleetFinding` (`services/fleetFindings/query.ts`)
 * applies to its members: a `fleet_finding_devices` row of the finding for the
 * device, while the device is still in the finding's organization. The list's
 * own `WHERE` already holds the device to the caller's organizations and
 * sites, so a member outside them is never listed. A finding the caller cannot
 * read (another organization, or one whose members are all outside the
 * caller's sites) and an id that names no finding read the same: no member on
 * any row, no error, and no extra read.
 *
 * - Filter fields: `fleetFinding.member` (equals, notEquals; true or false) and
 *   `fleetFinding.sourceKind` (equals, in). Both test the listed device's entry
 *   in one read of the members (`filterRead`), which a filter makes once
 *   however many conditions test it, in the page and the count statement.
 * - Sort keys: `fleetFinding.lastSeenAt`, `fleetFinding.firstSeenAt`,
 *   `fleetFinding.sourceKind`. A device that is not a member has no value and
 *   sorts last both ways.
 *
 * A filter and a sort value each read the finding's member rows once per
 * statement, as an uncorrelated subquery (an InitPlan): a map from member key
 * to value, which every matching device reads by its own key. Only the page's
 * rows look their member row up by key, in the lateral. So no statement looks a
 * member row up once per matching device.
 *
 * Whether a device is a member comes from what it reports (metrics, event
 * logs, reliability), so both filter fields are device-reported.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { DeviceListFleetFindingProjection, DeviceListFleetFindingProjectionArgs } from '@breeze/shared';
import { devices } from '../../../db/schema';
import { fleetFindingDevices, fleetFindings } from '../../../db/schema/fleetFindings';
import { FilterValueError } from '../../filterEngine';
import { LIST_CANDIDATES } from '../candidates';
import type { DeviceListProjection, DeviceListProjectionFilterField } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const FLEET_FINDING_PROJECTION_ALIAS = 'list_proj_fleet_finding';
/** The alias of the read the filter conditions share. */
const FLEET_FINDING_FILTER_ALIAS = 'list_filter_fleet_finding';

const argsSchema = z.object({ findingId: z.string().uuid() }).strict();

const parsed = (args: unknown): DeviceListFleetFindingProjectionArgs => args as DeviceListFleetFindingProjectionArgs;

/** `fleet_finding_devices.source_kind` is a varchar(40). */
const SOURCE_KIND_MAX = 40;
const SOURCE_KIND_IN_MAX = 20;

/**
 * `FROM ... WHERE ...` of the finding's member rows (`ffd`). A row counts only
 * in the finding's own organization (`ff.org_id = ffd.org_id`); the caller
 * pairs it with a device of that same organization, so a device moved out of
 * the finding's organization is not a member.
 */
function memberRows(args: DeviceListFleetFindingProjectionArgs, extra: SQL = sql``): SQL {
  return sql`FROM ${fleetFindingDevices} ffd
      JOIN ${fleetFindings} ff ON ff.id = ffd.finding_id AND ff.org_id = ffd.org_id
     WHERE ffd.finding_id = ${args.findingId}::uuid${extra}`;
}

type MemberColumn = 'source_kind' | 'first_seen_at' | 'last_seen_at';

/** A device and its organization as one text key, the member map's key. */
const memberKey = (deviceId: SQL, orgId: SQL): SQL => sql`(${deviceId}::text || '/' || ${orgId}::text)`;
const memberRowKey = (): SQL => memberKey(sql`ffd.device_id`, sql`ffd.org_id`);

/**
 * `column` of the member row of one device and organization, as text; NULL when
 * it is not a member. The finding's rows are read once per statement into a map
 * from member key to value: the subquery names no outer column, so Postgres
 * runs it as an InitPlan, also inside a subquery it runs per device.
 */
const memberValue = (args: DeviceListFleetFindingProjectionArgs, column: MemberColumn, deviceId: SQL, orgId: SQL): SQL =>
  sql`((SELECT jsonb_object_agg(${memberRowKey()}, ffd.${sql.raw(column)}) ${memberRows(args)})
              ->> ${memberKey(deviceId, orgId)})`;

// ---------------------------------------------------------------------------
// Filter fields
// ---------------------------------------------------------------------------

/**
 * The listed device's `source_kind` as a member, NULL when it is not one (the
 * column is NOT NULL). `OFFSET 0` keeps it one expression per device: merged
 * into the filter, it would be repeated, map and all, in every condition.
 */
function filterRead(args: DeviceListFleetFindingProjectionArgs): SQL {
  return sql`LEFT JOIN LATERAL (
    SELECT ${memberValue(args, 'source_kind', sql`${devices.id}`, sql`${devices.orgId}`)} AS source_kind
    OFFSET 0
  ) ${sql.raw(FLEET_FINDING_FILTER_ALIAS)} ON true`;
}

const listedSourceKind = sql.raw(`${FLEET_FINDING_FILTER_ALIAS}.source_kind`);

function compileMember(operator: string, value: unknown): SQL {
  if (operator !== 'equals' && operator !== 'notEquals') {
    throw new FilterValueError(`fleetFinding.member does not take the ${operator} operator`);
  }
  if (typeof value !== 'boolean') throw new FilterValueError('fleetFinding.member takes true or false');
  return (operator === 'equals') === value ? sql`(${listedSourceKind} IS NOT NULL)` : sql`(${listedSourceKind} IS NULL)`;
}

function sourceKindText(value: unknown, operator: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > SOURCE_KIND_MAX) {
    throw new FilterValueError(`fleetFinding.sourceKind ${operator} takes a source of 1 to ${SOURCE_KIND_MAX} characters`);
  }
  return value;
}

/** A member whose source is one of `value`; a device that is not a member has no source and never matches. */
function compileSourceKind(operator: string, value: unknown): SQL {
  switch (operator) {
    case 'equals':
      return sql`((${listedSourceKind} = ${sourceKindText(value, operator)}) IS TRUE)`;
    case 'in': {
      if (!Array.isArray(value) || value.length === 0 || value.length > SOURCE_KIND_IN_MAX) {
        throw new FilterValueError(`fleetFinding.sourceKind in takes a list of 1 to ${SOURCE_KIND_IN_MAX} sources`);
      }
      const kinds = value.map((entry) => sql`${sourceKindText(entry, operator)}`);
      return sql`((${listedSourceKind} IN (${sql.join(kinds, sql`, `)})) IS TRUE)`;
    }
    default:
      throw new FilterValueError(`fleetFinding.sourceKind does not take the ${operator} operator`);
  }
}

const memberField: DeviceListProjectionFilterField = { deviceReported: true, sharedRead: true, compile: compileMember };
const sourceKindField: DeviceListProjectionFilterField = { deviceReported: true, sharedRead: true, compile: compileSourceKind };

// ---------------------------------------------------------------------------
// The lateral and the sort values
// ---------------------------------------------------------------------------

const alias = sql.raw(FLEET_FINDING_PROJECTION_ALIAS);

/**
 * At most one row per device: `fleet_finding_devices` is keyed by (finding,
 * device). It joins the page's rows only, so each looks its row up by key.
 */
function lateral(args: DeviceListFleetFindingProjectionArgs): SQL {
  return sql`LEFT JOIN LATERAL (
    SELECT ffd.source_kind, ffd.first_seen_at, ffd.last_seen_at
      ${memberRows(args, sql` AND ffd.device_id = ${devices.id} AND ffd.org_id = ${devices.orgId}`)}
  ) ${alias} ON true`;
}

const SQL_TYPE: Record<MemberColumn, string> = { source_kind: 'text', first_seen_at: 'timestamp', last_seen_at: 'timestamp' };

/**
 * One row per candidate: its id and `column` of its member row, NULL when it
 * is not a member. The value round-trips through its text form unchanged.
 */
function candidateValue(column: MemberColumn): (args: unknown) => SQL {
  const type = sql.raw(SQL_TYPE[column]);
  return (args) => sql`SELECT c.id,
           ${memberValue(parsed(args), column, sql`c.id`, sql`c.org_id`)}::${type} AS sort_value
      FROM ${sql.raw(LIST_CANDIDATES)} c`;
}

const isoText = (column: string): SQL => sql`to_char(${alias}.${sql.raw(column)}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** `projections.fleetFinding` of a row with no member row (a non-member, or a network or manual row). */
export const FLEET_FINDING_PROJECTION_EMPTY: Readonly<DeviceListFleetFindingProjection> = Object.freeze({
  member: false,
  sourceKind: null,
  firstSeenAt: null,
  lastSeenAt: null,
});

export const fleetFindingProjection: DeviceListProjection & { empty: Readonly<DeviceListFleetFindingProjection> } = {
  name: 'fleetFinding',
  argsSchema,
  lateral: (args) => lateral(parsed(args)),
  select: {
    member: sql`(${alias}.source_kind IS NOT NULL)`,
    sourceKind: sql`${alias}.source_kind`,
    firstSeenAt: isoText('first_seen_at'),
    lastSeenAt: isoText('last_seen_at'),
  },
  empty: FLEET_FINDING_PROJECTION_EMPTY,
  candidateSortKeys: {
    'fleetFinding.lastSeenAt': candidateValue('last_seen_at'),
    'fleetFinding.firstSeenAt': candidateValue('first_seen_at'),
    'fleetFinding.sourceKind': candidateValue('source_kind'),
  },
  sortKeyTypes: {
    'fleetFinding.lastSeenAt': SQL_TYPE.last_seen_at,
    'fleetFinding.firstSeenAt': SQL_TYPE.first_seen_at,
    'fleetFinding.sourceKind': SQL_TYPE.source_kind,
  },
  filterRead: (args) => filterRead(parsed(args)),
  filterFields: {
    'fleetFinding.member': memberField,
    'fleetFinding.sourceKind': sourceKindField,
  },
};
