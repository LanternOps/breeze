// Which restore points can become a virtual machine. One answer for the
// restore routes, the AI tools and the restore wizard.
//
// Both VM engines place the files of a backup on the disk of a new machine, so
// the backup has to hold the files of a machine. A SQL Server backup holds a
// database, and a Hyper-V export holds a machine that Hyper-V imports itself
// (it is restored on the Hyper-V tab).
//
// The Hyper-V engine (restore as a VM, instant boot) writes a Windows disk; a
// backup of another platform is left to the rebuild engine, which checks the
// platform itself. The recorded disk layout says the platform; a file backup
// records none, and there the system of the device decides, as long as the device
// was not set up again since. Neither known: allowed.

export const SNAPSHOT_NOT_VM_RESTORABLE = 'snapshot_not_vm_restorable';

export type VmRestoreRefusalReason = 'database' | 'virtual_machine' | 'system_state' | 'platform';

export type VmRestoreSource = {
  /** backup_snapshots.backup_type; absent on older rows, which are file backups. */
  backupType?: string | null;
  /** metadata.backupKind, written by the SQL Server and Hyper-V backups. */
  backupKind?: string | null;
  /** Platform of the recorded disk layout; null when the run recorded none. */
  layoutPlatform?: string | null;
  /** System recorded with the backup, else devices.os_type of its device; null when neither is known. */
  deviceOs?: string | null;
  /** A system image run without the whole machine: disk layout and system state, no files. */
  systemStateOnly?: boolean;
};

export type VmRestoreRefusal = {
  code: typeof SNAPSHOT_NOT_VM_RESTORABLE;
  reason: VmRestoreRefusalReason;
  error: string;
};

const MESSAGES: Record<VmRestoreRefusalReason, string> = {
  database: 'A SQL Server backup holds a database, not a machine. Restore it as a SQL Server database.',
  virtual_machine: 'This backup is a Hyper-V virtual machine already. Restore it as a Hyper-V virtual machine.',
  system_state: 'This backup holds the system state, not the files of the machine. Choose a backup of the whole machine or of its files.',
  platform: 'This backup is not of a Windows system. The rebuild engine takes a backup of the whole Linux machine; files alone cannot become a machine.',
};

const VM_KINDS = new Set(['hyperv_export', 'hyperv_checkpoint']);
const DATABASE_KINDS = new Set(['mssql_database', 'mssql_backup']);

function refusalReason(source: VmRestoreSource, engine: 'hyperv' | 'rebuild'): VmRestoreRefusalReason | null {
  const kind = source.backupKind ?? '';
  if (source.backupType === 'database' || DATABASE_KINDS.has(kind)) return 'database';
  if (source.backupType === 'application' || VM_KINDS.has(kind)) return 'virtual_machine';
  if (source.systemStateOnly) return 'system_state';
  const platform = source.layoutPlatform || source.deviceOs;
  if (engine === 'hyperv' && platform && platform !== 'windows') return 'platform';
  return null;
}

/** Why this backup cannot become a virtual machine with this engine, or null when it can. */
export function vmRestoreRefusal(source: VmRestoreSource, engine: 'hyperv' | 'rebuild'): VmRestoreRefusal | null {
  const reason = refusalReason(source, engine);
  return reason && { code: SNAPSHOT_NOT_VM_RESTORABLE, reason, error: MESSAGES[reason] };
}
