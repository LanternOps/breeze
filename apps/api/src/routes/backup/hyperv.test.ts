import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { noteBeforeCommand } from '../../services/commandPhase';
import { Hono } from 'hono';
import { hypervRoutes } from './hyperv';

const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DEVICE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const VM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

vi.mock('../../services', () => ({}));

const executeCommandMock = vi.fn();
// The depth-0 dispatch entry point: recorded separately, answered by the same
// mock so every case can script the device's reply in one place.
const executeCommandWithSystemPrecheckSpy = vi.fn();
// Models withAuthDbAccessContext as a fresh transaction that COMMITS when its
// callback resolves: `stack` is the contexts open right now, `committed` the
// ids whose callback has finished.
const authDbContexts = { seq: 0, stack: [] as number[], committed: new Set<number>() };
function openAuthContext(): number | null {
  return authDbContexts.stack[authDbContexts.stack.length - 1] ?? null;
}
const callerPrecheckSpy = vi.fn();
const queueCommandForExecutionMock = vi.fn();
const dispatchTrackedDbRestoreMock = vi.fn();
vi.mock('./dbRestoreJob', () => ({
  dispatchTrackedDbRestore: (...args: unknown[]) => dispatchTrackedDbRestoreMock(...(args as [])),
}));

// The integrity check itself is covered in restoreIntegrityGate.test.ts; here
// only how the route uses its answer.
const integrityGate = vi.hoisted(() => ({ gate: vi.fn(), check: vi.fn(), record: vi.fn() }));
vi.mock('./restoreIntegrityGate', () => ({
  gateRestoreCommand: (...args: unknown[]) => integrityGate.gate(...args),
  checkRestoreIntegrityRequest: (...args: unknown[]) => integrityGate.check(...args),
  recordRequestAuthorization: (...args: unknown[]) => integrityGate.record(...args),
  restoreIntegrityResponse: (c: any, check: any) => c.json(check.body, check.status),
}));
const authorizeResilienceResourcesMock = vi.fn();
const resolveAllBackupAssignedDevicesMock = vi.fn();

function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'leftJoin', 'where', 'limit', 'for', 'returning', 'values', 'set']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  chain.onConflictDoUpdate = vi.fn(() => Promise.resolve(resolvedValue));
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

const selectMock = vi.fn(() => chainMock([]));
const insertMock = vi.fn(() => chainMock([]));
const updateMock = vi.fn(() => chainMock([]));

// D20b item A/D: resolveBackupWriteCommandDestination / resolveBackupProviderConfig
// (services/backupProviderConfig.ts) run for real against the mocked db, so
// every on-demand backup/restore request now needs a backup_configs row
// queued for the destination-resolution select.
function queueDestinationConfigSelect(
  overrides: Partial<{ provider: string; providerConfig: unknown; encryption: boolean }> = {}
) {
  selectMock.mockReturnValueOnce(chainMock([{
    provider: 'local',
    providerConfig: { path: '/tmp/backups' },
    encryption: false,
    ...overrides,
  }]));
}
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
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
}));

vi.mock('../../db/schema', () => ({
  devices: {
    id: 'devices.id',
    orgId: 'devices.org_id',
    displayName: 'devices.display_name',
    hostname: 'devices.hostname',
    osType: 'devices.os_type',
    status: 'devices.status',
  },
  backupJobs: {
    id: 'backup_jobs.id',
  },
  backupSnapshots: {
    id: 'backup_snapshots.id',
    orgId: 'backup_snapshots.org_id',
    snapshotId: 'backup_snapshots.snapshot_id',
    metadata: 'backup_snapshots.metadata',
    configId: 'backup_snapshots.config_id',
  },
  backupConfigs: {
    id: 'backup_configs.id',
    orgId: 'backup_configs.org_id',
    provider: 'backup_configs.provider',
    providerConfig: 'backup_configs.provider_config',
    encryption: 'backup_configs.encryption',
  },
  hypervVms: {
    id: 'hyperv_vms.id',
    orgId: 'hyperv_vms.org_id',
    deviceId: 'hyperv_vms.device_id',
    vmId: 'hyperv_vms.vm_id',
    vmName: 'hyperv_vms.vm_name',
  },
}));

const writeRouteAuditMock = vi.fn();

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: (...args: unknown[]) => writeRouteAuditMock(...(args as [])),
}));

const resolveBackupConfigForDeviceMock = vi.fn();
vi.mock('../../services/featureConfigResolver', () => ({
  // Pass-through of the real helper (unit-tested in featureConfigResolver.backupSelectionSpecs.test.ts).
  hypervStagingDirFromSettings: (s: { targets?: { stagingDir?: string } } | null | undefined) => s?.targets?.stagingDir,
  resolveAllBackupAssignedDevices: (...args: unknown[]) =>
    resolveAllBackupAssignedDevicesMock(...(args as [])),
  resolveBackupConfigForDevice: (...args: unknown[]) =>
    resolveBackupConfigForDeviceMock(...(args as [])),
  effectiveBackupModes: (entry: { selectionSpecs: Array<{ backupMode: string }> | null; settings: { backupMode: string } | null }) =>
    entry.selectionSpecs
      ? entry.selectionSpecs.map((spec) => spec.backupMode)
      : entry.settings
        ? [entry.settings.backupMode]
        : [],
}));

const applyBackupCommandResultToJobMock = vi.fn();
const markBackupJobFailedIfInFlightMock = vi.fn();
vi.mock('../../services/backupResultPersistence', () => ({
  applyBackupCommandResultToJob: (...args: unknown[]) =>
    applyBackupCommandResultToJobMock(...(args as [])),
  markBackupJobFailedIfInFlight: (...args: unknown[]) =>
    markBackupJobFailedIfInFlightMock(...(args as [])),
}));

// D20-C: keep the REAL isBackupQueuedAck/isBackupStartedAck predicates (pure,
// no DB) and mock only the DB-touching applyBackupStartedAck.
const applyBackupStartedAckMock = vi.fn();
vi.mock('../../services/backupProgress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/backupProgress')>();
  return {
    ...actual,
    applyBackupStartedAck: (...args: unknown[]) => applyBackupStartedAckMock(...(args as [])),
  };
});

vi.mock('../../services/commandQueue', () => ({
  DEVICE_UNREACHABLE_ERROR: 'Device is unreachable',
  executeCommand: (...args: unknown[]) => executeCommandMock(...(args as [])),
  executeCommandWithSystemPrecheck: (...args: unknown[]) => {
    executeCommandWithSystemPrecheckSpy(...args);
    return executeCommandMock(...(args as []));
  },
  // The caller's own context gates the precheck; the answer comes from the same mock.
  executeCommandWithCallerPrecheck: (
    deviceId: unknown, type: unknown, payload: unknown, context: unknown, options: unknown,
  ) => {
    callerPrecheckSpy({ context, options, heldContext: openAuthContext() });
    return executeCommandMock(...([deviceId, type, payload, options] as unknown as []));
  },
  queueCommandForExecution: (...args: unknown[]) => queueCommandForExecutionMock(...(args as [])),
  CommandTypes: {
    HYPERV_DISCOVER: 'HYPERV_DISCOVER',
    HYPERV_BACKUP: 'HYPERV_BACKUP',
    HYPERV_CHECKPOINT: 'HYPERV_CHECKPOINT',
    HYPERV_VM_STATE: 'HYPERV_VM_STATE',
    HYPERV_RESTORE: 'HYPERV_RESTORE',
  },
}));

vi.mock('../../services/resilienceSiteAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/resilienceSiteAuthorization')>();
  return {
    ...actual,
    authorizeResilienceResources: (...args: unknown[]) => authorizeResilienceResourcesMock(...args),
  };
});

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', authState);
    return next();
  }),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => (c: any, next: any) => next()),
  dbAccessContextFromAuth: vi.fn((auth: any) => ({ scope: auth.scope, orgId: auth.orgId })),
  withAuthDbAccessContext: vi.fn(async (_auth: any, fn: any) => {
    const id = ++authDbContexts.seq;
    authDbContexts.stack.push(id);
    try {
      return await fn();
    } finally {
      authDbContexts.stack.pop();
      authDbContexts.committed.add(id);
    }
  }),
}));

import { authMiddleware, withAuthDbAccessContext } from '../../middleware/auth';
import { ResilienceAuthorizationError } from '../../services/resilienceSiteAuthorization';
import { BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE } from '../../services/backupReadHelperGate';
import {
  BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE,
  HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE,
  HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE,
} from '../../services/backupWriteHelperGate';
import { TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } from '../../services/tenantWorkEligibility';
import { tenantStateByDevice } from '../../__tests__/tenantWorkFixture';

describe('hyperv routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    integrityGate.gate.mockResolvedValue({ ok: true });
    integrityGate.check.mockResolvedValue({ ok: true, authorizationReason: null });
    integrityGate.record.mockResolvedValue('authorization-1');
    authDbContexts.seq = 0;
    authDbContexts.stack = [];
    authDbContexts.committed = new Set();
    selectMock.mockReset();
    selectMock.mockImplementation(() => chainMock([]));
    authState = {
      principal: { kind: 'user_session' },
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: ORG_ID,
      token: { sub: 'user-123' },
    };
    authorizeResilienceResourcesMock.mockResolvedValue({ resources: [] });
    resolveBackupConfigForDeviceMock.mockResolvedValue({
      configId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      featureLinkId: '99999999-9999-4999-8999-999999999999',
    });
    resolveAllBackupAssignedDevicesMock.mockReset();
    applyBackupCommandResultToJobMock.mockResolvedValue({
      snapshotDbId: '55555555-5555-4555-8555-555555555555',
      providerSnapshotId: 'hyperv-accounting-1',
    });
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', authState);
      return next();
    });
    app = new Hono();
    app.use('*', authMiddleware);
    app.route('/backup/hyperv', hypervRoutes);
  });

  it('denies a source-site Hyper-V restore before metadata or command side effects', async () => {
    authorizeResilienceResourcesMock.mockRejectedValueOnce(
      new ResilienceAuthorizationError(403, 'site_access_denied')
    );

    const res = await app.request('/backup/hyperv/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        vmName: 'Recovered VM',
        generateNewId: true,
      }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'site_access_denied' });
    expect(selectMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(executeCommandMock).not.toHaveBeenCalled();
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  it('returns an empty Hyper-V VM list', async () => {
    selectMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/hyperv/vms', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.vms).toEqual([]);
    expect(body.total).toBe(0);
  });

  it('names the host of each VM, also of one without a Hyper-V backup policy', async () => {
    resolveAllBackupAssignedDevicesMock.mockClear();
    selectMock.mockReturnValueOnce(chainMock([
      { id: 'v-1', deviceId: 'device-1', vmName: 'dc-01', deviceDisplayName: 'Main host', deviceHostname: 'hv-01' },
      { id: 'v-2', deviceId: 'device-2', vmName: 'dc-01', deviceDisplayName: '', deviceHostname: 'hv-02' },
      { id: 'v-3', deviceId: 'device-3', vmName: 'dc-01', deviceDisplayName: null, deviceHostname: null },
    ]));
    const res = await app.request('/backup/hyperv/vms', { headers: { Authorization: 'Bearer token' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      vms: [
        { id: 'v-1', deviceId: 'device-1', vmName: 'dc-01', deviceName: 'Main host', deviceHostname: 'hv-01' },
        { id: 'v-2', deviceId: 'device-2', vmName: 'dc-01', deviceName: 'hv-02', deviceHostname: 'hv-02' },
        { id: 'v-3', deviceId: 'device-3', vmName: 'dc-01', deviceName: null, deviceHostname: null },
      ],
      total: 3,
    });
    // The names do not come from the backup policies.
    expect(resolveAllBackupAssignedDevicesMock).not.toHaveBeenCalled();
  });

  it('returns only Hyper-V-protected Windows discovery targets', async () => {
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([
      {
        deviceId: 'host-1',
        configId: 'config-1',
        settings: { backupMode: 'hyperv' },
      },
      {
        deviceId: 'host-2',
        configId: 'config-2',
        settings: { backupMode: 'file' },
      },
      {
        deviceId: 'host-3',
        configId: null,
        settings: { backupMode: 'hyperv' },
      },
    ]);
    selectMock.mockReturnValueOnce(chainMock([
      {
        id: 'host-1',
        displayName: 'hyperv-01',
        hostname: 'hyperv-01.local',
        osType: 'windows',
        status: 'online',
      },
    ]));

    const res = await app.request('/backup/hyperv/discovery-targets', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(resolveAllBackupAssignedDevicesMock).toHaveBeenCalledWith(ORG_ID);
    expect((await res.json()).data).toEqual([
      expect.objectContaining({
        id: 'host-1',
        displayName: 'hyperv-01',
        eligible: true,
      }),
    ]);
  });

  it('dispatches Hyper-V discovery for a device', async () => {
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify([]),
    });

    const res = await app.request(`/backup/hyperv/discover/${DEVICE_ID}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.vms).toEqual([]);
    expect(body.total).toBe(0);
  });

  it.each([
    ['discovery', `/backup/hyperv/discover/${DEVICE_ID}`, undefined],
    ['checkpoint action', `/backup/hyperv/checkpoints/${DEVICE_ID}/${VM_ID}`, { action: 'apply', checkpointName: 'Base' }],
    ['power action', `/backup/hyperv/vm-state/${DEVICE_ID}/${VM_ID}`, { state: 'stop' }],
  ])('answers 503, not success, when the host does not answer a %s in time', async (_name, path, body) => {
    selectMock.mockReturnValueOnce(chainMock([{ id: VM_ID, orgId: ORG_ID, deviceId: DEVICE_ID, vmId: 'vm-guid-1', vmName: 'App VM' }]));
    executeCommandMock.mockResolvedValueOnce({ status: 'timeout', error: 'timed out' });
    const res = await app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    expect(executeCommandMock).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'command_timeout' });
  });

  it('answers 503 with the job when the host does not answer a backup in time, and leaves the job alone', async () => {
    insertMock.mockReturnValueOnce(chainMock([{ id: 'job-1' }]));
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({ status: 'timeout', error: 'Command timed out after 600000ms' });

    const res = await app.request('/backup/hyperv/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, vmName: 'App VM' }),
    });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'The host did not answer in time', code: 'command_timeout', backupJobId: 'job-1',
    });
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    expect(markBackupJobFailedIfInFlightMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).toHaveBeenCalledTimes(1);
    expect(writeRouteAuditMock.mock.calls[0]?.[1]).toEqual({
      orgId: ORG_ID,
      action: 'hyperv.backup',
      resourceType: 'device',
      resourceId: DEVICE_ID,
      result: 'dispatched',
      details: {
        vmName: 'App VM', consistencyType: 'application', backupJobId: 'job-1', code: 'command_timeout',
      },
    });
  });

  it('fails the job at once when the backup was never sent, and says so', async () => {
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({ configId: 'config-1', featureLinkId: 'feature-1' });
    insertMock.mockReturnValueOnce(chainMock([{ id: 'job-1' }]));
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({ status: 'timeout', error: 'Command timed out after 600000ms', neverSent: true });

    const res = await app.request('/backup/hyperv/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, vmName: 'App VM' }),
    });

    const error = 'The backup was never sent to the host, so it did not run';
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error, code: 'command_not_sent', backupJobId: 'job-1' });
    expect(markBackupJobFailedIfInFlightMock).toHaveBeenCalledWith('job-1', error);
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock.mock.calls.map(([, entry]) => entry)).toEqual([expect.objectContaining({
      action: 'hyperv.backup', result: 'failure', details: expect.objectContaining({ backupJobId: 'job-1', code: 'command_not_sent' }),
    })]);
  });

  it.each([
    ['checkpoint action', `/backup/hyperv/checkpoints/${DEVICE_ID}/${VM_ID}`, { action: 'apply', checkpointName: 'Base' }],
    ['power action', `/backup/hyperv/vm-state/${DEVICE_ID}/${VM_ID}`, { state: 'stop' }],
  ])('does not call a %s failed when the agent lost its helper while it ran', async (_name, path, body) => {
    const send = async (error: string) => {
      selectMock.mockReturnValueOnce(chainMock([{ id: VM_ID, orgId: ORG_ID, deviceId: DEVICE_ID, vmId: 'vm-guid-1', vmName: 'App VM' }]));
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error });
      return app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(body),
      });
    };
    for (const lost of ['session closed while waiting for response', 'sessionbroker: command timed out']) {
      const res = await send(`backup command failed: ${lost}`);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'command_timeout' });
    }
    const failed = await send('hyperv: checkpoint operation failed');
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: 'hyperv: checkpoint operation failed', code: 'command_failed' });
  });

  it.each([
    ['a list', JSON.stringify([{ id: 'vm-1', name: 'A' }]), { outcome: 'stored', found: 1 }],
    ['an empty list', 'null', { outcome: 'stored', found: 0 }],
    ['no list', JSON.stringify({ message: 'x' }), { outcome: 'unreadable' }],
    ['no JSON', 'oops', { outcome: 'unreadable' }],
    ['nothing', '', { outcome: 'unreadable' }],
  ])('says what became of a discovery that answered with %s', async (_name, stdout, discovery) => {
    executeCommandMock.mockResolvedValueOnce({ status: 'completed', stdout });
    const res = await app.request(`/backup/hyperv/discover/${DEVICE_ID}`, { method: 'POST', headers: { Authorization: 'Bearer token' } });
    expect(res.status).toBe(200);
    expect((await res.json()).discovery).toEqual(discovery);
  });

  // D20-F: with the stdout double-encoded (any agent still on a pre-D20-B
  // build), this route's existing double-unwrap (`typeof parsed === 'string'
  // ? JSON.parse(parsed) : parsed`) already tolerated it — this pins that it
  // keeps working now that the unwrap runs through the shared
  // parseAgentJsonStdout instead of a bespoke inline check.
  it('D20-F: persists hypervVms from a double-encoded discovery payload (pre-fix agent)', async () => {
    const vms = [{ id: 'vm-1', name: 'Accounting VM', generation: 2, state: 'running' }];
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify(JSON.stringify(vms)),
    });

    const res = await app.request(`/backup/hyperv/discover/${DEVICE_ID}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(1);
    expect(body.vms[0]).toMatchObject({ id: 'vm-1', name: 'Accounting VM' });
    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  it('validates required Hyper-V backup fields', async () => {
    const res = await app.request('/backup/hyperv/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
      }),
    });

    expect(res.status).toBe(400);
  });

  it('dispatches provider-backed Hyper-V backup without an export path', async () => {
    insertMock.mockReturnValueOnce(
      chainMock([{ id: '44444444-4444-4444-8444-444444444444' }])
    );
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify({
        snapshotId: 'hyperv-accounting-1',
        filesBackedUp: 2,
        bytesBackedUp: 1024,
        backupType: 'application',
        metadata: { backupKind: 'hyperv_export', vmName: 'Accounting VM' },
        snapshot: { id: 'hyperv-accounting-1', size: 1024, files: [] },
      }),
    });

    const res = await app.request('/backup/hyperv/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        vmName: 'Accounting VM',
        consistencyType: 'application',
      }),
    });

    expect(res.status).toBe(200);
    expect(executeCommandMock).toHaveBeenCalledWith(
      DEVICE_ID,
      'HYPERV_BACKUP',
      {
        // D20-E: lets agentWs.ts's processCommandResult (and
        // handleProviderBackedBackupResult) correlate the REAL terminal
        // result — which arrives as a second, unsolicited command_result
        // frame after a queue-admission ack — back to this backup_jobs row.
        jobId: '44444444-4444-4444-8444-444444444444',
        // D20b item A: same provider/providerConfig/storageEncryption shape
        // backupWorker.ts attaches to a profile-scheduled hyperv_backup — the
        // helper only builds a manager from THIS payload when it has no
        // agent.yaml backup config, which is the normal state for every
        // policy-managed device.
        configId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        provider: 'local',
        providerConfigRef: { configId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', orgId: ORG_ID },
        storageEncryption: { required: false, mode: 'disabled' },
        vmName: 'Accounting VM',
        consistencyType: 'application',
      },
      expect.objectContaining({ userId: 'user-123' })
    );
    expect(applyBackupCommandResultToJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: '44444444-4444-4444-8444-444444444444',
        resultStatus: 'completed',
      })
    );
  });

  // The helper's write session is minted when the command is DELIVERED, on
  // the delivery path's own connection, and only for a backup job that
  // connection can see. A job inserted in the request transaction is still
  // uncommitted when executeCommand pushes the command, so delivery found no
  // live job and sent the storage destination instead of a write session.
  it('commits the backup job before dispatching the backup, and dispatches holding no context', async () => {
    let insertedIn: number | null = null;
    insertMock.mockImplementationOnce(() => {
      insertedIn = openAuthContext();
      return chainMock([{ id: '44444444-4444-4444-8444-444444444444' }]);
    });
    queueDestinationConfigSelect({ provider: 's3', providerConfig: { endpoint: 'https://storage.example.com', bucket: 'b', accessKeyId: 'AKIA', secretAccessKey: 'secret' } });
    let dispatchState: { open: number | null; jobCommitted: boolean } | null = null;
    executeCommandMock.mockImplementationOnce(async () => {
      dispatchState = { open: openAuthContext(), jobCommitted: insertedIn !== null && authDbContexts.committed.has(insertedIn) };
      return { status: 'completed', stdout: JSON.stringify({ queued: true }) };
    });
    let ackIn: number | null = null;
    applyBackupStartedAckMock.mockImplementationOnce(async () => { ackIn = openAuthContext(); });

    const res = await app.request('/backup/hyperv/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, vmName: 'Accounting VM', consistencyType: 'application' }),
    });

    expect(res.status).toBe(202);
    // The job row was written inside a short context of its own...
    expect(insertedIn).not.toBeNull();
    // ...that had committed by the time the command was dispatched, and the
    // dispatch (which waits on the device) held no context at all.
    expect(dispatchState).toEqual({ open: null, jobCommitted: true });
    // No context is held across the wait, so the precheck opens its own and
    // must be told which organization the request decided under.
    expect(executeCommandWithSystemPrecheckSpy).toHaveBeenCalledWith(
      DEVICE_ID,
      'HYPERV_BACKUP',
      expect.objectContaining({ jobId: '44444444-4444-4444-8444-444444444444' }),
      expect.objectContaining({ userId: 'user-123', expectedOrgId: ORG_ID }),
    );
    // Recording the device's reply writes the job again, in a fresh context.
    expect(ackIn).not.toBeNull();
    expect(ackIn).not.toBe(insertedIn);
  });

  it('writes a failed result into a context of its own after the dispatch', async () => {
    insertMock.mockReturnValueOnce(chainMock([{ id: '44444444-4444-4444-8444-444444444444' }]));
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'helper crashed', stdout: 'not json' });
    let appliedIn: number | null = null;
    applyBackupCommandResultToJobMock.mockImplementationOnce(async () => {
      appliedIn = openAuthContext();
      return { applied: true, snapshotDbId: null, providerSnapshotId: null };
    });

    const res = await app.request('/backup/hyperv/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, vmName: 'Accounting VM', consistencyType: 'application' }),
    });

    expect(res.status).toBe(500);
    // The device's own error, not a remark about output it could not explain itself with.
    expect(applyBackupCommandResultToJobMock).toHaveBeenCalledWith(expect.objectContaining({
      jobId: '44444444-4444-4444-8444-444444444444', resultStatus: 'failed', result: { error: 'helper crashed' },
    }));
    expect(appliedIn).not.toBeNull();
  });

  it('records the destination storage identity on the on-demand job it creates', async () => {
    const jobInsert = chainMock([{ id: '44444444-4444-4444-8444-444444444444' }]);
    insertMock.mockReturnValueOnce(jobInsert);
    queueDestinationConfigSelect({ provider: 's3', providerConfig: { endpoint: 'https://Storage.Example.com:9443', bucket: 'Backups', accessKeyId: 'AKIA', secretAccessKey: 'secret' } });
    executeCommandMock.mockResolvedValueOnce({ status: 'completed', stdout: JSON.stringify({ queued: true }) });

    const res = await app.request('/backup/hyperv/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, vmName: 'Accounting VM', consistencyType: 'application' }),
    });

    expect(res.status).toBe(202);
    expect(jobInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      backupType: 'application',
      storageIdentity: 's3::storage.example.com:9443::Backups',
    }));
  });

  it('answers 409 and fails the job with the update message when the helper cannot write through a storage session', async () => {
    insertMock.mockReturnValueOnce(chainMock([{ id: '44444444-4444-4444-8444-444444444444' }]));
    
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE });

    const res = await app.request('/backup/hyperv/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, vmName: 'Accounting VM', consistencyType: 'application' }),
    });

    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json).toMatchObject({ error: BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE, reason: 'helper_update_required' });
    expect(markBackupJobFailedIfInFlightMock).toHaveBeenCalledWith(
      '44444444-4444-4444-8444-444444444444',
      BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE,
    );
  });

  describe('Hyper-V staging location (#13128)', () => {
    const backupBody = JSON.stringify({ deviceId: DEVICE_ID, vmName: 'Accounting VM', consistencyType: 'application' });
    const restoreSnapshotRow = {
      id: '55555555-5555-4555-8555-555555555555',
      providerSnapshotId: 'hyperv-accounting-1',
      metadata: { backupKind: 'hyperv_export' },
      configId: 'config-1',
    };
    const restoreBody = JSON.stringify({
      deviceId: DEVICE_ID,
      snapshotId: '55555555-5555-4555-8555-555555555555',
      vmName: 'Recovered VM',
      generateNewId: true,
    });
    function withPolicyStagingDir(stagingDir: string | undefined) {
      resolveBackupConfigForDeviceMock.mockResolvedValue({
        configId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        featureLinkId: '99999999-9999-4999-8999-999999999999',
        settings: { featureLinkId: '99999999-9999-4999-8999-999999999999', targets: stagingDir ? { stagingDir } : {} },
      });
    }
    async function postBackup() {
      insertMock.mockReturnValueOnce(chainMock([{ id: '44444444-4444-4444-8444-444444444444' }]));
      queueDestinationConfigSelect();
      return app.request('/backup/hyperv/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: backupBody,
      });
    }
    async function postRestore() {
      selectMock.mockReturnValueOnce(chainMock([restoreSnapshotRow]));
      queueDestinationConfigSelect();
      return app.request('/backup/hyperv/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: restoreBody,
      });
    }

    it('forwards the device policy staging location on an on-demand backup', async () => {
      withPolicyStagingDir('D:\\S');
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'x' });
      await postBackup();
      expect(executeCommandMock.mock.lastCall?.[2]).toMatchObject({ vmName: 'Accounting VM', stagingDir: 'D:\\S' });
    });

    it('sends none when the policy sets none', async () => {
      withPolicyStagingDir(undefined);
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'x' });
      await postBackup();
      expect(executeCommandMock.mock.lastCall?.[2]).not.toHaveProperty('stagingDir');
    });

    it('answers 409 helper_update_required and fails the job when the staging gate refuses', async () => {
      withPolicyStagingDir('D:\\S');
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE });
      const res = await postBackup();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE, reason: 'helper_update_required' });
      expect(markBackupJobFailedIfInFlightMock).toHaveBeenCalledWith(
        '44444444-4444-4444-8444-444444444444',
        HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE,
      );
    });

    it('forwards the target device staging location on a restore', async () => {
      withPolicyStagingDir('E:\\Stage');
      dispatchTrackedDbRestoreMock.mockResolvedValueOnce({ ok: true, command: { id: 'command-1', status: 'sent' }, restoreJobId: 'r-1' });
      const res = await postRestore();
      expect(res.status).toBe(202);
      expect(resolveBackupConfigForDeviceMock).toHaveBeenCalledWith(DEVICE_ID);
      const opts = dispatchTrackedDbRestoreMock.mock.lastCall?.[0] as { buildPayload: (id: string) => Record<string, unknown> };
      expect(opts.buildPayload('r-1')).toMatchObject({ stagingDir: 'E:\\Stage' });
    });

    it('sends no staging location on a restore to a device with no backup policy', async () => {
      resolveBackupConfigForDeviceMock.mockResolvedValue(null);
      dispatchTrackedDbRestoreMock.mockResolvedValueOnce({ ok: true, command: { id: 'command-1', status: 'sent' }, restoreJobId: 'r-1' });
      const res = await postRestore();
      expect(res.status).toBe(202);
      const opts = dispatchTrackedDbRestoreMock.mock.lastCall?.[0] as { buildPayload: (id: string) => Record<string, unknown> };
      expect(opts.buildPayload('r-1')).not.toHaveProperty('stagingDir');
    });

    it('answers a restore the staging gate refuses with 409', async () => {
      withPolicyStagingDir('E:\\Stage');
      dispatchTrackedDbRestoreMock.mockResolvedValueOnce({ ok: false, error: HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE });
      const res = await postRestore();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE });
    });
  });

  // D20b item A: a resolved config id whose backup_configs row has since
  // been deleted must fail clearly and never create an orphaned job or
  // dispatch a command the helper can't act on.
  describe('Hyper-V backup method on an on-demand backup (#13229)', () => {
    const JOB_ID = '44444444-4444-4444-8444-444444444444';
    function withCustomLinkTargets(targets: Record<string, unknown>) {
      resolveBackupConfigForDeviceMock.mockResolvedValue({
        configId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        featureLinkId: '99999999-9999-4999-8999-999999999999',
        settings: { featureLinkId: '99999999-9999-4999-8999-999999999999', backupProfileId: null, targets },
        selectionSpecs: null,
      });
    }
    function withProfileHypervSelection(selection: Record<string, unknown>) {
      resolveBackupConfigForDeviceMock.mockResolvedValue({
        configId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        featureLinkId: '99999999-9999-4999-8999-999999999999',
        // A profile link's settings row carries no targets.method.
        settings: { featureLinkId: '99999999-9999-4999-8999-999999999999', backupProfileId: 'profile-1', targets: {} },
        selectionSpecs: [
          { backupMode: 'hyperv', targets: { consistencyType: 'application', excludeVms: [], ...selection } },
        ],
      });
    }
    async function postBackup(body: Record<string, unknown> = {}) {
      insertMock.mockReturnValueOnce(chainMock([{ id: JOB_ID }]));
      queueDestinationConfigSelect();
      return app.request('/backup/hyperv/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceId: DEVICE_ID, vmName: 'Accounting VM', consistencyType: 'application', ...body }),
      });
    }

    beforeEach(() => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("uses the custom link's checkpoint method on an on-demand backup", async () => {
      withCustomLinkTargets({ method: 'checkpoint', crashConsistentFallback: true });
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'x' });
      await postBackup();
      expect(executeCommandMock.mock.lastCall?.[2]).toMatchObject({
        jobId: JOB_ID,
        vmName: 'Accounting VM',
        backupMethod: 'checkpoint',
        allowCrashConsistent: true,
      });
    });

    it("uses the profile hyperv selection's method for an on-demand backup", async () => {
      withProfileHypervSelection({ method: 'checkpoint', crashConsistentFallback: false });
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'x' });
      await postBackup();
      const sent = executeCommandMock.mock.lastCall?.[2];
      expect(sent).toMatchObject({ jobId: JOB_ID, backupMethod: 'checkpoint' });
      expect(sent).not.toHaveProperty('allowCrashConsistent');
    });

    it('request method export overrides the policy', async () => {
      withCustomLinkTargets({ method: 'checkpoint', crashConsistentFallback: true });
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'x' });
      await postBackup({ method: 'export' });
      const sent = executeCommandMock.mock.lastCall?.[2];
      expect(sent).not.toHaveProperty('backupMethod');
      expect(sent).not.toHaveProperty('allowCrashConsistent');
    });

    it('request method checkpoint on an export policy sends no crash-consistent permission', async () => {
      withCustomLinkTargets({ method: 'export', crashConsistentFallback: true });
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'x' });
      await postBackup({ method: 'checkpoint' });
      const sent = executeCommandMock.mock.lastCall?.[2];
      expect(sent).toMatchObject({ backupMethod: 'checkpoint' });
      expect(sent).not.toHaveProperty('allowCrashConsistent');
    });

    it('sends the export payload unchanged for a checkpoint policy while the flag is off', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'off');
      withCustomLinkTargets({ method: 'checkpoint', crashConsistentFallback: true });
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'x' });
      await postBackup();
      expect(executeCommandMock.mock.lastCall?.[2]).toStrictEqual({
        jobId: JOB_ID,
        configId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        provider: 'local',
        providerConfigRef: { configId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', orgId: ORG_ID },
        storageEncryption: { required: false, mode: 'disabled' },
        vmName: 'Accounting VM',
        consistencyType: 'application',
      });
    });

    it('answers 409 hyperv_checkpoint_disabled for an explicit checkpoint request while the flag is off', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'off');
      withCustomLinkTargets({});
      const res = await postBackup({ method: 'checkpoint' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'The checkpoint backup method is not enabled for this organization.',
        code: 'hyperv_checkpoint_disabled',
      });
      expect(executeCommandMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('sends the export method for a checkpoint policy or profile in an org outside the canary list', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'canary');
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT_ORG_IDS', '11111111-1111-4111-8111-111111111111');
      withCustomLinkTargets({ method: 'checkpoint', crashConsistentFallback: true });
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'x' });
      await postBackup();
      expect(executeCommandMock.mock.lastCall?.[2]).not.toHaveProperty('backupMethod');
      withProfileHypervSelection({ method: 'checkpoint', crashConsistentFallback: true });
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'x' });
      await postBackup();
      expect(executeCommandMock.mock.lastCall?.[2]).not.toHaveProperty('backupMethod');
      expect(executeCommandMock.mock.lastCall?.[2]).not.toHaveProperty('allowCrashConsistent');
    });

    it('sends the checkpoint method for a canary-listed org', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'canary');
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT_ORG_IDS', ORG_ID);
      withCustomLinkTargets({ method: 'checkpoint' });
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'x' });
      await postBackup();
      expect(executeCommandMock.mock.lastCall?.[2]).toMatchObject({ backupMethod: 'checkpoint' });
    });

    it('answers 409 hyperv_checkpoint_disabled for an org outside the canary list', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'canary');
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT_ORG_IDS', '11111111-1111-4111-8111-111111111111');
      withCustomLinkTargets({});
      const res = await postBackup({ method: 'checkpoint' });
      expect(res.status).toBe(409);
      expect(executeCommandMock).not.toHaveBeenCalled();
    });

    it('answers 409 when the helper lacks the capability', async () => {
      withCustomLinkTargets({ method: 'checkpoint' });
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE });
      const res = await postBackup();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE,
        reason: 'helper_update_required',
      });
      expect(markBackupJobFailedIfInFlightMock).toHaveBeenCalledWith(JOB_ID, HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE);
    });

    it('rejects an unknown method', async () => {
      withCustomLinkTargets({});
      const res = await postBackup({ method: 'snapshot' });
      expect(res.status).toBe(400);
      expect(executeCommandMock).not.toHaveBeenCalled();
    });
  });

  it('D20b: fails the Hyper-V backup dispatch when the destination config no longer resolves', async () => {
    selectMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/hyperv/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        vmName: 'Accounting VM',
        consistencyType: 'application',
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.reason).toBe('config_not_found');
    expect(executeCommandMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  // D20-C: a queued/starting agent acks admission with {"queued":true}/
  // {"started":true} instead of the real backup outcome — before this fix the
  // route ran that straight through backupCommandResultSchema, which does not
  // recognize either shape, and 500'd with "expected object, received string"
  // (proven live against agent 0.112.5, same mechanism as MSSQL). The route
  // must recognize the ack and report the job as still running.
  it('D20-C: reports 202/running when the agent acks queue admission', async () => {
    const jobId = '44444444-4444-4444-8444-444444444444';
    insertMock.mockReturnValueOnce(chainMock([{ id: jobId }]));
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify({ queued: true }),
    });

    const res = await app.request('/backup/hyperv/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        vmName: 'Accounting VM',
        consistencyType: 'application',
      }),
    });

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.data).toEqual({ backupJobId: jobId, status: 'running', queued: true });
    expect(applyBackupStartedAckMock).toHaveBeenCalledWith({ jobId, deviceId: DEVICE_ID, queued: true });
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    expect(markBackupJobFailedIfInFlightMock).not.toHaveBeenCalled();
  });

  // D20-A/B: a queue-ack forwarded by an agent that hasn't picked up the
  // D20-B fix yet still arrives double-JSON-encoded.
  it('D20-A: recognizes a double-encoded queue-ack from a pre-fix agent', async () => {
    const jobId = '44444444-4444-4444-8444-444444444444';
    insertMock.mockReturnValueOnce(chainMock([{ id: jobId }]));
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify(JSON.stringify({ queued: true })),
    });

    const res = await app.request('/backup/hyperv/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        vmName: 'Accounting VM',
        consistencyType: 'application',
      }),
    });

    expect(res.status).toBe(202);
    expect(applyBackupStartedAckMock).toHaveBeenCalledWith({ jobId, deviceId: DEVICE_ID, queued: true });
  });

  // #6437: a real Hyper-V VM restore can run well past 10 minutes, so the
  // route must dispatch async (queueCommandForExecution) and return as soon
  // as the command is queued, instead of blocking the HTTP request on
  // executeCommand's 10-minute waitForCommandResult poll — which terminalised
  // any longer-running restore as failed regardless of the reaper's ceiling.
  describe('restore integrity', () => {
    const snapshotRow = () => {
      selectMock.mockReturnValueOnce(chainMock([{
        id: '55555555-5555-4555-8555-555555555555',
        providerSnapshotId: 'hyperv-accounting-1',
        metadata: { backupKind: 'hyperv_export' },
        configId: 'config-1',
      }]));
      queueDestinationConfigSelect();
    };
    const post = () => app.request('/backup/hyperv/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, snapshotId: '55555555-5555-4555-8555-555555555555', vmName: 'Recovered VM' }),
    });

    it('refuses a seed checkpoint before dispatch', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ id: DEVICE_ID, coverageKind: 'seed_checkpoint' }]));
      const res = await post();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'checkpoint_selective_only' });
      expect(dispatchTrackedDbRestoreMock).not.toHaveBeenCalled();
    });

    it('answers an integrity refusal and queues nothing', async () => {
      snapshotRow();
      integrityGate.gate.mockResolvedValueOnce({ ok: false, status: 409, body: { code: 'attestation_pending', error: 'wait' } });
      const res = await post();
      expect(res.status).toBe(409);
      expect(dispatchTrackedDbRestoreMock).not.toHaveBeenCalled();
      expect(integrityGate.gate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        snapshotDbId: '55555555-5555-4555-8555-555555555555', targetDeviceId: DEVICE_ID, commandType: 'HYPERV_RESTORE',
        executingDeviceId: DEVICE_ID,
      }));
    });

    it('queues a confirmed restore with the command id its authorization is bound to', async () => {
      snapshotRow();
      integrityGate.gate.mockResolvedValueOnce({ ok: true, commandId: 'reserved-command' });
      dispatchTrackedDbRestoreMock.mockResolvedValueOnce({ ok: true, command: { id: 'reserved-command', status: 'pending' }, restoreJobId: 'job-1' });
      const res = await post();
      expect(res.status).toBe(202);
      expect(dispatchTrackedDbRestoreMock.mock.lastCall?.[0]).toMatchObject({ commandId: 'reserved-command' });
    });
  });

  it('dispatches Hyper-V restore asynchronously instead of blocking on executeCommand', async () => {
    selectMock.mockReturnValueOnce(
      chainMock([
          {
            id: '55555555-5555-4555-8555-555555555555',
            providerSnapshotId: 'hyperv-accounting-1',
            metadata: { backupKind: 'hyperv_export' },
            configId: 'config-1',
          },
      ])
    );
    // D20b item D: the helper builds its READ provider from THIS command's
    // own payload (restoreProviderForCommand) the same way backup_restore
    // already does — resolveBackupProviderConfig looks up the destination
    // config the BACKUP wrote this snapshot to.
    queueDestinationConfigSelect();
    dispatchTrackedDbRestoreMock.mockResolvedValueOnce({
      ok: true,
      command: { id: 'command-1', status: 'sent' },
      restoreJobId: 'restore-job-1',
    });

    const res = await app.request('/backup/hyperv/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: '55555555-5555-4555-8555-555555555555',
        vmName: 'Recovered VM',
        generateNewId: true,
      }),
    });

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.data).toEqual(expect.objectContaining({
      commandId: 'command-1',
      restoreJobId: 'restore-job-1',
      status: 'sent',
      deviceId: DEVICE_ID,
      vmName: 'Recovered VM',
    }));
    // executeCommand must NOT be used for restore dispatch any more — it is
    // the synchronous, 10-minute-bounded path this fix removes.
    expect(executeCommandMock).not.toHaveBeenCalled();
    // #6974: dispatched through the restore_jobs-tracked helper so the
    // terminal result is persisted (commandResultHandlers.hyperv_restore).
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    const opts = dispatchTrackedDbRestoreMock.mock.lastCall?.[0] as any;
    expect(opts).toEqual(expect.objectContaining({
      orgId: ORG_ID,
      snapshotId: '55555555-5555-4555-8555-555555555555',
      deviceId: DEVICE_ID,
      userId: 'user-123',
      commandType: 'HYPERV_RESTORE',
      engine: 'hyperv',
    }));
    // The restore job id must be stamped into the command payload.
    expect(opts.buildPayload('restore-job-1')).toEqual({
      restoreJobId: 'restore-job-1',
      snapshotId: 'hyperv-accounting-1',
      vmName: 'Recovered VM',
      generateNewId: true,
      provider: 'local',
      providerConfigRef: { configId: 'config-1', orgId: ORG_ID },
    });
    expect(opts.buildPayload('restore-job-1')).not.toHaveProperty('providerConfig');
  });

  describe('restore routing by kind (#13229)', () => {
    const SOURCE_DEVICE_ID = '77777777-7777-4777-8777-777777777777';
    const VTPM_WARNING =
      "This VM has a virtual TPM and is being restored to a different Hyper-V host. It starts only if that host trusts the source host's guardian key; this is not yet certified.";
    function snapshotRow(metadata: Record<string, unknown>, deviceId: string | null = DEVICE_ID) {
      return {
        id: '55555555-5555-4555-8555-555555555555',
        providerSnapshotId: 'hyperv-accounting-1',
        deviceId,
        metadata,
        configId: 'config-1',
      };
    }
    async function postRestore(row: Record<string, unknown>) {
      selectMock.mockReturnValueOnce(chainMock([row]));
      queueDestinationConfigSelect();
      dispatchTrackedDbRestoreMock.mockResolvedValueOnce({
        ok: true,
        command: { id: 'command-1', status: 'sent' },
        restoreJobId: 'restore-job-1',
      });
      return app.request('/backup/hyperv/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          deviceId: DEVICE_ID,
          snapshotId: '55555555-5555-4555-8555-555555555555',
          vmName: 'Recovered VM',
          generateNewId: true,
        }),
      });
    }
    function sentPayload() {
      const opts = dispatchTrackedDbRestoreMock.mock.lastCall?.[0] as any;
      return opts.buildPayload('restore-job-1') as Record<string, unknown>;
    }

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('restores a hyperv_checkpoint snapshot with backupKind in the payload', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
      const res = await postRestore(snapshotRow({ backupKind: 'hyperv_checkpoint', vmName: 'APP01' }));
      expect(res.status).toBe(202);
      expect(sentPayload()).toMatchObject({ snapshotId: 'hyperv-accounting-1', backupKind: 'hyperv_checkpoint' });
      expect((await res.json()).data).not.toHaveProperty('warnings');
    });

    it('restores a hyperv_checkpoint snapshot with the flag off', async () => {
      vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'off');
      const res = await postRestore(snapshotRow({ backupKind: 'hyperv_checkpoint', vmName: 'APP01' }));
      expect(res.status).toBe(202);
      expect(sentPayload()).toMatchObject({ backupKind: 'hyperv_checkpoint' });
    });

    it('still restores hyperv_export with the payload unchanged', async () => {
      const res = await postRestore(snapshotRow({ backupKind: 'hyperv_export', vmName: 'APP01', vtpm: true }, SOURCE_DEVICE_ID));
      expect(res.status).toBe(202);
      expect(sentPayload()).toStrictEqual({
        restoreJobId: 'restore-job-1',
        snapshotId: 'hyperv-accounting-1',
        vmName: 'Recovered VM',
        generateNewId: true,
        provider: 'local',
        providerConfigRef: { configId: 'config-1', orgId: ORG_ID },
      });
      expect((await res.json()).data).not.toHaveProperty('warnings');
    });

    it.each([
      ['an mssql snapshot', { backupKind: 'mssql_database' }],
      ['a file snapshot', {}],
      ['an unknown Hyper-V kind', { backupKind: 'hyperv_future' }],
    ])('rejects %s', async (_label, metadata) => {
      selectMock.mockReturnValueOnce(chainMock([snapshotRow(metadata)]));
      const res = await app.request('/backup/hyperv/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceId: DEVICE_ID, snapshotId: '55555555-5555-4555-8555-555555555555' }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Snapshot is not a Hyper-V backup' });
      expect(dispatchTrackedDbRestoreMock).not.toHaveBeenCalled();
    });

    it('answers 409 for a checkpoint restore to a helper without the capability', async () => {
      selectMock.mockReturnValueOnce(chainMock([snapshotRow({ backupKind: 'hyperv_checkpoint', vmName: 'APP01' })]));
      queueDestinationConfigSelect();
      dispatchTrackedDbRestoreMock.mockResolvedValueOnce({ ok: false, error: HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE });
      const res = await app.request('/backup/hyperv/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceId: DEVICE_ID, snapshotId: '55555555-5555-4555-8555-555555555555' }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE });
    });

    it('warns when a vTPM checkpoint snapshot is restored to another device', async () => {
      const res = await postRestore(
        snapshotRow({ backupKind: 'hyperv_checkpoint', vmName: 'APP01', vtpm: true }, SOURCE_DEVICE_ID),
      );
      expect(res.status).toBe(202);
      expect((await res.json()).data.warnings).toEqual([VTPM_WARNING]);
      expect(sentPayload()).toMatchObject({ backupKind: 'hyperv_checkpoint' });
    });

    it('warns for an adopted vTPM snapshot attributed to another device, and audits the warning', async () => {
      const res = await postRestore(snapshotRow({
        backupKind: 'hyperv_checkpoint', vmName: 'APP01', vtpm: true, reconciledFromStorage: true,
      }, SOURCE_DEVICE_ID));
      expect((await res.json()).data.warnings).toEqual([VTPM_WARNING]);
      expect(writeRouteAuditMock.mock.lastCall?.[1]).toMatchObject({
        details: { backupKind: 'hyperv_checkpoint', warnings: [VTPM_WARNING] },
      });
    });

    it.each([
      ['absent', {}],
      ['not a boolean', { vtpm: 'yes' }],
    ])('warns when the vTPM state is %s on a cross-host checkpoint restore', async (_label, extra) => {
      const res = await postRestore(snapshotRow({ backupKind: 'hyperv_checkpoint', vmName: 'APP01', ...extra }, SOURCE_DEVICE_ID));
      expect((await res.json()).data.warnings).toEqual([VTPM_WARNING]);
    });

    it('does not warn for a cross-host checkpoint restore of a VM without a vTPM', async () => {
      const res = await postRestore(snapshotRow({ backupKind: 'hyperv_checkpoint', vmName: 'APP01', vtpm: false }, SOURCE_DEVICE_ID));
      expect((await res.json()).data).not.toHaveProperty('warnings');
    });

    it('does not warn for a vTPM checkpoint snapshot restored to its own host', async () => {
      const res = await postRestore(snapshotRow({ backupKind: 'hyperv_checkpoint', vmName: 'APP01', vtpm: true }));
      expect((await res.json()).data).not.toHaveProperty('warnings');
    });

    it('warns for a vTPM snapshot adopted by reconciliation', async () => {
      // The metadata shape W05a's reconcile writes for an adopted checkpoint
      // snapshot (reconciledHypervIdentity + reconciledFromStorage), on a row
      // whose source device is unknown.
      const res = await postRestore(snapshotRow({
        backupKind: 'hyperv_checkpoint',
        vmName: 'APP01',
        vmId: '8e3c1d2a-4b5f-4c6d-9e7f-0a1b2c3d4e5f',
        vtpm: true,
        checkpointSchemaVersion: 1,
        reconciledFromStorage: true,
        reconciledAt: '2026-12-04T00:00:00.000Z',
        reconcileMatchedBy: 'storage_identity',
      }, null));
      expect(res.status).toBe(202);
      expect((await res.json()).data.warnings).toEqual([VTPM_WARNING]);
    });
  });

  it('reports a 502 when Hyper-V restore fails to dispatch for a non-offline reason', async () => {
    selectMock.mockReturnValueOnce(
      chainMock([
          {
            id: '55555555-5555-4555-8555-555555555555',
            providerSnapshotId: 'hyperv-accounting-1',
            metadata: { backupKind: 'hyperv_export' },
            configId: 'config-1',
          },
      ])
    );
    queueDestinationConfigSelect();
    dispatchTrackedDbRestoreMock.mockResolvedValueOnce({ ok: false, error: 'Failed to enqueue command' });

    const res = await app.request('/backup/hyperv/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: '55555555-5555-4555-8555-555555555555',
        vmName: 'Recovered VM',
        generateNewId: true,
      }),
    });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Failed to enqueue command' });
  });

  // Mirrors routes/backup/restore.ts / vmrestore.ts: a device that is offline
  // is a routine, expected dispatch outcome — not the same as a genuine
  // enqueue/infra failure — so it must map to 409, not the blanket 502.
  it('reports a 409 when the target device is offline', async () => {
    selectMock.mockReturnValueOnce(
      chainMock([
          {
            id: '55555555-5555-4555-8555-555555555555',
            providerSnapshotId: 'hyperv-accounting-1',
            metadata: { backupKind: 'hyperv_export' },
            configId: 'config-1',
          },
      ])
    );
    queueDestinationConfigSelect();
    dispatchTrackedDbRestoreMock.mockResolvedValueOnce({
      ok: false,
      error: 'Device is offline, cannot execute command',
    });

    const res = await app.request('/backup/hyperv/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: '55555555-5555-4555-8555-555555555555',
        vmName: 'Recovered VM',
        generateNewId: true,
      }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Device is offline, cannot execute command' });
  });

  it('reports a 409 with the update instruction when the device backup helper is too old', async () => {
    selectMock.mockReturnValueOnce(
      chainMock([
          {
            id: '55555555-5555-4555-8555-555555555555',
            providerSnapshotId: 'hyperv-accounting-1',
            metadata: { backupKind: 'hyperv_export' },
            configId: 'config-1',
          },
      ])
    );
    queueDestinationConfigSelect();
    dispatchTrackedDbRestoreMock.mockResolvedValueOnce({
      ok: false,
      error: BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE,
    });

    const res = await app.request('/backup/hyperv/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: '55555555-5555-4555-8555-555555555555',
        vmName: 'Recovered VM',
        generateNewId: true,
      }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE });
  });

  // D20b item D: a snapshot that predates destination tracking (configId
  // NULL) must fail with a clear, distinct error — never silently dispatch a
  // restore the helper can't act on, and never guess the device's CURRENT
  // config (the snapshot's objects may live at a different destination).
  it('D20b: fails restore with a clear reason for a snapshot that predates destination tracking', async () => {
    selectMock.mockReturnValueOnce(
      chainMock([
          {
            id: '55555555-5555-4555-8555-555555555555',
            providerSnapshotId: 'hyperv-accounting-1',
            metadata: { backupKind: 'hyperv_export' },
            configId: null,
          },
      ])
    );

    const res = await app.request('/backup/hyperv/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: '55555555-5555-4555-8555-555555555555',
        vmName: 'Recovered VM',
        generateNewId: true,
      }),
    });

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.reason).toBe('legacy_snapshot');
    expect(executeCommandMock).not.toHaveBeenCalled();
  });

  it('validates Hyper-V checkpoint action enum', async () => {
    const res = await app.request(`/backup/hyperv/checkpoints/${DEVICE_ID}/${VM_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ action: 'snapshot' }),
    });

    expect(res.status).toBe(400);
  });

  it('rejects cross-org Hyper-V discovery', async () => {
    authorizeResilienceResourcesMock.mockRejectedValueOnce(
      new ResilienceAuthorizationError(404, 'resource_not_found')
    );

    const res = await app.request(`/backup/hyperv/discover/${DEVICE_ID}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(404);
    expect(executeCommandMock).not.toHaveBeenCalled();
  });

  it('dispatches VM state changes using targetState for the agent payload', async () => {
    selectMock.mockReturnValueOnce(chainMock([{ vmName: 'Accounting VM' }]));
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify({ status: 'completed' }),
    });

    const res = await app.request(`/backup/hyperv/vm-state/${DEVICE_ID}/${VM_ID}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ state: 'start' }),
    });

    expect(res.status).toBe(200);
    expect(executeCommandMock).toHaveBeenCalledWith(
      DEVICE_ID,
      'HYPERV_VM_STATE',
      {
        vmName: 'Accounting VM',
        targetState: 'start',
      },
      expect.objectContaining({ userId: 'user-123' })
    );
  });

  describe('the wait for the host holds no transaction', () => {
    beforeEach(() => {
      insertMock.mockReset();
      insertMock.mockImplementation(() => chainMock([]));
      executeCommandMock.mockReset();
    });

    const send = (path: string, body?: object) => app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const onVm = (path: string, body: object) => () => {
      selectMock.mockReturnValueOnce(chainMock([{ vmName: 'App VM' }]));
      return send(path, body);
    };
    const discover = () => send(`/backup/hyperv/discover/${DEVICE_ID}`);
    const ACTIONS: Array<[string, () => Response | Promise<Response>]> = [
      ['discovery', discover],
      ['checkpoint action', onVm(`/backup/hyperv/checkpoints/${DEVICE_ID}/${VM_ID}`, { action: 'create', checkpointName: 'c' })],
      ['power action', onVm(`/backup/hyperv/vm-state/${DEVICE_ID}/${VM_ID}`, { state: 'stop' })],
    ];
    const LIST = { status: 'completed', stdout: JSON.stringify([{ id: 'vm-1', name: 'A' }]) };

    it.each(ACTIONS)('sends a %s after the checks, with the caller\'s own context and organization', async (_name, act) => {
      const authorizedIn: Array<number | null> = [];
      authorizeResilienceResourcesMock.mockImplementation(async () => {
        authorizedIn.push(openAuthContext());
        return { resources: [] };
      });
      executeCommandMock.mockResolvedValueOnce({ status: 'completed', stdout: '[]' });
      expect((await act()).status).toBe(200);
      expect(authorizedIn[0]).toBe(1);
      expect(callerPrecheckSpy).toHaveBeenCalledExactlyOnceWith({
        context: { scope: 'organization', orgId: ORG_ID },
        options: expect.objectContaining({ userId: 'user-123', expectedOrgId: ORG_ID }),
        heldContext: null,
      });
      expect(executeCommandWithSystemPrecheckSpy).not.toHaveBeenCalled();
    });

    it('stores a discovery in a second context, after it was authorized again there', async () => {
      const seen: Array<[string, number | null]> = [];
      authorizeResilienceResourcesMock.mockImplementation(async () => {
        seen.push(['authorize', openAuthContext()]);
        return { resources: [] };
      });
      insertMock.mockImplementationOnce(() => { seen.push(['store', openAuthContext()]); return chainMock([]); });
      executeCommandMock.mockResolvedValueOnce(LIST);
      expect(await (await discover()).json()).toMatchObject({ discovery: { outcome: 'stored', found: 1 } });
      expect(seen).toEqual([['authorize', 1], ['authorize', 2], ['store', 2]]);
      expect(writeRouteAuditMock).toHaveBeenCalledTimes(1);
    });

    it('stores nothing, and shows nothing, when the host left the organization during the wait', async () => {
      authorizeResilienceResourcesMock
        .mockResolvedValueOnce({ resources: [] })
        .mockRejectedValueOnce(new ResilienceAuthorizationError(404, 'resource_not_found'));
      executeCommandMock.mockResolvedValueOnce(LIST);
      const res = await discover();
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'resource_not_found' });
      expect(insertMock).not.toHaveBeenCalled();
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('shows an unreadable answer only to a caller who may still see the host', async () => {
      authorizeResilienceResourcesMock
        .mockResolvedValueOnce({ resources: [] })
        .mockRejectedValueOnce(new ResilienceAuthorizationError(404, 'resource_not_found'));
      executeCommandMock.mockResolvedValueOnce({ status: 'completed', stdout: 'not json' });
      const res = await discover();
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain('not json');
    });

    it('stores nothing when the organization became inactive during the wait', async () => {
      executeCommandMock.mockImplementationOnce(async () => {
        tenantStateByDevice.set(DEVICE_ID, null);
        return LIST;
      });
      const res = await discover();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(insertMock).not.toHaveBeenCalled();
    });

    it.each([
      ['a row cannot be stored', () => { insertMock.mockImplementationOnce(() => { throw new Error('insert failed'); }); }],
      ['the second transaction does not open', () => {
        vi.mocked(withAuthDbAccessContext)
          .mockImplementationOnce(async (_auth, fn) => fn())
          .mockRejectedValueOnce(new Error('no connection'));
      }],
    ])('says that the host answered but nothing was saved when %s', async (_name, arrange) => {
      arrange();
      executeCommandMock.mockResolvedValueOnce(LIST);
      const res = await discover();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: expect.stringContaining('could not be saved'), code: 'result_not_saved' });
      expect(writeRouteAuditMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
        action: 'hyperv.discover', result: 'failure', details: { code: 'result_not_saved' },
      }));
    });

    it.each(ACTIONS.flatMap(([name, act]) => ([
      ['ends without an outcome', { status: 'failed', error: 'Command did not complete', provenance: 'server_outcome' }],
      ['was running when the agent stopped', { status: 'failed', error: 'agent restarted while command was running', provenance: 'agent_result' }],
      ['was done but could not be recorded', { status: 'failed', agentStatus: 'completed', error: 'The agent reported a result, but the server could not record it', provenance: 'agent_result' }],
      ['throws', new Error('connection lost')],
    ] as const).map(([how, answer]) => [name, how, act, answer] as const)))(
      'answers "not known" when a %s %s', async (_name, _how, act, answer) => {
        executeCommandMock.mockImplementationOnce(async () => {
          if (answer instanceof Error) throw answer;
          return answer;
        });
        const res = await act();
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ code: 'command_timeout' });
      });

    it.each(ACTIONS)('says that a %s was never sent, and records that', async (_name, act) => {
      executeCommandMock.mockResolvedValueOnce({ status: 'timeout', neverSent: true, provenance: 'server_outcome' });
      const res = await act();
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'command_not_sent' });
      expect(writeRouteAuditMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
        orgId: ORG_ID, result: 'failure', details: expect.objectContaining({ code: 'command_not_sent' }),
      }));
    });

    it.each(ACTIONS)('records a %s that failed on the host as a failure', async (_name, act) => {
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'the VM is locked', provenance: 'agent_result' });
      expect((await act()).status).toBe(500);
      expect(writeRouteAuditMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
        orgId: ORG_ID, result: 'failure', details: expect.objectContaining({ code: 'command_failed' }),
      }));
    });

    it.each(ACTIONS)('says that nothing was sent when the checks before a %s failed', async (_name, act) => {
      const err = new Error('canceling statement due to statement timeout');
      noteBeforeCommand(err, 'precheck');
      executeCommandMock.mockRejectedValueOnce(err);
      const res = await act();
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: expect.stringContaining('Nothing was sent'), code: 'command_failed' });
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it.each(ACTIONS)('records an unanswered %s as sent, not as done', async (_name, act) => {
      executeCommandMock.mockResolvedValueOnce({ status: 'timeout', error: 'timed out' });
      expect((await act()).status).toBe(503);
      expect(writeRouteAuditMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
        orgId: ORG_ID, result: 'dispatched', details: expect.objectContaining({ code: 'command_timeout' }),
      }));
    });
  });

  describe("when the device's organization or partner is not active", () => {
    const refusedExecution = {
      status: 'failed',
      error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      refusal: 'tenant_inactive',
      provenance: 'no_row',
    };

    it('answers 409 TENANT_INACTIVE for discovery', async () => {
      executeCommandMock.mockResolvedValueOnce(refusedExecution);

      const res = await app.request(`/backup/hyperv/discover/${DEVICE_ID}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('still answers not-found, not 409, for discovery on a device the caller cannot reach', async () => {
      executeCommandMock.mockResolvedValue(refusedExecution);
      authorizeResilienceResourcesMock.mockRejectedValueOnce(
        new ResilienceAuthorizationError(404, 'resource_not_found')
      );

      try {
        const res = await app.request(`/backup/hyperv/discover/${DEVICE_ID}`, {
          method: 'POST',
          headers: { Authorization: 'Bearer token' },
        });

        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'resource_not_found' });
        expect(executeCommandMock).not.toHaveBeenCalled();
        expect(insertMock).not.toHaveBeenCalled();
      } finally {
        executeCommandMock.mockReset();
      }
    });

    it('answers 409 TENANT_INACTIVE for a backup and fails the job with the refusal message', async () => {
      insertMock.mockReturnValueOnce(chainMock([{ id: '44444444-4444-4444-8444-444444444444' }]));
      queueDestinationConfigSelect();
      executeCommandMock.mockResolvedValueOnce(refusedExecution);

      const res = await app.request('/backup/hyperv/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceId: DEVICE_ID, vmName: 'Accounting VM', consistencyType: 'application' }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(markBackupJobFailedIfInFlightMock).toHaveBeenCalledWith(
        '44444444-4444-4444-8444-444444444444',
        TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      );
      expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('answers 409 TENANT_INACTIVE for a restore', async () => {
      selectMock.mockReturnValueOnce(chainMock([{
        id: '55555555-5555-4555-8555-555555555555',
        providerSnapshotId: 'hyperv-accounting-1',
        metadata: { backupKind: 'hyperv_export' },
        configId: 'config-1',
      }]));
      queueDestinationConfigSelect();
      dispatchTrackedDbRestoreMock.mockResolvedValueOnce({
        ok: false,
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        refusal: 'tenant_inactive',
      });

      const res = await app.request('/backup/hyperv/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          deviceId: DEVICE_ID,
          snapshotId: '55555555-5555-4555-8555-555555555555',
          vmName: 'Recovered VM',
          generateNewId: true,
        }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('answers 409 TENANT_INACTIVE for a checkpoint operation', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ vmName: 'Accounting VM' }]));
      executeCommandMock.mockResolvedValueOnce(refusedExecution);

      const res = await app.request(`/backup/hyperv/checkpoints/${DEVICE_ID}/${VM_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ action: 'create', checkpointName: 'before-update' }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('answers 409 TENANT_INACTIVE for a VM state change', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ vmName: 'Accounting VM' }]));
      executeCommandMock.mockResolvedValueOnce(refusedExecution);

      const res = await app.request(`/backup/hyperv/vm-state/${DEVICE_ID}/${VM_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ state: 'start' }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it('keeps answering other dispatch failures as before', async () => {
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'Device is offline' });

      const res = await app.request(`/backup/hyperv/discover/${DEVICE_ID}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Device is offline', code: 'command_failed' });
    });
  });
});

describe('GET /backup/hyperv/checkpoint-availability (#13229)', () => {
  const ORG_LISTED = '11111111-1111-4111-8111-111111111111';
  const ORG_OTHER = '22222222-2222-4222-8222-222222222222';
  const ORG_FOREIGN = '33333333-3333-4333-8333-333333333333';
  let app: Hono;

  function partnerAuth() {
    return {
      principal: { kind: 'user_session' },
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'partner',
      partnerId: '44444444-4444-4444-8444-444444444444',
      orgId: null,
      accessibleOrgIds: [ORG_LISTED, ORG_OTHER],
      canAccessOrg: (id: string) => id === ORG_LISTED || id === ORG_OTHER,
      token: { sub: 'user-123' },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'canary');
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT_ORG_IDS', ORG_LISTED);
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', partnerAuth());
      return next();
    });
    app = new Hono();
    app.use('*', authMiddleware);
    app.route('/backup/hyperv', hypervRoutes);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function availability(orgId?: string, target: Hono = app) {
    const qs = orgId ? `?orgId=${orgId}` : '';
    const res = await target.request(`/backup/hyperv/checkpoint-availability${qs}`, {
      headers: { Authorization: 'Bearer token' },
    });
    return { status: res.status, body: await res.json() };
  }

  it('answers per org during canary', async () => {
    expect(await availability(ORG_LISTED)).toEqual({ status: 200, body: { data: { available: true } } });
    expect(await availability(ORG_OTHER)).toEqual({ status: 200, body: { data: { available: false } } });
  });

  it('answers false for the partner scope during canary and true when the flag is on', async () => {
    expect((await availability()).body).toEqual({ data: { available: false } });
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', 'on');
    expect((await availability()).body).toEqual({ data: { available: true } });
    expect((await availability(ORG_OTHER)).body).toEqual({ data: { available: true } });
  });

  it('answers false for every org while the flag is off (the default)', async () => {
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT', undefined);
    expect((await availability(ORG_LISTED)).body).toEqual({ data: { available: false } });
    expect((await availability()).body).toEqual({ data: { available: false } });
  });

  it("answers 403 for an org outside the caller's access", async () => {
    vi.stubEnv('BACKUP_HYPERV_CHECKPOINT_ORG_IDS', `${ORG_LISTED},${ORG_FOREIGN}`);
    const { status, body } = await availability(ORG_FOREIGN);
    expect(status).toBe(403);
    expect(body).not.toHaveProperty('data');
  });

  it("answers for an org-scoped caller's own org when orgId is omitted", async () => {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        ...partnerAuth(),
        scope: 'organization',
        partnerId: null,
        orgId: ORG_LISTED,
        accessibleOrgIds: [ORG_LISTED],
        canAccessOrg: (id: string) => id === ORG_LISTED,
      });
      return next();
    });
    expect((await availability()).body).toEqual({ data: { available: true } });
  });

  it('rejects an orgId that is not a UUID', async () => {
    expect((await availability('not-a-uuid')).status).toBe(400);
  });

  it('requires authentication', async () => {
    const bare = new Hono();
    bare.route('/backup/hyperv', hypervRoutes);
    const { status, body } = await availability(ORG_LISTED, bare);
    expect(status).toBe(401);
    expect(body).not.toHaveProperty('data');
  });
});
