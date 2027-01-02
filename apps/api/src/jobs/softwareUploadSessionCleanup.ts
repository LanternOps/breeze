/**
 * Software Upload Session Cleanup Worker (issue #2951).
 *
 * Chunked package uploads stage bytes in a temp file under
 * join(tmpdir(), 'breeze-uploads') with one software_upload_sessions row per
 * upload. Abandoned uploads (browser closed, tab killed, network gone) leave
 * both behind. This sweep hard-deletes sessions that trip EITHER ceiling:
 *   - idle: last_activity_at older than SOFTWARE_UPLOAD_SESSION_IDLE_TTL_HOURS
 *     (default 2 — each session can pin up to 500MB of temp disk, so idle
 *     sessions must not linger for a day);
 *   - absolute lifetime: created_at older than
 *     SOFTWARE_UPLOAD_SESSION_MAX_AGE_HOURS (default 24) REGARDLESS of
 *     activity, so a client that keeps a session warm forever cannot pin
 *     disk indefinitely.
 * The DELETE re-checks the SAME idle/absolute cutoff predicates (computed
 * once, reused verbatim) rather than deleting unconditionally by id: between
 * the SELECT and the DELETE, a legitimate chunk append can bump
 * last_activity_at past the idle cutoff, resuming a session that looked
 * abandoned a moment earlier. Repeating the predicate means a row that
 * revived in that window simply doesn't come back in the DELETE's
 * `RETURNING` set and is left alone — including its temp file, which is only
 * ever unlinked for rows the DELETE actually removed (delete-then-unlink,
 * not unlink-then-delete, so an unlink is never attempted for a session that
 * turned out to still be live).
 *
 * Unlink failures are triaged: ENOENT (temp file already gone, e.g. after a
 * restart that cleared tmp) is success, not an error, and stays silent. Any
 * other unlink error (EACCES, EBUSY, disk fault, ...) is reported via
 * captureException before moving on — the row is still deleted either way
 * (a stuck row would count against the per-org/per-user session caps and
 * lock out legitimate users, which is worse than an unattributed orphaned
 * file), but silently swallowing a non-ENOENT failure would destroy the only
 * record of where that file lives with no operator visibility into the leak.
 *
 * The complete and abort routes remove their temp file through the same
 * `removeUploadSessionTempFile` helper, so a failed unlink there is reported
 * the same way.
 *
 * Orphan sweep: a temp file whose unlink failed (here, or in complete/abort),
 * or whose row went away while a chunk was still being written, has no row
 * left to name it. After the row reap has committed, the job lists the
 * breeze-uploads directory and removes `session-<uuid>.part` files that no
 * session row references and that have not been written within the idle TTL.
 * It also removes the legacy multipart route's `<uuid>.upload` staging files
 * that have not changed within the absolute session lifetime
 * (SOFTWARE_UPLOAD_SESSION_MAX_AGE_HOURS), by both modification and status-change
 * time, and that no session row names: that route removes its file when its
 * request ends, so one this old was left by a killed process (#14327), and on a
 * persistent directory nothing else would ever remove it. No row names those
 * files, so their owner is inferred from the name and age only; the legacy part
 * of the sweep therefore never follows a directory that is a symbolic link, or
 * that resolves anywhere but itself, and skips it with a warning instead. An
 * upload on that route that stalls, writing nothing for the whole lifetime, loses
 * its file and fails, as a chunked session reaches its own absolute expiry.
 * Anything else in the directory is never touched.
 *
 * Shared directory (#14253, `SOFTWARE_UPLOAD_DIR_SHARED`): every API process
 * sees the files, so the reap and sweep skip a session whose upload lock is held
 * and any process's tick is as good as another's. Correctness does not rest on
 * that lock: the row is deleted and committed before the files go, and a late
 * writer that finds its row gone removes what it wrote.
 *
 * Placement: both the reap's unlinks and the sweep act on the directory of the
 * process that runs the job, so the job is registered `socket-owner` and runs
 * on the api container that wrote the files (BREEZE_ROLE=all or api), never in
 * the worker container: the api and worker containers each mount their own
 * /tmp tmpfs. With more than one api process, each tick runs on whichever one
 * takes the job, so a file on another process is only removed on a tick that
 * process takes (see routes/softwareUploads.ts: one API instance per
 * deployment is the supported shape).
 *
 * Every /complete failure path in routes/softwareUploads.ts deliberately
 * leaves the temp file and session row in place so the client can retry
 * /complete without re-uploading hundreds of MB — and deliberately does NOT
 * bump last_activity_at on those retries, biasing toward reclamation by this
 * job. That trade is only safe because this reaper bounds the leak; do not
 * "fix" the API to keep last_activity_at warm on failure paths.
 *
 * Scheduling: hourly cron ('15 * * * *'), jobId-deduped across replicas.
 * RLS: the reap runs in one withSystemDbAccessContext transaction (background
 * job, all tenants); the sweep starts after it has committed, opens a short
 * system transaction for each batch of row lookups and none across its
 * filesystem work, and a directory it cannot read is reported, not thrown.
 * Idempotent: re-running finds zero stale rows.
 * Env: SOFTWARE_UPLOAD_SESSION_CLEANUP_ENABLED (default on),
 *      SOFTWARE_UPLOAD_SESSION_IDLE_TTL_HOURS (default 2),
 *      SOFTWARE_UPLOAD_SESSION_MAX_AGE_HOURS (default 24).
 */
import { Queue, Worker, Job } from 'bullmq';
import { and, inArray, lt, or } from 'drizzle-orm';
import { lstat, opendir, realpath, rm, unlink } from 'node:fs/promises';
import type { Dir } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { db, withSystemDbAccessContext } from '../db';
import { softwareUploadSessions } from '../db/schema';
import { captureException } from '../services/sentry';
import { getBullMQConnection } from '../services/redis';
import { attachWorkerObservability } from './workerObservability';
import { removeSchedules } from './stableSchedule';
import { isUploadDirShared, uploadDir } from '../config/sharedStorage';
import { UploadLockUnavailableError, withUploadSessionRedisLock } from '../services/uploadSessionLock';

const QUEUE_NAME = 'software-upload-session-cleanup';
const JOB_NAME = 'software-upload-session-cleanup';
const REPEAT_JOB_ID = 'software-upload-session-cleanup';
// Hourly at :15 — staggered from the 02:00/03:00/04:00 daily jobs.
const HOURLY_CRON = '15 * * * *';
const DEFAULT_IDLE_TTL_HOURS = 2;
const DEFAULT_MAX_AGE_HOURS = 24;

function isCleanupEnabled(): boolean {
  const raw = process.env.SOFTWARE_UPLOAD_SESSION_CLEANUP_ENABLED;
  if (raw === undefined || raw === '') return true;
  const v = raw.trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'no' || v === 'off');
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Exported (not just via __testOnly): routes/softwareUploads.ts's create-route
// session cap reuses this exact TTL so a session already past the idle cutoff
// — about to be reaped by this job — never counts against
// MAX_ACTIVE_UPLOAD_SESSIONS_PER_ORG/USER/BYTES. Two independently-tuned
// copies of the same env var would silently drift (#2951 final review
// Finding 1); this is the single source of truth for "idle" duration.
export function getIdleTtlHours(): number {
  return readPositiveIntEnv('SOFTWARE_UPLOAD_SESSION_IDLE_TTL_HOURS', DEFAULT_IDLE_TTL_HOURS);
}

function getMaxAgeHours(): number {
  return readPositiveIntEnv('SOFTWARE_UPLOAD_SESSION_MAX_AGE_HOURS', DEFAULT_MAX_AGE_HOURS);
}

/** Staging directory, also used by the legacy multipart route (routes/software.ts). */
export function uploadSessionTempDir(): string {
  return uploadDir();
}

/**
 * Temp file for one chunked upload session. The `session-<uuid>.part` naming
 * is distinct from the legacy route's `<uuid>.upload`, so neither the reap
 * nor the orphan sweep can ever touch the legacy route's in-flight files.
 */
export function uploadSessionTempPath(uploadId: string): string {
  return join(uploadSessionTempDir(), `session-${uploadId}.part`);
}

/**
 * Shared directory only (#14253): the directory of a session's chunk files.
 * `temp_path` is the session's own temp path until the first chunk is stored and
 * the last chunk's path, inside this directory, from then on.
 */
export function uploadSessionChunkDir(tempPath: string): string {
  const parent = dirname(tempPath);
  return parent.endsWith('.part.d') ? parent : `${tempPath}.d`;
}

const SESSION_TEMP_FILE_PATTERN =
  /^session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.part(?:\.d)?$/i;
/** The legacy multipart route's staging file (routes/software.ts): no session row names it. */
const LEGACY_STAGING_FILE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.upload$/i;

// Bounds the `IN (...)` list of one session-row lookup in the orphan sweep.
const ORPHAN_LOOKUP_BATCH = 500;
// Bounds how many orphan temp files one run of the orphan sweep removes, legacy
// staging files included; never exceeded. Only removals count: files a live
// session references, or that cannot be removed, do not use up the run, so a
// later orphan is still reached.
const ORPHAN_SWEEP_MAX_REMOVALS = 10_000;

/**
 * Remove an upload session's temp file. A file that is already gone counts as
 * removed. Any other failure is logged and reported, never thrown: callers
 * have already deleted (or are about to delete) the row, and the orphan sweep
 * retries the file on a later run. Returns whether the file is gone.
 */
export async function removeUploadSessionTempFile(tempPath: string, label: string): Promise<boolean> {
  try {
    await unlink(tempPath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
    console.error(`[SoftwareUploadSessionCleanup] Failed to unlink temp file for ${label} at ${tempPath}:`, err);
    captureException(err);
    return false;
  }
}

/** Shared directory only: remove everything a session left on disk. Same contract as above. */
export async function removeUploadSessionFiles(tempPath: string, label: string): Promise<boolean> {
  const dir = uploadSessionChunkDir(tempPath);
  // A temp file from before the directory was declared shared, if there is one.
  const fileGone = await removeUploadSessionTempFile(dir.slice(0, -'.d'.length), label);
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    return fileGone;
  } catch (err) {
    console.error(`[SoftwareUploadSessionCleanup] Failed to remove chunk files for ${label} at ${dir}:`, err);
    captureException(err);
    return false;
  }
}

/**
 * Remove `session-<uuid>.part` files, and the `.part.d` chunk directories a
 * shared upload directory holds, that no session row references and that
 * were last written before `idleCutoff`. Called with no DB context open: the
 * directory is streamed, and each batch of candidates is looked up in its own
 * short system-scope transaction (every tenant's rows visible) that closes
 * before any file is stat'ed or removed. A run stops once it has removed
 * ORPHAN_SWEEP_MAX_REMOVALS files; later runs reach the rest. Returns the
 * number of files removed. A directory that cannot be read, or a row lookup
 * that fails, is logged and reported and ends the sweep with what it removed so
 * far: the sweep never fails the job run.
 */
async function sweepOrphanUploadTempFiles(idleCutoff: Date, legacyCutoff: Date): Promise<number> {
  const dir = uploadSessionTempDir();
  let handle: Dir;
  try {
    handle = await opendir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 0;
    console.error(`[SoftwareUploadSessionCleanup] Failed to read upload temp directory ${dir}:`, err);
    captureException(err);
    return 0;
  }
  const legacyRoot = await legacySweepRoot(dir);

  let removed = 0;
  const remaining = () => ORPHAN_SWEEP_MAX_REMOVALS - removed;
  let batch = new Map<string, string>(); // file name -> session id
  let legacyBatch: string[] = [];
  try {
    for await (const entry of handle) {
      if (LEGACY_STAGING_FILE_PATTERN.test(entry.name)) {
        if (!legacyRoot) continue;
        legacyBatch.push(entry.name);
        if (legacyBatch.length >= ORPHAN_LOOKUP_BATCH) {
          removed += await removeStaleLegacyStagingFiles(dir, legacyRoot, legacyBatch, legacyCutoff, remaining());
          legacyBatch = [];
        }
      } else {
        const match = SESSION_TEMP_FILE_PATTERN.exec(entry.name);
        if (!match?.[1]) continue;
        batch.set(entry.name, match[1].toLowerCase());
        if (batch.size >= ORPHAN_LOOKUP_BATCH) {
          removed += await removeUnreferencedTempFiles(dir, batch, idleCutoff, remaining());
          batch = new Map();
        }
      }
      if (remaining() <= 0) break;
    }
    if (batch.size > 0 && remaining() > 0) {
      removed += await removeUnreferencedTempFiles(dir, batch, idleCutoff, remaining());
    }
    if (legacyRoot && legacyBatch.length > 0 && remaining() > 0) {
      removed += await removeStaleLegacyStagingFiles(dir, legacyRoot, legacyBatch, legacyCutoff, remaining());
    }
  } catch (err) {
    // A directory read or a row lookup failed: the rest waits for a later run.
    console.error(`[SoftwareUploadSessionCleanup] Orphan sweep of upload temp directory ${dir} stopped:`, err);
    captureException(err);
  }
  return removed;
}

/**
 * Where the legacy part of the sweep may remove files: the upload directory's
 * real path, or null when the directory is itself a symbolic link or resolves
 * anywhere but where it is named. Legacy files carry no row, so a directory
 * pointed somewhere else would have its matching files removed on name and age
 * alone.
 */
async function legacySweepRoot(dir: string): Promise<string | null> {
  const named = resolve(dir);
  try {
    const info = await lstat(named);
    const real = await realpath(named);
    const expected = join(await realpath(dirname(named)), basename(named));
    if (!info.isSymbolicLink() && info.isDirectory() && real === expected) return real;
    console.warn(
      `[SoftwareUploadSessionCleanup] Not sweeping legacy staging files: upload directory ${dir} is a symbolic link or resolves to ${real}`,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.error(`[SoftwareUploadSessionCleanup] Failed to resolve upload temp directory ${dir}:`, err);
      captureException(err);
    }
  }
  return null;
}

/**
 * One batch of legacy staging files: removed when no session row names the file
 * and it has changed by neither modification nor status-change time since
 * `cutoff`. Only a regular file, at most `limit` of them; never thrown.
 */
async function removeStaleLegacyStagingFiles(
  dir: string,
  root: string,
  names: string[],
  cutoff: Date,
  limit: number,
): Promise<number> {
  const paths = names.flatMap((name) => [join(dir, name), join(root, name)]);
  const ids = names.map((name) => name.slice(0, -'.upload'.length).toLowerCase());
  const rows = await withSystemDbAccessContext(() => db
    .select({ id: softwareUploadSessions.id, tempPath: softwareUploadSessions.tempPath })
    .from(softwareUploadSessions)
    .where(or(
      inArray(softwareUploadSessions.tempPath, [...new Set(paths)]),
      inArray(softwareUploadSessions.id, ids),
    )));
  const referencedPaths = new Set(rows.map((row) => row.tempPath));
  const referencedIds = new Set(rows.map((row) => row.id.toLowerCase()));

  let removed = 0;
  for (const [i, name] of names.entries()) {
    if (removed >= limit) break;
    const path = join(root, name);
    if (referencedIds.has(ids[i]!) || referencedPaths.has(path) || referencedPaths.has(join(dir, name))) continue;
    try {
      const info = await lstat(path);
      if (!info.isFile() || Math.max(info.mtimeMs, info.ctimeMs) >= cutoff.getTime()) continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.error(`[SoftwareUploadSessionCleanup] Failed to stat legacy staging file ${path}:`, err);
        captureException(err);
      }
      continue;
    }
    if (await removeUploadSessionTempFile(path, 'legacy multipart upload')) removed += 1;
  }
  return removed;
}

/** One batch of the orphan sweep: the row lookup in its own transaction, then the file work with none open. */
async function removeUnreferencedTempFiles(
  dir: string,
  candidates: Map<string, string>,
  idleCutoff: Date,
  limit: number,
): Promise<number> {
  const rows = await withSystemDbAccessContext(() => db
    .select({ id: softwareUploadSessions.id })
    .from(softwareUploadSessions)
    .where(inArray(softwareUploadSessions.id, [...new Set(candidates.values())])));
  const referenced = new Set(rows.map((row) => row.id.toLowerCase()));

  let removed = 0;
  for (const [name, id] of candidates) {
    if (removed >= limit) break;
    if (referenced.has(id)) continue;
    const path = join(dir, name);
    // Measured without following links: only a regular file is ours to
    // remove. A file written within the idle window is left for a later run,
    // so a chunk that is still landing is never raced.
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        console.error(`[SoftwareUploadSessionCleanup] Failed to stat orphan temp file ${path}:`, err);
        captureException(err);
      }
      continue;
    }
    const isChunkDir = name.endsWith('.d') && info.isDirectory();
    if (!info.isFile() && !isChunkDir) continue;
    if (info.mtimeMs >= idleCutoff.getTime()) continue;
    const remove = isChunkDir ? removeUploadSessionFiles : removeUploadSessionTempFile;
    const target = isChunkDir ? path.slice(0, -'.d'.length) : path;
    if (await unlessSessionBusy(id, false, () => remove(target, `orphan upload session ${id}`))) {
      removed += 1;
    }
  }
  return removed;
}

export async function runSoftwareUploadSessionCleanup(): Promise<{
  deletedCount: number;
  orphanFilesRemoved: number;
  durationMs: number;
}> {
  const startedAt = Date.now();
  const idleTtlHours = getIdleTtlHours();
  const maxAgeHours = getMaxAgeHours();
  const idleCutoff = new Date(Date.now() - idleTtlHours * 3_600_000);
  const maxAgeCutoff = new Date(Date.now() - maxAgeHours * 3_600_000);

  // Two independent ceilings, OR'd: idle (no chunk activity) and absolute
  // lifetime (created too long ago, however warm). Built once and reused
  // verbatim in the DELETE so the SELECT and DELETE agree on the cutoffs.
  const reapCondition = or(
    lt(softwareUploadSessions.lastActivityAt, idleCutoff),
    lt(softwareUploadSessions.createdAt, maxAgeCutoff),
  );
  const selectStale = () => db
    .select({ id: softwareUploadSessions.id })
    .from(softwareUploadSessions)
    .where(reapCondition);

  const deletedCount = isUploadDirShared()
    ? await reapUnderSessionLocks(await withSystemDbAccessContext(selectStale), reapCondition)
    : await withSystemDbAccessContext(async () => {
      const stale = await selectStale();
      return stale.length === 0 ? 0 : reapStaleSessions(stale.map((s) => s.id), reapCondition);
    });

  // The orphan sweep runs after the reap's transaction has committed (the
  // reap has already removed the deleted rows' files, so nothing the sweep
  // does may roll those deletes back), and holds no transaction across its
  // filesystem work: it opens one per row lookup.
  const orphanFilesRemoved = await sweepOrphanUploadTempFiles(idleCutoff, maxAgeCutoff);

  const durationMs = Date.now() - startedAt;
  if (deletedCount > 0 || orphanFilesRemoved > 0) {
    console.log(
      `[SoftwareUploadSessionCleanup] Deleted ${deletedCount} stale upload session(s) (idle>${idleTtlHours}h or age>${maxAgeHours}h) and ${orphanFilesRemoved} orphan temp file(s) in ${durationMs}ms`,
    );
  }
  return { deletedCount, orphanFilesRemoved, durationMs };
}

/**
 * Run `work` holding a session's lock when the directory is shared. A session
 * another process is writing is skipped: a later run reaches it.
 */
async function unlessSessionBusy<T>(uploadId: string, skipped: T, work: () => Promise<T>): Promise<T> {
  if (!isUploadDirShared()) return work();
  try {
    return await withUploadSessionRedisLock(uploadId, work, { waitMs: 0 });
  } catch (err) {
    if (!(err instanceof UploadLockUnavailableError)) throw err;
    if (err.reason === 'redis') {
      console.warn(`[SoftwareUploadSessionCleanup] Skipping session ${uploadId}: ${err.message}`);
    }
    return skipped;
  }
}

/** Shared directory: one lock and one short transaction per session, no Redis call inside it. */
async function reapUnderSessionLocks(
  stale: Array<{ id: string }>,
  reapCondition: ReturnType<typeof or>,
): Promise<number> {
  let deleted = 0;
  for (const { id } of stale) {
    deleted += await unlessSessionBusy(id, 0, async () => {
      const rows = await withSystemDbAccessContext(() => db
        .delete(softwareUploadSessions)
        .where(and(inArray(softwareUploadSessions.id, [id]), reapCondition))
        .returning({ id: softwareUploadSessions.id, tempPath: softwareUploadSessions.tempPath }));
      // After the commit: a writer that still advances the row has already lost it.
      for (const row of rows) await removeUploadSessionFiles(row.tempPath, `session ${row.id}`);
      return rows.length;
    });
  }
  return deleted;
}

let cleanupQueue: Queue | null = null;
let cleanupWorker: Worker | null = null;

export function getSoftwareUploadSessionCleanupQueue(): Queue {
  if (!cleanupQueue) {
    cleanupQueue = new Queue(QUEUE_NAME, { connection: getBullMQConnection() });
  }
  return cleanupQueue;
}

export function createSoftwareUploadSessionCleanupWorker(): Worker {
  return new Worker(
    QUEUE_NAME,
    async (job: Job) => {
      if (job.name !== JOB_NAME) {
        console.warn(`[SoftwareUploadSessionCleanup] Ignoring unknown job name: ${job.name}`);
        return { deletedCount: 0, skipped: true };
      }
      return runSoftwareUploadSessionCleanup();
    },
    { connection: getBullMQConnection(), concurrency: 1 },
  );
}

async function reapStaleSessions(
  staleIds: string[],
  reapCondition: ReturnType<typeof or>,
): Promise<number> {
  // Re-apply the SAME cutoff predicates in the DELETE itself (narrow
  // race guard): a row that revived between the SELECT and here
  // (last_activity_at bumped by a legitimate chunk append) no longer
  // matches and is excluded from `RETURNING` — it survives untouched.
  const deletedRows = await db
    .delete(softwareUploadSessions)
    .where(and(
      inArray(softwareUploadSessions.id, staleIds),
      reapCondition,
    ))
    .returning({
      id: softwareUploadSessions.id,
      tempPath: softwareUploadSessions.tempPath,
    });

  // Unlink only rows we actually deleted, and only after the delete —
  // a session that survived the conditional DELETE above must never
  // have its temp file touched.
  for (const session of deletedRows) {
    await removeUploadSessionTempFile(session.tempPath, `session ${session.id}`);
  }
  return deletedRows.length;
}

export async function scheduleSoftwareUploadSessionCleanup(
  queue: Queue = getSoftwareUploadSessionCleanupQueue(),
): Promise<void> {
  if (!isCleanupEnabled()) {
    // The queue is this job's own, so every entry on it is this schedule.
    await removeSchedules(queue, () => true);
    console.log(
      '[SoftwareUploadSessionCleanup] SOFTWARE_UPLOAD_SESSION_CLEANUP_ENABLED=false — skipping schedule registration',
    );
    return;
  }
  await queue.upsertJobScheduler(
    REPEAT_JOB_ID,
    { pattern: HOURLY_CRON },
    { name: JOB_NAME, data: {}, opts: { removeOnComplete: { count: 10 }, removeOnFail: { count: 25 } } },
  );
  await removeSchedules(queue, (key) => key !== REPEAT_JOB_ID);
  console.log(
    `[SoftwareUploadSessionCleanup] Scheduled hourly cleanup (cron "${HOURLY_CRON}", jobId=${REPEAT_JOB_ID})`,
  );
}

export async function initializeSoftwareUploadSessionCleanupWorker(): Promise<void> {
  try {
    cleanupWorker = createSoftwareUploadSessionCleanupWorker();
  attachWorkerObservability(cleanupWorker, 'softwareUploadSessionCleanup');
    cleanupWorker.on('error', (error) => {
      console.error('[SoftwareUploadSessionCleanup] Worker error:', error);
      captureException(error);
    });
    cleanupWorker.on('failed', (job, error) => {
      console.error(`[SoftwareUploadSessionCleanup] Job ${job?.id} failed:`, error);
      captureException(error);
    });
    await scheduleSoftwareUploadSessionCleanup();
    console.log('[SoftwareUploadSessionCleanup] Worker initialized');
  } catch (error) {
    console.error('[SoftwareUploadSessionCleanup] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownSoftwareUploadSessionCleanupWorker(): Promise<void> {
  if (cleanupWorker) {
    await cleanupWorker.close();
    cleanupWorker = null;
  }
  if (cleanupQueue) {
    await cleanupQueue.close();
    cleanupQueue = null;
  }
}

export const __testOnly = {
  QUEUE_NAME,
  JOB_NAME,
  REPEAT_JOB_ID,
  HOURLY_CRON,
  DEFAULT_IDLE_TTL_HOURS,
  DEFAULT_MAX_AGE_HOURS,
  isCleanupEnabled,
  getIdleTtlHours,
  getMaxAgeHours,
};
