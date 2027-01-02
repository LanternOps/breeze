import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const queueCommandForExecutionMock = vi.fn();
const queueBackupStopCommandMock = vi.fn();
const authorizeResilienceResourcesMock = vi.fn();
const cancelBareMetalRecoveryMock = vi.fn();
const runOutsideDbContextMock = vi.fn((fn: () => unknown) => fn());
const authzState = vi.hoisted(() => ({
  allowedPermissions: new Set<string>(['*:*']),
}));
const SITE_A = '11111111-1111-4111-8111-111111111111';
const SITE_B = '22222222-2222-4222-8222-222222222222';
let permissionsState: any;

function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'where', 'limit', 'returning', 'values', 'set', 'orderBy', 'innerJoin', 'leftJoin']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

const selectMock = vi.fn(() => chainMock([]));
const insertMock = vi.fn(() => chainMock([]));
const updateMock = vi.fn(() => chainMock([]));
const deleteMock = vi.fn(() => chainMock([]));
const transactionMock = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({
  select: (...args: unknown[]) => selectMock(...(args as [])),
  execute: async () => [{ prior_ms: 0 }],
}));

vi.mock('../../db', () => ({
  db: {
    // disableJitForIndexReads before an index read (#12741).
    execute: async () => [],
    select: (...args: unknown[]) => selectMock(...(args as [])),
    insert: (...args: unknown[]) => insertMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
    delete: (...args: unknown[]) => deleteMock(...(args as [])),
    // The selection walk reads each page in a savepoint with a lowered
    // statement_timeout; the savepoint's executor is the same select mock.
    transaction: (fn: (tx: unknown) => Promise<unknown>) => transactionMock(fn),
  },
  runOutsideDbContext: (...args: unknown[]) => runOutsideDbContextMock(...(args as [any])),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  runAfterDbContextExit: (_label: string, work: () => unknown) => { afterContextWork.push(work); },
}));

// #11026: selective restore on a snapshot with no index asks for one.
let afterContextWork: Array<() => unknown> = [];
const enqueueHydrationMock = vi.fn(async (..._args: unknown[]) => 'job-1');
vi.mock('../../jobs/backupSnapshotFileIndexWorker', () => ({
  enqueueSnapshotFileIndexHydration: (...args: unknown[]) => enqueueHydrationMock(...args),
}));

vi.mock('../../db/schema', () => ({
  backupSnapshotFiles: {
    id: 'backup_snapshot_files.id',
    snapshotDbId: 'backup_snapshot_files.snapshot_db_id',
    sourcePath: 'backup_snapshot_files.source_path',
  },
  backupSnapshots: {
    id: 'backup_snapshots.id',
    orgId: 'backup_snapshots.org_id',
    deviceId: 'backup_snapshots.device_id',
    snapshotId: 'backup_snapshots.snapshot_id',
  },
  backupConfigs: {
    id: 'backup_configs.id',
    orgId: 'backup_configs.org_id',
    provider: 'backup_configs.provider',
    providerConfig: 'backup_configs.provider_config',
  },
  restoreJobs: {
    id: 'restore_jobs.id',
    orgId: 'restore_jobs.org_id',
    snapshotId: 'restore_jobs.snapshot_id',
    deviceId: 'restore_jobs.device_id',
    restoreType: 'restore_jobs.restore_type',
    targetPath: 'restore_jobs.target_path',
    selectedPaths: 'restore_jobs.selected_paths',
    status: 'restore_jobs.status',
    startedAt: 'restore_jobs.started_at',
    completedAt: 'restore_jobs.completed_at',
    restoredSize: 'restore_jobs.restored_size',
    restoredFiles: 'restore_jobs.restored_files',
    targetConfig: 'restore_jobs.target_config',
    commandId: 'restore_jobs.command_id',
    createdAt: 'restore_jobs.created_at',
    updatedAt: 'restore_jobs.updated_at',
  },
  deviceCommands: {
    id: 'device_commands.id',
    status: 'device_commands.status',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.org_id',
    siteId: 'devices.site_id',
    status: 'devices.status',
  },
}));

vi.mock('../../middleware/auth', () => ({
  requireScope: vi.fn(() => (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => (c: any, next: any) => {
    if (
      !authzState.allowedPermissions.has('*:*') &&
      !authzState.allowedPermissions.has(`${resource}:${action}`)
    ) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    return next();
  }),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../../services/commandQueue', () => ({
  CommandTypes: {
    BACKUP_RESTORE: 'backup_restore',
  },
  queueBackupStopCommand: (...args: unknown[]) => queueBackupStopCommandMock(...(args as [])),
  queueCommandForExecution: (...args: unknown[]) => queueCommandForExecutionMock(...(args as [])),
}));

vi.mock('../../services/bareMetalRecoveryService', () => ({
  cancelBareMetalRecovery: (...args: unknown[]) => cancelBareMetalRecoveryMock(...(args as [])),
  BareMetalRecoveryError: class BareMetalRecoveryError extends Error {
    constructor(public code: string, public status = 409) { super(code); }
  },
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

// The integrity check itself is covered in restoreIntegrityGate.test.ts; here
// only how the route uses its answer.
const integrityGate = vi.hoisted(() => ({
  check: vi.fn(),
  record: vi.fn(),
}));
vi.mock('./restoreIntegrityGate', () => ({
  checkRestoreIntegrityRequest: (...args: unknown[]) => integrityGate.check(...args),
  recordRequestAuthorization: (...args: unknown[]) => integrityGate.record(...args),
  restoreIntegrityResponse: (c: any, check: any) => c.json(check.body, check.status),
}));
// What the real integrity gate reads, for the tests that run it end to end
// ("confirming a restore through the real integrity gate" below).
const gateDeps = vi.hoisted(() => ({
  resolveRestoreIntegrity: vi.fn(),
  userIsMfaProtected: vi.fn(),
  consumeStepUpGrant: vi.fn(),
  getUserEpochs: vi.fn(),
  recordRestoreAuthorization: vi.fn(),
  restoreTargetRefusal: vi.fn(),
  enable2fa: { value: true },
}));
vi.mock('../../services/backupRestoreIntegrity', () => ({
  resolveRestoreIntegrity: (...args: unknown[]) => gateDeps.resolveRestoreIntegrity(...args),
  // The condition itself is proved against Postgres (backupSnapshotBrowse.integration.test.ts).
  readableIndexCondition: () => undefined,
  INDEX_BINDABLE_ATTESTATION_STATUSES: new Set(['pending', 'verified', 'producer_only']),
  indexFailedOnAttestation: () => false,
}));
vi.mock('../auth/helpers', () => ({
  userIsMfaProtected: (...args: unknown[]) => gateDeps.userIsMfaProtected(...args),
}));
vi.mock('../auth/schemas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/schemas')>()),
  get ENABLE_2FA() {
    return gateDeps.enable2fa.value;
  },
}));
vi.mock('../../services/mfaStepUpGrant', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/mfaStepUpGrant')>()),
  consumeStepUpGrant: (...args: unknown[]) => gateDeps.consumeStepUpGrant(...args),
}));
vi.mock('../../services/authEpochs', () => ({
  getUserEpochs: (...args: unknown[]) => gateDeps.getUserEpochs(...args),
}));
vi.mock('../../services/backupRestoreAuthorization', () => ({
  recordRestoreAuthorization: (...args: unknown[]) => gateDeps.recordRestoreAuthorization(...args),
}));
vi.mock('../../services/restoreTargetReadiness', () => ({
  restoreTargetRefusal: (...args: unknown[]) => gateDeps.restoreTargetRefusal(...args),
}));

// Device-name enrichment is covered in deviceNames.test.ts; keep these list
// tests focused on scoping (they assert exact select() call counts).
const attachNamesMock = vi.hoisted(() => vi.fn(async (_orgId: string, rows: unknown[]) => rows));
vi.mock('./deviceNames', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./deviceNames')>()),
  attachDeviceNames: (...args: [string, unknown[]]) => attachNamesMock(...args),
}));

import { restoreRoutes } from './restore';
import { ResilienceAuthorizationError } from '../../services/resilienceSiteAuthorization';
import { BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE } from '../../services/backupReadHelperGate';
import { RESTORE_HELPER_UPDATE_REQUIRED_MESSAGE } from '../../services/backupRestoreGate';
import { TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE } from '../../services/tenantWorkEligibility';
import { writeRouteAudit } from '../../services/auditEvents';
import { recordBackupDispatchFailure } from '../../services/backupMetrics';

const RESTORE_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_RESTORE_ID = '44444444-4444-4444-8444-444444444444';
const THIRD_RESTORE_ID = '55555555-5555-4555-8555-555555555555';
const FOURTH_RESTORE_ID = '66666666-6666-4666-8666-666666666666';
const REBUILD_ID = '77777777-7777-4777-8777-777777777777';
const MISSING_RESTORE_ID = '88888888-8888-4888-8888-888888888888';

describe('restore routes', () => {
  let app: Hono;

  it.each([
    ['GET', '/restore/0c1fc9b7-', 'id'],
    ['POST', '/restore/0c1fc9b7-/cancel', 'id'],
  ])('rejects a malformed path ID on %s %s', async (method, path, field) => {
    const res = await app.request(path, { method, headers: { Authorization: 'Bearer token' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: expect.any(String),
      details: { formErrors: [], fieldErrors: { [field]: [expect.any(String)] } },
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    selectMock.mockImplementation(() => chainMock([]));
    insertMock.mockReset();
    insertMock.mockImplementation(() => chainMock([]));
    updateMock.mockReset();
    updateMock.mockImplementation(() => chainMock([]));
    deleteMock.mockReset();
    deleteMock.mockImplementation(() => chainMock([]));
    permissionsState = undefined;
    authzState.allowedPermissions.clear();
    authzState.allowedPermissions.add('*:*');
    authorizeResilienceResourcesMock.mockResolvedValue({ resources: [] });
    integrityGate.check.mockResolvedValue({ ok: true, authorizationReason: null });
    integrityGate.record.mockResolvedValue('authorization-1');
    app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth', {
        principal: { kind: 'user_session' },
        user: { id: 'user-1', email: 'test@example.com', name: 'Test User', isPlatformAdmin: false },
        scope: 'organization',
        orgId: 'org-1',
        partnerId: null,
        accessibleOrgIds: ['org-1'],
        canAccessOrg: (candidateOrgId: string) => candidateOrgId === 'org-1',
        orgCondition: () => undefined,
        token: { sub: 'user-1', scope: 'organization' } as any,
      });
      if (permissionsState) {
        c.set('permissions', permissionsState);
      }
      await next();
    });
    app.route('/', restoreRoutes);
  });

  it('denies a source-site restore before reading snapshot metadata or creating side effects', async () => {
    authorizeResilienceResourcesMock.mockRejectedValueOnce(
      new ResilienceAuthorizationError(403, 'site_access_denied')
    );

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', deviceId: 'device-1', restoreType: 'full' }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'site_access_denied' });
    expect(selectMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  it('authorizes cancel from restore-job lineage before reading or mutating the job', async () => {
    authorizeResilienceResourcesMock.mockRejectedValueOnce(
      new ResilienceAuthorizationError(403, 'site_access_denied')
    );

    const res = await app.request(`/restore/${RESTORE_ID}/cancel`, { method: 'POST' });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'site_access_denied' });
    expect(selectMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
  });

  it('denies an explicit out-of-scope restore device filter for site-restricted users', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock.mockReturnValueOnce(chainMock([
      { id: 'device-in', siteId: SITE_A },
    ]));

    const res = await app.request('/restore?deviceId=device-out');

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'site_access_denied' });
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('narrows restore job lists to allowed target device sites for site-restricted users', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    const allowedDevicesChain = chainMock([
      { id: 'device-in', siteId: SITE_A },
      { id: 'device-out', siteId: SITE_B },
    ]);
    const restoreChain = chainMock([makeRestoreJob({ id: 'restore-in', deviceId: 'device-in' })]);
    selectMock
      .mockReturnValueOnce(allowedDevicesChain)
      .mockReturnValueOnce(restoreChain);

    const res = await app.request('/restore');

    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(1);
    expect(restoreChain.where).toHaveBeenCalled();
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  it("D17: site-scoped restore listing does not drop a job whose snapshot was retention-deleted (SET NULL)", async () => {
    // restore_jobs.snapshot_id is ON DELETE SET NULL since 2026-10-15-140004,
    // so a job can legitimately have snapshotId: null while its device stays
    // very much in scope. Before the fix, the site-scoping predicate was a
    // bare `exists (select 1 from backup_snapshots where ... )` keyed off
    // restore_jobs.snapshot_id — with snapshot_id NULL, no row can ever
    // satisfy that EXISTS (a NULL join key never matches), so the predicate
    // silently excluded the job from every site-scoped listing regardless of
    // whether its own device was allowed. The preceding
    // `restoreJobs.deviceId IN allowedDeviceIds` condition already bounds the
    // query correctly on its own, so the EXISTS clause must not re-narrow a
    // null-snapshot row out.
    permissionsState = { allowedSiteIds: [SITE_A] };
    const allowedDevicesChain = chainMock([{ id: 'device-in', siteId: SITE_A }]);
    const restoreChain = chainMock([
      makeRestoreJob({ id: 'restore-in', deviceId: 'device-in', snapshotId: null }),
    ]);
    selectMock
      .mockReturnValueOnce(allowedDevicesChain)
      .mockReturnValueOnce(restoreChain);

    const res = await app.request('/restore');

    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(1);

    // Inspect the compiled WHERE predicate directly (the mock resolves
    // whatever is queued regardless of the predicate, so asserting on the
    // response body alone can't tell a correct query from a broken one that
    // happens to be fed the "right" mocked rows) — this is the same
    // PgDialect().sqlToQuery() technique used elsewhere in this repo to pin
    // raw `sql` fragment text (see recoveryBootstrap.test.ts).
    const whereArg = restoreChain.where.mock.calls[0]![0] as SQL;
    const { sql: compiledSql } = new PgDialect().sqlToQuery(whereArg);
    const normalized = compiledSql.toLowerCase();
    expect(normalized).toContain('is null');
    expect(normalized).toContain('or exists (');
  });

  it('keeps unrestricted restore list behavior unchanged', async () => {
    const restoreChain = chainMock([
      makeRestoreJob({ id: 'restore-in', deviceId: 'device-in' }),
      makeRestoreJob({ id: 'restore-out', deviceId: 'device-out' }),
    ]);
    selectMock.mockReturnValueOnce(restoreChain);

    const res = await app.request('/restore');

    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(2);
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('returns the device-name-enriched rows, with restoreMode, from the list and get routes (#7213)', async () => {
    attachNamesMock.mockImplementationOnce(async (_orgId, rows) =>
      (rows as Array<{ deviceId: string }>).map((r) => ({ ...r, deviceName: 'FRONT-DESK-01' })));
    selectMock.mockReturnValueOnce(chainMock([
      makeRestoreJob({ id: 'restore-vm', deviceId: 'device-in', targetConfig: { hypervisor: 'hyperv', vmName: 'x' } }),
    ]));

    const res = await app.request('/restore');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data[0].deviceName).toBe('FRONT-DESK-01');
    expect(body.data[0].restoreMode).toBe('vm');
    expect(attachNamesMock).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining([
      expect.objectContaining({ deviceId: 'device-in', restoreMode: 'vm' }),
    ]));
  });

  it('denies restore creation without backup read permission even when device execution is allowed', async () => {
    authzState.allowedPermissions.clear();
    authzState.allowedPermissions.add('devices:execute');

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'full' }),
    });

    expect(res.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  it('offers the complete backup instead of dispatching a private listed-file restore', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: 'snap-db-1', orgId: 'org-1', coverageKind: 'seed_checkpoint', seedPromotedAt: new Date(),
      fileIndexStatus: 'complete', metadata: { privateSeedCheckpoint: true },
    }]));
    const res = await app.request('/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'selective', selectedPaths: ['C:/a.txt'] }),
    });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain('complete backup');
    expect(insertMock).not.toHaveBeenCalled();
  });

  it.each([
    ['full', new Date(), 'complete', null, 'checkpoint_selective_only'],
    ['selective', null, 'complete', null, 'checkpoint_not_ready'],
    ['selective', new Date(), 'pending', null, 'checkpoint_not_ready'],
    ['selective', new Date(), 'complete', new Date(), 'checkpoint_not_ready'],
  ] as const)('guards %s checkpoint restore with promotion %s and index %s', async (restoreType, seedPromotedAt, fileIndexStatus, seedDroppedAt, code) => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: 'snap-db-1', orgId: 'org-1', coverageKind: 'seed_checkpoint', seedPromotedAt, fileIndexStatus, seedDroppedAt,
    }]));
    const res = await app.request('/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType, selectedPaths: restoreType === 'selective' ? ['C:/a.txt'] : [] }),
    });
    expect(await res.json()).toMatchObject({ code });
    expect(res.status).toBe(409);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('creates a restore job and persists the queued command id', async () => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
      )
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } }]));
    insertMock.mockReturnValueOnce(
      chainMock([{
        id: 'restore-1',
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'full',
        selectedPaths: [],
        status: 'pending',
        targetPath: null,
        startedAt: null,
        completedAt: null,
        restoredSize: null,
        restoredFiles: null,
        targetConfig: null,
        commandId: null,
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      }])
    );
    queueCommandForExecutionMock.mockResolvedValueOnce({
      command: { id: 'command-1', status: 'sent' },
    });
    updateMock.mockReturnValueOnce(
      chainMock([{
        id: 'restore-1',
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'full',
        selectedPaths: [],
        status: 'running',
        targetPath: null,
        startedAt: new Date('2026-04-01T00:00:00Z'),
        completedAt: null,
        restoredSize: null,
        restoredFiles: null,
        targetConfig: null,
        commandId: 'command-1',
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      }])
    );

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'full' }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.commandId).toBe('command-1');
    expect(runOutsideDbContextMock).toHaveBeenCalled();
    expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
      'device-1',
      'backup_restore',
      {
        restoreJobId: 'restore-1',
        snapshotId: 'provider-snap-1',
        targetPath: '',
        selectedPaths: [],
        // Only a stable reference is persisted; the destination (and any
        // credential in it) is resolved when the command is delivered.
        provider: 's3',
        providerConfigRef: { configId: 'cfg-1', orgId: 'org-1' },
      },
      { userId: 'user-1' }
    );
  });

  describe('#12638 a volume-root target needs allowOverwriteOriginals', () => {
    const primeLookups = (osType?: string) =>
      selectMock
        .mockReturnValueOnce(
          chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
        )
        .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online', osType }]));
    function primeRestore(targetPath: string, osType?: string) {
      primeLookups(osType)
        .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } }]));
      const row = {
        id: 'restore-1', snapshotId: 'snap-db-1', deviceId: 'device-1', restoreType: 'full', selectedPaths: [],
        status: 'pending', targetPath, startedAt: null, completedAt: null, restoredSize: null, restoredFiles: null,
        targetConfig: null, commandId: null,
        createdAt: new Date('2026-04-01T00:00:00Z'), updatedAt: new Date('2026-04-01T00:00:00Z'),
      };
      insertMock.mockReturnValueOnce(chainMock([row]));
      queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'command-1', status: 'sent' } });
      updateMock.mockReturnValueOnce(chainMock([{ ...row, status: 'running', commandId: 'command-1' }]));
    }
    const post = (body: Record<string, unknown>) =>
      app.request('/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'full', ...body }),
      });

    it.each(['C:\\', 'c:/', '/', '\\\\?\\D:\\', '\\\\nas\\share\\'])(
      'refuses %j without the flag, before reading anything or creating a job',
      async (targetPath) => {
        const res = await post({ targetPath });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.code).toBe('restore_would_overwrite_originals');
        expect(body.error).toMatch(/original/i);
        expect(selectMock).not.toHaveBeenCalled();
        expect(insertMock).not.toHaveBeenCalled();
        expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
      }
    );

    it('sends allowOverwriteOriginals to the helper when the request sets it', async () => {
      primeRestore('C:\\');
      const res = await post({ targetPath: 'C:\\', allowOverwriteOriginals: true });
      expect(res.status).toBe(201);
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        'device-1',
        'backup_restore',
        expect.objectContaining({ targetPath: 'C:\\', allowOverwriteOriginals: true }),
        { userId: 'user-1' }
      );
    });

    // #12671: the cases shared with the backup helper's tests. Every target
    // any kind of device would need confirmation for is refused without the
    // flag; every ordinary folder still goes through without it.
    const restoreTargetVectors: Array<{ target: string; expect: Record<string, string> }> = JSON.parse(
      readFileSync(join(__dirname, '../../../../../packages/shared/src/fixtures/restore-target-root-vectors.json'), 'utf8'),
    ).cases;
    const needsFlag = restoreTargetVectors.filter((v) => Object.values(v.expect).some((c) => c !== 'not-root')).map((v) => v.target);
    const folders = restoreTargetVectors
      .filter((v) => v.target.trim() !== '' && Object.values(v.expect).every((c) => c === 'not-root'))
      .map((v) => v.target);

    it('reads the shared restore-target cases', () => {
      expect(needsFlag.length).toBeGreaterThan(50);
      expect(folders.length).toBeGreaterThan(20);
    });

    // A root for macOS alone is decided once the device is known (#12747).
    it.each(needsFlag)('refuses shared case %j without the flag', async (targetPath) => {
      primeLookups('macos');
      const res = await post({ targetPath });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('restore_would_overwrite_originals');
      expect(insertMock).not.toHaveBeenCalled();
    });

    it.each([['linux', 201], ['macos', 400], ['windows', 400], [undefined, 400]])(
      '/Volumes/restore on %s answers %i (#12747)', async (osType, status) => {
        if (status === 201) primeRestore('/Volumes/restore', osType);
        else primeLookups(osType);
        const res = await post({ targetPath: '/Volumes/restore' });
        expect(res.status).toBe(status);
        expect(insertMock).toHaveBeenCalledTimes(status === 201 ? 1 : 0);
        expect(queueCommandForExecutionMock).toHaveBeenCalledTimes(status === 201 ? 1 : 0);
      },
    );

    it.each(folders)('accepts shared folder case %j without the flag', async (targetPath) => {
      primeRestore(targetPath);
      const res = await post({ targetPath });
      expect(res.status).toBe(201);
      const payload = queueCommandForExecutionMock.mock.calls[0]![2] as Record<string, unknown>;
      expect(payload).not.toHaveProperty('allowOverwriteOriginals');
    });

    // The helper receives the target exactly as sent, so that exact string is
    // what is classified: surrounding whitespace is neither trimmed off the
    // forwarded target nor allowed to hide a root from the check.
    it('classifies and forwards the same, untrimmed target', async () => {
      const refused = await post({ targetPath: ' :\\' });
      expect(refused.status).toBe(400);
      expect((await refused.json()).code).toBe('restore_would_overwrite_originals');

      primeRestore('D:\\Restore ');
      const res = await post({ targetPath: 'D:\\Restore ' });
      expect(res.status).toBe(201);
      const payload = queueCommandForExecutionMock.mock.calls[0]![2] as Record<string, unknown>;
      expect(payload.targetPath).toBe('D:\\Restore ');
      expect(payload).not.toHaveProperty('allowOverwriteOriginals');
    });

    it('leaves a folder target unchanged: no flag needed, none sent', async () => {
      primeRestore('D:\\Restored');
      const res = await post({ targetPath: 'D:\\Restored' });
      expect(res.status).toBe(201);
      const payload = queueCommandForExecutionMock.mock.calls[0]![2] as Record<string, unknown>;
      expect(payload.targetPath).toBe('D:\\Restored');
      expect(payload).not.toHaveProperty('allowOverwriteOriginals');
    });

    it('rejects an over-long targetPath with a 400 before the guard or any lookup (#12654)', async () => {
      const ok = await post({ targetPath: `D:\\${'a'.repeat(32_767 - 3)}`, allowOverwriteOriginals: false });
      // exactly at the limit passes validation (it then proceeds past the guard)
      expect(ok.status).not.toBe(400);
      vi.clearAllMocks();
      const res = await post({ targetPath: `C:\\${' '.repeat(32_767)}x` });
      expect(res.status).toBe(400);
      expect(selectMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('refuses the flag without a target: the staging folder never overwrites anything', async () => {
      const res = await post({ allowOverwriteOriginals: true });
      expect(res.status).toBe(400);
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });
  });

  // D12: once backupResultPersistence.ts indexes the agent's stable
  // originalPath (e.g. C:\assure\src\content\prefix\pick.txt) instead of the
  // transient VSS shadow-copy device path, a selective restore's selectedPaths
  // — which the agent also matches by originalPath — must exact-match
  // backup_snapshot_files.source_path and succeed, instead of 400ing with
  // "Selected path is not available in this snapshot".
  describe('#11026 selective restore without a readable index', () => {
    const snapshot = { id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' };
    const indexRow = (overrides: Record<string, unknown>) => ({
      id: 'snap-db-1', fileCount: 18000, fileIndexStatus: 'none', fileIndexManifestSha256: null, fileIndexError: null,
      fileIndexHydratedAt: null, integrityStatus: 'pending', storageIdentity: 's3::e::b', attestationStatus: null,
      attestationManifestSha256: null, hasRows: false, ...overrides,
    });
    const post = () => app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'selective', selectedPaths: ['C:/a.txt'] }),
    });

    beforeEach(() => {
      afterContextWork = [];
      enqueueHydrationMock.mockClear();
    });

    it('a none snapshot answers 409 index_unavailable and requests hydration after the context exits', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([snapshot]))
        .mockReturnValueOnce(chainMock([])) // no readable rows
        .mockReturnValueOnce(chainMock([indexRow({})]));
      const res = await post();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'index_unavailable' });
      expect(enqueueHydrationMock).not.toHaveBeenCalled();
      for (const run of afterContextWork) await run();
      expect(enqueueHydrationMock).toHaveBeenCalledWith('snap-db-1', 'browse');
    });

    it('a selection walk that runs out of time answers 503 index_query_timeout and creates nothing', async () => {
      selectMock.mockReturnValueOnce(chainMock([snapshot]));
      transactionMock.mockRejectedValueOnce(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
      const res = await post();
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'index_query_timeout' });
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('rows of a snapshot with a mismatched attestation are not readable: 409, and no hydration is requested', async () => {
      selectMock
        .mockReturnValueOnce(chainMock([snapshot]))
        .mockReturnValueOnce(chainMock([]))
        .mockReturnValueOnce(chainMock([indexRow({ hasRows: true, attestationStatus: 'mismatch', attestationManifestSha256: 'a'.repeat(64) })]));
      const res = await post();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'index_unavailable' });
      for (const run of afterContextWork) await run();
      expect(enqueueHydrationMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
    });
  });

  it('dispatches only the indexed path for a promoted checkpoint without a live series', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([{
        id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1',
        coverageKind: 'seed_checkpoint', seedPromotedAt: new Date(), seedDroppedAt: null, fileIndexStatus: 'complete',
      }]))
      .mockReturnValueOnce(chainMock([{ sourcePath: '/listed' }, { sourcePath: '/other' }]))
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'example' } }]));
    insertMock.mockReturnValueOnce(chainMock([makeRestoreJob({ id: 'restore-1', restoreType: 'selective', selectedPaths: ['/listed'] })]));
    queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'command-1', status: 'sent' } });
    const res = await app.request('/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'selective', selectedPaths: ['/listed'] }),
    });
    expect(res.status).toBe(201);
    expect(queueCommandForExecutionMock).toHaveBeenCalledWith('device-1', 'backup_restore',
      expect.objectContaining({ selectedPaths: ['/listed'] }), expect.anything());
  });

  it('accepts a selective restore selection matching the indexed originalPath', async () => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
      )
      .mockReturnValueOnce(
        chainMock([{ id: 'file-1', sourcePath: 'C:\\assure\\src\\content\\prefix\\pick.txt' }])
      )
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } }]));
    insertMock.mockReturnValueOnce(
      chainMock([{
        id: 'restore-1',
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'selective',
        selectedPaths: ['C:\\assure\\src\\content\\prefix\\pick.txt'],
        status: 'pending',
        targetPath: null,
        startedAt: null,
        completedAt: null,
        restoredSize: null,
        restoredFiles: null,
        targetConfig: null,
        commandId: null,
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      }])
    );
    queueCommandForExecutionMock.mockResolvedValueOnce({
      command: { id: 'command-1', status: 'sent' },
    });
    updateMock.mockReturnValueOnce(
      chainMock([{
        id: 'restore-1',
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'selective',
        selectedPaths: ['C:\\assure\\src\\content\\prefix\\pick.txt'],
        status: 'running',
        targetPath: null,
        startedAt: new Date('2026-04-01T00:00:00Z'),
        completedAt: null,
        restoredSize: null,
        restoredFiles: null,
        targetConfig: null,
        commandId: 'command-1',
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      }])
    );

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        snapshotId: 'snap-db-1',
        restoreType: 'selective',
        selectedPaths: ['C:\\assure\\src\\content\\prefix\\pick.txt'],
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.commandId).toBe('command-1');
  });

  // #7210: the snapshot browse tree shows Windows paths with forward slashes
  // (C:/…, //server/share/…) while backup_snapshot_files.source_path holds the
  // agent's backslash form. The selection must be accepted, and both the
  // restore job and the agent command must carry the stored original — the
  // agent matches selectedPaths against its manifest's original paths.
  it.each([
    ['drive-letter', 'C:/Users/alex/Documents/invoice.pdf', 'C:\\Users\\alex\\Documents\\invoice.pdf'],
    ['UNC', '//fileserver/share/finance/q3.xlsx', '\\\\fileserver\\share\\finance\\q3.xlsx'],
    ['mixed-separator', 'C:\\Users/alex\\Documents/invoice.pdf', 'C:\\Users\\alex\\Documents\\invoice.pdf'],
  ])('accepts a %s selection in browse-tree form and dispatches the stored original path', async (_label, selected, stored) => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
      )
      .mockReturnValueOnce(
        chainMock([
          { id: 'file-1', sourcePath: stored },
          { id: 'file-2', sourcePath: 'C:\\Users\\alex\\Documents\\other.txt' },
        ])
      )
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } }]));
    const insertChain = chainMock([{
      id: 'restore-1', snapshotId: 'snap-db-1', deviceId: 'device-1', restoreType: 'selective',
      selectedPaths: [stored], status: 'pending', targetPath: null, startedAt: null, completedAt: null,
      restoredSize: null, restoredFiles: null, targetConfig: null, commandId: null,
      createdAt: new Date('2026-04-01T00:00:00Z'), updatedAt: new Date('2026-04-01T00:00:00Z'),
    }]);
    insertMock.mockReturnValueOnce(insertChain);
    queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'command-1', status: 'sent' } });

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'selective', selectedPaths: [selected] }),
    });

    expect(res.status).toBe(201);
    expect(insertChain.values).toHaveBeenCalledWith(expect.objectContaining({ selectedPaths: [stored] }));
    expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
      'device-1',
      'backup_restore',
      expect.objectContaining({ selectedPaths: [stored] }),
      expect.anything()
    );
  });

  it('keeps accepting POSIX selections verbatim', async () => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
      )
      .mockReturnValueOnce(chainMock([{ id: 'file-1', sourcePath: '/home/alex/notes.txt' }]))
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } }]));
    insertMock.mockReturnValueOnce(chainMock([{
      id: 'restore-1', snapshotId: 'snap-db-1', deviceId: 'device-1', restoreType: 'selective',
      selectedPaths: ['/home/alex/notes.txt'], status: 'pending', targetPath: null, startedAt: null, completedAt: null,
      restoredSize: null, restoredFiles: null, targetConfig: null, commandId: null,
      createdAt: new Date('2026-04-01T00:00:00Z'), updatedAt: new Date('2026-04-01T00:00:00Z'),
    }]));
    queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'command-1', status: 'sent' } });

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'selective', selectedPaths: ['/home/alex/notes.txt'] }),
    });

    expect(res.status).toBe(201);
    expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
      'device-1',
      'backup_restore',
      expect.objectContaining({ selectedPaths: ['/home/alex/notes.txt'] }),
      expect.anything()
    );
  });

  it('sends a selected directory as its stored-form prefix, which the agent expands (#9628, #11026)', async () => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
      )
      .mockReturnValueOnce(chainMock([
        { id: 'f1', sourcePath: '/data/pick/a.txt' },
        { id: 'f2', sourcePath: '/data/pick/sub/b.txt' },
        { id: 'f3', sourcePath: '/data/pickx/c.txt' },
      ]))
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } }]));
    const insertChain = chainMock([{
      id: 'restore-1', snapshotId: 'snap-db-1', deviceId: 'device-1', restoreType: 'selective',
      selectedPaths: ['/data/pick'], status: 'pending', targetPath: null, startedAt: null,
      completedAt: null, restoredSize: null, restoredFiles: null, targetConfig: null, commandId: null,
      createdAt: new Date('2026-04-01T00:00:00Z'), updatedAt: new Date('2026-04-01T00:00:00Z'),
    }]);
    insertMock.mockReturnValueOnce(insertChain);
    queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'command-1', status: 'sent' } });

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'selective', selectedPaths: ['/data/pick'] }),
    });

    expect(res.status).toBe(201);
    expect(insertChain.values).toHaveBeenCalledWith(expect.objectContaining({ selectedPaths: ['/data/pick'] }));
    expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
      'device-1',
      'backup_restore',
      expect.objectContaining({ selectedPaths: ['/data/pick'] }),
      expect.anything()
    );
  });

  it('restores a 50,000-file folder with one prefix, reading the index in pages (#11026)', async () => {
    const rows = Array.from({ length: 50_000 }, (_, i) => ({ sourcePath: `/big/f${String(i).padStart(5, '0')}.txt` }));
    const pages: Array<ReturnType<typeof chainMock>> = [];
    for (let i = 0; i < rows.length; i += 5000) pages.push(chainMock(rows.slice(i, i + 5000)));
    selectMock.mockReturnValueOnce(
      chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
    );
    for (const page of pages) selectMock.mockReturnValueOnce(page);
    selectMock
      .mockReturnValueOnce(chainMock([]))
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } }]));
    insertMock.mockReturnValueOnce(chainMock([{
      id: 'restore-1', snapshotId: 'snap-db-1', deviceId: 'device-1', restoreType: 'selective',
      selectedPaths: ['/big'], status: 'pending', targetPath: null, startedAt: null,
      completedAt: null, restoredSize: null, restoredFiles: null, targetConfig: null, commandId: null,
      createdAt: new Date('2026-04-01T00:00:00Z'), updatedAt: new Date('2026-04-01T00:00:00Z'),
    }]));
    queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'command-1', status: 'sent' } });

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'selective', selectedPaths: ['/big'] }),
    });

    expect(res.status).toBe(201);
    expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
      'device-1',
      'backup_restore',
      expect.objectContaining({ selectedPaths: ['/big'] }),
      expect.anything()
    );
    // Each page after the first starts after the last path of the one before.
    expect(pages[1]!.limit).toHaveBeenCalledWith(5000);
  });

  it('answers 400 naming the count when a mixed-separator folder expands past the cap (#9628)', async () => {
    const rows = Array.from({ length: 10_002 }, (_, i) => ({ id: `f${i}`, sourcePath: i % 2 ? `/big/f${i}.txt` : `\\big\\f${i}.txt` }));
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
      )
      .mockReturnValueOnce(chainMock(rows));

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'selective', selectedPaths: ['/big'] }),
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('10000-file limit');
    expect(insertMock).not.toHaveBeenCalled();
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  it.each([
    'C:/Users/alex/Documents/../../../Windows/System32/config/SAM',
    'C:/Users/bob',
    'D:/secrets/keys.txt',
  ])('refuses %s — normalization never admits a path outside the indexed snapshot files', async (selected) => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
      )
      .mockReturnValueOnce(chainMock([{ id: 'file-1', sourcePath: 'C:\\Users\\alex\\Documents\\invoice.pdf' }]));

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'selective', selectedPaths: [selected] }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: `Selected path is not available in this snapshot: ${selected}` });
    expect(insertMock).not.toHaveBeenCalled();
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  it('refuses a selection whose normalized form matches more than one indexed file', async () => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
      )
      .mockReturnValueOnce(chainMock([
        { id: 'file-1', sourcePath: '/srv/dir\\x.txt' },
        { id: 'file-2', sourcePath: '/srv\\dir/x.txt' },
      ]));

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'selective', selectedPaths: ['/srv/dir/x.txt'] }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Selected path matches more than one file in this snapshot: /srv/dir/x.txt' });
    expect(insertMock).not.toHaveBeenCalled();
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  it('fails the restore request when no backup destination config can be resolved for the snapshot', async () => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-missing' }])
      )
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]))
      .mockReturnValueOnce(chainMock([]));

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'full' }),
    });

    expect(res.status).toBe(422);
    expect(insertMock).not.toHaveBeenCalled();
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  it('returns a legacy-snapshot message (not a misleading "not found") when configId is null', async () => {
    // Legacy snapshot: configId was never recorded, so there is no destination
    // to resolve. Only two selects run (snapshot + device) — the provider-config
    // lookup is skipped entirely because snapshot.configId is null.
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: null }])
      )
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]));

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'full' }),
    });

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.reason).toBe('legacy_snapshot');
    expect(body.error).toContain('predates backup destination tracking');
    // Must NOT masquerade as a genuine misconfiguration.
    expect(body.error).not.toBe('Backup destination configuration not found for this snapshot');
    expect(insertMock).not.toHaveBeenCalled();
    expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
  });

  it('returns a restore job by id', async () => {
    selectMock.mockReturnValueOnce(
      chainMock([{
        id: RESTORE_ID,
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'full',
        selectedPaths: [],
        status: 'running',
        targetPath: null,
        startedAt: new Date('2026-04-01T00:00:00Z'),
        completedAt: null,
        restoredSize: 1024,
        restoredFiles: 4,
        targetConfig: {
          result: {
            status: 'running',
            commandType: 'backup_restore',
          },
        },
        commandId: 'command-1',
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      }])
    );

    const res = await app.request(`/restore/${RESTORE_ID}`, {
      method: 'GET',
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.id).toBe(RESTORE_ID);
    expect(body.data.commandId).toBe('command-1');
    expect(body.data.resultDetails).toEqual({
      status: 'running',
      commandType: 'backup_restore',
    });
  });

  // #12736: a restore with no target path lands in the helper's staging
  // folder; the response names it rather than leaving `targetPath: null`.
  it('reports the folder the device wrote the files under', async () => {
    const row = (result: Record<string, unknown>) => ({
      id: FOURTH_RESTORE_ID,
      snapshotId: 'snap-1',
      deviceId: 'device-1',
      restoreType: 'full',
      selectedPaths: [],
      status: 'completed',
      targetPath: null,
      startedAt: new Date('2026-04-01T00:00:00Z'),
      completedAt: new Date('2026-04-01T00:05:00Z'),
      restoredSize: 10,
      restoredFiles: 1,
      targetConfig: { result: { commandType: 'backup_restore', status: 'completed', ...result } },
      commandId: 'cmd-4',
      createdAt: new Date('2026-04-01T00:00:00Z'),
      updatedAt: new Date('2026-04-01T00:05:00Z'),
    });
    const staging = '/var/lib/breeze/backup/restore-work/restored/snap-1';

    selectMock.mockReturnValueOnce(chainMock([row({ restoredTo: staging })]));
    const reported = await (await app.request(`/restore/${FOURTH_RESTORE_ID}`, { method: 'GET' })).json();
    expect(reported.data.targetPath).toBeNull();
    expect(reported.data.restoredTo).toBe(staging);

    // An older helper does not report it.
    selectMock.mockReturnValueOnce(chainMock([row({})]));
    const older = await (await app.request(`/restore/${FOURTH_RESTORE_ID}`, { method: 'GET' })).json();
    expect(older.data.restoredTo).toBeNull();

    selectMock.mockReturnValueOnce(chainMock([row({ restoredTo: 7 })]));
    const malformed = await (await app.request(`/restore/${FOURTH_RESTORE_ID}`, { method: 'GET' })).json();
    expect(malformed.data.restoredTo).toBeNull();
  });

  it('does not present warnings on a completed restore as an error summary', async () => {
    const row = (status: string) => ({
      id: THIRD_RESTORE_ID,
      snapshotId: 'snap-1',
      deviceId: 'device-1',
      restoreType: 'full',
      selectedPaths: [],
      status,
      targetPath: null,
      startedAt: new Date('2026-04-01T00:00:00Z'),
      completedAt: new Date('2026-04-01T00:05:00Z'),
      restoredSize: 10,
      restoredFiles: 1,
      targetConfig: {
        result: {
          commandType: 'backup_restore',
          status,
          warnings: ['restored from an unattested snapshot: files were not checked against a snapshot attestation'],
        },
      },
      commandId: 'cmd-3',
      createdAt: new Date('2026-04-01T00:00:00Z'),
      updatedAt: new Date('2026-04-01T00:05:00Z'),
    });

    selectMock.mockReturnValueOnce(chainMock([row('completed')]));
    const completed = await (await app.request(`/restore/${THIRD_RESTORE_ID}`, { method: 'GET' })).json();
    expect(completed.data.errorSummary).toBeNull();
    expect(completed.data.resultDetails.warnings).toHaveLength(1);

    selectMock.mockReturnValueOnce(chainMock([row('partial')]));
    const partial = await (await app.request(`/restore/${THIRD_RESTORE_ID}`, { method: 'GET' })).json();
    expect(partial.data.errorSummary).toBeNull();
  });

  it('uses the first non-advisory warning as the summary of a partial restore', async () => {
    selectMock.mockReturnValueOnce(chainMock([{
      id: FOURTH_RESTORE_ID,
      snapshotId: 'snap-1',
      deviceId: 'device-1',
      restoreType: 'full',
      selectedPaths: [],
      status: 'partial',
      targetPath: null,
      startedAt: new Date('2026-04-01T00:00:00Z'),
      completedAt: new Date('2026-04-01T00:05:00Z'),
      restoredSize: 10,
      restoredFiles: 1,
      targetConfig: {
        result: {
          commandType: 'backup_restore',
          status: 'partial',
          warnings: [
            'restored from an unattested snapshot: files were not checked against a snapshot attestation',
            'vault copy differs from backup; restored from primary storage: snapshots/s1/files/a',
            'C:\\Data\\x.bin: access denied',
          ],
        },
      },
      commandId: 'cmd-4',
      createdAt: new Date('2026-04-01T00:00:00Z'),
      updatedAt: new Date('2026-04-01T00:05:00Z'),
    }]));
    const body = await (await app.request(`/restore/${FOURTH_RESTORE_ID}`, { method: 'GET' })).json();
    expect(body.data.errorSummary).toBe('C:\\Data\\x.bin: access denied');
  });

  it('gives the lost file, not the note about its folder, as the reason of a partial restore', async () => {
    // Texts of the agent: restore_places.go, note and placeTakenWarning.
    const lost =
      'could not restore /srv/data/Same.bin: /srv/Data/Same.bin is already in its place, and the target folder does not tell upper and lower case apart. Breeze kept what it restored first. To get /srv/data/Same.bin too, restore it on its own to another folder, or restore everything to a folder that does';
    selectMock.mockReturnValueOnce(chainMock([{
      id: FOURTH_RESTORE_ID,
      snapshotId: 'snap-1',
      deviceId: 'device-1',
      restoreType: 'full',
      selectedPaths: [],
      status: 'partial',
      targetPath: null,
      startedAt: new Date('2026-04-01T00:00:00Z'),
      completedAt: new Date('2026-04-01T00:05:00Z'),
      restoredSize: 10,
      restoredFiles: 1,
      targetConfig: {
        result: {
          commandType: 'backup_restore',
          status: 'partial',
          warnings: [
            '1 folder(s) have the same place in the target folder as another folder of the backup, so each pair is now one folder. It has the files of both, but the owner, permissions and attributes of only one: /srv/data (with /srv/Data)',
            lost,
          ],
        },
      },
      commandId: 'cmd-4',
      createdAt: new Date('2026-04-01T00:00:00Z'),
      updatedAt: new Date('2026-04-01T00:05:00Z'),
    }]));
    const body = await (await app.request(`/restore/${FOURTH_RESTORE_ID}`, { method: 'GET' })).json();
    expect(body.data.errorSummary).toBe(lost);
  });

  it('surfaces immediate dispatch failure details through the read API', async () => {
    selectMock.mockReturnValueOnce(
      chainMock([{
        id: OTHER_RESTORE_ID,
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'full',
        selectedPaths: [],
        status: 'failed',
        targetPath: null,
        startedAt: null,
        completedAt: new Date('2026-04-01T00:00:00Z'),
        restoredSize: null,
        restoredFiles: null,
        targetConfig: {
          error: 'Device is offline, cannot execute command',
        },
        commandId: null,
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      }])
    );

    const res = await app.request(`/restore/${OTHER_RESTORE_ID}`, {
      method: 'GET',
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.errorSummary).toBe('Device is offline, cannot execute command');
    expect(body.data.resultDetails).toMatchObject({
      status: 'failed',
      error: 'Device is offline, cannot execute command',
    });
  });

  it('returns 404 when a restore job is not found by id', async () => {
    selectMock.mockReturnValueOnce(chainMock([]));

    const res = await app.request(`/restore/${MISSING_RESTORE_ID}`, {
      method: 'GET',
    });

    expect(res.status).toBe(404);
  });

  it('returns 409 and does not create a restore job when the target device is offline', async () => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1' }])
      )
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'offline' }]));

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'full' }),
    });

    expect(res.status).toBe(409);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('marks the restore failed and returns 502 when command dispatch fails after row creation', async () => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
      )
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } }]));
    insertMock.mockReturnValueOnce(
      chainMock([{
        id: 'restore-1',
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'full',
        selectedPaths: [],
        status: 'pending',
        targetPath: null,
        startedAt: null,
        completedAt: null,
        restoredSize: null,
        restoredFiles: null,
        targetConfig: null,
        commandId: null,
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      }])
    );
    queueCommandForExecutionMock.mockResolvedValueOnce({
      error: 'Command bus unavailable',
    });
    updateMock.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
        returning: vi.fn().mockResolvedValue([]),
      }),
    } as any);

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'full' }),
    });

    expect(res.status).toBe(502);
    // With a code: a 502 without one can also come from a proxy, and then says nothing.
    expect(await res.json()).toEqual({ error: 'Command bus unavailable', code: 'dispatch_refused' });
    expect(updateMock).toHaveBeenCalled();
  });

  it('marks the restore failed and returns 409 with the update instruction when the device backup helper is too old', async () => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
      )
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } }]));
    insertMock.mockReturnValueOnce(
      chainMock([{
        id: 'restore-1',
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'full',
        selectedPaths: [],
        status: 'pending',
        targetPath: null,
        startedAt: null,
        completedAt: null,
        restoredSize: null,
        restoredFiles: null,
        targetConfig: null,
        commandId: null,
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      }])
    );
    queueCommandForExecutionMock.mockResolvedValueOnce({
      error: BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE,
    });
    updateMock.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
        returning: vi.fn().mockResolvedValue([]),
      }),
    } as any);

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'full' }),
    });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(BACKUP_HELPER_UPDATE_REQUIRED_MESSAGE);
    expect(updateMock).toHaveBeenCalled();
  });

  it("marks the restore failed and answers 409 TENANT_INACTIVE when the device's organization or partner is not active", async () => {
    selectMock
      .mockReturnValueOnce(
        chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
      )
      .mockReturnValueOnce(chainMock([{ id: 'device-1', status: 'online' }]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } }]));
    insertMock.mockReturnValueOnce(
      chainMock([{
        id: 'restore-1',
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'full',
        selectedPaths: [],
        status: 'pending',
        targetPath: null,
        startedAt: null,
        completedAt: null,
        restoredSize: null,
        restoredFiles: null,
        targetConfig: null,
        commandId: null,
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      }])
    );
    queueCommandForExecutionMock.mockResolvedValueOnce({
      error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE,
      refusal: 'tenant_inactive',
    });
    updateMock.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
        returning: vi.fn().mockResolvedValue([]),
      }),
    } as any);

    const res = await app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'full' }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TENANT_INACTIVE' });
    expect(updateMock).toHaveBeenCalled();
    expect(vi.mocked(recordBackupDispatchFailure)).toHaveBeenCalledWith('manual_restore', 'enqueue_failed');
    expect(vi.mocked(writeRouteAudit)).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: 'backup.restore.create',
      result: 'failure',
      details: expect.objectContaining({ error: TENANT_INACTIVE_COMMAND_REFUSAL_MESSAGE }),
    }));
  });

  describe('restore integrity', () => {
    const snapshotRows = () => {
      selectMock
        .mockReturnValueOnce(
          chainMock([{ id: 'snap-db-1', orgId: 'org-1', deviceId: 'device-1', snapshotId: 'provider-snap-1', configId: 'cfg-1' }])
        )
        .mockReturnValueOnce(chainMock([{ id: 'device-2', status: 'online' }]))
        .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'breeze-backups', region: 'us-east-1' } }]));
    };
    const jobRow = { id: 'restore-1', snapshotId: 'snap-db-1', deviceId: 'device-2', restoreType: 'full', selectedPaths: [], status: 'pending', targetPath: null, commandId: null, createdAt: new Date(), updatedAt: new Date() };
    const post = (body: Record<string, unknown>) => app.request('/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'full', deviceId: 'device-2', ...body }),
    });

    it('checks the exact restore (snapshot, resolved target device, command type) with the step-up the request carries', async () => {
      snapshotRows();
      insertMock.mockReturnValueOnce(chainMock([jobRow]));
      queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'command-1', status: 'pending' } });
      await post({ stepUpGrant: '66666666-6666-4666-8666-666666666666' });
      expect(integrityGate.check).toHaveBeenCalledWith(expect.anything(), {
        orgId: 'org-1',
        snapshotDbId: 'snap-db-1',
        targetDeviceId: 'device-2',
        commandType: 'backup_restore',
        stepUpGrant: '66666666-6666-4666-8666-666666666666',
        confirmUnattestedRestore: undefined,
        executingDeviceId: 'device-2',
      });
    });

    it('answers a step-up request without creating a restore job or a command', async () => {
      snapshotRows();
      integrityGate.check.mockResolvedValueOnce({
        ok: false, status: 403, body: { error: 'confirm', code: 'STEP_UP_REQUIRED', stepUp: { operation: 'backup_unattested_restore' } },
      });
      const res = await post({});
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'STEP_UP_REQUIRED', stepUp: { operation: 'backup_unattested_restore' } });
      expect(insertMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
      expect(integrityGate.record).not.toHaveBeenCalled();
    });

    it('answers an integrity refusal as a conflict without creating anything', async () => {
      snapshotRows();
      integrityGate.check.mockResolvedValueOnce({ ok: false, status: 409, body: { error: 'still checking', code: 'attestation_pending' } });
      const res = await post({});
      expect(res.status).toBe(409);
      expect(insertMock).not.toHaveBeenCalled();
      expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
    });

    it('a confirmed restore records the authorization bound to the command id it then queues', async () => {
      snapshotRows();
      integrityGate.check.mockResolvedValueOnce({ ok: true, authorizationReason: 'unattested_legacy', confirmationMethod: 'mfa' });
      insertMock.mockReturnValueOnce(chainMock([jobRow]));
      queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'reserved', status: 'pending' } });
      const res = await post({ stepUpGrant: '66666666-6666-4666-8666-666666666666' });
      expect(res.status).toBe(201);
      expect(integrityGate.record).toHaveBeenCalledTimes(1);
      const [, request, reason, binding, options] = integrityGate.record.mock.calls[0]!;
      expect(options).toEqual({ confirmationMethod: 'mfa' });
      expect(request).toMatchObject({ snapshotDbId: 'snap-db-1', targetDeviceId: 'device-2', commandType: 'backup_restore' });
      expect(reason).toBe('unattested_legacy');
      expect(binding.commandId).toMatch(/^[0-9a-f-]{36}$/);
      expect(queueCommandForExecutionMock).toHaveBeenCalledWith(
        'device-2', 'backup_restore', expect.any(Object), { userId: 'user-1', commandId: binding.commandId },
      );
      // Recorded before the command exists, so delivery can find it.
      expect(integrityGate.record.mock.invocationCallOrder[0]).toBeLessThan(queueCommandForExecutionMock.mock.invocationCallOrder[0]!);
    });

    it('answers a helper that does not check attestations as a conflict with the update instruction', async () => {
      snapshotRows();
      insertMock.mockReturnValueOnce(chainMock([jobRow]));
      queueCommandForExecutionMock.mockResolvedValueOnce({ error: RESTORE_HELPER_UPDATE_REQUIRED_MESSAGE });
      updateMock.mockReturnValue({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]), returning: vi.fn().mockResolvedValue([]) }),
      } as any);
      const res = await post({});
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe(RESTORE_HELPER_UPDATE_REQUIRED_MESSAGE);
    });

    describe('confirming a restore through the real integrity gate', () => {
      const GRANT = '66666666-6666-4666-8666-666666666666';
      const RESOURCE = { snapshotId: 'snap-db-1', targetDeviceId: 'device-2', commandType: 'backup_restore' };
      let realApp: Hono;

      afterEach(() => {
        // Module-level state shared with every other test in this file.
        gateDeps.enable2fa.value = true;
      });

      beforeEach(async () => {
        const actual = await vi.importActual<typeof import('./restoreIntegrityGate')>('./restoreIntegrityGate');
        integrityGate.check.mockImplementation(actual.checkRestoreIntegrityRequest as any);
        integrityGate.record.mockImplementation(actual.recordRequestAuthorization as any);
        gateDeps.enable2fa.value = true;
        gateDeps.resolveRestoreIntegrity.mockResolvedValue({ mode: 'unattested', snapshotId: 'provider-snap-1', reason: 'unattested_legacy' });
        gateDeps.restoreTargetRefusal.mockResolvedValue(null);
        gateDeps.getUserEpochs.mockResolvedValue({ authEpoch: 1, mfaEpoch: 2 });
        gateDeps.recordRestoreAuthorization.mockResolvedValue('authorization-1');
        // An interactive session: only a user with a session id can confirm.
        realApp = new Hono();
        realApp.use('*', async (c, next) => {
          c.set('auth', {
            principal: { kind: 'user_session' },
            user: { id: 'user-1', email: 'test@example.com', name: 'Test User', isPlatformAdmin: false },
            scope: 'organization',
            orgId: 'org-1',
            partnerId: null,
            accessibleOrgIds: ['org-1'],
            canAccessOrg: (candidateOrgId: string) => candidateOrgId === 'org-1',
            orgCondition: () => undefined,
            token: { sub: 'user-1', scope: 'organization', sid: 'sid-1' } as any,
          });
          await next();
        });
        realApp.route('/', restoreRoutes);
      });

      const postReal = (body: Record<string, unknown>) => realApp.request('/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ snapshotId: 'snap-db-1', restoreType: 'full', deviceId: 'device-2', ...body }),
      });

      it('a user without a second factor is asked to enroll one; nothing is queued and no authorization is recorded', async () => {
        gateDeps.userIsMfaProtected.mockResolvedValue(false);
        // A grant is bound to the MFA epoch: one held by a user without a factor is never valid.
        gateDeps.consumeStepUpGrant.mockResolvedValueOnce(false);
        snapshotRows();
        const res = await postReal({ stepUpGrant: GRANT, confirmUnattestedRestore: true });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({
          error: 'Enroll a second factor to confirm this restore.',
          code: 'MFA_ENROLLMENT_REQUIRED',
          stepUp: { operation: 'backup_unattested_restore', method: 'enroll', reason: 'unattested_legacy', resource: RESOURCE },
        });
        expect(gateDeps.recordRestoreAuthorization).not.toHaveBeenCalled();
        expect(insertMock).not.toHaveBeenCalled();
        expect(queueCommandForExecutionMock).not.toHaveBeenCalled();
      });

      it('a user with a second factor gets the two-factor step-up, then restores with the grant', async () => {
        gateDeps.userIsMfaProtected.mockResolvedValue(true);
        snapshotRows();
        const asked = await postReal({});
        expect(asked.status).toBe(403);
        expect(await asked.json()).toMatchObject({
          code: 'STEP_UP_REQUIRED',
          stepUp: { operation: 'backup_unattested_restore', method: 'mfa', reason: 'unattested_legacy', resource: RESOURCE },
        });
        expect(insertMock).not.toHaveBeenCalled();

        snapshotRows();
        gateDeps.consumeStepUpGrant.mockResolvedValueOnce(true);
        insertMock.mockReturnValueOnce(chainMock([jobRow]));
        queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'reserved', status: 'pending' } });
        const res = await postReal({ stepUpGrant: GRANT });
        expect(res.status).toBe(201);
        expect(gateDeps.consumeStepUpGrant).toHaveBeenCalledWith(GRANT, expect.objectContaining({
          operation: 'backup_unattested_restore', userId: 'user-1', sid: 'sid-1',
        }));
        expect(gateDeps.recordRestoreAuthorization).toHaveBeenCalledWith(expect.objectContaining({
          reason: 'unattested_legacy', confirmationMethod: 'mfa',
        }));
        expect(queueCommandForExecutionMock).toHaveBeenCalledTimes(1);
      });

      it('with two-factor authentication disabled on the deployment, the explicit confirmation restores', async () => {
        gateDeps.enable2fa.value = false;
        snapshotRows();
        const asked = await postReal({});
        expect(asked.status).toBe(403);
        expect(await asked.json()).toMatchObject({ code: 'STEP_UP_REQUIRED', stepUp: { method: 'confirm', resource: RESOURCE } });

        snapshotRows();
        insertMock.mockReturnValueOnce(chainMock([jobRow]));
        queueCommandForExecutionMock.mockResolvedValueOnce({ command: { id: 'reserved', status: 'pending' } });
        const res = await postReal({ confirmUnattestedRestore: true });
        expect(res.status).toBe(201);
        expect(gateDeps.userIsMfaProtected).not.toHaveBeenCalled();
        expect(gateDeps.consumeStepUpGrant).not.toHaveBeenCalled();
        expect(gateDeps.recordRestoreAuthorization).toHaveBeenCalledWith(expect.objectContaining({ confirmationMethod: 'confirm' }));
      });
    });
  });

  it('cancels a running restore job and queues backup_stop', async () => {
    selectMock.mockReturnValueOnce(
      chainMock([{
        id: THIRD_RESTORE_ID,
        orgId: 'org-1',
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'full',
        selectedPaths: [],
        status: 'running',
        targetPath: null,
        startedAt: new Date('2026-04-01T00:00:00Z'),
        completedAt: null,
        restoredSize: null,
        restoredFiles: null,
        targetConfig: null,
        commandId: 'command-3',
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      }])
    );
    updateMock.mockReturnValueOnce(
      chainMock([{
        id: THIRD_RESTORE_ID,
        orgId: 'org-1',
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'full',
        selectedPaths: [],
        status: 'cancelled',
        targetPath: null,
        startedAt: new Date('2026-04-01T00:00:00Z'),
        completedAt: new Date('2026-04-01T01:00:00Z'),
        restoredSize: null,
        restoredFiles: null,
        targetConfig: {
          error: 'Cancelled by user',
          result: { status: 'cancelled', error: 'Cancelled by user' },
        },
        commandId: 'command-3',
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T01:00:00Z'),
      }])
    );
    queueBackupStopCommandMock.mockResolvedValueOnce({ command: { id: 'stop-1', status: 'sent' } });

    const res = await app.request(`/restore/${THIRD_RESTORE_ID}/cancel`, { method: 'POST' });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('cancelled');
    expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-1', { userId: 'user-1', jobId: 'command-3' });
  });

  it('removes a pending restore dispatch before cancelling', async () => {
    selectMock.mockReturnValueOnce(
      chainMock([{
        id: FOURTH_RESTORE_ID,
        orgId: 'org-1',
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'full',
        selectedPaths: [],
        status: 'pending',
        targetPath: null,
        startedAt: null,
        completedAt: null,
        restoredSize: null,
        restoredFiles: null,
        targetConfig: null,
        commandId: 'command-4',
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      }])
    );
    updateMock.mockReturnValueOnce(
      chainMock([{
        id: FOURTH_RESTORE_ID,
        orgId: 'org-1',
        snapshotId: 'snap-db-1',
        deviceId: 'device-1',
        restoreType: 'full',
        selectedPaths: [],
        status: 'cancelled',
        targetPath: null,
        startedAt: null,
        completedAt: new Date('2026-04-01T01:00:00Z'),
        restoredSize: null,
        restoredFiles: null,
        targetConfig: {
          error: 'Cancelled by user',
          result: { status: 'cancelled', error: 'Cancelled by user' },
        },
        commandId: 'command-4',
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T01:00:00Z'),
      }])
    );
    deleteMock.mockReturnValueOnce(chainMock([{ id: 'command-4' }]));

    const res = await app.request(`/restore/${FOURTH_RESTORE_ID}/cancel`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
  });

  describe('rebuild-engine jobs (#7512)', () => {
    const rebuildJob = (status: string) => ({
      id: REBUILD_ID,
      orgId: 'org-1',
      snapshotId: 'snap-db-1',
      deviceId: 'device-1',
      restoreType: 'full',
      selectedPaths: [],
      status,
      targetPath: null,
      startedAt: null,
      completedAt: null,
      restoredSize: null,
      restoredFiles: null,
      targetConfig: { engine: 'rebuild', recoveryId: 'recovery-1' },
      commandId: 'command-r1',
      createdAt: new Date('2026-04-01T00:00:00Z'),
      updatedAt: new Date('2026-04-01T00:00:00Z'),
    });

    it('closes the bare-metal recovery when a queued rebuild is cancelled', async () => {
      selectMock.mockReturnValueOnce(chainMock([rebuildJob('pending')]));
      updateMock.mockReturnValueOnce(chainMock([{ ...rebuildJob('cancelled') }]));
      deleteMock.mockReturnValueOnce(chainMock([{ id: 'command-r1' }]));
      cancelBareMetalRecoveryMock.mockResolvedValue({});

      const res = await app.request(`/restore/${REBUILD_ID}/cancel`, { method: 'POST' });

      expect(res.status).toBe(200);
      expect(cancelBareMetalRecoveryMock).toHaveBeenCalledWith(
        expect.objectContaining({ recoveryId: 'recovery-1', orgId: 'org-1' }),
      );
      expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
    });

    it('warns when the bare-metal recovery could not be closed', async () => {
      selectMock.mockReturnValueOnce(chainMock([rebuildJob('pending')]));
      updateMock.mockReturnValueOnce(chainMock([{ ...rebuildJob('cancelled') }]));
      deleteMock.mockReturnValueOnce(chainMock([{ id: 'command-r1' }]));
      cancelBareMetalRecoveryMock.mockRejectedValue(new Error('db down'));

      const res = await app.request(`/restore/${REBUILD_ID}/cancel`, { method: 'POST' });

      expect(res.status).toBe(200);
      expect((await res.json()).warning).toMatch(/recovery could not be closed/);
    });

    it('cancels a pending rebuild that has no command', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ ...rebuildJob('pending'), commandId: null }]));
      updateMock.mockReturnValueOnce(chainMock([{ ...rebuildJob('cancelled') }]));
      cancelBareMetalRecoveryMock.mockResolvedValue({});

      const res = await app.request(`/restore/${REBUILD_ID}/cancel`, { method: 'POST' });

      expect(res.status).toBe(200);
      expect(cancelBareMetalRecoveryMock).toHaveBeenCalled();
    });

    it('refuses to cancel a rebuild that is already running', async () => {
      selectMock.mockReturnValueOnce(chainMock([rebuildJob('running')]));

      const res = await app.request(`/restore/${REBUILD_ID}/cancel`, { method: 'POST' });

      expect(res.status).toBe(409);
      expect(updateMock).not.toHaveBeenCalled();
      expect(cancelBareMetalRecoveryMock).not.toHaveBeenCalled();
    });

    it('refuses when the rebuild command was already delivered', async () => {
      selectMock.mockReturnValueOnce(chainMock([rebuildJob('pending')]));
      deleteMock.mockReturnValueOnce(chainMock([]));

      const res = await app.request(`/restore/${REBUILD_ID}/cancel`, { method: 'POST' });

      expect(res.status).toBe(409);
      expect(updateMock).not.toHaveBeenCalled();
      expect(cancelBareMetalRecoveryMock).not.toHaveBeenCalled();
    });
  });
});

function makeRestoreJob(overrides: Record<string, unknown> = {}) {
  return {
    id: 'restore-1',
    snapshotId: 'snap-db-1',
    deviceId: 'device-1',
    restoreType: 'full',
    selectedPaths: [],
    status: 'running',
    targetPath: null,
    startedAt: null,
    completedAt: null,
    restoredSize: null,
    restoredFiles: null,
    targetConfig: null,
    commandId: null,
    createdAt: new Date('2026-04-01T00:00:00Z'),
    updatedAt: new Date('2026-04-01T00:00:00Z'),
    ...overrides,
  };
}
