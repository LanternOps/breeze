/**
 * How a Hyper-V restore is routed by the snapshot's kind (#13125 W07a), shared
 * by POST /backup/hyperv/restore and the restore_hyperv_vm AI tool.
 *
 * - Both kinds restore; the BACKUP_HYPERV_CHECKPOINT rollout flag is never
 *   consulted.
 * - A `hyperv_checkpoint` snapshot's payload carries `backupKind`, which the
 *   helper capability gate (backupWriteHelperGate) reads to refuse a helper
 *   that cannot restore it, and which a capable helper checks against the
 *   manifest. A `hyperv_export` payload is left exactly as before.
 * - A checkpoint snapshot of a VM with a virtual TPM (or whose vTPM state was
 *   not recorded) restored to another device, or with an unknown source
 *   device, is allowed with a warning until cross-host vTPM restores are
 *   certified.
 */
import { isHypervBackupKind } from '@breeze/shared';

export const HYPERV_RESTORE_NOT_HYPERV_ERROR = 'Snapshot is not a Hyper-V backup';

export const HYPERV_VTPM_CROSS_HOST_WARNING =
  "This VM has a virtual TPM and is being restored to a different Hyper-V host. It starts only if that host trusts the source host's guardian key; this is not yet certified.";

export type HypervRestoreRouting =
  | {
    ok: true;
    backupKind: 'hyperv_export' | 'hyperv_checkpoint';
    /** Spread into the hyperv_restore payload: empty for an export snapshot. */
    kindPayload: { backupKind: 'hyperv_checkpoint' } | Record<string, never>;
    warnings: string[];
  }
  | { ok: false; error: string };

export function hypervRestoreRouting(
  snapshot: { deviceId: string | null; metadata: unknown },
  targetDeviceId: string,
): HypervRestoreRouting {
  const metadata =
    snapshot.metadata && typeof snapshot.metadata === 'object' && !Array.isArray(snapshot.metadata)
      ? (snapshot.metadata as Record<string, unknown>)
      : {};
  const kind = metadata.backupKind;
  if (!isHypervBackupKind(kind)) return { ok: false, error: HYPERV_RESTORE_NOT_HYPERV_ERROR };
  if (kind === 'hyperv_export') {
    return { ok: true, backupKind: kind, kindPayload: {}, warnings: [] };
  }
  // Only a recorded `vtpm: false` rules the vTPM out: an absent or malformed
  // value (an older helper, a hand-edited row) is treated as possibly vTPM.
  const warnings =
    metadata.vtpm !== false && snapshot.deviceId !== targetDeviceId ? [HYPERV_VTPM_CROSS_HOST_WARNING] : [];
  return { ok: true, backupKind: kind, kindPayload: { backupKind: 'hyperv_checkpoint' }, warnings };
}
