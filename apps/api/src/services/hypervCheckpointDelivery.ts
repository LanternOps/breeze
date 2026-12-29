/**
 * Delivery-time check of the Hyper-V checkpoint capability (#13125 W05a).
 *
 * A hyperv_backup with `backupMethod: "checkpoint"` or a hyperv_restore with
 * `backupKind: "hyperv_checkpoint"` is refused at request time for a helper
 * whose stored capability is below 1 (backupWriteHelperGate.ts), but a helper
 * that had not reported yet passes that check, and a helper can be
 * downgraded between request and delivery. Both delivery refreshers that
 * carry these commands call this right after the staging check: the write
 * refresher (hyperv_backup, backupStorageWriteDelivery.ts) and the
 * brokered-read refresher (hyperv_restore, backupStorageSessions.ts).
 *
 * Rule:
 *   - the capability in the heartbeat that carries the command wins when it is
 *     a number (1 delivers, anything else refuses);
 *   - a `null` in that beat (its probe got no answer) defers;
 *   - otherwise (no report on this delivery path) the stored column decides:
 *     NULL defers, below 1 refuses (a missing device reads as 0).
 * There is no local-destination exemption.
 *
 * Leaf module: imports no backup session module, so both refreshers can use it.
 */
import { eq } from 'drizzle-orm';
import { db, hasDbAccessContext, withDbAccessContext, withSystemDbAccessContext } from '../db';
import { devices } from '../db/schema';
import { BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE } from './backupHelperProtocols';
import {
  HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE,
  hypervCheckpointHelperRefusal,
  isHypervCheckpointPayload,
} from './backupWriteHelperGate';
import {
  CommandDeliveryDeferredError,
  CommandDeliveryRefusedError,
  type DeliveryRefreshContext,
} from './commandDeliveryRefusal';

export interface HypervCheckpointDeliveryDeps {
  /** The device's stored checkpoint capability: NULL = not reported yet, undefined = device not found. */
  loadStoredCapability(deviceId: string): Promise<number | null | undefined>;
  /** Records the outcome on the caller's dispatch metric. */
  record(outcome: 'deferred' | 'refused', reason: string): void;
}

/**
 * The stored checkpoint capability, read in the delivery path's context; with
 * none held, in the given org's context, else a system one (the same shape as
 * loadStoredBackupWriteProtocol).
 */
export async function loadDeviceHypervCheckpointCapability(
  deviceId: string,
  orgId: string | null = null,
): Promise<number | null | undefined> {
  const read = async () => {
    const [row] = await db
      .select({ capability: devices.backupHypervCheckpointProtocolVersion })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);
    return row ? row.capability : undefined;
  };
  if (hasDbAccessContext()) return read();
  if (orgId) {
    return withDbAccessContext(
      { scope: 'organization', orgId, accessibleOrgIds: [orgId], label: 'backupHypervCheckpointCapability' },
      read,
    );
  }
  return withSystemDbAccessContext(read);
}

/**
 * Throws CommandDeliveryDeferredError (capability unknown) or
 * CommandDeliveryRefusedError (helper without the capability) for a checkpoint
 * Hyper-V command; returns for anything else.
 */
export async function assertHypervCheckpointDeliverable(
  payload: Record<string, unknown>,
  ctx: DeliveryRefreshContext,
  deps: HypervCheckpointDeliveryDeps,
): Promise<void> {
  if (!isHypervCheckpointPayload(ctx.type, payload)) return;
  const reported = ctx.reportedBackupHypervCheckpointProtocolVersion;
  const capability = typeof reported === 'number' || reported === null
    ? reported
    : await deps.loadStoredCapability(ctx.deviceId);
  if (capability === null) {
    deps.record('deferred', 'helper_unreported');
    throw new CommandDeliveryDeferredError(BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE);
  }
  if (hypervCheckpointHelperRefusal(ctx.type, payload, capability)) {
    deps.record('refused', 'helper_checkpoint_unsupported');
    throw new CommandDeliveryRefusedError(HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE);
  }
}
