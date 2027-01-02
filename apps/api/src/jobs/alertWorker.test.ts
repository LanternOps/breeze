import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';

const {
  addBulkMock,
  addMock,
  getJobMock,
  warnSpy,
  devicesSchema,
  organizationsSchema,
  fleetState,
  ctx,
  workerState
} = vi.hoisted(() => {
  // Models the #1105 surface under test: `depth > 0` means a
  // withDbAccessContext transaction is open and a pooled Postgres connection is
  // pinned. Every mocked DB read and every enqueue records the depth it saw, so
  // the tests can assert WHERE the context boundary actually falls.
  const ctx = {
    depth: 0,
    orgReadDepths: [] as number[],
    wheres: [] as unknown[],
    deviceReadDepths: [] as number[],
    addBulkDepths: [] as number[],
    networkCheckReadDepths: [] as number[],
    // Every operation the #1105 guard was consulted for. Asserting this is
    // non-empty is what pins the queue to createInstrumentedQueue — checking
    // only `tripwireViolations` would pass just as happily against a bare
    // `new Queue`, which never calls the guard at all.
    tripwireCalls: [] as string[],
    tripwireViolations: [] as string[],
    // #13616 — every context the sweep opened, by label, in order.
    contextLabels: [] as Array<string | undefined>,
  };
  return {
    addBulkMock: vi.fn(async () => {
      ctx.addBulkDepths.push(ctx.depth);
      return undefined;
    }),
    addMock: vi.fn(async () => ({ id: 'queued-job-1' })),
    getJobMock: vi.fn(async () => null),
    warnSpy: vi.fn(),
    devicesSchema: {
      id: 'devices.id',
      orgId: 'devices.orgId',
      status: 'devices.status',
      lastSeenAt: 'devices.lastSeenAt',
      isEphemeral: 'devices.isEphemeral'
    } as const,
    organizationsSchema: { id: 'organizations.id', status: 'organizations.status', type: 'organizations.type' } as const,
    fleetState: { fleet: [] as { id: string; orgId: string }[], chunkCalls: 0 },
    ctx,
    workerState: {
      processor: null as null | ((job: { data: unknown }) => Promise<unknown>),
      opts: null as null | { concurrency?: number },
    }
  };
});

vi.mock('drizzle-orm', () => ({
  eq: (col: unknown, val: unknown) => ({ op: 'eq', col, val }),
  ne: (col: unknown, val: unknown) => ({ op: 'ne', col, val }),
  and: (...args: unknown[]) => ({ op: 'and', args }),
  gte: (col: unknown, val: unknown) => ({ op: 'gte', col, val }),
  gt: (col: unknown, val: unknown) => ({ op: 'gt', col, val }),
  desc: (col: unknown) => ({ op: 'desc', col }),
  asc: (col: unknown) => ({ op: 'asc', col }),
  inArray: (col: unknown, vals: unknown[]) => ({ op: 'inArray', col, vals }),
  isNotNull: (col: unknown) => ({ op: 'isNotNull', col })
}));

vi.mock('../services/unassignedPool/selectorPredicate', () => ({
  notHoldingOrgCondition: () => ({ op: 'notHoldingOrg' }),
  notParkedDeviceCondition: () => ({ op: 'notParkedDevice' }),
}));

vi.mock('../db/schema', () => ({
  devices: devicesSchema,
  deviceMetrics: {},
  organizations: organizationsSchema,
  alerts: {}
}));

const buildFleet = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `device-${String(i).padStart(6, '0')}`,
    orgId: 'org-1'
  }));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: (table: unknown) => {
        if (table === organizationsSchema) {
          return {
            where: (cond: unknown) => {
              ctx.wheres.push(cond);
              ctx.orgReadDepths.push(ctx.depth);
              return Promise.resolve([{ id: 'org-1' }]);
            }
          };
        }
        return {
          where: (cond: unknown) => ({
            ...(ctx.wheres.push(cond), {}),
            orderBy: () => ({
              limit: (limit: number) => {
                ctx.deviceReadDepths.push(ctx.depth);
                const startIdx = fleetState.chunkCalls * limit;
                const slice = fleetState.fleet.slice(startIdx, startIdx + limit);
                fleetState.chunkCalls++;
                return Promise.resolve(slice);
              }
            })
          })
        };
      }
    }))
  },
  // Real nesting semantics are irrelevant here; what matters is that a context
  // is OPEN for the duration of `fn` and closed after it settles.
  withSystemDbAccessContext: async <T>(fn: () => Promise<T>, label?: string): Promise<T> => {
    ctx.contextLabels.push(label);
    ctx.depth++;
    try {
      return await fn();
    } finally {
      ctx.depth--;
    }
  },
  // Mirrors the production guard wired into createInstrumentedQueue: record the
  // enqueue call sites that ran while a transaction was still held.
  assertOutsideHeldDbContext: (operation: string) => {
    ctx.tripwireCalls.push(operation);
    if (ctx.depth > 0) ctx.tripwireViolations.push(operation);
  }
}));

vi.mock('bullmq', () => ({
  Queue: class {
    addBulk = addBulkMock;
    add = addMock;
    getJob = getJobMock;
    getJobCounts = getJobCountsMock;
  },
  Worker: class {
    constructor(_name: string, processor: (job: { data: unknown }) => Promise<unknown>, opts: { concurrency?: number }) {
      workerState.processor = processor;
      workerState.opts = opts;
    }
    on = vi.fn();
    close = vi.fn();
  }
}));

vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({}))
}));

const offlineBackups = vi.hoisted(() => ({
  evaluate: vi.fn(async () => ['alert-1']),
  depths: [] as number[],
  select: vi.fn(async (_threshold: Date, _page: { after: string | null; limit: number }) => [] as Array<{ id: string; orgId: string }>),
}));
vi.mock('../services/alertService', () => ({
  evaluateDeviceAlerts: vi.fn(),
  evaluateOfflineBackupAlertsForDevice: offlineBackups.evaluate,
  checkAllAutoResolve: vi.fn(),
}));

const clearCoverage = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../services/backupCoverage', () => ({ clearEndedBackupCoverage: clearCoverage }));

vi.mock('../services/bullmqUtils', () => ({
  isReusableState: vi.fn(() => false),
  bullmqJobId: (...parts: Array<string | number>) => parts.map((part) => String(part).replace(/:/g, '-')).join('-'),
}));

const { getJobCountsMock } = vi.hoisted(() => ({
  getJobCountsMock: vi.fn(async () => ({ waiting: 0, delayed: 0, active: 1 } as Record<string, number>)),
}));

const { networkCheckOrgIdsMock, evaluateNetworkCheckAlertsForOrgMock } = vi.hoisted(() => ({
  networkCheckOrgIdsMock: vi.fn(async () => [] as string[]),
  evaluateNetworkCheckAlertsForOrgMock: vi.fn(),
}));

vi.mock('../services/monitors/networkCheckAlertSweep', () => ({
  selectNetworkCheckOrgIds: (...args: unknown[]) => {
    ctx.networkCheckReadDepths.push(ctx.depth);
    return networkCheckOrgIdsMock(...(args as []));
  },
  evaluateNetworkCheckAlertsForOrg: evaluateNetworkCheckAlertsForOrgMock,
}));

const { evaluateDiskRunwayAlertsForOrgMock } = vi.hoisted(() => ({
  evaluateDiskRunwayAlertsForOrgMock: vi.fn(),
}));

vi.mock('../services/monitors/diskRunway/orgSweep', () => ({
  evaluateDiskRunwayAlertsForOrg: evaluateDiskRunwayAlertsForOrgMock,
}));

// #13616 — the sweep's per-chunk read. By default every device has work, so
// the fan-out tests above see the whole fleet; tests narrow it per case.
const sweepScope = vi.hoisted(() => ({
  depths: [] as number[],
  calls: [] as string[][],
  select: vi.fn(async (ids: readonly string[]) => new Set(ids)),
}));
vi.mock('../services/alertSweepScope', async (importOriginal) => ({
  sweptOnlineDeviceCondition: (await importOriginal<typeof import('../services/alertSweepScope')>()).sweptOnlineDeviceCondition,
  selectOfflineDevicesWithBackupMonitor: async (threshold: Date, page: { after: string | null; limit: number }) => {
    offlineBackups.depths.push(ctx.depth);
    return offlineBackups.select(threshold, page);
  },
  selectDevicesWithAlertWork: async (ids: readonly string[]) => {
    sweepScope.depths.push(ctx.depth);
    sweepScope.calls.push([...ids]);
    return sweepScope.select(ids);
  },
}));

const sentry = vi.hoisted(() => ({ captureException: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: sentry.captureException }));

const { recoverAlertNoticesMock } = vi.hoisted(() => ({ recoverAlertNoticesMock: vi.fn(async () => undefined) }));
vi.mock('../services/alertNotices/recovery', () => ({ recoverAlertNotices: recoverAlertNoticesMock }));

// W03 Task 10 — records the #1105 depth it was called at, so a drain
// accidentally moved inside the evaluate-device/evaluate-all transaction is
// caught the same way every other read/enqueue in this file is.
const subjectOutbox = vi.hoisted(() => ({ depths: [] as number[] }));
vi.mock('../services/subjectAlertOutbox', () => ({
  drainSubjectAlertOutbox: vi.fn(async () => { subjectOutbox.depths.push(ctx.depth); return { backlog: false }; }),
}));

import {
  createAlertWorker,
  evaluateDeviceStaggerDelayMs,
  processEvaluateAll,
  processEvaluateOfflineBackups,
  resolveAlertStaggerWindowMs,
  resolveAlertWorkerConcurrency,
  triggerFullEvaluation,
} from './alertWorker';

const resetCtx = () => {
  ctx.depth = 0;
  ctx.orgReadDepths.length = 0;
  ctx.wheres.length = 0;
  ctx.deviceReadDepths.length = 0;
  ctx.addBulkDepths.length = 0;
  ctx.networkCheckReadDepths.length = 0;
  ctx.tripwireCalls.length = 0;
  ctx.tripwireViolations.length = 0;
  ctx.contextLabels.length = 0;
  sweepScope.depths.length = 0;
  sweepScope.calls.length = 0;
  sweepScope.select.mockReset();
  sweepScope.select.mockImplementation(async (ids: readonly string[]) => new Set(ids));
  sentry.captureException.mockClear();
};

describe('alertWorker.processEvaluateAll cursor fan-out', () => {
  beforeEach(() => {
    fleetState.fleet = [];
    fleetState.chunkCalls = 0;
    resetCtx();
    addBulkMock.mockClear();
    warnSpy.mockClear();
    vi.spyOn(console, 'warn').mockImplementation(warnSpy);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    delete process.env.ALERT_WORKER_MAX_DEVICES_PER_RUN;
    delete process.env.ALERT_WORKER_CHUNK_SIZE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('queues all devices in a single chunk when fleet < chunkSize', async () => {
    fleetState.fleet = buildFleet(50);

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result.queued).toBe(50);
    expect(addBulkMock).toHaveBeenCalledTimes(1);
    const firstCall = addBulkMock.mock.calls[0] as unknown as [{ data: { deviceId: string } }[]];
    const jobs = firstCall[0];
    expect(jobs).toHaveLength(50);
    expect(jobs[0]!.data.deviceId).toBe('device-000000');
  });

  it('leaves the holding org and parked devices out of the evaluation sweep', async () => {
    fleetState.fleet = buildFleet(3);
    await processEvaluateAll({ type: 'evaluate-all' });
    const text = JSON.stringify(ctx.wheres);
    expect(text).toContain('notHoldingOrg');
    expect(text).toContain('notParkedDevice');
  });

  it('paginates through multiple chunks when fleet > chunkSize', async () => {
    process.env.ALERT_WORKER_CHUNK_SIZE = '500';
    fleetState.fleet = buildFleet(1500);

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result.queued).toBe(1500);
    // 1500 fleet / 500 chunkSize = 3 chunks
    expect(addBulkMock).toHaveBeenCalledTimes(3);
  });

  it('respects ALERT_WORKER_MAX_DEVICES_PER_RUN cap and warns', async () => {
    process.env.ALERT_WORKER_CHUNK_SIZE = '500';
    process.env.ALERT_WORKER_MAX_DEVICES_PER_RUN = '5000';
    fleetState.fleet = buildFleet(6000);

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result.queued).toBe(5000);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Hit ALERT_WORKER_MAX_DEVICES_PER_RUN=5000'));
  });

  it('treats cap=0 as unlimited', async () => {
    process.env.ALERT_WORKER_CHUNK_SIZE = '500';
    process.env.ALERT_WORKER_MAX_DEVICES_PER_RUN = '0';
    fleetState.fleet = buildFleet(6000);

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result.queued).toBe(6000);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('takes the per-run cap from configuration only, never from the job payload', async () => {
    process.env.ALERT_WORKER_MAX_DEVICES_PER_RUN = '5000';
    process.env.ALERT_WORKER_CHUNK_SIZE = '500';
    fleetState.fleet = buildFleet(6000);

    // A payload batchSize of 0 used to mean "unlimited" and widen the sweep.
    const widened = await processEvaluateAll({ type: 'evaluate-all', batchSize: 0 } as never);
    expect(widened.queued).toBe(5000);
  });

  it('ignores a smaller payload batchSize too', async () => {
    process.env.ALERT_WORKER_MAX_DEVICES_PER_RUN = '5000';
    process.env.ALERT_WORKER_CHUNK_SIZE = '500';
    fleetState.fleet = buildFleet(1000);

    const narrowed = await processEvaluateAll({ type: 'evaluate-all', batchSize: 200 } as never);
    expect(narrowed.queued).toBe(1000);
  });

  it('returns 0 queued when no devices match', async () => {
    fleetState.fleet = [];

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result.queued).toBe(0);
    expect(addBulkMock).not.toHaveBeenCalled();
  });
});

// Regression for #3216 (Sentry BREEZE-9, #1105 class): the evaluate-all sweep
// used to run its entire per-device iteration and Redis fan-out inside the DB
// context opened by the worker wrapper, pinning a pooled Postgres connection
// idle-in-transaction for ~5s on every 60s cycle. The context must now be scoped
// to the reads only, with every enqueue landing after it closes.
describe('alertWorker evaluate-all #1105 DB-context scoping', () => {
  beforeEach(() => {
    fleetState.fleet = [];
    fleetState.chunkCalls = 0;
    resetCtx();
    workerState.processor = null;
    addBulkMock.mockClear();
    vi.spyOn(console, 'warn').mockImplementation(warnSpy);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    delete process.env.ALERT_WORKER_MAX_DEVICES_PER_RUN;
    delete process.env.ALERT_WORKER_CHUNK_SIZE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not hold a DB context across the enqueue loop', async () => {
    process.env.ALERT_WORKER_CHUNK_SIZE = '500';
    fleetState.fleet = buildFleet(1500);

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result.queued).toBe(1500);

    // The whole point: every addBulk in the multi-page loop ran with NO context
    // open. A single non-zero entry here is the bug returning.
    expect(ctx.addBulkDepths).toHaveLength(3);
    expect(ctx.addBulkDepths).toEqual([0, 0, 0]);

    // ...and the instrumented queue's #1105 tripwire agrees. Both halves are
    // load-bearing: the first pins getAlertQueue() to createInstrumentedQueue
    // (a bare `new Queue` never consults the guard, so the second assertion
    // alone would pass vacuously); the second pins the context boundary.
    expect(ctx.tripwireCalls).toEqual([
      'bullmq.addBulk(alert-evaluation)',
      'bullmq.addBulk(alert-evaluation)',
      'bullmq.addBulk(alert-evaluation)'
    ]);
    expect(ctx.tripwireViolations).toEqual([]);

    // The context must be scoped, not removed: reads still run inside one, or
    // the fan-out would be reading past RLS on a bare pool.
    expect(ctx.orgReadDepths.every((d) => d > 0)).toBe(true);
    // 4 reads, not 3: 1500 devices at chunkSize 500 fills every page exactly, so
    // the `chunk.length < limit` early-out never fires and the loop terminates on
    // a final empty page. That page opens its own context too.
    expect(ctx.deviceReadDepths).toHaveLength(4);
    expect(ctx.deviceReadDepths.every((d) => d > 0)).toBe(true);

    // Nothing leaked: the sweep leaves no context open behind it.
    expect(ctx.depth).toBe(0);
  });

  it('runs the evaluate-all job through the worker handler with no wrapping context', async () => {
    process.env.ALERT_WORKER_CHUNK_SIZE = '500';
    fleetState.fleet = buildFleet(600);

    createAlertWorker();
    expect(workerState.processor).toBeTypeOf('function');

    // Exercised through the real worker processor, because the wrapper is what
    // opened the offending context — asserting on processEvaluateAll alone would
    // not catch a blanket runWithSystemDbAccess being reinstated here.
    const result = (await workerState.processor!({ data: { type: 'evaluate-all' } })) as { queued: number };

    expect(result.queued).toBe(600);
    expect(ctx.addBulkDepths).toEqual([0, 0]);
    expect(ctx.tripwireCalls).toHaveLength(2);
    expect(ctx.tripwireViolations).toEqual([]);
  });

  it('evaluate-device runs only the monitor/standalone evaluator', async () => {
    createAlertWorker();
    const service = await import('../services/alertService');
    vi.mocked(service.evaluateDeviceAlerts).mockResolvedValue(['a1']);
    const result = await workerState.processor!({ data: {
      type: 'evaluate-device', deviceId: 'device-1', orgId: 'org-1',
    } });
    expect(result).toMatchObject({ alertsCreated: 1 });
    expect(readFileSync(new URL('./alertWorker.ts', import.meta.url), 'utf8'))
      .not.toMatch(/evaluateDeviceAlertsFromPolicy|checkAutoResolveFromConfigPolicy/);
  });

  it('runs per-device evaluation with NO wrapping context — the evaluator scopes its own (#10859)', async () => {
    createAlertWorker();
    expect(workerState.processor).toBeTypeOf('function');

    const seenDepths: number[] = [];
    const { evaluateDeviceAlerts } = await import('../services/alertService');
    vi.mocked(evaluateDeviceAlerts).mockImplementation(async () => {
      seenDepths.push(ctx.depth);
      return [];
    });

    await workerState.processor!({ data: { type: 'evaluate-device', deviceId: 'device-1', orgId: 'org-1' } });

    // A wrapper here would make every per-rule context inside the evaluator
    // JOIN one transaction held across all of the device's rules — the 2–6 s
    // pooled-connection hold this issue is about. The evaluator opens one
    // short system context per unit of work instead (alertService
    // contextScoping test).
    expect(seenDepths).toEqual([0]);
  });

  it('drains subject events after device commit and outside the fleet context', async () => {
    subjectOutbox.depths.length = 0;
    createAlertWorker();
    const { evaluateDeviceAlerts } = await import('../services/alertService');
    const { noteAlertOutboxStaged } = await import('../services/alertOutboxStaging');
    vi.mocked(evaluateDeviceAlerts).mockImplementation(async () => {
      noteAlertOutboxStaged();
      return [];
    });
    await workerState.processor!({ data: { type: 'evaluate-device', deviceId: 'device-1', orgId: 'org-1' } });
    expect(subjectOutbox.depths).toEqual([0]);
    fleetState.fleet = [];
    await workerState.processor!({ data: { type: 'evaluate-all' } });
    expect(subjectOutbox.depths).toEqual([0, 0]);
  });
});

// #6353 — a network_check has ONE verdict per org, so the sweep must enqueue
// one device-independent job per org that runs a managed check, alongside (not
// instead of) the per-device fan-out.
describe('alertWorker evaluate-all network_check fan-out (#6353)', () => {
  beforeEach(() => {
    fleetState.fleet = [];
    fleetState.chunkCalls = 0;
    resetCtx();
    workerState.processor = null;
    addBulkMock.mockClear();
    networkCheckOrgIdsMock.mockReset();
    networkCheckOrgIdsMock.mockResolvedValue([]);
    evaluateNetworkCheckAlertsForOrgMock.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(warnSpy);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    delete process.env.ALERT_WORKER_MAX_DEVICES_PER_RUN;
    delete process.env.ALERT_WORKER_CHUNK_SIZE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('enqueues one evaluate-network-checks job per org with a managed check, read inside a context and enqueued outside it', async () => {
    fleetState.fleet = buildFleet(10);
    networkCheckOrgIdsMock.mockResolvedValue(['org-1', 'org-2']);

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result.queued).toBe(10);
    expect(result.networkCheckOrgsQueued).toBe(2);
    // Device page + network-check page: two addBulk calls, both outside any context.
    expect(addBulkMock).toHaveBeenCalledTimes(2);
    expect(ctx.addBulkDepths).toEqual([0, 0]);
    expect(ctx.tripwireViolations).toEqual([]);
    const [jobs] = addBulkMock.mock.calls[1] as unknown as [{ name: string; data: { type: string; orgId: string } }[]];
    expect(jobs).toEqual([
      { name: 'evaluate-network-checks', data: { type: 'evaluate-network-checks', orgId: 'org-1' } },
      { name: 'evaluate-network-checks', data: { type: 'evaluate-network-checks', orgId: 'org-2' } },
    ]);
    // The org read ran inside a short system context, like every other read here.
    expect(ctx.networkCheckReadDepths).toEqual([1]);
    expect(ctx.depth).toBe(0);
  });

  it('enqueues the network-check jobs even when NO device is online — that is the whole point', async () => {
    fleetState.fleet = [];
    networkCheckOrgIdsMock.mockResolvedValue(['org-1']);

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result.queued).toBe(0);
    expect(result.networkCheckOrgsQueued).toBe(1);
    expect(addBulkMock).toHaveBeenCalledTimes(1);
  });

  it('adds no network-check job when no org runs a managed check', async () => {
    fleetState.fleet = buildFleet(3);

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result.networkCheckOrgsQueued).toBe(0);
    expect(addBulkMock).toHaveBeenCalledTimes(1);
  });

  it('runs evaluate-network-checks inside a system DB context, like evaluate-device', async () => {
    createAlertWorker();
    const seenDepths: number[] = [];
    evaluateNetworkCheckAlertsForOrgMock.mockImplementation(async (orgId: string) => {
      seenDepths.push(ctx.depth);
      return { orgId, checks: 1, devicesEvaluated: 1, checksWithoutDevice: 0, staleEpisodesDetached: 0, alertIds: ['a-1'] };
    });

    const result = await workerState.processor!({ data: { type: 'evaluate-network-checks', orgId: 'org-1' } });

    expect(evaluateNetworkCheckAlertsForOrgMock).toHaveBeenCalledWith('org-1');
    expect(seenDepths).toEqual([1]);
    expect(result).toMatchObject({ orgId: 'org-1', alertsCreated: 1 });
  });
});

describe('alertWorker evaluate-disk-runway (#13090)', () => {
  it('runs evaluate-disk-runway with no DB context wrapper; the sweep drains after commit itself', async () => {
    createAlertWorker();
    const seenDepths: number[] = [];
    evaluateDiskRunwayAlertsForOrgMock.mockImplementation(async (orgId: string, today: string) => {
      seenDepths.push(ctx.depth);
      return {
        orgId, today, gated: true, candidates: 2, devicesEvaluated: 2, devicesFailed: 0,
        retired: 1, retirementFailed: false, drainsFailed: 0, alertIds: ['a-1'],
      };
    });
    const drains = subjectOutbox.depths.length;

    const result = await workerState.processor!({ data: { type: 'evaluate-disk-runway', orgId: 'org-1', today: '2027-03-01' } });

    expect(evaluateDiskRunwayAlertsForOrgMock).toHaveBeenCalledExactlyOnceWith('org-1', '2027-03-01');
    // A wrapper would make every per-device context JOIN one transaction held
    // across the org, and the sweep's own outbox drains would refuse to run.
    expect(seenDepths).toEqual([0]);
    expect(subjectOutbox.depths.length).toBe(drains);
    expect(result).toMatchObject({ orgId: 'org-1', today: '2027-03-01', candidates: 2, alertsCreated: 1, retired: 1 });
  });

  it.each([
    ['a device failed', { devicesFailed: 1, retirementFailed: false }],
    ['the retirement failed', { devicesFailed: 0, retirementFailed: true }],
  ])('a pass that ran short because %s fails the job so BullMQ retries it (the pass is idempotent)', async (_name, o) => {
    createAlertWorker();
    evaluateDiskRunwayAlertsForOrgMock.mockResolvedValueOnce({
      orgId: 'org-1', today: '2027-03-01', gated: true, candidates: 2, devicesEvaluated: 2 - o.devicesFailed,
      devicesFailed: o.devicesFailed, retired: 0, retirementFailed: o.retirementFailed, drainsFailed: 0, alertIds: [],
    });
    await expect(workerState.processor!({ data: { type: 'evaluate-disk-runway', orgId: 'org-1', today: '2027-03-01' } }))
      .rejects.toThrow(/ran short/);
  });

  it('a failed drain alone does not fail the job: the minute drain publishes what it left', async () => {
    createAlertWorker();
    evaluateDiskRunwayAlertsForOrgMock.mockResolvedValueOnce({
      orgId: 'org-1', today: '2027-03-01', gated: true, candidates: 1, devicesEvaluated: 1,
      devicesFailed: 0, retired: 0, retirementFailed: false, drainsFailed: 1, alertIds: ['a-1'],
    });
    await expect(workerState.processor!({ data: { type: 'evaluate-disk-runway', orgId: 'org-1', today: '2027-03-01' } }))
      .resolves.toMatchObject({ alertsCreated: 1 });
  });

  it('a failed org pass fails the job so BullMQ retries it', async () => {
    createAlertWorker();
    evaluateDiskRunwayAlertsForOrgMock.mockRejectedValueOnce(new Error('db down'));
    await expect(workerState.processor!({ data: { type: 'evaluate-disk-runway', orgId: 'org-1', today: '2027-03-01' } }))
      .rejects.toThrow('db down');
  });
});

// #10859 — alert work must never be able to occupy more than ~a quarter of
// the request pool: one evaluate-device job holds at most one pooled
// connection at a time, so the worker concurrency IS the peak occupancy.
describe('alertWorker offline backup sweep (#13899)', () => {
  beforeEach(() => {
    resetCtx();
    addBulkMock.mockClear();
    offlineBackups.depths.length = 0;
    offlineBackups.select.mockReset().mockResolvedValue([]);
    offlineBackups.evaluate.mockClear();
  });
  afterEach(() => { delete process.env.ALERT_WORKER_CHUNK_SIZE; });

  it('pages through the devices and enqueues outside any DB context', async () => {
    process.env.ALERT_WORKER_CHUNK_SIZE = '2';
    offlineBackups.select
      .mockResolvedValueOnce([{ id: 'd1', orgId: 'o' }, { id: 'd2', orgId: 'o' }])
      .mockResolvedValueOnce([{ id: 'd3', orgId: 'o' }]);
    expect(await processEvaluateOfflineBackups()).toEqual({ queued: 3 });
    expect(offlineBackups.select.mock.calls.map(([, page]) => page.after)).toEqual([null, 'd2']);
    expect(offlineBackups.depths).toEqual([1, 1]);
    expect(ctx.addBulkDepths).toEqual([0, 0]);
    const jobs = (addBulkMock.mock.calls as unknown as Array<[Array<{ name: string; data: unknown; opts: Record<string, unknown> }>]>).flatMap(([j]) => j);
    expect(jobs[0]).toMatchObject({
      name: 'evaluate-offline-backup-device',
      data: { type: 'evaluate-offline-backup-device', deviceId: 'd1' },
      opts: { jobId: 'alert-offline-backup-d1', removeOnComplete: true, removeOnFail: true },
    });
    for (const job of jobs) expect(job.opts.delay).toBeLessThan(10 * 60 * 1000);
  });

  it('still queues the devices when the coverage could not be cleared', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    clearCoverage.mockRejectedValueOnce(new Error('db down'));
    offlineBackups.select.mockResolvedValueOnce([{ id: 'd1', orgId: 'o' }]);
    expect(await processEvaluateOfflineBackups()).toEqual({ queued: 1 });
  });

  it('runs only the backup evaluation for the device, with no context held', async () => {
    createAlertWorker();
    const result = await workerState.processor!({ data: { type: 'evaluate-offline-backup-device', deviceId: 'd1' } });
    expect(offlineBackups.evaluate).toHaveBeenCalledWith('d1');
    expect(result).toEqual({ deviceId: 'd1', alertsCreated: 1 });
    expect(ctx.contextLabels).toEqual([]);
  });
});

describe('alertWorker concurrency (#10859)', () => {
  beforeEach(() => {
    delete process.env.ALERT_WORKER_CONCURRENCY;
    delete process.env.DB_POOL_MAX;
    delete process.env.BREEZE_ROLE;
    workerState.opts = null;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined); // BREEZE_ROLE=bogus
  });

  afterEach(() => {
    delete process.env.ALERT_WORKER_CONCURRENCY;
    delete process.env.DB_POOL_MAX;
    delete process.env.BREEZE_ROLE;
    vi.restoreAllMocks();
  });

  it('defaults to a quarter of the DB pool (default pool 30 → 7)', () => {
    expect(resolveAlertWorkerConcurrency()).toBe(7);
  });

  it('tracks DB_POOL_MAX (20 → 5, 2 → at least 1)', () => {
    process.env.DB_POOL_MAX = '20';
    expect(resolveAlertWorkerConcurrency()).toBe(5);
    process.env.DB_POOL_MAX = '2';
    expect(resolveAlertWorkerConcurrency()).toBe(1);
  });

  it('uses a quarter of the pool when the worker shares the process with the API (BREEZE_ROLE=all/api/unset)', () => {
    process.env.DB_POOL_MAX = '20';
    for (const role of [undefined, '', 'all', 'ALL', 'api', 'bogus']) {
      if (role === undefined) delete process.env.BREEZE_ROLE;
      else process.env.BREEZE_ROLE = role;
      expect(resolveAlertWorkerConcurrency()).toBe(5);
    }
  });

  it('uses half the pool on a dedicated BREEZE_ROLE=worker process — no heartbeats to protect', () => {
    process.env.BREEZE_ROLE = 'worker';
    expect(resolveAlertWorkerConcurrency()).toBe(15); // default pool 30
    process.env.DB_POOL_MAX = '20';
    expect(resolveAlertWorkerConcurrency()).toBe(10);
    process.env.DB_POOL_MAX = '1';
    expect(resolveAlertWorkerConcurrency()).toBe(1);
    // The explicit override still wins on a worker process.
    process.env.DB_POOL_MAX = '20';
    process.env.ALERT_WORKER_CONCURRENCY = '3';
    expect(resolveAlertWorkerConcurrency()).toBe(3);
    process.env.ALERT_WORKER_CONCURRENCY = '0';
    expect(resolveAlertWorkerConcurrency()).toBe(10);
  });

  it('honours ALERT_WORKER_CONCURRENCY and ignores non-positive or garbage values', () => {
    process.env.DB_POOL_MAX = '20';
    process.env.ALERT_WORKER_CONCURRENCY = '3';
    expect(resolveAlertWorkerConcurrency()).toBe(3);
    for (const bad of ['0', '-2', 'ten', '']) {
      process.env.ALERT_WORKER_CONCURRENCY = bad;
      expect(resolveAlertWorkerConcurrency()).toBe(5);
    }
  });

  it('passes the resolved concurrency to the BullMQ worker instead of a hardcoded 10', () => {
    process.env.DB_POOL_MAX = '20';
    createAlertWorker();
    expect(workerState.opts?.concurrency).toBe(5);

    process.env.ALERT_WORKER_CONCURRENCY = '2';
    createAlertWorker();
    expect(workerState.opts?.concurrency).toBe(2);
  });
});

// #10859 — evaluate-all used to enqueue every device at the same instant, so
// the whole fleet's evaluations landed on the pool in one burst each minute.
describe('alertWorker evaluate-all stagger (#10859)', () => {
  type BulkJob = { data: { deviceId: string }; opts?: { delay?: number; jobId?: string; removeOnComplete?: unknown; removeOnFail?: unknown } };
  const queuedJobs = (): BulkJob[] =>
    (addBulkMock.mock.calls as unknown as [BulkJob[]][]).flatMap(([jobs]) => jobs)
      .filter((job) => (job as unknown as { name: string }).name === 'evaluate-device');

  beforeEach(() => {
    fleetState.fleet = [];
    fleetState.chunkCalls = 0;
    resetCtx();
    addBulkMock.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    delete process.env.ALERT_WORKER_STAGGER_WINDOW_MS;
    delete process.env.ALERT_WORKER_MAX_DEVICES_PER_RUN;
    delete process.env.ALERT_WORKER_CHUNK_SIZE;
  });

  afterEach(() => {
    delete process.env.ALERT_WORKER_STAGGER_WINDOW_MS;
    vi.restoreAllMocks();
  });

  it('defaults the window to 50 s, clamps it inside the 60 s tick, and allows 0 to disable', () => {
    expect(resolveAlertStaggerWindowMs()).toBe(50_000);
    process.env.ALERT_WORKER_STAGGER_WINDOW_MS = '20000';
    expect(resolveAlertStaggerWindowMs()).toBe(20_000);
    process.env.ALERT_WORKER_STAGGER_WINDOW_MS = '600000';
    expect(resolveAlertStaggerWindowMs()).toBe(59_000);
    process.env.ALERT_WORKER_STAGGER_WINDOW_MS = '0';
    expect(resolveAlertStaggerWindowMs()).toBe(0);
    process.env.ALERT_WORKER_STAGGER_WINDOW_MS = '-1';
    expect(resolveAlertStaggerWindowMs()).toBe(0);
  });

  it('spreads evaluate-device jobs across the window instead of enqueueing them all at once', async () => {
    fleetState.fleet = buildFleet(400);

    await processEvaluateAll({ type: 'evaluate-all' });

    const delays = queuedJobs().map((job) => job.opts?.delay);
    expect(delays).toHaveLength(400);
    for (const delay of delays) {
      expect(Number.isInteger(delay)).toBe(true);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThan(50_000);
    }
    // Every 5 s bucket of the window gets some of the fleet, and none gets
    // more than a fifth of it — a burst would put them all in bucket 0.
    const buckets = new Array(10).fill(0);
    for (const delay of delays) buckets[Math.floor(delay! / 5_000)]++;
    expect(buckets.every((count) => count > 0)).toBe(true);
    expect(Math.max(...buckets)).toBeLessThan(80);
  });

  it('gives each device the same slot every tick, so its cadence stays ~60 s', async () => {
    fleetState.fleet = buildFleet(50);
    await processEvaluateAll({ type: 'evaluate-all' });
    const first = queuedJobs().map((job) => [job.data.deviceId, job.opts?.delay]);

    addBulkMock.mockClear();
    fleetState.chunkCalls = 0;
    // A device joining the fleet must not shift everyone else's slot.
    fleetState.fleet = [{ id: 'device-aaaaaa', orgId: 'org-1' }, ...buildFleet(50)];
    await processEvaluateAll({ type: 'evaluate-all' });
    const second = new Map(queuedJobs().map((job) => [job.data.deviceId, job.opts?.delay]));

    for (const [deviceId, delay] of first) {
      expect(second.get(deviceId as string)).toBe(delay);
    }
    expect(evaluateDeviceStaggerDelayMs('device-000007', 50_000))
      .toBe(evaluateDeviceStaggerDelayMs('device-000007', 50_000));
  });

  it('warns when jobs are waiting for a worker — device-keyed ids would otherwise skip them silently', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fleetState.fleet = buildFleet(5);

    // Only the running evaluate-all job itself: keeping up, no warning.
    getJobCountsMock.mockResolvedValueOnce({ waiting: 0, delayed: 0, active: 1 });
    expect(await processEvaluateAll({ type: 'evaluate-all' })).toMatchObject({ pendingFromPreviousTick: 0 });
    expect(warn).not.toHaveBeenCalled();

    fleetState.chunkCalls = 0;
    getJobCountsMock.mockResolvedValueOnce({ waiting: 3, delayed: 40, active: 6 });
    expect(await processEvaluateAll({ type: 'evaluate-all' })).toMatchObject({ pendingFromPreviousTick: 3 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('3 alert jobs still pending'));

    // A Redis error never fails the sweep.
    fleetState.chunkCalls = 0;
    getJobCountsMock.mockRejectedValueOnce(new Error('redis down'));
    expect(await processEvaluateAll({ type: 'evaluate-all' })).toMatchObject({ queued: 5, pendingFromPreviousTick: 0 });
  });

  it.each([
    ['the two repeat: scheduler placeholders on an idle queue', { waiting: 0, delayed: 2, active: 1 }],
    ['auto-resolve firing on the same minute as evaluate-all', { waiting: 0, delayed: 2, active: 2 }],
    ['staggered jobs whose slot has not come up yet', { waiting: 0, delayed: 402, active: 1 }],
    ['staggered jobs running inside the worker concurrency', { waiting: 0, delayed: 200, active: 7 }],
  ])('does not report backlog for %s', async (_label, counts) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fleetState.fleet = buildFleet(5);
    getJobCountsMock.mockResolvedValueOnce(counts);

    expect(await processEvaluateAll({ type: 'evaluate-all' })).toMatchObject({ pendingFromPreviousTick: 0 });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('ALERT_WORKER_CONCURRENCY'));
  });

  it('enqueues with no delay when the window is 0', async () => {
    process.env.ALERT_WORKER_STAGGER_WINDOW_MS = '0';
    fleetState.fleet = buildFleet(20);

    await processEvaluateAll({ type: 'evaluate-all' });

    expect(queuedJobs().map((job) => job.opts?.delay ?? 0)).toEqual(new Array(20).fill(0));
  });

  it('keys each sweep job by device so a still-pending evaluation is not enqueued twice', async () => {
    fleetState.fleet = buildFleet(3);

    await processEvaluateAll({ type: 'evaluate-all' });

    const jobs = queuedJobs();
    expect(jobs.map((job) => job.opts?.jobId)).toEqual([
      'alert-sweep-device-device-000000',
      'alert-sweep-device-device-000001',
      'alert-sweep-device-device-000002',
    ]);
    // The id frees up the moment the job finishes, either way — a retained
    // completed/failed job would make BullMQ silently drop every later
    // enqueue for that device.
    for (const job of jobs) {
      expect(job.opts?.removeOnComplete).toBe(true);
      expect(job.opts?.removeOnFail).toBe(true);
    }
  });
});

describe('alertWorker.triggerFullEvaluation jobId', () => {
  beforeEach(() => {
    addMock.mockClear();
    getJobMock.mockClear();
    getJobMock.mockResolvedValue(null);
    addMock.mockResolvedValue({ id: 'queued-job-1' });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Regression for "Custom Id cannot contain :" — BullMQ rejects a custom
  // jobId whose colon-split length !== 3. `alert-evaluate-all:<slot>` is 2
  // parts and would throw, silently dropping the full-evaluation enqueue.
  it('does not use a colon in the enqueued BullMQ job id', async () => {
    await triggerFullEvaluation();

    expect(addMock).toHaveBeenCalled();
    const [, , opts] = addMock.mock.calls[0] as unknown as [string, unknown, { jobId: string }];
    expect(String(opts.jobId)).not.toContain(':');
    expect(String(opts.jobId)).toMatch(/^alert-evaluate-all-[a-z0-9]+$/);
  });
});

// #13616 — the sweep enqueues only devices whose evaluation could act, decided
// by one read per chunk, and an evaluate-device job drains the outbox only
// when it staged something.
describe('alertWorker evaluate-all skips devices with nothing to evaluate (#13616)', () => {
  const deviceJobIds = () => addBulkMock.mock.calls
    .flatMap((call) => (call as unknown as [{ name: string; data: { deviceId?: string } }[]])[0])
    .filter((job) => job.name === 'evaluate-device')
    .map((job) => job.data.deviceId);

  beforeEach(() => {
    fleetState.fleet = [];
    fleetState.chunkCalls = 0;
    resetCtx();
    workerState.processor = null;
    addBulkMock.mockClear();
    networkCheckOrgIdsMock.mockReset();
    networkCheckOrgIdsMock.mockResolvedValue([]);
    subjectOutbox.depths.length = 0;
    vi.spyOn(console, 'warn').mockImplementation(warnSpy);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    delete process.env.ALERT_WORKER_MAX_DEVICES_PER_RUN;
    delete process.env.ALERT_WORKER_CHUNK_SIZE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([50, 400])('a fleet of %i devices with nothing to evaluate enqueues no device job and opens the same contexts', async (n) => {
    process.env.ALERT_WORKER_CHUNK_SIZE = '500';
    fleetState.fleet = buildFleet(n);
    sweepScope.select.mockResolvedValue(new Set());

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result).toMatchObject({ queued: 0, skipped: n });
    expect(deviceJobIds()).toEqual([]);
    expect(addBulkMock).not.toHaveBeenCalled();
    // One context per read, none per device: the org read, the device page,
    // the page's work read, the network-check read. Independent of n.
    expect(ctx.contextLabels).toEqual([undefined, undefined, 'alertSweep.chunkWork', undefined]);
    expect(ctx.depth).toBe(0);
  });

  it('enqueues exactly the devices the chunk read returns, one read per page, inside a context that closes before the enqueue', async () => {
    process.env.ALERT_WORKER_CHUNK_SIZE = '500';
    fleetState.fleet = buildFleet(1200);
    const withWork = new Set(['device-000003', 'device-000700', 'device-001199']);
    sweepScope.select.mockImplementation(async (ids: readonly string[]) => new Set(ids.filter((id) => withWork.has(id))));

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result).toMatchObject({ queued: 3, skipped: 1197 });
    expect(deviceJobIds()).toEqual(['device-000003', 'device-000700', 'device-001199']);
    // Three pages (500, 500, 200): one read each, with that page's ids.
    expect(sweepScope.calls.map((ids) => ids.length)).toEqual([500, 500, 200]);
    expect(sweepScope.calls[1]![0]).toBe('device-000500');
    expect(sweepScope.depths).toEqual([1, 1, 1]);
    expect(ctx.contextLabels.filter((l) => l === 'alertSweep.chunkWork')).toHaveLength(3);
    expect(ctx.addBulkDepths.every((d) => d === 0)).toBe(true);
    expect(ctx.tripwireViolations).toEqual([]);
  });

  it('a failed chunk read enqueues the whole chunk, as before, and reports it', async () => {
    process.env.ALERT_WORKER_CHUNK_SIZE = '500';
    fleetState.fleet = buildFleet(600);
    sweepScope.select
      .mockRejectedValueOnce(new Error('chunk read failed'))
      .mockImplementationOnce(async () => new Set());

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    // First page (500) enqueued whole; second page (100) filtered to nothing.
    expect(result).toMatchObject({ queued: 500, skipped: 100 });
    expect(deviceJobIds()).toHaveLength(500);
    expect(sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'chunk read failed' }),
      undefined,
      expect.objectContaining({ errorId: 'alert-sweep-chunk-work-read-failed' }),
    );
    expect(ctx.depth).toBe(0);
  });

  it('the per-run cap counts devices read, not jobs enqueued, so a skipped fleet still stops at the cap', async () => {
    process.env.ALERT_WORKER_CHUNK_SIZE = '500';
    process.env.ALERT_WORKER_MAX_DEVICES_PER_RUN = '600';
    fleetState.fleet = buildFleet(2000);
    sweepScope.select.mockResolvedValue(new Set());

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result).toMatchObject({ queued: 0, skipped: 600 });
    expect(sweepScope.calls.map((ids) => ids.length)).toEqual([500, 100]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Hit ALERT_WORKER_MAX_DEVICES_PER_RUN=600'));
  });

  it('an evaluate-device job that staged nothing does not drain the outbox', async () => {
    createAlertWorker();
    const { evaluateDeviceAlerts } = await import('../services/alertService');
    vi.mocked(evaluateDeviceAlerts).mockResolvedValue([]);
    const { drainSubjectAlertOutbox } = await import('../services/subjectAlertOutbox');
    vi.mocked(drainSubjectAlertOutbox).mockClear();

    const result = await workerState.processor!({ data: { type: 'evaluate-device', deviceId: 'device-1', orgId: 'org-1' } });

    expect(result).toMatchObject({ deviceId: 'device-1', alertsCreated: 0 });
    expect(vi.mocked(drainSubjectAlertOutbox)).not.toHaveBeenCalled();
  });

  it('an evaluate-device job that staged something drains that device after its evaluation returns', async () => {
    createAlertWorker();
    const order: string[] = [];
    const { evaluateDeviceAlerts } = await import('../services/alertService');
    const { noteAlertOutboxStaged } = await import('../services/alertOutboxStaging');
    vi.mocked(evaluateDeviceAlerts).mockImplementation(async () => {
      await Promise.resolve();
      noteAlertOutboxStaged();
      order.push('evaluated');
      return ['a1'];
    });
    const { drainSubjectAlertOutbox } = await import('../services/subjectAlertOutbox');
    vi.mocked(drainSubjectAlertOutbox).mockClear();
    vi.mocked(drainSubjectAlertOutbox).mockImplementationOnce(async () => {
      order.push('drained');
      subjectOutbox.depths.push(ctx.depth);
      return { backlog: false };
    });

    await workerState.processor!({ data: { type: 'evaluate-device', deviceId: 'device-2', orgId: 'org-1' } });

    expect(vi.mocked(drainSubjectAlertOutbox).mock.calls).toEqual([['device-2']]);
    expect(order).toEqual(['evaluated', 'drained']);
    expect(subjectOutbox.depths).toEqual([0]);
  });

  it('two concurrent evaluate-device jobs keep their staging apart', async () => {
    createAlertWorker();
    const { evaluateDeviceAlerts } = await import('../services/alertService');
    const { noteAlertOutboxStaged } = await import('../services/alertOutboxStaging');
    let releaseQuiet!: () => void;
    const quietGate = new Promise<void>((resolve) => { releaseQuiet = resolve; });
    vi.mocked(evaluateDeviceAlerts).mockImplementation(async (deviceId: string) => {
      if (deviceId === 'device-quiet') {
        await quietGate;
        return [];
      }
      noteAlertOutboxStaged();
      releaseQuiet();
      return [];
    });
    const { drainSubjectAlertOutbox } = await import('../services/subjectAlertOutbox');
    vi.mocked(drainSubjectAlertOutbox).mockClear();

    await Promise.all([
      workerState.processor!({ data: { type: 'evaluate-device', deviceId: 'device-quiet', orgId: 'org-1' } }),
      workerState.processor!({ data: { type: 'evaluate-device', deviceId: 'device-busy', orgId: 'org-1' } }),
    ]);

    expect(vi.mocked(drainSubjectAlertOutbox).mock.calls).toEqual([['device-busy']]);
  });
});

// #13616 — a device job that staged nothing no longer drains the outbox, so
// envelopes left by a failed publish wait for the fleet-wide drain, which takes
// one batch per step per tick. When that drain finds a full batch, or fails,
// the tick marks its device jobs to drain as every job did before.
describe('alertWorker outbox backlog turns the per-device drain back on (#13616)', () => {
  const deviceJobs = () => addBulkMock.mock.calls
    .flatMap((call) => (call as unknown as [{ name: string; data: { deviceId?: string; drainOutbox?: boolean } }[]])[0])
    .filter((job) => job.name === 'evaluate-device');

  beforeEach(() => {
    fleetState.fleet = buildFleet(3);
    fleetState.chunkCalls = 0;
    resetCtx();
    workerState.processor = null;
    addBulkMock.mockClear();
    networkCheckOrgIdsMock.mockReset();
    networkCheckOrgIdsMock.mockResolvedValue([]);
    subjectOutbox.depths.length = 0;
    sweepScope.select.mockImplementation(async (ids: readonly string[]) => new Set(ids));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    delete process.env.ALERT_WORKER_MAX_DEVICES_PER_RUN;
    delete process.env.ALERT_WORKER_CHUNK_SIZE;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a tick whose fleet-wide drain left a backlog marks every device job to drain', async () => {
    const { drainSubjectAlertOutbox } = await import('../services/subjectAlertOutbox');
    vi.mocked(drainSubjectAlertOutbox).mockResolvedValueOnce({ backlog: true });

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result).toMatchObject({ queued: 3, outboxBacklog: true });
    expect(deviceJobs().map((job) => job.data.drainOutbox)).toEqual([true, true, true]);
  });

  it('a tick with no backlog leaves the mark off', async () => {
    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result).toMatchObject({ queued: 3, outboxBacklog: false });
    expect(deviceJobs().map((job) => 'drainOutbox' in job.data)).toEqual([false, false, false]);
  });

  it('a tick whose fleet-wide drain failed marks every device job to drain', async () => {
    const { drainSubjectAlertOutbox } = await import('../services/subjectAlertOutbox');
    vi.mocked(drainSubjectAlertOutbox).mockRejectedValueOnce(new Error('drain failed'));

    const result = await processEvaluateAll({ type: 'evaluate-all' });

    expect(result).toMatchObject({ queued: 3, outboxBacklog: true });
    expect(deviceJobs().map((job) => job.data.drainOutbox)).toEqual([true, true, true]);
  });

  it.each(['succeeds', 'throws'])('the tick recovers overdue notices after a drain that %s', async outcome => {
    const { drainSubjectAlertOutbox } = await import('../services/subjectAlertOutbox');
    vi.mocked(drainSubjectAlertOutbox).mockClear();
    if (outcome === 'throws') vi.mocked(drainSubjectAlertOutbox).mockRejectedValueOnce(new Error('drain failed'));
    recoverAlertNoticesMock.mockClear();

    await processEvaluateAll({ type: 'evaluate-all' });

    expect(recoverAlertNoticesMock).toHaveBeenCalledTimes(1);
    expect(recoverAlertNoticesMock.mock.invocationCallOrder[0]!)
      .toBeGreaterThan(vi.mocked(drainSubjectAlertOutbox).mock.invocationCallOrder[0]!);
  });

  it('a marked evaluate-device job drains its device even when it staged nothing', async () => {
    createAlertWorker();
    const { evaluateDeviceAlerts } = await import('../services/alertService');
    vi.mocked(evaluateDeviceAlerts).mockResolvedValue([]);
    const { drainSubjectAlertOutbox } = await import('../services/subjectAlertOutbox');
    vi.mocked(drainSubjectAlertOutbox).mockClear();

    await workerState.processor!({ data: { type: 'evaluate-device', deviceId: 'device-9', orgId: 'org-1', drainOutbox: true } });

    expect(vi.mocked(drainSubjectAlertOutbox).mock.calls).toEqual([['device-9']]);
    expect(subjectOutbox.depths).toEqual([0]);
  });
});
