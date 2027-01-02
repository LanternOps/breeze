import { isPrivateCheckpoint, PRIVATE_CHECKPOINT } from '../../services/backupSeedProtection';
import { and, desc, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { isDeepStrictEqual } from 'node:util';
import { db, hasDbAccessContext, withSystemDbAccessContext, withSystemDbAccessContextIsolated } from '../../db';
import { reportBackupDbFallback } from './dbFallbackReport';
import {
  backupJobs as backupJobsTable,
  backupSnapshots as backupSnapshotsTable,
  backupVerifications as backupVerificationsTable,
  devices,
} from '../../db/schema';
import { createAuditLogAsync } from '../../services/auditService';
import { recordBackupDispatchFailure } from '../../services/backupMetrics';
import { resolveBackupProviderConfig, resolveBackupDestinationError, type BackupProviderConfig } from '../../services/backupProviderConfig';
import { backupReadCredentialPayload } from '../../services/backupCommandCredentials';
import { queueCommandForExecution } from '../../services/commandQueue';
import { isTenantInactiveRefusal } from '../../services/tenantWorkEligibility';
import type { AiOriginRef } from '@breeze/shared';
import { publishEvent } from '../../services/eventBus';
import { BACKUP_LOW_READINESS_THRESHOLD } from './constants';
import {
  addBackupVerification,
  backupConfigs as backupConfigsMemory,
  backupJobs,
  backupSnapshots,
  backupVerifications,
  configOrgById,
  jobOrgById,
  snapshotOrgById,
  verificationOrgById
} from './store';
import type {
  BackupJob,
  BackupSnapshot,
  BackupVerification,
  BackupVerificationStatus,
  BackupVerificationType,
  RecoveryReadiness
} from './types';
import { normalizeBackupVerificationType } from './types';
import type { AuthContext } from '../../middleware/auth';
import {
  authorizeQueuedRecoveryWork,
  captureRecoveryAuthorizationSubject,
  type CapturedRecoveryAuthorizationSubject,
} from '../../services/recoveryAuthorizationSubject';
import { isBackupHelperUpdateRequiredError } from '../../services/backupReadHelperGate';
import { ATTESTATION_FAILED_VERIFICATION_REASON } from '../../services/backupAttestationFailureSettlement';
import { computeBackupVerifyBudgetSeconds } from '../../services/backupVerifyBudget';


const DAY_MS = 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export {
  BACKUP_HIGH_READINESS_THRESHOLD,
  BACKUP_LOW_READINESS_THRESHOLD,
  BACKUP_MAX_RECENT_VERIFICATIONS,
  BACKUP_READINESS_RECOVERY_THRESHOLD,
  BACKUP_RECENT_COVERAGE_DAYS,
} from './constants';

// Retention can remove the snapshot between candidate selection and dispatch.
export class BackupVerificationSnapshotUnavailable extends Error {}

export class BackupVerificationDispatchError extends Error {
  statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = 'BackupVerificationDispatchError';
    this.statusCode = statusCode;
  }
}

/** The device's organization or partner is not active: not an enqueue failure. */
export class BackupVerificationTenantInactiveError extends BackupVerificationDispatchError {
  constructor(message: string) {
    super(message, 409);
    this.name = 'BackupVerificationTenantInactiveError';
  }
}

type VerificationFilters = {
  deviceId?: string;
  backupJobId?: string;
  verificationType?: BackupVerificationType;
  status?: BackupVerificationStatus;
  from?: number | null;
  to?: number | null;
  limit?: number;
  excludeSimulated?: boolean;
  /**
   * Only failed and partial checks of devices still in use that no later
   * passed check has replaced: one of the same backup job, or of a job that
   * finished no earlier and backed up the same thing. Simulated checks neither
   * count nor replace. A failure also ends with its restore point: once that is
   * deleted, nobody can check it again. When in doubt, a failure stays.
   */
  currentFailures?: boolean;
  allowedSiteIds?: readonly string[];
  /** Called when the database read failed, so a caller can tell the fallback from a real empty result. */
  onDbReadFailure?: () => void;
};

export type RunBackupVerificationInput = {
  orgId: string;
  deviceId: string;
  verificationType: BackupVerificationType;
  backupJobId?: string;
  snapshotId?: string;
  source: string;
  requestedBy?: string | null;
  /** Who decided this command, when an AI surface did (`requireAiOrigin`); stamped on the command row. */
  aiOrigin?: AiOriginRef;
};

export type RunScheduledBackupVerificationInput = Omit<
  RunBackupVerificationInput,
  'snapshotId' | 'requestedBy' | 'source' | 'aiOrigin'
> & {
  backupJobId: string;
  source: 'post-backup-integrity-check' | 'weekly-test-restore';
};

export type ScheduledVerificationDependencies = {
  resolveProviderConfig: typeof resolveVerificationProviderConfig;
  queueCommand: typeof queueCommandForExecution;
};

function toEpoch(value?: string | Date | null): number {
  if (!value) return 0;
  const asDate = value instanceof Date ? value : new Date(value);
  const epoch = asDate.getTime();
  return Number.isNaN(epoch) ? 0 : epoch;
}

function toIso(value?: string | Date | null): string | null {
  if (!value) return null;
  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return Number.isNaN(value.getTime()) ? null : value.toISOString();
}

function isUuid(value?: string | null): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function supportsDbOrg(orgId: string): boolean {
  return isUuid(orgId);
}

export async function safePublish(
  type: 'backup.verification_failed' | 'backup.verification_passed' | 'backup.recovery_readiness_low',
  orgId: string,
  payload: Record<string, unknown>,
  source: string
): Promise<void> {
  try {
    await publishEvent(type, orgId, payload, source);
  } catch (error) {
    console.warn(`[backupVerification] Failed to emit ${type}:`, error);
  }
}

function normalizeDbVerificationRow(row: {
  id: string;
  orgId: string;
  deviceId: string;
  backupJobId: string;
  snapshotId: string | null;
  verificationType: string;
  status: string;
  startedAt: Date;
  completedAt: Date | null;
  restoreTimeSeconds: number | null;
  filesVerified: number | null;
  filesFailed: number | null;
  sizeBytes: number | null;
  details: unknown;
  createdAt: Date;
}): BackupVerification {
  return {
    id: row.id,
    orgId: row.orgId,
    deviceId: row.deviceId,
    backupJobId: row.backupJobId,
    snapshotId: row.snapshotId,
    verificationType: normalizeBackupVerificationType(row.verificationType),
    status: row.status as BackupVerificationStatus,
    startedAt: toIso(row.startedAt) ?? new Date().toISOString(),
    completedAt: toIso(row.completedAt),
    restoreTimeSeconds: row.restoreTimeSeconds,
    filesVerified: row.filesVerified ?? 0,
    filesFailed: row.filesFailed ?? 0,
    sizeBytes: row.sizeBytes,
    details: (row.details as Record<string, unknown> | null) ?? null,
    createdAt: toIso(row.createdAt) ?? new Date().toISOString()
  };
}

function normalizeDbBackupJobRow(row: {
  id: string;
  deviceId: string;
  configId: string;
  policyId: string | null;
  snapshotId: string | null;
  status: string;
  type: string;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  totalSize: number | null;
  fileCount: number | null;
  errorCount: number | null;
  errorLog: string | null;
}): BackupJob {
  return {
    id: row.id,
    type: row.type as BackupJob['type'],
    deviceId: row.deviceId,
    configId: row.configId,
    policyId: row.policyId,
    snapshotId: row.snapshotId,
    status: row.status as BackupJob['status'],
    startedAt: toIso(row.startedAt),
    completedAt: toIso(row.completedAt),
    createdAt: toIso(row.createdAt) ?? new Date().toISOString(),
    updatedAt: toIso(row.updatedAt) ?? new Date().toISOString(),
    totalSize: row.totalSize,
    fileCount: row.fileCount,
    errorCount: row.errorCount,
    errorLog: row.errorLog,
  };
}

type VerificationSnapshot = BackupSnapshot & { privateCheckpoint?: boolean };

function normalizeDbSnapshotRow(row: {
  coverageKind?: string | null;
  metadata?: unknown;
  id: string;
  deviceId: string;
  configId: string | null;
  jobId: string;
  snapshotId: string;
  timestamp: Date;
  size: number | null;
  fileCount: number | null;
  label: string | null;
  location: string | null;
  integrityStatus?: string | null;
}): VerificationSnapshot {
  return {
    privateCheckpoint: isPrivateCheckpoint(row),
    id: row.id,
    deviceId: row.deviceId,
    configId: row.configId,
    jobId: row.jobId,
    providerSnapshotId: row.snapshotId,
    createdAt: toIso(row.timestamp) ?? new Date().toISOString(),
    sizeBytes: row.size,
    fileCount: row.fileCount,
    label: row.label,
    location: row.location,
    integrityStatus: row.integrityStatus ?? null,
  };
}

/**
 * Modes whose jobs name one thing to back up. A policy's Hyper-V or SQL Server
 * job records its selection, not the machine or database it covered: the run is
 * split, and one job of it can cover another machine than the day before.
 */
const SELF_DESCRIBING_BACKUP_MODES = ['file', 'system_image'] as const;

/** The in-memory copy of the job comparison in `verificationConditions`. */
function jobReplaces(laterJobId: string, failedJobId: string): boolean {
  if (laterJobId === failedJobId) return true;
  const later = backupJobs.find((job) => job.id === laterJobId);
  const failed = backupJobs.find((job) => job.id === failedJobId);
  if (!later?.completedAt || !failed?.completedAt || !failed.modeTargets) return false;
  return SELF_DESCRIBING_BACKUP_MODES.some((mode) => mode === failed.backupMode)
    && toEpoch(later.completedAt) >= toEpoch(failed.completedAt)
    && later.backupMode === failed.backupMode
    && (later.backupType ?? null) === (failed.backupType ?? null)
    && (later.featureLinkId ?? null) === (failed.featureLinkId ?? null)
    && isDeepStrictEqual(later.modeTargets, failed.modeTargets);
}

/** The in-memory copy: the job had a restore point, and none of it is left. */
function isRestorePointGone(orgId: string, jobId: string): boolean {
  const job = backupJobs.find((row) => row.id === jobId && jobOrgById.get(row.id) === orgId);
  return Boolean(job?.snapshotId)
    && !backupSnapshots.some((row) => row.jobId === jobId && snapshotOrgById.get(row.id) === orgId);
}

function listBackupVerificationsFromMemory(orgId: string, filters: VerificationFilters = {}): BackupVerification[] {
  const from = filters.from ?? null;
  const to = filters.to ?? null;

  let rows = backupVerifications.filter((item) => verificationOrgById.get(item.id) === orgId);

  if (filters.deviceId) rows = rows.filter((item) => item.deviceId === filters.deviceId);
  if (filters.backupJobId) rows = rows.filter((item) => item.backupJobId === filters.backupJobId);
  if (filters.verificationType === 'integrity') {
    rows = rows.filter((item) => item.verificationType === 'integrity');
  } else if (filters.verificationType === 'test_restore') {
    rows = rows.filter((item) => item.verificationType === 'test_restore');
  }
  if (filters.status) rows = rows.filter((item) => item.status === filters.status);
  if (from) rows = rows.filter((item) => toEpoch(item.startedAt) >= from);
  if (to) rows = rows.filter((item) => toEpoch(item.startedAt) <= to);
  if (filters.excludeSimulated) {
    rows = rows.filter((item) => (item.details as Record<string, unknown> | null)?.simulated !== true);
  }

  if (filters.currentFailures) {
    const real = backupVerifications.filter((item) => verificationOrgById.get(item.id) === orgId && item.details?.simulated !== true);
    rows = rows.filter((item) => (item.status === 'failed' || item.status === 'partial')
      && item.details?.simulated !== true
      && !isRestorePointGone(orgId, item.backupJobId)
      && !real.some((later) => later.status === 'passed'
        && later.deviceId === item.deviceId
        && later.verificationType === item.verificationType
        && toEpoch(later.startedAt) > toEpoch(item.startedAt)
        && jobReplaces(later.backupJobId, item.backupJobId)
        && (later.details?.coverageKind !== 'seed_checkpoint'
          || item.details?.coverageKind === 'seed_checkpoint'
          || backupJobs.some((job) => job.id === item.backupJobId && String(job.status) === 'checkpointed'))));
  }

  rows.sort((a, b) => toEpoch(b.completedAt ?? b.startedAt) - toEpoch(a.completedAt ?? a.startedAt));
  return typeof filters.limit === 'number' ? rows.slice(0, filters.limit) : rows;
}

const MAX_LIST_FAILURE_REASON_LENGTH = 200;

export function toVerificationListItem(row: BackupVerification): BackupVerification {
  // Verification details are agent-controlled and can contain restore paths,
  // failed-file names, command identifiers, and raw result internals. List
  // consumers get the checkpoint scope and simulated marker plus, for rows that did
  // not pass, a whitespace-normalized, length-capped `reason` string (never
  // other keys). `partial` is included because a downgraded result is just as
  // unexplained without it (#6561). `timeBudgetSeconds` is server-computed
  // (never agent-written) and is kept so the readiness calculator, which reads
  // this list, can bound an in-flight row by its own scaled budget.
  const details: Record<string, unknown> = {};
  if (row.details?.coverageKind === 'seed_checkpoint' && row.details.scope === 'listed files only') {
    details.coverageKind = row.details.coverageKind;
    details.scope = row.details.scope;
  }
  if (row.details?.simulated === true) details.simulated = true;
  const timeBudgetSeconds = row.details?.timeBudgetSeconds;
  if (typeof timeBudgetSeconds === 'number' && Number.isInteger(timeBudgetSeconds) && timeBudgetSeconds > 0) {
    details.timeBudgetSeconds = timeBudgetSeconds;
  }
  if ((row.status === 'failed' || row.status === 'partial') && typeof row.details?.reason === 'string') {
    const reason = row.details.reason.replace(/\s+/g, ' ').trim().slice(0, MAX_LIST_FAILURE_REASON_LENGTH);
    if (reason) details.reason = reason;
  }
  return {
    ...row,
    ...(row.status === 'running' ? { filesChecked: row.filesChecked ?? row.filesVerified, filesVerified: 0 } : {}),
    details: Object.keys(details).length > 0 ? details : null,
  };
}

/** The rows the filters ask for; null when the database cannot hold them, `[]` for a caller without sites. */
function verificationConditions(orgId: string, filters: VerificationFilters): SQL[] | null {
  if (!supportsDbOrg(orgId)) return null;
  if (filters.allowedSiteIds?.length === 0) return [];
  if (filters.deviceId && !isUuid(filters.deviceId)) return null;
  if (filters.backupJobId && !isUuid(filters.backupJobId)) return null;

  const conditions: SQL[] = [eq(backupVerificationsTable.orgId, orgId)];
  if (filters.allowedSiteIds || filters.currentFailures) {
    conditions.push(sql`exists (
      select 1 from ${devices}
      where ${devices.id} = ${backupVerificationsTable.deviceId}
        and ${devices.orgId} = ${backupVerificationsTable.orgId}
        ${filters.allowedSiteIds ? sql`and ${inArray(devices.siteId, [...filters.allowedSiteIds])}` : sql``}
        ${filters.currentFailures ? sql`and ${devices.status} <> 'decommissioned'` : sql``}
    )`);
  }
  if (filters.deviceId) conditions.push(eq(backupVerificationsTable.deviceId, filters.deviceId));
  if (filters.backupJobId) conditions.push(eq(backupVerificationsTable.backupJobId, filters.backupJobId));
  if (filters.verificationType === 'integrity') {
    conditions.push(eq(backupVerificationsTable.verificationType, 'integrity'));
  } else if (filters.verificationType === 'test_restore') {
    conditions.push(eq(backupVerificationsTable.verificationType, 'test_restore'));
  }
  if (filters.status) conditions.push(eq(backupVerificationsTable.status, filters.status));
  if (filters.from) conditions.push(gte(backupVerificationsTable.startedAt, new Date(filters.from)));
  if (filters.to) conditions.push(lte(backupVerificationsTable.startedAt, new Date(filters.to)));
  if (filters.excludeSimulated) {
    conditions.push(sql`coalesce(${backupVerificationsTable.details}->>'simulated', 'false') <> 'true'`);
  }
  if (filters.currentFailures) {
    const failed = backupVerificationsTable;
    const later = alias(backupVerificationsTable, 'later_verification');
    const laterJob = alias(backupJobsTable, 'later_job');
    const failedJob = alias(backupJobsTable, 'failed_job');
    conditions.push(
      inArray(failed.status, ['failed', 'partial']),
      sql`coalesce(${failed.details}->>'simulated', 'false') <> 'true'`,
      // Retention deletes the restore point and keeps the job and its checks.
      sql`not exists (
        select 1 from ${backupJobsTable}
        where ${backupJobsTable.id} = ${failed.backupJobId}
          and ${backupJobsTable.orgId} = ${failed.orgId}
          and ${backupJobsTable.snapshotId} is not null
          and not exists (
            select 1 from ${backupSnapshotsTable}
            where ${backupSnapshotsTable.jobId} = ${backupJobsTable.id}
              and ${backupSnapshotsTable.orgId} = ${backupJobsTable.orgId}
          )
      )`,
      // A pass of a first backup's finished part covers only the listed files,
      // so it does not replace the failed check of a whole backup.
      sql`not exists (
        select 1 from ${backupVerificationsTable} "later_verification"
        where ${later.orgId} = ${failed.orgId}
          and ${later.deviceId} = ${failed.deviceId}
          and ${later.verificationType} = ${failed.verificationType}
          and ${later.status} = 'passed'
          and ${later.startedAt} > ${failed.startedAt}
          and coalesce(${later.details}->>'simulated', 'false') <> 'true'
          and (${later.backupJobId} = ${failed.backupJobId}
            -- A null end, or a job that does not say what it backed up, matches nothing.
            or exists (
              select 1 from ${backupJobsTable} "later_job"
              join ${backupJobsTable} "failed_job" on ${failedJob.id} = ${failed.backupJobId}
                and ${failedJob.orgId} = ${failed.orgId}
              where ${laterJob.id} = ${later.backupJobId}
                and ${laterJob.orgId} = ${failed.orgId}
                and ${laterJob.completedAt} >= ${failedJob.completedAt}
                and ${inArray(failedJob.backupMode, [...SELF_DESCRIBING_BACKUP_MODES])}
                and ${failedJob.modeTargets} is not null
                and ${laterJob.backupMode} is not distinct from ${failedJob.backupMode}
                and ${laterJob.backupType} is not distinct from ${failedJob.backupType}
                and ${laterJob.featureLinkId} is not distinct from ${failedJob.featureLinkId}
                and ${laterJob.modeTargets} is not distinct from ${failedJob.modeTargets}
            ))
          and (${later.details}->>'coverageKind' is distinct from 'seed_checkpoint'
            or ${failed.details}->>'coverageKind' = 'seed_checkpoint'
            -- A check that got no result carries no mark, but its job does.
            or exists (
              select 1 from ${backupJobsTable}
              where ${backupJobsTable.id} = ${failed.backupJobId}
                and ${backupJobsTable.orgId} = ${failed.orgId}
                and ${backupJobsTable.status} = 'checkpointed'
            ))
      )`,
    );
  }
  return conditions;
}

async function listBackupVerificationsFromDb(
  orgId: string,
  filters: VerificationFilters = {}
): Promise<BackupVerification[] | null> {
  const conditions = verificationConditions(orgId, filters);
  if (!conditions || conditions.length === 0) return conditions && [];

  try {
    const rows = await withSystemDbAccessContextIsolated(() => db
      .select()
      .from(backupVerificationsTable)
      .where(and(...conditions))
      .orderBy(desc(backupVerificationsTable.startedAt))
      .limit(filters.limit ?? 1000));

    return rows.map((row) => normalizeDbVerificationRow({
      ...row,
      filesVerified: row.filesVerified as number | null,
      filesFailed: row.filesFailed as number | null,
      sizeBytes: row.sizeBytes as number | null,
    }));
  } catch (error) {
    reportBackupDbFallback('[backupVerification] DB verification read failed; falling back to memory', error);
    filters.onDbReadFailure?.();
    if (filters.allowedSiteIds) return [];
    return null;
  }
}

export async function persistVerificationToDb(row: BackupVerification): Promise<void> {
  if (!isUuid(row.orgId) || !isUuid(row.deviceId) || !isUuid(row.backupJobId)) return;
  if (row.snapshotId && !isUuid(row.snapshotId)) return;

  try {
    await withSystemDbAccessContextIsolated(() => db.insert(backupVerificationsTable).values({
      id: row.id,
      orgId: row.orgId,
      deviceId: row.deviceId,
      backupJobId: row.backupJobId,
      snapshotId: row.snapshotId ?? null,
      verificationType: row.verificationType,
      status: row.status,
      startedAt: new Date(row.startedAt),
      completedAt: row.completedAt ? new Date(row.completedAt) : null,
      restoreTimeSeconds: row.restoreTimeSeconds ?? null,
      filesVerified: row.filesVerified,
      filesFailed: row.filesFailed,
      sizeBytes: row.sizeBytes ?? null,
      details: row.details ?? null,
      createdAt: new Date(row.createdAt)
    }).onConflictDoUpdate({
      target: backupVerificationsTable.id,
      set: {
        status: row.status,
        completedAt: row.completedAt ? new Date(row.completedAt) : null,
        restoreTimeSeconds: row.restoreTimeSeconds ?? null,
        filesVerified: row.filesVerified,
        filesFailed: row.filesFailed,
        sizeBytes: row.sizeBytes ?? null,
        details: row.details ?? null,
      }
    }));
  } catch (error) {
    reportBackupDbFallback('[backupVerification] DB verification write failed; keeping memory record only', error);
  }
}

async function resolveSnapshot(orgId: string, snapshotId: string): Promise<VerificationSnapshot> {
  if (supportsDbOrg(orgId) && isUuid(snapshotId)) {
    try {
      const [row] = await withSystemDbAccessContextIsolated(() => db
        .select()
        .from(backupSnapshotsTable)
        .where(and(
          eq(backupSnapshotsTable.id, snapshotId),
          eq(backupSnapshotsTable.orgId, orgId),
        ))
        .limit(1));
      if (row) {
        return normalizeDbSnapshotRow({
          ...row,
          size: row.size as number | null,
          fileCount: row.fileCount as number | null,
        });
      }
    } catch (error) {
      reportBackupDbFallback('[backupVerification] DB snapshot lookup failed; falling back to memory', error);
    }
  }

  const snapshot = backupSnapshots.find(
    (row) => row.id === snapshotId && snapshotOrgById.get(row.id) === orgId
  );
  if (!snapshot) {
    throw new Error('Snapshot not found for organization');
  }
  return snapshot;
}

async function resolveBackupJob(
  orgId: string,
  deviceId: string,
  backupJobId?: string,
  requireCurrentDbLineage = false,
): Promise<BackupJob> {
  const dbIdentityShape = supportsDbOrg(orgId)
    && isUuid(deviceId)
    && (!backupJobId || isUuid(backupJobId));
  if (requireCurrentDbLineage && supportsDbOrg(orgId) && !dbIdentityShape) {
    throw new Error('Scheduled verification identifiers are not valid current database identities');
  }
  if (dbIdentityShape) {
    try {
      if (backupJobId) {
        const [row] = await withSystemDbAccessContextIsolated(() => db
          .select()
          .from(backupJobsTable)
          .where(and(
            eq(backupJobsTable.id, backupJobId),
            eq(backupJobsTable.orgId, orgId),
          ))
          .limit(1));
        if (row) {
          const normalized = normalizeDbBackupJobRow({
            ...row,
            totalSize: row.totalSize as number | null,
            fileCount: row.fileCount as number | null,
            errorCount: row.errorCount as number | null,
          });
          if (normalized.deviceId !== deviceId) {
            throw new Error('backupJobId does not belong to requested device');
          }
          return normalized;
        }
        if (requireCurrentDbLineage) {
          throw new Error('Backup job not found for organization');
        }
      } else {
        const [row] = await withSystemDbAccessContextIsolated(() => db
          .select()
          .from(backupJobsTable)
          .where(and(
            eq(backupJobsTable.orgId, orgId),
            eq(backupJobsTable.deviceId, deviceId),
          ))
          .orderBy(desc(backupJobsTable.completedAt), desc(backupJobsTable.startedAt), desc(backupJobsTable.createdAt))
          .limit(1));
        if (row) {
          return normalizeDbBackupJobRow({
            ...row,
            totalSize: row.totalSize as number | null,
            fileCount: row.fileCount as number | null,
            errorCount: row.errorCount as number | null,
          });
        }
        if (requireCurrentDbLineage) {
          throw new Error('Backup job not found for requested device');
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'backupJobId does not belong to requested device') {
        throw error;
      }
      if (requireCurrentDbLineage) throw error;
      reportBackupDbFallback('[backupVerification] DB backup job lookup failed; falling back to memory', error);
    }
  }

  if (backupJobId) {
    const row = backupJobs.find((job) => job.id === backupJobId && jobOrgById.get(job.id) === orgId);
    if (!row) {
      throw new Error('Backup job not found for organization');
    }
    if (row.deviceId !== deviceId) {
      throw new Error('backupJobId does not belong to requested device');
    }
    return row;
  }

  const latest = backupJobs
    .filter((job) => jobOrgById.get(job.id) === orgId)
    .filter((job) => job.deviceId === deviceId)
    .sort((a, b) => toEpoch(b.completedAt ?? b.startedAt ?? b.updatedAt) - toEpoch(a.completedAt ?? a.startedAt ?? a.updatedAt));

  const row = latest[0];
  if (!row) {
    throw new Error('Backup job not found for requested device');
  }
  return row;
}

async function resolveSnapshotForBackupJob(
  orgId: string,
  backupJob: BackupJob,
  requireCurrentDbLineage = false,
): Promise<VerificationSnapshot | null> {
  if (supportsDbOrg(orgId) && isUuid(backupJob.id)) {
    try {
      const rows = await withSystemDbAccessContextIsolated(() => db
        .select()
        .from(backupSnapshotsTable)
        .where(and(
          eq(backupSnapshotsTable.orgId, orgId),
          eq(backupSnapshotsTable.jobId, backupJob.id),
        ))
        .orderBy(desc(backupSnapshotsTable.timestamp))
        .limit(1));
      const [row] = rows;
      if (row) {
        return normalizeDbSnapshotRow({
          ...row,
          size: row.size as number | null,
          fileCount: row.fileCount as number | null,
        });
      }
      if (requireCurrentDbLineage) return null;
    } catch (error) {
      if (requireCurrentDbLineage) throw error;
      reportBackupDbFallback('[backupVerification] DB snapshot lookup by job failed; falling back to memory', error);
    }
  }

  if (requireCurrentDbLineage && supportsDbOrg(orgId)) return null;

  const resolved = backupSnapshots.find(
    (row) => row.id === backupJob.snapshotId && snapshotOrgById.get(row.id) === orgId
  ) ?? null;
  return resolved;
}

// The agent needs the same provider + providerConfig the BACKUP command used
// to write the snapshot, so it can build a storage provider to read it back
// for backup_verify / backup_test_restore. Mirrors backupWorker.ts's
// processDispatchBackup, with a memory-store fallback for the legacy/test
// org path the rest of this file already supports (see resolveBackupJob).
async function resolveVerificationProviderConfig(
  orgId: string,
  backupJob: BackupJob
): Promise<BackupProviderConfig | null> {
  if (supportsDbOrg(orgId) && isUuid(backupJob.configId)) {
    try {
      const resolved = await withSystemDbAccessContextIsolated(() =>
        resolveBackupProviderConfig(backupJob.configId, orgId)
      );
      if (resolved) return resolved;
    } catch (error) {
      reportBackupDbFallback('[backupVerification] DB provider config lookup failed; falling back to memory', error);
    }
  }

  const memoryConfig = backupConfigsMemory.find(
    (config) => config.id === backupJob.configId && configOrgById.get(config.id) === orgId
  );
  if (!memoryConfig) return null;

  return {
    provider: memoryConfig.provider,
    providerConfig: (memoryConfig.details as Record<string, unknown> | undefined) ?? {},
  };
}

// ---- Public API ----

export async function listBackupVerifications(
  orgId: string,
  filters: VerificationFilters = {}
): Promise<BackupVerification[]> {
  const dbRows = await listBackupVerificationsFromDb(orgId, filters);
  const rows = dbRows ?? (filters.allowedSiteIds ? [] : listBackupVerificationsFromMemory(orgId, filters));
  return rows.map(toVerificationListItem);
}

/** How many rows `listBackupVerifications` would return without its limit. */
export async function countBackupVerifications(orgId: string, filters: VerificationFilters = {}): Promise<number> {
  const conditions = verificationConditions(orgId, filters);
  if (conditions?.length === 0) return 0;
  if (conditions) {
    try {
      const [row] = await withSystemDbAccessContextIsolated(() => db
        .select({ total: sql<number>`count(*)::int` })
        .from(backupVerificationsTable)
        .where(and(...conditions)));
      return row?.total ?? 0;
    } catch (error) {
      reportBackupDbFallback('[BackupVerification] Failed to count verifications:', error);
      filters.onDbReadFailure?.();
    }
  }
  return filters.allowedSiteIds ? 0 : listBackupVerificationsFromMemory(orgId, { ...filters, limit: undefined }).length;
}

function scheduledVerificationAuth(orgId: string): AuthContext {
  return {
    principal: { kind: 'system', reason: 'backup-verification-scheduler' },
    user: { id: 'system', email: 'system@localhost', name: 'System', isPlatformAdmin: true },
    token: null,
    partnerId: null,
    orgId,
    scope: 'system',
    accessibleOrgIds: null,
    orgCondition: () => undefined,
    canAccessOrg: () => true,
  } as AuthContext;
}

export async function runScheduledBackupVerification(
  input: RunScheduledBackupVerificationInput,
  deps: ScheduledVerificationDependencies = {
    resolveProviderConfig: resolveVerificationProviderConfig,
    queueCommand: queueCommandForExecution,
  },
): Promise<{
  verification: BackupVerification;
  readiness: RecoveryReadiness | null;
  /** Sends the command of a check that was written in a held transaction. Call it after the commit. */
  send?: () => Promise<void>;
}> {
  const subject = await captureRecoveryAuthorizationSubject(
    scheduledVerificationAuth(input.orgId),
    input.orgId,
    'verify',
  );
  return runBackupVerificationInternal(input, subject, deps);
}

export async function runBackupVerification(input: RunBackupVerificationInput): Promise<{
  verification: BackupVerification;
  readiness: RecoveryReadiness | null;
}> {
  return runBackupVerificationInternal(input, null, {
    resolveProviderConfig: resolveVerificationProviderConfig,
    queueCommand: queueCommandForExecution,
  });
}

async function runBackupVerificationInternal(
  input: RunBackupVerificationInput,
  scheduledSubject: CapturedRecoveryAuthorizationSubject | null,
  deps: ScheduledVerificationDependencies,
): Promise<{
  verification: BackupVerification;
  readiness: RecoveryReadiness | null;
  /** Sends the command of a check that was written in a held transaction. Call it after the commit. */
  send?: () => Promise<void>;
}> {
  let snapshot: VerificationSnapshot | null = null;
  if (input.snapshotId) {
    snapshot = await resolveSnapshot(input.orgId, input.snapshotId);
    if (snapshot.deviceId !== input.deviceId) {
      throw new Error('snapshotId does not belong to requested device');
    }
  }

  let backupJob = snapshot
    ? await resolveBackupJob(input.orgId, input.deviceId, snapshot.jobId, scheduledSubject !== null)
    : await resolveBackupJob(input.orgId, input.deviceId, input.backupJobId, scheduledSubject !== null);

  if (input.backupJobId) {
    backupJob = await resolveBackupJob(
      input.orgId,
      input.deviceId,
      input.backupJobId,
      scheduledSubject !== null,
    );
  }

  if (snapshot && snapshot.jobId !== backupJob.id) {
    throw new Error('snapshotId does not belong to backupJobId');
  }

  if (!snapshot && (backupJob.snapshotId || scheduledSubject)) {
    const resolved = await resolveSnapshotForBackupJob(
      input.orgId,
      backupJob,
      scheduledSubject !== null,
    );
    if (resolved && resolved.deviceId !== input.deviceId) {
      throw new Error('Backup job snapshot does not match requested device');
    }
    if (resolved && resolved.jobId !== backupJob.id) {
      throw new Error('Backup job snapshot linkage is inconsistent');
    }
    snapshot = resolved;
  }

  if (snapshot?.privateCheckpoint) throw new Error(PRIVATE_CHECKPOINT.error);

  if (scheduledSubject && !snapshot) {
    throw new BackupVerificationSnapshotUnavailable('Scheduled verification requires a current internal snapshot');
  }

  if (input.verificationType === 'test_restore' && !snapshot) {
    throw new Error('Snapshot is required for restore-based verification');
  }

  const snapshotId = snapshot?.id ?? null;
  const now = new Date().toISOString();
  const agentSnapshotId = snapshot?.providerSnapshotId ?? backupJob.snapshotId ?? snapshot?.id ?? undefined;

  if (scheduledSubject && snapshot) {
    const authorizeCurrentLineage = () =>
      authorizeQueuedRecoveryWork(
        scheduledSubject,
        input.orgId,
        [
          { kind: 'device', id: input.deviceId, role: 'target' },
          { kind: 'snapshot', id: snapshot.id, role: 'source' },
        ],
        'verify',
      );
    const authorization = supportsDbOrg(input.orgId)
      ? await withSystemDbAccessContext(authorizeCurrentLineage)
      : await authorizeCurrentLineage();
    const authorizedSnapshot = authorization.resources.resources.find(
      (resource) => resource.kind === 'snapshot' && resource.id === snapshot!.id,
    );
    if (!authorizedSnapshot || authorizedSnapshot.deviceId !== input.deviceId) {
      throw new Error('Scheduled verification snapshot lineage does not match requested device');
    }
  }

  const providerConfig = await deps.resolveProviderConfig(input.orgId, backupJob);
  if (!providerConfig) {
    // A backup job with a null configId predates destination tracking: we can't
    // reconstruct where its snapshot was written, and reading the device's
    // current config could point at the wrong destination. Fail with a clear,
    // legacy-specific message instead of a misleading "not found".
    const { message } = resolveBackupDestinationError(backupJob.configId);
    throw new Error(
      backupJob.configId == null
        ? message
        : `Backup destination configuration not found for backup job ${backupJob.id}`
    );
  }

  // A snapshot that failed its integrity check is never read again (delivery
  // refuses every read of it). Record the verification as failed now, with
  // that reason, instead of queueing a command that can only be refused.
  if (snapshot?.integrityStatus === 'attestation_failed') {
    const verification = addBackupVerification({
      orgId: input.orgId,
      deviceId: input.deviceId,
      backupJobId: backupJob.id,
      snapshotId,
      verificationType: input.verificationType,
      status: 'failed',
      startedAt: now,
      completedAt: new Date().toISOString(),
      filesVerified: 0,
      filesFailed: 0,
      details: {
        source: input.source,
        requestedBy: input.requestedBy ?? null,
        reason: ATTESTATION_FAILED_VERIFICATION_REASON,
        failure: 'attestation_failed',
      },
    }, input.orgId);
    await persistVerificationToDb(verification);
    recordBackupDispatchFailure('backup_verification', 'attestation_failed');
    return { verification, readiness: null };
  }

  const commandType = input.verificationType === 'integrity' ? 'backup_verify' : 'backup_test_restore';
  // The run budget scales with what has to be read (services/backupVerifyBudget.ts).
  // Each count comes from the snapshot, else from the job that wrote it; with
  // neither, the 2 h base. Sent to the agent and stored on the verification so
  // every clock (agent forward wait, reaper, read session, timeout job) uses
  // the same number.
  const positiveOrNull = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  const timeBudgetSeconds = computeBackupVerifyBudgetSeconds({
    fileCount: positiveOrNull(snapshot?.fileCount) ?? positiveOrNull(backupJob.fileCount),
    sizeBytes: positiveOrNull(snapshot?.sizeBytes) ?? positiveOrNull(backupJob.totalSize),
  });
  // A scheduled check is written in the transaction that also decides whether it
  // is still needed. The caller sends its command after the commit (`send`), so a
  // pass that fails sends nothing and the next one does not send a second check.
  const sendAfterCommit = scheduledSubject !== null && hasDbAccessContext();
  const dispatchResult = await deps.queueCommand(
    input.deviceId,
    commandType,
    {
      snapshotId: agentSnapshotId,
      verificationType: input.verificationType,
      timeBudgetSeconds,
      // A reference only: the destination is resolved when the command is
      // delivered, so it is never written to the command row.
      ...backupReadCredentialPayload(backupJob.configId, input.orgId, providerConfig.provider),
    },
    {
      userId: input.requestedBy || undefined,
      expectedOrgId: input.orgId,
      ...(input.aiOrigin ? { aiOrigin: input.aiOrigin } : {}),
      ...(sendAfterCommit ? { deferDelivery: true } : {}),
    }
  );

  if (dispatchResult.error && isTenantInactiveRefusal(dispatchResult)) {
    throw new BackupVerificationTenantInactiveError(dispatchResult.error);
  }
  if (dispatchResult.error) {
    // The queue deliberately makes an org mismatch indistinguishable from a
    // missing device. Record the revoked pairing without revealing its new owner.
    if (dispatchResult.error === 'Device not found') {
      const reason = 'device_org_changed';
      console.warn('[backupVerification] refusing dispatch:', { deviceId: input.deviceId, orgId: input.orgId, reason });
      const verification = addBackupVerification({
        orgId: input.orgId,
        deviceId: input.deviceId,
        backupJobId: backupJob.id,
        snapshotId,
        verificationType: input.verificationType,
        status: 'failed',
        startedAt: now,
        completedAt: new Date().toISOString(),
        filesVerified: 0,
        filesFailed: 0,
        details: { source: input.source, requestedBy: input.requestedBy ?? null, reason },
      }, input.orgId);
      await persistVerificationToDb(verification);
      await createAuditLogAsync({
        orgId: input.orgId,
        actorType: input.requestedBy ? 'user' : 'system',
        actorId: input.requestedBy || '00000000-0000-0000-0000-000000000000',
        action: 'backup.verification_failed',
        resourceType: 'device',
        resourceId: input.deviceId,
        result: 'failure',
        errorMessage: reason,
        details: { reason, verificationId: verification.id, backupJobId: backupJob.id },
      });
      recordBackupDispatchFailure('backup_verification', reason);
      throw new BackupVerificationDispatchError(dispatchResult.error, 409);
    }
    const helperUpdateRequired = isBackupHelperUpdateRequiredError(dispatchResult.error);
    recordBackupDispatchFailure(
      'backup_verification',
      helperUpdateRequired
        ? 'helper_update_required'
        : dispatchResult.error.startsWith('Device is ') ? 'device_offline' : 'enqueue_failed'
    );
    throw new BackupVerificationDispatchError(
      dispatchResult.error,
      helperUpdateRequired || dispatchResult.error.startsWith('Device is ') ? 409 : 502
    );
  }

  if (!dispatchResult.command?.id) {
    recordBackupDispatchFailure('backup_verification', 'missing_command_id');
    throw new BackupVerificationDispatchError(
      'Verification command was queued without a command ID',
      502
    );
  }

  const verification = addBackupVerification({
    orgId: input.orgId,
    deviceId: input.deviceId,
    backupJobId: backupJob.id,
    snapshotId,
    verificationType: input.verificationType,
    status: dispatchResult.command.status === 'sent' ? 'running' : 'pending',
    startedAt: now,
    completedAt: null,
    filesVerified: 0,
    filesFailed: 0,
    details: {
      source: input.source,
      requestedBy: input.requestedBy ?? null,
      commandId: dispatchResult.command.id,
      timeBudgetSeconds,
    }
  }, input.orgId);

  await persistVerificationToDb(verification);
  const { deliver } = dispatchResult;
  if (!deliver) return { verification, readiness: null };
  const send = async () => {
    const sent = await deliver();
    if (!sent.ok || sent.command.status !== 'sent') return;
    if (verification.status === 'pending') verification.status = 'running';
    await withSystemDbAccessContext(() => db.update(backupVerificationsTable).set({ status: 'running' })
      .where(and(eq(backupVerificationsTable.id, verification.id), eq(backupVerificationsTable.status, 'pending'))));
  };
  return { verification, readiness: null, send };
}

// Re-export for callers that import from this file
export { recomputeRecoveryReadinessForDevice } from './readinessCalculator';
export { listRecoveryReadiness, getBackupHealthSummary } from './readinessCalculator';
export { processBackupVerificationResult, timeoutStaleVerifications } from './verificationScheduled';
export {
  dispatchScheduledTestRestore,
  ensurePostBackupIntegrityChecks,
  planScheduledTestRestores,
  recalculateReadinessScores,
  runScheduledTestRestores,
} from './verificationScheduled';
export type { ScheduledTestRestoreTarget } from './verificationScheduled';
