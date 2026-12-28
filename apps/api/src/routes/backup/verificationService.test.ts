import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const publishEventMock = vi.fn(async (..._args: any[]) => 'event-id');
const resolveAllBackupAssignedDevicesMock = vi.fn(async (..._args: any[]) => [] as any[]);
const captureRecoveryAuthorizationSubjectMock = vi.fn();
const authorizeQueuedRecoveryWorkMock = vi.fn();

vi.mock('../../services/eventBus', () => ({
  publishEvent: (...args: any[]) => publishEventMock(...args),
}));

vi.mock('../../services/featureConfigResolver', () => ({
  resolveAllBackupAssignedDevices: (...args: any[]) => resolveAllBackupAssignedDevicesMock(...args),
}));

vi.mock('../../services/auditService', () => ({
  createAuditLogAsync: vi.fn(),
}));

vi.mock('../../services/commandQueue', () => ({
  queueCommandForExecution: vi.fn(),
}));

vi.mock('../../services/backupMetrics', () => ({
  recordBackupDispatchFailure: vi.fn(),
  recordBackupCommandTimeout: vi.fn(),
  recordBackupVerificationResult: vi.fn(),
  recordBackupVerificationSkip: vi.fn(),
  setLowReadinessDevices: vi.fn(),
}));

vi.mock('../../services/recoveryAuthorizationSubject', () => ({
  captureRecoveryAuthorizationSubject: (...args: unknown[]) => captureRecoveryAuthorizationSubjectMock(...args),
  authorizeQueuedRecoveryWork: (...args: unknown[]) => authorizeQueuedRecoveryWorkMock(...args),
}));

import { recomputeRecoveryReadinessForDevice, runBackupVerification, runScheduledBackupVerification, processBackupVerificationResult, timeoutStaleVerifications, listBackupVerifications, listRecoveryReadiness, getBackupHealthSummary, toVerificationListItem } from './verificationService';
import { backupJobs, backupSnapshots, backupVerifications, jobOrgById, snapshotOrgById, verificationOrgById } from './store';
import { VERIFICATION_TIMEOUT_REASON_CODE, shortestVerificationTimeoutMs, verificationTimeoutReason } from './verificationTimeout';
import { queueCommandForExecution } from '../../services/commandQueue';
import { createAuditLogAsync } from '../../services/auditService';
import { recordBackupDispatchFailure } from '../../services/backupMetrics';

describe('backup verification service', () => {
  beforeEach(() => {
    publishEventMock.mockClear();
    vi.mocked(createAuditLogAsync).mockClear();
    vi.mocked(recordBackupDispatchFailure).mockClear();
    resolveAllBackupAssignedDevicesMock.mockReset();
    resolveAllBackupAssignedDevicesMock.mockResolvedValue([]);
    vi.mocked(queueCommandForExecution).mockReset();
    captureRecoveryAuthorizationSubjectMock.mockReset();
    captureRecoveryAuthorizationSubjectMock.mockResolvedValue({
      authorizationPrincipalKind: 'system',
      authorizationPrincipalId: 'backup-verification-scheduler',
      authorizationGrantRevision: 'system-recovery-v1',
      authorizationState: 'pending',
      authorizationDenialCode: null,
      authorizationCheckedAt: null,
    });
    authorizeQueuedRecoveryWorkMock.mockReset();
    authorizeQueuedRecoveryWorkMock.mockResolvedValue({
      subject: {},
      resources: {
        resources: [
          { kind: 'device', id: 'dev-001', role: 'target', orgId: 'org-123', deviceId: 'dev-001', siteId: 'site-1' },
          { kind: 'snapshot', id: 'snap-001', role: 'source', orgId: 'org-123', deviceId: 'dev-001', siteId: 'site-1' },
        ],
      },
    });
  });

  it('rejects backupJobId/deviceId mismatches', async () => {
    await expect(runBackupVerification({
      orgId: 'org-123',
      deviceId: 'dev-001',
      backupJobId: 'job-002', // belongs to dev-002
      verificationType: 'integrity',
      source: 'test'
    })).rejects.toThrow('backupJobId does not belong to requested device');
  });

  it('rejects snapshotId/deviceId mismatches', async () => {
    await expect(runBackupVerification({
      orgId: 'org-123',
      deviceId: 'dev-001',
      snapshotId: 'snap-003', // belongs to dev-004
      verificationType: 'test_restore',
      source: 'test'
    })).rejects.toThrow('snapshotId does not belong to requested device');
  });

  it('deduplicates repeated low readiness events', async () => {
    const orgId = 'org-123';
    const deviceId = 'dev-low-test';

    await recomputeRecoveryReadinessForDevice(orgId, deviceId);
    await recomputeRecoveryReadinessForDevice(orgId, deviceId);

    const lowEvents = publishEventMock.mock.calls
      .filter((call) => call[0] === 'backup.recovery_readiness_low')
      .length;
    expect(lowEvents).toBe(1);
    await recomputeRecoveryReadinessForDevice(orgId, deviceId);
    const lowEventsAfter = publishEventMock.mock.calls
      .filter((call) => call[0] === 'backup.recovery_readiness_low')
      .length;
    expect(lowEventsAfter).toBe(1);
  });

  it('ignores simulated verifications when computing readiness', async () => {
    const orgId = 'org-123';
    const deviceId = `dev-sim-only-${Date.now()}`;

    backupVerifications.push({
      id: `verify-sim-${Date.now()}`,
      orgId,
      deviceId,
      backupJobId: 'job-001',
      snapshotId: 'snap-001',
      verificationType: 'test_restore',
      status: 'passed',
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      restoreTimeSeconds: 240,
      filesVerified: 100,
      filesFailed: 0,
      details: { source: 'test', simulated: true },
      createdAt: new Date().toISOString(),
    });

    const readiness = await recomputeRecoveryReadinessForDevice(orgId, deviceId);
    expect(readiness.readinessScore).toBe(0);
    expect(readiness.riskFactors.some((factor) => factor.code === 'no_verification_history')).toBe(true);
  });

  it('penalizes missing restore proof exactly once (single -20, no double charge) and surfaces zero-history assigned devices', async () => {
    const orgId = `org-readiness-${Date.now()}`;
    const deviceId = `dev-readiness-${Date.now()}`;
    const assignedDeviceId = `dev-assigned-${Date.now()}`;
    const verificationId = `verify-readiness-${Date.now()}`;

    resolveAllBackupAssignedDevicesMock.mockResolvedValue([
      {
        deviceId: assignedDeviceId,
        featureLinkId: 'feature-link-1',
        configId: 'config-1',
        settings: null,
        resolvedTimezone: 'UTC',
      },
    ]);

    try {
      backupVerifications.push({
        id: verificationId,
        orgId,
        deviceId,
        backupJobId: 'job-readiness',
        snapshotId: 'snap-readiness',
        verificationType: 'integrity',
        status: 'passed',
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        filesVerified: 25,
        filesFailed: 0,
        details: { source: 'test' },
        createdAt: new Date().toISOString(),
      });
      verificationOrgById.set(verificationId, orgId);

      const readiness = await recomputeRecoveryReadinessForDevice(orgId, deviceId);
      // 100% pass rate, fresh, zero failures, no restore test -> 100 - 20
      // (single MISSING_RESTORE_PROOF_PENALTY charge) = 80, at/above the 70
      // low-readiness threshold. Pre-#3970-fix this scored 50 (double-charged
      // by also zeroing the 30-point restoreQuality band).
      expect(readiness.readinessScore).toBe(80);
      expect(readiness.riskFactors.some((factor) => factor.code === 'restore_test_missing')).toBe(true);

      const rows = await listRecoveryReadiness(orgId);
      const synthetic = rows.find((row) => row.deviceId === assignedDeviceId);
      expect(synthetic).toBeDefined();
      expect(synthetic?.readinessScore).toBe(0);
      expect(synthetic?.riskFactors.some((factor) => factor.code === 'no_verification_history')).toBe(true);

      const summary = await getBackupHealthSummary(orgId);
      expect(summary.verification.coveragePercent).toBe(0);
    } finally {
      const verificationIndex = backupVerifications.findIndex((row) => row.id === verificationId);
      if (verificationIndex >= 0) {
        backupVerifications.splice(verificationIndex, 1);
      }
      verificationOrgById.delete(verificationId);
    }
  });

  it('does not count failed-only verification history as healthy coverage', async () => {
    const orgId = `org-coverage-${Date.now()}`;
    const deviceId = `dev-coverage-${Date.now()}`;
    const assignedDeviceId = deviceId;
    const verificationId = `verify-coverage-${Date.now()}`;

    resolveAllBackupAssignedDevicesMock.mockResolvedValue([
      {
        deviceId: assignedDeviceId,
        featureLinkId: 'feature-link-coverage',
        configId: 'config-coverage',
        settings: null,
        resolvedTimezone: 'UTC',
      },
    ]);

    try {
      backupVerifications.push({
        id: verificationId,
        orgId,
        deviceId,
        backupJobId: 'job-coverage',
        snapshotId: 'snap-coverage',
        verificationType: 'test_restore',
        status: 'failed',
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        filesVerified: 0,
        filesFailed: 4,
        details: { source: 'test' },
        createdAt: new Date().toISOString(),
      });
      verificationOrgById.set(verificationId, orgId);

      const summary = await getBackupHealthSummary(orgId);
      expect(summary.verification.coveragePercent).toBe(0);
    } finally {
      const verificationIndex = backupVerifications.findIndex((row) => row.id === verificationId);
      if (verificationIndex >= 0) {
        backupVerifications.splice(verificationIndex, 1);
      }
      verificationOrgById.delete(verificationId);
    }
  });

  it('reports zero coverage when assigned-device resolution fails', async () => {
    const orgId = `org-assignment-failure-${Date.now()}`;

    // Twice: the readiness listing resolves assigned devices too, in sequence
    // before the summary's own call.
    resolveAllBackupAssignedDevicesMock
      .mockRejectedValueOnce(new Error('feature config unavailable'))
      .mockRejectedValueOnce(new Error('feature config unavailable'));

    const summary = await getBackupHealthSummary(orgId);
    expect(summary.verification.coveragePercent).toBe(0);
  });

  it('stamps the AI origin on the command when an AI surface decided it (W17, #6788)', async () => {
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({
      command: { id: 'cmd-verify-ai', status: 'sent' } as any,
    });
    const aiOrigin = { kind: 'chat', sessionId: 's1' } as never;

    const { verification } = await runBackupVerification({
      orgId: 'org-123',
      deviceId: 'dev-001',
      backupJobId: 'job-001',
      verificationType: 'integrity',
      source: 'ai.verify',
      aiOrigin,
    });

    expect(queueCommandForExecution).toHaveBeenCalledWith(
      'dev-001',
      'backup_verify',
      expect.anything(),
      expect.objectContaining({ expectedOrgId: 'org-123', aiOrigin }),
    );

    const idx = backupVerifications.findIndex((v) => v.id === verification.id);
    if (idx >= 0) backupVerifications.splice(idx, 1);
  });

  it('dispatches the verification command with a destination reference, never the stored credential', async () => {
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({
      command: { id: 'cmd-verify-1', status: 'sent' } as any,
    });

    const { verification } = await runBackupVerification({
      orgId: 'org-123',
      deviceId: 'dev-001',
      backupJobId: 'job-001', // seeded with configId 'cfg-s3-primary' (provider 's3')
      verificationType: 'integrity',
      source: 'test'
    });

    expect(queueCommandForExecution).toHaveBeenCalledWith(
      'dev-001',
      'backup_verify',
      expect.objectContaining({
        provider: 's3',
        providerConfigRef: { configId: 'cfg-s3-primary', orgId: 'org-123' },
      }),
      expect.objectContaining({ expectedOrgId: 'org-123' })
    );
    const dispatched = vi.mocked(queueCommandForExecution).mock.calls.at(-1)![2] as Record<string, unknown>;
    expect(dispatched).not.toHaveProperty('providerConfig');
    expect(JSON.stringify(dispatched)).not.toContain('breeze-backups');

    const idx = backupVerifications.findIndex((v) => v.id === verification.id);
    if (idx >= 0) backupVerifications.splice(idx, 1);
    verificationOrgById.delete(verification.id);
  });

  it('fails loudly instead of dispatching a config-less command when no backup destination can be resolved', async () => {
    const orgId = `org-noconfig-${Date.now()}`;
    const jobId = `job-noconfig-${Date.now()}`;
    const deviceId = `dev-noconfig-${Date.now()}`;

    backupJobs.push({
      id: jobId,
      type: 'manual',
      deviceId,
      configId: 'cfg-does-not-exist',
      status: 'completed',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    jobOrgById.set(jobId, orgId);

    try {
      await expect(runBackupVerification({
        orgId,
        deviceId,
        backupJobId: jobId,
        verificationType: 'integrity',
        source: 'test'
      })).rejects.toThrow('Backup destination configuration not found');
      expect(queueCommandForExecution).not.toHaveBeenCalled();
    } finally {
      const idx = backupJobs.findIndex((j) => j.id === jobId);
      if (idx >= 0) backupJobs.splice(idx, 1);
      jobOrgById.delete(jobId);
    }
  });

  it('reports a legacy-snapshot message (not a misleading "not found") when the backup job configId is null', async () => {
    const orgId = `org-legacy-${Date.now()}`;
    const jobId = `job-legacy-${Date.now()}`;
    const deviceId = `dev-legacy-${Date.now()}`;

    backupJobs.push({
      id: jobId,
      type: 'manual',
      deviceId,
      // Legacy job: destination was never recorded. The in-memory BackupJob
      // type declares configId as string, but the schema (and real legacy rows)
      // allow null — cast to reproduce that reality.
      configId: null as unknown as string,
      status: 'completed',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    jobOrgById.set(jobId, orgId);

    try {
      await expect(runBackupVerification({
        orgId,
        deviceId,
        backupJobId: jobId,
        verificationType: 'integrity',
        source: 'test'
      })).rejects.toThrow(/predates backup destination tracking/);
      // Must NOT surface the generic misconfiguration message.
      await expect(runBackupVerification({
        orgId,
        deviceId,
        backupJobId: jobId,
        verificationType: 'integrity',
        source: 'test'
      })).rejects.not.toThrow(/not found for backup job/);
      expect(queueCommandForExecution).not.toHaveBeenCalled();
    } finally {
      const idx = backupJobs.findIndex((j) => j.id === jobId);
      if (idx >= 0) backupJobs.splice(idx, 1);
      jobOrgById.delete(jobId);
    }
  });

  // The verify budget scales with the snapshot: computed once at creation,
  // sent to the agent as an integer payload field and stored on the row.
  describe('scaled time budget', () => {
    const GIB = 1024 * 1024 * 1024;

    async function dispatchWith(
      verificationType: 'integrity' | 'test_restore',
      snapshotCounts: { fileCount: number | null; sizeBytes: number | null },
      jobCounts: { fileCount?: number | null; totalSize?: number | null },
    ) {
      const snapshot = backupSnapshots.find((row) => row.id === 'snap-001')!;
      const job = backupJobs.find((row) => row.id === 'job-001')!;
      const prior = { fileCount: snapshot.fileCount, sizeBytes: snapshot.sizeBytes, jobFileCount: job.fileCount, jobTotalSize: job.totalSize };
      Object.assign(snapshot, snapshotCounts);
      if ('fileCount' in jobCounts) job.fileCount = jobCounts.fileCount;
      if ('totalSize' in jobCounts) job.totalSize = jobCounts.totalSize;
      vi.mocked(queueCommandForExecution).mockResolvedValueOnce({
        command: { id: `cmd-budget-${verificationType}`, status: 'sent' } as any,
      });
      try {
        const { verification } = await runBackupVerification({
          orgId: 'org-123',
          deviceId: 'dev-001',
          backupJobId: 'job-001',
          verificationType,
          source: 'test',
        });
        const payload = vi.mocked(queueCommandForExecution).mock.calls.at(-1)![2] as Record<string, unknown>;
        const idx = backupVerifications.findIndex((v) => v.id === verification.id);
        if (idx >= 0) backupVerifications.splice(idx, 1);
        verificationOrgById.delete(verification.id);
        return { payload, details: verification.details as Record<string, unknown> };
      } finally {
        snapshot.fileCount = prior.fileCount;
        snapshot.sizeBytes = prior.sizeBytes;
        job.fileCount = prior.jobFileCount;
        job.totalSize = prior.jobTotalSize;
      }
    }

    it.each(['integrity', 'test_restore'] as const)('sends a %s budget from the snapshot counts and stores it on the row', async (type) => {
      const { payload, details } = await dispatchWith(type, { fileCount: 525_000, sizeBytes: 10 * GIB }, {});
      expect(payload.timeBudgetSeconds).toBe(395 * 60);
      expect(Number.isInteger(payload.timeBudgetSeconds)).toBe(true);
      expect(details.timeBudgetSeconds).toBe(395 * 60);
      expect(details.commandId).toBe(`cmd-budget-${type}`);
    });

    it('falls back to the backup job counts, each value on its own', async () => {
      // Snapshot knows the size only; the job supplies the file count.
      const { payload } = await dispatchWith('integrity', { fileCount: null, sizeBytes: 10 * GIB }, { fileCount: 525_000, totalSize: 1 });
      expect(payload.timeBudgetSeconds).toBe(395 * 60);
      const sizeFromJob = await dispatchWith('integrity', { fileCount: 525_000, sizeBytes: null }, { fileCount: 1, totalSize: 10 * GIB });
      expect(sizeFromJob.payload.timeBudgetSeconds).toBe(395 * 60);
      // A zero count on the snapshot is not knowledge: the job's count is used.
      const zeroOnSnapshot = await dispatchWith('integrity', { fileCount: 0, sizeBytes: 10 * GIB }, { fileCount: 525_000 });
      expect(zeroOnSnapshot.payload.timeBudgetSeconds).toBe(395 * 60);
    });

    it('uses the 2h base when neither the snapshot nor the job knows its size', async () => {
      const { payload, details } = await dispatchWith('integrity', { fileCount: null, sizeBytes: null }, { fileCount: null, totalSize: null });
      expect(payload.timeBudgetSeconds).toBe(2 * 60 * 60);
      expect(details.timeBudgetSeconds).toBe(2 * 60 * 60);
    });
  });

  it('keeps a server-computed timeBudgetSeconds in list items, and nothing else agent-controlled', () => {
    const base = {
      id: 'v-list', orgId: 'org-123', deviceId: 'dev-001', backupJobId: 'job-001', snapshotId: null,
      verificationType: 'integrity' as const, status: 'running' as const, startedAt: new Date().toISOString(),
      completedAt: null, filesVerified: 0, filesFailed: 0, createdAt: new Date().toISOString(),
    };
    expect(toVerificationListItem({ ...base, details: { commandId: 'c', timeBudgetSeconds: 23_700 } }).details)
      .toEqual({ timeBudgetSeconds: 23_700 });
    expect(toVerificationListItem({ ...base, details: { commandId: 'c', timeBudgetSeconds: 'x' } }).details).toBeNull();
    expect(toVerificationListItem({ ...base, details: { commandId: 'c', timeBudgetSeconds: 1.5 } }).details).toBeNull();
  });

  it('records a snapshot that failed its integrity check as a failed verification without queueing a command', async () => {
    const snapshot = backupSnapshots.find((row) => row.id === 'snap-001')!;
    const priorStatus = snapshot.integrityStatus;
    snapshot.integrityStatus = 'attestation_failed';
    try {
      const { verification } = await runBackupVerification({
        orgId: 'org-123',
        deviceId: 'dev-001',
        snapshotId: 'snap-001',
        verificationType: 'test_restore',
        source: 'test',
      });

      expect(queueCommandForExecution).not.toHaveBeenCalled();
      expect(verification.status).toBe('failed');
      expect(verification.completedAt).not.toBeNull();
      expect(toVerificationListItem(verification).details).toMatchObject({
        reason: 'This backup did not match its integrity record and cannot be read from storage.',
      });
      expect(recordBackupDispatchFailure).toHaveBeenCalledWith('backup_verification', 'attestation_failed');

      const idx = backupVerifications.findIndex((v) => v.id === verification.id);
      if (idx >= 0) backupVerifications.splice(idx, 1);
      verificationOrgById.delete(verification.id);
    } finally {
      snapshot.integrityStatus = priorStatus;
    }
  });

  it('fails verification startup instead of fabricating a simulated result when dispatch is unavailable', async () => {
    const priorCount = backupVerifications.length;
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({
      error: 'Device is offline, cannot execute command',
    });

    await expect(runBackupVerification({
      orgId: 'org-123',
      deviceId: 'dev-001',
      verificationType: 'integrity',
      source: 'test'
    })).rejects.toThrow('Device is offline, cannot execute command');

    expect(backupVerifications.length).toBe(priorCount);
  });

  it('answers a helper that cannot read backups as a 409 carrying the update instruction', async () => {
    const { BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE } = await import('../../services/backupReadHelperGate');
    const { BackupVerificationDispatchError } = await import('./verificationService');
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({ error: BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE });

    const err = await runBackupVerification({
      orgId: 'org-123',
      deviceId: 'dev-001',
      verificationType: 'integrity',
      source: 'test'
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BackupVerificationDispatchError);
    expect((err as InstanceType<typeof BackupVerificationDispatchError>).message).toBe(BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE);
    expect((err as InstanceType<typeof BackupVerificationDispatchError>).statusCode).toBe(409);
  });

  it('answers a device whose organization or partner is not active as its own 409 refusal, not as an enqueue failure', async () => {
    const { BackupVerificationDispatchError, BackupVerificationTenantInactiveError } = await import('./verificationService');
    const { TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } = await import('../../services/tenantWorkEligibility');
    const priorCount = backupVerifications.length;
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({
      error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      refusal: 'tenant_inactive',
    });

    const err = await runBackupVerification({
      orgId: 'org-123',
      deviceId: 'dev-001',
      verificationType: 'integrity',
      source: 'test'
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BackupVerificationTenantInactiveError);
    expect(err).toBeInstanceOf(BackupVerificationDispatchError);
    expect((err as InstanceType<typeof BackupVerificationDispatchError>).statusCode).toBe(409);
    expect((err as Error).message).toBe(TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE);
    expect(recordBackupDispatchFailure).not.toHaveBeenCalled();
    expect(backupVerifications.length).toBe(priorCount);
  });

  it('keeps counting any other queue failure as an enqueue failure with its 502', async () => {
    const { BackupVerificationDispatchError, BackupVerificationTenantInactiveError } = await import('./verificationService');
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({ error: 'Failed to queue command' });

    const err = await runBackupVerification({
      orgId: 'org-123',
      deviceId: 'dev-001',
      verificationType: 'integrity',
      source: 'test'
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BackupVerificationDispatchError);
    expect(err).not.toBeInstanceOf(BackupVerificationTenantInactiveError);
    expect((err as InstanceType<typeof BackupVerificationDispatchError>).statusCode).toBe(502);
    expect(recordBackupDispatchFailure).toHaveBeenCalledWith('backup_verification', 'enqueue_failed');
  });

  it('does not let a manual source string select scheduled system authority', async () => {
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({
      command: { id: 'cmd-manual-source', status: 'sent' } as any,
    });

    const { verification } = await runBackupVerification({
      orgId: 'org-123',
      deviceId: 'dev-001',
      backupJobId: 'job-001',
      verificationType: 'integrity',
      source: 'post-backup-integrity-check',
    });

    expect(captureRecoveryAuthorizationSubjectMock).not.toHaveBeenCalled();
    expect(authorizeQueuedRecoveryWorkMock).not.toHaveBeenCalled();
    const index = backupVerifications.findIndex((row) => row.id === verification.id);
    if (index >= 0) backupVerifications.splice(index, 1);
    verificationOrgById.delete(verification.id);
  });

  it('identifies a snapshot removed after scheduling without queuing a command', async () => {
    const { BackupVerificationSnapshotUnavailable } = await import('./verificationService');
    const job = backupJobs.find(row => row.id === 'job-001')!;
    const original = job.snapshotId;
    try {
      job.snapshotId = 'removed';
      await expect(runScheduledBackupVerification({
        orgId: 'org-123', deviceId: job.deviceId, backupJobId: job.id,
        verificationType: 'integrity', source: 'post-backup-integrity-check',
      })).rejects.toBeInstanceOf(BackupVerificationSnapshotUnavailable);
      expect(queueCommandForExecution).not.toHaveBeenCalled();
    } finally {
      job.snapshotId = original;
    }
  });

  it('captures fixed scheduler authority and gates current device/snapshot lineage before dispatch', async () => {
    vi.mocked(queueCommandForExecution).mockResolvedValueOnce({
      command: { id: 'cmd-scheduled', status: 'sent' } as any,
    });

    const { verification } = await runScheduledBackupVerification({
      orgId: 'org-123',
      deviceId: 'dev-001',
      backupJobId: 'job-001',
      verificationType: 'integrity',
      source: 'post-backup-integrity-check',
    });

    expect(captureRecoveryAuthorizationSubjectMock).toHaveBeenCalledWith(
      expect.objectContaining({
        principal: { kind: 'system', reason: 'backup-verification-scheduler' },
      }),
      'org-123',
      'verify',
    );
    expect(authorizeQueuedRecoveryWorkMock).toHaveBeenCalledWith(
      expect.objectContaining({ authorizationPrincipalId: 'backup-verification-scheduler' }),
      'org-123',
      [
        { kind: 'device', id: 'dev-001', role: 'target' },
        { kind: 'snapshot', id: 'snap-001', role: 'source' },
      ],
      'verify',
    );
    expect(queueCommandForExecution).toHaveBeenCalledOnce();
    const index = backupVerifications.findIndex((row) => row.id === verification.id);
    if (index >= 0) backupVerifications.splice(index, 1);
    verificationOrgById.delete(verification.id);
  });

  it.each(['integrity', 'test_restore'] as const)(
    'refuses %s after the device moves between lineage authorization and dispatch',
    async (verificationType) => {
      const dispatch = vi.fn();
      vi.mocked(queueCommandForExecution).mockImplementationOnce(async (_deviceId, _type, _payload, options) => {
        // The queue reads the current org after the scheduler's lineage check.
        const currentOrgId = 'org-new-owner';
        if (options?.expectedOrgId && options.expectedOrgId !== currentOrgId) {
          return { error: 'Device not found' };
        }
        dispatch();
        return { command: { id: 'cmd-stale-owner', status: 'sent' } as any };
      });
      const priorIds = new Set(backupVerifications.map((row) => row.id));
      try {
        await expect(runScheduledBackupVerification({
          orgId: 'org-123',
          deviceId: 'dev-001',
          backupJobId: 'job-001',
          verificationType,
          source: 'weekly-test-restore',
        })).rejects.toThrow('Device not found');
        expect(dispatch).not.toHaveBeenCalled();
        expect(backupVerifications.find((row) => !priorIds.has(row.id))).toMatchObject({
          orgId: 'org-123', status: 'failed', details: { reason: 'device_org_changed' },
        });
        expect(recordBackupDispatchFailure).toHaveBeenCalledWith('backup_verification', 'device_org_changed');
        expect(createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
          orgId: 'org-123', result: 'failure', details: expect.objectContaining({ reason: 'device_org_changed' }),
        }));
      } finally {
        for (let i = backupVerifications.length - 1; i >= 0; i--) {
          if (!priorIds.has(backupVerifications[i]!.id)) {
            verificationOrgById.delete(backupVerifications[i]!.id);
            backupVerifications.splice(i, 1);
          }
        }
      }
    },
  );

  it('performs zero command or verification writes when scheduled authority is denied', async () => {
    const before = backupVerifications.length;
    authorizeQueuedRecoveryWorkMock.mockRejectedValueOnce(new Error('site_access_denied'));

    await expect(runScheduledBackupVerification({
      orgId: 'org-123',
      deviceId: 'dev-001',
      backupJobId: 'job-001',
      verificationType: 'test_restore',
      source: 'weekly-test-restore',
    })).rejects.toThrow('site_access_denied');

    expect(queueCommandForExecution).not.toHaveBeenCalled();
    expect(backupVerifications).toHaveLength(before);
  });
});

describe('processBackupVerificationResult', () => {
  const TEST_ORG_ID = 'org-123';

  beforeEach(() => {
    publishEventMock.mockClear();
  });

  it('marks verification as passed on successful result', async () => {
    const testCommandId = `cmd-test-pass-${Date.now()}`;
    const verificationId = `verify-proc-pass-${Date.now()}`;

    backupVerifications.push({
      id: verificationId,
      orgId: TEST_ORG_ID,
      deviceId: 'dev-001',
      backupJobId: 'job-001',
      snapshotId: 'snap-001',
      verificationType: 'integrity',
      status: 'pending',
      startedAt: new Date().toISOString(),
      completedAt: null,
      filesVerified: 0,
      filesFailed: 0,
      details: { source: 'test', commandId: testCommandId },
      createdAt: new Date().toISOString(),
    });
    verificationOrgById.set(verificationId, TEST_ORG_ID);

    await processBackupVerificationResult(testCommandId, {
      status: 'completed',
      stdout: JSON.stringify({ status: 'passed', filesVerified: 45678, filesFailed: 0, sizeBytes: 321987654 }),
    });

    const updated = backupVerifications.find((v) => v.id === verificationId);
    expect(updated?.status).toBe('passed');
    expect(updated?.filesVerified).toBe(45678);

    const passedEvents = publishEventMock.mock.calls.filter((call) => call[0] === 'backup.verification_passed');
    expect(passedEvents.length).toBe(1);
    expect(passedEvents[0]![1]).toBe(TEST_ORG_ID);
  });

  it('persists filesIncomplete and warnings from a partial agent result (#6350)', async () => {
    const testCommandId = `cmd-test-incomplete-${Date.now()}`;
    const verificationId = `verify-proc-incomplete-${Date.now()}`;

    backupVerifications.push({
      id: verificationId,
      orgId: TEST_ORG_ID,
      deviceId: 'dev-001',
      backupJobId: 'job-001',
      snapshotId: 'snap-001',
      verificationType: 'integrity',
      status: 'pending',
      startedAt: new Date().toISOString(),
      completedAt: null,
      filesVerified: 0,
      filesFailed: 0,
      details: { source: 'test', commandId: testCommandId },
      createdAt: new Date().toISOString(),
    });
    verificationOrgById.set(verificationId, TEST_ORG_ID);

    await processBackupVerificationResult(testCommandId, {
      status: 'completed',
      stdout: JSON.stringify({
        status: 'partial',
        filesVerified: 347,
        // Every stored object verified — the 2 missing files never reached the
        // bucket, so they cannot show up as verification failures.
        filesFailed: 0,
        filesIncomplete: 2,
        warnings: ['2 file(s) never uploaded during the backup run and are absent from this snapshot: /srv/big.bin'],
      }),
    });

    const updated = backupVerifications.find((v) => v.id === verificationId);
    expect(updated?.status).toBe('partial');
    expect(updated?.filesFailed).toBe(0);
    const details = updated?.details as Record<string, unknown>;
    expect(details.filesIncomplete).toBe(2);
    expect(details.warnings).toEqual([
      '2 file(s) never uploaded during the backup run and are absent from this snapshot: /srv/big.bin',
    ]);

    const failedEvents = publishEventMock.mock.calls.filter(
      (call) => call[0] === 'backup.verification_failed'
    );
    expect(failedEvents.length).toBe(1);
  });

  it('marks verification as failed on failed agent command', async () => {
    const testCommandId = `cmd-test-fail-${Date.now()}`;
    const verificationId = `verify-proc-fail-${Date.now()}`;

    backupVerifications.push({
      id: verificationId,
      orgId: TEST_ORG_ID,
      deviceId: 'dev-001',
      backupJobId: 'job-001',
      snapshotId: null,
      verificationType: 'integrity',
      status: 'pending',
      startedAt: new Date().toISOString(),
      completedAt: null,
      filesVerified: 0,
      filesFailed: 0,
      details: { source: 'test', commandId: testCommandId },
      createdAt: new Date().toISOString(),
    });
    verificationOrgById.set(verificationId, TEST_ORG_ID);

    await processBackupVerificationResult(testCommandId, {
      status: 'failed',
      error: 'Agent unreachable',
    });

    const updated = backupVerifications.find((v) => v.id === verificationId);
    expect(updated?.status).toBe('failed');
    expect((updated?.details as Record<string, unknown>)?.reason).toBe('Agent unreachable');

    const failedEvents = publishEventMock.mock.calls.filter((call) => call[0] === 'backup.verification_failed');
    expect(failedEvents.length).toBe(1);
  });

  it('marks verification as failed when stdout contains invalid JSON', async () => {
    const testCommandId = `cmd-test-json-${Date.now()}`;
    const verificationId = `verify-proc-json-${Date.now()}`;

    backupVerifications.push({
      id: verificationId,
      orgId: TEST_ORG_ID,
      deviceId: 'dev-001',
      backupJobId: 'job-001',
      snapshotId: null,
      verificationType: 'integrity',
      status: 'pending',
      startedAt: new Date().toISOString(),
      completedAt: null,
      filesVerified: 0,
      filesFailed: 0,
      details: { source: 'test', commandId: testCommandId },
      createdAt: new Date().toISOString(),
    });
    verificationOrgById.set(verificationId, TEST_ORG_ID);

    await processBackupVerificationResult(testCommandId, {
      status: 'completed',
      stdout: 'not json',
    });

    const updated = backupVerifications.find((v) => v.id === verificationId);
    expect(updated?.status).toBe('failed');
    expect(String((updated?.details as Record<string, unknown>)?.reason)).toContain('Malformed verification result payload');

    const failedEvents = publishEventMock.mock.calls.filter((call) => call[0] === 'backup.verification_failed');
    expect(failedEvents.length).toBe(1);
  });

  it('marks verification as failed when parsed stdout does not match the expected schema', async () => {
    const testCommandId = `cmd-test-schema-${Date.now()}`;
    const verificationId = `verify-proc-schema-${Date.now()}`;

    backupVerifications.push({
      id: verificationId,
      orgId: TEST_ORG_ID,
      deviceId: 'dev-001',
      backupJobId: 'job-001',
      snapshotId: null,
      verificationType: 'integrity',
      status: 'pending',
      startedAt: new Date().toISOString(),
      completedAt: null,
      filesVerified: 0,
      filesFailed: 0,
      details: { source: 'test', commandId: testCommandId },
      createdAt: new Date().toISOString(),
    });
    verificationOrgById.set(verificationId, TEST_ORG_ID);

    await processBackupVerificationResult(testCommandId, {
      status: 'completed',
      stdout: JSON.stringify({ filesVerified: 7 }),
    });

    const updated = backupVerifications.find((v) => v.id === verificationId);
    expect(updated?.status).toBe('failed');
    expect(String((updated?.details as Record<string, unknown>)?.reason)).toContain('Malformed verification result payload');
  });

  it('does not crash when no pending verification matches the commandId', async () => {
    await expect(
      processBackupVerificationResult('cmd-no-match-xyz', { status: 'completed', stdout: '{}' })
    ).resolves.toBeUndefined();
  });
});

describe('timeoutStaleVerifications', () => {
  const TEST_ORG_ID = 'org-123';

  beforeEach(() => {
    publishEventMock.mockClear();
  });

  it('times out a verification that has been pending past its command budget (#11813)', async () => {
    const verificationId = `verify-timeout-stale-${Date.now()}`;
    // No command row (not a UUID): settles on the 2h undelivered clock from started_at.
    const staleStartedAt = new Date(Date.now() - shortestVerificationTimeoutMs() - 60 * 1000).toISOString();

    backupVerifications.push({
      id: verificationId,
      orgId: TEST_ORG_ID,
      deviceId: 'dev-001',
      backupJobId: 'job-001',
      snapshotId: null,
      verificationType: 'integrity',
      status: 'pending',
      startedAt: staleStartedAt,
      completedAt: null,
      filesVerified: 0,
      filesFailed: 0,
      details: { source: 'test', commandId: `cmd-stale-${Date.now()}` },
      createdAt: staleStartedAt,
    });
    verificationOrgById.set(verificationId, TEST_ORG_ID);

    const count = await timeoutStaleVerifications();
    expect(count).toBeGreaterThanOrEqual(1);

    const updated = backupVerifications.find((v) => v.id === verificationId);
    expect(updated?.status).toBe('failed');
    expect((updated?.details as Record<string, unknown>)?.reason).toBe(verificationTimeoutReason(2 * 60 * 60 * 1000));
    expect((updated?.details as Record<string, unknown>)?.reasonCode).toBe(VERIFICATION_TIMEOUT_REASON_CODE);
  });

  it('does not time out a verification that started only 5 minutes ago', async () => {
    const verificationId = `verify-timeout-recent-${Date.now()}`;
    const recentStartedAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    backupVerifications.push({
      id: verificationId,
      orgId: TEST_ORG_ID,
      deviceId: 'dev-001',
      backupJobId: 'job-001',
      snapshotId: null,
      verificationType: 'integrity',
      status: 'pending',
      startedAt: recentStartedAt,
      completedAt: null,
      filesVerified: 0,
      filesFailed: 0,
      details: { source: 'test', commandId: `cmd-recent-${Date.now()}` },
      createdAt: recentStartedAt,
    });
    verificationOrgById.set(verificationId, TEST_ORG_ID);

    await timeoutStaleVerifications();

    const updated = backupVerifications.find((v) => v.id === verificationId);
    expect(updated?.status).toBe('pending');
  });
});

describe('current failures, from memory', () => {
  const jobIds: string[] = [];
  const checkIds: string[] = [];
  afterEach(() => {
    for (const id of jobIds.splice(0)) { backupJobs.splice(backupJobs.findIndex((job) => job.id === id), 1); jobOrgById.delete(id); }
    for (const id of checkIds.splice(0)) { backupVerifications.splice(backupVerifications.findIndex((row) => row.id === id), 1); verificationOrgById.delete(id); }
  });
  const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const file = { backupMode: 'file', backupType: 'file', featureLinkId: 'link-1', modeTargets: { paths: ['C:\\'], excludes: [] } };
  const run = (id: string, doneDaysAgo: number, what: Partial<typeof backupJobs[number]>, checked: [string, number]) => {
    backupJobs.push({
      id, type: 'scheduled', deviceId: 'dev-mem', configId: 'c', status: 'completed',
      completedAt: day(doneDaysAgo), createdAt: day(doneDaysAgo), updatedAt: day(doneDaysAgo), ...what,
    });
    jobOrgById.set(id, 'org-mem');
    jobIds.push(id);
    backupVerifications.push({
      id: `check-${id}`, orgId: 'org-mem', deviceId: 'dev-mem', backupJobId: id, verificationType: 'integrity', status: checked[0],
      startedAt: day(checked[1]), filesVerified: 0, filesFailed: 0, createdAt: day(checked[1]),
    } as typeof backupVerifications[number]);
    verificationOrgById.set(`check-${id}`, 'org-mem');
    checkIds.push(`check-${id}`);
  };

  it.each<[string, boolean, Partial<typeof backupJobs[number]>, Partial<typeof backupJobs[number]>, number]>([
    ['a newer job of the same thing', false, file, { ...file, modeTargets: { excludes: [], paths: ['C:\\'] } }, 8],
    ['another kind on the device', true, { ...file, backupMode: 'mssql', backupType: 'database' }, file, 8],
    ['another policy', true, file, { ...file, featureLinkId: 'link-2' }, 8],
    ['other files', true, file, { ...file, modeTargets: { paths: ['D:\\'] } }, 8],
    ['an older job that was checked later', true, file, file, 30],
    ['jobs that do not say what they backed up', true, { backupType: 'application' }, { backupType: 'application' }, 8],
    ['a policy job that does not say which VM', true, { ...file, backupMode: 'hyperv' }, { ...file, backupMode: 'hyperv' }, 8],
  ])('with a later pass of %s: still current is %s', async (_name, current, failed, later, laterDone) => {
    run('mem-failed', 20, failed, ['failed', 10]);
    run('mem-later', laterDone, later, ['passed', 5]);
    const rows = await listBackupVerifications('org-mem', { currentFailures: true });
    expect(rows.map((row) => row.backupJobId)).toEqual(current ? ['mem-failed'] : []);
  });

  it.each<[string, boolean, string | null, string | null]>([
    ['whose restore point was deleted', false, 'provider-1', null],
    ['whose restore point exists', true, 'provider-1', 'org-mem'],
    ['whose restore point belongs to another organization', false, 'provider-1', 'org-other'],
    ['that never had a restore point', true, null, null],
  ])('of a job %s: still current is %s', async (_name, current, snapshotId, snapshotOrg) => {
    run('mem-failed', 20, { backupType: 'database', snapshotId }, ['failed', 10]);
    if (snapshotOrg) {
      backupSnapshots.push({
        id: 'mem-snapshot', jobId: 'mem-failed', deviceId: 'dev-mem', providerSnapshotId: snapshotId,
        createdAt: day(20), sizeBytes: null, fileCount: null, label: null, location: null,
      });
      snapshotOrgById.set('mem-snapshot', snapshotOrg);
    }
    try {
      expect(await listBackupVerifications('org-mem', { currentFailures: true })).toHaveLength(current ? 1 : 0);
      expect(await listBackupVerifications('org-mem', {})).toHaveLength(1);
    } finally {
      if (snapshotOrg) backupSnapshots.pop();
      snapshotOrgById.delete('mem-snapshot');
    }
  });
});

describe('toVerificationListItem', () => {
  const base = { id: 'v1', status: 'failed' } as any;

  it('separates live checks from passed files even after repeated projection', () => {
    const live = toVerificationListItem({ ...base, status: 'running', filesVerified: 42 });
    expect(toVerificationListItem(live)).toMatchObject({ filesChecked: 42, filesVerified: 0 });
    expect(toVerificationListItem({ ...base, filesVerified: 9 })).not.toHaveProperty('filesChecked');
  });

  it('keeps listed-file scope without leaking agent details or changing ordinary rows', () => {
    const scope = { coverageKind: 'seed_checkpoint', scope: 'listed files only' };
    const passed = { ...base, status: 'passed' };
    expect(toVerificationListItem({ ...passed, details: { ...scope, commandId: 'private', files: ['secret'] } }).details)
      .toStrictEqual(scope);
    expect(toVerificationListItem({ ...passed, details: { scope: 'private', coverageKind: 'other' } }).details).toBeNull();
  });

  it('exposes only a bounded failure reason for failed rows', () => {
    const out = toVerificationListItem({
      ...base,
      details: { reason: 'Verification timed out after 30 minutes', files: ['/secret/path'], commandId: 'c1' },
    });
    expect(out.details).toEqual({ reason: 'Verification timed out after 30 minutes' });
  });

  it('caps reason length at exactly 200 characters, unmodified up to the boundary', () => {
    expect(toVerificationListItem({ ...base, details: { reason: 'x'.repeat(200) } }).details)
      .toEqual({ reason: 'x'.repeat(200) });
    expect(toVerificationListItem({ ...base, details: { reason: 'x'.repeat(1000) } }).details)
      .toEqual({ reason: 'x'.repeat(200) });
  });

  it('normalizes internal whitespace and drops a whitespace-only reason', () => {
    expect(toVerificationListItem({ ...base, details: { reason: 'Error:\n  disk full\t' } }).details)
      .toEqual({ reason: 'Error: disk full' });
    expect(toVerificationListItem({ ...base, details: { reason: '   \n\t  ' } }).details).toBeNull();
    expect(
      toVerificationListItem({ ...base, details: { simulated: true, reason: '   ' } }).details,
    ).toEqual({ simulated: true });
  });

  it('drops reason for passed rows and non-string reasons', () => {
    expect(toVerificationListItem({ ...base, status: 'passed', details: { reason: 'nope' } }).details).toBeNull();
    expect(toVerificationListItem({ ...base, details: { reason: { a: 1 } } }).details).toBeNull();
  });

  it('exposes the reason for partial rows too (#6561)', () => {
    const out = toVerificationListItem({
      ...base,
      status: 'partial',
      details: { reason: '2 file(s) failed verification', failedFiles: ['/secret/path'] },
    });
    expect(out.details).toEqual({ reason: '2 file(s) failed verification' });
  });

  it('keeps the simulated marker alongside the reason', () => {
    const out = toVerificationListItem({ ...base, details: { simulated: true, reason: 'boom', other: 1 } });
    expect(out.details).toEqual({ simulated: true, reason: 'boom' });
  });
});
