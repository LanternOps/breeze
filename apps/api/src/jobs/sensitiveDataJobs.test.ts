import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getJobMock, addMock, closeMock } = vi.hoisted(() => ({
  getJobMock: vi.fn(),
  addMock: vi.fn(),
  closeMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    getJob = getJobMock;
    add = addMock;
    close = closeMock;
  },
  Worker: class {
    __processor: unknown;
    constructor(_name: string, processor: unknown) {
      this.__processor = processor;
    }
  },
  Job: class {},
}));

// Tracks open system contexts (a transaction each in production): the depth
// now, and a running count so a test can tell one context from the next.
const { dbCtx } = vi.hoisted(() => ({ dbCtx: { depth: 0, opened: 0 } }));

vi.mock('../db', () => ({
  withDbTransaction: vi.fn((fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
    dbCtx.depth++;
    dbCtx.opened++;
    try { return await fn(); } finally { dbCtx.depth--; }
  }),
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => {
    const saved = dbCtx.depth;
    dbCtx.depth = 0;
    try { return await fn(); } finally { dbCtx.depth = saved; }
  }),
  runAfterDbContextCommit: vi.fn(),
}));

vi.mock('../db/schema', () => ({
  deviceCommands: {},
  devices: {},
  organizations: {},
  sensitiveDataPolicies: {},
  sensitiveDataScans: {},
}));

vi.mock('../services/redis', () => ({
  getRedis: vi.fn(() => null),
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

vi.mock('../services/commandQueue', () => ({
  CommandTypes: {
    SENSITIVE_DATA_SCAN: 'sensitive_data_scan',
  },
  queueCommandForExecution: vi.fn(),
}));

vi.mock('../services/dispatchDeviceCommand', () => ({
  dispatchDeviceCommand: vi.fn(),
}));

vi.mock('../services/sensitiveDataPolicyAuthority', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/sensitiveDataPolicyAuthority')>();
  return { ...actual, resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext: vi.fn() };
});

vi.mock('../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
}));

vi.mock('../services/cronDue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/cronDue')>()),
  isCronDue: vi.fn(),
}));

import { db, runAfterDbContextCommit } from '../db';
import { queueCommandForExecution } from '../services/commandQueue';
import { dispatchDeviceCommand } from '../services/dispatchDeviceCommand';
import { resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext } from '../services/sensitiveDataPolicyAuthority';
import { writeAuditEvent } from '../services/auditEvents';
import { isCronDue } from '../services/cronDue';
import {
  createSensitiveDataWorker,
  enqueueSensitiveDataScan,
  processDispatchScan,
  shouldSchedulePolicy,
  shutdownSensitiveDataWorkers,
} from './sensitiveDataJobs';

describe('shouldSchedulePolicy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns false for disabled or manual schedules', () => {
    const now = new Date('2026-02-26T12:00:00.000Z');
    expect(shouldSchedulePolicy({ enabled: false, type: 'interval', intervalMinutes: 15 }, now)).toBe(false);
    expect(shouldSchedulePolicy({ enabled: true, type: 'manual' }, now)).toBe(false);
  });

  it('handles interval schedules with and without lastRunAt', () => {
    const now = new Date('2026-02-26T12:00:00.000Z');
    expect(shouldSchedulePolicy({ enabled: true, type: 'interval', intervalMinutes: 15 }, now)).toBe(true);
    expect(shouldSchedulePolicy({
      enabled: true,
      type: 'interval',
      intervalMinutes: 15,
      lastRunAt: '2026-02-26T11:40:00.000Z'
    }, now)).toBe(true);
    expect(shouldSchedulePolicy({
      enabled: true,
      type: 'interval',
      intervalMinutes: 15,
      lastRunAt: '2026-02-26T11:50:30.000Z'
    }, now)).toBe(false);
  });

  it('evaluates cron schedules and avoids same-minute duplicates', () => {
    const now = new Date('2026-02-26T12:00:00.000Z');
    vi.mocked(isCronDue).mockReturnValue(true);

    expect(shouldSchedulePolicy({
      enabled: true,
      type: 'cron',
      cron: '*/5 * * * *',
      timezone: 'UTC'
    }, now)).toBe(true);
    expect(isCronDue).toHaveBeenCalledTimes(1);

    expect(shouldSchedulePolicy({
      enabled: true,
      type: 'cron',
      cron: '*/5 * * * *',
      timezone: 'UTC',
      lastRunAt: '2026-02-26T12:00:25.000Z'
    }, now)).toBe(false);
    expect(isCronDue).toHaveBeenCalledTimes(1);
  });

  it('does not run for its own minute when a later run has already been', () => {
    vi.mocked(isCronDue).mockReturnValue(true);
    const schedule = { enabled: true, type: 'cron', cron: '0 12 * * *', timezone: 'UTC' };
    const now = new Date('2026-02-26T12:00:05.000Z');
    expect(shouldSchedulePolicy({ ...schedule, lastRunAt: '2026-02-26T12:01:03.000Z' }, now)).toBe(false);
    expect(shouldSchedulePolicy({ ...schedule, lastRunAt: '2026-02-26T11:59:59.000Z' }, now)).toBe(true);
  });

  describe('for minutes that no run answered', () => {
    const now = new Date('2026-02-26T12:07:20.000Z');
    const minutes = Array.from({ length: 16 }, (_, n) => new Date(Date.parse('2026-02-26T12:07:00.000Z') - n * 60_000));
    const changedAt = new Date('2026-02-01T00:00:00.000Z');
    const schedule = { enabled: true, type: 'cron', cron: '0 12 * * *', timezone: 'UTC' };
    beforeEach(() => {
      vi.mocked(isCronDue).mockImplementation((_cron, _zone, at) => at?.toISOString().slice(11, 16) === '12:00');
    });

    it('catches up an occurrence once', () => {
      expect(shouldSchedulePolicy(schedule, now, { minutes, changedAt })).toBe(true);
      expect(shouldSchedulePolicy({ ...schedule, lastRunAt: '2026-02-26T12:06:00.000Z' }, now, { minutes, changedAt })).toBe(false);
    });

    it('does not for a policy that changed after it, or outside the minutes', () => {
      expect(shouldSchedulePolicy(schedule, now, { minutes, changedAt: new Date('2026-02-26T12:05:00.000Z') })).toBe(false);
      expect(shouldSchedulePolicy(schedule, now, { minutes: minutes.slice(0, 3), changedAt })).toBe(false);
      expect(shouldSchedulePolicy(schedule, now)).toBe(false);
    });
  });
});

describe('schedule-policies repeatable tick evaluates schedules on the wall clock (#10031)', () => {
  // BullMQ hands every repeat of a repeatable job the data it was registered
  // with, so `scanAt` is boot time forever. Due-ness must follow the clock.
  const REGISTERED = { type: 'schedule-policies', scanAt: '2026-09-18T01:58:00.000Z' } as const;
  const policy = {
    id: 'policy-1',
    orgId: 'org-1',
    partnerId: null,
    isActive: true,
    schedule: { enabled: true, type: 'cron', cron: '0 2 * * *', timezone: 'UTC' },
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import('../services/cronDue')>('../services/cronDue');
    vi.mocked(isCronDue).mockImplementation(actual.isCronDue);
    const policyRows: any = Promise.resolve([policy]);
    policyRows.from = () => policyRows;
    policyRows.where = () => policyRows;
    vi.mocked(db.select).mockReset().mockReturnValue(policyRows);
    // The occurrence claim re-checks under its own lock; null = lost the claim.
    vi.mocked(db.transaction).mockReset().mockResolvedValue(null as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(isCronDue).mockReset();
  });

  it('two ticks of the same registration across the 02:00 boundary: the second one claims the occurrence', async () => {
    const processor = (createSensitiveDataWorker() as unknown as {
      __processor: (job: unknown) => Promise<unknown>;
    }).__processor;
    const tick = () => processor({ name: 'schedule-policies', data: REGISTERED, id: 'repeat:1' });

    vi.setSystemTime(new Date('2026-09-18T01:59:30.000Z'));
    await tick();
    expect(vi.mocked(isCronDue).mock.calls[0]![2]).toEqual(new Date('2026-09-18T01:59:30.000Z'));
    expect(db.transaction).not.toHaveBeenCalled();

    vi.setSystemTime(new Date('2026-09-18T02:00:30.000Z'));
    await tick();
    expect(vi.mocked(isCronDue).mock.calls[1]![2]).toEqual(new Date('2026-09-18T02:00:30.000Z'));
    expect(db.transaction).toHaveBeenCalledTimes(1);
  });
});

describe('the schedule-policies tick skips a schedule that cannot be evaluated', () => {
  const policy = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    orgId: 'org-1',
    partnerId: null,
    isActive: true,
    schedule: { enabled: true, type: 'cron', cron: '0 2 * * *', timezone: 'UTC', ...over },
  });
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-20T02:00:30.000Z'));
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const actual = await vi.importActual<typeof import('../services/cronDue')>('../services/cronDue');
    vi.mocked(isCronDue).mockImplementation(actual.isCronDue);
    vi.mocked(db.transaction).mockReset().mockResolvedValue(null as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    error.mockRestore();
    vi.mocked(isCronDue).mockReset();
  });

  it('claims the due policies; one that cannot be evaluated is skipped and named once a day', async () => {
    const list: any = Promise.resolve([
      policy('policy-a'),
      policy('policy-b', { timezone: 'Not/A_Zone' }),
      policy('policy-no-cron', { cron: undefined }),
      policy('policy-devices', { type: 'interval', intervalMinutes: 5, deviceIds: ['11111111-1111-4111-8111-111111111111', 'laptop'] }),
      policy('policy-off', { timezone: 'Not/A_Zone', enabled: false }),
      policy('policy-c'),
    ]);
    list.from = () => list;
    list.where = () => list;
    vi.mocked(db.select).mockReset().mockReturnValue(list);
    const processor = (createSensitiveDataWorker() as unknown as {
      __processor: (job: unknown) => Promise<unknown>;
    }).__processor;
    const tick = () => processor({ name: 'schedule-policies', data: { type: 'schedule-policies', scanAt: '2026-09-20T01:58:00.000Z' }, id: 'repeat:1' });

    await tick();
    // One occurrence claim for each of the two policies that are due.
    expect(db.transaction).toHaveBeenCalledTimes(2);

    await tick();
    const lines = error.mock.calls.map((call: unknown) => JSON.stringify(call));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('policy-b');
    expect(lines[0]).toContain('sensitive_data_policy');
    expect(lines[1]).toContain('policy-no-cron');
    expect(lines[2]).toContain('policy-devices');
    expect(lines[2]).toContain('malformed_schedule');
    expect(lines.join()).not.toContain('Not/A_Zone');
  });
});

describe('the schedule-policies tick evaluates schedules at the time it started', () => {
  const policy = {
    id: 'policy-1',
    orgId: 'org-1',
    partnerId: null,
    isActive: true,
    schedule: { enabled: true, type: 'cron', cron: '0 2 * * *', timezone: 'UTC' },
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import('../services/cronDue')>('../services/cronDue');
    vi.mocked(isCronDue).mockImplementation(actual.isCronDue);
    const policyRows: any = Promise.resolve([policy]);
    policyRows.from = () => policyRows;
    policyRows.where = () => policyRows;
    vi.mocked(db.select).mockReset().mockReturnValue(policyRows);
    vi.mocked(db.transaction).mockReset().mockResolvedValue(null as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(isCronDue).mockReset();
    vi.mocked(db.execute).mockReset();
  });

  it('a tick whose expiry pass runs past the minute still claims the minute it started in', async () => {
    vi.setSystemTime(new Date('2026-09-18T02:00:57.000Z'));
    // The expiry pass takes several seconds.
    vi.mocked(db.execute).mockReset().mockImplementation((async () => {
      vi.setSystemTime(new Date('2026-09-18T02:01:03.000Z'));
      return [];
    }) as never);
    const processor = (createSensitiveDataWorker() as unknown as {
      __processor: (job: unknown) => Promise<unknown>;
    }).__processor;

    await processor({ name: 'schedule-policies', data: { type: 'schedule-policies', scanAt: '2026-09-18T01:00:00.000Z' }, id: 'repeat:1' });

    expect(vi.mocked(isCronDue).mock.calls[0]![2]).toEqual(new Date('2026-09-18T02:00:57.000Z'));
    expect(db.transaction).toHaveBeenCalledTimes(1);
  });
});

describe('a malformed schedule-policies job', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.execute).mockReset().mockResolvedValue([] as never);
  });

  it.each([
    ['an unknown type', { type: 'bogus' }],
    ['the dispatch type', { type: 'dispatch-scan', scanId: '00000000-0000-4000-8000-000000000001' }],
  ])('is refused before any scan row is changed (%s)', async (_label, data) => {
    const processor = (createSensitiveDataWorker() as unknown as {
      __processor: (job: unknown) => Promise<unknown>;
    }).__processor;

    await expect(processor({ name: 'schedule-policies', data, id: 'bad-1' })).rejects.toThrow();

    expect(db.execute).not.toHaveBeenCalled();
  });
});

describe('the schedule-policies tick runs the queue-expiry reaper', () => {
  /** The literal SQL text of a drizzle `sql` template, params left out. */
  function sqlText(query: unknown): string {
    const chunks = (query as { queryChunks?: unknown[] }).queryChunks ?? [];
    return chunks
      .map((chunk) => (chunk && typeof chunk === 'object' && Array.isArray((chunk as { value?: unknown }).value)
        ? ((chunk as { value: string[] }).value).join('')
        : ''))
      .join('');
  }

  beforeEach(() => {
    vi.clearAllMocks();
    const noPolicies: any = Promise.resolve([]);
    noPolicies.from = () => noPolicies;
    noPolicies.where = () => noPolicies;
    vi.mocked(db.select).mockReset().mockReturnValue(noPolicies);
    vi.mocked(db.execute).mockReset().mockResolvedValue([] as never);
  });

  it('a tick with no due policy still fails the scans queued past the expiry', async () => {
    const processor = (createSensitiveDataWorker() as unknown as {
      __processor: (job: unknown) => Promise<unknown>;
    }).__processor;
    await processor({ name: 'schedule-policies', data: { type: 'schedule-policies', scanAt: new Date().toISOString() }, id: 'repeat:1' });

    const reaperCalls = vi.mocked(db.execute).mock.calls
      .map(([query]) => sqlText(query))
      .filter((text) => text.includes('UPDATE sensitive_data_scans') && text.includes("status = 'queued'"));
    expect(reaperCalls).toHaveLength(1);
    expect(reaperCalls[0]).toContain("'queue_expired'");
  });

  it('fails the backlog in bounded batches, each committed in its own context before the scheduling one', async () => {
    const seen: Array<{ kind: 'expire' | 'policies'; depth: number; context: number }> = [];
    const fullBatch = Array.from({ length: 1000 }, (_, i) => ({ id: `scan-${i}` }));
    vi.mocked(db.execute).mockReset()
      .mockImplementationOnce((async () => { seen.push({ kind: 'expire', depth: dbCtx.depth, context: dbCtx.opened }); return fullBatch; }) as never)
      .mockImplementationOnce((async () => { seen.push({ kind: 'expire', depth: dbCtx.depth, context: dbCtx.opened }); return [{ id: 'scan-last' }]; }) as never)
      .mockResolvedValue([] as never);
    const noPolicies: any = Promise.resolve([]);
    noPolicies.from = () => noPolicies;
    noPolicies.where = () => {
      seen.push({ kind: 'policies', depth: dbCtx.depth, context: dbCtx.opened });
      return noPolicies;
    };
    vi.mocked(db.select).mockReset().mockReturnValue(noPolicies);

    const processor = (createSensitiveDataWorker() as unknown as {
      __processor: (job: unknown) => Promise<unknown>;
    }).__processor;
    await processor({ name: 'schedule-policies', data: { type: 'schedule-policies', scanAt: new Date().toISOString() }, id: 'repeat:1' });

    const reaperCalls = vi.mocked(db.execute).mock.calls
      .map(([query]) => sqlText(query))
      .filter((text) => text.includes('UPDATE sensitive_data_scans'));
    // A full batch is followed by another; a short one ends the pass.
    expect(reaperCalls).toHaveLength(2);
    for (const text of reaperCalls) {
      expect(text).toContain('LIMIT');
      expect(text).toContain('SKIP LOCKED');
    }
    expect(seen.map((s) => s.kind)).toEqual(['expire', 'expire', 'policies']);
    // Each batch in a context of its own, never nested in another; the
    // scheduling read in a later one.
    expect(seen.every((s) => s.depth === 1)).toBe(true);
    expect(new Set(seen.map((s) => s.context)).size).toBe(3);
  });
});

describe('enqueueSensitiveDataScan', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getJobMock.mockResolvedValue(null);
    addMock.mockResolvedValue({ id: 'queue-job-1' });
    await shutdownSensitiveDataWorkers();
  });

  it('uses a stable BullMQ job id for scan dispatch', async () => {
    await enqueueSensitiveDataScan('scan-123');

    expect(addMock).toHaveBeenCalledWith(
      'dispatch-scan',
      { type: 'dispatch-scan', scanId: 'scan-123', origin: 'manual' },
      expect.objectContaining({ jobId: 'sensitive-scan-scan-123' }),
    );
  });

  it('reuses an active scan dispatch job for the same scan id', async () => {
    getJobMock.mockResolvedValue({
      id: 'existing-job',
      getState: vi.fn().mockResolvedValue('delayed'),
    });

    const result = await enqueueSensitiveDataScan('scan-123');

    expect(addMock).not.toHaveBeenCalled();
    expect(result.jobId).toBe('existing-job');
  });

  it('reports that it added no job when a pending dispatch job is reused', async () => {
    getJobMock.mockResolvedValue({
      id: 'existing-job',
      getState: vi.fn().mockResolvedValue('waiting'),
    });

    const result = await enqueueSensitiveDataScan('scan-123');

    expect(result).toEqual({ jobId: 'existing-job', added: false });
  });

  it('reports that it added a job when no pending dispatch job exists', async () => {
    const result = await enqueueSensitiveDataScan('scan-123');

    expect(result).toEqual({ jobId: 'queue-job-1', added: true });
  });
});


describe('processDispatchScan manual ownership fence', () => {
  const setMock = vi.fn();
  const scan = {
    id: 'scan-1', orgId: 'org-1', deviceId: 'device-1', deviceOrgId: 'org-1',
    deviceSiteId: 'site-1', devicePartnerId: 'partner-1',
    status: 'queued', policyAuthorityGeneration: null, policyId: null,
    requestedBy: 'user-1', startedAt: null, createdAt: new Date(),
    summary: { request: { detectionClasses: ['credential'] } },
  };

  const forCalls: unknown[][] = [];
  function chain(rows: unknown): any {
    const result: any = Promise.resolve(rows);
    for (const method of ['from', 'leftJoin', 'innerJoin', 'where', 'limit', 'returning']) {
      result[method] = () => result;
    }
    result.for = (...args: unknown[]) => { forCalls.push(args); return result; };
    return result;
  }
  /** The device as the manual branch's locked re-read sees it. */
  const lockedDevice = { orgId: 'org-1', siteId: 'site-1', partnerId: 'partner-1' };

  beforeEach(() => {
    vi.clearAllMocks();
    forCalls.length = 0;
    // The default answer serves both the locked device re-read and the
    // running-scan / pending-command counts.
    vi.mocked(db.select).mockReset().mockReturnValue(chain([{ count: 0, ...lockedDevice }]));
    setMock.mockImplementation(() => chain([{ id: scan.id }]));
    vi.mocked(db.update).mockReturnValue({ set: setMock } as any);
    vi.mocked(db.execute).mockResolvedValue([] as never);
    vi.mocked(dispatchDeviceCommand).mockResolvedValue({
      ok: true, command: { id: 'cmd-1', status: 'pending' }, delivery: 'queued_live', deliverBy: null,
    } as any);
    vi.mocked(resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext).mockResolvedValue({ siteIds: null } as any);
  });

  it('fails a manual scan after an org move without dispatching', async () => {
    vi.mocked(db.select).mockReturnValueOnce(chain([{ ...scan, deviceOrgId: 'org-2' }]));

    expect(await processDispatchScan({ type: 'dispatch-scan', scanId: scan.id, origin: 'manual' }))
      .toEqual({ dispatched: false, commandId: null });
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      summary: expect.objectContaining({ dispatch: expect.objectContaining({ error: 'device_org_changed' }) }),
    }));
    expect(writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: scan.orgId, result: 'failure', errorMessage: 'device_org_changed',
    }));
  });

  it('records an org move caught by the final queue fence', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([scan]))
      .mockReturnValueOnce(chain([lockedDevice]))
      .mockReturnValueOnce(chain([{ count: 0 }]))
      .mockReturnValueOnce(chain([{ count: 0 }]))
      .mockReturnValueOnce(chain([{ count: 0 }]))
      .mockReturnValueOnce(chain([{ orgId: 'org-2' }]));
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: false, code: 'device_not_found', error: 'Device not found',
    } as any);

    expect(await processDispatchScan({ type: 'dispatch-scan', scanId: scan.id, origin: 'manual' }))
      .toEqual({ dispatched: false, commandId: null });
    expect(setMock).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'failed',
      summary: expect.objectContaining({ dispatch: expect.objectContaining({ error: 'device_org_changed' }) }),
    }));
    expect(writeAuditEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: scan.orgId, result: 'failure', errorMessage: 'device_org_changed',
    }));
  });

  it('dispatches an unchanged manual scan with the deciding organization fence', async () => {
    vi.mocked(db.select).mockReturnValueOnce(chain([scan]));

    expect(await processDispatchScan({ type: 'dispatch-scan', scanId: scan.id, origin: 'manual' }))
      .toEqual({ dispatched: true, commandId: 'cmd-1' });
    expect(dispatchDeviceCommand).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: scan.deviceId,
      type: 'sensitive_data_scan',
      payload: expect.objectContaining({ scanId: scan.id }),
      expectedOrgId: scan.orgId,
      userId: scan.requestedBy,
      requesterSession: true,
    }));
  });

  it('persists the command inside the transaction and pushes it to the agent only after commit', async () => {
    const deliver = vi.fn().mockResolvedValue({ ok: true });
    vi.mocked(dispatchDeviceCommand).mockResolvedValueOnce({
      ok: true, command: { id: 'cmd-1', status: 'pending' }, delivery: 'queued_live', deliverBy: null, deliver,
    } as any);
    vi.mocked(db.select).mockReturnValueOnce(chain([scan]));

    expect(await processDispatchScan({ type: 'dispatch-scan', scanId: scan.id, origin: 'manual' }))
      .toEqual({ dispatched: true, commandId: 'cmd-1' });
    expect(dispatchDeviceCommand).toHaveBeenCalledWith(expect.objectContaining({ deferDelivery: true }));
    expect(queueCommandForExecution).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(runAfterDbContextCommit).toHaveBeenCalledTimes(1);
    await (vi.mocked(runAfterDbContextCommit).mock.calls[0]![1] as () => Promise<unknown>)();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('re-checks the requester live: one who no longer holds devices:execute gets no command', async () => {
    vi.mocked(db.select).mockReturnValueOnce(chain([scan]));
    vi.mocked(resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext).mockResolvedValueOnce(null);

    expect(await processDispatchScan({ type: 'dispatch-scan', scanId: scan.id, origin: 'manual' }))
      .toEqual({ dispatched: false, commandId: null });
    expect(resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext)
      .toHaveBeenCalledWith({ orgId: scan.orgId, partnerId: null }, scan.requestedBy);
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      summary: expect.objectContaining({ dispatch: expect.objectContaining({ error: 'requester_authority_revoked' }) }),
    }));
  });

  it("re-checks the requester's site: a device outside their current sites gets no command", async () => {
    vi.mocked(db.select).mockReturnValueOnce(chain([scan]));
    vi.mocked(resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext)
      .mockResolvedValueOnce({ siteIds: ['site-2'] } as any);

    expect(await processDispatchScan({ type: 'dispatch-scan', scanId: scan.id, origin: 'manual' }))
      .toEqual({ dispatched: false, commandId: null });
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      summary: expect.objectContaining({ dispatch: expect.objectContaining({ error: 'requester_out_of_scope' }) }),
    }));
  });

  it("checks the requester against the device's site read under lock, not the scan row's join", async () => {
    // The scan row's join saw site-1; the device moved to site-2 before the lock.
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([scan]))
      .mockReturnValueOnce(chain([{ ...lockedDevice, siteId: 'site-2' }]));
    vi.mocked(resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext)
      .mockResolvedValueOnce({ siteIds: ['site-1'] } as any);

    expect(await processDispatchScan({ type: 'dispatch-scan', scanId: scan.id, origin: 'manual' }))
      .toEqual({ dispatched: false, commandId: null });
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      summary: expect.objectContaining({ dispatch: expect.objectContaining({ error: 'requester_out_of_scope' }) }),
    }));
    // The re-read locks the device row.
    expect(forCalls).toContainEqual(['update', expect.objectContaining({ of: expect.anything() })]);
    expect(forCalls.length).toBeGreaterThanOrEqual(2);
  });

  it("refuses a manual scan whose device's organization changed after the scan row was read", async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([scan]))
      .mockReturnValueOnce(chain([{ ...lockedDevice, orgId: 'org-2' }]));

    expect(await processDispatchScan({ type: 'dispatch-scan', scanId: scan.id, origin: 'manual' }))
      .toEqual({ dispatched: false, commandId: null });
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      summary: expect.objectContaining({ dispatch: expect.objectContaining({ error: 'device_org_changed' }) }),
    }));
  });

  it('a manual scan with no requester left on the row gets no command', async () => {
    vi.mocked(db.select).mockReturnValueOnce(chain([{ ...scan, requestedBy: null }]));
    vi.mocked(resolveLegacyPrincipalExecuteAuthorityInCurrentSystemContext).mockResolvedValueOnce(null);

    expect(await processDispatchScan({ type: 'dispatch-scan', scanId: scan.id, origin: 'manual' }))
      .toEqual({ dispatched: false, commandId: null });
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
  });

  it('a throttled scan inside its queue expiry is requeued (one delayed job)', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([scan]))
      .mockReturnValueOnce(chain([lockedDevice]))
      .mockReturnValueOnce(chain([{ count: 40 }])); // org cap reached
    addMock.mockResolvedValue({ id: 'retry' });

    expect(await processDispatchScan({ type: 'dispatch-scan', scanId: scan.id, origin: 'manual' }))
      .toEqual({ dispatched: false, commandId: null });
    expect(addMock).toHaveBeenCalledTimes(1);
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
  });

  it('a throttled scan past its queue expiry is failed instead of requeued', async () => {
    const old = new Date(Date.now() - 25 * 60 * 60_000);
    vi.mocked(db.select)
      .mockReturnValueOnce(chain([{ ...scan, createdAt: old }]))
      .mockReturnValueOnce(chain([{ count: 40 }]));
    // Past its queue expiry the scan is failed before the device is read.

    expect(await processDispatchScan({ type: 'dispatch-scan', scanId: scan.id, origin: 'manual' }))
      .toEqual({ dispatched: false, commandId: null });
    expect(addMock).not.toHaveBeenCalled();
    expect(dispatchDeviceCommand).not.toHaveBeenCalled();
    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      summary: expect.objectContaining({ dispatch: expect.objectContaining({ error: 'queue_expired' }) }),
    }));
  });
});
