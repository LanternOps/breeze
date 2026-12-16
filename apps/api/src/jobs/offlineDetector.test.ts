import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { db } from '../db';
import { persistOfflineTransition } from '../services/offlineEffectsStore';

const { getJobMock, addMock, closeMock, getRepeatableJobsMock, workerOptions } = vi.hoisted(() => ({
  getJobMock: vi.fn(),
  addMock: vi.fn(),
  closeMock: vi.fn(),
  getRepeatableJobsMock: vi.fn(async () => []),
  workerOptions: [] as Array<Record<string, unknown>>,
}));

vi.mock('../services/offlineEffectsStore', () => ({
  persistOfflineTransition: vi.fn(async () => ['effect-id']),
  findDueOfflineEffects: vi.fn(async () => []),
  pruneOfflineEffects: vi.fn(async () => 0),
}));
vi.mock('../services/offlineTransitionEffects', () => ({ processOfflineEffect: vi.fn() }));

vi.mock('bullmq', () => ({
  Queue: class {
    getJob = getJobMock;
    add = addMock;
    addBulk = vi.fn(async () => []);
    close = closeMock;
    getRepeatableJobs = getRepeatableJobsMock;
    removeRepeatableByKey = vi.fn();
  },
  Worker: class {
    constructor(_name: string, _processor: unknown, options: Record<string, unknown>) {
      workerOptions.push(options);
    }
    close = closeMock;
    on = vi.fn();
  },
  Job: class {},
}));

vi.mock('../db', () => ({
  db: { update: vi.fn(), select: vi.fn() },

  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', async () => ({
  devices: (await import('../db/schema/devices')).devices,
  alertRules: {},
  alertTemplates: {},
  alerts: {},
}));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/eventBus', () => ({
  publishEvent: vi.fn(),
}));

vi.mock('../services/alertService', () => ({
  // #2128: and() drops undefined, so this stub keeps the mocked rule query unchanged
  alertRuleOwnershipConditionForOrg: vi.fn(async () => undefined),
  createAlert: vi.fn(),
}));

vi.mock('../services/alertConditions', () => ({
  interpolateTemplate: vi.fn(),
}));

vi.mock('./deviceGroupJobs', () => ({
  previousDeviceStatus: vi.fn(() => ({ previousStatusField: true })),
  requestDeviceGroupReevaluation: vi.fn(),
  requestStatusTransitionReevaluation: vi.fn(),
}));

import { requestStatusTransitionReevaluation } from './deviceGroupJobs';

import {
  createOfflineWorker,
  getOfflineQueue,
  offlineTransitionId,
  processDetectOffline,
  processMarkOffline,
  resolveOfflineWorkerConcurrency,
  scheduleOfflineJobs,
  shutdownOfflineDetector,
  transitionDeviceOffline,
  triggerOfflineDetection,
} from './offlineDetector';

describe('processMarkOffline timestamp precision', () => {
  it.each(['2026-09-16T10:00:00.123456Z', '2026-09-16T10:00:00.123000Z'])(
    'compares the SQL timestamp at payload precision for %s', async (rawTimestamp) => {
      const deviceId = '00000000-0000-4000-8000-000000000001';
      const orgId = '10000000-0000-4000-8000-000000000001';
      const observedLastSeenAt = new Date(rawTimestamp).toISOString();
      const transitionId = offlineTransitionId(orgId, deviceId, observedLastSeenAt);
      const device = { id: deviceId, orgId, status: 'offline' };
      const where = vi.fn((predicate: SQL) => {
        // Compile the real Drizzle predicate: a Date-only mock would hide the
        // mismatch between PostgreSQL microseconds and the serialized observation.
        const query = new PgDialect().sqlToQuery(predicate);
        expect(query.sql).toContain(`date_trunc('milliseconds', "devices"."last_seen_at") = $5`);
        expect(query.sql).toContain('"devices"."id" = $1');
        expect(query.sql).toContain('"devices"."org_id" = $2');
        expect(query.sql).toContain('"devices"."status" in ($3, $4)');
        expect(query.params).toEqual([deviceId, orgId, 'online', 'updating', observedLastSeenAt, 5]);
        return { returning: vi.fn(async () => [{ ...device, previousStatus: 'updating' }]) };
      });
      vi.mocked(db.update).mockReturnValue({ set: vi.fn(() => ({ where })) } as never);
      vi.mocked(requestStatusTransitionReevaluation).mockClear();

      await expect(processMarkOffline({
        type: 'mark-offline', deviceId, orgId, observedLastSeenAt, transitionId,
      })).resolves.toEqual({ transitioned: true, alertCreated: false });
      expect(where).toHaveBeenCalledOnce();
      expect(persistOfflineTransition).toHaveBeenCalledWith(device, transitionId, observedLastSeenAt);
      // The previous status comes back from the same UPDATE.
      expect(requestStatusTransitionReevaluation).toHaveBeenCalledWith({
        deviceId, orgId, from: 'updating', to: 'offline',
      });
    },
  );
});

describe('processMarkOffline staleness at write time', () => {
  const deviceId = '00000000-0000-4000-8000-000000000001';
  const orgId = '10000000-0000-4000-8000-000000000001';
  const observedLastSeenAt = '2026-09-16T10:00:00.000Z';
  const transitionId = offlineTransitionId(orgId, deviceId, observedLastSeenAt);

  afterEach(() => {
    vi.mocked(persistOfflineTransition).mockClear();
  });

  it('flips the device only while last_seen_at is still older than the offline threshold in the same write', async () => {
    let compiled: { sql: string; params: unknown[] } | undefined;
    const where = vi.fn((predicate: SQL) => {
      compiled = new PgDialect().sqlToQuery(predicate);
      return { returning: vi.fn(async () => [{ id: deviceId, orgId, status: 'offline' }]) };
    });
    vi.mocked(db.update).mockReturnValue({ set: vi.fn(() => ({ where })) } as never);

    await processMarkOffline({ type: 'mark-offline', deviceId, orgId, observedLastSeenAt, transitionId });

    expect(compiled?.sql).toContain(`"devices"."last_seen_at" < now() - $6::int * interval '1 minute'`);
    expect(compiled?.params[5]).toBe(5);
  });

  it('re-checks staleness against the threshold the job carries, not only the floor', async () => {
    let compiled: { sql: string; params: unknown[] } | undefined;
    const where = vi.fn((predicate: SQL) => {
      compiled = new PgDialect().sqlToQuery(predicate);
      return { returning: vi.fn(async () => []) };
    });
    vi.mocked(db.update).mockReturnValue({ set: vi.fn(() => ({ where })) } as never);
    mockObservationRead([]);

    await processMarkOffline({ type: 'mark-offline', deviceId, orgId, observedLastSeenAt, transitionId, thresholdMinutes: 10 });

    expect(compiled?.sql).toContain(`"devices"."last_seen_at" < now() - $6::int * interval '1 minute'`);
    expect(compiled?.params[5]).toBe(10);
  });

  it.each([0, 4, 4.5, Number.NaN])('refuses a mark-offline job carrying a threshold of %s minutes before any write', async (thresholdMinutes) => {
    vi.mocked(db.update).mockClear();
    await expect(processMarkOffline({ type: 'mark-offline', deviceId, orgId, observedLastSeenAt, transitionId, thresholdMinutes }))
      .rejects.toThrow(/threshold/i);
    expect(db.update).not.toHaveBeenCalled();
  });

  /** The re-read of the device after a write that matched no row; `rows` is what it finds. */
  function mockObservationRead(rows: unknown[]) {
    let compiled: { sql: string; params: unknown[] } | undefined;
    const chain = {
      from: () => chain,
      where: (predicate: SQL) => { compiled = new PgDialect().sqlToQuery(predicate); return chain; },
      limit: async () => rows,
    };
    vi.mocked(db.select).mockReset();
    vi.mocked(db.select).mockReturnValue(chain as never);
    return () => compiled;
  }

  it('records no transition and no effects when the guarded write matches no row (device seen again)', async () => {
    const where = vi.fn(() => ({ returning: vi.fn(async () => []) }));
    vi.mocked(db.update).mockReturnValue({ set: vi.fn(() => ({ where })) } as never);
    mockObservationRead([]);

    await expect(processMarkOffline({ type: 'mark-offline', deviceId, orgId, observedLastSeenAt, transitionId }))
      .resolves.toEqual({ transitioned: false, alertCreated: false });
    expect(persistOfflineTransition).not.toHaveBeenCalled();
  });

  // The sweep picks devices by the worker's clock and the write re-checks by the database's. When the device has
  // not been seen since the observation but the database clock does not yet put it past the threshold, the job
  // fails, so its retries and then the release of its job id let the observation be admitted again.
  it('fails the job when the observation is unchanged but not yet past the threshold by the database clock', async () => {
    const where = vi.fn(() => ({ returning: vi.fn(async () => []) }));
    vi.mocked(db.update).mockReturnValue({ set: vi.fn(() => ({ where })) } as never);
    const readPredicate = mockObservationRead([{ id: deviceId }]);

    await expect(processMarkOffline({ type: 'mark-offline', deviceId, orgId, observedLastSeenAt, transitionId }))
      .rejects.toThrow(/not yet past the offline threshold/);
    expect(persistOfflineTransition).not.toHaveBeenCalled();
    const read = readPredicate();
    expect(read?.sql).toContain(`date_trunc('milliseconds', "devices"."last_seen_at") = $5`);
    expect(read?.params).toEqual([deviceId, orgId, 'online', 'updating', observedLastSeenAt]);
  });
});

describe('transitionDeviceOffline (#6503 — WS close/error handlers)', () => {
  afterEach(() => {
    vi.mocked(persistOfflineTransition).mockClear();
  });

  it('persists an offline transition effect for an online device, mirroring processMarkOffline', async () => {
    const agentId = 'agent-6503';
    const deviceId = '00000000-0000-4000-8000-000000000002';
    const orgId = '10000000-0000-4000-8000-000000000002';
    const lastSeenAt = new Date('2026-09-16T10:00:00.000Z');
    const device = {
      id: deviceId, orgId, status: 'online', lastSeenAt,
      hostname: 'host-1', siteId: null, isEphemeral: false,
    };
    const observedLastSeenAt = lastSeenAt.toISOString();
    const expectedTransitionId = offlineTransitionId(orgId, deviceId, observedLastSeenAt);

    const selectLimit = vi.fn(async () => [device]);
    vi.mocked(db.select).mockReturnValue({
      from: () => ({ where: () => ({ limit: selectLimit }) }),
    } as never);

    const updateWhere = vi.fn(() => ({ returning: vi.fn(async () => [{ ...device, previousStatus: 'online' }]) }));
    vi.mocked(db.update).mockReturnValue({ set: () => ({ where: updateWhere }) } as never);
    vi.mocked(requestStatusTransitionReevaluation).mockClear();

    await expect(transitionDeviceOffline(agentId, ['online'])).resolves.toEqual({ transitioned: true });
    expect(requestStatusTransitionReevaluation).toHaveBeenCalledWith({
      deviceId, orgId, from: 'online', to: 'offline',
    });

    // The bug (#6503): the old WS close/error handlers wrote status='offline'
    // directly via a bare update and NEVER called persistOfflineTransition, so
    // no offline_transition_effects row (and therefore no monitor-rule
    // evaluation via expandOfflineAlertPlan) was ever produced for an agent
    // that closed its WebSocket. This assertion is what would have failed
    // against that old code path.
    expect(persistOfflineTransition).toHaveBeenCalledWith(device, expectedTransitionId, observedLastSeenAt);
  });

  it('counts the status write as a transition for a parked device even though no effect is persisted', async () => {
    const deviceId = '00000000-0000-4000-8000-000000000003';
    const orgId = '10000000-0000-4000-8000-000000000003';
    const device = {
      id: deviceId, orgId, status: 'online', lastSeenAt: new Date('2026-09-16T10:00:00.000Z'),
      hostname: 'parked-1', siteId: null, isEphemeral: false,
    };
    vi.mocked(db.select).mockReturnValue({
      from: () => ({ where: () => ({ limit: vi.fn(async () => [device]) }) }),
    } as never);
    vi.mocked(db.update).mockReturnValue({
      set: () => ({ where: vi.fn(() => ({ returning: vi.fn(async () => [device]) })) }),
    } as never);
    // A parked device's transition persists no event and no alert plan.
    vi.mocked(persistOfflineTransition).mockResolvedValueOnce([]);

    await expect(transitionDeviceOffline('agent-parked', ['online'])).resolves.toEqual({ transitioned: true });
  });

  it('#13656 W2a: with observedLastSeenAt, transitions only while lastSeenAt still equals it (a later online write wins)', async () => {
    const deviceId = '00000000-0000-4000-8000-000000000004';
    const orgId = '10000000-0000-4000-8000-000000000004';
    const readBeforeRelease = new Date('2026-09-16T10:00:00.000Z');
    const device = {
      id: deviceId, orgId, status: 'online', lastSeenAt: new Date('2026-09-16T10:00:05.000Z'),
      hostname: 'host-4', siteId: null, isEphemeral: false,
    };
    vi.mocked(db.select).mockReturnValue({
      from: () => ({ where: () => ({ limit: vi.fn(async () => [device]) }) }),
    } as never);
    const updateCallsBefore = vi.mocked(db.update).mock.calls.length;

    // Another socket's online write moved lastSeenAt after the close read it.
    await expect(transitionDeviceOffline('agent-moved', ['online'], { observedLastSeenAt: readBeforeRelease }))
      .resolves.toEqual({ transitioned: false });
    expect(vi.mocked(db.update).mock.calls.length).toBe(updateCallsBefore);
    expect(persistOfflineTransition).not.toHaveBeenCalled();

    // Unchanged since the read: the transition applies.
    vi.mocked(db.update).mockReturnValue({
      set: () => ({ where: vi.fn(() => ({ returning: vi.fn(async () => [{ ...device, previousStatus: 'online' }]) })) }),
    } as never);
    await expect(transitionDeviceOffline('agent-moved', ['online'], { observedLastSeenAt: new Date(device.lastSeenAt) }))
      .resolves.toEqual({ transitioned: true });
  });

  it('#13656 W2a: with seenAtOrBefore, a row seen after that instant is not transitioned', async () => {
    const device = {
      id: '00000000-0000-4000-8000-000000000005', orgId: '10000000-0000-4000-8000-000000000005', status: 'online',
      lastSeenAt: new Date('2026-09-16T10:00:05.000Z'), hostname: 'host-5', siteId: null, isEphemeral: false,
    };
    vi.mocked(db.select).mockReturnValue({
      from: () => ({ where: () => ({ limit: vi.fn(async () => [device]) }) }),
    } as never);
    vi.mocked(db.update).mockReturnValue({
      set: () => ({ where: vi.fn(() => ({ returning: vi.fn(async () => [{ ...device, previousStatus: 'online' }]) })) }),
    } as never);

    await expect(transitionDeviceOffline('agent-fence', ['online'], { seenAtOrBefore: new Date('2026-09-16T10:00:04.999Z') }))
      .resolves.toEqual({ transitioned: false });
    expect(persistOfflineTransition).not.toHaveBeenCalled();
    await expect(transitionDeviceOffline('agent-fence', ['online'], { seenAtOrBefore: new Date('2026-09-16T10:00:05.000Z') }))
      .resolves.toEqual({ transitioned: true });
  });

  it('does not transition or persist anything when the device is not in an allowed source status', async () => {
    const selectLimit = vi.fn(async () => []);
    vi.mocked(db.select).mockReturnValue({
      from: () => ({ where: () => ({ limit: selectLimit }) }),
    } as never);
    const updateCallsBefore = vi.mocked(db.update).mock.calls.length;

    vi.mocked(requestStatusTransitionReevaluation).mockClear();
    await expect(transitionDeviceOffline('agent-not-online', ['online'])).resolves.toEqual({ transitioned: false });
    expect(persistOfflineTransition).not.toHaveBeenCalled();
    expect(requestStatusTransitionReevaluation).not.toHaveBeenCalled();
    expect(vi.mocked(db.update).mock.calls.length).toBe(updateCallsBefore);
  });
});

describe('triggerOfflineDetection', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-31T12:00:00.000Z'));
    getJobMock.mockReset();
    addMock.mockReset();
    closeMock.mockReset();
    getJobMock.mockResolvedValue(null);
    addMock.mockResolvedValue({ id: 'queue-job-1' });
    getRepeatableJobsMock.mockClear();
    workerOptions.length = 0;
    await shutdownOfflineDetector();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses a stable BullMQ job id for manual offline detection requests', async () => {
    await triggerOfflineDetection(10);

    expect(addMock).toHaveBeenCalledWith(
      'detect-offline',
      expect.objectContaining({ thresholdMinutes: 10 }),
      expect.objectContaining({
        jobId: expect.stringMatching(/^offline-detect-10-[a-z0-9]+$/),
      }),
    );
  });

  it('reuses an active offline detection job within the dedupe window', async () => {
    getJobMock.mockResolvedValue({
      id: 'existing-job',
      getState: vi.fn().mockResolvedValue('delayed'),
    });

    const jobId = await triggerOfflineDetection();

    expect(jobId).toBe('existing-job');
    expect(addMock).not.toHaveBeenCalled();
  });
});

describe('offline detector scheduling and worker bounds', () => {
  beforeEach(async () => {
    addMock.mockClear();
    getRepeatableJobsMock.mockClear();
    workerOptions.length = 0;
    delete process.env.OFFLINE_DETECTOR_WORKER_CONCURRENCY;
    await shutdownOfflineDetector();
  });

  afterEach(() => {
    delete process.env.OFFLINE_DETECTOR_WORKER_CONCURRENCY;
  });

  it('uses a fixed seven-second offset for the thirty-second root repeat', async () => {
    await scheduleOfflineJobs();

    expect(addMock).toHaveBeenCalledWith(
      'detect-offline',
      { type: 'detect-offline' },
      expect.objectContaining({ repeat: { every: 30_000, offset: 7_000 } }),
    );
  });

  it.each([
    [undefined, 5],
    ['', 5],
    ['   ', 5],
    ['1', 1],
    ['20', 20],
    ['0', 1],
    ['-4', 1],
    ['1.5', 5],
    ['nope', 5],
    ['21', 20],
  ])('resolves worker concurrency %s to %i', (raw, expected) => {
    expect(resolveOfflineWorkerConcurrency(raw)).toBe(expected);
  });

  it('passes bounded configured concurrency to BullMQ', () => {
    process.env.OFFLINE_DETECTOR_WORKER_CONCURRENCY = '200';
    createOfflineWorker();

    expect(workerOptions.at(-1)).toEqual(expect.objectContaining({ concurrency: 20 }));
  });
});

describe('detect-offline threshold and cutoff bounds', () => {
  const NOW = new Date('2026-03-31T12:00:00.000Z');

  function emptySelectChain() {
    const chain = {
      from: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: async () => [],
    };
    return chain;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.mocked(db.select).mockReset();
    vi.mocked(db.select).mockImplementation(() => emptySelectChain() as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([0, 1, 4, -5, 4.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses a job threshold of %s minutes before reading any device',
    async (thresholdMinutes) => {
      await expect(processDetectOffline({ type: 'detect-offline', thresholdMinutes }))
        .rejects.toThrow(/threshold/i);
      expect(db.select).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['in the future', new Date(NOW.getTime() + 60_000).toISOString()],
    ['equal to now', NOW.toISOString()],
    ['newer than the minimum threshold', new Date(NOW.getTime() - 60_000).toISOString()],
  ])('refuses a cutoff %s before reading any device', async (_label, cutoffAt) => {
    await expect(processDetectOffline({ type: 'detect-offline', cutoffAt }))
      .rejects.toThrow(/cutoff/i);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('runs the scheduled sweep with the default threshold', async () => {
    await expect(processDetectOffline({ type: 'detect-offline' }))
      .resolves.toMatchObject({ detected: 0, skipped: 0 });
    expect(db.select).toHaveBeenCalledOnce();
  });

  it('hands its threshold to each mark-offline job it queues', async () => {
    const row = {
      id: '00000000-0000-4000-8000-000000000001', orgId: '10000000-0000-4000-8000-000000000001',
      hostname: 'h', displayName: null, lastSeenAt: new Date(NOW.getTime() - 20 * 60_000),
    };
    let served = false;
    vi.mocked(db.select).mockImplementation(() => {
      const chain = {
        from: () => chain, where: () => chain, orderBy: () => chain,
        limit: async () => { if (served) return []; served = true; return [row]; },
      };
      return chain as never;
    });
    const addBulk = vi.mocked(getOfflineQueue().addBulk);
    addBulk.mockClear();

    await processDetectOffline({ type: 'detect-offline', thresholdMinutes: 10 });

    const queued = addBulk.mock.calls.flatMap((call) => call[0] as Array<{ name: string; data: Record<string, unknown> }>)
      .filter((job) => job.name === 'mark-offline');
    expect(queued).toEqual([expect.objectContaining({
      data: expect.objectContaining({ type: 'mark-offline', deviceId: row.id, thresholdMinutes: 10 }),
    })]);
  });

  it('accepts a threshold above the minimum and a continuation cutoff from an earlier sweep', async () => {
    await expect(processDetectOffline({ type: 'detect-offline', thresholdMinutes: 10 }))
      .resolves.toMatchObject({ detected: 0 });
    await expect(processDetectOffline({
      type: 'detect-offline',
      thresholdMinutes: 5,
      sweepId: 'sweep-1',
      cutoffAt: new Date(NOW.getTime() - 6 * 60_000).toISOString(),
      cursor: '00000000-0000-4000-8000-000000000001',
    })).resolves.toMatchObject({ detected: 0 });
    expect(db.select).toHaveBeenCalledTimes(2);
  });
});
