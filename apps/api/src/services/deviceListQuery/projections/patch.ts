/**
 * The `patch` projection of `POST /devices/query` (feature #13852 W6a): each
 * listed device's outstanding patches, for the Patches compliance device list.
 *
 * Args `{ ringId? }`:
 * - absent: every patch the device reports counts;
 * - present: only patches with an approved approval for exactly that update
 *   ring, by the device's own partner, count (container images then count 0,
 *   as the compliance page leaves them out of a ring's view). The ring must be
 *   one the caller can read, checked in the request's first read
 *   (`verifyArgs`); otherwise the request is 404 PATCH_RING_NOT_FOUND.
 *
 * `projections.patch` (`DeviceListPatchProjection` in `@breeze/shared`):
 * `pending` outstanding rows (`device_patches.status = 'pending'`), split into
 * `failed` (the latest install attempt failed, `latestInstallAttemptFailedSql`),
 * `approved` and `awaitingApproval`; `critical` and `important` by effective
 * severity (`effectivePatchSeverityFor`); `os` and `thirdParty` by source;
 * `staleImages` (distinct container `(repository, tag)` with a replica behind);
 * `compliant` (false for an outstanding patch or a stale image, true for a
 * scanned device with neither, null when the device never sent a patch scan, in
 * the ring or not: `patchScanEvidenceSql`); `installable` (a patch
 * install would take the device: `bulkInstallableDeviceSql`, the rule of
 * `POST /patches/install`, which ignores the ring); `lastInstalledAt`,
 * `lastScannedAt` (the last check of a row, or the device's last full scan,
 * which may have left no row; a ring does not narrow the latter) and the later
 * of the two, `lastActivity`.
 *
 * Every value comes from rows correlated to the listed device: its
 * `device_patches` and `device_workloads` rows, pinned to the device and to its
 * organization (`org_id = devices.org_id`), its install attempts, and approvals
 * of its own partner. An approval is read for the
 * partner of the device's organization, never one from the request. The
 * lateral is one aggregate with no GROUP BY, so it yields exactly one row per
 * listed device, also for a device with no patch rows.
 *
 * Filter fields are built from the same row predicates as the lateral
 * (`patchRows.ts`), so a filter and a column cannot disagree, and each is
 * self-contained (it also runs in the count statement, which has no lateral).
 * Each reads no more of a device's rows than decide it.
 *
 * A patch sort does not read the lateral: its value comes from a statement over
 * the matching devices that reads only that key's rows (`patchSort.ts`), so the
 * lateral runs for the page's rows only.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { DeviceListPatchProjection, DeviceListPatchProjectionArgs } from '@breeze/shared';
import { devicePatches, devices, patches, patchPolicies } from '../../../db/schema';
import { FilterValueError } from '../../filterEngine';
import { bulkInstallableDeviceSql } from '../../patchBulkInstall';
import { failedInstallAttemptPatchesSql } from '../../patchInstallAttemptSql';
import { patchScanEvidenceSql } from '../../patchScanEvidence';
import { patchRingNotFound } from '../errors';
import type { DeviceListArgsCheck, DeviceListProjection, DeviceListProjectionFilterField } from './index';
import {
  approved,
  attemptFailed,
  failedPatches,
  fullScanAt,
  listedDevice,
  osSource,
  outstanding,
  patchRows,
  rowBucket,
  rowScope,
  severity,
  staleImageRows,
  thirdPartySource,
  type RowBucket,
} from './patchRows';
import { PATCH_SORT_VALUES } from './patchSort';

/** The alias of the projection's lateral join in the page statement. */
export const PATCH_PROJECTION_ALIAS = 'list_proj_patch';

const argsSchema = z.object({ ringId: z.string().uuid().optional() }).strict().default({});

const parsed = (args: unknown): DeviceListPatchProjectionArgs => args as DeviceListPatchProjectionArgs;

// ---------------------------------------------------------------------------
// The lateral
// ---------------------------------------------------------------------------

const alias = sql.raw(PATCH_PROJECTION_ALIAS);

const staleImageCount = (): SQL =>
  sql`(SELECT count(*)::int FROM (SELECT DISTINCT dw.image_repository, dw.image_tag ${staleImageRows(listedDevice())}) stale)`;

function lateral(args: DeviceListPatchProjectionArgs): SQL {
  const device = listedDevice();
  const count = (predicate: SQL) => sql`count(*) FILTER (WHERE ${predicate})::int`;
  // Only a patch still outstanding on the device can count as failed, so only
  // attempts at those are read. An array, so built once for each of the two
  // attempt sources and not once per attempt: `failedInstallAttemptPatchesSql`
  // needs a test on the attempt, not a side to join from.
  const isOutstandingPatch = (patchId: SQL): SQL =>
    sql`${patchId} = ANY (ARRAY(SELECT dp.patch_id ${patchRows({}, device, false)} AND ${outstanding()}))`;
  // The patches whose latest install attempt on this device failed, in one
  // pass over the device's attempts (the rule the `failed` filter uses,
  // `failedInstallAttemptPatchesSql`), joined to its rows: not one attempt
  // lookup per outstanding row (#14489). MATERIALIZED, so that the pass runs
  // once per device whatever join the planner picks: as a plain join side it
  // was run again for every patch row under a nested loop, which the planner
  // picks when it expects one patch row per device (#15466). The approval is
  // read only for outstanding rows whose attempt did not fail. OFFSET 0 keeps
  // the planner from copying each flag into every expression that reads it.
  const flagged = sql`WITH failed_attempts AS MATERIALIZED ${failedInstallAttemptPatchesSql(device.id, device.orgId, isOutstandingPatch)}
  SELECT dp.patch_id, dp.status, dp.installed_at, dp.last_checked_at,
         ${outstanding()} AS outstanding,
         (CASE WHEN ${outstanding()} THEN ${severity()}::text END) AS severity,
         (CASE WHEN ${outstanding()} THEN ${osSource()} ELSE false END) AS os,
         (CASE WHEN ${outstanding()} THEN ${thirdPartySource()} ELSE false END) AS third_party,
         (${outstanding()} AND failed_attempt.patch_id IS NOT NULL) AS failed
    FROM ${devicePatches} dp
    JOIN ${patches} p ON p.id = dp.patch_id
    LEFT JOIN failed_attempts failed_attempt ON failed_attempt.patch_id = dp.patch_id
   WHERE ${rowScope(args, device)}
  OFFSET 0`;
  const rows = sql`SELECT f.*,
         (CASE WHEN f.outstanding AND NOT f.failed THEN ${approved(args, device, sql`f.patch_id`)} ELSE false END) AS approved
    FROM (${flagged}) f
  OFFSET 0`;
  const staleImages = args.ringId ? sql`0` : staleImageCount();
  return sql`LEFT JOIN LATERAL (
    SELECT c.*,
           (CASE WHEN c.pending > 0 OR c.stale_images > 0 THEN false WHEN c.scanned THEN true END) AS compliant,
           ${bulkInstallableDeviceSql({ ...device, status: sql`${devices.status}::text` })} AS installable,
           greatest(c.last_installed_at, c.last_scanned_at) AS last_activity
      FROM (
        SELECT ${count(sql`r.outstanding`)} AS pending,
               ${count(sql`r.approved`)} AS approved,
               ${count(sql`r.outstanding AND NOT r.failed AND NOT r.approved`)} AS awaiting_approval,
               ${count(sql`r.failed`)} AS failed,
               ${count(sql`r.severity = 'critical'`)} AS critical,
               ${count(sql`r.severity = 'important'`)} AS important,
               ${count(sql`r.os`)} AS os,
               ${count(sql`r.third_party`)} AS third_party,
               max(r.installed_at) FILTER (WHERE r.status = 'installed') AS last_installed_at,
               greatest(max(r.last_checked_at), ${fullScanAt()}) AS last_scanned_at,
               ${staleImages} AS stale_images,
               ${patchScanEvidenceSql()} AS scanned
          FROM (${rows}) r
      ) c
  ) ${alias} ON true`;
}

const isoText = (column: string): SQL => sql`to_char(${alias}.${sql.raw(column)}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// ---------------------------------------------------------------------------
// Filter fields
// ---------------------------------------------------------------------------

const COUNT_OPERATORS: Record<string, string> = {
  equals: '=',
  notEquals: '<>',
  greaterThan: '>',
  greaterThanOrEquals: '>=',
  lessThan: '<',
  lessThanOrEquals: '<=',
};
const INT_MAX = 2 ** 31 - 1;

export function countValue(field: string, operator: string, value: unknown): { symbol: string; n: number } {
  const symbol = COUNT_OPERATORS[operator];
  if (!symbol) throw new FilterValueError(`${field} does not take the ${operator} operator`);
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > INT_MAX) {
    throw new FilterValueError(`${field} ${operator} takes a whole number of 0 or more`);
  }
  return { symbol, n: value };
}

/** The rows a count is over: `counted` for a counted comparison, `any` (the same rows) when the first one decides. */
interface CountedRows {
  counted: SQL;
  any?: SQL;
  countExpr?: SQL;
}

/** `count <op> n` as "any row" / "no row" when it reduces to one, else a counted comparison. */
function compareCount({ counted, any: anyRows = counted, countExpr = sql`count(*)` }: CountedRows, symbol: string, n: number): SQL {
  const any = sql`EXISTS (SELECT 1 ${anyRows})`;
  const none = sql`NOT EXISTS (SELECT 1 ${anyRows})`;
  if ((symbol === '>' && n === 0) || (symbol === '>=' && n === 1) || (symbol === '<>' && n === 0)) return any;
  if ((symbol === '=' && n === 0) || (symbol === '<' && n === 1) || (symbol === '<=' && n === 0)) return none;
  if (symbol === '>=' && n === 0) return sql`TRUE`;
  if (symbol === '<' && n === 0) return sql`FALSE`;
  return sql`(SELECT ${countExpr} ${counted}) ${sql.raw(symbol)} ${n}`;
}

function constantComparison(value: number, symbol: string, n: number): SQL {
  const result = symbol === '=' ? value === n
    : symbol === '<>' ? value !== n
      : symbol === '>' ? value > n
        : symbol === '>=' ? value >= n
          : symbol === '<' ? value < n
            : value <= n;
  return result ? sql`TRUE` : sql`FALSE`;
}

function countField(name: string, rows: (args: DeviceListPatchProjectionArgs) => CountedRows): DeviceListProjectionFilterField {
  const field = `patch.${name}`;
  return {
    deviceReported: true,
    compile: (operator, value, args) => {
      const { symbol, n } = countValue(field, operator, value);
      return compareCount(rows(parsed(args)), symbol, n);
    },
  };
}

function bucketField(name: RowBucket): DeviceListProjectionFilterField {
  return countField(name, (args) => {
    const { rows, catalog } = rowBucket(name);
    return { counted: sql`${patchRows(args, listedDevice(), catalog)} AND ${rows}` };
  });
}

/**
 * `approved` or `awaitingApproval`: outstanding rows by their approval, less
 * the failed ones (a failed patch counts only as failed).
 *
 * The first row whose approval matches and whose attempt did not fail decides
 * "any" and "none", so there the attempt is read per row, at most once more
 * than the failed rows passed on the way. A count reads the device's failed
 * patches once. The CASEs keep the order, approval first: as ANDed conditions
 * the planner may join the approvals last.
 */
function approvalField(name: 'approved' | 'awaitingApproval'): DeviceListProjectionFilterField {
  return countField(name, (args) => {
    const device = listedDevice();
    const matches = name === 'approved' ? approved(args, device) : sql`NOT ${approved(args, device)}`;
    const rows = (notFailed: SQL): SQL =>
      sql`${patchRows(args, device, false)} AND ${outstanding()} AND (CASE WHEN ${matches} THEN ${notFailed} ELSE false END)`;
    return {
      any: rows(sql`NOT ${attemptFailed(device)}`),
      counted: rows(sql`dp.patch_id NOT IN (SELECT failed.patch_id FROM ${failedPatches(args, device, matches)} failed)`),
    };
  });
}

const staleImagesField: DeviceListProjectionFilterField = {
  deviceReported: true,
  compile: (operator, value, args) => {
    const { symbol, n } = countValue('patch.staleImages', operator, value);
    // Under a ring the value is 0 on every row.
    if (parsed(args).ringId) return constantComparison(0, symbol, n);
    return compareCount({
      counted: staleImageRows(listedDevice()), countExpr: sql`count(DISTINCT (dw.image_repository, dw.image_tag))`,
    }, symbol, n);
  },
};

/** An outstanding patch or a stale image: the device needs an update, scanned or not. */
function needsUpdateSql(args: DeviceListPatchProjectionArgs): SQL {
  const device = listedDevice();
  const outstandingRow = sql`EXISTS (SELECT 1 ${patchRows(args, device, false)} AND ${outstanding()})`;
  return args.ringId ? outstandingRow : sql`(${outstandingRow} OR EXISTS (SELECT 1 ${staleImageRows(device)}))`;
}

const compliantField: DeviceListProjectionFilterField = {
  deviceReported: true,
  compile: (operator, value, args) => {
    const needsUpdate = needsUpdateSql(parsed(args));
    switch (operator) {
      // Not measured, as null in the column.
      case 'isNull': return sql`NOT (${patchScanEvidenceSql()} OR ${needsUpdate})`;
      case 'isNotNull': return sql`(${patchScanEvidenceSql()} OR ${needsUpdate})`;
      case 'equals':
      case 'notEquals':
        if (typeof value !== 'boolean') throw new FilterValueError('patch.compliant takes true or false');
        // A device that was not measured is on neither side.
        return (operator === 'equals') === value ? sql`(${patchScanEvidenceSql()} AND NOT ${needsUpdate})` : needsUpdate;
      default: throw new FilterValueError(`patch.compliant does not take the ${operator} operator`);
    }
  },
};

const PATCH_ID = z.string().uuid();

/**
 * The device still needs one patch: `equals` its id. The rule is that of the
 * number of devices the patch list shows (`loadOutstandingDeviceCounts`): an
 * outstanding row. That number does not depend on the update ring, so neither
 * does this field, unlike the counts above.
 */
const missingField: DeviceListProjectionFilterField = {
  deviceReported: true,
  compile: (operator, value) => {
    if (operator !== 'equals') throw new FilterValueError(`patch.missing does not take the ${operator} operator`);
    const patchId = PATCH_ID.safeParse(value);
    if (!patchId.success) throw new FilterValueError('patch.missing takes the id of one patch');
    return sql`EXISTS (SELECT 1 ${patchRows({}, listedDevice(), false)} AND ${outstanding()} AND dp.patch_id = ${patchId.data}::uuid)`;
  },
};

/** Each unit's interval and its largest amount (about 100 years, so the cutoff stays a valid timestamp). */
const INTERVAL_UNITS: Record<string, { interval: string; max: number }> = {
  minutes: { interval: '1 minute', max: 100_000 },
  hours: { interval: '1 hour', max: 100_000 },
  days: { interval: '1 day', max: 36_500 },
  weeks: { interval: '1 week', max: 5_200 },
  months: { interval: '1 month', max: 1_200 },
};
const YEAR_MIN = 1;
const YEAR_MAX = 9_999;

/** `device_patches` timestamps are UTC without a zone; so is every bound here. */
function instant(field: string, operator: string, value: unknown): SQL {
  const time = typeof value === 'string' && value.length <= 64 ? Date.parse(value) : Number.NaN;
  const year = Number.isFinite(time) ? new Date(time).getUTCFullYear() : Number.NaN;
  if (!(year >= YEAR_MIN && year <= YEAR_MAX)) {
    throw new FilterValueError(`${field} ${operator} takes a date between the years 1 and 9999, for example 2026-12-01`);
  }
  return sql`(${new Date(time).toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
}

function cutoff(field: string, operator: string, value: unknown): SQL {
  const { amount, unit } = (value && typeof value === 'object' ? value : {}) as { amount?: unknown; unit?: unknown };
  const spec = typeof unit === 'string' && Object.hasOwn(INTERVAL_UNITS, unit) ? INTERVAL_UNITS[unit] : undefined;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || !spec) {
    throw new FilterValueError(`${field} ${operator} takes an amount and a unit (minutes, hours, days, weeks or months)`);
  }
  if (amount > spec.max) throw new FilterValueError(`${field} ${operator} takes at most ${spec.max} ${unit}`);
  return sql`((now() AT TIME ZONE 'UTC') - ${amount}::double precision * INTERVAL ${sql.raw(`'${spec.interval}'`)})`;
}

type TimeFieldName = 'lastInstalledAt' | 'lastScannedAt' | 'lastActivity';

/** The row's instants a time field takes the latest of, tested by `test`. */
function instantTest(name: TimeFieldName, test: (column: SQL) => SQL): SQL {
  const installed = sql`(dp.status = 'installed' AND ${test(sql`dp.installed_at`)})`;
  const scanned = test(sql`dp.last_checked_at`);
  return name === 'lastInstalledAt' ? installed : name === 'lastScannedAt' ? scanned : sql`(${installed} OR ${scanned})`;
}

/**
 * A condition on the latest of the device's instants, as a test that stops at
 * the first row that decides it: the latest is at or after a bound when any
 * instant is, and before it when there is an instant and none is at or after.
 * A device with no instant matches only `isNull`. The device's own full scan
 * time is one more instant of the two scan fields, tested before its rows.
 */
function timeField(name: TimeFieldName, deviceReported: boolean): DeviceListProjectionFilterField {
  const field = `patch.${name}`;
  return {
    deviceReported,
    compile: (operator, value, args) => {
      const any = (test: (column: SQL) => SQL): SQL => {
        const row = sql`EXISTS (SELECT 1 ${patchRows(parsed(args), listedDevice(), false)} AND ${instantTest(name, test)})`;
        // Never NULL: a caller negates it.
        return name === 'lastInstalledAt' ? row : sql`(coalesce(${test(fullScanAt())}, false) OR ${row})`;
      };
      const present = (): SQL => any((column) => sql`${column} IS NOT NULL`);
      const atOrAfter = (bound: SQL): SQL => any((column) => sql`${column} >= ${bound}`);
      switch (operator) {
        case 'before': return sql`(${present()} AND NOT ${atOrAfter(instant(field, operator, value))})`;
        case 'after': {
          const bound = instant(field, operator, value);
          return any((column) => sql`${column} > ${bound}`);
        }
        case 'withinLast': return atOrAfter(cutoff(field, operator, value));
        case 'notWithinLast': return sql`(${present()} AND NOT ${atOrAfter(cutoff(field, operator, value))})`;
        case 'isNull': return sql`NOT ${present()}`;
        case 'isNotNull': return present();
        default: throw new FilterValueError(`${field} does not take the ${operator} operator`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The ring check (first read)
// ---------------------------------------------------------------------------

/**
 * The ring must be visible to the caller under its row security, be a ring
 * (not a legacy patch policy), and belong to the caller's partner unless the
 * caller is system scope. Unknown, foreign and non-ring ids are the same 404.
 */
function ringCheck(ringId: string): DeviceListArgsCheck {
  return async (tx, auth) => {
    const [ring] = await tx
      .select({ partnerId: patchPolicies.partnerId, kind: patchPolicies.kind })
      .from(patchPolicies)
      .where(sql`${patchPolicies.id} = ${ringId}::uuid`);
    if (!ring || ring.kind !== 'ring' || (auth.scope !== 'system' && ring.partnerId !== auth.partnerId)) {
      throw patchRingNotFound();
    }
  };
}

// ---------------------------------------------------------------------------
// The projection
// ---------------------------------------------------------------------------

/** `projections.patch` of a row with no patch data (a network or manual row, feature #13852 W3a1). */
export const PATCH_PROJECTION_EMPTY: Readonly<DeviceListPatchProjection> = Object.freeze({
  pending: 0,
  approved: 0,
  awaitingApproval: 0,
  failed: 0,
  critical: 0,
  important: 0,
  os: 0,
  thirdParty: 0,
  staleImages: 0,
  compliant: null,
  installable: false,
  lastInstalledAt: null,
  lastScannedAt: null,
  lastActivity: null,
});

const TIME_SORT_KEYS = ['patch.lastActivity', 'patch.lastInstalledAt', 'patch.lastScannedAt'];

/**
 * The SQL type of each sort key's value (a typed NULL for rows of other
 * classes when a statement unions them, feature #13852 W3a1).
 */
export const PATCH_SORT_KEY_TYPES: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(
  Object.keys(PATCH_SORT_VALUES).map((key) => [
    key, key === 'patch.attention' ? 'bigint' : TIME_SORT_KEYS.includes(key) ? 'timestamp' : 'integer',
  ]),
));

const column = (name: string): SQL => sql`${alias}.${sql.raw(name)}`;

export const patchProjection: DeviceListProjection & {
  empty: Readonly<DeviceListPatchProjection>;
  sortKeyTypes: Readonly<Record<string, string>>;
} = {
  name: 'patch',
  argsSchema,
  lateral: (args) => lateral(parsed(args)),
  select: {
    pending: column('pending'),
    approved: column('approved'),
    awaitingApproval: column('awaiting_approval'),
    failed: column('failed'),
    critical: column('critical'),
    important: column('important'),
    os: column('os'),
    thirdParty: column('third_party'),
    staleImages: column('stale_images'),
    compliant: column('compliant'),
    installable: column('installable'),
    lastInstalledAt: isoText('last_installed_at'),
    lastScannedAt: isoText('last_scanned_at'),
    lastActivity: isoText('last_activity'),
  },
  empty: PATCH_PROJECTION_EMPTY,
  candidateSortKeys: Object.fromEntries(
    Object.entries(PATCH_SORT_VALUES).map(([key, values]) => [key, (args: unknown) => values(parsed(args))]),
  ),
  sortKeyTypes: PATCH_SORT_KEY_TYPES,
  filterFields: {
    'patch.pending': bucketField('pending'),
    'patch.approved': approvalField('approved'),
    'patch.awaitingApproval': approvalField('awaitingApproval'),
    'patch.failed': countField('failed', (args) => ({ counted: sql`FROM ${failedPatches(args, listedDevice())} failed` })),
    'patch.critical': bucketField('critical'),
    'patch.important': bucketField('important'),
    'patch.os': bucketField('os'),
    'patch.thirdParty': bucketField('thirdParty'),
    'patch.staleImages': staleImagesField,
    'patch.compliant': compliantField,
    'patch.missing': missingField,
    'patch.lastInstalledAt': timeField('lastInstalledAt', true),
    'patch.lastActivity': timeField('lastActivity', true),
    // `last_checked_at` is stamped by the server when a scan arrives.
    'patch.lastScannedAt': timeField('lastScannedAt', false),
  },
  verifyArgs: (args) => {
    const { ringId } = parsed(args);
    return ringId ? ringCheck(ringId) : undefined;
  },
};
