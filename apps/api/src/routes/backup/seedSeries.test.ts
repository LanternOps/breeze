import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { drizzle } from 'drizzle-orm/postgres-js';
import { backupSeedSeries } from '../../db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono, type Context, type Next } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../../middleware/auth';
import { querySeedSeries } from '../../services/aiToolsBackupSeed';
import { finishOutstandingRead, seedSeriesRoutes } from './seedSeries';

const orgId = 'aaaa1111-1111-4111-8111-111111111111';
const deviceId = 'bbbb1111-1111-4111-8111-111111111111';
const id = 'cccc1111-1111-4111-8111-111111111111';
const siteId = 'dddd1111-1111-4111-8111-111111111111';
const series = { id, orgId, deviceId, phase: 'seeding', hold: null, epoch: 1, baseSnapshotDbId: 'base',
  storageIdentity: 's3::::bucket', layoutFingerprint: 'internal', outstandingFiles: 1 };
const url = '/seed-series/' + id;
const { select, update, stop, audit, open, resolve } = vi.hoisted(() => ({
  select: vi.fn(), update: vi.fn(), stop: vi.fn(), audit: vi.fn(), open: vi.fn(), resolve: vi.fn(),
}));
const { rateLimiter, removeDispatch } = vi.hoisted(() => ({ rateLimiter: vi.fn(), removeDispatch: vi.fn() }));
vi.mock('../../services/rate-limit', () => ({ rateLimiter }));
vi.mock('../../services/redis', () => ({ getRedis: () => ({}) }));
vi.mock('../../jobs/backupEnqueue', () => ({ removeQueuedBackupDispatch: removeDispatch }));
vi.mock('../../db', () => ({
  db: { select, update },
  hasDbAccessContext: () => false,
  withDbAccessContext: (_ctx: unknown, fn: () => Promise<unknown>) => fn(),
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('../../services/commandQueue', () => ({ queueBackupStopCommand: stop }));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: audit }));
vi.mock('../../services/recoveryBootstrap', () => ({ resolveSnapshotProviderConfig: resolve }));
vi.mock('../../services/backupSnapshotStorage', () => ({
  openBackupObjectStream: open, MANIFEST_STREAM_MAX_BYTES: 1024 ** 3,
  backupSnapshotManifestKey: (s: string) => 'snapshots/' + s + '/manifest.json',
}));
vi.mock('../../middleware/auth', () => ({
  dbAccessContextFromAuth: vi.fn(),
  requireScope: () => (_c: Context, next: Next) => next(),
  requirePermission: (resource: string, action: string) => (c: Context, next: Next) =>
    c.req.header('grant') === resource + ':' + action ? next() : c.json({}, 403),
  requireMfa: () => (c: Context, next: Next) => c.req.header('mfa') === 'yes' ? next() : c.json({}, 428),
}));

let inRequest = false;
const app = new Hono();
app.use('/seed-series/:id/outstanding', finishOutstandingRead);
app.use('*', async (c, next) => {
  c.set('auth', { scope: 'organization', orgId, accessibleOrgIds: [orgId], user: { id: 'operator' } } as never);
  c.set('permissions', { allowedSiteIds: [siteId] } as never);
  inRequest = true;
  try { await next(); } finally { inRequest = false; }
});
app.route('/', seedSeriesRoutes);
const get = (path: string) => app.request(path, { headers: { grant: 'backup:read' } });
const post = (action: string, grant = 'devices:execute', mfa = 'yes') =>
  app.request(url + '/' + action, { method: 'POST', headers: { grant, mfa } });

function chain(rows: unknown[]) {
  const q = Object.assign(Promise.resolve(rows), {
    from: vi.fn().mockReturnThis(), leftJoin: vi.fn().mockReturnThis(), innerJoin: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(), returning: vi.fn().mockReturnThis(), set: vi.fn().mockReturnThis(),
  });
  return q;
}

beforeEach(() => {
  vi.resetAllMocks();
  rateLimiter.mockResolvedValue({ allowed: true });
});

describe('seed series', () => {
  it.each(['list', 'pause', 'resume'])('returns the current complete restore point on %s', async action => {
    const restorePointAt = '2026-12-18T14:30:00.000Z';
    const row = {...series, laterSeries: true, restorePointAt};
    const result = chain([row]);
    select.mockReturnValueOnce(chain([{id: deviceId, series: {...series, hold: action === 'resume' ? 'paused' : null}}]))
      .mockReturnValueOnce(action === 'list' ? result : chain([]));
    update.mockReturnValueOnce(result);
    const res = action === 'list' ? await get('/seed-series?deviceId=' + deviceId) : await post(action);
    const {data} = await res.json();
    expect(action === 'list' ? data[0] : data).toMatchObject({laterSeries: true, restorePointAt});
    const projection = action === 'list' ? select.mock.calls[1]![0] : result.returning.mock.calls[0]![0];
    expect(new PgDialect().sqlToQuery(projection.laterSeries).sql).toContain('protectedSeriesId');
    expect(new PgDialect().sqlToQuery(projection.restorePointAt).sql).toContain("proof.status = 'verified'");
  });

  it('looks up the owners for the organization list as a set', async () => {
    const result = chain([]);
    select.mockReturnValueOnce(result);
    const {listOpenSeedSeries} = await import('../../services/backupSeedReads');
    await listOpenSeedSeries({orgId});
    const projection = select.mock.calls[0]![0];
    expect(new PgDialect().sqlToQuery(projection.laterSeries).sql)
      .not.toContain('pin.device_id = backup_seed_series.device_id');
    expect(result.leftJoin).toHaveBeenCalledOnce();
    const points = new PgDialect().sqlToQuery(result.leftJoin.mock.calls[0]![0]);
    expect(points.sql).toContain("proof.status = 'verified'");
    expect(points.params).toContain(orgId);
  });

  it('includes files checked by the running job separately from coverage', async () => {
    const activeJob = { phase: 'checking', phaseFiles: 1234 };
    select.mockReturnValueOnce(chain([{ id: deviceId }])).mockReturnValueOnce(chain([{ ...series, activeJob }]));
    const res = await get('/seed-series?deviceId=' + deviceId);
    expect((await res.json()).data).toMatchObject([{ jobPhase: 'checking', phaseFiles: 1234 }]);
  });

  it.each([[null, 512, true], [0, 0, false], [12, 12, false]])('displays checkpoint bytes only while coverage is reset (%s)', async (bytesCovered, expected, recalculating) => {
    const activeJob = {phase: 'waiting_for_previous_writer', writerWaitUntil: '2027-01-01T10:00:00Z'};
    select.mockReturnValueOnce(chain([{ id: deviceId }])).mockReturnValueOnce(chain([{
      ...series, filesCoveredOnly: 7, filesCovered: 9, bytesCovered, checkpointBytes: 512, activeJob,
    }]));
    const res = await get('/seed-series?deviceId=' + deviceId);
    expect((await res.json()).data).toMatchObject([{
      filesCoveredOnly: 7, filesCovered: 9, bytesCovered: expected, bytesRecalculating: recalculating, jobPhase: activeJob.phase, writerWaitUntil: activeJob.writerWaitUntil,
    }]);
  });

  it.each(['pause', 'resume'])('returns the checkpoint display fallback on %s', async action => {
    select.mockReturnValueOnce(chain([{ series: { ...series, hold: action === 'pause' ? null : 'paused' } }]))
      .mockReturnValueOnce(chain([]));
    const q = chain([{ ...series, bytesCovered: null, checkpointBytes: 512 }]);
    update.mockReturnValueOnce(q);
    expect((await (await post(action)).json()).data).toMatchObject({ bytesCovered: 512, bytesRecalculating: true });
    const query = drizzle.mock().update(backupSeedSeries).set({ hold: null }).returning(q.returning.mock.calls[0]![0]).toSQL();
    expect(query.sql).toContain('b.seed_series_id = "backup_seed_series"."id"');
    expect(query.sql).toContain("j.seed_result->>'seedFilesCoveredOnly'");
    expect(query.sql).toContain("b.coverage_kind = 'seed_checkpoint'");
  });

  it('only reuses bytes from a checkpoint belonging to this series', async () => {
    select.mockReturnValueOnce(chain([{id: deviceId}])).mockReturnValueOnce(chain([series]));
    await get('/seed-series?deviceId=' + deviceId);
    const columns = select.mock.calls[1]![0];
    const files = new PgDialect().sqlToQuery(columns.filesCoveredOnly);
    expect(files.sql).toContain("j.seed_result->>'seedFilesCoveredOnly'");
    expect(files.sql).toContain('b.id = "backup_seed_series"."base_snapshot_db_id"');
    expect(files.sql).toContain('j.id = b.job_id');
    const query = new PgDialect().sqlToQuery(columns.checkpointBytes);
    expect(query.sql).toContain('b.seed_series_id = "backup_seed_series"."id"');
    expect(query.sql).toContain("b.coverage_kind = 'seed_checkpoint'");
  });

  it('shows the active writer wait alongside the series phase', async () => {
    select.mockReturnValueOnce(chain([{ id: deviceId }])).mockReturnValueOnce(chain([{...series, writerPhase: 'waiting_for_previous_writer'}]));
    const res = await get('/seed-series?deviceId=' + deviceId);
    expect((await res.json()).data).toMatchObject([{ phase: 'seeding', writerPhase: 'waiting_for_previous_writer' }]);
  });

  it('lists only the requested device and omits storage internals', async () => {
    const list = chain([series]);
    select.mockReturnValueOnce(chain([{ id: deviceId }])).mockReturnValueOnce(list);
    const res = await get('/seed-series?deviceId=' + deviceId);
    expect(res.status).toBe(200);
    const body = await res.json() as { data: object[] };
    const query = new PgDialect().sqlToQuery(list.where.mock.calls[0]![0]);
    expect(query.sql).toContain('"backup_seed_series"."device_id" = $' + (query.params.indexOf(deviceId) + 1));
    expect(body.data).toMatchObject([{ id, deviceId, phase: 'seeding', outstandingFiles: 1 }]);
    expect(body.data[0]).not.toHaveProperty('storageIdentity');
    expect(body.data[0]).not.toHaveProperty('layoutFingerprint');
  });

  it('rejects unauthorized, invalid and foreign org requests before reading', async () => {
    expect((await app.request(url + '/outstanding')).status).toBe(403);
    expect((await get('/seed-series')).status).toBe(400);
    expect((await get('/seed-series/x/outstanding')).status).toBe(400);
    expect((await get(url + '/outstanding?orgId=' + deviceId)).status).toBe(400);
    for (const action of ['pause', 'resume']) {
      expect((await post(action, 'backup:read')).status).toBe(403);
      expect((await post(action, 'devices:execute', 'no')).status).toBe(428);
    }
    expect(select).not.toHaveBeenCalled();
  });

  it.each(['list', 'outstanding', 'pause', 'resume'])('excludes devices outside the allowed site on %s', async action => {
    const lookup = chain([]);
    select.mockReturnValueOnce(lookup);
    const res = action === 'list' ? await get('/seed-series?deviceId=' + deviceId)
      : action === 'outstanding' ? await get(url + '/outstanding') : await post(action);
    const query = new PgDialect().sqlToQuery(lookup.where.mock.calls[0]![0]);
    expect(query.sql).toContain('"devices"."site_id" in');
    expect(query.params).toContain(siteId);
    expect(res.status).toBe(action === 'list' ? 403 : 404);
    if (action !== 'list') expect(await res.json()).toEqual({ error: 'Series not found' });
    expect(select).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it('returns 404 on a missing series', async () => {
    select.mockReturnValue(chain([]));
    expect((await post('resume')).status).toBe(404);
    expect((await get(url + '/outstanding')).status).toBe(404);
  });

  it.each([true, false])('pauses and targets only the running job, stop delivered %s', async ok => {
    select.mockReturnValueOnce(chain([{ series }])).mockReturnValueOnce(chain([{ id: 'job' }]));
    const q = chain([{ ...series, hold: 'paused' }]);
    update.mockReturnValue(q);
    stop.mockImplementation(async () => { if (!ok) throw Error('offline'); return {}; });
    const res = await post('pause');
    expect(res.status).toBe(200);
    expect(q.set).toHaveBeenCalledWith(expect.objectContaining({ hold: 'paused' }));
    expect(stop).toHaveBeenCalledWith(deviceId, { jobId: 'job', userId: 'operator' });
    expect(audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId, action: 'backup.seed.pause', resourceId: id, details: expect.objectContaining({ stopQueued: ok }),
    }));
    if (!ok) expect(await res.json()).toHaveProperty('warning');
  });

  it.each([
    { removed: false, catchUpUntil: null, sent: true },
    { removed: true, catchUpUntil: null, sent: false },
    { removed: false, catchUpUntil: new Date(), sent: false },
  ])('pauses pending slices with job-cancel stop rules, case %#', async ({ removed, catchUpUntil, sent }) => {
    const jobs = chain([{ id: 'job', status: 'pending', catchUpUntil }]);
    select.mockReturnValueOnce(chain([{ series }])).mockReturnValueOnce(jobs);
    const settled = chain([]);
    update.mockReturnValueOnce(chain([{ ...series, hold: 'paused' }])).mockReturnValueOnce(settled);
    removeDispatch.mockResolvedValue(removed);
    stop.mockResolvedValue({});
    const res = await post('pause');
    expect(res.status).toBe(200);
    const query = new PgDialect().sqlToQuery(jobs.where.mock.calls[0]![0]);
    expect(query.params).toEqual(expect.arrayContaining(['pending', 'running']));
    expect(removeDispatch).toHaveBeenCalledWith('job');
    if (removed) expect(settled.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
    else expect(settled.set).not.toHaveBeenCalled();
    if (sent) expect(stop).toHaveBeenCalledWith(deviceId, { jobId: 'job', userId: 'operator' });
    else expect(stop).not.toHaveBeenCalled();
    expect(await res.json()).not.toHaveProperty('warning');
  });

  it.each(['stalled', 'paused', 'unsupported_destination'])('resumes %s', async hold => {
    select.mockReturnValueOnce(chain([{ series: { ...series, hold } }]));
    const q = chain([series]);
    update.mockReturnValue(q);
    expect((await post('resume')).status).toBe(200);
    expect(q.set).toHaveBeenCalledWith(expect.objectContaining({ hold: null, holdReason: null }));
    expect(q.set.mock.calls[0]![0]).not.toHaveProperty('nextEligibleAt');
    if (hold === 'stalled') expect(q.set).toHaveBeenCalledWith(expect.objectContaining({
      stalledSince: null, windowSecondsSinceAdvance: 0, reconcileAttempts: 0,
    }));
    expect(stop).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'backup.seed.resume' }));
  });

  it('resets both stall counters after an intervening operator pause', async () => {
    select.mockReturnValueOnce(chain([{series: {...series, hold: 'paused', stalledSince: new Date()}}]));
    const q = chain([series]);
    update.mockReturnValue(q);
    expect((await post('resume')).status).toBe(200);
    expect(q.set).toHaveBeenCalledWith(expect.objectContaining({
      stalledSince: null, windowSecondsSinceAdvance: 0, reconcileAttempts: 0,
    }));
  });

  it('rejects a concurrent close without sending a stop', async () => {
    select.mockReturnValueOnce(chain([{ series }]));
    update.mockReturnValueOnce(chain([]));
    expect((await post('pause')).status).toBe(409);
    expect(stop).not.toHaveBeenCalled();
  });

  function manifest(bytes: Buffer, sha256 = createHash('sha256').update(bytes).digest('hex'), count: number | null = 1) {
    select.mockReturnValueOnce(chain([{ series: { ...series, outstandingFiles: count } }])).mockReturnValueOnce(chain([{
      keyLayout: 'prefixed_flat', keyPrefix: 'original', snapshotId: 'snap', manifestSha256: sha256,
    }]));
    resolve.mockResolvedValue({ providerType: 's3', providerConfig: { bucket: 'bucket', prefix: 'changed' } });
    open.mockImplementation(async () => {
      if (inRequest) throw Error('still in request transaction');
      return Readable.from((function* () {
        for (let i = 0; i < bytes.length; i += 97) yield bytes.subarray(i, i + 97);
      })());
    });
  }

  it.each([
    ['top-level coverage', { coverage: 'DEEP', files: [] }, 1],
    ['unknown key', { extra: { ignored: 'DEEP' }, files: [] }, 2],
    ['file entry', { files: [{ owner: 'DEEP' }] }, 3],
  ] as const)('aborts excessive nesting in %s before reading the rest', async (_, fields, depth) => {
    const levels = 33 - depth;
    const bytes = Buffer.from(JSON.stringify({ id: 'snap', ...fields, tail: 'x'.repeat(256 * 1024) })
      .replace('"DEEP"', '['.repeat(levels) + ']'.repeat(levels)));
    manifest(bytes);
    let consumed = 0;
    const stream = Readable.from((function* () {
      while (consumed < bytes.length) {
        const chunk = bytes.subarray(consumed, consumed + 16);
        consumed += chunk.length;
        yield chunk;
      }
    })());
    open.mockResolvedValueOnce(stream);
    const res = await get(url + '/outstanding');
    expect(res.status).toBe(502);
    expect(stream.destroyed).toBe(true);
    expect(consumed).toBeLessThan(256);
  });

  it('reads file ownership and outstanding entries at the deepest manifest shape', async () => {
    const outstanding = [{ path: 'a', reason: 'unreadable' }];
    manifest(Buffer.from(JSON.stringify({
      id: 'snap', files: [{ sourcePath: 'b', backupPath: 'snapshots/snap/files/b', owner: { uid: 1, gid: 2 } }],
      coverage: { outstanding },
    })));
    expect(await (await get(url + '/outstanding')).json()).toEqual({ data: outstanding, truncated: false, pendingRoots: [], pendingRootsTruncated: false });
  });

  it.each(['before', 'after'])('caps the total size of pending folders and says so, with the agent flag %s the list', async where => {
    const roots = [...Array.from({ length: 20 }, (_, i) => String(i).padEnd(32768, 'x')), 'short'];
    const flag = { pendingRootsTruncated: false };
    manifest(Buffer.from(JSON.stringify({
      id: 'snap', files: [],
      coverage: where === 'before' ? { ...flag, pendingRoots: roots } : { pendingRoots: roots, ...flag },
    })));
    const body = await (await get(url + '/outstanding')).json();
    expect(body.pendingRoots).toEqual(roots.slice(0, 16));
    expect(body.pendingRootsTruncated).toBe(true);
  });

  it.each([true, false])('streams pending folders with the agent truncation flag %s', async pendingRootsTruncated => {
    const pendingRoots = ['/<b>✔</b>', 'x'.repeat(32768), ...Array(1998).fill('/folder')];
    const outstanding = [{ path: 'a', reason: 'unreadable' }];
    manifest(Buffer.from(JSON.stringify({
      id: 'snap', files: [{ coverage: { pendingRoots: ['decoy'] } }],
      coverage: { pendingRootsTruncated, outstanding, pendingRoots },
    })));
    expect(await (await get(url + '/outstanding')).json()).toEqual({
      data: outstanding, truncated: false, pendingRoots, pendingRootsTruncated,
    });
  });

  it.each([
    'null', 'true', '[""]', '[1]', '[null]', '[{}]', '[[]]', JSON.stringify(['x'.repeat(32769)]),
    JSON.stringify(Array(2001).fill('a')), '[],"pendingRoots":[]', '[],"pendingRootsTruncated":"true"',
    '[],"pendingRootsTruncated":true,"pendingRootsTruncated":false',
  ])('rejects malformed or oversized pending folders, case %#', async raw => {
    manifest(Buffer.from('{"id":"snap","files":[],"coverage":{"pendingRoots":' + raw + '}}'));
    expect((await get(url + '/outstanding')).status).toBe(502);
  });

  it('fails closed without the post-transaction reader', async () => {
    const bare = new Hono();
    bare.use('*', async (c, next) => {
      c.set('auth', { scope: 'organization', orgId, accessibleOrgIds: [orgId], user: { id: 'operator' } } as never);
      await next();
    });
    bare.route('/', seedSeriesRoutes);
    manifest(Buffer.from('{"id":"snap","files":[]}'));
    const res = await bare.request(url + '/outstanding', { headers: { grant: 'backup:read' } });
    expect(res.status).toBe(503);
    expect(open).not.toHaveBeenCalled();
  });

  it.each([{ formatVersion: 4, files: [] }, { files: null }, { files: {} }, {}])(
    'refuses unsupported root manifests, case %#', async fields => {
      manifest(Buffer.from(JSON.stringify({ id: 'snap', ...fields })));
      const res = await get(url + '/outstanding');
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: expect.stringMatching(/not supported yet/i) });
    },
  );

  it.each([null, 0])('does not infer completeness from a count of %s', async count => {
    manifest(Buffer.from('{"id":"snap","files":[],"coverage":{"outstanding":[]}}'), undefined, count);
    const res = await get(url + '/outstanding');
    expect(await res.json()).toEqual({ data: [], truncated: true, pendingRoots: [], pendingRootsTruncated: false });
  });

  it('shares the two checkpoint reads between the route and tool', async () => {
    const counts = new Map<string, number>();
    rateLimiter.mockImplementation(async (_redis, key, max) => {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return { allowed: count <= max, resetAt: new Date(Date.now() + 30000) };
    });
    const auth = { scope: 'organization', orgId, accessibleOrgIds: [orgId], user: { id: 'operator' } } as AuthContext;
    const bytes = Buffer.from('{"id":"snap","files":[]}');
    manifest(bytes);
    expect((await get(url + '/outstanding')).status).toBe(200);
    // The tool still ignores folder metadata, even when the route would reject it.
    manifest(Buffer.from('{"id":"snap","files":[],"coverage":{"pendingRoots":[null]}}'));
    const result = await querySeedSeries({ action: 'list_seed_outstanding', seriesId: id }, auth, 10);
    expect(JSON.parse(result)).toEqual({ data: [], truncated: true });
    manifest(bytes);
    expect((await get(url + '/outstanding')).status).toBe(429);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('limits bucket reads per org and user outside the request transaction', async () => {
    manifest(Buffer.from('{"id":"snap","files":[]}'));
    rateLimiter.mockImplementation(async () => {
      if (inRequest) throw Error('limiter in request transaction');
      return { allowed: false, resetAt: new Date(Date.now() + 30000) };
    });
    const res = await get(url + '/outstanding');
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBeTruthy();
    expect(rateLimiter).toHaveBeenCalledWith(expect.anything(), 'backup-seed-outstanding:' + orgId + ':operator',
      2, 300, 1, { refundOnReject: true });
    expect(open).not.toHaveBeenCalled();
  });

  it('verifies the original key and full digest, returning bounded file paths and reasons only', async () => {
    const entry = { path: 'home/✔', reason: 'unreadable' };
    manifest(Buffer.from(JSON.stringify({
      id: 'snap', files: [{ coverage: { outstanding: [{ path: 'decoy' }] } }],
      extra: 'x'.repeat(100000), coverage: { outstanding: Array(101).fill({ ...entry, extra: 'ignore' }) },
    })));
    const res = await get(url + '/outstanding');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: Array(100).fill(entry), truncated: true, pendingRoots: [], pendingRootsTruncated: false });
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ key: 'original/snapshots/snap/manifest.json' }));
  });

  it('returns no paths for changed bytes', async () => {
    manifest(Buffer.from('{"id":"snap","files":[],"coverage":{"outstanding":[]}}'), 'bad');
    expect((await get(url + '/outstanding')).status).toBe(502);
  });

  it.each([
    '{"coverage":{},"coverage":{}}',
    '{"coverage":{"outstanding":[],"outstanding":[]}}',
    '{"coverage":{"outstanding":[{"path":"a","path":"b","reason":"unreadable"}]}}',
    '{"coverage":{"outstanding":[{"path":"x","reason":"unknown"}]}}',
    '{"coverage":{"outstanding":[{"path":"' + 'x'.repeat(32769) + '","reason":"unreadable"}]}}',
  ])('rejects ambiguous or invalid coverage fields, case %#', async raw => {
    manifest(Buffer.from('{"id":"snap","files":[],' + raw.slice(1)));
    expect((await get(url + '/outstanding')).status).toBe(502);
  });

  it('cannot report an empty list for a promoted checkpoint whose base disappeared', async () => {
    select.mockReturnValueOnce(chain([{ series: { ...series, epoch: 1, baseSnapshotDbId: null, outstandingFiles: null } }]));
    expect((await get(url + '/outstanding')).status).toBe(409);
    expect(open).not.toHaveBeenCalled();
  });

  it('never reads an ordinary first-slice base as a checkpoint', async () => {
    select.mockReturnValueOnce(chain([{ series: { ...series, epoch: 0 } }]));
    expect(await (await get(url + '/outstanding')).json()).toEqual({ data: [], truncated: false, pendingRoots: [], pendingRootsTruncated: false });
    expect(resolve).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});
