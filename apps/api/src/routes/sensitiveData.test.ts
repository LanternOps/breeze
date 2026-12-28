import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  }
,
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runAfterDbContextCommit: vi.fn(),
}));

vi.mock('../db/schema', () => ({
  devices: {},
  sensitiveDataScans: {},
  sensitiveDataFindings: {},
  sensitiveDataPolicies: {
    id: 'id',
    orgId: 'orgId',
    partnerId: 'partnerId',
    name: 'name',
    scope: 'scope',
    detectionClasses: 'detectionClasses',
    schedule: 'schedule',
    isActive: 'isActive',
    executionAuthorityVersion: 'executionAuthorityVersion',
    executionAuthorityKind: 'executionAuthorityKind',
    executionAuthoritySiteIds: 'executionAuthoritySiteIds',
    executionAuthorityUserId: 'executionAuthorityUserId',
    executionAuthorityPrincipalKind: 'executionAuthorityPrincipalKind',
    executionAuthorityFingerprint: 'executionAuthorityFingerprint',
    executionAuthorityCapturedAt: 'executionAuthorityCapturedAt',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt'
  },
  organizations: { id: 'orgId', partnerId: 'partnerId', type: 'type' },
  users: {},
}));

// authMiddleware is a vi.fn() so individual tests can override the auth
// context (scope/partnerId/partnerOrgAccess) via mockImplementation — needed
// to exercise the partner-wide write gate (#2131). requireScope is a plain
// passthrough: it must NOT re-set 'auth' (it used to, clobbering whatever
// authMiddleware — or a per-test override — set for every route below it in
// the chain, since every /policies route applies requireScope after
// authMiddleware).
vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: '11111111-1111-1111-1111-111111111111',
      partnerId: null,
      partnerOrgAccess: null,
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      orgCondition: () => undefined,
      canAccessOrg: () => true,
      allowedSiteIds: c.req.header('x-restrict-site') ? [c.req.header('x-restrict-site')] : undefined,
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (c: any, next: any) => {
    // Mirror the real middleware: populate permissions.allowedSiteIds when the
    // caller is site-restricted (signalled here via the x-restrict-site header).
    const restrict = c.req.header('x-restrict-site');
    c.set('permissions', {
      permissions: c.req.header('x-can-execute')
        ? [{ resource: 'devices', action: 'execute' }]
        : [],
      allowedSiteIds: restrict ? [restrict] : undefined,
      scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111',
      partnerId: null, roleId: 'role-1',
    });
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next())
}));

vi.mock('../services/commandQueue', () => ({
  CommandTypes: {
    ENCRYPT_FILE: 'encrypt_file',
    QUARANTINE_FILE: 'quarantine_file',
    SECURE_DELETE_FILE: 'secure_delete_file'
  },
  queueCommand: vi.fn().mockResolvedValue({ id: 'cmd-1' })
}));

vi.mock('../jobs/sensitiveDataJobs', () => ({
  enqueueSensitiveDataScan: vi.fn().mockResolvedValue({ jobId: 'job-1', added: true })
}));

vi.mock('../services/eventBus', () => ({
  publishEvent: vi.fn().mockResolvedValue('event-1')
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('./metrics', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./metrics')>()),
  recordSensitiveDataScanQueued: vi.fn(),
}));

import { db, runAfterDbContextCommit } from '../db';
import { authMiddleware } from '../middleware/auth';
import { enqueueSensitiveDataScan } from '../jobs/sensitiveDataJobs';
import { queueCommand } from '../services/commandQueue';
import { writeRouteAudit } from '../services/auditEvents';
import { captureException } from '../services/sentry';
import { recordSensitiveDataScanQueued } from './metrics';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import { policyScopeSchema, sensitiveDataRoutes } from './sensitiveData';

describe('policyScopeSchema suppressFilePathRegex byte budget (#9976)', () => {
  // The agent (sensitive_data_scan.go compileRegexSlice) silently SKIPS a
  // pattern longer than 512 UTF-8 bytes, so the scan would run without the
  // suppression. zod 4.6 counts `.max(300)` in code points (up to 1200 bytes).
  const EMOJI = '\u{1F600}'; // 4 UTF-8 bytes

  it('accepts a pattern that fits the agent byte cap', () => {
    expect(policyScopeSchema.safeParse({ suppressFilePathRegex: [EMOJI.repeat(128)] }).success).toBe(true);
    expect(policyScopeSchema.safeParse({ suppressFilePathRegex: ['a'.repeat(300)] }).success).toBe(true);
  });

  it('rejects a pattern within 300 code points but over 512 UTF-8 bytes', () => {
    expect(policyScopeSchema.safeParse({ suppressFilePathRegex: [EMOJI.repeat(129)] }).success).toBe(false);
  });
});

function mockDeviceLookup(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(rows)
    })
  } as any);
}

function mockInsertReturning(rows: any[]) {
  const values = vi.fn().mockReturnValue({
    returning: vi.fn().mockResolvedValue(rows)
  });
  vi.mocked(db.insert).mockReturnValueOnce({ values } as any);
  return values;
}

// db.select().from().where() — used by the remediate findings lookup
function mockSelectFromWhere(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(rows)
    })
  } as any);
}

// db.select().from().where().limit() — used by policy update/delete existing lookup
function mockSelectFromWhereLimit(rows: any[]) {
  mockSelectLimitThenLock(rows, rows);
}

// A `.limit()` read that can also be awaited through `.for('update')`; the
// locked read can return a newer version of the row than the plain one.
function mockSelectLimitThenLock(plainRows: any[], lockedRows: any[]) {
  const lock = vi.fn().mockResolvedValue(lockedRows);
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockReturnValue(Object.assign(Promise.resolve(plainRows), { for: lock }))
      })
    })
  } as any);
  return lock;
}

// db.update().set().where() — status-flip / destructive metadata writes
function mockUpdateSetWhere() {
  vi.mocked(db.update).mockReturnValueOnce({
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined)
    })
  } as any);
}

// db.update().set().where().returning() — policy update
function mockUpdateSetWhereReturning(rows: any[]) {
  const set = vi.fn().mockReturnValue({
    where: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue(rows)
    })
  });
  vi.mocked(db.update).mockReturnValueOnce({ set } as any);
  return set;
}

// db.delete().where() — policy delete
function mockDeleteWhere() {
  vi.mocked(db.delete).mockReturnValueOnce({
    where: vi.fn().mockResolvedValue(undefined)
  } as any);
}

describe('sensitive data routes', () => {
  let app: Hono;
  const deviceId = '11111111-1111-1111-1111-111111111111';
  const scanId = '22222222-2222-2222-2222-222222222222';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
        scope: 'organization',
        orgId: '11111111-1111-1111-1111-111111111111',
        partnerId: null,
        partnerOrgAccess: null,
        accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
        orgCondition: () => undefined,
        canAccessOrg: () => true,
        allowedSiteIds: c.req.header('x-restrict-site') ? [c.req.header('x-restrict-site')] : undefined,
      });
      return next();
    });
    app = new Hono();
    app.route('/sensitive-data', sensitiveDataRoutes);
  });

  it('queues sensitive data scans for accessible devices', async () => {
    mockDeviceLookup([
      {
        id: deviceId,
        orgId: '11111111-1111-1111-1111-111111111111',
        hostname: 'host-1',
        status: 'online'
      }
    ]);
    mockInsertReturning([{ id: scanId, deviceId, orgId: '11111111-1111-1111-1111-111111111111' }]);

    const res = await app.request('/sensitive-data/scan', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceIds: [deviceId],
        detectionClasses: ['credential']
      })
    });

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.data.scans).toHaveLength(1);
    expect(body.data.queued).toBe(1);
  });

  it('reuses recent scans for matching idempotency requests', async () => {
    // The device-site check runs before the replay lookup.
    mockDeviceLookup([{ id: deviceId, orgId: '11111111-1111-1111-1111-111111111111', hostname: 'host-1', status: 'online' }]);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockResolvedValue([
            {
              id: scanId,
              orgId: '11111111-1111-1111-1111-111111111111',
              deviceId,
              status: 'queued',
              createdAt: new Date('2026-02-26T00:00:00Z')
            }
          ])
        })
      })
    } as any);

    const res = await app.request('/sensitive-data/scan', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-abc-123'
      },
      body: JSON.stringify({
        deviceIds: [deviceId],
        detectionClasses: ['credential']
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.idempotentReuse).toBe(true);
    expect(body.data.scans).toHaveLength(1);
    expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
  });

  it('an idempotent replay from a caller without the device site gets 403, not the earlier scans', async () => {
    // One row shaped as both a prior scan and the device, so the test holds
    // whichever lookup runs first: the replay must never answer before the
    // device-site check.
    const row = {
      id: scanId, orgId: '11111111-1111-1111-1111-111111111111', deviceId, status: 'queued',
      createdAt: new Date('2026-02-26T00:00:00Z'), hostname: 'host-1',
      siteId: '33333333-3333-3333-3333-333333333333',
    };
    const chain: any = Promise.resolve([row]);
    chain.from = () => chain;
    chain.where = () => chain;
    chain.orderBy = () => chain;
    vi.mocked(db.select).mockReturnValueOnce(chain).mockReturnValueOnce(chain);

    const res = await app.request('/sensitive-data/scan', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token', 'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-abc-123',
        'x-restrict-site': '22222222-2222-2222-2222-222222222222',
      },
      body: JSON.stringify({ deviceIds: [deviceId], detectionClasses: ['credential'] }),
    });
    vi.mocked(db.select).mockReset();

    expect(res.status).toBe(403);
    expect(JSON.stringify(await res.json())).not.toContain(scanId);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('queues the scan dispatch only after the request transaction commits', async () => {
    mockDeviceLookup([{ id: deviceId, orgId: '11111111-1111-1111-1111-111111111111', hostname: 'host-1', status: 'online' }]);
    mockInsertReturning([{ id: scanId, deviceId, orgId: '11111111-1111-1111-1111-111111111111' }]);

    const res = await app.request('/sensitive-data/scan', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds: [deviceId], detectionClasses: ['credential'] }),
    });

    expect(res.status).toBe(202);
    expect(enqueueSensitiveDataScan).not.toHaveBeenCalled();
    expect(runAfterDbContextCommit).toHaveBeenCalledTimes(1);
    await (vi.mocked(runAfterDbContextCommit).mock.calls[0]![1] as () => Promise<unknown>)();
    expect(enqueueSensitiveDataScan).toHaveBeenCalledWith(scanId);
  });

  it('a manual scan job that cannot be enqueued after commit is reported to error reporting, not thrown', async () => {
    mockDeviceLookup([{ id: deviceId, orgId: '11111111-1111-1111-1111-111111111111', hostname: 'host-1', status: 'online' }]);
    mockInsertReturning([{ id: scanId, deviceId, orgId: '11111111-1111-1111-1111-111111111111' }]);
    vi.mocked(enqueueSensitiveDataScan).mockRejectedValueOnce(new Error('redis down'));

    const res = await app.request('/sensitive-data/scan', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds: [deviceId], detectionClasses: ['credential'] }),
    });

    expect(res.status).toBe(202);
    await expect((vi.mocked(runAfterDbContextCommit).mock.calls[0]![1] as () => Promise<unknown>)()).resolves.toBeUndefined();
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureException).mock.calls[0]![0]).toMatchObject({ message: 'redis down' });
  });

  it('counts manual scans as queued only for the jobs enqueued after commit', async () => {
    const secondScanId = '55555555-5555-5555-5555-555555555555';
    const secondDeviceId = '66666666-6666-6666-6666-666666666666';
    mockDeviceLookup([
      { id: deviceId, orgId: '11111111-1111-1111-1111-111111111111', hostname: 'host-1', status: 'online' },
      { id: secondDeviceId, orgId: '11111111-1111-1111-1111-111111111111', hostname: 'host-2', status: 'online' },
    ]);
    mockInsertReturning([
      { id: scanId, deviceId, orgId: '11111111-1111-1111-1111-111111111111' },
      { id: secondScanId, deviceId: secondDeviceId, orgId: '11111111-1111-1111-1111-111111111111' },
    ]);
    vi.mocked(enqueueSensitiveDataScan)
      .mockResolvedValueOnce({ jobId: 'job-1', added: true })
      .mockRejectedValueOnce(new Error('redis down'));

    const res = await app.request('/sensitive-data/scan', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds: [deviceId, secondDeviceId], detectionClasses: ['credential'] }),
    });

    expect(res.status).toBe(202);
    expect(recordSensitiveDataScanQueued).not.toHaveBeenCalled();
    await (vi.mocked(runAfterDbContextCommit).mock.calls[0]![1] as () => Promise<unknown>)();
    expect(recordSensitiveDataScanQueued).toHaveBeenCalledTimes(1);
    expect(recordSensitiveDataScanQueued).toHaveBeenCalledWith(1);
  });

  it('does not count a scan whose pending dispatch job was reused as newly queued', async () => {
    const secondScanId = '55555555-5555-5555-5555-555555555555';
    const secondDeviceId = '66666666-6666-6666-6666-666666666666';
    mockDeviceLookup([
      { id: deviceId, orgId: '11111111-1111-1111-1111-111111111111', hostname: 'host-1', status: 'online' },
      { id: secondDeviceId, orgId: '11111111-1111-1111-1111-111111111111', hostname: 'host-2', status: 'online' },
    ]);
    mockInsertReturning([
      { id: scanId, deviceId, orgId: '11111111-1111-1111-1111-111111111111' },
      { id: secondScanId, deviceId: secondDeviceId, orgId: '11111111-1111-1111-1111-111111111111' },
    ]);
    vi.mocked(enqueueSensitiveDataScan)
      .mockResolvedValueOnce({ jobId: 'job-1', added: true })
      .mockResolvedValueOnce({ jobId: 'sensitive-scan-existing', added: false });

    const res = await app.request('/sensitive-data/scan', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceIds: [deviceId, secondDeviceId], detectionClasses: ['credential'] }),
    });

    expect(res.status).toBe(202);
    await (vi.mocked(runAfterDbContextCommit).mock.calls[0]![1] as () => Promise<unknown>)();
    expect(recordSensitiveDataScanQueued).toHaveBeenCalledWith(1);
  });

  it('an idempotent replay does not enqueue a queued scan the worker already throttled and rescheduled', async () => {
    const throttledScanId = '88888888-8888-8888-8888-888888888888';
    mockDeviceLookup([{ id: deviceId, orgId: '11111111-1111-1111-1111-111111111111', hostname: 'host-1', status: 'online' }]);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockResolvedValue([
            { id: scanId, orgId: '11111111-1111-1111-1111-111111111111', deviceId, status: 'queued', createdAt: new Date('2026-02-26T00:00:00Z'), summary: null },
            {
              id: throttledScanId, orgId: '11111111-1111-1111-1111-111111111111', deviceId, status: 'queued',
              createdAt: new Date('2026-02-25T00:00:00Z'),
              summary: { throttle: { throttled: true, reason: 'org_queue_limit', requeuedAt: '2026-02-25T00:00:05Z' } },
            },
          ])
        })
      })
    } as any);

    const res = await app.request('/sensitive-data/scan', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-abc-123' },
      body: JSON.stringify({ deviceIds: [deviceId], detectionClasses: ['credential'] }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.queued).toBe(2);
    await (vi.mocked(runAfterDbContextCommit).mock.calls[0]![1] as () => Promise<unknown>)();
    expect(enqueueSensitiveDataScan).toHaveBeenCalledTimes(1);
    expect(enqueueSensitiveDataScan).toHaveBeenCalledWith(scanId);
    // The throttle state is read for this decision only, not answered.
    expect(body.data.scans[1]).not.toHaveProperty('summary');
  });

  it('an idempotent replay enqueues its still-queued scans again after commit', async () => {
    const doneScanId = '77777777-7777-7777-7777-777777777777';
    mockDeviceLookup([{ id: deviceId, orgId: '11111111-1111-1111-1111-111111111111', hostname: 'host-1', status: 'online' }]);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockResolvedValue([
            { id: scanId, orgId: '11111111-1111-1111-1111-111111111111', deviceId, status: 'queued', createdAt: new Date('2026-02-26T00:00:00Z') },
            { id: doneScanId, orgId: '11111111-1111-1111-1111-111111111111', deviceId, status: 'completed', createdAt: new Date('2026-02-25T00:00:00Z') },
          ])
        })
      })
    } as any);

    const res = await app.request('/sensitive-data/scan', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json', 'Idempotency-Key': 'idem-abc-123' },
      body: JSON.stringify({ deviceIds: [deviceId], detectionClasses: ['credential'] }),
    });

    expect(res.status).toBe(200);
    expect((await res.json()).data.idempotentReuse).toBe(true);
    expect(enqueueSensitiveDataScan).not.toHaveBeenCalled();
    expect(runAfterDbContextCommit).toHaveBeenCalledTimes(1);
    await (vi.mocked(runAfterDbContextCommit).mock.calls[0]![1] as () => Promise<unknown>)();
    expect(enqueueSensitiveDataScan).toHaveBeenCalledTimes(1);
    expect(enqueueSensitiveDataScan).toHaveBeenCalledWith(scanId);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('returns a scan status with findings summary', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([
                {
                  id: scanId,
                  orgId: '11111111-1111-1111-1111-111111111111',
                  deviceId,
                  policyId: null,
                  status: 'completed',
                  startedAt: new Date('2026-02-26T00:00:00Z'),
                  completedAt: new Date('2026-02-26T00:01:00Z'),
                  createdAt: new Date('2026-02-26T00:00:00Z'),
                  summary: { findingsCount: 1 },
                  deviceName: 'host-1'
                }
              ])
            })
          })
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            { id: 'f-1', risk: 'critical', status: 'open' }
          ])
        })
      } as any);

    const res = await app.request(`/sensitive-data/scans/${scanId}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.id).toBe(scanId);
    expect(body.data.findings.total).toBe(1);
    expect(body.data.findings.byRisk.critical).toBe(1);
  });

  it('requires explicit confirmation for destructive remediation', async () => {
    const res = await app.request('/sensitive-data/remediate', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        findingIds: ['33333333-3333-3333-3333-333333333333'],
        action: 'secure_delete'
      })
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('confirm=true');
  });

  it('supports remediation dry-run without queueing commands', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          {
            id: '33333333-3333-3333-3333-333333333333',
            orgId: '11111111-1111-1111-1111-111111111111',
            deviceId,
            filePath: '/tmp/secret.txt',
            status: 'open'
          }
        ])
      })
    } as any);

    const res = await app.request('/sensitive-data/remediate', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        findingIds: ['33333333-3333-3333-3333-333333333333'],
        action: 'quarantine',
        confirm: true,
        dryRun: true
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.dryRun).toBe(true);
    expect(body.data.eligible).toBe(1);
    expect(queueCommand).not.toHaveBeenCalled();
  });

  // --- Site-axis (app-layer) enforcement ---

  describe('site-scope enforcement', () => {
    const allowedSite = 'site-a';
    const forbiddenSite = 'site-b';
    const findingId = '33333333-3333-3333-3333-333333333333';
    const orgId = '11111111-1111-1111-1111-111111111111';

    // db.select({id, siteId}).from(devices).where(...) — remediate site lookup
    function mockDeviceSiteLookup(rows: any[]) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(rows)
        })
      } as any);
    }

    it('blocks a site-restricted user from remediating an out-of-site finding (403)', async () => {
      // 1) findings lookup, 2) device-site lookup (device in forbidden site)
      mockSelectFromWhere([
        { id: findingId, orgId, deviceId, filePath: '/tmp/secret.txt', status: 'open' }
      ]);
      mockDeviceSiteLookup([{ id: deviceId, siteId: forbiddenSite }]);

      const res = await app.request('/sensitive-data/remediate', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'Content-Type': 'application/json',
          'x-restrict-site': allowedSite
        },
        body: JSON.stringify({
          findingIds: [findingId],
          action: 'quarantine',
          confirm: true
        })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/site/i);
      // No command queued, no status flip for the out-of-site device.
      expect(queueCommand).not.toHaveBeenCalled();
    });

    it('blocks secure_delete (most destructive) for an out-of-site finding (403, no command queued)', async () => {
      // The destructive-path deny must hold for the most dangerous action too:
      // a site-restricted user cannot secure_delete a finding on a device
      // outside their allowed sites. 1) findings lookup, 2) device-site lookup.
      mockSelectFromWhere([
        { id: findingId, orgId, deviceId, filePath: '/tmp/secret.txt', status: 'open' }
      ]);
      mockDeviceSiteLookup([{ id: deviceId, siteId: forbiddenSite }]);

      const res = await app.request('/sensitive-data/remediate', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'Content-Type': 'application/json',
          'x-restrict-site': allowedSite
        },
        body: JSON.stringify({
          findingIds: [findingId],
          action: 'secure_delete',
          confirm: true
        })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/site/i);
      // The most destructive command must NOT be dispatched.
      expect(queueCommand).not.toHaveBeenCalled();
    });

    it('fails closed when a finding device row does not resolve (dangling deviceId, 403)', async () => {
      // The site-axis guard loads the distinct finding device ids and rejects if
      // any device row fails to resolve (findingDevices.length !== deviceIds.length)
      // — e.g. a dangling / cross-org deviceId. Rig the device lookup to return
      // FEWER rows than the findings' distinct device ids: two findings on two
      // distinct devices, but only one device row comes back.
      const findingId2 = '55555555-5555-5555-5555-555555555555';
      const deviceId2 = '66666666-6666-6666-6666-666666666666';
      mockSelectFromWhere([
        { id: findingId, orgId, deviceId, filePath: '/tmp/secret.txt', status: 'open' },
        { id: findingId2, orgId, deviceId: deviceId2, filePath: '/tmp/secret2.txt', status: 'open' }
      ]);
      // Only ONE of the two distinct device ids resolves (the other is in the
      // allowed site to prove it's the missing-row check, not a site deny, that
      // trips the 403).
      mockDeviceSiteLookup([{ id: deviceId, siteId: allowedSite }]);

      const res = await app.request('/sensitive-data/remediate', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'Content-Type': 'application/json',
          'x-restrict-site': allowedSite
        },
        body: JSON.stringify({
          findingIds: [findingId, findingId2],
          action: 'quarantine',
          confirm: true
        })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toMatch(/site/i);
      // Fail-closed: no command queued when a device row can't be resolved.
      expect(queueCommand).not.toHaveBeenCalled();
    });

    it('allows remediation when the finding device is within the site allowlist', async () => {
      mockSelectFromWhere([
        { id: findingId, orgId, deviceId, filePath: '/tmp/secret.txt', status: 'open' }
      ]);
      mockDeviceSiteLookup([{ id: deviceId, siteId: allowedSite }]);
      mockUpdateSetWhere();

      const res = await app.request('/sensitive-data/remediate', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'Content-Type': 'application/json',
          'x-restrict-site': allowedSite
        },
        body: JSON.stringify({
          findingIds: [findingId],
          action: 'quarantine',
          confirm: true
        })
      });

      expect(res.status).toBe(202);
      expect(queueCommand).toHaveBeenCalledTimes(1);
    });

    it('dashboard remediated24h counts by remediatedAt, not lastSeenAt (#9682)', async () => {
      const h = 60 * 60 * 1000;
      const ago = (ms: number) => new Date(Date.now() - ms);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([
            // seen 2 days ago, remediated 1h ago -> counted
            { dataType: 'pci', risk: 'high', status: 'remediated', lastSeenAt: ago(48 * h), remediatedAt: ago(1 * h) },
            // seen 23h ago, remediated 3 days ago -> not counted
            { dataType: 'pci', risk: 'high', status: 'remediated', lastSeenAt: ago(23 * h), remediatedAt: ago(72 * h) },
            // remediated with no timestamp -> not counted
            { dataType: 'pci', risk: 'high', status: 'remediated', lastSeenAt: ago(1 * h), remediatedAt: null },
            // status gate: only 'remediated' rows count, whatever their timestamps
            { dataType: 'pci', risk: 'high', status: 'open', lastSeenAt: ago(1 * h), remediatedAt: ago(1 * h) }
          ])
        })
      } as any);

      const res = await app.request('/sensitive-data/dashboard', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.totals.remediated24h).toBe(1);
    });

    it('dashboard excludes out-of-site findings for a site-restricted user', async () => {
      // Site-restricted path adds an innerJoin before .where(); the join filters
      // out the forbidden-site finding, so only the allowed-site row is returned.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([
              { dataType: 'pci', risk: 'high', status: 'open', lastSeenAt: new Date() }
            ])
          })
        })
      } as any);

      const res = await app.request('/sensitive-data/dashboard', {
        method: 'GET',
        headers: { Authorization: 'Bearer token', 'x-restrict-site': allowedSite }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // Only the in-site finding is counted; the forbidden-site PCI total leaks nothing.
      expect(body.data.totals.findings).toBe(1);
      expect(body.data.byDataType.pci).toBe(1);
    });
  });

  // --- SOC2 audit coverage ---

  const findingId = '33333333-3333-3333-3333-333333333333';
  const policyId = '44444444-4444-4444-4444-444444444444';
  const orgId = '11111111-1111-1111-1111-111111111111';

  it('audits status-flip remediation (accept_risk) as a risk-acceptance decision', async () => {
    mockSelectFromWhere([
      { id: findingId, orgId, deviceId, filePath: '/tmp/secret.txt', status: 'open' }
    ]);
    mockUpdateSetWhere();

    const res = await app.request('/sensitive-data/remediate', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        findingIds: [findingId],
        action: 'accept_risk'
      })
    });

    expect(res.status).toBe(200);
    expect(writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(writeRouteAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'sensitive_data.finding.accept_risk',
        resourceType: 'sensitive_data_finding',
        details: expect.objectContaining({
          action: 'accept_risk',
          findingIds: [findingId],
          count: 1
        })
      })
    );
  });

  it('audits destructive remediation (quarantine) with queued/failed counts', async () => {
    mockSelectFromWhere([
      { id: findingId, orgId, deviceId, filePath: '/tmp/secret.txt', status: 'open' }
    ]);
    mockUpdateSetWhere();

    const res = await app.request('/sensitive-data/remediate', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        findingIds: [findingId],
        action: 'quarantine',
        confirm: true
      })
    });

    expect(res.status).toBe(202);
    expect(writeRouteAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'sensitive_data.finding.remediate',
        resourceType: 'sensitive_data_finding',
        details: expect.objectContaining({
          action: 'quarantine',
          queued: 1,
          failed: 0
        })
      })
    );
  });

  it('audits policy creation', async () => {
    mockInsertReturning([
      { id: policyId, orgId, name: 'My Policy', createdAt: new Date(), updatedAt: new Date() }
    ]);

    const res = await app.request('/sensitive-data/policies', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'My Policy',
        detectionClasses: ['credential']
      })
    });

    expect(res.status).toBe(201);
    expect(writeRouteAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'sensitive_data_policy.create',
        resourceType: 'sensitive_data_policy',
        resourceId: policyId,
        resourceName: 'My Policy'
      })
    );
  });

  it('denies an active recurring policy without devices:execute before insert or audit', async () => {
    const res = await app.request('/sensitive-data/policies', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Nightly credential scan',
        detectionClasses: ['credential'],
        schedule: { type: 'interval', intervalMinutes: 60 },
      }),
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('binds an execute-authorized recurring policy to the caller selected site', async () => {
    const values = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{
        id: policyId, orgId, partnerId: null, name: 'Scoped scan', scope: {},
        detectionClasses: ['credential'], schedule: { type: 'interval', intervalMinutes: 60 },
        isActive: true, createdBy: 'user-1', createdAt: new Date(), updatedAt: new Date(),
        executionAuthorityVersion: 1,
        executionAuthorityKind: 'organization_restricted',
        executionAuthoritySiteIds: ['22222222-2222-2222-2222-222222222222'],
        executionAuthorityUserId: 'user-1', executionAuthorityPrincipalKind: 'user',
        executionAuthorityFingerprint: 'a'.repeat(64), executionAuthorityCapturedAt: new Date(),
      }]),
    });
    vi.mocked(db.insert).mockReturnValueOnce({ values } as any);

    const res = await app.request('/sensitive-data/policies', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token', 'Content-Type': 'application/json',
        'x-can-execute': '1', 'x-restrict-site': '22222222-2222-2222-2222-222222222222',
      },
      body: JSON.stringify({
        name: 'Scoped scan', detectionClasses: ['credential'],
        schedule: { type: 'interval', intervalMinutes: 60 },
      }),
    });

    expect(res.status).toBe(201);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      executionAuthorityVersion: 1,
      executionAuthorityKind: 'organization_restricted',
      executionAuthoritySiteIds: ['22222222-2222-2222-2222-222222222222'],
      executionAuthorityUserId: 'user-1',
    }));
    expect(JSON.stringify(await res.json())).not.toContain('executionAuthority');
  });

  it('rejects an explicit hidden-device schedule opaquely before policy insertion', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
      }),
    } as any);
    const res = await app.request('/sensitive-data/policies', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token', 'Content-Type': 'application/json',
        'x-can-execute': '1', 'x-restrict-site': '22222222-2222-2222-2222-222222222222',
      },
      body: JSON.stringify({
        name: 'Hidden target', detectionClasses: ['credential'],
        schedule: {
          type: 'interval', intervalMinutes: 60,
          deviceIds: ['33333333-3333-3333-3333-333333333333'],
        },
      }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Scheduled scan target is outside authorized scope' });
    expect(db.insert).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('denies modification of an active recurring policy without execute authority', async () => {
    mockSelectFromWhereLimit([{
      id: policyId, orgId, partnerId: null, name: 'Recurring', scope: {},
      detectionClasses: ['credential'], schedule: { type: 'cron', cron: '0 2 * * *' },
      isActive: true,
    }]);

    const res = await app.request(`/sensitive-data/policies/${policyId}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Changed payload authority' }),
    });

    expect(res.status).toBe(403);
    expect(db.update).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('lets a writer disable a recurring policy and clears its execution envelope', async () => {
    mockSelectFromWhereLimit([{
      id: policyId, orgId, partnerId: null, name: 'Recurring', scope: {},
      detectionClasses: ['credential'], schedule: { type: 'cron', cron: '0 2 * * *' },
      isActive: true,
    }]);
    const set = vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([{
          id: policyId, orgId, partnerId: null, name: 'Recurring', scope: {},
          detectionClasses: ['credential'], schedule: { type: 'cron', cron: '0 2 * * *' },
          isActive: false, createdAt: new Date(), updatedAt: new Date(),
        }]),
      }),
    });
    vi.mocked(db.update).mockReturnValueOnce({ set } as any);

    const res = await app.request(`/sensitive-data/policies/${policyId}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: false }),
    });

    expect(res.status).toBe(200);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({
      isActive: false,
      executionAuthorityVersion: null,
      executionAuthorityFingerprint: null,
    }));
  });

  it('audits policy update with changedFields', async () => {
    mockSelectFromWhereLimit([
      { id: policyId, orgId, name: 'Old Name', scope: {}, detectionClasses: ['credential'], schedule: null, isActive: true }
    ]);
    mockUpdateSetWhereReturning([
      { id: policyId, orgId, name: 'New Name', createdAt: new Date(), updatedAt: new Date() }
    ]);

    const res = await app.request(`/sensitive-data/policies/${policyId}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'New Name' })
    });

    expect(res.status).toBe(200);
    expect(writeRouteAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'sensitive_data_policy.update',
        resourceType: 'sensitive_data_policy',
        resourceId: policyId,
        resourceName: 'New Name',
        details: expect.objectContaining({
          changedFields: expect.arrayContaining(['name'])
        })
      })
    );
  });

  describe('the time zone of a policy schedule is checked when it is saved', () => {
    const UNKNOWN_ZONE = 'Not/A_Zone';
    const schedule = (over: Record<string, unknown> = {}) => ({ enabled: false, type: 'cron', cron: '0 2 * * *', timezone: 'UTC', ...over });
    const request = (method: string, path: string, body: unknown) => app.request(path, {
      method,
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const create = (over: Record<string, unknown>) => request('POST', '/sensitive-data/policies', {
      name: 'Nightly', detectionClasses: ['credential'], schedule: schedule(over),
    });
    const expectZoneRefusal = async (res: Response) => {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { issues: unknown }).issues).toEqual([
        expect.objectContaining({ path: ['schedule', 'timezone'], message: 'Invalid IANA timezone' }),
      ]);
    };
    const stored = (over: Record<string, unknown> = {}) => ({
      id: policyId, orgId, partnerId: null, name: 'Nightly', scope: {}, detectionClasses: ['credential'], isActive: true,
      schedule: { ...schedule(over), lastRunAt: '2026-12-01T02:00:00.000Z' },
      createdAt: new Date(), updatedAt: new Date(),
    });

    it('a new policy with an unknown time zone is refused on the field', async () => {
      await expectZoneRefusal(await create({ timezone: UNKNOWN_ZONE }));
      expect(db.insert).not.toHaveBeenCalled();
    });

    it.each(['US/Mountain', '', undefined])('a new policy with time zone %j is saved', async (timezone) => {
      mockInsertReturning([stored()]);
      expect((await create({ timezone })).status).toBe(201);
    });

    it('an update that sets an unknown time zone is refused on the field', async () => {
      mockSelectFromWhereLimit([stored()]);
      await expectZoneRefusal(await request('PUT', `/sensitive-data/policies/${policyId}`, { schedule: schedule({ timezone: UNKNOWN_ZONE }) }));
      expect(db.update).not.toHaveBeenCalled();
    });

    it('an update that leaves the stored schedule as it is is saved, one that changes it is refused', async () => {
      const put = (over: Record<string, unknown>) => {
        mockSelectFromWhereLimit([stored({ timezone: UNKNOWN_ZONE })]);
        mockUpdateSetWhereReturning([stored({ timezone: UNKNOWN_ZONE })]);
        return request('PUT', `/sensitive-data/policies/${policyId}`, { name: 'Renamed', schedule: schedule({ timezone: UNKNOWN_ZONE, ...over }) });
      };
      expect((await put({})).status).toBe(200);
      expect(db.update).toHaveBeenCalledTimes(1);
      await expectZoneRefusal(await put({ cron: '0 3 * * *' }));
      expect(db.update).toHaveBeenCalledTimes(1);
    });

    const MANUAL = { type: 'manual', cron: undefined };
    const INTERVAL = { type: 'interval', intervalMinutes: 60, cron: undefined };

    it.each([MANUAL, INTERVAL])('a $type schedule does not run by the zone, so any is saved with it', async (over) => {
      mockInsertReturning([stored()]);
      expect((await create({ timezone: UNKNOWN_ZONE, ...over })).status).toBe(201);
      // Moved off the cron schedule it was stored with, as the form sends it.
      vi.mocked(db.update).mockReset();
      mockSelectFromWhereLimit([stored({ timezone: UNKNOWN_ZONE })]);
      const set = mockUpdateSetWhereReturning([stored()]);
      const body = { schedule: schedule({ timezone: UNKNOWN_ZONE, ...over }) };
      expect((await request('PUT', `/sensitive-data/policies/${policyId}`, body)).status).toBe(200);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ schedule: expect.objectContaining({ type: over.type, timezone: UNKNOWN_ZONE }) }));
    });

    it.each([MANUAL, INTERVAL])('switching a $type schedule back to cron with the stored zone is refused on the field', async (over) => {
      mockSelectFromWhereLimit([stored({ timezone: UNKNOWN_ZONE, ...over })]);
      await expectZoneRefusal(await request('PUT', `/sensitive-data/policies/${policyId}`, { schedule: schedule({ timezone: UNKNOWN_ZONE }) }));
      expect(db.update).not.toHaveBeenCalled();
    });

    it('spaces around the time zone are removed before the check and the save', async () => {
      const values = mockInsertReturning([stored()]);
      expect((await create({ timezone: '  America/Denver ' })).status).toBe(201);
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ schedule: expect.objectContaining({ timezone: 'America/Denver' }) }));
      await expectZoneRefusal(await create({ timezone: ' Not/A_Zone ' }));
      // Sent back with a stored one that has them.
      mockSelectFromWhereLimit([stored({ timezone: ' Not/A_Zone ' })]);
      mockUpdateSetWhereReturning([stored()]);
      expect((await request('PUT', `/sensitive-data/policies/${policyId}`, { schedule: schedule({ timezone: 'Not/A_Zone' }) })).status).toBe(200);
    });

    it('turning on a policy whose stored time zone is unknown is refused on the field', async () => {
      const put = (row: Record<string, unknown>, body: Record<string, unknown>) => {
        vi.mocked(db.select).mockReset();
        vi.mocked(db.update).mockReset();
        mockSelectFromWhereLimit([row]);
        mockUpdateSetWhereReturning([row]);
        return app.request(`/sensitive-data/policies/${policyId}`, {
          method: 'PUT',
          headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json', 'x-can-execute': 'true' },
          body: JSON.stringify(body),
        });
      };
      const off = { ...stored({ timezone: UNKNOWN_ZONE, enabled: true }), isActive: false };
      await expectZoneRefusal(await put(off, { isActive: true }));
      await expectZoneRefusal(await put(stored({ timezone: UNKNOWN_ZONE }), { schedule: schedule({ timezone: UNKNOWN_ZONE, enabled: true }) }));
      expect(db.update).not.toHaveBeenCalled();
      // The zone does not decide when these run, or the scan reads it as a known one.
      for (const over of [{ type: 'interval', intervalMinutes: 60 }, { timezone: ' UTC ' }, { timezone: 5 }, { timezone: '' }]) {
        expect((await put({ ...stored({ timezone: UNKNOWN_ZONE, enabled: true, ...over }), isActive: false }, { isActive: true })).status).toBe(200);
      }
      // On already.
      expect((await put(stored({ timezone: UNKNOWN_ZONE, enabled: true }), { name: 'Renamed', isActive: true })).status).toBe(200);
    });
  });

  it('audits policy deletion', async () => {
    mockSelectFromWhereLimit([{ id: policyId, name: 'My Policy', orgId }]);
    mockDeleteWhere();

    const res = await app.request(`/sensitive-data/policies/${policyId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(writeRouteAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'sensitive_data_policy.delete',
        resourceType: 'sensitive_data_policy',
        resourceId: policyId
      })
    );
  });

  it('refuses DELETE of an organization-wide policy to a site-restricted caller (403, no delete, no audit)', async () => {
    mockSelectFromWhereLimit([{ id: policyId, name: 'My Policy', orgId }]);

    const res = await app.request(`/sensitive-data/policies/${policyId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token', 'x-restrict-site': '22222222-2222-2222-2222-222222222222' },
    });

    expect(res.status).toBe(403);
    expect(db.delete).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('refuses PUT of an organization-wide policy to a site-restricted caller (403, no update, no audit)', async () => {
    mockSelectFromWhereLimit([
      { id: policyId, orgId, name: 'Old Name', scope: {}, detectionClasses: ['credential'], schedule: null, isActive: true }
    ]);

    const res = await app.request(`/sensitive-data/policies/${policyId}`, {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer token', 'Content-Type': 'application/json',
        'x-restrict-site': '22222222-2222-2222-2222-222222222222',
      },
      body: JSON.stringify({ name: 'New Name' }),
    });

    expect(res.status).toBe(403);
    expect(db.update).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('lets a site-restricted caller DELETE a policy whose stored authority stays within their sites', async () => {
    const site = '22222222-2222-2222-2222-222222222222';
    mockSelectFromWhereLimit([{
      id: policyId, name: 'Site policy', orgId, createdBy: 'someone-else',
      executionAuthorityKind: 'organization_restricted', executionAuthoritySiteIds: [site],
    }]);
    mockDeleteWhere();

    const res = await app.request(`/sensitive-data/policies/${policyId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token', 'x-restrict-site': site },
    });

    expect(res.status).toBe(200);
    expect(db.delete).toHaveBeenCalled();
  });

  it('lets a site-restricted caller change their own policy that has no schedule (it reaches no site by itself)', async () => {
    mockSelectFromWhereLimit([{
      id: policyId, orgId, name: 'Old Name', scope: {}, detectionClasses: ['credential'], schedule: null, isActive: true,
      createdBy: 'user-1', executionAuthorityKind: null, executionAuthoritySiteIds: null,
    }]);
    mockUpdateSetWhereReturning([{ id: policyId, orgId, name: 'New Name', createdAt: new Date(), updatedAt: new Date() }]);

    const res = await app.request(`/sensitive-data/policies/${policyId}`, {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer token', 'Content-Type': 'application/json',
        'x-restrict-site': '22222222-2222-2222-2222-222222222222',
      },
      body: JSON.stringify({ name: 'New Name' }),
    });

    expect(res.status).toBe(200);
  });

  // The site check judges the policy as it stands when the write lands: the
  // read is taken under a row lock, so a concurrent change that widened the
  // policy's stored authority (here to the whole organization) is seen.
  it('judges a site-restricted PUT on the policy read under a row lock', async () => {
    const site = '22222222-2222-2222-2222-222222222222';
    const earlier = {
      id: policyId, orgId, name: 'Site policy', scope: {}, detectionClasses: ['credential'], schedule: null, isActive: true,
      createdBy: 'user-1', executionAuthorityKind: 'organization_restricted', executionAuthoritySiteIds: [site],
    };
    const current = { ...earlier, executionAuthorityKind: 'organization', executionAuthoritySiteIds: null, createdBy: 'someone-else' };
    const lock = mockSelectLimitThenLock([earlier], [current]);
    mockUpdateSetWhereReturning([{ id: policyId, orgId, name: 'New Name', createdAt: new Date(), updatedAt: new Date() }]);

    const res = await app.request(`/sensitive-data/policies/${policyId}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json', 'x-restrict-site': site },
      body: JSON.stringify({ name: 'New Name' }),
    });

    expect(res.status).toBe(403);
    expect(lock).toHaveBeenCalledWith('update');
    expect(db.update).not.toHaveBeenCalled();
  });

  it('judges a site-restricted DELETE on the policy read under a row lock', async () => {
    const site = '22222222-2222-2222-2222-222222222222';
    const earlier = {
      id: policyId, name: 'Site policy', orgId, createdBy: 'someone-else',
      executionAuthorityKind: 'organization_restricted', executionAuthoritySiteIds: [site],
    };
    const current = { ...earlier, executionAuthorityKind: 'organization', executionAuthoritySiteIds: null };
    const lock = mockSelectLimitThenLock([earlier], [current]);
    mockDeleteWhere();

    const res = await app.request(`/sensitive-data/policies/${policyId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token', 'x-restrict-site': site },
    });

    expect(res.status).toBe(403);
    expect(lock).toHaveBeenCalledWith('update');
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('refuses a site-restricted caller a policy restricted to sites beyond their own', async () => {
    mockSelectFromWhereLimit([{
      id: policyId, name: 'Two sites', orgId, createdBy: 'user-1',
      executionAuthorityKind: 'organization_restricted',
      executionAuthoritySiteIds: ['22222222-2222-2222-2222-222222222222', '33333333-3333-3333-3333-333333333333'],
    }]);

    const res = await app.request(`/sensitive-data/policies/${policyId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token', 'x-restrict-site': '22222222-2222-2222-2222-222222222222' },
    });

    expect(res.status).toBe(403);
    expect(db.delete).not.toHaveBeenCalled();
  });

  // --- Partner-wide policy write gate (#2131) ---
  //
  // A policy row with orgId NULL + partnerId set is "partner-wide" and is
  // only mutable by a caller for whom canManagePartnerWidePolicies(auth) is
  // true (system scope, or partner scope with partnerOrgAccess === 'all').
  // These 403 gates in sensitiveData.ts (PUT/DELETE/POST) previously had zero
  // unit coverage — only real-DB integration suites (not run in the required
  // CI job) exercised them.
  describe('partner-wide policy write gate (#2131)', () => {
    const partnerId = '77777777-7777-7777-7777-777777777777';

    function partnerAuth(overrides: Record<string, unknown> = {}) {
      return {
        user: { id: 'user-partner', email: 'partner@example.com', name: 'Partner User' },
        scope: 'partner',
        orgId: null,
        partnerId,
        partnerOrgAccess: 'selected',
        accessibleOrgIds: [],
        orgCondition: () => undefined,
        canAccessOrg: () => true,
        ...overrides
      };
    }

    it('denies PUT on a partner-wide policy when the caller lacks partnerOrgAccess=all (403, no update)', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', partnerAuth());
        return next();
      });

      mockSelectFromWhereLimit([
        {
          id: policyId,
          orgId: null,
          partnerId,
          name: 'Partner Policy',
          scope: {},
          detectionClasses: ['credential'],
          schedule: null,
          isActive: true
        }
      ]);

      const res = await app.request(`/sensitive-data/policies/${policyId}`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Name' })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toBe(PARTNER_WIDE_WRITE_DENIED_MESSAGE);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('denies DELETE on a partner-wide policy when the caller lacks partnerOrgAccess=all (403, no delete)', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', partnerAuth());
        return next();
      });

      mockSelectFromWhereLimit([
        { id: policyId, name: 'Partner Policy', orgId: null, partnerId }
      ]);

      const res = await app.request(`/sensitive-data/policies/${policyId}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toBe(PARTNER_WIDE_WRITE_DENIED_MESSAGE);
      expect(db.delete).not.toHaveBeenCalled();
    });

    it('denies POST /policies with ownerScope=partner when the caller lacks the capability (403, no insert)', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', partnerAuth());
        return next();
      });

      const res = await app.request('/sensitive-data/policies', {
        method: 'POST',
        headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Partner Wide Policy',
          detectionClasses: ['credential'],
          ownerScope: 'partner'
        })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toBe(PARTNER_WIDE_WRITE_DENIED_MESSAGE);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('creates a partner-wide policy (orgId null, partnerId set) when the caller has partnerOrgAccess=all', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', partnerAuth({ partnerOrgAccess: 'all' }));
        return next();
      });

      const valuesMock = vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([
          {
            id: policyId,
            orgId: null,
            partnerId,
            name: 'Partner Wide Policy',
            createdAt: new Date(),
            updatedAt: new Date()
          }
        ])
      });
      vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as any);

      const res = await app.request('/sensitive-data/policies', {
        method: 'POST',
        headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Partner Wide Policy',
          detectionClasses: ['credential'],
          ownerScope: 'partner'
        })
      });

      expect(res.status).toBe(201);
      expect(valuesMock).toHaveBeenCalledWith(
        expect.objectContaining({ orgId: null, partnerId })
      );
    });
  });
});
