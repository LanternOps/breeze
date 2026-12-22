/**
 * POST /backup/jobs/bulk (#7947 W8a): the request-level gates run once, then
 * every job goes through the same cancel the row route uses
 * (services/backupJobCancel.ts), each in its own transaction.
 *
 * The DB is an in-memory fake of the two tables the cancel reads, so the real
 * service runs: org and site checks, the status checks and the guarded update.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { BACKUP_JOB_BULK_MAX } from '@breeze/shared';

type Job = { id: string; orgId: string; deviceId: string; status: string; catchUpUntil: Date | null; [k: string]: unknown };
type Device = { id: string; orgId: string; siteId: string | null };
type Cond = { op: string; column?: string; value?: unknown; values?: unknown[]; conditions?: Cond[] };

const h = vi.hoisted(() => ({
  jobs: [] as Job[],
  devices: [] as Device[],
  contexts: [] as unknown[],
  gate: { permission: 0, mfa: 0, permissionDenied: false, mfaDenied: false },
  removeQueuedBackupDispatch: vi.fn(),
  queueBackupStopCommand: vi.fn(),
  writeRouteAudit: vi.fn(),
  failSelectForJob: null as string | null,
  beforeUpdate: null as null | (() => void),
}));

function flatten(cond: Cond | undefined, out: Cond[] = []): Cond[] {
  if (!cond) return out;
  if (cond.op === 'and') for (const c of cond.conditions ?? []) flatten(c, out);
  else out.push(cond);
  return out;
}
function eqValue(cond: Cond | undefined, column: string): unknown {
  return flatten(cond).find((c) => c.op === 'eq' && c.column === column)?.value;
}

vi.mock('../../db', () => {
  const select = () => {
    let table = '';
    let cond: Cond | undefined;
    const chain = {
      from(t: { __table: string }) { table = t.__table; return chain; },
      where(c: Cond) { cond = c; return chain; },
      async limit() {
        if (table === 'backup_jobs') {
          const id = eqValue(cond, 'backup_jobs.id');
          if (h.failSelectForJob === id) throw new Error('connection reset');
          const job = h.jobs.find((j) => j.id === id && j.orgId === eqValue(cond, 'backup_jobs.org_id'));
          return job ? [{ ...job }] : [];
        }
        if (table === 'devices') {
          const device = h.devices.find((d) => d.id === eqValue(cond, 'devices.id') && d.orgId === eqValue(cond, 'devices.org_id'));
          return device ? [{ siteId: device.siteId }] : [];
        }
        throw new Error(`unexpected table ${table}`);
      },
    };
    return chain;
  };
  const update = () => {
    let values: Record<string, unknown> = {};
    let cond: Cond | undefined;
    const chain = {
      set(v: Record<string, unknown>) { values = v; return chain; },
      where(c: Cond) { cond = c; return chain; },
      async returning() {
        h.beforeUpdate?.();
        const statuses = flatten(cond).find((c) => c.op === 'inArray')?.values ?? [];
        const job = h.jobs.find((j) => j.id === eqValue(cond, 'backup_jobs.id') && statuses.includes(j.status));
        if (!job) return [];
        Object.assign(job, values);
        return [{ ...job }];
      },
    };
    return chain;
  };
  return {
    db: { select, update },
    runOutsideDbContext: vi.fn(async (fn: () => unknown) => fn()),
    withDbAccessContext: vi.fn(async (ctx: unknown, fn: () => unknown) => {
      h.contexts.push(ctx);
      return fn();
    }),
  };
});

vi.mock('../../db/schema', () => ({
  backupJobs: {
    __table: 'backup_jobs',
    id: 'backup_jobs.id',
    orgId: 'backup_jobs.org_id',
    status: 'backup_jobs.status',
    seedResult: 'backup_jobs.seed_result',
    seedOrdinal: 'backup_jobs.seed_ordinal',
  },
  devices: { __table: 'devices', id: 'devices.id', orgId: 'devices.org_id', siteId: 'devices.site_id' },
}));

vi.mock('drizzle-orm', () => ({
  and: (...conditions: unknown[]) => ({ op: 'and', conditions }),
  eq: (column: unknown, value: unknown) => ({ op: 'eq', column, value }),
  inArray: (column: unknown, values: unknown[]) => ({ op: 'inArray', column, values }),
  sql: Object.assign(() => ({ op: 'sql' }), { join: (v: unknown[]) => v }),
}));

vi.mock('../../middleware/auth', () => ({
  requireScope: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: () => Promise<void>) => {
    h.gate.permission += 1;
    if (resource !== 'devices' || action !== 'execute' || h.gate.permissionDenied) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: () => Promise<void>) => {
    h.gate.mfa += 1;
    if (h.gate.mfaDenied) return c.json({ error: 'MFA required' }, 403);
    return next();
  }),
  dbAccessContextFromAuth: vi.fn((auth: { orgId: string | null }) => ({ fromAuth: true, orgId: auth.orgId })),
}));

vi.mock('../../services/auditEvents', () => ({ writeRouteAuditAsync: h.writeRouteAudit }));
vi.mock('../../jobs/backupEnqueue', () => ({ removeQueuedBackupDispatch: h.removeQueuedBackupDispatch }));
vi.mock('../../services/commandQueue', () => ({ queueBackupStopCommand: h.queueBackupStopCommand }));

import { jobsBulkRoutes } from './jobsBulk';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SITE_1 = '11111111-1111-4111-8111-111111111111';
const SITE_2 = '22222222-2222-4222-8222-222222222222';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let authState: Record<string, unknown>;
let permissionsState: Record<string, unknown> | undefined;

function orgAuth() {
  return {
    user: { id: 'user-1', email: 'tech@example.com' },
    scope: 'organization',
    orgId: ORG_A,
    partnerId: null,
    accessibleOrgIds: [ORG_A],
    canAccessOrg: (orgId: string) => orgId === ORG_A,
  };
}

function partnerAuth(orgIds: string[]) {
  return {
    user: { id: 'user-2', email: 'msp@example.com' },
    scope: 'partner',
    orgId: null,
    partnerId: 'partner-1',
    accessibleOrgIds: orgIds,
    canAccessOrg: (orgId: string) => orgIds.includes(orgId),
  };
}

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', authState as never);
    if (permissionsState) c.set('permissions', permissionsState as never);
    await next();
  });
  app.route('/', jobsBulkRoutes);
  return app;
}

function post(body: unknown, query = '') {
  return buildApp().request(`/jobs/bulk${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function addJob(n: number, status: string, opts: Partial<Job> = {}): Job {
  const job: Job = { id: id(n), orgId: ORG_A, deviceId: `device-${n}`, status, catchUpUntil: null, ...opts };
  h.jobs.push(job);
  if (!h.devices.some((d) => d.id === job.deviceId)) {
    h.devices.push({ id: job.deviceId, orgId: job.orgId, siteId: SITE_1 });
  }
  return job;
}

function audits() {
  return h.writeRouteAudit.mock.calls.map((call) => call[1] as { action: string; resourceId: string; details: Record<string, unknown> });
}

beforeEach(() => {
  h.jobs.length = 0;
  h.devices.length = 0;
  h.contexts.length = 0;
  h.gate.permission = 0;
  h.gate.mfa = 0;
  h.gate.permissionDenied = false;
  h.gate.mfaDenied = false;
  h.failSelectForJob = null;
  h.beforeUpdate = null;
  h.writeRouteAudit.mockReset();
  h.removeQueuedBackupDispatch.mockReset().mockResolvedValue(true);
  h.queueBackupStopCommand.mockReset().mockResolvedValue({});
  authState = orgAuth();
  permissionsState = undefined;
});

describe('POST /backup/jobs/bulk request-level gates', () => {
  it('checks devices.execute and MFA once for the whole batch', async () => {
    addJob(1, 'pending');
    addJob(2, 'pending');
    addJob(3, 'running');

    const res = await post({ action: 'cancel', ids: [id(1), id(2), id(3)] });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(h.gate).toMatchObject({ permission: 1, mfa: 1 });
  });

  it('refuses without devices.execute and reads nothing', async () => {
    addJob(1, 'pending');
    h.gate.permissionDenied = true;

    const res = await post({ action: 'cancel', ids: [id(1)] });

    expect(res.status).toBe(403);
    expect(h.contexts).toHaveLength(0);
    expect(h.jobs[0]!.status).toBe('pending');
  });

  it('refuses without an MFA session and reads nothing', async () => {
    addJob(1, 'pending');
    h.gate.mfaDenied = true;

    const res = await post({ action: 'cancel', ids: [id(1)] });

    expect(res.status).toBe(403);
    expect(h.contexts).toHaveLength(0);
  });

  it('needs one resolved organization: a partner caller over several organizations without ?orgId= is 400', async () => {
    authState = partnerAuth([ORG_A, ORG_B]);
    addJob(1, 'pending');

    const res = await post({ action: 'cancel', ids: [id(1)] });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'orgId is required for this scope' });
    expect(h.contexts).toHaveLength(0);
  });

  it('an organization the caller cannot reach is refused before the body is read', async () => {
    addJob(1, 'pending', { orgId: ORG_B });

    const res = await post({ action: 'cancel', ids: [id(1)] }, `?orgId=${ORG_B}`);

    expect(res.status).toBe(400);
    expect(h.contexts).toHaveLength(0);
    expect(h.jobs[0]!.status).toBe('pending');
  });

  it.each([
    ['an unknown action', { action: 'retry', ids: [id(1)] }],
    ['no ids', { action: 'cancel', ids: [] }],
    ['an id that is not a uuid', { action: 'cancel', ids: ['job-1'] }],
    ['a repeated id', { action: 'cancel', ids: [id(1), id(1)] }],
    [`more than ${BACKUP_JOB_BULK_MAX} ids`, { action: 'cancel', ids: Array.from({ length: BACKUP_JOB_BULK_MAX + 1 }, (_, i) => id(i + 1)) }],
    ['a body that is not JSON', undefined],
  ])('refuses %s with 400 and writes nothing', async (_label, body) => {
    addJob(1, 'pending');

    const res = await post(body);

    expect(res.status).toBe(400);
    expect(h.contexts).toHaveLength(0);
    expect(h.jobs[0]!.status).toBe('pending');
  });

  it(`accepts exactly ${BACKUP_JOB_BULK_MAX} ids`, async () => {
    const ids = Array.from({ length: BACKUP_JOB_BULK_MAX }, (_, i) => id(i + 1));

    const res = await post({ action: 'cancel', ids });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ total: BACKUP_JOB_BULK_MAX, skipped: BACKUP_JOB_BULK_MAX });
  });
});

describe('POST /backup/jobs/bulk per job', () => {
  it('cancels each job in its own transaction under the caller\'s own scope', async () => {
    addJob(1, 'pending');
    addJob(2, 'running');

    const res = await post({ action: 'cancel', ids: [id(1), id(2)] });

    expect(res.status).toBe(200);
    expect(h.contexts).toEqual([{ fromAuth: true, orgId: ORG_A }, { fromAuth: true, orgId: ORG_A }]);
    expect(h.jobs.map((j) => j.status)).toEqual(['cancelled', 'cancelled']);
  });

  it('another organization\'s job and a missing job are both NOT_FOUND, and nothing of theirs changes', async () => {
    addJob(1, 'pending', { orgId: ORG_B });

    const res = await post({ action: 'cancel', ids: [id(1), id(9)] });

    const body = await res.json();
    expect(body).toMatchObject({
      total: 2, succeeded: 0, unchanged: 0, skipped: 2, failed: 0,
      skippedReasons: { NOT_FOUND: 2 },
      results: [
        { id: id(1), outcome: 'skipped', code: 'NOT_FOUND' },
        { id: id(9), outcome: 'skipped', code: 'NOT_FOUND' },
      ],
    });
    expect(h.jobs[0]!.status).toBe('pending');
    expect(audits()).toHaveLength(0);
  });

  it('a partner caller acts only in the organization it chose with ?orgId=', async () => {
    authState = partnerAuth([ORG_A, ORG_B]);
    addJob(1, 'pending', { orgId: ORG_A });
    addJob(2, 'pending', { orgId: ORG_B });

    const res = await post({ action: 'cancel', ids: [id(1), id(2)] }, `?orgId=${ORG_B}`);

    expect(await res.json()).toMatchObject({
      succeeded: 1, skipped: 1,
      results: [
        { id: id(1), outcome: 'skipped', code: 'NOT_FOUND' },
        { id: id(2), outcome: 'succeeded' },
      ],
    });
    expect(h.jobs.map((j) => j.status)).toEqual(['pending', 'cancelled']);
  });

  it('a job on a device in a site the user cannot reach is SITE_DENIED, read from the device\'s current site', async () => {
    permissionsState = { allowedSiteIds: [SITE_1] };
    addJob(1, 'pending');
    addJob(2, 'pending');
    // The device moved to a site outside the caller's ceiling after the job was created.
    h.devices.find((d) => d.id === 'device-2')!.siteId = SITE_2;

    const res = await post({ action: 'cancel', ids: [id(1), id(2)] });

    expect(await res.json()).toMatchObject({
      succeeded: 1, skipped: 1, skippedReasons: { SITE_DENIED: 1 },
      results: [{ id: id(1), outcome: 'succeeded' }, { id: id(2), outcome: 'skipped', code: 'SITE_DENIED' }],
    });
    expect(h.jobs.map((j) => j.status)).toEqual(['cancelled', 'pending']);
  });

  it('a site-limited caller is SITE_DENIED for a device with no site', async () => {
    permissionsState = { allowedSiteIds: [SITE_1] };
    addJob(1, 'pending');
    h.devices[0]!.siteId = null;

    const res = await post({ action: 'cancel', ids: [id(1)] });

    expect(await res.json()).toMatchObject({ skippedReasons: { SITE_DENIED: 1 } });
    expect(h.jobs[0]!.status).toBe('pending');
  });

  it.each(['completed', 'failed', 'partial'])('a %s job is NOT_CANCELABLE', async (status) => {
    addJob(1, status);

    const res = await post({ action: 'cancel', ids: [id(1)] });

    expect(await res.json()).toMatchObject({
      skipped: 1, skippedReasons: { NOT_CANCELABLE: 1 },
      results: [{ id: id(1), outcome: 'skipped', code: 'NOT_CANCELABLE' }],
    });
    expect(h.jobs[0]!.status).toBe(status);
    expect(audits()).toHaveLength(0);
  });

  it('a job that finished between the read and the update is NOT_CANCELABLE', async () => {
    const job = addJob(1, 'running');
    // The agent reports the job finished after the cancel read it.
    h.beforeUpdate = () => { job.status = 'completed'; };

    const res = await post({ action: 'cancel', ids: [id(1)] });

    expect(await res.json()).toMatchObject({ results: [{ id: id(1), outcome: 'skipped', code: 'NOT_CANCELABLE' }] });
    expect(audits()).toHaveLength(0);
  });

  it('a running job whose stop signal was not sent is succeeded with STOP_SIGNAL_NOT_SENT', async () => {
    addJob(1, 'running');
    h.queueBackupStopCommand.mockResolvedValue({ error: 'Backup stop could not be dispatched immediately' });

    const res = await post({ action: 'cancel', ids: [id(1)] });

    expect(await res.json()).toMatchObject({
      succeeded: 1, skipped: 0, skippedReasons: {},
      results: [{ id: id(1), outcome: 'succeeded', code: 'STOP_SIGNAL_NOT_SENT' }],
    });
    expect(h.jobs[0]!.status).toBe('cancelled');
  });

  it('a running job whose stop signal threw is succeeded with STOP_SIGNAL_NOT_SENT', async () => {
    addJob(1, 'running');
    h.queueBackupStopCommand.mockRejectedValue(new Error('redis down'));

    const res = await post({ action: 'cancel', ids: [id(1)] });

    expect(await res.json()).toMatchObject({ results: [{ id: id(1), outcome: 'succeeded', code: 'STOP_SIGNAL_NOT_SENT' }] });
  });

  it('a running job whose stop signal was sent is succeeded with no code', async () => {
    addJob(1, 'running');

    const res = await post({ action: 'cancel', ids: [id(1)] });

    const body = await res.json();
    expect(body.results).toEqual([{ id: id(1), outcome: 'succeeded' }]);
    expect(h.queueBackupStopCommand).toHaveBeenCalledWith('device-1', { userId: 'user-1', jobId: id(1) });
  });

  it('a pending job removed from the queue sends no stop, as the row route does', async () => {
    addJob(1, 'pending');

    await post({ action: 'cancel', ids: [id(1)] });

    expect(h.removeQueuedBackupDispatch).toHaveBeenCalledWith(id(1));
    expect(h.queueBackupStopCommand).not.toHaveBeenCalled();
  });

  it('a pending job whose dispatch had left the queue and whose stop failed is succeeded with no code, as the row route gives no warning', async () => {
    addJob(1, 'pending');
    h.removeQueuedBackupDispatch.mockResolvedValue(false);
    h.queueBackupStopCommand.mockResolvedValue({ error: 'Backup stop could not be dispatched immediately' });

    const body = await (await post({ action: 'cancel', ids: [id(1)] })).json();

    expect(h.queueBackupStopCommand).toHaveBeenCalledTimes(1);
    expect(body.results).toEqual([{ id: id(1), outcome: 'succeeded' }]);
  });

  it('a pending job waiting for its device sends no stop (#11013)', async () => {
    addJob(1, 'pending', { catchUpUntil: new Date(Date.now() + 3_600_000) });
    h.removeQueuedBackupDispatch.mockResolvedValue(false);

    await post({ action: 'cancel', ids: [id(1)] });

    expect(h.queueBackupStopCommand).not.toHaveBeenCalled();
  });

  it('an already-cancelled job is unchanged, so a repeated request reports what the first one did', async () => {
    addJob(1, 'pending');
    addJob(2, 'running');

    const first = await (await post({ action: 'cancel', ids: [id(1), id(2)] })).json();
    h.writeRouteAudit.mockClear();
    const second = await (await post({ action: 'cancel', ids: [id(1), id(2)] })).json();

    expect(first).toMatchObject({ succeeded: 2, unchanged: 0 });
    expect(second).toMatchObject({
      total: 2, succeeded: 0, unchanged: 2, skipped: 0, failed: 0,
      results: [{ id: id(1), outcome: 'unchanged' }, { id: id(2), outcome: 'unchanged' }],
    });
    expect(audits()).toHaveLength(0);
  });

  it('one job that throws is failed and does not stop the next', async () => {
    addJob(1, 'pending');
    addJob(2, 'pending');
    addJob(3, 'pending');
    h.failSelectForJob = id(2);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await post({ action: 'cancel', ids: [id(1), id(2), id(3)] });

    expect(await res.json()).toMatchObject({
      total: 3, succeeded: 2, failed: 1,
      results: [
        { id: id(1), outcome: 'succeeded' },
        { id: id(2), outcome: 'failed' },
        { id: id(3), outcome: 'succeeded' },
      ],
    });
    expect(h.jobs.map((j) => j.status)).toEqual(['cancelled', 'pending', 'cancelled']);
    errorSpy.mockRestore();
  });

  it('backup.job.cancel audits carry one batchId, one per cancelled job', async () => {
    addJob(1, 'pending');
    addJob(2, 'running');
    addJob(3, 'completed');

    const body = await (await post({ action: 'cancel', ids: [id(1), id(2), id(3)] })).json();

    expect(body.batchId).toEqual(expect.any(String));
    const rows = audits();
    expect(rows.map((r) => r.resourceId)).toEqual([id(1), id(2)]);
    for (const row of rows) {
      expect(row.action).toBe('backup.job.cancel');
      expect(row.details).toMatchObject({ batchId: body.batchId });
    }
  });

  it('#14729: waits for each job\'s audit write to finish before the next job starts', async () => {
    addJob(1, 'pending');
    addJob(2, 'pending');
    const order: string[] = [];
    h.removeQueuedBackupDispatch.mockImplementation(async (jobId: string) => { order.push(`cancel:${jobId}`); return true; });
    h.writeRouteAudit.mockImplementation(async (_c: unknown, event: { resourceId: string }) => {
      // A slow insert: the next job must still wait for it.
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push(`audited:${event.resourceId}`);
    });

    await post({ action: 'cancel', ids: [id(1), id(2)] });

    expect(order).toEqual([`cancel:${id(1)}`, `audited:${id(1)}`, `cancel:${id(2)}`, `audited:${id(2)}`]);
  });

  it('#14729: an audit write that throws is logged and the job stays succeeded; the next job is still cancelled and audited', async () => {
    addJob(1, 'pending');
    addJob(2, 'pending');
    h.writeRouteAudit.mockImplementation(async (_c: unknown, event: { resourceId: string }) => {
      if (event.resourceId === id(1)) throw new Error('audit insert failed');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const body = await (await post({ action: 'cancel', ids: [id(1), id(2)] })).json();

    expect(body).toMatchObject({ succeeded: 2, failed: 0, results: [{ id: id(1), outcome: 'succeeded' }, { id: id(2), outcome: 'succeeded' }] });
    expect(audits().map((r) => r.resourceId)).toEqual([id(1), id(2)]);
    expect(errorSpy).toHaveBeenCalledWith('[runBulkItems] onItemCommitted failed:', expect.objectContaining({ batchId: body.batchId, item: id(1) }));
    errorSpy.mockRestore();
  });

  it('counts add up to the total', async () => {
    addJob(1, 'pending');
    addJob(2, 'cancelled');
    addJob(3, 'completed');

    const body = await (await post({ action: 'cancel', ids: [id(1), id(2), id(3), id(4)] })).json();

    expect(body).toMatchObject({ total: 4, succeeded: 1, unchanged: 1, skipped: 2, failed: 0 });
    expect(body.results).toHaveLength(4);
  });
});
