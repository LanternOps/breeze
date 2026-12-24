/** What a backup job stores, in the terms the job list shows. */
export type BackupJobKind = 'file' | 'system_image' | 'system_state' | 'mssql' | 'hyperv';

// A job without a mode carries only the type of what it stored.
const KIND_OF_TYPE: Record<string, BackupJobKind> = {
  file: 'file',
  system_image: 'system_image',
  database: 'mssql',
  application: 'hyperv',
};

export function backupJobKind(job: {
  backupMode: string | null;
  backupType: string | null;
  modeTargets: unknown;
}): BackupJobKind {
  switch (job.backupMode) {
    case 'file':
    case 'mssql':
    case 'hyperv':
      return job.backupMode;
    case 'system_image': {
      // One mode covers both: a selection of the whole machine and one of its
      // system state alone.
      const targets = (job.modeTargets ?? {}) as { wholeMachine?: unknown; includeSystemState?: unknown };
      return targets.includeSystemState === true && targets.wholeMachine !== true ? 'system_state' : 'system_image';
    }
    default:
      return KIND_OF_TYPE[job.backupType ?? 'file'] ?? 'file';
  }
}
