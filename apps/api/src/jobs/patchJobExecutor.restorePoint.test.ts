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
      return await fn();
    } finally {
      shared.txDepth -= 1;
    }
  };
  const withDbTransaction = (fn: () => unknown) => fn();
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
    category: 'patches.category',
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
    osType: 'devices.osType',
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
vi.mock('../services/patchInstallRedelivery', () => ({
  findEarlierPatchInstall: vi.fn(async () => ({ kind: 'none' })),
  lockPatchJobDevice: vi.fn(async () => undefined),
  lockPatchRun: vi.fn(async () => undefined),
}));
vi.mock('../services/dispatchDeviceCommand', () => ({
  dispatchDeviceCommand: vi.fn(),
}));

vi.mock('../services/commandOfflinePolicy', () => ({
  deliveryTtlMs: vi.fn(() => 7 * 24 * 60 * 60 * 1000),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('../services/commandCancelPropagation', () => ({
  cancelDeviceCommands: vi.fn(async () => []),
}));

// #14133: the install payload helper reads holds through the resolver; no hold unless a test says so.
const { loadHeldMock } = vi.hoisted(() => ({ loadHeldMock: vi.fn() }));
vi.mock('../services/patchHolds/resolver', async () => {
  const match = await vi.importActual<typeof import('../services/patchHolds/match')>('../services/patchHolds/match');
  return { ...match, loadHeldVersions: (...a: unknown[]) => loadHeldMock(...a) };
});

vi.mock('../services/restorePointRequest', () => ({
  buildRestorePointRequest: vi.fn(),
  linkRestorePointCommand: vi.fn(),
  discardRestorePointRequest: vi.fn(),
  restorePointPayloadField: (block: unknown) => (block ? { restorePoint: block } : {}),
}));

import { db } from '../db';
import { createPatchJobDeviceWorker } from './patchJobExecutor';
import { resolveApprovedPatchesForDevice } from '../services/patchEligibility';
import { dispatchDeviceCommand } from '../services/dispatchDeviceCommand';
import { cancelDeviceCommands } from '../services/commandCancelPropagation';
import {
  buildRestorePointRequest,
  discardRestorePointRequest,
  linkRestorePointCommand,
} from '../services/restorePointRequest';

function createSelectChain(rows: any[] = []) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(rows));
  return chain;
}

function createWhereSelectChain(rows: any[] = []) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  // The install's patch-record read joins this device's device_patches row (#14129).
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => Promise.resolve(rows));
  return chain;
}

const APPROVED = [
  { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: true, category: 'definitions' },
  { patchId: 'patch-2', externalId: 'KB5000002', requiresReboot: false, category: null },
];

const BLOCK = {
  v: 1 as const,
  requestId: '33333333-3333-4333-8333-333333333333',
  enabled: true,
  label: 'Breeze: install 2 updates',
  resolvedAt: '2026-10-12T00:00:00.000Z',
  policyRevision: 'rev-1',
  validUntil: '2026-10-13T00:00:00.000Z',
};

let patchSelectFields: any;

function primeDeviceExecution(osType: string | null = 'windows', withPatchSelect = true) {
  const chain = vi.mocked(db.select)
    .mockImplementationOnce(() => createSelectChain([{
      id: 'job-1',
      orgId: 'org-1',
      status: 'running', startedAt: new Date(),
      patches: { ringId: null, autoApprove: {} },
      targets: { deviceIds: ['device-1'], deployment: { rebootPolicy: 'if_required', offlineBehavior: 'queue' } },
    }]) as any)
    .mockImplementationOnce(() => createSelectChain([{ id: 'device-1', osType }]) as any);
  if (withPatchSelect) chain.mockImplementationOnce(((fields: any) => {
      patchSelectFields = fields;
      return createWhereSelectChain(
        APPROVED.map((p) => ({
          id: p.patchId,
          source: 'windows_update',
          externalId: p.externalId,
          title: p.externalId,
          ...(fields && 'category' in fields ? { category: 'Security Updates' } : {}),
        })),
      );
    }) as any);
  vi.mocked(db.select).mockImplementation(() => createSelectChain([]) as any);
  vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce(APPROVED as any);
}

async function runPrepared() {
  createPatchJobDeviceWorker();
  return shared.processorRefs['patch-job-devices']({
    data: { type: 'execute-patch-job-device', patchJobId: 'job-1', deviceId: 'device-1', orgId: 'org-1' },
  });
}

function queuedOk(id = 'cmd-1') {
  vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
    ok: true,
    command: { id },
    delivery: 'queued_offline',
    deliverBy: null,
  } as any);
}

function lastPayload(): any {
  return vi.mocked(dispatchDeviceCommand).mock.calls[0]![0].payload;
}

describe('install_patches restore-point stamping (#4756)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    loadHeldMock.mockResolvedValue(new Map());
    shared.processorRef = undefined;
    shared.processorRefs = {};
    patchSelectFields = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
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
    vi.restoreAllMocks();
  });

  it('resolves through the chokepoint with the device osType, patch trigger and patchJobId', async () => {
    primeDeviceExecution('Windows');
    vi.mocked(buildRestorePointRequest).mockResolvedValueOnce(BLOCK);
    queuedOk();
    await runPrepared();
    expect(buildRestorePointRequest).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: 'device-1',
      orgId: 'org-1',
      osType: 'Windows',
      trigger: 'patch',
      label: 'install 2 updates',
      patchJobId: 'job-1',
    }));
  });

  it('stamps the block on the install_patches payload and links the command id', async () => {
    primeDeviceExecution();
    vi.mocked(buildRestorePointRequest).mockResolvedValueOnce(BLOCK);
    queuedOk('cmd-77');
    await runPrepared();
    expect(lastPayload().restorePoint).toEqual(BLOCK);
    expect(linkRestorePointCommand).toHaveBeenCalledWith(BLOCK, 'cmd-77');
  });

  it('carries each patch category only when a block is stamped, as this device classified it', async () => {
    primeDeviceExecution();
    vi.mocked(buildRestorePointRequest).mockResolvedValueOnce(BLOCK);
    queuedOk();
    await runPrepared();
    // The category the eligibility check read for this device, never the
    // shared catalog row's.
    expect(patchSelectFields).not.toHaveProperty('category');
    expect(lastPayload().patches[0]).toHaveProperty('category', 'definitions');
    expect(lastPayload().patches[1]).toHaveProperty('category', null);
  });

  it('leaves the payload byte-identical (no key, no category) when no block is returned', async () => {
    primeDeviceExecution();
    vi.mocked(buildRestorePointRequest).mockResolvedValueOnce(null);
    queuedOk();
    await runPrepared();
    expect(Object.keys(lastPayload()).sort()).toEqual(['patchIds', 'patchJobId', 'patches']);
    expect(patchSelectFields).not.toHaveProperty('category');
    expect(Object.keys(lastPayload().patches[0]).sort()).toEqual(['externalId', 'id', 'source', 'title']);
  });

  it('stamps an enabled:false block (explicit off) rather than omitting it', async () => {
    primeDeviceExecution();
    const off = { ...BLOCK, enabled: false };
    vi.mocked(buildRestorePointRequest).mockResolvedValueOnce(off);
    queuedOk();
    await runPrepared();
    expect(lastPayload().restorePoint).toEqual(off);
  });

  it('fails the device visibly and dispatches nothing when resolution throws', async () => {
    primeDeviceExecution('windows', false);
    vi.mocked(buildRestorePointRequest).mockRejectedValueOnce(new Error('db down'));
    const result: any = await runPrepared();
    expect(result).toMatchObject({ kind: 'error' });
    expect(result.error).toMatch(/restore/i);
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
  });

  it('discards the requested row when the dispatch seam refuses', async () => {
    primeDeviceExecution();
    vi.mocked(buildRestorePointRequest).mockResolvedValueOnce(BLOCK);
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: false,
      code: 'device_decommissioned',
      error: 'Device is decommissioned',
    } as any);
    await runPrepared();
    expect(discardRestorePointRequest).toHaveBeenCalledWith(BLOCK);
    expect(linkRestorePointCommand).not.toHaveBeenCalled();
  });

  // #14042 review: the completion check already failed the device, so the
  // offline hand-off is refused. The command it just wrote is cancelled, and
  // the requested row goes with it: nothing reaches the agent.
  it('discards the requested row when the offline hand-off is refused', async () => {
    primeDeviceExecution();
    vi.mocked(buildRestorePointRequest).mockResolvedValueOnce(BLOCK);
    queuedOk('cmd-refused');
    // recordDeviceQueued's fenced counter move matches nothing.
    vi.mocked(db.update).mockImplementation(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() =>
          Object.assign(Promise.resolve([]), { returning: vi.fn(() => Promise.resolve([])) }),
        ),
      })),
    }) as any);
    const result: any = await runPrepared();
    expect(result).toMatchObject({ kind: 'error', error: 'job_timed_out_device' });
    expect(linkRestorePointCommand).toHaveBeenCalledWith(BLOCK, 'cmd-refused');
    expect(cancelDeviceCommands).toHaveBeenCalledTimes(1);
    expect(discardRestorePointRequest).toHaveBeenCalledWith(BLOCK);
  });

  it('discards the requested row when the patch-records read throws before dispatch', async () => {
    primeDeviceExecution('windows', false);
    vi.mocked(db.select).mockImplementationOnce((() => {
      const chain: any = {};
      chain.from = vi.fn(() => chain);
      chain.leftJoin = vi.fn(() => chain);
      chain.where = vi.fn(() => Promise.reject(new Error('read failed')));
      return chain;
    }) as any);
    vi.mocked(buildRestorePointRequest).mockResolvedValueOnce(BLOCK);
    await expect(runPrepared()).rejects.toThrow('read failed');
    expect(discardRestorePointRequest).toHaveBeenCalledWith(BLOCK);
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
  });

  it('records the error_resolving_restore_point skip reason when resolution throws', async () => {
    primeDeviceExecution('windows', false);
    const inserted: any[] = [];
    vi.mocked(db.insert).mockImplementation(() => ({ values: vi.fn((v: any) => { inserted.push(v); return Promise.resolve(); }) }) as any);
    vi.mocked(buildRestorePointRequest).mockRejectedValueOnce(new Error('db down'));
    await runPrepared();
    expect(JSON.stringify(inserted)).toContain('error_resolving_restore_point');
  });
});

// #14129 W2a Task 8: the executor builds its payload through the shared helper.
describe('install_patches payload through buildInstallPatchesPayload (#14129)', () => {
  const WINGET_APPROVED = [
    { patchId: 'patch-w', externalId: 'winget:Zoom.Zoom', requiresReboot: false, category: 'application' },
    { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: true, category: 'definitions' },
  ];

  let patchChain: any;

  function primeMixed(agentVersion: string | null) {
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running', startedAt: new Date(),
        patches: { ringId: null, autoApprove: {} },
        targets: { deviceIds: ['device-1'], deployment: { rebootPolicy: 'if_required', offlineBehavior: 'queue' } },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1', osType: 'windows', agentVersion }]) as any)
      .mockImplementationOnce(((fields: any) => {
        patchSelectFields = fields;
        return patchChain = createWhereSelectChain([
          { id: 'patch-w', source: 'third_party', externalId: 'winget:Zoom.Zoom', title: 'Zoom', expectedVersion: '6.4.1.1234' },
          { id: 'patch-1', source: 'microsoft', externalId: 'KB5000001', title: 'KB5000001', expectedVersion: null },
        ]);
      }) as any);
    vi.mocked(db.select).mockImplementation(() => createSelectChain([]) as any);
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce(WINGET_APPROVED as any);
  }

  beforeEach(() => {
    vi.resetAllMocks();
    loadHeldMock.mockResolvedValue(new Map());
    shared.processorRef = undefined;
    shared.processorRefs = {};
    patchSelectFields = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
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
    vi.restoreAllMocks();
  });

  it('is today\'s payload plus the winget keys, with no outcomeVerification at the shipped minimum', async () => {
    primeMixed('0.133.0');
    vi.mocked(buildRestorePointRequest).mockResolvedValueOnce(null);
    queuedOk();
    await runPrepared();
    // This device's own reported version, never the shared row's (COALESCE with patches.version).
    expect(patchSelectFields.expectedVersion).toBe('devicePatches.availableVersion');
    // The version is this device's: the device_patches join is pinned to the patch AND this device.
    expect(patchChain.leftJoin).toHaveBeenCalledTimes(1);
    const joinCondition = JSON.stringify(patchChain.leftJoin.mock.calls[0][1]);
    expect(joinCondition).toContain('devicePatches.patchId');
    expect(joinCondition).toContain('devicePatches.deviceId');
    expect(joinCondition).toContain('device-1');
    expect(lastPayload()).toEqual({
      patchJobId: 'job-1',
      patchIds: ['patch-w', 'patch-1'],
      patches: [
        {
          // The executor has never sent a packageId; the helper does not add one.
          id: 'patch-w', source: 'third_party', externalId: 'winget:Zoom.Zoom', title: 'Zoom',
          expectedVersion: '6.4.1.1234', restoreOnMissing: true,
        },
        { id: 'patch-1', source: 'microsoft', externalId: 'KB5000001', title: 'KB5000001' },
      ],
    });
  });

  it('keeps the restore point and the per-device category beside the winget keys', async () => {
    primeMixed('0.133.0');
    vi.mocked(buildRestorePointRequest).mockResolvedValueOnce(BLOCK);
    queuedOk();
    await runPrepared();
    expect(lastPayload().restorePoint).toEqual(BLOCK);
    expect(lastPayload().patches[0]).toEqual({
      id: 'patch-w', source: 'third_party', externalId: 'winget:Zoom.Zoom', title: 'Zoom',
      category: 'application', expectedVersion: '6.4.1.1234', restoreOnMissing: true,
    });
    expect(lastPayload().patches[1]).toEqual({
      id: 'patch-1', source: 'microsoft', externalId: 'KB5000001', title: 'KB5000001', category: 'definitions',
    });
    expect(lastPayload()).not.toHaveProperty('outcomeVerification');
  });

  it('adds outcomeVerification: 1 for an agent at or above the minimum', async () => {
    const { PATCH_OUTCOME_MIN_AGENT_VERSION } = await import('@breeze/shared');
    primeMixed(PATCH_OUTCOME_MIN_AGENT_VERSION);
    vi.mocked(buildRestorePointRequest).mockResolvedValueOnce(null);
    queuedOk();
    await runPrepared();
    expect(lastPayload().outcomeVerification).toBe(1);
  });
});

// #14133 W3a Task 5: the executor follows the ring's switches and skips a refused (held) patch.
describe('install_patches version holds in the executor (#14133)', () => {
  const NEW_AGENT = '999.0.0';
  const WINGET_APPROVED = [
    { patchId: 'patch-w', externalId: 'winget:Zoom.Zoom', requiresReboot: false, category: 'application' },
    { patchId: 'patch-1', externalId: 'KB5000001', requiresReboot: true, category: 'definitions' },
  ];

  function prime(opts: { patches?: Record<string, unknown>; approved?: typeof WINGET_APPROVED } = {}) {
    const approved = opts.approved ?? WINGET_APPROVED;
    vi.mocked(db.select)
      .mockImplementationOnce(() => createSelectChain([{
        id: 'job-1',
        orgId: 'org-1',
        status: 'running', startedAt: new Date(),
        patches: { ringId: null, autoApprove: {}, ...opts.patches },
        targets: { deviceIds: ['device-1'], deployment: { rebootPolicy: 'if_required', offlineBehavior: 'queue' } },
      }]) as any)
      .mockImplementationOnce(() => createSelectChain([{ id: 'device-1', osType: 'windows', agentVersion: NEW_AGENT }]) as any)
      .mockImplementationOnce((() => createWhereSelectChain([
        { id: 'patch-w', source: 'third_party', externalId: 'winget:Zoom.Zoom', title: 'Zoom', expectedVersion: '6.4.1.1234' },
        { id: 'patch-1', source: 'microsoft', externalId: 'KB5000001', title: 'KB5000001', expectedVersion: null },
      ].filter((r) => approved.some((a) => a.patchId === r.id)))) as any);
    vi.mocked(db.select).mockImplementation(() => createSelectChain([]) as any);
    vi.mocked(resolveApprovedPatchesForDevice).mockResolvedValueOnce(approved as any);
  }

  function zoomHeld(version = '6.4.1.1234') {
    loadHeldMock.mockResolvedValue(new Map([['winget:zoom.zoom', [{
      provider: 'winget', packageId: 'Zoom.Zoom', version, origin: 'partner_auto', reasonCode: 'removes_app', expiresAt: null,
    }]]]));
  }

  let inserted: any[];

  beforeEach(() => {
    vi.resetAllMocks();
    loadHeldMock.mockResolvedValue(new Map());
    shared.processorRef = undefined;
    shared.processorRefs = {};
    inserted = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(db.insert).mockImplementation(() => ({ values: vi.fn((v: any) => { inserted.push(v); return Promise.resolve(); }) }) as any);
    vi.mocked(db.update).mockImplementation(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() =>
          Object.assign(Promise.resolve([{ id: 'w0' }]), {
            returning: vi.fn(() => Promise.resolve([{ id: 'w0' }])),
          }),
        ),
      })),
    }) as any);
    vi.mocked(buildRestorePointRequest).mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes a skipped row for a held patch and still installs the other patches', async () => {
    prime();
    zoomHeld();
    queuedOk();
    await runPrepared();

    expect(lastPayload().patchIds).toEqual(['patch-1']);
    expect(lastPayload().patches.map((p: any) => p.id)).toEqual(['patch-1']);
    expect(inserted).toContainEqual(expect.objectContaining({
      jobId: 'job-1', deviceId: 'device-1', patchId: 'patch-w', status: 'skipped', errorMessage: 'held_version',
    }));
    // The queued row is only for the patch that went out.
    const queuedRows = inserted.filter((r) => r.status === 'queued');
    expect(queuedRows.map((r) => r.patchId)).toEqual(['patch-1']);
  });

  it('skips the device when every patch is refused, dispatching nothing', async () => {
    prime({ approved: [WINGET_APPROVED[0]!] });
    zoomHeld();
    const result: any = await runPrepared();

    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(result).toMatchObject({ kind: 'skipped' });
    expect(inserted).toContainEqual(expect.objectContaining({ patchId: 'patch-w', status: 'skipped', errorMessage: 'held_version' }));
    expect(inserted).toContainEqual(expect.objectContaining({ patchId: null, status: 'skipped', errorMessage: 'all_patches_held' }));
  });

  it('follows the ring switches frozen with the job: restore flag and automatic holds', async () => {
    prime({ patches: { ringRestorePreviousOnMissing: false, ringHoldFailingVersions: false } });
    queuedOk();
    await runPrepared();

    expect(loadHeldMock).toHaveBeenCalledWith('org-1', [{ provider: 'winget', packageId: 'Zoom.Zoom' }], { includeAutomatic: false });
    expect(lastPayload().patches[0]).toMatchObject({ id: 'patch-w', restoreOnMissing: false });
    expect(lastPayload().followAutomaticHolds).toBe(false);
  });

  it('a job frozen before the switches existed restores and follows automatic holds', async () => {
    prime();
    queuedOk();
    await runPrepared();
    expect(loadHeldMock).toHaveBeenCalledWith('org-1', expect.any(Array), { includeAutomatic: true });
    expect(lastPayload().patches[0]).toMatchObject({ id: 'patch-w', restoreOnMissing: true });
  });
});

