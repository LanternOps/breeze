import { describe, expect, it } from 'vitest';
import {
  BACKUP_FAILURE_CATEGORIES,
  classifyBackupFailure,
  classifyBackupFailureDetail,
  type BackupFailureCategory,
  type BackupFailureCause,
} from './backupFailureCategory';

// Corpus sources (#11027). Every errorLog writer and reaper message was read in:
//   apps/api/src/jobs/backupWorker.ts          (markJobFailed, dispatch details)
//   apps/api/src/jobs/backupCatchUp.ts         (BACKUP_MISSED_ERROR and friends)
//   apps/api/src/jobs/staleCommandReaper.ts    (reapBackupJobRow messages)
//   apps/api/src/services/backupResultPersistence.ts (fences, RESERVATION_MISMATCH_MESSAGE)
//   apps/api/src/services/backupStorageWriteDelivery.ts (WRITE_REFUSAL_MESSAGES)
//   apps/api/src/services/backupHelperProtocols.ts (BACKUP_HELPER_UNREPORTED_MESSAGE)
//   apps/api/src/services/backupWriteHelperGate.ts (update-required message)
//   apps/api/src/services/backupEncryption.ts  (encryption plan refusals)
//   apps/api/src/routes/backup/jobs.ts         (enqueue failures, cancel)
//   agent/internal/backup/backup.go, brokered_journal.go,
//   agent/internal/sessionbroker/backup.go     (job errors and warnings, backupSessionEndedError)
//   agent/cmd/breeze-backup/exec_hyperv.go, exec_hyperv_preflight.go,
//   exec_hyperv_guard.go                       (Hyper-V stops and staging_volume_low)
type Row = [status: string, errorLog: string | null, expected: BackupFailureCategory | null];

const REAPER = '[stale-backup-reaper]';
const REPARSE_FRAGMENT =
  '2 reparse point(s) were not backed up (junctions and mount points are skipped, not followed; 2 other): ' +
  'C:\\a.exe (other reparse point, tag 0x8000001B); ' +
  'C:\\b.exe (other reparse point, tag 0x9000701A, reparse data unreadable: Access is denied.)';

const BINDING_CORPUS: Row[] = [
  ['failed', `${REAPER} Device went offline during backup`, 'device_offline'],
  ['failed', `${REAPER} Backup stalled: no progress reported for 15 minutes`, 'timeout'],
  ['failed', `${REAPER} Backup stalled: no agent signal since 2026-11-11T09:44:00.000Z (limit 15m)`, 'timeout'],
  ['failed', `${REAPER} Backup stalled: no data transferred for 24h while the agent was still responding (limit 24h)`, 'timeout'],
  ['failed', `${REAPER} Backup timed out (no completion after 24h)`, 'timeout'],
  ['failed', `${REAPER} Backup dispatch never completed`, 'timeout'],
  ['failed', `${REAPER} Backup command timed out: Server-side timeout: no response from agent after 60 minutes`, 'timeout'],
  ['failed', 'publish_lease_expired: late result rejected — the publish lease expired before this result arrived', 'timeout'],
  ['failed', 'could not ask to continue interrupted snapshot snapshot-1: storage session: session is no longer usable: renew rejected with status 410', 'storage'],
  ['failed', 'disk_full: /work needs 4096 bytes, 0 free (no space left on device). Nothing published. The next run resumes.', 'device_disk_low'],
  ['failed', 'manifest_over_server_cap: update the Breeze server', 'configuration'],
  ['failed', 'publish failed: manifest_over_server_cap', 'configuration'],
  ['failed', 'storage session: manifest_over_server_cap: update the Breeze server', 'configuration'],
  ['failed', 'backup helper exited: manifest_over_server_cap', 'configuration'],
  ['failed', 'manifest_over_format_limit: this selection has too many files for one backup. The list of its files is larger than the limit of 16 GB. Split the selected folders into two or more backups', 'configuration'],
  ['failed', 'failed to upload file to s3 with multipart upload: AccessDenied: Access Denied', 'storage'],
  ['failed', 'base_retired: late result rejected — the base snapshot was retired before this result arrived', 'storage'],
  ['failed', 'backup helper exited unexpectedly', 'agent'],
  // #11044: the agent closed the helper's session itself (keepalive).
  ['failed', 'agent closed the backup helper session (keepalive timeout: no reply from the helper for 1m0s)', 'agent'],
  ['failed', 'agent closed the backup helper session (keepalive pings to the helper failed 3 times in a row)', 'agent'],
  // #12193: a queued run lost with its helper session that could not be re-sent.
  ['failed', 'backup run never started: the backup helper session ended while the run was queued (keepalive timeout: no reply from the helper for 1m0s); it had already been re-sent to a new helper 2 times', 'agent'],
  ['failed', 'backup run never started: the agent stopped the backup helper while the run was queued', 'agent'],
  ['failed', 'IPC recv error: ipc: read header: EOF', 'agent'],
  ['failed', 'IPC recv error: ipc: message too large: 2065852772', 'agent'],
  ['failed', 'The backup reported a different snapshot than it was allowed to write.', 'agent'],
  ['failed', 'No backup targets resolved (mode=file). Ensure discovery has been run for this device.', 'configuration'],
  ['failed', 'VSS shadow copy could not be created', 'source_access'],
  ['partial', 'failed to open source file: open C:\\data\\x.pst: Access is denied.', 'source_access'],
  ['completed_with_errors', '3 files could not be read', 'source_access'],
  ['failed', `Partial dispatch: 1 target(s) failed to send (system_image)\n${REAPER} Device went offline during backup`, 'device_offline'],
  ['failed', 'something nobody has seen before', 'unknown'],
  ['failed', null, 'unknown'],
  ['cancelled', 'Cancelled by user', 'cancelled'],
  ['completed', 'VSS shadow copy could not be created', null],
  ['running', null, null],
];

const SHADOW_SPACE_WARNING =
  'Shadow copies of C: used up to 8.1 GB of the 9.3 GB that Windows allows, and a backup stops if that space runs out, so allow more by running this in Command Prompt as administrator on the device: vssadmin resize shadowstorage /For=C: /On=C: /MaxSize=30GB';

// One row per distinct message the writers above can produce.
const WRITER_CORPUS: Row[] = [
  // Reaper: exact current wording.
  ['failed', `${REAPER} Backup stalled: no data transferred or verified for 3h while the agent was still responding (limit 2h)`, 'timeout'],
  ['failed', `${REAPER} Backup command timed out: Device did not reconnect before 2026-11-05T00:00:00.000Z; command was never delivered`, 'device_offline'],
  ['failed', `${REAPER} Backup command timed out: Command expired: agent never received the command (120 min timeout)`, 'device_offline'],
  // A refused delivery timed out only because it was refused: the refusal is the cause.
  ['failed', `${REAPER} Backup command timed out: Command was not delivered: Backups to S3 storage require agents to reach Breeze over HTTPS. Serve the agent API over HTTPS.`, 'storage'],
  ['failed', `${REAPER} Backup command timed out: Command was not delivered: The backup destination changed provider after this backup was queued. Start it again.`, 'configuration'],

  // Worker: device reachability.
  ['failed', 'Agent not connected', 'device_offline'],
  ['failed', 'Missed: device was offline for the whole catch-up window', 'device_offline'],
  ['failed', 'Failed to send command to agent', 'device_offline'],
  ['failed', 'Failed to send backup_run command to agent', 'device_offline'],
  // Deliberately not the offline bucket: reporting keeps this "a backup that broke".
  ['failed', 'Catch-up did not start: the device came online during the catch-up window, but the backup could not be dispatched', 'timeout'],

  // Worker: backup component on the device.
  ['failed', "The backup was not started because the backup component on this device hasn't reported which storage features it supports yet. If the device is online, update or reinstall the Breeze agent, then run the backup again.", 'agent'],
  ['failed', 'Update the Breeze agent on this device, then try again. Backups now require secure storage access, and the backup component on this device has not reported support for it.', 'agent'],
  ['failed', 'The backup was not started: it could not be queued again while waiting for the device to report its backup features. Run the backup again.', 'agent'],
  ['failed', 'Malformed backup result payload: status: Invalid input', 'agent'],
  ['failed', 'The device reported success but sent no backup details, so there is no restore point', 'agent'],
  ['failed', 'The device reported success but sent no backup details, so there is no restore point; VSS shadow copy could not be created', 'agent'],

  // Worker: configuration and scope.
  ['failed', 'Backup config not found', 'configuration'],
  ['failed', 'backup_config_changed', 'configuration'],
  ['failed', 'device_org_changed', 'configuration'],
  ['failed', 'device_pending_assignment', 'configuration'],
  ['failed', 'Catch-up cancelled: the backup policy no longer applies to this device.', 'configuration'],
  ['failed', 'Catch-up cancelled: running missed backups was turned off on the backup policy.', 'configuration'],
  ['failed', 'whole-machine backup is not supported on darwin', 'configuration'],
  ['failed', 'Backup destination configuration not found for this snapshot', 'configuration'],
  ['failed', 'Backup encryption is currently enforceable only for S3 storage with explicit server-side encryption settings.', 'configuration'],
  ['failed', 'S3 KMS backup encryption requires a kmsKeyId or keyArn.', 'configuration'],
  ['failed', 'Backup encryption is enabled but no enforceable client encryption or S3 SSE/KMS policy is configured.', 'configuration'],

  // WRITE_REFUSAL_MESSAGES.
  ['failed', 'This backup destination uses a storage provider that backups no longer support. Change the backup destination to S3-compatible storage or a local path.', 'storage'],
  ['failed', 'Backups to S3 storage require the storage endpoint to use HTTPS. Change the backup destination endpoint to HTTPS.', 'storage'],
  ['failed', 'This device connects to Breeze at an address the server is not configured to serve, so a secure storage session cannot be issued. Set PUBLIC_API_URL to the address agents use.', 'storage'],
  ['failed', 'The server address agents use is not configured, so a secure storage session cannot be issued. Set PUBLIC_API_URL.', 'storage'],
  ['failed', 'Backups to S3 storage require agents to reach Breeze over HTTPS. Serve the agent API over HTTPS.', 'storage'],
  ['failed', 'The backup was not started: a secure storage session could not be issued for it. Run the backup again.', 'storage'],
  ['failed', "The backup destination's key prefix is invalid. Edit the destination and save a valid prefix.", 'storage'],
  ['failed', 'This backup was started under a storage location this server cannot read. Start the backup again.', 'storage'],
  ['failed', 'The backup destination can no longer be used: destination config missing', 'storage'],
  ['failed', 'The target device no longer belongs to the organization that owns this backup destination.', 'configuration'],
  ['failed', 'This backup job has already finished or been cancelled.', 'configuration'],
  ['failed', 'This backup was queued by an earlier version of Breeze and can no longer be delivered. Start it again.', 'configuration'],
  ['failed', 'This backup command carries no usable backup destination reference. Start it again.', 'configuration'],
  ['failed', 'This backup command is not linked to a backup job. Start it again.', 'configuration'],
  ['failed', 'The backup destination changed provider after this backup was queued. Start it again.', 'configuration'],
  ['failed', 'The backup destination encryption settings changed after this backup was queued. Start it again.', 'configuration'],
  ['failed', "The destination's key prefix changed after this backup was scheduled. The next scheduled run will take a full backup under the new prefix.", 'configuration'],

  // Agent job errors.
  ['failed', 'failed to upload file to gcs: googleapi: Error 403: forbidden', 'storage'],
  ['failed', 'failed to upload file to azure: RESPONSE 403', 'storage'],
  ['failed', 'system state publish failed: put object: EOF', 'storage'],
  ['failed', 'layout manifest publish failed: put object: EOF', 'storage'],
  ['failed', 'resume check failed, refusing to guess whether snapshots/a was already published: EOF', 'storage'],
  ['failed', 'the interrupted snapshot this backup continued is already published, but its manifest could not be read', 'storage'],
  ['failed', 'write to local destination: no space left on device', 'storage'],
  // Local-path destination (agent/internal/backup/providers/local.go): a permission
  // error on the destination is storage, not the source files.
  ['failed', 'failed to create backup directory: mkdir /mnt/backups/x: permission denied', 'storage'],
  ['partial', '2 of 10 files failed to upload: failed to create destination file: open /mnt/backups/x/a: permission denied', 'storage'],
  ['failed', 'failed to close destination file: input/output error', 'storage'],
  ['failed', 'failed to store backup file: rename /mnt/backups/x/a.tmp: access is denied', 'storage'],
  ['partial', '1 of 5 files failed to upload: failed to stat source file: lstat C:\\a.pst: Access is denied.', 'source_access'],
  ['partial', '2 of 10 files failed to upload: failed to open source file: open C:\\a.pst: The process cannot access the file because it is being used by another process.', 'source_access'],
  ['failed', '10 of 10 files failed to upload: failed to upload file to s3: SignatureDoesNotMatch', 'storage'],
  ['failed', '4 file(s) could not be read during collection: open /srv/a: permission denied', 'source_access'],
  ['failed', 'VSS shadow copy could not be created, so every path was read from the live volume, not a point-in-time copy', 'source_access'],

  // The space Windows allows for shadow copies (agent/internal/backup/shadow_space.go): the lost copy, and the
  // warning, which must not change what a failure of another kind is called.
  ['failed', 'The VSS shadow copy of C: was lost during the backup, most likely because the space that Windows allows for shadow copies ran out (9.1 GB of 9.3 GB used at the last check). The backup stopped after 120 of 5000 files. To allow more space, run this in Command Prompt as administrator on the device: vssadmin resize shadowstorage /For=C: /On=C: /MaxSize=30GB', 'source_access'],
  ['failed', 'The VSS shadow copy of C: was lost during the backup because the space that Windows allows for shadow copies ran out (9.1 GB of 9.3 GB used at the last check). The backup stopped after 120 of 5000 files. To allow more space, run this in Command Prompt as administrator on the device: vssadmin resize shadowstorage /For=C: /On=C: /MaxSize=30GB', 'source_access'],
  ['failed', 'The VSS shadow copy of C: was lost during the backup because C: was too busy for Windows to make room for the copy in time. The backup stopped after 120 of 5000 files. Plan the backup for a time when C: is less busy', 'source_access'],
  ['failed', 'The VSS shadow copy of C: was lost during the backup because C: was full and Windows had no space left for the copy. The backup stopped after 120 of 5000 files. Free up space on C: before the next backup', 'source_access'],
  ['failed', 'The VSS shadow copy of C: was lost during the backup because Windows could not make more room for the copy on C:. The backup stopped after 120 of 5000 files. Check the free space on C: and the errors in the Windows System log', 'source_access'],
  ['failed', `backup stopped; ${SHADOW_SPACE_WARNING}`, 'cancelled'],
  ['failed', `something nobody has seen before; ${SHADOW_SPACE_WARNING}`, 'unknown'],
  ['completed', SHADOW_SPACE_WARNING, null],
  ['failed', 'backup stopped', 'cancelled'],
  ['failed', `backup stopped; ${REPARSE_FRAGMENT}`, 'cancelled'],
  // #13804: a run the agent's own stop ended (update, service stop, shutdown)
  // (agent/internal/sessionbroker/backup.go backupStoppedByAgentError).
  ['failed', 'backup stopped because the agent was updated or restarted; the next run continues from where this one stopped', 'cancelled'],
  // Hyper-V stops (agent/cmd/breeze-backup/exec_hyperv.go): a user stop is cancelled.
  ['failed', 'backup stopped: the Hyper-V export of VM "Accounting VM" was cancelled; the partial export was removed', 'cancelled'],
  ['failed', 'backup stopped: the Hyper-V restore of snapshot "hyperv-accounting-20261203" was cancelled; the partial download was removed', 'cancelled'],
  // A stop whose staging directory could not be removed yet is still a stop
  // (finishHypervStaging in exec_hyperv_guard.go adds the note, which never
  // quotes the removal error: "being used by another process" is source_access).
  ['failed', String.raw`backup stopped: the Hyper-V export of VM "Accounting VM" was cancelled; the partial export was removed (The staging directory C:\Windows\SystemTemp\breeze-hyperv-1234567890 could not be removed yet; the agent removes it when its backup component next starts.)`, 'cancelled'],
  ['failed', String.raw`backup stopped: the Hyper-V restore of snapshot "hyperv-accounting-20261203" was cancelled; the partial download was removed (The staging directory C:\Windows\SystemTemp\breeze-hyperv-restore-987654321 could not be removed yet; the agent removes it when its backup component next starts.)`, 'cancelled'],
  // A stop that also reports what the export left on the host
  // (hyperv.ExportLeftBehind.Notice) is still a stop.
  ['failed', 'backup stopped: the Hyper-V export of VM "Accounting VM" was cancelled; the partial export was removed. VM "Accounting VM" was saved for this backup and could not be started again, so it is still in the Saved state: start it in Hyper-V Manager. The Hyper-V export job of VM "Accounting VM" could not be confirmed stopped: no running export job was found, so it may have ended on its own. If Hyper-V Manager still shows the VM exporting, cancel the export there.', 'cancelled'],
  ['failed', 'backup stopped: the Hyper-V export of VM "Accounting VM" was cancelled before it started', 'cancelled'],
  // An ordinary export failure keeps its own (unrecognised) category when the
  // note is added: the note alone is no file-access failure.
  ['failed', String.raw`hyperv: export operation failed: C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe failed: exit status 1: Export-VM : The operation failed because the file was not found. (The staging directory C:\Windows\SystemTemp\breeze-hyperv-1234567890 could not be removed yet; the agent removes it when its backup component next starts.)`, 'unknown'],

  // Hyper-V staging volume (#13126): agent/cmd/breeze-backup/exec_hyperv_preflight.go
  // (refusals) and exec_hyperv_guard.go (live aborts), generated from the agent's
  // own format strings. Each carries the fixed staging_volume_low token.
  ['failed', String.raw`staging_volume_low: not enough free space for the Hyper-V export of VM "Accounting VM": C:\Windows\SystemTemp (volume C:\) needs about 76.5 GiB (41.0 GiB VM export, plus 35.5 GiB headroom) but has only 25.0 GiB free. Free up space on C:\, or set backup_staging_dir in agent.yaml to a directory on a volume with more room`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: not enough free space for the Hyper-V restore of snapshot "hyperv-accounting-20261203": C:\Windows\SystemTemp (volume C:\) needs about 117.5 GiB (41.0 GiB download + 41.0 GiB Import-VM copy, plus 35.5 GiB headroom) but has only 60.0 GiB free. Free up space on C:\, or set backup_staging_dir in agent.yaml to a directory on a volume with more room`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: refusing the Hyper-V export of VM "Accounting VM": its size cannot be read (The term 'Get-VHD' is not recognized as the name of a cmdlet) and staging is on the system volume C:\. Set backup_staging_dir in agent.yaml to a directory on another volume`, 'staging_volume_low'],
  // #13127 W02: no backup_staging_dir and no volume qualifies (exec_hyperv_staging.go),
  // one line listing each volume and its shortfall.
  ['failed', String.raw`staging_volume_low: no volume on this host can stage the Hyper-V export of VM "Accounting VM" (about 41.0 GiB): C:\ needs 35.5 GiB more; D:\ free space cannot be read; E:\ needs 2.0 GiB more. Free up space on one of them, or set backup_staging_dir in agent.yaml to a directory on a volume with more room`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: no volume on this host can stage the Hyper-V restore of snapshot "hyperv-accounting-20261203" (about 41.0 GiB): C:\ needs 60.0 GiB more. Free up space on one of them, or set backup_staging_dir in agent.yaml to a directory on a volume with more room`, 'staging_volume_low'],
  // "Access is denied." alone is source_access: the token must outrank it.
  ['failed', String.raw`staging_volume_low: refusing the Hyper-V export of VM "Accounting VM": free space on the system volume C:\ cannot be read (Access is denied.). Free up space on C:\, or set backup_staging_dir in agent.yaml to a directory on a volume with more room`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: the Hyper-V export of VM "Accounting VM" was stopped because free space on D:\ fell to 3.0 GiB, below the 25.0 GiB floor (staging in D:\Staging\breeze-hyperv-1234567890 needs about 41.0 GiB). The partial copy was removed. Free up space on D:\, or set backup_staging_dir in agent.yaml to a directory on a volume with more room`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: the Hyper-V restore of snapshot "hyperv-accounting-20261203" was stopped because free space on D:\ fell to 4.0 GiB, below the 25.0 GiB floor (staging in D:\Staging\breeze-hyperv-restore-987654321 needs about 41.0 GiB). The partial copy was removed. Free up space on D:\, or set backup_staging_dir in agent.yaml to a directory on a volume with more room`, 'staging_volume_low'],
  // A live abort whose staging directory could not be removed yet keeps its category.
  ['failed', String.raw`staging_volume_low: the Hyper-V export of VM "Accounting VM" was stopped because free space on D:\ fell to 3.0 GiB, below the 25.0 GiB floor (staging in D:\Staging\breeze-hyperv-1234567890). The partial copy was removed. Free up space on D:\, or set backup_staging_dir in agent.yaml to a directory on a volume with more room (The staging directory D:\Staging\breeze-hyperv-1234567890 could not be removed yet; the agent removes it when its backup component next starts.)`, 'staging_volume_low'],
  // A guard abort that also could not stop the export job keeps its category.
  ['failed', String.raw`staging_volume_low: the Hyper-V export of VM "Accounting VM" was stopped because free space on D:\ fell to 3.0 GiB, below the 25.0 GiB floor (staging in D:\Staging\breeze-hyperv-1234567890 needs about 41.0 GiB). The partial copy was removed. Free up space on D:\, or set backup_staging_dir in agent.yaml to a directory on a volume with more room. The Hyper-V export job of VM "Accounting VM" could not be stopped and may still be running: if Hyper-V Manager still shows the VM exporting, cancel the export there. (The staging directory D:\Staging\breeze-hyperv-1234567890 could not be removed yet; the agent removes it when its backup component next starts.)`, 'staging_volume_low'],
  // #13128 W03: the remedies name the policy's Staging location
  // (exec_hyperv_staging_policy.go hypervRemedyPolicy / hypervRemedyDefault).
  ['failed', String.raw`staging_volume_low: not enough free space for the Hyper-V export of VM "Accounting VM": D:\BreezeStaging (volume D:\) needs about 51.0 GiB (41.0 GiB VM export, plus 10.0 GiB headroom) but has only 5.0 GiB free. Free up space on D:\, or change the Staging location on this device's backup policy to a directory on a volume with more room`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: refusing the Hyper-V export of VM "Accounting VM": its size cannot be read (The term 'Get-VHD' is not recognized as the name of a cmdlet) and staging is on the system volume C:\. Change the Staging location on this device's backup policy to a directory on another volume`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: not enough free space for the Hyper-V export of VM "Accounting VM": C:\Windows\SystemTemp (volume C:\) needs about 76.5 GiB (41.0 GiB VM export, plus 35.5 GiB headroom) but has only 25.0 GiB free. Free up space on C:\, or set a Staging location on this device's backup policy (or backup_staging_dir in agent.yaml) to a directory on a volume with more room`, 'staging_volume_low'],
  // #13125 W05b: the Hyper-V checkpoint engine's refusals. The two
  // hyperv_checkpoint_* tokens are configuration; its space refusals reuse
  // staging_volume_low.
  ['failed', `hyperv_checkpoint_unsupported: VM "APP01" has 1 pass-through disk(s), which a checkpoint cannot include. Back it up with the export method, or back up that disk's data from inside the VM.`, 'configuration'],
  ['failed', `hyperv_checkpoint_unsupported: VM "APP01" has a shared virtual hard disk (shared VHDX or VHD Set), which checkpoint backups do not support yet. Back it up with the export method.`, 'configuration'],
  ['failed', `hyperv_checkpoint_unsupported: VM "APP01" takes part in Hyper-V Replica (replication mode Primary), which checkpoint backups do not support yet. Back it up with the export method.`, 'configuration'],
  ['failed', `hyperv_checkpoint_unsupported: checkpoints are disabled for VM "APP01". Enable production checkpoints for it in Hyper-V Manager, or back it up with the export method.`, 'configuration'],
  ['failed', `hyperv_checkpoint_unsupported: VM "APP01" is Paused; a checkpoint backup needs it Running or Off. Start or shut down the VM, or back it up with the export method.`, 'configuration'],
  ['failed', `hyperv_checkpoint_unsupported: VM "APP01" uses configuration version 5.0, which stores its configuration as XML; checkpoint backups need version 6.2 or later. Upgrade its configuration version, or back it up with the export method.`, 'configuration'],
  ['failed', `hyperv_checkpoint_unsupported: this backup destination cannot read a VM disk in place (*backup.LocalProvider); the checkpoint method never stages a local copy. Use the export method for this destination.`, 'configuration'],
  ['failed', `hyperv_checkpoint_unsupported: this backup was dispatched without a job id, so its snapshot could not be attested. Update the Breeze server, then try again.`, 'configuration'],
  ['failed', `hyperv_checkpoint_consistency: Hyper-V could not take an application-consistent (production) checkpoint of VM "APP01": The VM does not support production checkpoints. Check that the Hyper-V Volume Shadow Copy Requestor integration service is enabled for the VM and running in the guest. Or back it up with the export method.`, 'configuration'],
  ['failed', `hyperv_checkpoint_consistency: Hyper-V did not confirm that the checkpoint of VM "APP01" holds no saved memory, so it is not treated as a production checkpoint; it was deleted and nothing was uploaded.`, 'configuration'],
  // #13218: the export method's application-consistent refusals.
  ['failed', `hyperv: export operation failed: hyperv_export_consistency: Hyper-V could not take an application-consistent export of VM "APP01" because the guest could not be quiesced for a production checkpoint; no backup was taken. Check that the Hyper-V Volume Shadow Copy Requestor integration service (Backup) is enabled for the VM and running in the guest; in a Linux guest, install and start hv_vss_daemon (on Ubuntu, the linux-cloud-tools package for the running kernel). Or choose crash-consistent for this VM's backups. (hyperv: data-consistent export refused: Export-VM : Production checkpoints cannot be created for 'APP01'. Access is denied.)`, 'configuration'],
  // Hyper-V's refusal text as a Windows Server 2022 host reported it (PR #13533 lab check), wrapped.
  ['failed', `hyperv: export operation failed: hyperv_export_consistency: Hyper-V could not take an application-consistent export of VM "APP01" because it could not create an application-consistent checkpoint: the guest could not be quiesced; no backup was taken. Check that the Hyper-V Volume Shadow Copy Requestor integration service (Backup) is enabled for the VM and running in the guest; in a Linux guest, install and start hv_vss_daemon (on Ubuntu, the linux-cloud-tools package for the running kernel). Or choose crash-consistent for this VM's backups. (hyperv: data-consistent export refused: powershell.exe failed: exit status 1: Export-VM : 'APP01' failed to export. Failed to export virtual machine. Can not create an application consistent checkpoint. + CategoryInfo : NotSupported: (:) [Export-VM], VirtualizationException + FullyQualifiedErrorId : NotSupported,Microsoft.HyperV.PowerShell.Commands.ExportVM)`, 'configuration'],
  ['failed', `hyperv: export operation failed: hyperv_export_consistency: VM "APP01" is Saved: its guest is not running, so it cannot be quiesced, and its export would carry its saved state rather than a guest-quiesced disk image. An application-consistent backup needs the VM Running or Off. Start or shut down the VM, then retry. Or choose crash-consistent for this VM's backups.`, 'configuration'],
  ['failed', String.raw`hyperv: export operation failed: hyperv_export_consistency: the export of VM "APP01" holds the VM's saved memory (Virtual Machines\0A1B.VMRS (646197248 bytes)): Hyper-V captured its state instead of a guest-quiesced image, so it is not kept as an application-consistent backup.`, 'configuration'],
  ['failed', String.raw`staging_volume_low: not enough free space for the checkpoint backup of VM "APP01": D:\ (the volume holding its virtual disks) needs about 60.0 GiB (an estimated 25.0 GiB of changes while it uploads, plus 35.0 GiB headroom) but has only 20.0 GiB free. Free up space on D:\, or back this VM up with the export method.`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: refusing the checkpoint backup of VM "APP01": the write rate of its disks cannot be read and they are on the system volume C:\. Back this VM up with the export method.`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: not enough free space on D:\ to save the memory of VM "APP01" for a crash-consistent checkpoint (needs about 8.0 GiB). Free up space there, or back this VM up with the export method.`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: the checkpoint backup of VM "APP01" was stopped because free space on D:\ (the volume holding its virtual disks) fell to 3.0 GiB, below the 25.0 GiB floor. The backup checkpoint was deleted and its changes merged back into the VM's disks. Free up space on D:\, or back this VM up with the export method.`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: the checkpoint backup of VM "APP01" was stopped because free space on D:\ (the volume holding its virtual disks) fell to 3.0 GiB, below the 25.0 GiB floor. The backup checkpoint was deleted; Hyper-V is still merging its changes back into the VM's disks, which needs more space on D:\. Free up space there now.`, 'staging_volume_low'],
  ['failed', String.raw`staging_volume_low: the checkpoint backup of VM "APP01" was stopped because free space on D:\ (the volume holding its virtual disks) fell to 3.0 GiB, below the 25.0 GiB floor. The backup checkpoint "APP01 - Breeze backup" could not be deleted (Access is denied.); its disk keeps growing on D:\ until it is. The agent retries; you can also delete it in Hyper-V Manager.`, 'staging_volume_low'],
  // #13128 W03: a policy Staging location the helper cannot use is a
  // configuration failure (preparePolicyStagingDir), never staging_volume_low.
  ['failed', String.raw`invalid Hyper-V staging location "D:relative" on this device's backup policy: it is not a local path such as D:\BackupStaging. Change the Staging location on this device's backup policy to a local path such as D:\BackupStaging`, 'configuration'],
  ['failed', String.raw`the Hyper-V staging location "Q:\Staging" on this device's backup policy is not on a local fixed drive of this host (Q:\ is missing, removable or a network drive). Change the Staging location on this device's backup policy to a directory on a local fixed drive`, 'configuration'],
  ['failed', String.raw`cannot use the Hyper-V staging location "D:\Staging" on this device's backup policy: it is a link or reparse point. Change the Staging location on this device's backup policy, or replace the link with a folder`, 'configuration'],
  ['failed', String.raw`cannot use the Hyper-V staging location "D:\Staging" on this device's backup policy: it is not a folder. Change the Staging location on this device's backup policy`, 'configuration'],
  ['failed', String.raw`cannot use the Hyper-V staging location "D:\Shared" on this device's backup policy: the folder already exists and is not private to SYSTEM and Administrators (directory grants access to BUILTIN\Users). Change the Staging location on this device's backup policy to a folder that does not exist yet (the agent creates it private), or restrict this folder to SYSTEM and Administrators`, 'configuration'],
  ['failed', String.raw`cannot use the Hyper-V staging location "D:\Data\Staging" on this device's backup policy: the folder above it, "D:\Data", is not private to SYSTEM and Administrators (directory grants access to BUILTIN\Users), so another account could replace the staging folder. Change the Staging location on this device's backup policy to a folder directly under the drive root, or to one whose parent folders are restricted to SYSTEM and Administrators`, 'configuration'],
  ['failed', String.raw`cannot use the Hyper-V staging location "D:\Data\Staging" on this device's backup policy: the folder above it, "D:\Data", is a link or reparse point. Change the Staging location on this device's backup policy to a folder directly under the drive root, or to one whose parent folders are restricted to SYSTEM and Administrators`, 'configuration'],
  // "Access is denied." alone is source_access: the policy wording must outrank it.
  ['failed', String.raw`cannot use the Hyper-V staging location "D:\Staging" on this device's backup policy: it does not exist and could not be created (mkdir D:\Staging: Access is denied.). Change the Staging location on this device's backup policy, or create the folder on this host`, 'configuration'],
  // #13128 W03: the server refuses a staging location for a helper too old to
  // honour it (apps/api backupWriteHelperGate.ts): an agent update fixes it.
  ['failed', "Update the Breeze agent on this device, then try again. This device's backup policy sets a Hyper-V staging location, and the backup component on this device does not support it yet, so it would stage on the system drive instead.", 'agent'],
  // Without the token a full disk is not this category: an Export-VM error is
  // unrecognised, and a destination that is full stays storage.
  ['failed', 'Export-VM : There is not enough space on the disk', 'unknown'],
  ['failed', 'write to local destination: no space left on device', 'storage'],
  // The token is a word, not a substring of another identifier.
  ['failed', 'not_staging_volume_low_at_all', 'unknown'],

  // Server-side faults with no operator-facing bucket: raw text is the honest answer.
  ['failed', 'Unknown error', 'unknown'],
  ['failed', 'Failed to create backup job', 'unknown'],
  ['failed', 'Failed to enqueue backup dispatch: Connection is closed.', 'unknown'],
  ['failed', 'Backup dispatch aborted; the backup_run target never reached the agent: deadlock detected', 'unknown'],
  ['failed', 'Failed to send backup_run command to agent (dispatch outcome held)', 'unknown'],
  ['failed', 'Partial dispatch: 1 target(s) failed to send (system_image)', 'unknown'],

  // Status fallbacks.
  ['partial', 'nothing a rule recognises', 'source_access'],
  ['completed_with_errors', null, 'source_access'],
  ['cancelled', null, 'cancelled'],
  ['cancelled', `${REAPER} Device went offline during backup`, 'cancelled'],
  ['pending', 'Agent not connected', null],
];

describe('classifyBackupFailure (#11027)', () => {
  it('declares the ten categories the UI has copy for', () => {
    expect([...BACKUP_FAILURE_CATEGORIES]).toEqual([
      'device_offline', 'timeout', 'storage', 'staging_volume_low', 'device_disk_low', 'agent', 'configuration', 'source_access', 'cancelled', 'unknown',
    ]);
  });

  it.each(BINDING_CORPUS)('classifies the production message corpus: %s / %s', (status, errorLog, expected) => {
    expect(classifyBackupFailure({ status, errorLog })).toBe(expected);
  });

  it.each(WRITER_CORPUS)('classifies every message a writer can produce: %s / %s', (status, errorLog, expected) => {
    expect(classifyBackupFailure({ status, errorLog })).toBe(expected);
  });

  describe('last line decides', () => {
    it('lets a reaper line outrank the dispatch note before it', () => {
      expect(classifyBackupFailure({
        status: 'failed',
        errorLog: `Partial dispatch: 1 target(s) failed to send (system_image)\n${REAPER} Device went offline during backup`,
      })).toBe('device_offline');
    });

    it('lets a reaper offline line outrank an earlier storage error', () => {
      expect(classifyBackupFailure({
        status: 'failed',
        errorLog: `failed to upload file to s3: SlowDown\n${REAPER} Device went offline during backup`,
      })).toBe('device_offline');
    });

    it('lets a lower-priority last line outrank a higher-priority earlier line', () => {
      // device_offline is tried before agent within a line, but only within one.
      expect(classifyBackupFailure({
        status: 'failed',
        errorLog: 'Agent not connected\nbackup helper exited unexpectedly',
      })).toBe('agent');
    });

    it('falls back to an earlier line when the last one matches nothing', () => {
      expect(classifyBackupFailure({
        status: 'failed',
        errorLog: 'backup helper exited unexpectedly\nsomething nobody has seen before',
      })).toBe('agent');
    });

    it('ignores blank lines and CRLF line endings', () => {
      expect(classifyBackupFailure({
        status: 'failed',
        errorLog: 'failed to upload file to s3: SlowDown\r\nbackup helper exited unexpectedly\r\n\r\n',
      })).toBe('agent');
    });
  });

  describe('within a line', () => {
    it('lets the failing error of an "error; warning" join outrank a VSS warning', () => {
      expect(classifyBackupFailure({
        status: 'failed',
        errorLog: 'failed to upload file to s3: SlowDown; VSS shadow copy could not be created, so every path was read from the live volume',
      })).toBe('storage');
    });

    it('strips every leading tag and the reconcile prefix before matching', () => {
      expect(classifyBackupFailure({
        status: 'failed',
        errorLog: '[reconciled-from-storage] prior failure: [stale-backup-reaper] Device went offline during backup',
      })).toBe('device_offline');
    });

    it('does not read a storage transfer timeout as a backup timeout', () => {
      expect(classifyBackupFailure({
        status: 'failed',
        errorLog: 'failed to upload file to s3: dial tcp: connection timed out',
      })).toBe('storage');
    });
  });

  describe('reparse fragment', () => {
    it('reparse fragment alone on completed_with_errors is source_access', () => {
      expect(classifyBackupFailure({ status: 'completed_with_errors', errorLog: REPARSE_FRAGMENT })).toBe('source_access');
    });

    it('does not let text inside the reparse fragment classify a failed run', () => {
      // The fragment carries "Access is denied." but skipping is by design.
      expect(classifyBackupFailure({ status: 'failed', errorLog: REPARSE_FRAGMENT })).toBe('unknown');
    });

    it('classifies the real error beside the fragment', () => {
      expect(classifyBackupFailure({
        status: 'failed',
        errorLog: `backup helper exited unexpectedly; ${REPARSE_FRAGMENT}`,
      })).toBe('agent');
    });
  });

  it('treats undefined errorLog like null', () => {
    expect(classifyBackupFailure({ status: 'failed', errorLog: undefined })).toBe('unknown');
  });
});

// #11768: the finer cause under a category. Strings below are verbatim
// error_log values seen in production (paths shortened) plus the two forms the
// agent-side change (#11765) will write: an optional " (<S3Code>)" suffix and a
// run-level "backup destination refused every request: ..." line.
const REPARSE_NOTE =
  '42 reparse point(s) were not backed up (junctions and mount points are skipped, not followed; 42 other): C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps';

type CauseRow = [
  errorLog: string,
  category: BackupFailureCategory,
  cause: BackupFailureCause | null,
];

const CAUSE_CORPUS: CauseRow[] = [
  ['system state publish failed: upload system state artifact registry/SYSTEM: storage session: storage answered status 403', 'storage', 'storage_access_denied'],
  ['file upload failed: storage session: storage answered status 404', 'storage', 'storage_not_found'],
  ['storage session: storage answered status 401', 'storage', 'storage_access_denied'],
  ['system state publish failed: upload system state artifact registry/SOFTWARE: storage session: multipart:create failed with status 502 after 4 attempts', 'storage', 'storage_operation_failed'],
  [`failed to upload snapshot manifest: storage session: multipart:create failed with status 502 after 4 attempts; ${REPARSE_NOTE}`, 'storage', 'storage_operation_failed'],
  ['storage session: storage answered status 503', 'storage', 'storage_operation_failed'],
  ['could not ask to continue interrupted snapshot: storage session: renew rejected with status 410', 'storage', 'storage_session_expired'],
  ['session is no longer usable: the control plane kept rate limiting', 'storage', 'storage_session_expired'],
  // #13541 wording: one unbroken throttled stretch, not a lifetime sum.
  ['file upload failed: storage session: session is no longer usable: the control plane kept rate limiting this session: 15m0s spent waiting with no call admitted (limit 15m0s)', 'storage', 'storage_session_expired'],
  ['backup helper exited unexpectedly', 'agent', 'helper_stopped'],
  ['agent closed the backup helper session (keepalive timeout: no reply from the helper for 1m0s)', 'agent', 'helper_stopped'],
  // #13804: the agent stopped the helper itself; not an agent problem. The
  // crash text above keeps helper_stopped, so older agents classify as before.
  ['backup stopped because the agent was updated or restarted; the next run continues from where this one stopped', 'cancelled', 'agent_restarted'],
  [`backup stopped because the agent was updated or restarted; the next run continues from where this one stopped; ${REPARSE_NOTE}`, 'cancelled', 'agent_restarted'],
  // The shadow copy went away under the backup (agent/internal/backup/shadow_space.go): its own cause, because
  // the plain category reads as if single files were locked.
  ['The VSS shadow copy of S: was lost during the backup because the space that Windows allows for shadow copies ran out (180.1 MB of 320.0 MB used at the last check). The backup stopped after 18 of 30 files. To allow more space, run this in Command Prompt as administrator on the device: vssadmin resize shadowstorage /For=S: /On=S: /MaxSize=7GB', 'source_access', 'shadow_copy_lost'],
  [`The VSS shadow copy of S: was lost during the backup because S: was full and Windows had no space left for the copy. The backup stopped after 0 of 6 files. Free up space on S: before the next backup; ${REPARSE_NOTE}`, 'source_access', 'shadow_copy_lost'],
  // A copy that was never made is another problem, and a note behind another failure does not name it.
  ['VSS shadow copy could not be created, so every path was read from the live volume, not a point-in-time copy', 'source_access', null],
  ['failed to upload snapshot manifest: storage session: storage answered status 403; The VSS shadow copy of S: was lost during the backup', 'storage', 'storage_access_denied'],
  ['file upload failed: storage session: storage answered status 418; The VSS shadow copy of S: was lost during the backup', 'storage', null],
  // A plain user stop stays a cancel with no cause.
  ['backup stopped', 'cancelled', null],
  ['backup run never started: the backup helper session ended while the run was queued (keepalive timeout: no reply from the helper for 1m0s); it had already been re-sent to a new helper 2 times', 'agent', 'never_started'],
  ['backup run never started: the agent stopped the backup helper while the run was queued', 'agent', 'never_started'],
  // The re-send's own failure can quote the helper-stopped text; the run still never started.
  ['backup run never started: the backup helper session ended while the run was queued, and re-sending it to a new helper failed: backup helper exited unexpectedly', 'agent', 'never_started'],
  ['context canceled', 'unknown', 'run_cancelled_on_device'],
  ['[stale-backup-reaper] Backup dispatch never completed', 'timeout', 'never_started'],
  ['[stale-backup-reaper] Backup stalled: no progress reported for 15 minutes', 'timeout', 'no_agent_signal'],
  // #11766 wording: names the missing signal and when it was last recorded.
  ['[stale-backup-reaper] Backup stalled: no agent signal since 2026-11-11T09:44:00.000Z (limit 15m)', 'timeout', 'no_agent_signal'],
  ['[stale-backup-reaper] Backup stalled: no agent signal since 2026-11-11T09:44:00.000Z, and none in the 15m since the server could record signals again (limit 15m)', 'timeout', 'no_agent_signal'],
  // No cause: category-only rows stay as they were.
  ['[stale-backup-reaper] Device went offline during backup', 'device_offline', null],
  ['Agent not connected', 'device_offline', null],
  ['something nobody has seen before', 'unknown', null],
  // #11765 forms: the S3 code outranks the status, an unknown code falls back to it.
  ['storage session: storage answered status 403 (AccessDenied)', 'storage', 'storage_access_denied'],
  ['storage session: storage answered status 403 (InvalidAccessKeyId)', 'storage', 'storage_access_denied'],
  ['storage session: storage answered status 403 (SignatureDoesNotMatch)', 'storage', 'storage_access_denied'],
  ['storage session: storage answered status 403 (AccountProblem)', 'storage', 'storage_access_denied'],
  ['storage session: storage answered status 403 (AllAccessDisabled)', 'storage', 'storage_access_denied'],
  ['storage session: storage answered status 404 (NoSuchBucket)', 'storage', 'storage_not_found'],
  ['storage session: storage answered status 404 (NoSuchKey)', 'storage', 'storage_not_found'],
  ['storage session: storage answered status 404 (NoSuchUpload)', 'storage', 'storage_not_found'],
  ['storage session: storage answered status 403 (RequestTimeTooSkewed)', 'storage', 'storage_clock_skew'],
  ['storage session: storage answered status 403 (SomethingNew)', 'storage', 'storage_access_denied'],
  ['storage session: storage answered status 500 (InternalError)', 'storage', 'storage_operation_failed'],
  ['storage session: storage answered status 404 (AccessDenied)', 'storage', 'storage_access_denied'],
  ['backup destination refused every request: storage answered status 403 (AccessDenied)', 'storage', 'storage_access_denied'],
  ['backup destination refused every request: storage answered status 404 (NoSuchBucket)', 'storage', 'storage_not_found'],
  ['backup destination refused every request: storage answered status 403', 'storage', 'storage_access_denied'],
  // #12623: the agent's fixed cap token outranks the code and status beside it.
  ['storage session: storage answered status 403 (AccessDenied, provider_cap_exceeded)', 'storage', 'storage_cap_exceeded'],
  ['storage session: storage answered status 403 (provider_cap_exceeded)', 'storage', 'storage_cap_exceeded'],
  ['backup destination refused every request: storage answered status 403 (AccessDenied, provider_cap_exceeded)', 'storage', 'storage_cap_exceeded'],
  ['storage session: storage answered status 403 (QuotaExceeded, provider_cap_exceeded)', 'storage', 'storage_cap_exceeded'],
  ['3 of 9 files failed to upload: storage session: storage answered status 403 (AccessDenied, provider_cap_exceeded); VSS warning: x', 'storage', 'storage_cap_exceeded'],
  // An agent that sends no token classifies as it always did.
  ['storage session: storage answered status 403 (QuotaExceeded)', 'storage', 'storage_access_denied'],
  // A reason token this API does not know reads as the code beside it.
  ['storage session: storage answered status 403 (AccessDenied, some_future_reason)', 'storage', 'storage_access_denied'],
  // The words count only inside the store's answer, never in a file name.
  ['failed to upload file to C:\\x\\provider_cap_exceeded.txt: storage session: storage answered status 403 (AccessDenied)', 'storage', 'storage_access_denied'],
  // Breeze API refusals are not the customer's bucket: no destination cause.
  ['storage session: mint refused with status 403', 'storage', null],
  ['storage session: renew refused with status 404', 'storage', null],
  ['storage session: renew rejected with status 403', 'storage', null],
  // A status the store gave that says nothing specific.
  ['storage session: storage answered status 409', 'storage', null],
];

describe('classifyBackupFailureDetail (#11768)', () => {
  it.each(CAUSE_CORPUS)('%s', (errorLog, category, cause) => {
    expect(classifyBackupFailureDetail({ status: 'failed', errorLog })).toEqual({ category, cause });
  });

  it('keeps classifyBackupFailure identical to the detail category', () => {
    for (const [errorLog, category] of CAUSE_CORPUS) {
      expect(classifyBackupFailure({ status: 'failed', errorLog })).toBe(category);
    }
  });

  it('has no cause when nothing failed or the run was cancelled', () => {
    expect(classifyBackupFailureDetail({ status: 'completed', errorLog: 'backup helper exited unexpectedly' }))
      .toEqual({ category: null, cause: null });
    expect(classifyBackupFailureDetail({ status: 'cancelled', errorLog: 'context canceled' }))
      .toEqual({ category: 'cancelled', cause: null });
  });

  it('reads the cause from the terminal line, not an earlier note', () => {
    expect(classifyBackupFailureDetail({
      status: 'failed',
      errorLog: 'storage session: storage answered status 403\n[stale-backup-reaper] Device went offline during backup',
    })).toEqual({ category: 'device_offline', cause: null });
  });

  it('does not take a cause from text inside the reparse fragment', () => {
    expect(classifyBackupFailureDetail({ status: 'failed', errorLog: REPARSE_NOTE }))
      .toEqual({ category: 'unknown', cause: null });
  });

  it('gives a partial run no cause', () => {
    expect(classifyBackupFailureDetail({ status: 'completed_with_errors', errorLog: '3 files could not be read' }))
      .toEqual({ category: 'source_access', cause: null });
  });
});

