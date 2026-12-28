import { drExecutions, drPlanGroups } from '../db/schema';
import { drPlanDefinitionDigest } from './drPlanDefinition';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DR_STEP_TYPES, type DrStepType } from '@breeze/shared/constants';

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
  },

  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

const authorizationMocks = vi.hoisted(() => ({
  capture: vi.fn(),
  authorize: vi.fn(),
}));

vi.mock('./recoveryAuthorizationSubject', () => ({
  captureRecoveryAuthorizationSubject: authorizationMocks.capture,
  authorizeQueuedRecoveryWork: authorizationMocks.authorize,
  RecoveryAuthorizationDeniedError: class RecoveryAuthorizationDeniedError extends Error {
    readonly retriable = false;
    constructor(readonly code: string) { super(code); }
  },
  RecoveryAuthorizationTransientError: class RecoveryAuthorizationTransientError extends Error {
    readonly retriable = true;
    constructor(readonly code: string) { super(code); }
  },
}));

vi.mock('./commandQueue', () => ({
  CommandTypes: {
    VM_RESTORE_FROM_BACKUP: 'vm_restore_from_backup',
    VM_INSTANT_BOOT: 'vm_instant_boot',
    HYPERV_RESTORE: 'hyperv_restore',
    MSSQL_RESTORE: 'mssql_restore',
    BMR_RECOVER: 'bmr_recover',
  },
  queueCommandForExecution: vi.fn(),
  queueCommandForExecutionWithSystemPrecheck: vi.fn(),
}));

vi.mock('../jobs/drExecutionWorker', () => ({
  enqueueDrExecutionReconcile: vi.fn(),
}));

// ── W05b Task 8 collaborators ───────────────────────────────────────────────
const bmrMocks = vi.hoisted(() => ({
  createBareMetalRecovery: vi.fn(),
  mintRecoveryTokenForRecovery: vi.fn(),
  cancelBareMetalRecovery: vi.fn(),
  queueBareMetalRebuild: vi.fn(),
  queueBareMetalRebuildWithSystemPrecheck: vi.fn(),
  resolveLatestRestorableSnapshotId: vi.fn(),
  resolveLatestRestorableSnapshot: vi.fn(),
  createAuditLogAsync: vi.fn(async () => undefined),
}));

const actorGate = vi.hoisted(() => ({ refusal: vi.fn(async (): Promise<unknown> => null) }));
vi.mock('./backupRestoreActorGate', () => ({
  restoreIntegrityRefusalForActor: (...args: unknown[]) => actorGate.refusal(...(args as [])),
}));

vi.mock('./bareMetalRecoveryService', () => ({
  RecoveryIntegrityRefusedError: class RecoveryIntegrityRefusedError extends Error {
    constructor(public status: number, public body: Record<string, unknown>) {
      super(String(body.error));
      this.name = 'RecoveryIntegrityRefusedError';
    }
  },
  BareMetalRecoveryError: class BareMetalRecoveryError extends Error {
    constructor(public code: string, public status: number, public details?: Record<string, unknown>) {
      super(code);
      this.name = 'BareMetalRecoveryError';
    }
  },
  createBareMetalRecovery: bmrMocks.createBareMetalRecovery,
  mintRecoveryTokenForRecovery: bmrMocks.mintRecoveryTokenForRecovery,
  cancelBareMetalRecovery: bmrMocks.cancelBareMetalRecovery,
}));
vi.mock('./bareMetalRebuildCommand', () => ({
  queueBareMetalRebuild: bmrMocks.queueBareMetalRebuild,
  queueBareMetalRebuildWithSystemPrecheck: bmrMocks.queueBareMetalRebuildWithSystemPrecheck,
}));
const cancelWaitingDrRecoveries = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./drRunStop', () => ({ cancelWaitingDrRecoveries }));
vi.mock('./drBareMetalRebuildStep', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./drBareMetalRebuildStep')>()),
  resolveLatestRestorableSnapshotId: bmrMocks.resolveLatestRestorableSnapshotId,
  resolveLatestRestorableSnapshot: bmrMocks.resolveLatestRestorableSnapshot,
}));
vi.mock('./auditService', () => ({
  createAuditLogAsync: bmrMocks.createAuditLogAsync,
}));

import { db } from '../db';
import { queueCommandForExecution, queueCommandForExecutionWithSystemPrecheck } from './commandQueue';
import { enqueueDrExecutionReconcile } from '../jobs/drExecutionWorker';
import { BareMetalRecoveryError, RecoveryIntegrityRefusedError } from './bareMetalRecoveryService';
import {
  classifyDrExecutionAuthorizationError,
  computeGroupResults,
  createDrExecutionAndEnqueue,
  dispatchDrPendingWork,
  dispatchGroup,
  DrPlanDefinitionError,
  DrRecoveryAuthorizationDeniedError,
  reconcileDrExecution,
  resolveDrGroupAuthorizationRefs,
  type DrExecutionResults,
} from './drExecutionService';
import {
  RecoveryAuthorizationDeniedError,
  RecoveryAuthorizationTransientError,
} from './recoveryAuthorizationSubject';
import { ResilienceAuthorizationError } from './resilienceSiteAuthorization';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const PLAN_ID = '22222222-2222-2222-2222-222222222222';
const GROUP_ID = '33333333-3333-3333-3333-333333333333';
const EXECUTION_ID = '44444444-4444-4444-4444-444444444444';
const DEVICE_ID = '55555555-5555-5555-5555-555555555555';

function createQueryChain(rows: any[] = []) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => chain);
  chain.for = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.then = (resolve: (value: any[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function createInsertChain(rows: any[] = []) {
  const chain: any = {};
  chain.values = vi.fn(() => chain);
  chain.returning = vi.fn(() => Promise.resolve(rows));
  return chain;
}

function createUpdateChain(rows: any[] = []) {
  const chain: any = {};
  chain.set = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.returning = vi.fn(() => Promise.resolve(rows));
  return chain;
}

function groupRow() {
  return {
    id: GROUP_ID,
    planId: PLAN_ID,
    orgId: ORG_ID,
    name: 'Tier 1',
    sequence: 1,
    dependsOnGroupId: null,
    devices: [DEVICE_ID],
    restoreConfig: {
      commandType: 'vm_restore_from_backup',
      payload: { snapshotId: 'snap-1' },
    },
    estimatedDurationMinutes: 30,
  };
}

// Two DR step types belong to hidden features (vm_restore_from_backup → backup_vm_restore_new,
// vm_instant_boot → backup_instant_boot). Every case previews them unless it says otherwise.
beforeEach(() => {
  vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'backup_vm_restore_new,backup_instant_boot');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('drExecutionService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    vi.mocked(db.update).mockReset();
    vi.mocked(db.execute).mockReset();
    vi.mocked(db.transaction).mockReset();
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(db));
    vi.mocked(db.execute).mockResolvedValue({ rows: [] } as any);
    authorizationMocks.capture.mockResolvedValue({
      authorizationPrincipalKind: 'user_session',
      authorizationPrincipalId: 'user-1',
      authorizationGrantRevision: 'grant-1',
      authorizationState: 'pending',
      authorizationDenialCode: null,
      authorizationCheckedAt: null,
    });
    authorizationMocks.authorize.mockResolvedValue({ subject: {}, resources: { resources: [] } });
  });

  it('resolves every target and explicit source before authorization', async () => {
    const refs = await resolveDrGroupAuthorizationRefs({
      ...groupRow(),
      devices: [DEVICE_ID, '66666666-6666-6666-6666-666666666666'],
      restoreConfig: {
        commandType: 'bmr_recover',
        payload: {
          sourceSnapshotId: '77777777-7777-7777-7777-777777777777',
          recoveryTokenId: '88888888-8888-8888-8888-888888888888',
        },
      },
    }, ORG_ID, 'rehearsal', { resolveProviderSnapshotId: vi.fn() });

    expect(refs).toEqual([
      { kind: 'device', id: DEVICE_ID, role: 'target' },
      { kind: 'device', id: '66666666-6666-6666-6666-666666666666', role: 'target' },
      { kind: 'snapshot', id: '77777777-7777-7777-7777-777777777777', role: 'source' },
      { kind: 'recovery_token', id: '88888888-8888-8888-8888-888888888888', role: 'source' },
    ]);
  });

  // ── W05b Task 7: BARE_METAL_REBUILD source + rebuild-host refs ──────────
  const DEVICE_2 = '66666666-6666-6666-6666-666666666666';
  const HOST_ID = '99999999-9999-9999-9999-999999999999';
  const SNAP_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const SNAP_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

  it('BARE_METAL_REBUILD: one snapshot source per device from its latest restorable snapshot, plus the host as a target', async () => {
    const resolveLatestRestorableSnapshotId = vi.fn(async (_orgId: string, deviceId: string) =>
      deviceId === DEVICE_ID ? SNAP_1 : SNAP_2);
    const refs = await resolveDrGroupAuthorizationRefs({
      ...groupRow(),
      devices: [DEVICE_ID, DEVICE_2],
      restoreConfig: {
        commandType: 'BARE_METAL_REBUILD',
        snapshotSelection: 'latest_restorable',
        rebuildHostDeviceId: HOST_ID,
        waitTimeoutMinutes: 60,
      },
    }, ORG_ID, 'rehearsal', { resolveProviderSnapshotId: vi.fn(), resolveLatestRestorableSnapshotId });

    expect(refs).toEqual([
      { kind: 'device', id: DEVICE_ID, role: 'target' },
      { kind: 'device', id: DEVICE_2, role: 'target' },
      { kind: 'device', id: HOST_ID, role: 'target' },
      { kind: 'snapshot', id: SNAP_1, role: 'source' },
      { kind: 'snapshot', id: SNAP_2, role: 'source' },
    ]);
    expect(resolveLatestRestorableSnapshotId).toHaveBeenCalledWith(ORG_ID, DEVICE_ID);
    expect(resolveLatestRestorableSnapshotId).toHaveBeenCalledWith(ORG_ID, DEVICE_2);
  });

  // Only a rehearsal uses the host: a failover must start whatever became of it.
  it.each(['failover', 'failback'] as const)('BARE_METAL_REBUILD: a %s does not name the rebuild host', async (executionType) => {
    const refs = await resolveDrGroupAuthorizationRefs({
      ...groupRow(),
      restoreConfig: { commandType: 'BARE_METAL_REBUILD', rebuildHostDeviceId: HOST_ID },
    }, ORG_ID, executionType, {
      resolveProviderSnapshotId: vi.fn(), resolveLatestRestorableSnapshotId: vi.fn().mockResolvedValue(SNAP_1),
    });
    expect(refs).toEqual([
      { kind: 'device', id: DEVICE_ID, role: 'target' },
      { kind: 'snapshot', id: SNAP_1, role: 'source' },
    ]);
  });

  it('BARE_METAL_REBUILD: a device with no restorable snapshot denies the group (no_restorable_snapshot)', async () => {
    const resolveLatestRestorableSnapshotId = vi.fn(async (_o: string, d: string) => (d === DEVICE_ID ? SNAP_1 : null));
    const err = await resolveDrGroupAuthorizationRefs({
      ...groupRow(),
      devices: [DEVICE_ID, DEVICE_2],
      restoreConfig: { commandType: 'BARE_METAL_REBUILD' },
    }, ORG_ID, 'rehearsal', {
      resolveProviderSnapshotId: vi.fn(),
      resolveLatestRestorableSnapshotId,
    }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(DrRecoveryAuthorizationDeniedError);
    expect((err as DrRecoveryAuthorizationDeniedError).code).toBe('no_restorable_snapshot');
    expect(resolveLatestRestorableSnapshotId).toHaveBeenCalledWith(ORG_ID, DEVICE_2);
  });

  it('BARE_METAL_REBUILD: an invalid step config is denied before any snapshot lookup', async () => {
    const resolveLatestRestorableSnapshotId = vi.fn();
    await expect(resolveDrGroupAuthorizationRefs({
      ...groupRow(),
      restoreConfig: { commandType: 'BARE_METAL_REBUILD', waitTimeoutMinutes: 2 },
    }, ORG_ID, 'rehearsal', { resolveProviderSnapshotId: vi.fn(), resolveLatestRestorableSnapshotId }))
      .rejects.toThrow('invalid_step_config');
    expect(resolveLatestRestorableSnapshotId).not.toHaveBeenCalled();
  });

  it('other step types still deny a group with no source', async () => {
    await expect(resolveDrGroupAuthorizationRefs({
      ...groupRow(),
      restoreConfig: { commandType: 'vm_restore_from_backup', payload: {} },
    }, ORG_ID, 'rehearsal', {
      resolveProviderSnapshotId: vi.fn(),
      resolveLatestRestorableSnapshotId: vi.fn().mockResolvedValue(SNAP_1),
    })).rejects.toThrow('no_recovery_source');
  });

  // #6382: a malformed source reference is a broken plan configuration, not a
  // missing resource — it must carry its own code so the console can say so,
  // and so the classifier reports it as a 400 rather than a 404.
  it('denies a malformed explicit source reference with invalid_recovery_source_reference', async () => {
    await expect(resolveDrGroupAuthorizationRefs({
      ...groupRow(),
      restoreConfig: { commandType: 'vm_restore_from_backup', sourceSnapshotId: 'not-a-uuid' },
    }, ORG_ID, 'rehearsal', {
      resolveProviderSnapshotId: vi.fn(),
    })).rejects.toThrow('invalid_recovery_source_reference');
  });

  it('denies a blank payload snapshot id with invalid_recovery_source_reference', async () => {
    const resolveProviderSnapshotId = vi.fn();
    await expect(resolveDrGroupAuthorizationRefs({
      ...groupRow(),
      restoreConfig: { commandType: 'vm_restore_from_backup', payload: { snapshotId: '  ' } },
    }, ORG_ID, 'rehearsal', { resolveProviderSnapshotId }))
      .rejects.toThrow('invalid_recovery_source_reference');
    expect(resolveProviderSnapshotId).not.toHaveBeenCalled();
  });

  it('fails closed when a provider snapshot id is ambiguous', async () => {
    await expect(resolveDrGroupAuthorizationRefs(groupRow(), ORG_ID, 'rehearsal', {
      resolveProviderSnapshotId: vi.fn().mockRejectedValue(new Error('ambiguous_snapshot_reference')),
    })).rejects.toThrow('ambiguous_snapshot_reference');
  });

  it('fails the entire group when any target device id is malformed', async () => {
    await expect(resolveDrGroupAuthorizationRefs({
      ...groupRow(),
      devices: [DEVICE_ID, 'malformed-device'],
    }, ORG_ID, 'rehearsal', {
      resolveProviderSnapshotId: vi.fn().mockResolvedValue('77777777-7777-7777-7777-777777777777'),
    })).rejects.toThrow('group_has_no_valid_devices');
  });

  it('normalizes duplicate target ids to one authorization and command identity', async () => {
    const refs = await resolveDrGroupAuthorizationRefs({
      ...groupRow(),
      devices: [DEVICE_ID, DEVICE_ID],
    }, ORG_ID, 'rehearsal', {
      resolveProviderSnapshotId: vi.fn().mockResolvedValue('77777777-7777-7777-7777-777777777777'),
    });

    expect(refs.filter((ref) => ref.kind === 'device')).toEqual([
      { kind: 'device', id: DEVICE_ID, role: 'target' },
    ]);
  });

  const PLAN_REVISION = new Date('2026-08-01T00:00:00.000Z');
  const planHeader = (overrides: Record<string, unknown> = {}) => ({
    id: PLAN_ID, orgId: ORG_ID, updatedAt: PLAN_REVISION, status: 'active', ...overrides,
  });
  const liveDefinition = (groups = [groupRow()], overrides: Record<string, unknown> = {}) => ({
    planId: PLAN_ID, orgId: ORG_ID, updatedAt: PLAN_REVISION.toISOString(), status: 'active', groups, ...overrides,
  });
  const snapshotRef = () => createQueryChain([{ id: '77777777-7777-7777-7777-777777777777', snapshotId: 'snap-1' }]);

  it.each(['vm_restore_from_backup', 'vm_instant_boot', 'bmr_recover'])(
    'rejects a checkpoint for %s only after authorizing the resolved snapshot', async (commandType) => {
      const group = { ...groupRow(), restoreConfig: { commandType, payload: { snapshotId: 'snap-1' } } };
      vi.mocked(db.select)
        .mockImplementationOnce(() => createQueryChain([planHeader()]) as any)
        .mockImplementationOnce(() => createQueryChain([group]) as any)
        .mockImplementationOnce(() => createQueryChain([]) as any)
        .mockImplementationOnce(() => createQueryChain([{
          id: '77777777-7777-7777-7777-777777777777', snapshotId: 'snap-1', coverageKind: 'seed_checkpoint',
        }]) as any);
      await expect(createDrExecutionAndEnqueue({
        planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', auth: {} as any,
      })).rejects.toThrow('checkpoint_selective_only');
      expect(authorizationMocks.authorize).toHaveBeenCalledTimes(1);
      expect(db.insert).not.toHaveBeenCalled();
    },
  );

  it('creates a DR execution with initial manifest and enqueues reconciliation', async () => {
    const insertChain = createInsertChain([{
      id: EXECUTION_ID,
      planId: PLAN_ID,
      orgId: ORG_ID,
      executionType: 'failover',
      status: 'pending',
    }]);
    const planQuery = createQueryChain([planHeader()]);
    const groupsQuery = createQueryChain([groupRow()]);
    vi.mocked(db.select)
      .mockImplementationOnce(() => planQuery as any)
      .mockImplementationOnce(() => groupsQuery as any)
      .mockImplementationOnce(() => createQueryChain([]) as any) // no pending or running execution
      .mockImplementationOnce(() => snapshotRef() as any);
    vi.mocked(db.insert).mockImplementationOnce(() => insertChain as any);

    const validateDefinition = vi.fn();
    const execution = await createDrExecutionAndEnqueue({
      planId: PLAN_ID,
      orgId: ORG_ID,
      executionType: 'failover',
      initiatedBy: 'user-1',
      auth: { principal: { kind: 'user_session' } } as any,
      validateDefinition,
    });

    expect(execution?.id).toBe(EXECUTION_ID);
    // The plan row is read FOR UPDATE: plan writers take the same lock.
    expect(planQuery.for).toHaveBeenCalledWith('update');
    // Groups sharing a sequence still have one order: sequence, then id.
    expect(groupsQuery.orderBy.mock.calls[0]).toHaveLength(2);
    expect(validateDefinition).toHaveBeenCalledWith([groupRow()]);
    expect(insertChain.values.mock.calls[0]![0].results.definition).toEqual({
      version: 1, planId: PLAN_ID, orgId: ORG_ID, groups: [groupRow()],
    });
    expect(authorizationMocks.capture).toHaveBeenCalled();
    expect(insertChain.values).toHaveBeenCalledWith(expect.objectContaining({
      authorizationPrincipalKind: 'user_session',
      authorizationPrincipalId: 'user-1',
      authorizationGrantRevision: 'grant-1',
      authorizationState: 'pending',
    }));
    expect(enqueueDrExecutionReconcile).toHaveBeenCalledWith(EXECUTION_ID);
  });

  it('runs each device of a stored group once, whatever its spelling', async () => {
    const device = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const stored = { ...groupRow(), devices: [device.toUpperCase(), device] };
    const approved = liveDefinition([stored]);
    const insert = createInsertChain([{ id: EXECUTION_ID }]);
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([planHeader()]) as any)
      .mockImplementationOnce(() => createQueryChain([stored]) as any)
      .mockImplementationOnce(() => createQueryChain([]) as any) // no pending or running execution
      .mockImplementationOnce(() => snapshotRef() as any);
    vi.mocked(db.insert).mockReturnValue(insert as any);
    await createDrExecutionAndEnqueue({ planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', auth: {} as any,
      verifiedDefinition: { digest: drPlanDefinitionDigest(approved), definition: approved } });
    const created = insert.values.mock.calls[0]![0];
    expect(created.results.deviceCount).toBe(1);

    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([{ ...created, id: EXECUTION_ID }]) as any)
      .mockImplementationOnce(() => snapshotRef() as any);
    vi.mocked(db.update).mockImplementationOnce(() => createUpdateChain([{ id: EXECUTION_ID, status: 'running' }]) as any);
    const { pending } = await reconcileDrExecution(EXECUTION_ID);
    expect(pending.map((item) => item.deviceId)).toEqual([device]);
  });

  it('validates the captured definition before creating execution authority', async () => {
    const captured = groupRow();
    const validator = vi.fn(() => { throw new DrPlanDefinitionError('backup_write_required'); });
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([planHeader()]) as any)
      .mockImplementationOnce(() => createQueryChain([captured]) as any)
      .mockImplementationOnce(() => createQueryChain([]) as any); // no pending or running execution
    await expect(createDrExecutionAndEnqueue({ planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', auth: {} as any,
      validateDefinition: validator })).rejects.toThrow('backup_write_required');
    expect(validator).toHaveBeenCalledWith([captured]);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('runs an approved definition that the plan still matches under the lock, and keeps its own copy', async () => {
    const approvedGroup = groupRow();
    approvedGroup.restoreConfig.payload = { snapshotId: 'snap-1', vmName: 'approved' } as any;
    const approved = liveDefinition([approvedGroup]);
    const insert = createInsertChain([{ id: EXECUTION_ID }]);
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([planHeader()]) as any)
      .mockImplementationOnce(() => createQueryChain([structuredClone(approvedGroup)]) as any)
      .mockImplementationOnce(() => createQueryChain([]) as any) // no pending or running execution
      .mockImplementation(() => snapshotRef() as any);
    vi.mocked(db.insert).mockReturnValue(insert as any);
    await createDrExecutionAndEnqueue({ planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', auth: {} as any,
      verifiedDefinition: { digest: drPlanDefinitionDigest(approved), definition: approved } });
    approvedGroup.devices.push('later-device');
    const saved = insert.values.mock.calls[0]![0];
    expect(saved.results.definition.groups[0].devices).toEqual([DEVICE_ID]);
    expect(saved.results.definition.groups[0].restoreConfig.payload.vmName).toBe('approved');
  });

  it.each([
    ['a group edited after approval', [planHeader()], [{ ...groupRow(), devices: ['66666666-6666-6666-6666-666666666666'] }]],
    ['a group added after approval', [planHeader()], [groupRow(), { ...groupRow(), id: '88888888-8888-8888-8888-888888888888', sequence: 2 }]],
    ['a group removed after approval', [planHeader()], []],
    ['a plan revised after approval', [planHeader({ updatedAt: new Date('2026-08-02T00:00:00.000Z') })], [groupRow()]],
  ] as const)('refuses an approved definition when the plan has %s', async (_case, plan, groups) => {
    const approved = liveDefinition();
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([...plan]) as any)
      .mockImplementationOnce(() => createQueryChain([...groups]) as any)
      .mockImplementationOnce(() => createQueryChain([]) as any) // no pending or running execution
      .mockImplementation(() => snapshotRef() as any);
    const error = await createDrExecutionAndEnqueue({ planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', auth: {} as any,
      verifiedDefinition: { digest: drPlanDefinitionDigest(approved), definition: approved } }).then(() => null, (e: unknown) => e);
    expect(classifyDrExecutionAuthorizationError(error)).toEqual({ status: 409, code: 'dr_plan_changed' });
    expect(db.insert).not.toHaveBeenCalled();
    expect(enqueueDrExecutionReconcile).not.toHaveBeenCalled();
  });

  // The console and scripts send the revision of the plan they showed (#14917).
  it.each([
    ['refuses a plan revised since', '2026-07-31T23:59:59.999Z', 'dr_plan_changed'],
    ['starts a plan still at it', '2026-08-01T00:00:00.000Z', null],
    ['reads another spelling of the same time', '2026-08-01T02:00:00+02:00', null],
  ])('with the revision the caller read, %s', async (_case, expectedUpdatedAt, code) => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([planHeader()]) as any)
      .mockImplementationOnce(() => createQueryChain([groupRow()]) as any)
      .mockImplementationOnce(() => createQueryChain([]) as any) // no pending or running execution
      .mockImplementation(() => snapshotRef() as any);
    vi.mocked(db.insert).mockReturnValue(createInsertChain([{ id: EXECUTION_ID }]) as any);
    const error = await createDrExecutionAndEnqueue({
      planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', auth: {} as any, expectedUpdatedAt,
    }).then(() => null, (e: unknown) => e);
    expect(error && classifyDrExecutionAuthorizationError(error)).toEqual(code && { status: 409, code });
    expect(db.insert).toHaveBeenCalledTimes(code ? 0 : 1);
    expect(enqueueDrExecutionReconcile).toHaveBeenCalledTimes(code ? 0 : 1);
  });

  it('refuses an approved definition for a different plan', async () => {
    const approved = liveDefinition([groupRow()], { planId: '99999999-9999-9999-9999-999999999999' });
    const error = await createDrExecutionAndEnqueue({ planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', auth: {} as any,
      verifiedDefinition: { digest: drPlanDefinitionDigest(approved), definition: approved } }).then(() => null, (e: unknown) => e);
    expect(classifyDrExecutionAuthorizationError(error)).toEqual({ status: 409, code: 'dr_plan_changed' });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['an archived plan', [planHeader({ status: 'archived' })], 400, 'plan_archived'],
    ['a missing plan', [], 404, 'plan_not_found'],
  ] as const)('refuses to start %s, read under the lock', async (_case, plan, status, code) => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([...plan]) as any)
      .mockImplementationOnce(() => createQueryChain([groupRow()]) as any)
      .mockImplementationOnce(() => createQueryChain([]) as any) // no pending or running execution
      .mockImplementation(() => snapshotRef() as any);
    const error = await createDrExecutionAndEnqueue({ planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', auth: {} as any })
      .then(() => null, (e: unknown) => e);
    expect(classifyDrExecutionAuthorizationError(error)).toEqual({ status, code });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['vm_restore_from_backup', 'backup_instant_boot'],
    ['VM_INSTANT_BOOT', 'backup_vm_restore_new'],
  ] as const)('refuses to start a plan with a %s group while its feature is hidden, before any group runs', async (stepType, otherPreviewed) => {
    vi.stubEnv('BREEZE_PREVIEW_FEATURES', otherPreviewed);
    const sqlGroup = { ...groupRow(), id: '88888888-8888-4888-8888-888888888888', restoreConfig: { commandType: 'mssql_restore', payload: {} } };
    const hiddenGroup = { ...groupRow(), sequence: 2, restoreConfig: { commandType: stepType, payload: { snapshotId: 'snap-1' } } };
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([planHeader()]) as any)
      .mockImplementationOnce(() => createQueryChain([sqlGroup, hiddenGroup]) as any)
      .mockImplementationOnce(() => createQueryChain([]) as any) // no pending or running execution
      .mockImplementation(() => snapshotRef() as any);
    const error = await createDrExecutionAndEnqueue({ planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', auth: {} as any })
      .then(() => null, (e: unknown) => e);
    expect(classifyDrExecutionAuthorizationError(error)).toEqual({ status: 400, code: 'step_type_unavailable' });
    expect(db.insert).not.toHaveBeenCalled();
    expect(enqueueDrExecutionReconcile).not.toHaveBeenCalled();
  });

  it('refuses to start a plan that already has a pending or running execution, under the lock', async () => {
    const activeQuery = createQueryChain([{ id: EXECUTION_ID }]);
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([planHeader()]) as any)
      .mockImplementationOnce(() => createQueryChain([groupRow()]) as any)
      .mockImplementationOnce(() => activeQuery as any)
      .mockImplementation(() => snapshotRef() as any);
    const error = await createDrExecutionAndEnqueue({ planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', auth: {} as any })
      .then(() => null, (e: unknown) => e);
    expect(classifyDrExecutionAuthorizationError(error)).toEqual({ status: 409, code: 'dr_plan_execution_in_progress' });
    expect(activeQuery.from).toHaveBeenCalledWith(drExecutions);
    expect(db.insert).not.toHaveBeenCalled();
    expect(enqueueDrExecutionReconcile).not.toHaveBeenCalled();
  });

  it('refuses a plan holding a group of another plan or org', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([planHeader()]) as any)
      .mockImplementationOnce(() => createQueryChain([{ ...groupRow(), orgId: '99999999-9999-9999-9999-999999999999' }]) as any)
      .mockImplementationOnce(() => createQueryChain([]) as any) // no pending or running execution
      .mockImplementation(() => snapshotRef() as any);
    await expect(createDrExecutionAndEnqueue({ planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', auth: {} as any }))
      .rejects.toThrow();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('fails closed for a historical queued execution without a full definition', async () => {
    vi.mocked(db.select).mockImplementationOnce(() => createQueryChain([{ id: EXECUTION_ID, planId: PLAN_ID, orgId: ORG_ID, status: 'pending', results: null }]) as any);
    const update = createUpdateChain([{ id: EXECUTION_ID, status: 'failed' }]);
    vi.mocked(db.update).mockReturnValue(update as any);
    const result = await reconcileDrExecution(EXECUTION_ID);
    expect(result.pending).toEqual([]);
    expect(update.set).toHaveBeenCalledWith(expect.objectContaining({ authorizationDenialCode: 'execution_definition_unavailable' }));
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('continues a later group from its persisted definition after live plan edits', async () => {
    const first = groupRow();
    const second = { ...groupRow(), id: '88888888-8888-8888-8888-888888888888', sequence: 2,
      restoreConfig: { commandType: 'vm_restore_from_backup', payload: { snapshotId: 'snap-1', vmName: 'approved-next' } } };
    const definition = { version: 1, planId: PLAN_ID, orgId: ORG_ID, groups: [first, second] };
    const row = { id: EXECUTION_ID, planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover', status: 'running',
      startedAt: new Date(), createdAt: new Date(), initiatedBy: 'user-1', results: { definition, queuedCommands: [
        { groupId: GROUP_ID, groupName: first.name, deviceId: DEVICE_ID, commandId: 'cmd-first', commandType: 'vm_restore_from_backup', status: 'completed' },
      ] } };
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([row]) as any)
      .mockImplementationOnce(() => createQueryChain([{ id: 'cmd-first', status: 'completed', completedAt: new Date() }]) as any)
      .mockImplementation(() => createQueryChain([{ id: '77777777-7777-7777-7777-777777777777', snapshotId: 'snap-1' }]) as any);
    const update = createUpdateChain([{ id: EXECUTION_ID, status: 'running' }]);
    vi.mocked(db.update).mockReturnValue(update as any);
    const result = await reconcileDrExecution(EXECUTION_ID);
    expect(result.pending).toEqual([expect.objectContaining({ payload: expect.objectContaining({ vmName: 'approved-next' }) })]);
    expect(update.set.mock.calls[0]![0].results.definition).toEqual(definition);
    expect(vi.mocked(db.select).mock.results.flatMap((call) => call.type === 'return' ? vi.mocked(call.value.from).mock.calls.map((args: unknown[]) => args[0]) : [])).not.toContain(drPlanGroups);
  });

  // #242 hardening: reconcileDrExecution runs inside ONE ambient
  // withSystemDbAccessContext (drExecutionWorker.ts). It must only RECORD
  // which devices need a command this tick — the actual agent-socket
  // dispatch must never run from inside that transaction (that shape held
  // two pooled connections at once and produced #2417/#6671). This test is
  // the direct proof of the fix: it asserts dispatch does NOT happen during
  // the tick, only after it — see 'dispatches nothing before commit' below
  // and dispatchDrPendingWork's own suite for the post-commit half.
  it('records the intended dispatch without calling any dispatch function during the tick', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([{
        id: EXECUTION_ID,
        planId: PLAN_ID,
        orgId: ORG_ID,
        executionType: 'failover',
        status: 'pending',
        startedAt: new Date('2026-03-30T00:00:00.000Z'),
        completedAt: null,
        initiatedBy: 'user-1',
        results: { definition: { version: 1, planId: PLAN_ID, orgId: ORG_ID, groups: [groupRow()] } },
        createdAt: new Date('2026-03-30T00:00:00.000Z'),
      }]) as any)
      .mockImplementationOnce(() => createQueryChain([{
        id: '77777777-7777-7777-7777-777777777777',
        snapshotId: 'snap-1',
      }]) as any);
    vi.mocked(db.update).mockImplementationOnce(() => createUpdateChain([{
      id: EXECUTION_ID,
      status: 'running',
    }]) as any);

    const outcome = await reconcileDrExecution(EXECUTION_ID);

    // The load-bearing assertion: no dispatch call happens inside the tick.
    expect(queueCommandForExecutionWithSystemPrecheck).not.toHaveBeenCalled();
    expect(outcome.pending).toEqual([
      expect.objectContaining({
        kind: 'command',
        deviceId: DEVICE_ID,
        commandType: 'vm_restore_from_backup',
        groupId: GROUP_ID,
        userId: 'user-1',
        expectedOrgId: ORG_ID,
        payload: expect.objectContaining({
          drExecutionId: EXECUTION_ID,
          drPlanId: PLAN_ID,
          drGroupId: GROUP_ID,
        }),
      }),
    ]);
    expect(outcome.execution?.status).toBe('running');
    expect(outcome?.nextDelayMs).toBe(2000);
    expect(enqueueDrExecutionReconcile).not.toHaveBeenCalled();
  });

  it('dispatches nothing when the tick\'s plan never committed (lost CAS race)', async () => {
    const pendingExecution = {
      id: EXECUTION_ID, planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover',
      status: 'pending', startedAt: new Date('2026-03-30T00:00:00.000Z'), completedAt: null,
      initiatedBy: 'user-1', results: { definition: { version: 1, planId: PLAN_ID, orgId: ORG_ID, groups: [groupRow()] } }, createdAt: new Date('2026-03-30T00:00:00.000Z'),
    };
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([pendingExecution]) as any)
      .mockImplementationOnce(() => createQueryChain([{
        id: '77777777-7777-7777-7777-777777777777', snapshotId: 'snap-1',
      }]) as any)
      .mockImplementationOnce(() => createQueryChain([{ ...pendingExecution, status: 'aborted', completedAt: new Date() }]) as any);
    // Zero rows updated: another writer terminalised the row first.
    vi.mocked(db.update).mockImplementationOnce(() => createUpdateChain([]) as any);

    const outcome = await reconcileDrExecution(EXECUTION_ID);

    expect(outcome.pending).toEqual([]);
    expect(queueCommandForExecutionWithSystemPrecheck).not.toHaveBeenCalled();
  });

  // #6322: the opening `SELECT ... FOR UPDATE` sat outside db.transaction(),
  // so it auto-committed and released the lock immediately — mutual exclusion
  // in appearance only. It is gone; the write-back is a compare-and-swap
  // instead, and these two tests pin both halves.
  it('takes no row lock outside a transaction while reconciling', async () => {
    vi.mocked(db.select).mockImplementationOnce(() => createQueryChain([{
      id: EXECUTION_ID, planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover',
      status: 'completed', startedAt: new Date(), completedAt: new Date(),
      initiatedBy: 'user-1', results: { definition: { version: 1, planId: PLAN_ID, orgId: ORG_ID, groups: [groupRow()] } }, createdAt: new Date(),
    }]) as any);

    await reconcileDrExecution(EXECUTION_ID);

    expect(db.execute).not.toHaveBeenCalled();
  });

  it('does not resurrect an execution another writer terminalised mid-tick', async () => {
    const pending = {
      id: EXECUTION_ID, planId: PLAN_ID, orgId: ORG_ID, executionType: 'failover',
      status: 'pending', startedAt: new Date('2026-03-30T00:00:00.000Z'), completedAt: null,
      initiatedBy: 'user-1', results: { definition: { version: 1, planId: PLAN_ID, orgId: ORG_ID, groups: [groupRow()] } }, createdAt: new Date('2026-03-30T00:00:00.000Z'),
    };
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([pending]) as any)
      .mockImplementationOnce(() => createQueryChain([{
        id: '77777777-7777-7777-7777-777777777777', snapshotId: 'snap-1',
      }]) as any)
      // The compare-and-swap matched nothing, so reconcile re-reads the row.
      .mockImplementationOnce(() => createQueryChain([{ ...pending, status: 'aborted', completedAt: new Date() }]) as any);
    vi.mocked(queueCommandForExecutionWithSystemPrecheck).mockResolvedValueOnce({ command: { id: 'cmd-1', status: 'sent' } } as any);
    // Zero rows updated: the guarded UPDATE found the row already terminal.
    vi.mocked(db.update).mockImplementationOnce(() => createUpdateChain([]) as any);

    const outcome = await reconcileDrExecution(EXECUTION_ID);

    expect(outcome.execution?.status).toBe('aborted');
    expect(outcome.nextDelayMs).toBeNull();
    // The stop could not see a recovery that this tick was creating.
    expect(cancelWaitingDrRecoveries).toHaveBeenCalledWith(expect.objectContaining({ id: EXECUTION_ID, orgId: ORG_ID }), null);
  });

  it('durably denies revoked authority before any command or running transition', async () => {
    const deniedExecution = {
      id: EXECUTION_ID,
      planId: PLAN_ID,
      orgId: ORG_ID,
      executionType: 'failover',
      status: 'pending',
      startedAt: new Date('2026-03-30T00:00:00.000Z'),
      completedAt: null,
      initiatedBy: 'user-1',
      results: { definition: { version: 1, planId: PLAN_ID, orgId: ORG_ID, groups: [groupRow()] }, authorizedDeviceIds: [DEVICE_ID] },
      createdAt: new Date('2026-03-30T00:00:00.000Z'),
      authorizationPrincipalKind: 'user_session',
      authorizationPrincipalId: 'user-1',
      authorizationGrantRevision: 'grant-1',
      authorizationState: 'pending',
      authorizationDenialCode: null,
      authorizationCheckedAt: null,
    };
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([deniedExecution]) as any)
      .mockImplementationOnce(() => createQueryChain([{
        id: '77777777-7777-7777-7777-777777777777',
        snapshotId: 'snap-1',
      }]) as any);
    authorizationMocks.authorize.mockRejectedValueOnce(Object.assign(new Error('base_permission_denied'), {
      code: 'base_permission_denied',
      retriable: false,
    }));
    vi.mocked(db.update).mockImplementationOnce(() => createUpdateChain([{
      ...deniedExecution,
      status: 'failed',
      authorizationState: 'denied',
      authorizationDenialCode: 'base_permission_denied',
    }]) as any);

    const outcome = await reconcileDrExecution(EXECUTION_ID);

    expect(queueCommandForExecutionWithSystemPrecheck).not.toHaveBeenCalled();
    expect(outcome.execution?.status).toBe('failed');
    expect(outcome.execution?.authorizationState).toBe('denied');
    expect(outcome.nextDelayMs).toBeNull();
  });
});

// ── W05b Task 8: BARE_METAL_REBUILD dispatch + reconcile through recovery rows ──
describe('BARE_METAL_REBUILD dispatch and reconcile', () => {
  const DEVICE_2 = '66666666-6666-6666-6666-666666666666';
  const HOST_ID = '99999999-9999-9999-9999-999999999999';
  const SNAP_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const SNAP_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  const REC_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  const REC_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  // Recent, so a recovery created "at T0" is inside every wait budget when reconcile reads the real clock.
  const T0 = new Date(Date.now() - 5 * 60_000);

  function bmrGroup(overrides: Record<string, unknown> = {}) {
    return {
      ...groupRow(),
      devices: [DEVICE_ID, DEVICE_2],
      restoreConfig: {
        commandType: 'BARE_METAL_REBUILD',
        snapshotSelection: 'latest_restorable',
        rebuildHostDeviceId: HOST_ID,
        outputDir: '/srv/rebuild/out',
        waitTimeoutMinutes: 60,
      },
      ...overrides,
    };
  }

  function execution(executionType: 'rehearsal' | 'failover' | 'failback', results: unknown = null) {
    return {
      id: EXECUTION_ID,
      planId: PLAN_ID,
      orgId: ORG_ID,
      executionType,
      status: 'pending',
      startedAt: T0,
      completedAt: null,
      initiatedBy: 'user-1',
      results: { definition: { version: 1, planId: PLAN_ID, orgId: ORG_ID, groups: [bmrGroup()] }, ...(results as object ?? {}) },
      createdAt: T0,
      authorizationPrincipalKind: 'user_session',
      authorizationPrincipalId: 'user-1',
      authorizationGrantRevision: 'grant-1',
      authorizationState: 'authorized',
      authorizationDenialCode: null,
      authorizationCheckedAt: T0,
    } as any;
  }

  function recoveryRow(id: string, deviceId: string, status: string, extra: Record<string, unknown> = {}) {
    return {
      id, orgId: ORG_ID, deviceId, snapshotId: SNAP_1, status, identity: 'original', failureReason: null,
      executingDeviceId: null, drExecutionId: EXECUTION_ID, drGroupId: GROUP_ID,
      createdAt: T0, updatedAt: T0, completedAt: null, checkedInAt: null, ...extra,
    } as any;
  }

  function initialResults(): DrExecutionResults {
    return {
      dispatchStatus: 'queued', queuedAt: T0.toISOString(), groupCount: 1, deviceCount: 2,
      plannedGroups: [], queuedCommands: [], queuedRecoveries: [], failedDispatches: [], groupResults: [],
      activeGroupId: null, haltReason: null,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.BREEZE_SERVER;
    process.env.PUBLIC_API_URL = 'https://breeze.example.test/';
    // The authorization pass (reached through reconcile) keeps the bare-id
    // resolver; the dispatcher resolves {id, platform} (W06d).
    bmrMocks.resolveLatestRestorableSnapshotId.mockImplementation(async (_org: string, deviceId: string) =>
      deviceId === DEVICE_ID ? SNAP_1 : SNAP_2);
    bmrMocks.resolveLatestRestorableSnapshot.mockImplementation(async (_org: string, deviceId: string) =>
      ({ id: deviceId === DEVICE_ID ? SNAP_1 : SNAP_2, platform: 'linux' }));
    // Rehearsal rebuild-host lookup (W06d): a Linux host unless a test says otherwise.
    vi.mocked(db.select).mockImplementation(() => createQueryChain([{ osType: 'linux' }]) as any);
    let n = 0;
    bmrMocks.createBareMetalRecovery.mockImplementation(async (input: any) => {
      n += 1;
      const id = n === 1 ? REC_1 : REC_2;
      const deviceId = input.snapshotId === SNAP_1 ? DEVICE_ID : DEVICE_2;
      return { row: recoveryRow(id, deviceId, 'created', { identity: input.identity, executingDeviceId: input.executingDeviceId ?? null }), code: 'AAA-BBB-CCC' };
    });
    bmrMocks.mintRecoveryTokenForRecovery.mockImplementation(async ({ recoveryId }: any) => ({ token: `tok-${recoveryId}`, tokenId: `tid-${recoveryId}` }));
    bmrMocks.queueBareMetalRebuild.mockImplementation(async ({ payload }: any) => ({ command: { id: `cmd-${payload.recoveryId}`, status: 'sent' }, error: null }));
    bmrMocks.cancelBareMetalRecovery.mockResolvedValue({});
  });

  it('failover: one recovery per device with identity original, no device command, audited', async () => {
    const { results, pending } = await dispatchGroup(execution('failover'), bmrGroup() as any, initialResults());

    expect(queueCommandForExecution).not.toHaveBeenCalled();
    expect(bmrMocks.queueBareMetalRebuild).not.toHaveBeenCalled();
    expect(bmrMocks.queueBareMetalRebuildWithSystemPrecheck).not.toHaveBeenCalled();
    expect(bmrMocks.mintRecoveryTokenForRecovery).not.toHaveBeenCalled();
    expect(bmrMocks.createBareMetalRecovery).toHaveBeenCalledTimes(2);
    expect(bmrMocks.createBareMetalRecovery).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_ID, snapshotId: SNAP_1, identity: 'original', source: 'dr', createdBy: 'user-1',
      drExecutionId: EXECUTION_ID, drGroupId: GROUP_ID, executingDeviceId: null,
    }));
    expect(results.queuedRecoveries).toEqual([
      { groupId: GROUP_ID, groupName: 'Tier 1', deviceId: DEVICE_ID, recoveryId: REC_1, executingDeviceId: null, commandId: null, createdAt: T0.toISOString() },
      { groupId: GROUP_ID, groupName: 'Tier 1', deviceId: DEVICE_2, recoveryId: REC_2, executingDeviceId: null, commandId: null, createdAt: T0.toISOString() },
    ]);
    expect(results.queuedCommands).toEqual([]);
    expect(results.failedDispatches).toEqual([]);
    expect(results.dispatchStatus).toBe('running');
    // No device command is ever needed for failover/failback, so there is
    // nothing to defer past the tick's commit.
    expect(pending).toEqual([]);
    expect(bmrMocks.createAuditLogAsync).toHaveBeenCalledWith(expect.objectContaining({
      action: 'dr.step.bare_metal_rebuild.dispatch',
      orgId: ORG_ID,
      resourceId: EXECUTION_ID,
      details: expect.objectContaining({ groupId: GROUP_ID, executionType: 'failover', identity: 'original', recoveryIds: [REC_1, REC_2] }),
    }));
    // The audit entry never carries a code or a token.
    expect(JSON.stringify(bmrMocks.createAuditLogAsync.mock.calls)).not.toMatch(/AAA-BBB-CCC|tok-/);
  });

  it('failback also resumes the original identity', async () => {
    await dispatchGroup(execution('failback'), bmrGroup() as any, initialResults());
    expect(bmrMocks.createBareMetalRecovery).toHaveBeenCalledWith(expect.objectContaining({ identity: 'original' }));
  });

  // #242 hardening: the recovery row and its one-time token are plain DB
  // writes, so they stay inside the tick (createBareMetalRecovery/
  // mintRecoveryTokenForRecovery ARE called). The actual `bare_metal_rebuild`
  // socket send must NOT happen here — it is deferred to dispatchDrPendingWork,
  // run after the tick commits. queuedRecoveries is therefore empty; the two
  // devices show up in `pending` instead.
  it('rehearsal: creates the recovery + mints the token, but defers the device dispatch past commit', async () => {
    const { results, pending } = await dispatchGroup(execution('rehearsal'), bmrGroup() as any, initialResults());

    expect(bmrMocks.createBareMetalRecovery).toHaveBeenCalledTimes(2);
    for (const call of bmrMocks.createBareMetalRecovery.mock.calls) {
      expect(call[0]).toMatchObject({ identity: 'new', executingDeviceId: HOST_ID, source: 'dr' });
    }
    expect(bmrMocks.mintRecoveryTokenForRecovery).toHaveBeenCalledTimes(2);
    expect(bmrMocks.queueBareMetalRebuild).not.toHaveBeenCalled();
    expect(bmrMocks.queueBareMetalRebuildWithSystemPrecheck).not.toHaveBeenCalled();
    expect(queueCommandForExecution).not.toHaveBeenCalled();

    expect(results.queuedRecoveries).toEqual([]);
    expect(results.queuedCommands).toEqual([]);
    expect(pending).toEqual([
      expect.objectContaining({
        kind: 'bare_metal_rebuild', deviceId: DEVICE_ID, recoveryId: REC_1, hostDeviceId: HOST_ID, orgId: ORG_ID, userId: 'user-1',
        payload: {
          recoveryId: REC_1,
          token: `tok-${REC_1}`,
          server: 'https://breeze.example.test',
          target: { kind: 'vhdx', path: `/srv/rebuild/out/${DEVICE_ID}-${REC_1}.vhdx` },
          identity: 'new',
        },
      }),
      expect.objectContaining({ kind: 'bare_metal_rebuild', deviceId: DEVICE_2, recoveryId: REC_2, hostDeviceId: HOST_ID }),
    ]);
  });

  it('rehearsal without a rebuild host fails the group with rebuild_host_required and creates nothing', async () => {
    const { results } = await dispatchGroup(execution('rehearsal'), bmrGroup({ restoreConfig: { commandType: 'BARE_METAL_REBUILD' } }) as any, initialResults());

    expect(bmrMocks.createBareMetalRecovery).not.toHaveBeenCalled();
    expect(results.failedDispatches).toEqual([
      expect.objectContaining({ groupId: GROUP_ID, commandType: 'BARE_METAL_REBUILD', error: 'rebuild_host_required' }),
    ]);
    expect(results.dispatchStatus).toBe('failed');
  });

  it('rehearsal with no server URL configured fails dispatch cleanly before creating a recovery', async () => {
    delete process.env.PUBLIC_API_URL;
    const { results } = await dispatchGroup(execution('rehearsal'), bmrGroup() as any, initialResults());

    expect(bmrMocks.createBareMetalRecovery).not.toHaveBeenCalled();
    expect(results.failedDispatches[0]?.error).toBe('server_url_unset');
    expect(results.dispatchStatus).toBe('failed');
  });

  // Post-commit half of the rehearsal flow: dispatchDrPendingWork actually
  // sends the command and records the outcome. A dispatch failure must still
  // free the per-device recovery slot, exactly as the pre-#242 in-transaction
  // code did — just running after the tick has committed instead of inside it.
  describe('dispatchDrPendingWork (post-commit half)', () => {
    function mockDrResultsUpdate(setSpy?: (payload: any) => void) {
      vi.mocked(db.update).mockImplementation(() => ({
        set: (payload: any) => {
          setSpy?.(payload);
          return { where: vi.fn().mockResolvedValue(undefined) };
        },
      }) as any);
    }

    it('rehearsal: a queue failure cancels the recovery (frees the per-device slot) and records the dispatch failure', async () => {
      const { pending } = await dispatchGroup(execution('rehearsal'), bmrGroup() as any, initialResults());
      bmrMocks.queueBareMetalRebuildWithSystemPrecheck
        .mockResolvedValueOnce({ command: { id: `cmd-${REC_1}`, status: 'sent' }, error: null })
        .mockResolvedValueOnce({ command: null, error: 'Device is offline, cannot execute command' });
      vi.mocked(db.select).mockImplementation(() => createQueryChain([{ id: EXECUTION_ID, results: { queuedRecoveries: [], failedDispatches: [], queuedCommands: [] } }]) as any);
      const setCalls: any[] = [];
      mockDrResultsUpdate((payload) => setCalls.push(payload));

      await dispatchDrPendingWork(EXECUTION_ID, pending);

      expect(bmrMocks.queueBareMetalRebuildWithSystemPrecheck).toHaveBeenCalledTimes(2);
      expect(bmrMocks.cancelBareMetalRecovery).toHaveBeenCalledWith(expect.objectContaining({ recoveryId: REC_2, orgId: ORG_ID }));
      // First call (success) writes a queuedRecoveries entry; second (failure) writes failedDispatches.
      expect(setCalls.length).toBeGreaterThanOrEqual(2);
      expect(setCalls.some((c) => c.results.queuedRecoveries?.some((r: any) => r.recoveryId === REC_1))).toBe(true);
      expect(setCalls.some((c) => c.results.failedDispatches?.some((f: any) => f.deviceId === DEVICE_2))).toBe(true);
    });

    it('a successful rehearsal dispatch records commandId on the recovery, not a failedDispatches entry', async () => {
      const { pending } = await dispatchGroup(execution('rehearsal'), bmrGroup() as any, initialResults());
      bmrMocks.queueBareMetalRebuildWithSystemPrecheck.mockResolvedValue({ command: { id: 'cmd-x', status: 'sent' }, error: null });
      vi.mocked(db.select).mockImplementation(() => createQueryChain([{ id: EXECUTION_ID, results: { queuedRecoveries: [], failedDispatches: [], queuedCommands: [] } }]) as any);
      const setCalls: any[] = [];
      mockDrResultsUpdate((payload) => setCalls.push(payload));

      await dispatchDrPendingWork(EXECUTION_ID, pending);

      expect(bmrMocks.cancelBareMetalRecovery).not.toHaveBeenCalled();
      const anyQueuedRecovery = setCalls.some((c) => Array.isArray(c.results.queuedRecoveries) && c.results.queuedRecoveries.some((q: any) => q.commandId === 'cmd-x'));
      expect(anyQueuedRecovery).toBe(true);
      expect(setCalls.some((c) => c.results.failedDispatches?.length > 0)).toBe(false);
    });
  });

  it('dispatching again with the same results creates nothing (dedupe on queuedRecoveries by group+device)', async () => {
    const first = await dispatchGroup(execution('failover'), bmrGroup() as any, initialResults());
    expect(bmrMocks.createBareMetalRecovery).toHaveBeenCalledTimes(2);

    const second = await dispatchGroup(execution('failover'), bmrGroup() as any, first.results);

    expect(bmrMocks.createBareMetalRecovery).toHaveBeenCalledTimes(2);
    expect(second.results.queuedRecoveries).toHaveLength(2);
  });

  it('a recovery_in_progress service error becomes a failedDispatches entry, not a throw', async () => {
    bmrMocks.createBareMetalRecovery.mockReset();
    bmrMocks.createBareMetalRecovery
      .mockResolvedValueOnce({ row: recoveryRow(REC_1, DEVICE_ID, 'created'), code: 'AAA-BBB-CCC' })
      .mockRejectedValueOnce(new BareMetalRecoveryError('recovery_in_progress', 409, { recoveryId: 'other' }));

    const { results } = await dispatchGroup(execution('failover'), bmrGroup() as any, initialResults());

    expect(results.queuedRecoveries.map((r) => r.deviceId)).toEqual([DEVICE_ID]);
    expect(results.failedDispatches).toEqual([
      expect.objectContaining({ groupId: GROUP_ID, deviceId: DEVICE_2, commandType: 'BARE_METAL_REBUILD', error: 'recovery_in_progress' }),
    ]);
    expect(results.dispatchStatus).toBe('partial');
  });

  it('each recovery is created with an integrity decision that refuses a snapshot without a usable attestation', async () => {
    await dispatchGroup(execution('failover'), bmrGroup() as any, initialResults());
    const integrity = bmrMocks.createBareMetalRecovery.mock.calls[0]![0].integrity as (s: { id: string; deviceId: string }) => Promise<any>;
    expect(typeof integrity).toBe('function');

    actorGate.refusal.mockResolvedValueOnce({ code: 'snapshot_integrity_unavailable', message: 'no attestation' });
    expect(await integrity({ id: SNAP_1, deviceId: DEVICE_ID })).toEqual({
      ok: false, status: 409, body: { error: 'snapshot_integrity_unavailable', message: 'no attestation' },
    });
    expect(actorGate.refusal).toHaveBeenCalledWith({
      snapshotDbId: SNAP_1, targetDeviceId: DEVICE_ID, commandType: 'bmr_recover', actor: 'system',
    });
    expect(await integrity({ id: SNAP_1, deviceId: DEVICE_ID })).toEqual({ ok: true });
  });

  it('an integrity refusal while creating a recovery becomes a failedDispatches entry', async () => {
    bmrMocks.createBareMetalRecovery.mockReset();
    bmrMocks.createBareMetalRecovery
      .mockResolvedValueOnce({ row: recoveryRow(REC_1, DEVICE_ID, 'created'), code: 'AAA-BBB-CCC' })
      .mockRejectedValueOnce(new RecoveryIntegrityRefusedError(409, { error: 'snapshot_integrity_unavailable', message: 'no attestation' }));

    const { results } = await dispatchGroup(execution('failover'), bmrGroup() as any, initialResults());

    expect(results.failedDispatches).toEqual([
      expect.objectContaining({ deviceId: DEVICE_2, error: 'no attestation' }),
    ]);
  });

  it('a device with no restorable snapshot at dispatch time is a failedDispatches entry', async () => {
    bmrMocks.resolveLatestRestorableSnapshot.mockImplementation(async (_o: string, d: string) => (d === DEVICE_ID ? { id: SNAP_1, platform: 'linux' } : null));

    const { results } = await dispatchGroup(execution('failover'), bmrGroup() as any, initialResults());

    expect(bmrMocks.createBareMetalRecovery).toHaveBeenCalledTimes(1);
    expect(results.failedDispatches).toEqual([
      expect.objectContaining({ deviceId: DEVICE_2, error: 'no_restorable_snapshot' }),
    ]);
  });

  // ── W06d (Task 20): rehearsal rebuild host must match the snapshot platform ──
  describe('rehearsal host/platform matching (W06d)', () => {
    function windowsSnapshots() {
      bmrMocks.resolveLatestRestorableSnapshot.mockImplementation(async (_org: string, deviceId: string) =>
        ({ id: deviceId === DEVICE_ID ? SNAP_1 : SNAP_2, platform: 'windows' }));
    }
    function hostOsType(osType: string | null) {
      vi.mocked(db.select).mockImplementation(() => createQueryChain(osType === null ? [] : [{ osType }]) as any);
    }

    it('records a rebuild_host_unsupported failedDispatch per device (no recovery, no pending send) when the host OS does not match', async () => {
      windowsSnapshots();
      hostOsType('linux');

      const { results, pending } = await dispatchGroup(execution('rehearsal'), bmrGroup() as any, initialResults());

      expect(results.failedDispatches).toEqual([
        expect.objectContaining({ groupId: GROUP_ID, deviceId: DEVICE_ID, commandType: 'BARE_METAL_REBUILD', error: 'rebuild_host_unsupported' }),
        expect.objectContaining({ groupId: GROUP_ID, deviceId: DEVICE_2, commandType: 'BARE_METAL_REBUILD', error: 'rebuild_host_unsupported' }),
      ]);
      expect(bmrMocks.createBareMetalRecovery).not.toHaveBeenCalled();
      expect(bmrMocks.mintRecoveryTokenForRecovery).not.toHaveBeenCalled();
      expect(pending).toEqual([]);
      expect(results.dispatchStatus).toBe('failed');
    });

    it('refuses a snapshot whose layout has no platform as snapshot_not_bare_metal_restorable', async () => {
      bmrMocks.resolveLatestRestorableSnapshot.mockImplementation(async (_org: string, deviceId: string) =>
        ({ id: deviceId === DEVICE_ID ? SNAP_1 : SNAP_2, platform: deviceId === DEVICE_ID ? null : 'linux' }));

      const { results, pending } = await dispatchGroup(execution('rehearsal'), bmrGroup() as any, initialResults());

      expect(results.failedDispatches).toEqual([
        expect.objectContaining({ deviceId: DEVICE_ID, error: 'snapshot_not_bare_metal_restorable' }),
      ]);
      expect(pending.map((p) => p.deviceId)).toEqual([DEVICE_2]);
      expect(results.dispatchStatus).toBe('partial');
    });

    it('fails the group with rebuild_host_not_found when the host is not a device of the execution org', async () => {
      hostOsType(null);

      const { results, pending } = await dispatchGroup(execution('rehearsal'), bmrGroup() as any, initialResults());

      expect(results.failedDispatches).toEqual([
        expect.objectContaining({ groupId: GROUP_ID, commandType: 'BARE_METAL_REBUILD', error: 'rebuild_host_not_found' }),
      ]);
      expect(bmrMocks.createBareMetalRecovery).not.toHaveBeenCalled();
      expect(pending).toEqual([]);
      expect(results.dispatchStatus).toBe('failed');
    });

    it('scopes the rebuild-host lookup to the execution org (defence in depth under system context)', async () => {
      await dispatchGroup(execution('rehearsal'), bmrGroup() as any, initialResults());

      expect(db.select).toHaveBeenCalledTimes(1);
      const chain = vi.mocked(db.select).mock.results[0]!.value;
      const rendered = new PgDialect().sqlToQuery(chain.where.mock.calls[0][0]);
      expect(rendered.sql).toContain('"devices"."id"');
      expect(rendered.sql).toContain('"devices"."org_id"');
      expect(rendered.params).toEqual(expect.arrayContaining([HOST_ID, ORG_ID]));
    });

    it('builds the VHDX path from the Windows default dir when config.outputDir is the (normalised) default', async () => {
      windowsSnapshots();
      hostOsType('windows');
      const group = bmrGroup({ restoreConfig: { commandType: 'BARE_METAL_REBUILD', rebuildHostDeviceId: HOST_ID } });

      const { pending } = await dispatchGroup(execution('rehearsal'), group as any, initialResults());

      expect(pending.map((p) => p.kind === 'bare_metal_rebuild' ? p.payload.target.path : null)).toEqual([
        `C:\\ProgramData\\Breeze\\rebuild\\out\\${DEVICE_ID}-${REC_1}.vhdx`,
        `C:\\ProgramData\\Breeze\\rebuild\\out\\${DEVICE_2}-${REC_2}.vhdx`,
      ]);
      for (const p of pending) {
        if (p.kind === 'bare_metal_rebuild') expect(p.payload).not.toHaveProperty('hyperv');
      }
    });

    it('joins a custom Windows outputDir with a backslash', async () => {
      windowsSnapshots();
      hostOsType('windows');
      const group = bmrGroup({ restoreConfig: { commandType: 'BARE_METAL_REBUILD', rebuildHostDeviceId: HOST_ID, outputDir: 'D:\\dr\\out\\' } });

      const { pending } = await dispatchGroup(execution('rehearsal'), group as any, initialResults());

      expect(pending[0]).toMatchObject({ payload: { target: { kind: 'vhdx', path: `D:\\dr\\out\\${DEVICE_ID}-${REC_1}.vhdx` } } });
    });

    it.each([
      ['a POSIX outputDir on a Windows host', 'windows', '/srv/dr/out'],
      ['a drive-letter outputDir on a Linux host', 'linux', 'D:\\dr\\out'],
    ])('fails the group with output_path_host_mismatch for %s (no recovery, no pending send)', async (_label, os, outputDir) => {
      if (os === 'windows') windowsSnapshots();
      hostOsType(os);
      const group = bmrGroup({ restoreConfig: { commandType: 'BARE_METAL_REBUILD', rebuildHostDeviceId: HOST_ID, outputDir } });

      const { results, pending } = await dispatchGroup(execution('rehearsal'), group as any, initialResults());

      expect(results.failedDispatches).toEqual([
        expect.objectContaining({ groupId: GROUP_ID, commandType: 'BARE_METAL_REBUILD', error: 'output_path_host_mismatch' }),
      ]);
      expect(bmrMocks.createBareMetalRecovery).not.toHaveBeenCalled();
      expect(bmrMocks.mintRecoveryTokenForRecovery).not.toHaveBeenCalled();
      expect(pending).toEqual([]);
      expect(results.dispatchStatus).toBe('failed');
    });

    it('keeps the Linux default dir for a Linux host', async () => {
      const group = bmrGroup({ restoreConfig: { commandType: 'BARE_METAL_REBUILD', rebuildHostDeviceId: HOST_ID } });

      const { pending } = await dispatchGroup(execution('rehearsal'), group as any, initialResults());

      expect(pending[0]).toMatchObject({ payload: { target: { path: `/var/lib/breeze/rebuild/out/${DEVICE_ID}-${REC_1}.vhdx` } } });
    });

    it('failover never looks up a rebuild host and is not gated on the snapshot platform', async () => {
      bmrMocks.resolveLatestRestorableSnapshot.mockImplementation(async (_org: string, deviceId: string) =>
        ({ id: deviceId === DEVICE_ID ? SNAP_1 : SNAP_2, platform: null }));

      const { results } = await dispatchGroup(execution('failover'), bmrGroup() as any, initialResults());

      expect(db.select).not.toHaveBeenCalled();
      expect(results.failedDispatches).toEqual([]);
      expect(bmrMocks.createBareMetalRecovery).toHaveBeenCalledTimes(2);
    });
  });

  describe('computeGroupResults from recovery rows', () => {
    const queued = [
      { groupId: GROUP_ID, groupName: 'Tier 1', deviceId: DEVICE_ID, recoveryId: REC_1, executingDeviceId: null, commandId: null, createdAt: T0.toISOString() },
      { groupId: GROUP_ID, groupName: 'Tier 1', deviceId: DEVICE_2, recoveryId: REC_2, executingDeviceId: null, commandId: null, createdAt: T0.toISOString() },
    ];
    const tenMinutesLater = new Date(T0.getTime() + 10 * 60_000);

    function compute(rows: any[], now = tenMinutesLater) {
      return computeGroupResults([bmrGroup() as any], [], queued, [], new Map(), new Map(rows.map((r) => [r.id, r])), now);
    }

    it.each([
      ['checked_in', 'completed'],
      ['completed', 'completed'],
      ['failed', 'failed'],
      ['refused', 'failed'],
      ['created', 'running'],
      ['media_booted', 'running'],
      ['restoring', 'running'],
      ['validated', 'running'],
      ['rebooted', 'running'],
    ])('recovery %s -> device %s', (recoveryStatus, expected) => {
      const [group] = compute([recoveryRow(REC_1, DEVICE_ID, recoveryStatus), recoveryRow(REC_2, DEVICE_2, 'restoring')]);
      const device = group!.devices.find((d) => d.id === DEVICE_ID)!;
      expect(device.status).toBe(expected);
      expect(device).toMatchObject({ recoveryId: REC_1, recoveryStatus, commandType: 'BARE_METAL_REBUILD' });
    });

    it('refused carries the refusal reason as the error', () => {
      const [group] = compute([recoveryRow(REC_1, DEVICE_ID, 'refused', { failureReason: 'disk too small' }), recoveryRow(REC_2, DEVICE_2, 'restoring')]);
      expect(group!.devices[0]).toMatchObject({ status: 'failed', error: 'disk too small' });
      expect(group!.status).toBe('running');
    });

    it('a created recovery older than waitTimeoutMinutes fails with reason timeout', () => {
      const late = new Date(T0.getTime() + 61 * 60_000);
      const [group] = compute([recoveryRow(REC_1, DEVICE_ID, 'created'), recoveryRow(REC_2, DEVICE_2, 'checked_in', { checkedInAt: tenMinutesLater })], late);
      expect(group!.devices[0]).toMatchObject({ status: 'failed', reason: 'timeout' });
      expect(group!.devices[1]).toMatchObject({ status: 'completed' });
      expect(group!.status).toBe('failed');
    });

    // #7087: a group saved with the default wait budget (key absent here, so the
    // schema default applies) must not cancel a rebuild that is still running
    // after 5h23m, the lab time for a 133k-file Windows whole-machine rebuild.
    it('a default-budget recovery still restoring after 5h23m is not timed out (#7087)', () => {
      const defaultBudgetGroup = bmrGroup({
        restoreConfig: { commandType: 'BARE_METAL_REBUILD', snapshotSelection: 'latest_restorable', rebuildHostDeviceId: HOST_ID },
      });
      const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
      const rows = new Map([[REC_1, recoveryRow(REC_1, DEVICE_ID, 'restoring')], [REC_2, recoveryRow(REC_2, DEVICE_2, 'restoring')]]);

      const [running] = computeGroupResults([defaultBudgetGroup as any], [], queued, [], new Map(), rows, at(5 * 60 + 23));
      expect(running!.devices.every((d) => d.status === 'running' && d.reason === undefined)).toBe(true);
      expect(running!.status).toBe('running');

      const [expired] = computeGroupResults([defaultBudgetGroup as any], [], queued, [], new Map(), rows, at(24 * 60 + 1));
      expect(expired!.devices[0]).toMatchObject({ status: 'failed', reason: 'timeout', error: 'Recovery did not complete within 1440 minutes' });
    });

    it('a terminal recovery is never re-flagged as a timeout', () => {
      const late = new Date(T0.getTime() + 61 * 60_000);
      const [group] = compute([recoveryRow(REC_1, DEVICE_ID, 'checked_in', { checkedInAt: tenMinutesLater }), recoveryRow(REC_2, DEVICE_2, 'completed', { completedAt: tenMinutesLater })], late);
      expect(group!.status).toBe('completed');
      expect(group!.devices.every((d) => d.reason === undefined)).toBe(true);
      expect(group!.startedAt).toBe(T0.toISOString());
      expect(group!.completedAt).toBe(tenMinutesLater.toISOString());
    });

    it('group completes when every device checked in', () => {
      const [group] = compute([recoveryRow(REC_1, DEVICE_ID, 'checked_in'), recoveryRow(REC_2, DEVICE_2, 'completed')]);
      expect(group!.status).toBe('completed');
    });
  });

  it('three reconcile ticks create exactly N recoveries for N devices, then advance without a re-dispatch storm', async () => {
    // Tick 1: fresh execution → dispatch (2 recoveries).
    let persisted: any = null;
    vi.mocked(db.update).mockImplementation(() => {
      const chain: any = {};
      chain.set = vi.fn((values: any) => { persisted = values; return chain; });
      chain.where = vi.fn(() => chain);
      chain.returning = vi.fn(() => Promise.resolve([{ ...execution('failover', persisted.results), status: persisted.status }]));
      return chain;
    });
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([execution('failover')]) as any)
;

    const tick1 = await reconcileDrExecution(EXECUTION_ID);
    expect(bmrMocks.createBareMetalRecovery).toHaveBeenCalledTimes(2);
    expect(tick1.execution?.status).toBe('running');
    expect(persisted.results.queuedRecoveries).toHaveLength(2);
    expect(persisted.results.queuedCommands).toEqual([]);

    // Tick 2: both still restoring → running, no new recoveries, recovery rows loaded by dr_execution_id.
    const afterTick1 = execution('failover', persisted.results);
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([afterTick1]) as any)
      .mockImplementationOnce(() => createQueryChain([recoveryRow(REC_1, DEVICE_ID, 'restoring'), recoveryRow(REC_2, DEVICE_2, 'media_booted')]) as any);

    const tick2 = await reconcileDrExecution(EXECUTION_ID);
    expect(bmrMocks.createBareMetalRecovery).toHaveBeenCalledTimes(2);
    expect(tick2.execution?.status).toBe('running');
    expect(tick2.nextDelayMs).toBe(10_000);
    expect(persisted.results.groupResults[0].devices.map((d: any) => d.status)).toEqual(['running', 'running']);

    // Tick 3: both checked in → completed. Still exactly 2 recoveries ever created.
    const afterTick2 = execution('failover', persisted.results);
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([afterTick2]) as any)
      .mockImplementationOnce(() => createQueryChain([recoveryRow(REC_1, DEVICE_ID, 'checked_in'), recoveryRow(REC_2, DEVICE_2, 'checked_in')]) as any);

    const tick3 = await reconcileDrExecution(EXECUTION_ID);
    expect(bmrMocks.createBareMetalRecovery).toHaveBeenCalledTimes(2);
    expect(tick3.execution?.status).toBe('completed');
    expect(tick3.nextDelayMs).toBeNull();
    expect(persisted.results.dispatchStatus).toBe('completed');
    expect(bmrMocks.cancelBareMetalRecovery).not.toHaveBeenCalled();
  });

  it('reconcile cancels a timed-out recovery (reason timeout) so the row is terminal too', async () => {
    let persisted: any = null;
    vi.mocked(db.update).mockImplementation(() => {
      const chain: any = {};
      chain.set = vi.fn((values: any) => { persisted = values; return chain; });
      chain.where = vi.fn(() => chain);
      chain.returning = vi.fn(() => Promise.resolve([{ ...execution('failover', persisted.results), status: persisted.status }]));
      return chain;
    });
    const queuedResults = {
      ...initialResults(),
      dispatchStatus: 'running',
      queuedRecoveries: [
        { groupId: GROUP_ID, groupName: 'Tier 1', deviceId: DEVICE_ID, recoveryId: REC_1, executingDeviceId: null, commandId: null, createdAt: new Date(Date.now() - 2 * 3600_000).toISOString() },
        { groupId: GROUP_ID, groupName: 'Tier 1', deviceId: DEVICE_2, recoveryId: REC_2, executingDeviceId: null, commandId: null, createdAt: new Date(Date.now() - 2 * 3600_000).toISOString() },
      ],
    };
    const old = new Date(Date.now() - 2 * 3600_000);
    vi.mocked(db.select)
      .mockImplementationOnce(() => createQueryChain([execution('failover', queuedResults)]) as any)
      .mockImplementationOnce(() => createQueryChain([
        recoveryRow(REC_1, DEVICE_ID, 'created', { createdAt: old }),
        recoveryRow(REC_2, DEVICE_2, 'checked_in', { createdAt: old, checkedInAt: new Date() }),
      ]) as any);

    const outcome = await reconcileDrExecution(EXECUTION_ID);

    expect(bmrMocks.cancelBareMetalRecovery).toHaveBeenCalledTimes(1);
    expect(bmrMocks.cancelBareMetalRecovery).toHaveBeenCalledWith({ recoveryId: REC_1, orgId: ORG_ID, userId: null, reason: 'timeout' });
    expect(bmrMocks.createBareMetalRecovery).not.toHaveBeenCalled();
    expect(outcome.execution?.status).toBe('failed');
    expect(persisted.results.groupResults[0].devices[0]).toMatchObject({ status: 'failed', reason: 'timeout' });
  });
});

// ── #3653 ───────────────────────────────────────────────────────────────────
// The DR execute route previously let these escape to the global Hono handler,
// which renders every non-HTTPException as a 500. The site barrier still held
// (it throws before the execution row is written) but the caller was told the
// server had broken, and every denial raised a Sentry event.
describe('classifyDrExecutionAuthorizationError', () => {
  it('carries a resilience denial status and code through unchanged', () => {
    expect(classifyDrExecutionAuthorizationError(
      new ResilienceAuthorizationError(403, 'site_access_denied'),
    )).toEqual({ status: 403, code: 'site_access_denied' });

    expect(classifyDrExecutionAuthorizationError(
      new ResilienceAuthorizationError(404, 'resource_not_found'),
    )).toEqual({ status: 404, code: 'resource_not_found' });
  });

  it('reports a recovery-subject denial as 403', () => {
    expect(classifyDrExecutionAuthorizationError(
      new RecoveryAuthorizationDeniedError('base_permission_denied'),
    )).toEqual({ status: 403, code: 'base_permission_denied' });
  });

  it('reports an unavailable authorization dependency as 503, not a denial', () => {
    expect(classifyDrExecutionAuthorizationError(
      new RecoveryAuthorizationTransientError('authorization_dependency_unavailable'),
    )).toEqual({ status: 503, code: 'authorization_dependency_unavailable' });
  });

  it('separates an unresolvable plan reference from a site denial', () => {
    expect(classifyDrExecutionAuthorizationError(
      new DrRecoveryAuthorizationDeniedError('resource_not_found'),
    )).toEqual({ status: 404, code: 'resource_not_found' });

    expect(classifyDrExecutionAuthorizationError(
      new DrRecoveryAuthorizationDeniedError('ambiguous_snapshot_reference'),
    )).toEqual({ status: 400, code: 'ambiguous_snapshot_reference' });
  });

  // #6382: the console prints this code at the operator, so each refusal must
  // name its own missing prerequisite rather than share one opaque token.
  it('keeps each missing-prerequisite denial distinct and 404', () => {
    for (const code of ['no_restorable_snapshot', 'no_recovery_source']) {
      expect(classifyDrExecutionAuthorizationError(
        new DrRecoveryAuthorizationDeniedError(code),
      )).toEqual({ status: 404, code });
    }
  });

  it('reports a malformed plan/step configuration as 400 with its own code', () => {
    for (const code of [
      'group_has_no_valid_devices',
      'invalid_recovery_source_reference',
      'invalid_step_config',
    ]) {
      expect(classifyDrExecutionAuthorizationError(
        new DrRecoveryAuthorizationDeniedError(code),
      )).toEqual({ status: 400, code });
    }
  });

  it('returns null for anything else so real faults keep propagating', () => {
    expect(classifyDrExecutionAuthorizationError(new Error('redis is on fire'))).toBeNull();
    expect(classifyDrExecutionAuthorizationError('nope')).toBeNull();
    expect(classifyDrExecutionAuthorizationError(undefined)).toBeNull();
  });
});

describe('DR command steps and stored credentials', () => {
  const CONFIG_ID = '88888888-8888-4888-8888-888888888888';
  const SNAPSHOT_ROW_ID = '77777777-7777-4777-8777-777777777777';

  function execution() {
    return {
      id: EXECUTION_ID,
      planId: PLAN_ID,
      orgId: ORG_ID,
      executionType: 'failover',
      status: 'running',
      startedAt: new Date(),
      completedAt: null,
      initiatedBy: 'user-1',
      results: null,
      createdAt: new Date(),
    } as any;
  }

  function initialResults(): DrExecutionResults {
    return {
      dispatchStatus: 'queued', queuedAt: new Date().toISOString(), groupCount: 1, deviceCount: 1,
      plannedGroups: [], queuedCommands: [], queuedRecoveries: [], failedDispatches: [], groupResults: [],
      activeGroupId: null, haltReason: null,
    };
  }

  function group(commandType: string, payload: Record<string, unknown>) {
    return { ...groupRow(), restoreConfig: { commandType, payload } } as any;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
  });

  // #11856: the editor stored upper-case step types that the allow-list refused.
  // A group with no devices passes the allow-list and halts on the next check,
  // so the halt reason tells the two failures apart without any dispatch mocks.
  describe.each(DR_STEP_TYPES)('step type %s', (stepType) => {
    it.each([
      ['canonical', stepType],
      ['upper-case (stored by the editor)', stepType.toUpperCase()],
      ['lower-case', stepType.toLowerCase()],
    ])('is accepted by dispatch when stored %s', async (_label, stored) => {
      const { results } = await dispatchGroup(
        execution(),
        { ...group(stored, {}), devices: [] },
        initialResults(),
      );
      expect(results.haltReason).not.toMatch(/unsupported command type/);
      expect(results.haltReason).toMatch(/has no assigned devices/);
    });
  });

  describe('step types of hidden features', () => {
    beforeEach(() => {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
    });

    it.each([
      ['vm_instant_boot'],
      ['VM_INSTANT_BOOT'],
      ['vm_restore_from_backup'],
      ['VM_RESTORE_FROM_BACKUP'],
    ])('refuses %s at dispatch and queues nothing while its feature is hidden', async (stored) => {
      const { results, pending } = await dispatchGroup(execution(), group(stored, { snapshotId: 'provider-snap-1' }), initialResults());
      expect(pending).toEqual([]);
      expect(results.failedDispatches).toEqual([
        expect.objectContaining({ groupId: GROUP_ID, error: 'Step type not available on this server' }),
      ]);
      expect(results.dispatchStatus).toBe('failed');
      expect(db.select).not.toHaveBeenCalled();
    });

    it('refuses vm_instant_boot when only the other feature is previewed', async () => {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'backup_vm_restore_new');
      const { results, pending } = await dispatchGroup(execution(), group('vm_instant_boot', {}), initialResults());
      expect(pending).toEqual([]);
      expect(results.failedDispatches[0]?.error).toBe('Step type not available on this server');
    });

    it.each(['hyperv_restore', 'mssql_restore', 'bmr_recover', 'BARE_METAL_REBUILD'])(
      'leaves %s unchanged (passes to the next check)',
      async (stored) => {
        const { results } = await dispatchGroup(execution(), { ...group(stored, {}), devices: [] }, initialResults());
        expect(results.haltReason).toMatch(/has no assigned devices/);
      },
    );

    it('queues vm_restore_from_backup again once backup_vm_restore_new is previewed', async () => {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'backup_vm_restore_new');
      const { results } = await dispatchGroup(execution(), { ...group('vm_restore_from_backup', {}), devices: [] }, initialResults());
      expect(results.haltReason).toMatch(/has no assigned devices/);
    });
  });

  it.each(['file_delete', 'vm-restore', ''])('still refuses an unrecognised step type %j at dispatch', async (stored) => {
    const { results, pending } = await dispatchGroup(execution(), group(stored, {}), initialResults());
    expect(pending).toEqual([]);
    expect(results.dispatchStatus).toBe('failed');
    expect(results.haltReason).toMatch(stored === '' ? /missing a command type|unsupported command type/ : /unsupported command type/);
  });

  it('queues a legacy upper-case step type as the canonical device command (#11856)', async () => {
    vi.mocked(db.select).mockImplementationOnce(() => createQueryChain([{
      id: SNAPSHOT_ROW_ID, snapshotId: 'provider-snap-1', configId: CONFIG_ID, provider: 's3',
    }]) as any);
    const { results, pending } = await dispatchGroup(
      execution(),
      group('HYPERV_RESTORE', { snapshotId: 'provider-snap-1', vmName: 'Recovered VM' }),
      initialResults(),
    );
    expect(results.failedDispatches).toEqual([]);
    expect(pending).toHaveLength(1);
    expect((pending[0] as { commandType: string }).commandType).toBe('hyperv_restore');
  });

  it.each(['hyperv_restore', 'mssql_restore'])('refuses a checkpoint before dispatching %s', async (type) => {
    vi.mocked(db.select).mockImplementationOnce(() => createQueryChain([{
      id: SNAPSHOT_ROW_ID, snapshotId: 'provider-snap-1', configId: CONFIG_ID, provider: 's3', coverageKind: 'seed_checkpoint',
    }]) as any);
    const { results, pending } = await dispatchGroup(
      execution(), group(type, { snapshotId: 'provider-snap-1' }), initialResults(),
    );
    expect(pending).toEqual([]);
    expect(results.failedDispatches[0]?.error).toContain('checkpoint_selective_only');
  });

  it('dispatches a provider-backed restore step with a destination reference resolved from its snapshot', async () => {
    vi.mocked(db.select).mockImplementationOnce(() => createQueryChain([{
      id: SNAPSHOT_ROW_ID,
      snapshotId: 'provider-snap-1',
      configId: CONFIG_ID,
      provider: 's3',
    }]) as any);

    const { results, pending } = await dispatchGroup(
      execution(),
      group('hyperv_restore', {
        snapshotId: 'provider-snap-1',
        vmName: 'Recovered VM',
        provider: 'local',
        providerConfig: { accessKey: 'AKIA-SYNTHETIC', secretKey: 'synthetic-secret-value' },
        providerConfigRef: { configId: '99999999-9999-4999-8999-999999999999', orgId: ORG_ID },
        password: 'synthetic-password',
      }),
      initialResults(),
    );

    expect(results.failedDispatches).toEqual([]);
    // dispatchGroup only records pending work; the agent dispatch happens
    // post-commit (dispatchDrPendingWork) with this exact payload.
    expect(queueCommandForExecutionWithSystemPrecheck).not.toHaveBeenCalled();
    expect(pending).toHaveLength(1);
    const payload = (pending[0] as { payload: Record<string, unknown> }).payload;
    expect(payload).toMatchObject({
      drExecutionId: EXECUTION_ID,
      snapshotId: 'provider-snap-1',
      vmName: 'Recovered VM',
      provider: 's3',
      providerConfigRef: { configId: CONFIG_ID, orgId: ORG_ID },
    });
    expect(payload).not.toHaveProperty('providerConfig');
    expect(payload).not.toHaveProperty('password');
    expect(JSON.stringify(payload)).not.toContain('synthetic');
  });

  it('a queued command carries the ids of its run', async () => {
    vi.mocked(db.select).mockImplementationOnce(() => createQueryChain([{
      id: SNAPSHOT_ROW_ID, snapshotId: 'provider-snap-1', configId: CONFIG_ID, provider: 's3',
    }]) as any);
    const { pending } = await dispatchGroup(
      execution(),
      group('hyperv_restore', {
        snapshotId: 'provider-snap-1', vmName: 'Recovered VM',
        drExecutionId: 'x', drPlanId: 'x', drGroupId: 'x', executionType: 'x', groupName: 'x',
      }),
      initialResults(),
    );
    expect((pending[0] as { payload: Record<string, unknown> }).payload).toMatchObject({
      drExecutionId: EXECUTION_ID, drPlanId: PLAN_ID, drGroupId: GROUP_ID, executionType: 'failover', groupName: 'Tier 1',
      snapshotId: 'provider-snap-1', vmName: 'Recovered VM',
    });
  });

  it('refuses a restore step whose snapshot has no usable attestation, before anything is queued', async () => {
    vi.mocked(db.select).mockImplementationOnce(() => createQueryChain([{
      id: SNAPSHOT_ROW_ID, snapshotId: 'provider-snap-1', configId: CONFIG_ID, provider: 's3',
    }]) as any);
    actorGate.refusal.mockResolvedValueOnce({ code: 'snapshot_integrity_unavailable', message: 'no attestation' });

    const { results, pending } = await dispatchGroup(
      execution(),
      group('hyperv_restore', { snapshotId: 'provider-snap-1', vmName: 'Recovered VM' }),
      initialResults(),
    );

    expect(pending).toEqual([]);
    expect(actorGate.refusal).toHaveBeenCalledWith({
      snapshotDbId: SNAPSHOT_ROW_ID, targetDeviceId: DEVICE_ID, commandType: 'hyperv_restore', actor: 'system',
    });
    expect(results.failedDispatches).toEqual([
      expect.objectContaining({ groupId: GROUP_ID, deviceId: DEVICE_ID, commandType: 'hyperv_restore', error: 'no attestation' }),
    ]);
    expect(results.dispatchStatus).toBe('failed');
  });

  it('fails the device dispatch when the step snapshot has no resolvable destination', async () => {
    vi.mocked(db.select).mockImplementationOnce(() => createQueryChain([]) as any);

    const { results, pending } = await dispatchGroup(
      execution(),
      group('mssql_restore', { snapshotId: 'provider-snap-missing', backupFileName: 'db.bak' }),
      initialResults(),
    );

    expect(pending).toEqual([]);
    expect(queueCommandForExecutionWithSystemPrecheck).not.toHaveBeenCalled();
    expect(results.dispatchStatus).toBe('failed');
    expect(results.failedDispatches).toEqual([
      expect.objectContaining({ groupId: GROUP_ID, deviceId: DEVICE_ID, commandType: 'mssql_restore' }),
    ]);
  });

  it('strips credential-shaped keys from other step payloads without a destination lookup', async () => {
    const { pending } = await dispatchGroup(
      execution(),
      group('vm_restore_from_backup', {
        snapshotId: 'snap-1',
        vmName: 'VM',
        providerConfig: { secretKey: 'synthetic-secret-value' },
        apiKey: 'synthetic-api-key',
      }),
      initialResults(),
    );

    expect(db.select).not.toHaveBeenCalled();
    expect(pending).toHaveLength(1);
    const payload = (pending[0] as { payload: Record<string, unknown> }).payload;
    expect(payload).toMatchObject({ snapshotId: 'snap-1', vmName: 'VM' });
    expect(payload).not.toHaveProperty('providerConfig');
    expect(payload).not.toHaveProperty('apiKey');
  });
});

// A rehearsal sends work to a rebuild host only. Every step type is decided here
// by hand, also a new one.
describe('step types in a rehearsal', () => {
  const REHEARSES: Record<DrStepType, boolean> = {
    vm_restore_from_backup: false,
    vm_instant_boot: false,
    hyperv_restore: false,
    mssql_restore: false,
    bmr_recover: false,
    BARE_METAL_REBUILD: true,
  };
  const REFUSED = DR_STEP_TYPES.filter((type) => !REHEARSES[type]);
  const HOST_ID = '99999999-9999-9999-9999-999999999999';
  const SNAPSHOT_ROW_ID = '77777777-7777-4777-8777-777777777777';
  const planRow = { id: PLAN_ID, orgId: ORG_ID, updatedAt: new Date('2026-08-01T00:00:00.000Z'), status: 'active' };
  /** Reads every group device: no site or device restriction. */
  const AUTH = { principal: { kind: 'user_session' } } as any;

  const step = (commandType: string, over: Record<string, unknown> = {}) => ({
    ...groupRow(),
    restoreConfig: commandType === 'BARE_METAL_REBUILD'
      ? { commandType, rebuildHostDeviceId: HOST_ID }
      : { commandType, payload: { snapshotId: 'snap-1' } },
    ...over,
  }) as any;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    authorizationMocks.capture.mockResolvedValue({ authorizationPrincipalKind: 'user_session' });
    authorizationMocks.authorize.mockResolvedValue({ subject: {}, resources: { resources: [] } });
  });

  it('decides every step type', () => {
    expect(Object.keys(REHEARSES).sort()).toEqual([...DR_STEP_TYPES].sort());
  });

  describe('at start', () => {
    function queueStart(groups: unknown[], plan: Record<string, unknown> = planRow) {
      vi.mocked(db.select)
        .mockImplementationOnce(() => createQueryChain([plan]) as any)
        .mockImplementationOnce(() => createQueryChain(groups as any[]) as any)
        .mockImplementationOnce(() => createQueryChain([]) as any) // no pending or running execution
        .mockImplementation(() => createQueryChain([{ id: SNAPSHOT_ROW_ID, snapshotId: 'snap-1' }]) as any);
      bmrMocks.resolveLatestRestorableSnapshotId.mockResolvedValue(SNAPSHOT_ROW_ID);
      const insert = createInsertChain([{ id: EXECUTION_ID }]);
      vi.mocked(db.insert).mockReturnValue(insert as any);
    }
    const start = (executionType: 'rehearsal' | 'failover' | 'failback', auth: any = AUTH) =>
      createDrExecutionAndEnqueue({ planId: PLAN_ID, orgId: ORG_ID, executionType, auth });
    const refusalOf = async (auth?: any) =>
      classifyDrExecutionAuthorizationError(await start('rehearsal', auth).then(() => null, (error: unknown) => error));

    it.each([...REFUSED, ...REFUSED.map((type) => type.toUpperCase()), 'file_delete', undefined])(
      'refuses %s, names the group and creates no execution', async (type) => {
        queueStart([step(type as string, { name: 'DB tier' })]);
        const refusal = await refusalOf();
        expect(refusal).toMatchObject({ status: 400, code: 'rehearsal_not_supported', groups: ['DB tier'] });
        expect(refusal?.message).toContain('Groups that cannot be rehearsed: DB tier.');
        expect(refusal?.message).toContain('Test those restores separately, or move those groups to a plan of their own.');
        expect(db.insert).not.toHaveBeenCalled();
        expect(enqueueDrExecutionReconcile).not.toHaveBeenCalled();
      },
    );

    it('names only the groups that cannot be rehearsed', async () => {
      queueStart([
        step('BARE_METAL_REBUILD', { name: 'Rebuild tier' }),
        step('hyperv_restore', { id: 'g-2', name: 'VM tier', sequence: 2 }),
        step('mssql_restore', { id: 'g-3', name: 'SQL tier', sequence: 3 }),
      ]);
      expect((await refusalOf())?.groups).toEqual(['VM tier', 'SQL tier']);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('names the group also when its step type belongs to a hidden feature', async () => {
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
      queueStart([step('vm_instant_boot', { name: 'VM tier' })]);
      expect(await refusalOf()).toMatchObject({ code: 'rehearsal_not_supported', groups: ['VM tier'] });
    });

    it('leaves the names out for a caller who cannot read every device of the plan', async () => {
      queueStart([step('hyperv_restore', { name: 'VM tier' })]);
      const refusal = await refusalOf({ principal: { kind: 'user_session' }, allowedSiteIds: [] });
      expect(refusal).toMatchObject({ status: 400, code: 'rehearsal_not_supported', groups: [] });
      expect(refusal?.message).not.toContain('VM tier');
      expect(refusal?.message).toContain('move those groups to a plan of their own');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it.each(DR_STEP_TYPES.filter((type) => REHEARSES[type]))('starts a plan whose groups are all %s', async (type) => {
      queueStart([step(type)]);
      expect((await start('rehearsal'))?.id).toBe(EXECUTION_ID);
      expect(enqueueDrExecutionReconcile).toHaveBeenCalledWith(EXECUTION_ID);
    });

    it.each(DR_STEP_TYPES.flatMap((type) => [['failover', type], ['failback', type]] as const))(
      'a %s still starts with %s', async (executionType, type) => {
        queueStart([step(type)]);
        expect((await start(executionType))?.id).toBe(EXECUTION_ID);
      },
    );

    it.each([['rehearsal', true], ['failover', false], ['failback', false]] as const)(
      'a %s of a rebuild plan authorizes the rebuild host: %s', async (executionType, named) => {
        queueStart([step('BARE_METAL_REBUILD')]);
        await start(executionType);
        const refs = authorizationMocks.authorize.mock.calls[0]![2] as Array<{ id: string }>;
        expect(refs.some(({ id }) => id === HOST_ID)).toBe(named);
      },
    );
  });

  // The check at delivery (drRehearsalDelivery.ts) cancels the command.
  describe('in the results, for a command refused at delivery', () => {
    const COMMAND_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
    const deviceOf = (command: Record<string, unknown>) => {
      const queued = { groupId: GROUP_ID, groupName: 'Tier 1', deviceId: DEVICE_ID, commandId: COMMAND_ID, commandType: 'hyperv_restore', status: 'pending' };
      const [group] = computeGroupResults([step('hyperv_restore')], [queued], [], [],
        new Map([[COMMAND_ID, { id: COMMAND_ID, completedAt: new Date(), ...command } as any]]), new Map());
      return { group: group!.status, ...group!.devices[0]! };
    };

    it('the device and its group fail with the reason', () => {
      expect(deviceOf({ status: 'cancelled', result: { status: 'cancelled', reason: 'rehearsal_not_supported' } }))
        .toMatchObject({ group: 'failed', status: 'failed', error: 'This step type has no rehearsal form' });
    });

    it('a command cancelled for any other reason counts as before', () => {
      expect(deviceOf({ status: 'cancelled', result: { status: 'cancelled', reason: 'requester_inactive' } }))
        .toMatchObject({ group: 'running', status: 'running' });
    });
  });

  describe('at dispatch', () => {
    const execution = (executionType: string) => ({
      id: EXECUTION_ID, planId: PLAN_ID, orgId: ORG_ID, executionType, status: 'running', initiatedBy: 'user-1',
      startedAt: new Date(), completedAt: null, results: null, createdAt: new Date(),
    }) as any;
    const results = (): DrExecutionResults => ({
      dispatchStatus: 'queued', queuedAt: new Date().toISOString(), groupCount: 1, deviceCount: 1,
      plannedGroups: [], queuedCommands: [], queuedRecoveries: [], failedDispatches: [], groupResults: [],
      activeGroupId: null, haltReason: null,
    });

    beforeEach(() => {
      vi.mocked(db.select).mockImplementation(() => createQueryChain([{
        id: SNAPSHOT_ROW_ID, snapshotId: 'snap-1', configId: '88888888-8888-4888-8888-888888888888', provider: 's3',
        osType: 'linux',
      }]) as any);
    });

    // An execution type nobody knows is held to the same list.
    it.each(['rehearsal', 'drill'].flatMap((type) => REFUSED.map((stepType) => [type, stepType] as const)))(
      '%s: %s queues nothing and fails the group', async (executionType, type) => {
        const dispatched = await dispatchGroup(execution(executionType), step(type), results());
        expect(dispatched.pending).toEqual([]);
        expect(bmrMocks.createBareMetalRecovery).not.toHaveBeenCalled();
        expect(dispatched.results.dispatchStatus).toBe('failed');
        expect(dispatched.results.haltReason).toBe('Group Tier 1 cannot run in a rehearsal');
        expect(dispatched.results.failedDispatches).toEqual([
          { groupId: GROUP_ID, groupName: 'Tier 1', commandType: type, error: 'This step type has no rehearsal form' },
        ]);
      },
    );

    it.each(DR_STEP_TYPES.filter((type) => REHEARSES[type]))(
      'rehearsal: %s sends work to the rebuild host only', async (type) => {
        vi.stubEnv('PUBLIC_API_URL', 'https://breeze.example.test');
        bmrMocks.resolveLatestRestorableSnapshot.mockResolvedValue({ id: SNAPSHOT_ROW_ID, platform: 'linux' });
        bmrMocks.createBareMetalRecovery.mockResolvedValue({ row: { id: 'recovery-1', createdAt: new Date() } });
        bmrMocks.mintRecoveryTokenForRecovery.mockResolvedValue({ token: 'one-time' });
        const { pending } = await dispatchGroup(execution('rehearsal'), step(type), results());
        expect(pending).toHaveLength(1);
        expect(pending[0]).toMatchObject({ hostDeviceId: HOST_ID, payload: { identity: 'new' } });
        expect(pending.some((item) => item.kind === 'command')).toBe(false);
      },
    );

    it.each(REFUSED.flatMap((type) => [['failover', type], ['failback', type]] as const))(
      '%s: %s still queues its command', async (executionType, type) => {
        const { pending } = await dispatchGroup(execution(executionType), step(type), results());
        expect(pending).toEqual([expect.objectContaining({ kind: 'command', deviceId: DEVICE_ID, commandType: type })]);
      },
    );
  });
});
