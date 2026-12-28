import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateMock, selectMock, restoreJobsTable } = vi.hoisted(() => ({
  updateMock: vi.fn(),
  selectMock: vi.fn(),
  restoreJobsTable: {
    id: 'restore_jobs.id',
    status: 'restore_jobs.status',
    targetConfig: 'restore_jobs.target_config',
    commandId: 'restore_jobs.command_id',
    deviceId: 'restore_jobs.device_id',
    completedAt: 'restore_jobs.completed_at',
    restoredSize: 'restore_jobs.restored_size',
    restoredFiles: 'restore_jobs.restored_files',
    updatedAt: 'restore_jobs.updated_at',
  },
}));

vi.mock('../db', () => ({
  db: {
    update: (...args: unknown[]) => updateMock(...(args as [])),
    select: (...args: unknown[]) => selectMock(...(args as [])),
  },

  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  restoreJobs: restoreJobsTable,
}));

import {
  buildRestoreResultMetadata,
  deriveRestoreStatus,
  updateRestoreJobFromResult,
} from './restoreResultPersistence';

describe('restore result persistence', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('preserves the full structured restore metadata payload', () => {
    const metadata = buildRestoreResultMetadata(
      'bmr_recover',
      {
        status: 'completed',
        durationMs: 31_000,
      },
      {
        status: 'completed',
        snapshotId: 'snap-1',
        filesRestored: 42,
        bytesRestored: 4096,
        filesFailed: 1,
        failedFiles: ['/etc/hosts'],
        stagingDir: '/staging',
        stateApplied: true,
        driversInjected: 2,
        validated: true,
        vmName: 'restored-vm',
        newVmId: 'vm-1',
        vhdxPath: '/hyperv/disk.vhdx',
        bootTimeMs: 15_000,
        warnings: ['driver mismatch'],
        backgroundSyncActive: true,
        syncProgress: { percent: 85 },
        databaseName: 'customer-db',
        restoredAs: 'alternate-path',
      }
    );

    expect(metadata).toEqual({
      commandType: 'bmr_recover',
      status: 'completed',
      snapshotId: 'snap-1',
      filesRestored: 42,
      bytesRestored: 4096,
      filesFailed: 1,
      failedFiles: ['/etc/hosts'],
      stagingDir: '/staging',
      stateApplied: true,
      driversInjected: 2,
      validated: true,
      vmName: 'restored-vm',
      newVmId: 'vm-1',
      vhdxPath: '/hyperv/disk.vhdx',
      durationMs: 31_000,
      bootTimeMs: 15_000,
      warnings: ['driver mismatch'],
      backgroundSyncActive: true,
      syncProgress: { percent: 85 },
      databaseName: 'customer-db',
      restoredAs: 'alternate-path',
    });
  });

  it('keeps the restricted-descriptor details and the recovery result code', () => {
    const metadata = buildRestoreResultMetadata(
      'backup_restore',
      { status: 'completed' },
      {
        status: 'completed',
        filesRestored: 10,
        securityDescriptorQuarantined: 2,
        securityDescriptorQuarantinedPaths: ['C:\\Data\\a.txt', 'C:\\Data\\b.txt'],
        code: 'system_state_requires_rebuild',
      },
    );
    expect(metadata).toMatchObject({
      securityDescriptorQuarantined: 2,
      securityDescriptorQuarantinedPaths: ['C:\\Data\\a.txt', 'C:\\Data\\b.txt'],
      code: 'system_state_requires_rebuild',
    });
  });

  // #12736: where the files were written, so a restore with no target path
  // does not read as "completed" without saying they are in the staging folder.
  it('keeps the folder a file restore wrote under', () => {
    const metadata = buildRestoreResultMetadata(
      'backup_restore',
      { status: 'completed' },
      {
        status: 'completed',
        filesRestored: 3,
        restoredTo: 'C:\\ProgramData\\Breeze\\data\\backup\\restore-work\\restored\\snap-1',
      },
    );
    expect(metadata.restoredTo).toBe('C:\\ProgramData\\Breeze\\data\\backup\\restore-work\\restored\\snap-1');
  });

  it('bounds an unvalidated restricted-descriptor path list before persisting it', () => {
    const paths = Array.from({ length: 1_000 }, (_, i) => `/data/file_${i}`);
    const metadata = buildRestoreResultMetadata(
      'backup_restore',
      { status: 'completed' },
      { status: 'completed', securityDescriptorQuarantined: 1_000, securityDescriptorQuarantinedPaths: paths },
    );
    expect(metadata.securityDescriptorQuarantined).toBe(1_000);
    expect((metadata.securityDescriptorQuarantinedPaths as string[]).length).toBeLessThanOrEqual(100);
  });

  it('keeps how many failed files and warnings the result left out', () => {
    const metadata = buildRestoreResultMetadata(
      'backup_restore',
      { status: 'completed' },
      { status: 'partial', filesFailed: 5_000, failedFiles: ['/a'], failedFilesOmitted: 4_999, warningsOmitted: 12 },
    );
    expect(metadata).toMatchObject({ failedFilesOmitted: 4_999, warningsOmitted: 12 });
  });

  it('drops an omitted count that is not a non-negative integer', () => {
    const metadata = buildRestoreResultMetadata(
      'backup_restore',
      { status: 'completed' },
      { status: 'partial', failedFilesOmitted: -1, warningsOmitted: 'many' },
    );
    expect(metadata).not.toHaveProperty('failedFilesOmitted');
    expect(metadata).not.toHaveProperty('warningsOmitted');
  });

  it('keeps the not-attempted count, code and reason of a restore stopped by a lost storage session', () => {
    const reason =
      'restore stopped: the storage session ended after 3 of 50 files (3 restored, 0 failed); the remaining 47 were not attempted, and running the same restore again resumes it';
    const metadata = buildRestoreResultMetadata(
      'backup_restore',
      { status: 'failed', stderr: 'restore completed partially', error: 'restore completed partially' },
      {
        status: 'partial',
        filesRestored: 3,
        filesFailed: 0,
        filesNotAttempted: 47,
        code: 'storage_session_lost',
        error: reason,
      },
    );
    expect(metadata).toMatchObject({
      status: 'partial',
      filesRestored: 3,
      filesFailed: 0,
      filesNotAttempted: 47,
      code: 'storage_session_lost',
      // The agent's reason, not the generic stderr, is what the restore view
      // shows as the error summary.
      error: reason,
    });
  });

  it('keeps how many failed files had the place of another one', () => {
    const metadata = buildRestoreResultMetadata('backup_restore', { status: 'failed' }, { status: 'partial', filesFailed: 2, filesClashed: 1 });
    expect(metadata).toMatchObject({ filesFailed: 2, filesClashed: 1 });
  });

  it('omits the new fields for a result that does not carry them', () => {
    const metadata = buildRestoreResultMetadata('backup_restore', { status: 'completed' }, { status: 'completed' });
    expect(metadata).not.toHaveProperty('securityDescriptorQuarantined');
    expect(metadata).not.toHaveProperty('securityDescriptorQuarantinedPaths');
    expect(metadata).not.toHaveProperty('code');
    expect(metadata).not.toHaveProperty('filesNotAttempted');
  });

  it('keeps the bare_metal_rebuild Hyper-V VM outcome (vmCreated/vmError) and redacts vmError (W06d)', () => {
    const pem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKe0m0h\n-----END RSA PRIVATE KEY-----';

    const created = buildRestoreResultMetadata(
      'bare_metal_rebuild',
      { status: 'completed' },
      { status: 'completed', phaseReached: 'validate', vmCreated: true },
    );
    expect(created).toMatchObject({ status: 'completed', vmCreated: true });

    const failed = buildRestoreResultMetadata(
      'bare_metal_rebuild',
      { status: 'completed' },
      { status: 'completed', vmCreated: false, vmError: `New-VM: access denied\n${pem}` },
    );
    expect(failed.vmCreated).toBe(false);
    expect(failed.vmError).toContain('New-VM: access denied');
    expect(failed.vmError).toContain('[PRIVATE_KEY_REDACTED]');
    expect(failed.vmError).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  it('redacts secrets from agent-supplied error/stderr/warnings before persistence (#2434)', () => {
    const pem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKe0m0h\n-----END RSA PRIVATE KEY-----';

    const metadata = buildRestoreResultMetadata(
      'backup_restore',
      {
        status: 'failed',
        stderr: `restore stderr, key follows:\n${pem}`,
        error: `restore failed, key follows:\n${pem}`,
      },
      {
        status: 'failed',
        warnings: [`warning with key:\n${pem}`, 'plain warning'],
      }
    );

    for (const value of [metadata.error, metadata.stderr, (metadata.warnings as string[])[0]]) {
      expect(value).toContain('[PRIVATE_KEY_REDACTED]');
      expect(value).not.toContain('BEGIN RSA PRIVATE KEY');
    }
    expect((metadata.warnings as string[])[1]).toBe('plain warning');
  });

  it('redacts the agent-supplied structured error too (#2434)', () => {
    const pem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKe0m0h\n-----END RSA PRIVATE KEY-----';

    const metadata = buildRestoreResultMetadata(
      'backup_restore',
      { status: 'failed' },
      { status: 'failed', error: `structured error, key follows:\n${pem}` }
    );

    expect(metadata.error).toContain('[PRIVATE_KEY_REDACTED]');
    expect(metadata.error).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  it('keeps progress counters when a failed restore has no result body', async () => {
    const set = vi.fn(() => ({ where: () => ({ returning: async () => [{ id: 'restore-1' }] }) }));
    updateMock.mockReturnValue({ set });
    await updateRestoreJobFromResult({ id: 'restore-1', status: 'running' }, 'backup_restore', { status: 'timeout' });
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(set.mock.calls[0]).not.toEqual([expect.objectContaining({ restoredFiles: null })]);
    expect(set.mock.calls[0]).not.toEqual([expect.objectContaining({ restoredSize: null })]);
  });

  it('accepts final counts without reopening a cancelled file restore', async () => {
    const set = vi.fn(() => ({ where: () => ({ returning: async () => [{ id: 'restore-1' }] }) }));
    updateMock.mockReturnValue({ set });
    await updateRestoreJobFromResult({ id: 'restore-1', status: 'cancelled' }, 'backup_restore', {
      status: 'failed', result: { filesRestored: 42, bytesRestored: 900 },
    });
    expect(set).toHaveBeenCalledWith({ restoredFiles: 42, restoredSize: 900 });
  });

  it('keeps final counts when cancellation wins the race with the result', async () => {
    const returning = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'restore-1' }]);
    const set = vi.fn(() => ({ where: () => ({ returning }) }));
    updateMock.mockReturnValue({ set });
    await updateRestoreJobFromResult({ id: 'restore-1', status: 'running' }, 'backup_restore', {
      status: 'failed', result: { filesRestored: 42, bytesRestored: 900 },
    });
    expect(set).toHaveBeenLastCalledWith({ restoredFiles: 42, restoredSize: 900 });
  });

  it('updates mutable restore jobs with the persisted restore summary', async () => {
    const returning = vi.fn().mockResolvedValue([{ id: 'restore-1' }]);
    const where = vi.fn().mockReturnValue({ returning });
    const set = vi.fn().mockReturnValue({ where });
    updateMock.mockReturnValue({ set });

    const applied = await updateRestoreJobFromResult(
      {
        id: 'restore-1',
        status: 'running',
        targetConfig: { existing: true },
      },
      'backup_restore',
      {
        status: 'completed',
        result: {
          status: 'partial',
          filesRestored: 20,
          bytesRestored: 1024,
          filesFailed: 2,
          failedFiles: ['/tmp/a', '/tmp/b'],
          error: 'Two files were locked',
        },
      }
    );

    expect(applied).toBe(true);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({
      status: 'partial',
      restoredSize: 1024,
      restoredFiles: 20,
      targetConfig: {
        existing: true,
        result: {
          commandType: 'backup_restore',
          status: 'partial',
          filesRestored: 20,
          bytesRestored: 1024,
          filesFailed: 2,
          failedFiles: ['/tmp/a', '/tmp/b'],
          error: 'Two files were locked',
        },
      },
    }));
  });
  it('clears the stale server-timeout error when a late genuine success lands (#6415)', async () => {
    const returning = vi.fn().mockResolvedValue([{ id: 'restore-1' }]);
    const where = vi.fn().mockReturnValue({ returning });
    const set = vi.fn().mockReturnValue({ where });
    updateMock.mockReturnValue({ set });

    const applied = await updateRestoreJobFromResult(
      {
        id: 'restore-1',
        status: 'failed',
        targetConfig: {
          existing: true,
          error: 'Server-side timeout: no response from agent after 60 minutes',
          result: {
            status: 'failed',
            error: 'Server-side timeout: no response from agent after 60 minutes',
            timedOutBy: 'server',
          },
        },
      },
      'bmr_recover',
      {
        status: 'completed',
        result: { status: 'completed', filesRestored: 105_946, bytesRestored: 2_660_000_000 },
      }
    );

    expect(applied).toBe(true);
    expect(set).toHaveBeenCalledTimes(1);
    const persisted = set.mock.calls[0]?.[0] as { status: string; targetConfig: Record<string, unknown> };
    expect(persisted.status).toBe('completed');
    expect(persisted.targetConfig).not.toHaveProperty('error');
    expect(persisted.targetConfig.existing).toBe(true);
    expect(persisted.targetConfig.result).toMatchObject({ status: 'completed', filesRestored: 105_946 });
  });

  // #11813: the server times the command out, fails the job and revokes the
  // read session; the agent's restore then stops at the session loss and its
  // late result replaces the server's guess with how far the restore got.
  it('records a late storage-session-lost restore over the server timeout guess', async () => {
    const returning = vi.fn().mockResolvedValue([{ id: 'restore-1' }]);
    const where = vi.fn().mockReturnValue({ returning });
    const set = vi.fn().mockReturnValue({ where });
    updateMock.mockReturnValue({ set });

    const applied = await updateRestoreJobFromResult(
      {
        id: 'restore-1',
        status: 'failed',
        targetConfig: {
          error: 'Server-side timeout: no response from agent after 30 minutes',
          result: { status: 'failed', timedOutBy: 'server' },
        },
      },
      'backup_restore',
      {
        status: 'failed',
        stderr: 'restore completed partially',
        error: 'restore completed partially',
        result: {
          status: 'partial',
          filesRestored: 1_200,
          bytesRestored: 9_000_000,
          filesFailed: 0,
          filesNotAttempted: 800,
          code: 'storage_session_lost',
          error: 'restore stopped: the storage session ended after 1200 of 2000 files (1200 restored, 0 failed); the remaining 800 were not attempted',
        },
      }
    );

    expect(applied).toBe(true);
    const persisted = set.mock.calls[0]?.[0] as {
      status: string;
      restoredFiles: number | null;
      targetConfig: Record<string, unknown>;
    };
    expect(persisted.status).toBe('failed');
    expect(persisted.restoredFiles).toBe(1_200);
    expect(persisted.targetConfig).not.toHaveProperty('error');
    expect(persisted.targetConfig.result).toMatchObject({
      code: 'storage_session_lost',
      filesNotAttempted: 800,
      filesFailed: 0,
    });
    expect(persisted.targetConfig.result).not.toHaveProperty('timedOutBy');
  });

  it('drops the sweep-owned top-level error even when the genuine outcome is a failure (#6415)', async () => {
    const returning = vi.fn().mockResolvedValue([{ id: 'restore-1' }]);
    const where = vi.fn().mockReturnValue({ returning });
    const set = vi.fn().mockReturnValue({ where });
    updateMock.mockReturnValue({ set });

    await updateRestoreJobFromResult(
      {
        id: 'restore-1',
        status: 'failed',
        targetConfig: {
          error: 'Server-side timeout: no response from agent after 60 minutes',
          result: { status: 'failed', timedOutBy: 'server' },
        },
      },
      'bmr_recover',
      { status: 'completed', result: { status: 'failed', error: 'disk too small' } }
    );

    expect(set).toHaveBeenCalledTimes(1);
    const persisted = set.mock.calls[0]?.[0] as { status: string; targetConfig: Record<string, unknown> };
    expect(persisted.status).toBe('failed');
    // The sweep's guess is gone; the device's own reason is authoritative and
    // lives inside `result`, which every reader prefers.
    expect(persisted.targetConfig).not.toHaveProperty('error');
    expect(persisted.targetConfig.result).toMatchObject({ error: 'disk too small' });
  });
});

// The rebuild engine reports a preflight refusal as a COMPLETED command whose
// payload status is 'refused' (nothing was written). It must never surface in
// restore_jobs as a successful restore.
describe('deriveRestoreStatus', () => {
  it.each([
    ['completed', 'refused', 'failed'],
    ['completed', 'failed', 'failed'],
    ['completed', 'partial', 'partial'],
    ['completed', 'degraded', 'partial'],
    ['completed', 'completed', 'completed'],
    ['completed', undefined, 'completed'],
    ['failed', 'completed', 'failed'],
  ] as const)('command %s + payload %s → %s', (command, payload, want) => {
    expect(deriveRestoreStatus(command, payload)).toBe(want);
  });
});

// The helper answers a restore that is not complete with a FAILED command, and
// says in the body how it ended.
describe('a file restore the helper calls partial', () => {
  const partial = { status: 'partial', filesRestored: 37, filesFailed: 5, warnings: ['5 files were left out'] };
  const reply = (result: Record<string, unknown>) => ({
    status: 'failed' as const, stderr: 'restore completed partially', error: 'restore completed partially', result,
  });
  const persistedStatus = async (commandType: string, result: Record<string, unknown>) => {
    const set = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'r' }]) }) });
    updateMock.mockReturnValue({ set });
    await updateRestoreJobFromResult({ id: 'r', status: 'running', targetConfig: {} }, commandType, reply(result));
    return (set.mock.calls[0]?.[0] as { status: string }).status;
  };

  it('is stored as partial when it ran to its end', async () => {
    expect(await persistedStatus('backup_restore', partial)).toBe('partial');
  });

  it.each([
    ['was stopped', 'backup_restore', { ...partial, error: 'operation cancelled: context canceled' }],
    ['lost its storage session', 'backup_restore', { ...partial, code: 'storage_session_lost', error: 'restore stopped' }],
    ['restored nothing', 'backup_restore', { ...partial, status: 'failed', filesRestored: 0 }],
    ['is a restore of another kind', 'bmr_recover', partial],
  ])('stays failed when it %s', async (_name, commandType, result) => {
    expect(await persistedStatus(commandType, result)).toBe('failed');
  });
});

it.each(['backup command failed: session closed while waiting for response', 'backup helper exited unexpectedly'])('explains an interrupted restore (%s)', error => {
  expect(buildRestoreResultMetadata('backup_restore', { status: 'failed', error }, {})).toMatchObject({
    error: 'The session with the backup helper ended early. Run the restore again.',
    errorDetail: error,
  });
});
