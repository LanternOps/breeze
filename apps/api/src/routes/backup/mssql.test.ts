import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { MSSQL_BACKUP_CHAINS_ANSWER } from '@breeze/shared/testing/mssqlBackupChains';
import { mssqlRoutes } from './mssql';

const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DEVICE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const SNAPSHOT_DB_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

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
const resolveBackupConfigForDeviceMock = vi.fn();
const resolveAllBackupAssignedDevicesMock = vi.fn();
const applyBackupCommandResultToJobMock = vi.fn();
const markBackupJobFailedIfInFlightMock = vi.fn();
const applyBackupStartedAckMock = vi.fn();
const writeRouteAuditMock = vi.fn();
vi.mock('../../services/auditEvents', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/auditEvents')>()),
  writeRouteAudit: (...args: unknown[]) => writeRouteAuditMock(...args),
}));

function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'leftJoin', 'innerJoin', 'where', 'orderBy', 'limit', 'as', 'for', 'returning', 'values', 'set']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  chain.onConflictDoUpdate = vi.fn(() => Promise.resolve(resolvedValue));
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

const selectMock = vi.fn(() => chainMock([]));
const insertMock = vi.fn(() => chainMock([]));

// D20b item A/D: resolveBackupWriteCommandDestination / resolveBackupProviderConfig
// (services/backupProviderConfig.ts) run for real against the mocked db, so
// every on-demand backup/restore/verify request now needs a backup_configs
// row queued for the destination-resolution select.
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
    update: vi.fn(() => chainMock([])),
  },
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
}));

vi.mock('../../db/schema', () => ({
  devices: {
    id: 'devices.id',
    orgId: 'devices.org_id',
    displayName: 'devices.display_name',
    hostname: 'devices.hostname',
    osType: 'devices.os_type',
    status: 'devices.status',
    siteId: 'devices.site_id',
  },
  backupJobs: {
    id: 'backup_jobs.id',
    configId: 'backup_jobs.config_id',
    featureLinkId: 'backup_jobs.feature_link_id',
    deviceId: 'backup_jobs.device_id',
    status: 'backup_jobs.status',
    type: 'backup_jobs.type',
    backupType: 'backup_jobs.backup_type',
    createdAt: 'backup_jobs.created_at',
    updatedAt: 'backup_jobs.updated_at',
  },
  backupSnapshots: {
    id: 'backup_snapshots.id',
    orgId: 'backup_snapshots.org_id',
    deviceId: 'backup_snapshots.device_id',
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
}));

vi.mock('../../db/schema/applicationBackup', () => ({
  sqlInstances: {
    orgId: 'sql_instances.org_id',
    deviceId: 'sql_instances.device_id',
    instanceName: 'sql_instances.instance_name',
  },
  backupChains: {
    orgId: 'backup_chains.org_id',
  },
}));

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
    MSSQL_DISCOVER: 'MSSQL_DISCOVER',
    MSSQL_BACKUP: 'MSSQL_BACKUP',
    MSSQL_RESTORE: 'MSSQL_RESTORE',
    MSSQL_VERIFY: 'MSSQL_VERIFY',
  },
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', authState);
    return next();
  }),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => (c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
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

vi.mock('../../services/featureConfigResolver', () => ({
  resolveAllBackupAssignedDevices: (...args: unknown[]) => resolveAllBackupAssignedDevicesMock(...(args as [])),
  resolveBackupConfigForDevice: (...args: unknown[]) => resolveBackupConfigForDeviceMock(...(args as [])),
  effectiveBackupModes: (entry: { selectionSpecs: Array<{ backupMode: string }> | null; settings: { backupMode: string } | null }) =>
    entry.selectionSpecs
      ? entry.selectionSpecs.map((spec) => spec.backupMode)
      : entry.settings
        ? [entry.settings.backupMode]
        : [],
}));

vi.mock('../../services/backupResultPersistence', () => ({
  applyBackupCommandResultToJob: (...args: unknown[]) => applyBackupCommandResultToJobMock(...(args as [])),
  markBackupJobFailedIfInFlight: (...args: unknown[]) => markBackupJobFailedIfInFlightMock(...(args as [])),
}));

// D20-C: keep the REAL isBackupQueuedAck/isBackupStartedAck predicates (pure,
// no DB) and mock only the DB-touching applyBackupStartedAck.
vi.mock('../../services/backupProgress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/backupProgress')>();
  return {
    ...actual,
    applyBackupStartedAck: (...args: unknown[]) => applyBackupStartedAckMock(...(args as [])),
  };
});

// The devices that a person limited to a site may see; null is every device.
const authorizedDeviceIdsMock = vi.fn(async (): Promise<string[] | null> => null);
vi.mock('./resilienceAuthorization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./resilienceAuthorization')>()),
  resolveRouteAuthorizedDeviceIds: () => authorizedDeviceIdsMock(),
}));

vi.mock('../../services/resilienceSiteAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/resilienceSiteAuthorization')>();
  return {
    ...actual,
    authorizeResilienceResources: (...args: unknown[]) => authorizeResilienceResourcesMock(...args),
  };
});

import { authMiddleware, withAuthDbAccessContext } from '../../middleware/auth';
import { ResilienceAuthorizationError } from '../../services/resilienceSiteAuthorization';
import { BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE } from '../../services/backupReadHelperGate';
import { BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE } from '../../services/backupWriteHelperGate';
import { TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } from '../../services/tenantWorkEligibility';
import { tenantStateByDevice } from '../../__tests__/tenantWorkFixture';

describe('mssql routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    insertMock.mockReset();
    executeCommandMock.mockReset();
    executeCommandWithSystemPrecheckSpy.mockReset();
    authDbContexts.seq = 0;
    authDbContexts.stack = [];
    authDbContexts.committed = new Set();
    queueCommandForExecutionMock.mockReset();
    dispatchTrackedDbRestoreMock.mockReset();
    integrityGate.gate.mockResolvedValue({ ok: true });
    integrityGate.check.mockResolvedValue({ ok: true, authorizationReason: null });
    integrityGate.record.mockResolvedValue('authorization-1');
    resolveBackupConfigForDeviceMock.mockReset();
    resolveAllBackupAssignedDevicesMock.mockReset();
    applyBackupCommandResultToJobMock.mockReset();
    markBackupJobFailedIfInFlightMock.mockReset();
    applyBackupStartedAckMock.mockReset();
    authState = {
      principal: { kind: 'user_session' },
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: ORG_ID,
      token: { sub: 'user-123' },
    };
    authorizeResilienceResourcesMock.mockResolvedValue({ resources: [] });
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', authState);
      return next();
    });
    app = new Hono();
    app.use('*', authMiddleware);
    app.route('/backup', mssqlRoutes);
  });

  describe('restore integrity', () => {
    const snapshotRow = () => {
      selectMock.mockReturnValueOnce(chainMock([{
        id: 'snapshot-db-1',
        deviceId: 'source-device',
        providerSnapshotId: 'provider-snapshot-1',
        metadata: { backupKind: 'mssql_database', instance: 'MSSQLSERVER', backupFileName: 'AppDb.bak' },
        configId: 'config-1',
      }]));
      queueDestinationConfigSelect();
    };
    const post = (body: Record<string, unknown> = {}) => app.request('/backup/mssql/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, snapshotId: SNAPSHOT_DB_ID, targetDatabase: 'AppDb_Restore', ...body }),
    });

    it('refuses a seed checkpoint before dispatch', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ id: DEVICE_ID, coverageKind: 'seed_checkpoint' }]));
      const res = await post();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'checkpoint_selective_only' });
      expect(dispatchTrackedDbRestoreMock).not.toHaveBeenCalled();
    });

    it('answers a step-up request and queues nothing', async () => {
      snapshotRow();
      integrityGate.gate.mockResolvedValueOnce({ ok: false, status: 403, body: { code: 'STEP_UP_REQUIRED', error: 'confirm' } });
      const res = await post({ stepUpGrant: '66666666-6666-4666-8666-666666666666' });
      expect(res.status).toBe(403);
      expect(dispatchTrackedDbRestoreMock).not.toHaveBeenCalled();
      expect(integrityGate.gate).toHaveBeenCalledWith(expect.anything(), {
        orgId: ORG_ID,
        snapshotDbId: 'snapshot-db-1',
        targetDeviceId: DEVICE_ID,
        commandType: 'MSSQL_RESTORE',
        stepUpGrant: '66666666-6666-4666-8666-666666666666',
        confirmUnattestedRestore: undefined,
        executingDeviceId: DEVICE_ID,
      });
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

  it('denies a source-site MSSQL restore before metadata or command side effects', async () => {
    authorizeResilienceResourcesMock.mockRejectedValueOnce(
      new ResilienceAuthorizationError(403, 'site_access_denied')
    );

    const res = await app.request('/backup/mssql/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_DB_ID,
        targetDatabase: 'RecoveredDb',
      }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'site_access_denied' });
    expect(selectMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(executeCommandMock).not.toHaveBeenCalled();
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  it('returns an empty MSSQL instance list', async () => {
    selectMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/mssql/instances', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual([]);
  });

  it('returns only MSSQL-protected Windows discovery targets', async () => {
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([
      {
        deviceId: 'device-1',
        configId: 'config-1',
        settings: { backupMode: 'mssql' },
      },
      {
        deviceId: 'device-2',
        configId: 'config-2',
        settings: { backupMode: 'file' },
      },
      {
        deviceId: 'device-3',
        configId: null,
        settings: { backupMode: 'mssql' },
      },
    ]);
    selectMock.mockReturnValueOnce(chainMock([
      {
        id: 'device-1',
        displayName: 'SQL Host',
        hostname: 'sql-host',
        osType: 'windows',
        status: 'online',
      },
    ]));

    const res = await app.request('/backup/mssql/discovery-targets', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(resolveAllBackupAssignedDevicesMock).toHaveBeenCalledWith(ORG_ID);
    expect((await res.json()).data).toEqual([
      expect.objectContaining({
        id: 'device-1',
        displayName: 'SQL Host',
        eligible: true,
      }),
    ]);
  });

  it('dispatches MSSQL discovery for a device', async () => {
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify({ instances: [] }),
    });

    const res = await app.request(`/backup/mssql/discover/${DEVICE_ID}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.instances).toEqual([]);
    expect(executeCommandMock).toHaveBeenCalledWith(
      DEVICE_ID,
      'MSSQL_DISCOVER',
      {},
      expect.objectContaining({ userId: 'user-123' })
    );
  });

  // D20-F: with the stdout double-encoded (any agent still on a pre-D20-B
  // build), the upsert used to never run at all — a single JSON.parse yielded
  // the object TEXT as a string, `data?.instances` was undefined on a string,
  // and GET /mssql/instances stayed empty forever for that device.
  it('D20-F: persists sqlInstances from a double-encoded discovery payload (pre-fix agent)', async () => {
    const instances = [{
      name: 'MSSQLSERVER',
      version: '16.0.1000',
      edition: 'Standard',
      port: 1433,
      authType: 'windows',
      databases: ['AppDb'],
      status: 'online',
    }];
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify(JSON.stringify({ instances })),
    });

    const res = await app.request(`/backup/mssql/discover/${DEVICE_ID}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.instances).toEqual(instances);
    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  // D20b item C: execMSSQLDiscover (agent/cmd/breeze-backup/exec_hyperv.go)
  // does `marshalResult(instances, err)` on a bare []SQLInstance slice — the
  // wire payload is a JSON ARRAY, never `{"instances":[...]}`. Before the
  // fix `data?.instances` was always undefined for an array, so the upsert
  // silently never ran and GET /mssql/instances stayed empty forever even
  // though this route's own response looked correct (it just echoed `data`
  // straight back). This is the REAL agent payload shape (proven live);
  // the object-wrapped shape in the tests above is a legacy/defensive
  // fallback the route also still accepts.
  it('D20b: persists sqlInstances from the real bare-array discovery payload', async () => {
    const instances = [{
      name: 'SQLEXPRESS',
      version: '17.0.1000.7',
      port: 49995,
      authType: 'windows',
      databases: null,
      status: 'online',
    }];
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify(instances),
    });

    const res = await app.request(`/backup/mssql/discover/${DEVICE_ID}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual(instances);
    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  describe('says what became of the discovery result (F8)', () => {
    it('answers 503, not an unreadable result, when the device does not answer in time', async () => {
      executeCommandMock.mockResolvedValueOnce({ status: 'timeout', error: 'timed out' });
      const res = await app.request(`/backup/mssql/discover/${DEVICE_ID}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'command_timeout' });
    });

    const discover = async (stdout: string | undefined) => {
      executeCommandMock.mockResolvedValueOnce({ status: 'completed', stdout });
      const res = await app.request(`/backup/mssql/discover/${DEVICE_ID}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });
      expect(res.status).toBe(200);
      return res.json();
    };

    it.each([
      ['a list', JSON.stringify([{ name: 'SQLEXPRESS' }]), { outcome: 'stored', found: 1 }],
      ['an empty list', '[]', { outcome: 'stored', found: 0 }],
      ['null, the agent form of an empty list', 'null', { outcome: 'stored', found: 0 }],
      ['text that is not JSON', 'not json', { outcome: 'unreadable' }],
      ['an object without instances', '{"foo":1}', { outcome: 'unreadable' }],
      ['no output', undefined, { outcome: 'unreadable' }],
    ])('%s', async (_name, stdout, expected) => {
      expect((await discover(stdout)).discovery).toEqual(expected);
    });

    it('a result that could not be saved', async () => {
      insertMock.mockImplementationOnce(() => { throw new Error('insert failed'); });
      expect((await discover(JSON.stringify([{ name: 'SQLEXPRESS' }]))).discovery).toEqual({ outcome: 'not_stored' });
    });
  });

  it('names the device of each instance: display name, else hostname', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      { id: 'i-1', deviceId: 'device-1', instanceName: 'MSSQLSERVER', deviceDisplayName: 'Accounts server', deviceHostname: 'sql-01' },
      { id: 'i-2', deviceId: 'device-2', instanceName: 'SQLEXPRESS', deviceDisplayName: '', deviceHostname: 'sql-02' },
      { id: 'i-3', deviceId: 'device-3', instanceName: 'SQLEXPRESS', deviceDisplayName: null, deviceHostname: null },
    ]));
    const res = await app.request('/backup/mssql/instances', { headers: { Authorization: 'Bearer token' } });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual([
      { id: 'i-1', deviceId: 'device-1', instanceName: 'MSSQLSERVER', deviceName: 'Accounts server' },
      { id: 'i-2', deviceId: 'device-2', instanceName: 'SQLEXPRESS', deviceName: 'sql-02' },
      { id: 'i-3', deviceId: 'device-3', instanceName: 'SQLEXPRESS', deviceName: null },
    ]);
  });

  describe('GET /mssql/chains', () => {
    const [broken, healthy] = MSSQL_BACKUP_CHAINS_ANSWER.data;
    /** The row that the database returns for a chain of the answer. */
    const row = (chain: typeof broken, overrides: Record<string, unknown> = {}) => ({
      chain: {
        id: chain!.id,
        orgId: chain!.orgId,
        deviceId: chain!.deviceId,
        configId: chain!.configId,
        chainType: chain!.chainType,
        targetName: chain!.targetName,
        targetId: chain!.targetId,
        isActive: chain!.isActive,
        fullSnapshotId: chain!.fullSnapshotId,
        chainMetadata: chain!.chainMetadata,
        createdAt: new Date(chain!.createdAt),
        updatedAt: new Date(chain!.updatedAt),
        ...overrides,
      },
      deviceDisplayName: chain!.deviceName,
      deviceHostname: 'host',
      fullBackupAt: chain!.lastFullBackupAt ? new Date(chain!.lastFullBackupAt) : null,
    });
    const queue = (rows: unknown[], snapshots: unknown[]) => {
      selectMock.mockReturnValueOnce(chainMock(rows));
      selectMock.mockReturnValueOnce(chainMock([])); // the ranked subquery
      selectMock.mockReturnValueOnce(chainMock(snapshots));
    };
    const get = async () => {
      const res = await app.request('/backup/mssql/chains', { headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(200);
      return res.json();
    };

    it('answers the shape that the page draws, broken chains first', async () => {
      queue([row(healthy), row(broken)], healthy!.snapshots!.map((snapshot) => ({
        chainId: healthy!.id,
        snapshotId: snapshot.id,
        type: snapshot.type,
        timestamp: new Date(snapshot.timestamp),
        size: snapshot.sizeBytes,
      })));
      expect(await get()).toEqual(MSSQL_BACKUP_CHAINS_ANSWER);
      // One read for the chains and one for the backups of all of them.
      expect(selectMock).toHaveBeenCalledTimes(3);
    });

    it('sorts chains of the same health by device, database and instance', async () => {
      const named = (id: string, deviceName: string, targetName: string, targetId: string) => ({
        ...row(healthy, { id, targetName, targetId, chainMetadata: {} }), deviceDisplayName: deviceName,
      });
      queue([
        named('d', 'beta', 'A', 'I'), named('c', 'Alpha', 'B', 'J'), named('b', 'Alpha', 'B', 'I'), named('a', 'Alpha', 'A', 'I'),
      ], []);
      expect((await get()).data.map((chain: { id: string }) => chain.id)).toEqual(['a', 'b', 'c', 'd']);
    });

    it.each([
      ['null', null], ['a text', 'text'], ['a list', [1]],
      ['fields of the wrong kind', { health: 7, continuity: {}, instance: 1, lastBackupAt: 'yesterday', lastBackupType: [] }],
    ])('answers what is known when the stored metadata is %s', async (_name, chainMetadata) => {
      queue([row(healthy, { chainMetadata })], []);
      expect((await get()).data[0]).toMatchObject({
        database: 'AppDb', instance: 'MSSQLSERVER', health: null, continuity: null,
        lastBackupAt: null, lastBackupType: null, lastFullBackupAt: '2026-03-30T01:00:00.000Z', snapshots: [],
      });
    });

    it.each([
      ['active', { health: 'active', continuity: 'ok', lastBackupType: 'full' }],
      ['broken for another reason', { health: 'broken', continuity: 'database_backup_lsn_mismatch' }],
      ['nothing', { health: undefined, continuity: undefined }],
    ])('calls a chain without its full backup broken when the stored state says %s', async (_name, stored) => {
      queue([row(healthy), {
        ...row(healthy, { id: 'no-full', fullSnapshotId: null, chainMetadata: { ...(healthy!.chainMetadata as object), ...stored } }),
        fullBackupAt: null,
      }], []);
      const { data } = await get();
      // Broken chains come first, also the ones that the route finds broken.
      expect(data[0]).toMatchObject({
        id: 'no-full', health: 'broken', continuity: 'missing_full_backup', lastFullBackupAt: null,
      });
      expect(data[1]).toMatchObject({ health: 'active', continuity: 'ok' });
    });

    it('has no list when the stored chain does not tell its backups apart', async () => {
      queue([row(healthy, { targetId: null })], []);
      expect((await get()).data[0]).toMatchObject({ instance: 'MSSQLSERVER', snapshots: null });
    });

    it('reads nothing for a person limited to a site without devices', async () => {
      authorizedDeviceIdsMock.mockResolvedValueOnce([]);
      expect(await get()).toEqual({ data: [], snapshotsPerChain: 10 });
      authorizedDeviceIdsMock.mockResolvedValueOnce([]);
      const res = await app.request('/backup/mssql/instances', { headers: { Authorization: 'Bearer token' } });
      expect(await res.json()).toEqual({ data: [] });
      expect(selectMock).not.toHaveBeenCalled();
    });

    it('answers an empty list without a second read when there is no chain', async () => {
      selectMock.mockReturnValueOnce(chainMock([]));
      expect(await get()).toEqual({ data: [], snapshotsPerChain: 10 });
      expect(selectMock).toHaveBeenCalledTimes(1);
    });
  });

  it('answers 503 with the job when the device does not answer a backup in time, and leaves the job alone', async () => {
    insertMock.mockReturnValueOnce(chainMock([{ id: 'job-1' }]));
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({ configId: 'config-1', featureLinkId: 'feature-1' });
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({ status: 'timeout', error: 'Command timed out after 600000ms' });

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
    });

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'The device did not answer in time', code: 'command_timeout', backupJobId: 'job-1',
    });
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    expect(markBackupJobFailedIfInFlightMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).toHaveBeenCalledTimes(1);
    expect(writeRouteAuditMock.mock.calls[0]?.[1]).toEqual({
      orgId: ORG_ID,
      action: 'mssql.backup',
      resourceType: 'device',
      resourceId: DEVICE_ID,
      result: 'dispatched',
      details: {
        instance: 'MSSQLSERVER', database: 'AppDb', backupType: 'full', backupJobId: 'job-1', code: 'command_timeout',
      },
    });
  });

  it('fails the job at once when the backup was never sent, and says so', async () => {
    insertMock.mockReturnValueOnce(chainMock([{ id: 'job-1' }]));
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({ configId: 'config-1', featureLinkId: 'feature-1' });
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({ status: 'timeout', error: 'Command timed out after 600000ms', neverSent: true });

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
    });

    const error = 'The backup was never sent to the device, so it did not run';
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error, code: 'command_not_sent', backupJobId: 'job-1' });
    expect(markBackupJobFailedIfInFlightMock).toHaveBeenCalledWith('job-1', error);
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock.mock.calls.map(([, entry]) => entry)).toEqual([expect.objectContaining({
      action: 'mssql.backup', result: 'failure', details: expect.objectContaining({ backupJobId: 'job-1', code: 'command_not_sent' }),
    })]);
  });

  it('validates required MSSQL backup fields', async () => {
    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        instance: 'MSSQLSERVER',
      }),
    });

    expect(res.status).toBe(400);
  });

  it('dispatches MSSQL backup against provider-backed storage and persists snapshot metadata', async () => {
    insertMock.mockReturnValueOnce(chainMock([{ id: 'job-1' }]));
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({
      configId: 'config-1',
      featureLinkId: 'feature-1',
    });
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify({
        snapshotId: 'provider-snapshot-1',
        filesBackedUp: 1,
        bytesBackedUp: 1024,
        backupType: 'database',
        metadata: {
          backupKind: 'mssql_database',
          instance: 'MSSQLSERVER',
          database: 'AppDb',
          backupSubtype: 'full',
          backupFileName: 'AppDb_full_20260331.bak',
        },
        snapshot: {
          id: 'provider-snapshot-1',
          timestamp: '2026-03-31T00:00:00.000Z',
          size: 1024,
          files: [
            {
              sourcePath: 'AppDb_full_20260331.bak',
              backupPath: 'snapshots/provider-snapshot-1/files/AppDb_full_20260331.bak',
              size: 1024,
            },
          ],
        },
      }),
    });
    applyBackupCommandResultToJobMock.mockResolvedValueOnce({
      snapshotDbId: 'snapshot-db-1',
      providerSnapshotId: 'provider-snapshot-1',
    });

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        instance: 'MSSQLSERVER',
        database: 'AppDb',
      }),
    });

    expect(res.status).toBe(200);
    expect(resolveBackupConfigForDeviceMock).toHaveBeenCalledWith(DEVICE_ID);
    expect(executeCommandMock.mock.calls[0]?.[2]).not.toHaveProperty('providerConfig');
    expect(executeCommandMock).toHaveBeenCalledWith(
      DEVICE_ID,
      'MSSQL_BACKUP',
      expect.objectContaining({
        // D20-E: the command payload must carry jobId so
        // handleProviderBackedBackupResult (services/commandResultHandlers.ts)
        // can correlate the REAL terminal result — that arrives as a second,
        // unsolicited command_result frame after a queue-admission ack — back
        // to this backup_jobs row.
        jobId: 'job-1',
        // D20b item A: same provider/providerConfig/storageEncryption shape
        // backupWorker.ts attaches to a profile-scheduled mssql_backup — the
        // helper only builds a manager from THIS payload when it has no
        // agent.yaml backup config, which is the normal state for every
        // policy-managed device.
        configId: 'config-1',
        provider: 'local',
        providerConfigRef: { configId: 'config-1', orgId: ORG_ID },
        storageEncryption: { required: false, mode: 'disabled' },
        instance: 'MSSQLSERVER',
        database: 'AppDb',
        backupType: 'full',
      }),
      expect.objectContaining({ userId: 'user-123' })
    );
    expect(applyBackupCommandResultToJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'job-1',
        orgId: ORG_ID,
        deviceId: DEVICE_ID,
      })
    );
    const body = await res.json();
    expect(body.data.snapshotDbId).toBe('snapshot-db-1');
    expect(body.data.snapshotId).toBe('provider-snapshot-1');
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
      return chainMock([{ id: 'job-1' }]);
    });
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({ configId: 'config-1', featureLinkId: 'feature-1' });
    queueDestinationConfigSelect({ provider: 's3', providerConfig: { endpoint: 'https://storage.example.com', bucket: 'b', accessKeyId: 'AKIA', secretAccessKey: 'secret' } });
    let dispatchState: { open: number | null; jobCommitted: boolean } | null = null;
    executeCommandMock.mockImplementationOnce(async () => {
      dispatchState = { open: openAuthContext(), jobCommitted: insertedIn !== null && authDbContexts.committed.has(insertedIn) };
      return { status: 'completed', stdout: JSON.stringify({ queued: true }) };
    });
    let ackIn: number | null = null;
    applyBackupStartedAckMock.mockImplementationOnce(async () => { ackIn = openAuthContext(); });

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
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
      'MSSQL_BACKUP',
      expect.objectContaining({ jobId: 'job-1' }),
      expect.objectContaining({ userId: 'user-123', expectedOrgId: ORG_ID }),
    );
    // Recording the device's reply writes the job again, in a fresh context.
    expect(ackIn).not.toBeNull();
    expect(ackIn).not.toBe(insertedIn);
  });

  it('writes a failed result into a context of its own after the dispatch', async () => {
    insertMock.mockReturnValueOnce(chainMock([{ id: 'job-1' }]));
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({ configId: 'config-1', featureLinkId: 'feature-1' });
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'helper crashed', stdout: 'not json' });
    let appliedIn: number | null = null;
    applyBackupCommandResultToJobMock.mockImplementationOnce(async () => {
      appliedIn = openAuthContext();
      return { applied: true, snapshotDbId: null, providerSnapshotId: null };
    });

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
    });

    expect(res.status).toBe(500);
    expect(applyBackupCommandResultToJobMock).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job-1', resultStatus: 'failed', result: { error: 'helper crashed' },
    }));
    expect(markBackupJobFailedIfInFlightMock).not.toHaveBeenCalled();
    expect(appliedIn).not.toBeNull();
  });

  it.each([
    ['without output', undefined],
    ['with output that is not a result', 'Msg 3201, Level 16, State 1'],
  ])('answers with the text of the SQL error of a backup that failed %s', async (_name, stdout) => {
    insertMock.mockReturnValueOnce(chainMock([{ id: 'job-1' }]));
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({ configId: 'config-1', featureLinkId: 'feature-1' });
    queueDestinationConfigSelect();
    const error = 'Msg 3201, Level 16, State 1: Cannot open backup device.';
    executeCommandMock.mockResolvedValueOnce({ status: 'failed', error, stdout });
    applyBackupCommandResultToJobMock.mockResolvedValueOnce({ applied: true, snapshotDbId: null, providerSnapshotId: null });

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
    });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error, code: 'command_failed' });
    expect(applyBackupCommandResultToJobMock).toHaveBeenCalledWith(expect.objectContaining({ result: { error } }));
  });

  it('records the destination storage identity on the on-demand job it creates', async () => {
    const jobInsert = chainMock([{ id: 'job-1' }]);
    insertMock.mockReturnValueOnce(jobInsert);
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({ configId: 'config-1', featureLinkId: 'feature-1' });
    queueDestinationConfigSelect({ provider: 's3', providerConfig: { endpoint: 'https://Storage.Example.com:9443', bucket: 'Backups', accessKeyId: 'AKIA', secretAccessKey: 'secret' } });
    executeCommandMock.mockResolvedValueOnce({ status: 'completed', stdout: JSON.stringify({ queued: true }) });

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
    });

    expect(res.status).toBe(202);
    // The snapshot persisted from this job copies the job's identity; without
    // it, restores of the snapshot cannot be served through a storage session.
    expect(jobInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      backupType: 'database',
      storageIdentity: 's3::storage.example.com:9443::Backups',
    }));
  });

  it('answers 409 and fails the job with the update message when the helper cannot write through a storage session', async () => {
    insertMock.mockReturnValueOnce(chainMock([{ id: '44444444-4444-4444-8444-444444444444' }]));
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({ configId: 'config-1', featureLinkId: 'feature-1' });
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE });

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
    });

    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json).toMatchObject({ error: BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE, reason: 'helper_update_required' });
    expect(markBackupJobFailedIfInFlightMock).toHaveBeenCalledWith(
      '44444444-4444-4444-8444-444444444444',
      BACKUP_WRITE_HELPER_UPDATE_REQUIRED_MESSAGE,
    );
  });

  // D20b item A: a resolved config id whose backup_configs row has since
  // been deleted must fail clearly and never create an orphaned job or
  // dispatch a command the helper can't act on.
  it('D20b: fails the MSSQL backup dispatch when the destination config no longer resolves', async () => {
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({
      configId: 'config-1',
      featureLinkId: 'feature-1',
    });
    selectMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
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
  // (proven live against agent 0.112.5). The route must recognize the ack and
  // report the job as still running rather than failing it.
  it('reports 202/running (not a parse failure) when the agent acks queue admission', async () => {
    insertMock.mockReturnValueOnce(chainMock([{ id: 'job-1' }]));
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({
      configId: 'config-1',
      featureLinkId: 'feature-1',
    });
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify({ queued: true }),
    });

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
    });

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.data).toEqual({ backupJobId: 'job-1', status: 'running', queued: true });
    expect(applyBackupStartedAckMock).toHaveBeenCalledWith({
      jobId: 'job-1',
      deviceId: DEVICE_ID,
      queued: true,
    });
    // Never treated as a completed-but-malformed terminal result.
    expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    expect(markBackupJobFailedIfInFlightMock).not.toHaveBeenCalled();
  });

  it('reports 202/running for a legacy {"started":true} ack too', async () => {
    insertMock.mockReturnValueOnce(chainMock([{ id: 'job-1' }]));
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({
      configId: 'config-1',
      featureLinkId: 'feature-1',
    });
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify({ started: true }),
    });

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
    });

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.data).toEqual({ backupJobId: 'job-1', status: 'running', queued: false });
    expect(applyBackupStartedAckMock).toHaveBeenCalledWith({
      jobId: 'job-1',
      deviceId: DEVICE_ID,
      queued: false,
    });
  });

  // D20-A/B: a queue-ack forwarded by an agent that hasn't picked up the
  // D20-B fix yet still arrives double-JSON-encoded. The route must recognize
  // it as an ack via the SAME tolerant parser used everywhere else, not just
  // the single-encoded (post-fix) shape.
  it('recognizes a double-encoded queue-ack from a pre-fix agent', async () => {
    insertMock.mockReturnValueOnce(chainMock([{ id: 'job-1' }]));
    resolveBackupConfigForDeviceMock.mockResolvedValueOnce({
      configId: 'config-1',
      featureLinkId: 'feature-1',
    });
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify(JSON.stringify({ queued: true })),
    });

    const res = await app.request('/backup/mssql/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
    });

    expect(res.status).toBe(202);
    expect(applyBackupStartedAckMock).toHaveBeenCalledWith({
      jobId: 'job-1',
      deviceId: DEVICE_ID,
      queued: true,
    });
  });

  // #6437: a real MSSQL restore can run well past 10 minutes, so the route
  // must dispatch async (queueCommandForExecution) and return as soon as the
  // command is queued, instead of blocking the HTTP request on
  // executeCommand's 10-minute waitForCommandResult poll — which terminalised
  // any longer-running restore as failed regardless of the reaper's ceiling.
  it('dispatches MSSQL restore asynchronously instead of blocking on executeCommand', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
        id: 'snapshot-db-1',
        providerSnapshotId: 'provider-snapshot-1',
        metadata: {
          backupKind: 'mssql_database',
          instance: 'MSSQLSERVER',
          backupFileName: 'AppDb_full_20260331.bak',
        },
        configId: 'config-1',
    }]));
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

    const res = await app.request('/backup/mssql/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_DB_ID,
        targetDatabase: 'AppDb_Restore',
      }),
    });

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.data).toEqual(expect.objectContaining({
      commandId: 'command-1',
      restoreJobId: 'restore-job-1',
      status: 'sent',
      deviceId: DEVICE_ID,
      targetDatabase: 'AppDb_Restore',
    }));
    // executeCommand must NOT be used for restore dispatch any more — it is
    // the synchronous, 10-minute-bounded path this fix removes.
    expect(executeCommandMock).not.toHaveBeenCalled();
    // #6974: dispatched through the restore_jobs-tracked helper so the
    // terminal result is persisted (commandResultHandlers.mssql_restore).
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    const opts = dispatchTrackedDbRestoreMock.mock.lastCall?.[0] as any;
    expect(opts).toEqual(expect.objectContaining({
      orgId: ORG_ID,
      snapshotId: 'snapshot-db-1',
      deviceId: DEVICE_ID,
      userId: 'user-123',
      commandType: 'MSSQL_RESTORE',
      engine: 'mssql',
    }));
    // The restore job id must be stamped into the command payload.
    expect(opts.buildPayload('restore-job-1')).toEqual(expect.objectContaining({
      restoreJobId: 'restore-job-1',
      instance: 'MSSQLSERVER',
      snapshotId: 'provider-snapshot-1',
      backupFileName: 'AppDb_full_20260331.bak',
      targetDatabase: 'AppDb_Restore',
      provider: 'local',
      providerConfigRef: { configId: 'config-1', orgId: ORG_ID },
    }));
    expect(opts.buildPayload('restore-job-1')).not.toHaveProperty('providerConfig');
  });

  it('reports a 502 when MSSQL restore fails to dispatch for a non-offline reason', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
        id: 'snapshot-db-1',
        providerSnapshotId: 'provider-snapshot-1',
        metadata: {
          backupKind: 'mssql_database',
          instance: 'MSSQLSERVER',
          backupFileName: 'AppDb_full_20260331.bak',
        },
        configId: 'config-1',
    }]));
    queueDestinationConfigSelect();
    dispatchTrackedDbRestoreMock.mockResolvedValueOnce({ ok: false, error: 'Failed to enqueue command' });

    const res = await app.request('/backup/mssql/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_DB_ID,
        targetDatabase: 'AppDb_Restore',
      }),
    });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Failed to enqueue command' });
  });

  // Mirrors routes/backup/restore.ts / vmrestore.ts: a device that is offline
  // is a routine, expected dispatch outcome — not the same as a genuine
  // enqueue/infra failure — so it must map to 409, not the blanket 502.
  it('reports a 409 when the target device is offline', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
        id: 'snapshot-db-1',
        providerSnapshotId: 'provider-snapshot-1',
        metadata: {
          backupKind: 'mssql_database',
          instance: 'MSSQLSERVER',
          backupFileName: 'AppDb_full_20260331.bak',
        },
        configId: 'config-1',
    }]));
    queueDestinationConfigSelect();
    dispatchTrackedDbRestoreMock.mockResolvedValueOnce({
      ok: false,
      error: 'Device is offline, cannot execute command',
    });

    const res = await app.request('/backup/mssql/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_DB_ID,
        targetDatabase: 'AppDb_Restore',
      }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Device is offline, cannot execute command' });
  });

  it('reports a 409 with the update instruction when the device backup helper is too old', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
        id: 'snapshot-db-1',
        providerSnapshotId: 'provider-snapshot-1',
        metadata: {
          backupKind: 'mssql_database',
          instance: 'MSSQLSERVER',
          backupFileName: 'AppDb_full_20260331.bak',
        },
        configId: 'config-1',
    }]));
    queueDestinationConfigSelect();
    dispatchTrackedDbRestoreMock.mockResolvedValueOnce({
      ok: false,
      error: BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE,
    });

    const res = await app.request('/backup/mssql/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_DB_ID,
        targetDatabase: 'AppDb_Restore',
      }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE });
  });

  // D20b item D: a snapshot that predates destination tracking (configId
  // NULL) must fail with a clear, distinct error — never silently dispatch
  // a restore the helper can't act on, and never guess the device's CURRENT
  // config (the snapshot's objects may live at a different destination).
  it('D20b: fails restore with a clear reason for a snapshot that predates destination tracking', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: 'snapshot-db-1',
      providerSnapshotId: 'provider-snapshot-1',
      metadata: {
        backupKind: 'mssql_database',
        instance: 'MSSQLSERVER',
        backupFileName: 'AppDb_full_20260331.bak',
      },
      configId: null,
    }]));

    const res = await app.request('/backup/mssql/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        deviceId: DEVICE_ID,
        snapshotId: SNAPSHOT_DB_ID,
        targetDatabase: 'AppDb_Restore',
      }),
    });

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.reason).toBe('legacy_snapshot');
    expect(executeCommandMock).not.toHaveBeenCalled();
  });

  it('verifies MSSQL snapshots using persisted artifact metadata', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: SNAPSHOT_DB_ID,
      deviceId: DEVICE_ID,
      providerSnapshotId: 'provider-snapshot-1',
      metadata: {
        backupKind: 'mssql_database',
        instance: 'MSSQLSERVER',
        backupFileName: 'AppDb_full_20260331.bak',
      },
      configId: 'config-1',
    }]));
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({
      status: 'completed',
      stdout: JSON.stringify({ valid: true }),
    });

    const res = await app.request(`/backup/mssql/verify/${SNAPSHOT_DB_ID}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(executeCommandMock).toHaveBeenCalledWith(
      DEVICE_ID,
      'MSSQL_VERIFY',
      expect.objectContaining({
        instance: 'MSSQLSERVER',
        snapshotId: 'provider-snapshot-1',
        backupFileName: 'AppDb_full_20260331.bak',
        provider: 'local',
        providerConfigRef: { configId: 'config-1', orgId: ORG_ID },
      }),
      expect.objectContaining({ userId: 'user-123' })
    );
    expect(executeCommandMock.mock.lastCall?.[2]).not.toHaveProperty('providerConfig');
  });

  it('answers 409 with the update instruction when the device backup helper cannot verify', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: SNAPSHOT_DB_ID,
      deviceId: DEVICE_ID,
      providerSnapshotId: 'provider-snapshot-1',
      metadata: { backupKind: 'mssql_database', instance: 'MSSQLSERVER', backupFileName: 'AppDb_full_20260331.bak' },
      configId: 'config-1',
    }]));
    queueDestinationConfigSelect();
    executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE });

    const res = await app.request(`/backup/mssql/verify/${SNAPSHOT_DB_ID}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE });
  });

  it('rejects cross-org device discovery', async () => {
    authorizeResilienceResourcesMock.mockRejectedValueOnce(
      new ResilienceAuthorizationError(404, 'resource_not_found')
    );

    const res = await app.request(`/backup/mssql/discover/${DEVICE_ID}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(404);
    expect(executeCommandMock).not.toHaveBeenCalled();
  });

  describe('the wait for the device holds no transaction', () => {
    const send = (path: string) => app.request(path, { method: 'POST', headers: { Authorization: 'Bearer token' } });
    const discover = () => send(`/backup/mssql/discover/${DEVICE_ID}`);
    const verify = () => {
      selectMock.mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_DB_ID, deviceId: DEVICE_ID, providerSnapshotId: 'provider-snapshot-1', configId: 'config-1',
        metadata: { backupKind: 'mssql_database', instance: 'MSSQLSERVER', backupFileName: 'AppDb_full.bak' },
      }]));
      queueDestinationConfigSelect();
      return send(`/backup/mssql/verify/${SNAPSHOT_DB_ID}`);
    };
    const ACTIONS: Array<[string, () => Response | Promise<Response>]> = [['discovery', discover], ['verification', verify]];
    const LIST = { status: 'completed', stdout: JSON.stringify([{ name: 'SQLEXPRESS' }]) };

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
      insertMock.mockImplementation(() => { seen.push(['store', openAuthContext()]); return chainMock([]); });
      executeCommandMock.mockResolvedValueOnce(LIST);
      expect(await (await discover()).json()).toMatchObject({ discovery: { outcome: 'stored', found: 1 } });
      expect(seen).toEqual([['authorize', 1], ['authorize', 2], ['store', 2]]);
    });

    it('stores nothing, and shows nothing, when the device left the organization during the wait', async () => {
      authorizeResilienceResourcesMock
        .mockResolvedValueOnce({ resources: [] })
        .mockRejectedValueOnce(new ResilienceAuthorizationError(404, 'resource_not_found'));
      executeCommandMock.mockResolvedValueOnce(LIST);
      const res = await discover();
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'resource_not_found' });
      expect(insertMock).not.toHaveBeenCalled();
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

    it('says that a discovery was not stored when the second transaction does not open', async () => {
      executeCommandMock.mockResolvedValueOnce(LIST);
      vi.mocked(withAuthDbAccessContext)
        .mockImplementationOnce(async (_auth, fn) => fn())
        .mockRejectedValueOnce(new Error('no connection'));
      const res = await discover();
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ discovery: { outcome: 'not_stored' } });
    });

    it.each(ACTIONS.flatMap(([name, act]) => ([
      ['times out', { status: 'timeout', error: 'timed out' }],
      ['ends without an outcome', { status: 'failed', error: 'Command did not complete', provenance: 'server_outcome' }],
      ['was running when the agent stopped', { status: 'failed', error: 'agent restarted while command was running', provenance: 'agent_result' }],
      ['was done but could not be recorded', { status: 'failed', agentStatus: 'completed', error: 'The agent reported a result, but the server could not record it', provenance: 'agent_result' }],
      ['loses the helper', { status: 'failed', error: 'x: session closed while waiting for response', provenance: 'agent_result' }],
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

    // The entry that goes with the command says only "dispatched", and it switches off
    // the general entry of the request, which used to name the caller and the outcome.
    it.each([
      ['a stored list', LIST, { result: 'success', details: { outcome: 'stored', instanceCount: 1 } }],
      ['an unreadable answer', { status: 'completed', stdout: 'not json' }, { result: 'success', details: { outcome: 'unreadable' } }],
      ['no answer', { status: 'timeout', error: 'timed out' }, { result: 'dispatched', details: { code: 'command_timeout' } }],
      ['a failure on the device', { status: 'failed', error: 'no SQL Server', provenance: 'agent_result' }, { result: 'failure', details: { code: 'command_failed' } }],
      ['a command that was never sent', { status: 'timeout', neverSent: true, provenance: 'server_outcome' }, { result: 'failure', details: { code: 'command_not_sent' } }],
    ])('records the outcome of a discovery: %s', async (_name, answer, entry) => {
      insertMock.mockImplementation(() => chainMock([]));
      executeCommandMock.mockResolvedValueOnce(answer);
      await discover();
      expect(writeRouteAuditMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        orgId: ORG_ID, action: 'mssql.discover', resourceType: 'device', resourceId: DEVICE_ID, ...entry,
      });
    });

    it('records a discovery whose list could not be saved as a failure', async () => {
      insertMock.mockImplementation(() => { throw new Error('insert failed'); });
      executeCommandMock.mockResolvedValueOnce(LIST);
      expect((await discover()).status).toBe(200);
      expect(writeRouteAuditMock).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
        action: 'mssql.discover', result: 'failure', details: { code: 'result_not_saved' },
      }));
    });

    it('leaves a discovery without a command to the general entry of the request', async () => {
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'Device is offline', provenance: 'no_row' });
      await discover();
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
    });

    it.each(ACTIONS)('says that a %s was never sent', async (_name, act) => {
      executeCommandMock.mockResolvedValueOnce({ status: 'timeout', neverSent: true, provenance: 'server_outcome' });
      const res = await act();
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'command_not_sent' });
    });

    it.each(ACTIONS)('names a clear failure of a %s with a code', async (_name, act) => {
      executeCommandMock.mockResolvedValueOnce({ status: 'failed', error: 'Device is offline, cannot execute command', provenance: 'no_row' });
      const res = await act();
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Device is offline, cannot execute command', code: 'command_failed' });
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

      const res = await app.request(`/backup/mssql/discover/${DEVICE_ID}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
    });

    it('answers 409 TENANT_INACTIVE for a backup and fails the job with the refusal message', async () => {
      insertMock.mockReturnValueOnce(chainMock([{ id: '44444444-4444-4444-8444-444444444444' }]));
      resolveBackupConfigForDeviceMock.mockResolvedValueOnce({ configId: 'config-1', featureLinkId: 'feature-1' });
      queueDestinationConfigSelect();
      executeCommandMock.mockResolvedValueOnce(refusedExecution);

      const res = await app.request('/backup/mssql/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ deviceId: DEVICE_ID, instance: 'MSSQLSERVER', database: 'AppDb' }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
      expect(markBackupJobFailedIfInFlightMock).toHaveBeenCalledWith(
        '44444444-4444-4444-8444-444444444444',
        TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      );
      expect(applyBackupCommandResultToJobMock).not.toHaveBeenCalled();
    });

    it('answers 409 TENANT_INACTIVE for a restore', async () => {
      selectMock.mockReturnValueOnce(chainMock([{
        id: 'snapshot-db-1',
        providerSnapshotId: 'provider-snapshot-1',
        metadata: {
          backupKind: 'mssql_database',
          instance: 'MSSQLSERVER',
          backupFileName: 'AppDb_full_20260331.bak',
        },
        configId: 'config-1',
      }]));
      queueDestinationConfigSelect();
      dispatchTrackedDbRestoreMock.mockResolvedValueOnce({
        ok: false,
        error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
        refusal: 'tenant_inactive',
      });

      const res = await app.request('/backup/mssql/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          deviceId: DEVICE_ID,
          snapshotId: SNAPSHOT_DB_ID,
          targetDatabase: 'AppDb_Restore',
        }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
    });

    it('answers 409 TENANT_INACTIVE for a verify', async () => {
      selectMock.mockReturnValueOnce(chainMock([{
        id: SNAPSHOT_DB_ID,
        deviceId: DEVICE_ID,
        providerSnapshotId: 'provider-snapshot-1',
        metadata: { backupKind: 'mssql_database', instance: 'MSSQLSERVER', backupFileName: 'AppDb_full_20260331.bak' },
        configId: 'config-1',
      }]));
      queueDestinationConfigSelect();
      executeCommandMock.mockResolvedValueOnce(refusedExecution);

      const res = await app.request(`/backup/mssql/verify/${SNAPSHOT_DB_ID}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
    });
  });
});
