import { laterSeriesSql } from './backupSeedBlock';
import { laterCheckpointSql, laterSeriesOwners, unpromotedPartSql } from './backupSeedProtection';
// apps/api/src/services/backupHealthReadModel.ts
/**
 * The unified backup read model.
 *
 * One question, asked once: "what is the backup state of every device this
 * caller can see?" — over first-party backup_jobs AND third-party
 * backup_provider_devices. Every surface that used to answer it from
 * backup_jobs alone (the /backup overview, the device tab, the portal, the
 * posture report, the org narrative) reads it from here instead, so a customer
 * protected by Cove stops reading as "unprotected" in one place and
 * "protected" in another.
 *
 * Two contracts this file exists to keep:
 *
 *  1. EVERY active Breeze device in scope is a row. A device with no backup_jobs
 *     row is `status: 'no_backups'`, not an absence. The unprotected population
 *     is the whole point of the view and must never fall out of a join.
 *  2. SITE is enforced here. Postgres RLS defends org and partner; it cannot see
 *     the site axis. Breeze rows are filtered by devices.site_id; unlinked
 *     provider rows have no site at all and are therefore returned only to a
 *     caller with no site restriction.
 *
 * Everything runs on the ambient request transaction via the RLS-aware `db`
 * proxy. Nothing here opens a system context.
 */

import { intentionalSeedStop } from './backupSeedOutcome';
import { and, eq, gt, ilike, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';

import {
  BACKUP_CRITICAL_AFTER_HOURS,
  deriveBackupHealth,
  isLargeBackupOutdated,
  saasWorkloadLabel,
  type BackupHealth,
  type BackupHealthOrder,
  type BackupHealthRow,
  type BackupHealthSummary,
  type ExternalBackupStatus,
  type LargeBackupState,
} from '@breeze/shared';

import { db } from '../db';
import {
  backupJobs,
  backupProviderConnections,
  backupProviderCustomers,
  backupProviderDeviceHistory,
  backupProviderDevices,
  devices,
  organizations,
  RESTORABLE_BACKUP_JOB_STATUSES,
} from '../db/schema';
import { escapeLike } from '../utils/sql';
import { latestBackupRunWindowOrder } from './backupJobOrdering';
import {
  cursorFromRow,
  decodeBackupHealthCursor,
  encodeBackupHealthCursor,
  type BackupHealthCursor,
  type DerivedStatusFilter,
} from './backupHealthCursor';
import { pageOfOrderedRows, type OrderedBackupHealthCursor } from './backupHealthOrder';
import {
  BACKUP_HISTORY_DAYS,
  buildHistoryWindow,
  fillHistoryWindow,
  foldBackupHealthSummary,
  derivedRowFilter,
  foldJobsIntoDays,
  foldProviderLedgerIntoDays,
  emptyBackupHealthSummary,
  invertBackupJobStatus,
  isConnectionStale,
  markOutdatedLargeBackupDays,
  mergeSortedRows,
  toBreezeHealthRow,
  toProviderHealthRow,
  type BackupJobStatus,
  type BreezeLegRow,
  type ProviderLegRow,
} from './backupHealthRows';

import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
export interface BackupHealthScope {
  orgIds: string[];
  /** The caller's site ceiling. `undefined` = unrestricted; `[]` = sees nothing. */
  siteIds?: string[];
}

export interface BackupHealthFilter extends DerivedStatusFilter {
  health?: BackupHealth[];
  /** What the provider or the latest job says, matched in SQL. `lastStatus` is the status that the row shows. */
  status?: ExternalBackupStatus[];
  search?: string;
}

export interface BackupHealthListOptions {
  sources?: Array<'breeze' | 'provider'>;
  onlyWithBackup?: boolean;
  filter?: BackupHealthFilter;
  /** 'vendor' names the product (technician surfaces); 'portal' obeys the
   *  per-connection toggle (D5). W04's portal read model passes 'portal'. */
  labels?: 'vendor' | 'portal';
  page: { limit: number; cursor?: string | null };
  /** Test seam. Production callers omit it. */
  now?: Date;
}

export type BackupHealthSummaryOptions = Omit<BackupHealthListOptions, 'page' | 'labels'>;

/** Rows pulled per SQL batch while a derived filter (health, lastStatus, recency) is narrowing the page. */
export const BACKUP_HEALTH_SCAN_BATCH = 500;
/** Ceiling on batches per request, so a fleet that is 100% healthy cannot make
 *  `?health=critical` walk the whole table in one HTTP request. */
export const BACKUP_HEALTH_MAX_BATCHES = 20;
/** Ceiling on the summary scan. */
export const BACKUP_HEALTH_SUMMARY_MAX_ROWS = 50_000;

// ── shared SQL fragments ───────────────────────────────────────────────────

/** The Breeze leg's display name. `nullif(…, '')` matters: an empty
 *  display_name would otherwise sort every such device to the top under an
 *  empty-string key. */
const breezeNameExpr = sql<string>`coalesce(nullif(${devices.displayName}, ''), ${devices.hostname})`;
const breezeKeyExpr = sql<string>`('breeze:' || ${devices.id}::text)`;
const providerNameExpr = sql<string>`${backupProviderDevices.vendorDeviceName}`;
const providerKeyExpr = sql<string>`('provider:' || ${backupProviderDevices.id}::text)`;

/**
 * D11: a device linked to a provider device and with NO first-party jobs must
 * not also appear as a Breeze-leg `no_backups` placeholder — the provider leg
 * row already carries the linked device's id, site and online state
 * (toProviderHealthRow), so it alone satisfies the "every active device is a
 * row" contract. A linked device that DOES have first-party jobs keeps both
 * rows on purpose: each is a fact a technician can act on, and
 * foldBackupHealthSummary counts it as one endpoint with OR'd coverage.
 * Applied in buildBreezeLeg as `hasJobs OR notLinkedToProviderDevice`.
 * A raw correlated `sql` fragment rather than
 * `notExists(db.select(...))`: the latter issues its own `db.select()` call,
 * which this file's other subqueries reserve for joined, `.as()`-aliased
 * subqueries (latestJobSubquery/latestSuccessSubquery) — this one is neither
 * joined nor awaited, only referenced inside the WHERE clause.
 */
const notLinkedToProviderDevice = sql`not exists (select 1 from ${backupProviderDevices} where ${backupProviderDevices.breezeDeviceId} = ${devices.id} and ${backupProviderDevices.accountType} not in ('m365', 'gws'))`;

/**
 * `ORDER BY lower(name) COLLATE "C", key COLLATE "C"` — byte order, which is
 * exactly what the JS comparator in backupHealthCursor does. Without the
 * explicit collation the database sorts under its own locale and the merge
 * disagrees with the walk.
 */
function orderExprs(nameExpr: SQL<string>, keyExpr: SQL<string>): SQL[] {
  return [sql`lower(${nameExpr}) COLLATE "C" asc`, sql`${keyExpr} COLLATE "C" asc`];
}

function keysetPredicate(nameExpr: SQL<string>, keyExpr: SQL<string>, cursor: BackupHealthCursor | null): SQL | undefined {
  if (!cursor) return undefined;
  return sql`(lower(${nameExpr}) COLLATE "C", ${keyExpr} COLLATE "C") > (${cursor.n}::text COLLATE "C", ${cursor.k}::text COLLATE "C")`;
}

function searchPattern(search: string | undefined): string | null {
  const trimmed = search?.trim();
  return trimmed ? `%${escapeLike(trimmed)}%` : null;
}

// ── Breeze leg ─────────────────────────────────────────────────────────────

/** The device's newest RUN (not newest inserted row — see backupJobOrdering). */
function latestJobSubquery(orgIds: string[]) {
  return db
    .select({
      deviceId: backupJobs.deviceId,
      status: backupJobs.status,
      startedAt: backupJobs.startedAt,
      createdAt: backupJobs.createdAt,
      errorCount: backupJobs.errorCount,
      rn: sql<number>`row_number() over (partition by ${backupJobs.deviceId} order by ${latestBackupRunWindowOrder})`.as('rn'),
    })
    .from(backupJobs)
    .where(and(inArray(backupJobs.orgId, orgIds), sql`NOT ${intentionalSeedStop()} AND NOT ${laterCheckpointSql()} AND NOT ${unpromotedPartSql()}`))
    .as('bh_latest_job');
}

/** The device's newest RESTORABLE run. `partial` counts (#3000): it left a real
 *  restore point, and excluding it would report "never backed up" for a device
 *  that demonstrably has a snapshot. */
function latestSuccessSubquery(orgIds: string[]) {
  return db
    .select({
      deviceId: backupJobs.deviceId,
      completedAt: backupJobs.completedAt,
      startedAt: backupJobs.startedAt,
      createdAt: backupJobs.createdAt,
      totalSize: backupJobs.totalSize,
      // DEVIATION (forced by real Postgres, not caught by the mocked unit
      // test): named `successRn`, not `rn`. Drizzle renders a raw-`sql`
      // `.as()` column reference back out UNQUALIFIED (bare `"rn"`, no
      // subquery prefix) wherever it's read from the subquery object — fine
      // when only one such subquery is joined (routes/backup/dashboard.ts's
      // `ranked_backup_jobs_for_attention` does exactly this safely), but
      // buildBreezeLeg joins TWO row_number()-ranked subqueries
      // (bh_latest_job, bh_last_success) into the SAME outer query, and two
      // bare `"rn"` references in one scope is
      // `PostgresError: column reference "rn" is ambiguous` (42702) — caught
      // by backupHealthReadModel.integration.test.ts against real Postgres,
      // not by the mocked backupHealthReadModel.test.ts. Distinct column
      // names sidestep the ambiguity entirely.
      successRn: sql<number>`row_number() over (partition by ${backupJobs.deviceId} order by ${latestBackupRunWindowOrder})`.as('successRn'),
    })
    .from(backupJobs)
    .where(
      and(
        inArray(backupJobs.orgId, orgIds),
        inArray(backupJobs.status, [...RESTORABLE_BACKUP_JOB_STATUSES]),
        sql`not ${unpromotedPartSql()}`,
      ),
    )
    .as('bh_last_success');
}

// The organization's grace period, for the open series of the row `s`.
function seriesOverdueSql(now: Date) {
  return sql`${now.toISOString()}::timestamptz >= s.opened_at + interval '24 hours' * coalesce((
        select min(c.seed_overdue_grace_days) from backup_sla_configs c
        where c.org_id = s.org_id and c.is_active and (
          c.target_devices @> jsonb_build_array(s.device_id) or exists (
            select 1 from device_group_memberships m
            join device_groups g on g.id = m.group_id and g.org_id = s.org_id
            where m.org_id = s.org_id and m.device_id = s.device_id
              and c.target_groups @> jsonb_build_array(g.id)
          )
        )
      ), 30)`;
}

// Device-wide health and RPO use the same open selection. Never let a new
// selection mask a stalled or older seed, or multiply the device's page rows.
// Resolve grace only for open seeds, with the worker's org clamps on groups.
export function openSeedSql(orgId: SQL, deviceId: SQL, now: Date) {
  return sql<BackupHealthRow['seed']>`(
    select jsonb_build_object(
      'phase', s.phase, 'hold', s.hold, 'holdReason', s.hold_reason,
      'filesInventoried', s.files_inventoried, 'bytesInventoried', s.bytes_inventoried,
      'inventoryComplete', s.inventory_complete, 'filesCovered', s.files_covered,
      'bytesCovered', s.bytes_covered, 'outstandingFiles', s.outstanding_files,
      'unknownSubtrees', s.unknown_subtrees, 'liveRoots', s.live_roots,
      'lastCheckpointAt', s.last_advance_at, 'stalled', s.hold is not distinct from 'stalled',
      'overdue', ${seriesOverdueSql(now)}
    )
    from (
      select * from backup_seed_series
      where org_id = ${orgId} and device_id = ${deviceId} and closed_at is null
        and not ${laterSeriesSql(laterSeriesOwners)}
    ) s
    order by (s.hold is not distinct from 'stalled') desc, s.opened_at, s.id
    limit 1
  )`;
}

const openLaterSeries = sql`select * from backup_seed_series
  where closed_at is null and ${laterSeriesSql(laterSeriesOwners)}`;

// Build the set of devices with open later series once for the page. Only a
// device in it pays for the details. Its own last complete backup counts like
// any last backup date, in the selection of the series: the columns that allow
// one open series. The destination may have moved, so it is not one of them.
function largeBackupsSql(orgId: SQL, deviceId: SQL, now: Date) {
  return sql<LargeBackupState[] | null>`case when (${orgId}, ${deviceId}) in (
    select org_id, device_id from (${openLaterSeries}) later
  ) then (
    select jsonb_agg(jsonb_build_object(
      'stalled', s.hold is not distinct from 'stalled', 'stalledSince', s.stalled_since, 'openedAt', s.opened_at,
      'overdue', ${seriesOverdueSql(now)},
      'lastCompleteAt', (
        select max(coalesce(bj.completed_at, bj.started_at)) from backup_jobs bj
        where bj.org_id = s.org_id and bj.device_id = s.device_id and bj.config_id = s.config_id
          and bj.feature_link_id is not distinct from s.feature_link_id
          and bj.backup_mode is not distinct from s.backup_mode
          and bj.status in ${RESTORABLE_BACKUP_JOB_STATUSES} and not ${unpromotedPartSql('bj')}
      )
    ) order by s.opened_at, s.id)
    from (${openLaterSeries}) s
    where s.org_id = ${orgId} and s.device_id = ${deviceId}
  ) end`;
}

function buildBreezeLeg(
  scope: BackupHealthScope,
  opts: BackupHealthListOptions,
  cursor: BackupHealthCursor | null,
  limit: number,
) {
  const latest = latestJobSubquery(scope.orgIds);
  const success = latestSuccessSubquery(scope.orgIds);
  const conditions: Array<SQL | undefined> = [
    inArray(devices.orgId, scope.orgIds),
    // Quick Support devices live in the hidden per-partner org and are not part
    // of anyone's backup posture.
    eq(devices.isEphemeral, false), notParkedDeviceCondition(),
    // `devices` carries no deleted_at — offboarding retires a device via
    // status='decommissioned' (see aiToolsTicketing.ts:849-853).
    ne(devices.status, 'decommissioned'),
  ];

  if (scope.siteIds) conditions.push(inArray(devices.siteId, scope.siteIds));
  // D11: drop only the no-jobs placeholder for a provider-linked device — see
  // notLinkedToProviderDevice.
  conditions.push(or(sql`${latest.deviceId} is not null`, notLinkedToProviderDevice) as SQL);
  if (opts.onlyWithBackup) conditions.push(sql`${latest.deviceId} is not null`);

  if (opts.filter?.status?.length) {
    const jobStatuses = new Set<BackupJobStatus>();
    let matchNoJobs = false;
    for (const status of opts.filter.status) {
      const inverted = invertBackupJobStatus(status);
      inverted.jobStatuses.forEach((s) => jobStatuses.add(s));
      matchNoJobs ||= inverted.matchNoJobs;
    }
    const branches: SQL[] = [];
    if (jobStatuses.size > 0) branches.push(sql`${latest.status} in ${[...jobStatuses]}`);
    if (matchNoJobs) branches.push(sql`${latest.deviceId} is null`);
    // No first-party spelling for the requested statuses => select nothing.
    conditions.push(branches.length > 0 ? (or(...branches) as SQL) : sql`false`);
  }

  const pattern = searchPattern(opts.filter?.search);
  if (pattern) {
    conditions.push(
      or(
        ilike(devices.displayName, pattern),
        ilike(devices.hostname, pattern),
        ilike(organizations.name, pattern),
      ) as SQL,
    );
  }
  conditions.push(keysetPredicate(breezeNameExpr, breezeKeyExpr, cursor));

  return db
    .select({
      key: breezeKeyExpr.as('key'),
      orgId: devices.orgId,
      orgName: organizations.name,
      siteId: devices.siteId,
      deviceId: devices.id,
      name: breezeNameExpr.as('name'),
      computerName: devices.hostname,
      deviceRole: devices.deviceRole,
      deviceStatus: devices.status,
      seed: openSeedSql(sql`${devices.orgId}`, sql`${devices.id}`, opts.now ?? new Date()).as('seed'),
      largeBackups: largeBackupsSql(sql`${devices.orgId}`, sql`${devices.id}`, opts.now ?? new Date()).as('largeBackups'),
      jobStatus: sql<BackupJobStatus | null>`${latest.status}`.as('jobStatus'),
      lastSessionAt: sql<Date | null>`coalesce(${latest.startedAt}, ${latest.createdAt})`.as('lastSessionAt'),
      // D-06: a restorable run that never stamped completed_at still happened.
      lastSuccessAt: sql<Date | null>`coalesce(${success.completedAt}, ${success.startedAt})`.as('lastSuccessAt'),
      // Of the run that can be restored: a stopped, failed or running one carries
      // the size it planned, which is not stored (#14381).
      totalSize: success.totalSize,
      errorsCount: latest.errorCount,
      hasJobs: sql<boolean>`(${latest.deviceId} is not null)`.as('hasJobs'),
      // Newest REAL test restore (a simulated run proves nothing). Correlated
      // on org_id + device_id so backup_verify_org_device_idx serves it.
      lastTestRestoreAt: sql<Date | null>`(
        select max(coalesce(bv.completed_at, bv.started_at))
        from backup_verifications bv
        where bv.org_id = ${devices.orgId}
          and bv.device_id = ${devices.id}
          and bv.verification_type = 'test_restore'
          and not exists (select 1 from backup_jobs j where j.org_id = bv.org_id
            and j.id = bv.backup_job_id and j.status = 'checkpointed')
          and coalesce(bv.details->>'simulated', 'false') <> 'true'
      )`.as('lastTestRestoreAt'),
      lastTestRestoreStatus: sql<string | null>`(
        select bv.status
        from backup_verifications bv
        where bv.org_id = ${devices.orgId}
          and bv.device_id = ${devices.id}
          and bv.verification_type = 'test_restore'
          and not exists (select 1 from backup_jobs j where j.org_id = bv.org_id
            and j.id = bv.backup_job_id and j.status = 'checkpointed')
          and coalesce(bv.details->>'simulated', 'false') <> 'true'
        order by coalesce(bv.completed_at, bv.started_at) desc nulls last
        limit 1
      )`.as('lastTestRestoreStatus'),
    })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .leftJoin(latest, and(eq(latest.deviceId, devices.id), eq(latest.rn, 1)))
    .leftJoin(success, and(eq(success.deviceId, devices.id), eq(success.successRn, 1)))
    .where(and(...conditions))
    .orderBy(...orderExprs(breezeNameExpr, breezeKeyExpr))
    .limit(limit);
}

// ── provider leg ───────────────────────────────────────────────────────────

function buildProviderLeg(
  scope: BackupHealthScope,
  opts: BackupHealthListOptions,
  cursor: BackupHealthCursor | null,
  limit: number,
) {
  const conditions: Array<SQL | undefined> = [inArray(backupProviderDevices.orgId, scope.orgIds)];

  if (scope.siteIds) {
    // A site-restricted caller sees provider rows only through a linked device
    // that is in one of their sites. An unlinked row has no site to attribute,
    // so it is withheld rather than shown to everyone.
    conditions.push(isNotNull(backupProviderDevices.breezeDeviceId));
    conditions.push(sql`${backupProviderDevices.accountType} not in ('m365', 'gws')`);
    conditions.push(inArray(devices.siteId, scope.siteIds));
  }

  if (opts.filter?.status?.length) {
    conditions.push(inArray(backupProviderDevices.status, opts.filter.status));
  }

  const pattern = searchPattern(opts.filter?.search);
  if (pattern) {
    conditions.push(
      or(
        ilike(backupProviderDevices.vendorDeviceName, pattern),
        ilike(backupProviderDevices.computerName, pattern),
        ilike(organizations.name, pattern),
      ) as SQL,
    );
  }
  conditions.push(keysetPredicate(providerNameExpr, providerKeyExpr, cursor));

  return db
    .select({
      key: providerKeyExpr.as('key'),
      id: backupProviderDevices.id,
      orgId: backupProviderDevices.orgId,
      orgName: organizations.name,
      provider: backupProviderDevices.provider,
      portalShowProviderName: backupProviderDevices.portalShowProviderName,
      name: providerNameExpr.as('name'),
      computerName: backupProviderDevices.computerName,
      osType: backupProviderDevices.osType,
      accountType: backupProviderDevices.accountType,
      dataSources: backupProviderDevices.dataSources,
      status: backupProviderDevices.status,
      lastSessionAt: backupProviderDevices.lastSessionAt,
      lastSuccessAt: backupProviderDevices.lastSuccessAt,
      selectedBytes: backupProviderDevices.selectedBytes,
      usedBytes: backupProviderDevices.usedBytes,
      errorsCount: backupProviderDevices.errorsCount,
      breezeDeviceId: sql<string | null>`case when ${backupProviderDevices.accountType} in ('m365', 'gws') then null else ${backupProviderDevices.breezeDeviceId} end`.as('breezeDeviceId'),
      deviceStatus: sql<string | null>`${devices.status}`.as('deviceStatus'),
      deviceSiteId: sql<string | null>`${devices.siteId}`.as('deviceSiteId'),
      // LEFT JOIN, and NULL here means "invisible under this caller's RLS", not
      // "inactive" — backup_provider_connections is partner-axis while these
      // rows are org-axis, so an org token legitimately sees one and not the
      // other. isConnectionStale() reads the null accordingly.
      connectionIsActive: sql<boolean | null>`${backupProviderConnections.isActive}`.as('connectionIsActive'),
      connectionLastSyncAt: sql<Date | null>`${backupProviderConnections.lastSyncAt}`.as('connectionLastSyncAt'),
      connectionSyncIntervalMinutes: sql<number | null>`${backupProviderConnections.syncIntervalMinutes}`.as('connectionSyncIntervalMinutes'),
      verifiedBootableAt: backupProviderDevices.verifiedBootableAt,
      verifiedBootable: backupProviderDevices.verifiedBootable,
      verifiedBootableFailedChecks: backupProviderDevices.verifiedBootableFailedChecks,
    })
    .from(backupProviderDevices)
    .innerJoin(organizations, eq(organizations.id, backupProviderDevices.orgId))
    .leftJoin(devices, and(eq(devices.id, backupProviderDevices.breezeDeviceId), sql`${backupProviderDevices.accountType} not in ('m365', 'gws')`))
    .leftJoin(backupProviderConnections, eq(backupProviderConnections.id, backupProviderDevices.connectionId))
    .where(and(...conditions))
    .orderBy(...orderExprs(providerNameExpr, providerKeyExpr))
    .limit(limit);
}

// ── 28-day history attachment ──────────────────────────────────────────────

async function attachHistory(
  rows: BackupHealthRow[],
  now: Date,
  largeBackups: ReadonlyMap<string, LargeBackupState[]>,
): Promise<void> {
  if (rows.length === 0) return;
  const window = buildHistoryWindow(now, BACKUP_HISTORY_DAYS);
  const windowStart = window[0]!;

  const deviceIds = rows.filter((r) => r.source === 'breeze' && r.deviceId).map((r) => r.deviceId!);
  const providerIds = rows.filter((r) => r.source === 'provider').map((r) => r.key.slice('provider:'.length));

  const [jobRows, ledgerRows] = await Promise.all([
    deviceIds.length === 0
      ? Promise.resolve([] as Array<{ deviceId: string; status: BackupJobStatus; at: Date | string | null }>)
      : db
          .select({
            deviceId: backupJobs.deviceId,
            status: backupJobs.status,
            at: sql<Date>`coalesce(${backupJobs.startedAt}, ${backupJobs.createdAt})`.as('at'),
          })
          .from(backupJobs)
          .where(
            and(
              inArray(backupJobs.deviceId, deviceIds),
              sql`NOT ${intentionalSeedStop()} AND NOT ${laterCheckpointSql()} AND NOT ${unpromotedPartSql()}`,
              // ISO string, never a Date object, inside a raw fragment.
              sql`coalesce(${backupJobs.startedAt}, ${backupJobs.createdAt}) >= ${windowStart}::date`,
            ),
          ),
    providerIds.length === 0
      ? Promise.resolve([] as Array<{ providerDeviceId: string; day: string; status: ExternalBackupStatus; lastSuccessAt: Date | string | null }>)
      : db
          .select({
            providerDeviceId: backupProviderDeviceHistory.providerDeviceId,
            day: sql<string>`to_char(${backupProviderDeviceHistory.day}, 'YYYY-MM-DD')`.as('day'),
            status: backupProviderDeviceHistory.status,
            lastSuccessAt: backupProviderDeviceHistory.lastSuccessAt,
          })
          .from(backupProviderDeviceHistory)
          .where(
            and(
              inArray(backupProviderDeviceHistory.providerDeviceId, providerIds),
              sql`${backupProviderDeviceHistory.day} >= ${windowStart}::date`,
            ),
          ),
  ]);

  const byDevice = new Map<string, Array<{ status: BackupJobStatus; at: Date | string | null }>>();
  for (const job of jobRows) {
    const list = byDevice.get(job.deviceId) ?? [];
    list.push({ status: job.status as BackupJobStatus, at: job.at });
    byDevice.set(job.deviceId, list);
  }

  const byProvider = new Map<string, Array<{ day: string; status: ExternalBackupStatus; lastSuccessAt: Date | string | null }>>();
  for (const row of ledgerRows) {
    const list = byProvider.get(row.providerDeviceId) ?? [];
    list.push(row);
    byProvider.set(row.providerDeviceId, list);
  }

  const today = window[window.length - 1]!;
  for (const row of rows) {
    const observed =
      row.source === 'breeze'
        ? foldJobsIntoDays(byDevice.get(row.deviceId!) ?? [])
        : foldProviderLedgerIntoDays(byProvider.get(row.key.slice('provider:'.length)) ?? [], {
            lastSuccessAt: row.lastSuccessAt,
            today,
          });
    const large = largeBackups.get(row.key);
    row.history28d = fillHistoryWindow(window, large ? markOutdatedLargeBackupDays(observed, large, now) : observed);
  }
}

// ── list ───────────────────────────────────────────────────────────────────

function wantsSource(opts: BackupHealthListOptions, source: 'breeze' | 'provider'): boolean {
  return !opts.sources || opts.sources.includes(source);
}

export async function listBackupHealthRows(
  scope: BackupHealthScope,
  opts: BackupHealthListOptions,
): Promise<{ rows: BackupHealthRow[]; nextCursor: string | null }> {
  if (scope.orgIds.length === 0 || scope.siteIds?.length === 0) return { rows: [], nextCursor: null };

  const now = opts.now ?? new Date();
  const labels = opts.labels ?? 'vendor';
  const limit = Math.max(1, opts.page.limit);
  const passes = derivedRowFilter(opts.filter);
  // No derived filter => exactly one batch of limit+1. The over-fetch loop only
  // costs anything when a derived predicate is doing the narrowing.
  const batchSize = passes ? Math.min(BACKUP_HEALTH_SCAN_BATCH, (limit + 1) * 4) : limit + 1;

  let cursor = decodeBackupHealthCursor(opts.page.cursor);
  const kept: BackupHealthRow[] = [];
  const largeBackups = new Map<string, LargeBackupState[]>();
  let exhausted = false;
  let batches = 0;

  while (kept.length < limit + 1 && !exhausted && batches < BACKUP_HEALTH_MAX_BATCHES) {
    batches += 1;
    const [breezeRaw, providerRaw] = await Promise.all([
      wantsSource(opts, 'breeze')
        ? (buildBreezeLeg(scope, opts, cursor, batchSize) as unknown as Promise<BreezeLegRow[]>)
        : Promise.resolve([] as BreezeLegRow[]),
      wantsSource(opts, 'provider')
        ? (buildProviderLeg(scope, opts, cursor, batchSize) as unknown as Promise<ProviderLegRow[]>)
        : Promise.resolve([] as ProviderLegRow[]),
    ]);

    const breezeRows = breezeRaw.map((r) => toBreezeHealthRow(r, { now }));
    for (const r of breezeRaw) if (r.largeBackups?.length) largeBackups.set(r.key, r.largeBackups);
    const providerRows = providerRaw.map((r) => toProviderHealthRow(r, { now, labels }));
    const merged = mergeSortedRows(breezeRows, providerRows, batchSize);
    if (merged.length === 0) {
      // The batch before ended with the last row: there is no next page.
      exhausted = true;
      break;
    }

    // Both legs short AND nothing was dropped by the merge's own limit => the
    // scan reached the end of the feed.
    exhausted =
      breezeRows.length < batchSize &&
      providerRows.length < batchSize &&
      merged.length >= breezeRows.length + providerRows.length;

    cursor = cursorFromRow(merged[merged.length - 1]!);
    for (const row of merged) {
      if (passes && !passes(row)) continue;
      kept.push(row);
      if (kept.length >= limit + 1) break;
    }
  }

  const hasMore = kept.length > limit;
  const rows = kept.slice(0, limit);
  const last = rows[rows.length - 1];

  let nextCursor: string | null = null;
  if (hasMore && last) {
    nextCursor = encodeBackupHealthCursor(cursorFromRow(last), opts.filter);
  } else if (!exhausted && cursor) {
    // The batch cap stopped a filtered scan mid-feed. Hand back where we
    // got to so the client keeps walking rather than believing the fleet ends
    // here.
    nextCursor = encodeBackupHealthCursor(cursor, opts.filter);
  }

  await attachHistory(rows, now, largeBackups);
  return { rows, nextCursor };
}

// ── every row of a scope ───────────────────────────────────────────────────

/** Every row that the options select, unordered, and the large backups of the Breeze ones. `complete`: no source reached the limit of one read. */
async function readScopeRows(
  scope: BackupHealthScope,
  opts: BackupHealthSummaryOptions,
  now: Date,
): Promise<{ rows: BackupHealthRow[]; largeBackups: Map<string, LargeBackupState[]>; complete: boolean }> {
  // Same builders as the list, so a filter can never mean two different things
  // between the bars and the table underneath them.
  const listOpts: BackupHealthListOptions = { ...opts, page: { limit: BACKUP_HEALTH_SUMMARY_MAX_ROWS } };
  const [breezeRaw, providerRaw] = await Promise.all([
    wantsSource(listOpts, 'breeze')
      ? (buildBreezeLeg(scope, listOpts, null, BACKUP_HEALTH_SUMMARY_MAX_ROWS) as unknown as Promise<BreezeLegRow[]>)
      : Promise.resolve([] as BreezeLegRow[]),
    wantsSource(listOpts, 'provider')
      ? (buildProviderLeg(scope, listOpts, null, BACKUP_HEALTH_SUMMARY_MAX_ROWS) as unknown as Promise<ProviderLegRow[]>)
      : Promise.resolve([] as ProviderLegRow[]),
  ]);

  const complete = breezeRaw.length < BACKUP_HEALTH_SUMMARY_MAX_ROWS && providerRaw.length < BACKUP_HEALTH_SUMMARY_MAX_ROWS;
  if (!complete) {
    // Not silent: a partial fleet reported as the whole one is exactly the kind
    // of false assurance this feature exists to remove.
    console.warn(
      `[backupHealthReadModel] summary hit the ${BACKUP_HEALTH_SUMMARY_MAX_ROWS}-row cap for orgs ${scope.orgIds.length}`,
    );
  }

  const largeBackups = new Map<string, LargeBackupState[]>();
  for (const r of breezeRaw) if (r.largeBackups?.length) largeBackups.set(r.key, r.largeBackups);
  const rows = [
    ...breezeRaw.map((r) => toBreezeHealthRow(r, { now })),
    ...providerRaw.map((r) => toProviderHealthRow(r, { now, labels: 'vendor' })),
  ].filter(derivedRowFilter(opts.filter) ?? (() => true));
  return { rows, largeBackups, complete };
}

// ── summary ────────────────────────────────────────────────────────────────

export async function summarizeBackupHealth(
  scope: BackupHealthScope,
  opts: BackupHealthSummaryOptions = {},
): Promise<BackupHealthSummary> {
  if (scope.orgIds.length === 0 || scope.siteIds?.length === 0) return emptyBackupHealthSummary();
  return foldBackupHealthSummary((await readScopeRows(scope, opts, opts.now ?? new Date())).rows);
}

// ── list in a chosen order ─────────────────────────────────────────────────

/**
 * One page of the list in the order asked for, with the summary over it.
 *
 * The summary needs every row of the scope anyway, so the same read is ordered
 * here and there is no second query. The labels are the vendor's
 * (`toProviderHealthRow`): this is for the technicians' route only.
 *
 * A source that reaches the limit of one read may have rows behind it, which no
 * page of this order would ever show. Nothing is ordered then (`complete: false`):
 * the walk of `listBackupHealthRows` is the one that reaches them. The counts are of
 * the rows that were read, so the summary says that they are lower limits (`incomplete`).
 */
export async function listOrderedBackupHealth(
  scope: BackupHealthScope,
  opts: BackupHealthSummaryOptions,
  page: { by: BackupHealthOrder; after: OrderedBackupHealthCursor | null; limit: number },
): Promise<
  | { complete: true; rows: BackupHealthRow[]; nextCursor: string | null; summary: BackupHealthSummary }
  | { complete: false; summary: BackupHealthSummary & { incomplete: true } }
> {
  if (scope.orgIds.length === 0 || scope.siteIds?.length === 0) {
    return { complete: true, rows: [], nextCursor: null, summary: emptyBackupHealthSummary() };
  }
  const now = opts.now ?? new Date();
  const all = await readScopeRows(scope, opts, now);
  const summary = foldBackupHealthSummary(all.rows);
  if (!all.complete) return { complete: false, summary: { ...summary, incomplete: true } };
  const { rows, nextCursor } = pageOfOrderedRows(all.rows, page.by, page.after, Math.max(1, page.limit), opts.filter);
  await attachHistory(rows, now, all.largeBackups);
  return { complete: true, rows, nextCursor, summary };
}

// ── coverage helpers ───────────────────────────────────────────────────────

export async function getProviderCoverageForDevices(
  orgId: string,
  deviceIds: string[],
  opts: { now?: Date } = {},
): Promise<Map<string, { covered: boolean; health: BackupHealth }>> {
  const out = new Map<string, { covered: boolean; health: BackupHealth }>();
  if (deviceIds.length === 0) return out;

  const rows = await db
    .select({
      breezeDeviceId: backupProviderDevices.breezeDeviceId,
      accountType: backupProviderDevices.accountType,
      status: backupProviderDevices.status,
      lastSuccessAt: backupProviderDevices.lastSuccessAt,
      errorsCount: backupProviderDevices.errorsCount,
      connectionIsActive: sql<boolean | null>`${backupProviderConnections.isActive}`.as('connectionIsActive'),
      connectionLastSyncAt: sql<Date | null>`${backupProviderConnections.lastSyncAt}`.as('connectionLastSyncAt'),
      connectionSyncIntervalMinutes: sql<number | null>`${backupProviderConnections.syncIntervalMinutes}`.as('connectionSyncIntervalMinutes'),
    })
    .from(backupProviderDevices)
    .leftJoin(backupProviderConnections, eq(backupProviderConnections.id, backupProviderDevices.connectionId))
    .where(
      and(
        eq(backupProviderDevices.orgId, orgId),
        sql`${backupProviderDevices.accountType} not in ('m365', 'gws')`,
        inArray(backupProviderDevices.breezeDeviceId, deviceIds),
      ),
    );

  const now = opts.now ?? new Date();
  for (const row of rows) {
    if (!row.breezeDeviceId || row.accountType === 'm365' || row.accountType === 'gws') continue;
    const stale = isConnectionStale(
      {
        isActive: row.connectionIsActive,
        lastSyncAt: row.connectionLastSyncAt,
        syncIntervalMinutes: row.connectionSyncIntervalMinutes,
      },
      now,
    );
    const derived = deriveBackupHealth({
      status: row.status,
      lastSuccessAt: row.lastSuccessAt,
      errorsCount: row.errorsCount,
      now,
    });
    const next = { covered: stale ? false : derived.covered, health: stale ? ('unknown' as const) : derived.health };
    const existing = out.get(row.breezeDeviceId);
    // The partial unique index makes two rows per device a post-acquisition
    // corner, not the norm — but if it happens, coverage is the OR.
    out.set(
      row.breezeDeviceId,
      existing ? { covered: existing.covered || next.covered, health: existing.covered ? existing.health : next.health } : next,
    );
  }
  return out;
}

export interface FirstPartyCoverage {
  seeding?: boolean;
  /** A later backup in parts whose own last complete backup is old. It holds
   *  the health at `warning` or `critical`, whatever else completed since. */
  outdatedLargeBackup?: boolean;
  largeBackupStalled?: boolean;
  covered: boolean;
  health: BackupHealth;
  status: ExternalBackupStatus;
  lastSuccessAt: string | null;
}

export async function getFirstPartyCoverageForDevices(
  orgId: string,
  deviceIds: string[],
  opts: { now?: Date } = {},
): Promise<Map<string, FirstPartyCoverage>> {
  const out = new Map<string, FirstPartyCoverage>();
  if (deviceIds.length === 0) return out;

  const now = opts.now ?? new Date();
  const latest = latestJobSubquery([orgId]);
  const success = latestSuccessSubquery([orgId]);
  const rows = await db
    .select({
      deviceId: devices.id,
      seed: openSeedSql(sql`${devices.orgId}`, sql`${devices.id}`, now).as('seed'),
      largeBackups: largeBackupsSql(sql`${devices.orgId}`, sql`${devices.id}`, now).as('largeBackups'),
      jobStatus: sql<BackupJobStatus | null>`${latest.status}`.as('jobStatus'),
      lastSuccessAt: sql<Date | null>`coalesce(${success.completedAt}, ${success.startedAt})`.as('lastSuccessAt'),
      errorsCount: latest.errorCount,
    })
    .from(devices)
    .leftJoin(latest, and(eq(latest.deviceId, devices.id), eq(latest.rn, 1)))
    .leftJoin(success, and(eq(success.deviceId, devices.id), eq(success.successRn, 1)))
    .where(and(eq(devices.orgId, orgId), inArray(devices.id, deviceIds)));

  for (const row of rows) {
    const projected = toBreezeHealthRow(
      {
        key: `breeze:${row.deviceId}`,
        orgId,
        orgName: '',
        siteId: null,
        deviceId: row.deviceId,
        name: '',
        computerName: null,
        deviceRole: null,
        deviceStatus: 'offline',
        seed: row.seed,
        largeBackups: row.largeBackups,
        jobStatus: row.jobStatus,
        lastSessionAt: null,
        lastSuccessAt: row.lastSuccessAt,
        totalSize: null,
        errorsCount: row.errorsCount,
        hasJobs: row.jobStatus != null,
        lastTestRestoreAt: null,
        lastTestRestoreStatus: null,
      },
      { now },
    );
    out.set(row.deviceId, {
      ...(projected.seed ? { seeding: true } : {}),
      ...(row.largeBackups?.some((backup) => isLargeBackupOutdated(backup, now)) ? { outdatedLargeBackup: true } : {}),
      ...(projected.largeBackupStalled ? { largeBackupStalled: true } : {}),
      covered: projected.covered,
      health: projected.health,
      status: projected.status,
      lastSuccessAt: projected.lastSuccessAt,
    });
  }
  return out;
}

/**
 * Devices of one org whose health is held down by a large backup in parts, for
 * the dashboard's attention list. The verdict is the one of the overview row.
 * An org without an open later series costs one read of `backup_seed_series`.
 */
export async function getLargeBackupAttention(
  orgId: string,
  opts: { allowedDeviceIds: string[] | null; now?: Date },
): Promise<Array<{ deviceId: string; name: string; severity: 'warning' | 'critical'; stalled: boolean }>> {
  if (opts.allowedDeviceIds?.length === 0) return [];
  const open = await db
    .select({ deviceId: devices.id, name: breezeNameExpr.as('name') })
    .from(devices)
    .where(and(
      eq(devices.orgId, orgId),
      eq(devices.isEphemeral, false), notParkedDeviceCondition(),
      ne(devices.status, 'decommissioned'),
      sql`${devices.id} in (select device_id from (${openLaterSeries}) later where org_id = ${orgId})`,
      opts.allowedDeviceIds ? inArray(devices.id, opts.allowedDeviceIds) : undefined,
    ))
    .orderBy(devices.id);
  if (open.length === 0) return [];
  const coverage = await getFirstPartyCoverageForDevices(orgId, open.map((row) => row.deviceId), { now: opts.now });
  return open.flatMap(({ deviceId, name }) => {
    const row = coverage.get(deviceId);
    if (!row?.outdatedLargeBackup) return [];
    return [{ deviceId, name, severity: row.health === 'critical' ? 'critical' as const : 'warning' as const, stalled: !!row.largeBackupStalled }];
  });
}

// ── attention items ────────────────────────────────────────────────────────

/** `deviceId` and `deviceName` only for an endpoint that is linked to a device here; the name is the vendor's, as in the title. */
export interface ProviderAttentionItem {
  id: string;
  title: string;
  description: string;
  severity: 'critical';
  deviceId?: string;
  deviceName?: string;
}

/**
 * Up to `opts.limit` critical provider rows for one org, for the dashboard's
 * attention list.
 *
 * #12677: the cap has to apply to CRITICAL items, not to candidate rows. The
 * old read took `limit * 4` unordered rows and classified them afterwards, so
 * an org with more healthy rows than that could lose a failed device, depending
 * on which rows Postgres happened to return. Now:
 *   - SQL skips the one population it can prove is not critical: a completed
 *     run whose last success is inside the critical window. It only narrows;
 *     other non-critical rows (paused, unknown, ...) still come back, and every
 *     row it keeps still goes through isConnectionStale + deriveBackupHealth,
 *     which make the final call.
 *   - The rest is read in id order, keyset-paged, until `opts.limit` critical
 *     items are found or the rows run out.
 *   - At most BACKUP_HEALTH_MAX_BATCHES pages per call, the same ceiling the
 *     health-filtered list scan uses, so an org with thousands of paused or
 *     stale rows cannot make one dashboard load walk the whole table. Reaching
 *     it is logged with the org id; the caller still gets the items found.
 *     `opts.onScanStopped` is called then, for a caller that says how many there are.
 *
 * Tenant scoping is the org predicate (and, for a site-restricted caller, the
 * device-id predicate) on every page, on the ambient RLS request transaction.
 */
export async function getProviderAttentionItems(
  orgId: string,
  opts: { allowedDeviceIds: string[] | null; limit: number; now?: Date; onScanStopped?: () => void },
): Promise<ProviderAttentionItem[]> {
  const conditions: Array<SQL | undefined> = [eq(backupProviderDevices.orgId, orgId)];
  if (opts.allowedDeviceIds) {
    // Site-restricted: only rows attributable to a device this caller may see.
    // `allowedSiteIds` was already resolved into device ids by the route.
    conditions.push(sql`${backupProviderDevices.accountType} not in ('m365', 'gws')`);
    conditions.push(
      opts.allowedDeviceIds.length > 0
        ? inArray(backupProviderDevices.breezeDeviceId, opts.allowedDeviceIds)
        : sql`false`,
    );
  }

  const now = opts.now ?? new Date();
  // deriveBackupHealth calls a completed row critical once its last success is
  // >= BACKUP_CRITICAL_AFTER_HOURS old, so SQL keeps every row at or past that
  // age. The extra millisecond covers Postgres microseconds that a JS Date
  // truncates: a success 0.5 ms inside the window reads back as exactly 48 h
  // old, which the classifier calls critical, so SQL must keep it too.
  const recentSuccessCutoff = new Date(now.getTime() - BACKUP_CRITICAL_AFTER_HOURS * 3_600_000 + 1);
  conditions.push(
    or(
      ne(backupProviderDevices.status, 'completed'),
      isNull(backupProviderDevices.lastSuccessAt),
      lt(backupProviderDevices.lastSuccessAt, recentSuccessCutoff),
    ),
  );

  const readPage = (afterId: string | null) => db
    .select({
      id: backupProviderDevices.id,
      name: backupProviderDevices.vendorDeviceName,
      breezeDeviceId: backupProviderDevices.breezeDeviceId,
      accountType: backupProviderDevices.accountType,
      dataSources: backupProviderDevices.dataSources,
      // Partner-axis LEFT JOIN: null under an org token (D-11).
      customerName: sql<string | null>`${backupProviderCustomers.vendorCustomerName}`.as('customerName'),
      orgName: organizations.name,
      status: backupProviderDevices.status,
      lastSuccessAt: backupProviderDevices.lastSuccessAt,
      errorsCount: backupProviderDevices.errorsCount,
      connectionIsActive: sql<boolean | null>`${backupProviderConnections.isActive}`.as('connectionIsActive'),
      connectionLastSyncAt: sql<Date | null>`${backupProviderConnections.lastSyncAt}`.as('connectionLastSyncAt'),
      connectionSyncIntervalMinutes: sql<number | null>`${backupProviderConnections.syncIntervalMinutes}`.as('connectionSyncIntervalMinutes'),
    })
    .from(backupProviderDevices)
    .innerJoin(organizations, eq(organizations.id, backupProviderDevices.orgId))
    .leftJoin(backupProviderCustomers, eq(backupProviderCustomers.id, backupProviderDevices.customerId))
    .leftJoin(backupProviderConnections, eq(backupProviderConnections.id, backupProviderDevices.connectionId))
    .where(and(...conditions, afterId ? gt(backupProviderDevices.id, afterId) : undefined))
    .orderBy(backupProviderDevices.id)
    .limit(BACKUP_HEALTH_SCAN_BATCH);

  const items: ProviderAttentionItem[] = [];
  let afterId: string | null = null;
  for (let batch = 0; batch < BACKUP_HEALTH_MAX_BATCHES; batch += 1) {
    const rows = await readPage(afterId);
    for (const row of rows) {
      const stale = isConnectionStale(
        {
          isActive: row.connectionIsActive,
          lastSyncAt: row.connectionLastSyncAt,
          syncIntervalMinutes: row.connectionSyncIntervalMinutes,
        },
        now,
      );
      const health = stale
        ? 'unknown'
        : deriveBackupHealth({ status: row.status, lastSuccessAt: row.lastSuccessAt, errorsCount: row.errorsCount, now }).health;
      if (health !== 'critical') continue;
      const saas = row.accountType === 'm365' || row.accountType === 'gws';
      const customer = row.customerName ?? row.orgName;
      const workload = saasWorkloadLabel(row.dataSources?.[0] ?? row.accountType);
      items.push({
        id: `provider:${row.id}`,
        title: saas ? `${customer} — ${workload} backup needs attention` : `${row.name}: external backup needs attention`,
        // D-11: the customer name is partner-axis, so it is null for an org
        // token. The mapped org's name is the faithful stand-in — it IS the
        // customer, spelled the way Breeze spells it.
        description: saas ? `${customer} — ${workload} backup — ${row.status}` : `${row.name} (${customer}) — ${row.status}`,
        severity: 'critical',
        ...(row.breezeDeviceId && !saas && { deviceId: row.breezeDeviceId, deviceName: row.name }),
      });
      if (items.length >= opts.limit) return items;
    }
    // A short page is the end of the rows.
    if (rows.length < BACKUP_HEALTH_SCAN_BATCH) return items;
    afterId = rows[rows.length - 1]!.id;
  }

  opts.onScanStopped?.();
  // Logged so a partial attention list can be traced to its org. "May": a last
  // full page can also be exactly the end of the rows.
  console.warn(
    `[backupHealthReadModel] provider attention scan for org ${orgId}${opts.allowedDeviceIds ? ' (site-restricted)' : ''} stopped after ${BACKUP_HEALTH_MAX_BATCHES} batches of ${BACKUP_HEALTH_SCAN_BATCH} rows with ${items.length} of ${opts.limit} items; later provider rows may not have been checked`,
  );
  return items;
}
