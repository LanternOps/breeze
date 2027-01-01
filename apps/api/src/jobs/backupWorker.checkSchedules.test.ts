import { randomUUID } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Mocks ────────────────────────────────────────────────────────────────────
// backupWorker uses `import * as dbModule from '../db'` then `const { db } = dbModule`,
// so the mock must expose every export the module touches at load time.
const { selectDistinctMock, selectMock, updateSetMock, systemContexts } = vi.hoisted(() => ({
  selectDistinctMock: vi.fn(),
  selectMock: vi.fn(),
  updateSetMock: vi.fn(),
  // #6597: models withSystemDbAccessContext as a transaction that COMMITS when
  // its callback resolves (a nested call joins the outer one, like the real
  // helper). `stack` is the open top-level contexts, `committed` the finished.
  systemContexts: { seq: 0, stack: [] as number[], committed: new Set<number>() },
}));

function makeChain(result: unknown) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy', 'groupBy', 'limit']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(onFulfilled, onRejected);
  return chain;
}

// A device parked in a holding org is covered in backupWorker.test.ts; here
// every device is an ordinary customer device.
vi.mock('../services/unassignedPool/deliveryEligibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/unassignedPool/deliveryEligibility')>()),
  isParkedDevice: vi.fn(async () => false),
}));

vi.mock('../db', () => ({
  db: {
    selectDistinct: (...args: unknown[]) => selectDistinctMock(...(args as [])),
    select: (...args: unknown[]) => selectMock(...(args as [])),
    update: () => ({
      set: (values: unknown) => {
        updateSetMock(values);
        return { where: () => Promise.resolve([]) };
      },
    }),
  },
  runOutsideDbContext: <T>(fn: () => T): T => fn(),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    if (systemContexts.stack.length > 0) return fn();
    const id = ++systemContexts.seq;
    systemContexts.stack.push(id);
    try {
      return await fn();
    } finally {
      systemContexts.stack.pop();
      systemContexts.committed.add(id);
    }
  }),
  SYSTEM_DB_ACCESS_CONTEXT: { scope: 'system', orgId: null, partnerId: null },
}));

const resolveAllBackupAssignedDevicesMock = vi.fn();
vi.mock('../services/featureConfigResolver', () => ({
  resolveAllBackupAssignedDevices: (...args: unknown[]) =>
    resolveAllBackupAssignedDevicesMock(...(args as [])),
}));

// Every organization is on UTC; backupDueFirst.integration.test.ts reads real zones.
const loadOrgTimezonesMock = vi.fn(async (orgIds: string[]) =>
  new Map(orgIds.map((id) => [id, { partnerId: null, zones: new Set(['UTC']) }])));
vi.mock('../services/orgTimezones', () => ({
  loadOrgTimezones: (orgIds: string[]) => loadOrgTimezonesMock(orgIds),
}));

const createScheduledBackupJobIfAbsentMock = vi.fn();
vi.mock('../services/backupJobCreation', () => ({
  createScheduledBackupJobIfAbsent: (...args: unknown[]) =>
    createScheduledBackupJobIfAbsentMock(...(args as [])),
  deviceHelperQueues: vi.fn().mockResolvedValue(true),
}));

const enqueueBackupDispatchMock = vi.fn();
vi.mock('./backupEnqueue', () => ({
  getBackupQueue: vi.fn(),
  closeBackupQueue: vi.fn(),
  enqueueBackupDispatch: (...args: unknown[]) => enqueueBackupDispatchMock(...(args as [])),
  enqueueBackupResults: vi.fn(),
  removeQueuedBackupDispatch: vi.fn(),
}));

const { __testOnly } = await import('./backupWorker');

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const CONFIG_ID = '33333333-3333-4333-8333-333333333333';
const LINK_ID = '44444444-4444-4444-8444-444444444444';
const PROFILE_ID = '55555555-5555-4555-8555-555555555555';

const SCHEDULE = { frequency: 'daily' as const, time: '01:00' };

function primeOrgLookup(schedule: unknown = SCHEDULE) {
  // 1. distinct orgs with active backup policies
  selectDistinctMock.mockReturnValueOnce(makeChain([{ orgId: ORG_ID }]));
  // 2. distinct partner-wide (org_id NULL) backup policies — none
  selectDistinctMock.mockReturnValueOnce(makeChain([]));
  // 3. the schedules the due check reads
  selectMock.mockReturnValueOnce(makeChain([{ orgId: ORG_ID, partnerId: null, schedule }]));
}

describe('processCheckSchedules — backup profile fan-out', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-13T01:00:30Z'));
    createScheduledBackupJobIfAbsentMock.mockResolvedValue({
      created: true,
      job: { id: 'job-1', configId: CONFIG_ID },
    });
    enqueueBackupDispatchMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps an ordinary scheduled job due in lookback even after the window closes', async () => {
    const schedule = { ...SCHEDULE, time: '00:59', windowStart: '23:00', windowEnd: '01:00' };
    primeOrgLookup(schedule);
    selectMock.mockReturnValueOnce(makeChain([])); // no waiting catch-ups
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([{
      deviceId: DEVICE_ID, featureLinkId: LINK_ID, configId: CONFIG_ID,
      settings: { schedule, backupProfileId: null, backupMode: 'file' },
      selectionSpecs: null, resolvedTimezone: 'UTC',
    }]);
    expect(await __testOnly.processCheckSchedules()).toEqual({ enqueued: 1 });
    expect(createScheduledBackupJobIfAbsentMock.mock.calls).toEqual([[{
      orgId: ORG_ID, configId: CONFIG_ID, featureLinkId: LINK_ID, deviceId: DEVICE_ID, helperQueues: true,
      occurrenceKey: '2026-07-13T00:59', createdAt: new Date('2026-07-13T01:00:30Z'), dedupeWindowMinutes: 5,
    }]]);
    expect(enqueueBackupDispatchMock.mock.calls).toEqual([[
      'job-1', CONFIG_ID, ORG_ID, DEVICE_ID, undefined, { catchUpUntil: '2026-07-13T21:00:30.000Z' },
    ]]);
  });

  it.each([
    ['time', { time: 200 }], ['time', { time: ['01:00'] }], ['time', { time: { at: '01:00' } }],
    ['timezone', { timezone: 7 }], ['windowStart', { windowStart: 600, windowEnd: '05:00' }],
    ['dayOfMonth', { frequency: 'monthly', dayOfMonth: 1e300 }],
  ])('skips and names a link whose schedule %s cannot be read: %j', async (_field, over) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const linkId = randomUUID();
    const entry = (deviceId: string, featureLinkId: string, schedule: unknown) => ({
      deviceId, featureLinkId, configId: CONFIG_ID, settings: { schedule, backupProfileId: null, backupMode: 'file' },
      selectionSpecs: null, resolvedTimezone: 'UTC',
    });
    const tick = () => {
      primeOrgLookup();
      selectMock.mockReturnValue(makeChain([]));
      resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([
        entry('device-a', LINK_ID, SCHEDULE),
        entry('device-b', linkId, { ...SCHEDULE, ...over }),
        entry('device-c', linkId, { ...SCHEDULE, ...over }),
        entry('device-d', LINK_ID, SCHEDULE),
      ]);
      return __testOnly.processCheckSchedules();
    };

    expect(await tick()).toEqual({ enqueued: 2 });
    expect(createScheduledBackupJobIfAbsentMock.mock.calls.map(([input]) => input.deviceId)).toEqual(['device-a', 'device-d']);
    await tick();
    expect(error.mock.calls).toEqual([[
      `[Schedules] backup_policy_link ${linkId}: the stored schedule cannot be evaluated (malformed_schedule); it does not run until it is corrected`,
    ]]);
    error.mockRestore();
  });

  it('creates NO job and logs an error when a link has a profile that expands to no selections', async () => {
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([
      {
        deviceId: DEVICE_ID,
        featureLinkId: LINK_ID,
        configId: CONFIG_ID,
        settings: {
          schedule: SCHEDULE,
          backupProfileId: PROFILE_ID,
          backupMode: 'file',
        },
        // Profile row unreachable / selections empty or malformed.
        selectionSpecs: null,
        resolvedTimezone: 'UTC',
      },
    ]);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await __testOnly.processCheckSchedules();

    expect(createScheduledBackupJobIfAbsentMock).not.toHaveBeenCalled();
    expect(enqueueBackupDispatchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ enqueued: 0 });

    const logged = errorSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).toContain(DEVICE_ID);
    expect(logged).toContain(ORG_ID);
    expect(logged).toContain(LINK_ID);
    expect(logged).toContain(PROFILE_ID);
    errorSpy.mockRestore();
  });

  it('still creates exactly one job for a legacy (no profile) link', async () => {
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([
      {
        deviceId: DEVICE_ID,
        featureLinkId: LINK_ID,
        configId: CONFIG_ID,
        settings: {
          schedule: SCHEDULE,
          backupProfileId: null,
          backupMode: 'file',
        },
        selectionSpecs: null,
        resolvedTimezone: 'UTC',
      },
    ]);

    const result = await __testOnly.processCheckSchedules();

    expect(createScheduledBackupJobIfAbsentMock).toHaveBeenCalledTimes(1);
    const arg = createScheduledBackupJobIfAbsentMock.mock.calls[0]![0];
    expect(arg).toMatchObject({
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      configId: CONFIG_ID,
      featureLinkId: LINK_ID,
    });
    // Legacy path passes no backupMode/modeTargets (dispatch falls back to settings).
    expect(arg).not.toHaveProperty('backupMode');
    expect(result).toEqual({ enqueued: 1 });
  });

  it('creates one job per enabled selection when the profile expands', async () => {
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([
      {
        deviceId: DEVICE_ID,
        featureLinkId: LINK_ID,
        configId: CONFIG_ID,
        settings: {
          schedule: SCHEDULE,
          backupProfileId: PROFILE_ID,
          backupMode: 'file',
        },
        selectionSpecs: [
          { backupMode: 'file', targets: { paths: ['C:\\data'], excludes: [] } },
          { backupMode: 'system_image', targets: { includeSystemState: true } },
        ],
        resolvedTimezone: 'UTC',
      },
    ]);

    const result = await __testOnly.processCheckSchedules();

    expect(createScheduledBackupJobIfAbsentMock).toHaveBeenCalledTimes(2);
    expect(createScheduledBackupJobIfAbsentMock.mock.calls.map((call) => call[0].backupMode)).toEqual([
      'file',
      'system_image',
    ]);
    expect(result).toEqual({ enqueued: 2 });
  });

  // #6597 — the dispatch worker reads the job row on its own connection. A row
  // created inside a still-open transaction is invisible to it: the worker then
  // resolved the job as a pathless file backup, "failed" a row it could not
  // see, and the committed row sat `pending` until the stale reaper failed it
  // with "Backup dispatch never completed". The whole sweep used to run in ONE
  // system transaction, so every scheduled job was enqueued before it existed.
  it('commits each scheduled job row before enqueueing its dispatch (#6597)', async () => {
    systemContexts.seq = 0;
    systemContexts.stack.length = 0;
    systemContexts.committed.clear();
    const createdIn = new Map<string, number | undefined>();
    const committedAtEnqueue = new Map<string, boolean>();
    let n = 0;
    createScheduledBackupJobIfAbsentMock.mockImplementation(async () => {
      const id = `job-${++n}`;
      createdIn.set(id, systemContexts.stack.at(-1));
      return { created: true, job: { id, configId: CONFIG_ID } };
    });
    enqueueBackupDispatchMock.mockImplementation(async (jobId: string) => {
      const ctx = createdIn.get(jobId);
      committedAtEnqueue.set(jobId, systemContexts.stack.length === 0 && ctx !== undefined && systemContexts.committed.has(ctx));
    });
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([
      {
        deviceId: DEVICE_ID,
        featureLinkId: LINK_ID,
        configId: CONFIG_ID,
        settings: { schedule: SCHEDULE, backupProfileId: PROFILE_ID, backupMode: 'file' },
        selectionSpecs: [
          { backupMode: 'file', targets: { paths: ['C:\\data'], excludes: [] } },
          { backupMode: 'system_image', targets: { includeSystemState: true } },
        ],
        resolvedTimezone: 'UTC',
      },
    ]);

    // Called with NO ambient context, exactly as the worker now calls it: the
    // sweep owns its contexts instead of running inside one blanket one.
    const result = await __testOnly.processCheckSchedules();

    expect(result).toEqual({ enqueued: 2 });
    expect(createdIn.size).toBe(2);
    for (const [jobId, ctx] of createdIn) {
      expect(ctx, `${jobId} was created outside any DB context`).toBeDefined();
      expect(committedAtEnqueue.get(jobId), `${jobId} was enqueued before its row committed`).toBe(true);
    }
  });

  it('fails a committed scheduled job whose dispatch cannot be enqueued (#6597)', async () => {
    enqueueBackupDispatchMock.mockRejectedValueOnce(new Error('Redis unavailable'));
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([
      {
        deviceId: DEVICE_ID,
        featureLinkId: LINK_ID,
        configId: CONFIG_ID,
        settings: { schedule: SCHEDULE, backupProfileId: null, backupMode: 'file' },
        selectionSpecs: null,
        resolvedTimezone: 'UTC',
      },
    ]);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await __testOnly.processCheckSchedules();

    expect(result).toEqual({ enqueued: 0 });
    // The row committed before the enqueue was attempted, so it must be
    // settled here — otherwise it waits an hour for the stale reaper.
    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorLog: expect.stringContaining('Redis unavailable') }),
    );
    errorSpy.mockRestore();
  });

  it('keeps sweeping later orgs when one org\'s job creation throws (#6597)', async () => {
    const ORG_2 = '66666666-6666-4666-8666-666666666666';
    selectDistinctMock.mockReturnValueOnce(makeChain([{ orgId: ORG_ID }, { orgId: ORG_2 }]));
    selectDistinctMock.mockReturnValueOnce(makeChain([]));
    selectMock.mockReturnValueOnce(makeChain([ORG_ID, ORG_2].map((orgId) => ({ orgId, partnerId: null, schedule: SCHEDULE }))));
    const legacyEntry = {
      deviceId: DEVICE_ID,
      featureLinkId: LINK_ID,
      configId: CONFIG_ID,
      settings: { schedule: SCHEDULE, backupProfileId: null, backupMode: 'file' },
      selectionSpecs: null,
      resolvedTimezone: 'UTC',
    };
    resolveAllBackupAssignedDevicesMock
      .mockRejectedValueOnce(new Error('current transaction is aborted'))
      .mockResolvedValueOnce([legacyEntry]);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await __testOnly.processCheckSchedules();

    // Each org has its own context, so the first org's failure neither blocks
    // nor rolls back the second.
    expect(result).toEqual({ enqueued: 1 });
    expect(createScheduledBackupJobIfAbsentMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_2 }));
    expect(errorSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain(ORG_ID);
    errorSpy.mockRestore();
  });

  it('enqueues the remaining jobs when one enqueue fails, counting only the successes (#6597)', async () => {
    let n = 0;
    createScheduledBackupJobIfAbsentMock.mockImplementation(async () => ({
      created: true,
      job: { id: `job-${++n}`, configId: CONFIG_ID },
    }));
    enqueueBackupDispatchMock
      .mockRejectedValueOnce(new Error('Redis unavailable'))
      .mockResolvedValueOnce(undefined);
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([
      {
        deviceId: DEVICE_ID,
        featureLinkId: LINK_ID,
        configId: CONFIG_ID,
        settings: { schedule: SCHEDULE, backupProfileId: PROFILE_ID, backupMode: 'file' },
        selectionSpecs: [
          { backupMode: 'file', targets: { paths: ['C:\\data'], excludes: [] } },
          { backupMode: 'system_image', targets: { includeSystemState: true } },
        ],
        resolvedTimezone: 'UTC',
      },
    ]);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await __testOnly.processCheckSchedules();

    expect(result).toEqual({ enqueued: 1 });
    expect(enqueueBackupDispatchMock).toHaveBeenCalledTimes(2);
    expect(enqueueBackupDispatchMock).toHaveBeenLastCalledWith(
      'job-2', CONFIG_ID, ORG_ID, DEVICE_ID, undefined,
      { catchUpUntil: new Date(Date.now() + 20 * 3_600_000).toISOString() },
    );
    // The one failed enqueue settles its own row. (The other update is the
    // scheduler expiring catch-ups the new jobs superseded, #11013.)
    expect(updateSetMock.mock.calls.filter(([values]) => String((values as { errorLog?: string }).errorLog).startsWith('Failed to enqueue'))).toHaveLength(1);
    errorSpy.mockRestore();
  });
});

describe('processCheckSchedules — due check', () => {
  const NOT_DUE = { ...SCHEDULE, time: '13:00' };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-13T01:00:30Z'));
    resolveAllBackupAssignedDevicesMock.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    resolveAllBackupAssignedDevicesMock.mockReset();
  });

  it('does not resolve the devices of an organization with nothing due', async () => {
    primeOrgLookup(NOT_DUE);
    expect(await __testOnly.processCheckSchedules()).toEqual({ enqueued: 0 });
    expect(loadOrgTimezonesMock).toHaveBeenCalledWith([ORG_ID]);
    expect(resolveAllBackupAssignedDevicesMock).not.toHaveBeenCalled();
  });

  it.each([
    ['time is a number', { ...NOT_DUE, time: 1300 }],
    ['window is a number', { ...NOT_DUE, windowStart: 600, windowEnd: '05:00' }],
    ['own zone is a number', { ...NOT_DUE, timezone: 7 }],
    ['own zone does not exist', { ...NOT_DUE, timezone: 'Not/AZone' }],
  ])('resolves them when the schedule %s', async (_what, schedule) => {
    primeOrgLookup(schedule);
    await __testOnly.processCheckSchedules();
    expect(resolveAllBackupAssignedDevicesMock.mock.calls).toEqual([[ORG_ID]]);
  });

  it('resolves them when the zones of the organization are unknown', async () => {
    primeOrgLookup(NOT_DUE);
    loadOrgTimezonesMock.mockResolvedValueOnce(new Map());
    await __testOnly.processCheckSchedules();
    expect(resolveAllBackupAssignedDevicesMock.mock.calls).toEqual([[ORG_ID]]);
  });

  it('resolves them, and says so, when the zones cannot be read', async () => {
    primeOrgLookup(NOT_DUE);
    loadOrgTimezonesMock.mockRejectedValueOnce(new Error('read failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await __testOnly.processCheckSchedules();
    expect(resolveAllBackupAssignedDevicesMock.mock.calls).toEqual([[ORG_ID]]);
    expect(String(error.mock.calls[0]?.[0])).toContain('checking all of them');
    error.mockRestore();
  });
});

// #5080 W02: the schedule scan enumerates through the EFFECTIVE view, so an org
// whose only backup configuration is inherited from a partner-wide baseline is
// still discovered. Asserted by object identity against the real schema exports
// (this suite does not stub '../db/schema'), so a lookalike cannot satisfy it.
describe('processCheckSchedules — reads effective feature links', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('joins config_policy_effective_feature_links, not the authored table', async () => {
    const joined: unknown[] = [];
    const recordingChain = (result: unknown) => {
      const chain: Record<string, any> = {};
      for (const method of ['from', 'leftJoin', 'where', 'orderBy', 'groupBy', 'limit']) {
        chain[method] = vi.fn(() => chain);
      }
      chain.innerJoin = vi.fn((table: unknown) => {
        joined.push(table);
        return chain;
      });
      chain.then = (onFulfilled: (value: unknown) => unknown) =>
        Promise.resolve(result).then(onFulfilled);
      return chain;
    };
    // Both distinct scans (org-owned, then partner-wide) run before anything else.
    selectDistinctMock.mockImplementation(() => recordingChain([]));
    selectMock.mockImplementation(() => recordingChain([]));

    await __testOnly.processCheckSchedules();

    const { configPolicyEffectiveFeatureLinks, configPolicyFeatureLinks } = await import('../db/schema');
    expect(joined).toContain(configPolicyEffectiveFeatureLinks);
    expect(joined).not.toContain(configPolicyFeatureLinks);
  });
});

describe('missed-schedule catch-up (#11013)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-13T01:00:30Z'));
    createScheduledBackupJobIfAbsentMock.mockResolvedValue({
      created: true,
      job: { id: 'job-1', configId: CONFIG_ID },
    });
    enqueueBackupDispatchMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const entry = (schedule: Record<string, unknown>) => ({
    deviceId: DEVICE_ID,
    featureLinkId: LINK_ID,
    configId: CONFIG_ID,
    settings: { schedule },
    selectionSpecs: null,
    resolvedTimezone: 'UTC',
  });

  it('gives a scheduled job a window of 20 h from the schedule', async () => {
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([entry(SCHEDULE)]);

    await __testOnly.processCheckSchedules();

    expect(enqueueBackupDispatchMock).toHaveBeenCalledWith(
      'job-1', CONFIG_ID, ORG_ID, DEVICE_ID, undefined,
      { catchUpUntil: '2026-07-13T21:00:30.000Z' },
    );
  });

  it('gives no window when the policy turned runMissedBackupsOnConnect off', async () => {
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([
      entry({ ...SCHEDULE, runMissedBackupsOnConnect: false }),
    ]);

    await __testOnly.processCheckSchedules();

    expect(enqueueBackupDispatchMock).toHaveBeenCalledWith('job-1', CONFIG_ID, ORG_ID, DEVICE_ID);
  });

  it('expires still-pending catch-ups of the same link when the next job is created', async () => {
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([entry(SCHEDULE)]);

    await __testOnly.processCheckSchedules();

    // The text is chosen in SQL (device seen since or not); the integration
    // suite pins it.
    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', completedAt: expect.any(Date), errorLog: expect.anything() }),
    );
  });

  it('expires nothing when the occurrence created no new job', async () => {
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([entry(SCHEDULE)]);
    createScheduledBackupJobIfAbsentMock.mockResolvedValue({ created: false, job: { id: 'job-1', configId: CONFIG_ID } });

    await __testOnly.processCheckSchedules();

    expect(updateSetMock).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
  });

  // #13538: a skipped occurrence is a decision too. A catch-up of an earlier
  // occurrence left waiting would queue behind the running job on reconnect.
  it('dispatches nothing for a skipped occurrence, but still expires older catch-ups', async () => {
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([entry(SCHEDULE)]);
    createScheduledBackupJobIfAbsentMock.mockResolvedValue({
      created: false,
      job: { id: 'skip-row', configId: CONFIG_ID, status: 'cancelled' },
      skippedFor: { id: 'job-running', status: 'running' },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await __testOnly.processCheckSchedules();

    expect(enqueueBackupDispatchMock).not.toHaveBeenCalled();
    expect(updateSetMock).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(warn.mock.calls.flat().join(' ')).toContain('skipped: job job-running of the same selection is still running');
    warn.mockRestore();
  });

  it('dispatches and expires nothing, and says so, when the occurrence was not decided this tick', async () => {
    primeOrgLookup();
    resolveAllBackupAssignedDevicesMock.mockResolvedValueOnce([entry(SCHEDULE)]);
    createScheduledBackupJobIfAbsentMock.mockResolvedValue(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await __testOnly.processCheckSchedules();

    expect(enqueueBackupDispatchMock).not.toHaveBeenCalled();
    expect(updateSetMock).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
    expect(warn.mock.calls.flat().join(' ')).toContain('not decided this tick');
    warn.mockRestore();
  });
});
