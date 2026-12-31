import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getJobMock, addMock, addBulkMock, closeMock, selectMock, fromMock, whereMock, groupByMock, workerProcessors, workerOptionsCalls, dbCtx } = vi.hoisted(() => ({
  getJobMock: vi.fn(),
  addMock: vi.fn(),
  addBulkMock: vi.fn(),
  closeMock: vi.fn(),
  selectMock: vi.fn(),
  fromMock: vi.fn(),
  whereMock: vi.fn(),
  groupByMock: vi.fn(),
  workerProcessors: [] as Array<(job: { data: unknown }) => Promise<unknown>>,
  workerOptionsCalls: [] as Array<{ concurrency?: number }>,
  // Tracks simulated withSystemDbAccessContext nesting so tests can assert
  // WHERE an enqueue ran relative to the held context (#1105, BREEZE-K).
  dbCtx: { depth: 0 },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    getJob = getJobMock;
    add = addMock;
    addBulk = addBulkMock;
    close = closeMock;
  },
  Worker: class {
    constructor(_name: string, processor: (job: { data: unknown }) => Promise<unknown>, opts: { concurrency?: number }) {
      workerProcessors.push(processor);
      workerOptionsCalls.push(opts);
    }

    close = closeMock;
    on = vi.fn();
  },
  Job: class {},
}));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../db', () => ({
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    dbCtx.depth++;
    try {
      return await fn();
    } finally {
      dbCtx.depth--;
    }
  }),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  // #1105 tripwire used by createInstrumentedQueue (the queue factory this
  // worker now constructs through). No-op here — no held context under test.
  assertOutsideHeldDbContext: vi.fn(),
  db: {
    select: selectMock,
  },
}));

// Per-org jobs select only live tenants: the shared predicate is mocked to a
// sentinel so each test can prove the org-selection WHERE carries it.
const LIVE_TENANT = vi.hoisted(() => ({ marker: 'live-tenant-predicate' }));
// A per-org child rechecks its tenant's liveness itself; tests choose the answer.
const isLiveTenantOrgMock = vi.hoisted(() => vi.fn(async (_executor: unknown, _orgId: string) => true));
vi.mock('../services/partnerFanoutOrgs', () => ({ orgIsLiveTenant: vi.fn(() => LIVE_TENANT), isLiveTenantOrg: isLiveTenantOrgMock }));
function carriesLiveTenant(node: unknown, seen = new Set<unknown>()): boolean {
  if (node === LIVE_TENANT) return true;
  if (!node || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  return Object.values(node as Record<string, unknown>).some((value) => carriesLiveTenant(value, seen));
}

vi.mock('../db/schema', () => ({
  devices: { id: 'devices.id', orgId: 'devices.orgId', status: 'devices.status' },
}));

vi.mock('../services/reliabilityScoring', () => ({
  computeAndPersistDeviceReliability: vi.fn(),
  computeAndPersistOrgReliability: vi.fn(),
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

import {
  createReliabilityWorker,
  enqueueDeviceReliabilityComputation,
  shutdownReliabilityWorker,
} from './reliabilityWorker';

describe('enqueueDeviceReliabilityComputation', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-31T12:00:00.000Z'));
    getJobMock.mockReset();
    addMock.mockReset();
    addBulkMock.mockReset();
    closeMock.mockReset();
    selectMock.mockReset();
    fromMock.mockReset();
    whereMock.mockReset();
    groupByMock.mockReset();
    getJobMock.mockResolvedValue(null);
    addMock.mockResolvedValue({ id: 'queue-job-1' });
    addBulkMock.mockResolvedValue([]);
    selectMock.mockReturnValue({ from: fromMock });
    fromMock.mockReturnValue({ where: whereMock });
    whereMock.mockReturnValue({ groupBy: groupByMock });
    groupByMock.mockResolvedValue([{ orgId: 'org-1' }]);
    workerProcessors.length = 0;
    workerOptionsCalls.length = 0;
    dbCtx.depth = 0;
    await shutdownReliabilityWorker();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses a stable BullMQ job id for device reliability recompute requests', async () => {
    await enqueueDeviceReliabilityComputation('device-1');

    expect(addMock).toHaveBeenCalledWith(
      'compute-device',
      expect.objectContaining({ deviceId: 'device-1' }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^reliability-device-device-1-[a-z0-9]+$/),
      }),
    );
  });

  it('reuses an active device recompute job within the dedupe window', async () => {
    getJobMock.mockResolvedValue({
      id: 'existing-job',
      getState: vi.fn().mockResolvedValue('active'),
    });

    const jobId = await enqueueDeviceReliabilityComputation('device-1');

    expect(jobId).toBe('existing-job');
    expect(addMock).not.toHaveBeenCalled();
  });

  it('keeps two recompute requests 9 minutes apart in the same dedupe slot (10-min window)', async () => {
    const base = new Date('2026-03-31T12:00:00.000Z');
    vi.setSystemTime(base);
    await enqueueDeviceReliabilityComputation('device-1');
    const firstJobId = (addMock.mock.calls[0]![2] as { jobId: string }).jobId;

    vi.setSystemTime(new Date(base.getTime() + 9 * 60 * 1000));
    await enqueueDeviceReliabilityComputation('device-1');
    const secondJobId = (addMock.mock.calls[1]![2] as { jobId: string }).jobId;

    expect(secondJobId).toBe(firstJobId);
  });

  it('uses a caller-supplied dedupe key instead of the 10-minute slot, as a bullmq-valid custom id (#5876)', async () => {
    await enqueueDeviceReliabilityComputation('dev-1', { dedupeKey: 'bmr:abc' });

    const expectedJobId = 'reliability-device-dev-1-k-bmr-abc';
    expect(getJobMock).toHaveBeenCalledWith(expectedJobId);
    expect(addMock).toHaveBeenCalledWith(
      'compute-device',
      expect.anything(),
      expect.objectContaining({ jobId: expectedJobId }),
    );

    // bullmq rejects a custom id containing ':' unless it splits into exactly
    // 3 parts ("Custom Id cannot contain :"). Run the REAL validator against
    // the id we produced so a 4-part id can never pass this test again.
    const jobId = (addMock.mock.calls[0]![2] as { jobId: string }).jobId;
    const { Job: RealJob } = await vi.importActual<typeof import('bullmq')>('bullmq');
    const validate = (RealJob.prototype as unknown as {
      validateOptions: (this: { name: string; opts: { jobId: string } }, jobData: { data: string }) => void;
    }).validateOptions;
    expect(() => validate.call({ name: 'compute-device', opts: { jobId } }, { data: '{}' })).not.toThrow();
    // control: the validator is live (a 4-part id is rejected)
    expect(() => validate.call({ name: 'compute-device', opts: { jobId: 'a:b:k:c' } }, { data: '{}' }))
      .toThrow('Custom Id cannot contain :');
  });

  it('creates the reliability worker with concurrency 2 (event-loop hardening)', () => {
    createReliabilityWorker();

    expect(workerOptionsCalls.at(-1)?.concurrency).toBe(2);
  });

  it('selects only orgs that are live under a live partner', async () => {
    createReliabilityWorker();
    await workerProcessors[0]!({ data: { type: 'scan-orgs' } });
    expect(whereMock).toHaveBeenCalled();
    expect(whereMock.mock.calls.every(([where]) => carriesLiveTenant(where))).toBe(true);
  });

  it('uses worker execution time when scheduled scans fan out org recompute jobs', async () => {
    vi.setSystemTime(new Date('2026-03-31T02:00:00.000Z'));
    createReliabilityWorker();

    vi.setSystemTime(new Date('2026-04-01T02:05:00.000Z'));
    const result = await workerProcessors[0]!({
      data: {
        type: 'scan-orgs',
        queuedAt: '2026-03-31T02:00:00.000Z',
      },
    });

    expect(result).toEqual({ queued: 1 });
    expect(addBulkMock).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'compute-org',
        data: expect.objectContaining({
          type: 'compute-org',
          orgId: 'org-1',
          queuedAt: '2026-04-01T02:05:00.000Z',
        }),
        opts: expect.objectContaining({
          jobId: 'reliability-org-1-2026-04-01T02',
        }),
      }),
    ]);
  });

  it('fans out scan-orgs enqueues OUTSIDE the held system DB context, read inside it (#1105, BREEZE-K)', async () => {
    createReliabilityWorker();

    let depthAtRead = -1;
    groupByMock.mockImplementation(async () => {
      depthAtRead = dbCtx.depth;
      return [{ orgId: 'org-1' }];
    });
    const depthAtEnqueue: number[] = [];
    addBulkMock.mockImplementation(async () => {
      depthAtEnqueue.push(dbCtx.depth);
      return [];
    });

    await workerProcessors[0]!({ data: { type: 'scan-orgs' } });

    expect(depthAtRead).toBe(1);
    expect(depthAtEnqueue).toEqual([0]);
  });

  it('a compute-org job for a tenant that is no longer live computes nothing, checked inside its system context', async () => {
    const { computeAndPersistOrgReliability } = await import('../services/reliabilityScoring');
    vi.mocked(computeAndPersistOrgReliability).mockClear();
    let depthAtCheck = -1;
    isLiveTenantOrgMock.mockImplementationOnce(async () => { depthAtCheck = dbCtx.depth; return false; });
    createReliabilityWorker();

    const result = await workerProcessors[0]!({ data: { type: 'compute-org', orgId: 'org-1', queuedAt: '2026-03-31T12:00:00.000Z' } });

    expect(isLiveTenantOrgMock).toHaveBeenCalledWith(expect.anything(), 'org-1');
    expect(depthAtCheck).toBe(1);
    expect(computeAndPersistOrgReliability).not.toHaveBeenCalled();
    expect(result).toEqual({ orgId: 'org-1', devicesComputed: 0, devicesFailed: 0, skipped: 'tenant_inactive' });
  });

  function deviceLookup(rows: unknown[]) {
    const limit = vi.fn(async () => rows);
    return { from: vi.fn(() => ({ where: vi.fn(() => ({ limit })) })) };
  }

  it('a compute-device job for a device whose tenant is no longer live computes nothing, checked inside its system context', async () => {
    const { computeAndPersistDeviceReliability } = await import('../services/reliabilityScoring');
    vi.mocked(computeAndPersistDeviceReliability).mockClear();
    selectMock.mockReturnValueOnce(deviceLookup([{ orgId: 'org-1' }]));
    isLiveTenantOrgMock.mockClear();
    let depthAtCheck = -1;
    isLiveTenantOrgMock.mockImplementationOnce(async () => { depthAtCheck = dbCtx.depth; return false; });
    createReliabilityWorker();

    const result = await workerProcessors[0]!({ data: { type: 'compute-device', deviceId: 'device-1' } });

    expect(isLiveTenantOrgMock).toHaveBeenCalledWith(expect.anything(), 'org-1');
    expect(depthAtCheck).toBe(1);
    expect(computeAndPersistDeviceReliability).not.toHaveBeenCalled();
    expect(result).toEqual({ deviceId: 'device-1', computed: false, skipped: 'tenant_inactive' });
  });

  it('a compute-device job for a live tenant computes the device', async () => {
    const { computeAndPersistDeviceReliability } = await import('../services/reliabilityScoring');
    vi.mocked(computeAndPersistDeviceReliability).mockReset().mockResolvedValue(true);
    selectMock.mockReturnValueOnce(deviceLookup([{ orgId: 'org-1' }]));
    isLiveTenantOrgMock.mockResolvedValueOnce(true);
    createReliabilityWorker();

    const result = await workerProcessors[0]!({ data: { type: 'compute-device', deviceId: 'device-1' } });

    expect(computeAndPersistDeviceReliability).toHaveBeenCalledWith('device-1');
    expect(result).toEqual({ deviceId: 'device-1', computed: true });
  });
});
