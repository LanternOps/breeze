import { createHash } from 'node:crypto';
import { and, eq, getTableColumns, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import type { db } from '../db';
import { backupJobs, backupSlaEvents, backupSeedSeries, backupSnapshots, devices, IN_FLIGHT_BACKUP_JOB_STATUSES, RESTORABLE_BACKUP_JOB_STATUSES } from '../db/schema';
import type { SnapshotKeyRoot } from './backupKeyLayout';
import { selectionLockKey } from './backupJobCreation';
import { backupHelperSupportsQueue } from './backupHelperCapabilities';
import { getLocalTimeParts } from './zonedTime';

export type BackupWindow = { windowStart?: string; windowEnd?: string; timezone?: string };

export function parseTime(time: string | undefined, fallback = '02:00'): [number, number] {
  const [hourRaw, minuteRaw] = (time || fallback).split(':');
  return [
    Number.parseInt(hourRaw ?? '2', 10) || 0,
    Number.parseInt(minuteRaw ?? '0', 10) || 0,
  ];
}

export function parseWindowTime(value?: string): number | null {
  if (!value) return null;
  const [hour, minute] = parseTime(value, '00:00');
  return (hour * 60) + minute;
}

export function resolveScheduleTimeZone(value?: string, fallbackTimezone?: string): string {
  const candidate = value?.trim() || fallbackTimezone?.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return 'UTC';
  }
}

export function isWithinBackupWindow(
  schedule: BackupWindow,
  now: Date,
  fallbackTimezone?: string,
): boolean {
  const windowStart = parseWindowTime(schedule.windowStart);
  const windowEnd = parseWindowTime(schedule.windowEnd);
  if (windowStart === null || windowEnd === null) return true;
  if (windowStart === windowEnd) return true;

  const timezone = resolveScheduleTimeZone(schedule.timezone, fallbackTimezone);
  const local = getLocalTimeParts(now, timezone);
  const currentMinutes = (local.hour * 60) + local.minute;

  return withinMinutes(currentMinutes, windowStart, windowEnd);
}

function withinMinutes(currentMinutes: number, windowStart: number, windowEnd: number) {
  if (windowStart < windowEnd) {
    return currentMinutes >= windowStart && currentMinutes < windowEnd;
  }
  return currentMinutes >= windowStart || currentMinutes < windowEnd;
}

// Follow actual elapsed minutes through skipped or repeated local times.
// A wall-clock conversion alone can miss the *first* close in a DST fold.
// The formatter is cached by zone. Only dispatch needs this scan.
export function backupWindowCloseAt(schedule: BackupWindow, now: Date, fallbackTimezone?: string): Date | null {
  const start = parseWindowTime(schedule.windowStart);
  const end = parseWindowTime(schedule.windowEnd);
  if (start === null || end === null || start === end) return null;
  const zone = resolveScheduleTimeZone(schedule.timezone, fallbackTimezone);
  const minute = Math.floor(now.getTime() / 60_000);
  for (let elapsed = 0; elapsed <= 48 * 60; elapsed++) {
    const instant = new Date((minute + elapsed) * 60_000);
    const local = getLocalTimeParts(instant, zone);
    const current = local.hour * 60 + local.minute;
    if (!withinMinutes(current, start, end)) return instant;
  }
  return null;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Selection = Pick<typeof backupSeedSeries.$inferSelect, 'orgId' | 'deviceId' | 'configId' | 'featureLinkId' | 'backupMode'>;
type Layout = {
  storageIdentity: string;
  root: SnapshotKeyRoot;
  incarnationStartedAt: Date | null;
  payload: Record<string, unknown>;
};
type Candidate = {id?: string; snapshotId: string; baseAttestation: {manifestSha256: string} | null};
type Stamp = ReturnType<typeof seedFingerprints> & {
  autoSlice?: boolean;
  ordinal: number;
  baseEpoch: number;
  seriesId: string | null;
  sliceKind: 'seed' | 'reconcile';
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function seedFingerprints({payload, storageIdentity, root, incarnationStartedAt}: Layout) {
  // Absent means helper-local defaults, whereas [] explicitly turns excludes off.
  const filters = Array.isArray(payload.excludes)
    ? [...new Set(payload.excludes.map(s => String(s).trim().replaceAll('\\', '/')))].sort()
    : null;
  return {
    layoutFingerprint: digest([payload.paths, storageIdentity, root.layout, root.prefix, incarnationStartedAt]),
    filterFingerprint: digest(filters),
  };
}

export function buildSeedBlock(stamp: Stamp, candidate: Candidate | null, close: Date | null = null, now = new Date()) {
  const max = stamp.ordinal === 1 && !stamp.autoSlice ? 3600 : 28800;
  const sliceMaxSeconds = close ? Math.min(max, Math.floor((close.getTime() - now.getTime()) / 1000)) : max;
  if (sliceMaxSeconds <= 0) throw new Error('seed_window_closed');
  if (candidate ? !candidate.baseAttestation?.manifestSha256 : stamp.ordinal !== 1 || !stamp.seriesId) {
    throw new Error('base_unavailable');
  }
  return {
    protocolVersion: 1, ...stamp,
    baseSnapshotId: candidate?.snapshotId ?? null,
    baseManifestSha256: candidate?.baseAttestation?.manifestSha256 ?? null,
    sliceMaxSeconds, windowClosesAt: close?.toISOString() ?? null,
    stopPublishSeconds: 900, reserveSeconds: 7200, lowWaterFraction: 0.1,
  };
}
export type SeedBlock = ReturnType<typeof buildSeedBlock>;

export function seedSelectionLock(s: Selection, version: string | null) {
  const key = selectionLockKey(s, backupHelperSupportsQueue(version));
  return sql`select pg_advisory_xact_lock(hashtext('backup-job'), hashtext(${key}))`;
}

// After promotion the base points at a checkpoint in either kind of
// series. The first checkpoint job retains the original complete parent,
// including when a layout restart transfers its protection to another series.
export function laterSeriesSql(owners?: SQL) {
  // Lists can hash the owners once. Single-device and locked reads keep
  // the lookup scoped to the individual series.
  const pinned = owners ? sql`(backup_seed_series.org_id, backup_seed_series.device_id, backup_seed_series.id::text)
    in (${owners})` : sql`EXISTS (
    SELECT 1 FROM backup_jobs pin WHERE pin.org_id = backup_seed_series.org_id
      AND pin.device_id = backup_seed_series.device_id AND pin.seed_series_id IS NOT NULL
      AND pin.status = 'checkpointed' AND pin.seed_ordinal = 1 AND pin.base_snapshot_id IS NOT NULL
      AND coalesce(pin.seed_result->>'protectedSeriesId', pin.seed_series_id::text) = backup_seed_series.id::text
  )`;
  return sql<boolean>`((
    backup_seed_series.epoch = 0 AND backup_seed_series.phase = 'reconciling'
    AND backup_seed_series.base_snapshot_db_id IS NOT NULL
  ) OR ${pinned})`;
}

// An ordinary start need not join the series or even pass through the seed
// planner. Match the dispatch job and the candidate's job to the open owner.
// After promotion its base pointer names a part, so follow the original pin.
export function openSeriesParentSql(orgId: string, jobId: string) {
  return sql<boolean>`exists (
    select 1 from backup_seed_series active
    join backup_jobs demand on demand.id = ${jobId} and demand.org_id = active.org_id
      and demand.device_id = active.device_id and demand.config_id = active.config_id
      and demand.feature_link_id is not distinct from active.feature_link_id
      and demand.backup_mode is not distinct from active.backup_mode
    where active.org_id = ${orgId} and active.closed_at is null
      and active.org_id = ${backupSnapshots.orgId} and active.device_id = ${backupSnapshots.deviceId}
      and active.config_id = ${backupSnapshots.configId} and active.storage_identity = ${backupSnapshots.storageIdentity}
      and active.org_id = ${backupJobs.orgId} and active.device_id = ${backupJobs.deviceId}
      and active.config_id = ${backupJobs.configId}
      and active.feature_link_id is not distinct from ${backupJobs.featureLinkId}
      and active.backup_mode is not distinct from ${backupJobs.backupMode}
      and ((active.epoch = 0 and active.phase = 'reconciling' and active.base_snapshot_db_id = ${backupSnapshots.id})
        or exists (
          select 1 from backup_jobs pin
          where pin.org_id = active.org_id and pin.device_id = active.device_id and pin.config_id = active.config_id
            and pin.storage_identity = active.storage_identity and pin.base_snapshot_id = ${backupSnapshots.snapshotId}
            and pin.feature_link_id is not distinct from active.feature_link_id
            and pin.backup_mode is not distinct from active.backup_mode
            and pin.status = 'checkpointed' and pin.seed_ordinal = 1 and pin.seed_series_id is not null
            and coalesce(pin.seed_result->>'protectedSeriesId', pin.seed_series_id::text) = active.id::text
        ))
  )`;
}

async function priorComplete(tx: Tx, selection: Selection, since?: Date, previousBase?: string | null) {
  const [prior] = await tx.select({id: backupSnapshots.id}).from(backupSnapshots)
    .innerJoin(backupJobs, eq(backupJobs.id, backupSnapshots.jobId)).where(and(
      eq(backupSnapshots.orgId, selection.orgId), eq(backupSnapshots.deviceId, selection.deviceId),
      eq(backupSnapshots.configId, selection.configId), isNull(backupSnapshots.seedDroppedAt),
      sql`${backupJobs.featureLinkId} IS NOT DISTINCT FROM ${selection.featureLinkId}`,
      sql`${backupJobs.backupMode} IS NOT DISTINCT FROM ${selection.backupMode}`,
      previousBase ? and(
        inArray(backupJobs.status, ['completed', 'completed_with_errors']),
        sql`${backupSnapshots.id} <> ${previousBase}`,
        isNull(backupSnapshots.coverageKind),
        sql`EXISTS (SELECT 1 FROM backup_snapshot_attestations a
          WHERE a.snapshot_db_id = ${backupSnapshots.id} AND a.job_id = ${backupJobs.id} AND a.status = 'verified')`,
      ) : inArray(backupJobs.status, RESTORABLE_BACKUP_JOB_STATUSES),
      since ? sql`coalesce(${backupJobs.completedAt}, ${backupJobs.createdAt}) >= ${since.toISOString()}::timestamptz` : undefined,
      sql`${backupSnapshots.coverageKind} IS DISTINCT FROM 'seed_checkpoint'`,
    )).limit(1);
  return prior;
}

// A restart keeps the original grace period. After an ordinary backup,
// the SLA worker resolves held breaches without sending a stale alert.
export async function supersedeSeed(
  tx: Tx, id: string, orgId: string, deviceId: string, now: Date,
  closeReason: 'base_lost' | 'ordinary_backup_completed' | 'layout_changed' | 'selection_changed' | 'policy_changed',
  restarting = false,
) {
  await tx.update(backupSeedSeries).set({
    phase: 'superseded', closedAt: now, updatedAt: now, closeReason,
  }).where(and(eq(backupSeedSeries.id, id), eq(backupSeedSeries.orgId, orgId),
    eq(backupSeedSeries.deviceId, deviceId), isNull(backupSeedSeries.closedAt)));
  if (restarting || closeReason === 'ordinary_backup_completed') return;
  await tx.update(backupSlaEvents).set({
    notificationHeld: false,
    details: sql`coalesce(${backupSlaEvents.details}, '{}'::jsonb) || jsonb_build_object('seedReleasePending', true)`,
  }).where(and(eq(backupSlaEvents.orgId, orgId), eq(backupSlaEvents.deviceId, deviceId),
    eq(backupSlaEvents.eventType, 'rpo_breach'), eq(backupSlaEvents.notificationHeld, true),
    isNull(backupSlaEvents.resolvedAt)));
}

type Restart = Pick<typeof backupSeedSeries.$inferSelect, 'id' | 'openedAt' | 'bytesCovered' | 'baseSnapshotDbId' | 'epoch'>;

async function restartSeries(tx: Tx, series: Restart, selection: Selection, storageIdentity: string,
  fingerprints: ReturnType<typeof seedFingerprints>, baseSnapshotDbId?: string) {
  const {orgId, deviceId, configId, featureLinkId, backupMode} = selection;
  const [opened] = await tx.insert(backupSeedSeries).values({
    orgId, deviceId, configId, featureLinkId, backupMode, storageIdentity, ...fingerprints, phase: baseSnapshotDbId ? 'reconciling' : 'inventorying',
    baseSnapshotDbId, restartedFromBytes: series.bytesCovered,
    openedAt: series.openedAt,
  }).returning({id: backupSeedSeries.id});
  if (!opened) throw new Error('base_unavailable');
  // Move responsibility for replacing the original restore point in the
  // same transaction. Keep the old job's lineage intact across restarts.
  await tx.update(backupJobs).set({
    seedResult: sql`coalesce(${backupJobs.seedResult}, '{}'::jsonb)
      || jsonb_build_object('protectedSeriesId', ${opened.id}::text)`,
  }).where(and(
    eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId), eq(backupJobs.configId, configId),
    eq(backupJobs.seedOrdinal, 1), eq(backupJobs.status, 'checkpointed'),
    sql`${backupJobs.baseSnapshotId} is not null`,
    sql`coalesce(${backupJobs.seedResult}->>'protectedSeriesId', ${backupJobs.seedSeriesId}::text) = ${series.id}`,
  ));
  return opened.id;
}

export async function prepareSeedDispatch(tx: Tx, input: Layout & {
  jobId: string; deviceId: string; orgId: string; configId: string; autoSlice?: boolean; ordinaryOnly?: boolean;
  laterDisabled?: boolean;
}) {
  const {jobId, deviceId, orgId, configId, storageIdentity} = input;
  const [job] = await tx.select({
    featureLinkId: backupJobs.featureLinkId, backupMode: backupJobs.backupMode,
    seedSeriesId: backupJobs.seedSeriesId, seedOrdinal: backupJobs.seedOrdinal, seedResult: backupJobs.seedResult,
    backupVersion: devices.backupVersion, type: backupJobs.type,
  }).from(backupJobs).innerJoin(devices, eq(backupJobs.deviceId, devices.id)).where(and(
    eq(backupJobs.id, jobId), eq(backupJobs.deviceId, deviceId), eq(backupJobs.orgId, orgId),
    eq(backupJobs.configId, configId), eq(devices.orgId, orgId),
    inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES),
  )).limit(1);
  if (!job) throw new Error('base_unavailable');
  const selection = {deviceId, orgId, configId, featureLinkId: job.featureLinkId, backupMode: job.backupMode};
  await tx.execute(seedSelectionLock(selection, job.backupVersion));
  const [series] = await tx.select({...getTableColumns(backupSeedSeries), laterSeries: laterSeriesSql()})
    .from(backupSeedSeries).where(and(
      eq(backupSeedSeries.orgId, orgId), eq(backupSeedSeries.deviceId, deviceId), eq(backupSeedSeries.configId, configId),
      sql`${backupSeedSeries.featureLinkId} IS NOT DISTINCT FROM ${job.featureLinkId}`,
      sql`${backupSeedSeries.backupMode} IS NOT DISTINCT FROM ${job.backupMode}`,
      isNull(backupSeedSeries.closedAt),
    )).for('update');
  const fingerprints = seedFingerprints(input);
  if (job.seedSeriesId && job.seedSeriesId !== series?.id) {
    // No retry to detach. Let the worker report the gate that cancelled this dispatch.
    if (input.ordinaryOnly) return undefined;
    throw new Error('base_unavailable');
  }
  // Only a later run at epoch zero can fall back to its ordinary complete
  // base. Other joined jobs still require a seed-capable dispatch.
  const epochZeroRetry = series?.phase === 'reconciling' && series.epoch === 0 &&
    series.nextOrdinal === 1 && !!series.baseSnapshotDbId;
  // Scheduled catch-ups can spend hours in the queue after joining. If
  // slicing has since stopped, select an ordinary base, never a checkpoint.
  const later = series && (series.laterSeries || epochZeroRetry);
  // The organization may have lost the setting for later backups while the job
  // waited in the queue. The next backup is then an ordinary one. A
  // continuation that the monitor queued does not run, except at epoch zero:
  // it has the complete base and runs once, as an ordinary backup.
  const ordinaryOnly = input.ordinaryOnly || (!!later && !!input.laterDisabled);
  const fallback = later && (series.hold || series.reconcileAttempts >= 3 || ordinaryOnly) &&
    job.seedOrdinal == null && (job.type === 'scheduled' || job.type === 'manual');
  const ordinaryRetry = !!job.seedSeriesId && (Boolean(fallback) || (!input.autoSlice && epochZeroRetry));
  if (ordinaryOnly && !ordinaryRetry) return undefined;
  const layoutChanged = series && (series.layoutFingerprint !== fingerprints.layoutFingerprint ||
    series.storageIdentity !== storageIdentity);
  // Creation leaves destination refusals unstamped. Only dispatch knows the
  // actual layout. A change can start a fresh series, never join the one
  // bypassed at creation or retry the same unsupported destination.
  const retryDestination = series?.hold === 'unsupported_destination' && layoutChanged;
  if (fallback && !job.seedSeriesId) return undefined;
  if (series && !job.seedSeriesId && (!retryDestination || series.pendingSnapshotDbId)) return undefined;
  const recovered = series && (series.hold === 'helper_downgraded' || series.hold === 'waiting_for_window' ||
    (series.hold === 'paused' && series.holdReason === 'seeding_disabled') || retryDestination);
  if (series && !fallback && (series.pendingSnapshotDbId || (series.hold && !recovered))) throw new Error('seed_not_due');
  const policy = job.featureLinkId
    ? await (await import('./featureConfigResolver')).resolveBackupConfigForDevice(deviceId)
    : null;
  if (job.featureLinkId && (policy?.featureLinkId !== job.featureLinkId || policy.configId !== configId)) {
    if (job.seedSeriesId) throw new Error('seed_not_due');
    return undefined;
  }
  const now = new Date();
  const schedule = (policy?.settings?.schedule ?? {}) as BackupWindow;
  const close = backupWindowCloseAt(schedule, now, policy?.resolvedTimezone);
  const saved = (job.seedResult as {dispatch?: Record<string, unknown>} | null)?.dispatch;
  const previousTrial = saved?.autoSlice === true ? saved : undefined;
  if (previousTrial && ((!input.autoSlice && !ordinaryRetry) || previousTrial.orgId !== orgId ||
      previousTrial.layoutFingerprint !== fingerprints.layoutFingerprint ||
      previousTrial.filterFingerprint !== fingerprints.filterFingerprint)) throw new Error('base_unavailable');
  const first = { autoSlice: input.autoSlice, ordinaryRetry, previousTrial, ...selection, storageIdentity, jobId, fingerprints, close, seriesId: null,
    restart: null as Restart | null, retryStamped: !series && job.seedOrdinal != null, priorCompleteBase: null,
    ownsExpiredBase: false, ordinal: 1, baseEpoch: 0, sliceKind: 'seed' as const };
  if (fallback) return first;
  const windowClosed = close && close <= now;
  if (windowClosed || (series?.nextEligibleAt && series.nextEligibleAt > now)) {
    if (job.seedSeriesId) throw new Error(windowClosed ? 'seed_window_closed' : 'seed_not_due');
    // Keep this run ordinary and let the monitor restart when due.
    if (series && retryDestination) {
      await tx.update(backupSeedSeries).set({hold: null, holdReason: null, updatedAt: now})
        .where(eq(backupSeedSeries.id, series.id));
    }
    return undefined;
  }
  if (!series) return first;
  // A new selection must run the ordinary base search, including the root,
  // incarnation and attestation checks. Only transfer the pin once that
  // search has found and locked a complete base for the new layout.
  if (layoutChanged && series.laterSeries) {
    if (job.seedOrdinal != null) throw new Error('base_unavailable');
    await supersedeSeed(tx, series.id, orgId, deviceId, now, 'selection_changed', true);
    await tx.update(backupJobs).set({seedSeriesId: null}).where(and(eq(backupJobs.id, jobId),
      eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId)));
    return {...first, restart: series};
  }
  if (ordinaryRetry && layoutChanged) return first;

  // An ordinary backup can finish while seeding is disabled. Limit this to
  // completions since opening so a layout restart may still retry from zero.
  const stale = !layoutChanged && series.epoch === 0 &&
    (!series.baseSnapshotDbId || series.phase === 'reconciling') &&
    await priorComplete(tx, selection, series.openedAt, series.baseSnapshotDbId);
  if (layoutChanged || stale) {
    await supersedeSeed(tx, series.id, orgId, deviceId, now,
      layoutChanged ? 'layout_changed' : 'ordinary_backup_completed', layoutChanged);
    if (stale) {
      await tx.update(backupJobs).set({
        seedSeriesId: null, seedOrdinal: null, seedBaseEpoch: null, seedSliceKind: null, seedResult: null,
      }).where(and(eq(backupJobs.id, jobId), eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId)));
      return first;
    }
    const seriesId = await restartSeries(tx, series, selection, storageIdentity, fingerprints);
    return {...first, seriesId};
  }
  if (!ordinaryRetry && (recovered || series.filterFingerprint !== fingerprints.filterFingerprint)) {
    await tx.update(backupSeedSeries).set({
      ...(recovered ? {hold: null, holdReason: null} : {}),
      ...(series.filterFingerprint !== fingerprints.filterFingerprint ? {bytesCovered: null} : {}),
      filterFingerprint: fingerprints.filterFingerprint, updatedAt: now,
    }).where(eq(backupSeedSeries.id, series.id));
  }
  return { ...first, seriesId: series.id,
    priorCompleteBase: series.epoch === 0 ? series.baseSnapshotDbId : null,
    // The open automatic series protects its complete base past expiry. A
    // first-backup series that lost its base to expiry closes, as before.
    ownsExpiredBase: epochZeroRetry,
    ordinal: series.nextOrdinal, baseEpoch: series.epoch,
    sliceKind: series.phase === 'reconciling' ? 'reconcile' as const : 'seed' as const };
}

/**
 * A series can close without a file that takes longer than one run allows, and
 * so would every later backup in parts. An ordinary backup has no window that
 * ends it, so the first one that starts from such a closing part is ordinary.
 * It is one turn, whatever comes of it: a device whose ordinary backups never
 * finish keeps its backups in parts. The closing job names the job that has the
 * turn. Only a job that ended before it started gives it back. The caller holds
 * the selection lock.
 */
async function takesOrdinaryTurn(tx: Tx, {jobId, orgId, deviceId}: Selection & {jobId: string}, baseId: string) {
  const own = (id: string) => and(eq(backupJobs.id, id), eq(backupJobs.orgId, orgId), eq(backupJobs.deviceId, deviceId));
  const [closing] = await tx.select({
    jobId: backupJobs.id, takenBy: sql<string | null>`${backupJobs.seedResult}->>'ordinaryJobId'`,
  }).from(backupSnapshots).innerJoin(backupJobs, eq(backupJobs.id, backupSnapshots.jobId)).where(and(
    eq(backupSnapshots.id, baseId), eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.deviceId, deviceId),
    eq(backupSnapshots.coverageKind, 'selection_complete'), sql`${backupJobs.seedResult}->'seedTooLargeFiles' IS NOT NULL`,
  )).limit(1);
  if (!closing) return false;
  if (closing.takenBy === jobId) return true;
  if (closing.takenBy) {
    const [taker] = await tx.select({startedAt: backupJobs.startedAt, status: backupJobs.status})
      .from(backupJobs).where(own(closing.takenBy)).limit(1);
    const givenBack = taker && !taker.startedAt && !(IN_FLIGHT_BACKUP_JOB_STATUSES as readonly string[]).includes(taker.status);
    if (!givenBack) return false;
  }
  await tx.update(backupJobs).set({
    seedResult: sql`${backupJobs.seedResult} || jsonb_build_object('ordinaryJobId', ${jobId}::text)`,
  }).where(own(closing.jobId));
  return true;
}

export async function stampSeedDispatch(
  tx: Tx, plan: NonNullable<Awaited<ReturnType<typeof prepareSeedDispatch>>>, candidate: Candidate | null,
) {
  const {jobId, fingerprints, ordinal, baseEpoch, sliceKind, ...identity} = plan;
  let {seriesId} = identity;
  if (plan.priorCompleteBase && !candidate) throw new Error('base_unavailable');
  const retry = !!seriesId && !!plan.priorCompleteBase && sliceKind === 'reconcile';
  const mayAuto = !!plan.autoSlice && !!candidate && (retry || (!seriesId && (!plan.retryStamped || !!plan.previousTrial)));
  // An open series and a job that was already sent as a part keep their way.
  const fresh = mayAuto && !!candidate.id && !seriesId && !plan.previousTrial && !plan.restart;
  const auto = mayAuto && !(fresh && await takesOrdinaryTurn(tx, plan, candidate.id!));
  if (plan.previousTrial && ((!auto && !plan.ordinaryRetry) || (plan.previousTrial.retrySeriesId ?? null) !== seriesId ||
      plan.previousTrial.baseSnapshotDbId !== candidate?.id ||
      plan.previousTrial.baseManifestSha256 !== candidate?.baseAttestation?.manifestSha256)) throw new Error('base_unavailable');
  if (plan.restart && auto && candidate?.id) {
    seriesId = await restartSeries(tx, plan.restart, plan, plan.storageIdentity, fingerprints, candidate.id);
  }
  if (plan.ordinaryRetry) {
    // Keep the series and its protection until a verified completion is
    // observed. This job must accept an ordinary result without seed echoes.
    const [detached] = await tx.update(backupJobs).set({
      seedSeriesId: null, seedOrdinal: null, seedBaseEpoch: null, seedSliceKind: null, seedResult: null,
    }).where(and(eq(backupJobs.id, jobId), eq(backupJobs.orgId, plan.orgId), eq(backupJobs.deviceId, plan.deviceId),
      inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES))).returning({id: backupJobs.id});
    if (!detached) throw new Error('base_unavailable');
    return undefined;
  }
  // A seed pass skips covered names until reconciliation. Use the ordinary
  // incremental path unless an older dispatch already stamped this job.
  if (!auto && !seriesId && candidate && !plan.retryStamped) {
    if (!candidate.baseAttestation?.manifestSha256) throw new Error('base_unavailable');
    return undefined;
  }
  if (!seriesId && !candidate) {
    if (plan.restart) return undefined;
    // An ordinary full fallback (e.g. no *verified* base) is not a first backup.
    const prior = await priorComplete(tx, plan);
    if (prior) return undefined;
    const [opened] = await tx.insert(backupSeedSeries).values({
      orgId: plan.orgId, configId: plan.configId, deviceId: plan.deviceId,
      featureLinkId: plan.featureLinkId, backupMode: plan.backupMode,
      storageIdentity: plan.storageIdentity, ...fingerprints, phase: 'inventorying',
    }).returning({id: backupSeedSeries.id});
    if (!opened) throw new Error('base_unavailable');
    seriesId = opened.id;
  }
  if (auto && !candidate?.id) throw new Error('base_unavailable');
  // Even on an epoch-zero retry the helper requires a null wire series.
  // Keep the existing series on the job so publication can lock it again.
  const block = buildSeedBlock({
    seriesId: auto ? null : seriesId, ordinal, baseEpoch, sliceKind: auto ? 'reconcile' : sliceKind,
    ...(auto ? {autoSlice: true} : {}), ...fingerprints,
  }, candidate, plan.close);
  const dispatch = plan.previousTrial ?? (auto ? {
    ...fingerprints, autoSlice: true, orgId: plan.orgId, baseSnapshotDbId: candidate!.id,
    baseManifestSha256: block.baseManifestSha256, dispatchedAt: new Date().toISOString(),
    ...(seriesId ? {retrySeriesId: seriesId} : {}),
  } : fingerprints);
  const [stamped] = await tx.update(backupJobs).set({
    seedSeriesId: seriesId, seedOrdinal: ordinal, seedBaseEpoch: baseEpoch, seedSliceKind: block.sliceKind,
    // A later run may need to open a series at publish. Keep its dispatch-time
    // fingerprints through progress updates, never reconstruct them from mutable policy.
    seedResult: {dispatch}, fullBackupReason: null,
  }).where(and(eq(backupJobs.id, jobId), eq(backupJobs.orgId, plan.orgId), eq(backupJobs.deviceId, plan.deviceId),
    inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES))).returning({id: backupJobs.id});
  if (!stamped) throw new Error('base_unavailable');
  return block;
}

