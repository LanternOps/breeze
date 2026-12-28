import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('../../db/schema', () => ({
  // services/patchSeverityOverlay.ts builds module-level SQL fragments from these at import time.
  patches: { severity: 'patches.severity', category: 'patches.category' },
  devicePatches: { reportedSeverity: 'device_patches.reported_severity', reportedCategory: 'device_patches.reported_category' },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
    status: 'devices.status',
    hostname: 'devices.hostname',
    agentVersion: 'devices.agentVersion',
  },
  securityThreats: {
    id: 'securityThreats.id',
    deviceId: 'securityThreats.deviceId',
    provider: 'securityThreats.provider',
    threatName: 'securityThreats.threatName',
    threatType: 'securityThreats.threatType',
    severity: 'securityThreats.severity',
    filePath: 'securityThreats.filePath',
    status: 'securityThreats.status',
    detectedAt: 'securityThreats.detectedAt',
    resolvedAt: 'securityThreats.resolvedAt',
    resolvedBy: 'securityThreats.resolvedBy',
    details: 'securityThreats.details',
  },
  yaraRuleSets: {
    id: 'yaraRuleSets.id',
    orgId: 'yaraRuleSets.orgId',
    partnerId: 'yaraRuleSets.partnerId',
    name: 'yaraRuleSets.name',
    isBuiltin: 'yaraRuleSets.isBuiltin',
  },
  securityStatus: {},
  auditLogs: {},
}));

// Use the real requirePermission so RBAC is actually enforced; only stub
// requireScope (tenancy check) to a passthrough for unit-test simplicity.
vi.mock('../../middleware/auth', async () => {
  const actual = await vi.importActual<any>('../../middleware/auth');
  return {
    ...actual,
    requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  };
});

const { queueCommandMock, getUserPermissionsMock } = vi.hoisted(() => ({
  queueCommandMock: vi.fn(async () => undefined),
  getUserPermissionsMock: vi.fn(),
}));

vi.mock('../../services/commandQueue', () => ({
  CommandTypes: {
    SECURITY_THREAT_QUARANTINE: 'security_threat_quarantine',
    SECURITY_THREAT_REMOVE: 'security_threat_remove',
    SECURITY_THREAT_RESTORE: 'security_threat_restore',
  },
  queueCommand: queueCommandMock,
}));

vi.mock('../../services/permissions', async () => {
  const actual = await vi.importActual<any>('../../services/permissions');
  return {
    ...actual,
    getUserPermissions: getUserPermissionsMock,
  };
});

import { db } from '../../db';
import { threatsRoutes } from './threats';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const DEVICE_ID = '22222222-2222-2222-2222-222222222222';
const THREAT_ID = '33333333-3333-4333-8333-333333333333';
const SITE_ALLOWED = '44444444-4444-4444-8444-444444444444';
const SITE_FORBIDDEN = '55555555-5555-4555-8555-555555555555';

function buildApp({ mfa = true }: { mfa?: boolean } = {}): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      token: { mfa },
      scope: 'partner',
      orgId: null,
      partnerId: 'partner-1',
      accessibleOrgIds: [ORG_ID],
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      canAccessOrg: () => true,
      orgCondition: () => undefined,
    } as any);
    await next();
  });
  app.route('/security', threatsRoutes);
  return app;
}

const QUARANTINED_TO = 'C:\\ProgramData\\Breeze\\data\\quarantine\\x-1.bqz';
/** A threat whose file the device put in quarantine, at a place it reported. */
const IN_QUARANTINE = { status: 'quarantined', details: { ruleName: 'eicar', quarantinedTo: QUARANTINED_TO } };

function mockThreatSelect(siteId: string | null, over: Record<string, unknown> = {}) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{
            id: THREAT_ID,
            deviceId: DEVICE_ID,
            deviceSiteId: siteId,
            agentVersion: '0.134.0',
            provider: 'defender',
            threatName: 'EICAR',
            threatType: 'malware',
            severity: 'high',
            filePath: '/tmp/x',
            status: 'detected',
            detectedAt: new Date('2026-12-01T00:00:00Z'),
            details: null,
            ...over,
          }]),
        }),
      }),
    }),
  } as any);
}

describe('security threats action routes (site-scope enforcement)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Provide devices:execute so real requirePermission passes the POST routes.
    // Tests that need site-scope restrictions override allowedSiteIds below.
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'execute' }],
      allowedSiteIds: [SITE_ALLOWED],
    });
  });

  it('rejects quarantine when the threat device is outside the caller site allowlist', async () => {
    // getUserPermissions returns a site-restricted list that excludes SITE_FORBIDDEN.
    // requirePermission stores these permissions in context; queueThreatAction
    // enforces the site allowlist and rejects SITE_FORBIDDEN.
    mockThreatSelect(SITE_FORBIDDEN);
    const app = buildApp();

    const res = await app.request(`/security/threats/${THREAT_ID}/quarantine`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe('Access to this site denied');
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('allows quarantine when the threat device is inside the caller site allowlist', async () => {
    mockThreatSelect(SITE_ALLOWED);
    const app = buildApp();

    const res = await app.request(`/security/threats/${THREAT_ID}/quarantine`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.id).toBe(THREAT_ID);
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
  });

  // #6685 -- quarantine (and remove/restore) only QUEUE a command; nothing has
  // executed on the device yet, and an offline device may never claim it. The
  // row must not flip to a terminal status until the agent reports a result
  // via handleSecurityCommandResult -> updateThreatForAction. Writing
  // the terminal status here duplicated (and raced) that single source of
  // truth and lied about offline devices being quarantined instantly.
  it('does not write a terminal status to the DB when queuing a quarantine (status stays pending until the agent reports back)', async () => {
    mockThreatSelect(SITE_ALLOWED);
    const app = buildApp();

    const res = await app.request(`/security/threats/${THREAT_ID}/quarantine`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    // The threat was still 'detected' (mapped to 'active') before this call;
    // enqueuing the command must not optimistically flip it to 'quarantined'.
    expect(body.data.status).toBe('active');
    expect(db.update).not.toHaveBeenCalled();
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
  });

  it('rejects remove for an out-of-site device', async () => {
    mockThreatSelect(SITE_FORBIDDEN);
    // permissions restrict to SITE_ALLOWED only; SITE_FORBIDDEN is denied.
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'execute' }],
      allowedSiteIds: [SITE_ALLOWED],
    });
    const app = buildApp();

    const res = await app.request(`/security/threats/${THREAT_ID}/remove`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  // #6685 -- same premature-flip bug applies to remove/restore, which share
  // queueThreatAction with quarantine.
  it('does not write a terminal status to the DB when queuing a remove', async () => {
    mockThreatSelect(SITE_ALLOWED);
    const app = buildApp();

    const res = await app.request(`/security/threats/${THREAT_ID}/remove`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('active');
    expect(db.update).not.toHaveBeenCalled();
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
  });

  it('allows restore when the caller has no site restriction', async () => {
    mockThreatSelect(SITE_FORBIDDEN, IN_QUARANTINE);
    // No allowedSiteIds → unrestricted; SITE_FORBIDDEN is allowed.
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'execute' }],
      allowedSiteIds: undefined,
    });
    const app = buildApp();

    const res = await app.request(`/security/threats/${THREAT_ID}/restore`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
  });

  // #6685 -- restore shares the same premature-flip bug; assert no DB write
  // and that the response reflects the unchanged (pending) status.
  it('does not write a terminal status to the DB when queuing a restore', async () => {
    mockThreatSelect(SITE_FORBIDDEN, IN_QUARANTINE);
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'execute' }],
      allowedSiteIds: undefined,
    });
    const app = buildApp();

    const res = await app.request(`/security/threats/${THREAT_ID}/restore`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.status).toBe('quarantined');
    expect(db.update).not.toHaveBeenCalled();
  });
});

// Quarantine, remove and restore change files on a device: they need
// devices:execute and a session with MFA. The real requirePermission and
// requireMfa run here.
describe('security threat actions — devices:execute and MFA', () => {
  const ACTIONS = ['quarantine', 'remove', 'restore'] as const;
  const post = (app: Hono, action: string) =>
    app.request(`/security/threats/${THREAT_ID}/${action}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'execute' }],
      allowedSiteIds: undefined,
    });
  });

  it.each(ACTIONS)('%s answers MFA_REQUIRED for a session without MFA and queues nothing', async (action) => {
    mockThreatSelect(SITE_ALLOWED);

    const res = await post(buildApp({ mfa: false }), action);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
    expect(db.select).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it.each(ACTIONS)('%s is refused without devices:execute, with MFA, and queues nothing', async (action) => {
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'write' }],
      allowedSiteIds: undefined,
    });

    const res = await post(buildApp(), action);

    expect(res.status).toBe(403);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });

  it.each(ACTIONS)('%s is queued for devices:execute with MFA', async (action) => {
    mockThreatSelect(SITE_ALLOWED, action === 'restore' ? IN_QUARANTINE : {});

    const res = await post(buildApp(), action);

    expect(res.status).toBe(200);
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
    expect(queueCommandMock).toHaveBeenCalledWith(
      DEVICE_ID, `security_threat_${action}`, expect.objectContaining({ threatId: THREAT_ID }), 'user-1',
    );
  });
});

// Both act on the file at the place the threat was found at.
describe.each(['quarantine', 'remove'])('POST /security/threats/:id/%s needs an active threat', (action) => {
  const send = () => buildApp().request(`/security/threats/${THREAT_ID}/${action}`, {
    method: 'POST', headers: { Authorization: 'Bearer token' },
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'execute' }], allowedSiteIds: undefined,
    });
  });

  it.each(['quarantined', 'removed', 'allowed'])('a threat that is %s is 409 THREAT_NOT_ACTIVE and queues nothing', async (status) => {
    mockThreatSelect(SITE_ALLOWED, { ...IN_QUARANTINE, status });

    const res = await send();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: expect.stringContaining('not active any more'), code: 'THREAT_NOT_ACTIVE' });
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it.each(['detected', 'failed'])('a threat that is %s is sent', async (status) => {
    mockThreatSelect(SITE_ALLOWED, { status });
    expect((await send()).status).toBe(200);
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
  });
});

// The agent moves the file back from the place it reported for this threat, to
// the place the threat was found at (handleSecurityThreatRestore needs both).
describe('POST /security/threats/:id/restore', () => {
  const restore = () => buildApp().request(`/security/threats/${THREAT_ID}/restore`, {
    method: 'POST', headers: { Authorization: 'Bearer token' },
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.select).mockReset();
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'execute' }], allowedSiteIds: undefined,
    });
  });

  it('sends the place of the quarantined file and the place it was found at', async () => {
    mockThreatSelect(SITE_ALLOWED, IN_QUARANTINE);

    const res = await restore();

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ id: THREAT_ID, status: 'quarantined' });
    expect(queueCommandMock).toHaveBeenCalledTimes(1);
    expect(queueCommandMock).toHaveBeenCalledWith(DEVICE_ID, 'security_threat_restore', {
      threatId: THREAT_ID,
      path: '/tmp/x',
      name: 'EICAR',
      threatType: 'malware',
      severity: 'high',
      quarantinedPath: QUARANTINED_TO,
      originalPath: '/tmp/x',
    }, 'user-1');
    // The threat holds the place itself: nothing else is looked up.
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it.each(['0.133.9', '0.129.0', '', 'dev', null])('409 RESTORE_AGENT_UPDATE_REQUIRED and nothing queued for agent version %j', async (agentVersion) => {
    mockThreatSelect(SITE_ALLOWED, { ...IN_QUARANTINE, agentVersion });

    const res = await restore();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: expect.stringContaining('0.134.0'), code: 'RESTORE_AGENT_UPDATE_REQUIRED', minAgentVersion: '0.134.0',
    });
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it.each(['0.134.0', '0.134.0-rc.1', '0.135.2', '1.0.0'])('agent %s can restore', async (agentVersion) => {
    mockThreatSelect(SITE_ALLOWED, { ...IN_QUARANTINE, agentVersion });
    expect((await restore()).status).toBe(200);
  });

  it.each(['quarantine', 'remove'])('%s does not depend on the agent version', async (action) => {
    mockThreatSelect(SITE_ALLOWED, { agentVersion: '0.120.0' });
    const res = await buildApp().request(`/security/threats/${THREAT_ID}/${action}`, {
      method: 'POST', headers: { Authorization: 'Bearer token' },
    });
    expect(res.status).toBe(200);
  });

  it.each(['detected', 'failed', 'removed', 'allowed'])('a threat that is %s is 409 THREAT_NOT_QUARANTINED and queues nothing', async (status) => {
    mockThreatSelect(SITE_ALLOWED, { ...IN_QUARANTINE, status });

    const res = await restore();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: expect.stringContaining('not in quarantine'), code: 'THREAT_NOT_QUARANTINED' });
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  const LONG = `/${'a'.repeat(4096)}`;
  it.each<[string, Record<string, unknown>]>([
    ['the threat does not hold it', {}],
    ['the place is empty', { details: { quarantinedTo: ' ' } }],
    ['the place is not text', { details: { quarantinedTo: { path: '/q/x' } } }],
    ['the place is not an absolute local path', { details: { quarantinedTo: 'x-1.bqz' } }],
    ['the place is on another computer', { details: { quarantinedTo: '\\\\server\\share\\x-1.bqz' } }],
    ['part of the place was redacted', { details: { quarantinedTo: '/q/password=[REDACTED]' } }],
    ['a key in the place was redacted', { details: { quarantinedTo: '/q/[AWS_KEY_REDACTED]-1.bqz' } }],
    ['the place is longer than a path can be', { details: { quarantinedTo: LONG } }],
    ['the place holds a NUL', { details: { quarantinedTo: '/q/x\u0000.bqz' } }],
    ['the threat does not say where the file was found', { ...IN_QUARANTINE, filePath: null }],
  ])('409 QUARANTINED_FILE_LOCATION_UNKNOWN and nothing queued when %s', async (_label, over) => {
    mockThreatSelect(SITE_ALLOWED, { status: 'quarantined', ...over });

    const res = await restore();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: expect.stringContaining('where'), code: 'QUARANTINED_FILE_LOCATION_UNKNOWN' });
    expect(queueCommandMock).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('is refused outside the caller\'s sites, whatever the state of the threat', async () => {
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'execute' }], allowedSiteIds: [SITE_ALLOWED],
    });
    mockThreatSelect(SITE_FORBIDDEN, IN_QUARANTINE);

    expect((await restore()).status).toBe(403);
    expect(queueCommandMock).not.toHaveBeenCalled();
  });
});

// RBAC tests: verify that GET /threats and GET /threats/:deviceId enforce
// requirePermission('devices', 'read'). The real requirePermission is used
// (via vi.importActual in the auth mock above) so getUserPermissions controls
// the outcome — null → 403, missing devices:read → 403, present → pass.
describe('security threats GET routes — requirePermission(devices, read)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUserPermissionsMock.mockResolvedValue(null);
  });

  it('GET /threats returns 403 when the caller has no permissions', async () => {
    // getUserPermissions returns null → real requirePermission → 403
    getUserPermissionsMock.mockResolvedValue(null);
    const app = buildApp();

    const res = await app.request('/security/threats', { method: 'GET' });

    expect(res.status).toBe(403);
    // DB must not have been reached
    expect(db.select).not.toHaveBeenCalled();
  });

  it('GET /threats returns 403 when the caller lacks devices:read', async () => {
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'scripts', action: 'read' }],
      allowedSiteIds: undefined,
    });
    const app = buildApp();

    const res = await app.request('/security/threats', { method: 'GET' });

    expect(res.status).toBe(403);
    // DB must not have been reached
    expect(db.select).not.toHaveBeenCalled();
  });

  it('GET /threats returns non-403 when the caller has devices:read', async () => {
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'read' }],
      allowedSiteIds: undefined,
    });
    const app = buildApp();

    const res = await app.request('/security/threats', { method: 'GET' });

    // Permission check passed; any status other than 403 is acceptable here.
    expect(res.status).not.toBe(403);
  });

  it('GET /threats/:deviceId returns 403 when the caller has no permissions', async () => {
    // getUserPermissions returns null → real requirePermission → 403
    getUserPermissionsMock.mockResolvedValue(null);
    const app = buildApp();

    const res = await app.request(`/security/threats/${DEVICE_ID}`, { method: 'GET' });

    expect(res.status).toBe(403);
    // DB must not have been reached
    expect(db.select).not.toHaveBeenCalled();
  });

  it('GET /threats/:deviceId returns 403 when the caller lacks devices:read', async () => {
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'scripts', action: 'read' }],
      allowedSiteIds: undefined,
    });
    const app = buildApp();

    const res = await app.request(`/security/threats/${DEVICE_ID}`, { method: 'GET' });

    expect(res.status).toBe(403);
    // DB must not have been reached
    expect(db.select).not.toHaveBeenCalled();
  });

  it('GET /threats/:deviceId returns non-403 when the caller has devices:read', async () => {
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'read' }],
      allowedSiteIds: undefined,
    });
    // listStatusRows will return empty → device not found → 404, which is not 403.
    const app = buildApp();

    const res = await app.request(`/security/threats/${DEVICE_ID}`, { method: 'GET' });

    expect(res.status).not.toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Site-scope gate tests for GET /threats/:deviceId
//
// threats.ts calls listStatusRows(auth) first to confirm the device is visible,
// then — when userPerms.allowedSiteIds is set — fetches { siteId } from devices
// and calls canAccessSite. The mocks here use the real canAccessSite (from
// vi.importActual) so the allowedSiteIds check behaves exactly as in production.
//
// db.select call order for the 403 path:
//   1. listStatusRows  → .from().leftJoin().where()        → row with deviceId
//   2. site gate       → .from().where().limit()           → { siteId }
//
// db.select call order for the 200 path (in-site):
//   1. listStatusRows  → .from().leftJoin().where()        → row with deviceId
//   2. site gate       → .from().where().limit()           → { siteId }
//   3. listThreatRows  → .from().innerJoin().where().orderBy() → []
// ---------------------------------------------------------------------------

describe('GET /threats/:deviceId — site-scope gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function mockListStatusRowsForDevice() {
    // Backs listStatusRows: db.select({...}).from(devices).leftJoin(...).where(...)
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        leftJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{
            deviceId: DEVICE_ID,
            orgId: ORG_ID,
            deviceName: 'test-host',
            os: 'windows',
            deviceState: 'online',
            provider: 'defender',
            providerVersion: '1.0',
            definitionsVersion: '1.0',
            definitionsDate: null,
            realTimeProtection: true,
            threatCount: 0,
            firewallEnabled: true,
            encryptionStatus: 'encrypted',
            encryptionDetails: null,
            localAdminSummary: null,
            passwordPolicySummary: null,
            gatekeeperEnabled: null,
            lastScan: null,
            lastScanType: null,
          }]),
        }),
      }),
    } as any);
  }

  function mockSiteIdLookup(siteId: string | null) {
    // Backs db.select({ siteId }).from(devices).where(...).limit(1)
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(siteId !== null ? [{ siteId }] : [{ siteId: null }]),
        }),
      }),
    } as any);
  }

  function mockListThreatRowsEmpty() {
    // Backs listThreatRows: db.select({...}).from(securityThreats).innerJoin(...).where(...).orderBy(...)
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    } as any);
  }

  it('returns 403 with a site error when the caller site allowlist excludes the device site', async () => {
    // Caller has devices:read but is restricted to SITE_ALLOWED; device is in SITE_FORBIDDEN.
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'read' }],
      allowedSiteIds: [SITE_ALLOWED],
    });
    mockListStatusRowsForDevice();
    mockSiteIdLookup(SITE_FORBIDDEN);
    const app = buildApp();

    const res = await app.request(`/security/threats/${DEVICE_ID}`, { method: 'GET' });

    expect(res.status).toBe(403);
    const body = await res.json();
    // Must be the site gate error, not the RBAC "Permission denied" message
    expect(body.error).toMatch(/site/i);
    // The protected threats data must not be present
    expect(body.data).toBeUndefined();
  });

  it('returns non-403 when the device site is in the caller site allowlist', async () => {
    // Caller has devices:read and is restricted to SITE_ALLOWED; device is also in SITE_ALLOWED.
    getUserPermissionsMock.mockResolvedValue({
      permissions: [{ resource: 'devices', action: 'read' }],
      allowedSiteIds: [SITE_ALLOWED],
    });
    mockListStatusRowsForDevice();
    mockSiteIdLookup(SITE_ALLOWED);
    // Back the subsequent listThreatRows call with an empty set so the handler resolves.
    mockListThreatRowsEmpty();
    const app = buildApp();

    const res = await app.request(`/security/threats/${DEVICE_ID}`, { method: 'GET' });

    // Site gate passed — must not be 403
    expect(res.status).not.toBe(403);
  });
});

describe('GET /threats/:id/details (#6263 W04-5)', () => {
  const RULE_SET_ID = '66666666-6666-4666-8666-666666666666';
  const RULE_ID = '77777777-7777-4777-8777-777777777777';
  const SHA = 'ab'.repeat(32);
  const DETECTED = new Date('2026-10-01T12:00:00Z');

  function threatRow(details: unknown, siteId: string | null = SITE_ALLOWED) {
    return {
      id: THREAT_ID,
      deviceId: DEVICE_ID,
      deviceSiteId: siteId,
      orgId: ORG_ID,
      deviceName: 'host-1',
      provider: 'breeze',
      threatName: 'ioc_x_string_0123456789abcdef',
      threatType: 'malware',
      severity: 'high',
      filePath: 'C:\\Users\\Public\\evil.exe',
      status: 'detected',
      detectedAt: DETECTED,
      resolvedAt: null,
      details,
    };
  }

  /** loadThreatForCaller: select().from(securityThreats).innerJoin(devices).where().limit(1) */
  function mockThreat(rows: unknown[]) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
        }),
      }),
    } as any);
  }

  /** loadVisibleSet: select().from(yaraRuleSets).where().limit(1) */
  function mockSet(rows: unknown[]) {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }) }),
    } as any);
  }

  const yaraDetails = {
    name: 'ioc_x_string_0123456789abcdef',
    ruleName: 'ioc_x_string_0123456789abcdef',
    ruleSetId: RULE_SET_ID,
    ruleId: RULE_ID,
    tags: ['ioc', 'string'],
    matchedStrings: Array.from({ length: 12 }, (_, i) => ({
      id: `$i${i}`, offset: i * 10, data: i === 0 ? 'x'.repeat(600) : `m\\x00rk${i}`,
    })),
    sha256: SHA.toUpperCase(),
    quarantinedTo: '/var/lib/breeze/quarantine/abc',
    quarantineFailed: true,
    quarantineError: `the file is on a mounted volume ${'x'.repeat(1200)}`,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getUserPermissionsMock.mockResolvedValue({ permissions: [{ resource: 'devices', action: 'read' }], allowedSiteIds: undefined });
  });

  it('returns the typed rule view with the joined set', async () => {
    mockThreat([threatRow(yaraDetails)]);
    mockSet([{ id: RULE_SET_ID, orgId: null, partnerId: 'partner-1', name: 'MSP baseline', isBuiltin: false }]);
    const res = await buildApp().request(`/security/threats/${THREAT_ID}/details`);
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.rule).toEqual({
      engine: 'yara',
      ruleName: 'ioc_x_string_0123456789abcdef',
      ruleId: RULE_ID,
      ruleSetId: RULE_SET_ID,
      ruleSet: { id: RULE_SET_ID, name: 'MSP baseline', isBuiltin: false, partnerWide: true },
      tags: ['ioc', 'string'],
      matchedStrings: [
        { id: '$i0', offset: 0, data: 'x'.repeat(512) },
        ...Array.from({ length: 9 }, (_, i) => ({ id: `$i${i + 1}`, offset: (i + 1) * 10, data: `m\\x00rk${i + 1}` })),
      ],
      sha256: SHA,
      quarantinedTo: '/var/lib/breeze/quarantine/abc',
      quarantineFailed: true,
      quarantineError: `the file is on a mounted volume ${'x'.repeat(1200)}`.slice(0, 1000),
      ruleSetVersion: null,
    });
  });

  it('says why the device could not do the last action; anything else stored there is null', async () => {
    const failure = { action: 'restore', error: 'there is already a file at C:\\x', at: '2026-12-01T00:00:00.000Z' };
    for (const [stored, expected] of [
      [failure, failure],
      [{ ...failure, extra: 1 }, failure],
      [{ ...failure, error: '' }, { ...failure, error: '' }],
      [{ ...failure, action: 'scan' }, null],
      [{ ...failure, error: 7 }, null],
      ['restore', null],
      [undefined, null],
    ] as const) {
      vi.mocked(db.select).mockReset();
      mockThreat([threatRow({ lastActionFailure: stored })]);
      const { data } = await (await buildApp().request(`/security/threats/${THREAT_ID}/details`)).json();
      expect(data.lastActionFailure).toEqual(expected);
    }
  });

  it('ruleSetVersion number or null; junk → null (#6263 W05-9)', async () => {
    for (const [stored, expected] of [
      [7, 7],
      [0, null],
      [-2, null],
      [1.5, null],
      ['7', null],
      [null, null],
    ] as const) {
      vi.mocked(db.select).mockReset();
      mockThreat([threatRow({ ...yaraDetails, ruleSetVersion: stored })]);
      mockSet([]);
      const { data } = await (await buildApp().request(`/security/threats/${THREAT_ID}/details`)).json();
      expect(data.rule.ruleSetVersion).toBe(expected);
    }
  });

  it('data.threat is the exact item GET /threats returns for the same row', async () => {
    const row = threatRow(yaraDetails);
    mockThreat([row]);
    mockSet([]);
    const detail = await (await buildApp().request(`/security/threats/${THREAT_ID}/details`)).json();

    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue([row]) }),
        }),
      }),
    } as any);
    const list = await (await buildApp().request('/security/threats')).json();
    expect(list.data).toHaveLength(1);
    expect(detail.data.threat).toEqual(list.data[0]);
  });

  // A restore stores `allowed` with the time the device reported it.
  it('a restored threat says restored and when, and has no removal time', async () => {
    const at = new Date('2026-12-26T09:00:00Z');
    const restored = { ...threatRow(yaraDetails), status: 'allowed', resolvedAt: at };
    mockThreat([restored]);
    mockSet([]);
    const { data } = await (await buildApp().request(`/security/threats/${THREAT_ID}/details`)).json();
    expect(data.threat).toMatchObject({ status: 'restored', restoredAt: at.toISOString(), removedAt: null });

    vi.mocked(db.select).mockReset();
    mockThreat([{ ...restored, status: 'removed' }]);
    mockSet([]);
    const removed = await (await buildApp().request(`/security/threats/${THREAT_ID}/details`)).json();
    expect(removed.data.threat).toMatchObject({ status: 'removed', removedAt: at.toISOString(), restoredAt: null });
  });

  it('the list finds restored threats under their own status, not under removed', async () => {
    const rows = ['detected', 'quarantined', 'removed', 'allowed'].map((status) => ({ ...threatRow(null), id: `id-${status}`, status }));
    for (const [status, ids] of [['restored', ['id-allowed']], ['removed', ['id-removed']]] as const) {
      vi.mocked(db.select).mockReset();
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue(rows) }),
          }),
        }),
      } as any);
      const res = await buildApp().request(`/security/threats?status=${status}`);
      expect(res.status).toBe(200);
      expect((await res.json()).data.map((item: { id: string }) => item.id)).toEqual(ids);
    }
  });

  it('a legacy signature hit is engine legacy with empty fields', async () => {
    mockThreat([threatRow({ name: 'EICAR' })]);
    const res = await buildApp().request(`/security/threats/${THREAT_ID}/details`);
    const { data } = await res.json();
    expect(data.rule).toEqual({
      engine: 'legacy', ruleName: null, ruleId: null, ruleSetId: null, ruleSet: null,
      tags: [], matchedStrings: [], sha256: null, quarantinedTo: null, quarantineFailed: false, quarantineError: null, ruleSetVersion: null,
    });
    expect(db.select).toHaveBeenCalledTimes(1); // no set lookup without a rule set id
  });

  it('a set that is no longer visible is ruleSet null; the id is still returned', async () => {
    mockThreat([threatRow(yaraDetails)]);
    mockSet([]);
    const { data } = await (await buildApp().request(`/security/threats/${THREAT_ID}/details`)).json();
    expect(data.rule.ruleSet).toBeNull();
    expect(data.rule.ruleSetId).toBe(RULE_SET_ID);
  });

  it('drops junk instead of passing it through', async () => {
    mockThreat([threatRow({
      ruleName: 'r', ruleSetId: 'not-a-uuid', ruleId: 42, tags: 'x',
      matchedStrings: [{ data: 5 }, { id: '$a', offset: -1, data: 'x' }, { id: '$b', offset: 2, data: 'ok' }, 'junk'],
      sha256: 'nothex', quarantinedTo: { path: '/x' }, quarantineFailed: 'yes', quarantineError: { text: 'x' },
    })]);
    const { data } = await (await buildApp().request(`/security/threats/${THREAT_ID}/details`)).json();
    expect(data.rule).toEqual({
      engine: 'yara', ruleName: 'r', ruleId: null, ruleSetId: null, ruleSet: null,
      tags: [], matchedStrings: [{ id: '$b', offset: 2, data: 'ok' }], sha256: null, quarantinedTo: null, quarantineFailed: false,
      quarantineError: null, ruleSetVersion: null,
    });
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('a details value that is not an object is a legacy view', async () => {
    mockThreat([threatRow(null)]);
    const { data } = await (await buildApp().request(`/security/threats/${THREAT_ID}/details`)).json();
    expect(data.rule.engine).toBe('legacy');
  });

  it("404 for a threat the caller cannot see (another org's)", async () => {
    mockThreat([]);
    const res = await buildApp().request(`/security/threats/${THREAT_ID}/details`);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('Threat not found');
  });

  it('403 for a site-restricted caller on a device outside their sites — the same answer as quarantine', async () => {
    getUserPermissionsMock.mockResolvedValue({ permissions: [{ resource: 'devices', action: 'read' }], allowedSiteIds: [SITE_ALLOWED] });
    mockThreat([threatRow(yaraDetails, SITE_FORBIDDEN)]);
    const res = await buildApp().request(`/security/threats/${THREAT_ID}/details`);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('Access to this site denied');
  });

  it('200 for a site-restricted caller on a device inside their sites', async () => {
    getUserPermissionsMock.mockResolvedValue({ permissions: [{ resource: 'devices', action: 'read' }], allowedSiteIds: [SITE_ALLOWED] });
    mockThreat([threatRow({ name: 'EICAR' }, SITE_ALLOWED)]);
    const res = await buildApp().request(`/security/threats/${THREAT_ID}/details`);
    expect(res.status).toBe(200);
  });

  it.each([
    ['an empty site allowlist', [], SITE_ALLOWED],
    ['a device with no site', [SITE_ALLOWED], null],
  ])('403 for a site-restricted caller with %s', async (_name, allowed, siteId) => {
    getUserPermissionsMock.mockResolvedValue({ permissions: [{ resource: 'devices', action: 'read' }], allowedSiteIds: allowed });
    mockThreat([threatRow({ name: 'EICAR' }, siteId as string | null)]);
    const res = await buildApp().request(`/security/threats/${THREAT_ID}/details`);
    expect(res.status).toBe(403);
  });

  it('403 when the caller fails requireSecurityReadAccess (no devices:read), before any DB read', async () => {
    getUserPermissionsMock.mockResolvedValue({ permissions: [{ resource: 'scripts', action: 'read' }], allowedSiteIds: undefined });
    const res = await buildApp().request(`/security/threats/${THREAT_ID}/details`);
    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('400 for a non-uuid id', async () => {
    const res = await buildApp().request('/security/threats/not-a-uuid/details');
    expect(res.status).toBe(400);
  });
});
