/**
 * Delivery-time recheck of a policy Hyper-V staging location (#13125 W03).
 *
 * A hyperv_backup or hyperv_restore carrying `stagingDir` is refused at
 * request time for a helper below write protocol 2 (backupWriteHelperGate.ts),
 * but a helper that had not reported yet passes that check, and a helper can
 * be downgraded between request and delivery. Both delivery refreshers that
 * carry these commands call this before anything else: the write refresher
 * (hyperv_backup, backupStorageWriteDelivery.ts) and the brokered-read
 * refresher (hyperv_restore, backupStorageSessions.ts). An unreported helper
 * waits for its report (deferred); one that reports below 2 is refused. There
 * is no local-destination exemption: staging is about the host's own disk.
 *
 * Leaf module: imports no backup session module, so both refreshers can use it.
 */
import { eq } from 'drizzle-orm';
import { db, hasDbAccessContext, withSystemDbAccessContext } from '../db';
import { devices } from '../db/schema';
import { BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE, effectiveHelperProtocol } from './backupHelperProtocols';
import {
  HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE,
  hasHypervStagingDir,
  hypervStagingHelperRefusal,
} from './backupWriteHelperGate';
import {
  CommandDeliveryDeferredError,
  CommandDeliveryRefusedError,
  type DeliveryRefreshContext,
} from './commandDeliveryRefusal';

export interface HypervStagingDeliveryDeps {
  /** The device's stored write protocol: NULL = not reported yet, undefined = device not found. */
  loadStoredWriteProtocol(deviceId: string): Promise<number | null | undefined>;
  /** Records the outcome on the caller's dispatch metric. */
  record(outcome: 'deferred' | 'refused', reason: string): void;
}

/** The stored write protocol, read in the delivery path's context (or a system one when none is held). */
export async function loadDeviceBackupWriteProtocol(deviceId: string): Promise<number | null | undefined> {
  const read = async () => {
    const [row] = await db
      .select({ protocol: devices.backupWriteProtocolVersion })
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);
    return row ? row.protocol : undefined;
  };
  return hasDbAccessContext() ? read() : withSystemDbAccessContext(read);
}

/**
 * Throws CommandDeliveryDeferredError (helper not reported yet) or
 * CommandDeliveryRefusedError (helper below write protocol 2) for a Hyper-V
 * command carrying a staging location; returns for anything else.
 */
export async function assertHypervStagingDeliverable(
  payload: Record<string, unknown>,
  ctx: DeliveryRefreshContext,
  deps: HypervStagingDeliveryDeps,
): Promise<void> {
  if (!hasHypervStagingDir(payload)) return;
  const reported = ctx.reportedBackupWriteProtocolVersion;
  const protocol = effectiveHelperProtocol(
    reported,
    typeof reported === 'number' ? undefined : await deps.loadStoredWriteProtocol(ctx.deviceId),
  );
  if (protocol === null) {
    deps.record('deferred', 'helper_unreported');
    throw new CommandDeliveryDeferredError(BACKUP_HELPER_UNREPORTED_DEFERRAL_MESSAGE);
  }
  if (hypervStagingHelperRefusal(ctx.type, payload, protocol)) {
    deps.record('refused', 'helper_staging_unsupported');
    throw new CommandDeliveryRefusedError(HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE);
  }
}
