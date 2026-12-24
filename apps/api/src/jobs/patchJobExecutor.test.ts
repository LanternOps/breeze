import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const shared = vi.hoisted(() => ({
  getJobMock: vi.fn(),
  addMock: vi.fn(),
  closeMock: vi.fn(),
  processorRef: undefined as any,
  processorRefs: {} as Record<string, any>,
  // #6632: depth of open system DB contexts (each is one Postgres transaction
  // in production). Tracked by a plain function, NOT vi.fn, so the suites that
  // call vi.resetAllMocks() cannot wipe its passthrough implementation.
  txDepth: 0,
  // Depth of open `withDbTransaction` savepoints, tracked the same way: a
  // read whose failure the executor catches must run inside one (CLAUDE.md).
  savepointDepth: 0,
  // Set by a test to make the next system context fail as it ends, after its
  // callback returned: the transaction rolls back.
  failCommit: false,
}));

vi.mock('bullmq', () => ({
  Queue: class {
    getJob = shared.getJobMock;
    add = shared.addMock;
    close = shared.closeMock;
  },
  Worker: class {
    close = shared.closeMock;
    constructor(name: string, processor: unknown) {
      shared.processorRefs[name] = processor;
      if (!shared.processorRef) {
        shared.processorRef = processor;
      }
    }
  },
  Job: class {},
  DelayedError: class DelayedError extends Error {
    constructor(message?: string) {
      super(message);
      this.name = 'DelayedError';
    }
  },
}));

vi.mock('../db', () => {
  const db: Record<string, unknown> = {
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
  };
  // Both `recordDeviceQueued` and the shared finalizer wrap their writes in a
  // transaction; run the callback against the same doubles.
  db.transaction = vi.fn((fn: (tx: unknown) => unknown) => fn(db));
  // Each system context is one transaction in production. Tracked so #6632's
  // tests can prove no BullMQ add runs while the claim transaction is open.
  const withSystemDbAccessContext = async (fn: () => Promise<unknown>) => {
    shared.txDepth += 1;
    try {
      const result = await fn();
      if (shared.failCommit) {
        shared.failCommit = false;
        throw new Error('transaction rolled back');
      }
      return result;
    } finally {
      shared.txDepth -= 1;
    }
  };
  const withDbTransaction = async (fn: () => Promise<unknown>) => {
    shared.savepointDepth += 1;
    try {
      return await fn();
    } finally {
      shared.savepointDepth -= 1;
    }
  };
  const withDbTransactionIfHeld = (fn: () => unknown) => fn();
  return {
    db,
    withSystemDbAccessContext,
    withSystemDbAccessContextIsolated: withSystemDbAccessContext,
    withDbTransaction,
    withDbTransactionIfHeld,
  };
});

vi.mock('../db/schema', () => ({
  patchJobs: {
    id: 'patchJobs.id',
    status: 'patchJobs.status',
    orgId: 'patchJobs.orgId',
    patches: 'patchJobs.patches',
    targets: 'patchJobs.targets',
    devicesFailed: 'patchJobs.devicesFailed',
    devicesPending: 'patchJobs.devicesPending',
    scheduledAt: 'patchJobs.scheduledAt',
    createdAt: 'patchJobs.createdAt',
  },
  patchJobResults: {},
  patches: {
    id: 'patches.id',
    source: 'patches.source',
    externalId: 'patches.externalId',
    title: 'patches.title',
  },
  patchPolicies: {
    deferralDays: 'patchPolicies.deferralDays',
    id: 'patchPolicies.id',
    kind: 'patchPolicies.kind',
  },
  devicePatches: {
    deviceId: 'devicePatches.deviceId',
    patchId: 'devicePatches.patchId',
    availableVersion: 'devicePatches.availableVersion',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    agentVersion: 'devices.agentVersion',
  },
  deviceCommands: {},
}));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/patchEligibility', () => ({
  resolveApprovedPatchesForDevice: vi.fn(),
  whyNoPendingPatchInstalls: vi.fn(async () => null),
  resolveDevicePatchEvaluation: vi.fn(),
}));

vi.mock('../services/patchRebootHandler', () => ({
  evaluateRebootPolicy: vi.fn(),
  executeReboot: vi.fn(),
}));

vi.mock('../services/commandQueue', () => ({
  queueCommandForExecution: vi.fn(),
}));

// #5128 W3: the executor now enqueues through the single dispatch seam. Mocked
// at the module boundary so the test does not drag in the agent websocket
// transport (and, through it, the entire schema surface).
vi.mock('../services/dispatchDeviceCommand', () => ({
  dispatchDeviceCommand: vi.fn(),
}));

// A redelivered device job looks for an install it already sent. None by
// default; the redelivery tests below set the answer.
// #14423: the retried task's release of a stranded restart is a DB write of its own (integration-tested); here only
// whether it is asked for.
vi.mock('../services/patchJobFinalizer', async (importActual) => ({
  ...await importActual<typeof import('../services/patchJobFinalizer')>(),
  releaseStrandedPatchRestart: vi.fn(async () => 0),
}));
vi.mock('../services/patchInstallRedelivery', () => ({
  findEarlierPatchInstall: vi.fn(async () => ({ kind: 'none' })),
}));

vi.mock('../services/commandOfflinePolicy', () => ({
  deliveryTtlMs: vi.fn(() => 7 * 24 * 60 * 60 * 1000),
}));

vi.mock('../services/commandCancelPropagation', () => ({
  cancelDeviceCommands: vi.fn(async () => []),
}));

// #14133: the install payload helper reads holds; a test that names a winget patch sets them.
const { loadHeldMock } = vi.hoisted(() => ({ loadHeldMock: vi.fn() }));
vi.mock('../services/patchHolds/resolver', async () => {
  const match = await vi.importActual<typeof import('../services/patchHolds/match')>('../services/patchHolds/match');
  return { ...match, loadHeldVersions: (...a: unknown[]) => loadHeldMock(...a) };
});

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

import { db } from '../db';
import { captureException } from '../services/sentry';
import {
  createPatchJobDeviceWorker,
  createPatchJobWorker,
  enqueuePatchJob,
  selectStaleScheduledJobIds,
  filterOrphanedJobIds,
  parseJobCategoryList,
  StaleQueueJobRemovalError,
  PatchDeviceDispatchError,
  PatchCompletionCheckError,
  __testOnly,
} from './patchJobExecutor';
import {
  resolveApprovedPatchesForDevice,
  whyNoPendingPatchInstalls,
  resolveDevicePatchEvaluation,
} from '../services/patchEligibility';
import { queueCommandForExecution } from '../services/commandQueue';
import { dispatchDeviceCommand } from '../services/dispatchDeviceCommand';
import { cancelDeviceCommands } from '../services/commandCancelPropagation';
import { evaluateRebootPolicy, executeReboot } from '../services/patchRebootHandler';
import { findEarlierPatchInstall } from '../services/patchInstallRedelivery';
import { releaseStrandedPatchRestart } from '../services/patchJobFinalizer';

function createSelectChain(rows: any[] = []) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.for = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(rows));
  return chain;
}

function createUpdateChain(returnedRows: any[] = []) {
  const chain: any = {};
  chain.set = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.returning = vi.fn(() => Promise.resolve(returnedRows));
  return chain;
}

// Select chain whose terminal .where() resolves to the rows (no .limit()) —
// matches selectStaleScheduledJobIds' query shape.
function createWhereSelectChain(rows: any[] = []) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  // The install's patch-record read joins this device's device_patches row (#14129).
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => Promise.resolve(rows));
  return chain;
}

describe('patch job executor queueing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    shared.getJobMock.mockResolvedValue(null);
    shared.addMock.mockResolvedValue({ id: 'queue-job-1' });
  });

  it('uses a stable BullMQ job id for patch job execution and reuses an active one', async () => {
    shared.getJobMock.mockResolvedValueOnce({
      id: 'existing-job',
      getState: vi.fn().mockResolvedValue('waiting'),
    });

    await enqueuePatchJob('job-1');

    expect(shared.addMock).not.toHaveBeenCalled();

    shared.getJobMock.mockResolvedValueOnce(null);

    await enqueuePatchJob('job-2', 1234);

    expect(shared.addMock).toHaveBeenCalledWith(
      'execute-patch-job',
      { type: 'execute-patch-job', patchJobId: 'job-2' },
      expect.objectContaining({
        jobId: 'patch-job-job-2',
        delay: 1234,
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
      }),
    );
  });

  it('claims the scheduled row before fanout and assigns stable per-device/completion job ids', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'scheduled',
        targets: { deviceIds: ['device-1', 'device-2'] },
      }]) as any);
    vi.mocked(db.update)
      .mockImplementationOnce(() => createUpdateChain([{ id: 'job-1' }]) as any);

    shared.getJobMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'existing-device-job',
        getState: vi.fn().mockResolvedValue('active'),
      })
      .mockResolvedValueOnce(null);

    createPatchJobWorker();
    const result = await shared.processorRef({
      data: { type: 'execute-patch-job', patchJobId: 'job-1' },
    });

    expect(shared.addMock).toHaveBeenCalledWith(
      'execute-patch-job-device',
      {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-1',
      },
      {
        jobId: 'patch-job-device-job-1-device-1',
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 200 },
      },
    );
    expect(shared.addMock).toHaveBeenCalledWith(
      'check-completion',
      { type: 'check-completion', patchJobId: 'job-1' },
      expect.objectContaining({
        jobId: 'patch-job-completion-job-1',
        removeOnComplete: { count: 50 },
        removeOnFail: { count: 100 },
      }),
    );
    expect(result).toEqual({ dispatched: 2, dispatchFailed: 0 });
  });

  // Regression for "Custom Id cannot contain :" — BullMQ throws when a custom
  // jobId contains a single ':' (it only allows the legacy 3-part repeatable
  // form), which silently stopped scheduled patching from being enqueued
  // (observed daily on EU prod). No enqueued jobId may contain a ':'.
  it('does not use a colon in any enqueued BullMQ job id', async () => {
    // Direct enqueue path
    await enqueuePatchJob('job-2', 1234);

    // Worker fanout path (per-device + completion ids)
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'scheduled',
        targets: { deviceIds: ['device-1'] },
      }]) as any);
    vi.mocked(db.update)
      .mockImplementationOnce(() => createUpdateChain([{ id: 'job-1' }]) as any);

    createPatchJobWorker();
    await shared.processorRef({
      data: { type: 'execute-patch-job', patchJobId: 'job-1' },
    });

    expect(shared.addMock.mock.calls.length).toBeGreaterThan(0);
    for (const call of shared.addMock.mock.calls) {
      expect(String(call[2].jobId)).not.toContain(':');
    }
  });

  it('skips fanout when another worker already claimed the job row', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'scheduled',
        targets: { deviceIds: ['device-1'] },
      }]) as any);
    vi.mocked(db.update)
      .mockImplementationOnce(() => createUpdateChain([]) as any);

    createPatchJobWorker();
    const result = await shared.processorRef({
      data: { type: 'execute-patch-job', patchJobId: 'job-1' },
    });

    expect(shared.addMock).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: true, reason: 'Job was already claimed' });
  });

  it('rejects forged per-device patch jobs with a mismatched queued org', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: {},
        targets: { deviceIds: ['device-1'] },
      }]) as any);

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices']({
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-2',
      },
    });

    expect(result).toEqual({
      kind: 'skipped',
      skipped: true,
      reason: 'Queued org does not match patch job org',
    });
    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
    expect(queueCommandForExecution).not.toHaveBeenCalled();
  });

  it('rejects forged per-device patch jobs for devices outside patch targets', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: {},
        targets: { deviceIds: ['device-1'] },
      }]) as any);

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices']({
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-2',
        orgId: 'org-1',
      },
    });

    expect(result).toEqual({
      kind: 'skipped',
      skipped: true,
      reason: 'Device is not targeted by patch job',
    });
    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
    expect(queueCommandForExecution).not.toHaveBeenCalled();
  });

  it('rejects per-device patch jobs when the target device is not in the patch job org', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: {},
        targets: { deviceIds: ['device-1'] },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([]) as any);

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices']({
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-1',
      },
    });

    expect(result).toEqual({
      kind: 'skipped',
      skipped: true,
      reason: 'Device not found in patch job org',
    });
    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
    expect(queueCommandForExecution).not.toHaveBeenCalled();
  });

  it('passes the job sources through to the approval evaluator', async () => {
    vi.mocked(db.select)
      // patch job row
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: { ringId: null, autoApprove: {}, sources: ['third_party'] },
        targets: { deviceIds: ['device-1'] },
      }]) as any)
      // device-in-org check
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      // checkAndFinalizeJob select (called by markDeviceSkipped)
      .mockImplementationOnce(() => createSelectChain([]) as any);

    // db.insert().values() must be thenable for markDeviceSkipped
    vi.mocked(db.insert).mockImplementationOnce(() => ({
      values: vi.fn(() => Promise.resolve()),
    }) as any);

    // db.update().set().where() must be thenable (no .returning) for markDeviceSkipped
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => Promise.resolve()),
      })),
    }) as any);

    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce([]);

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices']({
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-1',
      },
    });

    expect(resolveApprovedPatchesForDevice).toHaveBeenCalledWith(
      'device-1',
      'org-1',
      expect.objectContaining({ sources: ['third_party'] }),
    );
    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'No approved patches' });
  });

  // #11243: a device whose only pending updates are left to a vendor lane must
  // not read as "nothing approved" — a tech would go hunting for an approval.
  it.each([
    ['vendor_lane', 'all_managed_by_vendor_updates'],
    ['decisions', 'all_patches_left_out_by_decision'],
    [null, 'no_approved_patches'],
    ['throws', 'no_approved_patches'],
  ])('records the skip reason when nothing is approved (cause %s → %s)', async (why, expectedReason) => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1', orgId: 'org-1', status: 'running',
        patches: { ringId: null, autoApprove: {} },
        targets: { deviceIds: ['device-1'] },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      .mockImplementationOnce(() => createSelectChain([]) as any);
    const values = vi.fn(() => Promise.resolve());
    vi.mocked(db.insert).mockImplementationOnce(() => ({ values }) as any);
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
    }) as any);
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce([]);
    if (why !== 'throws') {
      vi.mocked(whyNoPendingPatchInstalls).mockResolvedValueOnce(why as 'vendor_lane' | 'decisions' | null);
    } else {
      vi.mocked(whyNoPendingPatchInstalls).mockRejectedValueOnce(new Error('db down'));
    }

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices']({
      data: { type: 'execute-patch-job-device', patchJobId: 'job-1', deviceId: 'device-1', orgId: 'org-1' },
    });

    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped', errorMessage: expectedReason }));
    expect(result).toMatchObject({ kind: 'skipped', skipped: true });
  });

  // #8188 W04: snapshots stopped carrying `apps`, but jobs frozen before
  // that still do. Their rules must keep reaching the evaluator unchanged,
  // with no `ringAppRules` key present.
  it('threads an old snapshot apps list (no ringAppRules) to the evaluator', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: {
          ringId: null,
          autoApprove: {},
          categoryRules: [],
          apps: [{ source: 'third_party', packageId: 'A.B', action: 'block' }],
        },
        targets: { deviceIds: ['device-1'] },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      .mockImplementationOnce(() => createSelectChain([]) as any);

    vi.mocked(db.insert).mockImplementationOnce(() => ({
      values: vi.fn(() => Promise.resolve()),
    }) as any);
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
    }) as any);
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce([]);

    createPatchJobDeviceWorker();
    await shared.processorRefs['patch-job-devices']({
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-1',
      },
    });

    expect(resolveApprovedPatchesForDevice).toHaveBeenCalledWith(
      'device-1',
      'org-1',
      expect.objectContaining({
        apps: [{ source: 'third_party', packageId: 'A.B', action: 'block' }],
        ringAppRules: undefined,
      }),
    );
  });

  // #8188 W04: policy-level auto-approve was never consulted by the
  // evaluator; the executor no longer parses or threads a frozen
  // `policyAutoApprove` block, valid or malformed, and does not warn on it.
  it.each([
    ['valid', { enabled: true, severities: ['critical'], deferralDays: 3 }],
    ['malformed', { enabled: 'yes', severities: 'critical' }],
  ])('ignores a frozen %s policyAutoApprove block without warning', async (_label, policyAutoApprove) => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: { ringId: null, autoApprove: {}, policyAutoApprove },
        targets: { deviceIds: ['device-1'] },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      .mockImplementationOnce(() => createSelectChain([]) as any);

    vi.mocked(db.insert).mockImplementationOnce(() => ({
      values: vi.fn(() => Promise.resolve()),
    }) as any);
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
    }) as any);
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce([]);

    createPatchJobDeviceWorker();
    await shared.processorRefs['patch-job-devices']({
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-1',
      },
    });

    const config = vi.mocked(resolveApprovedPatchesForDevice).mock.calls[0]![2] as unknown as Record<string, unknown>;
    expect(config).not.toHaveProperty('policyAutoApprove');
    expect(warnSpy).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('coerces identifiable malformed app rules to block and drops unusable ones', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: {
          ringId: null,
          autoApprove: {},
          apps: [
            // Valid block rule → passed through.
            { source: 'third_party', packageId: 'A.B', action: 'block' },
            // Identity unusable (no packageId) → dropped + Sentry.
            { source: 'third_party', action: 'block' },
            // Identifiable but malformed (pin without pinnedVersion) → coerced to block.
            { source: 'third_party', packageId: 'C.D', action: 'pin' },
          ],
        },
        targets: { deviceIds: ['device-1'] },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      .mockImplementationOnce(() => createSelectChain([]) as any);

    vi.mocked(db.insert).mockImplementationOnce(() => ({
      values: vi.fn(() => Promise.resolve()),
    }) as any);
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
    }) as any);
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce([]);

    createPatchJobDeviceWorker();
    await shared.processorRefs['patch-job-devices']({
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-1',
      },
    });

    expect(resolveApprovedPatchesForDevice).toHaveBeenCalledWith(
      'device-1',
      'org-1',
      expect.objectContaining({
        apps: [
          { source: 'third_party', packageId: 'A.B', action: 'block' },
          { source: 'third_party', packageId: 'C.D', action: 'block' },
        ],
      }),
    );
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('dropping malformed app rule'),
      expect.any(String),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('coercing malformed app rule to block (fail-closed)'),
      expect.any(String),
    );
    // Only the dropped rule goes to Sentry — the coerced one is preserved as a restriction.
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException).toHaveBeenCalledWith(expect.any(Error));
    warnSpy.mockRestore();
  });

  // A dropped `block` rule widens the install set, so a malformed legacy apps
  // snapshot skips the device, like every sibling filter does.
  it('skips the device on a present-but-non-array apps snapshot, with a warning and a Sentry capture', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: {
          ringId: null,
          autoApprove: {},
          apps: {},
        },
        targets: { deviceIds: ['device-1'] },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      // checkAndFinalizeJob select (called by markDeviceSkipped)
      .mockImplementationOnce(() => createSelectChain([]) as any);

    const valuesMock = vi.fn(() => Promise.resolve());
    vi.mocked(db.insert).mockImplementationOnce(() => ({ values: valuesMock }) as any);
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
    }) as any);

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices']({
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-1',
      },
    });

    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Invalid app rules' });
    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'skipped', deviceId: 'device-1', errorMessage: 'invalid_patch_app_rules' }),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('malformed patches.apps'),
      expect.any(String),
    );
    expect(captureException).toHaveBeenCalledWith(expect.any(Error));
    warnSpy.mockRestore();
  });

  it('leaves apps undefined for legacy jobs', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: { ringId: null, autoApprove: {} },
        targets: { deviceIds: ['device-1'] },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      .mockImplementationOnce(() => createSelectChain([]) as any);

    vi.mocked(db.insert).mockImplementationOnce(() => ({
      values: vi.fn(() => Promise.resolve()),
    }) as any);
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
    }) as any);
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce([]);

    createPatchJobDeviceWorker();
    await shared.processorRefs['patch-job-devices']({
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-1',
      },
    });

    expect(resolveApprovedPatchesForDevice).toHaveBeenCalledWith(
      'device-1',
      'org-1',
      expect.objectContaining({ apps: undefined }),
    );
  });

  // #8184 W01: ring app rules ride in patches.ringAppRules, parsed with the
  // same fail-closed coercion as patches.apps and threaded separately.
  async function runDeviceJobWithPatches(patches: Record<string, unknown>) {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches,
        targets: { deviceIds: ['device-1'] },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      .mockImplementationOnce(() => createSelectChain([]) as any);
    vi.mocked(db.insert).mockImplementationOnce(() => ({
      values: vi.fn(() => Promise.resolve()),
    }) as any);
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
    }) as any);
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce([]);

    createPatchJobDeviceWorker();
    await shared.processorRefs['patch-job-devices']({
      data: { type: 'execute-patch-job-device', patchJobId: 'job-1', deviceId: 'device-1', orgId: 'org-1' },
    });
  }

  it('threads ringAppRules to the evaluator alongside apps (#8184)', async () => {
    await runDeviceJobWithPatches({
      ringId: null,
      autoApprove: {},
      apps: [{ source: 'custom', packageId: 'corp-tool', action: 'block' }],
      ringAppRules: [
        { source: 'third_party', packageId: 'Mozilla.Firefox', displayName: 'Firefox', action: 'block' },
        { source: 'third_party', packageId: 'Zoom.Zoom', action: 'pin', pinnedVersion: '6.0' },
      ],
    });

    expect(resolveApprovedPatchesForDevice).toHaveBeenCalledWith(
      'device-1',
      'org-1',
      expect.objectContaining({
        apps: [{ source: 'custom', packageId: 'corp-tool', action: 'block' }],
        ringAppRules: [
          { source: 'third_party', packageId: 'Mozilla.Firefox', action: 'block' },
          { source: 'third_party', packageId: 'Zoom.Zoom', action: 'pin', pinnedVersion: '6.0' },
        ],
      }),
    );
  });

  it('threads ringFeatureUpdates to the evaluator; absent or malformed resolves to block', async () => {
    await runDeviceJobWithPatches({
      ringId: null, autoApprove: {}, apps: [],
      ringFeatureUpdates: { mode: 'pin', product: 'windows-11', targetVersion: '25H2' },
    });
    expect(resolveApprovedPatchesForDevice).toHaveBeenLastCalledWith(
      'device-1', 'org-1',
      expect.objectContaining({ featureUpdates: { mode: 'pin', product: 'windows-11', targetVersion: '25H2' } }),
    );

    await runDeviceJobWithPatches({ ringId: null, autoApprove: {}, apps: [] });
    expect(resolveApprovedPatchesForDevice).toHaveBeenLastCalledWith(
      'device-1', 'org-1', expect.objectContaining({ featureUpdates: { mode: 'block' } }),
    );

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runDeviceJobWithPatches({ ringId: null, autoApprove: {}, apps: [], ringFeatureUpdates: { mode: 'latest' } });
    expect(resolveApprovedPatchesForDevice).toHaveBeenLastCalledWith(
      'device-1', 'org-1', expect.objectContaining({ featureUpdates: { mode: 'block' } }),
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ringFeatureUpdates'), expect.any(String));
    expect(captureException).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('threads the ring outcome switches to the evaluator; a job frozen without them means on (#14133)', async () => {
    await runDeviceJobWithPatches({
      ringId: null, autoApprove: {}, apps: [],
      ringHoldFailingVersions: false, ringRestorePreviousOnMissing: false,
    });
    expect(resolveApprovedPatchesForDevice).toHaveBeenLastCalledWith(
      'device-1', 'org-1',
      expect.objectContaining({ holdFailingVersions: false, restorePreviousOnMissing: false }),
    );

    await runDeviceJobWithPatches({ ringId: null, autoApprove: {}, apps: [] });
    expect(resolveApprovedPatchesForDevice).toHaveBeenLastCalledWith(
      'device-1', 'org-1',
      expect.objectContaining({ holdFailingVersions: true, restorePreviousOnMissing: true }),
    );
  });

  it('leaves ringAppRules undefined without a warning when the key is absent (pre-#8184 job)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runDeviceJobWithPatches({ ringId: null, autoApprove: {}, apps: [] });

    expect(resolveApprovedPatchesForDevice).toHaveBeenCalledWith(
      'device-1',
      'org-1',
      expect.objectContaining({ ringAppRules: undefined, apps: [] }),
    );
    expect(warnSpy).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('skips the device on a present-but-non-array ringAppRules (fail closed — no legacy snapshot carries a bad one)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: {
          ringId: null,
          autoApprove: {},
          apps: [{ source: 'custom', packageId: 'corp-tool', action: 'block' }],
          ringAppRules: 'nope',
        },
        targets: { deviceIds: ['device-1'] },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      // checkAndFinalizeJob select (called by markDeviceSkipped)
      .mockImplementationOnce(() => createSelectChain([]) as any);
    const valuesMock = vi.fn(() => Promise.resolve());
    vi.mocked(db.insert).mockImplementationOnce(() => ({ values: valuesMock }) as any);
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
    }) as any);

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices']({
      data: { type: 'execute-patch-job-device', patchJobId: 'job-1', deviceId: 'device-1', orgId: 'org-1' },
    });

    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Invalid ring app rules' });
    expect(valuesMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'skipped', deviceId: 'device-1' }));
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('malformed patches.ringAppRules'),
      expect.any(String),
    );
    expect(captureException).toHaveBeenCalledWith(expect.any(Error));
    warnSpy.mockRestore();
  });

  it('coerces an identifiable malformed ringAppRules entry to block', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await runDeviceJobWithPatches({
      ringId: null,
      autoApprove: {},
      ringAppRules: [{ source: 'third_party', packageId: 'C.D', action: 'pin' }],
    });

    expect(resolveApprovedPatchesForDevice).toHaveBeenCalledWith(
      'device-1',
      'org-1',
      expect.objectContaining({ ringAppRules: [{ source: 'third_party', packageId: 'C.D', action: 'block' }] }),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('coercing malformed app rule to block (fail-closed)'),
      expect.any(String),
    );
    expect(captureException).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('skips malformed sources with a warning instead of widening the filter', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: { ringId: null, autoApprove: {}, sources: [42, null] },
        targets: { deviceIds: ['device-1'] },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      // checkAndFinalizeJob select (called by markDeviceSkipped)
      .mockImplementationOnce(() => createSelectChain([]) as any);

    // db.insert().values() must be thenable for markDeviceSkipped
    vi.mocked(db.insert).mockImplementationOnce(() => ({
      values: vi.fn(() => Promise.resolve()),
    }) as any);

    // db.update().set().where() must be thenable (no .returning) for markDeviceSkipped
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => Promise.resolve()),
      })),
    }) as any);

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices']({
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-1',
      },
    });

    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Invalid patch source filter' });
    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('malformed patches.sources'),
      expect.any(String),
    );
    expect(captureException).toHaveBeenCalledWith(expect.any(Error));
    warnSpy.mockRestore();
  });
});

describe('orphaned scheduled-job reconcile (#1733)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The wedged-id dedup set is module-level (the executor is a process
    // singleton), so it must be cleared between cases.
    __testOnly.resetWedgedJobReporting();
    shared.getJobMock.mockResolvedValue(null);
    shared.addMock.mockResolvedValue({ id: 'queue-job-1' });
  });

  it('selectStaleScheduledJobIds returns id + scheduledAt of stale scheduled rows', async () => {
    const sched = new Date('2026-06-21T08:00:00Z');
    vi.mocked(db.select).mockImplementationOnce(
      () => createWhereSelectChain([
        { id: 'job-a', scheduledAt: sched },
        { id: 'job-b', scheduledAt: null },
      ]) as any,
    );

    const jobs = await selectStaleScheduledJobIds(new Date('2026-06-21T09:00:00Z'));

    expect(jobs).toEqual([
      { id: 'job-a', scheduledAt: sched },
      { id: 'job-b', scheduledAt: null },
    ]);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('filterOrphanedJobIds keeps only jobs with no active queue job (carrying scheduledAt)', async () => {
    // job-a has an active (waiting) queue job → already enqueued, drop it.
    // job-b has no queue job → orphaned, keep it (with its scheduledAt).
    shared.getJobMock.mockImplementation(async (id: string) =>
      id === 'patch-job-job-a'
        ? { id, getState: vi.fn().mockResolvedValue('waiting'), remove: vi.fn() }
        : null,
    );

    const sched = new Date('2026-06-21T08:00:00Z');
    const orphaned = await filterOrphanedJobIds([
      { id: 'job-a', scheduledAt: null },
      { id: 'job-b', scheduledAt: sched },
    ]);

    expect(orphaned).toEqual([{ id: 'job-b', scheduledAt: sched }]);
  });

  it('filterOrphanedJobIds treats a completed queue job as not active (orphan recoverable)', async () => {
    // A stable jobId left over as completed must NOT block recovery — the row is
    // still status='scheduled', so the run never actually executed.
    const removeMock = vi.fn().mockResolvedValue(undefined);
    shared.getJobMock.mockResolvedValue({
      id: 'patch-job-job-c',
      getState: vi.fn().mockResolvedValue('completed'),
      remove: removeMock,
    });

    const orphaned = await filterOrphanedJobIds([{ id: 'job-c', scheduledAt: null }]);

    expect(orphaned).toEqual([{ id: 'job-c', scheduledAt: null }]);
    expect(removeMock).toHaveBeenCalled();
  });

  it('filterOrphanedJobIds short-circuits on an empty list', async () => {
    const orphaned = await filterOrphanedJobIds([]);
    expect(orphaned).toEqual([]);
    expect(shared.getJobMock).not.toHaveBeenCalled();
  });

  // BREEZE-1A. `queue.add({ jobId })` is a silent no-op when the job hash still
  // exists, so "this id is free" has to be true or the recovery does nothing
  // while reporting success — one identical Sentry event per 60s scan forever.
  it('clears a queue job stuck in the unknown state so the id is actually free', async () => {
    // 'unknown' = the hash exists but the job is in no list. It is not reusable
    // and it is not completed/failed, so the old code left it in place and then
    // re-added onto the occupied id.
    const removeMock = vi.fn().mockResolvedValue(undefined);
    shared.getJobMock.mockResolvedValue({
      id: 'patch-job-job-u',
      getState: vi.fn().mockResolvedValue('unknown'),
      remove: removeMock,
    });

    const orphaned = await filterOrphanedJobIds([{ id: 'job-u', scheduledAt: null }]);

    expect(removeMock).toHaveBeenCalled();
    expect(orphaned).toEqual([{ id: 'job-u', scheduledAt: null }]);
  });

  it('refuses to report an id as free when the stale job could not be removed', async () => {
    // Re-adding onto an id we could not clear is the silent no-op the helper
    // exists to prevent, so a wedged id is surfaced and SKIPPED — never handed
    // back as recoverable — while the rest of the batch still recovers.
    shared.getJobMock.mockImplementation(async (id: string) =>
      id === 'patch-job-job-x'
        ? {
            id,
            // Still terminal after the failed removal → the id remains occupied.
            getState: vi.fn().mockResolvedValue('failed'),
            remove: vi.fn().mockRejectedValue(new Error('WRONGTYPE')),
          }
        : null,
    );

    const orphaned = await filterOrphanedJobIds([
      { id: 'job-x', scheduledAt: null },
      { id: 'job-ok', scheduledAt: null },
    ]);

    expect(orphaned).toEqual([{ id: 'job-ok', scheduledAt: null }]);
    // Named so the report survives Sentry's scrubber, and carrying the original
    // driver error as its cause.
    const reported = vi.mocked(captureException).mock.calls[0]?.[0] as Error;
    expect(reported).toBeInstanceOf(StaleQueueJobRemovalError);
    expect(reported.message).toContain('job-x');
    expect((reported as Error & { cause?: Error }).cause).toEqual(new Error('WRONGTYPE'));
  });

  it('does not re-add onto an occupied id when removal fails (the silent no-op path)', async () => {
    shared.getJobMock.mockResolvedValue({
      id: 'patch-job-job-x',
      getState: vi.fn().mockResolvedValue('completed'),
      remove: vi.fn().mockRejectedValue(new Error('Could not remove job')),
    });

    await expect(enqueuePatchJob('job-x')).rejects.toThrow(StaleQueueJobRemovalError);
    // The old behaviour swallowed the removal failure and called add(), which
    // BullMQ silently dropped because the hash was still there.
    expect(shared.addMock).not.toHaveBeenCalled();
  });

  it('reuses a job that raced back into the queue while it was being removed', async () => {
    // BullMQ refuses to remove a locked/active job. That outcome is correct —
    // the run is happening — so it must be reported as reusable, not as a fault.
    const getState = vi.fn()
      .mockResolvedValueOnce('completed')
      .mockResolvedValueOnce('active');
    shared.getJobMock.mockResolvedValue({
      id: 'patch-job-job-r',
      getState,
      remove: vi.fn().mockRejectedValue(new Error('job is locked')),
    });

    const orphaned = await filterOrphanedJobIds([{ id: 'job-r', scheduledAt: null }]);

    expect(orphaned).toEqual([]);
    expect(getState).toHaveBeenCalledTimes(2);
  });
});

// The claim UPDATE flips patch_jobs.status to 'running' BEFORE any of this
// runs. The orchestration queue sets no `attempts`, a manual retry re-runs the
// claim against `status='scheduled'` and matches 0 rows, and the #1733 sweep
// only scans `scheduled` rows — so an error escaping the fan-out strands the
// whole run in `running` forever: no devices dispatched, no completion checker,
// no visible failure. resolveActiveQueueJob now THROWS where it used to
// console.error, which is what made these two call sites load-bearing.
describe('patch job fanout survives one wedged queue id', () => {
  function thenableChain(result: unknown = undefined) {
    const c: any = {};
    c.set = vi.fn(() => c);
    c.values = vi.fn(() => Promise.resolve(result));
    c.where = vi.fn(() => Promise.resolve(result));
    return c;
  }

  /** A queue job whose hash cannot be cleared → resolveActiveQueueJob throws. */
  function wedgedJob(id: string) {
    return {
      id,
      getState: vi.fn().mockResolvedValue('failed'),
      remove: vi.fn().mockRejectedValue(new Error('WRONGTYPE')),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    shared.getJobMock.mockResolvedValue(null);
    shared.addMock.mockResolvedValue({ id: 'queue-job-1' });
    __testOnly.resetWedgedJobReporting();
  });

  function primeRunningJob(deviceIds: string[], finalizeRow: any[] = [
    { status: 'running', devicesPending: deviceIds.length, devicesFailed: 1 },
  ]) {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'scheduled',
        targets: { deviceIds },
      }]) as any)
      // checkAndFinalizeJob, reached via the dispatch-failure bookkeeping
      .mockImplementation(() => createSelectChain(finalizeRow) as any);
    vi.mocked(db.update)
      .mockImplementationOnce(() => createUpdateChain([{ id: 'job-1' }]) as any)
      .mockImplementation(() => thenableChain() as any);
    vi.mocked(db.insert).mockImplementation(() => thenableChain() as any);
  }

  it('dispatches every other device when one device id cannot be cleared', async () => {
    primeRunningJob(['device-1', 'device-2', 'device-3']);
    shared.getJobMock.mockImplementation(async (id: string) =>
      id === 'patch-job-device-job-1-device-2' ? wedgedJob(id) : null,
    );
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    createPatchJobWorker();
    const result = await shared.processorRef({
      data: { type: 'execute-patch-job', patchJobId: 'job-1' },
    });

    // Devices 1 and 3 were dispatched — before the guard, device-2's throw
    // escaped and neither device-3 nor the completion checker was ever queued.
    const deviceIds = shared.addMock.mock.calls
      .filter(([name]: any[]) => name === 'execute-patch-job-device')
      .map(([, data]: any[]) => data.deviceId);
    expect(deviceIds).toEqual(['device-1', 'device-3']);
    expect(result).toEqual({ dispatched: 2, dispatchFailed: 1 });
    consoleSpy.mockRestore();
  });

  it('still schedules the completion checker after a device dispatch failure', async () => {
    primeRunningJob(['device-1', 'device-2']);
    shared.getJobMock.mockImplementation(async (id: string) =>
      id === 'patch-job-device-job-1-device-1' ? wedgedJob(id) : null,
    );
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    createPatchJobWorker();
    await shared.processorRef({ data: { type: 'execute-patch-job', patchJobId: 'job-1' } });

    expect(shared.addMock).toHaveBeenCalledWith(
      'check-completion',
      { type: 'check-completion', patchJobId: 'job-1' },
      expect.objectContaining({ jobId: 'patch-job-completion-job-1' }),
    );
    consoleSpy.mockRestore();
  });

  it('records an undispatchable device as failed so the run can still finalize', async () => {
    primeRunningJob(['device-1']);
    shared.getJobMock.mockImplementation(async (id: string) =>
      id === 'patch-job-device-job-1-device-1' ? wedgedJob(id) : null,
    );
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    createPatchJobWorker();
    await shared.processorRef({ data: { type: 'execute-patch-job', patchJobId: 'job-1' } });

    // Without this the device's devicesPending slot never drains and only the
    // 35-minute checker could ever end the run. 'failed', not 'skipped':
    // markDeviceSkipped counts toward devicesCompleted, which would let a run
    // that never dispatched finish green.
    const inserted = vi.mocked(db.insert).mock.results[0]?.value as any;
    expect(inserted.values).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'device-1', status: 'failed' }),
    );
    const reported = vi.mocked(captureException).mock.calls
      .map(([err]) => err)
      .find((err) => err instanceof PatchDeviceDispatchError) as Error;
    expect(reported).toBeInstanceOf(PatchDeviceDispatchError);
    expect(reported.message).toContain('1 of 1');
    consoleSpy.mockRestore();
  });

  it('falls back to a unique completion-check id when the stable one is wedged', async () => {
    primeRunningJob(['device-1']);
    shared.getJobMock.mockImplementation(async (id: string) =>
      id === 'patch-job-completion-job-1' ? wedgedJob(id) : null,
    );
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    createPatchJobWorker();
    const result = await shared.processorRef({
      data: { type: 'execute-patch-job', patchJobId: 'job-1' },
    });

    // Re-adding the stable id would be a silent no-op, so the row would sit in
    // `running` with nothing able to time it out. A duplicate checker is
    // harmless (processCheckCompletion re-reads the row); no checker is not.
    const completionCall = shared.addMock.mock.calls.find(
      ([name]: any[]) => name === 'check-completion',
    );
    expect(String(completionCall?.[2].jobId)).toMatch(/^patch-job-completion-job-1-retry-\d+$/);
    expect(result).toEqual({ dispatched: 1, dispatchFailed: 0 });
    const reported = vi.mocked(captureException).mock.calls
      .map(([err]) => err)
      .find((err) => err instanceof PatchCompletionCheckError) as Error;
    expect(reported).toBeInstanceOf(PatchCompletionCheckError);
    consoleSpy.mockRestore();
  });

  it('reports — and does not throw — when no completion check can be scheduled at all', async () => {
    primeRunningJob(['device-1']);
    shared.getJobMock.mockImplementation(async (id: string) =>
      id === 'patch-job-completion-job-1' ? wedgedJob(id) : null,
    );
    shared.addMock.mockImplementation(async (name: string) => {
      if (name === 'check-completion') throw new Error('redis down');
      return { id: 'queue-job-1' };
    });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    createPatchJobWorker();
    // An escaping throw here is the unrecoverable case: the row is already
    // `running`, so nothing retries it and nothing sweeps it.
    const result = await shared.processorRef({
      data: { type: 'execute-patch-job', patchJobId: 'job-1' },
    });

    expect(result).toEqual({ dispatched: 1, dispatchFailed: 0 });
    expect(captureException).toHaveBeenCalledWith(
      expect.any(PatchCompletionCheckError),
      undefined,
      { patch_reconcile_stage: 'completion_check_lost' },
    );
    consoleSpy.mockRestore();
  });
});

// BREEZE-1A, second time: a wedged id is persistent BY DEFINITION (nothing
// clears the hash that resolveActiveQueueJob just failed to clear), the
// scheduler sweeps every 60s and selectStaleScheduledJobIds keeps selecting the
// row for 45 days — up to ~64,800 error events for ONE job, all collapsing into
// a single issue because the scrubber deletes the message. The issue this whole
// change set exists to fix was 342 events.
describe('wedged reconcile ids report once per episode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shared.getJobMock.mockResolvedValue(null);
    __testOnly.resetWedgedJobReporting();
  });

  function wedged() {
    return {
      id: 'patch-job-job-x',
      getState: vi.fn().mockResolvedValue('failed'),
      remove: vi.fn().mockRejectedValue(new Error('WRONGTYPE')),
    };
  }

  it('reports a persistently wedged id once across many sweeps', async () => {
    shared.getJobMock.mockImplementation(async (id: string) =>
      id === 'patch-job-job-x' ? wedged() : null,
    );
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    for (let sweep = 0; sweep < 20; sweep += 1) {
      await filterOrphanedJobIds([{ id: 'job-x', scheduledAt: null }]);
    }

    expect(captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureException).mock.calls[0]?.[2]).toEqual({
      patch_reconcile_stage: 'wedged',
    });
    // Still visible every sweep in the logs — only the Sentry event is gated.
    expect(consoleSpy.mock.calls.length).toBe(20);
    consoleSpy.mockRestore();
  });

  it('reports again after the id clears and wedges a second time', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    shared.getJobMock.mockImplementation(async (id: string) =>
      id === 'patch-job-job-x' ? wedged() : null,
    );
    await filterOrphanedJobIds([{ id: 'job-x', scheduledAt: null }]);
    await filterOrphanedJobIds([{ id: 'job-x', scheduledAt: null }]);

    // Episode over: the id resolves cleanly (nothing occupying it).
    shared.getJobMock.mockResolvedValue(null);
    await filterOrphanedJobIds([{ id: 'job-x', scheduledAt: null }]);

    shared.getJobMock.mockImplementation(async (id: string) =>
      id === 'patch-job-job-x' ? wedged() : null,
    );
    await filterOrphanedJobIds([{ id: 'job-x', scheduledAt: null }]);

    expect(captureException).toHaveBeenCalledTimes(2);
    consoleSpy.mockRestore();
  });

  it('does not let one wedged id suppress the report for a different one', async () => {
    shared.getJobMock.mockImplementation(async (id: string) =>
      id === 'patch-job-job-x' || id === 'patch-job-job-y' ? wedged() : null,
    );
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await filterOrphanedJobIds([
      { id: 'job-x', scheduledAt: null },
      { id: 'job-y', scheduledAt: null },
    ]);
    await filterOrphanedJobIds([
      { id: 'job-x', scheduledAt: null },
      { id: 'job-y', scheduledAt: null },
    ]);

    expect(captureException).toHaveBeenCalledTimes(2);
    consoleSpy.mockRestore();
  });
});

describe('parseJobCategoryList (#2117 category filter fail-closed parse)', () => {
  it('returns undefined for an absent field (legacy job → no filtering)', () => {
    expect(parseJobCategoryList(undefined)).toBeUndefined();
  });

  it('returns the string list for a valid array, dropping blanks', () => {
    expect(parseJobCategoryList(['driver', 'feature'])).toEqual(['driver', 'feature']);
    expect(parseJobCategoryList(['driver', '', '  '])).toEqual(['driver', '  ']);
    expect(parseJobCategoryList([])).toEqual([]);
  });

  it('returns null (malformed → caller fails closed) for a non-array value', () => {
    expect(parseJobCategoryList('driver')).toBeNull();
    expect(parseJobCategoryList({ 0: 'driver' })).toBeNull();
    expect(parseJobCategoryList(null)).toBeNull();
  });

  it('returns null when an array carries a non-string entry', () => {
    expect(parseJobCategoryList(['driver', 42])).toBeNull();
    expect(parseJobCategoryList([{ category: 'driver' }])).toBeNull();
  });
});

// ============================================================================
// #4228 — post-patch reboot policy on a partially failed job
// ============================================================================

type AgentPatchEntry = {
  id: string;
  externalId: string;
  status: 'installed' | 'failed' | 'rolled_back';
  rebootRequired?: boolean;
  error?: string;
};

/**
 * Builds the command row exactly as a Windows agent produces it.
 *
 * The shape is load-bearing for #4228: `executePatchInstallCommand`
 * (agent/internal/heartbeat/heartbeat.go) returns `Status: "failed"` /
 * `ExitCode: 1` the moment ONE patch fails, while still emitting the full
 * install summary on stdout — so `rebootRequired: true` and
 * `installedCount > 0` arrive on a command the server reads as failed. Anything
 * keyed off overall success therefore misses the reboot the successful installs
 * need.
 */
function agentCommandRow(summary: {
  success: boolean;
  installedCount: number;
  failedCount: number;
  rebootRequired: boolean;
  results: AgentPatchEntry[];
}) {
  return {
    status: summary.failedCount > 0 ? 'failed' : 'completed',
    result: {
      stdout: JSON.stringify(summary),
      exitCode: summary.failedCount > 0 ? 1 : 0,
      error: summary.failedCount > 0 ? `${summary.failedCount} patch operations failed` : undefined,
    },
  };
}

/**
 * Drives the real per-device worker processor end to end (prepare → poll →
 * record) so the reboot decision is exercised through the shipped code path
 * rather than a hand-called internal.
 */
async function runDeviceExecution(opts: {
  approvedPatches: Array<{ patchId: string; externalId: string; requiresReboot: boolean }>;
  rebootPolicy?: string;
  command: { status: string; result: unknown } | null;
  /** When provided, every `patchJobResults.values(...)` call is pushed here
   *  (#4267 — asserting the per-row status the executor actually wrote). */
  insertedRows?: any[];
}) {
  const { approvedPatches, rebootPolicy = 'if_required', command, insertedRows } = opts;

  vi.mocked(db.select)
    // 1. patch job row
    .mockImplementationOnce(() => createSelectChain([{
      id: 'job-1',
      orgId: 'org-1',
      status: 'running',
      patches: { ringId: null, autoApprove: {} },
      targets: { deviceIds: ['device-1'], deployment: { rebootPolicy } },
    }]) as any)
    // 2. device-in-org check
    .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
    // 3. patch records for the install command (terminal .where(), no .limit())
    .mockImplementationOnce(() => createWhereSelectChain(
      approvedPatches.map((p) => ({
        id: p.patchId,
        source: 'windows_update',
        externalId: p.externalId,
        title: p.externalId,
      })),
    ) as any)
    // 4. completion poll on device_commands
    .mockImplementationOnce(() => createSelectChain(command ? [command] : []) as any)
    // 5. finalizer idempotency read — the device's existing patch_job_results
    //    rows. Empty on the synchronous path (nothing is written until now), so
    //    the finalizer applies and INSERTS one row per approved patch.
    .mockImplementationOnce(() => createWhereSelectChain([]) as any)
    // 6. checkAndFinalizeJob — no row, so it returns early
    .mockImplementationOnce(() => createSelectChain([]) as any);

  vi.mocked(db.insert).mockImplementation(() => ({
    values: vi.fn((v: any) => {
      insertedRows?.push(v);
      return Promise.resolve();
    }),
  }) as any);
  vi.mocked(db.update).mockImplementation(() => ({
    set: vi.fn(() => ({
      where: vi.fn(() =>
        Object.assign(Promise.resolve([{ id: 'w0' }]), {
          returning: vi.fn(() => Promise.resolve([{ id: 'w0' }])),
        }),
      ),
    })),
  }) as any);

  vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce(approvedPatches as any);
  vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
    ok: true,
    command: { id: 'cmd-1' },
    delivery: 'delivered',
    deliverBy: null,
  } as any);

  createPatchJobDeviceWorker();
  const running = shared.processorRefs['patch-job-devices']({
    data: {
      type: 'execute-patch-job-device',
      patchJobId: 'job-1',
      deviceId: 'device-1',
      orgId: 'org-1',
    },
  });
  // pollForPatchCommandResult sleeps 5s before its first read of device_commands.
  await vi.advanceTimersByTimeAsync(5_000);
  return running;
}

const TWO_PATCHES = [
  { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: true },
  { patchId: 'patch-2', externalId: 'KB5000002', requiresReboot: false },
];

describe('post-patch reboot policy is independent of overall job success (#4228)', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(executeReboot).mockResolvedValue({ success: true, delayMinutes: 15 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('dispatches the reboot when one patch fails but an installed patch requires one', async () => {
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: true,
      reason: 'Installed patch requires reboot',
      deferred: false,
      windowEndsAt: null,
    });

    await runDeviceExecution({
      approvedPatches: TWO_PATCHES,
      rebootPolicy: 'if_required',
      command: agentCommandRow({
        success: false,
        installedCount: 1,
        failedCount: 1,
        rebootRequired: true,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'installed', rebootRequired: true },
          { id: 'patch-2', externalId: 'KB5000002', status: 'failed', error: '0x80070005' },
        ],
      }),
    });

    // The reboot requirement the agent reported must reach the policy even
    // though the job's aggregate status is "failed".
    expect(evaluateRebootPolicy).toHaveBeenCalledWith('device-1', 'if_required', true);
    expect(executeReboot).toHaveBeenCalledWith(
      'device-1',
      'Installed patch requires reboot',
      // #14423: written through the task's transaction, pushed after it commits.
      { expectedOrgId: 'org-1', windowEndsAt: null, patchJobId: 'job-1', deferDelivery: true },
    );
  });

  // #3207: a maintenance_window reboot may not be postponed past the close of
  // the window it fired inside. evaluateRebootPolicy is the only thing on this
  // path that knows when that is, so if the executor drops it the deferral cap
  // silently never applies here — while still applying on the maintenance
  // sweep, which is exactly the kind of asymmetry nobody notices.
  it('forwards the maintenance-window close so the deferral deadline stays capped', async () => {
    const windowEndsAt = new Date('2026-02-17T02:00:00.000Z');
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: true,
      reason: 'In active maintenance window',
      deferred: false,
      windowEndsAt,
    });

    await runDeviceExecution({
      approvedPatches: TWO_PATCHES,
      rebootPolicy: 'maintenance_window',
      command: agentCommandRow({
        success: true,
        installedCount: 2,
        failedCount: 0,
        rebootRequired: true,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'installed', rebootRequired: true },
          { id: 'patch-2', externalId: 'KB5000002', status: 'installed' },
        ],
      }),
    });

    expect(executeReboot).toHaveBeenCalledWith(
      'device-1',
      'In active maintenance window',
      { expectedOrgId: 'org-1', windowEndsAt, patchJobId: 'job-1', deferDelivery: true },
    );
  });

  it('records that the dispatched reboot followed a partially failed job', async () => {
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: true,
      reason: 'Installed patch requires reboot',
      deferred: false,
      windowEndsAt: null,
    });

    await runDeviceExecution({
      approvedPatches: TWO_PATCHES,
      command: agentCommandRow({
        success: false,
        installedCount: 1,
        failedCount: 1,
        rebootRequired: true,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'installed', rebootRequired: true },
          { id: 'patch-2', externalId: 'KB5000002', status: 'failed', error: '0x80070005' },
        ],
      }),
    });

    const logged = logSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(logged).toContain('device-1');
    expect(logged).toContain('scheduled reboot');
    expect(logged).toMatch(/partial/i);
  });

  it('records why the reboot was skipped when the policy declines it', async () => {
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: false,
      reason: 'Reboot policy is never',
      deferred: false,
      windowEndsAt: null,
    });

    await runDeviceExecution({
      approvedPatches: TWO_PATCHES,
      rebootPolicy: 'never',
      command: agentCommandRow({
        success: false,
        installedCount: 1,
        failedCount: 1,
        rebootRequired: true,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'installed', rebootRequired: true },
          { id: 'patch-2', externalId: 'KB5000002', status: 'failed', error: '0x80070005' },
        ],
      }),
    });

    expect(evaluateRebootPolicy).toHaveBeenCalledWith('device-1', 'never', true);
    expect(executeReboot).not.toHaveBeenCalled();
    const logged = logSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(logged).toContain('Reboot policy is never');
  });

  it('does not reboot when every patch failed and nothing was installed', async () => {
    await runDeviceExecution({
      // Both patches statically claim to require a reboot — neither installed.
      approvedPatches: [
        { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: true },
        { patchId: 'patch-2', externalId: 'KB5000002', requiresReboot: true },
      ],
      command: agentCommandRow({
        success: false,
        installedCount: 0,
        failedCount: 2,
        rebootRequired: false,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'failed', error: '0x80070005' },
          { id: 'patch-2', externalId: 'KB5000002', status: 'failed', error: '0x80070005' },
        ],
      }),
    });

    expect(evaluateRebootPolicy).not.toHaveBeenCalled();
    expect(executeReboot).not.toHaveBeenCalled();
    const logged = logSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(logged).toMatch(/no patch installed/i);
  });

  it('does not manufacture a reboot from static flags when a failed run is unparsable', async () => {
    // Agent returned a failed command with non-JSON stdout: we know nothing about
    // what installed, so the `approvedPatches.some(p => p.requiresReboot)`
    // fallback — which assumes a success-shaped run — must not fire.
    await runDeviceExecution({
      approvedPatches: [
        { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: true },
      ],
      command: {
        status: 'failed',
        result: { stdout: 'Access is denied.', exitCode: 1, error: 'install failed' },
      },
    });

    expect(evaluateRebootPolicy).not.toHaveBeenCalled();
    expect(executeReboot).not.toHaveBeenCalled();
    // ...but an unparsable result is an anomaly, not a shrug: it is the one way a
    // real partial success can still read as "nothing installed", so it has to
    // leave a trail rather than silently taking the conservative branch.
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('unparsable patch install result') }),
    );
    const logged = logSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(logged).toMatch(/unparsable/i);
    // Must NOT claim the stronger "no patch installed successfully" — we do not know that.
    expect(logged).not.toContain('no patch installed successfully');
  });

  it('records that a declined reboot was deferred by the maintenance window', async () => {
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: false,
      reason: 'Outside maintenance window — reboot deferred',
      deferred: true,
      windowEndsAt: null,
    });

    await runDeviceExecution({
      approvedPatches: TWO_PATCHES,
      rebootPolicy: 'maintenance_window',
      command: agentCommandRow({
        success: false,
        installedCount: 1,
        failedCount: 1,
        rebootRequired: true,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'installed', rebootRequired: true },
          { id: 'patch-2', externalId: 'KB5000002', status: 'failed', error: '0x80070005' },
        ],
      }),
    });

    expect(executeReboot).not.toHaveBeenCalled();
    const logged = logSpy.mock.calls.map((args: unknown[]) => args.join(' ')).join('\n');
    expect(logged).toContain('Outside maintenance window');
    expect(logged).toContain('(deferred)');
  });

  it('does not reboot when the install command never came back', async () => {
    await runDeviceExecution({
      approvedPatches: [
        { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: true },
      ],
      command: null,
    });

    expect(evaluateRebootPolicy).not.toHaveBeenCalled();
    expect(executeReboot).not.toHaveBeenCalled();
  });

  it('still falls back to static requiresReboot flags on a fully successful unparsable run', async () => {
    // Behaviour preserved from before #4228: a completed, exit-0 command whose
    // stdout we cannot parse means every approved patch installed, so the static
    // flags are a sound description of what landed.
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: true,
      reason: 'Installed patch requires reboot',
      deferred: false,
      windowEndsAt: null,
    });

    await runDeviceExecution({
      approvedPatches: TWO_PATCHES,
      command: {
        status: 'completed',
        result: { stdout: 'Installation successful.', exitCode: 0 },
      },
    });

    expect(evaluateRebootPolicy).toHaveBeenCalledWith('device-1', 'if_required', true);
    expect(executeReboot).toHaveBeenCalled();
  });

  it('honors a reported rebootRequired: false over the static patch flags', async () => {
    // The approved set statically claims patch-1 requires a reboot, but the agent
    // installed it and reported `rebootRequired: false` — Windows does not always
    // need the restart the catalog advertises. The agent observed the real
    // machine, so its `false` wins. Drop the `??` and read the static flags
    // directly and this device gets an unnecessary reboot.
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: false,
      reason: 'No installed patch requires reboot',
      deferred: false,
      windowEndsAt: null,
    });

    await runDeviceExecution({
      approvedPatches: TWO_PATCHES, // patch-1 has requiresReboot: true
      rebootPolicy: 'if_required',
      command: agentCommandRow({
        success: true,
        installedCount: 2,
        failedCount: 0,
        rebootRequired: false,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'installed', rebootRequired: false },
          { id: 'patch-2', externalId: 'KB5000002', status: 'installed', rebootRequired: false },
        ],
      }),
    });

    expect(evaluateRebootPolicy).toHaveBeenCalledWith('device-1', 'if_required', false);
    expect(executeReboot).not.toHaveBeenCalled();
  });

  it('treats a per-patch installed entry as an install even when installedCount is 0', async () => {
    // The two signals disagree: the summary counter says nothing installed, the
    // per-patch array says patch-1 did. `anyPatchInstalled` ORs them, so the
    // reboot still gets evaluated. Reading only `installedCount` would silently
    // reinstate #4228 for any agent whose counter is absent, stale, or wrong.
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: true,
      reason: 'Installed patch requires reboot',
      deferred: false,
      windowEndsAt: null,
    });

    await runDeviceExecution({
      approvedPatches: TWO_PATCHES,
      rebootPolicy: 'if_required',
      command: agentCommandRow({
        success: false,
        installedCount: 0,
        failedCount: 1,
        rebootRequired: true,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'installed', rebootRequired: true },
          { id: 'patch-2', externalId: 'KB5000002', status: 'failed', error: '0x80070005' },
        ],
      }),
    });

    expect(evaluateRebootPolicy).toHaveBeenCalledWith('device-1', 'if_required', true);
    expect(executeReboot).toHaveBeenCalled();
  });

  it('evaluates the reboot policy for a rollback-only run with no net installs', async () => {
    // Deliberate: `rolled_back` counts as "the device changed". Uninstalling a
    // patch can require a restart just as installing one can, so a rollback that
    // reports rebootRequired must reach the policy even though nothing was
    // installed. Pinned because it is the least obvious arm of anyPatchInstalled
    // and reads like a copy-paste at a glance.
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: true,
      reason: 'Installed patch requires reboot',
      deferred: false,
      windowEndsAt: null,
    });

    await runDeviceExecution({
      approvedPatches: TWO_PATCHES,
      rebootPolicy: 'if_required',
      command: agentCommandRow({
        success: false,
        installedCount: 0,
        failedCount: 1,
        rebootRequired: true,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'rolled_back', rebootRequired: true },
          { id: 'patch-2', externalId: 'KB5000002', status: 'failed', error: '0x80070005' },
        ],
      }),
    });

    expect(evaluateRebootPolicy).toHaveBeenCalledWith('device-1', 'if_required', true);
    expect(executeReboot).toHaveBeenCalled();
  });
});

// ============================================================================
// #4267 — patch_job_results per-patch status must not collapse to the batch's
// overall status
// ============================================================================

const THREE_PATCHES = [
  { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: true },
  { patchId: 'patch-2', externalId: 'KB5000002', requiresReboot: false },
  { patchId: 'patch-3', externalId: 'KB5000003', requiresReboot: false },
];

describe('per-patch patch_job_results status is not collapsed to the batch status (#4267)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(executeReboot).mockResolvedValue({ success: true, delayMinutes: 15 });
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: false,
      reason: 'no reboot needed for this test',
      deferred: false,
      windowEndsAt: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('stops polling when the command is cancelled mid-poll and records the device skipped with the reason', async () => {
    const insertedRows: any[] = [];

    const result: any = await runDeviceExecution({
      approvedPatches: THREE_PATCHES,
      command: {
        status: 'cancelled',
        result: { status: 'cancelled', reason: 'device_moved_org', cancelledBy: 'claim_eligibility' },
      },
      insertedRows,
    });

    expect(insertedRows).toHaveLength(3);
    expect(insertedRows.every((r: any) => r.status === 'skipped' && r.errorMessage === 'device_moved_org')).toBe(true);
    expect(result).toMatchObject({ success: false, applied: true });
  });

  // #14133: on the synchronous (online) path a refused patch's skipped row is written once, AFTER
  // the finalizer's own rows; written before, the device's only rows would be terminal and the
  // finalizer's double-write fence would drop the agent's result.
  it('writes a held patch\'s skipped row once, after the finalizer records the installed one', async () => {
    loadHeldMock.mockResolvedValue(new Map([['winget:zoom.zoom', [{
      provider: 'winget', packageId: 'Zoom.Zoom', version: '6.4.1', origin: 'partner_manual', reasonCode: 'manual', expiresAt: null,
    }]]]));
    const insertedRows: any[] = [];

    const result: any = await runDeviceExecution({
      approvedPatches: [
        { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: false },
        // The device row carries no agent version, so the agent cannot check holds itself.
        { patchId: 'patch-w', externalId: 'winget:Zoom.Zoom', requiresReboot: false },
      ],
      command: agentCommandRow({
        success: true,
        installedCount: 1,
        failedCount: 0,
        rebootRequired: false,
        results: [{ id: 'patch-1', externalId: 'KB5000001', status: 'installed', rebootRequired: false }],
      }),
      insertedRows,
    });

    expect(result).toMatchObject({ applied: true });
    const payload = vi.mocked(dispatchDeviceCommand).mock.calls[0]![0].payload as any;
    expect(payload.patchIds).toEqual(['patch-1']);
    expect(insertedRows.map((r: any) => [r.patchId, r.status, r.errorMessage ?? null])).toEqual([
      ['patch-1', 'completed', null],
      ['patch-w', 'skipped', 'agent_too_old_for_held_package'],
    ]);
  });

  it('records a mixed batch (one failed, two installed) with per-patch status, not all-failed', async () => {
    const insertedRows: any[] = [];

    await runDeviceExecution({
      approvedPatches: THREE_PATCHES,
      command: agentCommandRow({
        success: false,
        installedCount: 2,
        failedCount: 1,
        rebootRequired: true,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'installed', rebootRequired: true },
          { id: 'patch-2', externalId: 'KB5000002', status: 'failed', error: '0x80070005' },
          { id: 'patch-3', externalId: 'KB5000003', status: 'installed', rebootRequired: false },
        ],
      }),
      insertedRows,
    });

    expect(insertedRows).toHaveLength(3);
    const byPatchId = Object.fromEntries(insertedRows.map((r: any) => [r.patchId, r]));

    // The batch's aggregate status is "failed" (one patch failed) — the two
    // patches that installed cleanly must NOT inherit that.
    expect(byPatchId['patch-1'].status).toBe('completed');
    expect(byPatchId['patch-1'].errorMessage).toBeNull();

    expect(byPatchId['patch-2'].status).toBe('failed');
    expect(byPatchId['patch-2'].errorMessage).toBe('0x80070005');

    expect(byPatchId['patch-3'].status).toBe('completed');
    expect(byPatchId['patch-3'].errorMessage).toBeNull();
  });

  it('matches each per-patch result on the agent-reported `id` field, not a `patchId` field the agent never sends', async () => {
    const insertedRows: any[] = [];

    await runDeviceExecution({
      // Single patch, fully successful, but `success: false` / exitCode 1 on
      // the command overall (a batch where something else — not modeled here
      // — failed at the command level) so `overallSuccess` is false. If the
      // lookup silently failed (because it keys off a `patchId` field the
      // agent never sends) and fell back to `externalId`, which also
      // deliberately does NOT match here, `perPatchResult` would be undefined
      // and the row would incorrectly fall back to `overallSuccess` → 'failed'.
      // Only a real `id` match can make this row 'completed'.
      approvedPatches: [{ patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: false }],
      command: agentCommandRow({
        success: false,
        installedCount: 1,
        failedCount: 0,
        rebootRequired: false,
        results: [
          { id: 'patch-1', externalId: 'DIFFERENT-EXTERNAL-ID', status: 'installed' },
        ],
      }),
      insertedRows,
    });

    expect(insertedRows).toHaveLength(1);
    // externalId doesn't match, so only the `id` branch can have found this
    // entry. A lookup that still keyed off `patchId` (which the agent never
    // sends) would find nothing and fall back to `overallSuccess` → 'failed'.
    expect(insertedRows[0].status).toBe('completed');
    expect(insertedRows[0].rebootRequired).toBe(false);
  });

  it('falls back to the batch status only when no per-patch entry matches at all', async () => {
    const insertedRows: any[] = [];

    await runDeviceExecution({
      approvedPatches: [{ patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: true }],
      command: agentCommandRow({
        success: true,
        installedCount: 1,
        failedCount: 0,
        rebootRequired: false,
        // No results array at all — an omitted/legacy payload.
        results: [],
      }),
      insertedRows,
    });

    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0].status).toBe('completed');
    expect(insertedRows[0].rebootRequired).toBe(true);
  });

  it('records a rolled_back per-patch entry as completed', async () => {
    const insertedRows: any[] = [];

    await runDeviceExecution({
      approvedPatches: [{ patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: false }],
      command: agentCommandRow({
        success: false,
        installedCount: 0,
        failedCount: 0,
        rebootRequired: false,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'rolled_back' },
        ],
      }),
      insertedRows,
    });

    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0].status).toBe('completed');
    expect(insertedRows[0].errorMessage).toBeNull();
  });

  it('falls back to the batch status when a matched per-patch entry carries neither success nor status', async () => {
    const insertedRows: any[] = [];

    await runDeviceExecution({
      // A malformed/legacy entry: it matches on `id` but reports nothing
      // about its own outcome, so `isPatchResultSuccessful` has nothing to
      // read and must defer to the batch's overall status.
      approvedPatches: [{ patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: false }],
      command: agentCommandRow({
        success: true,
        installedCount: 1,
        failedCount: 0,
        rebootRequired: false,
        results: [{ id: 'patch-1', externalId: 'KB5000001' } as any],
      }),
      insertedRows,
    });

    expect(insertedRows).toHaveLength(1);
    // overallSuccess is true here (completed command, exit 0, success: true),
    // so the fallback lands on 'completed' — flip `command.success` to false
    // in a variant of this scenario and it would land on 'failed' instead,
    // proving the row really is following the fallback and not some other path.
    expect(insertedRows[0].status).toBe('completed');
  });

  it('records the per-patch error and falls back to the command-level error when the entry has none', async () => {
    const insertedRows: any[] = [];

    await runDeviceExecution({
      approvedPatches: [
        { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: false },
        { patchId: 'patch-2', externalId: 'KB5000002', requiresReboot: false },
      ],
      command: agentCommandRow({
        success: false,
        installedCount: 0,
        failedCount: 2,
        rebootRequired: false,
        results: [
          // Carries its own error — must win over the command-level one.
          { id: 'patch-1', externalId: 'KB5000001', status: 'failed', error: 'per-patch error detail' },
          // No per-patch `error` — falls back to the command's own error/stderr.
          { id: 'patch-2', externalId: 'KB5000002', status: 'failed' },
        ],
      }),
      insertedRows,
    });

    expect(insertedRows).toHaveLength(2);
    const byPatchId = Object.fromEntries(insertedRows.map((r: any) => [r.patchId, r]));
    expect(byPatchId['patch-1'].status).toBe('failed');
    expect(byPatchId['patch-1'].output).toBe('per-patch error detail');
    expect(byPatchId['patch-1'].errorMessage).toBe('per-patch error detail');

    expect(byPatchId['patch-2'].status).toBe('failed');
    // agentCommandRow sets the command-level `error` to "<failedCount> patch
    // operations failed" whenever failedCount > 0.
    expect(byPatchId['patch-2'].errorMessage).toBe('2 patch operations failed');
  });

  it('records multiple failures in the same batch independently', async () => {
    const insertedRows: any[] = [];

    await runDeviceExecution({
      approvedPatches: THREE_PATCHES,
      command: agentCommandRow({
        success: false,
        installedCount: 1,
        failedCount: 2,
        rebootRequired: true,
        results: [
          { id: 'patch-1', externalId: 'KB5000001', status: 'installed', rebootRequired: true },
          { id: 'patch-2', externalId: 'KB5000002', status: 'failed', error: 'error-2' },
          { id: 'patch-3', externalId: 'KB5000003', status: 'failed', error: 'error-3' },
        ],
      }),
      insertedRows,
    });

    expect(insertedRows).toHaveLength(3);
    const byPatchId = Object.fromEntries(insertedRows.map((r: any) => [r.patchId, r]));
    expect(byPatchId['patch-1'].status).toBe('completed');
    expect(byPatchId['patch-2'].status).toBe('failed');
    expect(byPatchId['patch-2'].errorMessage).toBe('error-2');
    expect(byPatchId['patch-3'].status).toBe('failed');
    expect(byPatchId['patch-3'].errorMessage).toBe('error-3');
  });
});

// ============================================================================
// #5128 W3 — offline devices are queued, not skipped
// ============================================================================

describe('offline devices are queued instead of skipped (#5128 W3)', () => {
  const APPROVED = [
    { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: true },
    { patchId: 'patch-2', externalId: 'KB5000002', requiresReboot: false },
  ];

  let insertedRows: any[];
  let updateSets: any[];

  function primeDeviceExecution(opts: {
    offlineBehavior?: string;
    scheduleNextOccurrenceAt?: string | null;
  }) {
    vi.mocked(db.select)
      // 1. patch job row
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: { ringId: null, autoApprove: {} },
        targets: {
          deviceIds: ['device-1'],
          deployment: {
            rebootPolicy: 'if_required',
            ...(opts.offlineBehavior ? { offlineBehavior: opts.offlineBehavior } : {}),
          },
          ...(opts.scheduleNextOccurrenceAt !== undefined
            ? { scheduleNextOccurrenceAt: opts.scheduleNextOccurrenceAt }
            : {}),
        },
      }]) as any)
      // 2. device-in-org check
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      // 3. patch records for the install command
      .mockImplementationOnce(() => createWhereSelectChain(
        APPROVED.map((p) => ({
          id: p.patchId,
          source: 'windows_update',
          externalId: p.externalId,
          title: p.externalId,
        })),
      ) as any);

    // Anything past the three setup reads is checkAndFinalizeJob (only reached
    // on the skip path) — returning no job row makes it a no-op.
    vi.mocked(db.select).mockImplementation(() => createSelectChain([]) as any);

    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce(APPROVED as any);
  }

  async function runPrepared() {
    createPatchJobDeviceWorker();
    return shared.processorRefs['patch-job-devices']({
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-1',
      },
    });
  }

  beforeEach(() => {
    vi.resetAllMocks();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    insertedRows = [];
    updateSets = [];
    vi.mocked(db.insert).mockImplementation(() => ({
      values: vi.fn((v: any) => {
        insertedRows.push(v);
        return Promise.resolve();
      }),
    }) as any);
    vi.mocked(db.update).mockImplementation(() => ({
      set: vi.fn((v: any) => {
        updateSets.push(v);
        return {
          where: vi.fn(() =>
            Object.assign(Promise.resolve([{ id: 'w0' }]), {
              returning: vi.fn(() => Promise.resolve([{ id: 'w0' }])),
            }),
          ),
        };
      }),
    }) as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('records a queued row per approved patch and moves the device from pending to queued', async () => {
    primeDeviceExecution({ offlineBehavior: 'queue', scheduleNextOccurrenceAt: null });
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true,
      command: { id: 'cmd-queued' },
      delivery: 'queued_offline',
      deliverBy: new Date('2026-10-20T02:00:00.000Z'),
    } as any);

    const result: any = await runPrepared();

    expect(result).toMatchObject({ kind: 'queued', commandId: 'cmd-queued', patchCount: 2 });
    expect(insertedRows).toHaveLength(2);
    expect(insertedRows.every((r) => r.status === 'queued')).toBe(true);
    expect(insertedRows.map((r) => r.patchId).sort()).toEqual(['patch-1', 'patch-2']);
    // The rows carry the approved set's static reboot flags so the finalizer can
    // rebuild it without re-resolving approvals days later.
    expect(insertedRows.find((r) => r.patchId === 'patch-1').rebootRequired).toBe(true);
    // One counter write: pending -1 / queued +1. Nothing else moved.
    expect(updateSets).toHaveLength(1);
    expect(Object.keys(updateSets[0]).sort()).toEqual(['devicesPending', 'devicesQueued']);
  });

  // #14042 review: a device that starts after the completion check failed it
  // reaches the offline hand-off with no pending slot. The install_patches row
  // was already written through this transaction; it must not commit live.
  it('cancels the install it just queued when the offline hand-off is refused', async () => {
    primeDeviceExecution({ offlineBehavior: 'queue', scheduleNextOccurrenceAt: null });
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true,
      command: { id: 'cmd-refused' },
      delivery: 'queued_offline',
      deliverBy: null,
    } as any);
    // recordDeviceQueued's counter move: the fence matches nothing.
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn((v: any) => {
        updateSets.push(v);
        return { where: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([])) })) };
      }),
    }) as any);

    const result: any = await runPrepared();

    expect(result).toMatchObject({ kind: 'error', error: 'job_timed_out_device' });
    // No queued rows and no counter beyond the refused move.
    expect(insertedRows).toHaveLength(0);
    expect(updateSets).toHaveLength(1);
    expect(Object.keys(updateSets[0]).sort()).toEqual(['devicesPending', 'devicesQueued']);
    expect(cancelDeviceCommands).toHaveBeenCalledTimes(1);
    expect(vi.mocked(cancelDeviceCommands).mock.calls[0]![0]).toMatchObject({
      result: { status: 'cancelled', reason: 'job_timed_out_device' },
      patchCancelReason: 'job_timed_out_device',
    });
  });

  it('does not cancel anything when the offline hand-off succeeds', async () => {
    primeDeviceExecution({ offlineBehavior: 'queue', scheduleNextOccurrenceAt: null });
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true,
      command: { id: 'cmd-queued' },
      delivery: 'queued_offline',
      deliverBy: null,
    } as any);

    const result: any = await runPrepared();

    expect(result.kind).toBe('queued');
    expect(cancelDeviceCommands).not.toHaveBeenCalled();
  });

  it('a push the claim cancels closes the device as skipped with the reason, without the 30-minute poll', async () => {
    vi.useFakeTimers();
    try {
      primeDeviceExecution({ offlineBehavior: 'queue', scheduleNextOccurrenceAt: null });
      // The command as the claim left it, then the finalizer's idempotency read
      // (no rows yet on the synchronous path).
      vi.mocked(db.select)
        .mockImplementationOnce(() => createSelectChain([{ id: 'cmd-cancelled', payload: {} }]) as any)
        .mockImplementationOnce(() => createWhereSelectChain([]) as any);
      vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
        ok: true,
        command: { id: 'cmd-cancelled', status: 'cancelled' },
        delivery: 'cancelled',
        cancelReason: 'requester_inactive',
        deliverBy: null,
      } as any);

      // No timer is advanced: a task that polled would never settle here.
      const result: any = await runPrepared();

      expect(result).toMatchObject({ kind: 'cancelled', commandId: 'cmd-cancelled', reason: 'requester_inactive' });
      expect(insertedRows).toHaveLength(2);
      expect(insertedRows.every((r) => r.status === 'skipped' && r.errorMessage === 'requester_inactive')).toBe(true);
      // The device leaves devices_pending (skips count toward completed).
      expect(updateSets.some((s) => 'devicesPending' in s && 'devicesCompleted' in s)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not poll for a result — the BullMQ task ends immediately', async () => {
    vi.useFakeTimers();
    try {
      primeDeviceExecution({ offlineBehavior: 'queue', scheduleNextOccurrenceAt: null });
      vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
        ok: true,
        command: { id: 'cmd-queued' },
        delivery: 'queued_offline',
        deliverBy: null,
      } as any);

      // No timer is advanced: a task that still polled would never settle here.
      const result: any = await runPrepared();

      expect(result.kind).toBe('queued');
      // The only db.select calls are the three setup reads — no device_commands poll.
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds the delivery deadline by the next scheduled occurrence', async () => {
    const nextOccurrence = new Date(Date.now() + 60 * 60 * 1000); // 1h out
    primeDeviceExecution({
      offlineBehavior: 'queue',
      scheduleNextOccurrenceAt: nextOccurrence.toISOString(),
    });
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true,
      command: { id: 'cmd-queued' },
      delivery: 'queued_offline',
      deliverBy: nextOccurrence,
    } as any);

    await runPrepared();

    const call = vi.mocked(dispatchDeviceCommand).mock.calls[0]![0];
    expect(call.type).toBe('install_patches');
    expect((call.payload as any).patchJobId).toBe('job-1');
    expect(call.offlinePolicy?.kind).toBe('queue');
    // min(7d standard TTL, ~1h to the next occurrence) — the occurrence wins.
    const within = (call.offlinePolicy as { deliverWithinMs: number }).deliverWithinMs;
    expect(within).toBeGreaterThan(0);
    expect(within).toBeLessThanOrEqual(60 * 60 * 1000);
  });

  it("passes an explicit reject policy for offlineBehavior 'skip', keeping today's skip", async () => {
    primeDeviceExecution({ offlineBehavior: 'skip' });
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: false,
      code: 'device_offline',
      error: 'Device is offline, cannot execute command',
    } as any);

    const result: any = await runPrepared();

    expect(vi.mocked(dispatchDeviceCommand).mock.calls[0]![0].offlinePolicy).toEqual({
      kind: 'reject',
    });
    expect(result.error).toContain('cannot execute command');
    // markDeviceSkipped's whole-device summary row. `patchId` is NULL, not the
    // old nil UUID, which had no `patches` row and raised 23503 on a real DB.
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0]).toMatchObject({
      status: 'skipped',
      errorMessage: 'device_offline',
      patchId: null,
    });
  });

  it('records a distinct reason when the stamped next occurrence is already past', async () => {
    primeDeviceExecution({
      offlineBehavior: 'queue',
      // Stale stamp — a policy schedule edited under a running job.
      scheduleNextOccurrenceAt: new Date(Date.now() - 60_000).toISOString(),
    });
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: false,
      code: 'device_offline',
      error: 'Device is offline, cannot execute command',
    } as any);

    await runPrepared();

    // Reject rather than queue a row the reaper expires on its next pass...
    expect(vi.mocked(dispatchDeviceCommand).mock.calls[0]![0].offlinePolicy).toEqual({
      kind: 'reject',
    });
    // ...but NOT recorded as a plain 'device_offline', which is what a
    // deliberately configured `skip` writes. Support cannot tell a silent
    // degradation from a configured one if both rows read the same.
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0].errorMessage).toBe('device_offline_deadline_stale');
  });

  it('always supplies the standard queue policy when no next occurrence is stamped', async () => {
    primeDeviceExecution({ offlineBehavior: 'queue', scheduleNextOccurrenceAt: null });
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true,
      command: { id: 'cmd-queued' },
      delivery: 'queued_offline',
      deliverBy: null,
    } as any);

    await runPrepared();

    expect(vi.mocked(dispatchDeviceCommand).mock.calls[0]![0].offlinePolicy).toEqual({
      kind: 'queue',
      deliverWithinMs: 7 * 24 * 60 * 60 * 1000,
    });
  });
});

describe('completion checker keeps a job open while devices are queued (#5128 W3)', () => {
  let updateSets: any[];

  beforeEach(() => {
    vi.resetAllMocks();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    vi.spyOn(console, 'log').mockImplementation(() => {});
    updateSets = [];
    vi.mocked(db.update).mockImplementation(() => ({
      set: vi.fn((v: any) => {
        updateSets.push(v);
        return {
          where: vi.fn(() =>
            Object.assign(Promise.resolve([{ id: 'w0' }]), {
              returning: vi.fn(() => Promise.resolve([{ id: 'w0' }])),
            }),
          ),
        };
      }),
    }) as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runCompletionCheck(job: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    vi.mocked(db.select).mockImplementationOnce(() => createSelectChain([job]) as any);
    createPatchJobWorker();
    return shared.processorRefs['patch-jobs']({
      data: { type: 'check-completion', patchJobId: 'job-1', ...extra },
    });
  }

  it('does nothing to a running job before its deadline, and re-checks at the deadline', async () => {
    const startedAt = new Date(Date.now() - 5 * 60 * 1000);
    const result: any = await runCompletionCheck({
      id: 'job-1',
      status: 'running',
      startedAt,
      devicesPending: 3,
      devicesQueued: 0,
      devicesFailed: 0,
    });

    expect(result).toMatchObject({ notYetDue: true });
    expect(updateSets).toHaveLength(0);
    const dueAt = startedAt.getTime() + 35 * 60 * 1000;
    expect(shared.addMock).toHaveBeenCalledWith(
      'check-completion',
      { type: 'check-completion', patchJobId: 'job-1', dueAttempt: 1 },
      expect.objectContaining({ jobId: `patch-job-completion-job-1-due-${dueAt}-1` }),
    );
    const delay = shared.addMock.mock.calls[0]![2].delay;
    expect(delay).toBeGreaterThan(29 * 60 * 1000);
    expect(delay).toBeLessThanOrEqual(30 * 60 * 1000);
  });

  // The deadline check itself can run early when the checking process's clock
  // is behind the one that stamped startedAt by more than the slack. Re-adding
  // its own job id would be ignored while that job is active, so no check
  // would follow; the re-add carries the next attempt number and waits at
  // least a minute.
  it('a deadline check that finds itself early queues another under a new id, at least a minute out', async () => {
    const startedAt = new Date(Date.now() - 33 * 60 * 1000);
    const result: any = await runCompletionCheck(
      { id: 'job-1', status: 'running', startedAt, devicesPending: 1, devicesQueued: 0, devicesFailed: 0 },
      { dueAttempt: 1 },
    );

    expect(result).toMatchObject({ notYetDue: true });
    expect(updateSets).toHaveLength(0);
    const dueAt = startedAt.getTime() + 35 * 60 * 1000;
    const [name, data, opts] = shared.addMock.mock.calls[0]!;
    expect(name).toBe('check-completion');
    expect(data).toEqual({ type: 'check-completion', patchJobId: 'job-1', dueAttempt: 2 });
    expect(opts.jobId).toBe(`patch-job-completion-job-1-due-${dueAt}-2`);
    expect(opts.delay).toBeGreaterThanOrEqual(60 * 1000);
  });

  it('a deadline check that is still early after every re-check attempt acts instead of re-queueing', async () => {
    const result: any = await runCompletionCheck(
      {
        id: 'job-1',
        status: 'running',
        startedAt: new Date(Date.now() - 20 * 60 * 1000),
        devicesPending: 2,
        devicesQueued: 0,
        devicesFailed: 0,
      },
      { dueAttempt: 30 },
    );

    expect(result).toMatchObject({ timedOut: true, pendingAtTimeout: 2 });
    expect(updateSets[0].status).toBe('failed');
    expect(shared.addMock).not.toHaveBeenCalled();
  });

  it('force-fails the pending devices once the deadline has passed', async () => {
    const result: any = await runCompletionCheck({
      id: 'job-1',
      status: 'running',
      startedAt: new Date(Date.now() - 36 * 60 * 1000),
      devicesPending: 2,
      devicesQueued: 0,
      devicesFailed: 0,
    });

    expect(result).toMatchObject({ timedOut: true, pendingAtTimeout: 2 });
    expect(updateSets).toHaveLength(1);
    expect(updateSets[0].status).toBe('failed');
    expect(shared.addMock).not.toHaveBeenCalled();
  });

  it('leaves the job running and writes nothing when only queued devices remain', async () => {
    const result: any = await runCompletionCheck({
      id: 'job-1',
      status: 'running',
      devicesPending: 0,
      devicesQueued: 2,
      devicesFailed: 0,
    });

    expect(result).toEqual({ waitingForQueuedDevices: 2 });
    expect(updateSets).toHaveLength(0);
  });

  it('force-fails the pending devices but does not terminalise a job with queued devices', async () => {
    const result: any = await runCompletionCheck({
      id: 'job-1',
      status: 'running',
      devicesPending: 3,
      devicesQueued: 1,
      devicesFailed: 0,
    });

    expect(result).toMatchObject({
      timedOut: true,
      pendingAtTimeout: 3,
      waitingForQueuedDevices: 1,
    });
    expect(updateSets).toHaveLength(1);
    expect(updateSets[0]).not.toHaveProperty('status');
    expect(updateSets[0]).not.toHaveProperty('completedAt');
    expect(updateSets[0].devicesPending).toBe(0);
    // The pending devices are still force-FAILED — only the job's terminal flip
    // is withheld. Dropping this write would silently lose three devices.
    expect(updateSets[0]).toHaveProperty('devicesFailed');
  });

  it('still terminalises a job with no queued devices (unchanged behaviour)', async () => {
    const result: any = await runCompletionCheck({
      id: 'job-1',
      status: 'running',
      devicesPending: 0,
      devicesQueued: 0,
      devicesFailed: 1,
    });

    expect(result).toEqual({ finalStatus: 'failed' });
    expect(updateSets).toHaveLength(1);
    expect(updateSets[0].status).toBe('failed');
  });
});

// ============================================================================
// #6632 — the per-device worker must never read the parent before the claim
// that flipped it to `running` has committed.
// ============================================================================

describe('claim commits before device fan-out (#6632)', () => {
  function thenableChain(result: unknown = undefined) {
    const c: any = {};
    c.set = vi.fn(() => c);
    c.values = vi.fn(() => Promise.resolve(result));
    c.where = vi.fn(() => Promise.resolve(result));
    return c;
  }

  let addDepths: number[];
  let writeDepths: { op: string; depth: number }[];

  beforeEach(() => {
    vi.clearAllMocks();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    shared.txDepth = 0;
    shared.getJobMock.mockResolvedValue(null);
    addDepths = [];
    writeDepths = [];
    shared.addMock.mockImplementation(async () => {
      addDepths.push(shared.txDepth);
      return { id: 'queue-job-1' };
    });
    __testOnly.resetWedgedJobReporting();
  });

  afterEach(() => {
    shared.addMock.mockReset();
  });

  function primeScheduledJob(deviceIds: string[]) {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'scheduled',
        targets: { deviceIds },
      }]) as any)
      .mockImplementation(() => createSelectChain([
        { status: 'running', devicesPending: deviceIds.length, devicesFailed: 1 },
      ]) as any);
    vi.mocked(db.update)
      .mockImplementationOnce(() => {
        writeDepths.push({ op: 'claim', depth: shared.txDepth });
        return createUpdateChain([{ id: 'job-1' }]) as any;
      })
      .mockImplementation(() => {
        writeDepths.push({ op: 'update', depth: shared.txDepth });
        return thenableChain() as any;
      });
    vi.mocked(db.insert).mockImplementation(() => {
      writeDepths.push({ op: 'insert', depth: shared.txDepth });
      return thenableChain() as any;
    });
  }

  it('enqueues no device job or completion check while the claim transaction is open', async () => {
    primeScheduledJob(['device-1', 'device-2']);

    createPatchJobWorker();
    const result = await shared.processorRefs['patch-jobs']({
      data: { type: 'execute-patch-job', patchJobId: 'job-1' },
    });

    expect(result).toEqual({ dispatched: 2, dispatchFailed: 0 });
    // The claim itself ran inside a system DB context (i.e. a transaction)...
    expect(writeDepths).toContainEqual({ op: 'claim', depth: 1 });
    // ...and every BullMQ add (2 device jobs + the completion check) happened
    // only after it had closed. Before the fix every add ran at depth 1, so a
    // device worker could read the parent as still `scheduled` and skip.
    const names = shared.addMock.mock.calls.map(([name]: any[]) => name);
    expect(names).toEqual([
      'execute-patch-job-device',
      'execute-patch-job-device',
      'check-completion',
    ]);
    expect(addDepths).toEqual([0, 0, 0]);
  });

  it('records a device dispatch failure in its own short transaction, after the claim committed', async () => {
    primeScheduledJob(['device-1', 'device-2']);
    shared.addMock.mockImplementation(async (name: string, data: any) => {
      addDepths.push(shared.txDepth);
      if (name === 'execute-patch-job-device' && data.deviceId === 'device-1') {
        throw new Error('redis down');
      }
      return { id: 'queue-job-1' };
    });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    createPatchJobWorker();
    const result = await shared.processorRefs['patch-jobs']({
      data: { type: 'execute-patch-job', patchJobId: 'job-1' },
    });

    expect(result).toEqual({ dispatched: 1, dispatchFailed: 1 });
    expect(addDepths.length).toBe(3);
    expect(addDepths.every((d) => d === 0)).toBe(true);
    // The failure bookkeeping (result row + counter update) is DB work, so it
    // runs inside a context — one per device, never spanning a Redis call.
    const bookkeeping = writeDepths.filter((w) => w.op !== 'claim');
    expect(bookkeeping.map((w) => w.op)).toEqual(['insert', 'update']);
    expect(bookkeeping.every((w) => w.depth === 1)).toBe(true);
    consoleSpy.mockRestore();
  });

  // The claim now commits BEFORE fan-out, so a worker that dies in between
  // leaves a `running` row with no device jobs. BullMQ's stall detection
  // re-runs this job; that re-run must at least guarantee the completion
  // check, or nothing ever settles the row (the #1733 sweep only scans
  // `scheduled`). Device jobs are NOT re-added: one may already have run.
  it('re-entry on an already-running parent ensures the completion check and dispatches no device', async () => {
    vi.mocked(db.select).mockImplementationOnce(() => createSelectChain([{
      id: 'job-1',
      orgId: 'org-1',
      status: 'running',
      targets: { deviceIds: ['device-1'] },
    }]) as any);

    createPatchJobWorker();
    const result = await shared.processorRefs['patch-jobs']({
      data: { type: 'execute-patch-job', patchJobId: 'job-1' },
    });

    expect(result).toEqual({ skipped: true, reason: 'Job status is running' });
    expect(db.update).not.toHaveBeenCalled();
    expect(shared.addMock).toHaveBeenCalledTimes(1);
    expect(shared.addMock).toHaveBeenCalledWith(
      'check-completion',
      { type: 'check-completion', patchJobId: 'job-1' },
      expect.objectContaining({ jobId: 'patch-job-completion-job-1' }),
    );
    expect(addDepths).toEqual([0]);
  });

  it.each(['scheduled-but-lost-race', 'completed', 'cancelled'])(
    'a %s parent enqueues nothing',
    async (variant) => {
      if (variant === 'scheduled-but-lost-race') {
        vi.mocked(db.select).mockImplementationOnce(() => createSelectChain([{
          id: 'job-1', orgId: 'org-1', status: 'scheduled', targets: { deviceIds: ['device-1'] },
        }]) as any);
        vi.mocked(db.update).mockImplementationOnce(() => createUpdateChain([]) as any);
      } else {
        vi.mocked(db.select).mockImplementationOnce(() => createSelectChain([{
          id: 'job-1', orgId: 'org-1', status: variant, targets: { deviceIds: ['device-1'] },
        }]) as any);
      }

      createPatchJobWorker();
      await shared.processorRefs['patch-jobs']({
        data: { type: 'execute-patch-job', patchJobId: 'job-1' },
      });

      expect(shared.addMock).not.toHaveBeenCalled();
    },
  );

  it('completes an empty-target job inside the claim transaction and enqueues nothing', async () => {
    primeScheduledJob([]);

    createPatchJobWorker();
    const result = await shared.processorRefs['patch-jobs']({
      data: { type: 'execute-patch-job', patchJobId: 'job-1' },
    });

    expect(result).toEqual({ completed: true, reason: 'No target devices' });
    expect(shared.addMock).not.toHaveBeenCalled();
    expect(writeDepths).toEqual([
      { op: 'claim', depth: 1 },
      { op: 'update', depth: 1 },
    ]);
  });
});

describe('device worker re-delays while the parent is still scheduled (#6632)', () => {
  function deviceJob(extra: Record<string, unknown> = {}) {
    return {
      data: {
        type: 'execute-patch-job-device',
        patchJobId: 'job-1',
        deviceId: 'device-1',
        orgId: 'org-1',
        ...extra,
      },
      moveToDelayed: vi.fn().mockResolvedValue(undefined),
      updateData: vi.fn().mockResolvedValue(undefined),
    };
  }

  function primeParent(status: string) {
    vi.mocked(db.select).mockImplementationOnce(() => createSelectChain([{
      id: 'job-1',
      orgId: 'org-1',
      status,
      patches: {},
      targets: { deviceIds: ['device-1'] },
    }]) as any);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    shared.txDepth = 0;
  });

  it('re-delays itself (no attempt consumed) instead of a terminal skip', async () => {
    primeParent('scheduled');
    const job = deviceJob();
    let depthAtDelay = -1;
    job.moveToDelayed.mockImplementation(async () => {
      depthAtDelay = shared.txDepth;
    });

    createPatchJobDeviceWorker();
    const run = shared.processorRefs['patch-job-devices'](job, 'lock-token');

    await expect(run).rejects.toMatchObject({ name: 'DelayedError' });
    expect(job.updateData).toHaveBeenCalledWith(
      expect.objectContaining({ parentNotRunningRechecks: 1 }),
    );
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    const [when, token] = job.moveToDelayed.mock.calls[0]! as [number, string];
    expect(token).toBe('lock-token');
    expect(when).toBeGreaterThan(Date.now());
    // Re-delayed OUTSIDE the DB context: no pooled connection held across Redis.
    expect(depthAtDelay).toBe(0);
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
  });

  it('backs off further on each recheck', async () => {
    primeParent('scheduled');
    const first = deviceJob();
    createPatchJobDeviceWorker();
    await expect(shared.processorRefs['patch-job-devices'](first, 't')).rejects.toBeDefined();

    primeParent('scheduled');
    const third = deviceJob({ parentNotRunningRechecks: 2 });
    await expect(shared.processorRefs['patch-job-devices'](third, 't')).rejects.toBeDefined();

    const firstDelay = (first.moveToDelayed.mock.calls[0]![0] as number) - Date.now();
    const thirdDelay = (third.moveToDelayed.mock.calls[0]![0] as number) - Date.now();
    expect(thirdDelay).toBeGreaterThan(firstDelay);
    expect(third.updateData).toHaveBeenCalledWith(
      expect.objectContaining({ parentNotRunningRechecks: 3 }),
    );
  });

  it('gives up with a terminal skip and a report once the recheck budget is spent', async () => {
    primeParent('scheduled');
    const job = deviceJob({ parentNotRunningRechecks: __testOnly.MAX_PARENT_NOT_RUNNING_RECHECKS });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices'](job, 'lock-token');

    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Job not running' });
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'PatchParentNotRunningError' }),
      undefined,
      expect.anything(),
    );
    errorSpy.mockRestore();
  });

  it('reports and falls back to a terminal skip when the re-delay itself fails', async () => {
    primeParent('scheduled');
    const job = deviceJob();
    job.moveToDelayed.mockRejectedValueOnce(new Error('redis down'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices'](job, 'lock-token');

    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Job not running' });
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'PatchParentNotRunningError',
        message: expect.stringContaining('could not re-delay'),
      }),
      undefined,
      expect.anything(),
    );
    errorSpy.mockRestore();
  });

  it('falls back to a reported terminal skip when no lock token is available to re-delay with', async () => {
    primeParent('scheduled');
    const job = deviceJob();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices'](job, undefined);

    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Job not running' });
    expect(job.updateData).not.toHaveBeenCalled();
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'PatchParentNotRunningError',
        message: expect.stringContaining('no lock token'),
      }),
      undefined,
      expect.anything(),
    );
    errorSpy.mockRestore();
  });

  it.each(['cancelled', 'completed', 'failed'])(
    'keeps the terminal skip for a %s parent',
    async (status) => {
      primeParent(status);
      const job = deviceJob();

      createPatchJobDeviceWorker();
      const result = await shared.processorRefs['patch-job-devices'](job, 'lock-token');

      expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Job not running' });
      expect(job.moveToDelayed).not.toHaveBeenCalled();
      // #14423: a finished job's retried task gives back a restart stranded `sent`; a cancelled job's never.
      if (status === 'cancelled') expect(releaseStrandedPatchRestart).not.toHaveBeenCalled();
      else expect(releaseStrandedPatchRestart).toHaveBeenCalledWith(job.data.patchJobId, job.data.deviceId);
    },
  );

  it('keeps the terminal skip for a missing parent', async () => {
    vi.mocked(db.select).mockImplementationOnce(() => createSelectChain([]) as any);
    const job = deviceJob();

    createPatchJobDeviceWorker();
    const result = await shared.processorRefs['patch-job-devices'](job, 'lock-token');

    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Job not running' });
    expect(job.moveToDelayed).not.toHaveBeenCalled();
  });
});

// #11073, spec 4.6: what a vendor lane delivers is decided when the job runs, by the
// evaluator (patchEligibility.test.ts), and is never part of the frozen snapshot.
describe('a vendor lane is read at execution, not frozen in the job snapshot (#11073)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: false,
      reason: 'No reboot required',
      deferred: false,
      windowEndsAt: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('the same snapshot installs again on the next run once the lane stops delivering', async () => {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: { ringId: null, autoApprove: {} },
        targets: { deviceIds: ['device-1'], deployment: { rebootPolicy: 'never' } },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      .mockImplementationOnce(() => createSelectChain([]) as any);
    vi.mocked(db.insert).mockImplementationOnce(() => ({ values: vi.fn(() => Promise.resolve()) }) as any);
    vi.mocked(db.update).mockImplementationOnce(() => ({
      set: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
    }) as any);
    // The lane is delivering the only candidate, so nothing is approved.
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce([]);

    createPatchJobDeviceWorker();
    const first = await shared.processorRefs['patch-job-devices']({
      data: { type: 'execute-patch-job-device', patchJobId: 'job-1', deviceId: 'device-1', orgId: 'org-1' },
    });
    expect(first).toEqual({ kind: 'skipped', skipped: true, reason: 'No approved patches' });

    // The lane has gone Overdue: the evaluator now hands the driver back.
    await runDeviceExecution({
      approvedPatches: [{ patchId: 'patch-1', externalId: 'wu-driver-1', requiresReboot: false }],
      rebootPolicy: 'never',
      command: agentCommandRow({
        success: true,
        installedCount: 1,
        failedCount: 0,
        rebootRequired: false,
        results: [{ id: 'patch-1', externalId: 'wu-driver-1', status: 'installed', rebootRequired: false }],
      }),
    });

    expect(resolveApprovedPatchesForDevice).toHaveBeenCalledTimes(2);
    expect(dispatchDeviceCommand).toHaveBeenCalledTimes(1);
    const [, , firstConfig] = vi.mocked(resolveApprovedPatchesForDevice).mock.calls[0]!;
    const [, , secondConfig] = vi.mocked(resolveApprovedPatchesForDevice).mock.calls[1]!;
    expect(secondConfig).toEqual(firstConfig);
    expect(JSON.stringify(firstConfig)).not.toMatch(/vendor|managed|oem/i);
  });
});

// An AI-initiated install job (manage_patches install) names its patches in
// `patches.patchIds`. The executor must install only those — still under every
// eligibility gate — and must never fall back to "every approved patch".
describe('a job that names its patches installs only those', () => {
  const A = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const B = 'aaaaaaaa-0000-4000-8000-00000000000b';
  const ELIGIBLE = [
    { patchId: A, externalId: 'KB5000001', requiresReboot: false },
    { patchId: B, externalId: 'KB5000002', requiresReboot: false },
  ];
  const NO_POLICY = { ringId: null, categoryRules: [], autoApprove: {}, deferralDays: 0 };
  const LIVE_RING = 'bbbbbbbb-0000-4000-8000-00000000000b';
  /** What `resolveDevicePatchEvaluation` returns around a config. */
  const evaluation = (config: unknown, ringUnavailable = false) => ({ config, ringName: null, ringUnavailable }) as any;

  let insertedRows: any[];

  function primeJob(
    patchesJson: Record<string, unknown>,
    opts: { dispatches: boolean; ringRow?: Record<string, unknown> | null } = { dispatches: true },
  ) {
    const select = vi.mocked(db.select)
      // 1. patch job row
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: patchesJson,
        targets: { deviceIds: ['device-1'], deployment: { offlineBehavior: 'queue' } },
      }]) as any)
      // 2. device-in-org check
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any);
    // 2b. the ring's FOR SHARE read (only when the config names a ring)
    if (opts.ringRow !== undefined) {
      select.mockImplementationOnce(() => createLockChain(opts.ringRow ? [opts.ringRow] : []) as any);
    }
    // 3. patch records for the install command (only read on the dispatch path)
    if (opts.dispatches) {
      select.mockImplementationOnce(() => createWhereSelectChain(
        ELIGIBLE.map((p) => ({ id: p.patchId, source: 'microsoft', externalId: p.externalId, title: p.externalId })),
      ) as any);
    }
    // Anything after that is checkAndFinalizeJob: no job row → no-op.
    vi.mocked(db.select).mockImplementation(() => createSelectChain([]) as any);
  }

  function createLockChain(rows: any[]) {
    const chain: any = {};
    chain.from = vi.fn(() => chain);
    chain.where = vi.fn(() => chain);
    chain.limit = vi.fn(() => chain);
    chain.for = vi.fn(() => Promise.resolve(rows));
    return chain;
  }

  /** The resolver honours its arguments: a requested list narrows, none returns everything eligible. */
  function argumentKeyedResolver(eligible = ELIGIBLE) {
    vi.mocked(resolveApprovedPatchesForDevice).mockImplementation((async (
      _d: string, _o: string, _c: unknown, requested?: { patchIds: string[] },
    ) => (requested ? eligible.filter((p) => requested.patchIds.includes(p.patchId)) : eligible)) as any);
  }

  function queuedDispatch() {
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true,
      command: { id: 'cmd-queued' },
      delivery: 'queued_offline',
      deliverBy: new Date('2026-12-01T00:00:00.000Z'),
    } as any);
  }

  async function run() {
    createPatchJobDeviceWorker();
    return shared.processorRefs['patch-job-devices']({
      data: { type: 'execute-patch-job-device', patchJobId: 'job-1', deviceId: 'device-1', orgId: 'org-1' },
    });
  }

  const dispatchedPatchIds = () =>
    (vi.mocked(dispatchDeviceCommand).mock.calls[0]![0] as unknown as { payload: { patchIds: string[] } }).payload.patchIds;

  beforeEach(() => {
    vi.resetAllMocks();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    insertedRows = [];
    // A device with no patch policy: manual approvals only.
    vi.mocked(resolveDevicePatchEvaluation).mockResolvedValue(evaluation(NO_POLICY));
    vi.mocked(db.insert).mockImplementation(() => ({
      values: vi.fn((v: any) => { insertedRows.push(v); return Promise.resolve(); }),
    }) as any);
    vi.mocked(db.update).mockImplementation(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() =>
          Object.assign(Promise.resolve([{ id: 'w0' }]), {
            returning: vi.fn(() => Promise.resolve([{ id: 'w0' }])),
          }),
        ),
      })),
    }) as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('installs only A when A and B are both approved and outstanding', async () => {
    primeJob({ patchIds: [A] });
    argumentKeyedResolver();
    queuedDispatch();

    const result: any = await run();

    expect(resolveApprovedPatchesForDevice).toHaveBeenCalledWith(
      'device-1', 'org-1', expect.any(Object), expect.objectContaining({ patchIds: [A], excludeSuperseded: true }),
    );
    expect(dispatchedPatchIds()).toEqual([A]);
    expect(result).toMatchObject({ kind: 'queued', patchCount: 1 });
  });

  it('never dispatches a patch outside the list, even if the resolver returned one', async () => {
    primeJob({ patchIds: [A] });
    // A resolver that ignored the list must not widen the install.
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce(ELIGIBLE as any);
    queuedDispatch();

    const result: any = await run();

    expect(dispatchedPatchIds()).toEqual([A]);
    expect(result).toMatchObject({ kind: 'queued', patchCount: 1 });
  });

  it('a requested patch that is not eligible installs nothing and skips the device with the reason', async () => {
    primeJob({ patchIds: [A] }, { dispatches: false });
    // A is not approved: the resolver judges it ineligible; B is approved but not asked for.
    argumentKeyedResolver([ELIGIBLE[1]!]);

    const result = await run();

    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    // Not "nothing approved" and not the vendor-lane question: those describe the whole device.
    expect(whyNoPendingPatchInstalls).not.toHaveBeenCalled();
    expect(insertedRows).toContainEqual(expect.objectContaining({
      deviceId: 'device-1', patchId: null, status: 'skipped', errorMessage: 'requested_patches_not_eligible',
    }));
    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Requested patches are not eligible' });
  });

  describe('requested patches that a decision keeps out are recorded, one row per patch and device', () => {
    /** The resolver as it is: eligible ones back, the others told to `onLeftOut`. */
    function resolverLeavingOut(eligible: typeof ELIGIBLE, leftOut: Array<{ patchId: string; reason: string }>) {
      vi.mocked(resolveApprovedPatchesForDevice).mockImplementation((async (
        _d: string, _o: string, _c: unknown, requested?: { onLeftOut?: (e: unknown[]) => void },
      ) => { requested?.onLeftOut?.(leftOut); return eligible; }) as any);
    }
    const skipRows = () => insertedRows.flat().filter((r: any) => r?.status === 'skipped');

    it('installs A and records B as skipped with held_version', async () => {
      primeJob({ patchIds: [A, B] });
      resolverLeavingOut([ELIGIBLE[0]!], [{ patchId: B, reason: 'held_version' }]);
      queuedDispatch();

      const result: any = await run();

      expect(result).toMatchObject({ kind: 'queued', patchCount: 1 });
      expect(skipRows()).toEqual([
        expect.objectContaining({ deviceId: 'device-1', patchId: B, errorMessage: 'held_version' }),
      ]);
    });

    it('records B also when the device could not be asked to install A', async () => {
      primeJob({ patchIds: [A, B] });
      resolverLeavingOut([ELIGIBLE[0]!], [{ patchId: B, reason: 'held_version' }]);
      vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({ ok: false, code: 'device_offline', error: 'offline' } as any);

      await run();

      expect(skipRows()).toEqual([
        expect.objectContaining({ patchId: B, errorMessage: 'held_version' }),
        expect.objectContaining({ patchId: null, errorMessage: 'device_offline' }),
      ]);
    });

    it('records a deferred patch, and none the device does not need', async () => {
      primeJob({ patchIds: [A, B] }, { dispatches: false });
      resolverLeavingOut([], [{ patchId: A, reason: 'not_outstanding' }, { patchId: B, reason: 'deferred_by_decision' }]);

      await run();

      expect(dispatchDeviceCommand).not.toHaveBeenCalled();
      expect(skipRows()).toEqual([
        expect.objectContaining({ patchId: B, errorMessage: 'deferred_by_decision' }),
        expect.objectContaining({ patchId: null, errorMessage: 'all_patches_left_out_by_decision' }),
      ]);
    });

    it.each([
      ['every one is declined or deferred', 'explicitly_declined', 'declined', 'all_patches_left_out_by_decision'],
      ['one of them waits for something else', 'awaiting_manual_approval', null, 'requested_patches_not_eligible'],
    ])('with nothing to install, says so when %s', async (_name, refusal, recorded, summary) => {
      primeJob({ patchIds: [A, B] }, { dispatches: false });
      resolverLeavingOut([], [{ patchId: A, reason: refusal }, { patchId: B, reason: 'deferred_by_decision' }]);

      await run();

      expect(skipRows().map((r: any) => [r.patchId, r.errorMessage])).toEqual([
        ...(recorded ? [[A, recorded]] : []), [B, 'deferred_by_decision'], [null, summary],
      ]);
    });

    it('says all_patches_held when every patch the device needs is held', async () => {
      primeJob({ patchIds: [A, B] }, { dispatches: false });
      resolverLeavingOut([], [{ patchId: A, reason: 'held_version' }, { patchId: B, reason: 'held_version' }]);

      await run();

      expect(skipRows()).toEqual([
        expect.objectContaining({ patchId: A, errorMessage: 'held_version' }),
        expect.objectContaining({ patchId: B, errorMessage: 'held_version' }),
        expect.objectContaining({ patchId: null, errorMessage: 'all_patches_held' }),
      ]);
    });
  });

  it.each([
    ['a string', A],
    ['an empty string', ''],
    ['null', null],
    ['an object', { 0: A }],
    ['an empty array', []],
    ['non-UUID ids', ['KB5000001']],
    ['one bad id among good ones', [A, 'not-a-uuid']],
    ['a non-string id', [A, 42]],
  ])('malformed patchIds (%s) install nothing and skip the device', async (_label, patchIds) => {
    primeJob({ patchIds }, { dispatches: false });
    argumentKeyedResolver();

    const result = await run();

    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(insertedRows).toContainEqual(expect.objectContaining({
      deviceId: 'device-1', patchId: null, status: 'skipped', errorMessage: 'invalid_patch_ids',
    }));
    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Invalid requested patch list' });
    expect(captureException).toHaveBeenCalled();
  });

  it('judges the list under the device\'s live evaluation config, passed whole', async () => {
    const live = {
      ringId: null, categoryRules: [], autoApprove: {}, deferralDays: 0,
      sources: ['os'], ringAppRules: [], ringReferenceInvalid: true,
    };
    vi.mocked(resolveDevicePatchEvaluation).mockResolvedValueOnce(evaluation(live));
    primeJob({ patchIds: [A] }, { dispatches: false });
    argumentKeyedResolver([]);

    const result = await run();

    expect(resolveDevicePatchEvaluation).toHaveBeenCalledWith('device-1');
    expect(vi.mocked(resolveApprovedPatchesForDevice).mock.calls[0]![2]).toEqual(live);
    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Requested patches are not eligible' });
  });

  it('a resolved ring goes through the locking read and takes its deferral and partner from it', async () => {
    vi.mocked(resolveDevicePatchEvaluation).mockResolvedValue(evaluation({
      ringId: LIVE_RING, ringPartnerId: null, categoryRules: [], autoApprove: { enabled: true }, deferralDays: 0,
    }));
    primeJob({ patchIds: [A] }, { dispatches: true, ringRow: { deferralDays: 7, partnerId: 'partner-9', enabled: true } });
    argumentKeyedResolver();
    queuedDispatch();

    const result: any = await run();

    expect(vi.mocked(resolveApprovedPatchesForDevice).mock.calls[0]![2]).toMatchObject({
      ringId: LIVE_RING, deferralDays: 7, ringPartnerId: 'partner-9', autoApprove: { enabled: true },
    });
    expect(result).toMatchObject({ kind: 'queued', patchCount: 1 });
    const payload = (vi.mocked(dispatchDeviceCommand).mock.calls[0]![0] as unknown as { payload: Record<string, unknown> }).payload;
    expect(payload.evaluationRingId).toBe(LIVE_RING);
  });

  // Ring-edit race: the first live read takes no lock, so a ring edit that
  // commits while the dispatch waits on FOR SHARE must still be what decides.
  // The config is read again once the lock is held.
  describe('the ring\'s rules are re-read once the ring lock is held', () => {
    const ringConfigWith = (autoApprove: unknown, ringId = LIVE_RING) =>
      ({ ringId, ringPartnerId: null, categoryRules: [], autoApprove, deferralDays: 0 });
    const LOCK = { deferralDays: 7, partnerId: 'partner-9', enabled: true };

    it('evaluates under the post-lock config, with deferral and partner from the locked row', async () => {
      const lockCallsAtRead: number[] = [];
      const recordLock = () => {
        const lockChain = vi.mocked(db.select).mock.results[2]?.value as { for?: { mock: { calls: unknown[] } } } | undefined;
        lockCallsAtRead.push(lockChain?.for?.mock.calls.length ?? 0);
      };
      vi.mocked(resolveDevicePatchEvaluation)
        .mockImplementationOnce(async () => { recordLock(); return evaluation(ringConfigWith({ before: true })); })
        .mockImplementationOnce(async () => { recordLock(); return evaluation(ringConfigWith({ after: true })); });
      primeJob({ patchIds: [A] }, { dispatches: true, ringRow: LOCK });
      argumentKeyedResolver();
      queuedDispatch();

      const result: any = await run();

      expect(lockCallsAtRead).toEqual([0, 1]);
      expect(vi.mocked(resolveApprovedPatchesForDevice).mock.calls[0]![2]).toEqual(expect.objectContaining({
        ringId: LIVE_RING, autoApprove: { after: true }, deferralDays: 7, ringPartnerId: 'partner-9',
      }));
      expect(result).toMatchObject({ kind: 'queued', patchCount: 1 });
    });

    it('reads once when the live config names no ring', async () => {
      primeJob({ patchIds: [A] });
      argumentKeyedResolver();
      queuedDispatch();

      await run();

      expect(resolveDevicePatchEvaluation).toHaveBeenCalledTimes(1);
    });

    it('a device that moved to a different ring meanwhile is skipped, not judged under an unlocked ring', async () => {
      vi.mocked(resolveDevicePatchEvaluation)
        .mockResolvedValueOnce(evaluation(ringConfigWith({})))
        .mockResolvedValueOnce(evaluation(ringConfigWith({}, 'cccccccc-0000-4000-8000-00000000000c')));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      primeJob({ patchIds: [A] }, { dispatches: false, ringRow: LOCK });
      argumentKeyedResolver();

      const result = await run();

      expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
      expect(dispatchDeviceCommand).not.toHaveBeenCalled();
      expect(insertedRows).toContainEqual(expect.objectContaining({ status: 'skipped', errorMessage: 'error_resolving_patches' }));
      expect(result).toEqual({ kind: 'error', error: 'Failed to resolve patches' });
    });

    it('a failure of the post-lock read is contained in a savepoint and skips the device', async () => {
      const depthAtRead: number[] = [];
      vi.mocked(resolveDevicePatchEvaluation)
        .mockResolvedValueOnce(evaluation(ringConfigWith({})))
        .mockImplementationOnce(async () => { depthAtRead.push(shared.savepointDepth); throw new Error('db down'); });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      primeJob({ patchIds: [A] }, { dispatches: false, ringRow: LOCK });
      argumentKeyedResolver();

      const result = await run();

      expect(depthAtRead).toEqual([1]);
      expect(dispatchDeviceCommand).not.toHaveBeenCalled();
      expect(insertedRows).toContainEqual(expect.objectContaining({ status: 'skipped', errorMessage: 'error_resolving_patches' }));
      expect(result).toEqual({ kind: 'error', error: 'Failed to resolve patches' });
    });
  });

  it.each([
    ['disabled', { deferralDays: 0, partnerId: 'partner-9', enabled: false }],
    ['missing', null],
  ])('a resolved ring %s at the locking read skips the device with ring_unavailable', async (_label, ringRow) => {
    vi.mocked(resolveDevicePatchEvaluation).mockResolvedValueOnce(evaluation({
      ringId: LIVE_RING, categoryRules: [], autoApprove: {}, deferralDays: 0,
    }));
    primeJob({ patchIds: [A] }, { dispatches: false, ringRow });
    argumentKeyedResolver();

    const result = await run();

    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(insertedRows).toContainEqual(expect.objectContaining({ status: 'skipped', errorMessage: 'ring_unavailable' }));
    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Update ring deleted or disabled' });
  });

  it('the live config read runs inside its own savepoint, so a caught failure cannot abort the device transaction', async () => {
    const depthAtRead: number[] = [];
    vi.mocked(resolveDevicePatchEvaluation).mockImplementationOnce(async () => {
      depthAtRead.push(shared.savepointDepth);
      return evaluation(NO_POLICY);
    });
    primeJob({ patchIds: [A] });
    argumentKeyedResolver();
    queuedDispatch();

    await run();

    expect(depthAtRead).toEqual([1]);
  });

  it('a device whose ring is disabled or deleted skips with ring_unavailable, not "not eligible"', async () => {
    vi.mocked(resolveDevicePatchEvaluation).mockResolvedValueOnce(evaluation({
      ringId: null, categoryRules: [], autoApprove: {}, deferralDays: 0, ringAppRules: [], ringReferenceInvalid: true,
    }, true));
    primeJob({ patchIds: [A] }, { dispatches: false });
    argumentKeyedResolver();

    const result = await run();

    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(insertedRows).toContainEqual(expect.objectContaining({ status: 'skipped', errorMessage: 'ring_unavailable' }));
    expect(result).toEqual({ kind: 'skipped', skipped: true, reason: 'Update ring deleted or disabled' });
  });

  it('a failure resolving the live config installs nothing and skips the device', async () => {
    vi.mocked(resolveDevicePatchEvaluation).mockRejectedValueOnce(new Error('db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    primeJob({ patchIds: [A] }, { dispatches: false });
    argumentKeyedResolver();

    const result = await run();

    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(insertedRows).toContainEqual(expect.objectContaining({ status: 'skipped', errorMessage: 'error_resolving_patches' }));
    expect(result).toEqual({ kind: 'error', error: 'Failed to resolve patches' });
  });

  it('no ring resolved: the command carries no evaluationRingId', async () => {
    primeJob({ patchIds: [A] });
    argumentKeyedResolver();
    queuedDispatch();

    await run();

    const payload = (vi.mocked(dispatchDeviceCommand).mock.calls[0]![0] as unknown as { payload: Record<string, unknown> }).payload;
    expect(payload).not.toHaveProperty('evaluationRingId');
  });

  it('a job without patchIds but with a ring: the command carries no evaluationRingId (exact payload keys)', async () => {
    primeJob(
      { ringId: LIVE_RING, autoApprove: {} },
      { dispatches: true, ringRow: { deferralDays: 0, partnerId: 'partner-9', enabled: true } },
    );
    argumentKeyedResolver();
    queuedDispatch();

    const result: any = await run();

    expect(result).toMatchObject({ kind: 'queued', patchCount: 2 });
    expect(resolveDevicePatchEvaluation).not.toHaveBeenCalled();
    expect(vi.mocked(resolveApprovedPatchesForDevice).mock.calls[0]![2]).toMatchObject({ ringId: LIVE_RING, ringPartnerId: 'partner-9' });
    const payload = (vi.mocked(dispatchDeviceCommand).mock.calls[0]![0] as unknown as { payload: Record<string, unknown> }).payload;
    expect(Object.keys(payload).sort()).toEqual(['patchIds', 'patchJobId', 'patches']);
  });

  it('a job without patchIds keeps today\'s behaviour: every eligible patch, resolver called with three arguments', async () => {
    primeJob({ ringId: null, autoApprove: {} });
    argumentKeyedResolver();
    queuedDispatch();

    const result: any = await run();

    expect(vi.mocked(resolveApprovedPatchesForDevice).mock.calls[0]).toHaveLength(3);
    expect(resolveDevicePatchEvaluation).not.toHaveBeenCalled();
    expect(vi.mocked(resolveApprovedPatchesForDevice).mock.calls[0]![2]).toEqual(expect.objectContaining({ ringId: null, autoApprove: {} }));
    expect(dispatchedPatchIds()).toEqual([A, B]);
    const payload = (vi.mocked(dispatchDeviceCommand).mock.calls[0]![0] as unknown as { payload: Record<string, unknown> }).payload;
    expect(Object.keys(payload).sort()).toEqual(['patchIds', 'patchJobId', 'patches']);
    expect(result).toMatchObject({ kind: 'queued', patchCount: 2 });
  });
});

describe('a redelivered device job does not send install_patches twice', () => {
  let insertedRows: any[];
  let updateSets: any[];

  function primeJobAndDevice() {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: { ringId: null, autoApprove: {} },
        targets: { deviceIds: ['device-1'], deployment: { rebootPolicy: 'if_required' } },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any);
  }

  function runDeviceJob() {
    createPatchJobDeviceWorker();
    return shared.processorRefs['patch-job-devices']({
      data: { type: 'execute-patch-job-device', patchJobId: 'job-1', deviceId: 'device-1', orgId: 'org-1' },
    });
  }

  beforeEach(() => {
    vi.resetAllMocks();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    insertedRows = [];
    updateSets = [];
    vi.mocked(db.insert).mockImplementation(() => ({
      values: vi.fn((v: any) => {
        insertedRows.push(v);
        return Promise.resolve();
      }),
    }) as any);
    vi.mocked(db.update).mockImplementation(() => ({
      set: vi.fn((v: any) => {
        updateSets.push(v);
        return {
          where: vi.fn(() =>
            Object.assign(Promise.resolve([{ id: 'w0' }]), {
              returning: vi.fn(() => Promise.resolve([{ id: 'w0' }])),
            }),
          ),
        };
      }),
    }) as any);
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: false, reason: 'not needed', deferred: false, windowEndsAt: null,
    } as any);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends nothing and moves no counter when the device is already recorded for this job', async () => {
    primeJobAndDevice();
    vi.mocked(findEarlierPatchInstall).mockResolvedValueOnce({ kind: 'recorded', commandId: 'cmd-earlier' });

    const result: any = await runDeviceJob();

    expect(findEarlierPatchInstall).toHaveBeenCalledWith('job-1', 'device-1');
    expect(releaseStrandedPatchRestart).toHaveBeenCalledWith('job-1', 'device-1');
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(resolveApprovedPatchesForDevice).not.toHaveBeenCalled();
    expect(result).toMatchObject({ kind: 'skipped', skipped: true });
    expect(insertedRows).toHaveLength(0);
    expect(updateSets).toHaveLength(0);
  });

  it('follows the install already sent instead of sending a second one', async () => {
    vi.useFakeTimers();
    primeJobAndDevice();
    vi.mocked(findEarlierPatchInstall).mockResolvedValueOnce({
      kind: 'in_flight',
      commandId: 'cmd-earlier',
      approvedPatches: [{ patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: false }],
    });
    const pollChain = createSelectChain([{ id: 'cmd-earlier', status: 'completed', result: { exitCode: 0, stdout: '' } }]);
    vi.mocked(db.select)
      .mockImplementationOnce(() => pollChain as any) // the poll reads the earlier command
      .mockImplementationOnce(() => createWhereSelectChain([]) as any) // finalizer: no rows yet
      .mockImplementationOnce(() => createSelectChain([]) as any); // checkAndFinalizeJob

    const running = runDeviceJob();
    await vi.advanceTimersByTimeAsync(5_000);
    const result: any = await running;

    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(pollChain.where).toHaveBeenCalled();
    expect(insertedRows.map((r) => r.patchId)).toEqual(['patch-1']);
    expect(result).toMatchObject({ deviceId: 'device-1', patchCount: 1, applied: true });
  });

  it('sends the install once when no earlier install exists (the first delivery)', async () => {
    vi.useFakeTimers();
    primeJobAndDevice();
    vi.mocked(db.select)
      .mockImplementationOnce(() => createWhereSelectChain([
        { id: 'patch-1', source: 'windows_update', externalId: 'KB5000001', title: 'KB5000001' },
      ]) as any)
      .mockImplementationOnce(() => createSelectChain([{ status: 'completed', result: { exitCode: 0 } }]) as any)
      .mockImplementationOnce(() => createWhereSelectChain([]) as any)
      .mockImplementationOnce(() => createSelectChain([]) as any);
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce([
      { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: false },
    ] as any);
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true, command: { id: 'cmd-1' }, delivery: 'queued_live', deliverBy: null,
    } as any);

    const running = runDeviceJob();
    await vi.advanceTimersByTimeAsync(5_000);
    await running;

    expect(dispatchDeviceCommand).toHaveBeenCalledTimes(1);
  });
});

describe('install_patches reaches the agent only after the device transaction ends', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    shared.txDepth = 0;
    shared.failCommit = false;
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: false, reason: 'not needed', deferred: false, windowEndsAt: null,
    } as any);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(db.insert).mockImplementation(() => ({ values: vi.fn(() => Promise.resolve()) }) as any);
    vi.mocked(db.update).mockImplementation(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() =>
          Object.assign(Promise.resolve([{ id: 'w0' }]), {
            returning: vi.fn(() => Promise.resolve([{ id: 'w0' }])),
          }),
        ),
      })),
    }) as any);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function prime() {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1', orgId: 'org-1', status: 'running',
        patches: { ringId: null, autoApprove: {} },
        targets: { deviceIds: ['device-1'], deployment: { rebootPolicy: 'if_required' } },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      .mockImplementationOnce(() => createWhereSelectChain([
        { id: 'patch-1', source: 'windows_update', externalId: 'KB5000001', title: 'KB5000001' },
      ]) as any);
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce([
      { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: false },
    ] as any);
  }

  function runDeviceJob() {
    createPatchJobDeviceWorker();
    return shared.processorRefs['patch-job-devices']({
      data: { type: 'execute-patch-job-device', patchJobId: 'job-1', deviceId: 'device-1', orgId: 'org-1' },
    });
  }

  it('asks the seam to defer the push and pushes once no transaction is open', async () => {
    vi.useFakeTimers();
    prime();
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{ status: 'completed', result: { exitCode: 0 } }]) as any)
      .mockImplementationOnce(() => createWhereSelectChain([]) as any)
      .mockImplementationOnce(() => createSelectChain([]) as any);
    const depthAtDelivery: number[] = [];
    const deliver = vi.fn(async () => {
      depthAtDelivery.push(shared.txDepth);
      return { ok: true, command: { id: 'cmd-1' }, delivery: 'delivered', deliverBy: null };
    });
    const depthAtDispatch: number[] = [];
    vi.mocked(dispatchDeviceCommand).mockImplementationOnce(async () => {
      depthAtDispatch.push(shared.txDepth);
      return { ok: true, command: { id: 'cmd-1' }, delivery: 'queued_live', deliverBy: null, deliver } as any;
    });

    const running = runDeviceJob();
    await vi.advanceTimersByTimeAsync(5_000);
    await running;

    expect(dispatchDeviceCommand).toHaveBeenCalledWith(expect.objectContaining({ deferDelivery: true }));
    expect(depthAtDispatch[0]).toBeGreaterThan(0);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(depthAtDelivery).toEqual([0]);
  });

  it('sends nothing when the device transaction fails after the command row was written', async () => {
    prime();
    const socketSend = vi.fn();
    // The seam pushes at once unless asked to defer.
    vi.mocked(dispatchDeviceCommand).mockImplementationOnce(async (input: any) => {
      if (!input.deferDelivery) {
        socketSend();
        return { ok: true, command: { id: 'cmd-1' }, delivery: 'delivered', deliverBy: null } as any;
      }
      return { ok: true, command: { id: 'cmd-1' }, delivery: 'queued_live', deliverBy: null, deliver: socketSend } as any;
    });
    // The device transaction rolls back after the command row was written.
    shared.failCommit = true;

    await expect(runDeviceJob()).rejects.toThrow('transaction rolled back');
    expect(socketSend).not.toHaveBeenCalled();
  });

  it('closes the device as cancelled when the deferred push is refused at claim', async () => {
    prime();
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{ id: 'cmd-1', payload: {} }]) as any)
      .mockImplementationOnce(() => createWhereSelectChain([]) as any)
      .mockImplementationOnce(() => createSelectChain([]) as any);
    const insertedRows: any[] = [];
    vi.mocked(db.insert).mockImplementation(() => ({
      values: vi.fn((v: any) => { insertedRows.push(v); return Promise.resolve(); }),
    }) as any);
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true, command: { id: 'cmd-1' }, delivery: 'queued_live', deliverBy: null,
      deliver: async () => ({
        ok: true, command: { id: 'cmd-1', status: 'cancelled' }, delivery: 'cancelled',
        cancelReason: 'requester_inactive', deliverBy: null,
      }),
    } as any);

    const result: any = await runDeviceJob();

    expect(result).toMatchObject({ kind: 'cancelled', commandId: 'cmd-1', reason: 'requester_inactive' });
    expect(insertedRows.length).toBeGreaterThan(0);
    expect(insertedRows.every((r) => r.status === 'skipped' && r.errorMessage === 'requester_inactive')).toBe(true);
  });
});

// ============================================================================
// An install still running when the 30-minute poll closes is handed off, not
// failed with "Command timed out"
// ============================================================================

describe('install still running when the poll window closes', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    shared.processorRef = undefined;
    shared.processorRefs = {};
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(evaluateRebootPolicy).mockResolvedValue({
      shouldReboot: false,
      reason: 'Reboot policy is never',
      deferred: false,
      windowEndsAt: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const POLL_WINDOW_MS = 30 * 60 * 1000;

  async function runPastPollWindow(
    afterWindow: { status: string; result: unknown; payload?: unknown },
    // false = the fenced pending → queued UPDATE matched no row (the
    // completion check already zeroed devices_pending or failed the job).
    moveAccepted = true,
  ) {
    const inserted: any[] = [];
    const updates: any[] = [];

    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running',
        patches: { ringId: null, autoApprove: {} },
        targets: { deviceIds: ['device-1'], deployment: { rebootPolicy: 'never' } },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1' }]) as any)
      .mockImplementationOnce(() => createWhereSelectChain(
        TWO_PATCHES.map((p) => ({ id: p.patchId, source: 'windows_update', externalId: p.externalId, title: p.externalId })),
      ) as any);

    // Every poll read sees the agent still working. After the window,
    // device_commands reads return `afterWindow`; the finalizer's read of the
    // device's patch_job_results returns the queued rows the hand-off wrote.
    // pollForPatchCommandResult reads once every 5 s for 30 min; the read after
    // those is the hand-off's re-read.
    const POLL_READS = POLL_WINDOW_MS / 5_000;
    let commandReads = 0;
    vi.mocked(db.select).mockImplementation(((fields?: unknown) => {
      if (fields) {
        // The finalizer's read of the device's rows (awaited on .where()), and
        // checkAndFinalizeJob's job read (.limit()) — no job row, so it returns.
        const rows = inserted.map((row, i) => ({ id: `r${i}`, patchId: row.patchId, status: row.status, rebootRequired: row.rebootRequired }));
        const chain: any = {};
        chain.from = vi.fn(() => chain);
        chain.where = vi.fn(() => Object.assign(Promise.resolve(rows), { limit: vi.fn(() => Promise.resolve([])) }));
        return chain;
      }
      commandReads += 1;
      return createSelectChain([commandReads > POLL_READS ? afterWindow : { status: 'sent', result: null }]);
    }) as any);

    vi.mocked(db.insert).mockImplementation(() => ({
      values: vi.fn((v: any) => {
        inserted.push(v);
        return Promise.resolve();
      }),
    }) as any);
    vi.mocked(db.update).mockImplementation(() => ({
      set: vi.fn((v: any) => {
        updates.push(v);
        const returned = moveAccepted ? [{ id: 'w0' }] : [];
        return {
          where: vi.fn(() =>
            Object.assign(Promise.resolve(returned), {
              returning: vi.fn(() => Promise.resolve(returned)),
            }),
          ),
        };
      }),
    }) as any);

    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce(TWO_PATCHES as any);
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true,
      command: { id: 'cmd-1' },
      delivery: 'delivered',
      deliverBy: null,
    } as any);

    createPatchJobDeviceWorker();
    const running = shared.processorRefs['patch-job-devices']({
      data: { type: 'execute-patch-job-device', patchJobId: 'job-1', deviceId: 'device-1', orgId: 'org-1' },
    });
    await vi.advanceTimersByTimeAsync(POLL_WINDOW_MS);
    return { outcome: await running, inserted, updates };
  }

  it('parks the device as queued instead of failing it with a timeout', async () => {
    const { outcome, inserted, updates } = await runPastPollWindow({ status: 'sent', result: null });

    expect(inserted.map((row) => row.status)).toEqual(['queued', 'queued']);
    expect(inserted.some((row) => row.status === 'failed')).toBe(false);
    // Moved from pending to queued, so the completion check keeps the job open.
    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0]).sort()).toEqual(['devicesPending', 'devicesQueued']);
    expect(outcome).toMatchObject({ deviceId: 'device-1', commandId: 'cmd-1', stillRunning: true });
  });

  it('does not list a patch the claim left out as waiting', async () => {
    const { inserted } = await runPastPollWindow({
      status: 'sent', result: null, payload: { leftOutByDecision: { 'patch-1': 'declined' } },
    });

    expect(inserted.map((row) => [row.patchId, row.status, row.errorMessage ?? null])).toEqual([
      ['patch-2', 'queued', null], ['patch-1', 'skipped', 'declined'],
    ]);
  });

  it('a command cancelled because every patch was left out closes the device, with a reason for each', async () => {
    const { inserted, updates } = await runPastPollWindow({
      status: 'cancelled', result: { reason: 'all_patches_left_out_by_decision' },
      payload: { leftOutByDecision: { 'patch-1': 'declined', 'patch-2': 'deferred_by_decision' } },
    });

    // The rows go in as waiting, so that the finalizer finds something to close.
    expect(inserted.map((row) => row.status)).toEqual(['queued', 'queued']);
    expect(updates.filter((u) => 'errorMessage' in u).map((u) => [u.status, u.errorMessage])).toEqual([
      ['skipped', 'declined'], ['skipped', 'deferred_by_decision'],
    ]);
    expect(updates.some((u) => 'devicesCompleted' in u && 'devicesQueued' in u)).toBe(true);
    expect(updates.some((u) => 'devicesFailed' in u)).toBe(false);
  });

  // A late starter (more devices than the worker concurrency) reaches the
  // hand-off after the 35-minute completion check already counted it failed.
  // The real fence is SQL (see patchJobHandOffAfterCompletionCheck.integration
  // .test.ts); here: a refused move writes no rows and records no terminal.
  it('writes nothing more when the completion check already timed the device out', async () => {
    const { outcome, inserted, updates } = await runPastPollWindow(
      { status: 'completed', result: { stdout: '{}', exitCode: 0 } },
      false,
    );

    expect(inserted).toHaveLength(0);
    // Only the refused move was attempted: no finalizer counter write.
    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0]).sort()).toEqual(['devicesPending', 'devicesQueued']);
    expect(outcome).toMatchObject({ deviceId: 'device-1', commandId: 'cmd-1', handedOff: false, reason: 'job_timed_out_device' });
  });

  it('records a result that landed during the hand-off instead of losing it', async () => {
    const { outcome, inserted, updates } = await runPastPollWindow({
      status: 'completed',
      result: {
        stdout: JSON.stringify({
          success: true,
          installedCount: 2,
          failedCount: 0,
          rebootRequired: false,
          results: [
            { id: 'patch-1', externalId: 'KB5000001', status: 'installed' },
            { id: 'patch-2', externalId: 'KB5000002', status: 'installed' },
          ],
        }),
        exitCode: 0,
      },
    });

    expect(inserted.map((row) => row.status)).toEqual(['queued', 'queued']);
    // The finalizer closed the queued device as completed, out of devices_queued.
    expect(updates.some((u) => 'devicesCompleted' in u && 'devicesQueued' in u)).toBe(true);
    expect(updates.some((u) => 'devicesFailed' in u)).toBe(false);
    expect(outcome).toMatchObject({ deviceId: 'device-1', success: true, applied: true });
  });
});
