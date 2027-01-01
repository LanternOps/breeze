import { and, asc, eq, inArray, type SQL } from 'drizzle-orm';
import { db, getCurrentDbAccessContext, runAfterDbContextExit, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { deploymentResults, deviceCommands, deviceFilesystemCleanupRuns, securityScans, securityThreats } from '../db/schema';
import { failSensitiveDataScanWithoutResult } from './sensitiveDataScanClose';
import { threatDetailsWithActionFailure } from './threatActions';
import { terminalPayloadErasureSet } from './sensitiveCommandPayload';
import { applyAutomationActionTerminal } from './automationActionResults';
import { CommandTypes } from './commandTypes';
import { deploymentIdOfInstall, lockInstallRowsOfCommands } from './softwareInstallRowLock';
import {
  cancelledAfterSending, closedAfterSending, isPolicyWindowInstall, policyWindowRowOf, rowOfCommandCondition, wasSentOnce,
} from './softwareDeploymentWaiting';
import { captureException } from './sentry';
import { PG_UUID_REGEX } from '../utils/uuid';
// Type-only: this module stays a leaf at runtime (see the header comment).
import type { ClaimCancelReason } from './commandClaimEligibility';
import { batchIdFromPayload, finalizeScriptExecutionTerminal } from './scriptExecutionTerminal';

/**
 * Terminalise the higher-level records owned by a device command that was
 * CANCELLED (#5128 §G) — by a user, by a cancel-on-event sweep (org move,
 * decommission), or by claim-time eligibility. Sibling of
 * `propagateTimedOutDeviceCommand`: the command row itself is already terminal
 * by the time this runs; this only stops the owning record from waiting forever
 * on a delivery that will never happen.
 *
 * W3 added the `patch_job_results` branch. Anything without a branch is a no-op
 * by design — a generic command has no higher-level record (#5128 §F).
 *
 * Deliberately a LEAF module: `services/commandClaimEligibility.ts` has to call
 * this from inside the heartbeat claim transaction, and it is itself reachable
 * from `commandQueue` → `dispatchDeviceCommand` → `commandDispatch`. Leaving
 * these functions in `jobs/staleCommandReaper.ts` (which imports
 * `services/commandQueue`) would close that loop into an import cycle, so they
 * live here and the reaper re-exports them for its existing importers.
 */

/**
 * Anything that can run the propagation UPDATEs: the ambient `db`, or a caller's
 * open transaction handle.
 */
type DbExecutor = Pick<typeof db, 'update' | 'select' | 'insert' | 'transaction' | 'execute'>;

export type DeviceCommandCancelSubject = {
  id: string;
  type: string;
  payload: Record<string, unknown> | null;
  /** Reason for the owning `patch_job_results` rows; default `cancelled` (#12493). */
  patchCancelReason?: ClaimCancelReason;
  /**
   * The claim-time re-check's reason, for a cancel that is audited (the type
   * registered for it, or `authorization_revoked`): named in the message the deployment result and the automation
   * action show (see {@link cancelledMessage}).
   */
  claimCancelReason?: ClaimCancelReason;
  /** The sentence the claim wrote on the command, for an owning record that shows it (a threat). */
  sentence?: string;
  /** An install of a `policy_window` deployment that was sent once and given back: its row must not say that the device never received it. */
  sentOnce?: boolean;
};

const CANCELLED_BEFORE_DELIVERY = 'Cancelled before the device received it';

/** Plain words for the claim-time reasons a requester or approver re-check gives. */
const CLAIM_CANCEL_REASON_TEXT: Partial<Record<ClaimCancelReason, string>> = {
  scope_changed: 'the person it runs as no longer holds devices:execute for this device, its organization or its site',
  requester_inactive: 'the person it runs as is no longer an active member of this tenant',
  approver_not_authorized: 'no active approver of this fix holds devices:execute for this device, its organization or its site',
  authorization_revoked: 'the person who requested it no longer has the permission it needs for this device, its organization or its site',
};

/**
 * The text a cancelled command leaves on what it owned. A claim-time re-check
 * of the requester names its reason, so the operator reading the run or the
 * deployment sees why; every other cancel keeps the generic text (its reason
 * is on the command's own result). `sentOnce`: see {@link DeviceCommandCancelSubject}.
 */
export function cancelledMessage(claimCancelReason?: ClaimCancelReason, sentOnce = false): string {
  const text = claimCancelReason ? CLAIM_CANCEL_REASON_TEXT[claimCancelReason] : undefined;
  const why = text ? `${text} (${claimCancelReason})` : undefined;
  if (sentOnce) return cancelledAfterSending(why);
  return why ? `${CANCELLED_BEFORE_DELIVERY}: ${why}` : CANCELLED_BEFORE_DELIVERY;
}

/**
 * One order for everyone who closes installs of several patch jobs: each close
 * locks its job's row until the transaction ends, so two devices with the same
 * jobs queued in different order would wait for each other.
 */
function byPatchJob(a: DeviceCommandCancelSubject, b: DeviceCommandCancelSubject): number {
  const job = ({ payload }: DeviceCommandCancelSubject) => (typeof payload?.patchJobId === 'string' ? payload.patchJobId : '');
  return job(a) < job(b) ? -1 : job(a) > job(b) ? 1 : 0;
}

/**
 * Bulk sibling of `propagateCancelledDeviceCommand` for the cancel-on-event
 * paths (org move, decommission), which cancel every pending row for a device
 * in one UPDATE. Takes the caller's transaction so the owning records are
 * terminalised atomically with the cancel itself.
 */
export async function propagateCancelledDeviceCommands(
  rows: readonly DeviceCommandCancelSubject[],
  completedAt: Date,
  executor: DbExecutor = db,
): Promise<void> {
  for (const row of [...rows].sort(byPatchJob)) {
    await propagateCancelledDeviceCommand({
      commandId: row.id,
      type: row.type,
      payload: row.payload,
      completedAt,
      executor,
      ...(row.patchCancelReason ? { patchCancelReason: row.patchCancelReason } : {}),
      ...(row.claimCancelReason ? { claimCancelReason: row.claimCancelReason } : {}),
      ...(row.sentence ? { sentence: row.sentence } : {}),
      ...(row.sentOnce ? { sentOnce: true } : {}),
    });
  }
}

/**
 * The ONE way a bulk path (tenant offboarding, abuse suspension, device
 * uninstall drain, ...) flips device commands to `cancelled` (#9719): performs
 * the UPDATE, then runs the per-command-type hook for every row it actually
 * flipped. A bare `UPDATE ... SET status='cancelled'` strands the owning
 * script execution / patch job / deployment result / incident action `pending`
 * forever, because the reaper never revisits a terminal command.
 *
 * `where` must already scope to the rows to cancel, including a non-terminal
 * status guard. The rows are read first (FOR UPDATE) and the UPDATE is bounded
 * to that read set, so a row that appears in between is left for the next
 * sweep rather than flipped without its payload; only rows the UPDATE returns
 * get hooks (a row that lost a race to a concurrent claim is not ours).
 *
 * A `software_install` that is queued while this runs, and whose result row
 * another transaction holds, is left as it is, logged and not returned. A caller
 * that must end every command and does not sweep again calls this a second time
 * after its commit: the install is read first then, and its row waited for.
 *
 * An install of a `policy_window` deployment that was sent once and given back is
 * closed as a server timeout, so that a late answer still counts. It is returned
 * like the others, and its result row reads as cancelled.
 *
 * Failure semantics (`isolateFailures`):
 *  - `false` (default inside a caller transaction): a hook failure propagates
 *    and rolls the cancel back, atomic with the caller (single user cancel,
 *    device restore).
 *  - `true` (security-critical or bulk callers, and the default on a bare pool
 *    with no executor and no DB access context): each hook runs in its own
 *    savepoint / transaction, so a failing hook is rolled back alone, logged
 *    with its command id and sent to Sentry, and neither the remaining hooks
 *    nor the caller's other writes (e.g. an abuse suspension's user disable and
 *    session revocation) are affected. The owner of a failed hook stays
 *    unterminalised; that is surfaced via the log + Sentry, not swallowed.
 */
export async function cancelDeviceCommands(params: {
  where: SQL;
  result: Record<string, unknown>;
  completedAt?: Date;
  executor?: DbExecutor;
  isolateFailures?: boolean;
  /**
   * The reason recorded on an owning `patch_job_results` row (#8909, e.g.
   * `ring_deleted`). Omitted → the generic `cancelled`.
   */
  patchCancelReason?: string;
  /** Override the per-command hook (tests). */
  propagate?: typeof propagateCancelledDeviceCommand;
}): Promise<DeviceCommandCancelSubject[]> {
  const executor: DbExecutor = params.executor ?? db;
  const completedAt = params.completedAt ?? new Date();
  const propagate = params.propagate ?? propagateCancelledDeviceCommand;
  // `db` is an ALS proxy: with a DB access context active it IS the request /
  // system transaction, so "bare pool" means no executor AND no context.
  const isolateFailures =
    params.isolateFailures ??
    (params.executor === undefined && getCurrentDbAccessContext() === undefined);

  // The result rows of the installs before any command (softwareInstallRowLock.ts):
  // read them without a lock, then lock all their rows in one statement.
  const installs = await executor
    .select({ id: deviceCommands.id })
    .from(deviceCommands)
    .where(and(params.where, eq(deviceCommands.type, CommandTypes.SOFTWARE_INSTALL)));
  const rowLocks = await lockInstallRowsOfCommands(executor, installs.map(({ id }) => id));

  // Read type + payload BEFORE the UPDATE: `terminalPayloadErasureSet()` nulls
  // the payload, `returning()` reflects post-update values, and the hooks key on
  // `payload.executionId` / `batchId` / `runId`.
  const before = await executor
    .select({ id: deviceCommands.id, type: deviceCommands.type, payload: deviceCommands.payload, result: deviceCommands.result })
    .from(deviceCommands)
    .where(params.where)
    // Several commands by id, like every other path that takes more than one.
    .orderBy(asc(deviceCommands.id))
    .for('update');
  // An install queued since the first read: its command is held now, so its row
  // is taken without waiting. A busy one keeps its command.
  const unlocked = before.filter((row) => deploymentIdOfInstall(row) !== null && rowLocks.get(row.id)?.kind !== 'locked');
  const lateLocks = await lockInstallRowsOfCommands(executor, unlocked.map(({ id }) => id), { skipLocked: true });
  const busyIds = [...lateLocks].filter(([, lock]) => lock.kind === 'busy').map(([id]) => id);
  if (busyIds.length > 0) {
    console.warn('[commandCancelPropagation] cancelDeviceCommands: installs left open, their result rows are busy', { commandIds: busyIds });
  }
  const beforeById = new Map(before.filter(({ id }) => !busyIds.includes(id)).map((row) => [row.id, row]));
  if (beforeById.size === 0) return [];

  const flip = (ids: string[], end: { status: 'cancelled' | 'failed'; result: Record<string, unknown> }) => executor
    .update(deviceCommands)
    .set({ ...end, completedAt, ...terminalPayloadErasureSet() })
    .where(and(params.where, inArray(deviceCommands.id, ids))!)
    .returning({ id: deviceCommands.id, type: deviceCommands.type });
  const sentOnce = [...beforeById.values()]
    .filter((row) => wasSentOnce(row.result) && policyWindowRowOf(lateLocks.get(row.id) ?? rowLocks.get(row.id)) !== null)
    .map(({ id }) => id);
  const others = [...beforeById.keys()].filter((id) => !sentOnce.includes(id));
  const flipped = [
    ...(others.length > 0 ? await flip(others, { status: 'cancelled', result: params.result }) : []),
    ...(sentOnce.length > 0 ? await flip(sentOnce, closedAfterSending(params.result)) : []),
  ];

  const subjects: DeviceCommandCancelSubject[] = flipped.map((row) => {
    const payload = beforeById.get(row.id)?.payload;
    return {
      id: row.id,
      type: row.type,
      payload:
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as Record<string, unknown>)
          : null,
    };
  });

  for (const subject of subjects) {
    const run = (hookExecutor: DbExecutor) =>
      propagate({
        commandId: subject.id,
        type: subject.type,
        payload: subject.payload,
        completedAt,
        executor: hookExecutor,
        ...(params.patchCancelReason ? { patchCancelReason: params.patchCancelReason } : {}),
        ...(sentOnce.includes(subject.id) ? { sentOnce: true } : {}),
      });
    if (!isolateFailures) {
      await run(executor);
      continue;
    }
    try {
      // Own savepoint (nested) / transaction (pool): a failed statement inside
      // the hook aborts only that unit, never the caller's transaction.
      await executor.transaction(async (hookTx) => run(hookTx as unknown as DbExecutor));
    } catch (err) {
      console.error('[commandCancelPropagation] cancelDeviceCommands: hook failed for a cancelled command', {
        commandId: subject.id,
        type: subject.type,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, {
        source: 'cancelDeviceCommands',
        commandType: subject.type,
        commandId: subject.id,
      });
    }
  }
  return subjects;
}

/**
 * A claim delivers a command without a part of it (`CommandRevalidationNarrowed`
 * in commandClaimEligibility.ts): record that part on the rows that waited for
 * it, in the claim's transaction. Only `install_patches` has such rows. Imported
 * on use for the reason given at its cancel branch below, and not caught either.
 */
export async function propagateNarrowedDeviceCommand(params: {
  type: string;
  deviceId: string;
  payload: Readonly<Record<string, unknown>>;
  completedAt: Date;
  executor: DbExecutor;
}): Promise<void> {
  if (params.type !== 'install_patches') return;
  const { recordPatchesLeftOutByDecision } = await import('./patchJobFinalizer');
  await recordPatchesLeftOutByDecision(params);
}

export async function propagateCancelledDeviceCommand(params: {
  commandId: string;
  type: string;
  payload: Record<string, unknown> | null;
  completedAt: Date;
  cancelledBy?: string | null;
  /**
   * #5128: the cancel-on-event callers run inside their own transaction (the
   * org flip / the decommission write) and must terminalise the owning records
   * in that SAME transaction, or a rollback would leave a cancelled command
   * with a `script_executions` / `deployment_results` row still `pending`.
   */
  executor?: DbExecutor;
  /** Reason for the owning `patch_job_results` row; default `cancelled` (#8909). */
  patchCancelReason?: string;
  /** A claim-time re-check's reason, named in the message (see {@link cancelledMessage}). */
  claimCancelReason?: ClaimCancelReason;
  /** The sentence the claim wrote on the command (see {@link DeviceCommandCancelSubject}). */
  sentence?: string;
  /** See {@link DeviceCommandCancelSubject}. */
  sentOnce?: boolean;
}): Promise<void> {
  const { commandId, type, payload, completedAt } = params;
  const executor: DbExecutor = params.executor ?? db;
  const errorMessage = cancelledMessage(params.claimCancelReason, params.sentOnce);

  if (type === 'script') {
    const executionId =
      payload && typeof payload.executionId === 'string' && payload.executionId.trim().length > 0
        ? payload.executionId
        : null;
    if (executionId) {
      // Goes through the shared terminaliser, so the owning
      // `script_execution_batches` counters advance too. Terminalising the
      // execution without them left the batch non-terminal forever: the
      // execution reaper's selector never revisits a terminal row, so
      // `devicesCompleted + devicesFailed` could never reach `devicesTargeted`.
      await finalizeScriptExecutionTerminal({
        executionId,
        batchId: batchIdFromPayload(payload),
        outcome: 'cancelled',
        errorMessage,
        completedAt,
        executor,
      });
    }
  }

  // #5128 W3 — patch installs. A cancelled install must release the device from
  // the job's counters, or `devices_pending` / `devices_queued` never reach zero
  // and the job stays `running` forever.
  //
  // The import is DYNAMIC on purpose: `commandClaimEligibility` calls this module
  // from inside the heartbeat claim transaction, and `patchJobFinalizer`
  // registers its claim-time hold WITH `commandClaimEligibility` — a static edge
  // here would close that into an import cycle whose `typeHolds` const is still
  // in its temporal dead zone when the hold registers.
  if (type === 'install_patches') {
    const { finalizePatchDeviceForCommand } = await import('./patchJobFinalizer');
    // NOT wrapped in a try/catch, exactly like the `script` branch above.
    // `executor` is frequently the CALLER'S OPEN TRANSACTION (the heartbeat
    // claim, the org-move and decommission sweeps): swallowing a failure here
    // would let that transaction commit a cancelled command alongside a
    // half-written patch result and unmoved counters, stranding the job
    // `running` forever with one Sentry event as the only trace. Letting it
    // propagate rolls the whole cancel back so it can be retried.
    await finalizePatchDeviceForCommand({
      commandId,
      payload,
      terminal: { kind: 'cancelled', reason: params.patchCancelReason ?? 'cancelled' },
      completedAt,
      executor,
    });
  }

  // Disk Cleanup v2 (spec §13 #13). A cancelled native cleanup command leaves
  // its `device_filesystem_cleanup_runs` row `running` — on a device that has
  // just moved org or been decommissioned, nothing will ever revisit it: the
  // poll route that applies the lazy deadline is no longer reachable from the
  // tech who started the run, and the reaper terminalises COMMANDS, not this
  // row.
  //
  // In the caller's transaction (the org flip, the decommission write) for the
  // same reason every branch above is: a rollback must not leave a cancelled
  // command beside a run row that still claims to be executing.
  //
  // CAS on `running` so a real result that landed first keeps its outcome.
  if (type === 'system_cleanup_run') {
    const runId =
      payload && typeof payload.runId === 'string' && payload.runId.trim().length > 0
        ? payload.runId
        : null;
    if (runId) {
      await executor
        .update(deviceFilesystemCleanupRuns)
        .set({ status: 'failed', error: errorMessage, updatedAt: completedAt })
        .where(
          and(
            eq(deviceFilesystemCleanupRuns.id, runId),
            eq(deviceFilesystemCleanupRuns.status, 'running'),
          ),
        );
    }
  }

  // Disk Cleanup v2 W03 (spec §13 #13). A cleanup `file_delete` carries the id
  // of the run that dispatched it (routes/devices/filesystem.ts). Cancelling
  // the command without terminalising that run leaves it `running` until the
  // 24-hour retention sweep, which is the same "waiting forever on a delivery
  // that will never happen" this module exists to prevent.
  //
  // DYNAMIC import for the same reason as the patch branch above: keeping this
  // module a leaf. An ordinary File Manager delete carries no `cleanupRunId`
  // and falls through untouched.
  if (type === 'file_delete') {
    const cleanupRunId =
      payload && typeof payload.cleanupRunId === 'string' && payload.cleanupRunId.length > 0
        ? payload.cleanupRunId
        : null;
    if (cleanupRunId) {
      const { cancelCleanupRunForCommand } = await import('./filesystemCleanupRuns');
      // Not try/caught, exactly like the two branches above: `executor` is
      // frequently the caller's open transaction (the org-move flip), and
      // swallowing a failure here would commit a cancelled command alongside a
      // run still claiming to be `running`.
      await cancelCleanupRunForCommand({
        cleanupRunId,
        reason: errorMessage,
        completedAt,
        executor,
      });
    }
  }

  // #9662 — a cancelled execute_containment leaves its incident action
  // `in_progress` forever otherwise. DYNAMIC import, like the branches above,
  // to keep this module a leaf. Not try/caught, for the same reason: a
  // failure rolls the caller's cancel back with it.
  // Ownership, rather than the payload string, distinguishes W1 episodes from
  // the existing AI network-isolation action. Cancelling delivery cannot prove absence.
  if (type === 'execute_containment' || type === 'release_containment') {
    const episode = (payload?.actionType === 'network_isolation' || type === 'release_containment')
      ? await (await import('./networkIsolation/episodeStore')).findEpisodeByCommand(executor, commandId) : null;
    if (episode) {
      const { journalIsolationEvent } = await import('./networkIsolation/reconcile');
      await journalIsolationEvent(executor, episode, 'isolate_command_cancelled', completedAt);
      console.warn('[isolation] command cancelled; heartbeat intent retained', { commandId, deviceId: episode.deviceId, isolationId: episode.id });
    } else if (type === 'execute_containment') {
      const { finalizeContainmentAction } = await import('./incidentContainmentResults');
      await finalizeContainmentAction({ commandId, payload, outcome: { kind: 'cancelled', error: errorMessage }, completedAt, executor });
    }
  }

  // #6263 W05 — a cancelled security_scan leaves its scan row waiting
  // forever otherwise: no result will ever arrive for a command the agent
  // never received. Bound by `security_scans.command_id` (stamped at
  // dispatch), never by the payload, which the cancel has just erased.
  // `queued` covers a manual Scan now (it stays queued until its result);
  // `running` covers a claimed scan. A scan a sweep cancel or expiry already
  // terminalised keeps its own status. Rows dispatched before W05 carry no
  // command_id and are untouched. In the caller's transaction, like every
  // branch above.
  if (type === 'security_scan') {
    await executor
      .update(securityScans)
      .set({ status: 'cancelled', completedAt })
      .where(and(eq(securityScans.commandId, commandId), inArray(securityScans.status, ['queued', 'running'])));
  }

  // The restore of a quarantined file that the claim did not send: the threat
  // stays in quarantine and its page says why. Only on the command's device, as
  // for a result. In the caller's transaction, like every branch above.
  const threatId = payload?.threatId;
  if (type === 'security_threat_restore' && params.sentence && typeof threatId === 'string' && PG_UUID_REGEX.test(threatId)) {
    await executor
      .update(securityThreats)
      .set({ details: threatDetailsWithActionFailure('restore', params.sentence, completedAt) })
      .where(and(
        eq(securityThreats.id, threatId),
        inArray(
          securityThreats.deviceId,
          executor.select({ deviceId: deviceCommands.deviceId }).from(deviceCommands).where(eq(deviceCommands.id, commandId)),
        ),
      ));
  }

  // #5137 — a cancelled sensitive_data_scan leaves its scan row `running`
  // otherwise, holding a scan slot. In the caller's transaction, like every
  // branch above.
  if (type === 'sensitive_data_scan') {
    await failSensitiveDataScanWithoutResult(executor, { payload, error: errorMessage, completedAt });
  }

  // #5137 — a cancelled filesystem_analysis stays registered as its volume's
  // newest scan otherwise, and an earlier scan's good result is dropped as
  // superseded. Released only while this command still owns the registration.
  // DYNAMIC import to keep this module a leaf; in the caller's transaction and
  // not try/caught, like every branch above.
  if (type === 'filesystem_analysis') {
    const [row] = await executor
      .select({ deviceId: deviceCommands.deviceId })
      .from(deviceCommands)
      .where(eq(deviceCommands.id, commandId))
      .limit(1);
    if (row) {
      const { releaseFilesystemScanGenerationForCommand } = await import('./filesystemScanGenerationRelease');
      await releaseFilesystemScanGenerationForCommand({ id: commandId, deviceId: row.deviceId, payload }, 'cancelled', executor);
    }
  }

  // #11905 — a cancelled vault_sync leaves its vault `pending` forever
  // otherwise: the Sync route marked it pending, and no result will come.
  // DYNAMIC import to keep this module a leaf; in the caller's transaction and
  // not try/caught, like every branch above.
  if (type === 'vault_sync') {
    const { failVaultSyncWithoutResult } = await import('./vaultSyncPersistence');
    await failVaultSyncWithoutResult({ commandId, payload, reason: errorMessage, completedAt, executor });
  }

  // #14640 W1: a cancelled policy uninstall leaves its compliance row
  // `pending` forever otherwise, and the compliance pass reads `pending` as in
  // progress, so the title is never queued again. Only a command that carries
  // a policyId is the policy's (a device-tab or removal-run uninstall is not).
  // DYNAMIC import to keep this module a leaf; in the caller's transaction and
  // not try/caught, like every branch above.
  if (type === 'software_uninstall' && typeof payload?.policyId === 'string' && payload.policyId.length > 0) {
    const { settleSoftwareUninstallWithoutResult } = await import('../routes/agents/helpers');
    await settleSoftwareUninstallWithoutResult(executor, {
      commandId,
      payload,
      status: 'cancelled',
      message: errorMessage,
    });
  }

  // #8959 W3b: a cancelled removal-run uninstall (a stop, a claim-time
  // cancel, a decommission) settles its run target from the run's commands
  // and recounts the run; a target whose other version is still running stays
  // open. DYNAMIC import to keep this module a leaf. Unlike the branches above
  // it is caught, in a savepoint of the caller's transaction: it takes the
  // run's lock, shared by every device of a large run, and a lock failure must
  // not cost a heartbeat claim or a stop. The reaper's removalTargets pass
  // repairs a target this leaves open.
  if (type === 'software_uninstall' && typeof payload?.removalRunId === 'string' && payload.removalRunId.length > 0) {
    const { settleRemovalTargetForCommand } = await import('./softwareRemoval/outcomes');
    try {
      await executor.transaction((sp) => settleRemovalTargetForCommand(sp, { commandId, payload }));
    } catch (err) {
      console.error('[commandCancelPropagation] could not settle a removal run target', {
        commandId,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, { area: 'softwareRemoval.cancelSettle' });
    }
  }

  // #15470: a cancelled CIS fix leaves its remediation action `in_progress`
  // forever otherwise. DYNAMIC import to keep this module a leaf; in the
  // caller's transaction and not try/caught, like the branches above.
  if (type === 'apply_cis_remediation') {
    const { settleCisRemediationWithoutResult } = await import('./cisRemediationSettle');
    await settleCisRemediationWithoutResult(executor, { commandId, actionId: payload?.actionId, end: 'cancelled', completedAt });
  }

  await executor
    .update(deploymentResults)
    .set({ status: 'cancelled', errorMessage, completedAt })
    .where(rowOfCommandCondition({ id: commandId, type, payload }));

  // An automation never creates a `policy_window` deployment, and nothing may
  // settle on a second connection beside the start of one.
  if (await isPolicyWindowInstall(executor, { id: commandId, type, payload })) return;

  // An automation action that dispatched this command is waiting on it too, and
  // like the batch counters it is only ever advanced by a terminal event. It
  // runs in its own system context (`inDeliberateSystemContext`), so it
  // deliberately does not join the caller's transaction — and its failure must
  // never abort a cancel that has already committed the important writes.
  //
  // From inside a tenant-scoped transaction (the heartbeat claim, a user
  // cancel) that system context is a SECOND pooled connection opened while the
  // caller still holds its first; under concurrent heartbeats that deadlocks
  // the pool (#1105). So there it waits until the caller's transaction has
  // settled. A system-scoped caller joins its own transaction inline, as before.
  const terminaliseAutomationAction = async () => {
    try {
      await applyAutomationActionTerminal({
        source: 'cancellation',
        commandId,
        terminalStatus: 'cancelled',
        error: errorMessage,
        completedAt,
      });
    } catch (err) {
      console.error(
        '[commandCancelPropagation] failed to terminalise the automation action for a cancelled command',
        { commandId, type, error: err instanceof Error ? err.message : String(err) },
      );
      captureException(err instanceof Error ? err : new Error(String(err)));
    }
  };
  const scope = getCurrentDbAccessContext()?.scope;
  if (scope !== undefined && scope !== 'system') {
    // The step runs once the caller's context has ended, whether its
    // transaction committed or not. A cancel the caller rolled back (a failed
    // org move, or a move attempt that lost a lock race and was retried) left
    // the command as it was, so act only on a command stored as cancelled.
    runAfterDbContextExit('commandCancelPropagation.automationActionTerminal', async () => {
      if (!(await commandStoredAsCancelled(commandId))) return;
      await terminaliseAutomationAction();
    });
    return;
  }
  await terminaliseAutomationAction();
}

/** The command's committed status is `cancelled`. Read in its own system context, after the caller's has ended. */
export async function commandStoredAsCancelled(commandId: string): Promise<boolean> {
  const [row] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .select({ status: deviceCommands.status })
    .from(deviceCommands)
    .where(eq(deviceCommands.id, commandId))
    .limit(1)));
  return row?.status === 'cancelled';
}
