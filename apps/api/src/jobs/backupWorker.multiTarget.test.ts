import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { DispatchOutcome } from '../services/agentCommandRelay';

vi.mock('../services/auditService', () => ({ createAuditLogAsync: vi.fn() }));

/**
 * Multi-target dispatch coverage for `processDispatchBackup` (#4137).
 *
 * Every pre-existing dispatch test pins the job's mode lookup to
 * `backupMode: 'file'`, which resolves to exactly ONE target — so the
 * `i > 0` branch of `prepareBackupDispatchTargets` (the child `backup_jobs`
 * row insert), `preFailedTargets`, the partial-dispatch errorLog and the
 * `failedChildJobs` settle loop had NO coverage at all. This file uses
 * `backupMode: 'hyperv'` with N discovered VMs to get N targets.
 *
 * It also pins the #4137 retry semantics: the dispatch is not idempotent
 * (Phase 3 commits fresh child rows every run), so a BullMQ re-delivery must
 * be refused outright, and an exception mid-dispatch must settle exactly the
 * rows that provably never reached the agent.
 */

const mockDb = {
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  selectDistinct: vi.fn(),
  transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(mockDb)),
};

// A device parked in a holding org is covered in backupWorker.test.ts; here
// every device is an ordinary customer device.
vi.mock('../services/unassignedPool/deliveryEligibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/unassignedPool/deliveryEligibility')>()),
  isParkedDevice: vi.fn(async () => false),
}));

vi.mock('../db', () => ({
  db: mockDb,
  withSystemDbAccessContext: undefined,
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
  SYSTEM_DB_ACCESS_CONTEXT: { scope: 'system', orgId: null, partnerId: null },
}));

vi.mock('./backupRetention', () => ({
  cleanupExpiredSnapshots: vi.fn(),
  sweepUnreferencedBackupObjects: vi.fn(),
  // D18 W01: real (not mocked) identity logic -- stampDispatchPinAndIdentity
  // calls this for every dispatched target, hyperv/mssql included.
  normalizeStorageIdentity: (provider: string, providerConfig: Record<string, unknown>): string => {
    if (provider === 'local') {
      const rawPath = typeof providerConfig.path === 'string' ? providerConfig.path : '';
      return `local::${rawPath}`;
    }
    const endpoint = typeof providerConfig.endpoint === 'string' ? providerConfig.endpoint : '';
    const bucket = typeof providerConfig.bucket === 'string' ? providerConfig.bucket : '';
    return `${provider}::${endpoint}::${bucket}`;
  },
}));

const captureExceptionMock = vi.fn();
vi.mock('../services/sentry', () => ({ captureException: captureExceptionMock }));

vi.mock('../services/backupResultPersistence', () => ({
  applyBackupCommandResultToJob: vi.fn(),
  markBackupJobFailedIfInFlight: vi.fn(),
}));

const recordDispatchedExpectationMock = vi.fn(async () => undefined);
vi.mock('../services/agentWorkExpectation', () => ({
  recordDispatchedExpectation: recordDispatchedExpectationMock,
}));

const agentRelayMock = {
  isAgentConnectedAnywhere: vi.fn(async () => true),
  // Typed with the real arity so assertions can read the dispatched command.
  dispatchCommandToAgent: vi.fn(
    async (_agentId: string, _command: { id: string }): Promise<DispatchOutcome> => ({ status: 'sent', via: 'local' }),
  ),
};
// Brokered write delivery is covered by backupStorageWriteDelivery.test.ts and
// the write-session integration suites; here the helper never reports it
// unless a test says otherwise.
const writeDeliveryMock = vi.hoisted(() => ({
  broker: vi.fn(async (input: { provider: string; payload: Record<string, unknown> }) => (input.provider === 'local'
    ? { mode: 'local', reason: 'no_credential', payload: input.payload }
    : { mode: 'refused', reason: 'insecure_endpoint', message: 'Backups to S3 storage require the storage endpoint to use HTTPS.' })),
}));
vi.mock('../services/backupStorageWriteDelivery', () => ({
  brokerWorkerBackupPayload: writeDeliveryMock.broker,
  backupWriteRefusalMessage: (reason: string) => (reason === 'mint_failed'
    ? 'The backup was not started: a secure storage session could not be issued for it. Run the backup again.'
    : reason),
}));

const insertQueuedCommandMock = vi.fn(async (_tx: unknown, input: { id: string }) => ({ id: input.id }));
vi.mock('../services/commandQueueInsert', () => ({
  insertQueuedCommandInTransaction: insertQueuedCommandMock,
}));
/** The (deviceId, payload) of every backup_stop the worker persisted. */
function queuedStops() {
  return insertQueuedCommandMock.mock.calls
    .map(([, input]) => input as unknown as { deviceId: string; type: string; payload: Record<string, unknown> })
    .filter((input) => input.type === 'backup_stop')
    .map((input) => ({ deviceId: input.deviceId, payload: input.payload }));
}

vi.mock('../services/agentCommandRelay', () => ({
  isAgentConnectedAnywhere: agentRelayMock.isAgentConnectedAnywhere,
  dispatchCommandToAgent: agentRelayMock.dispatchCommandToAgent,
}));

// Must import AFTER the mocks so the module-level `const { db } = dbModule`
// destructure picks up the mock.
const { __testOnly } = await import('./backupWorker');
const {
  HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE,
  HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE,
} = await import('../services/backupWriteHelperGate');

const DATA = {
  type: 'dispatch-backup' as const,
  jobId: 'job-1',
  configId: 'config-1',
  orgId: 'org-1',
  deviceId: 'device-1',
};
const LOCAL_CONFIG_ROW = { id: 'config-1', orgId: 'org-1', provider: 'local', providerConfig: {}, encryption: false };
const S3_CONFIG_ROW = {
  id: 'config-1',
  orgId: 'org-1',
  provider: 's3',
  providerConfig: { bucket: 'bucket-a', region: 'us-east-1', endpoint: 'https://storage.example', accessKey: 'AK', secretKey: 'synthetic-secret-value' },
  encryption: false,
};
let CONFIG_ROW: Record<string, unknown> = LOCAL_CONFIG_ROW;
/** Write protocol the device's helper reported (0 = an older helper). */
let writeProtocol: number | null = 0;
/** Hyper-V checkpoint capability the device's helper reported (#13125 W05a). */
let checkpointCapability: number | null = 0;
/** The columns the agent lookup selected (pins that the capability is loaded). */
let agentLookupKeys: string[] = [];

/** Discovered Hyper-V VMs for this run — one dispatch target each. */
let vmRows: Array<{ vmName: string }> = [];
/** The resolved job's mode targets (#13128 puts the policy staging location here). */
let jobModeTargets: Record<string, unknown> = {};
/**
 * When set, `isBackupJobCancelled` starts reporting 'cancelled' on the Nth
 * status check taken AFTER the first child row is committed. Counted relative
 * to the insert rather than from the start of the run so the trigger stays
 * pinned to the loop structure under test and does not silently shift if a
 * cancellation check is added or reordered in Phase 1 / early Phase 3.
 */
let cancelAfterInsertOnCheck: number | null = null;
let statusCallsSinceFirstInsert: number | null = null;
let childCounter = 0;

const insertLog: Array<{ payload: Record<string, unknown>; id: string }> = [];
const updateLog: Array<{ payload: Record<string, unknown>; ids: string[] }> = [];

/**
 * Recursively pull the bound parameter values out of a Drizzle `where`
 * expression so an assertion can name WHICH row an UPDATE targeted. Also picks
 * up the status-guard literals ('pending'/'running'), which is harmless — the
 * assertions only ever ask whether a specific job id is present.
 */
function whereValues(node: unknown, out: string[] = []): string[] {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) whereValues(child, out);
    return out;
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec.value === 'string') out.push(rec.value);
  if (Array.isArray(rec.value)) {
    for (const v of rec.value) if (typeof v === 'string') out.push(v);
  }
  if (Array.isArray(rec.queryChunks)) whereValues(rec.queryChunks, out);
  return out;
}

/**
 * A `.from().where()` chain that is both awaitable (the Hyper-V VM query ends
 * at `.where()`) and `.limit()`-able (every other query ends at `.limit(1)`).
 */
function selectResult(rows: unknown[]) {
  const awaited = Promise.resolve(rows) as Promise<unknown[]> & { limit: () => Promise<unknown[]> };
  awaited.limit = async () => rows;
  return { from: () => ({ where: () => awaited }) };
}

let currentDeviceOrgId = 'org-1';
/** The config's approval generation as re-read immediately before a send. */
let currentConfigGeneration = 1;

function wireDb() {
  mockDb.select.mockImplementation(((cols?: Record<string, unknown>) => {
    const keys = cols ? Object.keys(cols) : [];
    if (keys.length === 1 && keys[0] === 'orgId') return selectResult([{ orgId: currentDeviceOrgId }]);
    if (keys.length === 0) return selectResult([CONFIG_ROW]); // config load
    if (keys.length === 1 && keys[0] === 'approvalGeneration') {
      return selectResult([{ approvalGeneration: currentConfigGeneration }]);
    }
    if (keys.length === 1 && keys[0] === 'status') {
      if (statusCallsSinceFirstInsert !== null) statusCallsSinceFirstInsert += 1;
      const cancelled =
        cancelAfterInsertOnCheck !== null &&
        statusCallsSinceFirstInsert !== null &&
        statusCallsSinceFirstInsert >= cancelAfterInsertOnCheck;
      return selectResult([{ status: cancelled ? 'cancelled' : 'pending' }]);
    }
    // device -> agent lookup + the helper protocols it reported (an older helper)
    if (keys[0] === 'agentId') {
      agentLookupKeys = keys;
      return selectResult([{
        agentId: 'agent-1',
        backupWriteProtocolVersion: writeProtocol,
        backupIntegrityProtocolVersion: 0,
        backupHypervCheckpointProtocolVersion: checkpointCapability,
      }]);
    }
    if (keys.includes('featureLinkId')) {
      return selectResult([{ featureLinkId: 'link-1', backupMode: 'hyperv', modeTargets: jobModeTargets }]);
    }
    if (keys.length === 1 && keys[0] === 'vmName') return selectResult(vmRows);
    throw new Error(`unexpected select shape: ${JSON.stringify(keys)}`);
  }) as never);

  mockDb.insert.mockImplementation((() => ({
    values: (payload: Record<string, unknown>) => ({
      returning: async () => {
        childCounter += 1;
        const id = `child-${childCounter}`;
        insertLog.push({ payload, id });
        if (statusCallsSinceFirstInsert === null) statusCallsSinceFirstInsert = 0;
        return [{ id }];
      },
    }),
  })) as never);

  mockDb.update.mockImplementation((() => ({
    set: (payload: Record<string, unknown>) => ({
      where: (clause: unknown) => {
        updateLog.push({ payload, ids: whereValues(clause) });
        // Awaitable as-is; `.returning()` is the claim of the dispatch.
        return Object.assign(Promise.resolve([]), { returning: async () => [{ id: 'job-1' }] });
      },
    }),
  })) as never);
}

/** Every UPDATE whose `where` named this job id. */
function updatesFor(jobId: string) {
  return updateLog.filter((u) => u.ids.includes(jobId));
}

describe('processDispatchBackup — multi-target dispatch (#4137)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertLog.length = 0;
    updateLog.length = 0;
    childCounter = 0;
    statusCallsSinceFirstInsert = null;
    cancelAfterInsertOnCheck = null;
    vmRows = [{ vmName: 'vm-a' }, { vmName: 'vm-b' }];
    currentDeviceOrgId = 'org-1';
    currentConfigGeneration = 1;
    CONFIG_ROW = LOCAL_CONFIG_ROW;
    writeProtocol = 0;
    checkpointCapability = 0;
    jobModeTargets = {};
    wireDb();
    agentRelayMock.isAgentConnectedAnywhere.mockResolvedValue(true);
    agentRelayMock.dispatchCommandToAgent.mockResolvedValue({ status: 'sent', via: 'local' });
  });

  it('fails every unsent target when the device moves before dispatch', async () => {
    currentDeviceOrgId = 'org-2';
    expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: false });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    for (const id of ['job-1', 'child-1']) {
      expect(updatesFor(id).some((u) => u.payload.status === 'failed' && u.payload.errorLog === 'device_org_changed')).toBe(true);
    }
  });

  it('fails the job and stops the sent work when the device moves while a target is being sent', async () => {
    agentRelayMock.dispatchCommandToAgent.mockImplementationOnce(async () => {
      currentDeviceOrgId = 'org-2';
      return { status: 'sent', via: 'local' };
    });
    expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: false });
    expect(agentRelayMock.dispatchCommandToAgent).toHaveBeenCalledTimes(1);
    // The target that did go out is stopped on the helper, by its job id.
    expect(queuedStops()).toEqual([{ deviceId: 'device-1', payload: { reason: 'cancelled', jobId: 'job-1' } }]);
    for (const id of ['job-1', 'child-1']) {
      expect(updatesFor(id).some((u) => u.payload.status === 'failed' && u.payload.errorLog === 'device_org_changed')).toBe(true);
    }
    expect(updatesFor('job-1').some((u) => u.payload.status === 'running')).toBe(false);
  });

  it('fails a single-target job whose device moves during the send', async () => {
    vmRows = [{ vmName: 'vm-a' }];
    agentRelayMock.dispatchCommandToAgent.mockImplementationOnce(async () => {
      currentDeviceOrgId = 'org-2';
      return { status: 'sent', via: 'local' };
    });
    expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: false });
    expect(queuedStops()).toEqual([{ deviceId: 'device-1', payload: { reason: 'cancelled', jobId: 'job-1' } }]);
    expect(updatesFor('job-1').some((u) => u.payload.status === 'failed' && u.payload.errorLog === 'device_org_changed')).toBe(true);
    expect(updatesFor('job-1').some((u) => u.payload.status === 'running')).toBe(false);
  });

  it('does not stop anything when the device stays put', async () => {
    expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: true });
    expect(queuedStops()).toEqual([]);
  });

  it('re-checks the config generation immediately before each send', async () => {
    CONFIG_ROW = { ...LOCAL_CONFIG_ROW, approvalGeneration: 1 };
    currentConfigGeneration = 2; // edited after the dispatch was prepared
    const result = await __testOnly.processDispatchBackup({ ...DATA, configGeneration: 1 } as never);
    expect(result).toEqual({ dispatched: false });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(updatesFor('job-1').some((u) => u.payload.status === 'failed' && u.payload.errorLog === 'backup_config_changed')).toBe(true);
  });

  it('sends when the config generation is unchanged', async () => {
    CONFIG_ROW = { ...LOCAL_CONFIG_ROW, approvalGeneration: 1 };
    currentConfigGeneration = 1;
    const result = await __testOnly.processDispatchBackup({ ...DATA, configGeneration: 1 } as never);
    expect(result).toEqual({ dispatched: true });
    expect(agentRelayMock.dispatchCommandToAgent).toHaveBeenCalledTimes(2);
  });

  it('creates ONE child backup_jobs row for the second target and dispatches both', async () => {
    const result = await __testOnly.processDispatchBackup(DATA as never);

    expect(result).toEqual({ dispatched: true });

    // Target 0 reuses the parent jobId; only target 1 gets its own row.
    expect(insertLog).toHaveLength(1);
    expect(insertLog[0]!.payload).toMatchObject({
      orgId: 'org-1',
      configId: 'config-1',
      deviceId: 'device-1',
      featureLinkId: 'link-1',
      status: 'running',
      type: 'scheduled',
    });

    const dispatchedIds = agentRelayMock.dispatchCommandToAgent.mock.calls.map((call) => call[1].id);
    expect(dispatchedIds).toEqual(['job-1', 'child-1']);

    // Each target gets its OWN dispatch expectation — the child row's result
    // is verified against the child id, not the parent's.
    expect(recordDispatchedExpectationMock).toHaveBeenCalledWith('backup', 'device-1', 'job-1');
    expect(recordDispatchedExpectationMock).toHaveBeenCalledWith('backup', 'device-1', 'child-1');

    expect(updatesFor('job-1').some((u) => u.payload.status === 'running')).toBe(true);
  });

  it('settles the child row to failed and records a partial dispatch when the second target does not send', async () => {
    agentRelayMock.dispatchCommandToAgent
      .mockResolvedValueOnce({ status: 'sent', via: 'local' })
      .mockResolvedValueOnce({ status: 'offline' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await __testOnly.processDispatchBackup(DATA as never);

    expect(result).toEqual({ dispatched: true });

    // The child row must NOT be left at 'running' — nothing else sweeps it.
    expect(updatesFor('child-1')).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          status: 'failed',
          seedResult: expect.anything(),
          errorLog: 'Failed to send hyperv_backup command to agent',
        }),
      }),
    );

    const parentUpdates = updatesFor('job-1');
    expect(parentUpdates.some(
      (u) => u.payload.errorLog === 'Partial dispatch: 1 target(s) failed to send (hyperv_backup)',
    )).toBe(true);
    // The parent's OWN target did send, so the parent still goes running.
    expect(parentUpdates.some((u) => u.payload.status === 'running')).toBe(true);
    warn.mockRestore();
  });

  it('fails the parent row (never flips it to running) when the parent\'s own target does not send but a child does', async () => {
    agentRelayMock.dispatchCommandToAgent
      .mockResolvedValueOnce({ status: 'offline' })
      .mockResolvedValueOnce({ status: 'sent', via: 'local' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await __testOnly.processDispatchBackup(DATA as never);

    // A child did go out, so the dispatch as a whole is not a total failure…
    expect(result).toEqual({ dispatched: true });

    // …but the parent row carries the FIRST target's command, which the agent
    // never received. Flipping it to 'running' on the aggregate send count
    // would strand it in-flight until the stale reaper's 24h running timeout.
    const parentUpdates = updatesFor('job-1');
    expect(parentUpdates.some((u) => u.payload.status === 'running')).toBe(false);
    expect(parentUpdates).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          status: 'failed',
          seedResult: expect.anything(),
          errorLog: 'Failed to send hyperv_backup command to agent',
        }),
      }),
    );
    warn.mockRestore();
  });

  it('cancels EVERY child row already created when a cancel lands mid-preparation', async () => {
    vmRows = [{ vmName: 'vm-a' }, { vmName: 'vm-b' }, { vmName: 'vm-c' }];
    // Cancel on the SECOND status check after child-1 is committed: the first
    // is the post-insert check inside iteration i=1 (which the pre-#4137 code
    // already handled correctly), the second is the top of iteration i=2 — the
    // path that used to return leaving child-1 stranded at 'running'.
    cancelAfterInsertOnCheck = 2;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await __testOnly.processDispatchBackup(DATA as never);

    expect(result).toEqual({ dispatched: false });
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(insertLog).toHaveLength(1);
    // Before #4137 this row was stranded at 'running' forever: the cancel route
    // only updates the parent id and there is no parent linkage to sweep by.
    expect(updatesFor('child-1')).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          status: 'cancelled',
          errorLog: 'Cancelled before dispatch',
        }),
      }),
    );
    warn.mockRestore();
  });

  it('refuses a BullMQ re-delivery outright instead of creating a second child set', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await __testOnly.processDispatchBackup(DATA as never, { redelivered: true });

    expect(result).toEqual({ dispatched: false });
    // Nothing is re-created and nothing is re-sent — the whole point of #4137.
    expect(insertLog).toHaveLength(0);
    expect(updateLog).toHaveLength(0);
    expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    expect(mockDb.select).not.toHaveBeenCalled();
    // Silent at-most-once would be indistinguishable from a lost backup. The
    // tag must be the allowlisted one — services/sentry.ts drops every tag
    // outside ALLOWED_TAG_NAMES and redacts the exception value, so a
    // non-allowlisted tag would make this capture arrive contentless
    // (sentry.test.ts asserts the other half of that gate).
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.any(Error),
      undefined,
      { backup_dispatch_issue: 'redelivery-refused' },
    );
    warn.mockRestore();
  });

  it('settles only the never-attempted rows when a send throws, and rethrows', async () => {
    agentRelayMock.dispatchCommandToAgent.mockRejectedValueOnce(new Error('relay exploded'));

    await expect(__testOnly.processDispatchBackup(DATA as never)).rejects.toThrow('relay exploded');

    // Target 1's child row was prepared and committed but never even attempted,
    // so it is provably undelivered and must not sit at 'running'.
    expect(updatesFor('child-1')).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          status: 'failed',
          errorLog: 'Breeze stopped before sending this backup to the agent (Error). Retry this backup.',
        }),
      }),
    );
    // The parent's send is the one that threw — delivery is AMBIGUOUS, so its
    // row stays in-flight for a genuine agent result to land on. D18 W01:
    // Phase 3 now unconditionally stamps storage_identity on every prepared
    // job (including the parent) before any send is attempted, so job-1 DOES
    // pick up that one update — the assertion narrows to "no STATUS-settling
    // update happened", which is the actual thing #4137 guarantees here.
    expect(updatesFor('job-1').some((u) => 'status' in u.payload)).toBe(false);
  });

  it('leaves an already-sent target and the throwing target alone while settling the untouched one', async () => {
    vmRows = [{ vmName: 'vm-a' }, { vmName: 'vm-b' }, { vmName: 'vm-c' }];
    agentRelayMock.dispatchCommandToAgent
      .mockResolvedValueOnce({ status: 'sent', via: 'local' })
      .mockRejectedValueOnce(new Error('relay exploded'));

    await expect(__testOnly.processDispatchBackup(DATA as never)).rejects.toThrow('relay exploded');

    // D18 W01: job-1 (the parent) picks up ONE non-status storage_identity
    // stamp from Phase 3 (unconditional for every prepared job) -- narrow to
    // "no STATUS-settling update", the actual #4137 guarantee.
    expect(updatesFor('job-1').some((u) => 'status' in u.payload)).toBe(false); // sent — result still coming
    expect(updatesFor('child-1').some((u) => 'status' in u.payload)).toBe(false); // threw — ambiguous
    expect(updatesFor('child-2')).toContainEqual(
      expect.objectContaining({ payload: expect.objectContaining({ status: 'failed' }) }),
    );
  });

  describe('Hyper-V staging location gate (#13128)', () => {
    it('fails a hyperv target with a staging location for a protocol-1 helper, and sends nothing', async () => {
      CONFIG_ROW = S3_CONFIG_ROW;
      writeProtocol = 1;
      jobModeTargets = { stagingDir: 'D:\\S' };
      expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: false });
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      expect(writeDeliveryMock.broker).not.toHaveBeenCalled();
      expect(updatesFor('child-1')).toContainEqual(
        expect.objectContaining({
          payload: expect.objectContaining({ status: 'failed', errorLog: HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE }),
        }),
      );
      expect(updatesFor('job-1').some(
        (u) => u.payload.status === 'failed' && u.payload.errorLog === HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE,
      )).toBe(true);
    });

    it('refuses a local destination too: staging is about the host disk', async () => {
      writeProtocol = 1;
      jobModeTargets = { stagingDir: 'D:\\S' };
      vmRows = [{ vmName: 'vm-a' }];
      expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: false });
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
    });

    it('sends the staging location to a protocol-2 helper', async () => {
      writeProtocol = 2;
      jobModeTargets = { stagingDir: 'D:\\S' };
      vmRows = [{ vmName: 'vm-a' }];
      expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: true });
      const sent = agentRelayMock.dispatchCommandToAgent.mock.calls[0]![1] as unknown as { payload: Record<string, unknown> };
      expect(sent.payload.stagingDir).toBe('D:\\S');
    });

    it('still sends to a protocol-1 helper when no staging location is set', async () => {
      writeProtocol = 1;
      vmRows = [{ vmName: 'vm-a' }];
      expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: true });
    });
  });

  describe('Hyper-V checkpoint method gate (#13125 W05a)', () => {
    const checkpointTarget = { vmName: 'vm-a', consistencyType: 'application', backupMethod: 'checkpoint' };

    // The target builder emits `backupMethod` only from W07a on, so the gate
    // is pinned at the per-target refusal the dispatch loop applies (the same
    // loop path as the staging refusal above: row failed, nothing sent).
    it('fails a checkpoint-method hyperv target for a helper without the capability', () => {
      const refuse = __testOnly.hypervTargetHelperRefusal;
      expect(refuse('hyperv_backup', checkpointTarget, { backupWriteProtocolVersion: 2, backupHypervCheckpointProtocolVersion: 0 }))
        .toEqual({ message: HYPERV_CHECKPOINT_HELPER_UPDATE_REQUIRED_MESSAGE, reason: 'helper_checkpoint_unsupported' });
      expect(refuse('hyperv_backup', checkpointTarget, { backupWriteProtocolVersion: 2, backupHypervCheckpointProtocolVersion: 1 }))
        .toBeNull();
      // Not reported yet: delivery decides from the carrying beat.
      expect(refuse('hyperv_backup', checkpointTarget, { backupWriteProtocolVersion: 2, backupHypervCheckpointProtocolVersion: null }))
        .toBeNull();
      // An export target is never refused for the capability.
      expect(refuse('hyperv_backup', { vmName: 'vm-a' }, { backupWriteProtocolVersion: 1, backupHypervCheckpointProtocolVersion: 0 }))
        .toBeNull();
      // The staging refusal keeps its own reason.
      expect(refuse('hyperv_backup', { ...checkpointTarget, stagingDir: 'D:\\S' }, { backupWriteProtocolVersion: 1, backupHypervCheckpointProtocolVersion: 0 }))
        .toEqual({ message: HYPERV_STAGING_HELPER_UPDATE_REQUIRED_MESSAGE, reason: 'helper_staging_unsupported' });
    });

    it('still sends an export target to a helper reporting capability 0, without a method', async () => {
      writeProtocol = 1;
      checkpointCapability = 0;
      vmRows = [{ vmName: 'vm-a' }, { vmName: 'vm-b' }];
      expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: true });
      expect(agentLookupKeys).toContain('backupHypervCheckpointProtocolVersion');
      expect(agentRelayMock.dispatchCommandToAgent).toHaveBeenCalledTimes(2);
      for (const call of agentRelayMock.dispatchCommandToAgent.mock.calls) {
        const sent = call[1] as unknown as { payload: Record<string, unknown> };
        expect(Object.hasOwn(sent.payload, 'backupMethod')).toBe(false);
      }
    });
  });

  describe('write dispatch telemetry', () => {
    const writeDispatch = vi.fn();
    beforeEach(async () => {
      writeDispatch.mockReset();
      const { setBackupMetricsRecorder } = await import('../services/backupMetrics');
      setBackupMetricsRecorder({ onWriteDispatch: writeDispatch });
    });
    afterEach(async () => {
      const { setBackupMetricsRecorder } = await import('../services/backupMetrics');
      setBackupMetricsRecorder(null);
    });

    it('counts each sent target to a local destination as a local write', async () => {
      expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: true });
      expect(writeDispatch.mock.calls).toEqual([
        ['hyperv_backup', 'local', 'no_credential', 1],
        ['hyperv_backup', 'local', 'no_credential', 1],
      ]);
    });

    it('never sends an S3 target the storage destination: an older helper is refused before anything is built', async () => {
      CONFIG_ROW = S3_CONFIG_ROW;
      vmRows = [{ vmName: 'vm-a' }];
      expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: false });
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      expect(writeDeliveryMock.broker).not.toHaveBeenCalled();
      expect(writeDispatch).not.toHaveBeenCalled();
    });

    it('counts a target for which no write session could be issued as refused, and sends nothing', async () => {
      CONFIG_ROW = S3_CONFIG_ROW;
      writeProtocol = 1;
      vmRows = [{ vmName: 'vm-a' }];
      expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: false });
      expect(agentRelayMock.dispatchCommandToAgent).not.toHaveBeenCalled();
      expect(writeDispatch.mock.calls).toEqual([['hyperv_backup', 'refused', 'insecure_endpoint', 1]]);
    });

    it('sends a brokered target with its write session and no storage destination, counted as brokered', async () => {
      CONFIG_ROW = S3_CONFIG_ROW;
      writeProtocol = 1;
      vmRows = [{ vmName: 'vm-a' }];
      writeDeliveryMock.broker.mockImplementationOnce(async (input) => {
        const { providerConfig: _p, ...rest } = input.payload;
        return { mode: 'brokered', reason: 'ok', payload: { ...rest, storageSession: { scope: 'snapshot_write' } } };
      });
      expect(await __testOnly.processDispatchBackup(DATA as never)).toEqual({ dispatched: true });
      const sent = agentRelayMock.dispatchCommandToAgent.mock.calls[0]![1] as unknown as { payload: Record<string, unknown> };
      expect(sent.payload.providerConfig).toBeUndefined();
      expect(sent.payload.storageSession).toEqual({ scope: 'snapshot_write' });
      expect(writeDispatch.mock.calls).toEqual([['hyperv_backup', 'brokered', 'ok', 1]]);
    });

    it('does not count a target that was not sent', async () => {
      agentRelayMock.dispatchCommandToAgent
        .mockResolvedValueOnce({ status: 'sent', via: 'local' })
        .mockResolvedValueOnce({ status: 'offline' });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await __testOnly.processDispatchBackup(DATA as never);
      warn.mockRestore();
      expect(writeDispatch).toHaveBeenCalledTimes(1);
    });
  });
});
