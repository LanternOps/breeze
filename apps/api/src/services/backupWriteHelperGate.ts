/**
 * Minimum backup-helper capability for commands that WRITE a backup to a
 * storage destination.
 *
 * Backups to S3 storage are written only through short-lived, write-scoped
 * storage sessions (services/backupStorageWriteSessions.ts); the storage
 * destination itself is never sent to a device for a write. A device whose
 * installed backup helper does not report brokered writes cannot perform such
 * a backup at all, so it is refused when it is requested (the two enqueue
 * chokepoints, commandQueue.ts and dispatchDeviceCommand.ts, and the backup
 * worker before it builds anything) and again when it is delivered (the
 * helper may have been downgraded in between).
 *
 * A LOCAL destination is exempt: it is a filesystem path the device already
 * reaches, not a credential, and it is delivered as before to any helper.
 *
 * A device that has not reported its helper yet (protocol NULL: a new or
 * re-enrolled install before its first heartbeat) is not refused here: the
 * backup waits for the report, which then decides (jobs/backupWorker.ts holds
 * the dispatch; the delivery refresher defers a queued command).
 *
 * Leaf module (imports only the command type table), mirroring
 * backupReadHelperGate.ts.
 */
import { CommandTypes } from './commandTypes';

/** The brokered-write protocol version a helper must report for a backup to S3 storage. */
export const MIN_BACKUP_WRITE_PROTOCOL_VERSION = 1;

/** Commands that WRITE a snapshot to the destination their payload names. */
export const BACKUP_WRITE_GATED_COMMAND_TYPES: readonly string[] = [
  CommandTypes.BACKUP_RUN,
  CommandTypes.MSSQL_BACKUP,
  CommandTypes.HYPERV_BACKUP,
];

const WRITE_TYPES = new Set(BACKUP_WRITE_GATED_COMMAND_TYPES);

/**
 * Shown to the operator (route response, backup job, command result). Leads
 * with the action. Accurate for both causes of a missing capability: a helper
 * that predates brokered writes, and one that has not reported it.
 */
export const BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE =
  'Update the Breeze agent on this device, then try again. Backups now require secure storage access, '
  + 'and the backup component on this device has not reported support for it.';

/**
 * The refusal for a backup write to a helper reporting `protocolVersion`, or
 * null when it may proceed. Only the three destination-writing types are
 * gated, and a local destination never is. `null` is the stored "not
 * reported yet" and is not refused (the backup waits for the report);
 * `undefined` (no value at all) is refused like 0.
 */
export function backupWriteHelperRefusal(
  type: string,
  payload: unknown,
  protocolVersion: number | null | undefined,
): string | null {
  if (!WRITE_TYPES.has(type)) return null;
  const provider = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>).provider
    : undefined;
  if (provider === 'local') return null;
  if (protocolVersion === null) return null;
  if ((protocolVersion ?? 0) >= MIN_BACKUP_WRITE_PROTOCOL_VERSION) return null;
  return BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE;
}

/** True for exactly the refusal above, so routes can answer it as a conflict, not a dispatch failure. */
export function isBackupWriteHelperUpdateRequiredError(error: string | null | undefined): boolean {
  return error === BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE;
}

// ── Hyper-V staging location (#13125 W03) ────────────────────────────────────
//
// A backup policy can set where the Hyper-V host stages its copy of a VM
// (`stagingDir` on hyperv_backup and hyperv_restore). A helper that predates
// it ignores the field and stages on the system drive, the outage the setting
// exists to prevent, so such a command is refused rather than run in the wrong
// place. Write protocol 2 advertises support. Unlike the brokered-write gate
// above there is no local-destination exemption: staging is about the host's
// own disk, not where the backup goes.

/** The write protocol a helper must report to honour a policy staging location. */
export const MIN_HYPERV_STAGING_DIR_PROTOCOL_VERSION = 2;

const STAGING_TYPES = new Set<string>([CommandTypes.HYPERV_BACKUP, CommandTypes.HYPERV_RESTORE]);

/** Shown to the operator (route response, backup job, command result). Leads with the action. */
export const HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE =
  'Update the Breeze agent on this device, then try again. This device\'s backup policy sets a Hyper-V staging location, '
  + 'and the backup component on this device does not support it yet, so it would stage on the system drive instead.';

/**
 * The refusal for a Hyper-V backup or restore carrying a staging location to a
 * helper reporting `protocolVersion`, or null when it may proceed. Commands
 * without a staging location are never refused here. `null` (not reported
 * yet) is not refused: the existing waits for the helper report apply.
 * `undefined` (no value at all) is refused like 0.
 */
export function hypervStagingHelperRefusal(
  type: string,
  payload: unknown,
  protocolVersion: number | null | undefined,
): string | null {
  if (!STAGING_TYPES.has(type)) return null;
  if (!hasHypervStagingDir(payload)) return null;
  if (protocolVersion === null) return null;
  if ((protocolVersion ?? 0) >= MIN_HYPERV_STAGING_DIR_PROTOCOL_VERSION) return null;
  return HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE;
}

/** Whether a command payload carries a policy staging location. */
export function hasHypervStagingDir(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const dir = (payload as Record<string, unknown>).stagingDir;
  return typeof dir === 'string' && dir.length > 0;
}

/** True for exactly the refusal above, so routes can answer it as a conflict, not a dispatch failure. */
export function isHypervStagingHelperUpdateRequiredError(error: string | null | undefined): boolean {
  return error === HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE;
}

// ── Hyper-V checkpoint method (#13125 W05a) ──────────────────────────────────
//
// A hyperv_backup with `backupMethod: "checkpoint"` or a hyperv_restore with
// `backupKind: "hyperv_checkpoint"` needs a helper reporting the checkpoint
// capability (its own heartbeat field, `devices.backup_hyperv_checkpoint_
// protocol_version`; the write protocol stays 2). A helper without it would
// run an export instead, or fail to read a checkpoint manifest. Every other
// payload, including today's export, is never refused here. No local-
// destination exemption: the capability is about the helper, not the storage.

/** The checkpoint capability a helper must report. */
export const MIN_HYPERV_CHECKPOINT_PROTOCOL_VERSION = 1;

/** Shown to the operator (route response, backup job, command result). Leads with the action. */
export const HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE =
  'Update the Breeze agent on this device, then try again. This Hyper-V backup uses the checkpoint method, '
  + 'and the backup component on this device does not support it yet.';

export const MANIFEST_V4_HELPER_UPDATE_REQUIRED_MESSAGE =
  'Update the Breeze agent on this device, then try again. The backup component must support segmented snapshot manifests.';

/** Whether a command is a checkpoint-method Hyper-V backup or a restore of a checkpoint snapshot. */
export function isHypervCheckpointPayload(type: string, payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const p = payload as Record<string, unknown>;
  if (type === CommandTypes.HYPERV_BACKUP) return p.backupMethod === 'checkpoint';
  if (type === CommandTypes.HYPERV_RESTORE) return p.backupKind === 'hyperv_checkpoint';
  return false;
}

/**
 * The request-time refusal for a checkpoint payload to a helper reporting
 * `capability`, or null when it may proceed. `null` (stored "not reported
 * yet") is not refused: delivery decides from the beat that carries the
 * command. `undefined` (no value at all) is refused like 0.
 */
export function hypervCheckpointHelperRefusal(
  type: string,
  payload: unknown,
  capability: number | null | undefined,
): string | null {
  if (!isHypervCheckpointPayload(type, payload)) return null;
  if (capability === null) return null;
  if ((capability ?? 0) >= MIN_HYPERV_CHECKPOINT_PROTOCOL_VERSION) return null;
  return HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE;
}

/** True for exactly the refusal above, so routes can answer it as a conflict, not a dispatch failure. */
export function isHypervCheckpointHelperUpdateRequiredError(error: string | null | undefined): boolean {
  return error === HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE;
}
