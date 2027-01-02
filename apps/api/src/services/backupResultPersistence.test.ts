import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backupCommandResultSchema } from '../routes/backup/resultSchemas';
import { backupProcessResultSchema } from '../jobs/queueSchemas';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// #3036: the diagnostic re-read runs on a NESTED transaction (a postgres.js
// SAVEPOINT) and MUST issue its query on the `tx` handed to the callback rather
// than the ambient `db` proxy — the ambient proxy resolves to the OUTER
// transaction's sql instance, whose handler records the error in the outer
// scope and reintroduces the exact clobber the savepoint exists to prevent (see
// the file header of dbSavepointErrorIsolation.integration.test.ts, #2189).
//
// So `tx.select` is a DISTINCT spy from `db.select`. That distinction is the
// point: were the implementation to call the ambient `db.select` from inside
// the transaction callback, `txSelect` would go uncalled and the assertions
// below would fail. A shared spy would make that mistake invisible.
const txSelect = vi.hoisted(() => vi.fn());
const txExecute = vi.hoisted(() => vi.fn());

// Work handed to runAfterDbContextExit is held here until the test flushes it,
// standing in for "the outermost transaction has settled". A plain function,
// not a vi.fn, so the suite-wide vi.resetAllMocks() cannot strip it.
const afterContextExitWork = vi.hoisted(() => [] as Array<{ label: string; work: () => unknown }>);
async function flushAfterContextExit(): Promise<void> {
  for (const task of afterContextExitWork.splice(0)) await task.work();
}

vi.mock('../db', () => {
  const dbUpdate = vi.fn();
  const dbInsert = vi.fn();
  return {
    db: {
      update: dbUpdate,
      select: vi.fn(),
      insert: dbInsert,
      delete: vi.fn(),
      // D18 W01: the late-result base fence AND (on its accept path) the
      // main job UPDATE both now run inside this ONE transaction, under the
      // SAME FOR UPDATE lock — so `tx.update` is deliberately the SAME spy
      // as the ambient `db.update` here: every existing test that configures
      // `vi.mocked(db.update)...` for "the main update" keeps working
      // whether that write happens to run through `tx` or the ambient
      // proxy, which is the point (this mock cannot tell, and in real
      // Postgres.js neither can the caller — a nested `tx` still commits
      // through the same connection). `tx.select` stays a DISTINCT spy
      // (txSelect) — that half of the "must go through tx, not the ambient
      // proxy" assertion (#2189) is still meaningful and still tested.
      // `tx.insert` is likewise the SAME spy as `db.insert`: the
      // backup_snapshots INSERT now runs inside its own nested SAVEPOINT
      // transaction (see backupResultPersistence.ts) to isolate a 23505 from
      // the outer request transaction, and every existing test that
      // configures `vi.mocked(db.insert)...` keeps working the same way.
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ execute: txExecute, select: txSelect, update: dbUpdate, insert: dbInsert })),
    },

    runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    runAfterDbContextExit: (label: string, work: () => unknown) => {
      afterContextExitWork.push({ label, work });
    },
    // Commit-only work (#11772 nudge) is held the same way; the tests flush it as "committed".
    runAfterDbContextCommit: (label: string, work: () => unknown) => {
      afterContextExitWork.push({ label, work });
    },
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    withDbTransactionIfHeld: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});

vi.mock('../db/schema', () => ({
  backupSeedSeries: {},
  devices: {id: 'device.id', backupVersion: 'version', orgId: 'orgId'},
  backupJobs: {
    id: 'backupJobs.id',
    orgId: 'backupJobs.orgId',
    status: 'backupJobs.status',
    configId: 'backupJobs.configId',
    backupType: 'backupJobs.backupType',
    backupMode: 'backupJobs.backupMode',
    featureLinkId: 'backupJobs.featureLinkId',
    policyId: 'backupJobs.policyId',
    deviceId: 'backupJobs.deviceId',
    errorLog: 'backupJobs.errorLog',
    baseSnapshotId: 'backupJobs.baseSnapshotId',
    publishLeaseExpiresAt: 'backupJobs.publishLeaseExpiresAt',
    storageIdentity: 'backupJobs.storageIdentity',
  },
  backupSnapshots: {
    id: 'backupSnapshots.id',
    jobId: 'backupSnapshots.jobId',
    deviceId: 'backupSnapshots.deviceId',
    snapshotId: 'backupSnapshots.snapshotId',
    legalHold: 'backupSnapshots.legalHold',
    legalHoldReason: 'backupSnapshots.legalHoldReason',
    isImmutable: 'backupSnapshots.isImmutable',
    immutableUntil: 'backupSnapshots.immutableUntil',
    immutabilityEnforcement: 'backupSnapshots.immutabilityEnforcement',
    requestedImmutabilityEnforcement: 'backupSnapshots.requestedImmutabilityEnforcement',
    immutabilityFallbackReason: 'backupSnapshots.immutabilityFallbackReason',
    encryptionKeyId: 'backupSnapshots.encryptionKeyId',
    storageIdentity: 'backupSnapshots.storageIdentity',
    parentSnapshotId: 'backupSnapshots.parentSnapshotId',
    isIncremental: 'backupSnapshots.isIncremental',
    fileIndexStatus: 'backupSnapshots.fileIndexStatus',
  },
  backupSnapshotRetirements: {
    id: 'backupSnapshotRetirements.id',
    storageIdentity: 'backupSnapshotRetirements.storageIdentity',
    snapshotId: 'backupSnapshotRetirements.snapshotId',
  },
  backupSnapshotFiles: {
    snapshotDbId: 'backupSnapshotFiles.snapshotDbId',
  },
  backupPolicies: {
    id: 'backupPolicies.id',
    legalHold: 'backupPolicies.legalHold',
    legalHoldReason: 'backupPolicies.legalHoldReason',
  },
  backupConfigs: {
    id: 'backupConfigs.id',
    provider: 'backupConfigs.provider',
    providerConfig: 'backupConfigs.providerConfig',
  },
  configPolicyBackupSettings: {
    featureLinkId: 'configPolicyBackupSettings.featureLinkId',
    retention: 'configPolicyBackupSettings.retention',
  },
  IN_FLIGHT_BACKUP_JOB_STATUSES: ['pending', 'running'] as const,
  STALE_BACKUP_REAP_MARKER: '[stale-backup-reaper]',
}));

const captureExceptionMock = vi.fn();
const captureMessageMock = vi.fn();
vi.mock('./sentry', () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...(args as [])),
  captureMessage: (...args: unknown[]) => captureMessageMock(...(args as [])),
}));

const findForeignSnapshotClaimMock = vi.fn();
// Snapshot id reservations are exercised against real Postgres
// (backupStorageWriteSessions / backupSnapshotIdReservations integration
// suites); here no job has a write session unless a test says otherwise.
const allowedSnapshotIdsForJobMock = vi.hoisted(() => vi.fn(async (): Promise<string[] | null> => null));
const loadReservationKeyRootMock = vi.hoisted(() =>
  vi.fn(async (_snapshotId: string): Promise<{ keyLayout: string; keyPrefix: string | null } | null> => null));
vi.mock('./backupSnapshotIdReservations', () => ({
  SNAPSHOT_ID_RESERVATION_CONSTRAINT: 'backup_snapshot_id_reservations_pkey',
  allowedSnapshotIdsForJob: allowedSnapshotIdsForJobMock,
  isReservedToAnotherJob: vi.fn(async () => false),
  loadReservationKeyRoot: loadReservationKeyRootMock,
}));
const createAuditLogMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('./auditService', () => ({ createAuditLog: createAuditLogMock }));

vi.mock('./backupSnapshotOwnership', () => ({
  findForeignSnapshotClaim: (...args: unknown[]) => findForeignSnapshotClaimMock(...(args as [])),
}));

vi.mock('../db/schema/applicationBackup', () => ({
  backupChains: {
    id: 'backupChains.id',
    orgId: 'backupChains.orgId',
    deviceId: 'backupChains.deviceId',
    configId: 'backupChains.configId',
    chainType: 'backupChains.chainType',
    targetName: 'backupChains.targetName',
    targetId: 'backupChains.targetId',
    fullSnapshotId: 'backupChains.fullSnapshotId',
    chainMetadata: 'backupChains.chainMetadata',
  },
}));

vi.mock('../jobs/backupRetention', () => ({
  applyGfsTagsToSnapshot: vi.fn(),
  computeExpiresAt: vi.fn(),
  resolveGfsConfigForJob: vi.fn(),
}));

vi.mock('./backupSnapshotStorage', () => ({
  backupSnapshotManifestKey: (id: string) => `snapshots/${id}/manifest.json`,
  applyBackupSnapshotImmutability: vi.fn(),
  checkBackupProviderCapabilities: vi.fn(),
}));

const enqueueSnapshotFileIndexHydrationMock = vi.hoisted(() => vi.fn());
vi.mock('../jobs/backupSnapshotFileIndexWorker', () => ({
  enqueueSnapshotFileIndexHydration: (...args: unknown[]) => enqueueSnapshotFileIndexHydrationMock(...(args as [])),
}));

const attestAgentResultSnapshotMock = vi.hoisted(() => vi.fn());
const attestLateAgentResultMock = vi.hoisted(() => vi.fn());
const attestedJobIdForSnapshotMock = vi.hoisted(() => vi.fn());
vi.mock('./backupAttestation', async importOriginal => ({
  ...await importOriginal<typeof import('./backupAttestation')>(),
  attestAgentResultSnapshot: (...args: unknown[]) => attestAgentResultSnapshotMock(...(args as [])),
  attestLateAgentResult: (...args: unknown[]) => attestLateAgentResultMock(...(args as [])),
  attestedJobIdForSnapshot: (...args: unknown[]) => attestedJobIdForSnapshotMock(...(args as [])),
}));

const resolveBackupProtectionForDeviceMock = vi.fn();
vi.mock('./featureConfigResolver', () => ({
  resolveBackupConfigForDevice: async () => ({featureLinkId: 'link', configId: 'config',
    settings: {schedule: {frequency: 'weekly', dayOfWeek: 2, time: '05:35', timezone: 'UTC'}}}),
  resolveBackupProtectionForDevice: (...args: unknown[]) =>
    resolveBackupProtectionForDeviceMock(...(args as [])),
}));

import { db } from '../db';
import { backupJobWarning } from '../routes/backup/helpers';
import { readBackupResultPayload } from './backupResultPayload';
import { nudgeConnectionHealth } from './connectionHealth/nudge';
import {
  applyBackupCommandResultToJob,
  markBackupJobFailedIfInFlight,
  __resetBackupPredicateMissDiagnosticGuardForTests,
  sanitizeVssMetadata,
  buildSnapshotLabel,
} from './backupResultPersistence';
import {
  applyGfsTagsToSnapshot,
  computeExpiresAt,
  resolveGfsConfigForJob,
} from '../jobs/backupRetention';
import { applyBackupSnapshotImmutability } from './backupSnapshotStorage';
import { checkBackupProviderCapabilities } from './backupSnapshotStorage';
import { setBackupMetricsRecorder } from './backupMetrics';

function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'where', 'limit', 'for', 'returning', 'values', 'set']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

/** The JSON a write puts on the job, next to what it keeps of the stored one. */
const writtenResult = (value: SQL): Record<string, unknown> =>
  JSON.parse(new PgDialect().sqlToQuery(value).params.at(-1) as string);

describe('backup result persistence', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resolveBackupProtectionForDeviceMock.mockReset();
    // D18 W01: the late-result base fence opens its own db.transaction on
    // EVERY agent+success call, before the main job UPDATE — give tx.select
    // a harmless empty-row default so tests that do not care about the fence
    // (the overwhelming majority) do not have to know it exists. Tests that
    // DO care push their own mockReturnValueOnce ahead of this default.
    vi.mocked(txSelect).mockReturnValue(chainMock([]) as any);
    // No restore point is recorded yet, unless a test says so.
    vi.mocked(db.select).mockReturnValue(chainMock([]) as any);
    afterContextExitWork.length = 0;
    // The diagnostic-failure capture is one-shot per process (#3036); without
    // this the "captures once" assertion would depend on test ordering.
    __resetBackupPredicateMissDiagnosticGuardForTests();
    findForeignSnapshotClaimMock.mockResolvedValue(null);
  });

  it('rejects a claimed full fallback that still references a parent', async () => {
    const echoes = {seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0};
    const job = {...echoes, id: 'job-1', orgId: 'org-1', status: 'running', seedSliceKind: 'seed', baseSnapshotId: 'base'};
    txSelect.mockReturnValueOnce(chainMock([job]));
    const write = chainMock([job]);
    vi.mocked(db.update).mockReturnValue(write as any);
    vi.mocked(db.select).mockReturnValue(chainMock([]) as any);
    vi.mocked(db.insert).mockReturnValue(chainMock([]) as any);
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result: {...echoes, seedStopReason: 'base_unavailable', snapshot: {id: 'snap', baseSnapshotId: 'base'}},
    });
    expect(write.set).toHaveBeenCalledWith(expect.objectContaining({status: 'failed', errorLog: 'seed_result_mismatch'}));
    expect(db.insert).not.toHaveBeenCalled();
  });

  it.each([true, false])('preserves a reaped seed failure on a late empty result (live lease %s)', async live => {
    const stamp = {seedSeriesId: '00000000-0000-4000-8000-000000000001', seedOrdinal: 1, seedBaseEpoch: 0};
    txSelect.mockReturnValueOnce(chainMock([{
      ...stamp, seedSliceKind: 'seed', status: 'failed', errorLog: '[stale-backup-reaper] reaped: no progress',
      publishLeaseExpiresAt: new Date(Date.now() + (live ? 60000 : -60000)),
    }]));
    vi.mocked(db.update).mockReturnValue(chainMock([]) as any);
    const outcome = await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result: {...stamp, seedStopReason: 'slice_time'},
    });
    expect(db.update).not.toHaveBeenCalled();
    expect(outcome.applied).toBe(false);
  });

  it.each([
    ['inline or queued malformed success', true, undefined, {}],
    ['queue schema rejection', false, undefined, {}],
    ['malformed command result', undefined, undefined, {}],
    ['failure with a snapshot id', true, 'failed', {snapshotId: 'snap'}],
    ['failure with a nested snapshot id', true, 'failed', {snapshot: {id: 'snap'}}],
    ['failure without a verified dispatch', undefined, 'failed', {}],
  ] as const)('preserves the base lease for %s', async (_, verified, agentStatus, result) => {
    const write = chainMock([{id: 'job-1', orgId: 'org-1'}]);
    vi.mocked(db.update).mockReturnValue(write as any);
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'failed',
      agentStatus, dispatchExpectationVerified: verified, result: {...result, error: 'Backup failed'},
    });
    expect(write.set.mock.calls[0][0]).not.toHaveProperty('publishLeaseExpiresAt');
  });

  it('rejects a late success after an agent failure released its lease', async () => {
    const write = chainMock([{id: 'job-1', orgId: 'org-1'}]);
    vi.mocked(db.update).mockReturnValueOnce(write as any);
    const job = {jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', dispatchExpectationVerified: true};
    await applyBackupCommandResultToJob({...job, resultStatus: 'failed', agentStatus: 'failed',
      result: {error: 'Stopped'}});
    const failed = write.set.mock.calls[0][0];
    expect(failed).toMatchObject({status: 'failed', publishLeaseExpiresAt: null});
    txSelect.mockReturnValueOnce(chainMock([{...job, ...failed}]));
    const late = chainMock([]);
    vi.mocked(db.update).mockReturnValueOnce(late as any);
    const outcome = await applyBackupCommandResultToJob({...job, resultStatus: 'completed', result: {snapshotId: 'late'}});
    expect(JSON.stringify(late.where.mock.calls[0][0])).toContain('[stale-backup-reaper]');
    expect(outcome.applied).toBe(false);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('keeps a failed stop with a snapshot out of the empty slice branch', async () => {
    const write = chainMock([{id: 'job-1', orgId: 'org-1'}]);
    vi.mocked(db.update).mockReturnValue(write as any);
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'failed',
      result: {seedSeriesId: '00000000-0000-4000-8000-000000000001', seedOrdinal: 1, seedBaseEpoch: 0,
        seedStopReason: 'stop_requested', snapshotId: 'snap'},
    });
    expect(write.set.mock.calls[0][0]).not.toHaveProperty('publishLeaseExpiresAt');
    const {params} = new PgDialect().sqlToQuery(write.set.mock.calls[0][0].seedResult);
    expect(params).toContainEqual(expect.stringContaining('stop_requested'));
    expect(params).not.toContainEqual(expect.stringContaining('emptySlice'));
  });

  it('ends a validated empty job like a deferral without inserting a snapshot', async () => {
    const echoes = {seedSeriesId: '00000000-0000-4000-8000-000000000001', seedOrdinal: 1, seedBaseEpoch: 0};
    txSelect.mockReturnValueOnce(chainMock([{...echoes, status: 'running', seedSliceKind: 'seed'}]));
    const write = chainMock([{id: 'job-1', orgId: 'org-1'}]);
    vi.mocked(db.update).mockReturnValue(write as any);
    const result = {...echoes, seedStopReason: 'slice_time' as const};
    const outcome = await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', result,
    });
    expect(write.set).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed', publishLeaseExpiresAt: null, errorLog: 'seed_empty_slice', seedResult: {...result, emptySlice: true},
    }));
    expect(outcome.snapshotDbId).toBeNull();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['seed_result_missing', { id: 'job-1', status: 'completed', snapshotId: 'snap',
      warning: 'backup result exceeded the 4934464 byte server result budget and was reduced to a terminal status; detail was dropped' }],
    ['seed_result_mismatch', { snapshotId: 'snap', seedCoverageKind: 'seed_checkpoint' as const,
      seedSeriesId: '00000000-0000-4000-8000-000000000001', seedOrdinal: 2, seedBaseEpoch: 0 }],
  ] as const)('fails a stamped success closed with %s before snapshot insertion', async (reason, result) => {
    txSelect.mockReturnValueOnce(chainMock([{ status: 'running', seedOrdinal: 1, seedSliceKind: 'seed',
      seedSeriesId: '00000000-0000-4000-8000-000000000001', seedBaseEpoch: 0 }]));
    const write = chainMock([{id: 'job-1', orgId: 'org-1'}]);
    vi.mocked(db.update).mockReturnValue(write as any);
    vi.mocked(db.select).mockReturnValue(chainMock([]) as any);
    vi.mocked(db.insert).mockReturnValue(chainMock([]) as any);
    const outcome = await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', result,
    });
    expect(write.set).toHaveBeenCalledWith(expect.objectContaining({status: 'failed', errorLog: reason}));
    expect(outcome.snapshotDbId).toBeNull();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('ignores stale backup job results when the job is no longer in flight', async () => {
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([]),
        }),
      }),
    } as any);
    // D18 W01: the late-result base fence's own db.transaction runs FIRST
    // (source defaults 'agent', resultStatus is 'completed') — its select is
    // keyed on `status`/`errorLog`, not `deviceId`/`orgId`/`status` (the
    // #3036 diagnostic's shape), so this queued value is for the fence, not
    // the diagnostic; 'cancelled' is not 'failed', so the fence is a no-op.
    vi.mocked(txSelect).mockReturnValueOnce(chainMock([{ status: 'cancelled', errorLog: null }]) as any);
    // #3036 diagnostic re-read: the job exists and belongs to the reporting
    // device, so the status guard is what rejected it — the routine case.
    vi.mocked(txSelect).mockReturnValueOnce(
      chainMock([{ deviceId: 'device-1', orgId: 'org-1', status: 'cancelled' }]) as any
    );

    const result = await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: {
        snapshotId: 'provider-snap-1',
        filesBackedUp: 4,
      },
    });

    expect(result).toEqual({
      applied: false,
      snapshotDbId: null,
      providerSnapshotId: 'provider-snap-1',
    });
    expect(db.insert).not.toHaveBeenCalled();
    // The pre-existing orphan warning fires (a completed result with a snapshot
    // id was dropped); the device-mismatch report must NOT, or every ordinary
    // stale result would page someone.
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect((captureExceptionMock.mock.calls[0]![0] as Error).message).not.toContain(
      'belongs to device'
    );
  });

  describe('#3036 tenant scoping of the job UPDATE', () => {
    /** Capture the `and(...)` predicate handed to the job UPDATE's .where(). */
    function updateChainCapturingWhere(returned: unknown[]) {
      const where = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue(returned),
      });
      return {
        where,
        chain: { set: vi.fn().mockReturnValue({ where }) } as any,
      };
    }

    it('binds the reporting device into the job UPDATE predicate', async () => {
      const { where, chain } = updateChainCapturingWhere([]);
      vi.mocked(db.update).mockReturnValue(chain);
      vi.mocked(txSelect).mockReturnValueOnce(
      chainMock([{ deviceId: 'device-1', orgId: 'org-1', status: 'cancelled' }]) as any
      );

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'failed',
        result: { error: 'boom' },
      });

      // The schema mock stringifies columns, so the compiled predicate carries
      // both the id and the device_id column references and both bound values.
      const predicate = JSON.stringify(where.mock.calls[0]![0]);
      expect(predicate).toContain('backupJobs.deviceId');
      expect(predicate).toContain('device-1');
      expect(predicate).toContain('job-1');
      // org_id is deliberately NOT bound — it is mutable (moveOrg) and binding
      // a stale value would silently drop a real backup result.
      expect(predicate).not.toContain('backupJobs.orgId');
    });

    it('reports a device mismatch loudly instead of dropping the result silently', async () => {
      vi.mocked(db.update).mockReturnValue(
        updateChainCapturingWhere([]).chain
      );
      vi.mocked(txSelect).mockReturnValueOnce(
      chainMock([{ deviceId: 'other-device', orgId: 'other-org', status: 'running' }]) as any
      );

      const result = await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'failed',
        result: { error: 'boom' },
      });

      expect(result.applied).toBe(false);
      const messages = captureExceptionMock.mock.calls.map(
        (call) => (call[0] as Error).message
      );
      expect(messages.some((m) => m.includes('belongs to device other-device'))).toBe(true);
    });

    it('reports an absent or invisible job at warning level, not as an error', async () => {
      vi.mocked(db.update).mockReturnValue(
        updateChainCapturingWhere([]).chain
      );
      vi.mocked(txSelect).mockReturnValueOnce(chainMock([]) as any);

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'failed',
        result: { error: 'boom' },
      });

      // Deliberately captureMessage/'warning', not captureException: deleting a
      // device (or erasing an org) with a result still in the BullMQ queue
      // reaches here legitimately, and BullMQ retries would multiply it. Filing
      // that as an error would bury a real cross-tenant miss.
      const messages = captureMessageMock.mock.calls.map((call) => call[0] as string);
      expect(messages.some((m) => m.includes('matched no job row'))).toBe(true);
      expect(captureMessageMock.mock.calls[0]![1]).toMatchObject({
        eventCode: 'backup_result_job_not_found',
      });
      expect(captureExceptionMock).not.toHaveBeenCalled();
    });

    it.each(['cancelled', 'failed'])('warns when a late failure reaches a %s job', async status => {
      // The pre-existing orphan branch only fires for `isSuccessResult &&
      // providerSnapshotId`, and backupWorker.processResults discards this
      // function's return value and logs "result processed" either way — so
      // without this line a dropped failed result has NO trace anywhere.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(db.update).mockReturnValue(
        updateChainCapturingWhere([]).chain
      );
      vi.mocked(txSelect).mockReturnValueOnce(
      chainMock([{ deviceId: 'device-1', orgId: 'org-1', status }]) as any
      );

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'failed',
        result: { error: 'boom' },
      });

      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.some((l) => l.includes('job-1') && l.includes(`already has status "${status}"`))).toBe(true);
      expect(lines).toContainEqual(expect.stringContaining(
        `the job already has status "${status}". Breeze kept the recorded status.`
      ));
      expect(captureExceptionMock).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('runs the diagnostic re-read on a nested transaction (savepoint), not the ambient proxy', async () => {
      // Load-bearing (#2189): every caller runs inside a postgres.js `sql.begin`
      // scope, where a statement failing on the ambient proxy both aborts the
      // outer transaction and is re-thrown at commit — a bare try/catch cannot
      // prevent either. The savepoint gives the re-read its own error scope,
      // but ONLY if the query goes through the callback's `tx`: issuing it on
      // the ambient `db` proxy from inside the callback still records the error
      // in the outer scope and reintroduces the clobber. Assert both halves.
      vi.mocked(db.update).mockReturnValue(
        updateChainCapturingWhere([]).chain
      );
      vi.mocked(txSelect).mockReturnValueOnce(chainMock([]) as any);

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'failed',
        result: { error: 'boom' },
      });

      expect(db.transaction).toHaveBeenCalledTimes(1);
      // The re-read went through the tx…
      expect(txSelect).toHaveBeenCalledTimes(1);
      // …and NOT through the ambient proxy. This is the assertion that fails if
      // someone "simplifies" the body back to `db.select` inside the callback.
      expect(db.select).not.toHaveBeenCalled();
    });

    it('does not let a failing diagnostic re-read mask the dropped result', async () => {
      vi.mocked(db.update).mockReturnValue(
        updateChainCapturingWhere([]).chain
      );
      vi.mocked(txSelect).mockImplementationOnce(() => {
        throw new Error('db down');
      });

      const result = await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'failed',
        result: { error: 'boom' },
      });

      expect(result).toEqual({
        applied: false,
        snapshotDbId: null,
        providerSnapshotId: null,
      });
      // A diagnostic that fails every time (column rename, statement timeout)
      // must not be invisible.
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
      expect((captureExceptionMock.mock.calls[0]![0] as Error).message).toContain('db down');
    });

    it('captures a persistently failing diagnostic ONCE, not once per dropped result', async () => {
      // The condition that breaks the re-read breaks it for every result, and
      // BullMQ retries multiply that. Logs stay complete; Sentry gets one.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(db.update).mockReturnValue(
        updateChainCapturingWhere([]).chain
      );
      vi.mocked(txSelect).mockImplementation(() => {
        throw new Error('db down');
      });

      for (let i = 0; i < 3; i += 1) {
        await applyBackupCommandResultToJob({
          jobId: `job-${i}`,
          orgId: 'org-1',
          deviceId: 'device-1',
          resultStatus: 'failed',
          result: { error: 'boom' },
        });
      }

      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
      // …but every occurrence is still in the logs.
      expect(
        warn.mock.calls.filter((call) => String(call[0]).includes('Could not diagnose'))
      ).toHaveLength(3);
      warn.mockRestore();
    });

    it('stamps the snapshot with the job row org, not a stale caller org', async () => {
      // The device moved organizations while this result was in the queue, so
      // the caller's orgId points at the FORMER org. The write must still land
      // (no silent no-op) and the snapshot must be attributed to the job row's
      // current owner — otherwise it is a cross-tenant restore point.
      vi.mocked(db.update)
        .mockReturnValueOnce(
          chainMock([
            { id: 'job-1', orgId: 'org-new', configId: 'config-1', backupType: 'file', backupMode: 'file' },
          ]) as any
        )
        .mockReturnValue(chainMock([]) as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([]) as any)
        .mockReturnValueOnce(
          chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any
        );
      vi.mocked(db.insert).mockReturnValueOnce(
        chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any
      );
      vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
      vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
      vi.mocked(computeExpiresAt).mockReturnValue(null);
      resolveBackupProtectionForDeviceMock.mockResolvedValue(null);

      const result = await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-old',
        deviceId: 'device-1',
        resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 4 },
      });

      expect(result.applied).toBe(true);
      expect(result.snapshotDbId).toBe('snapshot-db-1');
      const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
      expect(insertValues).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: 'org-new', deviceId: 'device-1' })
      );
      // Warning level, not error: an org move is a supported admin action, and
      // a bulk move with several in-flight jobs emits one of these per job.
      const messages = captureMessageMock.mock.calls.map((call) => call[0] as string);
      expect(messages.some((m) => m.includes('belongs to org org-new'))).toBe(true);
      expect(messages.some((m) => m.includes('never this job'))).toBe(true);
    });
  });

  describe('snapshot timestamp clamping', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    function arrange(jobCreatedAt: Date, coverageKind: string | null = null, seedSliceKind: string | null = null) {
      vi.mocked(db.update)
        .mockReturnValueOnce(chainMock([{
          id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', createdAt: jobCreatedAt, seedSliceKind,
        }]) as any)
        .mockReturnValue(chainMock([]) as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([]) as any)
        .mockReturnValueOnce(chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any);
      vi.mocked(db.insert).mockReturnValueOnce(
        chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1', coverageKind }]) as any
      );
      vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
      vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
      vi.mocked(computeExpiresAt).mockReturnValue(null);
      resolveBackupProtectionForDeviceMock.mockResolvedValue(null);
    }

    it.each(['off', 'on'])('ordinary backup without capability keeps snapshot accounting (flag %s)', async (flag) => {
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', flag);
      try {
        arrange(new Date());
        const outcome = await applyBackupCommandResultToJob({
          jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', agentStatus: 'partial',
          result: { snapshotId: 'provider-snap-1', filesBackedUp: 2, bytesBackedUp: 18, errorCount: 1 },
        });
        expect(outcome).toStrictEqual({ applied: true, snapshotDbId: 'snapshot-db-1', providerSnapshotId: 'provider-snap-1' });
        const job = vi.mocked(db.update).mock.results[0]!.value.set.mock.calls[0][0];
        expect(job).toMatchObject({ status: 'partial', fileCount: 2, totalSize: 18, transferredSize: 18, errorCount: 1 });
        expect(new PgDialect().sqlToQuery(job.seedResult).sql).toContain("- 'seedPhase'");
        const snapshot = vi.mocked(db.insert).mock.results[0]!.value.values.mock.calls[0][0];
        expect(snapshot).not.toHaveProperty('coverageKind');
        expect(applyGfsTagsToSnapshot).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each(['completed', 'completed_with_errors', 'partial'])('keeps GFS and expiry for %s', async (agentStatus) => {
      arrange(new Date());
      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', agentStatus,
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 1 },
      });
      expect(applyGfsTagsToSnapshot).toHaveBeenCalledOnce();
      expect(computeExpiresAt).toHaveBeenCalledOnce();
    });

    it.each([
      ['seed', 'seed_checkpoint', 0],
      ['reconcile', 'seed_checkpoint', 0],
      ['reconcile', 'selection_complete', 1],
      [null, 'seed_checkpoint', 1],
    ] as const)('applies GFS on first insert according to stamp %s and coverage %s', async (stamp, seedCoverageKind, calls) => {
      arrange(new Date(), null, stamp);
      const result = { snapshotId: 'provider-snap-1', filesBackedUp: 1, seedCoverageKind };
      const outcome = await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', result,
      });
      expect(outcome.snapshotDbId).toBe('snapshot-db-1');
      expect(applyGfsTagsToSnapshot).toHaveBeenCalledTimes(calls);
      expect(computeExpiresAt).toHaveBeenCalledTimes(calls);
    });

    it('skips GFS and expiry for the persisted checkpoint', async () => {
      arrange(new Date(), 'seed_checkpoint');
      const outcome = await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 1 },
      });
      expect(outcome.snapshotDbId).toBe('snapshot-db-1');
      expect(applyGfsTagsToSnapshot).not.toHaveBeenCalled();
      expect(computeExpiresAt).not.toHaveBeenCalled();
    });

    it('clamps a far-future agent-reported timestamp to server receipt time (retention-evasion guard)', async () => {
      arrange(new Date('2026-05-01T00:00:00.000Z'));

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'completed',
        result: {
          snapshotId: 'provider-snap-1',
          filesBackedUp: 1,
          snapshot: { id: 'provider-snap-1', timestamp: '2099-01-01T00:00:00.000Z' },
        },
      });

      const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
      const written = (insertValues as any).mock.calls[0][0];
      expect(written.timestamp.getTime()).toBeLessThanOrEqual(new Date('2026-06-01T00:00:00.000Z').getTime() + 5 * 60 * 1000);
      expect(written.timestamp.getFullYear()).toBe(2026);
    });

    it('clamps a far-past agent-reported timestamp to the job creation floor', async () => {
      arrange(new Date('2026-05-31T12:00:00.000Z'));

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'completed',
        result: {
          snapshotId: 'provider-snap-1',
          filesBackedUp: 1,
          snapshot: { id: 'provider-snap-1', timestamp: '1990-01-01T00:00:00.000Z' },
        },
      });

      const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
      const written = (insertValues as any).mock.calls[0][0];
      expect(written.timestamp.getTime()).toBeGreaterThanOrEqual(new Date('2026-05-31T12:00:00.000Z').getTime() - 5 * 60 * 1000);
    });

    it('keeps an honest, in-window agent-reported timestamp unchanged', async () => {
      arrange(new Date('2026-05-31T12:00:00.000Z'));

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'completed',
        result: {
          snapshotId: 'provider-snap-1',
          filesBackedUp: 1,
          snapshot: { id: 'provider-snap-1', timestamp: '2026-05-31T23:00:00.000Z' },
        },
      });

      const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
      const written = (insertValues as any).mock.calls[0][0];
      expect(written.timestamp.toISOString()).toBe('2026-05-31T23:00:00.000Z');
    });
  });

  it('marks a backup job failed only while it is still pending or running', async () => {
    const returning = vi.fn().mockResolvedValueOnce([{ id: 'job-1' }]).mockResolvedValueOnce([]);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning,
        }),
      }),
    } as any);

    await expect(markBackupJobFailedIfInFlight('job-1', 'boom')).resolves.toBe(true);
    await expect(markBackupJobFailedIfInFlight('job-1', 'boom')).resolves.toBe(false);
    expect(vi.mocked(db.update).mock.results[0]!.value.set.mock.calls[0][0].seedResult).toBeDefined();
  });

  it('stamps snapshot protection settings from the winning backup feature link', async () => {
    resolveBackupProtectionForDeviceMock.mockResolvedValueOnce({
      legalHold: true,
      legalHoldReason: 'Regulatory hold',
      immutabilityMode: 'application',
      immutableDays: 45,
      sourceFeatureLinkIds: ['feature-1'],
    });
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{
      id: 'snapshot-db-1',
      jobId: 'job-1',
      snapshotId: 'provider-snap-1',
    }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);
    vi.mocked(checkBackupProviderCapabilities).mockResolvedValue({
      objectLock: {
        supported: true,
        error: null,
      },
    });

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: {
        snapshotId: 'provider-snap-1',
        filesBackedUp: 4,
        metadata: {
          encryptionKeyId: '11111111-1111-4111-8111-111111111111',
        },
      },
    });

    const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
      encryptionKeyId: '11111111-1111-4111-8111-111111111111',
    }));

    expect(db.update).toHaveBeenNthCalledWith(2, expect.anything());
    const protectionSet = vi.mocked(db.update).mock.results[1]?.value?.set;
    expect(protectionSet).toHaveBeenCalledWith(expect.objectContaining({
      legalHold: true,
      legalHoldReason: 'Regulatory hold',
      isImmutable: true,
      immutabilityEnforcement: 'application',
      requestedImmutabilityEnforcement: 'application',
      immutabilityFallbackReason: null,
      immutableUntil: expect.any(Date),
      metadata: expect.objectContaining({
        snapshotProtection: expect.objectContaining({
          legalHoldSource: 'policy',
        }),
      }),
    }));
  });

  it('labels a system_image snapshot and persists its system-state manifest + hardware profile', async () => {
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: null, backupMode: 'system_image' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{
      id: 'snapshot-db-1',
      jobId: 'job-1',
      snapshotId: 'provider-snap-1',
    }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);

    const manifest = {
      platform: 'windows',
      osVersion: 'Microsoft Windows [Version 10.0.20348.169]',
      hostname: 'WIN-TEST',
      artifacts: [{ name: 'registry_SYSTEM', category: 'registry', path: 'registry/SYSTEM', sizeBytes: 100 }],
      hardwareProfile: { cpuModel: 'Xeon', cpuCores: 4, totalMemoryMB: 8192 },
    };

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: {
        snapshotId: 'provider-snap-1',
        filesBackedUp: 13,
        // backup_run for system_image carries no backupType — it must be
        // derived from the job's backup_mode, not defaulted to 'file'.
        systemStateManifest: manifest,
      } as any,
    });

    const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
      backupType: 'system_image',
      systemStateManifest: manifest,
      hardwareProfile: manifest.hardwareProfile,
    }));
  });

  it('persists layoutManifest and the bare-metal verdict on the snapshot row', async () => {
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: null, backupMode: 'system_image' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);

    const layoutManifest = { schemaVersion: 1, platform: 'linux', bootMode: 'uefi', disks: [] };
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 1, layoutManifest, bareMetal: { restorable: false, reasons: ['boot mode is BIOS/MBR; only UEFI with GPT is supported'] } } as any,
    });
    const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
      layoutManifest,
      bareMetalRestorable: false,
      bareMetalReasons: ['boot mode is BIOS/MBR; only UEFI with GPT is supported'],
    }));
  });

  it('leaves the bare-metal verdict NULL (unknown) when the result carries none', async () => {
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: null, backupMode: 'file' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);

    await applyBackupCommandResultToJob({ jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', result: { snapshotId: 'provider-snap-1', filesBackedUp: 1 } as any });
    const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ layoutManifest: null, bareMetalRestorable: null, bareMetalReasons: null }));
  });

  it('does not mislabel a file backup: no backupType, non-system_image mode → file', async () => {
    // Regression guard: the system_image derivation must not leak onto file
    // jobs. A file backup_run sends no backupType and backupMode='file', so the
    // snapshot must fall through to 'file' (and carry no manifest).
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: null, backupMode: 'file' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 5 } as any,
    });

    const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
      backupType: 'file',
      systemStateManifest: null,
      hardwareProfile: null,
    }));
  });

  // SEC follow-up: a terminal result naming a snapshot id another device (or,
  // on a bucket shared across orgs, another org) already claims must not be
  // adopted — neither onto the job row nor into a new backup_snapshots row —
  // even though the result itself is a genuine completion.
  it('refuses a terminal result whose snapshot id is already claimed by another device', async () => {
    findForeignSnapshotClaimMock.mockResolvedValue({
      ownerDeviceId: 'device-2',
      ownerOrgId: 'org-1',
      crossOrg: false,
    });
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: null, backupMode: 'file' }]) as any);

    const result = await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 5 } as any,
    });

    expect(result).toEqual({
      applied: true,
      snapshotDbId: null,
      providerSnapshotId: 'provider-snap-1',
    });
    // The job row's own UPDATE must not carry the foreign-claimed snapshot id.
    const jobUpdateSet = vi.mocked(db.update).mock.results[0]?.value?.set;
    expect(jobUpdateSet).toHaveBeenCalledWith(
      expect.not.objectContaining({ snapshotId: expect.anything() })
    );
    // No backup_snapshots row is created for the foreign-claimed id.
    expect(db.insert).not.toHaveBeenCalled();
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('already claimed by device device-2') })
    );
  });

  // The app-layer findForeignSnapshotClaim check runs under this request's own org-scoped
  // RLS context and cannot see a different org's row, so it cannot be the
  // cross-org guarantee on its own — findForeignSnapshotClaim correctly
  // returns null here (nothing visible), and the DB-level
  // `backup_snapshots_storage_identity_snapshot_id_uq` unique constraint is
  // what actually refuses the write, surfaced as a 23505 on the INSERT.
  it('refuses to create a backup_snapshots row when the INSERT loses the DB-level cross-org unique-index race', async () => {
    findForeignSnapshotClaimMock.mockResolvedValue(null);
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: null, backupMode: 'file', storageIdentity: 'shared-bucket' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any) // existingSnapshot: nothing visible to this org
      .mockReturnValueOnce(chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any);
    const uniqueViolation = Object.assign(
      new Error('duplicate key value violates unique constraint "backup_snapshots_storage_identity_snapshot_id_uq"'),
      { code: '23505', constraint_name: 'backup_snapshots_storage_identity_snapshot_id_uq' },
    );
    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn().mockReturnValue({ returning: vi.fn().mockRejectedValue(uniqueViolation) }),
    } as any);

    const result = await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 5 } as any,
    });

    expect(result).toEqual({
      applied: true,
      snapshotDbId: null,
      providerSnapshotId: 'provider-snap-1',
    });
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('already claimed by another organization') })
    );
    // The generic "concurrent delete" anomaly warning must NOT also fire —
    // this was a deliberate refusal, not data loss.
    expect(captureExceptionMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('no backup_snapshots row was written') })
    );
  });

  it('honors an explicit result.backupType over the mode-derived value', async () => {
    // mssql/hyperv send an explicit backupType; it must win over derivation.
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: null, backupMode: 'mssql' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 1, backupType: 'database' } as any,
    });

    const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ backupType: 'database' }));
  });

  it('applies provider immutability when the winning feature link requests it', async () => {
    resolveBackupProtectionForDeviceMock.mockResolvedValueOnce({
      legalHold: false,
      legalHoldReason: null,
      immutabilityMode: 'provider',
      immutableDays: 14,
      sourceFeatureLinkIds: ['feature-1'],
    });
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any)
      .mockReturnValueOnce(chainMock([{
        provider: 's3',
        providerConfig: { bucket: 'backups', region: 'us-east-1' },
      }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{
      id: 'snapshot-db-1',
      jobId: 'job-1',
      snapshotId: 'provider-snap-1',
    }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);
    vi.mocked(checkBackupProviderCapabilities).mockResolvedValue({
      objectLock: {
        supported: true,
        error: null,
      },
    });
    vi.mocked(applyBackupSnapshotImmutability).mockResolvedValue({
      enforcement: 'provider',
      objectCount: 3,
    });

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: {
        snapshotId: 'provider-snap-1',
        filesBackedUp: 4,
      },
    });

    expect(applyBackupSnapshotImmutability).toHaveBeenCalledWith(expect.objectContaining({
      provider: 's3',
      snapshotId: 'provider-snap-1',
      retainUntil: expect.any(Date),
    }));
    const protectionSet = vi.mocked(db.update).mock.results[1]?.value?.set;
    expect(protectionSet).toHaveBeenCalledWith(expect.objectContaining({
      isImmutable: true,
      immutabilityEnforcement: 'provider',
      requestedImmutabilityEnforcement: 'provider',
      immutabilityFallbackReason: null,
      immutableUntil: expect.any(Date),
    }));
  });

  it('falls back to application immutability when provider locking fails', async () => {
    resolveBackupProtectionForDeviceMock.mockResolvedValueOnce({
      legalHold: false,
      legalHoldReason: null,
      immutabilityMode: 'provider',
      immutableDays: 30,
      sourceFeatureLinkIds: ['feature-1'],
    });
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any)
      .mockReturnValueOnce(chainMock([{
        provider: 's3',
        providerConfig: { bucket: 'backups', region: 'us-east-1' },
      }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{
      id: 'snapshot-db-1',
      jobId: 'job-1',
      snapshotId: 'provider-snap-1',
    }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);
    vi.mocked(checkBackupProviderCapabilities).mockResolvedValue({
      objectLock: {
        supported: true,
        error: null,
      },
    });
    vi.mocked(applyBackupSnapshotImmutability).mockRejectedValue(new Error('Object lock unavailable'));

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: {
        snapshotId: 'provider-snap-1',
        filesBackedUp: 4,
      },
    });

    const protectionSet = vi.mocked(db.update).mock.results[1]?.value?.set;
    expect(protectionSet).toHaveBeenCalledWith(expect.objectContaining({
      isImmutable: true,
      immutabilityEnforcement: 'application',
      requestedImmutabilityEnforcement: 'provider',
      immutabilityFallbackReason: 'Object lock unavailable',
      immutableUntil: expect.any(Date),
    }));
  });

  it('falls back immediately when the runtime capability re-check fails', async () => {
    resolveBackupProtectionForDeviceMock.mockResolvedValueOnce({
      legalHold: false,
      legalHoldReason: null,
      immutabilityMode: 'provider',
      immutableDays: 30,
      sourceFeatureLinkIds: ['feature-1'],
    });
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any)
      .mockReturnValueOnce(chainMock([{
        provider: 's3',
        providerConfig: { bucket: 'backups', region: 'us-east-1' },
      }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{
      id: 'snapshot-db-1',
      jobId: 'job-1',
      snapshotId: 'provider-snap-1',
    }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);
    vi.mocked(checkBackupProviderCapabilities).mockResolvedValue({
      objectLock: {
        supported: false,
        error: 'Bucket object lock no longer enabled',
      },
    });

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: {
        snapshotId: 'provider-snap-1',
        filesBackedUp: 4,
      },
    });

    expect(applyBackupSnapshotImmutability).not.toHaveBeenCalled();
    const protectionSet = vi.mocked(db.update).mock.results[1]?.value?.set;
    expect(protectionSet).toHaveBeenCalledWith(expect.objectContaining({
      isImmutable: true,
      immutabilityEnforcement: 'application',
      requestedImmutabilityEnforcement: 'provider',
      immutabilityFallbackReason: 'Bucket object lock no longer enabled',
      immutableUntil: expect.any(Date),
    }));
  });

  it('redacts secrets from the agent-supplied error before persisting errorLog (#2434)', async () => {
    const pem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKe0m0h\n-----END RSA PRIVATE KEY-----';
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'failed',
      result: {
        error: `backup failed, key follows:\n${pem}`,
      },
    });

    const setArg = updateChain.set.mock.calls[0][0] as { errorLog: string };
    expect(setArg.errorLog).toContain('[PRIVATE_KEY_REDACTED]');
    expect(setArg.errorLog).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  it('publishes the checkpoint with its warning separate from the error log', async () => {
    const stamp = { seedSeriesId: '00000000-0000-4000-8000-000000000001', seedOrdinal: 1, seedBaseEpoch: 0 };
    txSelect.mockReturnValueOnce(chainMock([{ ...stamp, seedSliceKind: 'seed', status: 'running',
      id: 'job-1', deviceId: 'device-1', orgId: 'org-1', configId: 'config-1' }]));
    vi.mocked(db.select).mockReturnValue(chainMock([]) as any);
    const publish = vi.spyOn(await import('./backupSeedPromotion'), 'publishSeedSnapshot').mockResolvedValue(null);
    try {
      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { ...stamp, snapshotId: 'snap', warning: 'Check the file list',
          seedCoverageKind: 'seed_checkpoint', seedCaptureStartedAt: '2026-12-14T00:00:00Z',
          seedCaptureEndedAt: '2026-12-14T00:01:00Z', seedFilesCovered: 5, seedBytesCovered: 10,
          seedFilesInventoried: 9, seedBytesInventoried: 20, seedInventoryComplete: false,
          seedFilesCarried: 0, seedFilesReplaced: 0, seedFilesDroppedByFilter: 0, seedFilesDroppedDeleted: 0,
          seedStopReason: 'slice_time', seedUnknownSubtrees: 0, seedOutstandingFiles: 0, seedLiveRoots: 0 },
      });
      expect(publish.mock.calls[0]?.[1]).toMatchObject({ seedFilesCovered: 5, warning: 'Check the file list' });
      expect(publish.mock.calls[0]?.[3].errorLog).toBeNull();
    } finally {
      publish.mockRestore();
    }
  });

  /** The stored row itself is not what these cases look at. */
  function acceptSnapshot() {
    vi.mocked(db.select).mockReturnValue(chainMock([]) as any);
    vi.mocked(db.insert).mockReturnValue(chainMock([]) as any);
  }

  it('redacts secrets from the agent-supplied warning stored separately on success (#2434)', async () => {
    const pem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKe0m0h\n-----END RSA PRIVATE KEY-----';
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    acceptSnapshot();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: {
        snapshotId: 'provider-snap-1', filesBackedUp: 4,
        warning: `partial backup, key follows:\n${pem}`,
      },
    });

    const setArg = updateChain.set.mock.calls[0][0] as { errorLog: null; seedResult: SQL };
    expect(setArg.errorLog).toBeNull();
    const { warning } = writtenResult(setArg.seedResult);
    expect(warning).toContain('[PRIVATE_KEY_REDACTED]');
    expect(warning).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  it('still completes a run the device skipped, which has no snapshot to name', async () => {
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', agentStatus: 'skipped', result: { filesBackedUp: 0 },
    });
    expect(updateChain.set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'completed', errorLog: null }));
  });

  // A selection of nothing but a Windows junction saves no file, so the agent skips the run.
  it('shows the warning of a run the device skipped', async () => {
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    const warning = '1 selected path(s) are only links to a folder. The files behind them were not backed up.';
    const payload = readBackupResultPayload('completed', { jobId: 'job-1', status: 'skipped', filesBackedUp: 0, warning });
    if (!payload.ok) throw new Error(payload.error);
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', agentStatus: payload.data.status, result: payload.data,
    });
    const stored = updateChain.set.mock.calls[0][0] as { status: string; seedResult: SQL };
    expect(stored.status).toBe('completed');
    expect(backupJobWarning({ ...stored, seedResult: writtenResult(stored.seedResult) })).toBe(warning);
  });

  it.each(['completed', 'partial', undefined])('fails a run called completed (agent status %s) that names no snapshot', async (agentStatus) => {
    const updateChain = chainMock([{ id: 'job-1' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);

    const outcome = await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', agentStatus,
      result: { filesBackedUp: 4, uploadedBytes: 500, warning: 'VSS shadow copy could not be created' },
      dispatchExpectationVerified: true,
    });

    expect(outcome).toEqual({ applied: true, snapshotDbId: null, providerSnapshotId: null });
    const setArg = updateChain.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg).toMatchObject({
      status: 'failed', transferredSize: 500,
      errorLog: 'The device reported success but sent no backup details, so there is no restore point; VSS shadow copy could not be created',
    });
    // Something may have been uploaded: the lease keeps it from cleanup.
    expect(setArg).not.toHaveProperty('publishLeaseExpiresAt');
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('persists warning + errorCount for a partially-successful completed run', async () => {
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    acceptSnapshot();

    const outcome = await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: {
        snapshotId: 'provider-snap-1', filesBackedUp: 8,
        warning: '2 of 10 files failed to upload: upload stalled; disk read error',
        errorCount: 2,
      },
    });

    expect(outcome.applied).toBe(true);
    const setArg = updateChain.set.mock.calls[0][0] as {
      status: string;
      errorLog: string;
      errorCount: number;
    };
    // #5396: `completed` means every file was read. Any failure under the
    // partial threshold is `completed_with_errors`, never a green `completed`.
    expect(setArg.status).toBe('completed_with_errors');
    expect(setArg.errorCount).toBe(2);
    expect(setArg.errorLog).toContain('2 of 10 files failed to upload');
  });

  it('does not write errorCount when the agent result carries none', async () => {
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    acceptSnapshot();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 4 },
    });

    const setArg = updateChain.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg).not.toHaveProperty('errorCount');
  });

  it('persists referencedSize + referencedFiles for an incremental run that deduped files', async () => {
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    acceptSnapshot();

    const outcome = await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: {
        snapshotId: 'provider-snap-1', filesBackedUp: 3,
        bytesBackedUp: 1_000,
        referencedBytes: 50_000,
        referencedFiles: 17,
      },
    });

    expect(outcome.applied).toBe(true);
    const setArg = updateChain.set.mock.calls[0][0] as {
      referencedSize: number;
      referencedFiles: number;
    };
    expect(setArg.referencedSize).toBe(50_000);
    expect(setArg.referencedFiles).toBe(17);
  });

  it.each([0, 18])('uses the run upload count %i even when the snapshot includes resumed files', async uploadedBytes => {
    const update = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(update as any);
    acceptSnapshot();
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result: backupCommandResultSchema.parse(backupProcessResultSchema.parse({
        snapshotId: 'provider-snap-1', filesBackedUp: 3, bytesBackedUp: 3000, referencedBytes: 1000, uploadedBytes, status: 'completed',
      })),
    });
    const written = update.set.mock.calls[0][0];
    expect(written).toMatchObject({ totalSize: 3000, referencedSize: 1000, transferredSize: uploadedBytes });
    expect(new PgDialect().sqlToQuery(written.seedResult).sql).toContain('uploadCountReported');
  });

  it('finalizes transferredSize as uploaded bytes (bytesBackedUp minus referencedBytes) on completion (#5410)', async () => {
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    acceptSnapshot();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 10_047, bytesBackedUp: 185_000_000, referencedBytes: 185_000_000, referencedFiles: 10_047 },
    });

    const setArg = updateChain.set.mock.calls[0][0] as { totalSize: number; transferredSize: number };
    // A fully-deduped incremental run protected the whole corpus but uploaded nothing.
    expect(setArg.totalSize).toBe(185_000_000);
    expect(setArg.transferredSize).toBe(0);
  });

  it('finalizes transferredSize as bytesBackedUp when the agent reports no dedup stats (full backup / old agent)', async () => {
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    acceptSnapshot();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 4, bytesBackedUp: 185_000_000 },
    });

    // The terminal result overwrites whatever mid-run counter an API restart left behind.
    const setArg = updateChain.set.mock.calls[0][0] as { transferredSize: number };
    expect(setArg.transferredSize).toBe(185_000_000);
  });

  it('leaves transferredSize untouched when the terminal result carries no byte count', async () => {
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    acceptSnapshot();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 4 },
    });

    const setArg = updateChain.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg).not.toHaveProperty('transferredSize');
  });

  it('does not write referencedSize/referencedFiles when the agent result carries neither (old agent)', async () => {
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    acceptSnapshot();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 4 },
    });

    const setArg = updateChain.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg).not.toHaveProperty('referencedSize');
    expect(setArg).not.toHaveProperty('referencedFiles');
  });

  it('FIX 7: records a late success on a reaper-failed job (flips failed→completed, clears the reaper errorLog, creates the snapshot)', async () => {
    // The guarded UPDATE now also matches a `failed` row whose error_log carries
    // the reaper marker. The chainable mock ignores the WHERE, so we assert the
    // observable effects of the flip: status→completed, error_log cleared, and a
    // backup_snapshots row created for the (previously stranded) snapshot.
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any) // existing snapshot: none → insert
      .mockReturnValueOnce(chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{
      id: 'snapshot-db-1',
      jobId: 'job-1',
      snapshotId: 'provider-snap-1',
    }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);

    const outcome = await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 4, bytesBackedUp: 2048 },
    });

    expect(outcome.applied).toBe(true);
    expect(outcome.snapshotDbId).toBe('snapshot-db-1');
    const setArg = vi.mocked(db.update).mock.results[0]!.value.set.mock.calls[0][0] as Record<string, unknown>;
    expect(setArg.status).toBe('completed');
    expect(setArg.errorLog).toBeNull();
    expect(db.insert).toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  // #3006: a reconcile-sourced completion is evidence read straight out of the
  // destination bucket (`snapshots/<id>/manifest.json` exists), so it may adopt
  // ANY failed job — not just one the stale reaper marked. Asserted on the
  // guard expression itself because the chainable mock ignores the WHERE.
  it('locks the live base again when adopting an incremental from storage', async () => {
    const write = chainMock([]);
    vi.mocked(db.update).mockReturnValue(write as any);
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result: {snapshot: {id: 'published', baseSnapshotId: 'base'}}, source: 'reconcile',
    });
    const guard = new PgDialect().sqlToQuery(write.where.mock.calls[0][0]);
    expect(guard.sql).toContain('FOR SHARE');
    expect(guard.params).toContain('base');
  });

  it('drops the reaper-marker requirement for a reconcile-sourced completion', async () => {
    const guardFor = async (source: 'agent' | 'reconcile') => {
      vi.mocked(db.update).mockReturnValue(chainMock([]) as any);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 1 },
        source,
      });
      const where = vi.mocked(db.update).mock.results[0]!.value.where.mock.calls[0][0];
      return JSON.stringify(where);
    };

    const agentGuard = await guardFor('agent');
    expect(agentGuard).toContain('[stale-backup-reaper]');
    expect(agentGuard).toContain('failed');
    expect(agentGuard).not.toContain('cancelled');
    expect(agentGuard).not.toContain('partial');

    vi.mocked(db.update).mockReset();
    const reconcileGuard = await guardFor('reconcile');
    expect(reconcileGuard).not.toContain('[stale-backup-reaper]');
    expect(reconcileGuard).toContain('failed');
    // `completed` is allowed ONLY so a half-written adoption (job flipped, but
    // the backup_snapshots insert never landed) stays recoverable; reconcile
    // only ever passes such a job after confirming no restore point exists.
    expect(reconcileGuard).toContain('completed');
    // A user cancel is a deliberate decision, and a `partial` job already
    // recorded its own outcome — neither may ever be resurrected.
    expect(reconcileGuard).not.toContain('cancelled');
    expect(reconcileGuard).not.toContain('partial');
    // #5396: the same half-written state exists for a completed_with_errors
    // job, and must stay recoverable too.
    expect(reconcileGuard).toContain('completed_with_errors');
  });

  // #5396: a reconcile result is synthesized from the manifest and carries no
  // errorCount, so it cannot know whether the run had file failures. When it
  // re-adopts a half-written completed_with_errors job it must not launder the
  // job back to a clean `completed`.
  it('does not launder a completed_with_errors job to completed on reconcile', async () => {
    vi.mocked(db.update).mockReturnValue(chainMock([]) as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 1 },
      source: 'reconcile',
    });
    const setArg = vi.mocked(db.update).mock.results[0]!.value.set.mock.calls[0][0] as Record<string, unknown>;
    expect(typeof setArg.status).not.toBe('string');
    expect(JSON.stringify(setArg.status)).toContain('completed_with_errors');
  });

  // #3006: a reconcile adoption can flip a job the AGENT genuinely failed (no
  // reaper marker). Nulling error_log there would destroy the only record of
  // why the run reported failure — the forensic trail behind a snapshot that
  // may have been attributed by write time alone.
  it('preserves a genuine agent failure message when reconcile adopts the job', async () => {
    vi.mocked(db.update).mockReturnValue(chainMock([]) as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 1 },
      source: 'reconcile',
    });

    const setArg = vi.mocked(db.update).mock.results[0]!.value.set.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(setArg.errorLog).not.toBeNull();
    const errorLogSql = JSON.stringify(setArg.errorLog);
    expect(errorLogSql).toContain('[reconciled-from-storage] prior failure: ');
    // The stale-reaper note is noise, not evidence — that one still clears.
    expect(errorLogSql).toContain('[stale-backup-reaper]');
    // Re-adoption is an EXPECTED path (that is why `completed` is adoptable),
    // so the prefix must be self-matching or it compounds on every retry:
    // "[reconciled-from-storage] prior failure: [reconciled-from-storage] …".
    expect(errorLogSql).toContain('[reconciled-from-storage] prior failure: %');
  });

  it.each([{seedOrdinal: 1}, {seedSeriesId: 'series'}, {seedSliceKind: 'seed'}])(
    'quietly refuses storage reconciliation of a stamped job %o', async stamp => {
      vi.mocked(db.update).mockReturnValue(chainMock([]) as never);
      txSelect.mockReturnValueOnce(chainMock([{ deviceId: 'device-1', orgId: 'org-1', status: 'running', ...stamp }]));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const outcome = await applyBackupCommandResultToJob({
          jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', source: 'reconcile',
          resultStatus: 'completed', result: {snapshotId: 'snap', filesBackedUp: 4},
        });
        expect(outcome).toEqual({applied: false, snapshotDbId: null, providerSnapshotId: 'snap'});
        expect(db.insert).not.toHaveBeenCalled();
        expect(captureExceptionMock).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledExactlyOnceWith('[BackupPersistence] Skipping seed job reconciliation',
          {jobId: 'job-1', deviceId: 'device-1'});
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    },
  );

  it('FIX 7 fallback: logs + captureException when a late success cannot be recorded (user-cancelled / already-terminal job) so the snapshot is not silently orphaned', async () => {
    // The guarded UPDATE matches nothing (job is `cancelled` or a non-reaper
    // `failed`), so the snapshot in storage has no backup_snapshots row.
    vi.mocked(db.update).mockReturnValue(chainMock([]) as any);
    // #3036 diagnostic re-read: same device, non-adoptable status — the routine
    // case, which must not add a second capture on top of the orphan warning.
    vi.mocked(txSelect).mockReturnValueOnce(
      chainMock([{ deviceId: 'device-1', orgId: 'org-1', status: 'cancelled' }]) as any
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const outcome = await applyBackupCommandResultToJob({
      jobId: 'job-cancelled',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-9', filesBackedUp: 4 },
    });

    expect(outcome.applied).toBe(false);
    expect(db.insert).not.toHaveBeenCalled();
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    const capturedErr = captureExceptionMock.mock.calls[0]![0] as Error;
    expect(capturedErr.message).toContain('provider-snap-9');
    expect(capturedErr.message).toContain('job-cancelled');
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('takes a result that arrives again for a recorded backup as done: its restore point is returned, nothing is reported', async () => {
    vi.mocked(db.update).mockReturnValue(chainMock([]) as any);
    vi.mocked(db.select).mockReturnValueOnce(chainMock([{ id: 'snapshot-db-1' }]) as any);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const outcome = await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 4 },
      });
      expect(outcome).toEqual({ applied: false, snapshotDbId: 'snapshot-db-1', providerSnapshotId: 'provider-snap-1' });
      expect(db.insert).not.toHaveBeenCalled();
      expect(captureExceptionMock).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  // D12: Windows VSS snapshots upload via the transient
  // \\?\GLOBALROOT\...\HarddiskVolumeShadowCopyN\... device path (sourcePath),
  // but browse (snapshots.ts buildSnapshotTree) and selective-restore
  // validation (restore.ts:226) both key off backup_snapshot_files.source_path
  // to display/match the STABLE user-facing path. Indexing the raw shadow path
  // there produces a `?`-rooted browse tree and rejects every legitimate
  // selective-restore selection.
  it('D12: indexes originalPath (not the VSS shadow path) as sourcePath when the agent reports both', async () => {
    vi.mocked(db.update)
      .mockReturnValueOnce(
        chainMock([
          { id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' },
        ]) as any
      )
      .mockReturnValue(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any) // existingSnapshot lookup -> insert branch
      .mockReturnValueOnce(
        chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any
      );
    vi.mocked(db.insert)
      .mockReturnValueOnce(
        chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any
      )
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.delete).mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);
    resolveBackupProtectionForDeviceMock.mockResolvedValue(null);

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: {
        snapshot: {
          id: 'provider-snap-1',
          files: [
            {
              sourcePath: '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1\\assure\\src\\x',
              originalPath: 'C:\\assure\\src\\x',
              backupPath: 'snapshots/snap-1/files/x.gz',
              size: 123,
            },
            // W02: a content-less entry (symlink) carries an empty backupPath —
            // it must still be indexed (browse/selective-restore need to know
            // it exists), just with backupPath persisted as ''.
            {
              sourcePath: '/bin',
              backupPath: '',
              kind: 'symlink',
              linkTarget: 'usr/bin',
            },
            // #11235: and a directory entry, with the kind hydration records.
            { sourcePath: '/srv/empty', backupPath: '', kind: 'dir' },
          ],
        },
      },
    });

    const fileInsertValues = vi.mocked(db.insert).mock.results[1]?.value?.values;
    expect(fileInsertValues).toHaveBeenCalledWith([
      expect.objectContaining({
        sourcePath: 'C:\\assure\\src\\x',
        backupPath: 'snapshots/snap-1/files/x.gz',
        kind: null,
      }),
      expect.objectContaining({
        sourcePath: '/bin',
        backupPath: '',
        kind: 'symlink',
      }),
      expect.objectContaining({
        sourcePath: '/srv/empty',
        backupPath: '',
        kind: 'dir',
      }),
    ]);
  });

  describe('W09 (#6464) server file index guard + hydration enqueue', () => {
    it('skips the delete+reinsert when the snapshot already carries a complete server file index', async () => {
      // Call order for source: 'agent' + a success result: (1) the late-result
      // fence's tx.update (same spy as db.update, per this file's mock) writes
      // the main job row; (2) the snapshot UPDATE branch (existingSnapshot
      // found) returns the pre-existing row, including its already-complete
      // fileIndexStatus.
      vi.mocked(db.update)
        .mockReturnValueOnce(
          chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any
        )
        .mockReturnValueOnce(
          chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1', fileIndexStatus: 'complete' }]) as any
        )
        .mockReturnValue(chainMock([]) as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([{ id: 'snapshot-db-1' }]) as any) // existingSnapshot lookup -> update branch
        .mockReturnValueOnce(
          chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any
        );
      vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
      vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
      vi.mocked(computeExpiresAt).mockReturnValue(null);

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'completed',
        result: {
          snapshot: {
            id: 'provider-snap-1',
            files: [{ sourcePath: '/a', backupPath: 'snapshots/provider-snap-1/files/a.gz', size: 1 }],
          },
        } as any,
      });

      expect(db.delete).not.toHaveBeenCalled();
    });

    it('stamps fileIndexStatus=agent when it writes rows from the agent-reported index', async () => {
      vi.mocked(db.update)
        .mockReturnValueOnce(
          chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any
        )
        .mockReturnValue(chainMock([]) as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([]) as any) // existingSnapshot lookup -> insert branch (new snapshot)
        .mockReturnValueOnce(
          chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any
        );
      vi.mocked(db.insert)
        .mockReturnValueOnce(
          chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any
        )
        .mockReturnValueOnce(chainMock([]) as any);
      vi.mocked(db.delete).mockReturnValueOnce(chainMock([]) as any);
      vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
      vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
      vi.mocked(computeExpiresAt).mockReturnValue(null);

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'completed',
        result: {
          snapshot: {
            id: 'provider-snap-1',
            files: [{ sourcePath: '/a', backupPath: 'snapshots/provider-snap-1/files/a.gz', size: 1 }],
          },
        } as any,
      });

      const stampSet = vi.mocked(db.update).mock.results.at(-1)!.value?.set;
      expect(stampSet).toHaveBeenCalledWith(expect.objectContaining({ fileIndexStatus: 'agent' }));
    });

    // #11736 step 2 (fact 6): this writer can run on a 'delta' snapshot that is
    // not 'complete' (a refused re-hydration leaves it 'failed'). Its own rows
    // are then the whole tree, so the format and checkpoint pointer must be
    // reset in the same update, or the agent rows read as adds to the checkpoint.
    it('inline agent rows on a delta snapshot reset it to rows format', async () => {
      vi.mocked(db.update)
        .mockReturnValueOnce(
          chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any
        )
        .mockReturnValueOnce(
          chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1', fileIndexStatus: 'failed' }]) as any
        )
        .mockReturnValue(chainMock([]) as any);
      vi.mocked(db.select)
        // existingSnapshot lookup -> update branch (same device, so not refused)
        .mockReturnValueOnce(chainMock([{ id: 'snapshot-db-1', deviceId: 'device-1', resultProvenance: 'agent_result' }]) as any)
        .mockReturnValueOnce(
          chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any
        );
      vi.mocked(db.insert).mockReturnValue(chainMock([]) as any);
      vi.mocked(db.delete).mockReturnValueOnce(chainMock([]) as any);
      vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
      vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
      vi.mocked(computeExpiresAt).mockReturnValue(null);

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'completed',
        result: {
          snapshot: {
            id: 'provider-snap-1',
            files: [{ sourcePath: '/a', backupPath: 'snapshots/provider-snap-1/files/a.gz', size: 1 }],
          },
        } as any,
      });

      expect(db.delete).toHaveBeenCalledTimes(1);
      const sets = vi.mocked(db.update).mock.results.map((r) => (r.value as { set?: ReturnType<typeof vi.fn> })?.set?.mock.calls[0]?.[0]);
      // Later updates share one chain mock, so the same set call can appear twice.
      const stamps = sets.filter((v) => v?.fileIndexStatus === 'agent');
      expect(stamps.length).toBeGreaterThan(0);
      for (const stamp of stamps) {
        expect(stamp).toEqual({ fileIndexStatus: 'agent', fileIndexFormat: 'rows', fileIndexCheckpointId: null });
      }
    });

    it('an empty agent index on a delta snapshot still drops the checkpoint pointer', async () => {
      vi.mocked(db.update)
        .mockReturnValueOnce(
          chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any
        )
        .mockReturnValueOnce(
          chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1', fileIndexStatus: 'failed' }]) as any
        )
        .mockReturnValue(chainMock([]) as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([{ id: 'snapshot-db-1', deviceId: 'device-1', resultProvenance: 'agent_result' }]) as any)
        .mockReturnValueOnce(
          chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any
        );
      vi.mocked(db.delete).mockReturnValueOnce(chainMock([]) as any);
      vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
      vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
      vi.mocked(computeExpiresAt).mockReturnValue(null);

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'completed',
        result: { snapshot: { id: 'provider-snap-1', files: [] } } as any,
      });

      // The rows are gone; without the reset a 'delta' snapshot would read as
      // the bare checkpoint. Scoped to delta rows, so a rows snapshot is not rewritten.
      expect(db.delete).toHaveBeenCalledTimes(1);
      const updates = vi.mocked(db.update).mock.results.map((r) => r.value as { set?: ReturnType<typeof vi.fn>; where?: ReturnType<typeof vi.fn> });
      const reset = updates.find((u) => {
        const v = u?.set?.mock.calls[0]?.[0];
        return v && v.fileIndexFormat === 'rows' && !('fileIndexStatus' in v);
      });
      expect(reset?.set).toHaveBeenCalledWith({ fileIndexFormat: 'rows', fileIndexCheckpointId: null });
      // Scoped to this snapshot, and only while it is a delta snapshot.
      // Later updates share one chain mock: find the where that names 'delta'.
      const where = reset!.where!.mock.calls.map(([w]) => new PgDialect().sqlToQuery(w)).find((q) => q.params.includes('delta'))!;
      // (This file mocks the schema, so column names do not render: the two
      // equalities and their values are what can be checked.)
      expect(where.sql).toMatch(/= \$\d+ and .*= \$\d+/);
      expect(where.params).toEqual(expect.arrayContaining(['snapshot-db-1', 'delta']));
    });

    it('enqueues file-index hydration when referencedFiles > 0 (non-S3 destination), after the context exits', async () => {
      vi.mocked(db.update)
        .mockReturnValueOnce(
          chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any
        )
        .mockReturnValue(chainMock([]) as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([]) as any)
        .mockReturnValueOnce(
          chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any
        );
      vi.mocked(db.insert).mockReturnValueOnce(
        chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any
      );
      vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
      vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
      vi.mocked(computeExpiresAt).mockReturnValue(null);

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 0, referencedFiles: 40 } as any,
      });

      expect(enqueueSnapshotFileIndexHydrationMock).not.toHaveBeenCalled();
      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledTimes(1);
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledWith('snapshot-db-1', 'result');
    });

    it('does not enqueue hydration when referencedFiles is NULL or 0', async () => {
      vi.mocked(db.update)
        .mockReturnValueOnce(
          chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any
        )
        .mockReturnValue(chainMock([]) as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([]) as any)
        .mockReturnValueOnce(
          chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any
        );
      vi.mocked(db.insert).mockReturnValueOnce(
        chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any
      );
      vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
      vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
      vi.mocked(computeExpiresAt).mockReturnValue(null);

      await applyBackupCommandResultToJob({
        jobId: 'job-1',
        orgId: 'org-1',
        deviceId: 'device-1',
        resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 1 } as any,
      });

      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).not.toHaveBeenCalled();
    });

    it('does not throw when the hydration enqueue rejects (e.g. Redis is down) — job/snapshot rows are already committed', async () => {
      vi.mocked(db.update)
        .mockReturnValueOnce(
          chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any
        )
        .mockReturnValue(chainMock([]) as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([]) as any)
        .mockReturnValueOnce(
          chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any
        );
      vi.mocked(db.insert).mockReturnValueOnce(
        chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any
      );
      vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
      vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
      vi.mocked(computeExpiresAt).mockReturnValue(null);
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      enqueueSnapshotFileIndexHydrationMock.mockRejectedValueOnce(new Error('ECONNREFUSED redis'));

      await expect(
        applyBackupCommandResultToJob({
          jobId: 'job-1',
          orgId: 'org-1',
          deviceId: 'device-1',
          resultStatus: 'completed',
          result: { snapshotId: 'provider-snap-1', filesBackedUp: 0, referencedFiles: 40 } as any,
        }),
      ).resolves.not.toThrow();

      await expect(flushAfterContextExit()).resolves.toBeUndefined();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('snapshot-db-1'),
        expect.any(Error),
      );
      consoleErrorSpy.mockRestore();
    });
  });

  describe('eager file-index hydration for S3 snapshots', () => {
    function arrangeSuccess(opts: {
      storageIdentity: string | null;
      backupType?: string;
      snapshotRow?: Record<string, unknown>;
    }) {
      vi.mocked(db.update)
        .mockReturnValueOnce(
          chainMock([{
            id: 'job-1', orgId: 'org-1', configId: 'config-1',
            backupType: opts.backupType ?? 'file', backupMode: 'file',
            storageIdentity: opts.storageIdentity,
          }]) as any
        )
        .mockReturnValue(chainMock([]) as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([]) as any)
        .mockReturnValueOnce(
          chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any
        );
      vi.mocked(db.insert).mockReturnValueOnce(
        chainMock([{
          id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1', fileIndexStatus: 'none',
          ...opts.snapshotRow,
        }]) as any
      );
      vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
      vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
      vi.mocked(computeExpiresAt).mockReturnValue(null);
    }

    it('queues hydration exactly once for a full S3 snapshot, only after the DB context exits', async () => {
      arrangeSuccess({ storageIdentity: 's3::minio.example:9443::bucket' });

      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 4 } as any,
      });

      // Nothing reaches the queue while the persisting transaction is held.
      expect(enqueueSnapshotFileIndexHydrationMock).not.toHaveBeenCalled();
      // The #11772 destination-health nudge is held beside it; only hydration is counted here.
      expect(afterContextExitWork.filter((t) => t.label === 'backupResultPersistence.requestIndexHydration')).toHaveLength(1);

      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledTimes(1);
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledWith('snapshot-db-1', 'result_brokered_read');
    });

    it('queues hydration exactly once for an incremental S3 snapshot (full-index reason, not the referenced-only one)', async () => {
      arrangeSuccess({ storageIdentity: 's3::::bucket' });

      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 0, referencedFiles: 40 } as any,
      });

      expect(enqueueSnapshotFileIndexHydrationMock).not.toHaveBeenCalled();
      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledTimes(1);
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledWith('snapshot-db-1', 'result_brokered_read');
    });

    it.each(['system_image', 'application'])('queues hydration for an S3 %s snapshot', async (backupType) => {
      arrangeSuccess({ storageIdentity: 's3::::bucket', backupType });

      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 1 } as any,
      });

      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledTimes(1);
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledWith('snapshot-db-1', 'result_brokered_read');
    });

    it('does not queue hydration for a full snapshot on a local destination', async () => {
      arrangeSuccess({ storageIdentity: 'local::/srv/backups' });

      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 4 } as any,
      });

      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).not.toHaveBeenCalled();
    });

    it('queues hydration for a full S3 database snapshot (a generic verify reads it through the index)', async () => {
      arrangeSuccess({ storageIdentity: 's3::::bucket', backupType: 'database' });

      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 1 } as any,
      });

      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledTimes(1);
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledWith('snapshot-db-1', 'result_brokered_read');
    });

    it('does not queue hydration when the snapshot index is already complete', async () => {
      arrangeSuccess({ storageIdentity: 's3::::bucket', snapshotRow: { fileIndexStatus: 'complete' } });

      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 4 } as any,
      });

      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).not.toHaveBeenCalled();
    });

    it('queues hydration for a snapshot adopted from storage (reconcile source)', async () => {
      arrangeSuccess({ storageIdentity: 's3::::bucket' });

      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', source: 'reconcile',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 4 } as any,
      });

      expect(enqueueSnapshotFileIndexHydrationMock).not.toHaveBeenCalled();
      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledTimes(1);
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledWith('snapshot-db-1', 'result_brokered_read');
    });

    // #11743: filesBackedUp already includes the references, so a 140,000-entry
    // incremental with 120,000 references is under the eager threshold.
    it('queues hydration for a reference-heavy S3 incremental below the eager threshold', async () => {
      arrangeSuccess({ storageIdentity: 's3::::bucket' });

      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 140_000, referencedFiles: 120_000 } as any,
      });

      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledTimes(1);
      expect(enqueueSnapshotFileIndexHydrationMock).toHaveBeenCalledWith('snapshot-db-1', 'result_brokered_read');
    });

    it('leaves a reference-heavy S3 incremental above the eager threshold for its first use', async () => {
      arrangeSuccess({ storageIdentity: 's3::::bucket' });

      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'provider-snap-1', filesBackedUp: 250_001, referencedFiles: 200_000 } as any,
      });

      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).not.toHaveBeenCalled();
    });

    it('does not queue hydration for a failed result', async () => {
      arrangeSuccess({ storageIdentity: 's3::::bucket' });

      await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'failed',
        result: { snapshotId: 'provider-snap-1', error: 'disk full' } as any,
      });

      await flushAfterContextExit();
      expect(enqueueSnapshotFileIndexHydrationMock).not.toHaveBeenCalled();
    });
  });

  describe('D18 W01 -- lineage on write + late-result fence', () => {
    it('sets parentSnapshotId/isIncremental/storageIdentity from the job and result', async () => {
      resolveBackupProtectionForDeviceMock.mockResolvedValueOnce(null);
      vi.mocked(db.update).mockReturnValueOnce(chainMock([{
        id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file',
        baseSnapshotId: 'snap-1', publishLeaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        storageIdentity: 's3::e::b',
      }]) as any);
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([{ id: 'base-db-id' }]) as any) // parentSnapshotId lookup
        .mockReturnValueOnce(chainMock([]) as any); // existingSnapshot -- none
      vi.mocked(db.insert).mockReturnValueOnce(chainMock([{ id: 'new-snap-db-id', jobId: 'job-1', snapshotId: 'snap-2' }]) as any);
      vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
      vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
      vi.mocked(computeExpiresAt).mockReturnValue(null);

      const release = chainMock([]);
      vi.mocked(db.update).mockReturnValueOnce(release as any);
      const result = await applyBackupCommandResultToJob({
        jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: {
          snapshotId: 'snap-2',
          snapshot: { id: 'snap-2', baseSnapshotId: 'snap-1', formatVersion: 2 },
          filesBackedUp: 0, bytesBackedUp: 0, referencedFiles: 5,
        } as any,
        source: 'agent',
      });

      expect(result.applied).toBe(true);
      const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
      expect(release.set).toHaveBeenCalledWith({publishLeaseExpiresAt: null});
      expect(release.set.mock.invocationCallOrder[0]).toBeGreaterThan(insertValues.mock.invocationCallOrder[0]);
      expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
        parentSnapshotId: 'base-db-id',
        isIncremental: true,
        storageIdentity: 's3::e::b',
      }));
    });

    it('fails a late result with publish_lease_expired when the job is reaped-terminal and its lease has passed', async () => {
      vi.mocked(txSelect).mockReturnValueOnce(chainMock([{
        status: 'failed', errorLog: '[stale-backup-reaper] reaped: no progress',
        baseSnapshotId: null, publishLeaseExpiresAt: new Date(Date.now() - 60 * 1000), storageIdentity: 's3::e::b',
      }]) as any);
      const setSpy = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
      vi.mocked(db.update).mockReturnValueOnce({ set: setSpy } as any);

      const result = await applyBackupCommandResultToJob({
        jobId: 'job-2', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'snap-3', snapshot: { id: 'snap-3' }, filesBackedUp: 1, bytesBackedUp: 1 } as any,
        source: 'agent',
      });

      expect(result.applied).toBe(true);
      expect(result.snapshotDbId).toBeNull();
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({
        status: 'failed',
        errorLog: expect.stringContaining('publish_lease_expired'),
      }));
      // The fenced branch returns before the ORDINARY main job UPDATE ever
      // runs -- the one db.update() call that DID happen is the fence's own
      // reject-write (captured above via setSpy), inside the same
      // transaction/lock.
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    it('fails a late result with publish_lease_expired when the lease is NULL (review fix: no implicit pass)', async () => {
      vi.mocked(txSelect).mockReturnValueOnce(chainMock([{
        status: 'failed', errorLog: '[stale-backup-reaper] reaped: no progress',
        baseSnapshotId: null, publishLeaseExpiresAt: null, storageIdentity: 's3::e::b',
      }]) as any);
      const setSpy = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
      vi.mocked(db.update).mockReturnValueOnce({ set: setSpy } as any);

      const result = await applyBackupCommandResultToJob({
        jobId: 'job-2b', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'snap-3b', snapshot: { id: 'snap-3b' }, filesBackedUp: 1, bytesBackedUp: 1 } as any,
        source: 'agent',
      });

      expect(result.applied).toBe(true);
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({
        errorLog: expect.stringContaining('publish_lease_expired'),
      }));
    });

    it('fails a late result with base_retired when the lease is live but the base row is gone', async () => {
      vi.mocked(txSelect).mockReturnValueOnce(chainMock([{
        status: 'failed', errorLog: '[stale-backup-reaper] reaped: no progress',
        baseSnapshotId: 'snap-0', publishLeaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000), storageIdentity: 's3::e::b',
      }]) as any);
      // checkLateResultBaseFence's base-existence lookup goes through the
      // AMBIENT db.select (not tx.select) -- it is not part of the fence's own
      // FOR UPDATE lock read.
      vi.mocked(db.select).mockReturnValueOnce(chainMock([]) as any); // no live base row
      const setSpy = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
      vi.mocked(db.update).mockReturnValueOnce({ set: setSpy } as any);

      const result = await applyBackupCommandResultToJob({
        jobId: 'job-3', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'snap-4', snapshot: { id: 'snap-4' }, filesBackedUp: 1, bytesBackedUp: 1 } as any,
        source: 'agent',
      });

      expect(result.applied).toBe(true);
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({
        errorLog: expect.stringContaining('base_retired'),
      }));
    });

    it('does not fence a live (non-reaped) job even when it carries a base pin', async () => {
      // status 'running' (not 'failed') -- isReapedTerminal is false regardless
      // of the lease/base fields, so the fence must not touch the job at all.
      vi.mocked(txSelect).mockReturnValueOnce(chainMock([{
        status: 'running', errorLog: null,
        baseSnapshotId: 'snap-0', publishLeaseExpiresAt: new Date(Date.now() - 1000), storageIdentity: 's3::e::b',
      }]) as any);
      vi.mocked(db.update).mockReturnValueOnce(chainMock([]) as any); // main job update: 0 rows (not in-flight/terminal by the outer guard)
      vi.mocked(txSelect).mockReturnValueOnce(chainMock([]) as any); // #3036 diagnostic re-read

      const result = await applyBackupCommandResultToJob({
        jobId: 'job-4', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
        result: { snapshotId: 'snap-5', snapshot: { id: 'snap-5' }, filesBackedUp: 1, bytesBackedUp: 1 } as any,
        source: 'agent',
      });

      // The fence never fires (not reaped-terminal), so the only update() is
      // the ordinary main job UPDATE (which this test arranges to return 0
      // rows) -- never the fence's OWN reject-write, which would be a SECOND
      // call carrying a `base_retired`/`publish_lease_expired` errorLog.
      expect(db.update).toHaveBeenCalledTimes(1);
      expect(result.applied).toBe(false);
    });
  });
});


// #3000: a run that produced a real snapshot but lost a disproportionate share
// of its work is reported by the agent as `partial`. It must be persisted as a
// distinct terminal status WITHOUT losing any of the success-path persistence —
// the snapshot is real and restorable, so dropping its backup_snapshots row
// would strand it in the bucket.
describe('partial backup terminal status (#3000)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resolveBackupProtectionForDeviceMock.mockReset();
    vi.mocked(txSelect).mockReturnValue(chainMock([]) as any);
    findForeignSnapshotClaimMock.mockResolvedValue(null);
  });

  function mockSuccessPath() {
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{
      id: 'snapshot-db-1',
      jobId: 'job-1',
      snapshotId: 'provider-snap-1',
    }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);
  }

  function setArgs() {
    return vi.mocked(db.update).mock.results[0]?.value?.set;
  }

  it('writes status "partial" when the agent reports a partial run', async () => {
    mockSuccessPath();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      agentStatus: 'partial',
      result: {
        snapshotId: 'provider-snap-1',
        filesBackedUp: 1,
        bytesBackedUp: 85,
        errorCount: 21,
        warning: '21 of 22 files failed to upload',
      } as any,
    });

    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({
      status: 'partial',
      // The counters and the failure summary must still be recorded — the
      // partial status ADDS a signal, it does not replace the existing ones.
      fileCount: 1,
      totalSize: 85,
      errorCount: 21,
      errorLog: '21 of 22 files failed to upload',
    }));
  });

  it('still creates the backup_snapshots row for a partial run', async () => {
    mockSuccessPath();

    const outcome = await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      agentStatus: 'partial',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 1, errorCount: 21 } as any,
    });

    // The whole point of `partial` rather than `failed`: a real, restorable
    // snapshot exists and must be recorded.
    expect(db.insert).toHaveBeenCalled();
    expect(outcome.applied).toBe(true);
    expect(outcome.snapshotDbId).toBe('snapshot-db-1');
    expect(outcome.providerSnapshotId).toBe('provider-snap-1');
  });

  it('writes status "completed" when the agent reports no partial status', async () => {
    mockSuccessPath();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 4 } as any,
    });

    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
  });

  it('collapses an agent status that is not a backup_status enum value to completed', async () => {
    // The agent's vocabulary is wider than the DB enum — it also emits
    // `skipped` and `stopped`. Writing one of those straight through would
    // blow up the UPDATE with an invalid enum value.
    mockSuccessPath();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      agentStatus: 'skipped',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 0 } as any,
    });

    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
  });

  it('collapses an unrecognized agent status LOUDLY, not silently', async () => {
    // Silently greening a status we do not model is the #3000 bug class itself.
    // We still record `completed` (a non-enum value would fail the UPDATE and
    // lose the whole result) but it must be findable afterwards.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSuccessPath();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      agentStatus: 'some-future-status',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 1 } as any,
    });

    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('some-future-status'));
    expect(captureExceptionMock).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('does not warn for an ordinary completed run', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSuccessPath();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      agentStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 1 } as any,
    });

    expect(warnSpy).not.toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('keeps a failed result failed even if an agent status rides along', async () => {
    vi.mocked(db.update).mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1' }]) as any);

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'failed',
      agentStatus: 'partial',
      result: { error: 'provider unreachable' } as any,
    });

    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(setArgs().mock.calls[0]![0]).not.toHaveProperty('publishLeaseExpiresAt');
    expect(db.insert).not.toHaveBeenCalled();
  });
});

// #5396: `completed` means every file was read. A run that produced a snapshot
// but had one or more file failures (under the #3000 partial threshold) is
// `completed_with_errors`. Derived server-side from errorCount so every agent
// version already in the field — all of which report `completed` for such a
// run — gets the honest status without an agent release.
describe('completed_with_errors terminal status (#5396)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resolveBackupProtectionForDeviceMock.mockReset();
    vi.mocked(txSelect).mockReturnValue(chainMock([]) as any);
  });

  function mockSuccessPath() {
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{
      id: 'snapshot-db-1',
      jobId: 'job-1',
      snapshotId: 'provider-snap-1',
    }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);
  }

  function setArgs() {
    return vi.mocked(db.update).mock.results[0]?.value?.set;
  }

  async function run(agentStatus: string | undefined, errorCount: number | undefined) {
    mockSuccessPath();
    return applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      agentStatus,
      result: {
        snapshotId: 'provider-snap-1',
        filesBackedUp: 10047,
        errorCount,
        warning: errorCount ? '1 file(s) could not be read during collection: perm-denied.txt: permission denied' : undefined,
      } as any,
    });
  }

  it('downgrades an agent-reported completed run with one failed file (the #5396 field case)', async () => {
    await run('completed', 1);
    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({
      status: 'completed_with_errors',
      errorCount: 1,
      errorLog: expect.stringContaining('perm-denied.txt'),
    }));
  });

  it('downgrades a legacy agent result that carries no inner status', async () => {
    await run(undefined, 3);
    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed_with_errors' }));
  });

  it('accepts completed_with_errors reported by the agent itself, without warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await run('completed_with_errors', 2);
    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed_with_errors' }));
    expect(warnSpy).not.toHaveBeenCalled();
    expect(captureExceptionMock).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('keeps a clean run completed (errorCount 0 or absent)', async () => {
    await run('completed', 0);
    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
    vi.mocked(db.update).mockReset();
    await run('completed', undefined);
    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
  });

  it('leaves partial as partial — over the threshold wins over "with errors"', async () => {
    await run('partial', 21);
    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({ status: 'partial' }));
  });

  it('still records the restorable snapshot for a completed_with_errors run', async () => {
    const outcome = await run('completed', 1);
    expect(db.insert).toHaveBeenCalled();
    expect(outcome.snapshotDbId).toBe('snapshot-db-1');
  });

  it('keeps a failed result failed regardless of errorCount', async () => {
    vi.mocked(db.update).mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1' }]) as any);
    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'failed',
      agentStatus: 'completed',
      result: { error: 'provider unreachable', errorCount: 4 } as any,
    });
    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
  });
});

describe('VSS metadata persistence (#3027)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resolveBackupProtectionForDeviceMock.mockReset();
    vi.mocked(txSelect).mockReturnValue(chainMock([]) as any);
    findForeignSnapshotClaimMock.mockResolvedValue(null);
  });

  function mockSuccessPath() {
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: null, policyId: null, deviceId: 'device-1' }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{
      id: 'snapshot-db-1',
      jobId: 'job-1',
      snapshotId: 'provider-snap-1',
    }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);
  }

  function setArgs() {
    return vi.mocked(db.update).mock.results[0]?.value?.set;
  }

  it('writes vss_metadata on a SUCCESSFUL run — a green job whose volumes were read live is the whole point', async () => {
    mockSuccessPath();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: {
        snapshotId: 'provider-snap-1',
        filesBackedUp: 4,
        vssMetadata: {
          shadowCopyId: 'set-1',
          writers: [{ name: 'NTDS', id: 'w-1', state: 'failed', lastError: 'timed out' }],
          unprotectedVolumes: ['D:\\'],
          durationMs: 900,
        },
      } as any,
    });

    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({
      vssMetadata: expect.objectContaining({
        shadowCopyId: 'set-1',
        unprotectedVolumes: ['D:\\'],
        writers: [{ name: 'NTDS', id: 'w-1', state: 'failed', lastError: 'timed out' }],
      }),
    }));
  });

  it('writes vss_metadata on a FAILED run too — writer state is what explains the failure', async () => {
    vi.mocked(db.update).mockReturnValueOnce(chainMock([{ id: 'job-1', configId: 'config-1' }]) as any);

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'failed',
      result: {
        error: 'snapshot creation failed',
        vssMetadata: { shadowCopyId: 'set-2', writers: [{ name: 'SqlServerWriter', state: 'failed' }] },
      } as any,
    });

    expect(setArgs()).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      vssMetadata: expect.objectContaining({ shadowCopyId: 'set-2' }),
    }));
  });

  it('leaves the column untouched for a legacy agent that reports no vssMetadata', async () => {
    mockSuccessPath();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 4 } as any,
    });

    // NOT `vssMetadata: null` — overwriting a previously-recorded blob with NULL
    // on a retry would destroy the diagnostics we are here to keep.
    expect(setArgs()).toHaveBeenCalledWith(
      expect.not.objectContaining({ vssMetadata: expect.anything() }),
    );
  });

  it('escalates when an agent sends an UNUSABLE vssMetadata instead of dropping it silently', async () => {
    // `z.unknown()` at both boundaries means nothing upstream rejects garbage —
    // correct, but absent and present-but-broken must not look identical, or a
    // fleet-wide agent regression that malformed this field is invisible forever.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSuccessPath();

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', vssMetadata: 'not-an-object' } as any,
    });

    expect(setArgs()).toHaveBeenCalledWith(
      expect.not.objectContaining({ vssMetadata: expect.anything() }),
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('unusable vssMetadata'));
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('unusable vssMetadata') }),
    );
    warnSpy.mockRestore();
  });

  it('keeps the degradation warning alongside the failure reason in errorLog', async () => {
    // A total VSS failure produces NO vssMetadata, so job.Warning is its only
    // channel. The old `error ?? warning` chain always picked `error` (which is
    // set on every failure path), so the note explaining WHY the run was
    // degraded never reached the UI.
    vi.mocked(db.update).mockReturnValueOnce(chainMock([{ id: 'job-1', configId: 'config-1' }]) as any);

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'failed',
      result: {
        error: 'upload destination unreachable',
        warning: 'VSS shadow copy could not be created, so every path was read from the live volume',
      } as any,
    });

    const errorLog = vi.mocked(db.update).mock.results[0]?.value?.set.mock.calls[0][0].errorLog as string;
    expect(errorLog).toContain('upload destination unreachable');
    expect(errorLog).toContain('read from the live volume');
  });

  it('does not duplicate the text when error and warning are identical', async () => {
    vi.mocked(db.update).mockReturnValueOnce(chainMock([{ id: 'job-1', configId: 'config-1' }]) as any);

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'failed',
      result: { error: 'disk full', warning: 'disk full' } as any,
    });

    const errorLog = vi.mocked(db.update).mock.results[0]?.value?.set.mock.calls[0][0].errorLog as string;
    expect(errorLog).toBe('disk full');
  });

  it('still falls back to the warning alone when there is no error text', async () => {
    vi.mocked(db.update).mockReturnValueOnce(chainMock([{ id: 'job-1', configId: 'config-1' }]) as any);

    await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'failed',
      result: { warning: 'VSS shadow copy could not be created' } as any,
    });

    const errorLog = vi.mocked(db.update).mock.results[0]?.value?.set.mock.calls[0][0].errorLog as string;
    expect(errorLog).toBe('VSS shadow copy could not be created');
  });
});

describe('sanitizeVssMetadata (#3027)', () => {
  it('returns undefined for absent / non-object input so the column is not written', () => {
    expect(sanitizeVssMetadata(undefined)).toBeUndefined();
    expect(sanitizeVssMetadata(null)).toBeUndefined();
    expect(sanitizeVssMetadata([] as any)).toBeUndefined();
  });

  it('keeps the modeled fields verbatim when the payload is ordinary', () => {
    const sanitized = sanitizeVssMetadata({
      shadowCopyId: 'set-1',
      creationTime: '2026-08-02T00:00:00Z',
      writers: [{ name: 'NTDS', id: 'w-1', state: 'stable' }],
      exposedPaths: { 'C:\\': '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1' },
      unprotectedVolumes: ['D:\\'],
      warnings: ['volume D:\\ has no shadow copy'],
      durationMs: 4200,
    } as any);

    expect(sanitized).toEqual({
      shadowCopyId: 'set-1',
      creationTime: '2026-08-02T00:00:00Z',
      writers: [{ name: 'NTDS', id: 'w-1', state: 'stable' }],
      exposedPaths: { 'C:\\': '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1' },
      unprotectedVolumes: ['D:\\'],
      warnings: ['volume D:\\ has no shadow copy'],
      durationMs: 4200,
    });
  });

  it('keeps an unmodeled SCALAR, drops an unmodeled CONTAINER, and NAMES the drop', () => {
    // Same rule the agent's own IPC bounding uses (reduceToScalars): a future
    // agent field stays forward-compatible without reopening the unbounded hole.
    // Naming it matters — otherwise a new agent field appears to work in dev
    // (where you read the agent log) and silently does nothing in production.
    const sanitized = sanitizeVssMetadata({
      shadowCopyId: 'set-1',
      providerVersion: '10.0.0',
      snapshotAttempts: 3,
      hugeFutureBlob: Array.from({ length: 10 }, (_, i) => `entry-${i}`),
      futureObject: { a: 1 },
    } as any) as Record<string, unknown>;

    expect(sanitized.providerVersion).toBe('10.0.0');
    expect(sanitized.snapshotAttempts).toBe(3);
    expect(sanitized.hugeFutureBlob).toBeUndefined();
    expect(sanitized.futureObject).toBeUndefined();
    expect(sanitized.warnings).toEqual([
      'unmodeled VSS field(s) dropped: futureObject, hugeFutureBlob',
    ]);
  });

  describe('space for shadow copies', () => {
    const drive = { volume: 'C:', storageVolume: 'D:', limitBytes: 9_975_099_392, usedBytes: 2_147_483_648, highestUsedBytes: 8_697_308_774 };
    const noLimit = { volume: 'D:', storageVolume: 'D:', usedBytes: 5, highestUsedBytes: 7 };

    it.each([
      ['the text the agent sends', JSON.stringify([drive, noLimit])],
      ['a plain list', [drive, noLimit]],
    ])('keeps one entry per drive from %s', (_name, shadowStorage) => {
      const sanitized = sanitizeVssMetadata({ shadowCopyId: 'set-1', shadowStorage });
      expect(sanitized).toEqual({ shadowCopyId: 'set-1', shadowStorage: [drive, noLimit] });
    });

    it('keeps only what it knows, bounded', () => {
      const many = Array.from({ length: 30 }, (_, i) => ({ ...noLimit, volume: `V${i}`, extra: { a: 1 } }));
      const sanitized = sanitizeVssMetadata({ shadowStorage: JSON.stringify([{ ...noLimit, volume: 'x'.repeat(5000) }, ...many]) }) as any;
      expect(sanitized.shadowStorage).toHaveLength(24);
      expect(sanitized.shadowStorage[0].volume).toHaveLength(128);
      expect(sanitized.shadowStorage[1]).toEqual({ ...noLimit, volume: 'V0' });
      expect(sanitized.warnings).toEqual(['7 additional shadow copy space entries were dropped']);
    });

    // A limit that cannot be read must not turn into "no limit".
    it.each([
      ['no list', '{"volume":"C:"}'],
      ['cut text', '[{"volume":"C:"'],
      ['a number', 12],
      ['a limit that is no number', JSON.stringify([{ ...drive, limitBytes: '9 GB' }])],
      ['a negative amount', JSON.stringify([{ ...drive, usedBytes: -1 }])],
      ['no drive', JSON.stringify([{ ...drive, volume: '' }, null, 'C:'])],
    ])('leaves out %s and says so', (_name, shadowStorage) => {
      const sanitized = sanitizeVssMetadata({ shadowCopyId: 'set-1', shadowStorage }) as any;
      expect(sanitized.shadowStorage).toBeUndefined();
      expect(sanitized.warnings).toHaveLength(1);
      expect(sanitized.warnings[0]).toContain('shadow copy space');
    });
  });

  it('caps oversized arrays and NAMES what it dropped in warnings', () => {
    const sanitized = sanitizeVssMetadata({
      shadowCopyId: 'set-1',
      writers: Array.from({ length: 500 }, (_, i) => ({ name: `w-${i}`, state: 'stable' })),
      unprotectedVolumes: Array.from({ length: 500 }, (_, i) => `V${i}:\\`),
    } as any) as Record<string, unknown>;

    expect((sanitized.writers as unknown[]).length).toBe(24);
    expect((sanitized.unprotectedVolumes as unknown[]).length).toBe(24);
    // Truncation is never silent.
    expect(sanitized.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('476 additional VSS writer entries were dropped'),
      expect.stringContaining('476 additional unprotected-volume entries were dropped'),
    ]));
  });

  it('NAMES ill-typed unprotectedVolumes rather than silently reporting a clean snapshot', () => {
    // The nastiest regression this function can cause: a future agent sends
    // [{volume:'D:\\'}], the filter reduces it to [], the UI's length check
    // reads "no unprotected volumes", and a degraded snapshot presents as
    // clean — #3027's exact failure mode one layer up.
    const sanitized = sanitizeVssMetadata({
      shadowCopyId: 'set-1',
      unprotectedVolumes: [{ volume: 'D:\\' }, { volume: 'E:\\' }],
    } as any) as Record<string, unknown>;

    expect(sanitized.unprotectedVolumes).toEqual([]);
    expect(sanitized.warnings).toEqual([
      expect.stringContaining('2 unprotected-volume entries were dropped: not strings'),
    ]);
    expect(String((sanitized.warnings as string[])[0])).toContain('may have read volumes live');
  });

  it('NAMES a non-list unprotectedVolumes / writers instead of dropping them quietly', () => {
    const sanitized = sanitizeVssMetadata({
      shadowCopyId: 'set-1',
      unprotectedVolumes: 'D:\\',
      writers: 'SqlServerWriter',
    } as any) as Record<string, unknown>;

    expect(sanitized.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('unprotected-volume detail was dropped'),
      expect.stringContaining('VSS writer detail was dropped'),
    ]));
  });

  it('NAMES ill-typed writer and shadow-path entries', () => {
    const sanitized = sanitizeVssMetadata({
      shadowCopyId: 'set-1',
      writers: ['SqlServerWriter', 'NTDS', { name: 'Registry', state: 'stable' }],
      exposedPaths: { 'C:\\': '\\\\?\\GLOBALROOT\\x', 'D:\\': 42 },
    } as any) as Record<string, unknown>;

    expect((sanitized.writers as unknown[]).length).toBe(1);
    expect(sanitized.exposedPaths).toEqual({ 'C:\\': '\\\\?\\GLOBALROOT\\x' });
    expect(sanitized.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('2 VSS writer entries were dropped: not objects'),
      expect.stringContaining('1 shadow-path entries were dropped: not strings'),
    ]));
  });

  it('keeps a scalar `warnings` string instead of erasing it', () => {
    // It used to be copied by the unmodeled-scalar pass and then deleted by the
    // warnings merge — the text was not ignored, it was destroyed.
    const sanitized = sanitizeVssMetadata({
      shadowCopyId: 'set-1',
      warnings: 'volume D:\\ has no shadow copy',
    } as any) as Record<string, unknown>;

    expect(sanitized.warnings).toEqual(['volume D:\\ has no shadow copy']);
  });

  it('drops the bulk containers but KEEPS unprotectedVolumes when the blob is still oversize', async () => {
    // Writers each carrying a max-length lastError blows the byte budget.
    const sanitized = sanitizeVssMetadata({
      shadowCopyId: 'set-1',
      writers: Array.from({ length: 24 }, (_, i) => ({
        name: `w-${i}`,
        state: 'failed',
        lastError: 'x'.repeat(1024),
      })),
      exposedPaths: Object.fromEntries(
        Array.from({ length: 24 }, (_, i) => [`V${i}:\\`, 'y'.repeat(1024)]),
      ),
      unprotectedVolumes: ['D:\\'],
      shadowStorage: [{ volume: 'C:', storageVolume: 'C:', usedBytes: 1, highestUsedBytes: 1 }],
      warnings: Array.from({ length: 24 }, () => 'z'.repeat(1024)),
    } as any) as Record<string, unknown>;

    expect(sanitized.writers).toBeUndefined();
    expect(sanitized.exposedPaths).toBeUndefined();
    expect(sanitized.shadowStorage).toBeUndefined();
    // The field that actually says "this snapshot is incomplete" survives.
    expect(sanitized.unprotectedVolumes).toEqual(['D:\\']);
    expect(sanitized.shadowCopyId).toBe('set-1');
    expect(sanitized.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/shadow copy space .*exceeded the size limit/),
    ]));
  });

  it('measures the size cap in BYTES, not UTF-16 code units', () => {
    // A multi-byte payload that is comfortably under the cap by `String.length`
    // but over it in actual jsonb bytes must still be bounded. Each emoji is
    // 4 UTF-8 bytes but 2 UTF-16 units.
    const sanitized = sanitizeVssMetadata({
      shadowCopyId: 'set-1',
      writers: Array.from({ length: 24 }, (_, i) => ({
        name: `w-${i}`,
        lastError: '🔥'.repeat(512),
      })),
      exposedPaths: Object.fromEntries(
        Array.from({ length: 24 }, (_, i) => [`V${i}:\\`, '🔥'.repeat(512)]),
      ),
      unprotectedVolumes: Array.from({ length: 24 }, () => '🔥'.repeat(512)),
      warnings: Array.from({ length: 24 }, () => '🔥'.repeat(512)),
    } as any);

    expect(Buffer.byteLength(JSON.stringify(sanitized), 'utf8')).toBeLessThanOrEqual(64 * 1024);
  });

  it('keeps a bounded unprotectedVolumes even in the pathological last-resort tier', () => {
    // Discarding it is the one loss that turns a degraded snapshot back into a
    // clean-looking one, so even the last resort must not.
    const sanitized = sanitizeVssMetadata({
      unprotectedVolumes: Array.from({ length: 24 }, () => '🔥'.repeat(512)),
      warnings: Array.from({ length: 24 }, () => '🔥'.repeat(512)),
    } as any) as Record<string, unknown>;

    expect(Array.isArray(sanitized.unprotectedVolumes)).toBe(true);
    expect((sanitized.unprotectedVolumes as unknown[]).length).toBeGreaterThan(0);
  });

  it('truncates a pathologically long string rather than storing it', () => {
    const sanitized = sanitizeVssMetadata({
      shadowCopyId: 'z'.repeat(50_000),
    } as any) as Record<string, unknown>;

    expect((sanitized.shadowCopyId as string).length).toBeLessThan(1_200);
    expect(sanitized.shadowCopyId).toContain('[truncated]');
  });

  it('redacts a secret an agent leaked into a VSS warning', () => {
    const sanitized = sanitizeVssMetadata({
      shadowCopyId: 'set-1',
      warnings: ['writer failed: -----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----'],
    } as any) as Record<string, unknown>;

    expect(JSON.stringify(sanitized)).not.toContain('MIIabc');
  });

  it('redacts on the pathological tier too — every exit must be redacted', () => {
    // This tier reads fields off the pre-redaction working object, so it is the
    // one path that could persist agent text raw. A guarantee with an exception
    // is not a guarantee.
    const leaked = '-----BEGIN RSA PRIVATE KEY-----\nMIIsecret\n-----END RSA PRIVATE KEY-----';
    const sanitized = sanitizeVssMetadata({
      unprotectedVolumes: [leaked, ...Array.from({ length: 23 }, () => '🔥'.repeat(512))],
      warnings: Array.from({ length: 24 }, () => '🔥'.repeat(512)),
    } as any) as Record<string, unknown>;

    expect(JSON.stringify(sanitized)).not.toContain('MIIsecret');
  });
});

describe('snapshot attestation hand-off', () => {
  const ATTESTATION = { statement: '{"v":1}' };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(txSelect).mockReturnValue(chainMock([]) as any);
    afterContextExitWork.length = 0;
    __resetBackupPredicateMissDiagnosticGuardForTests();
    findForeignSnapshotClaimMock.mockResolvedValue(null);
    attestLateAgentResultMock.mockResolvedValue(null);
    attestedJobIdForSnapshotMock.mockResolvedValue(null);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);
  });

  function arrange(opts: { existing?: Record<string, unknown> | null; baseSnapshotId?: string | null } = {}) {
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{
        id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file',
        baseSnapshotId: opts.baseSnapshotId ?? null, storageIdentity: 's3::::bucket',
      }]) as any)
      .mockReturnValue(chainMock(opts.existing ? [{ id: 'snapshot-db-1', jobId: 'job-1', fileIndexStatus: 'none' }] : []) as any);
    // (No lineage lookup: these results name no base in `snapshot`.)
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock(opts.existing ? [opts.existing] : []) as any)
      .mockReturnValue(chainMock([]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(
      chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1', fileIndexStatus: 'none' }]) as any,
    );
  }

  it('hands an agent result to the attestation step with the job pin and the expectation flag', async () => {
    arrange({ baseSnapshotId: 'base-snap' });
    const result = { snapshotId: 'provider-snap-1', filesBackedUp: 1, referencedFiles: 2, attestation: ATTESTATION } as any;
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result, dispatchExpectationVerified: true,
    });

    expect(attestAgentResultSnapshotMock).toHaveBeenCalledTimes(1);
    expect(attestAgentResultSnapshotMock).toHaveBeenCalledWith(expect.objectContaining({
      snapshotDbId: 'snapshot-db-1',
      orgId: 'org-1',
      jobId: 'job-1',
      deviceId: 'device-1',
      providerSnapshotId: 'provider-snap-1',
      storageIdentity: 's3::::bucket',
      pinnedBaseProviderSnapshotId: 'base-snap',
      dispatchExpectationVerified: true,
      result: expect.objectContaining({ attestation: ATTESTATION, referencedFiles: 2 }),
    }));
    const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({ resultProvenance: 'agent_result' }));
    expect(insertValues).not.toHaveBeenCalledWith(expect.objectContaining({ integrityStatus: expect.anything() }));
  });

  it('passes dispatchExpectationVerified=false unless the caller vouches for the dispatch', async () => {
    arrange();
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', attestation: ATTESTATION } as any,
    });
    expect(attestAgentResultSnapshotMock).toHaveBeenCalledWith(expect.objectContaining({ dispatchExpectationVerified: false }));
  });

  it('never records an attestation from reconciliation, even if the synthesized result carries one', async () => {
    arrange();
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', source: 'reconcile',
      result: { snapshotId: 'provider-snap-1', attestation: ATTESTATION } as any,
      dispatchExpectationVerified: true,
    });
    expect(attestAgentResultSnapshotMock).not.toHaveBeenCalled();
    expect(attestLateAgentResultMock).not.toHaveBeenCalled();
    const insertValues = vi.mocked(db.insert).mock.results[0]?.value?.values;
    expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
      resultProvenance: 'reconcile',
      integrityStatus: 'unattested',
    }));
  });

  it('does not rewrite provenance or the integrity projection when it updates an existing row', async () => {
    arrange({ existing: { id: 'snapshot-db-1', deviceId: 'device-1', resultProvenance: 'agent_result' } });
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', source: 'reconcile',
      result: { snapshotId: 'provider-snap-1' } as any,
    });
    const setCalls = vi.mocked(db.update).mock.results.flatMap((r) => (r.value?.set?.mock?.calls ?? []) as unknown[][]);
    for (const [values] of setCalls) {
      expect(values).not.toHaveProperty('resultProvenance');
      expect(values).not.toHaveProperty('integrityStatus');
    }
  });

  it('does not attest through the normal path a row that reconciliation created', async () => {
    arrange({ existing: { id: 'snapshot-db-1', deviceId: 'device-1', resultProvenance: 'reconcile' } });
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', attestation: ATTESTATION } as any,
      dispatchExpectationVerified: true,
    });
    expect(attestAgentResultSnapshotMock).not.toHaveBeenCalled();
  });

  it('attests again through the normal path a row an earlier agent result created (CAS decides)', async () => {
    arrange({ existing: { id: 'snapshot-db-1', deviceId: 'device-1', resultProvenance: 'agent_result' } });
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', attestation: ATTESTATION } as any,
      dispatchExpectationVerified: true,
    });
    expect(attestAgentResultSnapshotMock).toHaveBeenCalledTimes(1);
  });

  it('leaves an existing private checkpoint untouched when an ordinary result names it', async () => {
    arrange({existing: {id: 'snapshot-db-1', deviceId: 'device-1', coverageKind: 'seed_checkpoint',
      metadata: {privateSeedCheckpoint: true}}});
    const result = await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result: {snapshotId: 'provider-snap-1', filesBackedUp: 9},
    });
    expect(result.snapshotDbId).toBeNull();
    expect(vi.mocked(db.update)).toHaveBeenCalledTimes(1);
    expect(attestedJobIdForSnapshotMock).not.toHaveBeenCalled();
  });

  it('refuses to rewrite a snapshot row whose attestation belongs to another job', async () => {
    arrange({ existing: { id: 'snapshot-db-1', deviceId: 'device-1', resultProvenance: 'agent_result' } });
    attestedJobIdForSnapshotMock.mockResolvedValue('job-earlier');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed', source: 'reconcile',
      result: { snapshotId: 'provider-snap-1', filesBackedUp: 9 } as any,
    });
    expect(attestedJobIdForSnapshotMock).toHaveBeenCalledWith('snapshot-db-1');
    expect(result).toEqual({ applied: true, snapshotDbId: null, providerSnapshotId: 'provider-snap-1' });
    // Only the job UPDATE ran; the snapshot row was not rewritten.
    expect(vi.mocked(db.update)).toHaveBeenCalledTimes(1);
    expect(attestAgentResultSnapshotMock).not.toHaveBeenCalled();
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });

  it('updates a snapshot row whose attestation belongs to the same job', async () => {
    arrange({ existing: { id: 'snapshot-db-1', deviceId: 'device-1', resultProvenance: 'agent_result' } });
    attestedJobIdForSnapshotMock.mockResolvedValue('job-1');
    const result = await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', attestation: ATTESTATION } as any,
      dispatchExpectationVerified: true,
    });
    expect(result.snapshotDbId).toBe('snapshot-db-1');
    expect(attestAgentResultSnapshotMock).toHaveBeenCalledTimes(1);
  });

  it('offers a result for a job reconciliation already completed to the late attestation step only', async () => {
    vi.mocked(db.update).mockReturnValue(chainMock([]) as any);
    attestLateAgentResultMock.mockResolvedValueOnce({ snapshotDbId: 'reconciled-db-1', outcome: 'recorded' });
    const result = await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'completed',
      result: { snapshotId: 'provider-snap-1', attestation: ATTESTATION } as any,
      dispatchExpectationVerified: true,
    });
    expect(attestLateAgentResultMock).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job-1', deviceId: 'device-1', providerSnapshotId: 'provider-snap-1', dispatchExpectationVerified: true,
    }));
    expect(result).toEqual({ applied: false, snapshotDbId: 'reconciled-db-1', providerSnapshotId: 'provider-snap-1' });
    expect(db.insert).not.toHaveBeenCalled();
    expect(attestAgentResultSnapshotMock).not.toHaveBeenCalled();
    // Not an orphan: the snapshot has a row.
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('does not offer a failed result to the late attestation step', async () => {
    vi.mocked(db.update).mockReturnValue(chainMock([]) as any);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'failed',
      result: { snapshotId: 'provider-snap-1', error: 'x', attestation: ATTESTATION } as any,
      dispatchExpectationVerified: true,
    });
    expect(attestLateAgentResultMock).not.toHaveBeenCalled();
  });
});

// #7081: a published snapshot row records the key root its id was reserved
// with — copied from the reservation, never from the helper's result — and
// the root is never rewritten by a later publish of the same row.
describe('snapshot key root at publish (#7081)', () => {
  const PREFIX = 'msp/acme';

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(txSelect).mockReturnValue(chainMock([]) as any);
    findForeignSnapshotClaimMock.mockResolvedValue(null);
  });

  function arrange(existing: Record<string, unknown> | null = null) {
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', createdAt: new Date() }]) as any)
      .mockReturnValue(chainMock(existing ? [{ ...existing }] : []) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock(existing ? [existing] : []) as any)
      .mockReturnValue(chainMock([]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(
      chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any,
    );
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);
    resolveBackupProtectionForDeviceMock.mockResolvedValue(null);
  }

  const publish = (result: Record<string, unknown> = {}) => applyBackupCommandResultToJob({
    jobId: 'job-1',
    orgId: 'org-1',
    deviceId: 'device-1',
    resultStatus: 'completed',
    result: { snapshotId: 'provider-snap-1', filesBackedUp: 1, ...result },
  });

  const written = () => (vi.mocked(db.insert).mock.results[0]?.value?.values as any).mock.calls[0][0];

  it('drops a reported private checkpoint marker on ordinary publication', async () => {
    arrange();
    await publish({ metadata: { privateSeedCheckpoint: true, other: 123 } });
    expect(written().metadata).not.toHaveProperty('privateSeedCheckpoint');
    expect(written().metadata.other).toBe(123);
  });

  it.each([4, '4', 5, null])('keeps only numeric v4 in snapshot metadata (%j)', async manifestFormatVersion => {
    arrange();
    await publish({ metadata: { manifestFormatVersion, other: 123 } });
    const { metadata } = written();
    expect(metadata.other).toBe(123);
    if (manifestFormatVersion === 4) expect(metadata.manifestFormatVersion).toBe(4);
    else expect(metadata).not.toHaveProperty('manifestFormatVersion');
  });

  it('copies a prefixed reservation root onto the new row, with the physical location', async () => {
    arrange();
    loadReservationKeyRootMock.mockResolvedValue({ keyLayout: 'prefixed_flat', keyPrefix: PREFIX });
    await publish();
    expect(loadReservationKeyRootMock).toHaveBeenCalledWith('provider-snap-1');
    expect(written()).toMatchObject({ keyLayout: 'prefixed_flat', keyPrefix: PREFIX, location: `${PREFIX}/snapshots/provider-snap-1` });
  });

  it('records legacy_flat with no reservation (legacy ids), keeping today\'s location', async () => {
    arrange();
    loadReservationKeyRootMock.mockResolvedValue(null);
    await publish({ snapshot: { id: 'provider-snap-1', metadata: { storagePrefix: 's3://b/legacy/snapshots/provider-snap-1' } } });
    expect(written()).toMatchObject({ keyLayout: 'legacy_flat', keyPrefix: null });
  });

  it('ignores a helper-reported keyLayout and metadata.storagePrefix for the root', async () => {
    arrange();
    loadReservationKeyRootMock.mockResolvedValue({ keyLayout: 'prefixed_flat', keyPrefix: PREFIX });
    await publish({
      keyLayout: 'legacy_flat',
      keyPrefix: 'evil',
      metadata: { storagePrefix: 'evil/snapshots/provider-snap-1' },
      snapshot: { id: 'provider-snap-1', metadata: { storagePrefix: 'evil/snapshots/provider-snap-1' } },
    });
    expect(written()).toMatchObject({ keyLayout: 'prefixed_flat', keyPrefix: PREFIX, location: `${PREFIX}/snapshots/provider-snap-1` });
  });

  it.each([
    { attestedJobId: 'job-1', recorded: 4, reported: undefined },
    { attestedJobId: null, recorded: 4, reported: undefined },
    { attestedJobId: null, recorded: 3, reported: 4 },
  ])('preserves numeric format on replay (%j)', async ({ attestedJobId, recorded, reported }) => {
    arrange({
      id: 'snapshot-db-1', jobId: 'job-1', deviceId: 'device-1', resultProvenance: 'agent_result',
      metadata: { manifestFormatVersion: recorded },
    });
    attestedJobIdForSnapshotMock.mockResolvedValueOnce(attestedJobId);
    await publish({ metadata: { manifestFormatVersion: reported } });
    const sets = vi.mocked(db.update).mock.results
      .flatMap(r => r.value?.set?.mock?.calls.map(([values]: [Record<string, unknown>]) => values) ?? []);
    const update = sets.find(v => 'snapshotId' in v && 'metadata' in v);
    expect(sets.find(v => 'legalHold' in v).metadata.manifestFormatVersion).toBe(recorded);
    const query = new PgDialect().sqlToQuery(update.metadata).sql;
    expect(query).toContain("->'manifestFormatVersion') = 'number'");
    expect(query).toContain("jsonb_build_object('manifestFormatVersion',");
  });

  it('never writes the root when it updates an existing row', async () => {
    arrange({ id: 'snapshot-db-1', deviceId: 'device-1', resultProvenance: 'agent_result', keyLayout: 'legacy_flat', keyPrefix: null });
    loadReservationKeyRootMock.mockResolvedValue({ keyLayout: 'prefixed_flat', keyPrefix: PREFIX });
    await publish();
    expect(db.insert).not.toHaveBeenCalled();
    const sets = vi.mocked(db.update).mock.results
      .flatMap((r) => ((r.value as any)?.set?.mock?.calls ?? []).map((c: unknown[]) => c[0] as Record<string, unknown>));
    const snapshotSet = sets.find((v) => 'snapshotId' in v);
    expect(snapshotSet).toBeDefined();
    expect(snapshotSet).not.toHaveProperty('keyLayout');
    expect(snapshotSet).not.toHaveProperty('keyPrefix');
  });
});

describe('recoverable index drops are not job warnings (#11026)', () => {
  const NOTE = 'snapshot file index omitted (17950 entries): the result exceeded the 4934464 byte server result budget, so per-file restore browsing is unavailable for this snapshot';
  const onSnapshotFileIndex = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    resolveBackupProtectionForDeviceMock.mockReset();
    vi.mocked(txSelect).mockReturnValue(chainMock([]) as any);
    vi.mocked(db.delete).mockReturnValue(chainMock([]) as any);
    setBackupMetricsRecorder({ onSnapshotFileIndex });
  });
  afterEach(() => setBackupMetricsRecorder(null));

  function mockSuccessPath() {
    vi.mocked(db.update)
      .mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1', backupType: 'file', backupMode: 'file' }]) as any)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([]) as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([]) as any)
      .mockReturnValueOnce(chainMock([{ featureLinkId: 'feature-1', policyId: null, deviceId: 'device-1' }]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([{ id: 'snapshot-db-1', jobId: 'job-1', snapshotId: 'provider-snap-1' }]) as any);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({ daily: true });
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    vi.mocked(computeExpiresAt).mockReturnValue(null);
  }

  const complete = (warning: string) => applyBackupCommandResultToJob({
    jobId: 'job-1',
    orgId: 'org-1',
    deviceId: 'device-1',
    resultStatus: 'completed',
    result: { snapshotId: 'provider-snap-1', filesBackedUp: 17950, warning, snapshot: { id: 'provider-snap-1', files: [] } } as any,
  });
  const jobSet = () => vi.mocked(db.update).mock.results[0]?.value?.set.mock.calls[0][0] as { errorLog: unknown; seedResult: SQL };
  const snapshotValues = () => vi.mocked(db.insert).mock.results[0]?.value?.values.mock.calls[0][0] as { metadata: Record<string, unknown> };

  it('a completed result carrying only the note persists no error log, records the count, and counts once', async () => {
    mockSuccessPath();
    await complete(`bounded: ${NOTE}`);
    expect(jobSet().errorLog).toBeNull();
    const cleanup = new PgDialect().sqlToQuery(jobSet().seedResult).sql;
    expect(cleanup).toContain("- 'seedPhase'");
    expect(cleanup).toContain("- 'agentRestarted'");
    expect(snapshotValues().metadata.fileIndexInlineDroppedEntries).toBe(17950);
    expect(onSnapshotFileIndex).toHaveBeenCalledTimes(1);
    expect(onSnapshotFileIndex).toHaveBeenCalledWith('inline_dropped', 'dropped', 1);
  });

  it('a warning with other text keeps that text', async () => {
    mockSuccessPath();
    await complete(`vss warning || bounded: ${NOTE}`);
    expect(jobSet().errorLog).toBeNull();
    expect(writtenResult(jobSet().seedResult)).toEqual({ warning: 'vss warning' });
    expect(snapshotValues().metadata.fileIndexInlineDroppedEntries).toBe(17950);
  });

  it('a result without the note records no count and no metadata key', async () => {
    mockSuccessPath();
    await complete('vss warning');
    expect(jobSet().errorLog).toBeNull();
    expect(writtenResult(jobSet().seedResult)).toEqual({ warning: 'vss warning' });
    expect(snapshotValues().metadata).not.toHaveProperty('fileIndexInlineDroppedEntries');
    expect(onSnapshotFileIndex).not.toHaveBeenCalled();
  });

  it("a failed job's error log also omits the note", async () => {
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'failed',
      result: { error: 'disk full', warning: `vss warning || bounded: ${NOTE}` } as any,
    });
    const errorLog = (updateChain.set.mock.calls[0][0] as { errorLog: string }).errorLog;
    expect(errorLog).toBe('disk full; vss warning');
    expect(new PgDialect().sqlToQuery(updateChain.set.mock.calls[0][0].seedResult).sql).toContain("- 'seedPhase'");
    expect(errorLog).not.toContain('snapshot file index');
  });

  it("a failed job whose only warning is the note keeps the error alone", async () => {
    const updateChain = chainMock([{ id: 'job-1', orgId: 'org-1', configId: null, backupType: 'file' }]);
    vi.mocked(db.update).mockReturnValue(updateChain as any);
    await applyBackupCommandResultToJob({
      jobId: 'job-1', orgId: 'org-1', deviceId: 'device-1', resultStatus: 'failed',
      result: { error: 'disk full', warning: `bounded: ${NOTE}` } as any,
    });
    expect((updateChain.set.mock.calls[0][0] as { errorLog: string }).errorLog).toBe('disk full');
  });
});

// #11772: a committed backup result asks the backup_destination health source
// to look again soon (the nudge coalesces per kind), after commit only.
describe('backup destination health nudge (#11772)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(txSelect).mockReturnValue(chainMock([]) as any);
    afterContextExitWork.length = 0;
    findForeignSnapshotClaimMock.mockResolvedValue(null);
  });

  it('nudges once the applied result commits, never before', async () => {
    vi.mocked(db.update).mockReturnValueOnce(chainMock([{ id: 'job-1', orgId: 'org-1', configId: 'config-1' }]) as any);

    const result = await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'failed',
      result: { error: 'storage session: storage answered status 403 (AccessDenied)' } as any,
    });

    expect(result.applied).toBe(true);
    expect(nudgeConnectionHealth).not.toHaveBeenCalled();
    expect(afterContextExitWork.map((t) => t.label)).toContain('backupDestinationHealth.nudge');
    await flushAfterContextExit();
    expect(nudgeConnectionHealth).toHaveBeenCalledTimes(1);
    expect(nudgeConnectionHealth).toHaveBeenCalledWith('backup_destination');
  });

  it('does not nudge for a result that was not applied', async () => {
    vi.mocked(db.update).mockReturnValue(chainMock([]) as any);
    vi.mocked(txSelect).mockReturnValue(chainMock([{ deviceId: 'device-1', orgId: 'org-1', status: 'cancelled' }]) as any);

    const result = await applyBackupCommandResultToJob({
      jobId: 'job-1',
      orgId: 'org-1',
      deviceId: 'device-1',
      resultStatus: 'failed',
      result: { error: 'storage session: storage answered status 403' } as any,
    });

    expect(result.applied).toBe(false);
    await flushAfterContextExit();
    expect(nudgeConnectionHealth).not.toHaveBeenCalled();
  });
});

describe('buildSnapshotLabel — Hyper-V kinds (#13125 W05a)', () => {
  const at = new Date('2025-12-04T16:50:00.000Z');

  it('labels a hyperv_checkpoint snapshot with its VM name', () => {
    expect(buildSnapshotLabel({ backupKind: 'hyperv_checkpoint', vmName: 'APP01' }, at)).toBe('Hyper-V APP01 2025-12-04');
  });

  it('labels a hyperv_export snapshot as before', () => {
    expect(buildSnapshotLabel({ backupKind: 'hyperv_export', vmName: 'APP01' }, at)).toBe('Hyper-V APP01 2025-12-04');
  });

  it('falls back to the generic label without a VM name or with an unknown kind', () => {
    expect(buildSnapshotLabel({ backupKind: 'hyperv_checkpoint' }, at)).toBe('Backup 2025-12-04');
    expect(buildSnapshotLabel({ backupKind: 'hyperv_other', vmName: 'APP01' }, at)).toBe('Backup 2025-12-04');
  });
});

describe('automatic incremental results', () => {
  const echoes = {seedSeriesId: null, seedOrdinal: 1, seedBaseEpoch: 0};
  const dispatch = {autoSlice: true, orgId: 'org-1', baseSnapshotDbId: 'parent', baseManifestSha256: 'a'.repeat(64),
    layoutFingerprint: 'b'.repeat(64), filterFingerprint: 'c'.repeat(64), dispatchedAt: new Date(0).toISOString()};
  const job = {id: 'job-1', orgId: 'org-1', deviceId: 'device-1', status: 'running', configId: 'config',
    storageIdentity: 'storage', baseSnapshotId: 'base', seedSliceKind: 'reconcile', ...echoes, seedResult: {dispatch}};
  const fit = {...echoes, seedFit: true as const, snapshot: {id: 'snap', baseSnapshotId: 'base', formatVersion: 2}};
  function attestation(parentSnapshotId: string | null) {
    return {statement: JSON.stringify({v: 1, snapshotId: 'snap', jobId: job.id, agentId: 'agent',
      dispatchedBaseSnapshotId: 'base', parentSnapshotId, keyLayout: 'legacy_flat',
      objects: [{role: 'manifest', key: 'snapshots/snap/manifest.json', sha256: 'a'.repeat(64), size: 10}]})};
  }
  const args = {jobId: job.id, orgId: job.orgId, deviceId: job.deviceId, resultStatus: 'completed' as const,
    dispatchExpectationVerified: true};
  function setup(row: unknown) {
    vi.resetAllMocks();
    txSelect.mockReturnValue(chainMock([row]));
    const write = chainMock([row]);
    vi.mocked(db.update).mockReturnValue(write as never);
    vi.mocked(db.select).mockReturnValue(chainMock([]) as never);
    vi.mocked(db.insert).mockReturnValue(chainMock([]) as never);
    findForeignSnapshotClaimMock.mockResolvedValue(null);
    return write;
  }
  it('publishes an ordinary result when verification closed the retry series', async () => {
    const row = {...job, seedSeriesId: 'series', seedResult: {dispatch: {...dispatch, retrySeriesId: 'series'}}};
    const write = setup(row);
    allowedSnapshotIdsForJobMock.mockResolvedValueOnce(['snap']);
    txSelect.mockReturnValueOnce(chainMock([row])).mockReturnValueOnce(chainMock([{version: '0.130.0'}]));
    txExecute.mockResolvedValueOnce([]).mockResolvedValueOnce([{id: 'parent', reason: 'closed_retry'}]);
    vi.mocked(db.select).mockReturnValueOnce(chainMock([{id: 'parent'}]) as never);
    const insert = chainMock([{id: 'published', jobId: job.id, snapshotId: 'snap'}]);
    vi.mocked(db.insert).mockReturnValue(insert as never);
    const outcome = await applyBackupCommandResultToJob({...args, agentStatus: 'completed', result: fit});
    expect(outcome.snapshotDbId).toBe('published');
    expect(insert.values.mock.calls[0][0]).not.toHaveProperty('seedSeriesId');
    expect(write.set).toHaveBeenCalledWith(expect.objectContaining({status: 'completed', seedSeriesId: null, seedOrdinal: null}));
  });

  it.each(['completed', 'partial'])('takes the normal incremental path for a %s fit', async agentStatus => {
    const write = setup(job);
    allowedSnapshotIdsForJobMock.mockResolvedValueOnce(['snap']);
    txSelect.mockReturnValueOnce(chainMock([job])).mockReturnValueOnce(chainMock([{version: '0.130.0'}]));
    txExecute.mockResolvedValueOnce([]).mockResolvedValueOnce([{id: 'parent'}]);
    vi.mocked(db.select).mockReturnValueOnce(chainMock([{id: 'parent'}]) as never)
      .mockReturnValueOnce(chainMock([]) as never)
      .mockReturnValueOnce(chainMock([{featureLinkId: null, policyId: null, deviceId: 'device-1'}]) as never);
    const insert = chainMock([{id: 'published', jobId: 'job-1', snapshotId: 'snap'}]);
    vi.mocked(db.insert).mockReturnValue(insert as never);
    vi.mocked(applyGfsTagsToSnapshot).mockResolvedValue({daily: true});
    vi.mocked(resolveGfsConfigForJob).mockResolvedValue(null);
    resolveBackupProtectionForDeviceMock.mockResolvedValue(null);
    const outcome = await applyBackupCommandResultToJob({...args, agentStatus, result: {
      ...fit, uploadedBytes: 0, filesBackedUp: 1, bytesBackedUp: 100, referencedFiles: 1, referencedBytes: 100,
    }});
    expect(outcome.snapshotDbId).toBe('published');
    expect(txSelect.mock.results[1]!.value.for).toHaveBeenCalledWith('key share');
    expect(write.set).toHaveBeenCalledWith(expect.objectContaining({status: agentStatus, totalSize: 100, transferredSize: 0,
      fileCount: 1, seedOrdinal: null, seedBaseEpoch: null, seedSeriesId: null, seedSliceKind: null, seedResult: {uploadCountReported: true}}));
    expect(insert.values.mock.calls[0][0]).toMatchObject({isIncremental: true, parentSnapshotId: 'parent', fileCount: 1, size: 100});
    expect(insert.values.mock.calls[0][0]).not.toHaveProperty('coverageKind');
    expect(applyGfsTagsToSnapshot).toHaveBeenCalledOnce();
    expect(computeExpiresAt).toHaveBeenCalledOnce();
    expect(attestAgentResultSnapshotMock).toHaveBeenCalledOnce();
  });

  it.each([
    ['declined incremental', {seedDeclinedReason: 'ordinary_run'}, 'base'],
    ['declined full', {seedDeclinedReason: 'ordinary_run'}, null],
    ['legacy full', {seedStopReason: 'base_unavailable'}, null],
  ] as const)('publishes a %s with ordinary accounting', async (_, fields, parent) => {
    const write = setup(job);
    allowedSnapshotIdsForJobMock.mockResolvedValueOnce(['snap']);
    const device = chainMock([{version: '0.130.0', agentId: 'agent'}]);
    txSelect.mockReturnValueOnce(chainMock([job])).mockReturnValueOnce(device);
    txExecute.mockResolvedValueOnce([]).mockResolvedValueOnce([{id: 'parent'}]);
    if (parent) vi.mocked(db.select).mockReturnValueOnce(chainMock([{id: 'parent'}]) as never);
    const insert = chainMock([{id: 'published', jobId: 'job-1', snapshotId: 'snap'}]);
    vi.mocked(db.insert).mockReturnValue(insert as never);
    const result = backupCommandResultSchema.parse({...echoes, ...fields, attestation: attestation(parent),
      snapshot: {id: 'snap', formatVersion: 2, baseSnapshotId: parent ?? undefined}});
    const out = await applyBackupCommandResultToJob({...args, agentStatus: 'completed', result});
    expect(out.snapshotDbId).toBe('published');
    expect(device.for).toHaveBeenCalledWith('key share');
    expect(write.set).toHaveBeenCalledWith(expect.objectContaining({status: 'completed', seedOrdinal: null, seedSliceKind: null}));
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({isIncremental: !!parent, parentSnapshotId: parent && 'parent'}));
  });

  it.each([false, true])('completes a skipped ordinary run without a snapshot (retry %s)', async retry => {
    const row = retry ? {...job, featureLinkId: 'link', seedSeriesId: 'series', seedResult: {dispatch: {...dispatch, retrySeriesId: 'series'}}} : job;
    const write = setup(row);
    txSelect.mockReturnValueOnce(chainMock([row])).mockReturnValueOnce(chainMock([{version: '0.130.0'}]));
    txExecute.mockResolvedValueOnce([]).mockResolvedValueOnce([{id: 'parent'}]);
    const out = await applyBackupCommandResultToJob({...args, agentStatus: 'skipped',
      result: {...echoes, seedDeclinedReason: 'ordinary_run'}});
    expect(out).toMatchObject({applied: true, snapshotDbId: null});
    expect(write.set).toHaveBeenCalledWith(expect.objectContaining({status: 'completed', seedSeriesId: null}));
    expect(db.insert).not.toHaveBeenCalled();
    if (retry) {
      expect(write.set).toHaveBeenCalledWith(expect.objectContaining({nextEligibleAt: expect.any(Date)}));
      const updates: [{nextEligibleAt?: Date}][] = write.set.mock.calls;
      const due = updates.find(([data]) => data.nextEligibleAt)![0].nextEligibleAt!;
      expect(+due).toBeGreaterThan(Date.now());
      expect(due.getUTCDay()).toBe(2);
      expect(due.toISOString()).toContain('T05:35:00.000Z');
    }
  });

  it.each([
    ['missing expectation', {}], ['unstamped', {}], ['wrong epoch', {seedBaseEpoch: 2}],
    ['also fit', {seedFit: true}], ['coverage', {seedCoverageKind: 'seed_checkpoint'}],
  ] as const)('declines a contradictory skipped result (%s)', async (reason, fields) => {
    const write = setup(reason === 'unstamped' ? {...job, seedResult: null} : job);
    await applyBackupCommandResultToJob({...args, agentStatus: 'skipped',
      dispatchExpectationVerified: reason !== 'missing expectation',
      result: {...echoes, seedDeclinedReason: 'ordinary_run', ...fields}});
    expect(write.set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({status: 'failed'}));
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('keeps a fit with unreadable verification details', async () => {
    setup(job);
    allowedSnapshotIdsForJobMock.mockResolvedValueOnce(['snap']);
    txSelect.mockReturnValueOnce(chainMock([job])).mockReturnValueOnce(chainMock([{version: '0.130.0'}]));
    txExecute.mockResolvedValueOnce([]).mockResolvedValueOnce([{id: 'parent'}]);
    vi.mocked(db.select).mockReturnValueOnce(chainMock([{id: 'parent'}]) as never);
    vi.mocked(db.insert).mockReturnValue(chainMock([{id: 'published', jobId: job.id, snapshotId: 'snap'}]) as never);
    const result = {...fit, attestation: {statement: '{"v":2}'}};
    expect((await applyBackupCommandResultToJob({...args, result})).snapshotDbId).toBe('published');
    expect(attestAgentResultSnapshotMock).toHaveBeenCalledOnce();
  });

  it('keeps the stored dispatch for storage reconciliation after a failed command', async () => {
    const write = setup(job);
    await applyBackupCommandResultToJob({...args, resultStatus: 'failed', agentStatus: 'failed', result: fit});
    const query = new PgDialect().sqlToQuery(write.set.mock.calls[0][0].seedResult);
    expect(query.sql).toContain("->'dispatch'");
  });

  it('identifies a device move from the dispatch organization', async () => {
    const write = setup({...job, seedResult: {dispatch: {...dispatch, orgId: 'previous'}}});
    allowedSnapshotIdsForJobMock.mockResolvedValueOnce(['snap']);
    await applyBackupCommandResultToJob({...args, result: fit});
    expect(write.set).toHaveBeenCalledWith(expect.objectContaining({seedResult: expect.objectContaining({autoRefusal: 'device_changed'})}));
  });

  it('keeps the retry pending and requests object lock before publication commits', async () => {
    afterContextExitWork.length = 0;
    const retry = {...job, seedSeriesId: 'series', seedResult: {dispatch: {...dispatch, retrySeriesId: 'series'}}};
    const write = setup(retry);
    allowedSnapshotIdsForJobMock.mockResolvedValueOnce(['snap']);
    txSelect.mockReturnValueOnce(chainMock([retry])).mockReturnValueOnce(chainMock([{version: '0.130.0'}]));
    txExecute.mockResolvedValueOnce([]).mockResolvedValueOnce([{id: 'parent'}]);
    vi.mocked(db.select).mockReturnValueOnce(chainMock([{id: 'parent'}]) as never)
      .mockReturnValueOnce(chainMock([]) as never)
      .mockReturnValueOnce(chainMock([{featureLinkId: 'link', deviceId: job.deviceId}]) as never)
      .mockReturnValueOnce(chainMock([{provider: 's3', providerConfig: {}}]) as never);
    resolveBackupProtectionForDeviceMock.mockResolvedValue({immutabilityMode: 'provider', immutableDays: 14, legalHold: true});
    vi.mocked(checkBackupProviderCapabilities).mockResolvedValue({objectLock: {supported: true, error: null}});
    const insert = chainMock([{id: 'published', jobId: job.id, snapshotId: 'snap'}]);
    vi.mocked(db.insert).mockReturnValue(insert as never);
    expect((await applyBackupCommandResultToJob({...args, result: fit})).snapshotDbId).toBe('published');
    expect(checkBackupProviderCapabilities).toHaveBeenCalledOnce();
    expect(write.set).toHaveBeenCalledWith(expect.objectContaining({pendingSnapshotDbId: 'published'}));
    expect(write.set).not.toHaveBeenCalledWith(expect.objectContaining({closedAt: expect.any(Date)}));
    expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({seedSeriesId: 'series', seedOrdinal: 1}));
    expect(write.set).toHaveBeenCalledWith(expect.objectContaining({legalHold: true, isImmutable: true, immutabilityEnforcement: 'provider'}));
    expect(applyBackupSnapshotImmutability).toHaveBeenCalledOnce();
    await flushAfterContextExit();
    expect(applyBackupSnapshotImmutability).toHaveBeenCalledOnce();
  });

  it('uses the stored automatic retry stamp for an intentional stop with a null series echo', async () => {
    const write = setup(job);
    await applyBackupCommandResultToJob({...args, resultStatus: 'failed', agentStatus: 'stopped',
      result: {...echoes, seedStopReason: 'stop_requested'}});
    const query = new PgDialect().sqlToQuery(write.set.mock.calls[0][0].seedResult);
    expect(query.sql).toContain('autoSlice');
    expect(query.params).toContainEqual(expect.stringContaining('"emptySlice":true'));
  });

  it('allows a stored manifest without coverage only for ordinary jobs or an automatic first slice', async () => {
    const write = setup(job);
    await applyBackupCommandResultToJob({...args, source: 'reconcile', result: {snapshot: fit.snapshot}});
    expect(new PgDialect().sqlToQuery(write.where.mock.calls[0][0]).sql).toContain('autoSlice');
    write.set.mockClear();
    await applyBackupCommandResultToJob({...args, source: 'reconcile', result: {snapshot: {...fit.snapshot, coverageKind: 'selection_complete'}}});
    expect(write.set).not.toHaveBeenCalled();
  });

  it.each([
    ['dispatch_unconfirmed', fit, false],
    ['reservation_mismatch', fit, true],
    ['stamp_mismatch', fit, true],
    ['base_unavailable', fit, true],
    ['newer_backup', fit, true],
    ['series_changed', fit, true],
    ['incomplete_result', {...echoes, snapshot: fit.snapshot}, true],
    ['attestation_mismatch', {...fit, attestation: attestation(null)}, true],
    ['device_changed', fit, true],
    ['echo_mismatch', {...fit, seedBaseEpoch: 3}, true],
    ['unexpected_coverage', {...fit, seedCoverageKind: 'seed_checkpoint'}, true],
    ['parent_mismatch', {...fit, snapshot: {id: 'snap'}}, true],
  ] as const)('reports %s to logs and the counter with only a code label', async (code, result, verified) => {
    const row = code === 'stamp_mismatch' ? {...job, seedResult: null} : job;
    const write = setup(row);
    txSelect.mockReturnValueOnce(chainMock([row])).mockReturnValueOnce(chainMock(
      code === 'device_changed' ? [] : [{version: '0.130.0', agentId: 'agent'}],
    ));
    const reason = code === 'series_changed' || code === 'newer_backup' ? code : null;
    txExecute.mockResolvedValueOnce([]).mockResolvedValueOnce(code === 'base_unavailable' ? [] : [{id: 'parent', reason}]);
    allowedSnapshotIdsForJobMock.mockResolvedValueOnce(code === 'reservation_mismatch' ? ['other'] : ['snap']);
    const {metricsRegistry} = await import('./metricsRegistry');
    const metric = () => metricsRegistry.getSingleMetric('breeze_backup_auto_slice_refusals_total')?.get();
    const before = (await metric())?.values.find(v => v.labels.code === code)?.value ?? 0;
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await applyBackupCommandResultToJob({...args, result, dispatchExpectationVerified: verified});
      expect(write.set).toHaveBeenCalledWith(expect.objectContaining({status: 'failed', seedResult: expect.objectContaining({autoRefusal: code})}));
      expect(log).toHaveBeenCalledWith(expect.stringContaining('backup'), expect.objectContaining({code, jobId: job.id}));
      if (code === 'newer_backup') expect(log.mock.calls[0]![0]).not.toMatch(/retry/i);
      expect((await metric())?.values).toContainEqual(expect.objectContaining({labels: {code}, value: before + 1}));
    } finally {
      log.mockRestore();
    }
  });

  it.each(['changed parent', 'lost selection'])('fails a fit after %s', async reason => {
    const write = setup(job);
    allowedSnapshotIdsForJobMock.mockResolvedValueOnce(['snap']);
    txSelect.mockReturnValueOnce(chainMock([job])).mockReturnValueOnce(chainMock([{version: '0.130.0', agentId: 'agent'}]));
    txExecute.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await applyBackupCommandResultToJob({...args, result: {...fit, attestation: attestation(reason === 'changed parent' ? null : 'base')}});
    expect(write.set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({status: 'failed', errorLog: expect.stringMatching(/retry/i)}));
    expect(db.insert).not.toHaveBeenCalled();
    if (reason === 'changed parent') {
      expect(txExecute).not.toHaveBeenCalled();
    } else {
      const query = new PgDialect().sqlToQuery(txExecute.mock.calls[1]![0]);
      expect(query.params).toEqual(expect.arrayContaining([dispatch.baseSnapshotDbId, dispatch.baseManifestSha256,
        dispatch.dispatchedAt, job.id, 'snap', job.orgId, job.deviceId, job.storageIdentity]));
      expect(query.sql).toContain("a.status = 'verified'");
      expect(query.sql).toContain('r.current_job_id =');
      expect(query.sql).toContain('"b".seed_dropped_at is null');
      expect(query.sql).toContain('NOT EXISTS (SELECT 1 FROM backup_snapshot_retirements');
      expect(query.sql).toContain('"b".seed_promoted_at is not null');
      expect(new PgDialect().sqlToQuery(txExecute.mock.calls[0]![0]).sql).toContain('pg_advisory_xact_lock');
      expect(query.sql).toContain("r.state IN ('reserved', 'sealing', 'abandoned')");
      expect(query.sql).toContain('newer.completed_at >=');
      expect(query.sql).toContain('NOT EXISTS (SELECT 1 FROM active)');
    }
  });

  it('does not complete a fit or close its retry series if insertion loses the reservation', async () => {
    const retry = {...job, seedSeriesId: 'series', seedResult: {dispatch: {...dispatch, retrySeriesId: 'series'}}};
    const write = setup(retry);
    allowedSnapshotIdsForJobMock.mockResolvedValueOnce(['snap']);
    txSelect.mockReturnValueOnce(chainMock([retry])).mockReturnValueOnce(chainMock([{version: '0.130.0'}]));
    txExecute.mockResolvedValueOnce([]).mockResolvedValueOnce([{id: 'parent'}]);
    vi.mocked(db.select).mockReturnValueOnce(chainMock([{id: 'parent'}]) as never);
    const insert = chainMock([]);
    insert.values.mockImplementation(() => {
      throw Object.assign(new Error('already published'), {code: '23505', constraint_name: 'backup_snapshot_id_reservations_pkey'});
    });
    vi.mocked(db.insert).mockReturnValue(insert as never);
    expect(await applyBackupCommandResultToJob({...args, result: fit})).toMatchObject({snapshotDbId: null});
    expect(insert.values).toHaveBeenCalledOnce();
    expect(write.set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({status: 'failed', errorLog: expect.stringMatching(/retry/i)}));
  });

  it('returns the original snapshot for a repeated fit after clearing the stamp', async () => {
    const write = setup({...job, seedOrdinal: null, seedSliceKind: null, seedResult: null, status: 'completed'});
    txSelect.mockReturnValueOnce(chainMock([{status: 'completed'}])).mockReturnValueOnce(chainMock([{id: 'published'}]));
    expect(await applyBackupCommandResultToJob({...args, result: fit})).toMatchObject({applied: false, snapshotDbId: 'published'});
    expect(write.set).not.toHaveBeenCalled();
  });

  it.each(['unstamped', 'lost dispatch', 'decline with coverage'])('refuses a checkpoint for %s', async reason => {
    const row = reason === 'unstamped' ? {...job, seedOrdinal: null, seedSliceKind: null, seedResult: null}
      : reason === 'lost dispatch' ? {...job, seedResult: null} : job;
    const write = setup(row);
    allowedSnapshotIdsForJobMock.mockResolvedValueOnce(['snap']);
    const result = reason === 'decline with coverage'
      ? {...echoes, seedDeclinedReason: 'unsupported_destination' as const, snapshot: {...fit.snapshot, coverageKind: 'seed_checkpoint' as const}}
      : {...echoes, snapshot: fit.snapshot, seedCoverageKind: 'seed_checkpoint' as const,
        seedCaptureStartedAt: '2026-12-14T00:00:00Z', seedCaptureEndedAt: '2026-12-14T00:01:00Z',
        seedCutoffAt: '2026-12-14T00:01:00Z', seedBytesRemaining: 1, seedFilesCovered: 1, seedBytesCovered: 10,
        seedFilesInventoried: 2, seedBytesInventoried: 20, seedFilesCarried: 0, seedFilesReplaced: 1,
        seedFilesDroppedByFilter: 0, seedFilesDroppedDeleted: 0, seedInventoryComplete: false,
        seedStopReason: 'slice_time' as const, seedUnknownSubtrees: 0, seedOutstandingFiles: 0, seedLiveRoots: 0};
    const publish = vi.spyOn(await import('./backupSeedPromotion'), 'publishSeedSnapshot').mockResolvedValue(null);
    try {
      await applyBackupCommandResultToJob({...args, result});
      expect(write.set).toHaveBeenCalledWith(expect.objectContaining({status: 'failed', errorLog: expect.stringMatching(/backup.*retry/i)}));
      expect(publish).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
    }
  });

  it.each([
    ['ordinary job', {...job, ...{seedSliceKind: null, seedResult: null, seedOrdinal: null}}, fit],
    ['old stamp', {...job, seedSliceKind: 'seed', seedResult: null}, fit],
    ['wrong ordinal', job, {...fit, seedOrdinal: 2}],
    ['wrong epoch', job, {...fit, seedBaseEpoch: 1}],
    ['missing series echo', job, {...fit, seedSeriesId: undefined}],
    ['checkpoint', job, {...fit, seedCoverageKind: 'seed_checkpoint'}],
    ['snapshot coverage', job, {...fit, snapshot: {...fit.snapshot, coverageKind: 'selection_complete'}}],
    ['counter', job, {...fit, seedFilesCovered: 0}],
    ['wrong parent', job, {...fit, snapshot: {...fit.snapshot, baseSnapshotId: 'different'}}],
    ['another org', {...job, orgId: 'other'}, fit],
    ['no reservation', job, fit],
    ['conflicting snapshot ids', job, {...fit, snapshotId: 'different'}],
    ['missing expectation', job, fit],
    ['contradictory decline', job, {...fit, seedDeclinedReason: 'ordinary_run'}],
    ['unconfirmed decline', job, {...echoes, seedDeclinedReason: 'ordinary_run', snapshot: fit.snapshot}],
    ['unstamped decline', {...job, seedSliceKind: null, seedResult: null, seedOrdinal: null},
      {...echoes, seedDeclinedReason: 'ordinary_run', snapshot: fit.snapshot}],
    ['decline without reservation', job, {...echoes, seedDeclinedReason: 'ordinary_run', snapshot: fit.snapshot}],
    ['decline with coverage', job, {...echoes, seedDeclinedReason: 'ordinary_run', snapshot: {...fit.snapshot, coverage: {ordinal: 1}}}],
    ['full with references', job, {...echoes, seedDeclinedReason: 'ordinary_run', snapshot: {id: 'snap'}, referencedFiles: 1}],
    ['old full with parent', job, {...echoes, seedStopReason: 'base_unavailable', snapshot: fit.snapshot}],
  ] as const)('fails a fit with %s without publishing', async (reason, row, result) => {
    const write = setup(row);
    allowedSnapshotIdsForJobMock.mockResolvedValueOnce(reason.includes('reservation') ? null : ['snap']);
    await applyBackupCommandResultToJob({...args, result,
      dispatchExpectationVerified: !['missing expectation', 'unconfirmed decline'].includes(reason)});
    expect(write.set).toHaveBeenCalledWith(expect.objectContaining({status: 'failed', errorLog: expect.stringMatching(/backup.*retry/i)}));
    expect(db.insert).not.toHaveBeenCalled();
  });
});
