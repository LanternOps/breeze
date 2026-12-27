/**
 * What a backup job says about an unfinished backup that runs out of time.
 *
 * The next run continues an interrupted file backup, but only for
 * SNAPSHOT_TAKEOVER_MAX_AGE_MS after it began. After that a run starts from
 * the beginning, so a device that needs more upload time than that never
 * finishes one. Two things are said:
 *   - on the run that had to start over: `startedOver`, stored in the job's
 *     seed_result by backupStorageWriteSessions.ts, so it does not depend on
 *     the agent: when the resume is refused for age alone, or when the job is
 *     sent and the backup before it is already too old (an agent drops its own
 *     record of a backup after 7 days, and then does not ask);
 *   - on the interrupted run before it: `finishForecast`, worked out on read
 *     from the counters of the runs that continued the same backup. Nothing is
 *     stored: it disappears when a later run continues or replaces the backup.
 * The page has the words for both.
 */
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { BackupFinishForecast } from '@breeze/shared';
import { db } from '../db';
import { backupJobs, backupSnapshotIdReservations } from '../db/schema';
import { SNAPSHOT_TAKEOVER_MAX_AGE_MS, snapshotIdIssuedAt } from './backupSnapshotIdReservations';

const HOUR_MS = 60 * 60 * 1000;

// ── The run that started over ───────────────────────────────────────────────

const markedColumn = () => sql<boolean>`coalesce(${backupJobs.seedResult}->'startedOver' = 'true'::jsonb, false)`;

/** seed_result of a job whose earlier unfinished backup was too old to continue. */
export function markStartedOver() {
  return sql`COALESCE(${backupJobs.seedResult}, '{}'::jsonb) || '{"startedOver":true}'::jsonb`;
}

/** A seed_result that replaces the stored one, but keeps that mark. */
export function keepStartedOver(result: Record<string, unknown>) {
  return sql`CASE WHEN ${markedColumn()} THEN '{"startedOver":true}'::jsonb ELSE '{}'::jsonb END
    || ${JSON.stringify(result)}::jsonb`;
}

/**
 * The mark, once the helper has begun the run: a job that never left the queue
 * started nothing. Until the helper's first signal started_at is the time of
 * dispatch, and a queued job has none.
 */
export function startedOverColumn() {
  return sql<boolean>`(${markedColumn()} AND ${backupJobs.startedAt} IS NOT NULL AND ${backupJobs.lastKeepaliveAt} IS NOT NULL)`;
}

/**
 * Whether another run (`FROM backup_jobs other`) got as far as its files. The
 * helper decides before that whether it continues the earlier backup or begins
 * its own, so a run that ended sooner changed nothing for the backup before it.
 */
const otherReachedFiles = () => sql`(other.last_progress_at IS NOT NULL
  OR other.status NOT IN ('pending', 'running', 'failed', 'cancelled'))`;

/** Clocks of the server and the database may differ. */
const TOO_OLD_MARGIN_MS = 60 * 60 * 1000;

/**
 * Whether the backup before this job was left unfinished and is too old to
 * continue. For a file backup that is sent for the first time: it can then
 * only start from the beginning. Only what the rows prove counts: the last run
 * of the same device, configuration and selection ended without a restore
 * point, for the same destination and base, and its backup holds uploads. A
 * job without a recorded selection (a policy without a backup profile) is
 * left out. The age is read from the id, which outlives its reservation.
 */
export async function earlierBackupTooOld(jobId: string, now: Date): Promise<boolean> {
  const [earlier] = await db.execute<{ snapshot_id: string }>(sql`
    SELECT earlier.snapshot_id
      FROM backup_jobs own
      JOIN LATERAL (
        SELECT * FROM backup_jobs other
         WHERE other.device_id = own.device_id AND other.org_id = own.org_id AND other.config_id = own.config_id
           AND other.backup_mode = own.backup_mode AND other.mode_targets = own.mode_targets
           AND other.created_at < own.created_at AND ${otherReachedFiles()}
         ORDER BY other.created_at DESC LIMIT 1
      ) earlier ON true
     WHERE own.id = ${jobId} AND own.backup_mode = 'file'
       AND own.seed_ordinal IS NULL AND earlier.seed_ordinal IS NULL
       AND earlier.status IN ('failed', 'cancelled')
       AND earlier.storage_identity = own.storage_identity
       AND NULLIF(earlier.base_snapshot_id, '') IS NOT DISTINCT FROM NULLIF(own.base_snapshot_id, '')
       AND EXISTS (SELECT 1 FROM backup_jobs run WHERE run.snapshot_id = earlier.snapshot_id
         AND COALESCE((run.seed_result->>'bytesProcessed')::double precision, run.transferred_size, 0) > 0)
       AND NOT EXISTS (SELECT 1 FROM backup_snapshots s WHERE s.snapshot_id = earlier.snapshot_id)`);
  const issued = earlier ? snapshotIdIssuedAt(earlier.snapshot_id) : null;
  return !!issued && now.getTime() - issued.getTime() > SNAPSHOT_TAKEOVER_MAX_AGE_MS + TOO_OLD_MARGIN_MS;
}

// Written by the agent when any resume is refused (backup.go, runPassAttempt).
// It says that the earlier run was another job's, which is not why.
const DISCARD_NOTE =
  "journal_discarded_other_run: an interrupted run's checkpoint for a different (?:job|snapshot) was discarded; this run started a new snapshot";
// The note goes with what joined it to the next one, or else to the one before.
const DISCARD_NOTE_PATTERN = new RegExp(`^${DISCARD_NOTE}(?:; | \\|\\| |\\n)?|(?:; )?${DISCARD_NOTE}`);

/** The job without the agent's own line about it, when `startedOver` says it in words. */
export function withoutDiscardNote<T extends { startedOver?: boolean; errorLog?: string | null; warning?: string | null }>(job: T): T {
  if (!job.startedOver) return job;
  const strip = (text: string | null | undefined) => text ? text.replace(DISCARD_NOTE_PATTERN, '') || null : text;
  return { ...job, errorLog: strip(job.errorLog), warning: strip(job.warning) };
}

// ── The interrupted run before it ───────────────────────────────────────────

/** One of the runs that worked on the same unfinished backup. */
export type UnfinishedRun = {
  createdAt: Date;
  /** When the helper began it: its first signal overwrites the time of dispatch (backupProgress.ts). */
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
 * The speed is what was done in the runs and the pauses between them, so it
 * holds for a device that uploads only at night. The time a run waited in line
 * on the device is neither work nor pause. An upload costs time for each
 * file and for each byte. With both counted, the rest takes at least the
 * smaller of the two shares, whatever the mix of small and large files is.
 */
export function forecastBackupFinish(input: { issuedAt: Date; runs: UnfinishedRun[]; now: Date }): BackupFinishForecast | null {
  const left = input.issuedAt.getTime() + SNAPSHOT_TAKEOVER_MAX_AGE_MS - input.now.getTime();
  if (left < HOUR_MS) return null;

  const runs = input.runs
    .flatMap((run) => run.startedAt
      ? [{ ...run, created: run.createdAt.getTime(), start: run.startedAt.getTime(), end: (run.lastProgressAt ?? run.completedAt ?? run.startedAt).getTime() }]
      : [])
    .sort((a, b) => a.start - b.start);
  const pauses = runs.slice(1).map((run, i) => Math.max(0, run.created - runs[i]!.end));
  if (pauses.some((pause) => pause > MAX_PAUSE_MS)) return null;
  const observed = [...runs.map((run) => run.end - run.start), ...pauses].reduce((sum, time) => sum + time, 0);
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
      // A later run that began a backup of its own replaced this one. It gets an
      // id when it is sent, so the id alone does not say that.
      sql`NOT EXISTS (SELECT 1 FROM backup_jobs other
        WHERE other.device_id = ${backupJobs.deviceId}
          AND other.config_id = ${backupJobs.configId}
          AND other.backup_mode IS NOT DISTINCT FROM ${backupJobs.backupMode}
          AND other.created_at > ${backupJobs.createdAt}
          AND ${otherReachedFiles()})`,
    ));
  if (unfinished.length === 0) return forecasts;

  const runs = await db
    .select({
      snapshotId: backupJobs.snapshotId,
      createdAt: backupJobs.createdAt,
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
