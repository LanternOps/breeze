import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { vmRestoreRoutes } from './vmrestore';
import { rebuildVhdxOutputPathSchema } from './schemas';

const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SNAPSHOT_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const DEVICE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const RESTORE_JOB_ID = '99999999-9999-4999-8999-999999999999';
const COMMAND_ID = '11111111-1111-4111-8111-111111111111';
const HOST_ID = '22222222-2222-4222-8222-222222222222';
const RECOVERY_ID = '33333333-3333-4333-8333-333333333333';
const TOKEN_ID = '44444444-4444-4444-8444-444444444444';

vi.mock('../../services', () => ({}));

const queueCommandForExecutionMock = vi.fn();
const createBareMetalRecoveryMock = vi.fn();
const mintRecoveryTokenForRecoveryMock = vi.fn();
const cancelBareMetalRecoveryMock = vi.fn();
const queueBareMetalRebuildMock = vi.fn();
const authorizeResilienceResourcesMock = vi.fn();
const runOutsideDbContextMock = vi.fn((fn: () => unknown) => fn());

// The integrity check itself is covered in restoreIntegrityGate.test.ts; here
// only how the route uses its answer.
const integrityGate = vi.hoisted(() => ({ gate: vi.fn(), check: vi.fn(), record: vi.fn() }));
vi.mock('../../services/authEpochs', () => ({ getUserEpochs: async () => ({ authEpoch: 1, mfaEpoch: 2 }) }));
vi.mock('./restoreIntegrityGate', () => ({
  gateRestoreCommand: (...args: unknown[]) => integrityGate.gate(...args),
  checkRestoreIntegrityRequest: (...args: unknown[]) => integrityGate.check(...args),
  recordRequestAuthorization: (...args: unknown[]) => integrityGate.record(...args),
  userCanStepUp: async () => false,
  restoreIntegrityResponse: (c: any, check: any) => c.json(check.body, check.status),
}));

function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'where', 'limit', 'returning', 'values', 'set', 'innerJoin']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

const selectMock = vi.fn(() => chainMock([]));
const insertMock = vi.fn(() => chainMock([]));
const updateMock = vi.fn(() => chainMock([]));
let authState = {
  principal: { kind: 'user_session' as const },
  user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
  scope: 'organization' as const,
  partnerId: null,
  orgId: ORG_ID,
  token: { sub: 'user-123' },
};

vi.mock('../../db', () => ({
  db: {
    select: (...args: unknown[]) => selectMock(...(args as [])),
    insert: (...args: unknown[]) => insertMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
  },
  runOutsideDbContext: (...args: unknown[]) => runOutsideDbContextMock(...(args as [any])),
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => unknown) => fn()),
}));

vi.mock('../../db/schema', () => ({
  backupJobs: { id: 'backup_jobs.id', backupMode: 'backup_jobs.backup_mode', modeTargets: 'backup_jobs.mode_targets' },
  backupSnapshots: {
    id: 'backup_snapshots.id',
    orgId: 'backup_snapshots.org_id',
    snapshotId: 'backup_snapshots.snapshot_id',
    deviceId: 'backup_snapshots.device_id',
    layoutManifest: 'backup_snapshots.layout_manifest',
    bareMetalRestorable: 'backup_snapshots.bare_metal_restorable',
  },
  restoreJobs: {
    id: 'restore_jobs.id',
    orgId: 'restore_jobs.org_id',
    status: 'restore_jobs.status',
    snapshotId: 'restore_jobs.snapshot_id',
    deviceId: 'restore_jobs.device_id',
    commandId: 'restore_jobs.command_id',
    createdAt: 'restore_jobs.created_at',
    startedAt: 'restore_jobs.started_at',
    completedAt: 'restore_jobs.completed_at',
    targetConfig: 'restore_jobs.target_config',
    recoveryTokenId: 'restore_jobs.recovery_token_id',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.org_id',
    status: 'devices.status',
    hostname: 'devices.hostname',
    osType: 'devices.os_type',
  },
}));

vi.mock('../../services/bareMetalRecoveryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/bareMetalRecoveryService')>();
  return {
    ...actual,
    createBareMetalRecovery: (...args: unknown[]) => createBareMetalRecoveryMock(...args),
    mintRecoveryTokenForRecovery: (...args: unknown[]) => mintRecoveryTokenForRecoveryMock(...args),
    cancelBareMetalRecovery: (...args: unknown[]) => cancelBareMetalRecoveryMock(...args),
  };
});

vi.mock('../../services/bareMetalRebuildCommand', () => ({
  queueBareMetalRebuild: (...args: unknown[]) => queueBareMetalRebuildMock(...args),
}));

vi.mock('../../services/recoveryBootstrap', () => ({
  resolveServerUrl: vi.fn(() => 'https://api.example.test'),
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../../services/commandQueue', () => ({
  queueCommandForExecution: (...args: unknown[]) => queueCommandForExecutionMock(...(args as [])),
  CommandTypes: {
    VM_RESTORE_FROM_BACKUP: 'VM_RESTORE_FROM_BACKUP',
    VM_INSTANT_BOOT: 'VM_INSTANT_BOOT',
    BARE_METAL_REBUILD: 'bare_metal_rebuild',
  },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', authState);
    return next();
  }),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => (c: any, next: any) => next()),
}));

vi.mock('../../services/backupMetrics', () => ({
  recordBackupDispatchFailure: vi.fn(),
}));

vi.mock('../../services/resilienceSiteAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/resilienceSiteAuthorization')>();
  return {
    ...actual,
    authorizeResilienceResources: (...args: unknown[]) => authorizeResilienceResourcesMock(...args),
  };
});

import { authMiddleware } from '../../middleware/auth';
import { ResilienceAuthorizationError } from '../../services/resilienceSiteAuthorization';
import { writeRouteAudit } from '../../services/auditEvents';
import { recordBackupDispatchFailure } from '../../services/backupMetrics';
import { TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } from '../../services/tenantWorkEligibility';

describe('vm restore routes', () => {
  let app: Hono;

  it('rejects a malformed path ID for snapshotId', async () => {
    const res = await app.request('/backup/restore/as-vm/estimate/0c1fc9b7-', { headers: { Authorization: 'Bearer token' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: expect.any(String),
      details: { formErrors: [], fieldErrors: { snapshotId: [expect.any(String)] } },
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    authorizeResilienceResourcesMock.mockResolvedValue({ resources: [] });
    integrityGate.gate.mockResolvedValue({ ok: true });
    integrityGate.check.mockResolvedValue({ ok: true, authorizationReason: null });
    integrityGate.record.mockResolvedValue('authorization-1');
    authState = {
      principal: { kind: 'user_session' },
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: ORG_ID,
      token: { sub: 'user-123' },
    };
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', authState);
      return next();
    });
    app = new Hono();
    app.use('*', authMiddleware);
    app.route('/backup', vmRestoreRoutes);
    // Instant boot and the Hyper-V engine of restore-as-VM are hidden features; these cases preview them.
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'backup_vm_restore_new,backup_instant_boot');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('while backup_instant_boot and backup_vm_restore_new are hidden', () => {
    beforeEach(() => {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    });

    it('POST /restore/instant-boot answers like a missing path and queues nothing', async () => {
      const res = await app.request('/backup/restore/instant-boot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ snapshotId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, vmName: 'Instant VM' }),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not Found', path: '/backup/restore/instant-boot' });
      expect(authorizeResilienceResourcesMock).not.toHaveBeenCalled();
      expect(selectMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('GET /restore/instant-boot/active answers like a missing path and reads nothing', async () => {
      const res = await app.request('/backup/restore/instant-boot/active', { headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not Found', path: '/backup/restore/instant-boot/active' });
      expect(selectMock).not.toHaveBeenCalled();
    });

    it.each([
      ['engine omitted (defaults to hyperv)', {}],
      ['engine hyperv', { engine: 'hyperv' }],
    ])('POST /restore/as-vm with %s answers like a missing path and creates nothing', async (_label, engine) => {
      const res = await app.request('/backup/restore/as-vm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          ...engine,
          snapshotId: SNAPSHOT_ID,
          targetDeviceId: DEVICE_ID,
          hypervisor: 'hyperv',
          vmName: 'Recovered VM',
        }),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not Found', path: '/backup/restore/as-vm' });
      expect(authorizeResilienceResourcesMock).not.toHaveBeenCalled();
      expect(selectMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('GET /restore/as-vm/estimate/:snapshotId is unchanged (shared with the rebuild engine)', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, size: 1024, hardwareProfile: null, metadata: null }]));
      const res = await app.request(`/backup/restore/as-vm/estimate/${SNAPSHOT_ID}`, { headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(200);
    });
  });

  it.each([
    ['/backup/restore/as-vm', { hypervisor: 'hyperv', vmName: 'Recovered VM' }],
    ['/backup/restore/instant-boot', { vmName: 'Instant VM' }],
  ])('%s refuses a promoted seed checkpoint before dispatch', async (path, extra) => {
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: DEVICE_ID, layoutManifest: { platform: 'windows' }, coverageKind: 'seed_checkpoint',
        seedPromotedAt: new Date(), seedDroppedAt: null, fileIndexStatus: 'complete',
      }]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, status: 'online' }]));
    const res = await app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, ...extra }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'checkpoint_selective_only' });
    expect(insertMock).not.toHaveBeenCalled();
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  describe('restore integrity', () => {
    const rows = () => {
      selectMock
        .mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, deviceId: 'source-device', layoutManifest: { platform: 'windows' }, snapshotId: 'snap-ext-001' }]))
        .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, status: 'online' }]));
    };

    it.each([
      ['/backup/restore/as-vm', 'VM_RESTORE_FROM_BACKUP', { hypervisor: 'hyperv', vmName: 'Recovered VM' }],
      ['/backup/restore/instant-boot', 'VM_INSTANT_BOOT', { vmName: 'Instant VM' }],
    ])('%s answers a step-up request without creating a job or a command', async (path, commandType, extra) => {
      rows();
      integrityGate.gate.mockResolvedValueOnce({ ok: false, status: 403, body: { code: 'STEP_UP_REQUIRED', error: 'confirm' } });
      const res = await app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ snapshotId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, ...extra }),
      });
      expect(res.status).toBe(403);
      expect(insertMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
      expect(integrityGate.gate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        snapshotDbId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, commandType, executingDeviceId: DEVICE_ID,
      }));
    });

    it('queues a confirmed instant boot with the command id its authorization is bound to', async () => {
      rows();
      integrityGate.gate.mockResolvedValueOnce({ ok: true, commandId: 'reserved-command' });
      const createdAt = new Date('2026-10-01T00:00:00.000Z');
      insertMock.mockReturnValueOnce(chainMock([{ id: RESTORE_JOB_ID, status: 'pending', snapshotId: SNAPSHOT_ID, deviceId: DEVICE_ID, createdAt }]));
      updateMock.mockReturnValue(chainMock([{ id: RESTORE_JOB_ID, status: 'pending', commandId: 'reserved-command', createdAt }]));
      queueCommandForExecutionMock.mockResolvedValue({ command: { id: 'reserved-command', status: 'pending' } });
      const res = await app.request('/backup/restore/instant-boot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ snapshotId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, vmName: 'Instant VM' }),
      });
      expect(res.status).toBe(201);
      expect(queueCommandForExecutionMock.mock.lastCall?.[3]).toEqual({ userId: 'user-123', commandId: 'reserved-command' });
    });
  });

  it('denies cross-site VM restore before loading snapshot metadata or creating a job', async () => {
    authorizeResilienceResourcesMock.mockRejectedValueOnce(
      new ResilienceAuthorizationError(403, 'site_access_denied')
    );

    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        snapshotId: SNAPSHOT_ID,
        targetDeviceId: DEVICE_ID,
        hypervisor: 'hyperv',
        vmName: 'Recovered VM',
      }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'site_access_denied' });
    expect(selectMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  it('validates required fields for restore as VM', async () => {
    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        snapshotId: SNAPSHOT_ID,
        hypervisor: 'hyperv',
        vmName: 'Recovered VM',
      }),
    });

    expect(res.status).toBe(400);
  });

  it('validates required fields for instant boot', async () => {
    const res = await app.request('/backup/restore/instant-boot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        snapshotId: SNAPSHOT_ID,
        targetDeviceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      }),
    });

    expect(res.status).toBe(400);
  });

  describe.each([
    ['/backup/restore/as-vm', { hypervisor: 'hyperv' }],
    ['/backup/restore/instant-boot', {}],
  ])('POST %s for a backup that cannot become a machine', (path, extra) => {
    it.each([
      ['a SQL Server backup', { backupType: 'database', metadata: { backupKind: 'mssql_database' } }, 'database'],
      ['a SQL Server log backup typed as files', { backupType: 'file', metadata: { backupKind: 'mssql_backup' } }, 'database'],
      ['a Hyper-V export', { backupType: 'application', metadata: { backupKind: 'hyperv_export' } }, 'virtual_machine'],
      ['a Linux system', { backupType: 'system_image', layoutManifest: { platform: 'linux' } }, 'platform'],
    ])('answers 400 for %s and queues nothing', async (_name, row, reason) => {
      selectMock.mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, snapshotId: 'snap-ext-001', ...row }]));
      const res = await app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ snapshotId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, vmName: 'VM', ...extra }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'snapshot_not_vm_restorable', reason, error: expect.any(String) });
      expect(integrityGate.gate).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it.each(['macos', 'linux'])('answers 400 for a file backup of a %s device', async (osType) => {
      selectMock
        .mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, snapshotId: 'snap-ext-001', deviceId: 'source-1', backupType: 'file' }]))
        .mockReturnValueOnce(chainMock([{ id: 'source-1', osType }]));
      const res = await app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ snapshotId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, vmName: 'VM', ...extra }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'snapshot_not_vm_restorable', reason: 'platform' });
      expect(integrityGate.gate).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('answers 400 for a system state without the files of the machine', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, jobId: 'job-1', snapshotId: 'snap-ext-001', backupType: 'system_image', layoutManifest: { platform: 'windows' } }]))
        .mockReturnValueOnce(chainMock([{ id: 'job-1', modeTargets: { includeSystemState: true } }]));
      const res = await app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ snapshotId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, vmName: 'VM', ...extra }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'snapshot_not_vm_restorable', reason: 'system_state' });
    });
  });

  it('creates a VM restore job and persists the queued command id', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, snapshotId: 'snap-ext-001' }]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, status: 'online' }]));
    insertMock.mockReturnValueOnce(
      chainMock([{
        id: RESTORE_JOB_ID,
        status: 'pending',
        snapshotId: SNAPSHOT_ID,
        deviceId: DEVICE_ID,
        createdAt: new Date('2026-03-30T00:00:00.000Z'),
      }])
    );
    updateMock.mockReturnValue(
      chainMock([{
        id: RESTORE_JOB_ID,
        status: 'running',
        snapshotId: SNAPSHOT_ID,
        deviceId: DEVICE_ID,
        commandId: COMMAND_ID,
        createdAt: new Date('2026-03-30T00:00:00.000Z'),
      }])
    );
    queueCommandForExecutionMock.mockResolvedValue({
      command: { id: COMMAND_ID, status: 'sent' },
    });

    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        snapshotId: SNAPSHOT_ID,
        targetDeviceId: DEVICE_ID,
        hypervisor: 'hyperv',
        vmName: 'Recovered VM',
        switchName: 'Default Switch',
        vmSpecs: {
          memoryMb: 8192,
          cpuCount: 4,
          diskSizeGb: 120,
        },
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.status).toBe('running');
    expect(body.commandId).toBe(COMMAND_ID);
    expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
      DEVICE_ID,
      'VM_RESTORE_FROM_BACKUP',
      {
        restoreJobId: RESTORE_JOB_ID,
        snapshotId: 'snap-ext-001',
        vmName: 'Recovered VM',
        memoryMb: 8192,
        cpuCount: 4,
        diskSizeGb: 120,
        switchName: 'Default Switch',
      },
      { userId: 'user-123' }
    );
  });

  it('returns the updated instant boot restore job state after dispatch', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, snapshotId: 'snap-ext-001' }]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, status: 'online' }]));
    insertMock.mockReturnValueOnce(
      chainMock([{
        id: RESTORE_JOB_ID,
        status: 'pending',
        snapshotId: SNAPSHOT_ID,
        deviceId: DEVICE_ID,
        createdAt: new Date('2026-03-30T00:00:00.000Z'),
      }])
    );
    updateMock.mockReturnValue(
      chainMock([{
        id: RESTORE_JOB_ID,
        status: 'running',
        snapshotId: SNAPSHOT_ID,
        deviceId: DEVICE_ID,
        commandId: COMMAND_ID,
        createdAt: new Date('2026-03-30T00:00:00.000Z'),
      }])
    );
    queueCommandForExecutionMock.mockResolvedValue({
      command: { id: COMMAND_ID, status: 'sent' },
    });

    const res = await app.request('/backup/restore/instant-boot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        snapshotId: SNAPSHOT_ID,
        targetDeviceId: DEVICE_ID,
        vmName: 'Instant VM',
        vmSpecs: {
          memoryMb: 4096,
          cpuCount: 2,
          diskSizeGb: 80,
        },
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.status).toBe('running');
    expect(body.commandId).toBe(COMMAND_ID);
    expect(runOutsideDbContextMock).toHaveBeenCalled();
  });

  it('keeps instant boot jobs visible while background sync is active', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: RESTORE_JOB_ID,
      status: 'completed',
      snapshotId: SNAPSHOT_ID,
      deviceId: DEVICE_ID,
      startedAt: new Date('2026-03-30T00:00:00.000Z'),
      completedAt: new Date('2026-03-30T01:00:00.000Z'),
      targetConfig: {
        mode: 'instant_boot',
        vmName: 'Instant VM',
        result: {
          backgroundSyncActive: true,
          syncProgress: 74,
        },
      },
      hostDeviceName: 'host-1',
    }]));

    const res = await app.request('/backup/restore/instant-boot/active', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].status).toBe('running');
    expect(body[0].syncProgress).toBe(74);
  });

  it('fails the restore job immediately when the target device is offline', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, snapshotId: 'snap-ext-001' }]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, status: 'offline' }]));
    insertMock.mockReturnValueOnce(
      chainMock([{
        id: RESTORE_JOB_ID,
        status: 'pending',
        snapshotId: SNAPSHOT_ID,
        deviceId: DEVICE_ID,
        createdAt: new Date('2026-03-30T00:00:00.000Z'),
      }])
    );
    updateMock.mockReturnValue(chainMock([]));
    queueCommandForExecutionMock.mockResolvedValue({
      error: 'Device is offline, cannot execute command',
    });

    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        snapshotId: SNAPSHOT_ID,
        targetDeviceId: DEVICE_ID,
        hypervisor: 'hyperv',
        vmName: 'Recovered VM',
      }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('Device is offline, cannot execute command');
  });

  it.each([
    ['/backup/restore/as-vm', { hypervisor: 'hyperv', vmName: 'Recovered VM' }],
    ['/backup/restore/instant-boot', { vmName: 'Instant VM' }],
  ])("%s fails the restore job and answers 409 TENANT_INACTIVE when the device's organization or partner is not active", async (path, extra) => {
    selectMock
      .mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, snapshotId: 'snap-ext-001' }]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, status: 'online' }]));
    insertMock.mockReturnValueOnce(
      chainMock([{
        id: RESTORE_JOB_ID,
        status: 'pending',
        snapshotId: SNAPSHOT_ID,
        deviceId: DEVICE_ID,
        createdAt: new Date('2026-03-30T00:00:00.000Z'),
      }])
    );
    const failedJob = chainMock([]);
    updateMock.mockReturnValue(failedJob);
    queueCommandForExecutionMock.mockResolvedValue({
      error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      refusal: 'tenant_inactive',
    });

    const res = await app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, ...extra }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
    expect(failedJob.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(vi.mocked(recordBackupDispatchFailure)).toHaveBeenCalledWith('manual_restore', 'enqueue_failed');
    expect(vi.mocked(writeRouteAudit)).not.toHaveBeenCalled();
  });

  it('returns a VM restore estimate', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: SNAPSHOT_ID,
      orgId: ORG_ID,
      size: 50 * 1024 * 1024 * 1024,
      hardwareProfile: {
        cpuCores: 4,
        totalMemoryMB: 8192,
        disks: [{ sizeBytes: 80 * 1024 * 1024 * 1024 }],
      },
      metadata: {
        platform: 'hyperv',
        osVersion: 'Windows Server 2022',
      },
    }]));

    const res = await app.request(`/backup/restore/as-vm/estimate/${SNAPSHOT_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.memoryMb).toBe(8192);
    expect(body.cpuCount).toBe(4);
    expect(body.diskSizeGb).toBe(100);
    expect(body.platform).toBe('hyperv');
  });
});

describe('vm restore routes — rebuild engine', () => {
  let app: Hono;

  const rebuildBody = {
    engine: 'rebuild',
    snapshotId: SNAPSHOT_ID,
    rebuildHostDeviceId: HOST_ID,
    outputPath: '/srv/rebuild/dev-1.vhdx',
    imageSizeGb: 120,
  };

  function mockHappyPath(platform: 'linux' | 'windows' = 'linux') {
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_ID,
        orgId: ORG_ID,
        snapshotId: 'snap-ext-001',
        deviceId: DEVICE_ID,
        layoutManifest: { platform, disks: [] },
        bareMetalRestorable: true,
      }]))
      .mockReturnValueOnce(chainMock([{ id: HOST_ID, status: 'online', osType: platform }]));
    insertMock.mockReturnValueOnce(
      chainMock([{
        id: RESTORE_JOB_ID,
        status: 'pending',
        snapshotId: SNAPSHOT_ID,
        deviceId: HOST_ID,
        createdAt: new Date('2026-03-30T00:00:00.000Z'),
      }])
    );
    updateMock.mockReturnValue(
      chainMock([{
        id: RESTORE_JOB_ID,
        status: 'pending',
        snapshotId: SNAPSHOT_ID,
        deviceId: HOST_ID,
        commandId: COMMAND_ID,
        createdAt: new Date('2026-03-30T00:00:00.000Z'),
      }])
    );
    createBareMetalRecoveryMock.mockResolvedValue({
      row: { id: RECOVERY_ID, deviceId: DEVICE_ID, snapshotId: SNAPSHOT_ID, status: 'created' },
      code: 'ABC-DEF-GHJ',
    });
    mintRecoveryTokenForRecoveryMock.mockResolvedValue({ token: 'plaintext-token', tokenId: TOKEN_ID });
    queueBareMetalRebuildMock.mockResolvedValue({ command: { id: COMMAND_ID, status: 'queued' }, error: null });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    authorizeResilienceResourcesMock.mockResolvedValue({ resources: [] });
    integrityGate.check.mockResolvedValue({ ok: true, authorizationReason: null });
    integrityGate.record.mockResolvedValue('authorization-1');
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', authState);
      return next();
    });
    app = new Hono();
    app.use('*', authMiddleware);
    app.route('/backup', vmRestoreRoutes);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('starts a rebuild while backup_vm_restore_new and backup_instant_boot are hidden (the rebuild engine is not gated)', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    mockHappyPath();

    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(rebuildBody),
    });

    expect(res.status).toBe(202);
    expect(createBareMetalRecoveryMock).toHaveBeenCalled();
    expect(queueBareMetalRebuildMock).toHaveBeenCalled();
  });

  describe('restore integrity', () => {
    it('checks the rebuild of the snapshot\'s own device and answers a step-up request without creating anything', async () => {
      mockHappyPath();
      integrityGate.check.mockResolvedValueOnce({
        ok: false, status: 403, body: { code: 'STEP_UP_REQUIRED', error: 'confirm', stepUp: { operation: 'backup_unattested_restore' } },
      });
      const res = await app.request('/backup/restore/as-vm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ ...rebuildBody, stepUpGrant: '66666666-6666-4666-8666-666666666666' }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ code: 'STEP_UP_REQUIRED', error: 'confirm', stepUp: { operation: 'backup_unattested_restore' } });
      expect(integrityGate.check).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        snapshotDbId: SNAPSHOT_ID,
        targetDeviceId: DEVICE_ID,
        commandType: 'bare_metal_rebuild',
        stepUpGrant: '66666666-6666-4666-8666-666666666666',
        confirmUnattestedRestore: undefined,
        // Read in the request context: the engine's org-scoped transaction
        // cannot see a partner-level technician's user row. With a grant to
        // consume, the factor state is not read up front.
        userEpochs: { authEpoch: 1, mfaEpoch: 2 },
        // The rebuild host runs the command.
        executingDeviceId: HOST_ID,
      });
      expect(createBareMetalRecoveryMock).not.toHaveBeenCalled();
      expect(queueBareMetalRebuildMock).not.toHaveBeenCalled();
    });

    it('records a confirmed rebuild\'s authorization bound to the recovery, in the same transaction', async () => {
      mockHappyPath();
      integrityGate.check.mockResolvedValueOnce({ ok: true, authorizationReason: 'unattested_legacy', confirmationMethod: 'mfa' });
      const res = await app.request('/backup/restore/as-vm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(rebuildBody),
      });
      expect(res.status).toBe(202);
      expect(integrityGate.record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ snapshotDbId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, commandType: 'bare_metal_rebuild' }),
        'unattested_legacy',
        { recoveryId: RECOVERY_ID },
        { inCurrentTransaction: true, confirmationMethod: 'mfa' },
      );
      // Without a grant, the factor state is read in the request context, not
      // the engine's org-scoped transaction; the epochs are not needed.
      expect(integrityGate.check).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userMfaProtected: false }));
      expect(integrityGate.check.mock.calls[0]?.[1]).not.toHaveProperty('userEpochs');
    });
  });

  it('rejects an identity field on the rebuild variant (server forces identity: new)', async () => {
    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ ...rebuildBody, identity: 'original' }),
    });

    expect(res.status).toBe(400);
    expect(createBareMetalRecoveryMock).not.toHaveBeenCalled();
  });

  it('rejects a relative or non-vhdx output path', async () => {
    for (const outputPath of ['relative/out.vhdx', '/srv/rebuild/out.img']) {
      const res = await app.request('/backup/restore/as-vm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ ...rebuildBody, outputPath }),
      });
      expect(res.status).toBe(400);
    }
  });

  it('answers 400 for a SQL Server backup and creates nothing', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: SNAPSHOT_ID, deviceId: DEVICE_ID, backupType: 'database', layoutManifest: null, metadata: { backupKind: 'mssql_backup' },
    }]));
    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(rebuildBody),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'snapshot_not_vm_restorable', reason: 'database' });
    expect(createBareMetalRecoveryMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(queueBareMetalRebuildMock).not.toHaveBeenCalled();
  });

  it('refuses a seed checkpoint even with a layout and a positive bare-metal verdict', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: SNAPSHOT_ID, deviceId: DEVICE_ID, layoutManifest: { platform: 'linux', disks: [] },
      bareMetalRestorable: true, coverageKind: 'seed_checkpoint',
    }]));
    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(rebuildBody),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'checkpoint_selective_only' });
    expect(createBareMetalRecoveryMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(queueBareMetalRebuildMock).not.toHaveBeenCalled();
  });

  it('returns 409 snapshot_not_bare_metal_restorable when the snapshot has no layout manifest', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: SNAPSHOT_ID,
      orgId: ORG_ID,
      snapshotId: 'snap-ext-001',
      deviceId: DEVICE_ID,
      layoutManifest: null,
      bareMetalRestorable: true,
    }]));

    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(rebuildBody),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'snapshot_not_bare_metal_restorable' });
    expect(createBareMetalRecoveryMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(queueBareMetalRebuildMock).not.toHaveBeenCalled();
  });

  it('authorizes the rebuild host as a device target and the snapshot as source', async () => {
    authorizeResilienceResourcesMock.mockRejectedValueOnce(
      new ResilienceAuthorizationError(403, 'site_access_denied')
    );

    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(rebuildBody),
    });

    expect(res.status).toBe(403);
    expect(authorizeResilienceResourcesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG_ID,
        operation: 'restore',
        refs: [
          { kind: 'snapshot', id: SNAPSHOT_ID, role: 'source' },
          { kind: 'device', id: HOST_ID, role: 'target' },
        ],
      })
    );
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('creates an identity:new recovery, mints the token, records the restore job and queues bare_metal_rebuild to the host', async () => {
    mockHappyPath();

    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(rebuildBody),
    });

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      jobId: RESTORE_JOB_ID,
      recoveryId: RECOVERY_ID,
      commandId: COMMAND_ID,
      status: 'queued',
    });

    expect(createBareMetalRecoveryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG_ID,
        snapshotId: SNAPSHOT_ID,
        identity: 'new',
        source: 'vm_restore',
        executingDeviceId: HOST_ID,
        createdBy: 'user-123',
      })
    );
    expect(mintRecoveryTokenForRecoveryMock).toHaveBeenCalledWith(
      expect.objectContaining({ recoveryId: RECOVERY_ID, orgId: ORG_ID })
    );

    // restore_jobs row: deviceId is the HOST (updateRestoreJobByCommandId
    // filters by the device that ran the command); the source device rides
    // in targetConfig.
    const insertChain = insertMock.mock.results[0]!.value;
    expect(insertChain.values).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG_ID,
        snapshotId: SNAPSHOT_ID,
        deviceId: HOST_ID,
        restoreType: 'full',
        status: 'pending',
        recoveryTokenId: TOKEN_ID,
        targetConfig: expect.objectContaining({
          mode: 'rebuild_vhdx',
          outputPath: '/srv/rebuild/dev-1.vhdx',
          rebuildHostDeviceId: HOST_ID,
          sourceDeviceId: DEVICE_ID,
          recoveryId: RECOVERY_ID,
        }),
      })
    );

    expect(queueBareMetalRebuildMock).toHaveBeenCalledWith({
      orgId: ORG_ID,
      hostDeviceId: HOST_ID,
      userId: 'user-123',
      payload: {
        recoveryId: RECOVERY_ID,
        token: 'plaintext-token',
        server: 'https://api.example.test',
        target: { kind: 'vhdx', path: '/srv/rebuild/dev-1.vhdx', imageSizeBytes: 120 * 1024 * 1024 * 1024 },
        identity: 'new',
      },
    });
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();

    // commandId persisted on the restore job.
    const updateChain = updateMock.mock.results[0]!.value;
    expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({ commandId: COMMAND_ID }));

    expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: ORG_ID,
        action: 'bmr.vm_restore.create',
        resourceType: 'restore_job',
        resourceId: RESTORE_JOB_ID,
        details: expect.objectContaining({
          engine: 'rebuild',
          snapshotId: SNAPSHOT_ID,
          rebuildHostDeviceId: HOST_ID,
          recoveryId: RECOVERY_ID,
          outputPath: '/srv/rebuild/dev-1.vhdx',
        }),
      })
    );
  });

  function snapshotWithPlatform(platform: 'linux' | 'windows' | undefined) {
    return chainMock([{
      id: SNAPSHOT_ID,
      orgId: ORG_ID,
      snapshotId: 'snap-ext-001',
      deviceId: DEVICE_ID,
      layoutManifest: platform ? { platform, disks: [] } : { disks: [] },
      bareMetalRestorable: true,
    }]);
  }

  async function postRebuild(body: Record<string, unknown>) {
    return app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(body),
    });
  }

  // W06d (Task 20): the host rule is a platform MATCH, not Linux-only.
  it('refuses a Windows rebuild host for a Linux snapshot with 409 rebuild_host_unsupported', async () => {
    selectMock
      .mockReturnValueOnce(snapshotWithPlatform('linux'))
      .mockReturnValueOnce(chainMock([{ id: HOST_ID, status: 'online', osType: 'windows' }]));

    const res = await postRebuild(rebuildBody);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: 'rebuild_host_unsupported',
      details: { osType: 'windows', snapshotPlatform: 'linux' },
    });
    expect(createBareMetalRecoveryMock).not.toHaveBeenCalled();
  });

  it('refuses a Linux rebuild host for a Windows snapshot with 409 rebuild_host_unsupported', async () => {
    selectMock
      .mockReturnValueOnce(snapshotWithPlatform('windows'))
      .mockReturnValueOnce(chainMock([{ id: HOST_ID, status: 'online', osType: 'linux' }]));

    const res = await postRebuild(rebuildBody);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: 'rebuild_host_unsupported',
      details: { osType: 'linux', snapshotPlatform: 'windows' },
    });
    expect(createBareMetalRecoveryMock).not.toHaveBeenCalled();
  });

  it('refuses a macOS rebuild host', async () => {
    selectMock
      .mockReturnValueOnce(snapshotWithPlatform('linux'))
      .mockReturnValueOnce(chainMock([{ id: HOST_ID, status: 'online', osType: 'macos' }]));

    const res = await postRebuild(rebuildBody);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'rebuild_host_unsupported' });
  });

  it('refuses a snapshot whose layout has no platform as snapshot_not_bare_metal_restorable', async () => {
    // Refused before the host lookup, so only the snapshot read is queued.
    selectMock.mockReturnValueOnce(snapshotWithPlatform(undefined));

    const res = await postRebuild(rebuildBody);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'snapshot_not_bare_metal_restorable' });
    expect(createBareMetalRecoveryMock).not.toHaveBeenCalled();
  });

  it('400s a request that includes hyperv for a Linux rebuild host', async () => {
    mockHappyPath();

    const res = await postRebuild({ ...rebuildBody, hyperv: { vmName: 'x' } });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ error: 'hyperv_requires_windows_host' });
    expect(body.message).toMatch(/^hyperv is only valid for Windows rebuild hosts/);
    expect(createBareMetalRecoveryMock).not.toHaveBeenCalled();
    expect(queueBareMetalRebuildMock).not.toHaveBeenCalled();
  });

  it('accepts a Windows snapshot on a Windows host with a drive-letter path and forwards hyperv to the command', async () => {
    mockHappyPath('windows');
    const outputPath = 'C:\\ProgramData\\Breeze\\rebuild\\out\\dev-1.vhdx';
    const hyperv = { vmName: 'w06-proof', switchName: 'lab-switch' };

    const res = await postRebuild({ ...rebuildBody, outputPath, hyperv });

    expect(res.status).toBe(202);
    expect(queueBareMetalRebuildMock).toHaveBeenCalledWith(expect.objectContaining({
      hostDeviceId: HOST_ID,
      payload: expect.objectContaining({
        target: expect.objectContaining({ kind: 'vhdx', path: outputPath }),
        identity: 'new',
        hyperv,
      }),
    }));
    expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ details: expect.objectContaining({ outputPath, hyperv }) }),
    );
  });

  // R32
  it.each([
    ['/srv/rebuild/x.vhdx', true],
    ['C:\\images\\x.vhdx', true],
    ['c:\\images\\X.VHDX', true],
    ['\\\\server\\share\\x.vhdx', false],
    ['x.vhdx', false],
    ['C:\\images\\x.img', false],
  ])('rebuildVhdxOutputPathSchema(%j) accepted === %s', (path, accepted) => {
    expect(rebuildVhdxOutputPathSchema.safeParse(path).success).toBe(accepted);
  });

  it('fails the restore job and cancels the recovery when the rebuild command cannot be queued', async () => {
    mockHappyPath();
    queueBareMetalRebuildMock.mockResolvedValue({ command: null, error: 'Device is offline, cannot execute command' });
    cancelBareMetalRecoveryMock.mockResolvedValue({ id: RECOVERY_ID, status: 'failed' });

    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(rebuildBody),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: 'Device is offline, cannot execute command' });
    expect(cancelBareMetalRecoveryMock).toHaveBeenCalledWith(
      expect.objectContaining({ recoveryId: RECOVERY_ID, orgId: ORG_ID })
    );
    // restore job marked failed
    const updateChain = updateMock.mock.results[0]!.value;
    expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
  });

  it("fails the restore job, cancels the recovery and answers 409 TENANT_INACTIVE when the rebuild host's organization or partner is not active", async () => {
    mockHappyPath();
    queueBareMetalRebuildMock.mockResolvedValue({
      command: null,
      error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      refusal: 'tenant_inactive',
    });
    cancelBareMetalRecoveryMock.mockResolvedValue({ id: RECOVERY_ID, status: 'failed' });

    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(rebuildBody),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
    expect(cancelBareMetalRecoveryMock).toHaveBeenCalledWith(
      expect.objectContaining({ recoveryId: RECOVERY_ID, orgId: ORG_ID })
    );
    const updateChain = updateMock.mock.results[0]!.value;
    expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(vi.mocked(writeRouteAudit)).not.toHaveBeenCalled();
  });

  it('still accepts the legacy Hyper-V payload without an engine field', async () => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'backup_vm_restore_new');
    selectMock
      .mockReturnValueOnce(chainMock([{ id: SNAPSHOT_ID, orgId: ORG_ID, snapshotId: 'snap-ext-001' }]))
      .mockReturnValueOnce(chainMock([{ id: DEVICE_ID, status: 'online' }]));
    insertMock.mockReturnValueOnce(chainMock([{ id: RESTORE_JOB_ID, status: 'pending', snapshotId: SNAPSHOT_ID, deviceId: DEVICE_ID, createdAt: new Date() }]));
    updateMock.mockReturnValue(chainMock([{ id: RESTORE_JOB_ID, status: 'running', snapshotId: SNAPSHOT_ID, deviceId: DEVICE_ID, commandId: COMMAND_ID, createdAt: new Date() }]));
    queueCommandForExecutionMock.mockResolvedValue({ command: { id: COMMAND_ID, status: 'sent' } });

    const res = await app.request('/backup/restore/as-vm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ snapshotId: SNAPSHOT_ID, targetDeviceId: DEVICE_ID, hypervisor: 'hyperv', vmName: 'Recovered VM' }),
    });

    expect(res.status).toBe(201);
    expect(queueBareMetalRebuildMock).not.toHaveBeenCalled();
    expect(createBareMetalRecoveryMock).not.toHaveBeenCalled();
  });
});
