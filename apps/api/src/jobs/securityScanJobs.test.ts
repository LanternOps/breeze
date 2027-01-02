import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { is, SQL } from 'drizzle-orm';

const { getJobMock, addMock, addBulkMock, closeMock, getRepeatableJobsMock, removeRepeatableByKeyMock, claimMock, pumpMock } = vi.hoisted(() => ({
  getJobMock: vi.fn(),
  addMock: vi.fn(),
  addBulkMock: vi.fn(),
  closeMock: vi.fn(),
  getRepeatableJobsMock: vi.fn(() => Promise.resolve([] as Array<{ name: string; key: string }>)),
  removeRepeatableByKeyMock: vi.fn(),
  claimMock: vi.fn(),
  pumpMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    getJob = getJobMock;
    add = addMock;
    addBulk = addBulkMock;
    close = closeMock;
    getRepeatableJobs = getRepeatableJobsMock;
    removeRepeatableByKey = removeRepeatableByKeyMock;
  },
  Worker: class {
    on = vi.fn();
    close = vi.fn();
    __processor: unknown;
    constructor(_name: string, processor: unknown) {
      this.__processor = processor;
    }
  },
  Job: class {},
  DelayedError: class DelayedError extends Error {},
}));

vi.mock('../db', () => ({
  withDbTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
    execute: vi.fn(),
  },
  withSystemDbAccessContext: undefined,
  withDbAccessContext: undefined,
  runOutsideDbContext: (fn: () => unknown) => fn(),
  runAfterDbContextExit: vi.fn(),
  runAfterDbContextCommit: vi.fn(),
  getCurrentDbAccessContext: () => undefined,
}));

vi.mock('../services/redis', () => ({
  getRedis: vi.fn(() => null),
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/cronDue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/cronDue')>()),
  isCronDue: vi.fn(),
}));

vi.mock('../services/featureConfigResolver', () => ({
  resolveSecurityScanSettingsForDevice: vi.fn(),
  resolveSecurityScanPolicyForDevice: vi.fn(),
  resolveAllSecurityScanScheduledDevices: vi.fn(),
  resolvePartnerTimezoneForOrg: vi.fn(),
}));

vi.mock('./securityScanClaim', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./securityScanClaim')>();
  return { ...actual, claimAndDispatchScan: (...a: unknown[]) => claimMock(...a) };
});
vi.mock('./securityScanSweepPump', () => ({ pumpSweeps: (...a: unknown[]) => pumpMock(...a) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { DelayedError } from 'bullmq';
import { db, runAfterDbContextCommit } from '../db';
import { isCronDue } from '../services/cronDue';
import { resolveAllSecurityScanScheduledDevices, resolvePartnerTimezoneForOrg } from '../services/featureConfigResolver';
import {
  buildSecurityScanPayload,
  enqueueSweepDispatches,
  enqueueSweepPump,
  initializeSecurityScanWorkers,
  processDispatchScan,
  processSchedulePolicies,
  shouldScheduleSecurityScan,
  schedulePolicyScans,
  shutdownSecurityScanWorkers,
} from './securityScanJobs';
import { SECURITY_SCAN_SETTINGS_DEFAULTS } from '@breeze/shared';

const dialect = new PgDialect();
const renderSql = (value: unknown) => (is(value, SQL) ? dialect.sqlToQuery(value).sql.toLowerCase() : '');

function chain(rows: unknown, onWhere?: (where: unknown) => void): any {
  const result: any = Promise.resolve(rows);
  for (const method of ['from', 'leftJoin', 'innerJoin', 'limit', 'for', 'returning', 'orderBy']) {
    result[method] = () => result;
  }
  result.where = (where: unknown) => {
    onWhere?.(where);
    return result;
  };
  return result;
}

/** Run the work the scheduler deferred until its transaction commits. */
async function runCommittedWork(): Promise<void> {
  for (const [, work] of vi.mocked(runAfterDbContextCommit).mock.calls) await (work as () => Promise<void>)();
}

const SCAN = '22222222-2222-4222-8222-222222222222';
const SWEEP = '33333333-3333-4333-8333-333333333333';

describe('processDispatchScan (#6263 W05: locked claim + throttle retry)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    claimMock.mockReset();
  });

  it('throttled → moveToDelayed + DelayedError, job retried (regression for the self-reuse defect)', async () => {
    // Before W05 a throttled scan called addUniqueDispatchJob from INSIDE its
    // own running job: queue.getJob(stable id) returned that same active job,
    // isReusableState('active') was true, and nothing was ever scheduled — the
    // scan sat `queued` forever. The fix re-delays the running job itself.
    claimMock.mockResolvedValue({ outcome: 'throttled', commandId: null, throttleReason: 'org cap 40' });
    getJobMock.mockResolvedValue({ getState: async () => 'active' });
    const job = { moveToDelayed: vi.fn().mockResolvedValue(undefined) };
    const before = Date.now();

    await expect(
      processDispatchScan({ type: 'dispatch-scan', scanId: SCAN, origin: 'manual' }, job as never, 'lock-token'),
    ).rejects.toBeInstanceOf(DelayedError);

    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    const [timestamp, token] = job.moveToDelayed.mock.calls[0]!;
    expect(token).toBe('lock-token');
    expect(timestamp).toBeGreaterThanOrEqual(before + 20_000);
    expect(timestamp).toBeLessThanOrEqual(Date.now() + 20_000);
    // The self-reuse path is gone: no lookup of its own job id, no add.
    expect(getJobMock).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it('a scheduled scan is retried the same way', async () => {
    claimMock.mockResolvedValue({ outcome: 'throttled', commandId: null, throttleReason: 'device cap 1' });
    const job = { moveToDelayed: vi.fn().mockResolvedValue(undefined) };
    await expect(
      processDispatchScan(
        { type: 'dispatch-scan', scanId: SCAN, origin: 'policy_scheduler', configPolicyId: SWEEP, occurrenceIso: 'x' },
        job as never,
        'tok',
      ),
    ).rejects.toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
  });

  it('without a lock token, a throttled scan is re-queued as a fresh delayed job (never dropped)', async () => {
    claimMock.mockResolvedValue({ outcome: 'throttled', commandId: null, throttleReason: 'org cap 40' });
    addMock.mockResolvedValue({ id: 'retry' });
    const result = await processDispatchScan({ type: 'dispatch-scan', scanId: SCAN, origin: 'manual' });
    expect(result.outcome).toBe('throttled');
    expect(addMock).toHaveBeenCalledTimes(1);
    const [name, data, opts] = addMock.mock.calls[0]!;
    expect(name).toBe('dispatch-scan');
    expect(data).toEqual({ type: 'dispatch-scan', scanId: SCAN, origin: 'manual' });
    expect(opts.delay).toBe(20_000);
    expect(opts.jobId).not.toBe(`security-scan-${SCAN}`);
  });

  it('a throttled sweep scan stays queued for the pump to re-admit (no delayed loop)', async () => {
    claimMock.mockResolvedValue({ outcome: 'throttled', commandId: null, throttleReason: 'device cap 1' });
    const job = { moveToDelayed: vi.fn() };
    const result = await processDispatchScan(
      { type: 'dispatch-scan', scanId: SCAN, origin: 'sweep', sweepId: SWEEP },
      job as never,
      'tok',
    );
    expect(result).toEqual({ outcome: 'throttled', commandId: null, throttleReason: 'device cap 1' });
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it('every other outcome passes straight through', async () => {
    for (const outcome of ['dispatched', 'skipped', 'failed', 'cancelled'] as const) {
      claimMock.mockResolvedValue({ outcome, commandId: outcome === 'dispatched' ? 'cmd-1' : null });
      const job = { moveToDelayed: vi.fn() };
      const result = await processDispatchScan({ type: 'dispatch-scan', scanId: SCAN, origin: 'manual' }, job as never, 'tok');
      expect(result.outcome).toBe(outcome);
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    }
  });
});

describe('sweep pump wiring (#6263 W05)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getRepeatableJobsMock.mockResolvedValue([]);
  });

  it('enqueueSweepPump adds ONE coalescing immediate job', async () => {
    await enqueueSweepPump();
    expect(addMock).toHaveBeenCalledWith(
      'pump-sweeps',
      { type: 'pump-sweeps', tickAt: expect.any(String) },
      { jobId: 'security-sweep-pump-now', removeOnComplete: true, removeOnFail: true },
    );
  });

  it('enqueueSweepDispatches uses the stable per-scan job id and reuses a live job (idempotent)', async () => {
    getJobMock.mockImplementation(async (id: string) =>
      id === `security-scan-${SCAN}` ? { getState: async () => 'waiting' } : null,
    );
    const other = '44444444-4444-4444-8444-444444444444';
    await enqueueSweepDispatches([
      { type: 'dispatch-scan', scanId: SCAN, origin: 'sweep', sweepId: SWEEP },
      { type: 'dispatch-scan', scanId: other, origin: 'sweep', sweepId: SWEEP },
    ]);
    expect(addMock).toHaveBeenCalledTimes(1);
    expect(addMock.mock.calls[0]![2]).toMatchObject({ jobId: `security-scan-${other}` });
  });

  it('enqueueSweepDispatches reports the jobs it could not add, after trying every one', async () => {
    getJobMock.mockResolvedValue(null);
    const other = '44444444-4444-4444-8444-444444444444';
    addMock.mockImplementation(async (_name: string, data: { scanId: string }) => {
      if (data.scanId === SCAN) throw new Error('redis down');
      return { id: 'ok' };
    });
    const failedJob = { type: 'dispatch-scan', scanId: SCAN, origin: 'manual' } as const;
    const outcome = await enqueueSweepDispatches([
      failedJob,
      { type: 'dispatch-scan', scanId: other, origin: 'manual' },
    ]);
    expect(addMock).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ failed: [failedJob] });
    addMock.mockReset();
  });

  it('a pump-sweeps job runs on the wall clock, not its stored tickAt (repeat jobs reuse their data)', async () => {
    const { createSecurityScanWorker } = await import('./securityScanJobs');
    // The bullmq mock's Worker keeps the processor it was constructed with.
    const created = createSecurityScanWorker() as unknown as {
      __processor?: (job: unknown, token?: string) => Promise<unknown>;
    };
    const processor = created.__processor;
    expect(processor).toBeTypeOf('function');
    pumpMock.mockResolvedValue({ skipped: false, expired: 0, finalized: 0, completed: 0, admitted: 0 });
    const before = Date.now();
    await processor!({ name: 'pump-sweeps', data: { type: 'pump-sweeps', tickAt: '2020-01-01T00:00:00.000Z' }, id: 'j' }, 'tok');
    const [now] = pumpMock.mock.calls[0]!;
    expect((now as Date).getTime()).toBeGreaterThanOrEqual(before);
  });

  it('initializeSecurityScanWorkers registers the pump-sweeps repeatable, removing a stale one first', async () => {
    getRepeatableJobsMock.mockResolvedValue([
      { name: 'pump-sweeps', key: 'stale-pump' },
      { name: 'schedule-policies', key: 'stale-policies' },
      { name: 'other', key: 'keep' },
    ]);
    await initializeSecurityScanWorkers();
    expect(removeRepeatableByKeyMock).toHaveBeenCalledWith('stale-pump');
    expect(removeRepeatableByKeyMock).toHaveBeenCalledWith('stale-policies');
    expect(removeRepeatableByKeyMock).not.toHaveBeenCalledWith('keep');
    expect(addMock).toHaveBeenCalledWith(
      'pump-sweeps',
      { type: 'pump-sweeps', tickAt: expect.any(String) },
      expect.objectContaining({ repeat: { every: 30_000 } }),
    );
    await shutdownSecurityScanWorkers();
  });
});

vi.mock('../services/scheduleLookback', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/scheduleLookback')>()),
  policyFeatureChangedAt: vi.fn(async () => new Date('2026-09-01T00:00:00.000Z')),
}));

describe('schedule-policies repeatable tick evaluates cron on the wall clock (#10031)', () => {
  // BullMQ hands every repeat of a repeatable job the data it was registered
  // with, so `scanAt` is boot time forever. Due-ness must follow the clock.
  const REGISTERED = { type: 'schedule-policies', scanAt: '2026-09-18T01:58:00.000Z' } as const;
  const entry = {
    configPolicyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    orgId: null,
    partnerId: 'pppppppp-pppp-4ppp-8ppp-pppppppppppp',
    settings: { ...SECURITY_SCAN_SETTINGS_DEFAULTS }, // cron '0 2 * * *', UTC (partner-wide)
    deviceIds: ['d1'],
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import('../services/cronDue')>('../services/cronDue');
    vi.mocked(isCronDue).mockImplementation(actual.isCronDue);
    vi.mocked(resolveAllSecurityScanScheduledDevices).mockResolvedValue([entry] as never);
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    addBulkMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(isCronDue).mockReset();
  });

  it('two ticks of the same registration across the 02:00 boundary: the second one schedules', async () => {
    const { createSecurityScanWorker } = await import('./securityScanJobs');
    const processor = (createSecurityScanWorker() as unknown as {
      __processor: (job: unknown, token?: string) => Promise<unknown>;
    }).__processor;
    const tick = () => processor({ name: 'schedule-policies', data: REGISTERED, id: 'repeat:1' }, 'tok');

    vi.setSystemTime(new Date('2026-09-18T01:59:30.000Z'));
    await expect(tick()).resolves.toEqual({ scheduledPolicies: 0, scansQueued: 0 });
    expect(vi.mocked(isCronDue).mock.calls[0]![2]).toEqual(new Date('2026-09-18T01:59:30.000Z'));
    expect(db.select).not.toHaveBeenCalled();

    vi.mocked(db.insert).mockReturnValue({ values: vi.fn().mockReturnValue(chain([{ id: SCAN }])) } as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([{ id: 'd1', orgId: 'org-1' }])) // device rows
      .mockReturnValueOnce(chain([{ count: 0 }])) // getOrgQueuedScans
      .mockReturnValueOnce(chain([])); // busy query

    vi.setSystemTime(new Date('2026-09-18T02:00:30.000Z'));
    await expect(tick()).resolves.toEqual({ scheduledPolicies: 1, scansQueued: 1 });
    expect(vi.mocked(isCronDue).mock.calls.map((call) => call[2])).toContainEqual(new Date('2026-09-18T02:00:30.000Z'));
    await runCommittedWork();
    expect(addBulkMock).toHaveBeenCalledWith([
      expect.objectContaining({
        data: expect.objectContaining({ origin: 'policy_scheduler', occurrenceIso: '2026-09-18T02:00:00.000Z' }),
      }),
    ]);
  });

  it('a tick after ten minutes without one schedules what was due in them, under its own time', async () => {
    const { createSecurityScanWorker } = await import('./securityScanJobs');
    const processor = (createSecurityScanWorker() as unknown as {
      __processor: (job: unknown, token?: string) => Promise<unknown>;
    }).__processor;
    vi.mocked(db.insert).mockReturnValue({ values: vi.fn().mockReturnValue(chain([{ id: SCAN }])) } as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([{ id: 'd1', orgId: 'org-1' }])) // device rows
      .mockReturnValueOnce(chain([{ count: 0 }])) // getOrgQueuedScans
      .mockReturnValueOnce(chain([])); // busy query
    vi.setSystemTime(new Date('2026-09-18T02:10:30.000Z'));
    await expect(processor({ name: 'schedule-policies', data: REGISTERED, id: 'repeat:1' }, 'tok'))
      .resolves.toEqual({ scheduledPolicies: 1, scansQueued: 1 });
    await runCommittedWork();
    expect(addBulkMock).toHaveBeenCalledWith([
      expect.objectContaining({ data: expect.objectContaining({ occurrenceIso: '2026-09-18T02:00:00.000Z' }) }),
    ]);
  });
});

describe('the due filter of processSchedulePolicies', () => {
  const NOW = new Date('2026-09-20T02:00:30.000Z');
  const settings = { ...SECURITY_SCAN_SETTINGS_DEFAULTS }; // 02:00 every day

  beforeEach(async () => {
    vi.clearAllMocks();
    const actual = await vi.importActual<typeof import('../services/cronDue')>('../services/cronDue');
    vi.mocked(isCronDue).mockImplementation(actual.isCronDue);
    vi.mocked(resolveAllSecurityScanScheduledDevices).mockResolvedValue([]);
  });

  afterEach(() => { vi.mocked(isCronDue).mockReset(); });

  it.each([
    ['due in UTC without a partner time zone', settings, null, true],
    ['not due in the partner time zone', settings, 'Asia/Kathmandu', false],
    ['due in the partner time zone', { ...settings, scanHour: '7', scanMinute: '45' }, 'Asia/Kathmandu', true],
    ['not due at this time', { ...settings, scanHour: '6' }, null, false],
    ['an unknown partner time zone', { ...settings, scanHour: '6' }, 'Not/A_Zone', true],
    ['a malformed schedule', { ...settings, scanHour: '99' }, null, true],
  ])('%s', async (_name, policySettings, partnerTimezone, expected) => {
    await processSchedulePolicies(NOW);
    const couldBeDue = vi.mocked(resolveAllSecurityScanScheduledDevices).mock.calls[0]![0]!;
    expect(couldBeDue({ configPolicyId: 'p', settings: policySettings as typeof settings, partnerTimezone })).toBe(expected);
  });

  it('asks for the minutes of that policy, the late ones too', async () => {
    const late = new Date('2026-09-20T02:10:30.000Z');
    await processSchedulePolicies(late, (id) => (id === 'owed' ? [late, NOW] : [late]));
    const couldBeDue = vi.mocked(resolveAllSecurityScanScheduledDevices).mock.calls[0]![0]!;
    expect(couldBeDue({ configPolicyId: 'owed', settings, partnerTimezone: null })).toBe(true);
    expect(couldBeDue({ configPolicyId: 'other', settings, partnerTimezone: null })).toBe(false);
  });

  it('fails the run when the policies cannot be read', async () => {
    vi.mocked(resolveAllSecurityScanScheduledDevices).mockRejectedValue(new Error('read failed'));
    await expect(processSchedulePolicies(NOW)).rejects.toThrow('read failed');
  });
});

describe('schedule-policies tick skips a schedule that cannot be evaluated', () => {
  const entry = (n: number) => ({
    configPolicyId: `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${n}`,
    orgId: `org-${n}`,
    partnerId: null,
    settings: { ...SECURITY_SCAN_SETTINGS_DEFAULTS },
    deviceIds: [`d${n}`],
  });
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-20T02:00:30.000Z'));
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const actual = await vi.importActual<typeof import('../services/cronDue')>('../services/cronDue');
    vi.mocked(isCronDue).mockImplementation(actual.isCronDue);
    vi.mocked(resolveAllSecurityScanScheduledDevices).mockResolvedValue([entry(1), entry(2), entry(3)] as never);
    // The policy's clock is its organization's partner time zone.
    vi.mocked(resolvePartnerTimezoneForOrg).mockImplementation(async (orgId) => (orgId === 'org-2' ? 'Not/A_Zone' : 'UTC'));
    addBulkMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    error.mockRestore();
    vi.mocked(isCronDue).mockReset();
    vi.mocked(resolvePartnerTimezoneForOrg).mockReset();
  });

  it('runs a policy in UTC when the partner time zone is unknown, and names it once a day', async () => {
    const { createSecurityScanWorker } = await import('./securityScanJobs');
    const processor = (createSecurityScanWorker() as unknown as {
      __processor: (job: unknown, token?: string) => Promise<unknown>;
    }).__processor;
    const tick = async () => {
      const values = vi.fn((rows: Array<{ deviceId: string }>) => chain(rows.map((row) => ({ id: `scan-${row.deviceId}` }))));
      vi.mocked(db.insert).mockReset().mockReturnValue({ values } as any);
      const select = vi.mocked(db.select).mockReset();
      for (const n of [1, 2, 3]) {
        select
          .mockReturnValueOnce(chain([{ id: `d${n}`, orgId: `org-${n}` }])) // device rows
          .mockReturnValueOnce(chain([{ count: 0 }])) // getOrgQueuedScans
          .mockReturnValueOnce(chain([])); // busy query
      }
      const result = await processor({ name: 'schedule-policies', data: { type: 'schedule-policies', scanAt: '2026-09-20T01:58:00.000Z' }, id: 'repeat:1' }, 'tok');
      return { result, deviceIds: values.mock.calls.flatMap(([rows]) => rows.map((row) => row.deviceId)) };
    };

    expect(await tick()).toEqual({ result: { scheduledPolicies: 3, scansQueued: 3 }, deviceIds: ['d1', 'd2', 'd3'] });
    await tick();

    const lines = error.mock.calls.map((call: unknown) => JSON.stringify(call));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(entry(2).configPolicyId);
    expect(lines[0]).toContain('security_scan_policy');
    expect(lines[0]).toContain("the time zone in the partner's settings is not known (unknown_partner_time_zone); the schedule runs in UTC");
    expect(lines[0]).not.toContain('Not/A_Zone');
  });
});

describe('scheduler predicates exclude queued sweep scans (#6263 W05-2)', () => {
  const entry = {
    configPolicyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    orgId: null,
    partnerId: 'pppppppp-pppp-4ppp-8ppp-pppppppppppp',
    settings: { ...SECURITY_SCAN_SETTINGS_DEFAULTS },
    deviceIds: ['d1'],
  };

  it('queued sweep scans excluded from getOrgQueuedScans and from the whole busy predicate, including the started_at >= occurrence branch', async () => {
    const wheres: string[] = [];
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset().mockReturnValue({ values: vi.fn().mockReturnValue(chain([])) } as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([{ id: 'd1', orgId: 'org-1' }]))
      .mockReturnValueOnce(chain([{ count: 0 }], (w) => wheres.push(renderSql(w))))
      .mockReturnValueOnce(chain([{ deviceId: 'd1' }], (w) => wheres.push(renderSql(w))));

    await schedulePolicyScans(entry as any, new Date('2026-09-18T02:00:00Z'));

    const [backpressure, busy] = wheres;
    expect(backpressure).toContain('"security_scans"."status" = $');
    expect(backpressure).toContain('"security_scans"."sweep_id" is null');
    // The exclusion wraps the WHOLE busy predicate: a sweep row inserted with
    // started_at = now() must not block this cron minute either.
    expect(busy).toMatch(
      /not \("security_scans"\."sweep_id" is not null and "security_scans"\."status" = 'queued'\) and \("security_scans"\."status" in \('queued','running'\) or "security_scans"\."started_at" >= \$\d+\)/,
    );
  });
});

describe('scheduled scans leave macOS out until #10375 closes', () => {
  const NOW = new Date('2026-09-18T02:00:00Z');
  const baseEntry = {
    configPolicyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    orgId: null,
    partnerId: 'pppppppp-pppp-4ppp-8ppp-pppppppppppp',
    settings: { ...SECURITY_SCAN_SETTINGS_DEFAULTS },
  };
  let insertedValues: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    insertedValues = vi.fn((rows: Array<{ deviceId: string }>) =>
      chain(rows.map((r) => ({ id: `scan-${r.deviceId}` }))),
    );
    vi.mocked(db.insert).mockReset().mockReturnValue({ values: insertedValues } as any);
    addBulkMock.mockResolvedValue(undefined);
  });

  const insertedDeviceIds = () =>
    (insertedValues.mock.calls[0]![0] as Array<{ deviceId: string }>).map((r) => r.deviceId);

  it('a policy spanning Windows, Linux and macOS enqueues only the non-macOS devices', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([
        { id: 'd-win', orgId: 'org-1', osType: 'windows' },
        { id: 'd-mac', orgId: 'org-1', osType: 'macos' },
        { id: 'd-lin', orgId: 'org-1', osType: 'linux' },
      ]))
      .mockReturnValueOnce(chain([{ count: 0 }])) // getOrgQueuedScans
      .mockReturnValueOnce(chain([])); // busy query

    await expect(
      schedulePolicyScans({ ...baseEntry, deviceIds: ['d-win', 'd-mac', 'd-lin'] } as any, NOW),
    ).resolves.toBe(2);

    expect(insertedDeviceIds()).toEqual(['d-win', 'd-lin']);
    await runCommittedWork();
    expect(addBulkMock.mock.calls[0]![0]).toHaveLength(2);
  });

  it('a macOS-only policy enqueues nothing, does not error, and spends no further queries', async () => {
    vi.mocked(db.select).mockReturnValueOnce(chain([
      { id: 'd-mac-1', orgId: 'org-1', osType: 'macos' },
      { id: 'd-mac-2', orgId: 'org-2', osType: 'macos' },
    ]));

    await expect(
      schedulePolicyScans({ ...baseEntry, deviceIds: ['d-mac-1', 'd-mac-2'] } as any, NOW),
    ).resolves.toBe(0);

    expect(db.select).toHaveBeenCalledTimes(1);
    expect(db.insert).not.toHaveBeenCalled();
    expect(addBulkMock).not.toHaveBeenCalled();
  });

  it('keys on OS, not agent version: the newest macOS agent is still skipped, an old Windows agent is not', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([
        { id: 'd-win-old', orgId: 'org-1', osType: 'windows', agentVersion: '0.1.0' },
        { id: 'd-mac-new', orgId: 'org-1', osType: 'macos', agentVersion: '99.0.0' },
      ]))
      .mockReturnValueOnce(chain([{ count: 0 }]))
      .mockReturnValueOnce(chain([]));

    await schedulePolicyScans({ ...baseEntry, deviceIds: ['d-win-old', 'd-mac-new'] } as any, NOW);

    expect(insertedDeviceIds()).toEqual(['d-win-old']);
    // The projection is the real proof: no version is even read for this decision.
    const projection = vi.mocked(db.select).mock.calls[0]![0] as unknown as Record<string, unknown>;
    expect(Object.keys(projection)).toContain('osType');
    expect(Object.keys(projection)).not.toContain('agentVersion');
  });

  describe('per-tick skipped count', () => {
    const REGISTERED = { type: 'schedule-policies', scanAt: '2026-09-18T01:58:00.000Z' } as const;
    let debugSpy: ReturnType<typeof vi.spyOn>;

    const tick = async () => {
      const { createSecurityScanWorker } = await import('./securityScanJobs');
      const processor = (createSecurityScanWorker() as unknown as {
        __processor: (job: unknown, token?: string) => Promise<unknown>;
      }).__processor;
      return processor({ name: 'schedule-policies', data: REGISTERED, id: 'repeat:1' }, 'tok');
    };

    beforeEach(() => {
      debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
      vi.mocked(isCronDue).mockReturnValue(true);
    });

    afterEach(() => {
      debugSpy.mockRestore();
      vi.mocked(isCronDue).mockReset();
    });

    it('logs once per tick with the distinct device count across every due policy', async () => {
      vi.mocked(resolveAllSecurityScanScheduledDevices).mockResolvedValue([
        { ...baseEntry, deviceIds: ['d-mac-1', 'd-mac-2'] },
        { ...baseEntry, deviceIds: ['d-mac-2'] }, // same Mac under a second policy
      ] as never);
      vi.mocked(db.select)
        .mockReturnValueOnce(chain([
          { id: 'd-mac-1', orgId: 'org-1', osType: 'macos' },
          { id: 'd-mac-2', orgId: 'org-1', osType: 'macos' },
        ]))
        .mockReturnValueOnce(chain([{ id: 'd-mac-2', orgId: 'org-1', osType: 'macos' }]));

      await expect(tick()).resolves.toEqual({ scheduledPolicies: 0, scansQueued: 0 });

      expect(debugSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy.mock.calls[0]![0]).toContain('skipped 2 macOS device(s)');
    });

    it('stays quiet on a tick that skipped nothing', async () => {
      vi.mocked(resolveAllSecurityScanScheduledDevices).mockResolvedValue([
        { ...baseEntry, deviceIds: ['d-win'] },
      ] as never);
      vi.mocked(db.select)
        .mockReturnValueOnce(chain([{ id: 'd-win', orgId: 'org-1', osType: 'windows' }]))
        .mockReturnValueOnce(chain([{ count: 0 }]))
        .mockReturnValueOnce(chain([]));

      await expect(tick()).resolves.toEqual({ scheduledPolicies: 1, scansQueued: 1 });

      expect(debugSpy).not.toHaveBeenCalled();
    });
  });
});

describe('shouldScheduleSecurityScan', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is false when scheduling is off', () => {
    expect(shouldScheduleSecurityScan(
      { ...SECURITY_SCAN_SETTINGS_DEFAULTS, scheduledScans: false },
      'UTC',
      new Date('2026-09-18T02:00:00Z'),
    )).toBe(false);
    expect(isCronDue).not.toHaveBeenCalled();
  });

  it('delegates to isCronDue with the five-field cron and timezone', () => {
    vi.mocked(isCronDue).mockReturnValue(true);
    const settings = { ...SECURITY_SCAN_SETTINGS_DEFAULTS, scanMinute: '0', scanHour: '2' };
    expect(shouldScheduleSecurityScan(settings, 'America/New_York', new Date('2026-09-18T06:00:00Z'))).toBe(true);
    expect(isCronDue).toHaveBeenCalledWith('0 2 * * *', 'America/New_York', new Date('2026-09-18T06:00:00Z'));
  });
});

describe('schedulePolicyScans', () => {
  const entry = {
    configPolicyId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    orgId: null,
    partnerId: 'pppppppp-pppp-4ppp-8ppp-pppppppppppp',
    settings: { ...SECURITY_SCAN_SETTINGS_DEFAULTS },
    deviceIds: ['d1', 'd2'],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    vi.mocked(db.insert).mockReset();
    addBulkMock.mockResolvedValue(undefined);
  });

  it('creates one scan row per device, each taking the DEVICE org, not the policy org', async () => {
    const insertValuesMock = vi.fn().mockReturnValue(chain([{ id: 'scan-d1' }, { id: 'scan-d2' }]));
    vi.mocked(db.insert).mockReturnValue({ values: insertValuesMock } as any);

    vi.mocked(db.select)
      .mockReturnValueOnce(chain([{ id: 'd1', orgId: 'org-of-d1' }, { id: 'd2', orgId: 'org-of-d2' }])) // device rows
      .mockReturnValueOnce(chain([{ count: 0 }])) // getOrgQueuedScans org-of-d1
      .mockReturnValueOnce(chain([{ count: 0 }])) // getOrgQueuedScans org-of-d2
      .mockReturnValueOnce(chain([])); // busy query

    const created = await schedulePolicyScans(entry as any, new Date('2026-09-18T02:00:00Z'));

    expect(created).toBe(2);
    await (vi.mocked(runAfterDbContextCommit).mock.calls[0]![1] as () => Promise<void>)();
    expect(insertValuesMock).toHaveBeenCalledWith([
      expect.objectContaining({ deviceId: 'd1', orgId: 'org-of-d1', initiatedBy: null }),
      expect.objectContaining({ deviceId: 'd2', orgId: 'org-of-d2', initiatedBy: null }),
    ]);
    expect(addBulkMock).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'dispatch-scan',
        data: expect.objectContaining({ origin: 'policy_scheduler', occurrenceIso: '2026-09-18T02:00:00.000Z' }),
      }),
      expect.objectContaining({
        name: 'dispatch-scan',
        data: expect.objectContaining({ origin: 'policy_scheduler', occurrenceIso: '2026-09-18T02:00:00.000Z' }),
      }),
    ]);
  });

  it('adds the dispatch jobs only after the scheduler transaction commits, and every row carries a queue expiry', async () => {
    const insertValuesMock = vi.fn().mockReturnValue(chain([{ id: 'scan-d1' }]));
    vi.mocked(db.insert).mockReturnValue({ values: insertValuesMock } as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([{ id: 'd1', orgId: 'org-1' }]))
      .mockReturnValueOnce(chain([{ count: 0 }]))
      .mockReturnValueOnce(chain([]));
    const now = new Date('2026-09-18T02:00:00Z');

    expect(await schedulePolicyScans({ ...entry, deviceIds: ['d1'] } as any, now)).toBe(1);

    // Nothing reaches Redis while the rows are uncommitted.
    expect(addBulkMock).not.toHaveBeenCalled();
    expect(runAfterDbContextCommit).toHaveBeenCalledTimes(1);
    const [row] = insertValuesMock.mock.calls[0]![0] as Array<{ queueExpiresAt: Date }>;
    expect(row!.queueExpiresAt).toEqual(new Date(now.getTime() + 24 * 60 * 60_000));

    const work = vi.mocked(runAfterDbContextCommit).mock.calls[0]![1] as () => Promise<void>;
    await work();
    expect(addBulkMock).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'dispatch-scan', opts: expect.objectContaining({ jobId: 'security-scan-scan-d1' }) }),
    ]);
  });

  it('a failed post-commit add is reported, not thrown: the pump re-admits rows that carry a queue expiry', async () => {
    const insertValuesMock = vi.fn().mockReturnValue(chain([{ id: 'scan-d1' }]));
    vi.mocked(db.insert).mockReturnValue({ values: insertValuesMock } as any);
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([{ id: 'd1', orgId: 'org-1' }]))
      .mockReturnValueOnce(chain([{ count: 0 }]))
      .mockReturnValueOnce(chain([]));
    addBulkMock.mockRejectedValueOnce(new Error('redis down'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await schedulePolicyScans({ ...entry, deviceIds: ['d1'] } as any, new Date('2026-09-18T02:00:00Z'));
    const work = vi.mocked(runAfterDbContextCommit).mock.calls[0]![1] as () => Promise<void>;
    await expect(work()).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('skips a device that already has a queued or running scan', async () => {
    const insertValuesMock = vi.fn().mockReturnValue(chain([]));
    vi.mocked(db.insert).mockReturnValue({ values: insertValuesMock } as any);

    vi.mocked(db.select)
      .mockReturnValueOnce(chain([{ id: 'd1', orgId: 'org-of-d1' }]))
      .mockReturnValueOnce(chain([{ count: 0 }]))
      .mockReturnValueOnce(chain([{ deviceId: 'd1' }])); // busy: d1 already running

    const created = await schedulePolicyScans(
      { ...entry, deviceIds: ['d1'] } as any,
      new Date('2026-09-18T02:00:00Z'),
    );
    expect(created).toBe(0);
    expect(insertValuesMock).not.toHaveBeenCalled();
  });

  it('skips backpressured orgs but still schedules the rest', async () => {
    const insertValuesMock = vi.fn().mockReturnValue(chain([{ id: 'scan-d2' }]));
    vi.mocked(db.insert).mockReturnValue({ values: insertValuesMock } as any);

    vi.mocked(db.select)
      .mockReturnValueOnce(chain([{ id: 'd1', orgId: 'org-a' }, { id: 'd2', orgId: 'org-b' }]))
      .mockReturnValueOnce(chain([{ count: 500 }])) // org-a backpressured
      .mockReturnValueOnce(chain([{ count: 0 }])) // org-b admitted
      .mockReturnValueOnce(chain([])); // busy query

    const created = await schedulePolicyScans(entry as any, new Date('2026-09-18T02:00:00Z'));
    expect(created).toBe(1);
    expect(insertValuesMock).toHaveBeenCalledWith([
      expect.objectContaining({ deviceId: 'd2', orgId: 'org-b' }),
    ]);
  });

  it('returns 0 without touching the DB when the entry has no devices', async () => {
    const created = await schedulePolicyScans({ ...entry, deviceIds: [] } as any, new Date());
    expect(created).toBe(0);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('buildSecurityScanPayload ruleSets (#6263 W03, W02 C1)', () => {
  const settings = { ...SECURITY_SCAN_SETTINGS_DEFAULTS, ruleSetIds: ['aaaaaaaa-0000-4000-8000-00000000000a'] };

  it('emits no ruleSets key when there are no refs, so the W01 payload shape is unchanged', () => {
    const withoutRefs = buildSecurityScanPayload('scan-1', 'quick', settings);
    const emptyRefs = buildSecurityScanPayload('scan-1', 'quick', settings, undefined, []);
    expect(withoutRefs).toEqual(emptyRefs);
    expect(Object.keys(withoutRefs).sort()).toEqual([
      'autoQuarantine', 'exclusions', 'maxFileSizeMb', 'scanRecordId', 'scanType', 'timeoutMinutes', 'triggerDefender',
    ]);
  });

  it('emits each ref with exactly the four C1 keys', () => {
    const ref = { id: 'a', version: 1, sha256: 'f'.repeat(64), url: '/api/v1/agents/x/yara/rule-sets/a/1', extra: 'nope' };
    const payload = buildSecurityScanPayload('scan-1', 'quick', settings, undefined, [ref as never]);
    expect(payload.ruleSets).toEqual([{ id: 'a', version: 1, sha256: 'f'.repeat(64), url: '/api/v1/agents/x/yara/rule-sets/a/1' }]);
  });
});
