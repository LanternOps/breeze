/**
 * What one backup selection is, for the server parts that ask "is this a run
 * of the same selection": the job deduplication (backupJobCreation.ts),
 * backups in parts (backupSeedContinuation.ts) and retention
 * (jobs/backupRetention.ts).
 *
 * Leaf module: imports no policy resolver. Which policies apply to a device is
 * read by services/backupSelectionPolicies.ts.
 */
import { sql } from 'drizzle-orm';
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

type BackupTarget = { mode: 'mssql'; instance: string; database: string } | { mode: 'hyperv'; vmName: string };

/** The run of a policy's selection that a snapshot comes from. */
export type SnapshotSelection = Omit<SelectionIdentity, 'orgId' | 'featureLinkId'> & {
  featureLinkId: string;
  backupMode: BackupMode | null;
  /** SQL Server and Hyper-V: a selection covers several, each with its own backups. */
  target: BackupTarget | null;
};

/** The columns `snapshotSelection` decides by, for a query that joins the snapshot's job. */
export const snapshotSelectionColumns = () => ({
  deviceId: backupSnapshots.deviceId,
  configId: backupSnapshots.configId,
  jobConfigId: backupJobs.configId,
  featureLinkId: backupJobs.featureLinkId,
  backupMode: backupJobs.backupMode,
  onDemand: isOnDemandTarget(),
  snapshotBackupType: sql<string | null>`${backupSnapshots.backupType}`,
  jobBackupType: sql<string | null>`${backupJobs.backupType}`,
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
  deviceId: string; configId: string | null; jobConfigId: string; featureLinkId: string | null; backupMode: BackupMode | null;
  onDemand: boolean; snapshotBackupType: string | null; jobBackupType: string | null; contents: SnapshotContents | null;
};

/**
 * The selection a snapshot is a backup of, or null when it is not a run of a
 * policy's selection (started by hand for one database or machine, no policy
 * link, or a link deleted since) or does not say which one.
 *
 * SQL Server and Hyper-V run one job per database or machine, and only the
 * first of them carries the mode, so the mode comes from what the snapshot says
 * it holds. Without that it is not known what the snapshot is a backup of.
 *
 * Of the SQL Server backups only a full one is a backup of its database by
 * itself. A differential or log backup is restored on top of others.
 */
export function snapshotSelection(row: SnapshotSelectionRow): SnapshotSelection | null {
  const { deviceId, configId, featureLinkId, backupMode, contents } = row;
  if (!featureLinkId || !configId || configId !== row.jobConfigId || row.onDemand) return null;
  const selection = { deviceId, configId, featureLinkId };
  const target = targetOf(contents);
  if (target) {
    return backupMode === null || backupMode === target.mode ? { ...selection, backupMode: target.mode, target } : null;
  }
  const holdsTarget = [row.snapshotBackupType, row.jobBackupType].some(type => type === 'database' || type === 'application');
  if (contents || holdsTarget || backupMode === 'mssql' || backupMode === 'hyperv') return null;
  return { ...selection, backupMode: backupMode ?? null, target: null };
}

function targetOf(contents: SnapshotContents | null): BackupTarget | null {
  if (!contents) return null;
  const { kind, instance, database, subtype, vmName } = contents;
  if (kind === 'mssql_database' || kind === 'mssql_backup') {
    return subtype === 'full' && instance && database ? { mode: 'mssql', instance, database } : null;
  }
  return isHypervBackupKind(kind) && vmName ? { mode: 'hyperv', vmName } : null;
}

/** Equal for two snapshots exactly when they are backups of the same selection and target. */
export function selectionKey({ deviceId, configId, featureLinkId, backupMode, target }: SnapshotSelection): string {
  const names = target?.mode === 'mssql' ? [target.instance, target.database] : target ? [target.vmName] : [];
  return JSON.stringify([deviceId, configId, featureLinkId, backupMode, ...names]);
}

/** The policy in force for a device's backups, as the resolvers return it. */
export type BackupPolicyInForce = {
  featureLinkId: string;
  configId: string | null;
  selectionSpecs: Array<{ backupMode: BackupMode; targets: Record<string, unknown> }> | null;
  selectionError: string | null;
  settings: { backupMode: BackupMode; targets: unknown } | null;
};

type PolicySelection = Pick<SnapshotSelection, 'configId' | 'featureLinkId' | 'backupMode'> & { target?: BackupTarget | null };

/** Whether the policy in force runs this selection (and still covers its target). */
export function policyRunsSelection(policy: BackupPolicyInForce | null, selection: PolicySelection): boolean {
  if (!policy || policy.featureLinkId !== selection.featureLinkId || policy.configId !== selection.configId || policy.selectionError) return false;
  const { backupMode, target } = selection;
  const spec = policy.selectionSpecs?.find(item => item.backupMode === backupMode);
  // A job of a policy without a profile carries no mode.
  if (!target) return backupMode ? !!spec : !policy.selectionSpecs;
  if (!policy.selectionSpecs && policy.settings?.backupMode !== backupMode) return false;
  if (policy.selectionSpecs && !spec) return false;
  const targets = (spec?.targets ?? policy.settings?.targets ?? {}) as { excludeDatabases?: unknown; excludeVms?: unknown };
  const [excluded, name] = target.mode === 'mssql' ? [targets.excludeDatabases, target.database] : [targets.excludeVms, target.vmName];
  return !(Array.isArray(excluded) && excluded.includes(name));
}

/** The selection's own policy is in force, but its profile or destination cannot be resolved now. That is a fault to repair, not a change of policy. */
export function policyUnresolved(policy: BackupPolicyInForce | null, selection: { featureLinkId: string | null }): boolean {
  return policy?.featureLinkId === selection.featureLinkId && !!(policy?.selectionError || !policy?.configId);
}
