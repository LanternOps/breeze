import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { snapshotsRoutes } from './snapshots';

const attachNamesMock = vi.hoisted(() => vi.fn(async (_orgId: string, rows: unknown[]) => rows));
vi.mock('./deviceNames', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./deviceNames')>()),
  attachDeviceNames: (...args: [string, unknown[]]) => attachNamesMock(...args),
}));

const { listDirMock, searchMock } = vi.hoisted(() => ({ listDirMock: vi.fn(), searchMock: vi.fn() }));
vi.mock('../../services/backupSnapshotBrowse', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/backupSnapshotBrowse')>()),
  listSnapshotDirectory: (...args: unknown[]) => listDirMock(...args),
  searchSnapshotFiles: (...args: unknown[]) => searchMock(...args),
}));
import { IndexQueryTimeoutError } from '../../services/backupSnapshotBrowse';

const ORG_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SNAPSHOT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_A = '11111111-1111-4111-8111-111111111111';
const SITE_B = '22222222-2222-4222-8222-222222222222';
let permissionsState: any;

function chainMock(resolvedValue: unknown = []) {
  const chain: Record<string, any> = {};
  for (const method of ['from', 'where', 'limit', 'orderBy', 'returning', 'set', 'leftJoin']) {
    chain[method] = vi.fn(() => Object.assign(Promise.resolve(resolvedValue), chain));
  }
  return Object.assign(Promise.resolve(resolvedValue), chain);
}

const backedUpSystemsMock = vi.hoisted(() => vi.fn(async (): Promise<Array<string | null>> => []));
vi.mock('../../services/vmRestoreEligibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/vmRestoreEligibility')>()),
  backedUpSystems: backedUpSystemsMock,
}));

const selectMock = vi.fn(() => chainMock([]));
const updateMock = vi.fn(() => chainMock([]));
const authorizeResilienceResourcesMock = vi.fn();
// #11026: work deferred until the request's DB context exits; tests run it
// explicitly so they can assert it did not run inside the context.
let afterContextWork: Array<() => unknown> = [];
const runAfterContext = async () => {
  const work = afterContextWork;
  afterContextWork = [];
  for (const run of work) await run();
};
const enqueueHydrationMock = vi.fn(async (..._args: unknown[]) => 'job-1');
// When set, requirePermission grants only these `resource:action` pairs.
let grantedPermissions: Set<string> | null = null;
let authState = {
  principal: { kind: 'user_session' as const },
  user: { id: '11111111-1111-4111-8111-111111111111', email: 'test@example.com', name: 'Test User' },
  scope: 'organization' as const,
  partnerId: null,
  orgId: ORG_ID,
  token: { sub: '11111111-1111-4111-8111-111111111111' },
};

vi.mock('../../db', () => ({
  db: {
    // disableJitForIndexReads before an index read (#12741).
    execute: async () => [],
    select: (...args: unknown[]) => selectMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runAfterDbContextExit: (_label: string, work: () => unknown) => { afterContextWork.push(work); },
}));

const captureExceptionMock = vi.fn();
vi.mock('../../services/sentry', () => ({ captureException: (...args: unknown[]) => captureExceptionMock(...args) }));

// What keeps a snapshot from retention beyond its own flags: a legal hold set
// in a policy for its device, or being its device and configuration's last
// restore point. Resolved against real Postgres in
// backupRetentionBlockers.integration.test.ts; none here unless a test says so.
type BlockersMockResult = { seedProtectedSince?: ReadonlyMap<string, string>; policyHeldDeviceIds: ReadonlySet<string>; keptRestorePointIds: ReadonlySet<string>; keptCompleteIds: ReadonlySet<string> } | null;
type BlockersMockOptions = { keptRestorePoints?: boolean; listedSnapshots?: Array<{ id: string }> } | undefined;
const resolveRetentionBlockersMock = vi.fn(async (_orgId: string, _deviceIds: string[], _options?: BlockersMockOptions): Promise<BlockersMockResult> => ({
  policyHeldDeviceIds: new Set<string>() as ReadonlySet<string>,
  keptRestorePointIds: new Set<string>() as ReadonlySet<string>,
  keptCompleteIds: new Set<string>() as ReadonlySet<string>,
}));
vi.mock('../../services/backupRetentionBlockers', () => ({
  resolveRetentionBlockers: (orgId: string, deviceIds: string[], options?: BlockersMockOptions) =>
    resolveRetentionBlockersMock(orgId, deviceIds, options),
}));

// #11180: the rebuild cooldown's Redis key (SET NX EX), faked with a map so a
// test can let the TTL "elapse" by deleting the key.
const redisFake = vi.hoisted(() => {
  const store = new Map<string, number>();
  return {
    store,
    available: true,
    set: vi.fn(async (key: string, _v: string, _ex: string, ttl: number, nx: string) => {
      if (nx === 'NX' && store.has(key)) return null;
      store.set(key, ttl);
      return 'OK';
    }),
    ttl: vi.fn(async (key: string) => (store.has(key) ? 420 : -2)),
    del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
  };
});
vi.mock('../../services/redis', () => ({ getRedis: () => (redisFake.available ? redisFake : null) }));

vi.mock('../../jobs/backupSnapshotFileIndexWorker', () => ({
  enqueueSnapshotFileIndexHydration: (...args: unknown[]) => enqueueHydrationMock(...args),
}));

vi.mock('../../db/schema', () => ({
  backupConfigs: {
    id: 'backup_configs.id',
    provider: 'backup_configs.provider',
    providerConfig: 'backup_configs.provider_config',
  },
  backupSnapshots: {
    id: 'backup_snapshots.id',
    orgId: 'backup_snapshots.org_id',
    deviceId: 'backup_snapshots.device_id',
    configId: 'backup_snapshots.config_id',
    jobId: 'backup_snapshots.job_id',
    timestamp: 'backup_snapshots.timestamp',
    size: 'backup_snapshots.size',
    fileCount: 'backup_snapshots.file_count',
    label: 'backup_snapshots.label',
    location: 'backup_snapshots.location',
    metadata: 'backup_snapshots.metadata',
    expiresAt: 'backup_snapshots.expires_at',
    legalHold: 'backup_snapshots.legal_hold',
    legalHoldReason: 'backup_snapshots.legal_hold_reason',
    isImmutable: 'backup_snapshots.is_immutable',
    immutableUntil: 'backup_snapshots.immutable_until',
    immutabilityEnforcement: 'backup_snapshots.immutability_enforcement',
    requestedImmutabilityEnforcement: 'backup_snapshots.requested_immutability_enforcement',
    immutabilityFallbackReason: 'backup_snapshots.immutability_fallback_reason',
    snapshotId: 'backup_snapshots.snapshot_id',
  },
  backupSnapshotFiles: {
    snapshotDbId: 'backup_snapshot_files.snapshot_db_id',
    sourcePath: 'backup_snapshot_files.source_path',
    size: 'backup_snapshot_files.size',
    modifiedAt: 'backup_snapshot_files.modified_at',
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.org_id',
    siteId: 'devices.site_id',
  },
  organizations: {
    id: 'organizations.id',
    status: 'organizations.status',
  },
}));

const applyBackupSnapshotImmutabilityMock = vi.fn();
const checkBackupProviderCapabilitiesMock = vi.fn();
vi.mock('../../services/backupSnapshotStorage', () => ({
  applyBackupSnapshotImmutability: (...args: unknown[]) => applyBackupSnapshotImmutabilityMock(...(args as [])),
  checkBackupProviderCapabilities: (...args: unknown[]) => checkBackupProviderCapabilitiesMock(...(args as [])),
  backupLayoutManifestKey: (snapshotId: string) => `backups/${snapshotId}/layout.json`,
}));

const writeRouteAuditMock = vi.fn();
vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: (...args: unknown[]) => writeRouteAuditMock(...(args as [])),
}));

vi.mock('../../services/resilienceSiteAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/resilienceSiteAuthorization')>();
  return {
    ...actual,
    authorizeResilienceResources: (...args: unknown[]) => authorizeResilienceResourcesMock(...args),
  };
});

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', authState);
    if (permissionsState) {
      c.set('permissions', permissionsState);
    }
    return next();
  }),
  requirePermission: vi.fn((resource: string, action: string) => (c: any, next: any) =>
    !grantedPermissions || grantedPermissions.has(`${resource}:${action}`)
      ? next()
      : c.json({ error: 'Permission denied' }, 403)),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requireMfa: vi.fn(() => (c: any, next: any) => next()),
}));

import { authMiddleware } from '../../middleware/auth';
import { ResilienceAuthorizationError } from '../../services/resilienceSiteAuthorization';

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    id: SNAPSHOT_ID,
    orgId: ORG_ID,
    deviceId: 'device-1',
    configId: 'config-1',
    jobId: 'job-1',
    timestamp: new Date('2026-03-31T00:00:00.000Z'),
    size: 1024,
    fileCount: 3,
    label: 'Backup 2026-03-31',
    location: 'snapshots/provider-snap-1',
    expiresAt: new Date('2026-04-30T00:00:00.000Z'),
    metadata: {},
    legalHold: false,
    legalHoldReason: null,
    isImmutable: false,
    immutableUntil: null,
    immutabilityEnforcement: null,
    requestedImmutabilityEnforcement: null,
    immutabilityFallbackReason: null,
    snapshotId: 'provider-snap-1',
    ...overrides,
  };
}

describe('snapshot routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    selectMock.mockReset();
    selectMock.mockImplementation(() => chainMock([]));
    updateMock.mockReset();
    updateMock.mockImplementation(() => chainMock([]));
    permissionsState = undefined;
    grantedPermissions = null;
    afterContextWork = [];
    enqueueHydrationMock.mockReset();
    captureExceptionMock.mockReset();
    redisFake.store.clear();
    redisFake.available = true;
    redisFake.set.mockClear();
    redisFake.ttl.mockClear();
    redisFake.del.mockClear();
    enqueueHydrationMock.mockResolvedValue('job-1');
    authorizeResilienceResourcesMock.mockResolvedValue({ resources: [] });
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', authState);
      if (permissionsState) {
        c.set('permissions', permissionsState);
      }
      return next();
    });
    app = new Hono();
    app.use('*', authMiddleware);
    app.route('/backup', snapshotsRoutes);
  });

  it('denies an explicit out-of-scope snapshot device filter for site-restricted users', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock.mockReturnValueOnce(chainMock([
      { id: 'device-in', siteId: SITE_A },
    ]));

    const res = await app.request('/backup/snapshots?deviceId=device-out', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'site_access_denied' });
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('narrows snapshot lists to allowed source device sites for site-restricted users', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock
      .mockReturnValueOnce(chainMock([
        { id: 'device-in', siteId: SITE_A },
        { id: 'device-out', siteId: SITE_B },
      ]))
      .mockReturnValueOnce(chainMock([makeSnapshot({ deviceId: 'device-in' })]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((row: any) => row.deviceId)).toEqual(['device-in']);
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  it('filters to bare-metal-restorable snapshots when requested (W04a)', async () => {
    const chain = chainMock([makeSnapshot({ bareMetalRestorable: true })]);
    selectMock.mockReturnValueOnce(chain);

    const res = await app.request('/backup/snapshots?bareMetalRestorable=true', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(1);
    // and(...conditions) is called once with every pushed condition — the
    // bare-metal filter must be among them, not silently dropped.
    expect(chain.where).toHaveBeenCalledTimes(1);
  });

  it('keeps unrestricted snapshot list behavior unchanged', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({ deviceId: 'device-in' }),
      makeSnapshot({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', deviceId: 'device-out' }),
    ]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveLength(2);
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it.each(['', '/browse', '/search?q=report', '/file-index/rebuild'])('explains private checkpoint requests at %s', async suffix => {
    selectMock.mockReturnValueOnce(chainMock([makeSnapshot({ coverageKind: 'seed_checkpoint',
      metadata: { privateSeedCheckpoint: true } })]));
    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}${suffix}`, {
      method: suffix.endsWith('rebuild') ? 'POST' : 'GET', headers: { Authorization: 'Bearer token' },
    });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain('complete backup');
    expect(enqueueHydrationMock).not.toHaveBeenCalled();
  });

  it.each(['seed_checkpoint', 'selection_complete', null])('includes coverage %s on list and detail without a series lookup', async (coverageKind) => {
    const row = makeSnapshot({ coverageKind: coverageKind ?? undefined });
    selectMock.mockReturnValueOnce(chainMock([row])).mockReturnValueOnce(chainMock([row]));
    const headers = { Authorization: 'Bearer token' };
    const list = await app.request('/backup/snapshots', { headers });
    const detail = await app.request(`/backup/snapshots/${SNAPSHOT_ID}`, { headers });
    expect((await list.json()).data[0]).toMatchObject({ id: SNAPSHOT_ID, coverageKind });
    expect(await detail.json()).toMatchObject({ id: SNAPSHOT_ID, coverageKind });
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  it('returns the device-name-enriched snapshot rows (#7213)', async () => {
    attachNamesMock.mockImplementationOnce(async (_orgId, rows) =>
      (rows as Array<{ deviceId: string }>).map((r) => ({ ...r, deviceName: 'FRONT-DESK-01' })));
    selectMock.mockReturnValueOnce(chainMock([makeSnapshot({ deviceId: 'device-in' })]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data[0].deviceName).toBe('FRONT-DESK-01');
  });

  it('denies GET /snapshots/:id for a site-restricted caller when the source device is out-of-site', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    authorizeResilienceResourcesMock.mockRejectedValueOnce(
      new ResilienceAuthorizationError(403, 'site_access_denied')
    );

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).not.toHaveProperty('configId');
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('returns GET /snapshots/:id for a site-restricted caller when the source device is in an allowed site', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock.mockReturnValueOnce(chainMock([makeSnapshot({ deviceId: 'device-in' })]));

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).id).toBe(SNAPSHOT_ID);
  });

  it('keeps GET /snapshots/:id unchanged for an unrestricted caller', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeSnapshot({ deviceId: 'device-out' })]));

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).id).toBe(SNAPSHOT_ID);
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('denies GET /snapshots/:id/browse for a site-restricted caller when the source device is out-of-site', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    authorizeResilienceResourcesMock.mockRejectedValueOnce(
      new ResilienceAuthorizationError(403, 'site_access_denied')
    );

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/browse`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).not.toHaveProperty('data');
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('returns GET /snapshots/:id/browse for a site-restricted caller when the source device is in an allowed site', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    selectMock
      .mockReturnValueOnce(chainMock([makeSnapshot({ deviceId: 'device-in' })]));
    listDirMock.mockResolvedValueOnce({ entries: [], nextCursor: null });

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/browse`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).snapshotId).toBe(SNAPSHOT_ID);
  });

  it('keeps GET /snapshots/:id/browse unchanged for an unrestricted caller', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([makeSnapshot({ deviceId: 'device-out' })]));
    listDirMock.mockResolvedValueOnce({ entries: [], nextCursor: null });

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/browse`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).snapshotId).toBe(SNAPSHOT_ID);
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  // D12: once backupResultPersistence.ts indexes the agent's stable
  // originalPath (e.g. C:\assure\src\x) instead of the transient VSS
  // shadow-copy device path, backup_snapshot_files.source_path for a Windows
  // run is a normal Windows path, not \\?\GLOBALROOT\Device\
  // HarddiskVolumeShadowCopyN\.... The browse tree must root it at the drive
  // letter, never at "?" (which is what splitting the raw shadow path would
  // have produced — normalizeSourcePath backslash-to-forward-slash turns
  // `\\?\GLOBALROOT\...` into `//?/GLOBALROOT/...`, whose first non-empty
  // segment is "?").
  it('lists one level per request and never reads the whole file index (#8230)', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeSnapshot({ deviceId: 'device-out' })]));
    listDirMock.mockResolvedValueOnce({
      entries: [{ name: 'C:', path: '/C:', type: 'directory' }],
      nextCursor: 'abc',
    });

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/browse`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual([{ name: 'C:', path: '/C:', type: 'directory' }]);
    expect(body.nextCursor).toBe('abc');
    expect(body.dir).toBe('');
    // Only the snapshot-row lookup hits db.select; the file index goes through
    // the bounded SQL lister.
    expect(selectMock).toHaveBeenCalledTimes(1);
    expect(listDirMock).toHaveBeenCalledWith(expect.objectContaining({ segments: [], limit: 200, cursor: null }));
  });

  it('passes dir (Windows backslashes normalised), limit and cursor to the lister', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeSnapshot({ deviceId: 'device-out' })]));
    listDirMock.mockResolvedValueOnce({ entries: [], nextCursor: null });
    const cursor = Buffer.from('0:assure', 'utf8').toString('base64url');

    const res = await app.request(
      `/backup/snapshots/${SNAPSHOT_ID}/browse?dir=${encodeURIComponent('C:\\data')}&limit=50&cursor=${cursor}`,
      { method: 'GET', headers: { Authorization: 'Bearer token' } }
    );

    expect(res.status).toBe(200);
    expect(listDirMock).toHaveBeenCalledWith(expect.objectContaining({
      segments: ['C:', 'data'],
      limit: 50,
      cursor: { rank: 0, name: 'assure' },
    }));
  });

  it('rejects an out-of-range limit and a malformed cursor with 400', async () => {
    for (const qs of ['limit=0', 'limit=100000', 'cursor=!!!notacursor']) {
      selectMock.mockReturnValueOnce(chainMock([makeSnapshot({ deviceId: 'device-out' })]));
      const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/browse?${qs}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });
      expect(res.status, qs).toBe(400);
    }
    expect(listDirMock).not.toHaveBeenCalled();
  });

  it('flags manifestUnavailable only for the root of a snapshot with a recorded fileCount but no index', async () => {
    selectMock.mockReturnValueOnce(chainMock([makeSnapshot({ deviceId: 'device-out', fileCount: 12 })]));
    listDirMock.mockResolvedValueOnce({ entries: [], nextCursor: null });
    const root = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/browse`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });
    expect((await root.json()).manifestUnavailable).toBe(true);

    selectMock.mockReturnValueOnce(chainMock([makeSnapshot({ deviceId: 'device-out', fileCount: 12 })]));
    listDirMock.mockResolvedValueOnce({ entries: [], nextCursor: null });
    const sub = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/browse?dir=/C:`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });
    expect((await sub.json()).manifestUnavailable).toBe(false);
  });

  describe('#11026 browse builds the file index on demand', () => {
    // The row readSnapshotIndexView selects: index columns, attestation, hasRows.
    const indexRow = (overrides: Record<string, unknown> = {}) => ({
      id: SNAPSHOT_ID, fileCount: 18000, fileIndexStatus: 'none', fileIndexManifestSha256: null,
      fileIndexError: null, fileIndexHydratedAt: null, integrityStatus: 'pending', storageIdentity: 's3::endpoint::bucket',
      attestationStatus: null, attestationManifestSha256: null, hasRows: false, ...overrides,
    });
    const browse = () => app.request(`/backup/snapshots/${SNAPSHOT_ID}/browse`, {
      method: 'GET', headers: { Authorization: 'Bearer token' },
    });

    it('a none snapshot with files and no rows reads as building, and requests hydration once, after the context exits', async () => {
      selectMock.mockReturnValueOnce(chainMock([indexRow()]));
      listDirMock.mockResolvedValueOnce({ entries: [], nextCursor: null });
      const res = await browse();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.index).toEqual({ state: 'building' });
      expect(body.manifestUnavailable).toBe(true);
      expect(enqueueHydrationMock).not.toHaveBeenCalled();
      await runAfterContext();
      expect(enqueueHydrationMock).toHaveBeenCalledTimes(1);
      expect(enqueueHydrationMock).toHaveBeenCalledWith(SNAPSHOT_ID, 'browse');
    });

    it('an enqueue that rejects still answers 200 and is logged', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      selectMock.mockReturnValueOnce(chainMock([indexRow()]));
      listDirMock.mockResolvedValueOnce({ entries: [], nextCursor: null });
      enqueueHydrationMock.mockRejectedValueOnce(new Error('redis down'));
      const res = await browse();
      expect(res.status).toBe(200);
      await runAfterContext();
      expect(consoleError).toHaveBeenCalled();
      // A queue outage must be visible, not only a log line.
      expect(captureExceptionMock).toHaveBeenCalledWith(expect.objectContaining({ message: 'redis down' }));
      consoleError.mockRestore();
    });

    it('a complete index is ready and requests nothing', async () => {
      selectMock.mockReturnValueOnce(chainMock([indexRow({ fileIndexStatus: 'complete', fileIndexManifestSha256: 'a'.repeat(64), hasRows: true })]));
      listDirMock.mockResolvedValueOnce({ entries: [{ name: 'C:', path: '/C:', type: 'directory' }], nextCursor: null });
      const body = await (await browse()).json();
      expect(body.index).toEqual({ state: 'ready' });
      await runAfterContext();
      expect(enqueueHydrationMock).not.toHaveBeenCalled();
    });

    it("another org's snapshot is 404 and requests nothing", async () => {
      selectMock.mockReturnValueOnce(chainMock([]));
      const res = await browse();
      expect(res.status).toBe(404);
      await runAfterContext();
      expect(enqueueHydrationMock).not.toHaveBeenCalled();
      expect(listDirMock).not.toHaveBeenCalled();
    });

    it('a site-restricted caller without access is refused and requests nothing', async () => {
      permissionsState = { allowedSiteIds: [SITE_A] };
      authorizeResilienceResourcesMock.mockRejectedValueOnce(new ResilienceAuthorizationError(403, 'site_access_denied'));
      const res = await browse();
      expect(res.status).toBe(403);
      await runAfterContext();
      expect(enqueueHydrationMock).not.toHaveBeenCalled();
    });

    it('never returns file_index_error text, only the failure code', async () => {
      const secret = 'https://storage.example/bucket/snapshots/x/manifest.json?X-Amz-Signature=abc';
      selectMock.mockReturnValueOnce(chainMock([indexRow({
        fileIndexStatus: 'failed', fileIndexError: `provider_error: ${secret}`, fileIndexHydratedAt: new Date(Date.now() - 60 * 60 * 1000),
      })]));
      listDirMock.mockResolvedValueOnce({ entries: [], nextCursor: null });
      const res = await browse();
      const text = await res.text();
      expect(text).not.toContain(secret);
      expect(text).not.toContain('X-Amz');
      expect(JSON.parse(text).index).toEqual({ state: 'unavailable', failure: 'provider_error', retryable: true, deviceLocal: false });
    });
  });

  describe('#11026 statement timeouts and search', () => {
    const readyRow = () => ({
      id: SNAPSHOT_ID, fileCount: 5, fileIndexStatus: 'complete', fileIndexManifestSha256: 'a'.repeat(64),
      fileIndexError: null, fileIndexHydratedAt: new Date(), integrityStatus: 'pending', storageIdentity: 's3::e::b',
      attestationStatus: null, attestationManifestSha256: null, hasRows: true,
    });
    const search = (query: string) => app.request(`/backup/snapshots/${SNAPSHOT_ID}/search?${query}`, {
      method: 'GET', headers: { Authorization: 'Bearer token' },
    });

    it('a browse that runs out of time answers 503 index_query_timeout', async () => {
      selectMock.mockReturnValueOnce(chainMock([readyRow()]));
      listDirMock.mockRejectedValueOnce(new IndexQueryTimeoutError());
      const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/browse`, { method: 'GET', headers: { Authorization: 'Bearer token' } });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'index_query_timeout' });
    });

    it('searches the readable index with the query, the limit and the decoded cursor', async () => {
      selectMock.mockReturnValueOnce(chainMock([readyRow()]));
      searchMock.mockResolvedValueOnce({
        entries: [{ name: 'q3.xlsx', path: 'C:/finance/q3.xlsx', type: 'file', sizeBytes: 5 }],
        nextCursor: 'next-cursor',
      });
      const cursor = Buffer.from('C:\\finance\\a.txt', 'utf8').toString('base64url');
      const res = await search(`q=Q3&limit=20&cursor=${cursor}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        data: [{ name: 'q3.xlsx', path: 'C:/finance/q3.xlsx', type: 'file', sizeBytes: 5 }],
        nextCursor: 'next-cursor',
        index: { state: 'ready' },
      });
      expect(searchMock).toHaveBeenCalledWith({ snapshotDbId: SNAPSHOT_ID, query: 'Q3', limit: 20, after: 'C:\\finance\\a.txt' });
    });

    it('defaults the limit to 50', async () => {
      selectMock.mockReturnValueOnce(chainMock([readyRow()]));
      searchMock.mockResolvedValueOnce({ entries: [], nextCursor: null });
      await search('q=report');
      expect(searchMock).toHaveBeenCalledWith(expect.objectContaining({ limit: 50, after: null }));
    });

    it.each([
      ['a one-character query', 'q=a'],
      ['a query over 256 characters', `q=${'a'.repeat(257)}`],
      ['no query', ''],
      ['a limit over 100', 'q=ab&limit=101'],
      ['a limit of 0', 'q=ab&limit=0'],
      ['a NUL in the query, which Postgres cannot take as text', 'q=ab%00cd'],
    ])('refuses %s with 400, without searching', async (_name, query) => {
      const res = await search(query);
      expect(res.status).toBe(400);
      expect(searchMock).not.toHaveBeenCalled();
    });

    it('refuses a cursor holding a NUL with 400, without searching', async () => {
      selectMock.mockReturnValueOnce(chainMock([readyRow()]));
      const cursor = Buffer.from('C:\\a\u0000b', 'utf8').toString('base64url');
      const res = await search(`q=ab&cursor=${cursor}`);
      expect(res.status).toBe(400);
      expect(searchMock).not.toHaveBeenCalled();
    });

    it('accepts a 256-character query', async () => {
      selectMock.mockReturnValueOnce(chainMock([readyRow()]));
      searchMock.mockResolvedValueOnce({ entries: [], nextCursor: null });
      expect((await search(`q=${'a'.repeat(256)}`)).status).toBe(200);
    });

    it('passes % and _ through untouched: they are matched literally, not as patterns', async () => {
      selectMock.mockReturnValueOnce(chainMock([readyRow()]));
      searchMock.mockResolvedValueOnce({ entries: [], nextCursor: null });
      await search(`q=${encodeURIComponent('100%_done')}`);
      expect(searchMock).toHaveBeenCalledWith(expect.objectContaining({ query: '100%_done' }));
    });

    it('a search that runs out of time answers 503 index_query_timeout', async () => {
      selectMock.mockReturnValueOnce(chainMock([readyRow()]));
      searchMock.mockRejectedValueOnce(new IndexQueryTimeoutError());
      const res = await search('q=report');
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'index_query_timeout' });
    });

    it("another org's snapshot is 404 and is never searched", async () => {
      selectMock.mockReturnValueOnce(chainMock([]));
      const res = await search('q=report');
      expect(res.status).toBe(404);
      expect(searchMock).not.toHaveBeenCalled();
    });

    it('a site-restricted caller without access is refused', async () => {
      permissionsState = { allowedSiteIds: [SITE_A] };
      authorizeResilienceResourcesMock.mockRejectedValueOnce(new ResilienceAuthorizationError(403, 'site_access_denied'));
      const res = await search('q=report');
      expect(res.status).toBe(403);
      expect(searchMock).not.toHaveBeenCalled();
    });

    it('needs backup:read', async () => {
      grantedPermissions = new Set([]);
      const res = await search('q=report');
      expect(res.status).toBe(403);
      expect(searchMock).not.toHaveBeenCalled();
    });

    it('a snapshot still building its index asks for it, as browse does', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ ...readyRow(), fileIndexStatus: 'none', fileIndexManifestSha256: null, hasRows: false, fileCount: 18000 }]));
      searchMock.mockResolvedValueOnce({ entries: [], nextCursor: null });
      const body = await (await search('q=report')).json();
      expect(body.index).toEqual({ state: 'building' });
      await runAfterContext();
      expect(enqueueHydrationMock).toHaveBeenCalledWith(SNAPSHOT_ID, 'browse');
    });

    it('an undecodable cursor is 400', async () => {
      selectMock.mockReturnValueOnce(chainMock([readyRow()]));
      const res = await search('q=report&cursor=%20');
      expect(res.status).toBe(400);
      expect(searchMock).not.toHaveBeenCalled();
    });
  });

  describe('#11026 POST /snapshots/:id/file-index/rebuild', () => {
    const rebuild = () => app.request(`/backup/snapshots/${SNAPSHOT_ID}/file-index/rebuild`, {
      method: 'POST', headers: { Authorization: 'Bearer token' },
    });
    const failedRow = (error: string) => ({
      id: SNAPSHOT_ID, fileCount: 5, fileIndexStatus: 'failed', fileIndexManifestSha256: null, fileIndexError: error,
      fileIndexHydratedAt: new Date(Date.now() - 60 * 60 * 1000), integrityStatus: 'pending', storageIdentity: 's3::e::b',
      attestationStatus: null, attestationManifestSha256: null, hasRows: false,
    });

    it('backup:read alone is 403 and enqueues nothing', async () => {
      grantedPermissions = new Set(['backup:read']);
      const res = await rebuild();
      expect(res.status).toBe(403);
      expect(enqueueHydrationMock).not.toHaveBeenCalled();
    });

    it('backup:write is 202 building, enqueues a forced rebuild, and writes an audit record', async () => {
      grantedPermissions = new Set(['backup:write']);
      selectMock.mockReturnValueOnce(chainMock([failedRow('manifest_invalid: bad json')]));
      const res = await rebuild();
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ index: { state: 'building' } });
      expect(enqueueHydrationMock).toHaveBeenCalledWith(SNAPSHOT_ID, 'rebuild', { force: true });
      expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'backup.snapshot.file_index.rebuild',
        resourceId: SNAPSHOT_ID,
        details: expect.objectContaining({ previousState: 'unavailable', previousFailure: 'manifest_invalid' }),
      }));
    });

    it('resets a failed index to none before it enqueues, so the first poll cannot read the stale failure', async () => {
      selectMock.mockReturnValueOnce(chainMock([failedRow('provider_error: x')]));
      const order: string[] = [];
      updateMock.mockImplementationOnce(() => { order.push('reset'); return chainMock([]); });
      enqueueHydrationMock.mockImplementationOnce(async () => { order.push('enqueue'); return 'job-1'; });
      expect((await rebuild()).status).toBe(202);
      expect(order).toEqual(['reset', 'enqueue']);
      const resetChain = updateMock.mock.results[0]!.value as { set: ReturnType<typeof vi.fn> };
      expect(resetChain.set).toHaveBeenCalledWith({ fileIndexStatus: 'none', fileIndexError: null });
    });

    it.each(['attestation_failed: no match', 'manifest_differs_from_attestation: digest x'])(
      'an integrity failure (%s) is 409 attestation_failed and enqueues nothing',
      async (error) => {
        selectMock.mockReturnValueOnce(chainMock([failedRow(error)]));
        const res = await rebuild();
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: 'attestation_failed' });
        expect(enqueueHydrationMock).not.toHaveBeenCalled();
        expect(writeRouteAuditMock).not.toHaveBeenCalled();
      },
    );

    it('a mismatched attestation is 409 attestation_failed', async () => {
      selectMock.mockReturnValueOnce(chainMock([{ ...failedRow('provider_error: x'), attestationStatus: 'mismatch', attestationManifestSha256: 'a'.repeat(64) }]));
      expect((await rebuild()).status).toBe(409);
    });

    it('an unknown snapshot is 404', async () => {
      selectMock.mockReturnValueOnce(chainMock([]));
      expect((await rebuild()).status).toBe(404);
      expect(enqueueHydrationMock).not.toHaveBeenCalled();
    });

    it('a queue that cannot take the request is an honest 503, with no audit record', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      selectMock.mockReturnValueOnce(chainMock([failedRow('provider_error: x')]));
      enqueueHydrationMock.mockRejectedValueOnce(new Error('redis down'));
      const res = await rebuild();
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'rebuild_unavailable' });
      expect(captureExceptionMock).toHaveBeenCalled();
      expect(writeRouteAuditMock).not.toHaveBeenCalled();
      consoleError.mockRestore();
    });

    it('a site-restricted caller without access is refused', async () => {
      permissionsState = { allowedSiteIds: [SITE_A] };
      authorizeResilienceResourcesMock.mockRejectedValueOnce(new ResilienceAuthorizationError(403, 'site_access_denied'));
      expect((await rebuild()).status).toBe(403);
      expect(enqueueHydrationMock).not.toHaveBeenCalled();
    });

    describe('per-snapshot cooldown (#11180)', () => {
      const OTHER_ID = '99999999-9999-4999-8999-999999999999';

      it('the first request takes a 10-minute NX key and proceeds', async () => {
        selectMock.mockReturnValueOnce(chainMock([failedRow('provider_error: x')]));
        expect((await rebuild()).status).toBe(202);
        expect(redisFake.set).toHaveBeenCalledWith(expect.stringContaining(SNAPSHOT_ID), expect.any(String), 'EX', 600, 'NX');
      });

      it('a second request inside the window is 429 with Retry-After and a RATE_LIMITED body, and enqueues/audits nothing', async () => {
        selectMock.mockReturnValue(chainMock([failedRow('provider_error: x')]));
        expect((await rebuild()).status).toBe(202);
        enqueueHydrationMock.mockClear();
        writeRouteAuditMock.mockClear();
        const res = await rebuild();
        expect(res.status).toBe(429);
        expect(res.headers.get('Retry-After')).toBe('420');
        expect(await res.json()).toMatchObject({ code: 'RATE_LIMITED', retryAfterSeconds: 420, error: expect.stringMatching(/rebuilt recently/i) });
        expect(enqueueHydrationMock).not.toHaveBeenCalled();
        expect(writeRouteAuditMock).not.toHaveBeenCalled();
      });

      it('a different snapshot is unaffected', async () => {
        redisFake.store.set(`backup:file-index-rebuild:${OTHER_ID}`, 600);
        selectMock.mockReturnValueOnce(chainMock([failedRow('provider_error: x')]));
        expect((await rebuild()).status).toBe(202);
      });

      it('the first request after the TTL elapses is accepted', async () => {
        selectMock.mockReturnValue(chainMock([failedRow('provider_error: x')]));
        expect((await rebuild()).status).toBe(202);
        expect((await rebuild()).status).toBe(429);
        redisFake.store.clear(); // TTL elapsed
        expect((await rebuild()).status).toBe(202);
      });

      it('a cross-org or unknown snapshot is still 404 and does not take the key', async () => {
        selectMock.mockReturnValueOnce(chainMock([]));
        expect((await rebuild()).status).toBe(404);
        expect(redisFake.set).not.toHaveBeenCalled();
      });

      it('an integrity-failed snapshot is still 409 and does not take the key', async () => {
        selectMock.mockReturnValueOnce(chainMock([failedRow('attestation_failed: no match')]));
        expect((await rebuild()).status).toBe(409);
        expect(redisFake.set).not.toHaveBeenCalled();
      });

      it('a refused enqueue (503) releases the key so the person can retry at once', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        selectMock.mockReturnValue(chainMock([failedRow('provider_error: x')]));
        enqueueHydrationMock.mockRejectedValueOnce(new Error('redis down'));
        expect((await rebuild()).status).toBe(503);
        expect(redisFake.store.size).toBe(0);
        expect((await rebuild()).status).toBe(202);
        consoleError.mockRestore();
      });

      it('a failure resetting the index state (500) releases the key too, so the retry is not locked out', async () => {
        selectMock.mockReturnValue(chainMock([failedRow('provider_error: x')]));
        updateMock.mockImplementationOnce(() => { throw new Error('db blip'); });
        expect((await rebuild()).status).toBe(500);
        expect(redisFake.store.size).toBe(0);
        expect((await rebuild()).status).toBe(202);
      });

      it('a 429 leaves the failed index state untouched (cooldown is taken before the reset)', async () => {
        selectMock.mockReturnValue(chainMock([failedRow('provider_error: x')]));
        expect((await rebuild()).status).toBe(202);
        expect(updateMock).toHaveBeenCalledTimes(1);
        updateMock.mockClear();
        expect((await rebuild()).status).toBe(429);
        expect(updateMock).not.toHaveBeenCalled();
      });

      it('falls back to the full window for Retry-After when the key vanished before TTL was read', async () => {
        selectMock.mockReturnValue(chainMock([failedRow('provider_error: x')]));
        redisFake.set.mockResolvedValueOnce(null as never);
        redisFake.ttl.mockResolvedValueOnce(-2);
        const res = await rebuild();
        expect(res.status).toBe(429);
        expect(res.headers.get('Retry-After')).toBe('600');
      });

      it('fails open when the Redis call itself errors', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        selectMock.mockReturnValueOnce(chainMock([failedRow('provider_error: x')]));
        redisFake.set.mockRejectedValueOnce(new Error('ECONNRESET'));
        expect((await rebuild()).status).toBe(202);
        expect(enqueueHydrationMock).toHaveBeenCalled();
        expect(consoleError).toHaveBeenCalled();
        consoleError.mockRestore();
      });

      it('fails open when Redis is unavailable: the rebuild still proceeds', async () => {
        redisFake.available = false;
        selectMock.mockReturnValueOnce(chainMock([failedRow('provider_error: x')]));
        expect((await rebuild()).status).toBe(202);
      });
    });
  });

  it('returns protection fields in snapshot responses', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({
        metadata: {
          snapshotProtection: {
            legalHoldSource: 'policy',
          },
        },
        legalHold: true,
        legalHoldReason: 'Regulatory matter',
        isImmutable: true,
        immutableUntil: new Date('2030-06-01T00:00:00.000Z'),
        immutabilityEnforcement: 'application',
      }),
    ]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({
      legalHold: true,
      legalHoldReason: 'Regulatory matter',
      legalHoldSource: 'policy',
      isImmutable: true,
      immutabilityEnforcement: 'application',
      requestedImmutabilityEnforcement: null,
      immutabilityFallbackReason: null,
      retentionBlockedReason: 'legal_hold',
    });
  });

  it.each(['list', 'detail'])('explains an expired restore point kept for a series in the %s', async view => {
    const since = '2026-02-01T12:00:00.000Z';
    resolveRetentionBlockersMock.mockResolvedValueOnce({
      policyHeldDeviceIds: new Set(), keptRestorePointIds: new Set([SNAPSHOT_ID]), keptCompleteIds: new Set(),
      seedProtectedSince: new Map([[SNAPSHOT_ID, since]]),
    });
    selectMock.mockReturnValueOnce(chainMock([makeSnapshot({id: SNAPSHOT_ID, legalHold: false,
      isImmutable: false, expiresAt: new Date(0)})]));
    const res = await app.request('/backup/snapshots' + (view === 'list' ? '' : '/' + SNAPSHOT_ID),
      {headers: {Authorization: 'Bearer token'}});
    const body = await res.json();
    expect(view === 'list' ? body.data[0] : body).toMatchObject({
      retentionBlockedReason: 'last_restorable', seedProtectedSince: since,
    });
  });

  it('reports a policy legal hold and the last kept restore point as what blocks retention', async () => {
    resolveRetentionBlockersMock.mockResolvedValueOnce({
      policyHeldDeviceIds: new Set(['device-held']),
      keptRestorePointIds: new Set(['snap-kept']),
      keptCompleteIds: new Set(['snap-complete', 'snap-own-hold']),
    });
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({ id: 'snap-held', deviceId: 'device-held', legalHold: false }),
      makeSnapshot({
        id: 'snap-held-immutable', deviceId: 'device-held', legalHold: false,
        isImmutable: true, immutableUntil: new Date('2030-06-01T00:00:00.000Z'),
      }),
      makeSnapshot({ id: 'snap-own-hold', deviceId: 'device-held', legalHold: true }),
      makeSnapshot({ id: 'snap-kept', deviceId: 'device-1', legalHold: false }),
      makeSnapshot({ id: 'snap-complete', deviceId: 'device-1', legalHold: false }),
      makeSnapshot({ id: 'snap-plain', deviceId: 'device-1', legalHold: false }),
    ]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    const reasons = Object.fromEntries(body.data.map((row: { id: string; retentionBlockedReason: string | null }) => [row.id, row.retentionBlockedReason]));
    expect(reasons).toEqual({
      'snap-held': 'policy_legal_hold',
      'snap-held-immutable': 'policy_legal_hold',
      'snap-own-hold': 'legal_hold',
      'snap-kept': 'last_restorable',
      'snap-complete': 'last_complete',
      'snap-plain': null,
    });
    // The row's own hold flag is still reported as it is stored.
    expect(body.data[0].legalHold).toBe(false);
    // Resolved once per request, for the listed devices.
    expect(resolveRetentionBlockersMock).toHaveBeenCalledTimes(1);
    expect(resolveRetentionBlockersMock.mock.calls[0]![0]).toBe(ORG_ID);
    expect([...resolveRetentionBlockersMock.mock.calls[0]![1]].sort()).toEqual(['device-1', 'device-held']);
    // Only the listed snapshots are resolved for the last kept restore point.
    expect(resolveRetentionBlockersMock.mock.calls[0]![2]!.listedSnapshots!.map((row) => row.id)).toEqual([
      'snap-held', 'snap-held-immutable', 'snap-own-hold', 'snap-kept', 'snap-complete', 'snap-plain',
    ]);
  });

  it('reports a policy legal hold on the single snapshot read', async () => {
    resolveRetentionBlockersMock.mockResolvedValueOnce({
      policyHeldDeviceIds: new Set(['device-1']),
      keptRestorePointIds: new Set(),
      keptCompleteIds: new Set(),
    });
    selectMock.mockReturnValueOnce(chainMock([makeSnapshot({ legalHold: false })]));

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).retentionBlockedReason).toBe('policy_legal_hold');
    expect(resolveRetentionBlockersMock).toHaveBeenCalledWith(ORG_ID, ['device-1'], { keptRestorePoints: true, listedSnapshots: [expect.objectContaining({ id: SNAPSHOT_ID })] });
  });

  describe('the single snapshot read reads only the retention state that can decide its reason', () => {
    const PAST = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const FUTURE = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
    const readOne = async (row: Record<string, unknown>) => {
      selectMock.mockReturnValueOnce(chainMock([makeSnapshot(row)]));
      const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });
      expect(res.status).toBe(200);
      return res.json();
    };

    it('a snapshot with its own legal hold reads no device retention state', async () => {
      const body = await readOne({ legalHold: true, expiresAt: PAST });
      expect(body.retentionBlockedReason).toBe('legal_hold');
      expect(resolveRetentionBlockersMock).not.toHaveBeenCalled();
    });

    it('a snapshot still inside its immutability window checks the policy hold but not the kept restore point', async () => {
      const body = await readOne({ expiresAt: PAST, isImmutable: true, immutableUntil: FUTURE });
      expect(body.retentionBlockedReason).toBe('immutable_until');
      expect(resolveRetentionBlockersMock).toHaveBeenCalledWith(ORG_ID, ['device-1'], expect.objectContaining({ keptRestorePoints: false }));
    });

    it('a policy hold still outranks the immutability window', async () => {
      resolveRetentionBlockersMock.mockResolvedValueOnce({
        policyHeldDeviceIds: new Set(['device-1']),
        keptRestorePointIds: new Set(),
        keptCompleteIds: new Set(),
      });
      const body = await readOne({ expiresAt: PAST, isImmutable: true, immutableUntil: FUTURE });
      expect(body.retentionBlockedReason).toBe('policy_legal_hold');
    });

    it('a snapshot not yet expired does not check the kept restore point', async () => {
      const body = await readOne({ expiresAt: FUTURE });
      expect(body.retentionBlockedReason).toBeNull();
      expect(resolveRetentionBlockersMock).toHaveBeenCalledWith(ORG_ID, ['device-1'], expect.objectContaining({ keptRestorePoints: false }));
    });

    it('a snapshot with no expiry does not check the kept restore point', async () => {
      await readOne({ expiresAt: null });
      expect(resolveRetentionBlockersMock).toHaveBeenCalledWith(ORG_ID, ['device-1'], expect.objectContaining({ keptRestorePoints: false }));
    });

    it('an expired snapshot past its immutability window still reports being the last restore point', async () => {
      resolveRetentionBlockersMock.mockResolvedValueOnce({
        policyHeldDeviceIds: new Set(),
        keptRestorePointIds: new Set([SNAPSHOT_ID]),
        keptCompleteIds: new Set(),
      });
      const body = await readOne({ expiresAt: PAST, isImmutable: true, immutableUntil: PAST });
      expect(body.retentionBlockedReason).toBe('last_restorable');
      expect(resolveRetentionBlockersMock).toHaveBeenCalledWith(ORG_ID, ['device-1'], { keptRestorePoints: true, listedSnapshots: [expect.objectContaining({ id: SNAPSHOT_ID })] });
    });
  });

  it('lists the snapshots without a retention reason when it could not be worked out', async () => {
    resolveRetentionBlockersMock.mockResolvedValueOnce(null);
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({ id: 'snap-own-hold', legalHold: true }),
      makeSnapshot({ id: 'snap-plain', legalHold: false }),
    ]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((row: { id: string }) => row.id)).toEqual(['snap-own-hold', 'snap-plain']);
    // Absent, not null: null would say nothing keeps the snapshot.
    for (const row of body.data) expect(row).not.toHaveProperty('retentionBlockedReason');
    expect(body.data[0].legalHold).toBe(true);
  });

  it('answers the single snapshot read without a retention reason when it could not be worked out', async () => {
    resolveRetentionBlockersMock.mockResolvedValueOnce(null);
    selectMock.mockReturnValueOnce(chainMock([makeSnapshot({ legalHold: false })]));

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('retentionBlockedReason');
  });

  it('returns the bare-metal restorability verdict on snapshot responses', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({
        bareMetalRestorable: false,
        bareMetalReasons: ['LVM volumes are not supported'],
      }),
    ]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({
      bareMetalRestorable: false,
      bareMetalReasons: ['LVM volumes are not supported'],
    });
  });

  it('exposes the layout manifest storage key so Restore-as-VM can offer the rebuild engine', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({ snapshotId: 'snap-ext-9', layoutManifest: { disks: [] }, bareMetalRestorable: true }),
      makeSnapshot({ id: 'snapshot-2', snapshotId: 'snap-ext-10', layoutManifest: null, bareMetalRestorable: true }),
    ]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].layoutManifestKey).toBe('backups/snap-ext-9/layout.json');
    expect(body.data[1].layoutManifestKey).toBeNull();
    // the manifest body itself is not shipped on the list
    expect(body.data[0].layoutManifest).toBeUndefined();
  });

  it('gives the system each backup holds, so Restore as VM can leave out the backups of other systems', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({ deviceId: 'mac-1' }),
      makeSnapshot({ id: 'snapshot-2', deviceId: 'gone-1' }),
    ]));
    backedUpSystemsMock.mockResolvedValueOnce(['macos', null]);
    const res = await app.request('/backup/snapshots', { method: 'GET', headers: { Authorization: 'Bearer token' } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((row: { deviceOs: unknown }) => row.deviceOs)).toEqual(['macos', null]);
  });

  it('exposes the layout platform so Restore-as-VM can match the rebuild host OS (W06d)', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({ snapshotId: 'snap-win', layoutManifest: { platform: 'windows', disks: [] } }),
      makeSnapshot({ id: 'snapshot-2', snapshotId: 'snap-lin', layoutManifest: { platform: 'linux', disks: [] } }),
      makeSnapshot({ id: 'snapshot-3', snapshotId: 'snap-old', layoutManifest: { disks: [] } }),
      makeSnapshot({ id: 'snapshot-4', snapshotId: 'snap-mac', layoutManifest: { platform: 'darwin' } }),
      makeSnapshot({ id: 'snapshot-5', snapshotId: 'snap-none', layoutManifest: null }),
    ]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((row: { layoutPlatform: unknown }) => row.layoutPlatform)).toEqual([
      'windows',
      'linux',
      null,
      null,
      null,
    ]);
  });

  it('GET /snapshots exposes backupKind, vmName, vmId and vtpm from metadata (#13125 W05a)', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({
        metadata: {
          backupKind: 'hyperv_checkpoint',
          vmName: 'APP01',
          vmId: '9c5b1f7a-2d3e-4b6c-8a9f-0e1d2c3b4a59',
          vtpm: true,
        },
      }),
      makeSnapshot({ id: 'snapshot-2', snapshotId: 'snap-2', metadata: { backupKind: 'hyperv_export', vmName: 'APP02' } }),
      makeSnapshot({ id: 'snapshot-3', snapshotId: 'snap-3', metadata: {} }),
      makeSnapshot({
        id: 'snapshot-4',
        snapshotId: 'snap-4',
        metadata: { backupKind: 42, vmName: '', vmId: 'not-a-guid', vtpm: 'yes' },
      }),
      makeSnapshot({ id: 'snapshot-5', snapshotId: 'snap-5', metadata: null }),
    ]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    const pick = (row: Record<string, unknown>) => ({
      backupKind: row.backupKind,
      vmName: row.vmName,
      vmId: row.vmId,
      vtpm: row.vtpm,
    });
    expect(body.data.map(pick)).toEqual([
      { backupKind: 'hyperv_checkpoint', vmName: 'APP01', vmId: '9c5b1f7a-2d3e-4b6c-8a9f-0e1d2c3b4a59', vtpm: true },
      { backupKind: 'hyperv_export', vmName: 'APP02', vmId: null, vtpm: null },
      { backupKind: null, vmName: null, vmId: null, vtpm: null },
      { backupKind: null, vmName: null, vmId: null, vtpm: null },
      { backupKind: null, vmName: null, vmId: null, vtpm: null },
    ]);
  });

  it('exposes each snapshot\'s integrity status so restore screens can label it', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({ integrityStatus: 'attested' }),
      makeSnapshot({ id: 'snapshot-2', snapshotId: 'snap-2', integrityStatus: 'unattested_legacy' }),
      makeSnapshot({ id: 'snapshot-3', snapshotId: 'snap-3' }),
    ]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((row: { integrityStatus: unknown }) => row.integrityStatus)).toEqual([
      'attested',
      'unattested_legacy',
      'unattested_legacy',
    ]);
  });

  it('exposes the sizing fields of the stored hardware profile so Restore-as-VM cards can show CPU / memory / disk', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({
        hardwareProfile: {
          cpuModel: 'Xeon',
          cpuCores: 8,
          totalMemoryMB: 16384,
          disks: [
            { name: 'disk0', sizeBytes: 256 * 1024 ** 3, model: 'NVMe', partitions: [{ name: 'C:' }] },
            { name: 'disk1', sizeBytes: 1024 ** 4 },
          ],
          networkAdapters: [{ name: 'eth0', macAddress: '00:11:22:33:44:55' }],
          biosVersion: '1.2.3',
          isUefi: true,
          motherboard: 'Board',
        },
      }),
      makeSnapshot({ id: 'snapshot-2', snapshotId: 'snap-2', hardwareProfile: null }),
      makeSnapshot({ id: 'snapshot-3', snapshotId: 'snap-3', hardwareProfile: { cpuCores: 'eight', disks: 'none' } }),
    ]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    // Only the sizing fields ride on the list — no NICs/MACs, BIOS or board strings.
    expect(body.data[0].hardwareProfile).toEqual({
      cpuCores: 8,
      totalMemoryMB: 16384,
      disks: [{ sizeBytes: 256 * 1024 ** 3 }, { sizeBytes: 1024 ** 4 }],
    });
    expect(body.data[1].hardwareProfile).toBeNull();
    expect(body.data[2].hardwareProfile).toEqual({ cpuCores: null, totalMemoryMB: null, disks: [] });
  });

  it('returns a null bare-metal verdict (never assessed) as null + empty reasons, not false', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({ bareMetalRestorable: null, bareMetalReasons: null }),
    ]));

    const res = await app.request('/backup/snapshots', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({
      bareMetalRestorable: null,
      bareMetalReasons: [],
    });
  });

  it('applies legal hold with a required reason', async () => {
    selectMock.mockReturnValueOnce(chainMock([{ status: 'active' }]));
    selectMock.mockReturnValueOnce(chainMock([makeSnapshot()]));
    updateMock.mockReturnValueOnce(chainMock([
      makeSnapshot({
        metadata: {
          snapshotProtection: {
            legalHoldSource: 'manual',
          },
        },
        legalHold: true,
        legalHoldReason: 'Litigation',
      }),
    ]));

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/legal-hold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'Litigation' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.legalHold).toBe(true);
    expect(body.legalHoldReason).toBe('Litigation');
    expect(body.legalHoldSource).toBe('manual');
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'backup.snapshot.legal_hold.apply' }),
    );
  });

  it('refuses to apply a legal hold while the organization is being erased', async () => {
    selectMock.mockReturnValueOnce(chainMock([{ status: 'purging' }]));

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/legal-hold`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'Litigation' }),
    });

    expect(res.status).toBe(409);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('releases legal hold via DELETE', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({
        metadata: {
          snapshotProtection: {
            legalHoldSource: 'manual',
          },
        },
        legalHold: true,
        legalHoldReason: 'Litigation',
      }),
    ]));
    updateMock.mockReturnValueOnce(chainMock([
      makeSnapshot({
        metadata: {
          snapshotProtection: {
            legalHoldSource: null,
          },
        },
        legalHold: false,
        legalHoldReason: null,
      }),
    ]));

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/legal-hold`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'Released' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.legalHold).toBe(false);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'backup.snapshot.legal_hold.release' }),
    );
  });

  it('rejects releasing provider-enforced immutability from the app', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({
        isImmutable: true,
        immutableUntil: new Date('2030-06-01T00:00:00.000Z'),
        immutabilityEnforcement: 'provider',
      }),
    ]));

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/immutability/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'No longer required' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('Provider-enforced immutability');
  });

  it('applies provider-enforced immutability when the storage provider supports it', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([makeSnapshot()]))
      .mockReturnValueOnce(chainMock([makeSnapshot()]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'backups', region: 'us-east-1' } }]));
    updateMock.mockReturnValueOnce(chainMock([
      makeSnapshot({
        isImmutable: true,
        immutableUntil: new Date('2026-04-30T00:00:00.000Z'),
        immutabilityEnforcement: 'provider',
        requestedImmutabilityEnforcement: 'provider',
      }),
    ]));
    checkBackupProviderCapabilitiesMock.mockResolvedValueOnce({
      objectLock: {
        supported: true,
        error: null,
      },
    });
    applyBackupSnapshotImmutabilityMock.mockResolvedValueOnce({
      enforcement: 'provider',
      objectCount: 2,
    });

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/immutability`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'Regulatory lock', immutableDays: 30, enforcement: 'provider' }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.isImmutable).toBe(true);
    expect(body.immutabilityEnforcement).toBe('provider');
    expect(body.requestedImmutabilityEnforcement).toBe('provider');
    expect(applyBackupSnapshotImmutabilityMock).toHaveBeenCalledWith(expect.objectContaining({
      provider: 's3',
      snapshotId: 'provider-snap-1',
      retainUntil: expect.any(Date),
    }));
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'backup.snapshot.immutability.apply.provider' }),
    );
  });

  it('applies provider immutability under the snapshot\'s recorded key root (#7081)', async () => {
    const prefixed = { keyLayout: 'prefixed_flat', keyPrefix: 'msp/acme' };
    selectMock
      .mockReturnValueOnce(chainMock([makeSnapshot(prefixed)]))
      .mockReturnValueOnce(chainMock([makeSnapshot(prefixed)]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'backups', region: 'us-east-1' } }]));
    updateMock.mockReturnValueOnce(chainMock([makeSnapshot({ ...prefixed, isImmutable: true, immutabilityEnforcement: 'provider' })]));
    checkBackupProviderCapabilitiesMock.mockResolvedValueOnce({ objectLock: { supported: true, error: null } });
    applyBackupSnapshotImmutabilityMock.mockResolvedValueOnce({ enforcement: 'provider', objectCount: 2 });

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/immutability`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'Regulatory lock', immutableDays: 30, enforcement: 'provider' }),
    });

    expect(res.status).toBe(200);
    expect(applyBackupSnapshotImmutabilityMock).toHaveBeenCalledWith(expect.objectContaining({
      snapshotId: 'provider-snap-1',
      keyLayout: 'prefixed_flat',
      keyPrefix: 'msp/acme',
    }));
  });

  it('keeps the layout manifest key LOGICAL for a prefixed snapshot (#7081)', async () => {
    selectMock.mockReturnValueOnce(chainMock([
      makeSnapshot({ snapshotId: 'snap-ext-9', layoutManifest: { disks: [] }, keyLayout: 'prefixed_flat', keyPrefix: 'msp/acme' }),
    ]));
    const res = await app.request('/backup/snapshots', { method: 'GET', headers: { Authorization: 'Bearer token' } });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Built from the snapshot id alone; the key root never reaches the response.
    expect(body.data[0].layoutManifestKey).toBe('backups/snap-ext-9/layout.json');
    expect(JSON.stringify(body.data[0])).not.toContain('msp/acme');
  });

  it('rejects attempts to shorten an existing immutability window', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([
        makeSnapshot({
          isImmutable: true,
          immutableUntil: new Date('2030-06-01T00:00:00.000Z'),
          immutabilityEnforcement: 'application',
        }),
      ]))
      .mockReturnValueOnce(chainMock([
        makeSnapshot({
          isImmutable: true,
          immutableUntil: new Date('2030-06-01T00:00:00.000Z'),
          immutabilityEnforcement: 'application',
        }),
      ]));

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/immutability`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'Try shorten', extendUntil: '2030-05-01T00:00:00.000Z', enforcement: 'application' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('extended forward');
  });

  it('rejects manual provider immutability when object lock is unavailable', async () => {
    selectMock
      .mockReturnValueOnce(chainMock([makeSnapshot()]))
      .mockReturnValueOnce(chainMock([makeSnapshot()]))
      .mockReturnValueOnce(chainMock([{ provider: 's3', providerConfig: { bucket: 'backups', region: 'us-east-1' } }]));
    checkBackupProviderCapabilitiesMock.mockResolvedValueOnce({
      objectLock: {
        supported: false,
        error: 'Bucket object lock is not enabled',
      },
    });

    const res = await app.request(`/backup/snapshots/${SNAPSHOT_ID}/immutability`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ reason: 'Regulatory lock', immutableDays: 30, enforcement: 'provider' }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain('Bucket object lock is not enabled');
    expect(applyBackupSnapshotImmutabilityMock).not.toHaveBeenCalled();
  });
});
