import { eq } from 'drizzle-orm';
import { db, getCurrentDbAccessContext, withSystemDbAccessContext, withSystemDbAccessContextIsolated } from '../db';
import { devices } from '../db/schema';
import { dispatchCommandToAgent, dispatchDisposition, type DispatchDisposition } from './agentCommandRelay';
import { refreshPayloadForDelivery } from './commandDelivery';
import { earlierFollowUps } from './commandResultFollowUp';
import { POWER_STATE_BARRIER_TYPES } from './commandClaimEligibility';
import { claimReleaseContext } from './claimReleaseContext';
import {
  claimPendingCommandForDelivery,
  countInFlightCommandsForDevice,
  releaseClaimedCommandDelivery,
} from './commandDispatch';
import { requesterToRecheck } from './commandAuthorizationCapture';
import { mustWaitBehindOlder } from './commandOrderCheck';
import { deliverByFor, resolveOfflinePolicy, type OfflinePolicy } from './commandOfflinePolicy';
import { queueCommand, type CommandPayload, type QueuedCommand } from './commandQueue';
import { assertDeviceExecuteAllowed, TrustDeniedError } from './partnerTrust.commands';
import { backupReadHelperRefusal } from './backupReadHelperGate';
import {
  backupWriteHelperRefusal,
  hypervCheckpointHelperRefusal,
  hypervStagingHelperRefusal,
} from './backupWriteHelperGate';
import { restoreIntegrityHelperRefusal } from './backupRestoreGate';
import {
  payloadCarriesRestartSuspendKey,
  RESTART_SUSPEND_NOT_ALLOWED_MESSAGE,
  withRestartSuspendKey,
} from './restartSuspendFence';
import {
  bitLockerAgentTooOldMessage,
  BITLOCKER_SUSPEND_DELAY_MESSAGE,
  decideRestartBitLocker,
} from './restartBitLocker';

const BITLOCKER_CHOICE_NOT_APPLICABLE_MESSAGE =
  'A BitLocker choice applies only to a restart an operator sends.';
import { captureException } from './sentry';
import { CommandTypes } from './commandTypes';
import {
  findDevicesOutsideRequesterScriptAuthority,
  REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE,
  REQUESTER_NO_SCRIPT_AUTHORITY_REASON,
} from './scriptRequesterAuthority';
import {
  isParkedDeliverableCommandType,
  isParkedDevice,
  PARKED_DEVICE_COMMAND_REFUSAL_MESSAGE,
} from './unassignedPool/deliveryEligibility';
import { deviceTenantAcceptsCommand, TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } from './tenantWorkEligibility';
import { decryptCommandForDelivery, toAgentCommandFrame } from './sensitiveCommandPayload';

import { isOperatorRestartType, type AiOriginRef, type RestartBitLockerChoice } from '@breeze/shared';
import { assertNotProtectedSoftwareUninstall } from './softwareProtectedTitles';

export type DispatchDeviceCommandInput = {
  deviceId: string;
  type: string;
  payload?: CommandPayload;
  userId?: string;
  /** Explicit policy; omit to take the registry default for the type. */
  offlinePolicy?: OfflinePolicy;
  /** Defense-in-depth for callers running under a system context. */
  expectedOrgId?: string;
  /** Skip the socket push even when connected (watchdog-style consumers). */
  preferHeartbeat?: boolean;
  /** Reserve the command id up-front (#3409: the secret envelope's AAD binds it). */
  commandId?: string;
  /** #5022 W01 — who DECIDED this command, when an AI surface did. */
  aiOrigin?: AiOriginRef;
  /**
   * #13203 — the operator's choice for this one restart: `none` sends it
   * without the BitLocker suspend. Console restart routes only; refused for a
   * non-restart type and for an AI-decided command. Consumed here, never
   * forwarded to the queue.
   */
  bitLockerChoice?: RestartBitLockerChoice;
  /**
   * #7187 — persist the row but do NOT claim or push it; return a `deliver()`
   * continuation instead (the #3445 `scriptDispatch` shape).
   *
   * For a caller whose transaction stays open after this returns (the
   * automation runtime's claim transaction around a software deployment). The
   * row is INSERTed through that transaction, and the agent result path reads
   * `device_commands` on its own connection: a push before commit lets a fast
   * agent answer against a row it cannot see, and the result is dropped as an
   * orphan. Such a caller passes this flag and calls `deliver()` after its
   * transaction commits.
   */
  deferDelivery?: boolean;
  /**
   * How long a `reject` row may wait to be claimed after the push. Without it
   * such a row waits for the execution timeout of its type, which is a day for
   * a whole-machine restore. For work that must start now or not at all. An
   * offline device is still refused; a `queue` policy has its own deadline.
   */
  deliverWithinMs?: number;
  /**
   * #5137 — is `userId` a person acting in their own session right now? Then
   * the claim re-checks their permission before delivery
   * (services/commandAuthorizationCapture.ts). Omitted: yes, unless the command
   * has an AI origin. Pass `false` when `userId` is there for attribution only,
   * `true` for a tool call in the person's own chat. Consumed here, never
   * forwarded.
   */
  requesterSession?: boolean;
  /**
   * #5137 — the scope of that session, for a caller that queues outside the
   * request's own database context, or continues an earlier command. Omitted:
   * read from the context the call holds.
   */
  requesterScope?: 'partner';
};

export type DispatchDeviceCommandResult =
  | {
      ok: true;
      command: QueuedCommand;
      /**
       * `delivered` = pushed over the live socket now (on this instance or,
       * through the relay, on the one that owns it). `indeterminate` = the push
       * may have reached the agent (a relay whose enqueue or ack could not be
       * confirmed): the row stays claimed (`sent`) and the result or the
       * reaper settles it; treat it like `queued_live`, never as offline.
       * `queued_live` = device is online but the push did not happen (no
       * socket, push failed, or preferHeartbeat); the next heartbeat claims it.
       * `queued_offline` = the device was not online at enqueue. `cancelled` =
       * the push's claim-time eligibility check (the same one the heartbeat
       * claim runs) refused and terminalised the row; it will never be
       * delivered — see `cancelReason`.
       */
      delivery: 'delivered' | 'indeterminate' | 'queued_offline' | 'queued_live' | 'cancelled';
      /** Present only when `delivery` is `cancelled`: `device_commands.result.reason`. */
      cancelReason?: string;
      /** NULL for a `reject` policy without `deliverWithinMs`: those rows stay on the legacy execution clock. */
      deliverBy: Date | null;
      /**
       * #7187 — present only for a `deferDelivery` dispatch to a device with a
       * live agent socket (`delivery` is then `queued_live`). Claims and pushes
       * the persisted row exactly as the immediate path would, and resolves to
       * the real delivery. MUST run after the caller's transaction commits,
       * with no ambient context (the claim and release open their own). Never
       * rejects: a transport failure leaves the committed row `queued_live`
       * for the heartbeat claim.
       */
      deliver?: () => Promise<DispatchDeviceCommandResult>;
    }
  | {
      ok: false;
      code:
        | 'device_not_found'
        | 'device_offline'
        | 'device_decommissioned'
        /** The device is parked in a holding org: lifecycle removal only. */
        | 'device_pending_assignment'
        /** The device's organization or partner is not active: removal and teardown only. */
        | 'tenant_inactive'
        | 'trust_denied'
        | 'backup_helper_update_required'
        /** #12321: the payload carries the server-only BitLocker-suspend key. */
        | 'bitlocker_suspend_not_allowed'
        /**
         * #13202: the device's patch policy suspends BitLocker before restarts,
         * and this `reboot` / `reboot_safe_mode` carries a `delay` above 0,
         * which the agent refuses to combine with a suspend.
         */
        | 'bitlocker_suspend_delay'
        /**
         * #13203: `bitLockerChoice` came with a non-restart type or an AI
         * origin; only an operator's restart may carry it.
         */
        | 'bitlocker_choice_not_applicable'
        /**
         * #13624: a `script` command whose requester the delivery-time check
         * would cancel for (no membership granting scripts:execute on the
         * device). See scriptRequesterAuthority.ts.
         */
        | typeof REQUESTER_NO_SCRIPT_AUTHORITY_REASON;
      error: string;
      trust?: { capability: 'device_execute'; reason: string };
    }
  | {
      ok: false;
      /**
       * #13202: the device's patch policy suspends BitLocker before restarts,
       * and its agent is below the minimum that can: the restart is not sent.
       */
      code: 'bitlocker_agent_too_old';
      error: string;
      agentVersion: string | null;
      minAgentVersion: string;
    };

/**
 * The single enqueue seam for device commands (#5128 §D).
 *
 * Order: resolve the offline policy (throws for an unregistered type, before
 * any DB access) → device lookup → expectedOrgId → lifecycle → reject-or-queue
 * → partner trust → PERSIST THE ROW (always, before any transport) →
 * claim/refresh/push/release when the socket is live.
 *
 * Persisting before the transport is what makes a command recoverable: the
 * software-install path used to push over the websocket WITHOUT creating a row,
 * so a push that the agent never acted on left nothing for the reaper or the UI
 * to find.
 */
export async function dispatchDeviceCommand(
  input: DispatchDeviceCommandInput,
): Promise<DispatchDeviceCommandResult> {
  const policy = resolveOfflinePolicy(input.type, input.offlinePolicy);
  const prepared = await prepareDeviceCommand(input, policy);
  if (!prepared.ok) return prepared;
  if (input.deferDelivery) {
    const { command, deliverBy } = prepared;
    if (!prepared.online) return { ok: true, command, delivery: 'queued_offline', deliverBy };
    if (!prepared.device.agentId || input.preferHeartbeat) {
      return { ok: true, command, delivery: 'queued_live', deliverBy };
    }
    return {
      ok: true,
      command,
      delivery: 'queued_live',
      deliverBy,
      deliver: () => deliverCommittedDeviceCommand(input, prepared),
    };
  }
  return deliverPreparedDeviceCommand(input, prepared);
}

/**
 * For self-managed routes: commit device/trust checks and persistence in a
 * short system transaction before any socket transport. The expected tenant
 * is mandatory because the device lookup bypasses tenant RLS.
 */
export async function dispatchDeviceCommandWithSystemPrecheck(
  input: DispatchDeviceCommandInput & { expectedOrgId: string },
): Promise<DispatchDeviceCommandResult> {
  if (getCurrentDbAccessContext()) {
    throw new Error('dispatchDeviceCommandWithSystemPrecheck requires no ambient DB context');
  }
  const policy = resolveOfflinePolicy(input.type, input.offlinePolicy);
  const prepared = await withSystemDbAccessContext(
    () => prepareDeviceCommand(input, policy),
    'dispatchDeviceCommandWithSystemPrecheck',
  );
  if (!prepared.ok) return prepared;
  return deliverCommittedDeviceCommand(input, prepared);
}

/** Transport for a row whose transaction has already committed. Never rejects. */
async function deliverCommittedDeviceCommand(
  input: DispatchDeviceCommandInput,
  prepared: PreparedDeviceCommand,
): Promise<DispatchDeviceCommandResult> {
  try {
    return await deliverPreparedDeviceCommand(input, prepared);
  } catch (error) {
    // Persistence already committed. Returning failure would orphan the
    // caller's run even though heartbeat delivery or the reaper can still
    // finish this command. Retain its identity for result reconciliation.
    console.error('[dispatchDeviceCommand] delivery after commit failed; the command waits for the heartbeat or the reaper', {
      commandId: prepared.command.id, type: input.type, deviceId: input.deviceId,
      error: error instanceof Error ? error.message : String(error),
    });
    captureException(error instanceof Error ? error : new Error(String(error)));
    return { ok: true, command: prepared.command, delivery: 'queued_live', deliverBy: prepared.deliverBy };
  }
}

type PreparedDeviceCommand = {
  ok: true;
  device: typeof devices.$inferSelect;
  online: boolean;
  payload: CommandPayload;
  command: QueuedCommand;
  deliverBy: Date | null;
};

async function prepareDeviceCommand(
  input: DispatchDeviceCommandInput,
  policy: OfflinePolicy,
): Promise<PreparedDeviceCommand | Extract<DispatchDeviceCommandResult, { ok: false }>> {
  // #12321: refused before the device read, for every type, so a caller's
  // payload can never reach the table with the BitLocker-suspend key.
  if (payloadCarriesRestartSuspendKey(input.payload)) {
    return { ok: false, code: 'bitlocker_suspend_not_allowed', error: RESTART_SUSPEND_NOT_ALLOWED_MESSAGE };
  }
  // #13203: the operator's choice belongs to an operator's restart only.
  if (input.bitLockerChoice !== undefined && (input.aiOrigin || !isOperatorRestartType(input.type))) {
    return { ok: false, code: 'bitlocker_choice_not_applicable', error: BITLOCKER_CHOICE_NOT_APPLICABLE_MESSAGE };
  }
  // #8959: no caller may uninstall the Breeze agent or Breeze Assist. Thrown
  // before the device read; queueCommandForExecution answers it as an error
  // first, and queueCommand below refuses it again.
  assertNotProtectedSoftwareUninstall(input.type, input.payload);
  const [device] = await db.select().from(devices).where(eq(devices.id, input.deviceId)).limit(1);
  if (!device) return { ok: false, code: 'device_not_found', error: 'Device not found' };

  // Defense-in-depth: this lookup can run under withSystemDbAccessContext (RLS
  // off), so callers that know the expected owning org pass expectedOrgId to
  // stop a cross-tenant device id from receiving a command. Reported as
  // not-found so the response never confirms the device exists.
  if (input.expectedOrgId !== undefined && device.orgId !== input.expectedOrgId) {
    return { ok: false, code: 'device_not_found', error: 'Device not found' };
  }

  if (device.status === 'decommissioned') {
    // Error text is byte-identical to the pre-#5128 offline rejection so callers
    // that surface `error` verbatim are unchanged; `code` is what routes branch on.
    return {
      ok: false,
      code: 'device_decommissioned',
      error: `Device is ${device.status}, cannot execute command`,
    };
  }

  // A device parked in a holding org receives lifecycle removal only. Refused
  // here, before trust and persistence, so the caller gets a structured code
  // instead of `queueCommand`'s thrown refusal.
  if (!isParkedDeliverableCommandType(input.type) && (await isParkedDevice(db, input.deviceId))) {
    return { ok: false, code: 'device_pending_assignment', error: PARKED_DEVICE_COMMAND_REFUSAL_MESSAGE };
  }

  // A device of a tenant that is not active receives removal and teardown
  // only. Same place and reason as the parked refusal above.
  if (!(await deviceTenantAcceptsCommand({ deviceId: input.deviceId, commandType: input.type }))) {
    return { ok: false, code: 'tenant_inactive', error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE };
  }

  // OFFLINE-REJECT COMES BEFORE TRUST, deliberately (#5128 review round 2, M).
  // Four backup routes classify a failure by the `Device is <status>, cannot
  // execute command` prefix (routes/backup/vmrestore.ts, restore.ts,
  // verificationService.ts, verificationScheduled.ts). With trust first, an
  // offline AND trust-denied device answered with the raw trust code and those
  // callers mis-classified it. Trust is not weakened: the command is refused
  // either way, and nothing is persisted before both checks have run.
  const online = device.status === 'online';
  if (!online && policy.kind === 'reject') {
    return { ok: false, code: 'device_offline', error: `Device is ${device.status}, cannot execute command` };
  }

  try {
    await assertDeviceExecuteAllowed(input.deviceId, input.type, input.userId);
  } catch (e) {
    if (e instanceof TrustDeniedError) {
      return { ok: false, code: 'trust_denied', error: e.code, trust: { capability: e.capability, reason: e.reason } };
    }
    throw e;
  }

  // #13624: a `script` command is revalidated at delivery against its
  // requester's live authority (scriptCommandRevalidation.ts). Apply the same
  // rule now, before the row exists, so a requester it would cancel for is
  // told why instead of getting a command that is cancelled on delivery.
  if (input.type === CommandTypes.SCRIPT && input.userId) {
    const outside = await findDevicesOutsideRequesterScriptAuthority(input.userId, [device]);
    if (outside.size > 0) {
      return { ok: false, code: REQUESTER_NO_SCRIPT_AUTHORITY_REASON, error: REQUESTER_NO_SCRIPT_AUTHORITY_MESSAGE };
    }
  }

  const payload = input.payload ?? {};

  // A storage read or a backup to S3 storage for a helper that cannot use a
  // storage session could only be served by sending it the storage
  // destination, which is never done. Refused here, before a row exists, so
  // the caller can say so; the delivery refreshers enforce the same rules
  // against the helper's reported capability at the moment of delivery.
  // A privileged restore (one that installs, imports or boots snapshot
  // bytes) additionally needs a helper that checks restored bytes against the
  // snapshot attestation (services/backupRestoreGate.ts); delivery re-checks.
  const helperRefusal = backupReadHelperRefusal(input.type, payload, device.backupReadProtocolVersion)
    ?? backupWriteHelperRefusal(input.type, payload, device.backupWriteProtocolVersion)
    ?? restoreIntegrityHelperRefusal(input.type, device.backupIntegrityProtocolVersion)
    ?? hypervStagingHelperRefusal(input.type, payload, device.backupWriteProtocolVersion)
    ?? hypervCheckpointHelperRefusal(input.type, payload, device.backupHypervCheckpointProtocolVersion);
  if (helperRefusal) {
    return { ok: false, code: 'backup_helper_update_required', error: helperRefusal };
  }

  // #13202: whether this restart asks the device to suspend BitLocker first
  // (services/restartBitLocker.ts). After the fence above (a caller's payload
  // never carries the key) and every other refusal, so the policy is read only
  // for a restart that would otherwise go out. The key is added by
  // `queueCommand` behind its own fence, from the server-only option; the
  // returned payload carries it too, for the push below.
  const bitlocker = await decideRestartBitLocker(device, input.type, payload, { choice: input.bitLockerChoice });
  if (bitlocker.kind === 'delay_not_allowed') {
    return { ok: false, code: 'bitlocker_suspend_delay', error: BITLOCKER_SUSPEND_DELAY_MESSAGE };
  }
  if (bitlocker.kind === 'agent_too_old') {
    return {
      ok: false,
      code: 'bitlocker_agent_too_old',
      error: bitLockerAgentTooOldMessage(bitlocker.minAgentVersion),
      agentVersion: bitlocker.agentVersion,
      minAgentVersion: bitlocker.minAgentVersion,
    };
  }
  const bitlockerSuspend = bitlocker.kind === 'suspend';

  const deliverBy = deliverByFor(policy)
    ?? (input.deliverWithinMs !== undefined ? new Date(Date.now() + input.deliverWithinMs) : null);
  const requester = requesterToRecheck(input, policy, input.requesterScope ?? getCurrentDbAccessContext()?.scope);
  const command = await queueCommand(input.deviceId, input.type, payload, input.userId, {
    ...(input.commandId ? { commandId: input.commandId } : {}),
    deliverBy,
    submittedOrgId: device.orgId,
    ...(input.aiOrigin ? { aiOrigin: input.aiOrigin } : {}),
    ...(bitlockerSuspend ? { bitlockerSuspend: true } : {}),
    ...(requester ? { requester } : {}),
    ...(input.deferDelivery ? { auditAfterCommit: true } : {}),
  });

  return {
    ok: true,
    device,
    online,
    payload: bitlockerSuspend ? withRestartSuspendKey(payload) : payload,
    command,
    deliverBy,
  };
}

async function deliverPreparedDeviceCommand(
  input: DispatchDeviceCommandInput,
  queued: PreparedDeviceCommand,
): Promise<DispatchDeviceCommandResult> {
  const { device, online, payload, command, deliverBy } = queued;
  if (!online) return { ok: true, command, delivery: 'queued_offline', deliverBy };
  if (!device.agentId || input.preferHeartbeat) return { ok: true, command, delivery: 'queued_live', deliverBy };

  // #5128 §E.4 — the power-state barrier, applied HERE rather than skipping the
  // push entirely. `partitionClaimable` enforces it on the heartbeat claim, and
  // pushing a reboot straight down the socket would walk right past it: a
  // queued reboot could land in the middle of a running script.
  //
  // Review round 2 (J): a blanket skip was too blunt. `maintenanceRebootWorker`
  // (Linux, until #9181 moved it onto schedule_reboot) and the fleet-findings
  // dispatch map both issued reboots that ALWAYS pushed before #5128, and downgrading them to "wait for the next heartbeat" delays
  // a maintenance-window reboot by a whole heartbeat interval. So apply the
  // barrier's actual condition instead: push only when nothing is in flight on
  // this device, which is exactly what the heartbeat claim checks.
  if (POWER_STATE_BARRIER_TYPES.has(input.type)) {
    // #14401: a follow-up this process still owes the agent is counted once it is claimed, so let it go first.
    // Every send waits for it as well (`dispatchCommandToAgent`), but that is after this count and the claim.
    const followUps = earlierFollowUps(device.agentId);
    if (followUps) await followUps;
    const inFlight = await countInFlightCommandsForDevice(input.deviceId);
    if (inFlight > 0) {
      return { ok: true, command, delivery: 'queued_live', deliverBy };
    }
  }

  if (await mustWaitBehindOlder({ id: command.id, type: input.type, agentId: device.agentId })) {
    return { ok: true, command, delivery: 'queued_live', deliverBy };
  }

  const claimed = await claimPendingCommandForDelivery(command.id);
  if (claimed.status === 'cancelled') {
    return {
      ok: true,
      command: { ...command, status: 'cancelled' } as QueuedCommand,
      delivery: 'cancelled',
      cancelReason: claimed.reason,
      deliverBy,
    };
  }
  if (claimed.status !== 'claimed') return { ok: true, command, delivery: 'queued_live', deliverBy };

  // The enqueue-time push runs the same late-binding preparation the heartbeat
  // batch does, so a `software_install` pushed now and one claimed in six hours
  // are prepared identically. A refusal expires this claim inside the
  // refresher step, which makes the release below a 0-row no-op.
  const queuedPayload = claimed.payload ?? payload;
  const fresh = await refreshPayloadForDelivery(
    input.type,
    queuedPayload && typeof queuedPayload === 'object' && !Array.isArray(queuedPayload) ? (queuedPayload as Record<string, unknown>) : {},
    { commandId: command.id, deviceId: input.deviceId, type: input.type, claimedAt: claimed.executedAt },
  );
  const prepared = fresh
    ? decryptCommandForDelivery({ id: command.id, type: input.type, deviceId: input.deviceId, payload: fresh })
    : null;
  // #8318 §6.4: push to the agent_id read IN the claim, not to the one read
  // by prepareDeviceCommand before it — a reattach confirm between the two
  // changes who owns the row.
  //
  // #4142: through the relay facade, so an agent whose socket lives on another
  // instance is reached instead of reported unpushed. Inside a held DB context
  // the facade refuses the relay (not delivered, released below), exactly what
  // the socket-local send answered for a remote agent before.
  let disposition: DispatchDisposition = 'not_delivered';
  if (prepared) {
    try {
      disposition = dispatchDisposition(await dispatchCommandToAgent(
        claimed.agentId, toAgentCommandFrame(prepared), { recordUnder: claimed.recordUnder },
      ));
    } catch (err) {
      // The facade never rejects; if it does, the frame may have gone out, so
      // the claim is kept (a release could deliver the command twice).
      captureException(err instanceof Error ? err : new Error(String(err)));
      disposition = 'uncertain';
    }
  }
  if (disposition !== 'not_delivered') {
    return {
      ok: true,
      command: { ...command, status: 'sent', executedAt: claimed.executedAt } as QueuedCommand,
      delivery: disposition === 'delivered' ? 'delivered' : 'indeterminate',
      deliverBy,
    };
  }

  // The push failed, so the row must go back to `pending` for the next
  // heartbeat. A release that ITSELF fails must not take the caller down with
  // it — the command IS persisted and the caller's response is already true.
  // The cost of a failed release is that the row sits `sent` until the
  // reaper's EXECUTION clock times it out (`no response from agent`), which is
  // recoverable; throwing here would 500 a request whose write already
  // committed.
  // Inside a held transaction the claim joined it, so that transaction still holds the command.
  const releaseContext = claimReleaseContext();
  // Only an install needs to know later that a send was tried: `result` of an open command is also what the API returns.
  const sendWasTried = prepared !== null && input.type === CommandTypes.SOFTWARE_INSTALL;
  try {
    // A savepoint when a context is held: the caller's transaction also holds
    // the queued command, so a failed release must not fail its commit (#11225).
    await withSystemDbAccessContextIsolated(() => releaseClaimedCommandDelivery(
      command.id, claimed.executedAt, releaseContext, ...(sendWasTried ? [{ sentOnce: true } as const] : []),
    ));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      '[dispatchDeviceCommand] failed to release a claim after a failed push; the row will sit `sent` until the reaper times it out',
      { commandId: command.id, type: input.type, error: message },
    );
    captureException(
      new Error(
        `[dispatchDeviceCommand] release after failed push failed (commandId=${command.id}, type=${input.type}): ${message}`,
      ),
    );
  }
  return { ok: true, command, delivery: 'queued_live', deliverBy };
}
