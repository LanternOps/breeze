import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const { selectMock, updateMock, enqueueBackupDispatchMock, authDbContexts } = vi.hoisted(() => ({
  selectMock: vi.fn(),
  updateMock: vi.fn(),
  enqueueBackupDispatchMock: vi.fn(),
  // #6597: models withAuthDbAccessContext as a fresh transaction that COMMITS
  // when its callback resolves. `stack` is the currently-open contexts,
  // `committed` the ids whose callback has finished.
  authDbContexts: { seq: 0, stack: [] as number[], committed: new Set<number>() },
}));

const SITE_A = '11111111-1111-4111-8111-111111111111';
const SITE_B = '22222222-2222-4222-8222-222222222222';
let permissionsState: any;

function makeSelectChain(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'where', 'leftJoin', 'innerJoin', 'orderBy', 'groupBy']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.limit = vi.fn(() => Promise.resolve(resolvedValue));
  chain.then = (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve(resolvedValue).then(onFulfilled, onRejected);
  chain.catch = (onRejected: (reason: unknown) => unknown) =>
    Promise.resolve(resolvedValue).catch(onRejected);
  chain.finally = (onFinally: () => void) =>
    Promise.resolve(resolvedValue).finally(onFinally);
  return chain;
}

vi.mock('../../db', () => ({
  db: {
    select: (...args: unknown[]) => selectMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
  },
  runOutsideDbContext: vi.fn(async (fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: any, fn: any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: any) => fn()),
  SYSTEM_DB_ACCESS_CONTEXT: { scope: 'system', orgId: null, accessibleOrgIds: null },
}));

vi.mock('../../db/schema', () => ({
  patchPolicies: {},
  backupSnapshotIdReservations: {},
  backupJobs: {
    seedResult: 'backup_jobs.seed_result',
    configId: 'backupJobs.configId',
    featureLinkId: 'backupJobs.featureLinkId',
    backupMode: 'backupJobs.backupMode',
    catchUpUntil: 'backupJobs.catchUpUntil',
    id: 'backupJobs.id',
    orgId: 'backupJobs.orgId',
    deviceId: 'backupJobs.deviceId',
    status: 'backupJobs.status',
    completedAt: 'backupJobs.completedAt',
    updatedAt: 'backupJobs.updatedAt',
    errorLog: 'backupJobs.errorLog',
    createdAt: 'backupJobs.createdAt',
  },
  backupConfigs: {
    id: 'backupConfigs.id',
    name: 'backupConfigs.name',
  },
  backupStorageSessions: {
    jobId: 'backup_storage_sessions.job_id',
    scope: 'backup_storage_sessions.scope',
    resumedAt: 'backup_storage_sessions.resumed_at',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
    status: 'devices.status',
    displayName: 'devices.displayName',
    hostname: 'devices.hostname',
  },
  alertRules: {},
  securityPolicies: {},
  automationPolicies: {},
  maintenanceWindows: {},
  softwarePolicies: {},
  sensitiveDataPolicies: {},
  peripheralPolicies: {},
  discoveredAssetTypeEnum: { enumValues: ['workstation', 'server', 'printer', 'unknown'] },
}));

vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: unknown) => table,
  and: (...conditions: unknown[]) => ({ op: 'and', conditions }),
  eq: (column: unknown, value: unknown) => ({ op: 'eq', column, value }),
  desc: (value: unknown) => ({ op: 'desc', value }),
  gte: (column: unknown, value: unknown) => ({ op: 'gte', column, value }),
  lte: (column: unknown, value: unknown) => ({ op: 'lte', column, value }),
  inArray: (column: unknown, values: unknown[]) => ({ op: 'inArray', column, values }),
  isNotNull: (column: unknown) => ({ op: 'isNotNull', column }),
  isNull: (column: unknown) => ({ op: 'isNull', column }),
  gt: (column: unknown, value: unknown) => ({ op: 'gt', column, value }),
  max: (column: unknown) => ({ op: 'max', column }),
  sql: Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => ({ op: 'sql', strings, values }),
    { join: (values: unknown[]) => values }
  ),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((_c: any, next: any) => next()),
  requireScope: vi.fn(() => (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  withAuthDbAccessContext: vi.fn(async (_auth: any, fn: any) => {
    const id = ++authDbContexts.seq;
    authDbContexts.stack.push(id);
    try {
      return await fn();
    } finally {
      authDbContexts.stack.pop();
      authDbContexts.committed.add(id);
    }
  }),
}));

vi.mock('../../services/auditEvents', () => ({
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
  writeRouteAudit: vi.fn(),
}));

vi.mock('../../services/backupJobCreation', async (importActual) => ({
  ...(await importActual<typeof import('../../services/backupJobCreation')>()),
  createManualBackupJobIfIdle: vi.fn(),
  deviceHelperQueues: vi.fn().mockResolvedValue(true),
}));

const { policyOfLinkMock } = vi.hoisted(() => ({ policyOfLinkMock: vi.fn(async (): Promise<unknown> => null) }));
vi.mock('./readablePolicies', () => ({ readablePolicyOfFeatureLink: policyOfLinkMock }));

const { readOpenSeedSelectionsMock } = vi.hoisted(() => ({ readOpenSeedSelectionsMock: vi.fn() }));
vi.mock('../../services/backupSeedContinuation', () => ({ readOpenSeedSelections: readOpenSeedSelectionsMock }));

vi.mock('../../services/featureConfigResolver', () => ({
  resolveBackupConfigForDevice: vi.fn(),
  resolveAllBackupAssignedDevices: vi.fn(),
}));

vi.mock('../../jobs/backupWorker', () => ({
  enqueueBackupDispatch: (...args: unknown[]) => enqueueBackupDispatchMock(...(args as [])),
}));

const { removeQueuedBackupDispatchMock, queueBackupStopCommandMock } = vi.hoisted(() => ({
  removeQueuedBackupDispatchMock: vi.fn(),
  queueBackupStopCommandMock: vi.fn(),
}));

vi.mock('../../jobs/backupEnqueue', () => ({
  removeQueuedBackupDispatch: removeQueuedBackupDispatchMock,
}));

vi.mock('../../services/commandQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/commandQueue')>()),
  queueBackupStopCommand: queueBackupStopCommandMock,
}));

vi.mock('../../services/backupMetrics', () => ({
  recordBackupDispatchFailure: vi.fn(),
}));

import { createManualBackupJobIfIdle } from '../../services/backupJobCreation';
import { resolveAllBackupAssignedDevices, resolveBackupConfigForDevice } from '../../services/featureConfigResolver';
import { jobsRoutes } from './jobs';
import { writeRouteAudit } from '../../services/auditEvents';
import { tenantReads, tenantStateByDevice } from '../../__tests__/tenantWorkFixture';

const JOB_ID = '33333333-3333-4333-8333-333333333333';
const SEED_JOB_ID = '44444444-4444-4444-8444-444444444444';
const RUNNING_JOB_ID = '55555555-5555-4555-8555-555555555555';
const OUTSIDE_JOB_ID = '66666666-6666-4666-8666-666666666666';
const DEVICE_ID = '77777777-7777-4777-8777-777777777777';

describe('backup jobs routes', () => {
  let app: Hono;

  it.each([
    ['GET', '/jobs/0c1fc9b7-', 'id'],
    ['POST', '/jobs/0c1fc9b7-/cancel', 'id'],
    ['POST', '/jobs/run/0c1fc9b7-', 'deviceId'],
  ])('rejects a malformed path ID on %s %s', async (method, path, field) => {
    const res = await app.request(path, { method, headers: { Authorization: 'Bearer token' } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: expect.any(String),
      details: { formErrors: [], fieldErrors: { [field]: [expect.any(String)] } },
    });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    selectMock.mockImplementation(() => makeSelectChain([]));
    permissionsState = undefined;
    updateMock.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    } as any);
    enqueueBackupDispatchMock.mockResolvedValue(undefined);
    app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth', {
        principal: { kind: 'user_session' },
        user: { id: 'user-1', email: 'test@example.com', name: 'Test User', isPlatformAdmin: false },
        scope: 'organization',
        orgId: 'org-a',
        partnerId: null,
        accessibleOrgIds: ['org-a'],
        canAccessOrg: (candidateOrgId: string) => candidateOrgId === 'org-a',
        orgCondition: () => undefined,
        token: { sub: 'user-1', scope: 'organization' } as any,
      });
      if (permissionsState) {
        c.set('permissions', permissionsState);
      }
      await next();
    });
    app.route('/', jobsRoutes);
  });

  // #7947 W8a moved the cancel body into services/backupJobCancel.ts; the row
  // route keeps its responses.
  describe('POST /jobs/:id/cancel responses', () => {
    const job = (status: string) => ({
      id: JOB_ID,
      orgId: 'org-a',
      deviceId: 'device-1',
      status,
      catchUpUntil: null,
      createdAt: new Date('2026-11-04T05:00:00Z'),
      updatedAt: new Date('2026-11-04T05:00:00Z'),
    });
    const wireUpdate = (rows: unknown[]) => {
      updateMock.mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(rows) }),
        }),
      } as any);
    };

    it('404 for a job not in the organization', async () => {
      selectMock.mockReturnValueOnce(makeSelectChain([]));
      const res = await app.request(`/jobs/${JOB_ID}/cancel`, { method: 'POST' });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Job not found' });
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('403 when the device is in a site the user cannot reach', async () => {
      permissionsState = { allowedSiteIds: [SITE_A] };
      selectMock
        .mockReturnValueOnce(makeSelectChain([job('running')]))
        .mockReturnValueOnce(makeSelectChain([{ siteId: SITE_B }]));
      const res = await app.request(`/jobs/${JOB_ID}/cancel`, { method: 'POST' });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Access to this site denied' });
      expect(updateMock).not.toHaveBeenCalled();
    });

    it.each(['completed', 'cancelled'])('409 for a %s job', async (status) => {
      selectMock.mockReturnValueOnce(makeSelectChain([job(status)]));
      const res = await app.request(`/jobs/${JOB_ID}/cancel`, { method: 'POST' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Job is not cancelable' });
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('409 when the job finished between the read and the update', async () => {
      selectMock.mockReturnValueOnce(makeSelectChain([job('running')]));
      wireUpdate([]);
      const res = await app.request(`/jobs/${JOB_ID}/cancel`, { method: 'POST' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Job is not cancelable' });
    });

    it('200 with the warning when a running job\'s stop signal was not delivered, and audits the cancel', async () => {
      selectMock.mockReturnValueOnce(makeSelectChain([job('running')]));
      wireUpdate([{ ...job('cancelled') }]);
      removeQueuedBackupDispatchMock.mockResolvedValue(false);
      queueBackupStopCommandMock.mockResolvedValue({ error: 'Backup stop could not be dispatched immediately' });
      const res = await app.request(`/jobs/${JOB_ID}/cancel`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        id: JOB_ID,
        status: 'cancelled',
        warning: 'Job marked as cancelled but the stop signal could not be delivered to the agent. The backup may still be running on the device.',
      });
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), {
        orgId: 'org-a',
        action: 'backup.job.cancel',
        resourceType: 'backup_job',
        resourceId: JOB_ID,
        details: { deviceId: 'device-1', dispatchRemoved: false, stopQueued: false },
      });
    });

    it('200 with no warning when the stop signal was delivered', async () => {
      selectMock.mockReturnValueOnce(makeSelectChain([job('running')]));
      wireUpdate([{ ...job('cancelled') }]);
      removeQueuedBackupDispatchMock.mockResolvedValue(false);
      queueBackupStopCommandMock.mockResolvedValue({});
      const res = await app.request(`/jobs/${JOB_ID}/cancel`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect(await res.json()).not.toHaveProperty('warning');
    });
  });

  describe('POST /jobs/:id/cancel of a job waiting for its device (#11013)', () => {
    const pendingJob = (catchUpUntil: Date | null) => ({
      id: JOB_ID,
      orgId: 'org-a',
      deviceId: 'device-1',
      status: 'pending',
      catchUpUntil,
      createdAt: new Date('2026-11-04T05:00:00Z'),
      updatedAt: new Date('2026-11-04T05:00:00Z'),
    });
    const wireCancel = (current: Record<string, unknown>, settled: Record<string, unknown> = {}) => {
      selectMock.mockReturnValueOnce(makeSelectChain([current]));
      updateMock.mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...current, status: 'cancelled', ...settled }]),
          }),
        }),
      } as any);
      removeQueuedBackupDispatchMock.mockResolvedValue(false);
      queueBackupStopCommandMock.mockResolvedValue({});
    };

    it('clears the writer phase when cancelling a running backup', async () => {
      wireCancel({ ...pendingJob(null), status: 'running' });
      const res = await app.request(`/jobs/${JOB_ID}/cancel`, { method: 'POST' });
      expect(res.status).toBe(200);
      const set = updateMock.mock.results[0]!.value.set.mock.calls[0][0];
      expect(set.seedResult.strings.join('')).toContain("- 'seedPhase'");
    });

    it('queues no stop: nothing was sent, and a pre-queue helper would stop the whole device', async () => {
      wireCancel(pendingJob(new Date(Date.now() + 3_600_000)));

      const res = await app.request(`/jobs/${JOB_ID}/cancel`, { method: 'POST' });

      expect(res.status).toBe(200);
      expect(queueBackupStopCommandMock).not.toHaveBeenCalled();
    });

    it('queues the stop when a catch-up claimed the job between the read and the cancel', async () => {
      // `current` still shows the window; the row the cancel settled does not.
      wireCancel(pendingJob(new Date(Date.now() + 3_600_000)), { catchUpUntil: null });

      const res = await app.request(`/jobs/${JOB_ID}/cancel`, { method: 'POST' });

      expect(res.status).toBe(200);
      expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-1', expect.objectContaining({ jobId: JOB_ID }));
    });

    it('still queues a stop for an ordinary pending job whose dispatch had already left the queue', async () => {
      wireCancel(pendingJob(null));

      const res = await app.request(`/jobs/${JOB_ID}/cancel`, { method: 'POST' });

      expect(res.status).toBe(200);
      expect(queueBackupStopCommandMock).toHaveBeenCalledWith('device-1', expect.objectContaining({ jobId: JOB_ID }));
    });
  });

  it('denies an explicit out-of-scope device filter for site-restricted users', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock.mockReturnValueOnce(makeSelectChain([
      { id: 'device-in', siteId: SITE_A },
    ]));

    const res = await app.request('/jobs?deviceId=device-out');

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Device not found or access denied' });
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('narrows job lists to allowed device sites for site-restricted users', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    const allowedDevicesChain = makeSelectChain([
      { id: 'device-in', siteId: SITE_A },
      { id: 'device-out', siteId: SITE_B },
    ]);
    const jobsChain = makeSelectChain([
      {
        job: makeJob({ id: 'job-in', deviceId: 'device-in' }),
        deviceName: 'Allowed Device',
        deviceHostname: 'allowed-host',
        configName: 'Primary Backup',
      },
    ]);
    selectMock
      .mockReturnValueOnce(allowedDevicesChain)
      .mockReturnValueOnce(jobsChain);

    const res = await app.request('/jobs');

    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(1);
    expect(jobsChain.where).toHaveBeenCalledWith(expect.objectContaining({
      conditions: expect.arrayContaining([
        expect.objectContaining({ op: 'inArray', column: 'backupJobs.deviceId', values: ['device-in'] }),
      ]),
    }));
  });

  it.each([
    {status: 'checkpointed', laterSeries: true},
    {status: 'failed', autoRefusal: 'parent_mismatch', errorLog: 'Server explanation'},
  ])('passes $status details through both job reads', async fields => {
    permissionsState = undefined;
    const rows = [{job: makeJob(fields), siteId: null}];
    selectMock.mockReturnValueOnce(makeSelectChain(rows)).mockReturnValueOnce(makeSelectChain(rows));
    expect((await (await app.request('/jobs')).json()).data[0]).toMatchObject(fields);
    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(await (await app.request(`/jobs/${JOB_ID}`)).json()).toMatchObject(fields);
    expect(selectMock.mock.calls[0]![0].job).toMatchObject({laterSeries: expect.anything(), autoRefusal: expect.anything()});
  });

  it.each(['0', '-1', '501', '1.5', 'abc', ''])('rejects limit=%s without reading jobs', async (limit) => {
    const res = await app.request(`/jobs?limit=${limit}`);
    expect(res.status).toBe(400);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('keeps unrestricted job list behavior unchanged', async () => {
    permissionsState = undefined;
    const jobsChain = makeSelectChain([
      {
        job: makeJob({ id: 'job-in', deviceId: 'device-in' }),
        deviceName: 'Allowed Device',
        deviceHostname: 'allowed-host',
        configName: 'Primary Backup',
      },
      {
        job: makeJob({ id: 'job-out', deviceId: 'device-out' }),
        deviceName: 'Other Device',
        deviceHostname: 'other-host',
        configName: 'Primary Backup',
      },
    ]);
    selectMock.mockReturnValueOnce(jobsChain);

    const res = await app.request('/jobs');

    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(2);
    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(jobsChain.where).not.toHaveBeenCalledWith(expect.objectContaining({
      conditions: expect.arrayContaining([
        expect.objectContaining({ op: 'inArray', column: 'backupJobs.deviceId' }),
      ]),
    }));
  });

  it('gives the hostname of its own beside the merged device name, in the list and the detail (#14760)', async () => {
    permissionsState = undefined;
    const named = { job: makeJob({ id: 'job-1' }), deviceName: 'Front Desk', deviceHostname: 'fd-01', siteId: null, configName: 'Primary Backup' };
    const gone = { job: makeJob({ id: 'job-2' }), deviceName: null, deviceHostname: null, siteId: null, configName: 'Primary Backup' };
    selectMock.mockReturnValueOnce(makeSelectChain([named, gone]));
    const list = await app.request('/jobs');
    expect((await list.json()).data).toEqual([
      expect.objectContaining({ deviceName: 'Front Desk', deviceHostname: 'fd-01' }),
      expect.objectContaining({ deviceName: null, deviceHostname: null }),
    ]);

    selectMock.mockReturnValueOnce(makeSelectChain([named]));
    const detail = await app.request('/jobs/11111111-1111-4111-8111-111111111111');
    expect(await detail.json()).toMatchObject({ deviceName: 'Front Desk', deviceHostname: 'fd-01' });
  });

  it('presents real file failures as errors even when a snapshot was saved', async () => {
    selectMock.mockReturnValueOnce(makeSelectChain([{
      job: makeJob({
        status: 'completed_with_errors', errorLog: 'Three files failed',
        warning: 'Check the file list',
      }),
    }]));
    const res = await app.request('/jobs');
    const { data } = await res.json();
    expect(data[0].errorLog).toBe('Three files failed');
    expect(data[0]).not.toHaveProperty('warning');
  });

  it('GET /jobs shows an interrupted backup without exposing the marker', async () => {
    selectMock.mockReturnValueOnce(makeSelectChain([{
      job: makeJob({ status: 'failed', errorLog: 'Run interrupted', agentRestarted: true }),
    }]));
    const {data} = await (await app.request('/jobs')).json();
    expect(data[0]).toMatchObject({failureCategory: 'cancelled', failureCause: 'agent_restarted'});
    expect(data[0]).not.toHaveProperty('agentRestarted');
    expect(selectMock).toHaveBeenCalledWith(expect.objectContaining({
      job: expect.objectContaining({agentRestarted: expect.anything()}),
    }));
  });

  it('GET /jobs returns failureCategory per row', async () => {
    selectMock.mockReturnValueOnce(makeSelectChain([
      {
        job: makeJob({ id: 'job-failed', status: 'failed', errorLog: '[stale-backup-reaper] Device went offline during backup' }),
        deviceName: 'Device',
        deviceHostname: 'host',
        configName: 'Primary Backup',
      },
      {
        job: makeJob({ id: 'job-ok', status: 'completed', errorLog: null, warning: 'Check the file list' }),
        deviceName: 'Device',
        deviceHostname: 'host',
        configName: 'Primary Backup',
      },
    ]));

    const res = await app.request('/jobs');

    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data[0].failureCategory).toBe('device_offline');
    // Explicit null, not a dropped key: "nothing failed" is an answer.
    expect(data[1]).toHaveProperty('failureCategory', null);
    expect(data[1]).toMatchObject({ warning: 'Check the file list', errorLog: null });
    expect(selectMock).toHaveBeenCalledWith(expect.objectContaining({
      job: expect.objectContaining({ warning: expect.objectContaining({ values: ['backup_jobs.seed_result'] }) }),
    }));
    expect(selectMock).not.toHaveBeenCalledWith(expect.objectContaining({
      job: expect.objectContaining({ seedResult: expect.anything() }),
    }));
    expect(data[0]).toHaveProperty('failureCause', null);
    expect(data[1]).toHaveProperty('failureCause', null);
  });

  it.each(['agent closed the backup helper session (keepalive timeout)', 'backup helper exited unexpectedly', 'backup command failed: session closed while waiting for response'])('GET /jobs/:id returns failureCategory (%s)', async errorLog => {
    selectMock.mockReturnValueOnce(makeSelectChain([
      {
        job: makeJob({ status: 'failed', errorLog }),
        deviceName: 'Device',
        deviceHostname: 'host',
        siteId: null,
        configName: 'Primary Backup',
      },
    ]));

    const res = await app.request(`/jobs/${JOB_ID}`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.failureCategory).toBe('agent');
    expect(body.failureCause).toBe('helper_stopped');
    expect(body.errorLog).toBe(errorLog);
    expect(body.failureSummary).toBe('The session with the backup helper ended early. Run the backup again.');
  });

  it('returns the series id only for jobs belonging to a seed series, even in the same mode', async () => {
    const seeded = makeJob({ id: SEED_JOB_ID, backupMode: 'file', seedSeriesId: 'series-1' });
    const ordinary = makeJob({ id: 'ordinary-job', backupMode: 'file' });
    selectMock.mockReturnValueOnce(makeSelectChain([{ job: seeded }, { job: ordinary }]));
    const list = await (await app.request('/jobs')).json();
    expect(list.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: SEED_JOB_ID, seedSeriesId: 'series-1' }),
      expect.objectContaining({ id: 'ordinary-job', seedSeriesId: null }),
    ]));

    selectMock.mockReturnValueOnce(makeSelectChain([{ job: seeded, siteId: null }]));
    const one = await (await app.request(`/jobs/${SEED_JOB_ID}`)).json();
    expect(one.seedSeriesId).toBe('series-1');
  });

  describe('#13805: failure reason and check-pass counts', () => {
    // Scan warnings come first in the log; the reason the run failed is its last line.
    const errorLog = [
      'walk error for C:\\Data\\locked-folder: Access is denied.',
      'walk error for C:\\Data\\other-folder: Access is denied.',
      'file upload failed: storage session: renew rejected with status 410',
    ].join('\n');

    it('GET /jobs returns failureCause and failureSummary taken from the last line, not the scan warnings', async () => {
      selectMock.mockReturnValueOnce(makeSelectChain([
        {
          job: makeJob({ id: 'job-failed', status: 'failed', errorLog }),
          deviceName: 'Device',
          deviceHostname: 'host',
          configName: 'Primary Backup',
        },
        {
          job: makeJob({ id: 'job-ok', status: 'completed', errorLog: null }),
          deviceName: 'Device',
          deviceHostname: 'host',
          configName: 'Primary Backup',
        },
      ]));

      const res = await app.request('/jobs');

      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(data[0]).toMatchObject({
        failureCategory: 'storage',
        failureCause: 'storage_session_expired',
        failureSummary: 'file upload failed: storage session: renew rejected with status 410',
      });
      // The page still needs the whole log for its details control.
      expect(data[0].errorLog).toBe(errorLog);
      expect(data[1]).toHaveProperty('failureSummary', null);
    });

    it('GET /jobs/:id returns failureSummary too', async () => {
      selectMock.mockReturnValueOnce(makeSelectChain([
        {
          job: makeJob({ status: 'failed', errorLog }),
          deviceName: 'Device',
          deviceHostname: 'host',
          siteId: null,
          configName: 'Primary Backup',
        },
      ]));

      const body = await (await app.request(`/jobs/${JOB_ID}`)).json();
      expect(body.failureSummary).toBe('file upload failed: storage session: renew rejected with status 410');
    });

    it('GET /jobs and GET /jobs/:id return verifiedSize and verifiedFiles for a running job', async () => {
      const running = makeJob({
        id: RUNNING_JOB_ID,
        status: 'running',
        startedAt: new Date('2026-04-01T00:00:00Z'),
        transferredSize: 0,
        verifiedSize: 128_849_018_880,
        verifiedFiles: 48_210,
      });
      selectMock.mockReturnValueOnce(makeSelectChain([
        { job: running, deviceName: 'Device', deviceHostname: 'host', configName: 'Primary Backup' },
      ]));
      const list = await (await app.request('/jobs')).json();
      expect(list.data[0]).toMatchObject({ transferredSize: 0, verifiedSize: 128_849_018_880, verifiedFiles: 48_210 });

      selectMock.mockReturnValueOnce(makeSelectChain([
        { job: running, deviceName: 'Device', deviceHostname: 'host', siteId: null, configName: 'Primary Backup' },
      ]));
      const one = await (await app.request(`/jobs/${RUNNING_JOB_ID}`)).json();
      expect(one).toMatchObject({ verifiedSize: 128_849_018_880, verifiedFiles: 48_210 });
    });

    it('returns null verified counts for a job that never checked anything', async () => {
      selectMock.mockReturnValueOnce(makeSelectChain([
        { job: makeJob({ status: 'running' }), deviceName: 'Device', deviceHostname: 'host', siteId: null, configName: 'Primary Backup' },
      ]));
      const one = await (await app.request(`/jobs/${JOB_ID}`)).json();
      expect(one).toHaveProperty('verifiedSize', null);
      expect(one).toHaveProperty('verifiedFiles', null);
    });
  });

  it('GET /jobs/:id names the configuration policy beside the ids', async () => {
    policyOfLinkMock.mockResolvedValueOnce({ id: 'policy-1', name: 'Servers' });
    selectMock.mockReturnValueOnce(makeSelectChain([{ job: makeJob({ featureLinkId: 'link-1' }), siteId: null }]));
    const body = await (await app.request(`/jobs/${JOB_ID}`)).json();
    expect(body).toMatchObject({ featureLinkId: 'link-1', configurationPolicy: { id: 'policy-1', name: 'Servers' } });
    expect(policyOfLinkMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org-a' }), undefined, 'link-1');
  });

  it('GET /jobs/:id classifies a Hyper-V staging abort as staging_volume_low', async () => {
    // The agent's live-abort message (agent/cmd/breeze-backup/exec_hyperv_guard.go).
    const errorLog = String.raw`staging_volume_low: the Hyper-V export of VM "Accounting VM" was stopped because free space on D:\ fell to 3.0 GiB, below the 25.0 GiB floor (staging in D:\Staging\breeze-hyperv-1234567890 needs about 41.0 GiB). The partial copy was removed. Free up space on D:\, or set backup_staging_dir in agent.yaml to a directory on a volume with more room`;
    selectMock.mockReturnValueOnce(makeSelectChain([
      {
        job: makeJob({ status: 'failed', backupMode: 'hyperv', errorLog }),
        deviceName: 'Device',
        deviceHostname: 'host',
        siteId: null,
        configName: 'Primary Backup',
      },
    ]));

    const res = await app.request(`/jobs/${JOB_ID}`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.failureCategory).toBe('staging_volume_low');
    expect(body.failureCause).toBeNull();
  });

  it('GET /jobs/:id returns dataAccounting and resumedAt', async () => {
    selectMock
      .mockReturnValueOnce(makeSelectChain([
        {
          job: makeJob({
            status: 'completed',
            backupMode: 'file',
            backupType: 'file',
            totalSize: 1000,
            transferredSize: 100,
            referencedSize: 900,
            baseSnapshotId: 'snap-base',
          }),
          deviceName: 'Device',
          deviceHostname: 'host',
          siteId: null,
          configName: 'Primary Backup',
        },
      ]))
      .mockReturnValueOnce(makeSelectChain([
        { jobId: JOB_ID, resumedAt: new Date('2026-11-05T10:02:00.000Z') },
      ]));

    const res = await app.request(`/jobs/${JOB_ID}`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dataAccounting).toEqual({
      protectedBytes: 1000,
      uploadedBytes: 100,
      reusedBytes: 900,
      processedBytes: null,
      runKind: 'incremental',
      fullRunReason: null,
    });
    expect(body.resumedAt).toBe('2026-11-05T10:02:00.000Z');
  });

  it('GET /jobs/:id returns a null resumedAt for a run that never resumed', async () => {
    selectMock.mockReturnValueOnce(makeSelectChain([
      {
        job: makeJob({ status: 'running' }),
        deviceName: 'Device',
        deviceHostname: 'host',
        siteId: null,
        configName: 'Primary Backup',
      },
    ]));

    const res = await app.request(`/jobs/${JOB_ID}`);

    expect(res.status).toBe(200);
    expect((await res.json()).resumedAt).toBeNull();
  });

  describe('writerWaitUntil (#12693)', () => {
    it('shows the writer phase without a projected wait time', async () => {
      const running = row('running');
      selectMock.mockReturnValueOnce(makeSelectChain([{ ...running, job: { ...running.job, writerPhase: 'waiting_for_previous_writer' } }]))
        .mockReturnValueOnce(makeSelectChain([])).mockReturnValueOnce(makeSelectChain([]));
      const res = await app.request(`/jobs/${JOB_ID}`);
      expect((await res.json()).writerPhase).toBe('waiting_for_previous_writer');
    });

    const horizon = () => new Date(Date.now() + 3 * 60_000);
    const sess = (id: string, over: Record<string, unknown> = {}) => ({
      id, jobId: JOB_ID, reservationSnapshotId: 'snap-1', revokedAt: null, createdAt: new Date(), urlHorizonAt: null, deletingSince: null, ...over,
    });
    const row = (status: string) => ({
      job: makeJob({ status }), deviceName: 'Device', deviceHostname: 'host', siteId: null, configName: 'Primary Backup',
    });

    it.each(['/jobs', `/jobs/${JOB_ID}`])('returns the helper phase and deadline on %s without session rows', async path => {
      const running = row('running');
      const fields = {phase: 'waiting_for_previous_writer', writerWaitUntil: horizon().toISOString()};
      selectMock.mockReturnValueOnce(makeSelectChain([{ ...running, job: {...running.job, ...fields} }]))
        .mockReturnValueOnce(makeSelectChain([])).mockReturnValueOnce(makeSelectChain([]));
      const body = await (await app.request(path)).json();
      expect(body.data?.[0] ?? body).toMatchObject(fields);
    });

    it('GET /jobs/:id says when a running job held back by an interrupted writer may start', async () => {
      const h = horizon();
      selectMock
        .mockReturnValueOnce(makeSelectChain([row('running')]))
        .mockReturnValueOnce(makeSelectChain([])) // resumedAt
        .mockReturnValueOnce(makeSelectChain([sess('s-new')]))
        .mockReturnValueOnce(makeSelectChain([
          sess('s-new'),
          sess('s-old', { jobId: 'job-0', revokedAt: new Date(), createdAt: new Date(Date.now() - 600_000), urlHorizonAt: h }),
        ]));

      const res = await app.request(`/jobs/${JOB_ID}`);

      expect((await res.json()).writerWaitUntil).toBe(new Date(h.getTime() + 15 * 60_000).toISOString());
    });

    it('GET /jobs/:id has no wait for a finished job and looks up no sessions for it', async () => {
      selectMock
        .mockReturnValueOnce(makeSelectChain([row('completed')]))
        .mockReturnValueOnce(makeSelectChain([]));

      const res = await app.request(`/jobs/${JOB_ID}`);

      expect((await res.json()).writerWaitUntil).toBeNull();
      expect(selectMock).toHaveBeenCalledTimes(2);
    });

    it('GET /jobs carries the wait on the running row', async () => {
      const h = horizon();
      selectMock
        .mockReturnValueOnce(makeSelectChain([row('running')]))
        .mockReturnValueOnce(makeSelectChain([sess('s-new')]))
        .mockReturnValueOnce(makeSelectChain([
          sess('s-new'),
          sess('s-old', { jobId: 'job-0', urlHorizonAt: h }),
        ]));

      const res = await app.request('/jobs');

      expect((await res.json()).data[0].writerWaitUntil).toBe(new Date(h.getTime() + 15 * 60_000).toISOString());
    });
  });

  describe('a backup that cannot finish in time', () => {
    const row = (job: Record<string, unknown>) => ({
      job: makeJob(job), deviceName: 'Device', deviceHostname: 'host', siteId: null, configName: 'Primary Backup',
    });
    const read = async (path: string) => {
      const body = await (await app.request(path)).json();
      return body.data?.[0] ?? body;
    };

    it.each([['/jobs', 0], [`/jobs/${JOB_ID}`, 1]])('%s says that the run started over, without the agent\'s own line about it', async (path, readsAfter) => {
      const note = "journal_discarded_other_run: an interrupted run's checkpoint for a different job was discarded; this run started a new snapshot";
      selectMock.mockReturnValueOnce(makeSelectChain([row({ status: 'failed', startedOver: true, errorLog: `backup stopped; ${note}` })]));
      if (readsAfter) selectMock.mockReturnValueOnce(makeSelectChain([])); // resumedAt
      expect(await read(path)).toMatchObject({ startedOver: true, errorLog: 'backup stopped', failureSummary: 'backup stopped' });

      selectMock.mockReturnValueOnce(makeSelectChain([row({ status: 'failed', startedOver: false, errorLog: note })]));
      if (readsAfter) selectMock.mockReturnValueOnce(makeSelectChain([]));
      const other = await read(path);
      expect(other.startedOver).toBeUndefined();
      expect(other.errorLog).toBe(note);
    });

    it.each([['/jobs', 0], [`/jobs/${JOB_ID}`, 1]])('%s says how long an interrupted backup still needs and has', async (path, readsBefore) => {
      const hour = 60 * 60 * 1000;
      const ago = (hours: number) => new Date(Date.now() - hours * hour);
      const run = {
        snapshotId: 'snapshot-1', createdAt: ago(32.4), startedAt: ago(32.4), completedAt: ago(0), lastProgressAt: ago(0),
        totalSize: 1200, totalFiles: 120, fileCount: 20, transferredSize: 200, bytesProcessed: 200,
      };
      selectMock.mockReturnValueOnce(makeSelectChain([row({ ...run, status: 'failed' })]));
      if (readsBefore) selectMock.mockReturnValueOnce(makeSelectChain([])); // resumedAt
      selectMock
        .mockReturnValueOnce(makeSelectChain([{ jobId: JOB_ID, snapshotId: 'snapshot-1', issuedAt: ago(32.4) }]))
        .mockReturnValueOnce(makeSelectChain([run]));
      expect((await read(path)).finishForecast).toEqual({ needHours: 162, leftHours: 75 });
    });
  });

  it('GET /jobs returns dataAccounting per row, a stored full-run reason included, and looks up no sessions', async () => {
    selectMock.mockReturnValueOnce(makeSelectChain([
      {
        job: makeJob({
          status: 'completed',
          backupMode: 'file',
          totalSize: 500,
          baseSnapshotId: null,
          fullBackupReason: 'no_prior_snapshot',
        }),
        deviceName: 'Device',
        deviceHostname: 'host',
        siteId: null,
        configName: 'Primary Backup',
      },
    ]));

    const res = await app.request('/jobs');

    expect(res.status).toBe(200);
    const [row] = (await res.json()).data;
    expect(row.dataAccounting).toMatchObject({ runKind: 'full', fullRunReason: 'no_prior_snapshot', uploadedBytes: 500 });
    expect(row).not.toHaveProperty('resumedAt');
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('exposes live-progress fields (transferredSize, totalFiles, lastProgressAt) in the job response', async () => {
    permissionsState = undefined;
    const jobsChain = makeSelectChain([
      {
        job: makeJob({
          id: 'job-running',
          status: 'running',
          startedAt: new Date('2026-04-01T00:00:00Z'),
          totalSize: 10_000_000,
          transferredSize: 4_000_000,
          fileCount: 8,
          totalFiles: 20,
          lastProgressAt: new Date('2026-04-01T00:01:30Z'),
          lastKeepaliveAt: new Date('2026-04-01T00:02:00Z'),
        }),
        deviceName: 'Running Device',
        deviceHostname: 'running-host',
        configName: 'Primary Backup',
      },
    ]);
    selectMock.mockReturnValueOnce(jobsChain);

    const res = await app.request('/jobs');

    expect(res.status).toBe(200);
    const [job] = (await res.json()).data;
    expect(job).toMatchObject({
      id: 'job-running',
      totalSize: 10_000_000,
      transferredSize: 4_000_000,
      fileCount: 8,
      totalFiles: 20,
      lastProgressAt: '2026-04-01T00:01:30.000Z',
      lastKeepaliveAt: '2026-04-01T00:02:00.000Z',
    });
  });

  it('says whether a pending job waits for its device, and which kind of backup it is', async () => {
    permissionsState = undefined;
    const row = (overrides: Record<string, unknown>) => ({
      job: makeJob({ status: 'pending', ...overrides }), deviceName: 'D', deviceHostname: 'd', configName: 'C',
    });
    selectMock.mockReturnValueOnce(makeSelectChain([
      row({ id: 'waits', catchUpUntil: new Date('2026-04-02T00:00:00Z'), backupMode: 'mssql', backupType: 'database' }),
      row({ id: 'turn', catchUpUntil: null, backupMode: null, backupType: 'file' }),
      row({ id: 'running', status: 'running', catchUpUntil: new Date('2026-04-02T00:00:00Z') }),
    ]));

    const { data } = await (await app.request('/jobs')).json();

    expect(data.map((j: { waitingForDevice?: boolean }) => j.waitingForDevice)).toEqual([true, false, false]);
    expect(data[0].kind).toBe('mssql');
    expect(data[1].kind).toBe('file');
  });

  it('returns null live-progress fields for a legacy job that never reported progress', async () => {
    permissionsState = undefined;
    const jobsChain = makeSelectChain([
      {
        job: makeJob({ id: 'job-legacy', status: 'running' }),
        deviceName: 'Legacy Device',
        deviceHostname: 'legacy-host',
        configName: 'Primary Backup',
      },
    ]);
    selectMock.mockReturnValueOnce(jobsChain);

    const res = await app.request('/jobs');

    expect(res.status).toBe(200);
    const [job] = (await res.json()).data;
    expect(job.transferredSize).toBeNull();
    expect(job.totalFiles).toBeNull();
    expect(job.lastProgressAt).toBeNull();
    expect(job.lastKeepaliveAt).toBeNull();
  });

  it('exposes referencedSize/referencedFiles for an incremental job that deduped files', async () => {
    permissionsState = undefined;
    const jobsChain = makeSelectChain([
      {
        job: makeJob({
          id: 'job-incremental',
          status: 'completed',
          referencedSize: 50_000,
          referencedFiles: 17,
        }),
        deviceName: 'Incremental Device',
        deviceHostname: 'incremental-host',
        configName: 'Primary Backup',
      },
    ]);
    selectMock.mockReturnValueOnce(jobsChain);

    const res = await app.request('/jobs');

    expect(res.status).toBe(200);
    const [job] = (await res.json()).data;
    expect(job).toMatchObject({
      id: 'job-incremental',
      referencedSize: 50_000,
      referencedFiles: 17,
    });
  });

  it('returns null referencedSize/referencedFiles for a job that never deduped (legacy agent or full backup)', async () => {
    permissionsState = undefined;
    const jobsChain = makeSelectChain([
      {
        job: makeJob({ id: 'job-full', status: 'completed' }),
        deviceName: 'Full Device',
        deviceHostname: 'full-host',
        configName: 'Primary Backup',
      },
    ]);
    selectMock.mockReturnValueOnce(jobsChain);

    const res = await app.request('/jobs');

    expect(res.status).toBe(200);
    const [job] = (await res.json()).data;
    expect(job.referencedSize).toBeNull();
    expect(job.referencedFiles).toBeNull();
  });

  it('denies reading a job whose device site is out of scope', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock.mockReturnValueOnce(makeSelectChain([
      {
        job: makeJob({ id: OUTSIDE_JOB_ID, deviceId: 'device-out' }),
        deviceName: 'Other Device',
        deviceHostname: 'other-host',
        configName: 'Primary Backup',
        siteId: SITE_B,
      },
    ]));

    const res = await app.request(`/jobs/${OUTSIDE_JOB_ID}`);

    expect(res.status).toBe(403);
  });

  it('run-all preview only counts online devices without active jobs', async () => {
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'device-online', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'device-offline', configId: 'config-1', featureLinkId: 'feature-1' } as any,
    ]);
    selectMock
      .mockReturnValueOnce(makeSelectChain([{ id: 'device-online', status: 'online' }, { id: 'device-offline', status: 'offline' }]))
      .mockReturnValueOnce(makeSelectChain([]));

    const res = await app.request('/jobs/run-all/preview');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({
      deviceCount: 1,
      deviceIds: ['device-online'],
      alreadyRunning: 0,
      offline: 1,
    });
  });

  it('run-all preview names every device that would be left out, with the reason', async () => {
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'ok', configId: 'config-1' }, { deviceId: 'broken', configId: 'config-1', selectionError: 'profile gone' },
      { deviceId: 'busy', configId: 'config-1' }, { deviceId: 'off', configId: 'config-1' },
      { deviceId: 'no-dest', configId: null },
    ] as any);
    selectMock
      .mockReturnValueOnce(makeSelectChain([
        { id: 'ok', status: 'online', displayName: 'Ok' }, { id: 'broken', status: 'online', displayName: 'Broken' },
        { id: 'busy', status: 'online', displayName: 'Busy' }, { id: 'off', status: 'offline', hostname: 'off-host' },
        { id: 'no-dest', status: 'online', displayName: 'No destination' },
      ]))
      .mockReturnValueOnce(makeSelectChain([{ deviceId: 'busy', configId: 'config-1', featureLinkId: null, backupMode: null }]));
    const { data } = await (await app.request('/jobs/run-all/preview')).json();
    expect(data).toMatchObject({ deviceCount: 1, deviceIds: ['ok'], alreadyRunning: 1, offline: 1 });
    expect(data.leftOut).toEqual([
      { deviceId: 'broken', deviceName: 'Broken', reason: 'broken_profile' },
      { deviceId: 'busy', deviceName: 'Busy', reason: 'already_running' },
      { deviceId: 'off', deviceName: 'off-host', reason: 'offline' },
      { deviceId: 'no-dest', deviceName: 'No destination', reason: 'no_config' },
    ]);
  });

  describe('run-all preview compares per selection, as the run does', () => {
    const twoKinds = [{ backupMode: 'file', targets: {} }, { backupMode: 'mssql', targets: {} }];
    const job = (over: object = {}) => ({ deviceId: 'srv', configId: 'config-1', featureLinkId: 'feature-1', backupMode: 'file', catchUpUntil: null, ...over });
    const preview = async (selectionSpecs: unknown, active: unknown[], backupVersion: string | null = '9.9.9') => {
      vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
        { deviceId: 'srv', configId: 'config-1', featureLinkId: 'feature-1', selectionSpecs },
      ] as any);
      selectMock
        .mockReturnValueOnce(makeSelectChain([{ id: 'srv', status: 'online', displayName: 'Srv', backupVersion }]))
        .mockReturnValueOnce(makeSelectChain(active));
      const { data } = await (await app.request('/jobs/run-all/preview')).json();
      return data.deviceIds.length === 1 ? 'starts' : data.leftOut[0].reason;
    };

    it.each<[string, string, unknown, unknown[], (string | null)?]>([
      ['only one of two kinds runs', 'starts', twoKinds, [job()]],
      ['both kinds run', 'already_running', twoKinds, [job(), job({ backupMode: 'mssql' })]],
      ['the only kind runs', 'already_running', [twoKinds[0]], [job()]],
      ['an on demand job of no kind runs', 'starts', twoKinds, [job({ backupMode: null })]],
      ['a job of a policy without kinds runs', 'already_running', null, [job({ backupMode: null })]],
      ['the same kind runs for another policy', 'starts', [twoKinds[0]], [job({ featureLinkId: 'feature-2' })]],
      ['the same kind runs to another destination', 'starts', [twoKinds[0]], [job({ configId: 'config-2' })]],
      ['an old helper runs the same kind for another policy', 'already_running', [twoKinds[0]], [job({ featureLinkId: 'feature-2' })], '0.1.0'],
      ['a scheduled job still waits for the device', 'starts', [twoKinds[0]], [job({ catchUpUntil: new Date() })]],
      ['a scheduled job still waits and the helper is old', 'already_running', [twoKinds[0]], [job({ catchUpUntil: new Date() })], null],
    ])('when %s: %s', async (_name, expected, specs, active, version = '9.9.9') => {
      expect(await preview(specs, active, version)).toBe(expected);
    });

    it('counts a waiting job while its first backup in parts is open', async () => {
      vi.stubEnv('BACKUP_PROGRESSIVE_SEEDING', 'on');
      const waiting = [job({ catchUpUntil: new Date() })];
      readOpenSeedSelectionsMock.mockResolvedValueOnce([{ deviceId: 'srv', configId: 'config-1', featureLinkId: 'feature-1', backupMode: 'file' }]);
      expect(await preview([twoKinds[0]], waiting)).toBe('already_running');
      readOpenSeedSelectionsMock.mockResolvedValueOnce([{ deviceId: 'srv', configId: 'config-1', featureLinkId: 'feature-1', backupMode: 'system_image' }]);
      expect(await preview([twoKinds[0]], waiting)).toBe('starts');
      vi.unstubAllEnvs();
    });
  });

  it('run-all preview says why when no policy has a destination, only for the caller\'s sites', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'in', configId: null }, { deviceId: 'out', configId: null },
    ] as any);
    selectMock.mockReturnValueOnce(makeSelectChain([
      { id: 'in', siteId: SITE_A, status: 'online', displayName: 'In' },
      { id: 'out', siteId: SITE_B, status: 'online', displayName: 'Out' },
    ])).mockReturnValueOnce(makeSelectChain([]));
    const { data } = await (await app.request('/jobs/run-all/preview')).json();
    expect(data.deviceCount).toBe(0);
    expect(data.leftOut).toEqual([{ deviceId: 'in', deviceName: 'In', reason: 'no_config' }]);
  });

  // Strix on #13630: every preview count, not just the online subset, stays
  // inside a site-restricted caller's sites. Out-of-site devices (one offline,
  // one online with a running job) must not surface as `offline` or
  // `alreadyRunning`.
  it('run-all preview counts only devices in a site-restricted caller\'s sites', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'in-idle', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'in-running', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'in-offline', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'out-running', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'out-offline', configId: 'config-1', featureLinkId: 'feature-1' } as any,
    ]);
    selectMock
      .mockReturnValueOnce(makeSelectChain([
        { id: 'in-idle', siteId: SITE_A, status: 'online' },
        { id: 'in-running', siteId: SITE_A, status: 'online' },
        { id: 'in-offline', siteId: SITE_A, status: 'offline' },
        { id: 'out-running', siteId: SITE_B, status: 'online' },
        { id: 'out-offline', siteId: SITE_B, status: 'offline' },
      ]))
      .mockReturnValueOnce(makeSelectChain(['in-running', 'out-running'].map((deviceId) => ({ deviceId, configId: 'config-1', featureLinkId: 'feature-1', backupMode: null }))));

    const res = await app.request('/jobs/run-all/preview');

    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).toMatchObject({ deviceCount: 1, deviceIds: ['in-idle'], alreadyRunning: 1, offline: 1 });
    expect(data.leftOut.map((d: { deviceId: string }) => d.deviceId)).toEqual(['in-running', 'in-offline']);
    // The three buckets add up to the in-site assigned devices, never the org's.
    expect(data.deviceCount + data.alreadyRunning + data.offline).toBe(3);
  });

  it('run-all preview keeps every assigned device for an unrestricted caller', async () => {
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'a-idle', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'b-running', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'b-offline', configId: 'config-1', featureLinkId: 'feature-1' } as any,
    ]);
    selectMock
      .mockReturnValueOnce(makeSelectChain([
        { id: 'a-idle', siteId: SITE_A, status: 'online' },
        { id: 'b-running', siteId: SITE_B, status: 'online' },
        { id: 'b-offline', siteId: SITE_B, status: 'offline' },
      ]))
      .mockReturnValueOnce(makeSelectChain([{ deviceId: 'b-running', configId: 'config-1', featureLinkId: 'feature-1', backupMode: null }]));

    const res = await app.request('/jobs/run-all/preview');

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ deviceCount: 1, deviceIds: ['a-idle'], alreadyRunning: 1, offline: 1 });
  });

  it('run-all neither runs nor counts devices outside a site-restricted caller\'s sites', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'in-online', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'in-offline', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'out-online', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'out-offline', configId: 'config-1', featureLinkId: 'feature-1' } as any,
    ]);
    selectMock.mockReturnValueOnce(makeSelectChain([
      { id: 'in-online', siteId: SITE_A, status: 'online' },
      { id: 'in-offline', siteId: SITE_A, status: 'offline' },
      { id: 'out-online', siteId: SITE_B, status: 'online' },
      { id: 'out-offline', siteId: SITE_B, status: 'offline' },
    ]));
    vi.mocked(createManualBackupJobIfIdle).mockResolvedValueOnce({
      created: true,
      job: {
        id: 'job-in', orgId: 'org-a', configId: 'config-1', deviceId: 'in-online', status: 'pending', type: 'manual',
        createdAt: new Date('2026-04-01T00:00:00Z'), updatedAt: new Date('2026-04-01T00:00:00Z'),
      } as any,
    } as any);

    const res = await app.request('/jobs/run-all', { method: 'POST' });

    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data).toMatchObject({ created: 1, skipped: 1, skippedOffline: 1, skippedRunning: 0, skippedBrokenProfile: 0, jobIds: ['job-in'] });
    expect(createManualBackupJobIfIdle).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createManualBackupJobIfIdle).mock.calls[0]![0]).toMatchObject({ deviceId: 'in-online' });
    expect(JSON.stringify(data)).not.toMatch(/out-/);
  });

  it('run-all names a device that has no backup destination and starts nothing on it', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'no-dest', configId: null, featureLinkId: 'feature-1' } as any,
      { deviceId: 'out-no-dest', configId: null, featureLinkId: 'feature-1' } as any,
    ]);
    selectMock.mockReturnValueOnce(makeSelectChain([
      { id: 'no-dest', displayName: 'Front desk', siteId: SITE_A, status: 'online' },
      { id: 'out-no-dest', displayName: 'Elsewhere', siteId: SITE_B, status: 'online' },
    ]));

    const res = await app.request('/jobs/run-all', { method: 'POST' });

    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data).toMatchObject({ created: 0, skippedBrokenProfile: 1 });
    expect(data.notStarted).toEqual([{ deviceId: 'no-dest', deviceName: 'Front desk', reason: 'no_config' }]);
    expect(createManualBackupJobIfIdle).not.toHaveBeenCalled();
  });

  it('run-all says that a seed series is not due, not that a backup is running', async () => {
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'device-seed', configId: 'config-1', featureLinkId: 'feature-1' } as any,
    ]);
    selectMock.mockReturnValueOnce(makeSelectChain([{ id: 'device-seed', displayName: 'Seed', status: 'online' }]));
    vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce(null as any);
    vi.mocked(createManualBackupJobIfIdle).mockResolvedValueOnce({ created: false, job: null, reason: 'seed_not_due' });

    const res = await app.request('/jobs/run-all', { method: 'POST' });

    const { data } = await res.json();
    expect(data).toMatchObject({ created: 0, skipped: 1, skippedRunning: 0, failedToCreate: 0 });
    expect(data.notStarted).toEqual([{ deviceId: 'device-seed', deviceName: 'Seed', reason: 'seed_not_due' }]);
  });

  it('run-all reports no backup devices when none of the assigned devices is in the caller\'s sites', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'out-online', configId: 'config-1', featureLinkId: 'feature-1' } as any,
    ]);
    selectMock.mockReturnValueOnce(makeSelectChain([{ id: 'out-online', siteId: SITE_B, status: 'online' }]));

    const res = await app.request('/jobs/run-all', { method: 'POST' });

    expect(res.status).toBe(400);
    expect(createManualBackupJobIfIdle).not.toHaveBeenCalled();
  });

  it('returns 409 without creating a job when the target device is offline', async () => {
    selectMock.mockReturnValueOnce(makeSelectChain([{ id: DEVICE_ID, status: 'offline' }]));

    const res = await app.request(`/jobs/run/${DEVICE_ID}`, { method: 'POST' });

    expect(res.status).toBe(409);
    expect(createManualBackupJobIfIdle).not.toHaveBeenCalled();
  });

  it.each([false, true])('reports a seed not due without failing a created sibling (sibling %s)', async sibling => {
    selectMock.mockReturnValueOnce(makeSelectChain([{ id: DEVICE_ID, status: 'online' }]));
    vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce({
      configId: 'config-1', featureLinkId: 'feature-1',
      selectionSpecs: [
        ...(sibling ? [{ backupMode: 'system_image', targets: { volumes: ['C:'] } }] : []),
        { backupMode: 'file', targets: { paths: ['/data'] } },
      ],
    } as never);
    if (sibling) {
      vi.mocked(createManualBackupJobIfIdle).mockResolvedValueOnce({
        created: true, job: {
          id: 'sibling', configId: 'config-1', deviceId: DEVICE_ID, createdAt: new Date(), updatedAt: new Date(),
          status: 'pending', type: 'manual', backupMode: 'system_image',
        } as never,
      });
    }
    vi.mocked(createManualBackupJobIfIdle).mockResolvedValueOnce({ created: false, job: null, reason: 'seed_not_due' });

    const res = await app.request(`/jobs/run/${DEVICE_ID}`, { method: 'POST' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'seed_not_due', error: expect.stringMatching(/not due/i) });
    expect(createManualBackupJobIfIdle).toHaveBeenCalledWith(expect.objectContaining({ reportSeedNotDue: true }));
    expect(updateMock).not.toHaveBeenCalled();
    expect(enqueueBackupDispatchMock).toHaveBeenCalledTimes(sibling ? 1 : 0);
    if (sibling) expect(enqueueBackupDispatchMock).toHaveBeenCalledWith('sibling', 'config-1', 'org-a', DEVICE_ID);
  });

  it.each([
    ['already_running', 'online'],
    ['offline', 'offline'],
  ])('gives a refused run the code %s, so that a page can say it in its own words', async (code, status) => {
    selectMock.mockReturnValueOnce(makeSelectChain([{ id: DEVICE_ID, status }]));
    if (status === 'online') {
      vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce({ configId: 'config-1', featureLinkId: 'feature-1' } as never);
      vi.mocked(createManualBackupJobIfIdle).mockResolvedValueOnce({ created: false, job: { id: 'running' } } as never);
    }
    const res = await app.request(`/jobs/run/${DEVICE_ID}`, { method: 'POST' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code, error: expect.any(String) });
  });

  it('marks the job failed and returns 502 when dispatch enqueue fails', async () => {
    vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce(null);
    selectMock
      .mockReturnValueOnce(makeSelectChain([{ id: DEVICE_ID, status: 'online' }]))
      .mockReturnValueOnce(makeSelectChain([{ id: 'config-1' }]));
    vi.mocked(createManualBackupJobIfIdle).mockResolvedValueOnce({
      created: true,
      job: {
        id: JOB_ID,
        orgId: 'org-a',
        configId: 'config-1',
        deviceId: DEVICE_ID,
        featureLinkId: null,
        policyId: null,
        snapshotId: null,
        status: 'pending',
        type: 'manual',
        startedAt: null,
        completedAt: null,
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
        totalSize: null,
        fileCount: null,
        errorCount: null,
        errorLog: null,
      } as any,
    } as any);
    enqueueBackupDispatchMock.mockRejectedValueOnce(new Error('Redis unavailable'));

    const res = await app.request(`/jobs/run/${DEVICE_ID}`, { method: 'POST' });

    expect(res.status).toBe(502);
    expect(updateMock).toHaveBeenCalled();
    expect(await res.json()).toEqual({ error: 'Redis unavailable', jobIds: [] });
  });

  it('names the jobs that were queued when a later one of the device cannot be queued', async () => {
    vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce({
      configId: 'config-1', featureLinkId: 'link-1',
      selectionSpecs: ['file', 'system_image', 'mssql'].map((backupMode) => ({ backupMode, targets: {} })),
    } as any);
    selectMock.mockReturnValueOnce(makeSelectChain([{ id: DEVICE_ID, status: 'online' }]));
    for (const id of ['job-1', 'job-2', 'job-3']) {
      vi.mocked(createManualBackupJobIfIdle).mockResolvedValueOnce({ created: true, job: { id, orgId: 'org-a', configId: 'config-1', deviceId: DEVICE_ID, status: 'pending', type: 'manual', createdAt: new Date('2026-04-01T00:00:00Z'), updatedAt: new Date('2026-04-01T00:00:00Z') } } as any);
    }
    enqueueBackupDispatchMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Redis unavailable'));

    const res = await app.request(`/jobs/run/${DEVICE_ID}`, { method: 'POST' });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Redis unavailable', jobIds: ['job-1'] });
  });

  it('accepts a manual run without reading the tenant status; delivery is left to the worker', async () => {
    vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce(null);
    selectMock
      .mockReturnValueOnce(makeSelectChain([{ id: DEVICE_ID, status: 'online' }]))
      .mockReturnValueOnce(makeSelectChain([{ id: 'config-1' }]));
    vi.mocked(createManualBackupJobIfIdle).mockResolvedValueOnce({
      created: true,
      job: {
        id: JOB_ID, orgId: 'org-a', configId: 'config-1', deviceId: DEVICE_ID, featureLinkId: null, policyId: null,
        snapshotId: null, status: 'pending', type: 'manual', startedAt: null, completedAt: null,
        createdAt: new Date('2026-04-01T00:00:00Z'), updatedAt: new Date('2026-04-01T00:00:00Z'),
        totalSize: null, fileCount: null, errorCount: null, errorLog: null,
      } as any,
    } as any);
    enqueueBackupDispatchMock.mockResolvedValueOnce(undefined as never);
    tenantStateByDevice.set(DEVICE_ID, null);
    tenantReads.length = 0;
    try {
      const res = await app.request(`/jobs/run/${DEVICE_ID}`, { method: 'POST' });

      expect(res.status).toBe(201);
      expect(enqueueBackupDispatchMock).toHaveBeenCalledWith(JOB_ID, 'config-1', expect.any(String), DEVICE_ID);
      expect(tenantReads).toEqual([]);
    } finally {
      tenantStateByDevice.delete(DEVICE_ID);
    }
  });

  it('run-all skips offline devices and marks enqueue failures as failed jobs', async () => {
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'device-online', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'device-failing', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'device-offline', configId: 'config-1', featureLinkId: 'feature-1' } as any,
    ]);
    selectMock.mockReturnValueOnce(
      makeSelectChain([
        { id: 'device-online', status: 'online', displayName: 'Alpha' },
        { id: 'device-failing', status: 'online', displayName: 'Beta' },
        { id: 'device-offline', status: 'offline', displayName: null, hostname: 'gamma-host' },
      ])
    );
    vi.mocked(createManualBackupJobIfIdle)
      .mockResolvedValueOnce({
        created: true,
        job: {
          id: 'job-online',
          orgId: 'org-a',
          configId: 'config-1',
          deviceId: 'device-online',
          status: 'pending',
          type: 'manual',
          createdAt: new Date('2026-04-01T00:00:00Z'),
          updatedAt: new Date('2026-04-01T00:00:00Z'),
        } as any,
      } as any)
      .mockResolvedValueOnce({
        created: true,
        job: {
          id: 'job-failing',
          orgId: 'org-a',
          configId: 'config-1',
          deviceId: 'device-failing',
          status: 'pending',
          type: 'manual',
          createdAt: new Date('2026-04-01T00:00:00Z'),
          updatedAt: new Date('2026-04-01T00:00:00Z'),
        } as any,
      } as any);
    enqueueBackupDispatchMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Queue unavailable'));

    const res = await app.request('/jobs/run-all', { method: 'POST' });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data).toEqual({
      created: 1,
      skipped: 1,
      skippedOffline: 1,
      skippedRunning: 0,
      skippedBrokenProfile: 0,
      failed: 1,
      failedToCreate: 0,
      jobIds: ['job-online'],
      failedJobIds: ['job-failing'],
      failedToCreateDevices: [],
      skippedBrokenProfileDevices: [],
      // Every device that got no job, by name and with the reason.
      notStarted: [
        { deviceId: 'device-offline', deviceName: 'gamma-host', reason: 'offline' },
        { deviceId: 'device-failing', deviceName: 'Beta', reason: 'dispatch_failed' },
      ],
    });
  });

  it('run-all resolves the device backup profile and fans out a file-mode job with resolved paths', async () => {
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'device-file', configId: 'config-legacy', featureLinkId: 'feature-legacy' } as any,
    ]);
    selectMock.mockReturnValueOnce(makeSelectChain([{ id: 'device-file', status: 'online' }]));
    vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce({
      settings: null,
      featureLinkId: 'feature-1',
      configId: 'config-1',
      selectionSpecs: [
        {
          backupMode: 'file',
          targets: { paths: ['C:\\Data'], excludes: [] },
        },
      ],
      selectionError: null,
      inlineSettings: null,
      resolvedTimezone: 'UTC',
    } as any);
    vi.mocked(createManualBackupJobIfIdle).mockResolvedValueOnce({
      created: true,
      job: {
        id: 'job-file-1',
        orgId: 'org-a',
        configId: 'config-1',
        deviceId: 'device-file',
        status: 'pending',
        type: 'manual',
        backupMode: 'file',
        modeTargets: { paths: ['C:\\Data'], excludes: [] },
        createdAt: new Date('2026-04-01T00:00:00Z'),
        updatedAt: new Date('2026-04-01T00:00:00Z'),
      } as any,
    } as any);
    enqueueBackupDispatchMock.mockResolvedValueOnce(undefined);

    const res = await app.request('/jobs/run-all', { method: 'POST' });

    expect(res.status).toBe(201);
    expect(createManualBackupJobIfIdle).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'org-a',
        configId: 'config-1',
        featureLinkId: 'feature-1',
        deviceId: 'device-file',
        backupMode: 'file',
        modeTargets: { paths: ['C:\\Data'], excludes: [] },
      })
    );
    const body = await res.json();
    expect(body.data).toEqual({
      created: 1,
      skipped: 0,
      skippedOffline: 0,
      skippedRunning: 0,
      skippedBrokenProfile: 0,
      failed: 0,
      failedToCreate: 0,
      jobIds: ['job-file-1'],
      failedJobIds: [],
      failedToCreateDevices: [],
      skippedBrokenProfileDevices: [],
      notStarted: [],
    });
  });

  it('run-all skips a device loudly when its linked backup profile cannot be resolved, without creating an empty job', async () => {
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'device-broken', configId: 'config-legacy', featureLinkId: 'feature-legacy' } as any,
    ]);
    selectMock.mockReturnValueOnce(makeSelectChain([{ id: 'device-broken', status: 'online', displayName: 'Broken' }]));
    vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce({
      settings: null,
      featureLinkId: 'feature-legacy',
      configId: null,
      selectionSpecs: null,
      selectionError: 'Backup profile profile-1 could not be resolved into any data source',
      inlineSettings: null,
      resolvedTimezone: 'UTC',
    } as any);

    const res = await app.request('/jobs/run-all', { method: 'POST' });

    expect(res.status).toBe(201);
    expect(createManualBackupJobIfIdle).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.data).toEqual({
      created: 0,
      skipped: 1,
      skippedOffline: 0,
      skippedRunning: 0,
      skippedBrokenProfile: 1,
      failed: 0,
      failedToCreate: 0,
      jobIds: [],
      failedJobIds: [],
      failedToCreateDevices: [],
      skippedBrokenProfileDevices: [{ deviceId: 'device-broken', reason: 'broken_profile' }],
      notStarted: [{ deviceId: 'device-broken', deviceName: 'Broken', reason: 'broken_profile' }],
    });
  });

  it('run-all surfaces a device whose job creation returns null in failedToCreate, not skippedRunning', async () => {
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'device-null', configId: 'config-1', featureLinkId: 'feature-1' } as any,
    ]);
    selectMock.mockReturnValueOnce(makeSelectChain([{ id: 'device-null', status: 'online' }]));
    // No resolver override -> resolveBackupConfigForDevice returns null (legacy
    // single NULL-mode spec), falling back to the map's configId.
    vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce(null as any);
    vi.mocked(createManualBackupJobIfIdle).mockResolvedValueOnce(null);

    const res = await app.request('/jobs/run-all', { method: 'POST' });

    expect(res.status).toBe(201);
    expect(createManualBackupJobIfIdle).toHaveBeenCalledTimes(1);
    // The idle-check race / DB error must not be dispatched.
    expect(enqueueBackupDispatchMock).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.data).toEqual({
      created: 0,
      skipped: 0,
      skippedOffline: 0,
      // The failure must NOT be laundered into the benign "already running"
      // bucket.
      skippedRunning: 0,
      skippedBrokenProfile: 0,
      failed: 0,
      failedToCreate: 1,
      jobIds: [],
      failedJobIds: [],
      failedToCreateDevices: [{ deviceId: 'device-null', modes: ['legacy'] }],
      skippedBrokenProfileDevices: [],
      notStarted: [{ deviceId: 'device-null', deviceName: null, reason: 'create_failed' }],
    });
  });

  it('run-all flags a multi-spec device in failedToCreate when one spec creates and another returns null', async () => {
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'device-multi', configId: 'config-legacy', featureLinkId: 'feature-legacy' } as any,
    ]);
    selectMock.mockReturnValueOnce(makeSelectChain([{ id: 'device-multi', status: 'online' }]));
    vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce({
      settings: null,
      featureLinkId: 'feature-1',
      configId: 'config-1',
      selectionSpecs: [
        { backupMode: 'file', targets: { paths: ['C:\\Data'], excludes: [] } },
        { backupMode: 'system_image', targets: { volumes: ['C:'] } },
      ],
      selectionError: null,
      inlineSettings: null,
      resolvedTimezone: 'UTC',
    } as any);
    // First spec (file) creates; second spec (system_image) returns null.
    vi.mocked(createManualBackupJobIfIdle)
      .mockResolvedValueOnce({
        created: true,
        job: {
          id: 'job-multi-file',
          orgId: 'org-a',
          configId: 'config-1',
          deviceId: 'device-multi',
          status: 'pending',
          type: 'manual',
          backupMode: 'file',
          createdAt: new Date('2026-04-01T00:00:00Z'),
          updatedAt: new Date('2026-04-01T00:00:00Z'),
        } as any,
      } as any)
      .mockResolvedValueOnce(null);
    enqueueBackupDispatchMock.mockResolvedValueOnce(undefined);

    const res = await app.request('/jobs/run-all', { method: 'POST' });

    expect(res.status).toBe(201);
    expect(createManualBackupJobIfIdle).toHaveBeenCalledTimes(2);
    // The successfully created file job is still enqueued (not stranded).
    expect(enqueueBackupDispatchMock).toHaveBeenCalledTimes(1);
    expect(enqueueBackupDispatchMock).toHaveBeenCalledWith('job-multi-file', 'config-1', 'org-a', 'device-multi');
    const body = await res.json();
    // The device appears in failedToCreate for the failed spec; it is NOT
    // reported as a clean success only.
    expect(body.data.failedToCreate).toBe(1);
    expect(body.data.failedToCreateDevices).toEqual([
      { deviceId: 'device-multi', modes: ['system_image'] },
    ]);
    expect(body.data.skippedRunning).toBe(0);
    // The real created job is still surfaced/dispatched.
    expect(body.data.created).toBe(1);
    expect(body.data.jobIds).toEqual(['job-multi-file']);
  });

  // #6597 — the dispatch worker reads the job row on its own connection. A row
  // still inside an uncommitted transaction is invisible to it, so the worker
  // resolved the job as a pathless file backup, "failed" a row it could not
  // see, and the committed row then sat `pending` until the stale reaper
  // failed it with "Backup dispatch never completed". Every job must be
  // created in a transaction that has COMMITTED before its dispatch is queued.
  function trackCreateAndEnqueueContexts() {
    authDbContexts.seq = 0;
    authDbContexts.stack.length = 0;
    authDbContexts.committed.clear();
    const createdIn = new Map<string, number | undefined>();
    const committedAtEnqueue = new Map<string, boolean>();
    let n = 0;
    vi.mocked(createManualBackupJobIfIdle).mockImplementation(async (input: any) => {
      const id = `job-${input.deviceId}-${++n}`;
      createdIn.set(id, authDbContexts.stack.at(-1));
      return {
        created: true,
        job: {
          id,
          orgId: input.orgId,
          configId: input.configId,
          deviceId: input.deviceId,
          status: 'pending',
          type: 'manual',
          createdAt: new Date('2026-04-01T00:00:00Z'),
          updatedAt: new Date('2026-04-01T00:00:00Z'),
        },
      } as any;
    });
    const openContextsAtEnqueue = new Map<string, number>();
    enqueueBackupDispatchMock.mockImplementation(async (jobId: string) => {
      const ctx = createdIn.get(jobId);
      committedAtEnqueue.set(jobId, ctx !== undefined && authDbContexts.committed.has(ctx));
      openContextsAtEnqueue.set(jobId, authDbContexts.stack.length);
    });
    return { createdIn, committedAtEnqueue, openContextsAtEnqueue };
  }

  it('run-all commits every job row before enqueueing any dispatch (#6597)', async () => {
    const { createdIn, committedAtEnqueue } = trackCreateAndEnqueueContexts();
    vi.mocked(resolveAllBackupAssignedDevices).mockResolvedValueOnce([
      { deviceId: 'device-1', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'device-2', configId: 'config-1', featureLinkId: 'feature-1' } as any,
      { deviceId: 'device-3', configId: 'config-1', featureLinkId: 'feature-1' } as any,
    ]);
    selectMock.mockReturnValueOnce(
      makeSelectChain([{ id: 'device-1', status: 'online' }, { id: 'device-2', status: 'online' }, { id: 'device-3', status: 'online' }])
    );

    const res = await app.request('/jobs/run-all', { method: 'POST' });

    expect(res.status).toBe(201);
    expect(enqueueBackupDispatchMock).toHaveBeenCalledTimes(3);
    for (const [jobId, ctx] of createdIn) {
      expect(ctx, `${jobId} was not created in its own committed transaction`).toBeDefined();
      expect(committedAtEnqueue.get(jobId), `${jobId} was enqueued before its row committed`).toBe(true);
    }
  });

  it('single-device run commits every job row before enqueueing its dispatch (#6597)', async () => {
    const { createdIn, committedAtEnqueue, openContextsAtEnqueue } = trackCreateAndEnqueueContexts();
    selectMock.mockReturnValueOnce(makeSelectChain([{ id: DEVICE_ID, status: 'online' }]));
    vi.mocked(resolveBackupConfigForDevice).mockResolvedValueOnce({
      settings: null,
      featureLinkId: 'feature-1',
      configId: 'config-1',
      selectionSpecs: [
        { backupMode: 'file', targets: { paths: ['C:\\Data'], excludes: [] } },
        { backupMode: 'system_image', targets: { volumes: ['C:'] } },
      ],
      selectionError: null,
      inlineSettings: null,
      resolvedTimezone: 'UTC',
    } as any);

    const res = await app.request(`/jobs/run/${DEVICE_ID}`, { method: 'POST' });

    expect(res.status).toBe(201);
    expect(enqueueBackupDispatchMock).toHaveBeenCalledTimes(2);
    for (const [jobId, ctx] of createdIn) {
      expect(ctx, `${jobId} was not created in its own committed transaction`).toBeDefined();
      expect(committedAtEnqueue.get(jobId), `${jobId} was enqueued before its row committed`).toBe(true);
      // #7213: the Redis enqueue must not hold a pooled DB connection.
      expect(openContextsAtEnqueue.get(jobId), `${jobId} was enqueued inside a held DB context`).toBe(0);
    }
  });
});

function makeJob(overrides: Record<string, unknown> = {}) {
  return {
    id: JOB_ID,
    orgId: 'org-a',
    configId: 'config-1',
    deviceId: DEVICE_ID,
    featureLinkId: null,
    policyId: null,
    snapshotId: null,
    status: 'completed',
    type: 'manual',
    startedAt: null,
    completedAt: null,
    totalSize: null,
    transferredSize: null,
    fileCount: null,
    totalFiles: null,
    lastProgressAt: null,
    lastKeepaliveAt: null,
    referencedSize: null,
    referencedFiles: null,
    errorCount: null,
    errorLog: null,
    createdAt: new Date('2026-04-01T00:00:00Z'),
    updatedAt: new Date('2026-04-01T00:00:00Z'),
    ...overrides,
  };
}
