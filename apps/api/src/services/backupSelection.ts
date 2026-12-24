/**
 * What a job and a snapshot are a backup of.
 *
 * `SelectionIdentity` is what jobs are deduplicated by (backupJobCreation.ts).
 * `SnapshotSelection` is what retention compares snapshots by
 * (jobs/backupRetention.ts): the device, the destination, the mode, and the
 * database or virtual machine, whichever policy made the backup. A policy that
 * is replaced by another one, or changes from a custom selection to a profile,
 * goes on with the same backups.
 *
 * Leaf module: imports no policy resolver. Which policies apply to a device is
 * read by services/backupSelectionPolicies.ts.
 */
import { sql, type SQL } from 'drizzle-orm';
import { isHypervBackupKind, type BackupMode } from '@breeze/shared';
import { backupJobs, backupSnapshots } from '../db/schema';

export type SelectionIdentity = {
  orgId: string;
  deviceId: string;
  configId: string;
  featureLinkId: string | null;
  backupMode?: BackupMode | null;
};

/** A backup of one database or machine started by hand (ON_DEMAND_BACKUP_TARGETS). */
export const isOnDemandTarget = () => sql<boolean>`(${backupJobs.modeTargets} -> 'onDemand' IS NOT NULL)`;

export type SnapshotSelection = { deviceId: string; configId: string } & (
  | { backupMode: 'file' | 'system_image' }
  | { backupMode: 'mssql'; instance: string; database: string }
  | { backupMode: 'hyperv'; vmName: string }
);

/** The columns `snapshotSelection` decides by, for a query that joins the snapshot's job. */
export const snapshotSelectionColumns = () => ({
  deviceId: backupSnapshots.deviceId,
  configId: backupSnapshots.configId,
  jobConfigId: backupJobs.configId,
  backupMode: backupJobs.backupMode,
  onDemand: isOnDemandTarget(),
  snapshotBackupType: sql<string | null>`${backupSnapshots.backupType}`,
  jobBackupType: sql<string | null>`${backupJobs.backupType}`,
  hasSystemState: sql<boolean>`(${backupSnapshots.systemStateManifest} is not null or ${backupSnapshots.layoutManifest} is not null)`,
  contents: sql<SnapshotContents | null>`case when ${backupSnapshots.metadata} ? 'backupKind' then jsonb_build_object(
    'kind', ${backupSnapshots.metadata}->>'backupKind',
    'instance', coalesce(nullif(${backupSnapshots.metadata}->>'instance', ''), ${backupSnapshots.metadata}->>'instanceName'),
    'database', coalesce(nullif(${backupSnapshots.metadata}->>'database', ''), ${backupSnapshots.metadata}->>'databaseName'),
    'subtype', coalesce(nullif(${backupSnapshots.metadata}->>'backupSubtype', ''), ${backupSnapshots.metadata}->>'mssqlBackupType'),
    'vmName', ${backupSnapshots.metadata}->>'vmName') end`,
});

type SnapshotContents = {
  kind: string | null; instance: string | null; database: string | null; subtype: string | null; vmName: string | null;
};

export type SnapshotSelectionRow = {
  deviceId: string; configId: string | null; jobConfigId: string; backupMode: BackupMode | null; onDemand: boolean;
  snapshotBackupType: string | null; jobBackupType: string | null; hasSystemState: boolean; contents: SnapshotContents | null;
};

/**
 * The selection a snapshot is a backup of, or null when it was started by hand
 * for one database or machine, or does not say what it holds.
 *
 * The job does not always carry the mode. A policy without a profile records
 * none, and SQL Server and Hyper-V run one job per database or machine of which
 * only the first has it. The snapshot then tells what it is.
 *
 * Of the SQL Server backups only a full one is a backup of its database by
 * itself. A differential or log backup is restored on top of others.
 */
export function snapshotSelection(row: SnapshotSelectionRow): SnapshotSelection | null {
  const { deviceId, configId, contents } = row;
  if (!configId || configId !== row.jobConfigId || row.onDemand) return null;
  const selection = contents ? targetOf(contents) : withoutTarget(row);
  if (!selection || (row.backupMode && row.backupMode !== selection.backupMode)) return null;
  return { deviceId, configId, ...selection };
}

function targetOf({ kind, instance, database, subtype, vmName }: SnapshotContents) {
  if (kind === 'mssql_database' || kind === 'mssql_backup') {
    return subtype === 'full' && instance && database ? { backupMode: 'mssql' as const, instance, database } : null;
  }
  return isHypervBackupKind(kind) && vmName ? { backupMode: 'hyperv' as const, vmName } : null;
}

function withoutTarget(row: SnapshotSelectionRow) {
  const types = [row.snapshotBackupType, row.jobBackupType];
  if (types.includes('database') || types.includes('application')) return null;
  // Without a mode on the job the snapshot of a system image is typed 'file'.
  const image = row.backupMode ? row.backupMode === 'system_image' : types.includes('system_image') || row.hasSystemState;
  return { backupMode: image ? 'system_image' as const : 'file' as const };
}

/** Equal for two snapshots exactly when they are backups of the same selection. */
export function selectionKey(selection: SnapshotSelection): string {
  const { deviceId, configId, backupMode } = selection;
  const names = selection.backupMode === 'mssql' ? [selection.instance, selection.database]
    : selection.backupMode === 'hyperv' ? [selection.vmName] : [];
  return JSON.stringify([deviceId, configId, backupMode, ...names]);
}

/** What a backup policy says now, for the question whether it covers a selection. */
export type BackupPolicyContents = {
  /** Its destination, or the organization's default one; null when none can be resolved. */
  configId: string | null;
  profileId: string | null;
  /** The profile's modes as stored; null when the profile cannot be read. */
  profileSelections: unknown;
  /** The mode and targets of a policy without a profile. */
  settings: { backupMode: BackupMode; targets: unknown } | null;
};

/**
 * Whether the policy backs this selection up. A profile or destination that
 * cannot be read is a fault to repair and not a change of policy, so it does
 * not take a selection away. A mode that is off, or a name that is left out,
 * does.
 */
export function policyCoversSelection(policy: BackupPolicyContents, selection: SnapshotSelection): boolean {
  if (policy.configId && policy.configId !== selection.configId) return false;
  let targets: unknown;
  if (policy.profileId) {
    const modes = asObject(policy.profileSelections);
    if (!modes) return true;
    targets = modes[selection.backupMode];
    if (asObject(targets)?.enabled !== true) return false;
  } else {
    if ((policy.settings?.backupMode ?? 'file') !== selection.backupMode) return false;
    targets = policy.settings?.targets;
  }
  const { excludeDatabases, excludeVms } = asObject(targets) ?? {};
  const leftOut = (names: unknown, name: string) => Array.isArray(names) && names.includes(name);
  return !(selection.backupMode === 'mssql' && leftOut(excludeDatabases, selection.database))
    && !(selection.backupMode === 'hyperv' && leftOut(excludeVms, selection.vmName));
}

const asObject = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/**
 * The mark of a snapshot that is still there only because it is the newest
 * complete backup of its selection. The ordinary rule would have removed it,
 * so everything that rule decides from then on leaves it out: the last restore
 * point, the version count, and what replaces a part of a large backup.
 * Without the mark a kept backup would decide, in a later run, that another
 * one may go.
 *
 * It lives beside the other retention facts in the snapshot's metadata.
 */
const KEPT = 'newestCompleteSince';

export function keptAsNewestCompleteSql(alias = 'backup_snapshots'): SQL<boolean> {
  return sql<boolean>`coalesce(${sql.identifier(alias)}.metadata->'snapshotProtection' ? ${KEPT}::text, false)`;
}

/** The snapshot's metadata with the mark set. */
export function markedAsNewestCompleteSql(): SQL {
  const object = (value: SQL) => sql`case when jsonb_typeof(${value}) = 'object' then ${value} else '{}'::jsonb end`;
  const metadata = sql`${backupSnapshots.metadata}`;
  return sql`${object(metadata)} || jsonb_build_object('snapshotProtection',
    ${object(sql`${metadata}->'snapshotProtection'`)} || jsonb_build_object(${KEPT}::text, now()))`;
}
