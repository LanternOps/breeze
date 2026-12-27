/**
 * What a backup job says about an unfinished backup that runs out of time.
 *
 * The next run continues an interrupted file backup, but only for
 * SNAPSHOT_TAKEOVER_MAX_AGE_MS after it began. After that a run starts from
 * the beginning, so a device that needs more upload time than that never
 * finishes one. Two things are said:
 *   - on the run that had to start over: `startedOver`, stored in the job's
 *     seed_result when the resume is refused for age alone
 *     (backupStorageWriteSessions.ts), so it does not depend on the agent;
 *   - on the interrupted run before it: `finishForecast`, worked out on read
 *     from the counters of the runs that continued the same backup. Nothing is
 *     stored: it disappears when a later run continues or replaces the backup.
 * The page has the words for both.
 */
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { BackupFinishForecast } from '@breeze/shared';
import { db } from '../db';
import { backupJobs, backupSnapshotIdReservations } from '../db/schema';
import { SNAPSHOT_TAKEOVER_MAX_AGE_MS } from './backupSnapshotIdReservations';

const HOUR_MS = 60 * 60 * 1000;

// ── The run that started over ───────────────────────────────────────────────

/** seed_result of a job whose earlier unfinished backup was too old to continue. */
export function markStartedOver() {
  return sql`COALESCE(${backupJobs.seedResult}, '{}'::jsonb) || '{"startedOver":true}'::jsonb`;
}

/** A seed_result that replaces the stored one, but keeps that mark. */
export function keepStartedOver(result: Record<string, unknown>) {
  return sql`CASE WHEN ${startedOverColumn()} THEN '{"startedOver":true}'::jsonb ELSE '{}'::jsonb END
    || ${JSON.stringify(result)}::jsonb`;
}

export function startedOverColumn() {
  return sql<boolean>`coalesce(${backupJobs.seedResult}->'startedOver' = 'true'::jsonb, false)`;
}

// Written by the agent when any resume is refused (backup.go, runPassAttempt).
// It says that the earlier run was another job's, which is not why.
const DISCARD_NOTE =
  "journal_discarded_other_run: an interrupted run's checkpoint for a different (?:job|snapshot) was discarded; this run started a new snapshot";
const DISCARD_NOTE_PATTERN = new RegExp(`${DISCARD_NOTE}; |(?:; )?${DISCARD_NOTE}`);

/** The job without the agent's own line about it, when `startedOver` says it in words. */
export function withoutDiscardNote<T extends { startedOver?: boolean; errorLog?: string | null; warning?: string | null }>(job: T): T {
  if (!job.startedOver) return job;
  const strip = (text: string | null | undefined) => text ? text.replace(DISCARD_NOTE_PATTERN, '') || null : text;
  return { ...job, errorLog: strip(job.errorLog), warning: strip(job.warning) };
}

// ── The interrupted run before it ───────────────────────────────────────────

/** One of the runs that worked on the same unfinished backup. */
export type UnfinishedRun = {
  startedAt: Date | null;
  completedAt: Date | null;
  lastProgressAt: Date | null;
  /** The whole selection. */
  totalSize: number | null;
  totalFiles: number | null;
  /** Files done in all, those of the runs before included. */
  fileCount: number | null;
  /** Bytes done in all. An older agent reports them as transferredSize. */
  bytesProcessed: number | null;
  transferredSize: number | null;
};

/** Less than this says little about how fast a backup is. */
const MIN_OBSERVED_MS = 12 * HOUR_MS;
/** After a longer pause the speed so far says little about the days to come. */
const MAX_PAUSE_MS = 24 * HOUR_MS;
/**
 * A run that begins just before the limit may go on for this long: the longest
 * a backup job may run (STORAGE_WRITE_SESSION_DEADLINE_MS).
 */
const LAST_RUN_MS = 24 * HOUR_MS;
/** The rest must need this many times the time there is. Connections vary. */
const DOUBT_FACTOR = 1.5;

/**
 * How long an interrupted backup still needs, and how long it has, when it
 * clearly cannot finish in time; null in every other case.
 *
 * The speed is what was done since the backup began, pauses included, so it
 * holds for a device that uploads only at night. An upload costs time for each
 * file and for each byte. With both counted, the rest takes at least the
 * smaller of the two shares, whatever the mix of small and large files is.
 */
export function forecastBackupFinish(input: { issuedAt: Date; runs: UnfinishedRun[]; now: Date }): BackupFinishForecast | null {
  const issued = input.issuedAt.getTime();
  const left = issued + SNAPSHOT_TAKEOVER_MAX_AGE_MS - input.now.getTime();
  if (left < HOUR_MS) return null;

  const runs = input.runs
    .flatMap((run) => run.startedAt
      ? [{ ...run, start: run.startedAt.getTime(), end: (run.lastProgressAt ?? run.completedAt ?? run.startedAt).getTime() }]
      : [])
    .sort((a, b) => a.start - b.start);
  if (runs.length === 0 || runs.some((run, i) => i > 0 && run.start - runs[i - 1]!.end > MAX_PAUSE_MS)) return null;
  const observed = runs[runs.length - 1]!.end - issued;
  if (observed < MIN_OBSERVED_MS) return null;

  // A run that stopped while it checked the earlier uploads reports less.
  const doneBytes = Math.max(...runs.map((run) => run.bytesProcessed ?? run.transferredSize ?? 0));
  const doneFiles = Math.max(...runs.map((run) => run.fileCount ?? 0));
  const scanned = runs.filter((run) => run.totalSize && run.totalFiles).pop();
  if (!scanned || doneBytes <= 0 || doneFiles <= 0) return null;
  const need = observed * Math.min(scanned.totalSize! / doneBytes - 1, scanned.totalFiles! / doneFiles - 1);
  if (need <= DOUBT_FACTOR * (left + LAST_RUN_MS)) return null;
  return { needHours: Math.round(need / HOUR_MS), leftHours: Math.floor(left / HOUR_MS) };
}

type ForecastJob = Pick<typeof backupJobs.$inferSelect, 'id' | 'status' | 'snapshotId' | 'seedOrdinal' | 'baseSnapshotId' | 'completedAt'>;

/**
 * The forecast of each interrupted job that has one. Only for the last run of
 * a backup that the next run may still continue. A run with an earlier restore
 * point to build on is left out: how much of the rest is unchanged, and so not
 * uploaded again, is not known. Runs inside the request's RLS scope.
 */
export async function loadFinishForecasts(jobs: ForecastJob[], now: Date = new Date()): Promise<Map<string, BackupFinishForecast>> {
  const oldest = new Date(now.getTime() - SNAPSHOT_TAKEOVER_MAX_AGE_MS);
  const ids = jobs
    .filter((job) => (job.status === 'failed' || job.status === 'cancelled')
      && job.snapshotId && !job.baseSnapshotId && job.seedOrdinal == null
      && job.completedAt && job.completedAt > oldest)
    .map((job) => job.id);
  const forecasts = new Map<string, BackupFinishForecast>();
  if (ids.length === 0) return forecasts;

  const unfinished = await db
    .select({
      jobId: backupJobs.id,
      snapshotId: backupSnapshotIdReservations.snapshotId,
      issuedAt: backupSnapshotIdReservations.createdAt,
    })
    .from(backupSnapshotIdReservations)
    .innerJoin(backupJobs, and(
      eq(backupJobs.id, backupSnapshotIdReservations.currentJobId),
      eq(backupJobs.snapshotId, backupSnapshotIdReservations.snapshotId),
    ))
    .where(and(
      inArray(backupSnapshotIdReservations.currentJobId, ids),
      eq(backupSnapshotIdReservations.source, 'server_minted'),
      inArray(backupSnapshotIdReservations.state, ['reserved', 'abandoned']),
      isNull(backupSnapshotIdReservations.publishedSnapshotDbId),
      gt(backupSnapshotIdReservations.createdAt, oldest),
      // A later run that has a backup of its own replaced this one.
      sql`NOT EXISTS (SELECT 1 FROM backup_jobs newer
        WHERE newer.device_id = ${backupJobs.deviceId}
          AND newer.config_id = ${backupJobs.configId}
          AND newer.backup_mode IS NOT DISTINCT FROM ${backupJobs.backupMode}
          AND newer.created_at > ${backupJobs.createdAt}
          AND newer.snapshot_id IS NOT NULL)`,
    ));
  if (unfinished.length === 0) return forecasts;

  const runs = await db
    .select({
      snapshotId: backupJobs.snapshotId,
      startedAt: backupJobs.startedAt,
      completedAt: backupJobs.completedAt,
      lastProgressAt: backupJobs.lastProgressAt,
      totalSize: backupJobs.totalSize,
      totalFiles: backupJobs.totalFiles,
      fileCount: backupJobs.fileCount,
      transferredSize: backupJobs.transferredSize,
      bytesProcessed: sql<number | null>`(${backupJobs.seedResult}->>'bytesProcessed')::double precision`,
    })
    .from(backupJobs)
    .where(inArray(backupJobs.snapshotId, unfinished.map((row) => row.snapshotId)));
  for (const { jobId, snapshotId, issuedAt } of unfinished) {
    const forecast = forecastBackupFinish({ issuedAt, runs: runs.filter((run) => run.snapshotId === snapshotId), now });
    if (forecast) forecasts.set(jobId, forecast);
  }
  return forecasts;
}
