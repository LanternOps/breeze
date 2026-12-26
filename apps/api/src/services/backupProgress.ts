import { reserveVerificationProgress, resetVerificationProgressThrottle, releaseVerificationProgress } from './backupVerificationThrottle';
import { clearBackupWriterPhase } from './backupWriterPhase';
import { z } from 'zod';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { backupJobs, backupVerifications, devices, IN_FLIGHT_BACKUP_JOB_STATUSES } from '../db/schema';
// Imported from the leaf module, not the `../db/schema` barrel: that barrel is
// vi.mock'd with hand-written factories across dozens of suites, so a new named
// export there breaks them all at import time. See backupConstants.ts.
import { BACKUP_SNAPSHOT_ID_MAX_LENGTH } from '../db/schema/backupConstants';
import { UUID_REGEX } from '../utils/uuid';
import { refreshDispatchedExpectation } from './agentWorkExpectation';
import { findBackupJobIdByCommandId, findBackupJobOfCommand } from './backupCommandLink';
import { findForeignSnapshotClaim } from './backupSnapshotOwnership';
import { applyRestoreProgress } from './restoreResultPersistence';
import { captureException } from './sentry';

export const SEED_INVENTORY_TIMEOUT_MS = 12 * 60 * 60 * 1000;

// Malformed optional fields must not suppress a valid keepalive. Only these
// keys may be merged into seed_result while a stamped job is running.
const seedCount = z.number().int().nonnegative().safe().optional().catch(undefined);
const seedLabel = z.string().max(64).regex(/^[a-z_]+$/).optional().catch(undefined);
const seedProgressFields = {
  seedPhase: seedLabel,
  seedFilesInventoried: seedCount,
  seedEntriesInventoried: seedCount,
  seedBytesInventoried: seedCount,
  seedInventoryComplete: z.boolean().optional().catch(undefined),
  seedFilesCovered: seedCount,
  seedFilesCoveredOnly: seedCount,
  seedBytesCovered: seedCount,
  seedBytesCoveredCumulative: z.boolean().optional().catch(undefined),
  sliceSecondsLeft: seedCount,
  sliceCallsLeft: seedCount,
  sliceObjectsLeft: seedCount,
  sliceStopReason: seedLabel,
};

/**
 * Payload shape emitted by the agent's `backup_progress` WS message
 * (agent side: websocket.Client.SendBackupProgress in
 * agent/internal/websocket/client.go). `current`/`total` are BYTES;
 * `filesDone`/`filesTotal` are counts. Queue-capable helpers emit `queued`
 * liveness and `starting` on execution admission; other phases carry counters.
 *
 * `snapshotId` (#3006) is the snapshot the agent is currently writing. It is
 * absent on emissions that predate snapshot creation (the pre-scan keepalive
 * and the "scanning done" totals notice) and on restore progress. Bounded to
 * the width of backup_jobs.snapshot_id so an over-long value cannot raise a
 * Postgres 22001 out of a fire-and-forget WS handler.
 */
export const backupProgressPayloadSchema = z.object({
  ...seedProgressFields,
  phase: z.string().optional(),
  activity: z.enum(['waiting_for_previous_writer', 'preparing', 'inventorying', 'scanning',
    'recovering', 'checking', 'uploading', 'publishing']).optional().catch(undefined),
  writerWaitUntil: z.string().max(40).datetime({offset: true}).optional().catch(undefined),
  current: z.number().nonnegative().optional(),
  total: z.number().nonnegative().optional(),
  phaseFiles: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().catch(undefined),
  filesDone: z.number().nonnegative().optional(),
  filesRestored: z.number().int().nonnegative().max(2_147_483_647).optional(),
  bytesProcessed: z.number().int().nonnegative().optional(),
  bytesRestored: z.number().int().nonnegative().optional(),
  filesTotal: z.number().nonnegative().optional(),
  // #11014: files (and their source bytes) the run has finished CHECKING
  // before deciding whether to upload them — the resume pass over the
  // checkpoint journal, the dedupe pre-pass re-hash. Cumulative for the run.
  // Separate from current/filesDone, whose meaning is unchanged (#5410).
  // Bounded to their integer/bigint columns so a bad value cannot raise out
  // of a fire-and-forget WS handler; see parseBackupProgressPayload.
  verifiedFiles: z.number().int().nonnegative().max(2_147_483_647).optional(),
  verifiedBytes: z.number().int().nonnegative().optional(),
  snapshotId: z.string().min(1).max(BACKUP_SNAPSHOT_ID_MAX_LENGTH).optional(),
});

export type BackupProgressPayload = z.infer<typeof backupProgressPayloadSchema>;

export type ApplyBackupProgressResult =
  | {
      applied: true;
      /**
       * The payload carried a `snapshotId` this server could not store, so the
       * counters were applied without it and the #3006 mid-run registration is
       * inert for this run. Callers should surface this loudly — see
       * `parseBackupProgressPayload`.
       */
      snapshotIdDropped?: true;
    }
  | {
      applied: false;
      reason: 'invalid-command-id' | 'invalid-payload' | 'not-found' | 'agent-mismatch' | 'terminal-status' | 'throttled';
      /**
       * A repeat of a `not-found` / `invalid-command-id` drop already reported
       * within UNMATCHED_PROGRESS_WINDOW_MS (10s). No DB lookup was made; callers
       * should not log it again (#5393).
       */
      suppressed?: true;
    };

/**
 * Restore progress reuses the `backup_progress` WS type with a commandId that
 * matches no backup job, and is emitted per file. Without this cache every
 * message cost a DB select plus a log line (10k lines / 3 min, ~85% API CPU in
 * the #5393 lab run). After the first unmatched drop for an (agent, commandId)
 * pair we skip the lookup and let the caller stay quiet for a short (10s) window.
 * The window is bounded so a job row created after its first ping (or a reused
 * id) is still picked up. Matched jobs are never cached.
 */
const UNMATCHED_PROGRESS_WINDOW_MS = 10_000;
const UNMATCHED_PROGRESS_MAX_KEYS = 5_000;
const unmatchedProgress = new Map<string, { reason: 'not-found' | 'invalid-command-id'; until: number }>();

function rememberUnmatched(key: string, reason: 'not-found' | 'invalid-command-id', now: number): void {
  if (unmatchedProgress.size >= UNMATCHED_PROGRESS_MAX_KEYS && !unmatchedProgress.has(key)) {
    // Clearing only ever causes extra lookups/logs, never a lost signal.
    unmatchedProgress.clear();
  }
  unmatchedProgress.set(key, { reason, until: now + UNMATCHED_PROGRESS_WINDOW_MS });
}

/** Test seam. */
export function resetUnmatchedBackupProgressCache(): void {
  resetVerificationProgressThrottle();
  unmatchedProgress.clear();
}

/**
 * Parse a progress payload, degrading gracefully when only `snapshotId` is
 * unusable.
 *
 * `snapshotId` is best-effort recovery metadata; `current`/`filesDone` and the
 * `lastKeepaliveAt`/`lastProgressAt` bumps they carry are load-bearing for job
 * liveness — the stale reaper kills a job whose liveness or progress goes
 * cold, and
 * `refreshDispatchedExpectation` keeps the eventual terminal result from being
 * dropped as a replay. Letting the optional field veto the load-bearing ones
 * would invert that priority: a snapshot-id format change that outgrew the
 * column would reap every in-flight backup fleet-wide AND suppress the very
 * registration this field exists to provide — reproducing #3006 at scale.
 *
 * So a bad `snapshotId` is dropped, not the payload. Same rule as
 * `reconcileManifestSchema` and the per-file `modTime` sanitizing in
 * backupSnapshotReconcile.ts: one malformed optional field must never cost the
 * whole record. The verified counters (#11014) get the same treatment: only a
 * bad value of those is dropped, with a warning, since the bytes/files and the
 * liveness bump beside them still have to land.
 */
function parseBackupProgressPayload(
  progress: unknown
): { ok: true; payload: BackupProgressPayload; snapshotIdDropped: boolean } | { ok: false } {
  const parsed = backupProgressPayloadSchema.safeParse(progress);
  if (parsed.success) {
    return { ok: true, payload: parsed.data, snapshotIdDropped: false };
  }

  if (progress && typeof progress === 'object' && !Array.isArray(progress)) {
    const badFields = new Set(parsed.error.issues.map((issue) => issue.path[0]));
    const droppable = ['snapshotId', 'verifiedFiles', 'verifiedBytes'];
    if ([...badFields].every((field) => droppable.includes(String(field)))) {
      const retry = backupProgressPayloadSchema.safeParse(
        Object.fromEntries(Object.entries(progress).filter(([key]) => !badFields.has(key)))
      );
      if (retry.success) {
        if (badFields.has('verifiedFiles') || badFields.has('verifiedBytes')) {
          console.warn(`[BackupProgress] Dropped unusable verified counters from a progress report: ${[...badFields].join(', ')}`);
        }
        return { ok: true, payload: retry.data, snapshotIdDropped: badFields.has('snapshotId') };
      }
    }
  }

  return { ok: false };
}

async function selectProgressJob(jobId: string) {
  const [job] = await db
    .select({
      id: backupJobs.id,
      deviceId: backupJobs.deviceId,
      orgId: backupJobs.orgId,
      agentId: devices.agentId,
      status: backupJobs.status,
      seedOrdinal: backupJobs.seedOrdinal,
    })
    .from(backupJobs)
    .innerJoin(devices, eq(backupJobs.deviceId, devices.id))
    .where(eq(backupJobs.id, jobId))
    .limit(1);
  return job;
}

/**
 * Apply an in-flight `backup_progress` WS message from the agent to the
 * corresponding `backup_jobs` row. Drops (no throw) on validation failure,
 * unknown job, agent mismatch, or terminal status — this is a best-effort
 * live-progress signal, not a source of truth for job completion.
 *
 * `commandId` is the job's own id for a scheduled backup. An on-demand SQL
 * Server or Hyper-V backup reports under its command's id instead; its job is
 * found through that command (backupCommandLink.ts) and written the same way.
 *
 * File restores with completed counters use the device command ID. Older
 * per-file messages without those counters retain the unmatched cache.
 */
export async function applyBackupProgress(params: {
  agentId: string;
  commandId: string;
  progress: unknown;
}): Promise<ApplyBackupProgressResult> {
  const unmatchedKey = `${params.agentId}:${params.commandId}`;
  const nowMs = Date.now();
  const cached = unmatchedProgress.get(unmatchedKey);
  if (cached) {
    if (cached.until > nowMs) {
      return { applied: false, reason: cached.reason, suppressed: true };
    }
    unmatchedProgress.delete(unmatchedKey);
  }

  // Cheap pre-DB gate: backup_jobs.id is uuid-typed, so a non-UUID commandId
  // would raise Postgres 22P02 through the handler — and restore progress
  // (same WS message type, unthrottled per-file) plus any garbage commandId
  // must be droppable without spending a query.
  if (!UUID_REGEX.test(params.commandId)) {
    rememberUnmatched(unmatchedKey, 'invalid-command-id', nowMs);
    return { applied: false, reason: 'invalid-command-id' };
  }

  const parsed = parseBackupProgressPayload(params.progress);
  if (!parsed.ok) {
    return { applied: false, reason: 'invalid-payload' };
  }
  const progress = parsed.payload;
  if (progress.phase === 'verifying' || progress.phase === 'test_restore') {
    // verify_progress.go sends entry counts in current/total too, never bytes.
    const checked = progress.filesDone;
    if (checked === undefined || !Number.isInteger(checked) || checked > 2_147_483_647) {
      return { applied: false, reason: 'invalid-payload' };
    }
    if (!reserveVerificationProgress(params.commandId, params.agentId, nowMs)) {
      return { applied: false, reason: 'throttled', suppressed: true };
    }
    const v = backupVerifications;
    const [updated] = await db.update(v)
      .set({ status: 'running', filesVerified: checked })
      .where(and(
        sql`${v.details}->>'commandId' = ${params.commandId}`,
        sql`exists (select 1 from ${devices} where ${devices.id} = ${v.deviceId} and ${devices.agentId} = ${params.agentId})`,
        inArray(v.status, ['pending', 'running']),
        sql`coalesce(${v.filesVerified}, 0) < ${checked}`,
      ))
      .returning({ id: v.id });
    if (updated) return { applied: true };
    // A late or non-advancing frame should still be rate-limited without
    // reserving space among active verifications.
    releaseVerificationProgress(params.commandId, params.agentId);
    rememberUnmatched(unmatchedKey, 'not-found', nowMs);
    return { applied: false, reason: 'not-found' };
  }
  if (progress.filesRestored !== undefined && progress.bytesRestored !== undefined) {
    const applied = await applyRestoreProgress(
      params.agentId, params.commandId, progress.filesRestored, progress.bytesRestored, progress.phase,
      progress.current, progress.bytesProcessed,
    );
    return applied ? { applied } : { applied: false, reason: 'not-found' };
  }

  let job = await selectProgressJob(params.commandId);
  if (!job) {
    const linkedJobId = await findBackupJobIdByCommandId(params.commandId);
    if (linkedJobId) job = await selectProgressJob(linkedJobId);
  }

  if (!job) {
    rememberUnmatched(unmatchedKey, 'not-found', nowMs);
    return { applied: false, reason: 'not-found' };
  }

  if (!job.agentId || job.agentId !== params.agentId) {
    return { applied: false, reason: 'agent-mismatch' };
  }

  if (!IN_FLIGHT_BACKUP_JOB_STATUSES.includes(job.status as (typeof IN_FLIGHT_BACKUP_JOB_STATUSES)[number])) {
    return { applied: false, reason: 'terminal-status' };
  }

  const now = new Date();
  const nowSql = sql`${now.toISOString()}::timestamptz`;
  // #2798: every applied message proves the agent is alive, but only a real
  // increase in bytes or files is PROGRESS. The agent re-sends unchanged
  // counters every 30s as a keepalive; when that bumped last_progress_at, a
  // live agent with a wedged upload looked healthy forever and the reaper's
  // stall rule could never fire. Postgres evaluates every SET expression
  // against the pre-update row, so the comparisons below see the stored
  // counters, not the ones being written in this same statement.
  const advanced: SQL[] = [];
  if (progress.current !== undefined) {
    advanced.push(sql`${progress.current} > COALESCE(${backupJobs.transferredSize}, 0)`);
  }
  if (progress.filesDone !== undefined) {
    advanced.push(sql`${progress.filesDone} > COALESCE(${backupJobs.fileCount}, 0)`);
  }
  // #11014: a resumed multi-TB snapshot re-reads every already-uploaded file
  // (and, continued from another job, every stored object) before its first
  // upload — hours with current/filesDone frozen at 0, which the reaper's
  // no-transfer rule read as a wedge. Checking is work too: its counters
  // advance progress exactly like bytes and files do.
  if (progress.verifiedBytes !== undefined) {
    advanced.push(sql`${progress.verifiedBytes} > COALESCE(${backupJobs.verifiedSize}, 0)`);
  }
  if (progress.verifiedFiles !== undefined) {
    advanced.push(sql`${progress.verifiedFiles} > COALESCE(${backupJobs.verifiedFiles}, 0)`);
  }
  const updateSet: Record<string, unknown> = {
    lastKeepaliveAt: now,
    updatedAt: now,
  };
  // Legacy helpers send phase=uploading even on scan keepalives.
  const jobPhase = progress.activity;
  const waiting = (jobPhase ?? progress.seedPhase) === 'waiting_for_previous_writer';
  const writerWaitUntil = waiting ? progress.writerWaitUntil : undefined;
  const previous = sql`COALESCE(${backupJobs.seedResult}, '{}'::jsonb)`;
  let priorFrame = previous;
  if (jobPhase) {
    const phaseFiles = jobPhase === 'scanning' || jobPhase === 'checking' ? progress.phaseFiles : undefined;
    if (phaseFiles !== undefined) {
      advanced.push(sql`(${phaseFiles}::bigint > CASE WHEN ${backupJobs.seedResult}->>'jobPhase' = ${jobPhase}::text
        THEN COALESCE((${backupJobs.seedResult}->>'phaseFiles')::bigint, 0) ELSE 0 END)`);
    }
    const bytesProcessed = progress.bytesProcessed;
    const frame = JSON.stringify({ jobPhase, writerWaitUntil, phaseFiles, bytesProcessed });
    const base = job.seedOrdinal == null ? sql`(${previous} - 'seedPhase')` : previous;
    priorFrame = sql`CASE WHEN ${backupJobs.seedResult}->>'jobPhase' IS DISTINCT FROM ${jobPhase}::text
      OR ${backupJobs.seedResult}->>'writerWaitUntil' IS DISTINCT FROM ${writerWaitUntil ?? null}::text
      OR ${backupJobs.seedResult}->>'phaseFiles' IS DISTINCT FROM ${phaseFiles ?? null}::text
      OR ${backupJobs.seedResult}->>'bytesProcessed' IS DISTINCT FROM ${bytesProcessed ?? null}::text
      THEN (${base} - 'writerWaitUntil' - 'phaseFiles' - 'bytesProcessed') || ${frame}::jsonb
      ELSE ${backupJobs.seedResult} END`;
    updateSet.seedResult = priorFrame;
  }
  if (job.seedOrdinal != null) {
    // A later run can have a stamp but no series yet. Preserve its dispatch
    // fingerprints and the high-water mark across sparse or delayed frames.
    const fields = Object.entries(progress).filter(([key, value]) =>
      Object.hasOwn(seedProgressFields, key) && value !== undefined);
    if (fields.length) {
      const frame = JSON.stringify({...Object.fromEntries(fields), writerWaitUntil: jobPhase ? undefined : writerWaitUntil});
      let merged = sql`${priorFrame} || ${frame}::jsonb`;
      // Progress is provisional. Keep it on the job until attestation so a
      // failed attempt cannot inflate the next checkpoint's verified total.
      if (progress.seedBytesCovered !== undefined && !progress.seedBytesCoveredCumulative) {
        const covered = sql`GREATEST(
          ${progress.seedBytesCovered}::bigint,
          (${backupJobs.seedResult}->>'seedBytesCovered')::bigint,
          (SELECT s.bytes_covered FROM backup_seed_series s
           WHERE s.id = ${backupJobs.seedSeriesId} AND s.org_id = ${backupJobs.orgId}
             AND s.device_id = ${backupJobs.deviceId} AND s.epoch = ${backupJobs.seedBaseEpoch})
        )`;
        merged = sql`${merged} || jsonb_build_object('seedBytesCovered', ${covered})`;
        updateSet.totalSize = covered;
      } else if (progress.seedBytesCovered !== undefined) {
        updateSet.totalSize = progress.seedBytesCovered;
      }
      updateSet.seedResult = merged;
      const files = progress.seedFilesInventoried;
      const previousFiles = sql`COALESCE((${backupJobs.seedResult}->>'seedFilesInventoried')::bigint, 0)`;
      if (files !== undefined) {
        updateSet.seedResult = sql`${merged} || jsonb_build_object('seedFilesInventoried', GREATEST(${previousFiles}, ${files}::bigint))`;
      }
      // Inventory work includes directories, even when the displayed file count is zero.
      const count = progress.seedEntriesInventoried ?? files;
      if (count !== undefined) {
        const previous = sql`COALESCE((${backupJobs.seedResult}->>'seedEntriesInventoried')::bigint, ${previousFiles})`;
        if (progress.seedEntriesInventoried !== undefined) {
          updateSet.seedResult = sql`${updateSet.seedResult} || jsonb_build_object('seedEntriesInventoried', GREATEST(${previous}, ${count}::bigint))`;
        }
        advanced.push(sql`(${count} > ${previous} AND ${nowSql} <
          COALESCE(${backupJobs.startedAt}, ${nowSql}) + ${SEED_INVENTORY_TIMEOUT_MS} * interval '1 millisecond')`);
      }
    }
  } else if (!jobPhase && waiting) {
    // An ordinary job can wait at the same writer fence as a seed.
    const frame = JSON.stringify({seedPhase: progress.seedPhase, writerWaitUntil});
    updateSet.seedResult = sql`${priorFrame} || ${frame}::jsonb`;
  } else if (!jobPhase && progress.seedPhase === 'scanning') {
    updateSet.seedResult = clearBackupWriterPhase();
  }
  if (advanced.length > 0) {
    updateSet.lastProgressAt = sql`CASE WHEN ${sql.join(advanced, sql` OR `)} THEN ${nowSql} ELSE ${backupJobs.lastProgressAt} END`;
  }
  // Queue messages are liveness, not execution. Only the first signal can
  // undo the legacy dispatch-time running marker. A delayed queued ping must
  // never demote a workload that has already emitted its starting signal.
  // "First signal" = no liveness recorded yet (last_keepalive_at IS NULL).
  if (progress.phase === 'queued') {
    updateSet.status = sql`CASE WHEN ${backupJobs.lastKeepaliveAt} IS NULL THEN 'pending'::backup_status ELSE ${backupJobs.status} END`;
    updateSet.startedAt = sql`CASE WHEN ${backupJobs.lastKeepaliveAt} IS NULL THEN NULL ELSE ${backupJobs.startedAt} END`;
  } else {
    // Legacy helpers report uploading/scanning without an explicit starting
    // signal. Their actual execution progress must also win the dispatch race.
    updateSet.status = 'running';
    updateSet.startedAt = sql`CASE WHEN ${backupJobs.status} = 'pending' OR ${backupJobs.lastKeepaliveAt} IS NULL THEN ${nowSql} ELSE ${backupJobs.startedAt} END`;
  }
  if (progress.current !== undefined) {
    updateSet.transferredSize = progress.current;
  }
  // Only set totalSize when the agent reports a positive value — a 0 (or
  // omitted) total must not clobber a previously-reported total.
  // Once a seed reports coverage, totalSize tracks logical bytes covered,
  // including carried files. Sparse transfer estimates cannot replace it.
  if (updateSet.totalSize === undefined && progress.total !== undefined && progress.total > 0) {
    updateSet.totalSize = job.seedOrdinal == null ? progress.total
      : sql`COALESCE((${backupJobs.seedResult}->>'seedBytesCovered')::bigint, ${progress.total}::bigint)`;
  }
  if (progress.filesDone !== undefined) {
    updateSet.fileCount = progress.filesDone;
  }
  if (progress.filesTotal !== undefined) {
    updateSet.totalFiles = progress.filesTotal;
  }
  if (progress.verifiedBytes !== undefined) {
    updateSet.verifiedSize = progress.verifiedBytes;
  }
  if (progress.verifiedFiles !== undefined) {
    updateSet.verifiedFiles = progress.verifiedFiles;
  }
  // #3006: record the snapshot ID the moment the agent reports it, instead of
  // waiting for the terminal result. A result lost in transit (#3001 oversized
  // payload, #2998 helper death) used to leave the job with snapshot_id NULL,
  // so the objects already uploaded to the customer's bucket had nothing
  // linking them to a restore point — neither restorable nor visible to
  // retention. With the ID on the row, the reconcile path can adopt them.
  //
  // The agent is authoritative for the run it is currently executing (its
  // identity was verified above) and a run keeps ONE snapshot ID for its whole
  // life — including across a journal resume — so a later value simply
  // overwrites an earlier one. The UPDATE below is guarded on the job still
  // being in-flight, so this can never clobber an ID written by a terminal
  // result.
  //
  // Bind the agent authenticated above to the run it is executing; do NOT
  // trust it to also be authoritative for the snapshot id it names. An
  // unchecked id here would let this device adopt another device's (or, on a
  // bucket shared across orgs, another org's) in-progress or completed
  // snapshot — see findForeignSnapshotClaim. A conflict drops the id from
  // this write (same "best-effort recovery metadata" treatment as an
  // over-long id above) rather than failing the whole progress signal; the
  // counters that keep the job alive must still land.
  let snapshotIdDropped = parsed.snapshotIdDropped;
  if (progress.snapshotId !== undefined) {
    const conflict = await findForeignSnapshotClaim({
      snapshotId: progress.snapshotId,
      callerDeviceId: job.deviceId,
      callerOrgId: job.orgId,
    });
    if (conflict) {
      snapshotIdDropped = true;
      const msg =
        `[BackupProgress] Dropped snapshotId "${progress.snapshotId}" reported by device ` +
        `${job.deviceId} for job ${job.id} — already claimed by device ${conflict.ownerDeviceId}` +
        (conflict.crossOrg ? ' in a different org' : '') + '.';
      console.warn(msg);
      captureException(new Error(msg));
    } else {
      updateSet.snapshotId = progress.snapshotId;
    }
  }

  const updated = await db
    .update(backupJobs)
    .set(updateSet)
    .where(and(eq(backupJobs.id, job.id), inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES)))
    .returning({ id: backupJobs.id });

  if (updated.length === 0) {
    // Concurrent terminal transition between the select and the update.
    return { applied: false, reason: 'terminal-status' };
  }

  // A multi-hour backup's final result must not be dropped by the dispatch
  // expectation's TTL: refresh it on every progress signal.
  await refreshDispatchedExpectation('backup', job.deviceId, job.id);

  return snapshotIdDropped ? { applied: true, snapshotIdDropped: true } : { applied: true };
}

// --- non-terminal `command_result` guards ---------------------------------
//
// An async backup_run agent (capability `backup_run_async`) reports two
// non-terminal signals through the normal command_result channel instead of
// (or in addition to) backup_progress: an immediate "started" ack, and — on
// old agents only — a false "timed out" result emitted by
// forwardToBackupHelper at exactly 10 minutes while the helper is still
// uploading. Both MUST be detected and handled BEFORE
// consumeDispatchedExpectation runs, because that consume is one-shot: using
// it up on a non-terminal signal would cause the real terminal result to be
// dropped later as a "replay".

/**
 * Tolerantly parse an agent command_result's structured payload. The agent
 * always sends this as a JSON *string* in `result.result` (or `result.stdout`
 * as a fallback), never a pre-parsed object. Returns `undefined` on missing
 * input or a parse failure rather than throwing. Text that an older agent
 * encoded twice is unwrapped once more, as parseAgentJsonStdout does.
 */
export function tryParseBackupResultPayload(resultResult: unknown, resultStdout: unknown): unknown {
  const raw = resultResult ?? resultStdout;
  if (typeof raw !== 'string') {
    return raw;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'string') return parsed;
  try {
    return JSON.parse(parsed);
  } catch {
    return parsed;
  }
}

/** Queue admission is non-terminal and must preserve the dispatch expectation. */
export function isBackupQueuedAck(payload: unknown): boolean {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    && (payload as Record<string, unknown>).queued === true;
}

/** Legacy asynchronous helpers acknowledge execution with {started:true}. */
export function isBackupStartedAck(payload: unknown): boolean {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    (payload as Record<string, unknown>).started === true
  );
}

/**
 * True when a non-completed command_result is the legacy (pre-async-capable)
 * agent's false "command timed out" result — `forwardToBackupHelper`
 * (agent/internal/heartbeat/backup_forwarder.go, timing out via sessionbroker
 * Session.SendCommand) surfaces this at exactly 10 minutes while the upload
 * helper is still running. Treating this as a real failure falsely fails every
 * backup over 10 minutes; the stale-backup-job reaper now owns deciding when a
 * silent job is actually dead.
 */
export function isLegacyBackupTimeoutResult(params: {
  status: string;
  error?: string | null;
  stderr?: string | null;
}): boolean {
  if (params.status === 'completed') {
    return false;
  }
  const message = params.error ?? params.stderr ?? '';
  return /command timed out/i.test(message);
}

/**
 * Apply admission without consuming the terminal dispatch expectation. Queued
 * admission clears the dispatch-time start marker only before any lifecycle
 * signal. Legacy started acknowledgements promote a pending job to running.
 */
export async function applyBackupStartedAck(params: {
  jobId: string;
  deviceId: string;
  queued?: boolean;
}): Promise<boolean> {
  const now = new Date();
  const updated = await db
    .update(backupJobs)
    .set({
      // An admission/started ack is liveness, not transfer progress (#2798).
      lastKeepaliveAt: now,
      updatedAt: now,
      ...(params.queued ? {
        status: sql`CASE WHEN ${backupJobs.lastKeepaliveAt} IS NULL THEN 'pending'::backup_status ELSE ${backupJobs.status} END`,
        startedAt: sql`CASE WHEN ${backupJobs.lastKeepaliveAt} IS NULL THEN NULL ELSE ${backupJobs.startedAt} END`,
      } : {
        status: 'running' as const,
        startedAt: sql`COALESCE(${backupJobs.startedAt}, ${now.toISOString()}::timestamptz)`,
      }),
    })
    .where(and(eq(backupJobs.id, params.jobId), inArray(backupJobs.status, IN_FLIGHT_BACKUP_JOB_STATUSES)))
    .returning({ id: backupJobs.id });

  if (updated.length === 0) {
    return false;
  }

  await refreshDispatchedExpectation('backup', params.deviceId, params.jobId);
  return true;
}

/**
 * The same acknowledgement for a backup that has a command row (on-demand SQL
 * Server and Hyper-V). Called where the reply is received, so the job records
 * it whoever queued the command and whether or not they still wait.
 */
export async function applyBackupCommandAck(params: {
  command: { deviceId: string; payload: unknown };
  queued: boolean;
}): Promise<boolean> {
  const job = await findBackupJobOfCommand(params.command);
  if (!job) {
    console.warn(`[BackupProgress] Device ${params.command.deviceId} acknowledged a backup command that names none of its jobs`);
    return false;
  }
  return applyBackupStartedAck({ jobId: job.id, deviceId: job.deviceId, queued: params.queued });
}
