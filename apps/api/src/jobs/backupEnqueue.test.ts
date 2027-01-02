import { beforeEach, describe, expect, it, vi } from 'vitest';

const { addMock, closeMock, getJobMock } = vi.hoisted(() => ({
  addMock: vi.fn(),
  closeMock: vi.fn(),
  getJobMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = addMock;
    close = closeMock;
    getJob = getJobMock;
  }
}));

vi.mock('../services/redis', () => ({
  getRedisConnection: vi.fn(() => ({})),
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
  isBullMQAvailable: vi.fn(() => true),
}));

const { dbSelectMock } = vi.hoisted(() => ({ dbSelectMock: vi.fn() }));
const contexts = vi.hoisted(() => ({held: false}));
vi.mock('../db', () => ({
  withSystemDbAccessContext: async (fn: () => unknown) => {
    contexts.held = true;
    try { return await fn(); } finally { contexts.held = false; }
  },
  db: { select: dbSelectMock },
  assertOutsideHeldDbContext: vi.fn(),
}));
vi.mock('../db/schema', () => ({ backupJobs: {}, backupConfigs: { id: 'id', orgId: 'orgId', approvalGeneration: 'approvalGeneration' } }));

import type { z } from 'zod';
import {
  closeBackupQueue,
  enqueueBackupCatchUpDispatch,
  enqueueBackupDispatch,
  enqueueBackupDispatchCapabilityWait,
  buildBackupResultsJob,
  enqueueStoredBackupResult,
  removeQueuedBackupDispatch,
} from './backupEnqueue';
import { backupProcessResultSchema } from './queueSchemas';

describe('backup enqueue helpers', () => {
  beforeEach(async () => {
    addMock.mockReset();
    closeMock.mockReset();
    dbSelectMock.mockReset();
    addMock.mockResolvedValue({ id: 'queue-job-1' });
    dbSelectMock.mockReturnValue({
      from: () => ({ where: () => ({ limit: () => Promise.resolve([{ approvalGeneration: 4 }]) }) }),
    });
    await closeBackupQueue();
  });

  const monitorDispatch = () => enqueueBackupDispatch('job', 'cfg', 'org', 'device', undefined, {seedSeriesId: 'series'});

  it('moves a retained failed seed dispatch back to waiting once, preserving its original payload', async () => {
    let state = 'failed';
    const retry = vi.fn(async () => { state = 'waiting'; });
    getJobMock.mockResolvedValue({getState: async () => state, retry});
    await monitorDispatch();
    await monitorDispatch();
    expect(getJobMock).toHaveBeenCalledWith('backup-dispatch-job');
    expect(retry).toHaveBeenCalledExactlyOnceWith('failed', {resetAttemptsStarted: true, resetAttemptsMade: true});
    expect(addMock).not.toHaveBeenCalled();
  });

  it.each(['failed', 'unknown'])('propagates a retry error for a %s dispatch', async state => {
    const getState = vi.fn().mockResolvedValueOnce('failed').mockResolvedValueOnce(state);
    getJobMock.mockResolvedValue({getState, retry: vi.fn().mockRejectedValue(new Error('retry failed'))});
    await expect(monitorDispatch()).rejects.toThrow('retry failed');
  });

  it.each(['waiting', 'active', 'completed', 'paused', 'delayed', 'prioritized', 'waiting-children'])(
    'accepts a concurrent recovery to %s', async state => {
      const getState = vi.fn().mockResolvedValueOnce('failed').mockResolvedValueOnce(state);
      const retry = vi.fn().mockRejectedValue(new Error('already moved'));
      getJobMock.mockResolvedValue({getState, retry});
      await expect(monitorDispatch()).resolves.toBe('backup-dispatch-job');
      expect(retry).toHaveBeenCalledOnce();
      expect(addMock).not.toHaveBeenCalled();
    });

  it('leaves a failed seed dispatch alone if the job has since left the pending selection', async () => {
    const retry = vi.fn();
    getJobMock.mockResolvedValue({getState: async () => 'failed', retry});
    dbSelectMock.mockReturnValueOnce({from: () => ({where: () => ({limit: async () => []})})});
    await monitorDispatch();
    expect(retry).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  it('does not retry or replace a live dispatch', async () => {
    const retry = vi.fn();
    getJobMock.mockResolvedValue({getState: async () => 'active', retry});
    await monitorDispatch();
    expect(retry).not.toHaveBeenCalled();
    expect(addMock).not.toHaveBeenCalled();
  });

  describe('missed-schedule catch-up (#11013)', () => {
    const ROW = {
      jobId: '11111111-1111-4111-8111-111111111111',
      configId: '22222222-2222-4222-8222-222222222222',
      orgId: '33333333-3333-4333-8333-333333333333',
      deviceId: '44444444-4444-4444-8444-444444444444',
      catchUpUntil: new Date('2026-11-05T01:00:00.000Z'),
      configGeneration: 7,
    };

    it('carries the window on a scheduled dispatch', async () => {
      const duringRead = vi.fn();
      const duringAdd = vi.fn();
      dbSelectMock.mockImplementationOnce(() => {
        duringRead(contexts.held);
        return { from: () => ({ where: () => ({ limit: () => [{ approvalGeneration: 4 }] }) }) };
      });
      addMock.mockImplementationOnce(async () => {
        duringAdd(contexts.held);
        return {id: 'dispatch'};
      });
      await enqueueBackupDispatch(ROW.jobId, ROW.configId, ROW.orgId, ROW.deviceId, undefined, {
        catchUpUntil: ROW.catchUpUntil.toISOString(),
      });

      expect(duringRead).toHaveBeenCalledWith(true);
      expect(duringAdd).toHaveBeenCalledWith(false);
      expect(addMock.mock.calls[0]?.[1]).toMatchObject({ catchUpUntil: ROW.catchUpUntil.toISOString() });
      expect(addMock.mock.calls[0]?.[1]).not.toHaveProperty('catchUpDispatch');
    });

    it('queues the reconnect dispatch under one stable id that frees as soon as it finishes', async () => {
      await enqueueBackupCatchUpDispatch(ROW);

      const [name, payload, options] = addMock.mock.calls[0] as [string, Record<string, unknown>, Record<string, unknown>];
      expect(name).toBe('dispatch-backup');
      expect(payload).toMatchObject({
        jobId: ROW.jobId,
        catchUpDispatch: true,
        catchUpUntil: ROW.catchUpUntil.toISOString(),
        // The generation stamped when the job started waiting, never a fresh
        // read: that would bless an edit made while it waited (contract §3).
        configGeneration: 7,
      });
      expect(dbSelectMock).not.toHaveBeenCalled();
      // A second connect while this one is queued dedupes on the id; a retained
      // finished job would silently swallow the connect after a later flap.
      expect(options).toMatchObject({
        jobId: `backup-dispatch-${ROW.jobId}-catch-up`,
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      });
      expect(options.delay).toBeGreaterThan(0);
    });

    it('lets a cancellation find the queued reconnect dispatch', async () => {
      const remove = vi.fn(async () => undefined);
      getJobMock.mockImplementation(async (id: string) => (
        id === `backup-dispatch-${ROW.jobId}-catch-up`
          ? { getState: async () => 'delayed', remove }
          : null
      ));

      await expect(removeQueuedBackupDispatch(ROW.jobId)).resolves.toBe(true);
      expect(remove).toHaveBeenCalledTimes(1);
    });
  });

  it('uses a stable BullMQ job id for backup dispatch', async () => {
    await enqueueBackupDispatch('job-123', 'cfg-1', 'org-1', 'dev-1');

    expect(addMock).toHaveBeenCalledWith(
      'dispatch-backup',
      expect.objectContaining({ jobId: 'job-123' }),
      expect.objectContaining({ jobId: 'backup-dispatch-job-123' }),
    );
  });

  it('snapshots the config approval_generation onto the dispatch payload (site-ceiling gate contract §3)', async () => {
    await enqueueBackupDispatch('job-123', 'cfg-1', 'org-1', 'dev-1');

    expect(addMock).toHaveBeenCalledWith(
      'dispatch-backup',
      expect.objectContaining({ configId: 'cfg-1', configGeneration: 4 }),
      expect.anything(),
    );
  });

  describe('a stored result', () => {
    const ID = 'backup-result-job-123';
    const holds = (result: string | null) => dbSelectMock.mockReturnValue({
      from: () => ({ where: () => ({ limit: async () => [{ orgId: 'org-1', deviceId: 'dev-1', result, tries: 1 }] }) }),
    });
    beforeEach(() => { getJobMock.mockReset(); });

    it('is queued as the entry of v0.134.0, once per job', async () => {
      holds('{"status":"completed","snapshotId":"snap-1"}');
      await enqueueStoredBackupResult('job-123');
      expect(addMock).toHaveBeenCalledExactlyOnceWith(
        'process-results',
        {
          type: 'process-results', jobId: 'job-123', orgId: 'org-1', deviceId: 'dev-1', dispatchExpectationVerified: true,
          result: { status: 'completed', snapshotId: 'snap-1' }, meta: expect.objectContaining({ actorType: 'agent' }),
        },
        {
          jobId: ID, attempts: 3, backoff: { type: 'exponential', delay: 1000 }, removeOnComplete: { count: 50 }, removeOnFail: { count: 100 },
        },
      );
    });

    it('is not read while the queue has its entry in hand', async () => {
      getJobMock.mockResolvedValue({ getState: async () => 'waiting' });
      await enqueueStoredBackupResult('job-123');
      expect(dbSelectMock).not.toHaveBeenCalled();
      expect(addMock).not.toHaveBeenCalled();
    });

    it('is not queued when it was recorded meanwhile', async () => {
      holds(null);
      await enqueueStoredBackupResult('job-123');
      expect(addMock).not.toHaveBeenCalled();
    });

    it.each(['{"status":', '{"status":""}'])('goes by its id when it does not fit the entry: %s', async (result) => {
      holds(result);
      await enqueueStoredBackupResult('job-123');
      expect(addMock).toHaveBeenCalledExactlyOnceWith(
        'record-backup-result', { type: 'record-backup-result', jobId: 'job-123' }, expect.objectContaining({ jobId: ID }),
      );
    });
  });

  it('rejects malformed backup result payloads', () => {
    expect(() => buildBackupResultsJob('job-123', 'org-1', 'dev-1', { status: '' })).toThrow();
  });

  // #4137: dispatch-backup is NOT idempotent — Phase 3 of processDispatchBackup
  // INSERTs a fresh `backup_jobs` child row per extra target on every run, so a
  // BullMQ retry after a Phase-4/5 failure leaves the previous attempt's
  // children orphaned at status='running' forever. It must be a one-shot.
  it('enqueues dispatch-backup with attempts:1 and no backoff (non-idempotent one-shot, #4137)', async () => {
    await enqueueBackupDispatch('job-123', 'cfg-1', 'org-1', 'dev-1');

    const opts = addMock.mock.calls[0]![2] as Record<string, unknown>;
    expect(opts.attempts).toBe(1);
    expect(opts.backoff).toBeUndefined();
  });

  // D18 W01 (#5429/§3.1): baseSnapshotId/formatVersion/backupIdentity must
  // survive the buildBackupResultsJob -> backupQueueJobDataSchema.parse round
  // trip -- both backupSnapshotSummarySchema (queueSchemas.ts) and
  // ProcessResultsResult.snapshot (backupEnqueue.ts) were widened to declare
  // them; a regression here would silently strip/reject the lineage fields
  // before backupWorker.ts's process-results handler ever sees them.
  it('round-trips baseSnapshotId/formatVersion/backupIdentity through buildBackupResultsJob', async () => {
    const payload = buildBackupResultsJob('job-1', 'org-1', 'device-1', {
      status: 'completed',
      snapshotId: 'snap-1',
      snapshot: { id: 'snap-1', baseSnapshotId: 'snap-0', formatVersion: 2, backupIdentity: 's3::e::b' },
    });

    expect(payload.result.snapshot?.baseSnapshotId).toBe('snap-0');
    expect(payload.result.snapshot?.formatVersion).toBe(2);
    expect(payload.result.snapshot?.backupIdentity).toBe('s3::e::b');
  });
});

describe('waiting for a device to report its backup helper protocols', () => {
  const DATA = {
    type: 'dispatch-backup' as const, jobId: 'job-123', configId: 'cfg-1', orgId: 'org-1', deviceId: 'dev-1', configGeneration: 7,
  };
  const SINCE = '2026-09-29T10:00:00.000Z';

  beforeEach(async () => {
    addMock.mockReset();
    getJobMock.mockReset();
    dbSelectMock.mockReset();
    addMock.mockResolvedValue({ id: 'queue-job-1' });
    await closeBackupQueue();
  });

  it('re-queues the same dispatch, delayed, under a fresh id per check, without re-reading the config generation', async () => {
    await enqueueBackupDispatchCapabilityWait(DATA, { attempt: 3, since: SINCE }, 15_000);

    expect(dbSelectMock).not.toHaveBeenCalled();
    expect(addMock).toHaveBeenCalledWith(
      'dispatch-backup',
      expect.objectContaining({
        jobId: 'job-123', configGeneration: 7, capabilityWaitAttempt: 3, capabilityWaitSince: SINCE,
      }),
      expect.objectContaining({ jobId: 'backup-dispatch-job-123-capability-wait-3', delay: 15_000, attempts: 1 }),
    );
  });

  it('cancelling a waiting backup removes whichever check is queued', async () => {
    const remove = vi.fn();
    getJobMock.mockImplementation(async (id: string) =>
      id === 'backup-dispatch-job-123-capability-wait-4' ? { getState: async () => 'delayed', remove } : undefined);

    await expect(removeQueuedBackupDispatch('job-123')).resolves.toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('still removes a dispatch that never waited', async () => {
    const remove = vi.fn();
    getJobMock.mockImplementation(async (id: string) =>
      id === 'backup-dispatch-job-123' ? { getState: async () => 'waiting', remove } : undefined);

    await expect(removeQueuedBackupDispatch('job-123')).resolves.toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

// #7466: the backup helper's Hyper-V export always sends a `warning` key, set to
// the warning list joined with newlines — so a clean run reports `warning: ""`.
// The ingress schema (routes/backup/resultSchemas.ts) accepts that, but the
// strict queue schema declares `warning` as a non-empty optional string, so the
// enqueue threw and every clean worker-dispatched Hyper-V backup ended `failed`
// with no snapshot. A blank optional string means "not reported" and must be
// treated as absent at the queue handoff, where helpers already in the field
// are covered without an agent release.
describe('buildBackupResultsJob blank optional strings (#7466)', () => {
  // Shaped exactly like agentWs.ts builds it from a clean Hyper-V export.
  const cleanHypervResult = (warning: string) => ({
    status: 'completed',
    snapshotId: 'hyperv-accounting-vm-20260929',
    filesBackedUp: 3,
    bytesBackedUp: 4096,
    warning,
    backupType: 'application' as const,
    metadata: {
      backupKind: 'hyperv_export',
      vmName: 'Accounting VM',
      consistencyType: 'application',
      warnings: [],
    },
    snapshot: {
      id: 'hyperv-accounting-vm-20260929',
      timestamp: '2026-09-29T12:00:00Z',
      size: 4096,
      files: [{
        sourcePath: 'Accounting VM/Virtual Hard Disks/disk.vhdx',
        backupPath: 'snapshots/hyperv-accounting-vm-20260929/files/Accounting VM/Virtual Hard Disks/disk.vhdx',
        size: 4096,
        modTime: '2026-09-29T11:59:00Z',
      }],
    },
  });

  const resultOf = (reported: Parameters<typeof buildBackupResultsJob>[3]): Record<string, unknown> =>
    buildBackupResultsJob('job-1', 'org-1', 'dev-1', reported).result;

  it('takes a clean Hyper-V result whose helper reported warning: ""', () => {
    const result = resultOf(cleanHypervResult(''));
    expect(result).not.toHaveProperty('warning');
    expect(result.status).toBe('completed');
    expect(result.snapshotId).toBe('hyperv-accounting-vm-20260929');
    expect((result.snapshot as { id: string }).id).toBe('hyperv-accounting-vm-20260929');
  });

  it('treats a whitespace-only warning as absent', () => {
    expect(resultOf(cleanHypervResult(' \n\t'))).not.toHaveProperty('warning');
  });

  it('keeps a real warning verbatim', () => {
    const warning = 'free-space preflight skipped: access denied\nVM was running; exported a checkpoint';
    expect(resultOf(cleanHypervResult(warning)).warning).toBe(warning);
  });

  it('does not mutate the caller\'s result object', () => {
    const input = cleanHypervResult('');
    resultOf(input);

    expect(input).toHaveProperty('warning', '');
  });

  // The server-derived outer status is required, not optional: a blank one is
  // a server bug and must still be refused loudly, not normalised away.
  it('still rejects a blank required status', () => {
    expect(() => resultOf({ ...cleanHypervResult(''), status: '' })).toThrow();
  });

  // Completeness: EVERY optional non-empty-string field on the strict queue
  // schema gets the same treatment, discovered from the schema itself, so a
  // field added later with `z.string().min(1).optional()` cannot reintroduce
  // this failure for a helper that reports it blank.
  it('treats a blank value as absent for every optional non-empty-string field of the queue schema', () => {
    const shape = backupProcessResultSchema.shape as Record<string, z.ZodType>;
    const optionalNonEmptyStringKeys = Object.keys(shape).filter((key) => {
      const field = shape[key]!;
      return field.safeParse(undefined).success
        && field.safeParse('x').success
        && !field.safeParse('').success;
    });
    // Sanity-check the probe so this cannot pass as an empty loop.
    expect(optionalNonEmptyStringKeys).toEqual(expect.arrayContaining(['warning', 'error', 'agentStatus', 'snapshotId']));

    for (const key of optionalNonEmptyStringKeys) {
      for (const blank of ['', '   ']) {
        expect(resultOf({ status: 'completed', [key]: blank }), `${key}: ${JSON.stringify(blank)}`).not.toHaveProperty(key);
      }
    }
  });
});
