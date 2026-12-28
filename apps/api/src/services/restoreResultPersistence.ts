import { backupHelperStopped, HELPER_STOPPED } from './backupFailureSummary';
import { STORAGE_SESSION_MAX_BATCH, STORAGE_SESSION_REFRESH_INTERVAL_SECONDS } from './backupStorageSessionBudget';
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '../db';
import { backupStorageSessions, deviceCommands, devices, restoreJobs } from '../db/schema';
import { getCommandTimeoutMs } from './commandTimeouts';
import { redactSecretsFromOutput } from './secretRedaction';
import { boundQuarantinedPaths } from './agentCommandResultValidation';

export type RestoreCommandResultLike = {
  status: 'completed' | 'failed' | 'timeout';
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  durationMs?: number;
  error?: string;
  result?: unknown;
};

function normalizeTargetConfig(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

export function deriveRestoreStatus(
  commandStatus: RestoreCommandResultLike['status'],
  payloadStatus?: unknown
): 'completed' | 'failed' | 'partial' {
  if (commandStatus !== 'completed') return 'failed';
  // 'refused' = the rebuild engine's preflight declined; nothing was restored.
  if (payloadStatus === 'failed' || payloadStatus === 'refused') return 'failed';
  if (payloadStatus === 'partial' || payloadStatus === 'degraded') return 'partial';
  return 'completed';
}

/**
 * A file restore that went through its whole list and left some files out. The
 * helper sends it as a failed command. One that was stopped or lost its storage
 * session on the way is `partial` in the body too, but carries the reason in
 * `error`; it has to be run again and stays failed.
 */
function ranToPartialEnd(commandType: string, body: Record<string, unknown>): boolean {
  return commandType === 'backup_restore' && body.status === 'partial' && !body.error && !body.code;
}

export function isMutableRestoreStatus(status: string | null | undefined): boolean {
  return status === 'pending' || status === 'running';
}

/**
 * #3607 — a restore job that is `failed` ONLY because a server-side sweep gave
 * up on it, not because the device reported a failure.
 *
 * `propagateTimedOutDeviceCommand` (jobs/staleCommandReaper.ts) fails the
 * restore job in lockstep with the `device_commands` timeout and stamps
 * `targetConfig.result.timedOutBy = 'server'`. That stamp is the marker: the
 * agent never said anything, the server guessed.
 *
 * Before #3607 the guess was unfalsifiable — the widened `device_commands`
 * acceptance did not exist, so a late restore result was rejected at ingest and
 * both rows stayed consistently "timed out". Now the command row DOES accept
 * the real result, so without this the two rows disagree: `device_commands`
 * would read `completed` while `restore_jobs` still read `failed`, and the UI
 * reads the latter. Let the device's actual outcome supersede the guess, on the
 * same terms as the script path.
 *
 * Deliberately narrow: only the server's own timeout stamp qualifies. A restore
 * the AGENT reported as failed carries no `timedOutBy`, and stays final.
 */
export function isServerTimedOutRestoreJob(job: {
  status?: string | null;
  targetConfig?: unknown;
}): boolean {
  if (job.status !== 'failed') return false;
  const targetConfig = job.targetConfig as Record<string, unknown> | null | undefined;
  const result = targetConfig?.result as Record<string, unknown> | null | undefined;
  return result?.timedOutBy === 'server';
}

export function buildRestoreResultMetadata(
  commandType: string,
  result: RestoreCommandResultLike,
  restoreData: Record<string, unknown>
): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    commandType,
    status: restoreData.status ?? result.status,
  };

  for (const key of [
    'snapshotId',
    'filesRestored',
    'bytesRestored',
    'filesFailed',
    // backup_restore: entries never reached because the storage session ended
    // (code `storage_session_lost`); not failures.
    'filesNotAttempted',
    // backup_restore: failures because another file of the backup has the place.
    'filesClashed',
    'failedFiles',
    'stagingDir',
    // backup_restore: the folder the files were written under (#12736).
    'restoredTo',
    'stateApplied',
    'driversInjected',
    'validated',
    'vmName',
    'newVmId',
    'vhdxPath',
    'durationMs',
    'bootTimeMs',
    'warnings',
    'error',
    'backgroundSyncActive',
    'syncProgress',
    'databaseName',
    'restoredAs',
    // W05a bare_metal_rebuild engine result
    'phaseReached',
    'refusal',
    'target',
    // W06d: bare_metal_rebuild's optional Hyper-V VM outcome (Windows host)
    'vmCreated',
    'vmError',
    // Windows entries restored with a restrictive access list
    'securityDescriptorQuarantined',
    'securityDescriptorQuarantinedPaths',
    // bmr_recover outcome code
    'code',
  ]) {
    if (restoreData[key] !== undefined) {
      metadata[key] = restoreData[key];
    }
  }

  // How many failedFiles / warnings entries were left out to fit the result
  // limits (agent or validator); kept only as non-negative integers.
  for (const key of ['failedFilesOmitted', 'warningsOmitted', 'securityDescriptorQuarantinedPathsOmitted']) {
    const value = restoreData[key];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
      metadata[key] = value;
    }
  }

  if (metadata.securityDescriptorQuarantinedPaths !== undefined) {
    const bounded = boundQuarantinedPaths(metadata.securityDescriptorQuarantinedPaths);
    if (bounded === undefined) delete metadata.securityDescriptorQuarantinedPaths;
    else {
      const dropped = Array.isArray(metadata.securityDescriptorQuarantinedPaths)
        ? metadata.securityDescriptorQuarantinedPaths.length - bounded.length : 0;
      if (dropped > 0) {
        metadata.securityDescriptorQuarantinedPathsOmitted =
          Number(metadata.securityDescriptorQuarantinedPathsOmitted ?? 0) + dropped;
      }
      metadata.securityDescriptorQuarantinedPaths = bounded;
    }
  }

  if (result.error && metadata.error === undefined) {
    metadata.error = result.error;
  }
  if (result.stderr && metadata.stderr === undefined) {
    metadata.stderr = result.stderr;
  }
  if (result.durationMs !== undefined && metadata.durationMs === undefined) {
    metadata.durationMs = result.durationMs;
  }

  // #2434: error/stderr/warnings (and vmError) are agent-supplied free text persisted into
  // restore_jobs.targetConfig.result and surfaced in the restore UI — redact
  // secrets before persistence (whichever source populated them above).
  if (typeof metadata.error === 'string') {
    metadata.error = redactSecretsFromOutput(metadata.error);
  }
  if (typeof metadata.stderr === 'string') {
    metadata.stderr = redactSecretsFromOutput(metadata.stderr);
  }
  const failure = metadata.error || metadata.stderr;
  if (commandType === 'backup_restore' && result.status === 'failed' &&
      typeof failure === 'string' && backupHelperStopped(failure)) {
    metadata.errorDetail = failure;
    metadata.error = HELPER_STOPPED.restore;
  }
  if (typeof metadata.vmError === 'string') {
    metadata.vmError = redactSecretsFromOutput(metadata.vmError);
  }
  if (Array.isArray(metadata.warnings)) {
    metadata.warnings = metadata.warnings.map((warning) =>
      typeof warning === 'string' ? redactSecretsFromOutput(warning) : warning
    );
  }

  return metadata;
}

function extractRestoreData(result: RestoreCommandResultLike): Record<string, unknown> {
  return result.result && typeof result.result === 'object' && !Array.isArray(result.result)
    ? result.result as Record<string, unknown>
    : {};
}

// Runs in the agent's org transaction. Only the helper's rate-limited
// progress frames carry completed counts, including zero while reading
// the manifest. A byte update can represent work on a single large file.
export async function applyRestoreProgress(
  agentId: string, commandId: string, files: number, bytes: number, phase?: string,
  current = 0, bytesProcessed = 0,
): Promise<boolean> {
  // Lock the command and fetch only progress. jsonb_set preserves selectedPaths
  // and other keys, though PostgreSQL still writes a new jsonb value.
  const [command] = await db.select({
    deviceId: deviceCommands.deviceId,
    executedAt: deviceCommands.executedAt,
    restoreProgress: sql<Record<string, unknown> | null>`${deviceCommands.payload}->'restoreProgress'`,
  }).from(deviceCommands)
    .where(and(
      eq(deviceCommands.id, commandId),
      eq(deviceCommands.type, 'backup_restore'),
      eq(deviceCommands.status, 'sent'),
      sql`EXISTS (SELECT 1 FROM ${devices}
        JOIN ${restoreJobs} ON ${restoreJobs.deviceId} = ${devices.id}
        WHERE ${devices.id} = ${deviceCommands.deviceId} AND ${devices.agentId} = ${agentId}
          AND ${restoreJobs.commandId} = ${deviceCommands.id}
          AND ${inArray(restoreJobs.status, ['pending', 'running'])})`,
    ))
    .for('update');
  if (!command?.executedAt) return false;
  const now = new Date();
  const start = command.executedAt.getTime();
  const elapsedMs = Math.max(0, now.getTime() - start);
  // Do not reopen an expired command between reaper sweeps.
  if (elapsedMs >= getCommandTimeoutMs('backup_restore', { restoreProgress: command.restoreProgress })) return false;

  const safePhase = phase && /^[a-z_]{1,64}$/.test(phase) ? phase : 'restoring';
  const prior = command.restoreProgress;
  const previous = (key: string) => typeof prior?.[key] === 'number' ? prior[key] : 0;
  // Current has different units across phases. Remember each phase's
  // high-water mark for this file, including legacy single-phase frames.
  const phases: Record<string, number> = {};
  if (files <= previous('filesRestored')) {
    if (typeof prior?.phase === 'string') phases[prior.phase] = previous('current');
    if (prior?.phaseCurrent && typeof prior.phaseCurrent === 'object') {
      for (const [name, value] of Object.entries(prior.phaseCurrent)) {
        if (typeof value === 'number') phases[name] = value;
      }
    }
  }
  const seen = Object.hasOwn(phases, safePhase);
  if (seen && current <= phases[safePhase]! && bytesProcessed <= previous('bytesProcessed')
    && files <= previous('filesRestored') && bytes <= previous('bytesRestored')) return false;

  const restoreProgress = {
    phase: safePhase,
    current: Math.max(current, seen ? phases[safePhase]! : 0),
    phaseCurrent: { ...phases, [safePhase]: Math.max(current, seen ? phases[safePhase]! : 0) },
    bytesProcessed: Math.max(bytesProcessed, previous('bytesProcessed')),
    filesRestored: Math.max(files, previous('filesRestored')),
    bytesRestored: Math.max(bytes, previous('bytesRestored')),
    elapsedMs: Math.max(elapsedMs, previous('elapsedMs')),
  };
  await db.update(deviceCommands)
    .set({ payload: sql`jsonb_set(coalesce(${deviceCommands.payload}, '{}'::jsonb),
      '{restoreProgress}', ${JSON.stringify(restoreProgress)}::jsonb)` })
    .where(eq(deviceCommands.id, commandId));

  // The read session has an independent deadline. Never renew a lease
  // here or revive a session that already ended.
  const deadline = new Date(start + getCommandTimeoutMs('backup_restore', { restoreProgress }));
  // Subtract rounded lifetime totals, never round each frame up to a batch.
  const next = sql`${deadline.toISOString()}::timestamptz`;
  const rounds = (end: ReturnType<typeof sql>) => sql`greatest(1, ceil(
    extract(epoch from (${end} - ${backupStorageSessions.createdAt})) / ${STORAGE_SESSION_REFRESH_INTERVAL_SECONDS}
  )::integer)`;
  const extra = sql`${STORAGE_SESSION_MAX_BATCH}::integer *
    (${rounds(next)} - ${rounds(sql`${backupStorageSessions.deadline}`)})`;
  await db.update(backupStorageSessions)
    .set({
      deadline: sql`greatest(${backupStorageSessions.deadline}, ${next})`,
      maxCalls: sql`${backupStorageSessions.maxCalls} + ${extra}`,
      maxResolvedObjects: sql`${backupStorageSessions.maxResolvedObjects} + ${extra}`,
    })
    .where(and(
      eq(backupStorageSessions.commandId, commandId),
      eq(backupStorageSessions.deviceId, command.deviceId),
      eq(backupStorageSessions.scope, 'snapshot_read'),
      isNull(backupStorageSessions.revokedAt),
      gt(backupStorageSessions.expiresAt, now),
      gt(backupStorageSessions.deadline, now),
      sql`${backupStorageSessions.deadline} < ${next}`,
    ));

  // Downloads and installs overlap. Keep raw phases for timeout accounting,
  // but show one stable phase from the first install until the terminal result.
  const displayPhase = restoreProgress.filesRestored > 0
    || Object.hasOwn(restoreProgress.phaseCurrent, 'installing')
    || Object.hasOwn(restoreProgress.phaseCurrent, 'restoring') ? 'restoring' : safePhase;
  const [job] = await db.update(restoreJobs)
    .set({
      status: 'running',
      startedAt: sql`coalesce(${restoreJobs.startedAt}, ${now.toISOString()}::timestamp)`,
      updatedAt: now,
      restoredFiles: sql`greatest(${restoreJobs.restoredFiles}, ${files})`,
      restoredSize: sql`greatest(${restoreJobs.restoredSize}, ${bytes})`,
      targetConfig: sql`coalesce(${restoreJobs.targetConfig}, '{}'::jsonb) || jsonb_build_object(
        'result', jsonb_build_object('commandType', 'backup_restore', 'status', 'running', 'phase', ${displayPhase}::text)
      )`,
    })
    .where(and(
      eq(restoreJobs.commandId, commandId),
      eq(restoreJobs.deviceId, command.deviceId),
      inArray(restoreJobs.status, ['pending', 'running']),
    ))
    .returning({ id: restoreJobs.id });
  return !!job;
}

export async function updateRestoreJobFromResult(
  restoreJob: {
    id: string;
    status?: string | null;
    targetConfig?: unknown;
  },
  commandType: string,
  result: RestoreCommandResultLike
): Promise<boolean> {
  const restoreData = extractRestoreData(result);
  const counts = {
    ...(typeof restoreData.bytesRestored === 'number' ? { restoredSize: restoreData.bytesRestored } : {}),
    ...(typeof restoreData.filesRestored === 'number' ? { restoredFiles: restoreData.filesRestored } : {}),
  };
  // The route records cancellation before the helper finishes unwinding.
  // Its final counts may include work since the last progress frame.
  async function saveCancelledCounts(): Promise<boolean> {
    if (commandType !== 'backup_restore' || !Object.keys(counts).length) return false;
    const updated = await db.update(restoreJobs).set(counts)
      .where(and(eq(restoreJobs.id, restoreJob.id), eq(restoreJobs.status, 'cancelled')))
      .returning({ id: restoreJobs.id });
    return updated.length > 0;
  }
  if (restoreJob.status === 'cancelled') return saveCancelledCounts();
  const recoveringServerTimeout = isServerTimedOutRestoreJob(restoreJob);
  if (!isMutableRestoreStatus(restoreJob.status ?? null) && !recoveringServerTimeout) {
    return false;
  }

  const nextTargetConfig = normalizeTargetConfig(restoreJob.targetConfig);
  const metadata = buildRestoreResultMetadata(commandType, result, restoreData);
  nextTargetConfig.result = metadata;

  // #6415 — the TOP-LEVEL `error` key is owned by the sweep that guessed, not
  // by the device: `propagateTimedOutDeviceCommand` stamps it alongside
  // `result.timedOutBy = 'server'` (jobs/staleCommandReaper.ts). `result` above
  // is rebuilt from scratch, but the spread carried the stale top-level string
  // through untouched, so a restore that finished successfully after the
  // server had already given up kept "Server-side timeout: no response from
  // agent after 60 minutes" forever — and `toRestoreResponse`
  // (routes/backup/restore.ts) falls back to exactly that key for its
  // `errorSummary` when the fresh result carries no error, surfacing a timeout
  // banner on a completed recovery. The device's own outcome is authoritative
  // now, so the sweep's guess is dropped unconditionally. Nothing is lost when
  // the device DID report a failure: `metadata.error` carries it inside
  // `result`, which both `toRestoreResponse` and `isServerTimedOutRestoreJob`
  // read in preference to the top-level key.
  delete nextTargetConfig.error;

  const updated = await db
    .update(restoreJobs)
    .set({
      status: ranToPartialEnd(commandType, restoreData) ? 'partial' : deriveRestoreStatus(result.status, restoreData.status),
      completedAt: new Date(),
      // A missing body carries no new totals. Preserve file restore progress.
      ...(commandType === 'backup_restore' ? counts : { restoredSize: null, restoredFiles: null, ...counts }),
      targetConfig: nextTargetConfig,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(restoreJobs.id, restoreJob.id),
        // #3607: the compare-and-set must admit the same set the guard above
        // admitted, or the recovery is a silent 0-row no-op. Still keyed on
        // the server-timeout stamp via the `sql` predicate — re-checked here
        // rather than trusted from the earlier read, so a concurrent genuine
        // result that landed in between still wins.
        recoveringServerTimeout
          ? sql`(${restoreJobs.status} IN ('pending','running') OR (${restoreJobs.status} = 'failed' AND ${restoreJobs.targetConfig}->'result'->>'timedOutBy' = 'server'))`
          : inArray(restoreJobs.status, ['pending', 'running'])
      )
    )
    .returning({ id: restoreJobs.id });

  // Cancellation can also commit between the initial read and this update.
  return updated.length > 0 || saveCancelledCounts();
}

export async function updateRestoreJobByCommandId(params: {
  commandId: string;
  deviceId: string;
  commandType: string;
  result: RestoreCommandResultLike;
}): Promise<boolean> {
  const [restoreJob] = await db
    .select({
      id: restoreJobs.id,
      status: restoreJobs.status,
      targetConfig: restoreJobs.targetConfig,
    })
    .from(restoreJobs)
    .where(
      and(
        eq(restoreJobs.commandId, params.commandId),
        eq(restoreJobs.deviceId, params.deviceId)
      )
    )
    .limit(1);

  if (!restoreJob) {
    return false;
  }

  return updateRestoreJobFromResult(restoreJob, params.commandType, params.result);
}
