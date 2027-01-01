export type BackupProvider = 's3' | 'local';

export type BackupConfig = {
  id: string;
  name: string;
  provider: BackupProvider;
  enabled: boolean;
  details: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  lastTestedAt?: string;
};

export type BackupPolicySchedule = {
  frequency: 'daily' | 'weekly' | 'monthly';
  time: string;
  timezone: string;
  dayOfWeek?: number;
  dayOfMonth?: number;
  windowStart?: string;
  windowEnd?: string;
  runMissedBackupsOnConnect?: boolean;
};

export type BackupPolicyRetention = {
  preset?: 'standard' | 'extended' | 'compliance' | 'custom';
  retentionDays?: number;
  maxVersions?: number;
  keepDaily?: number;
  keepWeekly?: number;
  keepMonthly?: number;
  keepYearly?: number;
  weeklyDay?: number;
  legalHold?: boolean;
  legalHoldReason?: string;
  immutabilityMode?: 'none' | 'application' | 'provider';
  immutableDays?: number;
};

export type BackupPolicyTargets = {
  deviceIds: string[];
  siteIds: string[];
  groupIds: string[];
};

export type BackupPolicy = {
  id: string;
  name: string;
  configId: string;
  enabled: boolean;
  targets: BackupPolicyTargets;
  schedule: BackupPolicySchedule;
  retention: BackupPolicyRetention;
  createdAt: string;
  updatedAt: string;
};

export type BackupJobStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'completed_with_errors'
  | 'failed'
  | 'cancelled'
  | 'partial';

export type BackupJobType = 'scheduled' | 'manual' | 'incremental';

export type BackupJob = {
  id: string;
  type: BackupJobType;
  deviceId: string;
  configId: string;
  policyId?: string | null;
  snapshotId?: string | null;
  status: BackupJobStatus;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  totalSize?: number | null;
  fileCount?: number | null;
  errorCount?: number | null;
  errorLog?: string | null;
  /** What the job backed up, as far as its row says (absent on seed data). */
  backupMode?: string | null;
  backupType?: string | null;
  featureLinkId?: string | null;
  modeTargets?: unknown;
};

export type BackupSnapshot = {
  id: string;
  deviceId: string;
  configId?: string | null;
  jobId: string;
  providerSnapshotId?: string | null;
  /** backup_snapshots.integrity_status (absent on in-memory rows). */
  integrityStatus?: string | null;
  createdAt: string;
  sizeBytes: number | null;
  fileCount: number | null;
  label: string | null;
  location: string | null;
  expiresAt?: string | null;
  legalHold?: boolean;
  legalHoldReason?: string | null;
  legalHoldSource?: 'policy' | 'manual' | null;
  isImmutable?: boolean;
  immutableUntil?: string | null;
  immutabilityEnforcement?: 'application' | 'provider' | null;
  requestedImmutabilityEnforcement?: 'application' | 'provider' | null;
  immutabilityFallbackReason?: string | null;
  retentionBlockedReason?: 'legal_hold' | 'policy_legal_hold' | 'immutable_until' | 'last_restorable' | 'last_complete' | null;
};

export type SnapshotTreeItem = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  sizeBytes?: number;
  modifiedAt?: string;
  children?: SnapshotTreeItem[];
};

export type RestoreJob = {
  id: string;
  snapshotId: string;
  deviceId: string;
  restoreType?: 'full' | 'selective' | 'bare_metal' | null;
  selectedPaths?: string[] | null;
  status: BackupJobStatus;
  targetPath?: string | null;
  createdAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  updatedAt: string;
  restoredSize?: number | null;
  restoredFiles?: number | null;
  commandId?: string | null;
  errorSummary?: string | null;
  resultDetails?: Record<string, unknown> | null;
};

export type BackupVerificationType = 'integrity' | 'test_restore';
export type BackupVerificationStatus = 'pending' | 'running' | 'passed' | 'failed' | 'partial';

export function normalizeBackupVerificationType(value?: string | null): BackupVerificationType {
  return value === 'integrity' ? 'integrity' : 'test_restore';
}

export type BackupVerification = {
  id: string;
  orgId: string;
  deviceId: string;
  backupJobId: string;
  snapshotId?: string | null;
  verificationType: BackupVerificationType;
  status: BackupVerificationStatus;
  startedAt: string;
  completedAt?: string | null;
  restoreTimeSeconds?: number | null;
  filesVerified: number;
  filesChecked?: number;
  filesFailed: number;
  sizeBytes?: number | null;
  details?: Record<string, unknown> | null;
  createdAt: string;
};

/**
 * A risk with the number of its `message` in a field of its own, so that the page can say the sentence in
 * another language: how many, how many days, or how many minutes. Stored factors from before have none of them.
 */
export type RecoveryRiskFactor = {
  code: string;
  severity: 'low' | 'medium' | 'high';
  message: string;
  count?: number;
  days?: number;
  minutes?: number;
};

export type RecoveryReadiness = {
  id: string;
  orgId: string;
  deviceId: string;
  readinessScore: number;
  estimatedRtoMinutes?: number | null;
  estimatedRpoMinutes?: number | null;
  riskFactors: RecoveryRiskFactor[];
  calculatedAt: string;
};
