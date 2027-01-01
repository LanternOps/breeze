/**
 * Backup Queue — enqueue helpers for backup job dispatch/result processing
 *
 * Extracted from backupWorker.ts to keep files under the 500-line limit.
 * Re-exported from backupWorker.ts for backward compatibility.
 */

import { Queue } from 'bullmq';
import { and, eq, isNull } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { backupConfigs, backupJobs } from '../db/schema';
import { createInstrumentedQueue } from '../services/bullmqQueue';
import { enqueueOrReplaceStale, isReusableState } from '../services/bullmqUtils';
import { readReceivedResult, withoutNulCharacters } from '../services/backupReceivedResult';
import { isBullMQConnectionDown } from '../services/redis';
import {
  backupQueueJobDataSchema,
  type BackupQueueJobData,
  type QueueActorMeta,
  withQueueMeta,
} from './queueSchemas';

const BACKUP_QUEUE = 'backup';

/**
 * One-shot options for `dispatch-backup` (#4137).
 *
 * `processDispatchBackup` is NOT idempotent: its Phase 3
 * (`prepareBackupDispatchTargets`) INSERTs a brand-new `backup_jobs` child row
 * for every target after the first, and commits them before the Phase-4 sends.
 * A retry therefore re-runs Phase 3 and creates a SECOND set of children while
 * the first set is stranded at status='running' forever — nothing sweeps
 * children by parent id, because no parent linkage column exists. It would
 * also re-send commands the agent may already be running.
 *
 * So the dispatch gives up retries entirely: a failed dispatch leaves the job
 * row as the retry surface (the scheduler creates a fresh job on the next
 * tick, and an operator can re-run it manually), exactly the trade the other
 * non-idempotent one-shots in this repo make — `jobs/aiAgentEnqueuer.ts`,
 * `jobs/orgMerge.ts`, `jobs/tenantErasure.ts`.
 *
 * `attempts: 1` alone does not close the whole hole: BullMQ re-delivers a
 * STALLED job (worker process killed mid-run) independently of `attempts`,
 * up to the worker's `maxStalledCount`. `processDispatchBackup` therefore also
 * refuses to run a re-delivery — see the `redelivered` guard in backupWorker.ts.
 */
const DISPATCH_JOB_OPTIONS = {
  attempts: 1,
};

/** The same, for the ids that are kept after the job ends. */
const DISPATCH_QUEUE_OPTIONS = {
  ...DISPATCH_JOB_OPTIONS,
  removeOnComplete: { count: 50 },
  removeOnFail: { count: 100 },
};

/**
 * How many times a dispatch is queued again while the device has not reported
 * its backup helper (backupWorker holdForHelperReport) — and so how many
 * re-queue ids a cancellation looks for.
 */
export const BACKUP_CAPABILITY_WAIT_MAX_ATTEMPTS = 40;

let backupQueue: Queue | null = null;

export function getBackupQueue(): Queue {
  if (!backupQueue) {
    backupQueue = createInstrumentedQueue(BACKUP_QUEUE);
  }
  return backupQueue;
}

export async function closeBackupQueue(): Promise<void> {
  if (backupQueue) {
    await backupQueue.close();
    backupQueue = null;
  }
}

// ── Job data sub-types (needed by enqueue callers) ───────────────────────────

export interface ProcessResultsResult {
  status: string;
  // The agent's own terminal status (`completed` | `partial` | …), distinct
  // from `status` above which is the outer completed/failed command status.
  // See backupProcessResultSchema — a `partial` run rides only this key.
  agentStatus?: string;
  jobId?: string;
  snapshotId?: string;
  filesBackedUp?: number;
  bytesBackedUp?: number;
  uploadedBytes?: number;
  warning?: string;
  // Partial-success count and incremental dedup accounting. Must ride the
  // queue payload: the persistence layer only writes what arrives here, and
  // dropping them silently zeroes the job's error count and upload savings.
  errorCount?: number;
  referencedFiles?: number;
  referencedBytes?: number;
  // system_image (system-state) backups carry these; the WS handler must
  // forward them or the snapshot loses its type label + BMR restore manifest.
  // Free-form agent job metadata — see backupProcessResultSchema (#5413).
  metadata?: Record<string, unknown>;
  backupType?: 'file' | 'system_image' | 'database' | 'application';
  systemStateManifest?: Record<string, unknown> | null;
  // Bare-metal recovery (W01): disk layout + guard verdict, same forwarding
  // rationale as systemStateManifest above.
  layoutManifest?: Record<string, unknown> | null;
  bareMetal?: { restorable: boolean; reasons: string[] } | null;
  // Windows VSS diagnostics (#3027). Must ride the queue payload for the same
  // reason the manifest does: the persistence layer only writes what arrives
  // here, and dropping it leaves backup_jobs.vss_metadata permanently NULL.
  // Typed `unknown` on purpose — see backupProcessResultSchema.
  vssMetadata?: unknown;
  snapshot?: {
    id: string;
    timestamp?: string;
    size?: number;
    files?: Array<{
      sourcePath: string;
      // D12 (#5413): the stable pre-VSS path. Declared here as well as on both
      // zod schemas so a caller building this literal by hand cannot drop it.
      originalPath?: string;
      backupPath: string;
      size?: number;
      modTime?: string;
      // W02 fidelity: content-less entries (symlinks/directories) — see
      // backupSnapshotFileResultSchema / backupSnapshotFileSchema.
      kind?: 'symlink' | 'dir';
      linkTarget?: string;
    }>;
    // D18 (#5429/§3.1): must mirror backupSnapshotSummarySchema, or
    // agentWs.ts's caller can construct a ProcessResultsResult carrying these
    // fields (from the parsed WS ingress payload) that TypeScript happily
    // accepts here, then loses at the very next hop when
    // backupQueueJobDataSchema.parse(...) strict-validates it.
    baseSnapshotId?: string;
    formatVersion?: number;
    backupIdentity?: string;
  };
  // Snapshot attestation envelope, forwarded verbatim (validated where it is
  // recorded, services/backupAttestation.ts).
  attestation?: unknown;
  error?: string;
}

/**
 * The OPTIONAL free-text fields of the result. The strict queue schema declares
 * each as a non-empty string, but the ingress schema (routes/backup/
 * resultSchemas.ts) accepts any string, so a helper that reports one blank gets
 * past ingress and is then refused here, failing a run that succeeded (#7466:
 * the Hyper-V export sends `warning: ""` on every clean run).
 *
 * Blank means "not reported": {@link withBlankOptionalStringsAbsent} drops these
 * keys when they are empty or whitespace-only, just before the strict parse. The
 * queue schema stays strict for everything else. The required `status` is
 * server-derived and deliberately NOT listed: a blank one is a server bug and
 * must still be refused. backupEnqueue.test.ts derives the optional
 * non-empty-string keys from the queue schema and fails if one is missing here.
 */
const BLANK_AS_ABSENT_RESULT_KEYS = [
  'agentStatus',
  'jobId',
  'snapshotId',
  'warning',
  'error',
] as const satisfies ReadonlyArray<keyof ProcessResultsResult>;

function withBlankOptionalStringsAbsent(result: ProcessResultsResult): ProcessResultsResult {
  const normalized: ProcessResultsResult = { ...result };
  for (const key of BLANK_AS_ABSENT_RESULT_KEYS) {
    const value = normalized[key];
    if (typeof value === 'string' && value.trim() === '') {
      delete normalized[key];
    }
  }
  return normalized;
}

const SYSTEM_DISPATCH_META: QueueActorMeta = {
  actorType: 'system',
  actorId: null,
  source: 'worker:backup:dispatch',
};

const AGENT_RESULT_META: QueueActorMeta = {
  actorType: 'agent',
  actorId: null,
  source: 'route:agentWs:backup-result',
};

// ── Public enqueue functions ─────────────────────────────────────────────────

export async function enqueueBackupDispatch(
  jobId: string,
  configId: string,
  orgId: string,
  deviceId: string,
  meta: QueueActorMeta = SYSTEM_DISPATCH_META,
  options: { catchUpUntil?: string; seedSeriesId?: string } = {},
): Promise<string> {
  const queue = getBackupQueue();
  const dispatchId = dispatchQueueJobId(jobId);
  if (options.seedSeriesId) {
    const existing = await queue.getJob(dispatchId);
    if (existing) {
      if (await existing.getState() !== 'failed') return dispatchId;
      // A monitor selection may predate the failure. Only retry if dispatch
      // still hasn't admitted the slice (see createSeedContinuation).
      const [pending] = await withSystemDbAccessContext(() => db.select({ id: backupJobs.id })
        .from(backupJobs).where(and(
          eq(backupJobs.id, jobId), eq(backupJobs.orgId, orgId),
          eq(backupJobs.configId, configId), eq(backupJobs.deviceId, deviceId),
          eq(backupJobs.seedSeriesId, options.seedSeriesId!),
          eq(backupJobs.type, 'incremental'), eq(backupJobs.status, 'pending'),
          isNull(backupJobs.seedOrdinal), isNull(backupJobs.startedAt), isNull(backupJobs.catchUpUntil),
        )).limit(1));
      if (pending) {
        // BullMQ atomically moves only a failed id to waiting, retaining
        // the original approval generation. Start a fresh one-shot so the
        // worker still refuses stalled redeliveries within this attempt.
        // If configuration changed since that generation, the worker
        // fails closed with backup_config_changed.
        try {
          await existing.retry('failed', {resetAttemptsStarted: true, resetAttemptsMade: true});
        } catch (error) {
          // A racing monitor may already have recovered this dispatch.
          const state = await existing.getState();
          if (state === 'unknown' || state === 'failed') throw error;
        }
      }
      return dispatchId;
    }
  }
  const job = await queue.add(
    'dispatch-backup',
    await dispatchPayload(jobId, configId, orgId, deviceId, meta, options.catchUpUntil),
    { jobId: dispatchId, ...DISPATCH_QUEUE_OPTIONS },
  );
  return job.id!;
}

/** BullMQ id of a job's first dispatch. */
function dispatchQueueJobId(jobId: string): string {
  return `backup-dispatch-${jobId}`;
}

async function dispatchPayload(
  jobId: string,
  configId: string,
  orgId: string,
  deviceId: string,
  meta: QueueActorMeta,
  catchUpUntil: string | undefined,
): Promise<BackupQueueJobData> {
  return dispatchPayloadOf({ jobId, configId, orgId, deviceId }, await currentConfigGeneration(orgId, configId), meta, catchUpUntil);
}

async function currentConfigGeneration(orgId: string, configId: string): Promise<number | undefined> {
  // Site-ceiling gate contract §3: snapshot the config's CURRENT
  // approval_generation at enqueue time. backupWorker's dispatch precheck
  // compares this against the freshly-reloaded row and fails the job closed
  // (backup_config_changed) if the config was edited after this job was
  // queued — the scheduler's next tick then re-enqueues against the new
  // generation.
  // The callers have committed the job. Release this separate read
  // transaction too before waiting on the queue.
  const [configRow] = await withSystemDbAccessContext(() => db
    .select({ approvalGeneration: backupConfigs.approvalGeneration })
    .from(backupConfigs)
    .where(and(eq(backupConfigs.orgId, orgId), eq(backupConfigs.id, configId)))
    .limit(1));
  return configRow?.approvalGeneration;
}

function dispatchPayloadOf(
  { jobId, configId, orgId, deviceId }: { jobId: string; configId: string; orgId: string; deviceId: string },
  configGeneration: number | undefined,
  meta: QueueActorMeta,
  catchUpUntil: string | undefined,
): BackupQueueJobData {
  return backupQueueJobDataSchema.parse(withQueueMeta({
    type: 'dispatch-backup' as const,
    jobId,
    configId,
    orgId,
    deviceId,
    configGeneration,
    ...(catchUpUntil ? { catchUpUntil } : {}),
  }, meta));
}

type DispatchBackupQueueData = Extract<BackupQueueJobData, { type: 'dispatch-backup' }>;

/** BullMQ id of the `attempt`-th re-queue of a dispatch waiting for the helper report. */
function capabilityWaitQueueJobId(jobId: string, attempt: number): string {
  return `backup-dispatch-${jobId}-capability-wait-${attempt}`;
}

/**
 * Queue the same dispatch again, `delayMs` from now, because the device has
 * not reported its backup helper yet (backupWorker holdForHelperReport).
 *
 * The payload is the original one — including the config generation it was
 * first queued with, so an edit made while waiting still fails the job closed
 * — plus the wait bookkeeping. Each re-queue gets its own BullMQ id: the id of
 * the job being processed still exists (and completed ids are retained), so
 * reusing one would be silently dropped. Same one-shot options as every
 * dispatch; the worker's redelivery guard applies to each re-queue as well.
 */
export async function enqueueBackupDispatchCapabilityWait(
  data: DispatchBackupQueueData,
  wait: { attempt: number; since: string },
  delayMs: number,
): Promise<string> {
  const queue = getBackupQueue();
  const payload = backupQueueJobDataSchema.parse({
    ...data,
    capabilityWaitAttempt: wait.attempt,
    capabilityWaitSince: wait.since,
  });
  const job = await queue.add(
    'dispatch-backup',
    payload,
    {
      jobId: capabilityWaitQueueJobId(data.jobId, wait.attempt),
      delay: delayMs,
      ...DISPATCH_JOB_OPTIONS,
      removeOnComplete: { count: 50 },
      removeOnFail: { count: 100 },
    }
  );
  return job.id!;
}

/**
 * How long after an agent connects its catch-up dispatch runs. Lets a flapping
 * agent settle, the presence lease land and the first heartbeat report the
 * backup helper.
 */
const BACKUP_CATCH_UP_DISPATCH_DELAY_MS = 15_000;

/** BullMQ id of the dispatch an agent connect queues for a waiting job (#11013). */
function catchUpQueueJobId(jobId: string): string {
  return `backup-dispatch-${jobId}-catch-up`;
}

/**
 * Queue the dispatch of a job that waited for its device (#11013).
 *
 * One stable id per job is the debounce: a connect while this dispatch is still
 * queued or running is a BullMQ no-op. The id has to free as soon as the
 * dispatch finishes, because a flapping agent can leave the job waiting again
 * and a retained finished job would silently swallow the next connect. So,
 * unlike every other dispatch, it is not kept after it finishes. The row claim
 * in prepareBackupDispatchTargets is what guarantees a single send.
 */
export async function enqueueBackupCatchUpDispatch(row: {
  jobId: string;
  configId: string;
  orgId: string;
  deviceId: string;
  catchUpUntil: Date;
  /** The generation stamped on the row when the job started waiting. */
  configGeneration?: number;
}): Promise<string> {
  const queue = getBackupQueue();
  // NOT re-read from backup_configs: a fresh read would bless an edit made
  // while the job waited, which site-ceiling gate contract §3 must fail closed.
  const payload = backupQueueJobDataSchema.parse(withQueueMeta({
    type: 'dispatch-backup' as const,
    jobId: row.jobId,
    configId: row.configId,
    orgId: row.orgId,
    deviceId: row.deviceId,
    configGeneration: row.configGeneration,
    catchUpUntil: row.catchUpUntil.toISOString(),
    catchUpDispatch: true as const,
  }, SYSTEM_DISPATCH_META));
  const job = await queue.add(
    'dispatch-backup',
    payload,
    {
      jobId: catchUpQueueJobId(row.jobId),
      delay: BACKUP_CATCH_UP_DISPATCH_DELAY_MS,
      ...DISPATCH_JOB_OPTIONS,
      removeOnComplete: true,
      removeOnFail: true,
    }
  );
  return job.id!;
}

export type BackupResultsJob = Extract<BackupQueueJobData, { type: 'process-results' }>;

/** The queue entry that records a backup result. Throws a ZodError for a result the queue would refuse. */
export function buildBackupResultsJob(
  jobId: string,
  orgId: string,
  deviceId: string,
  result: ProcessResultsResult,
  meta: QueueActorMeta = AGENT_RESULT_META,
  options: { dispatchExpectationVerified?: true } = {},
): BackupResultsJob {
  return backupQueueJobDataSchema.parse(withQueueMeta({
    type: 'process-results' as const,
    jobId,
    orgId,
    deviceId,
    result: withoutNulCharacters(withBlankOptionalStringsAbsent(result)),
    ...(options.dispatchExpectationVerified ? { dispatchExpectationVerified: true as const } : {}),
  }, meta)) as BackupResultsJob;
}

const backupResultQueueJobId = (jobId: string) => `backup-result-${jobId}`;

/**
 * Hands the stored result of a job to the queue, in the entry that the version
 * before this one uses too (name, id, contents and tries). So a result that was
 * acknowledged is recorded whichever of the two serves the queue, also after a
 * return to that version. A worker of this version takes the result from the job
 * row (backupWorker recordStoredResult) and leaves the waiting between two tries
 * to the sweep (jobs/backupResultSweep.ts).
 *
 * A waiting or running entry stays as it is; a finished or failed one is
 * replaced. The queue is asked first and the result, up to 5 MB, read after: a
 * call that waits for Redis holds an id. A stored result that does not fit the
 * entry goes by its id, and the worker reports why.
 */
export async function enqueueStoredBackupResult(jobId: string): Promise<void> {
  if (await storedBackupResultState(jobId) === 'in_hand') return;
  const stored = await withSystemDbAccessContext(() => readReceivedResult(jobId));
  if (!stored) return;
  const entry = backupResultsJobOf(jobId, stored) ?? backupQueueJobDataSchema.parse({ type: 'record-backup-result', jobId });
  await enqueueOrReplaceStale(
    getBackupQueue(),
    entry.type,
    backupResultQueueJobId(jobId),
    entry,
    {
      attempts: 3, backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: { count: 50 }, removeOnFail: { count: 100 },
    },
    '[BackupWorker]',
  );
}

function backupResultsJobOf(jobId: string, stored: { orgId: string; deviceId: string; result: string }): BackupQueueJobData | null {
  try {
    return backupQueueJobDataSchema.parse(withQueueMeta({
      type: 'process-results' as const, jobId, orgId: stored.orgId, deviceId: stored.deviceId, result: JSON.parse(stored.result),
      // Only the first result of a job that was sent is ever stored.
      dispatchExpectationVerified: true as const,
    }, AGENT_RESULT_META));
  } catch {
    return null;
  }
}

/**
 * The same, right after a result was stored, without waiting for the queue: a
 * call to it can wait for as long as Redis is away. With the connection known
 * to be down it is not tried. Either way the sweep takes the result.
 */
export function queueStoredBackupResult(jobId: string): void {
  if (isBullMQConnectionDown()) return;
  void runOutsideDbContext(() => enqueueStoredBackupResult(jobId)).catch((err: unknown) => {
    console.error(`[BackupWorker] The result of backup job ${jobId} is stored but could not be queued; the sweep offers it again:`, err);
  });
}

/** Where the entry of a stored result stands: still in the queue's hands, failed, or neither. */
export async function storedBackupResultState(jobId: string): Promise<'in_hand' | 'failed' | 'gone'> {
  const existing = await getBackupQueue().getJob(backupResultQueueJobId(jobId));
  if (!existing) return 'gone';
  const state = await existing.getState();
  return isReusableState(state) ? 'in_hand' : state === 'failed' ? 'failed' : 'gone';
}

/** Every BullMQ id under which the dispatch of a job may wait. */
function dispatchQueueJobIds(jobId: string): string[] {
  const ids = [dispatchQueueJobId(jobId), catchUpQueueJobId(jobId)];
  for (let attempt = 1; attempt <= BACKUP_CAPABILITY_WAIT_MAX_ATTEMPTS; attempt++) {
    ids.push(capabilityWaitQueueJobId(jobId, attempt));
  }
  return ids;
}

/** A dispatch that ran and failed was not lost. It is tried again, but not on every pass. */
const FAILED_DISPATCH_PAUSE_MS = 10 * 60_000;

/**
 * Queue the dispatch of a job again because no entry of the queue has it any
 * more (jobs/backupDispatchSweep.ts). Returns false when one still does, or has
 * just failed, or when `stillLost` says no. It is asked after the queue: a
 * dispatch that has ended has committed what it did to the job.
 */
export async function offerBackupDispatch(
  job: { jobId: string; configId: string; orgId: string; deviceId: string },
  stillLost: () => Promise<{ configGeneration: number; catchUpUntil?: string } | null>,
): Promise<boolean> {
  const queue = getBackupQueue();
  const inHand = async (id: string) => {
    const existing = await queue.getJob(id);
    if (!existing) return false;
    const state = await existing.getState();
    return isReusableState(state)
      || (state === 'failed' && (existing.finishedOn ?? 0) > Date.now() - FAILED_DISPATCH_PAUSE_MS);
  };
  // Nearly every job that waits its turn stops here. The other ids are asked for in one call.
  const [first, ...others] = dispatchQueueJobIds(job.jobId);
  if (await inHand(first!)) return false;
  const client = await queue.client as unknown as { exists: (...keys: string[]) => Promise<number> };
  if (await client.exists(...others.map((id) => queue.toKey(id))) > 0) {
    if ((await Promise.all(others.map(inHand))).includes(true)) return false;
  }
  const current = await stillLost();
  if (!current) return false;
  await enqueueOrReplaceStale(
    queue,
    'dispatch-backup',
    dispatchQueueJobId(job.jobId),
    dispatchPayloadOf(job, current.configGeneration, SYSTEM_DISPATCH_META, current.catchUpUntil),
    DISPATCH_QUEUE_OPTIONS,
    '[BackupWorker]',
  );
  return true;
}

/**
 * Remove a backup's dispatch that has not started yet. A dispatch waiting for
 * the device's helper report lives under a re-queue id instead of the
 * original (enqueueBackupDispatchCapabilityWait), and a job that waited for its
 * device under a catch-up id, so each of those is looked up too; at most one of
 * them is ever still queued.
 */
export async function removeQueuedBackupDispatch(jobId: string): Promise<boolean> {
  const queue = getBackupQueue();
  const candidates = await Promise.all(dispatchQueueJobIds(jobId).map((id) => queue.getJob(id)));

  let removed = false;
  for (const queuedJob of candidates) {
    if (!queuedJob) continue;
    const state = await queuedJob.getState();
    if (state !== 'waiting' && state !== 'delayed' && state !== ('paused' as string)) continue;
    await queuedJob.remove();
    removed = true;
  }
  return removed;
}

export function backupDispatchErrorCode(error: unknown): string {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  const reason = code ?? name;
  return typeof reason === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(reason) ? reason : 'Error';
}
