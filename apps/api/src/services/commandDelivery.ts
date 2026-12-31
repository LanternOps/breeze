import { BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE } from './backupHelperProtocols';
import { BACKUP_WRITE_GATED_COMMAND_TYPES, MANIFEST_V4_HELPER_UPDATE_REQUIRED_MESSAGE } from './backupWriteHelperGate';
import { checkSeedDelivery } from './backupProgressiveSeedingFlag';
import { deliverBackupWriteCommand } from './backupStorageWriteDelivery';
import { materializeBackupStorageCredentials } from './backupCommandCredentials';
import { CommandTypes } from './commandTypes';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, hasDbAccessContext, withDbTransaction, withSystemDbAccessContextIsolated } from '../db';
import { backupSnapshots, devices, scriptExecutions } from '../db/schema';
import { PG_UUID_REGEX } from '../utils/uuid';
import { BROKERED_READ_COMMAND_TYPES, deliverBrokeredReadCommand } from './backupStorageSessions';
import { RECOVERY_INTEGRITY_COMMAND_TYPES, deliverRecoveryCommandIntegrity } from './backupRecoveryCommandIntegrity';
import { claimReleaseContext } from './claimReleaseContext';
import {
  expireRefusedClaimedCommandDelivery,
  releaseClaimedCommandDelivery,
  type ClaimReleaseContext,
} from './commandDispatch';
import {
  agentSupportsInstallScripts,
  agentUpdateRequiredInstallMessage,
  payloadNeedsInstallScriptSupport,
} from './softwareInstallAgentSupport';
import {
  CommandDeliveryDeferredError,
  CommandDeliveryRefusedError,
  isCommandDeliveryDeferral,
  isCommandDeliveryRefusal,
  type DeliveryRefreshContext,
  type ReportedBackupHelperProtocols,
} from './commandDeliveryRefusal';
import { getPresignedUrl, isS3Configured } from './s3Storage';
import { failClaimedSecretCommandsForUnsupportedAgent } from './scriptSecretDelivery';
import {
  decryptCommandsForDelivery,
  type DeliverableCommand,
} from './sensitiveCommandPayload';
import { captureException } from './sentry';
import { prepareDiagnosticDelivery } from './diagnosticAccess/delivery';
import { isStaleRestorePointPayload, refreshRestorePointForDelivery } from './restorePointRequest';

export {
  CommandDeliveryDeferredError,
  CommandDeliveryRefusedError,
  type DeliveryRefreshContext,
} from './commandDeliveryRefusal';

/**
 * Re-materialises payload fields that are only valid for a short window, or
 * must never be persisted, at the moment the command is actually handed to an
 * agent (#5128 §D / OD-8).
 *
 * A queued command may be claimed days after it was enqueued. Anything
 * time-limited in its payload — a presigned download URL, most obviously — is
 * stale by then, so payloads store STABLE references (an S3 key, a storage
 * destination reference) and the refresher turns that into the deliverable
 * value here. Returns the payload to deliver. Throwing an ordinary error
 * releases the row back to `pending` rather than delivering a stale payload;
 * throwing `CommandDeliveryRefusedError` expires the row instead (it can never
 * be delivered as queued, so re-claiming it on every heartbeat is pointless).
 * Throwing `CommandDeliveryDeferredError` releases the row like an ordinary
 * error, but records why and is not reported as a fault: the command will be
 * deliverable shortly (a snapshot file index that is still being prepared).
 *
 * `ctx` identifies the command being prepared — id, device, type and the claim
 * timestamp of this delivery attempt — so a refresher can bind what it mints
 * to exactly this command and device.
 */
export type DeliveryRefresher = (
  payload: Record<string, unknown>,
  ctx: DeliveryRefreshContext,
) => Promise<Record<string, unknown>>;

/**
 * Per-command-type refreshers, keyed by `device_commands.type`.
 *
 * Deliberately populated HERE rather than by side effect from the owning
 * feature module: a refresher that is only registered when some other module
 * happens to be imported would silently deliver stale payloads in any process
 * that did not import it, which is precisely the class of bug this seam exists
 * to close. Feature modules that need a refresher after boot may still assign
 * into this record (W3's patch work does).
 */
export const deliveryRefreshers: Record<string, DeliveryRefresher> = {};

/**
 * Register a refresher for a command type. Refuses to overwrite an existing
 * one: two modules silently competing for `software_install` would mean the
 * import order decides which payload an agent receives, and nothing would
 * report it.
 */
export function registerDeliveryRefresher(type: string, refresher: DeliveryRefresher): void {
  if (deliveryRefreshers[type]) {
    throw new Error(`A delivery refresher is already registered for "${type}"`);
  }
  deliveryRefreshers[type] = refresher;
}

/** Test-only: drop every registered refresher so a suite can install its own. */
export function __resetDeliveryRefreshersForTests(): void {
  for (const key of Object.keys(deliveryRefreshers)) delete deliveryRefreshers[key];
}

// Administrator-approved diagnostic reads: the signed per-command
// authorization is minted here, at delivery, after the grant is re-checked; it
// is never stored in the queued payload (services/diagnosticAccess/delivery.ts).
registerDeliveryRefresher('diag_file_list', (payload, ctx) => prepareDiagnosticDelivery('list', payload, ctx));
registerDeliveryRefresher('diag_file_read', (payload, ctx) => prepareDiagnosticDelivery('read', payload, ctx));

/**
 * #6958 claim-time agent gate (plan Review Focus 1). The enqueue gate in
 * softwareDeployment.ts already refused agents too old for install scripts or
 * a zip, but the reported agent version is not sticky: a device downgraded
 * between enqueue and delivery would ignore the script keys and install
 * without them. Re-checked here, inside the shipped software_install
 * refresher, so the heartbeat batch and the enqueue-time push both run it.
 *
 * - Device reports a version below the minimum: REFUSED. The row is expired
 *   and the reaper fails it (and its deployment result) with this reason.
 * - Device row not returned at all: unknown, never assumed old. An ordinary
 *   error, so the row is released and the refusal stays reversible (the
 *   scriptSecretDelivery.ts rule).
 * Plain installs need no read at all.
 */
async function assertAgentCanRunInstallScripts(
  payload: Record<string, unknown>,
  ctx: DeliveryRefreshContext,
): Promise<void> {
  if (!payloadNeedsInstallScriptSupport(payload)) return;
  const [device] = ctx.deviceId
    ? await db
      .select({ agentVersion: devices.agentVersion })
      .from(devices)
      .where(eq(devices.id, ctx.deviceId))
      .limit(1)
    : [];
  if (!device) {
    throw new Error(`install-script agent gate: device row not found for command ${ctx.commandId}`);
  }
  if (!agentSupportsInstallScripts(device.agentVersion)) {
    throw new CommandDeliveryRefusedError(agentUpdateRequiredInstallMessage());
  }
}

// Uploaded installers travel as an S3 key; the one-hour presigned URL is
// minted at delivery so an install claimed six hours later still downloads.
registerDeliveryRefresher('software_install', async (payload, ctx) => {
  await assertAgentCanRunInstallScripts(payload, ctx);
  const s3Key = typeof payload.s3Key === 'string' ? payload.s3Key : null;
  if (!s3Key || !isS3Configured()) return payload;
  return { ...payload, downloadUrl: await getPresignedUrl(s3Key, 3600) };
});

// Backup/restore/verify commands persist a storage destination REFERENCE; the
// destination itself is resolved here, into the outgoing frame only, so it is
// never written to `device_commands` (see services/backupCommandCredentials.ts).
//
// Restore-shaped READS go through ONE refresher that delivers a short-lived
// storage session instead of the destination; a read that cannot be brokered
// is refused or deferred, never sent the destination — except a local one,
// which is a path, not a credential (services/backupStorageSessions.ts). One
// refresher per type: the storage-session refresher composes the destination
// refresher, it does not compete with it.
for (const type of BROKERED_READ_COMMAND_TYPES) {
  registerDeliveryRefresher(type, deliverBrokeredReadCommand);
}
// Every restore-shaped read above also carries the snapshot's integrity
// expectation, written at delivery (services/backupRestoreIntegrity.ts). The
// bare-metal recovery commands read no storage destination from their payload
// (they run against a recovery token) and get only the expectation.
for (const type of RECOVERY_INTEGRITY_COMMAND_TYPES) {
  registerDeliveryRefresher(type, deliverRecoveryCommandIntegrity);
}
// Backup WRITES queued as commands (on-demand MSSQL / Hyper-V; backup_run is
// never queued by this server, but a row that exists anyway takes the same
// path): a backup to S3 storage is delivered only with a write-scoped storage
// session and otherwise refused; a local destination — a path, not a
// credential — is resolved as before (services/backupStorageWriteDelivery.ts).
for (const type of BACKUP_WRITE_GATED_COMMAND_TYPES) {
  registerDeliveryRefresher(type, deliverBackupWriteCommand);
}
// A local-vault sync names the destination its snapshot was written to by
// reference (#11858, services/vaultDeviceCommands.ts). Only a local
// destination is resolved; a reference to anything else is refused.
registerDeliveryRefresher(CommandTypes.VAULT_SYNC, materializeBackupStorageCredentials);

/**
 * The refresher to run for one claimed command: the type's registered
 * refresher, followed -- only when the payload carries an EXPIRED
 * `restorePoint` snapshot (#4609 W05) -- by the restore-point re-stamp step.
 * Type-agnostic and composed rather than registered, because a type may have
 * at most one registered refresher (software_install already does).
 *
 * Every payload without the key, and every fresh block (including transport
 * redelivery of the same command id), takes exactly the pre-W05 path.
 */
function refresherForClaimedPayload(type: string, payload: unknown): DeliveryRefresher | undefined {
  const base = deliveryRefreshers[type];
  if (!isStaleRestorePointPayload(payload, new Date())) return base;
  return async (p, ctx) => refreshRestorePointForDelivery(base ? await base(p, ctx) : p, ctx);
}

/**
 * The subset of a just-claimed `device_commands` row that batch delivery needs.
 * `executedAt` is the claim timestamp `claimPendingCommandsForDevice` wrote when
 * it flipped the row to `sent` — `releaseClaimedCommandDelivery` keys on it so a
 * release can never clobber a newer claim.
 */
export type ClaimedCommand = {
  id: string;
  type: string;
  /** Bound into the #3409 secret envelope's AAD, so delivery cannot omit it. */
  deviceId: string;
  payload: unknown;
  executedAt: Date | null;
};

type DeliveryProtocols = ReportedBackupHelperProtocols & { reportedBackupSeedProtocolVersion?: number | null };

/** Backup helper protocol fields a heartbeat may hand to delivery refreshers. */
const REPORTED_BACKUP_HELPER_PROTOCOL_FIELDS = [
  'reportedBackupReadProtocolVersion',
  'reportedBackupIntegrityProtocolVersion',
  'reportedBackupWriteProtocolVersion',
] as const satisfies ReadonlyArray<keyof ReportedBackupHelperProtocols>;

/**
 * Decrypt a batch of JUST-CLAIMED commands for delivery, releasing any that
 * fail decryption back to `pending` (issue #2414).
 *
 * `claimPendingCommandsForDevice` flips rows to `sent` before the payloads are
 * decrypted. `decryptCommandsForDelivery` then silently drops any command whose
 * sensitive payload can't be decrypted (rotated/corrupted APP_ENCRYPTION_KEY,
 * AAD mismatch) — without a release, such a command strands as `sent` with zero
 * delivery attempts until the stale reaper misattributes it to an agent
 * timeout. This helper diffs input vs output by id and releases every dropped
 * command so the failure stays recoverable (and, once the command ages out
 * while `pending`, the reaper reports "agent never received the command"
 * rather than "no response from agent"). The decrypt failure itself is
 * reported to Sentry by `decryptCommandForDelivery`; this only adds a capture
 * when the RELEASE fails, since that re-strands the command.
 *
 * Successfully decrypted siblings in the same batch are always returned — one
 * bad payload never sinks the batch (and a release failure never throws out of
 * the delivery path).
 *
 * #3409 PR4c-2 — the secret-delivery claim gate runs FIRST, before anything is
 * decrypted: a `script` command carrying a sealed `secretEnvEnvelope` must
 * never be opened for an agent that cannot export the env var, because that
 * agent would run the script with the credential silently unset. The gate
 * withholds such a command from the batch — driving it TERMINAL (`failed`,
 * payload erased) when the device row actually reports an unsupported
 * version, or leaving it `sent` for the stale reaper when the device row
 * could not be read at all (that refusal has to stay reversible; see
 * scriptSecretDelivery.ts). Either way, and unlike the #2414 decrypt-failure
 * path below, a withheld command is deliberately NOT released back to
 * `pending` — an incapable agent would immediately re-claim it. Withheld ids
 * therefore never reach the release loop, which only ever sees the gate's
 * survivors.
 *
 * The gate throws only on a caller contract violation (a single agent's
 * reported capability handed to a multi-device batch); that must surface, not
 * be swallowed into a delivery.
 *
 * The gate needs the DB (a capability read plus terminal writes), so this
 * function must be called inside a DB access context — the heartbeat's
 * ambient org context on the heartbeat paths, an explicit system context on
 * the self-managed-context REST poll (routes/agents/commands.ts).
 *
 * `opts.reportedScriptSecretEnvVersion` lets a caller that just received the
 * agent's own capability report (the heartbeat) hand it to the gate as
 * authoritative, avoiding both the extra select and the race against the
 * heartbeat's own non-sticky device write. The backup helper protocol
 * fields are passed to every delivery refresher the same way.
 */
export async function prepareClaimedCommandsForDelivery(
  claimed: ClaimedCommand[],
  opts?: { reportedScriptSecretEnvVersion?: number } & DeliveryProtocols,
): Promise<DeliverableCommand[]> {
  const helperProtocols: DeliveryProtocols = {};
  for (const field of REPORTED_BACKUP_HELPER_PROTOCOL_FIELDS) {
    const value = opts?.[field];
    if (typeof value === 'number') helperProtocols[field] = value;
  }
  // The checkpoint capability also carries an explicit null (the beat's probe
  // got no answer), which defers a checkpoint command instead of falling back
  // to the stored column (services/hypervCheckpointDelivery.ts).
  const checkpoint = opts?.reportedBackupHypervCheckpointProtocolVersion;
  if (typeof checkpoint === 'number' || checkpoint === null) {
    helperProtocols.reportedBackupHypervCheckpointProtocolVersion = checkpoint;
  }
  if (opts?.reportedBackupManifestProtocolVersion !== undefined) {
    helperProtocols.reportedBackupManifestProtocolVersion = opts.reportedBackupManifestProtocolVersion;
  }
  if (opts?.reportedBackupSeedProtocolVersion !== undefined) {
    helperProtocols.reportedBackupSeedProtocolVersion = opts.reportedBackupSeedProtocolVersion;
  }
  const refreshed = await refreshClaimedCommandPayloads(claimed, helperProtocols);

  const deliverable = await failClaimedSecretCommandsForUnsupportedAgent(refreshed, {
    ...(typeof opts?.reportedScriptSecretEnvVersion === 'number'
      ? { reportedVersion: opts.reportedScriptSecretEnvVersion }
      : {}),
  });

  const delivered = decryptCommandsForDelivery(
    deliverable.map((cmd) => ({
      id: cmd.id,
      type: cmd.type,
      deviceId: cmd.deviceId,
      payload: cmd.payload,
    })),
  );
  const deliveredIds = new Set(delivered.map((cmd) => cmd.id));
  for (const cmd of deliverable) {
    if (deliveredIds.has(cmd.id)) continue;
    try {
      if (!cmd.executedAt) {
        // Claimed rows always carry the claim timestamp; without it the
        // conditional release cannot run safely. Surface loudly instead of
        // silently stranding the command as `sent`.
        throw new Error('claimed command row has no executedAt — cannot release');
      }
      await releaseClaimedCommandDelivery(cmd.id, cmd.executedAt, 'same_transaction');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        '[commandDelivery] failed to release undeliverable claimed command back to pending; it will strand as sent until the stale reaper times it out',
        { commandId: cmd.id, type: cmd.type, error: message },
      );
      captureException(
        new Error(
          `[commandDelivery] release of undeliverable claimed command failed (commandId=${cmd.id}, type=${cmd.type}): ${message}`,
        ),
      );
    }
  }

  await markDeliveredScriptExecutionsStarted(deliverable.filter((cmd) => deliveredIds.has(cmd.id)));
  return delivered;
}

/**
 * #7279 — the HTTP claim's half of the `running` write the WebSocket push
 * makes (scriptDispatch.ts): an execution whose `script` command is in this
 * delivery batch is marked `running`, started at the claim timestamp (the same
 * value the push uses). Before this, a command handed out in a heartbeat or
 * poll response — every queued run, whatever the agent's transport — never got
 * a `started_at`, so the fix-outcome watcher dated "cleared before the fix
 * started" from dispatch time instead.
 *
 * Only commands that survived the gate, the refreshers and decryption reach
 * here, so a row released back to `pending` is never marked running (the
 * reaper would otherwise time it out on the execution clock while the
 * delivery clock still owns it).
 *
 * The CAS is `status IN ('pending','queued')`: it never resurrects a row an
 * agent result, a cancel or a reaper already drove terminal (READ COMMITTED
 * re-checks it after waiting on that writer's row lock), and a second delivery
 * of the same execution keeps the first start time. Bookkeeping, not delivery:
 * each write runs in its own savepoint when a transaction is open, and a
 * failure is reported, never thrown — the agent's result closes the row either
 * way (handleScriptResult's CAS accepts `pending` too).
 */
async function markDeliveredScriptExecutionsStarted(commands: ClaimedCommand[]): Promise<void> {
  for (const cmd of commands) {
    if (cmd.type !== 'script' || !cmd.executedAt) continue;
    const payload = cmd.payload && typeof cmd.payload === 'object' && !Array.isArray(cmd.payload)
      ? (cmd.payload as Record<string, unknown>)
      : null;
    const executionId = typeof payload?.executionId === 'string' ? payload.executionId : null;
    // A legacy non-uuid id would raise 22P02; handleScriptResult reports those.
    if (!executionId || !PG_UUID_REGEX.test(executionId)) continue;
    const startedAt = cmd.executedAt;
    const write = () => db
      .update(scriptExecutions)
      .set({ status: 'running', startedAt })
      .where(and(
        eq(scriptExecutions.id, executionId),
        eq(scriptExecutions.deviceId, cmd.deviceId),
        inArray(scriptExecutions.status, ['pending', 'queued']),
      ));
    try {
      await (hasDbAccessContext() ? withDbTransaction(write) : write());
    } catch (err) {
      console.error('[commandDelivery] failed to mark a delivered script execution running', {
        commandId: cmd.id,
        executionId,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err, undefined, { component: 'commandDelivery.scriptStart', commandId: cmd.id, executionId });
    }
  }
}

/**
 * Expire a claimed row whose refresher REFUSED it. Best-effort like the
 * release paths: a failure is reported, never thrown into the delivery path
 * (the row then sits `sent` until the reaper's execution clock times it out).
 */
async function expireRefusedClaim(
  commandId: string,
  type: string,
  claimedAt: Date | null,
  context: ClaimReleaseContext,
  reason: string,
): Promise<void> {
  try {
    if (!claimedAt) {
      throw new Error('claimed command row has no executedAt — cannot expire');
    }
    await expireRefusedClaimedCommandDelivery(commandId, claimedAt, context, reason);
  } catch (expireErr) {
    const expireMessage = expireErr instanceof Error ? expireErr.message : String(expireErr);
    console.error(
      '[commandDelivery] failed to expire a command whose delivery was refused; it will strand as sent until the stale reaper times it out',
      { commandId, type, error: expireMessage },
    );
    captureException(
      new Error(
        `[commandDelivery] expiry after delivery refusal failed (commandId=${commandId}, type=${type}): ${expireMessage}`,
      ),
    );
  }
}

/**
 * Release a claimed row whose refresher DEFERRED it, recording why. Best-effort
 * like the other release paths: a failure is reported, never thrown.
 */
/**
 * Recorded on a command whose delivery refresher failed for an ordinary
 * reason (a lookup or storage error), so the stale reaper can say why it was
 * never delivered. Operator-facing: the raw error stays in the log.
 */
export const DELIVERY_PREPARATION_FAILED_MESSAGE =
  'Breeze could not prepare this command for delivery and will try again when the device next checks in.';

async function releaseDeferredClaim(
  commandId: string,
  type: string,
  claimedAt: Date | null,
  context: ClaimReleaseContext,
  reason: string,
): Promise<void> {
  console.warn('[commandDelivery] delivery deferred; releasing the row for a later attempt', {
    commandId,
    type,
    reason,
  });
  try {
    if (!claimedAt) {
      throw new Error('claimed command row has no executedAt — cannot release');
    }
    await releaseClaimedCommandDelivery(commandId, claimedAt, context, reason);
  } catch (releaseErr) {
    const releaseMessage = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
    console.error(
      '[commandDelivery] failed to release a command whose delivery was deferred; it will strand as sent until the stale reaper times it out',
      { commandId, type, error: releaseMessage },
    );
    captureException(
      new Error(
        `[commandDelivery] release after delivery deferral failed (commandId=${commandId}, type=${type}): ${releaseMessage}`,
      ),
    );
  }
}

/**
 * Run one command's refresher. When the caller already holds a transaction
 * (the heartbeat's organization-scoped transaction, the REST poll and drain
 * system contexts, a request context on the enqueue-time push) the refresher
 * runs in its own savepoint: a statement error or timeout while preparing one
 * command rolls back to that savepoint and fails that command only, instead
 * of aborting the caller's transaction — and with it the sibling commands, the
 * release/expiry writes below and the rest of the heartbeat. The refresher's
 * error propagates unchanged, so a refusal is still recognised as one.
 */
async function runRefresher(
  refresher: DeliveryRefresher,
  payload: Record<string, unknown>,
  ctx: DeliveryRefreshContext & DeliveryProtocols,
): Promise<Record<string, unknown>> {
  // Vault sync can also be queued by an AI tool, or survive a helper downgrade.
  // Check the claimed device's own snapshot before materializing its destination.
  if (ctx.type === CommandTypes.VAULT_SYNC && typeof payload.snapshotId === 'string') {
    const [segmented] = await withSystemDbAccessContextIsolated(async () => db
      .select({ version: devices.backupManifestProtocolVersion })
      .from(devices)
      .where(and(
        eq(devices.id, ctx.deviceId),
        sql`exists (
          select 1 from ${backupSnapshots}
          where ${backupSnapshots.deviceId} = ${devices.id}
            and ${backupSnapshots.orgId} = ${devices.orgId}
            and ${backupSnapshots.snapshotId} = ${payload.snapshotId}
            and ${backupSnapshots.metadata}->'manifestFormatVersion' = '4'::jsonb
        )`,
      )).limit(1));
    if (segmented) {
      const reported = ctx.reportedBackupManifestProtocolVersion;
      const version = reported === undefined ? segmented.version : reported;
      if (version === null) throw new CommandDeliveryDeferredError(BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE);
      if (version !== 1) throw new CommandDeliveryRefusedError(MANIFEST_V4_HELPER_UPDATE_REQUIRED_MESSAGE);
    }
  }
  if (ctx.type === 'backup_run' && payload.seed != null) {
    // Keep a cancellation outside the refresher savepoint. Throwing a
    // refusal from inside it would roll the job and series updates back.
    if (typeof payload.jobId !== 'string') throw new CommandDeliveryRefusedError('seed_job_unavailable');
    const auto = (payload.seed as {autoSlice?: unknown}).autoSlice === true;
    const refusal = auto && typeof payload.baseSnapshotId === 'string'
      ? await checkSeedDelivery(payload.jobId, ctx.deviceId, ctx.reportedBackupSeedProtocolVersion, payload.baseSnapshotId)
      : await checkSeedDelivery(payload.jobId, ctx.deviceId, ctx.reportedBackupSeedProtocolVersion);
    if (refusal === 'ordinary') {
      payload = {...payload};
      delete payload.seed;
    } else if (refusal) throw new CommandDeliveryRefusedError(refusal);
  }
  if (!hasDbAccessContext()) return refresher(payload, ctx);
  return withDbTransaction(() => refresher(payload, ctx));
}

/**
 * Runs each claimed row's registered refresher (#5128 §D). A row whose
 * refresher throws is RELEASED back to `pending` and dropped from the batch:
 * delivering a payload we know to be stale (an expired installer URL, say) is
 * worse than waiting for the next heartbeat, and the release keeps the row
 * recoverable instead of stranding it as `sent`. A row whose refresher REFUSES
 * it (CommandDeliveryRefusedError) is dropped and EXPIRED instead: it can
 * never be delivered as queued, and the reaper's delivery clock then fails it
 * with the refusal reason and propagates that to its owning records.
 */
async function refreshClaimedCommandPayloads(
  claimed: ClaimedCommand[],
  extraCtx: DeliveryProtocols = {},
): Promise<ClaimedCommand[]> {
  const out: ClaimedCommand[] = [];
  for (const cmd of claimed) {
    const refresher = refresherForClaimedPayload(cmd.type, cmd.payload);
    if (!refresher) {
      out.push(cmd);
      continue;
    }
    try {
      const payload =
        cmd.payload && typeof cmd.payload === 'object' && !Array.isArray(cmd.payload)
          ? (cmd.payload as Record<string, unknown>)
          : {};
      out.push({
        ...cmd,
        payload: await runRefresher(refresher, payload, {
          commandId: cmd.id,
          deviceId: cmd.deviceId,
          type: cmd.type,
          claimedAt: cmd.executedAt,
          ...extraCtx,
        }),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isCommandDeliveryRefusal(err)) {
        console.warn('[commandDelivery] delivery refused; expiring the row instead of re-claiming it', {
          commandId: cmd.id,
          type: cmd.type,
          reason: message,
        });
        await expireRefusedClaim(cmd.id, cmd.type, cmd.executedAt, 'same_transaction', message);
        continue;
      }
      if (isCommandDeliveryDeferral(err)) {
        await releaseDeferredClaim(cmd.id, cmd.type, cmd.executedAt, 'same_transaction', message);
        continue;
      }
      console.error(
        '[commandDelivery] delivery refresher failed; releasing the row for a later heartbeat rather than delivering a stale payload',
        { commandId: cmd.id, type: cmd.type, error: message },
      );
      try {
        if (!cmd.executedAt) {
          throw new Error('claimed command row has no executedAt — cannot release');
        }
        await releaseClaimedCommandDelivery(cmd.id, cmd.executedAt, 'same_transaction', DELIVERY_PREPARATION_FAILED_MESSAGE);
      } catch (releaseErr) {
        const releaseMessage = releaseErr instanceof Error ? releaseErr.message : String(releaseErr);
        console.error(
          '[commandDelivery] failed to release a command whose delivery refresher threw; it will strand as sent until the stale reaper times it out',
          { commandId: cmd.id, type: cmd.type, error: releaseMessage },
        );
        captureException(
          new Error(
            `[commandDelivery] release after refresher failure failed (commandId=${cmd.id}, type=${cmd.type}): ${releaseMessage}`,
          ),
        );
      }
    }
  }
  return out;
}

export type PushRefreshOutcome =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; refusal: string | null };

/**
 * Single-command variant for the direct pushes that hold a claim on ONE row
 * (`dispatchDeviceCommand`'s enqueue-time push and `executeCommand`'s WS
 * push). On a refusal the claim is expired here (so the caller's subsequent
 * release is a 0-row no-op) and the reason is returned; on any other failure
 * the caller releases the claim.
 */
export async function refreshClaimedPayloadForPush(
  type: string,
  payload: Record<string, unknown>,
  ctx: DeliveryRefreshContext,
): Promise<PushRefreshOutcome> {
  const refresher = refresherForClaimedPayload(type, payload);
  if (!refresher) return { ok: true, payload };
  // Inside a held transaction the claim joined it, so that transaction still holds the command.
  const releaseContext = claimReleaseContext();
  try {
    return { ok: true, payload: await runRefresher(refresher, payload, ctx) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isCommandDeliveryRefusal(err)) {
      console.warn('[commandDelivery] delivery refused on a direct push; expiring the row', {
        commandId: ctx.commandId,
        type,
        reason: message,
      });
      await expireRefusedClaim(ctx.commandId, type, ctx.claimedAt, releaseContext, message);
      return { ok: false, refusal: message };
    }
    if (isCommandDeliveryDeferral(err)) {
      // Released here with its reason, so the caller's own release is a 0-row
      // no-op; the next claim tries again.
      await releaseDeferredClaim(ctx.commandId, type, ctx.claimedAt, releaseContext, message);
      return { ok: false, refusal: null };
    }
    console.error('[commandDelivery] delivery refresher failed on a direct push', {
      commandId: ctx.commandId,
      type,
      error: message,
    });
    // Reported, not just logged: a refresher that starts failing (an S3 outage,
    // say) silently downgrades every direct push to a heartbeat wait, and
    // nothing else on this path surfaces that.
    captureException(err instanceof Error ? err : new Error(String(err)));
    // Released here with an operator-facing reason, so the caller's own
    // release is a 0-row no-op; the next claim tries again.
    if (ctx.claimedAt) {
      await releaseDeferredClaim(ctx.commandId, type, ctx.claimedAt, releaseContext, DELIVERY_PREPARATION_FAILED_MESSAGE);
    }
    return { ok: false, refusal: null };
  }
}

/**
 * Compatibility form of `refreshClaimedPayloadForPush` for the enqueue-time
 * push: returns the payload, or null when the refresher failed or refused
 * (the caller releases the claim; after a refusal that release is a no-op).
 */
export async function refreshPayloadForDelivery(
  type: string,
  payload: Record<string, unknown>,
  ctx?: DeliveryRefreshContext,
): Promise<Record<string, unknown> | null> {
  const outcome = await refreshClaimedPayloadForPush(
    type,
    payload,
    ctx ?? { commandId: '', deviceId: '', type, claimedAt: null },
  );
  return outcome.ok ? outcome.payload : null;
}

/**
 * The payload for a command's one re-send (#14621), prepared as for any delivery,
 * or null when that fails. Unlike the forms above it never touches the claim: a
 * row put back to `pending` here would go out with the next heartbeat as well.
 */
export async function preparePayloadForRedelivery(
  type: string,
  payload: Record<string, unknown>,
  ctx: DeliveryRefreshContext,
): Promise<Record<string, unknown> | null> {
  const refresher = refresherForClaimedPayload(type, payload);
  if (!refresher) return payload;
  try {
    return await runRefresher(refresher, payload, ctx);
  } catch (err) {
    console.warn('[commandDelivery] a command could not be prepared for its re-send; it ends at its deadline', {
      commandId: ctx.commandId, type, error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
