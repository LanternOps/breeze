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
 * `compliant` (nothing outstanding, no stale image); `lastInstalledAt`,
 * `lastScannedAt` and the later of the two, `lastActivity`.
 *
 * Every value comes from rows correlated to the listed device: its
 * `device_patches` and `device_workloads` rows, pinned to the device and to its
 * organization (`org_id = devices.org_id`), its install attempts, and approvals
 * of its own partner. An approval is read for the
 * partner of the device's organization, never one from the request. The
 * lateral is one aggregate with no GROUP BY, so it yields exactly one row per
 * listed device, also for a device with no patch rows.
 *
 * Filter fields are built from the same row predicates as the lateral, so a
 * filter and a column cannot disagree, and each is self-contained (it also
 * runs in the count statement, which has no lateral).
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { DeviceListPatchProjection, DeviceListPatchProjectionArgs } from '@breeze/shared';
import {
  devicePatches,
  devices,
  deviceWorkloads,
  organizations,
  OUTSTANDING_DEVICE_PATCH_STATUSES,
  patchApprovals,
  patches,
  patchPolicies,
} from '../../../db/schema';
import { FilterValueError } from '../../filterEngine';
import { latestInstallAttemptFailedSql } from '../../patchInstallAttemptSql';
import { effectivePatchSeverityFor } from '../../patchSeverityOverlay';
import { patchRingNotFound } from '../errors';
import type { DeviceListArgsCheck, DeviceListProjection, DeviceListProjectionFilterField } from './index';

/** The alias of the projection's lateral join in the page statement. */
export const PATCH_PROJECTION_ALIAS = 'list_proj_patch';

const argsSchema = z.object({ ringId: z.string().uuid().optional() }).strict().default({});

const parsed = (args: unknown): DeviceListPatchProjectionArgs => args as DeviceListPatchProjectionArgs;

// ---------------------------------------------------------------------------
// Row predicates over `device_patches dp JOIN patches p`, shared by the
// lateral and the filter fields.
// ---------------------------------------------------------------------------

/** The partner of the listed device's organization. */
const devicePartner = (): SQL => sql`(SELECT o.partner_id FROM ${organizations} o WHERE o.id = ${devices.orgId})`;

/**
 * A row's organization is the listed device's. Written as `IS NOT DISTINCT
 * FROM` (the same test: both columns are NOT NULL) so it stays a filter on the
 * rows the `device_id` index finds: as `=`, the planner ANDs in the
 * `(org_id, status)` index, which reads the index entries of the device's whole
 * organization once per listed device.
 */
const orgPin = (column: SQL): SQL => sql`${column} IS NOT DISTINCT FROM ${devices.orgId}`;

/** The device's own rows (and, with a ring, only patches that ring approves exactly). */
function rowScope(args: DeviceListPatchProjectionArgs): SQL {
  const ring = args.ringId
    ? sql` AND EXISTS (SELECT 1 FROM ${patchApprovals} pa
         WHERE pa.partner_id = ${devicePartner()} AND pa.patch_id = dp.patch_id
           AND pa.status = 'approved' AND pa.ring_id = ${args.ringId}::uuid)`
    : sql``;
  return sql`dp.device_id = ${devices.id} AND ${orgPin(sql`dp.org_id`)}${ring}`;
}

// Built per call, not at import: route tests mock the schema module partially (as `sort.ts`).
const outstanding = (): SQL =>
  sql`dp.status IN (${sql.raw(OUTSTANDING_DEVICE_PATCH_STATUSES.map((status) => `'${status}'`).join(', '))})`;

/** The latest install attempt at this row's (device, patch) failed. */
const attemptFailed = (): SQL => latestInstallAttemptFailedSql(sql`dp.device_id`, sql`dp.patch_id`, sql`${devices.orgId}`);

/**
 * Approved for install by the device's partner: any approved approval of the
 * patch, or with a ring, one for that ring or a partner-wide one (the
 * compliance page's rule).
 */
function approved(args: DeviceListPatchProjectionArgs, patchId: SQL = sql`dp.patch_id`): SQL {
  const ring = args.ringId ? sql` AND (pa.ring_id = ${args.ringId}::uuid OR pa.ring_id IS NULL)` : sql``;
  return sql`EXISTS (SELECT 1 FROM ${patchApprovals} pa
    WHERE pa.partner_id = ${devicePartner()} AND pa.patch_id = ${patchId} AND pa.status = 'approved'${ring})`;
}

const severity = (): SQL => effectivePatchSeverityFor(sql`p.source`, sql`p.severity`, sql`dp.reported_severity`);
const osSource = (): SQL => sql`p.source IN ('microsoft', 'apple', 'linux')`;
const thirdPartySource = (): SQL => sql`p.source IN ('third_party', 'custom')`;

type Bucket = 'pending' | 'approved' | 'awaitingApproval' | 'failed' | 'critical' | 'important' | 'os' | 'thirdParty';

/** One count's row predicate; `outstanding` is part of each. */
function bucket(name: Bucket, args: DeviceListPatchProjectionArgs): SQL {
  switch (name) {
    case 'pending': return outstanding();
    case 'failed': return sql`${outstanding()} AND ${attemptFailed()}`;
    case 'approved': return sql`${outstanding()} AND NOT ${attemptFailed()} AND ${approved(args)}`;
    case 'awaitingApproval': return sql`${outstanding()} AND NOT ${attemptFailed()} AND NOT ${approved(args)}`;
    case 'critical': return sql`${outstanding()} AND ${severity()} = 'critical'`;
    case 'important': return sql`${outstanding()} AND ${severity()} = 'important'`;
    case 'os': return sql`${outstanding()} AND ${osSource()}`;
    case 'thirdParty': return sql`${outstanding()} AND ${thirdPartySource()}`;
  }
}

const patchRows = (args: DeviceListPatchProjectionArgs): SQL =>
  sql`FROM ${devicePatches} dp JOIN ${patches} p ON p.id = dp.patch_id WHERE ${rowScope(args)}`;

/** The device's container images with a replica behind upstream (`containerImageComplianceTerms`' stale rule). */
const staleImageRows = (): SQL => sql`FROM ${deviceWorkloads} dw
  WHERE dw.device_id = ${devices.id} AND ${orgPin(sql`dw.org_id`)}
    AND dw.kind = 'container' AND dw.image_repository IS NOT NULL AND dw.image_tag IS NOT NULL
    AND dw.upstream_status = 'behind'`;
const staleImageCount = (): SQL =>
  sql`(SELECT count(*)::int FROM (SELECT DISTINCT dw.image_repository, dw.image_tag ${staleImageRows()}) stale)`;

/** Latest install of an installed row, and latest scan of any row, in the device's scope. */
const lastInstalledExpr = (args: DeviceListPatchProjectionArgs): SQL =>
  sql`(SELECT max(dp.installed_at) ${patchRows(args)} AND dp.status = 'installed')`;
const lastScannedExpr = (args: DeviceListPatchProjectionArgs): SQL =>
  sql`(SELECT max(dp.last_checked_at) ${patchRows(args)})`;

// ---------------------------------------------------------------------------
// The lateral
// ---------------------------------------------------------------------------

const alias = sql.raw(PATCH_PROJECTION_ALIAS);

/** `patch.attention` packing: critical, then pending, then non-compliant first, all descending. */
const ATTENTION_CRITICAL_MAX = 999_999;
const ATTENTION_PENDING_MAX = 999_999_999;

function lateral(args: DeviceListPatchProjectionArgs): SQL {
  const count = (predicate: SQL) => sql`count(*) FILTER (WHERE ${predicate})::int`;
  // Per row, each flag once: the attempt is read for outstanding rows only,
  // and the approval only for outstanding rows whose attempt did not fail.
  const flagged = sql`SELECT dp.patch_id, dp.status, dp.installed_at, dp.last_checked_at,
         ${outstanding()} AS outstanding,
         (CASE WHEN ${outstanding()} THEN ${severity()}::text END) AS severity,
         (CASE WHEN ${outstanding()} THEN ${osSource()} ELSE false END) AS os,
         (CASE WHEN ${outstanding()} THEN ${thirdPartySource()} ELSE false END) AS third_party,
         (CASE WHEN ${outstanding()} THEN ${attemptFailed()} ELSE false END) AS failed
    ${patchRows(args)}`;
  const rows = sql`SELECT f.*,
         (CASE WHEN f.outstanding AND NOT f.failed THEN ${approved(args, sql`f.patch_id`)} ELSE false END) AS approved
    FROM (${flagged}) f`;
  const staleImages = args.ringId ? sql`0` : staleImageCount();
  return sql`LEFT JOIN LATERAL (
    SELECT c.*,
           (c.pending = 0 AND c.stale_images = 0) AS compliant,
           greatest(c.last_installed_at, c.last_scanned_at) AS last_activity,
           (least(c.critical, ${sql.raw(String(ATTENTION_CRITICAL_MAX))})::bigint * ${sql.raw(String(2 * (ATTENTION_PENDING_MAX + 1)))}
             + least(c.pending, ${sql.raw(String(ATTENTION_PENDING_MAX))})::bigint * 2
             + (CASE WHEN c.pending = 0 AND c.stale_images = 0 THEN 0 ELSE 1 END)) AS attention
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
               max(r.last_checked_at) AS last_scanned_at,
               ${staleImages} AS stale_images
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

function countValue(field: string, operator: string, value: unknown): { symbol: string; n: number } {
  const symbol = COUNT_OPERATORS[operator];
  if (!symbol) throw new FilterValueError(`${field} does not take the ${operator} operator`);
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > INT_MAX) {
    throw new FilterValueError(`${field} ${operator} takes a whole number of 0 or more`);
  }
  return { symbol, n: value };
}

/** `count <op> n` as "any row" / "no row" when it reduces to one, else a counted comparison. */
function compareCount(rows: SQL, symbol: string, n: number, countExpr: SQL = sql`count(*)`): SQL {
  const any = sql`EXISTS (SELECT 1 ${rows})`;
  const none = sql`NOT EXISTS (SELECT 1 ${rows})`;
  if ((symbol === '>' && n === 0) || (symbol === '>=' && n === 1) || (symbol === '<>' && n === 0)) return any;
  if ((symbol === '=' && n === 0) || (symbol === '<' && n === 1) || (symbol === '<=' && n === 0)) return none;
  if (symbol === '>=' && n === 0) return sql`TRUE`;
  if (symbol === '<' && n === 0) return sql`FALSE`;
  return sql`(SELECT ${countExpr} ${rows}) ${sql.raw(symbol)} ${n}`;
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

function bucketField(name: Bucket): DeviceListProjectionFilterField {
  const field = `patch.${name}`;
  return {
    deviceReported: true,
    compile: (operator, value, args) => {
      const { symbol, n } = countValue(field, operator, value);
      const a = parsed(args);
      return compareCount(sql`${patchRows(a)} AND ${bucket(name, a)}`, symbol, n);
    },
  };
}

const staleImagesField: DeviceListProjectionFilterField = {
  deviceReported: true,
  compile: (operator, value, args) => {
    const { symbol, n } = countValue('patch.staleImages', operator, value);
    // Under a ring the value is 0 on every row.
    if (parsed(args).ringId) return constantComparison(0, symbol, n);
    return compareCount(staleImageRows(), symbol, n, sql`count(DISTINCT (dw.image_repository, dw.image_tag))`);
  },
};

function compliantSql(args: DeviceListPatchProjectionArgs): SQL {
  const noOutstanding = sql`NOT EXISTS (SELECT 1 ${patchRows(args)} AND ${outstanding()})`;
  return args.ringId ? noOutstanding : sql`(${noOutstanding} AND NOT EXISTS (SELECT 1 ${staleImageRows()}))`;
}

const compliantField: DeviceListProjectionFilterField = {
  deviceReported: true,
  compile: (operator, value, args) => {
    if (operator !== 'equals' && operator !== 'notEquals') {
      throw new FilterValueError(`patch.compliant does not take the ${operator} operator`);
    }
    if (typeof value !== 'boolean') throw new FilterValueError('patch.compliant takes true or false');
    const compliant = compliantSql(parsed(args));
    return (operator === 'equals') === value ? compliant : sql`NOT ${compliant}`;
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

function timeField(name: 'lastInstalledAt' | 'lastScannedAt' | 'lastActivity', deviceReported: boolean): DeviceListProjectionFilterField {
  const field = `patch.${name}`;
  return {
    deviceReported,
    compile: (operator, value, args) => {
      const a = parsed(args);
      const expr = name === 'lastInstalledAt' ? lastInstalledExpr(a)
        : name === 'lastScannedAt' ? lastScannedExpr(a)
          : sql`greatest(${lastInstalledExpr(a)}, ${lastScannedExpr(a)})`;
      switch (operator) {
        case 'before': return sql`${expr} < ${instant(field, operator, value)}`;
        case 'after': return sql`${expr} > ${instant(field, operator, value)}`;
        case 'withinLast': return sql`${expr} >= ${cutoff(field, operator, value)}`;
        case 'notWithinLast': return sql`${expr} < ${cutoff(field, operator, value)}`;
        case 'isNull': return sql`${expr} IS NULL`;
        case 'isNotNull': return sql`${expr} IS NOT NULL`;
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
  compliant: true,
  lastInstalledAt: null,
  lastScannedAt: null,
  lastActivity: null,
});

const COUNT_SORT_COLUMNS = {
  'patch.pending': 'pending',
  'patch.critical': 'critical',
  'patch.failed': 'failed',
  'patch.approved': 'approved',
  'patch.awaitingApproval': 'awaiting_approval',
  'patch.os': 'os',
  'patch.thirdParty': 'third_party',
  'patch.staleImages': 'stale_images',
} as const;
const TIME_SORT_COLUMNS = {
  'patch.lastActivity': 'last_activity',
  'patch.lastInstalledAt': 'last_installed_at',
  'patch.lastScannedAt': 'last_scanned_at',
} as const;

/**
 * The SQL type of each sort key's value (a typed NULL for rows of other
 * classes when a statement unions them, feature #13852 W3a1).
 */
export const PATCH_SORT_KEY_TYPES: Readonly<Record<string, string>> = Object.freeze({
  'patch.attention': 'bigint',
  ...Object.fromEntries(Object.keys(COUNT_SORT_COLUMNS).map((key) => [key, 'integer'])),
  ...Object.fromEntries(Object.keys(TIME_SORT_COLUMNS).map((key) => [key, 'timestamp'])),
});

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
    lastInstalledAt: isoText('last_installed_at'),
    lastScannedAt: isoText('last_scanned_at'),
    lastActivity: isoText('last_activity'),
  },
  empty: PATCH_PROJECTION_EMPTY,
  sortKeys: {
    // critical desc, pending desc, non-compliant first: one bigint. Each count
    // is clamped to its bound (999,999 critical, 999,999,999 pending), so counts
    // above a bound compare equal on that part and the next part decides.
    'patch.attention': column('attention'),
    ...Object.fromEntries(Object.entries(COUNT_SORT_COLUMNS).map(([key, name]) => [key, column(name)])),
    ...Object.fromEntries(Object.entries(TIME_SORT_COLUMNS).map(([key, name]) => [key, column(name)])),
  },
  sortKeyTypes: PATCH_SORT_KEY_TYPES,
  filterFields: {
    'patch.pending': bucketField('pending'),
    'patch.approved': bucketField('approved'),
    'patch.awaitingApproval': bucketField('awaitingApproval'),
    'patch.failed': bucketField('failed'),
    'patch.critical': bucketField('critical'),
    'patch.important': bucketField('important'),
    'patch.os': bucketField('os'),
    'patch.thirdParty': bucketField('thirdParty'),
    'patch.staleImages': staleImagesField,
    'patch.compliant': compliantField,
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
